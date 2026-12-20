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
 * ROLLOUT OVERLAP. For the minute or two a deploy runs two revisions, the
 * old one takes the BARE name and the new one the suffixed name: they do not
 * exclude each other. Sites where that loss does real damage (a duplicate
 * enrollment, a double-booked slot, a doubled pipeline advance, two token
 * refreshes racing a rotating refresh token) pass
 * `alsoBare: ROLLOUT_ALSO_BARE` to acquire(): the suffixed name first, then
 * the bare one on the same connection; released in reverse; a bare name not
 * granted releases the suffixed one at once and the site answers its
 * ordinary busy answer. ROLLOUT_ALSO_BARE and every `alsoBare` option are
 * deleted in the slice after T5 (ref/AI_CONTEXT.md §40).
 */
'use strict';

const crypto = require('crypto');

const MAX_NAME_CHARS = 64;   // MySQL's limit on a user-level lock name
const SEP = ':';
const HASH_PREFIX = '#';

/** T5 rollout overlap: the double-take sites also take the bare name. Delete in the next slice. */
const ROLLOUT_ALSO_BARE = true;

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

// The bare (pre-T5) name, for the rollout double take only.
const bareGetSql = (alias) => `SELECT GET_LOCK(?, ?) AS ${checkAlias(alias)}`;
const BARE_RELEASE_SQL = 'SELECT RELEASE_LOCK(?)';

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
async function _releaseChecked(conn, sql, params, base, which) {
  const [rows] = await conn.query(sql, params);
  const v = answerOf(rows);
  if (!isGranted(v)) {
    const err = new Error(`dbLock: RELEASE_LOCK of the ${which} name for ${base} answered ${v === undefined ? 'nothing' : v}, not 1`);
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
  await _releaseChecked(conn, RELEASE_SQL, nameParams(base), base, 'suffixed');
}

/**
 * Take the lock for `base` on ONE connection `conn` (a pinned pool connection
 * or a transaction's connection — never a pool, whose statements hop sessions).
 *
 * Returns { granted, value, held, base }: `value` is the GET_LOCK answer
 * that decided (1, 0 on a timeout, NULL on an error/kill), `held` the names
 * this connection now holds, for release(). A refusal holds nothing.
 *
 * With alsoBare, a bare name not granted (or a bare GET that throws) first
 * releases the suffixed name. Should that release itself throw, the error
 * that leaves acquire() carries `dbLockMayBeHeld = true`: the connection may
 * still hold the suffixed name, and a site that discards connections whose
 * release failed discards this one too. A release answering anything but 1
 * counts as failed here as well.
 */
async function acquire(conn, base, waitSeconds, { alias = 'got', alsoBare = false } = {}) {
  const params = nameParams(base);
  checkAlias(alias);
  const lock = { base, granted: false, value: undefined, held: [] };
  const [[row]] = await conn.query(getLockSql(alias), [...params, waitSeconds]);
  lock.value = row ? row[alias] : undefined;
  if (!isGranted(lock.value)) return lock;
  lock.held.push('suffixed');
  if (alsoBare) {
    let bareValue;
    try {
      const [[bareRow]] = await conn.query(bareGetSql(alias), [base, waitSeconds]);
      bareValue = bareRow ? bareRow[alias] : undefined;
    } catch (err) {
      await _dropSuffixed(conn, lock, err);
      throw err;
    }
    if (!isGranted(bareValue)) {
      await _dropSuffixed(conn, lock, null);
      lock.value = bareValue;
      return lock;
    }
    lock.held.push('bare');
  }
  lock.granted = true;
  return lock;
}

async function _dropSuffixed(conn, lock, original) {
  try {
    await _releaseChecked(conn, RELEASE_SQL, nameParams(lock.base), lock.base, 'suffixed');
    lock.held = [];
  } catch (releaseErr) {
    const err = original || releaseErr;
    err.dbLockMayBeHeld = true;
    throw err;
  }
}

/**
 * Release what acquire() took, in reverse (bare first, then suffixed), on the
 * same connection. Every release is attempted; the first error is thrown
 * after the last attempt, so the site keeps its own release-failure handling.
 * A RELEASE_LOCK answering anything but 1 is such an error: 0 (another
 * session holds the name) or NULL (nobody does) means the lock this
 * connection was given back for is not what release() believed — it is never
 * silently treated as released. Only names acquire() granted are in `held`,
 * so a release is never attempted for a GET that was refused.
 */
async function release(conn, lock) {
  if (!lock || !lock.held.length) return;
  let first = null;
  for (const which of [...lock.held].reverse()) {
    try {
      if (which === 'bare') await _releaseChecked(conn, BARE_RELEASE_SQL, [lock.base], lock.base, 'bare');
      else await _releaseChecked(conn, RELEASE_SQL, nameParams(lock.base), lock.base, 'suffixed');
    } catch (err) {
      if (!first) first = err;
    }
  }
  lock.held = [];
  if (first) throw first;
}

module.exports = {
  MAX_NAME_CHARS,
  HASH_PREFIX,
  ROLLOUT_ALSO_BARE,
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
