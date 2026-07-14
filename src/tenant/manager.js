'use strict';
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const db = require('../db/couch');
const { createLogger } = require('../core/logger');
const log = createLogger('tenant');

// ── Create tenant user ────────────────────────────────────────
async function createUser(tenantId, userData) {
  const hash = await bcrypt.hash(userData.password, 12);
  const doc = {
    _id: `user_${uuidv4()}`, type: 'agent',
    tenant_id: tenantId,
    name:      userData.name,
    email:     userData.email,
    username:  userData.username || userData.email,
    password_hash: hash,
    role:      userData.role || 'agent', // agent | supervisor | admin
    languages: userData.languages || ['en'],
    exten:     userData.exten || null,
    status:    'offline',
    created_at: new Date().toISOString(),
  };
  const r = await db.save(db.tdb(tenantId, 'agents'), doc);
  return { id: r?.id, email: doc.email, role: doc.role };
}

async function getUser(tenantId, id) {
  const doc = await db.get(db.tdb(tenantId, 'agents'), id);
  if (!doc) return null;
  const { password_hash, ...safe } = doc;
  return safe;
}

async function listUsers(tenantId) {
  const docs = await db.listAllDocs(db.tdb(tenantId, 'agents'));
  return docs.filter(d => d?.type === 'agent').map(({ password_hash, ...d }) => d);
}

async function authenticateUser(tenantId, email, password) {
  const docs = await db.findDocs(db.tdb(tenantId,'agents'), { email }, null, 1);
  if (!docs.length) return null;
  const ok = await bcrypt.compare(password, docs[0].password_hash);
  if (!ok) return null;
  const { password_hash, ...safe } = docs[0];
  return safe;
}

async function updateUserStatus(tenantId, userId, status) {
  return db.update(db.tdb(tenantId,'agents'), userId, { status });
}

// ── Tenant PBX config ─────────────────────────────────────────
async function setPBXConfig(tenantId, config) {
  return db.savePBXConfig(tenantId, {
    pbx_type:   config.type,      // asterisk | freeswitch | kamailio | api | webhook
    host:       config.host,
    port:       config.port,
    username:   config.username,
    password:   config.password,
    context:    config.context    || 'techlife-inbound',
    esl_port:   config.esl_port   || 8021,
    esl_pass:   config.esl_pass   || 'ClueCon',
    ari_user:   config.ari_user   || 'techlife',
    ari_pass:   config.ari_pass   || 'techlifeari2024',
    ws_url:     config.ws_url,    // if connecting via WebSocket
    api_url:    config.api_url,   // if connecting via REST API
    api_key:    config.api_key,
    webhook_secret: config.webhook_secret,
    enabled:    true,
    updated_at: new Date().toISOString(),
  });
}

// ── Outbound webhook config ───────────────────────────────────
async function addOutboundWebhook(tenantId, webhook) {
  const tenant = await db.getTenant(tenantId);
  if (!tenant) throw new Error('Tenant not found');
  const webhooks = tenant.webhook_out || [];
  webhooks.push({
    id:       uuidv4(),
    name:     webhook.name,
    url:      webhook.url,
    events:   webhook.events || ['call.started','call.ended','transcript','cdr'],
    headers:  webhook.headers || {},
    enabled:  true,
    created_at: new Date().toISOString(),
  });
  await db.updateTenant(tenantId, { webhook_out: webhooks });
  log.info('Webhook added to tenant %s: %s', tenantId, webhook.url);
}

async function removeOutboundWebhook(tenantId, webhookId) {
  const tenant = await db.getTenant(tenantId);
  const webhooks = (tenant?.webhook_out || []).filter(w => w.id !== webhookId);
  await db.updateTenant(tenantId, { webhook_out: webhooks });
}

// ── CRM integration ───────────────────────────────────────────
async function setCRMIntegration(tenantId, crm) {
  await db.updateTenant(tenantId, {
    crm_integration: {
      type:    crm.type,    // salesforce | hubspot | zoho | zendesk | custom
      url:     crm.url,
      api_key: crm.api_key,
      mapping: crm.mapping || {},
      enabled: true,
      updated_at: new Date().toISOString(),
    }
  });
}

module.exports = {
  createUser, getUser, listUsers, authenticateUser, updateUserStatus,
  setPBXConfig, addOutboundWebhook, removeOutboundWebhook, setCRMIntegration,
};
