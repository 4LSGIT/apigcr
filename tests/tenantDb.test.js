// tests/tenantDb.test.js
//
/**
 * Tenancy P0, slice T1 — lib/tenantDb.js: a database handle asked for by
 * tenant (tenancy plan invariant 4).
 *
 * The three startup/ pool modules are MOCKED: no pool is created and nothing
 * here can reach a database (on a dev machine 127.0.0.1:3306 is production).
 * Each mock is a sentinel object, and its factory counts its own loads, so
 * the suite can show both the identity (the very object `require` returns)
 * and the laziness (requiring lib/tenantDb loads none of them).
 *
 * Mutation-checked by jest exit code (T1 report).
 *
 * Run: npx jest tests/tenantDb.test.js
 */
'use strict';

const mockLoads = { db: 0, ro: 0, report: 0 };
jest.mock('../startup/db', () => { mockLoads.db += 1; return { __pool: 'main' }; });
jest.mock('../startup/dbReadonly', () => { mockLoads.ro += 1; return { __pool: 'readonly' }; });
jest.mock('../startup/dbReport', () => { mockLoads.report += 1; return { __pool: 'report' }; });

const tenant = require('../lib/tenant');
const tenantDb = require('../lib/tenantDb');

const T = tenant.implicit();

test('requiring lib/tenantDb loads no pool module; each getter loads only its own, once', () => {
  expect(mockLoads).toEqual({ db: 0, ro: 0, report: 0 });
  tenantDb.getDb(T);
  expect(mockLoads).toEqual({ db: 1, ro: 0, report: 0 });
  tenantDb.getRoDb(T);
  expect(mockLoads).toEqual({ db: 1, ro: 1, report: 0 });
  tenantDb.getReportDb(T);
  tenantDb.getDb(T);
  tenantDb.getRoDb(T);
  tenantDb.getReportDb(T);
  expect(mockLoads).toEqual({ db: 1, ro: 1, report: 1 });
});

test('the implicit tenant gets the very same object as the startup module — each time', () => {
  const main = require('../startup/db');
  const ro = require('../startup/dbReadonly');
  const report = require('../startup/dbReport');
  expect(main).toEqual({ __pool: 'main' });
  expect(ro).toEqual({ __pool: 'readonly' });
  expect(report).toEqual({ __pool: 'report' });
  expect(tenantDb.getDb(T)).toBe(main);
  expect(tenantDb.getDb(T)).toBe(main);
  expect(tenantDb.getRoDb(T)).toBe(ro);
  expect(tenantDb.getRoDb(T)).toBe(ro);
  expect(tenantDb.getReportDb(T)).toBe(report);
  expect(tenantDb.getReportDb(T)).toBe(report);
  // and by way of everything the registry hands out
  expect(tenantDb.getDb(tenant.implicit())).toBe(main);
  expect(tenantDb.getDb(tenant.byId(1))).toBe(main);
});

describe.each([
  ['getDb'], ['getRoDb'], ['getReportDb'],
])('%s refuses what the registry did not make', (fn) => {
  test.each([
    ['a slug', '4lsg'],
    ['a hostname', 'app.4lsg.com'],
    ['a database name', 'some_db'],
    ['a plain object of the same shape', { id: 1, slug: T.slug }],
    ['a frozen copy', Object.freeze({ ...T })],
    ['an object derived from the tenant', Object.create(T)],
    ['the id', 1],
    ['null', null],
    ['undefined', undefined],
  ])('%s', (_name, value) => {
    expect(() => tenantDb[fn](value)).toThrow(TypeError);
    expect(() => tenantDb[fn](value)).toThrow(/not a tenant from the registry/);
  });

  test('no argument at all', () => {
    expect(() => tenantDb[fn]()).toThrow(/not a tenant from the registry/);
  });
});

test('the module is frozen: no getter can be replaced', () => {
  expect(Object.isFrozen(tenantDb)).toBe(true);
  expect(() => { 'use strict'; tenantDb.getDb = () => ({}); }).toThrow(TypeError);
  expect(Object.keys(tenantDb).sort()).toEqual(['RETIRE_CAP_MS', 'RETIRE_MIN_MS', 'RETIRE_POLL_MS', '_test', 'archiveBucketFor', 'claimCredentials', 'docBucketFor', 'getDb', 'getReportDb', 'getRoDb', 'tenantFor', 'tenantOf', 'uploadsBucketFor']);
  expect(() => { 'use strict'; tenantDb.tenantOf = () => T; }).toThrow(TypeError);
});

test('a registry tenant other than the implicit one has no database — never the implicit tenant\'s pool', () => {
  const other = tenant._test({ add: { id: 2, slug: 'second' } });
  expect(tenant.isTenant(other)).toBe(true);
  for (const fn of ['getDb', 'getRoDb', 'getReportDb']) {
    let err;
    let got;
    try { got = tenantDb[fn](other); } catch (e) { err = e; }
    expect(got).toBeUndefined();
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('TENANT_DB_UNAVAILABLE');
  }
});

// ── tenantOf (T2): which tenant a handle was handed out for ──────────────────
describe('tenantOf(handle)', () => {
  // A fresh copy of lib/tenant + lib/tenantDb (own WeakMap), over fresh pool objects.
  function freshPair() {
    let out;
    jest.isolateModules(() => {
      out = { tenant: require('../lib/tenant'), tenantDb: require('../lib/tenantDb'), main: require('../startup/db'), ro: require('../startup/dbReadonly'), report: require('../startup/dbReport') };
    });
    return out;
  }

  test('a pool is unknown until a getter has handed it out — then it is its tenant\'s, each of the three', () => {
    const f = freshPair();
    const t = f.tenant.implicit();
    expect(f.tenantDb.tenantOf(f.main)).toBeNull();
    expect(f.tenantDb.tenantOf(f.ro)).toBeNull();
    expect(f.tenantDb.tenantOf(f.report)).toBeNull();
    expect(f.tenantDb.getDb(t)).toBe(f.main);
    expect(f.tenantDb.tenantOf(f.main)).toBe(t);
    expect(f.tenantDb.tenantOf(f.ro)).toBeNull();          // handing out one pool says nothing of the others
    expect(f.tenantDb.tenantOf(f.report)).toBeNull();
    f.tenantDb.getRoDb(t);
    expect(f.tenantDb.tenantOf(f.ro)).toBe(t);
    expect(f.tenantDb.tenantOf(f.report)).toBeNull();
    f.tenantDb.getReportDb(t);
    expect(f.tenantDb.tenantOf(f.report)).toBe(t);
  });

  test('null for anything this module did not hand out — no structural guess', () => {
    tenantDb.getDb(T);
    const main = require('../startup/db');
    expect(tenantDb.tenantOf(main)).toBe(T);
    for (const no of [{ ...main }, { __pool: 'main' }, Object.create(main), { query() {}, getConnection() {} }, T, 'main', 1, null, undefined, () => {}]) {
      expect(tenantDb.tenantOf(no)).toBeNull();
    }
  });

  test('a refused getter hands nothing out', () => {
    const f = freshPair();
    const other = f.tenant._test({ add: { id: 2, slug: 'second' } });
    expect(() => f.tenantDb.getDb(other)).toThrow(/no database for tenant 2/);
    expect(() => f.tenantDb.getDb({ id: 1, slug: '4lsg' })).toThrow(TypeError);
    expect(f.tenantDb.tenantOf(f.main)).toBeNull();
  });

  test('the record is this module\'s own: a second copy of lib/tenantDb does not know a pool the first handed out', () => {
    tenantDb.getDb(T);
    const f = freshPair();
    expect(f.main).toBe(require('../startup/db'));         // jest shares the mocked pool object between the copies
    expect(tenantDb.tenantOf(f.main)).toBe(T);
    expect(f.tenantDb.tenantOf(f.main)).toBeNull();
  });
});
