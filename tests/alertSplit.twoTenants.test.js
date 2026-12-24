// tests/alertSplit.twoTenants.test.js
//
/**
 * Tenancy T8d-3 lane C — a 5xx met for a tenant that is not the implicit one:
 * what the platform sink is told, and where the text goes.
 *
 * The real lib/responseObserver.js and lib/errorMiddleware.js on a small
 * express app, the real lib/tenant.js registry holding TWO tenants (the
 * implicit one and `second-firm`, added through its test seam), the real
 * lib/platformDb.js about / raise. lib/alerting's alert() is a recorder and
 * each database handle is a named sentinel object: nothing reaches a database.
 *
 * WHAT IS LOCKED, for both emitters
 *   - tenant 2's 5xx: the platform sink gets ONE row of codes — kind, status,
 *     method, the route's own pattern, the tenant's id — and nothing a caller
 *     or a row could have written: not the body or stack, not the path or a
 *     path parameter, not the query string, not the user, not the tenant's
 *     slug. The row with the text goes to tenant 2's OWN handle, after it;
 *   - a path that matched no route is '(unmatched)' on the sink, and a
 *     router's mount point (which can hold a parameter's value) '(mounted)';
 *   - a request entered as nobody, while two tenants exist: codes on the
 *     sink, the text in no database — and in the process log, so it is not lost;
 *   - tenant 2's own database unavailable: the sink still hears, nothing
 *     throws, and the text is in the process log;
 *   - the implicit tenant's 5xx is what it was with one tenant: one row, with
 *     the text, on the sink, grouped `route_500:<routeKey>`;
 *   - the hourly cap is per tenant: one tenant's storm on a route spends
 *     neither the implicit tenant's budget for that route nor nobody's, and
 *     the implicit tenant's storm does not spend tenant 2's.
 *
 * Every name, path value and body below is invented.
 * Mutation-checked by jest exit code (T8d-3 lane C report).
 *
 * Run: npx jest tests/alertSplit.twoTenants.test.js
 */
'use strict';

jest.mock('../startup/db', () => ({ __pool: 'never used' }));
jest.mock('../lib/alerting', () => ({
  ...jest.requireActual('../lib/alerting'),
  alert: jest.fn(),
}));

const http = require('http');
const express = require('express');
const { alert } = require('../lib/alerting');
const tenant = require('../lib/tenant');
const makeResponseObserver = require('../lib/responseObserver');
const makeErrorMiddleware = require('../lib/errorMiddleware');

const ONE = tenant.implicit();
const TWO = tenant._test({ add: { id: 2, slug: 'second-firm' } });
const SINK = { __pool: 'platform' };
const OWN = { __pool: 'tenant 2' };
const REQ_DB = { __pool: 'req.db' };
let ownDown = false;
const getDb = jest.fn((t) => {
  if (ownDown) throw Object.assign(new Error('no database for tenant 2 (PLUM-ORCHARD)'), { code: 'TENANT_NO_DB' });
  if (t !== TWO) throw new Error('only tenant 2 is asked for here');
  return OWN;
});
const seams = { platformDb: () => SINK, getDb };

// What the sink must never hold: each of these reaches the request below.
const SECRETS = ['PLUM-ORCHARD', 'jane-roe-4411', 'quince-token', 'wren.tester', 'second-firm', 'mulberry-llc'];

let server;
let port;
let errSpy;

beforeAll((done) => {
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  const stamp = (req, _res, next) => {
    req.db = REQ_DB;
    if (req.query.t === '1') req.tenant = ONE;
    else if (req.query.t === '2') req.tenant = TWO;
    req.auth = { username: 'wren.tester' };
    next();
  };
  const app = express();
  app.use(stamp);
  // before the observer: errorMiddleware raises the alert itself
  app.get('/unobserved/:n', () => { throw new Error('boom PLUM-ORCHARD'); });
  app.get('/unobserved-storm', () => { throw new Error('boom PLUM-ORCHARD'); });
  app.use('/pre', () => { throw new Error('boom PLUM-ORCHARD'); });            // no route ever matches
  app.use(makeResponseObserver(seams));
  app.get('/observed/:n', (_req, res) => res.status(503).json({ error: 'row PLUM-ORCHARD' }));
  app.get('/observed-storm', (_req, res) => res.status(500).json({ error: 'row PLUM-ORCHARD' }));
  const mounted = express.Router({ mergeParams: true });
  mounted.get('/thing/:id', (_req, res) => res.status(500).json({ error: 'row PLUM-ORCHARD' }));
  app.use('/firm/:firm', mounted);
  app.use(makeErrorMiddleware(seams));
  server = app.listen(0, '127.0.0.1', () => { port = server.address().port; done(); });
});

afterAll((done) => { errSpy.mockRestore(); server.close(done); });
beforeEach(() => { alert.mockClear(); getDb.mockClear(); errSpy.mockClear(); ownDown = false; });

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

const clean = (o) => { for (const s of SECRETS) expect(JSON.stringify(o)).not.toContain(s); };

test('the registry holds two tenants, and the sentinels would be caught', () => {
  expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
  expect(() => clean({ a: 'x second-firm' })).toThrow();
});

describe.each([
  ['responseObserver', '/observed', 503, 'row PLUM-ORCHARD'],
  ['errorMiddleware', '/unobserved', 500, 'boom PLUM-ORCHARD'],
])('%s', (_name, base, status, text) => {
  const answered = status === 503 ? 503 : 500;

  test('tenant 2: codes on the sink, then the text on tenant 2\'s own handle', async () => {
    expect(await get(`${base}/jane-roe-4411?t=2&k=quince-token`)).toBe(answered);
    expect(alert).toHaveBeenCalledTimes(2);
    const [[db1, coded], [db2, full]] = alert.mock.calls;

    expect(db1).toBe(SINK);
    expect(coded).toEqual({
      source: 'app',
      kind: 'route_500',
      group_key: `route_500:t2:${base}/:n`,
      severity: 'error',
      title: `${answered} on GET ${base}/:n (tenant 2)`,
      message: `status ${status}; GET ${base}/:n; tenant 2. The text of the failure is in tenant 2's own alerts, not here.`,
      context: { method: 'GET', routeKey: `${base}/:n`, status, tenant: { id: 2 } },
    });
    clean(coded);

    expect(db2).toBe(OWN);
    expect(getDb.mock.calls).toEqual([[TWO]]);
    expect(errSpy).not.toHaveBeenCalled();             // written to its own database: not printed
    expect(full.kind).toBe('route_500');
    expect(full.group_key).toBe(`route_500:${base}/:n`);
    expect(full.title).toBe(`${answered} on GET ${base}/:n`);
    expect(full.message).toContain(text);
    expect(full.context).toEqual({
      method: 'GET',
      path: `${base}/jane-roe-4411?t=2&k=quince-token`,
      status,
      user: 'wren.tester',
      tenant: { id: 2, slug: 'second-firm' },
    });
  });

  test('tenant 2, its own database unavailable: the sink still gets the codes, nothing throws, the text is in the process log', async () => {
    ownDown = true;
    expect(await get(`${base}/jane-roe-4411?t=2`)).toBe(answered);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toBe(SINK);
    expect(alert.mock.calls[0][1].group_key).toBe(`route_500:t2:${base}/:n`);
    clean(alert.mock.calls[0][1]);
    const printed = errSpy.mock.calls.map((c) => c.join(' '));
    expect(printed).toHaveLength(2);
    expect(printed[0]).toBe("[platformDb] tenant 2's own route_500 alert could not be written: TENANT_NO_DB");
    expect(printed[1].startsWith(`[platformDb] route_500 (tenant 2): its text is in no database (its own database cannot be had) —\n${answered} on GET ${base}/:n\n`)).toBe(true);
    expect(printed[1]).toContain(text);
  });

  test('nobody\'s request, two tenants: codes on the sink, the text in no database — in the process log', async () => {
    expect(await get(`${base}/jane-roe-4411?k=quince-token`)).toBe(answered);
    expect(alert).toHaveBeenCalledTimes(1);
    const [db, coded] = alert.mock.calls[0];
    expect(db).toBe(SINK);
    expect(coded).toEqual({
      source: 'app',
      kind: 'route_500',
      group_key: `route_500:t-:${base}/:n`,
      severity: 'error',
      title: `${answered} on GET ${base}/:n (no tenant)`,
      message: `status ${status}; GET ${base}/:n; no tenant. The request was entered as no tenant: its text is not recorded.`,
      context: { method: 'GET', routeKey: `${base}/:n`, status, tenant: { id: null } },
    });
    expect(getDb).not.toHaveBeenCalled();
    const printed = errSpy.mock.calls.map((c) => c.join(' '));
    expect(printed).toHaveLength(1);
    expect(printed[0].startsWith(`[platformDb] route_500 (no tenant): its text is in no database (nobody to write it for) —\n${answered} on GET ${base}/:n\n`)).toBe(true);
    expect(printed[0]).toContain(text);
  });

  test('the implicit tenant, two tenants: one row with the text on the sink, as with one tenant', async () => {
    expect(await get(`${base}/jane-roe-4411?t=1`)).toBe(answered);
    expect(alert).toHaveBeenCalledTimes(1);
    const [db, full] = alert.mock.calls[0];
    expect(db).toBe(SINK);
    expect(full.group_key).toBe(`route_500:${base}/:n`);
    expect(full.title).toBe(`${answered} on GET ${base}/:n`);
    expect(full.message).toContain(text);
    expect(full.context).toEqual({
      method: 'GET', path: `${base}/jane-roe-4411?t=1`, status, user: 'wren.tester', tenant: { id: 1, slug: ONE.slug },
    });
    expect(getDb).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();             // nothing new in the process log for the implicit tenant
  });

  test('the hourly cap is one per tenant and route', async () => {
    const cap = makeErrorMiddleware.STORM_CAP;
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThan(50);
    const route = `${base}-storm`;

    // tenant 2 exhausts its budget: cap alerts, one announcement, then silence — on both handles
    for (let i = 0; i < cap + 3; i += 1) expect(await get(`${route}?t=2`)).toBe(500);
    const onSink = alert.mock.calls.filter(([d]) => d === SINK).map(([, o]) => o);
    const onOwn = alert.mock.calls.filter(([d]) => d === OWN).map(([, o]) => o);
    expect(alert.mock.calls).toHaveLength(2 * (cap + 1));
    expect(onSink.map((o) => o.kind)).toEqual([...Array(cap).fill('route_500'), 'route_500_suppressed']);
    expect(onOwn.map((o) => o.kind)).toEqual([...Array(cap).fill('route_500'), 'route_500_suppressed']);
    expect(onSink[cap]).toEqual({
      source: 'app',
      kind: 'route_500_suppressed',
      group_key: `route_500:t2:${route}`,
      severity: 'error',
      title: `500s on GET ${route} suppressed (tenant 2)`,
      message: 'further 500s on this route suppressed this hour (per-instance cap)',
      context: { method: 'GET', routeKey: route, cap, tenant: { id: 2 } },
    });
    for (const o of onSink) clean(o);
    expect(onOwn[cap].group_key).toBe(`route_500:${route}`);
    expect(onOwn[cap].context.tenant).toEqual({ id: 2, slug: 'second-firm' });

    // …which spent neither the implicit tenant's budget for the same route nor nobody's
    alert.mockClear();
    expect(await get(`${route}?t=1`)).toBe(500);
    expect(alert.mock.calls.map(([d, o]) => [d, o.kind, o.group_key])).toEqual([[SINK, 'route_500', `route_500:${route}`]]);
    alert.mockClear();
    expect(await get(route)).toBe(500);
    expect(alert.mock.calls.map(([d, o]) => [d, o.kind, o.group_key])).toEqual([[SINK, 'route_500', `route_500:t-:${route}`]]);
  });
});

test('the implicit tenant\'s storm does not spend tenant 2\'s budget (and its key is the bare routeKey)', async () => {
  const cap = makeErrorMiddleware.STORM_CAP;
  // the bare-routeKey budget the implicit tenant uses, spent directly
  for (let i = 0; i < cap + 2; i += 1) makeErrorMiddleware.stormCheck('/observed/:n');
  expect(await get('/observed/7?t=1')).toBe(503);
  expect(alert).not.toHaveBeenCalled();                     // silent: that budget is the implicit tenant's
  expect(await get('/observed/7?t=2')).toBe(503);
  expect(alert.mock.calls.map(([d, o]) => [d, o.kind])).toEqual([[SINK, 'route_500'], [OWN, 'route_500']]);
});

test('tenant 2, a path that matched no route: "(unmatched)" on the sink, never the path', async () => {
  expect(await get('/pre/mulberry-llc/jane-roe-4411?t=2&k=quince-token')).toBe(500);
  expect(alert).toHaveBeenCalledTimes(2);
  const [[db1, coded], [db2, full]] = alert.mock.calls;
  expect(db1).toBe(SINK);
  expect(coded.group_key).toBe('route_500:t2:(unmatched)');
  expect(coded.title).toBe('500 on GET (unmatched) (tenant 2)');
  expect(coded.context).toEqual({ method: 'GET', routeKey: '(unmatched)', status: 500, tenant: { id: 2 } });
  clean(coded);
  expect(db2).toBe(OWN);
  expect(full.context.path).toBe('/pre/mulberry-llc/jane-roe-4411?t=2&k=quince-token');
});

test('tenant 2, a storm on a path that matched no route: the cap\'s announcement on the sink quotes no path either', async () => {
  const cap = makeErrorMiddleware.STORM_CAP;
  for (let i = 0; i < cap + 1; i += 1) expect(await get('/pre/mulberry-llc/jane-roe-4411?t=2')).toBe(500);
  const onSink = alert.mock.calls.filter(([d]) => d === SINK).map(([, o]) => o);
  const announced = onSink.filter((o) => o.kind === 'route_500_suppressed');
  expect(announced).toHaveLength(1);
  expect(announced[0].title).toBe('500s on GET (unmatched) suppressed (tenant 2)');
  expect(announced[0].group_key).toBe('route_500:t2:(unmatched)');
  for (const o of onSink) clean(o);
});

test('tenant 2, a route under a mounted router: the mount point is "(mounted)", never its value', async () => {
  expect(await get('/firm/mulberry-llc/thing/44?t=2')).toBe(500);
  expect(alert).toHaveBeenCalledTimes(2);
  const [[db1, coded], [db2, full]] = alert.mock.calls;
  expect(db1).toBe(SINK);
  expect(coded.group_key).toBe('route_500:t2:(mounted)/thing/:id');
  expect(coded.context.routeKey).toBe('(mounted)/thing/:id');
  clean(coded);
  expect(db2).toBe(OWN);
  expect(full.group_key).toBe('route_500:/firm/mulberry-llc/thing/:id');
});

describe('routeCode', () => {
  const { routeCode } = makeErrorMiddleware;
  test('a matched route\'s pattern; "(unmatched)" for anything else; bounded', () => {
    expect(routeCode({ route: { path: '/api/cases/:id' } })).toBe('/api/cases/:id');
    expect(routeCode({ route: { path: '/x' }, baseUrl: '/api/mulberry-llc' })).toBe('(mounted)/x');
    expect(routeCode({ path: '/pre/mulberry-llc', originalUrl: '/pre/mulberry-llc' })).toBe('(unmatched)');
    expect(routeCode({ route: { path: ['/a', '/b'] } })).toBe('(unmatched)');     // an array of patterns is not a string to quote
    expect(routeCode({ route: { path: /re/ } })).toBe('(unmatched)');
    expect(routeCode({ route: { path: '' } })).toBe('(unmatched)');
    expect(routeCode({ route: { path: `/${'a'.repeat(400)}` } })).toHaveLength(200);
  });
});
