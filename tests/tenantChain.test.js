// tests/tenantChain.test.js
//
/**
 * Tenancy P0, slices T1–T3 — req.tenant, the tenant ambient, (T2) every
 * database handle and (T3) the two config caches through the REAL server.js:
 * the file itself is loaded, not a copy of its middleware order. T3: each
 * pool stub answers the caches' loads with its own tenant's rows, the caches
 * ask lib/tenantDb as production does (`viaTenantDb`), and a request on each
 * tenant's host reads its own cfg() values and its own primary host.
 *
 * HOW server.js LOADS HERE WITHOUT A DATABASE (AND WITHOUT ITS OWN LISTEN)
 *   - `dotenv` is mocked: .env is never read, so no credential is in the
 *     process (on a dev machine 127.0.0.1:3306 is production).
 *   - the three startup/ pool modules are mocked with three DISTINCT stubs
 *     whose every query answers no rows (the stub of
 *     tests/routeCatalog.test.js), except the client-build floor;
 *     startup/init is mocked (it warms Cloud Tasks and runs DDL) —
 *     tests/startupInit.tenants.test.js runs the real one.
 *   - lib/alerting's alert() is replaced by a recorder (the rest of the
 *     module is real), lib/tenant is the real module with a second registry
 *     tenant added, and the request ENTRY (lib/frontDoor.js tenantEntry) is
 *     the stub of tests/helpers/hostEntryStub.js — the second tenant for ONE
 *     made-up host — so a request for a tenant with no database can be sent
 *     (the real entry: tests/tenantEntry.test.js, tests/tenantEntry.stack.test.js).
 *   - express's `listen` is replaced for the load: it opens nothing and hands
 *     this suite the app server.js built. The suite then serves that app on
 *     an ephemeral loopback port.
 *   - server.js mounts every file of routes/ in directory order. The suite
 *     lets it — all the real routers are mounted — and adds two PROBE routers
 *     (virtual modules), one before them and one after, so a handler is seen
 *     both straight after server.js's own chain and behind every pathless
 *     router-level middleware in routes/.
 *   - lib/maintenance's gate is wrapped (the real gate still runs) to record
 *     what a middleware BETWEEN the front door and the body parsers sees.
 *
 * WHAT IT PROVES
 *   For a GET, a JSON POST, a urlencoded POST, a multipart POST and a
 *   text/plain POST to /hooks/…, a JSON POST to /webhooks/…, a static request
 *   that falls through express.static and one that falls through /:page:
 *     - req.tenant is the registry's tenant, before the parsers and in the
 *       route handler;
 *     - tenant.current() is that tenant before the parsers, in the handler,
 *       and in a promise the handler leaves running after it has answered;
 *     - req.db is the tenant's main pool, the object startup/db exports.
 *   T2: the read-only and report handles a handler reaches are the objects
 *   startup/dbReadonly and startup/dbReport export; a 5xx — answered by the
 *   route, thrown, or passed to next() — raises ONE alert on the platform
 *   sink with the tenant in its context; a request for a tenant with no
 *   database is a 500 that reaches no handler.
 *   T3: the build stamp sets both headers from the PLATFORM's pool, whichever
 *   tenant asks; so a tenant with no database gets as far as the req.db
 *   middleware (a static file is served, anything else is the 500); two
 *   tenants read their own settings and hosts concurrently and in both
 *   orders, within one TTL window without a second query, and one tenant's
 *   invalidate() reloads that tenant only.
 *   The multipart and text/plain /hooks deliveries are the ones that can
 *   lose an ambient entered before the parsers (lib/multipartBody.js and
 *   lib/rawBodyFallback.js call next() from the request stream's 'end'
 *   event): they pass only because server.js enters it again after them.
 *   Each request is sent twice, the second on the kept-alive connection.
 *   The last describe but one is the record of which readers keep an ambient
 *   and when, on a bare app over raw sockets.
 *
 * Every wait is bounded: each fetch carries an AbortSignal timeout and each
 * left-running promise is raced against a timer.
 * Mutation-checked by jest exit code (T1 report).
 *
 * Run: npx jest tests/tenantChain.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'tenant-chain-t1-test-secret';

// Each wait below carries its own bound (8 s at most). Under load a slow test
// must read as that bound failing, not as jest's 5 s default.
jest.setTimeout(20000);

const mockSeen = { early: new Map(), handler: new Map() };

// Three DISTINCT pool stubs, so a handle can be told from its siblings. Every
// query answers no rows, except the client-build floor (the build stamp).
const MIN_BUILD = '2026-01-02 03:04';
// T3: a pool also answers the two config caches' loads with ITS tenant's rows
// (`settings`: app_settings key → value; `hosts`: rows of the hosts table).
const mockPool = (name, { settings = {}, hosts = [] } = {}) => {
  const pool = {
    __pool: name,
    queries: [],
    query: async (sql) => {
      pool.queries.push(String(sql));
      if (/min_client_build/.test(String(sql))) return [[{ value: '2026-01-02 03:04' }], []];
      if (/FROM app_settings WHERE `key` IN/.test(String(sql))) return [Object.entries(settings).map(([key, value]) => ({ key, value })), []];
      if (/FROM hosts\b/.test(String(sql))) return [hosts.map((h) => ({ ...h })), []];
      return [[], []];
    },
    execute: async () => [[], []],
    withTransaction: async (fn) => fn(pool),
    getConnection: async () => ({ query: async () => [[], []], execute: async () => [[], []], release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
  };
  return pool;
};
const mockDb = mockPool('main', {
  settings: { firm_name: 'Firm One', firm_email: 'one@4lsg.com' },
  hosts: [{ id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null }],
});
// The SECOND tenant's database: no pool module can hand it out before T8, so
// it is given to the two caches through their test seam (beforeAll).
const mockSecondDb = mockPool('second tenant main', {
  settings: { firm_name: 'Firm Two', firm_email: 'two@tenant-two.test' },
  hosts: [{ id: 1, hostname: 'pages.tenant-two.test', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null }],
});
const mockRo = mockPool('readonly');
const mockReport = mockPool('report');

jest.mock('dotenv', () => ({ config: () => ({}) }));
jest.mock('../startup/db', () => mockDb);
jest.mock('../startup/dbReadonly', () => mockRo);
jest.mock('../startup/dbReport', () => mockReport);
jest.mock('../startup/init', () => jest.fn());

// Alerts are recorded, not sent: (db, alert) as lib/responseObserver.js,
// lib/errorMiddleware.js and server.js's process guards raise them.
const mockAlerts = [];
jest.mock('../lib/alerting', () => ({
  ...jest.requireActual('../lib/alerting'),
  alert: async (db, o) => { mockAlerts.push({ db, o }); return { id: null }; },
}));

// lib/tenant: the real module — the same WeakSet, the same AsyncLocalStorage —
// with a second registry tenant added before server.js loads. Which tenant a
// request is entered as is lib/frontDoor.js's (T8c); here the entry is the
// stub of tests/helpers/hostEntryStub.js: the second tenant for the host
// SECOND_HOST, the implicit tenant for every other host, and it records the
// host it was given.
const mockSecondHost = 'tenant-two.test';
const mockResolved = [];
jest.mock('../lib/tenant', () => {
  const real = jest.requireActual('../lib/tenant');
  real._test({ add: { id: 2, slug: 'second' } });
  return real;
});
jest.mock('../lib/frontDoor', () => require('./helpers/hostEntryStub')({ onResolve: (host) => mockResolved.push(host) }));

// The real gate, with a tap in front of it: it sits between the front door
// and the body parsers in server.js.
jest.mock('../lib/maintenance', () => {
  const real = jest.requireActual('../lib/maintenance');
  return {
    ...real,
    gate: (...args) => {
      const gate = real.gate(...args);
      return function tappedMaintenanceGate(req, res, next) {
        const id = req.headers['x-tenant-probe'];
        if (id) {
          const seen = { reqTenant: req.tenant, current: require('../lib/tenant').current() };
          // T3: what the two config caches answer HERE, with no argument but the ambient
          try {
            const fc = require('../lib/firmConfig');
            seen.config = { firmName: fc.cfg('firm_name'), firmEmail: fc.cfg('firm_email'), primary: require('../lib/publicHosts').primary(), publicUrl: fc.publicUrl() };
          } catch (err) { seen.configError = err; }
          mockSeen.early.set(id, seen);
        }
        return gate(req, res, next);
      };
    },
  };
});

function mockProbeRouter(tag) {
  const express = require('express');
  const tenant = require('../lib/tenant');
  const router = express.Router();
  const handler = (req, res) => {
    const rec = {
      tag,
      reqTenant: req.tenant,
      current: tenant.current(),
      db: req.db,
      body: req.body,
      rawBody: req.rawBody,
    };
    mockSeen.handler.set(req.headers['x-tenant-probe'], rec);
    res.json({ ok: true, tag });
    // left running after the response
    rec.after = (async () => {
      await new Promise((r) => setTimeout(r, 25));
      await Promise.resolve();
      return { current: tenant.current(), must: tenant.must(), answered: res.writableEnded };
    })();
    rec.after.catch(() => {});
  };
  // T2: what a handler can reach, and the two ways a request becomes a 5xx
  router.get(`/__tenant-probe/${tag}/handles`, (req, res) => {
    const tenantDb = require('../lib/tenantDb');
    mockSeen.handler.set(req.headers['x-tenant-probe'], {
      db: req.db,
      ofDb: tenantDb.tenantOf(req.db),
      ro: tenantDb.getRoDb(req.tenant),
      report: tenantDb.getReportDb(req.tenant),
      sink: require('../lib/platformDb').platformDb(),
    });
    res.json({ ok: true, tag });
  });
  router.get(`/__tenant-probe/${tag}/answers-500`, (_req, res) => res.status(500).json({ error: 'the route answered 500 itself' }));
  router.get(`/__tenant-probe/${tag}/throws`, () => { throw new Error('probe route threw'); });
  router.get(`/__tenant-probe/${tag}/next-err`, (_req, _res, next) => next(new Error('probe route passed an error on')));
  router.all(`/__tenant-probe/${tag}`, handler);
  router.all(`/__tenant-probe/${tag}/asset.js`, handler);
  router.all(`/__tenant-probe-${tag}`, handler);
  router.all(`/hooks/__tenant-probe/${tag}`, handler);
  router.all(`/webhooks/__tenant-probe/${tag}`, handler);
  return router;
}
jest.mock('../routes/__tenantProbeFirst.js', () => mockProbeRouter('first'), { virtual: true });
jest.mock('../routes/__tenantProbeLast.js', () => mockProbeRouter('last'), { virtual: true });

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const ROUTES = path.join(ROOT, 'routes');

const tenant = require('../lib/tenant');
const T = tenant.implicit();

let app;
let server;
let base;
let realRouteFiles;
let seq = 0;

beforeAll((done) => {
  const hadGuards = global.__ycProcessGuards;
  global.__ycProcessGuards = true;             // server.js must not hang process handlers on jest
  const quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  const realReaddir = fs.readdirSync;
  const readdir = jest.spyOn(fs, 'readdirSync').mockImplementation((p, ...rest) => {
    const out = realReaddir.call(fs, p, ...rest);
    if (rest.length === 0 && path.resolve(String(p)) === ROUTES) {
      realRouteFiles = out.filter((f) => f.endsWith('.js'));
      return ['__tenantProbeFirst.js', ...out, '__tenantProbeLast.js'];
    }
    return out;
  });
  const listen = jest.spyOn(express.application, 'listen').mockImplementation(function captureApp() {
    app = this;
    return { close() {} };
  });
  // T3: the caches ask lib/tenantDb as production does (the pool modules are
  // mocked above); the second tenant's handle is injected — and all of it
  // BEFORE the load, so server.js's own prime at load is what reads the hosts.
  const second = tenant.byId(2);
  require('../lib/firmConfig')._test({ viaTenantDb: true });
  require('../lib/firmConfig')._test({ tenant: second, db: mockSecondDb });
  require('../lib/publicHosts')._test({ viaTenantDb: true });
  require('../lib/publicHosts')._test({ tenant: second, db: mockSecondDb });
  require('../lib/appBuild')._test({ viaPlatformDb: true });
  try {
    require('../server.js');
  } finally {
    listen.mockRestore();
    readdir.mockRestore();
    quiet.forEach((s) => s.mockRestore());
    global.__ycProcessGuards = hadGuards;
  }
  server = http.createServer(app).listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    done();
  });
}, 60000);

afterAll((done) => {
  if (!server) return done();
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(() => done());
});

const multipart = () => {
  const f = new FormData();
  f.append('answer', 'yes');
  f.append('upload', new Blob(['x'.repeat(120000)], { type: 'text/plain' }), 'big.txt');
  return f;
};

async function send(pathname, init = {}) {
  const id = `p${++seq}`;
  const res = await fetch(base + pathname, {
    ...init,
    headers: { ...(init.headers || {}), 'x-tenant-probe': id },
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  return { id, status: res.status, text, early: mockSeen.early.get(id), rec: mockSeen.handler.get(id) };
}

function bounded(promise, ms = 3000) {
  let timer;
  const stop = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`not settled in ${ms} ms`)), ms); });
  return Promise.race([promise, stop]).finally(() => clearTimeout(timer));
}

async function expectTenantThroughout(out, tag) {
  expect({ status: out.status, text: out.text }).toEqual({ status: 200, text: JSON.stringify({ ok: true, tag }) });
  // between the front door and the parsers
  expect(out.early).toBeDefined();
  expect(out.early.reqTenant).toBe(T);
  expect(out.early.current).toBe(T);
  // in the route handler
  expect(out.rec).toBeDefined();
  expect(out.rec.tag).toBe(tag);
  expect(out.rec.reqTenant).toBe(T);
  expect(tenant.isTenant(out.rec.reqTenant)).toBe(true);
  expect(out.rec.current).toBe(T);
  expect(out.rec.db).toBe(mockDb);                   // req.db: the tenant's MAIN pool, the object startup/db exports
  expect(out.rec.db).not.toBe(mockRo);
  // in what the handler left running, after it answered
  const after = await bounded(out.rec.after);
  expect(after.answered).toBe(true);
  expect(after.current).toBe(T);
  expect(after.must).toBe(T);
}

describe('the load', () => {
  test('server.js itself was loaded: its app, every real router, and the two probes around them', () => {
    expect(typeof app).toBe('function');
    expect(realRouteFiles.length).toBeGreaterThan(100);
    expect(realRouteFiles).toEqual(expect.arrayContaining(['api.hooks.js', 'pageLanding.js', 'api.videos.js']));
    const names = app._router.stack.map((l) => l.name);
    // server.js's own chain is there, in its order
    const order = ['corsMiddleware', 'frontDoorGate', 'compression', 'tappedMaintenanceGate', 'jsonParser', 'multipartBodyMiddleware', 'urlencodedParser', 'rawBodyFallbackMiddleware', 'serveStatic'];
    let at = -1;
    for (const n of order) {
      const i = names.indexOf(n, at + 1);
      expect([n, i > at]).toEqual([n, true]);
      at = i;
    }
    expect(names.filter((n) => n === 'router').length).toBe(realRouteFiles.length + 2);
  });

  test('outside any request there is no ambient', () => {
    expect(tenant.current()).toBeNull();
  });
});

const CASES = [
  ['a GET', (tag) => [`/__tenant-probe/${tag}`, {}], null],
  ['a JSON POST', (tag) => [`/__tenant-probe/${tag}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: 1 }) }],
    (rec) => expect(rec.body).toEqual({ a: 1 })],
  ['a large JSON POST (several stream chunks)', (tag) => [`/__tenant-probe/${tag}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: 'y'.repeat(700000) }) }],
    (rec) => expect(rec.body.a).toHaveLength(700000)],
  ['a urlencoded POST', (tag) => [`/__tenant-probe/${tag}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1&b=two' }],
    (rec) => expect(rec.body).toEqual({ a: '1', b: 'two' })],
  ['a JSON POST to /hooks/…', (tag) => [`/hooks/__tenant-probe/${tag}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"h":1}' }],
    (rec) => { expect(rec.body).toEqual({ h: 1 }); expect(rec.rawBody).toBe('{"h":1}'); }],
  ['a urlencoded POST to /hooks/…', (tag) => [`/hooks/__tenant-probe/${tag}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'h=1' }],
    (rec) => { expect(rec.body).toEqual({ h: '1' }); expect(rec.rawBody).toBe('h=1'); }],
  ['a multipart POST to /hooks/…', (tag) => [`/hooks/__tenant-probe/${tag}`, { method: 'POST', body: multipart() }],
    (rec) => { expect(rec.body.answer).toBe('yes'); expect(rec.body.__files).toEqual([expect.objectContaining({ field: 'upload', bytes: 120000 })]); }],
  ['a text/plain POST to /hooks/… (the raw-body fallback)', (tag) => [`/hooks/__tenant-probe/${tag}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'plain words' }],
    (rec) => expect(rec.rawBody).toBe('plain words')],
  ['a JSON POST to /webhooks/…', (tag) => [`/webhooks/__tenant-probe/${tag}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"w":2}' }],
    (rec) => { expect(rec.body).toEqual({ w: 2 }); expect(rec.rawBody).toBe('{"w":2}'); }],
  ['a urlencoded POST to /webhooks/…', (tag) => [`/webhooks/__tenant-probe/${tag}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'w=2' }],
    (rec) => { expect(rec.body).toEqual({ w: '2' }); expect(rec.rawBody).toBe('w=2'); }],
  ['a static file request falling through express.static', (tag) => [`/__tenant-probe/${tag}/asset.js`, {}], null],
  ['a page request falling through /:page', (tag) => [`/__tenant-probe-${tag}`, {}], null],
];

describe.each([
  ['first', 'straight after server.js\'s own chain'],
  ['last', 'behind every router of routes/'],
])('a handler mounted %s (%s)', (tag) => {
  test.each(CASES)('%s', async (_name, build, bodyCheck) => {
    for (let round = 0; round < 2; round++) {          // the second rides the kept-alive connection
      const [p, init] = build(tag);
      const out = await send(p, init);
      await expectTenantThroughout(out, tag);
      if (bodyCheck) bodyCheck(out.rec);
    }
  });
});

describe('what is served without reaching a route', () => {
  test('a real static file: served, with req.tenant and the ambient set before it', async () => {
    const out = await send('/style.css');
    expect(out.status).toBe(200);
    expect(out.rec).toBeUndefined();
    expect(out.early.reqTenant).toBe(T);
    expect(out.early.current).toBe(T);
  });
});

describe('concurrent requests', () => {
  test('twenty at once, mixed encodings: each sees the tenant, none sees none', async () => {
    const jobs = [];
    for (let i = 0; i < 20; i++) {
      const [, build] = CASES[i % CASES.length];
      const [p, init] = build(i % 2 ? 'first' : 'last');
      jobs.push(send(p, init).then((out) => expectTenantThroughout(out, i % 2 ? 'first' : 'last')));
    }
    await Promise.all(jobs);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// T2 — the flip. server.js holds no pool: every handle is asked for by tenant,
// and application faults go to the platform sink.
// ─────────────────────────────────────────────────────────────────────────────
describe('T2: every database handle comes from lib/tenantDb', () => {
  const tenantDb = require('../lib/tenantDb');
  const { platformDb } = require('../lib/platformDb');

  test('server.js booted startup/init with NO pool, once', () => {
    const init = require('../startup/init');
    expect(init).toHaveBeenCalledTimes(1);
    expect(init.mock.calls[0]).toEqual([]);
  });

  test.each(['first', 'last'])('in a handler mounted %s: req.db, the read-only and the report handle are the three objects startup/* export, each known as the tenant\'s', async (tag) => {
    const out = await send(`/__tenant-probe/${tag}/handles`);
    expect(out.status).toBe(200);
    expect(out.rec.db).toBe(mockDb);
    expect(out.rec.db).toBe(require('../startup/db'));
    expect(out.rec.ofDb).toBe(T);
    expect(out.rec.ro).toBe(mockRo);
    expect(out.rec.ro).toBe(require('../startup/dbReadonly'));
    expect(out.rec.report).toBe(mockReport);
    expect(out.rec.report).toBe(require('../startup/dbReport'));
    expect(tenantDb.tenantOf(mockRo)).toBe(T);
    expect(tenantDb.tenantOf(mockReport)).toBe(T);
    expect(out.rec.sink).toBe(mockDb);           // the platform sink: the implicit tenant's main pool, until T8
    expect(out.rec.sink).toBe(platformDb());
  });

  test('the build stamp: X-App-Build on every answer, and X-App-Min-Build once the floor has been read — from the PLATFORM\'s pool, whichever tenant asks', async () => {
    const first = await fetch(base + '/__tenant-probe/first', { signal: AbortSignal.timeout(8000) });
    expect(first.headers.get('x-app-build')).toBeTruthy();
    await first.text();
    // the floor is read fire-and-forget; poll (bounded) for the header
    const until = Date.now() + 5000;
    let floor = null;
    while (Date.now() < until && !floor) {
      const r = await fetch(base + '/__tenant-probe/first', { signal: AbortSignal.timeout(8000) });
      floor = r.headers.get('x-app-min-build');
      expect(r.headers.get('x-app-build')).toBe(first.headers.get('x-app-build'));
      await r.text();
      if (!floor) await new Promise((r2) => setTimeout(r2, 20));
    }
    expect(floor).toBe(String(Date.parse(MIN_BUILD)));
    expect(mockDb.queries.filter((q) => /min_client_build/.test(q)).length).toBeGreaterThanOrEqual(1);
    expect(mockRo.queries.filter((q) => /min_client_build/.test(q))).toEqual([]);
    expect(mockReport.queries.filter((q) => /min_client_build/.test(q))).toEqual([]);
    // T3: one floor for the deployment — the second tenant's answers carry the same one, read from the platform's pool
    const onSecond = await fetch(base + '/style.css', { headers: { 'x-original-host': mockSecondHost }, signal: AbortSignal.timeout(8000) });
    await onSecond.text();
    expect(onSecond.headers.get('x-app-min-build')).toBe(floor);
    expect(onSecond.headers.get('x-app-build')).toBe(first.headers.get('x-app-build'));
    expect(mockSecondDb.queries.filter((q) => /min_client_build/.test(q))).toEqual([]);
    // a static file carries both too
    const css = await fetch(base + '/style.css', { signal: AbortSignal.timeout(8000) });
    expect(css.headers.get('x-app-build')).toBeTruthy();
    expect(css.headers.get('x-app-min-build')).toBe(floor);
    await css.text();
  });

  test('the entry is given the host the front door settled on', async () => {
    mockResolved.length = 0;
    const res = await fetch(base + '/__tenant-probe/first', { headers: { 'x-original-host': 'App.4LSG.com:443' }, signal: AbortSignal.timeout(8000) });
    await res.text();
    expect(mockResolved).toEqual(['app.4lsg.com']);
  });
});

describe('T2: a 5xx is written to the platform sink, with the tenant in its context', () => {
  const { platformDb } = require('../lib/platformDb');
  const alertsFor = (p) => mockAlerts.filter((a) => a.o && a.o.context && String(a.o.context.path || '').includes(p));
  const settle = async (p) => {                 // the observer alerts on res 'finish'; wait (bounded) for it
    const until = Date.now() + 3000;
    while (Date.now() < until && alertsFor(p).length === 0) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 30));  // and a moment more: a second alert would be a bug
    return alertsFor(p);
  };

  test.each([
    ['a route that answers 500 itself', 'answers-500', 500, '{"error":"the route answered 500 itself"}', /the route answered 500 itself/],
    ['a route that throws (reaches errorMiddleware)', 'throws', 500, '{"error":"internal error"}', /probe route threw/],
    ['a route that calls next(err)', 'next-err', 500, '{"error":"internal error"}', /probe route passed an error on/],
  ])('%s', async (_name, leaf, status, body, message) => {
    const p = `/__tenant-probe/last/${leaf}`;
    const out = await send(p);
    expect({ status: out.status, text: out.text }).toEqual({ status, text: body });
    const got = await settle(p);
    expect(got).toHaveLength(1);                 // one alert, not one per emitter
    const [{ db, o }] = got;
    expect(db).toBe(platformDb());
    expect(db).toBe(mockDb);
    expect(o).toMatchObject({ source: 'app', kind: 'route_500', severity: 'error' });
    expect(o.message).toMatch(message);
    expect(o.context.tenant).toEqual({ id: 1, slug: T.slug });
    expect(o.context).toMatchObject({ method: 'GET', status: 500 });
  });
});

describe('T2: a tenant with no database fails closed on a request', () => {
  const second = tenant.byId(2);

  test('the seam tenant exists and has no pool', () => {
    expect(tenant.isTenant(second)).toBe(true);
    expect(() => require('../lib/tenantDb').getDb(second)).toThrow(/no database for tenant 2/);
  });

  test.each([
    ['a GET', '/__tenant-probe/first', {}],
    ['a JSON POST', '/__tenant-probe/last', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' }],
    ['a multipart POST to /hooks/…', '/hooks/__tenant-probe/first', { method: 'POST', body: multipart() }],
  ])('%s on that tenant\'s host: 500 "internal error", no handler runs, no tenant\'s pool is touched, the platform is told whose request it was', async (_name, p, init) => {
    const before = { main: mockDb.queries.length, ro: mockRo.queries.length, report: mockReport.queries.length, alerts: mockAlerts.length };
    const out = await send(p, { ...init, headers: { ...(init.headers || {}), 'x-original-host': mockSecondHost } });
    expect({ status: out.status, text: out.text }).toEqual({ status: 500, text: '{"error":"internal error"}' });
    expect(out.rec).toBeUndefined();             // no route handler saw it
    // T3: the build stamp no longer asks for the tenant's pool, so the request
    // gets as far as the req.db middleware — as the second tenant throughout
    expect(out.early.reqTenant).toBe(second);
    expect(out.early.current).toBe(second);
    // not the implicit tenant's pool as a stand-in: the only thing the main
    // pool may have been asked meanwhile is the PLATFORM's build floor
    expect(mockDb.queries.slice(before.main).filter((q) => !/min_client_build/.test(q))).toEqual([]);
    expect({ ro: mockRo.queries.length, report: mockReport.queries.length }).toEqual({ ro: before.ro, report: before.report });
    const mine = mockAlerts.slice(before.alerts);
    expect(mine).toHaveLength(1);
    expect(mine[0].db).toBe(mockDb);             // the platform sink
    expect(mine[0].o.kind).toBe('route_500');
    // T8d-3: the platform is told whose request it was as a CODE — the id, the status, the route — and none of
    // the failure's text; the text would go to that tenant's own database, which is the thing that is missing
    expect(mine[0].o.group_key).toBe('route_500:t2:(unmatched)');
    expect(mine[0].o.message).toBe("status 500; " + (init.method || 'GET') + " (unmatched); tenant 2. The text of the failure is in tenant 2's own alerts, not here.");
    expect(mine[0].o.context).toEqual({ method: init.method || 'GET', routeKey: '(unmatched)', status: 500, tenant: { id: 2 } });
    expect(JSON.stringify(mine[0].o)).not.toMatch(/no database|second/);
  });

  test('a static file needs no database: it is served on that tenant\'s host, no pool asked, no alert', async () => {
    const before = { main: mockDb.queries.length, ro: mockRo.queries.length, report: mockReport.queries.length, alerts: mockAlerts.length };
    const out = await send('/style.css', { headers: { 'x-original-host': mockSecondHost } });
    expect(out.status).toBe(200);
    expect(out.text).toBe(fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8'));
    expect(out.early.current).toBe(second);
    expect(mockDb.queries.slice(before.main).filter((q) => !/min_client_build/.test(q))).toEqual([]);
    expect({ ro: mockRo.queries.length, report: mockReport.queries.length }).toEqual({ ro: before.ro, report: before.report });
    expect(mockAlerts.slice(before.alerts)).toEqual([]);
  });

  test('the same paths on any other host are the implicit tenant\'s and are served', async () => {
    const out = await send('/__tenant-probe/first', { headers: { 'x-original-host': 'app.4lsg.com' } });
    await expectTenantThroughout(out, 'first');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// T3 — the two config caches are a tenant's. Two registry tenants, each with
// its own app_settings and hosts rows (the implicit tenant's on the pool
// startup/db exports, the second's on an injected handle). What a request
// reads with a bare cfg() / publicHosts.primary() / publicUrl() — at the tap
// between the front door and the parsers, inside the real chain — is its own
// tenant's. front_door_mode is off here: the gate's own reads are in
// tests/frontDoor.tenants.test.js.
describe('T3: cfg() and the host list answer for the request\'s tenant', () => {
  const firmConfig = require('../lib/firmConfig');
  const publicHosts = require('../lib/publicHosts');
  const second = tenant.byId(2);
  const ONE = { firmName: 'Firm One', firmEmail: 'one@4lsg.com', primary: '4lsg.com', publicUrl: 'https://4lsg.com' };
  const TWO = { firmName: 'Firm Two', firmEmail: 'two@tenant-two.test', primary: 'pages.tenant-two.test', publicUrl: 'https://pages.tenant-two.test' };
  const count = (pool, re) => pool.queries.filter((q) => re.test(q)).length;
  const SETTINGS = /FROM app_settings WHERE `key` IN/;
  const HOSTS = /FROM hosts\b/;
  const asOne = () => send('/style.css');
  const asTwo = () => send('/style.css', { headers: { 'x-original-host': mockSecondHost } });

  beforeAll(async () => {
    // the settings are loaded fire-and-forget on first read: load both now, each by name
    await firmConfig.prime(T);
    await firmConfig.prime(second);
    await publicHosts.ready(T);
    await publicHosts.ready(second);
  });

  test('server.js primed the host list at load for EVERY registry tenant, each from its own handle, once', () => {
    expect(count(mockDb, HOSTS)).toBe(1);
    expect(count(mockSecondDb, HOSTS)).toBe(1);
    expect(publicHosts.isReady(T)).toBe(true);
    expect(publicHosts.isReady(second)).toBe(true);
  });

  test('a request on each host reads its own settings and its own primary host', async () => {
    const one = await asOne();
    const two = await asTwo();
    expect(one.early.configError).toBeUndefined();
    expect(two.early.configError).toBeUndefined();
    expect(one.early.current).toBe(T);
    expect(two.early.current).toBe(second);
    expect(one.early.config).toEqual(ONE);
    expect(two.early.config).toEqual(TWO);
  });

  test('concurrently, in both orders, many times: never the other tenant\'s value', async () => {
    const rounds = [];
    for (let i = 0; i < 6; i += 1) rounds.push(i % 2 ? [asOne(), asTwo(), asTwo(), asOne()] : [asTwo(), asOne(), asOne(), asTwo()]);
    for (const [i, round] of rounds.entries()) {
      const outs = await Promise.all(round);
      const want = i % 2 ? [ONE, TWO, TWO, ONE] : [TWO, ONE, ONE, TWO];
      expect(outs.map((o) => o.early.config)).toEqual(want);
    }
  });

  test('within the TTL the reads above cost no query on either handle, and each handle only ever served its own tenant', async () => {
    const before = [count(mockDb, SETTINGS), count(mockDb, HOSTS), count(mockSecondDb, SETTINGS), count(mockSecondDb, HOSTS)];
    const outs = await Promise.all([asOne(), asTwo(), asOne(), asTwo(), asTwo(), asOne()]);
    expect(outs.map((o) => o.early.config.firmName)).toEqual(['Firm One', 'Firm Two', 'Firm One', 'Firm Two', 'Firm Two', 'Firm One']);
    expect([count(mockDb, SETTINGS), count(mockDb, HOSTS), count(mockSecondDb, SETTINGS), count(mockSecondDb, HOSTS)]).toEqual(before);
    // the hosts table: one load per tenant since boot (server.js's prime) — not one per request
    expect([before[1], before[3]]).toEqual([1, 1]);
    expect(count(mockRo, SETTINGS) + count(mockRo, HOSTS) + count(mockReport, SETTINGS) + count(mockReport, HOSTS)).toBe(0);
  });

  test('tenant one\'s invalidate() reloads tenant one only — settings and hosts', async () => {
    const before = { one: [count(mockDb, SETTINGS), count(mockDb, HOSTS)], two: [count(mockSecondDb, SETTINGS), count(mockSecondDb, HOSTS)] };
    tenant.run(T, () => { firmConfig.invalidate(); publicHosts.invalidate(); });   // as PUT /api/app-settings does, in its request
    const [one, two] = await Promise.all([asOne(), asTwo()]);
    expect(one.early.config).toEqual(ONE);
    expect(two.early.config).toEqual(TWO);
    await firmConfig.prime(T);
    expect([count(mockDb, SETTINGS), count(mockDb, HOSTS)]).toEqual([before.one[0] + 2, before.one[1] + 1]);   // the read's reload, then prime's
    expect([count(mockSecondDb, SETTINGS), count(mockSecondDb, HOSTS)]).toEqual(before.two);
  });

  test('outside any request, with two tenants registered: a bare read throws NO_TENANT — no tenant is picked', () => {
    expect(tenant.current()).toBeNull();
    expect(tenant.all()).toHaveLength(2);
    for (const read of [() => firmConfig.cfg('firm_name'), () => firmConfig.publicUrl(), () => publicHosts.primary(), () => publicHosts.list(), () => firmConfig.invalidate(), () => publicHosts.isReady()]) {
      expect(read).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
    }
    // the platform's keys are not a tenant's: they answer here, by name
    expect(firmConfig.platformCfg('front_door_mode')).toBeNull();
    expect(publicHosts.forTenant(T).primary()).toBe('4lsg.com');
    expect(publicHosts.forTenant(second).primary()).toBe('pages.tenant-two.test');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// WHY server.js enters twice: which body readers keep an ambient that was
// entered BEFORE them. A bare app, the ambient entered once at the top, the
// real readers, and requests written on a raw socket so the delivery is
// chosen, not left to the client:
//   one write   headers and body in a single socket write;
//   split       the headers, then — once the server has run its first
//               middleware for this request — the body.
//
// MEASURED (Node 24): a reader that calls next() from the request stream's own
// event LOSES the ambient under BOTH deliveries when it attaches as the
// request arrives — the body's 'data' and 'end' are emitted from the
// connection's context, after the middleware that entered the ambient has
// returned, whether the bytes came in the same socket read or a later one.
// The timing that matters is the other one: a reader that attaches only AFTER
// the whole body has arrived (an awaiting middleware ahead of it) KEEPS it,
// because the stream's resume was scheduled inside the ambient and the
// buffered body is replayed from there. So the loss depends on what ran before
// the reader — which is why server.js's second entry is unconditional.
// express.json, express.urlencoded and multer bind their callbacks and keep it
// regardless.
//
// Every row is deterministic by construction (no sleeps decide an outcome). If
// one flips after a Node or library upgrade, the second entry in server.js —
// or the re-entry a route needs — can be reconsidered; until then this is the
// record.
// ─────────────────────────────────────────────────────────────────────────────
describe('an ambient entered before a body reader: who keeps it', () => {
  const net = require('net');
  let srv;
  let port;
  let n = 0;
  const arrived = new Map();                   // request id → resolve(): the first middleware has run
  const BOUNDARY = '----tenantchainboundary';
  const MP_TYPE = `multipart/form-data; boundary=${BOUNDARY}`;
  const MP_BODY = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="answer"\r\n\r\nyes\r\n`
    + `--${BOUNDARY}\r\nContent-Disposition: form-data; name="upload"; filename="f.txt"\r\nContent-Type: text/plain\r\n\r\n${'x'.repeat(3000)}\r\n`
    + `--${BOUNDARY}--\r\n`;

  beforeAll((done) => {
    const multer = require('multer');
    const Busboy = require('busboy');
    const { multipartBody } = require('../lib/multipartBody');
    const { rawBodyFallback } = require('../lib/rawBodyFallback');
    const bare = express();
    bare.use((req, res, next) => {
      req.tenant = T;
      tenant.run(T, next);
      const seen = arrived.get(req.headers['x-id']);
      if (seen) seen();
    });
    const say = (req, res) => res.json({ kept: tenant.current() === T, none: tenant.current() === null });
    // holds the request until its whole body has arrived (bounded), so the reader after it attaches late
    const untilBodyArrived = (req, res, next) => {
      const until = Date.now() + 5000;
      (function poll() {
        if (req.complete) return next();
        if (Date.now() > until) return res.status(500).json({ error: 'the body never arrived' });
        setImmediate(poll);
      })();
    };
    const busboyRoute = (finish) => (req, res) => {
      const bb = Busboy({ headers: req.headers });
      bb.on('file', (_n, stream) => stream.resume());
      bb.on('close', () => finish(req, res));
      req.pipe(bb);
    };
    bare.post('/json', express.json({ limit: '10mb' }), say);
    bare.post('/urlencoded', express.urlencoded({ extended: true }), say);
    bare.post('/multer', multer({ storage: multer.memoryStorage() }).single('upload'), say);
    bare.post('/multipartBody', multipartBody(), say);
    bare.post('/rawBodyFallback', rawBodyFallback(), say);
    bare.post('/busboy', busboyRoute(say));
    // the same three readers, attached only after the body has arrived
    bare.post('/late/multipartBody', untilBodyArrived, multipartBody(), say);
    bare.post('/late/rawBodyFallback', untilBodyArrived, rawBodyFallback(), say);
    bare.post('/late/busboy', untilBodyArrived, busboyRoute(say));
    // the cure for a reader that loses it: enter again from req.tenant
    bare.post('/again/multipartBody', multipartBody(), (req, res, next) => tenant.run(req.tenant, next), say);
    bare.post('/again/rawBodyFallback', rawBodyFallback(), (req, res, next) => tenant.run(req.tenant, next), say);
    bare.post('/again/busboy', busboyRoute((req, res) => tenant.run(req.tenant, () => say(req, res))));
    srv = http.createServer(bare).listen(0, '127.0.0.1', () => { port = srv.address().port; done(); });
  });
  afterAll((done) => {
    if (srv.closeAllConnections) srv.closeAllConnections();
    srv.close(() => done());
  });

  // One POST on its own connection. Resolves the parsed JSON answer; every wait is bounded.
  function rawPost(pathname, ctype, body, split) {
    return new Promise((resolve, reject) => {
      const id = `raw${++n}`;
      const serverSawIt = new Promise((r) => arrived.set(id, r));
      const head = `POST ${pathname} HTTP/1.1\r\nHost: probe\r\nConnection: close\r\nx-id: ${id}\r\n`
        + `Content-Type: ${ctype}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`;
      const sock = net.connect(port, '127.0.0.1');
      let out = '';
      const fail = (err) => { sock.destroy(); arrived.delete(id); reject(err); };
      sock.setTimeout(8000, () => fail(new Error(`no answer from ${pathname} in 8 s`)));
      sock.on('error', fail);
      sock.on('data', (d) => { out += d; });
      sock.on('end', () => {
        arrived.delete(id);
        try {
          const [headers, ...rest] = out.split('\r\n\r\n');
          if (!/^HTTP\/1\.1 200 /.test(headers)) throw new Error(`not a 200: ${headers.split('\r\n')[0]}`);
          resolve(JSON.parse(rest.join('\r\n\r\n')));
        } catch (err) { reject(err); }
      });
      sock.on('connect', () => {
        if (!split) return sock.write(head + body);
        sock.write(head);
        serverSawIt.then(() => sock.write(body));
      });
    });
  }

  const KEPT = { kept: true, none: false };
  const LOST = { kept: false, none: true };
  const JSON_BODY = JSON.stringify({ a: 'y'.repeat(300000) });

  describe.each([
    ['one write', false],
    ['split: the body after the server has the headers', true],
  ])('delivery: %s', (_delivery, split) => {
    test.each([
      ['express.json keeps it', '/json', 'application/json', JSON_BODY, KEPT],
      ['express.urlencoded keeps it', '/urlencoded', 'application/x-www-form-urlencoded', 'a=1', KEPT],
      ['multer (a route\'s upload middleware) keeps it', '/multer', MP_TYPE, MP_BODY, KEPT],
      ['lib/multipartBody.js loses it', '/multipartBody', MP_TYPE, MP_BODY, LOST],
      ['lib/rawBodyFallback.js loses it', '/rawBodyFallback', 'text/plain', 'words', LOST],
      ['busboy piped by the route itself loses it', '/busboy', MP_TYPE, MP_BODY, LOST],
      ['lib/multipartBody.js, entered again after it', '/again/multipartBody', MP_TYPE, MP_BODY, KEPT],
      ['lib/rawBodyFallback.js, entered again after it', '/again/rawBodyFallback', 'text/plain', 'words', KEPT],
      ['busboy piped by the route, entered again in its callback', '/again/busboy', MP_TYPE, MP_BODY, KEPT],
    ])('%s', async (_name, p, ctype, body, want) => {
      expect(await rawPost(p, ctype, body, split)).toEqual(want);
      expect(await rawPost(p, ctype, body, split)).toEqual(want);
    });
  });

  // The timing dependence: the same readers, the same one-write request — kept,
  // because the reader attached after the body was already there.
  test.each([
    ['lib/multipartBody.js', '/late/multipartBody', MP_TYPE, MP_BODY],
    ['lib/rawBodyFallback.js', '/late/rawBodyFallback', 'text/plain', 'words'],
    ['busboy piped by the route', '/late/busboy', MP_TYPE, MP_BODY],
  ])('%s attached after the whole body arrived: keeps it', async (_name, p, ctype, body) => {
    expect(await rawPost(p, ctype, body, false)).toEqual(KEPT);
    expect(await rawPost(p, ctype, body, false)).toEqual(KEPT);
  });
});

describe('server.js source order', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const idx = (needle) => {
    const first = src.indexOf(needle);
    if (first < 0) throw new Error(`server.js no longer contains: ${needle}`);
    if (src.indexOf(needle, first + 1) >= 0) throw new Error(`server.js contains more than once: ${needle}`);
    return first;
  };

  test('the tenant is resolved directly after the front door, from the host the front door settled on', () => {
    const door = idx('app.use(require("./lib/frontDoor").middleware());');
    const resolve = idx('const frontDoor = require("./lib/frontDoor");\nconst enterTenant = frontDoor.tenantEntry();\napp.use((req, res, next) => {\n  enterTenant(req, res, (t) => {\n    req.tenant = t;');
    const enter = idx('    tenant.run(req.tenant, next);\n  });\n});');
    const compression = idx('app.use(require("compression")());');
    expect(door).toBeLessThan(resolve);
    expect(resolve).toBeLessThan(enter);
    expect(enter).toBeLessThan(compression);
    // no other app.use between the front door and the resolve
    expect(src.slice(door, resolve).match(/app\.use\(/g)).toHaveLength(1);       // the front door's own mount
  });

  test('the ambient is entered again after the last body parser and before anything else mounts', () => {
    const lastParser = idx('app.use(express.urlencoded({ extended: true }));');
    const again = idx('app.use((req, res, next) => tenant.run(req.tenant, next));');
    const landing = idx('app.use(require("./routes/pageLanding").pageHostMiddleware());');
    expect(lastParser).toBeLessThan(again);
    expect(again).toBeLessThan(landing);
    expect(src.slice(lastParser, landing).match(/app\.use\(/g)).toHaveLength(2);     // the parser's own mount, and this one
    // every body reader server.js mounts is above the second entry
    for (const reader of ["require('./lib/multipartBody').multipartBody()", "require('./lib/rawBodyFallback').rawBodyFallback()", "app.use(express.json({ limit: '10mb' }));"]) {
      expect(idx(reader)).toBeLessThan(again);
    }
    expect(src.slice(again).match(/express\.(json|urlencoded|raw|text)\(|multipartBody\(|rawBodyFallback\(/g)).toBeNull();
  });

  test('req.db is assigned where it always was — after the /:page fall-through, before the 500 observer — from the tenant', () => {
    const page = idx('app.get("/:page", publicFiles.publicPage);');
    const reqDb = idx('app.use((req, res, next) => {\n  req.db = tenantDb.getDb(req.tenant);\n  next();\n});');
    const observer = idx('app.use(require("./lib/responseObserver")());');
    const errors = idx('app.use(require("./lib/errorMiddleware")());');
    expect(page).toBeLessThan(reqDb);
    expect(reqDb).toBeLessThan(observer);
    expect(observer).toBeLessThan(errors);
    expect(src.slice(reqDb, observer).match(/app\.use\(/g)).toHaveLength(1);
    idx('require("./startup/init")();');
    idx('  appBuild.refreshMinBuild();');
  });
});
