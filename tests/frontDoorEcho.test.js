// tests/frontDoorEcho.test.js
//
/**
 * GET | POST /api/readonly/front-door — what the origin saw of THIS request
 * (routes/api.readonly.js; hosts-routes S4b2a).
 *
 * REAL: express with `trust proxy 1`, lib/frontDoor's middleware, compression
 * and the two global body parsers exactly as server.js mounts them (pinned on
 * its source below), the router, readonlyApiKeyAuth + requireKeyScope,
 * lib/firmConfig and lib/publicHosts
 * (seeded in memory), the Worker's handler over node's fetch, and a real
 * socket with a real Host header. STUBBED: the database edge only (the key
 * row, the log insert, the settings rows) and the RO pool, which the route
 * must never touch. No secret here is real: all are test literals.
 *
 * WHAT IS LOCKED
 *   - the response contract, key by key (the deploy script reads it verbatim);
 *   - mode off / accept, with and without the secret; enforce through the door;
 *   - through the Worker: from_front_door, the visitor's host and address,
 *     secret_header_present false;
 *   - tenant: the request's own tenant object, id and slug; null for none or a look-alike;
 *   - host_kind: the kind of the host among the hosts of THAT tenant (frontDoor.kindOfHostFor) — 'unknown'
 *     for a request with no tenant, and for another tenant's name;
 *   - the body: streamed bytes + sha256, the cap (413), the idle bound (408),
 *     an aborted upload (also one that happened while auth was waiting), the
 *     content types a parser upstream consumed or buffered, and the proof
 *     type that none of them claims;
 *   - auth and the sql.ro scope before the body: the refusal whoami gives,
 *     the 403 naming the scope, and the body not read;
 *   - Cache-Control: no-store, no-transform on every answer (compression
 *     leaves it as written); headers cut at 300; no credential value anywhere
 *     in the response.
 *
 * Every wait is bounded (request timeouts, waitFor's deadline).
 *
 * Run: npx jest tests/frontDoorEcho.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');

const mockRoCalls = [];
jest.mock('../startup/dbReadonly', () => ({
  getConnection: async () => { mockRoCalls.push('getConnection'); throw new Error('front-door must not touch the RO pool'); },
}));

const frontDoor = require('../lib/frontDoor');
const firmConfig = require('../lib/firmConfig');
const appBuild = require('../lib/appBuild');
const tenantLib = require('../lib/tenant');
const worker = require('../cloudflare/front-door/src/handler');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
const router = require('../routes/api.readonly');

const LIMITS = router.ECHO_LIMITS;
const PROOF = router.ECHO_PROOF_TYPE;          // the documented content type of a proof body
const DEFAULT_LIMITS = { ...LIMITS };

const SECRET = 'test-front-door-secret-BBBB';
const KEY = 'ycro_TESTKEYTESTKEYTESTKEY00';
const ORIGIN = 'https://origin-fixture.invalid';
const ENV = Object.freeze({ ORIGIN_URL: ORIGIN, FRONT_DOOR_SECRET: SECRET });
const VISITOR_IP = '203.0.113.77';
const PATH = '/api/readonly/front-door';
const HOUR = 3600e3;

let SETTINGS = {};
const settingsDb = {
  query: async (sql, params) => {
    if (/FROM app_settings WHERE `key` IN/.test(sql)) {
      return [params[0].filter((k) => SETTINGS[k] !== undefined).map((k) => ({ key: k, value: SETTINGS[k] }))];
    }
    throw new Error('unexpected statement: ' + sql);
  },
};

let keyRow;
let keyLookupGate = null;      // when set: the key lookup awaits it (a slow auth)
const logs = [];
const audits = [];
const captured = [];
const db = {
  query: async (q, params = []) => {
    const s = String(q).replace(/\s+/g, ' ').trim();
    if (/FROM readonly_api_keys/.test(s)) {
      if (keyLookupGate) await keyLookupGate();
      return [keyRow ? [keyRow] : []];
    }
    if (/^UPDATE readonly_api_keys/.test(s)) return [{}];
    if (/^INSERT INTO readonly_query_log/.test(s)) {
      const cols = s.match(/\(([^)]*)\) VALUES/)[1].split(',').map((c) => c.trim());
      logs.push(Object.fromEntries(cols.map((c, i) => [c, params[i]])));
      return [{}];
    }
    if (/admin_audit_log/.test(s)) { audits.push(params); return [{ insertId: 1 }]; }
    throw new Error('unscripted: ' + s);
  },
};

const liveKey = () => ({
  id: 92, label: 'front door proof', expires_at: new Date(Date.now() + HOUR), revoked_at: null, scopes: ['sql.ro'],
  parent_key_id: null, created_by: 6, parent_id: null, parent_expires_at: null, parent_revoked_at: null, parent_scopes: null,
});

let server;
let port;
let base;
// what server.js puts on req.tenant; a test swaps it for one request
let entered = () => tenantLib.implicit();
const savedEnv = {};

async function setMode(mode, extra = {}) {
  firmConfig._test({ db: settingsDb, resetCache: true });
  SETTINGS = { app_url: 'https://app.4lsg.com', front_door_mode: mode, front_door_secret: SECRET, ...extra };
  await firmConfig.prime(tenantLib.implicit());   // by name: the last describe registers a second tenant, and beforeEach still runs there
  frontDoor._test({ reset: true });
}

async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** One request over a real socket. `body`: Buffer | string | undefined. */
function call({ method = 'GET', urlPath = PATH, headers = {}, body, agent } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers, agent, timeout: 8000 }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json, reused: req.reusedSocket });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('client timeout')));
    req.on('error', reject);
    if (body !== undefined) req.end(body); else req.end();
  });
}

const keyed = (h = {}) => ({ 'x-readonly-api-key': KEY, host: 'probe.example', ...h });
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

beforeAll(async () => {
  for (const k of ['FRONT_DOOR_MODE', 'FRONT_DOOR_SECRET']) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  seedPublicHosts([
    { id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0 },
    { id: 2, hostname: 'portal.vmc.example', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: 7 },
  ]);
  await setMode('accept');

  const app = express();
  app.set('trust proxy', 1);
  app.use(frontDoor.middleware());
  // server.js's compression and its two global parsers, as written there (pinned below)
  app.use(require('compression')());
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, _res, next) => { req.db = db; req.tenant = entered(); captured.push(req); next(); });
  app.use(router);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  if (server) await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  firmConfig._test({ db: null, resetCache: true });
  resetPublicHosts();
  for (const k of Object.keys(savedEnv)) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
});

beforeEach(async () => {
  keyRow = liveKey();
  keyLookupGate = null;
  logs.length = 0; audits.length = 0; captured.length = 0; mockRoCalls.length = 0;
  Object.assign(LIMITS, DEFAULT_LIMITS);
  delete process.env.FRONT_DOOR_MODE;
  await setMode('accept');
});

const TOP_KEYS = ['ok', 'commit', 'mode', 'from_front_door', 'host', 'host_kind', 'tenant', 'client_ip', 'req_ip', 'socket', 'seen', 'body'];
const SEEN_KEYS = ['method', 'path', 'host_header', 'x_original_host', 'x_forwarded_host', 'x_yc_client_ip', 'cf_connecting_ip',
  'x_forwarded_for', 'x_forwarded_proto', 'cf_worker', 'cf_ray_present', 'content_length', 'transfer_encoding', 'content_type',
  'secret_header_present'];

describe('the contract', () => {
  test('the defaults: 64 MB, 30 s idle, and server.js mounts the parsers this suite copies before the routes', () => {
    expect(DEFAULT_LIMITS).toEqual({ maxBodyBytes: 64 * 1024 * 1024, idleMs: 30000, lingerMs: 1000 });
    const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const json = src.indexOf("app.use(express.json({ limit: '10mb' }));");
    const form = src.indexOf('app.use(express.urlencoded({ extended: true }));');
    const routes = src.indexOf('fs.readdirSync(routesPath)');
    const door = src.indexOf('app.use(require("./lib/frontDoor").middleware());');
    const zip = src.indexOf('app.use(require("compression")());');
    expect(door).toBeGreaterThan(0);
    expect(zip).toBeGreaterThan(door);
    expect(json).toBeGreaterThan(zip);
    expect(form).toBeGreaterThan(json);
    expect(routes).toBeGreaterThan(form);
  });

  test.each([
    ['no tenant on the request', undefined],
    ['an object a caller typed, which is not a tenant', { id: 2, slug: 'other' }],
  ])('tenant is null for %s', async (_label, value) => {
    const was = entered;
    entered = () => value;
    try {
      const r = await call({ headers: keyed() });
      expect(r.status).toBe(200);
      expect(Object.keys(r.json)).toEqual(TOP_KEYS);
      expect(r.json.tenant).toBeNull();
      // and no tenant's hosts are its own: a host tenant 1 holds is not called public for it
      const held = await call({ headers: keyed({ host: '4lsg.com' }) });
      expect([held.status, held.json.host, held.json.host_kind, held.json.tenant]).toEqual([200, '4lsg.com', 'unknown', null]);
    } finally { entered = was; }
    expect((await call({ headers: keyed({ host: '4lsg.com' }) })).json.host_kind).toBe('public');   // the same request, entered
  });

  test('GET, a bare request: every key, in order, with its exact value', async () => {
    const r = await call({ headers: keyed({ 'x-forwarded-for': '198.51.100.9' }), urlPath: PATH + '?a=1' });
    expect(r.status).toBe(200);
    expect(Object.keys(r.json)).toEqual(TOP_KEYS);
    expect(Object.keys(r.json.seen)).toEqual(SEEN_KEYS);
    expect(Object.keys(r.json.socket)).toEqual(['address', 'loopback']);
    expect(r.json).toEqual({
      ok: true,
      commit: appBuild.commit || null,
      mode: 'accept',
      from_front_door: false,
      host: 'probe.example',
      host_kind: 'unknown',
      tenant: { id: 1, slug: tenantLib.implicit().slug },
      client_ip: '198.51.100.9',
      req_ip: '198.51.100.9',
      socket: { address: '127.0.0.1', loopback: true },
      seen: {
        method: 'GET', path: PATH + '?a=1', host_header: 'probe.example',
        x_original_host: null, x_forwarded_host: null, x_yc_client_ip: null, cf_connecting_ip: null,
        x_forwarded_for: ['198.51.100.9'], x_forwarded_proto: null, cf_worker: null, cf_ray_present: false,
        content_length: null, transfer_encoding: null, content_type: null,
        secret_header_present: false,
      },
      body: null,
    });
    expect(r.headers['cache-control']).toBe('no-store, no-transform');
    await waitFor(() => logs.length === 1);
    expect(logs[0]).toMatchObject({ api_key_id: 92, sql_text: 'GET /api/readonly/front-door', status: 'success', row_count: 1, sensitive_key: 0 });
    expect(mockRoCalls).toEqual([]);
  });

  test('compression leaves the answer as written: over 1 KB, asked for br and gzip, not content-encoded', async () => {
    const pad = 'p'.repeat(250);
    const r = await call({ headers: keyed({
      'accept-encoding': 'br, gzip, deflate', 'x-original-host': pad, 'x-forwarded-host': pad, 'x-yc-client-ip': pad,
      'cf-connecting-ip': pad, 'x-forwarded-proto': pad, 'cf-worker': pad,
    }) });
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store, no-transform');
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(Buffer.byteLength(r.text)).toBeGreaterThan(1024);          // past compression's threshold
    expect(Number(r.headers['content-length'])).toBe(Buffer.byteLength(r.text));
    expect(r.json).toMatchObject({ ok: true, mode: 'accept' });
    expect(r.json.seen.cf_worker).toBe(pad);
  });

  test('the control: the same app compresses a large answer that lacks no-transform (whoami padded by its label)', async () => {
    keyRow.label = 'L'.repeat(3000);
    const r = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/readonly/whoami', timeout: 8000,
        headers: keyed({ 'accept-encoding': 'gzip' }) }, (res) => { res.resume(); res.on('end', () => resolve(res.headers)); });
      req.on('timeout', () => req.destroy(new Error('client timeout')));
      req.on('error', reject);
      req.end();
    });
    expect(r['content-encoding']).toBe('gzip');
  });

  test('commit is what /api/version reports: lib/appBuild.commit', async () => {
    expect(fs.readFileSync(path.join(__dirname, '..', 'routes', 'api.version.js'), 'utf8')).toMatch(/commit: appBuild\.commit,/);
    const r = await call({ headers: keyed() });
    expect(r.json.commit).toBe(appBuild.commit || null);
  });

  test('every forwarding header is echoed under its own key', async () => {
    const r = await call({ headers: keyed({
      'x-original-host': 'Forged.Example', 'x-forwarded-host': 'fwd.example', 'x-yc-client-ip': '192.0.2.1',
      'cf-connecting-ip': '192.0.2.2', 'x-forwarded-for': ' 192.0.2.3 ,192.0.2.4', 'x-forwarded-proto': 'https',
      'cf-worker': 'zone.example', 'cf-ray': 'abc123-ORD', 'content-type': 'text/x-probe',
    }) });
    expect(r.json.seen).toMatchObject({
      host_header: 'probe.example', x_original_host: 'Forged.Example', x_forwarded_host: 'fwd.example',
      x_yc_client_ip: '192.0.2.1', cf_connecting_ip: '192.0.2.2', x_forwarded_for: ['192.0.2.3', '192.0.2.4'],
      x_forwarded_proto: 'https', cf_worker: 'zone.example', cf_ray_present: true, content_type: 'text/x-probe',
    });
    expect(r.text).not.toContain('abc123-ORD');            // cf-ray: presence only
  });

  test('host_kind: public, portal, app and unknown', async () => {
    expect((await call({ headers: keyed({ host: '4lsg.com' }) })).json.host_kind).toBe('public');
    expect((await call({ headers: keyed({ host: 'portal.vmc.example' }) })).json.host_kind).toBe('portal');
    expect((await call({ headers: keyed({ host: 'app.4lsg.com' }) })).json.host_kind).toBe('app');
    expect((await call({ headers: keyed({ host: 'other.example' }) })).json.host_kind).toBe('unknown');
  });

  test('no staff path: a Bearer token without the key is the key refusal', async () => {
    const r = await call({ headers: { host: 'probe.example', authorization: 'Bearer abc.def.ghi' } });
    expect(r.status).toBe(401);
    expect(r.json).toEqual({ error: 'Readonly API key required (X-Readonly-Api-Key header)' });
  });
});

describe('the modes', () => {
  const spoof = { 'x-original-host': '4lsg.com', 'x-yc-client-ip': VISITOR_IP, 'x-forwarded-for': '198.51.100.9' };

  test('off: a correct secret changes nothing; the header is still deleted', async () => {
    await setMode('off');
    for (const withSecret of [true, false]) {
      const r = await call({ headers: keyed({ ...spoof, ...(withSecret ? { [frontDoor.HEADER]: SECRET } : {}) }) });
      expect(r.json).toMatchObject({ mode: 'off', from_front_door: false, host: '4lsg.com', host_kind: 'public', client_ip: '198.51.100.9' });
      expect(r.json.seen.secret_header_present).toBe(false);
      expect(r.text).not.toContain(SECRET);
    }
  });

  test('accept without the secret: the raw Host and the last X-Forwarded-For element', async () => {
    const r = await call({ headers: keyed(spoof) });
    expect(r.json).toMatchObject({ mode: 'accept', from_front_door: false, host: 'probe.example', host_kind: 'unknown', client_ip: '198.51.100.9' });
    expect(r.json.seen).toMatchObject({ x_original_host: '4lsg.com', x_yc_client_ip: VISITOR_IP, secret_header_present: false });
  });

  test('accept with a wrong secret is not from the front door', async () => {
    const r = await call({ headers: keyed({ ...spoof, [frontDoor.HEADER]: SECRET + 'x' }) });
    expect(r.json).toMatchObject({ from_front_door: false, host: 'probe.example' });
    expect(r.json.seen.secret_header_present).toBe(false);
  });

  test('accept with the secret: the front door\'s host and address', async () => {
    const r = await call({ headers: keyed({ ...spoof, [frontDoor.HEADER]: SECRET }) });
    expect(r.json).toMatchObject({ mode: 'accept', from_front_door: true, host: '4lsg.com', host_kind: 'public', client_ip: VISITOR_IP, req_ip: '198.51.100.9' });
    expect(r.json.seen.secret_header_present).toBe(false);
    expect(r.text).not.toContain(SECRET);
  });

  test('enforce (by env): a front-door request for a known host is served and says so', async () => {
    process.env.FRONT_DOOR_MODE = 'enforce';
    frontDoor._test({ reset: true });
    const r = await call({ headers: keyed({ ...spoof, [frontDoor.HEADER]: SECRET }) });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ mode: 'enforce', from_front_door: true, host: '4lsg.com', socket: { loopback: true } });
  });
});

describe('through the real Worker handler, over node\'s fetch', () => {
  function toOrigin() {
    return async (url, init) => {
      expect(url.startsWith(ORIGIN + '/')).toBe(true);
      return fetch(base + url.slice(ORIGIN.length), { ...init, headers: new Headers(init.headers), signal: AbortSignal.timeout(8000) });
    };
  }
  function visitor(url, init = {}) {
    const headers = new Headers(init.headers || {});
    headers.set('cf-connecting-ip', VISITOR_IP);
    headers.set('x-readonly-api-key', KEY);
    return new Request(url, { ...init, headers });
  }

  test('GET: from the front door, the visitor\'s host and address, the secret gone', async () => {
    const res = await worker.handle(visitor('https://4LSG.com' + PATH + '?probe=1', { headers: { 'x-original-host': 'forged.example', 'x-yc-client-ip': '192.0.2.99' } }), ENV, toOrigin());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store, no-transform');
    expect(res.headers.get('content-encoding')).toBeNull();
    const text = await res.text();
    const seen = JSON.parse(text);
    expect(seen).toMatchObject({ ok: true, mode: 'accept', from_front_door: true, host: '4lsg.com', host_kind: 'public', client_ip: VISITOR_IP, body: null });
    expect(seen.seen).toMatchObject({ method: 'GET', path: PATH + '?probe=1', x_original_host: '4lsg.com', x_yc_client_ip: VISITOR_IP, secret_header_present: false });
    expect(seen.seen.host_header).toMatch(/^127\.0\.0\.1:\d+$/);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(KEY);
  });

  test('POST: a streamed body arrives whole — bytes and sha256', async () => {
    const chunk = crypto.randomBytes(64 * 1024);
    const N = 16;                                            // 1 MiB, in 16 pulls
    let i = 0;
    const source = new ReadableStream({ pull(c) { if (i++ < N) c.enqueue(new Uint8Array(chunk)); else c.close(); } }, { highWaterMark: 0 });
    const whole = Buffer.concat(Array.from({ length: N }, () => chunk));
    const req = visitor('https://4lsg.com' + PATH, { method: 'POST', body: source, duplex: 'half', headers: { 'content-type': PROOF } });
    const seen = await (await worker.handle(req, ENV, toOrigin())).json();
    expect(seen).toMatchObject({ from_front_door: true, host: '4lsg.com', client_ip: VISITOR_IP });
    expect(seen.seen).toMatchObject({ method: 'POST', transfer_encoding: 'chunked', content_length: null, secret_header_present: false });
    expect(seen.body).toEqual({ bytes: whole.length, sha256: sha(whole) });
  });
});

describe('the POST body', () => {
  test('5 MB of octet-stream, streamed in chunks: the right bytes and sha256, and one log row', async () => {
    const chunk = crypto.randomBytes(256 * 1024);
    const N = 20;
    const hash = crypto.createHash('sha256');
    const r = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: PATH, method: 'POST', timeout: 8000,
        headers: keyed({ 'content-type': PROOF }) }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(text) }));
      });
      req.on('timeout', () => req.destroy(new Error('client timeout')));
      req.on('error', reject);
      let sent = 0;
      const pump = () => {
        if (sent === N) return req.end();
        sent += 1; hash.update(chunk);
        req.write(chunk, () => setImmediate(pump));
      };
      pump();
    });
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store, no-transform');
    expect(r.json.body).toEqual({ bytes: N * chunk.length, sha256: hash.digest('hex') });
    expect(r.json.body.bytes).toBe(5 * 1024 * 1024);
    expect(r.json.seen).toMatchObject({ method: 'POST', transfer_encoding: 'chunked', content_type: PROOF });
    await waitFor(() => logs.length === 1);
    expect(logs[0]).toMatchObject({ sql_text: 'POST /api/readonly/front-door', status: 'success', row_count: 1 });
    const req = captured[captured.length - 1];
    for (const ev of ['data', 'aborted', 'error']) expect([ev, req.listenerCount(ev)]).toEqual([ev, 0]);
  });

  test('an empty POST is zero bytes and the empty hash', async () => {
    const r = await call({ method: 'POST', headers: keyed({ 'content-type': PROOF, 'content-length': '0' }) });
    expect(r.json.body).toEqual({ bytes: 0, sha256: sha(Buffer.alloc(0)) });
  });

  test.each([
    ['multipart/form-data; boundary=XX', Buffer.from('--XX\r\nContent-Disposition: form-data; name="a"\r\n\r\n1\r\n--XX--\r\n')],
    ['text/plain', Buffer.from('plain words')],
    ['application/octet-stream', Buffer.from('octets, when no raw parser ran first')],
    [undefined, Buffer.from('no type at all')],
  ])('%s is not parsed upstream: it is counted and hashed as sent', async (type, buf) => {
    const r = await call({ method: 'POST', headers: keyed(type ? { 'content-type': type } : {}), body: buf });
    expect(r.status).toBe(200);
    expect(r.json.body).toEqual({ bytes: buf.length, sha256: sha(buf) });
    expect(r.json.seen.content_length).toBe(String(buf.length));
  });

  test.each([
    ['application/json', '{"a":1}'],
    ['application/json; charset=utf-8', '[]'],
    ['application/x-www-form-urlencoded', 'a=1&b=2'],
  ])('%s was consumed by a global parser: "parsed upstream", no hang', async (type, text) => {
    const r = await call({ method: 'POST', headers: keyed({ 'content-type': type }), body: text });
    expect(r.status).toBe(200);
    expect(r.json.body).toEqual({ bytes: null, sha256: null, note: 'parsed upstream' });
    expect(r.json.seen.content_type).toBe(type);
  });

  test('application/json with Content-Length: 0 is the parser\'s too (it reads any request that declares a length)', async () => {
    const r = await call({ method: 'POST', headers: keyed({ 'content-type': 'application/json', 'content-length': '0' }) });
    expect(r.status).toBe(200);
    expect(r.json.body).toEqual({ bytes: null, sha256: null, note: 'parsed upstream' });
  });

  test('the cap is inclusive: exactly the limit passes, one byte more is a 413', async () => {
    LIMITS.maxBodyBytes = 100000;
    const at = Buffer.alloc(100000, 7);
    const ok = await call({ method: 'POST', headers: keyed({ 'content-type': PROOF }), body: at });
    expect(ok.json.body).toEqual({ bytes: 100000, sha256: sha(at) });
    const over = await call({ method: 'POST', headers: keyed({ 'content-type': PROOF }), body: Buffer.alloc(100001, 7) });
    expect(over.status).toBe(413);
    expect(over.json).toEqual({ ok: false, error: 'Body too large (limit 100000 bytes)' });
    expect(over.headers['cache-control']).toBe('no-store, no-transform');
  });

  test('a declared Content-Length over the real 64 MB cap is a 413 before any byte is read', async () => {
    LIMITS.lingerMs = 100;
    const out = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: PATH, method: 'POST', timeout: 8000,
        headers: keyed({ 'content-type': PROOF, 'content-length': String(64 * 1024 * 1024 + 1) }) }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
        res.on('error', () => {});
      });
      req.on('timeout', () => req.destroy(new Error('client timeout')));
      req.on('error', (e) => { if (!/ECONNRESET|EPIPE|socket hang up/.test(e.message)) reject(e); });
      req.flushHeaders();                                    // headers only: the body never comes
    });
    expect(out.status).toBe(413);
    expect(out.json.error).toBe('Body too large (limit 67108864 bytes)');
    const req = captured[captured.length - 1];
    expect(req.listenerCount('data')).toBe(0);
    await waitFor(() => req.socket.destroyed);               // the lingering close ends it
    await waitFor(() => logs.length === 1);
    expect(logs[0]).toMatchObject({ sql_text: 'POST /api/readonly/front-door', status: 'error' });
  });

  test('a chunked upload past the cap: 413 mid-stream, the listeners gone, the connection closed', async () => {
    LIMITS.maxBodyBytes = 300000;
    LIMITS.lingerMs = 100;
    const chunk = Buffer.alloc(64 * 1024, 1);
    let wrote = 0;
    const PLANNED = 4000;                                    // 256 MB if nothing stopped it
    const out = await new Promise((resolve, reject) => {
      let answer = null;
      let stopped = false;
      const req = http.request({ host: '127.0.0.1', port, path: PATH, method: 'POST', timeout: 8000,
        headers: keyed({ 'content-type': PROOF }) }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => { answer = { status: res.statusCode, text }; });
        res.on('error', () => {});
      });
      const stop = () => { if (stopped) return; stopped = true; resolve({ answer, wrote }); };
      req.on('timeout', () => { req.destroy(); reject(new Error('client timeout')); });
      req.on('error', stop);
      req.on('close', stop);
      const pump = () => {
        if (stopped || wrote >= PLANNED) return;
        wrote += 1;
        req.write(chunk, () => setTimeout(pump, 1));
      };
      pump();
    });
    expect(out.answer && out.answer.status).toBe(413);
    expect(JSON.parse(out.answer.text)).toEqual({ ok: false, error: 'Body too large (limit 300000 bytes)' });
    expect(out.wrote).toBeLessThan(PLANNED);                 // the server stopped reading
    const req = captured[captured.length - 1];
    for (const ev of ['data', 'aborted', 'error']) expect([ev, req.listenerCount(ev)]).toEqual([ev, 0]);
    expect(req.socket.destroyed).toBe(true);
  });

  test('a stalled upload: 408 after the idle bound', async () => {
    LIMITS.idleMs = 150;
    LIMITS.lingerMs = 100;
    const started = Date.now();
    const out = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: PATH, method: 'POST', timeout: 8000,
        headers: keyed({ 'content-type': PROOF }) }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text), headers: res.headers }));
        res.on('error', () => {});
      });
      req.on('timeout', () => { req.destroy(); reject(new Error('client timeout')); });
      req.on('error', (e) => { if (!/ECONNRESET|EPIPE|socket hang up/.test(e.message)) reject(e); });
      req.write(Buffer.from('first and only chunk'));        // then silence
    });
    expect(out.status).toBe(408);
    expect(out.json).toEqual({ ok: false, error: 'No body data for 150 ms' });
    expect(out.headers['cache-control']).toBe('no-store, no-transform');
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    const req = captured[captured.length - 1];
    expect(req.listenerCount('data')).toBe(0);
    await waitFor(() => req.socket.destroyed);
  });

  test('an aborted upload: no crash, no listener left, an error row, and the next request is served', async () => {
    await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: PATH, method: 'POST', headers: keyed({ 'content-type': PROOF }) });
      req.on('error', () => {});
      req.on('close', resolve);
      req.write(Buffer.alloc(50000, 3), () => setTimeout(() => req.destroy(), 50));
    });
    await waitFor(() => logs.length === 1);
    expect(logs[0]).toMatchObject({ sql_text: 'POST /api/readonly/front-door', status: 'error', error_text: 'upload aborted' });
    const req = captured[captured.length - 1];
    for (const ev of ['data', 'end', 'aborted', 'error']) expect([ev, req.listenerCount(ev)]).toEqual([ev, 0]);
    const after = await call({ headers: keyed() });
    expect(after.status).toBe(200);
  });
});

describe('auth and the scope come before the body', () => {
  async function whoamiRefusal(headers) {
    return call({ urlPath: '/api/readonly/whoami', headers });
  }

  test.each([
    ['no key', () => {}, { host: 'probe.example' }],
    ['unknown key', () => { keyRow = null; }, keyed()],
    ['revoked', () => { keyRow.revoked_at = new Date(Date.now() - HOUR); }, keyed()],
    ['expired', () => { keyRow.expires_at = new Date(Date.now() - HOUR); }, keyed()],
  ])('%s: the refusal whoami gives, for GET and POST, no-store, no log row', async (_n, arrange, headers) => {
    arrange();
    const who = await whoamiRefusal(headers);
    expect(who.status).toBe(401);
    for (const method of ['GET', 'POST']) {
      const r = await call({ method, headers: { ...headers, 'content-type': PROOF }, body: method === 'POST' ? 'small' : undefined });
      expect(r.status).toBe(401);
      const strip = (j) => ({ ...j, expiredAt: undefined });
      expect(strip(r.json)).toEqual(strip(who.json));
      expect(r.json.seen).toBeUndefined();
      expect(r.headers['cache-control']).toBe('no-store, no-transform');
    }
    expect(logs).toEqual([]);
  });

  const NO_SCOPE_403 = { error: "Readonly API key lacks the 'sql.ro' scope", missingScope: 'sql.ro', keyScopes: ['scratch', 'alert'] };

  test('a key without sql.ro: 403 naming the scope, for GET and POST, no-store, nothing echoed, no log row', async () => {
    keyRow.scopes = ['scratch', 'alert'];
    for (const method of ['GET', 'POST']) {
      const r = await call({ method, headers: keyed({ 'content-type': PROOF }), body: method === 'POST' ? 'small' : undefined });
      expect(r.status).toBe(403);
      expect(r.json).toEqual(NO_SCOPE_403);
      expect(r.headers['cache-control']).toBe('no-store, no-transform');
    }
    expect(logs).toEqual([]);
    expect(audits).toHaveLength(2);                          // each refusal is audited, as on every scoped route
  });

  test('the same 403 body GET /api/readonly/settings gives that key', async () => {
    keyRow.scopes = ['scratch', 'alert'];
    const settings = await call({ urlPath: '/api/readonly/settings', headers: keyed() });
    const echo = await call({ headers: keyed() });
    expect(settings.status).toBe(403);
    expect(echo.status).toBe(403);
    expect(echo.json).toEqual(settings.json);
    expect(mockRoCalls).toEqual([]);
  });

  test.each([
    ['a legacy NULL-scope key', null],
    ['a sql.ro key', ['sql.ro']],
    ['a sql.ro key as a JSON string', '["sql.ro","scratch"]'],
  ])('%s is served, GET and POST', async (_n, scopes) => {
    keyRow.scopes = scopes;
    const g = await call({ headers: keyed() });
    expect(g.status).toBe(200);
    expect(g.json.ok).toBe(true);
    const p = await call({ method: 'POST', headers: keyed({ 'content-type': PROOF }), body: 'abc' });
    expect(p.status).toBe(200);
    expect(p.json.body).toEqual({ bytes: 3, sha256: sha(Buffer.from('abc')) });
  });

  test.each([
    ['no key', () => {}, { host: 'probe.example' }, 401, { error: 'Readonly API key required (X-Readonly-Api-Key header)' }],
    ['a key without sql.ro', () => { keyRow.scopes = ['scratch', 'alert']; }, keyed(), 403, NO_SCOPE_403],
  ])('a refused upload (%s) is answered at once and not read: the connection is cut after the linger', async (_n, arrange, sendHeaders, status, refusal) => {
    arrange();
    LIMITS.lingerMs = 150;
    const chunk = Buffer.alloc(64 * 1024, 9);
    const PLANNED = 4000;                                    // 256 MB if the server kept reading
    let wrote = 0;
    const started = Date.now();
    const out = await new Promise((resolve, reject) => {
      let answer = null;
      let answeredAfter = null;
      let stopped = false;
      const req = http.request({ host: '127.0.0.1', port, path: PATH, method: 'POST', timeout: 8000,
        headers: { ...sendHeaders, 'content-type': PROOF } }, (res) => {
        answeredAfter = wrote;
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => { answer = { status: res.statusCode, text }; });
        res.on('error', () => {});
      });
      const stop = () => { if (stopped) return; stopped = true; resolve({ answer, answeredAfter, wrote, ms: Date.now() - started }); };
      req.on('timeout', () => { req.destroy(); reject(new Error('client timeout')); });
      req.on('error', stop);
      req.on('close', stop);
      const pump = () => {
        if (stopped || wrote >= PLANNED) return;
        wrote += 1;
        req.write(chunk, () => setTimeout(pump, 2));
      };
      pump();
    });
    expect(out.answer && out.answer.status).toBe(status);
    expect(JSON.parse(out.answer.text)).toEqual(refusal);
    expect(out.answeredAfter).toBeLessThan(200);             // answered long before the upload could finish
    expect(out.wrote).toBeLessThan(PLANNED);                 // and the rest was never taken
    expect(out.ms).toBeLessThan(5000);
    const req = captured[captured.length - 1];
    expect(req.complete).toBe(false);
    expect(req.socket.destroyed).toBe(true);
    expect(logs).toEqual([]);
  });

  test('a refused POST whose small body finishes keeps its connection', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      LIMITS.lingerMs = 100;
      const a = await call({ method: 'POST', agent, headers: { host: 'probe.example', 'content-type': PROOF }, body: 'tiny' });
      expect(a.status).toBe(401);
      await new Promise((r) => setTimeout(r, 250));          // past the linger
      const b = await call({ agent, headers: keyed() });
      expect(b.status).toBe(200);
      expect(b.reused).toBe(true);
    } finally { agent.destroy(); }
  });
});

describe('a client that leaves while auth is still looking the key up', () => {
  test('is settled as aborted at once: no 408, the abort row, no idle timer armed', async () => {
    LIMITS.idleMs = 400;
    let entered = false;
    let release;
    const held = new Promise((r) => { release = r; });
    const bound = setTimeout(() => release(), 5000);         // the lookup can never hang the suite
    keyLookupGate = async () => { entered = true; await held; };
    try {
      const client = http.request({ host: '127.0.0.1', port, path: PATH, method: 'POST', headers: keyed({ 'content-type': PROOF }) });
      client.on('error', () => {});
      client.write(Buffer.alloc(20000, 5));
      await waitFor(() => entered);
      const req = captured[captured.length - 1];
      expect(req.complete).toBe(false);
      client.destroy();
      await waitFor(() => req.destroyed);                    // aborted / close have been emitted: nothing is listening yet
      expect(logs).toEqual([]);
      const releasedAt = Date.now();
      release();
      await waitFor(() => logs.length >= 1, 1000);
      expect(Date.now() - releasedAt).toBeLessThan(300);     // at once — not after the idle bound
      expect(logs[0]).toMatchObject({ sql_text: 'POST /api/readonly/front-door', status: 'error', error_text: 'upload aborted' });
      for (const ev of ['data', 'end', 'aborted', 'close', 'error']) expect([ev, req.listenerCount(ev)]).toEqual([ev, 0]);
      await new Promise((r) => setTimeout(r, 700));          // past the idle bound: a timer left armed would write its 408 row now
      expect(logs).toHaveLength(1);
    } finally {
      clearTimeout(bound);
      release();
    }
  });

  test('a body that is complete but unread when auth returns is NOT an abort: it is hashed', async () => {
    let entered = false;
    let release;
    const held = new Promise((r) => { release = r; });
    const bound = setTimeout(() => release(), 5000);
    keyLookupGate = async () => { entered = true; await held; };
    try {
      const buf = Buffer.alloc(20000, 6);
      const pending = call({ method: 'POST', headers: keyed({ 'content-type': PROOF }), body: buf });
      await waitFor(() => entered);
      const req = captured[captured.length - 1];
      await waitFor(() => req.complete);                     // every byte has arrived; nobody has read it
      release();
      const r = await pending;
      expect(r.status).toBe(200);
      expect(r.json.body).toEqual({ bytes: buf.length, sha256: sha(buf) });
    } finally {
      clearTimeout(bound);
      release();
    }
  });
});

describe('the proof content type, and the parsers that can run ahead of this route', () => {
  const typeis = require('type-is');
  const ROOT = path.join(__dirname, '..');
  // every parser mounted WITHOUT a path, and the types it claims (body-parser's defaults where none is given)
  const PATHLESS = [
    ['server.js', "app.use(express.json({ limit: '10mb' }));", ['application/json']],
    ['server.js', 'app.use(express.urlencoded({ extended: true }));', ['application/x-www-form-urlencoded']],
    ['routes/badge-ask-route.js', "router.use(express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '12mb' }));", ['audio/*', 'application/octet-stream']],
    ['routes/badge-ask-route.js', "router.use(express.json({ limit: '64kb' }));", ['application/json']],
  ];
  const CLAIMED = [...new Set(PATHLESS.flatMap((p) => p[2]))];
  const PARSER = /(express\.(json|urlencoded|raw|text)\(|bodyParser\.|multer\(|[Bb]usboy\(|multipartBody\(|rawBodyFallback\()/;

  test('the proof type is application/vnd.yisracase.proof', () => {
    expect(PROOF).toBe('application/vnd.yisracase.proof');
  });

  test('the inventory is the whole of it: every pathless parser mount in server.js and routes/', () => {
    const found = [];
    const files = ['server.js', ...fs.readdirSync(path.join(ROOT, 'routes')).filter((n) => n.endsWith('.js')).map((n) => 'routes/' + n)];
    for (const f of files) {
      for (const line of fs.readFileSync(path.join(ROOT, f), 'utf8').split('\n')) {
        const l = line.trim();
        // a mount with no path: use( followed directly by the parser, not by a quoted path
        if (/^(app|router)\.use\(\s*[^'"`\s]/.test(l) && PARSER.test(l)) found.push([f, l.replace(/\s*\/\/.*$/, '')]);
      }
    }
    expect(found).toEqual(PATHLESS.map(([f, l]) => [f, l]));
  });

  test('server.js loads routes/ in directory order, so a pathless router parser can run ahead of this route', () => {
    expect(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8')).toMatch(/fs\.readdirSync\(routesPath\)\.forEach\(/);
  });

  test('no listed parser claims the proof type; octet-stream is claimed', () => {
    for (const [f, , types] of PATHLESS) {
      for (const sent of [PROOF, PROOF + '; charset=utf-8', PROOF.toUpperCase()]) {
        expect([f, sent, typeis.is(sent, types)]).toEqual([f, sent, false]);
      }
    }
    expect(typeis.is(PROOF, CLAIMED)).toBe(false);
    expect(typeis.is('application/octet-stream', CLAIMED)).toBe('application/octet-stream');
    expect(typeis.is('audio/wav', CLAIMED)).toBe('audio/wav');
  });

  describe('behind that pathless express.raw (a second app: the route file order production may have)', () => {
    let server2;
    let port2;
    const post = (type, buf) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: port2, path: PATH, method: 'POST', timeout: 8000,
        headers: keyed({ 'content-type': type }) }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch (_) { /* not JSON */ } resolve({ status: res.statusCode, json, text }); });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('client timeout')));
      req.on('error', reject);
      req.end(buf);
    });

    beforeAll(async () => {
      const app = express();
      app.set('trust proxy', 1);
      app.use(frontDoor.middleware());
      app.use(require('compression')());
      app.use(express.json({ limit: '10mb' }));
      app.use(express.urlencoded({ extended: true }));
      app.use((req, _res, next) => { req.db = db; captured.push(req); next(); });
      const badge = express.Router();                        // routes/badge-ask-route.js's two parser lines, as written there
      badge.use(express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '12mb' }));
      badge.use(express.json({ limit: '64kb' }));
      app.use(badge);
      app.use(router);
      server2 = http.createServer(app);
      await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
      port2 = server2.address().port;
    });
    afterAll(async () => {
      if (server2) await new Promise((resolve) => { server2.closeAllConnections(); server2.close(resolve); });
    });

    test.each(['application/octet-stream', 'audio/wav'])('%s was buffered upstream: its bytes and hash, and the note', async (type) => {
      const buf = crypto.randomBytes(300000);
      const r = await post(type, buf);
      expect(r.status).toBe(200);
      expect(r.json.body).toEqual({ bytes: 300000, sha256: sha(buf), note: 'buffered upstream' });
      expect(r.json.seen.content_type).toBe(type);
    });

    test('an empty octet-stream body is a zero-length buffer: buffered upstream, the empty hash', async () => {
      const r = await post('application/octet-stream', Buffer.alloc(0));
      expect(r.json.body).toEqual({ bytes: 0, sha256: sha(Buffer.alloc(0)), note: 'buffered upstream' });
    });

    test('the proof type passes that parser unread: streamed, no note', async () => {
      const buf = crypto.randomBytes(300000);
      const r = await post(PROOF, buf);
      expect(r.status).toBe(200);
      expect(r.json.body).toEqual({ bytes: 300000, sha256: sha(buf) });
      const big = Buffer.alloc(13 * 1024 * 1024, 4);         // past that parser's 12 MB: it never saw it
      const r2 = await post(PROOF, big);
      expect(r2.json.body).toEqual({ bytes: big.length, sha256: sha(big) });
    });

    test('JSON is still "parsed upstream" there', async () => {
      const r = await post('application/json', Buffer.from('{"a":1}'));
      expect(r.json.body).toEqual({ bytes: null, sha256: null, note: 'parsed upstream' });
    });

    test('octet-stream past 12 MB is that parser\'s own 413 — before key auth, not this route\'s answer', async () => {
      // the whole body is sent: express's final handler answers only once the request has ended
      const out = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: port2, path: PATH, method: 'POST', timeout: 8000,
          headers: { host: 'probe.example', 'content-type': 'application/octet-stream' } }, (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => resolve({ status: res.statusCode, text }));
          res.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error('client timeout')));
        req.on('error', reject);
        req.end(Buffer.alloc(12 * 1024 * 1024 + 1, 4));
      });
      expect(out.status).toBe(413);                          // no key was sent: auth never ran
      expect(out.text).not.toMatch(/Body too large \(limit/);
      expect(audits).toEqual([]);
    });
  });
});

describe('the guard\'s reach: the path and what is under it, whatever the method', () => {
  test('a sibling path is untouched; a sub-path and another method carry the guard\'s header and express\'s 404', async () => {
    const sibling = await call({ urlPath: PATH + '-x', headers: keyed() });
    expect(sibling.status).toBe(404);
    expect(sibling.headers['cache-control']).toBeUndefined();

    const under = await call({ urlPath: PATH + '/x', headers: keyed() });
    expect(under.status).toBe(404);
    expect(under.headers['cache-control']).toBe('no-store, no-transform');
    expect(under.json).toBeNull();                           // express's own "Cannot GET", not this route's JSON

    for (const method of ['PUT', 'DELETE', 'PATCH']) {
      const r = await call({ method, headers: keyed() });
      expect([method, r.status, r.headers['cache-control']]).toEqual([method, 404, 'no-store, no-transform']);
    }
    const head = await call({ method: 'HEAD', headers: keyed() });   // express answers HEAD from the GET route
    expect([head.status, head.headers['cache-control'], head.text]).toEqual([200, 'no-store, no-transform', '']);
    expect(logs.map((l) => l.sql_text)).toEqual(['HEAD /api/readonly/front-door']);

    const slash = await call({ urlPath: PATH + '/', headers: keyed() });   // non-strict routing: the route itself
    expect(slash.status).toBe(200);
    expect(slash.json.seen.path).toBe(PATH + '/');
  });
});

describe('what is never echoed, and how long a value may be', () => {
  test('every header value is cut to 300 characters; X-Forwarded-For keeps its last 20 elements', async () => {
    const long = 'h'.repeat(400);
    const xff = Array.from({ length: 25 }, (_, i) => `10.0.0.${i}`);
    xff[24] = '9'.repeat(400);
    const r = await call({ method: 'POST', body: 'x', headers: keyed({
      host: long + '.example', 'x-original-host': long, 'x-forwarded-host': long, 'x-yc-client-ip': long, 'cf-connecting-ip': long,
      'x-forwarded-for': xff.join(', '), 'x-forwarded-proto': long, 'cf-worker': long, 'content-type': 'text/' + long,
    }) });
    expect(r.status).toBe(200);
    const s = r.json.seen;
    for (const k of ['host_header', 'x_original_host', 'x_forwarded_host', 'x_yc_client_ip', 'cf_connecting_ip', 'x_forwarded_proto', 'cf_worker', 'content_type']) {
      expect([k, s[k].length]).toEqual([k, 300]);
    }
    expect(s.x_forwarded_for).toHaveLength(20);
    expect(s.x_forwarded_for[0]).toBe('10.0.0.5');
    expect(s.x_forwarded_for[19]).toBe('9'.repeat(300));
    for (const k of ['host', 'client_ip', 'req_ip']) expect([k, r.json[k].length <= 300]).toEqual([k, true]);
    expect(r.json.host).toHaveLength(300);
    expect(r.json.client_ip).toHaveLength(300);
    expect(r.text).not.toMatch(/h{301}|9{301}/);
  });

  test('the path is cut at 2000', async () => {
    const r = await call({ headers: keyed(), urlPath: PATH + '?q=' + 'p'.repeat(3000) });
    expect(r.json.seen.path).toHaveLength(2000);
  });

  test.each(['off', 'accept'])('mode %s: no credential value appears anywhere in the response', async (mode) => {
    await setMode(mode);
    const BEARER = 'Bearer eyJ-test-token-value.aaa.bbb';
    const COOKIE = 'sid=cookie-test-value-123';
    for (const method of ['GET', 'POST']) {
      const r = await call({ method, body: method === 'POST' ? 'x' : undefined, headers: keyed({
        'x-readonly-api-key': KEY + '_SUFFIXNOTE', authorization: BEARER, cookie: COOKIE, [frontDoor.HEADER]: SECRET,
        'x-api-key': 'internal-test-key-value', 'proxy-authorization': 'Basic dGVzdDp0ZXN0',
        host: 'app.4lsg.com',       // a known host: in accept the secret makes this a front-door request, and an unknown host is 421
      }) });
      expect(r.status).toBe(200);
      for (const secret of [KEY, 'SUFFIXNOTE', BEARER, 'eyJ-test-token-value', COOKIE, 'cookie-test-value-123', SECRET,
        'internal-test-key-value', 'dGVzdDp0ZXN0']) {
        expect([secret, r.text.includes(secret)]).toEqual([secret, false]);
      }
      expect(r.text).not.toMatch(/authorization|cookie|api[-_]key/i);
      expect(r.json.seen.secret_header_present).toBe(false);
      expect(Object.keys(r.json.seen)).toEqual(SEEN_KEYS);
    }
  });

  // A server WITHOUT the middleware: what the live proof would show if the
  // deletion broke — wholly, or in either of the two places a header lives.
  test.each([
    ['left in both places', () => {}],
    ['left in req.headers only', (req) => {
      for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) if (req.rawHeaders[i].toLowerCase() === frontDoor.HEADER) req.rawHeaders.splice(i, 2);
    }],
    ['left in rawHeaders only', (req) => { delete req.headers[frontDoor.HEADER]; }],
  ])('secret_header_present says true when the header is %s (the probe is not inert)', async (_n, half) => {
    const app = express();
    // node builds req.headers lazily, from rawHeaders and the header count it took at parse time: a rawHeaders
    // splice BEFORE the first read makes that read throw ("reading 'length'") — in the key check, inside an async
    // handler, so the request was never answered and this test timed out whenever nothing had read the headers
    // yet (CI, twice, 2026-12-11). Read them first: "left in req.headers only" means exactly that state.
    app.use((req, _res, next) => { req.db = db; void req.headers; half(req); next(); });
    app.use(router);
    const s = http.createServer(app);
    await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${s.address().port}${PATH}`, {
        headers: { 'x-readonly-api-key': KEY, [frontDoor.HEADER]: SECRET }, signal: AbortSignal.timeout(8000) });
      const text = await res.text();
      expect(JSON.parse(text).seen.secret_header_present).toBe(true);
      expect(text).not.toContain(SECRET);
    } finally {
      await new Promise((resolve) => { s.closeAllConnections(); s.close(resolve); });
    }
  }, 20000);   // above the request's own 8 s limit: under load jest's 5 s default ended the test first and the request outlived it
});

// LAST IN THIS FILE, and it must stay last: a tenant object, once made, cannot
// be unmade, and with two of them every request above (which runs outside any
// tenant's ambient, as this harness has none) would no longer be the one
// tenant's.
describe('the tenant field with a second tenant in the registry', () => {
  test('tenant is the request\'s own: a second registry tenant reads as itself, not as the implicit one', async () => {
    const second = tenantLib._test({ add: { id: 2, slug: 'second' } });
    const was = entered;
    entered = () => second;
    try {
      // T8c: with two tenant objects the gate refuses a loopback call that names no tenant —
      // so this one names its tenant the way the app's own self-calls do (lib/loopbackTenant.js)
      const r = await call({ headers: keyed(require('../lib/loopbackTenant').headersFor(second)) });
      expect(r.status).toBe(200);
      expect(r.json.tenant).toEqual({ id: 2, slug: 'second' });
    } finally { entered = was; }
  });

  test('host_kind is judged among the hosts of the tenant the request was entered as: its own app, public and portal hosts — never tenant 1\'s, and tenant 1 never its', async () => {
    const second = tenantLib.all().find((t) => t.id === 2) || tenantLib._test({ add: { id: 2, slug: 'second' } });
    const selfCall = (t, host) => call({ headers: keyed({ ...require('../lib/loopbackTenant').headersFor(t), host }) });
    const kindAs = async (t, host) => {
      const was = entered;
      entered = () => t;
      try {
        const r = await selfCall(t, host);
        expect([r.status, r.json.host, r.json.tenant]).toEqual([200, host, { id: t.id, slug: t.slug }]);
        return r.json.host_kind;
      } finally { entered = was; }
    };
    const SECOND_SETTINGS = { app_url: 'https://legacy.second.test' };
    const publicHosts = require('../lib/publicHosts');
    firmConfig._test({ tenant: second, db: { query: async (_sql, params) => [params[0].filter((k) => SECOND_SETTINGS[k] !== undefined).map((k) => ({ key: k, value: SECOND_SETTINGS[k] }))] } });
    await firmConfig.prime(second);
    publicHosts._test({ tenant: second, rows: [
      { id: 1, hostname: 'www.second-firm.test', role: 'public', is_primary: 1, redirect_to_primary: 0 },
      { id: 2, hostname: 'second.platform.test', role: 'app', is_primary: 1, redirect_to_primary: 0 },
      { id: 3, hostname: 'portal.second-firm.test', role: 'portal', is_primary: 0, redirect_to_primary: 0 },
    ] });
    try {
      // tenant 2 on its own names
      expect(await kindAs(second, 'second.platform.test')).toBe('app');
      expect(await kindAs(second, 'legacy.second.test')).toBe('app');          // the host of its own app_url setting
      expect(await kindAs(second, 'www.second-firm.test')).toBe('public');
      expect(await kindAs(second, 'portal.second-firm.test')).toBe('portal');
      expect(await kindAs(second, 'other.example')).toBe('unknown');
      // tenant 2 asked about tenant 1's names (a row, a portal row, the app_url host)
      expect(await kindAs(second, '4lsg.com')).toBe('unknown');
      expect(await kindAs(second, 'portal.vmc.example')).toBe('unknown');
      expect(await kindAs(second, 'app.4lsg.com')).toBe('unknown');
      // tenant 1: its own as before, tenant 2's unknown
      const one = tenantLib.implicit();
      expect(await kindAs(one, '4lsg.com')).toBe('public');
      expect(await kindAs(one, 'portal.vmc.example')).toBe('portal');
      expect(await kindAs(one, 'app.4lsg.com')).toBe('app');
      expect(await kindAs(one, 'second.platform.test')).toBe('unknown');
      expect(await kindAs(one, 'legacy.second.test')).toBe('unknown');
      expect(await kindAs(one, 'www.second-firm.test')).toBe('unknown');
      // tenant 2's list not loaded yet: unknown, on its own app host too
      publicHosts._test({ tenant: second, resetCache: true });
      publicHosts._test({ tenant: second, db: { query: () => new Promise(() => {}) } });
      expect(await kindAs(second, 'second.platform.test')).toBe('unknown');
      expect(await kindAs(second, 'legacy.second.test')).toBe('unknown');
      expect(await kindAs(one, 'app.4lsg.com')).toBe('app');
    } finally {
      publicHosts._test({ tenant: second, db: null });
      publicHosts._test({ tenant: second, resetCache: true });
      firmConfig._test({ tenant: second, db: null });
    }
  });
});
