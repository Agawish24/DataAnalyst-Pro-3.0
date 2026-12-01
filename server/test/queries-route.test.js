const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

process.env.JWT_SECRET = 'test-only-secret-for-route-tests';

const auth = require('../src/middleware/auth');
auth.authenticate = (req, res, next) => {
  req.user = { id: 7, role: 'analyst' };
  next();
};

const queriesRouter = require('../src/routes/queries');
const app = express();
app.use(express.json());
app.use('/queries', queriesRouter);

let server;
let baseUrl;

test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

const postSql = async (sql) => fetch(`${baseUrl}/queries/execute`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sql }),
});

test('SQL endpoint rejects CTEs before database execution', async () => {
  const response = await postSql('WITH users AS (SELECT 1) SELECT * FROM users');
  assert.equal(response.status, 400);
});

test('SQL endpoint rejects access to arbitrary database tables', async () => {
  const response = await postSql('SELECT * FROM users');
  assert.equal(response.status, 400);
});

test('SQL endpoint rejects multiple statements', async () => {
  const response = await postSql('SELECT 1; DELETE FROM users');
  assert.equal(response.status, 400);
});

test('SQL endpoint rejects SQL comments without stripping string contents', async () => {
  const comment = await postSql('SELECT 1 -- blocked');
  assert.equal(comment.status, 400);
  const injectedTable = await postSql("SELECT 'FROM dataset' AS label FROM users");
  assert.equal(injectedTable.status, 400);
});
