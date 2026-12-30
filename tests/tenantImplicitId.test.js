// tests/tenantImplicitId.test.js
//
/**
 * Tenancy R0 — the environment-wired (implicit) tenant's id comes from env
 * IMPLICIT_TENANT_ID, and "the platform tenant" (id 1) is a notion of its own.
 * No database: the spine and everything that derives from a tenant's id, in a
 * process loaded with IMPLICIT_TENANT_ID=3 and a registry of rows 1
 * (platform), 2 and 3 (the wired tenant) — next to the same code loaded with
 * the variable unset, where nothing may differ from before R0.
 *
 * lib/tenant.js reads the variable when it is LOADED, so every block loads
 * fresh copies of the modules (jest.resetModules) under the env it names and
 * puts the env back. The real engine and a real process:
 * tests/tenantRenumber.mysql.test.js.
 *
 * Mutation-checked by jest exit code (R0 report).
 *
 * Run: npx jest tests/tenantImplicitId.test.js
 */
'use strict';

const KEYS = ['IMPLICIT_TENANT_ID', 'TENANT_SLUG', 'database', 'JWT_VERSION', 'JWT_SECRET', 'MASTER_DATABASE', 'DOC_BUCKET', 'GCS_BUCKET', 'COMMS_ARCHIVE_BUCKET'];
const saved = {};
beforeAll(() => { for (const k of KEYS) saved[k] = process.env[k]; });
afterEach(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } jest.resetModules(); });

/** Fresh modules under this env. → require, for this world's copies */
function world(env = {}) {
  for (const k of KEYS) delete process.env[k];
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
  jest.resetModules();
  return (name) => require(name);
}
const row = (id, slug, db_name, status = 'active', credential_ref = null) => ({ id, slug, db_name, status, credential_ref });
const host = (hostname, tenant_id, role = 'app', kind = 'custom', status = 'active') => ({ hostname, tenant_id, role, kind, status });
const refusal = (fn) => { try { fn(); } catch (e) { return { code: e.code, rule: e.rule, tenantId: e.tenantId }; } return null; };
const AFTER = [row(1, 'platform', 'yc_plat'), row(2, 'demo', 'yc_demo'), row(3, '4lsg', 'yc_firm')];
const HOSTS = [host('admin.example.test', 1), host('demo.example.test', 2), host('firm.example.test', 3)];
const W3 = { IMPLICIT_TENANT_ID: '3', database: 'yc_firm' };

describe('env IMPLICIT_TENANT_ID', () => {
  test('unset or blank is 1; a plain positive whole number is itself', () => {
    for (const [value, id] of [[undefined, 1], ['', 1], ['   ', 1], ['1', 1], ['3', 3], [' 3 ', 3], ['42', 42], ['9007199254740991', 9007199254740991]]) {
      const tenant = world({ IMPLICIT_TENANT_ID: value })('../lib/tenant');
      expect(tenant.rules.IMPLICIT_ID).toBe(id);
      expect(tenant.implicit()).toEqual({ id, slug: '4lsg' });
      expect(tenant.byId(id)).toBe(tenant.implicit());
      expect(tenant.all()).toEqual([tenant.implicit()]);
      expect(tenant.rules.PLATFORM_ID).toBe(1);
    }
  });

  test('anything else stops the load: the process never starts as tenant 1 by default', () => {
    for (const bad of ['0', '-3', '3.0', '03', '1e1', '+3', 'three', '3 4', '0x3', '９', '9007199254740992', '99999999999999999']) {
      expect(() => world({ IMPLICIT_TENANT_ID: bad })('../lib/tenant')).toThrow(/^env IMPLICIT_TENANT_ID must be a positive whole number written plainly/);
    }
  });

  test('the message never repeats the value', () => {
    let msg = '';
    try { world({ IMPLICIT_TENANT_ID: 'hunter2-not-a-number' })('../lib/tenant'); } catch (e) { msg = e.message; }
    expect(msg).toMatch(/IMPLICIT_TENANT_ID/);
    expect(msg).not.toContain('hunter2');
  });

  test('the wired tenant cannot be named `platform` unless it IS tenant 1', () => {
    expect(() => world({ IMPLICIT_TENANT_ID: '3', TENANT_SLUG: 'platform' })('../lib/tenant')).toThrow(/platform/);
    expect(world({ TENANT_SLUG: 'platform' })('../lib/tenant').implicit()).toEqual({ id: 1, slug: 'platform' });
  });
});

describe('platform(): tenant 1, whoever that is', () => {
  test('unset: the wired tenant is tenant 1, so it is the platform tenant — the same object, loaded or not', () => {
    const tenant = world({ database: 'yc_firm' })('../lib/tenant');
    expect(tenant.platform()).toBe(tenant.implicit());
    tenant.claimRegistry().apply({ tenants: [row(1, '4lsg', 'yc_firm'), row(2, 'demo', 'yc_demo')], hosts: [] });
    expect(tenant.platform()).toBe(tenant.implicit());
    expect(tenant.platform().id).toBe(1);
  });

  test('IMPLICIT_TENANT_ID=3: null until row 1 is loaded, then the registry tenant 1 — never the wired tenant', () => {
    const tenant = world(W3)('../lib/tenant');
    expect(tenant.platform()).toBeNull();
    const port = tenant.claimRegistry();
    port.apply({ tenants: AFTER.slice(1), hosts: [] });
    expect(tenant.platform()).toBeNull();
    expect(tenant.all().map((t) => t.id)).toEqual([2, 3]);
    port.apply({ tenants: AFTER, hosts: HOSTS });
    expect(tenant.platform()).toBe(tenant.byId(1));
    expect(tenant.platform()).toEqual({ id: 1, slug: 'platform' });
    expect(tenant.platform()).not.toBe(tenant.implicit());
    expect(tenant.implicit()).toEqual({ id: 3, slug: '4lsg' });
  });
});

describe('the registry rules are keyed on the wired tenant\'s id, and row 1 is an ordinary row when that is not 1', () => {
  test('a good load: three tenants; row 1 has a record with credentials and hosts; the wired tenant\'s hosts are never resolved', () => {
    const tenant = world(W3)('../lib/tenant');
    const res = tenant.claimRegistry().apply({ tenants: [row(1, 'platform', 'yc_plat', 'active', 'ref-1'), ...AFTER.slice(1)], hosts: HOSTS });
    expect(res.quarantined).toEqual([]);
    expect(tenant.all().map((t) => [t.id, t.slug])).toEqual([[1, 'platform'], [2, 'demo'], [3, '4lsg']]);
    expect(tenant.record(tenant.byId(1))).toEqual({ dbName: 'yc_plat', status: 'active', credentialRef: 'ref-1', docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [{ hostname: 'admin.example.test', role: 'app', kind: 'custom' }] });
    expect(tenant.ownerOfHost('admin.example.test')).toEqual({ kind: 'tenant', tenant: tenant.byId(1) });
    expect(tenant.ownerOfHost('demo.example.test')).toEqual({ kind: 'tenant', tenant: tenant.byId(2) });
    expect(tenant.ownerOfHost('firm.example.test')).toEqual({ kind: 'none' });
  });

  test('the uploads and comms-archive buckets: the WIRED tenant\'s (3) are its environment\'s and its row is not read; row 1 is an ordinary row and holds its own; a row naming an env name does not get it', () => {
    const names = (tenant, id) => { const r = tenant.record(tenant.byId(id)); return [r.uploadsBucket, r.archiveBucket]; };
    const rows = [
      { ...row(1, 'platform', 'yc_plat'), uploads_bucket: 'uploads.platform.example.test', archive_bucket: 'platform-comms-archive' },
      { ...row(2, 'demo', 'yc_demo'), uploads_bucket: 'uploads.firm.example.test', archive_bucket: 'demo-comms-archive' },
      { ...row(3, '4lsg', 'yc_firm'), uploads_bucket: 'in-the-wired-row', archive_bucket: 'platform-comms-archive' },
    ];
    let tenant = world({ ...W3, GCS_BUCKET: 'uploads.firm.example.test', COMMS_ARCHIVE_BUCKET: 'firm-comms-archive' })('../lib/tenant');
    expect(names(tenant, 3)).toEqual(['uploads.firm.example.test', 'firm-comms-archive']);            // before any load
    let res = tenant.claimRegistry().apply({ tenants: rows, hosts: HOSTS });
    expect(names(tenant, 3)).toEqual(['uploads.firm.example.test', 'firm-comms-archive']);
    expect(names(tenant, 1)).toEqual(['uploads.platform.example.test', 'platform-comms-archive']);    // the wired row's copy of its name is not a second holder
    expect(names(tenant, 2)).toEqual([null, 'demo-comms-archive']);
    expect(res.storageBucketFaults).toEqual([{ id: 2, column: 'uploads_bucket', rule: 'uploads_bucket_is_implicit' }]);
    // the environment at fault: the fault is the wired tenant's, by its id — never tenant 1's
    tenant = world({ ...W3, GCS_BUCKET: 'Not/A-Bucket' })('../lib/tenant');
    res = tenant.claimRegistry().apply({ tenants: rows, hosts: HOSTS });
    expect(names(tenant, 3)).toEqual([null, null]);
    expect(names(tenant, 1)).toEqual(['uploads.platform.example.test', 'platform-comms-archive']);
    expect(res.storageBucketFaults).toEqual([{ id: 3, column: 'uploads_bucket', rule: 'bad_uploads_bucket_env' }]);
  });

  test('a fault of row 1 sets only tenant 1 aside; a fault of row 3 refuses the whole load', () => {
    const tenant = world(W3)('../lib/tenant');
    const port = tenant.claimRegistry();
    const res = port.apply({ tenants: [row(1, 'platform', 'yc_plat', 'weird'), ...AFTER.slice(1)], hosts: HOSTS });
    expect(res.quarantined).toEqual([{ id: 1, rule: 'bad_status' }]);
    expect(tenant.active().map((t) => t.id)).toEqual([2, 3]);
    expect(tenant.ownerOfHost('admin.example.test').kind).not.toBe('tenant');
    expect(refusal(() => port.apply({ tenants: [AFTER[0], AFTER[1], row(3, '4lsg', 'yc_firm', 'weird')], hosts: [] }))).toEqual({ code: 'TENANT_REGISTRY_REFUSED', rule: 'bad_status', tenantId: 3 });
  });

  test('the three rules of the wired tenant\'s own row are row 3\'s: missing, not active, another schema', () => {
    const cases = [
      [[AFTER[0], AFTER[1]], 'implicit_missing'],
      [[AFTER[0], AFTER[1], row(3, '4lsg', 'yc_firm', 'suspended')], 'implicit_not_active'],
      [[AFTER[0], AFTER[1], row(3, '4lsg', 'yc_other')], 'implicit_db_name'],
      [[AFTER[0], AFTER[1], row(3, 'renamed', 'yc_firm')], 'implicit_slug'],
    ];
    for (const [tenants, rule] of cases) {
      const tenant = world(W3)('../lib/tenant');
      expect(refusal(() => tenant.claimRegistry().apply({ tenants, hosts: [] }))).toEqual({ code: 'TENANT_REGISTRY_REFUSED', rule, tenantId: 3 });
      expect(tenant.all()).toEqual([tenant.implicit()]);
    }
    // and none of them is row 1's any more: suspended, in any schema, under any slug, or absent
    const tenant = world(W3)('../lib/tenant');
    const port = tenant.claimRegistry();
    expect(port.apply({ tenants: [row(1, 'platform', 'yc_anything', 'suspended'), AFTER[1], AFTER[2]], hosts: [] }).quarantined).toEqual([]);
    expect(tenant.active().map((t) => t.id)).toEqual([2, 3]);
    expect(port.apply({ tenants: [AFTER[1], AFTER[2]], hosts: [] }).left.map((t) => t.id)).toEqual([1]);
  });

  // T8d-5. A refusal at load of a row that exists is that tenant down, so the slugs production holds are named here.
  test('a slug ending -portal is set aside, never the wired tenant\'s; today\'s and the renumbered registry load whole', () => {
    // today: the firm is id 1
    let tenant = world({})('../lib/tenant');
    let res = tenant.claimRegistry().apply({ tenants: [row(1, '4lsg', 'yc_firm'), row(2, 'demo', 'yc_demo')], hosts: [] });
    expect(res.quarantined).toEqual([]);
    expect(tenant.active().map((t) => t.slug)).toEqual(['4lsg', 'demo']);
    // after the renumber: the platform tenant at 1, the firm at 3
    tenant = world(W3)('../lib/tenant');
    res = tenant.claimRegistry().apply({ tenants: [row(1, 'platform', 'yc_plat'), row(2, 'demo', 'yc_demo'), row(3, '4lsg', 'yc_firm')], hosts: [] });
    expect(res.quarantined).toEqual([]);
    expect(tenant.active().map((t) => t.slug)).toEqual(['platform', 'demo', '4lsg']);
    // the rule, and its near-misses
    tenant = world(W3)('../lib/tenant');
    expect(tenant.rules.RESERVED_SLUG_SUFFIX).toBe('-portal');
    res = tenant.claimRegistry().apply({ tenants: [row(1, 'acme-portal', 'yc_plat'), row(2, 'demo-portal', 'yc_demo'), row(3, '4lsg', 'yc_firm'),
      row(4, 'acme-portals', 'yc_four'), row(5, 'acmeportal', 'yc_five'), row(6, 'portal-acme', 'yc_six'), row(7, 'acme-portal-east', 'yc_seven')], hosts: [] });
    expect(res.quarantined).toEqual([{ id: 1, rule: 'reserved_slug' }, { id: 2, rule: 'reserved_slug' }]);
    expect(tenant.active().map((t) => t.id)).toEqual([3, 4, 5, 6, 7]);
    expect(tenant.byId(2)).toBeNull();                                    // no object is made under a reserved slug
    // the wired tenant keeps whatever slug its environment gives it, as with a reserved name
    tenant = world({ ...W3, TENANT_SLUG: 'firm-portal' })('../lib/tenant');
    res = tenant.claimRegistry().apply({ tenants: [row(1, 'platform', 'yc_plat'), row(3, 'firm-portal', 'yc_firm')], hosts: [] });
    expect(res.quarantined).toEqual([]);
    expect(tenant.implicit().slug).toBe('firm-portal');
  });

  test('a reserved slug is refused to row 1 and kept by the wired tenant; `platform` is tenant 1\'s alone', () => {
    let tenant = world({ ...W3, TENANT_SLUG: 'admin' })('../lib/tenant');
    expect(tenant.rules.RESERVED_SLUGS).toContain('admin');
    expect(tenant.rules.RESERVED_SLUGS).not.toContain('platform');
    expect(tenant.rules.PLATFORM_SLUG).toBe('platform');
    let res = tenant.claimRegistry().apply({ tenants: [row(1, 'www', 'yc_plat'), row(3, 'admin', 'yc_firm')], hosts: [] });
    expect(res.quarantined).toEqual([{ id: 1, rule: 'reserved_slug' }]);
    tenant = world(W3)('../lib/tenant');
    res = tenant.claimRegistry().apply({ tenants: [row(1, 'acme', 'yc_plat'), row(2, 'platform', 'yc_demo'), row(3, '4lsg', 'yc_firm')], hosts: [] });
    expect(res.quarantined).toEqual([{ id: 2, rule: 'platform_slug' }]);
    expect(tenant.active().map((t) => t.id)).toEqual([1, 3]);            // row 1 under another slug is still a tenant (provisioning is where the slug is required)
    // with the variable unset: tenant 2 cannot take the word either, and nothing else moved
    tenant = world({ database: 'yc_firm' })('../lib/tenant');
    res = tenant.claimRegistry().apply({ tenants: [row(1, '4lsg', 'yc_firm'), row(2, 'platform', 'yc_demo')], hosts: [] });
    expect(res.quarantined).toEqual([{ id: 2, rule: 'platform_slug' }]);
  });

  test('THE CUTOVER WINDOW in a running process of the old revision: the renumbered registry is refused, the last good one stays', () => {
    const tenant = world({ database: 'yc_firm' })('../lib/tenant');
    const port = tenant.claimRegistry();
    port.apply({ tenants: [row(1, '4lsg', 'yc_firm'), row(2, 'demo', 'yc_demo')], hosts: [host('demo.example.test', 2)] });
    const before = tenant.all();
    // rows 2 and 3: the firm's slug stands under another id
    expect(refusal(() => port.apply({ tenants: [row(2, 'demo', 'yc_demo'), row(3, '4lsg', 'yc_firm')], hosts: [host('demo.example.test', 2)] }))).toEqual({ code: 'TENANT_REGISTRY_REFUSED', rule: 'slug_taken', tenantId: 3 });
    // rows 1 (platform), 2, 3: row 1 is not the firm
    expect(refusal(() => port.apply({ tenants: AFTER, hosts: HOSTS }))).toEqual({ code: 'TENANT_REGISTRY_REFUSED', rule: 'implicit_slug', tenantId: 1 });
    expect(tenant.all()).toEqual(before);
    expect(tenant.ownerOfHost('demo.example.test')).toEqual({ kind: 'tenant', tenant: tenant.byId(2) });
    expect(tenant.ownerOfHost('admin.example.test')).toEqual({ kind: 'none' });
  });
});

describe('what is derived from a tenant\'s id, with the wired tenant at 3 and a platform tenant at 1', () => {
  function spine() {
    const need = world({ ...W3, JWT_SECRET: 'r0-derivations-test' });
    const tenant = need('../lib/tenant');
    tenant.claimRegistry().apply({ tenants: AFTER, hosts: HOSTS });
    return { need, tenant, T: { 1: tenant.byId(1), 2: tenant.byId(2), 3: tenant.byId(3) } };
  }

  test('tokens: stamped with the tenant\'s own id; a claimless one is the wired tenant\'s alone; a `tn:1` token is tenant 1\'s', () => {
    const { need, T } = spine();
    const tokenTenant = need('../lib/tokenTenant');
    for (const id of [1, 2, 3]) expect(tokenTenant.stamp({ sub: 6 }, T[id]).tn).toBe(id);
    expect([1, 2, 3].map((id) => tokenTenant.legacyAllowed(T[id]))).toEqual([false, false, true]);
    expect([1, 2, 3].map((id) => tokenTenant.check({ sub: 6 }, T[id]))).toEqual([false, false, true]);
    expect([1, 2, 3].map((id) => tokenTenant.check({ sub: 6, tn: 1 }, T[id]))).toEqual([true, false, false]);
    expect([1, 2, 3].map((id) => tokenTenant.check({ sub: 6, tn: 3 }, T[id]))).toEqual([false, false, true]);
    // a MAC taken for tenant 1 is not the MAC of the same text for tenant 3
    expect(tokenTenant.macInput(T[1], 'x')).not.toBe(tokenTenant.macInput(T[3], 'x'));
  });

  test('Cloud Tasks: names carry the id; a task with no tenant header is the wired tenant\'s alone; a header 1 is refused on tenant 3', () => {
    const { need, T } = spine();
    const doorbell = need('../lib/doorbellTenant');
    expect([1, 2, 3].map((id) => doorbell.taskName('job', T[id], '41'))).toEqual(['d-t1-41', 'd-t2-41', 'd-t3-41']);
    expect(doorbell.judge({ tenant: T[3], headers: {} })).toEqual({ ok: true, legacy: true });
    expect(doorbell.judge({ tenant: T[1], headers: {} })).toMatchObject({ ok: false, reason: 'absent_on_named_tenant' });
    const h1 = doorbell.headersFor ? doorbell.headersFor(T[1]) : { [doorbell.HEADER]: '1' };
    expect(doorbell.judge({ tenant: T[3], headers: h1 })).toMatchObject({ ok: false, reason: 'other_tenant' });
    expect(doorbell.judge({ tenant: T[1], headers: h1 })).toMatchObject({ ok: true });
  });

  test('loopback header and rate-limiter buckets carry the tenant\'s own id', () => {
    const { need, T } = spine();
    const loopback = need('../lib/loopbackTenant');
    expect([1, 2, 3].map((id) => loopback.headersFor(T[id])[loopback.HEADER])).toEqual(['1', '2', '3']);
    const { tenantKey } = need('../lib/rateLimiter');
    expect([1, 2, 3].map((id) => tenantKey({ tenant: T[id] }, 'user:6'))).toEqual(['t1:user:6', 't2:user:6', 't3:user:6']);
  });
});

describe('THE TOKEN HAZARD: a staff token of the firm as tenant 1, presented on the platform tenant\'s host', () => {
  const jwt = require('jsonwebtoken');
  const SECRET = 'r0-token-hazard-test-secret';
  // what lib/auth mints today for a staff login: tn from the tenant, ver from JWT_VERSION (1 when unset)
  const minted = (tn, ver) => jwt.sign({ sub: 6, username: 'IT', user_type: 1, user_auth: 'authorized', roles: 'su', aud: 'staff', ver, tn }, SECRET, { expiresIn: '14d' });

  async function present(env, token, tenantId) {
    const need = world({ ...W3, JWT_SECRET: SECRET, ...env });
    jest.doMock('../startup/db', () => ({ query: async () => [[], []] }));
    jest.doMock('../startup/dbReadonly', () => ({ query: async () => [[], []] }));
    const tenant = need('../lib/tenant');
    tenant.claimRegistry().apply({ tenants: AFTER, hosts: HOSTS });
    const jwtOrApiKey = need('../lib/auth.jwtOrApiKey');
    const pool = { query: async () => [[], []], execute: async () => [[], []] };
    const req = { method: 'GET', originalUrl: '/api/x', url: '/api/x', path: '/api/x', baseUrl: '', ip: '10.0.0.9', headers: { authorization: `Bearer ${token}` }, query: {}, body: {}, tenant: tenant.byId(tenantId), db: pool, app: { get: () => undefined }, get: () => undefined, socket: {} };
    const out = { status: 200, body: null, next: false };
    const res = { status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; }, set() { return res; }, setHeader() {} };
    await jwtOrApiKey(req, res, () => { out.next = true; });
    jest.dontMock('../startup/db'); jest.dontMock('../startup/dbReadonly');
    return { status: out.next ? 200 : out.status, body: out.body, userId: out.next && req.auth ? req.auth.userId : null };
  }

  test('JWT_VERSION unset: the old `tn:1` token is ACCEPTED as tenant 1\'s user 6, and refused on the firm (now 3)', async () => {
    const old = minted(1, 1);
    expect(await present({}, old, 1)).toMatchObject({ status: 200, userId: 6 });
    expect(await present({}, old, 3)).toMatchObject({ status: 401 });
    expect(await present({}, old, 2)).toMatchObject({ status: 401 });
    // the same holds while JWT_VERSION is the value the token was minted under
    expect(await present({ JWT_VERSION: '1' }, old, 1)).toMatchObject({ status: 200 });
  });

  test('JWT_VERSION=2 at the cutover: the `ver:1` token is refused on tenant 1; a token minted after is accepted where it belongs only', async () => {
    const old = minted(1, 1);
    expect(await present({ JWT_VERSION: '2' }, old, 1)).toEqual({ status: 401, body: { error: 'Token expired (version mismatch)' }, userId: null });
    expect(await present({ JWT_VERSION: '2' }, minted(1, 2), 1)).toMatchObject({ status: 200, userId: 6 });
    expect(await present({ JWT_VERSION: '2' }, minted(3, 2), 3)).toMatchObject({ status: 200, userId: 6 });
    expect(await present({ JWT_VERSION: '2' }, minted(3, 2), 1)).toMatchObject({ status: 401 });
    // a claimless token (minted before tokens named a tenant) is the wired tenant's — and is closed by the version too
    const claimless = jwt.sign({ sub: 6, username: 'IT', user_type: 1, user_auth: 'authorized', roles: 'su', aud: 'staff', ver: 1 }, SECRET, { expiresIn: '14d' });
    expect(await present({}, claimless, 3)).toMatchObject({ status: 200 });
    expect(await present({}, claimless, 1)).toMatchObject({ status: 401 });
    expect(await present({ JWT_VERSION: '2' }, claimless, 3)).toMatchObject({ status: 401 });
  });
});

describe('provisioning: which id a new tenant may take', () => {
  const ZONE = 'platform.example.test';
  const ask = (need, change) => need('../services/platform/provisionTenant').validateRequest({ slug: 'acme', dbName: 'yc_acme', hosts: [{ hostname: 'acme.platform.example.test', role: 'app' }], timezone: 'America/Chicago', ...change }, { platformZone: ZONE }).problems.join(' | ');

  test('unset: as before — above 1; and `platform` cannot be made while the wired tenant holds id 1', () => {
    const need = world({});
    expect(ask(need, {})).toBe('');
    expect(ask(need, { id: 7 })).toBe('');
    for (const id of [1, 0, -2, 1.5, '7']) expect(ask(need, { id })).toContain('the tenant id must be a whole number above 1');
    expect(ask(need, { slug: 'platform', id: 1 })).toContain('the slug "platform" is the platform tenant\'s, which holds id 1 — and id 1 is the environment-wired tenant here');
    expect(ask(need, { slug: 'platform' })).toContain('the slug "platform" is the platform tenant\'s');
    expect(ask(need, { slug: 'platform', id: 9 })).toContain('the slug "platform" is the platform tenant\'s');
  });

  test('IMPLICIT_TENANT_ID=3: id 1 only as `platform`, `platform` only at id 1, never the wired tenant\'s id', () => {
    const need = world(W3);
    expect(ask(need, {})).toBe('');
    expect(ask(need, { id: 7 })).toBe('');
    expect(ask(need, { slug: 'platform', id: 1 })).toBe('');
    expect(ask(need, { id: 1 })).toBe('tenant id 1 is the platform tenant\'s: only the slug "platform" takes it');
    expect(ask(need, { id: 3 })).toBe('tenant id 3 is the environment-wired tenant\'s — it is not created or changed here');
    expect(ask(need, { slug: 'platform' })).toBe('the slug "platform" is the platform tenant\'s: it is created with --id 1');
    expect(ask(need, { slug: 'platform', id: 9 })).toBe('the slug "platform" is the platform tenant\'s: it is created with --id 1');
    for (const id of [0, -2, 1.5, '7']) expect(ask(need, { id })).toBe('the tenant id must be a positive whole number');
  });
});

describe('migrate: the wired tenant is the canary, whatever its number', () => {
  const ROWS = [{ id: 1, slug: 'platform', db_name: 'yc_plat', status: 'active' }, { id: 2, slug: 'demo', db_name: 'yc_demo', status: 'suspended' }, { id: 3, slug: '4lsg', db_name: 'yc_firm', status: 'active' }, { id: 10, slug: 'ten', db_name: 'yc_ten', status: 'active' }];
  const ids = (list) => list.map((t) => t.id);

  test('order: the wired tenant first, then by id — from the env when not passed', () => {
    let M = world({})('../services/platform/migrateTenants');
    expect(ids(M.plan(ROWS).selected)).toEqual([1, 2, 3, 10]);
    expect(ids(M.plan(ROWS, { implicitId: 3 }).selected)).toEqual([3, 1, 2, 10]);
    M = world(W3)('../services/platform/migrateTenants');
    expect(ids(M.plan(ROWS).selected)).toEqual([3, 1, 2, 10]);
    expect(ids(M.plan([...ROWS].reverse().map((r) => ({ ...r, id: String(r.id) }))).selected)).toEqual([3, 1, 2, 10]);
    const from = M.plan(ROWS, { from: 'platform' });
    expect([ids(from.before), ids(from.selected)]).toEqual([[3], [1, 2, 10]]);
    expect(ids(M.plan(ROWS, { only: 'platform' }).selected)).toEqual([1]);
    // a registry the wired tenant is not on: by id, nothing invented
    expect(ids(M.plan(ROWS.filter((r) => r.id !== 3)).selected)).toEqual([1, 2, 10]);
  });
});

describe('the command line\'s guard: is this shell wired to the tenant it says it is', () => {
  const conn = (tenants, fail) => ({ query: async (a) => {
    if (fail) throw Object.assign(new Error('x'), { code: fail });
    const sql = typeof a === 'string' ? a : a.sql; const v = (typeof a === 'string' ? [] : a.values) || [];
    if (/WHERE id = \?/.test(sql)) return [tenants.filter((t) => t.id === v[0]).map((t) => ({ db_name: t.db_name }))];
    if (/WHERE db_name = \? AND id <> \?/.test(sql)) return [tenants.filter((t) => t.db_name === v[0] && t.id !== v[1]).map((t) => ({ id: t.id }))];
    throw new Error(`unexpected: ${sql}`);
  } });
  const TODAY = [{ id: 1, db_name: 'yc_firm' }, { id: 2, db_name: 'yc_demo' }];
  const MOVED = [{ id: 2, db_name: 'yc_demo' }, { id: 3, db_name: 'yc_firm' }];
  const WITH1 = [{ id: 1, db_name: 'yc_plat' }, ...MOVED];
  const judge = (need, tenants, database, fail) => need('../services/platform/provisionTenant').wiredTenantProblem(conn(tenants, fail), { masterDb: 'reg_test', database });

  test('unset: today\'s registry passes; after the renumber the shell is told which id to set — with or without a row 1', async () => {
    const need = world({});
    expect(await judge(need, TODAY, 'yc_firm')).toBeNull();
    expect(await judge(need, TODAY, undefined)).toBeNull();                // no `database`: as before R0
    expect(await judge(need, [], 'yc_firm')).toBeNull();                   // no row at all: the verb says so itself
    expect(await judge(need, TODAY, 'yc_firm', 'ER_NO_SUCH_TABLE')).toBeNull();
    for (const reg of [MOVED, WITH1]) expect(await judge(need, reg, 'yc_firm')).toMatch(/under tenant 3, and this shell takes tenant 1 for the environment-wired one: set IMPLICIT_TENANT_ID=3 in this shell/);
    expect(await judge(need, TODAY, 'yc_elsewhere')).toMatch(/^tenant 1 on the registry reg_test is not in the schema this shell's environment names in `database`/);
  });

  test('IMPLICIT_TENANT_ID=3: strict — the row must be there and be this shell\'s schema', async () => {
    const need = world(W3);
    expect(await judge(need, MOVED, 'yc_firm')).toBeNull();
    expect(await judge(need, WITH1, 'yc_firm')).toBeNull();
    expect(await judge(need, TODAY, 'yc_firm')).toMatch(/under tenant 1, and this shell takes tenant 3 for the environment-wired one: set IMPLICIT_TENANT_ID=1/);
    expect(await judge(need, [{ id: 2, db_name: 'yc_demo' }], 'yc_firm')).toMatch(/^the registry reg_test has no tenant 3/);
    expect(await judge(need, MOVED, undefined)).toMatch(/names no `database`, so IMPLICIT_TENANT_ID = 3 cannot be checked/);
    expect(await judge(need, MOVED, 'yc_elsewhere')).toMatch(/IMPLICIT_TENANT_ID does not name the environment-wired tenant$/);
    expect(await judge(need, MOVED, 'yc_firm', 'ER_NO_SUCH_TABLE')).toBe('the registry reg_test could not be read to check IMPLICIT_TENANT_ID = 3 against it (ER_NO_SUCH_TABLE)');
    // no message names a schema
    for (const reg of [TODAY, MOVED, [{ id: 2, db_name: 'yc_demo' }]]) for (const d of ['yc_firm', 'yc_elsewhere']) expect(String(await judge(need, reg, d))).not.toMatch(/yc_/);
  });
});
