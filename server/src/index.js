require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const path = require('path');

const authRoutes = require('./routes/auth');
const datasetRoutes = require('./routes/datasets');
const cleaningRoutes = require('./routes/cleaning');
const queryRoutes = require('./routes/queries');
const dashboardRoutes = require('./routes/dashboards');
const aiRoutes = require('./routes/ai');
const analyticsRoutes = require('./routes/analytics');
const exportRoutes = require('./routes/export');
const { router: profilingRouter } = require('./routes/profiling');
const versionsRouter = require('./routes/versions');
const recipesRouter = require('./routes/recipes');
const catalogRouter = require('./routes/catalog');
const collaborationRouter = require('./routes/collaboration');
const jobsRouter = require('./routes/jobs');
const reportsRouter = require('./routes/reports');
const auditRouter = require('./routes/audit');
const pipelinesRouter = require('./routes/pipelines');
const scenariosRouter = require('./routes/scenarios');
const businessQuestionsRouter = require('./routes/businessQuestions');
const externalApiRouter = require('./routes/externalApi');
const syntaxHelperRouter = require('./routes/syntaxHelper');
const nlToSqlRouter = require('./routes/nlToSql');
const connectorsRouter = require('./routes/connectors');
const workspacesRouter = require('./routes/workspaces');
const maskingRouter = require('./routes/masking');
const webhooksRouter = require('./routes/webhooks');
const lineageRouter = require('./routes/lineage');
const annotationsRouter = require('./routes/annotations');
const automlRouter = require('./routes/automl');
const geoRouter = require('./routes/geo');
const pivotRouter = require('./routes/pivot');
const tfaRouter = require('./routes/tfa');
const pdfExportRouter = require('./routes/pdfExport');
const kaggleRouter = require('./routes/kaggle');
const githubRouter = require('./routes/github');
const tableauRouter = require('./routes/tableau');
const streamingRouter = require('./routes/streaming');
const knowledgeGraphRouter = require('./routes/knowledgeGraph');
const narrativesRouter = require('./routes/narratives');
const crmRouter = require('./routes/crm');
const vibeCodingRouter = require('./routes/vibeCoding');
const visualizationRouter = require('./routes/visualization');
const zohoRouter = require('./routes/zoho');
const explainableAIRouter = require('./routes/explainableAI');
const biasCheckRouter = require('./routes/biasCheck');
const syntheticRouter = require('./routes/synthetic');
const benchmarksRouter = require('./routes/benchmarks');
const contractsRouter = require('./routes/contracts');
const causalRouter = require('./routes/causal');
const { errorHandler, notFound } = require('./middleware/errorHandler');
const { reportErrorToHermes } = require('./utils/errorReporter');

const app = express();
const PORT = process.env.PORT || 3001;

app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'", 'https:'],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"],
    },
  },
}));
app.use(compression({ filter: (req, res) => {
  // Disable compression for SSE endpoints to prevent buffering
  if (req.path && req.path.includes('/streaming/')) return false;
  return compression.filter(req, res);
}}));
app.use(morgan('dev'));
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()).filter(Boolean)
  : []; // empty in production — no origin reflection
app.use(cors({ origin: allowedOrigins.length > 0 ? allowedOrigins : false, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// General API rate limit — 2000 req / 15 min (generous for dev; tighten in prod)
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 2000, standardHeaders: true, legacyHeaders: false });
app.use('/api', limiter);

// Stricter limit for auth endpoints — 50 req / 15 min
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 50, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many auth attempts, please try again later' } });

app.use('/api/auth', authLimiter, authRoutes);
app.use('/api/datasets', datasetRoutes);
app.use('/api/cleaning', cleaningRoutes);
app.use('/api/queries', queryRoutes);
app.use('/api/dashboards', dashboardRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/export', exportRoutes);
app.use('/api/profiling', profilingRouter);
app.use('/api/versions', versionsRouter);
app.use('/api/recipes', recipesRouter);
app.use('/api/catalog', catalogRouter);
app.use('/api/collaboration', collaborationRouter);
app.use('/api/jobs', jobsRouter);
app.use('/api/reports', reportsRouter);
app.use('/api/audit', auditRouter);
app.use('/api/pipelines', pipelinesRouter);
app.use('/api/scenarios', scenariosRouter);
app.use('/api/business-questions', businessQuestionsRouter);
app.use('/api/external-api', externalApiRouter);
app.use('/api/syntax-helper', syntaxHelperRouter);
app.use('/api/nl-to-sql', nlToSqlRouter);
app.use('/api/connectors', connectorsRouter);
app.use('/api/workspaces', workspacesRouter);
app.use('/api/masking', maskingRouter);
app.use('/api/webhooks', webhooksRouter);
app.use('/api/lineage', lineageRouter);
app.use('/api/annotations', annotationsRouter);
app.use('/api/automl', automlRouter);
app.use('/api/geo', geoRouter);
app.use('/api/pivot', pivotRouter);
app.use('/api/tfa', tfaRouter);
app.use('/api/pdf', pdfExportRouter);
app.use('/api/kaggle', kaggleRouter);
app.use('/api/github', githubRouter);
app.use('/api/tableau', tableauRouter);
app.use('/api/streaming', streamingRouter);
app.use('/api/knowledge-graph', knowledgeGraphRouter);
app.use('/api/narratives', narrativesRouter);
app.use('/api/crm', crmRouter);
app.use('/api/vibe-coding', vibeCodingRouter);
app.use('/api/visualization', visualizationRouter);
app.use('/api/zoho', zohoRouter);
app.use('/api/explainable-ai', explainableAIRouter);
app.use('/api/bias-check', biasCheckRouter);
app.use('/api/synthetic', syntheticRouter);
app.use('/api/benchmarks', benchmarksRouter);
app.use('/api/contracts', contractsRouter);
app.use('/api/causal', causalRouter);

// ── Inline routes for missing top-level resources ─────────────────────────────

const { authenticate, requireApiKeyScope } = require('./middleware/auth');
const pool = require('./db/pool');
const crypto = require('crypto');
const { validateReadOnlySql } = require('./utils/sqlGuard');

// GET /api/users — list all users (admin team management)
app.get('/api/users', authenticate, requireApiKeyScope('admin'), async (req, res) => {
  try {
    if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    const r = await pool.query('SELECT id, name, email, role, created_at FROM users ORDER BY created_at DESC');
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/alerts — list alerts for current user
app.get('/api/alerts', authenticate, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT a.*, d.name as dataset_name FROM alerts a LEFT JOIN datasets d ON a.dataset_id=d.id WHERE a.created_by=$1 ORDER BY a.created_at DESC`,
      [req.user.id]
    );
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/alerts — create an alert
app.post('/api/alerts', authenticate, async (req, res) => {
  try {
    const { name, dataset_id, condition_sql, threshold_value, comparison_operator = '>', notification_channel = 'email', notification_config = {} } = req.body;
    if (!name || !dataset_id) return res.status(400).json({ error: 'name and dataset_id required' });

    // Validate condition_sql if provided
    const condition = condition_sql || 'TRUE';
    const safeResult = validateReadOnlySql(condition);
    if (!safeResult.ok) return res.status(403).json({ error: safeResult.error || 'condition_sql must be a SELECT-only read-only expression' });

    const r = await pool.query(
      'INSERT INTO alerts (name, dataset_id, condition_sql, threshold_value, comparison_operator, notification_channel, notification_config, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [name, dataset_id, safeResult.sql, threshold_value || null, comparison_operator, notification_channel, JSON.stringify(notification_config), req.user.id]
    );
    res.status(201).json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/alerts/:id
app.delete('/api/alerts/:id', authenticate, async (req, res) => {
  try {
    await pool.query('DELETE FROM alerts WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    res.json({ message: 'Deleted' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/api-keys — list API keys for current user
app.get('/api/api-keys', authenticate, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT id, name, key_prefix, scopes, is_active, last_used, request_count, expires_at, created_at FROM api_keys WHERE user_id=$1 ORDER BY created_at DESC',
      [req.user.id]
    );
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/api-keys — create an API key
app.post('/api/api-keys', authenticate, requireApiKeyScope('admin'), async (req, res) => {
  try {
    const { name, permissions = ['read'], expires_at } = req.body;
    if (!name) return res.status(400).json({ error: 'name required' });
    const rawKey = `das_${crypto.randomBytes(24).toString('hex')}`;
    const keyHash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const keyPrefix = rawKey.substring(0, 12);
    const r = await pool.query(
      'INSERT INTO api_keys (name, key_hash, key_prefix, user_id, scopes, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, name, key_prefix, scopes, is_active, created_at',
      [name, keyHash, keyPrefix, req.user.id, JSON.stringify(permissions), expires_at || null]
    );
    res.status(201).json({ ...r.rows[0], key: rawKey, message: 'Store this key — it will not be shown again' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/api-keys/:id
app.delete('/api/api-keys/:id', authenticate, requireApiKeyScope('admin'), async (req, res) => {
  try {
    await pool.query('UPDATE api_keys SET is_active=false WHERE id=$1 AND user_id=$2', [req.params.id, req.user.id]);
    res.json({ message: 'API key revoked' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/cache/stats — query result cache statistics
app.get('/api/cache/stats', authenticate, async (req, res) => {
  try {
    const r = await pool.query('SELECT COUNT(*) as total_entries, SUM(hits) as total_hits FROM cache_entries').catch(() => ({ rows: [{ total_entries: 0, total_hits: 0 }] }));
    const stats = r.rows[0];
    res.json({
      totalEntries: parseInt(stats.total_entries) || 0,
      totalHits: parseInt(stats.total_hits) || 0,
      hitRate: stats.total_entries > 0 ? ((stats.total_hits / stats.total_entries) * 100).toFixed(1) + '%' : '0%',
      memoryUsage: process.memoryUsage(),
      uptime: process.uptime(),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/cache/clear
app.post('/api/cache/clear', authenticate, requireApiKeyScope('admin'), async (req, res) => {
  try {
    await pool.query('DELETE FROM cache_entries WHERE created_by=$1', [req.user.id]).catch(() => {});
    res.json({ message: 'Cache cleared' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Aliases: /api/hubspot/* and /api/salesforce/* → /api/crm/hubspot/* and /api/crm/salesforce/*
// These re-prefix the path so the CRM router's /hubspot/* routes match correctly
app.use('/api/hubspot', (req, res, next) => {
  req.url = '/hubspot' + req.url;
  crmRouter(req, res, next);
});
app.use('/api/salesforce', (req, res, next) => {
  req.url = '/salesforce' + req.url;
  crmRouter(req, res, next);
});

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', db: 'connected', timestamp: new Date().toISOString(), version: '5.0.0', uptime: Math.floor(process.uptime()) });
  } catch (e) {
    res.status(503).json({ status: 'degraded', db: 'disconnected', error: e.message });
  }
});

app.get('/api/ready', async (req, res) => {
  const checks = { db: false, python: false };
  try { await pool.query('SELECT 1'); checks.db = true; } catch {}
  try {
    const { default: axios } = await import('axios');
    await axios.get(`${process.env.PYTHON_SERVICE_URL || 'http://localhost:8000'}/health`, { timeout: 2000 });
    checks.python = true;
  } catch {}
  const allOk = checks.db && checks.python;
  res.status(allOk ? 200 : 503).json({ ready: allOk, checks });
});

// Serve the built frontend in all environments
app.use(express.static(path.join(__dirname, '../../client/dist')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, '../../client/dist/index.html')));

// Client-side error forwarding endpoint — must be BEFORE notFound middleware
app.post('/api/client-errors', express.json({ limit: '50kb' }), (req, res) => {
  const { message, stack, route, timestamp, userAgent, service = 'dataanalyst-pro-frontend' } = req.body || {};
  reportErrorToHermes(
    new Error(message || 'Frontend error'),
    {
      service,
      environment: process.env.NODE_ENV || 'production',
      route: route || 'unknown',
      method: 'CLIENT',
      statusCode: 0,
    }
  );
  res.json({ status: 'received' });
});

app.use(notFound);
app.use(errorHandler);

async function ensureMissingTables() {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL, role TEXT DEFAULT 'analyst',
      bio TEXT DEFAULT '', avatar_color TEXT DEFAULT '#6366f1',
      email_verified BOOLEAN DEFAULT false, verification_token TEXT,
      created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS audit_logs (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id),
      action TEXT NOT NULL, resource_type TEXT, resource_id TEXT,
      details JSONB DEFAULT '{}', ip_address TEXT, created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS benchmark_runs (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      dataset_id INTEGER, target_col TEXT, task_type TEXT,
      results JSONB DEFAULT '{}', total_ms INTEGER,
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query('ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS rows_returned INTEGER DEFAULT 0');
    await pool.query(`CREATE TABLE IF NOT EXISTS api_usage_log (
      id SERIAL PRIMARY KEY, api_key_id INTEGER REFERENCES api_keys(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL, dataset_id INTEGER REFERENCES datasets(id) ON DELETE SET NULL,
      rows_returned INTEGER DEFAULT 0, status_code INTEGER,
      ip_address TEXT, duration_ms INTEGER DEFAULT 0, created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_api_usage_log_key_created ON api_usage_log(api_key_id, created_at DESC)');
    await pool.query(`CREATE TABLE IF NOT EXISTS vibe_coding_keys (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL, api_key TEXT NOT NULL, created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(user_id, model_id)
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS vibe_coding_sessions (
      id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL, language TEXT, action TEXT,
      tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0, created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_vibe_coding_sessions_user_created ON vibe_coding_sessions(user_id, created_at DESC)');
    await pool.query(`CREATE TABLE IF NOT EXISTS zoho_oauth_states (
      nonce_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      redirect_uri TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
      consumed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS lineage_annotations (
      id SERIAL PRIMARY KEY, dataset_id INTEGER, node_id TEXT, node_label TEXT,
      annotation_type TEXT DEFAULT 'comment', content TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id), status TEXT DEFAULT 'open',
      created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_lineage_annotations_dataset_node_created ON lineage_annotations(dataset_id, node_id, created_at DESC)');
    await pool.query(`CREATE TABLE IF NOT EXISTS saved_charts (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL,
      dataset_id INTEGER REFERENCES datasets(id) ON DELETE SET NULL,
      dataset_name TEXT, config JSONB DEFAULT '{}', filters JSONB DEFAULT '[]',
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      lineage_snapshot JSONB DEFAULT '{}', created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_saved_charts_user_created ON saved_charts(user_id, created_at DESC)');
    await pool.query(`CREATE TABLE IF NOT EXISTS lineage_events (
      id SERIAL PRIMARY KEY, dataset_id INTEGER REFERENCES datasets(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL, actor TEXT, metadata JSONB DEFAULT '{}',
      created_at TIMESTAMP DEFAULT NOW()
    )`);
    await pool.query('CREATE INDEX IF NOT EXISTS idx_lineage_events_dataset_created ON lineage_events(dataset_id, created_at DESC)');
    await pool.query(`CREATE TABLE IF NOT EXISTS data_contracts (
      id SERIAL PRIMARY KEY, name TEXT NOT NULL,
      description TEXT DEFAULT '',
      dataset_id INTEGER REFERENCES datasets(id) ON DELETE SET NULL,
      rules JSONB DEFAULT '[]',
      created_by INTEGER REFERENCES users(id) ON DELETE CASCADE,
      last_validated_at TIMESTAMP, last_score INTEGER,
      created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP DEFAULT NOW()
    )`);
    console.log('[startup] Core tables verified/created');
  } catch (e) {
    console.error('[startup] Required table initialization failed:', e.message);
    throw e;
  }
}

let server;

async function startServer() {
  await ensureMissingTables();
  if (process.env.AUTO_SEED === 'true') {
    console.log('[startup] AUTO_SEED=true — running seed...');
    await require('../seed').seed();
    console.log('[startup] Auto-seed complete');
  }
  server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer().catch(async (error) => {
  console.error('[startup] Refusing to start without required database initialization:', error.message);
  try { await pool.end(); } catch (_) { /* preserve startup failure */ }
  process.exitCode = 1;
});

// Graceful shutdown
const shutdown = async (signal) => {
  console.log(`[${signal}] Graceful shutdown initiated...`);
  server.close(() => {
    pool.end().then(() => {
      console.log('[shutdown] DB pool closed. Exiting.');
      process.exit(0);
    }).catch(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10000); // force kill after 10s
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Report unhandled rejections to Hermes (non-blocking, fail silently)
process.on('unhandledRejection', (reason, promise) => {
  reportErrorToHermes(
    reason instanceof Error ? reason : new Error(String(reason)),
    {
      service: 'dataanalyst-pro-backend',
      environment: process.env.NODE_ENV || 'production',
      route: 'unhandled-rejection',
      method: 'unknown',
      statusCode: 500,
    }
  ).catch(() => {}); // Never crash on reporting failure
});

module.exports = app;
