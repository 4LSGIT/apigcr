// tests/frontDoorWorker.test.js
//
// The front-door Worker (cloudflare/front-door/src/handler.js, hosts-routes
// S4b1): what it forwards, what it strips, what it refuses to do — and the
// contract with the origin's half (lib/frontDoor.js).
//
// The handler is plain CommonJS and is the module under test; it is not
// mocked. `fetchImpl` is a recording stub, except in the contract tests,
// where it is node's real fetch pointed at a real express app that mounts
// the real lib/frontDoor middleware — so the Worker's request crosses a
// socket and is judged by the code that will judge it in production.
//
// NOT covered here, because jest cannot run it: src/index.mjs (the module
// entry wrangler bundles) and the Workers runtime itself. Node's Request /
// Headers / fetch stand in for it.
//
// Where a URL must reach the handler with bytes node's own Request would
// rewrite at construction ("..", a raw non-ASCII letter), the request is a
// plain object with the four properties the handler reads.
//
// The secrets and the origin below are fixtures, plainly not real ones.
// Every wait is bounded (the http server closes in afterAll; fetches carry a
// timeout signal; nothing polls).
//
// NO TEST HERE REACHES A REAL HOST. Real host NAMES appear only as inert
// strings (a visitor's URL handed to the handler, a Host value, a seed); every
// target a fetch could go to is the local server. The contract app's redirect
// once pointed at a real site: with the handler changed to FOLLOW redirects
// (the mutation that test exists for) node's fetch went there, carrying the
// test's headers — production logged the requests (2026-12-08). It points at
// the local server now, and as the net under that, a name that is not an
// address is never resolved: dns.lookup is replaced for the whole file,
// records the name, and an afterEach fails the test that asked.
'use strict';

const dns = require('dns');
const net = require('net');
const http = require('http');
const express = require('express');

const resolved = [];
beforeAll(() => {
  const realLookup = dns.lookup;
  jest.spyOn(dns, 'lookup').mockImplementation((hostname, options, callback) => {
    // an address literal is not a name (server.listen and net.connect both pass theirs through here)
    if (net.isIP(String(hostname))) return realLookup(hostname, options, callback);
    resolved.push(String(hostname));
    (typeof options === 'function' ? options : callback)(Object.assign(new Error('this test file resolves no names'), { code: 'ENOTFOUND' }));
  });
});
afterAll(() => { dns.lookup.mockRestore(); });
afterEach(() => { const names = resolved.splice(0); expect(names).toEqual([]); });

const worker = require('../cloudflare/front-door/src/handler');
const frontDoor = require('../lib/frontDoor');
const firmConfig = require('../lib/firmConfig');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');

const SECRET = 'test-front-door-secret-AAAA';
const ORIGIN = 'https://origin-fixture.invalid';
const ENV = Object.freeze({ ORIGIN_URL: ORIGIN, FRONT_DOOR_SECRET: SECRET });
const VISITOR_IP = '203.0.113.77';

/** A recording fetch stub. `answer` is a Response, or a function of (url, init). */
function stub(answer = new Response('origin-body', { status: 200 })) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    return typeof answer === 'function' ? answer(url, init) : answer;
  };
  f.calls = calls;
  return f;
}

/** A visitor's request as Cloudflare hands it over: cf-connecting-ip set by the edge. */
function visitor(url, init = {}) {
  const headers = new Headers(init.headers || {});
  if (!init.noCfIp && !headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', VISITOR_IP);
  const { noCfIp, ...rest } = init;
  return new Request(url, { ...rest, headers });
}

async function textOf(res) {
  return res.text();
}

/** Everything of a Response the Worker made that a visitor can read. */
async function everythingIn(res) {
  let out = `${res.status} ${res.statusText}\n`;
  for (const [k, v] of res.headers) out += `${k}: ${v}\n`;
  return out + (await res.text());
}

describe('the header names', () => {
  test('are exported, lower-case, and the stripped list is the three it sets, x-forwarded-host and the origin\'s two tenant headers', () => {
    expect(worker.SECRET_HEADER).toBe('x-yc-front-door');
    expect(worker.HOST_HEADER).toBe('x-original-host');
    expect(worker.CLIENT_IP_HEADER).toBe('x-yc-client-ip');
    expect(worker.TENANT_HEADER).toBe('x-yc-tenant');
    expect(worker.TENANT_PROOF_HEADER).toBe('x-yc-tenant-proof');
    expect([...worker.STRIPPED_HEADERS].sort()).toEqual(['x-forwarded-host', 'x-original-host', 'x-yc-client-ip', 'x-yc-front-door', 'x-yc-tenant', 'x-yc-tenant-proof']);
    expect([...worker.NOT_FORWARDED]).toEqual(['host']);
  });
  test('each side names its headers once, and the two sides agree', () => {
    expect(worker.SECRET_HEADER).toBe(frontDoor.HEADER);
    expect(worker.HOST_HEADER).toBe(frontDoor.HOST_HEADER);
    expect(worker.CLIENT_IP_HEADER).toBe(frontDoor.CLIENT_IP_HEADER);
    // T8c: the pair the origin honours on a loopback self-call is the pair the Worker removes from a visitor's request
    expect(worker.TENANT_HEADER).toBe(frontDoor.TENANT_HEADER);
    expect(worker.TENANT_PROOF_HEADER).toBe(frontDoor.TENANT_PROOF_HEADER);
    expect(frontDoor.TENANT_HEADER).toEqual(expect.any(String));
    expect(frontDoor.TENANT_PROOF_HEADER).toEqual(expect.any(String));
    expect(frontDoor.TENANT_HEADER).not.toBe(frontDoor.TENANT_PROOF_HEADER);
  });
});

describe('not configured: 503, and nothing is called', () => {
  const BAD = [
    ['no env at all', undefined],
    ['an empty env', {}],
    ['no ORIGIN_URL', { FRONT_DOOR_SECRET: SECRET }],
    ['a blank ORIGIN_URL', { ORIGIN_URL: '   ', FRONT_DOOR_SECRET: SECRET }],
    ['no secret', { ORIGIN_URL: ORIGIN }],
    ['a blank secret', { ORIGIN_URL: ORIGIN, FRONT_DOOR_SECRET: ' \n' }],
    ['a secret that is not a string', { ORIGIN_URL: ORIGIN, FRONT_DOOR_SECRET: 12345 }],
    ['a secret that is not a legal header value', { ORIGIN_URL: ORIGIN, FRONT_DOOR_SECRET: 'fake\nsecret' }],
    ['an http origin', { ORIGIN_URL: 'http://origin-fixture.invalid', FRONT_DOOR_SECRET: SECRET }],
    ['an origin with a path', { ORIGIN_URL: `${ORIGIN}/app`, FRONT_DOOR_SECRET: SECRET }],
    ['an origin with a query', { ORIGIN_URL: `${ORIGIN}/?a=1`, FRONT_DOOR_SECRET: SECRET }],
    ['an origin with an empty query', { ORIGIN_URL: `${ORIGIN}/?`, FRONT_DOOR_SECRET: SECRET }],
    ['an origin with a fragment', { ORIGIN_URL: `${ORIGIN}/#x`, FRONT_DOOR_SECRET: SECRET }],
    ['an origin with credentials', { ORIGIN_URL: 'https://user:fakepass@origin-fixture.invalid', FRONT_DOOR_SECRET: SECRET }],
    ['an origin with a user', { ORIGIN_URL: 'https://user@origin-fixture.invalid', FRONT_DOOR_SECRET: SECRET }],
    ['an origin that is not a URL', { ORIGIN_URL: 'origin-fixture.invalid', FRONT_DOOR_SECRET: SECRET }],
    ['an origin with a space inside', { ORIGIN_URL: 'https://origin fixture.invalid', FRONT_DOOR_SECRET: SECRET }],
    ['an origin with a backslash path', { ORIGIN_URL: `${ORIGIN}\\app`, FRONT_DOOR_SECRET: SECRET }],
    ['another scheme', { ORIGIN_URL: 'ftp://origin-fixture.invalid', FRONT_DOOR_SECRET: SECRET }],
  ];
  test.each(BAD)('%s', async (_name, env) => {
    const f = stub();
    const res = await worker.handle(visitor('https://4lsg.yisracase.com/login'), env, f);
    expect(f.calls).toEqual([]);
    expect(res.status).toBe(503);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    const all = await everythingIn(res);
    expect(all).toMatch(/Service Unavailable$/);
    for (const v of Object.values(env || {})) {
      if (typeof v === 'string' && v.trim()) expect(all).not.toContain(v.trim());
    }
    expect(all).not.toContain('origin-fixture');
  });

  test.each([[ORIGIN], [`${ORIGIN}/`], [`  ${ORIGIN}  `], ['https://ORIGIN-fixture.invalid'], [`${ORIGIN}:8443`]])(
    'ORIGIN_URL %j is a good origin', async (originUrl) => {
      const f = stub();
      const res = await worker.handle(visitor('https://4lsg.yisracase.com/login'), { ORIGIN_URL: originUrl, FRONT_DOOR_SECRET: SECRET }, f);
      expect(res.status).toBe(200);
      expect(f.calls).toHaveLength(1);
      const port = /:8443/.test(originUrl) ? ':8443' : '';
      expect(f.calls[0].url).toBe(`${ORIGIN}${port}/login`);
    });

  test('the secret is sent trimmed', async () => {
    const f = stub();
    await worker.handle(visitor('https://4lsg.yisracase.com/'), { ORIGIN_URL: ORIGIN, FRONT_DOOR_SECRET: `  ${SECRET}\n` }, f);
    expect(f.calls[0].init.headers.get(worker.SECRET_HEADER)).toBe(SECRET);
  });
});

describe('the loop guard: a request for the origin\'s own host is not forwarded', () => {
  test.each([
    ['https://origin-fixture.invalid/login'],
    ['https://ORIGIN-FIXTURE.invalid/login'],
    ['https://origin-fixture.invalid:8443/x?y=1'],
    ['http://origin-fixture.invalid/'],
  ])('%s', async (url) => {
    const f = stub();
    const res = await worker.handle(visitor(url), ENV, f);
    expect(f.calls).toEqual([]);
    expect(res.status).toBe(508);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    const all = await everythingIn(res);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain('origin-fixture');
  });
  test('a host that only contains the origin\'s is forwarded', async () => {
    const f = stub();
    const res = await worker.handle(visitor('https://x.origin-fixture.invalid.example/'), ENV, f);
    expect(res.status).toBe(200);
    expect(f.calls).toHaveLength(1);
  });
});

// What is pinned here is the STRING the handler gives to fetch. fetch parses
// it like any URL; what then goes out on the wire is pinned, for node, in the
// contract tests below.
describe('the target URL: the string given to fetch is the origin, then the path and query as written', () => {
  /** Only what the handler reads. For bytes node's Request would rewrite. */
  const raw = (url) => ({ url, method: 'GET', headers: new Headers({ 'cf-connecting-ip': VISITOR_IP }), body: null });

  test.each([
    ['/', '/'],
    ['', '/'],
    ['/login', '/login'],
    ['/a/b/?x=1&y=2', '/a/b/?x=1&y=2'],
    ['/a%2Fb/c', '/a%2Fb/c'],
    ['/a%2fb', '/a%2fb'],
    ['/a/../b', '/a/../b'],
    ['/a/./b/..', '/a/./b/..'],
    ['/%2e%2e/%2E%2E/etc', '/%2e%2e/%2E%2E/etc'],
    ['//double//slash', '//double//slash'],
    ['/p?', '/p?'],
    ['?q=1', '/?q=1'],
    ['/p?a=b?c=d&e=%20+', '/p?a=b?c=d&e=%20+'],
    ['/caf%C3%A9/%E2%9C%93?n=%C3%A9', '/caf%C3%A9/%E2%9C%93?n=%C3%A9'],
    ['/café', '/café'],
    ['/a b', '/a b'],
    ['/p?next=https://evil.example/@x', '/p?next=https://evil.example/@x'],
    ['/@origin-fixture.invalid/x', '/@origin-fixture.invalid/x'],
    ['/p#frag', '/p'],
    ['/p?x=1#frag?y', '/p?x=1'],
  ])('%j: the string given to fetch ends %j', async (rest, expected) => {
    const f = stub();
    await worker.handle(raw(`https://4lsg.yisracase.com${rest}`), ENV, f);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe(ORIGIN + expected);
  });

  test('a port and credentials in the visitor\'s URL stay out of the string given to fetch', async () => {
    const f = stub();
    await worker.handle(raw('https://u:p@4lsg.yisracase.com:8443/x?y'), ENV, f);
    expect(f.calls[0].url).toBe(`${ORIGIN}/x?y`);
  });

  test('through a real Request, the string given to fetch: path, encoded slash, empty query', async () => {
    const f = stub();
    await worker.handle(visitor('https://4lsg.yisracase.com/a%2Fb//c?'), ENV, f);
    expect(f.calls[0].url).toBe(`${ORIGIN}/a%2Fb//c?`);
  });

  test.each([['not a url'], ['/relative/only'], ['']])('an unreadable URL %j: 400, nothing called', async (url) => {
    const f = stub();
    const res = await worker.handle(raw(url), ENV, f);
    expect(f.calls).toEqual([]);
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await everythingIn(res)).not.toContain(SECRET);
  });

  test('pathAndQuery slices, it does not parse', () => {
    expect(worker.pathAndQuery('https://h.example/a/../b?c#d')).toBe('/a/../b?c');
    expect(worker.pathAndQuery('https://h.example')).toBe('/');
    expect(worker.pathAndQuery('nope')).toBeNull();
  });
});

describe('the headers it sends', () => {
  async function sent(request, env = ENV) {
    const f = stub();
    await worker.handle(request, env, f);
    expect(f.calls).toHaveLength(1);
    return f.calls[0].init.headers;
  }

  test('the secret, the visitor\'s host and the visitor\'s address', async () => {
    const h = await sent(visitor('https://4lsg.yisracase.com/login'));
    expect(h).toBeInstanceOf(Headers);
    expect(h.get('x-yc-front-door')).toBe(SECRET);
    expect(h.get('x-original-host')).toBe('4lsg.yisracase.com');
    expect(h.get('x-yc-client-ip')).toBe(VISITOR_IP);
  });

  test.each([
    ['https://WWW.4LSG.com/x', 'www.4lsg.com'],
    ['https://www.4lsg.com:8443/x', 'www.4lsg.com'],
    ['https://www.4lsg.com:443/x', 'www.4lsg.com'],
    ['http://4lsg.com/x', '4lsg.com'],
  ])('x-original-host of %s is %s: lower-case, no port', async (url, host) => {
    expect((await sent(visitor(url))).get('x-original-host')).toBe(host);
  });

  test('what a visitor forged never reaches the origin with the visitor\'s value', async () => {
    const h = await sent(visitor('https://4lsg.yisracase.com/login', {
      headers: {
        'x-yc-front-door': 'forged-secret',
        'x-original-host': 'app.4lsg.com',
        'x-yc-client-ip': '198.51.100.1',
        'x-forwarded-host': 'app.4lsg.com',
        'x-yc-tenant': '2',
        'x-yc-tenant-proof': 'forged-proof',
      },
    }));
    expect(h.get('x-yc-front-door')).toBe(SECRET);
    expect(h.get('x-original-host')).toBe('4lsg.yisracase.com');
    expect(h.get('x-yc-client-ip')).toBe(VISITOR_IP);
    expect(h.has('x-forwarded-host')).toBe(false);
    expect(h.has('x-yc-tenant')).toBe(false);
    expect(h.has('x-yc-tenant-proof')).toBe(false);
    const all = [...h].map(([k, v]) => `${k}: ${v}`).join('\n');
    expect(all).not.toMatch(/forged-secret|forged-proof|app\.4lsg\.com|198\.51\.100\.1/);
  });

  test('mixed-case and repeated forged names are all removed', async () => {
    const headers = new Headers();
    headers.append('X-YC-Front-Door', 'forged-1');
    headers.append('x-yc-front-door', 'forged-2');
    headers.append('X-Original-Host', 'app.4lsg.com');
    headers.append('x-original-host', 'evil.example');
    headers.append('X-Yc-Client-Ip', '198.51.100.1');
    headers.append('x-yc-client-ip', '198.51.100.2');
    headers.append('X-Forwarded-Host', 'app.4lsg.com');
    headers.append('x-forwarded-host', 'evil.example');
    headers.append('X-YC-Tenant', '2');
    headers.append('x-yc-tenant', '3');
    headers.append('X-Yc-Tenant-Proof', 'forged-a');
    headers.append('x-yc-tenant-proof', 'forged-b');
    const h = await sent(visitor('https://4lsg.yisracase.com/', { headers }));
    expect(h.get('x-yc-front-door')).toBe(SECRET);
    expect(h.get('x-original-host')).toBe('4lsg.yisracase.com');
    expect(h.get('x-yc-client-ip')).toBe(VISITOR_IP);
    expect(h.has('x-forwarded-host')).toBe(false);
    expect(h.has('x-yc-tenant')).toBe(false);
    expect(h.has('x-yc-tenant-proof')).toBe(false);
    expect([...h].map(([k, v]) => `${k}: ${v}`).join('\n')).not.toMatch(/forged|evil|app\.4lsg|198\.51/);
  });

  test('no cf-connecting-ip (wrangler dev): no x-yc-client-ip is sent — not even the visitor\'s own', async () => {
    const h = await sent(visitor('https://4lsg.yisracase.com/', { noCfIp: true, headers: { 'x-yc-client-ip': '198.51.100.1' } }));
    expect(h.has('x-yc-client-ip')).toBe(false);
    expect(h.has('cf-connecting-ip')).toBe(false);
    const blank = await sent(visitor('https://4lsg.yisracase.com/', { headers: { 'cf-connecting-ip': '  ' } }));
    expect(blank.has('x-yc-client-ip')).toBe(false);
  });

  test('the address is copied as Cloudflare gave it, IPv6 too', async () => {
    const h = await sent(visitor('https://4lsg.yisracase.com/', { headers: { 'cf-connecting-ip': '2001:db8::7' } }));
    expect(h.get('x-yc-client-ip')).toBe('2001:db8::7');
    expect(h.get('cf-connecting-ip')).toBe('2001:db8::7');
  });

  test('everything else goes through untouched; host is not copied', async () => {
    const mine = {
      cookie: 'a=1; b=2',
      authorization: 'Bearer not-a-real-token',
      'content-type': 'application/json',
      range: 'bytes=0-99',
      'x-forwarded-for': '198.51.100.9, 203.0.113.77',
      'x-forwarded-proto': 'https',
      'cf-connecting-ip': VISITOR_IP,
      'cf-ray': 'abc123',
      'user-agent': 'jest',
      'accept-language': 'en',
      'x-api-key': 'not-a-real-key',
      'if-none-match': '"etag"',
    };
    const req = { url: 'https://4lsg.yisracase.com/x', method: 'GET', headers: new Headers({ ...mine, host: '4lsg.yisracase.com' }), body: null };
    const h = await sent(req);
    for (const [k, v] of Object.entries(mine)) expect(h.get(k)).toBe(v);
    expect(h.has('host')).toBe(false);
    expect([...h.keys()].sort()).toEqual([...Object.keys(mine), 'x-original-host', 'x-yc-client-ip', 'x-yc-front-door'].sort());
  });

  test('the visitor\'s own request is not changed', async () => {
    const req = visitor('https://4lsg.yisracase.com/', { headers: { 'x-original-host': 'app.4lsg.com' } });
    await sent(req);
    expect(req.headers.get('x-original-host')).toBe('app.4lsg.com');
    expect(req.headers.has('x-yc-front-door')).toBe(false);
  });
});

describe('the subrequest', () => {
  test.each(['GET', 'HEAD', 'POST', 'PUT', 'DELETE'])('%s never reads through Cloudflare\'s cache: cache is no-store', async (method) => {
    const f = stub();
    await worker.handle(visitor('https://4lsg.yisracase.com/scripts.js', { method }), ENV, f);
    expect(f.calls[0].init.cache).toBe('no-store');
  });

  test.each(['GET', 'HEAD'])('%s: no body, redirect manual, cache no-store, nothing else', async (method) => {
    const f = stub();
    await worker.handle(visitor('https://4lsg.yisracase.com/x', { method }), ENV, f);
    const { init } = f.calls[0];
    expect(Object.keys(init).sort()).toEqual(['cache', 'headers', 'method', 'redirect']);
    expect(init.method).toBe(method);
    expect(init.redirect).toBe('manual');
  });

  test.each(['GET', 'HEAD', 'get'])('%s never sends a body, even if the request object carries one', async (method) => {
    const f = stub();
    const body = new ReadableStream();
    await worker.handle({ url: 'https://4lsg.yisracase.com/x', method, headers: new Headers(), body }, ENV, f);
    expect('body' in f.calls[0].init).toBe(false);
    expect('duplex' in f.calls[0].init).toBe(false);
  });

  test.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('%s without a body: the method, no body', async (method) => {
    const f = stub();
    await worker.handle(visitor('https://4lsg.yisracase.com/x', { method }), ENV, f);
    const { init } = f.calls[0];
    expect(init.method).toBe(method);
    expect(Object.keys(init).sort()).toEqual(['cache', 'headers', 'method', 'redirect']);
  });

  test('a POST body is handed on as the stream it arrived as, unread', async () => {
    const chunks = ['first-', 'second-', 'third'];
    let pulled = 0;
    const source = new ReadableStream({
      pull(controller) {
        if (pulled < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[pulled++]));
        else controller.close();
      },
    }, { highWaterMark: 0 });
    const req = visitor('https://4lsg.yisracase.com/upload', {
      method: 'POST', body: source, duplex: 'half', headers: { 'content-type': 'application/octet-stream' },
    });
    const incoming = req.body;
    let seen = null;
    const f = stub((url, init) => {
      seen = { bodyUsed: req.bodyUsed, pulled, locked: incoming.locked, same: init.body === incoming };
      return new Response('ok');
    });
    await worker.handle(req, ENV, f);
    // at the moment fetch was called: the incoming stream itself, nothing read from it
    expect(seen).toEqual({ bodyUsed: false, pulled: 0, locked: false, same: true });
    const { url, init } = f.calls[0];
    expect(Object.keys(init).sort()).toEqual(['body', 'cache', 'duplex', 'headers', 'method', 'redirect']);
    expect(init.duplex).toBe('half');
    expect(init.redirect).toBe('manual');
    // and it is a usable fetch init: the origin's side reads the whole body
    const arrived = new Request(url, init);
    expect(await arrived.text()).toBe('first-second-third');
    expect(pulled).toBe(3);
  });

  test('the response is the origin\'s own object: status, headers and body untouched', async () => {
    const originRes = new Response('{"a":1}', { status: 201, headers: { 'content-type': 'application/json', 'set-cookie': 'sid=1; HttpOnly', 'x-app-build': 'b1' } });
    const f = stub(originRes);
    const res = await worker.handle(visitor('https://4lsg.yisracase.com/x'), ENV, f);
    expect(res).toBe(originRes);
    expect(res.bodyUsed).toBe(false);
  });

  test('a 302 comes back as a 302 with its Location', async () => {
    const originRes = new Response(null, { status: 302, headers: { location: 'https://4lsg.com/x' } });
    const res = await worker.handle(visitor('https://www.4lsg.com/x'), ENV, stub(originRes));
    expect(res).toBe(originRes);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://4lsg.com/x');
  });

  test.each([500, 502, 503, 404, 401])('a %i from the origin passes through unchanged', async (status) => {
    const originRes = new Response('origin says no', { status, headers: { 'x-from': 'origin' } });
    const res = await worker.handle(visitor('https://4lsg.yisracase.com/x'), ENV, stub(originRes));
    expect(res).toBe(originRes);
    expect(res.status).toBe(status);
    expect(await textOf(res)).toBe('origin says no');
  });

  test('a subrequest that throws: 502, and nothing of the error, the origin or the secret', async () => {
    const f = stub(() => { throw new TypeError(`connect failed to ${ORIGIN} with ${SECRET}`); });
    const res = await worker.handle(visitor('https://4lsg.yisracase.com/x'), ENV, f);
    expect(f.calls).toHaveLength(1);
    expect(res.status).toBe(502);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/);
    const all = await everythingIn(res);
    expect(all).toMatch(/Bad Gateway$/);
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain('origin-fixture');
    expect(all).not.toContain('connect failed');
  });

  test('a subrequest that rejects is a 502 too', async () => {
    const res = await worker.handle(visitor('https://4lsg.yisracase.com/x'), ENV, () => Promise.reject(new Error('nope')));
    expect(res.status).toBe(502);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// The contract: the Worker's request, over a socket, judged by the real
// lib/frontDoor middleware in `accept`.
// ─────────────────────────────────────────────────────────────────────────
describe('the contract with lib/frontDoor (accept mode, a real express origin)', () => {
  let server;
  let base;
  let SETTINGS = {};
  let followed = 0;          // requests for the redirect's TARGET: the handler must never make one
  const settingsDb = {
    query: jest.fn(async (sql, params) => {
      if (/FROM app_settings WHERE `key` IN/.test(sql)) {
        return [params[0].filter((k) => SETTINGS[k] !== undefined).map((k) => ({ key: k, value: SETTINGS[k] }))];
      }
      throw new Error('unexpected statement: ' + sql);
    }),
  };
  const savedEnv = {};

  /** fetchImpl: node's real fetch, with the fixture origin swapped for the local server. */
  function toOrigin(mutate) {
    const f = async (url, init) => {
      expect(url.startsWith(ORIGIN + '/')).toBe(true);
      const sendInit = { ...init, headers: new Headers(init.headers), signal: AbortSignal.timeout(5000) };
      if (mutate) mutate(sendInit.headers);
      f.calls.push({ url, init });
      return fetch(base + url.slice(ORIGIN.length), sendInit);
    };
    f.calls = [];
    return f;
  }

  beforeAll(async () => {
    for (const k of ['FRONT_DOOR_MODE', 'FRONT_DOOR_SECRET']) { savedEnv[k] = process.env[k]; delete process.env[k]; }
    firmConfig._test({ db: settingsDb, resetCache: true });
    SETTINGS = { app_url: 'https://app.4lsg.com', front_door_mode: 'accept', front_door_secret: SECRET };
    await firmConfig.prime();
    seedPublicHosts([{ id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0 }]);
    frontDoor._test({ reset: true });

    const app = express();
    app.set('trust proxy', 1);
    app.use(frontDoor.middleware());
    // the target is this server: a handler that follows the redirect lands here, not on a real site
    app.all('/redirect', (req, res) => res.redirect(302, `${base}/redirect-target`));
    app.all('/redirect-target', (req, res) => { followed += 1; res.status(200).type('text/plain').send('the redirect was followed'); });
    app.all('/boom', (req, res) => res.status(500).type('text/plain').send('origin exploded'));
    app.all('*', (req, res) => {
      const parts = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => res.json({
        mode: frontDoor.modeOf(req),
        fromDoor: frontDoor.isFromFrontDoor(req),
        host: frontDoor.hostOf(req),
        ip: frontDoor.clientIpOf(req),
        rawHost: req.headers.host,
        method: req.method,
        url: req.originalUrl,
        secretStillThere: frontDoor.HEADER in req.headers,
        cookie: req.headers.cookie || null,
        body: Buffer.concat(parts).toString('utf8'),
      }));
    });
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
    firmConfig._test({ db: null, resetCache: true });
    resetPublicHosts();
    for (const k of Object.keys(savedEnv)) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  });

  test('the Worker\'s request is from the front door: the visitor\'s host and the visitor\'s address', async () => {
    const res = await worker.handle(visitor('https://4LSG.com/some/page?x=1', { headers: { cookie: 'sid=abc' } }), ENV, toOrigin());
    expect(res.status).toBe(200);
    const seen = await res.json();
    expect(seen).toMatchObject({
      mode: 'accept', fromDoor: true, host: '4lsg.com', ip: VISITOR_IP,
      method: 'GET', url: '/some/page?x=1', secretStillThere: false, cookie: 'sid=abc',
    });
    expect(frontDoor.kindOfHost(seen.host)).toBe('public');
    expect(seen.rawHost).toMatch(/^127\.0\.0\.1:\d+$/);      // the origin's own Host, not the visitor's
  });

  test('the same request without the secret is none of those', async () => {
    const strip = toOrigin((h) => h.delete(frontDoor.HEADER));
    const res = await worker.handle(visitor('https://4lsg.com/some/page?x=1'), ENV, strip);
    const seen = await res.json();
    expect(strip.calls[0].init.headers.get(frontDoor.HEADER)).toBe(SECRET);   // the Worker did send it; the test took it out
    expect(seen.fromDoor).toBe(false);
    expect(seen.host).not.toBe('4lsg.com');
    expect(seen.host).toBe('127.0.0.1');
    expect(seen.ip).not.toBe(VISITOR_IP);
  });

  test('with a wrong secret, the same', async () => {
    const res = await worker.handle(visitor('https://4lsg.com/'), { ...ENV, FRONT_DOOR_SECRET: 'test-front-door-secret-AAAB' }, toOrigin());
    const seen = await res.json();
    expect(seen).toMatchObject({ fromDoor: false, host: '127.0.0.1' });
    expect(seen.ip).not.toBe(VISITOR_IP);
  });

  test('a visitor who forges all four headers gains nothing', async () => {
    const res = await worker.handle(visitor('https://4lsg.com/', {
      headers: { 'x-yc-front-door': 'forged', 'x-original-host': 'app.4lsg.com', 'x-yc-client-ip': '198.51.100.1', 'x-forwarded-host': 'app.4lsg.com' },
    }), ENV, toOrigin());
    expect(await res.json()).toMatchObject({ fromDoor: true, host: '4lsg.com', ip: VISITOR_IP });
  });

  test('the address is read from the Worker\'s own header: an origin that is handed another cf-connecting-ip still sees the visitor', async () => {
    // what a Cloudflare-zone origin receives in cf-connecting-ip on a Worker subrequest
    const rewritten = toOrigin((h) => h.set('cf-connecting-ip', '2a06:98c0:3600::103'));
    const seen = await (await worker.handle(visitor('https://4lsg.com/'), ENV, rewritten)).json();
    expect(seen).toMatchObject({ fromDoor: true, ip: VISITOR_IP });
    const gone = toOrigin((h) => h.delete('cf-connecting-ip'));
    expect(await (await worker.handle(visitor('https://4lsg.com/'), ENV, gone)).json()).toMatchObject({ fromDoor: true, ip: VISITOR_IP });
  });

  // NODE's fetch, not the Workers runtime's (unverified): the handler hands
  // fetch the path as written, and fetch parses it before anything is sent.
  test.each([
    ['/a%2Fb/c?x=%2F', '/a%2Fb/c?x=%2F'],          // an encoded slash stays encoded
    ['//double//slash', '//double//slash'],
    ['/p?', '/p?'],
    ['/a/../b?x=1', '/b?x=1'],                     // dot segments are resolved
    ['/%2e%2e/x', '/x'],                           // …encoded ones too
    ['/a b', '/a%20b'],                            // a space is encoded
    ['/a\\b', '/a/b'],                             // a backslash becomes a slash
  ])('node\'s fetch: the visitor\'s %j reaches the origin as %j', async (rest, arrives) => {
    const req = { url: `https://4lsg.com${rest}`, method: 'GET', headers: new Headers({ 'cf-connecting-ip': VISITOR_IP }), body: null };
    const f = toOrigin();
    const seen = await (await worker.handle(req, ENV, f)).json();
    expect(f.calls[0].url).toBe(ORIGIN + rest);    // what the handler asked for: as written
    expect(seen.url).toBe(arrives);                // what node sent
    expect(seen).toMatchObject({ fromDoor: true, host: '4lsg.com' });
  });

  test('a real fetch accepts the init as it is: cache no-store and redirect manual included', async () => {
    const f = toOrigin();
    const res = await worker.handle(visitor('https://4lsg.com/scripts.js'), ENV, f);
    expect(res.status).toBe(200);
    expect(f.calls[0].init).toMatchObject({ cache: 'no-store', redirect: 'manual', method: 'GET' });
  });

  test('a streamed POST arrives whole, over a real fetch', async () => {
    const big = 'x'.repeat(70000);
    const parts = ['head|', big, '|tail'];
    let i = 0;
    const source = new ReadableStream({
      pull(c) { if (i < parts.length) c.enqueue(new TextEncoder().encode(parts[i++])); else c.close(); },
    }, { highWaterMark: 0 });
    const req = visitor('https://4lsg.com/upload', { method: 'POST', body: source, duplex: 'half', headers: { 'content-type': 'application/octet-stream' } });
    const res = await worker.handle(req, ENV, toOrigin());
    const seen = await res.json();
    expect(seen).toMatchObject({ fromDoor: true, method: 'POST', url: '/upload', host: '4lsg.com', ip: VISITOR_IP });
    expect(seen.body).toBe(`head|${big}|tail`);
  });

  test('the origin\'s 302 reaches the visitor unfollowed', async () => {
    const res = await worker.handle(visitor('https://4lsg.com/redirect'), ENV, toOrigin());   // a host the origin knows: accept refuses an unknown one (421)
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${base}/redirect-target`);
    expect(followed).toBe(0);
  });

  test('the origin\'s 500 reaches the visitor as it is', async () => {
    const res = await worker.handle(visitor('https://4lsg.com/boom'), ENV, toOrigin());
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('origin exploded');
  });

  test('an origin that is not there: 502', async () => {
    const dead = async () => fetch('http://127.0.0.1:1/', { signal: AbortSignal.timeout(5000) });
    const res = await worker.handle(visitor('https://4lsg.com/'), ENV, dead);
    expect(res.status).toBe(502);
    expect(await everythingIn(res)).not.toMatch(/127\.0\.0\.1|ECONNREFUSED|fetch failed/);
  });
});

describe('the files around the handler', () => {
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(__dirname, '..', 'cloudflare', 'front-door');
  const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');

  test('wrangler.toml: the entry exists; no account, route, var or workers.dev address', () => {
    const toml = read('wrangler.toml');
    const live = toml.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
    const keys = live.map((l) => l.split('=')[0].trim()).sort();
    expect(keys).toEqual(['compatibility_date', 'main', 'name', 'preview_urls', 'workers_dev']);
    expect(live).toContain('name = "yc-front-door"');
    expect(live).toContain('workers_dev = false');
    expect(live).toContain('preview_urls = false');
    const main = /^main = "([^"]+)"$/m.exec(toml)[1];
    expect(fs.existsSync(path.join(dir, main))).toBe(true);
    const date = /^compatibility_date = "(\d{4}-\d{2}-\d{2})"$/m.exec(toml)[1];
    expect(new Date(date).getTime()).toBeLessThan(Date.now());
    // the `cache` fetch option exists from 2024-11-11 (cache_option_enabled); before it the runtime throws
    expect(date >= '2024-11-11').toBe(true);
  });

  test('the four files under cloudflare/front-door/ hold no run.app host, no 32-hex id and no number of ten digits or more', () => {
    for (const f of ['wrangler.toml', 'README.md', 'src/handler.js', 'src/index.mjs']) {
      const text = read(f);
      expect(text).not.toMatch(/[a-z0-9-]+\.run\.app/i);
      expect(text).not.toMatch(/\b[0-9a-f]{32}\b/);         // a Cloudflare account / zone id
      expect(text).not.toMatch(/\b\d{10,}\b/);              // a GCP project number
    }
  });

  test('the entry imports the handler and passes request and env on', () => {
    const entry = read('src/index.mjs');
    expect(entry).toMatch(/import handler from '\.\/handler\.js';/);
    expect(entry).toMatch(/export default \{\s*fetch\(request, env\) \{\s*return handler\.handle\(request, env\);/);
  });

  test('the Docker image leaves the directory out', () => {
    const ignore = fs.readFileSync(path.join(__dirname, '..', '.dockerignore'), 'utf8').split('\n').map((l) => l.trim());
    expect(ignore).toContain('cloudflare');
  });
});
