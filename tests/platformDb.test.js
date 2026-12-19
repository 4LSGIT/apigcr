// tests/platformDb.test.js
//
/**
 * Tenancy P0, slice T2 — lib/platformDb.js: the database application faults
 * are written to. Until `yc_master` exists it is the implicit tenant's main
 * pool, resolved at call time.
 *
 * startup/db is MOCKED (a sentinel; its factory counts loads): no pool exists
 * and nothing here can reach a database.
 * Mutation-checked by jest exit code (T2 report).
 *
 * Run: npx jest tests/platformDb.test.js
 */
'use strict';

const mockLoads = { db: 0, ro: 0, report: 0 };
jest.mock('../startup/db', () => { mockLoads.db += 1; return { __pool: 'main' }; });
jest.mock('../startup/dbReadonly', () => { mockLoads.ro += 1; return { __pool: 'readonly' }; });
jest.mock('../startup/dbReport', () => { mockLoads.report += 1; return { __pool: 'report' }; });

const tenant = require('../lib/tenant');
const tenantDb = require('../lib/tenantDb');
const platform = require('../lib/platformDb');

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

test('it does not follow the ambient: inside another tenant\'s run it is still the platform\'s', () => {
  const other = tenant._test({ add: { id: 2, slug: 'second' } });
  const inOther = tenant.run(other, () => platform.platformDb());
  expect(inOther).toBe(require('../startup/db'));
  expect(tenant.run(tenant.implicit(), () => platform.platformDb())).toBe(inOther);
});

test('the module is frozen and exports only platformDb', () => {
  expect(Object.isFrozen(platform)).toBe(true);
  expect(Object.keys(platform)).toEqual(['platformDb']);
  expect(() => { 'use strict'; platform.platformDb = () => ({}); }).toThrow(TypeError);
});
