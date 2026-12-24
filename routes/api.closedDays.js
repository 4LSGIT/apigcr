// routes/api.closedDays.js
//
/**
 * The firm's closed and quiet days, its hours and its holiday calendars —
 * Availability Manager → The firm. The work is services/closedDaysService.js.
 *
 *   GET  /api/closed-days           any staff member
 *     → { status, can_edit, rules, hours, before, after, calendars, broken,
 *         warning, stamp, today, zip, days: { date: day off }, next: { rule id: date }, catalog }
 *   POST /api/closed-days/preview   any staff member; writes nothing
 *     body { list: { rules, hours, before, after, calendars }, rule? }
 *     → the same for that list, plus rule_next: the next dates of `rule`
 *   PUT  /api/closed-days           firm.settings, a signed-in person
 *     body { list, stamp } → the stored list, as GET
 *     409 LIST_CHANGED when the list is no longer the one `stamp` names
 *
 * 400 says what is wrong with the list; 502 SOURCE_DOWN = the outside source
 * did not answer (nothing was written).
 */
'use strict';

const express = require('express');
const router = express.Router();
const requireAuth = require('../lib/auth.requireAuth');
const { can } = require('../lib/capabilities');
const closed = require('../services/closedDaysService');

const staff = requireAuth({ audience: 'staff' });
const editor = requireAuth({ audience: 'staff', can: 'firm.settings' });

function fail(res, where, err) {
  if (err instanceof closed.RefusedError) return res.status(err.httpStatus).json({ status: 'error', message: err.message, ...(err.code ? { code: err.code } : {}) });
  console.error(`${where} error:`, err);
  return res.status(500).json({ status: 'error', message: 'The closed days could not be read or saved' });
}
const answer = (req, res, out) => res.json({ status: 'success', can_edit: can(req.auth, 'firm.settings'), ...out });

router.get('/api/closed-days', staff, async (req, res) => {
  try { answer(req, res, await closed.view(req.db)); } catch (err) { fail(res, 'GET /api/closed-days', err); }
});

router.post('/api/closed-days/preview', staff, async (req, res) => {
  try {
    const { list, rule } = req.body || {};
    answer(req, res, await closed.view(req.db, { draft: list || {}, rule: rule || null }));
  } catch (err) { fail(res, 'POST /api/closed-days/preview', err); }
});

router.put('/api/closed-days', editor, async (req, res) => {
  try {
    const { list, stamp } = req.body || {};
    answer(req, res, await closed.save(req.db, list, { was: stamp, by: Number(req.auth.userId) || null }));
  } catch (err) { fail(res, 'PUT /api/closed-days', err); }
});

module.exports = router;
