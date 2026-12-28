/**
 * lib/guardedFetch.js — the REAL transport (node:http with a lookup of its own).
 *
 * WHICH SUITE PROVES WHAT
 *   - This file: what a deployed process does. guardedFetch runs here on
 *     realTransport, against http servers this file starts, with an injected
 *     lookup (names are answered from a table, no resolver is asked) and an
 *     injected judge. It proves that the address judged is the address
 *     connected, that a refused address gets no connection at all, that every
 *     redirect hop is judged, that a literal address is judged, and the fetch
 *     behaviours the callers rely on (abort, timeout, body, headers, decoding).
 *   - tests/guardedFetch.engines.test.js: that each caller sends through
 *     guardedFetch, on jest's stand-in transport (global.fetch stubbed). It
 *     cannot show anything about a real connection.
 *
 * THE JUDGE HERE lets exactly one address through that production refuses:
 * 127.0.0.1, where the "public" servers listen. Everything else is
 * lib/ssrfGuard's own ranges. The "internal" server listens on ::1, which
 * stays refused, so "no connection was made" is a claim about a server that
 * was there to be reached. Where a machine has no IPv6 loopback it listens on
 * 127.0.0.2 instead (loopback on Linux, and refused just the same); if neither
 * can be bound the file fails in beforeAll, loudly. One block runs the
 * unmodified judge.
 *
 * No request leaves this machine.
 */
'use strict';

const http = require('http');
const zlib = require('zlib');
const gf = require('../lib/guardedFetch');
const { isBlockedIp } = require('../lib/ssrfGuard');

const { guardedFetch, REFUSED_CODE, REFUSED_MESSAGE } = gf;

function server(host) {
  const s = { seen: [], connections: 0, handler: null };
  s.http = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rec = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      s.seen.push(rec);
      if (s.handler) return s.handler(req, res, rec);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ at: s.name, method: rec.method, url: rec.url, body: rec.body }));
    });
  });
  s.http.on('connection', (sock) => { s.connections++; s.sockets.add(sock); sock.on('close', () => s.sockets.delete(sock)); });
  s.sockets = new Set();
  s.listen = () => new Promise((resolve, reject) => {
    s.http.once('error', reject);
    s.http.listen(0, host, () => { s.port = s.http.address().port; resolve(); });
  });
  s.close = () => new Promise((resolve) => { for (const k of s.sockets) k.destroy(); s.http.close(() => resolve()); });
  return s;
}

const pub = Object.assign(server('127.0.0.1'), { name: 'public' });
const pub2 = Object.assign(server('127.0.0.1'), { name: 'public2' });
const inner = Object.assign(server('::1'), { name: 'internal' });
// Where the internal server is: its answer for a lookup, and how a URL writes it.
const INNER = { answer: { address: '::1', family: 6 }, literal: '[::1]' };
async function listenInner() {
  try {
    await inner.listen();
  } catch (err) {
    if (err.code !== 'EADDRNOTAVAIL' && err.code !== 'EAFNOSUPPORT') throw err;
    const v4 = Object.assign(server('127.0.0.2'), { name: 'internal' });
    await v4.listen();
    Object.assign(inner, v4);
    Object.assign(INNER, { answer: { address: '127.0.0.2', family: 4 }, literal: '127.0.0.2' });
  }
}

// name → answers. A function is called with the count of lookups of that name so far.
let table;
let lookups;
const lookup = async (hostname) => {
  lookups.push(hostname);
  const row = table[hostname];
  if (!row) { const e = new Error(`getaddrinfo ENOTFOUND ${hostname}`); e.code = 'ENOTFOUND'; throw e; }
  const n = lookups.filter((h) => h === hostname).length;
  return typeof row === 'function' ? row(n) : row;
};
const V4 = (address) => ({ address, family: 4 });
const V6 = (address) => ({ address, family: 6 });

const suiteJudge = (address, family) => address !== '127.0.0.1' && isBlockedIp(address, family);

const refusedLike = async (p) => {
  const err = await p.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(Error);
  expect([err.code, err.message]).toEqual([REFUSED_CODE, REFUSED_MESSAGE]);
};

beforeAll(async () => {
  await pub.listen(); await pub2.listen(); await listenInner();
  gf._setTransportForTests(gf.realTransport);
});
afterAll(async () => {
  gf._resetForTests();
  await pub.close(); await pub2.close(); await inner.close();
});
beforeEach(() => {
  for (const s of [pub, pub2, inner]) { s.seen.length = 0; s.connections = 0; s.handler = null; }
  lookups = [];
  table = {
    'public.example': [V4('127.0.0.1')],
    'other.example': [V4('127.0.0.1')],
    'inner.example': [INNER.answer],
  };
  gf._setLookupForTests(lookup);
  gf._setScreenForTests(suiteJudge);
  gf._setTimeoutsForTests();
});

const P = (path = '/') => `http://public.example:${pub.port}${path}`;
const P2 = (path = '/') => `http://other.example:${pub2.port}${path}`;
const I = (path = '/') => `http://inner.example:${inner.port}${path}`;

describe('the address judged is the address connected', () => {
  test('a name is resolved once, by the injected lookup, and the request arrives with the name as Host', async () => {
    const r = await guardedFetch(P('/a?b=1'));
    expect(r).toBeInstanceOf(Response);
    expect([r.status, r.ok, r.url, r.redirected]).toEqual([200, true, P('/a?b=1'), false]);
    expect(await r.json()).toEqual({ at: 'public', method: 'GET', url: '/a?b=1', body: '' });
    expect(lookups).toEqual(['public.example']);
    expect(pub.seen[0].headers.host).toBe(`public.example:${pub.port}`);
    expect(pub.connections).toBe(1);
  });

  test('a name whose answer changes after the first lookup: the first answer is the one connected', async () => {
    table['public.example'] = (n) => (n === 1 ? [V4('127.0.0.1')] : [INNER.answer]);
    const r = await guardedFetch(P('/once'));
    expect(r.status).toBe(200);
    expect(lookups).toEqual(['public.example']);
    expect([pub.connections, inner.connections]).toEqual([1, 0]);
  });

  test('a name that answers a refused address: refused, and no connection is made', async () => {
    await refusedLike(guardedFetch(I('/x')));
    expect(lookups).toEqual(['inner.example']);
    expect([pub.connections, inner.connections]).toEqual([0, 0]);
  });

  test('one refused answer among several refuses the name', async () => {
    table['mixed.example'] = [V4('127.0.0.1'), INNER.answer];
    await refusedLike(guardedFetch(`http://mixed.example:${pub.port}/x`));
    table['mixed.example'] = [INNER.answer, V4('127.0.0.1')];
    await refusedLike(guardedFetch(`http://mixed.example:${pub.port}/x`));
    expect([pub.connections, inner.connections]).toEqual([0, 0]);
  });

  test.each([
    ['10.0.0.5', 4], ['172.16.3.3', 4], ['192.168.1.1', 4], ['169.254.169.254', 4], ['100.64.0.1', 4], ['0.0.0.0', 4],
    ['fd00::1', 6], ['fe80::1', 6], ['::ffff:10.0.0.5', 6], ['::ffff:a9fe:a9fe', 6], ['64:ff9b::a9fe:a9fe', 6], ['2002:a9fe:a9fe::1', 6],
  ])('a name that answers %s: refused', async (address, family) => {
    table['inner.example'] = [{ address, family }];
    await refusedLike(guardedFetch(I('/x')));
    expect([pub.connections, inner.connections]).toEqual([0, 0]);
  });

  test('the server sees the real judge once the suite judge is taken away: 127.0.0.1 by name is refused', async () => {
    gf._setScreenForTests(null);
    await refusedLike(guardedFetch(P('/x')));
    expect(pub.connections).toBe(0);
  });
});

describe('https', () => {
  // No certificate here: a plain socket server reads the client's first TLS
  // record and hangs up. That is enough to show where an https request
  // connects and which name it asks for; the handshake itself is node's.
  const net = require('net');
  let tcp, hellos;
  beforeAll((done) => {
    hellos = [];
    tcp = net.createServer((sock) => {
      sock.once('data', (d) => { hellos.push(d); sock.destroy(); });
      sock.on('error', () => {});
    });
    tcp.listen(0, '127.0.0.1', done);
  });
  afterAll((done) => { tcp.close(done); });
  beforeEach(() => { hellos.length = 0; });

  test('an https request connects to the judged address and names the host in its handshake', async () => {
    const err = await guardedFetch(`https://public.example:${tcp.address().port}/x`, { signal: AbortSignal.timeout(3000) }).then(() => null, (e) => e);
    expect(err && err.message).toBe('fetch failed');
    expect(err.code).toBeUndefined();
    expect(lookups).toEqual(['public.example']);
    expect(hellos).toHaveLength(1);
    expect(hellos[0][0]).toBe(0x16);
    expect(hellos[0].includes(Buffer.from('public.example'))).toBe(true);
  });

  test('the handshake offers http/1.1 by name (ALPN), as fetch does', async () => {
    await guardedFetch(`https://public.example:${tcp.address().port}/x`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
    expect(hellos).toHaveLength(1);
    // The ALPN entry is the protocol name behind its one-byte length.
    expect(hellos[0].includes(Buffer.concat([Buffer.from([8]), Buffer.from('http/1.1')]))).toBe(true);
    // And nothing else: the whole ALPN extension (type 0x0010, 11 bytes, a 9-byte list) is that one entry.
    // Not "the bytes 'h2' occur nowhere": a hello carries random bytes, and two of them spell it about once
    // in two hundred runs (a land NO-GO on an unrelated commit, 2026-12-28).
    expect(hellos[0].includes(Buffer.concat([Buffer.from([0x00, 0x10, 0x00, 0x0b, 0x00, 0x09, 0x08]), Buffer.from('http/1.1')]))).toBe(true);
  });

  test('a handshake that never completes ends at the connect limit', async () => {
    const held = [];
    const stall = net.createServer((sock) => { held.push(sock); sock.on('error', () => {}); });
    await new Promise((res) => stall.listen(0, '127.0.0.1', res));
    gf._setTimeoutsForTests({ connectMs: 150 });
    const started = Date.now();
    const err = await guardedFetch(`https://public.example:${stall.address().port}/x`).then(() => null, (e) => e);
    for (const k of held) k.destroy();
    await new Promise((res) => stall.close(res));
    expect([err && err.message, err && err.cause.message, err && err.cause.code]).toEqual(['fetch failed', 'connect timeout', 'ETIMEDOUT']);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test('an https request to a name that answers a refused address, or to a refused literal, opens nothing', async () => {
    table['inner.example'] = [V4('10.0.0.8')];
    await refusedLike(guardedFetch(`https://inner.example:${tcp.address().port}/x`));
    await refusedLike(guardedFetch(`https://[::1]:${tcp.address().port}/x`));
    gf._setScreenForTests(null);
    await refusedLike(guardedFetch(`https://127.0.0.1:${tcp.address().port}/x`));
    expect(hellos).toEqual([]);
  });
});

describe('a host that is already an address is judged as it stands', () => {
  test('the internal server by literal: refused, no connection', async () => {
    await refusedLike(guardedFetch(`http://${INNER.literal}:${inner.port}/x`));
    expect(lookups).toEqual([]);
    expect(inner.connections).toBe(0);
  });

  test('an allowed literal connects without a lookup', async () => {
    const r = await guardedFetch(`http://127.0.0.1:${pub.port}/lit`);
    expect(r.status).toBe(200);
    expect(lookups).toEqual([]);
  });

  // The unmodified judge: every spelling of the loopback address, and the
  // other refused ranges written as literals.
  test.each([
    '127.0.0.1', '127.1', '2130706433', '0x7f000001', '017700000001', '0x7f.0.0.1', '127.0.0.1.',
    '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[0:0:0:0:0:ffff:7f00:1]', '[::127.0.0.1]',
    '[64:ff9b::7f00:1]', '[2002:7f00:1::1]',
  ])('with the real judge, http://%s is refused and nothing connects', async (host) => {
    gf._setScreenForTests(null);
    await refusedLike(guardedFetch(`http://${host}:${pub.port}/x`));
    await refusedLike(guardedFetch(`http://${host}:${inner.port}/x`));
    expect([pub.connections, inner.connections, lookups]).toEqual([0, 0, []]);
  });

  test.each([
    'http://10.1.2.3/', 'http://192.168.0.10:8080/', 'http://172.20.0.1/', 'http://169.254.169.254/latest', 'http://100.100.100.200/',
    'http://0.0.0.0/', 'http://[fd12::1]/', 'http://[fe80::1]/', 'https://10.1.2.3/', 'http://[::ffff:10.1.2.3]/',
  ])('with the real judge, %s is refused before any socket', async (url) => {
    gf._setScreenForTests(null);
    await refusedLike(guardedFetch(url, { signal: AbortSignal.timeout(2000) }));
  });
});

describe('redirects: every hop goes through the same judge', () => {
  test('public → public is followed, to another origin too', async () => {
    pub.handler = (req, res) => { res.writeHead(302, { location: P2('/landed') }); res.end(); };
    const r = await guardedFetch(P('/start'));
    expect([r.status, r.url, r.redirected]).toEqual([200, P2('/landed'), true]);
    expect((await r.json()).at).toBe('public2');
    expect(lookups).toEqual(['public.example', 'other.example']);
  });

  test('public → a name that answers a refused address: refused at the second hop, never connected', async () => {
    pub.handler = (req, res) => { res.writeHead(302, { location: I('/secret') }); res.end(); };
    await refusedLike(guardedFetch(P('/start')));
    expect(pub.seen.map((s) => s.url)).toEqual(['/start']);
    expect(inner.connections).toBe(0);
  });

  test.each([301, 302, 303, 307, 308])('public → a refused literal, by %i: refused', async (status) => {
    pub.handler = (req, res) => { res.writeHead(status, { location: `http://${INNER.literal}:${inner.port}/secret` }); res.end(); };
    await refusedLike(guardedFetch(P('/start'), { method: 'POST', body: 'x' }));
    expect(inner.connections).toBe(0);
  });

  test('a relative Location stays on the host', async () => {
    pub.handler = (req, res, rec) => {
      if (rec.url === '/a/b') { res.writeHead(302, { location: '../c?d=1' }); return res.end(); }
      res.writeHead(200); res.end('here');
    };
    const r = await guardedFetch(P('/a/b'));
    expect([await r.text(), r.url]).toEqual(['here', P('/c?d=1')]);
  });

  test('a 3xx with no Location is the answer', async () => {
    pub.handler = (req, res) => { res.writeHead(302); res.end('no location'); };
    const r = await guardedFetch(P('/x'));
    expect([r.status, r.ok, await r.text()]).toEqual([302, false, 'no location']);
    expect(pub.seen).toHaveLength(1);
  });

  test('a redirect loop ends: 1 request and MAX_REDIRECTS more, then a failure that is not a refusal', async () => {
    expect(gf.MAX_REDIRECTS).toBe(5);
    pub.handler = (req, res) => { res.writeHead(302, { location: P('/again') }); res.end(); };
    const err = await guardedFetch(P('/again')).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect([err.message, err.cause.message, err.code]).toEqual(['fetch failed', 'redirect count exceeded', undefined]);
    expect(pub.seen).toHaveLength(6);
  });

  test('redirect: manual returns the 3xx; redirect: error fails', async () => {
    pub.handler = (req, res) => { res.writeHead(302, { location: P2('/landed') }); res.end(); };
    const r = await guardedFetch(P('/x'), { redirect: 'manual' });
    expect([r.status, r.headers.get('location')]).toEqual([302, P2('/landed')]);
    await expect(guardedFetch(P('/x'), { redirect: 'error' })).rejects.toThrow('fetch failed');
    expect(pub2.seen).toEqual([]);
  });

  test('a redirect to another scheme, or to an address with a login in it, fails without a request', async () => {
    for (const location of ['file:///etc/hosts', 'ftp://other.example/x', `http://u:p@other.example:${pub2.port}/x`]) {
      pub.handler = (req, res) => { res.writeHead(302, { location }); res.end(); };
      const err = await guardedFetch(P('/x')).then(() => null, (e) => e);
      expect([location, err && err.message]).toEqual([location, 'fetch failed']);
    }
    expect(pub2.seen).toEqual([]);
  });

  test.each([
    [301, 'POST', 'GET', ''], [302, 'POST', 'GET', ''], [303, 'POST', 'GET', ''], [303, 'PUT', 'GET', ''],
    [307, 'POST', 'POST', '{"a":1}'], [308, 'POST', 'POST', '{"a":1}'], [301, 'PUT', 'PUT', '{"a":1}'], [302, 'DELETE', 'DELETE', ''],
  ])('%i after %s: the next request is %s', async (status, method, nextMethod, nextBody) => {
    pub.handler = (req, res) => { res.writeHead(status, { location: P2('/next') }); res.end(); };
    const init = { method, headers: { 'Content-Type': 'application/json', 'X-Keep': 'yes' } };
    if (method !== 'DELETE') init.body = '{"a":1}';
    const r = await guardedFetch(P('/x'), init);
    expect(r.status).toBe(200);
    const got = pub2.seen[0];
    expect([got.method, got.body]).toEqual([nextMethod, nextBody]);
    expect(got.headers['x-keep']).toBe('yes');
    expect(got.headers['content-type']).toBe(nextBody ? 'application/json' : (method === 'DELETE' ? 'application/json' : undefined));
  });

  test('authorization and cookie do not cross to another origin, and stay on the same one', async () => {
    const headers = { Authorization: 'Bearer placeholder', Cookie: 'a=b', 'X-Other': '1' };
    pub.handler = (req, res, rec) => {
      if (rec.url === '/same') { res.writeHead(302, { location: '/same2' }); return res.end(); }
      if (rec.url === '/cross') { res.writeHead(302, { location: P2('/landed') }); return res.end(); }
      res.writeHead(200); res.end('ok');
    };
    await guardedFetch(P('/same'), { headers });
    expect(pub.seen[1].headers).toEqual(expect.objectContaining({ authorization: 'Bearer placeholder', cookie: 'a=b', 'x-other': '1' }));
    await guardedFetch(P('/cross'), { headers });
    const got = pub2.seen[0].headers;
    expect([got.authorization, got.cookie, got['x-other']]).toEqual([undefined, undefined, '1']);
  });
});

describe('what the callers rely on', () => {
  test('a POST body and its headers arrive intact, with a length', async () => {
    const body = JSON.stringify({ name: 'Zoë', n: [1, 2, 3], long: 'x'.repeat(70000) });
    const r = await guardedFetch(P('/in'), { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Custom-Header': 'value one' }, body });
    expect(r.status).toBe(200);
    const got = pub.seen[0];
    expect([got.method, got.body]).toEqual(['POST', body]);
    expect(got.headers).toEqual(expect.objectContaining({
      'content-type': 'application/json', 'x-custom-header': 'value one',
      'content-length': String(Buffer.byteLength(body)),
    }));
  });

  test('with nothing set by the caller, the request carries fetch\'s defaults and offers no compression', async () => {
    await guardedFetch(P('/d'));
    expect(pub.seen[0].headers).toEqual({
      host: `public.example:${pub.port}`, connection: 'close',
      accept: '*/*', 'accept-language': '*', 'sec-fetch-mode': 'cors', 'user-agent': 'node',
    });
    await guardedFetch(P('/d'), { headers: { Accept: 'application/json', 'User-Agent': 'mine', 'Accept-Language': 'en', 'Sec-Fetch-Mode': 'no-cors' } });
    expect(pub.seen[1].headers).toEqual(expect.objectContaining({ accept: 'application/json', 'user-agent': 'mine', 'accept-language': 'en', 'sec-fetch-mode': 'no-cors' }));
  });

  test('a caller\'s Content-Length on a request with no body is not sent, and the answer comes at once', async () => {
    const started = Date.now();
    const r = await guardedFetch(P('/g'), { method: 'GET', headers: { 'Content-Length': '50' }, signal: AbortSignal.timeout(3000) });
    expect(r.status).toBe(200);
    expect(pub.seen[0].headers['content-length']).toBeUndefined();
    await guardedFetch(P('/g'), { method: 'DELETE', headers: { 'content-length': '50' }, signal: AbortSignal.timeout(3000) });
    expect(pub.seen[1].headers['content-length']).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('a caller\'s Transfer-Encoding, Content-Length, Host and connection headers give way to the transport\'s own', async () => {
    const body = '{"a":"b"}';
    const r = await guardedFetch(P('/t'), {
      method: 'POST', body, signal: AbortSignal.timeout(3000),
      headers: {
        'Transfer-Encoding': 'chunked', 'Content-Length': '3', Host: 'other.example', Connection: 'keep-alive, upgrade',
        'Keep-Alive': 'timeout=5', Upgrade: 'websocket', Expect: '100-continue', TE: 'trailers', Trailer: 'X-T', 'X-Mine': 'kept',
      },
    });
    expect(r.status).toBe(200);
    const got = pub.seen[0];
    expect(got.body).toBe(body);
    expect(got.headers).toEqual(expect.objectContaining({ host: `public.example:${pub.port}`, 'content-length': String(body.length), connection: 'close', 'x-mine': 'kept' }));
    for (const h of ['transfer-encoding', 'keep-alive', 'upgrade', 'expect', 'te', 'trailer']) expect([h, got.headers[h]]).toEqual([h, undefined]);
  });

  test('an answer that switches protocols is a failure, at once', async () => {
    const net = require('net');
    const raw = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.once('data', () => sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: other\r\nConnection: Upgrade\r\n\r\n'));
    });
    await new Promise((res) => raw.listen(0, '127.0.0.1', res));
    const started = Date.now();
    const err = await guardedFetch(`http://public.example:${raw.address().port}/x`, { signal: AbortSignal.timeout(3000) }).then(() => null, (e) => e);
    await new Promise((res) => raw.close(res));
    expect(err && err.message).toBe('fetch failed');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('a POST with no body says so; a GET carries none', async () => {
    await guardedFetch(P('/a'), { method: 'POST' });
    await guardedFetch(P('/b'));
    expect([pub.seen[0].headers['content-length'], pub.seen[1].headers['content-length'], pub.seen[1].method]).toEqual(['0', undefined, 'GET']);
  });

  test('what fetch refuses, this refuses: a body on GET, a login in the address, another scheme, a bad method', async () => {
    await expect(guardedFetch(P('/x'), { method: 'GET', body: 'x' })).rejects.toThrow(TypeError);
    await expect(guardedFetch(`http://u:p@public.example:${pub.port}/`)).rejects.toThrow(/includes credentials/);
    await expect(guardedFetch('file:///etc/hosts')).rejects.toThrow('fetch failed');
    await expect(guardedFetch('not a url')).rejects.toThrow(/Failed to parse URL/);
    await expect(guardedFetch(P('/x'), { method: 'TRACE' })).rejects.toThrow(/not a valid HTTP method/);
    expect(pub.seen).toEqual([]);
  });

  test('status, statusText and headers are the server\'s; a non-2xx is an answer, not a throw', async () => {
    pub.handler = (req, res) => { res.writeHead(404, 'Not Here', { 'content-type': 'text/plain', 'set-cookie': ['a=1', 'b=2'], 'x-one': 'two' }); res.end('nope'); };
    const r = await guardedFetch(P('/x'));
    expect([r.status, r.statusText, r.ok, r.headers.get('content-type'), r.headers.get('x-one')]).toEqual([404, 'Not Here', false, 'text/plain', 'two']);
    expect(Object.fromEntries(r.headers.entries())['x-one']).toBe('two');
    expect(r.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(await r.text()).toBe('nope');
  });

  test('204 and HEAD have no body', async () => {
    pub.handler = (req, res) => { res.writeHead(204); res.end(); };
    const a = await guardedFetch(P('/x'), { method: 'DELETE' });
    expect([a.status, a.body, await a.text()]).toEqual([204, null, '']);
    pub.handler = (req, res) => { res.writeHead(200, { 'content-length': '5' }); res.end(); };
    const b = await guardedFetch(P('/x'), { method: 'HEAD' });
    expect([b.status, b.body]).toEqual([200, null]);
  });

  // A server may compress unasked. Each case is answered twice by the same
  // server — to guardedFetch and to node's own fetch — and the two must agree:
  // the same text, or both a failure. (node's fetch reaches the server at
  // 127.0.0.1 directly; nothing leaves the machine.)
  const TEXT = JSON.stringify({ hello: 'wörld', pad: 'y'.repeat(5000) });
  const gz = zlib.gzipSync(Buffer.from(TEXT));
  const CODED = [
    ['gzip', 'gzip', gz, TEXT],
    ['x-gzip', 'x-gzip', gz, TEXT],
    ['GZIP in capitals', 'GZIP', gz, TEXT],
    ['deflate with the zlib wrapper', 'deflate', zlib.deflateSync(Buffer.from(TEXT)), TEXT],
    ['deflate without it', 'deflate', zlib.deflateRawSync(Buffer.from(TEXT)), TEXT],
    ['br', 'br', zlib.brotliCompressSync(Buffer.from(TEXT)), TEXT],
    ['two codings in a row', 'gzip, br', zlib.brotliCompressSync(gz), TEXT],
    ['five codings, the most fetch decodes', 'gzip, gzip, gzip, gzip, gzip', [1, 2, 3, 4].reduce((b) => zlib.gzipSync(b), gz), TEXT],
    ['six codings', 'gzip, gzip, gzip, gzip, gzip, gzip', [1, 2, 3, 4, 5].reduce((b) => zlib.gzipSync(b), gz), undefined],
    ['six codings, none of them real', 'identity, identity, identity, identity, identity, identity', Buffer.from(TEXT), undefined],
    ['identity', 'identity', Buffer.from(TEXT), undefined],
    ['a coding nobody knows', 'made-up', Buffer.from(TEXT), undefined],
    ['a known coding after an unknown one', 'made-up, gzip', gz, undefined],
    ['an empty body marked gzip', 'gzip', Buffer.alloc(0), undefined],
    ['an empty body marked deflate', 'deflate', Buffer.alloc(0), undefined],
    ['an empty body marked br', 'br', Buffer.alloc(0), undefined],
    ['gzip cut before its trailer', 'gzip', gz.subarray(0, gz.length - 8), undefined],
    ['gzip cut in the middle', 'gzip', gz.subarray(0, Math.floor(gz.length / 2)), undefined],
    ['bytes that are not gzip at all', 'gzip', Buffer.from('plain text, not compressed'), undefined],
  ];
  const outcome = async (p) => {
    try {
      const r = await p;
      const buf = Buffer.from(await r.arrayBuffer());
      return { status: r.status, bytes: buf.length, sha: require('crypto').createHash('sha256').update(buf).digest('hex') };
    } catch (e) {
      return { failed: true };
    }
  };
  test.each(CODED)('an answer in %s: what fetch gives, this gives', async (_name, encoding, payload, text) => {
    pub.handler = (req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': encoding }); res.end(payload); };
    const ours = await outcome(guardedFetch(P('/z'), { signal: AbortSignal.timeout(3000) }));
    const theirs = await outcome(fetch(`http://127.0.0.1:${pub.port}/z`, { signal: AbortSignal.timeout(3000) }));
    expect(ours).toEqual(theirs);
    if (text !== undefined) {
      expect(ours).toEqual({ status: 200, bytes: Buffer.byteLength(text), sha: require('crypto').createHash('sha256').update(text).digest('hex') });
    }
    expect(pub.seen).toHaveLength(2);
  });

  test('arrayBuffer gives the bytes as sent', async () => {
    const bytes = Buffer.from([0, 255, 1, 254, 128, 10, 13, 0]);
    pub.handler = (req, res) => { res.writeHead(200, { 'content-type': 'image/png; charset=binary' }); res.end(bytes); };
    const r = await guardedFetch(P('/img'));
    expect(Buffer.from(await r.arrayBuffer()).equals(bytes)).toBe(true);
  });

  test('the body can be read in chunks and cancelled part-way, which closes the connection', async () => {
    let closed = false;
    pub.handler = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.on('close', () => { closed = true; clearInterval(t); });
      const t = setInterval(() => res.write(Buffer.alloc(4096, 7)), 5);
    };
    const r = await guardedFetch(P('/stream'));
    let total = 0;
    for await (const chunk of r.body) {
      total += chunk.length;
      if (total > 20000) break;   // leaving the loop cancels the stream
    }
    expect(total).toBeGreaterThan(20000);
    const until = Date.now() + 3000;
    while (!closed && Date.now() < until) await new Promise((res) => setTimeout(res, 10));
    expect(closed).toBe(true);
  });

  test('with no signal from the caller: silence before the answer ends at the idle limit', async () => {
    pub.handler = () => {};
    gf._setTimeoutsForTests({ idleMs: 150 });
    const started = Date.now();
    const err = await guardedFetch(P('/silent')).then(() => null, (e) => e);
    expect([err && err.message, err && err.cause.message, err && err.cause.code]).toEqual(['fetch failed', 'headers timeout', 'ETIMEDOUT']);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test('with no signal from the caller: a body that stops arriving ends at the idle limit', async () => {
    pub.handler = (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('part'); };
    gf._setTimeoutsForTests({ idleMs: 150 });
    const r = await guardedFetch(P('/stalls'));
    expect(r.status).toBe(200);
    let timer;
    const outcomeOf = await Promise.race([
      r.text().then(() => 'read', (e) => e.message),
      new Promise((res) => { timer = setTimeout(() => res('hung'), 3000); }),
    ]);
    clearTimeout(timer);
    expect(outcomeOf).toBe('body timeout');
  });

  test('with no signal from the caller: a name that is never answered ends at the connect limit', async () => {
    let release;
    table['slow.example'] = () => new Promise((res) => { release = () => res([V4('127.0.0.1')]); });
    gf._setTimeoutsForTests({ connectMs: 150 });
    const started = Date.now();
    const err = await guardedFetch(`http://slow.example:${pub.port}/x`).then(() => null, (e) => e);
    release();
    expect([err && err.message, err && err.cause.message]).toEqual(['fetch failed', 'connect timeout']);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(pub.seen).toEqual([]);
  });

  test('the connect limit ends at the connection: an answer that takes longer than it still arrives', async () => {
    pub.handler = (req, res) => { setTimeout(() => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('late but fine'); }, 600); };
    gf._setTimeoutsForTests({ connectMs: 150, idleMs: 2000 });
    const r = await guardedFetch(P('/late'));
    expect([r.status, await r.text()]).toEqual([200, 'late but fine']);
  });

  test('the limits in force are 10 s to connect and 300 s of silence, and an answer inside them is untouched', async () => {
    expect([gf.CONNECT_TIMEOUT_MS, gf.IDLE_TIMEOUT_MS]).toEqual([10000, 300000]);
    gf._setTimeoutsForTests({ connectMs: 2000, idleMs: 2000 });
    expect(await (await guardedFetch(P('/ok'))).json()).toEqual(expect.objectContaining({ at: 'public' }));
  });

  test('a signal that times out before the answer rejects with the signal\'s reason', async () => {
    pub.handler = () => {};
    const started = Date.now();
    const err = await guardedFetch(P('/slow'), { signal: AbortSignal.timeout(150) }).then(() => null, (e) => e);
    expect(err && err.name).toBe('TimeoutError');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test('a signal aborted before the call sends nothing; one aborted during the body stops the read', async () => {
    const before = new AbortController();
    before.abort();
    const e1 = await guardedFetch(P('/x'), { signal: before.signal }).then(() => null, (e) => e);
    expect(e1 && e1.name).toBe('AbortError');
    expect(pub.connections).toBe(0);

    pub.handler = (req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('part'); };
    const during = new AbortController();
    const r = await guardedFetch(P('/drip'), { signal: during.signal });
    expect(r.status).toBe(200);
    const reading = r.text().then(() => 'read', (e) => e.name);
    setTimeout(() => during.abort(), 50);
    let timer;
    const outcome = await Promise.race([reading, new Promise((res) => { timer = setTimeout(() => res('hung'), 3000); })]);
    clearTimeout(timer);
    expect(outcome).toBe('AbortError');
  });

  test('a name that does not resolve, and a port nobody listens on, are ordinary failures — not refusals', async () => {
    const e1 = await guardedFetch('http://nowhere.example/x').then(() => null, (e) => e);
    expect(e1).toBeInstanceOf(TypeError);
    expect([e1.message, e1.cause.code, e1.code]).toEqual(['fetch failed', 'ENOTFOUND', undefined]);

    const gone = server('127.0.0.1');
    await gone.listen();
    const port = gone.port;
    await gone.close();
    const e2 = await guardedFetch(`http://public.example:${port}/x`).then(() => null, (e) => e);
    expect([e2.message, e2.cause.code, e2.code]).toEqual(['fetch failed', 'ECONNREFUSED', undefined]);
  });
});

describe('the seams are for tests', () => {
  test('outside jest every setter throws', () => {
    const saved = process.env.JEST_WORKER_ID;
    delete process.env.JEST_WORKER_ID;
    try {
      for (const name of ['_setTransportForTests', '_setLookupForTests', '_setScreenForTests', '_setTimeoutsForTests', '_resetForTests']) {
        expect(() => gf[name](() => false)).toThrow(/for tests only/);
      }
    } finally {
      process.env.JEST_WORKER_ID = saved;
    }
    // Nothing was replaced: the suite judge is still in force.
    return refusedLike(guardedFetch(I('/x')));
  });
});
