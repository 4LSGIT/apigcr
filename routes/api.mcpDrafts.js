// routes/api.mcpDrafts.js
//
// Message drafts D2 — the routes a person's own shell uses to open ONE draft
// an AI connection filed for them (ref/MCP_OAUTH_DESIGN.md §15.2; the view is
// public/js/ycDraftView.js; the rows are services/mcpDrafts.js):
//
//   GET  /api/mcp-drafts/:id            the draft, and what the view shows with it
//   POST /api/mcp-drafts/:id/who        { values: [text…] } whose address or number is each
//   POST /api/mcp-drafts/:id/sending    marks that a send is about to be started, and counts it
//   POST /api/mcp-drafts/:id/discard    the person discards it
//   POST /api/mcp-drafts/:id/sent       { provider_message_id? } RECORDS a send the person made
//
// NOTHING HERE SENDS. The view sends through POST /api/mail/send or
// POST /api/phone-lines/:id/sms with the person's own login, so the access
// check, the superuser's password step, the opted-out warning, the question
// asked while the firm is closed and the limits are those routes' own. /sent
// only writes down that the person's request to one of them succeeded.
//
// /sending IS THE MARK THE VIEW MAKES BEFORE IT CALLS A SEND ROUTE
// (mcp_drafts.send_started_at and send_starts, scripts/mcpDraftsD2Migrate.js).
// One conditional UPDATE, only while the draft waits: the time of the FIRST
// start is kept, the count goes up by one on every call and never down. It
// answers the stored time and `send_starts`: THIS call's own count, handed
// over by the statement that wrote it, so two calls at once are answered two
// different numbers. A page remembers the number its own call was given; a
// count it does not account for is a start made elsewhere, and it then shows
// a warning and asks the person to check before sending. 409 for a sent or
// discarded draft, as the others, and 409 `draft_start_limit` at the limit of
// starts (services/mcpDrafts SEND_STARTS_MAX): the count never overflows.
// BEFORE THE MIGRATION HAS RUN on a schema, with the setting on, every
// statement that reads a draft here fails on the missing columns and every
// route answers 500: no draft is shown and nothing can be sent. (With the
// setting off they answer the 404 before any statement, as always.) That is
// deliberate — a view that could send without the mark would be worse than
// one that does not open.
//
// THE OWNER'S ALONE, and the owner is the token's own user id. Every other
// case the handler meets is ONE answer (DRAFT_404: the same status and body):
// an id that is not a whole number above zero, no such draft, another
// person's, the setting mcp_drafts_enabled not '1' (a real kill switch: off,
// no draft is shown, discarded or recorded), the table not there, View-as
// (either side of it), a connected AI app's token, an AI user. Nothing here
// says whether an id exists.
// WHAT THE GATE ANSWERS BEFORE THE HANDLER (lib/auth.requireAuth.js), none of
// it depending on the id: no sign-in, 401; a connected AI app's token, 403
// with code mcp_grant_refused (the grant rule, lib/mcpGrantRule.js — these
// paths are NEVER_PROPOSABLE); a POST from a read-only View-as session, 403
// with code view_as_read_only (lib/auth.impersonation.js). The handler's own
// clauses for a connection's token and for View-as are defence in depth: they
// hold if a gate above ever lets one through (a read-only View-as GET and a
// live View-as session do reach the handler, and get the 404).
//
// EVERY VALUE IS TEXT BEFORE A STATEMENT READS IT. `:id` is a string of digits
// (req.params); a body field is judged by typeof — a JSON body can make any of
// them a list, which the engine would compare as a number.
//
// WHAT GET ANSWERS beside the stored draft:
//   from      what it goes from, as this person may see it NOW, and whether
//             they can still send from it — asked with their own access, the
//             superuser's included, since this is their own sign-in
//             (mailboxSendService.listIdentities, the mail hub's own picker;
//             mailboxService.getAccess + phoneCommsService.loadLine). No
//             access and no such mailbox or line are one answer, with no
//             address in it. `signature`: whether the hub's composer would add
//             this mailbox's signature by default.
//   who       for each recipient, the contact(s) it belongs to — exact matches
//             by the statements the mail hub and the phone hub already use —
//             or null: not a contact in YisraCase.
//   reply     for an email that answers a stored message: its sender, subject
//             and date when this person can read it (mailboxSendService
//             loadParent, the send route's own test), else { unavailable: true }.
//
// Not a sync-bus entity: a draft is no case or contact record, no other frame
// shows one, and these routes have no matcher in public/js/yc-sync.js.
// Closed to everything else that calls routes: Casey's cards and a
// connection's api_get / api_write (lib/caseySensitivity.js NEVER_PROPOSABLE),
// and a sealed code run (lib/codeRunRules.js, rule `message-drafts`).
// The request log (jwt_api_audit_log) holds each call, as for the filed
// snippet's routes; no body is stored there or anywhere else by these routes.

'use strict';

const express = require('express');
const router = express.Router();
const requireAuth = require('../lib/auth.requireAuth');
const drafts = require('../services/mcpDrafts');

const DRAFT_404 = Object.freeze({ status: 'error', message: 'Draft not found' });
const ID_RE = /^[1-9]\d{0,15}$/;
const WHO_MAX = drafts.EMAIL_RECIPIENTS_MAX;   // values one lookup takes
const VALUE_MAX = 254;                         // characters of one value
const LINE_INACTIVE = 'This phone line is inactive — it cannot send.';
const SENT_NOT_DISCARDED = 'This draft was already sent. It cannot be discarded.';
const DISCARDED_NOT_SENT = 'This draft was discarded. The send was not recorded on it.';
const SENT_NOT_STARTED = 'This draft was already sent. It cannot be sent again.';
const DISCARDED_NOT_STARTED = 'This draft was discarded. It cannot be sent.';
const START_LIMIT = `A send was started from this draft ${drafts.SEND_STARTS_MAX} times. It cannot be sent from here any more. Discard it and ask your AI app again.`;

const send = () => require('../services/mailbox/mailboxSendService');   // lazy require (convention)
const phone = () => require('../services/phoneCommsService');           // lazy require (convention)
const mbx = () => require('../services/mailboxService');                // lazy require (convention)

const iso = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
const paramId = (raw) => (typeof raw === 'string' && ID_RE.test(raw) ? Number(raw) : null);
const plainBody = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const stateOf = (row) => (row.sent_at != null ? 'sent' : row.discarded_at != null ? 'discarded' : 'waiting');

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

/** → { row, userId } for the caller's own draft `:id`, or null — every "no" there is (see the header). */
async function ownDraft(req) {
  const id = paramId(req.params.id);
  const userId = plainUserId(req);
  if (!Number.isSafeInteger(id) || id < 1 || userId === null) return null;
  try {
    if (!(await drafts.enabled(req.db))) return null;
    const row = await drafts.readOwned(req.db, id, userId);
    return row ? { row, userId } : null;
  } catch (e) {
    if (drafts.tableMissing(e)) return null;
    throw e;
  }
}

/** What the draft goes from, as this person may see it now (header: from). */
async function fromOf(db, userId, row) {
  const id = Number(row.from_id);
  const none = { id, address: null, name: null, can_send: false, why: 'no_access', why_text: null };
  if (row.channel === 'email') {
    const { identities } = await send().listIdentities(db, userId);
    const ident = identities.find((i) => i.id === id);
    if (ident) {
      return {
        id, address: String(ident.address), name: ident.display_name || null, can_send: ident.sendable === true,
        why: ident.sendable === true ? null : 'cannot_send', why_text: ident.sendable === true ? null : (ident.reason_text || 'This mailbox cannot send.'),
        signature: ident.sendable === true && ident.signature === true,
      };
    }
    const access = await mbx().getAccess(db, userId, 'mailbox', id);
    if (!access.can_read) return none;
    const [[mb]] = await db.query('SELECT address, display_name FROM mailboxes WHERE id = ? LIMIT 1', [id]);
    if (!mb) return none;
    return { id, address: String(mb.address), name: mb.display_name || null, can_send: false, why: 'read_only', why_text: null, signature: false };
  }
  const access = await mbx().getAccess(db, userId, 'phone_line', id);
  if (!access.can_send && !access.can_read && !access.can_manage) return none;
  const line = await phone().loadLine(db, id);
  if (!line) return none;
  const base = { id, address: String(line.phone_number), name: line.display_name || null };
  if (!access.can_send) return { ...base, can_send: false, why: 'read_only', why_text: null };
  if (!line.active) return { ...base, can_send: false, why: 'cannot_send', why_text: LINE_INACTIVE };
  return { ...base, can_send: true, why: null, why_text: null };
}

/**
 * Whose is each value → [{ value, contacts: [{ contact_id, name }] | null }], in the order given. `values` are
 * texts already. An email address is compared in lower case; a number as the ten digits the phone route makes of
 * it. A value that is no address or number belongs to nobody: null, as for one no contact holds.
 */
async function whoOf(db, channel, values) {
  if (channel === 'email') {
    const keys = values.map((v) => v.trim().toLowerCase());
    const found = await drafts.whoseEmails(db, keys);
    return values.map((value, k) => ({ value, contacts: found.get(keys[k]) || null }));
  }
  const tens = values.map((v) => { try { return phone().normalizeTo(v).ten; } catch (_) { return null; } });
  const found = await phone().contactsFor(db, tens.filter((x) => x !== null));
  return values.map((value, k) => {
    const c = tens[k] === null ? null : found.get(tens[k]);
    return { value, contacts: c ? [{ contact_id: Number(c.contact_id), name: c.name == null || c.name === '' ? null : String(c.name) }] : null };
  });
}

/** The message an email draft answers, as this person may read it now (header: reply), or null. */
async function replyOf(db, userId, row) {
  if (row.in_reply_to_message_fk == null) return null;
  try {
    const p = await send().loadParent(db, userId, Number(row.in_reply_to_message_fk), 'in_reply_to_message_fk');
    return { from: p.from_addr == null ? '' : String(p.from_addr), subject: p.subject == null ? '' : String(p.subject), date: iso(p.date) };
  } catch (e) {
    if (e && (e.status === 404 || e.status === 400)) return { unavailable: true };
    throw e;
  }
}

router.get('/api/mcp-drafts/:id', requireAuth({ audience: 'staff' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const own = await ownDraft(req);
    if (!own) return res.status(404).json(DRAFT_404);
    const { row, userId } = own;
    const recipients = drafts.recipientsOf(row);
    if (!recipients || !drafts.CHANNELS.includes(row.channel)) throw new Error(`draft ${row.id}: the stored row is not in the shape of its channel`);
    const email = row.channel === 'email';
    const values = email ? [...recipients.to, ...recipients.cc] : [recipients.to];
    return res.json({
      status: 'success',
      draft: {
        id: Number(row.id), channel: row.channel, state: stateOf(row),
        created_at: iso(row.created_at), sent_at: iso(row.sent_at), discarded_at: iso(row.discarded_at),
        // When a send was first started from this draft, or null. Not a record that anything went out.
        send_started_at: iso(row.send_started_at),
        send_starts: Number(row.send_starts),
        // The name the filing app gave itself: its own word, unverified (shown as such, alone on its own line).
        client_name: await drafts.clientNameOf(req.db, Number(row.grant_id)),
        from: await fromOf(req.db, userId, row),
        recipients,
        who: await whoOf(req.db, row.channel, values),
        subject: email ? (row.subject == null ? '' : String(row.subject)) : null,
        body: String(row.body),
        in_reply_to_message_fk: row.in_reply_to_message_fk == null ? null : Number(row.in_reply_to_message_fk),
        reply: email ? await replyOf(req.db, userId, row) : null,
        limits: {
          recipients_max: email ? drafts.EMAIL_RECIPIENTS_MAX : 1, subject_max: drafts.SUBJECT_MAX,
          body_max: email ? drafts.EMAIL_BODY_MAX : drafts.SMS_BODY_MAX,
        },
      },
    });
  } catch (err) {
    console.error('[api.mcpDrafts] draft read failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The draft could not be read' });
  }
});

// Whose address or number is each value the person typed over a recipient: the same lookup GET made for the
// stored ones, for the draft's own channel. A read; POST so that no address rides in a URL.
router.post('/api/mcp-drafts/:id/who', requireAuth({ audience: 'staff' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const own = await ownDraft(req);
    if (!own) return res.status(404).json(DRAFT_404);
    const values = plainBody(req).values;
    // A real list of texts, before anything reads it.
    if (!Array.isArray(values) || values.length < 1 || values.length > WHO_MAX
        || !values.every((v) => typeof v === 'string' && v.length >= 1 && v.length <= VALUE_MAX)) {
      return res.status(400).json({ status: 'error', message: `values must be a list of 1 to ${WHO_MAX} texts of at most ${VALUE_MAX} characters` });
    }
    return res.json({ status: 'success', who: await whoOf(req.db, own.row.channel, values.slice()) });
  } catch (err) {
    console.error('[api.mcpDrafts] recipient lookup failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The recipients could not be checked' });
  }
});

// The mark the view makes just before it calls a send route (header). It sends nothing and takes no body.
router.post('/api/mcp-drafts/:id/sending', requireAuth({ audience: 'staff' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const own = await ownDraft(req);
    if (!own) return res.status(404).json(DRAFT_404);
    const done = await drafts.markSendingOwned(req.db, { id: Number(own.row.id), userId: own.userId });
    if (!done) return res.status(404).json(DRAFT_404);
    if (done.sent_at != null) return res.status(409).json({ status: 'error', code: 'draft_sent', message: SENT_NOT_STARTED, sent_at: iso(done.sent_at) });
    if (done.discarded_at != null) return res.status(409).json({ status: 'error', code: 'draft_discarded', message: DISCARDED_NOT_STARTED, discarded_at: iso(done.discarded_at), send_starts: done.send_starts });
    // Waiting, and nothing written: the limit of starts. The count is as it was.
    if (done.wrote !== true && done.send_starts >= drafts.SEND_STARTS_MAX) {
      return res.status(409).json({ status: 'error', code: 'draft_start_limit', message: START_LIMIT, send_started_at: iso(done.send_started_at), send_starts: done.send_starts });
    }
    // A waiting draft below the limit was written by this call, with a time and this call's own count. Anything else is no success.
    if (done.wrote !== true || done.send_started_at == null || !Number.isSafeInteger(done.count) || done.count < 1) throw new Error(`draft ${done.id}: waiting, and the start was not written`);
    return res.json({ status: 'success', id: done.id, state: 'waiting', send_started_at: iso(done.send_started_at), send_starts: done.count });
  } catch (err) {
    console.error('[api.mcpDrafts] send mark failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The draft could not be marked' });
  }
});

router.post('/api/mcp-drafts/:id/discard', requireAuth({ audience: 'staff' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const own = await ownDraft(req);
    if (!own) return res.status(404).json(DRAFT_404);
    const done = await drafts.discardOwned(req.db, { id: Number(own.row.id), userId: own.userId });
    if (!done) return res.status(404).json(DRAFT_404);
    if (done.sent_at != null) return res.status(409).json({ status: 'error', code: 'draft_sent', message: SENT_NOT_DISCARDED, sent_at: iso(done.sent_at) });
    // Discarded by this call, or already: the same answer.
    return res.json({ status: 'success', id: done.id, state: 'discarded', discarded_at: iso(done.discarded_at), send_starts: done.send_starts });
  } catch (err) {
    console.error('[api.mcpDrafts] draft discard failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The draft could not be discarded' });
  }
});

router.post('/api/mcp-drafts/:id/sent', requireAuth({ audience: 'staff' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const own = await ownDraft(req);
    if (!own) return res.status(404).json(DRAFT_404);
    const body = plainBody(req);
    // Text, or absent: a JSON body can make it a list or a number.
    const ref = Object.prototype.hasOwnProperty.call(body, 'provider_message_id') ? body.provider_message_id : null;
    if (ref !== null && (typeof ref !== 'string' || ref.length > drafts.REFERENCE_MAX)) {
      return res.status(400).json({ status: 'error', message: `provider_message_id must be text of at most ${drafts.REFERENCE_MAX} characters, or left out` });
    }
    const done = await drafts.markSentOwned(req.db, { id: Number(own.row.id), userId: own.userId, reference: ref });
    if (!done) return res.status(404).json(DRAFT_404);
    if (done.discarded_at != null) return res.status(409).json({ status: 'error', code: 'draft_discarded', message: DISCARDED_NOT_SENT, discarded_at: iso(done.discarded_at) });
    // Recorded by this call, or already: the same answer.
    return res.json({ status: 'success', id: done.id, state: 'sent', sent_at: iso(done.sent_at) });
  } catch (err) {
    console.error('[api.mcpDrafts] send record failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The send could not be recorded' });
  }
});

module.exports = router;
module.exports.DRAFT_404 = DRAFT_404;
module.exports.LINE_INACTIVE = LINE_INACTIVE;
module.exports.SENT_NOT_DISCARDED = SENT_NOT_DISCARDED;
module.exports.DISCARDED_NOT_SENT = DISCARDED_NOT_SENT;
module.exports.SENT_NOT_STARTED = SENT_NOT_STARTED;
module.exports.DISCARDED_NOT_STARTED = DISCARDED_NOT_STARTED;
module.exports.START_LIMIT = START_LIMIT;
module.exports.WHO_MAX = WHO_MAX;
