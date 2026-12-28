/**
 * POST /workflows/test-step — a live test of a webhook step that uses a stored
 * credential is held to the address-shape rule (lib/credentialUrlTemplate.js)
 * like a real run: the route hands the executor the step's url AS WRITTEN in
 * the request, and the variables the caller supplies fill in one piece each.
 *
 * The real router, the real preview resolver, the real lib/job_executor and
 * lib/webhookExecutor. Only the auth middleware is replaced (it sets req.auth
 * to a capability holder) and `fetch` is a stub, so "nothing was sent" is a
 * count of calls. `db` answers the one credentials read and throws on anything
 * else. Hosts, paths and the key are placeholders.
 *
 *   npx jest tests/credentialUrlTemplate.route.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);

let mockAuth = null;
jest.mock('../lib/auth.jwtOrApiKey', () => jest.fn((req, _res, next) => { req.auth = mockAuth; next(); }));

const http = require('http');
const express = require('express');
const firmConfig = require('../lib/firmConfig');

const ADMIN = { type: 'jwt', userId: 1, username: 'admin', roles: ['admin', 'staff', 'attorney'] };
const API = 'https://api.example.net';
const KEY = 'fake-key-for-tests';
const TEMPLATE = `${API}/api/things/{{thing_id}}/file?n={{n}}`;

const db = {
  query: async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM credentials WHERE id = \?/.test(s) && Number(params[0]) === 10) {
      return [[{ id: 10, name: 'Outside API', type: 'api_key', config: { key: KEY, header: 'x-api-key' },
        allowed_urls: [`${API}/*`], access_token: null, oauth_status: null, verbose: 0, system_only: 0 }]];
    }
    throw new Error(`route harness: unrecognized SQL — ${s.slice(0, 160)}`);
  },
};

let server, fetchSpy, cfgSpy;
beforeAll((done) => {
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/workflows'));
  server = app.listen(0, '127.0.0.1', done);
});
afterAll((done) => { for (const m of ['log', 'warn', 'error']) console[m].mockRestore(); server.close(done); });
beforeEach(() => {
  mockAuth = ADMIN;
  cfgSpy = jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => (k === 'app_url' ? 'https://app.example.com' : undefined));
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('{"ok":true}', {
    status: 200, headers: { 'content-type': 'application/json' },
  }));
});
afterEach(() => { fetchSpy.mockRestore(); cfgSpy.mockRestore(); });

// The test's own request goes out on node's http, so the fetch stub sees only what the step sends.
function testStep(config, variables) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ step: { type: 'webhook', config }, variables });
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/workflows/test-step', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}
const step = (over = {}) => ({ url: TEMPLATE, method: 'GET', credential_id: 10, ...over });

describe('POST /workflows/test-step: a credentialed live test keeps the address the step wrote', () => {
  test('clean values: one request, to the expected address, with the key', async () => {
    const r = await testStep(step(), { thing_id: '42', n: 'Ann Lee' });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(fetchSpy.mock.calls.map((c) => c[0])).toEqual([`${API}/api/things/42/file?n=Ann Lee`]);
    expect(fetchSpy.mock.calls[0][1].headers['x-api-key']).toBe(KEY);
  });

  test.each([
    ['a second path segment', { thing_id: '42/other', n: '1' }],
    ['a query string from the path value', { thing_id: '42/file?n=9', n: '1' }],
    ['an empty path value', { thing_id: '', n: '1' }],
    ['a second query parameter', { thing_id: '42', n: '1&m=2' }],
    ['a fragment', { thing_id: '42', n: '1#' }],
  ])('%s: refused, nothing fetched', async (_n, variables) => {
    const r = await testStep(step(), variables);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.body.success).toBe(false);
    expect(r.body.error).toMatch(/refused, nothing was sent — /);
  });

  test('a url_template in the request does not stand in for the address as written', async () => {
    // As a literal the split address would fit, and as a variable that holds one.
    const fits = `${API}/api/things/{{a}}/{{b}}/file?n={{n}}`;
    const variables = { thing_id: '42/other', n: '1', tpl: fits };
    for (const url_template of [fits, '{{tpl}}', `${API}/api/things/42/other/file?n=1`]) {
      const r = await testStep(step({ url_template }), variables);
      expect(r.body.success).toBe(false);
      expect(r.body.error).toMatch(/refused, nothing was sent — /);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('a config sent as JSON text is read the same way', async () => {
    const r = await testStep(JSON.stringify(step()), { thing_id: '42/other', n: '1' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.body.error).toMatch(/refused, nothing was sent — /);
    expect((await testStep(JSON.stringify(step()), { thing_id: '42', n: '1' })).body.success).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test('no credential: the resolved address is requested as before', async () => {
    const r = await testStep({ url: TEMPLATE, method: 'GET' }, { thing_id: '42/other', n: '1&m=2' });
    expect(r.body.success).toBe(true);
    expect(fetchSpy.mock.calls.map((c) => c[0])).toEqual([`${API}/api/things/42/other/file?n=1&m=2`]);
  });
});
