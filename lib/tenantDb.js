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
 * object, null. For the implicit tenant each returns the EXISTING singleton
 * of its startup/ module: the same object, so the transient-retry wrappers
 * and the bound withTransaction are the ones every caller already has. The
 * startup modules are required lazily (inside the function): requiring this
 * file opens no pool and loads nothing.
 *
 * There is no pool factory yet. A registry tenant other than the implicit one
 * has no database to hand out, and asking for one throws (code
 * TENANT_DB_UNAVAILABLE) — it never falls back to the implicit tenant's pool.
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
 *   Synchronous, no I/O: call it BEFORE the first await of the function that
 *   needs it, so it is the caller's ambient that is read, not a loader's.
 */
'use strict';

const tenants = require('./tenant');

function check(tenant, fnName) {
  if (!tenants.isTenant(tenant)) {
    throw new TypeError(`tenantDb.${fnName}: not a tenant from the registry`);
  }
  if (tenant !== tenants.implicit()) {
    const err = new Error(`tenantDb.${fnName}: no database for tenant ${tenant.id}`);
    err.code = 'TENANT_DB_UNAVAILABLE';
    throw err;
  }
}

const handedOut = new WeakMap();      // pool handle → the tenant it was handed out for

function handOut(handle, tenant) {
  if ((typeof handle === 'object' && handle !== null) || typeof handle === 'function') handedOut.set(handle, tenant);
  return handle;
}

function getDb(tenant) {
  check(tenant, 'getDb');
  return handOut(require('../startup/db'), tenant);             // lazy require (see above)
}

function getRoDb(tenant) {
  check(tenant, 'getRoDb');
  return handOut(require('../startup/dbReadonly'), tenant);     // lazy require (see above)
}

function getReportDb(tenant) {
  check(tenant, 'getReportDb');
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

module.exports = Object.freeze({ getDb, getRoDb, getReportDb, tenantOf, tenantFor });
