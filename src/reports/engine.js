'use strict';
/**
 * Reports Engine
 * Generates: CDR, ACD, CSAT, Queue, Billing, ASR Usage, Agent Performance
 * Exports: JSON, CSV, PDF
 * Delivers: Email, Webhook, CRM API push
 */
const { createLogger } = require('../core/logger');
const db = require('../db/couch');
const { getMonthlyBilling } = require('../billing/engine');
const log = createLogger('reports');

// ── CDR Report (Call Detail Records) ─────────────────────────
async function getCDR(tenantId, from, to, filters = {}) {
  const all = await db.findDocs(db.tdb(tenantId, 'cdr'), {
    type: 'cdr', tenant_id: tenantId,
    ...(filters.agent_id ? { agent_id: filters.agent_id } : {}),
    ...(filters.queue    ? { queue:    filters.queue    } : {}),
  }, null, 10000);

  const inRange = all.filter(r => {
    const t = r.start_time || r.recorded_at || '';
    return (!from || t >= from) && (!to || t <= to + 'Z');
  });

  const summary = {
    total_calls:     inRange.length,
    answered:        inRange.filter(r => r.disposition === 'ANSWERED').length,
    missed:          inRange.filter(r => r.disposition === 'NO ANSWER').length,
    abandoned:       inRange.filter(r => r.disposition === 'ABANDONED').length,
    avg_duration_sec:0,
    avg_wait_sec:    0,
    total_duration_sec:0,
    by_agent: {},
    by_queue: {},
    by_hour:  {},
    by_lang:  {},
  };

  let durSum = 0, waitSum = 0, durCnt = 0, waitCnt = 0;

  for (const r of inRange) {
    if (r.duration_sec)  { durSum  += r.duration_sec;  durCnt++;  }
    if (r.wait_sec)      { waitSum += r.wait_sec;       waitCnt++; }

    // By agent
    if (r.agent_id) {
      summary.by_agent[r.agent_id] = summary.by_agent[r.agent_id] || { calls:0, duration:0, missed:0 };
      summary.by_agent[r.agent_id].calls++;
      summary.by_agent[r.agent_id].duration += r.duration_sec || 0;
      if (r.disposition !== 'ANSWERED') summary.by_agent[r.agent_id].missed++;
    }

    // By queue
    if (r.queue) {
      summary.by_queue[r.queue] = summary.by_queue[r.queue] || { calls:0, avg_wait:0, total_wait:0 };
      summary.by_queue[r.queue].calls++;
      summary.by_queue[r.queue].total_wait += r.wait_sec || 0;
    }

    // By hour
    const hour = (r.start_time || '').slice(11, 13) || '00';
    summary.by_hour[hour] = (summary.by_hour[hour] || 0) + 1;

    // By language
    if (r.caller_lang) {
      summary.by_lang[r.caller_lang] = (summary.by_lang[r.caller_lang] || 0) + 1;
    }
  }

  summary.total_duration_sec   = durSum;
  summary.avg_duration_sec     = durCnt  ? Math.round(durSum  / durCnt)  : 0;
  summary.avg_wait_sec         = waitCnt ? Math.round(waitSum / waitCnt) : 0;
  summary.answer_rate_pct      = inRange.length ? Math.round(summary.answered / inRange.length * 100) : 0;
  summary.abandon_rate_pct     = inRange.length ? Math.round(summary.abandoned / inRange.length * 100) : 0;

  for (const q of Object.values(summary.by_queue)) {
    q.avg_wait = q.calls ? Math.round(q.total_wait / q.calls) : 0;
  }

  return { summary, records: inRange };
}

// ── ACD Report (Average Call Duration / Call Center Stats) ────
async function getACDReport(tenantId, from, to) {
  const { summary, records } = await getCDR(tenantId, from, to);

  // SLA: calls answered < 20 sec
  const sla_threshold = 20;
  const sla_met = records.filter(r => r.disposition === 'ANSWERED' && (r.wait_sec || 0) <= sla_threshold).length;

  return {
    period: { from, to },
    total_calls:         summary.total_calls,
    answered:            summary.answered,
    missed:              summary.missed,
    abandoned:           summary.abandoned,
    answer_rate_pct:     summary.answer_rate_pct,
    abandon_rate_pct:    summary.abandon_rate_pct,
    avg_handle_time_sec: summary.avg_duration_sec,
    avg_wait_time_sec:   summary.avg_wait_sec,
    sla_pct:             summary.answered ? Math.round(sla_met / summary.answered * 100) : 0,
    total_talk_time_sec: summary.total_duration_sec,
    by_hour:             summary.by_hour,
    by_agent:            summary.by_agent,
    by_queue:            summary.by_queue,
    by_lang:             summary.by_lang,
  };
}

// ── CSAT Report ───────────────────────────────────────────────
async function getCSATReport(tenantId, from, to) {
  const all = await db.findDocs(db.tdb(tenantId, 'csat'), { type: 'csat', tenant_id: tenantId }, null, 10000);
  const inRange = all.filter(r => {
    const t = r.ts || '';
    return (!from || t >= from) && (!to || t <= to + 'Z');
  });

  const total = inRange.length;
  const sumRating = inRange.reduce((s, r) => s + (r.rating || 0), 0);
  const by_rating = { 1:0, 2:0, 3:0, 4:0, 5:0 };
  const by_agent = {};
  const promoters = inRange.filter(r => r.rating >= 4).length;
  const detractors = inRange.filter(r => r.rating <= 2).length;

  for (const r of inRange) {
    by_rating[Math.round(r.rating)] = (by_rating[Math.round(r.rating)] || 0) + 1;
    if (r.agent_id) {
      by_agent[r.agent_id] = by_agent[r.agent_id] || { count:0, sum:0 };
      by_agent[r.agent_id].count++;
      by_agent[r.agent_id].sum += r.rating || 0;
    }
  }
  for (const a of Object.values(by_agent)) {
    a.avg = a.count ? +(a.sum / a.count).toFixed(2) : 0;
  }

  return {
    period: { from, to },
    total_responses: total,
    avg_rating:      total ? +(sumRating / total).toFixed(2) : 0,
    nps:             total ? Math.round((promoters - detractors) / total * 100) : 0,
    promoters, detractors,
    passives:        total - promoters - detractors,
    by_rating, by_agent,
  };
}

// ── Queue Report ──────────────────────────────────────────────
async function getQueueReport(tenantId, from, to) {
  const { summary } = await getCDR(tenantId, from, to);
  const queues = [];
  for (const [name, data] of Object.entries(summary.by_queue)) {
    queues.push({ queue: name, ...data });
  }
  return {
    period: { from, to },
    total_queues: queues.length,
    queues,
    overall_avg_wait: summary.avg_wait_sec,
  };
}

// ── Billing Report ────────────────────────────────────────────
async function getBillingReport(tenantId, month) {
  return getMonthlyBilling(tenantId, month);
}

// ── Agent Performance Report ──────────────────────────────────
async function getAgentReport(tenantId, from, to) {
  const { summary } = await getCDR(tenantId, from, to);
  const csat = await getCSATReport(tenantId, from, to);

  const agents = [];
  for (const [agentId, data] of Object.entries(summary.by_agent)) {
    const csatData = csat.by_agent[agentId];
    agents.push({
      agent_id:        agentId,
      total_calls:     data.calls,
      total_duration:  data.duration,
      avg_duration:    data.calls ? Math.round(data.duration / data.calls) : 0,
      missed_calls:    data.missed,
      answer_rate_pct: data.calls ? Math.round((data.calls - data.missed) / data.calls * 100) : 0,
      csat_avg:        csatData?.avg || null,
      csat_responses:  csatData?.count || 0,
    });
  }
  agents.sort((a,b) => b.total_calls - a.total_calls);
  return { period: { from, to }, agents };
}

// ── Full dashboard summary ────────────────────────────────────
async function getDashboardSummary(tenantId) {
  const today = new Date().toISOString().slice(0,10);
  const month = new Date().toISOString().slice(0,7);

  const [cdr, csat, billing] = await Promise.all([
    getCDR(tenantId, today, today).catch(() => ({ summary: {} })),
    getCSATReport(tenantId, month+'-01', today).catch(() => ({})),
    getMonthlyBilling(tenantId, month).catch(() => ({})),
  ]);

  // Active calls
  let activeCalls = 0;
  try {
    const rows = await db.viewQuery(db.tdb(tenantId,'calls'), 'idx', 'active', { key: tenantId });
    activeCalls = rows.length;
  } catch {}

  return {
    tenant_id:        tenantId,
    ts:               new Date().toISOString(),
    active_calls:     activeCalls,
    today: {
      total_calls:    cdr.summary.total_calls    || 0,
      answered:       cdr.summary.answered       || 0,
      missed:         cdr.summary.missed         || 0,
      avg_duration:   cdr.summary.avg_duration_sec || 0,
      avg_wait:       cdr.summary.avg_wait_sec   || 0,
      answer_rate:    cdr.summary.answer_rate_pct|| 0,
    },
    month: {
      csat_avg:       csat.avg_rating            || 0,
      nps:            csat.nps                   || 0,
      billing_cost:   billing.total_cost         || 0,
      billing_queries:billing.total_queries      || 0,
    },
    by_lang:   cdr.summary.by_lang    || {},
    by_hour:   cdr.summary.by_hour    || {},
  };
}

// ── Export helpers ────────────────────────────────────────────
function toCSV(records, fields) {
  if (!records.length) return '';
  const cols = fields || Object.keys(records[0]);
  const header = cols.join(',');
  const rows = records.map(r => cols.map(c => {
    const v = r[c];
    if (v === null || v === undefined) return '';
    if (typeof v === 'string' && v.includes(',')) return `"${v}"`;
    return v;
  }).join(','));
  return [header, ...rows].join('\n');
}

// ── Scheduled delivery ────────────────────────────────────────
async function deliverReport(tenantId, reportData, delivery) {
  const { type, url, headers = {}, email } = delivery;

  if (type === 'webhook' && url) {
    try {
      const axios = require('axios');
      await axios.post(url, reportData, { headers, timeout: 10000 });
      log.info('Report delivered via webhook to %s', url);
    } catch (e) { log.error('Webhook delivery: %s', e.message); }
  }

  if (type === 'email' && email) {
    try {
      const nodemailer = require('nodemailer');
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST, port: process.env.SMTP_PORT || 587,
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      });
      await transporter.sendMail({
        from:    process.env.SMTP_FROM || 'noreply@techlife.ai',
        to:      email,
        subject: `TechLife VoiceBridge Report — ${reportData.period?.from || new Date().toISOString().slice(0,10)}`,
        text:    JSON.stringify(reportData, null, 2),
      });
      log.info('Report emailed to %s', email);
    } catch (e) { log.error('Email delivery: %s', e.message); }
  }
}

module.exports = {
  getCDR, getACDReport, getCSATReport, getQueueReport,
  getBillingReport, getAgentReport, getDashboardSummary,
  toCSV, deliverReport,
};
