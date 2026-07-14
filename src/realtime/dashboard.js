'use strict';
const express = require('express');
const http    = require('http');
const { Server } = require('socket.io');
const WebSocket  = require('ws');
const path    = require('path');
const { createLogger } = require('../core/logger');
const db      = require('../db/couch');
const { sessions } = require('./ws-bridge');
const reports = require('../reports/engine');

const log = createLogger('dashboard');

async function startDashboard(port) {
  const app    = express();
  const server = http.createServer(app);
  const io     = new Server(server, { cors: { origin: '*' } });

  app.use(express.json());
  app.use(express.static(path.join(__dirname, '../../public')));

  // ── REST shortcuts ─────────────────────────────────────────
  app.get('/dash/stats/:tenantId', async (req, res) => {
    const s = await reports.getDashboardSummary(req.params.tenantId).catch(() => ({}));
    res.json(s);
  });

  // ── Socket.IO ──────────────────────────────────────────────
  io.on('connection', socket => {
    log.debug('Dashboard client connected: %s', socket.id);

    socket.on('join_tenant', async (tenantId) => {
      socket.join(`tenant_${tenantId}`);
      // Send current active sessions for this tenant
      const active = [...sessions.entries()]
        .filter(([,s]) => s.tenantId === tenantId)
        .map(([id,s]) => ({ call_id:id, pbx:s.pbxType, duration: Math.round((Date.now()-s.started)/1000) }));
      socket.emit('active_sessions', active);
      const summary = await reports.getDashboardSummary(tenantId).catch(()=>({}));
      socket.emit('dashboard_summary', summary);
    });

    socket.on('agent_reply', data => {
      const sess = sessions.get(data.call_id);
      if (sess?.ws?.readyState === 1) {
        sess.ws.send(JSON.stringify({ type:'agent_reply', ...data }));
      }
      io.to(`tenant_${data.tenant_id}`).emit('agent_replied', data);
    });

    socket.on('disconnect', () => log.debug('Dashboard disconnected: %s', socket.id));
  });

  // ── Forward WS bridge events to dashboard ─────────────────
  // Connect to own AI bridge and fan out to dashboard clients
  let bridgeWS = null;
  function connectBridge() {
    try {
      bridgeWS = new WebSocket(`ws://127.0.0.1:${process.env.WS_PORT||8765}?tenant=system`);
      bridgeWS.on('open', () => io.emit('bridge_status', { connected: true }));
      bridgeWS.on('message', data => {
        if (Buffer.isBuffer(data)) return;
        try {
          const msg = JSON.parse(data.toString());
          if (msg.tenant_id) {
            io.to(`tenant_${msg.tenant_id}`).emit(
              msg.type === 'connected' ? 'call_new' : 'call_update', msg
            );
          }
        } catch {}
      });
      bridgeWS.on('close', () => { io.emit('bridge_status',{connected:false}); setTimeout(connectBridge,5000); });
      bridgeWS.on('error', () => setTimeout(connectBridge,5000));
    } catch { setTimeout(connectBridge, 5000); }
  }

  await new Promise(r => server.listen(port, '0.0.0.0', r));
  setTimeout(connectBridge, 2000);
  log.info('Dashboard on http://0.0.0.0:%d', port);
  return server;
}

module.exports = { startDashboard };
