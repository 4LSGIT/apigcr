// services/mailbox/mailboxIngestService.js
//
/**
 * Mailbox ingest worker — mailbox-system arc, slice S1
 * services/mailbox/mailboxIngestService.js
 *
 *   runIngest(db, { budgetMs })   one lock-guarded poll pass over every
 *                                 active, ingest-enabled mailbox
 *   loadConnectionRow(db, id)     the secret-bearing row the transport needs
 *                                 (also used by the attachment route)
 *   snapshotLabels(db, id, opts)  the SU Gmail-label re-snapshot of stored
 *                                 rows (S2-L; GMAIL LABELS below)
 *
 * Spec: ref/MAILBOX_SYSTEM_DESIGN.md §4.1, D1/D4/D6. Driven by POST
 * /mailbox-ingest (routes/mailboxIngest.js), ticked by Cloud Scheduler every
 * 2 minutes (every 5 until 2026-11; ref/INFRA_GCP.md).
 *
 * ── TWO TIERS, ONE PASS ──────────────────────────────────────────────────────
 * Every message in every polled folder is stored in `mail_messages` (tier 1,
 * complete, grant-scoped). Folders whose ingest_folders entry says
 * `emit_to_rules: true` ALSO hand a canonical envelope to
 * emailIngestService.ingestEmail in-process, under the mailbox's EMIT SOURCE
 * (below) — rules, suppressions, firm-to-firm, executions and the log run
 * exactly as they do for the Apps Script source. The returned log_id is
 * stamped on the stored row (the tier bridge).
 *
 * The one deliberate exception to BOTH tiers: a draft — flagged \Draft, or
 * carrying the Gmail \Draft label — is neither stored nor emitted (the DRAFT
 * GUARD, isDraft / processUids; design §4.1). The label is what catches Gmail:
 * it does not set the \Draft flag on a draft seen through All Mail (live,
 * 2026-10-11 — a flag-only guard stored one; imapTransport DRAFTS COME BACK
 * AS METADATA ONLY). Drafts are unsent — no communication happened — and
 * Gmail deletes and re-creates a draft as a new message on every autosave:
 * stored, each save would be a garbage revision whose UID is gone by the next
 * poll (orphan-purge noise on every re-key). The Apps Script adapter skips
 * drafts too (ref/gas.js GmailMessage.isDraft() — Gmail's own draft state,
 * which IMAP shows as the label, not the flag). The UID still counts as
 * processed (the cursor moves past it); it is counted (summary.draftsSkipped,
 * the folder's drafts_skipped_total) and never fetched with bodies
 * (imapTransport returns drafts as metadata only).
 *
 * ── EMISSION IDENTITY (S1-G) ─────────────────────────────────────────────────
 * email_log dedupes on (source, message_id) ONLY — per source, never across
 * sources (AI_CONTEXT §27). So the identity a message is emitted under is the
 * whole dedupe story:
 *   default (emit_source_name NULL)  source 'mailbox-imap', key = the RFC
 *                                    Message-ID (CONTENT-AWARE, below). Every
 *                                    mailbox, the Google inbox included since
 *                                    2026-11-20 (dedup-A), so one email that
 *                                    reaches YC through two mailboxes (a
 *                                    forward, a CC, a double delivery) is
 *                                    logged once.
 *   override (SU PATCH, both set)    source = emit_source_name, key = the RFC
 *                                    Message-ID ('rfc', content-aware too) or
 *                                    the provider id ('provider': Gmail's
 *                                    X-GM-MSGID in hex — the key the retired
 *                                    Apps Script `gmail-firm` adapter posted;
 *                                    the Google inbox emitted that way until
 *                                    dedup-A, and its rollback is that pair).
 *
 * CONTENT-AWARE RFC KEY (rfcEmitKey, dedup-A). A Message-ID is not always one
 * email: CM/ECF sends "Docket Entry #N has been updated" under the SAME
 * Message-ID as the notice it corrects (3 of 3 such pairs in the Google
 * inbox, 2026-10/11 — one said "PLEASE DISREGARD, ENTERED IN ERROR"). Keyed
 * on the bare id the correction would be a `duplicate`: no rules, no log, and
 * court_extract's processed marker (keyed on message_id) would skip it. So:
 * the first message emitted under a source with a given RFC id keeps the bare
 * id — every RFC-keyed reader (case linking, court_ai_log, executions) sees
 * what it always saw. A later one with the same id is compared by SUBJECT
 * (subjectNorm: whitespace collapsed, trimmed, lower-cased) against that
 * first email_log row: same subject → the bare id → `duplicate` (a forward,
 * a CC, a per-recipient ECF copy — their bodies differ, each carries its own
 * PACER free-look link, so the body is no test); different subject → the
 * key `<id>#s:<12 hex of sha1(subjectNorm)>` — its own log row, its own
 * rules, and the same key again for its own copies. The Date header is no
 * test either (ECF stamps each recipient's copy apart). Race-safe because
 * every emission runs inside one worker run under the ingest LOCK, mailbox
 * after mailbox, and ingestEmail writes the email_log row before it returns;
 * email_log's UNIQUE(source, message_id) still refuses a second row for any
 * one key. A subject a path rewrites (a list tag, a spam marker) makes the
 * copies two log rows — the failure is a double, never a loss.
 * A 'provider' mailbox message WITHOUT a provider id is stored and NEVER
 * emitted — falling back to the RFC id under a provider-keyed source would
 * mint a second identity for the same mail and fire Layer 3 twice. It is
 * counted (summary.noProviderId, the folder's no_provider_id_total) and
 * alerted. The override never changes WHICH folders emit (emit_to_rules
 * does) or whether history emits (it never does).
 *
 * ── BACKLOG POLICY (ingest_folders.<folder>.backfill, S1-G) ─────────────────
 * Default true: first sight stores the folder's history (below). `false`
 * stores only mail that arrives from first sight on — for big mailboxes
 * (a Workspace INBOX of 60k messages would blow the Gmail IMAP daily
 * download cap and multiply the database). Decided at first sight; flipping
 * it later does not resume a skipped backlog. A re-key of a backfill:false
 * folder backfills only above the highest re-mapped UID (backfill_floor_uid).
 *
 * ── THE CURSOR (ingest_state[folder]) ────────────────────────────────────────
 *   uidvalidity           the folder's UIDVALIDITY the cursor belongs to
 *   last_uid              every UID ≤ this has been processed by the NEW pass
 *   backfill_uid          backlog still to store: UIDs < this (absent = done)
 *   backfill_emit_after   ISO time; a backfilled message delivered after it
 *                         (INTERNALDATE, minus slack) is still emitted —
 *                         set only by a re-key (see below); null = store-only
 *   checked_at            last successful new pass (the re-key's emit horizon)
 *   drafts_skipped_total  drafts passed over (DRAFT GUARD: flag or Gmail label)
 *   errors / errors_since / errors_alerted_at (and backfill_*), last_error /
 *   last_error_at                                         failure streaks
 *   rekeyed_at, backfill_done_at                            breadcrumbs
 *
 * ── HISTORY IS NEVER EMITTED ─────────────────────────────────────────────────
 * The first time a folder is seen, the new-mail cursor starts at UIDNEXT and
 * everything already in the folder becomes BACKLOG: stored, never emitted.
 * Emitting a mailbox's history into the rules pipeline would re-fire every
 * court / e-sign / task rule on months of old mail (the 2026-06-10 replay
 * class, at scale). "Emit to rules" therefore means "mail that arrives after
 * YisraCase started watching this folder".
 *
 * New mail is processed before backlog — every mailbox's new-mail pass runs
 * (phase 1) before any backfill (phase 2), so a large first sync never delays
 * the next court notice. Backfill walks DOWN from the cursor, newest first.
 *
 * ── UIDVALIDITY CHANGE ⇒ RE-KEY, NEVER BLANKET PURGE (§4.1) ──────────────────
 * Also taken when a folder has stored rows but no cursor (state was lost):
 * stored UIDs cannot be trusted against the server either way. One
 * ENVELOPE scan of the folder, then ONE pure-DB transaction:
 *   orphans (no unique Message-ID match) → their mail_read_state, then the
 *   rows, are deleted; matched rows whose UID moves are PARKED at uid=NULL;
 *   then every final UID is set (a CASE update — collision-free once parked);
 *   then the new cursor is written.
 * Messages the server has that matched nothing are left to the backfill pass
 * (it stores whatever is missing), with backfill_emit_after = the old
 * cursor's checked_at: a message delivered after we last looked is new and is
 * emitted; anything older (a provider migration's imported history) is
 * stored only. Re-emitted envelopes are absorbed by the pipeline's
 * (source, message_id) dedupe.
 *
 * ── DELIVERY SEMANTICS ───────────────────────────────────────────────────────
 * The cursor advances only after the messages below it are durably stored and
 * emitted — or quarantined (POISON MESSAGES). A crash between store and emit
 * leaves a row with log_id NULL above the cursor; the retry re-emits it (the
 * pipeline answers `duplicate` if it had already run) — at-least-once into a
 * deduping pipeline. Emission is in no transaction (it runs external side
 * effects); the only transaction here is the re-key, which is pure DB
 * (retries:1).
 *
 * ── POISON MESSAGES (quarantine) ─────────────────────────────────────────────
 * At-least-once means a message whose processing throws is retried on the
 * next tick — and a failure that is DETERMINISTIC then holds the folder for
 * good: the cursor stays below the message, nothing after it is stored or
 * emitted (live 2026-10-25: an executions row MySQL refused stalled mailbox
 * 2's All Mail for an hour, covered only by the Apps Script). So the NEW pass
 * remembers the UID it failed on — `ingest_state.<folder>.poison`
 * {uid, uidvalidity, attempts, first_at, last_at, last_error, message_id?,
 * held?} — and once that same UID has failed `limits.quarantineAfter` runs in
 * a row AND `limits.quarantineAfterMs` has passed since its first failure it
 * is QUARANTINED (both, so a faster tick does not quarantine faster) —
 * appended to `quarantined` as {uid, uidvalidity, attempts, first_at, at,
 * error, signature, message_id} (the last
 * `limits.quarantineKeep` kept; `quarantined_total` counts all), an ERROR
 * alert names it (`mailbox_ingest_quarantined`), and from the next run on the
 * pass skips it — no fetch, no store, no emission — and the cursor moves past. A row
 * already stored stays as it is, log_id NULL. Its emission never completed —
 * the rules may or may not have run (ingestEmail can throw after Layer 3) —
 * so a human checks and finishes it (the alert says how). The failing UID is
 * the message whose store or emission threw, or — for INCOMPLETE_FETCH — the
 * lowest UID the server would not send. A pass that gets past the UID clears
 * `poison`; a failure on another UID restarts the count; a failure that names
 * no message (connect, login, folder, lock) or is an outage (isOutage: socket
 * and DB-connection codes) neither counts nor clears. The backfill pass never
 * quarantines: a message it cannot process holds the backfill, and its
 * streak warns.
 * THE BRAKE: a failure that is the code's or the schema's, not the message's
 * (a bad deploy, a missed migration) fails EVERY message the same way, and
 * would quarantine one per `quarantineAfterMs`. So a UID whose failure has
 * the same signature (errSignature: the error code, else its text) as a
 * quarantine of this folder within `limits.quarantineBrakeMs` is HELD, not
 * quarantined: `poison.held` says why, the folder stops, and its failure
 * streak pages. A systemic failure costs one message, not one per 10 minutes.
 *
 * ── FAILURE STREAKS ──────────────────────────────────────────────────────────
 * Every failed run of a folder adds to its streak (`errors` = runs,
 * `errors_since` = its first failure, `errors_alerted_at`; `backfill_errors*`
 * for the backfill pass — all cleared by the next good run). A folder that
 * FEEDS THE RULES (emit_to_rules, under an active source) alerts as an ERROR
 * once its streak has `limits.alertAfterEmitting` runs AND has lasted
 * `limits.alertAfterEmittingMs`: its mail is reaching no rule from this
 * worker. A store-only folder — and any backfill — warns at `limits.alertAfter`
 * runs AND `limits.alertAfterMs`. When the failure in hand is CONNECTION_LIMIT
 * (the account's simultaneous-connection cap was full — other clients hold
 * the slots; imapTransport header) the time span is at least
 * `limits.alertAfterConnectionLimitMs`: those clear by themselves within
 * minutes, and the cursor catches up, so a short one pages no one. The
 * failure in hand decides, not the streak's first: a streak that starts as
 * the cap and turns into a real failure pages on the real failure's window. Runs and time both, so the scheduler's
 * cadence (every 2 min since 2026-11; it was 5) changes neither how soon nor how
 * often anyone is paged. One alert per streak; a run that quarantines alerts
 * as the quarantine instead.
 *
 * ── GMAIL LABELS (S2-L, design OQ5) ──────────────────────────────────────────
 * Every stored row carries `gmail_labels`: the X-GM-LABELS the transport
 * fetched with the message (Gmail only; NULL elsewhere and on rows stored
 * before S2-L). Stored as fetched, never refreshed by ingest — archiving in
 * Gmail after we stored the row is not seen. One label decides something: the
 * \Draft label is a DRAFT GUARD signal (above). Beyond that labels change
 * nothing the worker decides — what is stored, emitted and keyed is as
 * before; the envelope does not carry labels. Readers: the comms hub's
 * Inbox / Sent scoping (mail_messages.in_inbox, mailReadService).
 * snapshotLabels() re-fetches labels for rows already stored — under the
 * ingest LOCK, against the cursor's UIDVALIDITY, by row id — the backfill for
 * rows stored before S2-L and the only refresh there is until S4.
 *
 * ── NO MODULE-SCOPE STATE (design §2) ────────────────────────────────────────
 * `limits` is configuration, read at call time. No caches, no connections.
 *
 * ── LOCK ─────────────────────────────────────────────────────────────────────
 * GET_LOCK(CONCAT('mailbox_ingest:', DATABASE()), 0) on a dedicated pooled
 * connection; held → the run returns {skipped:true}. The DATABASE() suffix is
 * load-bearing: lock names are server-global and the SiteGround MySQL may be
 * shared (YC3 P0-6) — never shorten it. SiteGround reaps a connection idle
 * for 60 s (wait_timeout) and a reaped connection silently RELEASES its lock,
 * while this run's work happens on other pooled connections — so the lock
 * connection is pinged every `limits.heartbeatMs`; a failed ping or a lock no
 * longer ours stops the run at the next checkpoint (lockLost:true).
 */

'use strict';

const crypto = require('crypto');
const transport = require('./imapTransport');
const emailIngestService = require('../emailIngestService');
const { withTransaction } = require('../../lib/withTransaction');
const { scrub, scrubLive, scrubDeep, liveResetTokens } = require('../../lib/accountMailScrub');

const SOURCE_NAME = 'mailbox-imap';
const ID_KINDS = Object.freeze(['rfc', 'provider']);
const ADAPTER_VERSION = 'yc-imap-1';
// The ONE spelling of the lock name. Every GET/IS_USED/RELEASE uses it.
// lib/dbLock's 'mailbox_ingest:<DATABASE()>' — byte-identical to the pre-T5
// CONCAT('mailbox_ingest:', DATABASE()) wherever that fit in 64 characters;
// only a name that did not (an error then) is now hashed.
const LOCK_EXPR = require('../../lib/dbLock').literalExpr('mailbox_ingest');
const DEFAULT_FOLDERS = Object.freeze({ INBOX: Object.freeze({ emit_to_rules: true }) });

/** Knobs, read at call time (tests shrink them). Env overrides are platform knobs. */
const limits = {
  defaultBudgetMs: 100_000,   // MAILBOX_INGEST_BUDGET_MS; under a 2-min tick (Cloud Scheduler */2)
  batchSize: 25,              // MAILBOX_INGEST_BATCH_SIZE; messages per IMAP fetch
  // FAILURE STREAKS and POISON MESSAGES (header) need BOTH a number of runs and
  // a span of time, so the tick cadence is a free knob: at */2, three runs is
  // four minutes, and a Gmail blip that short pages no one and quarantines nothing.
  alertAfter: 5,              // failed runs of a store-only folder (or backfill) in a row …
  alertAfterMs: 20 * 60_000,  // … for at least this long → one warning
  alertAfterEmitting: 3,      // … of a folder feeding the rules …
  alertAfterEmittingMs: 10 * 60_000, // … for at least this long → one ERROR
  alertAfterConnectionLimitMs: 30 * 60_000, // either kind, when the failure is CONNECTION_LIMIT: at least this long
  quarantineAfter: 3,         // new-pass failures on the SAME uid in a row …
  quarantineAfterMs: 10 * 60_000,    // … since its first → quarantined
  quarantineKeep: 20,         // quarantine records kept per folder in ingest_state
  quarantineBrakeMs: 24 * 3600_000, // same-signature quarantine within this window → HOLD instead (THE BRAKE)
  heartbeatMs: 20_000,        // lock-connection ping (SiteGround wait_timeout is 60 s)
  rekeyEmitSlackMs: 10 * 60_000,
  idChunk: 500,
};

// ─────────────────────────────────────────────────────────────────────────────
// Small helpers
// ─────────────────────────────────────────────────────────────────────────────

function envInt(name, dflt, lo, hi) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < lo || n > hi) {
    console.warn(`[mailboxIngest] ignoring ${name}=${raw} (want an integer ${lo}..${hi})`);
    return dflt;
  }
  return n;
}

function resolveBudgetMs(budgetMs) {
  if (Number.isFinite(Number(budgetMs)) && Number(budgetMs) > 0) return Number(budgetMs);
  return envInt('MAILBOX_INGEST_BUDGET_MS', limits.defaultBudgetMs, 1_000, 840_000);
}

function batchSize() {
  return envInt('MAILBOX_INGEST_BATCH_SIZE', limits.batchSize, 1, 200);
}

function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch (_) { return null; }
}

function chunks(list, n) {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

function errText(err) {
  const code = err && err.code ? `${err.code}: ` : '';
  const msg = err && err.message ? String(err.message) : String(err);
  // Sanitized IMAP errors already lead with their code.
  return (msg.startsWith('IMAP ') ? msg : code + msg).replace(/\s+/g, ' ').slice(0, 300);
}

// A failure that says nothing about the message being processed — the network,
// the IMAP server or the DB went away under it. Never counts toward a
// quarantine (POISON MESSAGES): an outage must not cost us mail.
const OUTAGE_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN',
  'ETIMEOUT', 'ESOCKET', 'CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT',
  'NoConnection', 'EConnectionClosed', 'ETHROTTLE',
  'PROTOCOL_CONNECTION_LOST', 'PROTOCOL_SEQUENCE_TIMEOUT', 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ER_CON_COUNT_ERROR', 'ER_LOCK_WAIT_TIMEOUT', 'ER_LOCK_DEADLOCK', 'ER_QUERY_INTERRUPTED', 'ER_SERVER_SHUTDOWN',
]);

/** THE BRAKE's comparison key: the error code, else its class and normalized text. */
function errSignature(err) {
  if (err && err.code) return String(err.code).slice(0, 64);
  return `${(err && err.name) || 'Error'}: ${errText(err)}`.slice(0, 160);
}

function isOutage(err) {
  if (!err) return false;
  if (err.code && OUTAGE_CODES.has(err.code)) return true;
  if (err.imap === true && err.transient === true && err.code !== 'INCOMPLETE_FETCH') return true;
  return err.fatal === true; // mysql2: the connection itself died (its closed-state error has no code)
}

function cut(v, n) {
  if (v == null) return null;
  const s = String(v);
  return s.length > n ? s.slice(0, n) : s;
}

/**
 * Folder config → [[name, {emit_to_rules:boolean, backfill:boolean}]].
 * Absent/empty → INBOX emitting. emit_to_rules is true only when exactly
 * true; backfill is false only when exactly false (S1 default: store history).
 */
function folderConfig(ingestFolders) {
  const cfg = parseJson(ingestFolders);
  const src = cfg && typeof cfg === 'object' && !Array.isArray(cfg) && Object.keys(cfg).length
    ? cfg : DEFAULT_FOLDERS;
  return Object.keys(src)
    .filter(name => typeof name === 'string' && name.length)
    .map(name => [name, {
      emit_to_rules: !!(src[name] && src[name].emit_to_rules === true),
      backfill: !(src[name] && src[name].backfill === false),
    }]);
}

/**
 * A mailbox row's emission identity (EMISSION IDENTITY above), from its two
 * override columns. Pure — the source ROW is resolved by the caller.
 *   → { sourceName, kind: 'rfc'|'provider', misconfig: string|null }
 * misconfig (only reachable by editing the row outside the PATCH route) means
 * "emit nothing for this mailbox": a half-set pair, an unknown kind, or
 * 'provider' under the shared default source.
 */
function emissionConfig(mb) {
  const name = mb && mb.emit_source_name != null && String(mb.emit_source_name).trim() !== ''
    ? String(mb.emit_source_name) : null;
  const kind = mb && mb.emit_id_kind != null && String(mb.emit_id_kind).trim() !== ''
    ? String(mb.emit_id_kind) : null;
  if (!name && !kind) return { sourceName: SOURCE_NAME, kind: 'rfc', misconfig: null };
  if (!name || !kind) {
    return { sourceName: name || SOURCE_NAME, kind: kind || 'rfc', misconfig: 'emit_source_name and emit_id_kind must be set together' };
  }
  if (!ID_KINDS.includes(kind)) return { sourceName: name, kind, misconfig: `unknown emit_id_kind ${JSON.stringify(kind)}` };
  if (kind === 'provider' && name === SOURCE_NAME) {
    return { sourceName: name, kind, misconfig: `provider ids are never emitted under the shared '${SOURCE_NAME}' source` };
  }
  return { sourceName: name, kind, misconfig: null };
}

/** The dedupe key a transport message is emitted under, or null (never emit). */
function emitKeyOf(kind, m) {
  if (kind === 'provider') return (m && m.providerId) || null;
  return (m && m.envelope && m.envelope.messageId) || null;
}

/** A subject as the CONTENT-AWARE RFC KEY compares it: whitespace collapsed, trimmed, lower-cased. */
function subjectNorm(subject) {
  return String(subject == null ? '' : subject).replace(/\s+/g, ' ').trim().toLowerCase();
}

/** The `#s:` suffix of a content-aware key: 12 hex of sha1(subjectNorm). */
function subjectTag(subject) {
  return crypto.createHash('sha1').update(subjectNorm(subject), 'utf8').digest('hex').slice(0, 12);
}

const CONTENT_KEY_RE = /^(.+)#s:([0-9a-f]{12})$/;

/** A content-aware key → { rfc, tag } (tag null for a bare id). */
function splitContentKey(key) {
  const m = CONTENT_KEY_RE.exec(String(key == null ? '' : key));
  return m ? { rfc: m[1], tag: m[2] } : { rfc: key == null ? null : String(key), tag: null };
}

/**
 * The CONTENT-AWARE RFC KEY (header) a message with RFC id `rfc` and this
 * subject is emitted under, by `sourceName`: the bare id unless that source
 * already logged the bare id for a DIFFERENT subject. Only for RFC-keyed
 * emission; the caller holds the ingest lock.
 */
async function rfcEmitKey(db, sourceName, rfc, subject) {
  const id = rfc == null ? '' : String(rfc).trim().replace(/^<|>$/g, '');
  if (!id) return null;
  const [[first]] = await db.query(
    'SELECT subject FROM email_log WHERE source = ? AND message_id = ? LIMIT 1', [sourceName, id]
  );
  if (!first || subjectNorm(first.subject) === subjectNorm(subject)) return id;
  return `${id}#s:${subjectTag(subject)}`;
}

/**
 * A draft — never stored, never emitted (the DRAFT GUARD): the transport's
 * marker, the \Draft flag, or the Gmail \Draft label (the only signal Gmail
 * gives in All Mail — header). Re-checked here, not trusted to the transport.
 */
function isDraft(m) {
  return !!m && (m.draft === true
    || (Array.isArray(m.flags) && m.flags.includes('draft'))
    || transport.hasDraftLabel(m.labels));
}

function backfillPending(st) {
  return !!st && Number(st.backfill_uid) > 1;
}

// ─────────────────────────────────────────────────────────────────────────────
// Header / address / body helpers (envelope parity with ref/gas.js)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * RFC 5322 header block → { all: {name: [values]}, flat: {name: value|values} }.
 * Folded lines unfold onto the previous value — a port of the Apps Script
 * adapter's parseHeaderBlock, so headers.all has the same shape.
 */
function parseHeaderBlock(block) {
  // A header NAME is the sender's text. On a plain {} a header called
  // `constructor` or `__proto__` finds an Object.prototype member where the
  // list of values is expected and the push below throws — one such message
  // failed its folder on every run. No prototype, no inherited names.
  const all = Object.create(null);
  let current = null;
  for (const line of String(block || '').split(/\r?\n/)) {
    if (line === '') { current = null; continue; }
    if (current !== null && (line[0] === ' ' || line[0] === '\t')) {
      const arr = all[current];
      arr[arr.length - 1] += ' ' + line.replace(/^\s+/, '');
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) { current = null; continue; }
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    (all[name] || (all[name] = [])).push(value);
    current = name;
  }
  // `flat` is handed on in the envelope (headers.all) and stored as JSON: a
  // plain object, each name defined as an OWN key (assigning `__proto__`
  // would re-point the object instead of adding the key).
  const flat = {};
  for (const [k, v] of Object.entries(all)) {
    Object.defineProperty(flat, k, { value: v.length === 1 ? v[0] : v, enumerable: true, writable: true, configurable: true });
  }
  return { all, flat };
}

function firstHeader(parsed, name) {
  const v = parsed.all[name];
  return v && v.length ? v[0] : null;
}

/** Same extraction as ref/gas.js parseAuthMethod. */
function parseAuthMethod(raw, method) {
  if (raw == null || raw === '') return null;
  const m = String(raw).match(new RegExp('(?:^|[\\s;])' + method + '=([a-zA-Z]+)'));
  return m ? m[1].toLowerCase() : null;
}

/** All <id> tokens of a References / In-Reply-To value, brackets stripped. */
function messageIdList(raw) {
  if (!raw) return [];
  const out = [];
  const re = /<([^<>\s]+)>/g;
  let m;
  while ((m = re.exec(String(raw)))) out.push(m[1]);
  return out;
}

/** {name, address} list → canonical-envelope [{name, email}] (emails lowercased, blanks dropped). */
function envelopeAddrs(list) {
  return (list || [])
    .filter(a => a && a.address && String(a.address).includes('@'))
    .map(a => ({ name: a.name || '', email: String(a.address).trim().toLowerCase() }));
}

/** Display form: `Name <a@b>` or `a@b`. Quotes the name when it carries specials. */
function displayAddr(a) {
  const email = String(a.email || '').trim();
  const name = String(a.name || '').replace(/[\r\n]+/g, ' ').trim();
  if (!name || name.toLowerCase() === email) return email;
  const q = /[(),:;<>@[\]"\\]/.test(name) ? `"${name.replace(/["\\]/g, '\\$&')}"` : name;
  return `${q} <${email}>`;
}

function displayList(list) {
  const s = (list || []).map(displayAddr).filter(Boolean).join(', ');
  return s || null;
}

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };

/**
 * Character references → text: numeric and the named set above, semicolon
 * required (attribute-safe: an href's `&nbsp=2` is a query parameter, not a
 * space). Numeric references to C0 controls other than TAB/LF decode to
 * nothing — they are not text, and U+0001/U+0002 are htmlToText's link
 * placeholders.
 */
function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k[0] === '#') {
      const cp = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp >= 0x110000) return m;
      return cp < 0x20 && cp !== 9 && cp !== 10 ? '' : String.fromCodePoint(cp);
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, k) ? ENTITIES[k] : m;
  });
}

const LINK_OPEN = '\u0001';
const LINK_CLOSE = '\u0002';
const LINK_SLOT = /\u0001(\d+)\u0002/g;

/**
 * `<a href="http(s)://…">label</a>` → `label` + a placeholder for ` <url>`,
 * Gmail's plain-text link form (court NEFs: `26-44883-mlo <https://ecf…>`,
 * the docket and doc1 links staff open from case notes). href quoted either
 * way or unquoted (NEFs use both, upper- and lower-case). Label empty → the
 * `<url>` alone; label equal to the URL → the label alone (no duplicate).
 * Other schemes, relative hrefs and name-anchors keep only the label. The
 * URL rides a placeholder so the tag/entity/whitespace passes never touch it.
 * The label scan is bounded (ANCHOR_LABEL_MAX) so a message full of unclosed
 * <a> tags costs linear time, not a scan to the end per tag; a longer label
 * keeps its text and loses only the URL.
 */
const ANCHOR_LABEL_MAX = 4000;
const ANCHOR_RE = new RegExp(`<a\\b([^>]*)>([\\s\\S]{0,${ANCHOR_LABEL_MAX}}?)<\\/a\\s*>`, 'gi');
function anchorsToText(html, urls) {
  return html.replace(ANCHOR_RE, (m, attrs, inner) => {
    const hm = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs);
    const href = hm ? decodeEntities(hm[1] ?? hm[2] ?? hm[3]).replace(/[\t\n]/g, '').trim() : '';
    if (!/^https?:\/\/[^\s<>]/i.test(href)) return inner;
    const label = decodeEntities(inner.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (label === href) return inner;
    const slot = `${LINK_OPEN}${urls.push(href) - 1}${LINK_CLOSE}`;
    return label ? `${inner} ${slot}` : slot;
  });
}

/**
 * HTML → readable text, for HTML-only mail. Parity matters: the court rules
 * regex the envelope's `text` (8–10 fields, 16 docket text) or carry it
 * whole (15 message, 22 description, 12 AI extract), and court NEFs are
 * text/html only — the Apps Script source gets Gmail's derived plain text
 * there; this is ours. Matches Gmail where it matters (links as `label
 * <url>`, LF line ends) and differs deliberately where Gmail is worse: no
 * ~75-column hard wrap (Gmail's wrap truncates rule 8's filer), no `*bold*`
 * / `_underline_` markers, no dash or underscore lines for <hr> (a line
 * break instead), bare `&nbsp` decoded. <img alt> renders as its alt text,
 * as Gmail's does. Measured: ref/MAILBOX_GMAIL_PARITY.md §0.
 *
 * opts.links = false keeps link URLs out (mail_messages.snippet).
 */
function htmlToText(html, { links = true } = {}) {
  if (!html) return '';
  const urls = [];
  let s = String(html)
    .replace(/[\u0001\u0002]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/<(script|style|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<img\b([^>]*)>/gi, (m, attrs) => {
    const a = /(?:^|\s)alt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs);
    const alt = a ? String(a[1] ?? a[2] ?? a[3]).trim() : '';
    return alt ? ` ${alt} ` : ' ';
  });
  if (links) s = anchorsToText(s, urls);
  // Bare `&nbsp` (no semicolon — court NEFs carry `&nbsp &nbsp` runs): text
  // only, so after the hrefs are parked and BEFORE tags go (`&nbsp<b>` still
  // ends the reference). A space as browsers show it; Gmail's plain text
  // leaves it literal. `&amp;nbsp` is untouched here and decodes to the
  // literal "&nbsp" below.
  s = decodeEntities(s
    .replace(/&nbsp(?![a-z0-9;])/gi, ' ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote|pre|section|article|header|footer)\s*>/gi, '\n')
    .replace(/<(p|div|tr|li|h[1-6]|table|blockquote|pre)\b[^>]*>/gi, '\n')
    .replace(/<\/(td|th)\s*>/gi, ' ')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return urls.length ? s.replace(LINK_SLOT, (m, i) => `<${urls[Number(i)]}>`) : s;
}

/** Header Date when sane, else INTERNALDATE, else null. */
function effectiveDate(m) {
  const d = m.envelope && m.envelope.date;
  if (d instanceof Date && !Number.isNaN(d.getTime())) {
    const y = d.getUTCFullYear();
    if (y >= 1970 && y <= 2100) return d;
  }
  return m.internalDate instanceof Date && !Number.isNaN(m.internalDate.getTime()) ? m.internalDate : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Row + envelope builders (pure)
// ─────────────────────────────────────────────────────────────────────────────

/** A transport message → mail_messages column values. */
function buildRow(mailboxId, folder, m) {
  const hdr = parseHeaderBlock(m.headerBlock);
  const env = m.envelope || {};
  const refs = messageIdList(firstHeader(hdr, 'references'));
  const inReplyTo = env.inReplyTo || messageIdList(firstHeader(hdr, 'in-reply-to'))[0] || null;
  // Thread root: first References entry (oldest ancestor), else the parent,
  // else the message itself — the whole rule (OQ1, answered in S2: no
  // subject/participants fallback).
  const threadKey = refs[0] || inReplyTo || env.messageId || null;
  const from = envelopeAddrs(env.from);
  const snippetSrc = m.text != null ? m.text : htmlToText(m.html, { links: false });
  return {
    mailbox_id: mailboxId,
    folder,
    uid: m.uid,
    message_id: cut(env.messageId, 512),
    provider_id: m.providerId ? cut(String(m.providerId), 64) : null,
    // GMAIL LABELS: the snapshot as fetched; null = not Gmail / unknown.
    gmail_labels: Array.isArray(m.labels) ? JSON.stringify(m.labels.map(String)) : null,
    in_reply_to: cut(inReplyTo, 512),
    thread_key: cut(threadKey, 512),
    from_addr: from.length ? cut(displayAddr(from[0]), 255) : null,
    to_addrs: displayList(envelopeAddrs(env.to)),
    cc_addrs: displayList(envelopeAddrs(env.cc)),
    subject: env.subject != null ? String(env.subject) : null,
    date: effectiveDate(m),
    // scrubbed again: stripping tags can rejoin a link the markup had split
    snippet: cut(scrub(String(snippetSrc || '').replace(/\s+/g, ' ').trim()), 255) || null,
    body_text: m.text != null ? m.text : null,
    body_html: m.html != null ? m.html : null,
    attachments: JSON.stringify(Array.isArray(m.attachments) ? m.attachments : []),
    size: Number.isFinite(Number(m.size)) ? Number(m.size) : null,
    flags: (m.flags || []).join(','),
  };
}

/**
 * The `text` an envelope carries: the text/plain part, or — when that is
 * absent or empty and there is HTML — htmlToText(html). ONE derivation, used
 * by buildEnvelope AND by previewEmission (the pre-emission text-parity
 * check), so the preview cannot drift from what is emitted.
 */
function emitText(text, html) {
  const t = text != null ? String(text) : '';
  const h = html != null ? String(html) : '';
  if (!t && h) return { text: htmlToText(h), derived: true };
  return { text: t, derived: false };
}

/**
 * A transport message → the canonical envelope emailIngestService consumes
 * (same shape the Apps Script adapter posts — ref/gas.js
 * buildCanonicalEnvelope), plus a `mailbox` provenance block.
 */
function buildEnvelope({ source, mailbox, folder, uidValidity, m, receivedAt, idKind = 'rfc', rowId = null, emitKey }) {
  const hdr = parseHeaderBlock(m.headerBlock);
  const env = m.envelope || {};
  const warnings = [];

  let to = envelopeAddrs(env.to);
  if (!to.length) {
    const bcc = envelopeAddrs(env.bcc);
    if (bcc.length) { to = bcc; warnings.push('to_empty_fell_back_to_bcc'); }
    else warnings.push('to_empty_and_no_bcc');
  }
  // Delivered-To is the receiving address (plus-tags intact) — what the Apps
  // Script adapter uses. Absent → the mailbox's own address: it is, by
  // construction, where this copy was delivered.
  const delivered = envelopeAddrsFromHeader(firstHeader(hdr, 'delivered-to'))[0]
    || String(mailbox.address || '').toLowerCase() || null;
  let localPart = null; let plusTag = null; let domain = null;
  if (delivered && delivered.lastIndexOf('@') > 0) {
    const at = delivered.lastIndexOf('@');
    const lp = delivered.slice(0, at);
    domain = delivered.slice(at + 1) || null;
    const plus = lp.indexOf('+');
    localPart = plus >= 0 ? lp.slice(0, plus) : lp;
    plusTag = plus >= 0 ? lp.slice(plus + 1) : null;
  }

  const authRaw = firstHeader(hdr, 'authentication-results');
  const date = effectiveDate(m);
  const html = m.html != null ? m.html : '';
  const et = emitText(m.text, html);
  const text = et.text;
  if (et.derived) warnings.push('text_derived_from_html');
  if (m.textTruncated) warnings.push('text_truncated');
  if (m.htmlTruncated) warnings.push('html_truncated');

  return {
    schema_version: '1',
    received_at: receivedAt,
    source: source.name,
    adapter_version: ADAPTER_VERSION,
    kind: 'email',
    envelope: {
      sender: null,
      recipient: delivered,
      local_part: localPart,
      plus_tag: plusTag,
      domain,
      exim_message_id: null,
      exim_local_part_raw: null,
      exim_domain_raw: null,
    },
    from: envelopeAddrs(env.from)[0] || { name: '', email: '' },
    to,
    cc: envelopeAddrs(env.cc),
    reply_to: envelopeAddrs(env.replyTo),
    subject: env.subject != null ? String(env.subject) : '',
    date: firstHeader(hdr, 'date') || (date ? date.toUTCString() : null),
    text,
    html,
    // `part` (+ mailbox.message_row_id below) let an automation address one
    // attachment's bytes through mailAttachmentService — the url stays null:
    // bytes are never in the envelope (design D1). Additive; the Apps Script
    // envelope has neither.
    attachments: (m.attachments || []).map(a => ({
      filename: a.filename, mime: a.mime, size: a.size, url: null, content_id: a.cid || '',
      part: a.part != null ? String(a.part) : null,
    })),
    auth: {
      spf: parseAuthMethod(authRaw, 'spf'),
      dkim: parseAuthMethod(authRaw, 'dkim'),
      dmarc: parseAuthMethod(authRaw, 'dmarc'),
      arc: parseAuthMethod(authRaw, 'arc'),
      antispam_result: firstHeader(hdr, 'x-antispam-scan-result'),
      raw_authentication_results: authRaw,
    },
    headers: {
      // This source's (source, message_id) dedupe key in email_log — the
      // EMISSION IDENTITY above: the RFC Message-ID ('rfc', content-aware:
      // processMessage passes rfcEmitKey's answer as emitKey), or the
      // provider id ('provider'), with the RFC id still in
      // headers.all['message-id'] and mailbox.rfc_message_id.
      message_id: emitKey !== undefined ? emitKey : emitKeyOf(idKind, m),
      in_reply_to: firstHeader(hdr, 'in-reply-to'),
      references: firstHeader(hdr, 'references'),
      content_type: firstHeader(hdr, 'content-type'),
      list_id: firstHeader(hdr, 'list-id'),
      all: hdr.flat,
    },
    raw: { headers_block: m.headerBlock || null, body_block: null },
    mailbox: {
      id: mailbox.id, address: mailbox.address, folder, uid: m.uid, uidvalidity: uidValidity,
      id_kind: idKind, provider_id: m.providerId || null, rfc_message_id: env.messageId || null,
      // mail_messages.id of the stored copy (stored BEFORE emission, so always
      // known here) — the email_attachments_* functions' mail_message_id.
      message_row_id: rowId != null ? Number(rowId) : null,
    },
    _parse_warnings: warnings,
  };
}

function envelopeAddrsFromHeader(raw) {
  if (!raw) return [];
  const m = String(raw).match(/<([^<>\s]+@[^<>\s]+)>/) || String(raw).match(/([^\s<>,;]+@[^\s<>,;]+)/);
  return m ? [m[1].trim().toLowerCase()] : [];
}

// ─────────────────────────────────────────────────────────────────────────────
// UIDVALIDITY re-key plan (pure)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * stored:  [{id, uid, message_id, provider_id?}] — this folder's mail_messages rows
 * current: [{uid, messageId, providerId?}]       — the server's folder right now
 *
 * Match key per stored row: its provider id when it has one AND the server
 * listing carries provider ids (Gmail's X-GM-MSGID survives a UIDVALIDITY
 * change and is unique where Message-IDs are not); otherwise its Message-ID.
 * A row re-maps only when its key is present AND unique among stored rows AND
 * unique on the server, and the server UID is not already taken. Everything
 * else stored is an orphan (purged); everything on the server that matched
 * nothing is `unmatched` (the backfill pass stores it).
 *
 * @returns {{ remap: Array<{id, oldUid, newUid}>, moving: Array<{id, oldUid, newUid}>,
 *             orphans: number[], unmatchedUids: number[] }}
 */
function planRekey(stored, current) {
  const norm = (v) => transport.normalizeMessageId(v);
  const pidNorm = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim().toLowerCase());
  const serverHasPids = (current || []).some(c => pidNorm(c.providerId));
  const group = (map, key, v) => { (map.get(key) || map.set(key, []).get(key)).push(v); };

  const storedByPid = new Map();
  const storedByMid = new Map();
  for (const r of stored || []) {
    const pid = serverHasPids ? pidNorm(r.provider_id) : null;
    if (pid) { group(storedByPid, pid, r); continue; }
    const mid = norm(r.message_id);
    if (mid) group(storedByMid, mid, r);
  }
  const currentByPid = new Map();
  const currentByMid = new Map();
  for (const c of current || []) {
    const pid = pidNorm(c.providerId);
    if (pid) group(currentByPid, pid, Number(c.uid));
    const mid = norm(c.messageId);
    if (mid) group(currentByMid, mid, Number(c.uid));
  }
  const remap = [];
  const matchedIds = new Set();
  const taken = new Set();
  const match = (storedBy, currentBy) => {
    for (const [key, rows] of storedBy) {
      const uids = currentBy.get(key);
      if (rows.length !== 1 || !uids || uids.length !== 1 || taken.has(uids[0])) continue;
      remap.push({ id: rows[0].id, oldUid: rows[0].uid == null ? null : Number(rows[0].uid), newUid: uids[0] });
      matchedIds.add(rows[0].id);
      taken.add(uids[0]);
    }
  };
  match(storedByPid, currentByPid);
  match(storedByMid, currentByMid);
  const orphans = (stored || []).filter(r => !matchedIds.has(r.id)).map(r => r.id);
  const unmatchedUids = (current || []).map(c => Number(c.uid)).filter(u => !taken.has(u)).sort((a, b) => a - b);
  const moving = remap.filter(r => r.oldUid !== r.newUid);
  return { remap, moving, orphans, unmatchedUids };
}

// ─────────────────────────────────────────────────────────────────────────────
// DB access
// ─────────────────────────────────────────────────────────────────────────────

// The ONLY projections that select imap_secret (ciphertext). It is handed to
// imapTransport, which alone decrypts it. Never log one of these rows.
const CONNECTION_COLUMNS =
  'id, address, imap_host, imap_port, imap_user, imap_secret, ingest_folders, ingest_state, active, ingest_enabled, emit_source_name, emit_id_kind';

async function listIngestMailboxes(db) {
  const [rows] = await db.query(
    `SELECT ${CONNECTION_COLUMNS} FROM mailboxes WHERE active = 1 AND ingest_enabled = 1 ORDER BY id ASC`
  );
  return rows;
}

/** One mailbox's connection row (any active/ingest state), or null. */
async function loadConnectionRow(db, mailboxId) {
  const [[row]] = await db.query(`SELECT ${CONNECTION_COLUMNS} FROM mailboxes WHERE id = ? LIMIT 1`, [mailboxId]);
  return row || null;
}

/**
 * The source rows this run may emit under: name → {id, name, active}. Only
 * id/name/active are read — never api_key: an in-process emission does not
 * authenticate (emailIngestService.ingestEmail uses source.id and source.name
 * only), so an HTTP-keyed row like gmail-firm works here untouched, and its
 * last_used_at keeps meaning "last HTTP post".
 */
async function loadSources(db, names) {
  const want = [...new Set((names || []).filter(Boolean).map(String))];
  const out = new Map();
  if (!want.length) return out;
  const [rows] = await db.query(
    'SELECT id, name, active FROM email_ingest_sources WHERE name IN (?)', [want]
  );
  for (const r of rows) out.set(String(r.name).toLowerCase(), { id: r.id, name: r.name, active: !!Number(r.active) });
  return out;
}

/**
 * Persist the whole cursor object. `updated_at = updated_at` keeps the
 * ON UPDATE timestamp meaning "config last edited", not "last polled".
 */
async function writeState(db, mailboxId, state) {
  await db.query(
    'UPDATE mailboxes SET ingest_state = ?, updated_at = updated_at WHERE id = ?',
    [JSON.stringify(state), mailboxId]
  );
}

async function existingRows(db, mailboxId, folder, uids) {
  const out = new Map();
  for (const part of chunks(uids, limits.idChunk)) {
    const [rows] = await db.query(
      'SELECT id, uid, log_id FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND uid IN (?)',
      [mailboxId, folder, part]
    );
    for (const r of rows) out.set(Number(r.uid), r);
  }
  return out;
}

/** An earlier execution's log row for this emit key under this source, if any. */
async function recoverLogId(db, sourceId, messageId) {
  if (!sourceId || !messageId) return null;
  const [[row]] = await db.query(
    `SELECT log_id FROM email_ingest_executions
      WHERE source_id = ? AND message_id = ? AND log_id IS NOT NULL
      ORDER BY id ASC LIMIT 1`,
    [sourceId, String(messageId).slice(0, 255)]
  );
  return row && row.log_id ? Number(row.log_id) : null;
}

async function stampLogId(db, rowId, logId) {
  await db.query('UPDATE mail_messages SET log_id = ? WHERE id = ? AND log_id IS NULL', [logId, rowId]);
}

const INSERT_COLS = [
  'mailbox_id', 'folder', 'uid', 'message_id', 'provider_id', 'gmail_labels', 'in_reply_to', 'thread_key', 'from_addr',
  'to_addrs', 'cc_addrs', 'subject', 'date', 'snippet', 'body_text', 'body_html',
  'attachments', 'size', 'flags',
];

/** Insert-or-noop on UNIQUE(mailbox_id, folder, uid). insertId 0 ⇔ it already existed. */
async function insertRow(db, row) {
  const [r] = await db.query(
    `INSERT INTO mail_messages (${INSERT_COLS.join(', ')})
     VALUES (${INSERT_COLS.map(() => '?').join(', ')})
     ON DUPLICATE KEY UPDATE id = id`,
    INSERT_COLS.map(c => row[c])
  );
  return Number(r.insertId) || 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Lock
// ─────────────────────────────────────────────────────────────────────────────

async function acquireLock(db) {
  const conn = await db.getConnection();
  let got = false;
  try {
    const [[r]] = await conn.query(`SELECT GET_LOCK(${LOCK_EXPR}, 0) AS got`);
    got = !!r && Number(r.got) === 1;
  } catch (err) {
    try { conn.release(); } catch (_) { try { conn.destroy(); } catch (_) { /* gone */ } }
    throw err;
  }
  if (!got) {
    try { conn.release(); } catch (_) { try { conn.destroy(); } catch (_) { /* gone */ } }
    return null;
  }
  let lost = false;
  let closed = false;
  const beat = setInterval(() => {
    if (closed) return;
    conn.query(`SELECT IS_USED_LOCK(${LOCK_EXPR}) = CONNECTION_ID() AS mine`)
      .then(([[h]]) => { if (!closed && (!h || Number(h.mine) !== 1)) lost = true; })
      .catch(() => { if (!closed) lost = true; });
  }, limits.heartbeatMs);
  if (typeof beat.unref === 'function') beat.unref();
  return {
    lost: () => lost,
    async release() {
      if (closed) return;
      closed = true;
      clearInterval(beat);
      let clean = true;
      try { await conn.query(`SELECT RELEASE_LOCK(${LOCK_EXPR})`); } catch (_) { clean = false; }
      if (clean) {
        try { conn.release(); } catch (_) { try { conn.destroy(); } catch (_) { /* gone */ } }
      } else {
        // Closing the socket releases the lock anyway.
        try { conn.destroy(); } catch (_) { /* gone */ }
      }
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Alerts (deferred require — circular-dep safety convention)
// ─────────────────────────────────────────────────────────────────────────────

function sendAlert(db, o) {
  try {
    const { alert } = require('../../lib/alerting');
    return Promise.resolve(alert(db, { source: 'app', ...o })).catch(() => {});
  } catch (_) {
    return Promise.resolve();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-folder state bookkeeping
// ─────────────────────────────────────────────────────────────────────────────

/**
 * `checkedAt` (new pass only): when the folder was EXAMINEd for a pass that
 * then ran to completion — every message delivered before it is processed.
 * It is the re-key's emit horizon, so a pass cut short by the budget must not
 * move it (the unprocessed tail would later count as "already seen").
 */
function markOk(state, folder, phase, checkedAt) {
  const st = state[folder] || (state[folder] = {});
  if (phase === 'new') { clearStreak(st, 'errors'); if (checkedAt) st.checked_at = checkedAt; }
  else clearStreak(st, 'backfill_errors');
  if (!st.errors && !st.backfill_errors) { delete st.last_error; delete st.last_error_at; }
}

/** A streak is `<key>` (runs), `<key>_since` (its first failure) and `<key>_alerted_at` (its one alert). */
function clearStreak(st, key) {
  delete st[key];
  delete st[`${key}_since`];
  delete st[`${key}_alerted_at`];
}

/** @returns {number} the streak length after this failure */
function markError(state, folder, phase, err, nowIso) {
  const st = state[folder] || (state[folder] = {});
  const key = phase === 'new' ? 'errors' : 'backfill_errors';
  const prev = Number(st[key]) || 0;
  st[key] = prev + 1;
  // The streak's start. A state written before streaks carried one has the
  // count alone: its last failure stands in (read before it is overwritten).
  if (!prev) st[`${key}_since`] = nowIso;
  else if (!st[`${key}_since`]) st[`${key}_since`] = st.last_error_at || nowIso;
  st.last_error = errText(err);
  st.last_error_at = nowIso;
  return st[key];
}

/** Elapsed ms since an ISO time; an unreadable one counts as long ago (the run count still gates). */
function elapsedSince(ctx, iso) {
  const ms = ctx.now() - Date.parse(iso);
  return Number.isFinite(ms) ? ms : Infinity;
}

// ─────────────────────────────────────────────────────────────────────────────
// The run
// ─────────────────────────────────────────────────────────────────────────────

function newSummary() {
  return {
    skipped: false,
    lockLost: false,
    mailboxes: 0,
    folders: 0,
    fetched: 0,
    stored: 0,
    backfilled: 0,
    emitted: 0,
    duplicates: 0,
    rekeyed: 0,
    skippedBudget: 0,
    errors: 0,
    noProviderId: 0,
    draftsSkipped: 0,
    quarantined: 0,
    quarantineSkipped: 0,
    pipeline: {},
    emitDisabled: null,
    emitSources: {},
    details: [],
    durationMs: 0,
  };
}

/**
 * Store (and maybe emit) one message. `mb._emit` is the mailbox's emission
 * context ({source, kind, sourceName}, resolved once per run).
 * @returns {Promise<'stored'|'present'|'duplicate'|'unemittable'>}
 */
async function processMessage(ctx, mb, folder, cfg, st, m, pass, existing) {
  const { db, summary } = ctx;
  const em = mb._emit || { source: null, kind: 'rfc' };
  const source = em.source;
  const mid = m.envelope && m.envelope.messageId;
  let key = emitKeyOf(em.kind, m);
  let rowId = existing ? existing.id : null;
  let logIdNull = existing ? existing.log_id == null : true;
  let inserted = false;
  // No forgotten-password link is kept (lib/accountMailScrub.js): cut here,
  // before the mail_messages row and before the envelope ingest is handed.
  // By its shape, and by the codes that are live right now (a part that still
  // carries one is not stored at all).
  const live = await liveResetTokens(db);
  if (m && typeof m.text === 'string') m.text = scrubLive(m.text, live);
  if (m && typeof m.html === 'string') m.html = scrubLive(m.html, live);
  // The subject too — and so it still equals what ingest stores (rfcEmitKey compares them).
  if (m && m.envelope && typeof m.envelope.subject === 'string') m.envelope.subject = scrubLive(m.envelope.subject, live);

  if (!existing) {
    // Secondary dedupe: the same message already stored in this folder under
    // another UID (duplicate delivery, a client re-append). A provider id is
    // the message's identity where the server has one (two Gmail messages
    // can share a Message-ID); elsewhere the Message-ID AND the subject
    // (subjectNorm — the CONTENT-AWARE RFC KEY's test: ECF's "Docket Entry
    // has been updated" reuses the corrected notice's Message-ID and must be
    // stored, not dropped as a copy).
    let dup = null;
    if (m.providerId) {
      [[dup]] = await db.query(
        'SELECT id FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND provider_id = ? LIMIT 1',
        [mb.id, folder, String(m.providerId).slice(0, 64)]
      );
    } else if (mid) {
      const [same] = await db.query(
        'SELECT id, subject FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND message_id = ? LIMIT 50',
        [mb.id, folder, String(mid).slice(0, 512)]
      );
      const want = subjectNorm(m.envelope && m.envelope.subject);
      dup = same.find(r => subjectNorm(r.subject) === want) || null;
    }
    if (dup) { summary.duplicates++; ctx.folderStats.duplicates++; return 'duplicate'; }
    // every string of the row — a sender's display name and an attachment's file name are the sender's text too
    const id = await insertRow(db, scrubDeep(buildRow(mb.id, folder, m), live));
    if (id) {
      rowId = id;
      inserted = true;
      if (pass === 'new') { summary.stored++; ctx.folderStats.stored++; }
      else { summary.backfilled++; ctx.folderStats.backfilled++; }
    } else {
      // A concurrent writer got there first (lock lost mid-run).
      const [[row]] = await db.query(
        'SELECT id, log_id FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND uid = ? LIMIT 1',
        [mb.id, folder, m.uid]
      );
      summary.duplicates++;
      ctx.folderStats.duplicates++;
      if (!row) return 'present';
      rowId = row.id;
      logIdNull = row.log_id == null;
    }
  }

  // ── Emit decision ──
  let emit = false;
  if (cfg.emit_to_rules && source && source.active) {
    if (pass === 'new') {
      emit = inserted || logIdNull; // logIdNull on an existing row = crash window, retry
    } else if (inserted && st.backfill_emit_after) {
      const after = Date.parse(st.backfill_emit_after);
      const when = m.internalDate || (m.envelope && m.envelope.date) || null;
      emit = Number.isFinite(after) && when instanceof Date &&
        when.getTime() >= after - limits.rekeyEmitSlackMs;
    }
  }

  // ── The provider-id guard (EMISSION IDENTITY) ──
  // A provider-keyed mailbox never emits a message it has no provider id
  // for — no RFC fallback. Stored, counted, alerted; the cursor moves on.
  if (emit && em.kind === 'provider' && !key) {
    summary.noProviderId++;
    summary.errors++;
    ctx.folderStats.no_provider_id = (ctx.folderStats.no_provider_id || 0) + 1;
    st.no_provider_id_total = (Number(st.no_provider_id_total) || 0) + 1;
    st.last_no_provider_id_at = new Date(ctx.now()).toISOString();
    st.last_no_provider_id_uid = m.uid;
    return 'unemittable';
  }

  // The CONTENT-AWARE RFC KEY: decided here, once, for the emission and the
  // bridge below alike (both look the message up under this source).
  if (em.kind === 'rfc' && key && source && (emit || inserted)) {
    key = await rfcEmitKey(db, source.name, key, m.envelope && m.envelope.subject);
  }

  if (emit) {
    const envelope = buildEnvelope({
      source, mailbox: mb, folder, uidValidity: st.uidvalidity, m,
      receivedAt: new Date(ctx.now()).toISOString(), idKind: em.kind, rowId, emitKey: key,
    });
    let result;
    try {
      result = await emailIngestService.ingestEmail(db, source, envelope, null);
    } catch (err) {
      // Mirror routes/api.emailIngest.js: a pipeline throw still leaves an
      // execution row — keyed like the emission it failed (same source, same
      // key), so a retry's row and this one name the same message. Best
      // effort; the folder then stops and retries.
      try {
        await db.query(
          `INSERT INTO email_ingest_executions (source_id, message_id, status, error, remote_ip)
           VALUES (?, ?, 'error', ?, NULL)`,
          [source.id, key ? String(key).slice(0, 255) : null, errText(err).slice(0, 1000)]
        );
      } catch (writeErr) {
        console.error('[mailboxIngest] failed to write error execution:', writeErr.code || '', writeErr.message);
      }
      throw err;
    }
    summary.emitted++;
    ctx.folderStats.emitted++;
    const status = (result && result.status) || 'unknown';
    summary.pipeline[status] = (summary.pipeline[status] || 0) + 1;
    let logId = result && result.logId ? Number(result.logId) : null;
    if (!logId && status === 'duplicate') logId = await recoverLogId(db, source.id, key);
    if (logId) await stampLogId(db, rowId, logId);
  } else if (inserted && key && source) {
    // Not emitted from here, but the same message may already be in the log
    // under this mailbox's emit identity (another mailbox / folder of this
    // source) — bridge to it, by the same content-aware key.
    const logId = await recoverLogId(db, source.id, key);
    if (logId) await stampLogId(db, rowId, logId);
  }
  return inserted ? 'stored' : 'present';
}

/** This folder's quarantined UIDs under its current UIDVALIDITY (POISON MESSAGES). */
function quarantinedUids(st) {
  const out = new Set();
  for (const q of Array.isArray(st && st.quarantined) ? st.quarantined : []) {
    if (q && Number(q.uidvalidity) === Number(st.uidvalidity) && Number(q.uid) > 0) out.add(Number(q.uid));
  }
  return out;
}

/**
 * Process `uids` in the given order. `onBatch(last)` runs after each fully
 * processed batch (the caller advances + persists its cursor there, so a
 * crash replays at most one batch). Returns the last UID fully processed
 * (null if none). On failure, throws with err.progressUid set the same way,
 * so the caller can advance past the messages that did complete, and — when
 * the failure belongs to one message — err.stuckUid (+ err.stuckMessageId)
 * naming it (POISON MESSAGES). The new pass skips quarantined UIDs.
 */
async function processUids(ctx, session, mb, folder, cfg, st, uids, pass, onBatch) {
  const { db, summary } = ctx;
  const skip = pass === 'new' ? quarantinedUids(st) : new Set();
  let last = null;
  for (const batch of chunks(uids, batchSize())) {
    if (last != null) await onBatch(last);
    if (ctx.stop()) return { last, stopped: true };
    const have = await existingRows(db, mb.id, folder, batch);
    const src = mb._emit && mb._emit.source;
    const emitting = cfg.emit_to_rules && src && src.active;
    const need = batch.filter(u => {
      if (skip.has(u)) return false;
      const row = have.get(u);
      if (!row) return true;
      return pass === 'new' && emitting && row.log_id == null; // crash-window re-emit needs the body
    });
    let fetched = [];
    try {
      if (need.length) fetched = await session.fetchMessages(need);
    } catch (err) {
      err.progressUid = last;
      // The server would not send these messages: the lowest one holds the folder.
      if (err.code === 'INCOMPLETE_FETCH' && Array.isArray(err.uids) && err.uids.length) {
        err.stuckUid = Math.min(...err.uids.map(Number));
      }
      throw err;
    }
    summary.fetched += fetched.length;
    ctx.folderStats.fetched += fetched.length;
    const byUid = new Map(fetched.map(m => [m.uid, m]));
    for (const uid of batch) {
      if (ctx.stop()) return { last, stopped: true };
      if (skip.has(uid)) {
        // QUARANTINED (header): not fetched, stored or emitted; the cursor moves past it.
        summary.quarantineSkipped++;
        ctx.folderStats.quarantine_skipped = (ctx.folderStats.quarantine_skipped || 0) + 1;
        last = uid;
        continue;
      }
      const row = have.get(uid);
      const m = byUid.get(uid);
      try {
        if (isDraft(m)) {
          // DRAFT GUARD (header): not stored, not emitted — even if an older
          // build stored it (a legacy row never emits from here). The UID is
          // processed: the cursor moves past it.
          summary.draftsSkipped++;
          ctx.folderStats.drafts_skipped = (ctx.folderStats.drafts_skipped || 0) + 1;
          st.drafts_skipped_total = (Number(st.drafts_skipped_total) || 0) + 1;
        } else if (m) {
          await processMessage(ctx, mb, folder, cfg, st, m, pass, row || null);
        }
        // else: already stored (nothing to do) or expunged between SEARCH and FETCH
      } catch (err) {
        err.progressUid = last;
        if (!isOutage(err)) {
          err.stuckUid = uid;
          const mid = m && m.envelope && m.envelope.messageId;
          if (mid) err.stuckMessageId = String(mid).slice(0, 255);
        }
        throw err;
      }
      last = uid;
    }
  }
  return { last, stopped: false };
}

async function rekey(ctx, session, mb, folder, cfg, box, state) {
  const { db } = ctx;
  const prev = state[folder] || {};
  const current = await session.listMessageIds();
  const [stored] = await db.query(
    'SELECT id, uid, message_id, provider_id FROM mail_messages WHERE mailbox_id = ? AND folder = ?',
    [mb.id, folder]
  );
  const plan = planRekey(stored, current);
  const maxUid = current.reduce((mx, c) => Math.max(mx, Number(c.uid) || 0), 0);
  const nowIso = new Date(ctx.now()).toISOString();
  const next = {
    ...prev,
    uidvalidity: box.uidValidity,
    last_uid: maxUid,
    backfill_uid: maxUid + 1,
    // Emit what was delivered after we last looked; with no trustworthy prior
    // cursor, store only.
    backfill_emit_after: (Number.isFinite(Number(prev.uidvalidity)) && prev.checked_at) ? prev.checked_at : null,
    rekeyed_at: nowIso,
  };
  delete next.backfill_done_at;
  delete next.backfill_floor_uid;
  delete next.poison; // its UID named a message under the old UIDVALIDITY
  if (cfg && cfg.backfill === false) {
    // BACKLOG POLICY: this folder never stored its history, so the re-key
    // must not store it now. Backfill only above the highest re-mapped UID —
    // mail delivered since we last looked (servers number arrivals upward);
    // nothing re-mapped → nothing is known to be recent → re-baseline.
    const floor = plan.remap.reduce((mx, r) => Math.max(mx, Number(r.newUid) || 0), 0) || maxUid;
    if (floor >= maxUid) {
      delete next.backfill_uid;
      delete next.backfill_emit_after;
      next.backfill_skipped_below = maxUid + 1;
    } else {
      next.backfill_floor_uid = floor;
    }
  }
  const nextState = { ...state, [folder]: next };

  await withTransaction(db, async (conn) => {
    for (const part of chunks(plan.orphans, limits.idChunk)) {
      await conn.query('DELETE FROM mail_read_state WHERE message_fk IN (?)', [part]);
      await conn.query(
        'DELETE FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND id IN (?)',
        [mb.id, folder, part]
      );
    }
    // Phase 1: park EVERY moving row before any final is written — a final
    // can equal another moving row's old UID (a swap), which the UNIQUE key
    // would refuse.
    for (const part of chunks(plan.moving.map(r => r.id), limits.idChunk)) {
      await conn.query(
        'UPDATE mail_messages SET uid = NULL WHERE mailbox_id = ? AND folder = ? AND id IN (?)',
        [mb.id, folder, part]
      );
    }
    // Phase 2: finals. Free by construction: every remaining non-NULL UID
    // belongs to a row whose UID did not change, and each final is a
    // distinct server UID matched to exactly one row.
    for (const part of chunks(plan.moving, limits.idChunk)) {
      const cases = part.map(() => 'WHEN ? THEN ?').join(' ');
      await conn.query(
        `UPDATE mail_messages SET uid = CASE id ${cases} END
          WHERE mailbox_id = ? AND folder = ? AND id IN (?)`,
        [...part.flatMap(r => [r.id, r.newUid]), mb.id, folder, part.map(r => r.id)]
      );
    }
    await conn.query(
      'UPDATE mailboxes SET ingest_state = ?, updated_at = updated_at WHERE id = ?',
      [JSON.stringify(nextState), mb.id]
    );
  }, { retries: 1 }); // pure DB — safe to retry once on a dead borrowed connection

  state[folder] = next;
  ctx.summary.rekeyed++;
  ctx.folderStats.rekey = {
    remapped: plan.remap.length, moved: plan.moving.length,
    orphans: plan.orphans.length, unmatched: plan.unmatchedUids.length,
  };
  if (next.backfill_floor_uid != null) ctx.folderStats.rekey.backfill_floor_uid = next.backfill_floor_uid;
  console.log(`[mailboxIngest] mailbox ${mb.id} ${JSON.stringify(folder)}: re-keyed to UIDVALIDITY ${box.uidValidity}` +
    ` (remapped ${plan.remap.length}, moved ${plan.moving.length}, orphans ${plan.orphans.length},` +
    ` left for backfill ${plan.unmatchedUids.length}${next.backfill_floor_uid != null ? ` above uid ${next.backfill_floor_uid}` : ''})`);
}

async function newPass(ctx, session, mb, folder, cfg, state) {
  const { db } = ctx;
  const openedAt = new Date(ctx.now()).toISOString();
  const box = await session.openFolder(folder);
  let st = state[folder];
  const hasCursor = !!st && Number.isFinite(Number(st.uidvalidity)) && st.uidvalidity !== null;

  if (!hasCursor || Number(st.uidvalidity) !== box.uidValidity) {
    const [[cnt]] = await db.query(
      'SELECT COUNT(*) AS n FROM mail_messages WHERE mailbox_id = ? AND folder = ?', [mb.id, folder]
    );
    if (hasCursor || Number(cnt.n) > 0) {
      await rekey(ctx, session, mb, folder, cfg, box, state);
    } else {
      // First sight of this folder: new mail starts at UIDNEXT; what is
      // already here is backlog (stored, never emitted) — or, with
      // backfill:false, not stored at all (BACKLOG POLICY). Written BEFORE
      // any processing — a crash must not let the next run re-baseline later
      // and misfile mail that arrived in between as backlog.
      let uidNext = box.uidNext;
      if (!uidNext) {
        const all = await session.searchUids(1);
        uidNext = (all.length ? all[all.length - 1] : 0) + 1;
      }
      const base = { ...(st || {}), uidvalidity: box.uidValidity, last_uid: uidNext - 1 };
      state[folder] = cfg.backfill === false
        ? { ...base, backfill_skipped_below: uidNext, backfill_skipped_at: openedAt }
        : { ...base, backfill_uid: uidNext, backfill_emit_after: null };
      await writeState(db, mb.id, state);
    }
    st = state[folder];
  }

  const lastUid = Number(st.last_uid) || 0;
  if (box.uidNext != null && box.uidNext <= lastUid + 1) return { stopped: false, openedAt };
  const uids = await session.searchUids(lastUid + 1);
  if (!uids.length) { delete st.poison; return { stopped: false, openedAt }; } // nothing above the cursor — it's gone
  const onBatch = async (last) => {
    st.last_uid = Math.max(Number(st.last_uid) || 0, last);
    clearPassedPoison(st);
    await writeState(db, mb.id, state);
  };
  try {
    const r = await processUids(ctx, session, mb, folder, cfg, st, uids, 'new', onBatch);
    if (r.last != null) st.last_uid = Math.max(Number(st.last_uid) || 0, r.last);
    clearPassedPoison(st);
    return { stopped: r.stopped, openedAt };
  } catch (err) {
    if (err.progressUid != null) st.last_uid = Math.max(Number(st.last_uid) || 0, err.progressUid);
    clearPassedPoison(st);
    const q = trackPoison(ctx, st, err);
    if (q) err.quarantined = q;
    throw err;
  }
}

/** The cursor got past the remembered failing UID: it was not poison after all. */
function clearPassedPoison(st) {
  if (st.poison && Number(st.poison.uid) <= (Number(st.last_uid) || 0)) delete st.poison;
}

/**
 * POISON MESSAGES (header): count a new-pass failure against the message it
 * names; on the limits.quarantineAfter-th consecutive failure on the same UID,
 * quarantine it. A failure that names no message neither counts nor clears.
 * @returns {object|null} the quarantine record, when this failure quarantined
 */
function trackPoison(ctx, st, err) {
  const uid = Number(err && err.stuckUid);
  if (!Number.isFinite(uid) || uid <= 0) return null;
  const nowIso = new Date(ctx.now()).toISOString();
  const uidvalidity = Number(st.uidvalidity);
  const p = st.poison;
  const same = !!p && Number(p.uid) === uid && Number(p.uidvalidity) === uidvalidity;
  const next = same
    ? { ...p, attempts: (Number(p.attempts) || 0) + 1 }
    : { uid, uidvalidity, attempts: 1, first_at: nowIso };
  next.last_error = errText(err);
  next.last_at = nowIso;
  if (err.stuckMessageId) next.message_id = err.stuckMessageId;
  delete next.held;
  const due = next.attempts >= limits.quarantineAfter && elapsedSince(ctx, next.first_at) >= limits.quarantineAfterMs;
  if (!due) { st.poison = next; return null; }

  const kept = Array.isArray(st.quarantined) ? st.quarantined : [];
  const signature = errSignature(err);
  const prior = kept.slice().reverse().find(q => q && q.signature === signature && Number(q.uid) !== uid &&
    Date.parse(q.at) > ctx.now() - limits.quarantineBrakeMs);
  if (prior) {
    // THE BRAKE (header): the same failure again — the code's, not this message's.
    next.held = `same failure (${signature}) as quarantined UID ${prior.uid} at ${prior.at}: held, not quarantined`;
    st.poison = next;
    return null;
  }

  delete st.poison;
  const rec = {
    uid, uidvalidity, attempts: next.attempts, first_at: next.first_at, at: nowIso,
    error: next.last_error, signature, message_id: next.message_id || null,
  };
  st.quarantined = [...kept, rec].slice(-Math.max(1, limits.quarantineKeep));
  st.quarantined_total = (Number(st.quarantined_total) || 0) + 1;
  ctx.summary.quarantined++;
  ctx.folderStats.quarantined = uid;
  return rec;
}

async function backfillPass(ctx, session, mb, folder, cfg, state) {
  const st = state[folder];
  if (!backfillPending(st)) return { stopped: false };
  const box = await session.openFolder(folder);
  // Changed under us since phase 1 — the next new pass re-keys first.
  if (box.uidValidity !== Number(st.uidvalidity)) return { stopped: false };
  // A re-key of a backfill:false folder stores only above its floor.
  const lo = Math.max(1, (Number(st.backfill_floor_uid) || 0) + 1);
  const hi = Number(st.backfill_uid) - 1;
  const uids = hi >= lo ? (await session.searchUids(lo, hi)).sort((a, b) => b - a) : [];
  const finish = () => {
    delete st.backfill_uid;
    delete st.backfill_emit_after;
    delete st.backfill_floor_uid;
    st.backfill_done_at = new Date(ctx.now()).toISOString();
  };
  if (!uids.length) { finish(); return { stopped: false }; }
  const onBatch = async (last) => {
    st.backfill_uid = last;
    await writeState(ctx.db, mb.id, state);
  };
  try {
    const r = await processUids(ctx, session, mb, folder, cfg, st, uids, 'backfill', onBatch);
    if (r.last != null) st.backfill_uid = r.last;
    if (!r.stopped) finish();
    return { stopped: r.stopped };
  } catch (err) {
    if (err.progressUid != null) st.backfill_uid = err.progressUid;
    throw err;
  }
}

async function runMailbox(ctx, mb, phase) {
  const { db, summary } = ctx;
  const folders = folderConfig(mb.ingest_folders);
  const state = mb._state;
  const targets = phase === 'new' ? folders : folders.filter(([f]) => backfillPending(state[f]));
  if (!targets.length) return;
  if (phase === 'new') summary.mailboxes++;

  const alerts = [];
  const quarantines = [];
  // FAILURE STREAKS (header): a folder feeding the rules alerts sooner, as an error.
  const src = mb._emit && mb._emit.source;
  const emitsByFolder = new Map(targets.map(([f, c]) => [f, !!(c.emit_to_rules && src && src.active)]));
  const record = (folder, err) => {
    summary.errors++;
    const nowIso = new Date(ctx.now()).toISOString();
    const key = phase === 'new' ? 'errors' : 'backfill_errors';
    const pre = state[folder] || {};
    const legacy = (Number(pre[key]) || 0) > 0 && !pre[`${key}_since`];
    const n = markError(state, folder, phase, err, nowIso);
    const emits = phase === 'new' && !!emitsByFolder.get(folder);
    const st = state[folder];
    const floor = emits ? limits.alertAfterEmitting : limits.alertAfter;
    // A streak already past its run count when streaks gained a start time was
    // paged then, under the count-only rule (it fired at exactly the count).
    if (legacy && n - 1 >= floor && !st[`${key}_alerted_at`]) st[`${key}_alerted_at`] = st[`${key}_since`];
    if (err && err.quarantined) {
      // Its own alert; and the quarantine settles this streak — a later failure starts a new one, and pages.
      quarantines.push({ folder, emits, ...err.quarantined });
      clearStreak(st, 'errors');
      return;
    }
    const lasted = elapsedSince(ctx, st[`${key}_since`]);
    let window = emits ? limits.alertAfterEmittingMs : limits.alertAfterMs;
    if (err && err.code === 'CONNECTION_LIMIT') window = Math.max(window, limits.alertAfterConnectionLimitMs);
    const due = n >= floor && lasted >= window;
    if (due && !st[`${key}_alerted_at`]) {
      st[`${key}_alerted_at`] = nowIso;   // one alert per streak
      const held = phase === 'new' && st.poison && st.poison.held;
      const minutes = Number.isFinite(lasted) ? Math.round(lasted / 60_000) : null;
      alerts.push({ folder, phase, n, minutes, error: errText(err) + (held ? ` (UID ${st.poison.uid} ${held})` : ''), emits });
    }
  };
  const noPidBefore = summary.noProviderId;

  const settled = new Set(); // folders whose outcome is recorded AND persisted this phase
  try {
    await transport.withMailbox(mb, async (session) => {
      for (const [folder, cfg] of targets) {
        if (phase === 'new') summary.folders++;
        ctx.folderStats = {
          mailbox_id: mb.id, folder, phase, outcome: 'ok', fetched: 0, stored: 0, backfilled: 0, emitted: 0, duplicates: 0,
          emit_source: cfg.emit_to_rules ? (mb._emit && mb._emit.sourceName) || null : null,
        };
        if (cfg.emit_to_rules && mb._emit && mb._emit.kind !== 'rfc') ctx.folderStats.emit_id_kind = mb._emit.kind;
        summary.details.push(ctx.folderStats);
        if (ctx.stop()) { summary.skippedBudget++; ctx.folderStats.outcome = 'not_reached'; settled.add(folder); continue; }
        try {
          const r = phase === 'new'
            ? await newPass(ctx, session, mb, folder, cfg, state)
            : await backfillPass(ctx, session, mb, folder, cfg, state);
          if (r.stopped) { summary.skippedBudget++; ctx.folderStats.outcome = 'budget'; }
          markOk(state, folder, phase, r.stopped ? null : r.openedAt);
        } catch (err) {
          ctx.folderStats.outcome = 'error';
          ctx.folderStats.error = errText(err);
          console.warn(`[mailboxIngest] mailbox ${mb.id} ${JSON.stringify(folder)} ${phase}: ${errText(err)}`);
          record(folder, err);
        }
        await writeState(db, mb.id, state);
        settled.add(folder);
      }
    });
  } catch (err) {
    // Connect / login / decrypt failure (nothing ran), or a state write
    // failed mid-loop (the DB itself): every folder not yet settled failed.
    mb._failed = true;
    console.warn(`[mailboxIngest] mailbox ${mb.id} ${phase}: ${errText(err)}`);
    for (const [folder] of targets) {
      if (settled.has(folder)) continue;
      const d = summary.details.find(x => x.mailbox_id === mb.id && x.folder === folder && x.phase === phase);
      if (d) {
        if (d.outcome !== 'error') { d.outcome = 'error'; d.error = errText(err); record(folder, err); }
      } else {
        summary.details.push({ mailbox_id: mb.id, folder, phase, outcome: 'error', error: errText(err) });
        if (phase === 'new') summary.folders++;
        record(folder, err);
      }
    }
    try { await writeState(db, mb.id, state); } catch (wErr) {
      console.error(`[mailboxIngest] mailbox ${mb.id}: could not persist ingest_state:`, wErr.code || '', wErr.message);
    }
  }

  for (const q of quarantines) {
    await sendAlert(db, {
      kind: 'mailbox_ingest_quarantined',
      group_key: `app:mailbox_ingest_quarantined:${mb.id}`,
      dedup_key: `mailbox_ingest_quarantined:${mb.id}:${q.folder}:${q.uidvalidity}:${q.uid}`.slice(0, 255),
      severity: 'error', // deterministic, and mail was skipped
      title: `Mailbox ingest skipped a message: ${mb.address}`,
      message: `${q.folder}: UID ${q.uid} failed ${q.attempts} runs in a row and is now quarantined — skipped for good, ` +
        `so the folder moves on. Last error: ${q.error}` +
        (q.message_id ? `\nMessage-ID: ${q.message_id} (Gmail search: rfc822msgid:${q.message_id})` : '') +
        (q.emits ? `\nIts emission under '${mb._emit && mb._emit.sourceName}' never completed — its rules may not have run.` : '') +
        '\nHandle it by hand: manual/08-Admin-Tools/08-mailboxes.md, "Quarantined messages".',
      context: { mailbox_id: mb.id, ...q },
      ref_table: 'mailboxes',
      ref_id: mb.id,
    });
  }

  if (alerts.length) {
    await sendAlert(db, {
      kind: 'mailbox_ingest_failing',
      group_key: `app:mailbox_ingest_failing:${mb.id}`,
      // A folder feeding the rules: its mail reaches no rule from here →
      // error. Store-only / backfill: degraded, not down (FreeBusy fail-open
      // precedent) → warning.
      severity: alerts.some(a => a.emits) ? 'error' : 'warning',
      title: `Mailbox ingest failing: ${mb.address}`,
      message: alerts.map(a => `${a.folder} (${a.phase}): ${a.n} consecutive failed runs` +
        (a.minutes ? ` over ${a.minutes} min` : '') + ` — ${a.error}`).join('\n'),
      context: { mailbox_id: mb.id, folders: alerts },
      ref_table: 'mailboxes',
      ref_id: mb.id,
    });
  }

  const noPid = summary.noProviderId - noPidBefore;
  if (noPid > 0) {
    const day = new Date(ctx.now()).toISOString().slice(0, 10);
    await sendAlert(db, {
      kind: 'mailbox_ingest_no_provider_id',
      group_key: `app:mailbox_ingest_no_provider_id:${mb.id}`,
      dedup_key: `mailbox_ingest_no_provider_id:${mb.id}:${day}`,
      severity: 'error', // deterministic: this mail reaches no rule from here
      title: `Mailbox ingest: ${mb.address} stored mail it cannot emit`,
      message: `${noPid} new message(s) had no provider id, so they were stored but NOT emitted under ` +
        `'${mb._emit && mb._emit.sourceName}' (emit_id_kind provider never falls back to the RFC Message-ID). ` +
        'Check the folder listing: the server must advertise X-GM-EXT-1 (and not OBJECTID).',
      context: { mailbox_id: mb.id, count: noPid },
      ref_table: 'mailboxes',
      ref_id: mb.id,
    });
  }
}

/**
 * One poll pass. Never throws for a mailbox/folder problem (those are
 * recorded in ingest_state and the summary); throws only if the lock
 * connection or the mailbox list cannot be read at all.
 *
 * @param {object} db  mysql2 promise pool (needs getConnection)
 * @param {{budgetMs?:number, now?:() => number}} [opts]
 */
async function runIngest(db, opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const started = now();
  const summary = newSummary();
  const lock = await acquireLock(db);
  if (!lock) {
    return { ...summary, skipped: true, reason: 'another ingest run holds the lock', durationMs: now() - started };
  }
  const deadline = started + resolveBudgetMs(opts.budgetMs);
  try {
    const mailboxes = await listIngestMailboxes(db);
    for (const mb of mailboxes) mb._state = parseJson(mb.ingest_state) || {};
    const configs = new Map(mailboxes.map(mb => [mb.id, emissionConfig(mb)]));
    const sources = await loadSources(db, [SOURCE_NAME, ...[...configs.values()].map(c => c.sourceName)]);
    const source = sources.get(SOURCE_NAME) || null;

    if (!source) summary.emitDisabled = 'source_missing';
    else if (!source.active) summary.emitDisabled = 'source_inactive';

    // Per-mailbox emission context. Folders that want to emit but cannot
    // (source row missing / inactive / override misconfigured) are still
    // stored; the state lands in summary.emitSources and missing/misconfigured
    // ones alert once a day.
    const missing = new Map(); // sourceName → reason
    for (const mb of mailboxes) {
      const c = configs.get(mb.id);
      const row = c.misconfig ? null : (sources.get(String(c.sourceName).toLowerCase()) || null);
      mb._emit = { sourceName: c.sourceName, kind: c.kind, source: row, misconfig: c.misconfig };
      const wants = folderConfig(mb.ingest_folders).some(([, f]) => f.emit_to_rules);
      const status = c.misconfig ? 'misconfigured' : (!row ? 'missing' : (!row.active ? 'inactive' : 'ok'));
      if (!summary.emitSources[c.sourceName] || summary.emitSources[c.sourceName] === 'ok') {
        summary.emitSources[c.sourceName] = status;
      }
      if (wants && (status === 'missing' || status === 'misconfigured')) {
        missing.set(c.sourceName, c.misconfig || 'missing');
      }
    }
    const day = new Date(started).toISOString().slice(0, 10);
    for (const [name, why] of missing) {
      const isDefault = name === SOURCE_NAME && why === 'missing';
      // The S1 migration registers the default source; missing = it was not
      // run (or the row was deleted). Mail is still stored; nothing reaches
      // the log from mailboxes emitting under it.
      await sendAlert(db, {
        kind: 'mailbox_ingest_source_missing',
        group_key: isDefault ? 'app:mailbox_ingest_source_missing' : `app:mailbox_ingest_source_missing:${name}`,
        dedup_key: isDefault ? `mailbox_ingest_source_missing:${day}` : `mailbox_ingest_source_missing:${name}:${day}`,
        severity: 'warning',
        title: why === 'missing'
          ? `Mailbox ingest: email_ingest_sources row '${name}' is missing`
          : `Mailbox ingest: emission override for '${name}' is misconfigured`,
        message: why === 'missing'
          ? (isDefault
            ? 'Folders set to Emit to rules are being stored but NOT emitted into the rules pipeline. Run the S1 migration.'
            : `Mailboxes set to emit as '${name}' are being stored but NOT emitted. Restore the source row or PATCH the mailbox's emit override back to null.`)
          : `${why}. Affected mailboxes store mail but emit nothing; fix the pair with PATCH /api/mailboxes/:id.`,
      });
    }

    const ctx = {
      db, summary, now,
      folderStats: null,
      stop: () => now() >= deadline || lock.lost(),
    };

    for (const phase of ['new', 'backfill']) {
      for (const mb of mailboxes) {
        if (phase === 'backfill' && mb._failed) continue;
        if (ctx.stop()) {
          if (phase === 'new' || folderConfig(mb.ingest_folders).some(([f]) => backfillPending(mb._state[f]))) {
            summary.skippedBudget++;
          }
          continue;
        }
        try {
          await runMailbox(ctx, mb, phase);
        } catch (err) {
          // runMailbox records its own failures; this is a last resort.
          summary.errors++;
          console.error(`[mailboxIngest] mailbox ${mb.id} ${phase}: unexpected:`, errText(err));
        }
      }
    }
  } finally {
    summary.lockLost = lock.lost();
    await lock.release();
  }
  if (summary.lockLost) {
    await sendAlert(db, {
      kind: 'mailbox_ingest_lock_lost',
      group_key: 'app:mailbox_ingest_lock_lost',
      severity: 'warning',
      title: 'Mailbox ingest lost its run lock mid-run',
      message: 'The lock connection stopped answering (or the lock was no longer ours); the run stopped early. ' +
        'Idempotent by design — the next tick resumes from the stored cursors.',
    });
  }
  summary.durationMs = now() - started;
  return summary;
}

// ─────────────────────────────────────────────────────────────────────────────
// Gmail label re-snapshot (S2-L) — SU route POST /api/mailboxes/:id/labels/snapshot
// ─────────────────────────────────────────────────────────────────────────────

const LABEL_SNAPSHOT_DEFAULT = 500;
const LABEL_SNAPSHOT_MAX = 1000;

/** A 4xx-shaped error (routes/api.mailboxes.js sends err.status). */
function statusError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

/**
 * Re-fetch the Gmail labels of one POLLED folder's stored rows and overwrite
 * their `gmail_labels` snapshot — the backfill for rows stored before S2-L,
 * and a manual refresh. One bounded call: the `limit` (≤ 1000) lowest UIDs
 * above `afterUid`; the caller loops on `next_after_uid` until `done`.
 *
 *   - Under the ingest LOCK — acquireLock(), the worker's own
 *     GET_LOCK(CONCAT('mailbox_ingest:', DATABASE()), 0). Held →
 *     { skipped: true }: nothing read, nothing written — retry after the
 *     tick. A re-key moves UIDs, so labels are never fetched by UID while the
 *     worker might be running; the lock is re-checked before the write, and a
 *     lost lock writes nothing (409).
 *   - Only a folder in ingest_folders (a breadcrumb folder's rows keep NULL:
 *     the hub reads them by folder name), only with a cursor, and only when
 *     the server's UIDVALIDITY equals the cursor's — else stored UIDs may name
 *     other mail (409, "re-sync pending").
 *   - Rows are updated by PRIMARY KEY. A stored provider_id that differs from
 *     the server's X-GM-MSGID at that UID is skipped and counted
 *     (`mismatched`), never written; a UID the server no longer has is
 *     `gone`; a reply without the attribute is `unlabelled` (left as is).
 *   - Not Gmail (no X-GM-EXT-1): `labels_supported: false`, nothing written.
 *   - ingest_state is read, never written (it stays worker-only).
 *
 * @returns {Promise<object>} { skipped } | { mailbox_id, folder, uidvalidity,
 *   labels_supported, scanned, updated, gone, mismatched, unlabelled,
 *   after_uid, next_after_uid, done }
 */
async function snapshotLabels(db, mailboxId, { folder = null, afterUid = 0, limit = LABEL_SNAPSHOT_DEFAULT } = {}) {
  const after = afterUid;
  const lim = limit;
  if (!Number.isInteger(after) || after < 0) throw statusError(400, 'BAD_AFTER_UID', 'after_uid must be a non-negative integer');
  if (!Number.isInteger(lim) || lim < 1 || lim > LABEL_SNAPSHOT_MAX) {
    throw statusError(400, 'BAD_LIMIT', `limit must be an integer 1..${LABEL_SNAPSHOT_MAX}`);
  }
  const lock = await acquireLock(db);
  if (!lock) return { skipped: true, reason: 'another ingest run holds the lock — retry after it finishes' };
  try {
    const mb = await loadConnectionRow(db, mailboxId);
    if (!mb) throw statusError(404, 'NOT_FOUND', 'Mailbox not found');
    const polled = folderConfig(mb.ingest_folders).map(([f]) => f);
    let name;
    if (folder == null || folder === '') {
      if (polled.length !== 1) throw statusError(400, 'FOLDER_REQUIRED', `folder is required — this mailbox polls ${polled.length} folders`);
      name = polled[0];
    } else {
      name = polled.find(f => f.toLowerCase() === String(folder).toLowerCase());
      if (!name) throw statusError(400, 'NOT_POLLED', `${JSON.stringify(String(folder))} is not a folder this mailbox polls`);
    }
    const states = parseJson(mb.ingest_state) || {};
    const stKey = Object.keys(states).find(k => k.toLowerCase() === name.toLowerCase());
    const st = stKey ? states[stKey] : null;
    if (!st || st.uidvalidity == null || !Number.isFinite(Number(st.uidvalidity))) {
      throw statusError(409, 'NO_CURSOR', `${JSON.stringify(name)} has not been polled yet — nothing stored to label`);
    }
    const out = {
      mailbox_id: Number(mb.id), folder: name, uidvalidity: Number(st.uidvalidity), labels_supported: null,
      scanned: 0, updated: 0, gone: 0, mismatched: 0, unlabelled: 0,
      after_uid: after, next_after_uid: null, done: true,
    };
    const [rows] = await db.query(
      'SELECT id, uid, provider_id FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND uid > ? ORDER BY uid ASC LIMIT ?',
      [mb.id, name, after, lim]
    );
    if (!rows.length) return out;
    out.scanned = rows.length;
    out.done = rows.length < lim;
    out.next_after_uid = out.done ? null : Number(rows[rows.length - 1].uid);

    const updates = await transport.withMailbox(mb, async (session) => {
      out.labels_supported = session.labelsKind === 'gmail';
      if (!out.labels_supported) { out.done = true; out.next_after_uid = null; return []; }
      const box = await session.openFolder(name);
      if (box.uidValidity !== out.uidvalidity) {
        throw statusError(409, 'UIDVALIDITY_MISMATCH', `${JSON.stringify(name)} UIDVALIDITY changed since the last ingest — re-sync pending; retry after the next tick`);
      }
      const got = new Map((await session.fetchLabels(rows.map(r => Number(r.uid)))).map(g => [Number(g.uid), g]));
      const list = [];
      for (const r of rows) {
        const g = got.get(Number(r.uid));
        if (!g) { out.gone++; continue; }
        const mine = r.provider_id == null ? '' : String(r.provider_id).toLowerCase();
        const theirs = g.providerId == null ? '' : String(g.providerId).toLowerCase();
        if (mine && theirs && mine !== theirs) { out.mismatched++; continue; }
        if (!Array.isArray(g.labels)) { out.unlabelled++; continue; }
        list.push({ id: Number(r.id), labels: JSON.stringify(g.labels.map(String)) });
      }
      return list;
    });

    if (updates.length && lock.lost()) {
      throw statusError(409, 'LOCK_LOST', 'lost the ingest lock before writing — nothing written; retry');
    }
    for (const part of chunks(updates, limits.idChunk)) {
      const cases = part.map(() => 'WHEN ? THEN CAST(? AS JSON)').join(' ');
      await db.query(
        `UPDATE mail_messages SET gmail_labels = CASE id ${cases} END
          WHERE mailbox_id = ? AND folder = ? AND id IN (?)`,
        [...part.flatMap(u => [u.id, u.labels]), mb.id, name, part.map(u => u.id)]
      );
      out.updated += part.length;
    }
    return out;
  } finally {
    await lock.release();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Emission preview (S1-G) — the pre-emission text-parity check
// ─────────────────────────────────────────────────────────────────────────────

/**
 * What the worker WOULD emit for one stored message, computed from the stored
 * row with the same helpers emission uses (emitText, emissionConfig) — no
 * IMAP, no pipeline, no writes. Lets the Gmail parity gate compare our
 * HTML→text against the Apps Script copy BEFORE the mailbox emits: once both
 * feeders run, whichever arrives first is the one Layer 3 sees.
 *
 * @returns {Promise<null | object>} null when the mailbox or message is not found
 */
async function previewEmission(db, mailboxId, messageRowId) {
  const [[mb]] = await db.query(
    'SELECT id, address, ingest_folders, emit_source_name, emit_id_kind FROM mailboxes WHERE id = ? LIMIT 1',
    [mailboxId]
  );
  if (!mb) return null;
  const [[row]] = await db.query(
    `SELECT id, folder, uid, message_id, provider_id, subject, from_addr, to_addrs, date,
            body_text, body_html, log_id
       FROM mail_messages WHERE id = ? AND mailbox_id = ? LIMIT 1`,
    [messageRowId, mailboxId]
  );
  if (!row) return null;
  const c = emissionConfig(mb);
  const cfg = folderConfig(mb.ingest_folders)
    .find(([f]) => String(f).toLowerCase() === String(row.folder).toLowerCase());
  // The bare key: a repeat of an RFC id under a different subject is emitted
  // as <id>#s:<tag> (CONTENT-AWARE RFC KEY), which needs the log — not shown here.
  const key = c.kind === 'provider' ? (row.provider_id || null) : (row.message_id || null);
  const t = emitText(row.body_text, row.body_html);
  return {
    id: row.id,
    mailbox_id: mb.id,
    folder: row.folder,
    uid: row.uid,
    message_id: row.message_id,
    provider_id: row.provider_id,
    log_id: row.log_id,
    emit: {
      source: c.sourceName,
      id_kind: c.kind,
      key,
      misconfig: c.misconfig,
      folder_emits: !!(cfg && cfg[1].emit_to_rules),
    },
    subject: row.subject,
    from_addr: row.from_addr,
    to_addrs: row.to_addrs,
    date: row.date,
    text: t.text,
    text_derived_from_html: t.derived,
    html: row.body_html,
  };
}

module.exports = {
  runIngest,
  resolveBudgetMs,   // routes/mailboxIngest.js shares it out among tenants (T7)
  loadConnectionRow,
  previewEmission,
  snapshotLabels,
  // exported for tests
  listIngestMailboxes,
  planRekey,
  buildRow,
  buildEnvelope,
  emitText,
  emitKeyOf,
  rfcEmitKey,
  subjectNorm,
  subjectTag,
  splitContentKey,
  emissionConfig,
  isDraft,
  htmlToText,
  parseHeaderBlock,
  folderConfig,
  effectiveDate,
  acquireLock,
  limits,
  SOURCE_NAME,
  ID_KINDS,
  LOCK_EXPR,
  LABEL_SNAPSHOT_MAX,
};
