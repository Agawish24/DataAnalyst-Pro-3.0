const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareSafeDatasetQuery } = require('../src/utils/safeDatasetQuery');

test('rewrites a simple SELECT to the owned dataset and caps result rows', () => {
  const result = prepareSafeDatasetQuery('SELECT SUM(revenue) FROM dataset WHERE year = 2025', '12');
  assert.equal(result.error, undefined);
  assert.match(result.sql, /FROM "data_12"/);
  assert.match(result.sql, /LIMIT 10000$/);
  assert.equal(result.datasetId, 12);
});

test('rejects other tables, joins, comma joins, and subqueries', () => {
  for (const sql of [
    'SELECT * FROM users',
    'SELECT * FROM dataset JOIN users ON true',
    'SELECT * FROM dataset, users',
    'SELECT * FROM dataset WHERE id IN (SELECT id FROM users)',
    'WITH x AS (SELECT * FROM dataset) SELECT * FROM x',
  ]) {
    assert.ok(prepareSafeDatasetQuery(sql, 1).error, sql);
  }
});

test('rejects write statements, multi-statements, comments, and dangerous functions', () => {
  for (const sql of [
    'DELETE FROM dataset',
    'SELECT * FROM dataset; DROP TABLE users',
    'SELECT * FROM dataset -- comment',
    'SELECT pg_read_file(\'/etc/passwd\') FROM dataset',
    'SELECT pg_sleep(10) FROM dataset',
  ]) {
    assert.ok(prepareSafeDatasetQuery(sql, 1).error, sql);
  }
});

test('requires a positive numeric dataset ID and a bounded SQL string', () => {
  assert.ok(prepareSafeDatasetQuery('SELECT * FROM dataset', '1abc').error);
  assert.ok(prepareSafeDatasetQuery('SELECT * FROM dataset', 0).error);
  assert.ok(prepareSafeDatasetQuery('x'.repeat(100001), 1).error);
});
