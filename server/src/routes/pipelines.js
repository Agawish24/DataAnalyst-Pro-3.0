const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { quotePgIdentifier } = require('../utils/sqlIdentifiers');
const { removeDuplicates, fillMissingValues, dropMissingRows, normalizeColumn, trimStrings } = require('../helpers/dataClean');

const router = express.Router();

router.get('/', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT p.*, u.name as creator_name FROM pipelines p LEFT JOIN users u ON p.created_by=u.id
       WHERE p.created_by=$1 ORDER BY p.created_at DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/', authenticate, async (req, res) => {
  try {
    const { name, description = '', steps = [], source_config = {}, destination_config = {} } = req.body;
    if (!name) return res.status(400).json({ error: 'Name required' });
    if (!Array.isArray(steps)) return res.status(400).json({ error: 'steps must be an array' });
    const result = await pool.query(
      'INSERT INTO pipelines (name, description, steps, source_config, destination_config, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
      [name, description, JSON.stringify(steps), JSON.stringify(source_config), JSON.stringify(destination_config), req.user.id]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/:id', authenticate, async (req, res) => {
  try {
    const { name, description, steps, source_config, destination_config, is_active } = req.body;
    const result = await pool.query(
      `UPDATE pipelines SET name=COALESCE($1,name), description=COALESCE($2,description),
       steps=COALESCE($3,steps), source_config=COALESCE($4,source_config),
       destination_config=COALESCE($5,destination_config), is_active=COALESCE($6,is_active)
       WHERE id=$7 AND created_by=$8 RETURNING *`,
      [name, description, steps ? JSON.stringify(steps) : null, source_config ? JSON.stringify(source_config) : null,
       destination_config ? JSON.stringify(destination_config) : null, is_active, req.params.id, req.user.id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Pipeline not found' });
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/:id', authenticate, async (req, res) => {
  try {
    await pool.query('DELETE FROM pipelines WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    res.json({ message: 'Deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Execute pipeline
router.post('/:id/run', authenticate, async (req, res) => {
  try {
    const pipeline = await pool.query('SELECT * FROM pipelines WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    if (!pipeline.rows.length) return res.status(404).json({ error: 'Pipeline not found' });
    const p = pipeline.rows[0];
    const src = p.source_config || {};
    const dst = p.destination_config || {};

    // Validate all configured dataset access before creating a run record.
    if (src.dataset_id) {
      const srcCheck = await pool.query(
        'SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')',
        [src.dataset_id, req.user.id, req.user.role]
      );
      if (!srcCheck.rows.length) return res.status(404).json({ error: 'Source dataset not found or access denied' });
    }
    if (dst.dataset_id) {
      const dstCheck = await pool.query(
        'SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')',
        [dst.dataset_id, req.user.id, req.user.role]
      );
      if (!dstCheck.rows.length) return res.status(404).json({ error: 'Destination dataset not found or access denied' });
    }

    const runRes = await pool.query('INSERT INTO pipeline_runs (pipeline_id, status) VALUES ($1,$2) RETURNING id', [p.id, 'running']);
    const runId = runRes.rows[0].id;

    let rowsProcessed = 0, error = null, result = {};

    try {
      const steps = p.steps || [];
      const MAX_ROWS_PIPELINE = 50000;

      if (src.dataset_id) {
          // Check total row count before reading — prevent pipeline from silently processing only a sample
          const countResult = await pool.query(`SELECT COUNT(*) as cnt FROM "data_${src.dataset_id}"`);
          const totalRows = parseInt(countResult.rows[0].cnt);
          if (totalRows > MAX_ROWS_PIPELINE) {
            await pool.query(
              'UPDATE pipeline_runs SET status=$1, finished_at=NOW(), error_message=$2 WHERE id=$3',
              ['failed', `Dataset has ${totalRows.toLocaleString()} rows, which exceeds the pipeline limit of ${MAX_ROWS_PIPELINE.toLocaleString()} rows. Apply filters or reduce the dataset size before running the pipeline.`, runId]
            );
            return res.status(400).json({ error: `Dataset has ${totalRows.toLocaleString()} rows, which exceeds the pipeline limit of ${MAX_ROWS_PIPELINE.toLocaleString()} rows.` });
          }

          const data = await pool.query(`SELECT * FROM "data_${src.dataset_id}"`);
        let rows = data.rows.map(r => { const { row_index, ...rest } = r; return rest; });
        const before = rows.length;

        for (const step of steps) {
          const { operation, parameters = {} } = step;
          if (operation === 'remove_duplicates') rows = removeDuplicates(rows);
          else if (operation === 'fill_missing') rows = fillMissingValues(rows, parameters.strategy || 'mean', parameters.columns || []);
          else if (operation === 'drop_missing_rows') rows = dropMissingRows(rows, parameters.columns || []);
          else if (operation === 'normalize') rows = normalizeColumn(rows, parameters.column, parameters.method || 'minmax');
          else if (operation === 'trim_strings') rows = trimStrings(rows);
          else throw new Error(`Unsupported pipeline operation: ${String(operation)}`);
        }

        if (dst.dataset_id) {
          const cols = rows.length ? Object.keys(rows[0]) : [];
          // Wrap TRUNCATE + batch INSERT in a transaction so destination is never left half-written
          const txClient = await pool.connect();
          try {
            await txClient.query('BEGIN');
            const snapshotTable = `pipeline_snapshot_${runId}`;
            const quotedSnapshotTable = quotePgIdentifier(snapshotTable);
            await txClient.query(`CREATE TABLE ${quotedSnapshotTable} AS SELECT * FROM data_${dst.dataset_id}`);
            const versionResult = await txClient.query(
              'SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version FROM dataset_versions WHERE dataset_id=$1',
              [dst.dataset_id]
            );
            const destinationCount = await txClient.query(`SELECT COUNT(*)::int AS count FROM data_${dst.dataset_id}`);
            await txClient.query(
              `INSERT INTO dataset_versions (dataset_id, version_number, snapshot_table, change_summary, row_count, created_by)
               VALUES ($1,$2,$3,$4,$5,$6)`,
              [dst.dataset_id, versionResult.rows[0].next_version, snapshotTable, `Pipeline run ${runId} pre-run snapshot`, destinationCount.rows[0].count, req.user.id]
            );
            await txClient.query(`TRUNCATE data_${dst.dataset_id}`);
            const batchSize = 500;
            for (let i = 0; i < rows.length; i += batchSize) {
              const batch = rows.slice(i, i + batchSize);
              const vals = batch.map((row, bi) => `(${cols.map((c, ci) => `$${bi * cols.length + ci + 1}`).join(',')})`).join(',');
              const params = batch.flatMap(row => cols.map(c => row[c] === undefined ? null : row[c]));
              await txClient.query(`INSERT INTO data_${dst.dataset_id} (${cols.map(c=>quotePgIdentifier(c)).join(',')}) VALUES ${vals}`, params);
            }
            await txClient.query('UPDATE datasets SET row_count=$1, updated_at=NOW() WHERE id=$2', [rows.length, dst.dataset_id]);
            await txClient.query('COMMIT');
          } catch (txErr) {
            await txClient.query('ROLLBACK');
            throw txErr;
          } finally {
            txClient.release();
          }
        }

        rowsProcessed = rows.length;
        result = { before, after: rows.length, stepsRun: steps.length };
      }
    } catch (e) { error = e.message; }

    await pool.query(
      'UPDATE pipeline_runs SET status=$1, finished_at=NOW(), rows_processed=$2, error_message=$3 WHERE id=$4',
      [error ? 'failed' : 'success', rowsProcessed, error, runId]
    );
    res.json({ run_id: runId, status: error ? 'failed' : 'success', rowsProcessed, result, error, can_rollback: Boolean(dst.dataset_id) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Rollback pipeline run — restores source dataset to pre-run state using the last run's snapshot
router.post('/:id/rollback', authenticate, async (req, res) => {
  try {
    const pipeline = await pool.query('SELECT * FROM pipelines WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    if (!pipeline.rows.length) return res.status(404).json({ error: 'Pipeline not found' });
    const p = pipeline.rows[0];
    const src = p.source_config || {};
    const dst = p.destination_config || {};

    if (!dst.dataset_id) return res.json({ message: 'Pipeline has no destination dataset — nothing to roll back', skipped: true });
    const destinationAccess = await pool.query(
      'SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')',
      [dst.dataset_id, req.user.id, req.user.role]
    );
    if (!destinationAccess.rows.length) return res.status(404).json({ error: 'Destination dataset not found or access denied' });

    // Get last successful run to confirm something ran
    const lastRun = await pool.query(
      `SELECT * FROM pipeline_runs WHERE pipeline_id=$1 AND status='success' ORDER BY finished_at DESC LIMIT 1`,
      [p.id]
    );
    if (!lastRun.rows.length) return res.status(400).json({ error: 'No successful run to roll back' });

    // If source and destination are the same, we can try to restore from dataset_versions snapshot
    if (src.dataset_id && dst.dataset_id) {
      const ver = await pool.query(
        `SELECT * FROM dataset_versions WHERE dataset_id=$1 AND change_summary=$2 ORDER BY created_at DESC LIMIT 1`,
        [dst.dataset_id, `Pipeline run ${lastRun.rows[0].id} pre-run snapshot`]
      );
      if (ver.rows.length && ver.rows[0].snapshot_table) {
        const snap = ver.rows[0].snapshot_table;
        const snapExists = await pool.query(`SELECT to_regclass($1)`, [snap]);
        if (snapExists.rows[0].to_regclass) {
          const destinationTable = quotePgIdentifier(`data_${dst.dataset_id}`);
          const snapshotTable = quotePgIdentifier(snap);
          const txClient = await pool.connect();
          let restoredRows = 0;
          try {
            await txClient.query('BEGIN');
            await txClient.query(`TRUNCATE TABLE ${destinationTable}`);
            await txClient.query(`INSERT INTO ${destinationTable} SELECT * FROM ${snapshotTable}`);
            const cnt = await txClient.query(`SELECT COUNT(*)::int AS count FROM ${destinationTable}`);
            restoredRows = cnt.rows[0].count;
            await txClient.query(`UPDATE pipeline_runs SET status='rolled_back' WHERE id=$1`, [lastRun.rows[0].id]);
            await txClient.query('COMMIT');
          } catch (restoreError) {
            await txClient.query('ROLLBACK').catch(() => {});
            throw restoreError;
          } finally {
            txClient.release();
          }
          return res.json({ message: `Rolled back dataset ${dst.dataset_id} to snapshot ${snap}`, rows: restoredRows, rolled_back: true });
        }
      }
    }

    return res.status(409).json({
      error: 'Rollback unavailable: no persisted snapshot exists for the last successful run. The run was not marked as rolled back.',
      run_id: lastRun.rows[0].id,
      rolled_back: false,
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id/runs', authenticate, async (req, res) => {
  try {
    const pipeline = await pool.query(
      'SELECT id FROM pipelines WHERE id=$1 AND created_by=$2',
      [req.params.id, req.user.id]
    );
    if (!pipeline.rows.length) return res.status(404).json({ error: 'Pipeline not found' });
    const result = await pool.query('SELECT * FROM pipeline_runs WHERE pipeline_id=$1 ORDER BY started_at DESC LIMIT 20', [pipeline.rows[0].id]);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
