// services/mcpDrafts.js
//
// Message drafts D1 — the drafts a connected AI app files for the person it
// acts as (ref/MCP_OAUTH_DESIGN.md §15; the table is created by
// scripts/mcpDraftsD1Migrate.js). The tool that files them is
// services/mcp/draftTools.js. NOTHING here sends: a draft is a row, and this
// file holds no call that sends (it reads a phone line and judges a mail
// sender for the superuser's path, superuserSender).
//
//   - ONE draft is ONE message: an email (a mailbox, To and Cc, a subject, a
//     text, optionally the stored message it answers) or a text (a phone
//     line, one number, a text). What the row holds was checked by the tool
//     before this file saw it; this file checks nothing about a message.
//   - The PERSON is user_id, the person the filing connection acts as — the
//     caller's own id, never a value from a request.
//   - TWO LIMITS, both counted in this table in the SAME transaction that
//     writes the new row: HOUR_LIMIT rows of one grant_id in any rolling
//     hour (per CONNECTION, whatever became of the rows), and HELD_LIMIT rows
//     of one user_id that are neither sent nor discarded (per PERSON, across
//     their connections). The caller holds the PERSON's named lock (lockName)
//     and hands over the connection that holds it: the lock and the
//     transaction are on ONE connection, so of two calls at once at one below
//     a limit exactly one is written. The counts are the table's own, not
//     the call log's: a draft that was filed counts whether or not its log
//     row was closed.
//   - sent_at, discarded_at and provider_message_id are written by nothing
//     here: the view, Send, the status tool and the cleanup are later slices.
'use strict';

const TABLE = 'mcp_drafts';
const ENABLED_SETTING = 'mcp_drafts_enabled';
const CHANNELS = Object.freeze(['email', 'sms']);
const HOUR_LIMIT = 20;              // drafts one connection may file in a rolling hour
const HELD_LIMIT = 50;              // drafts one PERSON may have waiting (not sent, not discarded), across their connections
// The bounds of a message. The three sizes are the send routes' own, which keep theirs private
// (services/mailbox/mailboxSendService.js SUBJECT_MAX and TEXT_MAX, services/phoneCommsService.js SMS_MAX_CHARS):
// tests/mcpDraftTools.test.js holds each against the route's validator, so a change there fails here.
const EMAIL_RECIPIENTS_MAX = 5;     // To and Cc together, after one address is counted once; no Bcc
const SUBJECT_MAX = 500;            // characters, one line
const EMAIL_BODY_MAX = 200000;      // characters
const SMS_BODY_MAX = 1000;          // characters, trimmed

// Is filing switched on? Only when the setting's row is exactly '1'. Read on every call, no cache.
async function enabled(db) {
  const { getSetting } = require('./settingsService');   // lazy require (convention)
  return (await getSetting(db, ENABLED_SETTING)) === '1';
}

// The table is not there (the migration has not run).
const tableMissing = (e) => !!e && e.code === 'ER_NO_SUCH_TABLE' && String(e.sqlMessage || e.message).includes(TABLE);

const isId = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;

// Is the connection `grantId` of `userId` a PERSON's — by the grant's own users row, read NOW, never by a claim
// on the request: a kind that was not handed on cannot open the tool. No such pair, the automations user and
// an AI user: false. (lib/userKind.js isPerson.)
async function filerIsPerson(db, grantId, userId) {
  if (!isId(grantId) || !isId(userId)) return false;
  const [[u]] = await db.query('SELECT u.user_type FROM mcp_grants g JOIN users u ON u.user = g.user_id WHERE g.id = ? AND g.user_id = ? LIMIT 1', [grantId, userId]);
  return require('../lib/userKind').isPerson(u);   // lazy require (convention)
}

// THE SUPERUSER'S PATH. Inside a connection's request the ordinary access check gives a superuser no bypass
// (lib/mcpGrantContext.js), and the firm's superusers send from most mailboxes and lines with no Send grant row.
// So when that check says no, the tool asks here: is the connection's own user — the id from the connection,
// never an argument — a person who is a superuser NOW, by the users row and the app's one test of it
// (lib/auth.superuser.js rowIsSuperuser: enabled, not an AI user, holds `su`), and does the mailbox or line
// exist and can it send, by the conditions the ordinary path applies (mailboxSendService.resolveIdentity's;
// POST /api/phone-lines/:id/sms's). It is safe because filing sends nothing: the send is the person's own
// request, where the route asks a superuser for their password before a send through the bypass.
//   → null                    not a superuser (the caller answers as it would have)
//   → { missing: true }       a superuser; no such mailbox or line
//   → { reason }              a superuser; it is there and cannot send (mailboxSendService REASON_TEXT's key, or 'line_inactive')
//   → { ok: true }            a superuser; it is there and can send
async function superuserSender(db, { grantId, userId, channel, fromId }) {
  if (!isId(grantId) || !isId(userId) || !isId(fromId) || !CHANNELS.includes(channel)) return null;
  const [[u]] = await db.query('SELECT u.user_auth, u.roles, u.user_type FROM mcp_grants g JOIN users u ON u.user = g.user_id WHERE g.id = ? AND g.user_id = ? LIMIT 1', [grantId, userId]);
  if (!require('../lib/userKind').isPerson(u) || !require('../lib/auth.superuser').rowIsSuperuser(u)) return null;   // lazy require (convention)
  if (channel === 'sms') {
    const line = await require('./phoneCommsService').loadLine(db, fromId);   // lazy require (convention)
    if (!line) return { missing: true };
    return line.active ? { ok: true } : { reason: 'line_inactive' };
  }
  const [[mb]] = await db.query('SELECT id, address, active, send_credential_id FROM mailboxes WHERE id = ? LIMIT 1', [fromId]);
  if (!mb) return { missing: true };
  if (!mb.active) return { reason: 'inactive' };
  if (mb.send_credential_id == null) return { reason: 'no_send_credential' };
  const [[cred]] = await db.query('SELECT * FROM email_credentials WHERE id = ? LIMIT 1', [Number(mb.send_credential_id)]);
  if (!cred) return { reason: 'credential_missing' };
  const reason = require('./mailbox/mailboxSendService').senderWhyNot(cred, mb.address);   // lazy require (convention)
  return reason ? { reason } : { ok: true };
}

// The name of ONE PERSON's filing lock (lib/dbLock: per database). Per person, not per connection: both limits are
// judged under it — the hourly one of a connection (a connection has one person, so that person's lock covers it)
// and the person's own cap on drafts held, which two connections of one person would otherwise both pass at one
// below it. One lock, so there is no order to keep and no second wait on a held connection.
function lockName(userId) {
  if (!isId(userId)) throw new Error(`${TABLE}: the person is not a user id`);
  return `yc_mcp_draft_u${userId}`;
}

// How many drafts this connection filed in the last hour — any state. `conn`: a connection or the pool.
async function filedLastHour(conn, grantId) {
  const [[r]] = await conn.query(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE grant_id = ? AND created_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR`, [grantId]);
  return Number(r.n);
}

// How many drafts of this person are still waiting: neither sent nor discarded, filed through any connection.
async function heldBy(conn, userId) {
  const [[r]] = await conn.query(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE user_id = ? AND sent_at IS NULL AND discarded_at IS NULL`, [userId]);
  return Number(r.n);
}

// What the recipients column holds, as JSON text — the shape the send route's body takes:
// email { to: [address, …], cc: [address, …] }; sms { to: "2485550123" }. The values are the tool's, already
// checked; this only refuses a shape that is not one of the two.
function recipientsJson(channel, recipients) {
  const r = recipients;
  const texts = (a) => Array.isArray(a) && a.every((x) => typeof x === 'string' && x.length > 0);
  if (channel === 'email' && r && texts(r.to) && r.to.length >= 1 && texts(r.cc)) return JSON.stringify({ to: r.to, cc: r.cc });
  if (channel === 'sms' && r && typeof r.to === 'string' && r.to.length > 0) return JSON.stringify({ to: r.to });
  throw new Error(`${TABLE}: the recipients are not in the shape of the channel`);
}

// File ONE draft, if the connection is inside its hourly limit and the person inside the cap on drafts held
// → { id } | { over: true, limit } | { held: true, limit }.
//
// `conn` is THE CONNECTION THAT HOLDS the person's named lock (lockName(userId)) — one pooled connection for the
// lock and the transaction, never a second: a call that held one and waited for another could, ten at once, take
// every connection of the pool and wait for ever; and a lock on another session could be lost (its session dying)
// while this transaction was still open. BEGIN, the two counts, the INSERT and COMMIT run here, on it.
// The transaction never outlives this call: nothing written → ROLLBACK; anything thrown → ROLLBACK, then the
// error. A ROLLBACK that itself fails marks the error `txLeftOpen`: the caller must then CLOSE the connection, not
// hand it back (closing ends the transaction and frees the lock). Nothing is ever tried twice — not after a
// COMMIT that threw, and not before one: the caller's person is told it may or may not have been stored.
// Every value is a type this function names before any statement: a list or an object where a number or text is
// expected throws here and reaches no SQL.
async function fileWithinLimit(conn, { userId, grantId, channel, fromId, recipients, subject, body, inReplyTo }) {
  if (!isId(userId) || !isId(grantId) || !isId(fromId)) throw new Error(`${TABLE}: the person, the connection and the sender are ids`);
  if (!CHANNELS.includes(channel)) throw new Error(`${TABLE}: not a channel`);
  if (typeof body !== 'string' || body === '') throw new Error(`${TABLE}: the text is text, and not empty`);
  const email = channel === 'email';
  if (email ? (typeof subject !== 'string' || subject === '') : subject != null) throw new Error(`${TABLE}: an email has a subject, a text none`);
  if (inReplyTo != null && (!email || !isId(inReplyTo))) throw new Error(`${TABLE}: only an email answers a message, named by its id`);
  const to = recipientsJson(channel, recipients);
  if (!conn || typeof conn.beginTransaction !== 'function' || typeof conn.getConnection === 'function') throw new Error(`${TABLE}: fileWithinLimit takes the connection that holds the lock, not a pool`);
  await conn.beginTransaction();
  try {
    let out;
    if (await filedLastHour(conn, grantId) >= HOUR_LIMIT) out = { over: true, limit: HOUR_LIMIT };
    else if (await heldBy(conn, userId) >= HELD_LIMIT) out = { held: true, limit: HELD_LIMIT };
    else {
      const [r] = await conn.query(
        `INSERT INTO ${TABLE} (grant_id, user_id, channel, from_id, recipients, subject, body, in_reply_to_message_fk, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
        [grantId, userId, channel, fromId, to, email ? subject : null, body, inReplyTo == null ? null : inReplyTo]);
      const id = r && r.insertId;
      if (!Number.isSafeInteger(id) || id < 1) throw new Error(`${TABLE}: the row was not written`);
      out = { id };
    }
    if (out.id) await conn.commit(); else await conn.rollback();
    return out;
  } catch (e) {
    const thrown = e instanceof Error ? e : new Error(String(e));
    try { await conn.rollback(); } catch (_) { thrown.txLeftOpen = true; }
    throw thrown;
  }
}

module.exports = {
  TABLE, ENABLED_SETTING, CHANNELS, HOUR_LIMIT, HELD_LIMIT, EMAIL_RECIPIENTS_MAX, SUBJECT_MAX, EMAIL_BODY_MAX, SMS_BODY_MAX,
  enabled, tableMissing, filerIsPerson, superuserSender, lockName, filedLastHour, heldBy, recipientsJson, fileWithinLimit,
};
