// tests/healthz.chain.test.js
//
/**
 * GET /api/healthz through the REAL server.js.
 *
 * WHAT IS LOCKED
 *   - the contract: 200 with the body exactly {"status":"ok"} when the
 *     platform pool answers SELECT 1, 503 with exactly {"status":"down"} when
 *     it does not; Cache-Control: no-store on both; no auth;
 *   - a 503 here records NO route_500 alert (lib/responseObserver.js skips
 *     res.locals.healthzDown) — while another route's 503 still does, so the
 *     observer is live in this very app;
 *   - a second tenant's host is answered from ITS OWN pool (T8d-3) and the
 *     platform's is never asked for it; each answer is the other's secret —
 *     one database down turns only its own hosts' answer, with separate
 *     15 s caches; the body is the same two shapes;
 *   - the app host only: a landing host gets its dead end and a portal host
 *     its 404 — neither answers {"status":…}, neither runs the probe;
 *   - MAINTENANCE_MODE=1: the route still answers its own 200 / 503, while
 *     every other API path gets the maintenance 503.
 *
 * HOW server.js LOADS HERE: the harness of tests/tenantKeys.chain.test.js —
 * `dotenv` mocked (.env is never read: on a dev machine 127.0.0.1:3306 is
 * production), the three startup/ pool modules are recorders, startup/init
 * is a stub and alert() a recorder, lib/tenant answers a second registry
 * tenant for ONE made-up host, lib/tenantDb gives that tenant a second
 * recorder, and a probe router (a virtual module) is mounted before the real
 * routers.
 *
 * Every wait is bounded (AbortSignal on each fetch).
 *
 * Run: npx jest tests/healthz.chain.test.js
 */
'use strict';

jest.setTimeout(20000);

const mockState = { mode: 'ok' };
const mockPool = (name) => {
  const pool = {
    __pool: name,
    queries: [],
    query: async (sql, params = []) => {
      const f = String(sql && typeof sql === 'object' ? sql.sql : sql).replace(/\s+/g, ' ').trim();
      pool.queries.push({ sql: f, params, raw: sql });
      if (f === 'SELECT 1 AS ok') {
        if (mockState.mode === 'fail' || mockState.down === name) throw Object.assign(new Error('connect ECONNREFUSED 10.20.30.40:3306'), { code: 'ECONNREFUSED' });
        return [[{ ok: 1 }], []];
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
const mockSecondDb = mockPool('second');
const mockRo = mockPool('readonly');
const mockReport = mockPool('report');
const mockAlert = jest.fn(async () => ({ id: null }));

jest.mock('dotenv', () => ({ config: () => ({}) }));
jest.mock('../startup/db', () => mockDb);
jest.mock('../startup/dbReadonly', () => mockRo);
jest.mock('../startup/dbReport', () => mockReport);
jest.mock('../startup/init', () => jest.fn());
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: (...a) => mockAlert(...a) }));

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

jest.mock('../routes/__hzProbe.js', () => {
  const express = require('express');
  const router = express.Router();
  router.get('/__hz/fault', (req, res) => res.status(503).json({ status: 'down' }));   // same body, not the health route
  return router;
}, { virtual: true });

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const ROUTES = path.join(ROOT, 'routes');
const healthProbe = require('../lib/healthProbe');
const HOSTS = { app: null, two: 'tenant-two.test', landing: 'landing.example', portal: 'portal.example' };

let app;
let server;
let base;

beforeAll((done) => {
  const hadGuards = global.__ycProcessGuards;
  global.__ycProcessGuards = true;             // server.js must not hang process handlers on jest
  const quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  const realReaddir = fs.readdirSync;
  const readdir = jest.spyOn(fs, 'readdirSync').mockImplementation((p, ...rest) => {
    const out = realReaddir.call(fs, p, ...rest);
    return rest.length === 0 && path.resolve(String(p)) === ROUTES ? ['__hzProbe.js', ...out] : out;
  });
  const listen = jest.spyOn(express.application, 'listen').mockImplementation(function captureApp() { app = this; return { close() {} }; });
  require('../lib/firmConfig')._test({ viaTenantDb: true });
  require('../lib/publicHosts')._test({ viaTenantDb: true });
  require('../lib/appBuild')._test({ viaPlatformDb: true });
  healthProbe._test({ viaPlatformDb: true });
  try {
    require('../server.js');
  } finally {
    listen.mockRestore();
    readdir.mockRestore();
    quiet.forEach((s) => s.mockRestore());
    global.__ycProcessGuards = hadGuards;
  }
  // The implicit tenant's host list: one landing host, one portal host.
  require('../lib/publicHosts')._test({ rows: [
    { id: 1, hostname: HOSTS.landing, is_primary: 1 },
    { id: 2, hostname: HOSTS.portal, role: 'portal' },
  ] });
  server = http.createServer(app).listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
}, 60000);

afterAll((done) => {
  delete process.env.MAINTENANCE_MODE;
  if (!server) return done();
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(() => done());
});

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  healthProbe._test({ resetCache: true });
  mockState.mode = 'ok';
  mockState.down = null;
  mockAlert.mockClear();
  for (const p of [mockDb, mockSecondDb, mockRo, mockReport]) p.queries.length = 0;
  delete process.env.MAINTENANCE_MODE;
});
afterEach(() => { jest.restoreAllMocks(); });

async function get(on, pathname, headers = {}) {
  const res = await fetch(base + pathname, {
    headers: { ...(HOSTS[on] ? { 'x-original-host': HOSTS[on] } : {}), accept: 'application/json', ...headers },
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  return { status: res.status, text: await res.text(), headers: res.headers };
}
const probes = (pool) => pool.queries.filter((q) => q.sql === 'SELECT 1 AS ok');
/** The alert() calls made after a response: the observer raises on 'finish'. */
async function alertsSoon() {
  await new Promise((r) => setTimeout(r, 50));
  return mockAlert.mock.calls.map(([, o]) => `${o.kind} ${o.title}`);
}

describe('the contract on the app host', () => {
  test('database up: 200, exactly {"status":"ok"}, no-store, no credential asked', async () => {
    const r = await get('app', '/api/healthz');
    expect(r.status).toBe(200);
    expect(r.text).toBe('{"status":"ok"}');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('content-type')).toMatch(/^application\/json/);
    expect(probes(mockDb).map((q) => q.raw)).toEqual([{ sql: 'SELECT 1 AS ok', timeout: 3000 }]);
  });

  test('database down: 503, exactly {"status":"down"}, no-store — and NO alert, while another route\'s 503 still alerts', async () => {
    mockState.mode = 'fail';
    const r = await get('app', '/api/healthz');
    expect(r.status).toBe(503);
    expect(r.text).toBe('{"status":"down"}');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await alertsSoon()).toEqual([]);
    // the observer is live in this app: the same status and body on another path IS recorded
    expect((await get('app', '/__hz/fault')).status).toBe(503);
    expect(await alertsSoon()).toEqual(['route_500 503 on GET /__hz/fault']);
  });

  test('polling inside 15 s is one probe', async () => {
    for (let i = 0; i < 4; i++) expect((await get('app', '/api/healthz')).text).toBe('{"status":"ok"}');
    expect(probes(mockDb)).toHaveLength(1);
  });

});

describe('a second tenant\'s own host answers for ITS database (T8d-3)', () => {
  test('up: the same 200 and body, from its own pool — the platform\'s is not asked', async () => {
    const r = await get('two', '/api/healthz');
    expect([r.status, r.text, r.headers.get('cache-control')]).toEqual([200, '{"status":"ok"}', 'no-store']);
    expect(probes(mockSecondDb).map((q) => q.raw)).toEqual([{ sql: 'SELECT 1 AS ok', timeout: 3000 }]);
    expect(probes(mockDb)).toEqual([]);
  });

  test('ITS database down, the platform\'s up: its host says down, the app host says ok — and no alert', async () => {
    mockState.down = 'second';
    const two = await get('two', '/api/healthz');
    expect([two.status, two.text]).toEqual([503, '{"status":"down"}']);
    const app = await get('app', '/api/healthz');
    expect([app.status, app.text]).toEqual([200, '{"status":"ok"}']);
    expect(await alertsSoon()).toEqual([]);
    expect(console.warn.mock.calls.map((c) => c[0])).toEqual(['[healthz] a tenant\'s database probe failed (ECONNREFUSED) — /api/healthz answers down on its host']);
  });

  test('the platform\'s database down, ITS up: the app host says down, its host still says ok', async () => {
    mockState.down = 'main';
    const app = await get('app', '/api/healthz');
    expect([app.status, app.text]).toEqual([503, '{"status":"down"}']);
    const two = await get('two', '/api/healthz');
    expect([two.status, two.text]).toEqual([200, '{"status":"ok"}']);
    expect(probes(mockDb)).toHaveLength(1);
    expect(probes(mockSecondDb)).toHaveLength(1);
  });

  test('a cache of its own: polling either host is one probe of that host\'s pool, whatever order', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await get('two', '/api/healthz')).text).toBe('{"status":"ok"}');
      expect((await get('app', '/api/healthz')).text).toBe('{"status":"ok"}');
    }
    expect([probes(mockSecondDb).length, probes(mockDb).length]).toEqual([1, 1]);
    // …and an answer cached for one is never served to the other
    mockState.down = 'second';
    healthProbe._test({ resetCache: true });
    expect((await get('app', '/api/healthz')).status).toBe(200);
    expect((await get('two', '/api/healthz')).status).toBe(503);
    expect((await get('app', '/api/healthz')).status).toBe(200);
  });
});

describe('not on a public host', () => {
  test.each([
    ['landing', 'its dead end (404 — no firm site URL configured here)'],
    ['portal', 'the portal 404'],
  ])('%s host: %s, never the health answer, no probe', async (on) => {
    const r = await get(on, '/api/healthz');
    expect(r.status).toBe(404);
    expect(r.text).not.toMatch(/status/);
    expect(probes(mockDb)).toEqual([]);
  });
});

describe('MAINTENANCE_MODE=1', () => {
  beforeEach(() => { process.env.MAINTENANCE_MODE = '1'; });

  test('the route still answers its own 200 — and another API path gets the maintenance 503', async () => {
    const r = await get('app', '/api/healthz');
    expect([r.status, r.text, r.headers.get('retry-after')]).toEqual([200, '{"status":"ok"}', null]);
    const other = await get('app', '/api/version');
    expect(other.status).toBe(503);
    expect(JSON.parse(other.text).status).toBe('maintenance');
  });

  test('and its own 503 when the database is down, with no alert', async () => {
    mockState.mode = 'fail';
    const r = await get('app', '/api/healthz');
    expect([r.status, r.text]).toEqual([503, '{"status":"down"}']);
    expect(await alertsSoon()).toEqual([]);
  });
});
