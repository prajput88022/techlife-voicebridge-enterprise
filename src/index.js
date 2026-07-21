'use strict';
require('dotenv').config();
const { createLogger } = require('./core/logger');
const { initCouchDB }  = require('./db/couch');
const { startAPI }     = require('./api/server');
const { startWS }      = require('./realtime/ws-bridge');
const { startWebhook } = require('./webhook/server');
const { startDash }    = require('./realtime/dashboard');
const { initBilling }  = require('./billing/engine');
const { scheduleReports } = require('./reports/scheduler');
const log = createLogger('main');

async function main() {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║  TechLife VoiceBridge Enterprise  v2.0.0         ║');
  console.log('║  Multi-Tenant AI Call Center Platform            ║');
  console.log('╚══════════════════════════════════════════════════╝\n');

  await initCouchDB();
  log.info('CouchDB ready');

  await initBilling();
  log.info('Billing engine ready');

  const apiPort  = process.env.API_PORT  || 4000;
  const wsPort   = process.env.WS_PORT   || 8765;
  const whPort   = process.env.WEBHOOK_PORT || 5000;
  const dashPort = process.env.DASHBOARD_PORT || 3000;

  await startAPI(apiPort);
  log.info('REST API   → http://0.0.0.0:%s  (Swagger: /api-docs)', apiPort);

  await startWS(wsPort);
  log.info('WS Bridge  → ws://0.0.0.0:%s', wsPort);

  await startWebhook(whPort);
  log.info('Webhooks   → http://0.0.0.0:%s', whPort);

  await startDash(dashPort);
  log.info('Dashboard  → http://0.0.0.0:%s', dashPort);

  scheduleReports();
  log.info('Scheduler  → CDR daily, CSAT weekly, Billing monthly');

  log.info('');
  log.info('═'.repeat(50));
  log.info('  TechLife VoiceBridge Enterprise is LIVE');
  log.info('═'.repeat(50));
}

process.on('uncaughtException',  e => require('./core/logger').createLogger('main').error('Uncaught: %s', e.message, e));
process.on('unhandledRejection', e => require('./core/logger').createLogger('main').error('Rejection: %s', e));
main().catch(e => { console.error('Fatal startup error:', e.message); process.exit(1); });
