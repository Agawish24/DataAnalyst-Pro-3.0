const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { computeFullSummary, computeCorrelationMatrix } = require('../helpers/statsHelper');
const { getDataQuality } = require('../helpers/dataClean');

const router = express.Router();

// Root GET — list saved profiles (data_profiles uses generated_at, not created_at)
router.get('/', authenticate, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT dp.id, dp.dataset_id, dp.generated_at as created_at, d.name as dataset_name, d.row_count
       FROM data_profiles dp LEFT JOIN datasets d ON dp.dataset_id = d.id
       WHERE d.uploaded_by=$1 OR $2='admin'
       ORDER BY dp.generated_at DESC LIMIT 20`,
      [req.user.id, req.user.role]
    );
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

const generateProfile = async (datasetId, userId, userRole) => {
  // Verify ownership
  const dsCheck = await pool.query(
    `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
    [datasetId, userId, userRole]
  );
  if (!dsCheck.rows.length) return { error: 'Dataset not found or access denied' };

  const data = await pool.query(`SELECT * FROM data_${datasetId} LIMIT 5000`);
  const rows = data.rows.map(r => { const { row_index, ...rest } = r; return rest; });
  if (!rows.length) return null;
  const cols = Object.keys(rows[0]);
  const summary = computeFullSummary(rows);
  const quality = getDataQuality(rows);
  const correlation = computeCorrelationMatrix(rows);

  // Value counts for categorical
  const valueCounts = {};
  for (const col of cols) {
    if (summary[col]?.type === 'categorical') {
      const freq = {};
      rows.forEach(r => { const v = String(r[col] || ''); freq[v] = (freq[v] || 0) + 1; });
      valueCounts[col] = Object.entries(freq).sort((a,b)=>b[1]-a[1]).slice(0, 20).map(([v,c]) => ({ value: v, count: c, pct: +(c/rows.length*100).toFixed(1) }));
    }
  }

  // Sample data
  const sample = rows.slice(0, 5);
  const totalMissing = Object.values(quality.columns || {}).reduce((s, c) => s + c.missing, 0);
  const totalCells = rows.length * cols.length;

  return {
    overview: {
      rowCount: rows.length, columnCount: cols.length,
      numericColumns: cols.filter(c => summary[c]?.type === 'numeric').length,
      categoricalColumns: cols.filter(c => summary[c]?.type === 'categorical').length,
      totalMissing, missingPct: +(totalMissing / totalCells * 100).toFixed(1),
      duplicates: rows.length - new Set(rows.map(r => JSON.stringify(r))).size,
      memorySizeBytes: totalCells * 8,
    },
    columns: summary,
    quality,
    correlation,
    valueCounts,
    sample,
    generatedAt: new Date().toISOString(),
  };
};

// Auto-profile on demand or retrieve cached
router.get('/:datasetId', authenticate, async (req, res) => {
  try {
    const { refresh } = req.query;
    if (!refresh) {
      const cached = await pool.query(
        `SELECT dp.* FROM data_profiles dp JOIN datasets d ON dp.dataset_id = d.id
         WHERE dp.dataset_id=$1 AND (d.uploaded_by=$2 OR $3='admin')
         ORDER BY dp.generated_at DESC LIMIT 1`,
        [req.params.datasetId, req.user.id, req.user.role]
      );
      if (cached.rows.length) return res.json(cached.rows[0].profile_data);
    }
    const profile = await generateProfile(req.params.datasetId, req.user.id, req.user.role);
    if (profile?.error) return res.status(404).json({ error: profile.error });
    if (!profile) return res.status(404).json({ error: 'Dataset has no data' });
    await pool.query('INSERT INTO data_profiles (dataset_id, profile_data) VALUES ($1,$2)', [req.params.datasetId, JSON.stringify(profile)]);
    res.json(profile);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Trigger profiling (async)
router.post('/:datasetId/generate', authenticate, async (req, res) => {
  try {
    const profile = await generateProfile(req.params.datasetId, req.user.id, req.user.role);
    if (profile?.error) return res.status(404).json({ error: profile.error });
    if (!profile) return res.status(400).json({ error: 'No data to profile' });
    await pool.query('DELETE FROM data_profiles WHERE dataset_id=$1', [req.params.datasetId]);
    await pool.query('INSERT INTO data_profiles (dataset_id, profile_data) VALUES ($1,$2)', [req.params.datasetId, JSON.stringify(profile)]);
    res.json({ message: 'Profile generated', overview: profile.overview });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = { router, generateProfile };
