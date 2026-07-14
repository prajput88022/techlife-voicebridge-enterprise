'use strict';
const cron = require('node-cron');
const { createLogger } = require('../core/logger');
const db = require('../db/couch');
const { getCDR, getACDReport, getCSATReport, getBillingReport, deliverReport } = require('./engine');
const log = createLogger('scheduler');

function scheduleReports() {
  // Daily CDR report — 8 AM every day
  cron.schedule('0 8 * * *', async () => {
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0,10);
    log.info('Running daily CDR reports for all tenants…');
    const tenants = await db.listTenants();
    for (const t of tenants) {
      try {
        const cdr = await getCDR(t._id, yesterday, yesterday);
        const acd = await getACDReport(t._id, yesterday, yesterday);
        // Deliver to all configured webhooks
        const cfgDoc = await db.get(db.tdb(t._id, 'config'), 'report_schedule');
        if (cfgDoc?.deliveries) {
          for (const d of cfgDoc.deliveries) {
            await deliverReport(t._id, { type:'daily_cdr', date: yesterday, cdr: cdr.summary, acd }, d);
          }
        }
      } catch (e) { log.error('Daily CDR [%s]: %s', t._id, e.message); }
    }
  });

  // Monthly billing report — 1st of month at 9 AM
  cron.schedule('0 9 1 * *', async () => {
    const lastMonth = new Date();
    lastMonth.setMonth(lastMonth.getMonth() - 1);
    const month = lastMonth.toISOString().slice(0,7);
    log.info('Running monthly billing reports…');
    const tenants = await db.listTenants();
    for (const t of tenants) {
      try {
        const billing = await getBillingReport(t._id, month);
        const cfgDoc = await db.get(db.tdb(t._id,'config'), 'report_schedule');
        if (cfgDoc?.deliveries) {
          for (const d of cfgDoc.deliveries) {
            await deliverReport(t._id, { type:'monthly_billing', month, billing }, d);
          }
        }
      } catch (e) { log.error('Monthly billing [%s]: %s', t._id, e.message); }
    }
  });

  // CSAT weekly — every Monday at 8 AM
  cron.schedule('0 8 * * 1', async () => {
    const now   = new Date();
    const from  = new Date(now.getTime() - 7*86400000).toISOString().slice(0,10);
    const to    = now.toISOString().slice(0,10);
    log.info('Running weekly CSAT reports…');
    const tenants = await db.listTenants();
    for (const t of tenants) {
      try {
        const csat = await getCSATReport(t._id, from, to);
        const cfgDoc = await db.get(db.tdb(t._id,'config'), 'report_schedule');
        if (cfgDoc?.deliveries) {
          for (const d of cfgDoc.deliveries) {
            await deliverReport(t._id, { type:'weekly_csat', period:{from,to}, csat }, d);
          }
        }
      } catch (e) { log.error('Weekly CSAT [%s]: %s', t._id, e.message); }
    }
  });

  log.info('Report scheduler active (daily CDR, monthly billing, weekly CSAT)');
}

module.exports = { scheduleReports };
