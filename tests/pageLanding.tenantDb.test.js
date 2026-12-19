// tests/pageLanding.tenantDb.test.js
//
/**
 * Tenancy P0, slice T2 — routes/pageLanding.js's host middleware holds no
 * pool. It runs before server.js attaches req.db, so it asks lib/tenantDb for
 * the request's tenant's pool itself, per request.
 *
 * Unlike the other pageLanding suites (which inject the lookup), this one
 * mounts pageHostMiddleware() with NO arguments — the production call — and
 * feeds it the way production does: startup/db is mocked, and a middleware
 * ahead of it sets req.tenant as server.js does. hookService and the task
 * queue are mocked; nothing here can reach a database.
 *
 *   - a landing-host submission (root slug, and a host_routes address) reads
 *     its page and records its hook row on the very object startup/db
 *     exports, known to tenantDb as the request's tenant's;
 *   - a request whose tenant has no database, or that has no tenant at all,
 *     is answered by the landing dead page and records nothing — it is never
 *     given another tenant's pool;
 *   - a pool passed the old way is refused at mount.
 *
 * Every fetch carries an AbortSignal timeout.
 * Mutation-checked by jest exit code (T2 report).
 *
 * Run: npx jest tests/pageLanding.tenantDb.test.js
 */
'use strict';

const PAGES = {
  ch7: { id: 1, slug: 'ch7', host: null, path: null, status: 'live', hook_slug: 'lp-ch7', thankyou_url: 'thanks', html: '<h1>CH7</h1>' },
  'pin-ch7': { id: 20, slug: 'pin-ch7', host: null, path: null, status: 'live', hook_slug: 'lp-ch7', thankyou_url: null, html: '<h1>PIN</h1>' },
};
const ROUTES = [
  { id: 1, host: '4lsg.com', path: '/offer', kind: 'page', target: 'pin-ch7', mode: 'serve', src_tag: null, is_site: 0, active: 1 },
];
const mockMain = {
  __pool: 'main',
  query: jest.fn(async (sql, params) => {
    if (/FROM host_routes WHERE active = 1/i.test(sql)) return [ROUTES];
    if (/FROM pages WHERE slug = \?/i.test(sql)) {
      const row = PAGES[String(params[0])];
      return [row ? [row] : []];
    }
    return [[]];
  }),
};
jest.mock('../startup/db', () => mockMain);
jest.mock('../services/hookService', () => ({
  getHookBySlug: jest.fn(),
  executeHook: jest.fn(),
  recordExecution: jest.fn(),
}));
jest.mock('../lib/taskQueue', () => ({
  enqueueHookExecutionDispatch: jest.fn(async () => true),
}));

const express = require('express');
const tenant = require('../lib/tenant');
const tenantDb = require('../lib/tenantDb');
const hookService = require('../services/hookService');
const firmConfig = require('../lib/firmConfig');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
const publicHosts = require('../lib/publicHosts');

const A = tenant.implicit();
const B = tenant._test({ add: { id: 2, slug: 'second' } });
const HOOK = { id: 31, slug: 'lp-ch7', auth_type: 'none', capture_mode: 'off', targets: [] };

let server, base, pageLanding, errSpy, ipSeq = 0;
let tenantFor = () => A;                        // what "server.js" resolves for the next request
const reqDbSeen = [];

beforeAll((done) => {
  seedPublicHosts('4lsg.com');
  // Tenancy T3: the host list is a tenant's. Tenant 2 holds the same host here
  // (only a test can make that so), so a request resolved to it is a landing
  // request for it too.
  publicHosts._test({ tenant: B, rows: [{ id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0 }] });
  firmConfig._test({ resetCache: true });
  require('../services/hostRouteService')._reset();
  pageLanding = require('../routes/pageLanding');
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  // as server.js does: req.tenant, and the ambient entered from it
  app.use((req, _res, next) => { const t = tenantFor(); if (!t) return next(); req.tenant = t; tenant.run(t, next); });
  app.use(pageLanding.pageHostMiddleware());   // the production call: no arguments
  app.use((req, res) => { reqDbSeen.push(req.db); res.status(299).send('fell through to the app'); });
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => {
  resetPublicHosts();
  firmConfig._test({ resetCache: true });
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(done);
});
beforeEach(() => {
  tenantFor = () => A;
  reqDbSeen.length = 0;
  mockMain.query.mockClear();
  hookService.getHookBySlug.mockReset().mockResolvedValue(HOOK);
  hookService.executeHook.mockReset().mockResolvedValue({ status: 'completed' });
  hookService.recordExecution.mockReset().mockResolvedValue({ executionId: 777, truncated: false, duplicate: false, dedupKey: null });
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errSpy.mockRestore());

const post = (p, body = 'name=Ann') => fetch(base + p, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-original-host': '4lsg.com', 'x-forwarded-for': `10.9.0.${++ipSeq % 250}` },
  body,
  redirect: 'manual',
  signal: AbortSignal.timeout(8000),
});

describe('the implicit tenant: the handle is the object startup/db exports', () => {
  test('a root-slug submission (4lsg.com/ch7) reads its page and records its hook row on it', async () => {
    const res = await post('/ch7');
    expect(res.status).toBe(303);
    expect(mockMain.query.mock.calls.some(([sql]) => /FROM pages WHERE slug = \?/i.test(sql))).toBe(true);
    expect(hookService.recordExecution).toHaveBeenCalledTimes(1);
    const usedDb = hookService.recordExecution.mock.calls[0][0];
    expect(usedDb).toBe(mockMain);
    expect(usedDb).toBe(require('../startup/db'));
    expect(tenantDb.tenantOf(usedDb)).toBe(A);
    expect(hookService.getHookBySlug.mock.calls[0][0]).toBe(mockMain);
  });

  test('an address (host_routes page row at 4lsg.com/offer): the pin lookup and the submission use it too', async () => {
    const res = await post('/offer');
    expect(res.status).toBe(303);
    expect(hookService.recordExecution).toHaveBeenCalledTimes(1);
    expect(hookService.recordExecution.mock.calls[0][0]).toBe(mockMain);
    expect(hookService.recordExecution.mock.calls[0][3]).toMatchObject({ name: 'Ann', _page: 'pin-ch7' });
  });
});

describe('fails closed: never another tenant\'s pool', () => {
  test('a tenant with no database: the landing dead page, nothing read, nothing recorded', async () => {
    tenantFor = () => B;
    const res = await post('/ch7');
    expect(res.status).not.toBe(303);
    expect(res.status).not.toBe(299);            // a landing request never falls through to the app
    expect(hookService.recordExecution).not.toHaveBeenCalled();
    expect(hookService.getHookBySlug).not.toHaveBeenCalled();
    expect(mockMain.query).not.toHaveBeenCalled();
    expect(errSpy.mock.calls.map((c) => String(c[1] && c[1].message)).join('\n')).toMatch(/no database for tenant 2/);
  });

  test('no req.tenant and no ambient (the middleware mounted without server.js\'s resolve), two tenants registered: a 500 — no host list is guessed, no pool, never the app', async () => {
    // T3: the host list is a tenant's, and with two tenants there is none to
    // read it for (NO_TENANT). Whether this is a landing request cannot be
    // known, so the middleware hands the error on instead of failing open.
    tenantFor = () => null;
    const res = await post('/ch7');
    expect(res.status).toBe(500);
    expect(hookService.recordExecution).not.toHaveBeenCalled();
    expect(mockMain.query).not.toHaveBeenCalled();
    expect(reqDbSeen).toEqual([]);                // the app below was never reached
    expect(errSpy.mock.calls.map((c) => String(c[1] && c[1].code)).join(' ')).toMatch(/NO_TENANT/);
  });
});

describe('the factory', () => {
  test('a pool passed the old way is refused at mount, not silently ignored', () => {
    expect(() => pageLanding.pageHostMiddleware(mockMain)).toThrow(/no longer takes a pool/);
    expect(() => pageLanding.pageHostMiddleware({ query: async () => [[]] })).toThrow(TypeError);
    expect(typeof pageLanding.pageHostMiddleware()).toBe('function');
    expect(typeof pageLanding.pageHostMiddleware({ readyWaitMs: 10 })).toBe('function');
  });

  test('the lookup is per request: an injected getDb is asked with the request, once, only when a pool is needed', async () => {
    const getDb = jest.fn(() => mockMain);
    const app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use((req, _res, next) => { req.tenant = A; tenant.run(A, next); });   // the host list is read for the ambient tenant (T3)
    app.use(pageLanding.pageHostMiddleware({ getDb }));
    app.use((_req, res) => res.status(299).send('app'));
    const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    try {
      const at = `http://127.0.0.1:${srv.address().port}`;
      // an app-host request needs no pool here
      const plain = await fetch(at + '/api/anything', { signal: AbortSignal.timeout(8000) });
      expect(plain.status).toBe(299);
      expect(getDb).not.toHaveBeenCalled();
      const res = await fetch(at + '/ch7', {
        method: 'POST', body: 'name=Z', redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-original-host': '4lsg.com', 'x-forwarded-for': '10.8.0.1' },
      });
      expect(res.status).toBe(303);
      expect(getDb).toHaveBeenCalledTimes(1);
      expect(getDb.mock.calls[0][0].method).toBe('POST');
    } finally {
      if (srv.closeAllConnections) srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
    }
  });
});
