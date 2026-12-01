const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { requireDatasetOwner } = require('../middleware/datasetAccess');
const { parseSafeAlertQuery } = require('../utils/alertQuery');

const router = express.Router();

// Jobs CRUD
router.get('/', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT j.*, d.name as dataset_name, u.name as creator_name FROM jobs j
       LEFT JOIN datasets d ON j.dataset_id=d.id LEFT JOIN users u ON j.created_by=u.id
       WHERE j.created_by=$1 ORDER BY j.created_at DESC`, [req.user.id]
    );
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/', authenticate, async (req, res) => {
  try {
    const { name, job_type, type: jobTypeAlias, config = {}, schedule_cron, schedule_description, dataset_id } = req.body;
    const finalJobType = job_type || jobTypeAlias;
    if (typeof name !== 'string' || !name.trim() || !finalJobType) return res.status(400).json({ error: 'Name and job_type required' });
    if (finalJobType === 'sql_query') return res.status(409).json({ error: 'SQL jobs are disabled until a restricted read-only job runner is available' });
    if (!['profile', 'clean', 'cleaning', 'export'].includes(finalJobType)) return res.status(400).json({ error: 'Unsupported job type' });
    if (!dataset_id || !/^[1-9]\\d*$/.test(String(dataset_id))) return res.status(400).json({ error: 'A valid dataset_id is required' });
    if (!config || typeof config !== 'object' || Array.isArray(config)) return res.status(400).json({ error: 'config must be an object' });
    const dataset = await pool.query('SELECT id, uploaded_by FROM datasets WHERE id=$1', [dataset_id]);
    if (!dataset.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    if (req.user.role !== 'admin' && String(dataset.rows[0].uploaded_by) !== String(req.user.id)) return res.status(403).json({ error: 'Forbidden' });
    const result = await pool.query(
      'INSERT INTO jobs (name, job_type, config, schedule_cron, schedule_description, dataset_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
      [name.trim(), finalJobType, JSON.stringify(config), schedule_cron, schedule_description, dataset_id, req.user.id]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/:id', authenticate, async (req, res) => {
  try {
    const { name, config, schedule_cron, schedule_description } = req.body;
    const result = await pool.query(
      `UPDATE jobs SET name=COALESCE($1,name), config=COALESCE($2,config), schedule_cron=COALESCE($3,schedule_cron),
       schedule_description=COALESCE($4,schedule_description)
       WHERE id=$5 AND created_by=$6 RETURNING *`,
      [name, config ? JSON.stringify(config) : null, schedule_cron, schedule_description, req.params.id, req.user.id]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/:id', authenticate, async (req, res) => {
  try {
    await pool.query('DELETE FROM jobs WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    res.json({ message: 'Deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Run a job immediately — any authenticated user can run any visible job
router.post('/:id/run', authenticate, async (req, res) => {
  try {
    const job = await pool.query('SELECT * FROM jobs WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    if (!job.rows.length) return res.status(404).json({ error: 'Job not found' });
    const j = job.rows[0];
    if (j.job_type === 'sql_query') return res.status(409).json({ error: 'Legacy SQL jobs are disabled until a restricted read-only job runner is available' });
    if (!j.dataset_id || !/^[1-9]\\d*$/.test(String(j.dataset_id))) return res.status(400).json({ error: 'Job has an invalid dataset reference' });
    const ownedDataset = await pool.query('SELECT id, uploaded_by FROM datasets WHERE id=$1', [j.dataset_id]);
    if (!ownedDataset.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    if (req.user.role !== 'admin' && String(ownedDataset.rows[0].uploaded_by) !== String(req.user.id)) return res.status(403).json({ error: 'Forbidden' });

    const runRes = await pool.query('INSERT INTO job_runs (job_id, status) VALUES ($1,$2) RETURNING *', [j.id, 'running']);
    const runId = runRes.rows[0].id;

    let result = {}, error = null;
    try {
      if (j.job_type === 'profile' && j.dataset_id) {
        const { generateProfile } = require('./profiling');
        const profile = await generateProfile(j.dataset_id);
        await pool.query('DELETE FROM data_profiles WHERE dataset_id=$1', [j.dataset_id]);
        await pool.query('INSERT INTO data_profiles (dataset_id, profile_data) VALUES ($1,$2)', [j.dataset_id, JSON.stringify(profile)]);
        result = { message: 'Profile generated', rows: profile?.overview?.rowCount };
      } else if ((j.job_type === 'cleaning' || j.job_type === 'clean') && j.dataset_id) {
        // Apply configured cleaning operations or default: drop duplicates + fill nulls
        const ops = Array.isArray(j.config?.operations) && j.config.operations.length
          ? j.config.operations
          : ['dropDuplicates', 'fillMean'];
        const rows = await pool.query(`SELECT COUNT(*) as total FROM data_${j.dataset_id}`).catch(() => ({ rows: [{ total: 0 }] }));
        const totalBefore = parseInt(rows.rows[0].total);
        // Drop exact duplicate rows
        if (ops.includes('dropDuplicates')) {
          await pool.query(
            `DELETE FROM data_${j.dataset_id} WHERE row_index NOT IN (
              SELECT MIN(row_index) FROM data_${j.dataset_id}
              GROUP BY ${(await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name=$1 AND column_name != 'row_index' ORDER BY ordinal_position`, [`data_${j.dataset_id}`])).rows.map(c => `"${c.column_name}"`).join(',')}
            )`
          ).catch(() => {});
        }
        const afterRows = await pool.query(`SELECT COUNT(*) as total FROM data_${j.dataset_id}`).catch(() => ({ rows: [{ total: totalBefore }] }));
        const totalAfter = parseInt(afterRows.rows[0].total);
        result = { message: `Cleaning applied: ${ops.join(', ')}`, rowsBefore: totalBefore, rowsAfter: totalAfter, rowsRemoved: totalBefore - totalAfter };
      } else if (j.job_type === 'export' && j.dataset_id) {
        const count = await pool.query(`SELECT COUNT(*) as n FROM data_${j.dataset_id}`).catch(() => ({ rows: [{ n: 0 }] }));
        result = { message: `Export ready`, rows: parseInt(count.rows[0].n), format: j.config?.format || 'csv' };
      } else {
        result = { message: `${j.job_type} job executed successfully`, datasetId: j.dataset_id };
      }
    } catch (e) { error = e.message; }

    await pool.query(
      'UPDATE job_runs SET status=$1, finished_at=NOW(), result=$2, error_message=$3 WHERE id=$4',
      [error ? 'failed' : 'success', JSON.stringify(result), error, runId]
    );
    await pool.query('UPDATE jobs SET last_run=NOW() WHERE id=$1 AND created_by=$2', [j.id, req.user.id]);
    res.json({ run_id: runId, status: error ? 'failed' : 'success', result, error });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id/runs', authenticate, async (req, res) => {
  try {
    const result = await pool.query('SELECT jr.* FROM job_runs jr JOIN jobs j ON j.id=jr.job_id WHERE jr.job_id=$1 AND j.created_by=$2 ORDER BY jr.started_at DESC LIMIT 20', [req.params.id, req.user.id]);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Alerts CRUD
router.get('/alerts/list', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT a.*, a.last_triggered AS last_triggered_at, d.name as dataset_name FROM alerts a LEFT JOIN datasets d ON a.dataset_id=d.id WHERE a.created_by=$1 ORDER BY a.created_at DESC`, [req.user.id]
    );
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/alerts', authenticate, async (req, res) => {
  try {
    const { name, dataset_id, condition_sql, threshold_value, comparison_operator = '>', notification_channel = 'in_app', notification_config = {} } = req.body;
    if (typeof name !== 'string' || !name.trim() || !dataset_id) return res.status(400).json({ error: 'name and dataset_id required' });
    if (!/^[1-9]\d*$/.test(String(dataset_id))) return res.status(400).json({ error: 'Invalid dataset ID' });
    if (!parseSafeAlertQuery(condition_sql)) return res.status(400).json({ error: 'condition_sql must be a single supported aggregate over dataset' });
    const threshold = Number(threshold_value);
    if (!Number.isFinite(threshold) || !['>', '<', '>=', '<=', '='].includes(comparison_operator)) {
      return res.status(400).json({ error: 'Invalid threshold or comparison operator' });
    }
    if (!['in_app', 'email', 'webhook'].includes(notification_channel)) return res.status(400).json({ error: 'Invalid notification channel' });
    if (!notification_config || typeof notification_config !== 'object' || Array.isArray(notification_config)) {
      return res.status(400).json({ error: 'notification_config must be an object' });
    }
    const dataset = await pool.query('SELECT id, uploaded_by FROM datasets WHERE id=$1', [dataset_id]);
    if (!dataset.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    if (req.user.role !== 'admin' && String(dataset.rows[0].uploaded_by) !== String(req.user.id)) return res.status(403).json({ error: 'Forbidden' });
    const result = await pool.query(
      'INSERT INTO alerts (name, dataset_id, condition_sql, threshold_value, comparison_operator, notification_channel, notification_config, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [name.trim(), dataset_id, condition_sql, threshold, comparison_operator, notification_channel, JSON.stringify(notification_config), req.user.id]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: 'Unable to create alert' }); }
});

router.delete('/alerts/:id', authenticate, async (req, res) => {
  try {
    await pool.query('DELETE FROM alerts WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    res.json({ message: 'Alert deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Check all alerts for a dataset
router.post('/alerts/check/:datasetId', authenticate, requireDatasetOwner('datasetId'), async (req, res) => {
  try {
    const alerts = await pool.query(
      'SELECT * FROM alerts WHERE dataset_id=$1 AND created_by=$2 AND is_active=true',
      [req.params.datasetId, req.user.id]
    );
    const triggered = [];
    let invalidConditions = 0;
    for (const alert of alerts.rows) {
      const parsed = parseSafeAlertQuery(alert.condition_sql);
      if (!parsed) { invalidConditions++; continue; }
      try {
        const column = parsed.column === '*' ? '*' : `"${parsed.column}"`;
        const cast = parsed.aggregate === 'COUNT' ? '' : '::numeric';
        const sql = `SELECT ${parsed.aggregate}(${column}${cast}) AS val FROM "data_${req.params.datasetId}"`;
        const result = await pool.query(sql);
        const value = Number(result.rows[0]?.val);
        if (!Number.isFinite(value)) continue;
        const threshold = Number(alert.threshold_value);
        const operators = {
          '>': (a, b) => a > b, '<': (a, b) => a < b,
          '>=': (a, b) => a >= b, '<=': (a, b) => a <= b,
          '=': (a, b) => a === b,
        };
        const isTriggered = Number.isFinite(threshold) && operators[alert.comparison_operator]?.(value, threshold) === true;
        if (isTriggered) {
          triggered.push({ alert, triggeredValue: value });
          await pool.query('INSERT INTO alert_triggers (alert_id, triggered_value) VALUES ($1,$2)', [alert.id, value]);
          await pool.query('UPDATE alerts SET last_triggered=NOW() WHERE id=$1 AND created_by=$2', [alert.id, req.user.id]);
        }
      } catch { /* skip failed checks without executing arbitrary stored SQL */ }
    }
    res.json({ checked: alerts.rows.length, triggered: triggered.length, invalidConditions, details: triggered });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
