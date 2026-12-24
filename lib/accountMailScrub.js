// lib/accountMailScrub.js
//
// MCP OAuth P1b-1 — the forgotten-password link is not kept in anything the
// app stores (ref/MCP_OAUTH_DESIGN.md §3 "A read grant turned into a login",
// §12 P1b-1).
//
// The link is mailed (routes/auth.password.js) and whoever holds it sets the
// password. The app also STORES mail: what it sends (email_log) and what its
// mailboxes receive (mail_messages, email_ingest_executions, email_log, the
// activity log, and whatever an ingest rule copies onward). A staff address
// is usually a mailbox the app reads, so the link came back in and sat where
// ordinary reads — and an AI-app connection's reads — reach it.
//
// The defence is by CONTENT, at every place a message is first written: the
// token is cut out of the stored copy, wherever the text came from — the
// original, the sender's Sent copy, a reply or forward that quotes it, a
// bounce, a link a mail gateway re-wrapped. A marker header would miss all of
// those, two of the three send adapters cannot carry one, and it would need a
// signature (unsigned, an outsider could hide their own mail's body with it).
// Cutting one token out of a stored copy hands nobody anything.
//
// What it does not touch: the message as SENT, and the copy in the mailbox
// itself (Gmail, IMAP) — the person still uses the link from their own mail
// program. Read inside YisraCase, the link shows REMOVEDbyYisraCase in place of its token.
//
// Callers (pinned by tests/accountMailScrub.test.js): the three send
// adapters' email_log writers, services/emailIngestService.ingestEmail (its
// first statements — before the raw_input snapshot, the rules and every
// write), services/mailbox/mailboxIngestService.processMessage (before the
// mail_messages row), the activity-log entry of a hub send and of a stored
// message linked to a case, lib/legacyTrap and the legacy /logEmail route.
// The two received-mail sites also apply the second layer below. A new place
// that stores a message's text calls scrub() on it first. NOT scrubbed, because it has to be sent as written: a
// message someone composed that is held for later (a scheduled send, a send
// held while the firm is closed) sits whole in scheduled_jobs until it goes.
'use strict';

// Letters only: a stored copy that is scrubbed again (a reply quoting it) comes out the same.
const REMOVED = 'REMOVEDbyYisraCase';

// `reset-password?token=<token>` as written; percent-encoded (once or more: a
// link re-wrapped by a mail gateway); in Proofpoint's `-3F` form; with HTML
// character references or a backslash or \u escape (text that passed through
// JSON or markdown); and BROKEN — a mail program wraps long lines, and a raw
// (quoted-printable) copy of a message, as a bounce may quote it, carries
// `=` + newline inside the link and `=3D` for `=`. GAP is what may sit between
// the pieces; the token itself may hold a soft line break or an invisible
// character. Every repeat is bounded (megabytes of near-matches are timed in
// tests/accountMailScrub.test.js).
const INVISIBLE = '[\\u200b\\u200c\\u200d\\u00ad\\u2060\\ufeff]';
const WBR = '<wbr\\s{0,2}\\/?>';
// (any short tag may split the PREFIX in HTML; inside the token only <wbr>, or the closing </a> would go with it)
const GAP = `(?:=?\\r?\\n[> \\t]{0,16}|<[^<>]{1,80}>|${INVISIBLE}|&(?:shy|#8203|#173);){0,3}`;
const ref = (dec, hex, names) => `&(?:#0{0,4}${dec}|#[xX]0{0,4}${hex}|${names});`;
const HY = `(?:-|%(?:25){0,3}2[Dd]|-2[Dd]|${ref('45', '2[Dd]', 'hyphen|dash')})`;
const QM = `(?:\\\\{0,2}\\?|%(?:25){0,3}3[Ff]|-3[Ff]|\\\\u003[Ff]|${ref('63', '3[Ff]', 'quest')})`;
const EQ = `(?:=3[Dd]|\\\\{0,2}=|%(?:25){0,3}3[Dd]|-3[Dd]|\\\\u003[Dd]|${ref('61', '3[Dd]', 'equals')})`;
// Bounded: a token is at most 64 characters; an unbounded repeat over this alternation overflowed the
// stack on a run of millions of characters.
const TOKEN = `(?:[A-Za-z0-9]|=\\r?\\n|${WBR}|${INVISIBLE}){1,200}`;
const LINK_RE = new RegExp(`(reset${GAP}${HY}${GAP}password${GAP}${QM}${GAP}token${GAP}${EQ}${GAP})${TOKEN}`, 'gi');

/** A string with every reset-link token replaced; anything else is returned as it came. */
function scrub(text) {
  if (typeof text !== 'string' || text.length < 20) return text;
  return text.replace(LINK_RE, `$1${REMOVED}`);
}

// ── the second layer: the codes that are live right now ───────────────────────
//
// The pattern above recognises the LINK. A mail program can reshape a link in
// more ways than a pattern can list — a raw copy turned into HTML line by line,
// quoted twice, cut by markup. So where RECEIVED mail is stored (ingestEmail,
// the mailbox worker) the text is also tested against the reset codes that
// are live at that moment (users.reset_token, unexpired — usually none): with
// everything that is not part of a code stripped away, does a long piece of a
// live code remain? Then the text is not stored at all (WITHHELD in its
// place). That test needs no knowledge of what the link looked like.
const WITHHELD = '[not stored by YisraCase: this text carried a live password-reset link]';
const LIVE_SQL = 'SELECT reset_token FROM users WHERE reset_token IS NOT NULL AND reset_expires > NOW()';
const WINDOW = 16;            // this much of a 22-character code in a text: the text carries the code
const RESIDUE = 8;            // and of such a text nothing is stored that still holds this much of it

/** The reset codes that would work right now. A failed read throws: the caller stores nothing it could not check. */
async function liveResetTokens(db) {
  const [rows] = await db.query(LIVE_SQL);
  return (rows || []).map((r) => r.reset_token).filter((t) => typeof t === 'string' && /^[A-Za-z0-9]{20,64}$/.test(t));
}

/**
 * The letters and digits of `text`, in order. A loop, not a regex: `/[^A-Za-z0-9]+/g` over a run of
 * millions of such characters overflowed the regex engine's stack in a loaded worker (it passed alone).
 */
function alnumOnly(text) {
  const parts = [];
  let from = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const keep = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (keep) { if (from === -1) from = i; } else if (from !== -1) { parts.push(text.slice(from, i)); from = -1; }
  }
  if (from !== -1) parts.push(text.slice(from));
  return parts.join('');
}

/**
 * `text` reduced to the characters a code is made of, four ways: tags and
 * quoted-printable escapes each stripped or kept. Each is needed both ways —
 * a code may sit BETWEEN angle brackets, or follow an `=` with two characters
 * that read as an escape; stripped, either would take part of the code along.
 */
function reductions(text) {
  const out = [];
  for (const tags of [false, true]) {
    for (const qp of [false, true]) {
      // a line break written out as text (a JSON dump's \r\n, a URL's %0D%0A) is a break, not part of a code
      let t = text.replace(/\\[rn]|%0[AaDd]/g, '');
      if (tags) t = t.replace(/<[^<>]{0,400}>/g, '').replace(/&[#A-Za-z0-9]{1,12};/g, '');
      if (qp) t = t.replace(/=[0-9A-Fa-f]{2}/g, '');
      out.push(alnumOnly(t));
    }
  }
  return out;
}

/** Does `text` carry `size` or more consecutive characters of a live code, however it is wrapped or marked up? */
function holdsLive(text, tokens, size = WINDOW) {
  if (typeof text !== 'string' || !tokens || !tokens.length || text.length < size) return false;
  let reduced = null;
  for (const token of tokens) {
    if (typeof token !== 'string' || token.length < WINDOW) continue;
    reduced = reduced || reductions(text);
    for (let i = 0; i + size <= token.length; i++) {
      const piece = token.slice(i, i + size);
      if (reduced.some((r) => r.includes(piece))) return true;
    }
  }
  return false;
}

/**
 * scrub(), then WITHHELD when the text carried a live code and the pattern did
 * not take all of it. Judged on the text AS IT CAME: the pattern may cut the
 * first lines of a broken code and leave the rest, too short to be recognised
 * on its own — so once a text is known to carry a code, a much shorter piece
 * of that code (RESIDUE) left in the scrubbed copy is enough to withhold it.
 */
function scrubLive(text, tokens) {
  if (typeof text !== 'string') return text;
  const out = scrub(text);
  if (!holdsLive(text, tokens) && !holdsLive(out, tokens)) return out;
  return holdsLive(out, tokens, RESIDUE) ? WITHHELD : out;
}

const MAX_DEPTH = 12;

/**
 * A copy of a JSON-shaped value (an ingest envelope, a request body) with
 * every string in it scrubbed — keys are left alone. With `tokens` (the live
 * codes), a string that still carries one is replaced whole. Past MAX_DEPTH a
 * branch is replaced by null rather than kept unread: nothing unscrubbed is
 * stored.
 */
function scrubDeep(value, tokens = null, depth = 0) {
  if (typeof value === 'string') return tokens ? scrubLive(value, tokens) : scrub(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, tokens, depth + 1));
  if (Buffer.isBuffer(value) || value instanceof Date) return value;
  const out = {};
  for (const k of Object.keys(value)) {
    if (k === '__proto__') continue;            // assigning it would set the copy's prototype, not a key
    out[k] = scrubDeep(value[k], tokens, depth + 1);
  }
  return out;
}

module.exports = { scrub, scrubDeep, scrubLive, holdsLive, liveResetTokens, REMOVED, WITHHELD, LIVE_SQL, LINK_RE, MAX_DEPTH, WINDOW, RESIDUE };
