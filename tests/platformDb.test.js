// tests/platformDb.test.js
//
/**
 * Tenancy P0, slice T2 — lib/platformDb.js: the database application faults
 * are written to. Until `yc_master` exists it is the implicit tenant's main
 * pool, resolved at call time.
 *
 * T8d-3 — what the sink may be TOLD: about(t), codeOf(err), owns(handle) and
 * raise(t, full, coded): the text of a fault met for another tenant goes to
 * that tenant's own handle, and the sink gets the coded alert.
 *
 * startup/db is MOCKED (a sentinel; its factory counts loads): no pool exists
 * and nothing here can reach a database. lib/alerting is a recorder.
 * Mutation-checked by jest exit code (T2 report; T8d-3 lane C report).
 *
 * Run: npx jest tests/platformDb.test.js
 */
'use strict';

const mockLoads = { db: 0, ro: 0, report: 0 };
jest.mock('../startup/db', () => { mockLoads.db += 1; return { __pool: 'main' }; });
jest.mock('../startup/dbReadonly', () => { mockLoads.ro += 1; return { __pool: 'readonly' }; });
jest.mock('../startup/dbReport', () => { mockLoads.report += 1; return { __pool: 'report' }; });
jest.mock('../lib/alerting', () => ({ alert: jest.fn() }));

const tenant = require('../lib/tenant');
const tenantDb = require('../lib/tenantDb');
const platform = require('../lib/platformDb');
const { alert } = require('../lib/alerting');

const FULL = Object.freeze({ kind: 'k', title: 'the text SENTINEL-TEXT' });
const CODED = Object.freeze({ kind: 'k', title: 'a code' });
beforeEach(() => alert.mockReset());

test('requiring it loads no pool; the pool is looked up when platformDb() is called', () => {
  expect(mockLoads).toEqual({ db: 0, ro: 0, report: 0 });
  const sink = platform.platformDb();
  expect(mockLoads).toEqual({ db: 1, ro: 0, report: 0 });
  expect(sink).toBe(require('../startup/db'));
  expect(platform.platformDb()).toBe(sink);
  expect(mockLoads).toEqual({ db: 1, ro: 0, report: 0 });
});

test('it is the implicit tenant\'s main pool — the same object tenantDb hands out, known as that tenant\'s', () => {
  const sink = platform.platformDb();
  expect(sink).toBe(tenantDb.getDb(tenant.implicit()));
  expect(tenantDb.tenantOf(sink)).toBe(tenant.implicit());
});

describe('one tenant in the registry', () => {
  test('about(): the implicit tenant and "nobody" may be told in full; anything else is a code', () => {
    expect(tenant.all()).toHaveLength(1);
    expect(platform.about(tenant.implicit())).toEqual({ full: true, tenantId: 1 });
    expect(platform.about(null)).toEqual({ full: true, tenantId: null });
    expect(platform.about(undefined)).toEqual({ full: true, tenantId: null });
    // a look-alike is not the implicit tenant, whatever its id says
    expect(platform.about({ id: 1, slug: tenant.implicit().slug })).toEqual({ full: false, tenantId: null });
    expect(platform.about(0)).toEqual({ full: false, tenantId: null });
    expect(platform.about('1')).toEqual({ full: false, tenantId: null });
  });

  test('raise(): ONE alert, the full one, on the sink — for the implicit tenant and for nobody; no tenant handle is asked for', () => {
    const sink = { __pool: 'sink' };
    const getDb = jest.fn();
    for (const t of [tenant.implicit(), null, undefined]) {
      alert.mockReset();
      platform.raise(t, FULL, CODED, { platformDb: () => sink, getDb });
      expect(alert.mock.calls).toEqual([[sink, FULL]]);
    }
    expect(getDb).not.toHaveBeenCalled();
  });

  test('raise(): a look-alike tenant gets the coded alert on the sink, no database gets the text, the process log does', () => {
    const sink = { __pool: 'sink' };
    const getDb = jest.fn();
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      platform.raise({ id: 1, slug: 'x' }, FULL, CODED, { platformDb: () => sink, getDb });
      expect(alert.mock.calls).toEqual([[sink, CODED]]);
      expect(getDb).not.toHaveBeenCalled();
      expect(err.mock.calls.map((c) => c.join(' '))).toEqual(['[platformDb] k (no tenant): its text is in no database (nobody to write it for) —\nthe text SENTINEL-TEXT\nundefined']);
    } finally { err.mockRestore(); }
  });

  test('raise() for the implicit tenant or nobody prints nothing: the text is on the sink', () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const t of [tenant.implicit(), null]) platform.raise(t, FULL, CODED, { platformDb: () => ({}), getDb: jest.fn() });
      expect(err).not.toHaveBeenCalled();
    } finally { err.mockRestore(); }
  });

  test('raise() with no seams uses platformDb() and tenantDb.getDb', () => {
    platform.raise(tenant.implicit(), FULL, CODED);
    expect(alert.mock.calls).toEqual([[platform.platformDb(), FULL]]);
  });

  test('owns(): only the handle tenantDb handed out for the implicit tenant', () => {
    expect(platform.owns(platform.platformDb())).toBe(true);
    expect(platform.owns({ query: async () => [[]] })).toBe(false);
    expect(platform.owns(null)).toBe(false);
  });

  test('codeOf(): a code shaped like one, else an Error\'s class name, else "error" — never a message, never a free-form code', () => {
    expect(platform.codeOf(Object.assign(new Error('row 7 of SENTINEL'), { code: 'ER_DUP_ENTRY' }))).toBe('ER_DUP_ENTRY');
    expect(platform.codeOf({ code: 'ECONNRESET' })).toBe('ECONNRESET');
    expect(platform.codeOf(Object.assign(new Error('x'), { code: 'A'.repeat(60) }))).toBe('A'.repeat(60));
    expect(platform.codeOf(new TypeError('SENTINEL'))).toBe('TypeError');
    expect(platform.codeOf(new Error('SENTINEL'))).toBe('Error');
    // a code that is not shaped like one is not quoted: the class name answers instead
    for (const code of ['has spaces SENTINEL', 'A'.repeat(61), 'JaneRoe', 'jane_roe', 'ER-DUP', '9LIVES', 'A', 1062, { toString: () => 'ER_X' }]) {
      expect(platform.codeOf(Object.assign(new Error('x'), { code }))).toBe('Error');
      expect(platform.codeOf({ code })).toBe('error');
    }
    expect(platform.codeOf(Object.assign(new Error('x'), { errno: 1062 }))).toBe('Error');
    // a class named by its author is not a code either
    class JaneRoe extends Error {}
    class Sentinel_Error extends Error {}
    expect(platform.codeOf(new JaneRoe('x'))).toBe('error');
    expect(platform.codeOf(new Sentinel_Error('x'))).toBe('error');
    expect(platform.codeOf({ message: 'plain object', constructor: { name: 'TypeError' } })).toBe('error');
    expect(platform.codeOf({ message: 'plain object' })).toBe('error');
    expect(platform.codeOf('a string SENTINEL')).toBe('error');
    expect(platform.codeOf(false)).toBe('error');
    expect(platform.codeOf(null)).toBe('error');
    expect(platform.codeOf(undefined)).toBe('error');
    const hostile = {}; Object.defineProperty(hostile, 'code', { get() { throw new Error('getter'); } });
    expect(platform.codeOf(hostile)).toBe('error');
  });
});

test('it does not follow the ambient: inside another tenant\'s run it is still the platform\'s', () => {
  const other = tenant._test({ add: { id: 2, slug: 'second' } });
  const inOther = tenant.run(other, () => platform.platformDb());
  expect(inOther).toBe(require('../startup/db'));
  expect(tenant.run(tenant.implicit(), () => platform.platformDb())).toBe(inOther);
});

describe('two tenants in the registry', () => {
  const second = () => tenant.all().find((t) => t.id === 2);

  test('about(): the implicit tenant in full; the other tenant and "nobody" as codes', () => {
    expect(tenant.all()).toHaveLength(2);
    expect(platform.about(tenant.implicit())).toEqual({ full: true, tenantId: 1 });
    expect(platform.about(second())).toEqual({ full: false, tenantId: 2 });
    expect(platform.about(null)).toEqual({ full: false, tenantId: null });
    expect(platform.about(undefined)).toEqual({ full: false, tenantId: null });
    expect(platform.about({ id: 2, slug: 'second' })).toEqual({ full: false, tenantId: null });
  });

  test('raise() for the other tenant: the coded alert on the sink FIRST, then the full one on that tenant\'s own handle', () => {
    const sink = { __pool: 'sink' };
    const own = { __pool: 'tenant 2' };
    const getDb = jest.fn(() => own);
    platform.raise(second(), FULL, CODED, { platformDb: () => sink, getDb });
    expect(alert.mock.calls).toEqual([[sink, CODED], [own, FULL]]);
    expect(getDb.mock.calls).toEqual([[second()]]);
  });

  test('raise() for nobody, with two tenants: the coded alert on the sink, the text in no database — and in the process log', () => {
    const sink = { __pool: 'sink' };
    const getDb = jest.fn();
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      platform.raise(null, { ...FULL, message: 'a stack SENTINEL-STACK' }, CODED, { platformDb: () => sink, getDb });
      expect(alert.mock.calls).toEqual([[sink, CODED]]);
      expect(getDb).not.toHaveBeenCalled();
      expect(err.mock.calls.map((c) => c.join(' '))).toEqual(['[platformDb] k (no tenant): its text is in no database (nobody to write it for) —\nthe text SENTINEL-TEXT\na stack SENTINEL-STACK']);
    } finally { err.mockRestore(); }
  });

  test('raise() for the other tenant, written: nothing is printed', () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      platform.raise(second(), FULL, CODED, { platformDb: () => ({}), getDb: () => ({}) });
      expect(err).not.toHaveBeenCalled();
    } finally { err.mockRestore(); }
  });

  test('raise() for the implicit tenant is unchanged by a second tenant: one full alert on the sink', () => {
    const sink = { __pool: 'sink' };
    const getDb = jest.fn();
    platform.raise(tenant.implicit(), FULL, CODED, { platformDb: () => sink, getDb });
    expect(alert.mock.calls).toEqual([[sink, FULL]]);
    expect(getDb).not.toHaveBeenCalled();
  });

  test('raise(): a tenant handle that cannot be had, or a write that rejects, never throws; the failure is logged by CODE and the alert\'s own text is printed', async () => {
    const sink = { __pool: 'sink' };
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const boom = Object.assign(new Error('no database for SENTINEL-TEXT'), { code: 'TENANT_NO_DB' });
      expect(() => platform.raise(second(), FULL, CODED, { platformDb: () => sink, getDb: () => { throw boom; } })).not.toThrow();
      expect(alert.mock.calls).toEqual([[sink, CODED]]);
      expect(err.mock.calls.map((c) => c.join(' '))).toEqual([
        "[platformDb] tenant 2's own k alert could not be written: TENANT_NO_DB",
        '[platformDb] k (tenant 2): its text is in no database (its own database cannot be had) —\nthe text SENTINEL-TEXT\nundefined',
      ]);

      err.mockClear(); alert.mockReset();
      alert.mockImplementation((db) => (db === sink ? undefined : Promise.reject(Object.assign(new Error('SENTINEL-TEXT'), { code: 'ER_X' }))));
      expect(() => platform.raise(second(), FULL, CODED, { platformDb: () => sink, getDb: () => ({}) })).not.toThrow();
      await new Promise((r) => setImmediate(r));
      expect(err.mock.calls.map((c) => c.join(' '))).toEqual([
        "[platformDb] tenant 2's own k alert failed: ER_X",
        '[platformDb] k (tenant 2): its text is in no database (its own write failed) —\nthe text SENTINEL-TEXT\nundefined',
      ]);
    } finally { err.mockRestore(); }
  });

  test('owns(): not the second tenant\'s handle', () => {
    expect(platform.owns(platform.platformDb())).toBe(true);
  });
});

test('the module is frozen and exports exactly these', () => {
  expect(Object.isFrozen(platform)).toBe(true);
  expect(Object.keys(platform)).toEqual(['sinkOwner', 'isSinkOwner', 'platformDb', 'owns', 'wiredDb', 'ownsWired', 'platformNow', 'about', 'codeOf', 'raise', '_test', 'FALLBACK_ERROR_MS', 'FALLBACK_BOOT_GRACE_MS']);
  expect(() => { 'use strict'; platform.platformDb = () => ({}); }).toThrow(TypeError);
});
