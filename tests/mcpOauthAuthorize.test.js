// tests/mcpOauthAuthorize.test.js
//
/**
 * routes/mcpOauth.js — the metadata and GET /oauth/authorize (MCP OAuth
 * P1a-2a, ref/MCP_OAUTH_DESIGN.md §7.1, §7.2, §7.4), over HTTP against the
 * real router.
 *
 * WHAT IS LOCKED
 *   - DARK: with the setting absent, '0', blank or anything but 'su' / '1',
 *     all four routes answer 404 and nothing is fetched or written;
 *   - an app host only: any other host is the same 404, whatever the setting;
 *   - the metadata names the host the request arrived on, offers S256, public
 *     clients, metadata documents and NO registration endpoint;
 *   - /oauth/authorize: an unverified client or return address is an error
 *     PAGE — never a redirect, nothing stored, the document not even fetched
 *     for an unapproved address; request text on the page is escaped;
 *   - once the client is verified, every other fault goes back to the verified
 *     return address as an OAuth error with `state` and `iss`;
 *   - a good request stores exactly one pending row — the SHA-256 of the id,
 *     never the id — and sends the browser to the shell's consent pane on the
 *     SAME host;
 *   - over-length and repeated parameters are refused, never stored cut
 *     (design §12): client id and return address 500, state 2048, resource
 *     and scope 255, a challenge that is not 43 base64url characters;
 *   - a fetched document is reused within the hour; a failed fetch refuses;
 *   - refusals are audited without the state or the challenge; the limiter.
 *
 * THE DATABASE is a small in-memory stand-in that answers exactly the
 * statements the service sends and THROWS on any other — the SQL itself is
 * proven on a real engine in tests/mcpOauthAuthorize.mysql.test.js. The
 * client's document is served by a fake `fetch` for non-loopback URLs; DNS is
 * a spy. Every wait is bounded.
 *
 * Fixtures are made up: example.test hosts, a challenge of 43 'A's.
 *
 * Run: npx jest tests/mcpOauthAuthorize.test.js
 */
'use strict';

jest.setTimeout(20000);

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const dns = require('dns').promises;

const APP = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const CHALLENGE = 'A'.repeat(43);
const RESOURCE = `https://${APP}/mcp`;

const realFetch = global.fetch;
let server; let base; let db; let docs; let fetched;

/** The stand-in database. */
function makeDb() {
  const d = {
    settings: { mcp_oauth_enabled: 'su', mcp_oauth_redirect_uris: JSON.stringify([CB, 'http://localhost/callback']), mcp_oauth_client_hosts: '["ai.example.test"]' },
    clients: [], requests: [], audits: [], auditIps: [], statements: [], minutesAgo: {},
    async query(sql, params = []) {
      const f = String(sql).replace(/\s+/g, ' ').trim();
      d.statements.push(f);
      if (f.startsWith('SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)')) {
        return [params[0].filter((k) => d.settings[k] != null).map((k) => ({ key: k, value: d.settings[k] })), []];
      }
      if (f.startsWith('SELECT id, client_name, redirect_uris, (fetched_at > UTC_TIMESTAMP() - INTERVAL ? MINUTE) AS fresh, (fetched_at > UTC_TIMESTAMP() - INTERVAL ? MINUTE) AS usable FROM mcp_clients WHERE client_id = ?')) {
        const c = d.clients.find((x) => x.client_id === params[2]);
        const age = c ? (d.minutesAgo[c.client_id] || 0) : 0;
        return [c ? [{ id: c.id, client_name: c.client_name, redirect_uris: c.redirect_uris, fresh: age < params[0] ? 1 : 0, usable: age < params[1] ? 1 : 0 }] : [], []];
      }
      if (f.startsWith('INSERT INTO mcp_clients (client_id, client_name, redirect_uris, fetched_at) VALUES (?, ?, ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE')) {
        let c = d.clients.find((x) => x.client_id === params[0]);
        if (!c) { c = { id: d.clients.length + 1, client_id: params[0] }; d.clients.push(c); }
        c.client_name = params[1]; c.redirect_uris = params[2]; d.minutesAgo[c.client_id] = 0;
        return [{ affectedRows: 1 }, []];
      }
      if (f === 'SELECT id FROM mcp_clients WHERE client_id = ?') {
        const c = d.clients.find((x) => x.client_id === params[0]);
        return [c ? [{ id: c.id }] : [], []];
      }
      if (f.startsWith('DELETE FROM mcp_auth_requests WHERE used_at IS NULL AND expires_at < UTC_TIMESTAMP() - INTERVAL ? MINUTE LIMIT 200')) return [{ affectedRows: 0 }, []];
      if (f.startsWith('INSERT INTO mcp_auth_requests (request_hash, mcp_client_id, redirect_uri, code_challenge, resource, scope, state, host, request_ip, user_agent, created_at, expires_at) VALUES')) {
        const [request_hash, mcp_client_id, redirect_uri, code_challenge, resource, scope, state, host, request_ip, user_agent, minutes] = params;
        d.requests.push({ request_hash, mcp_client_id, redirect_uri, code_challenge, resource, scope, state, host, request_ip, user_agent, minutes });
        return [{ insertId: d.requests.length }, []];
      }
      if (f.startsWith('INSERT INTO admin_audit_log')) {
        d.auditIps.push(params[8]);
        d.audits.push({ tool: params[0], userId: params[1], route: params[3], method: params[4], status: params[5], details: JSON.parse(params[10]) });
        return [{ insertId: d.audits.length }, []];
      }
      throw new Error(`unexpected SQL in mcpOauthAuthorize.test: ${f.slice(0, 120)}`);
    },
  };
  return d;
}

const goodDoc = () => ({ client_id: CLIENT, client_name: 'Example AI', redirect_uris: [CB, 'http://localhost/callback'], token_endpoint_auth_method: 'none' });

function boot() {
  jest.resetModules();
  require('../lib/publicHosts')._test({ db: null, resetCache: true });
  require('../lib/publicHosts')._test({ rows: [
    { id: 1, hostname: 'www.example.test', is_primary: 1 },
    { id: 2, hostname: 'portal.example.test', role: 'portal' },
    { id: 3, hostname: APP, role: 'app' },
    { id: 4, hostname: 'app2.example.test', role: 'app' },
  ] });
  const router = require('../routes/mcpOauth');
  const app = express();
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(router);
  app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
  return new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
}

async function get(path, { host = APP, headers = {} } = {}) {
  const r = await realFetch(base + path, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'x-original-host': host, ...headers } });
  return { status: r.status, location: r.headers.get('location'), headers: r.headers, text: await r.text() };
}

const authorize = (over = {}, opts) => {
  const p = { client_id: CLIENT, redirect_uri: CB, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256', resource: RESOURCE, scope: 'read offline_access', state: 'st-123', ...over };
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) { if (v === undefined) continue; for (const x of [].concat(v)) qs.append(k, x); }
  return get('/oauth/authorize?' + qs.toString(), opts);
};

beforeEach(async () => {
  db = makeDb();
  docs = { [CLIENT]: () => ({ status: 200, body: JSON.stringify(goodDoc()) }) };
  fetched = [];
  jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '203.0.113.9', family: 4 }]);
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1:')) return realFetch(url, opts);
    fetched.push(u);
    const d = docs[u];
    if (!d) throw new Error('fetch to an unexpected URL: ' + u);
    const r = d();
    return { status: r.status, headers: { get: () => null }, text: async () => r.body };
  };
  await boot();
});

afterEach(async () => {
  global.fetch = realFetch;
  jest.restoreAllMocks();
  await new Promise((r) => server.close(r));
});

const PATHS = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server'];

describe('dark unless switched on', () => {
  test.each([[undefined], ['0'], [''], ['true'], ['SU'], ['on'], [' 1'], ['yes']])('mcp_oauth_enabled = %p → 404 everywhere, nothing fetched, nothing written', async (v) => {
    if (v === undefined) delete db.settings.mcp_oauth_enabled; else db.settings.mcp_oauth_enabled = v;
    for (const p of PATHS) expect([p, (await get(p)).status]).toEqual([p, 404]);
    const r = await authorize();
    expect([r.status, r.location, r.text]).toEqual([404, null, 'Not Found']);
    expect([fetched, db.requests, db.audits, db.clients]).toEqual([[], [], [], []]);
  });

  test.each([['su'], ['1']])('%p → on', async (v) => {
    db.settings.mcp_oauth_enabled = v;
    for (const p of PATHS) expect([p, (await get(p)).status]).toEqual([p, 200]);
    expect((await authorize()).status).toBe(302);
  });
});

describe('an app host only', () => {
  test.each([['www.example.test'], ['portal.example.test'], ['nobody.example.test'], ['']])('host %p → 404 and the setting is not even read', async (host) => {
    for (const p of PATHS) expect([p, (await get(p, { host })).status]).toEqual([p, 404]);
    expect((await authorize({}, { host })).status).toBe(404);
    expect([db.statements, fetched]).toEqual([[], []]);
  });
});

describe('the host is believed only in its plain form', () => {
  test.each([[`${APP}/evil`], [`https://${APP}`], [`${APP}/`], [`${APP}?x`], [`${APP}#x`], [`user@${APP}`], [`${APP}.`]])('x-original-host %p → 404, never an issuer', async (host) => {
    for (const p of PATHS) expect([p, (await get(p, { host })).status]).toEqual([p, 404]);
    expect((await authorize({}, { host })).status).toBe(404);
    expect(db.requests).toEqual([]);
  });
  test('upper case and a port are the same host (lib/frontDoor lowers and strips them)', async () => {
    expect(JSON.parse((await get(PATHS[2], { host: 'APP.Example.Test:443' })).text).issuer).toBe(`https://${APP}`);
  });
});

describe('metadata', () => {
  test('the protected resource, both paths: this host, its own issuer, the shipped levels', async () => {
    for (const p of PATHS.slice(0, 2)) {
      const r = await get(p);
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(JSON.parse(r.text)).toEqual({ resource: RESOURCE, authorization_servers: [`https://${APP}`], scopes_supported: ['read', 'write', 'dev'], bearer_methods_supported: ['header'] });
    }
  });

  test('the authorization server: what Claude needs to use its metadata document, and no registration', async () => {
    const m = JSON.parse((await get(PATHS[2])).text);
    expect(m).toEqual({
      issuer: `https://${APP}`,
      authorization_endpoint: `https://${APP}/oauth/authorize`,
      token_endpoint: `https://${APP}/oauth/token`,
      revocation_endpoint: `https://${APP}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      scopes_supported: ['read', 'write', 'dev', 'offline_access'],
    });
    expect('registration_endpoint' in m).toBe(false);
  });

  test('the second app host is its own issuer and resource', async () => {
    const m = JSON.parse((await get(PATHS[2], { host: 'app2.example.test' })).text);
    expect(m.issuer).toBe('https://app2.example.test');
    expect(JSON.parse((await get(PATHS[0], { host: 'app2.example.test' })).text).resource).toBe('https://app2.example.test/mcp');
  });
});

describe('/oauth/authorize — a good request', () => {
  test('one pending row holding the hash of the id, and a redirect to the consent pane on the same host', async () => {
    const r = await authorize();
    expect(r.status).toBe(302);
    const m = /^\/\?open=tabPanel~mcpConnect~req-([A-Za-z0-9]{22})$/.exec(r.location);
    expect(m).not.toBe(null);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(db.requests).toHaveLength(1);
    const row = db.requests[0];
    expect(row).toEqual({
      request_hash: crypto.createHash('sha256').update(m[1]).digest('hex'),
      mcp_client_id: 1, redirect_uri: CB, code_challenge: CHALLENGE, resource: RESOURCE,
      scope: 'read offline_access', state: 'st-123', host: APP, request_ip: expect.any(String), user_agent: expect.any(String), minutes: 10,
    });
    expect(JSON.stringify(db.requests)).not.toContain(m[1]);
    expect(db.clients).toEqual([{ id: 1, client_id: CLIENT, client_name: 'Example AI', redirect_uris: JSON.stringify([CB, 'http://localhost/callback']) }]);
    expect(db.audits).toEqual([]);
    expect(fetched).toEqual([CLIENT]);
  });

  test('state and scope are optional; a loopback address matches with any port and is stored as presented', async () => {
    const r = await authorize({ state: undefined, scope: undefined, redirect_uri: 'http://localhost:53127/callback' });
    expect(r.status).toBe(302);
    expect(r.location).toMatch(/^\/\?open=/);
    expect([db.requests[0].state, db.requests[0].scope, db.requests[0].redirect_uri]).toEqual([null, '', 'http://localhost:53127/callback']);
  });

  test('the document is fetched once and reused within the hour, fetched again after it', async () => {
    await authorize(); await authorize();
    expect(fetched).toEqual([CLIENT]);
    db.minutesAgo[CLIENT] = 61;
    await authorize();
    expect(fetched).toEqual([CLIENT, CLIENT]);
    expect(db.requests).toHaveLength(3);
  });

  test('a stale record is NOT fallen back on when the fetch fails, or when the document dropped the address', async () => {
    await authorize();
    db.minutesAgo[CLIENT] = 61;
    docs[CLIENT] = () => ({ status: 503, body: '' });
    const a = await authorize();
    expect([a.status, a.location]).toEqual([400, null]);
    db.minutesAgo[CLIENT] = 61;
    docs[CLIENT] = () => ({ status: 200, body: JSON.stringify({ ...goodDoc(), redirect_uris: ['https://ai.example.test/elsewhere'] }) });
    const b = await authorize();
    expect([b.status, b.location]).toEqual([400, null]);
    expect(db.requests).toHaveLength(1);
  });
});

describe('/oauth/authorize — an unverified client or return address is a PAGE', () => {
  const page = (r) => { expect([r.status, r.location]).toEqual([400, null]); expect(r.headers.get('content-type')).toMatch(/text\/html/); expect(r.text).toContain('This connection was not started'); };

  test.each([
    ['no client id', { client_id: undefined }, 'client_id_missing'],
    ['a client id that is not a URL', { client_id: 'abc123' }, 'client_id_not_https_url'],
    ['a client id on an unapproved host', { client_id: 'https://evil.example.test/c.json' }, 'client_host_not_approved'],
    ['a client id sent twice', { client_id: [CLIENT, CLIENT] }, 'client_id_missing'],
    ['a client id over 500 characters', { client_id: 'https://ai.example.test/' + 'a'.repeat(500) }, 'client_id_too_long'],
  ])('%s → page, nothing fetched or stored', async (_n, over, reason) => {
    const r = await authorize(over);
    page(r);
    expect([fetched, db.requests, db.clients]).toEqual([[], [], []]);
    expect(db.audits).toHaveLength(1);
    expect([db.audits[0].tool, db.audits[0].status, db.audits[0].details.reason, db.audits[0].route, db.audits[0].userId]).toEqual(['mcpOauth', 'authorize_refused', reason, '/oauth/authorize', null]);
  });

  test.each([
    ['no return address', { redirect_uri: undefined }, 'redirect_uri_missing_or_too_long'],
    ['a return address sent twice', { redirect_uri: [CB, CB] }, 'redirect_uri_missing_or_too_long'],
    ['a return address over 500 characters', { redirect_uri: 'https://ai.example.test/' + 'a'.repeat(500) }, 'redirect_uri_missing_or_too_long'],
    ['a return address not on the approved list', { redirect_uri: 'https://ai.example.test/other' }, 'redirect_uri_not_approved'],
    ['the approved address with a query added', { redirect_uri: CB + '?next=https://evil.example.test' }, 'redirect_uri_not_approved'],
    ['another site entirely', { redirect_uri: 'https://evil.example.test/callback' }, 'redirect_uri_not_approved'],
  ])('%s → page; the document is not even fetched', async (_n, over, reason) => {
    const r = await authorize(over);
    page(r);
    expect([fetched, db.requests]).toEqual([[], []]);
    expect(db.audits[0].details.reason).toBe(reason);
  });

  test('the unapproved address is printed on the page, escaped, with how to fix it', async () => {
    const evil = 'https://evil.example.test/cb?x="><script>alert(1)</script>';
    const r = await authorize({ redirect_uri: evil });
    page(r);
    expect(r.text).toContain('https://evil.example.test/cb?x=&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(r.text).not.toContain('<script>');
    expect(r.text).toContain('a superuser adds exactly this address to the approved return addresses');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });

  test('a hostile client id is escaped on the page too', async () => {
    const r = await authorize({ client_id: 'https://evil.example.test/<img src=x onerror=alert(1)>' });
    page(r);
    expect(r.text).not.toContain('<img');
  });

  test('approved on the list but NOT in the client\'s own document → page, nothing stored', async () => {
    docs[CLIENT] = () => ({ status: 200, body: JSON.stringify({ ...goodDoc(), redirect_uris: ['https://ai.example.test/elsewhere'] }) });
    const r = await authorize();
    page(r);
    expect(db.requests).toEqual([]);
    expect(db.audits[0].details.reason).toBe('redirect_uri_not_in_document');
  });

  test('in the document but NOT on the approved list → page (both are required)', async () => {
    db.settings.mcp_oauth_redirect_uris = '["http://localhost/callback"]';
    const r = await authorize();
    page(r);
    expect([fetched, db.requests]).toEqual([[], []]);
  });

  test.each([
    ['a document naming another client', () => ({ status: 200, body: JSON.stringify({ ...goodDoc(), client_id: 'https://ai.example.test/oauth/other.json' }) }), 'document_client_id_mismatch'],
    ['a document that redirects', () => ({ status: 302, body: '' }), 'document_redirected'],
    ['a missing document', () => ({ status: 404, body: '' }), 'document_http_404'],
    ['a document that is not JSON', () => ({ status: 200, body: '<html>' }), 'document_not_json'],
    ['a client that wants a secret', () => ({ status: 200, body: JSON.stringify({ ...goodDoc(), token_endpoint_auth_method: 'client_secret_post' }) }), 'document_not_a_public_client'],
  ])('%s → page, no client record, nothing stored', async (_n, doc, reason) => {
    docs[CLIENT] = doc;
    const r = await authorize();
    page(r);
    expect([db.requests, db.clients]).toEqual([[], []]);
    expect(db.audits[0].details.reason).toBe(reason);
  });

  test('a document host that resolves to a private address is never fetched', async () => {
    dns.lookup.mockResolvedValue([{ address: '10.0.0.7', family: 4 }]);
    const r = await authorize();
    page(r);
    expect([fetched, db.requests]).toEqual([[], []]);
    expect(db.audits[0].details.reason).toBe('document_host_unreachable_or_private');
  });

  test('an unreadable stored list approves nothing — Claude\'s defaults do not come back', async () => {
    db.settings.mcp_oauth_redirect_uris = '{broken';
    page(await authorize());
    db.settings.mcp_oauth_redirect_uris = JSON.stringify([CB]);
    db.settings.mcp_oauth_client_hosts = '["AI.example.test"]';
    page(await authorize());
    expect(db.requests).toEqual([]);
  });

  test('with the list rows absent, Claude\'s own addresses are approved and others are not', async () => {
    delete db.settings.mcp_oauth_redirect_uris; delete db.settings.mcp_oauth_client_hosts;
    const id = 'https://claude.ai/oauth/claude-code-client-metadata';
    docs[id] = () => ({ status: 200, body: JSON.stringify({ client_id: id, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' }) });
    expect((await authorize({ client_id: id, redirect_uri: 'http://127.0.0.1:40111/callback' })).status).toBe(302);
    page(await authorize());   // the example client's host is not a default
  });
});

describe('/oauth/authorize — a verified client with a faulty request is sent back with an error', () => {
  const back = (r, error, state = 'st-123') => {
    expect(r.status).toBe(302);
    const u = new URL(r.location);
    expect(u.origin + u.pathname).toBe(CB);
    expect([u.searchParams.get('error'), u.searchParams.get('state'), u.searchParams.get('iss')]).toEqual([error, state, `https://${APP}`]);
    expect(u.searchParams.get('code')).toBe(null);
    expect(db.requests).toEqual([]);
  };

  test.each([
    ['response_type token', { response_type: 'token' }, 'unsupported_response_type'],
    ['no response_type', { response_type: undefined }, 'unsupported_response_type'],
    ['plain PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['no PKCE method', { code_challenge_method: undefined }, 'invalid_request'],
    ['no challenge', { code_challenge: undefined }, 'invalid_request'],
    ['a 42-character challenge', { code_challenge: 'A'.repeat(42) }, 'invalid_request'],
    ['a 44-character challenge', { code_challenge: 'A'.repeat(44) }, 'invalid_request'],
    ['a 129-character challenge (the column is 128)', { code_challenge: 'A'.repeat(129) }, 'invalid_request'],
    ['a challenge with a character outside base64url', { code_challenge: 'A'.repeat(42) + '=' }, 'invalid_request'],
    ['a challenge sent twice', { code_challenge: [CHALLENGE, CHALLENGE] }, 'invalid_request'],
    ['no resource', { resource: undefined }, 'invalid_target'],
    ['another host\'s resource', { resource: 'https://app2.example.test/mcp' }, 'invalid_target'],
    ['the resource with a trailing slash', { resource: RESOURCE + '/' }, 'invalid_target'],
    ['the bare origin as resource', { resource: `https://${APP}` }, 'invalid_target'],
    ['a resource over 255 characters', { resource: RESOURCE + '/' + 'a'.repeat(260) }, 'invalid_target'],
    ['a scope over 255 characters', { scope: 'read ' + 'a'.repeat(255) }, 'invalid_scope'],
    ['a scope with a quote', { scope: 'read "x"' }, 'invalid_scope'],
    ['a scope sent twice', { scope: ['read', 'dev'] }, 'invalid_scope'],
  ])('%s → %s', async (_n, over, error) => {
    back(await authorize(over), error);
    expect(db.audits[0].status).toBe('authorize_error');
  });

  test('a state over 2048 characters, or sent twice, is refused and NOT echoed', async () => {
    const r = await authorize({ state: 's'.repeat(2049) });
    back(r, 'invalid_request', null);
    back(await authorize({ state: ['a', 'b'] }), 'invalid_request', null);
    expect((await authorize({ state: 's'.repeat(2048) })).location).toMatch(/^\/\?open=/);
  });

  test('an app that asks for the dev scope is sent to the consent pane like any other: the request keeps what was asked, and grants nothing', async () => {
    // /oauth/authorize is public and knows no person: who may hold the level is the consent routes' question
    // (tests/mcpDevConsent.test.js — the pane offers `read` alone, and /consent refuses `dev` in the ticks).
    for (const scope of ['dev', 'read dev', 'read dev offline_access']) {
      const before = db.requests.length;
      const r = await authorize({ scope });
      expect([scope, r.status, /^\/\?open=tabPanel~mcpConnect~req-[A-Za-z0-9]{22}$/.test(r.location)]).toEqual([scope, 302, true]);
      expect(db.requests.slice(before).map((q) => q.scope)).toEqual([scope]);
    }
    expect(db.statements.filter((f) => /mcp_grants|mcp_grant_levels|mcp_tokens/.test(f))).toEqual([]);
  });

  test('exactly at the limits is accepted: scope 255', async () => {
    const scope = 'read ' + 'a'.repeat(250);
    expect(scope).toHaveLength(255);
    expect((await authorize({ scope })).location).toMatch(/^\/\?open=/);
    expect(db.requests[0].scope).toBe(scope);
  });

  test('a loopback port no URL can hold (above 65535) matches nothing: a page, not a server error, and nothing stored', async () => {
    for (const port of ['65536', '99999']) {
      for (const over of [{}, { response_type: 'token' }]) {
        const r = await authorize({ redirect_uri: `http://localhost:${port}/callback`, ...over });
        expect([port, r.status, r.location]).toEqual([port, 400, null]);
      }
    }
    expect((await authorize({ redirect_uri: 'http://localhost:65535/callback' })).status).toBe(302);
    expect(db.requests).toHaveLength(1);
  });

  test.each([['resource'], ['response_type'], ['code_challenge_method']])('%s sent twice is refused', async (k) => {
    const v = { resource: RESOURCE, response_type: 'code', code_challenge_method: 'S256' }[k];
    const r = await authorize({ [k]: [v, v] });
    expect(r.status).toBe(302);
    expect(new URL(r.location).searchParams.get('error')).not.toBe(null);
    expect(db.requests).toEqual([]);
  });

  test('an error for a loopback client goes to the address as presented, port and all', async () => {
    const r = await authorize({ redirect_uri: 'http://localhost:53127/callback', response_type: 'token' });
    expect(r.location.startsWith('http://localhost:53127/callback?error=unsupported_response_type')).toBe(true);
  });

  test('audit rows never carry the state or the challenge', async () => {
    await authorize({ response_type: 'token', state: 'SECRET-STATE-VALUE' });
    await authorize({ redirect_uri: 'https://evil.example.test/x', state: 'SECRET-STATE-VALUE' });
    const all = JSON.stringify(db.audits);
    expect(db.audits).toHaveLength(2);
    expect(all).not.toContain('SECRET-STATE-VALUE');
    expect(all).not.toContain(CHALLENGE);
  });
});

describe('limits', () => {
  test('the 11th sign-in attempt from one address in a minute is a 429 page; nothing is read for it', async () => {
    for (let i = 0; i < 10; i++) expect((await authorize()).status).toBe(302);
    const before = db.statements.length;
    const r = await authorize();
    expect(r.status).toBe(429);
    expect(r.text).toContain('Too many sign-in attempts');
    expect(db.statements.length).toBe(before + 1);          // the settings read, nothing else
    expect(db.requests).toHaveLength(10);
  });

  test('while OFF there is no 429: every request is the same 404, however many', async () => {
    db.settings.mcp_oauth_enabled = '0';
    for (let i = 0; i < 14; i++) expect((await authorize()).status).toBe(404);
    for (let i = 0; i < 125; i++) expect((await get(PATHS[2])).status).toBe(404);
    db.settings.mcp_oauth_enabled = 'su';
    expect((await authorize()).status).toBe(302);            // and the dark requests spent nobody's allowance
  });

  test('metadata: the 121st request in a minute from one address is a 429', async () => {
    for (let i = 0; i < 120; i++) expect((await get(PATHS[0])).status).toBe(200);
    expect((await get(PATHS[0])).status).toBe(429);
  });

  test('document fetches are capped for the whole firm: past 20 a minute an unknown client is refused unfetched, a known one is served from its row for a day', async () => {
    await authorize();                                         // the example client is now on record (fetch 1)
    db.settings.mcp_oauth_client_hosts = '["ai.example.test"]';
    const junk = (i) => `https://ai.example.test/oauth/junk-${i}.json`;
    // 19 more fetches, each from another address (the per-address limiter must not be what stops them)
    for (let i = 0; i < 19; i++) {
      docs[junk(i)] = () => ({ status: 404, body: '' });
      expect((await authorize({ client_id: junk(i) }, { headers: { 'x-forwarded-for': `198.51.100.${i + 1}` } })).status).toBe(400);
    }
    expect(fetched).toHaveLength(20);
    const over = await authorize({ client_id: junk(99) }, { headers: { 'x-forwarded-for': '198.51.100.200' } });
    expect(over.status).toBe(400);
    expect(over.text).toContain('Too many AI apps are being checked right now');
    expect(fetched).toHaveLength(20);                          // not fetched
    expect(db.audits.some((a) => a.details.reason === 'document_fetch_busy')).toBe(true);

    // the known client, its hour up, the cap spent: served from its row
    db.minutesAgo[CLIENT] = 61;
    const known = await authorize({}, { headers: { 'x-forwarded-for': '198.51.100.201' } });
    expect([known.status, fetched.length]).toEqual([302, 20]);
    // …but not once the row is more than a day old
    db.minutesAgo[CLIENT] = 24 * 60 + 1;
    const old = await authorize({}, { headers: { 'x-forwarded-for': '198.51.100.202' } });
    expect([old.status, old.location, fetched.length]).toEqual([400, null, 20]);
  });

  test('a flood of refusals writes at most 6 audit rows a minute from one address', async () => {
    for (let i = 0; i < 9; i++) await authorize({ redirect_uri: 'https://evil.example.test/x' });
    expect(db.audits).toHaveLength(6);
  });

  test('the audit row\'s address is cut to its column (45), by the writer', async () => {
    await authorize({ redirect_uri: 'https://evil.example.test/x' }, { headers: { 'x-forwarded-for': 'f'.repeat(60) } });
    expect(db.auditIps).toEqual(['f'.repeat(45)]);
  });

  test('a failed audit write does not change the answer', async () => {
    const q = db.query;
    db.query = async (sql, p) => { if (/admin_audit_log/.test(sql)) throw new Error('audit table gone'); return q(sql, p); };
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    const r = await authorize({ redirect_uri: 'https://evil.example.test/x' });
    expect(r.status).toBe(400);
    expect(err).toHaveBeenCalled();
  });
});
