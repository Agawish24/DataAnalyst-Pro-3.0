const express = require('express');
const https = require('https');
const dns = require('dns').promises;
const net = require('net');
const crypto = require('crypto');
const pool = require('../db/pool');
const { authenticate } = require('../middleware/auth');
const axios = require('axios');

const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET;

const signPayload = (body) => {
  if (!WEBHOOK_SECRET) return {};
  const sig = 'sha256=' + crypto.createHmac('sha256', WEBHOOK_SECRET).update(JSON.stringify(body)).digest('hex');
  return { 'X-Webhook-Signature': sig, 'X-Webhook-Timestamp': new Date().toISOString() };
};

const router = express.Router();

const isPublicIPv4 = (address) => {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, third, fourth] = octets;
  return !(
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0 && third === 113)
  );
};

const isPublicAddress = (address) => {
  const family = net.isIP(address);
  if (family === 4) return isPublicIPv4(address);
  if (family !== 6) return false;
  const normalized = address.toLowerCase();
  if (normalized.startsWith('::ffff:')) return isPublicIPv4(normalized.slice(7));
  // Permit global-unicast IPv6 only; reject unspecified, loopback, ULA,
  // link-local, multicast, and documentation ranges.
  return /^[23]/.test(normalized) && !normalized.startsWith('2001:db8:');
};

const resolvePublicWebhookTarget = async (rawUrl) => {
  let target;
  try { target = new URL(rawUrl); } catch { throw new Error('Webhook URL is invalid'); }
  if (target.protocol !== 'https:' || target.username || target.password || (target.port && target.port !== '443')) {
    throw new Error('Webhook URL must be HTTPS on the standard port and cannot include credentials');
  }
  const hostname = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('Webhook destination is not publicly routable');
  }
  const addresses = net.isIP(hostname)
    ? [{ address: hostname, family: net.isIP(hostname) }]
    : await dns.lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) {
    throw new Error('Webhook destination resolves to a non-public address');
  }
  return { target, address: addresses[0] };
};

const dispatchWebhook = async (webhook, payload, timeout) => {
  const method = String(webhook.method || 'POST').toUpperCase();
  if (!['POST', 'PUT', 'PATCH'].includes(method)) throw new Error('Unsupported webhook method');
  const { target, address } = await resolvePublicWebhookTarget(webhook.url);
  const pinnedAgent = new https.Agent({
    lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
  });
  const headers = webhook.headers && typeof webhook.headers === 'object' && !Array.isArray(webhook.headers)
    ? { ...webhook.headers } : {};
  for (const key of Object.keys(headers)) {
    if (['host', 'content-length', 'transfer-encoding', 'connection'].includes(key.toLowerCase())) delete headers[key];
  }
  return axios({
    method,
    url: target.toString(),
    headers: { 'Content-Type': 'application/json', ...headers, ...signPayload(payload) },
    data: payload,
    timeout,
    maxRedirects: 0,
    proxy: false,
    httpsAgent: pinnedAgent,
    validateStatus: () => true,
  });
};


// ── Groq AI narrative ────────────────────────────────────────────────────────
const groqChat = (messages) => new Promise((resolve, reject) => {
  const body = JSON.stringify({ model: 'llama-3.1-8b-instant', messages, max_tokens: 350, temperature: 0.35 });
  const req = https.request({
    hostname: 'api.groq.com', port: 443, path: '/openai/v1/chat/completions',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY}`, 'Content-Length': Buffer.byteLength(body) }
  }, res => {
    let d = ''; res.on('data', c => d += c);
    res.on('end', () => { try { resolve(JSON.parse(d)); } catch { reject(new Error('parse')); } });
  });
  req.on('error', reject); req.write(body); req.end();
});

const buildAlertNarrative = async (wh, rules, ruleResults, datasetName) => {
  const firedRules = ruleResults.filter(r => r.conditionMet);
  const fallback = `Alert "${wh.name}" fired on ${datasetName}. ` +
    firedRules.map(r => `${r.metric} (${r.agg_fn || 'avg'}) = ${r.currentValue?.toFixed(2)} ${r.operator} ${r.threshold_value}`).join('; ') + '.';

  if (!process.env.GROQ_API_KEY || !firedRules.length) return fallback;
  try {
    const ruleDesc = firedRules.map(r =>
      `${r.agg_fn || 'AVG'}(${r.metric}) = ${r.currentValue?.toFixed(2)} which is ${r.operator} threshold ${r.threshold_value} (severity: ${r.severity || 'medium'})`
    ).join('; ');
    const r = await groqChat([
      { role: 'system', content: 'You explain data alerts to business users in 1-2 sentences. Be specific about values, what the threshold is, and one action to take. No markdown.' },
      { role: 'user', content: `Alert: "${wh.name}" on dataset "${datasetName}". Rule(s) fired: ${ruleDesc}. Explain what happened and suggest one immediate action.` }
    ]);
    return r?.choices?.[0]?.message?.content || fallback;
  } catch { return fallback; }
};

// ── Write lineage event ──────────────────────────────────────────────────────
const writeLineage = async (datasetId, eventType, actor, metadata) => {
  if (!datasetId) return;
  try {
    await pool.query(
      `INSERT INTO lineage (dataset_id, event_type, actor, metadata) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [datasetId, eventType, actor, JSON.stringify(metadata)]
    );
  } catch { /* lineage table may not exist */ }
};

// ── Write audit trail entry ──────────────────────────────────────────────────
const writeAudit = async (webhookId, action, userId, metadata) => {
  try {
    const message = JSON.stringify({ userId, ...(metadata || {}) });
    await pool.query(
      `INSERT INTO alert_history (alert_id, status, message) VALUES ($1,$2,$3)`,
      [webhookId, action, message]
    );
  } catch (error) {
    console.error('[webhook history] failed to persist event', error.message);
  }
};

// ── Evaluate a single rule against dataset aggregate ───────────────────────
const evaluateRule = async (rule, datasetId) => {
  // Accept both naming conventions: internal rule objects use metric_col/operator,
  // DB row fields use threshold_column/threshold_operator
  const metric_col = rule.metric_col || rule.threshold_column;
  const operator   = rule.operator   || rule.threshold_operator;
  const { threshold_value, agg_fn = 'AVG' } = rule;
  if (!metric_col || !operator || threshold_value === undefined || threshold_value === null) return null;
  const safeDatasetId = String(datasetId || '');
  if (!/^[1-9]\d*$/.test(safeDatasetId)) return null;
  if (typeof metric_col !== 'string' || !metric_col.trim() || metric_col.length > 128 || /[\\x00-\\x1F\\x7F]/.test(metric_col)) return null;
  const safeAgg = String(agg_fn || 'AVG').toUpperCase();
  if (!['AVG', 'SUM', 'MIN', 'MAX', 'COUNT'].includes(safeAgg)) return null;
  const thresh = Number(threshold_value);
  if (!Number.isFinite(thresh)) return null;

  const quotedColumn = `"${metric_col.replace(/"/g, '""')}"`;
  const query = `SELECT ${safeAgg}(${quotedColumn}::numeric) as val FROM "data_${safeDatasetId}"`;
  const agg = await pool.query(query).catch(() => null);
  const currentValue = Number(agg?.rows[0]?.val);
  if (!Number.isFinite(currentValue)) return null;
  const ops = { '>': (a,b) => a>b, '<': (a,b) => a<b, '>=': (a,b) => a>=b, '<=': (a,b) => a<=b, '=': (a,b) => Math.abs(a-b)<0.0001, '!=': (a,b) => Math.abs(a-b)>=0.0001 };
  const conditionMet = ops[operator]?.(currentValue, thresh) ?? false;

  return { ...rule, currentValue, conditionMet, operator, threshold_value: thresh, metric: metric_col };
};

// ── Evaluate all rules with AND/OR logic ────────────────────────────────────
const evaluateAllRules = async (wh) => {
  const rules = Array.isArray(wh.rules) ? [...wh.rules] : [];
  // Backwards compat: synthesise from threshold_column/threshold_operator (actual DB columns)
  const tcol = wh.threshold_column;
  const top  = wh.threshold_operator;
  if (!rules.length && tcol) {
    rules.push({ metric_col: tcol, operator: top || '>', threshold_value: wh.threshold_value, agg_fn: 'AVG', severity: 'medium' });
  }
  if (!rules.length) return { conditionMet: true, ruleResults: [] };

  const ruleResults = await Promise.all(rules.map(r => evaluateRule(r, wh.dataset_id)));
  const validResults = ruleResults.filter(Boolean);

  const logic = ['AND', 'OR'].includes(String(wh.rule_logic || 'OR').toUpperCase()) ? String(wh.rule_logic || 'OR').toUpperCase() : 'OR';
  const conditionMet = validResults.length === rules.length && (logic === 'AND'
    ? validResults.every(r => r.conditionMet)
    : validResults.some(r => r.conditionMet));

  return { conditionMet, ruleResults: validResults };
};

// ── Rate limiting check ──────────────────────────────────────────────────────
const isRateLimited = (wh) => {
  if (!wh.last_triggered || !wh.min_interval_minutes) return false;
  const elapsed = (Date.now() - new Date(wh.last_triggered).getTime()) / 60000;
  return elapsed < parseFloat(wh.min_interval_minutes);
};

// ════════════════════════════════════════════════════════════════════════════
// CRUD
// ════════════════════════════════════════════════════════════════════════════
router.get('/', authenticate, async (req, res) => {
  try {
    // Own webhooks + shared ones
    const r = await pool.query(
      `SELECT w.*, d.name as dataset_name
       FROM webhooks w LEFT JOIN datasets d ON w.dataset_id=d.id
       WHERE w.created_by=$1
       ORDER BY w.created_at DESC`,
      [req.user.id]
    );
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/', authenticate, async (req, res) => {
  try {
    const {
      name, url, dataset_id, metric_col, operator, threshold_value,
      method = 'POST', headers = {}, payload_template,
      rules = [], rule_logic = 'OR',
      severity = 'medium', channel = 'webhook', channel_config = {},
      shared = false, min_interval_minutes = null,
    } = req.body;
    if (!name || !url) return res.status(400).json({ error: 'name and url required' });
    try { await resolvePublicWebhookTarget(url); } catch (error) { return res.status(400).json({ error: error.message }); }
    if (dataset_id !== undefined && dataset_id !== null) {
      if (!/^[1-9]\\d*$/.test(String(dataset_id))) return res.status(400).json({ error: 'Invalid dataset ID' });
      const datasetResult = await pool.query('SELECT id, uploaded_by FROM datasets WHERE id=$1', [dataset_id]);
      if (!datasetResult.rows.length) return res.status(404).json({ error: 'Dataset not found' });
      if (req.user.role !== 'admin' && String(datasetResult.rows[0].uploaded_by) !== String(req.user.id)) return res.status(403).json({ error: 'Forbidden' });
    }

    if (!['POST', 'PUT', 'PATCH'].includes(String(method).toUpperCase())) return res.status(400).json({ error: 'method must be POST, PUT, or PATCH' });
    if (!Array.isArray(rules) || rules.length > 20) return res.status(400).json({ error: 'rules must be an array with at most 20 items' });
    if (!['AND', 'OR'].includes(String(rule_logic).toUpperCase())) return res.status(400).json({ error: 'rule_logic must be AND or OR' });
    if (!['low', 'medium', 'high', 'critical'].includes(severity)) return res.status(400).json({ error: 'Invalid severity' });
    if (!['webhook', 'slack', 'teams', 'email', 'pagerduty'].includes(channel)) return res.status(400).json({ error: 'Invalid notification channel' });
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return res.status(400).json({ error: 'headers must be an object' });
    if (!channel_config || typeof channel_config !== 'object' || Array.isArray(channel_config)) return res.status(400).json({ error: 'channel_config must be an object' });
    if (payload_template !== undefined && payload_template !== null && (typeof payload_template !== 'string' || payload_template.length > 5000)) return res.status(400).json({ error: 'payload_template must be a string up to 5000 characters' });
    let interval = null;
    if (min_interval_minutes !== undefined && min_interval_minutes !== null && min_interval_minutes !== '') {
      interval = Number(min_interval_minutes);
      if (!Number.isFinite(interval) || interval < 0 || interval > 10080) return res.status(400).json({ error: 'min_interval_minutes must be between 0 and 10080' });
    }

    const finalRules = rules.length ? rules : (metric_col ? [{
      metric_col, operator: operator || '>', threshold_value, agg_fn: 'AVG', severity, label: name,
    }] : []);
    const allowedOperators = ['>', '<', '>=', '<=', '=', '!='];
    const allowedAggregates = ['AVG', 'SUM', 'MIN', 'MAX', 'COUNT'];
    for (const rule of finalRules) {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule) ||
          typeof rule.metric_col !== 'string' || !rule.metric_col.trim() || rule.metric_col.length > 128 || /[\\x00-\\x1F\\x7F]/.test(rule.metric_col) ||
          rule.threshold_value === undefined || rule.threshold_value === null || String(rule.threshold_value).trim() === '' ||
          !allowedOperators.includes(rule.operator) ||
          !allowedAggregates.includes(String(rule.agg_fn || 'AVG').toUpperCase()) ||
          !Number.isFinite(Number(rule.threshold_value)) || (rule.severity && !['low', 'medium', 'high', 'critical'].includes(rule.severity))) {
        return res.status(400).json({ error: 'Each rule must contain a valid metric, aggregate, operator, and numeric threshold' });
      }
    }

    const r = await pool.query(
      `INSERT INTO webhooks
         (name, url, method, event_type, threshold_column, threshold_value, threshold_operator,
          dataset_id, created_by, rules, rule_logic, severity, channel, channel_config,
          headers, payload_template, min_interval_minutes, shared)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [name, url, String(method).toUpperCase(),
       req.body.event_type || req.body.event || null,
       metric_col || null, threshold_value ?? null, operator || null,
       dataset_id || null, req.user.id, JSON.stringify(finalRules), String(rule_logic).toUpperCase(),
       severity, channel, JSON.stringify(channel_config), JSON.stringify(headers),
       payload_template || null, interval, Boolean(shared)]
    );
    res.status(201).json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/:id', authenticate, async (req, res) => {
  try {
    const { name, url, is_active, metric_col, threshold_column, operator, threshold_operator, threshold_value, event_type, event } = req.body;
    if (url !== undefined) {
      try { await resolvePublicWebhookTarget(url); } catch (error) { return res.status(400).json({ error: error.message }); }
    }
    const r = await pool.query(
      `UPDATE webhooks SET
         name=COALESCE($1,name), url=COALESCE($2,url), is_active=COALESCE($3,is_active),
         threshold_column=COALESCE($4,threshold_column),
         threshold_operator=COALESCE($5,threshold_operator),
         threshold_value=COALESCE($6,threshold_value),
         event_type=COALESCE($7,event_type)
       WHERE id=$8 AND created_by=$9 RETURNING *`,
      [name || null, url || null, is_active ?? null,
       threshold_column || metric_col || null,
       threshold_operator || operator || null,
       threshold_value ?? null,
       event_type || event || null,
       req.params.id, req.user.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(r.rows[0]);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/:id', authenticate, async (req, res) => {
  try {
    await pool.query('DELETE FROM webhooks WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    res.json({ message: 'Webhook deleted' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ════════════════════════════════════════════════════════════════════════════
// Test — always fires without condition check
// ════════════════════════════════════════════════════════════════════════════
router.post('/:id/test', authenticate, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM webhooks WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    const wh = r.rows[0];
    const payload = { event: 'test', webhook: wh.name, timestamp: new Date().toISOString(), message: 'Test trigger from DataAnalyst Pro' };
    try {
      const resp = await dispatchWebhook(wh, payload, 10000);
      const ok = resp.status >= 200 && resp.status < 300;
      await writeAudit(wh.id, ok ? 'test_ok' : 'test_failed', req.user.id, { status: resp.status });
      res.json({ ok, status: resp.status });
    } catch (e) {
      await writeAudit(wh.id, 'test_failed', req.user.id, { error: e.message });
      res.json({ ok: false, error: 'Webhook test delivery failed' });
    }
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ════════════════════════════════════════════════════════════════════════════
// Trigger — full rule engine evaluation with AI narrative + governance
// ════════════════════════════════════════════════════════════════════════════
router.post('/:id/trigger', authenticate, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM webhooks WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    const wh = r.rows[0];
    if (!wh.is_active) return res.status(400).json({ error: 'Webhook is disabled' });

    // ── Rate limit check ─────────────────────────────────────────────
    if (isRateLimited(wh)) {
      const remaining = parseFloat(wh.min_interval_minutes) - (Date.now() - new Date(wh.last_triggered).getTime()) / 60000;
      return res.json({ triggered: false, reason: `Rate limited — wait ${remaining.toFixed(1)} more minute(s)` });
    }

    // ── Evaluate all rules ───────────────────────────────────────────
    const { conditionMet, ruleResults } = await evaluateAllRules(wh);
    if (!conditionMet) {
      const summary = ruleResults.map(r => `${r.metric} = ${r.currentValue?.toFixed(2)} (threshold: ${r.operator} ${r.threshold_value})`).join('; ');
      return res.json({ triggered: false, reason: `Condition not met: ${summary}`, ruleResults });
    }

    const triggeredAt = new Date().toISOString();
    const metaResult = await pool.query('SELECT name FROM datasets WHERE id=$1', [wh.dataset_id]).catch(() => ({ rows: [] }));
    const datasetName = metaResult.rows[0]?.name || 'unknown dataset';

    // ── AI narrative + payload in parallel ──────────────────────────
    const [narrative] = await Promise.all([
      buildAlertNarrative(wh, wh.rules || [], ruleResults, datasetName),
    ]);

    const governance = {
      webhook_name: wh.name,
      dataset_name: datasetName,
      dataset_version: '1.0',
      triggered_at: triggeredAt,
      triggered_at_display: new Date(triggeredAt).toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }),
      rules_fired: ruleResults.filter(r => r.conditionMet).length,
      rule_logic: wh.rule_logic || 'OR',
      severity: wh.severity || 'medium',
    };

    // Build outbound payload
    const firedRule = ruleResults.find(r => r.conditionMet) || ruleResults[0] || {};
    const currentValue = firedRule.currentValue ?? null;
    const payload = wh.payload_template
      ? (() => { try { return JSON.parse(wh.payload_template.replace('{{value}}', currentValue).replace('{{threshold}}', firedRule.threshold_value).replace('{{metric}}', firedRule.metric).replace('{{timestamp}}', triggeredAt).replace('{{narrative}}', narrative)); } catch { return {}; } })()
      : { event: 'threshold_alert', webhook_name: wh.name, dataset: datasetName, rules_fired: governance.rules_fired, rule_results: ruleResults.filter(r => r.conditionMet).map(r => ({ metric: r.metric, value: r.currentValue, operator: r.operator, threshold: r.threshold_value })), narrative, severity: wh.severity || 'medium', timestamp: triggeredAt, governance };

    // ── Dispatch webhook ─────────────────────────────────────────────
    let dispatchOk = false, responseStatus = 0;
    try {
      const resp = await dispatchWebhook(wh, payload, 12000);
      responseStatus = resp.status;
      dispatchOk = resp.status >= 200 && resp.status < 300;
    } catch (e) { responseStatus = e.response?.status || 0; }

    // ── Persist: update webhook + write history + lineage in parallel ─
    await Promise.all([
      pool.query('UPDATE webhooks SET last_triggered=NOW(), trigger_count=trigger_count+1 WHERE id=$1', [wh.id]),
      writeAudit(wh.id, dispatchOk ? 'triggered' : 'trigger_failed', req.user.id, { currentValue, narrative, governance, responseStatus }),
      writeLineage(wh.dataset_id, 'alert_triggered', `user:${req.user.id}`, {
        webhook_name: wh.name, severity: wh.severity, rules_fired: governance.rules_fired,
        rule_summary: ruleResults.filter(r => r.conditionMet).map(r => `${r.metric} ${r.operator} ${r.threshold_value}`).join(' AND '),
        triggered_at: triggeredAt, dataset_name: datasetName,
      }),
    ]);

    res.json({ triggered: dispatchOk, currentValue, ruleResults, narrative, governance, payload });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ════════════════════════════════════════════════════════════════════════════
// History / audit trail
// ════════════════════════════════════════════════════════════════════════════
router.get('/:id/history', authenticate, async (req, res) => {
  try {
    const owner = await pool.query('SELECT id FROM webhooks WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    if (!owner.rows.length) return res.status(404).json({ error: 'Not found' });
    const history = await pool.query(
      'SELECT id, status, message, created_at FROM alert_history WHERE alert_id=$1 ORDER BY created_at DESC LIMIT 50',
      [req.params.id]
    );
    const normalized = history.rows.map((row) => {
      let details = {};
      try { details = JSON.parse(row.message || '{}'); } catch { details = {}; }
      return {
        ...row,
        ...details,
        triggered_at: row.created_at,
        triggered_value: details.currentValue ?? null,
        response_code: details.responseStatus ?? null,
        narrative: details.narrative ?? null,
        metadata: details,
      };
    });
    res.json(normalized);
  } catch (err) { res.status(500).json({ error: 'Unable to load webhook history' }); }
});

// ════════════════════════════════════════════════════════════════════════════
// Evaluate rules without triggering (dry-run)
// ════════════════════════════════════════════════════════════════════════════
router.post('/:id/evaluate', authenticate, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM webhooks WHERE id=$1 AND created_by=$2', [req.params.id, req.user.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    const wh = r.rows[0];
    const { conditionMet, ruleResults } = await evaluateAllRules(wh);
    const metaResult = await pool.query('SELECT name FROM datasets WHERE id=$1', [wh.dataset_id]).catch(() => ({ rows: [] }));
    const datasetName = metaResult.rows[0]?.name || 'unknown dataset';

    let narrative = null;
    if (conditionMet) {
      narrative = await buildAlertNarrative(wh, wh.rules || [], ruleResults, datasetName);
    }

    res.json({ conditionMet, ruleResults, narrative, datasetName, evaluated_at: new Date().toISOString() });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
