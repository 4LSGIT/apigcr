// tests/platformConsoleR1.test.js
//
// Tenancy R1 — the platform operator's console is the PLATFORM tenant's
// (lib/tenant.js platform(): the tenant with id 1), not the tenant the
// service's environment is wired to. This file runs the real routes in a
// process loaded as production is: env IMPLICIT_TENANT_ID=3 (the wired tenant
// is 3), and a registry of 1 `platform`, 2 `demo`, 3 the wired tenant.
//
// WHAT IS LOCKED
//   - routes/admin.platform.js entered as the platform tenant: the usual
//     ladder (signed out 401, staff 403, a superuser without the step-up
//     401, a stepped-up superuser 200; the wired tenant's machine key 401), audited in the PLATFORM
//     tenant's own database, with the platform tenant's own tokens;
//   - entered as the WIRED tenant — its superuser, stepped up, included — or
//     as any other tenant: the app's "no such route", byte for byte what an
//     app without the router answers, before authentication, nothing read;
//   - what the handlers read does not follow the asker: each tenant's health
//     through that tenant's own pool, and the schema reference is the WIRED
//     tenant by name ("tenant 3 has it"), read through the wired pool, while
//     the platform tenant is itself compared like any other tenant;
//   - no platform tenant (its row gone, or still being provisioned): nobody
//     is served — the wired tenant is never the platform by default;
//   - a row 1 that is NOT named `platform` (a customer holding id 1 on an
//     install wired to another id) is not the platform tenant: same answers.
//     A tenant object's slug is fixed for the life of a registry, so that
//     block loads fresh copies of the modules (jest.resetModules);
//   - GET /api/firm-data `platform`: true on the platform tenant alone;
//   - the listing sites, found by sweep: every page under public/ that calls a
//     platform route, every pane that loads such a page, every launcher item
//     that opens such a pane — each such item carries the `platform` gate, and
//     no shipped layout places one.
// The other world — env unset, the wired tenant IS tenant 1 and so the
// platform tenant — is tests/platformTenants.route.test.js, unchanged.
//
// No pool is opened: the control-plane handle is the loader's own seam, the
// wired tenant's pool module is mocked (the real one would dial this
// machine's proxy), tenants 1 and 2 answer from hand-built handles. Every
// name is made up (yc_*).
//
// Mutation-checked by jest exit code (R1 report).
//
// Run: npx jest tests/platformConsoleR1.test.js
'use strict';

// lib/tenant.js reads the variable when it is LOADED: set before any require, put back after the file.
const SAVED_IMPLICIT = process.env.IMPLICIT_TENANT_ID;
process.env.IMPLICIT_TENANT_ID = '3';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-platform-console-r1';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-platform-r1';   // secret-scan: allow

const mockWiredQuery = jest.fn();
jest.mock('../startup/db', () => ({ query: (...a) => mockWiredQuery(...a) }));
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });
jest.mock('../lib/alerting', () => ({ alert: jest.fn() }));
// Tenants 1 and 2 have pools of their own: handles here. The wired tenant's stays the real path (the mocked startup/db).
const mockPools = { 1: null, 2: null };
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  return Object.freeze({ ...real, getDb: (t) => (t && mockPools[t.id] ? mockPools[t.id] : real.getDb(t)) });
});

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
const jwt = require('jsonwebtoken');

const tenant = require('../lib/tenant');
const tokenTenant = require('../lib/tokenTenant');
const registry = require('../lib/tenantRegistry');
const svc = require('../services/platform/tenantOverview');
const fake = require('./helpers/schemaDriftFake');
const { mintElevationToken, _resetRateLimits } = require('../lib/auth.superuser');

const SECRET = process.env.JWT_SECRET;
const ROOT = path.join(__dirname, '..');
const WIRED = tenant.implicit();
const PLATFORM = tenant._test({ add: { id: 1, slug: 'platform', record: { dbName: 'yc_plat', status: 'active' } } });
const DEMO = tenant._test({ add: { id: 2, slug: 'demo', record: { dbName: 'yc_demo', status: 'active' } } });
const PLATFORM_RECORD = { dbName: 'yc_plat', status: 'active' };

afterAll(() => { if (SAVED_IMPLICIT === undefined) delete process.env.IMPLICIT_TENANT_ID; else process.env.IMPLICIT_TENANT_ID = SAVED_IMPLICIT; });

// ── the control-plane handle ────────────────────────────────────────────────
const master = { sent: [] };
master.query = async (arg) => {
  master.sent.push(arg);
  switch (arg.sql) {
    case svc.TABLES_SQL: return [[], []];
    case svc.BUCKET_COLUMN_SQL: return [[{ n: 1 }], []];
    case svc.STORAGE_COLUMNS_SQL: return [[{ n: 0 }], []];   // the two later bucket columns: not on this registry
    case svc.TENANTS_SQL: return [[
      { id: 1, slug: 'platform', db_name: 'yc_plat', status: 'active', created_at: null, doc_bucket: null },
      { id: 2, slug: 'demo', db_name: 'yc_demo', status: 'active', created_at: null, doc_bucket: null },
      { id: 3, slug: WIRED.slug, db_name: 'yc_firm', status: 'active', created_at: null, doc_bucket: null },
    ], []];
    case svc.HOSTS_SQL: return [[], []];
    case svc.CREDENTIAL_ROLES_SQL: return [[{ tenant_id: 1, role: 'app' }, { tenant_id: 2, role: 'app' }], []];
    default: throw new Error('unscripted statement: ' + arg.sql);
  }
};

// ── req.db: one per tenant, so an audit row says whose database took it ─────
const audits = { 1: [], 2: [], 3: [] };
const dbCalls = { 1: 0, 2: 0, 3: 0 };
const dbOf = (t) => ({
  query: async (sql, params) => {
    dbCalls[t.id] += 1;
    if (/INSERT INTO admin_audit_log/i.test(sql)) { audits[t.id].push(params); return [{}]; }
    if (/SELECT \* FROM users WHERE user = \?/.test(sql)) return [[{ user: 6, user_name: 'Op', roles: 'su' }]];
    return [[]];
  },
});

let entered = PLATFORM;      // the tenant server.js would have entered the request as
let server; let base; let bare; let bareBase;
const listen = (app) => new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
function appWith(...routers) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = dbOf(entered); req.tenant = entered; tenant.run(entered, next); });
  for (const r of routers) app.use(r);
  return app;
}

let one; let two; let wiredSchema;
beforeAll(async () => {
  server = await listen(appWith(require('../routes/admin.platform'), require('../routes/api.firmData')));
  base = `http://127.0.0.1:${server.address().port}`;
  bare = await listen(appWith());                                      // the same app WITHOUT the routers
  bareBase = `http://127.0.0.1:${bare.address().port}`;
});
afterAll(async () => {
  for (const s of [server, bare]) { if (s.closeAllConnections) s.closeAllConnections(); await new Promise((r) => s.close(r)); }
});

beforeEach(() => {
  entered = PLATFORM;
  master.sent.length = 0;
  for (const k of [1, 2, 3]) { audits[k].length = 0; dbCalls[k] = 0; }
  tenant._test({ setRecord: [PLATFORM, PLATFORM_RECORD] });
  svc._test({ resetDrift: true });
  // every tenant's own schema: the wired tenant's is the reference; demo lacks one column; the platform tenant's is whole
  const behind = fake.base();
  delete behind.columns.log.log_data;
  one = fake.handle(fake.base());
  two = fake.handle(behind);
  wiredSchema = fake.handle(fake.base());
  const health = (h) => ({ sent: h.sent, health: 0, query: async function (arg) { if (arg.sql === svc.HEALTH_SQL) { this.health += 1; return [[], []]; } return h.query(arg); } });
  mockPools[1] = health(one);
  mockPools[2] = health(two);
  mockWiredQuery.mockReset();
  mockWiredQuery.mockImplementation(async (arg) => (arg.sql === svc.HEALTH_SQL ? [[], []] : wiredSchema.query(arg)));
  process.env.MASTER_DATABASE = 'yc_master';
  registry._test({ db: master });
  _resetRateLimits();
  delete process.env.SU_STEPUP;
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { delete process.env.MASTER_DATABASE; jest.restoreAllMocks(); });

const SU_ID = 6;
const staffToken = (t, over = {}) => jwt.sign(
  tokenTenant.stamp({ sub: SU_ID, username: 'op', user_type: 'staff', user_auth: 'authorized', aud: 'staff', roles: ['su'], ...over }, t),
  SECRET, { expiresIn: '1h' });
const call = (p, { bearer, elev, apiKey, at = base } = {}) => fetch(at + p, {
  headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(elev ? { 'x-su-elevation': elev } : {}), ...(apiKey ? { 'x-api-key': apiKey } : {}) },
});
const su = (p, t, opts = {}) => call(p, { bearer: staffToken(t), elev: mintElevationToken(SU_ID, t), ...opts });
const LIST = '/api/admin/platform/tenants';
const wire = async (res) => ({ status: res.status, type: res.headers.get('content-type'), cache: res.headers.get('cache-control'), body: await res.text() });
const wiredSchemaReads = () => mockWiredQuery.mock.calls.filter((c) => c[0].sql !== svc.HEALTH_SQL).length;

describe('the world this file runs in', () => {
  test('the wired tenant is 3; the platform tenant is the registry\'s tenant 1, another object', () => {
    expect([tenant.rules.IMPLICIT_ID, tenant.rules.PLATFORM_ID]).toEqual([3, 1]);
    expect(WIRED.id).toBe(3);
    expect(tenant.platform()).toBe(PLATFORM);
    expect(tenant.platform()).not.toBe(tenant.implicit());
    expect([tenant.isPlatform(PLATFORM), tenant.isPlatform(WIRED), tenant.isPlatform(DEMO)]).toEqual([true, false, false]);
    // a look-alike is nobody; nothing is the platform tenant when there is none
    for (const x of [{ id: 1, slug: 'platform' }, 1, 'platform', null, undefined]) expect([x, tenant.isPlatform(x)]).toEqual([x, false]);
  });
});

describe('entered as the platform tenant: its superuser is the operator', () => {
  test.each([LIST, `${LIST}/demo`])('%s — signed out 401; staff 403; the machine key of the wired tenant 401; a superuser without the step-up 401; the refusals are audited in the platform tenant\'s own database', async (p) => {
    expect((await call(p)).status).toBe(401);
    expect((await call(p, { bearer: staffToken(PLATFORM, { sub: 22, roles: ['admin'] }) })).status).toBe(403);
    // env INTERNAL_API_KEY is the WIRED tenant's machine key: on the platform tenant it is no key at all
    expect((await call(p, { apiKey: process.env.INTERNAL_API_KEY })).status).toBe(401);
    const noElev = await call(p, { bearer: staffToken(PLATFORM) });
    expect([noElev.status, (await noElev.json()).code]).toEqual([401, 'elevation_required']);
    // the WIRED tenant's superuser, with the wired tenant's own tokens, is nobody on the platform tenant's host
    expect((await su(p, WIRED)).status).toBe(401);
    // a step-up minted for the wired tenant is not one here
    expect((await call(p, { bearer: staffToken(PLATFORM), elev: mintElevationToken(SU_ID, WIRED) })).status).toBe(401);
    expect(master.sent).toEqual([]);
    expect(audits[1].map((a) => [a[0], a[5]])).toEqual([['platform', 'rejected_not_su'], ['platform', 'rejected_no_elevation'], ['platform', 'rejected_no_elevation']]);
    expect([audits[2], audits[3]]).toEqual([[], []]);
  });

  test('a stepped-up superuser: 200, every tenant, the wired one marked; each tenant\'s health is read through its own pool', async () => {
    const res = await su(LIST, PLATFORM);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.tenants.map((t) => [t.id, t.slug, t.isImplicit, t.dbName])).toEqual([[1, 'platform', false, 'yc_plat'], [2, 'demo', false, 'yc_demo'], [3, WIRED.slug, true, 'yc_firm']]);
    expect(body.tenants.map((t) => t.health && t.health.ok)).toEqual([true, true, true]);
    expect([mockPools[1].health, mockPools[2].health, mockWiredQuery.mock.calls.length]).toEqual([1, 1, 1]);
    expect(mockWiredQuery.mock.calls[0][0]).toEqual({ sql: svc.HEALTH_SQL, values: [svc.HEARTBEAT_KEY, svc.SWEEP_KEY], timeout: svc.HEALTH_MS });
    // the list computes no drift, and the request's own database took nothing but the guard's work
    expect(body.tenants.map((t) => t.drift)).toEqual([null, null, null]);
    expect([one.sent.length, two.sent.length, wiredSchemaReads()]).toEqual([0, 0, 0]);
    expect([dbCalls[2], dbCalls[3]]).toEqual([0, 0]);
  });

  test('the schema reference is the WIRED tenant by name, whoever asks: demo is compared with tenant 3 through the wired pool, not with the asker', async () => {
    const dt = await (await su(`${LIST}/demo`, PLATFORM)).json();
    expect(dt.tenant.drift).toMatchObject({ behind: 1, ahead: 0, error: null, total: 1, findings: [{ class: 'missing_column', object: 'log.log_data', detail: 'tenant 3 has it, this tenant does not' }] });
    expect([two.sent.length, wiredSchemaReads(), one.sent.length]).toEqual([11, 11, 0]);
  });

  test('the platform tenant is itself compared with the wired tenant; the wired tenant, the reference, is compared with nothing', async () => {
    const own = await (await su(`${LIST}/platform`, PLATFORM)).json();
    expect(own.tenant).toMatchObject({ id: 1, slug: 'platform', isImplicit: false });
    expect(own.tenant.drift).toMatchObject({ behind: 0, ahead: 0, error: null, total: 0 });
    expect([one.sent.length, wiredSchemaReads(), two.sent.length]).toEqual([11, 11, 0]);
    const ref = await (await su(`${LIST}/${WIRED.slug}`, PLATFORM)).json();
    expect(ref.tenant).toMatchObject({ id: 3, isImplicit: true, drift: null });
    expect([one.sent.length, wiredSchemaReads()]).toEqual([11, 11]);
  });
});

describe('entered as any other tenant — the wired tenant included: there is no such route', () => {
  test.each([['the wired tenant', () => WIRED], ['another tenant', () => DEMO]])('%s: a stepped-up superuser of it gets exactly what an app without this router answers', async (_name, who) => {
    entered = who();
    for (const p of [LIST, `${LIST}/demo`, `${LIST}/platform`, '/api/admin/platform']) {
      const got = await wire(await su(p, entered));
      const want = await wire(await su(p, entered, { at: bareBase }));
      expect([p, want.status]).toEqual([p, 404]);
      expect(want.body).toContain(`Cannot GET ${p}`);
      expect(got).toEqual(want);
    }
  });

  test('it is decided before authentication, and nothing is read or audited — also for the platform tenant\'s own tokens on the wired tenant\'s host', async () => {
    entered = WIRED;
    const outs = [
      await call(LIST),
      await call(LIST, { bearer: staffToken(WIRED, { roles: [] }) }),
      await call(LIST, { bearer: staffToken(WIRED) }),
      await su(LIST, WIRED),
      await su(LIST, PLATFORM),
      await call(LIST, { apiKey: process.env.INTERNAL_API_KEY }),
    ];
    expect(outs.map((r) => r.status)).toEqual([404, 404, 404, 404, 404, 404]);
    expect([audits[1], audits[2], audits[3]]).toEqual([[], [], []]);
    expect([dbCalls[1], dbCalls[2], dbCalls[3]]).toEqual([0, 0, 0]);
    expect(master.sent).toEqual([]);
    expect(mockWiredQuery).not.toHaveBeenCalled();
  });
});

describe('no platform tenant: nobody is served, and the wired tenant is not the platform by default', () => {
  test.each([['its row is gone', null], ['it is still being provisioned', { dbName: 'yc_plat', status: 'provisioning' }]])('%s: 404 for every tenant; back when it is live again', async (_name, record) => {
    tenant._test({ setRecord: [PLATFORM, record] });
    expect(tenant.platform()).toBeNull();
    expect([tenant.isPlatform(PLATFORM), tenant.isPlatform(WIRED)]).toEqual([false, false]);
    for (const t of [PLATFORM, WIRED, DEMO]) {
      entered = t;
      expect([t.id, (await su(LIST, t)).status]).toEqual([t.id, 404]);
    }
    expect(master.sent).toEqual([]);
    tenant._test({ setRecord: [PLATFORM, PLATFORM_RECORD] });
    entered = PLATFORM;
    expect((await su(LIST, PLATFORM)).status).toBe(200);
  });

  test('a suspended platform tenant is still the platform tenant (a live row): the console is not handed to anyone else', async () => {
    tenant._test({ setRecord: [PLATFORM, { dbName: 'yc_plat', status: 'suspended' }] });
    expect(tenant.platform()).toBe(PLATFORM);
    entered = WIRED;
    expect((await su(LIST, WIRED)).status).toBe(404);
  });
});

describe('GET /api/firm-data `platform`: what the shell is told', () => {
  const firmData = async (t) => {
    entered = t;
    const r = await call('/api/firm-data', { bearer: staffToken(t) });
    return [r.status, (await r.json()).platform];
  };
  test('true on the platform tenant alone — a real boolean', async () => {
    expect(await firmData(PLATFORM)).toEqual([200, true]);
    expect(await firmData(WIRED)).toEqual([200, false]);
    expect(await firmData(DEMO)).toEqual([200, false]);
  });
  test('false for everyone while there is no platform tenant', async () => {
    tenant._test({ setRecord: [PLATFORM, null] });
    expect(await firmData(PLATFORM)).toEqual([200, false]);
    expect(await firmData(WIRED)).toEqual([200, false]);
  });
});

// ── the listing sites, found by sweep ───────────────────────────────────────
describe('every way into a platform page is the platform tenant\'s alone (an inventory found by sweep)', () => {
  const PUBLIC = path.join(ROOT, 'public');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const FILES = walk(PUBLIC).filter((f) => /\.(html|js)$/.test(f)).map((f) => ({ rel: path.relative(PUBLIC, f), src: fs.readFileSync(f, 'utf8') }));
  const SHELL = FILES.find((f) => f.rel === 'index.html').src;
  // the platform's routes: every path of a router whose first layer is the platform check
  const ROUTE_FILES = fs.readdirSync(path.join(ROOT, 'routes')).filter((f) => /\.js$/.test(f))
    .filter((f) => /\.isPlatform\(req\.tenant\)/.test(fs.readFileSync(path.join(ROOT, 'routes', f), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')) && f !== 'api.firmData.js');
  const PREFIXES = ROUTE_FILES.flatMap((f) => [...fs.readFileSync(path.join(ROOT, 'routes', f), 'utf8').matchAll(/router\.use\('([^']+)', platformOnly\)/g)].map((m) => m[1]));
  // the pages that call one
  const PAGES = FILES.filter((f) => f.rel !== 'index.html' && PREFIXES.some((p) => f.src.includes(p))).map((f) => f.rel);
  // the shell's panes that load one: <div id="…"> … <iframe data-src="/<page>"
  const PANES = PAGES.flatMap((pg) => [...SHELL.matchAll(new RegExp('<div id="([A-Za-z0-9]+)"[^>]*>\\s*<iframe data-src="/' + pg.replace(/[.]/g, '\\.') + '"', 'g'))].map((m) => m[1]));
  // the registry, as the shell loads it
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(PUBLIC, 'js', 'featureRegistry.js'), 'utf8'), ctx);
  const REG = ctx.window.FEATURE_REGISTRY; const LAYOUTS = ctx.window.DEFAULT_LAYOUTS;
  const ITEMS = Object.keys(REG).filter((k) => PANES.includes(REG[k].target));

  test('the inventory itself: one router, one prefix, one page, one pane, one launcher item', () => {
    expect(ROUTE_FILES).toEqual(['admin.platform.js']);
    expect(PREFIXES).toEqual(['/api/admin/platform']);
    expect(PAGES).toEqual(['platformTenants.html']);
    expect(PANES).toEqual(['platformTenantsDiv']);
    expect(ITEMS).toEqual(['adminPlatformTenants']);
  });

  test('every item that opens a platform pane carries the platform gate, and nothing else does', () => {
    for (const id of ITEMS) expect([id, REG[id].gate]).toEqual([id, 'platform']);
    expect(Object.keys(REG).filter((k) => REG[k].gate === 'platform')).toEqual(ITEMS);
  });

  test('a platform page or pane is named by the shell and the registry alone; no shipped layout places a platform item', () => {
    for (const pg of PAGES) expect([pg, FILES.filter((f) => f.rel !== pg && f.src.includes(pg)).map((f) => f.rel)]).toEqual([pg, ['index.html']]);
    for (const pane of PANES) expect([pane, FILES.filter((f) => f.src.includes(pane)).map((f) => f.rel).sort()]).toEqual([pane, ['index.html', 'js/featureRegistry.js']]);
    for (const id of ITEMS) {
      expect([id, FILES.filter((f) => f.src.includes(id)).map((f) => f.rel)]).toEqual([id, ['js/featureRegistry.js']]);
      expect([id, JSON.stringify(LAYOUTS).includes(`"${id}"`)]).toEqual([id, false]);
    }
    // the shell names the pane once: its container. No onclick, no data-target, no link of its own opens it.
    for (const pane of PANES) expect([pane, SHELL.split(pane).length - 1]).toEqual([pane, 1]);
  });
});

// LAST in the file: it replaces the module registry (jest.resetModules), and a lazy require made by an earlier
// block's routes after that would resolve in the new one.
describe('row 1 under another slug is a customer, not the operator', () => {
  // A second world in this process: fresh modules, wired 3, row 1 under `slug`. The registry switch is unset, so a
  // request the gate lets through answers 200 { registry: { enabled: false } } and reads nothing.
  async function world(slug) {
    jest.resetModules();
    const t2 = require('../lib/tenant');
    const tok = require('../lib/tokenTenant');
    const sup = require('../lib/auth.superuser');
    const wired = t2.implicit();
    const one = t2._test({ add: { id: 1, slug, record: { dbName: 'yc_row1', status: 'active' } } });
    let as = one;
    const mk = (...routers) => {
      const app = express();
      app.use((req, _res, next) => { req.db = dbOf(as); req.tenant = as; t2.run(as, next); });
      for (const r of routers) app.use(r);
      return app;
    };
    const s = await listen(mk(require('../routes/admin.platform'), require('../routes/api.firmData')));
    const b = await listen(mk());
    const at = (srv) => `http://127.0.0.1:${srv.address().port}`;
    const out = { platform: t2.platform() && { ...t2.platform() }, isPlatform: [t2.isPlatform(one), t2.isPlatform(wired)], console: {}, sameAsBare: {}, firmData: {} };
    try {
      for (const t of [one, wired]) {
        as = t;
        const bearer = jwt.sign(tok.stamp({ sub: SU_ID, username: 'op', user_type: 'staff', user_auth: 'authorized', aud: 'staff', roles: ['su'] }, t), SECRET, { expiresIn: '1h' });
        const headers = { authorization: `Bearer ${bearer}`, 'x-su-elevation': sup.mintElevationToken(SU_ID, t) };
        const got = await fetch(at(s) + LIST, { headers });
        const want = await fetch(at(b) + LIST, { headers });
        out.console[t.id] = got.status;
        out.sameAsBare[t.id] = (await got.text()) === (await want.text());
        out.firmData[t.id] = (await (await fetch(at(s) + '/api/firm-data', { headers })).json()).platform;
      }
    } finally {
      for (const x of [s, b]) { if (x.closeAllConnections) x.closeAllConnections(); await new Promise((r) => x.close(r)); }
    }
    return out;
  }
  beforeEach(() => { delete process.env.MASTER_DATABASE; });
  afterAll(() => { jest.resetModules(); });

  test('wired 3, row 1 `acme`: platform() is null, the console is "no such route" for every tenant, firm-data says platform:false', async () => {
    expect(await world('acme')).toEqual({ platform: null, isPlatform: [false, false], console: { 1: 404, 3: 404 }, sameAsBare: { 1: true, 3: true }, firmData: { 1: false, 3: false } });
  });
  test('the control: the same world with row 1 named `platform` serves its superuser, and only it', async () => {
    expect(await world('platform')).toEqual({ platform: { id: 1, slug: 'platform' }, isPlatform: [true, false], console: { 1: 200, 3: 404 }, sameAsBare: { 1: false, 3: true }, firmData: { 1: true, 3: false } });
  });
});
