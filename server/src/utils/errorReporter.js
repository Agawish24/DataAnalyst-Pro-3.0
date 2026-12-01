const axios = require('axios');

const HERMES_WEBHOOK_URL = process.env.HERMES_WEBHOOK_URL;
const HERMES_WEBHOOK_SECRET = process.env.HERMES_WEBHOOK_SECRET;

// In-memory deduplication cache keyed by message + route
// Entries expire after 5 minutes (300000 ms)
const dedupCache = new Map();
const DEDUP_WINDOW_MS = 5 * 60 * 1000;

function dedupKey(message, route) {
  return `${message}::${route}`;
}

function isDeduped(key) {
  const entry = dedupCache.get(key);
  if (!entry) return false;
  if (Date.now() - entry.timestamp > DEDUP_WINDOW_MS) {
    dedupCache.delete(key);
    return false;
  }
  return true;
}

function markDeduped(key) {
  dedupCache.set(key, { timestamp: Date.now() });
}

/**
 * Report an error to Hermes Agent via webhook.
 * Async and non-blocking — failures are silently swallowed.
 * @param {Object} error - Error object or message string
 * @param {Object} context - Context object with service, environment, route, method, statusCode
 */
async function reportErrorToHermes(error, context = {}) {
  if (!HERMES_WEBHOOK_URL) return;

  const message = typeof error === 'string' ? error : error.message || 'Unknown error';
  const stack = typeof error === 'string' ? undefined : error.stack;
  const route = context.route || 'unknown';
  const key = dedupKey(message, route);

  if (isDeduped(key)) return;

  try {
    const payload = {
      service: context.service || 'dataanalyst-pro-backend',
      environment: context.environment || process.env.NODE_ENV || 'production',
      route,
      method: context.method || 'unknown',
      statusCode: context.statusCode || 500,
      message,
      stack,
      timestamp: new Date().toISOString(),
    };

    await axios.post(HERMES_WEBHOOK_URL, payload, {
      headers: {
        'Content-Type': 'application/json',
        ...(HERMES_WEBHOOK_SECRET ? { Authorization: `Bearer ${HERMES_WEBHOOK_SECRET}` } : {}),
      },
      timeout: 5000,
    });

    markDeduped(key);
  } catch (_) {
    // Fail silently — never crash the app trying to report an error
  }
}

module.exports = { reportErrorToHermes };
