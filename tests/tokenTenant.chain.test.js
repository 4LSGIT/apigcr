// tests/tokenTenant.chain.test.js
//
/**
 * Tenancy T6 — the tenant claim through the REAL server.js, with two registry
 * tenants: a token (or MAC) minted on one tenant's host is refused on the
 * other's, at every verify site, in both directions.
 *
 * tests/tokenTenant.sites.test.js proves each site against a req.tenant the
 * test sets. THIS file proves the other half: that server.js is what sets it —
 * from the host, for every router — so the sites see the right one.
 *
 * HOW server.js LOADS HERE (the harness of tests/tenantChain.test.js)
 *   - `dotenv` is mocked: .env is never read (on a dev machine 127.0.0.1:3306
 *     is production). The three startup/ pool modules are stubs; startup/init
 *     is mocked; lib/alerting's alert() is a recorder.
 *   - lib/tenant is real; the request entry is tests/helpers/hostEntryStub.js,
 *     answering a second registry tenant for ONE made-up host. lib/tenantDb is real with ONE thing changed: the
 *     second tenant has a database (a second stub). Before T8 no pool module
 *     can hand one out, and without one a request for tenant 2 is a 500
 *     before any router — it would never reach a token check.
 *   - express's `listen` is captured, and a PROBE router (a virtual module) is
 *     mounted before the real routers: the four verify sites as bare
 *     middlewares, and the same four behind a middleware that DELETES
 *     req.tenant (what a verify site answers when server.js's resolution is
 *     lost on the way).
 *   The real routers are all mounted; the mints and MAC checks used below are
 *   the real routes (/login, /api/portal/verify-pin, /api/portal/me,
 *   /admin/elevate, /api/book/:slug, /api/documents/upload-commit).
 *
 * The last describe runs the same real chain in a plain node child, where the
 * jest-only allowance of lib/tokenTenant.js does not exist, with ONE tenant
 * (production's shape today): a request that has lost req.tenant is a 401 at
 * each verify site.
 *
 * Every wait is bounded (AbortSignal on each fetch; a timeout on the child).
 * Mutation-checked by jest exit code (T6 report).
 *
 * Run: npx jest tests/tokenTenant.chain.test.js
 */
'use strict';

process.env.JWT_SECRET = 'token-tenant-chain-test-secret';
delete process.env.JWT_VERSION;
delete process.env.SU_STEPUP;

jest.setTimeout(20000);

const mockPassword = 'correct horse';
const mockPin = '482913';
const mockPool = (name) => {
  const pool = {
    __pool: name,
    queries: [],
    query: async (sql, params = []) => {
      const f = String(sql).replace(/\s+/g, ' ').trim();
      pool.queries.push({ sql: f, params });
      if (/min_client_build/.test(f)) return [[{ value: '2026-01-02 03:04' }], []];
      // T8d-2: a tenant other than the implicit one has no zone but its own row (lib/firmTime.js)
      if (name === 'second tenant main' && /^SELECT `key`, `value` FROM app_settings WHERE `key` IN/.test(f)) return [[{ key: 'firm_timezone', value: 'Asia/Jerusalem' }], []];
      if (/FROM users u .* WHERE u\.username = \?/.test(f)) {
        return [[{ user: 6, username: 'IT', user_type: 1, user_auth: 'authorized', roles: 'su,it', password_hash: require('bcrypt').hashSync(mockPassword, 4) }], []];
      }
      if (/^SELECT u\.password_version, s\.password_hash FROM users u .* WHERE u\.user = \?/.test(f)) return [[{ password_hash: require('bcrypt').hashSync(mockPassword, 4) }], []];
      if (/^SELECT contact_id FROM contact_(phones|emails)/.test(f)) return [[{ contact_id: 77 }], []];
      if (/FROM portal_login_pins/.test(f)) {
        return [[{ id: 1, pin_hash: require('../services/portalAuthService')._hashPin(mockPin), attempts: 0, live: 1 }], []];
      }
      if (/^SELECT portal_enabled, portal_session_version FROM contacts/.test(f)) return [[{ portal_enabled: 1, portal_session_version: 3 }], []];
      if (/^SELECT \* FROM booking_views WHERE slug = \? AND active = 1/i.test(f)) {
        return [params[0] === 'consult' ? [{ id: 7, slug: 'consult', active: 1, source_tag: null, provider_mode: 'fixed_one',
          provider_ids: '[1]', appt_type: 'Consultation', type_key: 'consultation', appt_length: 30, platform: 'telephone',
          granularity_min: 15, horizon_days: 30, min_notice_min: 0, buffer_min: 0, page_windows: null, collect_note: 0,
          confirm_template: null, confirm_sms: 0, confirm_email: 0, thankyou_html: null, redirect_url: null }] : [], []];
      }
      return [[], []];
    },
    execute: async (...a) => pool.query(...a),
    withTransaction: async (fn) => fn(pool),
    getConnection: async () => ({ query: async () => [[], []], execute: async () => [[], []], release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
  };
  return pool;
};
const mockDb = mockPool('main');
const mockSecondDb = mockPool('second tenant main');
const mockRo = mockPool('readonly');
const mockReport = mockPool('report');

jest.mock('dotenv', () => ({ config: () => ({}) }));
jest.mock('../startup/db', () => mockDb);
jest.mock('../startup/dbReadonly', () => mockRo);
jest.mock('../startup/dbReport', () => mockReport);
jest.mock('../startup/init', () => jest.fn());
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: async () => ({ id: null }) }));
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn(async () => ({})) }));

jest.mock('../lib/tenant', () => {
  const real = jest.requireActual('../lib/tenant');
  real._test({ add: { id: 2, slug: 'second' } });
  return real;
});
// T8c: which tenant a request is entered as is lib/frontDoor.js's; this suite is about what
// follows the entry, so the entry is the stub of tests/helpers/hostEntryStub.js (the host
// `tenant-two.test` → the second tenant; the real gate, told no request is loopback).
jest.mock('../lib/frontDoor', () => require('./helpers/hostEntryStub')());
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  return Object.freeze({ ...real, getDb: (t) => (t && t.id === 2 && require('../lib/tenant').isTenant(t) ? mockSecondDb : real.getDb(t)) });
});

const mockSeen = [];
jest.mock('../routes/__t6Probe.js', () => {
  const express = require('express');
  const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
  const requireAuth = require('../lib/auth.requireAuth');
  const su = require('../lib/auth.superuser');
  const router = express.Router();
  const ok = (req, res) => { mockSeen.push({ url: req.originalUrl, tenant: req.tenant, db: req.db }); res.json({ ok: true }); };
  const drop = (req, _res, next) => { delete req.tenant; next(); };
  for (const [prefix, pre] of [['/__t6', []], ['/__t6/dropped', [drop]]]) {
    router.get(`${prefix}/jwtOrApiKey`, ...pre, jwtOrApiKey, ok);
    router.get(`${prefix}/requireAuth-staff`, ...pre, requireAuth({ audience: 'staff' }), ok);
    router.get(`${prefix}/requireAuth-contact`, ...pre, requireAuth({ audience: 'contact' }), ok);
    router.get(`${prefix}/elevation`, ...pre, ...su.superuserOnlyFor('t6_probe'), ok);
  }
  return router;
}, { virtual: true });

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const express = require('express');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');
const ROUTES = path.join(ROOT, 'routes');
const SECRET = process.env.JWT_SECRET;

const tenant = require('../lib/tenant');
const A = tenant.implicit();
const B = tenant.byId(2);
const HOSTS = { a: null, b: 'tenant-two.test' };
const TENANTS = { a: A, b: B };
const POOLS = { a: mockDb, b: mockSecondDb };
const OTHER = { a: 'b', b: 'a' };

let app;
let server;
let base;
let errors;

beforeAll((done) => {
  const hadGuards = global.__ycProcessGuards;
  global.__ycProcessGuards = true;             // server.js must not hang process handlers on jest
  const quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  const realReaddir = fs.readdirSync;
  const readdir = jest.spyOn(fs, 'readdirSync').mockImplementation((p, ...rest) => {
    const out = realReaddir.call(fs, p, ...rest);
    return rest.length === 0 && path.resolve(String(p)) === ROUTES ? ['__t6Probe.js', ...out] : out;
  });
  const listen = jest.spyOn(express.application, 'listen').mockImplementation(function captureApp() { app = this; return { close() {} }; });
  require('../lib/firmConfig')._test({ viaTenantDb: true });
  require('../lib/firmConfig')._test({ tenant: B, db: mockSecondDb });
  require('../lib/publicHosts')._test({ viaTenantDb: true });
  require('../lib/publicHosts')._test({ tenant: B, db: mockSecondDb });
  require('../lib/appBuild')._test({ viaPlatformDb: true });
  try {
    require('../server.js');
  } finally {
    listen.mockRestore();
    readdir.mockRestore();
    quiet.forEach((s) => s.mockRestore());
    global.__ycProcessGuards = hadGuards;
  }
  // the second tenant's settings are read before its first request (in production the resolver waits for this)
  require('../lib/firmConfig').prime(B).then(() => {
    server = http.createServer(app).listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
  }, done);
}, 60000);

afterAll((done) => {
  if (!server) return done();
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(() => done());
});

beforeEach(() => {
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  mockSeen.length = 0;
});
afterEach(() => { jest.restoreAllMocks(); });
const authLines = () => errors.mock.calls.map((c) => c.join(' ')).filter((l) => l.startsWith('[auth]'));

let ipN = 0;
async function send(on, method, pathname, { token, elevation, body } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(HOSTS[on] ? { 'x-original-host': HOSTS[on] } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(elevation ? { 'x-su-elevation': elevation } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      'x-forwarded-for': `10.7.${Math.floor(++ipN / 250)}.${ipN % 250}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: res.status, text, json };
}
const answer = (r) => ({ status: r.status, text: r.text });
const badSig = (payload) => jwt.sign(payload, 'not-the-secret', { expiresIn: 600 });

/** Tokens minted by the REAL routes, on each tenant's host. */
const minted = { a: {}, b: {} };

describe('the load', () => {
  test('server.js itself was loaded, with every real router behind the probe', () => {
    expect(typeof app).toBe('function');
    expect(fs.readdirSync(ROUTES).filter((f) => f.endsWith('.js')).length).toBeGreaterThan(50);
  });

  test.each(['a', 'b'])('a request on tenant %s\'s host reaches a handler with that tenant and its own database', async (on) => {
    const login = await send(on, 'POST', '/login', { body: { username: 'IT', password: mockPassword } });
    expect(login.status).toBe(200);
    minted[on].staff = login.json.token;
    const r = await send(on, 'GET', '/__t6/jwtOrApiKey', { token: login.json.token });
    expect(r.status).toBe(200);
    expect(mockSeen).toHaveLength(1);
    expect(mockSeen[0].tenant).toBe(TENANTS[on]);
    expect(mockSeen[0].db).toBe(POOLS[on]);
  });
});

describe('the real mints, on each tenant\'s host', () => {
  test.each(['a', 'b'])('tenant %s: login, portal PIN and elevation tokens all carry that tenant\'s id and an expiry', async (on) => {
    const id = TENANTS[on].id;
    const staff = jwt.verify(minted[on].staff, SECRET);
    expect([staff.tn, staff.exp - staff.iat]).toEqual([id, 24 * 3600]);

    const pin = await send(on, 'POST', '/api/portal/verify-pin', { body: { identifier: '2485550100', pin: mockPin } });
    expect(pin.status).toBe(200);
    minted[on].contact = pin.json.token;
    const contact = jwt.verify(pin.json.token, SECRET);
    expect([contact.tn, contact.exp - contact.iat]).toEqual([id, 90 * 86400]);

    const elev = await send(on, 'POST', '/admin/elevate', { token: minted[on].staff, body: { password: mockPassword } });
    expect(elev.status).toBe(200);
    minted[on].elevation = elev.json.token;
    const e = jwt.verify(elev.json.token, SECRET);
    expect([e.tn, e.exp - e.iat, e.aud]).toEqual([id, 15 * 60, 'su-elev']);
  });
});

describe('a token minted on one tenant\'s host, sent to the other\'s', () => {
  const SITES = [
    ['jwtOrApiKey', '/__t6/jwtOrApiKey', 'staff', { sub: 6, username: 'IT', user_auth: 'authorized', aud: 'staff', roles: ['su'] }],
    ['requireAuth staff', '/__t6/requireAuth-staff', 'staff', { sub: 6, username: 'IT', user_auth: 'authorized', aud: 'staff', roles: ['su'] }],
    ['requireAuth contact', '/__t6/requireAuth-contact', 'contact', { sub: 77, aud: 'contact', ver: 3 }],
    ['requireAuth contact, a real route', '/api/portal/me', 'contact', { sub: 77, aud: 'contact', ver: 3 }],
  ];

  describe.each(SITES)('%s', (_n, pathname, kind, claims) => {
    test.each(['a', 'b'])('minted on %s: accepted there; on the other, the bad-signature answer', async (on) => {
      const other = OTHER[on];
      const token = minted[on][kind];
      expect(typeof token).toBe('string');
      const own = await send(on, 'GET', pathname, { token });
      expect(own.status).not.toBe(401);
      expect(authLines()).toEqual([]);

      const forged = await send(other, 'GET', pathname, { token: badSig({ ...claims, tn: TENANTS[other].id }) });
      expect(forged.status).toBe(401);
      const crossed = await send(other, 'GET', pathname, { token });
      expect(answer(crossed)).toEqual(answer(forged));
      expect(authLines()).toEqual([`[auth] token of tenant ${TENANTS[on].id} on tenant ${TENANTS[other].id}`]);
    });

    test('a token with no claim: accepted on the implicit tenant\'s host, refused on the second\'s', async () => {
      const claimless = jwt.sign(claims, SECRET, { expiresIn: 600 });
      expect((await send('a', 'GET', pathname, { token: claimless })).status).not.toBe(401);
      const forged = await send('b', 'GET', pathname, { token: badSig(claims) });
      expect(answer(await send('b', 'GET', pathname, { token: claimless }))).toEqual(answer(forged));
    });
  });

  test.each(['a', 'b'])('an elevation minted on %s: accepted there; on the other, the answer to a bad one', async (on) => {
    const other = OTHER[on];
    expect((await send(on, 'GET', '/__t6/elevation', { token: minted[on].staff, elevation: minted[on].elevation })).status).toBe(200);
    const forged = await send(other, 'GET', '/__t6/elevation', { token: minted[other].staff, elevation: badSig({ sub: '6', aud: 'su-elev', tn: TENANTS[other].id }) });
    expect(forged.json).toMatchObject({ code: 'elevation_required' });
    const crossed = await send(other, 'GET', '/__t6/elevation', { token: minted[other].staff, elevation: minted[on].elevation });
    expect(answer(crossed)).toEqual(answer(forged));
  });
});

describe('the two MACs, through the real routes', () => {
  test.each(['a', 'b'])('a booking form served on %s\'s host cannot be submitted to the other\'s', async (on) => {
    const cfg = await send(on, 'GET', '/api/book/consult/config');
    expect(cfg.status).toBe(200);
    const ts = cfg.json.ts - 5000;                                   // the form must be ≥ 3 s old; the route signed cfg.json.ts
    const sig = require('../routes/booking')._test.signTs(ts, TENANTS[on]);
    expect(require('../routes/booking')._test.signTs(cfg.json.ts, TENANTS[on])).toBe(cfg.json.sig);
    const own = await send(on, 'POST', '/api/book/consult', { body: { website: '', ts, sig } });
    expect(own.json).toEqual({ status: 'error', code: 'invalid_start' });         // past the signature
    const forged = await send(OTHER[on], 'POST', '/api/book/consult', { body: { website: '', ts, sig: 'ab'.repeat(32) } });
    expect(forged.json).toEqual({ status: 'error', code: 'invalid_request' });
    expect(answer(await send(OTHER[on], 'POST', '/api/book/consult', { body: { website: '', ts, sig } }))).toEqual(answer(forged));
  });

  test('a pre-T6 booking signature: the implicit tenant\'s host only', async () => {
    const ts = Date.now() - 5000;
    const sig = crypto.createHmac('sha256', SECRET).update(String(ts)).digest('hex');
    expect((await send('a', 'POST', '/api/book/consult', { body: { website: '', ts, sig } })).json.code).toBe('invalid_start');
    expect((await send('b', 'POST', '/api/book/consult', { body: { website: '', ts, sig } })).json.code).toBe('invalid_request');
  });

  test.each(['a', 'b'])('an upload ticket issued on %s is a bad ticket on the other', async (on) => {
    const other = OTHER[on];
    const tickets = require('../lib/uploadTicket');
    const ticket = tickets.sign({ path: '/Cases/C1/x.pdf', link_type: 'case', link_id: 'C1' }, undefined, TENANTS[on]);
    const forged = await send(other, 'POST', '/api/documents/upload-commit', { token: minted[other].staff, body: { ticket: `${ticket.split('.')[0]}.${'x'.repeat(43)}` } });
    expect(forged.status).toBe(400);
    expect(forged.text).toContain('invalid or has expired');
    expect(answer(await send(other, 'POST', '/api/documents/upload-commit', { token: minted[other].staff, body: { ticket } }))).toEqual(answer(forged));
    const own = await send(on, 'POST', '/api/documents/upload-commit', { token: minted[on].staff, body: { ticket } });
    expect(own.text).not.toContain('invalid or has expired');
  });
});

describe('a request whose req.tenant was lost after server.js set it (two tenants: no allowance)', () => {
  test.each([
    ['jwtOrApiKey', 'staff'], ['requireAuth-staff', 'staff'], ['requireAuth-contact', 'contact'],
  ])('%s answers the bad-signature 401 and names the route', async (site, kind) => {
    const forged = await send('a', 'GET', `/__t6/${site}`, { token: badSig({ sub: 6 }) });
    const r = await send('a', 'GET', `/__t6/dropped/${site}`, { token: minted.a[kind] });
    expect(answer(r)).toEqual(answer(forged));
    expect(mockSeen).toEqual([]);
    expect(authLines()).toEqual([`[auth] no registry tenant at a token check (GET /__t6/dropped/${site}) — refused`]);
  });

  test('elevation: the same', async () => {
    // jwtOrApiKey refuses first on a tenant-less request; the elevation check alone is the unit proof
    const r = await send('a', 'GET', '/__t6/dropped/elevation', { token: minted.a.staff, elevation: minted.a.elevation });
    expect(r.status).toBe(401);
    expect(mockSeen).toEqual([]);
  });
});

describe('the same real chain OUTSIDE jest, with one tenant (production\'s shape today)', () => {
  let out;
  beforeAll(() => {
    const env = { PATH: process.env.PATH, JWT_SECRET: 'token-tenant-fixture-secret',
      CREDENTIALS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') };          // a made-up at-rest key; no NODE_ENV, no JEST_WORKER_ID
    const raw = execFileSync(process.execPath, [path.join(__dirname, 'fixtures', 'tokenTenantChainNoJest.fixture.js')],
      { env, encoding: 'utf8', timeout: 90000 });
    out = JSON.parse(raw.trim().split('\n').pop());
  }, 100000);

  test('the child loaded the real server.js without the jest markers and reached no real pool', () => {
    expect(out.fixtureError).toBeUndefined();
    expect(out.env).toEqual({ NODE_ENV: null, JEST_WORKER_ID: null });
    expect(out.tenants).toBe(1);
    expect(out.routers).toBeGreaterThan(50);
    expect(out.poolsAreFake).toBe(true);
  });

  test('with req.tenant in place, each verify site accepts the implicit tenant\'s token (and a claimless one)', () => {
    expect(out.kept).toEqual({ jwtOrApiKey: 200, 'requireAuth-staff': 200, 'requireAuth-contact': 200, elevation: 200 });
    expect(out.claimless).toEqual({ jwtOrApiKey: 200, 'requireAuth-staff': 200, 'requireAuth-contact': 200 });
  });

  test('with req.tenant deleted, each verify site answers its bad-signature 401 — one tenant or not', () => {
    expect(out.dropped).toEqual(out.forged);
    expect(Object.values(out.dropped).map((r) => r.status)).toEqual([401, 401, 401, 401]);
    expect(out.reached).toEqual([]);
    expect(out.lines.filter((l) => /no registry tenant/.test(l)).length).toBeGreaterThanOrEqual(3);
  });

  test('with req.tenant deleted, /login mints nothing', () => {
    expect(out.loginDropped).toEqual({ status: 500, body: '{"error":"Login failed"}' });
    expect(out.loginKept.status).toBe(200);
    expect(out.loginKept.tn).toBe(1);
  });
});
