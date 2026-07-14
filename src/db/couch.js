'use strict';
/**
 * CouchDB Database Layer — Multi-Tenant
 * Global DBs: tenants, superadmins, audit
 * Per-Tenant DBs: calls, transcripts, billing, reports, agents, orders, webhooks, config
 */
const nano = require('nano');
const { v4: uuidv4 } = require('uuid');
const { createLogger } = require('../core/logger');
const log = createLogger('couchdb');

const COUCH_URL = process.env.COUCH_URL || 'http://admin:password@127.0.0.1:5984';
let client;

// Global databases
const GLOBAL_DBS = ['vb_tenants','vb_superadmins','vb_audit','vb_global_billing'];
// Per-tenant DB prefix
const TENANT_DBS = ['calls','transcripts','billing','reports','agents',
                    'orders','webhooks','config','queues','cdr','csat'];

const G = {}; // global db handles
const T = {}; // tenant db handles: T[tenantId][dbName]

// ── Design docs ───────────────────────────────────────────────
const DESIGNS = {
  calls: {
    _id: '_design/idx',
    views: {
      by_tenant:   { map: "function(d){if(d.tenant_id)emit(d.tenant_id,d);}" },
      by_status:   { map: "function(d){if(d.status)emit([d.tenant_id,d.status],d);}" },
      by_date:     { map: "function(d){if(d.started)emit([d.tenant_id,d.started],d);}" },
      by_agent:    { map: "function(d){if(d.agent_id)emit([d.tenant_id,d.agent_id],1);" +
                          "}", reduce: "_count" },
      by_lang:     { map: "function(d){if(d.caller_lang)emit([d.tenant_id,d.caller_lang],1);" +
                          "}", reduce: "_count" },
      aht:         { map: "function(d){if(d.duration_sec)emit(d.tenant_id,d.duration_sec);" +
                          "}", reduce: "_avg" },
      active:      { map: "function(d){if(d.status==='active')emit(d.tenant_id,d);}" },
    }
  },
  billing: {
    _id: '_design/idx',
    views: {
      by_tenant:   { map: "function(d){if(d.tenant_id)emit(d.tenant_id,d);}" },
      by_month:    { map: "function(d){if(d.month)emit([d.tenant_id,d.month],d);}" },
      cost_sum:    { map: "function(d){if(d.total_cost)emit(d.tenant_id,d.total_cost);}" +
                          "}", reduce: "_sum" },
    }
  },
  cdr: {
    _id: '_design/idx',
    views: {
      by_date:     { map: "function(d){emit([d.tenant_id,d.start_time],d);}" },
      by_agent:    { map: "function(d){if(d.agent_id)emit([d.tenant_id,d.agent_id],d);}" },
      by_queue:    { map: "function(d){if(d.queue)emit([d.tenant_id,d.queue],d);}" },
      answered:    { map: "function(d){if(d.disposition==='ANSWERED')emit(d.tenant_id,1);" +
                          "}", reduce: "_count" },
      missed:      { map: "function(d){if(d.disposition==='NO ANSWER')emit(d.tenant_id,1);" +
                          "}", reduce: "_count" },
    }
  },
  csat: {
    _id: '_design/idx',
    views: {
      by_tenant:   { map: "function(d){if(d.rating)emit(d.tenant_id,d.rating);}" +
                          "}", reduce: "_avg" },
      by_agent:    { map: "function(d){if(d.agent_id&&d.rating)emit([d.tenant_id,d.agent_id],d.rating);" +
                          "}", reduce: "_avg" },
    }
  },
};

// ── Init ──────────────────────────────────────────────────────
async function initCouchDB() {
  client = nano(COUCH_URL);
  await client.info().catch(() => {
    throw new Error(`CouchDB unreachable at ${COUCH_URL}`);
  });

  for (const name of GLOBAL_DBS) {
    try { await client.db.create(name); } catch (e) { if (e.statusCode !== 412) log.warn('DB %s: %s', name, e.message); }
    G[name] = client.use(name);
  }

  // Load existing tenants and open their DBs
  const tenants = await listAllDocs('vb_tenants');
  for (const t of tenants) {
    if (t.type === 'tenant') await openTenantDBs(t._id);
  }

  log.info('CouchDB ready — %d global, %d tenants loaded', GLOBAL_DBS.length, Object.keys(T).length);
}

async function openTenantDBs(tenantId) {
  T[tenantId] = {};
  for (const name of TENANT_DBS) {
    const dbName = `vb_${tenantId}_${name}`;
    try { await client.db.create(dbName); } catch (e) { if (e.statusCode !== 412) log.warn('Tenant DB %s: %s', dbName, e.message); }
    T[tenantId][name] = client.use(dbName);
    // Push design docs
    if (DESIGNS[name]) {
      try {
        const ex = await T[tenantId][name].get(DESIGNS[name]._id).catch(() => null);
        if (ex) await T[tenantId][name].insert({ ...DESIGNS[name], _rev: ex._rev });
        else    await T[tenantId][name].insert(DESIGNS[name]);
      } catch {}
    }
  }
}

function tdb(tenantId, dbName) {
  if (!T[tenantId]) throw new Error(`Tenant not found: ${tenantId}`);
  if (!T[tenantId][dbName]) throw new Error(`DB not found: ${tenantId}/${dbName}`);
  return T[tenantId][dbName];
}

// ── Generic ops ───────────────────────────────────────────────
async function save(db, doc) {
  try { const r = await db.insert(doc); return { id: r.id, rev: r.rev }; }
  catch (e) { log.error('save: %s', e.message); return null; }
}

async function get(db, id) {
  try { return await db.get(id); }
  catch { return null; }
}

async function update(db, id, updates) {
  try {
    const doc = await db.get(id);
    const merged = { ...doc, ...updates, updated_at: new Date().toISOString() };
    return await db.insert(merged);
  } catch (e) { log.error('update: %s', e.message); return null; }
}

async function listAllDocs(dbNameOrHandle, params = {}) {
  try {
    const db = typeof dbNameOrHandle === 'string' ? G[dbNameOrHandle] : dbNameOrHandle;
    const r = await db.list({ include_docs: true, ...params });
    return r.rows.map(x => x.doc).filter(Boolean);
  } catch { return []; }
}

async function viewQuery(db, design, view, params = {}) {
  try {
    const r = await db.view(design, view, params);
    return r.rows;
  } catch { return []; }
}

async function findDocs(db, selector, fields = null, limit = 100) {
  try {
    const q = { selector, limit };
    if (fields) q.fields = fields;
    const r = await db.find(q);
    return r.docs;
  } catch { return []; }
}

// ── Tenant ops ────────────────────────────────────────────────
async function createTenant(data) {
  const id = data.id || uuidv4().replace(/-/g,'').slice(0,16);
  const doc = {
    _id: id, type: 'tenant',
    name: data.name, slug: data.slug || id,
    email: data.email, phone: data.phone,
    plan: data.plan || 'starter',
    status: 'active',
    created_at: new Date().toISOString(),
    settings: {
      timezone: data.timezone || 'UTC',
      currency: data.currency || 'USD',
      languages: data.languages || ['en'],
      default_asr: data.default_asr || 'whisper',
      default_tts: data.default_tts || 'azure',
      default_llm: data.default_llm || 'claude',
      default_translation: data.default_translation || 'deepl',
    },
    pbx: { type: null, host: null, port: null, credentials: {} },
    webhook_out: [],
    crm_integration: null,
  };
  await save(G['vb_tenants'], doc);
  await openTenantDBs(id);
  // Seed default pricing config
  await save(T[id]['config'], {
    _id: 'pricing', type: 'pricing',
    tenant_id: id,
    updated_at: new Date().toISOString(),
    vendors: {
      asr: {
        whisper:   { per_minute: 0.000, per_word: 0.000, currency: 'USD', label: 'Whisper (Local)' },
        deepgram:  { per_minute: 0.0043,per_word: 0.000, currency: 'USD', label: 'Deepgram Nova' },
        azure:     { per_minute: 0.0100,per_word: 0.000, currency: 'USD', label: 'Azure Speech' },
        google:    { per_minute: 0.0060,per_word: 0.000, currency: 'USD', label: 'Google STT' },
        ibm:       { per_minute: 0.0100,per_word: 0.000, currency: 'USD', label: 'IBM Watson STT' },
        openai:    { per_minute: 0.0060,per_word: 0.000, currency: 'USD', label: 'OpenAI Whisper API' },
      },
      tts: {
        azure:      { per_char: 0.000016, currency: 'USD', label: 'Azure Neural TTS' },
        elevenlabs: { per_char: 0.000180, currency: 'USD', label: 'ElevenLabs' },
        google:     { per_char: 0.000016, currency: 'USD', label: 'Google WaveNet' },
        ibm:        { per_char: 0.000020, currency: 'USD', label: 'IBM Watson TTS' },
        openai:     { per_char: 0.000030, currency: 'USD', label: 'OpenAI TTS' },
        espeak:     { per_char: 0.000000, currency: 'USD', label: 'eSpeak (Free)' },
      },
      llm: {
        claude_sonnet: { per_1k_in: 0.003, per_1k_out: 0.015, currency: 'USD', label: 'Claude Sonnet 4' },
        claude_haiku:  { per_1k_in: 0.00025,per_1k_out:0.00125,currency:'USD',label:'Claude Haiku' },
        gpt4o:         { per_1k_in: 0.005, per_1k_out: 0.015, currency: 'USD', label: 'GPT-4o' },
        gpt4o_mini:    { per_1k_in: 0.00015,per_1k_out:0.0006, currency:'USD',label:'GPT-4o Mini' },
        deepseek:      { per_1k_in: 0.00014,per_1k_out:0.00028,currency:'USD',label:'DeepSeek Chat' },
        ibm_wx:        { per_1k_in: 0.002,  per_1k_out: 0.008, currency: 'USD', label: 'IBM Watsonx' },
      },
      translation: {
        deepl:          { per_char: 0.0000050, currency: 'USD', label: 'DeepL' },
        azure:          { per_char: 0.0000100, currency: 'USD', label: 'Azure Translator' },
        google:         { per_char: 0.0000200, currency: 'USD', label: 'Google Translate' },
        libretranslate: { per_char: 0.0000000, currency: 'USD', label: 'LibreTranslate (Free)' },
        openai:         { per_char: 0.0000150, currency: 'USD', label: 'OpenAI GPT Translation' },
      },
    },
    markup_percent: 20, // tenant's markup over base cost
  });
  log.info('Tenant created: %s (%s)', data.name, id);
  return id;
}

async function getTenant(id) { return get(G['vb_tenants'], id); }
async function updateTenant(id, updates) { return update(G['vb_tenants'], id, updates); }
async function listTenants() {
  const docs = await listAllDocs('vb_tenants');
  return docs.filter(d => d && d.type === 'tenant');
}

// ── Tenant-scoped operations ──────────────────────────────────
async function saveCall(tenantId, callData) {
  return save(tdb(tenantId,'calls'), {
    _id: callData.call_id || uuidv4(),
    type: 'call', tenant_id: tenantId, status: 'active',
    started: new Date().toISOString(),
    ...callData,
  });
}

async function endCall(tenantId, callId, extra = {}) {
  return update(tdb(tenantId,'calls'), callId, {
    status: 'ended', ended: new Date().toISOString(), ...extra,
  });
}

async function saveTranscript(tenantId, data) {
  return save(tdb(tenantId,'transcripts'), {
    _id: `tx_${uuidv4()}`, type: 'transcript',
    tenant_id: tenantId, ts: new Date().toISOString(), ...data,
  });
}

async function saveCDR(tenantId, cdr) {
  return save(tdb(tenantId,'cdr'), {
    _id: `cdr_${uuidv4()}`, type: 'cdr',
    tenant_id: tenantId, ...cdr,
    recorded_at: new Date().toISOString(),
  });
}

async function saveCSAT(tenantId, csat) {
  return save(tdb(tenantId,'csat'), {
    _id: `csat_${uuidv4()}`, type: 'csat',
    tenant_id: tenantId, ts: new Date().toISOString(), ...csat,
  });
}

async function saveBillingRecord(tenantId, rec) {
  return save(tdb(tenantId,'billing'), {
    _id: `bill_${uuidv4()}`, type: 'billing_record',
    tenant_id: tenantId, ts: new Date().toISOString(), ...rec,
  });
}

async function getPricingConfig(tenantId) {
  return get(tdb(tenantId,'config'), 'pricing');
}

async function updatePricingConfig(tenantId, updates) {
  return update(tdb(tenantId,'config'), 'pricing', updates);
}

async function getPBXConfig(tenantId) {
  return get(tdb(tenantId,'config'), 'pbx_config');
}

async function savePBXConfig(tenantId, cfg) {
  const existing = await get(tdb(tenantId,'config'), 'pbx_config');
  const doc = { _id: 'pbx_config', type: 'pbx_config', tenant_id: tenantId, ...cfg };
  if (existing) doc._rev = existing._rev;
  return save(tdb(tenantId,'config'), doc);
}

async function audit(action, actor, tenantId, data) {
  return save(G['vb_audit'], {
    _id: `audit_${uuidv4()}`, type: 'audit',
    action, actor, tenant_id: tenantId,
    ts: new Date().toISOString(), data,
  });
}

module.exports = {
  initCouchDB, openTenantDBs,
  save, get, update, listAllDocs, viewQuery, findDocs,
  createTenant, getTenant, updateTenant, listTenants,
  saveCall, endCall, saveTranscript, saveCDR, saveCSAT,
  saveBillingRecord, getPricingConfig, updatePricingConfig,
  getPBXConfig, savePBXConfig, audit,
  G, T, tdb,
};
