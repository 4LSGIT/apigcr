// tests/startupInit.tenants.test.js
//
/**
 * Tenancy P0, slice T2 — startup/init.js runs its database steps once PER
 * REGISTRY TENANT: inside that tenant's ambient, on that tenant's handle, and
 * one tenant's failure does not stop the next.
 *
 * Two registry tenants: the implicit one and one from lib/tenant's test seam.
 * The second has no pool before T8 (tenantDb throws TENANT_DB_UNAVAILABLE),
 * so the handle lookup is INJECTED (init's `getDb` seam) — tenantDb itself is
 * not weakened, and one test runs the real lookup to show what boot does
 * with a tenant that has no database. The three pool modules are mocked (their
 * factories count loads); lib/alerting's alert() is a recorder; the
 * reconciler, the storage-provider read, the Cloud Tasks warmup and guestCode
 * are spied. Nothing here can reach a database.
 *
 * Also locked: the read-only and report pools are created at boot for every
 * tenant (before the storage read, maintenance included), and a failed step
 * raises boot_step_failed on the platform sink, naming the tenant.
 *
 * Mutation-checked by jest exit code (T2 report).
 *
 * Run: npx jest tests/startupInit.tenants.test.js
 */
'use strict';

const mockMain = { __pool: 'main' };
const mockLoads = { ro: 0, report: 0 };
jest.mock('../startup/db', () => mockMain);
jest.mock('../startup/dbReadonly', () => { mockLoads.ro += 1; return { __pool: 'readonly' }; });
jest.mock('../startup/dbReport', () => { mockLoads.report += 1; return { __pool: 'report' }; });
jest.mock('../lib/alerting', () => ({
  ...jest.requireActual('../lib/alerting'),
  alert: jest.fn(async () => ({ id: null })),
}));

const tenant = require('../lib/tenant');
const taskQueue = require('../lib/taskQueue');
const guestCode = require('../lib/guestCode');
const reconciler = require('../services/fieldDefReconciler');
const documentSource = require('../services/documentSourceService');
const realInit = require('../startup/init');
const { alert } = require('../lib/alerting');

const A = tenant.implicit();
const B = tenant._test({ add: { id: 2, slug: 'second' } });
const POOLS = new Map([[A, { pool: 'of tenant 1' }], [B, { pool: 'of tenant 2' }]]);
const SINK = { pool: 'platform sink' };
const getDb = (t) => POOLS.get(t);
const order = [];
const getRoDb = jest.fn((t) => { order.push(`ro:${t.id}:${tenant.current() && tenant.current().id}`); return { ro: t.id }; });
const getReportDb = jest.fn((t) => { order.push(`report:${t.id}:${tenant.current() && tenant.current().id}`); return { report: t.id }; });
// Every call names its lookups; the read-only / report ones default to the recorders above.
const init = (o) => (o === undefined ? realInit() : realInit({ getRoDb, getReportDb, ...o }));
const settle = () => new Promise((r) => setImmediate(r));

let recSpy, refreshSpy, setAlertSpy, errSpy, savedMode;
let reconciled, refreshed;

beforeEach(() => {
  savedMode = process.env.MAINTENANCE_MODE;
  delete process.env.MAINTENANCE_MODE;
  reconciled = [];
  refreshed = [];
  order.length = 0;
  getRoDb.mockClear();
  getReportDb.mockClear();
  alert.mockClear();
  jest.spyOn(taskQueue, 'warmup').mockImplementation(() => {});
  setAlertSpy = jest.spyOn(guestCode, 'setAlertDb').mockImplementation(() => {});
  recSpy = jest.spyOn(reconciler, 'scheduleReconcile').mockImplementation((db, opts) => {
    reconciled.push({ db, opts, ambient: tenant.current() });
  });
  refreshSpy = jest.spyOn(documentSource, 'refreshConfigured').mockImplementation(async (db) => {
    refreshed.push({ db, ambient: tenant.current() });
    order.push(`refresh:${tenant.current() && tenant.current().id}`);
    return false;
  });
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  if (savedMode === undefined) delete process.env.MAINTENANCE_MODE; else process.env.MAINTENANCE_MODE = savedMode;
  jest.restoreAllMocks();
});

test('the registry holds two tenants here', () => {
  expect(tenant.all()).toEqual([A, B]);
});

test('each step runs once per tenant, on that tenant\'s handle, inside that tenant\'s ambient', async () => {
  await init({ getDb, platformDb: () => SINK });
  expect(reconciled).toEqual([
    { db: POOLS.get(A), opts: { trigger: 'boot' }, ambient: A },
    { db: POOLS.get(B), opts: { trigger: 'boot' }, ambient: B },
  ]);
  expect(reconciled[0].ambient).toBe(A);
  expect(reconciled[1].ambient).toBe(B);
  expect(refreshed.map((r) => r.db)).toEqual([POOLS.get(A), POOLS.get(B)]);
  expect(refreshed[0].ambient).toBe(A);
  expect(refreshed[1].ambient).toBe(B);
  expect(tenant.current()).toBeNull();          // nothing leaks out of the loop
  expect(errSpy).not.toHaveBeenCalled();
  expect(alert).not.toHaveBeenCalled();
});

test('the read-only and report pools are created at boot for each tenant, in its ambient, before the storage read', async () => {
  await init({ getDb, platformDb: () => SINK });
  expect(order).toEqual(['ro:1:1', 'report:1:1', 'ro:2:2', 'report:2:2', 'refresh:1', 'refresh:2']);
  expect(getRoDb.mock.calls.map((c) => c[0])).toEqual([A, B]);
  expect(getReportDb.mock.calls.map((c) => c[0])).toEqual([A, B]);
});

test('with the real lookups the pool modules are LOADED by init (their boot lines print at boot), once', async () => {
  expect(mockLoads).toEqual({ ro: 0, report: 0 });
  await realInit({ getDb, platformDb: () => SINK });     // getRoDb / getReportDb default to lib/tenantDb's
  expect(mockLoads).toEqual({ ro: 1, report: 1 });
  await realInit({ getDb, platformDb: () => SINK });
  expect(mockLoads).toEqual({ ro: 1, report: 1 });
});

test('a report-pool lookup that throws for tenant 1 is reported and does not stop tenant 2, nor the later steps', async () => {
  getReportDb.mockImplementationOnce(() => { throw new Error('report pool module broke'); });
  await init({ getDb, platformDb: () => SINK });
  expect(getRoDb.mock.calls.map((c) => c[0])).toEqual([A, B]);
  expect(getReportDb.mock.calls.map((c) => c[0])).toEqual([A, B]);
  expect(refreshed.map((r) => r.db)).toEqual([POOLS.get(A), POOLS.get(B)]);
  expect(reconciled.map((r) => r.db)).toEqual([POOLS.get(A), POOLS.get(B)]);
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert.mock.calls[0][1]).toMatchObject({ kind: 'boot_step_failed', context: { step: 'read-only and report pools', tenant: { id: 1 } } });
});

test('the alert sink handed to guestCode is the platform\'s — not either tenant\'s pool, and asked for once', async () => {
  const platformDb = jest.fn(() => SINK);
  await init({ getDb, platformDb });
  expect(platformDb).toHaveBeenCalledTimes(1);
  expect(setAlertSpy).toHaveBeenCalledTimes(1);
  expect(setAlertSpy).toHaveBeenCalledWith(SINK);
});

test('tenant 1\'s reconcile THROWING does not stop tenant 2\'s; the failure is logged with the tenant', async () => {
  recSpy.mockImplementation((db) => {
    if (db === POOLS.get(A)) throw new Error('tenant one is broken');
    reconciled.push({ db, ambient: tenant.current() });
  });
  await expect(init({ getDb, platformDb: () => SINK })).resolves.toBeUndefined();
  expect(recSpy).toHaveBeenCalledTimes(2);
  expect(reconciled).toEqual([{ db: POOLS.get(B), ambient: B }]);
  const logged = errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
  expect(logged).toMatch(/custom-field reconcile failed for tenant 1 \(.+\): tenant one is broken/);
  expect(logged).not.toMatch(/tenant 2/);
  // …and IT is told, on the platform sink, whose step it was (before T2 this throw rejected init)
  expect(alert).toHaveBeenCalledTimes(1);
  const [db, o] = alert.mock.calls[0];
  expect(db).toBe(SINK);
  expect(o).toMatchObject({
    source: 'app', kind: 'boot_step_failed', severity: 'error',
    group_key: 'boot_step_failed:custom-field reconcile:1',
    context: { step: 'custom-field reconcile', tenant: { id: 1, slug: A.slug }, transient: false },
  });
  expect(o.title).toMatch(/custom-field reconcile/);
  expect(o.message).toMatch(/tenant one is broken/);
});

test.each([['not_live'], ['no_credentials'], ['no_key'], ['bad_credentials']])('T8b: an error\'s reason is reported for another tenant when it is the fixed word %s', async (reason) => {
  recSpy.mockImplementation((db) => { if (db === POOLS.get(B)) throw Object.assign(new Error("no database for 'acct_sentinel_app'"), { code: 'TENANT_DB_UNAVAILABLE', reason }); });
  await init({ getDb, platformDb: () => SINK });
  await settle();
  expect(alert.mock.calls.map(([, o]) => o)).toEqual([{
    source: 'app', kind: 'boot_step_failed', group_key: 'boot_step_failed:custom-field reconcile:2', severity: 'error',
    title: 'Boot step "custom-field reconcile" failed for tenant 2',
    message: `code TENANT_DB_UNAVAILABLE; step custom-field reconcile; tenant 2; reason ${reason}`,
    context: { step: 'custom-field reconcile', code: 'TENANT_DB_UNAVAILABLE', reason, tenant: { id: 2 }, transient: false },
  }]);
  expect(errSpy.mock.calls.map((c) => c.join(' '))).toEqual([`[init] custom-field reconcile failed for tenant 2 (TENANT_DB_UNAVAILABLE: ${reason})`]);
});

test.each([
  ['any other text', "acct_sentinel_app refused"],
  ['a fixed word inside other text', 'no_key acct_sentinel_app'],
  ['an array holding a fixed word', ['no_key']],
  ['an object that prints as one', { toString: () => 'no_key' }],
])('T8b: a reason that is not one of the four fixed words is dropped whole (%s)', async (_n, reason) => {
  recSpy.mockImplementation((db) => { if (db === POOLS.get(B)) throw Object.assign(new Error('x'), { code: 'E_OTHER', reason }); });
  await init({ getDb, platformDb: () => SINK });
  await settle();
  expect(alert.mock.calls.map(([, o]) => o)).toEqual([expect.objectContaining({
    message: 'code E_OTHER; step custom-field reconcile; tenant 2',
    context: { step: 'custom-field reconcile', code: 'E_OTHER', tenant: { id: 2 }, transient: false },
  })]);
  expect(JSON.stringify(alert.mock.calls)).not.toMatch(/acct_sentinel|no_key/);
  expect(errSpy.mock.calls.map((c) => c.join(' '))).toEqual(['[init] custom-field reconcile failed for tenant 2 (E_OTHER)']);
});

test('T8b: a database error of ANOTHER tenant reaches the platform sink as step + tenant id + code — never its text; tenant 1\'s alert is what it always was', async () => {
  // what MySQL says when it refuses an account: the text names the account and where it came from
  const denied = () => Object.assign(new Error("Access denied for user 'acct_sentinel_app'@'10.9.8.7' (using password: YES)"), { code: 'ER_ACCESS_DENIED_ERROR', errno: 1045 });
  const errs = new Map();
  recSpy.mockImplementation((db) => { const e = denied(); errs.set(db, e); throw e; });
  refreshSpy.mockImplementation(async (db) => { if (db === POOLS.get(B)) throw new TypeError('acct_sentinel_app is not a function'); return false; });
  await init({ getDb, platformDb: () => SINK });
  await settle();
  const byKey = Object.fromEntries(alert.mock.calls.map(([, o]) => [o.group_key, o]));
  expect(Object.keys(byKey).sort()).toEqual(['boot_step_failed:custom-field reconcile:1', 'boot_step_failed:custom-field reconcile:2', 'boot_step_failed:storage provider read:2']);
  // tenant 2: nothing of the error but its code (or, with no code, its constructor's name)
  expect(byKey['boot_step_failed:custom-field reconcile:2']).toEqual({
    source: 'app', kind: 'boot_step_failed', group_key: 'boot_step_failed:custom-field reconcile:2', severity: 'error',
    title: 'Boot step "custom-field reconcile" failed for tenant 2',
    message: 'code ER_ACCESS_DENIED_ERROR; step custom-field reconcile; tenant 2',
    context: { step: 'custom-field reconcile', code: 'ER_ACCESS_DENIED_ERROR', tenant: { id: 2 }, transient: false },
  });
  expect(byKey['boot_step_failed:storage provider read:2']).toMatchObject({ message: 'code TypeError; step storage provider read; tenant 2', context: { code: 'TypeError', tenant: { id: 2 } } });
  const two = JSON.stringify([byKey['boot_step_failed:custom-field reconcile:2'], byKey['boot_step_failed:storage provider read:2']]);
  expect(two).not.toMatch(/acct_sentinel|10\.9\.8\.7|Access denied|not a function/);
  const logged = errSpy.mock.calls.map((c) => c.join(' '));
  expect(logged.filter((l) => /tenant 2/.test(l)).sort()).toEqual(['[init] custom-field reconcile failed for tenant 2 (ER_ACCESS_DENIED_ERROR)', '[init] storage provider read failed for tenant 2 (TypeError)']);
  // tenant 1: byte for byte the alert and the line it had before
  const e1 = errs.get(POOLS.get(A));
  expect(byKey['boot_step_failed:custom-field reconcile:1']).toEqual({
    source: 'app', kind: 'boot_step_failed', group_key: 'boot_step_failed:custom-field reconcile:1', severity: 'error',
    title: `Boot step "custom-field reconcile" failed for tenant ${A.slug}`,
    message: e1.stack,
    context: { step: 'custom-field reconcile', tenant: { id: 1, slug: A.slug }, transient: false },
  });
  expect(e1.stack).toContain('acct_sentinel_app');
  expect(logged.filter((l) => /tenant 1/.test(l))).toEqual([`[init] custom-field reconcile failed for tenant 1 (${A.slug}): Access denied for user 'acct_sentinel_app'@'10.9.8.7' (using password: YES)`]);
});

test('a dead-socket failure of a boot step is a WARNING (first and only attempt of this instance); anything else an error', async () => {
  recSpy.mockImplementation((db) => {
    const e = new Error(db === POOLS.get(A) ? 'socket hang up' : 'bad column');
    if (db === POOLS.get(A)) e.code = 'ECONNRESET';
    throw e;
  });
  await init({ getDb, platformDb: () => SINK });
  expect(alert.mock.calls.map(([, o]) => [o.context.tenant.id, o.severity, o.context.transient])).toEqual([[1, 'warning', true], [2, 'error', false]]);
});

test('the alert sink is asked for when a step fails, and a sink that cannot be had does not stop the loop', async () => {
  let calls = 0;
  const platformDb = jest.fn(() => { calls += 1; if (calls > 1) throw new Error('no sink'); return SINK; });   // call 1: guestCode
  recSpy.mockImplementation((db) => {
    if (db === POOLS.get(A)) throw new Error('tenant one is broken');
    reconciled.push({ db, ambient: tenant.current() });
  });
  await expect(init({ getDb, platformDb })).resolves.toBeUndefined();
  expect(platformDb).toHaveBeenCalledTimes(2);
  expect(alert).not.toHaveBeenCalled();
  expect(reconciled).toEqual([{ db: POOLS.get(B), ambient: B }]);
  expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/could not raise the alert for "custom-field reconcile" \(tenant 1\): no sink/);
});

test('tenant 1\'s storage-provider read REJECTING does not stop tenant 2\'s, nor the reconciles; no unhandled rejection', async () => {
  refreshSpy.mockImplementation(async (db) => {
    if (db === POOLS.get(A)) throw new Error('read failed');
    refreshed.push({ db, ambient: tenant.current() });
    return true;
  });
  await init({ getDb, platformDb: () => SINK });
  await settle();
  expect(refreshed).toEqual([{ db: POOLS.get(B), ambient: B }]);
  expect(reconciled.map((r) => r.db)).toEqual([POOLS.get(A), POOLS.get(B)]);
  expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/storage provider read failed for tenant 1 \(.+\): read failed/);
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert.mock.calls[0][0]).toBe(SINK);
  expect(alert.mock.calls[0][1]).toMatchObject({ kind: 'boot_step_failed', context: { step: 'storage provider read', tenant: { id: 1 } } });
});

test('a handle lookup that throws for tenant 1 skips that tenant\'s steps only', async () => {
  const lookup = (t) => { if (t === A) throw new Error('no pool for one'); return POOLS.get(t); };
  await init({ getDb: lookup, platformDb: () => SINK });
  expect(reconciled.map((r) => r.db)).toEqual([POOLS.get(B)]);
  expect(refreshed.map((r) => r.db)).toEqual([POOLS.get(B)]);
  expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/failed for tenant 1 \(.+\): no pool for one/);
});

test('the REAL lookup: the implicit tenant boots on the pool startup/db exports; the tenant with no database is logged and skipped — never given tenant 1\'s pool', async () => {
  await realInit({ platformDb: () => SINK });    // every lookup defaults to lib/tenantDb's
  expect(reconciled).toEqual([{ db: mockMain, opts: { trigger: 'boot' }, ambient: A }]);
  expect(reconciled[0].db).toBe(require('../startup/db'));
  expect(refreshed).toEqual([{ db: mockMain, ambient: A }]);
  const logged = errSpy.mock.calls.map((c) => c.join(' ')).join('\n');
  expect(logged).toMatch(/custom-field reconcile failed for tenant 2 \(TENANT_DB_UNAVAILABLE: no_credentials\)/);
  expect(logged).toMatch(/storage provider read failed for tenant 2 \(TENANT_DB_UNAVAILABLE: no_credentials\)/);
});

describe('T8a: a tenant the registry adds after boot', () => {
  test('init registers ONE hook; it runs the per-tenant steps for that tenant only, in its ambient', async () => {
    const hooks = [];
    await init({ getDb, platformDb: () => SINK, onAdded: (fn) => hooks.push(fn) });
    await settle();
    expect(hooks).toHaveLength(1);
    reconciled.length = 0; refreshed.length = 0; order.length = 0;
    hooks[0](B);
    await settle();
    expect(order).toEqual(['ro:2:2', 'report:2:2', 'refresh:2']);   // pools before the storage read, tenant 2 only
    expect(refreshed).toEqual([{ db: POOLS.get(B), ambient: B }]);
    expect(reconciled).toEqual([{ db: POOLS.get(B), opts: { trigger: 'boot' }, ambient: B }]);
    expect(alert).not.toHaveBeenCalled();
  });

  test('with the REAL lookups the added tenant has no database: every step is an alert on the platform sink, nothing throws, tenant 1 is not touched', async () => {
    const hooks = [];
    await realInit({ platformDb: () => SINK, onAdded: (fn) => hooks.push(fn) });
    await settle();
    reconciled.length = 0; refreshed.length = 0; alert.mockClear();
    expect(() => hooks[0](B)).not.toThrow();
    await settle();
    expect(reconciled).toEqual([]);
    expect(refreshed).toEqual([]);
    expect(alert.mock.calls.map(([db, o]) => [db, o.kind, o.group_key, o.severity, o.context.tenant.id])).toEqual([
      [SINK, 'boot_step_failed', 'boot_step_failed:read-only and report pools:2', 'error', 2],
      [SINK, 'boot_step_failed', 'boot_step_failed:storage provider read:2', 'error', 2],
      [SINK, 'boot_step_failed', 'boot_step_failed:custom-field reconcile:2', 'error', 2],
    ]);
    for (const [, o] of alert.mock.calls) {
      expect(o.message).toMatch(/^code TENANT_DB_UNAVAILABLE; step .+; tenant 2; reason no_credentials$/);
      expect(o.context).toMatchObject({ code: 'TENANT_DB_UNAVAILABLE', reason: 'no_credentials' });
    }
  });

  test('maintenance: the added tenant gets its pools and storage read, no reconcile', async () => {
    const hooks = [];
    await init({ getDb, platformDb: () => SINK, onAdded: (fn) => hooks.push(fn) });
    await settle();
    process.env.MAINTENANCE_MODE = '1';
    reconciled.length = 0; refreshed.length = 0;
    hooks[0](B);
    await settle();
    expect(refreshed).toEqual([{ db: POOLS.get(B), ambient: B }]);
    expect(reconciled).toEqual([]);
  });

  test('with no seam the hook is registered with lib/tenantRegistry itself', async () => {
    const reg = require('../lib/tenantRegistry');
    const before = reg._test().hooks;
    await init({ getDb, platformDb: () => SINK });
    expect(reg._test().hooks).toBe(before + 1);
  });
});

test('with no seams at all the sink is lib/platformDb\'s: the implicit tenant\'s main pool', async () => {
  await realInit();
  expect(setAlertSpy).toHaveBeenCalledWith(mockMain);
});

test('maintenance: the storage-provider read still runs per tenant; no reconcile for any tenant', async () => {
  process.env.MAINTENANCE_MODE = '1';
  jest.spyOn(require('../lib/hookSpool'), 'warmup').mockImplementation(async () => 'ok');
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await init({ getDb, platformDb: () => SINK });
  expect(refreshed.map((r) => r.db)).toEqual([POOLS.get(A), POOLS.get(B)]);
  expect(recSpy).not.toHaveBeenCalled();
  expect(order.slice(0, 4)).toEqual(['ro:1:1', 'report:1:1', 'ro:2:2', 'report:2:2']);
});
