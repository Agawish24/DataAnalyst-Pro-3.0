// Convert any value to a number — handles dates (→ epoch ms), numeric strings, booleans
const toNumeric = (val) => {
  if (val === null || val === undefined || val === '') return NaN;
  const n = Number(val);
  if (Number.isFinite(n)) return n;
  // ISO date / datetime strings
  const d = new Date(val);
  if (Number.isFinite(d.getTime())) return d.getTime();
  return NaN;
};

const isDateLike = (vals) => {
  const nonEmpty = vals.filter(v => v !== null && v !== undefined && v !== '');
  if (!nonEmpty.length) return false;
  // Sample evenly across the column so a sorted/prefix-only upload does not
  // misclassify a mixed or date-typed column based on its first 20 rows.
  const sample = nonEmpty.length <= 20
    ? nonEmpty
    : Array.from({ length: 20 }, (_, i) => nonEmpty[Math.round(i * (nonEmpty.length - 1) / 19)]);
  const parseable = sample.filter(v => Number.isFinite(new Date(v).getTime()) && !Number.isFinite(Number(v)));
  return parseable.length > sample.length * 0.7;
};

// Compute a quantile using linear interpolation (type 7, same as R/default in numpy)
const quantile = (sorted, q) => {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0];
  const pos = q * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] * (hi - pos) + sorted[hi] * (pos - lo);
};

const computeStats = (rows, column) => {
  const raw = rows.map(r => r[column]);
  const vals = raw.map(toNumeric).filter(Number.isFinite);
  if (!vals.length) return null;
  const sorted = [...vals].sort((a, b) => a - b);
  const n = vals.length;
  const mean = vals.reduce((a, b) => a + b, 0) / n;
  // Population variance (explicitly labeled)
  const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const std = Math.sqrt(variance);
  const q1 = quantile(sorted, 0.25);
  const median = quantile(sorted, 0.5);
  const q3 = quantile(sorted, 0.75);
  const freq = new Map();
  vals.forEach(v => freq.set(v, (freq.get(v) || 0) + 1));
  const maxFreq = Math.max(...freq.values());
  const modes = [...freq.entries()]
    .filter(([_, c]) => c === maxFreq)
    .map(([v]) => v)
    .sort((a, b) => a - b);
  const mode = maxFreq === 1 && n > 1 ? null : (modes.length === 1 ? modes[0] : modes);
  const iqr = q3 - q1;
  const outliers = vals.filter(v => v < q1 - 1.5 * iqr || v > q3 + 1.5 * iqr);
  // Standardized skewness (adjusted Fisher-Pearson)
  let skewness = 0;
  if (std > 0 && n > 2) {
    const m3 = vals.reduce((a, b) => a + ((b - mean) / std) ** 3, 0) / n;
    skewness = (Math.sqrt(n * (n - 1)) / (n - 2)) * m3;
  }
  const populationVariance = variance;
  const populationStandardDeviation = std;
  // Sample variance (n-1 denominator) and sample standard deviation
  const sampleVariance = n > 1 ? vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) : null;
  const sampleStandardDeviation = sampleVariance !== null ? Math.sqrt(sampleVariance) : null;
  return {
    count: n,
    mean: +mean.toFixed(4),
    median: +median.toFixed(4),
    mode,
    min: sorted[0],
    max: sorted[n - 1],
    range: sorted[n - 1] - sorted[0],
    // Population variance/std (divides by n) — descriptive statistics for the full dataset
    populationVariance: +populationVariance.toFixed(4),
    populationStandardDeviation: +populationStandardDeviation.toFixed(4),
    // Sample variance/std (divides by n-1) — inferential statistics for estimating population params
    sampleVariance: sampleVariance !== null ? +sampleVariance.toFixed(4) : null,
    sampleStandardDeviation: sampleStandardDeviation !== null ? +sampleStandardDeviation.toFixed(4) : null,
    // Legacy aliases (population) for backward compatibility
    variance: +variance.toFixed(4),
    std: +std.toFixed(4),
    q1: +q1.toFixed(4),
    q3: +q3.toFixed(4),
    iqr: +iqr.toFixed(4),
    skewness: +skewness.toFixed(4),
    outliers,
  };
};

const computeCorrelation = (rows, col1, col2) => {
  const pairs = rows
    .map(r => [toNumeric(r[col1]), toNumeric(r[col2])])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
  if (pairs.length < 2) return null;
  const n = pairs.length;
  const xs = pairs.map(p => p[0]);
  const ys = pairs.map(p => p[1]);
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  const num = pairs.reduce((a, [x, y]) => a + (x - mx) * (y - my), 0);
  const denX = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  const denY = ys.reduce((a, y) => a + (y - my) ** 2, 0);
  const den = Math.sqrt(denX * denY);
  // Constant column → correlation is undefined, return null
  if (denX === 0 || denY === 0) return null;
  return +(num / den).toFixed(4);
};

const computeFullSummary = (rows) => {
  if (!rows.length) return {};
  const cols = Object.keys(rows[0]);
  const summary = Object.create(null);
  for (const col of cols) {
    const allVals = rows.map(r => r[col]);
    const vals = allVals.filter(v => v !== null && v !== undefined && v !== '');
    const totalCount = rows.length;
    const nonNullCount = vals.length;
    const missing = totalCount - nonNullCount;
    const missingPct = +((missing / totalCount) * 100).toFixed(1);

    if (!nonNullCount) {
      summary[col] = { type: 'empty', count: 0, unique: 0, missing, missingPct, topValues: [] };
      continue;
    }

    const nums = vals.map(toNumeric).filter(Number.isFinite);
    const parsedDates = vals.map(v => new Date(v)).filter(d => Number.isFinite(d.getTime()));
    const dateCol = isDateLike(vals) && parsedDates.length > vals.length * 0.7;

    if (dateCol) {
      // Date column — show as categorical, do NOT compute epoch correlation stats
      const freq = new Map();
      vals.forEach(v => {
        const d = new Date(v);
        const key = Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : String(v);
        freq.set(key, (freq.get(key) || 0) + 1);
      });
      const topValues = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([v, c]) => ({ value: v, count: c }));
      summary[col] = {
        type: 'date',
        count: nonNullCount,
        unique: freq.size,
        missing, missingPct,
        topValues,
        min: parsedDates.length ? new Date(Math.min(...parsedDates.map(d => d.getTime()))).toISOString().slice(0, 10) : null,
        max: parsedDates.length ? new Date(Math.max(...parsedDates.map(d => d.getTime()))).toISOString().slice(0, 10) : null,
      };
    } else if (nums.length > vals.length * 0.5) {
      // Numeric column
      summary[col] = { type: 'numeric', missing, missingPct, ...computeStats(rows, col) };
    } else {
      // Categorical column
      const freq = new Map();
      vals.forEach(v => {
        const key = String(v);
        freq.set(key, (freq.get(key) || 0) + 1);
      });
      const topValues = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([v, c]) => ({ value: v, count: c }));
      summary[col] = { type: 'categorical', count: nonNullCount, unique: freq.size, missing, missingPct, topValues };
    }
  }
  return summary;
};

// Generate natural-language narrative for a correlation matrix
const generateCorrelationNarratives = (matrix, columns) => {
  const narratives = [];
  const STRONG = 0.6, MODERATE = 0.3;

  // Find all notable pairs (avoid duplicates)
  const seen = new Set();
  const notable = [];
  for (const r of columns) {
    for (const c of columns) {
      if (r === c) continue;
      const key = [r, c].sort().join('|||');
      if (seen.has(key)) continue;
      seen.add(key);
      const val = matrix[r]?.[c];
      if (val !== null && val !== undefined) notable.push({ r, c, val });
    }
  }
  notable.sort((a, b) => Math.abs(b.val) - Math.abs(a.val));

  // Top strong positive correlations
  const strongPos = notable.filter(x => x.val >= STRONG);
  if (strongPos.length) {
    const top3 = strongPos.slice(0, 3);
    narratives.push(`Strong positive relationships: ${top3.map(x => `${x.r} ↔ ${x.c} (+${x.val.toFixed(2)})`).join(', ')}.`);
  }

  // Top strong negative correlations
  const strongNeg = notable.filter(x => x.val <= -MODERATE);
  if (strongNeg.length) {
    const top2 = strongNeg.slice(0, 2);
    narratives.push(`Negative relationships: ${top2.map(x => `${x.r} ↔ ${x.c} (${x.val.toFixed(2)})`).join(', ')}.`);
  }

  // Per-column narrative for top correlated column
  for (const col of columns) {
    const partners = columns
      .filter(c => c !== col && matrix[col]?.[c] !== null)
      .map(c => ({ col: c, val: matrix[col][c] }))
      .filter(x => Math.abs(x.val) >= STRONG)
      .sort((a, b) => Math.abs(b.val) - Math.abs(a.val))
      .slice(0, 3);

    if (partners.length) {
      const parts = partners.map(p => {
        const dir = p.val > 0 ? 'positively' : 'negatively';
        return `${p.col} (${p.val > 0 ? '+' : ''}${p.val.toFixed(2)}, ${dir})`;
      });
      narratives.push(`${col} is strongly correlated with: ${parts.join(', ')}.`);
    }
  }

  // Date column warning — exclude date columns from correlation narratives
  const dateCols = columns.filter(c => {
    const row = matrix[c];
    return row && Object.values(row).every(v => v === null || v === undefined);
  });
  if (dateCols.length) {
    narratives.push(`Note: Temporal columns (${dateCols.join(', ')}) are excluded from correlation — Pearson correlation is not meaningful for dates.`);
  }

  if (!narratives.length) narratives.push('No strong correlations detected. The variables in this dataset appear largely independent.');
  return narratives;
};

const computeCorrelationMatrix = (rows) => {
  if (!rows.length) return { columns: [], matrix: {}, narratives: [] };
  const cols = Object.keys(rows[0]).filter(col => {
    const vals = rows.map(r => r[col]).filter(v => v !== null && v !== undefined && v !== '');
    // Exclude date-like columns — Pearson correlation is not meaningful for dates
    if (isDateLike(vals)) return false;
    const nums = vals.map(toNumeric).filter(Number.isFinite);
    // Only include columns that are predominantly numeric
    return nums.length > rows.length * 0.5;
  });
  const matrix = Object.create(null);
  for (const c1 of cols) {
    matrix[c1] = Object.create(null);
    for (const c2 of cols) matrix[c1][c2] = computeCorrelation(rows, c1, c2);
  }
  const narratives = generateCorrelationNarratives(matrix, cols);
  return { columns: cols, matrix, narratives };
};

module.exports = { computeStats, computeCorrelation, computeFullSummary, computeCorrelationMatrix, generateCorrelationNarratives };
