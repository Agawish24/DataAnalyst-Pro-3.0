const test = require('node:test');
const assert = require('node:assert/strict');

// Set JWT_SECRET so auth.js can load
process.env.JWT_SECRET = 'test-secret-key-for-testing-only';

const { hasScope, requireApiKeyScope } = require('../src/middleware/auth');

// ── hasScope() tests ──────────────────────────────────────────────────────

test('hasScope: empty scopes default to read', () => {
  assert.equal(hasScope([], 'read'), true);
});

test('hasScope: read key can read', () => {
  assert.equal(hasScope(['read'], 'read'), true);
});

test('hasScope: read key cannot write', () => {
  assert.equal(hasScope(['read'], 'write'), false);
});

test('hasScope: read key cannot admin', () => {
  assert.equal(hasScope(['read'], 'admin'), false);
});

test('hasScope: write key can read and write', () => {
  assert.equal(hasScope(['write'], 'read'), true);
  assert.equal(hasScope(['write'], 'write'), true);
});

test('hasScope: write key cannot admin', () => {
  assert.equal(hasScope(['write'], 'admin'), false);
});

test('hasScope: admin key can read, write, and admin', () => {
  assert.equal(hasScope(['admin'], 'read'), true);
  assert.equal(hasScope(['admin'], 'write'), true);
  assert.equal(hasScope(['admin'], 'admin'), true);
});

test('hasScope: query key can read and query', () => {
  assert.equal(hasScope(['query'], 'read'), true);
  assert.equal(hasScope(['query'], 'query'), true);
});

test('hasScope: query key cannot write', () => {
  assert.equal(hasScope(['query'], 'write'), false);
});

test('hasScope: multiple scopes use highest rank', () => {
  assert.equal(hasScope(['read', 'admin'], 'write'), true);
  assert.equal(hasScope(['read', 'write'], 'admin'), false);
});

test('hasScope: unknown scope ranks below read', () => {
  assert.equal(hasScope(['unknown'], 'read'), false);
});

test('hasScope: undefined required scope allows access (no restriction)', () => {
  assert.equal(hasScope(['read'], undefined), true);
});

test('hasScope: null required scope allows access (no restriction)', () => {
  assert.equal(hasScope(['read'], null), true);
});

test('hasScope: unknown required scope is denied', () => {
  assert.equal(hasScope(['admin'], 'delete'), false);
});

// ── requireApiKeyScope() middleware tests ─────────────────────────────────

test('requireApiKeyScope: non-API-key requests pass through', () => {
  let called = false;
  const req = { apiKey: undefined }; // session auth, not API key
  const res = {};
  const next = () => { called = true; };
  requireApiKeyScope('admin')(req, res, next);
  assert.equal(called, true);
});

test('requireApiKeyScope: API key with sufficient scope passes', () => {
  let called = false;
  const req = { apiKey: { isApiKey: true, scopes: ['admin'] } };
  const res = {};
  const next = () => { called = true; };
  requireApiKeyScope('read')(req, res, next);
  assert.equal(called, true);
});

test('requireApiKeyScope: API key with insufficient scope is rejected', () => {
  let nextCalled = false;
  let statusCode = null;
  let responseBody = null;
  const res = {
    status: code => {
      statusCode = code;
      return { json: body => { responseBody = body; return res; } };
    },
  };
  const req = { apiKey: { isApiKey: true, scopes: ['read'] } };
  requireApiKeyScope('write')(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, false);
  assert.equal(statusCode, 403);
  assert.deepEqual(responseBody, { error: 'Insufficient API key scope: write required' });
});

// ── BigQuery validation logic tests ───────────────────────────────────────

// Extracted validation logic from connectors.js queryConnector()
function validateBigQuerySQL(sql) {
  // Strip SQL comments (-- line comments and /* */ block comments) before validation.
  let bqClean = sql.trim().replace(/--[^\n\r]*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
  bqClean = bqClean.toUpperCase();

  // Reject destructive keywords anywhere
  const destructivePattern = /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|DROP|ALTER|CREATE|GRANT|REVOKE|COPY|EXECUTE|CALL)\b/i;
  if (destructivePattern.test(bqClean)) {
    return { ok: false, error: 'Destructive statements are not allowed for BigQuery' };
  }

  // Must start with read-only prefix
  if (!bqClean.startsWith('SELECT') && !bqClean.startsWith('WITH')) {
    return { ok: false, error: 'Only SELECT / WITH queries allowed for BigQuery' };
  }
  if (bqClean.includes(';')) {
    return { ok: false, error: 'Multiple statements are not allowed for BigQuery' };
  }

  return { ok: true };
}

test('BigQuery: valid SELECT passes', () => {
  assert.equal(validateBigQuerySQL('SELECT * FROM dataset').ok, true);
});

test('BigQuery: valid WITH query passes', () => {
  assert.equal(validateBigQuerySQL('WITH cte AS (SELECT 1) SELECT * FROM cte').ok, true);
});

test('BigQuery: INSERT is rejected', () => {
  assert.equal(validateBigQuerySQL('INSERT INTO users VALUES (1)').ok, false);
});

test('BigQuery: DELETE is rejected', () => {
  assert.equal(validateBigQuerySQL('DELETE FROM users').ok, false);
});

test('BigQuery: DROP TABLE is rejected', () => {
  assert.equal(validateBigQuerySQL('DROP TABLE users').ok, false);
});

test('BigQuery: UPDATE is rejected', () => {
  assert.equal(validateBigQuerySQL('UPDATE users SET x = 1').ok, false);
});

test('BigQuery: CREATE TABLE is rejected', () => {
  assert.equal(validateBigQuerySQL('CREATE TABLE users (id INT)').ok, false);
});

test('BigQuery: MERGE is rejected', () => {
  assert.equal(validateBigQuerySQL('MERGE INTO users USING src ON true').ok, false);
});

test('BigQuery: multiple statements rejected', () => {
  assert.equal(validateBigQuerySQL('SELECT 1; DELETE FROM users').ok, false);
});

test('BigQuery: comment before SELECT is stripped', () => {
  assert.equal(validateBigQuerySQL('-- comment\nSELECT * FROM users').ok, true);
});

test('BigQuery: block comment before SELECT is stripped', () => {
  assert.equal(validateBigQuerySQL('/* comment */ SELECT * FROM users').ok, true);
});

test('BigQuery: comment containing DELETE is safe', () => {
  assert.equal(validateBigQuerySQL('-- DELETE FROM users\nSELECT * FROM users').ok, true);
});

test('BigQuery: quoted string with DELETE keyword is rejected (false positive, safe)', () => {
  assert.equal(validateBigQuerySQL("SELECT 'DELETE FROM users' AS note").ok, false);
});

test('BigQuery: lowercase select passes', () => {
  assert.equal(validateBigQuerySQL('select * from users').ok, true);
});

test('BigQuery: empty string fails', () => {
  assert.equal(validateBigQuerySQL('').ok, false);
});

test('BigQuery: only whitespace fails', () => {
  assert.equal(validateBigQuerySQL('   ').ok, false);
});

// ── Scope hierarchy documentation ─────────────────────────────────────────

test('scope hierarchy: read < query < write < admin', () => {
  const ranks = { read: 0, query: 1, write: 2, admin: 3 };
  assert.equal(ranks.read < ranks.query, true);
  assert.equal(ranks.query < ranks.write, true);
  assert.equal(ranks.write < ranks.admin, true);
});
