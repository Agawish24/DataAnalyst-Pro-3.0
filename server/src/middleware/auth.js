const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const pool = require('../db/pool');

const JWT_SECRET = process.env.JWT_SECRET || process.env.SESSION_SECRET;
if (!JWT_SECRET) throw new Error('JWT_SECRET environment variable is not set');

// Scope hierarchy: read < query < write < admin
const SCOPE_RANK = { read: 0, query: 1, write: 2, admin: 3 };
const METHOD_SCOPE = {
  GET: 'read',
  HEAD: 'read',
  OPTIONS: 'read',
  POST: 'write',
  PUT: 'write',
  PATCH: 'write',
  DELETE: 'write',
};

function hasScope(keyScopes, required) {
  if (!Array.isArray(keyScopes) || keyScopes.length === 0) keyScopes = ['read']; // backward compatible: empty scopes default to read
  if (required === undefined || required === null) return true;
  if (!Object.prototype.hasOwnProperty.call(SCOPE_RANK, required)) return false;
  const keyRank = Math.max(...keyScopes.map(s => SCOPE_RANK[s] ?? -1));
  const reqRank = SCOPE_RANK[required];
  return keyRank >= reqRank;
}

// Middleware: enforce that an API-key-authenticated request carries the required scope.
function requireApiKeyScope(requiredScope) {
  return (req, res, next) => {
    if (!req.apiKey || !req.apiKey.isApiKey) return next(); // not an API-key request — session auth handles its own checks
    const scopes = req.apiKey.scopes || [];
    if (!hasScope(scopes, requiredScope)) {
      return res.status(403).json({ error: `Insufficient API key scope: ${requiredScope} required` });
    }
    next();
  };
}

const authenticate = async (req, res, next) => {
  try {
    const apiKey = req.headers['x-api-key'];
    if (apiKey && apiKey.startsWith('das_')) {
      // Fetch the stored key hash first, then compare using timing-safe equality
      // to prevent timing attacks on the API key comparison
      const result = await pool.query(
        `SELECT ak.*, u.id as user_id, u.name as user_name, u.email as user_email, u.role as user_role
         FROM api_keys ak JOIN users u ON ak.user_id=u.id
         WHERE ak.is_active=true AND (ak.expires_at IS NULL OR ak.expires_at > NOW())`
      );
      const incomingHash = crypto.createHash('sha256').update(apiKey).digest('hex');
      let matchedRow = null;
      for (const row of result.rows) {
        if (crypto.timingSafeEqual(Buffer.from(incomingHash, 'hex'), Buffer.from(row.key_hash, 'hex'))) {
          matchedRow = row;
          break;
        }
      }
      if (!matchedRow) {
        return res.status(401).json({ error: 'Invalid or expired API key' });
      }
      const row = matchedRow;
      const scopes = Array.isArray(row.scopes) ? row.scopes : (row.scopes ? String(row.scopes).split(',').map(s => s.trim()).filter(Boolean) : []);
      // API-key authentication does NOT grant full user-session privileges.
      // It is scoped to the key's declared permissions only.
      req.user = {
        id: row.user_id,
        name: row.user_name,
        email: row.user_email,
        role: row.user_role || 'analyst',
        isApiKey: true,
        scopes,
      };
      req.apiKey = {
        id: row.id,
        userId: row.user_id,
        scopes,
        isApiKey: true,
      };

      // Enforce scope-based access control for API-key-authenticated requests.
      // Scope hierarchy: read < query < write < admin (defined at module top).
      const requiredScope = METHOD_SCOPE[req.method] || 'write';
      const keyRank = Math.max(...scopes.map(s => SCOPE_RANK[s] ?? -1));
      const reqRank = SCOPE_RANK[requiredScope] ?? -1;
      if (keyRank < reqRank) {
        return res.status(403).json({ error: `Insufficient API key scope: ${requiredScope} required for ${req.method} ${req.originalUrl}` });
      }

      pool.query(
        'UPDATE api_keys SET last_used=NOW(), request_count=request_count+1 WHERE id=$1',
        [row.id]
      ).catch(() => {});
      return next();
    }

    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'No token provided' });
    }
    const token = authHeader.split(' ')[1];
    const decoded = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(
      'SELECT id, name, email, role, bio, avatar_color, email_verified FROM users WHERE id = $1',
      [decoded.userId]
    );
    if (result.rows.length === 0) return res.status(401).json({ error: 'User not found' });
    req.user = result.rows[0];
    req.user.isApiKey = false;

    // Enforce 2FA if enabled for the user
    const tfa = await pool.query('SELECT enabled FROM tfa_secrets WHERE user_id=$1', [req.user.id]);
    if (tfa.rows.length && tfa.rows[0].enabled) {
      const otp = req.headers['x-totp-code'];
      if (!otp) return res.status(401).json({ error: '2FA code required' });
      const secretRow = await pool.query('SELECT secret FROM tfa_secrets WHERE user_id=$1', [req.user.id]);
      if (!secretRow.rows.length || !verify(otp, secretRow.rows[0].secret)) {
        return res.status(401).json({ error: 'Invalid 2FA code' });
      }
    }

    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid token' });
  }
};

const authorize = (...roles) => (req, res, next) => {
  if (!roles.includes(req.user.role)) {
    return res.status(403).json({ error: 'Insufficient permissions' });
  }
  next();
};

module.exports = { authenticate, authorize, JWT_SECRET, requireApiKeyScope, hasScope };
