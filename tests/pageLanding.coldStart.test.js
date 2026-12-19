// tests/pageLanding.coldStart.test.js
//
/**
 * Hosts-routes S3a — the cold start of the public-host gate.
 *
 * A fresh instance has no host list until the first read of `hosts` returns.
 * With no list a request on 4lsg.com is not recognised as a public-host
 * request, so /login would be SERVED there — on the origin authored page
 * script runs on. routes/pageLanding.js therefore holds a request until the
 * first load has finished (lib/publicHosts ready()), for a bounded time.
 *
 * Here: the real middleware and the real lib/publicHosts over a db whose
 * `hosts` query the test settles by hand. Requests go to a live express app;
 * hosts are named by x-original-host (as tests/pageLanding.originsep.test.js).
 *
 *   · a request that arrives BEFORE the load is gated once the load lands;
 *   · a failed first load, and one that never answers, let the request go on
 *     as before the slice (no list → not gated) — the first at once, the
 *     second after the bound, never hanging;
 *   · once loaded, nothing waits and nothing is re-read per request;
 *   · server.js starts the load at boot, after the mount, without awaiting.
 *
 * Every wait is bounded: each fetch carries an AbortSignal timeout.
 * Mutation-checked (S3a report).
 */
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');

const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');
const hostRouteService = require('../services/hostRouteService');
const pageLanding = require('../routes/pageLanding');

const FIRM = 'https://firm-site.example';
const WAIT_MS = 400;                       // the middleware's bound in this suite
const ROWS = [
  { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: 'www.4lsg.com', is_primary: 0, redirect_to_primary: 1 },
];

let hostsQueries;        // every `hosts` read: { resolve, reject }
const db = {
  query: (sql) => {
    if (/FROM hosts /.test(sql)) return new Promise((resolve, reject) => { hostsQueries.push({ resolve, reject }); });
    return Promise.resolve([[]]);
  },
};

let server, base, errSpy;
const saved = {};
beforeAll((done) => {
  for (const k of ['FIRM_URL', 'LANDING_REDIRECT']) saved[k] = process.env[k];
  process.env.FIRM_URL = FIRM;
  process.env.LANDING_REDIRECT = '1';
  firmConfig._test({ db: null, resetCache: true });
  const app = express();
  app.use(pageLanding.pageHostMiddleware({ getDb: () => db, readyWaitMs: WAIT_MS }));
  app.get('/login', (_req, res) => res.send('LOGIN'));
  app.get('/p/:slug', (_req, res) => res.send('PAGE'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  firmConfig._test({ db: null, resetCache: true });
  publicHosts._test({ db: null, resetCache: true, loadTimeoutMs: null });
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(done);
});
beforeEach(() => {
  hostsQueries = [];
  publicHosts._test({ db, resetCache: true, loadTimeoutMs: null });      // a cold instance
  hostRouteService._reset();
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errSpy.mockRestore());

const onHost = (host, p) => fetch(base + p, { redirect: 'manual', headers: { 'x-original-host': host }, signal: AbortSignal.timeout(5000) });
/** Wait (bounded) until the middleware has asked for the host list `n` times. */
async function untilAsked(n = 1) {
  const until = Date.now() + 3000;
  while (hostsQueries.length < n) {
    if (Date.now() > until) throw new Error(`the host list was asked for ${hostsQueries.length} time(s), expected ${n}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const outcome = async (res) => [res.status, res.headers.get('location'), res.status === 200 ? await res.text() : null];

test('a request on a public host that arrives BEFORE the first load is gated once the load lands', async () => {
  const pending = onHost('4lsg.com', '/login');
  await untilAsked(1);
  hostsQueries[0].resolve([ROWS]);
  // gated: the firm-site dead end, never the login page
  expect(await outcome(await pending)).toEqual([302, FIRM, null]);
});

test('…and so is one on a secondary host: canonicalized, not served', async () => {
  const pending = onHost('www.4lsg.com', '/login');
  await untilAsked(1);
  hostsQueries[0].resolve([ROWS]);
  expect(await outcome(await pending)).toEqual([302, 'https://4lsg.com/login', null]);
});

test('an app-host request that arrives before the load is answered as an app-host request, redirects included', async () => {
  const login = onHost('app.4lsg.com', '/login');
  const page = onHost('app.4lsg.com', '/p/x?case_id=1');
  await untilAsked(1);
  expect(hostsQueries).toHaveLength(1);              // the two requests share one load
  hostsQueries[0].resolve([ROWS]);
  expect(await outcome(await login)).toEqual([200, null, 'LOGIN']);
  expect(await outcome(await page)).toEqual([302, 'https://4lsg.com/p/x?case_id=1', null]);
});

test('once the list is loaded a request does not wait and does not read the table again', async () => {
  publicHosts._test({ rows: ROWS });
  const t0 = Date.now();
  expect(await outcome(await onHost('4lsg.com', '/login'))).toEqual([302, FIRM, null]);
  expect(await outcome(await onHost('app.4lsg.com', '/login'))).toEqual([200, null, 'LOGIN']);
  expect(Date.now() - t0).toBeLessThan(WAIT_MS);
  expect(hostsQueries).toHaveLength(0);
});

test('RESIDUAL, pinned: a FAILED first load leaves no list — the request goes on at once, ungated, and the failure is logged', async () => {
  const t0 = Date.now();
  const pending = onHost('4lsg.com', '/login');
  await untilAsked(1);
  hostsQueries[0].reject(new Error('ER_NO_SUCH_TABLE'));
  expect(await outcome(await pending)).toEqual([200, null, 'LOGIN']);
  expect(Date.now() - t0).toBeLessThan(WAIT_MS);                       // did not sit out the bound
  expect(errSpy.mock.calls.map((c) => c.join(' '))).toContain('[publicHosts] refresh failed: ER_NO_SUCH_TABLE');
  expect(publicHosts.isReady()).toBe(true);
});

test('a first load that NEVER answers does not hang the request: it goes on after the bound', async () => {
  const t0 = Date.now();
  const res = await onHost('4lsg.com', '/login');                      // the query is never settled
  const took = Date.now() - t0;
  expect(await outcome(res)).toEqual([200, null, 'LOGIN']);
  expect(took).toBeGreaterThanOrEqual(WAIT_MS - 20);
  expect(took).toBeLessThan(WAIT_MS + 2000);
  expect(hostsQueries).toHaveLength(1);
});

test('a request that waited out the bound is gated by the next one, once the load has landed', async () => {
  await onHost('4lsg.com', '/login');                                  // waits out the bound
  hostsQueries[0].resolve([ROWS]);
  await new Promise((r) => setTimeout(r, 20));
  expect(await outcome(await onHost('4lsg.com', '/login'))).toEqual([302, FIRM, null]);
});

test('a load that never answers is ended by its own time limit: the first request waits that long, the next ones do not wait at all', async () => {
  const LIMIT = 120;                                                   // < the middleware's bound (WAIT_MS)
  publicHosts._test({ loadTimeoutMs: LIMIT });
  const t0 = Date.now();
  expect(await outcome(await onHost('4lsg.com', '/login'))).toEqual([200, null, 'LOGIN']);
  const first = Date.now() - t0;
  expect(first).toBeGreaterThanOrEqual(LIMIT - 20);
  expect(first).toBeLessThan(WAIT_MS);                                 // the load's limit ended the wait, not the bound
  expect(publicHosts.isReady()).toBe(true);

  for (let i = 0; i < 3; i++) {
    const t1 = Date.now();
    await onHost('4lsg.com', '/login');
    expect(Date.now() - t1).toBeLessThan(LIMIT - 40);                  // no wait, of either kind
  }
  expect(hostsQueries).toHaveLength(1);                                // and no new load inside the 5 s retry window
});

describe('server.js', () => {
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const at = (s) => { const i = SRC.indexOf(s); expect([s, SRC.split(s).length - 1]).toEqual([s, 1]); return i; };

  test('starts the first load at boot — after the host middleware is mounted, before static, not awaited, before listen', () => {
    const mount = at('app.use(require("./routes/pageLanding").pageHostMiddleware());');
    const prime = at('for (const t of tenant.all()) require("./lib/publicHosts").prime(t);');   // per registry tenant, each named (tenancy T3)
    const stat = at('express.static(path.join(__dirname, "public"), {');
    const listen = at('app.listen(PORT, () => {');
    expect(mount).toBeLessThan(prime);
    expect(prime).toBeLessThan(stat);
    expect(stat).toBeLessThan(listen);
    expect(SRC).not.toMatch(/await\s+require\("\.\/lib\/publicHosts"\)/);
    expect(SRC).not.toMatch(/prime\(t?\)\s*\.then\(/);
  });

  test('the middleware is mounted with the default bound (3 s)', () => {
    const SRC_PL = fs.readFileSync(path.join(__dirname, '..', 'routes', 'pageLanding.js'), 'utf8');
    expect(SRC_PL).toMatch(/const HOSTS_READY_WAIT_MS = 3000;/);
    expect(SRC_PL).toMatch(/function pageHostMiddleware\(\{ readyWaitMs = HOSTS_READY_WAIT_MS, /);
  });
});
