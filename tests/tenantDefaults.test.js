// tests/tenantDefaults.test.js
//
// Tenancy T8d-1: lib/tenantDefaults.js — a 4LSG literal answers the implicit
// tenant ONLY. The tenant is the one cfg() would answer for
// (tenant.currentOrOnly): the ambient; with none, the registry's only tenant;
// with none and two tenants, NO_TENANT.
//
// A second tenant can be registered but never removed, so each describe loads
// its own registry (jest.resetModules + require inside). No waits.
'use strict';

const LITERAL = 'https://literal.example.test';   // stands for a 4LSG value; must never be logged or thrown

function fresh() {
  jest.resetModules();
  return { tenant: require('../lib/tenant'), defaults: require('../lib/tenantDefaults') };
}

let warn;
beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => warn.mockRestore());

describe('one tenant in the process (production today)', () => {
  test('no ambient: both give the literal — the very object, not a copy', () => {
    const { defaults } = fresh();
    const set = new Set(['x']);
    expect(defaults.implicitOnly(LITERAL, 'app_url')).toBe(LITERAL);
    expect(defaults.implicitOrThrow(LITERAL, 'app_url')).toBe(LITERAL);
    expect(defaults.implicitOnly(set, 'email_domains')).toBe(set);
    expect(defaults.implicitOrThrow(11, 'gcal_credential_id')).toBe(11);
    expect(warn).not.toHaveBeenCalled();
  });

  test('the implicit tenant ambient: the same', () => {
    const { tenant, defaults } = fresh();
    tenant.run(tenant.implicit(), () => {
      expect(defaults.implicitOnly(LITERAL, 'app_url')).toBe(LITERAL);
      expect(defaults.implicitOrThrow(LITERAL, 'app_url')).toBe(LITERAL);
    });
    expect(warn).not.toHaveBeenCalled();
  });

  test('the no-ambient tally lists the SITE that holds the literal, not lib/tenantDefaults.js', () => {
    const { tenant, defaults } = fresh();
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    tenant._test({ countNoAmbient: true, resetNoAmbient: true });
    try {
      (function aSiteWithALiteral() { defaults.implicitOnly(LITERAL, 'app_url'); })();
      (function anotherSite() { defaults.implicitOrThrow(LITERAL, 'gcal_credential_id'); })();
      const sites = tenant.noAmbientSites().sites.map(([s]) => s);
      expect(sites).toHaveLength(2);
      for (const s of sites) { expect(s).toMatch(/^tests\/tenantDefaults\.test\.js:/); expect(s).not.toMatch(/lib\/tenantDefaults/); }
    } finally {
      tenant._test({ countNoAmbient: false, resetNoAmbient: true });
      log.mockRestore();
    }
  });
});

describe('two tenants', () => {
  let tenant; let defaults; let B;
  beforeEach(() => {
    ({ tenant, defaults } = fresh());
    B = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
  });

  test('another tenant ambient: implicitOnly gives null and says why once per tenant and value — the key and the id, never the literal', () => {
    tenant.run(B, () => {
      expect(defaults.implicitOnly(LITERAL, 'app_url')).toBeNull();
      expect(defaults.implicitOnly(LITERAL, 'app_url')).toBeNull();
      expect(defaults.implicitOnly(LITERAL, 'email_it')).toBeNull();
    });
    expect(warn.mock.calls.map((c) => c.join(' '))).toEqual([
      '[tenantDefaults] "app_url" is not set or not loaded for tenant 2 and has no default — failing closed',
      '[tenantDefaults] "email_it" is not set or not loaded for tenant 2 and has no default — failing closed',
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('literal.example');
  });

  test('another tenant ambient: implicitOrThrow throws TENANT_SETTING_MISSING with the key and the id, never the literal', () => {
    let err;
    try { tenant.run(B, () => defaults.implicitOrThrow(LITERAL, 'app_url')); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    expect({ code: err.code, setting: err.setting, tenantId: err.tenantId, message: err.message })
      .toEqual({ code: 'TENANT_SETTING_MISSING', setting: 'app_url', tenantId: 2, message: '"app_url" is not set for tenant 2' });
    expect(String(err.stack)).not.toContain('literal.example');
  });

  test('the implicit tenant ambient still gets the literal, beside a second tenant', () => {
    tenant.run(tenant.implicit(), () => {
      expect(defaults.implicitOnly(LITERAL, 'app_url')).toBe(LITERAL);
      expect(defaults.implicitOrThrow(LITERAL, 'app_url')).toBe(LITERAL);
    });
    expect(warn).not.toHaveBeenCalled();
  });

  test('no ambient: NO_TENANT — the rule cfg() has, not a guess and not the literal', () => {
    for (const fn of [defaults.implicitOnly, defaults.implicitOrThrow]) {
      let err;
      try { fn(LITERAL, 'app_url'); } catch (e) { err = e; }
      expect(err && err.code).toBe('NO_TENANT');
    }
    const firmConfig = require('../lib/firmConfig');
    expect(() => firmConfig.cfg('app_url')).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
  });

  test('a look-alike of the implicit tenant is not it: only the registry\'s own object gets the literal', () => {
    // tenant.run refuses anything the registry did not make, so the only way to be "tenant 1" is to be it
    expect(() => tenant.run({ id: 1, slug: tenant.implicit().slug }, () => defaults.implicitOnly(LITERAL, 'app_url'))).toThrow(TypeError);
  });
});
