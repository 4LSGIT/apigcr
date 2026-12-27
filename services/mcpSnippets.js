// services/mcpSnippets.js
//
// Snippet box S2a — the stored snippets a connected AI app files for the
// person it acts as (ref/MCP_OAUTH_DESIGN.md §13.2; the table is created by
// scripts/mcpSnippetsS2aMigrate.js). The tools that file them are
// services/mcp/snippetTools.js; the staff routes that show one to its owner
// and open its sealed run (S2b, §13.3) are routes/api.codeBox.js. NOTHING
// here compiles or runs a snippet's code: it is text, stored byte for byte.
//
//   - What was FILED never changes. An "edit" is a new row whose replaces_id
//     names the earlier one (of the same owner); a version is the length of
//     that chain. After the INSERT only withdrawn_at is written, and (S3,
//     §13.5) the five review_* columns: Casey's read of the code, made once —
//     claimReview / storeReview below, lib/snippetReview.js for the reading.
//   - The OWNER is user_id, the person the filing connection acts as. Only
//     that person may ever open or run one (readOwned, withdrawOwned: the
//     owner is always the caller's own id, never a value from a request).
//   - Ending a connection deletes nothing: its snippets stay as history, and
//     a reader treats the snippets of a connection that is no longer LIVE as
//     withdrawn (isRunnable) — a condition asked at read time, never a
//     cascade. Live is services/mcpOauthTokens.js grantIsLive: the one test
//     the connections page makes.
'use strict';

const crypto = require('crypto');

const TABLE = 'mcp_snippets';
const TITLE_MAX = 120;            // characters, trimmed
const PURPOSE_MAX = 2000;         // characters, trimmed
const CODE_MAX_BYTES = 100000;    // UTF-8 bytes, as given
const HELD_MAX = 500;             // snippets a person holds that are not withdrawn
const DAY_LIMIT = 100;            // snippets a person files in any 24 hours, whatever became of them
const ENABLED_SETTING = 'mcp_snippets_enabled';
const REVIEW_FINAL = Object.freeze(['ok', 'caution', 'danger']);   // a row holding one of these is never reviewed again
const REVIEW_STALE_S = 120;       // a `pending` claim older than this may be taken over (the side call's own limit is 60 s)
const REVIEW_RETRY_S = 900;       // a `failed` row may be claimed again only this long after its attempt began (15 minutes: the hourly limit counts snippets, not attempts, so this is what bounds retries of one)
const REVIEW_HOUR_LIMIT = 20;     // snippets one person may have a review attempted on in any hour

/** SHA-256 (hex) of the code's UTF-8 bytes. */
const sha256Of = (code) => crypto.createHash('sha256').update(Buffer.from(code, 'utf8')).digest('hex');

/** Is filing switched on? Only when the setting's row is exactly '1'. Read on every call, no cache. */
async function enabled(db) {
  const { getSetting } = require('./settingsService');   // lazy require (convention)
  return (await getSetting(db, ENABLED_SETTING)) === '1';
}

/**
 * May this snippet be offered to run? `row` is its mcp_snippets row; `grant` is what grantOf(db, row.grant_id)
 * read NOW — { id, user_id, revoked_at, jwt_version, has_key, user_auth }; `version` is
 * mcpOauthTokens.currentJwtVersion() (a whole number, or null when the switch is unset).
 * False for a withdrawn snippet, and for one whose filing connection is not LIVE: ended, lapsed (no key
 * left), signed out everywhere since, its person no longer authorized (mcpOauthTokens.grantIsLive — the
 * connections page's own test), missing, or not the owner's. FAILS CLOSED: a grant row that lacks a field,
 * or a version that was not passed, is not runnable. WHO is asking (the owner, and nobody else) is the
 * caller's own check.
 */
function isRunnable(row, grant, version) {
  if (!row || !grant) return false;
  if (row.withdrawn_at != null) return false;
  if (Number(grant.id) !== Number(row.grant_id) || Number(grant.user_id) !== Number(row.user_id)) return false;
  return require('./mcpOauthTokens').grantIsLive(grant, version);   // lazy require (convention)
}

/**
 * Why isRunnable says no, for the snippet's OWNER to read: 'withdrawn', 'connection' (the connection that
 * filed it is not live, or could not be read), or null when it is runnable. The same inputs, the same verdict.
 */
function whyNotRunnable(row, grant, version) {
  if (isRunnable(row, grant, version)) return null;
  return row && row.withdrawn_at != null ? 'withdrawn' : 'connection';
}

/** The grant row isRunnable judges, read NOW (with whether it has a key left, and its person's state), or null. */
async function grantOf(db, grantId) {
  const [[g]] = await db.query(
    `SELECT g.id, g.user_id, g.revoked_at, g.jwt_version, u.user_auth, ${require('./mcpOauthTokens').HAS_KEY_SQL} AS has_key
       FROM mcp_grants g LEFT JOIN users u ON u.user = g.user_id WHERE g.id = ? LIMIT 1`, [grantId]);   // lazy require (convention)
  return g || null;
}

/** The table is not there (the migration has not run). */
const tableMissing = (e) => !!e && e.code === 'ER_NO_SUCH_TABLE' && String(e.sqlMessage || e.message).includes(TABLE);

/**
 * (id) → version for one person's snippets: 1 for a first filing, else one more than the snippet it
 * replaces. Read from that person's (id, replaces_id) pairs in one statement; the walk is bounded by their
 * number, so a chain that looped (none can: a row names only an earlier one) would still end.
 */
async function versionsOf(db, userId) {
  const [rows] = await db.query(`SELECT id, replaces_id FROM ${TABLE} WHERE user_id = ?`, [userId]);
  const parent = new Map(rows.map((r) => [Number(r.id), r.replaces_id == null ? null : Number(r.replaces_id)]));
  return (id) => {
    let n = 1;
    for (let at = parent.get(Number(id)); at != null && parent.has(at) && n <= parent.size; at = parent.get(at)) n += 1;
    return n;
  };
}

/** The person's snippet `id` (no code), or null — the same answer for a missing id and for another person's. */
async function ownedBy(db, id, userId) {
  const [[row]] = await db.query(`SELECT id, user_id, grant_id, replaces_id, withdrawn_at FROM ${TABLE} WHERE id = ? AND user_id = ? LIMIT 1`, [id, userId]);
  return row || null;
}

/** The person's snippet `id` WITH its code (and its byte length), or null — one answer for a missing id and for another person's. */
async function readOwned(db, id, userId) {
  const [[row]] = await db.query(
    `SELECT id, user_id, grant_id, client_name, title, purpose, code, code_sha256, OCTET_LENGTH(code) AS bytes, replaces_id, created_at, withdrawn_at
       FROM ${TABLE} WHERE id = ? AND user_id = ? LIMIT 1`, [id, userId]);
  return row || null;
}

// ── Casey's read (S3): the review_* columns ─────────────────────────────────
/** A review column is not there (scripts/mcpSnippetsS3Migrate.js has not run). */
const reviewColumnsMissing = (e) => !!e && e.code === 'ER_BAD_FIELD_ERROR' && /review(ed)?_/.test(String(e.sqlMessage || e.message));

/** The person's snippet `id`: its review columns, or null (a missing id, another person's). */
async function reviewOf(db, id, userId) {
  const [[row]] = await db.query(
    `SELECT review_status, review_json, review_model, review_started_at, reviewed_at FROM ${TABLE} WHERE id = ? AND user_id = ? LIMIT 1`, [id, userId]);
  return row || null;
}

/**
 * CLAIM the review of the person's snippet `id`, in ONE statement: true for exactly one caller. A row can be
 * claimed when it was never asked, when its attempt failed at least REVIEW_RETRY_S seconds after it began, or
 * when a `pending` claim is older than REVIEW_STALE_S (its holder is taken for dead). A final row never.
 */
async function claimReview(db, id, userId) {
  const [r] = await db.query(
    `UPDATE ${TABLE} SET review_status = 'pending', review_started_at = UTC_TIMESTAMP()
      WHERE id = ? AND user_id = ?
        AND (review_status IS NULL
          OR (review_status = 'failed' AND (review_started_at IS NULL OR review_started_at <= UTC_TIMESTAMP() - INTERVAL ${REVIEW_RETRY_S} SECOND))
          OR (review_status = 'pending' AND (review_started_at IS NULL OR review_started_at < UTC_TIMESTAMP() - INTERVAL ${REVIEW_STALE_S} SECOND)))`, [id, userId]);
  return !!r && r.affectedRows === 1;
}

/**
 * Store a claimed review's outcome — only while the row is still `pending`, so a claim that was taken over
 * and an outcome that arrives twice write once. `status` is ok | caution | danger (with `json`, the validated
 * review as JSON text) or failed (json NULL). → true when this call wrote it.
 */
async function storeReview(db, { id, userId, status, json, model }) {
  const final = REVIEW_FINAL.includes(status);
  if (!final && status !== 'failed') throw new Error(`${TABLE}: not a review outcome`);
  if (final !== (typeof json === 'string' && json.length > 0)) throw new Error(`${TABLE}: a final review carries its text, a failed one none`);
  const [r] = await db.query(
    `UPDATE ${TABLE} SET review_status = ?, review_json = ?, review_model = ?, reviewed_at = UTC_TIMESTAMP()
      WHERE id = ? AND user_id = ? AND review_status = 'pending'`, [status, final ? json : null, model == null ? null : String(model).slice(0, 64), id, userId]);
  return !!r && r.affectedRows === 1;
}

/** How many of the person's snippets had a review attempt begin in the last hour (the per-person limit's count). */
async function reviewsLastHour(db, userId) {
  const [[r]] = await db.query(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE user_id = ? AND review_started_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR`, [userId]);
  return Number(r.n);
}

/** The id of the newest snippet of the same person that replaces `id` and is not withdrawn, or null. */
async function newerOf(db, id, userId) {
  const [[r]] = await db.query(`SELECT MAX(id) AS id FROM ${TABLE} WHERE replaces_id = ? AND user_id = ? AND withdrawn_at IS NULL`, [id, userId]);
  return r && r.id != null ? Number(r.id) : null;
}

/**
 * The OWNER discards a snippet, whichever of their connections filed it. Idempotent: the first time is kept.
 * → { id, withdrawn_at } | null (a missing id and another person's answer null).
 */
async function withdrawOwned(db, { id, userId }) {
  const where = 'id = ? AND user_id = ?';
  await db.query(`UPDATE ${TABLE} SET withdrawn_at = UTC_TIMESTAMP() WHERE ${where} AND withdrawn_at IS NULL`, [id, userId]);
  const [[row]] = await db.query(`SELECT id, withdrawn_at FROM ${TABLE} WHERE ${where} LIMIT 1`, [id, userId]);
  return row && row.withdrawn_at != null ? row : null;
}

/**
 * How many snippets the person holds: not withdrawn, on a connection that is not marked ended. This is the
 * CAP's count and goes by revoked_at alone — narrower than isRunnable's "live" on purpose: a connection that
 * lapsed or was signed out is not marked ended, and its snippets still count as held.
 */
async function heldBy(db, userId) {
  const [[r]] = await db.query(
    `SELECT COUNT(*) AS n FROM ${TABLE} s JOIN mcp_grants g ON g.id = s.grant_id
      WHERE s.user_id = ? AND s.withdrawn_at IS NULL AND g.revoked_at IS NULL`, [userId]);
  return Number(r.n);
}

/** How many snippets the person filed in the last 24 hours — any state, through any connection. */
async function filedToday(db, userId) {
  const [[r]] = await db.query(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE user_id = ? AND created_at > UTC_TIMESTAMP() - INTERVAL 24 HOUR`, [userId]);
  return Number(r.n);
}

/** File one. `code` is stored exactly as given. → { id, sha256 } */
async function file(db, { userId, grantId, clientName, title, purpose, code, replaces }) {
  const sha256 = sha256Of(code);
  const [r] = await db.query(
    `INSERT INTO ${TABLE} (user_id, grant_id, client_name, title, purpose, code, code_sha256, replaces_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [userId, grantId, clientName == null ? null : String(clientName).slice(0, 200), title, purpose, code, sha256, replaces == null ? null : replaces]);
  const id = r && r.insertId;
  if (!Number.isSafeInteger(id) || id < 1) throw new Error(`${TABLE}: the row was not written`);
  return { id, sha256 };
}

/** The snippets ONE connection filed for its person, newest first, without their code. */
async function listFiledBy(db, { userId, grantId, limit }) {
  const [rows] = await db.query(
    `SELECT id, title, replaces_id, created_at, withdrawn_at, OCTET_LENGTH(code) AS bytes, code_sha256
       FROM ${TABLE} WHERE grant_id = ? AND user_id = ? ORDER BY id DESC LIMIT ?`, [grantId, userId, limit]);
  return rows;
}

/**
 * Withdraw a snippet this connection filed. Idempotent: the first time is kept.
 * → { id, withdrawn_at } | null (no such snippet of this connection — a missing id, another person's and
 * another connection's all answer null).
 */
async function withdraw(db, { id, userId, grantId }) {
  const where = 'id = ? AND grant_id = ? AND user_id = ?';
  await db.query(`UPDATE ${TABLE} SET withdrawn_at = UTC_TIMESTAMP() WHERE ${where} AND withdrawn_at IS NULL`, [id, grantId, userId]);
  const [[row]] = await db.query(`SELECT id, withdrawn_at FROM ${TABLE} WHERE ${where} LIMIT 1`, [id, grantId, userId]);
  return row && row.withdrawn_at != null ? row : null;
}

module.exports = {
  TABLE, TITLE_MAX, PURPOSE_MAX, CODE_MAX_BYTES, HELD_MAX, DAY_LIMIT, ENABLED_SETTING,
  REVIEW_FINAL, REVIEW_STALE_S, REVIEW_RETRY_S, REVIEW_HOUR_LIMIT, reviewColumnsMissing, reviewOf, claimReview, storeReview, reviewsLastHour,
  sha256Of, enabled, isRunnable, whyNotRunnable, grantOf, tableMissing, versionsOf, ownedBy, readOwned, newerOf, withdrawOwned, heldBy, filedToday, file, listFiledBy, withdraw,
};
