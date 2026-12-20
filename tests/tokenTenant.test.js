// tests/tokenTenant.test.js
//
/**
 * Tenancy T6 — lib/tokenTenant.js, the one module that owns the tenant claim.
 *
 * The module is real, lib/tenant is real (a second tenant is registered
 * through its jest-only seam, half-way down this file: the first describes
 * run while the registry holds ONE tenant, which is when the jest allowance
 * for a holder with no tenant applies).
 *
 * What the allowance is NOT is proven outside jest: tests/fixtures/
 * tokenTenantNoJest.fixture.js runs in a plain node child, where neither
 * NODE_ENV=test nor JEST_WORKER_ID is set, and reports what the module and
 * the functions built on it do with no tenant. It reaches no pool (the three
 * pool modules are replaced in its module cache before anything loads).
 *
 * No test here reaches a database. Mutation-checked by jest exit code (T6 report).
 *
 * Run: npx jest tests/tokenTenant.test.js
 */
'use strict';

process.env.JWT_SECRET = 'token-tenant-t6-test-secret';

const path = require('path');
const { execFileSync } = require('child_process');
const jwt = require('jsonwebtoken');

const tenant = require('../lib/tenant');
const tokenTenant = require('../lib/tokenTenant');

const A = tenant.implicit();
let B;                                             // registered below

let errors;
beforeEach(() => { errors = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { errors.mockRestore(); });
const logged = () => errors.mock.calls.map((c) => c.join(' '));

const NOT_TENANTS = [undefined, null, 1, '1', {}, { id: 1, slug: '4lsg' }, { ...tenant.implicit() }, [], true];

describe('the surface', () => {
  test('exactly these functions, frozen, and no test seam', () => {
    expect(Object.keys(tokenTenant).sort()).toEqual(
      ['check', 'checkRequest', 'forVerify', 'legacyAllowed', 'macInput', 'ofArgument', 'ofHolder', 'ofRequest', 'stamp']);
    expect(Object.isFrozen(tokenTenant)).toBe(true);
    expect(tokenTenant._test).toBeUndefined();
  });
});

describe('with ONE registry tenant', () => {
  test('the registry holds one tenant here', () => {
    expect(tenant.all()).toEqual([A]);
  });

  test('stamp adds the tenant id as a number, on a copy', () => {
    const payload = { sub: 6, aud: 'staff' };
    const out = tokenTenant.stamp(payload, A);
    expect(out).toEqual({ sub: 6, aud: 'staff', tn: 1 });
    expect(typeof out.tn).toBe('number');
    expect(payload).toEqual({ sub: 6, aud: 'staff' });          // the caller's object is untouched
  });

  test('stamp refuses a non-tenant, a non-object payload and a payload already stamped', () => {
    for (const t of NOT_TENANTS) expect(() => tokenTenant.stamp({ sub: 1 }, t)).toThrow(TypeError);
    for (const p of [undefined, null, 'x', 5, [], true]) expect(() => tokenTenant.stamp(p, A)).toThrow(TypeError);
    expect(() => tokenTenant.stamp({ sub: 1, tn: 1 }, A)).toThrow(/already carries/);
    expect(() => tokenTenant.stamp({ sub: 1, tn: undefined }, A)).toThrow(/already carries/);
  });

  test('check, macInput and legacyAllowed throw on anything that is not a registry tenant', () => {
    for (const t of NOT_TENANTS) {
      expect(() => tokenTenant.check({ tn: 1 }, t)).toThrow(TypeError);
      expect(() => tokenTenant.macInput(t, 'x')).toThrow(TypeError);
      expect(() => tokenTenant.legacyAllowed(t)).toThrow(TypeError);
    }
    expect(logged()).toEqual([]);
  });

  test('check: this tenant\'s claim passes, silently', () => {
    expect(tokenTenant.check(tokenTenant.stamp({ sub: 1 }, A), A)).toBe(true);
    expect(logged()).toEqual([]);
  });

  test('check: a claimless payload passes on the implicit tenant (a token from before T6)', () => {
    expect(tokenTenant.legacyAllowed(A)).toBe(true);
    expect(tokenTenant.check({ sub: 1, aud: 'staff' }, A)).toBe(true);
    expect(logged()).toEqual([]);
  });

  test.each([
    ['the string "1"', '1'], ['null', null], ['undefined', undefined], ['0', 0], ['-1', -1], ['1.5', 1.5],
    ['true', true], ['an object', { id: 1 }], ['an array', [1]], ['another id', 2], ['NaN', NaN],
  ])('check: a claim that is %s is a mismatch, not "no claim" — even on the implicit tenant', (_n, v) => {
    expect(tokenTenant.check({ sub: 1, tn: v }, A)).toBe(false);
    expect(logged()).toHaveLength(1);
  });

  test('check: a payload that is not an object is refused', () => {
    for (const p of [undefined, null, 'tn', 7, []]) expect(tokenTenant.check(p, A)).toBe(false);
  });

  test('the refusal line carries ids only — never the claim\'s value, never the payload', () => {
    tokenTenant.check({ sub: 'SECRET-SUB', tn: 2 }, A);
    tokenTenant.check({ sub: 'SECRET-SUB', tn: 'evil\ninjected line' }, A);
    tokenTenant.check({ sub: 'SECRET-SUB', tn: { toString: () => 'boom' } }, A);
    expect(logged()).toEqual([
      '[auth] token of tenant 2 on tenant 1',
      '[auth] token of tenant invalid on tenant 1',
      '[auth] token of tenant invalid on tenant 1',
    ]);
  });

  test('macInput frames the tenant id in front of the text; the text must be a string', () => {
    expect(tokenTenant.macInput(A, '1766188800000')).toBe('tn=1;1766188800000');
    for (const x of [undefined, null, 5, {}, Buffer.from('a')]) expect(() => tokenTenant.macInput(A, x)).toThrow(TypeError);
  });

  describe('a holder with NO tenant (the jest allowance — one tenant only)', () => {
    test('ofRequest / ofArgument / forVerify answer the implicit tenant', () => {
      expect(tokenTenant.ofRequest({})).toBe(A);
      expect(tokenTenant.ofRequest({ tenant: undefined })).toBe(A);
      expect(tokenTenant.ofRequest({ tenant: null })).toBe(A);
      expect(tokenTenant.ofArgument(undefined)).toBe(A);
      expect(tokenTenant.ofArgument(null)).toBe(A);
      expect(tokenTenant.forVerify({})).toBe(A);
      expect(tokenTenant.forVerify(undefined)).toBe(A);
      expect(logged()).toEqual([]);
    });

    test('a tenant that is PRESENT but not a registry tenant is refused all the same', () => {
      for (const t of NOT_TENANTS.filter((x) => x !== undefined && x !== null)) {
        expect(() => tokenTenant.ofRequest({ tenant: t })).toThrow(TypeError);
        expect(() => tokenTenant.ofArgument(t)).toThrow(TypeError);
        expect(tokenTenant.forVerify({ tenant: t })).toBeNull();
        expect(tokenTenant.checkRequest({ sub: 1 }, { tenant: t })).toBe(false);
      }
    });

    test('checkRequest: the implicit tenant\'s token and a claimless one pass', () => {
      expect(tokenTenant.checkRequest(tokenTenant.stamp({ sub: 1 }, A), {})).toBe(true);
      expect(tokenTenant.checkRequest({ sub: 1 }, {})).toBe(true);
    });
  });
});

describe('with TWO registry tenants', () => {
  beforeAll(() => { B = tenant._test({ add: { id: 2, slug: 'second' } }); });

  test('the registry holds two', () => {
    expect(tenant.all()).toEqual([A, B]);
  });

  test('each tenant\'s token passes on its own tenant and is refused on the other, both ways', () => {
    const a = tokenTenant.stamp({ sub: 1 }, A);
    const b = tokenTenant.stamp({ sub: 1 }, B);
    expect([a.tn, b.tn]).toEqual([1, 2]);
    expect(tokenTenant.check(a, A)).toBe(true);
    expect(tokenTenant.check(b, B)).toBe(true);
    expect(logged()).toEqual([]);
    expect(tokenTenant.check(a, B)).toBe(false);
    expect(tokenTenant.check(b, A)).toBe(false);
    expect(logged()).toEqual(['[auth] token of tenant 1 on tenant 2', '[auth] token of tenant 2 on tenant 1']);
  });

  test('a claimless payload is refused on the second tenant, always; still accepted on the implicit one', () => {
    expect(tokenTenant.legacyAllowed(B)).toBe(false);
    expect(tokenTenant.check({ sub: 1 }, B)).toBe(false);
    expect(logged()).toEqual(['[auth] token of tenant none on tenant 2']);
    expect(tokenTenant.legacyAllowed(A)).toBe(true);
    expect(tokenTenant.check({ sub: 1 }, A)).toBe(true);
  });

  test('check compares with the tenant it is GIVEN, not with the token\'s own claim', () => {
    // a payload that agrees with itself and names a tenant that exists
    expect(tokenTenant.check({ sub: 1, tn: 2 }, A)).toBe(false);
    expect(tokenTenant.check({ sub: 1, tn: 1 }, B)).toBe(false);
  });

  test('a forged claim fails on the signature before the claim is ever read', () => {
    const real = jwt.sign(tokenTenant.stamp({ sub: 1 }, A), process.env.JWT_SECRET, { expiresIn: 60 });
    const [h, , s] = real.split('.');
    const forgedBody = Buffer.from(JSON.stringify({ ...jwt.decode(real), tn: 2 })).toString('base64url');
    expect(() => jwt.verify(`${h}.${forgedBody}.${s}`, process.env.JWT_SECRET)).toThrow(/invalid signature/);
  });

  test('the two tenants\' MAC inputs differ, and neither equals an unframed input', () => {
    const a = tokenTenant.macInput(A, 'x');
    const b = tokenTenant.macInput(B, 'x');
    expect(a).not.toBe(b);
    expect([a, b]).toEqual(['tn=1;x', 'tn=2;x']);
    // an id cannot be extended into another tenant's frame: digits end at the first ';'
    expect(tokenTenant.macInput(A, '2;x')).not.toBe(tokenTenant.macInput(tenant.byId(2), 'x'));
  });

  describe('a holder with NO tenant, once there are two — no allowance, jest or not', () => {
    test('ofRequest and ofArgument throw', () => {
      expect(() => tokenTenant.ofRequest({})).toThrow(TypeError);
      expect(() => tokenTenant.ofRequest(undefined)).toThrow(TypeError);
      expect(() => tokenTenant.ofArgument(undefined)).toThrow(TypeError);
      expect(() => tokenTenant.ofArgument(null)).toThrow(TypeError);
    });

    test('forVerify answers null and says where; checkRequest answers false', () => {
      expect(tokenTenant.forVerify({ method: 'GET', originalUrl: '/api/x?token=SECRET', headers: { authorization: 'Bearer SECRET' } })).toBeNull();
      expect(tokenTenant.forVerify({ via: 'casey' })).toBeNull();
      expect(tokenTenant.forVerify(undefined)).toBeNull();
      expect(tokenTenant.checkRequest(tokenTenant.stamp({ sub: 1 }, A), {})).toBe(false);
      expect(logged()).toEqual([
        '[auth] no registry tenant at a token check (GET /api/x) — refused',      // the path, never the query string
        '[auth] no registry tenant at a token check (ctx casey) — refused',
        '[auth] no registry tenant at a token check (unknown) — refused',
        '[auth] no registry tenant at a token check (unknown) — refused',
      ]);
      expect(logged().join('\n')).not.toMatch(/SECRET/);
    });

    test('ofHolder answers what forVerify answers, and says nothing', () => {
      for (const h of [{ method: 'GET', originalUrl: '/x' }, { via: 'casey' }, undefined, null, {}, { tenant: { id: 1, slug: '4lsg' } }]) expect(tokenTenant.ofHolder(h)).toBeNull();
      expect(tokenTenant.ofHolder({ tenant: A })).toBe(A);
      expect(tokenTenant.ofHolder({ tenant: B })).toBe(B);
      expect(logged()).toEqual([]);
    });

    test('a named tenant resolves to itself', () => {
      expect(tokenTenant.ofRequest({ tenant: B })).toBe(B);
      expect(tokenTenant.ofArgument(A)).toBe(A);
      expect(tokenTenant.forVerify({ tenant: B })).toBe(B);
      expect(tokenTenant.checkRequest(tokenTenant.stamp({ sub: 1 }, B), { tenant: B })).toBe(true);
      expect(tokenTenant.checkRequest(tokenTenant.stamp({ sub: 1 }, B), { tenant: A })).toBe(false);
    });
  });
});

describe('outside jest (a plain node child): the allowance does not exist', () => {
  let out;
  beforeAll(() => {
    // no NODE_ENV, no JEST_WORKER_ID. The at-rest key is a made-up one: a module the
    // booking router loads refuses to load without it.
    const env = { PATH: process.env.PATH, JWT_SECRET: 'token-tenant-fixture-secret',
      CREDENTIALS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') };
    const raw = execFileSync(process.execPath, [path.join(__dirname, 'fixtures', 'tokenTenantNoJest.fixture.js')],
      { env, encoding: 'utf8', timeout: 60000 });
    out = JSON.parse(raw.trim().split('\n').pop());
  }, 70000);

  test('the child ran without the jest markers, with one tenant, and reached no pool', () => {
    expect(out.env).toEqual({ NODE_ENV: null, JEST_WORKER_ID: null });
    expect(out.tenants).toBe(1);
    expect(out.tenantSeam).toBe(false);
    expect(out.poolQueries).toBe(0);
  });

  test('with ONE tenant and no tenant handed in: mints throw, verifies answer invalid', () => {
    expect(out.ofRequest).toBe('TypeError');
    expect(out.ofArgument).toBe('TypeError');
    expect(out.forVerify).toBeNull();
    expect(out.checkRequest).toBe(false);
    expect(out.mintElevationToken).toBe('TypeError');
    expect(out.verifyElevationToken).toBe(false);
    expect(out.verifyElevationTokenNamed).toBe(true);          // the same token, with its tenant named
    expect(out.verifyPin).toBe('TypeError');
    expect(out.verifyPinQueries).toBe(0);                      // refused before a PIN row is read
    expect(out.ticketSign).toBe('TypeError');
    expect(out.ticketVerify).toEqual({ status: 400, message: 'the upload ticket is invalid or has expired — start the upload again' });
    expect(out.ticketVerifyNamed).toBe('/a/b.pdf');
    expect(out.signTs).toBe('TypeError');
  });

  test('the real clock, the real claim: a named tenant works exactly as under jest', () => {
    expect(out.stamped).toEqual({ sub: 1, tn: 1 });
    expect(out.checkNamed).toBe(true);
    expect(out.claimlessOnImplicit).toBe(true);
  });
});
