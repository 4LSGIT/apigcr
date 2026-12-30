// tests/tenantRegistry.chain.test.js
//
/**
 * Tenancy T8a — the registry switch through the REAL server.js (the file is
 * loaded, the way tests/tenantChain.test.js loads it: dotenv, the pool
 * modules and startup/init mocked, express's listen replaced so it opens
 * nothing).
 *
 *   MASTER_DATABASE unset — nothing changed: the control-plane pool module is
 *     never required, no refresh timer is armed, no registry line is logged,
 *     listen() runs during the load itself, tenant.all() is the one implicit
 *     object.
 *   set, registry = tenant 1 — listen() waits for the first load; the load is
 *     the two registry reads and nothing else; implicit() is the same object
 *     as before it; the main pool saw exactly the statements it sees unset.
 *   set, a second tenant — it is live before listen(), its boot hooks ran
 *     (server.js's host prime among them) and their failure — it has no
 *     database (no credential rows) — stopped nothing.
 *   set, the registry cannot be read — three attempts, then process.exit(1);
 *     listen() never runs.
 *
 * startup/dbMaster is mocked: no test opens a pool. Every wait is bounded
 * (fake timers for the boot retries; one settle loop with a cap).
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'tenant-registry-chain-test-secret';
jest.setTimeout(30000);

const mockPool = (name) => {
  const pool = {
    __pool: name,
    queries: [],
    query: async (sql) => {
      pool.queries.push(typeof sql === 'string' ? sql : sql && sql.sql);
      if (/min_client_build/.test(String(sql))) return [[{ value: '2026-01-02 03:04' }], []];
      return [[], []];
    },
    execute: async () => [[], []],
    withTransaction: async (fn) => fn(pool),
    getConnection: async () => ({ query: async () => [[], []], execute: async () => [[], []], release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
  };
  return pool;
};
const mockDb = mockPool('main');
const mockRo = mockPool('readonly');
const mockReport = mockPool('report');

// The control plane: what the two registry reads answer, and how often the
// module was loaded at all.
const mockMaster = { loads: 0, tenants: [], hosts: [], credentials: [], fail: null, queries: [], released: 0, destroyed: 0, real: false };

jest.mock('dotenv', () => ({ config: () => ({}) }));
jest.mock('../startup/db', () => mockDb);
jest.mock('../startup/dbReadonly', () => mockRo);
jest.mock('../startup/dbReport', () => mockReport);
jest.mock('../startup/init', () => jest.fn());
jest.mock('../startup/dbMaster', () => {
  mockMaster.loads += 1;
  // real: the module itself — only for the test whose env makes it throw before it builds a pool
  if (mockMaster.real) return jest.requireActual('../startup/dbMaster');
  const query = async (arg) => {
    mockMaster.queries.push(arg);
    if (mockMaster.fail) throw mockMaster.fail;
    if (/^START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY$|^COMMIT$/.test(arg.sql)) return [{}, undefined];
    if (/FROM tenant_hosts ORDER BY hostname$/.test(arg.sql)) return [mockMaster.hosts.map((r) => ({ ...r })), []];
    if (/^SELECT COUNT\(\*\) AS n FROM information_schema\.columns WHERE /.test(arg.sql)) return [[{ n: / IN \(/.test(arg.sql) ? 2 : 1 }], []];   // the doc_bucket column is there, and so are the uploads and comms-archive bucket columns
    if (/FROM tenants ORDER BY id$/.test(arg.sql)) return [mockMaster.tenants.map((r) => ({ ...r })), []];
    if (/FROM tenant_credentials ORDER BY tenant_id, role$/.test(arg.sql)) return [mockMaster.credentials.map((r) => ({ ...r })), []];
    throw new Error('unscripted registry statement');
  };
  // the loader reads on ONE connection; the pool's own query() is not what it uses
  return {
    query: async () => { throw new Error('the loader must read on a connection'); },
    getConnection: async () => ({ query, release() { mockMaster.released += 1; }, destroy() { mockMaster.destroyed += 1; } }),
  };
});
const mockAlerts = [];
jest.mock('../lib/alerting', () => ({
  ...jest.requireActual('../lib/alerting'),
  alert: async (db, o) => { mockAlerts.push({ db, o }); return { id: null }; },
}));

const row = (id, slug, db_name, status = 'active') => ({ id, slug, db_name, status, credential_ref: null });
const ONE = row(1, '4lsg', 'yc_one');
const ENV = ['MASTER_DATABASE', 'MASTER_DB_USER', 'MASTER_DB_PASSWORD', 'TENANT_SLUG', 'database'];
const kept = {};
let logs, exits;

beforeEach(() => {
  for (const k of ENV) { kept[k] = process.env[k]; delete process.env[k]; }
  Object.assign(mockMaster, { loads: 0, tenants: [], hosts: [], credentials: [], fail: null, queries: [], released: 0, destroyed: 0, real: false });
  mockDb.queries.length = 0;
  mockAlerts.length = 0;
  logs = [];
  exits = [];
  jest.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
  jest.spyOn(console, 'error').mockImplementation((...a) => { logs.push(a.join(' ')); });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(process, 'exit').mockImplementation((code) => { exits.push(code); });
});

afterEach(() => {
  for (const k of ENV) { if (kept[k] === undefined) delete process.env[k]; else process.env[k] = kept[k]; }
  jest.useRealTimers();
  jest.restoreAllMocks();
});

/**
 * Load the real server.js in a fresh module registry. → what the load left behind.
 * resetModules, not isolateModules: server.js and the loader require modules
 * LAZILY, long after the load (a hook, an alert) — those requires must find
 * this same registry, as they do in a process.
 */
function loadServer() {
  const out = { listens: 0 };
  jest.resetModules();
  {
    const express = require('express');
    jest.spyOn(express.application, 'listen').mockImplementation(function noListen() { out.listens += 1; return this; });
    out.tenant = require('../lib/tenant');
    out.implicitBefore = out.tenant.implicit();
    out.reg = require('../lib/tenantRegistry');
    out.reg._test({ viaMaster: true });                // production's lookup; startup/dbMaster is the mock above
    out.publicHosts = require('../lib/publicHosts');
    // server.js primes through forTenant-less publicHosts.prime(t): record who is primed
    out.primed = [];
    const realPrime = out.publicHosts.prime;
    out.publicHosts.prime = (t, ...rest) => { out.primed.push(t.id); return realPrime(t, ...rest); };
    out.tenantDb = require('../lib/tenantDb');
    out.platformDb = require('../lib/platformDb').platformDb;
    require('../server.js');
    out.listensAtLoad = out.listens;
  }
  return out;
}

/** Wait (bounded) until fn() is true. */
async function until(fn, ms = 8000) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setImmediate(r));
  }
}

test('switch unset: no control-plane pool, no timer, no registry log line, listen() during the load, one implicit tenant', async () => {
  const s = loadServer();
  expect(s.listensAtLoad).toBe(1);
  expect(mockMaster.loads).toBe(0);
  expect(mockMaster.queries).toEqual([]);
  expect(s.reg.enabled()).toBe(false);
  expect(s.reg._test()).toEqual({ timer: false, failures: 0, loads: 0, hooks: 1 });   // server.js's host prime; nothing calls it
  expect(s.tenant.all()).toEqual([s.implicitBefore]);
  expect(s.tenant.all()[0]).toBe(s.implicitBefore);
  expect(s.tenant.currentOrOnly('chain')).toBe(s.implicitBefore);
  expect(s.primed).toEqual([1]);
  await new Promise((r) => setImmediate(r));
  expect(s.listens).toBe(1);
  expect(logs.filter((l) => /tenantRegistry|tenant registry/.test(l))).toEqual([]);
  expect(exits).toEqual([]);
});

test('switch set, registry = tenant 1: listen() waits for the load; one snapshot, three reads; the same implicit object; the main pool sees what it sees unset', async () => {
  const unset = loadServer();
  await until(() => unset.listens === 1);
  await new Promise((r) => setImmediate(r));
  const unsetMain = [...mockDb.queries];
  mockDb.queries.length = 0;

  process.env.MASTER_DATABASE = 'yc_master';
  mockMaster.tenants = [ONE];
  mockMaster.hosts = [{ hostname: 'one.example.test', tenant_id: 1, role: 'app', kind: 'custom', status: 'active' }];
  const s = loadServer();
  expect(s.listensAtLoad).toBe(0);                     // not before the registry is in
  await until(() => s.listens === 1);
  await new Promise((r) => setImmediate(r));
  expect(mockMaster.loads).toBe(1);
  expect(mockMaster.queries).toEqual([
    { sql: 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY', timeout: s.reg.QUERY_TIMEOUT_MS },
    { sql: s.reg.HOSTS_SQL, timeout: s.reg.QUERY_TIMEOUT_MS },
    { sql: s.reg.BUCKET_COLUMN_SQL, timeout: s.reg.QUERY_TIMEOUT_MS },
    { sql: s.reg.STORAGE_COLUMNS_SQL, timeout: s.reg.QUERY_TIMEOUT_MS },
    { sql: s.reg.TENANTS_SQL_STORAGE, timeout: s.reg.QUERY_TIMEOUT_MS },
    { sql: s.reg.CREDENTIALS_SQL, timeout: s.reg.QUERY_TIMEOUT_MS },
    { sql: 'COMMIT', timeout: s.reg.QUERY_TIMEOUT_MS },
  ]);
  expect([mockMaster.released, mockMaster.destroyed]).toEqual([1, 0]);
  expect(s.tenant.implicit()).toBe(s.implicitBefore);
  expect(s.tenant.all()).toEqual([s.implicitBefore]);
  expect(s.tenant.record(s.implicitBefore)).toMatchObject({ dbName: 'yc_one', status: 'active', hosts: [{ hostname: 'one.example.test', role: 'app', kind: 'custom' }] });
  expect(s.tenant.currentOrOnly('chain')).toBe(s.implicitBefore);      // one object: the one-tenant answer stands
  expect(s.platformDb()).toBe(mockDb);
  expect(mockDb.queries).toEqual(unsetMain);
  expect(s.reg._test()).toEqual({ timer: true, failures: 0, loads: 1, hooks: 1 });
  expect(logs.filter((l) => /^\[tenantRegistry\]/.test(l))).toEqual(['[tenantRegistry] loaded: 1 live tenant(s)']);
  expect(mockAlerts).toEqual([]);
  expect(exits).toEqual([]);
  s.reg._test({ stop: true });
});

test('switch set, a second tenant: live before listen(); its boot hook ran and its missing database stopped nothing', async () => {
  process.env.MASTER_DATABASE = 'yc_master';
  mockMaster.tenants = [ONE, row(2, 'acme', 'yc_acme')];
  const s = loadServer();
  expect(s.listensAtLoad).toBe(0);
  expect(s.tenant.all()).toHaveLength(1);
  let liveAtListen = null;
  await until(() => { if (s.listens === 1 && liveAtListen === null) liveAtListen = s.tenant.all().map((t) => t.id); return s.listens === 1; });
  expect(liveAtListen).toEqual([1, 2]);
  const acme = s.tenant.byId(2);
  expect(logs).toContain('[tenantRegistry] tenant 2 added');
  expect(s.primed).toEqual([1, 2]);                    // tenant 1 at load, tenant 2 through the hook
  expect(mockAlerts).toEqual([]);                      // the hook did not fail: prime never throws
  // server.js's hook primed tenant 2's host list: its first load attempt is over (it has no database to ask)
  expect(s.publicHosts.forTenant(acme).isReady()).toBe(true);
  expect(() => s.tenantDb.getDb(acme)).toThrow(expect.objectContaining({ code: 'TENANT_DB_UNAVAILABLE', reason: 'no_credentials', tenantId: 2, role: 'app' }));
  let code = null;
  try { s.tenant.currentOrOnly('chain'); } catch (e) { code = e.code; }
  expect(code).toBe('NO_TENANT');
  expect(exits).toEqual([]);
  s.reg._test({ stop: true });
});

test('switch set, the registry cannot be read: three attempts, exit 1, listen() never runs', async () => {
  jest.useFakeTimers();
  process.env.MASTER_DATABASE = 'yc_master';
  mockMaster.fail = Object.assign(new Error('connect text'), { code: 'ECONNREFUSED' });
  const s = loadServer();
  await jest.advanceTimersByTimeAsync(s.reg.BOOT_RETRY_MS * s.reg.BOOT_ATTEMPTS + 10);
  expect(mockMaster.queries).toHaveLength(3);          // the first statement of each attempt
  expect([mockMaster.released, mockMaster.destroyed]).toEqual([0, 3]);
  expect(exits).toEqual([1]);
  expect(s.listens).toBe(0);
  expect(s.reg._test().timer).toBe(false);
  expect(logs.filter((l) => /^\[boot\]/.test(l))).toEqual(['[boot] tenant registry not loaded — exiting: tenant registry could not be loaded (ECONNREFUSED)']);
  expect(logs.join('\n')).not.toMatch(/connect text/);
});

test('switch set without its account: the REAL startup/dbMaster throws, and the exit line names the code — no text, no env value', async () => {
  jest.useFakeTimers();
  process.env.MASTER_DATABASE = 'yc_master_secret_name';
  mockMaster.real = true;                              // MASTER_DB_USER / MASTER_DB_PASSWORD are unset: it throws before any pool
  const s = loadServer();
  await jest.advanceTimersByTimeAsync(s.reg.BOOT_RETRY_MS * s.reg.BOOT_ATTEMPTS + 10);
  expect(exits).toEqual([1]);
  expect(s.listens).toBe(0);
  expect(logs.filter((l) => /^\[boot\]/.test(l))).toEqual(['[boot] tenant registry not loaded — exiting: tenant registry could not be loaded (MASTER_DB_ACCOUNT_MISSING)']);
  expect(logs.filter((l) => /^\[tenantRegistry\]/.test(l))).toEqual([1, 2, 3].map((n) => `[tenantRegistry] boot load ${n}/3 failed (MASTER_DB_ACCOUNT_MISSING)`));
  expect(logs.join('\n')).not.toMatch(/MASTER_DB_USER|yc_master_secret_name|are not/);
});

test('switch set, the load is refused for one tenant\'s row against another\'s: the exit line carries the rule and the tenant id', async () => {
  jest.useFakeTimers();
  process.env.MASTER_DATABASE = 'yc_master';
  mockMaster.tenants = [ONE, row(2, 'acme', 'yc_one')];
  const s = loadServer();
  await jest.advanceTimersByTimeAsync(s.reg.BOOT_RETRY_MS * s.reg.BOOT_ATTEMPTS + 10);
  expect(exits).toEqual([1]);
  expect(s.listens).toBe(0);
  expect(logs.filter((l) => /^\[boot\]/.test(l))).toEqual(['[boot] tenant registry not loaded — exiting: tenant registry could not be loaded (TENANT_REGISTRY_REFUSED:duplicate_db_name, tenant 2)']);
  expect([mockMaster.released, mockMaster.destroyed]).toEqual([3, 0]);
});
