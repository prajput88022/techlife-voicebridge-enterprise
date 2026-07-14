'use strict';
/**
 * Inbound Webhook Server
 * Receives events from: Asterisk ARI, FreeSWITCH ESL (TCP), Kamailio MI, Generic
 */
const express = require('express');
const net     = require('net');
const { v4: uuidv4 } = require('uuid');
const { createLogger } = require('../core/logger');
const db = require('../db/couch');
const { sessions } = require('../realtime/ws-bridge');

const log = createLogger('webhook-in');

// ── Asterisk ARI handlers ─────────────────────────────────────
const ariHandlers = {
  StasisStart: async (ev, tenantId) => {
    const ch = ev.channel;
    log.info('ARI StasisStart: tenant=%s channel=%s', tenantId, ch?.id);
    if (tenantId) await db.saveCall(tenantId, {
      call_id: ch.id, pbx: 'asterisk',
      caller_num: ch.caller?.number, exten: ch.dialplan?.exten,
    });
  },
  StasisEnd: async (ev, tenantId) => {
    if (tenantId) await db.endCall(tenantId, ev.channel?.id, {});
    log.info('ARI StasisEnd: %s', ev.channel?.id);
  },
  ChannelHangupRequest: async (ev, tenantId) => {
    if (tenantId) await db.endCall(tenantId, ev.channel?.id, {});
  },
};

// ── FreeSWITCH ESL TCP listener ───────────────────────────────
function startESLListener(eslPort) {
  const server = net.createServer(socket => {
    log.info('FreeSWITCH ESL connected from %s', socket.remoteAddress);
    let buf = '', tenantId = null;
    socket.on('data', chunk => {
      buf += chunk.toString();
      const blocks = buf.split('\n\n');
      buf = blocks.pop();
      blocks.forEach(raw => {
        if (!raw.trim()) return;
        try {
          const headers = {};
          raw.split('\n').forEach(l => {
            const idx = l.indexOf(': ');
            if (idx > 0) headers[l.slice(0,idx).trim()] = decodeURIComponent(l.slice(idx+2).trim());
          });
          // Extract tenant from variable
          tenantId = headers['variable_techlife_tenant'] || tenantId;

          const ev = headers['Event-Name'];
          const callId = headers['Unique-ID'] || headers['variable_uuid'];
          const caller = headers['Caller-Caller-ID-Number'] || headers['variable_caller_id_number'];
          const exten  = headers['Caller-Destination-Number'];
          const dur    = parseInt(headers['variable_duration'] || '0');
          const ctype  = headers['Content-Type'];

          if (ctype === 'auth/request') { socket.write('auth ClueCon\n\n'); return; }
          if (ctype === 'command/reply') {
            if ((headers['Reply-Text']||'').includes('+OK')) {
              socket.write('event plain CHANNEL_ANSWER CHANNEL_HANGUP CHANNEL_BRIDGE DTMF\n\n');
            }
            return;
          }

          if (ev === 'CHANNEL_ANSWER' && tenantId) {
            db.saveCall(tenantId, { call_id: callId, pbx:'freeswitch', caller_num: caller, exten });
          } else if (ev === 'CHANNEL_HANGUP' && tenantId) {
            db.endCall(tenantId, callId, { duration_sec: dur });
          }
        } catch {}
      });
    });
    socket.on('error', e => log.warn('ESL socket: %s', e.message));
    socket.on('close', () => log.info('FS ESL disconnected'));
  });
  server.listen(eslPort, '127.0.0.1', () => log.info('ESL listener on 127.0.0.1:%d', eslPort));
  server.on('error', e => log.error('ESL server: %s', e.message));
}

// ── Express webhook app ───────────────────────────────────────
async function startWebhook(port) {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // Resolve tenant from header or query
  function getTenant(req) {
    return req.headers['x-tenant-id'] || req.query.tenant || req.body?.tenant_id || null;
  }

  // ── Asterisk ARI ────────────────────────────────────────────
  app.post('/webhook/:tenantId/asterisk/ari', async (req, res) => {
    const ev = req.body;
    const tid = req.params.tenantId;
    const handler = ariHandlers[ev.type];
    if (handler) await handler(ev, tid).catch(e => log.error('ARI: %s', e.message));
    await db.save(db.tdb(tid,'webhooks'), { _id:`ari_${uuidv4()}`, type:'ari_event', event:ev.type, data:ev, ts:new Date().toISOString() }).catch(()=>{});
    res.json({ ok:true });
  });

  // ── FreeSWITCH XML-curl ─────────────────────────────────────
  app.post('/webhook/:tenantId/freeswitch/xmlcurl', async (req, res) => {
    const tid = req.params.tenantId;
    const exten = req.body.key_value || '9000';
    res.type('text/xml').send(`<?xml version="1.0" encoding="UTF-8"?>
<document type="freeswitch/xml">
  <section name="dialplan">
    <context name="default">
      <extension name="techlife_ai_${tid}">
        <condition field="destination_number" expression="^${exten}$">
          <action application="set" data="techlife_tenant=${tid}"/>
          <action application="answer"/>
          <action application="socket" data="127.0.0.1:8766 async full"/>
        </condition>
      </extension>
    </context>
  </section>
</document>`);
  });

  // ── Kamailio MI ─────────────────────────────────────────────
  app.post('/webhook/:tenantId/kamailio/mi', async (req, res) => {
    const tid = req.params.tenantId;
    log.debug('Kamailio MI [%s]: %j', tid, req.body);
    await db.save(db.tdb(tid,'webhooks'), { _id:`kam_${uuidv4()}`, type:'kamailio_event', data:req.body, ts:new Date().toISOString() }).catch(()=>{});
    res.json({ ok:true });
  });

  // ── Generic inbound webhook (any platform) ──────────────────
  app.post('/webhook/:tenantId/generic', async (req, res) => {
    const tid = req.params.tenantId;
    const { event, call_id, data = {}, source = 'external' } = req.body;
    log.info('Generic webhook [%s]: event=%s source=%s', tid, event, source);

    if (event === 'call.started') await db.saveCall(tid, { call_id: call_id||uuidv4(), pbx:source, ...data }).catch(()=>{});
    else if (event === 'call.ended') await db.endCall(tid, call_id, data).catch(()=>{});
    else if (event === 'transcript') await db.saveTranscript(tid, { call_id, ...data }).catch(()=>{});
    else if (event === 'cdr') await db.saveCDR(tid, { call_id, ...data }).catch(()=>{});
    else if (event === 'csat') await db.saveCSAT(tid, { call_id, ...data }).catch(()=>{});

    // Forward to live WS session if active
    if (call_id && sessions.has(call_id)) {
      const sess = sessions.get(call_id);
      if (sess.ws?.readyState === 1) sess.ws.send(JSON.stringify({ type:'webhook_event', event, data }));
    }

    await db.save(db.tdb(tid,'webhooks'), { _id:`wh_${uuidv4()}`, type:'generic_webhook', event, source, data, ts:new Date().toISOString() }).catch(()=>{});
    res.json({ ok:true, received:event });
  });

  // ── CSAT submission (from IVR or post-call survey) ──────────
  app.post('/webhook/:tenantId/csat', async (req, res) => {
    const tid = req.params.tenantId;
    await db.saveCSAT(tid, req.body);
    res.json({ ok:true });
  });

  // ── Webhook test ────────────────────────────────────────────
  app.get('/webhook/test', (req, res) => {
    res.json({ ok:true, endpoints: {
      asterisk_ari:   'POST /webhook/:tenantId/asterisk/ari',
      freeswitch_esl: `TCP 127.0.0.1:${process.env.ESL_PORT||8776}`,
      freeswitch_xml: 'POST /webhook/:tenantId/freeswitch/xmlcurl',
      kamailio_mi:    'POST /webhook/:tenantId/kamailio/mi',
      generic:        'POST /webhook/:tenantId/generic',
      csat:           'POST /webhook/:tenantId/csat',
    }});
  });

  await new Promise(r => app.listen(port, '0.0.0.0', r));
  startESLListener(parseInt(process.env.ESL_PORT||'8776'));
  log.info('Webhook server on http://0.0.0.0:%d', port);
  return app;
}

module.exports = { startWebhook };
