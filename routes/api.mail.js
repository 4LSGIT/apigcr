// routes/api.mail.js
//
/**
 * Mail (comms hub, Email tab) API — mailbox-system arc, slice S2
 * routes/api.mail.js
 *
 *   GET    /api/mail/mailboxes                readable mailboxes + Inbox unread/total (view switcher)
 *   GET    /api/mail/messages                 the mixed-inbox list — keyset-paginated, NO bodies
 *            ?view=&mailbox_ids=1,2&unread_only=1&has_case=1|no_case=1&client_only=1
 *             &has_files=1&all_folders=1&tag_id=3&from_domain=example.com&q=…
 *             &cursor=<next_cursor>&limit=≤100
 *            Every message carries in_inbox / sent / place (where it sits — S2-L;
 *            "Inbox" = mail_messages.in_inbox, mailReadService INBOX / SENT) and
 *            task_counts {open, done} | null: the tasks made from the email, and
 *            tags [{id, name, colour}]: its conversation's
 *   GET    /api/mail/messages/:id             one message with bodies (threadless mail)
 *   GET    /api/mail/threads/:threadKey       the thread, merged across readable mailboxes (bodies);
 *                                             both carry, per message, `tasks` made from it
 *                                             (services/taskOriginService.js); and `tags`, the
 *                                             conversation's, each with who put it on and when
 *   GET    /api/mail/messages/:id/tags        the tags of the message's conversation + its last
 *                                             20 changes → {tags, history}
 *   POST   /api/mail/messages/:id/tags        {tag_id} — put a tag on that conversation
 *   DELETE /api/mail/messages/:id/tags/:tagId take it off, whoever put it on. Both idempotent →
 *                                             {id, thread_key, changed, tags, history}
 *            Anyone who can READ the message (services/commTagService.js); 404 alike for no
 *            such message and one that is not theirs. The list of tags: /api/comm-tags
 *   POST   /api/mail/messages/:id/read        mark read   (idempotent)
 *   DELETE /api/mail/messages/:id/read        mark unread (idempotent)
 *   POST   /api/mail/read                     bulk mark read: {ids:[…≤500]} |
 *                                             {all:true, mailbox_ids?, filters?} = everything the
 *                                             list shows for that scope (every page) → {marked};
 *                                             the {ids} form also answers `ids` — the rows it
 *                                             marked, for the sync bus (A13X, 2026-11-16)
 *   GET    /api/mail/views                    the caller's saved views
 *   GET    /api/mail/views/counts             {counts: {<view id>: unread}} — each view's Inbox
 *                                             unread under its own mailboxes + filters
 *   POST   /api/mail/views                    {name, mailbox_ids?, filters?, is_default?, sort_order?}
 *   PATCH  /api/mail/views/:id                caller-owned only (404 otherwise)
 *   DELETE /api/mail/views/:id                caller-owned only (404 otherwise)
 *   POST   /api/mail/messages/:id/case-link   {case_id} — about-link the message's log row
 *                                             to a case; a store-only message gets its
 *                                             log row created first
 *   DELETE /api/mail/messages/:id/case-link   take the message OFF its case (A13X): the log
 *                                             row's about-link is cleared — the entry stays on
 *                                             the firm log and the message keeps its stamp →
 *                                             {id, log_id, case} (the case it came off); 409 when
 *                                             it is not on a case (the text says which: not on
 *                                             the log / on the firm log only / a dead stamp)
 *   Email attachments S3 — file attachments to a case from Comms
 *   (services/emailAttachmentCommsService.js; ref/EMAIL_ATTACHMENTS_DESIGN.md §9):
 *   POST   /api/mail/attachments/preview      {message_ids:[…≤50], case_id?} → each email's
 *                                             attachments classified (file / optional / skip),
 *                                             filed status, duplicates, confirm flags, the
 *                                             suggested case, the review-notice recipient
 *   POST   /api/mail/attachments/folders      {case_id} → the case folder's subfolders (the
 *                                             dialog's folder choice; one Dropbox listing)
 *   POST   /api/mail/messages/:id/attachments/file
 *                                             {case_id, parts:[…], confirm?:[…], move?, link?,
 *                                             batch?, folder?} → files ONE email's picked parts (409
 *                                             {needs_confirmation} when a picked part needs the
 *                                             second confirmation and is not in confirm)
 *   POST   /api/mail/attachments/notice       {batch} → the review notice for the batch's
 *                                             emails (one per sender) to the
 *                                             email_attachments_reviewer user
 *            Anyone who can READ the email may file it (Fred, 2026-11-10).
 *   GET    /api/mail/messages/:id/related     contacts behind the conversation's outside
 *                                             addresses + their client cases (open the file),
 *                                             + the outside addresses no contact holds
 *   GET    /api/mail/first-seen?address=      firm-local day of the earliest readable mail
 *                                             with that address (add-to-client start date)
 *   GET    /api/mail/image-senders            the caller's "always show images from" senders
 *   POST   /api/mail/image-senders            {address} — trust one (idempotent)
 *   DELETE /api/mail/image-senders/:address   stop trusting one (encodeURIComponent it)
 *
 *   S3 — compose / reply (services/mailbox/mailboxSendService.js):
 *   GET    /api/mail/identities               the mailboxes the caller may send AS (SU: all;
 *                                             else can_send grants — no attorney bypass),
 *                                             each {send_only, sendable, reason, signature};
 *                                             real boxes first, then send-only (S3.2)
 *   GET    /api/mail/messages/:id/reply       reply defaults ?all=1 (reply-all) &mailbox_id=
 *                                             → {mailbox_id, to, cc, subject, quote, over_cap}
 *   POST   /api/mail/send                     {mailbox_id, to:[…], cc?, bcc?, subject,
 *                                             body_text | body_html, in_reply_to_message_fk?,
 *                                             quote_original?, signature?, case_id?,
 *                                             attachments?: [{document_id}]}
 *                                             → {email_log_id, provider_message_id, thread_key,
 *                                                append, read_seed, attachments, warnings}
 *            400 bad body · 403 read-only access · 404 no access / no mailbox · 409 the box
 *            cannot send (inactive, no / unusable credential) · 429 daily budget or your own
 *            send rate · 502 the provider refused (nothing sent) · 401 elevation_required
 *            for an SU (the S0 rule: an SU-bypass WRITE needs step-up; apiSend prompts and
 *            retries — nothing was dispatched)
 *            Optional Idempotency-Key header (scope mail.send, lib/requestIdempotency —
 *            the Ask Casey send card sends its draft_id): a repeat replays the first
 *            result (+ replayed:true) instead of sending twice; a failure after
 *            dispatch KEEPS the claim (releaseOnRefusalOnly) → 409 in_flight/unknown,
 *            never a second send. No key = the old behaviour, untouched.
 *            ATTACHMENTS (hub-send extras, 2026-11-16): registered `documents` rows by
 *            id — ANY staff who can send may attach ANY registered file (documents carry
 *            no per-case grant; /api/documents/:id/raw serves any staff the same way).
 *            Each must be active with a known size; ≤ 10 files, 15 MiB each and together
 *            (mailboxSendService ATTACHMENTS). Checked before the budget and before any
 *            Dropbox call; the bytes are fetched before dispatch — a fetch failure is a
 *            502 ATTACHMENT_FETCH_FAILED naming the file, nothing sent, and it RELEASES
 *            an Idempotency-Key claim (pre-dispatch, like a 4xx).
 *
 *   Scheduled sends (hub-send extras — services/mailbox/mailboxScheduledSendService.js):
 *   POST   /api/mail/send/schedule            the send body + send_at (ISO-8601 WITH a zone;
 *                                             ≥ 2 min and ≤ 30 days out) → {job_id, send_at,
 *                                             from, recipients, attachments}. Runs every
 *                                             pre-dispatch check the send runs, in its order
 *                                             (SU step-up — the schedule IS the write; body;
 *                                             opt-out 409 until acknowledged, the answer
 *                                             stored with the job; the per-user limiter;
 *                                             identity; parent; case; documents) — NOT the
 *                                             daily budget (send-time). Idempotency-Key under
 *                                             scope mail.schedule (a create). ONE
 *                                             scheduled_jobs row (one_time, max_attempts 1,
 *                                             data.type mail_scheduled_send).
 *   GET    /api/mail/send/scheduled           {scheduled:[…]} — the CALLER's rows only (an SU
 *                                             too): pending / running, plus completed, failed
 *                                             and cancelled ones from the last 7 days; each
 *                                             carries outcome, mailbox, to/cc/bcc, subject,
 *                                             case_id, attachments (names resolved now, a
 *                                             deleted one marked) — never the bodies
 *   DELETE /api/mail/send/scheduled/:id       cancel a PENDING one (one conditional UPDATE);
 *                                             404 not yours / not a scheduled send; 409 when
 *                                             running (may already have gone), completed,
 *                                             failed or cancelled — the text says which
 *
 * Auto-mounted (server.js readdirSync); req.db injected. UI: public/comms.html.
 * Service: services/mailbox/mailReadService.js. Spec: ref/MAILBOX_SYSTEM_DESIGN.md
 * §4.3, §4.4, D6.
 *
 * ENFORCEMENT SEAT (D6): grant resolution runs in mailReadService through
 * mailboxService (listReadable / getAccess) on these interactive routes only.
 * HUMANS ONLY: every route needs a staff JWT — grants and read state resolve
 * against a person (S0 rule); an x-api-key caller gets 403.
 *
 * ERRORS follow routes/api.mailboxes.js: the service throws status-bearing
 * errors; 5xx log code + message only (mysql2 attaches the SQL to the error
 * object, and these statements carry mail addresses).
 *
 * Attachments are NOT served here: the client fetches them through the S1 part
 * route (GET /api/mailboxes/:id/messages/:mid/parts/:part) with apiSend's blob
 * responseType — the same grant check, the same inline allowlist + nosniff.
 */

'use strict';

const express = require('express');
const router = express.Router();
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const { auditAdminAction, verifyElevationToken, stepupEnabled } = require('../lib/auth.superuser');
const { makeLimiter, tenantKey } = require('../lib/rateLimiter');
const svc = require('../services/mailbox/mailReadService');
const filingComms = require('../services/emailAttachmentCommsService');
const send = require('../services/mailbox/mailboxSendService');
const { sentByOf } = require('../lib/sentBy');   // F1b: who sent it (rc_messages_log / email_log.sent_by)
const sched = require('../services/mailbox/mailboxScheduledSendService');
const optout = require('../services/optoutService');
const taskOrigin = require('../services/taskOriginService');
const commTags = require('../services/commTagService');
const mbx = require('../services/mailboxService');
const { closedRefusal } = require('../services/sendGate');
const { idempotentRequest, sendIdempotencyError, releaseOnRefusalOnly } = require('../lib/requestIdempotency');

// Per-USER send rate (S3), on top of the per-transport daily budget: a runaway
// client loop or a stuck key, not a policy. Per Cloud Run instance like every
// lib/rateLimiter consumer — best-effort by design.
const SEND_RATE_WINDOW_MS = 10 * 60 * 1000;
const SEND_RATE_MAX = 30;
let sendLimited = makeLimiter(SEND_RATE_WINDOW_MS, SEND_RATE_MAX);

function sendError(res, label, err) {
  const status = Number.isInteger(err && err.status) ? err.status : 500;
  if (status >= 500) {
    console.error(`[mail] ${label} error:`, err && err.code ? err.code : '', err && err.message);
  }
  // A 5xx says nothing — except an error the service marked `expose` (S3: the
  // provider's refusal of a send, which the sender needs to read).
  const expose = status < 500 || !!(err && err.expose === true);
  res.status(status).json({ status: 'error', message: (expose ? err && err.message : null) || 'Mail request failed' });
}

/** Staff JWT only — grants and read state resolve against a user id. */
function requireJwt(req, res, next) {
  if (!req.auth || req.auth.type !== 'jwt' || req.auth.userId == null) {
    return res.status(403).json({ status: 'error', message: 'Mail routes require a signed-in user' });
  }
  next();
}

const guard = [jwtOrApiKey, requireJwt];

// ─── GET /api/mail/mailboxes ───
router.get('/api/mail/mailboxes', ...guard, async (req, res) => {
  try {
    const out = await svc.summary(req.db, req.auth.userId);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'GET /api/mail/mailboxes', err); }
});

// ─── GET /api/mail/messages ───
router.get('/api/mail/messages', ...guard, async (req, res) => {
  try {
    const out = await svc.listMessages(req.db, req.auth.userId, req.query || {});
    await taskOrigin.countOnMessages(req.db, out.messages);
    await commTags.onList(req.db, out.messages);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'GET /api/mail/messages', err); }
});

// ─── GET /api/mail/messages/:id ───
router.get('/api/mail/messages/:id', ...guard, async (req, res) => {
  try {
    const out = await svc.getMessage(req.db, req.auth.userId, req.params.id);
    await taskOrigin.attachToMessages(req.db, out.messages);
    await commTags.onThread(req.db, out);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'GET /api/mail/messages/:id', err); }
});

// ─── GET /api/mail/threads/:threadKey ───  (encodeURIComponent the key)
router.get('/api/mail/threads/:threadKey', ...guard, async (req, res) => {
  try {
    const out = await svc.getThread(req.db, req.auth.userId, req.params.threadKey);
    await taskOrigin.attachToMessages(req.db, out.messages);
    await commTags.onThread(req.db, out);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'GET /api/mail/threads/:threadKey', err); }
});

// ─── POST / DELETE /api/mail/messages/:id/read ───
router.post('/api/mail/messages/:id/read', ...guard, async (req, res) => {
  try {
    const out = await svc.setRead(req.db, req.auth.userId, req.params.id, true);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'POST /api/mail/messages/:id/read', err); }
});

router.delete('/api/mail/messages/:id/read', ...guard, async (req, res) => {
  try {
    const out = await svc.setRead(req.db, req.auth.userId, req.params.id, false);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'DELETE /api/mail/messages/:id/read', err); }
});

// ─── /api/mail/messages/:id/tags ───  the tags of the message's CONVERSATION
/** The conversation of a message this person can read; 404 otherwise. Every tag route goes through here. */
async function readableConversation(req) {
  const seen = await svc.loadVisible(req.db, req.auth.userId, req.params.id);
  return { id: seen.id, conv: await commTags.conversationOfMail(req.db, seen.id) };
}
/** After a change: what the conversation carries now. The sync bus reads id, thread_key and changed. */
async function tagsAnswer(req, { id, conv }, { changed }) {
  return { status: 'success', id, thread_key: conv.kind === 'email' ? conv.key : null, changed, ...(await commTags.ofConversation(req.db, conv)) };
}

router.get('/api/mail/messages/:id/tags', ...guard, async (req, res) => {
  try {
    const { conv } = await readableConversation(req);
    res.json({ status: 'success', ...(await commTags.ofConversation(req.db, conv)) });
  } catch (err) { sendError(res, 'GET /api/mail/messages/:id/tags', err); }
});

router.post('/api/mail/messages/:id/tags', ...guard, async (req, res) => {
  try {
    const at = await readableConversation(req);
    const done = await commTags.setTag(req.db, at.conv, (req.body || {}).tag_id, req.auth.userId);
    res.json(await tagsAnswer(req, at, done));
  } catch (err) { sendError(res, 'POST /api/mail/messages/:id/tags', err); }
});

router.delete('/api/mail/messages/:id/tags/:tagId', ...guard, async (req, res) => {
  try {
    const at = await readableConversation(req);
    const done = await commTags.removeTag(req.db, at.conv, req.params.tagId, req.auth.userId);
    res.json(await tagsAnswer(req, at, done));
  } catch (err) { sendError(res, 'DELETE /api/mail/messages/:id/tags/:tagId', err); }
});

// ─── POST /api/mail/read ───  bulk
router.post('/api/mail/read', ...guard, async (req, res) => {
  try {
    const out = await svc.markRead(req.db, req.auth.userId, req.body);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'POST /api/mail/read', err); }
});

// ─── Views ───
router.get('/api/mail/views', ...guard, async (req, res) => {
  try {
    res.json({ status: 'success', views: await svc.listViews(req.db, req.auth.userId) });
  } catch (err) { sendError(res, 'GET /api/mail/views', err); }
});

router.get('/api/mail/views/counts', ...guard, async (req, res) => {
  try {
    res.json({ status: 'success', ...(await svc.viewCounts(req.db, req.auth.userId)) });
  } catch (err) { sendError(res, 'GET /api/mail/views/counts', err); }
});

router.post('/api/mail/views', ...guard, async (req, res) => {
  try {
    res.status(201).json({ status: 'success', view: await svc.createView(req.db, req.auth.userId, req.body) });
  } catch (err) { sendError(res, 'POST /api/mail/views', err); }
});

router.patch('/api/mail/views/:id', ...guard, async (req, res) => {
  try {
    res.json({ status: 'success', view: await svc.updateView(req.db, req.auth.userId, req.params.id, req.body) });
  } catch (err) { sendError(res, 'PATCH /api/mail/views/:id', err); }
});

router.delete('/api/mail/views/:id', ...guard, async (req, res) => {
  try {
    res.json({ status: 'success', ...(await svc.deleteView(req.db, req.auth.userId, req.params.id)) });
  } catch (err) { sendError(res, 'DELETE /api/mail/views/:id', err); }
});

// ─── POST /api/mail/messages/:id/case-link ───
router.post('/api/mail/messages/:id/case-link', ...guard, async (req, res) => {
  try {
    const out = await svc.caseLink(req.db, req.auth.userId, req.params.id, req.body);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'POST /api/mail/messages/:id/case-link', err); }
});

// ─── DELETE /api/mail/messages/:id/case-link ───  (A13X: the unlink)
router.delete('/api/mail/messages/:id/case-link', ...guard, async (req, res) => {
  try {
    const out = await svc.caseUnlink(req.db, req.auth.userId, req.params.id);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'DELETE /api/mail/messages/:id/case-link', err); }
});

// ─── Email attachments S3: file attachments to a case ───
router.post('/api/mail/attachments/preview', ...guard, async (req, res) => {
  try {
    const out = await filingComms.preview(req.db, req.auth.userId, req.body);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'POST /api/mail/attachments/preview', err); }
});

router.post('/api/mail/attachments/folders', ...guard, async (req, res) => {
  try {
    const out = await filingComms.caseFolders(req.db, req.auth.userId, req.body);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'POST /api/mail/attachments/folders', err); }
});

router.post('/api/mail/messages/:id/attachments/file', ...guard, async (req, res) => {
  try {
    const out = await filingComms.fileOne(req.db, req.auth.userId, req.params.id, req.body);
    res.json({ status: 'success', ...out });
  } catch (err) {
    // The second confirmation: the parts it is for travel with the refusal.
    if (err && err.status === 409 && Array.isArray(err.needs_confirmation)) {
      return res.status(409).json({ status: 'error', message: err.message, needs_confirmation: err.needs_confirmation });
    }
    sendError(res, 'POST /api/mail/messages/:id/attachments/file', err);
  }
});

router.post('/api/mail/attachments/notice', ...guard, async (req, res) => {
  try {
    const out = await filingComms.sendNotice(req.db, req.auth.userId, req.body);
    res.json({ status: 'success', ...out });
  } catch (err) { sendError(res, 'POST /api/mail/attachments/notice', err); }
});

// ─── GET /api/mail/messages/:id/related ───
router.get('/api/mail/messages/:id/related', ...guard, async (req, res) => {
  try {
    res.json({ status: 'success', ...(await svc.related(req.db, req.auth.userId, req.params.id)) });
  } catch (err) { sendError(res, 'GET /api/mail/messages/:id/related', err); }
});

// ─── GET /api/mail/first-seen?address= ───
router.get('/api/mail/first-seen', ...guard, async (req, res) => {
  try {
    res.json({ status: 'success', ...(await svc.firstSeen(req.db, req.auth.userId, (req.query || {}).address)) });
  } catch (err) { sendError(res, 'GET /api/mail/first-seen', err); }
});

// ─── /api/mail/image-senders ───  (per user; never another user's list)
router.get('/api/mail/image-senders', ...guard, async (req, res) => {
  try {
    res.json({ status: 'success', ...(await svc.listImageSenders(req.db, req.auth.userId)) });
  } catch (err) { sendError(res, 'GET /api/mail/image-senders', err); }
});

router.post('/api/mail/image-senders', ...guard, async (req, res) => {
  try {
    res.status(201).json({ status: 'success', ...(await svc.trustImageSender(req.db, req.auth.userId, req.body)) });
  } catch (err) { sendError(res, 'POST /api/mail/image-senders', err); }
});

router.delete('/api/mail/image-senders/:address', ...guard, async (req, res) => {
  try {
    res.json({ status: 'success', ...(await svc.untrustImageSender(req.db, req.auth.userId, req.params.address)) });
  } catch (err) { sendError(res, 'DELETE /api/mail/image-senders/:address', err); }
});


// ─────────────────────────────────────────────────────────────
// S3 — compose / reply
// ─────────────────────────────────────────────────────────────

/** admin_audit_log row for a send attempt (tool mail_send) — never the bodies or addresses. */
function auditSend(req, status, details, errorMessage = null) {
  auditAdminAction(req.db, {
    tool: 'mail_send',
    userId: req.auth.userId,
    username: req.auth.username ?? null,
    route: req.originalUrl,
    method: req.method,
    status,
    errorMessage,
    ip: req.headers['x-forwarded-for']?.split(',').shift() || req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'] || 'unknown',
    details,
  }).catch(err => console.error('[mail] send audit failed:', err.message));
}

// ─── GET /api/mail/identities ───
router.get('/api/mail/identities', ...guard, async function getMailIdentities(req, res) {
  try {
    res.json({ status: 'success', ...(await send.listIdentities(req.db, req.auth.userId)) });
  } catch (err) { sendError(res, 'GET /api/mail/identities', err); }
});

// ─── GET /api/mail/messages/:id/reply ───  ?all=1&mailbox_id=
router.get('/api/mail/messages/:id/reply', ...guard, async function getReplyDefaults(req, res) {
  try {
    res.json({ status: 'success', ...(await send.replyDefaults(req.db, req.auth.userId, req.params.id, req.query || {})) });
  } catch (err) { sendError(res, 'GET /api/mail/messages/:id/reply', err); }
});

/** The distinct document ids a body names (for the audit row — never the names), or []. */
function attachmentIdsOf(body) {
  if (!Array.isArray(body.attachments)) return [];
  return [...new Set(body.attachments.map(a => Number(a && typeof a === 'object' ? a.document_id : a)).filter(n => Number.isInteger(n) && n > 0))];
}

/**
 * The send route's idempotency release rule: a pre-dispatch refusal (any 4xx)
 * AND the pre-dispatch 502 of an attachment that could not be fetched —
 * nothing was sent either way, so the key may be retried as-is. Every other
 * 5xx may follow a message that went out and keeps the claim.
 */
function releaseBeforeDispatch(err) {
  return releaseOnRefusalOnly(err) || !!(err && err.code === 'ATTACHMENT_FETCH_FAILED');
}

// ─── POST /api/mail/send ───
router.post('/api/mail/send', ...guard, require('../services/sendGate').confirmClosed, async function sendMail(req, res) {
  const uid = req.auth.userId;
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const meta = {
    mailbox_id: Number(body.mailbox_id) || null,
    in_reply_to_message_fk: Number(body.in_reply_to_message_fk) || null,
    attachments: attachmentIdsOf(body),
  };
  try {
    // S0 rule: an SU acting through the bypass needs step-up on a WRITE.
    // Checked before anything is dispatched, so apiSend's prompt-and-retry
    // can never send twice.
    if (await mbx.isSuperuser(req.db, uid)
        && !(!stepupEnabled() || verifyElevationToken(req.headers['x-su-elevation'], uid, req.tenant))) {
      auditSend(req, 'rejected_no_elevation', meta);
      return res.status(401).json({
        error: 'Elevation required — confirm your password to send as a mailbox through superuser access.',
        code: 'elevation_required',
      });
    }
    // Opt-out WARNS a staff sender (ruling 2026-10-27): 409 code 'opted_out'
    // when any To/Cc/Bcc address is opted out, until the body carries
    // acknowledge_optout:true. Mail-hub mail is operational and an email
    // opt-out is marketing-only (YisraMail D18), so today this never refuses;
    // the gate stays for C7. Before the limiter and the idempotency
    // claim, so the confirm-and-resend is one send under the same key. The
    // body is validated here too (pure — a bad body is the same 400 it would
    // be below). Ask Casey's send card goes through the same confirm
    // (public/js/optoutAck.js; ruling 17).
    const parsed = send.validateSendBody(body);
    const gate = await optout.optoutGate(req.db, {
      channel: 'email', dest: [...parsed.to, ...parsed.cc, ...parsed.bcc], acknowledged: parsed.acknowledge_optout,
    });
    if (gate.refusal) {
      auditSend(req, 'refused_opted_out', meta);
      return res.status(gate.refusal.status).json(gate.refusal.body);
    }
    // Counted only once the caller may send: an SU's elevation prompt-and-retry
    // is one send, not two against the window.
    if (sendLimited(tenantKey(req, `u${uid}`))) {
      return res.status(429).json({ status: 'error', message: 'Too many sends from you in a few minutes — wait a little and try again.' });
    }
    const { value: out, replayed } = await idempotentRequest(req, 'mail.send',
      () => send.sendFromMailbox(req.db, uid, body.mailbox_id, body, { sentBy: sentByOf(req) }), { releaseOnError: releaseBeforeDispatch });
    // A replay sent nothing, so it is not audited as a send.
    if (replayed) return res.json({ status: 'success', ...out, replayed: true });
    auditSend(req, 'sent', {
      ...meta,
      email_log_id: out.email_log_id,
      provider_message_id: out.provider_message_id,
      recipients: out.recipients,
      append: out.append.appended ? `appended:${out.append.folder}` : out.append.reason,
      read_seed_job: out.read_seed.job_id,
      warnings: out.warnings.map(w => w.code),
      ...(gate.overridden.length ? optout.overrideAudit(gate.overridden) : {}),
    });
    res.json({ status: 'success', ...out });
  } catch (err) {
    if (sendIdempotencyError(res, err)) return;
    if (err && (err.status === 429 || err.status === 502)) {
      auditSend(req, err.status === 429 ? 'refused_budget' : 'send_failed', meta, err.message);
    }
    sendError(res, 'POST /api/mail/send', err);
  }
});

// ─────────────────────────────────────────────────────────────
// Scheduled sends (hub-send extras — mailboxScheduledSendService)
// ─────────────────────────────────────────────────────────────

// ─── POST /api/mail/send/schedule ───  the send body + send_at
router.post('/api/mail/send/schedule', ...guard, async function scheduleMail(req, res) {
  const uid = req.auth.userId;
  const raw = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  // send_at is the schedule's, not the send's: validateSendBody refuses unknown keys.
  const { send_at: sendAtRaw, ...body } = raw;
  const meta = {
    mailbox_id: Number(body.mailbox_id) || null,
    in_reply_to_message_fk: Number(body.in_reply_to_message_fk) || null,
    attachments: attachmentIdsOf(body),
    send_at: typeof sendAtRaw === 'string' ? sendAtRaw.slice(0, 40) : null,
  };
  try {
    // The same order as the send (its comments apply): the SU step-up first —
    // the schedule IS the write — then the body (+ send_at), the opt-out gate
    // (its answer travels with the job, so the send never asks again), the
    // limiter, then the service's identity / parent / case / documents checks.
    if (await mbx.isSuperuser(req.db, uid)
        && !(!stepupEnabled() || verifyElevationToken(req.headers['x-su-elevation'], uid, req.tenant))) {
      auditSend(req, 'rejected_no_elevation', meta);
      return res.status(401).json({
        error: 'Elevation required — confirm your password to schedule a send as a mailbox through superuser access.',
        code: 'elevation_required',
      });
    }
    const parsed = send.validateSendBody(body);
    const sendAt = sched.parseSendAt(sendAtRaw);
    const gate = await optout.optoutGate(req.db, {
      channel: 'email', dest: [...parsed.to, ...parsed.cc, ...parsed.bcc], acknowledged: parsed.acknowledge_optout,
    });
    if (gate.refusal) {
      auditSend(req, 'refused_opted_out', meta);
      return res.status(gate.refusal.status).json(gate.refusal.body);
    }
    // The firm is closed at that time: ask, and keep the answer with the job. Its own
    // header value, so a yes given to "send now" does not answer this.
    const whileClosed = String(req.get('X-Send-While-Closed') || '') === 'scheduled';
    const closed = whileClosed ? null : await closedRefusal(sendAt, { scheduled: true });
    if (closed) return res.status(409).json(closed);
    if (sendLimited(tenantKey(req, `u${uid}`))) {
      return res.status(429).json({ status: 'error', message: 'Too many sends from you in a few minutes — wait a little and try again.' });
    }
    // A create, not a send: the default release rule (a failed insert wrote nothing — unless the connection was lost after it went out; then the claim is kept, lib/requestIdempotency.js CREATES).
    const { value: out, replayed } = await idempotentRequest(req, 'mail.schedule',
      () => sched.scheduleSend(req.db, uid, body, { sendAt, acknowledgedOptout: parsed.acknowledge_optout, whileClosed }));
    if (replayed) return res.json({ status: 'success', ...out, replayed: true });
    auditSend(req, 'scheduled', {
      ...meta,
      job_id: out.job_id,
      send_at: out.send_at,
      recipients: out.recipients,
      ...(gate.overridden.length ? optout.overrideAudit(gate.overridden) : {}),
    });
    res.status(201).json({ status: 'success', ...out });
  } catch (err) {
    if (sendIdempotencyError(res, err)) return;
    sendError(res, 'POST /api/mail/send/schedule', err);
  }
});

// ─── GET /api/mail/send/scheduled ───  the caller's own
router.get('/api/mail/send/scheduled', ...guard, async function listScheduledMail(req, res) {
  try {
    res.json({ status: 'success', ...(await sched.listScheduled(req.db, req.auth.userId)) });
  } catch (err) { sendError(res, 'GET /api/mail/send/scheduled', err); }
});

// ─── DELETE /api/mail/send/scheduled/:id ───  cancel a pending one
router.delete('/api/mail/send/scheduled/:id', ...guard, async function cancelScheduledMail(req, res) {
  try {
    const out = await sched.cancelScheduled(req.db, req.auth.userId, req.params.id);
    auditSend(req, 'cancelled', { job_id: out.id });
    res.json({ status: 'success', ...out });
  } catch (err) {
    if (err && err.status === 409 && err.code) {
      return res.status(409).json({ status: 'error', message: err.message, code: err.code });
    }
    sendError(res, 'DELETE /api/mail/send/scheduled/:id', err);
  }
});

// Test hook (the lib/auth.superuser _resetRateLimits precedent): a fresh send
// limiter, so suites do not share one window across tests.
router._resetSendRateLimit = () => { sendLimited = makeLimiter(SEND_RATE_WINDOW_MS, SEND_RATE_MAX); };
router.SEND_RATE_MAX = SEND_RATE_MAX;

module.exports = router;
