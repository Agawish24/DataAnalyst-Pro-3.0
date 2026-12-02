const removeDuplicates = (rows) => {
  const seen = new Set();
  return rows.filter(row => {
    const key = JSON.stringify(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const fillMissingValues = (rows, strategy = 'none', columns = []) => {
  if (!rows.length) return rows;
  const targetCols = columns.length ? columns : Object.keys(rows[0]);
  const stats = Object.create(null);
  for (const col of targetCols) {
    const vals = rows.map(r => r[col]).filter(v => v !== null && v !== undefined && v !== '');
    const nums = vals.map(Number).filter(Number.isFinite);
    if (nums.length) {
      const sorted = [...nums].sort((a, b) => a - b);
      const n = sorted.length;
      const mean = nums.reduce((a, b) => a + b, 0) / n;
      // Median: average of two middle values for even-sized datasets
      const median = n % 2 === 1
        ? sorted[Math.floor(n / 2)]
        : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
      // Mode: most frequent value; if tie, return smallest value; null if all unique
      const freq = new Map();
      nums.forEach(v => freq.set(v, (freq.get(v) || 0) + 1));
      const maxFreq = Math.max(...freq.values());
      const modes = [...freq.entries()]
        .filter(([_, c]) => c === maxFreq)
        .map(([v]) => v)
        .sort((a, b) => a - b);
      const mode = maxFreq === 1 && n > 1 ? null : modes[0];
      stats[col] = { mean, median, mode, isNumeric: true };
    } else {
      const freq = new Map();
      vals.forEach(v => freq.set(v, (freq.get(v) || 0) + 1));
      const maxFreq = Math.max(...freq.values());
      const modes = [...freq.entries()]
        .filter(([_, c]) => c === maxFreq)
        .map(([v]) => v)
        .sort();
      const mode = maxFreq === 1 && vals.length > 1 ? null : modes[0];
      stats[col] = { mode, isNumeric: false };
    }
  }
  const cleanedRows = [];
  for (const row of rows) {
    const newRow = { ...row };
    let shouldDrop = false;
    for (const col of targetCols) {
      const isEmpty = newRow[col] === null || newRow[col] === undefined || newRow[col] === '';
      if (!isEmpty || !stats[col]) continue;
      if (strategy === 'drop') {
        shouldDrop = true;
        break;
      }
      if (strategy === 'mean' && stats[col].isNumeric) newRow[col] = stats[col].mean;
      else if (strategy === 'median' && stats[col].isNumeric) newRow[col] = stats[col].median;
      else if (strategy === 'mode') newRow[col] = stats[col].mode;
      else if (strategy === 'zero') newRow[col] = 0;
    }
    if (!shouldDrop) cleanedRows.push(newRow);
  }
  return cleanedRows;
};

const dropMissingRows = (rows, columns = []) => {
  const targetCols = columns.length ? columns : Object.keys(rows[0] || {});
  return rows.filter(row =>
    targetCols.every(col => row[col] !== null && row[col] !== undefined && row[col] !== '')
  );
};

const normalizeColumn = (rows, column, method = 'minmax') => {
  const vals = rows.map(r => parseFloat(r[column])).filter(Number.isFinite);
  if (!vals.length) return rows;
  const min = Math.min(...vals), max = Math.max(...vals);
  const mean = vals.reduce((a,b)=>a+b,0)/vals.length;
  const std = Math.sqrt(vals.reduce((a,b)=>a+(b-mean)**2,0)/vals.length);
  return rows.map(row => {
    const val = parseFloat(row[column]);
    if (!Number.isFinite(val)) return row;
    let normalized;
    if (method === 'minmax') normalized = max === min ? 0 : (val - min) / (max - min);
    else if (method === 'zscore') normalized = std === 0 ? 0 : (val - mean) / std;
    else normalized = val;
    return { ...row, [column]: Math.round(normalized * 10000) / 10000 };
  });
};

const trimStrings = (rows) =>
  rows.map(row => Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v])
  ));

// Compute a quantile using linear interpolation (type 7, same as R default / numpy default).
// Expects `sorted` to be already sorted in ascending order. `q` must be in [0, 1].
// Returns null for empty input; returns the single element for n === 1.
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

const renameColumns = (rows, mapping) =>
  rows.map(row => Object.fromEntries(
    Object.entries(row).map(([k, v]) => [
      Object.prototype.hasOwnProperty.call(mapping, k) && mapping[k] ? mapping[k] : k,
      v,
    ])
  ));

// Remove rows beyond a scale-normalized threshold. MAD is the default for robustness.
const removeOutliers = (rows, column, threshold = 3, method = 'mad') => {
  const vals = rows.map(r => parseFloat(r[column])).filter(Number.isFinite);
  if (vals.length < 4) return rows;
  let center, scale;
  if (method === 'mad') {
    const s = [...vals].sort((a,b)=>a-b);
    const median = s.length % 2 === 1
      ? s[Math.floor(s.length / 2)]
      : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
    const absDev = vals.map(v => Math.abs(v - median)).sort((a,b)=>a-b);
    const madMedian = absDev.length % 2 === 1
      ? absDev[Math.floor(absDev.length / 2)]
      : (absDev[absDev.length / 2 - 1] + absDev[absDev.length / 2]) / 2;
    center = median;
    // Zero MAD means more than 50% of values equal the median, but outliers may still exist
    // (e.g. [1, 1, 1, 1, 100] has MAD=0 but 100 is extreme). Fall back to IQR-based scale.
    if (madMedian === 0) {
      const q1 = quantile(s, 0.25);
      const q3 = quantile(s, 0.75);
      const iqr = q3 - q1;
      // IQR estimates normal-distribution sigma as IQR / 1.349.
      // If both MAD and IQR are zero, use the degenerate-spread rule below:
      // values different from the median are outliers, on either side.
      scale = iqr > 0 ? iqr / 1.349 : null;
    } else {
      scale = madMedian * 1.4826; // consistency constant for normal distribution
    }
  } else {
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const std = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
    center = mean;
    // Zero standard deviation means all values identical — no outliers possible
    scale = std === 0 ? null : std;
  }
  return rows.filter(row => {
    const v = parseFloat(row[column]);
    if (!Number.isFinite(v)) return true;
    // For zero standard deviation all values equal the center. For zero MAD
    // and zero IQR, flag any non-median value symmetrically.
    if (scale === null) return method === 'mad' ? v === center : true;
    return Math.abs(v - center) <= threshold * scale;
  });
};

// Cast column values to a target type (numeric, text, date)
const convertType = (rows, column, targetType) => {
  return rows.map(row => {
    const val = row[column];
    let converted = val;
    if (targetType === 'numeric') {
      // Strip leading currency symbols, whitespace, commas — but validate complete number
      const cleaned = String(val).replace(/^[\s$€£¥₹₽]+/, '').replace(/,/g, '').trim();
      // Only accept if the entire cleaned string is a valid number (no trailing garbage)
      const isValidNumber = /^[+-]?(\d+\.?\d*|\.\d+)$/.test(cleaned);
      const n = isValidNumber ? parseFloat(cleaned) : NaN;
      converted = isNaN(n) || cleaned === '' ? null : n;
    } else if (targetType === 'integer') {
      const cleaned = String(val).replace(/^[\s$€£¥₹₽]+/, '').replace(/,/g, '').trim();
      const isValidInt = /^[+-]?\d+$/.test(cleaned);
      const n = isValidInt ? parseInt(cleaned, 10) : NaN;
      converted = isNaN(n) || cleaned === '' ? null : n;
    } else if (targetType === 'text') {
      converted = val === null || val === undefined ? '' : String(val);
    } else if (targetType === 'date') {
      const d = new Date(val);
      converted = isNaN(d.getTime()) ? val : d.toISOString().slice(0, 10);
    } else if (targetType === 'boolean') {
      const s = String(val).toLowerCase().trim();
      converted = ['true', '1', 'yes', 'y'].includes(s) ? true : ['false', '0', 'no', 'n'].includes(s) ? false : null;
    }
    return { ...row, [column]: converted };
  });
};

// Standardize categorical text: case + trim, plus optional value mapping
const standardizeCategories = (rows, column, caseMode = 'title', mapping = {}) => {
  return rows.map(row => {
    let val = row[column];
    if (val === null || val === undefined) return row;
    let s = String(val).trim();
    if (Object.prototype.hasOwnProperty.call(mapping, s)) { s = mapping[s]; }
    else if (Object.prototype.hasOwnProperty.call(mapping, s.toLowerCase())) { s = mapping[s.toLowerCase()]; }
    if (caseMode === 'lower') s = s.toLowerCase();
    else if (caseMode === 'upper') s = s.toUpperCase();
    else if (caseMode === 'title') {
      s = s.toLowerCase().replace(
        /(^|[\s\p{P}\p{N}_])(\p{L})([\p{L}\p{M}\p{N}'’-]*)/gu,
        (_, prefix, first, rest) => prefix + first.toUpperCase() + rest
      );
    }
    return { ...row, [column]: s };
  });
};

// Label-encode a categorical column: replace unique values with integers (0-based)
// WARNING: introduces arbitrary ordinal relationships — use only for tree-based models, not linear models
const labelEncode = (rows, column) => {
  const unique = [...new Set(rows.map(r => r[column]).filter(v => v !== null && v !== undefined && v !== ''))].sort();
  const map = new Map(unique.map((v, i) => [String(v), i]));
  return rows.map(row => {
    const key = String(row[column]);
    return { ...row, [column]: map.has(key) ? map.get(key) : null };
  });
};

// Clean text column: lowercase, remove punctuation/extra whitespace
const cleanText = (rows, column, options = {}) => {
  return rows.map(row => {
    let val = row[column];
    if (val === null || val === undefined) return row;
    let s = String(val);
    if (options.lowercase !== false) s = s.toLowerCase();
    // Preserve letters, numbers, and combining marks across scripts
    // (including Arabic and accented Latin text); remove punctuation only.
    if (options.removePunctuation !== false) s = s.replace(/[^\p{L}\p{N}\p{M}_\s]/gu, ' ');
    if (options.collapseWhitespace !== false) s = s.replace(/\s+/g, ' ').trim();
    return { ...row, [column]: s };
  });
};

// Validate a constraint rule; rows failing it are flagged or removed
const validateConstraint = (rows, column, operator, value, action = 'remove') => {
  const allowedOperators = new Set(['>=', '<=', '>', '<', '==', '!=', 'not_empty']);
  if (!allowedOperators.has(operator)) {
    const err = new Error('Unsupported constraint operator');
    err.statusCode = 400;
    throw err;
  }
  if (!['remove', 'flag'].includes(action)) {
    const err = new Error('Constraint action must be remove or flag');
    err.statusCode = 400;
    throw err;
  }
  if (rows.length && !Object.prototype.hasOwnProperty.call(rows[0], column)) {
    const err = new Error(`Column "${column}" does not exist`);
    err.statusCode = 400;
    throw err;
  }
  const num = parseFloat(value);
  if (['>=', '<=', '>', '<'].includes(operator) && !Number.isFinite(num)) {
    const err = new Error('Numeric constraint operators require a finite numeric value');
    err.statusCode = 400;
    throw err;
  }
  const test = (rowVal) => {
    const v = parseFloat(rowVal);
    if (operator === '>=' ) return Number.isFinite(v) && Number.isFinite(num) && v >= num;
    if (operator === '<=' ) return Number.isFinite(v) && Number.isFinite(num) && v <= num;
    if (operator === '>'  ) return Number.isFinite(v) && Number.isFinite(num) && v > num;
    if (operator === '<'  ) return Number.isFinite(v) && Number.isFinite(num) && v < num;
    if (operator === '==' ) return String(rowVal) === String(value);
    if (operator === '!=' ) return String(rowVal) !== String(value);
    if (operator === 'not_empty') return rowVal !== null && rowVal !== undefined && !(typeof rowVal === 'string' && rowVal.trim() === '');
    return true;
  };
  if (action === 'remove') return rows.filter(row => test(row[column]));
  if (action === 'flag')   return rows.map(row => ({ ...row, _invalid: !test(row[column]) ? '1' : '' }));
  return rows;
};

const getDataQuality = (rows) => {
  if (!rows.length) return {};
  const cols = Object.keys(rows[0]);
  const report = { totalRows: rows.length, columns: Object.create(null) };
  for (const col of cols) {
    const vals = rows.map(r => r[col]);
    const missing = vals.filter(v => v === null || v === undefined || v === '').length;
    const nonEmpty = vals.filter(v => v !== null && v !== undefined && v !== '');
    const unique = new Set(nonEmpty).size;
    const nums = nonEmpty.map(Number).filter(Number.isFinite);
    const mean = nums.length ? nums.reduce((a,b)=>a+b,0)/nums.length : null;
    const std = nums.length && mean !== null
      ? Math.sqrt(nums.reduce((a,b)=>a+(b-mean)**2,0)/nums.length) : null;
    report.columns[col] = {
      missing, missingPct: Math.round(missing / rows.length * 100),
      unique, duplicates: Math.max(0, nonEmpty.length - unique),
      isNumeric: nums.length > rows.length * 0.8,
      ...(nums.length ? {
        min: Math.round(Math.min(...nums) * 100) / 100,
        max: Math.round(Math.max(...nums) * 100) / 100,
        mean: Math.round(mean * 100) / 100,
        std: std !== null ? Math.round(std * 100) / 100 : null,
      } : {}),
      sampleValues: nonEmpty.slice(0, 5).map(String),
    };
  }
  return report;
};

module.exports = {
  removeDuplicates, fillMissingValues, dropMissingRows, normalizeColumn,
  trimStrings, renameColumns, removeOutliers, convertType, standardizeCategories,
  labelEncode, cleanText, validateConstraint, getDataQuality,
};
