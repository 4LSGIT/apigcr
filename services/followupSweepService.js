// services/followupSweepService.js
//
/**
 * Follow-ups F1 — the sweep (ref/FOLLOWUPS_DESIGN.md §4, §5, §13 "As built — F1").
 *
 * One bounded tick: read the communications that arrived since the last tick,
 * keep ONE open item per party waiting on the firm, and close it when the firm
 * answers. No AI, no sends, no triage fields (category, needs_reply, want …
 * stay NULL until F2).
 *
 * SOURCES (keyset in SQL — never the entityCommsService JS feed):
 *   mail_messages      by id (PRIMARY), the mailboxes followup_mailbox_ids names
 *   phone_event_log    by id (PRIMARY), every line but followup_excluded_lines
 *   comms_transcripts  by (updated_at, id) — idx_ct_updated, added by F1
 * Each source's position is a followup_cursors row. The migration seeds the
 * rows at "now"; scripts/followupsF1Migrate.js --backfill-days N moves them back.
 *
 * COMMIT LAG (COMMIT_LAG_S). An auto-increment id is taken at INSERT and becomes
 * visible at COMMIT, so a lower id can appear after a higher one was read; and
 * a send's log row (rc_messages_log / email_log, fire-and-forget) can land after
 * the provider's echo. A batch therefore stops at the first row younger than
 * COMMIT_LAG_S by OUR clock (ingested_at / processed_at / updated_at — never a
 * sender's header), so every row is read only once the rows around it have had
 * that long to commit. The transcripts keyset reads (updated_at, id) > cursor,
 * and only rows at least COMMIT_LAG_S old: a row rewritten in the cursor's
 * own second after the read would need a write that late, so the tie on
 * updated_at is re-read safely by the id half of the key.
 *
 * ORDER. Each round reads one batch per source and processes them as ONE
 * stream in event time (a k-way merge that keeps each source in id order), up
 * to the frontier — the earliest last-row time among sources whose batch was
 * full. So "the person texted, the firm emailed back" closes the item even
 * though mail is a different source from texts. Event time: mail
 * LEAST(date, ingested_at) (the Date header can lie; never later than we saw
 * it), texts the earlier of raw_extra.ts and processed_at (textTime), calls
 * raw_extra.started_at, transcripts updated_at. A text ts more than
 * TEXT_TS_MAX_EARLY_S before processed_at is not believed (counted).
 *
 * EXACTLY ONCE. Every applied event writes its item change, its
 * followup_events row and its source's cursor in ONE transaction, so a tick
 * that dies mid-batch resumes after the last applied row and counts nothing
 * twice. The cursor write only moves forward and must hit its row: a second
 * tick running beside one whose lock connection died stops (CURSOR_MOVED)
 * instead of applying a row again. Rows that change nothing (drops, an outbound with no open item) only
 * move the cursor, flushed at the end of the round — re-reading them after a
 * crash changes nothing.
 *
 * PARTY. contact:<id> when an ACTIVE contact_phones / contact_emails row
 * (end_date IS NULL — both are unique while active) holds the identifier,
 * else phone:<10 digits>, else email:<lowercased bare address>. At the start
 * of each round the open phone:/email: items whose identifier NOW resolves
 * (a join on the active-uniq columns, so unresolvable ones never crowd the
 * scan) are re-resolved: an identifier
 * that now belongs to a contact re-keys its item to contact:<id> (event
 * rekeyed) when the contact has no open item, and folds into it otherwise
 * (the loser closes merged — event merged on it, absorbed on the winner).
 *
 * INBOUND upserts the party's one open item (open_uniq = party_key while open
 * or snoozed; a racing second insert is ER_DUP_ENTRY / a deadlock and is
 * re-run against the winner's row). A snoozed item that gets a new inbound
 * re-opens.
 *
 * OUTBOUND closes the party's open item `replied` when it is later than
 * last_inbound_at AND a person sent it: typed outside YisraCase, or sent
 * through YisraCase by a signed-in staff member (design §5 step 4: an
 * automated send must never answer a person). A send's log row says which:
 * sent_by >= 1 is a staff users.user (Follow-ups F1b); 0 is an automation or an
 * API key, NULL a row written before F1b — neither is a person, so a matching
 * log row with sent_by NULL or < 1 makes the send YisraCase's own (never
 * `IS NOT NULL`: 0 is the automation). Per channel, a person's send is:
 *   text  no rc_messages_log success row, other than one with sent_by >= 1,
 *         whose rc_response.id equals the echo's raw_extra.provider_message_id
 *         (both read as JSON text — an RC numeric id and a Quo "AC…" id compare
 *         as strings);
 *   mail  \Sent / a Sent folder (mailReadService SENT_WHERE) AND no email_log
 *         'outbound-%' row, other than one with sent_by >= 1, whose message_id
 *         is the row's provider_id (the gmail adapter logs the Gmail API id
 *         = mail_messages.provider_id), its Message-ID, or its Message-ID in
 *         angle brackets (the smtp adapter logs nodemailer's messageId
 *         bracketed; mail_messages strips them), AND, when From is the
 *         email_automations address, such a row with sent_by >= 1 exists. The
 *         pabbly adapter logs PABBLY-<ms>,
 *         which joins nothing (ref/plans.md);
 *   call  outgoing, connected (provider_status 'Call connected' / 'completed'),
 *         ended − started ≥ followup_reply_call_min_s.
 * The From rule: mail from the automations address is a person's only when its
 * log row names a staff member (since 2026-12-24, when the address became a
 * mailbox people can send from; before, it never closed). With no matching log
 * row it stays automated: a system send can go unlogged. Two log rows for
 * one send, one staff and one not, read as YisraCase's own (the safe side: the
 * item stays open).
 *
 * TRANSCRIPTS only mark: an incoming call's open item gains the voicemail
 * channel when its summary says reached_voicemail === true or its media is a
 * voicemail. They never open or close an item. Restricted media are skipped.
 *
 * MAIL BACKLOG. A mail row stored more than MAIL_BACKLOG_HORIZON_S after its
 * Date header is old mail a new folder or a re-key just stored (backlog), and
 * one dated more than MAIL_FUTURE_SKEW_S after it was stored has an unknown
 * age (date_future): both are dropped, never read as fresh. A text the
 * delivery sync recovered as history (raw_extra.backfill) is dropped too.
 *
 * HARD DROPS (design §5 step 5) are counted in the tick's result — which the
 * recurring job stores in job_results.output_data — by source.reason, with
 * label drops per label and sender-pattern drops listing the dropped
 * addresses (capped at limits.droppedSendersCap, addresses only).
 *
 * Gated on followup_sweep_enabled (on unless '0'; seeded '0'). The tick lock
 * (GET_LOCK) makes a second concurrent tick return { skipped: 'locked' }.
 */

'use strict';

const LOCK_EXPR = "CONCAT('followup_sweep:', IF(CHAR_LENGTH(DATABASE()) > 32, LEFT(SHA2(DATABASE(), 256), 32), DATABASE()))";
/** Seconds a row must be old (by our clock) before a tick reads it — see COMMIT LAG above. */
const COMMIT_LAG_S = 60;
/**
 * A mail row stored more than this long after its own Date header is BACKLOG,
 * not new mail: a folder newly added to a mailbox's ingest, or a UIDVALIDITY
 * re-key, stores old messages as NEW rows (ids above the cursor). The mailbox
 * ingest never emits such history to the rules either (mailboxIngestService
 * "HISTORY IS NEVER EMITTED"; a re-key emits only what was delivered after it
 * last looked). Live mailbox 2, 60 days to 2026-12-09: 6,485 of 6,702 rows
 * stored < 10 min after Date, 122 within a day, 1 within 3 days, 3 a year old
 * (a re-surfaced thread). Cost: an ingest outage longer than this drops the
 * mail it catches up on (counted as backlog).
 */
const MAIL_BACKLOG_HORIZON_S = 3 * 86_400;
/** A Date header more than this far AFTER ingested_at is a lie: the row's age is unknown, so it is not fresh either. */
const MAIL_FUTURE_SKEW_S = 86_400;
/**
 * A text's raw_extra.ts more than this long BEFORE processed_at is not
 * believed (an epoch in seconds read as ms, a conversation-level time): the
 * row's processed_at is used and the tick counts it (text_ts_ignored). Live,
 * 90 days to 2026-12-09, rows not marked backfill: max gap 152,456 s (42 h,
 * delivery-sync recoveries), 13 over a day, none over 7 days (backfill rows,
 * skipped anyway, reach 141 days).
 */
const TEXT_TS_MAX_EARLY_S = 7 * 86_400;
const KEYS = Object.freeze({
  enabled: 'followup_sweep_enabled',
  mailboxes: 'followup_mailbox_ids',
  excludedLines: 'followup_excluded_lines',
  dropLabels: 'followup_drop_labels',
  dropSenders: 'followup_drop_senders',
  callMinS: 'followup_reply_call_min_s',
});
const DEFAULT_CALL_MIN_S = 60;
const SOURCES = Object.freeze(['mail_messages', 'phone_event_log', 'comms_transcripts']);
/** Provider statuses of an outgoing call that reached a person's line (adapter vocabulary, not tenant config). */
const CONNECTED_STATUSES = new Set(['call connected', 'completed']);
const CHANNELS = Object.freeze(['email', 'sms', 'call', 'voicemail', 'web']);
const STATES = Object.freeze(['open', 'snoozed', 'done', 'dismissed']);
const CLOSE_REASONS = Object.freeze(['replied', 'manual', 'dismissed', 'no_reply_needed', 'merged',
  'expired']);   // T5: an unknown caller who left no message, folded for N days (services/followupExpiryService.js; state dismissed)
const EVENT_ACTIONS = Object.freeze(['opened', 'inbound', 'reopened', 'replied', 'marked', 'rekeyed', 'merged', 'absorbed',
  'triaged', 'dismissed', 'no_reply_needed', 'triage_failed', 'restored',   // F2 triage; 'restored' is written by F4
  'done', 'snoozed', 'not_needed', 'reassigned', 'task_made',   // F4: a person's action on the page (services/followupActionService.js)
  'flagged',   // F4b: a person flagged the item for review (services/followupFlagService.js) — the item itself unchanged
  'expired']);   // T5: the system closed an unknown caller folded for N days (services/followupExpiryService.js)

/** Knobs, read at call time (tests shrink them). */
const limits = {
  batch: 500,              // rows per source per round
  tickBudgetMs: 120_000,   // a recurring tick starts no new round after this
  sourceRefs: 10,          // source_refs kept per item, newest first
  droppedSendersCap: 50,   // distinct sender addresses listed per tick
  rekeyScan: 500,          // open phone:/email: items re-resolved per round
};

// ─────────────────────────────────────────────────────────────
// Pure helpers
// ─────────────────────────────────────────────────────────────

const asJson = (v) => {
  if (v == null) return null;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch (_) { return null; }
};

/** Address tokens of a display list ("Name <a@b>, c@d") — split, never a backtracking regex. */
function addressTokens(text) {
  if (text == null) return [];
  const out = [];
  for (const t of String(text).split(/[\s,;<>"'()[\]:]+/)) {
    const at = t.indexOf('@');
    if (at > 0 && at === t.lastIndexOf('@') && at < t.length - 1) out.push(t.toLowerCase());
  }
  return out;
}

/** The bare sender address of a from_addr display form, lowercased; null when none. */
function bareAddress(display) {
  if (display == null) return null;
  const s = String(display);
  const lt = s.lastIndexOf('<');
  if (lt >= 0) {
    const gt = s.indexOf('>', lt);
    const inner = addressTokens(s.slice(lt + 1, gt < 0 ? undefined : gt));
    if (inner.length) return inner[0];
  }
  const toks = addressTokens(s);
  return toks.length ? toks[toks.length - 1] : null;
}

/**
 * Glob match, `*` = any run, case-insensitive, whole string. Literal segments
 * are found left to right with indexOf (greedy-leftmost is exact for a
 * star-only glob) — no regex is built from configuration.
 */
function globMatch(pattern, text) {
  const p = String(pattern).toLowerCase();
  const t = String(text).toLowerCase();
  const segs = p.split('*');
  if (segs.length === 1) return p === t;
  const first = segs[0];
  const last = segs[segs.length - 1];
  if (!t.startsWith(first)) return false;
  if (t.length - last.length < first.length) return false;
  if (!t.endsWith(last)) return false;
  let pos = first.length;
  const end = t.length - last.length;
  for (let i = 1; i < segs.length - 1; i++) {
    const seg = segs[i];
    if (seg === '') continue;
    const at = t.indexOf(seg, pos);
    if (at < 0 || at + seg.length > end) return false;
    pos = at + seg.length;
  }
  return true;
}

/** The first configured drop label that `label` is, or sits under ("Marketing" covers "Marketing/Linkedin"). */
function droppedLabel(labels, dropLabels) {
  for (const l of labels) {
    if (typeof l !== 'string') continue;
    for (const d of dropLabels) if (l === d || l.startsWith(d + '/')) return d;
  }
  return null;
}

const SENT_FOLDER_JS = /(^|[./])(sent|sent items|sent messages|sent mail)$/i;
const tenDigits = (v) => (typeof v === 'string' && /^\d{10}$/.test(v) ? v : null);
const isoOrNull = (v) => { const d = v instanceof Date ? v : (v ? new Date(v) : null); return d && !isNaN(d) ? d : null; };

// ─────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────

async function readConfig(db) {
  const { getSettings } = require('./settingsService'); // lazy require (convention)
  const raw = await getSettings(db, Object.values(KEYS));
  const problems = [];
  const str = (k) => (raw[k] == null ? '' : String(raw[k]).trim());

  const enabled = str(KEYS.enabled) !== '0';

  const mailboxIds = [];
  for (const p of str(KEYS.mailboxes).split(',').map((x) => x.trim()).filter(Boolean)) {
    if (/^[1-9]\d{0,9}$/.test(p)) mailboxIds.push(Number(p));
    else problems.push(`${KEYS.mailboxes}: ${JSON.stringify(p.slice(0, 20))} is not a mailbox id`);
  }

  const excludedLines = new Set();
  for (const p of str(KEYS.excludedLines).split(',').map((x) => x.trim()).filter(Boolean)) {
    if (/^\d{10}$/.test(p)) excludedLines.add(p);
    else problems.push(`${KEYS.excludedLines}: ${JSON.stringify(p.slice(0, 20))} is not a 10-digit line`);
  }

  const list = (k, ok) => {
    const v = str(k);
    if (v === '') return [];
    const a = asJson(v);
    if (!Array.isArray(a) || !a.every(ok)) { problems.push(`${k} is not a JSON list of non-empty strings`); return []; }
    return a.map((x) => x.trim());
  };
  const dropLabels = list(KEYS.dropLabels, (x) => typeof x === 'string' && x.trim() !== '');
  const dropSenders = list(KEYS.dropSenders, (x) => typeof x === 'string' && x.trim() !== '' && !/\s/.test(x.trim()));

  let callMinS = DEFAULT_CALL_MIN_S;
  const c = str(KEYS.callMinS);
  if (c !== '') {
    if (/^\d{1,4}$/.test(c) && Number(c) <= 3600) callMinS = Number(c);
    else problems.push(`${KEYS.callMinS} = ${JSON.stringify(c.slice(0, 20))} is not whole seconds 0–3600`);
  }
  return { enabled, mailboxIds, excludedLines, dropLabels, dropSenders, callMinS, problems };
}

/** The firm's own identity for this tick: every mailbox address, the firm domains, every line, the automations sender. */
async function readFirm(db) {
  const firmConfig = require('../lib/firmConfig');            // lazy require (convention)
  await firmConfig.prime();
  const { firmDomains } = require('./emailIngestService');     // lazy require (convention)
  const [boxes] = await db.query('SELECT LOWER(address) AS a FROM mailboxes');
  const [lines] = await db.query('SELECT phone_number FROM phone_lines');
  const auto = firmConfig.cfg('email_automations');
  return {
    addresses: new Set(boxes.map((r) => r.a).filter(Boolean)),
    domains: [...firmDomains()].map((d) => String(d).toLowerCase().replace(/^@/, '')),
    lines: new Set(lines.map((r) => String(r.phone_number))),
    automations: auto ? bareAddress(auto) : null,
  };
}

/** A sent mail's recipients: To and Cc minus the firm's own addresses (F2 triage reuses it). */
function mailRecipients(r, firm) {
  return [...new Set([...addressTokens(r.to_addrs), ...addressTokens(r.cc_addrs)])].filter((a) => !isFirmAddress(firm, a));
}

function isFirmAddress(firm, addr) {
  if (!addr) return false;
  if (firm.addresses.has(addr)) return true;
  const dom = addr.slice(addr.lastIndexOf('@') + 1);
  return firm.domains.some((d) => dom === d || dom.endsWith('.' + d));
}

// ─────────────────────────────────────────────────────────────
// Cursors + reads
// ─────────────────────────────────────────────────────────────

async function readCursors(db) {
  const [rows] = await db.query('SELECT source, last_id, last_ts FROM followup_cursors WHERE source IN (?)', [SOURCES]);
  const by = Object.fromEntries(rows.map((r) => [r.source, { id: Number(r.last_id), ts: r.last_ts }]));
  for (const s of SOURCES) if (!by[s]) throw new Error(`followup_cursors has no ${s} row — run scripts/followupsF1Migrate.js --apply`);
  return by;
}

/**
 * "YisraCase sent it, and no staff member is named" (step 4, F1b): a matching
 * log row whose sent_by satisfies `cond`. F1 reads it with the default cond
 * (NULL or < 1); triage (F2) also reads it with `e.sent_by = 0` /
 * `r.sent_by = 0` to tell an automation from a pre-F1b row. The mail
 * fragment expects the alias m (mail_messages), the phone one p.
 */
// OPEN QUESTION (AI users, ref/MCP_OAUTH_DESIGN.md §14.6): sent_by >= 1 is read here as "a staff person replied". A send recorded under an AI user (users.user_type = 2) has sent_by >= 1 too; whether that closes a follow-up as a person's reply is not decided, and nothing here tells the two apart.
const VIA_APP_MAIL_SQL = (cond = '(e.sent_by IS NULL OR e.sent_by < 1)') =>
  `(EXISTS (SELECT 1 FROM email_log e WHERE e.message_id = m.provider_id AND e.source LIKE 'outbound-%' AND ${cond})
             OR EXISTS (SELECT 1 FROM email_log e WHERE e.message_id = m.message_id AND e.source LIKE 'outbound-%' AND ${cond})
             OR EXISTS (SELECT 1 FROM email_log e WHERE e.message_id = CONCAT('<', m.message_id, '>') AND e.source LIKE 'outbound-%' AND ${cond}))`;
const VIA_APP_PHONE_SQL = (cond = '(r.sent_by IS NULL OR r.sent_by < 1)') =>
  `(p.event_type = 'sms' AND p.direction = 'outgoing' AND EXISTS (
               SELECT 1 FROM rc_messages_log r
                WHERE r.status = 'success'
                  AND ${cond}   -- a staff send (>= 1) is a reply (F1b)
                  AND JSON_UNQUOTE(JSON_EXTRACT(r.rc_response, '$.id'))
                      = JSON_UNQUOTE(JSON_EXTRACT(p.raw_extra, '$.provider_message_id'))))`;

async function readMail(db, cfg, cur) {
  if (!cfg.mailboxIds.length) return { rows: [], full: false, skipped: 'no_mailboxes' };
  const { SENT_WHERE, SENT_LABEL, SENT_FOLDER_SQL_RE } = require('./mailbox/mailReadService'); // lazy require (convention)
  const [rows] = await db.query(
    `SELECT m.id, m.mailbox_id, m.folder, m.from_addr, m.to_addrs, m.cc_addrs, m.gmail_labels, m.in_inbox,
            m.provider_id, m.message_id,
            LEAST(COALESCE(m.date, m.ingested_at), m.ingested_at) AS at,
            (m.ingested_at > UTC_TIMESTAMP() - INTERVAL ${COMMIT_LAG_S} SECOND) AS young,
            COALESCE(${SENT_WHERE}, 0) AS is_sent,
            m.date, m.ingested_at,
            -- three equality probes, each a ref on idx_email_log_message_id (an IN or OR over
            -- the outer row's columns degrades to a scan per row — EXPLAINed 2026-12-09)
            -- sent_by: a staff send (>= 1) is a person's reply; 0 / NULL are not (F1b)
            ${VIA_APP_MAIL_SQL()} AS via_app,
            ${VIA_APP_MAIL_SQL('e.sent_by >= 1')} AS via_staff
       FROM mail_messages m
      WHERE m.id > ? AND m.mailbox_id IN (?)
      ORDER BY m.id
      LIMIT ?`,
    [SENT_LABEL, SENT_FOLDER_SQL_RE, cur.id, cfg.mailboxIds, limits.batch]);
  return cut(rows);
}

async function readPhone(db, cfg, cur) {
  const [rows] = await db.query(
    `SELECT p.id, p.event_type, p.direction, p.other_party, p.line_number, p.suppressed, p.processed_at,
            p.raw_extra,
            (p.processed_at > UTC_TIMESTAMP() - INTERVAL ${COMMIT_LAG_S} SECOND) AS young,
            ${VIA_APP_PHONE_SQL()} AS via_app
       FROM phone_event_log p
      WHERE p.id > ?
      ORDER BY p.id
      LIMIT ?`,
    [cur.id, limits.batch]);
  return cut(rows);
}

async function readTranscripts(db, cfg, cur) {
  const ts = cur.ts || new Date(0);
  const [rows] = await db.query(
    `SELECT t.id, t.updated_at, t.summary, m.kind AS media_kind, m.restricted,
            p.id AS phone_event_id, p.direction, p.other_party, p.line_number, p.suppressed, p.raw_extra
       FROM comms_transcripts t
       JOIN comms_media m ON m.id = t.media_id
       LEFT JOIN phone_event_log p ON p.id = t.phone_event_id
      WHERE (t.updated_at > ? OR (t.updated_at = ? AND t.id > ?))
        AND t.updated_at <= UTC_TIMESTAMP() - INTERVAL ${COMMIT_LAG_S} SECOND
      ORDER BY t.updated_at, t.id
      LIMIT ?`,
    [ts, ts, cur.id, limits.batch]);
  return { rows, full: rows.length === limits.batch };
}

/** Keep the id-ordered prefix older than the commit lag. */
function cut(rows) {
  const full = rows.length === limits.batch;
  const i = rows.findIndex((r) => Number(r.young) === 1);
  return i < 0 ? { rows, full } : { rows: rows.slice(0, i), full: false, held: rows.length - i };
}

// ─────────────────────────────────────────────────────────────
// Classification: row → event (or a drop)
// ─────────────────────────────────────────────────────────────

function dropOf(out, key, n = 1) { out.dropped[key] = (out.dropped[key] || 0) + n; }

function classifyMail(r, cfg, firm, out) {
  const at = isoOrNull(r.at);
  const labels = asJson(r.gmail_labels) || [];
  const isSent = Number(r.is_sent) === 1;
  const base = { src: 'mail_messages', id: Number(r.id), at, ref: { t: 'mail_messages', id: Number(r.id) } };
  if (!at) { dropOf(out, 'mail_messages.no_time'); return { ...base, kind: 'skip' }; }
  const date = isoOrNull(r.date);
  const stored = isoOrNull(r.ingested_at);
  if (date && stored) {
    if (stored - date > MAIL_BACKLOG_HORIZON_S * 1000) { dropOf(out, 'mail_messages.backlog'); return { ...base, kind: 'skip' }; }
    if (date - stored > MAIL_FUTURE_SKEW_S * 1000) { dropOf(out, 'mail_messages.date_future'); return { ...base, kind: 'skip' }; }
  }
  if (isSent) {
    const from = bareAddress(r.from_addr);
    if (Number(r.via_app) === 1) { dropOf(out, 'mail_messages.outbound_via_app'); return { ...base, kind: 'skip' }; }
    if (firm.automations && from === firm.automations && Number(r.via_staff) !== 1) { dropOf(out, 'mail_messages.outbound_automations'); return { ...base, kind: 'skip' }; }
    const rcpts = mailRecipients(r, firm);
    if (!rcpts.length) { dropOf(out, 'mail_messages.outbound_firm_only'); return { ...base, kind: 'skip' }; }
    return { ...base, kind: 'out', channel: 'email', ids: rcpts.map((a) => `email:${a}`) };
  }
  const from = bareAddress(r.from_addr);
  if (!from) { dropOf(out, 'mail_messages.no_sender'); return { ...base, kind: 'skip' }; }
  if (isFirmAddress(firm, from)) { dropOf(out, 'mail_messages.firm_sender'); return { ...base, kind: 'skip' }; }
  if (cfg.dropSenders.some((p) => globMatch(p, from))) {
    dropOf(out, 'mail_messages.drop_sender');
    out.dropped_senders_total++;
    if (!out.dropped_senders.includes(from) && out.dropped_senders.length < limits.droppedSendersCap) out.dropped_senders.push(from);
    return { ...base, kind: 'skip' };
  }
  const dl = droppedLabel(labels, cfg.dropLabels);
  if (dl) {
    dropOf(out, 'mail_messages.drop_label');
    out.dropped_labels[dl] = (out.dropped_labels[dl] || 0) + 1;
    return { ...base, kind: 'skip' };
  }
  const userLabelled = labels.some((l) => typeof l === 'string' && !l.startsWith('\\'));
  if (Number(r.in_inbox) !== 1 && !userLabelled) { dropOf(out, 'mail_messages.not_inbox'); return { ...base, kind: 'skip' }; }
  return { ...base, kind: 'in', channel: 'email', ids: [`email:${from}`] };
}

function phoneCommon(r, cfg, firm, out, src) {
  const extra = asJson(r.raw_extra) || {};
  if (Number(r.suppressed) === 1) { dropOf(out, `${src}.suppressed`); return null; }
  if (extra.firmToFirm === true || extra.firmToFirm === 'true') { dropOf(out, `${src}.firm_to_firm`); return null; }
  if (r.line_number && cfg.excludedLines.has(String(r.line_number))) { dropOf(out, `${src}.excluded_line`); return null; }
  const raw = r.other_party == null ? '' : String(r.other_party).trim();
  const party = tenDigits(raw);
  if (!party) {
    dropOf(out, `${src}.${raw === '' ? 'no_party' : /^\d{3,6}$/.test(raw) ? 'short_code' : 'non_10_digit'}`);
    return null;
  }
  if (firm.lines.has(party)) { dropOf(out, `${src}.firm_line`); return null; }
  return { extra, party };
}

/**
 * A text's event time: the earlier of raw_extra.ts (the provider's send /
 * receive time, ISO UTC — phoneDeliveryService.buildIngestEvent keeps it for
 * a text the webhook dropped and the sync recovered) and processed_at (when
 * WE stored it — stamped NOW() at insert, so a recovered text would look
 * minutes or hours newer than it is).
 */
function textTime(extra, processedAt, out) {
  const p = isoOrNull(processedAt);
  const t = isoOrNull(extra.ts);
  if (!t) return p;
  if (!p) return t;
  if (p - t > TEXT_TS_MAX_EARLY_S * 1000) { out.text_ts_ignored++; return p; }
  return t < p ? t : p;
}

function classifyPhone(r, cfg, firm, out) {
  const src = 'phone_event_log';
  const base = { src, id: Number(r.id), ref: { t: src, id: Number(r.id) } };
  const c = phoneCommon(r, cfg, firm, out, src);
  if (!c) return { ...base, at: isoOrNull(r.processed_at), kind: 'skip' };
  if (c.extra.backfill === true) { dropOf(out, `${src}.backfill`); return { ...base, at: isoOrNull(r.processed_at), kind: 'skip' }; }
  const isCall = r.event_type === 'call';
  const at = isCall ? (isoOrNull(c.extra.started_at) || isoOrNull(r.processed_at)) : textTime(c.extra, r.processed_at, out);
  const ev = { ...base, at, channel: isCall ? 'call' : 'sms', ids: [`phone:${c.party}`] };
  if (r.direction === 'incoming') return { ...ev, kind: 'in' };
  if (r.direction !== 'outgoing') { dropOf(out, `${src}.no_direction`); return { ...ev, kind: 'skip' }; }
  if (!isCall) {
    if (Number(r.via_app) === 1) { dropOf(out, `${src}.outbound_via_app`); return { ...ev, kind: 'skip' }; }
    return { ...ev, kind: 'out' };
  }
  const status = String(c.extra.provider_status || '').trim().toLowerCase();
  const started = isoOrNull(c.extra.started_at);
  const ended = isoOrNull(c.extra.ended_at);
  if (!CONNECTED_STATUSES.has(status)) { dropOf(out, `${src}.call_not_connected`); return { ...ev, kind: 'skip' }; }
  if (!started || !ended || (ended - started) / 1000 < cfg.callMinS) { dropOf(out, `${src}.call_short`); return { ...ev, kind: 'skip' }; }
  return { ...ev, kind: 'out' };
}

function classifyTranscript(r, cfg, firm, out) {
  const src = 'comms_transcripts';
  const base = { src, id: Number(r.id), at: isoOrNull(r.updated_at), ts: r.updated_at, ref: { t: src, id: Number(r.id) } };
  if (Number(r.restricted) === 1) { dropOf(out, `${src}.restricted`); return { ...base, kind: 'skip' }; }
  if (r.phone_event_id == null) { dropOf(out, `${src}.no_call`); return { ...base, kind: 'skip' }; }
  if (r.direction !== 'incoming') { dropOf(out, `${src}.not_incoming`); return { ...base, kind: 'skip' }; }
  const c = phoneCommon(r, cfg, firm, out, src);
  if (!c) return { ...base, kind: 'skip' };
  const summary = asJson(r.summary);
  const vm = r.media_kind === 'voicemail' || (summary && summary.reached_voicemail === true);
  if (!vm) { dropOf(out, `${src}.no_voicemail`); return { ...base, kind: 'skip' }; }
  return { ...base, kind: 'mark', channel: 'voicemail', ids: [`phone:${c.party}`] };
}

// ─────────────────────────────────────────────────────────────
// Party resolution
// ─────────────────────────────────────────────────────────────

async function resolveContact(q, ident, memo) {
  if (memo && memo.has(ident)) return memo.get(ident);
  let id = null;
  if (ident.startsWith('phone:')) {
    const [[r]] = await q.query(
      `SELECT cp.contact_id FROM contact_phones cp JOIN contacts c ON c.contact_id = cp.contact_id
        WHERE cp.phone_active_uniq = ? LIMIT 1`, [ident.slice(6)]);
    id = r ? Number(r.contact_id) : null;
  } else if (ident.startsWith('email:')) {
    const [[r]] = await q.query(
      `SELECT ce.contact_id FROM contact_emails ce JOIN contacts c ON c.contact_id = ce.contact_id
        WHERE ce.email_active_uniq = ? LIMIT 1`, [ident.slice(6)]);
    id = r ? Number(r.contact_id) : null;
  }
  if (memo) memo.set(ident, id);
  return id;
}

async function partyOf(q, ident, memo) {
  const cid = await resolveContact(q, ident, memo);
  return cid ? { key: `contact:${cid}`, contactId: cid } : { key: ident, contactId: null };
}

// ─────────────────────────────────────────────────────────────
// Writes (each inside the caller's transaction)
// ─────────────────────────────────────────────────────────────

const refsWith = (existing, add) => {
  const list = Array.isArray(asJson(existing)) ? asJson(existing) : [];
  const merged = [...add, ...list].filter((r, i, a) => a.findIndex((x) => x.t === r.t && x.id === r.id) === i);
  merged.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  return merged.slice(0, limits.sourceRefs);
};

/** `at` is the column default (UTC_TIMESTAMP on the UTC pool): when the sweep wrote it. */
async function logEvent(conn, itemId, action, detail) {
  await conn.query(
    'INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, ?, ?, ?)',
    [itemId, 'system', action, detail ? JSON.stringify(detail) : null]);
}

async function lockOpen(conn, key) {
  const [[row]] = await conn.query('SELECT * FROM followup_items WHERE open_uniq = ? FOR UPDATE', [key]);
  return row || null;
}

async function applyInbound(conn, ev, party, out) {
  const ref = { ...ev.ref, at: ev.at.toISOString() };
  const row = await lockOpen(conn, party.key);
  if (!row) {
    const [r] = await conn.query(
      `INSERT INTO followup_items (party_key, contact_id, state, opened_at, last_inbound_at, channels, inbound_count, source_refs)
       VALUES (?, ?, 'open', ?, ?, ?, 1, ?)`,
      [party.key, party.contactId, ev.at, ev.at, ev.channel, JSON.stringify([ref])]);
    await logEvent(conn, r.insertId, 'opened', { source: ev.ref, channel: ev.channel });
    out.opened++;
    return;
  }
  const reopened = row.state === 'snoozed';
  await conn.query(
    `UPDATE followup_items
        SET snooze_until = IF(state = 'snoozed', NULL, snooze_until),   -- before state: MySQL assigns left to right
            state = 'open',
            contact_id = COALESCE(contact_id, ?),
            last_inbound_at = GREATEST(COALESCE(last_inbound_at, ?), ?),
            channels = CONCAT_WS(',', NULLIF(channels, ''), ?),
            inbound_count = inbound_count + 1,
            source_refs = ?
      WHERE id = ?`,
    [party.contactId, ev.at, ev.at, ev.channel, JSON.stringify(refsWith(row.source_refs, [ref])), row.id]);
  await logEvent(conn, row.id, reopened ? 'reopened' : 'inbound', { source: ev.ref, channel: ev.channel });
  if (reopened) out.reopened++; else out.inbound++;
}

/** @returns {boolean} whether anything was written */
async function applyOutbound(conn, ev, party, out) {
  const row = await lockOpen(conn, party.key);
  if (!row) return false;
  const lastIn = isoOrNull(row.last_inbound_at);
  if (lastIn && ev.at > lastIn) {
    await conn.query(
      `UPDATE followup_items
          SET state = 'done', closed_at = ?, closed_by = NULL, close_reason = 'replied',
              last_outbound_at = GREATEST(COALESCE(last_outbound_at, ?), ?)
        WHERE id = ?`,
      [ev.at, ev.at, ev.at, row.id]);
    await logEvent(conn, row.id, 'replied', { source: ev.ref, channel: ev.channel });
    out.replied++;
    return true;
  }
  // Earlier than the last inbound: our answer to an older message, not to this one.
  const prev = isoOrNull(row.last_outbound_at);
  if (prev && prev >= ev.at) return false;
  await conn.query('UPDATE followup_items SET last_outbound_at = ? WHERE id = ?', [ev.at, row.id]);
  return true;
}

async function applyMark(conn, ev, party, out) {
  const row = await lockOpen(conn, party.key);
  if (!row) return false;
  if (String(row.channels || '').split(',').includes(ev.channel)) return false;
  const ref = { ...ev.ref, at: ev.at.toISOString() };
  await conn.query(
    `UPDATE followup_items SET channels = CONCAT_WS(',', NULLIF(channels, ''), ?), source_refs = ? WHERE id = ?`,
    [ev.channel, JSON.stringify(refsWith(row.source_refs, [ref])), row.id]);
  await logEvent(conn, row.id, 'marked', { source: ev.ref, channel: ev.channel });
  out.marked++;
  return true;
}

/**
 * Move a source's cursor FORWARD only (a conditional write). Inside an
 * applied event's transaction a no-op means another tick already applied
 * this row — a tick whose lock connection died keeps running while a second
 * one takes the lock — so the span throws CURSOR_MOVED and rolls back its
 * item write: no row is applied twice. The end-of-round flush (rows that
 * changed nothing) passes must=false: someone further ahead is fine.
 */
// Both sides of the transcripts tuple are DATETIME: COALESCE(datetime, a string
// literal) is VARCHAR, and mysql2 sends a Date as '…HH:MM:SS.000', so a string
// compare called (T, 9) < (T, 7) true on a tie (checked on MySQL 8, 2026-12-09).
async function writeCursor(q, src, pos, must) {
  const [r] = src === 'comms_transcripts'
    ? await q.query(
      `UPDATE followup_cursors SET last_id = ?, last_ts = ?
        WHERE source = ? AND (COALESCE(last_ts, TIMESTAMP '1970-01-01 00:00:00'), last_id) < (CAST(? AS DATETIME), ?)`,
      [pos.id, pos.ts, src, pos.ts, pos.id])
    : await q.query('UPDATE followup_cursors SET last_id = ? WHERE source = ? AND last_id < ?', [pos.id, src, pos.id]);
  if (must && r.affectedRows !== 1) {
    const err = new Error(`followup_cursors.${src} is already past ${pos.id} — another tick applied it; this tick stops`);
    err.code = 'FOLLOWUP_CURSOR_MOVED';
    throw err;
  }
}

/** Run a span that locks by open_uniq; a racing insert (dup key / deadlock) re-runs it against the winner. */
async function spanWithRace(db, fn) {
  const { withTransaction } = require('../lib/withTransaction'); // lazy require (convention)
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTransaction(db, fn);
    } catch (err) {
      const race = err && (err.code === 'ER_DUP_ENTRY' || err.code === 'ER_LOCK_DEADLOCK');
      if (!race || attempt >= 3) throw err;
    }
  }
}

/** One event: its writes + its source's cursor in one transaction. @returns {boolean} applied */
async function applyEvent(db, ev, memo, out) {
  let acc;
  const wroteAny = await spanWithRace(db, async (conn) => {
    acc = {};                       // counted only once the transaction commits
    const cnt = new Proxy(acc, { get: (o, k) => o[k] || 0 });
    let wrote = false;
    const seen = new Set();
    for (const ident of ev.ids) {
      const party = await partyOf(conn, ident, memo);
      if (seen.has(party.key)) continue;
      seen.add(party.key);
      if (ev.kind === 'in') { await applyInbound(conn, ev, party, cnt); wrote = true; }
      else if (ev.kind === 'out') wrote = (await applyOutbound(conn, ev, party, cnt)) || wrote;
      else if (ev.kind === 'mark') wrote = (await applyMark(conn, ev, party, cnt)) || wrote;
    }
    if (wrote) await writeCursor(conn, ev.src, { id: ev.id, ts: ev.ts }, true);
    return wrote;
  });
  addCounts(out, acc);
  return wroteAny;
}

function addCounts(out, acc) {
  for (const [k, v] of Object.entries(acc || {})) out[k] += v;
}

// ─────────────────────────────────────────────────────────────
// Re-key / merge: unknown parties that became contacts
// ─────────────────────────────────────────────────────────────

async function rekeyPass(db, out) {
  // Only items that CAN resolve: an unknown party that never becomes a contact
  // stays open, and a plain ORDER BY id LIMIT would let those pin the front
  // of the scan for good (newer items never re-keyed → two open items).
  const [cands] = await db.query(
    `SELECT i.id, i.party_key FROM followup_items i
       LEFT JOIN contact_phones cp ON i.party_key LIKE 'phone:%' AND cp.phone_active_uniq = SUBSTRING(i.party_key, 7)
       LEFT JOIN contact_emails ce ON i.party_key LIKE 'email:%' AND ce.email_active_uniq = SUBSTRING(i.party_key, 7)
       JOIN contacts c ON c.contact_id = COALESCE(cp.contact_id, ce.contact_id)
      WHERE i.open_uniq IS NOT NULL AND i.party_key NOT LIKE 'contact:%'
      ORDER BY i.id LIMIT ?`, [limits.rekeyScan]);
  if (!cands.length) return;
  const memo = new Map();
  const byContact = new Map();
  for (const c of cands) {
    const cid = await resolveContact(db, c.party_key, memo);
    if (!cid) continue;
    if (!byContact.has(cid)) byContact.set(cid, []);
    byContact.get(cid).push(c.id);
  }
  for (const [cid, ids] of byContact) {
    let acc;
    await spanWithRace(db, async (conn) => {
      acc = {};
      const cnt = new Proxy(acc, { get: (o, k) => o[k] || 0 });
      const key = `contact:${cid}`;
      const [locked] = await conn.query(
        `SELECT * FROM followup_items WHERE (open_uniq = ? OR id IN (?)) AND open_uniq IS NOT NULL
          ORDER BY (open_uniq = ?) DESC, opened_at, id FOR UPDATE`, [key, ids, key]);
      if (!locked.length) return;
      // Re-check each candidate still resolves (it was read outside the transaction).
      const live = [];
      for (const r of locked) {
        if (r.party_key === key) { live.push(r); continue; }
        if ((await resolveContact(conn, r.party_key, null)) === cid) live.push(r);
      }
      if (!live.length) return;
      let winner = live[0];
      if (winner.party_key !== key) {
        await conn.query('UPDATE followup_items SET party_key = ?, contact_id = ? WHERE id = ?', [key, cid, winner.id]);
        await logEvent(conn, winner.id, 'rekeyed', { from: winner.party_key, to: key });
        cnt.rekeyed++;
        winner = { ...winner, party_key: key };
      }
      for (const loser of live.slice(1)) {
        const state = winner.state === 'open' || loser.state === 'open' ? 'open' : winner.state;
        const refs = refsWith(winner.source_refs, Array.isArray(asJson(loser.source_refs)) ? asJson(loser.source_refs) : []);
        await conn.query(
          `UPDATE followup_items SET state = 'done', closed_at = UTC_TIMESTAMP(), closed_by = NULL, close_reason = 'merged'
            WHERE id = ?`, [loser.id]);
        await conn.query(
          `UPDATE followup_items
              SET snooze_until = IF(? = 'open', NULL, snooze_until), state = ?, contact_id = ?,
                  opened_at = LEAST(opened_at, ?),
                  last_inbound_at = GREATEST(COALESCE(last_inbound_at, ?), COALESCE(?, last_inbound_at)),
                  last_outbound_at = GREATEST(COALESCE(last_outbound_at, ?), COALESCE(?, last_outbound_at)),
                  channels = CONCAT_WS(',', NULLIF(channels, ''), NULLIF(?, '')),
                  inbound_count = inbound_count + ?,
                  source_refs = ?
            WHERE id = ?`,
          [state, state, cid, loser.opened_at, loser.last_inbound_at, loser.last_inbound_at,
            loser.last_outbound_at, loser.last_outbound_at, loser.channels || '', Number(loser.inbound_count) || 0,
            JSON.stringify(refs), winner.id]);
        await logEvent(conn, loser.id, 'merged', { into: winner.id, party_key: loser.party_key });
        await logEvent(conn, winner.id, 'absorbed', { from: loser.id, party_key: loser.party_key });
        cnt.merged++;
        winner = { ...winner, state, source_refs: JSON.stringify(refs) };
      }
    });
    addCounts(out, acc);
  }
}

// ─────────────────────────────────────────────────────────────
// The tick
// ─────────────────────────────────────────────────────────────

function newOut() {
  return {
    enabled: null, rounds: 0, caught_up: false, stop: null,
    read: { mail_messages: 0, phone_event_log: 0, comms_transcripts: 0 }, held_back: 0,
    opened: 0, inbound: 0, reopened: 0, replied: 0, marked: 0, rekeyed: 0, merged: 0,
    dropped: {}, dropped_labels: {}, dropped_senders: [], dropped_senders_total: 0, text_ts_ignored: 0,
  };
}

/** One round: read a batch per source, process up to the frontier. @returns {boolean} more to do */
async function round(db, cfg, firm, out) {
  await rekeyPass(db, out);
  const cur = await readCursors(db);
  const reads = {
    mail_messages: await readMail(db, cfg, cur.mail_messages),
    phone_event_log: await readPhone(db, cfg, cur.phone_event_log),
    comms_transcripts: await readTranscripts(db, cfg, cur.comms_transcripts),
  };
  const queues = {};
  let frontier = Infinity, frontierSrc = null;
  for (const s of SOURCES) {
    const r = reads[s];
    out.read[s] += r.rows.length;
    out.held_back += r.held || 0;
    const cls = s === 'mail_messages' ? classifyMail : s === 'phone_event_log' ? classifyPhone : classifyTranscript;
    queues[s] = r.rows.map((row) => cls(row, cfg, firm, out));
    if (r.full && queues[s].length) {
      const t = queues[s][queues[s].length - 1].at;
      const ms = t ? t.getTime() : -Infinity;
      if (ms < frontier) { frontier = ms; frontierSrc = s; }
    }
  }
  const memo = new Map();
  const pending = {};           // source → last skipped position not yet written
  const heads = Object.fromEntries(SOURCES.map((s) => [s, 0]));
  let processed = 0;
  for (;;) {
    let pick = null, pickMs = Infinity;
    for (const s of SOURCES) {
      const ev = queues[s][heads[s]];
      if (!ev) continue;
      const ms = ev.at ? ev.at.getTime() : -Infinity;
      if (ms > frontier && s !== frontierSrc) continue;
      if (ms < pickMs || pick === null) { pick = s; pickMs = ms; }
    }
    if (!pick) break;
    const ev = queues[pick][heads[pick]++];
    processed++;
    const pos = { id: ev.id, ts: ev.ts };
    if (ev.kind === 'skip' || !ev.at) { pending[pick] = pos; continue; }
    const applied = await applyEvent(db, ev, memo, out);
    if (applied) delete pending[pick]; else pending[pick] = pos;
  }
  for (const [s, pos] of Object.entries(pending)) await writeCursor(db, s, pos, false);
  const more = SOURCES.some((s) => reads[s].full) && processed > 0;
  return more;
}

/**
 * One tick. opts.force runs with the switch off (the backfill); opts.untilCaughtUp
 * ignores the time budget (the backfill); opts.prepare(db) runs once the tick
 * holds the lock and its settings read clean, before the first round (the
 * backfill moves the cursors there, so no other tick can interleave).
 */
/**
 * A crashed stage's alert grade (the stage's own crashGrade: transient and the
 * first of the firm-local day → warning, else error). A grading that itself
 * fails is graded error on the UTC day, as it always was. When it failed
 * because the firm's time zone is not known (lib/firmTime.js — never the
 * implicit tenant), `zone` holds that code, and the alert SAYS so
 * (ungradedNote): the grade and the day in its key are then not the firm's.
 */
async function gradeOf(stage, db, err) {
  const grade = { severity: 'error', day: new Date().toISOString().slice(0, 10) };
  try {
    return await stage.crashGrade(db, err, new Date());
  } catch (g) {
    if (g && /^(FIRM_TZ_|NO_TENANT$)/.test(String(g.code))) grade.zone = String(g.code);
    return grade;   // ungraded → error
  }
}
const ungradedNote = (grade) => (grade.zone
  ? `\n\nNot graded: this firm's time zone is not known (${grade.zone}), so "the first today" cannot be told — set firm_timezone. The day in this alert's key is UTC.`
  : '');

async function runSweep(db, opts = {}) {
  const t0 = Date.now();
  const out = newOut();
  const common = require('./commsArchiveCommon'); // lazy require (convention)
  const lock = await common.acquireLock(db, LOCK_EXPR, 0);
  if (!lock) return { ...out, skipped: 'locked' };
  try {
    const cfg = await readConfig(db);
    out.enabled = cfg.enabled;
    if (!cfg.enabled && !opts.force) return out;
    if (cfg.problems.length) {
      out.stop = 'config';
      out.problems = cfg.problems;
      await common.alert(db, {
        kind: 'followup_sweep_config', group_key: 'followup_sweep_config', severity: 'error',
        title: 'Follow-ups: a setting is wrong',
        message: cfg.problems.join('\n') + '\n\nThe follow-ups sweep is stopped until it is fixed.',
        context: { problems: cfg.problems },
        dedup_key: `followup_sweep_config:${new Date().toISOString().slice(0, 10)}`,
      });
      return out;
    }
    if (!cfg.mailboxIds.length) out.mail = 'no mailboxes set';
    if (opts.prepare) await opts.prepare(db);        // the backfill's cursor move, under this tick's lock
    const firm = await readFirm(db);
    for (;;) {
      out.rounds++;
      const more = await round(db, cfg, firm, out);
      if (!more) { out.caught_up = true; break; }
      if (!opts.untilCaughtUp && Date.now() - t0 > limits.tickBudgetMs) break;
    }
    // F2: triage, under this tick's lock (one writer of followup_items). Never in
    // the backfill, and only when this tick caught up: a sweep that stopped on its
    // budget may not have applied a person's send yet, and triage would close
    // no_reply_needed what F1 is about to close replied. A triage crash is the
    // triage's: the sweep's work is committed.
    if (!opts.force && !out.caught_up) out.triage = { stop: 'sweep_behind' };
    else if (!opts.force) {
      try {
        out.triage = await require('./followupTriageService').runTriage(db); // lazy require (convention)
      } catch (err) {
        out.triage = { stop: 'error', error: String(err && err.message || err).slice(0, 300) };
        // Graded: transient and first of the firm-local day → warning; else error.
        const grade = await gradeOf(require('./followupTriageService'), db, err); // lazy require (convention)
        await common.alert(db, {
          kind: 'followup_triage_error', group_key: 'followup_triage_error', severity: grade.severity,
          title: 'Follow-ups triage failed',
          message: `${out.triage.error}\n\nThe sweep's own work for this tick is saved; triage runs again next tick.${ungradedNote(grade)}`,
          context: grade.zone ? { error: out.triage.error, not_graded: grade.zone } : { error: out.triage.error },
          dedup_key: `followup_triage_error:${grade.severity}:${grade.day}`,
        });
      }
    }
    // T5: expiry, stage three — same lock, same caught-up rule; it reads triage's verdicts, never
    // calls the model, and closes only what it can prove nobody is waiting on (followupExpiryService).
    if (!opts.force && !out.caught_up) out.expiry = { stop: 'sweep_behind' };
    else if (!opts.force) {
      try {
        out.expiry = await require('./followupExpiryService').runExpiry(db); // lazy require (convention)
        if (out.expiry.stop === 'config') {
          // Review L7: a bad value (the SU console skips the registry check) would otherwise switch expiry off silently.
          await common.alert(db, {
            kind: 'followup_expiry_config', group_key: 'followup_expiry_config', severity: 'warning',
            title: 'Follow-ups expiry: a setting is wrong',
            message: `${out.expiry.problem}\n\nNothing is closed by expiry until followup_unknown_expire_days is fixed (Config → Firm → Follow-ups).`,
            context: { problem: out.expiry.problem },
            dedup_key: `followup_expiry_config:${new Date().toISOString().slice(0, 10)}`,
          });
        }
      } catch (err) {
        const before = err && Number.isInteger(err.expiredBefore) ? err.expiredBefore : 0;
        out.expiry = { stop: 'error', error: String(err && err.message || err).slice(0, 300), expired: before };
        // Graded like triage's: transient and first of the firm-local day → warning; else error.
        const grade = await gradeOf(require('./followupExpiryService'), db, err); // lazy require (convention)
        const severity = grade.severity;
        await common.alert(db, {
          kind: 'followup_expiry_error', group_key: 'followup_expiry_error', severity,
          title: 'Follow-ups expiry failed',
          message: `${out.expiry.error}\n\n${before
            ? `${before} follow-up${before === 1 ? ' was' : 's were'} closed before the failure (ids ${err.expiredIds.join(', ')}); the rest stay open`
            : 'Nothing was closed by this failure'}; expiry runs again next tick.${ungradedNote(grade)}`,
          context: grade.zone ? { error: out.expiry.error, expired_before: before, not_graded: grade.zone } : { error: out.expiry.error, expired_before: before },
          dedup_key: `followup_expiry_error:${severity}:${grade.day}`,
        });
      }
    }
    return out;
  } finally {
    out.duration_ms = Date.now() - t0;
    await lock.release();
  }
}

module.exports = {
  runSweep, readConfig, limits, KEYS, LOCK_EXPR, COMMIT_LAG_S, MAIL_BACKLOG_HORIZON_S, MAIL_FUTURE_SKEW_S, SOURCES, CHANNELS, STATES, CLOSE_REASONS, EVENT_ACTIONS,
  DEFAULT_CALL_MIN_S, TEXT_TS_MAX_EARLY_S, globMatch, bareAddress, addressTokens, droppedLabel,
  // F2 triage labels each outbound it shows with F1's own attribution:
  readFirm, classifyMail, classifyPhone, mailRecipients, VIA_APP_MAIL_SQL, VIA_APP_PHONE_SQL,
  _writeCursor: writeCursor,   // tests only: the guard is pinned directly on the real engine
  gradeOf, ungradedNote,       // exported for tests
};
