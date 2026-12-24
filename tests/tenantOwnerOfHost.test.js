// tests/tenantOwnerOfHost.test.js
//
/**
 * Tenancy T8c — lib/tenant.js ownerOfHost(): whose a NAME is, by the last
 * installed load. 'tenant' for an active tenant_hosts row of a non-implicit
 * tenant whose own row is 'active'; 'held' for every other name the load read
 * for a non-implicit tenant id (provisioning, suspended, set aside, a host row
 * that is not active or has a fault of its own); 'none' for everything else —
 * every row of tenant 1 included. And soleOrNull(), the entry's one-tenant
 * answer.
 *
 * Each test loads its own copy of lib/tenant.js (a registry is process
 * state) and installs loads through the registry's real write side
 * (claimRegistry().apply) — the function lib/tenantRegistry.js calls.
 * Mutation-checked by jest exit code (T8c report).
 */
'use strict';

function load({ database } = {}) {
  let t;
  const keep = { TENANT_SLUG: process.env.TENANT_SLUG, database: process.env.database };
  delete process.env.TENANT_SLUG;
  if (database === undefined) delete process.env.database; else process.env.database = database;
  try { jest.isolateModules(() => { t = require('../lib/tenant'); }); } finally {
    for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
  }
  return t;
}

const row = (id, slug, db_name, status = 'active') => ({ id, slug, db_name, status, credential_ref: null });
const host = (hostname, tenant_id, status = 'active', role = 'app', kind = 'platform') => ({ hostname, tenant_id, role, kind, status });
const ONE = row(1, '4lsg', 'yc_one');
const NONE = { kind: 'none' };

// One load with every kind of name in it.
const TENANTS = [
  ONE,
  row(2, 'two', 'yc_two'),
  row(3, 'three', 'yc_three', 'provisioning'),
  row(4, 'four', 'yc_four', 'suspended'),
  row(5, 'five', 'YC_Five'),                 // set aside: bad_db_name — its object is made
  row(6, 'www', 'yc_six'),                   // set aside: reserved_slug — NO object is made
];
const HOSTS = [
  host('app.4lsg.com', 1),
  host('one.example.test', 1, 'active', 'public', 'custom'),
  host('two.example.test', 2),
  host('pages.two.example.test', 2, 'active', 'public', 'custom'),
  host('two-pending.example.test', 2, 'pending'),
  host('two-off.example.test', 2, 'off'),
  host('three.example.test', 3),
  host('four.example.test', 4),
  host('five.example.test', 5),
  host('six.example.test', 6),
];

function loaded(tenants = TENANTS, hosts = HOSTS) {
  const t = load({ database: 'yc_one' });
  const port = t.claimRegistry();
  const res = port.apply({ tenants, hosts });
  return { t, port, res };
}

describe('no load installed (MASTER_DATABASE unset)', () => {
  test('every name is nobody\'s, whatever it is; the implicit tenant is the sole tenant', () => {
    const t = load();
    for (const h of ['app.4lsg.com', '4lsg.com', 'two.example.test', '127.0.0.1', '', undefined, null, 0, [], {}]) {
      expect(t.ownerOfHost(h)).toEqual(NONE);
    }
    expect(t.soleOrNull()).toBe(t.implicit());
  });
});

describe('one load, every kind of name', () => {
  const { t, res } = loaded();

  test('the fixture is what it says', () => {
    expect(res.live.map((x) => x.id)).toEqual([1, 2, 4]);
    expect(res.quarantined).toEqual([{ id: 5, rule: 'bad_db_name' }, { id: 6, rule: 'reserved_slug' }]);
    expect(res.made.map((x) => x.id)).toEqual([2, 3, 4, 5]);        // 6 has no object
  });

  test('an ACTIVE host row of an ACTIVE non-implicit tenant → that tenant: the registry\'s own object, frozen', () => {
    for (const name of ['two.example.test', 'pages.two.example.test']) {
      const o = t.ownerOfHost(name);
      expect(o.kind).toBe('tenant');
      expect(o.tenant).toBe(t.byId(2));
      expect(Object.keys(o).sort()).toEqual(['kind', 'tenant']);
      expect(Object.isFrozen(o)).toBe(true);
    }
  });

  test('EVERY tenant_hosts row of tenant 1 is nobody\'s: tenant 1 is never resolved from the registry', () => {
    expect(t.ownerOfHost('app.4lsg.com')).toEqual(NONE);
    expect(t.ownerOfHost('one.example.test')).toEqual(NONE);
    // …though the record still carries them (T8a)
    expect(t.record(t.implicit()).hosts.map((h) => h.hostname)).toEqual(['app.4lsg.com', 'one.example.test']);
  });

  test.each([
    ['a host row that is pending', 'two-pending.example.test', 2],
    ['a host row that is off', 'two-off.example.test', 2],
    ['a provisioning tenant\'s active host', 'three.example.test', 3],
    ['a SUSPENDED tenant\'s active host (live, and not served)', 'four.example.test', 4],
    ['a tenant set aside for its own row (its object exists)', 'five.example.test', 5],
    ['a tenant set aside with no object at all (a reserved slug)', 'six.example.test', 6],
  ])('%s → held, naming the tenant id and no tenant object', (_label, name, id) => {
    const o = t.ownerOfHost(name);
    expect(o).toEqual({ kind: 'held', tenantId: id });
    expect(Object.isFrozen(o)).toBe(true);
  });

  test('a name in no row is nobody\'s', () => {
    for (const name of ['unknown.example.test', 'example.test', 'two.example.test.evil.example.test', 'xtwo.example.test']) {
      expect([name, t.ownerOfHost(name)]).toEqual([name, NONE]);
    }
  });

  test('the asked name is compared lower-case, without a port or trailing dots', () => {
    for (const name of ['TWO.Example.Test', 'two.example.test:443', ' two.example.test ', 'two.example.test.', 'Two.Example.Test.:8443']) {
      expect([name, t.ownerOfHost(name).kind]).toEqual([name, 'tenant']);
    }
    for (const name of ['THREE.example.test:80', 'four.example.test.']) expect([name, t.ownerOfHost(name).kind]).toEqual([name, 'held']);
  });

  test('a second OBJECT — any status — ends the entry\'s one-tenant answer', () => {
    expect(t.soleOrNull()).toBeNull();
    const only = loaded([ONE, row(2, 'two', 'yc_two', 'provisioning')], []);
    expect(only.res.live.map((x) => x.id)).toEqual([1]);
    expect(only.t.soleOrNull()).toBeNull();
    const alone = loaded([ONE], [host('app.4lsg.com', 1)]);
    expect(alone.t.soleOrNull()).toBe(alone.t.implicit());
  });
});

describe('a host row with a fault of its own', () => {
  test('a bad role / kind / status sets its tenant aside — and the name, with every other name of that tenant, is held', () => {
    for (const bad of [
      { hostname: 'two-bad.example.test', tenant_id: 2, role: 'admin', kind: 'platform', status: 'active' },
      { hostname: 'two-bad.example.test', tenant_id: 2, role: 'app', kind: 'vanity', status: 'active' },
      { hostname: 'two-bad.example.test', tenant_id: 2, role: 'app', kind: 'platform', status: 'Active' },
    ]) {
      const { t, res } = loaded([ONE, row(2, 'two', 'yc_two')], [host('two.example.test', 2), bad]);
      expect(res.quarantined.map((q) => q.id)).toEqual([2]);
      expect(t.ownerOfHost('two-bad.example.test')).toEqual({ kind: 'held', tenantId: 2 });
      expect(t.ownerOfHost('two.example.test')).toEqual({ kind: 'held', tenantId: 2 });
    }
  });

  test('a name not in normal form: held under its lower-case spelling when that is a host name', () => {
    const { t, res } = loaded([ONE, row(2, 'two', 'yc_two')], [host('two.example.test', 2), host('Shout-Two.Example.TEST', 2)]);
    expect(res.quarantined).toEqual([{ id: 2, rule: 'host_not_normal' }]);
    expect(t.ownerOfHost('shout-two.example.test')).toEqual({ kind: 'held', tenantId: 2 });
    expect(t.ownerOfHost('SHOUT-two.example.test')).toEqual({ kind: 'held', tenantId: 2 });
  });

  test('…and never kept when it is no host name at all: an IP literal, localhost, a port — the app\'s own loopback address is nobody\'s', () => {
    for (const junk of ['127.0.0.1', 'localhost', '127.0.0.1:8080', 'two.example.test:8080', '::1', 'a b.example.test', '']) {
      const { t, res } = loaded([ONE, row(2, 'two', 'yc_two')], [host(junk, 2)]);
      expect(res.quarantined).toEqual([{ id: 2, rule: 'host_not_normal' }]);
      for (const asked of [junk, '127.0.0.1', '127.0.0.1:8080', 'localhost', 'localhost:8080']) {
        expect([junk, asked, t.ownerOfHost(asked)]).toEqual([junk, asked, NONE]);
      }
    }
  });

  test('a misspelt row never displaces a row in normal form, whichever order they come in', () => {
    const rows = [host('Two.Example.Test', 3), host('two.example.test', 2)];
    for (const hosts of [rows, [...rows].reverse()]) {
      const { t } = loaded([ONE, row(2, 'two', 'yc_two'), row(3, 'three', 'yc_three')], hosts);
      const o = t.ownerOfHost('two.example.test');
      expect(o.kind).toBe('tenant');
      expect(o.tenant.id).toBe(2);
    }
  });

  test('a misspelt row of TENANT 1 refuses the load, as before — and is never a held name', () => {
    const t = load({ database: 'yc_one' });
    const port = t.claimRegistry();
    expect(() => port.apply({ tenants: [ONE], hosts: [host('App.4LSG.com', 1)] })).toThrow(expect.objectContaining({ code: 'TENANT_REGISTRY_REFUSED', rule: 'host_not_normal' }));
    expect(t.ownerOfHost('app.4lsg.com')).toEqual(NONE);
  });
});

describe('from one load to the next', () => {
  test('the names follow the load: activated, suspended, the row moved, the row gone', () => {
    const { t, port } = loaded([ONE, row(2, 'two', 'yc_two', 'provisioning')], [host('two.example.test', 2)]);
    expect(t.ownerOfHost('two.example.test')).toEqual({ kind: 'held', tenantId: 2 });
    port.apply({ tenants: [ONE, row(2, 'two', 'yc_two')], hosts: [host('two.example.test', 2)] });
    expect(t.ownerOfHost('two.example.test')).toEqual({ kind: 'tenant', tenant: t.byId(2) });
    port.apply({ tenants: [ONE, row(2, 'two', 'yc_two', 'suspended')], hosts: [host('two.example.test', 2)] });
    expect(t.ownerOfHost('two.example.test')).toEqual({ kind: 'held', tenantId: 2 });
    port.apply({ tenants: [ONE, row(2, 'two', 'yc_two')], hosts: [host('two.example.test', 2, 'off')] });
    expect(t.ownerOfHost('two.example.test')).toEqual({ kind: 'held', tenantId: 2 });
    port.apply({ tenants: [ONE, row(2, 'two', 'yc_two')], hosts: [] });
    expect(t.ownerOfHost('two.example.test')).toEqual(NONE);
    // the tenant's row gone with its host: nobody's (the object stays, and so does the count)
    port.apply({ tenants: [ONE, row(2, 'two', 'yc_two')], hosts: [host('two.example.test', 2)] });
    port.apply({ tenants: [ONE], hosts: [] });
    expect(t.ownerOfHost('two.example.test')).toEqual(NONE);
    expect(t.soleOrNull()).toBeNull();
  });

  test('a REFUSED load changes no name: the last installed load keeps answering', () => {
    const { t, port } = loaded([ONE, row(2, 'two', 'yc_two')], [host('two.example.test', 2), host('two-held.example.test', 2, 'pending')]);
    expect(() => port.apply({ tenants: [ONE, row(2, 'two', 'yc_two'), row(3, 'three', 'yc_two')], hosts: [host('other.example.test', 3)] }))
      .toThrow(expect.objectContaining({ code: 'TENANT_REGISTRY_REFUSED', rule: 'duplicate_db_name' }));
    expect(() => port.apply({ tenants: [ONE, row(2, 'two', 'yc_two')], hosts: [host('two.example.test', 2), host('ghost.example.test', 9)] }))
      .toThrow(expect.objectContaining({ rule: 'host_unknown_tenant' }));
    expect(t.ownerOfHost('two.example.test').kind).toBe('tenant');
    expect(t.ownerOfHost('two-held.example.test')).toEqual({ kind: 'held', tenantId: 2 });
    expect(t.ownerOfHost('other.example.test')).toEqual(NONE);
    expect(t.ownerOfHost('ghost.example.test')).toEqual(NONE);
  });

  test('the test seam registers objects, never names: a tenant added through it owns no host', () => {
    const t = load();
    const two = t._test({ add: { id: 2, slug: 'two', record: { hosts: [{ hostname: 'two.example.test', role: 'app', kind: 'platform' }] } } });
    expect(t.record(two).hosts).toHaveLength(1);
    expect(t.ownerOfHost('two.example.test')).toEqual(NONE);
  });
});
