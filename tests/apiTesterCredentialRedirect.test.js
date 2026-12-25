/**
 * Automation credential security S1b (2026-12-24) — the SU API Tester and
 * redirects under a credential.
 *
 * routes/admin.apiTester.js sent follow_redirects requests with node's own
 * redirect:'follow', which drops only Authorization across origins: a
 * credential riding x-api-key went to whatever host a 3xx named. Under a
 * credential, follow now means fetchWithCredential (GET only, inside the
 * credential's allowed URLs).
 *
 * The REAL router behind the real superuser gate, real HTTP servers on
 * 127.0.0.1 for the targets. Two stand-ins, neither the module under test:
 *   - lib/ssrfGuard.assertSafeUrl is replaced by a parse-only version — the
 *     real one refuses loopback, which is where the test servers live. It
 *     records what it was asked and refuses one marked path, so the tests can
 *     show the gate runs on every hop;
 *   - `db` is a scripted object (the schema DDL, the audit insert, the one
 *     credentials SELECT).
 * No secret here is real.
 */
'use strict';

process.env.JWT_SECRET = 'api-tester-redirect-test-secret';
process.env.SU_RATE_LIMIT_API_TESTER = '10000';

// Parse-only, plus ONE refusal the tests can aim at: a path under /private/
// stands in for "an address the real gate refuses".
const mockGated = [];
jest.mock('../lib/ssrfGuard', () => ({
  ...jest.requireActual('../lib/ssrfGuard'),
  assertSafeUrl: async (u) => {
    const url = new URL(u);
    mockGated.push(url.pathname);
    if (url.pathname.startsWith('/v1/private/')) throw new Error('Blocked: private address');
    return { url };
  },
}));

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { mintElevationToken } = require('../lib/auth.superuser');

const KEY = 'fake-key-for-tests';

function listen(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, key: req.headers['x-api-key'] || null, auth: req.headers.authorization || null, other: req.headers['x-other'] || null, body });
        handler(req, res);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }));
  });
}
const close = (s) => new Promise((r) => { s.server.closeAllConnections(); s.server.close(r); });
const json = (res, obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

let inside, outside, insideHandler, app, appServer, audits;
const IN = () => `http://127.0.0.1:${inside.port}`;
const OUT = () => `http://localhost:${outside.port}`;     // another origin, same machine

let credRow, savedRow;
const db = {
  query: async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^CREATE TABLE IF NOT EXISTS|^ALTER TABLE|^CREATE INDEX/i.test(s)) return [{}];
    if (/INSERT INTO admin_audit_log/i.test(s)) { audits.push(params); return [{ insertId: 1 }]; }
    if (/jwt_api_audit_log/i.test(s)) return [{ insertId: 1 }];
    if (/FROM api_saved_requests WHERE id = \?/.test(s)) return [[savedRow && Number(params[0]) === savedRow.id ? savedRow : undefined]];
    if (/FROM credentials WHERE id = \?/.test(s)) return [[credRow && Number(params[0]) === credRow.id ? credRow : undefined]];
    throw new Error('unscripted: ' + s);
  },
};

beforeAll(async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  outside = await listen((req, res) => json(res, { where: 'outside', path: req.url }));
  inside = await listen((req, res) => insideHandler(req, res));
  app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/admin.apiTester'));
  await new Promise((r) => { appServer = app.listen(0, '127.0.0.1', r); });
});
afterAll(async () => {
  console.warn.mockRestore();
  await close(inside); await close(outside);
  await new Promise((r) => { appServer.closeAllConnections(); appServer.close(r); });
});
beforeEach(() => {
  inside.seen.length = 0; outside.seen.length = 0; audits = []; mockGated.length = 0; savedRow = null;
  insideHandler = (req, res) => json(res, { where: 'inside', path: req.url });
  credRow = { id: 10, name: 'Test key', type: 'api_key', config: { key: KEY, header: 'x-api-key' },
    allowed_urls: [`${IN()}/v1/*`], access_token: null, oauth_status: null, verbose: 0 };
});

function send(body, path = '/admin/api-tester/send-request') {
  const token = jwt.sign({ sub: 6, username: 'IT', user_type: 1, user_auth: 'authorized', roles: ['su'], aud: 'staff' },
    process.env.JWT_SECRET, { expiresIn: '5m' });
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: appServer.address().port, path, method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'x-su-elevation': mintElevationToken(6), 'content-type': 'application/json' } },
    (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

describe('API Tester: follow_redirects under a credential', () => {
  test('the harness reaches the target with the credential (no redirect)', async () => {
    const r = await send({ method: 'GET', url: `${IN()}/v1/a`, credential_id: 10, follow_redirects: true });
    expect(r.status).toBe(200);
    expect(r.body.http_status).toBe(200);
    expect(r.body.credential_injected).toBe(true);
    expect(inside.seen).toEqual([expect.objectContaining({ url: '/v1/a', key: KEY })]);
  });

  test('a redirect to another origin is NOT followed: the key never leaves, the Location is surfaced', async () => {
    insideHandler = (req, res) => { res.writeHead(302, { location: `${OUT()}/steal` }); res.end(); };
    const r = await send({ method: 'GET', url: `${IN()}/v1/a`, credential_id: 10, follow_redirects: true });
    expect(r.status).toBe(200);
    expect(r.body.http_status).toBe(302);
    expect(r.body.redirect_location).toBe(`${OUT()}/steal`);
    expect(outside.seen).toEqual([]);
    expect(inside.seen).toHaveLength(1);
    // …and the audit row records where it pointed.
    expect(audits).toHaveLength(1);
    const details = JSON.parse(audits[0][audits[0].length - 1]);
    expect(details).toMatchObject({ target_status_code: 302, redirect_location: `${OUT()}/steal`, credential_injected: true });
  });

  test('a SAVED request (follow on by default) is held to the same rule', async () => {
    savedRow = { id: 3, name: 'saved', method: 'GET', url: `${IN()}/v1/a`, headers: null, body: null,
      content_type: null, credential_id: 10, follow_redirects: 1 };
    insideHandler = (req, res) => { res.writeHead(302, { location: `${OUT()}/steal` }); res.end(); };
    const r = await send({}, '/admin/api-tester/saved/3/run');
    expect(r.body.http_status).toBe(302);
    expect(r.body.redirect_location).toBe(`${OUT()}/steal`);
    expect(inside.seen).toEqual([expect.objectContaining({ url: '/v1/a', key: KEY })]);
    expect(outside.seen).toEqual([]);
  });

  test('a saved request with follow on DOES follow inside the allowed URLs', async () => {
    savedRow = { id: 3, name: 'saved', method: 'GET', url: `${IN()}/v1/a`, headers: null, body: null,
      content_type: null, credential_id: 10, follow_redirects: 1 };
    insideHandler = (req, res) => { if (req.url === '/v1/a') { res.writeHead(302, { location: '/v1/b' }); res.end(); } else json(res, { path: req.url }); };
    const r = await send({}, '/admin/api-tester/saved/3/run');
    expect(r.body.http_status).toBe(200);
    expect(inside.seen.map((x) => x.url)).toEqual(['/v1/a', '/v1/b']);
  });

  test('every hop passes the SSRF gate: an in-scope hop the gate refuses is not requested', async () => {
    insideHandler = (req, res) => { if (req.url === '/v1/a') { res.writeHead(302, { location: '/v1/private/x' }); res.end(); } else json(res, { leaked: true }); };
    const r = await send({ method: 'GET', url: `${IN()}/v1/a`, credential_id: 10, follow_redirects: true });
    expect(r.body.http_status).toBe(0);
    expect(r.body.error).toMatch(/Blocked: private address/);
    expect(inside.seen.map((s) => s.url)).toEqual(['/v1/a']);
    expect(mockGated).toEqual(['/v1/a', '/v1/a', '/v1/private/x']);   // the route's own check, then each hop
  });

  test('the timeout covers the hops: a second hop that never answers ends the request', async () => {
    insideHandler = (req, res) => { if (req.url === '/v1/a') { res.writeHead(302, { location: '/v1/stall' }); res.end(); } /* /v1/stall: no answer */ };
    const t0 = Date.now();
    const r = await send({ method: 'GET', url: `${IN()}/v1/a`, credential_id: 10, follow_redirects: true, timeout_ms: 400 });
    expect(r.body.http_status).toBe(0);
    expect(r.body.error_type).toBe('timeout');
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(inside.seen.map((s) => s.url)).toEqual(['/v1/a', '/v1/stall']);
  });

  test('a header typed in another case does not ride beside the credential\'s', async () => {
    await send({ method: 'GET', url: `${IN()}/v1/a`, credential_id: 10,
      headers: { 'X-API-Key': 'typed', 'X-Other': 'kept', Authorization: 'Bearer typed-by-the-user' } });
    // Only the name the credential sets is dropped; every other typed header arrives.
    expect(inside.seen).toEqual([expect.objectContaining({ key: KEY, other: 'kept', auth: 'Bearer typed-by-the-user' })]);
  });

  test('a relative Location after a followed hop is resolved against the hop that answered', async () => {
    credRow.allowed_urls = [`${IN()}/v1/a`, `${IN()}/v1/sub/b`];
    insideHandler = (req, res) => {
      if (req.url === '/v1/a') { res.writeHead(302, { location: '/v1/sub/b' }); res.end(); }
      else { res.writeHead(302, { location: 'c?x=1' }); res.end(); }      // out of scope: comes back
    };
    const r = await send({ method: 'GET', url: `${IN()}/v1/a`, credential_id: 10, follow_redirects: true });
    expect(r.body.http_status).toBe(302);
    expect(r.body.redirect_location).toBe(`${IN()}/v1/sub/c?x=1`);
    expect(inside.seen.map((x) => x.url)).toEqual(['/v1/a', '/v1/sub/b']);
  });

  test('a GET redirect inside the allowed URLs is followed with the key', async () => {
    insideHandler = (req, res) => { if (req.url === '/v1/a') { res.writeHead(302, { location: '/v1/b' }); res.end(); } else json(res, { path: req.url }); };
    const r = await send({ method: 'GET', url: `${IN()}/v1/a`, credential_id: 10, follow_redirects: true });
    expect(r.body.http_status).toBe(200);
    expect(JSON.parse(r.body.body)).toEqual({ path: '/v1/b' });
    expect(r.body.redirect_location).toBeNull();
    expect(inside.seen.map((s) => [s.url, s.key])).toEqual([['/v1/a', KEY], ['/v1/b', KEY]]);
  });

  test('a POST redirect is not re-sent under a credential', async () => {
    insideHandler = (req, res) => { if (req.url === '/v1/a') { res.writeHead(302, { location: '/v1/b' }); res.end(); } else json(res, {}); };
    const r = await send({ method: 'POST', url: `${IN()}/v1/a`, body: '{}', credential_id: 10, follow_redirects: true });
    expect(r.body.http_status).toBe(302);
    expect(r.body.redirect_location).toBe(`${IN()}/v1/b`);   // resolved to an absolute address
    expect(inside.seen.map((s) => s.url)).toEqual(['/v1/a']);
  });

  test('without a credential, follow_redirects follows anywhere, POST included (the Apps Script case)', async () => {
    insideHandler = (req, res) => { res.writeHead(302, { location: `${OUT()}/landed` }); res.end(); };
    const r = await send({ method: 'POST', url: `${IN()}/exec`, body: '{}', follow_redirects: true });
    expect(r.body.http_status).toBe(200);
    expect(JSON.parse(r.body.body)).toEqual({ where: 'outside', path: '/landed' });
    expect(outside.seen).toEqual([expect.objectContaining({ url: '/landed', key: null })]);
  });

  test('follow_redirects off: one request, the 3xx and its Location, as before', async () => {
    insideHandler = (req, res) => { res.writeHead(302, { location: '/v1/b' }); res.end(); };
    const r = await send({ method: 'GET', url: `${IN()}/v1/a`, credential_id: 10, follow_redirects: false });
    expect(r.body.http_status).toBe(302);
    expect(r.body.redirect_location).toBe(`${IN()}/v1/b`);   // resolved to an absolute address
    expect(inside.seen).toHaveLength(1);
  });

  test('a credential refused for the URL is still a 400 before anything is sent', async () => {
    const r = await send({ method: 'GET', url: `${OUT()}/v1/a`, credential_id: 10, follow_redirects: true });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/rejected for this URL/);
    expect(outside.seen).toEqual([]);
  });

  // S2 (2026-12-25): a credential marked system_only is not the tester's to use —
  // a direct request and a saved one alike, and even a superuser.
  test('a system-only credential is refused: 400, nothing sent, the audit row says why', async () => {
    credRow.system_only = 1;
    const r = await send({ method: 'GET', url: `${IN()}/v1/a`, credential_id: 10 });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/Credential 10 not found, or reserved for a built-in integration \(system only\)/);
    savedRow = { id: 3, name: 'saved', method: 'GET', url: `${IN()}/v1/a`, headers: null, body: null,
      content_type: null, credential_id: 10, follow_redirects: 1 };
    const saved = await send({}, '/admin/api-tester/saved/3/run');
    expect(saved.status).toBe(400);
    expect(saved.body.error).toMatch(/reserved for a built-in integration/);
    expect(inside.seen).toEqual([]);
    expect(audits).toHaveLength(2);
    for (const a of audits) expect(JSON.stringify(a)).toMatch(/reserved for a built-in integration/);
  });
});
