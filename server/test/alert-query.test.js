const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSafeAlertQuery } = require('../src/utils/alertQuery');

test('accepts only simple supported aggregate expressions', () => {
  assert.deepEqual(parseSafeAlertQuery('SELECT SUM(revenue::numeric) FROM dataset'), {
    aggregate: 'SUM', column: 'revenue',
  });
  assert.deepEqual(parseSafeAlertQuery('SELECT COUNT(*) FROM dataset'), {
    aggregate: 'COUNT', column: '*',
  });
  assert.deepEqual(parseSafeAlertQuery('select avg("net_sales") from dataset;'), {
    aggregate: 'AVG', column: 'net_sales',
  });
});

test('rejects arbitrary SQL, filters, comments, and multi-statements', () => {
  for (const sql of [
    'SELECT * FROM dataset; DROP TABLE users;',
    'SELECT SUM(revenue) FROM dataset WHERE true',
    'SELECT pg_sleep(10) FROM dataset',
    'SELECT SUM(revenue) FROM users',
    'SELECT SUM(revenue) FROM dataset -- comment',
    'DELETE FROM dataset',
  ]) {
    assert.equal(parseSafeAlertQuery(sql), null, sql);
  }
});

test('rejects invalid and oversized alert SQL', () => {
  assert.equal(parseSafeAlertQuery(null), null);
  assert.equal(parseSafeAlertQuery('x'.repeat(501)), null);
});
