const express = require('express');
const https = require('https');
const axios = require('axios');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { computeFullSummary, computeCorrelationMatrix } = require('../helpers/statsHelper');

const router = express.Router();
const { pyPost: pyPostBQ } = require('../utils/pythonClient');

// ── Groq AI helper ───────────────────────────────────────────────────────────
const groqChat = (messages, model = 'llama-3.1-8b-instant') => new Promise((resolve, reject) => {
  const body = JSON.stringify({ model, messages, max_tokens: 800, temperature: 0.4 });
  const req = https.request({
    hostname: 'api.groq.com', port: 443, path: '/openai/v1/chat/completions',
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'Content-Length': Buffer.byteLength(body) }
  }, res => {
    let d = '';
    res.on('data', c => d += c);
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch { reject(new Error('Groq parse error')); } });
  });
  req.on('error', reject);
  req.setTimeout(20000, () => req.destroy(new Error('Groq request timed out after 20 seconds')));
  req.write(body);
  req.end();
});

// ── Python multi-method anomaly detection ────────────────────────────────────
const sampleRowsEvenly = (rows, limit) => {
  if (rows.length <= limit) return rows;
  if (limit <= 1) return [rows[0]];
  return Array.from({ length: limit }, (_, i) =>
    rows[Math.round(i * (rows.length - 1) / (limit - 1))]
  );
};

const runMultiMethodAnomalyDetection = async (rows, numericCols, targetCol) => {
  try {
    const r = await pyPostBQ('/anomaly/multi-method', {
      rows,
      columns: numericCols,
      target_col: targetCol,
      zscore_threshold: 3.0,
      contamination: 0.05,
    }, { timeout: 50000 });
    return r.data;
  } catch (e) {
    return null; // graceful fallback
  }
};

// ── JS-side statistical detection (fallback + enrichment) ────────────────────
const jsSideDetection = (rows, targetCol, stats) => {
  const findings = [];
  if (!targetCol || !stats) return findings;

  // Outliers via IQR
  if (stats.outliers?.length > 0) {
    findings.push({
      type: 'outliers',
      severity: stats.outliers.length > 10 ? 'high' : 'medium',
      confidence: Math.min(1, stats.outliers.length / 20),
      title: `${stats.outliers.length} outlier${stats.outliers.length > 1 ? 's' : ''} detected in "${targetCol}"`,
      detail: `Values far outside normal range: ${stats.outliers.slice(0, 5).map(v => Number(v).toFixed(2)).join(', ')}. These records deviate significantly from the distribution.`,
      metric: targetCol,
      method: 'IQR',
    });
  }

  // Distribution skew
  if (Math.abs(stats.skewness || 0) > 1) {
    findings.push({
      type: 'distribution',
      severity: Math.abs(stats.skewness) > 2 ? 'high' : 'medium',
      confidence: Math.min(1, Math.abs(stats.skewness) / 3),
      title: `"${targetCol}" is ${stats.skewness > 0 ? 'right' : 'left'}-skewed (skewness = ${Number(stats.skewness).toFixed(2)})`,
      detail: `Non-normal distribution: Mean (${stats.mean}) is ${stats.skewness > 0 ? 'above' : 'below'} median (${stats.median}). This pattern often indicates outliers or data quality issues.`,
      metric: targetCol,
      method: 'Statistical',
    });
  }

  // Missing values
  const missingPct = ((rows.length - (stats.count ?? rows.length)) / rows.length * 100);
  if (missingPct > 5) {
    findings.push({
      type: 'missing_data',
      severity: missingPct > 20 ? 'high' : 'medium',
      confidence: Math.min(1, missingPct / 30),
      title: `${missingPct.toFixed(1)}% of "${targetCol}" values are missing`,
      detail: `Missing data may bias downstream aggregations and ML models. Consider imputation or upstream pipeline investigation.`,
      metric: targetCol,
      method: 'Statistical',
    });
  }

  return findings;
};

const formatAnomalyMethodSummary = (mlSummary) => {
  const labels = { zscore: 'Z-score', iqr: 'IQR', isolation_forest: 'Isolation Forest', dbscan: 'DBSCAN' };
  const executed = (mlSummary?.methods || []).map(method => labels[method] || method);
  const flagged = Object.entries(mlSummary?.methods_agreement || {}).map(([key, count]) => {
    const method = key.replace(/_flagged$/, '');
    return `${labels[method] || method} flagged ${count}`;
  });
  const skipped = Object.entries(mlSummary?.methods_skipped || {}).map(([method, reason]) =>
    `${labels[method] || method}: ${reason}`
  );
  return `${executed.length} detection methods executed (${executed.join(', ')}). ${flagged.join(', ')}.${skipped.length ? ` Skipped: ${skipped.join('; ')}` : ''}`;
};

// ── Groq prescriptive narrative ──────────────────────────────────────────────
const buildGroqNarrative = async (question, targetCol, stats, findings, mlSummary, governance) => {
  if (!process.env.GROQ_API_KEY) return buildFallbackNarrative(question, targetCol, stats, findings, mlSummary);

  const context = [
    `Question: "${question}"`,
    `Target metric: ${targetCol}`,
    stats ? `Stats: mean=${stats.mean}, std=${stats.std}, min=${stats.min}, max=${stats.max}` : '',
    mlSummary ? `ML Anomaly Detection: ${mlSummary.anomalies_found} anomalies found (${mlSummary.anomaly_rate}% of ${mlSummary.total_rows} rows). ${formatAnomalyMethodSummary(mlSummary)}` : '',
    findings.length > 0 ? `Statistical findings:\n${findings.map(f => `- [${f.severity.toUpperCase()}] ${f.title}: ${f.detail}`).join('\n')}` : 'No high-confidence findings from statistical analysis.',
    governance ? `Governance: Dataset "${governance.name}", v${governance.version || '1.0'}, imported ${governance.imported || 'recently'}, ${governance.row_count || '?'} rows.` : '',
  ].filter(Boolean).join('\n');

  try {
    const result = await groqChat([
      { role: 'system', content: 'You are a senior data analyst giving prescriptive insights. Be specific, actionable, and concise. Reference the actual metric names and numbers. Maximum 4 short paragraphs. No markdown headers, no bullet points in narrative.' },
      { role: 'user', content: `Analyze this data situation and give prescriptive recommendations:\n\n${context}` }
    ]);
    return result?.choices?.[0]?.message?.content || buildFallbackNarrative(question, targetCol, stats, findings, mlSummary);
  } catch {
    return buildFallbackNarrative(question, targetCol, stats, findings, mlSummary);
  }
};

const buildFallbackNarrative = (question, metric, stats, findings, mlSummary) => {
  if (!metric || !stats) return `Analysis of "${question}" requires numeric data. Ensure a numeric column is present in the dataset.`;

  const high = findings.filter(f => f.severity === 'high');
  const med = findings.filter(f => f.severity === 'medium');

  let text = `Root Cause Analysis: "${question}"\n\n`;
  text += `Key Metric: ${metric} · Range: ${stats.min} – ${stats.max} · Mean: ${stats.mean} · Std Dev: ${stats.std}\n\n`;

  if (mlSummary && mlSummary.anomalies_found > 0) {
    text += `Multi-Method Detection found ${mlSummary.anomalies_found} anomalous records (${mlSummary.anomaly_rate}% of data). ${formatAnomalyMethodSummary(mlSummary)} `;
    text += `${mlSummary.high_confidence || 0} records flagged with high confidence (≥75% method agreement).\n\n`;
  }

  if (high.length > 0) {
    text += `High-Priority Findings: ${high.map(f => f.title).join('; ')}.\n\n`;
  }
  if (med.length > 0) {
    text += `Contributing Factors: ${med.map(f => f.title).join('; ')}.\n\n`;
  }
  if (findings.length === 0 && (!mlSummary || mlSummary.anomalies_found === 0)) {
    text += `No anomalies were flagged by the available checks in this sample. This does not prove the metric is normal; consider expanding the sample, comparing against an external benchmark, or checking upstream data sources.`;
  }

  return text;
};

// ── Build recommended SQL queries ────────────────────────────────────────────
const buildSuggestedQueries = (targetCol, mentionedCols, categoricalCols, intent) => {
  const queries = [];
  if (!targetCol) return queries;

  queries.push({
    label: `Distribution of ${targetCol}`,
    sql: `SELECT MIN("${targetCol}") as min_val, MAX("${targetCol}") as max_val, AVG("${targetCol}") as avg_val, STDDEV("${targetCol}") as std_dev, COUNT(*) as total FROM dataset`,
  });

  if (mentionedCols.length > 1) {
    queries.push({
      label: `Compare ${mentionedCols[0]} vs ${mentionedCols[1]}`,
      sql: `SELECT "${mentionedCols[0]}", "${mentionedCols[1]}", COUNT(*) as count FROM dataset GROUP BY "${mentionedCols[0]}", "${mentionedCols[1]}" ORDER BY count DESC LIMIT 20`,
    });
  }

  if (intent.isAnomalyQuestion || intent.isDropQuestion) {
    queries.push({
      label: `Outlier rows in ${targetCol} (beyond 3σ)`,
      sql: `WITH stats AS (SELECT AVG("${targetCol}") as m, STDDEV("${targetCol}") as s FROM dataset)\nSELECT * FROM dataset, stats WHERE ABS("${targetCol}" - m) > 3 * s ORDER BY ABS("${targetCol}" - m) DESC LIMIT 50`,
    });
  }

  if (intent.isTrendQuestion) {
    queries.push({
      label: `${targetCol} trend over time`,
      sql: `SELECT DATE_TRUNC('month', created_at::date) as period, AVG("${targetCol}") as avg_value, COUNT(*) as volume FROM dataset GROUP BY period ORDER BY period`,
    });
  }

  categoricalCols.slice(0, 2).forEach(cat => {
    queries.push({
      label: `${targetCol} by ${cat}`,
      sql: `SELECT "${cat}", AVG("${targetCol}") as avg_value, STDDEV("${targetCol}") as std_dev, COUNT(*) as count FROM dataset GROUP BY "${cat}" ORDER BY avg_value DESC LIMIT 15`,
    });
  });

  queries.push({
    label: `Top 10 highest ${targetCol} records`,
    sql: `SELECT * FROM dataset ORDER BY "${targetCol}" DESC LIMIT 10`,
  });

  return queries;
};

// ── Build recommendations (intent-aware) ────────────────────────────────────
const buildRecommendations = (intent, findings, targetCol, mlSummary) => {
  const recs = [];

  if (mlSummary?.anomalies_found > 0) {
    const highConf = mlSummary.high_confidence || 0;
    if (highConf > 0) {
      recs.push(`${highConf} records show high agreement across the detection methods that successfully ran — investigate these rows for data quality issues, fraudulent entries, or genuine business events.`);
    }
    const topCol = Object.entries(mlSummary.column_anomaly_counts || {}).sort((a, b) => b[1] - a[1])[0];
    if (topCol) recs.push(`"${topCol[0]}" has the most anomalous values (${topCol[1]} flagged) — audit this column's data pipeline for ingestion errors or upstream source changes.`);
  }

  if (intent.isDropQuestion || intent.isWhyQuestion) {
    if (findings.some(f => f.type === 'outliers')) recs.push(`Investigate the ${findings.find(f => f.type === 'outliers')?.title?.match(/\d+/)?.[0] || ''} outlier records — they may be masking the true trend. Consider filtering or winsorizing before aggregation.`);
    const negCorr = findings.find(f => f.type === 'correlation' && f.correlation < -0.5);
    if (negCorr) recs.push(`"${negCorr.metric}" has a strong negative relationship with "${targetCol}" (r=${negCorr.correlation?.toFixed(2)}) — this variable likely explains the drop. Drill into segment-level breakdowns.`);
    recs.push(`Segment data by categorical dimensions and compare the ${targetCol} distribution across each segment to isolate where the anomaly is concentrated.`);
    recs.push(`Compare current period vs previous period with a time-based query to confirm whether this is a step-change or a gradual trend.`);
  }

  if (intent.isAnomalyQuestion) {
    recs.push('Cross-reference flagged rows with upstream data sources (ETL logs, API feeds, manual entry systems) to identify the root cause of data quality issues.');
    recs.push('Set up a threshold-based webhook alert to notify your team automatically when the anomaly rate exceeds 5%.');
  }

  if (intent.isTrendQuestion) {
    recs.push(`Use the Forecasting module to model ${targetCol} over time and detect structural breaks — particularly useful if the trend changed after a specific event.`);
    recs.push('Segment trends by category to confirm whether the pattern is uniform across all groups or driven by one outlier segment.');
  }

  if (intent.isGrowthQuestion || intent.isWhatQuestion) {
    const corrFinding = findings.find(f => f.type === 'correlation');
    if (corrFinding) recs.push(`"${corrFinding.metric}" shows the strongest relationship with "${targetCol}" (r=${corrFinding.correlation?.toFixed(2)}) — prioritize this variable in your growth model.`);
    recs.push(`Apply the AutoML module to automatically discover which features have the largest impact on ${targetCol} across the full feature set.`);
  }

  if (intent.isCompareQuestion) {
    recs.push(`Use the Pivot Table to compare ${targetCol} across multiple dimensions simultaneously — group by two categorical variables to find the combination driving the most variance.`);
  }

  return recs.slice(0, 5);
};

// ── Core analysis engine ─────────────────────────────────────────────────────
const analyzeRootCause = async (question, datasetId, userId, userRole) => {
  const parsedDatasetId = Number(datasetId);
  if (!Number.isSafeInteger(parsedDatasetId) || parsedDatasetId <= 0) return { error: 'Invalid dataset ID' };
  // 1. Verify ownership before interpolating the numeric table identifier.
  const dsCheck = await pool.query(
    `SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
    [parsedDatasetId, userId, userRole]
  );
  if (!dsCheck.rows.length) return { error: 'Dataset not found or access denied' };

  // 2. Fetch data
  const [dataResult, datasetMeta] = await Promise.all([
    pool.query(`SELECT * FROM data_${parsedDatasetId} ORDER BY md5(row_index::text || ':' || $1::text) LIMIT 5000`, [parsedDatasetId]),
    pool.query('SELECT * FROM datasets WHERE id=$1', [parsedDatasetId]),
  ]);

  const sourceRowIndices = dataResult.rows.map(row => Number(row.row_index));
  const rows = dataResult.rows.map(r => { const { row_index, ...rest } = r; return rest; });
  if (!rows.length) return { error: 'No data' };
  const anomalySampleSourceIndices = sampleRowsEvenly(sourceRowIndices, 3000);

  const ds = datasetMeta.rows[0];
  const governance = ds ? {
    name: ds.name,
    version: '1.0',
    row_count: ds.row_count || rows.length,
    imported: ds.created_at ? new Date(ds.created_at).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' }) : 'Unknown',
    dataset_id: parsedDatasetId,
    checksum: ds.checksum || null,
    source_type: ds.source_type || 'uploaded',
  } : null;

  const summary = computeFullSummary(rows);
  const correlation = computeCorrelationMatrix(rows);
  const cols = Object.keys(rows[0]);
  const numericCols = cols.filter(c => summary[c]?.type === 'numeric');
  const categoricalCols = cols.filter(c => summary[c]?.type === 'categorical');

  const q = question.toLowerCase();
  const isDropQuestion = /drop|declin|decreas|fell|lower|reduc|down/i.test(q);
  const isGrowthQuestion = /grow|increas|rise|up|higher|improv/i.test(q);
  const isAnomalyQuestion = /anomaly|anomalies|outlier|spike|unusual|weird|strange/i.test(q);
  const isTrendQuestion = /trend|over time|period|quarter|month|week/i.test(q);
  const isCompareQuestion = /compar|versus|vs|between|difference/i.test(q);
  const isWhyQuestion = /why|reason|cause|root|explain/i.test(q);
  const isWhatQuestion = /what|which|top|best|worst/i.test(q);
  const intent = { isDropQuestion, isGrowthQuestion, isAnomalyQuestion, isTrendQuestion, isCompareQuestion, isWhyQuestion, isWhatQuestion };

  const mentionedCols = cols.filter(c => q.includes(c.toLowerCase().replace(/_/g, ' ')) || q.includes(c.toLowerCase()));
  const mentionedNumeric = mentionedCols.filter(c => numericCols.includes(c));
  const targetCol = mentionedNumeric[0] || numericCols[0];
  const targetStats = targetCol ? summary[targetCol] : null;

  // 2. Run multi-method ML anomaly detection + JS statistical detection in parallel
  const anomalySampleRows = sampleRowsEvenly(rows, 3000);
  const [mlResult] = await Promise.all([
    numericCols.length > 0 ? runMultiMethodAnomalyDetection(anomalySampleRows, numericCols.slice(0, 8), targetCol) : Promise.resolve(null),
  ]);
  const mappedAnomalies = (mlResult?.anomalies || []).map(anomaly => ({
    ...anomaly,
    source_row_index: anomalySampleSourceIndices[Number(anomaly.row_index)] ?? null,
  }));
  const mappedSeries = (mlResult?.series || []).map(point => ({
    ...point,
    source_row_index: anomalySampleSourceIndices[Number(point.index)] ?? null,
  }));

  // 3. JS-side statistical findings
  let findings = jsSideDetection(rows, targetCol, targetStats);

  // 4. Add correlation findings
  if (correlation.columns?.length > 1 && targetCol) {
    const corrs = correlation.columns
      .filter(c => c !== targetCol)
      .map(c => ({ col: c, r: correlation.matrix?.[targetCol]?.[c] || 0 }))
      .filter(x => Math.abs(x.r) > 0.4)
      .sort((a, b) => Math.abs(b.r) - Math.abs(a.r));

    corrs.slice(0, 2).forEach(({ col, r }) => {
      findings.push({
        type: 'correlation',
        severity: Math.abs(r) > 0.7 ? 'high' : 'medium',
        confidence: Math.min(1, (Math.abs(r) - 0.4) / 0.6),
        title: `${r > 0 ? 'Positive' : 'Negative'} correlation: "${col}" ↔ "${targetCol}" (r=${r.toFixed(2)})`,
        detail: `Pearson r = ${r.toFixed(2)}. In this sample, "${col}" has a ${r > 0 ? 'positive' : 'negative'} linear association with "${targetCol}" (r² = ${(r * r).toFixed(2)}). This is an association, not evidence of causation or statistical significance.`,
        metric: col,
        correlation: r,
        method: 'Pearson',
      });
    });
  }

  // 5. Promote ML anomaly findings into the findings list
  const mlSummary = mlResult?.summary ? {
    ...mlResult.summary,
    methods: mlResult.methods || [],
    methods_skipped: mlResult.methods_skipped || {},
  } : null;
  if (mlSummary && mlSummary.anomalies_found > 0) {
    findings.unshift({
      type: 'ml_anomalies',
      severity: mlSummary.anomaly_rate > 10 ? 'high' : 'medium',
      confidence: Math.min(1, mlSummary.high_confidence / Math.max(1, mlSummary.anomalies_found)),
      title: `${mlSummary.anomalies_found} anomalous records detected (${mlSummary.anomaly_rate}% of data)`,
      detail: `${formatAnomalyMethodSummary(mlSummary)} ${mlSummary.high_confidence || 0} records show high agreement across the methods that successfully ran.`,
      metric: targetCol,
      method: 'Multi-Method ML',
      mlSummary,
    });
  }

  // Sort by severity + confidence
  const sev = { high: 3, medium: 2, low: 1 };
  findings.sort((a, b) => (sev[b.severity] - sev[a.severity]) || (b.confidence - a.confidence));

  // 6. Build recommendations + queries
  const recommendations = buildRecommendations(intent, findings, targetCol, mlSummary);
  const suggestedQueries = buildSuggestedQueries(targetCol, mentionedCols, categoricalCols, intent);

  // 7. AI narrative via Groq
  const narrative = await buildGroqNarrative(question, targetCol, targetStats, findings, mlSummary, governance);

  // 8. Fetch lineage info (non-blocking)
  let lineage = null;
  try {
    const lin = await pool.query('SELECT * FROM lineage_events WHERE dataset_id=$1 ORDER BY created_at DESC LIMIT 1', [parsedDatasetId]);
    if (lin.rows.length) lineage = { event: lin.rows[0].event_type, timestamp: lin.rows[0].created_at, actor: lin.rows[0].actor };
  } catch {}

  return {
    question,
    targetMetric: targetCol,
    intent,
    findings,
    recommendations,
    suggestedQueries,
    narrative,
    anomalyData: mlResult ? {
      series: mappedSeries,
      sample_row_indices: anomalySampleSourceIndices,
      anomalies: mappedAnomalies,
      summary: mlSummary,
      colStats: mlResult.col_stats,
      numericCols: mlResult.numeric_cols,
      chartColumn: mlSummary?.chart_column || targetCol,
    } : null,
    governance,
    lineage,
    dataOverview: {
      rows: rows.length,
      sourceRowsTotal: Number(ds?.row_count) || rows.length,
      rowsSampled: rows.length < (Number(ds?.row_count) || rows.length),
      anomalyRowsAnalyzed: Math.min(rows.length, 3000),
      anomalySampleStrategy: 'Deterministic pseudo-random sample across the full dataset, then evenly spaced down to 3,000 rows for anomaly analysis',
      numericColumns: numericCols.length,
      categoricalColumns: categoricalCols.length,
      columns: cols.length,
    },
  };
};

// ── Routes ───────────────────────────────────────────────────────────────────
const handleAnalyze = async (req, res) => {
  try {
    const { question, datasetId, dataset_id } = req.body || {};
    const dsId = datasetId ?? dataset_id;
    if (typeof question !== 'string' || !question.trim()) return res.status(400).json({ error: 'Question required' });
    if (dsId === undefined || dsId === null || dsId === '') return res.status(400).json({ error: 'Dataset required' });
    const analysis = await analyzeRootCause(question, dsId, req.user.id, req.user.role);
    if (analysis.error) return res.status(404).json({ error: analysis.error });
    let historyId = null;
    let historySaved = true;
    try {
      const saved = await pool.query(
        'INSERT INTO business_questions (user_id, dataset_id, question, answer) VALUES ($1,$2,$3,$4) RETURNING id',
        [req.user.id, dsId, question, JSON.stringify(analysis)]
      );
      historyId = saved.rows[0]?.id ?? null;
      historySaved = historyId !== null;
    } catch (historyError) {
      historySaved = false;
      console.error('[business-questions] History persistence failed:', historyError.message);
    }
    res.json({ ...analysis, historySaved, ...(historyId !== null ? { historyId } : {}) });
  } catch (err) { res.status(500).json({ error: err.message }); }
};

router.post('/', authenticate, handleAnalyze);
router.post('/answer', authenticate, handleAnalyze);
router.post('/analyze', authenticate, handleAnalyze);

router.get('/', authenticate, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM business_questions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [req.user.id]);
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/suggestions/:datasetId', authenticate, async (req, res) => {
  try {
    const ds = await pool.query(
      `SELECT id, schema FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3='admin')`,
      [req.params.datasetId, req.user.id, req.user.role]
    );
    if (!ds.rows.length) return res.status(404).json({ error: 'Not found' });
    const schema = ds.rows[0].schema || [];
    // Dataset schemas are stored as [{ name, type }, ...]; retain compatibility
    // with older object-shaped metadata without treating array indexes as columns.
    const fields = Array.isArray(schema)
      ? schema.filter(field => field && typeof field.name === 'string')
      : Object.entries(schema).map(([name, type]) => ({ name, type }));
    const cols = fields.map(field => field.name);
    const numCols = fields
      .filter(field => ['numeric', 'float', 'integer', 'number', 'double', 'decimal'].includes(String(field.type).toLowerCase()))
      .map(field => field.name);
    const catCols = fields
      .filter(field => ['text', 'varchar', 'string', 'categorical', 'character'].includes(String(field.type).toLowerCase()))
      .map(field => field.name);
    const suggestions = [
      `Why are there anomalies in ${numCols[0] || 'the main metric'}?`,
      `What are the top drivers of ${numCols[1] || numCols[0] || 'performance'}?`,
      `Which ${catCols[0] || 'category'} has the highest ${numCols[0] || 'value'}?`,
      `How does ${numCols[0] || 'metric A'} correlate with ${numCols[1] || 'metric B'}?`,
      `What caused the drop in ${numCols[0] || 'revenue'}?`,
      `Which segments are underperforming this period?`,
      `Where are the outliers in this dataset?`,
      `What are the top 5 ${catCols[0] || 'categories'} by ${numCols[0] || 'value'}?`,
    ];
    res.json(suggestions);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
