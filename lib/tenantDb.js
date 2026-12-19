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
 * Callers that hold a handle and need its tenant (services/reportService.js)
 * ask here first and the ambient second.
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

module.exports = Object.freeze({ getDb, getRoDb, getReportDb, tenantOf });
