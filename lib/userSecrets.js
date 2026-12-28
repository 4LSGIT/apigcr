// lib/userSecrets.js
//
// A staff member's credentials — the password hash and an emailed reset link —
// live in `user_secrets` (one row per users.user), apart from the staff
// directory (`users`). The app reads and writes them HERE and nowhere else
// (tests/userSecrets.sweep.test.js).
//
// No user_secrets row = no credentials. Only a write of all three columns makes
// a row: no reset link is issued without one, and clearing one makes none, so
// the missing row stays visible (ref/AI_CONTEXT.md §30 says how to find it).
//
// password_version stays on `users`. It moves with the hash, in the same
// transaction, and a check that needs both reads them in ONE statement
// (personWithHash), so an old hash is never seen beside a new version.
//
// LOCK ORDER, everywhere: the users row first, then the user_secrets row.
// Every writer here takes the users row lock itself, as its first statement.
// All of them take the connection of a transaction (`conn`) and throw when
// they cannot write: the caller lets that undo the rest and fail the request.
'use strict';

const SECRET_COLUMNS = Object.freeze(['password_hash', 'reset_token', 'reset_expires']);

// An AI user (lib/userKind.js) has no credentials, whatever user_secrets holds:
// its hash is read as none, a reset link is never its own, and no password is stored for it.
const { isAi, notAiSql } = require('./userKind');

// ── reads ────────────────────────────────────────────────────────────────────

/** A user id as the app carries it — a number, or a JWT `sub` that arrived as digits — or null. Anything else matches nobody. */
function idOf(v) {
  if (Number.isInteger(v)) return v;
  return typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : null;
}

const COLUMN_RE = /^[a-z_]+$/;

/**
 * personWithHash(db, { user } | { username }, columns) → the row, or null:
 * the named `users` columns and password_hash, read together.
 * A person with no user_secrets row has password_hash null: they cannot sign in.
 * An AI user's is null whatever is stored (the join leaves its credentials out): every password check in the app reads it here.
 */
async function personWithHash(db, who, columns) {
  const by = Object.keys(who).join();
  if (by !== 'user' && by !== 'username') throw new Error('personWithHash: by { user } or { username }');
  if (!columns.length || !columns.every((c) => COLUMN_RE.test(c) && !SECRET_COLUMNS.includes(c))) throw new Error('personWithHash: names of users columns are required');
  const value = by === 'user' ? idOf(who.user) : who.username;
  if (value === null) return null;
  if (by === 'username' && typeof value !== 'string') throw new Error('personWithHash: a username is text');   // [0] would compare as a number
  const [rows] = await db.query(
    `SELECT ${columns.map((c) => `u.${c}`).join(', ')}, s.password_hash FROM users u LEFT JOIN user_secrets s ON s.user = u.user AND ${notAiSql('u')} WHERE u.${by} = ?`, [value]);
  return rows[0] || null;
}

const BY_TOKEN_SQL =
  `SELECT u.user, u.username FROM user_secrets s JOIN users u ON u.user = s.user WHERE s.reset_token = ? AND s.reset_expires > NOW() AND ${notAiSql('u')} LIMIT 1`;

/** Whose reset link is this, unexpired → { user, username } or null. */
async function personByResetToken(db, token) {
  if (typeof token !== 'string' || !token) throw new Error('personByResetToken: a token is text');
  const [rows] = await db.query(BY_TOKEN_SQL, [token]);
  return rows[0] || null;
}

const FLAGS_SQL =
  'SELECT user, (password_hash IS NOT NULL) AS has_hash, (reset_token IS NOT NULL AND reset_expires > NOW()) AS reset_pending FROM user_secrets';

/** Everyone's flags, never a value → Map(user → { has_hash, reset_pending }), booleans. */
async function credentialFlags(db) {
  const [rows] = await db.query(FLAGS_SQL);
  return new Map(rows.map((r) => [r.user, { has_hash: !!Number(r.has_hash), reset_pending: !!Number(r.reset_pending) }]));
}

// The reset links that would work right now (lib/accountMailScrub.js keeps them out of stored mail).
const LIVE_SQL = 'SELECT reset_token FROM user_secrets WHERE reset_token IS NOT NULL AND reset_expires > NOW()';

// ── writes ───────────────────────────────────────────────────────────────────

const LOCK_SQL = 'SELECT password_version FROM users WHERE user = ? FOR UPDATE';
// Asked under that lock, and only by a write that would STORE a password.
const KIND_SQL = 'SELECT user_type FROM users WHERE user = ?';
const HOLDS_SQL = 'SELECT user FROM user_secrets WHERE user = ? AND reset_token = ? AND reset_expires > NOW() FOR UPDATE';

/**
 * values: all three columns (the row is made if missing), or the link's two
 * (an existing row only). bump: this is another password (or none
 * any more) on an existing account — password_version + 1.
 * only: { version } | { resetToken } — what the caller's own check rested on,
 * tested again under the locks. → false: no such person, no row to put a link
 * on, it no longer holds, or the row is an AI user and this would store a
 * password; nothing written.
 */
async function write(conn, userId, values, { bump = false, only = {} } = {}) {
  if (!Number.isInteger(userId) || userId < 0) throw new Error('userSecrets: a user id is required');
  const [[person]] = await conn.query(LOCK_SQL, [userId]);
  if (!person) return false;
  if (only.version !== undefined && Number(person.password_version) !== only.version) return false;
  if (only.resetToken !== undefined) {
    if (typeof only.resetToken !== 'string' || !only.resetToken) throw new Error('userSecrets: a token is text');
    const [held] = await conn.query(HOLDS_SQL, [userId, only.resetToken]);
    if (!held.length) return false;
  }
  // No password is stored FOR an AI user; clearing what one somehow holds still works.
  // (A reset LINK is not asked about here: the request route's statements are as they
  // were. An AI user has no address to mail one to, and a link is never an AI user's
  // own: personByResetToken finds nobody, and the password it would set is refused here.)
  if (values.password_hash !== undefined && values.password_hash !== null) {
    const [kinds] = await conn.query(KIND_SQL, [userId]);
    if (Array.isArray(kinds) && isAi(kinds[0])) return false;
  }
  const cols = Object.keys(values);
  const vals = cols.map((c) => values[c]);
  if (SECRET_COLUMNS.every((c) => cols.includes(c))) {
    await conn.query(
      `INSERT INTO user_secrets (user, ${cols.join(', ')}) VALUES (?${', ?'.repeat(cols.length)}) ON DUPLICATE KEY UPDATE ${cols.map((c) => `${c} = VALUES(${c})`).join(', ')}`,
      [userId, ...vals]);
  } else {
    const [w] = await conn.query(`UPDATE user_secrets SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE user = ?`, [...vals, userId]);
    if (!w.affectedRows && values.reset_token !== null) {     // matched rows, not changed ones (mysql2)
      console.error(`[userSecrets] user ${userId} has no user_secrets row: no reset link was issued`);
      return false;
    }
  }
  if (bump) await conn.query('UPDATE users SET password_version = password_version + 1 WHERE user = ?', [userId]);
  return true;
}

const text = (v, what) => { if (typeof v !== 'string' || !v) throw new Error(`userSecrets: ${what} is required`); return v; };
const NO_LINK = Object.freeze({ reset_token: null, reset_expires: null });

/** The row of a person just created. hash: null = no password yet. */
async function createCredentials(conn, userId, hash) {
  if (!await write(conn, userId, { password_hash: hash === null ? null : text(hash, 'a hash'), ...NO_LINK })) throw new Error('userSecrets: no such person');
}

/** Another password: the hash, any reset link spent, password_version + 1. */
const setPasswordHash = (conn, userId, hash, only = {}) => write(conn, userId, { password_hash: text(hash, 'a hash'), ...NO_LINK }, { bump: true, only });

/** An account closed: no hash, no link, password_version + 1. */
const clearCredentials = (conn, userId) => write(conn, userId, { password_hash: null, ...NO_LINK }, { bump: true });

/** A reset link just made. expires: a Date. → false: this person has no credentials row; send nothing. */
const setResetLink = (conn, userId, token, expires) => write(conn, userId, { reset_token: text(token, 'a token'), reset_expires: expires });

/** Any reset link already mailed stops working. */
const clearResetLink = (conn, userId) => write(conn, userId, { ...NO_LINK });

module.exports = {
  personWithHash, personByResetToken, credentialFlags, LIVE_SQL,
  createCredentials, setPasswordHash, clearCredentials, setResetLink, clearResetLink,
  SECRET_COLUMNS,
};
