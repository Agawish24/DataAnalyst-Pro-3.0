const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { pyPost, PYTHON_SERVICE, respondPythonError } = require('../utils/pythonClient');

const router = express.Router();

const pythonUnavailable = (res, reason = 'not configured') => {
  if (reason === 'not configured') {
    return res.status(503).json({ error: 'Python ML service not configured' });
  }
  return res.status(503).json({ error: 'Python ML service unavailable' });
};

const getDatasetRows = async (datasetId, limit = 5000, strategy = 'representative', includeSourceIndices = false) => {
  const parsedDatasetId = Number(datasetId);
  if (!Number.isSafeInteger(parsedDatasetId) || parsedDatasetId <= 0) throw new Error('Invalid dataset ID');
  const parsedLimit = Number.parseInt(limit, 10);
  const safeLimit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 10000) : 5000;
  const tableName = `data_${parsedDatasetId}`;
  const data = strategy === 'time-series'
    ? await pool.query(
        `WITH ranked AS (
           SELECT t.*,
             ROW_NUMBER() OVER (ORDER BY row_index ASC) AS __internal_sample_rank,
             COUNT(*) OVER () AS __internal_sample_total
           FROM ${tableName} t
         )
         SELECT * FROM ranked
         WHERE FLOOR((__internal_sample_rank - 1)::numeric * $1 / __internal_sample_total)
            <> FLOOR((__internal_sample_rank - 2)::numeric * $1 / __internal_sample_total)
         ORDER BY __internal_sample_rank
         LIMIT $1`,
        [safeLimit]
      )
    : await pool.query(
        `SELECT * FROM ${tableName}
         ORDER BY md5(row_index::text || ':' || $1::text)
         LIMIT $2`,
        [parsedDatasetId, safeLimit]
      );
  const rows = data.rows.map(r => {
    const { row_index, __internal_sample_rank, __internal_sample_total, ...rest } = r;
    return rest;
  });
  return includeSourceIndices
    ? { rows, sourceRowIndices: data.rows.map(row => Number(row.row_index)) }
    : rows;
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
    const sample = await getDatasetRows(datasetId, 5000, 'representative', true);
    const { x_column, y_column, target_column, target_col, feature_columns, feature_cols, target, features, ...rest } = req.body;
    const payload = { ...rest, data: sample.rows, target: target || y_column || target_column || target_col, features: features || feature_columns || feature_cols || (x_column ? [x_column] : undefined) };
    const response = await pyPost('/analytics/regression', payload, { timeout: 40000 });
    const { prediction_indices, ...result } = response.data;
    const predictions = (result.predictions || []).map((prediction, index) => ({
      ...prediction,
      source_row_index: sample.sourceRowIndices[prediction_indices?.[index] ?? index] ?? null,
    }));
    res.json({ ...result, predictions, sample_strategy: 'deterministic representative sample across the full dataset' });
  } catch (err) {
    return respondPythonError(res, err);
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
    const sample = await getDatasetRows(datasetId, 5000, 'representative', true);
    const response = await pyPost('/analytics/clustering', { ...req.body, data: sample.rows }, { timeout: 40000 });
    const { sample_indices, ...result } = response.data;
    const samplePoints = (result.sample_points || []).map((point, index) => ({
      ...point,
      source_row_index: sample.sourceRowIndices[sample_indices?.[index] ?? index] ?? null,
    }));
    res.json({ ...result, sample_points: samplePoints, sample_strategy: 'deterministic representative sample across the full dataset' });
  } catch (err) {
    return respondPythonError(res, err);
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
    const payload = { ...rest, data: rows, target: target || target_column || targetColumn, features: features || feature_columns || featureColumns };
    const response = await pyPost('/analytics/classification', payload, { timeout: 40000 });
    res.json(response.data);
  } catch (err) {
    return respondPythonError(res, err);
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
    const rows = await getDatasetRows(datasetId, 5000, 'time-series');
    const { dateCol, valueCol, date_col, value_col, ...rest } = req.body;
    const payload = { ...rest, data: rows, date_column: dateCol || date_col || req.body.date_column, value_column: valueCol || value_col || req.body.value_column };
    const response = await pyPost('/analytics/forecast', payload, { timeout: 70000 });
    res.json(response.data);
  } catch (err) {
    return respondPythonError(res, err);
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
    const sample = await getDatasetRows(datasetId, 5000, 'representative', true);
    const response = await pyPost('/analytics/outliers', { ...req.query, data: sample.rows }, { timeout: 25000 });
    const sourceIndex = index => sample.sourceRowIndices[Number(index)] ?? null;
    const mappedOutlierIndices = (response.data.outlier_indices || []).map(sourceIndex);
    const mappedSample = (response.data.sample || []).map((row, index) => ({
      ...row,
      source_row_index: sourceIndex(response.data.sample_indices?.[index] ?? index),
    }));
    res.json({
      ...response.data,
      outlier_indices: mappedOutlierIndices,
      sample: mappedSample,
      sample_strategy: 'deterministic representative sample across the full dataset',
    });
  } catch (err) {
    return respondPythonError(res, err);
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
    const payload = { ...rest, rows, target_col: target_col || target_column || target };
    const response = await pyPost('/prescriptive', payload, { timeout: 70000 });
    res.json(response.data);
  } catch (err) {
    return respondPythonError(res, err);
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
    const rows = await getDatasetRows(datasetId, 5000, 'time-series');
    const { dateCol, valueCol, ...rest } = req.body;
    const payload = { ...rest, rows, date_col: dateCol || req.body.date_col, value_col: valueCol || req.body.value_col };
    const response = await pyPost('/prophet-forecast', payload, { timeout: 110000 });
    res.json(response.data);
  } catch (err) {
    return respondPythonError(res, err);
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
    const payload = { ...rest, rows, target_col: target_col || target_column || target };
    const response = await pyPost('/root-cause', payload, { timeout: 50000 });
    res.json(response.data);
  } catch (err) {
    return respondPythonError(res, err);
  }
});

router.get('/:datasetId/summary', authenticate, async (req, res) => {
  try {
    const ds = await pool.query(
      `SELECT id, row_count FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [req.params.datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(req.params.datasetId, 5000);
    const { computeFullSummary } = require('../helpers/statsHelper');
    const { getDataQuality } = require('../helpers/dataClean');
    const summary = computeFullSummary(rows);
    const quality = getDataQuality(rows);
    res.json({ summary, quality, rowCount: Number(ds.rows[0].row_count) || rows.length, sampledRowCount: rows.length, sampleStrategy: 'deterministic representative sample across the full dataset' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:datasetId/correlation', authenticate, async (req, res) => {
  try {
    const ds = await pool.query(
      `SELECT id, row_count FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [req.params.datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const rows = await getDatasetRows(req.params.datasetId, 5000);
    const { computeCorrelationMatrix } = require('../helpers/statsHelper');
    const correlation = computeCorrelationMatrix(rows);
    res.json({ correlation, rowCount: Number(ds.rows[0].row_count) || rows.length, sampledRowCount: rows.length, sampleStrategy: 'deterministic representative sample across the full dataset' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
