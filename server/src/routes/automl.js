const express = require('express');
const https = require('https');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { pyPost, PYTHON_SERVICE, respondPythonError } = require('../utils/pythonClient');

const router = express.Router();

const MAX_PYTHON_PAYLOAD_BYTES = 8 * 1024 * 1024;
const fitTrainingPayload = (payload, minimumRows = 20) => {
  let rows = payload.data;
  let fittedPayload = payload;
  let bytes = Buffer.byteLength(JSON.stringify(fittedPayload), 'utf8');
  while (bytes > MAX_PYTHON_PAYLOAD_BYTES && rows.length > minimumRows) {
    const nextLength = Math.max(minimumRows, Math.floor(rows.length * 0.8));
    if (nextLength === rows.length) break;
    rows = rows.slice(0, nextLength);
    fittedPayload = { ...payload, data: rows };
    bytes = Buffer.byteLength(JSON.stringify(fittedPayload), 'utf8');
  }
  return { payload: fittedPayload, bytes, ok: bytes <= MAX_PYTHON_PAYLOAD_BYTES };
};

const pythonUnavailable = (res, reason = 'not configured') => {
  if (reason === 'not configured') {
    return res.status(503).json({ error: 'Python ML service not configured' });
  }
  return res.status(503).json({ error: 'Python ML service unavailable' });
};

const requirePython = (res) => {
  if (!process.env.PYTHON_SERVICE_URL) {
    return pythonUnavailable(res, 'not configured');
  }
  return null;
};

// ── Groq AI helper ───────────────────────────────────────────────────────────
const groqChat = (messages, model = 'llama-3.1-8b-instant') => new Promise((resolve, reject) => {
  const body = JSON.stringify({ model, messages, max_tokens: 500, temperature: 0.35 });
  const req = https.request({
    hostname: 'api.groq.com', port: 443, path: '/openai/v1/chat/completions',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'Content-Length': Buffer.byteLength(body) }
  }, res => {
    let d = '';
    res.on('data', c => d += c);
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch { reject(new Error('parse error')); } });
  });
  req.on('error', reject);
  req.setTimeout(20000, () => req.destroy(new Error('Groq request timed out after 20 seconds')));
  req.write(body); req.end();
});

// ── AI narrative: why the winning model won ──────────────────────────────────
const buildNarrative = async (mlData, datasetName, targetCol) => {
  const { best_model, best_score, metric, all_scores, feature_importance, task_type, sample_size } = mlData;

  if (!best_model || best_score === null || best_score === undefined || !Number.isFinite(Number(best_score))) {
    return 'No model completed cross-validation successfully. Check the dataset features and target distribution, then try again.';
  }

  const formatScore = (score) => {
    if (score === null || score === undefined || !Number.isFinite(Number(score))) return 'failed';
    return metric === 'r2' ? Number(score).toFixed(3) : `${(Number(score) * 100).toFixed(1)}%`;
  };

  const scoreLines = Object.entries(all_scores || {})
    .sort(([, a], [, b]) => {
      const scoreA = a === null || a === undefined || !Number.isFinite(Number(a)) ? -Infinity : Number(a);
      const scoreB = b === null || b === undefined || !Number.isFinite(Number(b)) ? -Infinity : Number(b);
      return scoreB - scoreA;
    })
    .map(([m, score]) => `${m}: ${formatScore(score)}`)
    .join(', ');

  const topFeatures = Object.entries(feature_importance || {})
    .sort(([, a], [, b]) => b - a).slice(0, 3)
    .map(([f, v]) => `${f} (${(v * 100).toFixed(1)}%)`)
    .join(', ');

  const rankedScores = Object.entries(all_scores || {})
    .filter(([, score]) => score !== null && score !== undefined && Number.isFinite(Number(score)))
    .sort(([, a], [, b]) => Number(b) - Number(a));
  const runner = rankedScores[1];
  const gap = runner ? Number(best_score) - Number(runner[1]) : null;
  const gapText = gap === null ? '' : metric === 'r2'
    ? `, ahead of ${runner[0]} by ${gap.toFixed(3)} R²`
    : `, outperforming ${runner[0]} by ${(gap * 100).toFixed(1)} percentage points`;
  const topFeat = Object.entries(feature_importance || {}).sort(([, a], [, b]) => b - a)[0];

  const fallback = `${best_model} achieved the highest ${metric} of ${formatScore(best_score)}` +
    gapText + '. ' +
    (topFeat ? `The top predictor is "${topFeat[0]}" (${(topFeat[1] * 100).toFixed(1)}% importance). ` : '') +
    `Focus data collection efforts on high-importance features to improve model performance further.`;

  if (!process.env.GROQ_API_KEY) return fallback;

  try {
    const r = await groqChat([
      { role: 'system', content: 'You explain ML results in 2-3 sentences of plain business language. Be specific about which model won and why, what the top features mean, and one actionable next step. No markdown, no bullet points.' },
      { role: 'user', content: `AutoML results on "${datasetName}" (${sample_size?.toLocaleString()} rows), predicting "${targetCol}" (${task_type}).\nWinner: ${best_model} — ${metric}=${formatScore(best_score)}\nAll models: ${scoreLines}\nTop features: ${topFeatures || 'N/A'}\n\nExplain why ${best_model} won, what the top features reveal, and one business action.` }
    ]);
    return r?.choices?.[0]?.message?.content || fallback;
  } catch {
    return fallback;
  }
};

// ── Task-type detection ──────────────────────────────────────────────────────
const detectTaskType = (rows, targetCol, requested) => {
  if (requested && requested !== 'auto') return requested;
  // Inspect the full bounded training sample, not only its first 50 rows:
  // uploaded rows may be grouped or ordered, making a prefix misleading.
  const values = rows.map(r => r[targetCol])
    .filter(v => v !== null && v !== undefined && String(v).trim() !== '');
  if (!values.length) return 'classification';
  const numericValues = values.map(Number).filter(Number.isFinite);
  const numericRatio = numericValues.length / values.length;
  const uniqueNumeric = new Set(numericValues).size;
  // A few malformed cells should not turn an otherwise continuous target
  // into a classification problem; the Python service filters those rows.
  return (numericRatio >= 0.8 && uniqueNumeric > 10) ? 'regression' : 'classification';
};

// ── Single-dataset run ────────────────────────────────────────────────────────
router.post('/:datasetId/run', authenticate, async (req, res) => {
  try {
    const pythonCheck = requirePython(res);
    if (pythonCheck) return pythonCheck;
    const { target_col, feature_cols, task_type } = req.body;
    if (typeof target_col !== 'string' || !target_col) return res.status(400).json({ error: 'target_col required' });
    if (feature_cols !== undefined && (!Array.isArray(feature_cols) || feature_cols.some(col => typeof col !== 'string') || new Set(feature_cols).size !== feature_cols.length)) {
      return res.status(400).json({ error: 'feature_cols must be a list of unique column names' });
    }
    if (task_type !== undefined && !['auto', 'classification', 'regression'].includes(task_type)) return res.status(400).json({ error: 'Invalid task_type' });

    const datasetId = Number(req.params.datasetId);
    if (!Number.isSafeInteger(datasetId) || datasetId <= 0) return res.status(400).json({ error: 'Invalid dataset ID' });
    const ds = await pool.query(
      `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Dataset not found' });

    const [dataResult, countResult, metaResult] = await Promise.all([
      pool.query(`SELECT * FROM data_${datasetId} ORDER BY md5(row_index::text || ':' || $1::text) LIMIT 3000`, [datasetId]),
      pool.query(`SELECT COUNT(*)::int AS total_rows FROM data_${datasetId}`),
      pool.query('SELECT * FROM datasets WHERE id=$1', [datasetId]),
    ]);

    const rows = dataResult.rows.map(r => { const { row_index, ...rest } = r; return rest; });
    const sourceRowsTotal = countResult.rows[0]?.total_rows ?? rows.length;
    const datasetName = metaResult.rows[0]?.name || `Dataset ${req.params.datasetId}`;
    const detectedTask = detectTaskType(rows, target_col, task_type);
    const runAt = new Date().toISOString();
    const fitted = fitTrainingPayload({ data: rows, target_col, feature_cols, task_type: detectedTask });
    if (!fitted.ok) return res.status(413).json({ error: 'Training payload exceeds the 8 MiB Python-service limit even after reducing the sample; select fewer columns or shorten text fields.' });

    const pyRes = await pyPost('/automl', fitted.payload, { timeout: 230000 });

    const mlData = pyRes.data;

    const [narrative] = await Promise.all([
      buildNarrative(mlData, datasetName, target_col),
    ]);

    const governance = {
      dataset_id: parseInt(req.params.datasetId),
      dataset_name: datasetName,
      dataset_version: metaResult.rows[0]?.version || '1.0',
      target_col,
      task_type: detectedTask,
      run_at: runAt,
      run_at_display: new Date(runAt).toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }),
      sample_size: mlData.sample_size,
      source_rows_total: sourceRowsTotal,
      rows_loaded_for_training: rows.length,
      sampling: sourceRowsTotal > rows.length
        ? 'Deterministic pseudo-random sample of up to 3,000 rows, keyed by row_index and dataset ID'
        : 'All available rows loaded',
      models_compared: Object.keys(mlData.all_scores || {}).length,
    };

    const [saved] = await Promise.all([
      pool.query(
        `INSERT INTO automl_runs (user_id, dataset_id, target_col, feature_cols, task_type, best_model, best_score, results)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [req.user.id, req.params.datasetId, target_col, feature_cols || [], detectedTask,
         mlData.best_model, mlData.best_score, JSON.stringify(mlData)]
      ),
      pool.query(
        `INSERT INTO lineage_events (dataset_id, event_type, actor, metadata) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [req.params.datasetId, 'automl_run', `user:${req.user.id}`,
         JSON.stringify({ best_model: mlData.best_model, score: mlData.best_score, metric: mlData.metric, run_at: runAt, models_compared: governance.models_compared })]
      ).catch(() => {}),
    ]);

    res.json({ ...mlData, runId: saved.rows[0].id, narrative, governance });
  } catch (err) {
    if (err.code === '42P01' || err.message?.includes('does not exist')) return res.status(404).json({ error: 'Dataset data table not found — run the seed script or select a different dataset.' });
    return respondPythonError(res, err);
  }
});

// ── Cross-dataset AutoML ──────────────────────────────────────────────────────
router.post('/cross-dataset', authenticate, async (req, res) => {
  try {
    const pythonCheck = requirePython(res);
    if (pythonCheck) return pythonCheck;
    const { dataset_ids, join_key, target_col, feature_cols, task_type } = req.body;
    if (!Array.isArray(dataset_ids) || dataset_ids.length < 2 || dataset_ids.length > 5) return res.status(400).json({ error: 'Provide between 2 and 5 dataset_ids' });
    const parsedDatasetIds = dataset_ids.map(id => Number(id));
    if (parsedDatasetIds.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(parsedDatasetIds).size !== parsedDatasetIds.length) {
      return res.status(400).json({ error: 'dataset_ids must contain unique positive integer IDs' });
    }
    if (typeof target_col !== 'string' || !target_col) return res.status(400).json({ error: 'target_col required' });
    if (join_key !== undefined && join_key !== null && join_key !== '' && typeof join_key !== 'string') return res.status(400).json({ error: 'join_key must be a column name' });
    if (feature_cols !== undefined && (!Array.isArray(feature_cols) || feature_cols.some(col => typeof col !== 'string') || new Set(feature_cols).size !== feature_cols.length)) {
      return res.status(400).json({ error: 'feature_cols must be a list of unique column names' });
    }
    if (task_type !== undefined && !['auto', 'classification', 'regression'].includes(task_type)) return res.status(400).json({ error: 'Invalid task_type' });

    // Verify ownership of all datasets
    for (const id of parsedDatasetIds) {
      const dsCheck = await pool.query(
        `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
        [id, req.user.id, req.user.role]
      );
      if (!dsCheck.rows.length) return res.status(404).json({ error: `Dataset ${id} not found or access denied` });
    }

    const [sourceData, metas] = await Promise.all([
      Promise.all(parsedDatasetIds.map(async id => {
        const [data, count] = await Promise.all([
          pool.query(`SELECT * FROM data_${id} ORDER BY md5(row_index::text || ':' || $1::text) LIMIT 2000`, [id]),
          pool.query(`SELECT COUNT(*)::int AS total_rows FROM data_${id}`),
        ]);
        return {
          rows: data.rows.map(row => { const { row_index, ...rest } = row; return rest; }),
          totalRows: count.rows[0]?.total_rows ?? data.rows.length,
        };
      })),
      Promise.all(parsedDatasetIds.map(id =>
        pool.query('SELECT name FROM datasets WHERE id=$1', [id]).then(r => r.rows[0]?.name || `Dataset ${id}`)
      )),
    ]);
    const allRows = sourceData.map(source => source.rows);
    const sourceRowsTotal = sourceData.map(source => source.totalRows);

    // Union-stack all sources, or perform a true inner join across every
    // selected dataset. Preserve duplicate-key matches and prevent non-key
    // column collisions from silently overwriting values from earlier sources.
    let merged;
    let joinColumnMappings = [];
    if (join_key) {
      if (allRows.some(rows => rows.length && !Object.prototype.hasOwnProperty.call(rows[0], join_key))) {
        return res.status(400).json({ error: `Join key "${join_key}" must exist in every source dataset` });
      }
      const usedColumns = new Set(Object.keys(allRows[0][0] || {}));
      const joinRows = [allRows[0]];
      joinColumnMappings = parsedDatasetIds.map((id, index) => ({ dataset_id: id, columns: {} }));
      for (const col of Object.keys(allRows[0][0] || {})) joinColumnMappings[0].columns[col] = col;

      for (let sourceIndex = 1; sourceIndex < allRows.length; sourceIndex++) {
        const sourceId = parsedDatasetIds[sourceIndex];
        const sourceColumns = Object.keys(allRows[sourceIndex][0] || {});
        const mapping = {};
        for (const col of sourceColumns) {
          let mappedName = col;
          if (col !== join_key && usedColumns.has(mappedName)) {
            mappedName = col + '__dataset_' + sourceId;
            let suffix = 2;
            while (usedColumns.has(mappedName)) mappedName = col + '__dataset_' + sourceId + '_' + suffix++;
          }
          mapping[col] = mappedName;
          usedColumns.add(mappedName);
        }
        joinColumnMappings[sourceIndex].columns = mapping;
        joinRows.push(allRows[sourceIndex].map(row => {
          const mapped = {};
          for (const [col, value] of Object.entries(row)) mapped[mapping[col] || col] = value;
          return mapped;
        }));
      }

      merged = joinRows[0].filter(row => row[join_key] != null);
      for (let sourceIndex = 1; sourceIndex < joinRows.length && merged.length; sourceIndex++) {
        const lookup = new Map();
        for (const sourceRow of joinRows[sourceIndex]) {
          const key = sourceRow[join_key];
          if (key === null || key === undefined) continue;
          const normalizedKey = String(key);
          if (!lookup.has(normalizedKey)) lookup.set(normalizedKey, []);
          lookup.get(normalizedKey).push(sourceRow);
        }
        const joined = [];
        for (const baseRow of merged) {
          const matches = lookup.get(String(baseRow[join_key])) || [];
          for (const match of matches) {
            joined.push({ ...baseRow, ...match });
            if (joined.length >= 3000) break;
          }
          if (joined.length >= 3000) break;
        }
        merged = joined;
      }
      merged = merged.filter(row => row[target_col] != null);
    } else {
      merged = allRows.flat().filter(row => row[target_col] != null).slice(0, 3000);
    }

    if (merged.length < 20) return res.status(400).json({ error: 'Merged dataset has fewer than 20 valid rows — try union-stack mode (no join key) or check that the target column exists in both datasets' });

    const detectedTask = detectTaskType(merged, target_col, task_type);
    const runAt = new Date().toISOString();
    const fitted = fitTrainingPayload({ data: merged, target_col, feature_cols, task_type: detectedTask });
    if (!fitted.ok) return res.status(413).json({ error: 'Merged training payload exceeds the 8 MiB Python-service limit even after reducing the sample; select fewer columns or shorten text fields.' });

    const pyRes = await pyPost('/automl', fitted.payload, { timeout: 230000 });

    const mlData = pyRes.data;
    const datasetLabel = metas.join(' + ');
    const narrative = await buildNarrative(mlData, datasetLabel, target_col);

    const governance = {
      datasets: parsedDatasetIds.map((id, i) => ({ id, name: metas[i] })),
      merge_strategy: join_key ? `inner join on "${join_key}"` : 'union-stack',
      merged_rows: fitted.payload.data.length,
      rows_before_payload_cap: merged.length,
      payload_bytes: fitted.bytes,
      source_rows_total: sourceRowsTotal,
      rows_loaded_per_source: allRows.map(rows => rows.length),
      sampling: 'Deterministic pseudo-random sample of up to 2,000 rows per source, keyed by row_index and dataset ID; merged training data is capped at 3,000 rows',
      column_mappings: joinColumnMappings,
      target_col,
      task_type: detectedTask,
      run_at: runAt,
      run_at_display: new Date(runAt).toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }),
      models_compared: Object.keys(mlData.all_scores || {}).length,
    };

    res.json({ ...mlData, narrative, governance, cross_dataset: true, dataset_label: datasetLabel });
  } catch (err) {
    return respondPythonError(res, err);
  }
});

// ── History ───────────────────────────────────────────────────────────────────
router.get('/runs', authenticate, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT ar.*, d.name as dataset_name
       FROM automl_runs ar LEFT JOIN datasets d ON ar.dataset_id=d.id
       WHERE ar.user_id=$1 ORDER BY ar.created_at DESC LIMIT 20`,
      [req.user.id]
    );
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/runs/:id', authenticate, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM automl_runs WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
