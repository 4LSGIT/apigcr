// lib/tenantDb.js
//
/**
 * A database handle, asked for BY TENANT (tenancy P0, slices T1–T2 —
 * ref/plans.md "YC 3.0 — Tenancy plan", invariant 4: no connection is created
 * outside the tenant DB module, and it takes a tenant object from the
 * registry, never a client-supplied hostname, slug or database name).
 *
 *   getDb(tenant)        the main pool            (startup/db)
 *   getRoDb(tenant)      the read-only pool       (startup/dbReadonly)
 *   getReportDb(tenant)  the report / Casey pool  (startup/dbReport)
 *
 * Each throws for anything lib/tenant.isTenant rejects — a string, a plain
 * object, null. The getters are SYNCHRONOUS and never read the ambient: the
 * tenant is their argument.
 *
 * THE IMPLICIT TENANT (tenant 1) gets the EXISTING singleton of its startup/
 * module: the same object, built once at load from the service's environment,
 * so the transient-retry wrappers and the bound withTransaction are the ones
 * every caller already has (and, with no report account in the environment,
 * its report pool IS its read-only pool — that fallback is tenant 1's alone).
 * The startup modules are required lazily (inside the function): requiring
 * this file opens no pool and loads nothing. No credential row is ever used
 * for tenant 1.
 *
 * ANY OTHER REGISTRY TENANT (T8b) gets three pools of ITS OWN — its own MySQL
 * account per role, on its own schema — built by lib/dbPoolFactory.js the
 * first time that (tenant, role) is asked for, and the same object on every
 * later ask:
 *   database   tenant.record(t).dbName — the registry's, never a caller's
 *   account    yc_master.tenant_credentials (role app | ro | report), which
 *              lib/tenantRegistry.js reads with every load and hands here
 *              through claimCredentials() — a port given ONCE, at the
 *              loader's module load. The password is stored encrypted
 *              (lib/masterCredentials.js) and decrypted HERE, at the moment
 *              the pool is opened; the plain text exists only in mysql2's
 *              own pool config, which needs it to reconnect.
 *   where      each role connects where tenant 1's SAME role does
 *              (dbPoolFactory.roleTarget: the instance / host / port env of
 *              that role), with the same limits and options.
 * "Opens no pool at boot" means: this module and the loader open nothing by
 * themselves. The per-tenant boot steps the loader runs for an added tenant
 * (server.js, startup/init.js) ask for its main pool, which opens it then.
 *
 * NO DATABASE is a throw, code TENANT_DB_UNAVAILABLE, with `reason`,
 * `tenantId` and `role` — never a fallback to another tenant's pool, and
 * never to another role's account (a tenant with no report account has NO
 * report pool):
 *   not_live          the tenant's row is gone, back to 'provisioning', or
 *                     set aside by the loader
 *   no_credentials    no credential row for this tenant and role
 *   no_key            rows exist but the service holds no MASTER_CREDENTIALS_KEY
 *   bad_credentials   the row is unusable (role / username / value shape —
 *                     the loader alerted) or does not decrypt (alerted here,
 *                     once per row as stored)
 * A WRONG PASSWORD is not known until the first connection: the engine's
 * error reaches the caller unchanged, and the first access-denied
 * (ER_ACCESS_DENIED_ERROR, ER_DBACCESS_DENIED_ERROR) of a (tenant, role)
 * raises one error alert — code, tenant id and role only — and no second one
 * until that role's pool is retired (a rotation arms it again).
 *
 * ROTATION AND LEAVING. When a load brings a changed username, ciphertext or
 * database name for an open pool, or the tenant is no longer live, the pool
 * is RETIRED at once — the next ask opens a new one (or throws). A retired
 * pool is never ended before RETIRE_MIN_MS, idle or not: a caller that took
 * the handle just before may be between two statements, or before its first,
 * with nothing checked out. After that it is ended when it has no connection
 * checked out and nothing queued, polled every RETIRE_POLL_MS on an unref'd
 * timer; at RETIRE_CAP_MS it is ended regardless, with one warning alert when
 * it was still busy (or could not be read). mysql2's end() lets a statement already
 * running finish, but the next statement on a checked-out connection fails
 * ("connection is in closed state") and an open transaction is rolled back
 * (measured on MySQL 8.4, mysql2 3.24). "None checked out" is read from
 * mysql2's private fields — pool._allConnections.length ===
 * pool._freeConnections.length and pool._connectionQueue.length === 0 —
 * probed defensively: if they cannot be read the pool waits for the cap.
 * THE RULE THIS RESTS ON (T8c inherits it): no code keeps a non-implicit
 * tenant's handle beyond one unit of work. A handle kept across a rotation
 * keeps working for at least RETIRE_MIN_MS and at most RETIRE_CAP_MS — the
 * pool is ended at the first moment in between at which it is idle — and
 * then answers "Pool is closed."
 *
 * A LOAD WHOSE CREDENTIALS CANNOT BE INSTALLED (install() threw while it
 * built the new set) changes nothing: the last installed set and every open
 * pool stay, and one error alert is raised — code and the number of tenants
 * in the load — and not again until an install has succeeded.
 *
 * One handle is never handed out for two tenants: a getter that would do so
 * throws (TENANT_DB_HANDLE_SHARED) instead.
 *
 *   tenantOf(handle)     the registry tenant a handle was handed out FOR,
 *                        else null
 *
 * A WeakMap filled when one of the three getters returns a pool. Null for
 * anything this module did not hand out — a test fake, a transaction
 * connection, a pool somebody required from startup/ directly. No structural
 * guess and no fallback: a handle is KNOWN only once a getter has returned
 * it. In production that is at load: server.js asks lib/platformDb for the
 * main pool before it mounts anything, and no other module requires a pool
 * (tests/tenantSpine.sweep.test.js), so there is no second door through
 * which the same object could be reached unknown.
 *
 *   tenantFor(handle, what, { tenant, strict, caller, from })
 *                        the tenant a piece of code holding `handle` is
 *                        working for — the ONE answer to "whose cache entry is
 *                        this" for every process-wide cache that is handed a
 *                        db (T4). In order:
 *     1. `tenant`, when the caller has one to name (a route: its request's). It
 *        must be a registry tenant (TypeError otherwise — never a look-alike;
 *        only undefined and null mean "none named": 0, false and '' are bad
 *        names, not absent ones).
 *     2. the tenant `handle` was handed out for (tenantOf).
 *     3. the ambient tenant (lib/tenant current()).
 *     Any two of those known and DIFFERENT → throw TENANT_MISMATCH naming
 *     both: the entry would be filed under one tenant and read on another's
 *     handle.
 *     4. none of them — a transaction connection or a test's fake db, outside
 *        any tenant.run: lib/tenant currentOrOnly(), i.e. the registry's ONLY
 *        tenant while it holds exactly one (counted per call site under the
 *        hint `tenantFor:<what>`, like the config caches' bare reads), and a
 *        throw (NO_TENANT) once it holds two. It never picks a tenant.
 *        `strict: true` skips the one-tenant answer: NO_TENANT whenever
 *        nothing names the tenant (services/reportService.js, which never had
 *        that answer).
 *   `caller` (optional) is the cache's own public function, when the call is
 *   made from it synchronously: the no-ambient tally then lists whoever
 *   called THAT — the code that lacked the ambient — instead of the cache.
 *   `from` (optional, instead of `caller`) is the cache's own file path
 *   (`__filename`), for a cache whose call sits under several public
 *   functions: every frame of that file is skipped.
 *   `what` names the caller in the error and the tally (a short string).
 *
 *   docBucketFor(handle, what)
 *                        the NAME of the document bucket of the tenant code
 *                        holding `handle` is working for, or null: it has
 *                        none. The tenant is tenantFor(handle, what, { strict:
 *                        true }) — its order, its refusals (TENANT_MISMATCH,
 *                        NO_TENANT), and so never the one-tenant answer and
 *                        never a tenant nothing names. The name is the
 *                        registry's (lib/tenant.js record().docBucket: the
 *                        row's doc_bucket; for tenant 1 env DOC_BUCKET), never
 *                        a setting. Read at each call — a bucket can be set or
 *                        taken away at any registry load; nothing is kept
 *                        here. A tenant with no record (gone, or set aside) has
 *                        none.
 *   uploadsBucketFor(handle, what)
 *   archiveBucketFor(handle, what)
 *                        the NAME of that tenant's uploads bucket, and of its
 *                        comms-archive bucket, or null — the same contract as
 *                        docBucketFor, word for word: the same strict tenant
 *                        (TENANT_MISMATCH, NO_TENANT), the registry's name
 *                        (record().uploadsBucket / .archiveBucket: the row's
 *                        uploads_bucket / archive_bucket; for the implicit
 *                        tenant env GCS_BUCKET / COMMS_ARCHIVE_BUCKET), never
 *                        a setting, read at each call. Null covers every
 *                        reason there is none: no name on the registry, a
 *                        name the registry load refused (lib/tenant.js:
 *                        storageBucketFaults — a duplicate holder gets
 *                        neither), a registry without the columns, no record.
 *   Synchronous, no I/O: call it BEFORE the first await of the function that
 *   needs it, so it is the caller's ambient that is read, not a loader's.
 */
'use strict';

const tenants = require('./tenant');

const RETIRE_POLL_MS = 1000;          // how often a retired pool is looked at
const RETIRE_MIN_MS = 30 * 1000;      // a retired pool is never ended before this, idle or not
const RETIRE_CAP_MS = 120 * 1000;     // a retired pool is ended by then, busy or not
const DENIED_CODES = Object.freeze(['ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR']);

// getter → the credential row's role, lib/dbPoolFactory.js's role name and its builder
const ROLES = Object.freeze({
  getDb: Object.freeze({ cred: 'app', target: 'main', build: 'buildMain' }),
  getRoDb: Object.freeze({ cred: 'ro', target: 'readonly', build: 'buildReadonly' }),
  getReportDb: Object.freeze({ cred: 'report', target: 'report', build: 'buildReport' }),
});

function check(tenant, fnName) {
  if (!tenants.isTenant(tenant)) {
    throw new TypeError(`tenantDb.${fnName}: not a tenant from the registry`);
  }
}

function unavailable(fnName, tenant, role, reason) {
  const err = new Error(`tenantDb.${fnName}: no database for tenant ${tenant.id} (${role}: ${reason})`);
  err.code = 'TENANT_DB_UNAVAILABLE';
  err.reason = reason;
  err.tenantId = tenant.id;
  err.role = role;
  return err;
}

const handedOut = new WeakMap();      // pool handle → the tenant it was handed out for

// PLATFORM state (one per process, whichever tenant's request runs) — each
// entry below is KEYED by tenant id; nothing here is read across tenants.
const credentials = new Map();        // tenant id → { app?, ro?, report? }: { username, passwordEnc, failed? } | { fault }
const pools = new Map();              // tenant id → Map(credential role → { handle, username, passwordEnc, dbName })
const retiring = new Set();           // { handle, tenantId, role, since } — retired pools not ended yet
const deniedAlerted = new Set();      // `${tenant id}:${role}` — access-denied alerted in this process
let noKey = false;                    // the last load: rows exist and the service holds no key
let credentialsClaimed = false;       // the credential port was given out
let retireTimer = null;               // the poll over `retiring`, armed only while it is not empty
let installFailed = false;            // the last install threw: alerted once, armed again by a good one

function handOut(handle, tenant) {
  if ((typeof handle === 'object' && handle !== null) || typeof handle === 'function') {
    const prior = handedOut.get(handle);
    if (prior && prior !== tenant) {
      const err = new Error(`tenantDb: one handle for tenants ${prior.id} and ${tenant.id}`);
      err.code = 'TENANT_DB_HANDLE_SHARED';
      throw err;
    }
    handedOut.set(handle, tenant);
  }
  return handle;
}

function raise(o) {
  try {
    require('./alerting').alert(require('./platformDb').platformDb(), { source: 'app', ...o });   // lazy requires (platformDb requires this file)
  } catch (e) {
    console.error(`[tenantDb] could not raise the ${o.kind} alert:`, e && e.code);
  }
}

/** true = nothing checked out and nothing queued; false = busy; null = mysql2's private fields could not be read. */
function idle(handle) {
  try {
    const core = handle && handle.pool;
    const all = core && core._allConnections && core._allConnections.length;
    const free = core && core._freeConnections && core._freeConnections.length;
    const queued = core && core._connectionQueue && core._connectionQueue.length;
    if (!Number.isInteger(all) || !Number.isInteger(free) || !Number.isInteger(queued)) return null;
    return all === free && queued === 0;
  } catch (_) {
    return null;
  }
}

function endPool(handle) {
  try {
    const out = handle.end();
    if (out && typeof out.catch === 'function') out.catch(() => {});
  } catch (_) { /* already ended */ }
}

/** One look at every retired pool: past the minimum age, end the idle ones — and the ones past the cap whatever they are doing. */
function sweepRetired(now = Date.now()) {
  for (const r of [...retiring]) {
    const age = now - r.since;
    if (age < RETIRE_MIN_MS) continue;              // a caller may hold the handle between two statements
    const state = idle(r.handle);
    const capped = age >= RETIRE_CAP_MS;
    if (state !== true && !capped) continue;
    retiring.delete(r);
    endPool(r.handle);
    if (state === true) continue;
    console.error(`[tenantDb] retired pool of tenant ${r.tenantId} (${r.role}) ended at the cap (${state === false ? 'busy' : 'unreadable'})`);
    raise({
      kind: 'tenant_db_retired_pool_cut',
      group_key: `tenant_db_retired_pool_cut:${r.tenantId}:${r.role}`,
      severity: 'warning',
      title: `A retired database pool of tenant ${r.tenantId} was ended while still in use`,
      message: `code ${state === false ? 'busy' : 'unreadable'}; tenant ${r.tenantId}; role ${r.role}; ended ${RETIRE_CAP_MS / 1000} s after it was retired`,
      context: { code: state === false ? 'busy' : 'unreadable', tenant_id: r.tenantId, role: r.role },
    });
  }
  if (retiring.size === 0 && retireTimer) { clearInterval(retireTimer); retireTimer = null; }
}

function retire(tenantId, role) {
  const byRole = pools.get(tenantId);
  const entry = byRole && byRole.get(role);
  if (!entry) return;
  byRole.delete(role);
  if (byRole.size === 0) pools.delete(tenantId);
  deniedAlerted.delete(`${tenantId}:${role}`);      // the next pool of this role alerts for itself
  retiring.add({ handle: entry.handle, tenantId, role, since: Date.now() });
  if (!retireTimer) {
    retireTimer = setInterval(sweepRetired, RETIRE_POLL_MS);
    if (typeof retireTimer.unref === 'function') retireTimer.unref();
  }
}

const liveTenant = (tenant) => tenants.byId(tenant.id) === tenant && tenants.record(tenant) !== null;

/**
 * Install one load's credential rows (already sifted by the loader: per live
 * tenant id, per role, { username, passwordEnc } or { fault }). Replaces the
 * whole set; retires every open pool whose tenant is no longer live or whose
 * account, ciphertext or database name changed. The new set is BUILT before
 * anything is replaced: a throw while building leaves the last set and every
 * pool as they were (one error alert). Synchronous. Never throws.
 */
function install(next, opts) {
  try {
    const built = new Map();
    if (next && typeof next.forEach === 'function') {
      next.forEach((byRole, id) => {
        const kept = {};
        const old = credentials.get(id) || {};
        for (const role of ['app', 'ro', 'report']) {
          const n = byRole && byRole[role];
          if (!n) continue;
          const o = old[role];
          // the same row as stored keeps its entry, and with it what is known about it (a failed decrypt)
          kept[role] = o && !o.fault && !n.fault && o.username === n.username && o.passwordEnc === n.passwordEnc ? o : { ...n };   // o.failed rides along
        }
        built.set(id, kept);
      });
    }
    credentials.clear();
    for (const [id, kept] of built) credentials.set(id, kept);
    noKey = !!(opts && opts.noKey);
    installFailed = false;
    for (const [id, byRole] of [...pools]) {
      const t = tenants.byId(id);
      const rec = t ? tenants.record(t) : null;
      for (const [role, entry] of [...byRole]) {
        const c = (credentials.get(id) || {})[role];
        if (!rec || !c || c.fault || c.username !== entry.username || c.passwordEnc !== entry.passwordEnc || rec.dbName !== entry.dbName) retire(id, role);
      }
    }
  } catch (e) {
    const code = String((e && (e.code || (e.constructor && e.constructor.name))) || 'error');
    let count = null;
    try { if (next && Number.isInteger(next.size)) count = next.size; } catch (_) { /* unreadable: no count */ }
    console.error(`[tenantDb] credentials not installed (${code})`);
    if (installFailed) return;
    installFailed = true;
    raise({
      kind: 'tenant_db_credentials_not_installed',
      group_key: 'tenant_db_credentials_not_installed',
      severity: 'error',
      title: 'Tenant database credentials were not installed',
      message: `code ${code}; ${count === null ? 'an unknown number of' : count} tenant(s) in the load — the last installed set stays in use`,
      context: { code, tenants: count },
    });
  }
}

/** The loader's port — { install } — given ONCE (lib/tenantRegistry.js takes it at module load). */
function claimCredentials() {
  if (credentialsClaimed) throw new Error('tenantDb.claimCredentials: already claimed');
  credentialsClaimed = true;
  return Object.freeze({ install });
}

function denied(tenant, role) {
  return (err) => {
    if (!err || !DENIED_CODES.includes(err.code)) return;
    const k = `${tenant.id}:${role}`;
    if (deniedAlerted.has(k)) return;
    deniedAlerted.add(k);
    console.error(`[tenantDb] tenant ${tenant.id} (${role}): the database refused the account (${err.code})`);
    raise({
      kind: 'tenant_db_access_denied',
      group_key: `tenant_db_access_denied:${tenant.id}:${role}`,
      severity: 'error',
      title: `Tenant ${tenant.id}: the database refused its ${role} account`,
      message: `code ${err.code}; tenant ${tenant.id}; role ${role}`,
      context: { code: err.code, tenant_id: tenant.id, role },
    });
  };
}

/** A non-implicit tenant's pool for one role: the open one, or a new one. See the header. */
function tenantPool(tenant, fnName) {
  const { cred: role, target, build } = ROLES[fnName];
  if (!liveTenant(tenant)) throw unavailable(fnName, tenant, role, 'not_live');
  const c = (credentials.get(tenant.id) || {})[role];
  if (!c) throw unavailable(fnName, tenant, role, 'no_credentials');
  if (noKey) throw unavailable(fnName, tenant, role, 'no_key');
  if (c.fault || c.failed) throw unavailable(fnName, tenant, role, 'bad_credentials');
  const dbName = tenants.record(tenant).dbName;
  const open = pools.get(tenant.id) && pools.get(tenant.id).get(role);
  if (open && open.username === c.username && open.passwordEnc === c.passwordEnc && open.dbName === dbName) return handOut(open.handle, tenant);
  if (open) retire(tenant.id, role);
  let password;
  try {
    password = require('./masterCredentials').decrypt(c.passwordEnc, { tenantId: tenant.id, role, username: c.username });   // lazy require
  } catch (e) {
    const code = (e && e.code) || 'error';
    c.failed = code;                                // this row, as stored, is not tried (or alerted) again
    console.error(`[tenantDb] tenant ${tenant.id} (${role}): its credential cannot be used (${code})`);
    raise({
      kind: 'tenant_db_bad_credentials',
      group_key: `tenant_db_bad_credentials:${tenant.id}:${role}`,
      severity: 'error',
      title: `Tenant ${tenant.id}: its ${role} database credential cannot be used`,
      message: `code ${code}; tenant ${tenant.id}; role ${role}`,
      context: { code, tenant_id: tenant.id, role },
    });
    throw unavailable(fnName, tenant, role, 'bad_credentials');
  }
  const factory = require('./dbPoolFactory');       // lazy require: tenant 1 alone never loads it from here
  const handle = factory[build]({
    target: factory.roleTarget(target),
    user: c.username,
    password,
    database: dbName,
    tag: ` t${tenant.id}`,
    onConnectError: denied(tenant, role),
  });
  handOut(handle, tenant);
  if (!pools.has(tenant.id)) pools.set(tenant.id, new Map());
  pools.get(tenant.id).set(role, { handle, username: c.username, passwordEnc: c.passwordEnc, dbName });
  return handle;
}

function getDb(tenant) {
  check(tenant, 'getDb');
  if (tenant !== tenants.implicit()) return tenantPool(tenant, 'getDb');
  return handOut(require('../startup/db'), tenant);             // lazy require (see above)
}

function getRoDb(tenant) {
  check(tenant, 'getRoDb');
  if (tenant !== tenants.implicit()) return tenantPool(tenant, 'getRoDb');
  return handOut(require('../startup/dbReadonly'), tenant);     // lazy require (see above)
}

function getReportDb(tenant) {
  check(tenant, 'getReportDb');
  if (tenant !== tenants.implicit()) return tenantPool(tenant, 'getReportDb');
  return handOut(require('../startup/dbReport'), tenant);       // lazy require (see above)
}

/** The tenant `handle` was handed out for by a getter above, else null. */
function tenantOf(handle) {
  if (handle === null || (typeof handle !== 'object' && typeof handle !== 'function')) return null;
  return handedOut.get(handle) || null;
}

function mismatch(what, a, an, b, bn) {
  const e = new Error(`${what}: ${an} is tenant ${a.id} but ${bn} is tenant ${b.id}`);
  e.code = 'TENANT_MISMATCH';
  return e;
}

/** The tenant code holding `handle` is working for. See the header. */
function tenantFor(handle, what, opts) {
  const named = opts && opts.tenant !== undefined && opts.tenant !== null ? opts.tenant : null;
  if (named !== null && !tenants.isTenant(named)) throw new TypeError(`tenantDb.tenantFor (${what}): not a tenant from the registry`);
  const byHandle = tenantOf(handle);
  const ambient = tenants.current();
  if (named && byHandle && named !== byHandle) throw mismatch(what, named, 'the tenant named', byHandle, 'the db handle');
  if (named && ambient && named !== ambient) throw mismatch(what, named, 'the tenant named', ambient, 'the ambient tenant');
  if (byHandle && ambient && byHandle !== ambient) {
    const e = new Error(`${what}: the db handle belongs to tenant ${byHandle.id} but the ambient tenant is ${ambient.id}`);
    e.code = 'TENANT_MISMATCH';
    throw e;
  }
  if (named || byHandle || ambient) return named || byHandle || ambient;
  return opts && opts.strict ? tenants.must() : tenants.currentOrOnly('tenantFor:' + what, opts && (opts.caller || opts.from));
}

/** One bucket name (a field of the record) of the tenant code holding `handle` is working for, or null. */
function bucketFor(handle, what, field) {
  const rec = tenants.record(tenantFor(handle, what, { strict: true }));
  return rec === null ? null : rec[field];
}

/** The name of the document bucket of the tenant code holding `handle` is working for, or null. See the header. */
function docBucketFor(handle, what) {
  return bucketFor(handle, what, 'docBucket');
}

/** The name of that tenant's uploads bucket, or null. See the header. */
function uploadsBucketFor(handle, what) {
  return bucketFor(handle, what, 'uploadsBucket');
}

/** The name of that tenant's comms-archive bucket, or null. See the header. */
function archiveBucketFor(handle, what) {
  return bucketFor(handle, what, 'archiveBucket');
}

const api = { getDb, getRoDb, getReportDb, tenantOf, tenantFor, docBucketFor, uploadsBucketFor, archiveBucketFor, claimCredentials, RETIRE_POLL_MS, RETIRE_MIN_MS, RETIRE_CAP_MS };
// Test seam, only while jest runs the process: look at the retired pools now
// (as the timer would, at a given time), and read the counts.
if (process.env.NODE_ENV === 'test' && process.env.JEST_WORKER_ID !== undefined) {
  api._test = ({ sweepAt } = {}) => {
    if (sweepAt !== undefined) sweepRetired(sweepAt);
    return { open: [...pools].map(([id, m]) => [id, [...m.keys()].sort()]), retiring: retiring.size, timer: retireTimer !== null, noKey };
  };
}
module.exports = Object.freeze(api);
