// tests/alertTenant1.sites.capture.test.js
//
/**
 * Tenancy T8d-3 lane C — with ONE tenant (the implicit one: production today)
 * the two 5xx alert sites raise what they raised before the slice. PROVEN BY
 * CAPTURE, not asserted:
 *
 *   tests/fixtures/alertTenant1.sites.base.json was RECORDED BY THIS FILE on
 *   the commit before the slice (411b3ce, `T8D3C_CAPTURE_RECORD=1 npx jest
 *   tests/alertTenant1.sites.capture.test.js`). This suite replays the same
 *   requests against lib/responseObserver.js and lib/errorMiddleware.js of
 *   the commit it runs on and compares every one whole.
 *
 * A ROW is one request: the status and body it was answered, every alert
 * raised for it in order — WHICH handle (the platform sink, i.e. what
 * lib/tenantDb hands out for the implicit tenant; the request's own req.db;
 * anything else) and the alert object whole: kind, group_key, severity,
 * title, message, context — and every console line. The storm rows are 22
 * requests to one route each: 20 alerts, the one that announces the cap, then
 * silence.
 *
 * The requests arrive as the implicit tenant (req.tenant, as server.js sets
 * it) and, for the faults that can happen before a tenant is entered, with
 * none. Both factories are built with NO arguments: the sink is the real
 * lib/platformDb over a mocked pool module.
 *
 * lib/alerting's alert() is a recorder (the delivery side is
 * tests/alertTenant1.delivery.capture.test.js). A stack's file positions are
 * masked: the frames are the route's and express's, the same on both commits,
 * but a path differs by checkout. Every name is invented. Each request is
 * bounded (4 s); nothing polls.
 *
 * Run: npx jest tests/alertTenant1.sites.capture.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const FIXTURE = path.join(__dirname, 'fixtures', 'alertTenant1.sites.base.json');
const RECORD = process.env.T8D3C_CAPTURE_RECORD === '1';

const mockPlatformPool = { __pool: 'the implicit tenant\'s main pool' };
jest.mock('../startup/db', () => mockPlatformPool);
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));
const mockAlerts = [];
jest.mock('../lib/alerting', () => ({
  ...jest.requireActual('../lib/alerting'),
  alert: jest.fn((db, o) => { mockAlerts.push({ db, o }); return Promise.resolve(); }),
}));

const express = require('express');
const tenant = require('../lib/tenant');
const makeResponseObserver = require('../lib/responseObserver');
const makeErrorMiddleware = require('../lib/errorMiddleware');

const T1 = tenant.implicit();
const REQ_DB = { __pool: 'req.db' };
const lines = [];
let server;
let port;

// A frame's position, wherever it stands — `(path:L:C)`, ` at path:L:C`, and inside express's HTML error page
// `&nbsp;at /path:L:C<br>` — is reduced to the file's name: no directory of this machine, no line number.
const maskStack = (s) => String(s)
  .replace(/(?:[A-Za-z]:)?(?:[^\s()<>;&"']*[\\/])+([^\s()<>;&"'\\/]+?):\d+:\d+/g, '$1')
  .replace(/\(([^()\\/\s]+?):\d+:\d+\)/g, '($1)');
function mask(v) {
  if (typeof v === 'string') return maskStack(v);
  if (Array.isArray(v)) return v.map(mask);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, mask(x)]));
  return v;
}
const whose = (db) => (db === mockPlatformPool ? 'platform' : db === REQ_DB ? 'req.db' : 'other');

beforeAll((done) => {
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { lines.push([m, a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')]); });
  const stamp = (req, _res, next) => {
    req.db = REQ_DB;
    if (req.query.t !== 'none') req.tenant = T1;
    if (req.query.who === 'user') req.auth = { username: 'jdoe', userId: 12 };
    if (req.query.who === 'id') req.auth = { userId: 12 };
    if (req.query.who === 'key') req.auth = { type: 'api_key' };
    next();
  };
  const app = express();
  app.use(stamp);
  app.use(express.json());
  // before the observer: errorMiddleware alerts for these itself
  app.get('/early/:n', () => { throw new Error('early boom (invented)'); });
  app.use('/gate', () => { throw Object.assign(new Error('gate boom (invented)'), { status: 503 }); });
  app.get('/early-storm', () => { throw new Error('early storm (invented)'); });
  app.use(makeResponseObserver());
  app.get('/seen/json/:n', (_req, res) => res.status(500).json({ error: 'nope', detail: 'invented detail' }));
  app.get('/seen/text', (_req, res) => res.status(503).send('plain text 503 (invented)'));
  app.get('/seen/empty', (_req, res) => res.status(502).end());
  app.get('/seen/throws/:n', () => { throw new Error('seen boom (invented)'); });
  app.get('/seen/next', (_req, _res, next) => next(new Error('passed on (invented)')));
  app.get('/seen/sent', (_req, res, next) => { res.status(500); res.write('partial'); next(new Error('after headers (invented)')); res.end(); });
  app.get('/seen/healthz', (_req, res) => { res.locals.healthzDown = true; res.status(503).json({ status: 'down' }); });
  app.get('/seen/teapot', (_req, _res, next) => next(Object.assign(new Error('not for us'), { status: 418 })));
  app.get('/seen/ok', (_req, res) => res.json({ ok: true }));
  app.get('/seen-storm', (_req, res) => res.status(500).json({ error: 'storm' }));
  app.post('/seen/body', (_req, res) => res.json({ ok: true }));
  app.use(makeErrorMiddleware());
  server = app.listen(0, '127.0.0.1', () => { port = server.address().port; done(); });
});
afterAll((done) => { jest.restoreAllMocks(); server.close(done); });

function send(p, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      // a turn of the loop after the end: the observer alerts on the response's 'finish'
      res.on('end', () => setTimeout(() => resolve({ status: res.statusCode, text }), 20));
    });
    req.setTimeout(4000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

const REQUESTS = [
  ['a route answers 500 as JSON', '/seen/json/41?who=user'],
  ['the same route, another id: the same group', '/seen/json/42?who=id'],
  ['a route answers 503 as text, an API key', '/seen/text?who=key'],
  ['a route answers 502 with no body', '/seen/empty'],
  ['a route throws: the stack, one alert', '/seen/throws/7?who=user&secret=in-the-query'],
  ['a route calls next(err)', '/seen/next'],
  ['an error after the headers went: both emitters', '/seen/sent?who=key'],
  ['healthz down: not an alert', '/seen/healthz'],
  ['a 4xx error: not an alert', '/seen/teapot'],
  ['a 200: nothing', '/seen/ok'],
  ['a malformed JSON body: 400, a log line, no alert', '/seen/body', { method: 'POST', body: '{"a":', headers: { 'content-type': 'application/json' } }],
  ['a throw before the observer: errorMiddleware alerts', '/early/9?who=user'],
  ['the same, by an API key', '/early/10?who=key'],
  ['a 503 thrown by a mounted middleware, a numeric segment', '/gate/123/abc?who=id'],
  ['no tenant on the request: a route answers 500', '/seen/json/43?t=none'],
  ['no tenant on the request: a throw before the observer', '/early/11?t=none'],
];

const fixture = RECORD || !fs.existsSync(FIXTURE) ? {} : JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const recorded = {};
afterAll(() => { if (RECORD) fs.writeFileSync(FIXTURE, JSON.stringify(recorded, null, 1) + '\n'); });

function settle(name, got) {
  const row = JSON.parse(JSON.stringify(mask(got)));
  if (RECORD) { recorded[name] = row; return; }
  expect(Object.keys(fixture)).toContain(name);
  expect(row).toEqual(fixture[name]);
}

test.each(REQUESTS)('%s', async (name, p, init = undefined) => {   // a default: jest takes a third bare parameter for `done`
  mockAlerts.length = 0; lines.length = 0;
  const out = await send(p, init);
  settle(name, { ...out, alerts: mockAlerts.map(({ db, o }) => ({ to: whose(db), o })), lines: [...lines] });
});

test.each([
  ['the observer\'s storm', '/seen-storm?who=user'],
  ['errorMiddleware\'s storm', '/early-storm?who=user'],
  ['the observer\'s storm with no tenant shares the route\'s budget: already silent', '/seen-storm?t=none'],
])('%s: 20 alerts, the one that announces the cap, then silence', async (name, p) => {
  mockAlerts.length = 0; lines.length = 0;
  const statuses = [];
  for (let i = 0; i < makeErrorMiddleware.STORM_CAP + 2; i += 1) statuses.push((await send(p)).status);
  settle(name, { statuses, alerts: mockAlerts.map(({ db, o }) => ({ to: whose(db), o })), lines: [...lines] });
});

test('the fixture holds exactly the rows this file runs', () => {
  if (RECORD) return;
  expect(Object.keys(fixture).length).toBe(REQUESTS.length + 3);
});
