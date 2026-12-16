// services/mailbox/imapTransport.js
//
/**
 * IMAP transport — mailbox-system arc, slice S1
 * services/mailbox/imapTransport.js
 *
 * THE ONE MODULE THAT OWNS IMAP (ref/MAILBOX_SYSTEM_DESIGN.md §2). Nothing else
 * in the tree requires `imapflow`. It is provider-blind (D2): host, port and
 * login come from the `mailboxes` row, never from constants, and nothing here
 * knows whether the far end is SiteGround, Gmail or Migadu.
 *
 * Two consumers, two shapes:
 *   withMailbox(row, fn)   the ingest worker. Connects, hands `fn` a narrow
 *                          SESSION facade (openFolder / searchUids /
 *                          listMessageIds / fetchMessages), and logs out in
 *                          `finally` whatever happens.
 *   fetchPart(row, …)      the on-demand attachment route. Request-scoped
 *                          connection that closes when the returned stream
 *                          ends, errors or is destroyed.
 *   listFolders(row)       the SU folder listing (S1-G): every folder with its
 *                          special-use flag and STATUS counts, plus whether
 *                          the server will hand us provider ids. Read-only.
 *   appendSent(row, raw)   the comms hub's Sent copy (S3): APPEND one message
 *                          the hub just sent to the mailbox's Sent folder —
 *                          the module's ONLY writer (see READ-ONLY below).
 *
 * The SESSION also carries fetchLabels(uids) — Gmail labels only, for the SU
 * label re-snapshot (S2-L, mailboxIngestService.snapshotLabels).
 *
 * ── NO PROCESS-GLOBAL STATE (design §2, tenancy audit A3/P0-5) ───────────────
 * No module-scope caches, no pooled or reused connections. A connection lives
 * inside one ingest run or one HTTP request and is always closed.
 *
 * ── THE SECRET NEVER LEAVES THIS MODULE ──────────────────────────────────────
 * `imap_secret` arrives as ENCv1 ciphertext (lib/credentialCrypto, the S0 write
 * path) and is decrypted here, into a local that is passed to ImapFlow's
 * `auth` and nowhere else. It is never logged, never returned and never put in
 * an error message:
 *   - imapflow's own logger is OFF (`logger:false`, no raw/emitted logs).
 *   - every error that crosses this module's boundary is REBUILT by
 *     sanitizeError(): a fresh Error carrying a whitelisted code + message,
 *     with the secret (and its SASL-PLAIN / base64 encodings) scrubbed as a
 *     second line of defense. The original error object — whose `response`
 *     carries raw protocol state — never escapes, so a caller that logs `err`
 *     whole still cannot print a credential.
 *   - an 'error' listener is attached BEFORE connect(). ImapFlow is an
 *     EventEmitter; an unlistened 'error' after connect becomes an
 *     uncaughtException, which server.js turns into process.exit(1).
 *
 * ── A FULL CONNECTION CAP IS NOT A BAD PASSWORD ──────────────────────────────
 * Servers cap simultaneous IMAP connections per account (Gmail ~15, shared by
 * every client on the account). When the cap is full the server refuses LOGIN
 * with a tagged NO, so imapflow flags it authenticationFailed — but the
 * credential is fine and the slots are held by other clients, not by us.
 * sanitizeError() recognises the refusal by its text (CONNECTION_LIMIT_RE —
 * a classification table like TRANSIENT_CODES, not a host branch) and gives
 * it its own code, CONNECTION_LIMIT: transient, never authFailed. The ingest
 * worker gives that code a longer alert window (mailboxIngestService
 * limits.alertAfterConnectionLimitMs).
 *
 * ── READ-ONLY, ALWAYS ────────────────────────────────────────────────────────
 * Folders are opened with EXAMINE (`readOnly:true`), so the server can never
 * set \Seen or clear \Recent on our account — staff still read this mail in
 * Outlook / Apple Mail (design §4.3: v1 never writes flags back). Nothing in
 * this module issues STORE, COPY, MOVE or EXPUNGE, and APPEND exactly once:
 * appendSent() (S3), its own function with its own connection, never reached
 * from the ingest session — it adds one new message (flagged \Seen) to a
 * Sent folder and touches no existing one.
 *
 * ── NEVER APPEND TO GMAIL (S3) ───────────────────────────────────────────────
 * Gmail files mail sent through the account into Sent by itself, and an
 * APPENDed copy is a SECOND message with its own X-GM-MSGID: a second row in
 * All Mail and — for a mailbox emitting under a provider-keyed source — a
 * second email_log emission of the same send. So appendSent
 * refuses any server advertising X-GM-EXT-1 ('gmail_server') before it lists
 * a folder. The send service already skips Gmail-API sends without
 * connecting; this is the second, independent layer.
 *
 * ── TLS, ALWAYS ──────────────────────────────────────────────────────────────
 * Port 143 → STARTTLS, mandatory (`doSTARTTLS:true` refuses a server that does
 * not offer it). Every other port → implicit TLS. There is no cleartext mode
 * and no way to turn off certificate verification from a row.
 *
 * ── PROVIDER-NATIVE IDS (S1-G) ───────────────────────────────────────────────
 * Gmail's X-GM-MSGID is a 64-bit unsigned decimal whose lowercase hex is the
 * id the Gmail web UI, the Gmail API and Apps Script GmailMessage.getId() use
 * (developers.google.com/workspace/gmail/imap/imap-extensions) — the id the
 * `gmail-firm` source keyed email_log on from 2025 until dedup-A (2026-11-20).
 * imapflow 2.3.0 adds
 * X-GM-MSGID to EVERY fetch when the server advertises X-GM-EXT-1 and surfaces
 * it as `emailId` — UNLESS the server also advertises OBJECTID, in which case
 * it asks for RFC 8474 EMAILID instead and `emailId` is an opaque objectid,
 * not a Gmail id (tests/mailboxS1G.transport.test.js pins both). So a message
 * carries `providerId` (hex) only on X-GM-EXT-1 without OBJECTID and only when
 * the value is a decimal 64-bit integer; everywhere else it is null, and the
 * worker never emits a provider-keyed message without one. The transport
 * still never asks which provider it is talking to — it reads capabilities.
 *
 * ── GMAIL LABELS (S2-L) ─────────────────────────────────────────────────────
 * On a server advertising X-GM-EXT-1, fetchMessages() also asks for
 * X-GM-LABELS (imapflow 2.3.0: `labels: true` → the X-GM-LABELS atom in the
 * SAME FETCH — no extra round trip — parsed into a Set of strings, system
 * labels with their backslash: "\Inbox", "\Sent", "\Important" …, user
 * labels as named; tests/mailboxS2L.labels.test.js pins both). Each message
 * then carries `labels` (an array — [] = Gmail says "no labels", i.e.
 * archived); everywhere else, and on a Gmail reply that somehow lacks the
 * attribute, `labels` is null = unknown. The gate is X-GM-EXT-1 alone — the
 * capability that governs X-GM-LABELS — not providerIdKind's OBJECTID
 * exclusion, which is about what `emailId` means, not about labels. Labels
 * are a SNAPSHOT at fetch time: archiving in Gmail later is not seen
 * (design OQ5). Gmail is reported to leave the SELECTED folder's own label
 * out of the list (fetched while INBOX is open, a message may lack
 * "\Inbox"); the sanctioned Gmail folder is All Mail, which is no label,
 * and the hub ORs the folder in (mail_messages.in_inbox) regardless.
 *
 * ── ATTACHMENTS ARE NOT DOWNLOADED (D1) ──────────────────────────────────────
 * fetchMessages() reads ENVELOPE, BODYSTRUCTURE, flags, size, internal date,
 * the header block and the TEXT parts only (first text/plain + first
 * text/html, each capped). Every other leaf part is described in
 * `attachments` ([{part, filename, size, mime, cid?}]) and streamed later, on
 * demand, by fetchPart(). `size` there is the server's ENCODED size (base64 ≈
 * 4/3 of the file) — the only size known without downloading.
 *
 * ── DRAFTS COME BACK AS METADATA ONLY ────────────────────────────────────────
 * A draft is returned with `draft: true` and NO bodies — its text parts are
 * never downloaded, because the worker never stores a draft
 * (ref/MAILBOX_SYSTEM_DESIGN.md §4.1, the two-tier exception). A draft is a
 * message flagged \Draft OR — on an X-GM-EXT-1 server — one carrying the
 * Gmail \Draft LABEL (hasDraftLabel). The label is the signal that matters:
 * Gmail does NOT set the \Draft flag on a draft seen through All Mail (live,
 * 2026-10-11: mailbox 2 stored a test draft with FLAGS (\Seen) and
 * X-GM-LABELS (\Draft) — the flag-only guard let it through). The label
 * rides the same FETCH as the flags (GMAIL LABELS), so this costs no round
 * trip. Gmail re-saves a draft as a NEW message (new UID, old one expunged)
 * every autosave; in All Mail that is a stream of throwaway UIDs.
 *
 * ── FETCH ROWS ARE MERGED PER UID ────────────────────────────────────────────
 * imapflow's fetchAll / fetch hand back EVERY untagged FETCH that arrived
 * while the command ran, not only the answer: an unsolicited flag update
 * (another session reading or answering that message at that moment —
 * `* n FETCH (UID u FLAGS (\Seen \Answered))`) is a row of its own for the
 * SAME UID, and a server may split one message's answer over several rows
 * (imapflow 2.3.0's own fetchOne note, its issue #426;
 * tests/mailboxFetchMerge.test.js pins it through the real fetch command).
 * Keyed last-wins, a flag update arriving after the data replaced it: an
 * envelope-less row was stored, the provider-id guard kept it from emitting
 * and the cursor moved past it for good (mailbox 2, 2026-10-16 and -20, one
 * of them a Chapter 13 trustee's email; ref/MAILBOX_GMAIL_PARITY.md §4).
 * So every row of a UID is folded into one (mergeFetchRows): an attribute a
 * row carries wins over an earlier row's, an attribute it lacks never erases
 * one. In fetchMessages() a UID whose merged row has no ENVELOPE got flag
 * updates only — it is NOT fetched: the transport asks once more for just
 * those UIDs, and if one still has no data (or is gone by then) it throws
 * INCOMPLETE_FETCH (transient) rather than return it. The worker stores
 * nothing from that batch and its cursor stays below it, so the next run
 * fetches it again (and that run's SEARCH no longer lists an expunged one).
 * A UID with no row at all is still simply absent (expunged between SEARCH
 * and FETCH).
 */

'use strict';

const { ImapFlow } = require('imapflow');
const { decrypt } = require('../../lib/credentialCrypto');

/** Knobs, read at call time (tests shrink them). */
const limits = {
  // Messages per fetchMessages() call is the CALLER's batch; this caps one
  // body part. Matches the Apps Script adapter's maxBodyBytes (ref/gas.js).
  maxBodyBytes: 1024 * 1024,
  connectionTimeoutMs: 20_000,
  greetingTimeoutMs: 15_000,
  socketTimeoutMs: 120_000,
  // Heap guards against a broken/hostile server announcing a huge literal.
  // Attachment streaming uses partial fetches (imapflow chunkSize 64 KiB) so
  // these never cap a download.
  maxLiteralSize: 64 * 1024 * 1024,
  maxResponseSize: 96 * 1024 * 1024,
  maxHeaderBlockBytes: 256 * 1024,
};

// Socket-level codes worth a quiet retry next tick (the worker decides; this
// only classifies).
const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH',
  'EAI_AGAIN', 'CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT', 'ETIMEOUT',
  'NoConnection', 'EConnectionClosed', 'ETHROTTLE',
  'CONNECTION_LIMIT', // ours: the account's connection cap was full (header)
]);

// The server's own words when the account's simultaneous-connection cap is
// full (header, A FULL CONNECTION CAP). Gmail: "[ALERT] Too many simultaneous
// connections. (Failure)". Dovecot: "Maximum number of connections from
// user+IP exceeded (mail_max_userip_connections=N)".
const CONNECTION_LIMIT_RE = /too many simultaneous connections|maximum number of connections from user\+ip exceeded/i;

function isConnectionLimit(e) {
  if (!e) return false;
  const texts = [e.message, e.responseText, typeof e.response === 'string' ? e.response : null];
  return texts.some((t) => typeof t === 'string' && CONNECTION_LIMIT_RE.test(t));
}

const FLAG_MAP = { '\\seen': 'seen', '\\answered': 'answered', '\\flagged': 'flagged', '\\draft': 'draft' };

const MAX_U64 = (1n << 64n) - 1n;

// ─────────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────────

function typedError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.imap = true;
  Object.assign(err, extra);
  return err;
}

/** Every literal form a credential can take on the wire or in a message. */
function secretForms(secret, user) {
  if (!secret) return [];
  const forms = new Set([secret]);
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  forms.add(b64(secret));
  forms.add(b64(`\u0000${user || ''}\u0000${secret}`));          // SASL PLAIN, no authzid
  forms.add(b64(`${user || ''}\u0000${user || ''}\u0000${secret}`)); // SASL PLAIN, authzid = user
  forms.add(JSON.stringify(secret).slice(1, -1));                    // quoted-string escaping
  return [...forms].filter(f => f && f.length);
}

function scrub(text, secret, user) {
  let out = String(text == null ? '' : text);
  // Longest first, so a base64 form is removed whole before the raw secret
  // could split it.
  for (const f of secretForms(secret, user).sort((a, b) => b.length - a.length)) {
    out = out.split(f).join('[REDACTED]');
  }
  return out;
}

/**
 * Rebuild an imapflow / socket / TLS error as a fresh Error carrying only
 * whitelisted, scrubbed text. Already-sanitized errors pass through.
 */
function sanitizeError(err, { secret, user } = {}) {
  if (err && err.imap === true && err.sanitized === true) return err;
  const e = err || {};
  const connLimit = isConnectionLimit(e);
  const code = (connLimit ? 'CONNECTION_LIMIT' : null)
    || e.code
    || (e.authenticationFailed ? 'AUTHENTICATIONFAILED' : null)
    || (e.serverResponseCode ? String(e.serverResponseCode) : null)
    || 'IMAP_ERROR';
  let msg = String(e.message || 'IMAP error');
  if (e.serverResponseCode && !msg.includes(e.serverResponseCode)) msg += ` [${e.serverResponseCode}]`;
  if (e.responseText && !msg.includes(e.responseText)) msg += ` ${e.responseText}`;
  msg = scrub(msg, secret, user).replace(/\s+/g, ' ').trim().slice(0, 280);
  return typedError(String(code).slice(0, 64), `IMAP ${code}: ${msg}`, {
    sanitized: true,
    authFailed: !!e.authenticationFailed && !connLimit,
    transient: TRANSIENT_CODES.has(code),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Connection
// ─────────────────────────────────────────────────────────────────────────────

function decryptSecret(row) {
  const enc = row && row.imap_secret;
  if (enc == null || enc === '') {
    throw typedError('NO_SECRET', 'mailbox has no IMAP secret set', { sanitized: true });
  }
  try {
    return decrypt(String(enc));
  } catch (_) {
    // decrypt() messages carry no plaintext, but nothing of it is needed here.
    throw typedError('DECRYPT_FAILED', 'IMAP secret could not be decrypted (wrong key or corrupt value)', { sanitized: true });
  }
}

function clientOptions(row, secret) {
  const port = Number(row.imap_port) || 993;
  const starttls = port === 143;
  return {
    host: String(row.imap_host),
    port,
    secure: !starttls,
    doSTARTTLS: starttls ? true : undefined,
    auth: { user: String(row.imap_user), pass: secret },
    tls: { minVersion: 'TLSv1.2' },
    logger: false,
    logRaw: false,
    emitLogs: false,
    disableAutoIdle: true,
    connectionTimeout: limits.connectionTimeoutMs,
    greetingTimeout: limits.greetingTimeoutMs,
    socketTimeout: limits.socketTimeoutMs,
    maxLiteralSize: limits.maxLiteralSize,
    maxResponseSize: limits.maxResponseSize,
  };
}

/** Exported so tests can swap the constructor (ImapFlow needs a live server). */
const factory = { create: (opts) => new ImapFlow(opts) };

function makeClient(row, secret) {
  const client = factory.create(clientOptions(row, secret));
  // MUST be attached before connect() — see header. Code only: the message
  // of a post-connect socket error carries no credential, but nothing here
  // needs more than the code.
  client.on('error', (err) => {
    console.warn(`[imapTransport] mailbox ${row.id} connection error: ${(err && err.code) || 'unknown'}`);
  });
  return client;
}

async function closeClient(client) {
  try {
    await client.logout();
  } catch (_) {
    try { client.close(); } catch (_) { /* already gone */ }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Message shaping
// ─────────────────────────────────────────────────────────────────────────────

/** "<a@b>" → "a@b"; blank → null. Same rule as emailIngestService._resolveMessageId. */
function normalizeMessageId(v) {
  if (v == null) return null;
  const s = String(v).trim().replace(/^<+/, '').replace(/>+$/, '').trim();
  return s || null;
}

/**
 * imapflow FETCH rows → Map(uid → ONE row) — see FETCH ROWS ARE MERGED PER
 * UID. Rows are folded in arrival order: an attribute a later row carries
 * wins, one it lacks (undefined / null) never erases an earlier row's.
 * `wanted` (a Set of UIDs) drops every other UID — unsolicited rows for other
 * messages; a row without a positive integer UID names no message we asked
 * for and is dropped.
 */
function mergeFetchRows(rows, wanted = null) {
  const byUid = new Map();
  for (const m of rows || []) {
    const uid = Number(m && m.uid);
    if (!Number.isInteger(uid) || uid <= 0 || (wanted && !wanted.has(uid))) continue;
    const into = byUid.get(uid);
    if (!into) { byUid.set(uid, { ...m, uid }); continue; }
    for (const [k, v] of Object.entries(m)) if (v !== undefined && v !== null) into[k] = v;
  }
  return byUid;
}

/** True when this connection can be asked for X-GM-LABELS (see GMAIL LABELS). */
function gmailLabelsSupported(client) {
  const caps = client && client.capabilities;
  return !!caps && typeof caps.has === 'function' && caps.has('X-GM-EXT-1');
}

/**
 * imapflow's `labels` (a Set) → a plain array of non-empty strings, server
 * order kept (it is a snapshot); absent / not a collection → null (unknown).
 */
function labelList(v) {
  if (v == null || typeof v === 'string' || typeof v[Symbol.iterator] !== 'function') return null;
  const out = [];
  for (const l of v) {
    const s = l == null ? '' : String(l);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/**
 * True when a label list (labelList's output) holds Gmail's \Draft system
 * label — the draft signal on Gmail, which does not flag drafts in All Mail
 * (DRAFTS COME BACK AS METADATA ONLY). Case-insensitive like the IMAP flag it
 * stands in for; a user label merely named "Draft" (no backslash) is not one.
 * null / not an array → false. The ONE definition: the worker's DRAFT GUARD
 * reads it too.
 */
function hasDraftLabel(labels) {
  return Array.isArray(labels) && labels.some(l => typeof l === 'string' && l.toLowerCase() === '\\draft');
}

/**
 * Which provider id this connection yields: 'gmail' (X-GM-MSGID) or null.
 * Read from the live capability set after login — see PROVIDER-NATIVE IDS.
 */
function providerIdKind(client) {
  const caps = client && client.capabilities;
  if (!caps || typeof caps.has !== 'function') return null;
  return caps.has('X-GM-EXT-1') && !caps.has('OBJECTID') ? 'gmail' : null;
}

/** X-GM-MSGID (decimal string) → lowercase hex; anything else → null. */
function gmailHexId(v) {
  const s = v == null ? '' : String(v).trim();
  if (!/^\d{1,20}$/.test(s)) return null;
  const n = BigInt(s);
  if (n <= 0n || n > MAX_U64) return null;
  return n.toString(16);
}

function mapFlags(set) {
  const out = [];
  for (const f of set || []) {
    const m = FLAG_MAP[String(f).toLowerCase()];
    if (m && !out.includes(m)) out.push(m);
  }
  return out;
}

function addrList(list) {
  if (!Array.isArray(list)) return [];
  return list.map(a => ({ name: a && a.name ? String(a.name) : '', address: a && a.address ? String(a.address) : '' }));
}

function toDate(v) {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Walk a BODYSTRUCTURE. Picks the first non-attachment text/plain and
 * text/html leaves as the body; every other leaf (and every message/rfc822,
 * which is NOT descended into — a forwarded mail's text is not this mail's
 * body) is an attachment. A single-part message has no `part` on its root;
 * IMAP calls that part "1".
 *
 * @returns {{ textPart: string|null, htmlPart: string|null,
 *             attachments: Array<{part, filename, size, mime, cid?}> }}
 */
function analyzeStructure(root) {
  const out = { textPart: null, htmlPart: null, attachments: [] };
  if (!root || typeof root !== 'object') return out;

  const visit = (node, isRoot) => {
    const type = String(node.type || 'application/octet-stream').toLowerCase();
    const part = node.part ? String(node.part) : (isRoot ? '1' : null);
    if (type.startsWith('multipart/')) {
      for (const child of node.childNodes || []) visit(child, false);
      return;
    }
    if (!part) return; // a leaf without an addressable id cannot be fetched later
    const disp = String(node.disposition || '').toLowerCase();
    const dp = node.dispositionParameters || {};
    const p = node.parameters || {};
    const filename = dp.filename || p.name || null;
    const isAttachment = disp === 'attachment' || !!filename;

    if (type !== 'message/rfc822' && !isAttachment) {
      if (type === 'text/plain' && !out.textPart) { out.textPart = part; return; }
      if (type === 'text/html' && !out.htmlPart) { out.htmlPart = part; return; }
    }
    const entry = {
      part,
      filename: filename ? String(filename).slice(0, 255) : null,
      size: Number.isFinite(Number(node.size)) ? Number(node.size) : null,
      mime: type,
    };
    if (node.id) entry.cid = String(node.id).replace(/^<|>$/g, '');
    out.attachments.push(entry);
  };
  visit(root, true);
  return out;
}

async function readStream(stream, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    chunks.push(buf);
  }
  const all = Buffer.concat(chunks);
  return { text: all.toString('utf8'), truncated: maxBytes != null && total >= maxBytes };
}

// ─────────────────────────────────────────────────────────────────────────────
// Session facade (the worker's whole view of IMAP)
// ─────────────────────────────────────────────────────────────────────────────

function makeSession(client, row, secret) {
  const user = row.imap_user;
  const idKind = providerIdKind(client);
  const providerIdOf = (m) => (idKind === 'gmail' ? gmailHexId(m && m.emailId) : null);
  const labelsOn = gmailLabelsSupported(client);
  const labelsOf = (m) => (labelsOn ? labelList(m && m.labels) : null);
  const guard = (fn) => async (...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      throw sanitizeError(err, { secret, user });
    }
  };
  let opened = null;

  return {
    /**
     * EXAMINE a folder. uidValidity comes back as a Number (imapflow gives a
     * BigInt; the value is a 32-bit nz-number, and BigInt cannot go through
     * JSON.stringify into ingest_state).
     * @returns {{ uidValidity:number, uidNext:number|null, exists:number }}
     */
    openFolder: guard(async (folder) => {
      const box = await client.mailboxOpen(folder, { readOnly: true });
      opened = folder;
      return {
        uidValidity: Number(box.uidValidity),
        uidNext: Number.isFinite(Number(box.uidNext)) && Number(box.uidNext) > 0 ? Number(box.uidNext) : null,
        exists: Number(box.exists) || 0,
      };
    }),

    /**
     * UIDs in [from, to] (inclusive; `to` null = no upper bound), ascending.
     * Results are filtered to the requested bounds on purpose: `UID n:*` with
     * n above the highest UID returns the highest message (RFC 3501 §6.4.8 —
     * `*` is "the largest UID", and n:* is the range between them), the
     * classic off-by-the-top cursor bug.
     */
    searchUids: guard(async (from, to = null) => {
      const lo = Math.max(1, Number(from) || 1);
      const hi = to == null ? null : Number(to);
      if (hi != null && hi < lo) return [];
      const res = await client.search({ uid: `${lo}:${hi == null ? '*' : hi}` }, { uid: true });
      const list = Array.isArray(res) ? res : [];
      return [...new Set(list.map(Number))]
        .filter(u => Number.isInteger(u) && u >= lo && (hi == null || u <= hi))
        .sort((a, b) => a - b);
    }),

    /**
     * Every message in the open folder as {uid, messageId, providerId} — the
     * UIDVALIDITY re-key scan. ENVELOPE (not a header fetch) so the
     * Message-ID is parsed by exactly the same code path that stored it;
     * providerId rides along on Gmail (imapflow fetches it unasked).
     */
    listMessageIds: guard(async () => {
      // FETCH ROWS ARE MERGED PER UID (header): a flag update arriving
      // mid-scan is a second row for its UID, not a second message. Folded as
      // the rows stream, into the small shape only — All Mail is ~137k
      // messages, so whole envelopes are never held.
      const byUid = new Map();
      // No other command may run inside this loop (imapflow fetch contract).
      for await (const m of client.fetch('1:*', { uid: true, envelope: true }, { uid: true })) {
        const uid = Number(m && m.uid);
        if (!Number.isInteger(uid) || uid <= 0) continue;
        const cur = byUid.get(uid) || { uid, messageId: null, providerId: null };
        const messageId = normalizeMessageId(m.envelope && m.envelope.messageId);
        const providerId = providerIdOf(m);
        if (messageId) cur.messageId = messageId;
        if (providerId) cur.providerId = providerId;
        byUid.set(uid, cur);
      }
      return [...byUid.values()].sort((a, b) => a.uid - b.uid);
    }),

    /**
     * Full metadata + capped text bodies for the given UIDs, ascending. A UID
     * the server no longer has is simply absent from the result. A UID the
     * server answered with flag updates only — on the FETCH and again on the
     * one re-ask, or gone by the re-ask — throws INCOMPLETE_FETCH; it is never
     * returned half-empty (FETCH ROWS ARE MERGED PER UID). A draft —
     * \Draft flag, or the Gmail \Draft label — comes back with `draft: true`
     * and no bodies (header doc).
     * `labels`: Gmail labels on X-GM-EXT-1 servers, else null (GMAIL LABELS).
     */
    fetchMessages: guard(async (uids) => {
      const want = [...new Set((uids || []).map(Number).filter(u => Number.isInteger(u) && u > 0))];
      if (!want.length) return [];
      const wanted = new Set(want);
      const query = {
        uid: true, envelope: true, bodyStructure: true, flags: true,
        internalDate: true, size: true, headers: true,
      };
      if (labelsOn) query.labels = true; // the same FETCH: X-GM-LABELS is one more item
      const rows = await client.fetchAll(want.join(','), query, { uid: true });

      // FETCH ROWS ARE MERGED PER UID (header): unsolicited rows ride along —
      // for other messages (dropped) and for these (folded in, never in place
      // of the data).
      const byUid = mergeFetchRows(rows, wanted);
      const partial = [...byUid.keys()].filter(uid => !byUid.get(uid).envelope);
      if (partial.length) {
        // Flag updates only, no data: ask once more for just those UIDs.
        const again = mergeFetchRows(
          await client.fetchAll(partial.join(','), query, { uid: true }), new Set(partial)
        );
        const still = [];
        for (const uid of partial) {
          const m = again.get(uid);
          if (m) byUid.set(uid, mergeFetchRows([byUid.get(uid), m]).get(uid));
          if (!m || !byUid.get(uid).envelope) still.push(uid);
        }
        if (still.length) {
          throw typedError('INCOMPLETE_FETCH',
            `IMAP INCOMPLETE_FETCH: no message data for UID ${still.join(', ')} (flag updates only) — ` +
            'not returned, so nothing is stored; the next run fetches it again',
            { sanitized: true, transient: true, uids: still });
        }
      }

      const out = [];
      for (const uid of [...byUid.keys()].sort((a, b) => a - b)) {
        const m = byUid.get(uid);
        const env = m.envelope || {};
        const st = analyzeStructure(m.bodyStructure);
        const msg = {
          uid,
          providerId: providerIdOf(m),
          labels: labelsOf(m),
          size: Number.isFinite(Number(m.size)) ? Number(m.size) : null,
          flags: mapFlags(m.flags),
          internalDate: toDate(m.internalDate),
          envelope: {
            date: toDate(env.date),
            subject: env.subject != null ? String(env.subject) : '',
            messageId: normalizeMessageId(env.messageId),
            inReplyTo: normalizeMessageId(env.inReplyTo),
            from: addrList(env.from),
            to: addrList(env.to),
            cc: addrList(env.cc),
            bcc: addrList(env.bcc),
            replyTo: addrList(env.replyTo),
          },
          headerBlock: m.headers ? m.headers.toString('utf8').slice(0, limits.maxHeaderBlockBytes) : '',
          text: null,
          html: null,
          textTruncated: false,
          htmlTruncated: false,
          attachments: st.attachments,
          draft: false,
        };
        if (msg.flags.includes('draft') || hasDraftLabel(msg.labels)) {
          msg.draft = true;
          out.push(msg);
          continue;
        }
        for (const [key, part] of [['text', st.textPart], ['html', st.htmlPart]]) {
          if (!part) continue;
          const d = await client.download(String(uid), part, { uid: true, maxBytes: limits.maxBodyBytes });
          if (!d || !d.content) continue;
          const r = await readStream(d.content, limits.maxBodyBytes);
          msg[key] = r.text;
          msg[`${key}Truncated`] = r.truncated;
        }
        out.push(msg);
      }
      return out;
    }),

    /**
     * Gmail labels for the given UIDs of the open folder, ascending:
     * [{uid, providerId, labels}] — UID + X-GM-LABELS (+ the X-GM-MSGID
     * imapflow adds unasked), nothing else: no envelope, no bodies. A UID the
     * server no longer has is absent. Only on X-GM-EXT-1 (check
     * `labelsKind` first); elsewhere it throws NO_GMAIL_LABELS. The SU label
     * re-snapshot's one IMAP read (mailboxIngestService.snapshotLabels).
     */
    fetchLabels: guard(async (uids) => {
      if (!labelsOn) throw typedError('NO_GMAIL_LABELS', 'this server does not offer Gmail labels (no X-GM-EXT-1)', { sanitized: true });
      const want = [...new Set((uids || []).map(Number).filter(u => Number.isInteger(u) && u > 0))];
      if (!want.length) return [];
      const wanted = new Set(want);
      const rows = await client.fetchAll(want.join(','), { uid: true, labels: true }, { uid: true });
      const byUid = mergeFetchRows(rows, wanted); // FETCH ROWS ARE MERGED PER UID (header)
      return [...byUid.keys()].sort((a, b) => a - b).map((uid) => {
        const m = byUid.get(uid);
        return { uid, providerId: providerIdOf(m), labels: labelsOf(m) };
      });
    }),

    /**
     * Every folder on the account: path (what ingest_folders names), its
     * special-use flag (\\Sent, \\All …), selectability and STATUS counts.
     * For the SU folder listing — never called by the ingest worker.
     */
    listFolders: guard(async () => {
      const list = await client.list({ statusQuery: { messages: true, uidNext: true, uidValidity: true } });
      const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
      return (Array.isArray(list) ? list : []).map((f) => {
        const flags = [...(f.flags || [])].map(String);
        const st = f.status || {};
        return {
          path: String(f.path),
          delimiter: f.delimiter != null ? String(f.delimiter) : null,
          special_use: f.specialUse ? String(f.specialUse) : null,
          flags,
          selectable: !flags.some(x => /^\\(noselect|nonexistent)$/i.test(x)),
          messages: num(st.messages),
          uid_next: num(st.uidNext),
          uid_validity: num(st.uidValidity),
        };
      }).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }),

    /** 'gmail' when this connection yields X-GM-MSGID provider ids, else null. */
    get providerIdKind() { return idKind; },

    /** 'gmail' when this connection yields X-GM-LABELS (GMAIL LABELS), else null. */
    get labelsKind() { return labelsOn ? 'gmail' : null; },

    get folder() { return opened; },
  };
}

/**
 * Connect, run `fn(session)`, always log out. Connect failures come back
 * sanitized; errors thrown by session methods are already sanitized; errors
 * from the caller's own code (DB etc.) pass through untouched.
 */
async function withMailbox(row, fn) {
  const secret = decryptSecret(row);
  const client = makeClient(row, secret);
  try {
    await client.connect();
  } catch (err) {
    try { client.close(); } catch (_) { /* never connected */ }
    throw sanitizeError(err, { secret, user: row.imap_user });
  }
  try {
    return await fn(makeSession(client, row, secret));
  } finally {
    await closeClient(client);
  }
}

/**
 * Stream one body part for the attachment route.
 *
 * Identity guard — the part is served only if the server's copy is provably
 * the stored message: the folder's UIDVALIDITY must equal the ingest cursor's
 * (a changed UIDVALIDITY means stored UIDs may now name different mail until
 * the next ingest re-keys them), and when the stored row has a Message-ID the
 * server's message at that UID must carry the same one. Serving the wrong
 * client's PDF is the failure this exists to make impossible.
 *
 * @returns {Promise<null | { stream, mime, filename, close }>}
 *   null = the server no longer has that message/part (deleted in webmail /
 *   Outlook — the accepted D1 caveat). Throws a sanitized error otherwise;
 *   err.code 'UIDVALIDITY_MISMATCH' | 'MESSAGE_MISMATCH' mean "re-sync
 *   pending", not "gone".
 */
async function fetchPart(row, folder, uid, partId, { uidValidity = null, messageId = null } = {}) {
  const secret = decryptSecret(row);
  const client = makeClient(row, secret);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    closeClient(client).catch(() => {});
  };
  try {
    await client.connect();
    const box = await client.mailboxOpen(folder, { readOnly: true });
    if (uidValidity != null && Number(box.uidValidity) !== Number(uidValidity)) {
      throw typedError('UIDVALIDITY_MISMATCH', 'folder UIDVALIDITY changed since the last ingest — re-sync pending', { sanitized: true });
    }
    const want = normalizeMessageId(messageId);
    if (want) {
      const m = await client.fetchOne(String(uid), { uid: true, envelope: true }, { uid: true });
      if (!m || Number(m.uid) !== Number(uid)) { close(); return null; }
      if (normalizeMessageId(m.envelope && m.envelope.messageId) !== want) {
        throw typedError('MESSAGE_MISMATCH', 'the server message at this UID is not the stored message — re-sync pending', { sanitized: true });
      }
    }
    const d = await client.download(String(uid), String(partId), { uid: true });
    if (!d || !d.content) { close(); return null; }
    const stream = d.content;
    stream.once('end', close);
    stream.once('error', close);
    stream.once('close', close);
    const meta = d.meta || {};
    return {
      stream,
      mime: meta.contentType ? String(meta.contentType).toLowerCase() : null,
      filename: meta.filename ? String(meta.filename) : null,
      close,
    };
  } catch (err) {
    close();
    throw sanitizeError(err, { secret, user: row.imap_user });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Sent APPEND (S3)
// ─────────────────────────────────────────────────────────────────────────────

// Leaf names a Sent folder goes by when the server marks none with the RFC
// 6154 \Sent special-use flag, in preference order (Dovecot/SiteGround
// "INBOX.Sent", Migadu "Sent", Outlook-made "Sent Items", Apple "Sent
// Messages"). Compared case-blind on the last path segment.
const SENT_NAMES = Object.freeze(['sent', 'sent items', 'sent messages', 'sent mail']);

/**
 * The folder a Sent copy goes to, from a LIST result: the selectable folder
 * flagged \Sent, else the first selectable one whose leaf is a SENT_NAMES
 * entry (in SENT_NAMES order), else null. Never creates one.
 */
function pickSentFolder(list) {
  const folders = (Array.isArray(list) ? list : []).map((f) => {
    const flags = [...((f && f.flags) || [])].map(String);
    const path = f && f.path != null ? String(f.path) : '';
    const delim = f && f.delimiter ? String(f.delimiter) : null;
    return {
      path,
      leaf: (delim ? path.split(delim).pop() : path).trim().toLowerCase(),
      special: f && f.specialUse ? String(f.specialUse).toLowerCase() : '',
      selectable: !!path && !flags.some(x => /^\\(noselect|nonexistent)$/i.test(x)),
    };
  }).filter(f => f.selectable);
  const flagged = folders.find(f => f.special === '\\sent');
  if (flagged) return flagged.path;
  for (const name of SENT_NAMES) {
    const hit = folders.find(f => f.leaf === name);
    if (hit) return hit.path;
  }
  return null;
}

/**
 * APPEND `raw` (one RFC 5322 message, Buffer or string) to the mailbox's Sent
 * folder, flagged \Seen, INTERNALDATE now. A request-scoped connection,
 * always logged out.
 *
 * @returns {Promise<{appended:boolean, folder:string|null, uid:number|null,
 *                    reason:null|'gmail_server'|'no_sent_folder'}>}
 *   appended:false is not an error — the caller reports it as a warning
 *   (the mail itself was already sent). Throws sanitized errors only.
 */
async function appendSent(row, raw) {
  if (!(Buffer.isBuffer(raw) || (typeof raw === 'string' && raw.length))) {
    throw typedError('BAD_MESSAGE', 'appendSent needs the composed message', { sanitized: true });
  }
  const secret = decryptSecret(row);
  const client = makeClient(row, secret);
  try {
    await client.connect();
  } catch (err) {
    try { client.close(); } catch (_) { /* never connected */ }
    throw sanitizeError(err, { secret, user: row.imap_user });
  }
  try {
    // NEVER APPEND TO GMAIL (header) — decided before anything is listed.
    if (gmailLabelsSupported(client)) return { appended: false, folder: null, uid: null, reason: 'gmail_server' };
    const folder = pickSentFolder(await client.list());
    if (!folder) return { appended: false, folder: null, uid: null, reason: 'no_sent_folder' };
    const res = await client.append(folder, raw, ['\\Seen'], new Date());
    const uid = res && Number.isFinite(Number(res.uid)) && Number(res.uid) > 0 ? Number(res.uid) : null;
    return { appended: true, folder, uid, reason: null };
  } catch (err) {
    throw sanitizeError(err, { secret, user: row.imap_user });
  } finally {
    await closeClient(client);
  }
}

/**
 * The SU folder listing (S1-G): {provider_id_kind, folders:[…]} for one
 * mailbox. Connect, LIST + STATUS, log out — no folder is opened, nothing is
 * written. `provider_id_kind` is 'gmail' when ingest will capture X-GM-MSGID
 * (the precondition for emitting under a provider-id source), else null.
 */
async function listFolders(row) {
  return withMailbox(row, async (session) => ({
    provider_id_kind: session.providerIdKind,
    folders: await session.listFolders(),
  }));
}

module.exports = {
  withMailbox,
  fetchPart,
  listFolders,
  appendSent,
  // exported for the worker + tests
  pickSentFolder,
  SENT_NAMES,
  analyzeStructure,
  normalizeMessageId,
  mergeFetchRows,
  providerIdKind,
  gmailHexId,
  gmailLabelsSupported,
  labelList,
  hasDraftLabel,
  mapFlags,
  sanitizeError,
  scrub,
  clientOptions,
  limits,
  factory,
  TRANSIENT_CODES,
  CONNECTION_LIMIT_RE,
  isConnectionLimit,
};
