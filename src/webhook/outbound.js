'use strict';
/**
 * Outbound Webhook Dispatcher
 * Fires tenant-configured webhooks and CRM integrations
 * on events: call.started, call.ended, transcript, cdr, csat, billing
 */
const axios = require('axios');
const { createLogger } = require('../core/logger');
const db = require('../db/couch');
const log = createLogger('webhook-out');

async function fireOutboundWebhooks(tenantId, event, data) {
  try {
    const tenant = await db.getTenant(tenantId);
    if (!tenant) return;

    const payload = {
      event, tenant_id: tenantId,
      ts: new Date().toISOString(),
      data,
    };

    // Fire all configured webhooks that subscribe to this event
    const webhooks = (tenant.webhook_out || []).filter(w => w.enabled && w.events?.includes(event));
    await Promise.allSettled(webhooks.map(wh => fireOne(wh, payload)));

    // CRM integration
    if (tenant.crm_integration?.enabled) {
      await fireCRM(tenant.crm_integration, event, payload);
    }
  } catch (e) {
    log.error('fireOutboundWebhooks [%s/%s]: %s', tenantId, event, e.message);
  }
}

async function fireOne(webhook, payload) {
  try {
    await axios.post(webhook.url, payload, {
      headers: { 'Content-Type': 'application/json', ...webhook.headers },
      timeout: 8000,
    });
    log.debug('Webhook fired: %s → %s', payload.event, webhook.url);
  } catch (e) {
    log.warn('Webhook failed [%s]: %s', webhook.url, e.message);
  }
}

async function fireCRM(crm, event, payload) {
  if (!crm.url || !crm.api_key) return;

  // Map event to CRM action
  const crmPayload = mapToCRM(crm.type, event, payload);
  if (!crmPayload) return;

  try {
    const headers = { 'Content-Type': 'application/json' };

    switch (crm.type) {
      case 'salesforce':
        headers.Authorization = `Bearer ${crm.api_key}`;
        await axios.post(`${crm.url}/services/data/v58.0/sobjects/Task`, crmPayload, { headers, timeout: 8000 });
        break;
      case 'hubspot':
        await axios.post(`https://api.hubapi.com/crm/v3/objects/calls`, crmPayload,
          { headers: { ...headers, Authorization: `Bearer ${crm.api_key}` }, timeout: 8000 });
        break;
      case 'zoho':
        await axios.post(`https://www.zohoapis.com/crm/v3/Calls`, { data: [crmPayload] },
          { headers: { ...headers, Authorization: `Zoho-oauthtoken ${crm.api_key}` }, timeout: 8000 });
        break;
      case 'zendesk':
        await axios.post(`${crm.url}/api/v2/tickets`, crmPayload,
          { headers: { ...headers, Authorization: `Bearer ${crm.api_key}` }, timeout: 8000 });
        break;
      case 'custom':
        await axios.post(crm.url, payload,
          { headers: { ...headers, 'X-API-Key': crm.api_key }, timeout: 8000 });
        break;
    }
    log.debug('CRM fired: %s → %s', event, crm.type);
  } catch (e) {
    log.warn('CRM [%s] failed: %s', crm.type, e.message);
  }
}

function mapToCRM(crmType, event, payload) {
  const d = payload.data || {};
  switch (event) {
    case 'call.ended':
      if (crmType === 'hubspot') return {
        properties: {
          hs_call_duration: (d.duration_sec || 0) * 1000,
          hs_call_status:   'COMPLETED',
          hs_call_direction:'INBOUND',
          hs_call_caller_id: d.caller_num || '',
          hs_call_body:      d.transcript  || '',
        }
      };
      if (crmType === 'salesforce') return {
        Subject:     `Call from ${d.caller_num}`,
        Description: d.transcript || '',
        Status:      'Completed',
        ActivityDate: new Date().toISOString().slice(0,10),
      };
      if (crmType === 'zendesk') return {
        ticket: {
          subject: `Call from ${d.caller_num}`,
          comment: { body: `Duration: ${d.duration_sec}s\nTranscript: ${d.transcript||''}` },
          tags: ['voicebridge','call'],
        }
      };
      return payload;
    default:
      return null; // Don't send all events to CRM by default
  }
}

module.exports = { fireOutboundWebhooks };
