const express = require('express');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const { pyPost, respondPythonError } = require('../utils/pythonClient');

const router = express.Router();

router.get('/templates', authenticate, async (req, res) => {
  try {
    const pyRes = await pyPost('/synthetic/templates', {}, { timeout: 10000 }).catch(() => null);
    if (pyRes?.data) return res.json(pyRes.data);
    res.json([
      { id: 'sales', name: 'Sales Data', description: '12 columns: date, region, product, channel, revenue, profit', columns: 12 },
      { id: 'hr', name: 'HR Analytics', description: '9 columns: department, gender, salary, performance, attrition', columns: 9 },
      { id: 'iot', name: 'IoT Telemetry', description: '8 columns: sensor_id, temperature, humidity, pressure, alerts', columns: 8 },
      { id: 'ecommerce', name: 'E-Commerce Orders', description: '9 columns: segment, category, order_value, rating, returns', columns: 9 },
      { id: 'finance', name: 'Financial OHLCV', description: '8 columns: symbol, open, high, low, close, volume', columns: 8 },
    ]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/generate', authenticate, async (req, res) => {
  try {
    const { schema, n_rows = 100, template, seed = 42 } = req.body;
    if (!schema?.length && !template) return res.status(400).json({ error: 'Provide schema or template' });
    const pyRes = await pyPost('/synthetic/generate', { schema, n_rows, template, seed }, { timeout: 70000 });
    res.json(pyRes.data);
  } catch (err) {
    return respondPythonError(res, err);
  }
});

router.post('/save', authenticate, async (req, res) => {
  const { name, rows, schema, description = '' } = req.body || {};
  if (typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'A dataset name is required' });
  }
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 50000) {
    return res.status(400).json({ error: 'rows must contain between 1 and 50000 records' });
  }

  const schemaArr = schema || (rows[0] && typeof rows[0] === 'object' && !Array.isArray(rows[0])
    ? Object.keys(rows[0]).map(name => ({ name, type: 'text' }))
    : []);
  if (!Array.isArray(schemaArr) || schemaArr.length < 1 || schemaArr.length > 100) {
    return res.status(400).json({ error: 'schema must contain between 1 and 100 columns' });
  }

  const seenColumns = new Set();
  for (const column of schemaArr) {
    if (!column || typeof column.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column.name)) {
      return res.status(400).json({ error: 'Column names must start with a letter or underscore and contain only letters, numbers, and underscores' });
    }
    if (seenColumns.has(column.name.toLowerCase())) {
      return res.status(400).json({ error: `Duplicate column name: ${column.name}` });
    }
    seenColumns.add(column.name.toLowerCase());
    if (column.type && !['text', 'categorical', 'numeric', 'integer', 'float', 'boolean', 'date', 'id'].includes(column.type)) {
      return res.status(400).json({ error: `Unsupported column type for ${column.name}` });
    }
  }
  if (rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    return res.status(400).json({ error: 'Each row must be an object keyed by the schema column names' });
  }

  const colDefs = schemaArr.map(column => {
    const type = column.type === 'integer' || column.type === 'float' || column.type === 'numeric' ? 'NUMERIC'
      : column.type === 'boolean' ? 'BOOLEAN' : 'TEXT';
    return `"${column.name}" ${type}`;
  }).join(', ');
  const colNames = schemaArr.map(column => `"${column.name}"`).join(', ');
  const client = await pool.connect();
  let ds;
  try {
    await client.query('BEGIN');
    const dsResult = await client.query(
      `INSERT INTO datasets (name, description, row_count, column_count, schema, source, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,'synthetic',$6) RETURNING *`,
      [name.trim(), description || `Synthetic: ${name.trim()}`, rows.length,
       schemaArr.length, JSON.stringify(schemaArr), req.user.id]
    );
    ds = dsResult.rows[0];

    // PostgreSQL DDL is transactional: a failed data insert also rolls back this table.
    await client.query(`CREATE TABLE data_${ds.id} (row_index SERIAL PRIMARY KEY, ${colDefs})`);
    for (let i = 0; i < rows.length; i += 500) {
      const batch = rows.slice(i, i + 500);
      const placeholders = batch.map((_, bi) =>
        '(' + schemaArr.map((__, ci) => `$${bi * schemaArr.length + ci + 1}`).join(',') + ')'
      ).join(',');
      const vals = batch.flatMap(row => schemaArr.map(column => row[column.name] ?? null));
      await client.query(`INSERT INTO data_${ds.id} (${colNames}) VALUES ${placeholders}`, vals);
    }
    await client.query('COMMIT');
    res.status(201).json({ dataset: ds, message: `Saved ${rows.length} rows as "${name.trim()}"` });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[synthetic] Failed to save generated dataset:', err.message);
    res.status(500).json({ error: 'Failed to save synthetic dataset. No partial dataset was retained.' });
  } finally {
    client.release();
  }
});

module.exports = router;
