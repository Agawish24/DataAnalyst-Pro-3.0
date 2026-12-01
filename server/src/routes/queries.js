const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');

const router = express.Router();
const MAX_SQL_LENGTH = 100_000;
const STATEMENT_TIMEOUT_MS = 10_000;

// PostgreSQL enforces READ ONLY at transaction level; this intentionally replaces
// fragile prefix/comment stripping checks that can be bypassed by SQL syntax.
function validateSQL(sql) {
  if (typeof sql !== 'string' || !sql.trim()) return 'SQL is required';
  if (sql.length > MAX_SQL_LENGTH) return 'Query exceeds the maximum allowed length';
  if (sql.includes('\u0000')) return 'SQL contains an invalid character';
  return null;
}

async function executeSQL(req, res) {
  const { sql, datasetId } = req.body || {};
  const validationError = validateSQL(sql);
  if (validationError) return res.status(400).json({ error: validationError });
  if (datasetId != null && !/^[1-9]\d*$/.test(String(datasetId))) {
    return res.status(400).json({ error: 'Invalid dataset ID' });
  }
  if (/\b(?:FROM|JOIN)\s+dataset\b/i.test(sql) && !datasetId) {
    return res.status(400).json({ error: 'No dataset selected — select a dataset before running this query.' });
  }

  let resolvedSQL = sql;
  if (datasetId) {
    const ds = await pool.query('SELECT id, uploaded_by FROM datasets WHERE id=$1', [datasetId]);
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    if (req.user.role !== 'admin' && ds.rows[0].uploaded_by !== req.user.id) {
      return res.status(403).json({ error: 'You do not have access to this dataset' });
    }
    resolvedSQL = sql.replace(/\b(from|join)\s+dataset\b/gi, (m, keyword) => keyword + ' data_' + String(datasetId));
  }

  const client = await pool.connect();
  const started = Date.now();
  let result;
  try {
    await client.query('BEGIN READ ONLY');
    await client.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`);
    await client.query('SET LOCAL idle_in_transaction_session_timeout = 15000');
    result = await client.query(resolvedSQL);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const executionTime = Date.now() - started;
  await pool.query(
    'INSERT INTO queries (dataset_id, user_id, sql_text, result_rows, execution_time_ms) VALUES ($1,$2,$3,$4,$5)',
    [datasetId || null, req.user.id, sql, result.rowCount || 0, executionTime]
  );
  const { logAction } = require('../utils/auditLog');
  logAction({ userId: req.user.id, action: 'run_query', resourceType: 'dataset', resourceId: datasetId || null, meta: { rowCount: result.rowCount, executionTime, command: result.command }, ipAddress: req.ip });
  res.json({ rows: result.rows, rowCount: result.rowCount, executionTime, columns: result.fields?.map(f => f.name) || [], command: result.command || null });
}

const wrappedExecute = async (req, res) => {
  try { await executeSQL(req, res); }
  catch (err) { res.status(400).json({ error: 'Query failed. Check syntax, permissions, and query limits.' }); }
};
router.post('/', authenticate, wrappedExecute);
router.post('/execute', authenticate, wrappedExecute);

router.get('/history', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT q.*, d.name as dataset_name FROM queries q LEFT JOIN datasets d ON q.dataset_id=d.id
       WHERE q.user_id=$1 ORDER BY q.created_at DESC LIMIT 50`, [req.user.id]);
    res.json(result.rows);
  } catch { res.status(500).json({ error: 'Unable to retrieve query history' }); }
});

router.get('/tables/:datasetId', authenticate, async (req, res) => {
  try {
    if (!/^[1-9]\d*$/.test(req.params.datasetId)) return res.status(400).json({ error: 'Invalid dataset ID' });
    const ds = await pool.query('SELECT * FROM datasets WHERE id=$1', [req.params.datasetId]);
    if (!ds.rows.length) return res.status(404).json({ error: 'Not found' });
    if (req.user.role !== 'admin' && ds.rows[0].uploaded_by !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
    const cols = await pool.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name=$1 AND column_name != 'row_index' ORDER BY ordinal_position`, [`data_${req.params.datasetId}`]);
    res.json({ tableName: `data_${req.params.datasetId}`, alias: 'dataset', columns: cols.rows, dataset: ds.rows[0] });
  } catch { res.status(500).json({ error: 'Unable to retrieve table metadata' }); }
});
module.exports = router;