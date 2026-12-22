// lib/dbLock.js
//
/**
 * MySQL named locks, per database (Tenancy P0, T5).
 *
 * GET_LOCK names are global to the SERVER, not to a schema: two tenants'
 * databases on one Cloud SQL instance would share every bare name — tenant
 * B's booking waiting on tenant A's, two tenants' token refreshes and
 * reconciles excluding each other. Every lock the app takes is therefore
 * named `<base>:<schema>`, where <schema> is DATABASE() evaluated IN SQL on
 * the very connection that takes the lock — never a tenant object, the
 * ambient or a config value — so a lock cannot name the wrong database
 * whatever context the code runs in. This module owns that expression and
 * the length rule; no site concatenates a lock name by hand
 * (tests/dbLock.sweep.test.js).
 *
 * LENGTH. MySQL refuses a lock name over 64 characters. A name that fits is
 * used as is (readable in performance_schema.metadata_locks); one that does
 * not becomes '#' + the first 63 hex characters of SHA-256 over the WHOLE
 * name, schema included. Hashing happens in the same SQL expression, so the
 * schema in the hashed input is the lock connection's own. Two different
 * names never collapse into one: a hashed name starts with '#', and a base
 * may not (refused here), so a hashed name never equals a plain one; two
 * hashed names are equal only on a 252-bit SHA-256 prefix collision. No
 * truncation.
 *
 * NO SCHEMA. A connection without a default database has DATABASE() NULL;
 * the expression is then NULL and GET_LOCK(NULL, …) is an error — the lock
 * fails closed, it never falls back to a bare name.
 *
 * ONE NAME PER LOCK. No app site (lib/ routes/ services/ startup/) takes a
 * bare (unsuffixed) name, and this module cannot send one: a bare name is the
 * one lock two tenants' databases on the same server would share
 * (tests/dbLock.sweep.test.js). Operator scripts under scripts/ are outside
 * this rule and outside that sweep (the front-door scripts take server-wide
 * names on purpose).
 */
'use strict';

const crypto = require('crypto');

const MAX_NAME_CHARS = 64;   // MySQL's limit on a user-level lock name
const SEP = ':';
const HASH_PREFIX = '#';

function checkBase(base) {
  if (typeof base !== 'string' || base === '') throw new TypeError('dbLock: a lock base must be a non-empty string');
  if (base.includes('\0')) throw new TypeError('dbLock: a lock base cannot contain a NUL character');
  if (base.startsWith(HASH_PREFIX)) {
    throw new TypeError(`dbLock: a lock base cannot start with '${HASH_PREFIX}' (reserved for hashed names)`);
  }
  return base;
}

/** The name expression over `b` — a bound placeholder or a quoted literal. */
function nameSqlOver(b) {
  const full = `CONCAT(${b}, '${SEP}', DATABASE())`;
  return `IF(CHAR_LENGTH(${full}) <= ${MAX_NAME_CHARS}, ${full}, ` +
    `CONCAT('${HASH_PREFIX}', LEFT(SHA2(${full}, 256), ${MAX_NAME_CHARS - 1})))`;
}

/** The lock-name expression; bind nameParams(base) — the base three times. */
const NAME_SQL = nameSqlOver('?');

function nameParams(base) {
  checkBase(base);
  return [base, base, base];
}

const LITERAL_BASE = /^[A-Za-z0-9_.-]+$/;

/**
 * The same expression with a CONSTANT base inlined as a SQL literal, for the
 * sites whose lock helper interpolates an expression without parameters
 * (commsArchiveCommon.acquireLock, mailboxIngestService.acquireLock).
 */
function literalExpr(base) {
  checkBase(base);
  if (!LITERAL_BASE.test(base)) throw new TypeError(`dbLock: a literal base must match ${LITERAL_BASE}`);
  return nameSqlOver(`'${base}'`);
}

/**
 * What NAME_SQL evaluates to for (base, schema) — for tests and logs. Pinned
 * equal to the SQL on a real engine by tests/dbLock.mysql.test.js. A missing
 * schema throws, as the SQL fails closed.
 */
function lockName(base, schema) {
  checkBase(base);
  if (typeof schema !== 'string' || schema === '') throw new TypeError('dbLock: no schema — the lock fails closed');
  const full = base + SEP + schema;
  if ([...full].length <= MAX_NAME_CHARS) return full;        // CHAR_LENGTH counts characters
  return HASH_PREFIX + crypto.createHash('sha256').update(full, 'utf8').digest('hex').slice(0, MAX_NAME_CHARS - 1);
}

const ALIAS = /^[A-Za-z_][A-Za-z0-9_]*$/;
function checkAlias(alias) {
  if (!ALIAS.test(alias)) throw new TypeError(`dbLock: bad column alias ${alias}`);
  return alias;
}

/** SELECT GET_LOCK(<name>, ?) AS <alias> — bind [...nameParams(base), waitSeconds]. */
function getLockSql(alias = 'got') {
  return `SELECT GET_LOCK(${NAME_SQL}, ?) AS ${checkAlias(alias)}`;
}

/** SELECT RELEASE_LOCK(<name>) — bind nameParams(base). */
const RELEASE_SQL = `SELECT RELEASE_LOCK(${NAME_SQL})`;

const isGranted = (v) => v != null && Number(v) === 1;

/** The first column of the first row of a SELECT — the lock function's answer. */
function answerOf(rows) {
  const row = Array.isArray(rows) ? rows[0] : undefined;
  return row && typeof row === 'object' ? Object.values(row)[0] : undefined;
}

/**
 * One RELEASE_LOCK whose answer is checked: anything but 1 is a failure — 0
 * means another session holds the name, NULL that nobody does. Either way
 * this connection did not release a lock it believed it held, so the site's
 * release-failure policy applies (code DB_LOCK_NOT_RELEASED).
 */
async function _releaseChecked(conn, base) {
  const [rows] = await conn.query(RELEASE_SQL, nameParams(base));
  const v = answerOf(rows);
  if (!isGranted(v)) {
    const err = new Error(`dbLock: RELEASE_LOCK of the suffixed name for ${base} answered ${v === undefined ? 'nothing' : v}, not 1`);
    err.code = 'DB_LOCK_NOT_RELEASED';
    err.dbLockAnswer = v;
    throw err;
  }
}

/**
 * Release the per-database name for `base` on `conn` — for the single-take
 * sites that take it with getLockSql(). Throws unless RELEASE_LOCK answers 1.
 */
async function releaseName(conn, base) {
  await _releaseChecked(conn, base);
}

/**
 * Take the lock for `base` on ONE connection `conn` (a pinned pool connection
 * or a transaction's connection — never a pool, whose statements hop sessions).
 *
 * Returns { granted, value, held, base }: `value` is the GET_LOCK answer
 * (1, 0 on a timeout, NULL on an error/kill), `held` what this connection
 * now holds, for release() — ['suffixed'] when granted, [] when refused. A
 * refusal holds nothing — an answered 0 or NULL is the ordinary busy /
 * fail-closed answer and carries no flag.
 *
 * A GET_LOCK that THROWS is ambiguous: the statement may have been applied on
 * a connection that is still alive (a query timeout, a lost acknowledgement).
 * The error leaves acquire() carrying `dbLockMayBeHeld = true`, and a site
 * that discards connections whose release failed discards this one too:
 * booking and manage destroy it; enrollment and the OAuth refresh destroy
 * only a connection THEY pinned from a pool — one handed in by the caller is
 * left to the caller. A refused
 * base, alias or option throws before anything is sent and carries no flag.
 *
 * The ONE option is `alias` (the answer column's name). Any other key is a
 * TypeError: an option this function does not know is a lock the caller
 * believes it asked for and did not get — never silently ignored.
 */
async function acquire(conn, base, waitSeconds, opts = {}) {
  const unknown = Object.keys(opts).filter((k) => k !== 'alias');
  if (unknown.length) throw new TypeError(`dbLock.acquire: unknown option ${unknown.join(', ')} (the only option is alias)`);
  const { alias = 'got' } = opts;
  const params = nameParams(base);
  checkAlias(alias);
  const lock = { base, granted: false, value: undefined, held: [] };
  const sql = getLockSql(alias);
  let row;
  try {
    [[row]] = await conn.query(sql, [...params, waitSeconds]);
  } catch (err) {
    if (err && typeof err === 'object') err.dbLockMayBeHeld = true;
    throw err;
  }
  lock.value = row ? row[alias] : undefined;
  if (!isGranted(lock.value)) return lock;
  lock.held.push('suffixed');
  lock.granted = true;
  return lock;
}

/**
 * Release what acquire() took, on the same connection. The error of a failed
 * release is thrown, so the site keeps its own release-failure handling. A
 * RELEASE_LOCK answering anything but 1 is such an error: 0 (another session
 * holds the name) or NULL (nobody does) means the lock this connection was
 * given back for is not what release() believed — it is never silently
 * treated as released. `held` is emptied either way: a second release() of
 * the same lock sends nothing. A lock acquire() refused holds nothing, so no
 * release is attempted for it.
 */
async function release(conn, lock) {
  if (!lock || !lock.held.length) return;
  lock.held = [];
  await _releaseChecked(conn, lock.base);
}

module.exports = {
  MAX_NAME_CHARS,
  HASH_PREFIX,
  NAME_SQL,
  RELEASE_SQL,
  nameParams,
  literalExpr,
  lockName,
  getLockSql,
  acquire,
  release,
  releaseName,
};
