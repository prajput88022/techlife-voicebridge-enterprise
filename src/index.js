'use strict';
require('dotenv').config();
const path = require('path');
const { createLogger } = require('./core/logger');
const banner = require('./core/banner');
const { initCouchDB } = require('./db/couch');
const { startAPI } = require('./api/server');
const { startWebSocket } = require('./realtime/ws-bridge');
const { startWebhook } = require('./webhook/server');
const { startDashboard } = require('./realtime/dashboard');
const { initBilling } = require('./billing/engine');
const { scheduleReports } = require('./reports/scheduler');

const log = createLogger('main');

async function main() {
  banner();
  log.info('TechLife VoiceBridge Enterprise v2.0.0 starting…');

  try {
    log.info('[1/7] Connecting to CouchDB…');
    await initCouchDB();

    log.info('[2/7] Initialising billing engine…');
    await initBilling();

    log.info('[3/7] Starting REST API…');
    const apiPort = process.env.API_PORT || 4000;
    await startAPI(apiPort);
    log.info(`  REST API   → http://0.0.0.0:${apiPort}`);
    log.info(`  Swagger    → http://0.0.0.0:${apiPort}/api-docs`);

    log.info('[4/7] Starting WebSocket AI Bridge…');
    const wsPort = process.env.WS_PORT || 8765;
    await startWebSocket(wsPort);
    log.info(`  WS Bridge  → ws://0.0.0.0:${wsPort}`);

    log.info('[5/7] Starting Webhook Server…');
    const whPort = process.env.WEBHOOK_PORT || 5000;
    await startWebhook(whPort);
    log.info(`  Webhooks   → http://0.0.0.0:${whPort}`);

    log.info('[6/7] Starting Dashboard…');
    const dashPort = process.env.DASHBOARD_PORT || 3000;
    await startDashboard(dashPort);
    log.info(`  Dashboard  → http://0.0.0.0:${dashPort}`);

    log.info('[7/7] Scheduling reports…');
    scheduleReports();

    log.info('═'.repeat(55));
    log.info('  TechLife VoiceBridge Enterprise is LIVE');
    log.info('═'.repeat(55));
  } catch (err) {
    log.error('Startup failed: %s', err.message, err);
    process.exit(1);
  }
}

process.on('uncaughtException',  e => log.error('Uncaught: %s', e.message, e));
process.on('unhandledRejection', e => log.error('Rejection: %s', e));
main();
