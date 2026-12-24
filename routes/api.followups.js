// routes/api.followups.js
//
/**
 * routes/api.followups.js — the Follow-ups page (public/followups.html, the
 * shell's #tabFollowups; ref/FOLLOWUPS_DESIGN.md §6, §8, §13 "As built — F4").
 *
 * GET  /api/followups?owner=&category=&state=&dropped=&days=
 *      → { status: 'success', rows, groups, counts, firm_tz, review_user_id }
 *        (services/followupListService.js; review_user_id = the default reviewer
 *        of Flag / Report a problem, or null — services/followupFlagService.js)
 * GET  /api/followups/:id
 *      → { status: 'success', item, events, snippets }  (services/followupActionService.js getDetail)
 * POST /api/followups/:id/done        { expect_last_inbound_at? }
 * POST /api/followups/:id/snooze      { until: 'YYYY-MM-DD', expect_last_inbound_at? }
 * POST /api/followups/:id/not-needed  { expect_last_inbound_at? }
 * POST /api/followups/:id/reassign    { owner_user_id: <users.user> | null }
 * POST /api/followups/:id/task        { to?, title?, due?, expect_last_inbound_at? }
 * POST /api/followups/:id/restore     {}
 *      → { status: 'success', changed, item, changes, message?, merged_into?, task_id? }
 * POST /api/followups/:id/flag        { note, to? }   (F4b, services/followupFlagService.js)
 *      → { status: 'success', changed: true, item, changes: { flagged }, task_id }
 *      A task for the reviewer (`to`, else the default); the item itself is not
 *      changed, so any item can be flagged, closed and dropped ones included.
 * POST /api/followups/report          { note, to? }   a problem with no item
 *      → { status: 'success', task_id }
 *      Both: 400 bad_input (no note, a note over 700 characters, a bad `to`),
 *      400 no_reviewer (no `to` and no reviewer set), 403 no_user, 404 (flag only).
 *      `changes` is the item's field diff — the sync bus carries it to every open
 *      Follow-ups frame (public/js/yc-sync.js MATCHERS, address followup:<id>).
 *      A second click / a lost race answers 200 changed:false with a message.
 *      Errors: { status: 'error', message, code } — 400 bad_input, 404 not_found,
 *      409 changed (a new inbound since the page loaded), 409 busy (the span lost
 *      a lock twice — try again), 403 no_user (a machine key, or no user id a
 *      users column can hold).
 *
 * Gates (lib/capabilities.js): GETs followups.view, POSTs followups.manage;
 * staff JWTs by role, API keys by scope (a NULL-scopes key passes, a scoped key
 * needs the capability). Every action needs a user to record: an API key can
 * read, never act (no_user).
 *
 * Auto-mounted from routes/ (server.js readdir loop).
 */

'use strict';

const express = require('express');
const router = express.Router();
const requireAuth = require('../lib/auth.requireAuth');
const listSvc = require('../services/followupListService');
const actSvc = require('../services/followupActionService');
const flagSvc = require('../services/followupFlagService');
const { firmTz } = require('../lib/firmTime');

const view = requireAuth({ audience: 'staff', can: 'followups.view', allowApiKey: true });
const manage = requireAuth({ audience: 'staff', can: 'followups.manage', allowApiKey: true });

const userId = (req) => (req.auth && req.auth.type === 'jwt' && req.auth.userId != null ? req.auth.userId : null);

function fail(res, tag, err) {
  const status = err && Number.isInteger(err.status) ? err.status : 500;
  if (status >= 500) console.error(`[api.followups] ${tag} error:`, err);
  const body = { status: 'error', message: status < 500 ? err.message : 'Server error' };
  if (status < 500 && typeof err.code === 'string') body.code = err.code;
  res.status(status).json(body);
}

router.get('/api/followups', view, async (req, res) => {
  try {
    const q = req.query || {};
    const out = await listSvc.listFollowups(req.db, {
      userId: userId(req), owner: q.owner, category: q.category, state: q.state, dropped: q.dropped, days: q.days,
      includeUnowned: q.includeUnowned,
    });
    res.json({ status: 'success', ...out, firm_tz: firmTz(), review_user_id: await flagSvc.reviewer(req.db) });
  } catch (err) {
    fail(res, 'list', err);
  }
});

router.get('/api/followups/:id(\\d+)', view, async (req, res) => {
  try {
    const out = await actSvc.getDetail(req.db, req.params.id);
    if (!out) return res.status(404).json({ status: 'error', message: 'Follow-up not found', code: 'not_found' });
    res.json({ status: 'success', ...out });
  } catch (err) {
    fail(res, 'detail', err);
  }
});

// URL segment → service action.
const ROUTE_ACTIONS = Object.freeze({
  done: 'done', snooze: 'snooze', 'not-needed': 'not_needed', reassign: 'reassign', task: 'task', restore: 'restore',
});

for (const [seg, action] of Object.entries(ROUTE_ACTIONS)) {
  router.post(`/api/followups/:id(\\d+)/${seg}`, manage, async (req, res) => {
    try {
      const out = await actSvc.act(req.db, req.params.id, action, req.body || {}, { userId: userId(req) });
      res.json({ status: 'success', ...out });
    } catch (err) {
      fail(res, action, err);
    }
  });
}

// F4b: Flag (one item, any state) and Report a problem (no item) — a task for a reviewer.
router.post('/api/followups/:id(\\d+)/flag', manage, async (req, res) => {
  try {
    const out = await flagSvc.flag(req.db, req.params.id, req.body || {}, { userId: userId(req) });
    res.json({ status: 'success', ...out });
  } catch (err) {
    fail(res, 'flag', err);
  }
});

router.post('/api/followups/report', manage, async (req, res) => {
  try {
    const out = await flagSvc.report(req.db, req.body || {}, { userId: userId(req) });
    res.json({ status: 'success', ...out });
  } catch (err) {
    fail(res, 'report', err);
  }
});

router.ROUTE_ACTIONS = ROUTE_ACTIONS;
module.exports = router;
