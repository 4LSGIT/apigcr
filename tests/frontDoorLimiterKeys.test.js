// tests/frontDoorLimiterKeys.test.js
//
// The four throttles that used to key on `req.ip` and now key on
// lib/rateLimiter.getClientIp (hosts-routes S4b1):
//   routes/api.hooks.js        express-rate-limit keyGenerator  `t<tenant id>:<slug>:<ip>`
//   routes/api.esign.js        express-rate-limit keyGenerator  `t<tenant id>:esign:<ip>`
//   routes/api.emailIngest.js  express-rate-limit keyGenerator  `t<tenant id>:<ip>`
//   (tenancy T4b: the three lead with the request's tenant through
//   lib/rateLimiter.tenantKey; with one tenant that is a constant `t1:` on
//   every key, so the buckets are the ones they were)
//   routes/ringcentral.js      alertOnce's hourly throttle      `<kind>|<ip>|<ua>`
//
// Two claims:
//   1. NOTHING CHANGED for a request that did not come through the front door
//      (production today, mode off): under `trust proxy 1` express's req.ip is
//      the last X-Forwarded-For element, which is what getClientIp answers.
//      Compared on a real express app over a socket, input by input — and the
//      ONE kind of input where they differ (a tab or a no-break space next to
//      the last element: String.trim strips both, express keeps both) is
//      pinned, not hidden.
//   2. Through the front door (accept + the secret) each key is the visitor's
//      address from x-yc-client-ip, and without the secret that header buys
//      nothing.
//
// express-rate-limit is wrapped, not replaced: the wrapper records the options
// each route passes and hands them to the real limiter, so the routes' own
// keyGenerator functions are what run here. The route modules are the modules
// under test and are not mocked; ringcentral's two services are (no SMS, no
// email). No database: firmConfig reads a fake pool, and no route under test
// is given req.db. Every wait is bounded (the http helper times out).
'use strict';

jest.mock('express-rate-limit', () => {
  const real = jest.requireActual('express-rate-limit');
  const made = [];
  const wrapped = (opts) => { made.push(opts); return real(opts); };
  Object.assign(wrapped, real);
  wrapped.rateLimit = wrapped;
  wrapped.default = wrapped;
  wrapped.__made = made;
  return wrapped;
});
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/phoneService', () => ({
  sendSms: jest.fn(async () => ({ ok: true })),
  sendMms: jest.fn(async () => ({ ok: true })),
}));

const http = require('http');
const express = require('express');
const rateLimit = require('express-rate-limit');

const firmConfig = require('../lib/firmConfig');
const frontDoor = require('../lib/frontDoor');
const rateLimiter = require('../lib/rateLimiter');
const emailService = require('../services/emailService');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');

const SECRET = 'test-front-door-secret-AAAA';
const H = frontDoor.HEADER;
const CIP = frontDoor.CLIENT_IP_HEADER;
const RC_KEY = 'test-ringcentral-key-fake';

/** Require a route and return the options of the limiters it built while loading. */
function limitersOf(routePath) {
  const before = rateLimit.__made.length;
  const router = require(routePath);
  return { router, made: rateLimit.__made.slice(before) };
}

let SETTINGS = {};
const settingsDb = {
  query: jest.fn(async (sql, params) => {
    if (/FROM app_settings WHERE `key` IN/.test(sql)) {
      return [params[0].filter((k) => SETTINGS[k] !== undefined).map((k) => ({ key: k, value: SETTINGS[k] }))];
    }
    throw new Error('unexpected statement: ' + sql);
  }),
};
async function settings(rows) {
  SETTINGS = { app_url: 'https://app.4lsg.com', email_it: 'it@example.test', email_automations: 'auto@example.test', ...rows };
  await firmConfig.prime();
}

let hooks, esign, ingest, ringcentral, checklists, redirects;
let server, port;
let logSpy, warnSpy, errSpy;
const savedEnv = {};

/** One request over a socket; headers exactly as given (arrays = repeated headers). */
function call(path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, timeout: 5000 }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (_) { /* not json */ }
        resolve({ status: res.statusCode, body, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  for (const k of ['FRONT_DOOR_MODE', 'FRONT_DOOR_SECRET', 'RINGCENTRAL_API_KEY']) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.RINGCENTRAL_API_KEY = RC_KEY;
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  firmConfig._test({ db: settingsDb, resetCache: true });
  await settings({});
  seedPublicHosts([{ id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0 }]);

  hooks = limitersOf('../routes/api.hooks');
  esign = limitersOf('../routes/api.esign');
  ingest = limitersOf('../routes/api.emailIngest');
  ringcentral = require('../routes/ringcentral');
  checklists = limitersOf('../routes/api.checklists');   // the document-request page's four
  redirects = limitersOf('../routes/api.redirects');     // /r/<slug>

  const app = express();
  app.set('trust proxy', 1);                       // server.js
  app.use(frontDoor.middleware());                 // server.js: right after trust proxy
  app.get('/keys/:slug', (req, res) => res.json({
    reqIp: req.ip,
    clientIp: rateLimiter.getClientIp(req),
    fromDoor: frontDoor.isFromFrontDoor(req),
    hooks: hooks.made[0].keyGenerator(req),
    esign: esign.made[0].keyGenerator(req),
    ingest: ingest.made[0].keyGenerator(req),
    docs: checklists.made.map((m) => m.keyGenerator(req)),
    redir: redirects.made[0].keyGenerator(req),
  }));
  app.use(ringcentral);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
afterAll(async () => {
  if (server) await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  firmConfig._test({ db: null, resetCache: true });
  resetPublicHosts();
  for (const spy of [logSpy, warnSpy, errSpy]) if (spy) spy.mockRestore();
  for (const k of Object.keys(savedEnv)) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});
beforeEach(() => {
  frontDoor._test({ reset: true });
  emailService.sendEmail.mockClear();
});

describe('the three express-rate-limit sites', () => {
  test('each route builds exactly one limiter, with a keyGenerator and validation off', () => {
    for (const site of [hooks, esign, ingest]) {
      expect(site.made).toHaveLength(1);
      expect(typeof site.made[0].keyGenerator).toBe('function');
      expect(site.made[0].validate).toBe(false);
    }
  });
  test('no keyGenerator reads req.ip any more', () => {
    for (const site of [hooks, esign, ingest]) {
      const src = String(site.made[0].keyGenerator);
      expect(src).not.toMatch(/req\.ip\b/);
      expect(src).toMatch(/getClientIp\(req\)/);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// 1. Not from the front door: req.ip and getClientIp, input by input.
// ─────────────────────────────────────────────────────────────────────────
// [what the client sends as X-Forwarded-For (null = no header), the value both must give]
const SAME = [
  ['no X-Forwarded-For header: the socket address', null, '127.0.0.1'],
  ['one element', '7.7.7.7', '7.7.7.7'],
  ['several elements: the last', '5.5.5.5, 6.6.6.6, 7.7.7.7', '7.7.7.7'],
  ['no space after the comma', '6.6.6.6,7.7.7.7', '7.7.7.7'],
  ['spaces around the elements', '6.6.6.6 ,  7.7.7.7  ', '7.7.7.7'],
  ['IPv6', '1.1.1.1, 2001:db8::1', '2001:db8::1'],
  ['IPv6 in capitals: not normalised by either', '1.1.1.1, 2001:DB8::1', '2001:DB8::1'],
  ['IPv4-mapped IPv6: not normalised by either', '1.1.1.1, ::ffff:7.7.7.7', '::ffff:7.7.7.7'],
  ['IPv4-mapped IPv6 in capitals', '1.1.1.1, ::FFFF:7.7.7.7', '::FFFF:7.7.7.7'],
  ['a trailing comma: express skips the empty element, getClientIp falls to req.ip', '6.6.6.6, ', '6.6.6.6'],
  ['two trailing commas', '6.6.6.6,,', '6.6.6.6'],
  ['an empty header', '', '127.0.0.1'],
  ['a blank header', '  ', '127.0.0.1'],
  ['a trailing tab (http strips it)', '6.6.6.6, 7.7.7.7\t', '7.7.7.7'],
  ['not an address at all', 'garbage', 'garbage'],
  ['an address with a port', '1.1.1.1, 7.7.7.7:5000', '7.7.7.7:5000'],
  ['a bracketed IPv6 with a port', '1.1.1.1, [2001:db8::1]:443', '[2001:db8::1]:443'],
  ['"unknown" last', '7.7.7.7, unknown', 'unknown'],
  ['the header sent twice (node joins with ", ")', ['1.1.1.1', '2.2.2.2'], '2.2.2.2'],
];

describe.each([
  ['off (production today)', {}],
  ['off, even with the right secret', { front_door_mode: 'off', front_door_secret: SECRET, __secret: true }],
  ['accept, without the secret', { front_door_mode: 'accept', front_door_secret: SECRET }],
])('not from the front door — mode %s: req.ip === getClientIp(req), and every key is built on it', (_name, rows) => {
  const { __secret, ...settingRows } = rows;
  beforeEach(() => settings(settingRows));

  test.each(SAME)('%s', async (_case, xff, expected) => {
    const headers = { [CIP]: '198.51.100.1', 'cf-connecting-ip': '198.51.100.2' };   // a client can send these; they must buy nothing
    if (xff !== null) headers['x-forwarded-for'] = xff;
    if (__secret) headers[H] = SECRET;
    const r = (await call('/keys/my-slug', { headers })).json;
    expect(r.fromDoor).toBe(false);
    expect(r.reqIp).toBe(expected);
    expect(r.clientIp).toBe(r.reqIp);
    // the keys as they were when they were written with req.ip
    expect(r.hooks).toBe(`t1:my-slug:${r.reqIp}`);
    expect(r.esign).toBe(`t1:esign:${r.reqIp}`);
    expect(r.ingest).toBe(`t1:${r.reqIp}`);
  });

  // Not reachable behind Google's front end, which appends ", <peer address>"
  // itself: the last element is never the client's to shape.
  test.each([
    ['a tab straight after the last comma', '6.6.6.6,\t7.7.7.7', '\t7.7.7.7'],
    ['a no-break space (0xA0) straight after the last comma', '6.6.6.6,\u00a07.7.7.7', '\u00a07.7.7.7'],
    ['a no-break space at the very end', '6.6.6.6, 7.7.7.7\u00a0', '7.7.7.7\u00a0'],
  ])('THE ONE DIFFERENCE — %s: express keeps it in req.ip, getClientIp (String.trim) strips it', async (_case, xff, reqIp) => {
    const r = (await call('/keys/my-slug', { headers: { 'x-forwarded-for': xff } })).json;
    expect(r.reqIp).toBe(reqIp);
    expect(r.clientIp).toBe('7.7.7.7');
    expect(r.hooks).toBe('t1:my-slug:7.7.7.7');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// 2. Through the front door.
// ─────────────────────────────────────────────────────────────────────────
describe.each(['accept', 'enforce'])('from the front door — mode %s', (mode) => {
  beforeEach(() => settings({ front_door_mode: mode, front_door_secret: SECRET }));
  const door = { [H]: SECRET, 'x-original-host': '4lsg.com' };

  test('each key is the visitor\'s address, whatever X-Forwarded-For says', async () => {
    const a = (await call('/keys/my-slug', { headers: { ...door, 'x-forwarded-for': '6.6.6.6, 7.7.7.7', [CIP]: '203.0.113.60' } })).json;
    expect(a).toMatchObject({
      fromDoor: true, reqIp: '7.7.7.7', clientIp: '203.0.113.60',
      hooks: 't1:my-slug:203.0.113.60', esign: 't1:esign:203.0.113.60', ingest: 't1:203.0.113.60',
    });
    // Cloudflare's egress address changes, the visitor does not: the same bucket
    const b = (await call('/keys/my-slug', { headers: { ...door, 'x-forwarded-for': '6.6.6.6, 8.8.8.8', [CIP]: '203.0.113.60' } })).json;
    expect([b.hooks, b.esign, b.ingest]).toEqual([a.hooks, a.esign, a.ingest]);
    // one egress address, two visitors: two buckets
    const c = (await call('/keys/my-slug', { headers: { ...door, 'x-forwarded-for': '6.6.6.6, 7.7.7.7', [CIP]: '203.0.113.61' } })).json;
    expect(c).toMatchObject({ hooks: 't1:my-slug:203.0.113.61', esign: 't1:esign:203.0.113.61', ingest: 't1:203.0.113.61' });
  });

  test('the hook key still separates slugs', async () => {
    const h = { ...door, 'x-forwarded-for': '7.7.7.7', [CIP]: '203.0.113.60' };
    expect((await call('/keys/one', { headers: h })).json.hooks).toBe('t1:one:203.0.113.60');
    expect((await call('/keys/two', { headers: h })).json.hooks).toBe('t1:two:203.0.113.60');
  });
});

describe('accept: x-yc-client-ip without the secret', () => {
  beforeEach(() => settings({ front_door_mode: 'accept', front_door_secret: SECRET }));
  test.each([[{}], [{ [H]: 'test-front-door-secret-AAAB' }]])('buys nothing (%j)', async (extra) => {
    const r = (await call('/keys/my-slug', { headers: { ...extra, 'x-forwarded-for': '6.6.6.6, 7.7.7.7', [CIP]: '203.0.113.60' } })).json;
    expect(r).toMatchObject({ fromDoor: false, hooks: 't1:my-slug:7.7.7.7', esign: 't1:esign:7.7.7.7', ingest: 't1:7.7.7.7' });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// routes/ringcentral.js — alertOnce's throttle, driven through the route.
// ─────────────────────────────────────────────────────────────────────────
describe('routes/ringcentral.js: one alert an hour per (route, client IP, user agent)', () => {
  let n = 0;
  const hit = (ua, headers) => call('/ringcentral/send-sms?from=1&to=2&message=m', { headers: { 'x-api-key': RC_KEY, 'user-agent': ua, ...headers } });
  const ipLines = () => emailService.sendEmail.mock.calls.map((c) => /^IP:\s+(.*)$/m.exec(c[1].text)[1]);

  test('mode off: keyed on the last X-Forwarded-For element, as req.ip was', async () => {
    await settings({});
    const ua = `jest-rc-${++n}`;
    expect((await hit(ua, { 'x-forwarded-for': '6.6.6.6, 7.7.7.7', [CIP]: '203.0.113.60' })).status).toBe(200);
    expect((await hit(ua, { 'x-forwarded-for': '9.9.9.9, 7.7.7.7', [CIP]: '203.0.113.61' })).status).toBe(200);
    expect(ipLines()).toEqual(['7.7.7.7']);                    // the second was the same caller
    await hit(ua, { 'x-forwarded-for': '6.6.6.6, 7.7.7.8', [CIP]: '203.0.113.60' });
    expect(ipLines()).toEqual(['7.7.7.7', '7.7.7.8']);
  });

  test('accept, from the front door: keyed on the visitor\'s address', async () => {
    await settings({ front_door_mode: 'accept', front_door_secret: SECRET });
    const ua = `jest-rc-${++n}`;
    const door = { [H]: SECRET, 'x-original-host': '4lsg.com' };   // a known host: accept refuses an unknown one from the front door (421)
    await hit(ua, { ...door, 'x-forwarded-for': '7.7.7.7', [CIP]: '203.0.113.60' });
    await hit(ua, { ...door, 'x-forwarded-for': '7.7.7.7', [CIP]: '203.0.113.61' });   // same egress, another caller
    expect(ipLines()).toEqual(['203.0.113.60', '203.0.113.61']);
    await hit(ua, { ...door, 'x-forwarded-for': '8.8.8.8', [CIP]: '203.0.113.60' });   // another egress, the first caller
    expect(ipLines()).toEqual(['203.0.113.60', '203.0.113.61']);
  });

  test('accept, without the secret: x-yc-client-ip is not read', async () => {
    await settings({ front_door_mode: 'accept', front_door_secret: SECRET });
    const ua = `jest-rc-${++n}`;
    await hit(ua, { 'x-forwarded-for': '7.7.7.7', [CIP]: '203.0.113.60' });
    await hit(ua, { 'x-forwarded-for': '7.7.7.7', [CIP]: '203.0.113.61' });
    expect(ipLines()).toEqual(['7.7.7.7']);
  });

  test('no X-Forwarded-For and no socket address would read "unknown" (getClientIp\'s last word, as `req.ip || "unknown"` was)', () => {
    expect(rateLimiter.getClientIp({ headers: {}, ip: undefined, socket: undefined })).toBe('unknown');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// The public pages a brand's host serves through the front door: the
// document-request page's four limiters (routes/api.checklists.js) and the
// short link's (routes/api.redirects.js). Keyed on req.ip they would put
// every visitor of a host behind Cloudflare in ONE bucket.
// ─────────────────────────────────────────────────────────────────────────
describe('the document-request page\'s limiters and the short link\'s', () => {
  const sites = () => [...checklists.made, ...redirects.made];
  test('five limiters, each with a keyGenerator on getClientIp, none on req.ip, validation off', () => {
    expect(checklists.made).toHaveLength(4);
    expect(redirects.made).toHaveLength(1);
    for (const m of sites()) {
      expect(typeof m.keyGenerator).toBe('function');
      expect(String(m.keyGenerator)).toMatch(/getClientIp\(req\)/);
      expect(String(m.keyGenerator)).not.toMatch(/req\.ip\b/);
      expect(m.validate).toBe(false);
    }
  });
  test('not from the front door: the key is what req.ip was', async () => {
    await settings({});
    const r = (await call('/keys/x', { headers: { 'x-forwarded-for': '6.6.6.6, 7.7.7.7', [CIP]: '203.0.113.60' } })).json;
    expect(r.reqIp).toBe('7.7.7.7');
    expect(r.docs).toEqual(['t1:7.7.7.7', 't1:7.7.7.7', 't1:7.7.7.7', 't1:7.7.7.7']);
    expect(r.redir).toBe('t1:7.7.7.7');
  });
  test('from the front door: the visitor\'s address — one Cloudflare address, two visitors, two buckets; without the secret the header buys nothing', async () => {
    await settings({ front_door_mode: 'accept', front_door_secret: SECRET });
    const door = { [H]: SECRET, 'x-original-host': '4lsg.com', 'x-forwarded-for': '6.6.6.6, 7.7.7.7' };
    const a = (await call('/keys/x', { headers: { ...door, [CIP]: '203.0.113.60' } })).json;
    const b = (await call('/keys/x', { headers: { ...door, [CIP]: '203.0.113.61' } })).json;
    expect(a.reqIp).toBe('7.7.7.7');
    expect(a.docs).toEqual(Array(4).fill('t1:203.0.113.60'));
    expect(a.redir).toBe('t1:203.0.113.60');
    expect(b.docs).toEqual(Array(4).fill('t1:203.0.113.61'));
    expect(b.redir).toBe('t1:203.0.113.61');
    const bare = (await call('/keys/x', { headers: { 'x-forwarded-for': '6.6.6.6, 7.7.7.7', [CIP]: '203.0.113.60' } })).json;
    expect(bare.docs).toEqual(Array(4).fill('t1:7.7.7.7'));
    expect(bare.redir).toBe('t1:7.7.7.7');
  });
});

// Tenancy T4b: the three keyGenerators lead with the REQUEST's tenant. Last in
// the file on purpose — it registers a second tenant, which cannot be undone.
describe('a second tenant\'s request', () => {
  test('the same slug and address under tenant two is another bucket (t2:), under tenant one the bucket it was (t1:)', async () => {
    const tenant = require('../lib/tenant');
    const B = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    firmConfig._test({ tenant: B, db: { query: async () => [[]] } });
    await firmConfig.prime(B);
    const reqOf = (t) => ({ tenant: t, params: { slug: 'my-slug' }, headers: { 'x-forwarded-for': '198.51.100.7' }, ip: '198.51.100.7', socket: { remoteAddress: '198.51.100.7' } });
    const keysOf = (t) => tenant.run(t, () => ({
      hooks: hooks.made[0].keyGenerator(reqOf(t)),
      esign: esign.made[0].keyGenerator(reqOf(t)),
      ingest: ingest.made[0].keyGenerator(reqOf(t)),
    }));
    try {
      expect(keysOf(B)).toEqual({ hooks: 't2:my-slug:198.51.100.7', esign: 't2:esign:198.51.100.7', ingest: 't2:198.51.100.7' });
      expect(keysOf(tenant.implicit())).toEqual({ hooks: 't1:my-slug:198.51.100.7', esign: 't1:esign:198.51.100.7', ingest: 't1:198.51.100.7' });
    } finally { firmConfig._test({ tenant: B, db: null }); }
  });
});
