// tests/frontDoor.tenants.test.js
//
// The front door with TWO tenants in the registry (tenancy T3).
//
// The gate (lib/frontDoor.js) runs before any tenant is decided — it is what
// settles the host a tenant is decided FROM — so its settings and its host
// list are PLATFORM reads, named explicitly: firmConfig.platformCfg() and
// publicHosts.forTenant(tenant.implicit()). kindOfHost knows the implicit
// tenant's hosts only, so a host that is in another tenant's OWN `hosts`
// table and in no tenant_hosts row of the registry (the second tenant here
// is added through the test seam: no load, no registry name) is refused
// exactly as an unknown host is: 421, in accept and enforce alike. That is
// the closed direction, and this suite pins it. Names the registry DOES give
// another tenant are tests/tenantEntry.test.js (T8c).
//
// What would be wrong, and is caught here: a gate that read through the
// ambient readers. Mounted where server.js mounts it there is no ambient, so
// with two tenants every such read throws NO_TENANT — and the gate's own
// catch turns a throw into "served" in accept and 503 in enforce. Called
// inside another tenant's context, it would judge by that tenant's hosts and
// that tenant's mode.
//
// The app below is assembled in server.js order (trust proxy → the gate → the
// tenant → a probe). Requests go out through node's http module: fetch cannot
// set the Host header. Every wait is bounded (5 s per request; nothing polls).
// Settings and hosts come from fake handles through the real caches; no pool
// module is loaded. The secrets are fixtures; `.test` names are made up.
'use strict';

const http = require('http');
const express = require('express');

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');
const frontDoor = require('../lib/frontDoor');

const SECRET = 'test-front-door-secret-AAAA';
const SECRET_TWO = 'test-front-door-secret-CCCC';
const H = frontDoor.HEADER;

const ONE = tenant.implicit();
const TWO = tenant._test({ add: { id: 2, slug: 'tenant-two' } });

const HOST_ONLY_TWO = 'pages.tenant-two.test';
const APP_ONLY_TWO = 'app.tenant-two.test';

const ROWS_ONE = [
  { id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: '4lsg.yisracase.com', role: 'app', is_primary: 1, redirect_to_primary: 0 },
];
const ROWS_TWO = [
  { id: 1, hostname: HOST_ONLY_TWO, role: 'public', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: APP_ONLY_TWO, role: 'app', is_primary: 1, redirect_to_primary: 0 },
  { id: 3, hostname: 'portal.tenant-two.test', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: 3 },
];

function settingsDb(get) {
  return {
    query: jest.fn(async (sql, params) => {
      if (/FROM app_settings WHERE `key` IN/.test(sql)) {
        const rows = get();
        return [params[0].filter((k) => rows[k] !== undefined).map((k) => ({ key: k, value: rows[k] }))];
      }
      throw new Error('unexpected statement: ' + sql);
    }),
  };
}
let SETTINGS_ONE = {};
// Tenant two's own rows say the opposite of everything: were the gate to read
// them, the mode would be off and a different secret would open the door.
const SETTINGS_TWO = { app_url: `https://${APP_ONLY_TWO}`, front_door_mode: 'off', front_door_secret: SECRET_TWO };
const dbOne = settingsDb(() => SETTINGS_ONE);
const dbTwo = settingsDb(() => SETTINGS_TWO);

async function mode(word) {
  SETTINGS_ONE = { app_url: 'https://app.4lsg.com', front_door_mode: word, front_door_secret: SECRET };
  await firmConfig.prime(ONE);
}
function seedHosts({ one = ROWS_ONE, two = ROWS_TWO } = {}) {
  publicHosts._test({ db: null, resetCache: true });
  if (one) publicHosts._test({ tenant: ONE, rows: one });
  // no rows for tenant one = its first load is still out (a handle that never
  // answers; the cache's own time limit is longer than any test here waits)
  else publicHosts._test({ tenant: ONE, db: { query: jest.fn(() => new Promise(() => {})) } });
  if (two) publicHosts._test({ tenant: TWO, rows: two });
}

let server, port, reached, errSpy, logSpy;

beforeAll((done) => {
  delete process.env.FRONT_DOOR_MODE;
  delete process.env.FRONT_DOOR_SECRET;
  firmConfig._test({ db: dbOne, resetCache: true });
  firmConfig._test({ tenant: TWO, db: dbTwo });
  const app = express();
  app.set('trust proxy', 1);
  // every jest request arrives over loopback; here none "did"
  app.use(frontDoor.middleware({ loopback: () => false, readyWaitMs: 100 }));
  const enterTenant = frontDoor.tenantEntry({ loopback: () => false, readyWaitMs: 100 });
  app.use((req, res, next) => {
    enterTenant(req, res, (t) => { req.tenant = t; tenant.run(req.tenant, next); });
  });
  app.use((req, res) => {
    reached.push(req.path);
    res.json({ served: true, host: frontDoor.hostOf(req), fromDoor: frontDoor.isFromFrontDoor(req) });
  });
  // an error handler of our own: a throw that escaped the gate would show as THIS, not as express's 500 page
  app.use((err, req, res, next) => { res.status(599).json({ escaped: err.code || err.message }); });   // eslint-disable-line no-unused-vars
  server = app.listen(0, '127.0.0.1', () => { port = server.address().port; done(); });
});
afterAll((done) => {
  firmConfig._test({ db: null, resetCache: true });
  firmConfig._test({ tenant: TWO, db: null });
  publicHosts._test({ db: null, resetCache: true });
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(done);
});
beforeEach(async () => {
  reached = [];
  frontDoor._test({ reset: true });
  seedHosts();
  await firmConfig.prime(TWO);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { errSpy.mockRestore(); logSpy.mockRestore(); });

/** One request with the Host header we choose. Bounded at 5 s. */
function call(host, p, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET', headers: { host, ...headers }, timeout: 5000, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}
const door = { [H]: SECRET };
const viaDoor = (host, p = '/login') => call('svc-1.run.app', p, { 'x-original-host': host, ...door });
/** What matters of an answer, for "the same answer as". */
const shape = (r) => ({
  status: r.status, text: r.text, refused: r.headers[frontDoor.REFUSAL_HEADER],
  cache: r.headers['cache-control'], type: r.headers['content-type'],
});
const gateErrors = () => errSpy.mock.calls.map((c) => c.join(' ')).filter((l) => l.startsWith('[frontDoor]'));

test('the fixture is what it says: two registry tenants, each host list its own, and no ambient at the gate', () => {
  expect(tenant.all().map((t) => t.id)).toEqual([ONE.id, 2]);
  expect(publicHosts.forTenant(TWO).list()).toEqual([HOST_ONLY_TWO]);
  expect(publicHosts.forTenant(ONE).list()).toEqual(['4lsg.com']);
  expect(() => publicHosts.list()).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
  expect(() => firmConfig.cfg('app_url')).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
});

describe.each(['accept', 'enforce'])('mode %s', (word) => {
  beforeEach(() => mode(word));

  test.each([
    ['a public host', HOST_ONLY_TWO],
    ['an app host', APP_ONLY_TWO],
    ['a portal host', 'portal.tenant-two.test'],
  ])('from the front door, %s only tenant two holds: 421 — today\'s answer for an unknown host, to the byte', async (_label, host) => {
    const unknown = await viaDoor('nobody.example');
    const theirs = await viaDoor(host);
    expect(unknown.status).toBe(421);
    expect(unknown.headers[frontDoor.REFUSAL_HEADER]).toBe(frontDoor.REFUSAL_UNKNOWN_HOST);
    expect(unknown.text).toBe('Misdirected Request');
    expect(shape(theirs)).toEqual(shape(unknown));
    // nothing threw inside the gate, nothing escaped it, and no handler ran
    expect(gateErrors()).toEqual([]);
    expect(reached).toEqual([]);
  });

  test('…on every path, the machine paths included', async () => {
    for (const p of ['/', '/login', '/api/firm-data', '/process-jobs']) {
      expect((await viaDoor(HOST_ONLY_TWO, p)).status).toBe(421);
    }
    expect(gateErrors()).toEqual([]);
    expect(reached).toEqual([]);
  });

  test('from the front door, the implicit tenant\'s hosts are served as before: a public row, an app row, the app_url host', async () => {
    for (const host of ['4lsg.com', '4lsg.yisracase.com', 'app.4lsg.com']) {
      const r = await viaDoor(host);
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ served: true, host, fromDoor: true });
      expect(r.headers[frontDoor.REFUSAL_HEADER]).toBe(undefined);
    }
    expect(gateErrors()).toEqual([]);
  });

  test('tenant two\'s settings are not the gate\'s: its secret opens nothing, its app_url host is unknown, its "off" changes no mode', async () => {
    const r = await call('svc-1.run.app', '/login', { 'x-original-host': '4lsg.com', [H]: SECRET_TWO });
    if (word === 'enforce') {
      expect(r.status).toBe(403);
      expect(reached).toEqual([]);
    } else {
      // accept, with two tenants: a request that CLAIMS the door and does not prove it is not judged on its
      // raw Host (T8c) — 503 + Retry-After, entered as nobody. Without the header it is served, as ever.
      expect(r.status).toBe(503);
      expect(r.headers['retry-after']).toBe(String(frontDoor.RETRY_AFTER_S));
      expect(reached).toEqual([]);
      const plain = await call('svc-1.run.app', '/login', { 'x-original-host': '4lsg.com' });
      expect(plain.status).toBe(200);
      expect(plain.json).toEqual({ served: true, host: 'svc-1.run.app', fromDoor: false });
    }
    expect((await viaDoor(APP_ONLY_TWO)).status).toBe(421);
    expect(gateErrors()).toEqual([]);
  });

  test('the functions answer the same from INSIDE tenant two\'s context: the gate never follows the ambient', () => {
    const inTwo = (fn) => tenant.run(TWO, fn);
    const req = () => ({ headers: { [H]: SECRET, host: 'svc-1.run.app' }, hostname: 'svc-1.run.app', ip: '10.0.0.1', socket: { remoteAddress: '10.0.0.1' } });
    expect(inTwo(() => frontDoor.modeOf(req()))).toBe(word);
    expect(inTwo(() => frontDoor.isFromFrontDoor(req()))).toBe(true);
    expect(inTwo(() => frontDoor.kindOfHost(HOST_ONLY_TWO))).toBe('unknown');
    expect(inTwo(() => frontDoor.kindOfHost(APP_ONLY_TWO))).toBe('unknown');
    expect(inTwo(() => frontDoor.kindOfHost('portal.tenant-two.test'))).toBe('unknown');
    expect(inTwo(() => frontDoor.kindOfHost('4lsg.com'))).toBe('public');
    expect(inTwo(() => frontDoor.kindOfHost('4lsg.yisracase.com'))).toBe('app');
    expect(inTwo(() => frontDoor.kindOfHost('app.4lsg.com'))).toBe('app');
    // while the ordinary readers, in there, DO answer for tenant two
    expect(inTwo(() => publicHosts.list())).toEqual([HOST_ONLY_TWO]);
    expect(inTwo(() => firmConfig.cfg('app_url'))).toBe(`https://${APP_ONLY_TWO}`);
    expect(gateErrors()).toEqual([]);
  });
});

describe('whose host list the gate waits for and judges by', () => {
  test('accept, the implicit tenant\'s list not loaded, tenant two\'s loaded: the gate has NO list — it fails open, as it does today on a cold instance', async () => {
    await mode('accept');
    seedHosts({ one: null });
    publicHosts.forTenant(ONE).prime();
    expect(publicHosts.forTenant(ONE).isReady()).toBe(false);
    expect(publicHosts.forTenant(TWO).isReady()).toBe(true);
    const r = await viaDoor(HOST_ONLY_TWO);
    expect(r.status).toBe(200);
    expect(r.json.served).toBe(true);
    expect(gateErrors()).toEqual([]);
  });

  test('enforce, the same: closed — 421, and tenant two\'s loaded list does not vouch for its host', async () => {
    await mode('enforce');
    seedHosts({ one: null });
    publicHosts.forTenant(ONE).prime();
    const r = await viaDoor(HOST_ONLY_TWO);
    expect(r.status).toBe(421);
    expect(reached).toEqual([]);
    expect(gateErrors()).toEqual([]);
  });

  test('accept, the implicit tenant\'s list loaded, tenant two\'s not: the gate does not wait for anyone\'s list, and refuses tenant two\'s host', async () => {
    await mode('accept');
    seedHosts({ two: null });
    // No clock: the wait is ready() on a reader — record every ready() the gate asks for, on any tenant.
    const waited = [];
    const real = publicHosts.forTenant;
    const spy = jest.spyOn(publicHosts, 'forTenant').mockImplementation((t) => {
      const r = real(t);
      return { ...r, ready: () => { waited.push(t.id); return r.ready(); } };
    });
    try {
      const r = await viaDoor(HOST_ONLY_TWO);
      expect(r.status).toBe(421);
      expect((await viaDoor('4lsg.com')).status).toBe(200);
      expect(spy).toHaveBeenCalled();                       // the gate did go through the spied door…
      expect(spy.mock.calls.every(([t]) => t === ONE)).toBe(true);   // …for tenant one only
      expect(waited).toEqual([]);                           // …and waited on nobody
    } finally { spy.mockRestore(); }
  });

  test('…while a cold tenant-one list IS waited for — tenant one\'s, never tenant two\'s (the spy above can see a wait)', async () => {
    await mode('enforce');
    seedHosts({ one: null });
    publicHosts.forTenant(ONE).prime();
    const waited = [];
    const real = publicHosts.forTenant;
    const spy = jest.spyOn(publicHosts, 'forTenant').mockImplementation((t) => {
      const r = real(t);
      return { ...r, ready: () => { waited.push(t.id); return r.ready(); } };
    });
    try {
      expect((await viaDoor(HOST_ONLY_TWO)).status).toBe(421);
      expect(waited).toEqual([ONE.id]);
    } finally { spy.mockRestore(); }
  });
});

describe('mode off', () => {
  test('nothing is judged: every host is served, tenant two\'s included (the two-tenant chain proof runs in this mode)', async () => {
    await mode('off');
    for (const host of [HOST_ONLY_TWO, '4lsg.com', 'nobody.example']) {
      const r = await call(host, '/login', door);
      expect(r.status).toBe(200);
    }
    expect(gateErrors()).toEqual([]);
  });
});
