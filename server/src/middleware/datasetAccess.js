const pool = require('../db/pool');

const requireDatasetOwner = (paramName = 'datasetId') => async (req, res, next) => {
  const rawId = req.params[paramName];
  if (!/^[1-9]\d*$/.test(String(rawId || ''))) {
    return res.status(400).json({ error: 'Invalid dataset ID' });
  }

  try {
    const result = await pool.query(
      'SELECT id, uploaded_by FROM datasets WHERE id = $1',
      [rawId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Dataset not found' });

    const dataset = result.rows[0];
    if (req.user.role !== 'admin' && String(dataset.uploaded_by) !== String(req.user.id)) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    req.dataset = dataset;
    next();
  } catch (error) {
    req.app?.get('logger')?.error?.({ error }, 'Dataset authorization failed');
    return res.status(500).json({ error: 'Dataset access check failed' });
  }
};

module.exports = { requireDatasetOwner };
