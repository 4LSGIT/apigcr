// tests/platformTenants.route.test.js
//
// routes/admin.platform.js over real HTTP (tenancy PC2): the platform
// operator's read-only view of the registry.
//
// WHAT IS LOCKED
//   - a request entered as any tenant but tenant 1 — signed out, staff, or a
//     stepped-up SUPERUSER of that tenant whose tokens are that tenant's own —
//     gets the app's "no such route": the same status, headers and bytes as
//     an app that does not mount this router at all, decided before any
//     authentication (nothing is audited, the registry is not touched);
//   - on tenant 1: signed out 401; staff 403; an API key 403; a superuser
//     without the password step-up 401 elevation_required; a stepped-up
//     superuser 200;
//   - the registry switch unset: 200 { registry: { enabled: false }, tenants: [] },
//     and no handle is asked for;
//   - a registry read that fails: 503 with a code and nothing of the registry;
//   - :slug is judged as text in the registry's slug shape before anything is
//     read; an unknown slug is a 404 with a code;
//   - the route's source: GET only, the guard on both, one reader of
//     req.tenant, no credential column.
//
// The service is the real one over a scripted control-plane handle, given to
// the loader through its own seam (lib/tenantRegistry.js _test({ db })): no
// pool is opened. Tenant 1's own pool module is mocked (its real one would
// dial this machine's proxy). Every name is made up (example.test; yc_*).
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-platform-tenants';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-platform';   // secret-scan: allow

const mockOneQuery = jest.fn();
jest.mock('../startup/db', () => ({ query: (...a) => mockOneQuery(...a) }));
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });
jest.mock('../lib/alerting', () => ({ alert: jest.fn() }));
// PC2.5: tenant 2's own pool is a handle that answers the schema drift statements (a real one needs a credential
// and a server). lib/tenantDb is the real module with that one seam; tenant 1's pool stays the mocked startup/db.
const mockTwo = { handle: null };
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  return Object.freeze({ ...real, getDb: (t) => (t && t.id === 2 && mockTwo.handle ? mockTwo.handle : real.getDb(t)) });
});

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');

const tenant = require('../lib/tenant');
const tokenTenant = require('../lib/tokenTenant');
const registry = require('../lib/tenantRegistry');
const svc = require('../services/platform/tenantOverview');
const { mintElevationToken, _resetRateLimits } = require('../lib/auth.superuser');

const SECRET = process.env.JWT_SECRET;
const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'routes', 'admin.platform.js'), 'utf8');
const ONE = tenant.implicit();
const OTHER = tenant._test({ add: { id: 2, slug: 'acme', record: { dbName: 'yc_acme', status: 'active' } } });

// ── the control-plane handle: answers the service's statements, or fails ────
const master = { sent: [], fail: null };
master.query = async (arg) => {
  master.sent.push(arg);
  if (master.fail) throw master.fail;
  switch (arg.sql) {
    case svc.TABLES_SQL: return [[], []];
    case svc.BUCKET_COLUMN_SQL: return [[{ n: 1 }], []];
    case svc.STORAGE_COLUMNS_SQL: return [[{ n: 0 }], []];   // the two later bucket columns: not on this registry
    case svc.TENANTS_SQL: return [[
      { id: 1, slug: '4lsg', db_name: 'yc_one', status: 'active', created_at: new Date('2026-01-01T00:00:00Z'), doc_bucket: null },
      { id: 2, slug: 'acme', db_name: 'yc_acme', status: 'provisioning', created_at: new Date('2026-12-01T00:00:00Z'), doc_bucket: null },
    ], []];
    case svc.HOSTS_SQL: return [[{ hostname: 'one.example.test', tenant_id: 1, role: 'app', kind: 'custom', status: 'active', verified_at: null }], []];
    case svc.CREDENTIAL_ROLES_SQL: return [[{ tenant_id: 2, role: 'app' }], []];
    default: throw new Error('unscripted statement: ' + arg.sql);
  }
};

// ── req.db: the audit log and nothing else ──────────────────────────────────
const audits = [];
const db = {
  query: jest.fn(async (sql, params) => {
    if (/INSERT INTO admin_audit_log/i.test(sql)) { audits.push(params); return [{}]; }
    return [[]];
  }),
};

let entered = ONE;           // the tenant server.js would have entered the request as
let server; let base; let bare; let bareBase;

const listen = (app) => new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
function appWith(router) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; if (entered !== null) req.tenant = entered; tenant.run(entered || ONE, next); });
  if (router) app.use(router);
  return app;
}

beforeAll(async () => {
  server = await listen(appWith(require('../routes/admin.platform')));
  base = `http://127.0.0.1:${server.address().port}`;
  bare = await listen(appWith(null));                                  // the same app WITHOUT the router
  bareBase = `http://127.0.0.1:${bare.address().port}`;
});
afterAll(async () => {
  for (const s of [server, bare]) { if (s.closeAllConnections) s.closeAllConnections(); await new Promise((r) => s.close(r)); }
});

beforeEach(() => {
  entered = ONE;
  master.sent.length = 0; master.fail = null;
  audits.length = 0;
  mockOneQuery.mockReset();
  mockOneQuery.mockImplementation(async () => [[{ key: 'process_jobs_last_heartbeat_at', value: new Date(Date.now() - 20000).toISOString() }], []]);
  process.env.MASTER_DATABASE = 'yc_master';
  registry._test({ db: master });
  _resetRateLimits();
  delete process.env.SU_STEPUP;
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { delete process.env.MASTER_DATABASE; jest.restoreAllMocks(); });

const SU_ID = 6;
const staffToken = (t, over = {}) => jwt.sign(
  tokenTenant.stamp({ sub: SU_ID, username: 'fred', user_type: 'staff', user_auth: 'authorized', aud: 'staff', roles: ['su'], ...over }, t),
  SECRET, { expiresIn: '1h' });
const call = (p, { bearer, elev, apiKey, method = 'GET', at = base } = {}) => fetch(at + p, {
  method,
  headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(elev ? { 'x-su-elevation': elev } : {}), ...(apiKey ? { 'x-api-key': apiKey } : {}) },
});
const su = (p, t = ONE, opts = {}) => call(p, { bearer: staffToken(t), elev: mintElevationToken(SU_ID, t), ...opts });
const LIST = '/api/admin/platform/tenants';
const wire = async (res) => ({ status: res.status, type: res.headers.get('content-type'), csp: res.headers.get('content-security-policy'), nosniff: res.headers.get('x-content-type-options'), cache: res.headers.get('cache-control'), body: await res.text() });

describe('any tenant but tenant 1: there is no such route', () => {
  test.each([LIST, `${LIST}/acme`, `${LIST}/4lsg`, '/api/admin/platform', '/api/admin/platform/anything/else'])('%s — a stepped-up superuser of that tenant gets exactly what an app without this router answers', async (p) => {
    entered = OTHER;
    const got = await wire(await su(p, OTHER));
    const want = await wire(await su(p, OTHER, { at: bareBase }));
    expect(want.status).toBe(404);
    expect(want.body).toContain(`Cannot GET ${p}`);
    expect(got).toEqual(want);
  });

  test('it is decided BEFORE authentication: signed out, staff and superuser all get that answer; nothing is audited and the registry is never touched', async () => {
    entered = OTHER;
    const outs = [
      await call(LIST),
      await call(LIST, { bearer: 'not-a-token' }),
      await call(LIST, { bearer: staffToken(OTHER, { roles: [] }) }),
      await call(LIST, { bearer: staffToken(OTHER) }),                  // a superuser with no step-up: on tenant 1 this is a 401
      await su(LIST, OTHER),
      await su(LIST, ONE),                                              // tenant 1's own tokens, presented on another tenant's host
      await call(LIST, { apiKey: process.env.INTERNAL_API_KEY }),
    ];
    expect(outs.map((r) => r.status)).toEqual([404, 404, 404, 404, 404, 404, 404]);
    for (const r of outs) expect(await r.text()).toContain('Cannot GET /api/admin/platform/tenants');
    expect(audits).toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
    expect(master.sent).toEqual([]);
    expect(mockOneQuery).not.toHaveBeenCalled();
  });

  test('a request with no tenant at all, and one whose tenant is a look-alike of tenant 1, are treated the same', async () => {
    entered = null;
    expect((await su(LIST)).status).toBe(404);
    const app = express();
    app.use((req, _res, next) => { req.db = db; req.tenant = { id: 1, slug: ONE.slug }; tenant.run(ONE, next); });
    app.use(require('../routes/admin.platform'));
    const s = await listen(app);
    try {
      expect((await su(LIST, ONE, { at: `http://127.0.0.1:${s.address().port}` })).status).toBe(404);
    } finally { if (s.closeAllConnections) s.closeAllConnections(); await new Promise((r) => s.close(r)); }
    expect(master.sent).toEqual([]);
  });

  test('other verbs on the path have no handler on any tenant', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect([method, (await su(LIST, ONE, { method })).status]).toEqual([method, 404]);
      expect([method, (await su(`${LIST}/acme`, ONE, { method })).status]).toEqual([method, 404]);
    }
    expect(master.sent).toEqual([]);
  });
});

describe('tenant 1: superuserOnlyFor(platform)', () => {
  test.each([LIST, `${LIST}/acme`])('%s — signed out 401; staff 403; an API key 403; a superuser without step-up 401 elevation_required', async (p) => {
    expect((await call(p)).status).toBe(401);
    expect((await call(p, { bearer: staffToken(ONE, { sub: 22, roles: [] }) })).status).toBe(403);
    expect((await call(p, { bearer: staffToken(ONE, { sub: 22, roles: ['admin'] }) })).status).toBe(403);
    expect((await call(p, { apiKey: process.env.INTERNAL_API_KEY })).status).toBe(403);
    const noElev = await call(p, { bearer: staffToken(ONE) });
    expect(noElev.status).toBe(401);
    expect((await noElev.json()).code).toBe('elevation_required');
    // a step-up minted for another user, or for another tenant, is not one
    expect((await call(p, { bearer: staffToken(ONE), elev: mintElevationToken(7, ONE) })).status).toBe(401);
    expect((await call(p, { bearer: staffToken(ONE), elev: mintElevationToken(SU_ID, OTHER) })).status).toBe(401);
    expect(master.sent).toEqual([]);
    expect(mockOneQuery).not.toHaveBeenCalled();
    // every refusal past authentication is audited under the tool's own name
    expect(audits.map((a) => [a[0], a[5]])).toEqual([['platform', 'rejected_not_su'], ['platform', 'rejected_not_su'], ['platform', 'rejected_not_su'], ['platform', 'rejected_no_elevation'], ['platform', 'rejected_no_elevation'], ['platform', 'rejected_no_elevation']]);
  });

  test('a stepped-up superuser: 200, the service\'s answer, never cached', async () => {
    const res = await su(LIST);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.registry).toEqual({ enabled: true, loads: 0, lastLoadAt: null, lastOkAt: null, consecutiveFailures: 0, quietFailuresLastHour: 0, lastErrorCode: null, liveCount: null, docBucketColumn: null });
    expect(body.tenants.map((t) => [t.id, t.slug, t.status, t.isImplicit, t.dbName, t.credentialRoles])).toEqual([[1, '4lsg', 'active', true, 'yc_one', []], [2, 'acme', 'provisioning', false, 'yc_acme', ['app']]]);
    expect(body.tenants[0].health).toMatchObject({ ok: true, error: null });
    expect(body.tenants[0].health.heartbeatAgeSec).toBeGreaterThanOrEqual(19);
    expect(body.tenants[1].health).toBeNull();
    expect(mockOneQuery).toHaveBeenCalledTimes(1);                     // tenant 1's own pool, through lib/tenantDb
    expect(mockOneQuery.mock.calls[0][0]).toEqual({ sql: svc.HEALTH_SQL, values: [svc.HEARTBEAT_KEY, svc.SWEEP_KEY], timeout: svc.HEALTH_MS });
  });

  test('a tenant the registry says is active but this process has not loaded: its health says so by code, the rest is whole', async () => {
    const real = master.query;
    master.query = async (arg) => (arg.sql === svc.TENANTS_SQL
      ? [[{ id: 1, slug: '4lsg', db_name: 'yc_one', status: 'active', created_at: null, doc_bucket: null }, { id: 9, slug: 'late', db_name: 'yc_late', status: 'active', created_at: null, doc_bucket: null }], []]
      : real(arg));
    try {
      const body = await (await su(LIST)).json();
      expect(body.tenants.map((t) => [t.slug, t.health.ok, t.health.error])).toEqual([['4lsg', true, null], ['late', false, 'TENANT_NOT_LOADED']]);
    } finally { master.query = real; }
  });

  test('one tenant: 200 with its record; an unknown slug 404 with a code', async () => {
    const res = await su(`${LIST}/acme`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.tenant).toMatchObject({ id: 2, slug: 'acme', dbName: 'yc_acme', provisioningSteps: [], recentMigrations: null, health: null });
    const none = await su(`${LIST}/nobody`);
    expect([none.status, await none.json()]).toEqual([404, { error: 'No tenant with that slug is on the registry.', code: 'tenant_not_found' }]);
  });

  describe('schema drift (PC2.5)', () => {
    const fake = require('./helpers/schemaDriftFake');
    const activeAcme = (real) => async (arg) => (arg.sql === svc.TENANTS_SQL
      ? [[{ id: 1, slug: '4lsg', db_name: 'yc_one', status: 'active', created_at: null, doc_bucket: null }, { id: 2, slug: 'acme', db_name: 'yc_acme', status: 'active', created_at: null, doc_bucket: null }], []]
      : real(arg));
    let real; let one;
    beforeEach(() => {
      svc._test({ resetDrift: true });
      real = master.query;
      master.query = activeAcme(real);
      const behind = fake.base();
      delete behind.columns.log.log_data;
      mockTwo.handle = fake.handle(behind);
      one = fake.handle(fake.base());
      // tenant 1's pool: its health rows, and its own schema
      mockOneQuery.mockImplementation(async (arg) => (arg.sql === svc.HEALTH_SQL ? [[], []] : one.query(arg)));
    });
    afterEach(() => { master.query = real; mockTwo.handle = null; svc._test({ resetDrift: true }); });
    const schemaReads = () => mockTwo.handle.sent.filter((a) => a.sql !== svc.HEALTH_SQL).length;

    test('the list computes nothing: drift is null until a detail has been asked, then the counts', async () => {
      const body = await (await su(LIST)).json();
      expect(body.tenants.map((t) => [t.slug, t.drift])).toEqual([['4lsg', null], ['acme', null]]);
      expect([schemaReads(), one.sent.length]).toEqual([0, 0]);
      const dt = await (await su(`${LIST}/acme`)).json();
      expect(dt.tenant.drift).toMatchObject({ behind: 1, ahead: 0, comments: 0, orphans: 0, error: null, total: 1, findings: [{ class: 'missing_column', object: 'log.log_data', detail: 'tenant 1 has it, this tenant does not' }] });
      expect([schemaReads(), one.sent.length]).toEqual([11, 11]);
      const again = await (await su(LIST)).json();
      expect(again.tenants[1].drift).toMatchObject({ behind: 1, ahead: 0, error: null });
      expect(again.tenants[1].drift).not.toHaveProperty('findings');
      expect(schemaReads()).toBe(11);
    });

    test('?fresh=1 compares again; no parameter, or any other value of it, answers what is kept', async () => {
      await su(`${LIST}/acme`);
      expect(schemaReads()).toBe(11);
      for (const q of ['', '?fresh=0', '?fresh=true', '?fresh=1&fresh=1', '?fresh[]=1']) {
        expect((await su(`${LIST}/acme${q}`)).status).toBe(200);
        expect([q, schemaReads()]).toEqual([q, 11]);
      }
      const res = await su(`${LIST}/acme?fresh=1`);
      expect((await res.json()).tenant.drift).toMatchObject({ behind: 1, total: 1 });
      expect(schemaReads()).toBe(22);
    });

    test('a schema that cannot be read is a code in a 200, never a 503 and never text', async () => {
      mockTwo.handle = fake.handle(fake.base(), { fail: { on: 'columns', err: Object.assign(new Error("Table 'yc_acme.x' for 'yc_t2_app'@'10.0.0.9'"), { code: 'ER_NO_SUCH_TABLE' }) } });
      const res = await su(`${LIST}/acme`);
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(JSON.parse(text).tenant.drift).toMatchObject({ error: 'ER_NO_SUCH_TABLE', side: 'tenant', behind: null, findings: [] });
      expect(text).not.toMatch(/yc_t2_app|10\.0\.0\.9|Table '/);
    });
  });

  test.each(['ACME', 'a_b', '-acme', 'a.b', 'acme%20', "acme'--", 'a'.repeat(64), '%3Cimg%3E'])('a slug that is not one (%s): 400 before anything is read', async (slug) => {
    const res = await su(`${LIST}/${slug}`);
    expect([res.status, await res.json()]).toEqual([400, { error: 'Not a tenant slug.', code: 'bad_slug' }]);
    expect(master.sent).toEqual([]);
  });
});

describe('the registry', () => {
  test('switch unset: 200 { registry: { enabled: false }, tenants: [] } — no handle is asked for; one tenant by slug is a 404', async () => {
    delete process.env.MASTER_DATABASE;
    const res = await su(LIST);
    expect([res.status, await res.json()]).toEqual([200, { registry: { enabled: false }, tenants: [] }]);
    expect((await su(`${LIST}/4lsg`)).status).toBe(404);
    expect(master.sent).toEqual([]);
    expect(mockOneQuery).not.toHaveBeenCalled();
  });

  test.each([LIST, `${LIST}/acme`])('%s — a read that fails: 503 with codes, no partial data, and none of the engine\'s text', async (p) => {
    master.fail = Object.assign(new Error("Access denied for user 'yc_master_ro'@'10.9.8.7' to database 'yc_master'"), { code: 'ER_DBACCESS_DENIED_ERROR' });
    const res = await su(p);
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'The tenant registry could not be read.', code: 'registry_unreadable', cause: 'ER_DBACCESS_DENIED_ERROR' });
    expect(text).not.toMatch(/yc_master_ro|10\.9\.8\.7|tenants/);
    expect(console.error.mock.calls.map((c) => c.join(' '))).toEqual(['[platform] the tenant registry could not be read (ER_DBACCESS_DENIED_ERROR)']);
    expect(mockOneQuery).not.toHaveBeenCalled();
  });

  test('a read that fails halfway answers nothing of what was read', async () => {
    const real = master.query;
    master.query = async (arg) => { if (arg.sql === svc.CREDENTIAL_ROLES_SQL) throw Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' }); return real(arg); };
    try {
      const res = await su(LIST);
      expect(res.status).toBe(503);
      expect(await res.text()).not.toMatch(/4lsg|acme|yc_one|example\.test/);
    } finally { master.query = real; }
  });

  test('with no handle to be had (under jest, none injected) the answer is a 503, not a crash', async () => {
    registry._test({ db: null });
    const res = await su(LIST);
    expect([res.status, (await res.json()).cause]).toEqual([503, 'NO_HANDLE_UNDER_JEST']);
  });
});

describe('the source', () => {
  const code = SOURCE.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

  test('GET only, both behind the same guard; the tenant check is the router\'s first layer', () => {
    expect(code.match(/router\.(get|post|put|patch|delete|all)\(/g)).toEqual(['router.get(', 'router.get(']);
    expect(code).toContain("router.get('/api/admin/platform/tenants', ...guard, async (req, res) => {");
    expect(code).toContain("router.get('/api/admin/platform/tenants/:slug', ...guard, async (req, res) => {");
    expect(code).toContain("const guard = superuserOnlyFor(TOOL);");
    expect(code).toContain("const TOOL = 'platform';");
    expect(code.indexOf("router.use('/api/admin/platform', platformOnly);")).toBeGreaterThan(0);
    expect(code.indexOf("router.use('/api/admin/platform', platformOnly);")).toBeLessThan(code.indexOf('router.get('));
    expect(code.match(/router\.use\(/g)).toHaveLength(1);
    const stack = require('../routes/admin.platform').stack;
    expect(stack[0].name).toBe('platformOnly');
    expect(stack.slice(1).map((l) => l.route && l.route.path)).toEqual(['/api/admin/platform/tenants', '/api/admin/platform/tenants/:slug']);
  });

  test('one reader of req.tenant; no credential column, no pool module, no statement of its own', () => {
    expect(code.match(/req\.tenant/g)).toHaveLength(1);
    expect(code).toContain('if (tenant.isPlatform(req.tenant)) return next();');
    expect(SOURCE).not.toMatch(/password_enc|username|startup\/|\.query\(|SELECT /);
  });
});
