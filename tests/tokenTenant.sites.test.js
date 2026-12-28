// tests/tokenTenant.sites.test.js
//
/**
 * Tenancy T6 — every mint, every verify and both MACs, at the REAL routers
 * and middlewares, with two registry tenants.
 *
 * The app here is a bare express app: one middleware puts the tenant named by
 * the test's `x-test-tenant` header on req.tenant (a | b | absent) and that
 * tenant's own database stub on req.db; behind it sit the real routers
 * (routes/auth.login, api.impersonation, portal.auth, admin.elevate, booking,
 * api.documents) and four probe routes that are nothing but the real verify
 * middlewares. That server.js really puts req.tenant there, for every router,
 * is tests/tokenTenant.chain.test.js.
 *
 * WHAT IT PROVES, PER SITE
 *   mints    the token carries the request's tenant and an expiry no further
 *            out than the site's lifetime; a request with no tenant mints
 *            nothing (a registry of two: the jest allowance does not apply).
 *   verifies a token minted on A is accepted on A and refused on B, and the
 *            other way round; the refusal is BYTE FOR BYTE the answer to a bad
 *            signature at that site — status, headers, body and, at the staff
 *            sites, the jwt_api_audit_log row; a token with no claim is
 *            accepted on the implicit tenant and refused on the second; a
 *            request with no tenant is refused the same way.
 *   MACs     the same for an upload ticket and a booking form signature,
 *            plus the pre-T6 shape: accepted on the implicit tenant only, and
 *            only inside the MAC's own age window.
 *
 * No test reaches a pool: every handle is a stub defined here. Tokens are
 * minted in the test with a test secret. Every wait is bounded (fetch carries
 * an AbortSignal timeout).
 * Mutation-checked by jest exit code (T6 report).
 *
 * Run: npx jest tests/tokenTenant.sites.test.js
 */
'use strict';

process.env.JWT_SECRET = 'token-tenant-sites-test-secret';
delete process.env.JWT_VERSION;
delete process.env.SU_STEPUP;

jest.setTimeout(20000);

jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(async () => ({ id: null })) }));
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn(async () => ({})) }));
// Storage, for POST /api/documents/upload-link: the provider's link call is a recorder
// (nothing leaves the process), and the unsorted bin has a fixed path.
const mockDirectUpload = jest.fn(async (_db, { path, filename }) => ({ url: 'https://storage.invalid/upload', path: `${path}/${filename}` }));
jest.mock('../services/documentSourceService', () => ({
  ...jest.requireActual('../services/documentSourceService'),
  configured: () => 'dropbox',
  get: () => ({ directUpload: mockDirectUpload, stat: async () => { throw new Error('stub: no such file'); } }),
}));
jest.mock('../services/uploadTargetService', () => ({
  ...jest.requireActual('../services/uploadTargetService'),
  unsortedBasePath: jest.fn(async () => '/Unsorted'),
}));

const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');

const tenant = require('../lib/tenant');
const A = tenant.implicit();
const B = tenant._test({ add: { id: 2, slug: 'second' } });
const TENANTS = { a: A, b: B };
const OTHER = { a: 'b', b: 'a' };

const tokenTenant = require('../lib/tokenTenant');
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const requireAuth = require('../lib/auth.requireAuth');
const su = require('../lib/auth.superuser');
const tickets = require('../lib/uploadTicket');
const portalAuth = require('../services/portalAuthService');
const booking = require('../routes/booking');

const SECRET = process.env.JWT_SECRET;
const PASSWORD = 'correct horse';
const HASH = bcrypt.hashSync(PASSWORD, 4);
const PIN = '482913';
const VIEW = { id: 7, slug: 'consult', active: 1, source_tag: null, provider_mode: 'fixed_one',
  provider_ids: '[1]', appt_type: 'Consultation', type_key: 'consultation', appt_length: 30,
  platform: 'telephone', granularity_min: 15, horizon_days: 30, min_notice_min: 0, buffer_min: 0,
  page_windows: null, collect_note: 0, confirm_template: null, confirm_sms: 0, confirm_email: 0,
  thankyou_html: null, redirect_url: null };

// One database stub per tenant. It answers what the routers under test read;
// every statement is kept so an audit row can be compared.
function makeDb(name) {
  const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
  const db = {
    name,
    calls: [],
    query: async (sql, params = []) => {
      const f = flat(sql);
      db.calls.push({ sql: f, params });
      if (/FROM users u .* WHERE u\.username = \?/.test(f)) {
        return [[{ user: 6, username: 'IT', user_type: 1, user_auth: 'authorized', roles: 'su,it', password_hash: HASH, password_version: 5 }], []];
      }
      if (/^SELECT u\.password_version, s\.password_hash FROM users u .* WHERE u\.user = \?/.test(f)) return [[{ password_hash: HASH, password_version: 5 }], []];
      if (/FROM users WHERE user = \? LIMIT 1/.test(f)) {
        return Number(params[0]) === 6
          ? [[{ user: 6, username: 'IT', user_name: 'IT', user_type: 1, user_auth: 'authorized', roles: 'su,it' }], []]
          : [[{ user: 9, username: 'staff9', user_name: 'Staff Nine', user_type: 1, user_auth: 'authorized', roles: 'staff' }], []];
      }
      if (/^SELECT contact_id FROM contact_(phones|emails)/.test(f)) return [[{ contact_id: 77 }], []];
      if (/FROM portal_login_pins/.test(f)) return [[{ id: 1, pin_hash: portalAuth._hashPin(PIN), attempts: 0, live: 1 }], []];
      if (/^SELECT portal_enabled, portal_session_version FROM contacts/.test(f)) return [[{ portal_enabled: 1, portal_session_version: 3 }], []];
      if (/^SELECT \* FROM booking_views WHERE slug = \? AND active = 1/i.test(f)) return [params[0] === 'consult' ? [{ ...VIEW }] : [], []];
      return [[], []];
    },
    execute: async (...a) => db.query(...a),
    getConnection: async () => ({ query: async () => [[{ lockAcquired: 1 }]], release() {} }),
  };
  return db;
}
const dbs = { a: makeDb('a'), b: makeDb('b'), none: makeDb('none') };

let server;
let base;
let errors;

// The second tenant's own zone row, read through firmConfig's test seam: another tenant has no env and no default.
beforeAll(async () => {
  const firmConfig = require('../lib/firmConfig');
  firmConfig._test({ db: { query: async () => [[{ key: 'firm_timezone', value: 'Asia/Jerusalem' }]] }, tenant: B });
  await firmConfig.prime(B);
});

/**
 * For a request carrying x-test-lose-tenant: req.tenant answers the request's tenant ONCE — the
 * read the router's own auth gate makes (lib/tokenTenant.js resolve) — and undefined after, so the
 * handler behind the gate finds none. It models a tenant lost between the gate and the mint.
 */
function mockLoseTenant(req, _res, next) {
  if (!req.headers['x-test-lose-tenant']) return next();
  const real = req.tenant;
  let reads = 0;
  Object.defineProperty(req, 'tenant', { configurable: true, get: () => (reads++ === 0 ? real : undefined) });
  next();
}

beforeAll(async () => {
  // T8d-2: the second tenant's zone is its own row, read before its first request (lib/firmTime.js)
  const firmConfig = require('../lib/firmConfig');
  firmConfig._test({ tenant: B, db: { query: async () => [[{ key: 'firm_timezone', value: 'Asia/Jerusalem' }]] } });
  await firmConfig.prime(B);
  await new Promise((done) => {
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use((req, _res, next) => {
    const which = req.headers['x-test-tenant'];
    if (TENANTS[which]) req.tenant = TENANTS[which];
    else if (which === 'plain-object') req.tenant = { id: 1, slug: '4lsg' };    // present, but not a registry tenant
    req.db = dbs[TENANTS[which] ? which : 'none'];
    next();
  });
  // the four verify sites, as middlewares and nothing else
  const ok = (req, res) => res.json({ ok: true, auth: req.auth });
  app.get('/site/jwtOrApiKey', jwtOrApiKey, ok);
  app.get('/site/requireAuth-staff', requireAuth({ audience: 'staff' }), ok);
  app.get('/site/requireAuth-contact', requireAuth({ audience: 'contact' }), ok);
  app.get('/site/elevation', ...su.superuserOnlyFor('t6_probe'), ok);
  app.use(mockLoseTenant);                 // a tenant lost between a router's gate and its handler
  app.use(require('../routes/auth.login'));
  app.use(require('../routes/api.impersonation'));
  app.use(require('../routes/portal.auth'));
  app.use(require('../routes/admin.elevate'));
  // T8d-2: the booking routes read the firm's zone, which is the AMBIENT tenant's (lib/firmTime.js); server.js
  // enters it for every request, so this harness does for these paths. The signature still takes req.tenant.
  app.use('/api/book', (req, _res, next) => (tenant.isTenant(req.tenant) ? tenant.run(req.tenant, next) : next()));
  app.use(booking);
  app.use(require('../routes/api.documents'));
  // server.js enters the request's tenant for every router (tests/tokenTenant.chain.test.js); this bare app
  // does it for the one path here that reads the firm's time zone before its gate (sendGate.confirmClosed →
  // lib/firmTime.js firmTz(), which answers for the ambient tenant and guesses nothing with two).
  app.use('/api/mail/send', (req, _res, next) => (tenant.isTenant(req.tenant) ? tenant.run(req.tenant, next) : next()));
  app.use(require('../routes/api.mail'));
  app.use(require('../routes/api.mailboxes'));
  app.use(require('../routes/api.phoneComms'));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ status: 'error', message: err.message }));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
  });
});
afterAll((done) => { server.closeAllConnections(); server.close(done); });

beforeEach(() => {
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  for (const d of Object.values(dbs)) d.calls.length = 0;
  mockDirectUpload.mockClear();
  require('../services/uploadTargetService').unsortedBasePath.mockClear();
});
afterEach(() => { jest.restoreAllMocks(); });
const logged = () => errors.mock.calls.map((c) => c.join(' '));

let ipN = 0;
/** One request. `on`: a | b | none | plain-object. Answers status, the headers that are the site's, and the body's bytes. */
async function send(on, method, pathname, { token, elevation, body, headers = {} } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(on === 'none' ? {} : { 'x-test-tenant': on }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(elevation ? { 'x-su-elevation': elevation } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      // a fresh client per request: the routers' own limiters must never be what answers
      'x-forwarded-for': `10.6.${Math.floor(++ipN / 250)}.${ipN % 250}`,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  const h = {};
  for (const [k, v] of res.headers) if (!['date', 'connection', 'keep-alive'].includes(k) && !/^(x-)?ratelimit/.test(k)) h[k] = v;
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: res.status, headers: h, text, json };
}
const answer = (r) => ({ status: r.status, headers: r.headers, text: r.text });
/** The audit rows a request left on a tenant's handle, with what differs per request by construction removed. */
function auditRows(on) {
  return dbs[TENANTS[on] ? on : 'none'].calls
    .filter((c) => /INSERT INTO (jwt_api_audit_log|admin_audit_log)/.test(c.sql))
    .map((c) => ({ sql: c.sql, params: c.params.map((p) => (typeof p === 'string' ? p.replace(/10\.6\.\d+\.\d+/g, 'IP').replace(/"duration_ms":\d+/g, '"duration_ms":0') : p)) }));
}
const settle = () => new Promise((r) => setTimeout(r, 30));     // the audit insert is fire-and-forget

const STAFF = { sub: 6, username: 'IT', user_type: 1, user_auth: 'authorized', aud: 'staff', roles: ['su', 'it'] };
const staffToken = (on, extra = {}) => jwt.sign(tokenTenant.stamp({ ...STAFF, ...extra }, TENANTS[on]), SECRET, { expiresIn: 600 });
const contactToken = (on) => jwt.sign(tokenTenant.stamp({ sub: 77, aud: 'contact', ver: 3 }, TENANTS[on]), SECRET, { expiresIn: 600 });
const badSig = (payload) => jwt.sign(payload, 'not-the-secret', { expiresIn: 600 });

// ─────────────────────────────────────────────────────────────────────────
describe('the mints stamp the request\'s tenant, and every token expires', () => {
  describe.each(['a', 'b'])('on tenant %s', (on) => {
    const id = TENANTS[on].id;

    test('POST /login — 24 h', async () => {
      const r = await send(on, 'POST', '/login', { body: { username: 'IT', password: PASSWORD } });
      expect(r.status).toBe(200);
      const p = jwt.verify(r.json.token, SECRET);
      expect(p.tn).toBe(id);
      expect(p).toMatchObject({ sub: 6, username: 'IT', aud: 'staff', roles: ['su', 'it'] });
      // which password it was checked against: users.password_version, from the SAME statement as the hash (P1a-4c)
      expect(p.pwv).toBe(5);
      expect(dbs[on].calls.filter((c) => /FROM users u .* WHERE u\.username = \?/.test(c.sql)).map((c) => c.sql)).toEqual(['SELECT u.user, u.username, u.user_type, u.user_auth, u.roles, u.password_version, s.password_hash FROM users u LEFT JOIN user_secrets s ON s.user = u.user AND (u.user_type <> 2) WHERE u.username = ?']);
      expect(Number.isInteger(p.exp)).toBe(true);
      expect(p.exp - p.iat).toBe(24 * 3600);
      // and it opens this tenant, not the other
      expect((await send(on, 'GET', '/site/jwtOrApiKey', { token: r.json.token })).status).toBe(200);
      expect((await send(OTHER[on], 'GET', '/site/jwtOrApiKey', { token: r.json.token })).status).toBe(401);
    });

    test('View-as start (30 min) and mode switch (the SAME expiry, never a later one)', async () => {
      const start = await send(on, 'POST', '/api/impersonation/users/9/start', { token: staffToken(on) });
      expect(start.status).toBe(200);
      const p = jwt.verify(start.json.token, SECRET);
      expect(p.tn).toBe(id);
      expect(p).toMatchObject({ sub: 9, view_as: true, view_as_mode: 'readonly', act: { sub: '6', username: 'IT' } });
      expect(Number.isInteger(p.exp)).toBe(true);
      expect(p.exp - p.iat).toBe(30 * 60);

      const mode = await send(on, 'POST', '/api/impersonation/mode', { token: start.json.token, body: { mode: 'readonly' } });
      expect(mode.status).toBe(200);
      const q = jwt.verify(mode.json.token, SECRET);
      expect(q.tn).toBe(id);
      expect(q.exp).toBe(p.exp);
      expect(q).toMatchObject({ sub: 9, view_as: true, view_as_mode: 'readonly' });

      // a View-as session of one tenant cannot switch mode on the other
      const cross = await send(OTHER[on], 'POST', '/api/impersonation/mode', { token: start.json.token, body: { mode: 'readonly' } });
      expect(cross.status).toBe(401);
      expect(cross.json.token).toBeUndefined();
    });

    test.each([[true, 90 * 86400], [false, 12 * 3600]])('portal verify-pin, trust_device %s — %i s', async (trust, life) => {
      const r = await send(on, 'POST', '/api/portal/verify-pin', { body: { identifier: '2485550100', pin: PIN, trust_device: trust } });
      expect(r.status).toBe(200);
      const p = jwt.verify(r.json.token, SECRET);
      expect(Object.keys(p).sort()).toEqual(['aud', 'exp', 'iat', 'sub', 'tn', 'ver']);
      expect(p.tn).toBe(id);
      expect(p.exp - p.iat).toBe(life);
      expect((await send(on, 'GET', '/site/requireAuth-contact', { token: r.json.token })).status).toBe(200);
      expect((await send(OTHER[on], 'GET', '/site/requireAuth-contact', { token: r.json.token })).status).toBe(401);
    });

    test('POST /admin/elevate — 15 min', async () => {
      const r = await send(on, 'POST', '/admin/elevate', { token: staffToken(on), body: { password: PASSWORD } });
      expect(r.status).toBe(200);
      const p = jwt.verify(r.json.token, SECRET);
      expect(p).toMatchObject({ sub: '6', aud: 'su-elev', tn: id });
      expect(p.pwv).toBe(5);   // the version read with the hash it was checked against (P1a-4c)
      expect(p.exp - p.iat).toBe(15 * 60);
      expect((await send(on, 'GET', '/site/elevation', { token: staffToken(on), elevation: r.json.token })).status).toBe(200);
    });
  });

  describe('a request with NO tenant mints nothing', () => {
    test('POST /login → the route\'s 500, no token', async () => {
      const r = await send('none', 'POST', '/login', { body: { username: 'IT', password: PASSWORD } });
      expect({ status: r.status, json: r.json }).toEqual({ status: 500, json: { error: 'Login failed' } });
    });

    test('a tenant that is present but not a registry tenant → the same', async () => {
      const r = await send('plain-object', 'POST', '/login', { body: { username: 'IT', password: PASSWORD } });
      expect({ status: r.status, json: r.json }).toEqual({ status: 500, json: { error: 'Login failed' } });
    });

    test('POST /admin/elevate → 500, no token, and NO "elevated" audit row for an elevation nobody got', async () => {
      // the caller is authenticated on tenant a; the tenant is lost between the gate and the handler
      const lose = await send('a', 'POST', '/admin/elevate', { token: staffToken('a'), body: { password: PASSWORD }, headers: { 'x-test-lose-tenant': '1' } });
      await settle();
      expect({ status: lose.status, json: lose.json }).toEqual({ status: 500, json: { error: 'Internal error' } });
      expect(dbs.a.calls.filter((c) => /INSERT INTO admin_audit_log/.test(c.sql) && c.params.includes('elevated'))).toEqual([]);
      // control: with its tenant the same request writes that row
      const ok = await send('a', 'POST', '/admin/elevate', { token: staffToken('a'), body: { password: PASSWORD } });
      await settle();
      expect(ok.status).toBe(200);
      expect(dbs.a.calls.filter((c) => /INSERT INTO admin_audit_log/.test(c.sql) && c.params.includes('elevated'))).toHaveLength(1);
    });

    test('portal verify-pin → its one failure answer, and no PIN row was read', async () => {
      const r = await send('none', 'POST', '/api/portal/verify-pin', { body: { identifier: '2485550100', pin: PIN } });
      expect(r.status).toBe(401);
      expect(r.json.token).toBeUndefined();
      expect(dbs.none.calls.filter((c) => /portal_login_pins/.test(c.sql))).toEqual([]);
    });

    test('the functions themselves throw a TypeError', async () => {
      expect(() => su.mintElevationToken(6)).toThrow(TypeError);
      expect(() => su.mintElevationToken(6, { id: 1 })).toThrow(TypeError);
      expect(() => tickets.sign({ path: '/a' })).toThrow(TypeError);
      expect(() => booking._test.signTs(Date.now())).toThrow(TypeError);
      await expect(portalAuth.verifyPin(dbs.none, { identifier: '2485550100', pin: PIN })).rejects.toThrow(TypeError);
      await expect(portalAuth.verifyPin(dbs.none, { identifier: '2485550100', pin: PIN, tenant: { id: 1 } })).rejects.toThrow(TypeError);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('the verify sites: another tenant\'s token is answered exactly as a bad signature', () => {
  const SITES = [
    ['jwtOrApiKey', '/site/jwtOrApiKey', staffToken, STAFF, { error: 'Invalid token or API key' }],
    ['requireAuth staff', '/site/requireAuth-staff', staffToken, STAFF, { error: 'Invalid token or API key' }],
    ['requireAuth contact', '/site/requireAuth-contact', contactToken, { sub: 77, aud: 'contact', ver: 3 }, { error: 'Unauthorized' }],
  ];

  describe.each(SITES)('%s', (_name, pathname, mint, claims, body) => {
    test.each(['a', 'b'])('a token of tenant %s: accepted there, refused on the other — byte for byte the bad-signature answer', async (on) => {
      const other = OTHER[on];
      const good = await send(on, 'GET', pathname, { token: mint(on) });
      expect(good.status).toBe(200);
      expect(logged()).toEqual([]);

      for (const d of Object.values(dbs)) d.calls.length = 0;
      const forged = await send(other, 'GET', pathname, { token: badSig(tokenTenant.stamp(claims, TENANTS[other])) });
      await settle();
      const forgedAudit = auditRows(other);
      expect(forged.status).toBe(401);
      expect(forged.json).toEqual(body);

      for (const d of Object.values(dbs)) d.calls.length = 0;
      errors.mockClear();
      const crossed = await send(other, 'GET', pathname, { token: mint(on) });
      await settle();
      expect(answer(crossed)).toEqual(answer(forged));
      expect(auditRows(other)).toEqual(forgedAudit);
      expect(auditRows(on)).toEqual([]);                        // nothing is written to the token's own tenant
      expect(logged()).toEqual([`[auth] token of tenant ${TENANTS[on].id} on tenant ${TENANTS[other].id}`]);
      expect(logged().join('')).not.toContain(mint(on).split('.')[2]);
    });

    test('a token with NO claim: accepted on the implicit tenant, refused on the second like a bad signature', async () => {
      const claimless = jwt.sign(claims, SECRET, { expiresIn: 600 });
      expect((await send('a', 'GET', pathname, { token: claimless })).status).toBe(200);
      expect(logged()).toEqual([]);
      const forged = await send('b', 'GET', pathname, { token: badSig(claims) });
      const refused = await send('b', 'GET', pathname, { token: claimless });
      expect(answer(refused)).toEqual(answer(forged));
      expect(logged()).toEqual(['[auth] token of tenant none on tenant 2']);
    });

    test.each([['the string "1"', '1'], ['null', null], ['0', 0], ['an object', { id: 1 }]])(
      'a claim that is %s is refused on the implicit tenant too', async (_n, v) => {
        const token = jwt.sign({ ...claims, tn: v }, SECRET, { expiresIn: 600 });
        const forged = await send('a', 'GET', pathname, { token: badSig(claims) });
        expect(answer(await send('a', 'GET', pathname, { token }))).toEqual(answer(forged));
      });

    test('a request with no tenant, or one that is not a registry tenant: the bad-signature answer, and the route is named', async () => {
      const forged = await send('none', 'GET', pathname, { token: badSig(claims) });
      for (const on of ['none', 'plain-object']) {
        errors.mockClear();
        const r = await send(on, 'GET', pathname, { token: mint('a') });
        expect({ ...answer(r), on }).toEqual({ ...answer(forged), on });
        expect(logged()).toEqual([`[auth] no registry tenant at a token check (GET ${pathname}) — refused`]);
      }
    });
  });

  test('the staff audit row of a refusal: invalid_token, on the REQUEST\'s tenant, without the token', async () => {
    const token = staffToken('a');
    await send('b', 'GET', '/site/jwtOrApiKey', { token });
    await settle();
    const rows = auditRows('b');
    expect(rows).toHaveLength(1);
    expect(rows[0].sql).toMatch(/^INSERT INTO jwt_api_audit_log/);
    expect(rows[0].params.slice(-3)).toEqual(['none', null, 'invalid_token']);
    expect(JSON.stringify(rows[0].params)).not.toContain(token);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('elevation', () => {
  const REFUSED = { error: 'Elevation required — confirm your password to use superuser tools.', code: 'elevation_required' };

  test.each(['a', 'b'])('an elevation of tenant %s: accepted there, refused on the other exactly as a bad one', async (on) => {
    const other = OTHER[on];
    const elevation = su.mintElevationToken(6, TENANTS[on]);
    expect((await send(on, 'GET', '/site/elevation', { token: staffToken(on), elevation })).status).toBe(200);

    for (const d of Object.values(dbs)) d.calls.length = 0;
    const forged = await send(other, 'GET', '/site/elevation', { token: staffToken(other), elevation: badSig({ sub: '6', aud: 'su-elev', tn: TENANTS[other].id }) });
    await settle();
    const forgedAudit = auditRows(other);
    expect({ status: forged.status, json: forged.json }).toEqual({ status: 401, json: REFUSED });

    for (const d of Object.values(dbs)) d.calls.length = 0;
    errors.mockClear();
    const crossed = await send(other, 'GET', '/site/elevation', { token: staffToken(other), elevation });
    await settle();
    expect(answer(crossed)).toEqual(answer(forged));
    expect(auditRows(other)).toEqual(forgedAudit);
    expect(forgedAudit.some((r) => r.params.includes('rejected_no_elevation'))).toBe(true);
    expect(logged()).toEqual([`[auth] token of tenant ${TENANTS[on].id} on tenant ${TENANTS[other].id}`]);
  });

  // The three routers that read the elevation header themselves (an SU acting through the
  // bypass needs step-up on a write). Past the gate each answers something else — never 401.
  describe.each([
    ['routes/api.mail.js — POST /api/mail/send', 'POST', '/api/mail/send', { mailbox_id: 1 }],
    ['routes/api.mail.js — POST /api/mail/send/schedule', 'POST', '/api/mail/send/schedule', { mailbox_id: 1 }],
    ['routes/api.mailboxes.js — PATCH /api/mailboxes/1', 'PATCH', '/api/mailboxes/1', { display_name: 'x' }],
    ['routes/api.phoneComms.js — POST /api/phone-lines/1/grants', 'POST', '/api/phone-lines/1/grants', { user: 9 }],
  ])('%s', (_n, method, pathname, body) => {
    test.each(['a', 'b'])('an elevation of tenant %s passes the gate there and is "elevation required" on the other', async (on) => {
      const other = OTHER[on];
      const own = await send(on, method, pathname, { token: staffToken(on), elevation: su.mintElevationToken(6, TENANTS[on]), body });
      expect(own.status).not.toBe(401);
      expect(own.json && own.json.code).not.toBe('elevation_required');
      const none = await send(other, method, pathname, { token: staffToken(other), body });
      expect({ status: none.status, code: none.json.code }).toEqual({ status: 401, code: 'elevation_required' });
      const crossed = await send(other, method, pathname, { token: staffToken(other), elevation: su.mintElevationToken(6, TENANTS[on]), body });
      expect(answer(crossed)).toEqual(answer(none));
    });
  });

  test('verifyElevationToken: the tenant decides; no tenant is false, never a blind true', () => {
    const a = su.mintElevationToken(6, A);
    const b = su.mintElevationToken(6, B);
    expect([su.verifyElevationToken(a, 6, A), su.verifyElevationToken(b, 6, B)]).toEqual([true, true]);
    expect([su.verifyElevationToken(a, 6, B), su.verifyElevationToken(b, 6, A)]).toEqual([false, false]);
    expect(su.verifyElevationToken(a, 7, A)).toBe(false);                       // still exactly this user
    for (const t of [undefined, null, 1, { id: 1 }, {}]) expect(su.verifyElevationToken(a, 6, t)).toBe(false);
    // a pre-T6 elevation token: the implicit tenant only
    const claimless = jwt.sign({ sub: '6', aud: 'su-elev' }, SECRET, { expiresIn: 60 });
    expect([su.verifyElevationToken(claimless, 6, A), su.verifyElevationToken(claimless, 6, B)]).toEqual([true, false]);
    // the audience rule is untouched: a staff token is not an elevation
    expect(su.verifyElevationToken(staffToken('a'), 6, A)).toBe(false);
  });

  test('Casey\'s two readers take the tenant from the ctx: whoami and the turn\'s context block', async () => {
    const whoami = require('../services/casey/tools/whoami');
    const loop = require('../services/casey/loop');
    const auth = { type: 'jwt', userId: 6, username: 'IT', roles: ['su'] };
    for (const [mintOn, ctxTenant, want] of [[A, A, true], [B, B, true], [A, B, false], [B, A, false], [A, undefined, false]]) {
      const headers = { 'x-su-elevation': su.mintElevationToken(6, mintOn) };
      const out = await whoami.run({ auth, headers, tenant: ctxTenant, db: dbs.none, via: 'casey' }, {});
      expect(out.elevated).toBe(want);
      // the block names the firm's zone (firmTz(): the ambient tenant's) — a turn always runs inside its request's tenant
      const cb = tenant.run(ctxTenant || A, () => loop.contextBlock({ auth, headers, tenant: ctxTenant, now: new Date('2026-12-20T15:00:00Z'), context: null }));
      expect(cb.meta.elevated).toBe(want);
      expect(cb.text).toContain(`elevation live: ${want ? 'yes' : 'no'}`);
    }
  });

  test('the ctx builders carry the request\'s tenant', () => {
    const tools = require('../services/casey/tools');
    const req = { db: dbs.a, auth: {}, app: {}, headers: {}, ip: '10.0.0.1', tenant: B };
    expect(tools.ctxFromRequest(req, 'casey').tenant).toBe(B);
    expect(tools.ctxFromRequest({ ...req, tenant: undefined }, 'casey').tenant).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('the upload ticket MAC covers the tenant', () => {
  const b64u = (buf) => Buffer.from(buf).toString('base64url');
  /** A ticket of the pre-T6 shape: the MAC over the bare payload. */
  const oldTicket = (payload, ttlMs = 60000) => {
    const p = b64u(JSON.stringify({ ...payload, exp: Date.now() + ttlMs }));
    return `${p}.${b64u(crypto.createHmac('sha256', SECRET).update(p, 'utf8').digest())}`;
  };
  const refusal = (fn) => { try { fn(); return 'accepted'; } catch (e) { return { status: e.status, message: e.message }; } };
  const INVALID = { status: 400, message: 'the upload ticket is invalid or has expired — start the upload again' };

  test('a ticket of one tenant verifies there and is a bad signature on the other, both ways', () => {
    const a = tickets.sign({ path: '/a/b.pdf' }, undefined, A);
    const b = tickets.sign({ path: '/a/b.pdf' }, undefined, B);
    expect(a.split('.')[1]).not.toBe(b.split('.')[1]);
    expect(tickets.verify(a, A).path).toBe('/a/b.pdf');
    expect(tickets.verify(b, B).path).toBe('/a/b.pdf');
    const forged = refusal(() => tickets.verify(`${a.split('.')[0]}.${'x'.repeat(43)}`, B));
    expect(forged).toEqual(INVALID);
    expect(refusal(() => tickets.verify(a, B))).toEqual(forged);
    expect(refusal(() => tickets.verify(b, A))).toEqual(forged);
  });

  test('no tenant, or not a registry tenant: the same 400', () => {
    const a = tickets.sign({ path: '/a/b.pdf' }, undefined, A);
    for (const t of [undefined, null, 1, { id: 1 }]) expect(refusal(() => tickets.verify(a, t))).toEqual(INVALID);
  });

  test('the pre-T6 shape: accepted on the implicit tenant only, and only until its own exp', () => {
    expect(tickets.verify(oldTicket({ path: '/old.pdf' }), A).path).toBe('/old.pdf');
    expect(refusal(() => tickets.verify(oldTicket({ path: '/old.pdf' }), B))).toEqual(INVALID);
    expect(refusal(() => tickets.verify(oldTicket({ path: '/old.pdf' }, -1000), A))).toEqual(INVALID);
    // and a framed ticket's own window still applies
    expect(refusal(() => tickets.verify(tickets.sign({ path: '/a' }, -1000, A), A))).toEqual(INVALID);
  });

  test('another tenant\'s FRAMED input presented as the payload is refused at the shape check, before any MAC', () => {
    // tenant 2's ticket P.MAC2, presented on the implicit tenant as "tn=2;P.MAC2": the pre-T6 branch
    // computes the MAC of the bare payload "tn=2;P" — which IS MAC2. The payload's alphabet stops it first.
    const b = tickets.sign({ path: '/a/b.pdf' }, undefined, B);
    const why = (fn) => { try { fn(); return 'accepted'; } catch (e) { return e.detail; } };
    expect(why(() => tickets.verify(`tn=2;${b}`, A))).toBe('malformed');
    expect(refusal(() => tickets.verify(`tn=2;${b}`, A))).toEqual(INVALID);
    // the attack is real without the shape check: that MAC does match the bare payload
    const [p, mac] = `tn=2;${b}`.split('.');
    expect(b64u(crypto.createHmac('sha256', SECRET).update(p, 'utf8').digest())).toBe(mac);
    // and every other character outside base64url is refused the same way
    for (const bad of ['a=b.c', 'a;b.c', 'a b.c', 'a+b.c', 'a/b.c', 'a%3Bb.c']) expect([bad, why(() => tickets.verify(bad, A))]).toEqual([bad, 'malformed']);
    // an honest ticket still reaches the MAC
    expect(why(() => tickets.verify(`${b.split('.')[0]}.${'x'.repeat(43)}`, A))).toBe('bad signature');
  });

  test('POST /api/documents/upload-link issues the ticket for the tenant of the request', async () => {
    for (const on of ['a', 'b']) {
      const r = await send(on, 'POST', '/api/documents/upload-link', { token: staffToken(on), body: { filename: 'x.pdf' } });
      expect(r.status).toBe(200);
      expect(tickets.verify(r.json.ticket, TENANTS[on]).path).toBe('/Unsorted/x.pdf');
      expect(refusal(() => tickets.verify(r.json.ticket, TENANTS[OTHER[on]]))).toEqual(INVALID);
    }
    expect(mockDirectUpload).toHaveBeenCalledTimes(2);
  });

  test('upload-link with no tenant: a 500 and NOTHING was asked of the storage provider', async () => {
    const r = await send('a', 'POST', '/api/documents/upload-link', { token: staffToken('a'), body: { filename: 'x.pdf' }, headers: { 'x-test-lose-tenant': '1' } });
    expect(r.status).toBe(500);
    expect(r.json.ticket).toBeUndefined();
    expect(mockDirectUpload).not.toHaveBeenCalled();
    expect(require('../services/uploadTargetService').unsortedBasePath).not.toHaveBeenCalled();
  });

  test('POST /api/documents/upload-commit hands the route\'s tenant to the check', async () => {
    const ticket = tickets.sign({ path: '/Cases/C1/x.pdf', link_type: 'case', link_id: 'C1' }, undefined, A);
    const forged = await send('b', 'POST', '/api/documents/upload-commit', { token: staffToken('b'), body: { ticket: `${ticket.split('.')[0]}.${'x'.repeat(43)}` } });
    expect(forged.status).toBe(400);
    expect(forged.text).toContain('invalid or has expired');
    const crossed = await send('b', 'POST', '/api/documents/upload-commit', { token: staffToken('b'), body: { ticket } });
    expect(answer(crossed)).toEqual(answer(forged));
    // on its own tenant the ticket is past the check: whatever answers next, it is not the ticket's 400
    const own = await send('a', 'POST', '/api/documents/upload-commit', { token: staffToken('a'), body: { ticket } });
    expect(own.text).not.toContain('invalid or has expired');
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('the booking form signature covers the tenant', () => {
  const { signTs } = booking._test;
  const oldSig = (ts) => crypto.createHmac('sha256', SECRET).update(String(ts)).digest('hex');
  const INVALID = { status: 400, json: { status: 'error', code: 'invalid_request' } };
  const PAST_THE_SIGNATURE = { status: 400, json: { status: 'error', code: 'invalid_start' } };   // no `start` was sent
  const post = async (on, ts, sig) => {
    const r = await send(on, 'POST', '/api/book/consult', { body: { website: '', ts, sig } });
    return { status: r.status, json: r.json };
  };
  const fresh = () => Date.now() - 5000;

  test('one timestamp, two tenants, two signatures', () => {
    const ts = fresh();
    expect(signTs(ts, A)).toMatch(/^[a-f0-9]{64}$/);
    expect(signTs(ts, A)).not.toBe(signTs(ts, B));
    expect(signTs(ts, A)).not.toBe(oldSig(ts));
  });

  test.each(['a', 'b'])('a form signed on tenant %s: accepted there, refused on the other exactly as a forged one', async (on) => {
    const ts = fresh();
    const sig = signTs(ts, TENANTS[on]);
    expect(await post(on, ts, sig)).toEqual(PAST_THE_SIGNATURE);
    const forged = await send(OTHER[on], 'POST', '/api/book/consult', { body: { website: '', ts, sig: 'ab'.repeat(32) } });
    const crossed = await send(OTHER[on], 'POST', '/api/book/consult', { body: { website: '', ts, sig } });
    expect({ status: forged.status, json: forged.json }).toEqual(INVALID);
    expect(answer(crossed)).toEqual(answer(forged));
  });

  test('GET config signs for the request\'s tenant', async () => {
    for (const on of ['a', 'b']) {
      const cfg = await send(on, 'GET', '/api/book/consult/config');
      expect(cfg.status).toBe(200);
      expect(cfg.json.sig).toBe(signTs(cfg.json.ts, TENANTS[on]));
      expect(await post(OTHER[on], cfg.json.ts - 5000, cfg.json.sig)).toEqual(INVALID);
    }
  });

  test('a framed input cannot be presented as the timestamp: the old-shape input is String(Number(ts))', async () => {
    const ts = fresh();
    const sigB = signTs(ts, B);
    // HMAC("tn=2;<ts>") is tenant 2's signature; as a `ts` it is not a number, so it is refused before any MAC
    expect(crypto.createHmac('sha256', SECRET).update(`tn=2;${ts}`).digest('hex')).toBe(sigB);
    for (const framed of [`tn=2;${ts}`, `2;${ts}`, ` tn=2;${ts}`]) expect(await post('a', framed, sigB)).toEqual(INVALID);
    expect(await post('a', ts, sigB)).toEqual(INVALID);
    expect(await post('a', String(ts), signTs(ts, A))).toEqual(PAST_THE_SIGNATURE);          // a numeric string is the number
  });

  test('no tenant on the request: refused as a forged signature', async () => {
    const ts = fresh();
    expect(await post('none', ts, signTs(ts, A))).toEqual(INVALID);
    expect(await post('plain-object', ts, signTs(ts, A))).toEqual(INVALID);
  });

  test('the pre-T6 shape: accepted on the implicit tenant only, and only inside the form\'s two hours', async () => {
    const ts = fresh();
    expect(await post('a', ts, oldSig(ts))).toEqual(PAST_THE_SIGNATURE);
    expect(await post('b', ts, oldSig(ts))).toEqual(INVALID);
    const old = Date.now() - (2 * 3600 * 1000 + 60000);
    const stale = await post('a', old, oldSig(old));
    expect({ status: stale.status, code: stale.json.code }).toEqual({ status: 400, code: 'stale_form' });
    const staleNew = await post('a', old, signTs(old, A));
    expect({ status: staleNew.status, code: staleNew.json.code }).toEqual({ status: 400, code: 'stale_form' });
  });
});
