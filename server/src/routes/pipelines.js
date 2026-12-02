const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { quotePgIdentifier } = require('../utils/sqlIdentifiers');
const { removeDuplicates, fillMissingValues, dropMissingRows, normalizeColumn, trimStrings } = require('../helpers/dataClean');

const router = express.Router();

const ALLOWED_PIPELINE_OPERATIONS = new Set(['remove_duplicates', 'fill_missing', 'drop_missing_rows', 'normalize', 'trim_strings']);
const validateStepColumns = (step, rows) => {
  const available = new Set(Object.keys(rows[0] || {}));
  const requireColumn = column => {
    if (typeof column !== 'string' || !column.trim()) throw new Error('A valid column is required for ' + step.operation);
    if (rows.length && !available.has(column)) throw new Error('Column ' + column + ' does not exist for ' + step.operation);
  };
  const params = step.parameters || {};
  if (step.operation === 'fill_missing' || step.operation === 'drop_missing_rows' || step.operation === 'trim_strings') {
    if (params.columns !== undefined && !Array.isArray(params.columns)) throw new Error('columns must be an array');
    for (const column of params.columns || []) requireColumn(column);
    if (step.operation === 'fill_missing' && !['mean', 'median', 'mode', 'zero', 'drop'].includes(params.strategy || 'mean')) throw new Error('Unsupported missing-value strategy');
  } else if (step.operation === 'normalize') {
    requireColumn(params.column);
    if (!['minmax', 'zscore'].includes(params.method || 'minmax')) throw new Error('Unsupported normalization method');
  }
};

const validateSteps = (steps) => {
  if (!Array.isArray(steps)) return 'steps must be an array';
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step !== 'object' || Array.isArray(step)) return `Step ${i + 1} must be an object`;
    if (!ALLOWED_PIPELINE_OPERATIONS.has(step.operation)) return `Unsupported pipeline operation at step ${i + 1}`;
    if (step.parameters !== undefined && (!step.parameters || typeof step.parameters !== 'object' || Array.isArray(step.parameters))) return `Parameters for step ${i + 1} must be an object`;
  }
  return null;
};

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
    const stepsError = validateSteps(steps);
    if (stepsError) return res.status(400).json({ error: stepsError });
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
    if (steps !== undefined) {
      const stepsError = validateSteps(steps);
      if (stepsError) return res.status(400).json({ error: stepsError });
    }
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
    const stepsError = validateSteps(p.steps || []);
    if (stepsError) return res.status(400).json({ error: stepsError });

    const runRes = await pool.query('INSERT INTO pipeline_runs (pipeline_id, status) VALUES ($1,$2) RETURNING id', [p.id, 'running']);
    const runId = runRes.rows[0].id;

    let rowsProcessed = 0, error = null, errorStatus = 500, result = {}, rollbackSnapshotCreated = false;
    const snapshots = {}; // dataset_id → rows before transform (for rollback)

    try {
      const steps = p.steps || [];
      const src = p.source_config || {};

      const MAX_ROWS_PIPELINE = 50000;

      if (src.dataset_id) {
          // Verify source dataset ownership
          const srcCheck = await pool.query(
            `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
            [src.dataset_id, req.user.id, req.user.role]
          );
          if (!srcCheck.rows.length) { const accessError = new Error('Source dataset not found or access denied'); accessError.statusCode = 404; throw accessError; }

          // Check total row count before reading — prevent pipeline from silently processing only a sample
          const srcDatasetId = Number(src.dataset_id);
          if (!Number.isSafeInteger(srcDatasetId) || srcDatasetId <= 0) throw new Error("Invalid source dataset ID");
          const sourceTable = quotePgIdentifier("data_" + srcDatasetId);
          const countResult = await pool.query(`SELECT COUNT(*) as cnt FROM ${sourceTable}`);
          const totalRows = parseInt(countResult.rows[0].cnt);
          if (totalRows > MAX_ROWS_PIPELINE) {
            await pool.query(
              'UPDATE pipeline_runs SET status=$1, finished_at=NOW(), error_message=$2 WHERE id=$3',
              ['failed', `Dataset has ${totalRows.toLocaleString()} rows, which exceeds the pipeline limit of ${MAX_ROWS_PIPELINE.toLocaleString()} rows. Apply filters or reduce the dataset size before running the pipeline.`, runId]
            );
            return res.status(400).json({ error: `Dataset has ${totalRows.toLocaleString()} rows, which exceeds the pipeline limit of ${MAX_ROWS_PIPELINE.toLocaleString()} rows.` });
          }

          const data = await pool.query(`SELECT * FROM ${sourceTable}`);
        let rows = data.rows.map(r => { const { row_index, ...rest } = r; return rest; });
        snapshots[src.dataset_id] = rows; // save for rollback
        const before = rows.length;

        for (const step of steps) {
          validateStepColumns(step, rows);
          const { operation, parameters = {} } = step;
          if (operation === 'remove_duplicates') rows = removeDuplicates(rows);
          else if (operation === 'fill_missing') rows = fillMissingValues(rows, parameters.strategy || 'mean', parameters.columns || []);
          else if (operation === 'drop_missing_rows') rows = dropMissingRows(rows, parameters.columns || []);
          else if (operation === 'normalize') rows = normalizeColumn(rows, parameters.column, parameters.method || 'minmax');
          else if (operation === 'trim_strings') rows = trimStrings(rows);
        }

        const dst = p.destination_config || {};
        if (dst.dataset_id) {
          const dstDatasetId = Number(dst.dataset_id);
          if (!Number.isSafeInteger(dstDatasetId) || dstDatasetId <= 0) throw new Error('Invalid destination dataset ID');
          const destinationTable = quotePgIdentifier('data_' + dstDatasetId);
          // Verify destination dataset ownership
          const dstCheck = await pool.query(
            `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
            [dstDatasetId, req.user.id, req.user.role]
          );
          if (!dstCheck.rows.length) { const accessError = new Error('Destination dataset not found or access denied'); accessError.statusCode = 404; throw accessError; }

          let cols;
          if (rows.length) cols = Object.keys(rows[0]);
          else {
            const schemaResult = await pool.query(
              "SELECT column_name FROM information_schema.columns WHERE table_name=$1 AND column_name <> 'row_index' ORDER BY ordinal_position",
              ['data_' + dstDatasetId]
            );
            cols = schemaResult.rows.map(row => row.column_name);
          }
          // Wrap TRUNCATE + batch INSERT in a transaction so destination is never left half-written
          const txClient = await pool.connect();
          try {
            await txClient.query('BEGIN');
            const snapshotTable = 'pipeline_snapshot_' + p.id + '_' + runId;
            const snapshotTableSql = quotePgIdentifier(snapshotTable);
            await txClient.query('CREATE TABLE ' + snapshotTableSql + ' AS TABLE ' + destinationTable);
            const versionResult = await txClient.query(
              'SELECT COALESCE(MAX(version_number), 0) + 1 AS next_version FROM dataset_versions WHERE dataset_id=$1',
              [dstDatasetId]
            );
            const oldCount = await txClient.query('SELECT COUNT(*) AS count FROM ' + snapshotTableSql);
            await txClient.query(
              'INSERT INTO dataset_versions (dataset_id, version_number, snapshot_table, change_summary, row_count, created_by) VALUES ($1,$2,$3,$4,$5,$6)',
              [dstDatasetId, versionResult.rows[0].next_version, snapshotTable, 'Pipeline run ' + runId + ' pre-write snapshot', Number(oldCount.rows[0].count), req.user.id]
            );
            await txClient.query(`TRUNCATE TABLE ${destinationTable}`);
            const batchSize = 500;
            for (let i = 0; i < rows.length; i += batchSize) {
              const batch = rows.slice(i, i + batchSize);
              const vals = batch.map((row, bi) => `(${cols.map((c, ci) => `$${bi * cols.length + ci + 1}`).join(',')})`).join(',');
              const params = batch.flatMap(row => cols.map(c => row[c] == null ? null : String(row[c])));
              await txClient.query(`INSERT INTO ${destinationTable} (${cols.map(c=>quotePgIdentifier(c)).join(',')}) VALUES ${vals}`, params);
            }
            await txClient.query('UPDATE datasets SET row_count=$1, updated_at=NOW() WHERE id=$2', [rows.length, dstDatasetId]);
            await txClient.query('COMMIT');
            rollbackSnapshotCreated = true;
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
    } catch (e) { error = e.message; errorStatus = e.statusCode || 500; }

    await pool.query(
      'UPDATE pipeline_runs SET status=$1, finished_at=NOW(), rows_processed=$2, error_message=$3 WHERE id=$4',
      [error ? 'failed' : 'success', rowsProcessed, error, runId]
    );
    if (error) return res.status(errorStatus).json({ run_id: runId, status: 'failed', rowsProcessed, error });
    res.json({ run_id: runId, status: 'success', rowsProcessed, result, error: null, can_rollback: rollbackSnapshotCreated });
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

    // Get last successful run to confirm something ran
    const lastRun = await pool.query(
      `SELECT * FROM pipeline_runs WHERE pipeline_id=$1 AND status='success' ORDER BY finished_at DESC LIMIT 1`,
      [p.id]
    );
    if (!lastRun.rows.length) return res.status(400).json({ error: 'No successful run to roll back' });

    // Restore only the snapshot created immediately before this pipeline run.
    if (dst.dataset_id) {
      const dstDatasetId = Number(dst.dataset_id);
      if (!Number.isSafeInteger(dstDatasetId) || dstDatasetId <= 0) return res.status(400).json({ error: 'Invalid destination dataset ID' });
      const access = await pool.query(
        "SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')",
        [dstDatasetId, req.user.id, req.user.role]
      );
      if (!access.rows.length) return res.status(404).json({ error: 'Destination dataset not found or access denied' });

      const snapshotName = 'pipeline_snapshot_' + p.id + '_' + lastRun.rows[0].id;
      const ver = await pool.query(
        'SELECT snapshot_table FROM dataset_versions WHERE dataset_id=$1 AND snapshot_table=$2',
        [dstDatasetId, snapshotName]
      );
      if (ver.rows.length) {
        const snap = ver.rows[0].snapshot_table;
        const snapExists = await pool.query('SELECT to_regclass($1) AS table_name', [snap]);
        if (snapExists.rows[0].table_name) {
          const txClient = await pool.connect();
          const destinationTable = quotePgIdentifier('data_' + dstDatasetId);
          const snapshotTableSql = quotePgIdentifier(snap);
          try {
            await txClient.query('BEGIN');
            await txClient.query('TRUNCATE TABLE ' + destinationTable);
            await txClient.query('INSERT INTO ' + destinationTable + ' SELECT * FROM ' + snapshotTableSql);
            const cnt = await txClient.query('SELECT COUNT(*) FROM ' + destinationTable);
            await txClient.query('UPDATE datasets SET row_count=$1, updated_at=NOW() WHERE id=$2', [Number(cnt.rows[0].count), dstDatasetId]);
            await txClient.query('UPDATE pipeline_runs SET status=\'rolled_back\' WHERE id=$1', [lastRun.rows[0].id]);
            await txClient.query('COMMIT');
            return res.json({ message: 'Pipeline destination restored from its pre-run snapshot', rows: Number(cnt.rows[0].count) });
          } catch (txErr) {
            await txClient.query('ROLLBACK').catch(() => {});
            throw txErr;
          } finally {
            txClient.release();
          }
        }
      }
    }

    return res.status(409).json({ error: 'No restorable snapshot exists for the last successful run; the dataset was not changed.' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id/runs', authenticate, async (req, res) => {
  try {
    const owned = await pool.query('SELECT id FROM pipelines WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    if (!owned.rows.length) return res.status(404).json({ error: 'Pipeline not found' });
    const result = await pool.query('SELECT * FROM pipeline_runs WHERE pipeline_id=$1 ORDER BY started_at DESC LIMIT 20', [req.params.id]);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
