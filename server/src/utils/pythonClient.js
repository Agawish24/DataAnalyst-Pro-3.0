const axios = require('axios');

const PYTHON_SERVICE = process.env.PYTHON_SERVICE_URL || 'http://localhost:8000';

const pythonHeaders = () => ({
  'Content-Type': 'application/json',
  ...(process.env.PYTHON_SERVICE_API_KEY ? { 'X-API-Key': process.env.PYTHON_SERVICE_API_KEY } : {}),
});

const payloadBytes = (data) => {
  try { return Buffer.byteLength(JSON.stringify(data ?? null)); } catch { return 0; }
};

const logSlowResponse = (path, startedAt, bytes, response) => {
  const elapsed = Date.now() - startedAt;
  if (elapsed >= 5000) {
    console.info(
      `[python] POST ${path} ${response.status} total=${elapsed}ms service=${response.headers['x-duration-ms'] || 'unknown'}ms payload=${bytes}B`
    );
  }
};

const logFailure = (method, path, startedAt, bytes, error) => {
  console.warn(
    `[python] ${method} ${path} failed after ${Date.now() - startedAt}ms code=${error.code || 'unknown'} status=${error.response?.status || 'none'} payload=${bytes}B`
  );
};

const pyPost = async (path, data, opts = {}) => {
  const startedAt = Date.now();
  const bytes = payloadBytes(data);
  try {
    const response = await axios.post(
      `${PYTHON_SERVICE}${path}`,
      data,
      { timeout: 60000, ...opts, headers: { ...pythonHeaders(), ...(opts.headers || {}) } }
    );
    logSlowResponse(path, startedAt, bytes, response);
    return response;
  } catch (error) {
    logFailure('POST', path, startedAt, bytes, error);
    throw error;
  }
};

const pyGet = async (path, opts = {}) => {
  const startedAt = Date.now();
  try {
    const response = await axios.get(
      `${PYTHON_SERVICE}${path}`,
      { timeout: 60000, ...opts, headers: { ...pythonHeaders(), ...(opts.headers || {}) } }
    );
    const elapsed = Date.now() - startedAt;
    if (elapsed >= 5000) {
      console.info(
        `[python] GET ${path} ${response.status} total=${elapsed}ms service=${response.headers['x-duration-ms'] || 'unknown'}ms`
      );
    }
    return response;
  } catch (error) {
    logFailure('GET', path, startedAt, 0, error);
    throw error;
  }
};

module.exports = { pyPost, pyGet, PYTHON_SERVICE };
