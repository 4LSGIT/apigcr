// tests/alertSink.tenant.test.js
//
/**
 * Tenancy P0, slice T2 — where lib/responseObserver.js and
 * lib/errorMiddleware.js write a 5xx alert, each alone on a small express
 * app (tests/tenantChain.test.js proves the same through the real server.js,
 * where the platform sink and req.db are one object and cannot be told apart).
 *
 * WHAT IS LOCKED, for both
 *   - the alert goes to what the `platformDb` resolver returns, never req.db
 *     — the per-route alert and the one that announces the hourly cap alike;
 *   - the resolver is not called when the factory runs, and is called again
 *     for each alert (a sink that changes is followed);
 *   - the alert's context names the request's tenant as {id, slug}, null
 *     when the request has none — the request's tenant here is the registry's
 *     implicit one (the only tenant: MASTER_DATABASE unset), which is what
 *     the sink may be told in full (T8d-3; another tenant's request is
 *     tests/alertSplit.twoTenants.test.js);
 *   - an object on req.tenant that is NOT a registry tenant is told to the
 *     sink as a code only, and is written to nobody's database;
 *   - a pool passed the old way (anything with a .query function) is refused
 *     at the factory, not ignored.
 *
 * lib/alerting's alert() is a recorder: nothing here reaches a database.
 * Mutation-checked by jest exit code (T2 report).
 *
 * Run: npx jest tests/alertSink.tenant.test.js
 */
'use strict';

// The two no-argument factory calls below never resolve their default sink;
// mocked all the same, so nothing in this file can create a real pool.
jest.mock('../startup/db', () => ({ __pool: 'never used' }));
jest.mock('../lib/alerting', () => ({
  ...jest.requireActual('../lib/alerting'),
  alert: jest.fn(),
}));

const http = require('http');
const express = require('express');
const { alert } = require('../lib/alerting');
const makeResponseObserver = require('../lib/responseObserver');
const makeErrorMiddleware = require('../lib/errorMiddleware');
const tenant = require('../lib/tenant');

const REQ_DB = { __pool: 'the request tenant\'s' };
const TENANT = tenant.implicit();
const LOOKALIKE = Object.freeze({ id: 7, slug: 'seven-sentinel', extra: 'not copied' });
const getDb = jest.fn(() => { throw new Error('no tenant database is asked for in this file'); });
let sink = { __pool: 'platform A' };
const observerSink = jest.fn(() => sink);
const errorSink = jest.fn(() => sink);
let observerCallsAtBuild;
let errorCallsAtBuild;

let server;
let port;
let errSpy;

beforeAll((done) => {
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  const stamp = (req, _res, next) => {
    req.db = REQ_DB;
    if (req.query.t === 'lookalike') req.tenant = LOOKALIKE;
    else if (req.query.t !== 'none') req.tenant = TENANT;
    next();
  };
  const app = express();
  // Unobserved: mounted before the observer, so errorMiddleware alerts itself.
  app.get('/unobserved/:n', stamp, () => { throw new Error('boom'); });
  app.get('/unobserved-storm', stamp, () => { throw new Error('boom'); });
  app.use(makeResponseObserver({ platformDb: observerSink, getDb }));
  observerCallsAtBuild = observerSink.mock.calls.length;
  app.get('/observed/:n', stamp, (_req, res) => res.status(500).json({ error: 'nope' }));
  app.get('/observed-storm', stamp, (_req, res) => res.status(500).json({ error: 'nope' }));
  app.use(makeErrorMiddleware({ platformDb: errorSink, getDb }));
  errorCallsAtBuild = errorSink.mock.calls.length;
  server = app.listen(0, '127.0.0.1', () => { port = server.address().port; done(); });
});

afterAll((done) => { errSpy.mockRestore(); server.close(done); });
beforeEach(() => { alert.mockClear(); getDb.mockClear(); });

function get(path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      res.resume();
      res.on('end', () => setImmediate(() => resolve(res.statusCode)));
    });
    req.setTimeout(4000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

test('neither factory resolves the sink when it is built', () => {
  expect(observerCallsAtBuild).toBe(0);
  expect(errorCallsAtBuild).toBe(0);
});

describe.each([
  ['responseObserver', '/observed', observerSink],
  ['errorMiddleware', '/unobserved', errorSink],
])('%s', (_name, base, resolver) => {
  test('the alert is written to the platform sink, not req.db, and names the tenant', async () => {
    sink = { __pool: 'platform A' };
    const before = resolver.mock.calls.length;
    expect(await get(`${base}/1`)).toBe(500);
    expect(alert).toHaveBeenCalledTimes(1);
    const [db, o] = alert.mock.calls[0];
    expect(db).toBe(sink);
    expect(db).not.toBe(REQ_DB);
    expect(o.kind).toBe('route_500');
    expect(TENANT.id).toBe(1);
    expect(o.group_key).toBe(`route_500:${base}/:n`);
    expect(o.context.path).toBe(`${base}/1`);
    expect(getDb).not.toHaveBeenCalled();
    expect(o.context.tenant).toEqual({ id: TENANT.id, slug: TENANT.slug });
    expect(resolver.mock.calls.length).toBe(before + 1);
  });

  test('the sink is resolved again for each alert', async () => {
    const second = { __pool: 'platform B' };
    sink = second;
    expect(await get(`${base}/2`)).toBe(500);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toBe(second);
  });

  test('a request with no tenant alerts with tenant null', async () => {
    expect(await get(`${base}/3?t=none`)).toBe(500);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1].context).toHaveProperty('tenant', null);
  });

  test('an object on req.tenant that is not a registry tenant: a code on the sink, nothing anywhere else', async () => {
    expect(await get(`${base}/4?t=lookalike`)).toBe(500);
    expect(alert).toHaveBeenCalledTimes(1);
    const [db, o] = alert.mock.calls[0];
    expect(db).toBe(sink);
    expect(o.kind).toBe('route_500');
    expect(o.group_key).toBe(`route_500:t-:${base}/:n`);
    expect(o.context).toEqual({ method: 'GET', routeKey: `${base}/:n`, status: 500, tenant: { id: null } });
    expect(JSON.stringify(o)).not.toMatch(/seven-sentinel|boom|nope|lookalike/);
    expect(getDb).not.toHaveBeenCalled();
  });

  test('the alert that announces the hourly cap goes to the same sink and names the tenant', async () => {
    sink = { __pool: 'platform C' };
    const cap = makeErrorMiddleware.STORM_CAP;
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThan(50);
    for (let i = 0; i < cap + 1; i += 1) expect(await get(`${base}-storm`)).toBe(500);
    const kinds = alert.mock.calls.map(([, o]) => o.kind);
    expect(kinds.filter((k) => k === 'route_500')).toHaveLength(cap);
    expect(kinds.filter((k) => k === 'route_500_suppressed')).toHaveLength(1);
    const [db, o] = alert.mock.calls.find(([, x]) => x.kind === 'route_500_suppressed');
    expect(db).toBe(sink);
    expect(o.context.tenant).toEqual({ id: TENANT.id, slug: TENANT.slug });
    for (const [d] of alert.mock.calls) expect(d).toBe(sink);
  });
});

test('a pool passed the old way is refused by both factories', () => {
  const pool = { query: async () => [[]] };
  expect(() => makeResponseObserver(pool)).toThrow(TypeError);
  expect(() => makeResponseObserver(pool)).toThrow(/no longer takes a pool/);
  expect(() => makeErrorMiddleware(pool)).toThrow(TypeError);
  expect(() => makeErrorMiddleware(pool)).toThrow(/no longer takes a pool/);
  expect(() => makeResponseObserver()).not.toThrow();
  expect(() => makeErrorMiddleware()).not.toThrow();
});
