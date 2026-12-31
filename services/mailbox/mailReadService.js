// services/mailbox/mailReadService.js
//
/**
 * Mail read service — mailbox-system arc, slice S2 (comms hub, Email tab)
 * services/mailbox/mailReadService.js
 *
 *   summary(db, userId)                      readable mailboxes (+ colour) + Inbox unread/total counts
 *   related(db, userId, messageId)           contacts the conversation's outside addresses belong
 *                                            to, with their client cases (open the file from mail),
 *                                            + the outside addresses no contact holds (add to client)
 *   firstSeen(db, userId, address)           the firm-local day of the earliest readable mail with
 *                                            that address (the add-to-client start-date default)
 *   listImageSenders / trustImageSender / untrustImageSender
 *                                            the caller's "always show images from" senders
 *   listMessages(db, userId, query)          the mixed-inbox list (keyset-paginated, NO bodies)
 *   getThread(db, userId, threadKey)         one thread, merged across readable mailboxes (bodies)
 *   getMessage(db, userId, id)               one message (bodies) — threadless mail
 *   setRead(db, userId, id, read)            the message's SHARED read state, idempotent
 *   markRead(db, userId, body)               bulk: {ids} or {all, mailbox_ids?, filters?}; the {ids}
 *                                            form also answers the ids it marked (A13X)
 *   countMarkRead(db, userId, body)          READ-ONLY twin of markRead {all}: the rows it would
 *                                            mark, from the same scope + predicates (A13X)
 *   listViews / createView / updateView / deleteView   inbox_views, caller-owned
 *   viewCounts(db, userId)                   unread per saved view (Inbox, the view's filters)
 *   caseLink(db, userId, id, body)           attach the message's log row to a case
 *   caseUnlink(db, userId, id)               take the message's log row OFF its case (A13X): the
 *                                            about-link only — the log row and the stamp stay
 *   loadVisible(db, userId, id)              the message's access check (ACCESS) — shared with
 *                                            emailAttachmentCommsService (Comms filing)
 *
 * Spec: ref/MAILBOX_SYSTEM_DESIGN.md §4.3 (read state), §4.4 (hub), D6, OQ1
 * (answered: group by the stored thread_key). HTTP layer: routes/api.mail.js.
 * Errors carry an HTTP `.status` (mailboxService.httpError).
 *
 * ── ACCESS (D6) ──────────────────────────────────────────────────────────────
 * Every read is scoped by mailboxService — listReadable for set queries,
 * getAccess for one message — never by channel_grants directly. A message is
 * visible iff its mailbox is readable (grant ∪ SU ∪ the attorney READ
 * bypass), OR (S3-R) it falls in the slice of a readable ALIAS box of its
 * mailbox (ALIAS SLICE below; the extension lives HERE, beside the
 * getAccess calls — getAccess itself stays pure per-mailbox grant
 * resolution). A message that exists but is not readable answers exactly
 * like one that does not exist (404) — no existence oracle on ids or thread
 * keys. A saved view NEVER grants: its mailbox_ids are intersected with the
 * readable set at read time, and rejected at write time when not readable.
 *
 * ── ALIAS SLICE (S3-R) ───────────────────────────────────────────────────────
 * A mailbox row with alias_of (a send-as address of the parent account —
 * mailboxService header, ALIAS BOXES) stores nothing itself; a can_read
 * grant on it reads the alias's SLICE of the PARENT box: rows the Gmail
 * filter labelled for it (alias_label — a bound MEMBER OF, the SENT_WHERE
 * precedent; catches Bcc and list mail) or carrying the alias address in
 * From/To/Cc (the firstSeen pattern: LIKE narrows, a REGEXP pins the address
 * between delimiters). in_inbox NEVER applies to a slice — live, the Gmail
 * filters label-and-archive, so every it@ row has in_inbox 0. Within the
 * slice the alias's OWN mail — its address is the From — is its Sent and
 * everything else its Inbox (ALIAS_SENT_WHERE / ALIAS_INBOX_WHERE /
 * placeInSlice; review 2026-10-12). Not the \Sent label: every send-as
 * address of the account is \Sent to Gmail, so the automations@ → it@
 * digests (and stuart@ → it@ notes) are \Sent copies that are INCOMING mail
 * to it@ — the S3.2 "own mail is judged against the identity" rule, applied
 * to placement. Rows served through a slice are RE-TAGGED with the
 * alias box's id (the list SELECTs it; getThread retags in JS), so the
 * pane's box chip, colour and part-fetch URL resolve against the box the
 * caller actually reads; the DB rows keep the parent id, and case-link /
 * log stamps ride those real ids. An alias whose PARENT is in the same
 * query scope contributes no branch of its own (branchPlan — the parent
 * branch already lists every slice row; a second branch would duplicate
 * them), and two slices of one parent can overlap, so the list de-dupes by
 * row id after the merge.
 *
 * ── BODIES ───────────────────────────────────────────────────────────────────
 * body_html / body_text leave this module ONLY from getThread / getMessage —
 * never from the list. body_html is attacker-controlled mail; the client
 * renders it sanitized inside an empty-sandbox srcdoc iframe
 * (public/js/mailRender.js). Nothing here interprets it.
 *
 * ── READ STATE (§4.3) ────────────────────────────────────────────────────────
 * SHARED (Fred, 2026-12-30): a message is read or unread for everyone who can
 * see it, in every mailbox. The state is the mail_read_state row whose user is
 * SHARED_READER (lib/mailReadState.js; present = read) — every query below that
 * decides unread binds it, never the caller. Marking read (writeRead) writes
 * that row AND the reader's own row (read_at = now) in one transaction; Mark
 * unread deletes the shared row only. The readers' own rows are history: they
 * decide nothing and feed the reader's "Read by" line (readByFor). WHO may mark
 * is unchanged — read access to the mailbox. Two stored copies of one email are
 * two messages here: marking one leaves the other (the pane marks every copy it
 * shows, i.e. every copy the reader can read). The server's \Seen is never
 * written. Writes are idempotent.
 *
 * ── THE LIST (keyset) ────────────────────────────────────────────────────────
 * One statement: a UNION ALL of one branch per mailbox in scope, each a
 * backward walk of idx_mail_messages_mailbox_inbox_date (mailbox_id,
 * in_inbox, date [, id]) for the Inbox or idx_mail_messages_mailbox_date
 * (mailbox_id, date [, id]) for All folders — InnoDB appends the PK; FORCE
 * INDEX, see the branch — stopping at its own LIMIT, merged and cut again. No
 * OFFSET: the cursor is the last row's (date, id). NULL dates (no Date header
 * AND no INTERNALDATE — the worker almost never stores one) sort last, as
 * they do in the index walked backwards. Default scope is the Inbox (below);
 * `all_folders` adds Sent etc. (the thread view always merges every folder).
 *
 * ── INBOX / SENT (S2-L, design OQ5) ─────────────────────────────────────────
 * "Inbox" is the generated column mail_messages.in_inbox: folder INBOX, OR
 * the row's Gmail label snapshot (gmail_labels) holds \Inbox. A Gmail
 * mailbox polling [Gmail]/All Mail (one folder, no INBOX) gets its Inbox from
 * the label; every other row — SiteGround, rows stored before S2-L — from its
 * folder, as before. The folder half is OR'ed in for labelled rows too:
 * Gmail is reported to leave the selected folder's own label out, and a row
 * stored from INBOX is in the Inbox whatever its snapshot says. Labels are a
 * snapshot taken at ingest: mail archived in Gmail afterwards stays in the
 * Inbox here until a refresh (POST /api/mailboxes/:id/labels/snapshot; sync
 * is S4). Every Inbox-scoped read — the list, summary(), viewCounts(),
 * markRead {all} — goes through in_inbox, walking
 * idx_mail_messages_mailbox_inbox_date (mailbox_id, in_inbox, date). A
 * labelled row is a SENT copy when its snapshot holds \Sent (placeOf); a
 * labelled row in neither is "Archived" — shown under All folders only.
 *
 * ── SENT SCOPE (S3, ruling 2026-10-11) ──────────────────────────────────────
 * The hub's third scope (Inbox | Sent | All folders) is the filter
 * `sent_only`: a row whose Gmail snapshot holds \Sent, OR whose folder's last
 * path segment is a Sent folder's name (SENT_FOLDER_SQL_RE: Sent / Sent Items /
 * Sent Messages / Sent Mail — "INBOX.Sent" on SiteGround). The folder half
 * also catches a Gmail row fetched from [Gmail]/Sent Mail (the selected
 * folder's own label is left out). ONE fragment (SENT_WHERE) shared by the
 * list and mark-all like every scope predicate; the label is a BOUND
 * parameter (`? MEMBER OF (gmail_labels)`), so no backslash ever sits in the
 * SQL text. It walks idx_mail_messages_mailbox_date like All folders.
 * sent_only + all_folders is a 400 (one scope at a time); a saved view that
 * scopes to Sent gets no unread count (viewCounts).
 *
 * ── CASE LINK ────────────────────────────────────────────────────────────────
 * Reuses the about-link machinery (logService.setLogAbout, about_type 'case')
 * on the message's log row. A message with no stamped log_id first looks for
 * a log row that ALREADY carries this email: a copy's stamp, else any ingest
 * source's execution row keyed by the RFC Message-ID or by a provider id —
 * `gmail-firm` (the retired Apps Script, then the Workspace box itself until
 * dedup-A, 2026-11-20) logged Workspace mail under Gmail's id, which the
 * worker stores as provider_id (design §2: no cross-source dedupe exists
 * anywhere else). Only when none
 * exists is a log row created, via logService.createLogEntry in the shape the
 * email pipeline writes (type/link 'email', the other party, From/To/Subject/
 * Message), dated when the mail was sent (never later than it was stored — a
 * Date header is sender-supplied) — the two-tier valve opening for one
 * message. Refused (409) while another writer may still log it: the ingest
 * worker's own emission (its stamp would lose the race and the pipeline's row
 * would orphan), or — for a store-only folder — STORE_ONLY_GRACE_MIN after
 * the worker stored it, the window in which another mailbox or source can
 * still log the same email.
 *
 * UNLINK (A13X, 2026-11-16): caseUnlink resolves the log row with the SAME
 * lookups in the same order (existingLogId — shared, never a second copy) and
 * clears the about-link (setLogAbout about_type null). It creates nothing,
 * deletes nothing and writes no stamp: the log row stays on the firm log
 * under its link (the other party) and the message keeps its stamp; only the
 * case about-link goes. A message with no log row, or a log row that is not
 * about a case, is a 409 that says which — so a repeat is a refusal, never a
 * second write.
 *
 * NO MODULE-SCOPE STATE (design §2): every call reads the DB.
 */

'use strict';

const mbx = require('../mailboxService');
const logService = require('../logService');
const { scrub } = require('../../lib/accountMailScrub');
const { inferDirection, firmDomains } = require('../emailIngestService');
const { emitText, folderConfig } = require('./mailboxIngestService');
const { escapeLike } = require('../../lib/escapeLike');
const { withTransaction, retryOnDeadlock } = require('../../lib/withTransaction');
const { utcToLocal } = require('../timezoneService');
const mailboxColor = require('../../public/js/mailboxColor');

const { httpError } = mbx;
const { SHARED_READER } = require('../../lib/mailReadState');
const commTags = require('../commTagService');

const PAGE_DEFAULT = 50;
const PAGE_MAX = 100;
const THREAD_MAX = 100;
const BULK_READ_MAX = 500;
const READ_WRITE_CHUNK = 500;            // messages per writeRead transaction
const VIEWS_MAX = 50;
const VIEW_IDS_MAX = 50;
const Q_MAX = 200;
const LOG_MESSAGE_SOFT_CAP = 50000; // emailIngestService._bodyForLog
// Case-link on a store-only folder waits this long after the worker stored the
// message: another mailbox (or source) logging the same email gets a poll or
// two to do it first, plus margin.
const STORE_ONLY_GRACE_MIN = 10;
const RELATED_ADDR_MAX = 50;             // outside addresses looked up per conversation
const RELATED_CASES_PER_CONTACT = 10;
const CLIENT_RELATIONS = Object.freeze(['Primary', 'Secondary']); // case_relate types that make a "client file"
const STAGE_RANK = Object.freeze({ Open: 0, Pending: 1, Filed: 2, Concluded: 3, Closed: 4 });
// Addresses nobody files under a client: the related strip never offers to
// add them (they still never match a contact). Local part only, exact words.
const AUTOMATED_RE = /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster|bounces?|notifications?)(?:[+._-][^@]*)?@/i;
// client_only checks the sender + the first N To/Cc addresses (in that order).
const CLIENT_FILTER_RECIPIENTS = 5;

// The saved-view filter vocabulary (inbox_views.filters) = the list's query
// filters. Unknown keys are refused on write and ignored on read.
const FILTER_KEYS = Object.freeze({
  unread_only: 'bool',
  has_case: 'bool',
  no_case: 'bool',
  client_only: 'bool',
  has_files: 'bool',
  not_filed: 'bool',           // email attachments S3: has files, none filed yet (FILED below)
  all_folders: 'bool',
  sent_only: 'bool',           // S3: the Sent scope (SENT SCOPE above)
  tag_id: 'id',                // T2: the conversation carries this tag (services/commTagService.js)
  from_domain: 'domain',
  q: 'text',
});
const BOOL_FILTERS = Object.freeze(Object.keys(FILTER_KEYS).filter(k => FILTER_KEYS[k] === 'bool'));

const DOMAIN_RE = /^(?=.{1,128}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const CASE_ID_RE = /^[A-Za-z0-9_-]{1,20}$/;
const CURSOR_RE = /^(\d{1,15}|n)\.(\d{1,19})$/;
const EMAIL_IN_RE = /[^\s<>,;:"()[\]\\]+@[^\s<>,;:"()[\]\\]+\.[^\s<>,;:"()[\]\\]+/g;


// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function has(obj, k) {
  return Object.prototype.hasOwnProperty.call(obj, k);
}

function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch (_) { return null; }
}

function toId(v, label) {
  const s = typeof v === 'number' ? String(v) : String(v == null ? '' : v).trim();
  if (!/^\d+$/.test(s) || Number(s) <= 0 || !Number.isSafeInteger(Number(s))) {
    throw httpError(400, `${label} must be a positive integer`);
  }
  return Number(s);
}

/** Query-string / JSON boolean: true/false/1/0/'true'/'false'/'1'/'0'/'' (false). */
function toFlag(v, label) {
  if (v === undefined || v === null || v === '' || v === false || v === 0 || v === '0' || v === 'false') return false;
  if (v === true || v === 1 || v === '1' || v === 'true') return true;
  throw httpError(400, `${label} must be true or false`);
}

/** Strict JSON boolean (views). */
function toBool(v, label) {
  if (v === true || v === 1) return true;
  if (v === false || v === 0) return false;
  throw httpError(400, `${label} must be a boolean`);
}

function cleanDomain(v, label = 'from_domain') {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw httpError(400, `${label} must be a string`);
  const d = v.trim().replace(/^@/, '').toLowerCase();
  if (!d) return null;
  if (!DOMAIN_RE.test(d)) throw httpError(400, `${label} must be a domain like example.com`);
  return d;
}

function cleanQ(v, label = 'q') {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw httpError(400, `${label} must be a string`);
  const q = v.trim();
  if (!q) return null;
  if (q.length > Q_MAX) throw httpError(400, `${label} must be at most ${Q_MAX} characters`);
  return q;
}

/** "1,2,3" | [1,2,3] → unique positive ints (or null when absent/empty). */
function idList(v, label, max) {
  if (v === undefined || v === null || v === '') return null;
  const raw = Array.isArray(v) ? v : String(v).split(',');
  const out = [];
  for (const x of raw) {
    if (typeof x === 'string' && x.trim() === '') continue;
    const id = toId(x, label);
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > max) throw httpError(400, `${label} allows at most ${max} ids`);
  return out;
}

/** Cursor = "<epoch ms>.<id>" or "n.<id>" (the NULL-date tail). */
function parseCursor(v) {
  if (v === undefined || v === null || v === '') return null;
  const m = CURSOR_RE.exec(String(v));
  if (!m) throw httpError(400, 'cursor is malformed — pass back next_cursor unchanged');
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) throw httpError(400, 'cursor is malformed — pass back next_cursor unchanged');
  if (m[1] === 'n') return { date: null, id };
  const d = new Date(Number(m[1]));
  if (Number.isNaN(d.getTime())) throw httpError(400, 'cursor is malformed — pass back next_cursor unchanged');
  return { date: d, id };
}

function toDate(v) {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(typeof v === 'string' && !/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? `${v.replace(' ', 'T')}Z` : v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** A DATETIME param in UTC, independent of the pool's timezone option. */
function sqlUtc(d) {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function cursorOf(row) {
  const d = toDate(row.date);
  return `${d ? d.getTime() : 'n'}.${row.id}`;
}

/** Display-form address list → bare lowercase emails, in order. */
function emailsIn(s) {
  if (!s) return [];
  return (String(s).match(EMAIL_IN_RE) || []).map(e => e.toLowerCase());
}

/**
 * The sender's bare address from a display From. The <angle> address wins:
 * a display name can itself look like an address ("x@y.com via List
 * <list@z.org>"), and the angle part is the one the mail was sent as.
 */
function senderOf(fromAddr) {
  if (!fromAddr) return null;
  const angle = /<([^<>]+)>\s*$/.exec(String(fromAddr));
  const inAngle = angle ? emailsIn(angle[1])[0] : null;
  return inAngle || emailsIn(fromAddr)[0] || null;
}

/**
 * Display-form address list → [{email, name}] in order. Commas inside a
 * quoted name ("Doe, Jane" <jane@x>) or an <angle> part do not split; the
 * <angle> address wins over the name (senderOf's rule); a bare address has
 * name null. Segments with no address are dropped.
 */
function addressList(s) {
  if (!s) return [];
  const str = String(s);
  const segs = [];
  let cur = '';
  let quoted = false;
  let angle = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quoted && ch === '\\' && i + 1 < str.length) { cur += ch + str[++i]; continue; }
    if (ch === '"' && !angle) quoted = !quoted;
    else if (!quoted && ch === '<') angle = true;
    else if (!quoted && ch === '>') angle = false;
    if (ch === ',' && !quoted && !angle) { segs.push(cur); cur = ''; continue; }
    cur += ch;
  }
  segs.push(cur);
  const out = [];
  for (const seg of segs) {
    const a = /<([^<>]*)>\s*$/.exec(seg);
    const email = a ? emailsIn(a[1])[0] : emailsIn(seg)[0];
    if (!email) continue;
    let name = a ? seg.slice(0, a.index).trim() : '';
    if (/^".*"$/.test(name)) name = name.slice(1, -1).replace(/\\(.)/g, '$1').trim();
    out.push({ email, name: name && name.toLowerCase() !== email ? name : null });
  }
  return out;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * An address on a firm domain (firmDomains(): the email_domains setting — for
 * the implicit tenant it defaults to 4lsg.com; for any other tenant with no
 * setting it is EMPTY, and the pattern's empty alternation then matches no
 * address (checked on MySQL 8.4) — or a subdomain of one) as a MySQL REGEXP:
 * the firm's own staff are no client's address for the client filter, the
 * same rule related() applies in JS. Read per call (the setting is live).
 */
function firmAddressPattern() {
  return `@([^@]*[.])?(${[...firmDomains()].map(escapeRe).join('|')})$`;
}

function attachmentParts(v) {
  const list = parseJson(v);
  if (!Array.isArray(list)) return [];
  return list.filter(a => a && a.part != null).map(a => ({
    part: String(a.part),
    filename: a.filename == null ? null : String(a.filename),
    size: a.size == null ? null : Number(a.size),
    mime: a.mime == null ? null : String(a.mime).toLowerCase(),
    cid: a.cid == null || a.cid === '' ? null : String(a.cid),
  }));
}

/*
 * INLINE vs ATTACHED. A part is INLINE — drawn inside the HTML body, not
 * listed as a file — only when it is an image that the body actually
 * references as `cid:<Content-ID>` (RFC 2392: the URL is the URL-encoded
 * Content-ID; mailRender.cidKey reads it the same way). Having a Content-ID
 * is NOT enough: Gmail gives EVERY attachment one (X-Attachment-Id), so the
 * old "has a cid = inline" rule hid every Gmail PDF from the list count and
 * the thread. The stored structure carries no disposition (and Apple Mail
 * marks plain PDFs `inline` anyway), so the body reference is the test.
 */
const CID_REF_RE = /cid:([^\s"'()<>]+)/gi;

/** Lowercased Content-IDs the HTML references as cid: URLs. */
function referencedCids(html) {
  const out = new Set();
  if (html == null || html === '') return out;
  for (const m of String(html).matchAll(CID_REF_RE)) {
    let k = m[1];
    try { k = decodeURIComponent(k); } catch (_) { /* keep it as written */ }
    out.add(k.replace(/^<|>$/g, '').toLowerCase());
  }
  return out;
}

/** attachmentParts() rows + `inline` (see INLINE vs ATTACHED). */
function markInline(parts, html) {
  const refs = parts.some(p => p.cid) ? referencedCids(html) : new Set();
  return parts.map(p => ({
    ...p,
    inline: !!(p.cid && p.mime && p.mime.startsWith('image/') && refs.has(p.cid.replace(/^<|>$/g, '').toLowerCase())),
  }));
}

function caseOf(r) {
  if (r.case_id == null) return null;
  return { case_id: r.case_id, case_number: r.case_number_full || r.case_number || null };
}

const SENT_LABEL = '\\Sent';

/** gmail_labels (parsed JSON or text) → array of strings, or null (not Gmail / pre-S2-L). */
function labelsOf(v) {
  const l = parseJson(v);
  return Array.isArray(l) ? l.map(String) : null;
}

/**
 * Where a row sits, for the API (INBOX / SENT in the header):
 *   in_inbox  the generated column — the ONE definition of the Inbox
 *   sent      its Gmail snapshot holds \Sent (false when it has no snapshot:
 *             a SiteGround Sent row is named by its folder instead)
 *   place     the location tag the pane prints, null when in the Inbox:
 *             labelled → 'Sent' | 'Archived'; unlabelled → its folder name
 */
function placeOf(r) {
  const inInbox = !!Number(r.in_inbox);
  const labels = labelsOf(r.gmail_labels);
  if (!labels) return { in_inbox: inInbox, sent: false, place: inInbox ? null : (r.folder || null) };
  const sent = labels.includes(SENT_LABEL);
  return { in_inbox: inInbox, sent, place: sent ? 'Sent' : (inInbox ? null : 'Archived') };
}

/** Readable mailboxes as Map(id → row). */
async function readableScope(db, userId) {
  const rows = await mbx.listReadable(db, userId, 'mailbox');
  return new Map(rows.map(r => [Number(r.id), r]));
}


// ─────────────────────────────────────────────────────────────────────────────
// Shared SQL
// ─────────────────────────────────────────────────────────────────────────────

// unread / case come from the message's shared read state (the ? is always
// SHARED_READER — READ STATE, header) and the log row's about-link. The
// about-link join copies logService.getLogEntry's (gated on
// log_about_type in ON, PK probes).
const JOINS = `
  LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id
  LEFT JOIN log l ON l.log_id = m.log_id
  LEFT JOIN cases c ON l.log_about_type = 'case' AND c.case_id = l.log_about_id`;

// NEVER add body_text / body_html here: this is the list projection.
// ALIAS_LIST_COLS is the same projection with the ALIAS id bound in place of
// the row's own mailbox_id (ALIAS SLICE re-tag); built by replacement so the
// two can never drift. m.message_id (S2P) is the copy-merge key — an indexed
// column, the walk is unchanged; log_live says the stamped log row still
// exists (a stamp whose row was deleted is no longer "logged").
const LIST_COLS = `m.id, m.mailbox_id, m.folder, m.gmail_labels, m.in_inbox, m.message_id, m.thread_key, m.from_addr, m.to_addrs, m.cc_addrs,
  m.subject, m.date, m.snippet, m.attachments, m.log_id,
  (rs.message_fk IS NULL) AS unread, (l.log_id IS NOT NULL) AS log_live,
  c.case_id AS case_id, c.case_number AS case_number, c.case_number_full AS case_number_full`;

const FULL_COLS = `m.id, m.mailbox_id, m.folder, m.uid, m.gmail_labels, m.in_inbox, m.message_id, m.in_reply_to, m.thread_key, m.provider_id,
  m.from_addr, m.to_addrs, m.cc_addrs, m.subject, m.date, m.snippet, m.body_text, m.body_html,
  m.attachments, m.flags, m.log_id,
  (rs.message_fk IS NULL) AS unread, (l.log_id IS NOT NULL) AS log_live,
  c.case_id AS case_id, c.case_number AS case_number, c.case_number_full AS case_number_full`;

const ALIAS_LIST_COLS = LIST_COLS.replace('m.mailbox_id', '? AS mailbox_id');


// ─────────────────────────────────────────────────────────────────────────────
// Log status (S2P) — the two-tier record, made visible per message
// ─────────────────────────────────────────────────────────────────────────────
//
// Every thread / message response (and every list row, for its case chip and
// merged-copy primary) carries log_status:
//   { state, case?: {case_id, case_number}, log_id?, via?: 'stamped'|'copy'|'source' }
//
// Resolution order per copy (design: S2P worker prompt §A):
//   1. a LIVE log row — the row's own stamp ('stamped'), a copy's stamp
//      ('copy'), or another source's email_ingest_executions row ('source' —
//      the same keys caseLink's priorLogId reads, READ-ONLY here);
//      state = 'case' when that log row's about-link is a case, else 'logged'.
//   2. 'pending'  — the worker may still emit it (emissionPending, unchanged).
//   3. the execution VERDICT — 'firm_to_firm' / 'suppressed' /
//      'pipeline_error' (EXEC_STATE); a 'duplicate' or 'logged' row without a
//      live log row falls through. Several verdict rows → the latest (max id).
//   4. folderEmits ? 'history' : 'store_only'.
//
// Batched: ONE store-wide twin query (copies + their stamps + provider ids),
// ONE executions query (all keys), ONE mailbox-config fetch — never a
// per-message loop. The keyset branches are untouched; this runs on the cut
// page / the fetched thread only. NO WRITES — only caseLink writes.
//
// A.4 (known, deliberate): the has_case / no_case FILTERS and viewCounts
// still read the stamped log_id only — an unbridged message can show a case
// chip here and still match "Not on a case". The one-time bridge UPDATE is a
// retirement-checklist item, not this slice's (window rule).

const EXEC_STATE = Object.freeze({
  skipped_firm_to_firm: 'firm_to_firm',
  skipped_suppression: 'suppressed',
  error: 'pipeline_error',
  validation_failed: 'pipeline_error',
  auth_failed: 'pipeline_error',
});

/** Merged-copy display precedence (A.3): lower index wins. */
const LOG_STATUS_RANK = Object.freeze([
  'case', 'logged', 'pending', 'firm_to_firm', 'suppressed', 'pipeline_error', 'history', 'store_only',
]);
const statusRank = (s) => {
  const i = LOG_STATUS_RANK.indexOf(s && s.state);
  return i === -1 ? LOG_STATUS_RANK.length : i;
};

const TWIN_COLS = `m.id, m.mailbox_id, m.folder, m.uid, m.message_id, m.provider_id, m.log_id,
  (l.log_id IS NOT NULL) AS log_live,
  c.case_id AS case_id, c.case_number AS case_number, c.case_number_full AS case_number_full`;

/**
 * Batch log-status resolution for RAW db rows (REAL storage mailbox ids —
 * compute before any alias re-tag, or map the alias back to its parent).
 * Rows carry: id, mailbox_id, folder, message_id, log_id, log_live, case_*;
 * uid / provider_id ride the twin fetch when the row itself lacks them.
 * @returns {Map<number, object>} row id → log_status
 */
async function logStatusFor(db, rows) {
  const out = new Map();
  if (!rows.length) return out;
  const mids = [...new Set(rows.map(r => r.message_id).filter(Boolean).map(String))];
  const ids = rows.map(r => Number(r.id));

  // 1. Twins: every stored copy of these emails (store-wide — a stamp or a
  //    provider id in an unreadable box still bridges), plus the rows
  //    themselves (uid / provider_id for the rows the list projection trims).
  const twinWhere = mids.length ? 'm.id IN (?) OR m.message_id IN (?)' : 'm.id IN (?)';
  const twinParams = mids.length ? [ids, mids] : [ids];
  const [twins] = await db.query(
    `SELECT ${TWIN_COLS} FROM mail_messages m
       LEFT JOIN log l ON l.log_id = m.log_id
       LEFT JOIN cases c ON l.log_about_type = 'case' AND c.case_id = l.log_about_id
      WHERE ${twinWhere}`,
    twinParams
  );
  const twinById = new Map(twins.map(t => [Number(t.id), t]));
  const twinsByMid = new Map();
  for (const t of twins) {
    if (!t.message_id) continue;
    const k = String(t.message_id).toLowerCase();
    if (!twinsByMid.has(k)) twinsByMid.set(k, []);
    twinsByMid.get(k).push(t);
  }

  // 2. Executions, by every key an email answers to: the RFC id bare and
  //    bracketed, and every provider id its copies hold (priorLogId's keys).
  const keys = new Set();
  for (const mid of mids) { keys.add(mid); keys.add(`<${mid}>`); }
  for (const t of twins) if (t.provider_id) keys.add(String(t.provider_id));
  for (const r of rows) if (r.provider_id) keys.add(String(r.provider_id));
  let execs = [];
  if (keys.size) {
    const [erows] = await db.query(
      `SELECT e.id, e.message_id, e.status, e.log_id,
              (l.log_id IS NOT NULL) AS log_live,
              c.case_id AS case_id, c.case_number AS case_number, c.case_number_full AS case_number_full
         FROM email_ingest_executions e
         LEFT JOIN log l ON l.log_id = e.log_id
         LEFT JOIN cases c ON l.log_about_type = 'case' AND c.case_id = l.log_about_id
        WHERE e.message_id IN (?)
        ORDER BY e.id ASC`,
      [[...keys]]
    );
    execs = erows;
  }
  const execsByKey = new Map();
  for (const e of execs) {
    const k = String(e.message_id).toLowerCase();
    if (!execsByKey.has(k)) execsByKey.set(k, []);
    execsByKey.get(k).push(e);
  }

  // 3. Mailbox config (pending / history / store_only need the cursor).
  const mbIds = [...new Set(rows.map(r => Number(r.mailbox_id)))];
  const [mbs] = await db.query(
    'SELECT id, ingest_enabled, ingest_folders, ingest_state FROM mailboxes WHERE id IN (?)', [mbIds]
  );
  const mbById = new Map(mbs.map(b => [Number(b.id), b]));

  for (const r of rows) {
    const self = twinById.get(Number(r.id)) || r;
    const mid = r.message_id ? String(r.message_id).toLowerCase() : null;
    const myTwins = mid ? (twinsByMid.get(mid) || []) : [self];
    // Every key THIS email answers to (its own copies' provider ids only).
    const myKeys = [];
    if (mid) myKeys.push(mid, `<${mid}>`);
    for (const t of myTwins) if (t.provider_id) myKeys.push(String(t.provider_id).toLowerCase());
    if (self.provider_id) myKeys.push(String(self.provider_id).toLowerCase());
    const myExecs = [...new Set(myKeys)].flatMap(k => execsByKey.get(k) || []).sort((a, b) => a.id - b.id);

    // 1. a live log row: own stamp, a copy's stamp, another source's row
    let st = null;
    if (r.log_id != null && Number(r.log_live)) {
      st = { state: r.case_id != null ? 'case' : 'logged', log_id: Number(r.log_id), via: 'stamped', case: caseOf(r) };
    }
    if (!st) {
      const cp = myTwins.find(t => Number(t.id) !== Number(r.id) && t.log_id != null && Number(t.log_live));
      if (cp) st = { state: cp.case_id != null ? 'case' : 'logged', log_id: Number(cp.log_id), via: 'copy', case: caseOf(cp) };
    }
    if (!st) {
      const ex = myExecs.find(e => e.log_id != null && Number(e.log_live));
      if (ex) st = { state: ex.case_id != null ? 'case' : 'logged', log_id: Number(ex.log_id), via: 'source', case: caseOf(ex) };
    }
    // 2. pending — the worker may still emit it
    const mb = mbById.get(Number(r.mailbox_id));
    if (!st && mb && emissionPending(mb, { folder: r.folder, uid: self.uid !== undefined ? self.uid : null })) {
      st = { state: 'pending' };
    }
    // 3. the execution verdict (latest mapped row wins; duplicates fall through)
    if (!st) {
      const verdicts = myExecs.filter(e => EXEC_STATE[e.status]);
      if (verdicts.length) st = { state: EXEC_STATE[verdicts[verdicts.length - 1].status] };
    }
    // 4. history / store_only
    if (!st) st = { state: mb && folderEmits(mb, r.folder) ? 'history' : 'store_only' };
    if (!st.case) delete st.case;
    out.set(Number(r.id), st);
  }
  return out;
}

/**
 * Sent-by attribution + the Case field's link state (S2P, mail_sends — F/G).
 * One query per thread: rows matched by the send's own keys (message_id or
 * provider_id — the read-seed job's keys); several rows on one message → the
 * latest sent_at wins (ties: higher id). READ-only; visible to any reader.
 * @returns {Map<string, object>} key (lowercased mid / provider id) → send row
 */
async function sentByFor(db, rows) {
  const out = new Map();
  const mids = [...new Set(rows.map(r => r.message_id).filter(Boolean).map(String))];
  const pids = [...new Set(rows.map(r => r.provider_id).filter(Boolean).map(String))];
  if (!mids.length && !pids.length) return out;
  const conds = [];
  const params = [];
  if (mids.length) { conds.push('s.message_id IN (?)'); params.push(mids); }
  if (pids.length) { conds.push('s.provider_id IN (?)'); params.push(pids); }
  const [sends] = await db.query(
    `SELECT s.id, s.user, s.message_id, s.provider_id, s.case_id, s.case_link_state, s.case_log_id, s.sent_at,
            u.user_name, c.case_number, c.case_number_full
       FROM mail_sends s
       LEFT JOIN users u ON u.user = s.user
       LEFT JOIN cases c ON c.case_id = s.case_id
      WHERE ${conds.join(' OR ')}`,
    params
  );
  const better = (a, b) => {
    if (!a) return b;
    const at = toDate(a.sent_at); const bt = toDate(b.sent_at);
    const am = at ? at.getTime() : 0; const bm = bt ? bt.getTime() : 0;
    return bm > am || (bm === am && Number(b.id) > Number(a.id)) ? b : a;
  };
  for (const s of sends) {
    for (const k of [s.message_id, s.provider_id]) {
      if (!k) continue;
      const key = String(k).toLowerCase();
      out.set(key, better(out.get(key), s));
    }
  }
  return out;
}

/**
 * "Read by" for the reader view (READ STATE, header): of the READ rows given,
 * who last marked each read — the own row with the newest read_at (a tie: the
 * higher user id). The page marks only what is unread, so that is who cleared
 * it, not everyone who has looked at it since. A message whose shared row is gone gets no entry. The name is null
 * when that user row is deleted, or when only the shared row is there; `at` is
 * then all there is to say. One query, by message (idx_mail_read_state_message).
 * @returns {Map<number, {user:number|null, initials:string|null, name:string|null, at:Date}>}
 */
async function readByFor(db, rows) {
  const out = new Map();
  const ids = rows.filter(r => !Number(r.unread)).map(r => Number(r.id));
  if (!ids.length) return out;
  const [marks] = await db.query(
    `SELECT rs.message_fk, rs.user, rs.read_at, u.user_name, u.user_initials
       FROM mail_read_state rs
       LEFT JOIN users u ON u.user = rs.user
      WHERE rs.message_fk IN (?)`,
    [ids]
  );
  const shared = new Map();
  const last = new Map();
  const time = (r) => { const d = toDate(r.read_at); return d ? d.getTime() : 0; };
  for (const r of marks) {
    const id = Number(r.message_fk);
    if (Number(r.user) === SHARED_READER) { shared.set(id, r); continue; }
    const p = last.get(id);
    if (!p || time(r) > time(p) || (time(r) === time(p) && Number(r.user) > Number(p.user))) last.set(id, r);
  }
  for (const [id, s] of shared) {
    const own = last.get(id);
    const text = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim());
    out.set(id, own
      ? { user: Number(own.user), initials: text(own.user_initials), name: text(own.user_name), at: toDate(own.read_at) }
      : { user: null, initials: null, name: null, at: toDate(s.read_at) });
  }
  return out;
}

/** The merged email's "Read by": none while any copy is unread, else the newest of its copies'. */
function readByOf(copies) {
  if (copies.some(c => c.unread)) return null;
  return copies.map(c => c.read_by).filter(Boolean)
    .reduce((a, b) => (a && a.at >= b.at ? a : b), null);
}

/** Attach sent_by (+ sent_link while a Case-field link is in flight / failed) to shaped messages. */
function attachSentBy(messages, sendMap) {
  for (const m of messages) {
    const keys = [m.message_id, m.provider_id].filter(Boolean).map(k => String(k).toLowerCase());
    let s = null;
    for (const k of keys) { const hit = sendMap.get(k); if (hit && (!s || hit === s || Number(hit.id) > Number(s.id))) s = hit; }
    if (!s) continue;
    m.sent_by = { user: Number(s.user), name: s.user_name || null };
    if (s.case_id != null && s.case_link_state) {
      m.sent_link = {
        state: String(s.case_link_state),
        case: { case_id: s.case_id, case_number: s.case_number_full || s.case_number || null },
      };
    }
  }
  return messages;
}


// ─────────────────────────────────────────────────────────────────────────────
// Sync freshness (S2P §C) — derived from the worker's cursors, read-only
// ─────────────────────────────────────────────────────────────────────────────

const SYNC_STALE_MIN = 15; // three missed 5-minute ticks

/**
 * One box's sync line from its ingest config + cursor state. ONLY folders
 * listed in ingest_folders count — live box 2 still holds INBOX / Sent Mail
 * cursor entries that are no longer polled and must be ignored. The worker's
 * keys (checked_at / last_error / last_error_at — mailboxIngestService
 * "Per-folder state bookkeeping") are read, never written.
 *   checked_at  the OLDEST checked_at across polled folders (null = never)
 *   stale       no successful check for SYNC_STALE_MIN minutes
 *   failing     a failure newer than the folder's last good check
 *   error_at    the newest such failure's time
 *   error       its text — SU only (the caller passes su)
 * Returns null for a box that polls nothing (retired / ingest off / no folders).
 */
function syncOf(mb, { su = false, now = Date.now() } = {}) {
  if (!mb || !Number(mb.active) || !Number(mb.ingest_enabled)) return null;
  const folders = folderConfig(mb.ingest_folders).map(([name]) => name);
  if (!folders.length) return null;
  const states = parseJson(mb.ingest_state) || {};
  const stateOf = (f) => {
    const k = Object.keys(states).find(x => x.toLowerCase() === String(f).toLowerCase());
    return k ? states[k] : null;
  };
  let oldest = null;   // oldest checked_at across polled folders (null = a folder never checked)
  let neverChecked = false;
  let failing = false;
  let errorAt = null;
  let errorText = null;
  for (const f of folders) {
    const st = stateOf(f);
    const checked = st && st.checked_at ? toDate(st.checked_at) : null;
    if (!checked) neverChecked = true;
    else if (!oldest || checked.getTime() < oldest.getTime()) oldest = checked;
    const errAt = st && st.last_error_at ? toDate(st.last_error_at) : null;
    if (errAt && (!checked || errAt.getTime() > checked.getTime())) {
      failing = true;
      if (!errorAt || errAt.getTime() > errorAt.getTime()) { errorAt = errAt; errorText = st.last_error || null; }
    }
  }
  const checkedAt = neverChecked ? null : oldest;
  const out = {
    checked_at: checkedAt,
    stale: !checkedAt || now - checkedAt.getTime() > SYNC_STALE_MIN * 60_000,
    failing,
  };
  if (failing) {
    out.error_at = errorAt;
    if (su) out.error = errorText;
  }
  return out;
}


// ─────────────────────────────────────────────────────────────────────────────
// Summary (view switcher)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Readable mailboxes with their Inbox counts — one grouped query, not
 * one per mailbox. Unread counts the Inbox only (in_inbox — INBOX / SENT
 * above): the hub's default scope, and a Sent copy is mail the mailbox itself
 * sent.
 *
 * SEND-ONLY boxes are ALIAS boxes (S3-R: alias_of IS NOT NULL is the ONE
 * definition — the S3.1 "Ingest off AND no secret" inference is dead; a
 * plain box with ingest off and no password is just a readable empty box).
 * An alias stores nothing itself, but since S3-R it DOES sit on the reading
 * surfaces: its row in this summary carries its SLICE of the parent box
 * (ALIAS SLICE, header) — inbox_unread here is what feeds the shell's
 * sidebar badge, so an alias reader's badge counts their slice. It also
 * appears in the From picker (GET /api/mail/identities, ordered after real
 * boxes — S3.2). `viewer.can_send` tells the pane whether to offer
 * Compose / Reply at all — a send-only grant alone has no readable box to
 * carry can_send.
 */
const SEND_ONLY_SQL = 'SELECT id FROM mailboxes WHERE id IN (?) AND alias_of IS NOT NULL';

/**
 * Which of these mailbox ids are SEND-ONLY (above) — the ONE place the rule
 * is read; mailboxSendService orders the From picker by it (S3.2). Only ids
 * come back: the secret column is tested in SQL, never selected.
 */
async function sendOnlyIds(db, ids) {
  const list = [...new Set((ids || []).map(Number))];
  if (!list.length) return new Set();
  const [rows] = await db.query(SEND_ONLY_SQL, [list]);
  return new Set(rows.map(r => Number(r.id)));
}

// The distinct-unread expression (S2P §B): one email counted once however
// many readable copies are unread — the merge key is the list's (message_id,
// case-blind), a NULL Message-ID row counting as itself. 70 ms on live RO
// over the full Inbox set (measured 2026-10-13; the <50 ms gate is on the
// query itself — the RO round-trip floor is ~70 ms).
const DISTINCT_EMAILS = "COUNT(DISTINCT COALESCE(LOWER(m.message_id), CONCAT('id:', m.id)))";

async function summary(db, userId) {
  const scope = await readableScope(db, userId);
  const ids = [...scope.keys()];
  const direct = ids.filter(id => scope.get(id).alias_of == null);
  const aliases = ids.filter(id => scope.get(id).alias_of != null).map(id => scope.get(id));
  const counts = new Map();
  if (direct.length) {
    const [rows] = await db.query(
      `SELECT m.mailbox_id, COUNT(*) AS total, SUM(rs.message_fk IS NULL) AS unread
         FROM mail_messages m
         LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id
        WHERE m.mailbox_id IN (?) AND m.in_inbox = 1
        GROUP BY m.mailbox_id`,
      [SHARED_READER, direct]
    );
    for (const r of rows) counts.set(Number(r.mailbox_id), { total: Number(r.total) || 0, unread: Number(r.unread) || 0 });
  }
  // S3-R: an alias box's Inbox is its SLICE of the parent (ALIAS SLICE,
  // header) — one count per alias (a handful of rows; the parent walk is
  // the few-hundred-row box the direct query reads anyway).
  for (const e of aliases) {
    const [[r]] = await db.query(
      `SELECT COUNT(*) AS total, SUM(rs.message_fk IS NULL) AS unread
         FROM mail_messages m
         LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id
        WHERE m.mailbox_id = ? AND ${ALIAS_WHERE} AND ${ALIAS_INBOX_WHERE}`,
      [SHARED_READER, Number(e.alias_of), ...aliasSliceParams(e), aliasAddrRe(e)]
    );
    counts.set(Number(e.id), { total: Number(r && r.total) || 0, unread: Number(r && r.unread) || 0 });
  }
  const viewer = { su: await mbx.isSuperuser(db, userId), role: null, can_send: false };
  if (viewer.su) viewer.can_send = true;
  else viewer.can_send = (await mbx.grantedSendIds(db, userId)).size > 0;

  // S2P §B: the badge counts EMAILS, not copies — distinct over the merge key.
  // The alias rule is unreadOf's: an alias whose parent is in the same set
  // contributes nothing (branchPlan drops it); other slices count their own
  // Inbox distinct and the sums add (slice rows live in the parent box, so
  // they cannot collide with a direct box's rows).
  let unreadDistinct = 0;
  const plan = ids.length ? branchPlan(scope, ids) : { direct: [], aliases: [] };
  if (plan.direct.length) {
    const [[row]] = await db.query(
      `SELECT ${DISTINCT_EMAILS} AS n FROM mail_messages m
         LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id
        WHERE m.mailbox_id IN (?) AND m.in_inbox = 1 AND rs.message_fk IS NULL`,
      [SHARED_READER, plan.direct]
    );
    unreadDistinct += Number(row && row.n) || 0;
  }
  for (const e of plan.aliases) {
    const [[row]] = await db.query(
      `SELECT ${DISTINCT_EMAILS} AS n FROM mail_messages m
         LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id
        WHERE m.mailbox_id = ? AND ${ALIAS_WHERE} AND ${ALIAS_INBOX_WHERE} AND rs.message_fk IS NULL`,
      [SHARED_READER, Number(e.alias_of), ...aliasSliceParams(e), aliasAddrRe(e)]
    );
    unreadDistinct += Number(row && row.n) || 0;
  }

  // S2P §C: sync freshness, from the worker's own cursors (read-only). One
  // config fetch for the readable boxes + alias parents; an alias reports its
  // parent's sync (its mail lives there).
  const syncIds = [...new Set([...direct, ...aliases.map(e => Number(e.alias_of))])];
  const syncById = new Map();
  const addressById = new Map();
  if (syncIds.length) {
    const [cfg] = await db.query(
      'SELECT id, address, active, ingest_enabled, ingest_folders, ingest_state FROM mailboxes WHERE id IN (?)', [syncIds]
    );
    for (const b of cfg) { syncById.set(Number(b.id), syncOf(b, { su: viewer.su })); addressById.set(Number(b.id), b.address); }
  }

  const mailboxes = [...scope.values()].map(r => {
    if (r.role) viewer.role = r.role;
    const c = counts.get(Number(r.id)) || { total: 0, unread: 0 };
    return {
      id: Number(r.id),
      address: r.address,
      display_name: r.display_name || null,
      color: mailboxColor.normalize(r.color), // stored '#rrggbb' (null = none chosen)
      active: !!r.active,
      can_send: !!r.can_send,
      can_manage: !!r.can_manage,
      alias_of: r.alias_of == null ? null : Number(r.alias_of),
      // whose mailbox an alias's mail is stored in: "Mark all read" names it, read state is that mailbox's too
      ...(r.alias_of == null ? {} : { alias_of_address: addressById.get(Number(r.alias_of)) || null }),
      inbox_total: c.total,
      inbox_unread: c.unread,
      sync: syncById.get(Number(r.alias_of != null ? r.alias_of : r.id)) || null,
    };
  });
  return { viewer, mailboxes, inbox_unread_distinct: unreadDistinct };
}


// ─────────────────────────────────────────────────────────────────────────────
// List
// ─────────────────────────────────────────────────────────────────────────────

/** Normalized filters from a query/view object. Unknown keys are ignored here. */
function readFilters(src, { strict } = { strict: false }) {
  const f = {};
  if (!src || typeof src !== 'object') return f;
  for (const k of BOOL_FILTERS) {
    if (has(src, k)) f[k] = strict ? toBool(src[k], k) : toFlag(src[k], k);
  }
  if (has(src, 'tag_id')) f.tag_id = src.tag_id === '' || src.tag_id === null ? null : commTags.tagId(src.tag_id);
  if (has(src, 'from_domain')) f.from_domain = cleanDomain(src.from_domain);
  if (has(src, 'q')) f.q = cleanQ(src.q);
  return f;
}

/** The contradictions in the vocabulary: on a case AND not on one; Sent AND All folders. */
function checkFilters(f) {
  if (f.has_case && f.no_case) throw httpError(400, 'has_case and no_case cannot both be on');
  if (f.sent_only && f.all_folders) throw httpError(400, 'sent_only and all_folders cannot both be on — pick one scope');
  return f;
}

/**
 * A JSON filters object (views, bulk mark-read): unknown keys refused, values
 * strict, and empty / false entries dropped — the stored shape is "what narrows".
 */
function strictFilters(f, label = 'filters') {
  if (f === null || f === undefined) return {};
  if (typeof f !== 'object' || Array.isArray(f)) throw httpError(400, `${label} must be an object`);
  for (const k of Object.keys(f)) {
    if (!has(FILTER_KEYS, k)) throw httpError(400, `${label}: unknown key "${k}" (allowed: ${Object.keys(FILTER_KEYS).join(', ')})`);
  }
  const clean = checkFilters(readFilters(f, { strict: true }));
  for (const k of Object.keys(clean)) if (clean[k] === null || clean[k] === false) delete clean[k];
  return clean;
}

/*
 * CLIENT COMMUNICATIONS (client_only). A message is client mail when its
 * sender, or one of its first CLIENT_FILTER_RECIPIENTS To/Cc addresses, is an
 * ACTIVE contact_emails address of a contact who is a CLIENT on some case
 * (case_relate Primary / Secondary — related()'s rule), leaving out the
 * firm's own addresses (EMAIL_DOMAINS + subdomains, and every mailbox
 * address): staff sit on test cases as clients, and every outgoing message
 * would match through its own From. Incoming mail matches on the sender,
 * outgoing on its recipients. The candidates are a JSON_TABLE (a lateral
 * table function), JOINed to contact_emails so each is an index probe
 * (idx_email_history, then idx_case_relate_client): `ce.email IN (<per-row
 * expressions>)` scans every contact_emails row per walked message instead
 * (EXPLAIN on production 8.4: type ALL, 972 rows). The JSON_TABLE column is
 * declared general_ci — ce.email's collation — or the index is unusable.
 *   sender  = the <angle> address, else the whole value (senderOf's rule for
 *             a single From; from_addr is stored lowercased, display form).
 *   recipients = the first N address-shaped tokens of "To,Cc" in order — the
 *             same token class as EMAIL_IN_RE, so a quoted "Doe, Jane" name
 *             never yields a token.
 * Params: the client relations (IN (?)), the firm-address REGEXP.
 *
 * Both per-row filters below are SCALAR subqueries (0 < (SELECT COUNT(*) …)),
 * never EXISTS: MySQL flattens an EXISTS into a semi-join when it likes the
 * cost, and measured on 8.0.46 the has_files one (a) lost the list's
 * backward index walk + LIMIT (DuplicateWeedout + a filesort per branch) and
 * (b) MARKED NOTHING inside an INSERT … SELECT while the same
 * predicate listed the right rows. A scalar subquery is never flattened — it
 * stays a dependent subquery evaluated per walked row
 * (tests/mailboxS2.mysql.test.js pins the plan and the mark-all count).
 */
const ADDR_TOKEN_SQL = `'[^[:space:]<>,;:"()]+@[^[:space:]<>,;:"()]+'`;
const JT_COL = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci';
const CLIENT_WHERE = `0 < (SELECT COUNT(*) FROM JSON_TABLE(JSON_ARRAY(SUBSTRING_INDEX(SUBSTRING_INDEX(m.from_addr, '<', -1), '>', 1), ${
  Array.from({ length: CLIENT_FILTER_RECIPIENTS }, (_, i) => `REGEXP_SUBSTR(CONCAT_WS(',', m.to_addrs, m.cc_addrs), ${ADDR_TOKEN_SQL}, 1, ${i + 1})`).join(', ')}),
       '$[*]' COLUMNS (addr VARCHAR(255) ${JT_COL} PATH '$')) x
     JOIN contact_emails ce ON ce.email = x.addr AND ce.end_date IS NULL
     JOIN case_relate cr ON cr.case_relate_client_id = ce.contact_id AND cr.case_relate_type IN (?)
     WHERE ce.email NOT REGEXP ?
       AND NOT EXISTS (SELECT 1 FROM mailboxes mb WHERE mb.address = ce.email))`;

/*
 * HAS FILES (has_files) — the list's paperclip, in SQL: at least one part
 * that markInline() would NOT call inline, i.e. not (an image AND a
 * Content-ID AND the body references it as cid:). The reference test is a
 * substring LOCATE (case-blind under the column's general_ci) of "cid:<id>"
 * and of its "@"→"%40" form (the one URL-encoding mail clients use there);
 * JSON_TABLE's columns are declared general_ci because they otherwise take
 * the CONNECTION's collation and LOCATE against body_html would be an
 * illegal collation mix. Known gap vs markInline, one way only: a cid that
 * is a strict prefix of another referenced cid counts as drawn (a missed
 * file in this filter, never a false one).
 */
const FILES_WHERE = `0 < (SELECT COUNT(*) FROM JSON_TABLE(m.attachments, '$[*]' COLUMNS (
       part VARCHAR(64) ${JT_COL} PATH '$.part', mime VARCHAR(255) ${JT_COL} PATH '$.mime', cid VARCHAR(512) ${JT_COL} PATH '$.cid')) a
     WHERE a.part IS NOT NULL
       AND NOT (COALESCE(a.mime, '') LIKE 'image/%' AND COALESCE(a.cid, '') <> ''
         AND (LOCATE(CONCAT('cid:', REGEXP_REPLACE(a.cid, '^<|>$', '')), COALESCE(m.body_html, '')) > 0
           OR LOCATE(CONCAT('cid:', REPLACE(REGEXP_REPLACE(a.cid, '^<|>$', ''), '@', '%40')), COALESCE(m.body_html, '')) > 0)))`;

/*
 * NOT FILED (not_filed — email attachments S3, ref/EMAIL_ATTACHMENTS_DESIGN.md
 * §9): a message with files (FILES_WHERE) none of whose parts is in
 * mail_attachment_filings as filed — under this row's id or a COPY's (the same
 * RFC Message-ID stored in another mailbox or folder: docs@ files the copy it
 * was handed). "Nothing filed from it yet", not "every file filed": an email
 * whose person left the logo out is done.
 */
const NOT_FILED_WHERE = `NOT EXISTS (SELECT 1 FROM mail_attachment_filings fl
     WHERE fl.status = 'filed' AND (fl.mail_message_id = m.id OR (m.message_id IS NOT NULL AND fl.mail_message_id IN
       (SELECT cp.id FROM mail_messages cp WHERE cp.message_id = m.message_id))))`;

/*
 * SENT SCOPE (header). The Gmail \Sent system label (SENT_LABEL, bound as a
 * parameter) or a Sent folder name on the last path segment. REGEXP on the
 * general_ci folder column is case-blind (ICU). tests/mailboxS3.mysql.test.js
 * holds the engine to the edge matrix; the fake world compiles the same bound
 * pattern case-blind.
 */
const SENT_FOLDER_SQL_RE = '(^|[./])(sent|sent items|sent messages|sent mail)$';
const SENT_WHERE = '(? MEMBER OF (m.gmail_labels) OR m.folder REGEXP ?)';

/*
 * ALIAS SLICE (header). The label is a BOUND parameter (JSON MEMBER OF is an
 * exact, case-sensitive compare — the SENT_WHERE precedent; a NULL label
 * makes that half NULL and the address half decides). The address test is
 * firstSeen's: the LIKEs narrow on an index-free walk the branch already
 * pays for, the REGEXP pins the address between list delimiters so
 * mjane@x never counts for jane@x. ALIAS_SENT_WHERE / ALIAS_INBOX_WHERE
 * split a slice by its From: the same pinned pattern over from_addr alone
 * (the first From, display form) — the alias's own mail is its Sent,
 * everything else its Inbox, label or no label (a SiteGround parent's Sent
 * folder copies and pre-S2-L rows included). The IS NULL arm keeps a
 * From-less row in the Inbox (REGEXP on NULL is NULL, and NOT NULL drops it).
 */
const ALIAS_WHERE = `(? MEMBER OF (m.gmail_labels)
     OR ((m.from_addr LIKE ? OR m.to_addrs LIKE ? OR m.cc_addrs LIKE ?)
       AND CONCAT_WS(',', m.from_addr, m.to_addrs, m.cc_addrs) REGEXP ?))`;
const ALIAS_SENT_WHERE = 'm.from_addr REGEXP ?';
const ALIAS_INBOX_WHERE = '(m.from_addr IS NULL OR NOT (m.from_addr REGEXP ?))';

/** The alias address pinned between list delimiters (ICU, case-blind on the general_ci columns). */
function aliasAddrRe(entry) {
  return `(^|[<,[:space:]])${escapeRe(String(entry.address || '').toLowerCase())}($|[>,[:space:]])`;
}

/** ALIAS_WHERE's params for one alias scope entry ({address, alias_label}). */
function aliasSliceParams(entry) {
  const a = String(entry.address || '').toLowerCase();
  const like = `%${escapeLike(a)}%`;
  return [entry.alias_label == null ? null : String(entry.alias_label), like, like, like, aliasAddrRe(entry)];
}

/** JS twin of aliasAddrRe (the SQL's [:space:] class is \s here). */
function aliasAddrJs(entry) {
  return new RegExp(`(^|[<,\\s])${escapeRe(String(entry.address || '').toLowerCase())}($|[>,\\s])`, 'i');
}

/**
 * Does `row` fall in `entry`'s slice? The JS twin of ALIAS_WHERE, kept to the
 * SAME rule, not an approximation: the label exact and case-sensitive (JSON
 * MEMBER OF), the address as the SQL's pinned REGEXP over the joined
 * From/To/Cc (case-blind, between list delimiters — so neither a superstring
 * address nor an address quoted inside a display name ever matches; a
 * tokenizer like emailsIn WOULD match the quoted-name spoof). Row needs
 * from_addr, to_addrs, cc_addrs, gmail_labels.
 * Engine = this twin: tests/mailboxS3R.mysql.test.js (S3R_MATRIX).
 */
function sliceMatchJs(entry, row) {
  const labels = labelsOf(row.gmail_labels);
  if (entry.alias_label != null && labels && labels.includes(String(entry.alias_label))) return true;
  if (!String(entry.address || '')) return false;
  return aliasAddrJs(entry).test([row.from_addr, row.to_addrs, row.cc_addrs].filter(v => v != null).join(','));
}

/**
 * Where a SLICE row sits, for the API (ALIAS SLICE, header): the alias's own
 * mail (its address is the From — ALIAS_SENT_WHERE's JS twin) = Sent,
 * everything else = the alias's Inbox. in_inbox (the generated column) never
 * applies — the Gmail filters label-and-archive. place: 'Sent' | null
 * (a slice has no 'Archived').
 */
function placeInSlice(entry, r) {
  const sent = r.from_addr != null && aliasAddrJs(entry).test(String(r.from_addr));
  return { in_inbox: !sent, sent, place: sent ? 'Sent' : null };
}

/** The first alias entry in `scope` (id order) whose parent is the row's mailbox and whose slice admits it, or null. */
function aliasFor(scope, row) {
  const entries = [...scope.values()]
    .filter(e => e.alias_of != null && Number(e.alias_of) === Number(row.mailbox_id))
    .sort((a, b) => Number(a.id) - Number(b.id));
  return entries.find(e => sliceMatchJs(e, row)) || null;
}

/**
 * The async form over the caller's readable scope — the shared half of the
 * ACCESS extension (header): when getAccess denies the row's own mailbox,
 * this says whether a readable alias slice admits it (and which). Used by
 * loadVisible here, mailboxSendService.loadParent and the part route.
 */
async function messageAliasEntry(db, userId, row) {
  const scope = await readableScope(db, userId);
  return aliasFor(scope, row);
}

/**
 * Query plan over `scope` for the requested `ids` (already intersected with
 * the readable set): which boxes are walked DIRECTLY and which as an alias
 * SLICE of their parent. An alias whose parent is itself in `ids` is dropped
 * — the parent branch already carries every slice row; a second branch would
 * list them twice (ALIAS SLICE, header).
 */
function branchPlan(scope, ids) {
  const want = new Set(ids.map(Number));
  const direct = [];
  const aliases = [];
  for (const id of ids) {
    const r = scope.get(Number(id));
    if (!r) continue;
    if (r.alias_of == null) direct.push(Number(id));
    else if (!want.has(Number(r.alias_of))) aliases.push(r);
  }
  return { direct, aliases };
}

/**
 * ONE WHERE fragment accepting a row readable through `plan`: its mailbox is
 * walked directly, or it sits in an alias's parent AND falls in that slice.
 * With no aliases in the plan this is exactly `m.mailbox_id IN (?)` — the
 * pre-S3-R text, so the thread / related / first-seen / bulk-mark statements
 * are byte-identical until an alias is actually in scope. Null when the plan
 * is empty.
 */
function scopeDisjunction(plan) {
  if (!plan.aliases.length) {
    return plan.direct.length ? { sql: 'm.mailbox_id IN (?)', params: [plan.direct] } : null;
  }
  const parts = [];
  const params = [];
  if (plan.direct.length) { parts.push('m.mailbox_id IN (?)'); params.push(plan.direct); }
  for (const e of plan.aliases) {
    parts.push(`(m.mailbox_id = ? AND ${ALIAS_WHERE})`);
    params.push(Number(e.alias_of), ...aliasSliceParams(e));
  }
  return { sql: `(${parts.join(' OR ')})`, params };
}

/**
 * Rows fetched through an alias disjunct carry the PARENT's mailbox_id —
 * re-tag them with the alias box's own id (ALIAS SLICE, header). A row whose
 * mailbox is read directly keeps its real id; with several readable aliases
 * of one parent the first (id order) whose slice admits the row wins.
 */
function retagAlias(plan, rows) {
  if (!plan.aliases.length) return rows;
  const direct = new Set(plan.direct.map(Number));
  for (const r of rows) {
    if (direct.has(Number(r.mailbox_id))) continue;
    const e = firstAliasOf(plan, r.mailbox_id, r);
    if (e) r.mailbox_id = Number(e.id);
  }
  return rows;
}

/** The lowest-id alias in `plan` of parent `parentId` whose slice admits `row` (the ONE tie rule — list and thread agree). */
function firstAliasOf(plan, parentId, row) {
  return plan.aliases
    .filter(e => Number(e.alias_of) === Number(parentId))
    .sort((a, b) => Number(a.id) - Number(b.id))
    .find(e => sliceMatchJs(e, row)) || null;
}

/**
 * The list's predicates beyond the mailbox, as exact SQL fragments + params
 * (tests/helpers/mailboxS2World.js parses these texts — keep them verbatim).
 * Shared by listMessages (with its cursor) and markRead {all} (without), so
 * "Mark all read" clears exactly what the list shows, every page of it.
 * Needs JOINS in the statement (rs / c are referenced).
 */
function scopeWhere(filters, cursor, entry = null) {
  const where = [];
  const params = [];
  if (entry) { where.push(ALIAS_WHERE); params.push(...aliasSliceParams(entry)); } // ALIAS SLICE (header)
  if (filters.sent_only) {
    if (entry) { where.push(ALIAS_SENT_WHERE); params.push(aliasAddrRe(entry)); } // the Sent WITHIN a slice: its own mail
    else { where.push(SENT_WHERE); params.push(SENT_LABEL, SENT_FOLDER_SQL_RE); } // SENT SCOPE (header)
  } else if (!filters.all_folders) {
    if (entry) { where.push(ALIAS_INBOX_WHERE); params.push(aliasAddrRe(entry)); } // the Inbox WITHIN a slice
    else where.push('m.in_inbox = 1'); // INBOX / SENT (header)
  }
  if (cursor && cursor.date) {
    where.push('(m.date < ? OR (m.date = ? AND m.id < ?) OR m.date IS NULL)');
    params.push(sqlUtc(cursor.date), sqlUtc(cursor.date), cursor.id);
  } else if (cursor) {
    where.push('m.date IS NULL AND m.id < ?');
    params.push(cursor.id);
  }
  if (filters.unread_only) where.push('rs.message_fk IS NULL');
  if (filters.has_case) where.push('c.case_id IS NOT NULL');
  if (filters.no_case) where.push('c.case_id IS NULL');
  if (filters.client_only) { where.push(CLIENT_WHERE); params.push([...CLIENT_RELATIONS], firmAddressPattern()); }
  if (filters.has_files) where.push(FILES_WHERE);
  if (filters.not_filed) where.push(`${FILES_WHERE} AND ${NOT_FILED_WHERE}`);
  if (filters.tag_id) { where.push(commTags.MAIL_TAG_WHERE); params.push(filters.tag_id, filters.tag_id); }
  if (filters.from_domain) {
    // from_addr is the display form: "Name <a@b>" or bare "a@b".
    const e = escapeLike(filters.from_domain);
    where.push('(m.from_addr LIKE ? OR m.from_addr LIKE ?)');
    params.push(`%@${e}`, `%@${e}>`);
  }
  let usesFt = false;
  if (filters.q) {
    const like = `%${escapeLike(filters.q)}%`;
    const ft = ftQueryOf(filters.q);
    if (ft) {
      usesFt = true;
      // comms-polish-2 C1: the body too — every searchable word of q as a
      // word prefix somewhere in the subject or the body (ft_mail_messages_text,
      // migration 2026-11-16_mail_fulltext_search.sql); From and Subject keep
      // the substring match, so a partial address or a 2-letter word still finds.
      where.push('(m.from_addr LIKE ? OR m.subject LIKE ? OR MATCH(m.subject, m.body_text) AGAINST (? IN BOOLEAN MODE))');
      params.push(like, like, ft);
    } else {
      where.push('(m.from_addr LIKE ? OR m.subject LIKE ?)');
      params.push(like, like);
    }
  }
  // ft: the list's FORCE INDEX must NAME the FULLTEXT index too — an index hint
  // that leaves it out makes MATCH an error (ER_FT_MATCHING_KEY_NOT_FOUND).
  return { extra: where.length ? ` AND ${where.join(' AND ')}` : '', params, ft: usesFt };
}

// InnoDB's default stopword list (information_schema.INNODB_FT_DEFAULT_STOPWORD,
// innodb_ft_enable_stopword ON live): a word on it is never indexed, so a
// '+word*' for it would match nothing — the builder drops it, as it drops
// words under innodb_ft_min_token_size (3 live).
const FT_STOPWORDS = new Set(['a', 'about', 'an', 'are', 'as', 'at', 'be', 'by', 'com', 'de', 'en', 'for', 'from', 'how', 'i', 'in', 'is', 'it',
  'la', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was', 'what', 'when', 'where', 'who', 'will', 'with', 'und', 'www']);
const FT_MIN_TOKEN = 3;
const FT_MAX_WORDS = 8;
/**
 * The boolean-mode query for a search box's text, or '' when none of it is
 * searchable: the words (runs of letters / digits / '_' — InnoDB's tokenizer
 * counts the underscore as a word character, so "Paystub_October.pdf" is one
 * word) of
 * FT_MIN_TOKEN+ characters that are not stopwords, lower-cased, each
 * required as a prefix — '+paystub* +october*'. At most FT_MAX_WORDS (a
 * pasted paragraph is not a search). Pure: the pane's search box, the saved
 * view's q and Mark all read's filter all go through scopeWhere.
 */
function ftQueryOf(q) {
  const words = String(q == null ? '' : q).toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
  const seen = new Set();
  const out = [];
  for (const w of words) {
    if (w.length < FT_MIN_TOKEN || FT_STOPWORDS.has(w) || seen.has(w)) continue;
    seen.add(w);
    out.push(`+${w}*`);
    if (out.length >= FT_MAX_WORDS) break;
  }
  return out.join(' ');
}

/**
 * The mixed-inbox list.
 * query: { view?, mailbox_ids?, unread_only?, has_case?, no_case?, client_only?,
 *          has_files?, all_folders?, tag_id?, from_domain?, q?, cursor?, limit? }
 * A `view` (the caller's own) supplies mailbox_ids + filters; explicit params
 * override its filters. Scope = readable ∩ (view or param mailbox_ids).
 * @returns {{messages, next_cursor, scope_ids, view_id}}
 */
async function listMessages(db, userId, query = {}) {
  const uid = Number(userId);
  let limit = PAGE_DEFAULT;
  if (query.limit !== undefined && query.limit !== '') {
    limit = toId(query.limit, 'limit');
    if (limit > PAGE_MAX) limit = PAGE_MAX;
  }
  const cursor = parseCursor(query.cursor);

  let view = null;
  if (query.view !== undefined && query.view !== '' && query.view !== null) {
    view = await getOwnView(db, uid, toId(query.view, 'view'));
  }
  const filters = checkFilters({ ...(view ? readFilters(view.filters || {}) : {}), ...readFilters(query) });

  const scope = await readableScope(db, uid);
  let wanted = idList(query.mailbox_ids, 'mailbox_ids', VIEW_IDS_MAX);
  if (!wanted && view && Array.isArray(view.mailbox_ids) && view.mailbox_ids.length) wanted = view.mailbox_ids.map(Number);
  // Never an error: a stale view id / a probe for another box just narrows.
  const ids = (wanted ? wanted.filter(id => scope.has(id)) : [...scope.keys()]).sort((a, b) => a - b);
  if (!ids.length) return { messages: [], next_cursor: null, scope_ids: [], view_id: view ? view.id : null };

  const plan = branchPlan(scope, ids);

  // Per-branch WHERE beyond the mailbox (identical for every DIRECT branch;
  // an alias branch carries its own slice predicates — ALIAS SLICE, header).
  const { extra, params: wParams, ft } = scopeWhere(filters, cursor);
  // the FULLTEXT index joins the hint when the predicate MATCHes (scopeWhere.ft); the walk stays the mailbox index (the OR cannot be served by it — the twin's EXPLAIN)
  const hint = (idx, withFt) => `FORCE INDEX (${idx}${withFt ? ', ft_mail_messages_text' : ''})`;

  const branches = [];
  const params = [];
  // FORCE INDEX: the walk is the point. Left to itself the optimizer picks
  // the UNIQUE (mailbox_id, folder, uid) key + a filesort of the whole
  // mailbox once a filter is on and a box is a few thousand rows (measured,
  // MySQL 8.0 — tests/mailboxS2.mysql.test.js pins the plan). Inbox scope
  // walks (mailbox_id, in_inbox = 1, date) — only Inbox rows are read, so an
  // All Mail box's archived and sent mail costs nothing; All folders walks
  // (mailbox_id, date).
  const index = filters.all_folders || filters.sent_only ? 'idx_mail_messages_mailbox_date' : 'idx_mail_messages_mailbox_inbox_date';
  for (const id of plan.direct) {
    branches.push(
      `(SELECT ${LIST_COLS} FROM mail_messages m ${hint(index, ft)}${JOINS}
         WHERE m.mailbox_id = ?${extra}
         ORDER BY m.date DESC, m.id DESC LIMIT ?)`
    );
    params.push(SHARED_READER, id, ...wParams, limit + 1);
  }
  // An ALIAS branch walks the PARENT on (mailbox_id, date) and filters to
  // the slice — in_inbox never orders a slice (its rows are archived), and
  // the list SELECTs the ALIAS id as mailbox_id (re-tag — ALIAS SLICE,
  // header) so the pane's chip, colour and part URL resolve.
  for (const e of plan.aliases) {
    const w = scopeWhere(filters, cursor, e);
    branches.push(
      `(SELECT ${ALIAS_LIST_COLS} FROM mail_messages m ${hint('idx_mail_messages_mailbox_date', w.ft)}${JOINS}
         WHERE m.mailbox_id = ?${w.extra}
         ORDER BY m.date DESC, m.id DESC LIMIT ?)`
    );
    params.push(Number(e.id), SHARED_READER, Number(e.alias_of), ...w.params, limit + 1);
  }
  params.push(limit + 1);
  const [rows] = await db.query(
    `${branches.join(' UNION ALL ')} ORDER BY \`date\` DESC, id DESC LIMIT ?`,
    params
  );

  // Two alias slices of one parent can admit the same row (labelled for one,
  // addressed to the other): ONE copy stays, tagged with the lowest alias id
  // that admits it (firstAliasOf — the thread's rule). The UNION's order
  // between the copies is undefined (they tie on date, id), so the tag is
  // decided here, not by which copy came first.
  let uniq = rows;
  if (plan.aliases.length > 1) {
    const aliasById = new Map(plan.aliases.map(e => [Number(e.id), e]));
    const seenIds = new Set();
    uniq = rows.filter(r => { const k = Number(r.id); if (seenIds.has(k)) return false; seenIds.add(k); return true; });
    for (const r of uniq) {
      const e = aliasById.get(Number(r.mailbox_id));
      const first = e ? firstAliasOf(plan, e.alias_of, r) : null;
      if (first) r.mailbox_id = Number(first.id);
    }
  }
  const page = uniq.slice(0, limit);
  // Whether a cid part is inline depends on the HTML body, which the list
  // projection never carries: read it server-side for just the rows on this
  // (already grant-scoped) page that HAVE a cid part — used for the count,
  // never sent.
  const htmlFor = new Map();
  const needHtml = page.filter(r => attachmentParts(r.attachments).some(p => p.cid)).map(r => Number(r.id));
  if (needHtml.length) {
    const [hrows] = await db.query('SELECT id, body_html FROM mail_messages WHERE id IN (?)', [needHtml]);
    for (const h of hrows) htmlFor.set(Number(h.id), h.body_html);
  }
  // S2P: log status for the CUT page, batched (never per row). An alias-
  // tagged row's status resolves against its STORAGE box (the parent).
  const statuses = await logStatusFor(db, page.map(r => {
    const mb = scope.get(Number(r.mailbox_id)) || {};
    return { ...r, mailbox_id: mb.alias_of != null ? Number(mb.alias_of) : Number(r.mailbox_id) };
  }));
  const shaped = page.map(r => {
    const mb = scope.get(Number(r.mailbox_id)) || {};
    const parts = markInline(attachmentParts(r.attachments), htmlFor.get(Number(r.id)));
    const st = statuses.get(Number(r.id)) || { state: 'store_only' };
    return {
      id: Number(r.id),
      mailbox_id: Number(r.mailbox_id),
      mailbox_address: mb.address || null,
      folder: r.folder,
      ...(mb.alias_of != null ? placeInSlice(mb, r) : placeOf(r)),
      message_id: r.message_id || null,
      thread_key: r.thread_key || null,
      from_addr: r.from_addr || null,
      to_addrs: r.to_addrs || null,
      cc_addrs: r.cc_addrs || null,
      subject: r.subject == null ? null : String(r.subject),
      date: toDate(r.date),
      snippet: r.snippet || null,
      unread: !!Number(r.unread),
      attachment_count: parts.filter(p => !p.inline).length,
      log_id: r.log_id == null ? null : Number(r.log_id),
      log_status: st,
      // The chip follows the FULL resolution (a bridged case shows); the
      // has_case / no_case filters still read the stamp alone (A.4, known).
      case: st.state === 'case' ? st.case : null,
    };
  });
  // ONE ROW PER EMAIL (S2P §B): copies (same Message-ID, case-blind) collapse
  // AFTER the raw page cut — the cursor stays the last RAW row's (date, id),
  // so no email is dropped or doubled at a page boundary; a copy whose twin
  // sits on the next page folds into the shown row client-side on append.
  const messages = mergeCopies(shaped);
  return {
    messages,
    // has-more from the RAW merge (a de-duped short page may still have more
    // behind it); the cursor from the last RAW row of the cut page.
    next_cursor: rows.length > limit && page.length ? cursorOf(page[page.length - 1]) : null,
    scope_ids: ids,
    view_id: view ? view.id : null,
  };
}

/**
 * Collapse shaped LIST rows into one entry per email (S2P §B): key = the
 * Message-ID (case-blind), a row without one standing alone. The PRIMARY copy
 * is the one whose log_status wins (A.3 precedence — LOG_STATUS_RANK; ties:
 * first in page order, i.e. newest); its stripe / mailbox / status drive the
 * row. Unread when ANY copy is unread; a chip per copy rides `copies`.
 */
function mergeCopies(shaped) {
  const groups = new Map();
  for (const m of shaped) {
    const key = m.message_id ? `mid:${String(m.message_id).toLowerCase()}` : `id:${m.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  const out = [];
  for (const copies of groups.values()) {
    let primary = copies[0];
    for (const c of copies) if (statusRank(c.log_status) < statusRank(primary.log_status)) primary = c;
    out.push({
      ...primary,
      unread: copies.some(c => c.unread),
      case: primary.case || (copies.find(c => c.case) || {}).case || null,
      copies: copies.map(c => ({
        id: c.id, mailbox_id: c.mailbox_id, mailbox_address: c.mailbox_address,
        folder: c.folder, place: c.place, unread: c.unread,
      })),
    });
  }
  return out;
}


// ─────────────────────────────────────────────────────────────────────────────
// Thread / message
// ─────────────────────────────────────────────────────────────────────────────

function shapeFull(r, scope) {
  const mb = scope.get(Number(r.mailbox_id)) || {};
  return {
    id: Number(r.id),
    mailbox_id: Number(r.mailbox_id),
    mailbox_address: mb.address || null,
    folder: r.folder,
    ...(mb.alias_of != null ? placeInSlice(mb, r) : placeOf(r)),
    message_id: r.message_id || null,
    thread_key: r.thread_key || null,
    from_addr: r.from_addr || null,
    to_addrs: r.to_addrs || null,
    cc_addrs: r.cc_addrs || null,
    subject: r.subject == null ? null : String(r.subject),
    date: toDate(r.date),
    snippet: r.snippet || null,
    body_text: r.body_text == null ? null : String(r.body_text),
    body_html: r.body_html == null ? null : String(r.body_html),
    attachments: markInline(attachmentParts(r.attachments), r.body_html),
    unread: !!Number(r.unread),
    log_id: r.log_id == null ? null : Number(r.log_id),
    case: caseOf(r),
  };
}

/**
 * Collapse copies of one message (the same mail stored in two readable
 * mailboxes, or in INBOX and Sent) into one entry. The primary is the copy
 * with a log row if any, else the first; `copies` lists every row so the
 * client can mark them all read; unread = any copy unread; case from any copy.
 */
function collapse(list) {
  const groups = new Map();
  for (const m of list) {
    const key = m.message_id ? `mid:${m.message_id.toLowerCase()}` : `id:${m.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  const out = [];
  for (const copies of groups.values()) {
    // S2P (A.3): when copies carry log_status, the WINNING status picks the
    // primary (case > logged > pending > the skip verdicts > history >
    // store_only; ties keep order). Without one (plain shapes in old tests),
    // the pre-S2P rule holds: a stamped copy, else the first.
    let primary = copies[0];
    if (copies.some(c => c.log_status)) {
      for (const c of copies) if (statusRank(c.log_status) < statusRank(primary.log_status)) primary = c;
    } else {
      primary = copies.find(c => c.log_id != null) || copies[0];
    }
    out.push({
      ...primary,
      unread: copies.some(c => c.unread),
      case: primary.case || (copies.find(c => c.case) || {}).case || null,
      sent_by: primary.sent_by || (copies.find(c => c.sent_by) || {}).sent_by || undefined,
      sent_link: primary.sent_link || (copies.find(c => c.sent_link) || {}).sent_link || undefined,
      read_by: readByOf(copies),
      copies: copies.map(c => ({ id: c.id, mailbox_id: c.mailbox_id, mailbox_address: c.mailbox_address, folder: c.folder, place: c.place, unread: c.unread })),
    });
  }
  out.sort((a, b) => {
    const da = a.date ? a.date.getTime() : Infinity;
    const dbb = b.date ? b.date.getTime() : Infinity;
    return da - dbb || a.id - b.id;
  });
  return out;
}

/**
 * FILED (email attachments S3): each attachment of each (collapsed) message
 * gets `filed` — {status 'filed'|'filing', placement, link_type, link_id,
 * path, filed_at} — from mail_attachment_filings under the message's own id
 * first, else under ANY stored copy of the same email (same RFC Message-ID,
 * any mailbox or folder — the NOT FILED filter's rule; same part, same file
 * name), so the card says "Filed → case X" whichever copy docs@ or a person
 * filed, including a copy in a mailbox this reader cannot open (it says only
 * where an attachment of an email they CAN read went). Best effort: a failure
 * here leaves the chips off, never the thread.
 */
async function attachFiled(db, messages) {
  const ids = [...new Set(messages.flatMap(m => [m, ...(m.copies || [])].map(c => Number(c.id))))].filter(Number.isInteger);
  if (!ids.length) return messages;
  let rows;
  let rfcOf;
  try {
    const [own] = await db.query('SELECT id, message_id FROM mail_messages WHERE id IN (?)', [ids]);
    rfcOf = new Map(own.map(r => [Number(r.id), r.message_id || null]));
    const rfcs = [...new Set(own.map(r => r.message_id).filter(Boolean))];
    [rows] = await db.query(
      `SELECT f.mail_message_id, mm.message_id AS rfc, f.part, f.status, f.filename, f.link_type, f.link_id,
              f.placement, f.dropbox_path, f.filed_at
         FROM mail_attachment_filings f
         LEFT JOIN mail_messages mm ON mm.id = f.mail_message_id
        WHERE f.status IN ('filed', 'filing')
          AND (f.mail_message_id IN (?)${rfcs.length ? ' OR f.mail_message_id IN (SELECT cp.id FROM mail_messages cp WHERE cp.message_id IN (?))' : ''})`,
      rfcs.length ? [ids, rfcs] : [ids]
    );
  } catch (err) {
    console.warn('[mail] filed status unavailable:', err && err.code ? err.code : '', err && err.message);
    return messages;
  }
  if (!Array.isArray(rows) || !rows.length) return messages;
  for (const m of messages) {
    const own = new Set([m, ...(m.copies || [])].map(c => Number(c.id)));
    const rfc = rfcOf.get(Number(m.id)) || [...own].map(id => rfcOf.get(id)).find(Boolean) || null;
    for (const a of m.attachments || []) {
      const samePart = (x) => String(x.part) === String(a.part);
      // the registry keeps the name the filing used: the mail's, plus an
      // extension when the mail gave none (fileableParts: "Fwd" → "Fwd.eml")
      const af = String(a.filename || '').toLowerCase();
      const sameName = (x) => { const xf = String(x.filename || '').toLowerCase(); return !af || xf === af || xf.startsWith(`${af}.`); };
      const r = rows.find(x => Number(x.mail_message_id) === Number(m.id) && samePart(x)) ||
        rows.find(x => own.has(Number(x.mail_message_id)) && samePart(x) && sameName(x)) ||
        (rfc ? rows.find(x => x.rfc === rfc && samePart(x) && sameName(x)) : undefined);
      if (!r) continue;
      a.filed = {
        status: r.status,
        placement: r.placement || null,
        link_type: r.link_type || null,
        link_id: r.link_id == null ? null : String(r.link_id),
        path: r.dropbox_path || null,
        filed_at: toDate(r.filed_at),
      };
    }
  }
  return messages;
}

/**
 * One thread by its stored thread_key, merged across every readable mailbox.
 * Over THREAD_MAX stored rows (copies count), the NEWEST window is returned —
 * the message the reader just clicked is almost always the latest one, and an
 * oldest-first cut would drop exactly it. collapse() puts them back in order.
 */
async function getThread(db, userId, threadKey) {
  const key = typeof threadKey === 'string' ? threadKey.trim() : '';
  if (!key || key.length > 512) throw httpError(400, 'thread key must be 1-512 characters');
  const scope = await readableScope(db, userId);
  if (!scope.size) throw httpError(404, 'Thread not found');
  const plan = branchPlan(scope, [...scope.keys()]);
  const disj = scopeDisjunction(plan);
  if (!disj) throw httpError(404, 'Thread not found');
  const [rows] = await db.query(
    `SELECT ${FULL_COLS} FROM mail_messages m${JOINS}
      WHERE m.thread_key = ? AND ${disj.sql}
      ORDER BY m.date DESC, m.id DESC LIMIT ?`,
    [SHARED_READER, key, ...disj.params, THREAD_MAX + 1]
  );
  if (!rows.length) throw httpError(404, 'Thread not found');
  const window = rows.slice(0, THREAD_MAX);
  // S2P: log status + sent-by from the RAW rows (REAL storage mailbox ids,
  // uid / provider_id — all before the alias re-tag). Batched per thread.
  const statuses = await logStatusFor(db, window);
  const sendMap = await sentByFor(db, window);
  const readBy = await readByFor(db, window);
  retagAlias(plan, window); // slice rows present as the alias box (ALIAS SLICE)
  // Back to oldest-first (date, id) — the order collapse() picks primaries in.
  const list = window.reverse().map(r => {
    const m = shapeFull(r, scope);
    m.provider_id = r.provider_id || null;
    m.log_status = statuses.get(m.id) || { state: 'store_only' };
    m.read_by = readBy.get(m.id) || null;
    return m;
  });
  attachSentBy(list, sendMap); // before collapse, so any copy's match survives the merge
  const messages = await markTrust(db, userId, await attachFiled(db, collapse(list)));
  return {
    thread_key: key,
    subject: (messages.find(m => m.subject) || {}).subject || null,
    truncated: rows.length > THREAD_MAX,
    messages,
  };
}

/**
 * Message row if the caller can read it — its mailbox readable, or (S3-R) a
 * readable alias slice admits it (ACCESS, header) — else 404 either way (no
 * oracle). `via_alias` = the admitting alias entry when only a slice did.
 */
async function loadVisible(db, userId, messageId) {
  const id = toId(messageId, 'message id');
  const [[row]] = await db.query(
    'SELECT id, mailbox_id, from_addr, to_addrs, cc_addrs, gmail_labels FROM mail_messages WHERE id = ? LIMIT 1', [id]
  );
  if (!row) throw httpError(404, 'Message not found');
  const access = await mbx.getAccess(db, userId, 'mailbox', row.mailbox_id);
  if (access.can_read) return { id, mailbox_id: Number(row.mailbox_id), via_alias: null };
  const e = await messageAliasEntry(db, userId, row);
  if (e) return { id, mailbox_id: Number(row.mailbox_id), via_alias: e };
  throw httpError(404, 'Message not found');
}

/** One message with bodies (threadless mail, or a direct open). */
async function getMessage(db, userId, messageId) {
  const v = await loadVisible(db, userId, messageId);
  const scope = await readableScope(db, userId);
  const [[row]] = await db.query(
    `SELECT ${FULL_COLS} FROM mail_messages m${JOINS} WHERE m.id = ? LIMIT 1`,
    [SHARED_READER, v.id]
  );
  if (!row) throw httpError(404, 'Message not found');
  const statuses = await logStatusFor(db, [row]); // before the re-tag (real box)
  const sendMap = await sentByFor(db, [row]);
  const readBy = await readByFor(db, [row]);
  if (v.via_alias) row.mailbox_id = Number(v.via_alias.id); // re-tag (ALIAS SLICE)
  const m = shapeFull(row, scope);
  m.provider_id = row.provider_id || null;
  m.log_status = statuses.get(m.id) || { state: 'store_only' };
  m.read_by = readBy.get(m.id) || null;
  attachSentBy([m], sendMap);
  return {
    thread_key: m.thread_key,
    subject: m.subject,
    truncated: false,
    messages: await markTrust(db, userId, await attachFiled(db, [{ ...m, copies: [{ id: m.id, mailbox_id: m.mailbox_id, mailbox_address: m.mailbox_address, folder: m.folder, place: m.place, unread: m.unread }] }])),
  };
}


// ─────────────────────────────────────────────────────────────────────────────
// Images: "always show images from this sender" (per user)
// ─────────────────────────────────────────────────────────────────────────────
//
// Remote images stay blocked by default (a tracking pixel is a read receipt).
// A reader may trust a SENDER ADDRESS for themselves: messages from it then
// render with remote images allowed and inline images fetched, exactly as if
// "Show images" had been clicked. Per user (privacy is personal), per exact
// address (never a whole domain). The From header is the sender's own claim,
// so a forged From from a trusted address can at most learn that the message
// was opened — the sanitizer, the sandbox and the CSP are unchanged whatever
// the trust (mailRender only widens img-src).

const SENDER_RE = /^[^\s@<>"(),;:[\]\\]+@[^\s@<>"(),;:[\]\\]+\.[^\s@<>"(),;:[\]\\]+$/;

function cleanSender(v) {
  if (typeof v !== 'string') throw httpError(400, 'address must be an email address');
  const a = v.trim().toLowerCase();
  if (!a || a.length > 255 || !SENDER_RE.test(a)) throw httpError(400, 'address must be an email address');
  return a;
}

/** `from_email` + `images_trusted` (the CALLER's list) on every message. */
async function markTrust(db, userId, messages) {
  for (const m of messages) m.from_email = senderOf(m.from_addr);
  const senders = [...new Set(messages.map(m => m.from_email).filter(Boolean))];
  let trusted = new Set();
  if (senders.length) {
    const [rows] = await db.query(
      'SELECT address FROM mail_image_senders WHERE user = ? AND address IN (?)',
      [Number(userId), senders]
    );
    trusted = new Set(rows.map(r => String(r.address).toLowerCase()));
  }
  for (const m of messages) m.images_trusted = !!(m.from_email && trusted.has(m.from_email));
  return messages;
}

async function listImageSenders(db, userId) {
  const [rows] = await db.query(
    'SELECT address, created_at FROM mail_image_senders WHERE user = ? ORDER BY address ASC',
    [Number(userId)]
  );
  return { senders: rows.map(r => ({ address: String(r.address), created_at: toDate(r.created_at) })) };
}

async function trustImageSender(db, userId, body) {
  const address = cleanSender(body && body.address);
  await db.query(
    'INSERT INTO mail_image_senders (user, address) VALUES (?, ?) ON DUPLICATE KEY UPDATE address = address',
    [Number(userId), address]
  );
  return { address };
}

async function untrustImageSender(db, userId, address) {
  const a = cleanSender(address);
  const [r] = await db.query('DELETE FROM mail_image_senders WHERE user = ? AND address = ?', [Number(userId), a]);
  return { address: a, removed: Number(r.affectedRows) || 0 };
}


// ─────────────────────────────────────────────────────────────────────────────
// Related: open the client's file from the mail
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Contacts behind the conversation's OUTSIDE addresses (firm domains and the
 * firm's own mailboxes left out), each with the cases they are a CLIENT on
 * (case_relate Primary / Secondary — an attorney or trustee "Other" on fifty
 * cases is a contact chip, not fifty case chips). Senders before recipients,
 * then first appearance; a contact's cases open stages first, then newest.
 * Only ACTIVE contact_emails rows match (one active owner per address,
 * uk_email_active). Scope: the conversation as the caller can read it.
 *
 * `unmatched`: the outside addresses no active row holds, same order, each
 * {email, name (the display name the mail carried, or null), role} — the
 * hub's "add to client" chips. Automated senders (AUTOMATED_RE) are left out.
 */
async function related(db, userId, messageId) {
  const v = await loadVisible(db, userId, messageId);
  const scope = await readableScope(db, userId);
  const disj = scopeDisjunction(branchPlan(scope, [...scope.keys()]));
  const [[anchor]] = await db.query('SELECT thread_key FROM mail_messages WHERE id = ? LIMIT 1', [v.id]);
  const [rows] = anchor && anchor.thread_key && disj
    ? await db.query(
      `SELECT m.from_addr, m.to_addrs, m.cc_addrs FROM mail_messages m
        WHERE m.thread_key = ? AND ${disj.sql}
        ORDER BY m.date DESC, m.id DESC LIMIT ?`,
      [anchor.thread_key, ...disj.params, THREAD_MAX])
    : await db.query('SELECT from_addr, to_addrs, cc_addrs FROM mail_messages WHERE id = ? LIMIT 1', [v.id]);

  const [boxes] = await db.query('SELECT address FROM mailboxes');
  const own = new Set(boxes.map(b => String(b.address).toLowerCase()));
  const firm = firmDomains();
  const outside = (a) => {
    const d = a.slice(a.lastIndexOf('@') + 1);
    return !own.has(a) && !firm.has(d) && ![...firm].some(f => d.endsWith(`.${f}`));
  };
  const role = new Map(); // address → 'from' | 'to', in first-seen order (senders first)
  for (const r of rows) { const f = senderOf(r.from_addr); if (f && outside(f) && !role.has(f)) role.set(f, 'from'); }
  for (const r of rows) {
    for (const a of [...emailsIn(r.to_addrs), ...emailsIn(r.cc_addrs)]) if (outside(a) && !role.has(a)) role.set(a, 'to');
  }
  const names = new Map(); // address → the first display name the conversation gave it
  for (const r of rows) {
    for (const x of [...addressList(r.from_addr), ...addressList(r.to_addrs), ...addressList(r.cc_addrs)]) {
      if (x.name && !names.has(x.email)) names.set(x.email, x.name);
    }
  }
  const addrs = [...role.keys()].slice(0, RELATED_ADDR_MAX);
  if (!addrs.length) return { contacts: [], unmatched: [] };

  const [hits] = await db.query(
    `SELECT ce.email, c.contact_id, c.contact_name, c.contact_kind
       FROM contact_emails ce
       JOIN contacts c ON c.contact_id = ce.contact_id
      WHERE ce.email IN (?) AND ce.end_date IS NULL`,
    [addrs]
  );
  const order = new Map(addrs.map((a, i) => [a, i]));
  const byContact = new Map();
  for (const h of hits) {
    const email = String(h.email).toLowerCase();
    const id = Number(h.contact_id);
    if (!byContact.has(id)) {
      byContact.set(id, { contact_id: id, name: h.contact_name || null, kind: h.contact_kind || 'person', emails: [], role: 'to', rank: Infinity, cases: [] });
    }
    const c = byContact.get(id);
    c.emails.push(email);
    if (role.get(email) === 'from') c.role = 'from';
    c.rank = Math.min(c.rank, order.has(email) ? order.get(email) : Infinity);
  }
  const held = new Set(hits.map(h => String(h.email).toLowerCase()));
  const unmatched = addrs
    .filter(a => !held.has(a) && !AUTOMATED_RE.test(a))
    .map(a => ({ email: a, name: names.get(a) || null, role: role.get(a) }));
  if (!byContact.size) return { contacts: [], unmatched };

  const [caseRows] = await db.query(
    `SELECT cr.case_relate_client_id AS contact_id, cr.case_relate_type AS relation,
            ca.case_id, ca.case_number, ca.case_number_full, ca.case_type, ca.case_stage, ca.case_status, ca.case_open_date
       FROM case_relate cr
       JOIN cases ca ON ca.case_id = cr.case_relate_case_id
      WHERE cr.case_relate_client_id IN (?) AND cr.case_relate_type IN (?)`,
    [[...byContact.keys()], [...CLIENT_RELATIONS]]
  );
  const openTime = (r) => { const d = toDate(r.case_open_date); return d ? d.getTime() : -Infinity; };
  caseRows.sort((a, b) =>
    ((STAGE_RANK[a.case_stage] ?? 9) - (STAGE_RANK[b.case_stage] ?? 9)) ||
    (openTime(b) - openTime(a)) || String(a.case_id).localeCompare(String(b.case_id)));
  for (const r of caseRows) {
    const c = byContact.get(Number(r.contact_id));
    if (!c || c.cases.length >= RELATED_CASES_PER_CONTACT || c.cases.some(x => x.case_id === r.case_id)) continue;
    c.cases.push({
      case_id: r.case_id,
      case_number: r.case_number_full || r.case_number || null,
      case_type: r.case_type || null,
      case_stage: r.case_stage || null,
      case_status: r.case_status || null,
      relation: r.relation,
    });
  }
  const contacts = [...byContact.values()]
    .sort((a, b) => (a.role === b.role ? 0 : a.role === 'from' ? -1 : 1) || (a.rank - b.rank) || a.contact_id - b.contact_id)
    .map(({ rank, ...c }) => c);
  return { contacts, unmatched };
}

/**
 * The firm-local day ('YYYY-MM-DD') of the earliest message the caller can
 * read that carries `address` as From / To / Cc — the add-to-client dialog's
 * start-date default next to the log's own earliest row (a store-only mailbox
 * logs nothing, so the log alone would say "today" for a client who has
 * written for months). LIKE narrows; the REGEXP pins the address between
 * list delimiters, so mjane@x never counts for jane@x. Null when none.
 */
async function firstSeen(db, userId, address) {
  const a = cleanSender(address);
  const scope = await readableScope(db, userId);
  if (!scope.size) return { address: a, first_seen: null };
  const disj = scopeDisjunction(branchPlan(scope, [...scope.keys()]));
  if (!disj) return { address: a, first_seen: null };
  const like = `%${escapeLike(a)}%`;
  const [[row]] = await db.query(
    `SELECT MIN(m.date) AS first_date FROM mail_messages m
      WHERE ${disj.sql} AND (m.from_addr LIKE ? OR m.to_addrs LIKE ? OR m.cc_addrs LIKE ?)
        AND CONCAT_WS(',', m.from_addr, m.to_addrs, m.cc_addrs) REGEXP ?`,
    [...disj.params, like, like, like, `(^|[<,[:space:]])${escapeRe(a)}($|[>,[:space:]])`]
  );
  const d = toDate(row && row.first_date);
  return { address: a, first_seen: d ? utcToLocal(d).toISODate() : null };
}


// ─────────────────────────────────────────────────────────────────────────────
// Read state (§4.3) — idempotent, never \Seen
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Mark messages read for everyone, by `userId` (READ STATE, header): the shared
 * row — left as it is when it is there, so its read_at stays the first read —
 * and the reader's own row at now, in one transaction per READ_WRITE_CHUNK.
 * The caller has checked access; these are ids. Selected from mail_messages, so
 * a message deleted in between gets no orphan row. The reads that find the ids
 * are plain, never part of an INSERT … SELECT anti-join on the shared row: two
 * people opening one new message would each hold the gap that row goes into and
 * deadlock. The writes go in id order; a deadlock is re-run once (pure DB).
 * INSERT IGNORE counts the rows it inserted only, whatever CLIENT_FOUND_ROWS
 * makes of an ON DUPLICATE no-op. The batches are independent: when one fails
 * the earlier ones stay applied, and calling again finishes (it finds only what
 * is still unread).
 * @returns {number} messages that were unread and are now read
 */
async function writeRead(db, userId, messageIds) {
  const list = [...new Set(messageIds.map(Number))].sort((a, b) => a - b);
  let marked = 0;
  for (let i = 0; i < list.length; i += READ_WRITE_CHUNK) {
    const part = list.slice(i, i + READ_WRITE_CHUNK);
    marked += await retryOnDeadlock(() => withTransaction(db, async (conn) => {
      const [r] = await conn.query(
        `INSERT IGNORE INTO mail_read_state (user, message_fk, read_at)
         SELECT ?, m.id, UTC_TIMESTAMP() FROM mail_messages m WHERE m.id IN (?) ORDER BY m.id`,
        [SHARED_READER, part]
      );
      await conn.query(
        `INSERT INTO mail_read_state (user, message_fk, read_at)
         SELECT ?, m.id, UTC_TIMESTAMP() FROM mail_messages m WHERE m.id IN (?) ORDER BY m.id
         ON DUPLICATE KEY UPDATE read_at = UTC_TIMESTAMP()`,
        [Number(userId), part]
      );
      return Number(r && r.affectedRows) || 0;
    }));
  }
  return marked;
}

/**
 * One message, for everyone. Unread takes the shared row away and no reader's
 * own row (history). Read (POST /api/mail/messages/:id/read) always writes the
 * caller's own row at now, also on a message already read: the caller is then
 * its "Read by". The page never does that — it posts unread ids to markRead,
 * which leaves a message somebody has already read alone.
 */
async function setRead(db, userId, messageId, read) {
  const v = await loadVisible(db, userId, messageId);
  if (read) await writeRead(db, userId, [v.id]);
  else await db.query('DELETE FROM mail_read_state WHERE user = ? AND message_fk = ?', [SHARED_READER, v.id]);
  return { id: v.id, unread: !read };
}

/**
 * The {all} form's scope, shared by markRead and countMarkRead (A13X: the
 * Casey bulk card predicts the count with THIS, so what it shows is what the
 * route marks): the body validated as markRead does (unknown field, bad
 * mailbox_ids, a filter key the vocabulary lacks → 400), the readable boxes ∩
 * `mailbox_ids`, the branch plan and ONE statement body per branch — the
 * FROM/WHERE text markRead's SELECT and the COUNT share, byte for byte.
 * @returns {{ids:number[], filters:object, scope:Map, plan:{direct,aliases}, branches:{where:string, params:any[]}[]}}
 */
async function bulkAllScope(db, userId, body) {
  const wanted = idList(body.mailbox_ids, 'mailbox_ids', VIEW_IDS_MAX);
  const filters = strictFilters(body.filters);
  const scope = await readableScope(db, Number(userId));
  let ids = [...scope.keys()];
  if (wanted) ids = ids.filter(id => wanted.includes(id));
  const plan = ids.length ? branchPlan(scope, ids) : { direct: [], aliases: [] };
  const branches = [];
  if (plan.direct.length) {
    const { extra, params } = scopeWhere(filters, null);
    branches.push({ where: `m.mailbox_id IN (?) AND rs.message_fk IS NULL${extra}`, params: [plan.direct, ...params] });
  }
  // One statement per alias slice (ALIAS SLICE, header). Two slices can
  // overlap: markRead takes the ids as a set.
  for (const e of plan.aliases) {
    const w = scopeWhere(filters, null, e);
    branches.push({ where: `m.mailbox_id = ? AND rs.message_fk IS NULL${w.extra}`, params: [Number(e.alias_of), ...w.params] });
  }
  return { ids, wanted, filters, scope, plan, branches };
}

function checkBulkBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'request body must be a JSON object');
  for (const k of Object.keys(body)) {
    if (!['ids', 'all', 'mailbox_ids', 'filters'].includes(k)) throw httpError(400, `unknown field "${k}"`);
  }
  const all = has(body, 'all') ? toBool(body.all, 'all') : false;
  const hasIds = has(body, 'ids');
  if (all === hasIds) throw httpError(400, 'send exactly one of ids or all: true');
  return all;
}

/**
 * Bulk mark-read, for everyone who can see each message (READ STATE, header):
 * exactly one of
 *   { ids: [..≤500] }                              those of them the caller can read
 *   { all: true, mailbox_ids?: [..], filters?: {} } every message the LIST would show
 *       for (readable ∩ mailbox_ids) + filters, every page — the same scope
 *       predicates (scopeWhere: the Inbox unless all_folders, then every
 *       FILTER_KEYS filter). "Mark all read" with a filter on clears the
 *       filtered list, never the whole mailbox behind it.
 * Grant scoping is in the SELECT that finds the messages (mailbox_id IN
 * readable): the ones still unread, which writeRead then marks. `marked` =
 * messages newly read (a concurrent reader can only make it smaller). A message
 * somebody had already read is not touched: its "Read by" stays theirs.
 * The {ids} form also answers `ids` (A13X): the requested ids the caller can
 * read that were still unread when this call ran — the rows it marks — so the
 * sync bus can announce each (public/js/yc-sync.js); ≤ BULK_READ_MAX by
 * construction. The {all} form answers the count only (no ids: a bus marker).
 * @returns {{marked:number, ids?:number[]}} rows newly marked
 */
async function markRead(db, userId, body) {
  const all = checkBulkBody(body);
  const uid = Number(userId);
  if (all) {
    const { branches } = await bulkAllScope(db, uid, body);
    const unread = new Set();
    for (const b of branches) {
      const [rows] = await db.query(
        `SELECT m.id FROM mail_messages m${JOINS}
          WHERE ${b.where}`,
        [SHARED_READER, ...b.params]
      );
      for (const r of rows) unread.add(Number(r.id));
    }
    return { marked: await writeRead(db, uid, [...unread]) };
  }
  if (has(body, 'mailbox_ids') || has(body, 'filters')) throw httpError(400, 'mailbox_ids / filters go with all: true');
  if (!Array.isArray(body.ids) || !body.ids.length) throw httpError(400, 'ids must be a non-empty array');
  const want = idList(body.ids, 'ids', BULK_READ_MAX);
  const scope = await readableScope(db, uid);
  const disj = scopeDisjunction(branchPlan(scope, [...scope.keys()]));
  if (!disj) return { marked: 0, ids: [] };
  // Every id answered is read once this returns, by this call or a concurrent one.
  const [rows] = await db.query(
    `SELECT m.id FROM mail_messages m
       LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id
      WHERE m.id IN (?) AND ${disj.sql} AND rs.message_fk IS NULL
      ORDER BY m.id ASC`,
    [SHARED_READER, want, ...disj.params]
  );
  const ids = (Array.isArray(rows) ? rows : []).map(r => Number(r.id));
  return { marked: await writeRead(db, uid, ids), ids };
}

/**
 * READ-ONLY twin of markRead {all} (A13X): how many rows that body would mark
 * right now — the same validation, scope and statement bodies (bulkAllScope),
 * a COUNT where markRead SELECTs the ids. Also names the
 * boxes in scope (address) so a card can say them. body: {all: true,
 * mailbox_ids?, filters?} — the {ids} form is a 400 here.
 * @returns {{count:number, mailboxes:{id:number, address:string, alias_of:number|null}[], filters:object}}
 */
async function countMarkRead(db, userId, body) {
  const all = checkBulkBody(body);
  if (!all) throw httpError(400, 'countMarkRead takes the all: true form only');
  const uid = Number(userId);
  const { ids, scope, filters, branches } = await bulkAllScope(db, uid, body);
  let count = 0;
  for (const b of branches) {
    const [[r]] = await db.query(
      `SELECT COUNT(*) AS n FROM mail_messages m${JOINS}
        WHERE ${b.where}`,
      [SHARED_READER, ...b.params]
    );
    count += Number(r && r.n) || 0;
  }
  // Named in id order (listReadable's own order is by address) so a card reads the same whoever asks.
  const mailboxes = [...ids].sort((a, b) => a - b).map(id => scope.get(id))
    .map(r => ({ id: Number(r.id), address: r.address, alias_of: r.alias_of == null ? null : Number(r.alias_of) }));
  return { count, mailboxes, filters };
}


// ─────────────────────────────────────────────────────────────────────────────
// Saved views (inbox_views) — caller-owned rows only
// ─────────────────────────────────────────────────────────────────────────────

const VIEW_COLS = 'id, name, mailbox_ids, filters, is_default, sort_order';

function shapeView(r) {
  const ids = parseJson(r.mailbox_ids);
  return {
    id: Number(r.id),
    name: r.name,
    mailbox_ids: Array.isArray(ids) && ids.length ? ids.map(Number) : null,
    filters: parseJson(r.filters) || {},
    is_default: !!Number(r.is_default),
    sort_order: Number(r.sort_order) || 0,
  };
}

async function getOwnView(db, userId, viewId) {
  const [[r]] = await db.query(
    `SELECT ${VIEW_COLS} FROM inbox_views WHERE id = ? AND user = ? LIMIT 1`,
    [viewId, Number(userId)]
  );
  if (!r) throw httpError(404, 'View not found');
  return shapeView(r);
}

async function listViews(db, userId) {
  const [rows] = await db.query(
    `SELECT ${VIEW_COLS} FROM inbox_views WHERE user = ? ORDER BY sort_order ASC, id ASC`,
    [Number(userId)]
  );
  return rows.map(shapeView);
}

/**
 * Unread per saved view: how many messages the view's list holds that are
 * unread — its mailboxes ∩ readable, its filters, through
 * scopeWhere (the list's own predicates, so the number is what opening the
 * view with Unread on shows). Inbox only (in_inbox), whatever the view's
 * all_folders says: a Sent copy is never "read" by anyone, so counting other
 * folders would count the mailbox's own outgoing mail — summary() counts the
 * Inbox for the same reason. One COUNT per view (VIEWS_MAX caps them); a view
 * whose boxes are all gone counts 0 without a query, and a stored filter that
 * no longer validates gets no count rather than failing the call.
 * @returns {{counts: Object<string, number>}} view id → unread
 */
async function viewCounts(db, userId) {
  const uid = Number(userId);
  const views = await listViews(db, uid);
  const counts = {};
  if (!views.length) return { counts };
  const scope = await readableScope(db, uid);
  const readable = [...scope.keys()].sort((a, b) => a - b);
  for (const v of views) {
    const ids = v.mailbox_ids ? readable.filter(id => v.mailbox_ids.includes(id)) : readable;
    if (!ids.length) { counts[v.id] = 0; continue; }
    let f;
    try {
      f = readFilters(v.filters || {});
      // A Sent view counts nothing: sent mail is nobody's unread (S3).
      if (f.sent_only) continue;
      f = checkFilters({ ...f, unread_only: true, all_folders: false });
    } catch (_) { continue; }
    // Direct boxes in one COUNT + one per alias slice (ALIAS SLICE, header;
    // a view combining two slices of one parent can count an overlapping
    // unread row once per slice — a view count, not a read-state write).
    const plan = branchPlan(scope, ids);
    let n = 0;
    if (plan.direct.length) {
      const where = scopeWhere(f, null);
      const [[row]] = await db.query(
        `SELECT COUNT(*) AS n FROM mail_messages m${JOINS} WHERE m.mailbox_id IN (?)${where.extra}`,
        [SHARED_READER, plan.direct, ...where.params]
      );
      n += Number(row && row.n) || 0;
    }
    for (const e of plan.aliases) {
      const w = scopeWhere(f, null, e);
      const [[row]] = await db.query(
        `SELECT COUNT(*) AS n FROM mail_messages m${JOINS} WHERE m.mailbox_id = ?${w.extra}`,
        [SHARED_READER, Number(e.alias_of), ...w.params]
      );
      n += Number(row && row.n) || 0;
    }
    counts[v.id] = n;
  }
  return { counts };
}

/** Validate a view body. `partial` = PATCH. Returns DB-shaped columns. */
async function validateView(db, userId, body, { partial }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'request body must be a JSON object');
  const allowed = ['name', 'mailbox_ids', 'filters', 'is_default', 'sort_order'];
  for (const k of Object.keys(body)) {
    if (k === 'user') throw httpError(400, 'a view always belongs to you — user is not accepted');
    if (!allowed.includes(k)) throw httpError(400, `unknown field "${k}"`);
  }
  if (partial && !Object.keys(body).length) throw httpError(400, 'no fields to update');
  const out = {};
  if (has(body, 'name') || !partial) {
    if (typeof body.name !== 'string' || !body.name.trim()) throw httpError(400, 'name is required');
    const n = body.name.trim();
    if (n.length > 64) throw httpError(400, 'name must be at most 64 characters');
    out.name = n;
  }
  if (has(body, 'mailbox_ids')) {
    const v = body.mailbox_ids;
    if (v === null || (Array.isArray(v) && !v.length)) {
      out.mailbox_ids = null;
    } else {
      if (!Array.isArray(v)) throw httpError(400, 'mailbox_ids must be an array of mailbox ids, or null for all readable');
      const ids = idList(v, 'mailbox_ids', VIEW_IDS_MAX);
      const scope = await readableScope(db, userId);
      // Same answer for "no such mailbox" and "not yours to read".
      const bad = ids.filter(id => !scope.has(id));
      if (bad.length) throw httpError(400, `mailbox ${bad[0]} is not a mailbox you can read`);
      out.mailbox_ids = JSON.stringify(ids);
    }
  }
  if (has(body, 'filters')) out.filters = JSON.stringify(strictFilters(body.filters));
  if (has(body, 'is_default')) out.is_default = toBool(body.is_default, 'is_default') ? 1 : 0;
  if (has(body, 'sort_order')) {
    const s = body.sort_order;
    if (!Number.isInteger(s) || s < -1000 || s > 1000) throw httpError(400, 'sort_order must be an integer -1000..1000');
    out.sort_order = s;
  }
  return out;
}

async function createView(db, userId, body) {
  const uid = Number(userId);
  const clean = await validateView(db, uid, body, { partial: false });
  const [[cnt]] = await db.query('SELECT COUNT(*) AS n FROM inbox_views WHERE user = ?', [uid]);
  if (Number(cnt && cnt.n) >= VIEWS_MAX) throw httpError(409, `you already have ${VIEWS_MAX} saved views — delete one first`);
  const row = {
    name: clean.name,
    mailbox_ids: has(clean, 'mailbox_ids') ? clean.mailbox_ids : null,
    filters: has(clean, 'filters') ? clean.filters : JSON.stringify({}),
    is_default: clean.is_default || 0,
    sort_order: has(clean, 'sort_order') ? clean.sort_order : 0,
  };
  const id = await withTransaction(db, async (conn) => {
    const [r] = await conn.query(
      `INSERT INTO inbox_views (user, name, mailbox_ids, filters, is_default, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [uid, row.name, row.mailbox_ids, row.filters, row.is_default, row.sort_order]
    );
    if (row.is_default) {
      await conn.query('UPDATE inbox_views SET is_default = 0 WHERE user = ? AND id <> ?', [uid, r.insertId]);
    }
    return r.insertId;
  }, { retries: 1 });
  return getOwnView(db, uid, id);
}

async function updateView(db, userId, viewId, body) {
  const uid = Number(userId);
  const id = toId(viewId, 'view id');
  const clean = await validateView(db, uid, body, { partial: true });
  await withTransaction(db, async (conn) => {
    const [[own]] = await conn.query('SELECT id FROM inbox_views WHERE id = ? AND user = ? LIMIT 1 FOR UPDATE', [id, uid]);
    if (!own) throw httpError(404, 'View not found');
    const cols = Object.keys(clean);
    await conn.query(
      `UPDATE inbox_views SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ? AND user = ?`,
      [...cols.map(c => clean[c]), id, uid]
    );
    if (clean.is_default === 1) {
      await conn.query('UPDATE inbox_views SET is_default = 0 WHERE user = ? AND id <> ?', [uid, id]);
    }
  }, { retries: 1 });
  return getOwnView(db, uid, id);
}

async function deleteView(db, userId, viewId) {
  const id = toId(viewId, 'view id');
  const [r] = await db.query('DELETE FROM inbox_views WHERE id = ? AND user = ?', [id, Number(userId)]);
  if (!r.affectedRows) throw httpError(404, 'View not found');
  return { removed: 1, id };
}


// ─────────────────────────────────────────────────────────────────────────────
// Case link (about-link machinery)
// ─────────────────────────────────────────────────────────────────────────────

/** True when the mailbox's ingest config emits this folder into the rules pipeline. */
function folderEmits(mailbox, folder) {
  const cfg = folderConfig(mailbox.ingest_folders)
    .find(([f]) => String(f).toLowerCase() === String(folder).toLowerCase());
  return !!(cfg && cfg[1].emit_to_rules);
}

/**
 * True when the ingest worker may still emit this stored message (and stamp
 * its own log row on it): an emitting folder whose new-mail cursor has not
 * passed the UID yet (in flight, or the crash window it retries), or a
 * re-key backfill that emits and has not walked past it.
 */
function emissionPending(mailbox, msg) {
  if (!folderEmits(mailbox, msg.folder)) return false;
  const states = parseJson(mailbox.ingest_state) || {};
  const stKey = Object.keys(states).find(f => f.toLowerCase() === String(msg.folder).toLowerCase());
  const st = stKey ? states[stKey] : null;
  if (!st || st.last_uid == null || msg.uid == null) return true;
  if (Number(msg.uid) > Number(st.last_uid)) return true;
  if (st.backfill_emit_after && st.backfill_uid != null && Number(msg.uid) < Number(st.backfill_uid)) return true;
  return false;
}

/**
 * A live log row some ingest source already wrote for this email, or null.
 * Keys: the RFC Message-ID (bare and bracketed — sources differ) and every
 * provider id the store holds for it, this row's and its copies' (a SiteGround
 * box forwarding into the Workspace inbox has its Gmail-keyed twin there).
 * email_ingest_executions.message_id is indexed; the log JOIN drops rows whose
 * log entry was deleted. Execution rows are per source, so this is the only
 * place a cross-source match is made — by design, for linking only.
 */
async function priorLogId(conn, msg) {
  const keys = new Set();
  if (msg.provider_id) keys.add(String(msg.provider_id));
  if (msg.message_id) {
    keys.add(String(msg.message_id));
    keys.add(`<${msg.message_id}>`);
    const [twins] = await conn.query(
      'SELECT DISTINCT provider_id FROM mail_messages WHERE message_id = ? AND provider_id IS NOT NULL',
      [msg.message_id]
    );
    for (const t of twins) keys.add(String(t.provider_id));
  }
  if (!keys.size) return null;
  const [[ex]] = await conn.query(
    `SELECT e.log_id FROM email_ingest_executions e JOIN log l ON l.log_id = e.log_id
      WHERE e.message_id IN (?) ORDER BY e.id ASC LIMIT 1`,
    [[...keys]]
  );
  return ex ? Number(ex.log_id) : null;
}

/**
 * The log row that ALREADY carries an unstamped message, or null — caseLink's
 * resolution after the stamp, in its order: the lowest-id COPY of the same
 * mail (another mailbox or folder) carrying a stamp — link THAT row rather
 * than logging the email twice — else another source's row (priorLogId:
 * e.g. the `gmail-firm` rows logged under Gmail's id before dedup-A).
 * Subject-blind, like the copy rule: a different email that reuses the
 * Message-ID (the CONTENT-AWARE RFC KEY's case) is found only when it has no
 * stamp of its own. Shared by caseLink and caseUnlink (A13X); Casey v1's cards
 * mirrored it read-only until v1 retired (Casey v2 S6, 2026-11-24).
 */
async function existingLogId(conn, msg) {
  if (msg.message_id) {
    const [[cp]] = await conn.query(
      `SELECT log_id FROM mail_messages
        WHERE message_id = ? AND id <> ? AND log_id IS NOT NULL
        ORDER BY id ASC LIMIT 1`,
      [msg.message_id, msg.id]
    );
    if (cp) return Number(cp.log_id);
  }
  return priorLogId(conn, msg);
}

/** The earlier of two instants (either may be null). */
function earliest(a, b) {
  if (a && b) return a.getTime() <= b.getTime() ? a : b;
  return a || b || null;
}

/**
 * Link a message to a case via its log row's about-link (about_type 'case').
 * body: { case_id }. Reuses a log row that already carries the email (its own
 * stamp, a copy's, or another source's); only otherwise creates one (header).
 * @returns {{id, log_id, log_created:boolean, case:{case_id, case_number}}}
 */
async function caseLink(db, userId, messageId, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'request body must be a JSON object');
  for (const k of Object.keys(body)) {
    if (k !== 'case_id') throw httpError(400, `unknown field "${k}"`);
  }
  const caseIdRaw = typeof body.case_id === 'string' ? body.case_id.trim() : (typeof body.case_id === 'number' ? String(body.case_id) : '');
  if (!CASE_ID_RE.test(caseIdRaw)) throw httpError(400, 'case_id is required');

  const v = await loadVisible(db, userId, messageId);
  const [[cs]] = await db.query(
    'SELECT case_id, case_number, case_number_full FROM cases WHERE case_id = ? LIMIT 1', [caseIdRaw]
  );
  if (!cs) throw httpError(404, 'Case not found');

  const result = await withTransaction(db, async (conn) => {
    const [[msg]] = await conn.query(
      `SELECT id, mailbox_id, folder, uid, message_id, provider_id, from_addr, to_addrs, subject, date,
              ingested_at, (ingested_at > NOW() - INTERVAL ? MINUTE) AS fresh,
              body_text, body_html, log_id
         FROM mail_messages WHERE id = ? LIMIT 1 FOR UPDATE`,
      [STORE_ONLY_GRACE_MIN, v.id]
    );
    if (!msg) throw httpError(404, 'Message not found');
    let logId = msg.log_id == null ? null : Number(msg.log_id);
    let created = false;

    if (!logId) logId = await existingLogId(conn, msg);

    if (!logId) {
      const [[mb]] = await conn.query(
        'SELECT id, ingest_folders, ingest_state FROM mailboxes WHERE id = ? LIMIT 1', [msg.mailbox_id]
      );
      if (mb && emissionPending(mb, msg)) {
        throw httpError(409, 'This message is still being processed by the mail sync — try again in a few minutes.');
      }
      if (mb && !folderEmits(mb, msg.folder) && Number(msg.fresh)) {
        throw httpError(409, `This email arrived in the last few minutes and another mail sync may still log it — try again in about ${STORE_ONLY_GRACE_MIN} minutes.`);
      }
      const fromEmail = emailsIn(msg.from_addr)[0] || '';
      const toList = emailsIn(msg.to_addrs);
      const direction = inferDirection(fromEmail, firmDomains());
      const otherParty = direction === 'incoming' ? fromEmail : (toList[0] || '');
      if (!otherParty) throw httpError(422, 'This message has no usable address to log it under.');
      // The text the worker would have emitted (text part, else derived from
      // the HTML) — never raw mail HTML into the firm-visible log.
      // Scrubbed again (lib/accountMailScrub.js): text derived from stored HTML can rejoin a link its markup had cut.
      let message = scrub(emitText(msg.body_text, msg.body_html).text || '');
      if (message.length > LOG_MESSAGE_SOFT_CAP) message = message.slice(0, LOG_MESSAGE_SOFT_CAP) + '…[truncated]';
      const subject = scrub(msg.subject == null ? '' : String(msg.subject));
      const to = toList.join(', ');
      const r = await logService.createLogEntry(conn, {
        type: 'email',
        link_type: 'email',
        link_id: otherParty,
        about_type: 'case',
        about_id: cs.case_id,
        by: Number(userId),
        data: { From: fromEmail, To: to, Subject: subject, Message: message },
        extra: {
          source: 'mailbox-hub',
          mailbox_id: Number(msg.mailbox_id),
          mail_message_id: Number(msg.id),
          message_id: msg.message_id || null,
          folder: msg.folder,
        },
        from: fromEmail,
        to,
        subject,
        message,
        direction,
        // When it was sent — but never after the worker stored it: the Date
        // header is sender-supplied, and a future-dated one would sit at the
        // top of the case log for good.
        date: earliest(toDate(msg.date), toDate(msg.ingested_at)),
      });
      logId = Number(r.log_id);
      created = true;
    }

    if (msg.log_id == null) {
      await conn.query('UPDATE mail_messages SET log_id = ? WHERE id = ? AND log_id IS NULL', [logId, msg.id]);
    }
    if (!created) {
      try {
        await logService.setLogAbout(conn, { log_id: logId, about_type: 'case', about_id: cs.case_id });
      } catch (err) {
        if (err && err.code === 'LOG_NOT_FOUND') {
          throw httpError(409, 'The log entry this message points at no longer exists.');
        }
        throw err;
      }
    }
    return { id: Number(msg.id), log_id: logId, log_created: created };
  }, { retries: 1 });

  return { ...result, case: { case_id: cs.case_id, case_number: cs.case_number_full || cs.case_number || null } };
}

// The 409 texts the unlink answers (UNLINK, header). Pinned by the hub, the
// Casey card's prediction and tests — change them together.
const UNLINK_NOT_LOGGED = 'This message is not on a case: it is not on the log.';
const UNLINK_LOG_GONE = 'The log entry this message points at no longer exists.';
function unlinkNotOnCase(aboutType, aboutId) {
  return `This message is not on a case: its log entry is on the firm log${aboutType ? ` (attributed to ${aboutType} ${aboutId})` : ''}, not on a case.`;
}

/**
 * Take a message's log row OFF its case (UNLINK, header): the about-link is
 * cleared (logService.setLogAbout, about_type null). The log row — found with
 * caseLink's own lookups (the stamp, else existingLogId: a copy's stamp, else
 * another source's row) — is kept, as is the message's stamp; nothing is
 * created, deleted or stamped. 409 when there is nothing to take off: no log
 * row, a log row that is not about a case (its attribution said), or a dead
 * stamp — each in its own words, so a repeat refuses instead of writing.
 * @returns {{id, log_id, case:{case_id, case_number}}} the case it came OFF
 */
async function caseUnlink(db, userId, messageId) {
  const v = await loadVisible(db, userId, messageId);
  return withTransaction(db, async (conn) => {
    const [[msg]] = await conn.query(
      'SELECT id, message_id, provider_id, log_id FROM mail_messages WHERE id = ? LIMIT 1 FOR UPDATE', [v.id]
    );
    if (!msg) throw httpError(404, 'Message not found');
    let logId = msg.log_id == null ? null : Number(msg.log_id);
    if (!logId) logId = await existingLogId(conn, msg);
    if (!logId) throw httpError(409, UNLINK_NOT_LOGGED);
    const [[lr]] = await conn.query(
      `SELECT l.log_about_type, l.log_about_id, c.case_number, c.case_number_full
         FROM log l LEFT JOIN cases c ON l.log_about_type = 'case' AND c.case_id = l.log_about_id
        WHERE l.log_id = ? LIMIT 1`,
      [logId]
    );
    // A stamp (or a copy's) pointing at a deleted row: caseLink's 409, same
    // words. existingLogId's source lookup JOINs log, so only a stamp gets here.
    if (!lr) throw httpError(409, UNLINK_LOG_GONE);
    const aboutType = lr.log_about_type == null ? null : String(lr.log_about_type);
    const aboutId = lr.log_about_id == null ? null : String(lr.log_about_id);
    if (aboutType !== 'case' || !aboutId) throw httpError(409, unlinkNotOnCase(aboutType, aboutId));
    try {
      await logService.setLogAbout(conn, { log_id: logId, about_type: null });
    } catch (err) {
      if (err && err.code === 'LOG_NOT_FOUND') throw httpError(409, UNLINK_LOG_GONE);
      throw err;
    }
    return { id: Number(msg.id), log_id: logId, case: { case_id: aboutId, case_number: lr.case_number_full || lr.case_number || null } };
  }, { retries: 1 });
}


module.exports = {
  ftQueryOf, FT_STOPWORDS, FT_MIN_TOKEN, FT_MAX_WORDS, // comms-polish-2 C1
  summary,
  listMessages,
  getThread,
  getMessage,
  setRead,
  markRead,
  listViews,
  viewCounts,
  createView,
  updateView,
  deleteView,
  caseLink,
  caseUnlink,
  countMarkRead,
  UNLINK_NOT_LOGGED,
  UNLINK_LOG_GONE,
  unlinkNotOnCase,
  loadVisible,
  related,
  firstSeen,
  listImageSenders,
  trustImageSender,
  untrustImageSender,
  // exported for tests
  senderOf,
  addressList,
  AUTOMATED_RE,
  CLIENT_FILTER_RECIPIENTS,
  firmAddressPattern,
  CLIENT_RELATIONS,
  RELATED_CASES_PER_CONTACT,
  emissionPending,
  folderEmits,
  STORE_ONLY_GRACE_MIN,
  // A13 (Ask Casey mail triage): the case-link card predicts caseLink's log
  // row — the same cross-source lookup and the same text cap — read-only.
  priorLogId,
  existingLogId,
  strictFilters,
  LOG_MESSAGE_SOFT_CAP,
  emailsIn,
  placeOf,
  referencedCids,
  markInline,
  parseCursor,
  cursorOf,
  FILTER_KEYS,
  NOT_FILED_WHERE,
  attachFiled,
  SENT_WHERE,
  ALIAS_WHERE,
  ALIAS_SENT_WHERE,
  ALIAS_INBOX_WHERE,
  aliasAddrRe,
  aliasSliceParams,
  sliceMatchJs,
  placeInSlice,
  aliasFor,
  messageAliasEntry,
  branchPlan,
  scopeDisjunction,
  SEND_ONLY_SQL,
  sendOnlyIds,
  SENT_FOLDER_SQL_RE,
  SENT_LABEL,
  LIST_COLS,
  PAGE_MAX,
  THREAD_MAX,
  BULK_READ_MAX,
  labelsOf,
  // S2P
  logStatusFor,
  sentByFor,
  attachSentBy,
  readByFor,
  mergeCopies,
  collapse,
  statusRank,
  LOG_STATUS_RANK,
  EXEC_STATE,
  syncOf,
  SYNC_STALE_MIN,
};
