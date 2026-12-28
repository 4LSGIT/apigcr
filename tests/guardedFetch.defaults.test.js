/**
 * lib/guardedFetch.js under jest with nothing replaced, and lib/ssrfGuard's
 * ranges.
 *
 * Every suite that stubs `fetch` and sends without a credential runs on these
 * defaults: the stand-in transport hands the request to global.fetch after the
 * host is judged, and the default lookup asks no resolver — `localhost`
 * answers loopback, any other name answers one fixed public address. So a
 * suite cannot reach a private address by forgetting to say so, and a suite
 * that names a public host needs no network. The real transport is
 * tests/guardedFetch.transport.test.js; the callers are
 * tests/guardedFetch.engines.test.js.
 */
'use strict';

const dns = require('dns');
const gf = require('../lib/guardedFetch');
const guard = require('../lib/ssrfGuard');

const { guardedFetch, REFUSED_CODE, REFUSED_MESSAGE } = gf;

let fetchSpy, lookupSpy;
beforeEach(() => {
  gf._resetForTests();
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => ({ ok: true, status: 200, text: async () => 'ok' }));
  lookupSpy = jest.spyOn(dns.promises, 'lookup').mockImplementation(async () => { throw new Error('a resolver was asked'); });
});
afterEach(() => { fetchSpy.mockRestore(); lookupSpy.mockRestore(); });

describe('the defaults under jest', () => {
  test('a named host is sent to the stub with the caller\'s own url and init, and no resolver is asked', async () => {
    const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' };
    const r = await guardedFetch('https://hooks.example.org/in', init);
    expect(r.status).toBe(200);
    expect(fetchSpy.mock.calls).toEqual([['https://hooks.example.org/in', { ...init, redirect: 'manual' }]]);
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  test.each([
    'http://localhost/x', 'http://localhost:8080/x', 'http://LOCALHOST./x', 'http://app.localhost/x',
    'http://127.0.0.1/x', 'http://10.0.0.1/x', 'http://[::1]/x', 'http://169.254.169.254/x', 'http://2130706433/x',
  ])('%s is refused, stub or no stub', async (url) => {
    const err = await guardedFetch(url).then(() => null, (e) => e);
    expect([err && err.code, err && err.message]).toEqual([REFUSED_CODE, REFUSED_MESSAGE]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('a stub that answers a redirect: the next hop is judged, and sent with what fetch would send', async () => {
    fetchSpy.mockImplementationOnce(async () => ({ status: 302, headers: { get: (h) => (h === 'location' ? 'http://localhost/inner' : null) } }));
    await expect(guardedFetch('https://hooks.example.org/in')).rejects.toThrow(REFUSED_MESSAGE);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    fetchSpy.mockClear();
    fetchSpy.mockImplementationOnce(async () => ({ status: 303, headers: { get: () => 'https://files.example.org/next' } }));
    await guardedFetch('https://hooks.example.org/in', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer placeholder', 'X-A': '1' }, body: '{}' });
    expect(fetchSpy.mock.calls[1][0]).toBe('https://files.example.org/next');
    expect(fetchSpy.mock.calls[1][1]).toEqual({ method: 'GET', redirect: 'manual', headers: { accept: '*/*', 'accept-language': '*', 'sec-fetch-mode': 'cors', 'user-agent': 'node', 'x-a': '1' } });
  });

  test('a stub with no headers, or a 3xx with no Location, is returned as it is', async () => {
    const plain = { status: 302 };
    fetchSpy.mockImplementationOnce(async () => plain);
    expect(await guardedFetch('https://hooks.example.org/in')).toBe(plain);
  });

  test('a lookup a test sets is the one asked, and _resetForTests puts the default back', async () => {
    gf._setLookupForTests(async () => [{ address: '10.0.0.8', family: 4 }]);
    await expect(guardedFetch('https://hooks.example.org/in')).rejects.toThrow(REFUSED_MESSAGE);
    gf._setLookupForTests(async () => []);
    await expect(guardedFetch('https://hooks.example.org/in')).rejects.toThrow('fetch failed');
    gf._resetForTests();
    expect((await guardedFetch('https://hooks.example.org/in')).status).toBe(200);
  });
});

describe('where the seams work', () => {
  // A plain node process that loads ONLY lib/guardedFetch.js, with the
  // environment given. It reports which transport a call uses — the real one
  // asks the resolver (replaced here by one that answers nothing, so nothing
  // leaves the machine), the stand-in calls global.fetch — and which seams throw.
  const { execFileSync } = require('child_process');
  const path = require('path');
  const SCRIPT = `
    const dns = require('dns');
    const seen = [];
    dns.promises.lookup = async () => { seen.push('resolver'); const e = new Error('getaddrinfo ENOTFOUND'); e.code = 'ENOTFOUND'; throw e; };
    globalThis.fetch = async () => { seen.push('global.fetch'); return new Response('x'); };
    const gf = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'guardedFetch.js'))});
    const threw = {};
    for (const name of ['_setTransportForTests', '_setLookupForTests', '_setScreenForTests', '_setTimeoutsForTests', '_resetForTests']) {
      try { gf[name](() => false); threw[name] = false; } catch (e) { threw[name] = /for tests only/.test(e.message); }
    }
    gf.guardedFetch('http://hooks.example.org/x').then(() => 'answered', (e) => e.message).then((result) => {
      process.stdout.write(JSON.stringify({ seen, threw, result, loaded: Object.keys(require.cache).length }));
    });
  `;
  const run = (env) => JSON.parse(execFileSync(process.execPath, ['-e', SCRIPT], { env, timeout: 20000, encoding: 'utf8' }));
  const ALL_THROW = { _setTransportForTests: true, _setLookupForTests: true, _setScreenForTests: true, _setTimeoutsForTests: true, _resetForTests: true };

  test.each([
    ['an empty environment', {}],
    ['only JEST_WORKER_ID', { JEST_WORKER_ID: '1' }],
    ['only NODE_ENV=test', { NODE_ENV: 'test' }],
    ['NODE_ENV=production and JEST_WORKER_ID', { NODE_ENV: 'production', JEST_WORKER_ID: '1' }],
  ])('%s: the real transport, and every seam throws', (_name, env) => {
    const out = run(env);
    expect(out.seen).toEqual(['resolver']);
    expect(out.result).toBe('fetch failed');
    expect(out.threw).toEqual(ALL_THROW);
    // The module brings in lib/ssrfGuard.js and nothing else of this application.
    expect(out.loaded).toBe(2);
  });

  test('both set, as under jest: the stand-in, and the seams work', () => {
    const out = run({ NODE_ENV: 'test', JEST_WORKER_ID: '1' });
    expect(out.seen).toEqual(['global.fetch']);
    expect(out.threw).toEqual({ _setTransportForTests: false, _setLookupForTests: false, _setScreenForTests: false, _setTimeoutsForTests: false, _resetForTests: false });
  });
});

describe('lib/ssrfGuard ranges', () => {
  test.each([
    '::', '::1', '0:0:0:0:0:0:0:1', 'fe80::1', 'febf::1', 'fe80::1%eth0', 'fc00::1', 'fdff::1', 'ff02::1',
    '::ffff:10.0.0.1', '::ffff:a00:1', '0:0:0:0:0:ffff:a00:1', '::ffff:169.254.169.254', '::ffff:7f00:1',
    '::10.0.0.1', '::7f00:1',
    '64:ff9b::a00:1', '64:ff9b::10.0.0.1', '64:ff9b:0:0:0:0:a9fe:a9fe', '64:ff9b::7f00:1',
    '2002:a00:1::', '2002:7f00:1::1', '2002:a9fe:a9fe:1:2:3:4:5', '2002:c0a8:101::1', '2002:6440:1::1',
    'fec0::1', 'feff::1', '::ffff:0:10.0.0.1', '::ffff:0:a00:1', '0:0:0:0:ffff:0:7f00:1', '::ffff:0:169.254.169.254',
    '64:ff9b:1::a00:1', '64:ff9b:1::808:808', '64:ff9b:1:ffff::1', '2001::1', '2001:0:a00:1::1', '2001:0:808:808::',
    'not an address', '', '1.2.3.4', 'fe80::1::2', '12345::1',
  ])('IPv6 %s is blocked', (address) => { expect(guard.isBlockedIpv6(address)).toBe(true); });

  test.each([
    '2001:db8::7', '2606:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '::ffff:808:808',
    '64:ff9b::808:808', '64:ff9b::8.8.8.8', '2002:808:808::1', '2001:db8::ffff:a00:1', '::ffff:0:8.8.8.8', '::ffff:0:808:808',
    '64:ff9b:2::a00:1', '2001:1::1', '2001:db8::1', 'fe7f::1', 'fbff::1',
  ])('IPv6 %s is not', (address) => { expect(guard.isBlockedIpv6(address)).toBe(false); });

  test.each([
    '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255', '127.0.0.1', '127.255.255.254',
    '169.254.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.1', '192.168.0.1', '198.18.0.1', '198.19.255.255',
    '224.0.0.1', '240.0.0.1', '255.255.255.255',
  ])('IPv4 %s is blocked', (address) => { expect(guard.isBlockedIpv4(address)).toBe(true); expect(guard.isBlockedIp(address, 4)).toBe(true); });

  test.each(['1.1.1.1', '8.8.8.8', '100.63.255.255', '100.128.0.1', '172.15.255.255', '172.32.0.1', '192.167.255.255', '192.169.0.1', '198.17.255.255', '198.20.0.1', '203.0.113.10', '223.255.255.255'])(
    'IPv4 %s is not', (address) => { expect(guard.isBlockedIpv4(address)).toBe(false); });

  test('a family that is neither 4 nor 6 is blocked', () => {
    expect(guard.isBlockedIp('8.8.8.8', 0)).toBe(true);
    expect(guard.isBlockedIp('8.8.8.8', undefined)).toBe(true);
  });
});
