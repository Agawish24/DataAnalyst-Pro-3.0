const express = require('express');
const multer = require('multer');
const csv = require('csv-parser');
const XLSX = require('xlsx');
const fs = require('fs');
const path = require('path');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { getDataQuality } = require('../helpers/dataClean');
const { computeFullSummary, computeCorrelationMatrix } = require('../helpers/statsHelper');
const { normalizeColumnNames, quoteIdentifier } = require('../utils/sqlIdentifiers');

const router = express.Router();
const upload = multer({ dest: 'uploads/', limits: { fileSize: 50 * 1024 * 1024 } });

if (!fs.existsSync('uploads')) fs.mkdirSync('uploads');

// ── Validate dataset ID as integer (prevents SQL injection via table names) ──
function validateDatasetId(id) {
  const num = Number.parseInt(id, 10);
  if (!Number.isSafeInteger(num) || num <= 0 || String(num) !== String(id).trim()) {
    return null;
  }
  return num;
}

const requireDatasetAccess = async (req, res, next) => {
  const datasetId = validateDatasetId(req.params.id);
  if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
  try {
    const result = await pool.query(
      'SELECT id FROM datasets WHERE id=$1 AND (uploaded_by=$2 OR $3=\'admin\')',
      [datasetId, req.user.id, req.user.role]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    req.datasetId = datasetId;
    next();
  } catch (err) {
    res.status(500).json({ error: 'Unable to verify dataset access' });
  }
};

const parseCSV = (filePath) => new Promise((resolve, reject) => {
  const rows = [];
  fs.createReadStream(filePath)
    .pipe(csv())
    .on('data', row => rows.push(row))
    .on('end', () => resolve(rows))
    .on('error', reject);
});

const parseExcel = (filePath) => {
  const wb = XLSX.readFile(filePath);
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws);
};

// Upload dataset
router.post('/upload', authenticate, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const { originalname, path: filePath, size } = req.file;
    const ext = path.extname(originalname).toLowerCase();
    let rows = [];
    if (ext === '.csv') rows = await parseCSV(filePath);
    else if (ext === '.xlsx' || ext === '.xls') rows = parseExcel(filePath);
    else if (ext === '.json') rows = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    else {
      fs.unlinkSync(filePath);
      return res.status(400).json({ error: 'Unsupported file type. Use CSV, Excel, or JSON.' });
    }

    if (!Array.isArray(rows) || !rows.length || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ error: 'File must contain a non-empty array of record objects' });
    }

    const originalCols = Object.keys(rows[0]);
    if (!originalCols.length) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ error: 'Records must contain at least one column' });
    }
    const inconsistentRow = rows.findIndex(row => {
      const keys = Object.keys(row);
      return keys.length !== originalCols.length || originalCols.some(col => !Object.prototype.hasOwnProperty.call(row, col));
    });
    if (inconsistentRow !== -1) {
      fs.unlinkSync(filePath);
      return res.status(400).json({ error: `Record ${inconsistentRow + 1} has a different column set from the first record` });
    }
    const safeCols = normalizeColumnNames(originalCols);
    const schema = originalCols.map((col, index) => {
      const vals = rows.map(r => r[col]).filter(v => v !== null && v !== undefined && v !== '');
      const allNumeric = vals.length > 0 && vals.every(value => Number.isFinite(Number(value)));
      return { name: safeCols[index], original_name: col, type: allNumeric ? 'numeric' : 'text', sample: vals.slice(0, 3) };
    });

    const datasetName = req.body.name || path.basename(originalname, ext);

    // Wrap dataset creation in a transaction — rollback if data insert fails
    const client = await pool.connect();
    let dataset;
    try {
      await client.query('BEGIN');

      const result = await client.query(
        `INSERT INTO datasets (name, source, filename, schema, row_count, column_count, uploaded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [datasetName, ext.replace('.', '').toUpperCase(), originalname, JSON.stringify(schema), rows.length, safeCols.length, req.user.id]
      );
      dataset = result.rows[0];

      // Create per-dataset data table inside the same transaction
      const tableName = `data_${dataset.id}`;
      const cols = safeCols;
      const colDefs = cols.map(c => `${quoteIdentifier(c)} TEXT`).join(', ');
      await client.query(`CREATE TABLE IF NOT EXISTS ${tableName} (row_index SERIAL, ${colDefs})`);

      // Insert in batches of 500 rows
      const batchSize = 500;
      for (let i = 0; i < rows.length; i += batchSize) {
        const batch = rows.slice(i, i + batchSize);
        const vals = batch.map((row, bi) => `(${cols.map((c, ci) => `$${bi * cols.length + ci + 1}`).join(',')})`).join(',');
        const params = batch.flatMap(row => originalCols.map(c => String(row[c] ?? '')));
        await client.query(`INSERT INTO ${tableName} (${cols.map(quoteIdentifier).join(',')}) VALUES ${vals}`, params);
      }

      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    fs.unlinkSync(filePath);
    const { logAction } = require('../utils/auditLog');
    logAction({ userId: req.user.id, action: 'upload_dataset', resourceType: 'dataset', resourceId: dataset.id, meta: { name: dataset.name, rows: rows.length, columns: schema.length, source: ext }, ipAddress: req.ip });
    res.status(201).json({ ...dataset, schema, preview: rows.slice(0, 5) });
  } catch (err) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch {}
    }
    res.status(500).json({ error: err.message });
  }
});

// List datasets
router.get('/', authenticate, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT d.*, u.name as uploader_name FROM datasets d LEFT JOIN users u ON d.uploaded_by = u.id
       WHERE d.uploaded_by=$1 OR $2='admin' ORDER BY d.created_at DESC`,
      [req.user.id, req.user.role]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get dataset details + preview
router.get('/:id', authenticate, requireDatasetAccess, async (req, res) => {
  try {
    const datasetId = validateDatasetId(req.params.id);
    if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
    const dataset = await pool.query('SELECT d.*, u.name as uploader_name FROM datasets d LEFT JOIN users u ON d.uploaded_by=u.id WHERE d.id=$1', [datasetId]);
    if (!dataset.rows.length) return res.status(404).json({ error: 'Dataset not found' });
    const tableName = `data_${datasetId}`;
    const preview = await pool.query(`SELECT * FROM ${tableName} LIMIT 100`);
    res.json({ ...dataset.rows[0], preview: preview.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get full data — supports both legacy (limit/offset) and paginated (page/pageSize) params
// Alias: /preview → /data with limit 20
router.get('/:id/preview', authenticate, requireDatasetAccess, async (req, res) => {
  const datasetId = validateDatasetId(req.params.id);
  if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
  req.query.limit = req.query.limit || '20';
  req.query.offset = '0';
  try {
    const tableName = `data_${datasetId}`;
    const count = await pool.query(`SELECT COUNT(*) FROM ${tableName}`);
    const total = parseInt(count.rows[0].count);
    const lim = Math.min(100, parseInt(req.query.limit) || 20);
    const data = await pool.query(`SELECT * FROM ${tableName} LIMIT $1`, [lim]);
    const rows = data.rows.map(r => { const { row_index, ...rest } = r; return rest; });
    res.json({ data: rows, rows, total, page: 1, pageSize: lim, totalPages: Math.ceil(total / lim) });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Alias: /profile → /summary (full profiling report)
router.get('/:id/profile', authenticate, requireDatasetAccess, async (req, res) => {
  const datasetId = validateDatasetId(req.params.id);
  if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
  try {
    const tableName = `data_${datasetId}`;
    const data = await pool.query(`SELECT * FROM ${tableName} LIMIT 5000`);
    const rows = data.rows.map(r => { const { row_index, ...rest } = r; return rest; });
    const summary = computeFullSummary(rows);
    const quality = getDataQuality(rows);
    const correlation = computeCorrelationMatrix(rows);
    res.json({ summary, quality, correlation, rowCount: rows.length, columnCount: Object.keys(rows[0] || {}).length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/:id/data', authenticate, requireDatasetAccess, async (req, res) => {
  const datasetId = validateDatasetId(req.params.id);
  if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
  try {
    const tableName = `data_${datasetId}`;
    const count = await pool.query(`SELECT COUNT(*) FROM ${tableName}`);
    const total = parseInt(count.rows[0].count);

    let lim, off, page, totalPages;
    if (req.query.page !== undefined || req.query.pageSize !== undefined) {
      page = Math.max(1, parseInt(req.query.page) || 1);
      lim = Math.min(5000, Math.max(1, parseInt(req.query.pageSize) || 100));
      off = (page - 1) * lim;
      totalPages = Math.ceil(total / lim);
    } else {
      lim = Math.min(5000, parseInt(req.query.limit) || 1000);
      off = parseInt(req.query.offset) || 0;
      page = Math.floor(off / lim) + 1;
      totalPages = Math.ceil(total / lim);
    }

    const data = await pool.query(`SELECT * FROM ${tableName} LIMIT $1 OFFSET $2`, [lim, off]);
    const rows = data.rows.map(r => { const { row_index, ...rest } = r; return rest; });
    res.json({ data: rows, rows, total, page, pageSize: lim, totalPages });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get statistical summary
router.get('/:id/summary', authenticate, requireDatasetAccess, async (req, res) => {
  const datasetId = validateDatasetId(req.params.id);
  if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
  try {
    const tableName = `data_${datasetId}`;
    const data = await pool.query(`SELECT * FROM ${tableName} LIMIT 5000`);
    const rows = data.rows.map(r => { const { row_index, ...rest } = r; return rest; });
    const summary = computeFullSummary(rows);
    const quality = getDataQuality(rows);
    const correlation = computeCorrelationMatrix(rows);
    res.json({ summary, quality, correlation });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete dataset
router.delete('/:id', authenticate, requireDatasetAccess, async (req, res) => {
  const datasetId = validateDatasetId(req.params.id);
  if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
  try {
    const ds = await pool.query('SELECT * FROM datasets WHERE id=$1', [datasetId]);
    if (!ds.rows.length) return res.status(404).json({ error: 'Not found' });
    if (req.user.role !== 'admin' && ds.rows[0].uploaded_by !== req.user.id) return res.status(403).json({ error: 'Forbidden' });
    const dsName = ds.rows[0].name;
    await pool.query(`DROP TABLE IF EXISTS data_${datasetId}`);
    await pool.query('DELETE FROM datasets WHERE id=$1', [datasetId]);
    const { logAction } = require('../utils/auditLog');
    logAction({ userId: req.user.id, action: 'delete_dataset', resourceType: 'dataset', resourceId: req.params.id, meta: { name: dsName }, ipAddress: req.ip });
    res.json({ message: 'Dataset deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Google Sheets import (public sheets via CSV export URL, or any direct CSV URL)
router.post('/google-sheets', authenticate, async (req, res) => {
  try {
    const { url, name: dsName } = req.body;
    if (!url) return res.status(400).json({ error: 'url required' });

    let csvUrl = url;
    // Convert Google Sheets edit URL to CSV export URL
    const sheetMatch = url.match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
    if (sheetMatch) {
      const sheetId = sheetMatch[1];
      const gidMatch = url.match(/[#&]gid=(\d+)/);
      const gid = gidMatch ? gidMatch[1] : '0';
      csvUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;
    }

    const axios = require('axios');
    const { fetchPublicHttps } = require('../utils/webhookSecurity');
    const { Readable } = require('stream');
    const csvParser = require('csv-parser');

    const r = await fetchPublicHttps(axios, csvUrl, {
      responseType: 'text', timeout: 15000, maxContentLength: 50 * 1024 * 1024,
      headers: { Accept: 'text/csv' },
    });
    const content = r.data;

    const rows = [];
    await new Promise((resolve, reject) => {
      Readable.from([content]).pipe(csvParser()).on('data', row => rows.push(row)).on('end', resolve).on('error', reject);
    });

    if (!rows.length) return res.status(400).json({ error: 'Sheet is empty or not accessible. Make sure it is publicly shared.' });

    const cols = Object.keys(rows[0]);
    const safeCols = normalizeColumnNames(cols);
    const schema = cols.map((col, index) => {
      const vals = rows.map(r => r[col]).filter(v => v !== '' && v != null);
      const allNumeric = vals.length > 0 && vals.every(v => Number.isFinite(Number(v)));
      return { name: safeCols[index], original_name: col, type: allNumeric ? 'numeric' : 'text' };
    });

    const finalName = dsName || (sheetMatch ? 'Google Sheet Import' : `CSV: ${csvUrl.split('/').pop().split('?')[0]}`);
    const client = await pool.connect();
    let dataset;
    try {
      await client.query('BEGIN');
      const result = await client.query(
        'INSERT INTO datasets (name, source, schema, row_count, column_count, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
        [finalName, 'google_sheets', JSON.stringify(schema), rows.length, cols.length, req.user.id]
      );
      dataset = result.rows[0];
      const tableName = `data_${dataset.id}`;
      const tableSql = quoteIdentifier(tableName);
      const colDefs = safeCols.map((col, i) => `${quoteIdentifier(col)} ${schema[i].type === 'numeric' ? 'NUMERIC' : 'TEXT'}`).join(', ');
      await client.query(`CREATE TABLE ${tableSql} (row_index SERIAL, ${colDefs})`);

      const batchSize = 200;
      for (let i = 0; i < rows.length; i += batchSize) {
        const batch = rows.slice(i, i + batchSize);
        const valPH = batch.map((_, bi) => `(${safeCols.map((_, ci) => `${bi * safeCols.length + ci + 1}`).join(',')})`).join(',');
        const flat = batch.flatMap(row => cols.map((col, ci) => {
          const value = row[col];
          return schema[ci].type === 'numeric' ? (value == null || value === '' ? null : Number(value)) : (value ?? null);
        }));
        await client.query(`INSERT INTO ${tableSql} (${safeCols.map(quoteIdentifier).join(',')}) VALUES ${valPH}`, flat);
      }
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    res.status(201).json({ ...dataset, rowCount: rows.length, columns: cols.length, preview: rows.slice(0, 5) });
  } catch (err) {
    const msg = err.response?.status === 403 ? 'Sheet is private. Share the sheet publicly (Anyone with link → Viewer) first.'
      : err.response?.status === 404 ? 'Sheet not found. Check the URL.'
      : err.code === 'ETIMEDOUT' || err.code === 'ECONNABORTED' ? 'The remote sheet request timed out.'
      : err.message;
    const status = err.response?.status === 403 ? 403
      : err.response?.status === 404 ? 404
      : err.code === 'ETIMEDOUT' || err.code === 'ECONNABORTED' ? 504
      : err.response ? 502 : 500;
    res.status(status).json({ error: msg });
  }
});

// Export dataset as CSV (standard)
router.get('/:id/export', authenticate, requireDatasetAccess, async (req, res) => {
  const datasetId = validateDatasetId(req.params.id);
  if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
  try {
    const ds = await pool.query('SELECT * FROM datasets WHERE id=$1', [datasetId]);
    if (!ds.rows.length) return res.status(404).json({ error: 'Not found' });
    const data = await pool.query(`SELECT * FROM data_${datasetId} ORDER BY row_index LIMIT 10000`);
    const rows = data.rows.map(r => { const { row_index, ...rest } = r; return rest; });
    if (!rows.length) return res.status(400).json({ error: 'No data to export' });
    const cols = Object.keys(rows[0]);
    const header = cols.join(',');
    const lines = rows.map(r => cols.map(c => { const v = String(r[c] ?? ''); return v.includes(',') || v.includes('"') ? `"${v.replace(/"/g,'""')}"` : v; }).join(','));
    const csv = [header, ...lines].join('\n');
    const { logAction } = require('../utils/auditLog');
    logAction({ userId: req.user.id, action: 'export_csv', resourceType: 'dataset', resourceId: req.params.id, meta: { name: ds.rows[0].name, rows: rows.length }, ipAddress: req.ip });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${ds.rows[0].name.replace(/[^a-z0-9]/gi,'_')}.csv"`);
    res.send(csv);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Large dataset streaming export (chunked CSV for millions of rows)
router.get('/:id/export/csv', authenticate, requireDatasetAccess, async (req, res) => {
  const datasetId = validateDatasetId(req.params.id);
  if (!datasetId) return res.status(400).json({ error: 'Invalid dataset ID' });
  try {
    const ds = await pool.query('SELECT * FROM datasets WHERE id=$1', [datasetId]);
    if (!ds.rows.length) return res.status(404).json({ error: 'Not found' });
    const dataset = ds.rows[0];
    const schema = Array.isArray(dataset.schema) ? dataset.schema : [];
    const cols = schema.map(s => s.name);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${dataset.name.replace(/[^a-zA-Z0-9_]/g, '_')}.csv"`);

    res.write(cols.map(c => `"${c}"`).join(',') + '\n');

    const CHUNK = 10000;
    let offset = 0;
    let done = false;
    while (!done) {
      const chunk = await pool.query(`SELECT * FROM "data_${datasetId}" ORDER BY row_index LIMIT $1 OFFSET $2`, [CHUNK, offset]);
      if (!chunk.rows.length) { done = true; break; }
      for (const row of chunk.rows) {
        const line = cols.map(c => {
          const v = row[c] ?? '';
          const s = String(v);
          return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
        }).join(',');
        res.write(line + '\n');
      }
      offset += CHUNK;
      if (chunk.rows.length < CHUNK) done = true;
    }
    res.end();
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
