// startup/dbMaster.js
//
/**
 * The control-plane pool (tenancy T8a): a small read pool on `yc_master`, the
 * database that says which tenants exist. Required by lib/tenantRegistry.js
 * ALONE (tests/tenantSpine.sweep.test.js), lazily, and only when the switch is
 * set — with MASTER_DATABASE unset this file is never loaded, so no pool, no
 * socket and no log line exist.
 *
 *   MASTER_DATABASE      the schema name (the switch)
 *   MASTER_DB_USER       a narrow account: SELECT on that schema, nothing else
 *   MASTER_DB_PASSWORD
 *
 * The TARGET (Cloud SQL socket, or host TCP) is the main pool's own
 * (lib/dbTarget.js, env INSTANCE_CONNECTION_NAME / host): one server, no
 * fourth target. A switch that is set without its account throws at load
 * (code MASTER_DB_ACCOUNT_MISSING) — the registry's boot then fails and the
 * process exits without serving.
 *
 * Reads only, one short read-only transaction a minute on one connection,
 * kept open between reloads (IDLE_TIMEOUT_MS): no transient-retry wrapper and
 * no withTransaction (the loader tries a transient failure once more itself
 * and keeps its last good registry on any failure).
 * It holds no tenant's data. The loader alone requires this file; the
 * platform operator's read-only Tenants routes (routes/admin.platform.js)
 * reach the pool through tenantRegistry.masterDb().
 */
'use strict';

const mysql = require('mysql2');

const CONNECTION_LIMIT = 2;
const MAX_IDLE = 1;                 // < CONNECTION_LIMIT, or mysql2 never arms its idle sweeper (startup/db.js)
// LONGER than the registry's reload interval (lib/tenantRegistry.js TTL_MS, a
// minute), so the one connection is still there for the next reload. At 30 s
// mysql2's sweeper (lib/base/pool.js _removeIdleTimeoutConnections: a free
// connection whose lastActiveTime, set at release, is older than idleTimeout
// is destroyed) closed it between every two reloads, so each reload dialled
// and logged in again, and on Cloud Run, where the CPU is throttled between
// requests, that dial sometimes outlasted the load's bound: five
// tenant_registry_load_failed warnings in a day (2026-12-29), each healed by
// the next reload. Five minutes rides over a reload that failed twice.
// tests/dbMaster.test.js holds it against the loader's own numbers; a literal
// here because this file is loaded alone, by the loader, lazily.
const IDLE_TIMEOUT_MS = 5 * 60_000;

const database = String(process.env.MASTER_DATABASE || '').trim();
const user = String(process.env.MASTER_DB_USER || '').trim();
const password = process.env.MASTER_DB_PASSWORD;
// Both throws carry a CODE: the registry's boot log prints codes only, never an
// error's text and never an env value (lib/tenantRegistry.js boot()).
if (!database) {
  throw Object.assign(new Error('[dbMaster] MASTER_DATABASE is not set — this module is loaded only when it is'), { code: 'MASTER_DB_SWITCH_MISSING' });
}
if (!user || password === undefined || password === '') {
  throw Object.assign(new Error('[dbMaster] MASTER_DATABASE is set but MASTER_DB_USER / MASTER_DB_PASSWORD are not'), { code: 'MASTER_DB_ACCOUNT_MISSING' });
}

const target = require('../lib/dbTarget').dbTarget({
  instance: process.env.INSTANCE_CONNECTION_NAME,
  host: process.env.host,
});
if (target.warning) console.error(`[dbMaster] ${target.warning}`);

const pool = mysql.createPool({
  ...target.config,
  user,
  password,
  database,
  timezone: 'Z',
  connectionLimit: CONNECTION_LIMIT,
  waitForConnections: true,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10_000,
  maxIdle: MAX_IDLE,
  idleTimeout: IDLE_TIMEOUT_MS,
});
require('../lib/unrefPoolIdleSweeper').unrefPoolIdleSweeper(pool);
pool.on('error', (err) => {
  console.error('[dbMaster] pool error:', err && err.code);
});

module.exports = pool.promise();
