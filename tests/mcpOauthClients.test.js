// tests/mcpOauthClients.test.js
//
/**
 * lib/mcpOauthClients.js — who may ask for a sign-in (MCP OAuth P1a-2a,
 * ref/MCP_OAUTH_DESIGN.md §7.4).
 *
 * WHAT IS LOCKED
 *   - a return address matches a list entry character for character; the only
 *     relaxation is the port of http://localhost and http://127.0.0.1, and
 *     nothing else rides on it (a user name, another host that starts the
 *     same way, a query, a longer path, https);
 *   - a client id is the plain https URL of a document on an APPROVED host —
 *     no port, credentials, fragment, bare origin, or unnormalised form;
 *   - a document must name the id it was fetched as, list its return
 *     addresses, and be a public client;
 *   - the fetch: screened host, no redirect followed, 200 only, 64 KB cap by
 *     header AND by running count, a time limit, JSON;
 *   - a stored list: blank = Claude's defaults, [] = nothing, unreadable =
 *     NOTHING (never the defaults);
 *   - the registry checks refuse what the readers would not honour.
 *
 * Fixtures are made up (example.test hosts); the default lists are Claude's
 * public addresses.
 *
 * Run: npx jest tests/mcpOauthClients.test.js
 */
'use strict';

const C = require('../lib/mcpOauthClients');

const APPROVED = ['https://claude.ai/api/mcp/auth_callback', 'http://localhost/callback', 'http://127.0.0.1/callback'];

describe('matchRedirect', () => {
  test('an https address matches only itself, exactly', () => {
    expect(C.matchRedirect('https://claude.ai/api/mcp/auth_callback', APPROVED)).toBe('https://claude.ai/api/mcp/auth_callback');
    for (const bad of [
      'https://claude.ai/api/mcp/auth_callback/',
      'https://claude.ai/api/mcp/auth_callback?x=1',
      'https://claude.ai/api/mcp/auth_callback#f',
      'https://CLAUDE.ai/api/mcp/auth_callback',
      'https://claude.ai:443/api/mcp/auth_callback',
      'https://claude.ai:8443/api/mcp/auth_callback',
      'http://claude.ai/api/mcp/auth_callback',
      'https://claude.ai.evil.example.test/api/mcp/auth_callback',
      'https://evil.example.test/?u=https://claude.ai/api/mcp/auth_callback',
      ' https://claude.ai/api/mcp/auth_callback',
    ]) expect([bad, C.matchRedirect(bad, APPROVED)]).toEqual([bad, null]);
  });

  test('loopback: any port matches the entry written without one, for those two hosts only', () => {
    expect(C.matchRedirect('http://localhost:53127/callback', APPROVED)).toBe('http://localhost/callback');
    expect(C.matchRedirect('http://127.0.0.1:8/callback', APPROVED)).toBe('http://127.0.0.1/callback');
    expect(C.matchRedirect('http://localhost/callback', APPROVED)).toBe('http://localhost/callback');
    for (const bad of [
      'http://localhost:53127/callback/x',
      'http://localhost:53127/other',
      'http://localhost:53127/callback?x=1',
      'http://localhost:53127/callback#f',
      'https://localhost:53127/callback',
      'http://localhost:53127@evil.example.test/callback',
      'http://localhost.evil.example.test:53127/callback',
      'http://127.0.0.1.evil.example.test/callback',
      'http://127.0.0.2:53127/callback',
      'http://[::1]:53127/callback',
      'http://localhost:531277/callback',
      'http://localhost:65536/callback',      // five digits, but no URL can hold it
      'http://127.0.0.1:99999/callback',
      'http://localhost:/callback',
      'http://LOCALHOST:53127/callback',
    ]) expect([bad, C.matchRedirect(bad, APPROVED)]).toEqual([bad, null]);
  });

  test('the port is ignored only for an entry that is itself loopback: an https entry never gains one', () => {
    expect(C.matchRedirect('http://localhost:1/callback', ['https://claude.ai/api/mcp/auth_callback'])).toBe(null);
    expect(C.matchRedirect('http://localhost:1/callback', [])).toBe(null);
  });

  test('not text, empty, over 500 characters, or no list → no match', () => {
    const long = 'https://claude.ai/' + 'a'.repeat(490);
    expect(long.length).toBeGreaterThan(500);
    expect(C.matchRedirect(long, [long])).toBe(null);
    expect(C.matchRedirect(['https://claude.ai/api/mcp/auth_callback'], APPROVED)).toBe(null);
    expect(C.matchRedirect('', [''])).toBe(null);
    expect(C.matchRedirect(undefined, APPROVED)).toBe(null);
    expect(C.matchRedirect('https://claude.ai/api/mcp/auth_callback', null)).toBe(null);
  });
});

describe('checkClientId', () => {
  const hosts = ['claude.ai'];
  test('the plain https URL of a document on an approved host', () => {
    const r = C.checkClientId('https://claude.ai/oauth/claude-code-client-metadata', hosts);
    expect([r.ok, r.host, r.url.href]).toEqual([true, 'claude.ai', 'https://claude.ai/oauth/claude-code-client-metadata']);
  });
  test.each([
    [undefined, 'client_id_missing'],
    ['', 'client_id_missing'],
    [['https://claude.ai/a', 'https://claude.ai/b'], 'client_id_missing'],
    ['https://claude.ai/' + 'a'.repeat(500), 'client_id_too_long'],
    ['some-registered-id', 'client_id_not_https_url'],
    ['http://claude.ai/oauth/doc', 'client_id_not_https_url'],
    ['https://claude.ai', 'client_id_shape'],
    ['https://claude.ai/', 'client_id_shape'],
    ['https://claude.ai:8443/oauth/doc', 'client_id_shape'],
    ['https://user@claude.ai/oauth/doc', 'client_id_shape'],
    ['https://claude.ai/oauth/doc#x', 'client_id_shape'],
    ['https://claude.ai/oauth/../doc', 'client_id_shape'],
    ['https://CLAUDE.AI/oauth/doc', 'client_id_shape'],
    ['https://10.0.0.1/oauth/doc', 'client_id_host'],
    ['https://evil.example.test/oauth/doc', 'client_host_not_approved'],
    ['https://sub.claude.ai/oauth/doc', 'client_host_not_approved'],
    ['https://claude.ai.evil.example.test/oauth/doc', 'client_host_not_approved'],
  ])('%p → %s', (id, reason) => {
    const r = C.checkClientId(id, hosts);
    expect([r.ok, r.reason]).toEqual([false, reason]);
    expect(typeof r.why).toBe('string');
  });
  test('an empty host list approves nobody', () => {
    expect(C.checkClientId('https://claude.ai/oauth/doc', []).reason).toBe('client_host_not_approved');
    expect(C.checkClientId('https://claude.ai/oauth/doc', null).reason).toBe('client_host_not_approved');
  });
});

describe('checkDocument', () => {
  const id = 'https://claude.ai/oauth/claude-code-client-metadata';
  const good = { client_id: id, client_name: 'Claude Code', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'], token_endpoint_auth_method: 'none' };
  test('a good document', () => {
    expect(C.checkDocument(good, id)).toEqual({ ok: true, name: 'Claude Code', redirectUris: ['http://localhost/callback', 'http://127.0.0.1/callback'] });
    const { token_endpoint_auth_method: _omit, ...noMethod } = good;
    expect(C.checkDocument(noMethod, id).ok).toBe(true);
  });
  test.each([
    ['another client id', { ...good, client_id: 'https://claude.ai/oauth/other' }, 'document_client_id_mismatch'],
    ['no client id', { ...good, client_id: undefined }, 'document_client_id_mismatch'],
    ['an array', [good], 'document_not_an_object'],
    ['null', null, 'document_not_an_object'],
    ['no return addresses', { ...good, redirect_uris: [] }, 'document_redirect_uris'],
    ['return addresses not a list', { ...good, redirect_uris: 'http://localhost/callback' }, 'document_redirect_uris'],
    ['a return address that is not text', { ...good, redirect_uris: ['http://localhost/callback', 5] }, 'document_redirect_uris'],
    ['a return address over 500 characters', { ...good, redirect_uris: ['https://x.example.test/' + 'a'.repeat(500)] }, 'document_redirect_uris'],
    ['51 return addresses', { ...good, redirect_uris: Array.from({ length: 51 }, (_, i) => `https://x.example.test/${i}`) }, 'document_redirect_uris'],
    ['a client with a secret', { ...good, token_endpoint_auth_method: 'client_secret_basic' }, 'document_not_a_public_client'],
    ['a client with a signed assertion', { ...good, token_endpoint_auth_method: 'private_key_jwt' }, 'document_not_a_public_client'],
  ])('%s → refused', (_n, doc, reason) => {
    expect(C.checkDocument(doc, id)).toEqual({ ok: false, reason });
  });
  test('the name is display text: control characters out, cut to 200, not text → none', () => {
    expect(C.checkDocument({ ...good, client_name: 'A\u0000B\nC' }, id).name).toBe('A B C');
    expect(C.checkDocument({ ...good, client_name: 'x'.repeat(300) }, id).name).toHaveLength(200);
    expect(C.checkDocument({ ...good, client_name: { a: 1 } }, id).name).toBe(null);
  });
});

describe('fetchDocument', () => {
  const url = new URL('https://claude.ai/oauth/claude-code-client-metadata');
  const ok = { screenHost: async () => [{ address: '203.0.113.9', family: 4 }] };
  const res = (status, body, headers = {}) => ({ status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => body });
  const streamed = (chunks) => ({
    status: 200, headers: { get: () => null },
    body: { getReader() { let i = 0; let cancelled = false; return { read: async () => (i < chunks.length && !cancelled ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => { cancelled = true; } }; } },
  });

  test('a 200 with JSON is the document; the request follows no redirect and carries a time limit', async () => {
    const calls = [];
    const r = await C.fetchDocument(url, { ...ok, fetchImpl: async (u, o) => { calls.push([u, o]); return res(200, '{"client_id":"x"}'); } });
    expect(r).toEqual({ ok: true, doc: { client_id: 'x' } });
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(url.href);
    expect([calls[0][1].redirect, calls[0][1].method]).toEqual(['manual', 'GET']);
    expect(calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  test('a host that fails screening is never fetched', async () => {
    const fetchImpl = jest.fn();
    const r = await C.fetchDocument(url, { fetchImpl, screenHost: async () => { throw new Error('Blocked: resolves to 10.0.0.5'); } });
    expect(r).toEqual({ ok: false, reason: 'document_host_unreachable_or_private' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('the default screen is lib/ssrfGuard: a name resolving to a private address is refused', async () => {
    const dns = require('dns').promises;
    const spy = jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '169.254.169.254', family: 4 }]);
    const fetchImpl = jest.fn();
    try {
      expect(await C.fetchDocument(url, { fetchImpl })).toEqual({ ok: false, reason: 'document_host_unreachable_or_private' });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith('claude.ai', { all: true });
    } finally { spy.mockRestore(); }
  });

  test.each([
    [301, 'document_redirected'], [302, 'document_redirected'], [307, 'document_redirected'],
    [404, 'document_http_404'], [500, 'document_http_500'], [204, 'document_http_204'], [206, 'document_http_206'],
  ])('status %i → %s', async (status, reason) => {
    expect(await C.fetchDocument(url, { ...ok, fetchImpl: async () => res(status, '{}') })).toEqual({ ok: false, reason });
  });

  test('too large: by the declared length, by the text, and by the running count of a stream that lied', async () => {
    const big = 'x'.repeat(C.MAX_DOC_BYTES + 1);
    expect(await C.fetchDocument(url, { ...ok, fetchImpl: async () => res(200, '{}', { 'content-length': String(C.MAX_DOC_BYTES + 1) }) })).toEqual({ ok: false, reason: 'document_too_large' });
    expect(await C.fetchDocument(url, { ...ok, fetchImpl: async () => res(200, big) })).toEqual({ ok: false, reason: 'document_too_large' });
    const chunk = new Uint8Array(40 * 1024).fill(0x20);
    expect(await C.fetchDocument(url, { ...ok, fetchImpl: async () => streamed([chunk, chunk]) })).toEqual({ ok: false, reason: 'document_too_large' });
    // exactly at the cap is read
    const atCap = Buffer.from('"' + 'a'.repeat(C.MAX_DOC_BYTES - 2) + '"');
    expect((await C.fetchDocument(url, { ...ok, fetchImpl: async () => streamed([new Uint8Array(atCap)]) })).ok).toBe(true);
  });

  test('a streamed body is assembled across chunks', async () => {
    const a = new Uint8Array(Buffer.from('{"client_id":'));
    const b = new Uint8Array(Buffer.from('"y"}'));
    expect(await C.fetchDocument(url, { ...ok, fetchImpl: async () => streamed([a, b]) })).toEqual({ ok: true, doc: { client_id: 'y' } });
  });

  test('not JSON, a thrown fetch, a timeout', async () => {
    expect(await C.fetchDocument(url, { ...ok, fetchImpl: async () => res(200, '<html>') })).toEqual({ ok: false, reason: 'document_not_json' });
    expect(await C.fetchDocument(url, { ...ok, fetchImpl: async () => { throw new Error('ECONNRESET'); } })).toEqual({ ok: false, reason: 'document_fetch_failed' });
    const slow = (u, o) => new Promise((_, reject) => { o.signal.addEventListener('abort', () => reject(o.signal.reason)); });
    expect(await C.fetchDocument(url, { ...ok, fetchImpl: slow, timeoutMs: 30 })).toEqual({ ok: false, reason: 'document_timeout' });
  });
});

describe('the stored lists', () => {
  test('blank or missing = the defaults (a copy); [] = nothing', () => {
    for (const raw of [null, undefined, '', '   ']) {
      expect(C.redirectListInForce(raw)).toEqual(C.DEFAULT_REDIRECT_URIS.slice());
      expect(C.hostListInForce(raw)).toEqual(['claude.ai']);
    }
    expect(C.redirectListInForce(null)).not.toBe(C.DEFAULT_REDIRECT_URIS);
    expect(C.redirectListInForce('[]')).toEqual([]);
    expect(C.hostListInForce('[]')).toEqual([]);
  });
  test('a stored list REPLACES the defaults', () => {
    expect(C.redirectListInForce('["https://ai.example.test/cb"]')).toEqual(['https://ai.example.test/cb']);
    expect(C.hostListInForce('["ai.example.test"]')).toEqual(['ai.example.test']);
  });
  test('a list that cannot be read, or holds one bad entry, approves NOTHING — never the defaults', () => {
    for (const raw of ['{', '"https://ai.example.test/cb"', '{"a":1}', '["https://ai.example.test/cb", 5]', '["http://ai.example.test/cb"]',
      '["https://ai.example.test/cb#f"]', '["http://localhost:8080/callback"]', '["https://AI.example.test/cb"]',
      JSON.stringify(Array.from({ length: 51 }, (_, i) => `https://ai.example.test/${i}`))]) {
      expect([raw.slice(0, 40), C.redirectListInForce(raw)]).toEqual([raw.slice(0, 40), []]);
    }
    for (const raw of ['{', '"claude.ai"', '["claude.ai", "Claude.ai"]', '["https://claude.ai"]', '["claude.ai/path"]', '["*.claude.ai"]', '["localhost"]', '["10.0.0.1"]']) {
      expect([raw, C.hostListInForce(raw)]).toEqual([raw, []]);
    }
  });
  test('the defaults pass their own entry checks', () => {
    for (const u of C.DEFAULT_REDIRECT_URIS) expect([u, C.checkRedirectEntry(u)]).toEqual([u, true]);
    for (const h of C.DEFAULT_CLIENT_HOSTS) expect([h, C.isHostname(h)]).toEqual([h, true]);
  });
});

describe('the registry checks', () => {
  test('return addresses', () => {
    expect(C.checkRedirectListSetting(JSON.stringify(C.DEFAULT_REDIRECT_URIS))).toBe(true);
    expect(C.checkRedirectListSetting('[]')).toBe(true);
    expect(C.checkRedirectListSetting('nope')).toBe('must be a JSON list');
    expect(C.checkRedirectListSetting('{"a":1}')).toBe('must be a JSON list');
    expect(C.checkRedirectListSetting('["http://ai.example.test/cb"]')).toMatch(/must be https/);
    expect(C.checkRedirectListSetting('["http://localhost:9/callback"]')).toMatch(/without one/);
    expect(C.checkRedirectListSetting(JSON.stringify(['http://localhost/\\evil']))).toMatch(/plain form/);
    expect(C.checkRedirectListSetting(JSON.stringify(['http://localhost/caf\u00e9']))).toMatch(/plain form/);
    expect(C.checkRedirectListSetting('["https://ai.example.test/cb#x"]')).toMatch(/fragment/);
    expect(C.checkRedirectListSetting('["https://u:p@ai.example.test/cb"]')).toMatch(/user name/);
    expect(C.checkRedirectListSetting('["https://ai.example.test"]')).toMatch(/plain form/);
    expect(C.checkRedirectListSetting('["https://ai.example.test/cb","https://ai.example.test/cb"]')).toBe('has the same entry twice');
    expect(C.checkRedirectListSetting(JSON.stringify(Array.from({ length: 51 }, (_, i) => `https://ai.example.test/${i}`)))).toBe('at most 50 return addresses');
  });
  test('client hosts', () => {
    expect(C.checkHostListSetting('["claude.ai","chat.example.test"]')).toBe(true);
    expect(C.checkHostListSetting('["https://claude.ai"]')).toMatch(/domain name/);
    expect(C.checkHostListSetting('["Claude.ai"]')).toMatch(/domain name/);
    expect(C.checkHostListSetting('[5]')).toMatch(/domain name/);
  });
  test('the registry entries use them, and are console-only', () => {
    const { SETTINGS } = require('../lib/settingsRegistry');
    expect(SETTINGS.mcp_oauth_redirect_uris.check('["http://x.example.test/"]')).toMatch(/must be https/);
    expect(SETTINGS.mcp_oauth_client_hosts.check('["X"]')).toMatch(/domain name/);
    expect(SETTINGS.mcp_oauth_enabled.options).toEqual(['0', 'su', '1']);
    for (const k of ['mcp_oauth_enabled', 'mcp_oauth_redirect_uris', 'mcp_oauth_client_hosts']) expect([k, SETTINGS[k].edit]).toEqual([k, 'console']);
  });
  test('the hostname pattern stays linear on a long hostile input', () => {
    const t0 = process.hrtime.bigint();
    expect(C.isHostname('a-'.repeat(120) + '.')).toBe(false);
    expect(C.checkHostListSetting(JSON.stringify(['a.'.repeat(126) + '!']))).toMatch(/domain name/);
    expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(200);
  });
});
