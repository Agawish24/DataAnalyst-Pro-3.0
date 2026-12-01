const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { pyPost, PYTHON_SERVICE } = require('../utils/pythonClient');

const router = express.Router();

const pythonUnavailable = (res, reason = 'not configured') => {
  if (reason === 'not configured') {
    return res.status(503).json({ error: 'Python ML service not configured' });
  }
  return res.status(503).json({ error: 'Python ML service unavailable' });
};

const getDatasetRows = async (datasetId, limit = 5000) => {
  const data = await pool.query(`SELECT * FROM data_${datasetId} LIMIT $1`, [limit]);
  return data.rows.map(r => { const { row_index, ...rest } = r; return rest; });
};

const requirePython = (res) => {
  if (!process.env.PYTHON_SERVICE_URL) {
    return pythonUnavailable(res, 'not configured');
  }
  return null;
};

router.post('/:datasetId/regression', authenticate, async (req, res) => {
  try {
    const pythonCheck = requirePython(res);
    if (pythonCheck) return pythonCheck;
    const datasetId = req.params.datasetId;
    const ds = await pool.query(
      `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(datasetId);
    const { x_column, y_column, target_column, target_col, feature_columns, feature_cols, target, features, ...rest } = req.body;
    const payload = { data: rows, target: target || y_column || target_column || target_col, features: features || feature_columns || feature_cols || (x_column ? [x_column] : undefined), ...rest };
    const response = await pyPost('/analytics/regression', payload, { timeout: 30000 });
    res.json(response.data);
  } catch (err) {
    if (err.code === 'ECONNREFUSED') return pythonUnavailable(res, 'unreachable');
    res.status(500).json({ error: err.response?.data?.error || err.message });
  }
});

router.post('/:datasetId/clustering', authenticate, async (req, res) => {
  try {
    const pythonCheck = requirePython(res);
    if (pythonCheck) return pythonCheck;
    const datasetId = req.params.datasetId;
    const ds = await pool.query(
      `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(datasetId);
    const response = await pyPost('/analytics/clustering', { data: rows, ...req.body }, { timeout: 30000 });
    res.json(response.data);
  } catch (err) {
    if (err.code === 'ECONNREFUSED') return pythonUnavailable(res, 'unreachable');
    res.status(500).json({ error: err.response?.data?.error || err.message });
  }
});

router.post('/:datasetId/classification', authenticate, async (req, res) => {
  try {
    const pythonCheck = requirePython(res);
    if (pythonCheck) return pythonCheck;
    const datasetId = req.params.datasetId;
    const ds = await pool.query(
      `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(datasetId);
    const { target_column, targetColumn, feature_columns, featureColumns, target, features, ...rest } = req.body;
    const payload = { data: rows, target: target || target_column || targetColumn, features: features || feature_columns || featureColumns, ...rest };
    const response = await pyPost('/analytics/classification', payload, { timeout: 30000 });
    res.json(response.data);
  } catch (err) {
    if (err.code === 'ECONNREFUSED') return pythonUnavailable(res, 'unreachable');
    res.status(500).json({ error: err.response?.data?.error || err.message });
  }
});

router.post('/:datasetId/forecast', authenticate, async (req, res) => {
  try {
    const pythonCheck = requirePython(res);
    if (pythonCheck) return pythonCheck;
    const datasetId = req.params.datasetId;
    const ds = await pool.query(
      `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(datasetId);
    const { dateCol, valueCol, date_col, value_col, ...rest } = req.body;
    const payload = { data: rows, date_column: dateCol || date_col || req.body.date_column, value_column: valueCol || value_col || req.body.value_column, ...rest };
    const response = await pyPost('/analytics/forecast', payload, { timeout: 60000 });
    res.json(response.data);
  } catch (err) {
    if (err.code === 'ECONNREFUSED') return pythonUnavailable(res, 'unreachable');
    res.status(500).json({ error: err.response?.data?.error || err.message });
  }
});

router.get('/:datasetId/outliers', authenticate, async (req, res) => {
  try {
    const pythonCheck = requirePython(res);
    if (pythonCheck) return pythonCheck;
    const datasetId = req.params.datasetId;
    const ds = await pool.query(
      `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(datasetId);
    const response = await pyPost('/analytics/outliers', { data: rows, ...req.query }, { timeout: 15000 });
    res.json(response.data);
  } catch (err) {
    if (err.code === 'ECONNREFUSED') return pythonUnavailable(res, 'unreachable');
    res.status(500).json({ error: err.response?.data?.error || err.message });
  }
});

router.post('/:datasetId/prescriptive', authenticate, async (req, res) => {
  try {
    const pythonCheck = requirePython(res);
    if (pythonCheck) return pythonCheck;
    const datasetId = req.params.datasetId;
    const ds = await pool.query(
      `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(datasetId, 3000);
    const { target_column, target_col, target, ...rest } = req.body;
    const payload = { rows, target_col: target_col || target_column || target, ...rest };
    const response = await pyPost('/prescriptive', payload, { timeout: 60000 });
    res.json(response.data);
  } catch (err) {
    if (err.code === 'ECONNREFUSED') return pythonUnavailable(res, 'unreachable');
    res.status(500).json({ error: err.response?.data?.error || err.message });
  }
});

router.post('/:datasetId/prophet', authenticate, async (req, res) => {
  try {
    const pythonCheck = requirePython(res);
    if (pythonCheck) return pythonCheck;
    const datasetId = req.params.datasetId;
    const ds = await pool.query(
      `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(datasetId, 5000);
    const { dateCol, valueCol, ...rest } = req.body;
    const payload = { rows, date_col: dateCol || req.body.date_col, value_col: valueCol || req.body.value_col, ...rest };
    const response = await pyPost('/prophet-forecast', payload, { timeout: 120000 });
    res.json(response.data);
  } catch (err) {
    if (err.code === 'ECONNREFUSED') return pythonUnavailable(res, 'unreachable');
    res.status(500).json({ error: err.response?.data?.error || err.message });
  }
});

router.post('/:datasetId/root-cause', authenticate, async (req, res) => {
  try {
    const pythonCheck = requirePython(res);
    if (pythonCheck) return pythonCheck;
    const datasetId = req.params.datasetId;
    const ds = await pool.query(
      `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(datasetId, 5000);
    const { target_column, target_col, target, ...rest } = req.body;
    const payload = { rows, target_col: target_col || target_column || target, ...rest };
    const response = await pyPost('/root-cause', payload, { timeout: 30000 });
    res.json(response.data);
  } catch (err) {
    if (err.code === 'ECONNREFUSED') return pythonUnavailable(res, 'unreachable');
    res.status(500).json({ error: err.response?.data?.error || err.message });
  }
});

router.get('/:datasetId/summary', authenticate, async (req, res) => {
  try {
    const ds = await pool.query(
      `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [req.params.datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(req.params.datasetId, 5000);
    const { computeFullSummary } = require('../helpers/statsHelper');
    const { getDataQuality } = require('../helpers/dataClean');
    const summary = computeFullSummary(rows);
    const quality = getDataQuality(rows);
    res.json({ summary, quality, rowCount: rows.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:datasetId/correlation', authenticate, async (req, res) => {
  try {
    const ds = await pool.query(
      `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [req.params.datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(req.params.datasetId, 5000);
    const { computeCorrelationMatrix } = require('../helpers/statsHelper');
    const correlation = computeCorrelationMatrix(rows);
    res.json({ correlation, rowCount: rows.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
