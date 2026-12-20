// tests/tenantFor.test.js
//
/**
 * Tenancy T4 — lib/tenantDb.js tenantFor(handle, what, { tenant, strict }):
 * the ONE answer to "whose cache entry is this" for a cache that is handed a
 * db. Order: the tenant the caller names, the tenant the handle was handed
 * out for, the ambient — any two known and different is TENANT_MISMATCH —
 * and, with none of them, the registry's only tenant while it holds one
 * (counted, like the config caches' bare reads) and NO_TENANT once it holds
 * two. `strict` never takes the one-tenant answer.
 *
 * The three startup/ pool modules are MOCKED sentinels: no pool exists and
 * nothing here can reach a database (on a dev machine 127.0.0.1:3306 is
 * production).
 *
 * LIMIT: before T8 lib/tenantDb hands out a pool for the implicit tenant
 * only, so "a handle known to belong to the SECOND tenant" cannot be built
 * here. Every mismatch below has the implicit tenant on the handle's side.
 *
 * The one-tenant block runs FIRST: a registered tenant cannot be removed.
 * Site NAMES of the counted answer are proven in plain node
 * (tests/tenant.test.js, tests/fixtures/noAmbientSites.fixture.js).
 *
 * Mutation-checked by jest exit code (T4a report).
 *
 * Run: npx jest tests/tenantFor.test.js
 */
'use strict';

jest.mock('../startup/db', () => ({ __pool: 'main' }));
jest.mock('../startup/dbReadonly', () => ({ __pool: 'readonly' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'report' }));

const tenant = require('../lib/tenant');
const tenantDb = require('../lib/tenantDb');

const A = tenant.implicit();
const fake = () => ({ query: jest.fn() });
const coded = (fn) => { try { fn(); } catch (e) { return e.code || e.constructor.name; } return 'returned'; };

let logSpy;
beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => { logSpy.mockRestore(); tenant._test({ countNoAmbient: false, resetNoAmbient: true }); });

describe('one tenant in the registry', () => {
  test('a handle nobody can name a tenant for, outside any run: the only tenant — synchronously, and counted under tenantFor:<what>', () => {
    expect(tenant.all()).toEqual([A]);
    tenant._test({ countNoAmbient: true, resetNoAmbient: true });
    const got = tenantDb.tenantFor(fake(), 'someCache.read');
    expect(got).toBe(A);
    expect(tenant.noAmbientSites().calls).toBe(1);
    expect(logSpy.mock.calls.map((c) => c[0]).filter((l) => /^\[tenant\] no ambient: /.test(l))).toHaveLength(1);
  });

  test('a known handle, a named tenant or an ambient is NOT counted: nothing was guessed', () => {
    tenant._test({ countNoAmbient: true, resetNoAmbient: true });
    expect(tenantDb.tenantFor(tenantDb.getDb(A), 'x')).toBe(A);
    expect(tenantDb.tenantFor(fake(), 'x', { tenant: A })).toBe(A);
    expect(tenant.run(A, () => tenantDb.tenantFor(fake(), 'x'))).toBe(A);
    expect(tenant.noAmbientSites().calls).toBe(0);
  });

  test('strict: nothing names the tenant → NO_TENANT even with one tenant; a handle or an ambient still answers', () => {
    expect(coded(() => tenantDb.tenantFor(fake(), 'x', { strict: true }))).toBe('NO_TENANT');
    expect(coded(() => tenantDb.tenantFor(null, 'x', { strict: true }))).toBe('NO_TENANT');
    expect(tenantDb.tenantFor(tenantDb.getDb(A), 'x', { strict: true })).toBe(A);
    expect(tenant.run(A, () => tenantDb.tenantFor(fake(), 'x', { strict: true }))).toBe(A);
  });

  test('a named tenant that is not from the registry is a TypeError — a look-alike never keys a cache', () => {
    for (const bad of [{ id: 1, slug: A.slug }, 'x', 1, true, 0, false, '', NaN]) {
      expect(() => tenantDb.tenantFor(fake(), 'someCache.read', { tenant: bad })).toThrow(TypeError);
    }
    expect(() => tenantDb.tenantFor(fake(), 'someCache.read', { tenant: { id: 1 } })).toThrow(/someCache\.read.*not a tenant from the registry/);
    // null / undefined mean "none named", not a bad one
    expect(tenantDb.tenantFor(fake(), 'x', { tenant: null })).toBe(A);
    expect(tenantDb.tenantFor(fake(), 'x', { tenant: undefined })).toBe(A);
    expect(tenantDb.tenantFor(fake(), 'x', {})).toBe(A);
  });
});

describe('two tenants in the registry', () => {
  let B;
  let handleA;
  beforeAll(() => { B = tenant._test({ add: { id: 2, slug: 'tenant-two' } }); handleA = tenantDb.getDb(A); });

  test('nothing derivable → NO_TENANT, strict or not: it never picks one', () => {
    expect(tenant.all()).toEqual([A, B]);
    expect(coded(() => tenantDb.tenantFor(fake(), 'x'))).toBe('NO_TENANT');
    expect(coded(() => tenantDb.tenantFor(fake(), 'x', { strict: true }))).toBe('NO_TENANT');
    expect(coded(() => tenantDb.tenantFor(undefined, 'x'))).toBe('NO_TENANT');
  });

  test('each source alone answers', () => {
    expect(tenantDb.tenantFor(fake(), 'x', { tenant: B })).toBe(B);                    // named
    expect(tenantDb.tenantFor(handleA, 'x')).toBe(A);                                   // the handle
    expect(tenant.run(B, () => tenantDb.tenantFor(fake(), 'x'))).toBe(B);               // the ambient
  });

  test('agreeing sources answer; an inner run wins over the outer', () => {
    expect(tenant.run(A, () => tenantDb.tenantFor(handleA, 'x', { tenant: A }))).toBe(A);
    expect(tenant.run(B, () => tenantDb.tenantFor(fake(), 'x', { tenant: B }))).toBe(B);
    expect(tenant.run(A, () => tenant.run(B, () => tenantDb.tenantFor(fake(), 'x')))).toBe(B);
  });

  test.each([
    ['the handle vs the ambient', () => tenant.run(B, () => tenantDb.tenantFor(handleA, 'c.read')), /^c\.read: the db handle belongs to tenant 1 but the ambient tenant is 2$/],
    ['the named vs the handle', () => tenantDb.tenantFor(handleA, 'c.read', { tenant: B }), /^c\.read: the tenant named is tenant 2 but the db handle is tenant 1$/],
    ['the named vs the ambient', () => tenant.run(A, () => tenantDb.tenantFor(fake(), 'c.read', { tenant: B })), /^c\.read: the tenant named is tenant 2 but the ambient tenant is tenant 1$/],
    ['the named vs the ambient, the handle agreeing with the named', () => tenant.run(B, () => tenantDb.tenantFor(handleA, 'c.read', { tenant: A })), /^c\.read: the tenant named is tenant 1 but the ambient tenant is tenant 2$/],
  ])('two sources that DISAGREE — %s — throw TENANT_MISMATCH naming both', (_name, fn, message) => {
    let err;
    try { fn(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('TENANT_MISMATCH');
    expect(err.message).toMatch(message);
  });

  test('it reads the ambient of its CALLER when called before the first await — the reason a cache asks first', async () => {
    const seen = [];
    async function cacheRead(db) {
      const t = tenantDb.tenantFor(db, 'c.read');
      await new Promise((r) => setImmediate(r));
      seen.push(t.id);
    }
    await Promise.all([tenant.run(A, () => cacheRead(fake())), tenant.run(B, () => cacheRead(fake()))]);
    expect(seen.sort()).toEqual([1, 2]);
  });
});
