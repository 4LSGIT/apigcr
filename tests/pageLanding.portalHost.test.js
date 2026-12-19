// tests/pageLanding.portalHost.test.js
//
/**
 * Hosts-routes S4d — a PORTAL host (a `hosts` row with role 'portal') serves
 * the client portal and nothing else (routes/pageLanding.js, the portal
 * branch).
 *
 * WHY: the portal keeps its login token in localStorage, so its origin must
 * carry only our portal code. Before S4d a role 'portal' row was not read:
 * the host was unknown, and in modes off / accept the WHOLE staff app
 * answered on it.
 *
 * HOW: the real front-door gate and the real pageHostMiddleware, mounted in
 * server.js order over real sockets (raw http.request — a path is sent as
 * written, never normalized by a client), with a stand-in app behind them
 * that answers a MARKER for any path that reaches next(). So "the marker" is
 * "the app would have answered". A second server puts the real
 * express.static over public/ behind the gate, to show what the allowlist
 * really serves and what a traversal attempt gets.
 *
 * The db handed to the middleware counts its queries: a portal request makes
 * none (no page, no address, no brand read).
 *
 * Mutation-checked (S4d-1 report).
 */
'use strict';

const express = require('express');
const http = require('http');
const path = require('path');

const firmConfig = require('../lib/firmConfig');
const frontDoor = require('../lib/frontDoor');
const publicHosts = require('../lib/publicHosts');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');

const FIRM_SITE = 'https://firm-site.example';
const SECRET = 'test-front-door-secret-PORTAL';
const H = frontDoor.HEADER;
const MARKER = 'APP_MARKER';

const PORTAL = 'portal.vmc.example';          // brand 7's portal host
const FIRM_PORTAL = 'portal.firm.example';    // the firm's own: no brand
const LONELY_PORTAL = 'portal.lonely.example'; // brand 9: no public host of its own
const HOSTS = [
  { id: 1, hostname: 'firm.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
  { id: 2, hostname: 'vmc.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
  { id: 3, hostname: PORTAL, role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: 7 },
  { id: 4, hostname: FIRM_PORTAL, role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: null },
  { id: 5, hostname: LONELY_PORTAL, role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: 9 },
  { id: 6, hostname: 'staff.example', role: 'app', is_primary: 0, redirect_to_primary: 0, brand_id: null },
];
const PORTAL_ONLY = HOSTS.filter((r) => r.role !== 'public');

let SETTINGS = {};
const settingsDb = {
  query: jest.fn(async (sql, params) => {
    if (/FROM app_settings WHERE `key` IN/.test(sql)) {
      return [params[0].filter((k) => SETTINGS[k] !== undefined).map((k) => ({ key: k, value: SETTINGS[k] }))];
    }
    throw new Error('unexpected statement: ' + sql);
  }),
};
async function settings(rows = {}) {
  SETTINGS = { app_url: 'https://app.example', front_door_secret: SECRET, ...rows };
  await firmConfig.prime();
}

// The middleware's db: every statement is counted; none is expected on a portal request.
const db = { query: jest.fn(async () => [[]]) };

let server, port, staticServer, staticPort, errSpy, logSpy;
const pageLanding = require('../routes/pageLanding');

function build({ withStatic }) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(frontDoor.middleware({ loopback: () => false, readyWaitMs: 300 }));
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use(pageLanding.pageHostMiddleware({ getDb: () => db, readyWaitMs: 300 }));
  if (withStatic) app.use(express.static(path.join(__dirname, '..', 'public')));
  // ANY path that got past the gate: the app would have answered it.
  app.use((req, res) => res.status(200).set('x-reached', 'app').type('text/plain').send(`${MARKER} ${req.method} ${req.originalUrl}`));
  return app;
}

beforeAll(async () => {
  delete process.env.FRONT_DOOR_MODE;
  delete process.env.FRONT_DOOR_SECRET;
  delete process.env.LANDING_REDIRECT;
  process.env.FIRM_URL = FIRM_SITE;
  firmConfig._test({ db: settingsDb, resetCache: true });
  require('../services/hostRouteService')._reset();
  await new Promise((done) => { server = build({ withStatic: false }).listen(0, '127.0.0.1', () => { port = server.address().port; done(); }); });
  await new Promise((done) => { staticServer = build({ withStatic: true }).listen(0, '127.0.0.1', () => { staticPort = staticServer.address().port; done(); }); });
});
afterAll(async () => {
  delete process.env.FIRM_URL;
  firmConfig._test({ db: null, resetCache: true });
  resetPublicHosts();
  for (const s of [server, staticServer]) {
    if (s.closeAllConnections) s.closeAllConnections();
    await new Promise((done) => s.close(done));
  }
});
beforeEach(async () => {
  seedPublicHosts(HOSTS);
  frontDoor._test({ reset: true });
  await settings({});
  db.query.mockClear();
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { errSpy.mockRestore(); logSpy.mockRestore(); });

/** One request, the path exactly as written, the Host we choose. Bounded at 5 s. */
function call(host, p, { method = 'GET', headers = {}, body, to = port } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: to, path: p, method, headers: { host, ...headers }, timeout: 5000, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const reached = (r, method, url) => {
  expect([r.status, r.headers['x-reached']]).toEqual([200, 'app']);
  if (method !== 'HEAD') expect(r.text).toBe(`${MARKER} ${method} ${url}`);
};
const notFound = (r, method = 'GET') => {
  expect([r.status, r.headers['cache-control'], r.headers['x-reached'], r.headers.location]).toEqual([404, 'no-store', undefined, undefined]);
  expect(r.headers['content-type']).toMatch(/^text\/plain/);
  if (method !== 'HEAD') expect(r.text).toBe('Not Found');
  expect(r.text).not.toContain(MARKER);
};
const movedTo = (r, location) => {
  expect([r.status, r.headers.location, r.headers['cache-control'], r.headers['x-reached']]).toEqual([302, location, 'no-store', undefined]);
  expect(r.text).not.toContain(MARKER);
};

// ─────────────────────────────────────────────────────────────────────────
describe('on a portal host, only the portal answers', () => {
  const ALLOWED = [
    ['GET', '/portal'], ['HEAD', '/portal'], ['GET', '/portal/'], ['HEAD', '/portal/'],
    ['GET', '/portal/index.html'], ['GET', '/portal/login.html'], ['HEAD', '/portal/login.html'], ['GET', '/portal/home.html'],
    ['GET', '/portal/cases.html'], ['GET', '/portal/case.html?id=12'], ['GET', '/portal/docs.html?id=12'], ['GET', '/portal/callback.html'],
    ['GET', '/portal/portal.js'], ['GET', '/portal/a-b_c.9.css'],
    ['GET', '/api/portal/branding'], ['HEAD', '/api/portal/branding'], ['GET', '/api/portal/me'], ['GET', '/api/portal/home'],
    ['GET', '/api/portal/cases'], ['GET', '/api/portal/cases/12'], ['GET', '/api/portal/cases/12/docs?x=1'],
    ['POST', '/api/portal/request-pin'], ['POST', '/api/portal/verify-pin'], ['POST', '/api/portal/logout'],
    ['POST', '/api/portal/cases/12/docs/upload-link'], ['POST', '/api/portal/callback/cancel'], ['GET', '/api/portal/'],
    ['GET', '/favicon.ico'], ['HEAD', '/favicon.ico'],
  ];
  test.each(ALLOWED)('%s %s reaches the app\'s own handlers', async (method, p) => {
    reached(await call(PORTAL, p, { method }), method, p);
    reached(await call(FIRM_PORTAL, p, { method }), method, p);      // a portal host without a brand is a portal host
    expect(db.query).not.toHaveBeenCalled();
  });

  const REFUSED = [
    // the staff app
    '/login', '/login.html', '/index.html', '/scripts.js', '/style.css', '/theme.css', '/case.html', '/contact.html', '/admin', '/js/yc-sync.js',
    '/api/login', '/api/version', '/api/firm-data', '/api/readonly/sql', '/api/readonly/whoami', '/api/readonly/front-door', '/mcp',
    // the portal's STAFF neighbours, and names that only begin like the prefix
    '/api/portal-access-admin/x', '/api/portal-access-admin', '/api/portal-cards-admin/x', '/api/portal-cards-admin',
    '/api/portalx', '/api/portalx/y', '/api/portal', '/api/Portal/me', '/API/portal/me', '/api//portal/me', '//api/portal/me',
    // out of public/portal
    '/portal/../index.html', '/portal/%2e%2e/index.html', '/portal/..%2findex.html', '/portal/..%2Findex.html', '/portal/%2e%2e%2findex.html',
    '/portal/..', '/portal/../', '/portal/..\\index.html', '/portal/%5c..%5cindex.html', '/portal/a/b', '/portal/a/', '/portal//login.html',
    '/portal/.env', '/portal/.hidden.html', '/portal/a..b.html', '/portal/login.html/', '/portal/login.html%00', '/portal/' + 'a'.repeat(101),
    '/portalx', '/portal.html', '/Portal/login.html', '/x/portal/login.html',
    '/api/portal/../login', '/api/portal/../../login', '/api/portal/..', '/api/portal/x/../../readonly/sql',
    // the public surface that is not a migrated navigation, and everything else
    '/api/book/x/config', '/api/m/tok', '/api/manage-config', '/api/ext/x', '/forms/render.html', '/mypage', '/hooks/x', '/process-jobs', '/favicon.ico/x', '/favicon.png',
  ];
  test.each(REFUSED)('GET %s: 404, never the app', async (p) => {
    notFound(await call(PORTAL, p));
    notFound(await call(FIRM_PORTAL, p));
    notFound(await call(PORTAL, p, { method: 'HEAD' }), 'HEAD');
    expect(db.query).not.toHaveBeenCalled();
  });

  test.each([
    ['PUT', '/portal/login.html'], ['DELETE', '/portal/login.html'], ['POST', '/portal/login.html'], ['PATCH', '/portal/portal.js'], ['OPTIONS', '/portal/'],
    ['POST', '/portal'], ['POST', '/portal/'],
    ['PUT', '/api/portal/me'], ['DELETE', '/api/portal/cases/12'], ['PATCH', '/api/portal/me'], ['OPTIONS', '/api/portal/me'],
    ['POST', '/favicon.ico'], ['POST', '/'], ['PUT', '/'], ['DELETE', '/'],
    ['POST', '/login'], ['POST', '/api/login'], ['POST', '/api/readonly/sql'], ['POST', '/api/portal-access-admin/x'], ['POST', '/api/portal-cards-admin/x'],
    ['POST', '/r/payment'], ['POST', '/p/x'], ['PUT', '/r/payment'], ['POST', '/api/portal/../login'],
  ])('%s %s: 404, never the app', async (method, p) => {
    notFound(await call(PORTAL, p, { method }));
    expect(db.query).not.toHaveBeenCalled();
  });

  test('a body does not change the answer', async () => {
    notFound(await call(PORTAL, '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"username":"a","password":"b"}' }));
    const ok = await call(PORTAL, '/api/portal/request-pin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"identifier":"a@b.example"}' });
    reached(ok, 'POST', '/api/portal/request-pin');
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('the two redirects', () => {
  test('/ goes to /portal/ — GET and HEAD, no-store, the query left behind', async () => {
    movedTo(await call(PORTAL, '/'), '/portal/');
    movedTo(await call(PORTAL, '/', { method: 'HEAD' }), '/portal/');
    movedTo(await call(PORTAL, '/?next=https://evil.example'), '/portal/');
    movedTo(await call(FIRM_PORTAL, '/'), '/portal/');
  });

  test.each([
    '/r/payment', '/r/payment?c=12&x=%2F', '/p/offer', '/p', '/f/intake_form?case_id=9', '/b/consult', '/book/consult', '/m/sometoken', '/v/welcome',
    '/forms/render.html?ext=1&form=x',
  ])('a migrated public path (%s) goes to the same URL on the brand\'s primary public host', async (p) => {
    movedTo(await call(PORTAL, p), 'https://vmc.example' + p);
    movedTo(await call(PORTAL, p, { method: 'HEAD' }), 'https://vmc.example' + p);
    expect(db.query).not.toHaveBeenCalled();
  });

  test('the firm\'s own portal host, and a brand with no public host: the firm\'s primary', async () => {
    movedTo(await call(FIRM_PORTAL, '/r/payment?a=1'), 'https://firm.example/r/payment?a=1');
    movedTo(await call(LONELY_PORTAL, '/r/payment?a=1'), 'https://firm.example/r/payment?a=1');
  });

  test('it does not wait for landing_redirect: there is nothing else a portal host could do with the path', async () => {
    await settings({ landing_redirect: '0' });
    movedTo(await call(PORTAL, '/r/payment'), 'https://vmc.example/r/payment');
  });

  test('a brand whose public host is gone: the firm\'s; no public host at all: 404', async () => {
    seedPublicHosts(HOSTS.filter((r) => r.hostname !== 'vmc.example'));
    movedTo(await call(PORTAL, '/r/payment'), 'https://firm.example/r/payment');
    seedPublicHosts(PORTAL_ONLY);
    for (const p of ['/p/x', '/r/payment', '/b/consult', '/m/tok']) notFound(await call(PORTAL, p));
    movedTo(await call(PORTAL, '/'), '/portal/');                  // the portal itself needs no public host
    reached(await call(PORTAL, '/portal/login.html'), 'GET', '/portal/login.html');
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('which requests are portal requests', () => {
  describe('mode off: ANY host candidate naming a portal host — a header can only restrict', () => {
    test.each([
      ['the raw Host', PORTAL, {}],
      ['the raw Host, upper case with a port', 'PORTAL.VMC.example:443', {}],
      ['Host = the app host, x-original-host = a portal host', 'app.example', { 'x-original-host': PORTAL }],
      ['Host = a portal host, x-original-host = the app host', PORTAL, { 'x-original-host': 'app.example' }],
      ['Host = a portal host, x-forwarded-host = the app host', PORTAL, { 'x-forwarded-host': 'app.example' }],
      ['Host = the app host, x-forwarded-host = a portal host', 'app.example', { 'x-forwarded-host': PORTAL + ', app.example' }],
      ['Host = a portal host, x-original-host = an unknown host', PORTAL, { 'x-original-host': 'nobody.example' }],
      ['Host = a portal host, and an x-original-host that reads as no host at all', PORTAL, { 'x-original-host': ':80' }],
    ])('%s', async (_n, host, headers) => {
      for (const p of ['/login', '/index.html', '/api/login', '/api/portal-access-admin/x']) notFound(await call(host, p, { headers }));
      reached(await call(host, '/portal/login.html', { headers }), 'GET', '/portal/login.html');
      movedTo(await call(host, '/', { headers }), '/portal/');
    });

    test('a correct secret earns nothing in mode off: the diagnostic route stays shut', async () => {
      notFound(await call(PORTAL, '/api/readonly/front-door', { headers: { [H]: SECRET } }));
    });

    test('a request naming BOTH a portal host and a landing host gets neither surface: 404, in either order', async () => {
      for (const [hostHdr, xoh] of [[PORTAL, 'firm.example'], ['firm.example', PORTAL]]) {
        for (const p of ['/login', '/portal/login.html', '/api/portal/me', '/p/x', '/f/abc', '/']) {
          const r = await call(hostHdr, p, { headers: { 'x-original-host': xoh } });
          expect([hostHdr, p, r.status, r.headers['x-reached']]).toEqual([hostHdr, p, 404, undefined]);
        }
      }
    });
  });

  describe('mode accept: the one true host', () => {
    beforeEach(() => settings({ front_door_mode: 'accept' }));
    const door = { [H]: SECRET };

    test('direct, raw Host = a portal host: a portal request', async () => {
      notFound(await call(PORTAL, '/login'));
      reached(await call(PORTAL, '/api/portal/me'), 'GET', '/api/portal/me');
    });
    test('through the front door for a portal host: a portal request; the diagnostic route answers, exact path only', async () => {
      const h = { 'x-original-host': PORTAL, ...door };
      notFound(await call('svc-1.run.app', '/login', { headers: h }));
      reached(await call('svc-1.run.app', '/portal/home.html', { headers: h }), 'GET', '/portal/home.html');
      for (const method of ['GET', 'HEAD', 'POST']) reached(await call('svc-1.run.app', '/api/readonly/front-door', { method, headers: h }), method, '/api/readonly/front-door');
      reached(await call('svc-1.run.app', '/api/readonly/front-door?x=1', { headers: h }), 'GET', '/api/readonly/front-door?x=1');
      for (const p of ['/api/readonly/front-door/', '/api/readonly/front-door/x', '/api/readonly/sql', '/api/readonly/whoami']) notFound(await call('svc-1.run.app', p, { headers: h }));
      notFound(await call('svc-1.run.app', '/api/readonly/front-door', { method: 'PUT', headers: h }));
    });
    test('the diagnostic route NOT from the front door: 404', async () => {
      notFound(await call(PORTAL, '/api/readonly/front-door'));
      notFound(await call(PORTAL, '/api/readonly/front-door', { headers: { [H]: SECRET + 'x' } }));
      notFound(await call(PORTAL, '/api/readonly/front-door', { method: 'POST' }));
    });
    test('a client-sent x-original-host is not read: it neither makes nor unmakes a portal request', async () => {
      reached(await call('app.example', '/login', { headers: { 'x-original-host': PORTAL } }), 'GET', '/login');
      notFound(await call(PORTAL, '/login', { headers: { 'x-original-host': 'app.example', 'x-forwarded-host': 'app.example' } }));
    });
  });

  describe('mode enforce', () => {
    beforeEach(() => settings({ front_door_mode: 'enforce' }));
    test('through the front door a portal host is served its portal (not 421) and nothing else; an unknown host is still 421', async () => {
      const h = { 'x-original-host': PORTAL, [H]: SECRET };
      reached(await call('svc-1.run.app', '/portal/login.html', { headers: h }), 'GET', '/portal/login.html');
      notFound(await call('svc-1.run.app', '/login', { headers: h }));
      const unknown = await call('svc-1.run.app', '/portal/login.html', { headers: { 'x-original-host': 'portal.nobody.example', [H]: SECRET } });
      expect([unknown.status, unknown.text]).toEqual([421, 'Misdirected Request']);
    });
  });

  test('a portal row that is gone is an unknown host again (mode off: the app, as before S4d)', async () => {
    seedPublicHosts(HOSTS.filter((r) => r.role !== 'portal'));
    reached(await call(PORTAL, '/login'), 'GET', '/login');
  });

  test('a cold instance: the request waits (bounded) for the host list instead of serving the app on a portal host', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const hostsDb = { query: jest.fn(() => gate.then(() => [HOSTS])) };
    publicHosts._test({ db: hostsDb, resetCache: true });
    const pending = call(PORTAL, '/login');
    const hostless = call(PORTAL, '/login', { headers: { 'x-original-host': ':80' } });
    setTimeout(release, 50);
    notFound(await pending);
    notFound(await hostless);
    expect(hostsDb.query).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('an error inside the middleware on a portal request: 404, never the app', () => {
  test.each([
    ['in the branch itself (the brand of the host)', 'brandOfHost', '/r/payment'],
    ['in the branch itself (the brand\'s primary host)', 'primaryFor', '/r/payment'],
    ['before the branch (the host list)', 'redirectsToPrimary', '/login'],
    ['before the branch, on an allowed path', 'primaryOfGroup', '/portal/login.html'],
  ])('%s', async (_n, fn, p) => {
    const spy = jest.spyOn(publicHosts, fn).mockImplementation(() => { throw new Error('hosts-boom'); });
    try {
      notFound(await call(PORTAL, p));
      notFound(await call('app.example', p, { headers: { 'x-original-host': PORTAL } }));
      expect(errSpy.mock.calls.join(' ')).toMatch(/host middleware error.*hosts-boom/);
    } finally { spy.mockRestore(); }
  });

  test('the same error on the app host still falls through (the app is never taken down), on a public host it is the dead end', async () => {
    const spy = jest.spyOn(publicHosts, 'redirectsToPrimary').mockImplementation(() => { throw new Error('hosts-boom'); });
    try {
      reached(await call('app.example', '/login'), 'GET', '/login');
      const pub = await call('firm.example', '/login');
      expect([pub.status, pub.headers.location]).toEqual([302, FIRM_SITE]);
    } finally { spy.mockRestore(); }
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('the other hosts are as they were', () => {
  test('a public host: its own allowlist and dead ends — the portal is not on it', async () => {
    for (const p of ['/login', '/portal/login.html', '/portal/', '/api/portal/branding', '/api/portal/me']) {
      const r = await call('firm.example', p);
      expect([p, r.status, r.headers.location, r.headers['x-reached']]).toEqual([p, 302, FIRM_SITE, undefined]);
    }
    reached(await call('firm.example', '/r/payment'), 'GET', '/r/payment');
    reached(await call('vmc.example', '/api/manage-config'), 'GET', '/api/manage-config');
  });

  test('the app host (the setting and an app row) and an unknown host: everything reaches the app, the portal included', async () => {
    for (const host of ['app.example', 'staff.example', 'nobody.example']) {
      for (const p of ['/', '/login', '/index.html', '/api/login', '/portal/login.html', '/api/portal/me', '/api/portal-access-admin/x', '/r/payment', '/p/x']) {
        reached(await call(host, p), 'GET', p);
      }
      reached(await call(host, '/api/login', { method: 'POST' }), 'POST', '/api/login');
      reached(await call(host, '/api/anything', { method: 'PUT' }), 'PUT', '/api/anything');
    }
  });

  test('the app host still sends the migrated paths to the firm\'s primary when landing_redirect is on — never a portal host\'s brand', async () => {
    await settings({ landing_redirect: '1' });
    movedTo(await call('app.example', '/p/offer?a=1'), 'https://firm.example/p/offer?a=1');
    reached(await call('app.example', '/r/payment'), 'GET', '/r/payment');   // a short link answers in place there
    reached(await call('app.example', '/login'), 'GET', '/login');
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('with the real static files behind the gate', () => {
  const real = (host, p, opts = {}) => call(host, p, { ...opts, to: staticPort });

  test('the portal\'s own files are served on a portal host', async () => {
    const index = await real(PORTAL, '/portal/');
    expect(index.status).toBe(200);
    expect(index.text).toContain("'/portal/login.html'");
    const js = await real(PORTAL, '/portal/portal.js');
    expect([js.status, /javascript/.test(js.headers['content-type'])]).toEqual([200, true]);
    expect(js.text).toContain('/api/portal/branding');
    for (const f of ['login', 'home', 'cases', 'case', 'docs', 'callback']) {
      const r = await real(PORTAL, `/portal/${f}.html`);
      expect([f, r.status, /text\/html/.test(r.headers['content-type'])]).toEqual([f, 200, true]);
      expect(r.text).toContain('portal.js');
    }
    const bare = await real(PORTAL, '/portal');
    expect([bare.status, bare.headers.location]).toEqual([301, '/portal/']);
  });

  test.each([
    '/index.html', '/login.html', '/scripts.js', '/style.css', '/case.html', '/portal/../index.html', '/portal/%2e%2e/index.html',
    '/portal/..%2findex.html', '/portal/..%2fscripts.js', '/portal/%2e%2e%2findex.html', '/portal/..%5cindex.html',
    '/api/portal/..%2f..%2findex.html', '/api/portal/%2e%2e/%2e%2e/index.html', '/api/portal/..%2F..%2Fscripts.js', '/api/portal/..%5c..%5cindex.html',
    '/api/portal/%2e%2e%2f%2e%2e%2fportal/login.html', '/api/portal//index.html', '/api/portal/x/..%2f..%2f..%2findex.html',
  ])('%s is not served there: 404', async (p) => {
    const r = await real(PORTAL, p);
    notFound(r);
  });

  test('the staff shell IS what those paths serve on the app host (the files exist — the gate is what refuses them)', async () => {
    for (const p of ['/index.html', '/scripts.js', '/style.css', '/case.html']) {
      const r = await real('app.example', p);
      expect([p, r.status, r.headers['x-reached']]).toEqual([p, 200, undefined]);
      expect(r.text.length).toBeGreaterThan(500);
    }
  });
});
