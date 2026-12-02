const express = require('express');
const pool = require('../db/pool');
const { quotePgIdentifier } = require('../utils/sqlIdentifiers');
const { authenticate } = require('../middleware/auth');
const {
  removeDuplicates, fillMissingValues, dropMissingRows, normalizeColumn,
  trimStrings, renameColumns, removeOutliers, convertType, standardizeCategories,
  labelEncode, cleanText, validateConstraint, getDataQuality,
} = require('../helpers/dataClean');

const router = express.Router();

const parseDatasetId = (value) => {
  const id = Number.parseInt(value, 10);
  return Number.isSafeInteger(id) && id > 0 && String(id) === String(value).trim() ? id : null;
};

const getOwnedDataset = async (req, datasetId, queryable = pool, lock = false) => {
  const result = await queryable.query(
    `SELECT id, uploaded_by FROM datasets WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`,
    [datasetId]
  );
  if (!result.rows.length) return { status: 404, error: 'Dataset not found' };
  if (req.user.role !== 'admin' && String(result.rows[0].uploaded_by) !== String(req.user.id)) {
    return { status: 403, error: 'Forbidden' };
  }
  return { dataset: result.rows[0] };
};

const MAX_ROWS_CLEANING = 50000;

const sendCleaningError = (res, err, fallback = 'Unable to complete cleaning request') => {
  const status = err.statusCode || 500;
  res.status(status).json({
    error: status < 500 ? err.message : fallback,
  });
};

const getOutlierThreshold = (value) => {
  if (value === undefined || value === null || value === '') return 3;
  const threshold = Number(value);
  if (!Number.isFinite(threshold) || threshold <= 0) {
    const err = new Error('Outlier threshold must be a finite number greater than zero');
    err.statusCode = 400;
    throw err;
  }
  return threshold;
};

const getRenameEntries = (mapping, existingColumns) => {
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
    const err = new Error('Column mapping must be an object');
    err.statusCode = 400;
    throw err;
  }
  const entries = Object.entries(mapping).filter(([source, target]) =>
    source !== target && target !== undefined && target !== null && String(target).trim() !== ''
  );
  const targets = new Set();
  for (const [source, targetValue] of entries) {
    const target = String(targetValue).trim();
    if (!existingColumns.has(source)) {
      const err = new Error(`Source column "${source}" does not exist`);
      err.statusCode = 400;
      throw err;
    }
    try { quotePgIdentifier(target); } catch {
      const err = new Error(`Invalid destination column name for "${source}"`);
      err.statusCode = 400;
      throw err;
    }
    if (targets.has(target) || existingColumns.has(target)) {
      const err = new Error(`Destination column "${target}" already exists or is duplicated`);
      err.statusCode = 400;
      throw err;
    }
    targets.add(target);
  }
  return entries;
};

const validateCleaningRequest = (operation, parameters, rows) => {
  const columns = new Set(Object.keys(rows[0] || {}));
  const fail = message => {
    const err = new Error(message);
    err.statusCode = 400;
    throw err;
  };
  const requireColumn = column => {
    if (typeof column !== 'string' || !column.trim()) fail('A valid column is required');
    if (rows.length && !columns.has(column)) fail(`Column "${column}" does not exist`);
  };
  const requireColumnList = value => {
    if (value !== undefined && !Array.isArray(value)) fail('columns must be an array');
    const selected = value || [];
    for (const column of selected) requireColumn(column);
  };

  if (operation === 'fill_missing') {
    requireColumnList(parameters.columns);
    if (!['mean', 'median', 'mode', 'zero', 'drop'].includes(parameters.strategy || 'mean')) {
      fail('Unsupported missing-value strategy');
    }
  } else if (operation === 'drop_missing_rows' || operation === 'trim_strings') {
    requireColumnList(parameters.columns);
  } else if (operation === 'normalize') {
    requireColumn(parameters.column);
    if (!['minmax', 'zscore'].includes(parameters.method || 'minmax')) fail('Unsupported normalization method');
  } else if (operation === 'remove_outliers') {
    requireColumn(parameters.column);
  } else if (operation === 'convert_type') {
    requireColumn(parameters.column);
    if (!['numeric', 'integer', 'text', 'date', 'boolean'].includes(parameters.targetType || 'text')) fail('Unsupported target type');
  } else if (operation === 'standardize_categories' || operation === 'label_encode' || operation === 'clean_text') {
    requireColumn(parameters.column);
    if (operation === 'standardize_categories' && !['title', 'lower', 'upper', 'none'].includes(parameters.caseMode || 'title')) {
      fail('Unsupported category case mode');
    }
  }
};

const getTableRows = async (datasetId, queryable = pool) => {
  const count = await queryable.query(`SELECT COUNT(*) as cnt FROM "data_${datasetId}"`);
  const totalRows = parseInt(count.rows[0].cnt);
  if (totalRows > MAX_ROWS_CLEANING) {
    const err = new Error(`Dataset has ${totalRows.toLocaleString()} rows, which exceeds the cleaning limit of ${MAX_ROWS_CLEANING.toLocaleString()} rows. Apply filters or reduce the dataset size before cleaning.`);
    err.statusCode = 400;
    err.code = 'DATASET_TOO_LARGE';
    throw err;
  }
  const data = await queryable.query(`SELECT * FROM "data_${datasetId}" ORDER BY row_index`);
  return data.rows.map(r => { const { row_index, ...rest } = r; return rest; });
};

const saveCleanedRows = async (client, datasetId, rows) => {
  const tableName = `"data_${datasetId}"`;
  let cols;
  if (rows.length) {
    cols = Object.keys(rows[0]);
  } else {
    const result = await client.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name=$1 AND column_name <> 'row_index' ORDER BY ordinal_position",
      [`data_${datasetId}`]
    );
    cols = result.rows.map(row => row.column_name);
  }

  await client.query(`TRUNCATE TABLE ${tableName}`);
  if (rows.length && cols.length) {
    const batchSize = Math.max(1, Math.floor(60000 / cols.length));
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      const valStr = batch.map((row, bi) => `(${cols.map((_, ci) => `$${bi * cols.length + ci + 1}`).join(',')})`).join(',');
      const params = batch.flatMap(row => cols.map(col => row[col] == null ? null : String(row[col])));
      await client.query(
        `INSERT INTO ${tableName} (${cols.map(quotePgIdentifier).join(',')}) VALUES ${valStr}`,
        params
      );
    }
  }
  await client.query('UPDATE datasets SET row_count=$1, updated_at=NOW() WHERE id=$2', [rows.length, datasetId]);
};

// List cleaning jobs for the current user
router.get('/', authenticate, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT j.*, d.name as dataset_name
       FROM data_cleaning_jobs j
       LEFT JOIN datasets d ON j.dataset_id = d.id
       WHERE j.created_by = $1
       ORDER BY j.created_at DESC LIMIT 100`,
      [req.user.id]
    );
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Apply a cleaning operation
router.post('/:datasetId/apply', authenticate, async (req, res) => {
  const datasetId = parseDatasetId(req.params.datasetId);
  if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
  let client;
  let transactionOpen = false;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    transactionOpen = true;
    const access = await getOwnedDataset(req, datasetId, client, true);
    if (access.error) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(access.status).json({ error: access.error });
    }

    const { operation, parameters = {} } = req.body || {};
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
      await client.query('ROLLBACK');
      transactionOpen = false;
      return res.status(400).json({ error: 'parameters must be an object' });
    }
    let rows = await getTableRows(datasetId, client);
    validateCleaningRequest(operation, parameters, rows);
    const before = rows.length;
    let schemaRenameMap = null;

    switch (operation) {
      case 'remove_duplicates': rows = removeDuplicates(rows); break;
      case 'fill_missing': rows = fillMissingValues(rows, parameters.strategy || 'mean', parameters.columns || []); break;
      case 'drop_missing_rows': rows = dropMissingRows(rows, parameters.columns || []); break;
      case 'normalize': rows = normalizeColumn(rows, parameters.column, parameters.method || 'minmax'); break;
      case 'trim_strings': rows = trimStrings(rows); break;
      case 'rename_columns': {
        const mapping = parameters.mapping || {};
        const schemaResult = await client.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name=$1 AND column_name <> 'row_index'",
          [`data_${datasetId}`]
        );
        const existingColumns = new Set(schemaResult.rows.map(row => row.column_name));
        const entries = getRenameEntries(mapping, existingColumns);
        // Rename the physical PostgreSQL columns in the same transaction as
        // the rewritten rows; otherwise INSERT would target nonexistent names.
        for (const [source, targetValue] of entries) {
          const target = String(targetValue).trim();
          await client.query(
            `ALTER TABLE "data_${datasetId}" RENAME COLUMN ${quotePgIdentifier(source)} TO ${quotePgIdentifier(target)}`
          );
        }
        schemaRenameMap = Object.fromEntries(entries.map(([source, target]) => [source, String(target).trim()]));
        rows = renameColumns(rows, schemaRenameMap);
        break;
      }
      case 'remove_outliers': rows = removeOutliers(rows, parameters.column, getOutlierThreshold(parameters.threshold)); break;
      case 'convert_type': rows = convertType(rows, parameters.column, parameters.targetType || 'text'); break;
      case 'standardize_categories': rows = standardizeCategories(rows, parameters.column, parameters.caseMode || 'title', parameters.mapping || {}); break;
      case 'label_encode': rows = labelEncode(rows, parameters.column); break;
      case 'clean_text': rows = cleanText(rows, parameters.column, { lowercase: parameters.lowercase !== false, removePunctuation: parameters.removePunctuation !== false }); break;
      case 'validate_constraint': {
        const action = parameters.action || 'remove';
        rows = validateConstraint(rows, parameters.column, parameters.operator || '>=', parameters.value, action);
        if (action === 'flag') {
          // The flag helper adds _invalid to each row; persist a matching
          // physical column before saveCleanedRows builds its INSERT.
          await client.query(`ALTER TABLE "data_${datasetId}" ADD COLUMN IF NOT EXISTS "_invalid" TEXT`);
        }
        break;
      }
      default:
        await client.query('ROLLBACK');
        transactionOpen = false;
        return res.status(400).json({ error: 'Unknown operation' });
    }

    await saveCleanedRows(client, datasetId, rows);
    if (schemaRenameMap || (operation === 'validate_constraint' && parameters.action === 'flag')) {
      const meta = await client.query('SELECT schema FROM datasets WHERE id=$1', [datasetId]);
      const storedSchema = meta.rows[0]?.schema || [];
      const fields = Array.isArray(storedSchema)
        ? storedSchema.filter(field => field && typeof field.name === 'string')
        : Object.entries(storedSchema).map(([name, type]) => ({ name, type }));
      const nextSchema = fields.map(field => ({ ...field, name: schemaRenameMap?.[field.name] || field.name }));
      if (operation === 'validate_constraint' && parameters.action === 'flag' && !nextSchema.some(field => field.name === '_invalid')) {
        nextSchema.push({ name: '_invalid', original_name: '_invalid', type: 'text' });
      }
      await client.query(
        'UPDATE datasets SET schema=$1, column_count=$2, updated_at=NOW() WHERE id=$3',
        [JSON.stringify(nextSchema), nextSchema.length, datasetId]
      );
    }
    await client.query(
      'INSERT INTO data_cleaning_jobs (dataset_id, operation, parameters, rows_before, rows_after, status, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [datasetId, operation, JSON.stringify(parameters), before, rows.length, 'success', req.user.id]
    );
    await client.query('COMMIT');
    transactionOpen = false;
    res.json({ message: 'Cleaning applied', before, after: rows.length, removed: before - rows.length, preview: rows.slice(0, 5) });
  } catch (err) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => {});
    const status = err.statusCode || 500;
    const message = status < 500 ? err.message : 'Unable to apply cleaning operation';
    res.status(status).json({ error: message });
  } finally {
    if (client) client.release();
  }
});

// Preview cleaning without applying
router.post('/:datasetId/preview', authenticate, async (req, res) => {
  try {
    const datasetId = parseDatasetId(req.params.datasetId);
    if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
    const access = await getOwnedDataset(req, datasetId);
    if (access.error) return res.status(access.status).json({ error: access.error });
    const { operation, parameters = {} } = req.body || {};
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
      return res.status(400).json({ error: 'parameters must be an object' });
    }
    let rows = await getTableRows(datasetId);
    validateCleaningRequest(operation, parameters, rows);
    const before = rows.length;
    switch (operation) {
      case 'remove_duplicates': rows = removeDuplicates(rows); break;
      case 'fill_missing': rows = fillMissingValues(rows, parameters.strategy || 'mean', parameters.columns || []); break;
      case 'drop_missing_rows': rows = dropMissingRows(rows, parameters.columns || []); break;
      case 'normalize': rows = normalizeColumn(rows, parameters.column, parameters.method || 'minmax'); break;
      case 'trim_strings': rows = trimStrings(rows); break;
      case 'rename_columns': {
        const mapping = parameters.mapping || {};
        const schemaResult = await pool.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name=$1 AND column_name <> 'row_index'",
          [`data_${datasetId}`]
        );
        const existingColumns = new Set(schemaResult.rows.map(row => row.column_name));
        const entries = getRenameEntries(mapping, existingColumns);
        rows = renameColumns(rows, Object.fromEntries(entries.map(([source, target]) => [source, String(target).trim()])));
        break;
      }
      case 'remove_outliers': rows = removeOutliers(rows, parameters.column, getOutlierThreshold(parameters.threshold)); break;
      case 'convert_type': rows = convertType(rows, parameters.column, parameters.targetType || 'text'); break;
      case 'standardize_categories': rows = standardizeCategories(rows, parameters.column, parameters.caseMode || 'title', parameters.mapping || {}); break;
      case 'label_encode': rows = labelEncode(rows, parameters.column); break;
      case 'clean_text': rows = cleanText(rows, parameters.column, { lowercase: parameters.lowercase !== false, removePunctuation: parameters.removePunctuation !== false }); break;
      case 'validate_constraint': rows = validateConstraint(rows, parameters.column, parameters.operator || '>=', parameters.value, parameters.action || 'remove'); break;
      default: return res.status(400).json({ error: 'Unknown operation' });
    }
    res.json({ before, after: rows.length, removed: before - rows.length, preview: rows.slice(0, 10) });
  } catch (err) {
    sendCleaningError(res, err, 'Unable to preview cleaning operation');
  }
});

// Alias: /scan → /quality
router.get('/:datasetId/scan', authenticate, async (req, res) => {
  try {
    const datasetId = parseDatasetId(req.params.datasetId);
    if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
    const access = await getOwnedDataset(req, datasetId);
    if (access.error) return res.status(access.status).json({ error: access.error });
    const rows = await getTableRows(datasetId);
    res.json(getDataQuality(rows));
  } catch (err) {
    sendCleaningError(res, err, 'Unable to scan dataset quality');
  }
});

// Quality report
router.get('/:datasetId/quality', authenticate, async (req, res) => {
  try {
    const datasetId = parseDatasetId(req.params.datasetId);
    if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
    const access = await getOwnedDataset(req, datasetId);
    if (access.error) return res.status(access.status).json({ error: access.error });
    const rows = await getTableRows(datasetId);
    res.json(getDataQuality(rows));
  } catch (err) {
    sendCleaningError(res, err, 'Unable to load dataset quality');
  }
});

// Cleaning history
router.get('/:datasetId/history', authenticate, async (req, res) => {
  try {
    const datasetId = parseDatasetId(req.params.datasetId);
    if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
    const access = await getOwnedDataset(req, datasetId);
    if (access.error) return res.status(access.status).json({ error: access.error });
    const result = await pool.query('SELECT * FROM data_cleaning_jobs WHERE dataset_id=$1 ORDER BY created_at DESC', [datasetId]);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
