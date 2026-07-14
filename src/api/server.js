'use strict';
const express   = require('express');
const helmet    = require('helmet');
const cors      = require('cors');
const compression = require('compression');
const bcrypt    = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const swaggerUI = require('swagger-ui-express');
const swaggerJSDoc = require('swagger-jsdoc');
const path      = require('path');

const { createLogger } = require('../core/logger');
const auth      = require('./middleware/auth');
const db        = require('../db/couch');
const tenant    = require('../tenant/manager');
const ai        = require('../ai/client');
const reports   = require('../reports/engine');
const billing   = require('../billing/engine');
const { sessions } = require('../realtime/ws-bridge');

const log = createLogger('api');

const swaggerSpec = swaggerJSDoc({
  definition: {
    openapi: '3.0.0',
    info: { title: 'TechLife VoiceBridge Enterprise API', version: '2.0.0',
            description: 'Multi-Tenant AI Call Center Platform' },
    servers: [{ url: `http://localhost:${process.env.API_PORT||4000}` }],
    components: {
      securitySchemes: { bearerAuth: { type:'http', scheme:'bearer', bearerFormat:'JWT' } }
    },
    security: [{ bearerAuth: [] }],
  },
  apis: [__filename],
});

async function startAPI(port) {
  const app = express();
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors());
  app.use(compression());
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use('/api-docs', swaggerUI.serve, swaggerUI.setup(swaggerSpec));
  app.use('/', express.static(path.join(__dirname, '../../public')));

  // ════════════════════════════════════════════════════════════
  //  SUPERADMIN AUTH
  // ════════════════════════════════════════════════════════════
  app.post('/api/superadmin/login', async (req, res) => {
    try {
      const { email, password } = req.body;
      const docs = await db.findDocs(db.G['vb_superadmins'], { email }, null, 1);
      if (!docs.length) return res.status(401).json({ error: 'Invalid credentials' });
      const ok = await bcrypt.compare(password, docs[0].password_hash);
      if (!ok) return res.status(401).json({ error: 'Invalid credentials' });
      const token = auth.sign({ id: docs[0]._id, email, role: 'superadmin' });
      res.json({ token, role: 'superadmin' });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ════════════════════════════════════════════════════════════
  //  SUPERADMIN — TENANT MANAGEMENT
  // ════════════════════════════════════════════════════════════
  /** @swagger
   * /api/superadmin/tenants:
   *   get: { summary: "List all tenants", tags: [SuperAdmin] }
   */
  app.get('/api/superadmin/tenants', auth.requireSuperAdmin, async (req, res) => {
    const list = await db.listTenants();
    res.json({ tenants: list, count: list.length });
  });

  app.post('/api/superadmin/tenants', auth.requireSuperAdmin, async (req, res) => {
    try {
      const id = await db.createTenant(req.body);
      await db.audit('tenant.created', req.user.email, id, req.body);
      res.json({ id, ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.put('/api/superadmin/tenants/:id', auth.requireSuperAdmin, async (req, res) => {
    await db.updateTenant(req.params.id, req.body);
    res.json({ ok: true });
  });

  app.delete('/api/superadmin/tenants/:id', auth.requireSuperAdmin, async (req, res) => {
    await db.update(db.G['vb_tenants'], req.params.id, { status: 'suspended' });
    res.json({ ok: true });
  });

  app.get('/api/superadmin/stats', auth.requireSuperAdmin, async (req, res) => {
    const tenants = await db.listTenants();
    let totalCost = 0;
    for (const t of tenants) {
      const b = await billing.getMonthlyBilling(t._id).catch(() => ({}));
      totalCost += b.total_cost || 0;
    }
    res.json({ total_tenants: tenants.length, active_tenants: tenants.filter(t=>t.status==='active').length,
               total_active_calls: sessions.size, total_cost_month: totalCost });
  });

  // ════════════════════════════════════════════════════════════
  //  TENANT AUTH
  // ════════════════════════════════════════════════════════════
  app.post('/api/tenant/:tenantId/login', async (req, res) => {
    try {
      const { email, password } = req.body;
      const user = await tenant.authenticateUser(req.params.tenantId, email, password);
      if (!user) return res.status(401).json({ error: 'Invalid credentials' });
      const t = await db.getTenant(req.params.tenantId);
      if (!t || t.status !== 'active') return res.status(403).json({ error: 'Tenant suspended' });
      const token = auth.sign({ id: user._id, email, role: user.role, tenant_id: req.params.tenantId });
      res.json({ token, user: { id: user._id, name: user.name, role: user.role, email } });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ════════════════════════════════════════════════════════════
  //  TENANT — USERS
  // ════════════════════════════════════════════════════════════
  app.get('/api/tenant/:tenantId/users', auth.requireTenantAccess, async (req, res) => {
    const users = await tenant.listUsers(req.params.tenantId);
    res.json({ users, count: users.length });
  });

  app.post('/api/tenant/:tenantId/users', auth.requireTenantAdmin, async (req, res) => {
    try {
      const user = await tenant.createUser(req.params.tenantId, req.body);
      res.json({ ok: true, ...user });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.put('/api/tenant/:tenantId/users/:userId/status', auth.requireTenantAccess, async (req, res) => {
    await tenant.updateUserStatus(req.params.tenantId, req.params.userId, req.body.status);
    res.json({ ok: true });
  });

  // ════════════════════════════════════════════════════════════
  //  TENANT — CALLS
  // ════════════════════════════════════════════════════════════
  app.get('/api/tenant/:tenantId/calls', auth.requireTenantAccess, async (req, res) => {
    const rows = await db.viewQuery(db.tdb(req.params.tenantId,'calls'), 'idx', 'active',
      { key: req.params.tenantId, include_docs: true });
    res.json({ calls: rows.map(r=>r.doc||r.value), count: rows.length });
  });

  app.get('/api/tenant/:tenantId/calls/:callId', auth.requireTenantAccess, async (req, res) => {
    const call = await db.get(db.tdb(req.params.tenantId,'calls'), req.params.callId);
    if (!call) return res.status(404).json({ error: 'Not found' });
    const txs = await db.findDocs(db.tdb(req.params.tenantId,'transcripts'), { call_id: req.params.callId });
    res.json({ call, transcripts: txs });
  });

  app.post('/api/tenant/:tenantId/calls/incoming', async (req, res) => {
    try {
      const tid = req.params.tenantId;
      const t = await db.getTenant(tid);
      if (!t || t.status !== 'active') return res.status(403).json({ error: 'Tenant inactive' });
      const callId = req.body.call_id || uuidv4();
      await db.saveCall(tid, { call_id: callId, pbx: req.body.pbx || 'api',
        caller_num: req.body.caller, exten: req.body.exten });
      const agents = await tenant.listUsers(tid);
      const available = agents.filter(a => a.status === 'online' && a.role === 'agent');
      res.json({ call_id: callId, agent: available[0] || null });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/tenant/:tenantId/calls/:callId/hangup', async (req, res) => {
    await db.endCall(req.params.tenantId, req.params.callId, { duration_sec: req.body.duration });
    res.json({ ok: true });
  });

  app.post('/api/tenant/:tenantId/csat', async (req, res) => {
    await db.saveCSAT(req.params.tenantId, req.body);
    res.json({ ok: true });
  });

  // ════════════════════════════════════════════════════════════
  //  TENANT — AI
  // ════════════════════════════════════════════════════════════
  app.post('/api/tenant/:tenantId/ai/chat', auth.requireTenantAccess, async (req, res) => {
    try {
      const { message, lang = 'en', history = [], call_id, vendor } = req.body;
      const t0 = Date.now();
      const msgs = [...history, { role:'user', content:`[${lang}]: ${message}` }];
      const cfg = await db.getPricingConfig(req.params.tenantId);
      const v = vendor || cfg?.vendors?.llm ? Object.keys(cfg.vendors.llm)[0] : 'claude_sonnet';
      const result = await ai.callCenterRespond({
        history: msgs, callerLang: lang, callId: call_id,
        tenantId: req.params.tenantId, vendor: v,
      });
      if (call_id) {
        await billing.recordUsage(req.params.tenantId, call_id, {
          llm_vendor: result.vendor, llm_tokens_in: result.tokens_in, llm_tokens_out: result.tokens_out,
        });
      }
      res.json({ reply: result.text, vendor: result.vendor, ms: Date.now()-t0 });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/tenant/:tenantId/ai/translate', auth.requireTenantAccess, async (req, res) => {
    const { text, source, target = 'en', vendor } = req.body;
    const cfg = await db.getPricingConfig(req.params.tenantId);
    const v = vendor || (cfg?.settings?.default_translation) || null;
    const result = await ai.translate(text, source, target, v);
    res.json(result);
  });

  app.post('/api/tenant/:tenantId/ai/detect', auth.requireTenantAccess, async (req, res) => {
    const result = await ai.detectLanguage(req.body.text || '');
    res.json({ ...result, lang_name: ai.LANG_NAMES[result.lang] || result.lang });
  });

  // ════════════════════════════════════════════════════════════
  //  TENANT — PRICING CONFIG
  // ════════════════════════════════════════════════════════════
  app.get('/api/tenant/:tenantId/pricing', auth.requireTenantAdmin, async (req, res) => {
    const cfg = await db.getPricingConfig(req.params.tenantId);
    res.json(cfg || {});
  });

  app.put('/api/tenant/:tenantId/pricing', auth.requireTenantAdmin, async (req, res) => {
    await db.updatePricingConfig(req.params.tenantId, req.body);
    res.json({ ok: true });
  });

  // ════════════════════════════════════════════════════════════
  //  TENANT — PBX CONFIG
  // ════════════════════════════════════════════════════════════
  app.get('/api/tenant/:tenantId/pbx', auth.requireTenantAdmin, async (req, res) => {
    const cfg = await db.getPBXConfig(req.params.tenantId);
    // Redact passwords
    if (cfg) { cfg.password = cfg.password ? '***' : null; cfg.esl_pass = '***'; cfg.api_key = cfg.api_key ? '***' : null; }
    res.json(cfg || {});
  });

  app.put('/api/tenant/:tenantId/pbx', auth.requireTenantAdmin, async (req, res) => {
    await tenant.setPBXConfig(req.params.tenantId, req.body);
    res.json({ ok: true });
  });

  // ════════════════════════════════════════════════════════════
  //  TENANT — WEBHOOKS (OUTBOUND)
  // ════════════════════════════════════════════════════════════
  app.get('/api/tenant/:tenantId/webhooks', auth.requireTenantAdmin, async (req, res) => {
    const t = await db.getTenant(req.params.tenantId);
    res.json({ webhooks: t?.webhook_out || [] });
  });

  app.post('/api/tenant/:tenantId/webhooks', auth.requireTenantAdmin, async (req, res) => {
    await tenant.addOutboundWebhook(req.params.tenantId, req.body);
    res.json({ ok: true });
  });

  app.delete('/api/tenant/:tenantId/webhooks/:webhookId', auth.requireTenantAdmin, async (req, res) => {
    await tenant.removeOutboundWebhook(req.params.tenantId, req.params.webhookId);
    res.json({ ok: true });
  });

  // ── Test outbound webhook ──────────────────────────────────
  app.post('/api/tenant/:tenantId/webhooks/test', auth.requireTenantAdmin, async (req, res) => {
    const { url, headers = {} } = req.body;
    try {
      const axios = require('axios');
      const r = await axios.post(url, {
        event: 'webhook.test', tenant_id: req.params.tenantId,
        ts: new Date().toISOString(), message: 'TechLife VoiceBridge webhook test'
      }, { headers, timeout: 8000 });
      res.json({ ok: true, status: r.status });
    } catch (e) { res.json({ ok: false, error: e.message }); }
  });

  // ════════════════════════════════════════════════════════════
  //  TENANT — CRM
  // ════════════════════════════════════════════════════════════
  app.put('/api/tenant/:tenantId/crm', auth.requireTenantAdmin, async (req, res) => {
    await tenant.setCRMIntegration(req.params.tenantId, req.body);
    res.json({ ok: true });
  });

  // ════════════════════════════════════════════════════════════
  //  TENANT — ORDERS
  // ════════════════════════════════════════════════════════════
  app.get('/api/tenant/:tenantId/orders/:id', auth.requireTenantAccess, async (req, res) => {
    const doc = await db.get(db.tdb(req.params.tenantId,'orders'), `order_${req.params.id}`);
    res.json(doc || { error: 'Not found' });
  });

  app.post('/api/tenant/:tenantId/orders', auth.requireTenantAccess, async (req, res) => {
    const doc = { _id:`order_${req.body.order_id||uuidv4()}`, type:'order', ...req.body };
    const r = await db.save(db.tdb(req.params.tenantId,'orders'), doc);
    res.json({ id: r?.id });
  });

  // ════════════════════════════════════════════════════════════
  //  TENANT — REPORTS
  // ════════════════════════════════════════════════════════════
  app.get('/api/tenant/:tenantId/reports/dashboard', auth.requireTenantAccess, async (req, res) => {
    const summary = await reports.getDashboardSummary(req.params.tenantId);
    res.json(summary);
  });

  app.get('/api/tenant/:tenantId/reports/cdr', auth.requireTenantAccess, async (req, res) => {
    const { from, to, format } = req.query;
    const data = await reports.getCDR(req.params.tenantId, from, to, req.query);
    if (format === 'csv') {
      res.setHeader('Content-Type','text/csv');
      res.setHeader('Content-Disposition','attachment; filename=cdr.csv');
      return res.send(reports.toCSV(data.records, ['_id','start_time','caller_num','agent_id','queue','duration_sec','wait_sec','disposition','caller_lang']));
    }
    res.json(data);
  });

  app.get('/api/tenant/:tenantId/reports/acd', auth.requireTenantAccess, async (req, res) => {
    const data = await reports.getACDReport(req.params.tenantId, req.query.from, req.query.to);
    res.json(data);
  });

  app.get('/api/tenant/:tenantId/reports/csat', auth.requireTenantAccess, async (req, res) => {
    const data = await reports.getCSATReport(req.params.tenantId, req.query.from, req.query.to);
    res.json(data);
  });

  app.get('/api/tenant/:tenantId/reports/queue', auth.requireTenantAccess, async (req, res) => {
    const data = await reports.getQueueReport(req.params.tenantId, req.query.from, req.query.to);
    res.json(data);
  });

  app.get('/api/tenant/:tenantId/reports/billing', auth.requireTenantAdmin, async (req, res) => {
    const data = await reports.getBillingReport(req.params.tenantId, req.query.month);
    res.json(data);
  });

  app.get('/api/tenant/:tenantId/reports/agents', auth.requireTenantAccess, async (req, res) => {
    const data = await reports.getAgentReport(req.params.tenantId, req.query.from, req.query.to);
    res.json(data);
  });

  // ── On-demand report delivery ─────────────────────────────
  app.post('/api/tenant/:tenantId/reports/deliver', auth.requireTenantAdmin, async (req, res) => {
    const { report_type, from, to, delivery } = req.body;
    let data;
    switch(report_type) {
      case 'cdr':     data = await reports.getCDR(req.params.tenantId, from, to); break;
      case 'acd':     data = await reports.getACDReport(req.params.tenantId, from, to); break;
      case 'csat':    data = await reports.getCSATReport(req.params.tenantId, from, to); break;
      case 'billing': data = await reports.getBillingReport(req.params.tenantId, req.body.month); break;
      default:        data = await reports.getDashboardSummary(req.params.tenantId);
    }
    await reports.deliverReport(req.params.tenantId, { report_type, ...data }, delivery);
    res.json({ ok: true });
  });

  // ════════════════════════════════════════════════════════════
  //  HEALTH + SEED
  // ════════════════════════════════════════════════════════════
  app.get('/health', (req, res) => {
    res.json({ status:'ok', uptime: Math.round(process.uptime()), version:'2.0.0' });
  });

  app.get('/api/stats', async (req, res) => {
    const tenants = await db.listTenants();
    res.json({ total_tenants: tenants.length, active_calls: sessions.size,
               uptime: Math.round(process.uptime()), node: process.version });
  });

  // Auto-seed superadmin
  app.post('/api/seed', async (req, res) => {
    const email = process.env.SUPERADMIN_EMAIL || 'superadmin@techlife.ai';
    const pass  = process.env.SUPERADMIN_PASS  || 'SuperAdmin@2024';
    const existing = await db.findDocs(db.G['vb_superadmins'], { email }, null, 1);
    if (!existing.length) {
      const hash = await bcrypt.hash(pass, 12);
      await db.save(db.G['vb_superadmins'], {
        _id: `sa_${uuidv4()}`, type: 'superadmin', email, password_hash: hash,
        name: 'Super Admin', created_at: new Date().toISOString(),
      });
    }
    res.json({ ok: true });
  });

  app.use((err, req, res, next) => {
    log.error('API error: %s', err.message);
    res.status(500).json({ error: err.message });
  });

  await new Promise(r => app.listen(port, '0.0.0.0', r));
  // Auto-seed
  try { await require('axios').post(`http://127.0.0.1:${port}/api/seed`); } catch {}
  return app;
}

module.exports = { startAPI };
