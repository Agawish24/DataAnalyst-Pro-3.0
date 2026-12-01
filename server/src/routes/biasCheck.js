const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { pyPost } = require('../utils/pythonClient');

const router = express.Router();

const HIGH_CARDINALITY_MAX = 10;

router.post('/:datasetId/run', authenticate, async (req, res) => {
  try {
    const { target_col, protected_col, feature_cols, task_type = 'classification', positive_class } = req.body;
    if (!target_col) return res.status(400).json({ error: 'target_col required' });
    if (!protected_col) return res.status(400).json({ error: 'protected_col required' });
    if (target_col === protected_col) return res.status(400).json({ error: 'Target and protected column must differ' });

    // Verify dataset ownership FIRST, before querying any data
    const metaResult = await pool.query(
      `SELECT * FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [req.params.datasetId, req.user.id, req.user.role]
    );
    if (!metaResult.rows.length) return res.status(404).json({ error: 'Dataset not found or access denied' });

    const dataResult = await pool.query(`SELECT * FROM data_${req.params.datasetId} LIMIT 5000`);
    const rows = dataResult.rows.map(r => { const { row_index, ...rest } = r; return rest; });
    if (rows.length < 20) return res.status(400).json({ error: 'Need at least 20 rows for bias analysis' });

    // Pre-check high-cardinality protected attribute
    const protectedValues = rows.map(r => r[protected_col]).filter(v => v != null);
    const uniqueProtected = new Set(protectedValues);
    const totalProtected = protectedValues.length;
    if (uniqueProtected.size > HIGH_CARDINALITY_MAX && uniqueProtected.size / totalProtected > 0.5) {
      const isNumeric = protectedValues.every(v => !isNaN(parseFloat(v)) && v !== '');
      if (isNumeric) {
        return res.status(400).json({
          error: `Protected column "${protected_col}" has ${uniqueProtected.size} unique values out of ${totalProtected} rows (high cardinality). Fairness comparison requires meaningful groups with sufficient observations. Choose a categorical column with few unique values (e.g. gender, region, category).`,
          high_cardinality: true,
          n_unique: uniqueProtected.size,
          total_rows: totalProtected,
        });
      }
      return res.status(400).json({
        error: `Protected column "${protected_col}" has ${uniqueProtected.size} unique values out of ${totalProtected} rows (high cardinality). Fairness comparison requires meaningful groups with sufficient observations.`,
        high_cardinality: true,
        n_unique: uniqueProtected.size,
        total_rows: totalProtected,
      });
    }

    const pyRes = await pyPost('/bias-check', { rows, target_col, protected_col, feature_cols, task_type, positive_class }, { timeout: 120000 });
    res.json({ ...pyRes.data, dataset: metaResult.rows[0]?.name });
  } catch (err) {
    if (err.code === 'ECONNREFUSED') return res.status(503).json({ error: 'Python ML service unavailable' });
    res.status(500).json({ error: err.response?.data?.error || err.message });
  }
});

module.exports = router;
