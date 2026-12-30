// tests/tenantRecords.test.js
//
/**
 * Tenancy T8a — lib/tenant.js behind the registry: records beside stable
 * objects, the live lists, the all-or-nothing apply(), every rule that
 * refuses a load and every rule that sets one tenant aside, the once-only claim, and the count that ends the
 * one-tenant answer (objects ever made — never live tenants).
 *
 * Each test loads its own copy of lib/tenant.js (a registry is process
 * state), with TENANT_SLUG and `database` set as the test needs.
 */
'use strict';

function load({ slug, database } = {}) {
  let t;
  const keep = { TENANT_SLUG: process.env.TENANT_SLUG, database: process.env.database };
  if (slug === undefined) delete process.env.TENANT_SLUG; else process.env.TENANT_SLUG = slug;
  if (database === undefined) delete process.env.database; else process.env.database = database;
  try { jest.isolateModules(() => { t = require('../lib/tenant'); }); } finally {
    for (const k of Object.keys(keep)) { if (keep[k] === undefined) delete process.env[k]; else process.env[k] = keep[k]; }
  }
  return t;
}

const row = (id, slug, db_name, status = 'active', credential_ref = null) => ({ id, slug, db_name, status, credential_ref });
const host = (hostname, tenant_id = 1, role = 'app', kind = 'custom', status = 'active') => ({ hostname, tenant_id, role, kind, status });
const ONE = row(1, '4lsg', 'yc_one');

function refusal(fn) {
  try { fn(); } catch (e) { return { code: e.code, rule: e.rule, tenantId: e.tenantId }; }
  return null;
}

describe('implicit mode: nothing loaded', () => {
  test('one live tenant, with a record built from env', () => {
    const t = load({ database: 'yc_one' });
    expect(t.all()).toEqual([t.implicit()]);
    expect(t.active()).toEqual([t.implicit()]);
    expect(t.byId(1)).toBe(t.implicit());
    const r = t.record(t.implicit());
    expect(r).toEqual({ dbName: 'yc_one', status: 'active', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [] });
    expect(Object.isFrozen(r) && Object.isFrozen(r.hosts)).toBe(true);
  });

  test('no `database` env → dbName null; record() refuses a look-alike', () => {
    const t = load();
    expect(t.record(t.implicit()).dbName).toBeNull();
    expect(() => t.record({ id: 1, slug: '4lsg' })).toThrow(TypeError);
    expect(() => t.record(null)).toThrow(TypeError);
  });
});

describe('claimRegistry', () => {
  test('hands { apply } to the first caller and throws for a second', () => {
    const t = load();
    const port = t.claimRegistry();
    expect(Object.keys(port)).toEqual(['apply']);
    expect(Object.isFrozen(port)).toBe(true);
    expect(() => t.claimRegistry()).toThrow(/already claimed/);
    expect(t.apply).toBeUndefined();              // no public apply
  });
});

describe('apply: a good load', () => {
  test('tenant 1 alone: the SAME implicit object, a new record, hosts by name, only active host rows', () => {
    const t = load({ database: 'yc_one' });
    const implicit = t.implicit();
    const before = t.record(implicit);
    const res = t.claimRegistry().apply({
      tenants: [row(1, '4lsg', 'yc_one', 'active', 'ref-1')],
      hosts: [host('b.example.test', 1, 'public', 'custom'), host('a.example.test', 1, 'app', 'platform'), host('off.example.test', 1, 'app', 'custom', 'off'), host('p.example.test', 1, 'portal', 'custom', 'pending')],
    });
    expect(t.implicit()).toBe(implicit);
    expect(t.all()).toEqual([implicit]);
    expect(t.all()[0]).toBe(implicit);
    expect(res.made).toEqual([]);
    expect(res.left).toEqual([]);
    expect(res.live).toEqual([implicit]);
    expect(res.quarantined).toEqual([]);
    const r = t.record(implicit);
    expect(r).not.toBe(before);
    expect(r).toEqual({
      dbName: 'yc_one', status: 'active', credentialRef: 'ref-1', docBucket: null, uploadsBucket: null, archiveBucket: null,
      hosts: [{ hostname: 'a.example.test', role: 'app', kind: 'platform' }, { hostname: 'b.example.test', role: 'public', kind: 'custom' }],
    });
    expect(Object.isFrozen(r) && Object.isFrozen(r.hosts) && Object.isFrozen(r.hosts[0])).toBe(true);
  });

  test('a second tenant is made once; a reload changes its record, never the object', () => {
    const t = load();
    const port = t.claimRegistry();
    const first = port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [host('acme.example.test', 2)] });
    const acme = t.byId(2);
    expect(first.made).toEqual([acme]);
    expect(t.isTenant(acme)).toBe(true);
    expect(Object.isFrozen(acme)).toBe(true);
    expect(acme).toEqual({ id: 2, slug: 'acme' });
    expect(t.all()).toEqual([t.implicit(), acme]);
    const r1 = t.record(acme);
    const second = port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme_2', 'suspended')], hosts: [] });
    expect(second.made).toEqual([]);
    expect(t.byId(2)).toBe(acme);
    expect(t.record(acme)).not.toBe(r1);
    expect(t.record(acme)).toEqual({ dbName: 'yc_acme_2', status: 'suspended', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [] });
    expect(r1.dbName).toBe('yc_acme');            // the old snapshot is untouched
  });

  test('live = active + suspended; active() drops the suspended; provisioning and a gone row are not live', () => {
    const t = load();
    const port = t.claimRegistry();
    port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme'), row(3, 'bolt', 'yc_bolt', 'suspended'), row(4, 'cove', 'yc_cove', 'provisioning')], hosts: [] });
    const [acme, bolt] = [t.byId(2), t.byId(3)];
    expect(t.all().map((x) => x.id)).toEqual([1, 2, 3]);
    expect(t.active().map((x) => x.id)).toEqual([1, 2]);
    expect(t.byId(4)).toBeNull();
    // active → suspended is NOT leaving; suspended → gone and active → provisioning are
    const res = port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme', 'suspended'), row(4, 'cove', 'yc_cove', 'active')], hosts: [] });
    expect(res.left).toEqual([bolt]);
    expect(res.made).toEqual([]);
    expect(t.all().map((x) => x.id)).toEqual([1, 2, 4]);
    expect(t.active().map((x) => x.id)).toEqual([1, 4]);
    expect(t.byId(3)).toBeNull();
    expect(t.record(bolt)).toBeNull();
    expect(t.isTenant(bolt)).toBe(true);          // the object stays a tenant
    expect(t.run(bolt, () => t.current())).toBe(bolt);
    const res2 = port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme', 'provisioning'), row(4, 'cove', 'yc_cove', 'active')], hosts: [] });
    expect(res2.left).toEqual([acme]);
    expect(t.record(acme).status).toBe('provisioning');
    // a row that comes back is the same object again
    port.apply({ tenants: [ONE, row(3, 'bolt', 'yc_bolt')], hosts: [] });
    expect(t.byId(3)).toBe(bolt);
  });
});

describe('apply: a refused load changes nothing', () => {
  const GOOD2 = row(2, 'acme', 'yc_acme');
  // Refused WHOLE: a fault of tenant 1's own row or hosts, or one nobody can pin on a single other tenant.
  const cases = [
    ['not_rows', undefined, { tenants: null, hosts: [] }],
    ['not_rows', undefined, { tenants: [ONE], hosts: 'x' }],
    ['bad_row', undefined, { tenants: [ONE, null], hosts: [] }],
    ['bad_id', undefined, { tenants: [ONE, row('2', 'acme', 'yc_acme')], hosts: [] }],
    ['bad_id', undefined, { tenants: [ONE, row(0, 'acme', 'yc_acme')], hosts: [] }],
    ['bad_id', undefined, { tenants: [ONE, row(2.5, 'acme', 'yc_acme')], hosts: [] }],
    ['duplicate_id', 2, { tenants: [ONE, GOOD2, row(2, 'bolt', 'yc_bolt')], hosts: [] }],
    ['duplicate_slug', 3, { tenants: [ONE, GOOD2, row(3, 'acme', 'yc_bolt')], hosts: [] }],
    ['duplicate_db_name', 2, { tenants: [ONE, row(2, 'acme', 'yc_one')], hosts: [] }],
    ['implicit_missing', 1, { tenants: [GOOD2], hosts: [] }],
    ['implicit_missing', 1, { tenants: [], hosts: [] }],
    ['implicit_slug', 1, { tenants: [row(1, 'other', 'yc_one')], hosts: [] }],
    ['implicit_not_active', 1, { tenants: [row(1, '4lsg', 'yc_one', 'provisioning')], hosts: [] }],
    ['implicit_not_active', 1, { tenants: [row(1, '4lsg', 'yc_one', 'suspended'), GOOD2], hosts: [] }],   // live, and still refused
    ['implicit_db_name', 1, { tenants: [row(1, '4lsg', 'yc_other')], hosts: [] }],
    // tenant 1's own row: the rules that only set another tenant aside
    ['bad_slug', 1, { tenants: [row(1, '4LSG', 'yc_one')], hosts: [] }],
    ['bad_db_name', 1, { tenants: [row(1, '4lsg', 'yc:one')], hosts: [] }],
    ['db_name_too_long', 1, { tenants: [row(1, '4lsg', 'a'.repeat(33))], hosts: [] }],
    ['bad_status', 1, { tenants: [row(1, '4lsg', 'yc_one', 'Active')], hosts: [] }],
    ['bad_credential_ref', 1, { tenants: [row(1, '4lsg', 'yc_one', 'active', 7)], hosts: [] }],
    // tenant 1's own hosts
    ['bad_host_row', undefined, { tenants: [ONE], hosts: [null] }],
    ['host_not_normal', 1, { tenants: [ONE], hosts: [host('App.Example.test')] }],
    ['host_not_normal', 1, { tenants: [ONE], hosts: [host('a.example.test:8080')] }],
    ['host_not_normal', 1, { tenants: [ONE], hosts: [host('a.example.test.')] }],
    ['host_not_normal', 1, { tenants: [ONE], hosts: [host('https://a.example.test')] }],
    ['host_not_normal', 1, { tenants: [ONE], hosts: [host(' a.example.test')] }],
    ['host_not_normal', 1, { tenants: [ONE], hosts: [host('')] }],
    ['host_not_normal', 1, { tenants: [ONE], hosts: [host('localhost')] }],          // one label
    ['host_not_normal', 1, { tenants: [ONE], hosts: [host('127.0.0.1')] }],          // an IP literal
    ['host_not_normal', 1, { tenants: [ONE], hosts: [host('a.example.7')] }],        // last label all digits
    ['bad_host_role', 1, { tenants: [ONE], hosts: [host('a.example.test', 1, 'pages')] }],
    ['bad_host_kind', 1, { tenants: [ONE], hosts: [host('a.example.test', 1, 'app', 'vanity')] }],
    ['bad_host_status', 1, { tenants: [ONE], hosts: [host('a.example.test', 1, 'app', 'custom', 'gone')] }],
    // hosts nobody can pin on one tenant
    ['duplicate_host', 2, { tenants: [ONE, GOOD2], hosts: [host('a.example.test', 1), host('a.example.test', 2)] }],
    ['host_unknown_tenant', 9, { tenants: [ONE], hosts: [host('a.example.test', 9)] }],
    ['host_unknown_tenant', 9, { tenants: [ONE], hosts: [host('Not.Normal', 9)] }],   // the owner is asked first
    ['host_unknown_tenant', undefined, { tenants: [ONE], hosts: [host('a.example.test', '1')] }],
  ];

  test.each(cases)('%s (tenant %s)', (rule, tenantId, snapshot) => {
    const t = load({ database: 'yc_one' });
    const port = t.claimRegistry();
    port.apply({ tenants: [ONE, row(5, 'echo', 'yc_echo')], hosts: [host('keep.example.test', 5)] });
    const echo = t.byId(5);
    const recOne = t.record(t.implicit());
    const recEcho = t.record(echo);
    expect(refusal(() => port.apply(snapshot))).toEqual({ code: 'TENANT_REGISTRY_REFUSED', rule, tenantId });
    // nothing moved: same objects, the SAME record snapshots, no object made
    expect(t.all()).toEqual([t.implicit(), echo]);
    expect(t.record(t.implicit())).toBe(recOne);
    expect(t.record(echo)).toBe(recEcho);
    expect(t.byId(2)).toBeNull();
    expect(t.byId(3)).toBeNull();
  });

  test('a host name with two labels whose last is not all digits passes; a digit-led last label does too', () => {
    const t = load();
    t.claimRegistry().apply({ tenants: [ONE], hosts: [host('a.b'), host('x.1a'), host('1.2.3.example')] });
    expect(t.record(t.implicit()).hosts.map((h) => h.hostname)).toEqual(['1.2.3.example', 'a.b', 'x.1a']);
  });
});

describe('apply: a fault of ONE other tenant\'s own row or hosts sets that tenant aside', () => {
  const H2 = host('acme.example.test', 2);
  // [rule, tenant 2's row, tenant 2's hosts, is its object made?]
  const cases = [
    ['bad_slug', row(2, 'Acme', 'yc_acme'), [H2], false],
    ['bad_slug', row(2, 'ac:me', 'yc_acme'), [H2], false],
    ['bad_slug', row(2, '', 'yc_acme'), [H2], false],
    ['reserved_slug', row(2, 'www', 'yc_acme'), [H2], false],
    ['reserved_slug', row(2, 'autoconfig', 'yc_acme'), [H2], false],
    ['reserved_slug', row(2, 'acme-portal', 'yc_acme'), [H2], false],  // T8d-5: `<slug>-portal.<zone>` is a tenant's client portal
    ['bad_db_name', row(2, 'acme', 'YC_ONE'), [H2], true],            // the case-variant of tenant 1's
    ['bad_db_name', row(2, 'acme', 'yc:acme'), [H2], true],
    ['bad_db_name', row(2, 'acme', 'yc-acme'), [H2], true],
    ['bad_db_name', row(2, 'acme', ''), [H2], true],
    ['bad_db_name', row(2, 'acme', null), [H2], true],
    ['db_name_too_long', row(2, 'acme', 'a'.repeat(33)), [H2], true],
    ['bad_status', row(2, 'acme', 'yc_acme', 'deleted'), [H2], true],
    ['bad_status', row(2, 'acme', 'yc_acme', 'Active'), [H2], true],
    ['bad_credential_ref', row(2, 'acme', 'yc_acme', 'active', 7), [H2], true],
    ['host_not_normal', row(2, 'acme', 'yc_acme'), [H2, host('Acme.Example.test', 2)], true],
    ['host_not_normal', row(2, 'acme', 'yc_acme'), [host('localhost', 2), H2], true],
    ['host_not_normal', row(2, 'acme', 'yc_acme'), [host('10.0.0.7', 2)], true],
    ['bad_host_role', row(2, 'acme', 'yc_acme'), [H2, host('b.example.test', 2, 'pages')], true],
    ['bad_host_kind', row(2, 'acme', 'yc_acme'), [H2, host('b.example.test', 2, 'app', 'vanity')], true],
    ['bad_host_status', row(2, 'acme', 'yc_acme'), [H2, host('b.example.test', 2, 'app', 'custom', 'gone')], true],
  ];

  test.each(cases)('%s: tenant 2 is not live, the rest of the load is installed', (rule, row2, hosts2, objectMade) => {
    const t = load({ database: 'yc_one' });
    const port = t.claimRegistry();
    port.apply({ tenants: [ONE, row(5, 'echo', 'yc_echo')], hosts: [host('keep.example.test', 5)] });
    const echo = t.byId(5);
    const recEcho = t.record(echo);
    const res = port.apply({ tenants: [ONE, row2, row(5, 'echo', 'yc_echo', 'suspended')], hosts: [host('one.example.test', 1), host('new.example.test', 5), ...hosts2] });
    expect(res.quarantined).toEqual([{ id: 2, rule }]);
    expect(Object.isFrozen(res.quarantined) && Object.isFrozen(res.quarantined[0])).toBe(true);
    // the rest applied: tenant 1's and tenant 5's NEW records
    expect(t.record(t.implicit()).hosts).toEqual([{ hostname: 'one.example.test', role: 'app', kind: 'custom' }]);
    expect(t.record(echo)).not.toBe(recEcho);
    expect(t.record(echo)).toEqual({ dbName: 'yc_echo', status: 'suspended', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [{ hostname: 'new.example.test', role: 'app', kind: 'custom' }] });
    // tenant 2: not live, no record, none of its hosts — not even the good one
    expect(t.all()).toEqual([t.implicit(), echo]);
    expect(t.byId(2)).toBeNull();
    expect(res.live).toEqual([t.implicit(), echo]);
    expect(res.left).toEqual([]);
    expect(res.made.map((x) => x.id)).toEqual(objectMade ? [2] : []);
    if (objectMade) {
      expect(t.isTenant(res.made[0])).toBe(true);
      expect(t.record(res.made[0])).toBeNull();
    }
    for (const x of t.all()) for (const h of t.record(x).hosts) expect(h.hostname).not.toMatch(/acme|^b\.example/);
  });

  test('a LIVE tenant that is set aside has left — no half state — and is live again, the same object, once its row is right', () => {
    const t = load();
    const port = t.claimRegistry();
    port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [host('acme.example.test', 2)] });
    const acme = t.byId(2);
    const res = port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme', 'archived')], hosts: [host('acme.example.test', 2)] });
    expect(res.left).toEqual([acme]);
    expect(res.made).toEqual([]);
    expect(res.quarantined).toEqual([{ id: 2, rule: 'bad_status' }]);
    expect(t.all()).toEqual([t.implicit()]);
    expect(t.active()).toEqual([t.implicit()]);
    expect(t.byId(2)).toBeNull();
    expect(t.record(acme)).toBeNull();
    expect(t.isTenant(acme)).toBe(true);
    const back = port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [host('acme.example.test', 2)] });
    expect(back.quarantined).toEqual([]);
    expect(back.made).toEqual([]);
    expect(t.byId(2)).toBe(acme);
    expect(t.record(acme).hosts).toHaveLength(1);
  });

  test('a known tenant whose slug turns bad is set aside, not slug_changed; the first rule names it; several are listed by id', () => {
    const t = load();
    const port = t.claimRegistry();
    port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme'), row(3, 'bolt', 'yc_bolt')], hosts: [] });
    const res = port.apply({
      tenants: [row(3, 'bolt', 'yc:bolt', 'deleted'), ONE, row(2, 'Acme', 'yc_acme')],
      hosts: [host('Bolt.example.test', 3)],
    });
    expect(res.quarantined).toEqual([{ id: 2, rule: 'bad_slug' }, { id: 3, rule: 'bad_db_name' }]);
    expect(res.left.map((x) => x.id)).toEqual([2, 3]);
    expect(t.all()).toEqual([t.implicit()]);
  });

  test('the rule that names a tenant set aside does not depend on the order its host rows arrive in', () => {
    const a = host('a.example.test', 2, 'pages');                       // bad_host_role
    const z = host('z.example.test', 2, 'app', 'vanity');               // bad_host_kind
    for (const hosts of [[a, z], [z, a]]) {
      const t = load();
      expect(t.claimRegistry().apply({ tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts }).quarantined).toEqual([{ id: 2, rule: 'bad_host_role' }]);
    }
  });

  test('a good load reports none', () => {
    const t = load();
    expect(t.claimRegistry().apply({ tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [] }).quarantined).toEqual([]);
  });
});

describe('apply: refusals — the message, and slugs', () => {
  test('a refusal message carries a rule and an id, never a row\'s text', () => {
    const t = load();
    let err;
    try { t.claimRegistry().apply({ tenants: [ONE], hosts: [host('Secret-Host.example.test')] }); } catch (e) { err = e; }
    expect(err.message).toBe('tenant registry refused: host_not_normal (tenant 1)');
  });

  test('a slug never changes for a known id, and a new id cannot take a known object\'s slug', () => {
    const t = load();
    const port = t.claimRegistry();
    port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [] });
    expect(refusal(() => port.apply({ tenants: [ONE, row(2, 'acme2', 'yc_acme')], hosts: [] }))).toEqual({ code: 'TENANT_REGISTRY_REFUSED', rule: 'slug_changed', tenantId: 2 });
    port.apply({ tenants: [ONE], hosts: [] });    // tenant 2's row is gone; its object and slug remain
    expect(refusal(() => port.apply({ tenants: [ONE, row(3, 'acme', 'yc_bolt')], hosts: [] }))).toEqual({ code: 'TENANT_REGISTRY_REFUSED', rule: 'slug_taken', tenantId: 3 });
    expect(t.byId(3)).toBeNull();
  });

  test('tenant 1 may carry a reserved slug and any db_name when env `database` is unset; a 32-character db_name passes', () => {
    const t = load({ slug: 'app' });
    t.claimRegistry().apply({ tenants: [row(1, 'app', 'a'.repeat(32))], hosts: [] });
    expect(t.record(t.implicit()).dbName).toBe('a'.repeat(32));
  });
});

describe('the one-tenant answer ends with the second OBJECT, for good', () => {
  const noTenant = (fn) => { try { fn(); } catch (e) { return e.code; } return 'answered'; };

  test('(a) a second row in `provisioning` — not live — already ends it', () => {
    const t = load();
    expect(t.currentOrOnly('x')).toBe(t.implicit());
    expect(t.ambientOrSoleOrNull('x')).toBe(t.implicit());
    t.claimRegistry().apply({ tenants: [ONE, row(2, 'acme', 'yc_acme', 'provisioning')], hosts: [] });
    expect(t.all()).toEqual([t.implicit()]);       // ONE live tenant …
    expect(noTenant(() => t.currentOrOnly('x'))).toBe('NO_TENANT');   // … and no answer without an ambient
    expect(t.ambientOrSoleOrNull('x')).toBeNull();
    expect(t.run(t.implicit(), () => t.currentOrOnly('x'))).toBe(t.implicit());
  });

  test('(b) it does not come back when the second tenant stops being live', () => {
    const t = load();
    const port = t.claimRegistry();
    port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [] });
    expect(noTenant(() => t.currentOrOnly('x'))).toBe('NO_TENANT');
    port.apply({ tenants: [ONE], hosts: [] });     // its row is gone
    expect(t.all()).toEqual([t.implicit()]);
    expect(noTenant(() => t.currentOrOnly('x'))).toBe('NO_TENANT');
    expect(t.ambientOrSoleOrNull('x')).toBeNull();
    port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme', 'provisioning')], hosts: [] });
    expect(noTenant(() => t.currentOrOnly('x'))).toBe('NO_TENANT');
  });

  test('a REFUSED load that carried a new id makes no object: the one-tenant answer stands', () => {
    const t = load();
    const port = t.claimRegistry();
    port.apply({ tenants: [ONE], hosts: [] });
    for (const snapshot of [
      { tenants: [ONE, row(2, 'acme', 'yc_acme'), row(3, 'acme', 'yc_bolt')], hosts: [] },                  // duplicate_slug, after id 2 was read
      { tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [host('a.example.test', 9)] },                    // host_unknown_tenant
      { tenants: [row(2, 'acme', 'yc_acme'), row(1, '4lsg', 'yc_one', 'suspended')], hosts: [] },            // implicit_not_active
    ]) {
      expect(refusal(() => port.apply(snapshot)).code).toBe('TENANT_REGISTRY_REFUSED');
      expect(t.currentOrOnly('x')).toBe(t.implicit());
      expect(t.ambientOrSoleOrNull('x')).toBe(t.implicit());
    }
  });

  test('a new id SET ASIDE with a usable slug is an object: it ends the one-tenant answer, though it is not live', () => {
    const t = load();
    const res = t.claimRegistry().apply({ tenants: [ONE, row(2, 'acme', 'yc_acme', 'archived')], hosts: [] });
    expect(res.quarantined).toEqual([{ id: 2, rule: 'bad_status' }]);
    expect(t.all()).toEqual([t.implicit()]);
    expect(noTenant(() => t.currentOrOnly('x'))).toBe('NO_TENANT');
    expect(t.ambientOrSoleOrNull('x')).toBeNull();
  });

  test('a new id set aside for its SLUG makes no object (a slug is fixed when the object is made): the answer stands until the row is right', () => {
    const t = load();
    const port = t.claimRegistry();
    for (const slug of ['Acme', 'www']) {
      expect(port.apply({ tenants: [ONE, row(2, slug, 'yc_acme')], hosts: [] }).made).toEqual([]);
      expect(t.currentOrOnly('x')).toBe(t.implicit());
    }
    const res = port.apply({ tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [] });   // corrected: no slug_changed
    expect(res.made.map((x) => x.slug)).toEqual(['acme']);
    expect(noTenant(() => t.currentOrOnly('x'))).toBe('NO_TENANT');
  });

  test('a load of tenant 1 alone leaves the one-tenant answer in place', () => {
    const t = load();
    t.claimRegistry().apply({ tenants: [ONE], hosts: [] });
    expect(t.currentOrOnly('x')).toBe(t.implicit());
    expect(t.ambientOrSoleOrNull('x')).toBe(t.implicit());
  });
});

describe('the jest seam', () => {
  test('add keeps working as before and gives the tenant an active record; record fields and setRecord', () => {
    const t = load();
    const acme = t._test({ add: { id: 2, slug: 'acme' } });
    expect(t.all()).toEqual([t.implicit(), acme]);
    expect(t.record(acme)).toEqual({ dbName: null, status: 'active', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [] });
    const bolt = t._test({ add: { id: 3, slug: 'bolt', record: { dbName: 'yc_bolt', status: 'suspended', hosts: [{ hostname: 'bolt.example.test', role: 'app', kind: 'platform' }] } } });
    expect(t.record(bolt)).toEqual({ dbName: 'yc_bolt', status: 'suspended', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [{ hostname: 'bolt.example.test', role: 'app', kind: 'platform' }] });
    expect(t.active()).toEqual([t.implicit(), acme]);
    t._test({ setRecord: [acme, { status: 'provisioning' }] });
    expect(t.all()).toEqual([t.implicit(), bolt]);
    t._test({ setRecord: [bolt, null] });
    expect(t.record(bolt)).toBeNull();
    expect(t.all()).toEqual([t.implicit()]);
    expect(() => t._test({ setRecord: [{ id: 2 }, null] })).toThrow(TypeError);
  });
});
