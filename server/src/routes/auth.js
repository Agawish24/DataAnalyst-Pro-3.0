const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../db/pool');
const { authenticate, JWT_SECRET } = require('../middleware/auth');
const { body, param, validationResult } = require('express-validator');

const router = express.Router();

// ── Validation error middleware ──
const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: 'Validation failed', details: errors.array().map(e => ({ field: e.param, message: e.msg })) });
  }
  next();
};

router.post('/register',
  [
    body('name').trim().notEmpty().withMessage('Name is required'),
    body('email').isEmail().withMessage('Valid email is required'),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters'),
  ],
  handleValidationErrors,
  async (req, res) => {
    try {
      const { name, email, password } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: 'Name, email and password required' });
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows.length) return res.status(409).json({ error: 'Email already registered' });
    const hash = await bcrypt.hash(password, 12);
    const crypto = require('crypto');
    const verificationToken = crypto.randomBytes(32).toString('hex');
    const result = await pool.query(
      `INSERT INTO users (name, email, role, password_hash, email_verified, verification_token, avatar_color)
       VALUES ($1,$2,'analyst',$3,false,$4,'#6366f1')
       RETURNING id, name, email, role, bio, avatar_color, email_verified`,
      [name, email, hash, verificationToken]
    );
    const user = result.rows[0];
    const token = jwt.sign({ userId: user.id, role: user.role }, JWT_SECRET, { expiresIn: '1h' });
    const refreshToken = jwt.sign({ userId: user.id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    // In production: send verification email with verificationToken
    // For demo: auto-note in response (token value NOT logged to stdout)
    const isProd = process.env.NODE_ENV === 'production';
    res.status(201).json({
      token, refreshToken, user,
      message: 'Account created successfully.',
      ...(isProd ? {} : { verificationToken }), // dev only
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/login',
  [
    body('email').isEmail().withMessage('Valid email is required'),
    body('password').notEmpty().withMessage('Password is required'),
  ],
  handleValidationErrors,
  async (req, res) => {
    try {
      const { email, password } = req.body;
    const result = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    if (!result.rows.length) {
      pool.query(`INSERT INTO audit_logs (user_id,action,resource_type,metadata,ip_address) VALUES(NULL,'login_failed','user',$1,$2)`,
        [JSON.stringify({ email, reason: 'user_not_found' }), req.ip]).catch(()=>{});
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const user = result.rows[0];
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      pool.query(`INSERT INTO audit_logs (user_id,action,resource_type,metadata,ip_address) VALUES($1,'login_failed','user',$2,$3)`,
        [user.id, JSON.stringify({ email, reason: 'bad_password' }), req.ip]).catch(()=>{});
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    const token = jwt.sign({ userId: user.id, role: user.role }, JWT_SECRET, { expiresIn: '1h' });
    const refreshToken = jwt.sign({ userId: user.id, role: user.role }, JWT_SECRET, { expiresIn: '7d' });
    pool.query(`INSERT INTO audit_logs (user_id,action,resource_type,resource_id,metadata,ip_address) VALUES($1,'login','user',$2,$3,$4)`,
      [user.id, String(user.id), JSON.stringify({ email, role: user.role }), req.ip]).catch(()=>{});
    res.json({ token, refreshToken, user: { id: user.id, name: user.name, email: user.email, role: user.role, bio: user.bio, avatar_color: user.avatar_color, email_verified: user.email_verified } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/me', authenticate, (req, res) => res.json(req.user));

router.put('/profile', authenticate, async (req, res) => {
  try {
    const { name, bio = '', avatar_color } = req.body;
    const result = await pool.query(
      'UPDATE users SET name=$1, bio=$2, avatar_color=$3, updated_at=NOW() WHERE id=$4 RETURNING id,name,email,role,bio,avatar_color,email_verified',
      [name, bio, avatar_color || '#6366f1', req.user.id]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Change password (authenticated)
router.put('/password', authenticate, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'currentPassword and newPassword required' });
    if (newPassword.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    const result = await pool.query('SELECT password_hash FROM users WHERE id=$1', [req.user.id]);
    const valid = await bcrypt.compare(currentPassword, result.rows[0].password_hash);
    if (!valid) return res.status(401).json({ error: 'Current password is incorrect' });
    const hash = await bcrypt.hash(newPassword, 12);
    await pool.query('UPDATE users SET password_hash=$1, updated_at=NOW() WHERE id=$2', [hash, req.user.id]);
    res.json({ message: 'Password changed successfully' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Refresh access token using refresh token
router.post('/refresh', async (req, res) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) return res.status(400).json({ error: 'refreshToken required' });
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, JWT_SECRET);
    } catch {
      return res.status(401).json({ error: 'Invalid or expired refresh token' });
    }
    const newToken = jwt.sign({ userId: decoded.userId, role: decoded.role }, JWT_SECRET, { expiresIn: '1h' });
    res.json({ token: newToken });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Forgot password — generates a reset token
router.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email required' });
    const result = await pool.query('SELECT id FROM users WHERE email=$1', [email]);
    if (!result.rows.length) {
      // Don't leak whether email exists — but in demo mode show a message
      return res.json({ message: 'If that email is registered, a reset link has been sent.' });
    }
    const crypto = require('crypto');
    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour
    await pool.query('UPDATE users SET reset_token=$1, reset_token_expires=$2 WHERE id=$3', [token, expires, result.rows[0].id]);
    // In production: send email with link containing token
    // Token value is NOT returned or logged — user receives it via email
    const isProd = process.env.NODE_ENV === 'production';
    res.json({ message: 'Reset instructions sent' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Reset password using token
router.post('/reset-password', async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) return res.status(400).json({ error: 'token and newPassword required' });
    if (newPassword.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    const result = await pool.query(
      'SELECT id FROM users WHERE reset_token=$1 AND reset_token_expires > NOW()',
      [token]
    );
    if (!result.rows.length) return res.status(400).json({ error: 'Invalid or expired reset token' });
    const hash = await bcrypt.hash(newPassword, 12);
    await pool.query('UPDATE users SET password_hash=$1, reset_token=NULL, reset_token_expires=NULL, updated_at=NOW() WHERE id=$2', [hash, result.rows[0].id]);
    res.json({ message: 'Password reset successfully' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/users', authenticate, async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
    const result = await pool.query('SELECT id, name, email, role, created_at FROM users ORDER BY created_at DESC');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


module.exports = router;
