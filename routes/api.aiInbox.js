// routes/api.aiInbox.js
//
// "From your AI", slice A — the routes a person's own shell will use to see
// what their connected AI apps filed for them and is still waiting
// (ref/MCP_OAUTH_DESIGN.md §16; the rows are services/aiInbox.js). No page
// calls them yet: the list page and the one-time notice are slice B.
//
//   GET  /api/ai-inbox            the waiting items, newest first (at most 100)
//   GET  /api/ai-inbox/new        the waiting items this person was never told about (at most 20)
//   POST /api/ai-inbox/noticed    { items: [{ kind, id }, …] } this person was told about these
//   POST /api/ai-inbox/flag       { kind, id, reason } this person flags one: IT is alerted, once
//
// AN ITEM is a filed snippet (kind 'snippet', mcp_snippets) or a message
// draft (kind 'draft', mcp_drafts). WAITING is the service's to say: a
// snippet that opens for the caller by the snippet routes' own rule and is
// not withdrawn; the caller's own draft, neither sent nor discarded.
//
// THE LIST CARRIES NO CONTENT: a kind, an id, a title, the filing app's own
// name, when it was filed, a draft's channel, the one word of Casey's read of
// a snippet (as the snippet's view shows it), `runnable` (for a snippet, the
// snippet view's own word and verdict — false when the connection that filed
// it is no longer live; such a snippet is listed and never offered as new),
// whether this person was told and whether they flagged it, and whether they
// may discard it. Never a
// snippet's code or the AI's account of it, never a draft's text or a
// recipient. Every string is as stored: a page shows it as text.
//
// OPENING AND DISCARDING an item are the item's own routes, unchanged:
// GET /api/code-box/snippets/:id and POST …/withdraw (routes/api.codeBox.js),
// GET /api/mcp-drafts/:id and POST …/discard (routes/api.mcpDrafts.js).
//
// A PERSON'S OWN, on a plain staff sign-in. The staff gate answers first: no
// sign-in is its 401, a connected AI app's token its 403 (these paths are
// NEVER_PROPOSABLE), a POST from a read-only View-as session its 403. Behind
// it every handler answers ONE 404 (NOT_FOUND), before the body is read, to
// what the gate let through and is not a person's own plain session: View-as
// (either side of it), an AI user, and — a second layer — a connection's
// token.
//
// A KIND WHOSE SETTING IS OFF (mcp_snippets_enabled, mcp_drafts_enabled, each
// exactly '1') contributes nothing and is not mentioned: with both off the
// list is empty, and an item of that kind is "not waiting".
//
// EVERY VALUE IS TEXT, OR A NUMBER, BEFORE A STATEMENT READS IT. `kind` and
// `reason` are one of the fixed words as text; `id` is a whole number above
// zero given as a NUMBER ("5", [5] and { } are refused: the engine would read
// [5] as 5); `items` is a real list of 1 to 50 such pairs. A body that is not
// in that shape is a 400 that says so and depends on nothing stored.
//
// NOTICED never says whether an id exists: an item that is not waiting for
// the caller is skipped, and the answer is only how many of the items named
// were waiting (all of which the caller's own list already shows).
//
// FLAG is for an item waiting for the caller that they have not flagged. Any
// other — no such item, another person's, one already discarded or sent, one
// this person flagged before and IT was alerted of — is the item routes' own
// 404, byte for byte (SNIPPET_404 / DRAFT_404, by the kind the caller named).
// A flag is written once, discards the item where this person may discard it
// (a person the owner named cannot: the answer says dismissed false), and
// alerts IT through lib/alerting: the kind, the item's id, the connection,
// the person, the reason word, for a draft how many sends were started from
// it before the flag, and the app's own name — never code, a title, a
// subject, text or a recipient. Severity error: a person's deliberate report
// about what an AI app filed for them is not transient and nobody else would
// hear of it (CLAUDE.md, alert severity).
//
// THE ALERT IS WAITED FOR, at most ALERT_WAIT_MS, and the answer says whether
// it is STORED (`alerted`); the row keeps when (alerted_at). lib/alerting's
// `alert` answers the same when its row was not written, so "stored" is
// asked of system_alerts by the alert's dedup key (inbox.alertStored), never
// of the call. An alert that is not stored, or gives no answer in time, is
// logged with its key and nothing else, and the answer is still 200: the
// flag is written. The SAME person flagging the same item again then raises
// it once more — 200 with `repeated: true`, nothing else written, whether or
// not the item still waits — and only while no alert is recorded; once one
// is, every call is the 404. A repeat that finds the alert stored already
// raises nothing: it records it and answers `alerted: true`. Several such
// calls at once are each answered as a repeat; the helper's unique key makes
// them one stored row. alerted_at is written only after the stored row was
// seen. A repeat's `dismissed` is how the item stands for the caller now; it
// is left out for a snippet that no longer opens for them. A person with no
// flag of their own on the item never reaches this: their answer is the 404
// whether or not anybody's notice row exists.
//
// At most FLAGS_PER_HOUR well-formed flags an hour per person, so the route
// cannot be used to flood IT. Without the table mcp_item_notices
// (scripts/mcpItemNoticesMigrate.js has not run) a flag is 503 and nothing is
// discarded or alerted.
//
// Not a sync-bus entity: an item is no case or contact record and these
// routes have no matcher in public/js/yc-sync.js. Closed to everything else
// that calls routes: Casey's cards and a connection's api_get / api_write
// (lib/caseySensitivity.js NEVER_PROPOSABLE), and a sealed code run
// (lib/codeRunRules.js, rule `ai-inbox`).

'use strict';

const express = require('express');
const router = express.Router();
const requireAuth = require('../lib/auth.requireAuth');
const { makeLimiter, tenantKey } = require('../lib/rateLimiter');
const inbox = require('../services/aiInbox');

const NOT_FOUND = Object.freeze({ status: 'error', message: 'Not found' });
const ID_RE = /^[1-9]\d{0,15}$/;
const FLAGS_PER_HOUR = 20;
const ALERT_WAIT_MS = 5000;
const CALLS_PER_MINUTE = 120;
const NOT_SET_UP = 'Flagging is not set up on this server yet.';
const SLOW_DOWN = 'Too many requests. Wait a minute.';
const FLAG_LIMIT = `You have flagged ${FLAGS_PER_HOUR} items in an hour. Try again later.`;
const ITEMS_SHAPE = `items must be a list of 1 to ${inbox.NOTICED_MAX} of { kind, id }: kind one of ${inbox.KINDS.join(', ')}, id a whole number above zero`;
const FLAG_SHAPE = `kind must be one of ${inbox.KINDS.join(', ')}, id a whole number above zero, reason one of ${inbox.REASONS.join(', ')}`;

// Per person and tenant, in memory (lib/rateLimiter.js): every call of these routes, and flags apart.
const callLimited = makeLimiter(60 * 1000, CALLS_PER_MINUTE);
const flagLimited = makeLimiter(60 * 60 * 1000, FLAGS_PER_HOUR);

const iso = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
const plainBody = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const item404 = (kind) => (kind === 'snippet' ? require('./api.codeBox').SNIPPET_404 : require('./api.mcpDrafts').DRAFT_404);   // lazy require (convention)

/**
 * The caller's own user id on a PLAIN staff session, as a number — or null: View-as (either side of it), a
 * connected AI app's token, an AI user, an id that is not a whole number above zero (a token may carry it as text).
 */
function plainUserId(req) {
  if (req.auth.viewAs || req.auth.impersonator || req.auth.mcpGrant) return null;
  if (require('../lib/userKind').isAi(req.auth)) return null;   // lazy require (convention)
  const sub = req.auth.userId;
  const userId = typeof sub === 'number' ? sub : (typeof sub === 'string' && ID_RE.test(sub) ? Number(sub) : null);
  return Number.isSafeInteger(userId) && userId >= 1 ? userId : null;
}

/** → the caller's id, or null after the answer was sent (the one 404; too many calls). */
function person(req, res) {
  res.set('Cache-Control', 'no-store');
  const userId = plainUserId(req);
  if (userId === null) { res.status(404).json(NOT_FOUND); return null; }
  if (callLimited(tenantKey(req, `ai-inbox-u${userId}`))) { res.status(429).json({ status: 'error', code: 'slow_down', message: SLOW_DOWN }); return null; }
  return userId;
}

// The name an app gives itself is its own unverified word, and it goes into a message people read: every character
// outside printable ASCII (bidi overrides, zero-width and tag characters, line breaks) and each of < > & becomes "?",
// then it is cut to 80 and quoted.
const shownApp = (app) => JSON.stringify(String(app == null ? '' : app).replace(/[^\x20-\x7E]|[<>&]/g, '?').slice(0, 80));

// What IT is told of one flag. No title, subject, code, text or recipient: they are the filing AI's own words. The
// app's name stands last, where it cannot finish a sentence of this message.
// One person's flag of one item: its own group and its own key, so no other flag is folded into it. The same text
// is what alertStored is asked about.
const alertKey = (userId, kind, id) => `ai_inbox:flag:${kind}:${id}:${userId}`;

function alertOf(userId, done) {
  const { kind, id } = done;
  const table = kind === 'snippet' ? 'mcp_snippets' : 'mcp_drafts';
  const key = alertKey(userId, kind, id);
  const starts = Number.isSafeInteger(done.sendStarts) && done.sendStarts >= 0 ? done.sendStarts : 0;
  return {
    source: 'app', kind: 'ai_inbox_flag', severity: 'error', group_key: key, dedup_key: key,
    title: 'A person flagged an item an AI app filed for them',
    message: `${kind === 'snippet' ? 'Filed snippet' : 'Message draft'} ${id} (${table}), filed through AI connection ${done.grantId == null ? '(not read)' : done.grantId}: user ${userId} flagged it with the reason "${done.reason}" `
      + '(not_asked = I did not ask for this, wrong = it is wrong or misleading, other). '
      + (done.repeated
        ? `This alert is raised again: the first one was not recorded as raised. ${done.dismissed == null ? 'The item is no longer open to them.' : `The item is ${done.dismissed ? 'discarded' : 'not discarded'} now.`}`
        : done.dismissed ? 'It was discarded for them at the same moment.' : 'They are a person its owner named, who cannot discard it: it is still open to its owner.')
      + (kind === 'draft' ? ` A send was started ${starts} time(s) from it before the flag.` : '')
      + ' Its content is not in this message; look at the row and at the connection on the AI connections page.'
      + ` The name the app gives itself (unverified): ${shownApp(done.app)}`,
    ref_table: table, ref_id: id,
  };
}

// The alert of this flag is stored: record it on the notice row. A failure here is logged and nothing more — the
// person's next flag finds the stored alert and records it then.
async function record(req, userId, kind, id, key) {
  try { await inbox.markAlerted(req.db, userId, kind, id); } catch (e) { console.error(`[api.aiInbox] the alert ${key} was raised and could not be recorded:`, e && e.code); }
}

/**
 * Raise the alert of one flag and wait, at most ALERT_WAIT_MS, for the alert AND for the look that says its row is
 * stored → is it stored (true | false). lib/alerting's `alert` answers the same when its row was not written, so
 * its answer is never taken for the alert: the row is looked for (inbox.alertStored).
 * Stored: alerted_at is recorded (also when that is known only after the wait). Not stored, the look failed, the
 * helper threw, or no answer in time: logged with the key and nothing of the item, nothing is written, and the
 * person's next flag raises it again. Calls at once each ask the helper; its unique key keeps one row.
 */
async function raise(req, userId, done) {
  const o = alertOf(userId, done);
  const sent = Promise.resolve().then(() => require('../lib/alerting').alert(req.db, o)).then(() => inbox.alertStored(req.db, o.dedup_key)).then(async (stored) => {   // lazy require (convention)
    if (stored !== true) {
      console.error(`[api.aiInbox] the alert ${o.dedup_key} was not stored`);
      return false;
    }
    await record(req, userId, done.kind, done.id, o.dedup_key);
    return true;
  }, async (err) => {
    console.error(`[api.aiInbox] the alert ${o.dedup_key} was not raised:`, err && (err.code || err.name));
    return false;
  });
  let timer;
  const waited = new Promise((resolve) => { timer = setTimeout(() => resolve(null), module.exports.ALERT_WAIT_MS); });
  const out = await Promise.race([sent, waited]);
  clearTimeout(timer);
  if (out !== null) return out;
  console.error(`[api.aiInbox] the alert ${o.dedup_key} gave no answer in ${module.exports.ALERT_WAIT_MS} ms`);
  return false;
}

// The one word of Casey's read a snippet's own view shows (routes/api.codeBox.js shownReview), or null.
const reviewStatusOf = (state) => {
  const shown = require('./api.codeBox').shownReview(state);   // lazy require (convention)
  return shown ? shown.status : null;
};
// Is the snippet runnable, by its own view's verdict (routes/api.codeBox.js whyNot: null = runnable now)? `o` is
// openFor's answer. Withdrawn ones are not listed, so false here says the connection that filed it is not live.
const runnableBy = (req) => async (o) => (await require('./api.codeBox').whyNot(req, o)) === null;   // lazy require (convention)

router.get('/api/ai-inbox', requireAuth({ audience: 'staff' }), async (req, res) => {
  const userId = person(req, res);
  if (userId === null) return undefined;
  try {
    const out = await inbox.list(req.db, userId, { reviewStatusOf, runnableOf: runnableBy(req) });
    return res.json({ status: 'success', items: out.items, more: out.more });
  } catch (err) {
    console.error('[api.aiInbox] list failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The list could not be read' });
  }
});

router.get('/api/ai-inbox/new', requireAuth({ audience: 'staff' }), async (req, res) => {
  const userId = person(req, res);
  if (userId === null) return undefined;
  try {
    const out = await inbox.fresh(req.db, userId, { runnableOf: runnableBy(req) });
    return res.json({ status: 'success', count: out.count, items: out.items, more: out.more });
  } catch (err) {
    console.error('[api.aiInbox] new failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The list could not be read' });
  }
});

router.post('/api/ai-inbox/noticed', requireAuth({ audience: 'staff' }), async (req, res) => {
  const userId = person(req, res);
  if (userId === null) return undefined;
  const body = plainBody(req);
  const items = Object.prototype.hasOwnProperty.call(body, 'items') ? body.items : undefined;
  // A real list of { kind: word, id: number }, before anything reads it.
  if (!inbox.validItems(items)) return res.status(400).json({ status: 'error', message: ITEMS_SHAPE });
  try {
    const noticed = await inbox.markNoticed(req.db, userId, items.map((x) => ({ kind: x.kind, id: x.id })));
    return res.json({ status: 'success', noticed });
  } catch (err) {
    console.error('[api.aiInbox] noticed failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The notice could not be recorded' });
  }
});

router.post('/api/ai-inbox/flag', requireAuth({ audience: 'staff' }), async (req, res) => {
  const userId = person(req, res);
  if (userId === null) return undefined;
  const body = plainBody(req);
  const own = (k) => (Object.prototype.hasOwnProperty.call(body, k) ? body[k] : undefined);
  const kind = own('kind'); const id = own('id'); const reason = own('reason');
  // Words as text and the id as a number, before anything reads them: ['draft'] is not the word and "5" is not the id.
  if (typeof kind !== 'string' || !inbox.KINDS.includes(kind) || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1
      || typeof reason !== 'string' || !inbox.REASONS.includes(reason)) {
    return res.status(400).json({ status: 'error', message: FLAG_SHAPE });
  }
  if (flagLimited(tenantKey(req, `ai-inbox-flag-u${userId}`))) return res.status(429).json({ status: 'error', code: 'flag_limit', message: FLAG_LIMIT });
  try {
    const done = await inbox.flag(req.db, userId, { kind, id, reason });
    if (!done) return res.status(404).json(item404(kind));
    // A flag of this person's own from before, with no alert recorded. Its alert may be stored already (it landed
    // after the first call stopped waiting, or could not be recorded then): then nothing is raised again, it is
    // recorded now. A look that fails is taken as not stored, and the alert is raised: the look after it decides.
    let alerted = null;
    if (done.repeated) {
      let stored = false;
      try { stored = (await inbox.alertStored(req.db, alertKey(userId, kind, id))) === true; } catch (e) { console.error(`[api.aiInbox] the alert ${alertKey(userId, kind, id)} could not be looked for:`, e && e.code); }
      if (stored) { await record(req, userId, kind, id, alertKey(userId, kind, id)); alerted = true; }
    }
    // Not transient, and a person's deliberate report: an error-severity alert (CLAUDE.md, alert severity).
    if (alerted === null) alerted = await raise(req, userId, done);
    return res.json({
      // `dismissed` is left out for a repeat on a snippet that no longer opens for this person
      status: 'success', kind, id, flagged: true, ...(done.dismissed == null ? {} : { dismissed: done.dismissed }), alerted,
      // a draft: the sends started from it before the flag, as the draft's own discard answers them
      ...(kind === 'draft' ? { send_starts: done.sendStarts, send_started_at: iso(done.sendStartedAt) } : {}),
      ...(done.repeated ? { repeated: true } : {}),
    });
  } catch (err) {
    if (err && err.code === inbox.NOT_SET_UP) return res.status(503).json({ status: 'error', code: 'ai_inbox_not_set_up', message: NOT_SET_UP });
    console.error('[api.aiInbox] flag failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The flag could not be recorded' });
  }
});

module.exports = router;
module.exports.NOT_FOUND = NOT_FOUND;
module.exports.FLAGS_PER_HOUR = FLAGS_PER_HOUR;
module.exports.ALERT_WAIT_MS = ALERT_WAIT_MS;   // read at each flag, so a test can shorten the wait
module.exports.CALLS_PER_MINUTE = CALLS_PER_MINUTE;
module.exports.ITEMS_SHAPE = ITEMS_SHAPE;
module.exports.FLAG_SHAPE = FLAG_SHAPE;
module.exports.NOT_SET_UP = NOT_SET_UP;
module.exports.FLAG_LIMIT = FLAG_LIMIT;
