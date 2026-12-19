// lib/tenantDb.js
//
/**
 * A database handle, asked for BY TENANT (tenancy P0, slice T1 —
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

function getDb(tenant) {
  check(tenant, 'getDb');
  return require('../startup/db');             // lazy require (see above)
}

function getRoDb(tenant) {
  check(tenant, 'getRoDb');
  return require('../startup/dbReadonly');     // lazy require (see above)
}

function getReportDb(tenant) {
  check(tenant, 'getReportDb');
  return require('../startup/dbReport');       // lazy require (see above)
}

module.exports = Object.freeze({ getDb, getRoDb, getReportDb });
