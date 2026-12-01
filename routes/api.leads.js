// routes/api.leads.js
//
/**
 * routes/api.leads.js — the Leads page (public/leads.html, the shell's
 * #tabLeads). Everyone who reached the firm in a rolling window, one row
 * each: services/leadsService.js has the model and its two sources.
 *
 * GET  /api/leads?days=N            (1..90, default 30)
 *   → { status: 'success', days, template, stages, workflows, rows, counts,
 *       truncated, setup }
 * POST /api/leads/reenter           body { execution_id }
 *   → { status: 'success', via: 'cta' | 'direct', execution_id }
 *   The "Not spam" button on a dropped row. 4xx carry { status: 'error',
 *   message, code } — code is the service's (already_reentered, not_dropped,
 *   link_disabled, ...), so the page can refresh instead of alarming on a
 *   race it lost to the emailed button.
 *
 * GET  /api/leads/channel-field     → { status, field: { key, label, options } | null }
 * POST /api/leads/channel           body { case_id, value }
 *   → { status, stamped, channel } — FILL-ONLY: a case that already holds a
 *   channel keeps it and answers stamped:false. The New Client and New Case
 *   dialogs call both (the channel select, shown only when a field is
 *   configured).
 *
 * Stage moves from the page go through the existing
 * POST /api/cases/:id/pipeline/advance — no second writer.
 *
 * Auto-mounted from routes/ (server.js readdir loop). jwtOrApiKey: all staff
 * (Fred, 2026-12-01: "all staff, full access").
 */

'use strict';

const express = require('express');
const router = express.Router();
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const svc = require('../services/leadsService');

const userId = (req) => (req.auth && req.auth.userId != null ? req.auth.userId : null);

function fail(res, tag, err) {
  const status = err.status || 500;
  if (status >= 500) console.error(`[api.leads] ${tag} error:`, err);
  // A thrown service error carries .status; anything else (a driver error and
  // its ER_ code included) is a bare 500.
  const body = { status: 'error', message: err.status ? err.message : 'Server error' };
  if (err.status && typeof err.code === 'string') body.code = err.code;
  res.status(status).json(body);
}

router.get('/api/leads', jwtOrApiKey, async (req, res) => {
  try {
    const payload = await svc.getLeads(req.db, { days: req.query.days });
    res.json({ status: 'success', ...payload });
  } catch (err) {
    fail(res, 'getLeads', err);
  }
});

router.post('/api/leads/reenter', jwtOrApiKey, async (req, res) => {
  try {
    const { execution_id: executionId } = req.body || {};
    const out = await svc.reenterLead(req.db, executionId, { userId: userId(req), ip: req.ip || null });
    res.json({ status: 'success', ...out });
  } catch (err) {
    fail(res, 'reenter', err);
  }
});

router.get('/api/leads/channel-field', jwtOrApiKey, async (req, res) => {
  try {
    res.json({ status: 'success', ...(await svc.getChannelField(req.db)) });
  } catch (err) {
    fail(res, 'channelField', err);
  }
});

router.post('/api/leads/channel', jwtOrApiKey, async (req, res) => {
  try {
    const { case_id: caseId, value } = req.body || {};
    const out = await svc.setChannel(req.db, caseId, value, { userId: userId(req) });
    res.json({ status: 'success', ...out });
  } catch (err) {
    fail(res, 'setChannel', err);
  }
});

module.exports = router;
