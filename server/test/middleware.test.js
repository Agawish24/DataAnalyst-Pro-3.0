const test = require('node:test');
const assert = require('node:assert/strict');
const { errorHandler, notFound } = require('../src/middleware/errorHandler');

test('error handler returns generic message for server errors', () => {
  const originalEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  const response = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    errorHandler(new Error('database password leaked'), {}, response, () => {});
    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.body, { error: 'Internal Server Error' });
  } finally {
    console.error = originalConsoleError;
    if (originalEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnv;
  }
});

test('error handler preserves safe client error messages', () => {
  const response = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  const originalConsoleError = console.error;
  console.error = () => {};
  try {
    errorHandler(Object.assign(new Error('Invalid dataset ID'), { status: 400 }), {}, response, () => {});
    assert.equal(response.statusCode, 400);
    assert.deepEqual(response.body, { error: 'Invalid dataset ID' });
  } finally {
    console.error = originalConsoleError;
  }
});

test('notFound returns a stable JSON 404', () => {
  const response = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  notFound({}, response);
  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.body, { error: 'Route not found' });
});
