const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { pyPost } = require('../utils/pythonClient');

const router = express.Router();

router.post('/:datasetId/explain', authenticate, async (req, res) => {
  try {
    const { target_col, feature_cols, task_type = 'auto' } = req.body;
    if (!target_col) return res.status(400).json({ error: 'target_col required' });

    // Verify dataset ownership FIRST, before querying any data
    const metaResult = await pool.query(
      `SELECT * FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [req.params.datasetId, req.user.id, req.user.role]
    );
    if (!metaResult.rows.length) return res.status(404).json({ error: 'Dataset not found or access denied' });

    const dataResult = await pool.query(`SELECT * FROM data_${req.params.datasetId} LIMIT 3000`);
    const rows = dataResult.rows.map(r => { const { row_index, ...rest } = r; return rest; });
    if (!rows.length) return res.status(400).json({ error: 'Dataset has no data' });

    const pyRes = await pyPost('/explain', { rows, target_col, feature_cols, task_type }, { timeout: 120000 });
    res.json({ ...pyRes.data, dataset: metaResult.rows[0]?.name });
  } catch (err) {
    if (err.code === 'ECONNREFUSED') return res.status(503).json({ error: 'Python ML service unavailable' });
    res.status(500).json({ error: err.response?.data?.error || err.message });
  }
});

module.exports = router;
