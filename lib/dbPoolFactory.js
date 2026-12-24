// lib/dbPoolFactory.js
//
/**
 * The pool factory (tenancy T8b): the ONE place a mysql2 pool on a tenant's
 * database is built. Three builders, one per role — the three are not alike:
 *
 *   buildMain(settings)      the promise pool + the transient-retry wrapper
 *                            on query / execute + a bound withTransaction
 *   buildReadonly(settings)  a bare promise pool (no retry wrapper, no
 *                            withTransaction), multipleStatements off,
 *                            big numbers as strings
 *   buildReport(settings)    the same shape as read-only, its own account
 *
 *   settings = { target, user, password, database, tag?, onConnectError? }
 *     target          lib/dbTarget.js's answer (roleTarget below)
 *     tag             what follows the role's name in this pool's own log
 *                     lines: '' for tenant 1 (the lines it always printed),
 *                     ' t<id>' for another tenant. Never an account name.
 *     onConnectError  optional observer: called with the error of every
 *                     connection the pool FAILED to hand out, which is then
 *                     passed on unchanged. lib/tenantDb.js passes it for a
 *                     tenant's pools (an access-denied account must alert);
 *                     the startup modules do not.
 *
 * WHO CALLS: startup/db.js, startup/dbReadonly.js and startup/dbReport.js —
 * each reads tenant 1's env and calls its builder ONCE, at load, exactly as
 * it built its pool before this file existed (tests/dbPools.capture.test.js
 * holds what each passed to mysql.createPool on the commit before) — and
 * lib/tenantDb.js, lazily, for a registry tenant's own account on its own
 * schema. Nobody else (tests/tenantSpine.sweep.test.js).
 *
 * No option is configurable: limits, idle policy, time zone and the rest are
 * the constants below, the same for every tenant. A builder logs no account
 * name and no password — a pool with a tag logs an error's code, never the
 * error (the engine's text names the account); the env-account lines (the development ping, the
 * report pool's boot line, the unset-account warnings) stay in the startup
 * modules. The password a builder is given lives on in mysql2's own pool
 * config — unavoidable: it reconnects with it.
 */
'use strict';

const mysql = require('mysql2');
const { dbTarget } = require('./dbTarget');
const { retryDecision } = require('./dbTransientRetry');
const { withTransaction } = require('./withTransaction');
const { unrefPoolIdleSweeper } = require('./unrefPoolIdleSweeper');

// ── Idle-connection policy ────────────────────────────────────────────────
// Sized for the server this pool ran against until 2026-10-13: SiteGround
// MySQL, wait_timeout = interactive_timeout = 60s (verified 2026-08-26), which
// closed ANY pooled socket that sat idle for 60s. The database is now Cloud SQL,
// wait_timeout 28800s (verified 2026-10-13), so 60s is no longer the bound —
// but the policy is kept: it costs one cheap socket handshake after 30s of
// quiet, and a server restart (weekly maintenance window, any flag change)
// kills every pooled socket whatever wait_timeout says. Two facts drive the
// numbers below:
//
//  1. enableKeepAlive does NOT protect against this. wait_timeout counts time
//     since the last *MySQL protocol command* on the connection; TCP keepalive
//     probes live below the protocol and mysqld never sees them. Keepalive only
//     guards against NAT / firewall idle drops.
//
//  2. mysql2 only arms its idle recycler when maxIdle < connectionLimit. From
//     mysql2/lib/base/pool.js (BasePool constructor):
//         if (this.config.maxIdle < this.config.connectionLimit) {
//           this._removeIdleTimeoutConnections();
//         }
//     maxIdle DEFAULTS to connectionLimit, so the sweeper is off by default and
//     `idleTimeout` is inert. MAX_IDLE must stay STRICTLY BELOW CONNECTION_LIMIT
//     or every setting in this block silently stops working.
//
// Symptom when this is wrong: intermittent 500 with
//   "Connection lost: The server closed the connection." (PROTOCOL_CONNECTION_LOST)
// on any request that reaches the socket in the same instant the server is
// tearing it down. Observed 2026-08-25 22:11:09 UTC on GET /executions.
//
// Cost of the fix: after ~30s of quiet the pool drains to zero, so the first
// request of a burst pays one connection handshake (a public-internet TCP
// round trip then; a local Unix socket on Cloud Run now). That is strictly
// cheaper than a 500.
//
// Cloud Run caveat: with request-only CPU allocation, JS timers stall while an
// instance is idle-throttled, so the sweeper only runs while traffic flows. At
// wake-up after a long quiet stretch every free socket is already dead no
// matter what the client config says; the transient-retry wrapper below is the
// guard for that path (dead sockets self-evict on their 'close' events as soon
// as the event loop resumes) — for READS and for statements the closed socket
// never sent. A WRITE that meets a coded socket error is handed back as a 500
// since S6d-3 (2026-11-30): it may have been applied, and a re-run would apply
// it twice. That availability cost is the decision (the idempotency claim then
// fails closed, lib/requestIdempotency.js). The sweeper eliminates the race
// during active traffic — which is where the observed failure occurred.
const CONNECTION_LIMIT = 10;
const MAX_IDLE         = 8;       // MUST be < CONNECTION_LIMIT — arms the sweeper
const IDLE_TIMEOUT_MS  = 30_000;  // MUST be well under server wait_timeout (sized for 60s; see above)

// The read-only and report pools: deliberately small — interactive use (a
// person, a session key, a report), not app traffic. maxIdle MUST be <
// connectionLimit here too, or mysql2 never arms its idle recycler.
const SMALL_CONNECTION_LIMIT = 3;
const SMALL_MAX_IDLE         = 2;

/**
 * Where a role's pool connects — the env its startup module always read, in
 * one place so a tenant's pool of that role goes where tenant 1's does:
 *   main      INSTANCE_CONNECTION_NAME, else host (no port: mysql2's default)
 *   readonly  …_RO → main instance, else host_ro → host, port_ro → port → 3306
 *   report    …_REPORT → _RO → main instance, else host_report → host_ro →
 *             host, port_report → port_ro → port → 3306
 * A set instance name is a Cloud SQL Unix socket and host / port are ignored
 * (lib/dbTarget.js). → { config, label, socket, warning }
 */
function roleTarget(role, env = process.env) {
  if (role === 'main') {
    // Connection target: Cloud SQL Unix socket when INSTANCE_CONNECTION_NAME is set
    // (production), host TCP otherwise (a developer machine, through the Cloud SQL
    // Auth Proxy on 127.0.0.1 — ref/INFRA_GCP.md §10). See lib/dbTarget.js.
    return dbTarget({ instance: env.INSTANCE_CONNECTION_NAME, host: env.host });
  }
  if (role === 'readonly') {
    return dbTarget({
      instance: env.INSTANCE_CONNECTION_NAME_RO || env.INSTANCE_CONNECTION_NAME,
      host:     env.host_ro     || env.host,
      port:     env.port_ro     || env.port || 3306,
    });
  }
  if (role === 'report') {
    return dbTarget({
      instance: env.INSTANCE_CONNECTION_NAME_REPORT || env.INSTANCE_CONNECTION_NAME_RO || env.INSTANCE_CONNECTION_NAME,
      host: env.host_report || env.host_ro || env.host,
      port: env.port_report || env.port_ro || env.port || 3306,
    });
  }
  throw new TypeError('dbPoolFactory.roleTarget: role must be main, readonly or report');
}

/** Pass every failed hand-out to `fn`, then on to the caller unchanged. query, execute, the promise pool's getConnection and withTransaction all go through the core pool's getConnection. */
function observeConnectErrors(pool, fn) {
  if (typeof fn !== 'function') return;
  const raw = pool.getConnection;
  if (typeof raw !== 'function') return;
  pool.getConnection = function getConnectionObserved(cb) {
    return raw.call(pool, (err, conn) => {
      if (err) { try { fn(err); } catch (_) { /* an observer never changes the outcome */ } }
      return cb(err, conn);
    });
  };
}

/** The main pool of one tenant. See the header. */
function buildMain({ target, user, password, database, tag = '', onConnectError } = {}) {
  const pool = mysql.createPool({
    ...target.config,
    user,
    password,
    database,
    timezone: "Z",
    connectionLimit: CONNECTION_LIMIT,
    waitForConnections: true,
    queueLimit: 0,

    // TCP keepalive — guards NAT / firewall idle drops only (see note 1 above)
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,   // 10s, not 0 (0 = OS default = 2h on macOS)

    // Proactively recycle idle pool members before wait_timeout can reap them
    maxIdle: MAX_IDLE,
    idleTimeout: IDLE_TIMEOUT_MS,
  });

  // Guard: mysql2 arms the sweeper once, in the Pool constructor, and never
  // re-checks. If a future edit pushes maxIdle up to connectionLimit the
  // recycling stops silently and the intermittent PROTOCOL_CONNECTION_LOST 500s
  // come back. Private field, so probe defensively — never fail boot over it.
  try {
    if (!pool._removeIdleTimeoutConnectionsTimer) {
      console.error(
        `[db${tag}] idle-connection sweeper NOT armed (maxIdle must be < connectionLimit). ` +
        "Pooled sockets will be reaped by MySQL wait_timeout instead — expect " +
        "intermittent PROTOCOL_CONNECTION_LOST 500s."
      );
    }
  } catch (_) { /* upstream shape changed; not worth failing boot */ }

  // The armed sweeper is a self-rearming 1s timer mysql2 never unref()s — on its
  // own it would hold Jest workers / one-shot scripts open. See the helper.
  unrefPoolIdleSweeper(pool);

  pool.on("error", err => {
    if (tag) console.error(`MySQL pool error${tag}:`, err && err.code);   // another tenant's pool: the code, never the engine's text
    else console.error(`MySQL pool error${tag}:`, err);
  });
  observeConnectErrors(pool, onConnectError);

  // --- transient-retry wrapper ---
  // Exactly one retry for the narrow "dead socket handed out by pool" race, and
  // ONLY when re-running cannot double a write: the predicate and the decision
  // live in lib/dbTransientRetry.js (unit-tested there). A statement rejected
  // because the connection was ALREADY closed never reached the server and is
  // always re-run; a coded socket error (EPIPE / ECONNRESET / ETIMEDOUT /
  // PROTOCOL_CONNECTION_LOST / PROTOCOL_SEQUENCE_TIMEOUT) can follow a write the
  // server applied, so after one of those only a READ is re-run — a write is
  // handed back to the caller as the error (Casey v2 S6d-3, 2026-11-30: an
  // INSERT whose acknowledgement was lost used to run twice here, and the
  // idempotency claim guarding it was released on the same error). Not a
  // general retry loop — we don't want to mask real bugs.
  const promisePool = pool.promise();
  const rawQuery   = promisePool.query.bind(promisePool);
  const rawExecute = promisePool.execute.bind(promisePool);

  function retryOnce(raw, args, err) {
    const d = retryDecision(err, args[0]);
    if (d.retry) {
      console.warn(`[db${tag}] transient ${err.code || "closed-state"} (${d.reason}) — retrying once`);
      return raw(...args);
    }
    if (d.reason === "ambiguous-write") {
      console.warn(`[db${tag}] transient ${err.code} on a write — NOT retried (the statement may have been applied); the caller decides`);
    }
    throw err;
  }

  promisePool.query = async function (...args) {
    try {
      return await rawQuery(...args);
    } catch (err) {
      return retryOnce(rawQuery, args, err);
    }
  };

  promisePool.execute = async function (...args) {
    try {
      return await rawExecute(...args);
    } catch (err) {
      return retryOnce(rawExecute, args, err);
    }
  };

  // Transaction helper, surfaced on the pool so every caller (req.db is this
  // tenant's pool) can do `db.withTransaction(async (conn) => { ... })` with no
  // import. Implementation lives in lib/withTransaction.js (dependency-free,
  // unit-testable); this is just a thin bound convenience method. The standalone
  // withTransaction(db, fn, opts) is still exported from there for scripts/tests.
  promisePool.withTransaction = (fn, opts) => withTransaction(promisePool, fn, opts);

  return promisePool;
}

/** The option set the read-only and report pools share. */
function buildSmall({ target, user, password, database, tag, onConnectError }, name, errorLine) {
  const pool = mysql.createPool({
    ...target.config,
    user,
    password,
    database,
    timezone: "Z",
    connectionLimit: SMALL_CONNECTION_LIMIT,
    waitForConnections: true,
    queueLimit: 0,

    // Explicit safety: no batching, no implicit file ops.
    multipleStatements: false,

    // Return BIGINT and DECIMAL columns as strings so JSON.stringify
    // doesn't choke. JSON columns come through as parsed objects (mysql2
    // default).
    supportBigNumbers: true,
    bigNumberStrings: true,

    // TCP keepalive guards NAT / firewall idle drops only — it does NOT stop
    // MySQL's wait_timeout, which counts idle time at the protocol layer.
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,

    // maxIdle MUST be < connectionLimit or mysql2 never arms its idle recycler
    // and idleTimeout is inert — see the long note above. Sized for a 60s
    // server wait_timeout (the previous host); kept on Cloud SQL, where it is
    // merely conservative.
    maxIdle: SMALL_MAX_IDLE,
    idleTimeout: IDLE_TIMEOUT_MS,
  });

  // Same guard as the main pool — the sweeper is armed once, in the constructor.
  try {
    if (!pool._removeIdleTimeoutConnectionsTimer) {
      console.error(`[${name}] idle-connection sweeper NOT armed (maxIdle must be < connectionLimit).`);
    }
  } catch (_) { /* upstream shape changed; not worth failing boot */ }

  // Keep the sweeper's self-rearming timer from holding test/script processes
  // open — see lib/unrefPoolIdleSweeper.js.
  unrefPoolIdleSweeper(pool);

  pool.on("error", (err) => {
    if (tag) console.error(errorLine, err && err.code);   // another tenant's pool: the code, never the engine's text
    else console.error(errorLine, err);
  });
  observeConnectErrors(pool, onConnectError);

  return pool.promise();
}

/** The read-only pool of one tenant: a bare promise pool. See the header. */
function buildReadonly(settings = {}) {
  const tag = settings.tag || '';
  return buildSmall(settings, `dbReadonly${tag}`, `MySQL RO pool error${tag}:`);
}

/** The report pool of one tenant: a bare promise pool on the least-privilege account. See the header. */
function buildReport(settings = {}) {
  const tag = settings.tag || '';
  return buildSmall(settings, `dbReport${tag}`, `MySQL report pool error${tag}:`);
}

module.exports = Object.freeze({
  buildMain, buildReadonly, buildReport, roleTarget,
  LIMITS: Object.freeze({ main: CONNECTION_LIMIT, readonly: SMALL_CONNECTION_LIMIT, report: SMALL_CONNECTION_LIMIT }),
});
