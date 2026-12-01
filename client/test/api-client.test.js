import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';

const storage = new Map();
const redirects = [];
globalThis.localStorage = {
  getItem: key => storage.has(key) ? storage.get(key) : null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key),
};
globalThis.window = { location: { pathname: '/dashboard', assign: path => redirects.push(path) } };

const { default: api } = await import('../src/api/client.js');
const originalAdapter = api.defaults.adapter;
const originalAxiosPost = axios.post;

const reset = () => {
  storage.clear();
  redirects.length = 0;
  delete api.defaults.headers.common.Authorization;
  api.defaults.adapter = originalAdapter;
  axios.post = originalAxiosPost;
};

test('concurrent expired requests share one refresh and retry with the new token', async () => {
  reset();
  storage.set('token', 'expired-token');
  storage.set('refreshToken', 'valid-refresh-token');
  let refreshCalls = 0;

  axios.post = async () => {
    refreshCalls += 1;
    await new Promise(resolve => setTimeout(resolve, 10));
    return { data: { token: 'fresh-token' } };
  };

  api.defaults.adapter = async config => {
    const authorization = config.headers?.get?.('Authorization') || config.headers?.Authorization;
    if (authorization === 'Bearer expired-token') {
      const error = new Error('expired');
      error.config = config;
      error.response = { status: 401, data: {}, config };
      throw error;
    }
    return { data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config };
  };

  const responses = await Promise.all([
    api.get('/protected/one'),
    api.get('/protected/two'),
  ]);
  assert.equal(refreshCalls, 1);
  assert.equal(storage.get('token'), 'fresh-token');
  assert.deepEqual(responses.map(response => response.data.ok), [true, true]);
  assert.deepEqual(redirects, []);
  reset();
});

test('invalid login credentials do not trigger refresh or redirect', async () => {
  reset();
  storage.set('token', 'old-token');
  storage.set('refreshToken', 'refresh-token');
  let refreshCalls = 0;
  axios.post = async () => { refreshCalls += 1; throw new Error('unexpected refresh'); };
  api.defaults.adapter = async config => {
    const error = new Error('invalid credentials');
    error.config = config;
    error.response = { status: 401, data: { error: 'Invalid credentials' }, config };
    throw error;
  };

  await assert.rejects(api.post('/auth/login', { email: 'x@example.com', password: 'wrong' }));
  assert.equal(refreshCalls, 0);
  assert.equal(storage.get('token'), 'old-token');
  assert.deepEqual(redirects, []);
  reset();
});

test('failed refresh clears stored credentials and redirects once', async () => {
  reset();
  storage.set('token', 'expired-token');
  storage.set('refreshToken', 'expired-refresh-token');
  axios.post = async () => { throw new Error('refresh rejected'); };
  api.defaults.adapter = async config => {
    const error = new Error('unauthorized');
    error.config = config;
    error.response = { status: 401, data: {}, config };
    throw error;
  };

  await assert.rejects(api.get('/protected'));
  assert.equal(storage.get('token'), undefined);
  assert.equal(storage.get('refreshToken'), undefined);
  assert.deepEqual(redirects, ['/login']);
  reset();
});
