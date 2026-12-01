const test = require('node:test');
const assert = require('node:assert/strict');

const poolPath = require.resolve('../src/db/pool');
let queryRows = [{ id: 5, uploaded_by: 10 }];
require.cache[poolPath] = {
  id: poolPath,
  filename: poolPath,
  loaded: true,
  exports: {
    query: async () => ({ rows: queryRows }),
  },
};

const { requireDatasetOwner } = require('../src/middleware/datasetAccess');

const responseStub = () => ({
  statusCode: null,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test('dataset owner middleware rejects malformed IDs before querying', async () => {
  const res = responseStub();
  let nextCalled = false;
  await requireDatasetOwner('id')(
    { params: { id: '5abc' }, user: { id: 10, role: 'analyst' } },
    res,
    () => { nextCalled = true; },
  );
  assert.equal(res.statusCode, 400);
  assert.equal(nextCalled, false);
});

test('dataset owner middleware blocks another user from accessing a dataset', async () => {
  queryRows = [{ id: 5, uploaded_by: 10 }];
  const res = responseStub();
  let nextCalled = false;
  await requireDatasetOwner('id')(
    { params: { id: '5' }, user: { id: 11, role: 'analyst' } },
    res,
    () => { nextCalled = true; },
  );
  assert.equal(res.statusCode, 403);
  assert.equal(nextCalled, false);
});

test('dataset owner middleware allows the owner', async () => {
  queryRows = [{ id: 5, uploaded_by: 10 }];
  const res = responseStub();
  let nextCalled = false;
  await requireDatasetOwner('id')(
    { params: { id: '5' }, user: { id: 10, role: 'analyst' } },
    res,
    () => { nextCalled = true; },
  );
  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, null);
});
