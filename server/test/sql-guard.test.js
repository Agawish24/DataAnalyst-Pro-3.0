const test = require('node:test');
const assert = require('node:assert/strict');
const { validateReadOnlySql, replaceDatasetAlias } = require('../src/utils/sqlGuard');

test('allows one SELECT statement with a trailing semicolon', () => {
  assert.deepEqual(validateReadOnlySql('SELECT id FROM dataset;'), {
    ok: true, sql: 'SELECT id FROM dataset',
  });
});

test('rejects WITH, DML, DDL, transaction control, and SELECT INTO', () => {
  for (const sql of [
    'WITH x AS (SELECT 1) SELECT * FROM x',
    'INSERT INTO users VALUES (1)',
    'DELETE FROM users',
    'SELECT * INTO copied FROM users',
    'SELECT * FROM users FOR UPDATE',
    'BEGIN; SELECT 1',
  ]) assert.equal(validateReadOnlySql(sql).ok, false, sql);
});

test('rejects multiple statements but ignores semicolons inside strings', () => {
  assert.equal(validateReadOnlySql("SELECT ';' AS punctuation").ok, true);
  assert.equal(validateReadOnlySql('SELECT 1; DELETE FROM users').ok, false);
  assert.equal(validateReadOnlySql('SELECT 1; SELECT 2').ok, false);
});

test('does not mistake comment markers inside strings for comments', () => {
  assert.equal(validateReadOnlySql("SELECT '-- not a comment' AS value").ok, true);
  assert.equal(validateReadOnlySql('SELECT 1 -- comment').ok, false);
  assert.equal(validateReadOnlySql('SELECT 1 /* comment */').ok, false);
});

test('restricts FROM and JOIN targets to the selected dataset alias', () => {
  assert.equal(validateReadOnlySql('SELECT * FROM dataset').ok, true);
  assert.equal(validateReadOnlySql('SELECT * FROM dataset JOIN dataset d ON true').ok, true);
  for (const sql of [
    'SELECT * FROM users',
    'SELECT * FROM dataset JOIN api_keys ON true',
    'SELECT * FROM (SELECT * FROM dataset) q',
    'SELECT * FROM public.dataset',
    'SELECT * FROM "users"',
    'SELECT * FROM "dataset"',
    'SELECT * FROM dataset d, users u',
    'SELECT * FROM dataset, api_keys',
    'SELECT * FROM dataset JOIN dataset d ON true, users u',
  ]) assert.equal(validateReadOnlySql(sql).ok, false, sql);
});

test('rejects privileged PostgreSQL functions even inside SELECT', () => {
  for (const sql of [
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT pg_ls_dir('/')",
    "SELECT set_config('statement_timeout', '0', false)",
    "SELECT pg_advisory_lock(1)",
    "SELECT pg_sleep(60)",
    "SELECT pg_advisory_xact_lock(1)",
    "SELECT pg_terminate_backend(pg_backend_pid())",
  ]) assert.equal(validateReadOnlySql(sql).ok, false, sql);
});

test('rejects malformed, oversized, and null-byte input', () => {
  assert.equal(validateReadOnlySql('   ').ok, false);
  assert.equal(validateReadOnlySql('SELECT ' + 'x'.repeat(10001)).ok, false);
  assert.equal(validateReadOnlySql('SELECT 1\0').ok, false);
  assert.equal(validateReadOnlySql("SELECT 'unterminated").ok, false);
});

test('rewrites only dataset table references, never string literals', () => {
  assert.equal(
    replaceDatasetAlias("SELECT 'FROM dataset' AS note FROM dataset JOIN dataset d ON true", 42),
    "SELECT 'FROM dataset' AS note FROM data_42 JOIN data_42 d ON true"
  );
});
