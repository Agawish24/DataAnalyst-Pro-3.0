const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeColumnNames, quoteIdentifier, quotePgIdentifier } = require('../src/utils/sqlIdentifiers');

test('normalizes unsafe column labels into valid SQL identifiers', () => {
  assert.deepEqual(
    normalizeColumnNames(['Total Revenue ($)', '2025 Sales', 'City Name', '']),
    ['total_revenue', '_2025_sales', 'city_name', 'column_4']
  );
});

test('makes normalized names unique after sanitization and truncation', () => {
  assert.deepEqual(
    normalizeColumnNames(['A-B', 'A B', 'A_B', 'Long'.repeat(30)], 20),
    ['a_b', 'a_b_2', 'a_b_3', 'longlonglonglonglong']
  );
});

test('quotes only already-normalized identifiers', () => {
  assert.equal(quoteIdentifier('net_sales_2025'), '"net_sales_2025"');
  assert.throws(() => quoteIdentifier('sales"; DROP TABLE users;--'), /Invalid SQL identifier/);
});

test('rejects invalid normalization options', () => {
  assert.throws(() => normalizeColumnNames([]), /non-empty array/);
  assert.throws(() => normalizeColumnNames(['x'], 4), /between 12 and 120/);
});

test('quotes legacy PostgreSQL identifiers without allowing identifier breakout', () => {
  assert.equal(quotePgIdentifier('legacy name'), '"legacy name"');
  assert.equal(quotePgIdentifier('column"name'), '"column""name"');
  assert.throws(() => quotePgIdentifier(''), /Invalid PostgreSQL identifier/);
  assert.throws(() => quotePgIdentifier('x'.repeat(64)), /Invalid PostgreSQL identifier/);
  assert.throws(() => quotePgIdentifier('bad' + String.fromCharCode(0)), /Invalid PostgreSQL identifier/);
});
