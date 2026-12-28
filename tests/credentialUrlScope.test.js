/**
 * Automation credential security S1 (2026-12-24) — where a stored credential
 * may be sent.
 *
 *   - lib/credentialInjection: allowed_urls matching on PARSED urls (exact
 *     scheme, host and port; a path, or a path prefix under one trailing *),
 *     an empty list allows nothing, the internal type's port is exact;
 *   - redirects under a credential stay inside its allowed URLs
 *     (fetchWithCredential) — over real HTTP servers on 127.0.0.1, because the
 *     thing being proven is what node's fetch does with a header;
 *   - lib/webhookExecutor and lib/actionDispatchers deliverHttp: a step that
 *     names a credential it may not use sends NOTHING;
 *   - routes/api.credentials.js refuses an allowed_urls entry the matcher
 *     cannot parse (real router, SU harness as in tests/secretAtRest.test.js).
 *
 * No database: `db` is a scripted object answering the one credentials SELECT.
 * No secret here is real.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-credential-scope';
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY
  || require('crypto').randomBytes(32).toString('hex');

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const ci = require('../lib/credentialInjection');
const { executeWebhook: sendWebhook } = require('../lib/webhookExecutor');
// Every url in this file is literal, and a literal url is its own template
// (lib/credentialUrlTemplate.js; tests/credentialUrlTemplate.test.js).
const executeWebhook = (db, opts) => sendWebhook(db, { url_template: opts.url, ...opts });
const actionDispatchers = require('../lib/actionDispatchers');
const guardedFetch = require('../lib/guardedFetch');
const { isBlockedIp } = require('../lib/ssrfGuard');
const { mintElevationToken } = require('../lib/auth.superuser');

const KEY = 'fake-key-for-tests';

beforeAll(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterAll(() => { console.warn.mockRestore(); });

// ─────────────────────────────────────────────────────────────────────────────
// The matcher
// ─────────────────────────────────────────────────────────────────────────────

describe('allowed_urls matching', () => {
  const cred = (patterns, type = 'basic') => ({ id: 16, name: 'c', type, allowed_urls: patterns });
  const ok = (patterns, url) => ci.checkUrlScope(cred(patterns), url).ok;
  const MIGADU = ['https://api.migadu.com/v1/*'];

  test.each([
    'https://api.migadu.com/v1/a',
    'https://api.migadu.com/v1/',
    'https://api.migadu.com/v1/domains/x/mailboxes?page=2',
    'https://api.migadu.com:443/v1/a',           // the default port is no port
    'https://API.MIGADU.COM/v1/a',               // hosts compare case-insensitively
    'https://api.migadu.com/v1/a%20b',
    'https://api.migadu.com/v1/a?q=two words\\and a backslash',   // a query cannot move host or path
    'https://api.migadu.com/v1/a?next=/../x',
    'https://api.migadu.com/v1/a#/../x',
  ])('allowed: %s', (url) => { expect(ok(MIGADU, url)).toBe(true); });

  test.each([
    ['a dot is not a wildcard',            'https://apixmigadu.com/v1/a'],
    ['a longer host',                      'https://api.migadu.com.evil.test/v1/a'],
    ['a shorter host',                     'https://migadu.com/v1/a'],
    ['userinfo naming the host',           'https://api.migadu.com@evil.test/v1/a'],
    ['userinfo on the right host',         'https://user:pw@api.migadu.com/v1/a'],
    ['another port',                       'https://api.migadu.com:8443/v1/a'],
    ['another scheme',                     'http://api.migadu.com/v1/a'],
    ['dot-segments',                       'https://api.migadu.com/v1/../../x'],
    ['dot-segments that stay inside',      'https://api.migadu.com/v1/a/../b'],
    ['a single dot segment',               'https://api.migadu.com/v1/./a'],
    ['encoded dot-segments',               'https://api.migadu.com/v1/%2e%2e/x'],
    ['half-encoded dot-segments',          'https://api.migadu.com/v1/.%2E/x'],
    ['dot-segments behind encoded slashes','https://api.migadu.com/v1/a%2f..%2f..%2fx'],
    ['dot-segments behind a backslash',    'https://api.migadu.com/v1/a%5c..%5cx'],
    ['a raw backslash',                    'https://api.migadu.com\\@evil.test/v1/a'],
    ['a path that will not decode',        'https://api.migadu.com/v1/%zz'],
    ['outside the prefix',                 'https://api.migadu.com/v2/a'],
    ['the prefix without its slash',       'https://api.migadu.com/v1'],
    ['a prefix look-alike',                'https://api.migadu.com/v1x/a'],
    ['the prefix later in the path',       'https://api.migadu.com/x/v1/a'],
    ['whitespace',                         'https://api.migadu.com/v1/a b'],
    ['a newline',                          'https://api.migadu.com/v1/a\nx'],
    ['a newline inside the host',          'https://api.mi\ngadu.com/v1/a'],
    ['a query mark smuggling the host',    'https://evil.test/?https://api.migadu.com/v1/a'],
    ['a fragment smuggling the host',      'https://evil.test/#https://api.migadu.com/v1/a'],
    ['not a url',                          'api.migadu.com/v1/a'],
    ['one slash after the scheme',         'https:/api.migadu.com/v1/a'],
    ['one slash, dot-segments',            'https:/api.migadu.com/v1/a/../b'],
    ['no slash, encoded dot-segments',     'https:api.migadu.com/v1/%2e%2e/v1/b'],
    ['one slash, encoded-slash segments',  'https:/api.migadu.com/v1/a%2f..%2fb'],
    ['three slashes',                      'https:///api.migadu.com/v1/a'],
    ['empty',                              ''],
  ])('refused — %s', (_why, url) => { expect(ok(MIGADU, url)).toBe(false); });

  test('a pattern without * is one path, any query', () => {
    const P = ['https://app.example.test/api/appts/cancel'];
    expect(ok(P, 'https://app.example.test/api/appts/cancel')).toBe(true);
    expect(ok(P, 'https://app.example.test/api/appts/cancel?x=1')).toBe(true);
    expect(ok(P, 'https://app.example.test/api/appts/cancel/more')).toBe(false);
    expect(ok(P, 'https://app.example.test/api/appts/cancelx')).toBe(false);
  });

  test('a prefix that does not end in / is a plain string prefix of the path', () => {
    const P = ['https://app.example.test/api/contact-phones*'];
    expect(ok(P, 'https://app.example.test/api/contact-phones')).toBe(true);
    expect(ok(P, 'https://app.example.test/api/contact-phones/4')).toBe(true);
    expect(ok(P, 'https://app.example.test/api/contacts')).toBe(false);
  });

  test('any one matching pattern allows; an unparseable entry allows nothing', () => {
    const P = ['https://*.example.test/*', 'https://b.example.test/*'];
    expect(ok(P, 'https://b.example.test/x')).toBe(true);
    expect(ok(P, 'https://a.example.test/x')).toBe(false);
    expect(ok(['https://b.example.test*'], 'https://b.example.test.evil.test/')).toBe(false);
    expect(ok(['*'], 'https://anything.test/')).toBe(false);
  });

  test('the list stored as a JSON string is read the same way', () => {
    const c = { id: 1, name: 'c', type: 'bearer', allowed_urls: JSON.stringify(MIGADU) };
    expect(ci.checkUrlScope(c, 'https://api.migadu.com/v1/a').ok).toBe(true);
    expect(ci.checkUrlScope(c, 'https://apixmigadu.com/v1/a').ok).toBe(false);
  });

  test.each(['bearer', 'api_key', 'basic', 'oauth2'])('%s with no allowed URLs allows nothing', (type) => {
    for (const list of [null, undefined, []]) {
      const r = ci.checkUrlScope({ id: 13, name: 'z', type, allowed_urls: list }, 'https://sign.zoho.com/api/v1/x');
      expect(r.ok).toBe(false);
      expect(r.reason).toMatch(/no allowed URLs/);
    }
  });

  test('every allowed_urls value live on 2026-12-24 is a valid pattern', () => {
    const LIVE = [
      'https://app.clio.com/*', 'https://api.dropboxapi.com/*', 'https://content.dropboxapi.com/*',
      'https://notify.dropboxapi.com/*', 'https://platform.ringcentral.com/*', 'https://media.ringcentral.com/*',
      'https://api.openphone.com/*', 'https://share.quo.com/*', 'https://api.quo.com/*',
      'https://gmail.googleapis.com/*', 'https://oauth2.googleapis.com/*', 'https://www.googleapis.com/*',
      'https://calendar.googleapis.com/*', 'https://people.googleapis.com/*', 'https://api.anthropic.com/*',
      'https://api.assemblyai.com/*', 'https://api.migadu.com/v1/*',
    ];
    expect(ci.validateAllowedUrls(LIVE)).toBeNull();
    expect(ok(LIVE, 'https://app.clio.com/api/v4/tasks/77.json?fields=status')).toBe(true);
    expect(ok(LIVE, 'https://www.googleapis.com/calendar/v3/freeBusy')).toBe(true);
  });

  test('a megabyte of url is answered at once (no backtracking)', () => {
    const big = 'https://api.migadu.com/v1/' + 'a/'.repeat(250000) + '%2e%2e';
    const dots = 'https://api.migadu.com/v1/' + '.'.repeat(500000);
    const t0 = Date.now();
    expect(ok(MIGADU, big)).toBe(false);
    expect(ok(MIGADU, dots)).toBe(true);        // one long segment of dots is a name, not ..
    expect(ci.validateAllowedUrls(['https://x.test/' + 'a'.repeat(500000) + '*'])).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe('validateAllowedUrls (save time)', () => {
  test('null, undefined and [] are valid values', () => {
    expect(ci.validateAllowedUrls(null)).toBeNull();
    expect(ci.validateAllowedUrls(undefined)).toBeNull();
    expect(ci.validateAllowedUrls([])).toBeNull();
  });
  test.each([
    ['not an array',            'https://a.test/*'],
    ['a host wildcard',         ['https://*.a.test/*']],
    ['a * mid-path',            ['https://a.test/*/x']],
    ['two *',                   ['https://a.test/**']],
    ['no path',                 ['https://a.test']],
    ['host glued to *',         ['https://a.test*']],
    ['a query',                 ['https://a.test/x?y=1']],
    ['a fragment',              ['https://a.test/x#y']],
    ['userinfo',                ['https://u:p@a.test/*']],
    ['another scheme',          ['ftp://a.test/*']],
    ['dot-segments',            ['https://a.test/a/../*']],
    ['encoded dot-segments',    ['https://a.test/%2e%2e/*']],
    ['a space',                 ['https://a.test/a b/*']],
    ['a path the parser rewrites', ['https://a.test/\u00e9/*']],
    ['a non-string entry',      [['https://a.test/*']]],
    ['an empty entry',          ['']],
    ['bare *',                  ['*']],
  ])('refused — %s', (_why, value) => {
    expect(typeof ci.validateAllowedUrls(value)).toBe('string');
  });
  test('the message names the entry', () => {
    expect(ci.validateAllowedUrls(['https://a.test/*', 'https://*.b.test/*'])).toMatch(/entry 2 \(https:\/\/\*\.b\.test\/\*\)/);
  });
});

describe('internal credential (no allowed URLs): the app origin, exactly', () => {
  const firmConfig = require('../lib/firmConfig');
  let spy;
  const internal = { id: 1, name: 'internal', type: 'internal', allowed_urls: null };
  afterEach(() => { if (spy) spy.mockRestore(); });
  const withApp = (appUrl) => {
    spy = jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => (k === 'app_url' ? appUrl : undefined));
  };
  test('same origin passes; another port, host, scheme or a userinfo does not', () => {
    withApp('https://app.example.test');
    const ok = (u) => ci.checkUrlScope(internal, u).ok;
    expect(ok('https://app.example.test/api/intake/contact')).toBe(true);
    expect(ok('https://app.example.test:443/api/x')).toBe(true);
    expect(ok('https://app.example.test:8443/api/x')).toBe(false);
    expect(ok('https://app.example.test.evil.test/api/x')).toBe(false);
    expect(ok('http://app.example.test/api/x')).toBe(false);
    expect(ok('https://u:p@app.example.test/api/x')).toBe(false);
  });
  test('a pinned port is required', () => {
    withApp('http://localhost:8080');
    expect(ci.checkUrlScope(internal, 'http://localhost:8080/api/x').ok).toBe(true);
    expect(ci.checkUrlScope(internal, 'http://localhost/api/x').ok).toBe(false);
  });
});

describe('buildAuthHeaders builds no header from a missing secret', () => {
  const firmConfig = require('../lib/firmConfig');
  const URL_ = 'https://api.example.test/v1/x';
  const row = (type, config) => ({ id: 10, name: 'c', type, config, allowed_urls: ['https://api.example.test/*'] });
  test.each([
    ['api_key, empty config',  'api_key', {}],
    ['api_key, null config',   'api_key', null],
    ['api_key, empty key',     'api_key', { key: '', header: 'x-api-key' }],
    ['bearer, no token',       'bearer',  {}],
    ['bearer, empty token',    'bearer',  { token: '' }],
    ['basic, empty config',    'basic',   {}],
    ['basic, no username',     'basic',   { password: 'p' }],
    ['basic, numeric password','basic',   { username: 'u', password: 123 }],
    ['basic, numeric username','basic',   { username: 1, password: 'p' }],
    ['api_key, numeric key',   'api_key', { key: 123 }],
  ])('%s → {}', (_why, type, config) => {
    expect(ci.buildAuthHeaders(row(type, config), URL_)).toStrictEqual({});   // strict: toEqual passes { k: undefined }
  });
  test('complete configs still build; basic with no password sends "user:"', () => {
    expect(ci.buildAuthHeaders(row('api_key', { key: KEY }), URL_)).toEqual({ 'x-api-key': KEY });
    expect(ci.buildAuthHeaders(row('api_key', { key: KEY, header: 'X-Other' }), URL_)).toEqual({ 'X-Other': KEY });
    expect(ci.buildAuthHeaders(row('bearer', { token: KEY }), URL_)).toEqual({ Authorization: `Bearer ${KEY}` });
    expect(ci.buildAuthHeaders(row('basic', { username: 'u', password: 'p' }), URL_))
      .toEqual({ Authorization: 'Basic ' + Buffer.from('u:p').toString('base64') });
    expect(ci.buildAuthHeaders(row('basic', { username: 'u' }), URL_))
      .toEqual({ Authorization: 'Basic ' + Buffer.from('u:').toString('base64') });
    expect(ci.buildAuthHeaders(row('basic', { username: 'u', password: null }), URL_))
      .toEqual({ Authorization: 'Basic ' + Buffer.from('u:').toString('base64') });
  });
  test('internal with no internal key configured → {}', () => {
    const spy = jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => (k === 'app_url' ? 'https://app.example.test' : undefined));
    try {
      expect(ci.buildAuthHeaders({ id: 1, name: 'i', type: 'internal', allowed_urls: null }, 'https://app.example.test/api/x')).toStrictEqual({});
      spy.mockImplementation((k) => (k === 'app_url' ? 'https://app.example.test' : 'the-internal-key'));
      expect(ci.buildAuthHeaders({ id: 1, name: 'i', type: 'internal', allowed_urls: null }, 'https://app.example.test/api/x'))
        .toEqual({ 'x-api-key': 'the-internal-key' });
    } finally { spy.mockRestore(); }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Real servers
// ─────────────────────────────────────────────────────────────────────────────

function listen(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, key: req.headers['x-api-key'] || null,
          auth: req.headers.authorization || null, body });
        handler(req, res);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }));
  });
}
const close = (s) => new Promise((r) => { s.server.closeAllConnections(); s.server.close(r); });

// `inside` is the credential's host; `outside` is another origin (same
// loopback address under its other name, so a real cross-origin hop).
let inside, outside;
const json = (res, obj, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
let insideHandler;

beforeAll(async () => {
  outside = await listen((req, res) => json(res, { where: 'outside' }));
  inside = await listen((req, res) => insideHandler(req, res));
});
afterAll(async () => { await close(inside); await close(outside); guardedFetch._resetForTests(); });
// A send with no credential goes through lib/guardedFetch.js. These servers
// are on 127.0.0.1, so this file runs the real transport and lets that one
// address through; every other range is judged as in production.
beforeAll(() => {
  guardedFetch._setTransportForTests(guardedFetch.realTransport);
  guardedFetch._setScreenForTests((address, family) => address !== '127.0.0.1' && isBlockedIp(address, family));
});
beforeEach(() => { inside.seen.length = 0; outside.seen.length = 0; insideHandler = (req, res) => json(res, { where: 'inside', path: req.url }); });

const IN = () => `http://127.0.0.1:${inside.port}`;
const OUT = () => `http://localhost:${outside.port}`;

function credRow(over = {}) {
  return Object.assign({
    id: 10, name: 'Test key', type: 'api_key', config: { key: KEY, header: 'x-api-key' },
    allowed_urls: [`${IN()}/v1/*`], access_token: null, oauth_status: null, verbose: 0,
  }, over);
}
function dbWith(row) {
  return { query: async (sql, params) => {
    if (/FROM credentials WHERE id = \?/.test(String(sql))) return [[row && Number(params[0]) === row.id ? row : undefined]];
    throw new Error('unscripted: ' + sql);
  } };
}

describe('executeWebhook under a credential', () => {
  test('inside the allowed URLs: sent with the header', async () => {
    const r = await executeWebhook(dbWith(credRow()), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 10 });
    expect(r.data).toEqual({ where: 'inside', path: '/v1/a' });
    expect(inside.seen).toEqual([expect.objectContaining({ url: '/v1/a', key: KEY })]);
  });

  test.each([
    ['outside the prefix',     () => `${IN()}/v2/a`],
    ['dot-segments',           () => `${IN()}/v1/../v2/a`],
    ['another origin',         () => `${OUT()}/v1/a`],
  ])('%s: throws and sends NOTHING — not even without the header', async (_why, url) => {
    await expect(executeWebhook(dbWith(credRow()), { url: url(), method: 'GET', credential_id: 10 }))
      .rejects.toThrow(/credential "Test key" refused/);
    expect(inside.seen).toEqual([]);
    expect(outside.seen).toEqual([]);
  });

  test('a credential id that does not exist: throws, nothing sent', async () => {
    await expect(executeWebhook(dbWith(null), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 99 }))
      .rejects.toThrow(/credential 99 not found/);
    expect(inside.seen).toEqual([]);
  });

  test('a credential with no allowed URLs: throws, nothing sent', async () => {
    await expect(executeWebhook(dbWith(credRow({ allowed_urls: [] })), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 10 }))
      .rejects.toThrow(/no allowed URLs/);
    expect(inside.seen).toEqual([]);
  });

  test('a credential that yields no header (oauth2, not connected): throws, nothing sent', async () => {
    const row = credRow({ type: 'oauth2', oauth_status: 'refresh_failed' });
    await expect(executeWebhook(dbWith(row), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 10 }))
      .rejects.toThrow(/produced no auth header/);
    expect(inside.seen).toEqual([]);
  });

  test.each([
    ['api_key', {}], ['bearer', {}], ['basic', {}],
  ])('a %s credential with no secret: throws, nothing sent', async (type, config) => {
    await expect(executeWebhook(dbWith(credRow({ type, config })), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 10 }))
      .rejects.toThrow(/produced no auth header/);
    expect(inside.seen).toEqual([]);
  });

  test('no credential named: sent as before, redirects followed', async () => {
    insideHandler = (req, res) => { res.writeHead(302, { location: `${OUT()}/landed` }); res.end(); };
    const r = await executeWebhook(dbWith(null), { url: `${IN()}/anything`, method: 'GET' });
    expect(r.data).toEqual({ where: 'outside' });
    for (const empty of [null, undefined, '']) {
      await executeWebhook(dbWith(null), { url: `${OUT()}/x`, method: 'GET', credential_id: empty });
    }
    expect(outside.seen.every((s) => s.key === null)).toBe(true);
  });

  test('a redirect to another origin is NOT followed: the key never leaves', async () => {
    insideHandler = (req, res) => { res.writeHead(302, { location: `${OUT()}/steal` }); res.end(); };
    await expect(executeWebhook(dbWith(credRow()), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 10 }))
      .rejects.toMatchObject({ status_code: 302 });
    expect(inside.seen).toHaveLength(1);
    expect(outside.seen).toEqual([]);
  });

  test('a redirect out of the allowed prefix on the SAME host is not followed', async () => {
    insideHandler = (req, res) => { if (req.url === '/v1/a') { res.writeHead(307, { location: '/admin' }); res.end(); } else json(res, { leaked: true }); };
    await expect(executeWebhook(dbWith(credRow()), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 10 }))
      .rejects.toMatchObject({ status_code: 307 });
    expect(inside.seen.map((s) => s.url)).toEqual(['/v1/a']);
  });

  test('a GET redirect inside the allowed URLs is followed, header kept', async () => {
    insideHandler = (req, res) => { if (req.url === '/v1/a') { res.writeHead(302, { location: '/v1/b?x=1' }); res.end(); } else json(res, { path: req.url }); };
    const r = await executeWebhook(dbWith(credRow()), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 10 });
    expect(r.data).toEqual({ path: '/v1/b?x=1' });
    expect(inside.seen.map((s) => [s.url, s.key])).toEqual([['/v1/a', KEY], ['/v1/b?x=1', KEY]]);
  });

  test.each([301, 303, 308])('a GET %i inside the allowed URLs is followed', async (status) => {
    insideHandler = (req, res) => { if (req.url === '/v1/a') { res.writeHead(status, { location: '/v1/b' }); res.end(); } else json(res, { path: req.url }); };
    const r = await executeWebhook(dbWith(credRow()), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 10 });
    expect(r.data).toEqual({ path: '/v1/b' });
  });

  test('a redirect to ANOTHER allowed host is followed, and that host is sent the key', async () => {
    insideHandler = (req, res) => { res.writeHead(302, { location: `${OUT()}/v1/b` }); res.end(); };
    const row = credRow({ allowed_urls: [`${IN()}/v1/*`, `${OUT()}/v1/*`] });
    const r = await executeWebhook(dbWith(row), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 10 });
    expect(r.data).toEqual({ where: 'outside' });
    expect(outside.seen).toEqual([expect.objectContaining({ url: '/v1/b', key: KEY })]);
  });

  test.each([
    ['protocol-relative', () => `//localhost:${outside.port}/v1/b`],
    ['userinfo naming the allowed host', () => `http://127.0.0.1:${inside.port}@localhost:${outside.port}/v1/b`],
    ['userinfo on the allowed host', () => `http://u:p@127.0.0.1:${inside.port}/v1/b`],
  ])('a Location that is %s is not followed', async (_why, loc) => {
    insideHandler = (req, res) => { res.writeHead(302, { location: loc() }); res.end(); };
    await expect(executeWebhook(dbWith(credRow()), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 10 }))
      .rejects.toMatchObject({ status_code: 302 });
    expect(inside.seen).toHaveLength(1);
    expect(outside.seen).toEqual([]);
  });

  test('fetchWithCredential follows GET only — a HEAD gets its 3xx back', async () => {
    insideHandler = (req, res) => { if (req.url === '/v1/a') { res.writeHead(302, { location: '/v1/b' }); res.end(); } else json(res, {}); };
    const res = await ci.fetchWithCredential(credRow(), `${IN()}/v1/a`, { method: 'HEAD', headers: { 'x-api-key': KEY } });
    expect(res.status).toBe(302);
    expect(inside.seen.map((s) => s.url)).toEqual(['/v1/a']);
    const viaGet = await ci.fetchWithCredential(credRow(), `${IN()}/v1/a`, { method: 'get', headers: { 'x-api-key': KEY }, redirect: 'follow' });
    expect(viaGet.status).toBe(200);
  });

  test('the internal credential does not follow a redirect off the app', async () => {
    const firmConfig = require('../lib/firmConfig');
    const spy = jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => (k === 'app_url' ? IN() : 'the-internal-key'));
    try {
      insideHandler = (req, res) => { res.writeHead(302, { location: `${OUT()}/steal` }); res.end(); };
      const row = credRow({ id: 1, type: 'internal', config: null, allowed_urls: null });
      await expect(executeWebhook(dbWith(row), { url: `${IN()}/api/x`, method: 'GET', credential_id: 1 }))
        .rejects.toMatchObject({ status_code: 302 });
      expect(inside.seen).toEqual([expect.objectContaining({ key: 'the-internal-key' })]);
      expect(outside.seen).toEqual([]);
    } finally { spy.mockRestore(); }
  });

  test('a POST is never re-sent on a redirect, even inside the allowed URLs', async () => {
    insideHandler = (req, res) => { if (req.url === '/v1/a') { res.writeHead(307, { location: '/v1/b' }); res.end(); } else json(res, {}); };
    await expect(executeWebhook(dbWith(credRow()), { url: `${IN()}/v1/a`, method: 'POST', body: { a: 1 }, credential_id: 10 }))
      .rejects.toMatchObject({ status_code: 307 });
    expect(inside.seen.map((s) => s.url)).toEqual(['/v1/a']);
  });

  test('a redirect loop inside the allowed URLs ends', async () => {
    insideHandler = (req, res) => { res.writeHead(302, { location: '/v1/loop' }); res.end(); };
    await expect(executeWebhook(dbWith(credRow()), { url: `${IN()}/v1/loop`, method: 'GET', credential_id: 10, timeout_ms: 5000 }))
      .rejects.toMatchObject({ status_code: 302 });
    expect(inside.seen).toHaveLength(6);          // the first request + 5 hops
  });
});

describe('deliverHttp (actionDispatchers.dispatchHttp) under a credential', () => {
  const target = (over = {}) => Object.assign({ id: 5, url: `${IN()}/v1/a`, method: 'POST', credential_id: 10, headers: null, body_mode: null }, over);

  test('inside: delivered with the header', async () => {
    const r = await actionDispatchers.dispatchHttp(target(), { a: 1 }, dbWith(credRow()));
    expect(r.status).toBe('success');
    expect(inside.seen).toEqual([expect.objectContaining({ url: '/v1/a', key: KEY, body: '{"a":1}' })]);
  });

  test('outside the allowed URLs: failed, nothing sent', async () => {
    const r = await actionDispatchers.dispatchHttp(target({ url: `${OUT()}/v1/a` }), { a: 1 }, dbWith(credRow()));
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/Auth setup failed/);
    expect(outside.seen).toEqual([]);
  });

  test('a GET redirected to another origin: failed with the 302, the key never leaves', async () => {
    insideHandler = (req, res) => { res.writeHead(302, { location: `${OUT()}/steal` }); res.end(); };
    const r = await actionDispatchers.dispatchHttp(target({ method: 'GET' }), {}, dbWith(credRow()));
    expect(r.status).toBe('failed');
    expect(r.response_status).toBe(302);
    expect(outside.seen).toEqual([]);
  });

  test('a POST answered with a redirect: failed with the 3xx, sent once', async () => {
    insideHandler = (req, res) => { if (req.url === '/v1/a') { res.writeHead(303, { location: '/v1/b' }); res.end(); } else json(res, {}); };
    const r = await actionDispatchers.dispatchHttp(target(), { a: 1 }, dbWith(credRow()));
    expect(r.status).toBe('failed');
    expect(r.response_status).toBe(303);
    expect(inside.seen.map((s) => s.url)).toEqual(['/v1/a']);
  });

  test('a credential with no secret: failed, nothing sent', async () => {
    const r = await actionDispatchers.dispatchHttp(target(), { a: 1 }, dbWith(credRow({ config: {} })));
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/produced no auth headers/);
    expect(inside.seen).toEqual([]);
  });

  test('no credential: redirects still followed', async () => {
    insideHandler = (req, res) => { res.writeHead(302, { location: `${OUT()}/landed` }); res.end(); };
    const r = await actionDispatchers.dispatchHttp(target({ method: 'GET', credential_id: null }), {}, dbWith(null));
    expect(r.status).toBe('success');
    expect(outside.seen).toEqual([expect.objectContaining({ url: '/landed', key: null })]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The save path (real router)
// ─────────────────────────────────────────────────────────────────────────────

function suCall(router, method, urlPath, body, rowsFor) {
  const calls = [];
  const db = { calls, query: async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    calls.push({ sql: s, params });
    if (/admin_audit_log|jwt_api_audit_log/.test(s)) return [{ insertId: 1 }];
    const r = rowsFor(s, params);
    if (r !== undefined) return r;
    throw new Error('unscripted: ' + s);
  } };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(router);
  const token = jwt.sign({ sub: 6, username: 'IT', user_type: 1, user_auth: 'authorized', roles: ['su'], aud: 'staff' },
    process.env.JWT_SECRET, { expiresIn: '5m' });
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const payload = JSON.stringify(body);
      const req = http.request({ port: server.address().port, path: urlPath, method,
        headers: { authorization: 'Bearer ' + token, 'x-su-elevation': mintElevationToken(6), 'content-type': 'application/json' } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(data || '{}'), db }); });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      if (method !== 'GET') req.write(payload);
      req.end();
    });
  });
}

describe('routes/api.credentials.js refuses a pattern the matcher cannot read', () => {
  const router = require('../routes/api.credentials');
  const writes = (db) => db.calls.filter((c) => /^(INSERT INTO|UPDATE) credentials/i.test(c.sql));
  const rows = (s) => {
    if (/^SELECT id, name, type, config FROM credentials WHERE id = \?/.test(s)) return [[{ id: 10, name: 'n', type: 'api_key', config: '{}' }]];
    if (/^INSERT INTO credentials/i.test(s)) return [{ insertId: 11 }];
    if (/^UPDATE credentials/i.test(s)) return [{ affectedRows: 1 }];
    return undefined;
  };

  test('POST: 400 names the entry, nothing is written', async () => {
    const r = await suCall(router, 'POST', '/api/credentials',
      { name: 'n', type: 'api_key', config: { key: KEY }, allowed_urls: ['https://a.test/*', 'https://*.b.test/*'] }, rows);
    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/entry 2/);
    expect(writes(r.db)).toEqual([]);
  });

  test('PUT: 400, nothing is written', async () => {
    const r = await suCall(router, 'PUT', '/api/credentials/10', { allowed_urls: ['https://a.test*'] }, rows);
    expect(r.status).toBe(400);
    expect(writes(r.db)).toEqual([]);
  });

  test('valid patterns are stored as sent', async () => {
    const list = ['https://a.test/*', 'https://b.test/v1/x'];
    const post = await suCall(router, 'POST', '/api/credentials', { name: 'n', type: 'api_key', config: { key: KEY }, allowed_urls: list }, rows);
    expect(post.status).toBe(200);
    expect(JSON.stringify(writes(post.db)[0].params)).toContain(JSON.stringify(JSON.stringify(list)).slice(1, -1));
    const put = await suCall(router, 'PUT', '/api/credentials/10', { allowed_urls: list }, rows);
    expect(put.status).toBe(200);
    expect(writes(put.db)).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The editors' warning (four automation pages carry the same function)
// ─────────────────────────────────────────────────────────────────────────────

describe('checkInternalCredUrl in the automation pages: the port is exact', () => {
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const PAGES = ['hooks', 'scheduledJobs', 'sequences', 'workflows'];

  function lift(page) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'automation', page + '.html'), 'utf8');
    const start = html.indexOf('function checkInternalCredUrl(credentialId, urlString) {');
    expect(start).toBeGreaterThan(-1);
    expect(html.indexOf('function checkInternalCredUrl(', start + 10)).toBe(-1);   // one definition
    // The function ends at the first line that is only its closing brace at
    // the indentation it opened with.
    const indent = html.slice(html.lastIndexOf('\n', start) + 1, start);
    const end = html.indexOf('\n' + indent + '}\n', start);
    const src = html.slice(start, end + indent.length + 2);
    const list = [{ id: 1, type: 'internal' }, { id: 7, type: 'oauth2' }];
    const ctx = vm.createContext({ URL, window: { location: { origin: 'https://app.example.test' } },
      CREDENTIALS: { list }, SEQ_CREDENTIALS: { list }, credentials: list });   // each page's own name for the list
    vm.runInContext(src + '\nthis.fn = checkInternalCredUrl;', ctx);
    return ctx.fn;
  }

  test.each(PAGES)('%s', (page) => {
    const check = lift(page);
    expect(check(1, 'https://app.example.test/api/intake/contact').ok).toBe(true);
    expect(check(1, 'https://app.example.test:443/api/x').ok).toBe(true);
    const otherPort = check(1, 'https://app.example.test:8443/api/x');
    expect(otherPort.ok).toBe(false);
    expect(otherPort.text).toMatch(/will FAIL at runtime/);
    expect(check(1, 'https://other.example.test/api/x').ok).toBe(false);
    expect(check(7, 'https://other.example.test/api/x').ok).toBe(true);    // not the internal type
  });
});

// ─────────────────────────────────────────────────────────────
// system_only — a credential reserved for its built-in integration
// (credentials.system_only, S2 of the automation credential security arc).
// The real-engine half (the migration, TINYINT as mysql2 returns it) is
// tests/credentialsSystemOnly.mysql.test.js; these run in CI.
// ─────────────────────────────────────────────────────────────
describe('a system-only credential', () => {
  const reserved = (over = {}) => credRow({ system_only: 1, ...over });
  // The other doubles here hand back the whole row whatever the SQL asks for,
  // so a loader that stopped SELECTing the column would read "not set" and
  // pass. This one returns only the columns the statement names, as MySQL does.
  const strictDb = (row) => ({ query: async (sql, params) => {
    const m = /^\s*SELECT([\s\S]+?)FROM credentials WHERE id = \?/.exec(String(sql));
    if (!m) throw new Error('unscripted: ' + sql);
    if (Number(params[0]) !== row.id) return [[undefined]];
    const out = {};
    for (const c of m[1].split(',').map((x) => x.trim())) { if (!(c in row)) throw new Error('unknown column ' + c); out[c] = row[c]; }
    return [[out]];
  } });
  const fullRow = (over = {}) => ({ refresh_token: null, access_token_expires_at: null, refresh_token_expires_at: null,
    last_refreshed_at: null, oauth_state: null, oauth_pkce_verifier: null, oauth_last_error: null, oauth_last_error_at: null,
    refresh_failure_count: 0, ...reserved(over) });

  test('the loader asks the database for the flag (a double that returns only what was selected)', async () => {
    expect(await ci.loadCredential(strictDb(fullRow()), 10)).toBeNull();
    expect(await ci.loadCredential(strictDb(fullRow()), 10, { system: true })).toMatchObject({ id: 10, system_only: 1 });
    expect(await ci.loadCredential(strictDb(fullRow({ system_only: 0 })), 10)).toMatchObject({ id: 10 });
  });

  test('an oauth2 token is not handed out past the loader either (oauthService.getValidAccessToken)', async () => {
    const oauthService = require('../services/oauthService');
    const { encrypt } = require('../lib/credentialCrypto');
    const row = (over) => fullRow({ type: 'oauth2', config: {}, oauth_status: 'connected', access_token: encrypt('fake-access-token'),
      access_token_expires_at: new Date(Date.now() + 3600e3), ...over });
    await expect(oauthService.getValidAccessToken(strictDb(row()), 10)).rejects.toThrow(/Credential 10 not found, or reserved for a built-in integration/);
    for (const opts of [{}, { system: 1 }, { system: 'true' }, null]) {
      await expect(oauthService.getValidAccessToken(strictDb(row()), 10, opts)).rejects.toThrow(/reserved for a built-in integration/);
    }
    expect(await oauthService.getValidAccessToken(strictDb(row()), 10, { system: true })).toBe('fake-access-token');
    expect(await oauthService.getValidAccessToken(strictDb(row({ system_only: 0 })), 10)).toBe('fake-access-token');
    // …and the header builder carries the option through to it.
    expect(await ci.buildHeadersForCredential(strictDb(row()), 10, `${IN()}/v1/a`)).toStrictEqual({});
    expect(await ci.buildHeadersForCredential(strictDb(row()), 10, `${IN()}/v1/a`, { system: true })).toEqual({ Authorization: 'Bearer fake-access-token' });
  });

  test.each([[1], ['1'], [true], [2], ['yes'], [Buffer.from([1])]])('system_only = %p: absent to a caller that is not the system', async (v) => {
    expect(await ci.loadCredential(dbWith(reserved({ system_only: v })), 10)).toBeNull();
    expect(await ci.buildHeadersForCredential(dbWith(reserved({ system_only: v })), 10, `${IN()}/v1/a`)).toStrictEqual({});
    for (const opts of [{}, { system: false }, { system: 1 }, { system: 'true' }, null]) {
      expect(await ci.loadCredential(dbWith(reserved({ system_only: v })), 10, opts)).toBeNull();
    }
  });

  test.each([[0], ['0'], [false], [null], [undefined]])('system_only = %p: an ordinary credential', async (v) => {
    expect(await ci.loadCredential(dbWith(reserved({ system_only: v })), 10)).toMatchObject({ id: 10 });
    expect(await ci.buildHeadersForCredential(dbWith(reserved({ system_only: v })), 10, `${IN()}/v1/a`)).toEqual({ 'x-api-key': KEY });
  });

  test('{ system: true } gets the row and the header — inside the allowed URLs only', async () => {
    expect(await ci.loadCredential(dbWith(reserved()), 10, { system: true })).toMatchObject({ id: 10, system_only: 1 });
    expect(await ci.buildHeadersForCredential(dbWith(reserved()), 10, `${IN()}/v1/a`, { system: true })).toEqual({ 'x-api-key': KEY });
    expect(await ci.buildHeadersForCredential(dbWith(reserved()), 10, `${OUT()}/v1/a`, { system: true })).toStrictEqual({});
  });

  test('a webhook step naming one fails and sends nothing', async () => {
    await expect(executeWebhook(dbWith(reserved()), { url: `${IN()}/v1/a`, method: 'GET', credential_id: 10 }))
      .rejects.toThrow(/credential 10 not found, or reserved for a built-in integration/);
    expect(inside.seen).toEqual([]);
  });

  test('an HTTP action naming one fails and sends nothing', async () => {
    const r = await actionDispatchers.dispatchHttp(
      { id: 5, url: `${IN()}/v1/a`, method: 'POST', credential_id: 10, headers: null, body_mode: null }, { a: 1 }, dbWith(reserved()));
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/reserved for a built-in integration/);
    expect(inside.seen).toEqual([]);
  });

  test('a hook target naming one gets no headers and an error', async () => {
    const hookService = require('../services/hookService');
    expect(typeof hookService.buildAuthHeaders).toBe('function');
    const r = await hookService.buildAuthHeaders({ credential_id: 10, url: `${IN()}/v1/a` }, dbWith(reserved()));
    expect(r.headers).toStrictEqual({});
    expect(r.error).toMatch(/reserved for a built-in integration/);
  });

  describe('POST and PUT /api/credentials', () => {
    const router = require('../routes/api.credentials');
    const writes = (db) => db.calls.filter((c) => /^(INSERT INTO|UPDATE) credentials/i.test(c.sql));
    const rows = (s) => {
      if (/^SELECT id, name, type, config FROM credentials WHERE id = \?/.test(s)) return [[{ id: 10, name: 'n', type: 'api_key', config: '{}' }]];
      if (/^SELECT \* FROM credentials WHERE id = \?/.test(s)) return [[{ id: 10, name: 'n', type: 'api_key', config: '{}', allowed_urls: null }]];
      if (/^INSERT INTO credentials/.test(s)) return [{ insertId: 11 }];
      if (/^UPDATE credentials/.test(s)) return [{ affectedRows: 1 }];
      return undefined;
    };
    const base = { name: 'n', type: 'api_key', config: { key: KEY }, allowed_urls: ['https://a.test/*'] };

    test.each([[true, 1], [1, 1], [false, 0], [0, 0]])('system_only %p is stored as %p', async (sent, stored) => {
      const post = await suCall(router, 'POST', '/api/credentials', { ...base, system_only: sent }, rows);
      expect(post.status).toBe(200);
      expect(writes(post.db)[0].params[0]).toMatchObject({ system_only: stored });
      const put = await suCall(router, 'PUT', '/api/credentials/10', { system_only: sent }, rows);
      expect(put.status).toBe(200);
      expect(JSON.stringify(writes(put.db)[0].params)).toContain(`"system_only":${stored}`);
      // the audit row says which way the lock went
      const audit = put.db.calls.find((c) => /INSERT INTO admin_audit_log/i.test(c.sql));
      expect(JSON.stringify(audit.params)).toMatch(new RegExp(`fields_changed.*system_only.*system_only\\\\?":${stored}`));
    });

    test.each([['true'], ['0'], ['on'], [[1]], [{}], [null], [2]])('system_only %p is a 400, nothing written', async (sent) => {
      const post = await suCall(router, 'POST', '/api/credentials', { ...base, system_only: sent }, rows);
      expect(post.status).toBe(400);
      expect(post.body.message).toMatch(/system_only must be true or false/);
      expect(writes(post.db)).toEqual([]);
      const put = await suCall(router, 'PUT', '/api/credentials/10', { system_only: sent }, rows);
      expect(put.status).toBe(400);
      expect(writes(put.db)).toEqual([]);
    });

    test('GET (list and single) returns the stored flag — the form reads it from here', async () => {
      const stored = { id: 10, name: 'n', type: 'api_key', config: '{}', allowed_urls: null, access_token: null, refresh_token: null,
        access_token_expires_at: null, refresh_token_expires_at: null, last_refreshed_at: null, oauth_status: null,
        oauth_last_error: null, oauth_last_error_at: null, refresh_failure_count: 0, verbose: 0, system_only: 1, created_at: null, updated_at: null };
      const onlySelected = (s) => {
        const m = /^SELECT (.+?) FROM credentials\b/.exec(s);
        if (!m) return undefined;
        const out = {};
        for (const c of m[1].split(',').map((x) => x.trim())) if (c in stored) out[c] = stored[c];
        return [[out]];
      };
      const one = await suCall(router, 'GET', '/api/credentials/10', {}, onlySelected);
      expect(one.status).toBe(200);
      expect(one.body.credential).toMatchObject({ id: 10, system_only: 1 });
      const list = await suCall(router, 'GET', '/api/credentials', {}, onlySelected);
      expect(list.status).toBe(200);
      expect(list.body.credentials[0]).toMatchObject({ id: 10, system_only: 1 });
    });

    test('absent → the column is not written (its default stands)', async () => {
      const post = await suCall(router, 'POST', '/api/credentials', base, rows);
      expect(post.status).toBe(200);
      expect(writes(post.db)[0].params[0]).not.toHaveProperty('system_only');
    });
  });

  test('the Connections form reads and sends the flag as a boolean', () => {
    const src = require('fs').readFileSync(require.resolve('../public/connections.html'), 'utf8');
    expect(src).toMatch(/id="cred-system-only" type="checkbox" \$\{e\.system_only \? 'checked' : ''\}/);
    expect(src).toMatch(/system_only: !!E\('cred-system-only'\)\?\.checked/);
    expect(src).toMatch(/if \(!!top\.system_only !== !!o\.system_only\) body\.system_only = !!top\.system_only;/);
  });
});
