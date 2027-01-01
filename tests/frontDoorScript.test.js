// tests/frontDoorScript.test.js
//
/**
 * scripts/frontDoor.js and scripts/front-door/lib.js — everything that needs
 * no database (hosts-routes S4b2): the masker, the bounded child runner, the
 * config file, host names and addresses, the arguments, and the stages that
 * talk only to wrangler / git / the app (`deploy`, `prove`), driven through
 * main() with the outside world replaced at the ONE seam the script has for
 * it (deps: runChild, request, sleep, env, write).
 *
 * The database half (`secret`, `rotate`, `host`) is on a real engine in
 * tests/frontDoorScript.mysql.test.js; the real wrangler against a stand-in
 * API is scripts/front-door/stubRun.js.
 *
 * NO TEST HERE REACHES A REAL HOST OR A REAL DATABASE. main() is always given
 * a `request`, a `connect` and a `runChild`; the defaults runMain supplies record the call
 * and throw, global fetch is replaced the same way, and an afterEach fails
 * the test that made an outbound call nobody stubbed (the script swallows a
 * thrown request into a NO-GO line, so the throw alone would not show). On a
 * dev machine the script's own default database is production.
 * The only children started are `node` / `sh` on this machine, each bounded.
 * `prove` uploads a small body here (deps.uploadBytes); the 20 MB default is
 * pinned without being sent.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../scripts/front-door/lib');
const FD = require('../scripts/frontDoor');

// how many path routes a brand's public host has: every count in a message comes from the list, never from a literal here
const NP = L.PUBLIC_ROUTE_PATHS.length;

const ACCOUNT = 'a1'.repeat(16);
const OTHER = 'b2'.repeat(16);
const TOKEN = 'tok_' + 'Q'.repeat(40);
const ORIGIN = 'https://svc-abc123-ue.a.run.app';

const unstubbed = [];
const realFetch = global.fetch;
beforeAll(() => { global.fetch = async (u) => { unstubbed.push('fetch ' + String(u)); throw new Error('UNSTUBBED fetch'); }; });
afterAll(() => { global.fetch = realFetch; });
afterEach(() => { const seen = unstubbed.splice(0); expect(seen).toEqual([]); });

/** A temp directory this file made: all of them go when the file ends, or every run leaves hundreds behind. */
const tmpDirs = [];
const makeTmpDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
afterAll(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const noRequest = async (url) => { unstubbed.push('request ' + String(url)); throw new Error('UNSTUBBED request ' + url); };
const noRun = async (cmd, args) => { unstubbed.push('child ' + [cmd, ...(args || [])].join(' ').slice(0, 120)); throw new Error('UNSTUBBED child ' + cmd); };
const noDns = async (servers, name, type) => { unstubbed.push(`dns ${type} ${name}`); throw new Error('UNSTUBBED dns ' + name); };
const noConnect = async () => { unstubbed.push('connect (the default database of .env is production)'); throw new Error('UNSTUBBED connect'); };

// ─────────────────────────────────────────────────────────────────────────────
describe('the masker', () => {
  test('a registered value never comes out, whatever surrounds it', () => {
    const m = L.makeMasker();
    const secret = L.newSecret();
    m.add(secret, { label: 'secret' });
    for (const text of [secret, `x${secret}y`, `${secret}${secret}`, `a\n${secret}\nb`, `"text":"${secret}"`]) {
      expect(m.mask(text)).not.toContain(secret);
    }
    expect(m.mask(`k=${secret};`)).toBe('k=<secret>;');
  });

  test('allow(): a public value the shapes would shred is printed whole — and a registered secret still wins over it', () => {
    const m = L.makeMasker();
    const txt = 'ca3f8b1d' + '0e9a7c65'.repeat(3);                        // 32 hex characters: a TXT validation value, and the id shape
    expect(m.mask(`_acme-challenge.x.test  TXT  ${txt}`)).toBe(`_acme-challenge.x.test  TXT  <id …${txt.slice(-4)}>`);
    m.allow(txt);
    expect(m.mask(`_acme-challenge.x.test  TXT  ${txt}`)).toBe(`_acme-challenge.x.test  TXT  ${txt}`);
    expect(m.mask(`${txt} and ${txt}`)).toBe(`${txt} and ${txt}`);
    // another value of the same shape is still shredded: one value was allowed, not the shape
    const other = 'f'.repeat(32);
    expect(m.mask(`${txt} ${other}`)).toBe(`${txt} <id …ffff>`);
    // a value that IS a registered secret, or holds one, is masked however it was allowed
    const secret = L.newSecret();
    m.add(secret, { label: 'secret' });
    m.allow(secret);
    m.allow(`${secret}tail-of-it`);
    expect(m.mask(`k=${secret}`)).toBe('k=<secret>');
    expect(m.mask(`k=${secret}tail-of-it`)).not.toContain(secret);
    const api = 'stub-api-token-' + 'T'.repeat(30);
    m.allow(api);
    m.add(api, { label: 'api token' });
    expect(m.mask(`Bearer ${api}`)).not.toContain(api);
  });

  test('allow() takes only one plain token of 16–512 characters: nothing short, nothing with a space, a quote or a bracket, nothing that is not text', () => {
    const m = L.makeMasker();
    const hex = 'ab12'.repeat(8);
    for (const bad of [hex.slice(0, 15), `${hex} ${hex}`, `${hex}"`, `<${hex}>`, 'x'.repeat(513), null, undefined, 7, { toString: () => hex }]) m.allow(bad);
    expect(m.mask(hex)).toBe(`<id …${hex.slice(-4)}>`);
    expect(m.mask(`${hex} ${hex}`)).not.toContain(hex);
    m.allow(` ${hex}\n`);                                                // trimmed
    expect(m.mask(hex)).toBe(hex);
  });

  test('an id shows its last 4 characters at most, however many are asked for', () => {
    const m = L.makeMasker();
    m.add(ACCOUNT, { label: 'account', tail: 12 });
    expect(m.mask(`/accounts/${ACCOUNT}/workers`)).toBe('/accounts/<account …a1a1>/workers');
    const s = L.makeMasker();
    s.add('abcdefgh', { label: 'x', tail: 4 });           // short value: a quarter of it at most
    expect(s.mask('abcdefgh')).toBe('<x …gh>');
  });

  test('a secret is shown as nothing at all', () => {
    const m = L.makeMasker();
    m.add('S3cretValue-1234567890', { label: 'secret' });
    expect(m.mask('S3cretValue-1234567890')).toBe('<secret>');
  });

  test('the four shapes are masked without being registered', () => {
    const m = L.makeMasker();
    expect(m.mask('mail someone@example.com now')).toBe('mail <email> now');
    expect(m.mask('a.b+c@mail.example.co.uk,')).toBe('<email>,');
    expect(m.mask('wrangler@4.168.0 did not run')).toBe('wrangler@4.168.0 did not run');      // a package at a version is not an address
    expect(m.mask('npx wrangler@4.168.0 login')).toBe('npx wrangler@4.168.0 login');
    expect(m.mask('to https://svpcac-123456789012.us-east1.run.app/process-jobs')).toBe('to <origin>/process-jobs');
    expect(m.mask('host svpcac-abc-ue.a.run.app.')).toBe('host <origin>.');
    expect(m.mask('Authorization: Bearer abcdefghijklmnop.qrst')).toBe('Authorization: Bearer <hidden>');
    expect(m.mask(`zone ${'0f'.repeat(16)} ok`)).toBe('zone <id …0f0f> ok');
  });

  test('values too short to tell from prose are not registered; non-strings are ignored', () => {
    const m = L.makeMasker();
    m.add('abc'); m.add(null); m.add(undefined); m.add(42);
    expect(m.size()).toBe(0);
    expect(m.mask('abc 42')).toBe('abc 42');
  });

  test('the longer of two overlapping values wins', () => {
    const m = L.makeMasker();
    m.add('https://origin.example.test', { label: 'origin' });
    m.add('origin.example.test', { label: 'origin-host' });
    expect(m.mask('GET https://origin.example.test/x')).toBe('GET <origin>/x');
  });

  test('PROPERTY: through the line filter, no value survives any way of cutting the stream into chunks', () => {
    const rnd = (n) => crypto.randomBytes(n);
    for (let round = 0; round < 200; round++) {
      const m = L.makeMasker();
      const secret = rnd(32).toString('base64url');
      const id = rnd(16).toString('hex');
      const url = `https://svc-${rnd(4).toString('hex')}.example.test`;
      m.add(secret, { label: 'secret' });
      m.add(id, { label: 'account', tail: 4 });
      m.add(url, { label: 'origin' });
      const text = [
        `first ${secret} line`, `${id}${secret}`, `to ${url}/a?b=${secret}`, '', `tail ${id}`,
        `no newline at the end ${secret}${round % 2 ? '\n' : ''}`,
      ].join('\n');
      const buf = Buffer.from(text, 'utf8');
      // cut at random places — including inside every value
      const cuts = new Set([0, buf.length]);
      for (let i = 0; i < 1 + (round % 9); i++) cuts.add(rnd(2).readUInt16BE(0) % buf.length);
      const at = [...cuts].sort((a, b) => a - b);
      const got = [];
      const f = m.lines((l) => got.push(l));
      for (let i = 0; i + 1 < at.length; i++) f.push(buf.subarray(at[i], at[i + 1]));
      f.end();
      const out = got.join('\n');
      expect(out).not.toContain(secret);
      expect(out).not.toContain(id);
      expect(out).not.toContain(url);
      expect(out).toContain('<secret>');
      expect(got.length).toBe(text.replace(/\n$/, '').split('\n').length);
    }
  });

  test('the line filter emits complete lines only, and the rest on end()', () => {
    const m = L.makeMasker();
    const got = [];
    const f = m.lines((l) => got.push(l));
    f.push('ab'); expect(got).toEqual([]);
    f.push('c\nde'); expect(got).toEqual(['abc']);
    f.end(); expect(got).toEqual(['abc', 'de']);
    f.end(); expect(got).toEqual(['abc', 'de']);
  });

  test('stripAnsi removes colour codes', () => {
    expect(L.stripAnsi('\u001b[31m✘ \u001b[41;31m[\u001b[0mERROR')).toBe('✘ [ERROR');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('runChild: a time limit on every child', () => {
  test('a child that ends is reported with its code and output; input arrives on stdin', async () => {
    const r = await L.runChild(process.execPath, ['-e', 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write("got:"+s);process.stderr.write("err");process.exit(3)})'], { input: 'hello', timeoutMs: 10000 });
    expect(r).toMatchObject({ code: 3, timedOut: false, stdout: 'got:hello', stderr: 'err' });
  });

  test('stdin is closed even with no input — a child that waits for it does not hang', async () => {
    const r = await L.runChild(process.execPath, ['-e', 'process.stdin.resume();process.stdin.on("end",()=>process.exit(0))'], { timeoutMs: 10000 });
    expect(r.code).toBe(0);
    expect(r.timedOut).toBe(false);
  });

  test('a hung child is KILLED at the limit — dead, not merely abandoned — and reported as timed out', async () => {
    const pidFile = path.join(os.tmpdir(), `yc-fd-child-${process.pid}-${Date.now()}.pid`);
    const t0 = Date.now();
    const r = await L.runChild(process.execPath, ['-e', `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stdout.write("started"); setInterval(()=>{},1000)`], { timeoutMs: 1200 });
    expect(Date.now() - t0).toBeLessThan(5000);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    fs.unlinkSync(pidFile);
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {                 // bounded: 2 s
      try { process.kill(pid, 0); } catch (_) { alive = false; }
      if (alive) await new Promise((res) => setTimeout(res, 50));
    }
    // never leave it behind, whatever the verdict: a survivor would keep this run from ending
    if (alive) { try { process.kill(pid, 'SIGKILL'); } catch (_) { /* gone */ } }
    expect(alive).toBe(false);
    expect(r).toMatchObject({ timedOut: true, signal: 'SIGKILL', stdout: 'started' });
    expect(r.code).not.toBe(0);
  }, 10000);

  test('the whole process group dies: a grandchild holding the pipes does not outlive the limit', async () => {
    const pidFile = path.join(os.tmpdir(), `yc-fd-grandchild-${process.pid}-${Date.now()}.pid`);
    const grandchild = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(()=>{},1000)`;
    const parent = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { stdio: "inherit" }); setInterval(()=>{},1000)`;
    const t0 = Date.now();
    const r = await L.runChild(process.execPath, ['-e', parent], { timeoutMs: 1500 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(6000);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    fs.unlinkSync(pidFile);
    let alive = true;
    for (let i = 0; i < 40 && alive; i++) {                 // bounded: 2 s
      try { process.kill(pid, 0); } catch (_) { alive = false; }
      if (alive) await new Promise((res) => setTimeout(res, 50));
    }
    // never leave either behind, whatever the verdict: a survivor would keep this run from ending
    for (const p of [pid, r.pid]) { try { process.kill(p, 'SIGKILL'); } catch (_) { /* gone */ } }
    expect(alive).toBe(false);
  }, 15000);

  test('a command that does not exist comes back as an error, not a throw', async () => {
    const r = await L.runChild('/nonexistent/yc-no-such-command', [], { timeoutMs: 5000 });
    expect(r.code).toBe(null);
    expect(typeof r.error).toBe('string');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the config file', () => {
  const good = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, FRONT_DOOR_OTHER_ACCOUNT_ID: OTHER, WRANGLER_VERSION: '4.168.0', FRONT_DOOR_APP_ZONE: 'Example-Platform.test' };

  test('a complete file is accepted; the zone is lower-cased', () => {
    expect(L.judgeConfig(good)).toMatchObject({ account: ACCOUNT, other: OTHER, version: '4.168.0', zone: 'example-platform.test' });
    expect(L.judgeConfig({ ...good, FRONT_DOOR_APP_ZONE: undefined }).zone).toBe(null);
  });

  test.each([
    ['no account', { CLOUDFLARE_ACCOUNT_ID: '' }, /CLOUDFLARE_ACCOUNT_ID is missing/],
    ['an account that is not 32 hex', { CLOUDFLARE_ACCOUNT_ID: 'not-an-id' }, /not a 32-hex account id/],
    ['no guard account', { FRONT_DOOR_OTHER_ACCOUNT_ID: '' }, /FRONT_DOOR_OTHER_ACCOUNT_ID is missing/],
    ['the account IS the guard account', { FRONT_DOOR_OTHER_ACCOUNT_ID: ACCOUNT.toUpperCase() }, /must never go to/],
    ['a version range', { WRANGLER_VERSION: '^4.168.0' }, /exact version/],
    ['no version', { WRANGLER_VERSION: '' }, /exact version/],
    ['a zone that is not a domain', { FRONT_DOOR_APP_ZONE: 'https://x.test/' }, /not a domain name/],
  ])('refused: %s', (_n, patch, re) => {
    expect(() => L.judgeConfig({ ...good, ...patch })).toThrow(re);
  });

  test('no refusal message carries a value from the file', () => {
    for (const patch of [{ CLOUDFLARE_ACCOUNT_ID: 'SECRETISH-VALUE-1' }, { FRONT_DOOR_OTHER_ACCOUNT_ID: ACCOUNT }, { WRANGLER_VERSION: 'SECRETISH-VALUE-2' }]) {
      let msg = '';
      try { L.judgeConfig({ ...good, ...patch }); } catch (e) { msg = e.message; }
      expect(msg).not.toBe('');
      expect(msg).not.toMatch(/SECRETISH|a1a1a1/);
    }
  });

  test('parseEnvFile: comments, quotes, spaces; a missing file names --config', () => {
    expect(L.parseEnvFile('# c\nA=1\n B = "two" \nC=\'3\'\nnot a line\n')).toEqual({ A: '1', B: 'two', C: '3' });
    expect(() => L.loadConfig('/nonexistent/front-door.env')).toThrow(/pass --config/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('host names and addresses', () => {
  test.each(['4lsg.yisracase.com', 'a.b', 'x-1.example.co', 'xn--bcher-kva.example'])('a host name: %s', (h) => expect(L.isHostname(h)).toBe(true));
  test.each([
    '', 'localhost', 'Foo.example.com', 'a..b', '-a.example.com', 'a-.example.com', 'a_b.example.com', 'example.com.', 'https://a.example.com',
    'a.example.com:443', 'a.example.com/x', '10.0.0.1', ' a.example.com', 'a.example.com ', `${'a'.repeat(64)}.example.com`, null, undefined, 5,
  ])('not a host name: %p', (h) => expect(L.isHostname(h)).toBe(false));

  test('isUnderZone: strictly below, on a label boundary', () => {
    expect(L.isUnderZone('4lsg.yisracase.com', 'yisracase.com')).toBe(true);
    expect(L.isUnderZone('a.b.yisracase.com', 'yisracase.com')).toBe(true);
    expect(L.isUnderZone('yisracase.com', 'yisracase.com')).toBe(false);
    expect(L.isUnderZone('evilyisracase.com', 'yisracase.com')).toBe(false);
    expect(L.isUnderZone('yisracase.com.evil.test', 'yisracase.com')).toBe(false);
  });

  test.each([
    ['127.0.0.1', 'loopback', 4], ['127.9.9.9', 'loopback', 4], ['::1', 'loopback', 6], ['::ffff:127.0.0.1', 'loopback', 4],
    ['10.1.2.3', 'private', 4], ['172.16.0.1', 'private', 4], ['172.32.0.1', 'public', 4], ['192.168.1.1', 'private', 4],
    ['169.254.1.1', 'private', 4], ['100.64.0.1', 'private', 4], ['0.0.0.0', 'unspecified', 4], ['::', 'unspecified', 6],
    ['8.8.8.8', 'public', 4], ['::ffff:8.8.8.8', 'public', 4], ['2606:4700::1111', 'public', 6], ['fd00::1', 'private', 6], ['fe80::1', 'private', 6],
    ['nonsense', 'not-an-ip', 0], ['', 'not-an-ip', 0], [null, 'not-an-ip', 0],
  ])('classifyIp(%p) → %s', (a, kind, family) => expect(L.classifyIp(a)).toEqual({ kind, family }));

  test('inCidr, both families, never across them', () => {
    expect(L.inCidr('173.245.48.9', '173.245.48.0/20')).toBe(true);
    expect(L.inCidr('173.245.64.1', '173.245.48.0/20')).toBe(false);
    expect(L.inCidr('1.2.3.4', '1.2.3.4/32')).toBe(true);
    expect(L.inCidr('1.2.3.5', '1.2.3.4/32')).toBe(false);
    expect(L.inCidr('2606:4700:10::1', '2606:4700::/32')).toBe(true);
    expect(L.inCidr('2606:4701::1', '2606:4700::/32')).toBe(false);
    expect(L.inCidr('1.2.3.4', '2606:4700::/32')).toBe(false);
    expect(L.inCidr('2606:4700::1', '0.0.0.0/0')).toBe(false);
  });

  test('describeIp never returns the address', () => {
    expect(L.describeIp('8.8.8.8')).toBe('IPv4 public');
    expect(L.describeIp('::1')).toBe('IPv6 loopback');
    expect(L.describeIp('')).toBe('(none)');
    expect(L.describeIp('garbage 8.8.8.8')).toBe('not an IP');
  });

  test('assertTestUrl: only the script\'s own scratch database, never port 3306', () => {
    expect(L.assertTestUrl('mysql://root@127.0.0.1:3379/yc_frontdoor_test').port).toBe('3379');
    for (const bad of ['mysql://root@127.0.0.1:3306/yc_frontdoor_test', 'mysql://root@127.0.0.1/yc_frontdoor_test', 'mysql://root@127.0.0.1:3379/yc_hosts_test',
      'mysql://root@db.example.com:3379/yc_frontdoor_test', 'mysql://root@127.0.0.1:3379/x_yc_frontdoor_test', 'postgres://root@127.0.0.1:3379/yc_frontdoor_test', 'nonsense']) {
      expect(() => L.assertTestUrl(bad)).toThrow(/FRONT_DOOR_TEST_DB_URL/);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the arguments', () => {
  test('stages and flags', () => {
    expect(FD.parseArgs(['check'])).toMatchObject({ stage: 'check', apply: false });
    expect(FD.parseArgs(['status']).stage).toBe('check');
    expect(FD.parseArgs(['host', '--apply', '--host', 'a.example.test'])).toMatchObject({ stage: 'host', apply: true, host: 'a.example.test' });
    expect(FD.parseArgs(['prove', '--direct']).direct).toBe(true);
    expect(FD.parseArgs(['secret', '--config', '/x/y.env']).config).toBe('/x/y.env');
  });

  test('host --public --brand <id>: a brand\'s public host; without them the host stage is the app variant', () => {
    expect(FD.parseArgs(['host', '--public', '--brand', '12', '--host', 'brand-site.test', '--allow-other-zone'])).toMatchObject({ stage: 'host', public: true, brand: 12, host: 'brand-site.test', apply: false, allowOtherZone: true });
    expect(FD.parseArgs(['host', '--apply', '--host', 'a.example.test'])).toMatchObject({ public: false, brand: null });
    expect(FD.parseArgs(['check'])).toMatchObject({ public: false, brand: null });
  });

  test.each([
    [['host', '--public', '--host', 'a.example.test'], /needs --brand <id>.*firm's own public host.*crossover/],
    [['host', '--brand', '3', '--host', 'a.example.test'], /--brand goes with --public/],
    [['check', '--public', '--brand', '3'], /--public and --brand belong to host/],
    [['prove', '--host', 'a.example.test', '--public', '--brand', '3'], /belong to host/],
    [['prove', '--host', 'a.example.test', '--brand', '3'], /belong to host/],
    [['deploy', '--public'], /belong to host/],
    [['host', '--public', '--brand', '--host', 'a.example.test'], /--brand needs a value/],
    [['host', '--public', '--host', 'a.example.test', '--brand'], /--brand needs a value/],
    ...['0', '-1', '03', '1.5', 'abc', '1e3', ' 3', '12345678901'].map((v) => [['host', '--public', '--host', 'a.example.test', '--brand', v], /positive whole number|needs a value/]),
  ])('refused: %j', (argv, re) => expect(() => FD.parseArgs(argv)).toThrow(re));

  test('host --portal [--brand <id>]: a client-portal host — a brand\'s with --brand, the firm\'s own without', () => {
    expect(FD.parseArgs(['host', '--portal', '--brand', '12', '--host', 'portal.brand-site.test', '--allow-other-zone'])).toMatchObject({ stage: 'host', portal: true, public: false, brand: 12, host: 'portal.brand-site.test', apply: false, allowOtherZone: true });
    expect(FD.parseArgs(['host', '--portal', '--apply', '--host', 'portal.example.test'])).toMatchObject({ portal: true, public: false, brand: null, apply: true });
    expect(FD.parseArgs(['host', '--apply', '--host', 'a.example.test']).portal).toBe(false);
    expect(FD.parseArgs(['check']).portal).toBe(false);
  });

  test.each([
    [['host', '--portal', '--public', '--brand', '3', '--host', 'a.example.test'], /^host takes --portal or --public, not both/],
    [['host', '--public', '--brand', '3', '--portal', '--host', 'a.example.test'], /--portal or --public, not both/],
    [['host', '--portal', '--public', '--host', 'a.example.test'], /--portal or --public, not both/],
    [['check', '--portal'], /^--portal belongs to host$/],
    [['prove', '--host', 'a.example.test', '--portal'], /--portal belongs to host/],
    [['deploy', '--portal'], /--portal belongs to host/],
    [['check', '--portal', '--brand', '3'], /belong to host/],
    [['host', '--portal'], /needs --host/],
    [['host', '--portal', '--brand', '0', '--host', 'a.example.test'], /positive whole number/],
    [['host', '--portal', '--host', 'a.example.test', '--brand'], /--brand needs a value/],
    [['host', '--brand', '3', '--host', 'a.example.test'], /--brand goes with --public \(a brand's public host\) or --portal \(a brand's client portal\)/],
  ])('refused: %j', (argv, re) => expect(() => FD.parseArgs(argv)).toThrow(re));


  test.each([
    [[], /name a stage/], [['nonsense'], /unknown stage/], [['check', 'deploy'], /one stage at a time/], [['check', '--apply'], /read-only/],
    [['prove', '--apply', '--host', 'a.example.test'], /read-only/], [['deploy', '--yes'], /unknown argument/], [['host', '--apply'], /needs --host/],
    [['host', '--host'], /needs a value/], [['host', '--host', '--apply'], /needs a value/], [['host', '--host', 'A.Example.test'], /lower-case DNS/],
    [['host', '--host', 'https://a.example.test'], /lower-case DNS/], [['host', '--host', 'a.example.test/x'], /lower-case DNS/],
    [['prove'], /--host <hostname> or --direct/], [['prove', '--direct', '--host', 'a.example.test'], /not both/], [['secret', '--direct'], /belongs to prove/],
    [['routes'], /routes needs --host <a brand's public host>/], [['routes', '--apply'], /routes needs --host/], [['routes', '--host', 'A.example.test'], /lower-case DNS/],
    [['routes', '--host', 'a.example.test', '--public'], /--public and --brand belong to host/], [['routes', '--host', 'a.example.test', '--brand', '7'], /--public and --brand belong to host/],
    [['routes', '--host', 'a.example.test', '--portal'], /--portal belongs to host/], [['routes', '--host', 'a.example.test', '--direct'], /belongs to prove/],
    [['routes', '--host', 'a.example.test', '--allow-other-zone'], /routes takes --host and --apply/], [['routes', '--host', 'a.example.test', '--app-url', 'https://x.test'], /routes takes --host and --apply/],
    [['routes', '--host', 'a.example.test', '--adopt'], /belong to hostname add/], [['routes', '--host', 'a.example.test', '--export', 'f'], /belong to zone/],
  ])('refused: %j', (argv, re) => expect(() => FD.parseArgs(argv)).toThrow(re));

  test('routes: one host, read-only unless --apply; the stage is in the list every usage error prints', () => {
    expect(FD.parseArgs(['routes', '--host', 'a.example.test'])).toMatchObject({ stage: 'routes', host: 'a.example.test', apply: false });
    expect(FD.parseArgs(['routes', '--host', 'a.example.test', '--apply', '--allow-unlanded'])).toMatchObject({ stage: 'routes', apply: true, allowUnlanded: true });
    expect(FD.STAGES).toEqual(['check', 'status', 'deploy', 'secret', 'rotate', 'host', 'routes', 'prove', 'platform', 'hostname', 'zone']);
    expect(() => FD.parseArgs([])).toThrow(/routes \| prove/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// main() with the outside world replaced
// ─────────────────────────────────────────────────────────────────────────────

function configFile(extra = '', { account = ACCOUNT, other = OTHER, zone = 'example-platform.test' } = {}) {
  const f = path.join(makeTmpDir('yc-fd-test-'), 'front-door.env');
  fs.writeFileSync(f, `CLOUDFLARE_ACCOUNT_ID=${account}\nFRONT_DOOR_OTHER_ACCOUNT_ID=${other}\nWRANGLER_VERSION=4.168.0\n${zone ? `FRONT_DOOR_APP_ZONE=${zone}\n` : ''}${extra}`);
  return f;
}

/**
 * Cloudflare's zone list as the API answers it: a zone is listed only to the
 * account that owns it (`account.id` filters), and names its account.
 * `owner` is the account that really holds example-platform.test.
 */
const ZONES_URL = 'https://api.cloudflare.com/client/v4/zones?';
const zonesAnswer = (url, owner = ACCOUNT) => {
  const q = new URL(url).searchParams;
  const hit = q.get('name') === 'example-platform.test' && q.get('account.id') === owner;
  return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result: hit ? [{ id: '0f'.repeat(16), name: 'example-platform.test', status: 'active', plan: { name: 'Free Website' }, account: { id: owner } }] : [] })) };
};
/** `inner`, with the zone list answered first — by `zones(url)` when given. */
const withZones = (inner, zones = zonesAnswer) => async (url, opts) => (String(url).startsWith(ZONES_URL) ? zones(url, undefined, opts) : inner(url, opts));   // (the hook's 2nd parameter is zonesAnswer's owner)

/** A recording stand-in for runChild: `on` maps a matcher over "cmd args" to an answer. */
function fakeRunner(rules) {
  const calls = [];
  const run = async (cmd, args, opts = {}) => {
    const line = [cmd, ...args].join(' ');
    calls.push({ cmd, args, line, input: opts.input, env: opts.env, cwd: opts.cwd, timeoutMs: opts.timeoutMs });
    for (const [re, answer] of rules) {
      if (re.test(line)) {
        const a = typeof answer === 'function' ? await answer({ cmd, args, opts, calls }) : answer;
        const r = { code: 0, signal: null, timedOut: false, stdout: '', stderr: '', ms: 1, ...a };
        if (opts.onChunk && r.stdout) opts.onChunk('stdout', Buffer.from(r.stdout));
        if (opts.onChunk && r.stderr) opts.onChunk('stderr', Buffer.from(r.stderr));
        return r;
      }
    }
    throw new Error('fakeRunner: no rule for ' + line);
  };
  return { run, calls };
}

const WHOAMI = JSON.stringify({ loggedIn: true, authType: 'OAuth Token', email: 'someone@example.com', accounts: [{ id: ACCOUNT, name: "someone@example.com's Account" }, { id: OTHER, name: 'other' }] });
// gcloud's installed components, as `gcloud info --format=json(installation.components)` answered on 2026-12-16
// (SDK 573.0.0): asked before any `gcloud beta` — a rule in `over` answers first (a gcloud without the component)
const GCLOUD_INFO = (ids = ['beta', 'bq', 'core', 'gcloud-crc32c', 'gsutil']) => ({ stdout: JSON.stringify({ installation: { components: Object.fromEntries(ids.map((c) => [c, '2026.12.01'])) } }) });
// a mapping that does not exist, word for word as gcloud answered on 2026-12-16
const NO_MAPPING = (host, kind = 'DOMAIN_MAPPING') => ({ code: 1, stderr: `ERROR: (gcloud.beta.run.domain-mappings.describe) NOT_FOUND: Resource '${host}' of kind '${kind}' in region 'us-east1' with project ID 'example-project' does not exist.\n` });
const baseRules = (over = []) => [
  ...over,
  [/^gcloud info --format=json\(installation\.components\)$/, GCLOUD_INFO()],
  [/wrangler@4\.168\.0 --config \S+ --version$/, { stdout: ' ⛅️ wrangler 4.168.0\n' }],
  [/wrangler@4\.168\.0 --config \S+ whoami --json$/, { stdout: WHOAMI }],
  [/wrangler@4\.168\.0 --config \S+ auth token --json$/, { stdout: JSON.stringify({ type: 'oauth', token: TOKEN }) }],
];

async function runMain(argv, { zones, ...deps } = {}) {
  const lines = [];
  const r = await FD.main(argv, { write: (s) => lines.push(s), sleep: async () => {}, env: {}, runChild: noRun, connect: noConnect, dns: noDns, ...deps, request: withZones(deps.request || noRequest, zones) });
  const text = lines.join('\n');
  return { ...r, lines, text, verdicts: lines.filter((l) => /^(GO|NO-GO) — /.test(l)) };
}

function expectOneVerdict(r, ok) {
  expect(r.verdicts).toHaveLength(1);
  expect(r.lines[r.lines.length - 1]).toBe(r.verdicts[0]);
  expect(r.verdicts[0].startsWith(ok ? 'GO — ' : 'NO-GO — ')).toBe(true);
  expect(r.ok).toBe(ok);
  expect(r.verdicts[0]).not.toMatch(/\n/);
}

describe('main: the guards before any stage', () => {
  test('one NO-GO line for bad arguments, and nothing ran', async () => {
    const f = fakeRunner([]);
    const r = await runMain(['nonsense'], { runChild: f.run });
    expectOneVerdict(r, false);
    expect(f.calls).toHaveLength(0);
  });

  test.each([
    ['CLOUDFLARE_API_BASE_URL set outside a rehearsal', { CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:1/client/v4' }, /CLOUDFLARE_API_BASE_URL is set/],
    ['a test database outside a rehearsal', { FRONT_DOOR_TEST_DB_URL: 'mysql://root@127.0.0.1:3379/yc_frontdoor_test' }, /without FRONT_DOOR_STUB=1/],
    ['a rehearsal against a remote API', { FRONT_DOOR_STUB: '1', CLOUDFLARE_API_BASE_URL: 'https://api.cloudflare.com/client/v4', FRONT_DOOR_TEST_DB_URL: 'mysql://root@127.0.0.1:3379/yc_frontdoor_test' }, /127\.0\.0\.1/],
    ['a rehearsal without a scratch database', { FRONT_DOOR_STUB: '1', CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9/client/v4' }, /never opens the real database/],
    ['a rehearsal on port 3306', { FRONT_DOOR_STUB: '1', CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9/client/v4', FRONT_DOOR_TEST_DB_URL: 'mysql://root@127.0.0.1:3306/yc_frontdoor_test' }, /other than 3306/],
  ])('refused: %s', async (_n, env, re) => {
    const f = fakeRunner([]);
    const r = await runMain(['check', '--config', configFile()], { runChild: f.run, env });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
    expect(f.calls).toHaveLength(0);
  });

  test('--allow-unlanded is refused outside a rehearsal', async () => {
    const f = fakeRunner([]);
    const r = await runMain(['deploy', '--allow-unlanded', '--config', configFile()], { runChild: f.run });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/rehearsal .*only/);
  });

  test('a missing config file is a NO-GO naming --config; with no --config the main checkout is asked of git', async () => {
    let r = await runMain(['deploy', '--config', '/nonexistent/front-door.env'], { runChild: fakeRunner([]).run });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/cannot read the config file .* pass --config/);
    const f = fakeRunner([[/^git .* rev-parse --path-format=absolute --git-common-dir$/, { stdout: '/nonexistent/main/.git\n' }]]);
    r = await runMain(['deploy'], { runChild: f.run });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toContain('/nonexistent/main/local/front-door.env');
  });

  test.each([
    ['wrangler is another version', [[/--version/, { stdout: 'wrangler 4.171.1\n' }]], /did not run as that version/],
    ['wrangler does not run', [[/--version/, { code: 1, stderr: 'npm ERR! network' }]], /did not run as that version/],
    ['wrangler hangs', [[/--version/, { code: null, timedOut: true, ms: 120000 }]], /did not run as that version \(no answer within 120 s/],
    ['not logged in', [[/whoami --json/, { code: 1, stdout: JSON.stringify({ loggedIn: false }) }]], /not logged in/],
    ['the login does not list the configured account', [[/whoami --json/, { stdout: JSON.stringify({ loggedIn: true, accounts: [{ id: OTHER }] }) }]], /does not list the configured account/],
  ])('deploy is refused when %s — and nothing is uploaded', async (_n, over, re) => {
    const f = fakeRunner(baseRules(over));
    const r = await runMain(['deploy', '--apply', '--config', configFile()], { runChild: f.run });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
    expect(f.calls.some((c) => / deploy/.test(c.line))).toBe(false);
  });
});

describe('main: how wrangler is started', () => {
  const SHELL = {
    PATH: '/usr/bin', HOME: '/home/x', TMPDIR: os.tmpdir(), HTTPS_PROXY: 'http://proxy.example.test:3128', XDG_CONFIG_HOME: '/home/x/.config',
    // what a shell may hold and wrangler must never see
    CLOUDFLARE_ACCOUNT_ID: OTHER, CLOUDFLARE_API_TOKEN: 'cf_' + 'T'.repeat(40), CLOUDFLARE_API_KEY: 'k'.repeat(37), CLOUDFLARE_EMAIL: 'x@example.com',
    WRANGLER_API_ENVIRONMENT: 'staging', WRANGLER_LOG: 'debug', WRANGLER_LOG_PATH: '/elsewhere', WRANGLER_LOG_SANITIZE: 'false',
    WRANGLER_OUTPUT_FILE_PATH: '/elsewhere/out.json', WRANGLER_OUTPUT_FILE_DIRECTORY: '/elsewhere', WRANGLER_AUTH_URL: 'https://auth.example.test',
    WRANGLER_TOKEN_URL: 'https://auth.example.test/token', CLOUDFLARE_ENV: 'other', npm_config_registry: 'https://registry.example.test',
    NODE_OPTIONS: '--require /elsewhere/x.js', YC_SESSION_KEY: 'ycro_' + 'k'.repeat(22), password: 'db-password-value',   // secret-scan: allow (made up)
  };
  const SET_BY_SCRIPT = ['CI', 'CLOUDFLARE_ACCOUNT_ID', 'FORCE_COLOR', 'NO_COLOR', 'WRANGLER_LOG_PATH', 'WRANGLER_LOG_SANITIZE', 'WRANGLER_SEND_ERROR_REPORTS', 'WRANGLER_SEND_METRICS'];

  test('pinned version, its config by --config, the Worker\'s directory, the account by ENV, no prompt possible', async () => {
    const f = fakeRunner(baseRules([[/^git /, { code: 1 }]]));
    await runMain(['deploy', '--config', configFile()], { runChild: f.run, env: SHELL });
    const w = f.calls.filter((c) => c.cmd === 'npx');
    expect(w.length).toBeGreaterThanOrEqual(2);
    const toml = path.join(__dirname, '..', 'cloudflare', 'front-door', 'wrangler.toml');
    for (const c of w) {
      expect(c.args.slice(0, 4)).toEqual(['--yes', 'wrangler@4.168.0', '--config', toml]);
      expect(c.cwd.endsWith(path.join('cloudflare', 'front-door'))).toBe(true);
      expect(c.env.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT);           // the config's, over whatever the shell held
      expect(c.env.CI).toBe('1');
      expect(c.env.WRANGLER_SEND_ERROR_REPORTS).toBe('false');
      expect(c.env.WRANGLER_SEND_METRICS).toBe('false');
      expect(c.env.WRANGLER_LOG_SANITIZE).toBe('true');
      expect(c.input).toBe('');                                     // stdin is closed, never a terminal
      expect(c.timeoutMs).toBeGreaterThan(0);
      expect(c.args.join(' ')).not.toContain(ACCOUNT);
    }
  });

  test('wrangler\'s environment is an ALLOWLIST: a shell token, API base, log or output variable never reaches it', async () => {
    const f = fakeRunner(baseRules([[/^git /, { code: 1 }]]));
    await runMain(['deploy', '--config', configFile()], { runChild: f.run, env: SHELL });
    const w = f.calls.filter((x) => x.cmd === 'npx');
    expect(w.length).toBeGreaterThanOrEqual(2);
    for (const c of w) {
      expect(Object.keys(c.env).sort()).toEqual([...SET_BY_SCRIPT, 'HOME', 'HTTPS_PROXY', 'PATH', 'TMPDIR', 'XDG_CONFIG_HOME'].sort());
      expect(c.env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/x', HTTPS_PROXY: SHELL.HTTPS_PROXY, XDG_CONFIG_HOME: '/home/x/.config' });
      expect(c.env.WRANGLER_LOG_PATH).toMatch(/yc-front-door-wlog-/);        // its own, not the shell's
      expect(JSON.stringify(c.env)).not.toMatch(/cf_T|staging|elsewhere|registry\.example|ycro_|db-password/);
    }
  });

  test('wranglerEnv: every allowlisted name is copied when set, an empty one is not; a rehearsal adds the stand-in\'s two and nothing else', () => {
    const all = Object.fromEntries(L.WRANGLER_ENV_PASS.map((k) => [k, 'v-' + k]));
    const got = L.wranglerEnv({ ...all, LANG: '', CLOUDFLARE_API_TOKEN: 'tok', CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9/client/v4', EXTRA: 'x' }, { account: ACCOUNT, logDir: '/t/log' });
    for (const k of L.WRANGLER_ENV_PASS) expect(got[k]).toBe(k === 'LANG' ? undefined : 'v-' + k);
    expect(Object.keys(got).sort()).toEqual([...L.WRANGLER_ENV_PASS.filter((k) => k !== 'LANG'), ...SET_BY_SCRIPT].sort());
    expect(got).toMatchObject({ CLOUDFLARE_ACCOUNT_ID: ACCOUNT, WRANGLER_LOG_PATH: '/t/log', WRANGLER_LOG_SANITIZE: 'true', CI: '1' });
    expect(L.WRANGLER_ENV_PASS.filter((k) => /CLOUDFLARE|WRANGLER|npm|NODE/i.test(k))).toEqual([]);
    const reh = L.wranglerEnv({ PATH: '/p', CLOUDFLARE_API_TOKEN: 'tok', CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9/client/v4', WRANGLER_LOG: 'debug' }, { account: ACCOUNT, logDir: '/t/log', rehearsal: true });
    expect(Object.keys(reh).sort()).toEqual(['CLOUDFLARE_API_BASE_URL', 'CLOUDFLARE_API_TOKEN', 'PATH', ...SET_BY_SCRIPT].sort());
  });

  test('the temp log directory is made under TMPDIR and is gone when the call returns — also when the child throws', async () => {
    const tmp = makeTmpDir('yc-fd-tmp-');
    const seen = [];
    const run = async (cmd, args, opts) => {
      if (cmd !== 'npx') return { code: 1, stdout: '', stderr: '', ms: 1 };
      seen.push(opts.env.WRANGLER_LOG_PATH);
      expect(fs.existsSync(opts.env.WRANGLER_LOG_PATH)).toBe(true);
      if (seen.length === 2) throw new Error('the runner itself failed');
      return { code: 0, signal: null, timedOut: false, stdout: 'wrangler 4.168.0\n', stderr: '', ms: 1 };
    };
    const r = await runMain(['deploy', '--config', configFile()], { runChild: run, env: { PATH: '/usr/bin', TMPDIR: tmp } });
    expectOneVerdict(r, false);
    expect(seen).toHaveLength(2);
    for (const d of seen) { expect(d.startsWith(tmp)).toBe(true); expect(fs.existsSync(d)).toBe(false); }
    expect(fs.readdirSync(tmp)).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the Worker\'s directory is checked by a listing before wrangler ever runs', () => {
  const REAL = path.join(__dirname, '..', 'cloudflare', 'front-door');
  function dirWith(extra = {}, { dropSrc = [], noToml = false } = {}) {
    const d = makeTmpDir('yc-fd-wdir-');
    fs.mkdirSync(path.join(d, 'src'));
    for (const f of ['handler.js', 'index.mjs']) if (!dropSrc.includes(f)) fs.copyFileSync(path.join(REAL, 'src', f), path.join(d, 'src', f));
    if (!noToml) fs.copyFileSync(path.join(REAL, 'wrangler.toml'), path.join(d, 'wrangler.toml'));
    fs.copyFileSync(path.join(REAL, 'README.md'), path.join(d, 'README.md'));
    for (const [name, content] of Object.entries(extra)) {
      const full = path.join(d, name);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      if (content === null) fs.mkdirSync(full, { recursive: true }); else fs.writeFileSync(full, content);
    }
    return d;
  }

  test('the repository\'s own directory passes — with or without wrangler\'s build directory, with or without the README', () => {
    expect(() => L.assertWorkerDir(REAL)).not.toThrow();
    expect(() => L.assertWorkerDir(dirWith())).not.toThrow();
    expect(() => L.assertWorkerDir(dirWith({ '.wrangler/tmp': null }))).not.toThrow();
    const noReadme = dirWith(); fs.rmSync(path.join(noReadme, 'README.md'));
    expect(() => L.assertWorkerDir(noReadme)).not.toThrow();
  });

  test.each([
    ['.env'], ['.env.local'], ['.env.production'], ['.dev.vars'], ['wrangler.json'], ['wrangler.jsonc'], ['package.json'], ['node_modules/x/index.js'], ['notes.txt'],
  ])('a stray %s is refused', (name) => {
    expect(() => L.assertWorkerDir(dirWith({ [name]: 'CLOUDFLARE_API_BASE_URL=http://127.0.0.1:1\n' }))).toThrow(/did not put there/);
  });

  test('.env is one git cannot see (it is ignored): the listing is the only check that can', () => {
    const ignore = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8').split('\n').map((l) => l.trim());
    expect(ignore).toContain('.env');
  });

  test('a file added to src, a missing source file, a missing wrangler.toml, a config redirect in .wrangler/deploy — each refused', () => {
    expect(() => L.assertWorkerDir(dirWith({ 'src/extra.js': 'x' }))).toThrow(/src must hold exactly handler\.js and index\.mjs/);
    expect(() => L.assertWorkerDir(dirWith({}, { dropSrc: ['handler.js'] }))).toThrow(/src must hold exactly/);
    expect(() => L.assertWorkerDir(dirWith({}, { noToml: true }))).toThrow(/wrangler\.toml is missing/);
    expect(() => L.assertWorkerDir(dirWith({ '.wrangler/deploy/config.json': '{"configPath":"../../elsewhere.json"}' }))).toThrow(/\.wrangler\/deploy exists/);
    expect(() => L.assertWorkerDir('/nonexistent/dir')).toThrow(/cannot list/);
  });

  test.each([['deploy', '--apply'], ['secret', '--apply'], ['rotate', '--apply'], ['check'], ['deploy'], ['secret']])('%s %s with a stray .env: NO-GO naming it, and NOT ONE child was started', async (...argv) => {
    const f = fakeRunner(baseRules([[/^git /, {}]]));
    const r = await runMain([...argv.filter(Boolean), '--config', configFile()], { runChild: f.run, workerDir: dirWith({ '.env': 'CLOUDFLARE_API_BASE_URL=http://127.0.0.1:1\n' }) });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/did not put there: \.env —/);
    expect(f.calls.filter((c) => c.cmd === 'npx')).toHaveLength(0);
  });

  test('the listing is taken again before EVERY wrangler call: a file that appears mid-stage stops the next call', async () => {
    const d = dirWith();
    const f = fakeRunner([[/--version$/, () => { fs.writeFileSync(path.join(d, '.env.local'), 'X=1\n'); return { stdout: 'wrangler 4.168.0\n' }; }], ...baseRules()]);
    const r = await runMain(['deploy', '--config', configFile()], { runChild: f.run, workerDir: d });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/\.env\.local/);
    expect(f.calls.filter((c) => c.cmd === 'npx')).toHaveLength(1);
  });
});


// ─────────────────────────────────────────────────────────────────────────────
describe('deploy', () => {
  const NOT_FOUND = { code: 1, stderr: '✘ [ERROR] Worker "yc-front-door" not found.\n' };
  const git = (over = {}) => [
    [/^git .* rev-parse --short HEAD$/, over.head || { stdout: 'abc1234\n' }],
    [/^git .* status --porcelain/, over.status || { stdout: '' }],
    [/^git .* fetch --quiet origin main$/, over.fetch || {}],
    [/^git .* merge-base --is-ancestor HEAD refs\/remotes\/origin\/main$/, over.anc || {}],
  ];
  const apiOk = (enabled = false) => async (url) => {
    if (/\/subdomain$/.test(url)) return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result: { enabled, previews_enabled: enabled } })) };
    throw new Error('unexpected request ' + url);
  };

  test.each([
    ['uncommitted changes', { status: { stdout: ' M scripts/frontDoor.js\n' } }, /uncommitted changes/],
    ['a commit that is not on origin/main', { anc: { code: 1 } }, /not on origin\/main/],
    ['a fetch that fails', { fetch: { code: 128 } }, /git fetch origin main failed/],
    ['a fetch that hangs', { fetch: { code: null, timedOut: true } }, /git fetch origin main failed/],
  ])('refused on %s — wrangler deploy never runs', async (_n, over, re) => {
    const f = fakeRunner(baseRules(git(over)));
    const r = await runMain(['deploy', '--apply', '--config', configFile()], { runChild: f.run });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
    expect(f.calls.some((c) => / deploy( |$)/.test(c.line))).toBe(false);
  });

  test('the clean check leaves wrangler\'s own build directory out', async () => {
    const f = fakeRunner(baseRules([...git(), [/secret list/, NOT_FOUND], [/ deploy --dry-run$/, { stdout: '--dry-run: exiting now.\n' }]]));
    await runMain(['deploy', '--config', configFile()], { runChild: f.run });
    const st = f.calls.find((c) => /status --porcelain/.test(c.line));
    expect(st.args).toContain(':(exclude)cloudflare/front-door/.wrangler');
  });

  test('without --apply: a dry run only, GO naming --apply', async () => {
    const f = fakeRunner(baseRules([...git(), [/secret list/, NOT_FOUND], [/ deploy --dry-run$/, { stdout: 'Total Upload: 5 KiB\n--dry-run: exiting now.\n' }]]));
    const r = await runMain(['deploy', '--config', configFile()], { runChild: f.run });
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toMatch(/nothing uploaded.*Next: node scripts\/frontDoor\.js deploy --apply/);
    expect(f.calls.filter((c) => / deploy( |$)/.test(c.line)).map((c) => c.args.slice(4))).toEqual([['deploy', '--dry-run']]);
  });

  test('--apply: `wrangler deploy` with no other argument; GO only once the Worker is listed with no address', async () => {
    let listed = false;
    const f = fakeRunner(baseRules([...git(),
      [/secret list/, () => (listed ? { stdout: '[]\n' } : NOT_FOUND)],
      [/ deploy$/, () => { listed = true; return { stdout: `Uploaded yc-front-door\nhttps://dash.cloudflare.com/${ACCOUNT}/workers\nCurrent Version ID: x\n` }; }]]));
    const r = await runMain(['deploy', '--apply', '--config', configFile()], { runChild: f.run, request: apiOk(false) });
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toMatch(/deployed from abc1234 with no address and no route.*503.*Next: node scripts\/frontDoor\.js secret --apply/);
    expect(f.calls.filter((c) => / deploy( |$)/.test(c.line)).map((c) => c.args.slice(4))).toEqual([['deploy']]);
    expect(r.text).not.toContain(ACCOUNT);          // wrangler printed it; the filter caught it
    expect(r.text).not.toContain(TOKEN);
  });

  test('--apply: a workers.dev address after the deploy is a NO-GO', async () => {
    const f = fakeRunner(baseRules([...git(), [/secret list/, { stdout: '[]\n' }], [/ deploy$/, { stdout: 'Uploaded\n' }]]));
    const r = await runMain(['deploy', '--apply', '--config', configFile()], { runChild: f.run, request: apiOk(true) });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/workers\.dev or preview address/);
  });

  test('--apply: an unreadable workers.dev switch is a NO-GO, not a pass', async () => {
    const f = fakeRunner(baseRules([...git(), [/secret list/, { stdout: '[]\n' }], [/ deploy$/, { stdout: 'Uploaded\n' }]]));
    const r = await runMain(['deploy', '--apply', '--config', configFile()], { runChild: f.run, request: async () => { throw new Error('ECONNRESET'); } });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/workers\.dev switch could not be read/);
  });

  test('--apply: wrangler failing, hanging, or "succeeding" without a Worker — each a NO-GO', async () => {
    for (const [deployAnswer, listAfter, re] of [
      [{ code: 1, stderr: 'A request to the Cloudflare API failed. [code: 10000]\n' }, NOT_FOUND, /wrangler deploy failed \(exit 1/],
      [{ code: null, timedOut: true, ms: 180000 }, NOT_FOUND, /no answer within 180 s \(killed\)/],
      [{ stdout: 'Uploaded\n' }, NOT_FOUND, /does not list the Worker/],
    ]) {
      const f = fakeRunner(baseRules([...git(), [/secret list/, listAfter], [/ deploy$/, deployAnswer]]));
      const r = await runMain(['deploy', '--apply', '--config', configFile()], { runChild: f.run, request: apiOk(false) });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
    }
  });

  test('a wrangler.toml naming an account or a route would be refused (the patterns)', () => {
    // the file itself is pinned in tests/frontDoorWorker.test.js; here, what the script looks for
    const toml = fs.readFileSync(path.join(__dirname, '..', 'cloudflare', 'front-door', 'wrangler.toml'), 'utf8');
    expect(/^\s*account_id\s*=/m.test(toml)).toBe(false);
    expect(/^\s*(routes?|\[\[routes\]\])\s*=?/m.test(toml)).toBe(false);
    expect(/^\s*workers_dev\s*=\s*false\s*$/m.test(toml)).toBe(true);
    expect(/^\s*preview_urls\s*=\s*false\s*$/m.test(toml)).toBe(true);
    expect(/^\s*(routes?|\[\[routes\]\])\s*=?/m.test('routes = ["a/*"]')).toBe(true);
    expect(/^\s*(routes?|\[\[routes\]\])\s*=?/m.test('[[routes]]\npattern = "a/*"')).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('prove', () => {
  const HOST = 'firm.example-platform.test';
  const APP = 'https://app.example.test';
  const KEY = 'ycro_' + 'k'.repeat(22);                       // secret-scan: allow (a made-up key for the test)
  const MY_V4 = '198.51.100.7';
  const CF_V4 = '173.245.48.10';

  /** The origin, as the diagnostic contract describes it. `over` bends one fact; `over.host` / `over.kind` make the routed host another one (a public host). */
  function world(over = {}) {
    const seenBodies = [];
    const TARGET = over.host || HOST;
    let manageAsked = 0;
    let unsubAsked = 0;
    let themeAsked = 0;
    let assetAsked = 0;
    let brandingAsked = 0;
    const request = async (url, opts = {}) => {
      const u = new URL(url);
      const through = u.host === TARGET;
      const p = opts.rawPath != null ? opts.rawPath : u.pathname + u.search;
      const reply = (status, obj, headers = {}) => ({ status, headers, body: Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)) });
      if (u.host === 'api.cloudflare.com') {
        // Cloudflare's API, as the public host's key gate reads it: the zone (runMain's `zones`), the Worker's switch, the Custom Domains, the routes
        if (over.cfDown) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
        if (/\/subdomain$/.test(u.pathname)) return reply(200, { success: true, result: { enabled: false, previews_enabled: false } });
        if (/\/workers\/domains$/.test(u.pathname)) return over.cfDomainsReply ? reply(...over.cfDomainsReply) : reply(200, { success: true, result: over.cfDomains || [] });
        if (/\/workers\/routes$/.test(u.pathname)) return over.cfRoutesReply ? reply(...over.cfRoutesReply) : reply(200, { success: true, result: over.cfRoutes || (over.pubRoutes || (over.host && over.kind === 'public' && !over.portal && over.pubRoutes !== false) ? L.PUBLIC_ROUTE_PATHS.map((p) => ({ pattern: TARGET + p, script: 'yc-front-door' })) : [{ pattern: TARGET + '/*', script: 'yc-front-door' }]) });
        return reply(404, { success: false });
      }
      if (u.host === 'www.cloudflare.com') return reply(200, u.pathname === '/ips-v4' ? Array.from({ length: 12 }, (_, i) => `173.245.${48 + i}.0/24`).join('\n') : '2400:cb00::/32\n2606:4700::/32');
      if (over.unreachable && through) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
      if (over.uploadTimeout && opts.method === 'POST' && through) throw Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' });
      if (over.dnsDown && opts.method === 'POST') throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${u.host}`), { code: 'ENOTFOUND' });
      if (opts.family === 6 && !over.v6) throw Object.assign(new Error('no route'), { code: 'ENETUNREACH' });
      if (over.portal && !through && p === FD.PORTAL_ASSET) return reply(over.assetStatus || 200, 'portal()');
      if (over.portal && through && !p.startsWith(FD.DIAG)) {
        // a portal host, as routes/pageLanding.js answers it (the stand-in's copy of its allowlist, pinned to the source below); `over.bend` replaces one answer
        if (over.bend) { const b = over.bend(p, opts); if (b) return b; }
        if (p === '/p' && over.followed) return reply(200, '');
        const a = require('../scripts/front-door/stubCloudflareApi').portalHostAnswer(opts.method || 'GET', p, { publicHost: 'public.example.test' });
        if (a) return { status: a.status, headers: a.headers, body: Buffer.from(a.text) };
        if (p === FD.PORTAL_PAGE) return reply(200, '<!doctype html>', { 'content-type': 'text/html; charset=utf-8' });
        if (p === FD.PORTAL_ASSET) {
          const cache = over.assetCache ? over.assetCache[assetAsked++] : over.cache;
          return reply(over.assetStatus || 200, over.poison ? 'other bytes' : 'portal()', cache ? { 'cf-cache-status': cache } : {});
        }
        if (p === FD.PORTAL_BRANDING) {
          const i = brandingAsked++;
          const cache = over.brandingCache ? over.brandingCache[i] : over.cache;
          const cc = 'brandingCc' in over ? over.brandingCc : (over.brand == null ? 'public, max-age=300' : 'no-store');
          return reply(over.brandingStatus ? over.brandingStatus[i] : 200, { firm_name: 'x' }, { ...(cc ? { 'cache-control': cc } : {}), ...(cache ? { 'cf-cache-status': cache } : {}) });
        }
        return reply(404, 'the stand-in has no such portal path');
      }
      if (p === '/p') return reply(over.followed && through ? 200 : 302, '', over.followed && through ? {} : { location: 'https://public.example.test/p' });
      if (p === '/scripts.js') return reply(200, over.poison && through ? 'other bytes' : 'console.log(1)', through && over.cache ? { 'cf-cache-status': over.cache } : {});
      // the unsubscribe page for a token that does not exist, as the app answers it on a public host; over.unsubStatus /
      // unsubCache are per ask, over.unsubSite = the brand's own site answers (no route): no noindex, no no-store
      if (p === FD.PUBLIC_UNSUB_DEAD && through) {
        const i = unsubAsked++;
        const cache = over.unsubCache ? over.unsubCache[i] : null;
        const own = over.unsubSite ? {} : { ...(over.unsubNoRobots ? {} : { 'x-robots-tag': 'noindex, nofollow' }), ...(over.unsubNoStore ? {} : { 'cache-control': 'no-store' }) };
        if (over.unsubThrows) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        const bare = over.unsubSite || (over.unsubSecondBare && i === 1);
        return reply(over.unsubStatus ? over.unsubStatus[i] : (over.unsubSite ? 404 : 200), over.unsubNoMark ? '<html><title>Home</title></html>' : '<html><title>Email preferences</title></html>', { ...(bare ? {} : own), ...(cache ? { 'cf-cache-status': cache } : {}) });
      }
      // the routed static file of a public host, as express.static answers public/theme.css; over.themeStatus / themeCache /
      // themeType are per ask, over.themeSite = the brand's own site answers (no route): its HTML 404
      if (p === FD.PUBLIC_ASSET && through && TARGET === 'public.example.test') {
        const i = themeAsked++;
        if (over.themeThrows) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        const cache = over.themeCache ? over.themeCache[i] : null;
        const type = over.themeSite ? 'text/html; charset=utf-8' : (over.themeType ? over.themeType[i] : 'text/css; charset=UTF-8');
        return reply(over.themeStatus ? over.themeStatus[i] : (over.themeSite ? 404 : 200), over.themeSite ? '<html>Page Not Found</html>' : ':root{--x:1}', { ...(type ? { 'content-type': type } : {}), ...(cache ? { 'cf-cache-status': cache } : {}) });
      }
      if (p === '/api/manage-config' && through) {
        const i = manageAsked++;
        const cache = Array.isArray(over.manageCache) ? over.manageCache[i] : over.cache;
        return reply(over.manageStatus ? over.manageStatus[i] : 200, { firm: TARGET }, cache ? { 'cf-cache-status': cache } : {});
      }
      if (!p.startsWith('/api/readonly/front-door')) return reply(404, 'not found');
      const key = (opts.headers || {})['x-readonly-api-key'];
      if (over.keylessThrows && through && !key) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      if (over.keylessStatus && through && !key && opts.method !== 'POST') return reply(over.keylessStatus, 'the brand\'s own site');
      if (over.status && through && (key || (!over.host && ![401, 403].includes(over.status)))) return reply(over.status, { error: 'x' });
      // no key: the app's key gate as the app answers it (lib/auth.readonly.js + the route's guard); through the host it came through Cloudflare
      if (!key) {
        const a = { status: 401, headers: { 'cache-control': 'no-store, no-transform', ...(through ? { 'cf-ray': '8f00stub-DTW' } : {}) }, body: Buffer.from(JSON.stringify({ error: FD.APP_NO_KEY_ERROR })) };
        return through && over.keyless ? (over.keyless(a, opts) || a) : a;
      }
      if (key !== KEY) return reply(401, { error: 'Invalid readonly API key' }, { 'cache-control': 'no-store, no-transform' });
      let body = null;
      if (opts.method === 'POST') {
        let buf = opts.body;
        if (buf && buf.stream) { const cs = []; for await (const c of buf.stream) cs.push(c); buf = Buffer.concat(cs); }
        seenBodies.push({ through, type: (opts.headers || {})['content-type'], chunked: !Buffer.isBuffer(opts.body), bytes: buf.length });
        body = { bytes: over.truncate && through ? buf.length - 1 : buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
        if (over.note && through) body = { ...body, note: over.note };      // the bytes can be whole and still not have streamed
      }
      const j = {
        ok: true, commit: 'c'.repeat(40), mode: 'accept', from_front_door: through, host: through ? TARGET : u.host, host_kind: through && over.kind ? over.kind : 'app',
        tenant: { id: 1, slug: '4lsg' },
        client_ip: MY_V4, req_ip: through ? CF_V4 : MY_V4, socket: { address: '169.254.1.1', loopback: false },
        seen: {
          method: opts.method || 'GET', path: p, host_header: 'svc-abc123-ue.a.run.app', x_original_host: through ? TARGET : null, x_forwarded_host: null,
          x_yc_client_ip: through ? MY_V4 : null, cf_connecting_ip: null, x_forwarded_for: through ? [MY_V4, CF_V4] : [MY_V4], x_forwarded_proto: 'https',
          cf_worker: through ? 'example-platform.test' : null, cf_ray_present: through, content_length: Buffer.isBuffer(opts.body) ? String(opts.body.length) : null,
          transfer_encoding: opts.body && opts.body.stream ? 'chunked' : null, content_type: (opts.headers || {})['content-type'] || null, secret_header_present: false,
        },
        body,
      };
      if (through && over.j) over.j(j);
      if (!through && over.direct) over.direct(j);
      return reply(200, j, through ? { 'cf-ray': 'x' } : {});
    };
    return { request, seenBodies };
  }
  const UP = 200000;                                           // the proof body in these tests; the default is pinned below, unsent
  const DB = { appUrl: APP, hosts: [{ hostname: HOST }, { hostname: 'public.example.test', role: 'public', brand_id: 7 }, { hostname: 'off.example-platform.test', status: 'off' }] };
  const prove = (over, env = { YC_SESSION_KEY: KEY }, argv = ['prove', '--host', HOST], deps = {}) => {
    const w = world(over);
    const calls = [];
    // each call as it went out; for one WITHOUT a key, `gate` says whether its answer was the app's key gate (FD.notOurKeyGate)
    const request = async (url, opts) => {
      const c = { url, family: (opts || {}).family || null, key: ((opts || {}).headers || {})['x-readonly-api-key'] || null, path: (opts || {}).rawPath != null ? opts.rawPath : new URL(url).pathname, gate: false };
      calls.push(c);
      const res = await w.request(url, opts);
      c.gate = !c.key && (opts || {}).method !== 'POST' && FD.notOurKeyGate(res) === null;
      return res;
    };
    const conn = fakeConn(over && over.db ? over.db : DB);
    return runMain([...argv, '--config', configFile()], { runChild: fakeRunner(baseRules()).run, request, env, uploadBytes: UP, connect: async () => conn, ...deps }).then((r) => ({ ...r, w, calls, conn }));
  };

  test('everything as the contract says → GO; the uploads are typed as the proof type, one with a length and one chunked', async () => {
    const r = await prove();
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toMatch(/every proof passed through firm\.example-platform\.test/);
    const ups = r.w.seenBodies.filter((b) => b.through && b.type === FD.PROOF_TYPE);
    expect(FD.PROOF_TYPE).toBe('application/vnd.yisracase.proof');
    expect(ups.map((b) => [b.chunked, b.bytes])).toEqual([[false, UP], [true, UP]]);
    expect(r.text).toMatch(/IPv6: .* untested/);
    expect(r.text).toMatch(/a refused 200000-byte POST \(no key\) through the Worker: the client received 401/);
    expect(r.text).toMatch(/a refused 200000-byte POST \(no key\) direct: the client received 401/);
    expect(r.text).toMatch(/NOT testable with one routed host/);
  });

  test('proofs that failed on this machine\'s network say so in the verdict (2026-12-08); a timeout or a wrong answer does not', async () => {
    let r = await prove({ dnsDown: true });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ upload with content-length: getaddrinfo ENOTFOUND/);
    expect(r.verdicts[0]).toMatch(/proof\(s\) failed through .*Every one was THIS MACHINE'S NETWORK failing.*run prove again before touching the route/);
    // with a failure that IS the host's answer beside them, the verdict does not say "before touching the route"
    r = await prove({ dnsDown: true, j: (j) => { j.from_front_door = false; } });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/\d of the failures were this machine's network.*the others are answers from the host and stand\.$/);
    expect(r.verdicts[0]).not.toMatch(/before touching the route/);
    for (const over of [{ cache: 'HIT' }, { uploadTimeout: true }]) {   // a timeout may be the host's: no hint
      r = await prove(over);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/proof\(s\) failed through \S+: [a-z ,()-]+\.$/);
      expect(r.verdicts[0]).not.toMatch(/this machine/i);
    }
  });

  test('the proof body is 20 MB unless a test says otherwise', () => {
    expect(FD.UPLOAD_BYTES).toBe(20 * 1024 * 1024);
    expect(FD.makeContext(FD.parseArgs(['prove', '--direct']), { env: {} }).uploadBytes).toBe(20 * 1024 * 1024);
    expect(FD.makeContext(FD.parseArgs(['prove', '--direct']), { env: {}, uploadBytes: 7 }).uploadBytes).toBe(7);
  });

  // ── where the session key may go ────────────────────────────────────────────
  test('the session key goes to the host and to the app, and to nothing else', async () => {
    const r = await prove();
    const keyed = [...new Set(r.calls.filter((c) => c.key).map((c) => new URL(c.url).host))].sort();
    expect(keyed).toEqual(['app.example.test', HOST].sort());
    expect(r.calls.filter((c) => new URL(c.url).host === 'www.cloudflare.com').every((c) => c.key === null)).toBe(true);
  });

  test.each([
    ['a typo of the host', 'frim.example-platform.test'],
    ['a look-alike domain', 'firm.example-platform.test.evil.test'],
    ['a host that is in no row', 'other.example-platform.test'],
    ['a row that is off', 'off.example-platform.test'],
    ['the origin\'s own run.app name', 'svc-abc123-ue.a.run.app'],
  ])('--host %s: refused, and NO request of any kind was made', async (_n, host) => {
    const r = await prove({}, { YC_SESSION_KEY: KEY }, ['prove', '--host', host]);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/not an active row of the hosts table, nor the app's own host.*Nothing was sent/);
    expect(r.calls).toEqual([]);
  });

  test('an active PUBLIC row and the app\'s own host are hosts this database names: not refused as unknown (a public row then has its own gate before the key — below)', async () => {
    for (const host of ['public.example.test', 'app.example.test']) {
      const r = await prove({}, { YC_SESSION_KEY: KEY }, ['prove', '--host', host], { runChild: fakeRunner(baseRules()).run });
      expect(r.verdicts[0]).not.toMatch(/not an active row of the hosts table/);
      expect(r.calls.length).toBeGreaterThan(0);
      expect([...new Set(r.calls.filter((c) => c.key).map((c) => new URL(c.url).host))].every((h) => [host, 'app.example.test'].includes(h))).toBe(true);
    }
  });

  test.each([
    ['another host', 'https://app.elsewhere.test'],
    ['the same host over http', 'http://app.example.test'],
    ['the same host on another port', 'https://app.example.test:8443'],
    ['not a URL', 'app.example.test'],
  ])('--app-url %s is not the app_url row: refused, NO request — for --host and for --direct', async (_n, url) => {
    for (const argv of [['prove', '--host', HOST], ['prove', '--direct']]) {
      const r = await prove({}, { YC_SESSION_KEY: KEY }, [...argv, '--app-url', url]);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/--app-url is not the app this database names.*nothing was sent there/);
      expect(r.calls).toEqual([]);
    }
  });

  test('--app-url that repeats the row is accepted; an empty or http app_url row is refused with no request', async () => {
    expectOneVerdict(await prove({}, { YC_SESSION_KEY: KEY }, ['prove', '--direct', '--app-url', APP + '/']), true);
    for (const appUrl of [null, '', 'http://app.example.test']) {
      const r = await prove({ db: { ...DB, appUrl } }, { YC_SESSION_KEY: KEY }, ['prove', '--direct']);
      expectOneVerdict(r, false);
      expect(r.calls).toEqual([]);
    }
  });

  test('a rehearsal sends the key to this machine only: any other FRONT_DOOR_STUB_* target is refused with no request', async () => {
    const stubEnv = { YC_SESSION_KEY: KEY, FRONT_DOOR_STUB: '1', CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9/client/v4', FRONT_DOOR_TEST_DB_URL: 'mysql://root@127.0.0.1:3379/yc_frontdoor_test' };
    for (const [extra, re] of [
      [{ FRONT_DOOR_STUB_APP_URL: 'https://app.example.test', FRONT_DOOR_STUB_HOST_URL: 'http://127.0.0.1:9' }, /FRONT_DOOR_STUB_APP_URL must be http on 127\.0\.0\.1 or localhost/],
      [{ FRONT_DOOR_STUB_APP_URL: 'http://localhost:9', FRONT_DOOR_STUB_HOST_URL: 'https://firm.example-platform.test' }, /FRONT_DOOR_STUB_HOST_URL must be http on 127\.0\.0\.1 or localhost/],
      [{ FRONT_DOOR_STUB_APP_URL: 'http://localhost:9' }, /FRONT_DOOR_STUB_HOST_URL must be http/],
      [{ FRONT_DOOR_STUB_APP_URL: 'http://127.0.0.1.evil.test:9', FRONT_DOOR_STUB_HOST_URL: 'http://127.0.0.1:9' }, /FRONT_DOOR_STUB_APP_URL must be http/],
    ]) {
      const r = await prove({}, { ...stubEnv, ...extra });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      expect(r.calls).toEqual([]);
    }
  });

  test('the command line has no way around it: no flag names a database, a host list or a second target', () => {
    for (const flag of ['--allow-any-host', '--no-host-check', '--db', '--hosts', '--force', '--via']) {
      expect(() => FD.parseArgs(['prove', '--host', HOST, flag, 'x'])).toThrow(/unknown argument/);
    }
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'frontDoor.js'), 'utf8');
    expect(src).toMatch(/main\(process\.argv\.slice\(2\)\)\.then/);        // the CLI passes no deps: the seams a test uses are out of its reach
  });

  test('nothing the run prints holds the session key, an address or the origin host', async () => {
    const r = await prove();
    expect(r.text).not.toContain(KEY);
    expect(r.text).not.toContain(MY_V4);
    expect(r.text).not.toContain(CF_V4);
    expect(r.text).not.toContain('run.app');
  }, 30000);

  test.each([
    ['the mode is off', { j: (j) => { j.mode = 'off'; } }, /mode/],
    ['the origin does not recognise the Worker', { j: (j) => { j.from_front_door = false; } }, /from_front_door/],
    ['the origin sees another host', { j: (j) => { j.host = 'svc.run.app'; } }, /host/],
    ['the host is not an app host', { j: (j) => { j.host_kind = 'unknown'; } }, /host_kind/],
    ['the secret header reached the route', { j: (j) => { j.seen.secret_header_present = true; } }, /secret_header_present/],
    ['no cf-worker header', { j: (j) => { j.seen.cf_worker = null; } }, /cf_worker/],
    ['x-original-host is not the host', { j: (j) => { j.seen.x_original_host = 'evil.test'; } }, /x_original_host/],
    ['the origin received the visitor\'s Host', { j: (j) => { j.seen.host_header = HOST; } }, /host_header/],
    // the direct path agrees, so ONLY the range check can catch it
    ['the client address is Cloudflare\'s', { j: (j) => { j.client_ip = CF_V4; j.seen.x_yc_client_ip = CF_V4; }, direct: (j) => { j.client_ip = CF_V4; } }, /client_ip IPv4/],
    ['the client address is private', { j: (j) => { j.client_ip = '10.0.0.5'; j.seen.x_yc_client_ip = '10.0.0.5'; } }, /client_ip IPv4/],
    ['the client address is not x-yc-client-ip', { j: (j) => { j.seen.x_yc_client_ip = '198.51.100.99'; } }, /client_ip IPv4/],
    ['the two paths report different addresses of one family', { direct: (j) => { j.client_ip = '198.51.100.200'; } }, /client_ip IPv4/],
    ['an upload arrives short', { truncate: true }, /upload with content-length, upload streamed/],
    ['the body was buffered upstream', { note: 'buffered upstream' }, /upload with content-length, upload streamed/],
    ['the body was parsed upstream', { note: 'parsed upstream' }, /upload/],
    ['Cloudflare\'s cache answered (HIT)', { cache: 'HIT' }, /cache/],
    ['Cloudflare\'s cache is in the path (MISS)', { cache: 'MISS' }, /cache/],
    ['the .js differs from the direct answer', { poison: true }, /cache/],
    ['the Worker followed the redirect', { followed: true }, /redirect/],
  ])('NO-GO when %s, naming the proof', async (_n, over, re) => {
    const r = await prove(over);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/proof\(s\) failed through/);
    expect(r.verdicts[0].split('failed through')[1]).toMatch(re);
  }, 30000);

  test.each([['BYPASS'], ['DYNAMIC']])('cf-cache-status %s passes', async (cache) => {
    const r = await prove({ cache });
    expectOneVerdict(r, true);
  }, 30000);

  test.each([
    [522, /no Worker route yet/], [503, /lacks a secret/], [404, /diagnostic route is not live/],
    [401, /not a live session key/], [403, /lacks the sql\.ro scope/],
  ])('the host answering %i is a NO-GO that says why', async (status, re) => {
    const r = await prove({ status });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
  });

  test('no session key: refused before any request; the key is never an argument', async () => {
    const r = await prove({}, {});
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/YC_SESSION_KEY/);
    expect(r.calls).toEqual([]);
    expect(() => FD.parseArgs(['prove', '--host', HOST, '--key', 'x'])).toThrow(/unknown argument/);
  });

  test('an error that quotes the session key back does not get it printed', async () => {
    const lines = [];
    const r = await FD.main(['prove', '--host', HOST, '--config', configFile()], {
      write: (s) => lines.push(s), sleep: async () => {}, env: { YC_SESSION_KEY: KEY }, runChild: fakeRunner(baseRules()).run, connect: async () => fakeConn(DB), uploadBytes: UP,
      // Cloudflare's lists show the whole hostname as the Worker's; the keyless question is answered as the app's key gate (IPv4; no road over IPv6); the first request with the key throws
      request: withZones(async (_u, opts = {}) => {
        if (new URL(_u).host === 'api.cloudflare.com') return world().request(_u, opts);
        const k = (opts.headers || {})['x-readonly-api-key'];
        if (k) throw new Error(`Invalid character in header content ["x-readonly-api-key"]: ${k}`);
        if (opts.family === 6) throw Object.assign(new Error('no route'), { code: 'ENETUNREACH' });
        return { status: 401, headers: { 'cf-ray': 'x', 'cache-control': 'no-store, no-transform' }, body: Buffer.from(JSON.stringify({ error: FD.APP_NO_KEY_ERROR })) };
      }),
    });
    expect(r.ok).toBe(false);
    expect(lines.join('\n')).toMatch(/did not answer \(Invalid character in header content/);
    expect(lines.join('\n')).not.toContain(KEY);
  });

  test('an unreachable host is a NO-GO', async () => {
    const r = await prove({ unreachable: true });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/^NO-GO — over IPv4, firm\.example-platform\.test\/api\/readonly\/front-door asked without a key ended in ETIMEDOUT — not a missing network, so whatever is there is not shown to be the app\. No request carrying the session key was sent\.$/);
    expect(r.calls.filter((c) => c.key)).toEqual([]);
  });

  // ── the tenant the origin entered the request as (tenancy T8c) ──
  describe('the tenant the origin entered the request as: a line without --tenant, a proof with it', () => {
    test('no --tenant: the tenant is said, and is no proof', async () => {
      const r = await prove();
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/· the origin entered the request as tenant 1 \(4lsg\) — give --tenant <slug> to make that a proof/);
      expect(r.text).not.toMatch(/✓ the origin entered the request as/);
    });

    test('--tenant <the slug the origin names>: a ✓, GO', async () => {
      const r = await prove({}, undefined, ['prove', '--host', HOST, '--tenant', '4lsg']);
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/✓ the origin entered the request as tenant 1 \(4lsg\)/);
    });

    test.each([
      ['another tenant\'s slug', (j) => { j.tenant = { id: 2, slug: 'firm-two' }; }, /✗ tenant: the origin entered the request as tenant 2 \(firm-two\), not as "4lsg"/],
      ['no tenant', (j) => { j.tenant = null; }, /✗ tenant: the origin entered the request as no tenant \(the answer names none\), not as "4lsg"/],
      ['an answer from before the field existed', (j) => { delete j.tenant; }, /✗ tenant: the origin entered the request as no tenant/],
      ['a slug that is no string', (j) => { j.tenant = { id: 1, slug: ['4lsg'] }; }, /✗ tenant: the origin entered the request as no tenant/],
      ['an id that is no number', (j) => { j.tenant = { id: '1', slug: '4lsg' }; }, /✗ tenant: the origin entered the request as no tenant/],
    ])('--tenant 4lsg and the origin names %s: a ✗ and a NO-GO', async (_n, bend, re) => {
      const r = await prove({ j: bend }, undefined, ['prove', '--host', HOST, '--tenant', '4lsg']);
      expectOneVerdict(r, false);
      expect(r.text).toMatch(re);
      expect(r.verdicts[0]).toMatch(/tenant/);
    });

    test('--tenant belongs to prove --host, and is a slug', () => {
      expect(FD.parseArgs(['prove', '--host', HOST, '--tenant', 'firm-two']).tenant).toBe('firm-two');
      expect(FD.parseArgs(['prove', '--host', HOST]).tenant).toBe(null);
      expect(() => FD.parseArgs(['prove', '--direct', '--tenant', '4lsg'])).toThrow(/--tenant belongs to prove --host/);
      expect(() => FD.parseArgs(['check', '--host', HOST, '--tenant', '4lsg'])).toThrow(/--tenant belongs to prove --host/);
      for (const bad of ['4LSG', 'a b', '-x', 'a_b', 'x'.repeat(64)]) expect(() => FD.parseArgs(['prove', '--host', HOST, '--tenant', bad])).toThrow(/--tenant is a tenant's slug/);
      expect(() => FD.parseArgs(['prove', '--host', HOST, '--tenant'])).toThrow(/--tenant needs a value/);
    });
  });

  // ── an app host: the keyless question first, then the key only over a family that passed ──
  describe('an app host is asked without the key before anything carries it', () => {
    const hostCalls = (r) => r.calls.filter((c) => new URL(c.url).host === HOST);
    const noKeySent = (r) => {
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/No request carrying the session key was sent\.$/);
      expect(r.calls.filter((c) => c.key)).toEqual([]);
      expect(r.w.seenBodies).toEqual([]);
      expect(r.text).not.toContain(KEY);
    };

    test('GO: the question goes out over IPv4 and IPv6 before the first request with the key; every keyed request to the host names a family that passed; Cloudflare\'s lists are read before the host is asked anything', async () => {
      const r = await prove();
      expectOneVerdict(r, true);
      const first = r.calls.findIndex((c) => c.key);
      const before = r.calls.slice(0, first);
      const isCf = (c) => new URL(c.url).host === 'api.cloudflare.com';
      expect(before.filter((c) => !isCf(c)).map((c) => [new URL(c.url).host, c.family, c.key, c.path, c.gate])).toEqual([[HOST, 4, null, FD.DIAG, true], [HOST, 6, null, FD.DIAG, false]]);
      // the route list and the Custom Domain list, both, and before the first request to the host
      const firstHost = before.findIndex((c) => new URL(c.url).host === HOST);
      for (const re of [/\/workers\/routes$/, /\/workers\/domains$/]) expect(before.slice(0, firstHost).filter((c) => isCf(c) && re.test(new URL(c.url).pathname))).toHaveLength(1);
      expect(before.slice(firstHost).some(isCf)).toBe(false);
      const keyed = hostCalls(r).filter((c) => c.key);
      expect(keyed.length).toBeGreaterThan(5);
      expect(keyed.every((c) => c.family === 4 && c.key === KEY)).toBe(true);
      expect(r.text).toMatch(/· IPv6: firm\.example-platform\.test not reachable over it from this machine \(ENETUNREACH\) — untested/);
      expect(r.text).toMatch(/^ {2}✓ firm\.example-platform\.test\/\* → yc-front-door \(the whole hostname\), and without a key \/api\/readonly\/front-door answers 401 \(the app's key gate, through Cloudflare\) over IPv4: the session key may go there, over IPv4 only$/m);
      expect(r.text).not.toMatch(/refused to send the session key/);
      // the direct path is the app's own URL (the app_url row): it is not the target, and its requests name what they like
      expect(r.calls.filter((c) => new URL(c.url).host === 'app.example.test' && c.key).length).toBeGreaterThan(0);
    }, 30000);


    // ── Cloudflare's lists first: the WHOLE hostname goes to the Worker, or nothing is asked of the host at all ──
    const ALL_FORMS = [FD.DIAG, `${FD.DIAG}?x=%2F`, `${FD.DIAG}?a=1&a=2&b=%20x`, `/${FD.DIAG}`, '/api/readonly/a/../front-door', `${FD.DIAG}/%2e%2e/front-door`, '/api/readonly/%66ront-door'];
    const OURS = (...paths) => paths.map((p) => ({ pattern: HOST + p, script: 'yc-front-door' }));
    const zoneAs = (over) => (url) => {
      const q = new URL(url).searchParams;
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result: [{ id: '0f'.repeat(16), name: q.get('name'), status: 'active', plan: { name: 'Free Website' }, account: { id: ACCOUNT }, ...over }] })) };
    };
    const nothingAsked = (r) => {
      noKeySent(r);
      expect(hostCalls(r)).toEqual([]);                          // not the keyless question, and none of the path forms
      for (const p of ALL_FORMS) expect([p, r.calls.some((c) => c.path === p)]).toEqual([p, false]);
    };
    test.each([
      ['only path routes: the diagnostic path and /api/* (the DNS record may name any server for the rest)', { cfRoutes: OURS('/api/readonly/front-door*', '/api/*') }, /^NO-GO — the whole hostname firm\.example-platform\.test is not shown to go to yc-front-door: it has no Custom Domain naming the Worker and no route firm\.example-platform\.test\/\* does \(only firm\.example-platform\.test\/api\/readonly\/front-door\*, firm\.example-platform\.test\/api\/\*\) — whatever the hostname's DNS record names would answer\. Add one \(runbook step 7\)\. No request carrying the session key was sent\.$/],
      ['only the diagnostic path is routed', { cfRoutes: OURS('/api/readonly/front-door*') }, /the whole hostname \S+ is not shown to go to yc-front-door/],
      ['every path route of a public host', { pubRoutes: true }, /the whole hostname \S+ is not shown/],
      ['<host>/* for http only', { cfRoutes: [{ pattern: `http://${HOST}/*`, script: 'yc-front-door' }] }, /the whole hostname \S+ is not shown/],
      ['no route and no Custom Domain', { cfRoutes: [] }, /is not shown to go to yc-front-door: it has no Custom Domain naming the Worker and no route firm\.example-platform\.test\/\* does — whatever/],
      ['a Custom Domain of another HOST names our Worker', { cfRoutes: [], cfDomains: [{ hostname: 'x' + HOST, service: 'yc-front-door' }] }, /the whole hostname \S+ is not shown/],
      ['ours whole, and a path route of the host names another Worker', { cfRoutes: [...OURS('/*'), { pattern: `${HOST}/assets/*`, script: 'older-worker' }] }, /^NO-GO — a route of the zone that does not name yc-front-door might take requests for firm\.example-platform\.test: firm\.example-platform\.test\/assets\/\* → older-worker — whatever is behind it would answer them, and it is not known to lose to a route of ours\. Repoint or delete it \(runbook step 7\)\. No request/],
      ['ours whole, and a path route of the host names NO Worker', { cfRoutes: [...OURS('/*'), { pattern: `${HOST}/api/readonly/*`, script: null }] }, /might take requests for \S+: \S+\/api\/readonly\/\* → \(no Worker\) —/],
      ['<host>/* names another Worker, and the diagnostic path ours', { cfRoutes: [{ pattern: `${HOST}/*`, script: 'older-worker' }, ...OURS('/api/readonly/front-door*')] }, /might take requests for \S+: firm\.example-platform\.test\/\* → older-worker —/],
      ['a Custom Domain is ours, and a wildcard-host /* names another Worker (a route runs before a Custom Domain)', { cfRoutes: [{ pattern: '*.example-platform.test/*', script: 'other' }], cfDomains: [{ hostname: HOST, service: 'yc-front-door' }] }, /might take requests for \S+: \*\.example-platform\.test\/\* → other —/],
      ['the host is a Custom Domain of another Worker, ours routed', { cfDomains: [{ hostname: HOST, service: 'other' }] }, /^NO-GO — firm\.example-platform\.test is a Custom Domain of another Worker: firm\.example-platform\.test → other — the key would go to it\. Remove that Custom Domain \(runbook step 7\)\. No request/],
      ['Cloudflare refuses the route list', { cfRoutesReply: [403, { success: false }] }, /^NO-GO — the Worker routes of firm\.example-platform\.test could not be read \(routes of example-platform\.test unread \(HTTP 403\)\) — that the hostname goes to yc-front-door and to no other Worker was not shown\. No request/],
      ['Cloudflare refuses the Custom Domain list', { cfDomainsReply: [403, { success: false }] }, /^NO-GO — the Custom Domains of firm\.example-platform\.test could not be read \(custom domains of example-platform\.test unread \(HTTP 403\)\) — that no other Worker is the origin of the hostname was not shown\. No request/],
      ['Cloudflare\'s API does not answer', { cfDown: true }, /could not be read/],
    ])('NOTHING is asked of the host — no keyless question, none of the path forms, no key anywhere — when %s', async (_n, over, re) => {
      const r = await prove(over);
      nothingAsked(r);
      expect(r.verdicts[0]).toMatch(re);
    });

    test.each([
      ['pending', { status: 'pending' }, /^NO-GO — the Worker routes of firm\.example-platform\.test could not be read \(zone example-platform\.test is "pending" at Cloudflare, not active — its routes do nothing, so nothing of it counts as read\) — that the hostname goes/],
      ['moved', { status: 'moved' }, /is "moved" at Cloudflare, not active/],
      ['of no stated status', { status: undefined }, /is "undefined" at Cloudflare, not active/],
      ['another zone by name', { name: 'example-platform.test.evil.test' }, /could not be read \(zone example-platform\.test unread \(Cloudflare answered with another zone's name\)\)/],
    ])('a zone that is %s is a zone whose routes were NOT READ: nothing is asked of an app host', async (_n, zone, re) => {
      const r = await prove({}, { YC_SESSION_KEY: KEY }, ['prove', '--host', HOST], { zones: zoneAs(zone) });
      nothingAsked(r);
      expect(r.verdicts[0]).toMatch(re);
      expect(r.calls.some((c) => /\/workers\/(routes|domains)/.test(c.url))).toBe(false);          // a list of such a zone is not even fetched
    });

    test('a Custom Domain naming our Worker, with no route at all, is the whole hostname: GO; and with our exact <host>/* a less specific wildcard to another Worker is a ! and no refusal', async () => {
      let r = await prove({ cfRoutes: [], cfDomains: [{ hostname: HOST, service: 'yc-front-door' }] });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/^ {2}✓ the Custom Domain firm\.example-platform\.test → yc-front-door \(the whole hostname\), and without a key/m);
      r = await prove({ cfRoutes: [...OURS('/*'), { pattern: '*.example-platform.test/*', script: 'other' }] });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/^ {2}! less specific route covering firm\.example-platform\.test: \*\.example-platform\.test\/\* → other — not yc-front-door; firm\.example-platform\.test\/\* → yc-front-door is the more specific pattern and wins for this host$/m);
    });

    // ── the row's role, read as the app reads it ──
    test.each([['App'], ['APP  '], ['app ']])('an app row whose role is written %j is an app host, as it is to the app: all six forms go', async (role) => {
      const r = await prove({ db: { appUrl: APP, hosts: [{ hostname: HOST, role }] } });
      expectOneVerdict(r, true);
      expect([...new Set(hostCalls(r).filter((c) => c.key).map((c) => c.path))].sort()).toEqual([...ALL_FORMS].sort());
    });

    test.each([['staff'], [' public'], ['public-site'], ['pub lic'], ['app\tx']])('a row whose role is %j is no kind this script knows: a NO-GO naming the row, and not one request to anything', async (role) => {
      const r = await prove({ db: { appUrl: APP, hosts: [{ hostname: HOST, role }] } });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/^NO-GO — the hosts row of firm\.example-platform\.test \(id 1\) has role '.*' — not app, public or portal: the app serves no such host and this script will not guess what it is\. Correct the row\. Nothing was sent/);
      expect(r.calls).toEqual([]);
      expect(r.text).not.toContain(KEY);
    });

    // ── the app's own host is the app_url ORIGIN, not its name ──
    test('an app_url on another PORT of the same name is not "the app\'s own host": the row is looked up and the host is gated', async () => {
      const db = { appUrl: `https://${HOST}:8443`, hosts: [{ hostname: HOST }] };
      const r = await prove({ db });
      expect(r.conn.calls.some((q) => /FROM hosts/.test(q))).toBe(true);
      const firstKeyedToHost = r.calls.findIndex((c) => c.key && new URL(c.url).host === HOST);
      const before = r.calls.slice(0, firstKeyedToHost < 0 ? r.calls.length : firstKeyedToHost);
      expect(before.some((c) => /\/workers\/routes$/.test(new URL(c.url).pathname))).toBe(true);
      expect(before.some((c) => new URL(c.url).host === HOST && !c.key && c.path === FD.DIAG && c.gate)).toBe(true);
      // and with the lists against it, nothing reaches the host
      nothingAsked(await prove({ db, cfRoutes: OURS('/api/*') }));
    });
    test.each([['', false], [':443', false], [':8443', true]])('app_url https://<host>%s: looked up = %s (the default port is the same origin)', async (port, looked) => {
      const r = await prove({ db: { appUrl: `https://${HOST}${port}`, hosts: [{ hostname: HOST }] } });
      expect(r.conn.calls.some((q) => /FROM hosts/.test(q))).toBe(looked);
      expect(r.calls.some((c) => new URL(c.url).host === 'api.cloudflare.com')).toBe(looked);
    });
    test('the own-host shortcut never hands the keyed kind to a name whose row holds a custom hostname id: a public row is a CLIENT hostname, any other role a Stop — the key goes nowhere', async () => {
      // app_url names the host, so the shortcut would have answered "the app's own host" without reading a row
      const target = (role) => FD.proveTarget({ stub: false, env: {}, appUrl: async () => `https://${HOST}`, db: async () => fakeConn({ appUrl: `https://${HOST}`, hosts: [{ hostname: HOST, role, brand_id: 7 }], client: { [HOST]: 'c'.repeat(36) } }) }, HOST);
      expect(await target('public')).toMatchObject({ kind: 'client', via: `https://${HOST}` });
      expect((await target('public')).own).toBeUndefined();
      for (const [role, said] of [['app', 'not public'], ['portal', 'with no adoption mark']]) {
        await expect(target(role)).rejects.toThrow(new RegExp(`^the hosts row of ${HOST.replace(/\./g, '\\.')} \\(id 1\\) holds a custom hostname id and its role is '${role}', ${said} — .* Nothing was sent$`));
      }
      // a PORTAL row that carries the id AND the adoption mark is a portal host attached as a custom hostname: the
      // keyless kind too, never the app's own host — and an app row with the mark is still a Stop
      const marked = (role) => FD.proveTarget({ stub: false, env: {}, appUrl: async () => `https://${HOST}`, db: async () => fakeConn({ appUrl: `https://${HOST}`, hosts: [{ hostname: HOST, role, brand_id: 7 }], client: { [HOST]: 'c'.repeat(36) }, adopted: [HOST] }) }, HOST);
      expect(await marked('portal')).toEqual({ app: `https://${HOST}`, via: `https://${HOST}`, kind: 'client', brand: 7, firm: false, redirect: false, primary: null, portalClient: true });
      await expect(marked('app')).rejects.toThrow(/its role is 'app', not public — a state no stage of this script writes/);
      // …and on a table that has no adoption mark yet a portal row with an id is not guessed at: the migration is named
      await expect(FD.proveTarget({ stub: false, env: {}, appUrl: async () => `https://${HOST}`, db: async () => fakeConn({ appUrl: `https://${HOST}`, hosts: [{ hostname: HOST, role: 'portal' }], client: { [HOST]: 'c'.repeat(36) }, mark: false }) }, HOST)).rejects.toThrow(/hosts has no column `cf_adopted_at` — .*hostsS5eAdoptedAt\.js.* Nothing was sent$/);
      // …and without an id the shortcut is what it was: no row is read
      const conn = fakeConn({ appUrl: `https://${HOST}`, hosts: [{ hostname: HOST, role: 'public' }], client: {} });
      expect(await FD.proveTarget({ stub: false, env: {}, appUrl: async () => `https://${HOST}`, db: async () => conn }, HOST)).toEqual({ app: `https://${HOST}`, via: `https://${HOST}`, kind: 'app', own: true });
      expect(conn.calls.some((q) => /FROM hosts ORDER BY/.test(q))).toBe(false);
    });

    test('both families pass: each family\'s client-address proof goes over its own, the rest over the first', async () => {
      const r = await prove({ v6: true });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/over IPv4 and IPv6: the session key may go there, over IPv4 and IPv6 only$/m);
      const keyed = hostCalls(r).filter((c) => c.key);
      expect(keyed.filter((c) => c.family === 6)).toHaveLength(1);
      expect(keyed.every((c) => c.family === 4 || c.family === 6)).toBe(true);
    }, 30000);

    test('no road over IPv4: everything with the key goes over IPv6', async () => {
      const r = await prove({ v6: true, keyless: (a, opts) => { if (opts.family === 4) throw Object.assign(new Error('x'), { code: 'EHOSTUNREACH' }); } });
      expectOneVerdict(r, true);
      const keyed = hostCalls(r).filter((c) => c.key);
      expect(keyed.length).toBeGreaterThan(5);
      expect([...new Set(keyed.map((c) => c.family))]).toEqual([6]);
    }, 30000);

    test.each([
      ['a 200 (somebody\'s site)', { keylessStatus: 200 }, /^NO-GO — over IPv4, firm\.example-platform\.test\/api\/readonly\/front-door answered 200 without a key, not the app's 401 — whatever answered is not shown to be the app/],
      ['a 522', { status: 522 }, /answered 522 without a key, not the app's 401 \(no Worker route yet\) — whatever answered/],
      ['a 503', { status: 503 }, /answered 503 without a key, not the app's 401 \(the Worker is routed but lacks a secret\) — /],
      ['a 404', { status: 404 }, /answered 404 without a key, not the app's 401 \(the diagnostic route is not live\) — /],
      ['a bare 401 with no cf-ray (the DNS record names another server)', { keyless: () => ({ status: 401, headers: {}, body: Buffer.from('Unauthorized') }) }, /answered 401 without a key but with no cf-ray header/],
      ['through Cloudflare, a 401 with another body', { keyless: (a) => { a.body = Buffer.from('{"error":"Unauthorized"}'); } }, /a body that is not the app's key gate's/],
      ['through Cloudflare, another Cache-Control', { keyless: (a) => { a.headers['cache-control'] = 'no-store'; } }, /with Cache-Control "no-store", not the app's/],
      ['a reset', { keylessThrows: true }, /asked without a key ended in ECONNRESET — not a missing network/],
      ['IPv4 passes and IPv6 ANSWERS as something else', { v6: true, keyless: (a, opts) => (opts.family === 6 ? { status: 200, headers: {}, body: Buffer.from('a site') } : null) }, /^NO-GO — over IPv6, \S+ answered 200 without a key/],
      ['no road over either family', { keyless: () => { throw Object.assign(new Error('x'), { code: 'ENETUNREACH' }); } }, /did not answer the question asked without a key over either address family \(IPv4: ENETUNREACH; IPv6: ENETUNREACH\)/],
    ])('NO-GO, and NOT ONE request carried the session key — to the host or anywhere — when the keyless answer is %s', async (_n, over, re) => {
      const r = await prove(over);
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(re);
      expect(hostCalls(r).every((c) => c.path === FD.DIAG)).toBe(true);
    });

    test('the app\'s OWN host (the app_url row) is not asked: the key goes there on every run by design', async () => {
      const r = await prove({ host: 'app.example.test' }, { YC_SESSION_KEY: KEY }, ['prove', '--host', 'app.example.test']);
      expect(r.text).not.toMatch(/without a key app\.example\.test|No request carrying the session key was sent/);
      expect(r.calls[0]).toMatchObject({ key: KEY, path: FD.DIAG });
      expect(r.calls.some((c) => !c.key && c.path === FD.DIAG && (c.family === 4 || c.family === 6) && r.calls.indexOf(c) < 2)).toBe(false);
    }, 30000);

    test('the sender for an app host: any path may carry the key, but only over a family that passed', async () => {
      const sent = [];
      const ctx = { req: async (url, opts) => { sent.push({ url, opts }); return { status: 200, headers: {}, body: Buffer.alloc(0) }; } };
      const send = FD.keyedSender(ctx, KEY, { origin: `https://${HOST}`, families: [4], what: 'app' });
      let err = await send(`https://${HOST}${FD.DIAG}`, { family: 6 }).catch((e) => e);
      expect(err).toBeInstanceOf(L.Stop);
      expect(err.message).toBe("refused to send the session key to an app host over IPv6 — it goes only over a family whose keyless question the app's key gate answered (IPv4). Nothing was sent for it");
      err = await send(`https://${HOST}${FD.DIAG}`).catch((e) => e);
      expect(err.message).toMatch(/^refused to send the session key to an app host without naming an address family/);
      expect(sent).toEqual([]);
      await send(`https://${HOST}/`, { rawPath: '/api/readonly/a/../front-door', family: 4 });
      await send(`https://${HOST}/scripts.js`, { family: 4 });
      await send('https://app.example.test/anything');                    // another origin names what it likes
      expect(sent.map((x) => x.opts.headers['x-readonly-api-key'])).toEqual([KEY, KEY, KEY]);
    });
  });

  // ── a brand's public host: the proofs are picked by the ROLE of the host's active row ──
  describe('a public host (the row\'s role is public)', () => {
    const PUB = 'public.example.test';                       // an active public row of DB; its zone is example.test
    const pubZones = (url) => {
      const q = new URL(url).searchParams;
      const hit = q.get('name') === 'example.test' && q.get('account.id') === ACCOUNT;
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result: hit ? [{ id: '0e'.repeat(16), name: 'example.test', status: 'active', plan: { name: 'Free Website' }, account: { id: ACCOUNT } }] : [] })) };
    };
    // the key gate reads the zone's routes with wrangler's token, as check does
    // the net under every run of the public variant: whatever else a test asserts, a request that carried the key
    // went to the public host or the app's own host, on the diagnostic path exactly as written — and to the public
    // host only over a NAMED family whose keyless question, asked earlier over that family, the app's key gate answered
    const keyNet = (r) => {
      expect(r.text).not.toMatch(/refused to send the session key/);          // the stage never leans on the sender's refusal
      r.calls.forEach((c, i) => {
        if (!c.key) return;
        expect([PUB, new URL(APP).host]).toContain(new URL(c.url).host);
        expect(c.path).toMatch(FD.PUBLIC_KEY_PATH);
        expect(c.key).toBe(KEY);
        if (new URL(c.url).host !== PUB) return;
        expect([4, 6]).toContain(c.family);
        expect(r.calls.slice(0, i).some((k) => new URL(k.url).host === PUB && k.key === null && k.family === c.family && k.path === FD.DIAG && k.gate === true)).toBe(true);
      });
      return r;
    };
    const provePub = (over = {}, deps = {}) => prove({ host: PUB, kind: 'public', ...over }, { YC_SESSION_KEY: KEY }, ['prove', '--host', PUB], { runChild: fakeRunner(baseRules()).run, zones: pubZones, ...deps }).then(keyNet);
    const pathsAsked = (r, host) => r.calls.filter((c) => new URL(c.url).host === host).map((c) => c.path);
    const SENT = [FD.DIAG, `${FD.DIAG}?x=%2F`, `${FD.DIAG}?a=1&a=2&b=%20x`];          // the diagnostic path as written, with or without a query — nothing else carries the key
    const UNSENT = [`/${FD.DIAG}`, '/api/readonly/a/../front-door', `${FD.DIAG}/%2e%2e/front-door`, '/api/readonly/%66ront-door'];
    const ALL_FORMS = [...SENT, ...UNSENT];
    const oursRoutes = (paths = L.PUBLIC_ROUTE_PATHS) => paths.map((p) => ({ pattern: PUB + p, script: 'yc-front-door' }));

    // ── before ANY request carries the key: the route, read from Cloudflare, and the app's 401 without a key ──
    const noKeySent = (r) => {
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/No request carrying the session key was sent\.$/);
      expect(r.calls.filter((c) => c.key)).toEqual([]);
      expect(r.w.seenBodies).toEqual([]);
      expect(r.text).not.toContain(KEY);
    };
    test.each([
      ['no route covers the diagnostic path (the route was deleted)', { cfRoutes: oursRoutes(L.PUBLIC_ROUTE_PATHS.filter((p) => !/front-door/.test(p))) }, /no route naming yc-front-door covers public\.example\.test\/api\/readonly\/front-door — the brand's own site would answer it\. Add the route public\.example\.test\/api\/readonly\/front-door\* → yc-front-door/],
      ['no route at all', { cfRoutes: [] }, /no route naming yc-front-door covers/],
      ['the route is another host\'s', { cfRoutes: [{ pattern: 'www.public.example.test/api/readonly/front-door*', script: 'yc-front-door' }, { pattern: 'xpublic.example.test/*', script: 'yc-front-door' }] }, /no route naming yc-front-door covers/],
      ['the route covers a neighbouring path only', { cfRoutes: [{ pattern: `${PUB}/api/readonly/front-door/*`, script: 'yc-front-door' }, { pattern: `${PUB}/api/readonly/sql*`, script: 'yc-front-door' }] }, /no route naming yc-front-door covers/],
      ['the route is for http only', { cfRoutes: [{ pattern: `http://${PUB}/api/readonly/front-door*`, script: 'yc-front-door' }] }, /no route naming yc-front-door covers/],
      ['the route names another Worker', { cfRoutes: [{ pattern: `${PUB}/api/readonly/front-door*`, script: 'older-worker' }] }, /a route of the zone that does not name yc-front-door might take requests for public\.example\.test\/api\/readonly\/front-door: \S+ → older-worker — the key could reach whatever is behind it/],
      ['the route names no Worker', { cfRoutes: [{ pattern: `${PUB}/api/readonly/front-door*`, script: null }] }, /might take requests for \S+: \S+ → \(no Worker\) —/],
      ['ours is there, and a wider route of the host names another Worker', { cfRoutes: [...oursRoutes(), { pattern: `${PUB}/api/*`, script: 'older-worker' }] }, /might take requests for \S+: public\.example\.test\/api\/\* → older-worker —/],
      ['ours is there, and a wildcard-host route names another Worker', { cfRoutes: [...oursRoutes(), { pattern: '*.example.test/*', script: 'brand-site' }] }, /might take requests for \S+: \*\.example\.test\/\* → brand-site —/],
      // a MORE SPECIFIC route than ours: it would take the forms that begin with the diagnostic path
      ['ours is there, and a more specific route /front-door/* names no Worker', { cfRoutes: [...oursRoutes(), { pattern: `${PUB}/api/readonly/front-door/*`, script: null }] }, /might take requests for \S+: public\.example\.test\/api\/readonly\/front-door\/\* → \(no Worker\) —/],
      ['ours is there, and a more specific route /front-door/* names the older Worker', { cfRoutes: [...oursRoutes(), { pattern: `${PUB}/api/readonly/front-door/*`, script: 'older-worker' }] }, /front-door\/\* → older-worker —/],
      ['ours is there, and a route /front-door?* names another Worker', { cfRoutes: [...oursRoutes(), { pattern: `${PUB}/api/readonly/front-door?*`, script: 'older-worker' }] }, /front-door\?\* → older-worker —/],
      ['ours is there, and a route with an empty script covers the whole host', { cfRoutes: [...oursRoutes(), { pattern: `${PUB}/*`, script: '' }] }, /public\.example\.test\/\* → \(no Worker\) —/],
      ['ours is there, and the bare host names another Worker', { cfRoutes: [...oursRoutes(), { pattern: PUB, script: 'brand-site' }] }, /: public\.example\.test → brand-site —/],
      ['ours is there, and an http:// route of the path names another Worker', { cfRoutes: [...oursRoutes(), { pattern: `http://${PUB}/api/readonly/front-door*`, script: 'older-worker' }] }, /http:\/\/\S+ → older-worker —/],
      ['ours is there, and a route of every host (*) names another Worker', { cfRoutes: [...oursRoutes(), { pattern: '*/api/*', script: 'brand-site' }] }, /: \*\/api\/\* → brand-site —/],
      ['Cloudflare refuses the route list', { cfRoutesReply: [403, { success: false, errors: [{ code: 10000 }] }] }, /the Worker routes of public\.example\.test could not be read \(routes of example\.test unread \(HTTP 403\)\)/],
      ['the route list says it holds more than it returned', { cfRoutesReply: [200, { success: true, result: oursRoutes(), result_info: { total_count: L.PUBLIC_ROUTE_PATHS.length + 1 } }] }, /the Worker routes of public\.example\.test could not be read \(routes of example\.test unread \(the answer holds \d+ of \d+ — a part of a list is not the list\)\)/],
      ['the route list is page 1 of 3', { cfRoutesReply: [200, { success: true, result: oursRoutes(), result_info: { total_pages: 3 } }] }, /unread \(the answer is page 1 of 3 — a part of a list is not the list\)/],
      ['Cloudflare answers the route list with something else', { cfRoutesReply: [200, { success: true, result: null }] }, /could not be read/],
      ['Cloudflare\'s API does not answer', { cfDown: true }, /could not be read/],
      ['without a key the path answers 200 (the brand\'s own site)', { keylessStatus: 200 }, /answered 200 without a key, not the app's 401/],
      ['without a key the path answers 404', { keylessStatus: 404 }, /answered 404 without a key, not the app's 401/],
      ['without a key the path answers 403', { keylessStatus: 403 }, /answered 403 without a key/],
      ['without a key the path answers 503 (the Worker lacks a secret)', { keylessStatus: 503 }, /answered 503 without a key/],
      ['without a key the path answers 522', { keylessStatus: 522 }, /answered 522 without a key/],
      ['without a key the host does not answer', { keylessThrows: true }, /over IPv4, public\.example\.test\/api\/readonly\/front-door asked without a key ended in ECONNRESET — not a missing network/],
      // a 401 alone is not the app: a DNS-only record makes every route inert, and a site behind a login answers 401 everywhere
      ['a bare 401 from a site behind a login (no cf-ray, its own body)', { keyless: () => ({ status: 401, headers: { 'www-authenticate': 'Basic realm="x"' }, body: Buffer.from('Unauthorized') }) }, /answered 401 without a key but with no cf-ray header — the answer did not come through Cloudflare \(is the hostname's DNS record proxied\?\) — whatever answered/],
      ['the app\'s own answer but no cf-ray (not through Cloudflare)', { keyless: (a) => { delete a.headers['cf-ray']; } }, /with no cf-ray header/],
      ['through Cloudflare, the app\'s body, but no Cache-Control', { keyless: (a) => { delete a.headers['cache-control']; } }, /answered 401 without a key but with Cache-Control "", not the app's "no-store, no-transform"/],
      ['through Cloudflare, the app\'s body, another Cache-Control', { keyless: (a) => { a.headers['cache-control'] = 'no-store'; } }, /with Cache-Control "no-store", not the app's/],
      ['through Cloudflare, the app\'s body, Cache-Control in another order', { keyless: (a) => { a.headers['cache-control'] = 'no-transform, no-store'; } }, /with Cache-Control "no-transform, no-store", not the app's/],
      ['through Cloudflare, the app\'s Cache-Control, another message', { keyless: (a) => { a.body = Buffer.from(JSON.stringify({ error: 'Unauthorized' })); } }, /with a body that is not the app's key gate's/],
      ['through Cloudflare, the app\'s message and one more field', { keyless: (a) => { a.body = Buffer.from(JSON.stringify({ error: FD.APP_NO_KEY_ERROR, realm: 'x' })); } }, /with a body that is not the app's key gate's/],
      ['through Cloudflare, a body that is not JSON', { keyless: (a) => { a.body = Buffer.from('<html>401</html>'); } }, /with a body that is not the app's key gate's/],
      ['through Cloudflare, the message as a bare string', { keyless: (a) => { a.body = Buffer.from(JSON.stringify(FD.APP_NO_KEY_ERROR)); } }, /with a body that is not the app's key gate's/],
    ])('refused, and NO request carried the session key: %s', async (_n, over, re) => {
      const r = await provePub(over);
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(re);
    });

    test.each([
      ['another Worker holds /api/book/* and /b/*', [{ pattern: `${PUB}/api/book/extra/*`, script: 'older-worker' }, { pattern: `${PUB}/blog/*`, script: 'brand-site' }]],
      ['another hostname of the zone goes to another Worker whole', [{ pattern: 'www.example.test/*', script: 'brand-site' }, { pattern: `x${PUB}/*`, script: 'brand-site' }]],
      ['a neighbouring path goes to another Worker', [{ pattern: `${PUB}/api/readonly/sql*`, script: 'older-worker' }, { pattern: `${PUB}/api/readonly/front-doox`, script: null }]],
    ])('NOT refused — a foreign route that cannot take the diagnostic path: %s', async (_n, extra) => {
      const r = await provePub({ cfRoutes: [...oursRoutes(), ...extra] });
      expectOneVerdict(r, true);
    }, 30000);

    test('the keyless answer is tolerant of case and spaces in Cache-Control only', async () => {
      const r = await provePub({ keyless: (a) => { a.headers['cache-control'] = 'No-Store,  no-transform '; } });
      expectOneVerdict(r, true);
    }, 30000);

    // ── per address family: each is its own road to the host, and the key goes only over one that passed ──
    const pubCalls = (r) => r.calls.filter((c) => new URL(c.url).host === PUB);
    const famCalls = (r, fam) => pubCalls(r).filter((c) => c.family === fam);
    const keyedFamilies = (r) => [...new Set(pubCalls(r).filter((c) => c.key).map((c) => c.family))].sort();
    test('both families reachable: the two keyless questions come first, each named; then every keyed request names a family — 4 for all but IPv6\'s own proof', async () => {
      const r = await provePub({ v6: true });
      expectOneVerdict(r, true);
      const firstKey = r.calls.findIndex((c) => c.key);
      expect(r.calls.slice(0, firstKey).filter((c) => new URL(c.url).host === PUB).map((c) => [c.family, c.key, c.path])).toEqual([[4, null, FD.DIAG], [6, null, FD.DIAG]]);
      expect(pubCalls(r).filter((c) => c.key && c.family == null)).toEqual([]);
      // the app's own host is asked as ever: only its two per-family questions name a family
      expect(r.calls.filter((c) => c.key && new URL(c.url).host === new URL(APP).host).map((c) => c.family).filter((f) => f != null).sort()).toEqual([4, 6]);
      expect(famCalls(r, 6).filter((c) => c.key)).toHaveLength(1);                        // IPv6's client-address proof, and nothing else
      expect(famCalls(r, 4).filter((c) => c.key).length).toBeGreaterThanOrEqual(6);      // the headline, IPv4's proof, two uploads, two query forms
      expect(r.text).toMatch(/through Cloudflare\) over IPv4 and IPv6: the session key may go there, over IPv4 and IPv6 only/);
    }, 30000);

    test('IPv6 unreachable from this machine: untested, and the run goes on with EVERY keyed request pinned to IPv4', async () => {
      const r = await provePub();
      expectOneVerdict(r, true);
      expect(keyedFamilies(r)).toEqual([4]);
      expect(famCalls(r, 6).map((c) => c.key)).toEqual([null]);                           // the one keyless question that did not get through
      expect(r.text.match(/· IPv6: public\.example\.test not reachable over it from this machine \(ENETUNREACH\) — untested/g)).toHaveLength(1);
      expect(r.text).toMatch(/through Cloudflare\) over IPv4: the session key may go there, over IPv4 only/);
    }, 30000);

    test('IPv4 unreachable from this machine: the run goes on pinned to IPv6', async () => {
      const r = await provePub({ v6: true, keyless: (a, opts) => { if (opts.family === 4) throw Object.assign(new Error('connect EHOSTUNREACH'), { code: 'EHOSTUNREACH' }); } });
      expect(keyedFamilies(r)).toEqual([6]);
      expect(pubCalls(r).filter((c) => c.key).length).toBeGreaterThanOrEqual(6);
      expect(r.text).toMatch(/· IPv4: public\.example\.test not reachable over it from this machine \(EHOSTUNREACH\) — untested/);
      expect(r.text).toMatch(/over IPv6: the session key may go there, over IPv6 only/);
      expect(r.text).not.toMatch(/✓ IPv4: the client address/);
    }, 30000);

    test.each([
      [6, 'a bare 401 (no cf-ray)', (a) => { delete a.headers['cf-ray']; a.body = Buffer.from('no'); }, /no cf-ray header/],
      [6, 'a 200 from the brand\'s own site', (a) => { a.status = 200; }, /answered 200 without a key, not the app's 401/],
      [6, 'another Cache-Control', (a) => { a.headers['cache-control'] = 'private'; }, /with Cache-Control "private"/],
      [6, 'another body', (a) => { a.body = Buffer.from('{"error":"x"}'); }, /a body that is not the app's key gate's/],
      [4, 'a bare 401 (no cf-ray)', (a) => { delete a.headers['cf-ray']; }, /no cf-ray header/],
      [4, 'a 404', (a) => { a.status = 404; }, /answered 404 without a key/],
    ])('IPv%i ANSWERS the keyless question with %s while the other family passes: NO-GO at once, and no request carried the key over either', async (fam, _n, bend, re) => {
      const r = await provePub({ v6: true, keyless: (a, opts) => { if (opts.family === fam) bend(a); } });
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(new RegExp(`^NO-GO — over IPv${fam}, public\\.example\\.test/api/readonly/front-door `));
      expect(r.verdicts[0]).toMatch(re);
      expect(pubCalls(r).every((c) => c.key === null && c.path === FD.DIAG && [4, 6].includes(c.family))).toBe(true);
    });

    test('IPv4 answers wrongly and IPv6 is unreachable; neither family reachable: NO-GO, no request carried the key', async () => {
      let r = await provePub({ keyless: (a, opts) => { if (opts.family === 4) delete a.headers['cf-ray']; } });
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(/over IPv4, .* no cf-ray header/);
      r = await provePub({ keyless: (a, opts) => { if (opts.family === 4) throw Object.assign(new Error('no route'), { code: 'ENETUNREACH' }); } });
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(/public\.example\.test did not answer the question asked without a key over either address family \(IPv4: ENETUNREACH; IPv6: ENETUNREACH\)\. No request/);
      expect(pubCalls(r).map((c) => [c.family, c.key])).toEqual([[4, null], [6, null]]);
    });

    // only "no road from this machine" is untested: a timeout, a reset or a TLS failure is somebody answering badly
    test.each([['ETIMEDOUT'], ['ECONNRESET'], ['ERR_TLS_CERT_ALTNAME_INVALID'], ['ECONNREFUSED'], [undefined]])('a family that fails with %s is NOT untested: NO-GO at once, though the other family passes, and no request carried the key', async (code) => {
      for (const fam of [4, 6]) {
        const r = await provePub({ v6: true, keyless: (a, opts) => { if (opts.family === fam) throw Object.assign(new Error('boom'), code ? { code } : {}); } });
        noKeySent(r);
        expect(r.verdicts[0]).toMatch(new RegExp(`^NO-GO — over IPv${fam}, public\\.example\\.test/api/readonly/front-door asked without a key ended in ${code || 'boom'} — not a missing network`));
        expect(r.verdicts[0]).toMatch(/No request carrying the session key was sent/);
      }
    });

    test.each([['ENETUNREACH'], ['EHOSTUNREACH'], ['EADDRNOTAVAIL'], ['ENETDOWN'], ['ENOTFOUND']])('a family that fails with %s is untested, and the run goes on over the other', async (code) => {
      const r = await provePub({ v6: true, keyless: (a, opts) => { if (opts.family === 4) throw Object.assign(new Error('x'), { code }); } });
      expectOneVerdict(r, true);
      expect(keyedFamilies(r)).toEqual([6]);
    });

    test('an APP host is asked the keyless question per family too, after Cloudflare\'s lists', async () => {
      const r = await prove({ v6: true });
      expectOneVerdict(r, true);
      for (const fam of [4, 6]) expect(r.calls.filter((c) => new URL(c.url).host === HOST && c.family === fam && c.path === FD.DIAG && !c.key && c.gate)).toHaveLength(1);
      expect(r.calls.findIndex((c) => /\/workers\/routes$/.test(new URL(c.url).pathname))).toBeLessThan(r.calls.findIndex((c) => new URL(c.url).host === HOST));
    }, 30000);

    // ── notOurKeyGate, and the two copies of the app's answer it compares with ──
    test('notOurKeyGate: all four parts, each alone', () => {
      const good = () => ({ status: 401, headers: { 'cf-ray': 'x', 'cache-control': 'no-store, no-transform' }, body: Buffer.from(JSON.stringify({ error: FD.APP_NO_KEY_ERROR })) });
      expect(FD.notOurKeyGate(good())).toBe(null);
      const bent = (f) => { const a = good(); f(a); return FD.notOurKeyGate(a); };
      expect(bent((a) => { a.status = 403; })).toMatch(/^answered 403 without a key, not the app's 401$/);
      expect(bent((a) => { a.status = 200; })).toMatch(/^answered 200/);
      expect(bent((a) => { delete a.headers['cf-ray']; })).toMatch(/no cf-ray header/);
      expect(bent((a) => { a.headers['cf-ray'] = ''; })).toMatch(/no cf-ray header/);
      expect(bent((a) => { a.headers['cache-control'] = 'no-store, no-transform, private'; })).toMatch(/Cache-Control/);
      expect(bent((a) => { a.headers['cache-control'] = 'NO-STORE,NO-TRANSFORM'; })).toBe(null);
      expect(bent((a) => { a.body = Buffer.from(JSON.stringify({ error: FD.APP_NO_KEY_ERROR.toLowerCase() })); })).toMatch(/body/);
      expect(bent((a) => { a.body = Buffer.from(JSON.stringify([{ error: FD.APP_NO_KEY_ERROR }])); })).toMatch(/body/);
      expect(bent((a) => { a.body = Buffer.from('null'); })).toMatch(/body/);
      expect(bent((a) => { a.body = Buffer.alloc(0); })).toMatch(/body/);
      expect(FD.notOurKeyGate({ status: 401, body: Buffer.alloc(0) })).toMatch(/no cf-ray/);
    });

    test('the two copies are still what the app sends: lib/auth.readonly.js holds the message, the route\'s guard the Cache-Control', () => {
      const auth = fs.readFileSync(path.join(__dirname, '..', 'lib', 'auth.readonly.js'), 'utf8');
      expect(FD.APP_NO_KEY_ERROR).toBe('Readonly API key required (X-Readonly-Api-Key header)');
      expect(auth.split(`res.status(401).json({ error: ${JSON.stringify(FD.APP_NO_KEY_ERROR)} })`)).toHaveLength(2);
      const noKey = auth.slice(auth.indexOf('const raw = req.headers["x-readonly-api-key"];'));
      expect(noKey.slice(0, noKey.indexOf('}'))).toContain(JSON.stringify(FD.APP_NO_KEY_ERROR));          // it is the MISSING-header branch
      const route = fs.readFileSync(path.join(__dirname, '..', 'routes', 'api.readonly.js'), 'utf8');
      const guard = route.slice(route.indexOf('function frontDoorEchoGuard('));
      expect(guard.slice(0, guard.indexOf('\n}'))).toContain(`res.set("Cache-Control", ${JSON.stringify(FD.APP_DIAG_CACHE_CONTROL)});`);
      expect(route).toMatch(/router\.use\("\/api\/readonly\/front-door", frontDoorEchoGuard\);\s*\nrouter\.get\("\/api\/readonly\/front-door", readonlyApiKeyAuth,/);
    });

    test('refused with no key sent: the zone is not in the configured account; wrangler gives no token', async () => {
      let r = await provePub({}, { zones: zonesAnswer });
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(/could not be read \(zone example\.test is not in the configured account\)/);
      r = await provePub({}, { runChild: fakeRunner(baseRules([[/auth token --json$/, { code: 1, stderr: 'not logged in' }]])).run });
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(/could not be read/);
    });

    test('the order: Cloudflare\'s routes, then the keyless GET of the diagnostic path over each family, and only then the first request with the key', async () => {
      const r = await provePub();
      const cf = r.calls.findIndex((c) => /\/workers\/routes$/.test(c.url));
      const firstPub = r.calls.findIndex((c) => new URL(c.url).host === PUB);
      const firstKey = r.calls.findIndex((c) => c.key);
      expect(cf).toBeGreaterThanOrEqual(0);
      expect(cf).toBeLessThan(firstPub);
      expect(firstPub).toBeLessThan(firstKey);
      expect(r.calls[firstPub]).toMatchObject({ key: null, path: FD.DIAG });
      expect(r.calls.slice(0, firstKey).filter((c) => new URL(c.url).host === PUB).map((c) => [c.family, c.key])).toEqual([[4, null], [6, null]]);
      expect(r.calls[firstKey]).toMatchObject({ family: 4, path: FD.DIAG });
      expect(r.calls.filter((c) => new URL(c.url).host === 'api.cloudflare.com').every((c) => c.key === null)).toBe(true);
      expect(r.text).toMatch(/✓ public\.example\.test\/api\/readonly\/front-door\* → yc-front-door, and without a key the path answers 401 \(the app's key gate, through Cloudflare\) over IPv4: the session key may go there, over IPv4 only$/m);
    });

    test('only the diagnostic path AS WRITTEN carries the key on a public host; every other form is not sent; an app host still gets all six', async () => {
      const r = await provePub();
      expectOneVerdict(r, true);
      const keyedPaths = [...new Set(r.calls.filter((c) => c.key && new URL(c.url).host === PUB).map((c) => c.path))];
      expect(keyedPaths.sort()).toEqual([...SENT].sort());
      for (const p of UNSENT) {
        expect(r.calls.some((c) => c.path === p)).toBe(false);
        expect(r.text).toContain(`${p}  →  not sent: on a public host the session key goes only to /api/readonly/front-door as written; this form could be answered by the brand's own site`);
      }
      // nothing with the key, to ANY host, on another path — the direct path's forms are not sent either
      expect(r.calls.filter((c) => c.key && !FD.PUBLIC_KEY_PATH.test(c.path))).toEqual([]);
      const app = await prove();
      expect([...new Set(app.calls.filter((c) => c.key && new URL(c.url).host === HOST).map((c) => c.path))].sort()).toEqual([...ALL_FORMS].sort());
      expect(app.text).not.toMatch(/not sent/);
    });

    test('a diagnostic route WITHOUT the trailing *: the key goes only to the exact path, and the %2F proof fails saying why', async () => {
      const r = await provePub({ cfRoutes: [{ pattern: `${PUB}/api/readonly/front-door`, script: 'yc-front-door' }] });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/failed through public\.example\.test: path %2F\.$/);
      expect([...new Set(r.calls.filter((c) => c.key && new URL(c.url).host === PUB).map((c) => c.path))]).toEqual([FD.DIAG]);
      expect(r.text).toMatch(/✗ path %2F: no route to the Worker covers \/api\/readonly\/front-door\?x=%2F — a route pattern is matched against the query string too: the diagnostic route must end in \*/);
    });

    // ── the one sender every keyed request passes through ──
    describe('keyedSender: the one place a request is given the key', () => {
      const PASSED = { origin: `https://${PUB}`, families: [4] };
      const sender = (pub0) => {
        const pub = pub0 === true ? PASSED : pub0;
        const sent = [];
        const ctx = { req: async (url, opts) => { sent.push({ url, opts }); return { status: 200, headers: {}, body: Buffer.alloc(0) }; } };
        return { send: FD.keyedSender(ctx, KEY, pub), sent };
      };
      test.each([
        ['/api/readonly/front-door'], ['/api/readonly/front-door?x=%2F'], ['/api/readonly/front-door?'], ['/api/readonly/front-door?a=1&a=2&b=%20x'],
      ])('a public host: %s is sent, with the key', async (path) => {
        for (const how of ['url', 'raw']) {
          const { send, sent } = sender(true);
          await (how === 'url' ? send(`https://${PUB}${path}`, { timeoutMs: 5, family: 4 }) : send(`https://${PUB}`, { rawPath: path, family: 4 }));
          expect(sent).toHaveLength(1);
          expect(sent[0].opts.family).toBe(4);
          expect(sent[0].opts.headers['x-readonly-api-key']).toBe(KEY);
        }
      });
      test.each([
        ['//api/readonly/front-door'], ['/api/readonly/front-door/'], ['/api/readonly/front-door/x'], ['/api/readonly/front-door/%2e%2e/front-door'],
        ['/api/readonly/a/../front-door'], ['/api/readonly/%66ront-door'], ['/api/readonly/front-doorx'], ['/api/readonly/front-door%3Fx'],
        ['/API/readonly/front-door'], ['/api/readonly/front-door;x'], ['/api/readonly/front-door\n/x'], ['/api/manage-config'], ['/'], ['/x?/api/readonly/front-door'], [''],
      ])('a public host: %j is refused with a Stop and nothing is sent', async (path) => {
        const { send, sent } = sender(true);
        const err = await send(`https://${PUB}`, { rawPath: path, family: 4 }).catch((e) => e);
        expect(err).toBeInstanceOf(L.Stop);
        expect(err.message).toMatch(/^refused to send the session key to the path [\s\S]* of a public host/);
        expect(err.message).not.toContain(KEY);
        expect(sent).toEqual([]);
      });
      test('a public host: the URL\'s own path is judged when no rawPath is given; a rawPath wins over the URL', async () => {
        let s = sender(true);
        expect(await s.send(`https://${PUB}/api/manage-config`, { family: 4 }).catch((e) => e)).toBeInstanceOf(L.Stop);
        expect(await s.send(`https://${PUB}/api/readonly/front-door/x?y`, { family: 4 }).catch((e) => e)).toBeInstanceOf(L.Stop);
        expect(await s.send(`https://${PUB}/api/readonly/front-door`, { rawPath: '/other', family: 4 }).catch((e) => e)).toBeInstanceOf(L.Stop);
        expect(s.sent).toEqual([]);
        s = sender(true);
        await s.send(`https://${PUB}/other`, { rawPath: '/api/readonly/front-door?q', family: 4 });
        expect(s.sent).toHaveLength(1);
      });
      test.each([
        ['no family named', {}, /without naming an address family .* \(IPv4\)\. Nothing was sent for it$/],
        ['family undefined', { family: undefined }, /without naming an address family/],
        ['family 0', { family: 0 }, /over IPv0 /],
        ['a family that did not pass', { family: 6 }, /over IPv6 — it goes only over a family whose keyless question the app's key gate answered \(IPv4\)/],
        ['the family as a string', { family: '4' }, /over IPv4 /],
      ])('a public host, the diagnostic path, %s: refused with a Stop and nothing is sent', async (_n, opts, re) => {
        const { send, sent } = sender(true);
        const err = await send(`https://${PUB}${FD.DIAG}`, opts).catch((e) => e);
        expect(err).toBeInstanceOf(L.Stop);
        expect(err.message).toMatch(re);
        expect(err.message).not.toContain(KEY);
        expect(sent).toEqual([]);
      });
      test('a public sender: no family passed, or no list, refuses everything to the host; both passed lets either through; a sender not told its origin holds every request to the rule', async () => {
        for (const families of [[], undefined, null, 4]) {
          const s = sender({ origin: `https://${PUB}`, families });
          const err = await s.send(`https://${PUB}${FD.DIAG}`, { family: 4 }).catch((e) => e);
          expect(err).toBeInstanceOf(L.Stop);
          expect(s.sent).toEqual([]);
        }
        let s = sender({ origin: `https://${PUB}`, families: [4, 6] });
        await s.send(`https://${PUB}${FD.DIAG}`, { family: 6 });
        await s.send(`https://${PUB}${FD.DIAG}`, { family: 4 });
        expect(s.sent.map((x) => x.opts.family)).toEqual([6, 4]);
        for (const pub of [{ families: [4] }, {}, 'yes', 1]) {
          s = sender(pub);
          expect(await s.send(`${APP}${FD.DIAG}`).catch((e) => e)).toBeInstanceOf(L.Stop);
          expect(await s.send(`https://${PUB}${FD.DIAG}`, { family: 6 }).catch((e) => e)).toBeInstanceOf(L.Stop);
          expect(s.sent).toEqual([]);
        }
      });
      test('the public variant\'s requests to the APP\'s own host name what they like — but still only the diagnostic path', async () => {
        const { send, sent } = sender(true);
        await send(`${APP}${FD.DIAG}`);
        await send(`${APP}${FD.DIAG}`, { family: 6 });
        await send(APP, { rawPath: `${FD.DIAG}?x=%2F` });
        expect(sent.map((x) => x.opts.family)).toEqual([undefined, 6, undefined]);
        expect(await send(APP, { rawPath: '/scripts.js' }).catch((e) => e)).toBeInstanceOf(L.Stop);
        // the same host name on another scheme or port IS another origin: not the public host's rule, and not a way round the path rule
        expect(await send(`http://${PUB}${FD.DIAG}/x`).catch((e) => e)).toBeInstanceOf(L.Stop);
        expect(sent).toHaveLength(3);
      });
      test('an app host: every path is sent with the key, and the caller\'s other headers are kept', async () => {
        const { send, sent } = sender(false);
        await send(`https://${HOST}`, { rawPath: '//api/readonly/front-door', headers: { 'content-type': 'x/y' } });
        await send(`https://${HOST}/scripts.js`);
        expect(sent.map((x) => x.opts.headers['x-readonly-api-key'])).toEqual([KEY, KEY]);
        expect(sent[0].opts.headers['content-type']).toBe('x/y');
        expect(sent[0].opts.rawPath).toBe('//api/readonly/front-door');
      });
      test('the stage has no other way to put the key on a request: the header is named once in the script, inside the sender', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'frontDoor.js'), 'utf8');
        const lib = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'front-door', 'lib.js'), 'utf8');
        // every mention, any case, any quotes, comments included — and each half alone, so a name put together from pieces shows
        const lines = (text, re) => text.split('\n').filter((l) => re.test(l)).map((l) => l.trim());
        expect(lines(lib, /readonly-api|api-key|x-readonly/i)).toEqual([]);
        const hits = lines(src, /x-readonly-api-key/i);
        expect(hits).toHaveLength(2);
        expect(hits[0]).toBe("return ctx.req(url, { ...opts, headers: { 'x-readonly-api-key': key, ...(opts.headers || {}) } });");
        expect(hits[1]).toBe("const APP_NO_KEY_ERROR = 'Readonly API key required (X-Readonly-Api-Key header)';");          // a message, never sent
        for (const half of [/readonly-api/i, /api-key/i, /x-readonly/i]) expect(lines(src, half)).toEqual(hits);
        // loosely (pieces a few characters apart): the same two and one comment naming the app's function
        expect(lines(src, /readonly.{0,6}api.{0,6}key/i)).toEqual([hits[0], expect.stringMatching(/^\/\/ {3}\[src lib\/auth\.readonly\.js readonlyApiKeyAuth,/), hits[1]]);
        expect((src.match(/x-readonly-api-key/gi) || [])).toHaveLength(2);
        expect(src.split("'x-readonly-api-key'")).toHaveLength(2);
        const fn = src.slice(src.indexOf('function keyedSender('), src.indexOf('async function diag('));
        expect(fn).toContain("'x-readonly-api-key': key");
        expect(src).toMatch(/const send = keyedSender\(ctx, key, gate \? \{ origin: new URL\(via\)\.origin, families: gate\.families, what: kind \} : false\);/);
        // no gate = no restriction, and that is ONE case: the app's own host
        expect(src).toMatch(/portal \? await assertKeyMayGoToWholeHost\(ctx, host, via, PORTAL_RUNBOOK\)\n\s+: firm \? await assertKeyMayGoToWholeHost\(ctx, host, via, FIRM_RUNBOOK, null, \{ post: !!redirect, routeOnly: true \}\)\n\s+: own \? null : await assertKeyMayGoToWholeHost\(ctx, host, via, 'runbook step 7', APP_KEYLESS_HINT\);/);
        expect(src.match(/\bown: true\b/g)).toHaveLength(1);
        expect(src).toContain("if (new URL(app).origin === new URL(`https://${host}`).origin && !(await L.clientHostIds(await ctx.db())).has(host)) return { app, via: `https://${host}`, kind: 'app', own: true };");
        expect(src.match(/keyedSender\(/g)).toHaveLength(3);          // the definition, prove --direct's (an app host), and the stage's one
      });
    });

    test('everything as the contract says → GO naming what is left by hand; only the routed paths were asked of the host', async () => {
      const r = await provePub();
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe('GO — every proof passed through the public host public.example.test. Next: Fred: open a booking link, a manage link and one link of each other kind the brand uses on public.example.test by hand (runbook, "A brand\'s public host on someone else\'s site")');
      expect(r.text).toMatch(/✓ the host is a public host/);
      expect(r.text).not.toMatch(/the host is an app host|sign in at the host|runbook step 8/);
      // through the host: the diagnostic path and /api/manage-config — and nothing else, since nothing else is routed
      expect([...new Set(pathsAsked(r, PUB))].sort()).toEqual(['/api/manage-config', FD.PUBLIC_UNSUB_DEAD, FD.PUBLIC_ASSET, ...SENT].sort());
      // the routed static file: twice, without the key, 200 text/css, not from the cache — and never asked of the app's own host
      expect(FD.PUBLIC_ASSET).toBe('/theme.css');
      expect(pathsAsked(r, PUB).filter((p) => p === FD.PUBLIC_ASSET)).toHaveLength(2);
      expect(r.calls.filter((c) => new URL(c.url).pathname === FD.PUBLIC_ASSET).every((c) => c.key === null && new URL(c.url).host === PUB)).toBe(true);
      expect(r.text).toMatch(/✓ \/theme\.css twice: 200, text\/css — the route public\.example\.test\/theme\.css reaches the app's file/);
      expect(r.text).toMatch(/✓ \/theme\.css twice: cf-cache-status ABSENT, ABSENT — not served from Cloudflare's cache/);
      expect(r.text).toContain('the proofs ask /api/readonly/front-door, /api/manage-config, /u/AAAAAAAAAAAAAAAAAAAAAA (a token that does not exist) and /theme.css, nothing else');
      // what prove never asks is said, from the list: every expected route but the four the asked paths fall under
      const unasked = L.PUBLIC_ROUTE_PATHS.filter((p) => !['/api/manage-config', '/u/*', '/theme.css', '/api/readonly/front-door*'].includes(p));
      expect(r.text).toContain(`NOT tested here: ${unasked.length} of the ${NP} routed kinds are never asked (${unasked.join('  ')}) — check shows those routes exist, not that they work`);
      expect(pathsAsked(r, PUB).filter((p) => p === FD.PUBLIC_UNSUB_DEAD)).toHaveLength(2);
      expect(r.calls.filter((c) => new URL(c.url).pathname === FD.PUBLIC_UNSUB_DEAD).every((c) => c.key === null)).toBe(true);
      expect(FD.PUBLIC_UNSUB_DEAD).toBe('/u/AAAAAAAAAAAAAAAAAAAAAA');
      expect(r.text).toMatch(/✓ \/u\/A{22} \(no such token\) twice: 200, X-Robots-Tag noindex, Cache-Control no-store, the page "Email preferences" — the app's own page: the route public\.example\.test\/u\/\* reaches the app/);
      expect(r.text).toMatch(/✓ \/u\/A{22} twice: cf-cache-status ABSENT, ABSENT/);
      expect(pathsAsked(r, PUB).filter((p) => p === '/api/manage-config')).toHaveLength(2);
      // no byte comparison with the direct path, no /p and no /scripts.js anywhere
      expect([...new Set(pathsAsked(r, 'app.example.test'))].sort()).toEqual([...SENT].sort());
      expect(r.calls.some((c) => c.path === '/p' || c.path === '/scripts.js')).toBe(false);
      expect(r.text.match(/NOT tested on a public host: that a redirect passes unfollowed \(GET \/p\) — \/p is routed here, and what the app answers for it depends on the brand's own pages/g)).toHaveLength(1);
      expect(r.text.match(/NOT tested on a public host: \/scripts\.js/g)).toHaveLength(1);
      expect(r.text).toMatch(/Only the paths the zone's routes name reach the app on public\.example\.test/);
      expect(r.text).toMatch(/✓ \/api\/manage-config twice: cf-cache-status ABSENT, ABSENT/);
      expect(r.text).toMatch(/✓ \/api\/manage-config answered 200 both times/);
      // the uploads and the client address are the app variant's proofs, unchanged
      expect(r.w.seenBodies.filter((b) => b.through && b.type === FD.PROOF_TYPE).map((b) => [b.chunked, b.bytes])).toEqual([[false, UP], [true, UP]]);
      expect(r.text).toMatch(/✓ IPv4: the client address through the Worker is this machine's public address, the same one the direct path reports/);
      expect(r.text).toMatch(/\?x=%2F {2}→ {2}200 \/api\/readonly\/front-door\?x=%2F/);
    });

    test('the session key goes to the public host and the app, and /api/manage-config is asked WITHOUT it', async () => {
      const r = await provePub();
      expect([...new Set(r.calls.filter((c) => c.key).map((c) => new URL(c.url).host))].sort()).toEqual(['app.example.test', PUB].sort());
      expect(r.calls.filter((c) => new URL(c.url).pathname === '/api/manage-config').every((c) => c.key === null)).toBe(true);
      expect(r.text).not.toContain(KEY);
    });

    test.each([
      ['the mode is off', { j: (j) => { j.mode = 'off'; } }, /^ mode\.$/],
      ['the origin does not recognise the Worker', { j: (j) => { j.from_front_door = false; } }, /^ from_front_door\.$/],
      ['the origin sees another host', { j: (j) => { j.host = 'svc.run.app'; } }, /^ host\.$/],
      ['the origin calls the host an APP host', { kind: 'app' }, /^ host_kind\.$/],
      ['the origin does not know the host', { kind: 'unknown' }, /^ host_kind\.$/],
      ['the secret header reached the route', { j: (j) => { j.seen.secret_header_present = true; } }, /^ secret_header_present\.$/],
      ['no cf-worker header', { j: (j) => { j.seen.cf_worker = null; } }, /^ cf_worker\.$/],
      ['x-original-host is not the host', { j: (j) => { j.seen.x_original_host = HOST; } }, /^ x_original_host\.$/],
      ['the origin received the visitor\'s Host', { j: (j) => { j.seen.host_header = PUB; } }, /^ host_header\.$/],
      ['the client address is Cloudflare\'s', { j: (j) => { j.client_ip = CF_V4; j.seen.x_yc_client_ip = CF_V4; }, direct: (j) => { j.client_ip = CF_V4; } }, /^ client_ip IPv4\.$/],
      ['the client address is not x-yc-client-ip', { j: (j) => { j.seen.x_yc_client_ip = '198.51.100.99'; } }, /^ client_ip IPv4\.$/],
      ['the two paths report different addresses of one family', { direct: (j) => { j.client_ip = '198.51.100.200'; } }, /^ client_ip IPv4\.$/],
      ['an upload arrives short', { truncate: true }, /^ upload with content-length, upload streamed \(chunked\)\.$/],
      ['the body was buffered upstream', { note: 'buffered upstream' }, /^ upload with content-length, upload streamed \(chunked\)\.$/],
      ['Cloudflare\'s cache answered /api/manage-config (HIT)', { cache: 'HIT' }, /^ cache\.$/],
      ['Cloudflare\'s cache is in the path (MISS)', { cache: 'MISS' }, /^ cache\.$/],
      ['only the SECOND answer came from the cache', { manageCache: [null, 'HIT'] }, /^ cache\.$/],
      ['only the FIRST answer was cacheable', { manageCache: ['MISS', null] }, /^ cache\.$/],
      ['/api/manage-config is not the app\'s answer (404 twice)', { manageStatus: [404, 404] }, /^ manage-config\.$/],
      ['/api/manage-config fails the second time', { manageStatus: [200, 503] }, /^ manage-config\.$/],
      ['/api/manage-config fails the first time', { manageStatus: [502, 200] }, /^ manage-config\.$/],
      ['the brand\'s own site answers the unsubscribe path (no /u/* route)', { unsubSite: true }, /^ unsubscribe\.$/],
      ['the unsubscribe page is a 200 without the app\'s noindex', { unsubNoRobots: true }, /^ unsubscribe\.$/],
      ['the unsubscribe page is a 200 without no-store', { unsubNoStore: true }, /^ unsubscribe\.$/],
      ['a 200 with both headers that is not the unsubscribe page (no heading)', { unsubNoMark: true }, /^ unsubscribe\.$/],
      ['only the SECOND unsubscribe answer lacks the app\'s headers', { unsubSecondBare: true }, /^ unsubscribe\.$/],
      ['the unsubscribe request does not answer', { unsubThrows: true }, /^ unsubscribe\.$/],
      ['the unsubscribe page fails the second time', { unsubStatus: [200, 502] }, /^ unsubscribe\.$/],
      ['Cloudflare\'s cache answers the unsubscribe page the second time', { unsubCache: [null, 'HIT'] }, /^ unsubscribe cache\.$/],
      ['the unsubscribe page was cacheable the first time (MISS)', { unsubCache: ['MISS', null] }, /^ unsubscribe cache\.$/],
      ['the brand\'s own site answers /theme.css (no route): its HTML 404', { themeSite: true }, /^ static file\.$/],
      ['/theme.css is a 200 that is not a stylesheet (a page of the brand\'s site)', { themeType: ['text/html; charset=utf-8', 'text/html; charset=utf-8'] }, /^ static file\.$/],
      ['only the SECOND /theme.css answer is not a stylesheet', { themeType: ['text/css', 'text/html'] }, /^ static file\.$/],
      ['/theme.css carries no content-type', { themeType: [null, null] }, /^ static file\.$/],
      ['/theme.css is text/css but a 404', { themeStatus: [404, 404] }, /^ static file\.$/],
      ['/theme.css fails the second time', { themeStatus: [200, 503] }, /^ static file\.$/],
      ['the /theme.css request does not answer', { themeThrows: true }, /^ static file\.$/],
      ['Cloudflare\'s cache answers /theme.css the second time (the Cache Rule does not name it)', { themeCache: [null, 'HIT'] }, /^ static file cache\.$/],
      ['/theme.css was cacheable the first time (MISS)', { themeCache: ['MISS', null] }, /^ static file cache\.$/],
    ])('NO-GO when %s, naming exactly that proof', async (_n, over, re) => {
      const r = await provePub(over);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/proof\(s\) failed through public\.example\.test:/);
      expect(r.verdicts[0].split('failed through public.example.test:')[1]).toMatch(re);
    }, 30000);

    test('a cache failure names the Cache Rule of the runbook section, not step 6', async () => {
      const r = await provePub({ cache: 'HIT' });
      expect(r.text).toMatch(/✗ cache: \/api\/manage-config twice: cf-cache-status HIT, HIT — Cloudflare's cache is in the path \(the Cache Rule for public\.example\.test: runbook, "A brand's public host/);
      expect(r.text).not.toMatch(/runbook step 6/);
    });

    test.each([['BYPASS'], ['DYNAMIC']])('cf-cache-status %s on /api/manage-config passes', async (cache) => {
      expectOneVerdict(await provePub({ cache }), true);
    }, 30000);

    test('the path %2F row is asserted on a public host too', async () => {
      const r = await provePub({ j: (j) => { if (/x=%2F/.test(j.seen.path)) j.seen.path = '/api/readonly/front-door?x=/'; } });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/failed through public\.example\.test: path %2F\.$/);
    });

    test.each([
      [404, /answered 404 without the expected body — on a public host that is the brand's own site answering unless the route public\.example\.test\/api\/readonly\/front-door\* names the Worker/],
      [200, /answered 200 without the expected body — on a public host that is the brand's own site/],
      [522, /answered 522 without the expected body — on a public host/],
      [503, /answered 503 \(the Worker is routed but lacks a secret\)/],
      [401, /answered 401 \(YC_SESSION_KEY is not a live session key\)/],
      [403, /answered 403 \(the session key in YC_SESSION_KEY lacks the sql\.ro scope/],
    ])('past the gate, the diagnostic path answering %i WITH the key is a NO-GO that says why, and nothing else is asked', async (status, re) => {
      const r = await provePub({ status });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      expect(pathsAsked(r, PUB)).toEqual([FD.DIAG, FD.DIAG, FD.DIAG]);        // the keyless question over each family, then the keyed one
      expect(r.calls.filter((c) => new URL(c.url).host === PUB).map((c) => [c.family, !!c.key])).toEqual([[4, false], [6, false], [4, true]]);
    });

    test.each([['Public'], ['public '], ['PUBLIC  ']])('a public row whose role is written %j is a PUBLIC host to the script, as it is to the app: only the diagnostic path as written carries the key', async (role) => {
      const r = await provePub({ db: { appUrl: APP, hosts: [{ hostname: PUB, role, brand_id: 7 }] } });
      expectOneVerdict(r, true);
      expect([...new Set(r.calls.filter((c) => c.key && new URL(c.url).host === PUB).map((c) => c.path))].sort()).toEqual([...SENT].sort());
      for (const p of UNSENT) {
        expect([p, r.calls.some((c) => c.path === p)]).toEqual([p, false]);
        expect(r.text).toContain(`${p}  →  not sent: on a public host`);
      }
      expect(r.calls.some((c) => c.path === '/scripts.js' || c.path === '/p')).toBe(false);          // and none of the app proofs
    });

    test.each([
      ['pending', { status: 'pending' }, /^NO-GO — the Worker routes of public\.example\.test could not be read \(zone example\.test is "pending" at Cloudflare, not active — its routes do nothing, so nothing of it counts as read\) — on a public host/],
      ['another zone by name', { name: 'example.test.evil.test' }, /could not be read \(zone example\.test unread \(Cloudflare answered with another zone's name\)\)/],
    ])('a zone that is %s is a zone whose routes were NOT READ: nothing is asked of a public host', async (_n, zone, re) => {
      const r = await provePub({}, { zones: (url) => { const a = JSON.parse(pubZones(url).body.toString()); a.result = a.result.map((z) => ({ ...z, ...zone })); return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(a)) }; } });
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(re);
      expect(r.calls.filter((c) => new URL(c.url).host === PUB)).toEqual([]);
    });

    test('the ROW decides, not what the origin says: an APP row whose origin answers "public" fails host_kind and still gets the app proofs', async () => {
      const r = await prove({ kind: 'public' });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/failed through firm\.example-platform\.test: host_kind\.$/);
      expect(r.text).toMatch(/GET \/p: 302/);
      expect(r.text).toMatch(/\/scripts\.js twice/);
      expect(r.text).not.toMatch(/NOT tested on a public host|is a PUBLIC host/);
      expect(r.calls.some((c) => new URL(c.url).pathname === '/api/manage-config')).toBe(false);
    });

    test('the app\'s own host is never looked up and gets the app proofs, whatever rows exist (none of them holds a custom hostname id)', async () => {
      const db = { appUrl: 'https://public.example.test', hosts: [{ hostname: PUB, role: 'public', brand_id: 7 }] };
      const r = await prove({ host: PUB, db }, { YC_SESSION_KEY: KEY }, ['prove', '--host', PUB]);
      expect(r.conn.calls.some((q) => /FROM hosts/.test(q))).toBe(false);
      expect(r.text).toMatch(/✓ the host is an app host/);
      expect(r.text).not.toMatch(/is a PUBLIC host/);
    });

    test('a public row that is OFF is not a host this database names: no request', async () => {
      const db = { appUrl: APP, hosts: [{ hostname: PUB, role: 'public', status: 'off' }] };
      const r = await provePub({ db });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/not an active row of the hosts table/);
      expect(r.calls).toEqual([]);
    });

    test('a failure of this machine\'s network is named on a public host as on an app host', async () => {
      const r = await provePub({ dnsDown: true });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/Every one was THIS MACHINE'S NETWORK failing/);
    });
  });

  // ── a portal host: ours, whole, and the client portal only ──────────────────────
  describe('a portal host (the row\'s role is portal)', () => {
    const POR = 'portal.example.test';                       // its zone is example.test
    const PDB = (brand = 7) => ({ appUrl: APP, hosts: [{ hostname: HOST }, { hostname: POR, role: 'portal', brand_id: brand }, { hostname: 'public.example.test', role: 'public' }] });
    const porZones = (url) => {
      const q = new URL(url).searchParams;
      const hit = q.get('name') === 'example.test' && q.get('account.id') === ACCOUNT;
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result: hit ? [{ id: '0e'.repeat(16), name: 'example.test', status: 'active', plan: { name: 'Free Website' }, account: { id: ACCOUNT } }] : [] })) };
    };
    const GATE_PATHS = ['/', FD.PORTAL_PAGE, ...FD.PORTAL_404];
    // the net under every run: a request that carried the key went to the portal host or the app's own host, on the
    // diagnostic path exactly as written, to the portal host only over a NAMED family whose keyless question the app's
    // key gate answered earlier — and only after EVERY path of the portal's allowlist proof had been asked without it
    const keyNet = (r) => {
      expect(r.text).not.toMatch(/refused to send the session key/);
      r.calls.forEach((c, i) => {
        if (!c.key) return;
        expect([POR, new URL(APP).host]).toContain(new URL(c.url).host);
        expect(c.path).toMatch(FD.PUBLIC_KEY_PATH);
        expect(c.key).toBe(KEY);
        const before = r.calls.slice(0, i).filter((k) => new URL(k.url).host === POR && k.key === null);
        for (const p of GATE_PATHS) expect([p, before.some((k) => k.path === p)]).toEqual([p, true]);
        expect(r.calls.slice(0, i).some((k) => /\/workers\/routes$/.test(k.url))).toBe(true);
        expect(r.calls.slice(0, i).some((k) => /\/workers\/domains$/.test(new URL(k.url).pathname))).toBe(true);
        if (new URL(c.url).host !== POR) return;
        expect([4, 6]).toContain(c.family);
        expect(before.some((k) => k.family === c.family && k.path === FD.DIAG && k.gate === true)).toBe(true);
      });
      return r;
    };
    const provePor = (over = {}, deps = {}) => prove({ host: POR, kind: 'portal', portal: true, brand: 7, db: PDB(over.rowBrand === undefined ? 7 : over.rowBrand), ...over }, { YC_SESSION_KEY: KEY }, ['prove', '--host', POR], { runChild: fakeRunner(baseRules()).run, zones: porZones, ...deps }).then(keyNet);
    const porCalls = (r) => r.calls.filter((c) => new URL(c.url).host === POR);
    const noKeySent = (r) => {
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/No request carrying the session key was sent\.$/);
      expect(r.calls.filter((c) => c.key)).toEqual([]);
      expect(r.w.seenBodies).toEqual([]);
      expect(r.text).not.toContain(KEY);
    };
    const WHOLE = [{ pattern: `${POR}/*`, script: 'yc-front-door' }];

    test('the must-be-404 paths are the staff shell, its script, two staff APIs and the encoded way round the allowlist; the page and the script are the portal\'s own files', () => {
      expect([...FD.PORTAL_404]).toEqual(['/login', '/index.html', '/scripts.js', '/api/version', '/api/portal-access-admin/x', '/api/portal/..%2f..%2findex.html']);
      expect(Object.isFrozen(FD.PORTAL_404)).toBe(true);
      expect([FD.PORTAL_PAGE, FD.PORTAL_ASSET, FD.PORTAL_BRANDING]).toEqual(['/portal/login.html', '/portal/portal.js', '/api/portal/branding']);
      for (const f of [FD.PORTAL_PAGE, FD.PORTAL_ASSET]) expect(fs.existsSync(path.join(__dirname, '..', 'public', f))).toBe(true);
      // the branding route's two Cache-Control values, which the proof reads the brand from
      const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'portal.branding.js'), 'utf8');
      expect(src).toContain("res.set('Cache-Control', brandId == null ? 'public, max-age=300' : 'no-store');");
      expect(src).toContain("router.get('/api/portal/branding', brandingHandler);");
    });

    test('everything as the contract says → GO naming what is left by hand; the proofs asked only paths that exist on a portal host', async () => {
      const r = await provePor();
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe('GO — every proof passed through the portal host portal.example.test. Next: Fred: open https://portal.example.test/portal/login.html by hand — the brand\'s logo, then request a code (runbook, "A portal host")');
      expect(r.text).toMatch(/· portal\.example\.test is a PORTAL host \(brand 7\)/);
      expect(r.text).toMatch(/✓ portal\.example\.test\/\* → yc-front-door \(the whole hostname\), and without a key \/api\/readonly\/front-door answers 401 \(the app's key gate, through Cloudflare\) over IPv4: the session key may go there, over IPv4 only$/m);
      expect(r.text).toMatch(/✓ GET \/ is a 302 to \/portal\/, passed on unfollowed; \/portal\/login\.html is 200 html$/m);
      expect(r.text).toContain('✓ 404, as on a portal host they must be: /login  /index.html  /scripts.js  /api/version  /api/portal-access-admin/x  /api/portal/..%2f..%2findex.html');
      expect(r.text).toMatch(/✓ the host is a portal host/);
      expect(r.text).not.toMatch(/the host is an app host|the host is a public host|sign in at the host|runbook step 8|someone else's site/);
      // through the host: the diagnostic path (three forms), the allowlist proof, /p, the portal's script and the branding route — nothing else
      const SENT = [FD.DIAG, `${FD.DIAG}?x=%2F`, `${FD.DIAG}?a=1&a=2&b=%20x`];
      expect([...new Set(porCalls(r).map((c) => c.path))].sort()).toEqual([...SENT, ...GATE_PATHS, '/p', FD.PORTAL_ASSET, FD.PORTAL_BRANDING].sort());
      expect(porCalls(r).filter((c) => c.path === FD.PORTAL_ASSET)).toHaveLength(2);
      expect(porCalls(r).filter((c) => c.path === FD.PORTAL_BRANDING)).toHaveLength(2);
      expect(porCalls(r).filter((c) => c.path === '/scripts.js')).toHaveLength(1);          // once, for its 404 — never for its bytes
      // of the app's own host: the diagnostic path and the portal's script, for the byte comparison
      expect([...new Set(r.calls.filter((c) => new URL(c.url).host === 'app.example.test').map((c) => c.path))].sort()).toEqual([...SENT, FD.PORTAL_ASSET].sort());
      expect(r.text.match(/NOT applicable on a portal host: \/scripts\.js \(twice, and against the direct answer\)/g)).toHaveLength(1);
      expect(r.text.match(/NOT applicable on a portal host: GET \/p against the direct answer/g)).toHaveLength(1);
      expect(r.text).toMatch(/✓ GET \/p: 302 to the public host public\.example\.test, passed on unfollowed/);
      expect(r.text).toMatch(/✓ \/portal\/portal\.js twice: cf-cache-status ABSENT, ABSENT — not served from Cloudflare's cache/);
      expect(r.text).toMatch(/✓ \/portal\/portal\.js through the Worker is byte-for-byte the direct answer/);
      expect(r.text).toMatch(/✓ \/api\/portal\/branding twice: 200, cf-cache-status ABSENT, ABSENT — Cloudflare neither served nor stored it \(the app's own header there is "no-store"\)$/m);
      expect(r.text).toMatch(/✓ \/api\/portal\/branding carries Cache-Control "no-store": the app took the request for the portal of brand 7$/m);
      expect(r.text).toMatch(/NOT tested here: the portal in a browser .*before its first load of the host list — runbook, "A portal host", "What prove cannot see"\./);
      // the uploads and the client address are the app variant's proofs, unchanged
      expect(r.w.seenBodies.filter((b) => b.through && b.type === FD.PROOF_TYPE).map((b) => [b.chunked, b.bytes])).toEqual([[false, UP], [true, UP]]);
      expect(r.text).toMatch(/✓ IPv4: the client address through the Worker is this machine's public address, the same one the direct path reports/);
      expect(r.text).toMatch(/\?x=%2F {2}→ {2}200 \/api\/readonly\/front-door\?x=%2F/);
      expect(r.text).not.toContain(KEY);
      expect(r.text).not.toContain(MY_V4);
    }, 30000);

    test('the order: Cloudflare\'s routes and Custom Domains, the keyless question per family, the portal\'s allowlist without a key over the family that passed — and only then the first request with the key', async () => {
      const r = await provePor();
      const firstKey = r.calls.findIndex((c) => c.key);
      const pre = r.calls.slice(0, firstKey).filter((c) => new URL(c.url).host === POR);
      expect(pre.map((c) => [c.family, c.key, c.path])).toEqual([[4, null, FD.DIAG], [6, null, FD.DIAG], ...GATE_PATHS.map((p) => [4, null, p])]);
      expect(r.calls[firstKey]).toMatchObject({ family: 4, path: FD.DIAG });
      expect(r.calls.findIndex((c) => /\/workers\/routes$/.test(c.url))).toBeLessThan(r.calls.findIndex((c) => new URL(c.url).host === POR));
      expect(r.calls.filter((c) => new URL(c.url).host === 'api.cloudflare.com').every((c) => c.key === null)).toBe(true);
      // the encoded path went on the wire as written
      expect(pre.some((c) => c.path === '/api/portal/..%2f..%2findex.html')).toBe(true);
    }, 30000);

    test('IPv4 unreachable: the allowlist proof and every keyed request go over IPv6', async () => {
      const r = await provePor({ v6: true, keyless: (a, opts) => { if (opts.family === 4) throw Object.assign(new Error('x'), { code: 'EHOSTUNREACH' }); } });
      expectOneVerdict(r, true);
      expect(porCalls(r).filter((c) => GATE_PATHS.includes(c.path)).every((c) => c.family === 6)).toBe(true);
      expect([...new Set(porCalls(r).filter((c) => c.key).map((c) => c.family))]).toEqual([6]);
    }, 30000);

    // ── before ANY request carries the key ──
    test.each([
      ['no route and no Custom Domain', { cfRoutes: [] }, /^NO-GO — the whole hostname portal\.example\.test is not shown to go to yc-front-door: it has no Custom Domain naming the Worker and no route portal\.example\.test\/\* does — whatever the hostname's DNS record names would answer\. Add one \(runbook, "A portal host"\)\. No request/],
      ['only the diagnostic path is routed to our Worker', { cfRoutes: [{ pattern: `${POR}/api/readonly/front-door*`, script: 'yc-front-door' }] }, /the whole hostname portal\.example\.test is not shown to go to yc-front-door/],
      ['every path route of a public host', { cfRoutes: L.PUBLIC_ROUTE_PATHS.map((p) => ({ pattern: POR + p, script: 'yc-front-door' })) }, /the whole hostname \S+ is not shown/],
      ['<host>/* for http only', { cfRoutes: [{ pattern: `http://${POR}/*`, script: 'yc-front-door' }] }, /the whole hostname \S+ is not shown/],
      ['the whole route is another host\'s', { cfRoutes: [{ pattern: `x${POR}/*`, script: 'yc-front-door' }, { pattern: 'example.test/*', script: 'yc-front-door' }] }, /the whole hostname \S+ is not shown/],
      ['a Custom Domain of another HOST names our Worker', { cfRoutes: [], cfDomains: [{ hostname: 'www.example.test', service: 'yc-front-door' }] }, /the whole hostname \S+ is not shown/],
      ['<host>/* names another Worker', { cfRoutes: [{ pattern: `${POR}/*`, script: 'older-worker' }] }, /^NO-GO — a route of the zone that does not name yc-front-door might take requests for portal\.example\.test: portal\.example\.test\/\* → older-worker — whatever is behind it would answer them, and it is not known to lose to a route of ours\. Repoint or delete it \(runbook, "A portal host"\)\. No request/],
      ['<host>/* names no Worker', { cfRoutes: [{ pattern: `${POR}/*`, script: null }] }, /might take requests for \S+: \S+ → \(no Worker\) —/],
      ['ours is there, and a path route of the host names another Worker', { cfRoutes: [...WHOLE, { pattern: `${POR}/api/*`, script: 'older-worker' }] }, /might take requests for \S+: portal\.example\.test\/api\/\* → older-worker —/],
      // a route on ANY path of the host, not only the diagnostic one: whatever answers a path of this origin can read the client's login
      ['ours is there, and a route of one portal page names another Worker', { cfRoutes: [...WHOLE, { pattern: `${POR}/portal/home.html*`, script: 'brand-site' }] }, /^NO-GO — a route of the zone that does not name yc-front-door might take requests for portal\.example\.test: portal\.example\.test\/portal\/home\.html\* → brand-site —/],
      ['ours is there, and a route of one portal page names NO Worker', { cfRoutes: [...WHOLE, { pattern: `${POR}/portal/home.html*`, script: null }] }, /might take requests for \S+: portal\.example\.test\/portal\/home\.html\* → \(no Worker\) —/],
      ['ours is there, and a route of a path the portal does not even serve names another Worker', { cfRoutes: [...WHOLE, { pattern: `${POR}/blog/*`, script: 'brand-site' }] }, /might take requests for \S+: portal\.example\.test\/blog\/\* → brand-site —/],
      ['ours is there, and a wildcard-host route with a longer path names another Worker', { cfRoutes: [...WHOLE, { pattern: '*.example.test/portal/*', script: 'brand-site' }] }, /might take requests for \S+: \*\.example\.test\/portal\/\* → brand-site —/],
      ['ours is a wildcard-host /*, and another wildcard-host /* names another Worker (nothing outranks it)', { cfRoutes: [{ pattern: '*.example.test/*', script: 'yc-front-door' }, { pattern: '*example.test/*', script: 'brand-site' }] }, /might take requests for \S+: \*example\.test\/\* → brand-site —/],
      ['a Custom Domain is ours, and a wildcard-host /* names another Worker (a route runs before a Custom Domain)', { cfRoutes: [{ pattern: '*.example.test/*', script: 'brand-site' }], cfDomains: [{ hostname: POR, service: 'yc-front-door' }] }, /might take requests for \S+: \*\.example\.test\/\* → brand-site —/],
      ['a Custom Domain of the host names another Worker, ours routed', { cfDomains: [{ hostname: POR, service: 'brand-site' }] }, /^NO-GO — portal\.example\.test is a Custom Domain of another Worker: portal\.example\.test → brand-site — the key would go to it\. Remove that Custom Domain \(runbook, "A portal host"\)\. No request/],
      ['a Custom Domain of the host names no Worker', { cfDomains: [{ hostname: POR, service: null }] }, /is a Custom Domain of another Worker: \S+ → \(no Worker\)/],
      ['two Custom Domains of the host, one ours and one not', { cfDomains: [{ hostname: POR, service: 'yc-front-door' }, { hostname: POR, service: 'brand-site' }] }, /is a Custom Domain of another Worker/],
      ['Cloudflare refuses the route list', { cfRoutesReply: [403, { success: false }] }, /^NO-GO — the Worker routes of portal\.example\.test could not be read \(routes of example\.test unread \(HTTP 403\)\) — that the hostname goes to yc-front-door and to no other Worker was not shown\. No request/],
      ['Cloudflare refuses the Custom Domain list', { cfDomainsReply: [403, { success: false }] }, /^NO-GO — the Custom Domains of portal\.example\.test could not be read \(custom domains of example\.test unread \(HTTP 403\)\) — that no other Worker is the origin of the hostname was not shown\. No request/],
      ['Cloudflare answers the Custom Domain list with something else', { cfDomainsReply: [200, { success: true, result: null }] }, /the Custom Domains of \S+ could not be read/],
      ['Cloudflare\'s API does not answer', { cfDown: true }, /could not be read/],
      ['without a key the diagnostic path answers 404', { keylessStatus: 404 }, /over IPv4, portal\.example\.test\/api\/readonly\/front-door answered 404 without a key, not the app's 401/],
      ['without a key the diagnostic path answers 200', { keylessStatus: 200 }, /answered 200 without a key/],
      ['a bare 401 from whatever the DNS record names (no cf-ray)', { keyless: () => ({ status: 401, headers: {}, body: Buffer.from('Unauthorized') }) }, /answered 401 without a key but with no cf-ray header/],
      ['through Cloudflare, a 401 with another body', { keyless: (a) => { a.body = Buffer.from('{"error":"Unauthorized"}'); } }, /a body that is not the app's key gate's/],
      ['through Cloudflare, another Cache-Control', { keyless: (a) => { a.headers['cache-control'] = 'no-store'; } }, /with Cache-Control "no-store", not the app's/],
      ['the keyless question ends in a reset', { keylessThrows: true }, /asked without a key ended in ECONNRESET — not a missing network/],
    ])('refused, and NO request carried the session key: %s', async (_n, over, re) => {
      const r = await provePor(over);
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(re);
      // and the portal's allowlist was not even asked: the stage ended at the first question
      expect(porCalls(r).filter((c) => c.path !== FD.DIAG)).toEqual([]);
    });

    test('ours is the exact <host>/*, and a less specific wildcard-host /* names another Worker: ours wins (Cloudflare\'s "most specific pattern") — a ! line, and the run goes on', async () => {
      const r = await provePor({ cfRoutes: [...WHOLE, { pattern: '*.example.test/*', script: 'brand-site' }] });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/^ {2}! less specific route covering portal\.example\.test: \*\.example\.test\/\* → brand-site — not yc-front-door; portal\.example\.test\/\* → yc-front-door is the more specific pattern and wins for this host$/m);
    });

    test.each([['Portal'], ['portal '], ['PORTAL']])('a portal row whose role is written %j is a PORTAL host to the script, as it is to the app: the allowlist is asked first, and no app proof runs', async (role) => {
      const r = await provePor({ db: { appUrl: APP, hosts: [{ hostname: POR, role, brand_id: 7 }] } });
      expectOneVerdict(r, true);
      expect(porCalls(r).filter((c) => c.key).every((c) => FD.PUBLIC_KEY_PATH.test(c.path))).toBe(true);
      for (const p of GATE_PATHS) expect([p, porCalls(r).some((c) => c.path === p && !c.key)]).toEqual([p, true]);
    });

    test.each([
      ['pending', { status: 'pending' }, /^NO-GO — the Worker routes of portal\.example\.test could not be read \(zone example\.test is "pending" at Cloudflare, not active — its routes do nothing, so nothing of it counts as read\) — that the hostname goes/],
      ['another zone by name', { name: 'example.test.evil.test' }, /could not be read \(zone example\.test unread \(Cloudflare answered with another zone's name\)\)/],
    ])('a zone that is %s is a zone whose routes were NOT READ: nothing is asked of a portal host', async (_n, zone, re) => {
      const r = await provePor({}, { zones: (url) => { const a = JSON.parse(porZones(url).body.toString()); a.result = a.result.map((z) => ({ ...z, ...zone })); return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(a)) }; } });
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(re);
      expect(porCalls(r)).toEqual([]);
    });

    test('nothing at all is asked of the host until Cloudflare\'s lists say the whole hostname is the Worker\'s', async () => {
      for (const over of [{ cfRoutes: [] }, { cfRoutes: [{ pattern: `${POR}/*`, script: 'older-worker' }] }, { cfDomains: [{ hostname: POR, service: 'brand-site' }] }, { cfDomainsReply: [403, { success: false }] }, { cfRoutesReply: [403, { success: false }] }]) {
        const r = await provePor(over);
        noKeySent(r);
        expect(porCalls(r)).toEqual([]);
      }
    });

    test.each([
      ['a Custom Domain naming our Worker and no route', { cfRoutes: [], cfDomains: [{ hostname: POR, service: 'yc-front-door' }] }, /✓ the Custom Domain portal\.example\.test → yc-front-door \(the whole hostname\)/],
      ['a wildcard-hostname /* route naming our Worker', { cfRoutes: [{ pattern: '*.example.test/*', script: 'yc-front-door' }] }, /✓ \*\.example\.test\/\* → yc-front-door \(the whole hostname\)/],
      ['both a Custom Domain and the route', { cfDomains: [{ hostname: POR, service: 'yc-front-door' }] }, /✓ the Custom Domain portal\.example\.test, portal\.example\.test\/\* → yc-front-door/],
      ['a foreign route that cannot take the path, and another host\'s Custom Domain', { cfRoutes: [...WHOLE, { pattern: 'www.example.test/*', script: 'brand-site' }, { pattern: `x${POR}/*`, script: 'brand-site' }], cfDomains: [{ hostname: 'www.example.test', service: 'brand-site' }] }, /✓ portal\.example\.test\/\* → yc-front-door/],
    ])('NOT refused: %s', async (_n, over, re) => {
      const r = await provePor(over);
      expectOneVerdict(r, true);
      expect(r.text).toMatch(re);
    }, 30000);

    // ── the portal's allowlist, held through the front door, before the key ──
    const answer = (status, headers = {}, body = 'x') => ({ status, headers, body: Buffer.from(body) });
    test.each(FD.PORTAL_404.map((p) => [p]))('%s answering 200 — the staff app\'s answer — is a NO-GO naming the path, and NO request carried the session key', async (leak) => {
      const r = await provePor({ bend: (p) => (p === leak ? answer(200, { 'content-type': 'text/html' }, '<html>') : null) });
      noKeySent(r);
      expect(r.verdicts[0]).toBe(`NO-GO — portal.example.test does not answer as a portal host: ${leak} answered 200, not 404. A portal host serves the client portal and nothing else (routes/pageLanding.js); either the app does not know the host as one (the row is under a minute old, or an instance has not loaded the host list), or something else answers these paths. No request carrying the session key was sent.`);
    });

    test.each([
      ['a must-be-404 path answers 403', (p) => (p === '/index.html' ? answer(403) : null), /: \/index\.html answered 403, not 404\. A portal host/],
      ['a must-be-404 path redirects', (p) => (p === '/login' ? answer(302, { location: '/portal/' }) : null), /: \/login answered 302 to \/portal\/, not 404\. A portal host/],
      ['a must-be-404 path answers 204', (p) => (p === '/api/version' ? answer(204) : null), /\/api\/version answered 204, not 404/],
      ['a must-be-404 path does not answer', (p) => { if (p === '/scripts.js') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return null; }, /: \/scripts\.js: no answer \(ECONNRESET\)\. A portal host/],
      ['GET / answers 200 (the staff shell)', (p) => (p === '/' ? answer(200) : null), /: GET \/ answered 200, not 302 to \/portal\/\. A portal host/],
      ['GET / is a 302 to somewhere else', (p) => (p === '/' ? answer(302, { location: '/login' }) : null), /: GET \/ answered 302 to \/login, not 302 to \/portal\/\./],
      ['GET / is a 302 to the portal on another host', (p) => (p === '/' ? answer(302, { location: 'https://portal.example.test/portal/' }) : null), /GET \/ answered 302 to https:\/\/portal\.example\.test\/portal\/, not 302 to \/portal\/\./],
      ['GET / is a 301', (p) => (p === '/' ? answer(301, { location: '/portal/' }) : null), /GET \/ answered 301 to \/portal\/, not 302 to \/portal\//],
      ['GET / was followed by the Worker (200 html)', (p) => (p === '/' ? answer(200, { 'content-type': 'text/html' }) : null), /GET \/ answered 200, not 302/],
      ['the login page is a 404', (p) => (p === '/portal/login.html' ? answer(404) : null), /: GET \/portal\/login\.html answered 404, not 200 html\. A portal host/],
      ['the login page is a 404 that says it is html', (p) => (p === '/portal/login.html' ? answer(404, { 'content-type': 'text/html; charset=utf-8' }) : null), /: GET \/portal\/login\.html answered 404, not 200 html\. A portal host/],
      ['the login page is 200 but not html', (p) => (p === '/portal/login.html' ? answer(200, { 'content-type': 'application/json' }) : null), /GET \/portal\/login\.html answered 200, not 200 with an html body \(its Content-Type is not text\/html\)/],
      ['the login page is 200 with no Content-Type', (p) => (p === '/portal/login.html' ? answer(200) : null), /GET \/portal\/login\.html answered 200, not 200 with an html body/],
      ['the host answers everything as the staff app (it does not know the row)', (p) => (p === '/' ? answer(302, { location: '/login' }) : answer(200, { 'content-type': 'text/html' })), /: GET \/ answered 302 to \/login, not 302 to \/portal\/; \/login answered 200, not 404; \/index\.html answered 200, not 404; \/scripts\.js answered 200, not 404; \/api\/version answered 200, not 404; \/api\/portal-access-admin\/x answered 200, not 404; \/api\/portal\/\.\.%2f\.\.%2findex\.html answered 200, not 404\. A portal host/],
    ])('NO-GO before the key when %s', async (_n, bend, re) => {
      const r = await provePor({ bend });
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(/^NO-GO — portal\.example\.test does not answer as a portal host: /);
      expect(r.verdicts[0]).toMatch(re);
      expect(r.text).not.toMatch(/✓ 404, as on a portal host/);
    });

    test('text/html in any case and with a charset is html', async () => {
      const r = await provePor({ bend: (p) => (p === '/portal/login.html' ? answer(200, { 'content-type': 'Text/HTML; charset=UTF-8' }) : null) });
      expectOneVerdict(r, true);
    }, 30000);

    // ── past the gate: the proofs ──
    test.each([
      ['the mode is off', { j: (j) => { j.mode = 'off'; } }, /^ mode\.$/],
      ['the origin does not recognise the Worker', { j: (j) => { j.from_front_door = false; } }, /^ from_front_door\.$/],
      ['the origin sees another host', { j: (j) => { j.host = 'svc.run.app'; } }, /^ host\.$/],
      ['the origin calls the host an APP host', { kind: 'app' }, /^ host_kind\.$/],
      ['the origin calls the host a PUBLIC host', { kind: 'public' }, /^ host_kind\.$/],
      ['the origin does not know the host', { kind: 'unknown' }, /^ host_kind\.$/],
      ['the client address is not x-yc-client-ip', { j: (j) => { j.seen.x_yc_client_ip = '198.51.100.99'; } }, /^ client_ip IPv4\.$/],
      ['an upload arrives short', { truncate: true }, /^ upload with content-length, upload streamed \(chunked\)\.$/],
      ['Cloudflare\'s cache answered the portal\'s files (HIT)', { cache: 'HIT' }, /^ cache\.$/],
      ['only the SECOND answer for the script came from the cache', { assetCache: [null, 'HIT'] }, /^ cache\.$/],
      ['only the FIRST answer for the script was cacheable (MISS)', { assetCache: ['MISS', null] }, /^ cache\.$/],
      ['only the branding route is cached', { brandingCache: ['MISS', 'HIT'] }, /^ cache\.$/],
      ['the portal\'s script differs from the direct answer', { poison: true }, /^ cache\.$/],
      ['the portal\'s script is a 404 on both paths', { assetStatus: 404 }, /^ cache\.$/],
      ['the branding route fails the second time', { brandingStatus: [200, 503] }, /^ branding\.$/],
      ['the branding route fails the first time', { brandingStatus: [500, 200] }, /^ branding(, branding)?\.$/],
      ['a brand\'s portal answered as the FIRM\'s (public, max-age=300)', { brand: null }, /^ branding\.$/],
      ['the firm\'s portal answered as a brand\'s (no-store)', { rowBrand: null }, /^ branding\.$/],
      ['the branding route carries no Cache-Control', { brandingCc: null }, /^ branding\.$/],
      ['the Worker followed the redirect of /p', { followed: true }, /^ redirect\.$/],
      ['the path %2F reached the origin decoded', { j: (j) => { if (/x=%2F/.test(j.seen.path)) j.seen.path = '/api/readonly/front-door?x=/'; } }, /^ path %2F\.$/],
    ])('NO-GO when %s, naming exactly that proof', async (_n, over, re) => {
      const r = await provePor(over);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/proof\(s\) failed through portal\.example\.test:/);
      expect(r.verdicts[0].split('failed through portal.example.test:')[1]).toMatch(re);
    }, 30000);

    test('what each failure says', async () => {
      let r = await provePor({ cache: 'HIT' });
      expect(r.text).toMatch(/✗ cache: \/portal\/portal\.js twice: cf-cache-status HIT, HIT — Cloudflare's cache is in the path \(the Cache Rule for portal\.example\.test: runbook, "A portal host"\)/);
      expect(r.text).toMatch(/✗ cache: \/api\/portal\/branding twice: cf-cache-status HIT, HIT — Cloudflare's cache is in the path/);
      expect(r.text).not.toMatch(/runbook step 6/);
      r = await provePor({ brand: null });
      expect(r.text).toMatch(/✗ branding: \/api\/portal\/branding carries Cache-Control "public, max-age=300", not "no-store" — the app did not take the request for the portal of brand 7/);
      r = await provePor({ kind: 'app' });
      expect(r.text).toMatch(/✗ host_kind: the origin calls the host "app", not "portal" \(the hosts row is not yet read — wait a minute\)/);
      r = await provePor({ poison: true });
      expect(r.text).toMatch(/✗ cache: \/portal\/portal\.js differs from the direct answer \(200 \| 200\)/);
      r = await provePor({ followed: true });
      expect(r.text).toMatch(/✗ redirect: GET \/p answered 200 through the Worker — on a portal host it is a 302 to the public host or a 404/);
      r = await provePor({ brandingStatus: [200, 503] });
      expect(r.text).toMatch(/✗ branding: \/api\/portal\/branding answered 200, 503, not 200 twice/);
    }, 30000);

    test.each([['BYPASS'], ['DYNAMIC']])('cf-cache-status %s on the portal\'s files passes', async (cache) => {
      expectOneVerdict(await provePor({ cache }), true);
    }, 30000);

    test('the firm\'s own portal (a portal row with no brand): the branding route is the firm\'s, cacheable by its own header — said so', async () => {
      const r = await provePor({ rowBrand: null, brand: null });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe('GO — every proof passed through the portal host portal.example.test. Next: Fred: open https://portal.example.test/portal/login.html by hand — the firm\'s logo, then request a code (runbook, "A portal host")');
      expect(r.text).toMatch(/is a PORTAL host \(the firm's\)/);
      expect(r.text).toMatch(/✓ \/api\/portal\/branding twice: 200, cf-cache-status ABSENT, ABSENT — Cloudflare neither served nor stored it \(the app's own header there is "public, max-age=300": a browser may keep the firm's answer five minutes, by design\)$/m);
      expect(r.text).toMatch(/✓ \/api\/portal\/branding carries Cache-Control "public, max-age=300": the app took the request for the firm's portal$/m);
    }, 30000);

    test('the branding header is compared without regard to case and spaces', async () => {
      expectOneVerdict(await provePor({ brandingCc: 'No-Store' }), true);
      expectOneVerdict(await provePor({ rowBrand: null, brand: null, brandingCc: 'public,max-age=300' }), true);
    }, 30000);

    test('/p answering 404 (no public host to send it to) is untested, not a failure; any other answer is', async () => {
      let r = await provePor({ bend: (p) => (p === '/p' ? answer(404) : null) });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/· GET \/p: 404 — there is no public host to send it to; untested/);
      for (const a of [answer(302, { location: '/portal/' }), answer(302, { location: 'https://public.example.test/other' }), answer(302, { location: 'http://public.example.test/p' }), answer(301, { location: 'https://public.example.test/p' }), answer(302)]) {
        r = await provePor({ bend: (p) => (p === '/p' ? a : null) });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(/failed through portal\.example\.test: redirect\.$/);
      }
    }, 30000);

    test('only the diagnostic path AS WRITTEN carries the key on a portal host; the four other forms are not sent, and say why', async () => {
      const r = await provePor();
      for (const p of [`/${FD.DIAG}`, '/api/readonly/a/../front-door', `${FD.DIAG}/%2e%2e/front-door`, '/api/readonly/%66ront-door']) {
        expect(r.calls.some((c) => c.path === p)).toBe(false);
        expect(r.text).toContain(`${p}  →  not sent: on a portal host the session key goes only to /api/readonly/front-door as written; the app answers every other path there 404 or as the portal`);
      }
      expect(r.calls.filter((c) => c.key && !FD.PUBLIC_KEY_PATH.test(c.path))).toEqual([]);
      // every keyless proof was asked WITHOUT the key
      expect(r.calls.filter((c) => [...GATE_PATHS, '/p', FD.PORTAL_ASSET, FD.PORTAL_BRANDING].includes(c.path)).every((c) => c.key === null)).toBe(true);
    }, 30000);

    test.each([
      [404, /^NO-GO — portal\.example\.test\/api\/readonly\/front-door answered 404 with the key — on a portal host the route answers only a request the app takes as the front door's: the secrets differ or the mode is off, or the app no longer knows the host as a portal host\.$/],
      [503, /answered 503 \(the Worker is routed but lacks a secret\)/],
      [401, /answered 401 \(YC_SESSION_KEY is not a live session key\)/],
      [403, /answered 403 \(the session key in YC_SESSION_KEY lacks the sql\.ro scope/],
    ])('past the gates, the diagnostic path answering %i WITH the key is a NO-GO that says why', async (status, re) => {
      const r = await provePor({ status });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      expect(porCalls(r).filter((c) => c.key)).toHaveLength(1);
    });

    test('the sender names a portal host in its refusals, and holds it to the public host\'s two rules', async () => {
      const sent = [];
      const ctx = { req: async (url, opts) => { sent.push({ url, opts }); return { status: 200, headers: {}, body: Buffer.alloc(0) }; } };
      const send = FD.keyedSender(ctx, KEY, { origin: `https://${POR}`, families: [4], what: 'portal' });
      let err = await send(`https://${POR}/portal/login.html`, { family: 4 }).catch((e) => e);
      expect(err).toBeInstanceOf(L.Stop);
      expect(err.message).toBe('refused to send the session key to the path /portal/login.html of a portal host — it goes only to /api/readonly/front-door, as written. Nothing was sent for it');
      err = await send(`https://${POR}${FD.DIAG}`, { family: 6 }).catch((e) => e);
      expect(err.message).toMatch(/^refused to send the session key to a portal host over IPv6 — it goes only over a family whose keyless question the app's key gate answered \(IPv4\)/);
      err = await send(`https://${POR}${FD.DIAG}`).catch((e) => e);
      expect(err.message).toMatch(/^refused to send the session key to a portal host without naming an address family/);
      expect(sent).toEqual([]);
      await send(`https://${POR}${FD.DIAG}?x=1`, { family: 4 });
      expect(sent).toHaveLength(1);
      // any label that is not a kind is a public host's: both rules
      const pub = FD.keyedSender(ctx, KEY, { origin: `https://${POR}`, families: [4], what: 'staff' });
      expect((await pub(`https://${POR}/x`, { family: 4 }).catch((e) => e)).message).toMatch(/of a public host/);
    });

    test('the ROW decides: a portal row that is off is not a host this database names; an APP row whose origin answers "portal" gets the app proofs and fails host_kind', async () => {
      let r = await prove({ host: POR, kind: 'portal', portal: true, db: { appUrl: APP, hosts: [{ hostname: POR, role: 'portal', status: 'off' }] } }, { YC_SESSION_KEY: KEY }, ['prove', '--host', POR], { runChild: fakeRunner(baseRules()).run, zones: porZones });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/not an active row of the hosts table/);
      expect(r.calls).toEqual([]);
      r = await prove({ kind: 'portal' });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/failed through firm\.example-platform\.test: host_kind\.$/);
      expect(r.text).toMatch(/\/scripts\.js twice/);
      expect(r.text).not.toMatch(/is a PORTAL host|NOT applicable on a portal host/);
    }, 30000);

    test('a failure of this machine\'s network is named on a portal host as on an app host', async () => {
      const r = await provePor({ dnsDown: true });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/Every one was THIS MACHINE'S NETWORK failing/);
    });
  });

  // ── a FIRM's whole public host (the crossover) ──
  describe('a public host of the FIRM (a public row with no brand): the whole hostname, the landing boundary without a key, then the key', () => {
    const S = require('../scripts/front-door/stubCloudflareApi');
    const APEX = 'firm-site.test';
    const WWW = 'www.firm-site.test';
    const OFFICE = 'office.firm-site.test';                     // a routed APP host of the same zone
    const APP_HOST = new URL(APP).host;
    const rows = (more = []) => [{ hostname: OFFICE }, { hostname: APEX, role: 'public', is_primary: 1 }, { hostname: WWW, role: 'public', redirect_to_primary: 1 }, { hostname: 'brand.other-site.test', role: 'public', brand_id: 7, is_primary: 1 }, ...more];
    const ALL_ROUTES = [APEX, WWW, OFFICE].map((h) => ({ pattern: `${h}/*`, script: 'yc-front-door' }));
    const firmZones = (url) => {
      const q = new URL(url).searchParams;
      const hit = q.get('name') === 'firm-site.test' && q.get('account.id') === ACCOUNT;
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result: hit ? [{ id: '0d'.repeat(16), name: 'firm-site.test', status: 'active', plan: { name: 'Free Website' }, account: { id: ACCOUNT } }] : [] })) };
    };
    const BOUNDARY = [...FD.FIRM_DEAD_ENDS, FD.FIRM_OPEN, FD.FIRM_ASSET];
    const CSS = 'body{color:#123}';
    const SHELL = 'console.log("shell")';

    /** The firm's hosts as the app answers them (the stand-in's copy of routes/pageLanding.js decides what is dead, redirected or served). */
    function firmWorld(target, over = {}) {
      const seenBodies = [];
      const count = {};
      const reply = (status, obj, headers = {}) => ({ status, headers, body: Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)) });
      const request = async (url, opts = {}) => {
        const u = new URL(url);
        const p = opts.rawPath != null ? opts.rawPath : u.pathname + u.search;
        const method = opts.method || 'GET';
        const key = (opts.headers || {})['x-readonly-api-key'] || null;
        if (u.host === 'api.cloudflare.com') {
          if (/\/subdomain$/.test(u.pathname)) return reply(200, { success: true, result: { enabled: false, previews_enabled: false } });
          if (/\/workers\/domains$/.test(u.pathname)) return over.cfDomainsReply ? reply(...over.cfDomainsReply) : reply(200, { success: true, result: over.cfDomains || [] });
          if (/\/workers\/routes$/.test(u.pathname)) return over.cfRoutesReply ? reply(...over.cfRoutesReply) : reply(200, { success: true, result: over.cfRoutes || ALL_ROUTES });
          return reply(404, { success: false });
        }
        if (u.host === 'www.cloudflare.com') return reply(200, u.pathname === '/ips-v4' ? Array.from({ length: 12 }, (_, i) => `173.245.${48 + i}.0/24`).join('\n') : '2400:cb00::/32\n2606:4700::/32');
        const through = u.host === target;
        if (through && opts.family === 6 && !over.v6) throw Object.assign(new Error('no route'), { code: 'ENETUNREACH' });
        if (u.host === OFFICE) {
          // the routed app host: asked one path, never with the key
          if (p !== '/scripts.js') return reply(404, 'not found', { 'cf-ray': 'x' });
          if (over.crossPoison) return reply(404, 'Not found', { 'cache-control': 'no-store', 'cf-ray': 'x' });
          return reply(over.crossStatus || 200, over.crossBytes || SHELL, over.appNoCf ? {} : { 'cf-ray': 'x' });
        }
        if (!through && u.host !== APP_HOST) return noRequest(url);
        if (!through && p === '/scripts.js') return reply(200, SHELL);
        if (!through && p === FD.FIRM_ASSET) return reply(over.directAsset || 200, CSS);
        if (through) {
          const n = (count[`${method} ${p}`] = (count[`${method} ${p}`] || 0) + 1);
          if (over.bend) { const b = await over.bend(p, { method, key, n, family: opts.family }, reply); if (b) return b; }
          const a = S.landingHostAnswer(method, p, { deadUrl: over.deadUrl || null, canonical: over.canonical || null });
          if (a) return { status: a.status, headers: { ...a.headers, 'cf-ray': 'x' }, body: Buffer.from(a.text) };
          if (p === FD.FIRM_OPEN) return reply(200, { firm: 'x' }, { 'cf-ray': 'x', ...(over.openCache ? { 'cf-cache-status': over.openCache[n - 1] } : {}) });
          if (p === FD.FIRM_ASSET) return reply(200, over.poison ? 'other{}' : CSS, { 'cf-ray': 'x', ...(over.assetCache ? { 'cf-cache-status': over.assetCache[n - 1] } : {}) });
        }
        if (!p.startsWith(FD.DIAG)) return reply(404, 'not found');
        if (!key) {
          const a = { status: 401, headers: { 'cache-control': 'no-store, no-transform', ...(through ? { 'cf-ray': 'x' } : {}) }, body: Buffer.from(JSON.stringify({ error: FD.APP_NO_KEY_ERROR })) };
          return through && over.keyless ? (over.keyless(a, opts) || a) : a;
        }
        if (key !== KEY) return reply(401, { error: 'Invalid readonly API key' });
        let body = null;
        if (method === 'POST') {
          let buf = opts.body;
          if (buf && buf.stream) { const cs = []; for await (const c of buf.stream) cs.push(c); buf = Buffer.concat(cs); }
          seenBodies.push({ through, type: (opts.headers || {})['content-type'], bytes: buf.length });
          body = { bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
        }
        const j = {
          ok: true, commit: 'c'.repeat(40), mode: 'accept', from_front_door: through, host: through ? target : u.host, host_kind: through ? 'public' : 'app',
          client_ip: MY_V4, req_ip: through ? CF_V4 : MY_V4, socket: { address: '169.254.1.1', loopback: false },
          seen: {
            method, path: p, host_header: 'svc-abc123-ue.a.run.app', x_original_host: through ? target : null, x_forwarded_host: null,
            x_yc_client_ip: through ? MY_V4 : null, cf_connecting_ip: null, x_forwarded_for: through ? [MY_V4, CF_V4] : [MY_V4], x_forwarded_proto: 'https',
            cf_worker: through ? 'firm-site.test' : null, cf_ray_present: through, content_length: Buffer.isBuffer(opts.body) ? String(opts.body.length) : null,
            transfer_encoding: opts.body && opts.body.stream ? 'chunked' : null, content_type: (opts.headers || {})['content-type'] || null, secret_header_present: false,
          },
          body,
        };
        if (through && over.j) over.j(j);
        return reply(200, j, through ? { 'cf-ray': 'x' } : {});
      };
      return { request, seenBodies };
    }

    const run = async (target, over = {}, env = { YC_SESSION_KEY: KEY }) => {
      const w = firmWorld(target, target === WWW && !('canonical' in over) ? { ...over, canonical: APEX } : over);
      const calls = [];
      const request = async (url, opts = {}) => {
        const c = { url, host: new URL(url).host, family: opts.family || null, key: (opts.headers || {})['x-readonly-api-key'] || null, method: opts.method || 'GET', path: opts.rawPath != null ? opts.rawPath : new URL(url).pathname + new URL(url).search, gate: false };
        calls.push(c);
        const res = await w.request(url, opts);
        c.gate = !c.key && FD.notOurKeyGate(res) === null;
        c.status = res.status;
        return res;
      };
      const conn = fakeConn({ appUrl: APP, hosts: over.rows || rows() });
      const r = await runMain(['prove', '--host', target, '--config', configFile()], { runChild: fakeRunner(baseRules()).run, request, env, uploadBytes: UP, connect: async () => conn, zones: firmZones });
      const out = { ...r, w, calls, target };
      // THE NET under every run: a request with the key went to the target or to the app's own host, to the diagnostic
      // path exactly as written; to the target only over a named family whose KEYLESS question the app's key gate had
      // answered, and only after Cloudflare's routes and Custom Domains were read and EVERY path of the landing
      // boundary had been asked without it. On a row that redirects, every keyed request to the target is a POST.
      expect(r.text).not.toMatch(/refused to send the session key/);
      expect(r.text).not.toContain(KEY);
      calls.forEach((c, i) => {
        if (!c.key) return;
        expect([target, APP_HOST]).toContain(c.host);
        expect(c.path).toMatch(FD.PUBLIC_KEY_PATH);
        expect(c.key).toBe(KEY);
        if (c.host !== target) return;
        const before = calls.slice(0, i);
        expect(before.some((k) => /\/workers\/routes$/.test(k.url))).toBe(true);
        expect(before.some((k) => /\/workers\/domains$/.test(new URL(k.url).pathname))).toBe(true);
        expect([4, 6]).toContain(c.family);
        expect(before.some((k) => k.host === target && !k.key && k.family === c.family && k.path === FD.DIAG && k.gate === true)).toBe(true);
        if (over.brandRow) return;
        for (const p of BOUNDARY) expect([p, before.some((k) => k.host === target && !k.key && k.method === 'GET' && k.path === p)]).toEqual([p, true]);
        if (target === WWW && over.canonical !== null) expect(c.method).toBe('POST');
      });
      return out;
    };
    const noKeySent = (r) => {
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/No request carrying the session key was sent\.$/);
      expect(r.calls.filter((c) => c.key)).toEqual([]);
      expect(r.w.seenBodies).toEqual([]);
    };
    const through = (r) => r.calls.filter((c) => c.host === r.target);

    test('the paths the boundary asks: five dead ends, one allowlisted read, one file Cloudflare caches by extension — as the stand-in\'s copy of the allowlist answers them, and as the source has them', () => {
      expect([...FD.FIRM_DEAD_ENDS]).toEqual(['/', '/login', '/index.html', '/scripts.js', '/api/version']);
      expect(Object.isFrozen(FD.FIRM_DEAD_ENDS)).toBe(true);
      expect([FD.FIRM_OPEN, FD.FIRM_ASSET, FD.CROSS_HOST_PATH, FD.FIRM_RUNBOOK]).toEqual(['/api/manage-config', '/theme.css', '/scripts.js', 'runbook, "The firm\'s own hosts (4lsg.com, www)"']);
      for (const p of FD.FIRM_DEAD_ENDS) expect(S.landingHostAnswer('GET', p)).toMatchObject({ status: 404, headers: { 'cache-control': 'no-store' } });
      for (const p of [FD.FIRM_OPEN, FD.FIRM_ASSET]) expect(S.landingHostAnswer('GET', p)).toBe(null);
      expect(FD.FIRM_DEAD_ENDS).toContain(FD.CROSS_HOST_PATH);
      expect(fs.existsSync(path.join(__dirname, '..', 'public', 'theme.css'))).toBe(true);
      const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'pageLanding.js'), 'utf8');
      const allow = src.slice(src.indexOf('function landingAllowed(req) {'), src.indexOf('\n}\n', src.indexOf('function landingAllowed(req) {')));
      expect(allow).toContain("if (p === '/theme.css')              return isRead;");
      expect(allow).toContain("if (p === '/api/manage-config')      return isRead;");
      // none of the dead ends is on the allowlist by name
      for (const p of ['/login', '/index.html', '/scripts.js', '/api/version']) expect(allow).not.toContain(`'${p}'`);
    });

    test('the stand-in\'s redirecting host is the app\'s canonicalize step: a GET / HEAD is a 302 to the same URL on the primary, no-store, the allowlisted reads included — a POST is not', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'pageLanding.js'), 'utf8');
      const step = "      if (canonicalize && (req.method === 'GET' || req.method === 'HEAD')) {\n        res.set('Cache-Control', 'no-store');\n        return res.redirect(302, 'https://' + groupPrimary + req.originalUrl);\n      }";
      expect(src).toContain(step);
      expect(src).toContain('const canonicalize = publicHosts.redirectsToPrimary(host);');
      expect(src).toContain('const groupPrimary = publicHosts.primaryOfGroup(host) || lHosts[0];');
      // …and it stands BEFORE the allowlist is acted on, so an allowlisted GET is redirected too
      expect(src.indexOf(step)).toBeLessThan(src.indexOf('      if (allowed) {\n        if (isCredentialedPath(req.path)) {'));
      expect(src.indexOf(step)).toBeGreaterThan(0);
      const a = (m, u) => S.landingHostAnswer(m, u, { canonical: 'firm-site.test', deadUrl: 'https://site.test/' });
      for (const u of ['/', '/scripts.js', '/api/manage-config?x=1', '/theme.css', FD.DIAG]) {
        expect(a('GET', u)).toEqual({ status: 302, text: '', headers: { 'cache-control': 'no-store', location: 'https://firm-site.test' + u } });
        expect(a('HEAD', u)).toMatchObject({ status: 302, headers: { location: 'https://firm-site.test' + u } });
      }
      expect(a('POST', FD.DIAG)).toBe(null);
      expect(a('POST', '/login')).toMatchObject({ status: 303, headers: { location: 'https://site.test/' } });
      expect(S.landingHostAnswer('POST', FD.DIAG, { canonical: 'firm-site.test', fromFrontDoor: false })).toMatchObject({ status: 404 });
      expect(S.landingHostAnswer('GET', '/theme.css?v=2')).toBe(null);
      expect(S.landingHostAnswer('POST', '/theme.css')).toMatchObject({ status: 404 });
      expect(S.landingHostAnswer('GET', '/theme.css/x')).toMatchObject({ status: 404 });
    });

    test('the primary: everything as it should be → GO naming what is left by hand; only landing paths and the diagnostic path were asked', async () => {
      const r = await run(APEX);
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe('GO — every proof passed through the firm\'s public host firm-site.test. Next: Fred: open a booking link, a form and a manage link on firm-site.test by hand (runbook, "The firm\'s own hosts (4lsg.com, www)")');
      expect(r.text).toMatch(/· firm-site\.test is a PUBLIC host of the firm \(no brand\): the app answers every path of it as a landing host — the whole hostname is shown to go to the Worker, then the landing boundary is asked without a key, and the session key goes to \/api\/readonly\/front-door only$/m);
      expect(r.text).toMatch(/✓ firm-site\.test\/\* → yc-front-door \(the whole hostname\), and without a key \/api\/readonly\/front-door answers 401 \(the app's key gate, through Cloudflare\) over IPv4: the session key may go there, over IPv4 only$/m);
      expect(r.text).toContain('✓ dead ends, as on a landing host (a 302 to a site or a 404, each no-store, never a 200): /  /login  /index.html  /scripts.js  /api/version');
      expect(r.text).not.toMatch(/arrived as a 302/);
      expect(r.text).toMatch(/✓ \/api\/manage-config twice: 200, cf-cache-status ABSENT, ABSENT — the landing allowlist serves it, not Cloudflare's cache$/m);
      expect(r.text).toMatch(/✓ \/theme\.css twice: 200, cf-cache-status ABSENT, ABSENT — not served from Cloudflare's cache, and byte-for-byte the app's own$/m);
      expect(r.text).toMatch(/✓ the host is a public host, and its row carries no brand: the firm's own$/m);
      expect(r.text).toMatch(/✓ cross-host: firm-site\.test\/scripts\.js answered 404 \(its own answer\), and the app host office\.firm-site\.test asked next got the 200 the app's own host gives, byte for byte — the public host's answer did not reach it$/m);
      expect(r.text).toMatch(/· NOT asked again: that a redirect passes unfollowed — the 302s of the landing boundary above arrived as 302s\./);
      expect(r.text).toMatch(/· NOT tested here: a booking page, a form and a manage page in a browser, and an address or a short link of the firm's own on firm-site\.test/);
      expect(r.text).not.toMatch(/someone else's site|the brand's own site|PORTAL|sign in at the host|EXCEPT|REDIRECTS/);
      // through the host: the diagnostic path (as written and two query forms) and the boundary's paths — nothing else
      expect([...new Set(through(r).map((c) => c.path))].sort()).toEqual([FD.DIAG, `${FD.DIAG}?x=%2F`, `${FD.DIAG}?a=1&a=2&b=%20x`, ...BOUNDARY].sort());
      expect(through(r).filter((c) => c.path === FD.FIRM_OPEN)).toHaveLength(2);
      expect(through(r).filter((c) => c.path === FD.FIRM_ASSET)).toHaveLength(2);
      // the four forms that are not the path as written were not sent with the key
      expect(r.text.match(/→ {2}not sent: on a public host the session key goes only to \/api\/readonly\/front-door as written; the app answers every other path there as a landing host/g)).toHaveLength(4);
      expect(r.text).toMatch(/\?x=%2F {2}→ {2}200 \/api\/readonly\/front-door\?x=%2F/);
      // the routed app host: asked once, one path, no key; the app's own host: the diagnostic path, the css and the script
      expect(r.calls.filter((c) => c.host === OFFICE).map((c) => [c.path, c.key, c.method])).toEqual([['/scripts.js', null, 'GET']]);
      expect([...new Set(r.calls.filter((c) => c.host === APP_HOST).map((c) => c.path))].sort()).toEqual([FD.DIAG, `${FD.DIAG}?x=%2F`, `${FD.DIAG}?a=1&a=2&b=%20x`, FD.FIRM_ASSET, '/scripts.js'].sort());
      expect(r.w.seenBodies.filter((b) => b.through && b.type === FD.PROOF_TYPE).map((b) => b.bytes)).toEqual([UP, UP]);
      expect(r.text).not.toContain(MY_V4);
    }, 30000);

    test('the order: Cloudflare\'s lists, the keyless question per family by GET, every boundary path without a key over the family that passed — and only then the first request with the key', async () => {
      const r = await run(APEX);
      const firstKey = r.calls.findIndex((c) => c.key);
      const pre = r.calls.slice(0, firstKey).filter((c) => c.host === APEX);
      expect(pre.map((c) => [c.family, c.method, c.path])).toEqual([[4, 'GET', FD.DIAG], [6, 'GET', FD.DIAG], ...FD.FIRM_DEAD_ENDS.map((p) => [4, 'GET', p]), [4, 'GET', FD.FIRM_OPEN], [4, 'GET', FD.FIRM_OPEN], [4, 'GET', FD.FIRM_ASSET], [4, 'GET', FD.FIRM_ASSET]]);
      expect(pre.every((c) => c.key === null)).toBe(true);
      expect(r.calls[firstKey]).toMatchObject({ host: APEX, family: 4, path: FD.DIAG, method: 'GET' });
      expect(r.calls.findIndex((c) => /\/workers\/routes$/.test(c.url))).toBeLessThan(r.calls.findIndex((c) => c.host === APEX));
      expect(r.calls.filter((c) => c.host === 'api.cloudflare.com' || c.host === OFFICE).every((c) => c.key === null)).toBe(true);
    }, 30000);

    test('dead ends that send the visitor to the firm\'s site (a 302 to an absolute URL, no-store) pass, counted as passed on unfollowed', async () => {
      const r = await run(APEX, { deadUrl: 'https://site.example.test/' });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/\/api\/version — 5 arrived as a 302, passed on unfollowed$/m);
      expect(r.text).toMatch(/✓ cross-host: firm-site\.test\/scripts\.js answered 302 \(its own answer\)/);
    }, 30000);

    test('IPv4 unreachable: the boundary and every keyed request go over IPv6', async () => {
      const r = await run(APEX, { v6: true, keyless: (a, opts) => { if (opts.family === 4) throw Object.assign(new Error('x'), { code: 'EHOSTUNREACH' }); } });
      expectOneVerdict(r, true);
      expect(through(r).filter((c) => BOUNDARY.includes(c.path)).every((c) => c.family === 6)).toBe(true);
      expect([...new Set(through(r).filter((c) => c.key).map((c) => c.family))]).toEqual([6]);
    }, 30000);

    // ── before ANY request carries the key ──
    const others = [{ pattern: `${WWW}/*`, script: 'yc-front-door' }, { pattern: `${OFFICE}/*`, script: 'yc-front-door' }];
    const ans = (status, text, headers = {}) => ({ status, headers: { 'cf-ray': 'x', ...headers }, body: Buffer.from(text) });
    test.each([
      ['no route of the host', { cfRoutes: others }, /^NO-GO — the whole hostname firm-site\.test is not shown to go to yc-front-door: no route firm-site\.test\/\* names it — whatever the hostname's DNS record names would answer\. Add the route \(runbook, "The firm's own hosts \(4lsg\.com, www\)"\)\. No request/],
      ['only a brand\'s path routes', { cfRoutes: L.PUBLIC_ROUTE_PATHS.map((p) => ({ pattern: APEX + p, script: 'yc-front-door' })) }, /is not shown to go to yc-front-door: no route firm-site\.test\/\* names it \(only firm-site\.test\/b\/\*, /],
      ['only www\'s route (another host\'s)', { cfRoutes: [{ pattern: `${WWW}/*`, script: 'yc-front-door' }] }, /no route firm-site\.test\/\* names it —/],
      ['a Custom Domain of our own Worker and no route: the undo would be gone', { cfRoutes: others, cfDomains: [{ hostname: APEX, service: 'yc-front-door' }] }, /^NO-GO — firm-site\.test is a Custom Domain of yc-front-door — a Custom Domain replaces the hostname's DNS record, and that record is the way back to Cloud Run\. Remove it; the host takes the route firm-site\.test\/\* and a proxied record \(runbook, "The firm's own hosts \(4lsg\.com, www\)"\)\. No request/],
      ['a Custom Domain of our own Worker beside the route', { cfDomains: [{ hostname: APEX, service: 'yc-front-door' }] }, /is a Custom Domain of yc-front-door — a Custom Domain replaces the hostname's DNS record/],
      ['a Custom Domain of another Worker', { cfDomains: [{ hostname: APEX, service: 'old-site' }] }, /^NO-GO — firm-site\.test is a Custom Domain of another Worker: firm-site\.test → old-site — the key would go to it\./],
      ['<host>/* names another Worker', { cfRoutes: [{ pattern: `${APEX}/*`, script: 'old-site' }, ...others] }, /^NO-GO — a route of the zone that does not name yc-front-door might take requests for firm-site\.test: firm-site\.test\/\* → old-site —/],
      ['ours is there, and a path of the host names another Worker', { cfRoutes: [...ALL_ROUTES, { pattern: `${APEX}/blog/*`, script: 'old-site' }] }, /might take requests for firm-site\.test: firm-site\.test\/blog\/\* → old-site —/],
      ['ours is there, and a path of the host names no Worker', { cfRoutes: [...ALL_ROUTES, { pattern: `${APEX}/static/*`, script: null }] }, /might take requests for \S+: firm-site\.test\/static\/\* → \(no Worker\) —/],
      ['the routes cannot be read', { cfRoutesReply: [403, { success: false }] }, /^NO-GO — the Worker routes of firm-site\.test could not be read /],
      ['the Custom Domains cannot be read', { cfDomainsReply: [403, { success: false }] }, /^NO-GO — the Custom Domains of firm-site\.test could not be read /],
      ['without a key the diagnostic path answers 404', { keyless: () => ans(404, 'Not found') }, /^NO-GO — over IPv4, firm-site\.test\/api\/readonly\/front-door answered 404 without a key, not the app's 401 — whatever answered is not shown to be the app/],
      ['without a key it answers 401 with no cf-ray (the record is not proxied)', { keyless: (a) => ({ ...a, headers: { 'cache-control': 'no-store, no-transform' } }) }, /answered 401 without a key but with no cf-ray header/],
      ['without a key it answers a 302 (the row redirects, and the script did not know)', { keyless: () => ans(302, '', { location: 'https://elsewhere.test/', 'cache-control': 'no-store' }) }, /answered 302 without a key, not the app's 401/],
    ])('%s → NO-GO, and no request carried the key — nor was any boundary path asked', async (_n, over, re) => {
      const r = await run(APEX, over);
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(re);
      expect(through(r).filter((c) => BOUNDARY.includes(c.path))).toEqual([]);
    });

    test.each(FD.FIRM_DEAD_ENDS.map((p) => [p]))('the staff app answers %s with a 200 through the host: not a landing host → NO-GO before the key', async (p) => {
      const r = await run(APEX, { bend: (q, o) => (q === p && !o.key ? ans(200, '<html>') : null) });
      noKeySent(r);
      const hint = p === '/' || p === '/login' ? ' \\(a 200: the firm has bound an address or a page to it on this host, or the staff app answers\\)' : ' \\(a 200: a file or a route of the staff app — the app does not take the host for a landing host\\)';
      expect(r.verdicts[0]).toMatch(new RegExp(`^NO-GO — firm-site\\.test does not answer as a public host of the firm: ${p.replace(/[.\/]/g, '\\$&')} answered 200 with Cache-Control "", not a landing host's dead end \\(a 302 to a site or a 404, no-store\\)${hint}\\. A public host serves the landing allowlist`));
      // every path of the boundary was still asked: the line names all that were wrong, not the first
      for (const b of BOUNDARY) expect([b, through(r).some((c) => c.path === b)]).toEqual([b, true]);
    });

    test.each([
      ['a dead end without no-store', (q) => (q === '/index.html' ? ans(404, 'Not found', { 'cache-control': 'public, max-age=60' }) : null), /\/index\.html answered 404 with Cache-Control "public, max-age=60", not a landing host's dead end/],
      ['a dead end that is a 302 to a path, not to a site', (q) => (q === '/' ? ans(302, '', { location: '/login', 'cache-control': 'no-store' }) : null), /\/ answered 302 to \/login with Cache-Control "no-store", not a landing host's dead end/],
      ['a dead end that is a 301', (q) => (q === '/login' ? ans(301, '', { location: 'https://site.test/', 'cache-control': 'no-store' }) : null), /\/login answered 301 to https:\/\/site\.test\/ with Cache-Control "no-store", not a landing host's dead end/],
      ['a dead end that does not answer', (q) => { if (q === '/api/version') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return null; }, /\/api\/version: no answer \(ECONNRESET\)/],
      ['the allowlisted read is a 404', (q) => (q === FD.FIRM_OPEN ? ans(404, 'Not found', { 'cache-control': 'no-store' }) : null), /\/api\/manage-config answered 404, 404, not 200 twice/],
      ['the allowlisted read fails the second time', (q, o) => (q === FD.FIRM_OPEN && o.n === 2 ? ans(502, 'bad') : null), /\/api\/manage-config answered 200, 502, not 200 twice/],
      ['the allowlisted read does not answer', (q) => { if (q === FD.FIRM_OPEN) throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' }); return null; }, /\/api\/manage-config: no answer \(ETIMEDOUT\)/],
      ['the css is a 404 (the allowlist does not serve it)', (q) => (q === FD.FIRM_ASSET ? ans(404, 'Not found', { 'cache-control': 'no-store' }) : null), /\/theme\.css answered 404, 404, not 200 twice/],
      ['the css does not answer', (q) => { if (q === FD.FIRM_ASSET) throw Object.assign(new Error('x'), { code: 'ETIMEDOUT' }); return null; }, /\/theme\.css: no answer \(ETIMEDOUT\)/],
    ])('the landing boundary does not hold (%s) → NO-GO before the key, naming the path', async (_n, bend, re) => {
      const r = await run(APEX, { bend });
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(/^NO-GO — firm-site\.test does not answer as a public host of the firm: /);
      expect(r.verdicts[0]).toMatch(re);
    });

    test.each([
      ['the allowlisted read comes from Cloudflare\'s cache the second time', { openCache: ['MISS', 'HIT'] }, /\/api\/manage-config twice: cf-cache-status MISS, HIT — Cloudflare's cache is in the path \(the Cache Rule for firm-site\.test\)/],
      ['the css was stored by Cloudflare', { assetCache: ['MISS', 'HIT'] }, /\/theme\.css twice: cf-cache-status MISS, HIT — Cloudflare's cache is in the path/],
      ['the css is REVALIDATED', { assetCache: ['DYNAMIC', 'REVALIDATED'] }, /\/theme\.css twice: cf-cache-status DYNAMIC, REVALIDATED/],
      ['the css through the host is other bytes than the app\'s own', { poison: true }, /\/theme\.css through the host is not byte-for-byte the app's own \(200 \| 200\)/],
      ['the app\'s own host does not serve the css', { directAsset: 404 }, /\/theme\.css through the host is not byte-for-byte the app's own \(200 \| 404\)/],
    ])('Cloudflare\'s cache, or other bytes, at the boundary (%s) → NO-GO before the key', async (_n, over, re) => {
      const r = await run(APEX, over);
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(re);
    });

    test('BYPASS and DYNAMIC are Cloudflare\'s cache standing aside: they pass', async () => {
      const r = await run(APEX, { openCache: ['DYNAMIC', 'DYNAMIC'], assetCache: ['BYPASS', 'BYPASS'] });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/\/theme\.css twice: 200, cf-cache-status BYPASS, BYPASS/);
    }, 30000);

    // ── with the key ──
    test.each([
      ['the app does not call the host public', (j) => { j.host_kind = 'app'; }, 'host_kind', /✗ host_kind: the origin calls the host "app", not "public"/],
      ['the app derived another host', (j) => { j.host = 'www.firm-site.test'; }, 'host', /✗ host: the origin's host is "www\.firm-site\.test"/],
      ['the app does not recognise the Worker', (j) => { j.from_front_door = false; }, 'from_front_door', /✗ from_front_door/],
    ])('a keyed proof fails (%s) → NO-GO naming it', async (_n, bend, name, re) => {
      const r = await run(APEX, { j: bend });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(re);
      expect(r.verdicts[0]).toBe(`NO-GO — 1 proof(s) failed through firm-site.test: ${name}.`);
    }, 30000);

    // ── the cross-host cache proof ──
    test.each([
      ['the app host got the public host\'s dead end', { crossPoison: true }, /✗ cross-host cache: after firm-site\.test\/scripts\.js answered 404, the app host office\.firm-site\.test answered 404 for the same path and the app's own host 200 — the public host's answer reached the app host: something between Cloudflare and the origin caches by the origin's URL/],
      ['the app host got a 200 with other bytes', { crossBytes: 'Not found' }, /the app host office\.firm-site\.test answered 200 for the same path and the app's own host 200 with other bytes — the public host's answer reached the app host/],
      ['the app host answered the right bytes under another status', { crossStatus: 502 }, /the app host office\.firm-site\.test answered 502 for the same path and the app's own host 200 — the public host's answer reached the app host/],
      ['the app host\'s answer did not come through Cloudflare', { appNoCf: true }, /✗ cross-host cache: office\.firm-site\.test\/scripts\.js did not come through Cloudflare \(no cf-ray\) — nothing was shown about its cache/],
      ['the public host itself answers the script with a 200 by then', { bend: (q, o) => (q === '/scripts.js' && o.n === 2 ? ans(200, 'x') : null) }, /✗ cross-host cache: \/scripts\.js answered 200 on the public host firm-site\.test — it is a dead end there/],
    ])('cross-host: %s → NO-GO naming the proof', async (_n, over, re) => {
      const r = await run(APEX, over);
      expectOneVerdict(r, false);
      expect(r.text).toMatch(re);
      expect(r.verdicts[0]).toBe('NO-GO — 1 proof(s) failed through firm-site.test: cross-host cache.');
    }, 30000);

    test.each([
      ['no app host is routed to the Worker', { cfRoutes: ALL_ROUTES.filter((x) => !x.pattern.startsWith(OFFICE)) }, 'office.firm-site.test: not wholly routed to the Worker'],
      ['the app host\'s route names another Worker', { cfRoutes: [...ALL_ROUTES.filter((x) => !x.pattern.startsWith(OFFICE)), { pattern: `${OFFICE}/*`, script: 'old-site' }] }, 'office.firm-site.test: not wholly routed to the Worker'],
      ['the app host is ours by its route, and a path of it names another Worker', { cfRoutes: [...ALL_ROUTES, { pattern: `${OFFICE}/api/*`, script: 'old-site' }] }, 'office.firm-site.test: not wholly routed to the Worker'],
      ['the app host is a Custom Domain of another Worker beside our route', { cfDomains: [{ hostname: OFFICE, service: 'old-site' }] }, 'office.firm-site.test: not wholly routed to the Worker'],
      ['the only app row is the app\'s own host', { rows: [{ hostname: APP_HOST }, ...rows().slice(1)] }, 'app.example.test is the app\'s own host: its answer IS the direct one'],
      ['there is no active app row', { rows: [{ hostname: OFFICE, status: 'off' }, ...rows().slice(1)] }, 'no active app row'],
    ])('cross-host: %s → the proof is NOT made, a ! says why, and the GO says EXCEPT — never a silent pass', async (_n, over, why) => {
      const r = await run(APEX, over);
      expectOneVerdict(r, true);
      expect(r.text).toContain(`  ! NOT proven: that the public host's answer for /scripts.js never reaches an app host asking for the same path — no app host is routed to the Worker to ask (${why}). Run prove again when one is.`);
      expect(r.verdicts[0]).toBe('GO — every proof passed through the firm\'s public host firm-site.test — EXCEPT the cross-host cache proof, which was not made (the ! line above). Next: Fred: open a booking link, a form and a manage link on firm-site.test by hand (runbook, "The firm\'s own hosts (4lsg.com, www)")');
      expect(r.text).not.toMatch(/✓ cross-host/);
      expect(r.calls.filter((c) => c.host === OFFICE)).toEqual([]);
    }, 30000);

    // ── a row that redirects to its primary (www) ──
    test('www: the keyless question and every request with the key are a POST; every GET of the boundary is the 302 to the same path on the primary → GO', async () => {
      const r = await run(WWW);
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe('GO — every proof passed through the firm\'s public host www.firm-site.test. Next: Fred: open a booking link, a form and a manage link on www.firm-site.test by hand (runbook, "The firm\'s own hosts (4lsg.com, www)")');
      expect(r.text).toMatch(/Its row REDIRECTS to the primary firm-site\.test: a GET is answered with that redirect, so the keyless question and every request with the key are a POST$/m);
      expect(r.text).toMatch(/✓ www\.firm-site\.test\/\* → yc-front-door \(the whole hostname\), and without a key \/api\/readonly\/front-door answers 401 to a POST \(the app's key gate, through Cloudflare\) over IPv4/);
      expect(r.text).toContain('✓ every GET is a 302 to the same path on the primary firm-site.test, no-store, passed on unfollowed (/  /login  /index.html  /scripts.js  /api/version  /api/manage-config  /theme.css); / came through Cloudflare, and /theme.css twice was not served from its cache');
      expect(r.text).toContain('· NOT asked here: what the landing allowlist serves (/api/manage-config, /theme.css) — on this host a GET never reaches it. node scripts/frontDoor.js prove --host firm-site.test proves it');
      expect(r.text).toMatch(/✓ cross-host: www\.firm-site\.test\/scripts\.js answered 302 \(its own answer\)/);
      // not ONE GET of the diagnostic path went to www, with a key or without: it would have been answered by the redirect
      expect(through(r).filter((c) => c.path.startsWith(FD.DIAG) && c.method !== 'POST')).toEqual([]);
      const firstKey = r.calls.findIndex((c) => c.key);
      const pre = r.calls.slice(0, firstKey).filter((c) => c.host === WWW);
      expect(pre.map((c) => [c.family, c.method, c.path])).toEqual([[4, 'POST', FD.DIAG], [6, 'POST', FD.DIAG], ...[...FD.FIRM_DEAD_ENDS, FD.FIRM_OPEN, FD.FIRM_ASSET, FD.FIRM_ASSET].map((p) => [4, 'GET', p])]);
      expect(r.calls[firstKey]).toMatchObject({ host: WWW, method: 'POST', path: FD.DIAG, family: 4 });
      // every boundary GET was the redirect, and nothing of the app's own css was needed
      expect(through(r).filter((c) => c.method === 'GET').every((c) => c.status === 302)).toBe(true);
      expect(r.calls.filter((c) => c.host === APP_HOST && c.path === FD.FIRM_ASSET)).toEqual([]);
      // the keyless POST carried an empty body typed as the proof type (no parser takes it)
      expect(r.w.seenBodies.filter((b) => b.through).map((b) => [b.type, b.bytes])).toEqual(expect.arrayContaining([[FD.PROOF_TYPE, 0], [FD.PROOF_TYPE, UP]]));
    }, 30000);

    test.each([
      ['www serves in place (the app does not redirect it)', { canonical: null }, /^NO-GO — www\.firm-site\.test does not answer as a public host that redirects to its primary firm-site\.test: \/ answered 404 with Cache-Control "no-store", not a 302 to https:\/\/firm-site\.test\/ with no-store; .*\/api\/manage-config answered 200 with Cache-Control "", not a 302 to https:\/\/firm-site\.test\/api\/manage-config with no-store/],
      ['www redirects to another host', { canonical: 'elsewhere.test' }, /\/ answered 302 to https:\/\/elsewhere\.test\/ with Cache-Control "no-store", not a 302 to https:\/\/firm-site\.test\/ with no-store/],
      ['the redirect drops the path', { bend: (q, o) => (o.method === 'GET' && q === '/login' ? ans(302, '', { location: 'https://firm-site.test/', 'cache-control': 'no-store' }) : null) }, /: \/login answered 302 to https:\/\/firm-site\.test\/ with Cache-Control "no-store", not a 302 to https:\/\/firm-site\.test\/login with no-store\. Either/],
      ['the redirect may be stored', { bend: (q, o) => (o.method === 'GET' && q === '/index.html' ? ans(302, '', { location: 'https://firm-site.test/index.html', 'cache-control': 'public, max-age=3600' }) : null) }, /\/index\.html answered 302 to https:\/\/firm-site\.test\/index\.html with Cache-Control "public, max-age=3600", not a 302/],
      ['the redirect is a 301', { bend: (q, o) => (o.method === 'GET' && q === '/' ? ans(301, '', { location: 'https://firm-site.test/', 'cache-control': 'no-store' }) : null) }, /: \/ answered 301 to /],
      ['the redirect of / did not come through Cloudflare', { bend: (q, o) => (o.method === 'GET' && q === '/' ? { status: 302, headers: { location: 'https://firm-site.test/', 'cache-control': 'no-store' }, body: Buffer.alloc(0) } : null) }, /: \/ answered the redirect with no cf-ray header — it did not come through Cloudflare\. Either/],
      ['the css redirect came from Cloudflare\'s cache the second time', { bend: (q, o) => (o.method === 'GET' && q === FD.FIRM_ASSET && o.n === 2 ? ans(302, '', { location: 'https://firm-site.test/theme.css', 'cache-control': 'no-store', 'cf-cache-status': 'HIT' }) : null) }, /\/theme\.css was served from Cloudflare's cache \(cf-cache-status HIT\) — the Cache Rule for www\.firm-site\.test/],
      ['a path does not answer', { bend: (q, o) => { if (o.method === 'GET' && q === '/scripts.js') throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); return null; } }, /\/scripts\.js: no answer \(ECONNRESET\)/],
    ])('www: %s → NO-GO before the key', async (_n, over, re) => {
      const r = await run(WWW, over);
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(re);
    });

    test('www: asked by GET the keyless question would be the redirect — the POST is what the gate judged, and a POST that is not the key gate ends the stage', async () => {
      const r = await run(WWW, { keyless: (a, opts) => (opts.method === 'POST' ? ans(303, '', { location: 'https://site.test/', 'cache-control': 'no-store' }) : a) });
      noKeySent(r);
      expect(r.verdicts[0]).toMatch(/^NO-GO — over IPv4, www\.firm-site\.test\/api\/readonly\/front-door answered 303 without a key, not the app's 401/);
      expect(through(r).map((c) => [c.method, c.path])).toEqual([['POST', FD.DIAG]]);
    });

    test('a row whose flag is on but which IS its group\'s primary redirects nothing: asked by GET, held to the serving boundary', async () => {
      // www flagged, and no other active public row of the firm: the app's leader() is www itself
      const r = await run(WWW, { canonical: null, rows: [{ hostname: OFFICE }, { hostname: APEX, role: 'public', is_primary: 1, status: 'off' }, { hostname: WWW, role: 'public', redirect_to_primary: 1 }, { hostname: 'brand.other-site.test', role: 'public', brand_id: 7, is_primary: 1 }] });
      expectOneVerdict(r, true);
      expect(r.text).not.toMatch(/REDIRECTS/);
      expect(through(r).filter((c) => c.path === FD.DIAG && !c.key).slice(0, 2).map((c) => c.method)).toEqual(['GET', 'GET']);
      expect(r.text).toContain('✓ dead ends, as on a landing host');
    }, 30000);

    test('the same hostname as a BRAND\'s row is proved the old way: path routes, and no landing boundary', async () => {
      const brandRows = [{ hostname: OFFICE }, { hostname: APEX, role: 'public', brand_id: 7, is_primary: 1 }];
      const r = await run(APEX, { brandRow: true, rows: brandRows, cfRoutes: L.PUBLIC_ROUTE_PATHS.map((p) => ({ pattern: APEX + p, script: 'yc-front-door' })) });
      expect(r.text).toMatch(/is a PUBLIC host: only its routed paths reach the Worker and the app/);
      expect(r.text).not.toMatch(/PUBLIC host of the firm|dead ends, as on a landing host|cross-host/);
      expect(through(r).some((c) => FD.FIRM_DEAD_ENDS.includes(c.path))).toBe(false);
    }, 30000);

    test('the primary of a row\'s group and whether the row redirects, as the app decides them (pure)', () => {
      const H = (id, hostname, o = {}) => ({ id, hostname, role: 'public', status: 'active', is_primary: 0, redirect_to_primary: 0, brand_id: null, ...o });
      const hosts = [H(1, 'app.x.test', { role: 'app' }), H(2, 'www.x.test', { redirect_to_primary: 1 }), H(3, 'x.test', { is_primary: 1 }), H(4, 'b.test', { brand_id: 7 }), H(5, 'www.b.test', { brand_id: 7, redirect_to_primary: 1 }), H(6, 'c.test', { brand_id: 8, redirect_to_primary: 1 }), H(7, 'off.x.test', { is_primary: 1, status: 'off' }), H(8, 'portal.x.test', { role: 'portal', is_primary: 1 })];
      const row = (n) => hosts.find((h) => h.hostname === n);
      expect(['www.x.test', 'x.test', 'b.test', 'www.b.test', 'c.test'].map((n) => [FD.groupPrimary(hosts, row(n)), FD.redirectsToPrimary(hosts, row(n))])).toEqual([['x.test', true], ['x.test', false], ['b.test', false], ['b.test', true], ['c.test', false]]);
      // no is_primary in the group: the lowest id leads; '7' and 7 are one brand; a group with no active public row has no primary
      expect(FD.groupPrimary([H(9, 'z.test'), H(4, 'a.test')], H(9, 'z.test'))).toBe('a.test');
      expect(FD.groupPrimary([H(4, 'b.test', { brand_id: '7' })], H(5, 'www.b.test', { brand_id: 7 }))).toBe('b.test');
      expect(FD.groupPrimary([H(1, 'app.x.test', { role: 'app' })], H(2, 'x.test'))).toBe(null);
      expect(FD.groupPrimary(null, H(2, 'x.test'))).toBe(null);
      expect([FD.redirectsToPrimary(hosts, null), FD.redirectsToPrimary(hosts, H(2, 'www.x.test')), FD.redirectsToPrimary([], H(2, 'www.x.test', { redirect_to_primary: 1 }))]).toEqual([false, false, false]);
      // the flag as the driver returns it and as a test might: 1, '1', true
      expect(['1', 1].map((v) => FD.redirectsToPrimary(hosts, { ...row('www.x.test'), redirect_to_primary: v }))).toEqual([true, true]);
    });
  });

  describe('--direct: the socket measurement', () => {
    test('not loopback → GO, with the kind of socket and no address', async () => {
      const r = await prove({}, { YC_SESSION_KEY: KEY }, ['prove', '--direct']);
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/MEASURED: an outside request arrives on a private IPv4 socket, not loopback/);
      expect(r.text).not.toContain('169.254.1.1');
    });

    test('a loopback socket → NO-GO for enforce', async () => {
      const r = await prove({ direct: (j) => { j.socket = { address: '127.0.0.1', loopback: true }; } }, { YC_SESSION_KEY: KEY }, ['prove', '--direct']);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/LOOPBACK socket.*enforce must not be turned on/);
    });

    test('no socket address → NO-GO, not a pass', async () => {
      const r = await prove({ direct: (j) => { j.socket = { address: null, loopback: false }; } }, { YC_SESSION_KEY: KEY }, ['prove', '--direct']);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/no socket address/);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A database that answers the READS of `check` and `prove` (their SELECTs are
// one row by key; the writes and their predicates are on a real engine in the
// twin). Any other statement throws.
// ─────────────────────────────────────────────────────────────────────────────
function fakeConn({ appUrl = 'https://app.example.test', hosts = [], secretSet = false, mode = null, client = null, adopted = [], mark = true, registry = null } = {}) {
  const calls = [];
  const host = (h, i) => ({ id: i + 1, hostname: h.hostname, role: h.role || 'app', is_primary: h.is_primary || 0, redirect_to_primary: h.redirect_to_primary || 0, brand_id: h.brand_id == null ? null : h.brand_id, status: h.status || 'active' });
  // `client` (hostname → Cloudflare's custom hostname id): the table AFTER scripts/hostsS5bCustomHostname.js — the
  // column exists, and the two reads of it are answered (the statements are lib.js's, text for text)
  // `adopted` (hostnames): the rows that carry the adoption mark; `mark: false` = the table BEFORE
  // scripts/hostsS5eAdoptedAt.js — the id column is there, cf_adopted_at is not, and a read naming it is the engine's 1054
  const ADOPTED_AT = new Date('2026-12-01T00:00:00Z');
  const markOf = (h) => (adopted.includes(h) ? ADOPTED_AT : null);
  const clientRows = () => hosts.map(host).filter((h) => client[h.hostname] != null).map((h) => ({ ...h, cf_custom_hostname_id: client[h.hostname] }));
  const query = async (sql, params) => {
    calls.push(sql);
    if (client && !mark && sql === 'SELECT hostname, cf_custom_hostname_id AS cf, status FROM hosts WHERE cf_custom_hostname_id IS NOT NULL') return [clientRows().map((h) => ({ hostname: h.hostname, cf: h.cf_custom_hostname_id, status: h.status }))];
    if (client && mark && sql === 'SELECT hostname, cf_custom_hostname_id AS cf, status, cf_adopted_at AS adopted FROM hosts WHERE cf_custom_hostname_id IS NOT NULL') return [clientRows().map((h) => ({ hostname: h.hostname, cf: h.cf_custom_hostname_id, status: h.status, adopted: markOf(h.hostname) }))];
    if (sql === 'SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status, cf_custom_hostname_id, cf_adopted_at FROM hosts WHERE hostname = ?') {
      if (!client || !mark) throw Object.assign(new Error(`Unknown column '${client ? 'cf_adopted_at' : 'cf_custom_hostname_id'}' in 'field list'`), { code: 'ER_BAD_FIELD_ERROR', errno: 1054 });
      return [hosts.map(host).filter((h) => h.hostname === params[0]).map((h) => ({ ...h, cf_custom_hostname_id: client[h.hostname] == null ? null : client[h.hostname], cf_adopted_at: markOf(h.hostname) }))];
    }
    if (/^SET SESSION /.test(sql)) return [[]];
    // the tenant registry (the two statements are lib.js's, text for text; the engine's answers are the ones measured on
    // MySQL 8.4 — tests/frontDoorScript.mysql.test.js). `registry`: null = the server has no such schema, said the way
    // the engine says it to an account that could see one; 'denied' = an account that cannot tell;
    // { tenant: { id, slug, status }, hosts: { <hostname>: { tenant_id, role, status } } } = the registry
    if (sql === 'SELECT id, slug, status, DATABASE() AS db FROM `yc_frontdoor_test_registry`.`tenants` WHERE db_name = DATABASE()') {
      if (registry === null) throw Object.assign(new Error("Unknown database 'yc_frontdoor_test_registry'"), { code: 'ER_BAD_DB_ERROR', errno: 1049 });
      if (registry === 'denied') throw Object.assign(new Error("SELECT command denied to user 'app'@'%' for table 'tenants'"), { code: 'ER_TABLEACCESS_DENIED_ERROR', errno: 1142 });
      return [[{ ...registry.tenant, db: 'yc_frontdoor_test' }]];
    }
    if (registry && registry !== 'denied' && sql === 'SELECT hostname, tenant_id, role, kind, status FROM `yc_frontdoor_test_registry`.`tenant_hosts` WHERE hostname = ?') {
      const r = (registry.hosts || {})[params[0]];
      return [r ? [{ hostname: params[0], kind: 'platform', ...r }] : []];
    }
    if (/`key` = 'app_url'/.test(sql)) return [appUrl == null ? [] : [{ v: appUrl }]];
    if (/`key` = 'front_door_mode'/.test(sql)) return [mode ? [{ v: mode }] : []];
    if (/information_schema\.COLUMNS .*'app_settings'/.test(sql)) return [[{ c: 'key', t: 'varchar', k: 'PRI' }, { c: 'value', t: 'text', k: '' }, { c: 'is_secret', t: 'tinyint', k: '' }, { c: 'updated_at', t: 'timestamp', k: '', x: 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP' }]];
    if (/information_schema\.COLUMNS .*'hosts'/.test(sql)) return [['id', 'hostname', 'role', 'is_primary', 'redirect_to_primary', 'brand_id', 'status', ...(client ? ['cf_custom_hostname_id'] : []), ...(client && mark ? ['cf_adopted_at'] : [])].map((c) => ({ c, d: null }))];
    if (/information_schema\.STATISTICS .*'hosts'/.test(sql)) return [[{ i: 'uq_hosts_hostname' }]];
    if (/^SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts ORDER BY/.test(sql)) return [hosts.map(host)];
    if (/^SELECT `key` AS k, \(`value` IS NOT NULL/.test(sql)) return [secretSet ? [{ k: 'front_door_secret', is_set: 1, s: 1, age: 9000 }] : []];
    throw new Error('fakeConn: a statement this stand-in does not answer: ' + sql.slice(0, 80));
  };
  return { calls, query, end: async () => {} };
}

describe('every hosts write of scripts/frontDoor.js hands the tenant registry to lib (tenancy T8: the name is claimed in the same transaction)', () => {
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'frontDoor.js'), 'utf8');
  const LIB = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'front-door', 'lib.js'), 'utf8');
  // the lib writes that insert a hosts row or change its status, and the argument position of the registry in each
  const WRITES = { ensureAppHost: 3, ensurePublicHost: 4, ensurePortalHost: 4, ensureClientHost: 5, activateClientHost: 4, switchOffClientHost: 3 };
  const callsOf = (name) => [...SRC.matchAll(new RegExp(`L\\.${name}\\(([^()]*)\\)`, 'g'))].map((m) => m[1].split(',').map((x) => x.trim()));

  test('the list is every statement of lib that inserts a hosts row or sets its status', () => {
    const fns = new Set();
    // a status set anywhere in the SET list, not in the WHERE (adoption and release name status only there)
    const re = /INSERT INTO hosts |UPDATE hosts SET (?:(?! WHERE )[^\n])*\bstatus = /g;
    for (let m = re.exec(LIB); m; m = re.exec(LIB)) {
      const before = LIB.slice(0, m.index);
      const names = [...before.matchAll(/\nasync function (\w+)\(/g)];
      fns.add(names[names.length - 1][1]);
    }
    // activateLocked is activateClientHost's body
    expect([...fns].sort()).toEqual(['activateLocked', 'ensureAppHost', 'ensureClientHost', 'ensurePortalHost', 'ensurePublicHost', 'switchOffClientHost']);
    for (const fn of fns) expect([fn, new RegExp(`\\nasync function ${fn}\\([^)]*\\breg\\)`).test(LIB)]).toEqual([fn, true]);
  });

  test.each(Object.entries(WRITES))('every call of L.%s passes the registry as argument %i — never fewer', (name, n) => {
    const calls = callsOf(name);
    expect(calls.length).toBeGreaterThan(0);
    // every mention is a call this reader could parse: one with a nested parenthesis, or spread over lines, is not skipped
    expect([name, SRC.split(`L.${name}`).length - 1]).toEqual([name, calls.length]);
    expect(SRC).not.toMatch(new RegExp(`(?<!L\\.)\\b${name}\\(`));
    for (const args of calls) {
      expect([name, args.length]).toEqual([name, n]);
      // `undefined` is written once, on purpose: a removal whose registry row refused still switches the hosts row off
      expect(['reg', 'got.reg', 'undefined']).toContain(args[n - 1]);
    }
    if (name !== 'switchOffClientHost') expect(calls.some((a) => a[n - 1] === 'undefined')).toBe(false);
  });

  test('each of those functions writes the registry INSIDE its transaction: syncRegistryHost stands before every COMMIT', () => {
    for (const fn of ['ensureAppHost', 'ensurePublicHost', 'ensurePortalHost', 'ensureClientHost', 'activateLocked', 'switchOffClientHost']) {
      const start = LIB.indexOf(`\nasync function ${fn}(`);
      const body = LIB.slice(start, LIB.indexOf('\n}\n', start));
      const commits = body.split("await conn.query('COMMIT');");
      expect(commits.length).toBeGreaterThan(1);
      for (const before of commits.slice(0, -1)) expect([fn, /syncRegistryHost\(conn, reg, hostname, '(app|public|portal)', [^)]+\)[^\n]*\n\s*$/.test(before)]).toEqual([fn, true]);
    }
  });
});

describe('a row\'s role, read as the app reads it', () => {
  test('roleOf is lib/publicHosts.js roleOf, value for value', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'publicHosts.js'), 'utf8');
    const m = src.match(/\nfunction roleOf\(r\) \{\n[\s\S]*?\n\}\n/);
    expect(m).not.toBeNull();
    const appRoleOf = new Function(`return (${m[0].trim()})`)();          // eslint-disable-line no-new-func
    const rows = [null, undefined, {}, { role: null }, { role: undefined }, { role: 'app' }, { role: 'App' }, { role: 'PUBLIC' }, { role: 'public ' }, { role: 'portal  ' }, { role: ' portal' }, { role: 'Portal\t' }, { role: 'staff' }, { role: '' }, { role: ' ' }, { role: 7 }];
    for (const r of rows) expect([JSON.stringify(r), L.roleOf(r)]).toEqual([JSON.stringify(r), appRoleOf(r)]);
    expect(rows.map((r) => L.roleOf(r))).toEqual(['public', 'public', 'public', 'public', 'public', 'app', 'app', 'public', 'public', 'portal', ' portal', 'portal', 'staff', '', '', '7']);
    expect([...L.HOST_ROLES]).toEqual(['app', 'public', 'portal']);
    expect(Object.isFrozen(L.HOST_ROLES)).toBe(true);
  });

  test('hostRole: one of the three, or a Stop naming the row — never a fallback', () => {
    expect(['App ', 'PUBLIC', 'portal', null].map((role) => L.hostRole({ id: 3, hostname: 'h.test', role }))).toEqual(['app', 'public', 'portal', 'public']);
    for (const role of ['staff', '', ' app', 'apps', 'public,app']) {
      let e = null;
      try { L.hostRole({ id: 3, hostname: 'h.test', role }); } catch (x) { e = x; }
      expect(e instanceof L.Stop).toBe(true);
      expect(e.message).toMatch(/^the hosts row of h\.test \(id 3\) has role '.*' — not app, public or portal: .* Correct the row\. Nothing was sent$/);
    }
    // a role as long as someone likes is not echoed whole
    let e = null;
    try { L.hostRole({ id: 3, hostname: 'h.test', role: 'x'.repeat(500) }); } catch (x) { e = x; }
    expect(e.message).toContain(`'${'x'.repeat(40)}'`);
    expect(e.message).not.toContain('x'.repeat(41));
  });

  test('readHosts hands every row on with its role already read that way', async () => {
    const conn = { query: async () => [[{ id: 1, hostname: 'a.test', role: 'Public ', status: 'active' }, { id: 2, hostname: 'b.test', role: 'APP', status: 'active' }, { id: 3, hostname: 'c.test', role: 'staff', status: 'active' }]] };
    expect((await L.readHosts(conn)).map((r) => r.role)).toEqual(['public', 'app', 'staff']);
  });

  test('no role is compared raw anywhere in the script: every comparison is roleOf\'s, or of a row readHosts returned', () => {
    const lib = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'front-door', 'lib.js'), 'utf8');
    expect(lib.match(/\b\w+\.role\s*[!=]==?/g) || []).toEqual(['row.role ==']);          // roleOf's own null test
    expect(lib.match(/roleOf\((row|made)\) !== '(app|public|portal)'/g)).toHaveLength(11);
    // S5e + hosts-s12: planAdoption, releaseRefusal and releaseClientHost take a public OR a portal row — by roleOf, against the one list
    expect(lib.match(/ADOPTABLE_ROLES\.includes\((role|roleOf\(was\))\)/g)).toHaveLength(3);
    expect(L.ADOPTABLE_ROLES).toEqual(['public', 'portal']);
    expect(lib.match(/roleOf\(row\) === 'portal'/g)).toHaveLength(5);          // adoptedNotAdded, portalIdWithoutMark, planClientHost, clientRowRefusal, removalRefusal
    const fd = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'frontDoor.js'), 'utf8');
    // the script's comparisons are all of rows from L.readHosts (stageCheck, hostApp, stageRoutes, stagePlatform, hostnameStatus, proveTarget) or go through L.roleOf / L.hostRole (nextStep, proveTarget, hostnameRelease)
    expect(fd.match(/\bL\.readHosts\(conn\)/g)).toHaveLength(6);
    expect(fd).not.toMatch(/FROM hosts/);
    expect(fd).toContain("const role = row ? L.roleOf(row) : null;");
    expect(fd).toContain("const kindOf = (row) => (row ? (row.client === true ? 'client' : L.hostRole(row)) : 'app');");
  });
});

describe('wholeHostState: who answers the whole of an app or a portal host', () => {
  const H = 'h.zone.test';
  const o = (pattern) => ({ pattern, script: 'yc-front-door' });
  const x = (pattern, script = 'other') => ({ pattern, script });
  const pick = (ws) => ({ whole: ws.whole.map((r) => r.pattern), exact: ws.exact, part: ws.part.map((r) => r.pattern), wins: ws.wins.map((r) => r.pattern), loses: ws.loses.map((r) => r.pattern), domain: ws.domain, otherDomains: ws.otherDomains.length });
  test.each([
    ['our exact route', [o(`${H}/*`)], [], { whole: [`${H}/*`], exact: true, part: [], wins: [], loses: [], domain: false, otherDomains: 0 }],
    ['our wildcard-host route only: whole, not exact', [o('*.zone.test/*')], [], { whole: ['*.zone.test/*'], exact: false, part: [], wins: [], loses: [], domain: false, otherDomains: 0 }],
    ['path routes only', [o(`${H}/api/*`), o(H)], [], { whole: [], exact: false, part: [`${H}/api/*`, H], wins: [], loses: [], domain: false, otherDomains: 0 }],
    ['exact ours + a foreign wildcard /*: it loses', [o(`${H}/*`), x('*.zone.test/*')], [], { whole: [`${H}/*`], exact: true, part: [], wins: [], loses: ['*.zone.test/*'], domain: false, otherDomains: 0 }],
    ['wildcard ours + a foreign wildcard /*: nothing outranks it', [o('*.zone.test/*'), x('*zone.test/*')], [], { whole: ['*.zone.test/*'], exact: false, part: [], wins: ['*zone.test/*'], loses: [], domain: false, otherDomains: 0 }],
    ['exact ours + a foreign path route, a foreign wildcard with a path, a no-Worker route', [o(`${H}/*`), x(`${H}/a/*`), x('*.zone.test/a/*'), x(`${H}/b`, null)], [], { whole: [`${H}/*`], exact: true, part: [], wins: [`${H}/a/*`, '*.zone.test/a/*', `${H}/b`], loses: [], domain: false, otherDomains: 0 }],
    // somebody else's route in a form the strict reader does not see at all: each is a doubt, and a doubt wins
    ['exact ours + foreign routes with a port, a trailing dot, an unknown scheme, an unreadable pattern', [o(`${H}/*`), x(`${H}:443/x*`), x(`${H}./x*`), x('*.zone.test:443/x*'), x(`ftp://${H}/x*`), x(null), x('')], [], { whole: [`${H}/*`], exact: true, part: [], wins: [`${H}:443/x*`, `${H}./x*`, '*.zone.test:443/x*', `ftp://${H}/x*`, null, ''], loses: [], domain: false, otherDomains: 0 }],
    ['exact ours + a foreign wildcard /* written with a scheme or a port: not known to lose', [o(`${H}/*`), x('https://*.zone.test/*'), x('*.zone.test:443/*')], [], { whole: [`${H}/*`], exact: true, part: [], wins: ['https://*.zone.test/*', '*.zone.test:443/*'], loses: [], domain: false, otherDomains: 0 }],
    ['ours written with https://: whole, but not the exact route that outranks a wildcard', [o(`https://${H}/*`), x('*.zone.test/*')], [], { whole: [`https://${H}/*`], exact: false, part: [], wins: ['*.zone.test/*'], loses: [], domain: false, otherDomains: 0 }],
    ['routes of other hosts are nobody\'s business here', [o(`x${H}/*`), x('other.zone.test/*'), x('zone.test/*')], [], { whole: [], exact: false, part: [], wins: [], loses: [], domain: false, otherDomains: 0 }],
    ['a Custom Domain of ours; one of another host; one of another Worker', [], [{ hostname: H, service: 'yc-front-door' }, { hostname: 'x' + H, service: 'other' }, { hostname: H, service: 'other' }, { hostname: H, service: null }], { whole: [], exact: false, part: [], wins: [], loses: [], domain: true, otherDomains: 2 }],
  ])('%s', (_n, routes, domains, want) => {
    expect(pick(FD.wholeHostState(routes, domains, H))).toEqual(want);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('routes that cover a host (Cloudflare\'s matching rules)', () => {
  test('routeCoversWholeHost: only the bare /* of a pattern whose hostname covers the host — never a path, the root alone, or http only', () => {
    const H = 'portal.brand-site.test';
    for (const p of [`${H}/*`, `https://${H}/*`, `PORTAL.Brand-Site.test/*`, '*.brand-site.test/*', '*brand-site.test/*', '*/*']) expect([p, L.routeCoversWholeHost(p, H)]).toEqual([p, true]);
    for (const p of [`${H}/api/*`, `${H}/api/readonly/front-door*`, H, `${H}/`, `${H}/portal/*`, `http://${H}/*`, `x${H}/*`, 'brand-site.test/*', `www.brand-site.test/*`, `${H}/**`, `${H}/*/`, '', null, undefined]) expect([p, L.routeCoversWholeHost(p, H)]).toEqual([p, false]);
    expect(L.routeCoversWholeHost(`${H}/*`, '')).toBe(false);
  });


  test.each([
    // pattern, host, covers
    ['firm.example.com/*', 'firm.example.com', true],
    ['firm.example.com', 'firm.example.com', true],
    ['firm.example.com/api/*', 'firm.example.com', true],
    // a public host's path routes: each is a route of the host, whatever its path
    ['brand-site.test/b/*', 'brand-site.test', true], ['brand-site.test/m*', 'brand-site.test', true],
    ['brand-site.test/api/manage-config', 'brand-site.test', true], ['brand-site.test/api/readonly/front-door*', 'brand-site.test', true],
    ['brand-site.test/b/*', 'www.brand-site.test', false], ['www.brand-site.test/b/*', 'brand-site.test', false],
    ['https://firm.example.com/*', 'firm.example.com', true],
    ['FIRM.Example.com/*', 'firm.example.com', true],
    ['*.example.com/*', 'firm.example.com', true],          // "matches www.example.com but not example.com"
    ['*.example.com/*', 'example.com', false],
    ['*example.com/*', 'example.com', true],                // "matches the host and all subhosts"
    ['*example.com/*', 'firm.example.com', true],
    ['*/*', 'firm.example.com', true],
    ['example.com/*', 'firm.example.com', false],           // "example.com … and nothing else"
    ['other.example.com/*', 'firm.example.com', false],
    ['*.other.com/*', 'firm.example.com', false],
    ['irm.example.com/*', 'firm.example.com', false],
    ['xfirm.example.com/*', 'firm.example.com', false],
    ['', 'firm.example.com', false], ['/x', 'firm.example.com', false],
  ])('%s covers %s: %s', (pattern, host, covers) => {
    expect(L.routeCoversHost(pattern, host)).toBe(covers);
  });

  test.each([
    ['*.example.com/*', true], ['*example.com/*', true], ['*/*', true], ['*.Example.com/*', true],
    // not the plain documented form: a scheme, a port, a trailing dot — not known to lose
    ['https://*.example.com/*', false], ['http://*.example.com/*', false], ['*.example.com:443/*', false], ['*.example.com./*', false],
    ['*.example.com/api/*', false], ['*.example.com', false], ['*.example.com/', false],
    ['firm.example.com/*', false], ['firm.example.com/api/*', false], ['', false], [null, false],
  ])('our exact <host>/* is known to outrank %s: %s (only a wildcard hostname with the bare /* path)', (pattern, loses) => {
    expect(L.exactRouteOutranks(pattern)).toBe(loses);
  });

  // Cloudflare's rules, developers.cloudflare.com/workers/configuration/routing/routes/ (read 2026-12-09)
  test.each([
    // pattern, host, path + query as sent, covers
    ['h.example.com/api/readonly/front-door*', 'h.example.com', '/api/readonly/front-door', true],
    ['h.example.com/api/readonly/front-door*', 'h.example.com', '/api/readonly/front-door?x=%2F', true],       // "matches all suffixes of that path"
    ['h.example.com/api/readonly/front-door*', 'h.example.com', '/api/readonly/front-door/%2e%2e/front-door', true],
    ['h.example.com/api/readonly/front-door', 'h.example.com', '/api/readonly/front-door', true],
    ['h.example.com/api/readonly/front-door', 'h.example.com', '/api/readonly/front-door?x=1', false],          // "considers the entire request URL, including the query parameter string"
    ['h.example.com/api/readonly/front-door', 'h.example.com', '/api/readonly/front-door/', false],
    ['h.example.com/api/readonly/front-door*', 'h.example.com', '//api/readonly/front-door', false],            // literal: nothing is normalised here
    ['h.example.com/api/readonly/front-door*', 'h.example.com', '/api/readonly/a/../front-door', false],
    ['h.example.com/api/readonly/front-door*', 'h.example.com', '/api/readonly/%66ront-door', false],
    ['h.example.com/api/readonly/front-door*', 'h.example.com', '/api/readonly/sql', false],
    ['h.example.com/api/readonly/front-door*', 'h.example.com', '/api/readonly/front-doo', false],
    ['h.example.com/m', 'h.example.com', '/m', true], ['h.example.com/m', 'h.example.com', '/media', false], ['h.example.com/m', 'h.example.com', '/m/', false],
    ['h.example.com/m/*', 'h.example.com', '/m/tok', true], ['h.example.com/m/*', 'h.example.com', '/m/', true], ['h.example.com/m/*', 'h.example.com', '/m', false], ['h.example.com/m/*', 'h.example.com', '/media', false],
    ['h.example.com/m*', 'h.example.com', '/mediation', true],                                                  // why /m* is not used
    ['h.example.com/Api/*', 'h.example.com', '/api/x', false],                                                  // "The path component of route patterns is case sensitive"
    ['H.Example.com/api/*', 'h.example.com', '/api/x', true],
    ['h.example.com', 'h.example.com', '/', true], ['h.example.com', 'h.example.com', '/x', false],            // "an implied path of /"
    ['h.example.com/*', 'h.example.com', '/anything?at=all', true],
    ['*.example.com/api/*', 'h.example.com', '/api/x', true], ['*.example.com/api/*', 'example.com', '/api/x', false], ['*example.com/*', 'example.com', '/x', true],
    ['other.example.com/*', 'h.example.com', '/x', false], ['xh.example.com/api/*', 'h.example.com', '/api/x', false],
    ['https://h.example.com/api/*', 'h.example.com', '/api/x', true], ['http://h.example.com/api/*', 'h.example.com', '/api/x', false],
    ['h.example.com/api/*', 'h.example.com', 'api/x', false], ['h.example.com/api/*', 'h.example.com', '', false], ['h.example.com/api/*', 'h.example.com', null, false],
    ['', 'h.example.com', '/', false], [null, 'h.example.com', '/', false], ['/api/*', 'h.example.com', '/api/x', false],
  ])('route %s, request %s%s → covered: %s', (pattern, host, path, covers) => {
    expect(L.routeCoversUrl(pattern, host, path)).toBe(covers);
  });

  // the OVER-matching judge of anybody else's route: every doubt is "it might"
  test.each([
    // every shape that must refuse
    ['h.example.com/*', true], ['h.example.com/api/*', true], ['h.example.com/api/readonly/*', true], ['h.example.com/api/readonly/front-door*', true],
    ['h.example.com/api/readonly/front-door', true], ['h.example.com/api/readonly/front-door/*', true], ['h.example.com/api/readonly/front-door?*', true],
    ['h.example.com/api/readonly/front-door/x', true], ['h.example.com/api/readonly/front-doors', true],
    ['h.example.com', true], ['h.example.com/', true], ['h.example.com/a*', true], ['h.example.com/api/readonly/front-doo', true], ['h.example.com/api/readonly/front-doo*', true],
    ['http://h.example.com/api/*', true], ['https://h.example.com/api/*', true], ['HTTP://H.Example.com/API/*', true], ['ftp://h.example.com/*', true],
    ['*h.example.com/*', true], ['*.example.com/*', true], ['*example.com/api/*', true], ['*/*', true], ['*', true], ['*.com/api/readonly/front-door/*', true],
    ['h.example.com./*', true], ['h.example.com:443/*', true], ['h.example.com.:8443/api/*', true], ['*.example.com:443/*', true],
    ['h.example.com/Api/Readonly/Front-Door/*', true],
    ['', true], [null, true], [undefined, true], [7, true], ['   ', true],
    // near misses that must NOT refuse
    ['h.example.com/api/book/*', false], ['h.example.com/b/*', false], ['h.example.com/api/readonly/sql*', false], ['h.example.com/api/readonly/front-doox', false],
    ['h.example.com/api/readonly/front-doo/*', false], ['h.example.com/m', false], ['h.example.com/api/manage-config', false], ['h.example.com/blog/*', false],
    ['www.example.com/*', false], ['other.example.com/api/readonly/front-door*', false], ['xh.example.com/*', false], ['*.h.example.com/*', false],
    ['*.other.com/*', false], ['example.com/*', false], ['h.example.com.evil.test/*', false], ['*x.example.com/*', false],
  ])('routeMightTake: a foreign route %j for h.example.com/api/readonly/front-door → %s', (pattern, might) => {
    expect(L.routeMightTake(pattern, 'h.example.com', '/api/readonly/front-door')).toBe(might);
  });

  test('routeMightTake: an unreadable host or path is a yes; a trailing dot on the asked host is dropped; it never under-matches what routeCoversUrl covers', () => {
    expect(L.routeMightTake('h.example.com/b/*', '', '/api/readonly/front-door')).toBe(true);
    expect(L.routeMightTake('h.example.com/b/*', 'h.example.com', null)).toBe(true);
    expect(L.routeMightTake('h.example.com/api/readonly/front-door/*', 'h.example.com', '/API/Readonly/Front-Door')).toBe(true);
    expect(L.routeMightTake('h.example.com/api/*', 'H.Example.com.', '/api/readonly/front-door')).toBe(true);
    for (const p of ['h.example.com/*', 'h.example.com/api/readonly/front-door*', '*.example.com/api/*', 'https://h.example.com/api/readonly/front-door', '*example.com/*']) {
      expect(L.routeCoversUrl(p, 'h.example.com', '/api/readonly/front-door')).toBe(true);
      expect(L.routeMightTake(p, 'h.example.com', '/api/readonly/front-door')).toBe(true);
    }
  });

  test('routeSplit keeps the path as written and gives a bare host the root; expectedPublicRoute and routePathsOverlap', () => {
    expect(L.routeSplit('HTTPS://Firm.Example.com/Api/*')).toEqual({ scheme: 'https', host: 'firm.example.com', path: '/Api/*' });
    expect(L.routeSplit('firm.example.com')).toEqual({ scheme: '', host: 'firm.example.com', path: '/' });
    expect(L.routeSplit(undefined)).toEqual({ scheme: '', host: '', path: '' });
    expect(L.routeSplit('/x')).toEqual({ scheme: '', host: '', path: '' });
    expect(L.expectedPublicRoute('h.example.com/m/*', 'h.example.com')).toBe('/m/*');
    expect(L.expectedPublicRoute('https://H.example.com/api/manage-config', 'h.example.com')).toBe('/api/manage-config');
    for (const p of ['h.example.com/m*', 'h.example.com/M', 'h.example.com/*', 'h.example.com', 'x.example.com/m', '*.example.com/m', 'http://h.example.com/m', null]) expect(L.expectedPublicRoute(p, 'h.example.com')).toBe(null);
    for (const [a, b, yes] of [['/m*', '/m', true], ['/m*', '/m/*', true], ['/*', '/api/manage-config', true], ['/api/*', '/api/book/*', true], ['/b/x/*', '/b/*', true], ['/m', '/m', true],
      ['/blog/*', '/b/*', false], ['/m', '/m/*', false], ['/media', '/m', false], ['/', '/m', false], ['/api/x', '/api/manage-config', false]]) {
      expect([a, b, L.routePathsOverlap(a, b)]).toEqual([a, b, yes]);
      expect([b, a, L.routePathsOverlap(b, a)]).toEqual([b, a, yes]);
    }
  });

  test('routeParts: host and path, lower-cased, the scheme dropped', () => {
    expect(L.routeParts('HTTPS://Firm.Example.com/Api/*')).toEqual({ host: 'firm.example.com', path: '/api/*' });
    expect(L.routeParts('firm.example.com')).toEqual({ host: 'firm.example.com', path: '' });
    expect(L.routeParts(undefined)).toEqual({ host: '', path: '' });
  });

  test('non-strings and an empty host cover nothing', () => {
    expect(L.routeCoversHost(null, 'a.example.com')).toBe(false);
    expect(L.routeCoversHost('*/*', '')).toBe(false);
    expect(L.routeCoversHost('*/*', undefined)).toBe(false);
  });

  test('routesFor keeps exactly the covering routes, whatever Worker they name', () => {
    const routes = [
      { pattern: 'firm.example.com/*', script: 'yc-front-door' }, { pattern: '*.example.com/*', script: 'another-worker' },
      { pattern: '*example.com/img/*', script: null }, { pattern: 'www.example.com/*', script: 'another-worker' }, { pattern: 'example.com/*', script: 'x' },
    ];
    expect(FD.routesFor(routes, 'firm.example.com').map((r) => r.pattern)).toEqual(['firm.example.com/*', '*.example.com/*', '*example.com/img/*']);
    expect(FD.routesFor(null, 'firm.example.com')).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('check: what comes next', () => {
  const H = 'firm.example-platform.test';
  const PUBROW = [{ hostname: H, role: 'public', status: 'active', brand_id: 7 }];
  const full = { accountProven: true, host: H, worker: { deployed: true }, secretSet: true, workerReady: true, mode: 'accept', hosts: [{ hostname: H, role: 'app', status: 'active' }], routed: true, log: { unread: null } };

  test.each([
    ['nothing exists', { worker: { deployed: false } }, true, /Next: node scripts\/frontDoor\.js deploy --apply$/],
    ['no secret row', { secretSet: false }, true, /Next: node scripts\/frontDoor\.js secret --apply$/],
    ['the Worker lacks a secret', { workerReady: false }, true, /Next: node scripts\/frontDoor\.js secret --apply$/],
    ['the mode is unread', { mode: null }, true, /mode could not be read.*Next: log gcloud in and run check again$/],
    ['mode off, the log read', { mode: 'off' }, true, /still runs mode off\. Next: Fred: runbook step 4 \(FRONT_DOOR_MODE=accept/],
    ['mode off, the log read and empty', { mode: 'off', log: { unread: null } }, true, /runbook step 4/],
    ['no hosts row: both forms of the host stage are named', { hosts: [] }, true, /^GO — mode accept; no hosts row for the host yet\. Next: node scripts\/frontDoor\.js host --apply --host firm\.example-platform\.test \(an app host under the platform domain\), or node scripts\/frontDoor\.js host --public --brand <id> --host firm\.example-platform\.test \(a brand's public host\), or node scripts\/frontDoor\.js host --portal \[--brand <id>\] --host firm\.example-platform\.test \(a client-portal host\)$/],
    ['the row is off', { hosts: [{ hostname: H, role: 'app', status: 'off' }] }, true, /host --apply --host/],
    ['the row is public and off', { hosts: [{ hostname: H, role: 'public', status: 'off' }] }, true, /no hosts row for the host yet\. Next: node scripts\/frontDoor\.js host --apply --host/],
    ['a row of an unknown role', { hosts: [{ hostname: H, role: 'staff', status: 'active' }] }, false, /^NO-GO — the hosts row of firm\.example-platform\.test has role 'staff' — not app, public or portal: the app serves no such host and this script will not guess what it is\. Correct the row\.$/],
    ['an app row with only path routes', { routed: false, part: 2 }, true, /^GO — mode accept, firm\.example-platform\.test is an app host; only some of its paths are routed to the Worker \(the ! line above\) — the whole hostname does not go to it yet\. Next: Fred: runbook step 7 \(a Custom Domain or the route firm\.example-platform\.test\/\*\), then node scripts\/frontDoor\.js check --host firm\.example-platform\.test$/],
    ['an app row whose routes or Custom Domains were not read — even when "routed"', { routed: true, unread: true }, true, /^GO — mode accept, firm\.example-platform\.test is an app host; its routes or its Custom Domains were not read \(the ! line above\)\. Next: put that right, then node scripts\/frontDoor\.js check --host firm\.example-platform\.test$/],
    ['a public row of another host', { hosts: [{ hostname: 'x' + H, role: 'public', status: 'active' }] }, true, /host --apply --host/],
    ['a public row, every expected route names the Worker', { hosts: PUBROW, missing: [] }, true, new RegExp(`^GO — mode accept, firm\\.example-platform\\.test is a public host and all ${NP} of its expected routes name the Worker\\. Next: node scripts/frontDoor\\.js prove --host firm\\.example-platform\\.test$`)],
    ['a public row, no expected route', { hosts: PUBROW, missing: [...L.PUBLIC_ROUTE_PATHS], routed: false }, true, new RegExp(`is a public host; none of its ${NP} expected routes exists\\. Next: node scripts/frontDoor\\.js routes --host firm\\.example-platform\\.test \\(it prints the Cache Rule to set first, by hand, and --apply creates the routes: runbook, "A brand's public host on someone else's site"\\)$`)],
    ['a public row, two expected routes missing', { hosts: PUBROW, missing: ['/m', '/api/readonly/front-door*'], routed: false }, true, new RegExp(`^GO — mode accept, firm\\.example-platform\\.test is a public host; 2 of its ${NP} expected routes do not exist: firm\\.example-platform\\.test/m, firm\\.example-platform\\.test/api/readonly/front-door\\*\\. Next: node scripts/frontDoor\\.js routes --host firm\\.example-platform\\.test \\(it prints the Cache Rule expression to save first, by hand, and --apply creates the missing routes: runbook, "A brand's public host on someone else's site", steps \\(b\\) and \\(c\\)\\)$`)],
    ['a public row whose routes were not read', { hosts: PUBROW, routed: undefined }, true, /is a public host; its routes were not read \(the ! line above\)\. Next: put that right, then node scripts\/frontDoor\.js check --host/],
    ['a public row: "routed" alone never sends it to prove', { hosts: PUBROW, routed: true }, true, /its routes were not read/],
    ['a public row with one route missing never goes to prove, whatever routed says', { hosts: PUBROW, missing: ['/m'], routed: true }, true, new RegExp(`1 of its ${NP} expected routes do not exist: firm\\.example-platform\\.test/m\\.`)],
    ['no route', { routed: false }, true, /runbook steps 6 and 7 \(the Cache Rule, then the route firm\.example-platform\.test\/\*\)/],
    ['everything', {}, true, /Next: node scripts\/frontDoor\.js prove --host firm\.example-platform\.test$/],
  ])('%s', (_n, over, ok, re) => {
    const r = FD.nextStep({ ...full, ...over });
    expect(r.ok).toBe(ok);
    expect(r.line).toMatch(re);
  });

  test('a public row never gets the app host\'s steps 6 and 7, nor an app row the public section', () => {
    const pubRow = { hosts: PUBROW, missing: [] };
    for (const missing of [[...L.PUBLIC_ROUTE_PATHS], ['/m'], undefined]) expect(FD.nextStep({ ...full, hosts: PUBROW, missing, routed: false }).line).not.toMatch(/steps 6 and 7|prove --host/);
    expect(FD.nextStep({ ...full, routed: false }).line).not.toMatch(/public host/);
    expect(FD.nextStep({ ...full }).line).toBe('GO — mode accept, firm.example-platform.test is routed to the Worker. Next: node scripts/frontDoor.js prove --host firm.example-platform.test');
    // the rungs before the host row are the same for both kinds
    expect(FD.nextStep({ ...full, ...pubRow, mode: 'off' }).line).toMatch(/runbook step 4/);
    expect(FD.nextStep({ ...full, ...pubRow, secretSet: false }).line).toMatch(/secret --apply$/);
  });

  // ── a portal host: the whole hostname, or not routed ─────────────────────────
  const PORROW = [{ hostname: H, role: 'portal', status: 'active' }];
  test.each([
    ['the whole hostname goes to the Worker', { routed: true, unread: false }, /^GO — mode accept, firm\.example-platform\.test is a portal host and the whole hostname goes to the Worker\. Next: node scripts\/frontDoor\.js prove --host firm\.example-platform\.test$/],
    ['not routed', { routed: false, unread: false }, /^GO — mode accept, firm\.example-platform\.test is a portal host; the whole hostname does not go to the Worker yet \(no Custom Domain and no route firm\.example-platform\.test\/\* names it\)\. Next: Fred: runbook, "A portal host" \(the Cache Rule, then the Custom Domain or the route firm\.example-platform\.test\/\*\), then node scripts\/frontDoor\.js check --host firm\.example-platform\.test$/],
    ['routed is not literally true', { routed: 'yes', unread: false }, /does not go to the Worker yet/],
    ['routed undefined', { routed: undefined, unread: false }, /does not go to the Worker yet/],
    ['the routes or the Custom Domains were not read — even when "routed"', { routed: true, unread: true }, /^GO — mode accept, firm\.example-platform\.test is a portal host; its routes or its Custom Domains were not read \(the ! line above\)\. Next: put that right, then node scripts\/frontDoor\.js check --host firm\.example-platform\.test$/],
    ['nobody said whether they were read', { routed: true }, /were not read/],
    ['unread is null', { routed: true, unread: null }, /were not read/],
    // the zone list answered with nothing for the name: no Custom Domain and no route of ours can name the host —
    // the next step is the other stage, never "put that right"
    ['unread because its zone is not in the configured account', { routed: false, unread: true, zoneNotOurs: true }, /^GO — mode accept, firm\.example-platform\.test is a portal host and its zone is not in the platform's Cloudflare account \(the ! line above\): no Custom Domain and no route of ours can name it\. Next: node scripts\/frontDoor\.js hostname add --host firm\.example-platform\.test --adopt \(runbook, "A portal host", \(c\), the third way\), then node scripts\/frontDoor\.js hostname status --host firm\.example-platform\.test$/],
    ['zoneNotOurs is not literally true', { routed: false, unread: true, zoneNotOurs: 'yes' }, /were not read \(the ! line above\)\. Next: put that right, then/],
    ['zoneNotOurs is false', { routed: false, unread: true, zoneNotOurs: false }, /were not read \(the ! line above\)\. Next: put that right, then/],
    ['zoneNotOurs on a row whose lists WERE read changes nothing', { routed: true, unread: false, zoneNotOurs: true }, /the whole hostname goes to the Worker\. Next: node scripts\/frontDoor\.js prove --host/],
  ])('a portal row, %s', (_n, over, re) => {
    const r = FD.nextStep({ ...full, hosts: PORROW, ...over });
    expect(r.ok).toBe(true);
    expect(r.line).toMatch(re);
  });

  test('a portal row never gets the app host\'s steps 6 and 7 nor the public section; never prove unless routed and read; an off portal row is no row', () => {
    for (const over of [{ routed: false, unread: false }, { routed: true, unread: true }, { routed: true }, {}]) {
      const line = FD.nextStep({ ...full, hosts: PORROW, routed: undefined, ...over }).line;
      expect(line).not.toMatch(/steps 6 and 7|someone else's site|prove --host/);
    }
    expect(FD.nextStep({ ...full, hosts: [{ hostname: H, role: 'portal', status: 'off' }] }).line).toMatch(/no hosts row for the host yet/);
    expect(FD.nextStep({ ...full, hosts: [{ hostname: 'x' + H, role: 'portal', status: 'active' }] }).line).toMatch(/no hosts row for the host yet/);
    // the rungs before the host row are the same for every kind
    expect(FD.nextStep({ ...full, hosts: PORROW, routed: true, unread: false, mode: 'off' }).line).toMatch(/runbook step 4/);
    expect(FD.nextStep({ ...full, hosts: PORROW, routed: true, unread: false, secretSet: false }).line).toMatch(/secret --apply$/);
    // a row handed over as the table holds it is read as the app reads it
    expect(FD.nextStep({ ...full, hosts: [{ hostname: H, role: 'Portal ', status: 'active' }], routed: true, unread: false }).line).toMatch(/is a portal host and the whole hostname goes to the Worker/);
    expect(FD.nextStep({ ...full, hosts: [{ hostname: H, role: 'PUBLIC', status: 'active', brand_id: 7 }], missing: [] }).line).toContain(`is a public host and all ${NP} of`);
    expect(FD.nextStep({ ...full, hosts: [{ hostname: H, role: 'App', status: 'active' }] }).line).toMatch(/is routed to the Worker/);
    // an app row is the whole hostname's too: lists that were not read never lead to prove
    expect(FD.nextStep({ ...full, unread: true }).line).not.toMatch(/prove --host/);
    expect(FD.nextStep({ ...full, unread: false }).line).toMatch(/is routed to the Worker\. Next: .*prove --host/);
  });


  test.each([
    ['gcloud failed', 'gcloud: exit 1: not logged in'],
    ['the answer hit its cap', 'the answer stopped at its limit of 1000 lines — there are more than were read'],
  ])('mode off with the off-mode log UNREAD (%s): NO-GO — never the line that points at accept', (_n, unread) => {
    const r = FD.nextStep({ ...full, mode: 'off', log: { unread } });
    expect(r.ok).toBe(false);
    expect(r.line).toMatch(/^NO-GO — .*off-mode log was not read/);
    expect(r.line).toContain(unread);
    expect(r.line).not.toMatch(/Next:/);
    expect(r.line).not.toMatch(/FRONT_DOOR_MODE=accept/);
  });

  test.each([[false], [undefined], [null], ['yes']])('the account guard not proven (%p): NO-GO at every rung, never a Next', (v) => {
    for (const over of [{}, { worker: { deployed: false } }, { secretSet: false }, { mode: 'off' }, { routed: false }]) {
      const r = FD.nextStep({ ...full, ...over, accountProven: v });
      expect(r.ok).toBe(false);
      expect(r.line).toMatch(/^NO-GO — the platform zone was not shown to be a zone of the configured account/);
      expect(r.line).not.toMatch(/Next:/);
    }
  });

  test('mode off with an INCOMPLETE off-mode log: NO-GO, not the accept step; other rungs unchanged', () => {
    const log = { unread: null, incomplete: '1 line(s) say 7 more pair(s) were sent than the app logged' };
    const r = FD.nextStep({ ...full, mode: 'off', log });
    expect(r.ok).toBe(false);
    expect(r.line).toMatch(/^NO-GO — .*off-mode log is incomplete \(1 line\(s\) say 7 more/);
    expect(r.line).not.toMatch(/Next:|FRONT_DOOR_MODE=accept/);
    expect(FD.nextStep({ ...full, mode: 'accept', log }).line).toMatch(/prove --host/);
    expect(FD.nextStep({ ...full, secretSet: false, mode: 'off', log }).line).toMatch(/secret --apply/);
  });

  test('an unread log matters to the accept step ONLY: before it and after it the ladder is unchanged', () => {
    const log = { unread: 'gcloud: down' };
    expect(FD.nextStep({ ...full, worker: { deployed: false }, mode: 'off', log }).line).toMatch(/deploy --apply/);
    expect(FD.nextStep({ ...full, secretSet: false, mode: 'off', log }).line).toMatch(/secret --apply/);
    expect(FD.nextStep({ ...full, mode: 'accept', log })).toMatchObject({ ok: true });
    expect(FD.nextStep({ ...full, mode: 'enforce', log }).line).toMatch(/prove --host/);
  });

  // ── the stage itself, every outside thing replaced ──────────────────────────
  const APP = 'https://app.example.test';
  const describeJson = (envList = []) => JSON.stringify({ status: { url: ORIGIN }, metadata: { annotations: { 'run.googleapis.com/urls': JSON.stringify([ORIGIN]) } }, spec: { template: { spec: { containers: [{ env: envList }] } } } });
  function checkWorld({ log = { stdout: '[]' }, routes = [], routesInfo = null, domainsInfo = null, domains = [], domainsReply = null, secrets = ['FRONT_DOOR_SECRET', 'ORIGIN_URL'], conn = {}, describe: desc = { stdout: describeJson() }, hostDiag = null, hostDiagAnswer = null, mapping = { stdout: JSON.stringify({ spec: { routeName: 'svpcac' }, status: { conditions: [{ type: 'Ready', status: 'True' }, { type: 'CertificateProvisioned', status: 'True' }, { type: 'DomainRoutable', status: 'True' }] } }) }, info = null } = {}) {
    const f = fakeRunner(baseRules([
      // `info`: what `gcloud info --format=json(installation.components)` answers here (null = the default: beta installed)
      ...(info ? [[/^gcloud info /, info]] : []),
      [/^gcloud beta run domain-mappings describe /, mapping],
      [/^git .* merge-base --is-ancestor e38b21e /, {}],
      [/ secret list --format json$/, { stdout: JSON.stringify(secrets.map((name) => ({ name, type: 'secret_text' }))) }],
      [/^gcloud run services describe svpcac /, desc],
      [/^gcloud logging read /, log],
    ]));
    const requests = [];
    const reply = (status, obj, headers = {}) => ({ status, headers, body: Buffer.from(JSON.stringify(obj)) });
    const request = async (url, opts = {}) => {
      requests.push({ url, headers: opts.headers || {} });
      if (url === APP + '/api/version') return reply(200, { commit: 'c'.repeat(40) });
      if (url === APP + FD.DIAG) return reply(401, { error: 'no key' });
      if (url === `https://${H}/api/version`) return reply(200, { commit: 'c'.repeat(40) }, { 'cf-ray': 'x' });
      if (hostDiag != null && url === `https://${H}${FD.DIAG}`) return reply(hostDiag, { error: 'x' }, { 'cf-ray': 'x' });
      if (hostDiagAnswer && url === `https://${H}${FD.DIAG}`) return hostDiagAnswer;
      if (/api\.cloudflare\.com\/client\/v4\/accounts\/[0-9a-f]{32}\/workers\/scripts\/yc-front-door\/subdomain$/.test(url)) return reply(200, { success: true, result: { enabled: false, previews_enabled: false } });
      if (/api\.cloudflare\.com\/client\/v4\/zones\/[0-9a-f]{32}\/workers\/routes$/.test(url)) return routes === null ? reply(403, { success: false }) : reply(200, { success: true, result: routes, ...(routesInfo ? { result_info: routesInfo } : {}) });
      if (/api\.cloudflare\.com\/client\/v4\/accounts\/[0-9a-f]{32}\/workers\/domains\?/.test(url)) return domainsReply || reply(200, { success: true, result: domains, ...(domainsInfo ? { result_info: domainsInfo } : {}) });
      return noRequest(url);
    };
    return { f, request, requests, connect: async () => fakeConn({ appUrl: APP, secretSet: true, hosts: [{ hostname: H }], ...conn }) };
  }
  const check = async (w, argv = ['check', '--host', H], { cfg = configFile(), zones } = {}) => runMain([...argv, '--config', cfg], { runChild: w.f.run, request: w.request, connect: w.connect, zones });

  describe('the tenant registry line: every hosts row against its row there — read-only, and never a verdict unless a name is another tenant\'s', () => {
    const T1 = { id: 1, slug: 'firm-one', status: 'active' };
    const run = async (registry, hosts = [{ hostname: H }]) => check(checkWorld({ conn: { registry, hosts } }));
    const line = (r) => r.text.split('\n').filter((l) => /tenant registry/.test(l));

    test('no registry on the server: no line at all', async () => {
      expect(line(await run(null))).toEqual([]);
    });

    test('every row has its row there, this tenant\'s, same role and status: one ✓ line', async () => {
      const r = await run({ tenant: T1, hosts: { [H]: { tenant_id: 1, role: 'app', status: 'active' } } });
      expect(line(r)).toHaveLength(1);
      expect(line(r)[0]).toMatch(/✓ tenant registry yc_frontdoor_test_registry\s+this database is tenant 1 \(firm-one, active\); every hosts row has its row there, this tenant's, same role and status/);
      expectOneVerdict(r, true);
    });

    test.each([
      ['no row there', {}, /firm\.example-platform\.test: no row there/],
      ['another status there', { [H]: { tenant_id: 1, role: 'app', status: 'off' } }, /firm\.example-platform\.test: app, off there/],
      ['another role there', { [H]: { tenant_id: 1, role: 'portal', status: 'active' } }, /firm\.example-platform\.test: portal, active there/],
    ])('%s: a ! line naming the row and how it is put right, and the verdict is what it was', async (_n, hosts, re) => {
      const r = await run({ tenant: T1, hosts });
      expect(line(r)).toHaveLength(1);
      expect(line(r)[0]).toMatch(/^\s*! tenant registry/);
      expect(line(r)[0]).toMatch(re);
      expect(line(r)[0]).toMatch(/writes its registry row when it is run again with --apply/);
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe((await run(null)).verdicts[0]);
    });

    test('a hosts row whose name is ANOTHER tenant\'s in the registry: a ✗ and a NO-GO', async () => {
      const r = await run({ tenant: T1, hosts: { [H]: { tenant_id: 2, role: 'app', status: 'active' } } });
      expect(line(r)[0]).toMatch(/^\s*✗ tenant registry .* ANOTHER tenant's in the registry — firm\.example-platform\.test: tenant 2's there/);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/a line above is marked ✗/);
    });

    test('an account that cannot read the registry: a ! line saying it was NOT COMPARED, and the verdict is what it was', async () => {
      const r = await run('denied');
      expect(line(r)).toHaveLength(1);
      expect(line(r)[0]).toMatch(/^\s*! tenant registry\s+NOT COMPARED — this database account cannot read the tenant registry yc_frontdoor_test_registry/);
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe((await run(null)).verdicts[0]);
    });

    test('nothing of it writes or locks', async () => {
      const w = checkWorld({ conn: { registry: { tenant: T1, hosts: {} } } });
      let conn;
      const connect = w.connect;
      w.connect = async () => { conn = await connect(); return conn; };
      await check(w);
      expect(conn.calls.filter((q) => /yc_frontdoor_test_registry/.test(q)).length).toBeGreaterThan(1);
      expect(conn.calls.filter((q) => /INSERT|UPDATE|DELETE|START TRANSACTION|FOR UPDATE/.test(q))).toEqual([]);
    });
  });

  test('mode off, the log read and empty → GO pointing at step 4; every request went to the app, the host or Cloudflare\'s API with a GET', async () => {
    const w = checkWorld();
    const r = await check(w);
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toMatch(/runbook step 4 \(FRONT_DOOR_MODE=accept/);
    expect(r.text).toMatch(/no line — nothing sends x-original-host/);
    expect(r.text).not.toContain(TOKEN);
    expect(w.requests.filter((q) => q.headers.authorization).every((q) => q.url.startsWith('https://api.cloudflare.com/client/v4/'))).toBe(true);
  });

  test.each([
    ['gcloud logging fails', { code: 1, stderr: 'ERROR: (gcloud.logging.read) PERMISSION_DENIED\n' }, /UNREAD — gcloud: exit 1/],
    ['gcloud logging hangs', { code: null, timedOut: true, ms: 60000 }, /UNREAD — gcloud: no answer within 60 s/],
    ['gcloud answers something that is not JSON', { stdout: 'Listed 0 items.\n' }, /UNREAD — gcloud did not answer JSON/],
    ['gcloud answers a JSON object, not a list', { stdout: '{}' }, /UNREAD — gcloud did not answer JSON/],
    ['the answer is as long as its limit', { stdout: JSON.stringify(Array.from({ length: 1000 }, () => ({ textPayload: '[frontDoor] client-sent host header Host=a.example.test x-original-host=b.example.test' }))) }, /UNREAD — the answer stopped at its limit of 1000 lines/],
  ])('mode off and %s → the row says UNREAD and the verdict is NO-GO, not the accept step', async (_n, log, re) => {
    const r = await check(checkWorld({ log }));
    expectOneVerdict(r, false);
    expect(r.text).toMatch(re);
    expect(r.verdicts[0]).toMatch(/off-mode log was not read/);
    expect(r.verdicts[0]).not.toMatch(/FRONT_DOOR_MODE=accept/);
  });

  test('one line short of the limit is a read log: its pairs are listed and the GO stands', async () => {
    const lines = Array.from({ length: 999 }, () => ({ textPayload: '[frontDoor] client-sent host header Host=a.example.test x-original-host=b.example.test' }));
    const r = await check(checkWorld({ log: { stdout: JSON.stringify(lines) } }));
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/999 line\(s\).*1 distinct: Host=a\.example\.test x-original-host=b\.example\.test ×999/);
  });

  test('the log is asked for with the limit the script then judges by, and for the overflow line as well as the pair lines', async () => {
    const w = checkWorld();
    await check(w);
    const args = w.f.calls.find((c) => /^gcloud logging read/.test(c.line)).args;
    expect(args).toContain('--limit=1000');
    expect(args[2]).toContain('(textPayload:"[frontDoor] client-sent host header" OR textPayload:"client-sent host header pairs not shown")');
  });

  test('the overflow line the script looks for is the one lib/frontDoor writes', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'frontDoor.js'), 'utf8');
    expect(src).toContain('console.log(`[frontDoor] ${notShown} more client-sent host header pairs not shown');
  });

  const PAIR = { textPayload: '[frontDoor] client-sent host header: Host=a.example.test x-original-host=b.example.test (read today; ignored once front_door_mode is accept)' };
  const MORE = (n) => ({ textPayload: `[frontDoor] ${n} more client-sent host header pairs not shown (the log keeps 20 an hour)` });
  test.each([
    ['with pair lines', [PAIR, MORE(7), PAIR, MORE(5)], /2 line\(s\).*1 distinct: Host=a\.example\.test x-original-host=b\.example\.test ×2/, /2 line\(s\) say 12 more pair\(s\)/],
    ['alone', [MORE(3)], /no pair line/, /1 line\(s\) say 3 more pair\(s\)/],
  ])('mode off and the app logged an OVERFLOW line (%s): the log is incomplete — NO-GO, not the accept step', async (_n, entries, pairsRe, moreRe) => {
    const r = await check(checkWorld({ log: { stdout: JSON.stringify(entries) } }));
    expectOneVerdict(r, false);
    expect(r.text).toMatch(pairsRe);
    expect(r.text).toMatch(/! off-mode log \(7 d\): INCOMPLETE/);
    expect(r.text).toMatch(moreRe);
    expect(r.verdicts[0]).toMatch(/off-mode log is incomplete/);
    expect(r.verdicts[0]).not.toMatch(/FRONT_DOOR_MODE=accept/);
  });

  const OURS = { pattern: `${H}/*`, script: 'yc-front-door' };
  const WILD = [
    ['a wildcard over the zone\'s subdomains', '*.example-platform.test/*'],
    ['a wildcard over the zone', '*example-platform.test/*'],
    ['a wildcard over everything', '*/*'],
  ];
  test.each([['with a scheme', 'https://*/*'], ['with a port', '*.example-platform.test:443/*']])('a wildcard-host /* route to ANOTHER Worker written %s is not known to lose to ours: a ✗ and a NO-GO, never prove', async (_n, pattern) => {
    const r = await check(checkWorld({ conn: { mode: 'accept' }, routes: [{ pattern, script: 'another-worker' }, OURS] }));
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ route covering/);
    expect(r.verdicts[0]).not.toMatch(/prove --host/);
  });
  test.each(WILD)('a wildcard-host /* route to ANOTHER Worker (%s) WITH our exact route in place: a ! naming it, and the GO stands', async (_n, pattern) => {
    const r = await check(checkWorld({ conn: { mode: 'accept' }, routes: [{ pattern, script: 'another-worker' }, OURS] }));
    expectOneVerdict(r, true);
    expect(r.text).toMatch(new RegExp(`! less specific route covering ${H.replace(/\./g, '\\.')}\\s+.*→ another-worker — not yc-front-door; .*is the more specific pattern and wins`));
    expect(r.text).not.toMatch(/✗ route covering/);
    expect(r.verdicts[0]).toMatch(/prove --host/);
  });

  test.each(WILD)('the same route (%s) WITHOUT our exact route: a ✗ and a NO-GO', async (_n, pattern) => {
    for (const mine of [[], [{ pattern: '*.example-platform.test/*', script: 'yc-front-door' }], [{ pattern: `${H}/api/*`, script: 'yc-front-door' }], [{ pattern: `${H}/*`, script: 'third-worker' }]]) {
      const r = await check(checkWorld({ routes: [{ pattern, script: 'another-worker' }, ...mine] }));
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ route covering .*→ another-worker/);
      expect(r.text).not.toMatch(/! less specific route/);
    }
  });

  test.each([
    ['a path of the host', `${H}/api/*`],
    ['the host itself', `${H}/*`],
    ['a wildcard host with a longer path', '*.example-platform.test/api/*'],
    ['a wildcard host with no path', '*.example-platform.test'],
  ])('a route to ANOTHER Worker that is not known to lose (%s) is a ✗ even with our exact route in place', async (_n, pattern) => {
    const r = await check(checkWorld({ routes: [{ pattern, script: 'another-worker' }, OURS] }));
    expectOneVerdict(r, false);
    expect(r.text).toMatch(new RegExp(`✗ route covering ${H.replace(/\./g, '\\.')}\\s+.*→ another-worker`));
    expect(r.verdicts[0]).toMatch(/marked ✗/);
  });

  test('a wildcard route with NO Worker, our exact route in place: a ! too; both kinds at once give both lines and a NO-GO', async () => {
    let r = await check(checkWorld({ conn: { mode: 'accept' }, routes: [{ pattern: '*.example-platform.test/*', script: '' }, OURS] }));
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/! less specific route covering .*→ \(no Worker\)/);
    r = await check(checkWorld({ routes: [{ pattern: '*.example-platform.test/*', script: 'a-worker' }, { pattern: `${H}/api/*`, script: 'b-worker' }, OURS] }));
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ route covering \S+\s+\S+\/api\/\* → b-worker — /);
    expect(r.text).toMatch(/! less specific route covering \S+\s+\*\.example-platform\.test\/\* → a-worker — /);
  });

  test('a route with NO Worker covering the host is a ✗ too (it switches Workers off for what it covers)', async () => {
    const r = await check(checkWorld({ routes: [{ pattern: `*.example-platform.test/*`, script: '' }] }));
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/→ \(no Worker\)/);
  });

  test('a route of another host, and a wildcard to OUR Worker, are not', async () => {
    const r = await check(checkWorld({ conn: { mode: 'accept' }, routes: [{ pattern: 'other.example-platform.test/*', script: 'another-worker' }, { pattern: '*.example-platform.test/*', script: 'yc-front-door' }] }));
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toMatch(/is routed to the Worker\. Next: node scripts\/frontDoor\.js prove --host/);
  });

  // ── the row's role as the app reads it; a zone that is not active; an app host is the whole hostname's ──
  describe('check judges a host by its row\'s role as the app reads it, and by lists that were really read', () => {
    const zoneOf = (over) => (url) => { const a = JSON.parse(zonesAnswer(url).body.toString()); a.result = a.result.map((z) => ({ ...z, ...over })); return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(a)) }; };
    const WHOLE = { pattern: `${H}/*`, script: 'yc-front-door' };
    const gateAnswer = () => ({ status: 401, headers: { 'cf-ray': 'x', 'cache-control': 'no-store, no-transform' }, body: Buffer.from(JSON.stringify({ error: FD.APP_NO_KEY_ERROR })) });

    test.each([['Public'], ['public  ']])('a row written %j is a PUBLIC host: <host>/* to our Worker is the ✗ it is on a public host, never "routed"', async (role) => {
      const r = await check(checkWorld({ conn: { mode: 'accept', hosts: [{ hostname: H, role, brand_id: 7 }] }, hostDiag: 401, routes: [WHOLE] }));
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ route sending more of \S+ to the Worker/);
      expect(r.text).toMatch(/hosts rows\s+firm\.example-platform\.test \[public\]/);
    });

    test.each([['Portal'], ['PORTAL ']])('a row written %j is a PORTAL host: path routes are not the whole hostname', async (role) => {
      const r = await check(checkWorld({ conn: { mode: 'accept', hosts: [{ hostname: H, role }] }, hostDiagAnswer: gateAnswer(), routes: [{ pattern: `${H}/api/*`, script: 'yc-front-door' }] }));
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/is a portal host; the whole hostname does not go to the Worker yet/);
    });

    test.each([['staff'], [' app']])('a row of role %j: NO-GO naming it, never a next step for some kind it might be', async (role) => {
      const r = await check(checkWorld({ conn: { mode: 'accept', hosts: [{ hostname: H, role }] }, routes: [WHOLE] }));
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/^NO-GO — the hosts row of firm\.example-platform\.test has role '.*' — not app, public or portal/);
      expect(r.verdicts[0]).not.toMatch(/prove|host --apply/);
    });

    test('an app host with a path route to our Worker AND a foreign route on another path: a ✗, and the part is named', async () => {
      const r = await check(checkWorld({ conn: { mode: 'accept' }, routes: [{ pattern: `${H}/api/readonly/front-door*`, script: 'yc-front-door' }, { pattern: `${H}/assets/*`, script: 'older-worker' }] }));
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ route covering \S+\s+\S+\/assets\/\* → older-worker/);
      expect(r.text).toMatch(/! routes sending only part of \S+ to the Worker\s+firm\.example-platform\.test\/api\/readonly\/front-door\* — /);
    });

    test.each([
      ['an app host', { mode: 'accept' }, {}, true, /is an app host; its routes or its Custom Domains were not read \(the ! line above\)/],
      ['a portal host', { mode: 'accept', hosts: [{ hostname: H, role: 'portal' }] }, { hostDiagAnswer: 'gate' }, true, /is a portal host; its routes or its Custom Domains were not read/],
      ['a public host', { mode: 'accept', hosts: [{ hostname: H, role: 'public', brand_id: 7 }] }, { hostDiag: 401 }, false, /./],
    ])('a zone that is pending is a zone that was not read — %s never goes to prove on it', async (_n, conn, o, ok, re) => {
      for (const zone of [{ status: 'pending' }, { name: 'example-platform.test.evil.test' }]) {
        const w = checkWorld({ conn, routes: [WHOLE], ...o, ...(o.hostDiagAnswer ? { hostDiagAnswer: gateAnswer() } : {}) });
        const r = await check(w, undefined, { zones: zoneOf(zone) });
        // another zone's name under the platform zone's own question is the account guard's NO-GO for every kind
        expectOneVerdict(r, zone.status ? ok : false);
        expect(r.verdicts[0]).toMatch(zone.status ? re : /^NO-GO — /);
        expect(r.verdicts[0]).not.toMatch(/prove --host/);
        expect(r.text).toMatch(zone.status ? /! Cloudflare \(read\)\s+zone example-platform\.test is "pending" at Cloudflare, not active — its routes do nothing, so nothing of it counts as read/ : /! Cloudflare \(read\)\s+zone example-platform\.test unread \(Cloudflare answered with another zone's name\)/);
        expect(r.text).not.toMatch(/✓ zone example-platform\.test/);
        expect(w.requests.some((q) => /\/workers\/(routes|domains)/.test(q.url))).toBe(false);
      }
    });
  });

  // ── a portal host: ours, whole — a Custom Domain or <host>/* ──────────────────
  describe('a portal host and its whole hostname', () => {
    const porConn = { mode: 'accept', hosts: [{ hostname: H, role: 'portal' }] };
    const gateAnswer = () => ({ status: 401, headers: { 'cf-ray': 'x', 'cache-control': 'no-store, no-transform' }, body: Buffer.from(JSON.stringify({ error: FD.APP_NO_KEY_ERROR })) });
    const porCheck = (o) => check(checkWorld({ conn: porConn, hostDiagAnswer: gateAnswer(), ...o }));
    const lineOf = (r, re) => r.lines.find((l) => re.test(l));
    const WHOLE = { pattern: `${H}/*`, script: 'yc-front-door' };

    test('<host>/* names our Worker: next is prove; the host is asked for the diagnostic path without a key, never /api/version', async () => {
      const w = checkWorld({ conn: porConn, routes: [WHOLE], hostDiagAnswer: gateAnswer() });
      const r = await check(w);
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe(`GO — mode accept, ${H} is a portal host and the whole hostname goes to the Worker. Next: node scripts/frontDoor.js prove --host ${H}`);
      const asked = w.requests.filter((q) => new URL(q.url).host === H);
      expect(asked.map((q) => new URL(q.url).pathname)).toEqual([FD.DIAG]);
      expect(asked.every((q) => !q.headers.authorization && !q.headers['x-readonly-api-key'])).toBe(true);
      expect(lineOf(r, /https:\/\/firm\.example-platform\.test\/api\/readonly\/front-door/)).toMatch(/^\s+✓ https:\S+\s+401 without a key, through Cloudflare — the app's key gate: the hostname reaches the app through the Worker$/);
      expect(r.text).toMatch(/hosts rows\s+firm\.example-platform\.test \[portal\]/);
      expect(r.text).not.toMatch(/^\s+✗ \S|routes sending only part/m);
    });

    test('a Custom Domain naming our Worker, with no route at all: routed', async () => {
      const r = await porCheck({ domains: [{ hostname: H, service: 'yc-front-door' }] });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/is a portal host and the whole hostname goes to the Worker\. Next: .*prove --host/);
    });

    test('a wildcard-hostname /* route naming our Worker covers the whole hostname', async () => {
      const r = await porCheck({ routes: [{ pattern: '*.example-platform.test/*', script: 'yc-front-door' }] });
      expect(r.verdicts[0]).toMatch(/the whole hostname goes to the Worker/);
    });

    test('nothing routed: the runbook section, never prove', async () => {
      const r = await porCheck({ routes: [{ pattern: `other.${H}/*`, script: 'yc-front-door' }] });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/is a portal host; the whole hostname does not go to the Worker yet .*Next: Fred: runbook, "A portal host"/);
      expect(r.text).not.toMatch(/routes sending only part/);
    });

    test.each([
      ['the diagnostic path only', [`${H}/api/readonly/front-door*`]],
      ['/api/* and /portal/*', [`${H}/api/*`, `${H}/portal/*`]],
      ['the root alone', [H]],
      ['<host>/* for http only', [`http://${H}/*`]],
    ])('path routes to our Worker are NOT the whole hostname (%s): a ! naming them, and never prove — and an APP host with the same routes is not routed either', async (_n, patterns) => {
      const routes = patterns.map((pattern) => ({ pattern, script: 'yc-front-door' }));
      const r = await porCheck({ routes });
      expectOneVerdict(r, true);
      expect(lineOf(r, /routes sending only part/)).toMatch(new RegExp(`^\\s+! routes sending only part of ${H.replace(/\./g, '\\.')} to the Worker\\s+${patterns.join('; ').replace(/[.*+?/]/g, '\\$&')} — every other path is answered by whatever the hostname's DNS record names, on the origin that holds the client's portal login\\. A portal host takes a Custom Domain or the route \\S+ \\(runbook, "A portal host"\\)$`));
      expect(r.verdicts[0]).toMatch(/the whole hostname does not go to the Worker yet/);
      expect(r.verdicts[0]).not.toMatch(/prove --host/);
      const app = await check(checkWorld({ conn: { mode: 'accept' }, routes }));
      expectOneVerdict(app, true);
      expect(app.verdicts[0]).toMatch(/is an app host; only some of its paths are routed to the Worker \(the ! line above\) — the whole hostname does not go to it yet\. Next: Fred: runbook step 7/);
      expect(app.verdicts[0]).not.toMatch(/prove --host/);
      expect(lineOf(app, /routes sending only part/)).toMatch(new RegExp(`^\\s+! routes sending only part of ${H.replace(/\./g, '\\.')} to the Worker\\s+${patterns.join('; ').replace(/[.*+?/]/g, '\\$&')} — every other path is answered by whatever the hostname's DNS record names\\. An app host takes a Custom Domain or the route \\S+/\\* \\(runbook step 7\\)$`));
    });

    test('not routed, and the only route of the hostname is ANOTHER Worker\'s: the ✗ names it, and it is never listed as a part sent to our Worker', async () => {
      const r = await porCheck({ routes: [{ pattern: `${H}/api/*`, script: 'another-worker' }] });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ route covering \S+\s+\S+\/api\/\* → another-worker/);
      expect(r.text).not.toMatch(/routes sending only part/);
    });

    test('a portal row that is OFF is no portal host to check: the host is asked /api/version as before, and its path routes are not called a part', async () => {
      const w = checkWorld({ conn: { mode: 'accept', hosts: [{ hostname: H, role: 'portal', status: 'off' }] }, routes: [{ pattern: `${H}/api/*`, script: 'yc-front-door' }], hostDiagAnswer: gateAnswer() });
      const r = await check(w);
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/no hosts row for the host yet/);
      expect(r.text).not.toMatch(/routes sending only part/);
      expect(w.requests.filter((q) => new URL(q.url).host === H).map((q) => new URL(q.url).pathname)).toEqual(['/api/version']);
    });

    test('a path route beside the whole-hostname route or a Custom Domain is no fault', async () => {
      for (const o of [{ routes: [WHOLE, { pattern: `${H}/api/*`, script: 'yc-front-door' }] }, { routes: [{ pattern: `${H}/api/*`, script: 'yc-front-door' }], domains: [{ hostname: H, service: 'yc-front-door' }] }]) {
        const r = await porCheck(o);
        expect(r.verdicts[0]).toMatch(/the whole hostname goes to the Worker/);
        expect(r.text).not.toMatch(/routes sending only part/);
      }
    });

    test('another Worker on the hostname is judged as on an app host: a route not known to lose is a ✗, a Custom Domain of another Worker is a ✗; a less specific wildcard is a !', async () => {
      let r = await porCheck({ routes: [WHOLE, { pattern: `${H}/api/*`, script: 'another-worker' }] });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ route covering \S+\s+\S+\/api\/\* → another-worker/);
      r = await porCheck({ routes: [WHOLE], domains: [{ hostname: H, service: 'another-worker' }] });
      expectOneVerdict(r, false);
      expect(lineOf(r, /✗ Custom Domain/)).toMatch(/→ another-worker — not yc-front-door: the host's origin is another Worker/);
      r = await porCheck({ routes: [WHOLE, { pattern: '*.example-platform.test/*', script: 'another-worker' }] });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! less specific route covering/);
      expect(r.verdicts[0]).toMatch(/prove --host/);
    });

    test('routes or Custom Domains NOT READ: never prove, whatever the other read shows', async () => {
      let r = await porCheck({ routes: null, domains: [{ hostname: H, service: 'yc-front-door' }] });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! Cloudflare \(read\)\s+routes of example-platform\.test unread/);
      expect(r.verdicts[0]).toMatch(/is a portal host; its routes or its Custom Domains were not read \(the ! line above\)\. Next: put that right/);
      r = await porCheck({ routes: [WHOLE], domainsReply: { status: 403, headers: {}, body: Buffer.from('{"success":false}') } });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! Cloudflare \(read\)\s+custom domains of example-platform\.test unread/);
      expect(r.verdicts[0]).toMatch(/were not read/);
      expect(r.verdicts[0]).not.toMatch(/prove --host/);
    });

    test.each([
      ['a 404 (the app does not take the request as the front door\'s)', (a) => { a.status = 404; }, /answered 404 without a key, not the app's 401 — the hostname does not reach the app as a portal host/],
      ['a 401 that did not come through Cloudflare', (a) => { delete a.headers['cf-ray']; }, /no cf-ray header .* — the hostname does not reach the app as a portal host: it is not routed to the Worker, the Worker lacks a secret, the mode is off, or the app has not read the row yet/],
      ['a 401 with somebody else\'s body', (a) => { a.body = Buffer.from('{"error":"x"}'); }, /a body that is not the app's key gate's — the hostname does not reach/],
    ])('the host answering the keyless question with %s is a fact with its reason, not a ✓ — and not a ✗', async (_n, bend, re) => {
      const a = gateAnswer();
      bend(a);
      const r = await porCheck({ routes: [WHOLE], hostDiagAnswer: a });
      expectOneVerdict(r, true);
      const line = lineOf(r, /https:\/\/firm\.example-platform\.test\/api\/readonly\/front-door/);
      expect(line).toMatch(re);
      expect(line).toMatch(/^ {4}https:/);
    });

    test('the host not answering is a ! and blocks nothing', async () => {
      const w = checkWorld({ conn: porConn, routes: [WHOLE] });
      const inner = w.request;
      w.request = async (url, opts) => { if (url === `https://${H}${FD.DIAG}`) throw new Error('getaddrinfo ENOTFOUND'); return inner(url, opts); };
      const r = await check(w);
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! https:\/\/firm\.example-platform\.test\s+no answer \(getaddrinfo ENOTFOUND\)/);
    });
  });


  // ── a brand's public host: path routes, each a route of its own ───────────────
  describe('a public host and its path routes', () => {
    const PATHS = L.PUBLIC_ROUTE_PATHS;
    const ours = (paths = PATHS) => paths.map((p) => ({ pattern: H + p, script: 'yc-front-door' }));
    const pubConn = { mode: 'accept', hosts: [{ hostname: H, role: 'public', brand_id: 7 }] };
    const pubCheck = (o) => check(checkWorld({ conn: pubConn, hostDiag: 401, ...o }));
    const lineOf = (r, re) => r.lines.find((l) => re.test(l));

    test('the expected routes, pinned: every path the landing allowlist serves but /favicon.ico — folders, never a bare letter; the diagnostic route last', () => {
      expect([...PATHS]).toEqual([
        '/b/*', '/book/*', '/api/book/*', '/m', '/m/*', '/api/m/*', '/api/manage-config', '/u/*',
        '/c/*', '/t/*', '/d/*', '/r/*', '/v/*', '/api/v/*', '/p', '/p/*', '/f/*',
        '/forms/render.html*', '/forms/hooks/*', '/api/ext/*',
        '/docReq*', '/api/public/docs/*', '/api/public/get-upload-link', '/api/public/upload-landed', '/api/public/upload-complete',
        '/theme.css', '/css/yc-forms.css', '/js/yc-forms.js', '/css/vendor/bootstrap-5.3.3.min.css', '/js/vendor/sweetalert2-11.26.25.all.min.js',
        '/api/readonly/front-door*',
      ]);
      expect(Object.isFrozen(PATHS)).toBe(true);
      expect(PATHS[PATHS.length - 1]).toBe(FD.DIAG + '*');
      expect(new Set(PATHS).size).toBe(PATHS.length);
      // no two of them can match one URL: each request has exactly one route
      for (const a of PATHS) for (const b of PATHS) if (a !== b) expect([a, b, L.routePathsOverlap(a, b)]).toEqual([a, b, false]);
      // every one is a pattern Cloudflare takes: at most one *, at the very end; and none is a bare-letter prefix (`/m*`, `/p*`)
      for (const p of PATHS) {
        expect([p, /^\/[A-Za-z0-9._/-]+\*?$/.test(p)]).toEqual([p, true]);
        if (p.endsWith('*')) expect([p, /\/\*$|\.html\*$|\/docReq\*$|front-door\*$/.test(p)]).toEqual([p, true]);
      }
      const covered = (path) => PATHS.some((p) => L.routeCoversUrl(H + p, H, path));
      for (const path of ['/b/slug', '/book/slug', '/b/slug?c=tok', '/api/book/slug/config', '/api/book/slug/slots?date=2026-12-09', '/api/book/slug', '/m', '/m/', '/m/tok', '/api/m/tok', '/api/m/tok/slots?date=x', '/api/m/tok/cancel', '/u/AAAAAAAAAAAAAAAAAAAAAA', '/u/AAAAAAAAAAAAAAAAAAAAAA/prefs', '/api/manage-config', FD.DIAG, FD.DIAG + '?x=%2F',
        '/p', '/p/', '/p/a-page', '/p/a-page?utm=1', '/c/AAAAAAAAAAAA', '/c/AAAAAAAAAAAA/respond', '/t/AAAAAAAAAAAA/status.svg', '/d/AAAAAAAAAAAA/yes', '/r/short', '/v/welcome?ct=T', '/api/v/welcome/track', '/f/intake?c=T',
        '/forms/render.html?form_key=intake&ext=1', '/forms/render.html', '/docReq?case=AB12CD34', '/docReq', '/api/public/docs/AB12CD34', '/api/public/get-upload-link', '/api/public/upload-landed', '/api/public/upload-complete', '/forms/hooks/intake.js', '/api/ext/forms/intake', '/theme.css', '/css/yc-forms.css', '/js/yc-forms.js', '/css/vendor/bootstrap-5.3.3.min.css', '/js/vendor/sweetalert2-11.26.25.all.min.js']) expect([path, covered(path)]).toEqual([path, true]);
      // …and the brand's own site keeps everything else: the look-alikes of every single-letter prefix, /forms itself, the
      // other files of /css and /js, an exact path asked with a query string, and /favicon.ico
      for (const path of ['/', '/media', '/mediation/about', '/menu', '/b', '/book', '/api/readonly/sql', '/api/version', '/scripts.js', '/m?x=1', '/api/manage-config?x=1', '/u', '/uploads/a.png', '/user/1',
        '/pricing', '/products/a', '/p?x=1', '/contact', '/cart', '/c', '/tag/news', '/team', '/t', '/docs', '/download/a', '/d', '/resources', '/r', '/video', '/v', '/faq', '/features', '/f',
        '/api/vx', '/api/v', '/api/ext', '/api/extra', '/forms', '/forms/', '/forms/contact.html', '/forms/render.htm', '/forms/hooks', '/forms/hook/a.js',
        '/theme.css?v=2', '/theme.css.map', '/css/yc-forms.css?v=2', '/css/site.css', '/css/', '/css/vendorx/a.css', '/css/vendor/', '/css/vendor/site.css', '/css/vendor/bootstrap-5.3.4.min.css', '/css/vendor/bootstrap-5.3.3.min.css?v=1', '/js/vendor/purify-3.4.16.min.js', '/js/vendor/app.js', '/js/yc-forms.js?v=2', '/js/app.js', '/js/', '/favicon.ico', '/style.css', '/docreq', '/docs/a', '/doc', '/api/public', '/api/public/docs', '/api/public/other', '/api/public/get-upload-link/x', '/api/publicity']) expect([path, covered(path)]).toEqual([path, false]);
    });

    test('every expected route names our Worker: ✓, next is prove; the host is asked for the diagnostic path without a key, not /api/version', async () => {
      const w = checkWorld({ conn: pubConn, routes: ours(), hostDiag: 401 });
      const r = await check(w);
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toContain(`is a public host and all ${NP} of its expected routes name the Worker. Next: node scripts/frontDoor.js prove --host`);
      expect(lineOf(r, /expected routes of /)).toMatch(new RegExp(`^\\s+✓ expected routes of firm\\.example-platform\\.test\\s+all ${NP} name yc-front-door$`));
      expect(r.text).not.toMatch(/✗ (route|Custom)/);
      expect(w.requests.filter((q) => new URL(q.url).host === H).map((q) => new URL(q.url).pathname)).toEqual([FD.DIAG]);
      expect(r.text).toMatch(/✓ https:\/\/firm\.example-platform\.test\/api\/readonly\/front-door\s+401 without a key, through Cloudflare — the app's key gate: this path reaches the app/);
      expect(w.requests.filter((q) => new URL(q.url).host === H).every((q) => !q.headers.authorization && !q.headers['x-readonly-api-key'])).toBe(true);
    });

    test.each(PATHS.map((p) => [p]))('with %s missing the host is NOT routed: a ! row naming exactly that route, GO to the routes stage and never to prove', async (gone) => {
      const r = await pubCheck({ routes: ours(PATHS.filter((p) => p !== gone)) });
      expectOneVerdict(r, true);
      expect(lineOf(r, /that do not exist/)).toMatch(new RegExp(`^\\s+! expected routes of \\S+ that do not exist\\s+${(H + gone).replace(/[.*+?/]/g, '\\$&')}$`));
      expect(r.verdicts[0]).toContain(`1 of its ${NP} expected routes do not exist: ${H}${gone}.`);
      expect(r.verdicts[0]).toContain(`Next: node scripts/frontDoor.js routes --host ${H} (`);
      expect(r.verdicts[0]).not.toMatch(/prove --host/);
      expect(r.text).not.toMatch(/all \d+ name/);
    });

    test('a route of the hostname that only LOOKS like an expected one does not count: /m* for /m and /m/*, another case, http only, another host', async () => {
      const r = await pubCheck({ routes: [...ours(PATHS.filter((p) => !['/m', '/m/*', '/b/*', '/book/*'].includes(p))), { pattern: `${H}/B/*`, script: 'older-worker' }, { pattern: `http://${H}/book/*`, script: 'older-worker' }, { pattern: `x${H}/m`, script: 'yc-front-door' }, { pattern: `${H}/m*`, script: 'older-worker' }] });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toContain(`4 of its ${NP} expected routes do not exist: ${H}/b/*, ${H}/book/*, ${H}/m, ${H}/m/*.`);
    });

    test('no route of the host: none of the expected routes exists → the routes stage; the brand\'s own site answering the diagnostic path is a fact, not a ✗', async () => {
      const r = await pubCheck({ routes: [{ pattern: `other.${H}/b/*`, script: 'yc-front-door' }], hostDiag: 404 });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toContain(`is a public host; none of its ${NP} expected routes exists. Next: node scripts/frontDoor.js routes --host ${H} (`);
      expect(r.verdicts[0]).toMatch(/runbook, "A brand's public host on someone else's site"\)$/);
      expect(r.text).toMatch(/ {3}https:\/\/\S+\/api\/readonly\/front-door\s+404 without a key, through Cloudflare — not the app's key gate \(401\)/);
    });

    test.each([[0], [1], [7]])('an older Worker still holds expected routes (%i already repointed): a ✗ naming exactly those and the repoint, never "<host>/*" as the cure; NO-GO', async (n) => {
      const r = await pubCheck({ routes: PATHS.map((p, i) => ({ pattern: H + p, script: i < n ? 'yc-front-door' : 'older-worker' })), hostDiag: 404 });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/marked ✗/);
      const line = lineOf(r, /✗ route covering/);
      expect(line.match(/→ older-worker/g)).toHaveLength(PATHS.length - n);
      expect(line).toMatch(/Repoint each one to yc-front-door in place \(runbook, "A brand's public host on someone else's site"\); do not add firm\.example-platform\.test\/\*/);
      expect(line).not.toMatch(/to outrank it/);
      expect(r.text).not.toMatch(/that do not exist/);       // held by another Worker is not "does not exist"
    });

    // ── item: the WHOLE hostname must never go to the Worker ──────────────────
    test.each([
      ['<host>/*', `${H}/*`],
      ['the bare host (the root path)', H],
      ['a wildcard hostname with /*', '*.example-platform.test/*'],
      ['a wildcard over the zone', '*example-platform.test/*'],
      ['the old /m*', `${H}/m*`],
      ['a wider path', `${H}/api/*`],
      ['a path nobody expects', `${H}/blog/*`],
      ['a vendored file\'s OLD name, left behind by a version bump', `${H}/js/vendor/sweetalert2-11.20.0.all.min.js`],
      ['a folder of vendored files', `${H}/js/vendor/*`],
    ])('a route naming OUR Worker that is not an expected one (%s) is a ✗ — with every expected route in place too: pages of the brand\'s own site would go to the app', async (_n, pattern) => {
      for (const base of [[], ours()]) {
        const r = await pubCheck({ routes: [...base, { pattern, script: 'yc-front-door' }] });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(/marked ✗/);
        const line = lineOf(r, /✗ route sending more of/);
        expect(line).toContain(`${pattern} → yc-front-door — names yc-front-door and is not one of the expected path routes: it hands pages of the brand's own site to the app. Delete it`);
        expect(r.text).not.toMatch(/Next: .*prove --host/);
      }
    });

    test.each([
      ['the route list says it holds more than it returned (total_count)', { routes: ours(), routesInfo: { page: 1, per_page: 20, count: NP, total_count: NP + 4, total_pages: 1 } }, /routes of example-platform\.test unread \(the answer holds \d+ of \d+ — a part of a list is not the list\)/],
      ['the route list is page 1 of 2', { routes: ours(), routesInfo: { page: 1, total_pages: 2 } }, /routes of example-platform\.test unread \(the answer is page 1 of 2 — a part of a list is not the list\)/],
      ['the Custom Domain list says it holds more than it returned', { routes: ours(), domainsInfo: { total_count: 3 } }, /custom domains of example-platform\.test unread \(the answer holds 0 of 3 — a part of a list is not the list\)/],
    ])('check, a public host: %s → the list is NOT READ — never "all routes name the Worker", never a next step of prove', async (_n, o, re) => {
      const r = await pubCheck(o);
      expect(r.text).toMatch(re);
      expect(r.text).not.toMatch(/Next: .*prove --host/);
      if (o.routesInfo) expect(r.text).not.toMatch(/all \d+ name/);
    });

    test('check, a public host: a result_info that agrees with what was returned is a list that was read', async () => {
      const r = await pubCheck({ routes: ours(), routesInfo: { page: 1, per_page: 50, count: NP, total_count: NP, total_pages: 1 }, domainsInfo: { total_count: 0, total_pages: 0 } });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(new RegExp(`all ${NP} name yc-front-door`));
      expect(r.verdicts[0]).toMatch(/Next: .*prove --host/);
    });

    test('a Custom Domain of the public host naming OUR Worker is a ✗ and never "routed" — with every expected route and with none', async () => {
      for (const routes of [[], ours()]) {
        const r = await pubCheck({ routes, domains: [{ hostname: H, service: 'yc-front-door' }] });
        expectOneVerdict(r, false);
        expect(lineOf(r, /✗ Custom Domain/)).toMatch(/→ yc-front-door — the Worker is the origin of the WHOLE hostname: the brand's entire site goes to the app\. Remove the Custom Domain; a public host takes path routes only/);
        expect(r.verdicts[0]).toMatch(/marked ✗/);
      }
    });

    test('the brand\'s own business does not block: its site\'s Custom Domain, and its routes that touch no expected path, are facts', async () => {
      const r = await pubCheck({ routes: [...ours(), { pattern: `${H}/blog/*`, script: 'brand-site' }, { pattern: `${H}/wp-admin/*`, script: '' }], domains: [{ hostname: H, service: 'brand-site' }] });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/prove --host/);
      expect(lineOf(r, /other routes of/)).toMatch(/^ {4}other routes of \S+\s+\S+\/blog\/\* → brand-site; \S+\/wp-admin\/\* → \(no Worker\) — the brand's own: not yc-front-door, not an expected path$/);
      expect(r.text).not.toMatch(/✗ (route|Custom)|Repoint/);
      expect(lineOf(r, /Custom Domains for/)).toMatch(/→ brand-site$/);
    });

    test.each([
      ['an older /m*', `${H}/m*`], ['the brand site as <host>/*', `${H}/*`], ['a wider /api/*', `${H}/api/*`], ['a narrower /b/x/*', `${H}/b/x/*`], ['a wildcard hostname', '*.example-platform.test/*'],
    ])('a foreign route that is not expected but OVERLAPS an expected path (%s): a ! to read, no repoint advice, and it does not block', async (_n, pattern) => {
      const r = await pubCheck({ routes: [...ours(), { pattern, script: 'older-worker' }] });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/prove --host/);
      expect(lineOf(r, /! route overlapping an expected path/)).toContain(`${pattern} → older-worker — not yc-front-door and not an expected pattern, but it matches URLs an expected route matches`);
      expect(r.text).not.toMatch(/Repoint|other routes of/);
    });

    test('publicRouteState sorts every covering route into exactly one group, and the routes of other hosts into none', () => {
      const routes = [
        { pattern: `${H}/b/*`, script: 'yc-front-door' }, { pattern: `https://${H.toUpperCase()}/m`, script: 'yc-front-door' }, { pattern: `${H}/m/*`, script: 'older' },
        { pattern: `${H}/*`, script: 'yc-front-door' }, { pattern: `${H}/m*`, script: 'older' }, { pattern: `${H}/blog/*`, script: null }, { pattern: `sub.${H}/b/*`, script: 'yc-front-door' },
      ];
      const s = FD.publicRouteState(routes, H);
      expect(s.ours.map((r) => r.path)).toEqual(['/b/*', '/m']);
      expect(s.foreign.map((r) => r.path)).toEqual(['/m/*']);
      expect(s.extraOurs.map((r) => r.pattern)).toEqual([`${H}/*`]);
      expect(s.overlap.map((r) => r.pattern)).toEqual([`${H}/m*`]);
      expect(s.other.map((r) => r.pattern)).toEqual([`${H}/blog/*`]);
      expect(s.missing).toEqual(PATHS.filter((p) => !['/b/*', '/m'].includes(p)));
      expect(FD.publicRouteState(null, H).missing).toEqual([...PATHS]);
    });

    test('the routes unread for a public host: a ✗ and NO-GO — nothing is shown about what goes to the Worker', async () => {
      const w = checkWorld({ conn: pubConn, hostDiag: 401 });
      const inner = w.request;
      w.request = async (url, opts) => (/\/workers\/routes$/.test(url) ? { status: 403, headers: {}, body: Buffer.from('{"success":false}') } : inner(url, opts));
      const r = await check(w);
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/! Cloudflare \(read\)\s+routes of \S+ unread \(HTTP 403\)/);
      expect(lineOf(r, /✗ Worker routes for/)).toMatch(/NOT READ/);
      expect(r.text).not.toMatch(/✗ Custom Domains for/);
      // an APP row with the same unread answer keeps its ! and no ✗
      const a = checkWorld({ conn: { mode: 'accept' } });
      const innerA = a.request;
      a.request = async (url, opts) => (/\/workers\/routes$/.test(url) ? { status: 403, headers: {}, body: Buffer.from('{"success":false}') } : innerA(url, opts));
      const ra = await check(a);
      expectOneVerdict(ra, true);
      expect(ra.text).toMatch(/! Cloudflare \(read\)\s+routes of \S+ unread/);
      expect(ra.text).not.toMatch(/NOT READ/);
    });

    test('Custom Domains unread for a public host: a ✗ and NO-GO even with every expected route in place — it could hide the whole hostname', async () => {
      const bad = { status: 403, headers: {}, body: Buffer.from(JSON.stringify({ success: false, errors: [{ code: 10000 }] })) };
      const all = PATHS.map((p) => ({ pattern: H + p, script: 'yc-front-door' }));
      let r = await check(checkWorld({ conn: pubConn, hostDiag: 401, routes: all, domainsReply: bad }));
      expectOneVerdict(r, false);
      expect(lineOf(r, /✗ Custom Domains for/)).toMatch(/NOT READ .* a Custom Domain would hand the whole hostname/);
      expect(r.text).not.toMatch(/✗ Worker routes for/);
      // the same world with the answer read is the GO it was
      r = await check(checkWorld({ conn: pubConn, hostDiag: 401, routes: all }));
      expectOneVerdict(r, true);
      expect(r.text).not.toMatch(/NOT READ/);
    });

    test('the same routes for an APP row keep the app wording and the app rule: one route to our Worker is routed, a foreign path route is "not known to lose"', async () => {
      let r = await check(checkWorld({ conn: { mode: 'accept' }, routes: PATHS.map((p, i) => ({ pattern: H + p, script: i < 7 ? 'yc-front-door' : 'older-worker' })) }));
      expectOneVerdict(r, false);
      expect(lineOf(r, /✗ route covering/)).toMatch(/and there is no firm\.example-platform\.test\/\* → yc-front-door route to outrank it; look at it in the dashboard$/);
      r = await check(checkWorld({ conn: { mode: 'accept' }, routes: [{ pattern: `${H}/*`, script: 'yc-front-door' }], domains: [{ hostname: H, service: 'yc-front-door' }] }));
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe('GO — mode accept, firm.example-platform.test is routed to the Worker. Next: node scripts/frontDoor.js prove --host firm.example-platform.test');
      expect(r.text).not.toMatch(/sending more of|expected routes/);
    });
  });

  // ── Custom Domains: the other way a host reaches the Worker (the first real host, 2026-12-08) ──
  test('a Custom Domain of the host → our Worker, no route: the host is routed, and the question named the host', async () => {
    const w = checkWorld({ conn: { mode: 'accept' }, domains: [{ hostname: H, service: 'yc-front-door' }] });
    const r = await check(w);
    expectOneVerdict(r, true);
    expect(r.text).toMatch(new RegExp(`Custom Domains for ${H.replace(/\./g, '\\.')}\\s+${H.replace(/\./g, '\\.')} → yc-front-door`));
    expect(r.verdicts[0]).toMatch(/is routed to the Worker\. Next: node scripts\/frontDoor\.js prove --host/);
    const q = w.requests.filter((x) => /\/workers\/domains\?/.test(x.url));
    expect(q).toHaveLength(1);
    expect(q[0].url.endsWith(`/workers/domains?hostname=${H}`)).toBe(true);
  });

  test('a Custom Domain of ANOTHER host does not route this one, whatever the API\'s filter returned', async () => {
    const r = await check(checkWorld({ conn: { mode: 'accept' }, domains: [{ hostname: `x${H}`, service: 'yc-front-door' }, { hostname: `sub.${H}`, service: 'yc-front-door' }] }));
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/Custom Domains for \S+\s+none/);
    expect(r.verdicts[0]).toMatch(/neither a route nor a Custom Domain for it.*runbook steps 6 and 7/);
  });

  test('the host\'s Custom Domain names ANOTHER Worker: a ✗ and a NO-GO, even with our route in place', async () => {
    for (const routes of [[], [OURS]]) {
      const r = await check(checkWorld({ conn: { mode: 'accept' }, routes, domains: [{ hostname: H, service: 'another-worker' }] }));
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ Custom Domain \S+\s+\S+ → another-worker — not yc-front-door/);
      expect(r.verdicts[0]).toMatch(/marked ✗/);
    }
  });

  test('our Custom Domain with a route of the host to another Worker: still a ✗ (a route runs before a Custom Domain)', async () => {
    const r = await check(checkWorld({ conn: { mode: 'accept' }, routes: [{ pattern: `${H}/api/*`, script: 'another-worker' }], domains: [{ hostname: H, service: 'yc-front-door' }] }));
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ route covering .*→ another-worker/);
  });

  test('Custom Domains unread: a ! line, and never prove — with our whole-hostname route in place too (the list could hide another Worker as the origin)', async () => {
    const bad = { status: 403, headers: {}, body: Buffer.from(JSON.stringify({ success: false, errors: [{ code: 10000 }] })) };
    let r = await check(checkWorld({ conn: { mode: 'accept' }, domainsReply: bad }));
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/! Cloudflare \(read\)\s+custom domains of \S+ unread \(HTTP 403\)/);
    expect(r.verdicts[0]).toMatch(/is an app host; its routes or its Custom Domains were not read/);
    r = await check(checkWorld({ conn: { mode: 'accept' }, domainsReply: bad, routes: [OURS] }));
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toMatch(/is an app host; its routes or its Custom Domains were not read \(the ! line above\)\. Next: put that right/);
    expect(r.verdicts[0]).not.toMatch(/prove --host/);
  });

  test('--app-url that is not the app_url row: NO-GO, and no request was made anywhere', async () => {
    const w = checkWorld();
    const r = await check(w, ['check', '--host', H, '--app-url', 'https://app.elsewhere.test']);
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/--app-url is not the app this database names/);
    expect(w.requests.filter((q) => /elsewhere/.test(q.url))).toHaveLength(0);
  });

  // ── a FIRM's whole public host (the crossover): a public row with no brand ──
  describe('a public host of the FIRM is the whole hostname: judged like an app or a portal host, with the undo read', () => {
    const firmConn = (more = []) => ({ mode: 'accept', hosts: [{ hostname: H, role: 'public', is_primary: 1 }, ...more] });
    const gate = () => ({ status: 401, headers: { 'cf-ray': 'x', 'cache-control': 'no-store, no-transform' }, body: Buffer.from(JSON.stringify({ error: FD.APP_NO_KEY_ERROR })) });
    const WHOLE = { pattern: `${H}/*`, script: 'yc-front-door' };
    const firmCheck = (o = {}) => { const w = checkWorld({ conn: firmConn(), hostDiagAnswer: gate(), ...o }); return check(w).then((r) => ({ ...r, w })); };
    const mappingCalls = (r) => r.w.f.calls.filter((c) => /^gcloud beta run domain-mappings/.test(c.line));

    test('nothing routed: GO naming the runbook section of the firm\'s hosts — not prove, not a brand\'s path routes', async () => {
      const r = await firmCheck({ hostDiag: 200, hostDiagAnswer: null });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe(`GO — mode accept, ${H} is a public host of the firm; the whole hostname does not go to the Worker yet (no route ${H}/* names it). Next: Fred: runbook, "The firm's own hosts (4lsg.com, www)" (the zone at Cloudflare and node scripts/frontDoor.js zone first, then the Cache Rule, the route ${H}/* and the record proxied), then node scripts/frontDoor.js check --host ${H}`);
      expect(r.text).not.toMatch(/expected routes|someone else's site|route sending more of/);
    });

    test('<host>/* names the Worker: routed, next is prove — the ✗ a brand\'s host gets for that route is gone, and the host is asked the diagnostic path without a key', async () => {
      const r = await firmCheck({ routes: [WHOLE] });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe(`GO — mode accept, ${H} is a public host of the firm and the whole hostname goes to the Worker. Next: node scripts/frontDoor.js prove --host ${H}`);
      expect(r.text).not.toMatch(/route sending more of|Delete it|expected routes/);
      expect(r.text).toMatch(/✓ https:\/\/firm\.example-platform\.test\/api\/readonly\/front-door\s+401 without a key, through Cloudflare — the app's key gate: the hostname reaches the app through the Worker/);
      expect(r.w.requests.some((q) => q.url === `https://${H}/api/version`)).toBe(false);
    });

    test('the SAME routes on a BRAND\'s row keep the path-route judgement: <host>/* is its ✗', async () => {
      const w = checkWorld({ conn: { mode: 'accept', hosts: [{ hostname: H, role: 'public', brand_id: 7 }] }, hostDiag: 401, routes: [WHOLE] });
      const r = await check(w);
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ route sending more of \S+ to the Worker/);
      expect(w.f.calls.some((c) => /domain-mappings/.test(c.line))).toBe(false);          // the undo is a firm host's: not read for a brand's
    });

    test('only path routes — a brand\'s — are not the whole hostname: a ! naming them, never prove', async () => {
      const r = await firmCheck({ routes: L.PUBLIC_ROUTE_PATHS.map((p) => ({ pattern: H + p, script: 'yc-front-door' })) });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! routes sending only part of firm\.example-platform\.test to the Worker\s+firm\.example-platform\.test\/b\/\*; .* — every other path is answered by whatever the hostname's DNS record names\. A firm's public host takes the route firm\.example-platform\.test\/\*/);
      expect(r.verdicts[0]).toMatch(/the whole hostname does not go to the Worker yet/);
      expect(r.verdicts[0]).not.toMatch(/prove --host/);
    });

    test('<host>/* and a path route of ours beside it: the path route is a ! (not needed), and the host is routed', async () => {
      const r = await firmCheck({ routes: [WHOLE, { pattern: `${H}/api/*`, script: 'yc-front-door' }] });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! routes sending only part of \S+ to the Worker\s+firm\.example-platform\.test\/api\/\* — firm\.example-platform\.test\/\* already takes every path: these are not needed/);
      expect(r.verdicts[0]).toMatch(/prove --host/);
    });

    test.each([
      ['another Worker holds a path of the host', [WHOLE, { pattern: `${H}/assets/*`, script: 'older-worker' }], /✗ route covering firm\.example-platform\.test\s+firm\.example-platform\.test\/assets\/\* → older-worker/],
      ['a route of the host names no Worker', [WHOLE, { pattern: `${H}/static/*`, script: null }], /✗ route covering \S+\s+\S+\/static\/\* → \(no Worker\)/],
      ['<host>/* names another Worker and ours is missing', [{ pattern: `${H}/*`, script: 'older-worker' }], /✗ route covering \S+\s+\S+\/\* → older-worker — not yc-front-door, and there is no \S+\/\* → yc-front-door route to outrank it/],
    ])('%s: a ✗ and NO-GO', async (_n, routes, re) => {
      const r = await firmCheck({ routes });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(re);
      expect(r.verdicts[0]).toMatch(/marked ✗/);
    });

    test.each([
      ['of our own Worker', 'yc-front-door'], ['of another Worker', 'older-worker'],
    ])('a Custom Domain of the host %s is a ✗ — it replaces the DNS record that is the undo — and never "routed"', async (_n, service) => {
      for (const routes of [[], [WHOLE]]) {
        const r = await firmCheck({ routes, domains: [{ hostname: H, service }] });
        expectOneVerdict(r, false);
        expect(r.text).toMatch(new RegExp(`✗ Custom Domain firm\\.example-platform\\.test\\s+firm\\.example-platform\\.test → ${service} — a Custom Domain replaces the hostname's DNS record, and that record \\(the Cloud Run domain mapping behind it\\) is the way back\\. Remove the Custom Domain`));
      }
      // a Custom Domain of ANOTHER hostname is nothing to this host
      const ok = await firmCheck({ routes: [WHOLE], domains: [{ hostname: 'x' + H, service }] });
      expectOneVerdict(ok, true);
    });

    test('the routes unread: a ✗ and NO-GO; the Custom Domains unread: a ✗ and NO-GO, with <host>/* in place too', async () => {
      let r = await firmCheck({ routes: null });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ Worker routes for firm\.example-platform\.test\s+NOT READ/);
      r = await firmCheck({ routes: [WHOLE], domainsReply: { status: 403, headers: {}, body: Buffer.from('{"success":false}') } });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ Custom Domains for firm\.example-platform\.test\s+NOT READ .*a Custom Domain would have replaced the DNS record that is the undo/);
    });

    test('nextStep (pure): a firm\'s row with a list unread is a NO-GO, never a GO to "put that right"; a brand\'s row is untouched', () => {
      const firm = { ...full, hosts: [{ hostname: H, role: 'public', status: 'active', brand_id: null }] };
      for (const unread of [true, undefined]) {
        const n = FD.nextStep({ ...firm, routed: true, unread });
        expect([n.ok, /^NO-GO — \S+ is a public host of the firm and its routes or its Custom Domains were not read/.test(n.line)]).toEqual([false, true]);
      }
      expect(FD.nextStep({ ...firm, routed: false, unread: false }).line).toMatch(/whole hostname does not go to the Worker yet/);
      expect(FD.nextStep({ ...firm, routed: true, unread: false }).line).toMatch(/whole hostname goes to the Worker\. Next: node scripts\/frontDoor\.js prove --host/);
      // missing = [] would send a BRAND's row to prove; on a firm's row it is not looked at
      expect(FD.nextStep({ ...firm, routed: false, unread: false, missing: [] }).line).not.toMatch(/prove --host/);
      expect(FD.nextStep({ ...firm, hosts: [{ ...firm.hosts[0], brand_id: 7 }], missing: [] }).line).toContain(`is a public host and all ${NP} of`);
    });

    // ── the undo: the Cloud Run domain mapping the DNS record goes back to ──
    test('the mapping is asked of gcloud read-only, by the host\'s name, and a ready one is a ✓', async () => {
      const r = await firmCheck({ routes: [WHOLE] });
      expect(mappingCalls(r).map((c) => c.args)).toEqual([['beta', 'run', 'domain-mappings', 'describe', '--domain', H, '--region', 'us-east1', '--project', 'lsg-api-425223', '--format=json']]);
      expect(mappingCalls(r)[0].timeoutMs).toBe(60000);
      expect(r.text).toMatch(/✓ Cloud Run domain mapping of firm\.example-platform\.test \(the undo\)\s+exists, Ready, its certificate provisioned — the DNS record set back to DNS only returns the host to it/);
    });

    const mappingJson = (conds, routeName = 'svpcac') => ({ stdout: JSON.stringify({ spec: { routeName }, status: { conditions: conds } }) });
    // not proxied: the host answers, and not through Cloudflare (no cf-ray)
    const NOT_CF = { hostDiagAnswer: { status: 200, headers: {}, body: Buffer.from('ok') } };
    const UNREAD = [
      ['gcloud fails otherwise', { code: 1, stderr: 'ERROR: (gcloud) PERMISSION_DENIED: no access\n' }, /! Cloud Run domain mapping of \S+ \(the undo\)\s+UNREAD — gcloud: exit 1.*Whether the undo still exists is not known/],
      ['gcloud hangs', { code: null, timedOut: true, ms: 60000 }, /\(the undo\)\s+UNREAD — gcloud: no answer within 60 s/],
      ['gcloud answers something that is not a mapping', { stdout: '{"status":{}}' }, /\(the undo\)\s+UNREAD — gcloud did not answer a domain mapping with status\.conditions/],
      ['gcloud answers text', { stdout: 'Listed 0 items.' }, /\(the undo\)\s+UNREAD — gcloud did not answer a domain mapping/],
      // S1: "there is none" is ONE answer — NOT_FOUND naming THIS host and the kind DOMAIN_MAPPING. Each of these also says "not found"
      ['a NOT_FOUND naming ANOTHER host', NO_MAPPING('x.firm.example-platform.test'), /\(the undo\)\s+UNREAD — gcloud: exit 1/],
      ['a NOT_FOUND naming this host as another KIND', NO_MAPPING('firm.example-platform.test', 'SERVICE'), /\(the undo\)\s+UNREAD — gcloud: exit 1/],
      ['a NOT_FOUND that names no resource', { code: 1, stderr: 'ERROR: (gcloud.beta.run.domain-mappings.describe) NOT_FOUND: Resource not found\n' }, /\(the undo\)\s+UNREAD — gcloud: exit 1/],
      ['a project that was not found', { code: 1, stderr: "ERROR: (gcloud.beta.run.domain-mappings.describe) NOT_FOUND: Project 'example-project' not found or deleted. The domain mapping does not exist.\n" }, /\(the undo\)\s+UNREAD — gcloud: exit 1/],
      ['the words without the code', { code: 1, stderr: "ERROR: Resource 'firm.example-platform.test' of kind 'DOMAIN_MAPPING' could not be read: it does not exist or you have no access\n" }, /\(the undo\)\s+UNREAD — gcloud: exit 1/],
      ['the real not-found text from a gcloud that was KILLED at the time limit', { ...NO_MAPPING('firm.example-platform.test'), code: null, timedOut: true, ms: 60000 }, /\(the undo\)\s+UNREAD — gcloud: no answer within 60 s/],
    ];
    // S4: `gcloud beta` is run only when gcloud's own list of installed components names it
    test.each([
      ['the component is not installed', GCLOUD_INFO(['bq', 'core', 'gsutil']), /! Cloud Run domain mapping of \S+ \(the undo\)\s+UNREAD — gcloud's beta component is not installed — install it once, by hand: gcloud components install beta \(this script never installs it, and never runs `gcloud beta` without it\)\. Whether the undo still exists is not known/],
      ['gcloud info fails', { code: 1, stderr: 'ERROR: gcloud crashed\n' }, /\(the undo\)\s+UNREAD — whether gcloud's beta component is installed was not read, so the mapping was not asked \(gcloud: exit 1/],
      ['gcloud info answers text', { stdout: 'Google Cloud SDK [573.0.0]\n' }, /\(the undo\)\s+UNREAD — whether gcloud's beta component is installed was not read, so the mapping was not asked \(gcloud info did not list its installed components\)/],
      ['gcloud info answers a list, not an object keyed by component', { stdout: JSON.stringify({ installation: { components: ['beta', 'core'] } }) }, /gcloud info did not list its installed components/],
      ['gcloud info lists components without `core` (not the list it is taken for)', { stdout: JSON.stringify({ installation: { components: { beta: '1' } } }) }, /gcloud info did not list its installed components/],
      ['gcloud info answers no components at all', { stdout: '{}' }, /gcloud info did not list its installed components/],
    ])('%s: the undo is NOT READ — a ! naming why — and `gcloud beta` is never run', async (_n, info, re) => {
      const r = await firmCheck({ routes: [WHOLE], info });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(re);
      expect(mappingCalls(r)).toEqual([]);
      expect(r.w.f.calls.filter((c) => /^gcloud info/.test(c.line)).map((c) => c.args)).toEqual([['info', '--format=json(installation.components)']]);
      expect(r.lines.find((l) => /\(the undo\)/.test(l))).toMatch(/^ {2}! /);
    });
    test('two mappings read in one run ask gcloud for its components ONCE — and a gcloud without the component is not asked a second time either', async () => {
      for (const [ids, betaCalls] of [[['beta', 'core'], 2], [['core'], 0]]) {
        const f = fakeRunner([[/^gcloud info /, GCLOUD_INFO(ids)], [/^gcloud beta run domain-mappings describe /, (c) => NO_MAPPING(c.args[c.args.indexOf('--domain') + 1])]]);
        const ctx = FD.makeContext(FD.parseArgs(['check']), { env: {}, runChild: f.run });
        const a = await ctx.domainMapping('a.example.test');
        const b = await ctx.domainMapping('b.example.test');
        expect([a, b].map((m) => !!m.missing)).toEqual(betaCalls ? [true, true] : [false, false]);
        expect(f.calls.filter((c) => /^gcloud info/.test(c.line))).toHaveLength(1);
        expect(f.calls.filter((c) => /^gcloud beta/.test(c.line))).toHaveLength(betaCalls);
      }
    });
    test('the component is looked up before the mapping is asked, once, with prompts off like every gcloud child', async () => {
      const r = await firmCheck({ routes: [WHOLE] });
      const g = r.w.f.calls.filter((c) => /^gcloud (info|beta)/.test(c.line));
      expect(g.map((c) => c.args.slice(0, 2).join(' '))).toEqual(['info --format=json(installation.components)', 'beta run']);
      expect(g.every((c) => c.env.CLOUDSDK_CORE_DISABLE_PROMPTS === '1')).toBe(true);
    });
    test.each(UNREAD)('the undo NOT READ (%s): a ! with the reason — never a ✓, never a ✗ — routed or not', async (_n, mapping, re) => {
      for (const o of [{ routes: [WHOLE] }, NOT_CF]) {
        const r = await firmCheck({ ...o, mapping });
        expectOneVerdict(r, true);
        expect(r.text).toMatch(re);
        expect(r.lines.filter((l) => /\(the undo\)/.test(l))).toHaveLength(1);
        expect(r.lines.find((l) => /\(the undo\)/.test(l))).toMatch(/^ {2}! /);
      }
    });

    const GONE = [
      ['there is none', NO_MAPPING('firm.example-platform.test'), /\(the undo\)\s+NONE — gcloud finds no domain mapping of firm\.example-platform\.test: setting the DNS record back to DNS only would lead nowhere\. The undo is gone\./],
      ['its certificate is not provisioned', mappingJson([{ type: 'Ready', status: 'False' }, { type: 'CertificateProvisioned', status: 'Unknown' }]), /\(the undo\)\s+exists, but is not ready \(Ready not True, CertificateProvisioned not True\)/],
      ['it is Ready and the certificate condition is missing', mappingJson([{ type: 'Ready', status: 'True' }]), /\(the undo\)\s+exists, but is not ready \(Ready True, CertificateProvisioned not True\)/],
      ['it maps the name to another service', mappingJson([{ type: 'Ready', status: 'True' }, { type: 'CertificateProvisioned', status: 'True' }], 'other-svc'), /\(the undo\)\s+exists, but maps the name to "other-svc", not svpcac\./],
    ];
    test.each(GONE)('the undo READ and not there to go back to (%s), the host NOT routed and NOT proxied: a ✗ and NO-GO — no undo, do not start', async (_n, mapping, re) => {
      const r = await firmCheck({ ...NOT_CF, mapping });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toBe('NO-GO — a line above is marked ✗ — put that right before any stage.');
      const line = r.lines.filter((l) => /\(the undo\)/.test(l));
      expect(line).toHaveLength(1);
      expect(line[0]).toMatch(/^ {2}✗ /);
      expect(line[0]).toMatch(re);
      expect(line[0]).toMatch(/ The host is not routed or proxied yet: do NOT start without an undo — put the mapping right first \(runbook, "The firm's own hosts \(4lsg\.com, www\)"\)$/);
      expect(r.lines.filter((l) => l.startsWith('  ✗ '))).toHaveLength(1);
    });

    test.each(GONE)('…(%s) once the host IS routed: the same loud ✗, and the verdict is the routing\'s — stopping would change nothing; the line says so', async (_n, mapping, re) => {
      const r = await firmCheck({ routes: [WHOLE], mapping });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe(`GO — mode accept, ${H} is a public host of the firm and the whole hostname goes to the Worker. Next: node scripts/frontDoor.js prove --host ${H}`);
      const line = r.lines.filter((l) => /\(the undo\)/.test(l));
      expect(line).toHaveLength(1);
      expect(line[0]).toMatch(/^ {2}✗ /);
      expect(line[0]).toMatch(re);
      expect(line[0]).toMatch(/ The host is ALREADY routed to the Worker, so this does not decide the verdict below — but there is NO way back by DNS until the mapping is put right \(runbook, /);
    });

    test('…and proxied without a route yet (answered through Cloudflare): already started too — the ✗ stays, the verdict is not its', async () => {
      const r = await firmCheck({ mapping: GONE[0][1] });
      expectOneVerdict(r, true);
      expect(r.lines.find((l) => /\(the undo\)/.test(l))).toMatch(/^ {2}✗ .* The host is ALREADY answered through Cloudflare, so this does not decide the verdict below/);
    });

    test('…routed, its record not proxied yet (the host answers without cf-ray): routed alone counts as started', async () => {
      const r = await firmCheck({ routes: [WHOLE], ...NOT_CF, mapping: GONE[0][1] });
      expectOneVerdict(r, true);
      expect(r.lines.find((l) => /\(the undo\)/.test(l))).toMatch(/^ {2}✗ .* The host is ALREADY routed to the Worker, so this does not decide the verdict below/);
    });

    test('a ✗ that does not decide is the undo\'s alone: any other ✗ beside it is still a NO-GO', async () => {
      const r = await firmCheck({ routes: [WHOLE], mapping: GONE[0][1], domains: [{ hostname: H, service: 'yc-front-door' }] });
      expectOneVerdict(r, false);
      expect(r.lines.filter((l) => l.startsWith('  ✗ '))).toHaveLength(2);
    });

    test('the undo is a firm host\'s line: an app host and a portal host are not asked about', async () => {
      for (const hosts of [[{ hostname: H }], [{ hostname: H, role: 'portal' }]]) {
        const w = checkWorld({ conn: { mode: 'accept', hosts }, hostDiagAnswer: gate(), routes: [WHOLE] });
        const r = await check(w);
        expect(r.text).not.toMatch(/the undo/);
        expect(w.f.calls.some((c) => /domain-mappings/.test(c.line))).toBe(false);
      }
    });

    // ── a row that redirects to its primary (www) ──
    test('a row with redirect_to_primary = 1 and a primary beside it is asked the diagnostic path by POST; the primary itself, and a row whose flag is off, by GET', async () => {
      const asked = async (hosts) => {
        const w = checkWorld({ conn: { mode: 'accept', hosts }, routes: [WHOLE] });
        const methods = [];
        const inner = w.request;
        w.request = async (url, opts = {}) => { if (url === `https://${H}${FD.DIAG}`) { methods.push([opts.method || 'GET', Buffer.isBuffer(opts.body) ? opts.body.length : null, (opts.headers || {})['content-type'] || null]); return gate(); } return inner(url, opts); };
        const r = await check(w);
        expectOneVerdict(r, true);
        return { methods, r };
      };
      const www = await asked([{ hostname: 'apex.example-platform.test', role: 'public', is_primary: 1 }, { hostname: H, role: 'public', redirect_to_primary: 1 }]);
      expect(www.methods).toEqual([['POST', 0, FD.PROOF_TYPE]]);
      expect(www.r.text).toMatch(/✓ https:\/\/firm\.example-platform\.test\/api\/readonly\/front-door \(POST: the row redirects a GET to its primary\)\s+401 without a key, through Cloudflare/);
      // the flag on the group's own primary redirects nothing [src lib/publicHosts.js redirectsToPrimary]
      expect((await asked([{ hostname: H, role: 'public', is_primary: 1, redirect_to_primary: 1 }, { hostname: 'apex.example-platform.test', role: 'public' }])).methods).toEqual([['GET', null, null]]);
      expect((await asked([{ hostname: 'apex.example-platform.test', role: 'public', is_primary: 1 }, { hostname: H, role: 'public' }])).methods).toEqual([['GET', null, null]]);
      // …and a primary of ANOTHER group (a brand's) is not this row's primary
      expect((await asked([{ hostname: 'apex.example-platform.test', role: 'public', is_primary: 1, brand_id: 7 }, { hostname: H, role: 'public', redirect_to_primary: 1 }])).methods).toEqual([['GET', null, null]]);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the wrong-account guard: the platform zone is a zone of the configured account', () => {
  const H = 'firm.example-platform.test';
  // the two ids swapped in the config file: wrangler's login lists BOTH accounts, so only the zone tells
  const swapped = () => configFile('', { account: OTHER, other: ACCOUNT });
  const reply = (status, obj) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(obj)) });
  const zoneObj = (over = {}) => ({ id: '0f'.repeat(16), name: 'example-platform.test', status: 'active', plan: { name: 'Free Website' }, account: { id: ACCOUNT }, ...over });
  const BAD = [
    ['the ids swapped (the zone is not listed to that account)', { cfg: swapped }, /is NOT a zone of the configured account .*names the wrong account/],
    ['the API ignoring the account filter and naming another account', { zones: () => reply(200, { success: true, result: [zoneObj({ account: { id: OTHER } })] }) }, /lists the zone example-platform\.test under another account/],
    ['a zone object that names no account', { zones: () => reply(200, { success: true, result: [zoneObj({ account: undefined })] }) }, /under another account/],
    ['an answer listing some other zone', { zones: () => reply(200, { success: true, result: [zoneObj({ name: 'example-platform.test.evil.test' })] }) }, /is NOT a zone of the configured account/],
    ['success: false', { zones: () => reply(403, { success: false, errors: [{ code: 9109 }] }) }, /did not say whether the zone .* \(HTTP 403\)/],
    ['an answer that is not JSON', { zones: () => ({ status: 502, headers: {}, body: Buffer.from('<html>') }) }, /did not say whether .* \(HTTP 502\)/],
    ['a result that is not a list', { zones: () => reply(200, { success: true, result: null }) }, /did not say whether/],
    ['no answer', { zones: () => { throw new Error('ETIMEDOUT'); } }, /did not say whether .* \(ETIMEDOUT\)/],
    ['FRONT_DOOR_APP_ZONE missing from the config', { cfg: () => configFile('', { zone: null }) }, /FRONT_DOOR_APP_ZONE is not in .*nothing shows that the configured account is the right one/],
  ];

  test.each(BAD)('deploy --apply and the dry run are refused on %s: git is not asked, wrangler deploy never runs', async (_n, o, re) => {
    for (const argv of [['deploy', '--apply'], ['deploy']]) {
      const f = fakeRunner(baseRules());
      const r = await runMain([...argv, '--config', (o.cfg || configFile)()], { runChild: f.run, zones: o.zones });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      expect(r.verdicts[0]).toMatch(/nothing was changed$/);
      expect(f.calls.filter((c) => c.cmd === 'git' || / deploy( |$)| secret /.test(c.line))).toEqual([]);
      expect(r.text).not.toContain(ACCOUNT); expect(r.text).not.toContain(OTHER);
    }
  });

  test.each(BAD)('secret --apply and rotate --apply are refused on %s: the Worker is not asked, the database never opened, nothing put', async (_n, o, re) => {
    for (const stage of ['secret', 'rotate']) {
      const f = fakeRunner(baseRules());
      let opened = 0;
      const r = await runMain([stage, '--apply', '--config', (o.cfg || configFile)()], { runChild: f.run, zones: o.zones, connect: async () => { opened += 1; return fakeConn(); } });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      expect(opened).toBe(0);
      expect(f.calls.filter((c) => c.cmd !== 'npx' || / secret | deploy/.test(c.line))).toEqual([]);
    }
  });

  test('the question is ONE GET, to Cloudflare\'s API, for the zone by name and the configured account', async () => {
    const asked = [];
    const f = fakeRunner(baseRules());
    await runMain(['deploy', '--apply', '--config', swapped()], { runChild: f.run, zones: (url) => { asked.push(url); return zonesAnswer(url); } });
    expect(asked).toEqual([`https://api.cloudflare.com/client/v4/zones?name=example-platform.test&account.id=${OTHER}`]);
  });

  test('the right account: the stage says so and goes on', async () => {
    const f = fakeRunner(baseRules([[/^git /, { code: 1 }]]));
    const r = await runMain(['deploy', '--apply', '--config', configFile()], { runChild: f.run });
    expect(r.text).toMatch(/✓ the zone example-platform\.test is a zone of the configured account/);
    expect(r.verdicts[0]).toMatch(/git rev-parse failed/);
  });

  // check: the same guard as a ✗ line
  const world = () => {
    const f = fakeRunner(baseRules([
      [/^git .* merge-base --is-ancestor e38b21e /, {}],
      [/ secret list --format json$/, { stdout: '[]' }],
      [/^gcloud run services describe svpcac /, { stdout: JSON.stringify({ status: { url: ORIGIN }, spec: { template: { spec: { containers: [{ env: [] }] } } } }) }],
      [/^gcloud logging read /, { stdout: '[]' }],
    ]));
    const request = async (url) => {
      if (url === 'https://app.example.test/api/version') return reply(200, { commit: 'c'.repeat(40) });
      if (url === 'https://app.example.test' + FD.DIAG) return reply(401, {});
      if (url === `https://${H}/api/version`) return reply(522, {});
      if (/\/subdomain$/.test(url)) return reply(200, { success: true, result: { enabled: false, previews_enabled: false } });
      if (/\/workers\/routes$/.test(url)) return reply(200, { success: true, result: [] });
      if (/\/workers\/domains\?/.test(url)) return reply(200, { success: true, result: [] });
      return noRequest(url);
    };
    return { f, request, connect: async () => fakeConn() };
  };
  test.each(BAD)('check marks it ✗ (not !) and ends NO-GO on %s', async (_n, o, re) => {
    const w = world();
    const r = await runMain(['check', '--host', H, '--config', (o.cfg || configFile)()], { runChild: w.f.run, request: w.request, connect: w.connect, zones: o.zones });
    expectOneVerdict(r, false);
    const line = r.lines.find((l) => /account guard/.test(l));
    expect(line).toMatch(/^\s+✗ account guard/);
    expect(line).toMatch(re);
    expect(r.verdicts[0]).toMatch(/marked ✗/);
    expect(r.text).not.toMatch(/Next:/);
  });

  test('check with the right account: ✓, and the verdict is the ladder\'s', async () => {
    const w = world();
    const r = await runMain(['check', '--host', H, '--config', configFile()], { runChild: w.f.run, request: w.request, connect: w.connect });
    expectOneVerdict(r, true);
    expect(r.lines.find((l) => /account guard/.test(l))).toMatch(/^\s+✓ account guard\s+the zone example-platform\.test is a zone of the configured account$/);
    expect(r.verdicts[0]).toMatch(/secret --apply$/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('host --apply runs only from a clean checkout of a landed commit', () => {
  const git = (over = {}) => [
    [/^git .* rev-parse --short HEAD$/, { stdout: 'abc1234\n' }],
    [/^git .* status --porcelain/, over.status || { stdout: '' }],
    [/^git .* fetch --quiet origin main$/, over.fetch || {}],
    [/^git .* merge-base --is-ancestor HEAD refs\/remotes\/origin\/main$/, over.anc || {}],
  ];
  test.each([
    ['uncommitted changes', { status: { stdout: '?? cloudflare/front-door/notes.txt\n' } }, /uncommitted changes/],
    ['a commit that is not on origin/main', { anc: { code: 1 } }, /not on origin\/main/],
    ['a fetch that fails', { fetch: { code: 128 } }, /git fetch origin main failed/],
  ])('refused on %s: no INSERT, no transaction', async (_n, over, re) => {
    const conn = fakeConn();
    const f = fakeRunner(git(over));
    const r = await runMain(['host', '--apply', '--host', 'firm.example-platform.test', '--config', configFile()], { runChild: f.run, connect: async () => conn });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
    expect(conn.calls.some((q) => /INSERT|START TRANSACTION|FOR UPDATE/.test(q))).toBe(false);
  });

  test('the read-only run asks git nothing', async () => {
    const f = fakeRunner([]);
    const r = await runMain(['host', '--host', 'firm.example-platform.test', '--config', configFile()], { runChild: f.run, connect: async () => fakeConn() });
    expectOneVerdict(r, true);
    expect(f.calls).toHaveLength(0);
  });

  test.each([
    ['uncommitted changes', { status: { stdout: ' M scripts/frontDoor.js\n' } }, /uncommitted changes/],
    ['a commit that is not on origin/main', { anc: { code: 1 } }, /not on origin\/main/],
  ])('host --public --apply is refused on %s before the brand or the host is read for the write: no INSERT, no transaction, no brands query', async (_n, over, re) => {
    const conn = fakeConn();
    const f = fakeRunner(git(over));
    const r = await runMain(['host', '--public', '--brand', '3', '--apply', '--host', 'firm.example-platform.test', '--config', configFile()], { runChild: f.run, connect: async () => conn });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
    expect(conn.calls.some((q) => /INSERT|START TRANSACTION|FOR UPDATE|brands/.test(q))).toBe(false);
  });

  test('host --public: the platform-zone rule is the app variant\'s — a brand\'s own domain needs --allow-other-zone, and the database is not opened without it', async () => {
    let opened = 0;
    const r = await runMain(['host', '--public', '--brand', '3', '--host', 'brand-site.test', '--config', configFile()], { runChild: fakeRunner([]).run, connect: async () => { opened += 1; return fakeConn(); } });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/brand-site\.test is not under the platform domain example-platform\.test — a firm's own domain takes --allow-other-zone; nothing was written/);
    expect(opened).toBe(0);
  });

  test.each([
    ['uncommitted changes', ['--brand', '3'], { status: { stdout: ' M scripts/frontDoor.js\n' } }, /uncommitted changes/],
    ['a commit that is not on origin/main', ['--brand', '3'], { anc: { code: 1 } }, /not on origin\/main/],
    ['a commit that is not on origin/main (the firm\'s own portal)', [], { anc: { code: 1 } }, /not on origin\/main/],
  ])('host --portal --apply is refused on %s before the brand or the host is read for the write: no INSERT, no transaction, no brands query', async (_n, brand, over, re) => {
    const conn = fakeConn();
    const f = fakeRunner(git(over));
    const r = await runMain(['host', '--portal', ...brand, '--apply', '--host', 'firm.example-platform.test', '--config', configFile()], { runChild: f.run, connect: async () => conn });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
    expect(conn.calls.some((q) => /INSERT|START TRANSACTION|FOR UPDATE|brands/.test(q))).toBe(false);
  });

  test('host --portal: the platform-zone rule is the app variant\'s — a brand\'s own domain needs --allow-other-zone, and the database is not opened without it', async () => {
    let opened = 0;
    const r = await runMain(['host', '--portal', '--brand', '3', '--host', 'portal.brand-site.test', '--config', configFile()], { runChild: fakeRunner([]).run, connect: async () => { opened += 1; return fakeConn(); } });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/portal\.brand-site\.test is not under the platform domain example-platform\.test — a firm's own domain takes --allow-other-zone; nothing was written/);
    expect(opened).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// What the engine does to the loser of two runs is not reproducible on demand
// (the real-engine twin races them and accepts either ending): here the
// engine's error is handed to ensurePublicHost at each statement that can get
// one, through a connection that answers the statements before it.
describe('ensurePublicHost: the engine ending this run for another one', () => {
  function conn(failAt, code) {
    const calls = [];
    const query = async (sql) => {
      calls.push(sql);
      if (failAt.test(sql)) throw Object.assign(new Error(`engine says ${code}`), { code });
      if (/information_schema\.COLUMNS .*'hosts'/.test(sql)) return [['id', 'hostname', 'role', 'is_primary', 'redirect_to_primary', 'brand_id', 'status'].map((c) => ({ c }))];
      if (/information_schema\.STATISTICS/.test(sql)) return [[{ i: 'uq_hosts_hostname' }]];
      if (/information_schema\.COLUMNS .*'brands'/.test(sql)) return [['id', 'name', 'active'].map((c) => ({ c }))];
      if (/^(START TRANSACTION|ROLLBACK|COMMIT)$/.test(sql)) return [[]];
      if (/FROM brands WHERE id = \? FOR UPDATE$/.test(sql)) return [[{ id: 7, name: 'Brand Seven', active: 1 }]];
      if (/FROM hosts WHERE hostname = \? FOR UPDATE$/.test(sql)) return [[]];
      if (/^SELECT COUNT\(\*\) AS n FROM hosts/.test(sql)) return [[{ n: 0 }]];
      throw new Error('a statement this stand-in does not answer: ' + sql.slice(0, 60));
    };
    return { calls, query };
  }
  const AT = [['the brand\'s row', /FROM brands WHERE id/], ['the host\'s row', /FROM hosts WHERE hostname = \? FOR UPDATE/], ['the count', /^SELECT COUNT/], ['the insert', /^INSERT INTO hosts/]];

  test.each(AT.flatMap(([n, re]) => ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_DUP_ENTRY'].map((code) => [code, n, re])))('%s at %s: a Stop that says run it again and that nothing was written; rolled back, never committed', async (code, _n, re) => {
    const c = conn(re, code);
    const err = await L.ensurePublicHost(c, 'brand-site.test', 7).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(L.Stop);
    expect(err.message).toBe('brand-site.test was being inserted by another run at the same moment — run the stage again; nothing was written');
    expect(c.calls.filter((q) => q === 'ROLLBACK')).toHaveLength(1);
    expect(c.calls).not.toContain('COMMIT');
  });

  test.each([['ER_NO_SUCH_TABLE'], ['ECONNRESET'], [undefined]])('any other error (%s) is not dressed up as that: it comes back as it was, after the rollback', async (code) => {
    const c = conn(/^INSERT INTO hosts/, code);
    const err = await L.ensurePublicHost(c, 'brand-site.test', 7).then(() => null, (e) => e);
    expect(err).not.toBeInstanceOf(L.Stop);
    expect(err.message).toBe(`engine says ${code}`);
    expect(c.calls.filter((q) => q === 'ROLLBACK')).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The same for a portal host: with a brand (the brand's row is read first) and
// without one (the firm's own portal: no statement names the brands table).
describe('ensurePortalHost: the engine ending this run for another one', () => {
  function conn(failAt, code) {
    const calls = [];
    const query = async (sql) => {
      calls.push(sql);
      if (failAt.test(sql)) throw Object.assign(new Error(`engine says ${code}`), { code });
      if (/information_schema\.COLUMNS .*'hosts'/.test(sql)) return [['id', 'hostname', 'role', 'is_primary', 'redirect_to_primary', 'brand_id', 'status'].map((c) => ({ c }))];
      if (/information_schema\.STATISTICS/.test(sql)) return [[{ i: 'uq_hosts_hostname' }]];
      if (/information_schema\.COLUMNS .*'brands'/.test(sql)) return [['id', 'name', 'active'].map((c) => ({ c }))];
      if (/^(START TRANSACTION|ROLLBACK|COMMIT)$/.test(sql)) return [[]];
      if (/FROM brands WHERE id = \? FOR UPDATE$/.test(sql)) return [[{ id: 7, name: 'Brand Seven', active: 1 }]];
      if (/FROM hosts WHERE hostname = \? FOR UPDATE$/.test(sql)) return [[]];
      throw new Error('a statement this stand-in does not answer: ' + sql.slice(0, 60));
    };
    return { calls, query };
  }
  const AT = [['the brand\'s row', /FROM brands WHERE id/, 7], ['the host\'s row', /FROM hosts WHERE hostname = \? FOR UPDATE/, 7], ['the insert', /^INSERT INTO hosts/, 7], ['the host\'s row (no brand)', /FROM hosts WHERE hostname = \? FOR UPDATE/, null], ['the insert (no brand)', /^INSERT INTO hosts/, null]];

  test.each(AT.flatMap(([n, re, brand]) => ['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_DUP_ENTRY'].map((code) => [code, n, re, brand])))('%s at %s: a Stop that says run it again and that nothing was written; rolled back, never committed', async (code, _n, re, brand) => {
    const c = conn(re, code);
    const err = await L.ensurePortalHost(c, 'portal.brand-site.test', brand).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(L.Stop);
    expect(err.message).toBe('portal.brand-site.test was being inserted by another run at the same moment — run the stage again; nothing was written');
    expect(c.calls.filter((q) => q === 'ROLLBACK')).toHaveLength(1);
    expect(c.calls).not.toContain('COMMIT');
  });

  test.each([['ER_NO_SUCH_TABLE'], ['ECONNRESET'], [undefined]])('any other error (%s) is not dressed up as that: it comes back as it was, after the rollback', async (code) => {
    const c = conn(/^INSERT INTO hosts/, code);
    const err = await L.ensurePortalHost(c, 'portal.brand-site.test', 7).then(() => null, (e) => e);
    expect(err).not.toBeInstanceOf(L.Stop);
    expect(err.message).toBe(`engine says ${code}`);
    expect(c.calls.filter((q) => q === 'ROLLBACK')).toHaveLength(1);
  });

  test('the firm\'s own portal asks nothing of the brands table; a brand\'s reads the brand FOR UPDATE before the host', async () => {
    let c = conn(/^INSERT INTO hosts/, 'ER_DUP_ENTRY');
    await L.ensurePortalHost(c, 'portal.example.test', null).catch(() => {});
    expect(c.calls.some((q) => /brands/.test(q))).toBe(false);
    c = conn(/^INSERT INTO hosts/, 'ER_DUP_ENTRY');
    await L.ensurePortalHost(c, 'portal.example.test', 7).catch(() => {});
    const brandAt = c.calls.findIndex((q) => /FROM brands WHERE id = \? FOR UPDATE$/.test(q));
    const hostAt = c.calls.findIndex((q) => /FROM hosts WHERE hostname = \? FOR UPDATE$/.test(q));
    expect(brandAt).toBeGreaterThan(c.calls.indexOf('START TRANSACTION'));
    expect(hostAt).toBeGreaterThan(brandAt);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the stand-in for a portal host is the allowlist of routes/pageLanding.js', () => {
  const S = require('../scripts/front-door/stubCloudflareApi');
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'pageLanding.js'), 'utf8');
  const stub = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'front-door', 'stubCloudflareApi.js'), 'utf8');
  const MIG_NAMES = ['F_ROUTE_RE', 'BOOK_ROUTE_RE', 'M_ROUTE_RE', 'V_ROUTE_RE', 'T_ROUTE_RE', 'D_ROUTE_RE', 'D_VALUE_RE', 'C_ROUTE_RE', 'C_VALUE_RE', 'U_ROUTE_RE'];      // isMigratedPath's patterns, in the stand-in's order
  const fnOf = (text, head) => { const at = text.indexOf(head); expect(at).toBeGreaterThanOrEqual(0); return text.slice(at, text.indexOf('\n}\n', at)); };

  test('the patterns are the app\'s, character for character', () => {
    expect(src).toContain(`const PORTAL_FILE_RE = ${String(S.PORTAL_FILE_RE)};`);
    expect(src).toContain(`const PORTAL_SHORTLINK_RE = ${String(S.PORTAL_SHORTLINK_RE)};`);
    expect(src).toMatch(/^const FRONT_DOOR_DIAG {3}= '\/api\/readonly\/front-door';$/m);
    for (const [i, name] of MIG_NAMES.entries()) {
      expect(src).toMatch(new RegExp(`^const ${name}\\s+= ${String(S.MIGRATED[i]).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')};`, 'm'));
    }
    expect(S.MIGRATED).toHaveLength(MIG_NAMES.length);
  });

  test('portalAllowed: the same lines, in the same order, and no line the copy lacks', () => {
    const app = fnOf(src, 'function portalAllowed(req) {');
    const copy = fnOf(stub, 'function portalAllowed(method, p, fromFrontDoor) {');
    const lines = [
      ["if (p.includes('%') || p.includes('\\\\') || p.includes('//')) return false;", "if (p.includes('%') || p.includes('\\\\') || p.includes('//')) return false;"],
      ["if (p === '/portal' || p === '/portal/') return isRead;", "if (p === '/portal' || p === '/portal/') return isRead;"],
      ["if (PORTAL_FILE_RE.test(p))          return isRead && !p.includes('..');", "if (PORTAL_FILE_RE.test(p)) return isRead && !p.includes('..');"],
      ["if (p.startsWith('/api/portal/'))    return (isRead || m === 'POST') && !p.split('/').includes('..');", "if (p.startsWith('/api/portal/')) return (isRead || method === 'POST') && !p.split('/').includes('..');"],
      ["if (p === '/favicon.ico')            return isRead;", "if (p === '/favicon.ico') return isRead;"],
      ["if (p === FRONT_DOOR_DIAG)           return (isRead || m === 'POST') && frontDoor.isFromFrontDoor(req);", "if (p === FRONT_DOOR_DIAG) return (isRead || method === 'POST') && fromFrontDoor;"],
    ];
    let a = -1; let b = -1;
    for (const [theirs, ours] of lines) {
      const ai = app.indexOf(theirs); const bi = copy.indexOf(ours);
      expect([theirs, ai > a]).toEqual([theirs, true]);
      expect([ours, bi > b]).toEqual([ours, true]);
      a = ai; b = bi;
    }
    // one return per line above and the closing `return false` — a new line in the app's allowlist fails here
    expect(app.match(/\breturn\b/g)).toHaveLength(lines.length + 1);
    expect(copy.match(/\breturn\b/g)).toHaveLength(lines.length + 1);
    expect(app).toMatch(/const isRead = m === 'GET' \|\| m === 'HEAD';/);
    expect(app.trimEnd().endsWith('return false;')).toBe(true);
    expect(copy.trimEnd().endsWith('return false;')).toBe(true);
  });

  test('servePortalHost and the 404 are the app\'s: / to /portal/, a short link or a migrated path to the public host, everything else a no-store 404', () => {
    const app = fnOf(src, 'function servePortalHost(req, res, next, portalHost, lHosts) {');
    expect(app).toContain('if (portalAllowed(req)) return next();');
    expect(app).toMatch(/if \(req\.path === '\/'\) \{\s+res\.set\('Cache-Control', 'no-store'\);\s+return res\.redirect\(302, '\/portal\/'\);/);
    expect(app).toMatch(/if \(PORTAL_SHORTLINK_RE\.test\(req\.path\) \|\| isMigratedPath\(req\)\) \{[\s\S]*if \(!to\) return portalNotFound\(res\);[\s\S]*return res\.redirect\(302, 'https:\/\/' \+ to \+ req\.originalUrl\);/);
    expect(app.trimEnd().endsWith('return portalNotFound(res);')).toBe(true);
    expect(src).toContain("return res.status(404).set('Cache-Control', 'no-store').type('text/plain').send('Not Found');");
    const mig = fnOf(src, 'function isMigratedPath(req) {');
    expect(mig).toContain("if (p === '/p' || p === '/p/' || p.startsWith('/p/')) return true;");
    expect(mig).toContain("if (p === '/forms/render.html' && req.query && req.query.ext === '1') return true;");
    for (const name of MIG_NAMES) expect(mig).toContain(`if (${name}.test(p)) return true;`);
    expect(mig.match(/\breturn true;/g)).toHaveLength(2 + MIG_NAMES.length);          // the two above and the patterns: a new migrated path fails here
  });

  const NF = { status: 404, text: 'Not Found', headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' } };
  const to = (location) => ({ status: 302, text: '', headers: { 'cache-control': 'no-store', location } });
  test.each([
    ['GET', '/portal', null], ['HEAD', '/portal/', null], ['GET', '/portal/login.html', null], ['GET', '/portal/portal.js', null], ['GET', '/portal/login.html?next=1', null],
    ['GET', '/api/portal/branding', null], ['POST', '/api/portal/auth/pin', null], ['GET', '/favicon.ico', null], ['GET', '/api/readonly/front-door', null], ['POST', '/api/readonly/front-door', null], ['GET', '/api/readonly/front-door?x=%2F', null],
    ['GET', '/', to('/portal/')], ['HEAD', '/', to('/portal/')], ['GET', '/?x=1', to('/portal/')],
    ['GET', '/r/payment', to('https://pub.test/r/payment')], ['GET', '/p', to('https://pub.test/p')], ['GET', '/p/intake?a=1', to('https://pub.test/p/intake?a=1')], ['GET', '/b/slug', to('https://pub.test/b/slug')],
    ['GET', '/m', to('https://pub.test/m')], ['GET', '/d/abcdefghij/yes', to('https://pub.test/d/abcdefghij/yes')], ['GET', '/c/abcdefghij', to('https://pub.test/c/abcdefghij')], ['GET', '/c/abcdefghij/v1', to('https://pub.test/c/abcdefghij/v1')], ['GET', '/u/ABCDEFGHIJ', to('https://pub.test/u/ABCDEFGHIJ')],
    ['GET', '/u/ABCDEFGHIJ/prefs', NF], ['GET', '/t/abcdefghij/status.svg', NF], ['POST', '/u/ABCDEFGHIJ', NF], ['GET', '/forms/render.html?ext=1', to('https://pub.test/forms/render.html?ext=1')],
    ['POST', '/', NF], ['POST', '/r/payment', NF], ['POST', '/portal/login.html', NF], ['PUT', '/api/portal/branding', NF], ['DELETE', '/api/portal/x', NF], ['POST', '/favicon.ico', NF],
    ['GET', '/login', NF], ['GET', '/index.html', NF], ['GET', '/scripts.js', NF], ['GET', '/api/version', NF], ['GET', '/api/portal-access-admin/x', NF], ['GET', '/api/portal-cards-admin', NF], ['GET', '/api/portal', NF],
    ['GET', '/api/portal/..%2f..%2findex.html', NF], ['GET', '/api/portal/../index.html', NF], ['GET', '/api/portal//x', NF], ['GET', '/api/portal/a\\b', NF], ['GET', '/portal/%2e%2e/index.html', NF],
    ['GET', '/portal/.env', NF], ['GET', '/portal/a/b.html', NF], ['GET', '/portal/..', NF], ['GET', '/portal/a..b', NF], ['GET', '/forms/render.html', NF], ['GET', '/r/a/b', NF], ['GET', '/api/readonly/sql', NF], ['GET', '/api/readonly/front-door/x', NF],
  ])('%s %s', (method, url, want) => {
    expect(S.portalHostAnswer(method, url, { publicHost: 'pub.test' })).toEqual(want);
  });

  test('with no public host a short link and a migrated path are 404; the diagnostic route answers only the front door', () => {
    for (const u of ['/r/payment', '/p', '/b/slug']) expect(S.portalHostAnswer('GET', u, {})).toEqual(NF);
    expect(S.portalHostAnswer('GET', '/', {})).toEqual(to('/portal/'));
    expect(S.portalHostAnswer('GET', '/api/readonly/front-door', { fromFrontDoor: false })).toEqual(NF);
    expect(S.portalAllowed('POST', '/api/readonly/front-door', true)).toBe(true);
  });

  test('every path prove asks of a portal host is judged by the app as prove expects: the page, the script and the branding route allowed; the six a 404', () => {
    for (const p of [FD.PORTAL_PAGE, FD.PORTAL_ASSET, FD.PORTAL_BRANDING, FD.DIAG]) expect([p, S.portalHostAnswer('GET', p, {})]).toEqual([p, null]);
    for (const p of FD.PORTAL_404) expect([p, S.portalHostAnswer('GET', p, { publicHost: 'pub.test' })]).toEqual([p, NF]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('interrupts: Ctrl-C, SIGTERM and SIGHUP', () => {
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
  /** The promise, or 'still running' after ms — and no timer left behind either way. */
  const within = (p, ms) => { let t; return Promise.race([p, new Promise((res) => { t = setTimeout(() => res('still running'), ms); })]).finally(() => clearTimeout(t)); };
  const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 50)); } return fn(); };

  test('killActive: a running child\'s whole group dies and runChild returns; a finished child is not kept', async () => {
    const done = await L.runChild(process.execPath, ['-e', '0'], { timeoutMs: 10000 });
    expect(done.code).toBe(0);
    expect(L.killActive()).toEqual([]);                                   // nothing is running
    const p = L.runChild(process.execPath, ['-e', 'const c=require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},60000)"],{stdio:"inherit"});console.log(c.pid);setTimeout(()=>{},60000)'], { timeoutMs: 30000 });
    let grand = null;
    let pids = [];
    try {
      await new Promise((r) => setTimeout(r, 600));
      pids = L.killActive();
      expect(pids).toHaveLength(1);
      const r = await within(p, 5000);
      expect(r).not.toBe('still running');
      expect(r.timedOut).toBe(false);
      expect(r.signal).toBe('SIGKILL');
      grand = Number(String(r.stdout).trim());
      expect(grand).toBeGreaterThan(0);
      expect(await until(() => !alive(pids[0]) && !alive(grand), 3000)).toBe(true);
      expect(L.killActive()).toEqual([]);
    } finally {
      for (const pid of [...pids, grand]) { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch (_) { /* gone */ } } }
    }
  }, 20000);

  /**
   * The spawned CLI cannot reach a database, whatever stage it gets to — not
   * because a hanging npx stops it first. The script takes its database from
   * the environment after dotenv has read .env, and dotenv never replaces a
   * variable that is already set: so `host` is set here to a name under
   * .invalid (RFC 6761: it never resolves), and DEV_SQL_PROXY_INSTANCE to
   * empty so no proxy is started. The test below proves it on the real CLI.
   */
  const NO_DATABASE = { host: 'yc-front-door-test.invalid', user: 'nobody', password: 'not-a-password-0000', database: 'none', DEV_SQL_PROXY_INSTANCE: '' };

  test('the environment the spawned CLI gets cannot reach a database: a stage that opens one at once ends on ENOTFOUND for the .invalid name', async () => {
    expect(NO_DATABASE.host).toMatch(/\.invalid$/);
    const { spawn } = require('child_process');
    const dir = makeTmpDir('yc-fd-nodb-');
    // `host` without --apply: the config file, then the database — no wrangler, no git
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'frontDoor.js'), 'host', '--host', 'firm.example-platform.test', '--config', configFile()], {
      env: { PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir, ...NO_DATABASE }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    try {
      const end = await within(new Promise((res) => child.on('close', (code) => res(code))), 30000);
      expect(end).toBe(1);
      const last = out.trim().split('\n').pop();
      expect(last).toMatch(/^NO-GO — stopped on an error: .*ENOTFOUND yc-front-door-test\.invalid/);
      expect(out).not.toMatch(/hosts holds/);
    } finally {
      try { child.kill('SIGKILL'); } catch (_) { /* gone */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 40000);

  test('the three signals are the ones the CLI listens for', () => {
    expect(FD.SIGNALS).toEqual(['SIGINT', 'SIGTERM', 'SIGHUP']);
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'frontDoor.js'), 'utf8');
    expect(src).toContain('for (const sig of SIGNALS) process.on(sig, () => interrupt(sig));');
  });

  /** The script as Fred runs it, with an `npx` that hangs: the first wrangler call never returns. */
  function hangingCli(stageArgs) {
    const dir = makeTmpDir('yc-fd-int-');
    const bin = path.join(dir, 'bin');
    const tmp = path.join(dir, 'tmp');
    fs.mkdirSync(bin); fs.mkdirSync(tmp);
    fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/sh\necho "$$" > "${dir}/pid"\nsleep 60 &\necho "$!" > "${dir}/gpid"\nwait\n`, { mode: 0o755 });
    const cfg = configFile();
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'frontDoor.js'), ...stageArgs, '--config', cfg], {
      // no real npx or wrangler can be reached: the stand-in is first, the rest is /usr/bin and /bin, and HOME is empty
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, TMPDIR: tmp, ...NO_DATABASE }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const closed = new Promise((res) => child.on('close', (code, signal) => res({ code, signal })));
    const read = (f) => { try { return Number(fs.readFileSync(path.join(dir, f), 'utf8').trim()) || null; } catch (_) { return null; } };
    return { dir, tmp, child, closed, text: () => out, pid: () => read('pid'), gpid: () => read('gpid') };
  }

  test.each([['SIGINT'], ['SIGTERM'], ['SIGHUP']])('%s while wrangler hangs: the child\'s group is killed, the temp log directory removed, ONE NO-GO line names the repair, exit 1', async (sig) => {
    const h = hangingCli(['secret', '--apply']);
    let pid = null; let gpid = null;
    try {
      expect(await until(() => h.pid() && h.gpid(), 15000)).toBeTruthy();
      pid = h.pid(); gpid = h.gpid();
      expect(alive(pid) && alive(gpid)).toBe(true);
      expect(fs.readdirSync(h.tmp).filter((n) => n.startsWith('yc-front-door-wlog-'))).toHaveLength(1);
      h.child.kill(sig);
      const end = await within(h.closed, 10000);
      expect(end).toEqual({ code: 1, signal: null });
      const lines = h.text().trim().split('\n');
      const verdicts = lines.filter((l) => /^(GO|NO-GO) — /.test(l));
      expect(verdicts).toHaveLength(1);
      expect(lines[lines.length - 1]).toBe(verdicts[0]);
      expect(verdicts[0]).toMatch(new RegExp(`^NO-GO — interrupted \\(${sig}\\) during \`wrangler --version\`; 1 child process\\(es\\) killed; the database lock ends with this process\\.`));
      expect(verdicts[0]).toMatch(/may or may not have completed — a `wrangler secret put` included.*the repair is node scripts\/frontDoor\.js secret --apply/);
      expect(await until(() => !alive(pid) && !alive(gpid), 3000)).toBe(true);
      expect(fs.readdirSync(h.tmp)).toEqual([]);
    } finally {
      for (const p of [pid, gpid, h.child.pid]) { if (p) { try { process.kill(p, 'SIGKILL'); } catch (_) { /* gone */ } } }
      fs.rmSync(h.dir, { recursive: true, force: true });
    }
  }, 40000);

  test('interrupt() while main() waits on wrangler: the line names the call; main prints no second verdict; a second signal prints nothing', async () => {
    const lines = [];
    let release;
    const hang = new Promise((r) => { release = r; });
    const f = fakeRunner([[/--version$/, () => hang.then(() => ({ stdout: 'wrangler 4.168.0\n' }))], ...baseRules([[/^git /, { code: 1 }]])]);
    const running = FD.main(['deploy', '--config', configFile()], { write: (s) => lines.push(s), env: {}, runChild: f.run, request: withZones(noRequest), connect: noConnect });
    expect(await until(() => f.calls.some((c) => c.cmd === 'npx'), 5000)).toBe(true);
    const logDir = f.calls.find((c) => c.cmd === 'npx').env.WRANGLER_LOG_PATH;
    expect(fs.existsSync(logDir)).toBe(true);
    const exits = [];
    FD.interrupt('SIGINT', { write: (s) => lines.push(s), exit: (c) => exits.push(c) });
    FD.interrupt('SIGINT', { write: (s) => lines.push(s), exit: (c) => exits.push(c) });
    expect(exits).toEqual([1]);
    expect(fs.existsSync(logDir)).toBe(false);
    release();
    const r = await running;
    expect(r.ok).toBe(false);
    const verdicts = lines.filter((l) => /^(GO|NO-GO) — /.test(l));
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatch(/^NO-GO — interrupted \(SIGINT\) during `wrangler --version`/);
    expect(lines[lines.length - 1]).toBe(verdicts[0]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the stand-in API\'s multipart reader', () => {
  test('parts come back with their names, types and bytes', () => {
    const { parseMultipart } = require('../scripts/front-door/stubCloudflareApi');
    const b = '----x';
    const body = Buffer.from([
      `--${b}`, 'Content-Disposition: form-data; name="metadata"', '', '{"main_module":"index.js"}',
      `--${b}`, 'Content-Disposition: form-data; name="index.js"; filename="index.js"', 'Content-Type: application/javascript+module', '', 'export default {};\r\n// two lines',
      `--${b}--`, '',
    ].join('\r\n'));
    const parts = parseMultipart(body, `multipart/form-data; boundary=${b}`);
    expect(parts.map((p) => [p.name, p.filename, p.type])).toEqual([['metadata', null, null], ['index.js', 'index.js', 'application/javascript+module']]);
    expect(parts[0].data.toString()).toBe('{"main_module":"index.js"}');
    expect(parts[1].data.toString()).toBe('export default {};\r\n// two lines');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A client's own hostname (Cloudflare for SaaS, hosts-routes S5b). The stages
// run through main() on their real code path; Cloudflare's API, the app and
// the host are the stand-in (scripts/front-door/stubCloudflareApi.js) on
// loopback, reached through its bridgeRequest. The database is fakeConn — the
// read-only stages (platform, check, prove) only; the stages that WRITE a row
// are on a real engine in tests/frontDoorScript.mysql.test.js.
// ─────────────────────────────────────────────────────────────────────────────
describe('a client\'s own hostname (Cloudflare for SaaS)', () => {
  const S = require('../scripts/front-door/stubCloudflareApi');
  const PZ = 'client-hosts.test';
  const CLIENT = 'book.client-firm.test';
  const APP = 'https://app.example.test';
  const API_TOKEN = 'stub-api-token-' + 'T'.repeat(30);
  const KEY = 'ycro_' + 'k'.repeat(22);                       // secret-scan: allow (a made-up key for the test)
  const CF_ID = '0a1b2c3d-0000-4000-8000-00000000abcd';
  const good = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, FRONT_DOOR_OTHER_ACCOUNT_ID: OTHER, WRANGLER_VERSION: '4.168.0', FRONT_DOOR_APP_ZONE: 'example-platform.test' };

  describe('the config', () => {
    test('no platform zone: the three values are null, and every stage of before reads the file as before', () => {
      expect(L.judgeConfig(good)).toMatchObject({ platformZone: null, cnameTarget: null, fallbackOrigin: null });
    });
    test('the zone alone gives both defaults; all three are lower-cased', () => {
      expect(L.judgeConfig({ ...good, FRONT_DOOR_PLATFORM_ZONE: 'Client-Hosts.test' })).toMatchObject({ platformZone: PZ, cnameTarget: 'hosts.' + PZ, fallbackOrigin: 'fallback.' + PZ });
      expect(L.judgeConfig({ ...good, FRONT_DOOR_PLATFORM_ZONE: PZ, FRONT_DOOR_CNAME_TARGET: 'Edge.' + PZ, FRONT_DOOR_FALLBACK_ORIGIN: 'origin.' + PZ })).toMatchObject({ cnameTarget: 'edge.' + PZ, fallbackOrigin: 'origin.' + PZ });
    });
    test.each([
      ['the platform zone IS the app zone', { FRONT_DOOR_PLATFORM_ZONE: 'example-platform.test' }, /a zone of its own/],
      ['the platform zone lies under the app zone', { FRONT_DOOR_PLATFORM_ZONE: 'saas.example-platform.test' }, /a zone of its own/],
      ['the app zone lies under the platform zone', { FRONT_DOOR_PLATFORM_ZONE: 'platform.test', FRONT_DOOR_APP_ZONE: 'app.platform.test' }, /a zone of its own/],
      ['a platform zone that is not a domain', { FRONT_DOOR_PLATFORM_ZONE: 'https://x.test/' }, /FRONT_DOOR_PLATFORM_ZONE .* is not a domain name/],
      ['a CNAME target outside the zone', { FRONT_DOOR_PLATFORM_ZONE: PZ, FRONT_DOOR_CNAME_TARGET: 'hosts.elsewhere.test' }, /FRONT_DOOR_CNAME_TARGET .* not a host name under FRONT_DOOR_PLATFORM_ZONE/],
      ['a CNAME target that IS the zone', { FRONT_DOOR_PLATFORM_ZONE: PZ, FRONT_DOOR_CNAME_TARGET: PZ }, /FRONT_DOOR_CNAME_TARGET .* not a host name under/],
      ['a fallback origin outside the zone', { FRONT_DOOR_PLATFORM_ZONE: PZ, FRONT_DOOR_FALLBACK_ORIGIN: 'fallback.evil' + PZ }, /FRONT_DOOR_FALLBACK_ORIGIN .* not a host name under/],
      ['the target equals the fallback origin', { FRONT_DOOR_PLATFORM_ZONE: PZ, FRONT_DOOR_CNAME_TARGET: 'fallback.' + PZ }, /two records, two names/],
      ['a CNAME target with no platform zone', { FRONT_DOOR_CNAME_TARGET: 'hosts.' + PZ }, /FRONT_DOOR_CNAME_TARGET is set .* without FRONT_DOOR_PLATFORM_ZONE/],
      ['a fallback origin with no platform zone', { FRONT_DOOR_FALLBACK_ORIGIN: 'fallback.' + PZ }, /FRONT_DOOR_FALLBACK_ORIGIN is set .* without FRONT_DOOR_PLATFORM_ZONE/],
    ])('refused: %s', (_n, patch, re) => {
      expect(() => L.judgeConfig({ ...good, ...patch })).toThrow(re);
    });
  });

  describe('which names may be a client hostname', () => {
    const zones = { platformZone: PZ, zone: 'example-platform.test' };
    test('a subdomain of somebody else\'s domain may', () => {
      expect(L.clientHostnameRefusal(CLIENT, zones)).toBe(null);
      expect(L.clientHostnameRefusal('www.client-firm.test', zones)).toBe(null);
    });
    test.each([
      ['an apex (two labels)', 'client-firm.test', /fewer than three labels .* apex/],
      ['capitals', 'Book.client-firm.test', /not a lower-case DNS host name/],
      ['a URL', 'https://book.client-firm.test/', /not a lower-case DNS host name/],
      ['a name under the platform zone', 'acme.' + PZ, /the platform zone or a name under it/],
      ['a deeper name under the platform zone', 'a.b.' + PZ, /the platform zone or a name under it/],
      ['a name under the app zone', 'firm.example-platform.test', /under FRONT_DOOR_APP_ZONE/],
    ])('refused: %s', (_n, h, re) => {
      expect(L.clientHostnameRefusal(h, zones)).toMatch(re);
    });
    test('a look-alike of the platform zone is not under it', () => {
      expect(L.clientHostnameRefusal('book.evil' + PZ, zones)).toBe(null);
    });
  });

  describe('a custom hostname record, as the stages read it', () => {
    const rec = (status, ssl, more = {}) => ({ id: CF_ID, hostname: 'Book.Client-Firm.test', status, ssl: ssl == null ? undefined : { status: ssl }, ...more });
    test('ready only when status AND ssl.status are both active', () => {
      expect(L.customHostnameState(rec('active', 'active'))).toMatchObject({ id: CF_ID, hostname: CLIENT, status: 'active', ssl: 'active', ready: true, gone: false, errors: [] });
      for (const [s, c] of [['pending', 'active'], ['active', 'pending_validation'], ['active', 'initializing'], ['active', null], ['active_redeploying', 'active'], ['pending', 'pending_validation'], ['provisioned', 'active']]) {
        expect([s, c, L.customHostnameState(rec(s, c)).ready]).toEqual([s, c, false]);
      }
      expect(L.customHostnameState(rec('active', null)).ssl).toBe('none');
    });
    test.each([['moved'], ['deleted'], ['blocked'], ['pending_deletion'], ['pending_blocked'], ['test_blocked']])('%s is gone, whatever the certificate says', (s) => {
      expect(L.customHostnameState(rec(s, 'active'))).toMatchObject({ gone: true, ready: false });
    });
    test.each([['pending'], ['active'], ['active_redeploying'], ['pending_migration'], ['provisioned'], ['test_active']])('%s is not gone', (s) => {
      expect(L.customHostnameState(rec(s, 'active')).gone).toBe(false);
    });
    test('the two lists, whole: what is going away, and the only statuses under which an ACTIVE row is left alone', () => {
      expect(L.CUSTOM_HOSTNAME_GONE).toEqual(['moved', 'pending_deletion', 'deleted', 'pending_blocked', 'blocked', 'test_blocked']);
      expect(L.CUSTOM_HOSTNAME_SERVING).toEqual(['active', 'active_redeploying']);
      expect(L.CUSTOM_HOSTNAME_SERVING.some((x) => L.CUSTOM_HOSTNAME_GONE.includes(x))).toBe(false);
    });
    test('Cloudflare\'s own errors are gathered, each on one line and bounded', () => {
      const s = L.customHostnameState(rec('pending', 'pending_validation', { verification_errors: ['no\nrecord'], ssl: { status: 'pending_validation', validation_errors: [{ message: 'x'.repeat(500) }, 'bare'] } }));
      expect(s.errors[0]).toBe('hostname: no record');
      expect(s.errors[1]).toBe('certificate: ' + 'x'.repeat(200));
      expect(s.errors[2]).toBe('certificate: bare');
    });
    test.each([[null], [undefined], ['x'], [[]], [{}], [{ id: 7, hostname: 7, status: 7, ssl: 'x' }]])('an answer that is no record (%j) reads as unknown, never ready, never throws', (x) => {
      expect(L.customHostnameState(x)).toMatchObject({ id: null, hostname: null, status: 'unknown', ssl: 'none', ready: false, gone: false, errors: [] });
    });
    test('the id is a 36-character UUID', () => {
      expect(L.RE_CUSTOM_HOSTNAME_ID.test(CF_ID)).toBe(true);
      for (const bad of ['', 'a'.repeat(36), CF_ID.toUpperCase(), CF_ID + '0', CF_ID.replace(/-/g, ''), ` ${CF_ID}`]) expect([bad, L.RE_CUSTOM_HOSTNAME_ID.test(bad)]).toEqual([bad, false]);
    });
  });

  describe('the routes of the platform zone', () => {
    const W = 'yc-front-door';
    const st = (routes) => { const r = FD.platformRouteState(routes); return { star: r.star.length, foreign: r.foreign.map((x) => x.pattern), extra: r.extra.map((x) => x.pattern) }; };
    test('*/* naming the Worker, and nothing else: in order', () => {
      expect(st([{ pattern: '*/*', script: W }])).toEqual({ star: 1, foreign: [], extra: [] });
    });
    test.each([
      ['no route at all', []],
      ['*/* written for https only', [{ pattern: 'https://*/*', script: W }]],
      ['*/* written for http only', [{ pattern: 'http://*/*', script: W }]],
      ['every hostname of the zone, not every hostname', [{ pattern: `*.${PZ}/*`, script: W }]],
      ['the zone\'s own name', [{ pattern: `${PZ}/*`, script: W }]],
      ['* without a path', [{ pattern: '*', script: W }]],
      ['*/api/*', [{ pattern: '*/api/*', script: W }]],
    ])('not the star route: %s', (_n, routes) => {
      expect(FD.platformRouteState(routes).star).toHaveLength(0);
    });
    test.each([
      ['*/* naming another Worker', { pattern: '*/*', script: 'older-worker' }],
      ['*/* naming no Worker', { pattern: '*/*', script: null }],
      ['a more specific route naming none (the docs\' own bypass)', { pattern: `*.${PZ}/*`, script: null }],
      ['a path route naming another Worker', { pattern: '*/assets/*', script: 'other' }],
      ['one hostname of the zone naming another Worker', { pattern: `hosts.${PZ}/*`, script: 'other' }],
    ])('EVERY route of the zone that does not name the Worker is foreign: %s', (_n, route) => {
      const r = st([{ pattern: '*/*', script: W }, route]);
      expect(r.foreign).toEqual([route.pattern]);
      expect(r.star).toBe(route.pattern === '*/*' ? 1 : 1);
    });
    test('another route naming the Worker is extra, not a fault', () => {
      expect(st([{ pattern: '*/*', script: W }, { pattern: `hosts.${PZ}/*`, script: W }])).toEqual({ star: 1, foreign: [], extra: [`hosts.${PZ}/*`] });
    });
    test('no list reads as no route', () => {
      expect(st(undefined)).toEqual({ star: 0, foreign: [], extra: [] });
    });
  });

  describe('why an API answer is not a success', () => {
    test.each([[401], [403]])('HTTP %i says it is the API token, names both variables, and carries nothing of the answer', (status) => {
      const why = FD.cfWhy({ status, body: { success: false, errors: [{ code: 10000, message: 'Authentication error ' + API_TOKEN }] } });
      expect(why).toMatch(new RegExp(`^HTTP ${status}: Cloudflare refused the API token`));
      expect(why).toContain('FRONT_DOOR_CF_API_TOKEN, else CF_FULL_ACCESS_TOKEN');
      expect(why).toContain('SSL and Certificates: Edit');
      expect(why).not.toContain(API_TOKEN);
    });
    test('any other failure gives the status and Cloudflare\'s first error, one line, bounded', () => {
      expect(FD.cfWhy({ status: 409, body: { errors: [{ code: 1406, message: 'Duplicate\ncustom hostname' }, { code: 2, message: 'second' }] } })).toBe('HTTP 409: 1406 Duplicate custom hostname');
      expect(FD.cfWhy({ status: 500, body: null })).toBe('HTTP 500');
      expect(FD.cfWhy({ status: 500, body: { errors: [{ code: 1, message: 'm'.repeat(999) }] } }).length).toBeLessThan(200);
      expect(FD.cfWhy({ error: 'no answer within 20 s' })).toBe('no answer (no answer within 20 s)');
      expect(FD.cfWhy(null)).toBe('no answer');
    });
  });

  describe('the arguments', () => {
    test('platform, and hostname with its three actions', () => {
      expect(FD.parseArgs(['platform'])).toMatchObject({ stage: 'platform', action: null, apply: false });
      expect(FD.parseArgs(['hostname', 'add', '--host', CLIENT, '--brand', '7', '--apply'])).toMatchObject({ stage: 'hostname', action: 'add', host: CLIENT, brand: 7, apply: true });
      expect(FD.parseArgs(['hostname', 'add', '--host', CLIENT])).toMatchObject({ action: 'add', brand: null });
      expect(FD.parseArgs(['hostname', 'status', '--host', CLIENT, '--apply'])).toMatchObject({ action: 'status', apply: true });
      expect(FD.parseArgs(['hostname', 'remove', '--host', CLIENT])).toMatchObject({ action: 'remove', apply: false });
      expect(FD.STAGES).toEqual(expect.arrayContaining(['platform', 'hostname']));
      expect(FD.parseArgs(['hostname', 'release', '--host', CLIENT, '--apply'])).toMatchObject({ action: 'release', apply: true });
      expect(FD.HOSTNAME_ACTIONS).toEqual(['add', 'status', 'remove', 'release']);
    });
    test.each([
      ['platform --apply', ['platform', '--apply'], /platform is read-only/],
      ['hostname with no action', ['hostname', '--host', CLIENT], /hostname takes one of add \| status \| remove/],
      ['hostname with an unknown action', ['hostname', 'delete', '--host', CLIENT], /hostname takes one of/],
      ['hostname with a third word', ['hostname', 'add', 'more', '--host', CLIENT], /one stage at a time/],
      ['hostname add with no --host', ['hostname', 'add'], /hostname needs --host/],
      ['--brand on status', ['hostname', 'status', '--host', CLIENT, '--brand', '7'], /--brand goes with hostname add/],
      ['--brand on remove', ['hostname', 'remove', '--host', CLIENT, '--brand', '7'], /--brand goes with hostname add/],
      ['--public on hostname', ['hostname', 'add', '--host', CLIENT, '--public'], /^hostname takes --host, --apply and \(add only\) --brand: the row says what the host is — a new client hostname is a public host, and a portal row is made by host --portal and then attached with hostname add --adopt$/],
      ['--portal on hostname', ['hostname', 'add', '--host', CLIENT, '--portal'], /^hostname takes --host, --apply and \(add only\) --brand: the row says what the host is — a new client hostname is a public host, and a portal row is made by host --portal and then attached with hostname add --adopt$/],
      ['--allow-other-zone on hostname', ['hostname', 'add', '--host', CLIENT, '--allow-other-zone'], /^hostname takes --host, --apply and \(add only\) --brand: the row says what the host is — a new client hostname is a public host, and a portal row is made by host --portal and then attached with hostname add --adopt$/],
      ['an action word after another stage', ['check', 'add'], /one stage at a time/],
      ['--brand on platform', ['platform', '--brand', '7'], /--public and --brand belong to host/],
    ])('refused: %s', (_n, argv, re) => {
      expect(() => FD.parseArgs(argv)).toThrow(re);
    });
    test('the host stage\'s own --brand rules stand as they were', () => {
      expect(() => FD.parseArgs(['host', '--brand', '7', '--host', CLIENT])).toThrow(/--brand/);
      expect(FD.parseArgs(['host', '--public', '--brand', '7', '--host', CLIENT])).toMatchObject({ stage: 'host', action: null, public: true, brand: 7 });
    });
  });

  // ── the stages, through main() ──────────────────────────────────────────────
  let stub; let port; let pz;
  beforeEach(async () => {
    stub = S.createStub({ accountId: ACCOUNT, otherAccountId: OTHER });
    port = await stub.listen();
    pz = stub.addSaasZone(PZ, { token: API_TOKEN });
    pz.routes.push({ id: '1'.repeat(32), pattern: '*/*', script: 'yc-front-door' });
    stub.scripts.set('yc-front-door', { secrets: new Map([['FRONT_DOOR_SECRET', 'x'], ['ORIGIN_URL', 'x']]), versions: [], uploads: [], subdomain: { enabled: false, previews_enabled: false }, tag: 't', lastDeployedFrom: 'wrangler' });
  });
  afterEach(async () => { await stub.close(); });

  const saasConfig = (extra = '') => configFile(`FRONT_DOOR_PLATFORM_ZONE=${PZ}\n${extra}`);
  const describeJson = JSON.stringify({ status: { url: ORIGIN }, metadata: { annotations: { 'run.googleapis.com/urls': JSON.stringify([ORIGIN]) } }, spec: { template: { spec: { containers: [{ env: [] }] } } } });
  const landing = (over = {}) => ({ key: KEY, host: CLIENT, kind: 'public', landing: true, mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null, deadUrl: null, ...over });
  const carries = (q, secret) => JSON.stringify(q.headers || {}).includes(secret) || String(q.url).includes(secret) || (q.body ? Buffer.from(q.body).includes(secret) : false);

  /**
   * One stage through main(). → the run, plus `reqs` (what reached the
   * stand-in), `sent` (what the script addressed, before the bridge) and
   * `keyed` — every request, by either record, that carries the session key
   * anywhere: a header, the URL or the body.
   */
  // `mapping`: what gcloud says of the host's Cloud Run domain mapping — the name's own road to the app (S5e):
  //   'none' (the default: a client hostname has none) | 'own' | 'unread' | 'notready' | 'other'
  const mappingAnswer = (mapping, host) => {
    if (mapping === 'none') return NO_MAPPING(host);
    if (mapping === 'unread') return { code: 1, stderr: 'ERROR: (gcloud.beta.run.domain-mappings.describe) You do not currently have an active account selected.\n' };
    const cond = (type, ok) => ({ type, status: ok ? 'True' : 'Unknown' });
    return { stdout: JSON.stringify({ spec: { routeName: mapping === 'other' ? 'another-service' : 'svpcac' }, status: { conditions: [cond('Ready', mapping !== 'notready'), cond('CertificateProvisioned', mapping !== 'notready')] } }) };
  };
  async function run(argv, { conn = {}, env = { FRONT_DOOR_CF_API_TOKEN: API_TOKEN }, config = saasConfig(), wrap = null, gcloudFails = false, mapping = 'none', dns = noDns } = {}) {
    const f = fakeRunner(baseRules([
      [/^git .* merge-base --is-ancestor e38b21e /, {}],
      [/^gcloud beta run domain-mappings describe --domain \S+ /, (c) => mappingAnswer(mapping, c.args[c.args.indexOf('--domain') + 1])],
      [/ secret list --format json$/, { stdout: JSON.stringify(['FRONT_DOOR_SECRET', 'ORIGIN_URL'].map((name) => ({ name, type: 'secret_text' }))) }],
      [/^gcloud run services describe svpcac /, gcloudFails ? { code: 1, stderr: 'ERROR: (gcloud.run.services.describe) You do not currently have an active account selected.\n' } : { stdout: describeJson }],
      [/^gcloud logging read /, { stdout: '[]' }],
    ]));
    const sent = [];
    const bridge = S.bridgeRequest(port, FD.request, { appOrigin: APP, sent });
    const request = wrap ? wrap(bridge) : bridge;
    const mark = stub.requests.length;
    const c = fakeConn({ appUrl: APP, secretSet: true, mode: 'accept', ...conn });
    // main() directly, not runMain: its zone-list hook answers without the request's options, and here the headers of
    // EVERY request — the zone list's too — are what is judged (which token went where)
    const lines = [];
    const m = await FD.main([...argv, '--config', config], { write: (l) => lines.push(l), sleep: async () => {}, runChild: f.run, env, connect: async () => c, request, dns });
    const text = lines.join('\n');
    const r = { ...m, lines, text, verdicts: lines.filter((l) => /^(GO|NO-GO) — /.test(l)) };
    const reqs = stub.requests.slice(mark);
    const keyed = [...reqs.filter((q) => carries(q, KEY)), ...sent.filter((q) => carries({ headers: q.opts.headers, url: q.url, body: Buffer.isBuffer(q.opts.body) ? q.opts.body : null }, KEY))];
    return { ...r, reqs, sent, keyed, f, conn: c };
  }
  const saasReqs = (r) => r.reqs.filter((q) => /\/custom_hostnames/.test(q.url));
  const through = (r) => r.reqs.filter((q) => q.headers.host === `127.0.0.1:${port}` && !q.url.startsWith('/client/v4'));
  const clientConn = (status = 'active', more = {}) => ({ hosts: [{ hostname: 'firm.example-platform.test' }, { hostname: CLIENT, role: 'public', status, brand_id: 7 }], client: { [CLIENT]: CF_ID }, ...more });
  const seed = (over = {}) => stub.seedHostname(pz, CLIENT, { id: CF_ID, status: 'active', ssl: { id: 's', status: 'active', method: 'http', type: 'dv' }, ...over });

  describe('the API token', () => {
    test.each([
      ['platform', ['platform']],
      ['hostname add', ['hostname', 'add', '--host', CLIENT]],
      ['hostname add --apply', ['hostname', 'add', '--host', CLIENT, '--apply']],
      ['hostname status', ['hostname', 'status', '--host', CLIENT]],
      ['hostname remove', ['hostname', 'remove', '--host', CLIENT]],
      // hostname remove --apply is the one stage that does NOT stop here: it switches the row off first, from the
      // database alone (tests/frontDoorScript.mysql.test.js, "--apply switches the row off FIRST")
    ])('%s with no token in the environment: NO-GO naming BOTH variables; nothing was sent and no database was opened', async (_n, argv) => {
      const r = await run(argv, { env: {} });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toContain('FRONT_DOOR_CF_API_TOKEN');
      expect(r.verdicts[0]).toContain('CF_FULL_ACCESS_TOKEN');
      expect(r.verdicts[0]).toMatch(/Nothing was sent/);
      expect(r.sent).toEqual([]);
      expect(r.conn.calls).toEqual([]);
      expect(r.f.calls).toEqual([]);
    });

    test.each([
      ['a real-shaped token', 'v1.0-' + 'a1B2c3D4'.repeat(5)],
      ['a 40-character token', 'Zx9'.repeat(13) + 'Q'],
      ['a fake that is too short', 'stub-abc'],
      ['a fake with a character no fake has', 'stub-api-token_' + 'Q'.repeat(30)],
    ])('a rehearsal (FRONT_DOOR_STUB=1) refuses %s from either variable: NO-GO, nothing sent, the value never printed', async (_n, tok) => {
      for (const name of ['FRONT_DOOR_CF_API_TOKEN', 'CF_FULL_ACCESS_TOKEN']) {
        for (const argv of [['platform'], ['hostname', 'status', '--host', CLIENT], ['hostname', 'add', '--host', CLIENT]]) {
          const r = await run(argv, { env: { FRONT_DOOR_STUB: '1', CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${port}/client/v4`, FRONT_DOOR_TEST_DB_URL: 'mysql://root@127.0.0.1:1/yc_frontdoor_test', [name]: tok } });
          expectOneVerdict(r, false);
          expect(r.verdicts[0]).toMatch(new RegExp(`a rehearsal \\(FRONT_DOOR_STUB=1\\) uses a fake API token \\(stub-…\\): ${name} holds something else, and a real token is never sent to a stand-in\\. Nothing was sent`));
          expect(r.sent).toEqual([]);
          expect(r.reqs).toEqual([]);
          expect(r.conn.calls).toEqual([]);
          expect(r.text).not.toContain(tok);
          expect(r.text).not.toContain(tok.slice(0, 12));
        }
      }
    });

    test('outside a rehearsal the shape of the token is not judged (a real token has no stub- prefix)', async () => {
      const tok = 'v1.0-' + 'a1B2c3D4'.repeat(5);
      pz.saas.token = tok;
      const r = await run(['platform'], { env: { FRONT_DOOR_CF_API_TOKEN: tok } });
      expectOneVerdict(r, true);
      expect(r.text).not.toContain(tok);
    });

    test('an empty or blank variable is no token', async () => {
      const r = await run(['platform'], { env: { FRONT_DOOR_CF_API_TOKEN: '   ', CF_FULL_ACCESS_TOKEN: '' } });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/found no API token/);
    });

    test('FRONT_DOOR_CF_API_TOKEN comes first; CF_FULL_ACCESS_TOKEN is used when it is the only one', async () => {
      let r = await run(['platform'], { env: { FRONT_DOOR_CF_API_TOKEN: API_TOKEN, CF_FULL_ACCESS_TOKEN: 'stub-other-token-' + 'X'.repeat(30) } });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/the API token comes from FRONT_DOOR_CF_API_TOKEN/);
      expect(saasReqs(r).every((q) => q.headers.authorization === 'Bearer ' + API_TOKEN)).toBe(true);
      r = await run(['platform'], { env: { CF_FULL_ACCESS_TOKEN: API_TOKEN } });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/the API token comes from CF_FULL_ACCESS_TOKEN/);
      expect(saasReqs(r).length).toBeGreaterThanOrEqual(3);
      expect(saasReqs(r).every((q) => q.headers.authorization === 'Bearer ' + API_TOKEN)).toBe(true);
    });

    test('it goes to custom-hostname paths only, as a Bearer header — never to the zone list, the routes, the app or a host; wrangler\'s token never goes to a custom-hostname path', async () => {
      seed();
      stub.app.on = landing();
      for (const argv of [['platform'], ['check', '--host', CLIENT], ['prove', '--host', CLIENT]]) {
        const r = await run(argv, { conn: clientConn() });
        expectOneVerdict(r, true);
        const withApi = r.reqs.filter((q) => carries(q, API_TOKEN));
        expect(withApi.length).toBeGreaterThan(0);
        expect(withApi.every((q) => /^\/client\/v4\/zones\/[0-9a-f]{32}\/custom_hostnames/.test(q.url) && q.headers.authorization === 'Bearer ' + API_TOKEN && !q.url.includes(API_TOKEN))).toBe(true);
        expect(saasReqs(r).some((q) => carries(q, TOKEN))).toBe(false);
        expect(r.f.calls.some((c) => JSON.stringify([c.line, c.input || '', c.env || {}]).includes(API_TOKEN))).toBe(false);
      }
    });

    test('no child gets it: wrangler, gcloud and git are each spawned with an environment that holds NEITHER token variable, whichever one carried it', async () => {
      seed();
      stub.app.on = landing();
      const OTHER_TOKEN = 'stub-other-token-' + 'X'.repeat(30);
      const seen = new Set();
      for (const argv of [['platform'], ['check', '--host', CLIENT], ['prove', '--host', CLIENT]]) {
        const r = await run(argv, { conn: clientConn(), env: { FRONT_DOOR_CF_API_TOKEN: API_TOKEN, CF_FULL_ACCESS_TOKEN: OTHER_TOKEN } });
        expectOneVerdict(r, true);
        expect(r.f.calls.length).toBeGreaterThan(0);
        for (const c of r.f.calls) {
          seen.add(c.cmd);
          expect(typeof c.env).toBe('object');
          for (const k of FD.API_TOKEN_VARS) expect(Object.keys(c.env)).not.toContain(k);
          expect(JSON.stringify([c.line, c.input || '', c.env])).not.toContain(API_TOKEN);
          expect(JSON.stringify([c.line, c.input || '', c.env])).not.toContain(OTHER_TOKEN);
        }
        expect(r.text).not.toContain(API_TOKEN);
        expect(r.text).not.toContain(OTHER_TOKEN);
      }
      expect([...seen].sort()).toEqual(['gcloud', 'git', 'npx']);       // all three kinds of child ran here (git finds the config file)
      // and the source gives every spawn of the script an environment built without the two variables
      const fd = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'frontDoor.js'), 'utf8');
      const spawns = fd.match(/await run\('[a-z]+',[^\n]*/g);
      expect(spawns.map((l) => l.match(/await run\('([a-z]+)'/)[1]).sort()).toEqual(['gcloud', 'git', 'npx']);
      expect(fd).toMatch(/await run\('git', \['-C', ROOT, \.\.\.gitArgs\], \{ env: childBase\(\), /);
      expect(fd).toMatch(/await run\('gcloud', gArgs, \{ env: \{ \.\.\.childBase\(\), CLOUDSDK_CORE_DISABLE_PROMPTS: '1' \}, /);
      expect(fd).toMatch(/const childEnv = L\.wranglerEnv\(env, /);
      expect(fd).toContain("const childBase = () => { const e = { ...env }; for (const k of ALL_TOKEN_VARS) delete e[k]; return e; };");
      // every token variable there is: the two of the custom-hostname calls, and the zone's own (S5e)
      expect(FD.ALL_TOKEN_VARS).toEqual(['FRONT_DOOR_CF_ZONE_TOKEN', 'FRONT_DOOR_CF_API_TOKEN', 'CF_FULL_ACCESS_TOKEN']);
      const lib = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'front-door', 'lib.js'), 'utf8');
      const pass = lib.match(/const WRANGLER_ENV_PASS = [^;]*;/)[0];
      for (const k of FD.ALL_TOKEN_VARS) expect(pass).not.toContain(k);
    });

    test('the masker knows it: an error that echoes the token prints <api token>, in every stage that reads it', async () => {
      const wrap = (inner) => async (url, opts = {}) => {
        if (/custom_hostnames\/fallback_origin/.test(url)) throw new Error(`connect failed with ${(opts.headers || {}).authorization.split(' ')[1]} in hand`);
        return inner(url, opts);
      };
      const r = await run(['platform'], { wrap });
      expectOneVerdict(r, false);
      expect(r.text).toContain('<api token>');
      expect(r.text).not.toContain(API_TOKEN);
      expect(r.text).not.toContain('TTTT');
    });

    test('a token written with spaces or a newline around it is sent trimmed and masked trimmed: the echo of what was SENT prints <api token>', async () => {
      const wrap = (inner) => async (url, opts = {}) => {
        if (/custom_hostnames\/fallback_origin/.test(url)) throw new Error(`connect failed with ${(opts.headers || {}).authorization.split(' ')[1]} in hand`);
        return inner(url, opts);
      };
      for (const name of FD.API_TOKEN_VARS) {
        const r = await run(['platform'], { wrap, env: { [name]: `  ${API_TOKEN}\n` } });
        expectOneVerdict(r, false);
        expect(saasReqs(r).length).toBeGreaterThan(0);
        expect(saasReqs(r).every((q) => q.headers.authorization === 'Bearer ' + API_TOKEN)).toBe(true);
        expect(r.text).toContain('<api token>');
        expect(r.text).not.toContain(API_TOKEN);
        expect(r.text).not.toContain('TTTT');
      }
    });

    test.each([[401], [403]])('Cloudflare answers %i: the line says "the API token", names where it comes from, and prints no part of it', async (status) => {
      pz.saas.auth = status;
      const r = await run(['platform']);
      expectOneVerdict(r, false);
      expect(r.text).toMatch(new RegExp(`✗ fallback origin\\s+not set, or unread \\(HTTP ${status}: Cloudflare refused the API token`));
      expect(r.text).toContain('FRONT_DOOR_CF_API_TOKEN, else CF_FULL_ACCESS_TOKEN');
      expect(r.text).not.toContain(API_TOKEN);
      expect(r.text).not.toContain('TTTT');
    });

    test('a token Cloudflare does not know is refused the same way (the stand-in answers only its own token)', async () => {
      const r = await run(['platform'], { env: { FRONT_DOOR_CF_API_TOKEN: 'stub-wrong-token-' + 'W'.repeat(30) } });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/Cloudflare refused the API token/);
      expect(r.text).not.toContain('WWWW');
    });

    test('every custom-hostname call has a time limit, and a call that does not answer is a NO-GO, not a hang', async () => {
      const limits = [];
      const wrap = (inner) => async (url, opts = {}) => {
        if (/custom_hostnames/.test(url)) { limits.push(opts.timeoutMs); throw new Error('no answer within 20 s'); }
        return inner(url, opts);
      };
      const r = await run(['platform'], { wrap });
      expectOneVerdict(r, false);
      expect(limits.length).toBeGreaterThanOrEqual(3);
      expect(limits.every((ms) => Number.isFinite(ms) && ms > 0 && ms <= 60000)).toBe(true);
      expect(r.text).toMatch(/✗ fallback origin\s+not set, or unread \(no answer \(no answer within 20 s\)\)/);
      expect(r.text).toMatch(/! hostname quota\s+unread/);
      expect(r.text).toMatch(/✗ custom hostname equal to the zone name\s+unread/);
    });
  });

  describe('platform', () => {
    test('no FRONT_DOOR_PLATFORM_ZONE in the config: NO-GO naming the key, before the token is even looked for', async () => {
      const r = await run(['platform'], { config: configFile(), env: {} });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/^NO-GO — FRONT_DOOR_PLATFORM_ZONE is not in .* nothing was sent$/);
      expect(r.sent).toEqual([]);
    });

    test('everything in order: GO, read-only, the quota shown; the hosts table not migrated yet → next is the migration', async () => {
      const r = await run(['platform']);
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe(`GO — the platform zone ${PZ} is ready for client hostnames. 0 of 100 included hostnames are used. The hosts table is not: its migration has not run. Next: node scripts/hostsS5bCustomHostname.js (a read-only CHECK), then with --apply`);
      expect(r.text).toMatch(/✓ platform zone\s+client-hosts\.test: an active zone of the configured account/);
      expect(r.text).toMatch(/✓ route \*\/\* of the platform zone\s+→ yc-front-door/);
      expect(r.text).toMatch(/✓ fallback origin\s+fallback\.client-hosts\.test, active/);
      expect(r.text).toMatch(/✓ hostname quota\s+0 used of 100 included; the API refuses a new one at 50000/);
      expect(r.text).toMatch(/✓ custom hostname equal to the zone name\s+none/);
      expect(r.text).toMatch(/✓ hosts row equal to the zone name\s+none/);
      expect(r.text).toMatch(/! hosts\.cf_custom_hostname_id\s+the column does not exist/);
      expect(r.reqs.every((q) => q.method === 'GET')).toBe(true);
      expect(stub.unmodelled).toEqual([]);
      expect(r.text).not.toMatch(new RegExp(ACCOUNT));
    });

    test('the front-door mode is a row of the judgement: accept and enforce are a ✓', async () => {
      for (const mode of ['accept', 'enforce']) {
        const r = await run(['platform'], { conn: { mode } });
        expectOneVerdict(r, true);
        expect(r.text).toMatch(new RegExp(`✓ front-door mode\\s+${mode}: a hostname the app has no active row for is refused \\(421\\)`));
      }
    });

    test.each([
      ['off', { conn: { mode: 'off' } }, /✗ front-door mode\s+the app runs front-door mode off: there it refuses NO host, so a client's hostname whose row is pending or off would be served the staff app the moment its DNS points at us\. A client's hostname needs mode accept or enforce \(runbook step 4\)/],
      ['no row at all (off)', { conn: { mode: null } }, /✗ front-door mode\s+the app runs front-door mode off/],
      ['unknown: gcloud does not answer', { gcloudFails: true }, /✗ front-door mode\s+the front-door mode is unknown — the Cloud Run service was not read/],
    ])('the front-door mode %s: a ✗ and a NO-GO — no client hostname before the app refuses strangers', async (_n, o, re) => {
      const r = await run(['platform'], o);
      expectOneVerdict(r, false);
      expect(r.text).toMatch(re);
      expect(r.verdicts[0]).not.toMatch(/Next: .*hostname add/);
      expect(r.reqs.every((q) => q.method === 'GET')).toBe(true);
    });

    test('the hosts table migrated: next is hostname add, and the client hostnames are listed with their status', async () => {
      const r = await run(['platform'], { conn: clientConn('pending') });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe(`GO — the platform zone ${PZ} is ready for client hostnames. 0 of 100 included hostnames are used. Next: node scripts/frontDoor.js hostname add --host <the client's hostname> [--brand <id>]`);
      expect(r.text).toMatch(/✓ client hostnames in the hosts table\s+book\.client-firm\.test \[pending\]/);
    });

    test('the hosts table has the id column and NOT the adoption mark: a ! for that column, GO, and next is THAT migration — never hostname add', async () => {
      const r = await run(['platform'], { conn: clientConn('pending', { mark: false }) });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! hosts\.cf_adopted_at\s+the column does not exist — the migration that marks an adopted host has not run here: node scripts\/hostsS5eAdoptedAt\.js\. Every hostname stage is a NO-GO until it has/);
      expect(r.text).not.toMatch(/! hosts\.cf_custom_hostname_id/);
      expect(r.verdicts[0]).toBe(`GO — the platform zone ${PZ} is ready for client hostnames. 0 of 100 included hostnames are used. The hosts table is not: the migration that marks an adopted host has not run. Next: node scripts/hostsS5eAdoptedAt.js (a read-only CHECK), then with --apply`);
      expect(r.verdicts[0]).not.toMatch(/hostname add/);
      // the rows are still listed; whether one is adopted is not known there, and nothing says it is not
      expect(r.text).toMatch(/client hostnames in the hosts table\s+book\.client-firm\.test \[pending\]$/m);
      expect(r.text).not.toMatch(/, adopted\]/);
    });

    test('an adopted row is listed as such', async () => {
      const r = await run(['platform'], { conn: clientConn('active', { adopted: [CLIENT] }) });
      expect(r.text).toMatch(/✓ client hostnames in the hosts table\s+book\.client-firm\.test \[active, adopted\]/);
      expect((await run(['platform'], { conn: clientConn('active') })).text).toMatch(/book\.client-firm\.test \[active\]/);
    });

    test.each([
      ['the zone is not in the account', () => { stub.zones.delete(PZ); }, /✗ platform zone\s+client-hosts\.test is NOT a zone of the configured account/],
      ['the zone is pending', () => { pz.status = 'pending'; }, /✗ platform zone\s+client-hosts\.test is "pending" at Cloudflare, not active/],
      ['the zone is moved', () => { pz.status = 'moved'; }, /✗ platform zone\s+client-hosts\.test is "moved" at Cloudflare, not active/],
    ])('%s: a ✗, NO-GO, and nothing else is read of the zone', async (_n, bend, re) => {
      bend();
      const r = await run(['platform']);
      expectOneVerdict(r, false);
      expect(r.text).toMatch(re);
      expect(r.verdicts[0]).toMatch(/a line above is marked ✗ — the platform zone is not ready for a client's hostname/);
      expect(saasReqs(r)).toEqual([]);
      expect(r.reqs.some((q) => q.url.includes(`/zones/${pz.id}/`))).toBe(false);
    });

    test('Cloudflare lists the zone under another account, or answers with another zone\'s name: a ✗', async () => {
      for (const [bend, re] of [
        [(z) => ({ ...z, account: { id: OTHER } }), /✗ platform zone\s+Cloudflare lists client-hosts\.test under another account/],
        [(z) => ({ ...z, name: PZ + '.evil.test' }), /✗ platform zone\s+client-hosts\.test is NOT a zone of the configured account/],
      ]) {
        const wrap = (inner) => async (url, opts) => {
          const a = await inner(url, opts);
          if (!String(url).includes(`zones?name=${PZ}`)) return a;
          const j = JSON.parse(a.body.toString());
          j.result = j.result.map(bend);
          return { ...a, body: Buffer.from(JSON.stringify(j)) };
        };
        const r = await run(['platform'], { wrap });
        expectOneVerdict(r, false);
        expect(r.text).toMatch(re);
        expect(saasReqs(r)).toEqual([]);
      }
    });

    test.each([
      ['no route at all', () => { pz.routes.splice(0); }, [/✗ route \*\/\* of the platform zone\s+no route \*\/\* names yc-front-door/]],
      ['*/* names ANOTHER Worker', () => { pz.routes[0].script = 'older-worker'; }, [/✗ route \*\/\* of the platform zone\s+no route/, /✗ other routes of the platform zone\s+\*\/\* → older-worker/]],
      ['*/* names no Worker', () => { pz.routes[0].script = null; }, [/✗ other routes of the platform zone\s+\*\/\* → \(no Worker\)/]],
      ['*/* is ours and a more specific route names no Worker', () => { pz.routes.push({ id: '2'.repeat(32), pattern: `*.${PZ}/*`, script: null }); }, [/✓ route \*\/\* of the platform zone/, /✗ other routes of the platform zone\s+\*\.client-hosts\.test\/\* → \(no Worker\) — not yc-front-door: a more specific route overrides \*\/\*/]],
      ['*/* is ours and a path route names another Worker', () => { pz.routes.push({ id: '2'.repeat(32), pattern: '*/assets/*', script: 'other' }); }, [/✗ other routes of the platform zone\s+\*\/assets\/\* → other/]],
      ['only https://*/* names the Worker', () => { pz.routes[0].pattern = 'https://*/*'; }, [/✗ route \*\/\* of the platform zone\s+no route/]],
    ])('routes — %s: a ✗ and NO-GO', async (_n, bend, res) => {
      bend();
      const r = await run(['platform']);
      expectOneVerdict(r, false);
      for (const re of res) expect(r.text).toMatch(re);
    });

    test('the routes of the zone cannot be read: a ✗ — never "in order" on a list that was not read', async () => {
      const wrap = (inner) => async (url, opts) => (String(url).endsWith(`/zones/${pz.id}/workers/routes`) ? { status: 403, headers: {}, body: Buffer.from('{"success":false}') } : inner(url, opts));
      const r = await run(['platform'], { wrap });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ routes of the platform zone\s+unread \(HTTP 403\)/);
    });

    test('another route naming the Worker is a !, not a fault', async () => {
      pz.routes.push({ id: '2'.repeat(32), pattern: `hosts.${PZ}/*`, script: 'yc-front-door' });
      const r = await run(['platform']);
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! more routes of the platform zone\s+hosts\.client-hosts\.test\/\* → yc-front-door/);
    });

    test.each([
      ['not set', () => { pz.saas.fallback = null; }, /✗ fallback origin\s+not set, or unread \(HTTP 404/],
      ['another name than the config\'s', () => { pz.saas.fallback.origin = 'origin.' + PZ; }, /✗ fallback origin\s+Cloudflare has "origin\.client-hosts\.test", the config says fallback\.client-hosts\.test/],
      ['initializing', () => { pz.saas.fallback.status = 'initializing'; }, /✗ fallback origin\s+fallback\.client-hosts\.test is "initializing", not active/],
      ['pending_deployment, with Cloudflare\'s error', () => { pz.saas.fallback.status = 'pending_deployment'; pz.saas.fallback.errors = ['DNS records are not setup correctly. Origin should be a proxied A/AAAA/CNAME dns record']; }, /✗ fallback origin\s+fallback\.client-hosts\.test is "pending_deployment", not active \(DNS records are not setup correctly/],
      ['deployment_timed_out', () => { pz.saas.fallback.status = 'deployment_timed_out'; }, /"deployment_timed_out", not active/],
    ])('the fallback origin is %s: a ✗ and NO-GO', async (_n, bend, re) => {
      bend();
      const r = await run(['platform']);
      expectOneVerdict(r, false);
      expect(r.text).toMatch(re);
    });

    test('the config\'s own fallback origin name is the one compared', async () => {
      pz.saas.fallback.origin = 'origin.' + PZ;
      const r = await run(['platform'], { config: saasConfig(`FRONT_DOOR_FALLBACK_ORIGIN=origin.${PZ}\nFRONT_DOOR_CNAME_TARGET=edge.${PZ}\n`) });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/CNAME target edge\.client-hosts\.test; fallback origin origin\.client-hosts\.test/);
    });

    test('the quota: used and allocated are shown; at the included number it is a !, at the API\'s cap a ✗; an answer without the numbers is a !', async () => {
      for (let i = 0; i < 7; i++) stub.seedHostname(pz, `c${i}.other-client.test`);
      let r = await run(['platform']);
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/✓ hostname quota\s+7 used of 100 included/);
      expect(r.verdicts[0]).toContain('7 of 100 included hostnames are used.');
      pz.saas.quota = { allocated: 7, hard_cap: 50000 };
      r = await run(['platform']);
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! hostname quota\s+7 used of 7 included.* at or past the included number: each further hostname is billed/);
      pz.saas.quota = { allocated: 5, hard_cap: 7 };
      r = await run(['platform']);
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ hostname quota\s+7 used of 5 included; the API refuses a new one at 7 — reached/);
      const wrap = (inner) => async (url, opts) => (/custom_hostnames\/quota$/.test(url) ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result: { allocated: 'many' } })) } : inner(url, opts));
      pz.saas.quota = { allocated: 100, hard_cap: 50000 };
      r = await run(['platform'], { wrap });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! hostname quota\s+unread \(the answer carries no used \/ allocated\)/);
      expect(r.verdicts[0]).not.toMatch(/included hostnames are used/);
    });

    test('a custom hostname equal to the zone\'s name is a ✗ — found by equality among names that merely contain it', async () => {
      stub.seedHostname(pz, 'www.' + PZ);
      let r = await run(['platform']);
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/✓ custom hostname equal to the zone name\s+none/);
      stub.seedHostname(pz, PZ);
      r = await run(['platform']);
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ custom hostname equal to the zone name\s+client-hosts\.test itself is a custom hostname of the zone/);
    });

    test('a hosts row equal to the zone\'s name is a ✗; rows under the zone are a !', async () => {
      let r = await run(['platform'], { conn: { hosts: [{ hostname: PZ, role: 'public' }] } });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ hosts row equal to the zone name\s+client-hosts\.test \[public, active\]/);
      r = await run(['platform'], { conn: { hosts: [{ hostname: 'x.' + PZ, role: 'app' }] } });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! hosts rows under the platform zone\s+x\.client-hosts\.test \[app, active\]/);
    });

    test('wrangler not logged in: NO-GO before Cloudflare is asked anything', async () => {
      const f = fakeRunner(baseRules([[/whoami --json/, { code: 1, stdout: JSON.stringify({ loggedIn: false }) }]]));
      const sent = [];
      const bridge = S.bridgeRequest(port, FD.request, { appOrigin: APP, sent });
      const r = await runMain(['platform', '--config', saasConfig()], { runChild: f.run, env: { FRONT_DOOR_CF_API_TOKEN: API_TOKEN }, connect: noConnect, zones: bridge, request: bridge });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/not logged in/);
      expect(sent).toEqual([]);
    });
  });

  describe('the app\'s refusal of a host it has no active row for — what a pending client hostname must answer', () => {
    const ours = (over = {}) => ({ status: 421, headers: { 'cf-ray': '8f00-DTW', 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8', 'x-yc-refused': 'unknown-host', ...(over.headers || {}) }, body: Buffer.from('Misdirected Request'), ...Object.fromEntries(Object.entries(over).filter(([k]) => k !== 'headers')) });
    test('the copy is what lib/frontDoor.js sends: 421, "Misdirected Request", no-store, text/plain', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'frontDoor.js'), 'utf8');
      // T8c: one function sends it (refuseMisdirected) — for an unknown host and for every tenant refusal, the same bytes
      expect(src).toContain(`res.set(REFUSAL_HEADER, REFUSAL_UNKNOWN_HOST);\n  return refuse(res, ${FD.APP_UNKNOWN_HOST_STATUS}, '${FD.APP_UNKNOWN_HOST_BODY}')`);
      expect(src.split('res.set(REFUSAL_HEADER').length).toBe(2);                      // on this answer and no other
      const app = require('../lib/frontDoor');
      expect([FD.APP_REFUSAL_HEADER, FD.APP_REFUSAL_UNKNOWN_HOST]).toEqual([app.REFUSAL_HEADER, app.REFUSAL_UNKNOWN_HOST]);
      expect([app.REFUSAL_HEADER, app.REFUSAL_UNKNOWN_HOST]).toEqual(['x-yc-refused', 'unknown-host']);
      expect(src).toContain("res.status(status).set('Cache-Control', 'no-store').type('text/plain').send(text);");
      expect(FD.APP_UNKNOWN_HOST_STATUS).toBe(421);
      expect(FD.APP_UNKNOWN_HOST_BODY).toBe('Misdirected Request');
    });
    test('the app\'s answer through Cloudflare passes — a string body too, and header values in any case or spacing', () => {
      expect(FD.notOurMisdirect(ours())).toBe(null);
      expect(FD.notOurMisdirect(ours({ body: 'Misdirected Request' }))).toBe(null);
      expect(FD.notOurMisdirect(ours({ headers: { 'cache-control': ' No-Store ', 'content-type': 'TEXT/PLAIN' } }))).toBe(null);
    });
    test.each([
      ['no answer', null, /answered undefined|answered null/],
      ['200', ours({ status: 200 }), /answered 200, not the app's 421/],
      ['401', ours({ status: 401 }), /answered 401, not the app's 421/],
      ['no cf-ray', ours({ headers: { 'cf-ray': '' } }), /with no cf-ray header/],
      ['a cacheable answer', ours({ headers: { 'cache-control': 'public, max-age=60' } }), /not the app's "no-store"/],
      ['no Cache-Control', ours({ headers: { 'cache-control': undefined } }), /not the app's "no-store"/],
      ['no-store with more', ours({ headers: { 'cache-control': 'no-store, no-transform' } }), /not the app's "no-store"/],
      ['a page', ours({ headers: { 'content-type': 'text/html' } }), /a content type that is not the app's text\/plain/],
      ['text/plainish', ours({ headers: { 'content-type': 'text/plainish' } }), /a content type that is not the app's text\/plain/],
      ['another body', ours({ body: Buffer.from('Misdirected Request\n') }), /a body that is not the app's/],
      ['no body', ours({ body: null }), /a body that is not the app's/],
      ['no header of ours', ours({ headers: { 'x-yc-refused': undefined } }), /without the app's own x-yc-refused: unknown-host header/],
      ['another value in the header of ours', ours({ headers: { 'x-yc-refused': 'forbidden' } }), /without the app's own x-yc-refused: unknown-host header/],
    ])('not ours: %s', (_n, r, re) => {
      expect(FD.notOurMisdirect(r)).toMatch(re);
    });
    test('a hostile Cache-Control value is bounded in the reason', () => {
      expect(FD.notOurMisdirect(ours({ headers: { 'cache-control': 'x'.repeat(5000) } })).length).toBeLessThan(250);
    });
    test('the stand-in answers a host the app does not know as the app does — on any path, with or without a key — and each bend is seen', async () => {
      stub.app.on = { key: KEY, host: CLIENT, kind: 'public', mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null, unknownHost: true };
      for (const [p, headers] of [['/api/readonly/front-door', {}], ['/', {}], ['/index.html', {}], ['/api/readonly/front-door', { 'x-readonly-api-key': KEY }]]) {
        const r = await FD.request(`http://127.0.0.1:${port}${p}`, { headers });
        expect(r.status).toBe(421);
        expect(r.headers['content-type']).toBe('text/plain; charset=utf-8');           // express: .type('text/plain')
        expect(r.headers['cache-control']).toBe('no-store');
        expect(r.body.toString('utf8')).toBe('Misdirected Request');
        expect(r.headers['x-yc-refused']).toBe('unknown-host');
        expect(FD.notOurMisdirect(r)).toBe(null);
      }
      for (const bend of [{ status: 200 }, { noCf: true }, { cacheControl: 'public' }, { contentType: 'text/html' }, { text: 'x' }, { noMark: true }, { mark: 'other' }]) {
        stub.app.on.unknownHost = bend;
        expect(FD.notOurMisdirect(await FD.request(`http://127.0.0.1:${port}/api/readonly/front-door`, {}))).not.toBe(null);
      }
      // the stand-in's API half is untouched by it
      expect((await FD.request(`http://127.0.0.1:${port}/client/v4/zones?name=${PZ}&account.id=${ACCOUNT}`, { headers: { authorization: 'Bearer x' } })).status).not.toBe(421);
    });

    test('modeRefusal: accept and enforce pass; off and unknown do not', () => {
      expect(FD.modeRefusal({ mode: 'accept' })).toBe(null);
      expect(FD.modeRefusal({ mode: 'enforce' })).toBe(null);
      expect(FD.modeRefusal({ mode: 'off' })).toMatch(/runs front-door mode off/);
      expect(FD.modeRefusal({ mode: null, why: 'because' })).toMatch(/the front-door mode is unknown — because/);
    });
  });

  describe('the hostname stages, before any database write', () => {
    test.each([
      ['add', ['hostname', 'add', '--host', CLIENT, '--apply']],
      ['status', ['hostname', 'status', '--host', CLIENT]],
      ['remove', ['hostname', 'remove', '--host', CLIENT, '--apply']],
    ])('hostname %s on a hosts table without the column: NO-GO naming the migration; Cloudflare was asked nothing', async (_n, argv) => {
      const r = await run(argv);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/^NO-GO — hosts has no column `cf_custom_hostname_id` — this slice's migration has not run on this database: node scripts\/hostsS5bCustomHostname\.js \(a read-only CHECK\), then node scripts\/hostsS5bCustomHostname\.js --apply\. Nothing was written$/);
      expect(r.sent).toEqual([]);
    });

    test.each([
      ['an apex', 'client-firm.test', /fewer than three labels/],
      ['a name under the platform zone', 'acme.' + PZ, /the platform zone or a name under it/],
      ['a name under the app\'s zone', 'firm.example-platform.test', /under FRONT_DOOR_APP_ZONE/],
      ['capitals', 'Book.client-firm.test', /not a lower-case DNS host name/],
    ])('hostname add for %s: refused before the token, the database or Cloudflare', async (_n, h, re) => {
      const r = await run(['hostname', 'add', '--host', h, '--apply'], { env: {} });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      if (_n !== 'capitals') expect(r.verdicts[0]).toMatch(/Nothing was written$/);      // capitals never pass the argument parser
      expect(r.sent).toEqual([]);
      expect(r.conn.calls).toEqual([]);
    });

    test('hostname with no platform zone configured: NO-GO naming the config key', async () => {
      for (const action of ['add', 'status', 'remove']) {
        const r = await run(['hostname', action, '--host', CLIENT], { config: configFile() });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(/FRONT_DOOR_PLATFORM_ZONE is not in /);
        expect(r.sent).toEqual([]);
      }
    });
  });

  // ── check: judged from the platform zone and the custom hostname record ─────
  describe('check --host <a client hostname>', () => {
    const check = (o = {}) => run(['check', '--host', CLIENT], o);
    const neverTheClientsZone = (r, zones = [PZ, 'example-platform.test']) => {
      // nothing is asked about a zone named by the hostname's last two labels, nor Custom Domains or path routes for the name
      expect([...new Set(r.sent.filter((q) => /zones\?name=/.test(q.url)).map((q) => new URL(q.url).searchParams.get('name')))].sort()).toEqual([...zones].sort());
      expect(r.sent.some((q) => /workers\/domains\?hostname=/.test(q.url))).toBe(false);
      expect(r.text).not.toMatch(/expected routes of|route covering book\.client-firm\.test|Custom Domain book\.client-firm\.test/);
    };

    test('active, the record ready, the keyless question answered by our key gate: GO naming prove', async () => {
      seed();
      stub.app.on = landing();
      const r = await check({ conn: clientConn() });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe(`GO — mode accept, ${CLIENT} is a client hostname: the platform zone is in order and Cloudflare reports its custom hostname active, and without a key it answers as the app's key gate. Next: node scripts/frontDoor.js prove --host ${CLIENT}`);
      expect(r.text).toMatch(/✓ custom hostname book\.client-firm\.test\s+status "active", ssl\.status "active"/);
      expect(r.text).toMatch(/client hostnames \(rows with a custom hostname id\)\s+book\.client-firm\.test \[active\]/);
      expect(through(r).map((q) => q.url)).toEqual([FD.DIAG]);
      expect(through(r).every((q) => !q.headers['x-readonly-api-key'] && !q.headers.authorization)).toBe(true);
      expect(r.reqs.every((q) => q.method === 'GET')).toBe(true);
      neverTheClientsZone(r);
      expect(stub.unmodelled).toEqual([]);
    });

    test('the host itself gives this machine no answer: still GO to prove, and the verdict says so', async () => {
      seed();
      const wrap = (inner) => async (url, opts) => { if (new URL(url).host === CLIENT) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); return inner(url, opts); };
      const r = await check({ conn: clientConn(), wrap });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/this machine got no answer from the host itself — the ! line above\)\. Next: node scripts\/frontDoor\.js prove --host/);
    });

    test.each([
      ['a 404', { keyless: 404 }],
      ['a bare 401 with no cf-ray', { keyless: 'bare401' }],
      ['the app\'s own answer, not through Cloudflare', { keyless: 'nocf' }],
    ])('the keyless question is answered by %s: GO, but to the client\'s DNS record — never to prove', async (_n, over) => {
      seed();
      stub.app.on = landing(over);
      const r = await check({ conn: clientConn() });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/asked without a key the host does not answer as the app's key gate/);
      expect(r.verdicts[0]).not.toMatch(/prove --host/);
    });

    test.each([
      ['pending / initializing', { status: 'pending', ssl: { status: 'initializing' } }],
      ['active / pending_validation', { status: 'active', ssl: { status: 'pending_validation' } }],
      ['pending / active', { status: 'pending', ssl: { status: 'active' } }],
    ])('the record is not ready (%s) while the row is active: a !, GO naming hostname status — never prove', async (_n, over) => {
      seed(over);
      stub.app.on = landing();
      const r = await check({ conn: clientConn() });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! custom hostname book\.client-firm\.test\s+status ".*", ssl\.status ".*" — not both active/);
      expect(r.verdicts[0]).toMatch(new RegExp(`is not ready at Cloudflare — both statuses must read active \\(the ! line above\\)\\. Next: node scripts/frontDoor\\.js hostname status --host ${CLIENT.replace(/\./g, '\\.')}$`));
    });

    test.each([
      ['Cloudflare has no custom hostname of that name', () => {}, /✗ custom hostname book\.client-firm\.test\s+Cloudflare has NO custom hostname of that name, and the row is active/],
      ['only names that CONTAIN it exist', () => { stub.seedHostname(pz, 'x.' + CLIENT, { status: 'active', ssl: { status: 'active' } }); stub.seedHostname(pz, CLIENT + '.evil.test', { status: 'active', ssl: { status: 'active' } }); }, /Cloudflare has NO custom hostname of that name/],
      ['Cloudflare has ANOTHER custom hostname under the name', () => { seed({ id: '9'.repeat(8) + CF_ID.slice(8) }); }, /Cloudflare has another custom hostname under that name than the one the row holds/],
      ['Cloudflare reports it moved', () => { seed({ status: 'moved' }); }, /Cloudflare reports it "moved" and the row is active/],
      ['Cloudflare reports it deleted', () => { seed({ status: 'deleted' }); }, /Cloudflare reports it "deleted" and the row is active/],
      ['Cloudflare reports it blocked', () => { seed({ status: 'blocked' }); }, /Cloudflare reports it "blocked" and the row is active/],
    ])('the row is active and %s: a ✗ and NO-GO naming hostname remove', async (_n, bend, re) => {
      bend();
      stub.app.on = landing();
      const r = await check({ conn: clientConn() });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(re);
      expect(r.verdicts[0]).toBe(`NO-GO — ${CLIENT} is an active client hostname and Cloudflare no longer has its custom hostname as ours (the ✗ line above) — node scripts/frontDoor.js hostname remove --host ${CLIENT} --apply.`);
      expect(r.text).toMatch(/✗ custom hostname book\.client-firm\.test/);
      neverTheClientsZone(r);
    });

    test('the record is found by EQUALITY on every page: 60 names that contain it come first, and it is on page 2', async () => {
      for (let i = 0; i < 60; i++) stub.seedHostname(pz, `n${i}.${CLIENT}`, { status: 'moved' });
      seed();
      stub.app.on = landing();
      const r = await check({ conn: clientConn() });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/prove --host/);
      const pages = saasReqs(r).filter((q) => q.url.includes(`hostname=${CLIENT}`)).map((q) => new URL(q.url, 'http://x').searchParams.get('page'));
      expect(pages).toEqual(['1', '2']);
    });

    test('a list answer with no paging information and a full page is "unread", never "not there"', async () => {
      seed();
      stub.app.on = landing();
      const wrap = (inner) => async (url, opts) => {
        const a = await inner(url, opts);
        if (!String(url).includes(`hostname=${CLIENT}`)) return a;
        return { ...a, body: Buffer.from(JSON.stringify({ success: true, result: Array.from({ length: 50 }, (_, i) => ({ id: CF_ID, hostname: `n${i}.${CLIENT}`, status: 'active', ssl: { status: 'active' } })) })) };
      };
      const r = await check({ conn: clientConn(), wrap });
      expectOneVerdict(r, true);
      expect(r.text).toMatch(/! custom hostname book\.client-firm\.test\s+unread \(a full page with no result_info/);
      expect(r.verdicts[0]).toMatch(/its custom hostname was not read \(the ! line above\)\. Next: .*hostname status --host/);
    });

    test.each([
      ['*/* names another Worker', () => { pz.routes[0].script = 'older-worker'; }],
      ['the platform zone is pending', () => { pz.status = 'pending'; }],
      ['the fallback origin is not active', () => { pz.saas.fallback.status = 'pending_deployment'; }],
    ])('the platform zone is not in order (%s): NO-GO naming platform', async (_n, bend) => {
      seed();
      stub.app.on = landing();
      bend();
      const r = await check({ conn: clientConn() });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).not.toMatch(/prove --host/);
    });

    test('no API token: a ✗ naming both variables; nothing of Cloudflare for SaaS is asked', async () => {
      seed();
      const r = await check({ conn: clientConn(), env: {} });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ custom hostname book\.client-firm\.test\s+.*FRONT_DOOR_CF_API_TOKEN.*CF_FULL_ACCESS_TOKEN/);
      expect(saasReqs(r)).toEqual([]);
    });

    test('a PENDING row: not a host of the app — GO naming hostname status; the host is asked nothing; no custom-hostname call', async () => {
      seed({ status: 'pending', ssl: { status: 'initializing' } });
      const r = await check({ conn: clientConn('pending') });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe(`GO — mode accept; ${CLIENT} is a PENDING client hostname — Cloudflare had not reported it ready when its row was last written, and the app does not serve it. Next: node scripts/frontDoor.js hostname status --host ${CLIENT}`);
      expect(through(r)).toEqual([]);
      expect(saasReqs(r)).toEqual([]);
      neverTheClientsZone(r, ['example-platform.test']);                 // a pending row: the platform zone is not asked either
    });

    test('an OFF row with an id is no row: the ladder\'s "no hosts row" rung, as for any removed host', async () => {
      const r = await check({ conn: clientConn('off') });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/no hosts row for the host yet/);
    });

    test('a public row WITHOUT an id is a path-routed public host, judged as before — the client branch is not taken', async () => {
      const r = await check({ conn: { hosts: [{ hostname: CLIENT, role: 'public', brand_id: 7 }], client: {} } });
      expect(r.text).toMatch(/Worker routes|expected routes|zone client-firm\.test/);
      // one read-only question about the name at the platform zone (is this an adoption that stopped half-way?) — it is not
      expect(saasReqs(r).map((q) => [q.method, new URL(q.url, 'http://x').searchParams.get('hostname')])).toEqual([['GET', CLIENT]]);
      expect(r.text).not.toMatch(/half-way/);
    });

    test('S2 — an ACTIVE public row with no id while Cloudflare HAS a custom hostname of its name (an adoption that stopped half-way): a ✗ and a NO-GO naming both ways on — read-only, and never remove', async () => {
      seed({ status: 'pending', ssl: { id: 's', status: 'initializing', method: 'txt', type: 'dv' } });
      const r = await check({ conn: { hosts: [{ hostname: CLIENT, role: 'public', brand_id: 7 }], client: {} } });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ custom hostname book\.client-firm\.test\s+Cloudflare HAS one, and the row holds no id — an adoption that stopped half-way \(the last line says how to go on\)/);
      expect(r.verdicts[0]).toBe(`NO-GO — ${CLIENT} is an active public row with NO custom hostname id, and Cloudflare HAS a custom hostname of that name (id ${CF_ID}, status "pending") — an adoption that stopped half-way: the hostname was created and the row was not written. The app serves the name as before. node scripts/frontDoor.js hostname add --host ${CLIENT} --adopt --apply goes on from there (it finds the hostname and writes only the row); node scripts/frontDoor.js hostname release --host ${CLIENT} --apply deletes the custom hostname and leaves the row as it is. Nothing was written.`);
      expect(r.verdicts[0]).not.toMatch(/remove/);
      expect(r.reqs.every((q) => q.method === 'GET')).toBe(true);
      expect(r.keyed).toEqual([]);
      // a name that only CONTAINS it is not it
      pz.saas.hostnames.splice(0);
      stub.seedHostname(pz, 'x.' + CLIENT, { status: 'pending' });
      expect((await check({ conn: { hosts: [{ hostname: CLIENT, role: 'public', brand_id: 7 }], client: {} } })).text).not.toMatch(/half-way/);
    });

    test('S2 — the look-up made and NOT answered: a ! line that says Cloudflare was not read — never silence, and the row is judged as before', async () => {
      seed({ status: 'pending' });
      const wrap = (inner) => async (url, opts = {}) => { if (/custom_hostnames\?hostname=/.test(url)) throw new Error('no answer within 20 s'); return inner(url, opts); };
      const r = await check({ conn: { hosts: [{ hostname: CLIENT, role: 'public', brand_id: 7 }], client: {} }, wrap });
      expect(r.verdicts).toHaveLength(1);
      expect(r.text).toMatch(/! custom hostname book\.client-firm\.test\s+Cloudflare was not read \(.*no answer within 20 s.*\) — whether an adoption of book\.client-firm\.test stopped half-way, leaving a custom hostname of that name, is not shown/);
      expect(r.text).not.toMatch(/Cloudflare HAS one/);
      // answered, with none of that name: nothing is said at all
      pz.saas.hostnames.splice(0);
      expect((await check({ conn: { hosts: [{ hostname: CLIENT, role: 'public', brand_id: 7 }], client: {} } })).text).not.toMatch(/Cloudflare was not read|half-way/);
    });

    test.each([
      ['no platform zone is configured', { config: configFile() }],
      ['no API token is at hand', { env: {} }],
    ])('S2 — where %s, the look-up is simply not made: the row is judged as before, and nothing is said of a half-way adoption', async (_n, over) => {
      seed({ status: 'pending' });
      const r = await check({ conn: { hosts: [{ hostname: CLIENT, role: 'public', brand_id: 7 }], client: {} }, ...over });
      expect(r.verdicts).toHaveLength(1);
      expect(r.text).not.toMatch(/half-way/);
      expect(saasReqs(r)).toEqual([]);
      expect(r.sent.some((q) => /zones\?name=client-firm\.test/.test(q.url))).toBe(true);
    });

    test('nextStep, the client rungs — never prove unless the platform is in order AND the record is ready', () => {
      const base = { accountProven: true, host: CLIENT, worker: { deployed: true }, secretSet: true, workerReady: true, mode: 'accept', hosts: [{ hostname: CLIENT, role: 'public', status: 'active' }], log: { unread: null } };
      const line = (client) => FD.nextStep({ ...base, client });
      expect(line({ platform: true, record: 'ready', keyless: true })).toMatchObject({ ok: true });
      expect(line({ platform: true, record: 'ready', keyless: true }).line).toMatch(/prove --host/);
      expect(line({ platform: true, record: 'ready', keyless: null }).line).toMatch(/prove --host/);
      for (const client of [
        { platform: false, record: 'ready', keyless: true }, { platform: true, record: 'gone', keyless: true }, { platform: true, record: 'notready', keyless: true },
        { platform: true, record: 'unread', keyless: true }, { platform: true, record: 'ready', keyless: false }, { platform: undefined, record: 'ready', keyless: true }, { platform: true, record: undefined, keyless: true },
      ]) expect([client, /prove --host/.test(line(client).line)]).toEqual([client, false]);
      expect(line({ platform: false, record: 'ready', keyless: true })).toMatchObject({ ok: false });
      expect(line({ platform: true, record: 'gone', keyless: true })).toMatchObject({ ok: false });
      // the way out is the one clientHostFacts chose from the row's mark (`out`); with none handed over, neither command is named
      expect(line({ platform: true, record: 'gone', keyless: true, out: `node scripts/frontDoor.js hostname remove --host ${CLIENT} --apply` }).line).toContain(`hostname remove --host ${CLIENT} --apply`);
      expect(line({ platform: true, record: 'gone', keyless: true }).line).toMatch(/hostname status --host book\.client-firm\.test names the way out\.$/);
      expect(line({ platform: true, record: 'gone', keyless: true }).line).not.toMatch(/remove|release/);
      // attached (an adopted host before its DNS change): never a GO, never prove; its own road gone or unread is said as a fault
      expect(line({ platform: true, record: 'attached', road: 'own', keyless: null })).toMatchObject({ ok: false });
      expect(line({ platform: true, record: 'attached', road: 'own', keyless: null }).line).toMatch(/^NO-GO — nothing proven yet, and nothing wrong: mode accept, /);
      for (const road of ['none', 'unread', 'notready', 'other', null, undefined]) {
        const l = line({ platform: true, record: 'attached', road, keyless: null });
        expect([road, l.ok, /nothing wrong|remove|prove --host/.test(l.line)]).toEqual([road, false, false]);
        expect(l.line).toMatch(road === 'unread' ? /meanwhile was not read/ : /meanwhile does not stand/);
      }
      // an ADOPTED row (clientHostFacts' `adopted`) never ends GO on a custom hostname that was not read…
      for (const road of ['own', 'none', 'notready', 'unread']) {
        const l = line({ platform: true, adopted: true, record: 'unread', road, keyless: null });
        expect([road, l.ok]).toEqual([road, false]);
        expect(l.line).toBe(`NO-GO — ${CLIENT} is an ADOPTED host and its custom hostname was not read at Cloudflare (the ! line above) — whether the platform serves the name is not shown. Put the read right, then node scripts/frontDoor.js check --host ${CLIENT}.`);
      }
      // …nor on a road of its own that does not stand, whatever Cloudflare reports of the hostname
      for (const record of ['ready', 'notready']) {
        for (const road of ['none', 'notready', 'other', 'unread', null, undefined]) {
          const l = line({ platform: true, adopted: true, record, road, keyless: true });
          expect([record, road, l.ok, /remove|prove --host|hostname status/.test(l.line)]).toEqual([record, road, false, false]);
          expect(l.line).toMatch(road === 'unread' ? /^NO-GO — book\.client-firm\.test is an ADOPTED host and the road of its own, the undo of its adoption, was not read \(the ! line above\)/ : /^NO-GO — book\.client-firm\.test is an ADOPTED host and the road of its own, the undo of its adoption, does not stand \(the ! line above\)/);
          expect(/ — Cloudflare reports its custom hostname active, so the platform serves the name, and there is no way back by DNS until that is put right\. /.test(l.line)).toBe(record === 'ready');
          expect(l.line).toMatch(road === 'unread' ? /\. Put the read right, then node scripts\/frontDoor\.js check --host book\.client-firm\.test\.$/ : /\. Put the domain mapping right \(.+\), then node scripts\/frontDoor\.js check --host book\.client-firm\.test\.$/);
        }
      }
      // its road standing, the rungs are the ones every client hostname has; and a row WITHOUT the mark is never judged by a road
      expect(line({ platform: true, adopted: true, record: 'ready', road: 'own', keyless: true }).line).toMatch(/^GO — .*prove --host/);
      expect(line({ platform: true, adopted: true, record: 'notready', road: 'own', keyless: true }).line).toMatch(/^GO — .*is not ready at Cloudflare/);
      expect(line({ platform: true, adopted: false, record: 'unread', road: null, keyless: true }).line).toMatch(/^GO — .*its custom hostname was not read/);
      expect(line({ platform: true, adopted: false, record: 'ready', road: 'none', keyless: true }).line).toMatch(/^GO — .*prove --host/);
      expect(line({ platform: true, record: 'notready', road: undefined, keyless: true })).toMatchObject({ ok: true });
      // the rungs before the host row are the same for every kind
      expect(FD.nextStep({ ...base, client: { platform: true, record: 'ready', keyless: true }, mode: 'off' }).line).toMatch(/runbook step 4/);
      expect(FD.nextStep({ ...base, client: { platform: true, record: 'ready', keyless: true }, secretSet: false }).line).toMatch(/secret --apply$/);
      // a pending row is not "no row yet"
      expect(FD.nextStep({ ...base, hosts: [{ hostname: CLIENT, role: 'public', status: 'pending' }], clientPending: true }).line).toMatch(/PENDING client hostname .*hostname status --host/);
      expect(FD.nextStep({ ...base, hosts: [{ hostname: CLIENT, role: 'public', status: 'pending' }] }).line).toMatch(/no hosts row for the host yet/);
    });
  });

  // ── prove: NO keyed request, ever ───────────────────────────────────────────
  describe('prove --host <a client hostname>: no request ever carries the session key', () => {
    const ENV = { FRONT_DOOR_CF_API_TOKEN: API_TOKEN, YC_SESSION_KEY: KEY };
    const prove = (o = {}) => run(['prove', '--host', CLIENT], { conn: clientConn(), env: ENV, ...o });
    const noKeyAnywhere = (r) => {
      expect(r.keyed).toEqual([]);
      expect(r.sent.some((q) => Object.keys(q.opts.headers || {}).some((h) => h.toLowerCase() === 'x-readonly-api-key'))).toBe(false);
      expect(r.reqs.some((q) => 'x-readonly-api-key' in q.headers)).toBe(false);
      expect(r.text).not.toContain(KEY);
    };

    test('GO: the platform, the record, the keyless question, the dead ends, /api/manage-config twice — and not one keyed request', async () => {
      seed();
      stub.app.on = landing({ deadUrl: 'https://client-firm.test/' });
      const r = await prove();
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe(`GO — every keyless proof passed through the client hostname ${CLIENT}; no request carried the session key. Next: Fred: open a booking link and a manage link on ${CLIENT} by hand (runbook, "A client's own hostname (Cloudflare for SaaS)")`);
      noKeyAnywhere(r);
      expect(through(r).map((q) => `${q.method} ${q.url}`)).toEqual([`GET ${FD.DIAG}`, ...FD.CLIENT_DEAD_ENDS.map((p) => 'GET ' + p), `GET ${FD.CLIENT_OPEN}`, `GET ${FD.CLIENT_OPEN}`]);
      expect(r.text).toMatch(/NO request of this run carries the session key/);
      expect(r.text).toMatch(/✓ Cloudflare reports the custom hostname active with an active certificate/);
      expect(r.text).toMatch(/✓ without a key \/api\/readonly\/front-door answers 401 \(the app's key gate, through Cloudflare\) over IPv4/);
      expect(r.text).toMatch(/✓ dead ends, as on a landing host: \/index\.html → 302; \/scripts\.js → 302; \/portal\/login\.html → 302 \(each no-store\)/);
      expect(r.text).toMatch(/✓ \/api\/manage-config answered 200 both times/);
      expect(r.text).toMatch(/✓ \/api\/manage-config twice: cf-cache-status ABSENT, ABSENT/);
      expect(r.reqs.every((q) => q.method === 'GET')).toBe(true);
      expect(stub.unmodelled).toEqual([]);
    });

    test('it names what it could NOT prove without a key, and where that is proven', async () => {
      seed();
      stub.app.on = landing();
      const r = await prove();
      expectOneVerdict(r, true);
      const not = r.lines.filter((l) => /NOT proven here/.test(l));
      expect(not).toHaveLength(2);
      expect(not[0]).toMatch(/each needs the session key, which never goes to a client hostname: the host the app derived for the request and the kind it gave it; the client address the app saw; a 20 MB upload, with a length and streamed; the path forms/);
      expect(not[1]).toMatch(/Cloudflare's cache stays out of the way of a file it caches by extension/);
      expect(r.text).toMatch(/those proofs are made WITH the key on a host whose zone is in our account — node scripts\/frontDoor\.js prove --host <an app host>/);
      expect(r.text).toMatch(/dead ends, as on a landing host: \/index\.html → 404; \/scripts\.js → 404; \/portal\/login\.html → 404/);
    });

    test('it needs NO session key: with none in the environment the run is the same GO', async () => {
      seed();
      stub.app.on = landing();
      const r = await prove({ env: { FRONT_DOOR_CF_API_TOKEN: API_TOKEN } });
      expectOneVerdict(r, true);
      noKeyAnywhere(r);
    });

    test.each([
      ['no API token', { env: { YC_SESSION_KEY: KEY } }, () => {}, /found no API token/],
      ['the platform zone\'s */* names another Worker', {}, () => { pz.routes[0].script = 'older-worker'; }, /the platform zone is not in order/],
      ['a more specific route of the platform zone names no Worker', {}, () => { pz.routes.push({ id: '2'.repeat(32), pattern: `*.${PZ}/*`, script: null }); }, /the platform zone is not in order/],
      ['the platform zone is pending', {}, () => { pz.status = 'pending'; }, /the platform zone is not in order/],
      ['the fallback origin is not active', {}, () => { pz.saas.fallback.status = 'initializing'; }, /the platform zone is not in order/],
      ['Cloudflare refuses the API token', {}, () => { pz.saas.auth = 403; }, /the platform zone is not in order/],
      ['Cloudflare has no custom hostname of that name', {}, () => { pz.saas.hostnames.splice(0); }, /Cloudflare has no custom hostname book\.client-firm\.test, and the row is active — node scripts\/frontDoor\.js hostname remove --host book\.client-firm\.test --apply/],
      ['Cloudflare has another custom hostname under the name', {}, () => { pz.saas.hostnames[0].id = '9'.repeat(8) + CF_ID.slice(8); }, /another custom hostname under the name .* hostname remove --host/],
      ['Cloudflare reports it moved', {}, () => { pz.saas.hostnames[0].status = 'moved'; }, /reports the custom hostname book\.client-firm\.test "moved", and the row is active .* hostname remove --host/],
      ['the certificate is not active', {}, () => { pz.saas.hostnames[0].ssl.status = 'pending_validation'; }, /is not ready at Cloudflare — status "active", ssl\.status "pending_validation"/],
      ['the hostname is not active', {}, () => { pz.saas.hostnames[0].status = 'pending'; }, /is not ready at Cloudflare — status "pending", ssl\.status "active"/],
    ])('NO-GO before the host is asked anything — %s; no keyed request', async (_n, o, bend, re) => {
      seed();
      stub.app.on = landing();
      bend();
      const r = await prove(o);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      expect(through(r)).toEqual([]);
      expect(r.sent.some((q) => new URL(q.url).host === CLIENT)).toBe(false);
      noKeyAnywhere(r);
    });

    test.each([
      ['a 404', { keyless: 404 }, /answered 404 without a key, not the app's 401/],
      ['a 200 (somebody\'s site)', { keyless: 200 }, /answered 200 without a key, not the app's 401/],
      ['a bare 401 with no cf-ray', { keyless: 'bare401' }, /answered 401 without a key but with no cf-ray header/],
      ['the app\'s own answer, not through Cloudflare', { keyless: 'nocf' }, /with no cf-ray header/],
    ])('NO-GO when the keyless question is answered by %s: nothing else is asked of the host; no keyed request', async (_n, over, re) => {
      seed();
      stub.app.on = landing(over);
      const r = await prove();
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      expect(r.verdicts[0]).toMatch(/no request of this run carries the session key\.$/);
      expect(through(r).map((q) => q.url)).toEqual([FD.DIAG]);
      noKeyAnywhere(r);
    });

    test('NO-GO when the host does not answer at all; no keyed request', async () => {
      seed();
      const wrap = (inner) => async (url, opts) => { if (new URL(url).host === CLIENT) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return inner(url, opts); };
      const r = await prove({ wrap });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/ended in ECONNRESET/);
      noKeyAnywhere(r);
    });

    test.each(['/index.html', '/scripts.js', '/portal/login.html'])('NO-GO when %s answers 200 — the app does not take the host for a landing host; no keyed request', async (open) => {
      seed();
      stub.app.on = landing({ open });
      const r = await prove();
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toBe(`NO-GO — 1 proof(s) failed through the client hostname ${CLIENT}: dead end ${open}. No request carried the session key.`);
      expect(r.text).toMatch(new RegExp(`✗ dead end ${open.replace(/[./]/g, '\\$&')}: answered 200 .*not a landing host's dead end`));
      noKeyAnywhere(r);
    });

    test('NO-GO when the dead ends are cacheable (not no-store), or a redirect that is not to an absolute URL; no keyed request', async () => {
      seed();
      stub.app.on = landing({ deadCache: 'public, max-age=60' });
      let r = await prove();
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/^NO-GO — 3 proof\(s\) failed through the client hostname/);
      expect(r.text).toMatch(/✗ dead end \/index\.html: answered 404 with Cache-Control "public, max-age=60"/);
      noKeyAnywhere(r);
      const wrap = (inner) => async (url, opts = {}) => {
        const a = await inner(url, opts);
        return opts.rawPath === '/scripts.js' ? { ...a, status: 302, headers: { ...a.headers, location: '/portal/' } } : a;
      };
      stub.app.on = landing();
      r = await prove({ wrap });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/1 proof\(s\) failed through the client hostname .*: dead end \/scripts\.js\./);
      noKeyAnywhere(r);
    });

    test.each([
      ['Cloudflare\'s cache answers /api/manage-config', { cache: 'HIT' }, /1 proof\(s\) failed through the client hostname book\.client-firm\.test: cache\. No request carried the session key\.$/],
    ])('NO-GO when %s; no keyed request', async (_n, over, re) => {
      seed();
      stub.app.on = landing(over);
      const r = await prove();
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      expect(r.text).toMatch(/✗ cache: \/api\/manage-config twice: cf-cache-status HIT, HIT/);
      noKeyAnywhere(r);
    });

    test('NO-GO when /api/manage-config is not 200 (the landing allowlist does not serve it); no keyed request', async () => {
      seed();
      stub.app.on = landing();
      const wrap = (inner) => async (url, opts = {}) => {
        const a = await inner(url, opts);
        return new URL(url).host === CLIENT && new URL(url).pathname === FD.CLIENT_OPEN ? { ...a, status: 404 } : a;
      };
      const r = await prove({ wrap });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/failed through the client hostname .*: manage-config\./);
      noKeyAnywhere(r);
    });

    test.each([['pending'], ['off']])('a client hostname whose row is %s is proved by nothing: NO-GO, nothing sent to the host, no keyed request', async (status) => {
      seed();
      stub.app.on = landing();
      const r = await prove({ conn: clientConn(status) });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(new RegExp(`is a client hostname whose row is ${status}, not active .* Nothing was sent$`));
      expect(through(r)).toEqual([]);
      noKeyAnywhere(r);
    });

    test('the kind comes from the row: the same name WITHOUT a custom hostname id is a path-routed public host and gets the keyed variant\'s refusals, not this one', async () => {
      seed();
      stub.app.on = landing();
      const r = await prove({ conn: { hosts: [{ hostname: CLIENT, role: 'public', brand_id: 7 }], client: {} } });
      expectOneVerdict(r, false);
      expect(r.text).not.toMatch(/is a CLIENT hostname/);
      expect(r.keyed).toEqual([]);
    });

    test('the keyed sender refuses a client hostname OUTRIGHT — any URL, any path, any family, even with every family "passed"', async () => {
      const calls = [];
      const ctx = { req: async (url, opts) => { calls.push({ url, opts }); return { status: 200, headers: {}, body: Buffer.from('{}') }; } };
      for (const pub of [{ what: 'client' }, { what: 'client', origin: `https://${CLIENT}`, families: [4, 6] }, { what: 'client', origin: 'https://elsewhere.test', families: [4, 6] }]) {
        const send = FD.keyedSender(ctx, KEY, pub);
        for (const [url, opts] of [[`https://${CLIENT}${FD.DIAG}`, { family: 4 }], [`https://${CLIENT}${FD.DIAG}`, { family: 6 }], [`https://${CLIENT}/`, {}], [APP + FD.DIAG, { family: 4 }], [`https://${CLIENT}/x`, { rawPath: FD.DIAG, family: 4 }]]) {
          await expect(send(url, opts)).rejects.toThrow(/refused to send the session key in a run that proves a client hostname/);
        }
      }
      expect(calls).toEqual([]);
      // the same sender, told the host is an app host, sends: the refusal above is the kind's, not a broken sender
      await FD.keyedSender(ctx, KEY, { what: 'app', origin: `https://${CLIENT}`, families: [4] })(`https://${CLIENT}${FD.DIAG}`, { family: 4 });
      expect(calls).toHaveLength(1);
      expect(calls[0].opts.headers['x-readonly-api-key']).toBe(KEY);
    });

    test('the source: the client variant is entered before the session key is read, and holds no way to send one', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'frontDoor.js'), 'utf8');
      const at = src.indexOf('\nasync function stageProveClient(');
      const end = src.indexOf('\nasync function stageProve(');
      expect(at).toBeGreaterThan(0);
      expect(end).toBeGreaterThan(at);
      const body = src.slice(at, end);
      expect(body).not.toMatch(/keyedSender|sessionKey\(|x-readonly-api-key|\bdiag\(|uploadProof|headers\s*:/);
      // the only mention of the key variable is the line that masks it
      expect(body.match(/YC_SESSION_KEY/g)).toHaveLength(1);
      expect(body).toMatch(/ctx\.masker\.add\(String\(ctx\.env\.YC_SESSION_KEY \|\| ''\)\.trim\(\), \{ label: 'session key' \}\);/);
      const main = src.slice(end, src.indexOf('\n}\n', end));
      const enter = main.indexOf("if (kind === 'client') return stageProveClient(ctx, host, via, { redirect: redirect === true, primary });");
      const readsKey = main.indexOf('sessionKey(ctx)');
      expect(enter).toBeGreaterThan(0);
      expect(readsKey).toBeGreaterThan(enter);
      expect(main.slice(0, enter)).not.toMatch(/keyedSender|sessionKey\(/);
    });
  });

  // ── the stand-in for a landing host is the app's own dead end ───────────────
  // ── S5e: the firm as the first tenant — adoption, an apex, TXT validation ───
  describe('S5e: a host the app already serves, attached as it stands (--adopt), an apex (--apex), TXT validation (--dcv)', () => {
    describe('the arguments', () => {
      test('--adopt, --apex and --dcv are hostname add\'s; release is the fourth action; --account is zone\'s', () => {
        expect(FD.parseArgs(['hostname', 'add', '--host', CLIENT])).toMatchObject({ adopt: false, apex: false, dcv: null, account: null });
        expect(FD.parseArgs(['hostname', 'add', '--host', CLIENT, '--adopt', '--apex', '--dcv', 'txt', '--apply'])).toMatchObject({ action: 'add', adopt: true, apex: true, dcv: 'txt', brand: null, apply: true });
        expect(FD.parseArgs(['hostname', 'add', '--host', CLIENT, '--dcv', 'http', '--brand', '7'])).toMatchObject({ dcv: 'http', brand: 7, adopt: false });
        expect(FD.parseArgs(['hostname', 'add', '--host', 'client-firm.test', '--apex'])).toMatchObject({ apex: true, host: 'client-firm.test' });
        expect(FD.parseArgs(['hostname', 'release', '--host', CLIENT])).toMatchObject({ stage: 'hostname', action: 'release', apply: false });
        expect(FD.parseArgs(['zone', '--export', 'x.json', '--account', 'other'])).toMatchObject({ stage: 'zone', account: 'other' });
        expect(FD.parseArgs(['zone', '--export', 'x.json', '--account', 'platform'])).toMatchObject({ account: 'platform' });
        expect(FD.parseArgs(['zone', '--export', 'x.json']).account).toBe(null);
        expect([...FD.DCV_METHODS]).toEqual(['http', 'txt']);
      });
      test.each([
        ['--adopt with --brand', ['hostname', 'add', '--host', CLIENT, '--adopt', '--brand', '7'], /--adopt takes no --brand: it attaches an existing row as it stands, and the row says whose host it is/],
        ['--adopt on status', ['hostname', 'status', '--host', CLIENT, '--adopt'], /--adopt, --apex and --dcv belong to hostname add/],
        ['--apex on remove', ['hostname', 'remove', '--host', CLIENT, '--apex'], /belong to hostname add/],
        ['--dcv on release', ['hostname', 'release', '--host', CLIENT, '--dcv', 'txt'], /belong to hostname add/],
        ['--adopt on check', ['check', '--host', CLIENT, '--adopt'], /belong to hostname add/],
        ['--apex on host', ['host', '--host', CLIENT, '--apex'], /belong to hostname add/],
        ['--dcv with a method that is neither', ['hostname', 'add', '--host', CLIENT, '--dcv', 'email'], /--dcv is how the certificate is validated: http \| txt \(http is the default\)/],
        ['--dcv with no value', ['hostname', 'add', '--host', CLIENT, '--dcv', '--apply'], /--dcv needs a value/],
        ['--brand on release', ['hostname', 'release', '--host', CLIENT, '--brand', '7'], /--brand goes with hostname add/],
        ['release with no --host', ['hostname', 'release'], /hostname needs --host/],
        ['--account on check', ['check', '--account', 'other'], /--account belongs to zone/],
        ['--account on hostname', ['hostname', 'add', '--host', CLIENT, '--account', 'other'], /--account belongs to zone/],
        ['--account with another word', ['zone', '--export', 'x.json', '--account', 'firm'], /--account is platform \| other/],
      ])('refused: %s', (_n, argv, re) => {
        expect(() => FD.parseArgs(argv)).toThrow(re);
      });
    });

    describe('which names: an apex only when the caller says --apex', () => {
      const zones = { platformZone: PZ, zone: 'example-platform.test' };
      test('without it the refusal stays and names the flag and its condition; with it the label count is not judged — the zones of ours still are', () => {
        expect(L.clientHostnameRefusal('client-firm.test', zones)).toMatch(/fewer than three labels .*The one exception is an apex whose zone is hosted AT Cloudflare \(a CNAME at the apex is flattened there\): add --apex, and the stage goes on only when the name's public NS records all end in \.ns\.cloudflare\.com$/);
        expect(L.clientHostnameRefusal('client-firm.test', { ...zones, apex: false })).toMatch(/fewer than three labels/);
        expect(L.clientHostnameRefusal('client-firm.test', { ...zones, apex: true })).toBe(null);
        expect(L.clientHostnameRefusal(CLIENT, { ...zones, apex: true })).toBe(null);
        expect(L.clientHostnameRefusal(PZ, { ...zones, apex: true })).toMatch(/the platform zone or a name under it/);
        expect(L.clientHostnameRefusal('example-platform.test', { ...zones, apex: true })).toMatch(/under FRONT_DOOR_APP_ZONE/);
        expect(L.clientHostnameRefusal('Client-Firm.test', { ...zones, apex: true })).toMatch(/not a lower-case DNS host name/);
      });
    });

    describe('the certificate\'s TXT validation records, as the stages read them', () => {
      const rec = (ssl) => ({ id: CF_ID, hostname: CLIENT, status: 'pending', ssl });
      const V = 'ca3-' + 'a1B2'.repeat(8);
      test('method and records: name lower-cased and without its dot, value whole, status kept', () => {
        const s = L.customHostnameState(rec({ status: 'pending_validation', method: 'txt', validation_records: [{ status: 'pending', txt_name: '_acme-challenge.Book.Client-Firm.test.', txt_value: ` ${V} ` }] }));
        expect(s.method).toBe('txt');
        expect(s.txt).toEqual([{ name: `_acme-challenge.${CLIENT}`, value: V, status: 'pending' }]);
        expect(s.ready).toBe(false);
      });
      test('a record without a name or a value as plain DNS text is dropped, a repeat is shown once, and no list is no records', () => {
        const bad = [null, 'x', {}, { txt_name: 7, txt_value: V }, { txt_name: '_acme-challenge.' + CLIENT }, { txt_name: '_acme-challenge.' + CLIENT, txt_value: 'short' },
          { txt_name: '_acme-challenge.' + CLIENT, txt_value: V + ' two words' }, { txt_name: 'not a name', txt_value: V }, { txt_name: '_acme-challenge.' + CLIENT, txt_value: V + '\n<script>' }];
        expect(L.customHostnameState(rec({ status: 'pending_validation', method: 'txt', validation_records: bad })).txt).toEqual([]);
        const twice = [{ txt_name: '_acme-challenge.' + CLIENT, txt_value: V }, { txt_name: '_acme-challenge.' + CLIENT, txt_value: V, status: 'pending' }, { txt_name: '_acme-challenge.' + CLIENT, txt_value: V + 'x' }];
        expect(L.customHostnameState(rec({ status: 'pending_validation', validation_records: twice })).txt).toEqual([{ name: `_acme-challenge.${CLIENT}`, value: V, status: null }, { name: `_acme-challenge.${CLIENT}`, value: V + 'x', status: null }]);
        for (const ssl of [{ status: 'initializing' }, { status: 'x', validation_records: 'nope' }, undefined]) expect(L.customHostnameState(rec(ssl))).toMatchObject({ txt: [], method: null });
        expect(L.customHostnameState(rec({ status: 'active', method: 7 })).method).toBe(null);
      });
    });

    describe('a road of its own: what tells an adopted host from a client hostname born pending (directRoad)', () => {
      const ctxOf = (m) => ({ stub: false, env: {}, domainMapping: async (host) => { ctxOf.asked.push(host); return m; } });
      beforeEach(() => { ctxOf.asked = []; });
      test.each([
        ['gcloud finds none', { missing: true }, 'none', /gcloud finds no Cloud Run domain mapping of book\.client-firm\.test: the platform is the name's only road to the app/],
        ['the read failed', { exists: false, error: 'gcloud: exit 1 — no account' }, 'unread', /whether book\.client-firm\.test has a Cloud Run domain mapping was not read \(gcloud: exit 1 — no account\)/],
        ['the read was skipped', { skipped: 'no gcloud' }, 'unread', /was not read \(no gcloud\)/],
        ['an answer with nothing in it', {}, 'unread', /was not read \(no answer\)/],
        ['it names another service', { exists: true, ready: true, cert: true, route: 'other-svc' }, 'other', /names "other-svc", not svpcac/],
        ['it names no service', { exists: true, ready: true, cert: true, route: null }, 'other', /names no service, not svpcac/],
        ['Ready is not True', { exists: true, ready: false, cert: true, route: 'svpcac' }, 'notready', /exists but is not ready \(Ready not True, CertificateProvisioned True\)/],
        ['the certificate is not provisioned', { exists: true, ready: true, cert: false, route: 'svpcac' }, 'notready', /\(Ready True, CertificateProvisioned not True\)/],
        ['the service\'s own, Ready, its certificate provisioned', { exists: true, ready: true, cert: true, route: 'svpcac' }, 'own', /has a Cloud Run domain mapping of svpcac, Ready, its certificate provisioned/],
      ])('%s → %j', async (_n, m, road, re) => {
        const r = await FD.directRoad(ctxOf(m), CLIENT);
        expect(r.road).toBe(road);
        expect(r.text).toMatch(re);
        expect(ctxOf.asked).toEqual([CLIENT]);
      });
      test('only "own" is own: every other answer is one of four values that permit less', async () => {
        const seen = new Set();
        for (const m of [{ missing: true }, {}, { exists: true, route: 'x' }, { exists: true, route: 'svpcac' }, { exists: true, route: 'svpcac', ready: true, cert: true }]) seen.add((await FD.directRoad(ctxOf(m), CLIENT)).road);
        expect([...seen].sort()).toEqual(['none', 'notready', 'other', 'own', 'unread']);
      });
      test('a rehearsal asks gcloud nothing: FRONT_DOOR_STUB_DOMAIN_MAPPINGS lists the names that have one, by equality', async () => {
        const ctx = { stub: true, env: { FRONT_DOOR_STUB_DOMAIN_MAPPINGS: ` www.firm.test , ${CLIENT}` }, domainMapping: async () => { throw new Error('gcloud was asked in a rehearsal'); } };
        expect((await FD.directRoad(ctx, CLIENT)).road).toBe('own');
        expect((await FD.directRoad(ctx, 'www.firm.test')).road).toBe('own');
        expect((await FD.directRoad(ctx, 'x.' + CLIENT)).road).toBe('none');
        expect((await FD.directRoad({ ...ctx, env: {} }, CLIENT)).road).toBe('none');
      });
      test('a rehearsal\'s DNS is a table of its own (FRONT_DOOR_STUB_DNS): a name it does not hold has no records — never a real resolver', async () => {
        const ask = FD.stubDns({ FRONT_DOOR_STUB_DNS: JSON.stringify({ 'NS firm.test': ['ada.ns.cloudflare.com'], 'A firm.test': 'not a list' }) });
        expect(await ask(null, 'firm.test', 'NS')).toEqual(['ada.ns.cloudflare.com']);
        await expect(ask(null, 'firm.test', 'A')).rejects.toMatchObject({ code: 'ENODATA' });
        await expect(ask(null, 'other.test', 'NS')).rejects.toMatchObject({ code: 'ENODATA' });
        await expect(FD.stubDns({ FRONT_DOOR_STUB_DNS: '{not json' })(null, 'firm.test', 'NS')).rejects.toMatchObject({ code: 'ENODATA' });
        await expect(FD.stubDns({})(null, 'firm.test', 'NS')).rejects.toMatchObject({ code: 'ENODATA' });
      });
    });

    // ── check and prove BEFORE the tenant's DNS change: attached, not pointed ──
    describe('check and prove of an ADOPTED host (the row carries cf_adopted_at) before its DNS change: "attached, the tenant\'s DNS not pointed" — not proven, and never a GO', () => {
      // Cloudflare holds the hostname and does not serve it; the name itself is answered by the app on its own road
      const attached = (ssl = 'pending_validation') => { seed({ status: 'pending', ssl: { id: 's', status: ssl, method: 'txt', type: 'dv' } }); stub.app.on = { ...landing(), landing: false, direct: true }; };
      const adoptedConn = (more = {}) => clientConn('active', { adopted: [CLIENT], ...more });
      const mappingCalls = (r) => r.f.calls.filter((c) => /^gcloud beta run domain-mappings/.test(c.line));
      // the three ways Cloudflare can stop holding the hostname as ours
      const GONE = [
        ['Cloudflare has none of that name', () => {}],
        ['Cloudflare reports it moved', () => { seed({ status: 'moved' }); }],
        ['Cloudflare holds ANOTHER id under the name', () => { seed({ id: '9'.repeat(8) + CF_ID.slice(8) }); }],
      ];

      test.each([['pending_validation', 'NOT READY \\(ssl\\.status "pending_validation"\\)'], ['active', 'READY \\(ssl\\.status "active"\\)']])('check, the certificate %s: a NO-GO that says "nothing proven yet, and nothing wrong", ATTACHED, and names hostname status — never the word GO first, never prove, never a ✗', async (ssl, cert) => {
        attached(ssl);
        const r = await run(['check', '--host', CLIENT], { conn: adoptedConn(), mapping: 'own' });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toBe(`NO-GO — nothing proven yet, and nothing wrong: mode accept, ${CLIENT} is an ADOPTED host, ATTACHED at Cloudflare as a custom hostname, and the tenant's DNS is not pointed at the platform yet — nothing about it is proven through the Worker. Next: node scripts/frontDoor.js hostname status --host ${CLIENT} (the certificate, and when the tenant's record may change).`);
        expect(r.text).toMatch(new RegExp(`! custom hostname book\\.client-firm\\.test\\s+ATTACHED, the tenant's DNS not yet pointed at the platform: status "pending" \\(id ${CF_ID}\\); the certificate is ${cert}\\. Not a fault — an adopted host is served on its own road until its record changes`));
        expect(r.text).toMatch(/✓ the road of its own of book\.client-firm\.test \(an ADOPTED host\)\s+book\.client-firm\.test has a Cloud Run domain mapping of svpcac, Ready, its certificate provisioned — .* hostname release is the undo/);
        expect(r.text).toMatch(/https:\/\/book\.client-firm\.test\/api\/readonly\/front-door\s+.* — as expected while the tenant's DNS is not pointed at the platform: the name's own road answered/);
        expect(r.verdicts[0]).not.toMatch(/prove --host|remove/);
        expect(r.lines.filter((l) => l.startsWith('  ✗ '))).toEqual([]);
        expect(r.keyed).toEqual([]);
        expect(r.reqs.every((q) => q.method === 'GET')).toBe(true);
      });

      test.each([
        ['none', /! the road of its own of book\.client-firm\.test \(an ADOPTED host\)\s+gcloud finds no Cloud Run domain mapping of book\.client-firm\.test.* — the undo of the adoption does not stand: node scripts\/frontDoor\.js hostname release refuses until it does, and the row is never switched off/, /meanwhile does not stand/],
        ['unread', /! the road of its own of book\.client-firm\.test \(an ADOPTED host\)\s+whether book\.client-firm\.test has a Cloud Run domain mapping was not read \(.*\) — the undo of the adoption does not stand, or was not read/, /meanwhile was not read/],
        ['notready', /! the road of its own of book\.client-firm\.test \(an ADOPTED host\)\s+the Cloud Run domain mapping of book\.client-firm\.test exists but is not ready/, /meanwhile does not stand/],
        ['other', /! the road of its own of book\.client-firm\.test \(an ADOPTED host\)\s+the Cloud Run domain mapping of book\.client-firm\.test names "another-service", not svpcac/, /meanwhile does not stand/],
      ])('the mark decides, not the road: an adopted row whose mapping is "%s" is STILL "attached" — and the missing road is the NO-GO, which never names remove', async (mapping, re, said) => {
        attached();
        const r = await run(['check', '--host', CLIENT], { conn: adoptedConn(), mapping });
        expectOneVerdict(r, false);
        expect(r.text).toMatch(re);
        expect(r.text).toMatch(/! custom hostname book\.client-firm\.test\s+ATTACHED, /);
        expect(r.verdicts[0]).toMatch(said);
        expect(r.verdicts[0]).toMatch(/Next: node scripts\/frontDoor\.js hostname status --host book\.client-firm\.test\.$/);
        expect(r.verdicts[0]).not.toMatch(/nothing wrong|prove --host/);
        expect(r.text).not.toMatch(/hostname remove/);
      });

      // Cloudflare reports the hostname ACTIVE — the platform serves the name — and the undo of the adoption does not stand
      test.each([['none', /does not stand/], ['notready', /does not stand/], ['other', /does not stand/], ['unread', /was not read/]])('check of an ADOPTED row in service at Cloudflare whose own road reads "%s": a NO-GO naming the cause — never GO, never prove, never remove', async (mapping, said) => {
        seed();
        stub.app.on = landing();
        const r = await run(['check', '--host', CLIENT], { conn: adoptedConn(), mapping });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(/^NO-GO — book\.client-firm\.test is an ADOPTED host and the road of its own, the undo of its adoption, /);
        expect(r.verdicts[0]).toMatch(said);
        expect(r.verdicts[0]).toMatch(/Cloudflare reports its custom hostname active, so the platform serves the name/);
        expect(r.text).toMatch(/✓ custom hostname book\.client-firm\.test\s+status "active", ssl\.status "active"/);
        expect(r.text).not.toMatch(/hostname remove|prove --host/);
        expect(r.reqs.every((q) => q.method === 'GET')).toBe(true);
      });
      test('…and with its road standing the same row is the GO that names prove', async () => {
        seed();
        stub.app.on = landing();
        const r = await run(['check', '--host', CLIENT], { conn: adoptedConn(), mapping: 'own' });
        expectOneVerdict(r, true);
        expect(r.verdicts[0]).toMatch(/prove --host book\.client-firm\.test$/);
      });
      test('check of an ADOPTED row whose custom hostname Cloudflare does not answer for: a NO-GO that says it was not read — its road standing all the same', async () => {
        seed();
        stub.app.on = landing();
        const wrap = (inner) => async (url, opts = {}) => { if (url.includes(`custom_hostnames?hostname=${CLIENT}`)) throw new Error('no answer within 20 s'); return inner(url, opts); };
        const r = await run(['check', '--host', CLIENT], { conn: adoptedConn(), mapping: 'own', wrap });
        expectOneVerdict(r, false);
        expect(r.text).toMatch(/! custom hostname book\.client-firm\.test\s+unread \(/);
        expect(r.verdicts[0]).toBe(`NO-GO — ${CLIENT} is an ADOPTED host and its custom hostname was not read at Cloudflare (the ! line above) — whether the platform serves the name is not shown. Put the read right, then node scripts/frontDoor.js check --host ${CLIENT}.`);
        // the same unread answer for a row WITHOUT the mark stays the rung it was
        const plain = await run(['check', '--host', CLIENT], { conn: clientConn(), wrap });
        expect(plain.verdicts[0]).toMatch(/^GO — .*its custom hostname was not read \(the ! line above\)/);
      });

      test.each(['own', 'none', 'unread'])('the SAME Cloudflare state on a row WITHOUT the mark (the mapping "%s") is a client hostname that is not ready: no "attached", and gcloud is not asked about its road at all', async (mapping) => {
        attached();
        const r = await run(['check', '--host', CLIENT], { conn: clientConn(), mapping });
        expectOneVerdict(r, true);
        expect(r.text).not.toMatch(/ATTACHED|road of its own|ADOPTED/);
        expect(mappingCalls(r)).toEqual([]);
        expect(r.text).toMatch(/! custom hostname book\.client-firm\.test\s+status "pending", ssl\.status "pending_validation" — not both active/);
        expect(r.verdicts[0]).toMatch(/is not ready at Cloudflare — both statuses must read active \(the ! line above\)\. Next: node scripts\/frontDoor\.js hostname status --host book\.client-firm\.test$/);
      });

      describe.each(GONE)('%s', (_n, arrange) => {
        test.each(['own', 'none', 'unread', 'other'])('check of an ADOPTED row (its mapping "%s"): NO-GO naming release — and never remove, on any line', async (mapping) => {
          arrange();
          stub.app.on = landing();
          const r = await run(['check', '--host', CLIENT], { conn: adoptedConn(), mapping });
          expectOneVerdict(r, false);
          expect(r.verdicts[0]).toMatch(new RegExp(`^NO-GO — ${CLIENT.replace(/\./g, '\\.')} is an active client hostname and Cloudflare no longer has its custom hostname as ours \\(the ✗ line above\\) — it is an ADOPTED host, so its row stays active: node scripts/frontDoor\\.js hostname release --host ${CLIENT.replace(/\./g, '\\.')} --apply deletes the custom hostname and clears the id and the adoption mark \\(the undo of the adoption\\)\\.$`));
          expect(r.text).not.toContain('remove');
        });
        test('check of a row WITHOUT the mark: NO-GO naming remove --apply — whatever gcloud would say of a mapping (it is not asked)', async () => {
          arrange();
          stub.app.on = landing();
          const r = await run(['check', '--host', CLIENT], { conn: clientConn(), mapping: 'own' });
          expectOneVerdict(r, false);
          expect(r.verdicts[0]).toBe(`NO-GO — ${CLIENT} is an active client hostname and Cloudflare no longer has its custom hostname as ours (the ✗ line above) — node scripts/frontDoor.js hostname remove --host ${CLIENT} --apply.`);
          expect(r.text).not.toMatch(/hostname release/);
          expect(mappingCalls(r)).toEqual([]);
        });
        test('prove of an ADOPTED row: NO-GO naming release, never remove; the name is asked nothing', async () => {
          arrange();
          const r = await run(['prove', '--host', CLIENT], { conn: adoptedConn(), env: { FRONT_DOOR_CF_API_TOKEN: API_TOKEN, YC_SESSION_KEY: KEY }, mapping: 'none' });
          expectOneVerdict(r, false);
          expect(r.verdicts[0]).toMatch(/, and the row is active — it is an ADOPTED host, so its row stays active: node scripts\/frontDoor\.js hostname release --host book\.client-firm\.test --apply /);
          expect(r.text).not.toContain('remove');
          expect(through(r)).toEqual([]);
          expect(r.keyed).toEqual([]);
        });
        test('prove of a row WITHOUT the mark: NO-GO naming remove --apply', async () => {
          arrange();
          const r = await run(['prove', '--host', CLIENT], { conn: clientConn(), env: { FRONT_DOOR_CF_API_TOKEN: API_TOKEN, YC_SESSION_KEY: KEY }, mapping: 'own' });
          expectOneVerdict(r, false);
          expect(r.verdicts[0]).toMatch(/, and the row is active — node scripts\/frontDoor\.js hostname remove --host book\.client-firm\.test --apply\. Nothing was asked of book\.client-firm\.test\.$/);
          expect(through(r)).toEqual([]);
        });
      });

      test('prove: NO-GO that says "nothing to prove yet, and nothing wrong" — the name is asked NOTHING, and no request carries the key', async () => {
        attached('active');
        const r = await run(['prove', '--host', CLIENT], { conn: adoptedConn(), env: { FRONT_DOOR_CF_API_TOKEN: API_TOKEN, YC_SESSION_KEY: KEY }, mapping: 'own' });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toBe(`NO-GO — nothing to prove yet, and nothing wrong: ${CLIENT} is an ADOPTED host, ATTACHED at Cloudflare, and the tenant's DNS is not pointed at the platform (status "pending"; the certificate is READY (ssl.status "active")) — the app serves the name on its own road, which this stage does not ask. After the tenant's DNS change: node scripts/frontDoor.js hostname status --host ${CLIENT}, then this stage. Nothing was asked of ${CLIENT}.`);
        expect(through(r)).toEqual([]);
        expect(r.keyed).toEqual([]);
        expect(r.reqs.some((q) => 'x-readonly-api-key' in q.headers)).toBe(false);
        expect(r.text).not.toContain(KEY);
      });

      test('prove, the same state on a row WITHOUT the mark: the not-ready NO-GO, whatever its mapping', async () => {
        attached();
        const r = await run(['prove', '--host', CLIENT], { conn: clientConn(), mapping: 'own' });
        expect(r.verdicts[0]).toMatch(/^NO-GO — the custom hostname book\.client-firm\.test is not ready at Cloudflare — status "pending", ssl\.status "pending_validation"; both must read active/);
        expect(through(r)).toEqual([]);
      });

      // ── the table before scripts/hostsS5eAdoptedAt.js: the id column is there, the mark is not ──
      describe('a hosts table that has no cf_adopted_at yet', () => {
        const NO_MARK = /hosts has no column `cf_adopted_at` — the migration that marks an adopted host has not run on this database: node scripts\/hostsS5eAdoptedAt\.js \(a read-only CHECK\), then node scripts\/hostsS5eAdoptedAt\.js --apply\. Until it has, no stage reads or writes a client hostname's row: whether a row is an adopted host is not something to guess/;
        const before = (more = {}) => clientConn('active', { mark: false, ...more });
        test.each([
          ['add', ['hostname', 'add', '--host', CLIENT]], ['add --apply', ['hostname', 'add', '--host', CLIENT, '--apply']],
          ['add --adopt --apply', ['hostname', 'add', '--host', CLIENT, '--adopt', '--apply']],
          ['status', ['hostname', 'status', '--host', CLIENT]], ['status --apply', ['hostname', 'status', '--host', CLIENT, '--apply']],
          ['remove', ['hostname', 'remove', '--host', CLIENT]], ['remove --apply', ['hostname', 'remove', '--host', CLIENT, '--apply']],
          ['release', ['hostname', 'release', '--host', CLIENT]], ['release --apply', ['hostname', 'release', '--host', CLIENT, '--apply']],
        ])('hostname %s: NO-GO naming the migration command — never the engine\'s "Unknown column", never a judgement from the road; nothing sent, no child asked about a mapping', async (_n, argv) => {
          seed();
          const r = await run(argv, { conn: before(), mapping: 'own' });
          expectOneVerdict(r, false);
          expect(r.verdicts[0]).toMatch(NO_MARK);
          expect(r.verdicts[0]).toMatch(/^NO-GO — hosts has no column `cf_adopted_at` — .*\. Nothing was written$/);
          expect(r.text).not.toMatch(/Unknown column|ER_BAD_FIELD|hostname remove --host|hostname release --host/);
          expect(r.sent).toEqual([]);
          expect(mappingCalls(r)).toEqual([]);
          expect(r.conn.calls.some((q) => /^(UPDATE|INSERT|DELETE)/i.test(q))).toBe(false);
        });
        test('check --host <the client hostname>: a ✗ and a NO-GO naming the migration; no way out is named, and the name is not judged', async () => {
          seed();
          stub.app.on = landing();
          const r = await run(['check', '--host', CLIENT], { conn: before(), mapping: 'own' });
          expectOneVerdict(r, false);
          expect(r.verdicts[0]).toMatch(NO_MARK);
          expect(r.verdicts[0]).toMatch(/^NO-GO — book\.client-firm\.test is a client hostname, and hosts has no column .* Nothing about its row was judged\.$/);
          expect(r.text).toMatch(/✗ custom hostname book\.client-firm\.test\s+hosts has no column `cf_adopted_at`/);
          expect(r.text).not.toMatch(/Unknown column|hostname remove --host|hostname release --host|prove --host/);
          expect(saasReqs(r)).toEqual([]);
          expect(mappingCalls(r)).toEqual([]);
        });
        test('prove --host <the client hostname>: NO-GO naming the migration; nothing is asked of the name and nothing carries the key', async () => {
          seed();
          const r = await run(['prove', '--host', CLIENT], { conn: before(), env: { FRONT_DOOR_CF_API_TOKEN: API_TOKEN, YC_SESSION_KEY: KEY }, mapping: 'own' });
          expectOneVerdict(r, false);
          expect(r.verdicts[0]).toMatch(NO_MARK);
          expect(r.text).not.toMatch(/Unknown column/);
          expect(through(r)).toEqual([]);
          expect(r.keyed).toEqual([]);
        });
        test('the list of client hostnames is still read (the mark shown as not known), and a host that is NOT a client hostname is judged as before', async () => {
          const ids = await L.clientHostIds(fakeConn(before()));
          expect([...ids]).toEqual([[CLIENT, { cf: CF_ID, status: 'active', adopted: null }]]);
          const withMark = await L.clientHostIds(fakeConn(clientConn('active', { adopted: [CLIENT] })));
          expect(withMark.get(CLIENT).adopted).toBe(true);
          expect((await L.clientHostIds(fakeConn(clientConn()))).get(CLIENT).adopted).toBe(false);
          // an app host of the same database: check runs to a verdict that says nothing of the migration
          const r = await run(['check', '--host', 'firm.example-platform.test'], { conn: before() });
          expect(r.verdicts).toHaveLength(1);
          expect(r.text).not.toMatch(/cf_adopted_at|hostsS5eAdoptedAt|Unknown column/);
          expect(r.text).toMatch(/client hostnames \(rows with a custom hostname id\)\s+book\.client-firm\.test \[active\]/);
        });
      });
    });

    // ── AFTER the DNS change: client-row proofs; a redirecting row is asked by POST ──
    describe('after the DNS change, a row that redirects to its primary (an adopted www): every question without a key, the first by POST', () => {
      const MAIN = 'main.client-firm.test';
      const redirecting = () => ({ hosts: [{ hostname: 'firm.example-platform.test' }, { hostname: MAIN, role: 'public', brand_id: 7, is_primary: 1 }, { hostname: CLIENT, role: 'public', brand_id: 7, redirect_to_primary: 1 }], client: { [CLIENT]: CF_ID } });
      const ENV = { FRONT_DOOR_CF_API_TOKEN: API_TOKEN, YC_SESSION_KEY: KEY };

      test('prove: the keyless question is a POST, every GET is the 302 to the primary, and NOT ONE request carries the session key — counted on both records', async () => {
        seed();
        stub.app.on = landing({ canonical: MAIN });
        const r = await run(['prove', '--host', CLIENT], { conn: redirecting(), env: ENV, mapping: 'own' });
        expectOneVerdict(r, true);
        expect(r.verdicts[0]).toBe(`GO — every keyless proof passed through the client hostname ${CLIENT}, a host that redirects to its primary ${MAIN}; no request carried the session key. Next: node scripts/frontDoor.js prove --host ${MAIN}`);
        expect(through(r).map((q) => `${q.method} ${q.url}`)).toEqual([`POST ${FD.DIAG}`, ...FD.CLIENT_DEAD_ENDS.map((p) => 'GET ' + p), `GET ${FD.CLIENT_OPEN}`]);
        expect(through(r).length).toBe(5);
        expect(r.keyed).toEqual([]);
        expect(r.reqs.some((q) => 'x-readonly-api-key' in q.headers)).toBe(false);
        expect(r.sent.some((q) => Object.keys(q.opts.headers || {}).some((h) => h.toLowerCase() === 'x-readonly-api-key'))).toBe(false);
        expect(r.text).not.toContain(KEY);
        expect(r.text).toMatch(/✓ without a key \/api\/readonly\/front-door answers 401 to a POST \(the app's key gate, through Cloudflare\) over IPv4/);
        expect(r.text).toMatch(/✓ every GET asked is a 302 to the same path on the primary main\.client-firm\.test, no-store, passed on unfollowed: \/index\.html {2}\/scripts\.js {2}\/portal\/login\.html {2}\/api\/manage-config/);
        expect(r.text).toMatch(/NOT proven here — each needs the session key, which never goes to a client hostname/);
        expect(stub.unmodelled).toEqual([]);
      });

      test.each([
        ['the app does not redirect (it answers the landing host\'s own pages)', () => landing(), /redirect \/index\.html: answered 404 .*not a 302 to https:\/\/main\.client-firm\.test\/index\.html with no-store/],
        ['the redirect goes to another host', () => landing({ canonical: 'evil.test' }), /redirect \/index\.html: answered 302 to https:\/\/evil\.test\/index\.html .* not a 302 to https:\/\/main\.client-firm\.test\/index\.html/],
      ])('prove fails when %s: NO-GO, and still no keyed request', async (_n, on, re) => {
        seed();
        stub.app.on = on();
        const r = await run(['prove', '--host', CLIENT], { conn: redirecting(), env: ENV, mapping: 'own' });
        expectOneVerdict(r, false);
        expect(r.text).toMatch(re);
        expect(r.keyed).toEqual([]);
      });

      test('the keyed sender still refuses a client hostname — by POST too, over a family that passed: the invariant is the sender\'s, not the stage\'s; no request leaves', async () => {
        const left = [];
        const ctx = { req: async (...a) => { left.push(a); return { status: 200, headers: {}, body: Buffer.alloc(0) }; } };
        const send = FD.keyedSender(ctx, KEY, { what: 'client', origin: `https://${CLIENT}`, families: [4, 6] });
        for (const opts of [{ family: 4 }, { family: 4, method: 'POST' }, { family: 6, rawPath: FD.DIAG }]) {
          await expect(send(`https://${CLIENT}${FD.DIAG}`, opts)).rejects.toThrow(/refused to send the session key in a run that proves a client hostname/);
        }
        await expect(send('https://app.example.test/api/readonly/front-door', { family: 4 })).rejects.toThrow(/proves a client hostname/);
        expect(left).toEqual([]);
      });

      test('check asks the redirecting row by POST, and says so; the verdict is the ready client hostname\'s', async () => {
        seed();
        stub.app.on = landing({ canonical: MAIN });
        const r = await run(['check', '--host', CLIENT], { conn: redirecting(), mapping: 'own' });
        expectOneVerdict(r, true);
        expect(through(r).map((q) => `${q.method} ${q.url}`)).toEqual([`POST ${FD.DIAG}`]);
        expect(r.text).toMatch(/https:\/\/book\.client-firm\.test\/api\/readonly\/front-door \(POST: the row redirects a GET to its primary\)\s+401 without a key, through Cloudflare/);
        expect(r.verdicts[0]).toMatch(/prove --host book\.client-firm\.test$/);
        expect(r.keyed).toEqual([]);
      });
    });

    // ── the zone's own token is a token like the others ──
    describe('FRONT_DOOR_CF_ZONE_TOKEN: masked, kept from every child, held to the fake shape in a rehearsal — and read by no stage here', () => {
      const ZT = 'stub-zone-token-' + 'Z'.repeat(30);
      test('the custom-hostname stages do not read it: with it alone in the environment they find no API token, and name the two they do read', async () => {
        const r = await run(['platform'], { env: { FRONT_DOOR_CF_ZONE_TOKEN: ZT } });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(/found no API token: set FRONT_DOOR_CF_API_TOKEN in the environment, or CF_FULL_ACCESS_TOKEN/);
        expect(r.verdicts[0]).not.toContain('FRONT_DOOR_CF_ZONE_TOKEN');
        expect(r.reqs.some((q) => JSON.stringify(q.headers).includes(ZT))).toBe(false);
      });
      test('it is masked wherever it would be printed, though this stage never sent it', async () => {
        const wrap = (inner) => async (url, opts = {}) => {
          if (/custom_hostnames\/fallback_origin/.test(url)) throw new Error(`connect failed near ${ZT}`);
          return inner(url, opts);
        };
        const r = await run(['platform'], { wrap, env: { FRONT_DOOR_CF_API_TOKEN: API_TOKEN, FRONT_DOOR_CF_ZONE_TOKEN: ZT } });
        expectOneVerdict(r, false);
        expect(r.text).toContain('connect failed near <api token>');
        expect(r.text).not.toContain(ZT);
        expect(r.text).not.toContain('ZZZZ');
      });
      test('no child gets it: wrangler, gcloud and git are each spawned without the variable and without its value', async () => {
        seed();
        stub.app.on = landing();
        const r = await run(['check', '--host', CLIENT], { conn: clientConn(), env: { FRONT_DOOR_CF_API_TOKEN: API_TOKEN, FRONT_DOOR_CF_ZONE_TOKEN: ZT } });
        expectOneVerdict(r, true);
        expect([...new Set(r.f.calls.map((c) => c.cmd))].sort()).toEqual(['gcloud', 'git', 'npx']);
        for (const c of r.f.calls) {
          expect(Object.keys(c.env)).not.toContain('FRONT_DOOR_CF_ZONE_TOKEN');
          expect(JSON.stringify([c.line, c.input || '', c.env])).not.toContain(ZT);
        }
        expect(r.reqs.some((q) => JSON.stringify(q.headers).includes(ZT) || q.url.includes(ZT))).toBe(false);
      });
      test('a rehearsal refuses a real-shaped value in it even when the token in use is a fake: nothing is sent, the value never printed', async () => {
        const real = 'v1.0-' + 'a1B2c3D4'.repeat(5);
        const r = await run(['platform'], { env: { FRONT_DOOR_STUB: '1', CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${port}/client/v4`, FRONT_DOOR_TEST_DB_URL: 'mysql://root@127.0.0.1:1/yc_frontdoor_test', FRONT_DOOR_CF_API_TOKEN: API_TOKEN, FRONT_DOOR_CF_ZONE_TOKEN: real } });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(/a rehearsal \(FRONT_DOOR_STUB=1\) uses a fake API token \(stub-…\): FRONT_DOOR_CF_ZONE_TOKEN holds something else, and a real token is never sent to a stand-in\. Nothing was sent/);
        expect(r.sent).toEqual([]);
        expect(r.reqs).toEqual([]);
        expect(r.text).not.toContain(real);
        expect(r.text).not.toContain(real.slice(0, 12));
      });
    });
  });

  describe('a PORTAL row attached as a custom hostname (host --portal, then hostname add --adopt): check and prove', () => {
    // the row is a portal row, active, with the custom hostname id AND the adoption mark; the stand-in app answers the
    // host as a portal host (its allowlist, its files, the branding route's Cache-Control by the row's brand)
    const portalApp = (brand = 7, over = {}) => ({ key: KEY, host: CLIENT, kind: 'portal', portal: true, brand, mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null, ...over });
    const portalConn = (brand = 7, more = {}) => ({ hosts: [{ hostname: 'firm.example-platform.test' }, { hostname: CLIENT, role: 'portal', status: 'active', brand_id: brand }], client: { [CLIENT]: CF_ID }, adopted: [CLIENT], ...more });
    const ENV = { FRONT_DOOR_CF_API_TOKEN: API_TOKEN, YC_SESSION_KEY: KEY };
    const check = (o = {}) => run(['check', '--host', CLIENT], { conn: portalConn(), ...o });
    const prove = (o = {}) => run(['prove', '--host', CLIENT], { conn: portalConn(), env: ENV, ...o });
    const mappingCalls = (r) => r.f.calls.filter((c) => /^gcloud beta run domain-mappings/.test(c.line));
    const attached = (ssl = 'pending_validation') => { seed({ status: 'pending', ssl: { id: 's', status: ssl, method: 'txt', type: 'dv' } }); stub.app.on = null; };
    const ROAD = /the road of book\.client-firm\.test \(a PORTAL host attached as a custom hostname\)\s+none of its own, and none is asked for: the platform is the name's only road, from the moment the tenant's DNS record points at it/;
    // judged as a client hostname: nothing is asked about a zone named by the name's last two labels, nor of gcloud
    const judgedAsAClientHostname = (r) => {
      expect([...new Set(r.sent.filter((q) => /zones\?name=/.test(q.url)).map((q) => new URL(q.url).searchParams.get('name')))].sort()).toEqual([PZ, 'example-platform.test'].sort());
      expect(r.sent.some((q) => /workers\/domains\?hostname=/.test(q.url))).toBe(false);
      expect(r.text).not.toMatch(/expected routes of|route covering book\.client-firm\.test|Custom Domain book\.client-firm\.test|zone client-firm\.test/);
      expect(mappingCalls(r)).toEqual([]);
      expect(r.text).not.toMatch(/road of its own of|Cloud Run domain mapping/);
    };
    const noKey = (r) => {
      expect(r.keyed).toEqual([]);
      expect(r.sent.some((q) => Object.keys(q.opts.headers || {}).some((h) => h.toLowerCase() === 'x-readonly-api-key'))).toBe(false);
      expect(r.reqs.some((q) => 'x-readonly-api-key' in q.headers)).toBe(false);
      expect(r.text).not.toContain(KEY);
    };

    describe('check --host', () => {
      test('active at Cloudflare, the keyless question answered by our key gate: GO naming prove — with no road condition and gcloud never asked about a mapping', async () => {
        seed();
        stub.app.on = portalApp();
        const r = await check();
        expectOneVerdict(r, true);
        expect(r.verdicts[0]).toBe(`GO — mode accept, ${CLIENT} is a portal host attached as a custom hostname: the platform zone is in order and Cloudflare reports its custom hostname active, and without a key it answers as the app's key gate. Next: node scripts/frontDoor.js prove --host ${CLIENT}`);
        expect(r.text).toMatch(/hosts rows\s+firm\.example-platform\.test \[app\]; book\.client-firm\.test \[portal\]/);
        expect(r.text).toMatch(/client hostnames \(rows with a custom hostname id\)\s+book\.client-firm\.test \[active\]/);
        expect(r.text).toMatch(/✓ custom hostname book\.client-firm\.test\s+status "active", ssl\.status "active"/);
        expect(r.text).toMatch(ROAD);
        expect(r.lines.filter((l) => /^ {2}[✗!] /.test(l))).toEqual([]);
        expect(through(r).map((q) => q.url)).toEqual([FD.DIAG]);
        expect(r.reqs.every((q) => q.method === 'GET')).toBe(true);
        judgedAsAClientHostname(r);
        noKey(r);
        expect(stub.unmodelled).toEqual([]);
      });

      test.each([['pending_validation', 'NOT READY \\(ssl\\.status "pending_validation"\\)'], ['active', 'READY \\(ssl\\.status "active"\\)']])('attached, the tenant\'s record not added, the certificate %s: the NO-GO that says "nothing proven yet, and nothing wrong" — no road condition, never prove, never a ✗', async (ssl, cert) => {
        attached(ssl);
        const r = await check();
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toBe(`NO-GO — nothing proven yet, and nothing wrong: mode accept, ${CLIENT} is a portal host attached as a custom hostname, and the tenant's DNS is not pointed at the platform yet — nothing serves the name until it is, and nothing about it is proven through the Worker. Next: node scripts/frontDoor.js hostname status --host ${CLIENT} (the certificate, and the record the tenant adds).`);
        expect(r.text).toMatch(new RegExp(`! custom hostname book\\.client-firm\\.test\\s+ATTACHED, the tenant's DNS not yet pointed at the platform: status "pending" \\(id ${CF_ID}\\); the certificate is ${cert}\\. Not a fault — nothing serves a portal host attached this way until the tenant adds its record`));
        expect(r.text).toMatch(ROAD);
        expect(r.text).not.toMatch(/served on its own road|ADOPTED host|own road answered/);
        expect(r.text).toMatch(/https:\/\/book\.client-firm\.test\/api\/readonly\/front-door\s+.* — as expected while the tenant's DNS is not pointed at the platform$/m);
        expect(r.verdicts[0]).not.toMatch(/prove --host|remove|does not stand|was not read/);
        expect(r.lines.filter((l) => l.startsWith('  ✗ '))).toEqual([]);
        expect(r.reqs.every((q) => q.method === 'GET')).toBe(true);
        judgedAsAClientHostname(r);
        noKey(r);
      });

      test('whatever gcloud would say of a mapping changes nothing: it is not asked, attached or in service', async () => {
        for (const mapping of ['none', 'unread', 'notready', 'other', 'own']) {
          pz.saas.hostnames.length = 0;
          attached();
          let r = await check({ mapping });
          expect(r.verdicts[0]).toMatch(/^NO-GO — nothing proven yet, and nothing wrong: /);
          expect(mappingCalls(r)).toEqual([]);
          pz.saas.hostnames.length = 0;
          seed();
          stub.app.on = portalApp();
          r = await check({ mapping });
          expectOneVerdict(r, true);
          expect(r.verdicts[0]).toMatch(/prove --host book\.client-firm\.test$/);
          expect(mappingCalls(r)).toEqual([]);
        }
      });

      test.each([
        ['Cloudflare has none of that name', () => {}, /✗ custom hostname book\.client-firm\.test\s+Cloudflare has NO custom hostname of that name, and the row is active/],
        ['Cloudflare reports it moved', () => { seed({ status: 'moved' }); }, /✗ custom hostname book\.client-firm\.test\s+Cloudflare reports it "moved" and the row is active/],
        ['Cloudflare holds ANOTHER id under the name', () => { seed({ id: '9'.repeat(8) + CF_ID.slice(8) }); }, /✗ custom hostname book\.client-firm\.test\s+Cloudflare has another custom hostname under that name than the one the row holds/],
      ])('%s: a ✗ and the NO-GO that names hostname release — never remove, never prove', async (_n, arrange, re) => {
        arrange();
        stub.app.on = portalApp();
        const r = await check();
        expectOneVerdict(r, false);
        expect(r.text).toMatch(re);
        expect(r.verdicts[0]).toBe(`NO-GO — ${CLIENT} is a portal host attached as a custom hostname and Cloudflare no longer has its custom hostname as ours (the ✗ line above) — it is an ADOPTED host, so its row stays active: node scripts/frontDoor.js hostname release --host ${CLIENT} --apply deletes the custom hostname and clears the id and the adoption mark (the undo of the adoption).`);
        expect(r.text).not.toMatch(/hostname remove|prove --host/);
        judgedAsAClientHostname(r);
      });

      test('in service at Cloudflare with the certificate not active: a !, GO naming hostname status — never prove', async () => {
        seed({ status: 'active', ssl: { id: 's', status: 'pending_validation', method: 'txt', type: 'dv' } });
        stub.app.on = portalApp();
        const r = await check();
        expectOneVerdict(r, true);
        expect(r.text).toMatch(/! custom hostname book\.client-firm\.test\s+status "active", ssl\.status "pending_validation" — not both active/);
        expect(r.verdicts[0]).toBe(`GO — mode accept, ${CLIENT} is a portal host attached as a custom hostname; its custom hostname is not ready at Cloudflare — both statuses must read active (the ! line above). Next: node scripts/frontDoor.js hostname status --host ${CLIENT}`);
        judgedAsAClientHostname(r);
      });

      test('the custom hostname is not read at Cloudflare: a NO-GO that says so — whether the platform serves the name is not shown', async () => {
        seed();
        stub.app.on = portalApp();
        const wrap = (inner) => async (url, opts = {}) => { if (url.includes(`custom_hostnames?hostname=${CLIENT}`)) throw new Error('no answer within 20 s'); return inner(url, opts); };
        const r = await check({ wrap });
        expectOneVerdict(r, false);
        expect(r.text).toMatch(/! custom hostname book\.client-firm\.test\s+unread \(/);
        expect(r.verdicts[0]).toBe(`NO-GO — ${CLIENT} is a portal host attached as a custom hostname and its custom hostname was not read at Cloudflare (the ! line above) — whether the platform serves the name is not shown. Put the read right, then node scripts/frontDoor.js check --host ${CLIENT}.`);
      });

      test.each([['a 404', { keyless: 404 }], ['a bare 401 with no cf-ray', { keyless: 'bare401' }]])('in service and the keyless question answered by %s: GO, but to the tenant\'s DNS record — never to prove', async (_n, over) => {
        seed();
        stub.app.on = portalApp(7, over);
        const r = await check();
        expectOneVerdict(r, true);
        expect(r.verdicts[0]).toMatch(/is a portal host attached as a custom hostname and Cloudflare reports its custom hostname active, but asked without a key the host does not answer as the app's key gate/);
        expect(r.verdicts[0]).toMatch(new RegExp(`Next: look at the tenant's DNS record, wait a minute, then node scripts/frontDoor\\.js check --host ${CLIENT.replace(/\./g, '\\.')}$`));
        expect(r.verdicts[0]).not.toMatch(/prove --host/);
      });

      test('a portal row with the id and NO adoption mark: a ✗ — a state no stage writes — and never a GO', async () => {
        seed();
        stub.app.on = portalApp();
        const r = await check({ conn: portalConn(7, { adopted: [] }) });
        expectOneVerdict(r, false);
        expect(r.text).toMatch(/✗ custom hostname book\.client-firm\.test\s+the row of book\.client-firm\.test is a PORTAL row that holds a custom hostname id and NO adoption mark — a state no stage of this script writes\. Look at the row in the SU db console/);
        expect(r.verdicts[0]).toBe('NO-GO — a line above is marked ✗ — put that right before any stage.');
        expect(mappingCalls(r)).toEqual([]);
      });

      test('a hosts table that has no cf_adopted_at yet: check is a ✗ and a NO-GO naming the migration — said of a portal host — and prove refuses before anything is sent', async () => {
        seed();
        stub.app.on = portalApp();
        const before = portalConn(7, { adopted: undefined, mark: false });
        let r = await check({ conn: before });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(/^NO-GO — book\.client-firm\.test is a portal host attached as a custom hostname, and hosts has no column `cf_adopted_at` — .*node scripts\/hostsS5eAdoptedAt\.js.* Nothing about its row was judged\.$/);
        expect(r.text).toMatch(/✗ custom hostname book\.client-firm\.test\s+hosts has no column `cf_adopted_at`/);
        expect(r.text).not.toMatch(/Unknown column|hostname remove --host|hostname release --host|prove --host/);
        expect(saasReqs(r)).toEqual([]);
        expect(mappingCalls(r)).toEqual([]);
        r = await prove({ conn: before });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(/^NO-GO — hosts has no column `cf_adopted_at` — .*\. Nothing was sent$/);
        expect(r.verdicts[0]).not.toMatch(/a state no stage of this script writes/);
        expect(r.sent).toEqual([]);
        noKey(r);
      });

      test('a portal row with NO id is judged as it was: by the zone its name says — and a custom hostname Cloudflare holds for it is the half-way NO-GO', async () => {
        stub.app.on = portalApp();
        const plain = portalConn(7, { adopted: [], client: {} });
        let r = await check({ conn: plain });
        expectOneVerdict(r, true);
        expect(r.sent.some((q) => /zones\?name=client-firm\.test/.test(q.url))).toBe(true);
        expect(r.text).toMatch(/! Cloudflare \(read\)\s+zone client-firm\.test is not in the configured account/);
        // the zone list answered with NOTHING for the name: the Next names the stage that attaches it, not "put that right"
        expect(r.verdicts[0]).toBe(`GO — mode accept, ${CLIENT} is a portal host and its zone is not in the platform's Cloudflare account (the ! line above): no Custom Domain and no route of ours can name it. Next: node scripts/frontDoor.js hostname add --host ${CLIENT} --adopt (runbook, "A portal host", (c), the third way), then node scripts/frontDoor.js hostname status --host ${CLIENT}`);
        expect(r.text).not.toMatch(/client hostnames \(rows with a custom hostname id\)\s+book/);
        expect(r.text).not.toMatch(/attached as a custom hostname/);
        // a zone Cloudflare RETURNED without saying it is the account's is not "not ours": the read is put right, and
        // nothing is attached on that answer's word
        for (const account of [null, { id: 'b2'.repeat(16) }]) {
          stub.addZone('client-firm.test').account = account;
          r = await check({ conn: plain });
          expectOneVerdict(r, true);
          expect(r.text).toMatch(/! Cloudflare \(read\)\s+zone client-firm\.test is not in the configured account \(Cloudflare lists it under another account, or under none\)/);
          expect(r.verdicts[0]).toBe(`GO — mode accept, ${CLIENT} is a portal host; its routes or its Custom Domains were not read (the ! line above). Next: put that right, then node scripts/frontDoor.js check --host ${CLIENT}`);
          stub.zones.delete('client-firm.test');
        }
        // Cloudflare has the hostname and the row holds no id: add --adopt stopped between its two writes
        seed();
        r = await check({ conn: plain });
        expectOneVerdict(r, false);
        expect(r.text).toMatch(/✗ custom hostname book\.client-firm\.test\s+Cloudflare HAS one, and the row holds no id — an adoption that stopped half-way/);
        expect(r.verdicts[0]).toMatch(new RegExp(`^NO-GO — ${CLIENT.replace(/\./g, '\\.')} is an active portal row with NO custom hostname id, and Cloudflare HAS a custom hostname of that name \\(id ${CF_ID}, status "active"\\) — an adoption that stopped half-way`));
        expect(r.verdicts[0]).toMatch(/hostname add --host book\.client-firm\.test --adopt --apply goes on from there/);
        expect(r.verdicts[0]).not.toMatch(/hostname remove/);
      });
    });

    describe('nextStep, state by state', () => {
      const base = { accountProven: true, host: CLIENT, worker: { deployed: true }, secretSet: true, workerReady: true, mode: 'accept', hosts: [{ hostname: CLIENT, role: 'portal', status: 'active' }], log: { unread: null } };
      const next = (client, over = {}) => FD.nextStep({ ...base, ...over, client });
      test('each state of the record has its own verdict, and only "ready" names prove', () => {
        expect(next({ platform: false, record: 'ready', keyless: true })).toMatchObject({ ok: false, line: `NO-GO — ${CLIENT} is a portal host attached as a custom hostname and the platform zone is not in order (the lines above) — node scripts/frontDoor.js platform.` });
        expect(next({ platform: true, record: 'gone', keyless: null, out: 'THE WAY OUT' })).toMatchObject({ ok: false, line: `NO-GO — ${CLIENT} is a portal host attached as a custom hostname and Cloudflare no longer has its custom hostname as ours (the ✗ line above) — THE WAY OUT.` });
        expect(next({ platform: true, record: 'gone', keyless: null }).line).toMatch(/hostname status --host book\.client-firm\.test names the way out\.$/);
        expect(next({ platform: true, record: 'attached', keyless: false })).toMatchObject({ ok: false });
        expect(next({ platform: true, record: 'attached', keyless: false }).line).toMatch(/^NO-GO — nothing proven yet, and nothing wrong: mode accept, /);
        expect(next({ platform: true, record: 'unread', keyless: true })).toMatchObject({ ok: false });
        expect(next({ platform: true, record: 'notready', keyless: true })).toMatchObject({ ok: true });
        expect(next({ platform: true, record: 'notready', keyless: true }).line).toMatch(/hostname status --host book\.client-firm\.test$/);
        expect(next({ platform: true, record: 'ready', keyless: false }).line).toMatch(/does not answer as the app's key gate/);
        expect(next({ platform: true, record: 'ready', keyless: null }).line).toMatch(/this machine got no answer from the host itself — the ! line above\)\. Next: node scripts\/frontDoor\.js prove --host book\.client-firm\.test$/);
        expect(next({ platform: true, record: 'ready', keyless: true })).toMatchObject({ ok: true });
        for (const c of [{ platform: false, record: 'ready' }, { platform: true, record: 'gone' }, { platform: true, record: 'attached' }, { platform: true, record: 'unread' }, { platform: true, record: 'notready' }, { platform: true, record: 'ready', keyless: false }]) expect(next(c).line).not.toMatch(/prove --host/);
      });
      test('no state of it speaks of a road of its own, of a primary or of minted links — and the whole-host rungs of a plain portal row are not reached', () => {
        for (const record of ['ready', 'notready', 'unread', 'gone', 'attached']) {
          for (const keyless of [true, false, null]) {
            const line = next({ platform: true, record, keyless, road: 'none' }, { routed: false, unread: true }).line;
            expect(line).not.toMatch(/road of its own|does not stand|primary|minted|Custom Domain|whole hostname|routes or its/);
            expect(line).toMatch(/is a portal host attached as a custom hostname/);
          }
        }
        // without st.client the same row is the plain portal row it was
        expect(FD.nextStep({ ...base, routed: true, unread: false }).line).toBe(`GO — mode accept, ${CLIENT} is a portal host and the whole hostname goes to the Worker. Next: node scripts/frontDoor.js prove --host ${CLIENT}`);
      });
    });

    describe('prove --host: keyless, the portal\'s own proofs per address family', () => {
      test.each([[7, 'no-store', 'the portal of brand 7', "brand 7's", "brand's"], [null, 'public, max-age=300', "the firm's portal", "the firm's", "firm's"]])('GO (brand %s): the key gate, / → /portal/, the login page, the refused paths, portal.js twice uncached and byte-identical, the branding route twice with "%s" — and not one keyed request', async (brand, cc, whose, whoseHost, logo) => {
        seed();
        stub.app.on = portalApp(brand);
        const r = await prove({ conn: portalConn(brand) });
        expectOneVerdict(r, true);
        expect(r.verdicts[0]).toBe(`GO — every keyless proof passed through the portal host ${CLIENT} (a custom hostname), over IPv4; no request carried the session key. NOT proven, each needing the key: the host and kind the app derived, the tenant it entered, the client address it saw, uploads, the path forms. Next: Fred: open https://${CLIENT}/portal/login.html by hand — the ${logo} logo, then request a code (runbook, "A portal host")`);
        noKey(r);
        expect(r.text).toContain(`${CLIENT} is a PORTAL host attached as a custom hostname (Cloudflare for SaaS; ${whoseHost} client portal)`);
        expect(r.text).toMatch(/NO request of this run carries the session key/);
        expect(r.text).toMatch(new RegExp(`✓ Cloudflare reports the custom hostname active with an active certificate \\(id ${CF_ID}, the one the row holds\\)`));
        expect(r.text).toMatch(/✓ without a key \/api\/readonly\/front-door answers 401 \(the app's key gate, through Cloudflare\) over IPv4/);
        expect(r.text).toMatch(/✓ GET \/ is a 302 to \/portal\/, passed on unfollowed; \/portal\/login\.html is 200 html/);
        expect(r.text).toMatch(/✓ 404, as on a portal host they must be: \/login {2}\/index\.html {2}\/scripts\.js {2}\/api\/version {2}/);
        expect(r.text).toMatch(/✓ IPv4: \/portal\/portal\.js twice: cf-cache-status ABSENT, ABSENT — not served from Cloudflare's cache/);
        expect(r.text).toMatch(/✓ IPv4: \/portal\/portal\.js through the host is byte-for-byte what the app's own host answers, both times/);
        expect(r.text).toMatch(/✓ IPv4: \/api\/portal\/branding twice: 200, cf-cache-status ABSENT, ABSENT — Cloudflare neither served nor stored it/);
        expect(r.text).toContain(`✓ IPv4: /api/portal/branding carries Cache-Control "${cc}" both times: the app took the request for ${whose}`);
        // what reached the host: the keyless question, the gate's paths, then each pair — every one a GET with no key
        const got = through(r).map((q) => `${q.method} ${q.url}`);
        expect(got[0]).toBe(`GET ${FD.DIAG}`);
        expect(got.slice(-4)).toEqual(['GET /portal/portal.js', 'GET /portal/portal.js', 'GET /api/portal/branding', 'GET /api/portal/branding']);
        expect(got).toEqual(expect.arrayContaining(['GET /', 'GET /portal/login.html', 'GET /index.html', 'GET /scripts.js']));
        expect(r.reqs.every((q) => q.method === 'GET' || q.method === 'HEAD')).toBe(true);
        // the app's own host is asked for the file once, to compare the bytes — without a key
        expect(r.sent.filter((q) => q.url === `${APP}/portal/portal.js`)).toHaveLength(1);
        expect(mappingCalls(r)).toEqual([]);
        expect(stub.unmodelled).toEqual([]);
      });

      test('both address families have a road: EVERY proof is made over each — the gate, both pairs — and the GO names both', async () => {
        seed();
        stub.app.on = portalApp();
        // the bridge of these tests has no IPv6 road; this one hands an IPv6 request on as the stand-in's own
        const wrap = (inner) => async (url, opts = {}) => inner(url, opts.family === 6 ? { ...opts, family: 4 } : opts);
        const r = await prove({ wrap });
        expectOneVerdict(r, true);
        expect(r.verdicts[0]).toMatch(/^GO — every keyless proof passed through the portal host book\.client-firm\.test \(a custom hostname\), over IPv4 and IPv6; /);
        const got = through(r).map((q) => q.url);
        expect(got.filter((u) => u === FD.DIAG)).toHaveLength(2);
        for (const u of ['/', '/portal/login.html', '/index.html']) expect(got.filter((x) => x === u)).toHaveLength(2);
        expect(got.filter((u) => u === '/portal/portal.js')).toHaveLength(4);
        expect(got.filter((u) => u === '/api/portal/branding')).toHaveLength(4);
        expect(r.lines.filter((l) => /^ {2}· over IPv[46]:$/.test(l))).toEqual(['  · over IPv4:', '  · over IPv6:']);
        for (const on of ['IPv4', 'IPv6']) {
          expect(r.text).toContain(`✓ ${on}: /portal/portal.js through the host is byte-for-byte what the app's own host answers, both times`);
          expect(r.text).toContain(`✓ ${on}: /api/portal/branding carries Cache-Control "no-store" both times`);
        }
        noKey(r);
      });

      test('it names what it could NOT prove without a key, in the report and in the GO line', async () => {
        seed();
        stub.app.on = portalApp();
        const r = await prove();
        expectOneVerdict(r, true);
        const not = r.lines.filter((l) => /NOT proven here/.test(l));
        expect(not).toHaveLength(1);
        expect(not[0]).toMatch(/each needs the session key, which never goes to a name whose zone is not ours: the mode the origin reports; the host and the kind the app derived; the tenant it entered the request as; the secret header gone before any route; the client address it saw; a 20 MB upload; the path forms\./);
        expect(r.text).toMatch(/those proofs are made WITH the key on a host whose zone is in our account — node scripts\/frontDoor\.js prove --host <an app host>/);
        expect(r.text).toMatch(/NOT tested here: the portal in a browser \(the logo, a login code\)/);
        expect(r.verdicts[0]).toMatch(/NOT proven, each needing the key: /);
      });

      test('it needs NO session key: with none in the environment the run is the same GO', async () => {
        seed();
        stub.app.on = portalApp();
        const r = await prove({ env: { FRONT_DOOR_CF_API_TOKEN: API_TOKEN } });
        expectOneVerdict(r, true);
        expect(r.verdicts[0]).toMatch(/^GO — every keyless proof passed through the portal host /);
      });

      test('--tenant: refused up front — the tenant is in the keyed answer only — and nothing is asked of anyone', async () => {
        seed();
        stub.app.on = portalApp();
        const r = await run(['prove', '--host', CLIENT, '--tenant', '4lsg'], { conn: portalConn(), env: ENV });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toBe(`NO-GO — --tenant asks for a proof this run cannot make: the tenant the origin entered a request as is in the keyed answer only, and no request carrying the session key goes to ${CLIENT} — its zone is not in our account. Run node scripts/frontDoor.js prove --host ${CLIENT} without --tenant; the tenant is proven with the key on a host whose zone is ours. Nothing was asked of ${CLIENT}.`);
        expect(r.sent).toEqual([]);
        noKey(r);
      });

      test('attached, the tenant\'s record not added: "nothing to prove yet, and nothing wrong" — a NO-GO, and nothing is asked of the host', async () => {
        attached();
        const r = await prove();
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toBe(`NO-GO — nothing to prove yet, and nothing wrong: ${CLIENT} is a PORTAL host ATTACHED at Cloudflare, and the tenant's DNS is not pointed at the platform (status "pending"; the certificate is NOT READY (ssl.status "pending_validation")) — nothing serves the name until the tenant adds its record. After the tenant's DNS change: node scripts/frontDoor.js hostname status --host ${CLIENT}, then this stage. Nothing was asked of ${CLIENT}.`);
        expect(through(r)).toEqual([]);
        expect(mappingCalls(r)).toEqual([]);
        noKey(r);
      });

      test.each([
        ['Cloudflare has none of that name', () => {}, /^NO-GO — Cloudflare has no custom hostname book\.client-firm\.test, and the row is active — it is an ADOPTED host, so its row stays active: node scripts\/frontDoor\.js hostname release --host book\.client-firm\.test --apply /],
        ['Cloudflare reports it moved', () => { seed({ status: 'moved' }); }, /^NO-GO — Cloudflare reports the custom hostname book\.client-firm\.test "moved", and the row is active — /],
        ['Cloudflare holds ANOTHER id under the name', () => { seed({ id: '9'.repeat(8) + CF_ID.slice(8) }); }, /^NO-GO — Cloudflare has another custom hostname under the name book\.client-firm\.test than the one the row holds, and the row is active — /],
        ['in service, the certificate not active', () => { seed({ status: 'active', ssl: { id: 's', status: 'pending_validation', method: 'txt', type: 'dv' } }); }, /^NO-GO — the custom hostname book\.client-firm\.test is not ready at Cloudflare — status "active", ssl\.status "pending_validation"; both must read active/],
      ])('%s: a NO-GO before anything is asked of the host', async (_n, arrange, re) => {
        arrange();
        stub.app.on = portalApp();
        const r = await prove();
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(re);
        expect(r.verdicts[0]).toMatch(/Nothing was asked of book\.client-firm\.test\.$/);
        expect(r.verdicts[0]).not.toMatch(/hostname remove/);
        expect(through(r)).toEqual([]);
        noKey(r);
      });

      test('a row with the id and no adoption mark: refused before any request — a state no stage writes', async () => {
        seed();
        stub.app.on = portalApp();
        const r = await prove({ conn: portalConn(7, { adopted: [] }) });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(/holds a custom hostname id and its role is 'portal', with no adoption mark — a state no stage of this script writes/);
        expect(r.sent).toEqual([]);
      });

      test('the keyless question is not answered by our key gate: a NO-GO, and no portal proof is asked', async () => {
        seed();
        stub.app.on = portalApp(7, { keyless: 404 });
        const r = await prove();
        expectOneVerdict(r, false);
        expect(through(r).map((q) => q.url)).toEqual([FD.DIAG]);
        expect(r.text).not.toMatch(/portal\.js twice/);
        noKey(r);
      });

      test('a path the portal\'s allowlist must refuse answers 200: a NO-GO that names it — the host is not served as a portal host', async () => {
        seed();
        stub.app.on = portalApp(7, { open: '/index.html' });
        const r = await prove();
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(/\/index\.html/);
        expect(r.verdicts[0]).not.toMatch(/every keyless proof passed/);
        expect(r.text).not.toMatch(/portal\.js twice/);
        noKey(r);
      });

      test('a cache in the path (cf-cache-status HIT on both pairs): the NO-GO names "cache" once, and the other proofs are still reported', async () => {
        seed();
        stub.app.on = portalApp(7, { cache: 'HIT' });
        const r = await prove();
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toBe(`NO-GO — 2 proof(s) failed through the portal host ${CLIENT}: cache. No request carried the session key.`);
        expect(r.text).toMatch(/✗ cache: IPv4: \/portal\/portal\.js twice: cf-cache-status HIT, HIT — a cache is in the path: the platform zone's Cache Rule \(.*\), or one of the tenant's own in front of us/);
        expect(r.text).toMatch(/✗ cache: IPv4: \/api\/portal\/branding twice: cf-cache-status HIT, HIT — a cache is in the path/);
        expect(r.text).toMatch(/✓ IPv4: \/portal\/portal\.js through the host is byte-for-byte what the app's own host answers, both times/);
        expect(r.text).toMatch(/✓ IPv4: \/api\/portal\/branding carries Cache-Control "no-store" both times/);
        noKey(r);
      });

      test.each([
        ['the row says brand 7 and the app answers as the firm\'s portal', 7, null, 'public, max-age=300', 'no-store', 'the portal of brand 7'],
        ['the row says the firm and the app answers as a brand\'s portal', null, 7, 'no-store', 'public, max-age=300', "the firm's portal"],
      ])('whose portal: %s — the branding route\'s Cache-Control is the proof, and it fails', async (_n, rowBrand, appBrand, got, want, whose) => {
        seed();
        stub.app.on = portalApp(appBrand);
        const r = await prove({ conn: portalConn(rowBrand) });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toBe(`NO-GO — 1 proof(s) failed through the portal host ${CLIENT}: branding. No request carried the session key.`);
        expect(r.text).toContain(`✗ branding: IPv4: /api/portal/branding carries Cache-Control "${got}", "${got}", not "${want}" twice — the app did not take the request for ${whose}`);
        noKey(r);
      });

      test('portal.js through the host is not the bytes of the app\'s own host: the NO-GO names "asset"', async () => {
        seed();
        stub.app.on = portalApp();
        const wrap = (inner) => async (url, opts = {}) => { const a = await inner(url, opts); return url === `${APP}/portal/portal.js` ? { ...a, body: Buffer.from('console.log("another build")') } : a; };
        const r = await prove({ wrap });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toBe(`NO-GO — 1 proof(s) failed through the portal host ${CLIENT}: asset. No request carried the session key.`);
        expect(r.text).toMatch(/✗ asset: IPv4: \/portal\/portal\.js is not what the app's own host answers \(through the host 200, 200 \| the app's own 200, other bytes\)/);
        noKey(r);
      });

      // only the SECOND answer of a pair is wrong: "both times" is every answer, never one of them
      const second = (path, bend) => { let n = 0; return (inner) => async (url, opts = {}) => { const a = await inner(url, opts); if (url !== `https://${CLIENT}${path}`) return a; n += 1; return n === 2 ? bend(a) : a; }; };
      test('portal.js through the host: the FIRST answer is the app\'s bytes and the SECOND is not — still "asset"', async () => {
        seed();
        stub.app.on = portalApp();
        const r = await prove({ wrap: second('/portal/portal.js', (a) => ({ ...a, body: Buffer.from('console.log("another build")') })) });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toBe(`NO-GO — 1 proof(s) failed through the portal host ${CLIENT}: asset. No request carried the session key.`);
        expect(r.text).toMatch(/✗ asset: IPv4: \/portal\/portal\.js is not what the app's own host answers \(through the host 200, 200 \| the app's own 200, other bytes\)/);
        expect(r.text).not.toMatch(/byte-for-byte what the app's own host answers, both times/);
        noKey(r);
      });

      test('the branding route: the FIRST answer carries the owner\'s Cache-Control and the SECOND another — still "branding"', async () => {
        seed();
        stub.app.on = portalApp(7);
        const r = await prove({ conn: portalConn(7), wrap: second('/api/portal/branding', (a) => ({ ...a, headers: { ...a.headers, 'cache-control': 'public, max-age=300' } })) });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toBe(`NO-GO — 1 proof(s) failed through the portal host ${CLIENT}: branding. No request carried the session key.`);
        expect(r.text).toContain('✗ branding: IPv4: /api/portal/branding carries Cache-Control "no-store", "public, max-age=300", not "no-store" twice — the app did not take the request for the portal of brand 7');
        expect(r.text).not.toMatch(/carries Cache-Control "no-store" both times/);
        noKey(r);
      });

      test('the branding route does not answer 200: the NO-GO names "branding"', async () => {
        seed();
        stub.app.on = portalApp();
        const wrap = (inner) => async (url, opts = {}) => { const a = await inner(url, opts); return url === `https://${CLIENT}/api/portal/branding` ? { ...a, status: 503 } : a; };
        const r = await prove({ wrap });
        expectOneVerdict(r, false);
        expect(r.text).toMatch(/✗ branding: IPv4: \/api\/portal\/branding answered 503, 503, not 200 twice/);
        expect(r.verdicts[0]).toMatch(/1 proof\(s\) failed through the portal host book\.client-firm\.test: branding\./);
      });

      test('the SOURCE of stageProvePortalClient builds no keyed sender and reads no key, and stageProve hands over before it reads one', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'frontDoor.js'), 'utf8');
        const start = src.indexOf('\nasync function stageProvePortalClient(');
        expect(start).toBeGreaterThan(-1);
        const fn = src.slice(start, src.indexOf('\n}\n', start));
        expect(fn).toMatch(/assertPortalGateHolds\(ctx, host, via, fam\)/);
        expect(fn).not.toMatch(/keyedSender|sessionKey\(|x-readonly-api-key|diag\(|headers:/i);
        // the one mention of the key: masking a value that happens to be in the environment
        expect(fn.match(/YC_SESSION_KEY/g)).toHaveLength(1);
        expect(fn).toMatch(/ctx\.masker\.add\(String\(ctx\.env\.YC_SESSION_KEY/);
        const sp = src.slice(src.indexOf('\nasync function stageProve('));
        const hand = sp.indexOf("if (kind === 'client' && portalClient === true) return stageProvePortalClient(");
        expect(hand).toBeGreaterThan(-1);
        expect(hand).toBeLessThan(sp.indexOf('sessionKey(ctx)'));
        // …and before the client variant's own hand-over, which would take the row for a public host
        expect(hand).toBeLessThan(sp.indexOf("if (kind === 'client') return stageProveClient("));
      });
    });
  });

  describe('the stand-in for a client hostname is the dead end of routes/pageLanding.js', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'pageLanding.js'), 'utf8');
    const fnOf = (text, head) => { const i = text.indexOf(head); expect(i).toBeGreaterThanOrEqual(0); return text.slice(i, text.indexOf('\n}\n', i)); };

    test('deadPage: no-store, a 302 (303 for a POST) to an http(s) URL, else 404 "Not found"', () => {
      const dead = fnOf(src, 'function deadPage(res, { post = false, to } = {}) {');
      expect(dead).toContain("res.set('Cache-Control', 'no-store');");
      expect(dead).toContain('if (/^https?:\\/\\//i.test(url)) return res.redirect(post ? 303 : 302, url);');
      expect(dead).toContain("return res.status(404).type('text').send('Not found');");
      expect(dead.indexOf("res.set('Cache-Control', 'no-store');")).toBeLessThan(dead.indexOf('res.redirect('));
    });

    test('landingAllowed: the two lines the copy holds stand in the source as copied; the last step is the dead end', () => {
      const allow = fnOf(src, 'function landingAllowed(req) {');
      expect(allow).toContain("if (p === '/api/manage-config')      return isRead;");
      // a landing page's visit report (leads L3d): a POST and nothing else, tested BEFORE the /p/ line that would admit a read
      expect(allow).toContain("if (PAGE_VISIT_RE.test(p))           return m === 'POST';");
      expect(allow.indexOf('if (PAGE_VISIT_RE.test(p))')).toBeLessThan(allow.indexOf("if (p === '/p' || p === '/p/' || p.startsWith('/p/'))"));
      expect(src).toContain('const PAGE_VISIT_RE = /^\\/p\\/[^/]+\\/visit$/;');
      expect(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'front-door', 'stubCloudflareApi.js'), 'utf8')).toContain('const PAGE_VISIT_RE = /^\\/p\\/[^/]+\\/visit$/;');
      expect(allow).toContain("if (p === FRONT_DOOR_DIAG)           return (isRead || m === 'POST') && frontDoor.isFromFrontDoor(req);");
      expect(src).toContain("if (req.method === 'GET' || req.method === 'HEAD') return deadPage(res, { to });");
      expect(src).toContain("if (req.method === 'POST') return deadPage(res, { post: true, to });");
      expect(src).toContain("return res.status(405).set('Allow', 'GET, HEAD, POST').set('Cache-Control', 'no-store').type('text').send('Method Not Allowed');");
    });

    test('the paths prove asks can be neither a page\'s slug nor an address of the firm\'s: each carries a dot', () => {
      const pages = fs.readFileSync(path.join(__dirname, '..', 'services', 'pageService.js'), 'utf8');
      expect(pages).toContain('const SLUG_RE = /^[a-z0-9-]{1,100}$/;');
      expect(pages).toContain('const PATH_RE = /^(?:\\/[a-z0-9-]{1,100}){1,8}$/;');
      expect(FD.CLIENT_DEAD_ENDS).toEqual(['/index.html', '/scripts.js', '/portal/login.html']);
      for (const p of FD.CLIENT_DEAD_ENDS) {
        expect(p).toContain('.');
        expect(/^(?:\/[a-z0-9-]{1,100}){1,8}$/.test(p)).toBe(false);
        expect(S.landingHostAnswer('GET', p)).not.toBe(null);
      }
      expect(FD.CLIENT_OPEN).toBe('/api/manage-config');
      expect(S.landingHostAnswer('GET', FD.CLIENT_OPEN)).toBe(null);
    });

    test('the copy, case by case', () => {
      const a = (m, u, o) => S.landingHostAnswer(m, u, o);
      expect(a('GET', '/index.html')).toMatchObject({ status: 404, text: 'Not found', headers: { 'cache-control': 'no-store' } });
      expect(a('HEAD', '/')).toMatchObject({ status: 404 });
      expect(a('GET', '/scripts.js', { deadUrl: 'https://site.test/' })).toMatchObject({ status: 302, headers: { 'cache-control': 'no-store', location: 'https://site.test/' } });
      expect(a('POST', '/login', { deadUrl: 'https://site.test/' })).toMatchObject({ status: 303, headers: { 'cache-control': 'no-store', location: 'https://site.test/' } });
      expect(a('GET', '/x', { deadUrl: 'javascript:alert(1)' })).toMatchObject({ status: 404 });
      expect(a('GET', '/x', { deadUrl: '/relative' })).toMatchObject({ status: 404 });
      expect(a('DELETE', '/x')).toMatchObject({ status: 405, headers: { allow: 'GET, HEAD, POST', 'cache-control': 'no-store' } });
      expect(a('GET', '/api/manage-config?x=1')).toBe(null);
      // the visit report of a landing page: the POST goes through, with no key and from anyone; nothing else at the path does
      expect(a('POST', '/p/a-page/visit')).toBe(null);
      expect(a('POST', '/p/a-page/visit', { fromFrontDoor: false })).toBe(null);
      expect(a('GET', '/p/a-page/visit')).toMatchObject({ status: 404 });
      expect(a('POST', '/p/a-page/visit/x')).toMatchObject({ status: 404 });
      expect(a('POST', '/p/a-page')).toMatchObject({ status: 404 });
      expect(S.portalHostAnswer('POST', '/p/a-page/visit')).toMatchObject({ status: 404, text: 'Not Found' });
      expect(a('POST', '/api/manage-config')).toMatchObject({ status: 404 });
      expect(a('GET', '/api/manage-config/x')).toMatchObject({ status: 404 });
      expect(a('GET', FD.DIAG)).toBe(null);
      expect(a('POST', FD.DIAG)).toBe(null);
      expect(a('GET', FD.DIAG, { fromFrontDoor: false })).toMatchObject({ status: 404 });
      expect(a('GET', FD.DIAG + '/x')).toMatchObject({ status: 404 });
      expect(a('GET', '/api/readonly/sql')).toMatchObject({ status: 404 });
    });
  });

  describe('the stand-in\'s custom hostnames, as the documentation of 2026-12-10 describes them', () => {
    const get = async (p, token = API_TOKEN, method = 'GET', body) => {
      const r = await FD.request(`http://127.0.0.1:${port}/client/v4/zones/${pz.id}/custom_hostnames${p}`, { method, headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? Buffer.from(JSON.stringify(body)) : undefined });
      return { status: r.status, j: JSON.parse(r.body.toString()) };
    };
    test('list: paging (per_page 5–1000, default 20), result_info, and a `hostname` filter that matches names CONTAINING the value', async () => {
      for (let i = 0; i < 23; i++) stub.seedHostname(pz, `h${i}.one-client.test`);
      stub.seedHostname(pz, 'www.other.test');
      let a = await get('');
      expect([a.status, a.j.success, a.j.result.length]).toEqual([200, true, 20]);
      expect(a.j.result_info).toEqual({ count: 20, page: 1, per_page: 20, total_count: 24, total_pages: 2 });
      a = await get('?page=2');
      expect(a.j.result.length).toBe(4);
      a = await get('?per_page=1');
      expect(a.j.result_info.per_page).toBe(5);
      a = await get('?hostname=h1.one-client.test&per_page=50');
      expect(a.j.result.map((x) => x.hostname)).toEqual(['h1.one-client.test']);
      a = await get('?hostname=one-client.test&per_page=50');
      expect(a.j.result.length).toBe(23);
    });
    test('create answers a pending record with no validation records; the walk goes pending → active by Cloudflare\'s two statuses; delete answers { id }', async () => {
      let a = await get('', API_TOKEN, 'POST', { hostname: CLIENT, ssl: { method: 'http', type: 'dv' } });
      expect([a.status, a.j.success]).toEqual([200, true]);
      expect(a.j.result).toMatchObject({ hostname: CLIENT, status: 'pending', ssl: { status: 'initializing', method: 'http', type: 'dv' } });
      expect(L.RE_CUSTOM_HOSTNAME_ID.test(a.j.result.id)).toBe(true);
      expect(JSON.stringify(a.j.result)).not.toMatch(/validation_records|ownership_verification/);
      const rec = pz.saas.hostnames[0];
      expect([stub.walk(rec), stub.walk(rec), stub.walk(rec), stub.walk(rec)]).toEqual([['pending', 'pending_validation'], ['active', 'pending_validation'], ['active', 'active'], ['active', 'active']]);
      expect((await get('', API_TOKEN, 'POST', { hostname: CLIENT })).status).toBe(409);
      expect((await get('', API_TOKEN, 'POST', {})).status).toBe(400);
      a = await get('/' + rec.id);
      expect(a.j.result).toMatchObject({ id: rec.id, status: 'active' });
      a = await get('/' + rec.id, API_TOKEN, 'DELETE');
      expect([a.status, a.j.result]).toEqual([200, { id: rec.id }]);
      expect(pz.saas.hostnames).toEqual([]);
      expect((await get('/' + rec.id)).status).toBe(404);
    });
    test('every call needs the zone\'s own API token: wrangler\'s, a wrong one or none is a 403', async () => {
      for (const p of ['', '/quota', '/fallback_origin']) {
        expect([(await get(p, TOKEN)).status, (await get(p, 'x')).status, (await get(p)).status]).toEqual([403, 403, 200]);
      }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Hosts-routes S5d — a zone's records against a saved export. Every record
// here is made up (firm.test, 192.0.2.x, *.mail.test): the repo is public and
// a real zone names every service a firm uses.
// ─────────────────────────────────────────────────────────────────────────────
describe('a saved export of a DNS zone (scripts/front-door/zoneExport.js)', () => {
  const Z = require('../scripts/front-door/zoneExport');
  const rec = (type, name, content, more = {}) => ({ type, name, content, ...more });
  const n = (type, name, content, more) => Z.normalize(rec(type, name, content, more));

  test('what is compared: names without case or a trailing dot, a TXT as its text, an IPv6 address canonical, targets as names — and never the TTL', () => {
    expect(n('a', 'WWW.Firm.Test.', ' 192.0.2.10 ')).toEqual({ type: 'A', name: 'www.firm.test', content: '192.0.2.10', priority: null, ttl: null });
    expect(n('CNAME', 'link.firm.test', 'Short.Links.Test.').content).toBe('short.links.test');
    expect(n('NS', 'sub.firm.test', 'NS1.Elsewhere.Test.').content).toBe('ns1.elsewhere.test');
    expect(n('MX', 'firm.test', 'MX1.Mail.Test.', { priority: '10' })).toMatchObject({ content: 'mx1.mail.test', priority: 10 });
    expect(n('AAAA', 'v6.firm.test', '2001:0DB8:0000:0000:0000:0000:0000:0001').content).toBe('2001:db8::1');
    expect(n('AAAA', 'v6.firm.test', 'not-an-address').content).toBe('not-an-address');
    expect(n('SRV', '_sip._tcp.firm.test', '10  5 5060   SIP.Voice.Test.').content).toBe('10 5 5060 sip.voice.test');
    expect(n('CAA', 'firm.test', '0 issue "ca.test"').content).toBe('0 issue "ca.test"');
    // a priority is an MX record's; a TTL is carried and is no part of the key
    expect(n('A', 'firm.test', '192.0.2.10', { priority: 5 }).priority).toBe(null);
    expect(Z.keyOf(n('A', 'firm.test', '192.0.2.10', { ttl: 60 }))).toBe(Z.keyOf(n('A', 'firm.test', '192.0.2.10', { ttl: 3600 })));
    expect(Z.keyOf(n('MX', 'firm.test', 'mx.mail.test', { priority: 1 }))).not.toBe(Z.keyOf(n('MX', 'firm.test', 'mx.mail.test', { priority: 5 })));
    expect(Z.keyOf(n('A', 'firm.test', '192.0.2.10'))).not.toBe(Z.keyOf(n('A', 'firm.test', '192.0.2.11')));
    expect(Z.keyOf(n('A', 'a.firm.test', '192.0.2.10'))).not.toBe(Z.keyOf(n('A', 'b.firm.test', '192.0.2.10')));
    expect(Z.keyOf(n('A', 'firm.test', 'x'))).not.toBe(Z.keyOf(n('TXT', 'firm.test', 'x')));
  });

  test('a TXT: one value however its strings are cut and quoted; a text that only starts with a quote stands as it is', () => {
    const long = 'k=rsa; p=' + 'A'.repeat(300);
    const cut = `"${long.slice(0, 255)}" "${long.slice(255)}"`;
    expect(Z.txtValue(cut)).toBe(long);
    expect(Z.txtValue(`"${long.slice(0, 255)}"\t"${long.slice(255)}"`)).toBe(long);
    expect(Z.txtValue('"v=spf1 include:_spf.mail.test ~all"')).toBe('v=spf1 include:_spf.mail.test ~all');
    expect(Z.txtValue('v=spf1 include:_spf.mail.test ~all')).toBe('v=spf1 include:_spf.mail.test ~all');
    expect(Z.txtValue('"a \\"quoted\\" word and a \\\\"')).toBe('a "quoted" word and a \\');
    expect(Z.txtValue('"unclosed')).toBe('"unclosed');
    expect(Z.txtValue('"a" b')).toBe('"a" b');
    expect(Z.txtValue('  "a"  ')).toBe('a');
    expect(Z.keyOf(n('TXT', 'k._domainkey.firm.test', cut))).toBe(Z.keyOf(n('TXT', 'k._domainkey.firm.test', long)));
    // a TXT keeps its case and its inner spaces
    expect(n('TXT', 'firm.test', 'V=SPF1  A').content).toBe('V=SPF1  A');
  });

  test('what a resolver answers, as records: A / AAAA / CNAME / NS lists, MX objects, TXT chunk lists; SRV and CAA are not read', () => {
    expect(Z.fromResolver('A', 'Firm.Test', ['192.0.2.10', '192.0.2.11']).map((x) => [x.name, x.content])).toEqual([['firm.test', '192.0.2.10'], ['firm.test', '192.0.2.11']]);
    expect(Z.fromResolver('AAAA', 'v6.firm.test', ['2001:db8:0:0:0:0:0:1'])[0].content).toBe('2001:db8::1');
    expect(Z.fromResolver('CNAME', 'link.firm.test', ['Short.Links.Test'])[0].content).toBe('short.links.test');
    expect(Z.fromResolver('MX', 'firm.test', [{ exchange: 'MX1.mail.test', priority: 10 }])[0]).toMatchObject({ content: 'mx1.mail.test', priority: 10 });
    expect(Z.fromResolver('TXT', 'firm.test', [['ab', 'cd'], ['"e"']]).map((x) => x.content)).toEqual(['abcd', '"e"']);
    expect(Z.fromResolver('NS', 'sub.firm.test', ['ns1.elsewhere.test.'])[0].content).toBe('ns1.elsewhere.test');
    expect(Z.fromResolver('A', 'firm.test', undefined)).toEqual([]);
    expect([Z.fromResolver('SRV', 'x.firm.test', []), Z.fromResolver('CAA', 'firm.test', [])]).toEqual([null, null]);
    expect([...Z.RESOLVER_TYPES]).toEqual(['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT']);
    expect([...Z.TYPES]).toEqual(['A', 'AAAA', 'CNAME', 'MX', 'NS', 'TXT', 'SRV', 'CAA', 'PTR']);
  });

  const GOOD = () => ({ zone: 'firm.test', records: [rec('A', 'firm.test', '192.0.2.10'), rec('MX', 'firm.test', 'mx.mail.test', { priority: 10, ttl: 300 }), rec('TXT', '_dmarc.firm.test', 'v=DMARC1; p=none'), rec('CNAME', '*.firm.test', 'firm.test')], redirects: [{ name: 'old.firm.test', to: 'http://elsewhere.test', mode: 'Unmasked' }] });

  test('the export, read: normalized records, the redirects apart, redirects optional', () => {
    const ex = Z.readExport(GOOD());
    expect(ex.zone).toBe('firm.test');
    expect(ex.records.map((r) => `${r.type} ${r.name} ${r.priority} ${r.ttl}`)).toEqual(['A firm.test null null', 'MX firm.test 10 300', 'TXT _dmarc.firm.test null null', 'CNAME *.firm.test null null']);
    expect(ex.redirects).toEqual([{ name: 'old.firm.test', to: 'http://elsewhere.test', mode: 'Unmasked', drop: false, reason: null }]);
    const g = GOOD(); delete g.redirects;
    expect(Z.readExport(g).redirects).toEqual([]);
    // an entry that is deliberately not copied carries its mark and its reason; every other entry carries drop: false
    const d = GOOD();
    d.records[2] = { ...d.records[2], drop: true, reason: '  unused\n since 2020 ' };
    d.redirects[0] = { ...d.redirects[0], drop: true, reason: 'r'.repeat(200) };
    const dx = Z.readExport(d);
    expect(dx.records.map((r) => [r.drop, r.reason])).toEqual([[false, null], [false, null], [true, 'unused since 2020'], [false, null]]);
    expect([dx.redirects[0].drop, dx.redirects[0].reason.length]).toEqual([true, 200]);
    expect(Z.readExport(GOOD(), 'Firm.Test.').zone).toBe('firm.test');
  });

  const SECRET_VALUE = 'v=secret-looking-value-9f3a';
  test.each([
    ['not an object', () => [], /^the export is not a JSON object/],
    ['null', () => null, /^the export is not a JSON object/],
    ['a key the format does not know', (g) => ({ ...g, notes: 'x' }), /^the export has a key this format does not know: "notes"$/],
    ['no zone', (g) => ({ ...g, zone: '' }), /^the export names no zone/],
    ['a zone that is one label', (g) => ({ ...g, zone: 'test' }), /^the export names no zone/],
    ['a wildcard for a zone', (g) => ({ ...g, zone: '*.firm.test' }), /^the export names no zone/],
    ['no records', (g) => ({ ...g, records: [] }), /^the export has no "records" list, or an empty one$/],
    ['records that are not a list', (g) => ({ ...g, records: {} }), /^the export has no "records" list/],
    ['a record that is not an object', (g) => ({ ...g, records: ['A firm.test'] }), /^records\[0\] is not an object$/],
    ['a record with an unknown key', (g) => ({ ...g, records: [{ ...g.records[0], proxied: true }] }), /^records\[0\] has a key this format does not know: "proxied"$/],
    ['a type in lower case', (g) => ({ ...g, records: [rec('a', 'firm.test', '192.0.2.10')] }), /^records\[0\]: type is not one of A \| AAAA \| CNAME \| MX \| NS \| TXT \| SRV \| CAA \| PTR \(upper case\)$/],
    ['a type the format does not know', (g) => ({ ...g, records: [rec('SOA', 'firm.test', 'x')] }), /^records\[0\]: type is not one of/],
    ['a name with a trailing dot', (g) => ({ ...g, records: [rec('A', 'firm.test.', '192.0.2.10')] }), /^records\[0\] \(A\): name is not a full lower-case DNS name without a trailing dot$/],
    ['a name in upper case', (g) => ({ ...g, records: [rec('A', 'WWW.firm.test', '192.0.2.10')] }), /^records\[0\] \(A\): name is not a full lower-case DNS name/],
    ['a relative name', (g) => ({ ...g, records: [rec('A', 'www', '192.0.2.10')] }), /^records\[0\] \(A\): name is not a full lower-case DNS name/],
    ['@ for a name', (g) => ({ ...g, records: [rec('A', '@', '192.0.2.10')] }), /^records\[0\] \(A\): name is not a full lower-case DNS name/],
    ['a name of another zone', (g) => ({ ...g, records: [rec('A', 'www.other.test', '192.0.2.10')] }), /^records\[0\] \(A www\.other\.test\): the name is not in the zone firm\.test$/],
    ['a name that only ends like the zone', (g) => ({ ...g, records: [rec('A', 'notfirm.test', '192.0.2.10')] }), /the name is not in the zone firm\.test$/],
    ['no content', (g) => ({ ...g, records: [rec('A', 'firm.test', '  ')] }), /^records\[0\] \(A firm\.test\): content is missing or empty$/],
    ['content that is not text', (g) => ({ ...g, records: [rec('A', 'firm.test', 7)] }), /content is missing or empty$/],
    ['an MX without a priority', (g) => ({ ...g, records: [rec('MX', 'firm.test', 'mx.mail.test')] }), /^records\[0\] \(MX firm\.test\): priority is required for an MX record, a whole number 0–65535$/],
    ['an MX with a priority as text', (g) => ({ ...g, records: [rec('MX', 'firm.test', 'mx.mail.test', { priority: '10' })] }), /priority is required for an MX record/],
    ['an MX with a priority out of range', (g) => ({ ...g, records: [rec('MX', 'firm.test', 'mx.mail.test', { priority: 65536 })] }), /priority is required for an MX record/],
    ['a priority on an A record', (g) => ({ ...g, records: [rec('A', 'firm.test', '192.0.2.10', { priority: 1 })] }), /^records\[0\] \(A firm\.test\): priority belongs to MX records only$/],
    ['a TTL of zero', (g) => ({ ...g, records: [rec('A', 'firm.test', '192.0.2.10', { ttl: 0 })] }), /^records\[0\] \(A firm\.test\): ttl is seconds, a whole number/],
    ['a TTL as text', (g) => ({ ...g, records: [rec('A', 'firm.test', '192.0.2.10', { ttl: '5 min' })] }), /ttl is seconds, a whole number/],
    ['the same record twice (its TTL aside, its case aside)', (g) => ({ ...g, records: [rec('TXT', 'firm.test', SECRET_VALUE), rec('TXT', 'firm.test', `"${SECRET_VALUE}"`, { ttl: 60 })] }), /^the export lists the same record twice: TXT firm\.test$/],
    ['redirects that are not a list', (g) => ({ ...g, redirects: {} }), /^"redirects" is not a list$/],
    ['a redirect with an unknown key', (g) => ({ ...g, redirects: [{ name: 'old.firm.test', to: 'http://x.test', code: 301 }] }), /^redirects\[0\] has a key this format does not know: "code"$/],
    ['a redirect of another zone', (g) => ({ ...g, redirects: [{ name: 'old.other.test', to: 'http://x.test' }] }), /^redirects\[0\]: name is not a full lower-case DNS name in the zone firm\.test$/],
    ['a redirect to nowhere', (g) => ({ ...g, redirects: [{ name: 'old.firm.test', to: ' ' }] }), /^redirects\[0\] \(old\.firm\.test\): "to" is missing$/],
    ['drop: false', (g) => ({ ...g, records: [rec('A', 'firm.test', '192.0.2.10', { drop: false })] }), /^records\[0\] \(A firm\.test\): "drop" is true or left out$/],
    ['drop as text', (g) => ({ ...g, records: [rec('A', 'firm.test', '192.0.2.10', { drop: 'true', reason: 'x' })] }), /^records\[0\] \(A firm\.test\): "drop" is true or left out — a "reason" belongs to a dropped entry only$/],
    ['a reason on a record that is not dropped', (g) => ({ ...g, records: [rec('A', 'firm.test', '192.0.2.10', { reason: 'x' })] }), /a "reason" belongs to a dropped entry only$/],
    ['dropped without a reason', (g) => ({ ...g, records: [rec('A', 'firm.test', '192.0.2.10', { drop: true })] }), /^records\[0\] \(A firm\.test\): a dropped entry says why — "reason": a few words \(at most 200 characters\)$/],
    ['dropped with an empty reason', (g) => ({ ...g, records: [rec('A', 'firm.test', '192.0.2.10', { drop: true, reason: '  ' })] }), /a dropped entry says why/],
    ['dropped with a reason that is not text', (g) => ({ ...g, records: [rec('A', 'firm.test', '192.0.2.10', { drop: true, reason: 7 })] }), /a dropped entry says why/],
    ['dropped with a reason of 201 characters', (g) => ({ ...g, records: [rec('A', 'firm.test', '192.0.2.10', { drop: true, reason: 'r'.repeat(201) })] }), /a dropped entry says why/],
    ['a dropped redirect without a reason', (g) => ({ ...g, redirects: [{ name: 'old.firm.test', to: 'http://x.test', drop: true }] }), /^redirects\[0\] \(old\.firm\.test\): a dropped entry says why/],
  ])('the export is refused, naming the place and never a value: %s', (_n, bend, re) => {
    let e = null;
    try { Z.readExport(bend(GOOD())); } catch (x) { e = x; }
    expect(e).not.toBeNull();
    expect(e.message).toMatch(re);
    expect(e.message).not.toContain(SECRET_VALUE);
    expect(e.message).not.toContain('192.0.2.10');
  });

  test('--zone must be the file\'s own zone', () => {
    expect(() => Z.readExport(GOOD(), 'other.test')).toThrow(/^--zone names other\.test and the export is of firm\.test — one of them is the wrong file$/);
  });

  test('compare: missing, extra, and a TTL that differs only where both sides state one — a record that differs is one of each', () => {
    const want = [n('A', 'firm.test', '192.0.2.10', { ttl: 300 }), n('A', 'www.firm.test', '192.0.2.10'), n('MX', 'firm.test', 'mx.mail.test', { priority: 10, ttl: 300 }), n('TXT', 'firm.test', 'one')];
    const have = [n('A', 'firm.test', '192.0.2.10', { ttl: 3600 }), n('A', 'www.firm.test', '192.0.2.99', { ttl: 300 }), n('MX', 'firm.test', 'mx.mail.test', { priority: 10 }), n('CNAME', 'new.firm.test', 'x.test')];
    const c = Z.compare(want, have);
    expect(c.missing.map(Z.setOf)).toEqual(['A www.firm.test', 'TXT firm.test']);
    expect(c.extra.map(Z.setOf)).toEqual(['A www.firm.test', 'CNAME new.firm.test']);
    expect(c.ttl.map((t) => [Z.setOf(t.rec), t.want, t.have])).toEqual([['A firm.test', 300, 3600]]);
    expect(Z.compare(want, want)).toEqual({ missing: [], extra: [], ttl: [] });
    expect(Z.compare([], [])).toEqual({ missing: [], extra: [], ttl: [] });
  });

  test('a name that ends in <zone>.<zone> is dead at the old host; as written it would land one zone name short', () => {
    const recs = [n('A', 'firm.test', '192.0.2.10'), n('CNAME', 'firm.test.firm.test', 'x.test'), n('TXT', 'k._domainkey.firm.test.firm.test', 'v'), n('A', 'xfirm.test.firm.test', '192.0.2.1'), n('A', 'firm.test.other.firm.test', '192.0.2.2')];
    const dead = Z.deadNames(recs, 'firm.test');
    expect(dead.map((d) => d.name)).toEqual(['firm.test.firm.test', 'k._domainkey.firm.test.firm.test']);
    expect(dead.map((d) => Z.asWritten(d, 'firm.test'))).toEqual(['firm.test', 'k._domainkey.firm.test']);
    expect([Z.inZone('firm.test', 'firm.test'), Z.inZone('a.firm.test', 'firm.test'), Z.inZone('afirm.test', 'firm.test'), Z.inZone('test', 'firm.test')]).toEqual([true, true, false, false]);
  });

  // ── the Markdown form ──
  const MD = [
    '# DNS records — firm.test',
    '',
    'Copied by hand from the registrar\'s page.',
    '',
    '## Host records',
    '',
    '| Type | Host | Value | TTL |',
    '|---|---|---|---|',
    '| A | @ | `192.0.2.10` | Automatic |',
    '| A | www | 192.0.2.10 | 5 min |',
    '| CNAME | LINK | `short.links.test.` | 30 min |',
    '| CNAME | firm.test | `pages.host.test` | 1800 |',
    '| TXT | @ | `v=spf1 include:_spf.mail.test ~all` | 1 hour |',
    '| TXT | sel._domainkey | see below | Automatic |',
    '| TXT | sel._domainkey.firm.test | `v=DKIM1; k=rsa; p=DEAD` | 1 day |',
    '| NS | sub | `ns1.elsewhere.test` | 60 sec |',
    '',
    '`sel._domainkey` TXT value:',
    '',
    '```',
    'v=DKIM1; k=rsa; p=AAAABBBBCCCC',
    '```',
    '',
    '## Mail',
    '',
    '| Type | Host | Value | Priority | TTL |',
    '|:--|:--|:--|--:|:--|',
    '| MX | @ | `mx1.mail.test` | 1 | Automatic |',
    '| MX | @ | `mx2.mail.test` | 5 |  |',
    '',
    '## Redirects',
    '',
    '| Host | Destination | Mode |',
    '|---|---|---|',
    '| * | `http://www.firm.test` | Unmasked |',
    '',
  ].join('\n');

  test('the tables, converted: the zone from the heading, @ the apex, backticks off, "see below" from its block, TTL words as seconds, MX priorities, redirects apart', () => {
    const obj = Z.fromMarkdown(MD);
    expect(obj.zone).toBe('firm.test');
    expect(obj.records).toEqual([
      { type: 'A', name: 'firm.test', content: '192.0.2.10' },
      { type: 'A', name: 'www.firm.test', content: '192.0.2.10', ttl: 300 },
      { type: 'CNAME', name: 'link.firm.test', content: 'short.links.test.', ttl: 1800 },
      { type: 'CNAME', name: 'firm.test.firm.test', content: 'pages.host.test', ttl: 1800 },
      { type: 'TXT', name: 'firm.test', content: 'v=spf1 include:_spf.mail.test ~all', ttl: 3600 },
      { type: 'TXT', name: 'sel._domainkey.firm.test', content: 'v=DKIM1; k=rsa; p=AAAABBBBCCCC' },
      { type: 'TXT', name: 'sel._domainkey.firm.test.firm.test', content: 'v=DKIM1; k=rsa; p=DEAD', ttl: 86400 },
      { type: 'NS', name: 'sub.firm.test', content: 'ns1.elsewhere.test', ttl: 60 },
      { type: 'MX', name: 'firm.test', content: 'mx1.mail.test', priority: 1 },
      { type: 'MX', name: 'firm.test', content: 'mx2.mail.test', priority: 5 },
    ]);
    expect(obj.redirects).toEqual([{ name: '*.firm.test', to: 'http://www.firm.test', mode: 'Unmasked' }]);
    // what it makes is an export the stage reads
    const ex = Z.readExport(obj);
    expect(ex.records).toHaveLength(10);
    // THE LANDMINE: a host typed as a full name had the zone appended at the registrar — dead there, and named so
    expect(Z.deadNames(ex.records, ex.zone).map((d) => `${d.type} ${d.name} → as written ${Z.asWritten(d, ex.zone)}`)).toEqual(['CNAME firm.test.firm.test → as written firm.test', 'TXT sel._domainkey.firm.test.firm.test → as written sel._domainkey.firm.test']);
  });

  test('the zone is ALWAYS appended to a host — a name is never guessed to be full; --zone overrides the heading', () => {
    const one = (host, zone) => Z.fromMarkdown(`| Type | Host | Value | TTL |\n|---|---|---|---|\n| A | ${host} | 192.0.2.1 | |\n`, { zone }).records[0].name;
    expect([one('@', 'firm.test'), one('www', 'firm.test'), one('firm.test', 'firm.test'), one('a.firm.test', 'firm.test'), one('`WWW`', 'Firm.Test.')]).toEqual(['firm.test', 'www.firm.test', 'firm.test.firm.test', 'a.firm.test.firm.test', 'www.firm.test']);
    expect(Z.fromMarkdown(MD, { zone: 'other.test' }).records[1].name).toBe('www.other.test');
  });

  test.each([
    ['no heading and no --zone', '| Type | Host | Value | TTL |\n|---|---|---|---|\n| A | @ | 192.0.2.1 | |\n', /^no zone: pass --zone <name>, or start the file with a heading that ends in the zone's name$/],
    ['no record table', '# x — firm.test\n\nnothing here\n', /^no record table found \(a header with Type, Host and Value\)$/],
    ['a table it does not know', '# firm.test\n\n| Name | Thing |\n|---|---|\n| a | b |\n', /^line 3: a table starts here with a row that is not a header this converter knows — Type \| Host \| Value \[\| Priority\] \[\| TTL\], or Host \| Destination \[\| Mode\]\. A row after a blank or a note line has lost its header: close the gap$/],
    ['a value with a bar in it', '# firm.test\n\n| Type | Host | Value | TTL |\n|---|---|---|---|\n| TXT | @ | a|b | |\n', /^line 5: 5 cells under a header of 4 — a "\|" inside a value cannot be read; put the value in a block below$/],
    ['"see below" and no block', '# firm.test\n\n| Type | Host | Value | TTL |\n|---|---|---|---|\n| TXT | k | see below | |\n', /^line 5: "see below", and no block "`k` TXT value:" follows$/],
    ['a TTL it cannot read', '# firm.test\n\n| Type | Host | Value | TTL |\n|---|---|---|---|\n| A | @ | 192.0.2.1 | soon |\n', /^line 5: a TTL this converter cannot read \("soon"\)$/],
    ['a priority that is not a number', '# firm.test\n\n| Type | Host | Value | Priority | TTL |\n|---|---|---|---|---|\n| MX | @ | mx.mail.test | high | |\n', /^line 5: the priority is not a number$/],
  ])('the converter refuses, naming the line: %s', (_n, md, re) => {
    expect(() => Z.fromMarkdown(md)).toThrow(re);
  });

  // ── a row it would skip is a record nobody copies: strict, and loud ──
  const T = '# firm.test\n\n| Type | Host | Value | TTL |\n|---|---|---|---|\n';
  const BLOCK = (host, type, ...body) => `\n\`${host}\` ${type} value:\n\n\`\`\`\n${body.join('\n')}\n\`\`\`\n`;
  test.each([
    ['a lone row after a blank line inside a table (it was taken for a header and vanished)', T + '| A | @ | 192.0.2.1 | |\n\n| MX | @ | mx.mail.test | |\n', /^line 7: a table starts here with a row that is not a header/],
    ['a row after a note line inside a table', T + '| A | @ | 192.0.2.1 | |\n(mail)\n| TXT | @ | x | |\n', /^line 7: a table starts here with a row that is not a header/],
    ['a table whose rows do not start with "|"', '# firm.test\n\nType | Host | Value | TTL\n---|---|---|---\nA | @ | 192.0.2.1 |\n', /^line 3: a line that looks like a table row and does not start with "\|" — it would be skipped\. Start every row of a table with "\|"$/],
    ['a row without spaces round its bars, outside a table', T + '| A | @ | 192.0.2.1 | |\n\nA|www|192.0.2.1|\n', /^line 7: a line that looks like a table row/],
    ['a header with a column it does not know', '# firm.test\n\n| Type | Host | Value | Notes |\n|---|---|---|---|\n| A | @ | 192.0.2.1 | x |\n', /^line 3: a table starts here with a row that is not a header/],
    ['a header that names a column twice', '# firm.test\n\n| Type | Host | Value | Value |\n|---|---|---|---|\n| A | @ | 192.0.2.1 | x |\n', /^line 3: a table starts here with a row that is not a header/],
    ['a table that starts with its rule', '# firm.test\n\n|---|---|---|---|\n| A | @ | 192.0.2.1 | |\n', /^line 3: a table starts here with a row that is not a header/],
    ['a header with no row under it', T + '\ntext\n', /^line 3: a table header with no row under it$/],
    ['a header with no row, at the end of the file', T, /^line 3: a table header with no row under it$/],
    ['a row straight under a header', '# firm.test\n\n| Type | Host | Value | TTL |\n| A | @ | 192.0.2.1 | |\n', /^line 4: a row straight under a header — the rule line \(\|---\|---\|\) is missing$/],
    ['a second rule line', T + '| A | @ | 192.0.2.1 | |\n|---|---|---|---|\n', /^line 6: a second rule line in one table$/],
    ['a redirect table with a row that has no destination', '# firm.test\n\n| Host | Destination | Mode |\n|---|---|---|\n| * |  | Masked |\n' + T.slice(13) + '| A | @ | 192.0.2.1 | |\n', /^line 5: no destination$/],
    ['a value block no row uses', T + '| TXT | k | `v=1` | |\n' + BLOCK('k', 'TXT', 'v=2'), /^line 7: the value block for TXT k is used by no row — no row of that type and host says "see below"$/],
    ['a value block for another type than its row', T + '| TXT | k | see below | |\n' + BLOCK('k', 'CNAME', 'x.test'), /^line 5: "see below", and no block "`k` TXT value:" follows$/],
    ['a second value block for one row', T + '| TXT | k | see below | |\n' + BLOCK('k', 'TXT', 'v=1') + BLOCK('K', 'txt', 'v=2'), /^line 13: a second value block for TXT k$/],
    ['two rows that say "see below" for one block', T + '| TXT | k | see below | |\n| TXT | k | see below | |\n' + BLOCK('k', 'TXT', 'v=1'), /^line 6: "see below" names a value block another row already used \(TXT k\)$/],
    ['a fenced block nothing introduces', T + '| A | @ | 192.0.2.1 | |\n\n```\nv=stray\n```\n', /^line 7: a fenced block that no line "`<host>` <TYPE> value:" introduces — its value would be read by nothing$/],
    ['"value:" and no block under it', T + '| TXT | k | see below | |\n\n`k` TXT value:\n\nv=1\n', /^line 7: "value:" and no fenced block \(```\) under it$/],
    ['a block that is never closed', T + '| TXT | k | see below | |\n\n`k` TXT value:\n```\nv=1\n', /^line 8: a fenced block that is never closed$/],
    ['an empty block', T + '| TXT | k | see below | |\n' + BLOCK('k', 'TXT', '  '), /^line 9: an empty value block$/],
    ['a value on several lines that is no single run (a space at a line end is a guess)', T + '| TXT | k | see below | |\n' + BLOCK('k', 'TXT', 'v=DKIM1; k=rsa;', 'p=AAAA'), /^line 9: a value on 2 lines that is neither one unbroken base64 run nor a run of quoted strings — how its lines join cannot be known\. Put the value on ONE line$/],
    ['quoted strings mixed with a bare line', T + '| TXT | k | see below | |\n' + BLOCK('k', 'TXT', '"v=1"', 'AAAA'), /^line 9: a value on 2 lines that is neither/],
    ['a host that ends in a dot — absolute or relative?', T + '| A | www.firm.test. | 192.0.2.1 | |\n', /^line 5: the host www\.firm\.test\. ends in a dot — absolute or relative\? .* Rewrite it without the dot, as the old host's page shows it$/],
    ['a block\'s host that ends in a dot', T + '| TXT | k | see below | |\n\n`k.` TXT value:\n\n```\nv=1\n```\n', /^line 7: the host k\. ends in a dot/],
    ['a redirect\'s host that ends in a dot', T + '| A | @ | 192.0.2.1 | |\n\n| Host | Destination |\n|---|---|\n| lnk. | http://x.test |\n', /^line 9: the host lnk\. ends in a dot/],
    ['no host', T + '| A |  | 192.0.2.1 | |\n', /^line 5: no host — write @ for the zone itself$/],
    ['no value', T + '| A | @ |  | |\n', /^line 5: no value$/],
    ['a type it does not know', T + '| ALIAS | @ | x.test | |\n', /^line 5: the type ALIAS is not one of A \| AAAA \| CNAME \| MX \| NS \| TXT \| SRV \| CAA \| PTR$/],
  ])('strict: %s → refused, naming the line', (_n, md, re) => {
    expect(() => Z.fromMarkdown(md)).toThrow(re);
  });

  test('a value block of several lines is joined only where the join cannot be wrong: one base64 run (nothing between), a run of quoted strings (one value)', () => {
    const one = (...body) => Z.readExport(Z.fromMarkdown(T + '| TXT | k | see below | |\n' + BLOCK('k', 'TXT', ...body))).records[0].content;
    expect(one('AAAA', '  BBBB+/', 'CC==')).toBe('AAAABBBB+/CC==');
    expect(one('"v=DKIM1; k=rsa; "', '"p=AAAA"')).toBe('v=DKIM1; k=rsa; p=AAAA');
    expect(one('v=DKIM1; k=rsa; p=AAAA')).toBe('v=DKIM1; k=rsa; p=AAAA');
  });

  test('the two headers, in any column order and any case; everything else is no header', () => {
    expect(['type|host|value', 'value|host|type|ttl|priority', 'host|destination', 'mode|destination|host'].map((h) => Z.headKind(h.split('|')))).toEqual(['records', 'records', 'redirects', 'redirects']);
    expect(['type|host', 'host|value', 'type|host|value|mode', 'host|destination|ttl', 'a|@|192.0.2.1', 'host|destination|destination', 'host'].map((h) => Z.headKind(h.split('|')))).toEqual([null, null, null, null, null, null, null]);
    const md = '# firm.test\n\n| VALUE | Host | TYPE |\n|:--|--:|:-:|\n| 192.0.2.1 | @ | a |\n';
    expect(Z.fromMarkdown(md).records).toEqual([{ type: 'A', name: 'firm.test', content: '192.0.2.1' }]);
  });

  test('TTL words', () => {
    expect(['', 'Automatic', 'auto', '300', '300 s', '5 min', '30 mins', '1 minute', '1 hour', '2 hrs', '1 day', '2 d'].map((t) => Z.ttlOf(t, 'x'))).toEqual([null, null, null, 300, 300, 300, 1800, 60, 3600, 7200, 86400, 172800]);
    expect(() => Z.ttlOf('1 week', 'line 9')).toThrow(/^line 9: a TTL this converter cannot read/);
  });

  describe('as a command', () => {
    const { spawnSync } = require('child_process');
    const CLI = path.join(__dirname, '..', 'scripts', 'front-door', 'zoneExport.js');
    const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH } });
    const dir = () => makeTmpDir('yc-zone-cli-');

    test('writes the JSON the stage reads, prints counts and names — never a value — and names the dead records; an existing file is not overwritten', () => {
      const d = dir();
      const src = path.join(d, 'export.md');
      const dst = path.join(d, 'export.json');
      fs.writeFileSync(src, MD);
      let r = run([src, dst]);
      expect(r.status).toBe(0);
      expect(r.stdout).toMatch(/· zone firm\.test: 10 record\(s\) — A 2, CNAME 2, TXT 3, NS 1, MX 2; 1 redirect\(s\) that are not DNS/);
      expect(r.stdout).toContain('· count each type on the old host\'s own page — every screen of it; mail records often have one of their own — and compare: a row this converter did not get is a record nobody copies');
      expect(r.stdout).toContain(`! CNAME firm.test.firm.test — dead at the old host (the zone was appended to a full name): enter it under this real name, or mark it "drop": true with a "reason" in ${dst} — never as written (firm.test)`);
      expect(r.stdout).toContain('! TXT sel._domainkey.firm.test.firm.test — dead at the old host');
      expect(r.stdout.trimEnd().split('\n').pop()).toBe(`GO — wrote ${dst} (no value was printed). Next: node scripts/frontDoor.js zone --export ${dst}`);
      for (const v of ['192.0.2.10', 'spf1', 'DKIM1', 'mx1.mail.test', 'short.links.test', 'www.firm.test', 'elsewhere']) expect(r.stdout).not.toContain(v);
      expect(Z.readExport(JSON.parse(fs.readFileSync(dst, 'utf8'))).records).toHaveLength(10);
      expect(fs.statSync(dst).mode & 0o077).toBe(0);
      const before = fs.readFileSync(dst, 'utf8');
      r = run([src, dst]);
      expect(r.status).toBe(1);
      expect(r.stdout.trimEnd().split('\n').pop()).toBe(`NO-GO — ${dst} exists — it was not overwritten`);
      expect(fs.readFileSync(dst, 'utf8')).toBe(before);
    });

    test('a file it cannot convert, or wrong arguments: one NO-GO line, exit 1, nothing written', () => {
      const d = dir();
      const src = path.join(d, 'export.md');
      const dst = path.join(d, 'export.json');
      fs.writeFileSync(src, '# firm.test\n\n| Type | Host | Value | TTL |\n|---|---|---|---|\n| MX | @ | mx.mail.test | |\n');
      let r = run([src, dst]);
      expect([r.status, r.stdout.trim()]).toEqual([1, 'NO-GO — records[0] (MX firm.test): priority is required for an MX record, a whole number 0–65535']);
      expect(fs.existsSync(dst)).toBe(false);
      r = run([src]);
      expect([r.status, r.stdout.trim()]).toEqual([1, 'NO-GO — usage: node scripts/front-door/zoneExport.js <export.md> <out.json> [--zone <name>]']);
      r = run([src, dst, '--zone', 'other.test']);
      expect(r.stdout.trim()).toBe('NO-GO — records[0] (MX other.test): priority is required for an MX record, a whole number 0–65535');
    });
  });
});

describe('zone: a zone\'s DNS records at Cloudflare against a saved export — read-only, and nothing is written anywhere', () => {
  const Z = require('../scripts/front-door/zoneExport');
  const ZONE = 'firm.test';
  const ZID = '0a'.repeat(16);
  const API_TOKEN = 'stub-api-token-' + 'Z'.repeat(30);
  const NS = ['ada.ns.cloudflare.test', 'bob.ns.cloudflare.test'];
  const NS_ADDR = { 'ada.ns.cloudflare.test': '198.51.100.1', 'bob.ns.cloudflare.test': '198.51.100.2' };
  const OLD_NS = ['dns1.registrar.test', 'dns2.registrar.test'];
  const OLD_ADDR = { 'dns1.registrar.test': '203.0.113.1', 'dns2.registrar.test': '203.0.113.2' };
  const CF_ADDRS = Object.values(NS_ADDR);
  const OLD_ADDRS = Object.values(OLD_ADDR);
  /** A question put to one of Cloudflare's assigned nameservers / to one of the old host's. */
  const toCf = (servers) => !!servers && CF_ADDRS.includes(servers[0]);
  const toOld = (servers) => !!servers && OLD_ADDRS.includes(servers[0]);
  const none = (name) => { throw Object.assign(new Error('queryX ENODATA ' + name), { code: 'ENODATA' }); };
  const DKIM = 'v=DKIM1; k=rsa; p=' + 'M'.repeat(300);
  const SPF = 'v=spf1 include:_spf.mail.test ~all';
  const rec = (type, name, content, more = {}) => ({ type, name, content, ...more });
  const EXPORT = () => ({
    zone: ZONE,
    records: [
      rec('A', 'firm.test', '192.0.2.10'), rec('A', 'www.firm.test', '192.0.2.10', { ttl: 300 }), rec('AAAA', 'v6.firm.test', '2001:db8::1'),
      rec('CNAME', 'link.firm.test', 'short.links.test'), rec('MX', 'firm.test', 'mx1.mail.test', { priority: 1 }), rec('MX', 'firm.test', 'mx2.mail.test', { priority: 5 }),
      rec('TXT', 'firm.test', SPF), rec('TXT', 'sel._domainkey.firm.test', DKIM), rec('TXT', '_dmarc.firm.test', 'v=DMARC1; p=none'),
    ],
  });
  /** A record as Cloudflare's API lists it: TXT quoted and cut at 255, ttl 1 = automatic, proxied false. */
  const cfOf = (r, more = {}) => {
    let content = r.content;
    if (r.type === 'TXT') { const parts = []; for (let i = 0; i < content.length; i += 255) parts.push(`"${content.slice(i, i + 255)}"`); content = parts.join(' '); }
    return { id: crypto.randomBytes(16).toString('hex'), type: r.type, name: r.name, content, proxied: false, proxiable: ['A', 'AAAA', 'CNAME'].includes(r.type), ttl: 1, ...(r.type === 'MX' ? { priority: r.priority } : {}), ...more };
  };
  /** What a nameserver answers for a set of the records, as node:dns gives it. */
  const answerOf = (records, name, type) => {
    const mine = records.filter((r) => r.type === type && r.name === name);
    if (!mine.length) throw Object.assign(new Error('queryX ENODATA ' + name), { code: 'ENODATA' });
    if (type === 'MX') return mine.map((r) => ({ exchange: r.content, priority: r.priority }));
    if (type === 'TXT') return mine.map((r) => { const parts = []; for (let i = 0; i < r.content.length; i += 255) parts.push(r.content.slice(i, i + 255)); return parts; });
    return mine.map((r) => r.content);
  };

  /**
   * `served`: what Cloudflare's nameservers answer (default: the export). `old`: what the OLD host's answer
   * (default: the export — every record of it, the dead under their doubled names and the dropped alike).
   */
  function zoneWorld({ ex = EXPORT(), cf = null, served = null, old = null, publicNs = OLD_NS, zoneOver = {}, zoneList = null, pages = null, env = { FRONT_DOOR_CF_API_TOKEN: API_TOKEN }, dnsBend = null, raw = null, nsAddr = NS_ADDR, oldAddr = OLD_ADDR } = {}) {
    const d = makeTmpDir('yc-zone-');
    const file = path.join(d, 'export.json');
    fs.writeFileSync(file, raw != null ? raw : JSON.stringify(ex));
    const cfRecords = cf || ex.records.map((r) => cfOf(r));
    const nsRecords = served || ex.records;
    const oldRecords = old || ex.records;
    const requests = [];
    const asked = [];
    const reply = (status, obj) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(obj)) });
    const zones = (url, _owner, opts = {}) => {
      const q = new URL(url).searchParams;
      requests.push({ url, method: opts.method || 'GET', auth: (opts.headers || {}).authorization || null, zones: true });
      if (zoneList) return zoneList(q);
      const hit = q.get('name') === ZONE && q.get('account.id') === ACCOUNT;
      return reply(200, { success: true, result: hit ? [{ id: ZID, name: ZONE, status: 'pending', name_servers: NS, account: { id: ACCOUNT }, ...zoneOver }] : [] });
    };
    const request = async (url, opts = {}) => {
      requests.push({ url, method: opts.method || 'GET', auth: (opts.headers || {}).authorization || null, body: opts.body });
      const u = new URL(url);
      if (u.origin + u.pathname !== `https://api.cloudflare.com/client/v4/zones/${ZID}/dns_records`) return noRequest(url);
      const page = Number(u.searchParams.get('page'));
      const per = Number(u.searchParams.get('per_page'));
      if (pages) return pages(page, per, cfRecords, reply);
      const slice = cfRecords.slice((page - 1) * per, page * per);
      return reply(200, { success: true, result: slice, result_info: { page, per_page: per, count: slice.length, total_count: cfRecords.length, total_pages: Math.max(1, Math.ceil(cfRecords.length / per)) } });
    };
    const dns = async (servers, name, type) => {
      asked.push({ servers, name, type });
      if (dnsBend) { const b = await dnsBend(servers, name, type); if (b !== undefined) return b; }
      if (servers === null) {
        if (type === 'NS' && name === ZONE) return publicNs;
        if (type === 'A' && nsAddr[name]) return [nsAddr[name]];
        if (type === 'A' && oldAddr[name]) return [oldAddr[name]];
        throw Object.assign(new Error('queryA ENOTFOUND ' + name), { code: 'ENOTFOUND' });
      }
      // ONE address a question, always: a resolver holding two asks the second only when the first fails
      expect(servers).toHaveLength(1);
      if (toCf(servers)) return answerOf(nsRecords, name, type);
      if (toOld(servers)) return answerOf(oldRecords, name, type);
      throw new Error('a nameserver nobody named was asked: ' + servers[0]);
    };
    return { file, requests, asked, request, dns, zones, env, dir: d };
  }
  const zone = async (o = {}, more = []) => {
    const w = zoneWorld(o);
    const r = await runMain(['zone', '--export', w.file, ...more, '--config', configFile()], { request: w.request, dns: w.dns, zones: w.zones, env: w.env });
    // the net under every run: read-only — GETs to Cloudflare's API only, the token on each record read, and no
    // value of a TXT record or the token in what was printed (no child and no database: runMain's defaults fail the test)
    for (const q of w.requests) {
      expect(q.method).toBe('GET');
      expect(q.url.startsWith('https://api.cloudflare.com/client/v4/zones')).toBe(true);
      expect(q.body).toBeUndefined();
      expect(q.auth).toBe('Bearer ' + (o.token || API_TOKEN));          // the zone list too: `token` = the one this run is to use
    }
    expect(r.text).not.toContain(API_TOKEN);
    for (const v of [SPF, 'DMARC1', 'MMMMMMMM', 'spf1']) expect(r.text).not.toContain(v);
    expect(fs.readdirSync(w.dir)).toEqual(['export.json']);
    return { ...r, w };
  };
  const marks = (r, m) => r.lines.filter((l) => l.startsWith(`  ${m} `));
  const AGAIN = (w, more = '') => `node scripts/frontDoor.js zone --export ${w.file}${more}`;
  const sets = (list) => [...new Set(list.map((a) => `${a.type} ${a.name}`))].sort();
  const PROBE = /^yc-zone-probe-[0-9a-f]{10}\.firm\.test$/;
  const NOGO = (n, w, more = '') => `NO-GO — ${n} line(s) above are marked ✗ — the old DNS host, the export and the zone firm.test at Cloudflare are not one and the same. Each line says which of them it found wrong: put that right — a line about the old host means the EXPORT is wrong, and nothing is deleted at Cloudflare on its account — then ${AGAIN(w, more)}. Nothing was written anywhere.`;

  test('the old host answers the export, the zone is the export at the API and at each assigned nameserver, the world still asks the old host → GO naming the by-hand look, the registrar\'s change and its slow undo', async () => {
    const r = await zone();
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toBe(`GO — the old DNS host, asked at each of its nameservers, answers the export; and the zone firm.test at Cloudflare is the export, record for record, at the API and at each of its assigned nameservers. The world's NS records do not name Cloudflare yet. Not shown by any question: a record of the old host at a name nobody listed. Nothing was written anywhere. Next: Fred: runbook, "The firm's own hosts (4lsg.com, www)" — the by-hand look at the old host, then the registrar's nameserver change (its undo is slow: read the section first), then ${AGAIN(r.w)}`);
    expect(marks(r, '✗')).toEqual([]);
    expect(marks(r, '!')).toEqual([]);
    expect(r.text).toMatch(/✓ zone firm\.test at Cloudflare\s+in the configured account, status "pending" — the registrar still names the old nameservers; Cloudflare answers only who asks its own/);
    expect(r.text).toMatch(/ {4}assigned nameservers\s+ada\.ns\.cloudflare\.test, bob\.ns\.cloudflare\.test/);
    expect(r.text).toMatch(/✓ records at Cloudflare \(the API\)\s+all 9 live record\(s\) of the export are listed as written, and nothing else is$/m);
    expect(r.text).toMatch(/✓ proxied records\s+none — all 9 record\(s\) are DNS only/);
    expect(r.text).toMatch(/ {4}public NS of firm\.test today\s+dns1\.registrar\.test, dns2\.registrar\.test — NOT Cloudflare's assigned nameservers: the world still asks the old DNS host/);
    expect(r.text).toMatch(/✓ records at the old DNS host \(asked directly\)\s+9 name-and-type set\(s\), each asked of each of 2 address\(es\) of 2 nameserver\(s\) by itself: every answer is the export's — its live and its dropped records, and nothing else at the apex MX, TXT, A, AAAA or at _dmarc$/m);
    expect(r.text).toMatch(/ {4}what no question shows\s+DNS has no "list everything": a record of the old host at a name that neither the export nor Cloudflare's list names is not found here — read every screen of the registrar's DNS page once more/);
    expect(r.text).toMatch(/✓ records at the assigned nameservers \(asked directly\)\s+8 name-and-type set\(s\), each asked of each of 2 address\(es\) of 2 nameserver\(s\) by itself: every answer is the export's$/m);
    expect(r.text).toMatch(/export\s+\S+export\.json: zone firm\.test, 9 record\(s\), 0 redirect\(s\) that are not DNS/);
    expect(r.lines[0]).toBe('front door — zone (read-only)');
    // the lines come in the order they are read: Cloudflare's list, then the old host, then Cloudflare's nameservers
    const at = (re) => r.lines.findIndex((l) => re.test(l));
    expect([at(/records at Cloudflare \(the API\)/), at(/public NS of/), at(/records at the old DNS host/), at(/records at the assigned nameservers/)].every((x, i, a) => x > 0 && (i === 0 || a[i - 1] < x))).toBe(true);
    // the zone was asked for by name and account; the records with the zone's id, one page
    expect(r.w.requests.map((q) => q.url.replace('https://api.cloudflare.com/client/v4', ''))).toEqual([`/zones?name=firm.test&account.id=${ACCOUNT}`, `/zones/${ZID}/dns_records?per_page=100&page=1`]);
    // every record set was asked of EACH assigned nameserver's address by itself — never of this machine's resolver
    const EIGHT = ['A firm.test', 'A www.firm.test', 'AAAA v6.firm.test', 'CNAME link.firm.test', 'MX firm.test', 'TXT _dmarc.firm.test', 'TXT firm.test', 'TXT sel._domainkey.firm.test'];
    for (const addr of CF_ADDRS) expect(sets(r.w.asked.filter((a) => a.servers && a.servers[0] === addr))).toEqual(EIGHT);
    // …and of EACH of the old host's: the export's sets, the apex AAAA it always asks, and a name nobody made
    for (const addr of OLD_ADDRS) {
      const mine = r.w.asked.filter((a) => a.servers && a.servers[0] === addr);
      expect(sets(mine.filter((a) => !PROBE.test(a.name)))).toEqual([...EIGHT, 'AAAA firm.test'].sort());
      expect(mine.filter((a) => PROBE.test(a.name)).map((a) => a.type).sort()).toEqual(['A', 'AAAA', 'CNAME']);
    }
    expect(new Set(r.w.asked.filter((a) => a.servers).map((a) => a.servers[0])).size).toBe(4);
    expect(r.w.asked.filter((a) => a.servers === null).map((a) => `${a.type} ${a.name}`)).toEqual(['NS firm.test', 'A dns1.registrar.test', 'A dns2.registrar.test', 'A ada.ns.cloudflare.test', 'A bob.ns.cloudflare.test']);
  });

  test('the world\'s NS records are Cloudflare\'s assigned ones (in any order, any case) and the zone active → GO saying so', async () => {
    const r = await zone({ publicNs: ['BOB.ns.cloudflare.test.', 'ada.ns.cloudflare.test'], zoneOver: { status: 'active' } });
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toBe(`GO — the zone firm.test at Cloudflare is the export, record for record, at the API and at each of its assigned nameservers; the world's NS records name Cloudflare, so the old DNS host was not asked. Nothing was written anywhere. Next: run it again after every DNS change — ${AGAIN(r.w)}`);
    // nothing names the old host any more: it is not asked, and a line says so — a fact, not a fault
    expect(r.text).toMatch(/^ {4}the old DNS host\s+not asked: the world's NS records name Cloudflare, so nothing names the old host any more — the export is no longer held to it, only Cloudflare to the export$/m);
    expect(r.w.asked.filter((a) => toOld(a.servers))).toEqual([]);
    expect(r.w.asked.some((a) => a.servers === null && /registrar/.test(a.name))).toBe(false);
    expect(r.text).not.toMatch(/what no question shows|records at the old DNS host/);
    expect(r.text).toMatch(/✓ zone firm\.test at Cloudflare\s+in the configured account, status "active"$/m);
    expect(r.text).toMatch(/public NS of firm\.test today\s+ada\.ns\.cloudflare\.test, bob\.ns\.cloudflare\.test — Cloudflare's assigned nameservers: the world asks Cloudflare/);
  });

  test.each([
    ['one of the two is another nameserver', ['ada.ns.cloudflare.test', 'dns2.registrar.test'], ['203.0.113.2']],
    ['a third stands beside them', [...NS, 'dns1.registrar.test'], ['203.0.113.1']],
  ])('the world\'s NS records are not exactly the assigned ones (%s): the nameserver that is not Cloudflare\'s is the old host, and it is asked — GO "do not name Cloudflare yet"', async (_n, publicNs, oldAsked) => {
    const r = await zone({ publicNs });
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toMatch(/The world's NS records do not name Cloudflare yet/);
    expect(r.text).toMatch(/NOT Cloudflare's assigned nameservers/);
    expect([...new Set(r.w.asked.filter((a) => toOld(a.servers)).map((a) => a.servers[0]))]).toEqual(oldAsked);
    expect(r.text).toMatch(/each asked of each of 1 address\(es\) of 1 nameserver\(s\) by itself: every answer is the export's — its live/);
  });

  test.each([
    ['only one of Cloudflare\'s', ['ada.ns.cloudflare.test']],
    ['none', []],
  ])('the world\'s NS records name no nameserver but Cloudflare\'s, and not all of those (%s): nothing names the old host → a ✗ and NO-GO, never a GO on the export\'s word', async (_n, publicNs) => {
    const r = await zone({ publicNs });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ the old DNS host\s+NOT ASKED: the public NS records name no nameserver but Cloudflare's, and not all of Cloudflare's — nothing names the old host\. The export is not shown to be what it answers$/m);
    expect(r.verdicts[0]).toBe(NOGO(1, r.w));
  });

  test('the public NS lookup fails: the old host cannot be found → a ✗ and NO-GO — never "the world asks Cloudflare", never a GO', async () => {
    const r = await zone({ dnsBend: (servers, name, type) => { if (servers === null && type === 'NS') throw Object.assign(new Error('x'), { code: 'ESERVFAIL' }); } });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/! public NS of firm\.test today\s+unread \(ESERVFAIL\)/);
    expect(r.text).toMatch(/✗ the old DNS host\s+NOT ASKED: the zone's public NS records were not read \(the line above\), so its nameservers are not known — the export is not shown to be what the old host answers$/m);
    expect(r.text).not.toMatch(/the world asks Cloudflare/);
  });

  // ── (o) the old DNS host: the export is a hand-made copy, and only the old host can say it is right ──
  test('a record the export LEFT OUT and Cloudflare\'s scan missed too — the registrar\'s separate mail screen: the old host answers it → ✗ at the old host, NO-GO, though Cloudflare is the export record for record', async () => {
    const full = EXPORT();
    const ex = { ...full, records: full.records.filter((x) => x.type !== 'MX') };          // nobody copied the mail screen
    const r = await zone({ ex, old: full.records });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✓ records at Cloudflare \(the API\)\s+all 7 live record\(s\)/);
    expect(r.text).toMatch(/✓ records at the assigned nameservers/);
    expect(r.text).toMatch(/✗ MX firm\.test\s+at the old DNS host, NOT in the export: 1 mx1\.mail\.test, 5 mx2\.mail\.test — the export is MISSING a record the old host answers \(a registrar keeps mail records on a screen of their own\)\. Add it to the export, then at Cloudflare$/m);
    expect(r.verdicts[0]).toBe(NOGO(1, r.w));
    expect(r.text).not.toMatch(/records at the old DNS host \(asked directly\)/);
  });

  test.each([
    ['the apex TXT (SPF)', (x) => !(x.type === 'TXT' && x.name === 'firm.test'), /✗ TXT firm\.test\s+at the old DNS host, NOT in the export: 1 value\(s\), not shown/],
    ['the _dmarc TXT', (x) => x.name !== '_dmarc.firm.test', /✗ TXT _dmarc\.firm\.test\s+at the old DNS host, NOT in the export: 1 value\(s\), not shown/],
    ['the apex A', (x) => !(x.type === 'A' && x.name === 'firm.test'), /✗ A firm\.test\s+at the old DNS host, NOT in the export: 192\.0\.2\.10/],
  ])('asked whatever the export holds: %s left out of the export and of Cloudflare → ✗ at the old host', async (_n, keep, re) => {
    const full = EXPORT();
    const r = await zone({ ex: { ...full, records: full.records.filter(keep) }, old: full.records });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(re);
    expect(marks(r, '✗')).toHaveLength(1);
  });

  test('the apex AAAA is asked though the export has none: an old host that answers one is a ✗', async () => {
    const ex = EXPORT();
    const r = await zone({ ex, old: [...ex.records, rec('AAAA', 'firm.test', '2001:db8::9')] });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ AAAA firm\.test\s+at the old DNS host, NOT in the export: 2001:db8::9/);
  });

  test('a record MISTYPED in the export (and entered at Cloudflare as mistyped): the old host answers another value → ✗ DIFFERS at the old host; one the old host no longer answers → ✗', async () => {
    const full = EXPORT();
    const ex = EXPORT();
    ex.records[3].content = 'shrot.links.test';                      // CNAME go: a typo, copied faithfully to Cloudflare
    let r = await zone({ ex, old: full.records });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ CNAME link\.firm\.test\s+DIFFERS at the old DNS host: the export has shrot\.links\.test; the old DNS host answers short\.links\.test — the export is not what the old host answers\. Correct the export, and Cloudflare with it$/m);
    expect(marks(r, '✗')).toHaveLength(1);
    r = await zone({ ex: full, old: full.records.filter((x) => x.name !== 'v6.firm.test') });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ AAAA v6\.firm\.test\s+in the export, NOT at the old DNS host: 2001:db8::1 — the old host does not answer it: the export is wrong, or the record was removed since it was made$/m);
  });

  test('a record at a name NOBODY listed — not in the export, not at Cloudflare, not an always-asked set — is not found: the stage says so in its GO and in a line (DNS has no list-everything)', async () => {
    const ex = EXPORT();
    const r = await zone({ ex, old: [...ex.records, rec('A', 'forgotten.firm.test', '192.0.2.200')] });
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toContain('Not shown by any question: a record of the old host at a name nobody listed.');
    expect(r.text).toMatch(/what no question shows/);
    expect(r.w.asked.some((a) => a.name === 'forgotten.firm.test')).toBe(false);
  });

  test('each of the old host\'s nameservers is asked by itself: one that answers differently from its sibling is a ✗ naming both; one that does not answer is a ✗ naming it', async () => {
    let r = await zone({ dnsBend: (servers, name, type) => (servers && servers[0] === '203.0.113.2' && type === 'A' && name === 'www.firm.test' ? ['192.0.2.55'] : undefined) });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ A www\.firm\.test\s+the old DNS host's nameservers DISAGREE with each other: dns1\.registrar\.test \(203\.0\.113\.1\) → 192\.0\.2\.10; dns2\.registrar\.test \(203\.0\.113\.2\) → 192\.0\.2\.55$/m);
    expect(marks(r, '✗')).toHaveLength(1);
    r = await zone({ dnsBend: (servers, name, type) => { if (servers && servers[0] === '203.0.113.1' && type === 'MX') throw Object.assign(new Error('x'), { code: 'ETIMEOUT' }); } });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ MX firm\.test\s+the old DNS host's nameservers gave no answer: 1 of the 2 server\(s\) asked — dns1\.registrar\.test \(203\.0\.113\.1\): ETIMEOUT — not shown to be the export's$/m);
    // one says "no record", the other answers: a disagreement too
    r = await zone({ dnsBend: (servers, name, type) => (servers && servers[0] === '203.0.113.1' && type === 'TXT' && name === '_dmarc.firm.test' ? none(name) : undefined) });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ TXT _dmarc\.firm\.test\s+the old DNS host's nameservers DISAGREE with each other: dns1\.registrar\.test \(203\.0\.113\.1\) → no record; dns2\.registrar\.test \(203\.0\.113\.2\) → 1 value\(s\), not shown$/m);
  });

  test('an old nameserver with no address is a ✗ (it was not asked); none with an address: a ✗ and nothing asked of the old host', async () => {
    let r = await zone({ oldAddr: { 'dns1.registrar.test': '203.0.113.1' } });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ old nameserver dns2\.registrar\.test\s+no address was found for it — it was not asked, and what it answers is not known$/m);
    expect(marks(r, '✗')).toHaveLength(1);
    r = await zone({ oldAddr: {} });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ the old DNS host\s+NOT ASKED: no address was found for any of its nameservers — the export is not shown to be what it answers$/m);
    expect(r.w.asked.filter((a) => toOld(a.servers))).toEqual([]);
  });

  test('a delegation and a type the lookup cannot read are a ! at the old host too — by hand, never a ✗ and never a silent pass', async () => {
    const ex = EXPORT();
    ex.records.push(rec('NS', 'sub.firm.test', 'ns1.elsewhere.test'), rec('SRV', '_sip._tcp.firm.test', '10 5 5060 sip.voice.test'));
    const r = await zone({ ex, old: ex.records.filter((x) => x.type !== 'NS') });
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/! delegations at the old host\s+sub\.firm\.test: a nameserver answers a delegation with a referral, which this lookup cannot read — not compared\. Check by hand: dig NS sub\.firm\.test @dns1\.registrar\.test/);
    expect(r.text).toMatch(/! types not asked of the old host\s+SRV _sip\._tcp\.firm\.test — this lookup has no reading for them: compare them by hand with the registrar's page/);
  });

  // ── the old host's stand-ins: a wildcard, and its own redirect server ──
  const wildBend = (addr = '198.18.0.9') => (servers, name, type) => (toOld(servers) && type === 'A' && (PROBE.test(name) || name === 'mail.firm.test') ? [addr] : undefined);
  test('an old host that answers a name nobody made has a wildcard: listed in the export (a redirect at *) it is a fact; NOT listed, a ✗ that says to add it', async () => {
    const withWild = { ...EXPORT(), redirects: [{ name: '*.firm.test', to: 'http://www.target-site.test/', mode: 'Unmasked', drop: true, reason: 'nothing depends on it' }] };
    let r = await zone({ ex: withWild, dnsBend: wildBend() });
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/^ {4}the old DNS host's wildcard\s+it answers a name nobody made \(A yc-zone-probe-[0-9a-f]{10}\.firm\.test\) — the wildcard the export lists; a name below that only this wildcard answers is not taken for a record$/m);
    r = await zone({ dnsBend: wildBend() });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ the old DNS host's wildcard\s+it answers a name nobody made \(A yc-zone-probe-[0-9a-f]{10}\.firm\.test\) and the export lists NO wildcard: add it to the export — a record or a redirect at \*\.firm\.test, with "drop" and a reason if it is not to be copied$/m);
    expect(marks(r, '✗')).toHaveLength(1);
    // a wildcard RECORD of the export counts as listed too
    const ex = EXPORT(); ex.records.push(rec('A', '*.firm.test', '198.18.0.9'));
    r = await zone({ ex, dnsBend: wildBend() });
    expectOneVerdict(r, true);
  });

  test('a record Cloudflare\'s scan read off the old host\'s wildcard: the ✗ at Cloudflare says so — and never "the export is missing it"', async () => {
    const ex = { ...EXPORT(), redirects: [{ name: '*.firm.test', to: 'http://www.target-site.test/', drop: true, reason: 'nothing depends on it' }] };
    const r = await zone({ ex, cf: [...ex.records, rec('A', 'mail.firm.test', '198.18.0.9')].map((x) => cfOf(x)), served: [...ex.records, rec('A', 'mail.firm.test', '198.18.0.9')], dnsBend: wildBend() });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ A mail\.firm\.test\s+at Cloudflare, NOT in the export: 198\.18\.0\.9 — either the export is missing it or Cloudflare's scan invented it\. Answered at the old host: only by its wildcard — Cloudflare's scan read the wildcard; the old host has no such record\. Remove it at Cloudflare unless somebody added it on purpose$/m);
    expect(r.text).toMatch(/^ {4}answered only by the old host's wildcard\s+A mail\.firm\.test — not records of the old host$/m);
    expect(r.text).not.toMatch(/A mail\.firm\.test\s+at the old DNS host, NOT in the export/);
    // the same name answered with ANOTHER address than the wildcard's is a record of the old host: the export is missing it
    const r2 = await zone({ ex, dnsBend: (servers, name, type) => (toOld(servers) && type === 'A' && PROBE.test(name) ? ['198.18.0.9'] : undefined), old: [...ex.records, rec('A', 'mail.firm.test', '192.0.2.77')], cf: [...ex.records, rec('A', 'mail.firm.test', '192.0.2.77')].map((x) => cfOf(x)), served: [...ex.records, rec('A', 'mail.firm.test', '192.0.2.77')] });
    expectOneVerdict(r2, false);
    expect(r2.text).toMatch(/✗ A mail\.firm\.test\s+at the old DNS host, NOT in the export: 192\.0\.2\.77/);
  });

  test('the name of one of the export\'s redirects answers at the old host with its redirect server: listed as a redirect (not DNS), not a ✗ — and a copy of it at Cloudflare is named for what it is', async () => {
    const ex = { ...EXPORT(), redirects: [{ name: 'mailer.firm.test', to: 'https://firm.test/', mode: 'Permanent (301)', drop: true, reason: 'a rule replaces it later' }] };
    const old = [...ex.records, rec('A', 'mailer.firm.test', '198.18.0.7')];
    let r = await zone({ ex, old });
    expectOneVerdict(r, true);
    expect(marks(r, '✗').concat(marks(r, '!'))).toEqual([]);
    expect(r.text).toMatch(/^ {4}redirect names at the old host\s+A mailer\.firm\.test: answers at the old host as a redirect \(not DNS\) — its own redirect server, not a record to copy$/m);
    expect(sets(r.w.asked.filter((a) => toOld(a.servers) && a.name === 'mailer.firm.test'))).toEqual(['A mailer.firm.test', 'AAAA mailer.firm.test', 'CNAME mailer.firm.test']);
    r = await zone({ ex, old, cf: old.map((x) => cfOf(x)), served: old });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ A mailer\.firm\.test\s+at Cloudflare, NOT in the export: 198\.18\.0\.7 — either the export is missing it or Cloudflare's scan invented it\. Answered at the old host: by its redirect server \(not DNS\) — Cloudflare's scan copied that server's address; it is not a record to keep \(the line "redirect …" is the redirect itself\)$/m);
    // a name that is NOT one of the export's redirects gets no such reading
    r = await zone({ ex: EXPORT(), old });
    expectOneVerdict(r, true);                                       // …and is not asked at all: a name nobody listed
    r = await zone({ ex: EXPORT(), old, cf: old.map((x) => cfOf(x)), served: old });
    expect(r.text).toMatch(/✗ A mailer\.firm\.test\s+at the old DNS host, NOT in the export: 198\.18\.0\.7/);
  });

  // ── NS at the zone's apex: each DNS host's own ──
  test('NS records at the zone\'s apex are compared nowhere — in the export (the old host\'s) and at Cloudflare (its own) they differ by design: GO, one line says so, and no nameserver is asked for them', async () => {
    const ex = EXPORT();
    ex.records.push(rec('NS', 'firm.test', 'dns1.registrar.test'), rec('NS', 'firm.test', 'dns2.registrar.test'));
    const cf = [...EXPORT().records, rec('NS', 'firm.test', 'ada.ns.cloudflare.test'), rec('NS', 'firm.test', 'bob.ns.cloudflare.test')].map((x) => cfOf(x));
    const r = await zone({ ex, cf });
    expectOneVerdict(r, true);
    expect(marks(r, '✗').concat(marks(r, '!'))).toEqual([]);
    expect(r.text).toMatch(/^ {4}NS firm\.test\s+not compared anywhere: the zone's own NS records are each DNS host's to manage \(2 in the export, 2 in Cloudflare's list\)$/m);
    expect(r.text).toMatch(/all 9 live record\(s\) of the export are listed as written/);
    expect(r.w.asked.filter((a) => a.servers && a.type === 'NS')).toEqual([]);
    // the line is there when neither side has one
    expect((await zone()).text).toMatch(/NS firm\.test\s+not compared anywhere: .* \(0 in the export, 0 in Cloudflare's list\)/);
  });

  // ── (a) the API's list ──
  test('what Cloudflare lists is compared as records, not as text: case, a trailing dot, a TXT cut and quoted, an expanded IPv6 address and "automatic" TTL are all the export\'s', async () => {
    const ex = EXPORT();
    const cf = ex.records.map((r) => cfOf(r));
    cf[1].name = 'WWW.Firm.Test';
    cf[2].content = '2001:0db8:0000:0000:0000:0000:0000:0001';
    cf[3].content = 'Short.Links.Test.';
    cf[4].content = 'MX1.mail.test.';
    cf[6].content = SPF;                                          // unquoted
    const r = await zone({ ex, cf });
    expectOneVerdict(r, true);
    expect(marks(r, '✗').concat(marks(r, '!'))).toEqual([]);
  });

  test('a record of the export missing at Cloudflare, one that differs, and one Cloudflare has that the export does not: each a ✗ naming type and name, and NO-GO', async () => {
    const ex = EXPORT();
    const cf = ex.records.filter((r) => r.name !== 'link.firm.test').map((r) => cfOf(r));
    cf[0].content = '192.0.2.99';                                  // A firm.test differs
    cf.push(cfOf(rec('A', 'mail.firm.test', '192.0.2.77')));       // the import scan's invention
    cf.push(cfOf(rec('TXT', 'firm.test', 'google-site-verification=zzz')));
    const r = await zone({ ex, cf, served: ex.records });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ A firm\.test\s+DIFFERS at Cloudflare: the export has 192\.0\.2\.10; at Cloudflare 192\.0\.2\.99$/m);
    expect(r.text).toMatch(/✗ CNAME link\.firm\.test\s+in the export, NOT at Cloudflare: short\.links\.test$/m);
    // what Cloudflare has beyond the export: the old host was asked, and does not answer it — never a flat "delete it"
    expect(r.text).toMatch(/✗ A mail\.firm\.test\s+at Cloudflare, NOT in the export: 192\.0\.2\.77 — either the export is missing it or Cloudflare's scan invented it\. Answered at the old host: NO — Cloudflare's scan invented it, or somebody added it here\. Remove it at Cloudflare unless it was added on purpose$/m);
    // a TXT is counted, never shown
    expect(r.text).toMatch(/✗ TXT firm\.test\s+at Cloudflare, NOT in the export: 1 value\(s\), not shown — either the export is missing it or Cloudflare's scan invented it\. Answered at the old host: NO — /);
    expect(r.text).not.toContain('google-site-verification');
    expect(r.text).not.toMatch(/records at Cloudflare \(the API\)\s+all/);
    expect(r.text).not.toMatch(/delete it, or add it/);
    expect(r.verdicts[0]).toBe(NOGO(4, r.w));
    // the old host was asked for what Cloudflare alone lists
    expect(r.w.asked.some((a) => toOld(a.servers) && a.type === 'A' && a.name === 'mail.firm.test')).toBe(true);
  });

  test('a record at Cloudflare that the export lacks and the OLD HOST ANSWERS: the export is what is wrong — "YES … do NOT delete it", and the ✗ at the old host that names the export', async () => {
    const ex = EXPORT();
    const more = [rec('A', 'mail.firm.test', '192.0.2.77'), rec('TXT', 'firm.test', 'site-verification=q1'), rec('TXT', 'firm.test', 'other-verification=q2')];
    const all = [...ex.records, ...more];
    // the scan found all three; the old host answers the A and ONE of the two TXT
    const r = await zone({ ex, cf: all.map((x) => cfOf(x)), served: all, old: all.filter((x) => x.content !== 'other-verification=q2') });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ A mail\.firm\.test\s+at Cloudflare, NOT in the export: 192\.0\.2\.77 — either the export is missing it or Cloudflare's scan invented it\. Answered at the old host: YES — the export is missing it\. Add it to the export; do NOT delete it$/m);
    expect(r.text).toMatch(/✗ A mail\.firm\.test\s+at the old DNS host, NOT in the export: 192\.0\.2\.77 — the export is MISSING a record the old host answers/);
    expect(r.text).toMatch(/✗ TXT firm\.test\s+at Cloudflare, NOT in the export: 2 value\(s\), not shown — either the export is missing it or Cloudflare's scan invented it\. Answered at the old host: 1 of these 2 — the export is missing those \(the line below names the set\); the rest Cloudflare's scan invented$/m);
    expect(r.text).not.toContain('verification=');
  });

  test('…and when the old host gave no single answer for it, the line says NOT KNOWN — never yes, never no', async () => {
    const ex = EXPORT();
    const all = [...ex.records, rec('A', 'mail.firm.test', '192.0.2.77')];
    const r = await zone({ ex, cf: all.map((x) => cfOf(x)), served: all, dnsBend: (servers, name) => { if (toOld(servers) && name === 'mail.firm.test') throw Object.assign(new Error('x'), { code: 'ESERVFAIL' }); } });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ A mail\.firm\.test\s+at Cloudflare, NOT in the export: 192\.0\.2\.77 — either the export is missing it or Cloudflare's scan invented it\. Answered at the old host: NOT KNOWN — it was not asked for this, or gave no single answer \(the lines below\)\. Do not delete it on this line's word$/m);
  });

  test('…and once the world asks Cloudflare the old host is not asked for it: the line says to decide from the registrar\'s page', async () => {
    const ex = EXPORT();
    const all = [...ex.records, rec('A', 'mail.firm.test', '192.0.2.77')];
    const r = await zone({ ex, cf: all.map((x) => cfOf(x)), served: all, publicNs: NS, zoneOver: { status: 'active' } });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ A mail\.firm\.test\s+at Cloudflare, NOT in the export: 192\.0\.2\.77 — either the export is missing it or Cloudflare's scan invented it\. The old host is no longer asked \(the world asks Cloudflare\): decide from the registrar's page$/m);
  });

  test('an MX with another priority is another record: DIFFERS, both shown with their priority', async () => {
    const ex = EXPORT();
    const cf = ex.records.map((r) => cfOf(r));
    cf[5].priority = 10;
    const r = await zone({ ex, cf });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ MX firm\.test\s+DIFFERS at Cloudflare: the export has 5 mx2\.mail\.test; at Cloudflare 10 mx2\.mail\.test$/m);
  });

  test('a TTL that differs is a ! and not a ✗; "automatic" at Cloudflare is 300 s; no TTL in the export is never compared', async () => {
    const ex = EXPORT();
    ex.records[0].ttl = 1800;                                      // A firm.test: export 1800, Cloudflare automatic (300)
    const cf = ex.records.map((r) => cfOf(r));
    cf[1].ttl = 3600;                                              // A www: export 300, Cloudflare 3600
    cf[3].ttl = 60;                                                // CNAME go: the export states none
    const r = await zone({ ex, cf });
    expectOneVerdict(r, true);
    expect(marks(r, '!').map((l) => l.replace(/\s+/g, ' ').trim())).toEqual(['! A firm.test the TTL differs: 1800 s in the export, 300 s at Cloudflare', '! A www.firm.test the TTL differs: 300 s in the export, 3600 s at Cloudflare']);
    expect(marks(r, '✗')).toEqual([]);
  });

  // ── proxied ──
  test('a proxied record nobody named is a ✗; named with --proxied it is the ✓, and its A / AAAA / CNAME are not compared at the nameservers', async () => {
    const ex = EXPORT();
    const cf = ex.records.map((r) => cfOf(r, r.name === 'www.firm.test' ? { proxied: true } : {}));
    let r = await zone({ ex, cf });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ proxied www\.firm\.test\s+a record of this name is PROXIED at Cloudflare and the name was not given with --proxied — third-party targets .* break behind the proxy\. Set it to DNS only, or name it/);
    expect(r.text).not.toMatch(/✓ proxied records/);
    // named: the nameservers answer Cloudflare's own addresses for it, which is what proxied means
    r = await zone({ ex, cf, served: ex.records.map((x) => (x.name === 'www.firm.test' ? { ...x, content: '203.0.113.5' } : x)) }, ['--proxied', 'www.firm.test']);
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/✓ proxied records\s+exactly the names given: www\.firm\.test/);
    expect(r.text).toMatch(/ {4}proxied names\s+A www\.firm\.test: not compared at the nameservers — a proxied name answers Cloudflare's own addresses/);
    expect(r.w.asked.some((a) => toCf(a.servers) && a.name === 'www.firm.test')).toBe(false);
    expect(r.verdicts[0]).toContain(`${AGAIN(r.w)} --proxied www.firm.test`);
  });

  test('a proxied name\'s OTHER record types are still asked of the nameservers: the apex proxied, and its MX answered wrong, is a ✗', async () => {
    const ex = EXPORT();
    const cf = ex.records.map((x) => cfOf(x, x.type === 'A' && x.name === 'firm.test' ? { proxied: true } : {}));
    const served = ex.records.map((x) => (x.content === 'mx2.mail.test' ? { ...x, content: 'mx9.mail.test' } : x));
    let r = await zone({ ex, cf, served }, ['--proxied', 'firm.test']);
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ MX firm\.test\s+DIFFERS at the assigned nameservers: the export has 5 mx2\.mail\.test; at the assigned nameservers 5 mx9\.mail\.test$/m);
    expect(sets(r.w.asked.filter((a) => toCf(a.servers) && a.name === 'firm.test'))).toEqual(['MX firm.test', 'TXT firm.test']);
    r = await zone({ ex, cf }, ['--proxied', 'firm.test']);
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/proxied names\s+A firm\.test: not compared at the nameservers/);
  });

  test('--proxied is the WHOLE set: a name given that is not proxied is a ✗, and a second proxied name not given is a ✗', async () => {
    const ex = EXPORT();
    let r = await zone({ ex }, ['--proxied', 'www.firm.test']);
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ proxied www\.firm\.test\s+given with --proxied, and no record of this name is proxied at Cloudflare/);
    const cf = ex.records.map((x) => cfOf(x, ['www.firm.test', 'link.firm.test'].includes(x.name) ? { proxied: true } : {}));
    r = await zone({ ex, cf }, ['--proxied', 'www.firm.test']);
    expectOneVerdict(r, false);
    expect(marks(r, '✗').map((l) => l.trim().split(/\s{2,}/)[0])).toEqual(['✗ proxied link.firm.test']);
    // only `proxied: true` is proxied — a truthy something else is not
    r = await zone({ ex, cf: ex.records.map((x) => cfOf(x, { proxied: 'false' })) });
    expectOneVerdict(r, true);
  });

  test('--proxied naming a host outside the zone: NO-GO before Cloudflare is asked anything', async () => {
    const r = await zone({}, ['--proxied', 'www.other.test']);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toBe('NO-GO — --proxied names www.other.test, which is not in the zone firm.test. Nothing was asked of Cloudflare');
    expect(r.w.requests).toEqual([]);
    expect(r.w.asked).toEqual([]);
  });

  // ── the registrar's appended zone ──
  const DEAD = rec('CNAME', 'firm.test.firm.test', 'pages.host.test');
  test('a dead name is PROVEN dead at the old host, not assumed: it must answer under the doubled name and NOT under the name as typed — either failing is a ✗ that says the reading is wrong', async () => {
    const ex = EXPORT(); ex.records.push(DEAD);
    // as the export says: answered at firm.test.firm.test, nothing at firm.test
    let r = await zone({ ex });
    expect(marks(r, '✗')).toEqual([]);
    expect(r.text).toMatch(/✓ records at the old DNS host \(asked directly\)\s+11 name-and-type set\(s\), .* every answer is the export's — its live and its dropped records, its 1 dead one\(s\) under the doubled name and not under the name as typed, and nothing else/);
    for (const name of ['firm.test.firm.test', 'firm.test']) expect(r.w.asked.some((a) => toOld(a.servers) && a.type === 'CNAME' && a.name === name)).toBe(true);
    // the old host does not answer it under the doubled name
    r = await zone({ ex, old: ex.records.filter((x) => x !== DEAD) });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ CNAME firm\.test\.firm\.test\s+the export calls this record DEAD at the old host — living under this doubled name — and the old DNS host does NOT answer it here: the reading "the old host appended the zone to a full name" is WRONG for it, or the record is gone\. Read the registrar's page again and correct the export$/m);
    expect(marks(r, '✗')).toHaveLength(1);
    // the old host answers it under the name as typed: it is LIVE
    r = await zone({ ex, old: [...ex.records.filter((x) => x !== DEAD), rec('CNAME', 'firm.test', 'pages.host.test')] });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ CNAME firm\.test\s+the old DNS host ANSWERS here a record the export calls dead \(CNAME firm\.test\.firm\.test\): it is LIVE under the name as it was typed — the reading "the old host appended the zone to a full name" is WRONG for it\. Enter it in the export under this name$/m);
    expect(r.text).toMatch(/✗ CNAME firm\.test\.firm\.test\s+the export calls this record DEAD/);
    expect(r.text).not.toMatch(/CNAME firm\.test\s+at the old DNS host, NOT in the export/);
    // answered under BOTH names: still live as typed
    r = await zone({ ex, old: [...ex.records, rec('CNAME', 'firm.test', 'pages.host.test')] });
    expectOneVerdict(r, false);
    expect(marks(r, '✗').map((l) => l.trim().split(/\s{2,}/)[0])).toEqual(['✗ CNAME firm.test']);
    // another value under the name as typed is not the dead record: an ordinary "export is missing it"
    r = await zone({ ex, old: [...ex.records, rec('CNAME', 'firm.test', 'other.host.test')] });
    expect(r.text).toMatch(/✗ CNAME firm\.test\s+at the old DNS host, NOT in the export: other\.host\.test/);
  });

  test('a dead name of the export (<zone>.<zone>) that is neither at Cloudflare nor marked dropped is a ✗: somebody has to decide', async () => {
    const ex = EXPORT(); ex.records.push(DEAD);
    const r = await zone({ ex, cf: ex.records.filter((x) => x !== DEAD).map((x) => cfOf(x)), served: ex.records.filter((x) => x !== DEAD) });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ CNAME firm\.test\.firm\.test\s+dead at the old host — the zone was appended to a full name there\. It is not at Cloudflare and the export does not mark it dropped: enter it under this real name, or give it "drop": true and a "reason" in the export — never as written \(firm\.test\)$/m);
    expect(r.text).toMatch(/export\s+\S+: zone firm\.test, 10 record\(s\), 1 of them dead at the old host, 0 redirect/);
    expect(r.text).toMatch(/all 9 live record\(s\) of the export are listed as written/);
    expect(r.verdicts[0]).toMatch(/^NO-GO — 1 line\(s\) above are marked ✗/);
  });

  // ── deliberately not copied ──
  const drop = (r, reason = 'dead at the old host, never answered') => ({ ...r, drop: true, reason });
  test('marked "drop" with a reason — a dead record, or a live one: not required at Cloudflare, listed as dropped on purpose (a fact, no ! and no ✗), and GO', async () => {
    const ex = EXPORT();
    ex.records.push(drop(DEAD), drop(rec('TXT', 'old.firm.test', 'v=old-verification-9c1'), 'the service was\n cancelled'));
    const kept = ex.records.filter((x) => !x.drop);
    const r = await zone({ ex, cf: kept.map((x) => cfOf(x)), served: kept });
    expectOneVerdict(r, true);
    expect(marks(r, '✗').concat(marks(r, '!'))).toEqual([]);
    expect(r.text).toMatch(/^ {4}CNAME firm\.test\.firm\.test\s+dropped on purpose \(dead at the old host, never answered\): in the export, not at Cloudflare — it was dead at the old host$/m);
    expect(r.text).toMatch(/^ {4}TXT old\.firm\.test\s+dropped on purpose \(the service was cancelled\): in the export, not at Cloudflare$/m);
    expect(r.text).toMatch(/export\s+\S+: zone firm\.test, 11 record\(s\), 1 of them dead at the old host, 2 marked dropped, 0 redirect/);
    expect(r.text).toMatch(/all 9 live record\(s\) of the export are listed as written/);
    expect(r.text).not.toContain('old-verification');
    // the OLD host was asked for the dropped records — they are its records, and must be there —
    for (const [type, name] of [['TXT', 'old.firm.test'], ['CNAME', 'firm.test.firm.test']]) expect(r.w.asked.some((a) => toOld(a.servers) && a.name === name && a.type === type)).toBe(true);
    // …and Cloudflare's nameservers were not: what is asked there is what is wanted there and what Cloudflare lists
    expect(r.w.asked.some((a) => toCf(a.servers) && ['old.firm.test', 'firm.test.firm.test'].includes(a.name))).toBe(false);
  });

  test('a record marked "drop" is still the OLD host\'s record: one the old host does not answer is a ✗ there', async () => {
    const ex = EXPORT();
    ex.records.push(drop(rec('TXT', 'old.firm.test', 'v=old-verification-9c1'), 'cancelled'));
    const kept = ex.records.filter((x) => !x.drop);
    const r = await zone({ ex, cf: kept.map((x) => cfOf(x)), served: kept, old: kept });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ TXT old\.firm\.test\s+in the export, NOT at the old DNS host: 1 value\(s\), not shown/);
  });

  test('a record marked "drop" that IS at Cloudflare is a ✗ — at the API, and at the nameservers that answer it', async () => {
    const ex = EXPORT();
    ex.records.push(drop(rec('TXT', 'old.firm.test', 'v=old-verification-9c1'), 'cancelled'));
    const r = await zone({ ex });                                                    // copied by mistake: listed and served
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ TXT old\.firm\.test\s+marked "drop" in the export \(cancelled\) and it IS at Cloudflare — delete it there, or take the mark off$/m);
    expect(r.text).toMatch(/✗ TXT old\.firm\.test\s+at the assigned nameservers, NOT in the export: 1 value\(s\), not shown/);
    expect(r.text).not.toMatch(/dropped on purpose/);
    expect(r.text).not.toMatch(/TXT old\.firm\.test\s+at Cloudflare, NOT in the export/);          // one line for it at the API, the one that says why
    expect(marks(r, '✗')).toHaveLength(2);
  });

  test('a dropped dead record entered AS WRITTEN is still the ✗ that names it', async () => {
    const ex = EXPORT(); ex.records.push(drop(DEAD));
    const kept = ex.records.filter((x) => !x.drop);
    const r = await zone({ ex, cf: [...kept.map((x) => cfOf(x)), cfOf(rec('CNAME', 'firm.test', 'pages.host.test'))], served: kept });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ CNAME firm\.test\s+at Cloudflare, NOT in the export: pages\.host\.test — this is a DEAD record of the export entered as written/);
  });

  test('a redirect marked "drop" is a fact with its reason; one that is not is the ! that wants a decision', async () => {
    const ex = { ...EXPORT(), redirects: [{ name: '*.firm.test', to: 'http://www.target-site.test/', mode: 'Unmasked', drop: true, reason: 'nothing depends on it' }, { name: 'mailer.firm.test', to: 'https://firm.test/', mode: 'Permanent (301)' }] };
    const r = await zone({ ex });
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/^ {4}redirect \*\.firm\.test\s+not DNS: the old host redirected this name itself — dropped on purpose \(nothing depends on it\)$/m);
    expect(marks(r, '!').map((l) => l.trim().split(/\s{2,}/)[0])).toEqual(['! redirect mailer.firm.test']);
    expect(r.text).not.toContain('target-site');
  });

  test('…entered at Cloudflare under its real name: a ! saying it is as dead as it was, compared at the nameservers like any record, and GO', async () => {
    const ex = EXPORT(); ex.records.push(DEAD);
    const r = await zone({ ex });
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/! CNAME firm\.test\.firm\.test\s+dead at the old host — .* It is at Cloudflare under this real name: as dead as it was$/m);
    expect(r.w.asked.some((a) => a.servers && a.name === 'firm.test.firm.test' && a.type === 'CNAME')).toBe(true);
    expect(marks(r, '✗')).toEqual([]);
  });

  test('…entered AS WRITTEN lands on the apex: a ✗ that says which dead record it is and where it lived', async () => {
    const ex = EXPORT(); ex.records.push(DEAD);
    const cf = [...ex.records.filter((x) => x !== DEAD).map((x) => cfOf(x)), cfOf(rec('CNAME', 'firm.test', 'pages.host.test'))];
    const r = await zone({ ex, cf, served: ex.records.filter((x) => x !== DEAD) });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ CNAME firm\.test\s+at Cloudflare, NOT in the export: pages\.host\.test — this is a DEAD record of the export entered as written: at the old host it lived at firm\.test\.firm\.test, where nothing asks for it\. Delete it here, or enter it under that real name$/m);
    expect(r.text).not.toMatch(/CNAME firm\.test\s+at Cloudflare, NOT in the export: .*either the export is missing it/);
  });

  test('a redirect of the old host is listed as what DNS does not carry — a !, its target never printed', async () => {
    const ex = { ...EXPORT(), redirects: [{ name: '*.firm.test', to: 'http://www.target-site.test/path', mode: 'Unmasked' }] };
    const r = await zone({ ex });
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/! redirect \*\.firm\.test\s+not DNS: the old host redirected this name itself \(Unmasked\) — it needs a Cloudflare equivalent or a decision; nothing here compares it/);
    expect(r.text).not.toContain('target-site');
  });

  // ── reading the list ──
  test('more records than one page: every page is read, in order, and compared', async () => {
    const ex = EXPORT();
    for (let i = 0; i < 230; i += 1) ex.records.push(rec('A', `h${i}.firm.test`, `192.0.2.${i % 250}`));
    let r = await zone({ ex });
    expectOneVerdict(r, true);
    expect(r.w.requests.filter((q) => !q.zones).map((q) => new URL(q.url).search)).toEqual(['?per_page=100&page=1', '?per_page=100&page=2', '?per_page=100&page=3']);
    expect(r.text).toMatch(/all 239 live record\(s\) of the export are listed as written/);
    // the last page dropped: the missing records are found, not "that was all"
    r = await zone({ ex, pages: (page, per, all, reply) => reply(200, { success: true, result: all.slice((page - 1) * per, page * per), result_info: { total_pages: 2 } }) });
    expectOneVerdict(r, false);
    expect(marks(r, '✗').length).toBeGreaterThanOrEqual(39);
  });

  test.each([
    ['a full page with no paging information', (page, per, all, reply) => reply(200, { success: true, result: all.slice(0, per) }), /^NO-GO — the DNS records of firm\.test could not be read \(a full page with no result_info — whether there are more records was not said\)\. Nothing was compared$/],
    ['a total that is not the number read', (page, per, all, reply) => reply(200, { success: true, result: all.slice(0, 5), result_info: { total_pages: 1, total_count: 6 } }), /could not be read \(Cloudflare counts 6 record\(s\) and 5 were read\)\. Nothing was compared$/],
    ['pages without end', (page, per, all, reply) => reply(200, { success: true, result: [], result_info: { total_pages: 99 } }), /could not be read \(more than 50 pages of DNS records\)/],
    ['the token refused on the records', (page, per, all, reply) => reply(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] }), /could not be read \(HTTP 403: Cloudflare refused the API token — it is not a live token, or it lacks "Zone: Read" and "DNS: Read" on the zone \(the token comes from FRONT_DOOR_CF_API_TOKEN, else CF_FULL_ACCESS_TOKEN\)\)\. Nothing was compared$/],
    ['success false', (page, per, all, reply) => reply(200, { success: false, errors: [{ code: 7003, message: 'no route' }] }), /could not be read \(HTTP 200: 7003 no route\)/],
    ['a result that is not a list', (page, per, all, reply) => reply(200, { success: true, result: {} }), /could not be read \(HTTP 200\)/],
    ['a record with no content', (page, per, all, reply) => reply(200, { success: true, result: [...all.slice(0, 3), { type: 'A', name: 'x.firm.test' }], result_info: { total_pages: 1 } }), /^NO-GO — 1 of the 4 DNS record\(s\) Cloudflare listed carry no type, name or content as text — the list cannot be compared\. Nothing was compared$/],
  ])('the record list is not taken for complete: %s → NO-GO, and no nameserver was asked', async (_n, pages, re) => {
    const ex = EXPORT();
    for (let i = 0; i < 100; i += 1) ex.records.push(rec('A', `h${i}.firm.test`, '192.0.2.1'));
    const r = await zone({ ex, pages });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
    expect(r.w.asked.filter((a) => a.servers !== null)).toEqual([]);
  });

  test('a short page with no paging information is the whole list', async () => {
    const r = await zone({ pages: (page, per, all, reply) => reply(200, { success: true, result: all }) });
    expectOneVerdict(r, true);
    expect(r.w.requests.filter((q) => !q.zones)).toHaveLength(1);
  });

  // ── the zone ──
  const list = (result) => () => ({ status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result })) });
  test.each([
    ['the zone is not in the account', { zoneList: list([]) }, /^NO-GO — firm\.test is not a zone of the configured account \(a1a1…a1a1|^NO-GO — firm\.test is not a zone of the configured account/],
    ['Cloudflare lists only a look-alike', { zoneList: list([{ id: ZID, name: 'xfirm.test', status: 'active', name_servers: NS, account: { id: ACCOUNT } }]) }, /^NO-GO — firm\.test is not a zone of the configured account/],
    ['the zone is listed under another account', { zoneList: list([{ id: ZID, name: ZONE, status: 'active', name_servers: NS, account: { id: OTHER } }]) }, /^NO-GO — Cloudflare lists the zone firm\.test under another account than the configured one .*Nothing was compared$/],
    ['the zone names no account', { zoneList: list([{ id: ZID, name: ZONE, status: 'active', name_servers: NS }]) }, /under another account than the configured one/],
    ['the token is refused', { zoneList: () => ({ status: 403, headers: {}, body: Buffer.from('{"success":false}') }) }, /^NO-GO — Cloudflare did not list the zone firm\.test \(HTTP 403: Cloudflare refused the API token — it is not a live token, or it lacks "Zone: Read" and "DNS: Read" on the zone/],
    ['the list is not a list', { zoneList: list(null) }, /^NO-GO — Cloudflare did not list the zone firm\.test \(HTTP 200\)\. Nothing was compared$/],
  ])('%s: NO-GO, no record read, no nameserver asked', async (_n, o, re) => {
    const r = await zone(o);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
    expect(r.w.requests.filter((q) => !q.zones)).toEqual([]);
    expect(r.w.asked).toEqual([]);
  });

  test('a zone that is neither active nor pending is a ✗; fewer than two assigned nameservers is a ✗ and nothing is asked of them', async () => {
    let r = await zone({ zoneOver: { status: 'moved' } });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ zone firm\.test at Cloudflare\s+in the configured account, status "moved"$/m);
    for (const name_servers of [undefined, [], ['ada.ns.cloudflare.test'], ['ada.ns.cloudflare.test', 'not a name']]) {
      r = await zone({ zoneOver: { name_servers } });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ assigned nameservers\s+Cloudflare's answer names fewer than two \(name_servers\) — what they answer cannot be asked/);
      expect(r.w.asked.filter((a) => toCf(a.servers))).toEqual([]);
      expect(r.w.asked.some((a) => a.servers === null && /cloudflare/.test(a.name))).toBe(false);
      expect(r.text).not.toMatch(/records at the assigned nameservers/);
    }
  });

  // ── (b) the assigned nameservers ──
  test('the nameservers answer something else than the export: a ✗ per set — differs, missing, extra — and NO-GO, though the API list is right', async () => {
    const ex = EXPORT();
    const served = ex.records.filter((x) => x.name !== 'link.firm.test').map((x) => (x.type === 'A' && x.name === 'firm.test' ? { ...x, content: '192.0.2.99' } : x));
    served.push(rec('MX', 'firm.test', 'mx3.mail.test', { priority: 9 }));
    const r = await zone({ ex, served });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✓ records at Cloudflare \(the API\)/);
    expect(r.text).toMatch(/✗ A firm\.test\s+DIFFERS at the assigned nameservers: the export has 192\.0\.2\.10; at the assigned nameservers 192\.0\.2\.99$/m);
    expect(r.text).toMatch(/✗ CNAME link\.firm\.test\s+in the export, NOT at the assigned nameservers: short\.links\.test$/m);
    expect(r.text).toMatch(/✗ MX firm\.test\s+at the assigned nameservers, NOT in the export: 9 mx3\.mail\.test/);
    expect(r.text).not.toMatch(/records at the assigned nameservers \(asked directly\)/);
    expect(r.verdicts[0]).toBe(NOGO(3, r.w));
  });

  test('each assigned nameserver is asked by itself: one that answers differently from its sibling is a ✗ naming both — one resolver holding both would never have asked the second', async () => {
    let r = await zone({ dnsBend: (servers, name, type) => (servers && servers[0] === '198.51.100.2' && type === 'A' && name === 'firm.test' ? ['192.0.2.99'] : undefined) });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ A firm\.test\s+the assigned nameservers DISAGREE with each other: ada\.ns\.cloudflare\.test \(198\.51\.100\.1\) → 192\.0\.2\.10; bob\.ns\.cloudflare\.test \(198\.51\.100\.2\) → 192\.0\.2\.99$/m);
    expect(marks(r, '✗')).toHaveLength(1);
    expect(r.text).not.toMatch(/records at the assigned nameservers \(asked directly\)/);
    // the second alone fails to answer: named, a ✗ — the first one's good answer does not cover for it
    r = await zone({ dnsBend: (servers, name, type) => { if (servers && servers[0] === '198.51.100.2' && type === 'CNAME') throw Object.assign(new Error('x'), { code: 'EREFUSED' }); } });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ CNAME link\.firm\.test\s+the assigned nameservers gave no answer: 1 of the 2 server\(s\) asked — bob\.ns\.cloudflare\.test \(198\.51\.100\.2\): EREFUSED — not shown to be the export's$/m);
    // several addresses of one nameserver are each asked
    r = await zone({ dnsBend: (servers, name, type) => (servers === null && type === 'A' && name === 'ada.ns.cloudflare.test' ? ['198.51.100.1', '198.51.100.2'] : undefined), nsAddr: { 'bob.ns.cloudflare.test': '198.51.100.2' } });
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/8 name-and-type set\(s\), each asked of each of 3 address\(es\) of 2 nameserver\(s\) by itself/);
  });

  test('a TXT the nameservers answer in other pieces is the same text; another text is a ✗ that shows no value', async () => {
    let r = await zone({ dnsBend: (servers, name, type) => (servers && type === 'TXT' && name === 'sel._domainkey.firm.test' ? [[DKIM.slice(0, 100), DKIM.slice(100, 200), DKIM.slice(200)]] : undefined) });
    expectOneVerdict(r, true);
    r = await zone({ dnsBend: (servers, name, type) => (toCf(servers) && type === 'TXT' && name === 'sel._domainkey.firm.test' ? [[DKIM.slice(0, 255)]] : undefined) });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ TXT sel\._domainkey\.firm\.test\s+DIFFERS at the assigned nameservers: the export has 1 value\(s\), not shown; at the assigned nameservers 1 value\(s\), not shown$/m);
  });

  test.each([
    ['a timeout', 'ETIMEOUT'], ['a refusal', 'EREFUSED'], ['a server failure', 'ESERVFAIL'],
  ])('a question the nameservers do not answer (%s) is a ✗ — not "no record", and not skipped', async (_n, code) => {
    const r = await zone({ dnsBend: (servers, name, type) => { if (toCf(servers) && type === 'MX') throw Object.assign(new Error('x'), { code }); } });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(new RegExp(`✗ MX firm\\.test\\s+the assigned nameservers gave no answer: 2 of the 2 server\\(s\\) asked — ada\\.ns\\.cloudflare\\.test \\(198\\.51\\.100\\.1\\): ${code}; bob\\.ns\\.cloudflare\\.test \\(198\\.51\\.100\\.2\\): ${code} — not shown to be the export's$`, 'm'));
    expect(marks(r, '✗')).toHaveLength(1);
    expect(r.text).not.toMatch(/records at the assigned nameservers \(asked directly\)/);
  });

  test('"no such record" from the nameservers (ENODATA, ENOTFOUND) is an answer: the export\'s record is missing there', async () => {
    for (const code of ['ENODATA', 'ENOTFOUND']) {
      const r = await zone({ dnsBend: (servers, name, type) => { if (toCf(servers) && type === 'AAAA') throw Object.assign(new Error('x'), { code }); } });
      expectOneVerdict(r, false);
      expect(r.text).toMatch(/✗ AAAA v6\.firm\.test\s+in the export, NOT at the assigned nameservers: 2001:db8::1/);
    }
  });

  test('a delegated subdomain: its NS records are compared at the API; the nameservers\' referral reads as "no record" and is a ! with the dig to run — answered in full, it is compared', async () => {
    const ex = EXPORT();
    ex.records.push(rec('NS', 'sub.firm.test', 'ns1.elsewhere.test'), rec('NS', 'sub.firm.test', 'ns2.elsewhere.test'));
    let r = await zone({ ex, served: ex.records.filter((x) => x.type !== 'NS') });
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/! delegations\s+sub\.firm\.test: the nameservers answer a delegation with a referral, which this lookup cannot read — compared at the API only\. Check by hand: dig NS sub\.firm\.test @ada\.ns\.cloudflare\.test/);
    expect(r.text).toMatch(/all 11 live record\(s\) of the export are listed as written/);
    r = await zone({ ex });
    expectOneVerdict(r, true);
    expect(r.text).not.toMatch(/delegations/);
    // answered, and wrong: a ✗ like any other
    r = await zone({ ex, served: ex.records.map((x) => (x.content === 'ns2.elsewhere.test' ? { ...x, content: 'ns9.elsewhere.test' } : x)) });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ NS sub\.firm\.test\s+DIFFERS at the assigned nameservers/);
    // …and the delegation missing at the API is a ✗ there, referral or not
    r = await zone({ ex, cf: ex.records.filter((x) => x.type !== 'NS').map((x) => cfOf(x)), served: ex.records.filter((x) => x.type !== 'NS') });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ NS sub\.firm\.test\s+in the export, NOT at Cloudflare: ns1\.elsewhere\.test, ns2\.elsewhere\.test/);
  });

  test('SRV and CAA are never compared as text — the two DNS hosts write the value differently: the same number on both sides is a ! to compare by hand, never a silent ✓ and never a ✗ nobody could clear', async () => {
    const ex = EXPORT();
    ex.records.push(rec('SRV', '_sip._tcp.firm.test', '10 5 5060 sip.voice.test'), rec('CAA', 'firm.test', '0 issue "ca.test"'));
    let r = await zone({ ex });
    expectOneVerdict(r, true);
    expect(marks(r, '✗')).toEqual([]);
    expect(r.text).toMatch(/! SRV _sip\._tcp\.firm\.test\s+1 record\(s\) in the export and 1 at Cloudflare — a record of this type is never compared as text here \(the two DNS hosts write its value differently\): compare the values by hand in Cloudflare's dashboard$/m);
    expect(r.text).toMatch(/! CAA firm\.test\s+1 record\(s\) in the export and 1 at Cloudflare — a record of this type is never compared as text here/);
    // not counted among the records found "as written"
    expect(r.text).toMatch(/✓ records at Cloudflare \(the API\)\s+all 9 live record\(s\) of the export are listed as written, and nothing else is — 2 SRV \/ CAA record\(s\) apart, counted only \(the ! above\)$/m);
    expect(r.text).toMatch(/! types not asked of the nameservers\s+CAA firm\.test, SRV _sip\._tcp\.firm\.test — this lookup has no reading for them/);
    expect(r.text).toMatch(/! types not asked of the old host\s+CAA firm\.test, SRV _sip\._tcp\.firm\.test — /);
    expect(r.w.asked.some((a) => a.type === 'SRV' || a.type === 'CAA')).toBe(false);
    // Cloudflare writes the SRV's priority BESIDE the value and the CAA unquoted: as text they differ — and it is the same !, no ✗
    const cf = ex.records.map((x) => (x.type === 'SRV' ? cfOf({ ...x, content: '5 5060 sip.voice.test' }, { priority: 10 }) : x.type === 'CAA' ? cfOf({ ...x, content: '0 issue ca.test' }) : cfOf(x)));
    r = await zone({ ex, cf });
    expectOneVerdict(r, true);
    expect(marks(r, '✗')).toEqual([]);
    expect(marks(r, '!').map((l) => l.trim().split(/\s{2,}/)[0])).toEqual(['! CAA firm.test', '! SRV _sip._tcp.firm.test', '! types not asked of the old host', '! types not asked of the nameservers']);
    // …and the very same text on both sides is still the !, not a ✓
    expect(marks(await zone({ ex }), '!')).toHaveLength(4);
  });

  test('an SRV or CAA that is on one side only, or in another number, is a ✗ — counted, its value never shown', async () => {
    const ex = EXPORT();
    const srv = rec('SRV', '_sip._tcp.firm.test', '10 5 5060 sip.voice.test');
    ex.records.push(srv);
    const base = EXPORT().records;
    let r = await zone({ ex, cf: base.map((x) => cfOf(x)) });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ SRV _sip\._tcp\.firm\.test\s+in the export, NOT at Cloudflare: 1 record\(s\) of this type and name$/m);
    r = await zone({ ex: EXPORT(), cf: [...base, srv].map((x) => cfOf(x)) });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ SRV _sip\._tcp\.firm\.test\s+at Cloudflare, NOT in the export: 1 record\(s\) of this type and name — either the export is missing it or Cloudflare's scan invented it\. This type is not asked of the old host: look at the registrar's page before deleting anything$/m);
    r = await zone({ ex, cf: [...base, srv, rec('SRV', '_sip._tcp.firm.test', '20 5 5060 sip2.voice.test')].map((x) => cfOf(x)) });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ SRV _sip\._tcp\.firm\.test\s+1 record\(s\) in the export and 2 at Cloudflare — the numbers differ \(the values are not compared as text for this type\)$/m);
    expect(r.text).not.toMatch(/records at Cloudflare \(the API\)\s+all/);
    expect(r.text).not.toContain('sip.voice.test');
  });

  test('a dropped or a dead SRV is judged by its type and name: at Cloudflare it is the ✗ / the ! of any dropped or dead record, written however Cloudflare writes it', async () => {
    const ex = EXPORT();
    ex.records.push(drop(rec('SRV', '_old._tcp.firm.test', '10 5 5060 old.voice.test'), 'the phone system went'));
    const kept = ex.records.filter((x) => !x.drop);
    let r = await zone({ ex, cf: kept.map((x) => cfOf(x)) });
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/^ {4}SRV _old\._tcp\.firm\.test\s+dropped on purpose \(the phone system went\): in the export, not at Cloudflare$/m);
    r = await zone({ ex, cf: [...kept.map((x) => cfOf(x)), cfOf(rec('SRV', '_old._tcp.firm.test', '5 5060 old.voice.test'), { priority: 10 })] });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ SRV _old\._tcp\.firm\.test\s+marked "drop" in the export \(the phone system went\) and it IS at Cloudflare/);
    expect(marks(r, '✗')).toHaveLength(1);
    // a dropped one BESIDE a live one of the same type and name cannot be told apart as text: a !, by hand
    const ex2 = EXPORT();
    ex2.records.push(rec('SRV', '_sip._tcp.firm.test', '10 5 5060 sip.voice.test'), drop(rec('SRV', '_sip._tcp.firm.test', '20 5 5060 gone.voice.test'), 'the second line went'));
    r = await zone({ ex: ex2, cf: ex2.records.filter((x) => !x.drop).map((x) => cfOf(x)) });
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/! SRV _sip\._tcp\.firm\.test\s+marked "drop" in the export \(the second line went\) beside a live record of the same type and name — a record of this type is not compared as text: check by hand that Cloudflare has the live one only$/m);
  });

  test('no address found for any assigned nameserver: a ✗, nothing asked of them; for ONE of the two: a ✗ naming it — the other is asked, and its answers do not stand for both', async () => {
    let r = await zone({ nsAddr: {} });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ assigned nameservers \(asked directly\)\s+no address was found for any of them — nothing was asked/);
    expect(r.w.asked.filter((a) => toCf(a.servers))).toEqual([]);
    r = await zone({ nsAddr: { 'bob.ns.cloudflare.test': '198.51.100.2' } });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ assigned nameserver ada\.ns\.cloudflare\.test\s+no address was found for it — it was not asked, and what it answers is not known$/m);
    expect(marks(r, '✗')).toHaveLength(1);
    expect(r.w.asked.filter((a) => toCf(a.servers)).every((a) => a.servers.join() === '198.51.100.2')).toBe(true);
    expect(r.text).not.toMatch(/records at the assigned nameservers \(asked directly\)/);
  });

  test('a record Cloudflare lists that the export lacks is asked of the nameservers too, and is a ✗ in both places', async () => {
    const ex = EXPORT();
    const extra = rec('A', 'mail.firm.test', '192.0.2.77');
    const r = await zone({ ex, cf: [...ex.records, extra].map((x) => cfOf(x)), served: [...ex.records, extra] });
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/✗ A mail\.firm\.test\s+at Cloudflare, NOT in the export/);
    expect(r.text).toMatch(/✗ A mail\.firm\.test\s+at the assigned nameservers, NOT in the export/);
  });

  // ── the token ──
  test('no API token in the environment: NO-GO naming the two variables and the permission, nothing sent', async () => {
    const r = await zone({ env: {} });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toBe('NO-GO — this stage calls Cloudflare\'s zone and DNS-record API (read-only) and found no API token: set FRONT_DOOR_CF_API_TOKEN in the environment, or CF_FULL_ACCESS_TOKEN (the .env next to scripts/ is read for it) — a token with "Zone: Read" and "DNS: Read" on the zone. Nothing was sent');
    expect(r.w.requests).toEqual([]);
    expect(r.w.asked).toEqual([]);
  });

  test('the second variable is used when the first is not set; wrangler is never asked for a token', async () => {
    const w = zoneWorld({ env: { CF_FULL_ACCESS_TOKEN: API_TOKEN } });
    const r = await runMain(['zone', '--export', w.file, '--config', configFile()], { request: w.request, dns: w.dns, zones: w.zones, env: w.env });
    expectOneVerdict(r, true);
    expect(w.requests.filter((q) => !q.zones).every((q) => q.auth === 'Bearer ' + API_TOKEN)).toBe(true);
    expect(r.text).not.toContain(API_TOKEN);
  });

  // ── the export file ──
  test.each([
    ['no such file', (w) => { fs.rmSync(w.file); }, /^NO-GO — the export \S+export\.json cannot be used: no such file\. Nothing was asked of Cloudflare$/],
    ['not JSON — and the text it choked on is not printed', (w) => { fs.writeFileSync(w.file, '{"zone":"firm.test","records":[{"type":"TXT","name":"firm.test","content":"v=spf1 include:_spf.mail.test ~all",}]}'); }, /cannot be used: it is not JSON\. Nothing was asked of Cloudflare$/],
    ['a directory', (w) => { fs.rmSync(w.file); fs.mkdirSync(w.file); }, /cannot be used: it could not be read \(EISDIR\)\. Nothing was asked of Cloudflare$/],
    ['a record the format refuses', (w) => { fs.writeFileSync(w.file, JSON.stringify({ zone: ZONE, records: [rec('MX', 'firm.test', 'mx.mail.test')] })); }, /cannot be used: records\[0\] \(MX firm\.test\): priority is required for an MX record, a whole number 0–65535\. Nothing was asked of Cloudflare$/],
    ['the Markdown form itself', (w) => { fs.writeFileSync(w.file, '# firm.test\n\n| Type | Host | Value | TTL |\n'); }, /cannot be used: it is not JSON\./],
  ])('the export cannot be used (%s): NO-GO before Cloudflare or any nameserver is asked', async (_n, bend, re) => {
    const w = zoneWorld();
    bend(w);
    const r = await runMain(['zone', '--export', w.file, '--config', configFile()], { request: w.request, dns: w.dns, zones: w.zones, env: w.env });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
    expect(r.text).not.toContain('spf1');
    expect(w.requests).toEqual([]);
    expect(w.asked).toEqual([]);
  });

  test('--zone that is not the export\'s zone: NO-GO; the export\'s own zone given: the same run', async () => {
    let r = await zone({}, ['--zone', 'other.test']);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/cannot be used: --zone names other\.test and the export is of firm\.test — one of them is the wrong file\. Nothing was asked of Cloudflare$/);
    expect(r.w.requests).toEqual([]);
    r = await zone({}, ['--zone', 'firm.test']);
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toContain(`${AGAIN(r.w)} --zone firm.test`);
  });

  test('a rehearsal does not run it: the stand-in API would be asked, and real nameservers', async () => {
    const w = zoneWorld({ env: { FRONT_DOOR_STUB: '1', CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9/', FRONT_DOOR_TEST_DB_URL: 'mysql://root@127.0.0.1:3379/yc_frontdoor_test', FRONT_DOOR_CF_API_TOKEN: API_TOKEN } });
    const r = await runMain(['zone', '--export', w.file, '--config', configFile()], { request: w.request, dns: w.dns, zones: w.zones, env: w.env });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/^NO-GO — zone is not rehearsed against the stand-in API \(it would ask real nameservers\)/);
    expect(w.requests).toEqual([]);
    expect(w.asked).toEqual([]);
  });

  // ── the arguments ──
  test.each([
    [['zone'], /^NO-GO — zone needs --export <file> — the saved export of the old DNS host's records, as JSON/],
    [['zone', '--export', 'x.json', '--apply'], /^NO-GO — zone is read-only and takes no --apply$/],
    [['zone', '--export', 'x.json', '--host', 'www.firm.test'], /^NO-GO — zone takes --export, --zone and --proxied: it reads a whole zone, not a host$/],
    [['zone', '--export', 'x.json', '--public'], /it reads a whole zone, not a host$/],
    [['zone', '--export', 'x.json', '--direct'], /it reads a whole zone, not a host$/],
    [['zone', '--export', 'x.json', '--zone', 'Firm.Test'], /^NO-GO — --zone is not a lower-case DNS zone name$/],
    [['zone', '--export', 'x.json', '--zone', 'test'], /^NO-GO — --zone is not a lower-case DNS zone name$/],
    [['zone', '--export', 'x.json', '--proxied', 'www.firm.test,WWW'], /^NO-GO — --proxied is a comma-separated list of lower-case DNS host names/],
    [['check', '--export', 'x.json'], /^NO-GO — --export, --zone and --proxied belong to zone$/],
    [['prove', '--host', 'www.firm.test', '--zone', 'firm.test'], /belong to zone$/],
    [['host', '--host', 'www.firm.test', '--proxied', 'www.firm.test'], /belong to zone$/],
  ])('%j → one NO-GO line and nothing ran', async (argv, re) => {
    const r = await runMain(argv);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
  });

  test('--proxied a,b is a list, spaces and repeats aside', () => {
    expect(FD.parseArgs(['zone', '--export', 'x.json', '--proxied', 'www.firm.test, firm.test,,www.firm.test']).proxied).toEqual(['www.firm.test', 'firm.test', 'www.firm.test']);
    expect(FD.parseArgs(['zone', '--export', 'x.json'])).toMatchObject({ stage: 'zone', export: 'x.json', apply: false });
    expect(FD.STAGES).toContain('zone');
  });

  test('a tenant\'s APEX pointed at the platform — a DNS-only CNAME at the zone\'s apex, in the export and at Cloudflare — is flattened: not asked of the nameservers (a !), compared at the API; every other set is still asked', async () => {
    const ex = EXPORT();
    ex.records = ex.records.filter((r) => !(r.name === ZONE && r.type === 'A'));
    ex.records.push(rec('CNAME', ZONE, 'hosts.client-hosts.test'));
    // what a flattening nameserver answers: the target's address at the apex, and no CNAME there
    const served = [...ex.records.filter((r) => !(r.name === ZONE && r.type === 'CNAME')), rec('A', ZONE, '198.51.100.9')];
    const r = await zone({ ex, served, publicNs: NS, zoneOver: { status: 'active' } });
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/! the apex CNAME\s+CNAME firm\.test: DNS only at the zone's apex, so Cloudflare flattens it — the nameservers answer its target's addresses, not the CNAME\. Compared at the API only/);
    expect(r.w.asked.filter((a) => toCf(a.servers) && a.name === ZONE && a.type === 'CNAME')).toEqual([]);
    expect(r.w.asked.filter((a) => toCf(a.servers) && a.name === ZONE && a.type === 'MX').length).toBeGreaterThan(0);
    expect(marks(r, '✗')).toEqual([]);
    // the same record PROXIED is not a flattened DNS-only CNAME: the proxied rule decides, as before
    const cf = ex.records.map((x) => cfOf(x, x.name === ZONE && x.type === 'CNAME' ? { proxied: true } : {}));
    const p = await zone({ ex, cf, served, publicNs: NS, zoneOver: { status: 'active' } });
    expectOneVerdict(p, false);
    expect(p.text).toMatch(/✗ proxied firm\.test\s+a record of this name is PROXIED at Cloudflare and the name was not given with --proxied/);
    expect(p.text).not.toMatch(/the apex CNAME/);
    // …and a CNAME elsewhere in the zone is asked like any record
    expect(r.w.asked.filter((a) => toCf(a.servers) && a.name === 'link.firm.test' && a.type === 'CNAME').length).toBeGreaterThan(0);
  });

  // ── S5e: --account other — a tenant's zone lives in the firm's OWN Cloudflare account ──
  describe('--account other: the zone must be in FRONT_DOOR_OTHER_ACCOUNT_ID and NOT in the platform\'s account', () => {
    const ZT = 'stub-zone-token-' + 'Y'.repeat(30);
    const zobj = (account, more = {}) => ({ id: ZID, name: ZONE, status: 'pending', name_servers: NS, account: { id: account }, ...more });
    const seenList = [];
    const listOf = (result) => (q) => { seenList.push(q.toString()); return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result })) }; };
    beforeEach(() => { seenList.length = 0; });
    const other = (o = {}, more = []) => zone({ zoneList: listOf([zobj(OTHER)]), env: { FRONT_DOOR_CF_ZONE_TOKEN: ZT, FRONT_DOOR_CF_API_TOKEN: API_TOKEN }, token: ZT, ...o }, ['--account', 'other', ...more]);

    test('the zone is in the firm\'s account and not in the platform\'s: GO — asked by NAME alone, with FRONT_DOOR_CF_ZONE_TOKEN on every request, and the rerun command carries the flag', async () => {
      const r = await other();
      expectOneVerdict(r, true);
      expect(seenList).toEqual([`name=${ZONE}`]);                           // no account filter: a zone of that name in ANY account the token sees would show
      expect(r.w.requests.length).toBeGreaterThan(1);
      expect(r.w.requests.every((q) => q.auth === 'Bearer ' + ZT)).toBe(true);
      expect(r.text).toMatch(/✓ zone firm\.test at Cloudflare\s+in the firm's own account \(FRONT_DOOR_OTHER_ACCOUNT_ID\), status "pending"/);
      expect(r.text).toMatch(/✓ zone firm\.test in the platform's account\s+not listed there — as far as the API token \(FRONT_DOOR_CF_ZONE_TOKEN\) sees: a token of the firm's account alone is shown nothing of the platform's/);
      expect(r.verdicts[0]).toContain(`${AGAIN(r.w, ' --account other')}`);
      expect(marks(r, '✗')).toEqual([]);
      expect(r.text).not.toContain(ZT);
      expect(r.text).not.toContain('YYYY');
      expect(r.text).not.toContain(API_TOKEN);
    });

    test('with no FRONT_DOOR_CF_ZONE_TOKEN the stage falls back to the token every stage knows, and says which it used', async () => {
      const r = await other({ env: { CF_FULL_ACCESS_TOKEN: API_TOKEN }, token: API_TOKEN });
      expectOneVerdict(r, true);
      expect(r.w.requests.every((q) => q.auth === 'Bearer ' + API_TOKEN)).toBe(true);
      expect(r.text).toMatch(/as far as the API token \(CF_FULL_ACCESS_TOKEN\) sees/);
    });

    test('a blank FRONT_DOOR_CF_ZONE_TOKEN is no token; with none at all the NO-GO names it FIRST, then the other two, and nothing is sent', async () => {
      let r = await other({ env: { FRONT_DOOR_CF_ZONE_TOKEN: '  ', FRONT_DOOR_CF_API_TOKEN: API_TOKEN }, token: API_TOKEN });
      expectOneVerdict(r, true);
      r = await other({ env: {} });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/found no API token: set FRONT_DOOR_CF_ZONE_TOKEN in the environment, or FRONT_DOOR_CF_API_TOKEN, or CF_FULL_ACCESS_TOKEN .* a token with "Zone: Read" and "DNS: Read" on the zone, in the firm's own Cloudflare account\. Nothing was sent/);
      expect(r.w.requests).toEqual([]);
      expect(r.w.asked).toEqual([]);
    });

    test('the zone is ALSO a zone of the platform\'s account: a ✗ of its own and NO-GO — the platform\'s account holds only the platform', async () => {
      for (const result of [[zobj(OTHER), zobj(ACCOUNT, { id: '0b'.repeat(16), status: 'active' })], [zobj(ACCOUNT, { id: '0b'.repeat(16), status: 'active' }), zobj(OTHER)]]) {
        const r = await other({ zoneList: listOf(result) });
        expectOneVerdict(r, false);
        expect(r.text).toMatch(/✗ zone firm\.test in the platform's account\s+Cloudflare ALSO lists firm\.test as a zone of the platform's account \(.*, status "active"\) — the platform's account holds only the platform, and one domain serves from one account: remove it there/);
        expect(r.verdicts[0]).toBe(NOGO(1, r.w, ' --account other'));
        // the records compared are the firm's zone's, whichever came first in the list
        expect(r.w.requests.filter((q) => !q.zones).every((q) => q.url.includes(`/zones/${ZID}/dns_records`))).toBe(true);
      }
    });

    test.each([
      ['ONLY in the platform\'s account', () => [zobj(ACCOUNT)], /^NO-GO — firm\.test is a zone of the PLATFORM's Cloudflare account \(.*\), not of the firm's own \(.*\) — the platform's account holds only the platform\. Remove the zone there and add it in the firm's account \(runbook, "The firm's own hosts \(4lsg\.com, www\)"\); or run the stage without --account other if the zone is meant to be there\. Nothing was compared$/],
      ['in neither account', () => [], /^NO-GO — firm\.test is not a zone of the firm's own account \(FRONT_DOOR_OTHER_ACCOUNT_ID\) \(.*\) — add it at Cloudflare first, every record DNS only .*; or FRONT_DOOR_OTHER_ACCOUNT_ID in .* names the wrong account, or the API token \(FRONT_DOOR_CF_ZONE_TOKEN\) cannot see that account\. Nothing was compared$/],
      ['in a third account only', () => [zobj('c3'.repeat(16))], /^NO-GO — firm\.test is not a zone of the firm's own account/],
      ['only a look-alike name is in the firm\'s account', () => [{ ...zobj(OTHER), name: 'xfirm.test' }], /^NO-GO — firm\.test is not a zone of the firm's own account/],
      ['a zone object that names no account', () => [{ id: ZID, name: ZONE, status: 'active', name_servers: NS }], /^NO-GO — firm\.test is not a zone of the firm's own account/],
    ])('the zone is %s: NO-GO, no record read, no nameserver asked', async (_n, result, re) => {
      const r = await other({ zoneList: listOf(result()) });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      expect(r.w.requests.filter((q) => !q.zones)).toEqual([]);
      expect(r.w.asked).toEqual([]);
    });

    test('the token is refused: the line names all three variables it may have come from, and prints none of it', async () => {
      const r = await other({ zoneList: () => ({ status: 403, headers: {}, body: Buffer.from('{"success":false}') }) });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/^NO-GO — Cloudflare did not list the zone firm\.test \(HTTP 403: Cloudflare refused the API token/);
      expect(r.verdicts[0]).toContain('FRONT_DOOR_CF_ZONE_TOKEN');
      expect(r.text).not.toContain(ZT);
    });

    test('WITHOUT the flag nothing changed: the zone token is not read (alone it is no token), the list is filtered by the platform\'s account, and the zone in the firm\'s account is "another account"', async () => {
      let r = await zone({ env: { FRONT_DOOR_CF_ZONE_TOKEN: ZT } });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/found no API token: set FRONT_DOOR_CF_API_TOKEN in the environment, or CF_FULL_ACCESS_TOKEN/);
      expect(r.verdicts[0]).not.toContain('FRONT_DOOR_CF_ZONE_TOKEN');
      r = await zone({ zoneList: listOf([zobj(ACCOUNT)]), env: { FRONT_DOOR_CF_ZONE_TOKEN: ZT, FRONT_DOOR_CF_API_TOKEN: API_TOKEN } });
      expectOneVerdict(r, true);
      expect(seenList).toEqual([`name=${ZONE}&account.id=${ACCOUNT}`]);
      expect(r.w.requests.every((q) => q.auth === 'Bearer ' + API_TOKEN)).toBe(true);
      expect(r.text).not.toMatch(/in the platform's account/);
      expect(r.verdicts[0]).not.toContain('--account');
      r = await zone({ zoneList: listOf([zobj(OTHER)]) }, ['--account', 'platform']);
      expect(r.verdicts[0]).toMatch(/under another account than the configured one/);
    });
  });

  test('zoneRecords asks with GET only and stops at the first page that is not a success', async () => {
    const seen = [];
    const ctx = { cfApi: async (method, p) => { seen.push([method, p]); return seen.length === 1 ? { status: 200, body: { success: true, result: Array.from({ length: 100 }, () => ({})), result_info: { total_pages: 3 } } } : { error: 'socket hang up' }; } };
    expect(await FD.zoneRecords(ctx, 'zid')).toEqual({ error: 'no answer (socket hang up)' });
    expect(seen).toEqual([['GET', '/zones/zid/dns_records?per_page=100&page=1'], ['GET', '/zones/zid/dns_records?per_page=100&page=2']]);
  });

  test('the stage\'s source: one API verb, no database, no child, no write', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'frontDoor.js'), 'utf8');
    const body = src.slice(src.indexOf('async function stageZone(ctx) {'), src.indexOf('// main\n', src.indexOf('async function stageZone(ctx) {')));
    expect(body.match(/ctx\.cfApi\('(\w+)'/g)).toEqual(["ctx.cfApi('GET'"]);
    expect(src.slice(src.indexOf('async function zoneRecords('), src.indexOf('const DNS_NONE')).match(/ctx\.cfApi\('(\w+)'/g)).toEqual(["ctx.cfApi('GET'"]);
    expect(body).not.toMatch(/ctx\.db\(|ctx\.wrangler\(|ctx\.gcloud\(|ctx\.git\(|writeFile|appendFile|ctx\.cfGet\(|ctx\.req\(/);
    // the one DNS seam, with a time limit of its own
    expect(src).toContain("const r = new dns.promises.Resolver({ timeout: 3000, tries: 2 });");
    // …which a rehearsal replaces with a table of its own: no real resolver is asked there
    expect(src).toContain('conn: null, dns: deps.dns || (stub ? stubDns(env) : dnsAsk),');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// hosts-routes S5h: every path the landing allowlist serves is a route of a brand's public host
// ─────────────────────────────────────────────────────────────────────────────
describe('a brand\'s public host: the route list is the landing allowlist, and the routes stage creates what is missing', () => {
  const H = 'shop.example-platform.test';
  const PATHS = L.PUBLIC_ROUTE_PATHS;
  const REPO = path.join(__dirname, '..');
  const LANDING_SRC = fs.readFileSync(path.join(REPO, 'routes', 'pageLanding.js'), 'utf8');
  const TOK = 'AAAAAAAAAAAA';                       // a link token of the shortest length the patterns take; all upper case

  // ── the drift guard ─────────────────────────────────────────────────────────
  /** The body of landingAllowed, from the source text. */
  const allowOf = (src) => {
    const a = src.indexOf('function landingAllowed(req) {');
    return a < 0 ? '' : src.slice(a, src.indexOf('\n}\n', a));
  };
  /** The condition of each `if (…) return …;` line of the allowlist, in order. */
  const conditionsOf = (src) => allowOf(src).split('\n').map((l) => /^\s*if \((.*)\)\s+return\b.*;/.exec(l)).filter(Boolean).map((m) => m[1]);
  /** Every line of the allowlist that returns, comments aside. */
  const returnLinesOf = (src) => allowOf(src).split('\n').filter((l) => /\breturn\b/.test(l.replace(/\/\/.*$/, '')));

  // One row for a request the allowlist serves: [the condition of its line, method, path, query (or '')].
  // EVERY line of the allowlist has at least one row, and every row's URL is covered by a route — or is EXEMPT below.
  const ROWS = [
    ['PAGE_VISIT_RE.test(p)', 'POST', '/p/a-page/visit', ''],
    ["p === '/p' || p === '/p/' || p.startsWith('/p/')", 'GET', '/p', ''],
    ["p === '/p' || p === '/p/' || p.startsWith('/p/')", 'GET', '/p/', ''],
    ["p === '/p' || p === '/p/' || p.startsWith('/p/')", 'GET', '/p/a-page', '?utm_source=x'],
    ["p === '/p' || p === '/p/' || p.startsWith('/p/')", 'POST', '/p/a-page', ''],
    ['F_ROUTE_RE.test(p)', 'GET', '/f/intake', ''],
    ['F_ROUTE_RE.test(p)', 'GET', '/f/intake', '?c=T'],
    ["p === '/forms/render.html'", 'GET', '/forms/render.html', '?form_key=intake&ext=1'],
    ['HOOK_FILE_RE.test(p)', 'GET', '/forms/hooks/intake_v2.js', ''],
    ["p.startsWith('/api/ext/')", 'GET', '/api/ext/forms/intake', ''],
    ["p.startsWith('/api/ext/')", 'POST', '/api/ext/forms/intake/submit', ''],
    ["p.startsWith('/api/ext/')", 'OPTIONS', '/api/ext/forms/intake/submit', ''],
    ['/^\\/r\\/[^/]+$/.test(p)', 'GET', '/r/short', ''],
    ['BOOK_ROUTE_RE.test(p)', 'GET', '/book/consult', ''],
    ['BOOK_ROUTE_RE.test(p)', 'GET', '/b/consult', '?c=T'],
    ['API_BOOK_GET_RE.test(p)', 'GET', '/api/book/consult/slots', '?date=2026-12-09'],
    ['API_BOOK_GET_RE.test(p)', 'GET', '/api/book/consult/config', ''],
    ['API_BOOK_GET_RE.test(p)', 'GET', '/api/book/consult/calendar.ics', '?start=2026-12-09%2010%3A00'],
    ['API_BOOK_POST_RE.test(p)', 'POST', '/api/book/consult', ''],
    ['API_BOOK_VISIT_RE.test(p)', 'POST', '/api/book/consult/visit', ''],
    ['M_ROUTE_RE.test(p)', 'GET', '/m', ''],
    ['M_ROUTE_RE.test(p)', 'GET', '/m/', ''],
    ['M_ROUTE_RE.test(p)', 'GET', '/m/' + TOK, ''],
    ["p === '/api/manage-config'", 'GET', '/api/manage-config', ''],
    ['API_M_POST_RE.test(p)', 'POST', `/api/m/${TOK}/cancel`, ''],
    ['API_M_POST_RE.test(p)', 'POST', `/api/m/${TOK}/reschedule`, ''],
    ['API_M_GET_RE.test(p)', 'GET', `/api/m/${TOK}`, ''],
    ['API_M_GET_RE.test(p)', 'GET', `/api/m/${TOK}/slots`, '?date=2026-12-09'],
    ['API_M_GET_RE.test(p)', 'GET', `/api/m/${TOK}/calendar.ics`, ''],
    ['p === FRONT_DOOR_DIAG', 'GET', '/api/readonly/front-door', ''],
    ['p === FRONT_DOOR_DIAG', 'POST', '/api/readonly/front-door', '?x=%2F'],
    ['V_ROUTE_RE.test(p)', 'GET', '/v/welcome', '?ct=T'],
    ['API_V_POST_RE.test(p)', 'POST', '/api/v/welcome/track', ''],
    ['API_V_POST_RE.test(p)', 'POST', '/api/v/welcome/cta-click', ''],
    ['T_ROUTE_RE.test(p)', 'GET', '/t/' + TOK, ''],
    ['T_BADGE_RE.test(p)', 'GET', `/t/${TOK}/status.svg`, ''],
    ['T_POST_RE.test(p)', 'POST', `/t/${TOK}/complete`, ''],
    ['D_POST_RE.test(p)', 'POST', `/d/${TOK}/respond`, ''],
    ['D_ROUTE_RE.test(p)', 'GET', '/d/' + TOK, ''],
    ['D_VALUE_RE.test(p)', 'GET', `/d/${TOK}/yes`, ''],
    ['C_POST_RE.test(p)', 'POST', `/c/${TOK}/respond`, ''],
    ['C_ROUTE_RE.test(p)', 'GET', '/c/' + TOK, ''],
    ['C_VALUE_RE.test(p)', 'GET', `/c/${TOK}/yes`, ''],
    ['U_PREFS_RE.test(p)', 'POST', `/u/${TOK}/prefs`, ''],
    ['U_ROUTE_RE.test(p)', 'GET', '/u/' + TOK, ''],
    ['U_ROUTE_RE.test(p)', 'POST', '/u/' + TOK, ''],
    ["p === '/docReq'", 'GET', '/docReq', '?case=AB12CD34'],
    ["p === '/docReq'", 'GET', '/docReq', ''],
    ['DOCS_GET_RE.test(p)', 'GET', '/api/public/docs/AB12CD34', ''],
    ['DOCS_POST_RE.test(p)', 'POST', '/api/public/get-upload-link', ''],
    ['DOCS_POST_RE.test(p)', 'POST', '/api/public/upload-landed', ''],
    ['DOCS_POST_RE.test(p)', 'POST', '/api/public/upload-complete', ''],
    ["p === '/theme.css'", 'GET', '/theme.css', ''],
    ["p === '/css/yc-forms.css'", 'GET', '/css/yc-forms.css', ''],
    ["p === '/js/yc-forms.js'", 'GET', '/js/yc-forms.js', ''],
    ["p === '/css/vendor/bootstrap-5.3.3.min.css'", 'GET', '/css/vendor/bootstrap-5.3.3.min.css', ''],
    ["p === '/js/vendor/sweetalert2-11.26.25.all.min.js'", 'GET', '/js/vendor/sweetalert2-11.26.25.all.min.js', ''],
    ["p === '/favicon.ico'", 'GET', '/favicon.ico', ''],
  ];
  // Served by the app on a public host and DELIBERATELY not routed on a brand's host on someone else's site: the tab
  // icon of the hostname is the brand's own site's (the app's pages name the brand's icon by URL).
  const EXEMPT = ["p === '/favicon.ico'"];
  const HELP = 'add its route to PUBLIC_ROUTE_PATHS in scripts/front-door/lib.js (and the route table of ref/FRONT_DOOR_RUNBOOK.md, "A brand\'s public host on someone else\'s site"), or name it in EXEMPT here with the reason, and give it a ROWS line. A VENDORED FILE\'S NEW NAME is a new exact route: add it, AND run `node scripts/frontDoor.js routes --host <each brand host> --apply` and save each zone\'s new Cache Rule expression BEFORE the deploy that serves the new file name, or the forms on brand hosts lose that file (the old name\'s route is deleted by hand after the deploy)';
  const covers = (paths, url) => paths.some((p) => L.routeCoversUrl(H + p, H, url));
  // Every named regex and constant the allowlist's conditions use, as routes/pageLanding.js declares it (the text after
  // `=`): a condition's own text does not move when the regex behind its name is WIDENED, and what it then serves may
  // be a path no route covers. The inline `/^\/r\/…/` is part of its condition's text, pinned with the lines.
  const NAMED = {
    PAGE_VISIT_RE: String.raw`/^\/p\/[^/]+\/visit$/`,
    F_ROUTE_RE: String.raw`/^\/f\/[^/]+$/`,
    HOOK_FILE_RE: String.raw`/^\/forms\/hooks\/[a-zA-Z0-9_-]{1,80}\.js$/`,
    BOOK_ROUTE_RE: String.raw`/^\/(?:book|b)\/[^/]+$/`,
    API_BOOK_GET_RE: String.raw`/^\/api\/book\/[^/]+\/(?:config|contact|slots|calendar\.ics)$/`,
    API_BOOK_POST_RE: String.raw`/^\/api\/book\/[^/]+$/`,
    API_BOOK_VISIT_RE: String.raw`/^\/api\/book\/[^/]+\/visit$/`,
    M_ROUTE_RE: String.raw`/^\/m(?:\/[^/]*)?$/`,
    API_M_POST_RE: String.raw`/^\/api\/m\/[^/]+\/(?:cancel|reschedule)$/`,
    API_M_GET_RE: String.raw`/^\/api\/m\/[^/]+(?:\/(?:slots|calendar\.ics))?$/`,
    FRONT_DOOR_DIAG: String.raw`'/api/readonly/front-door'`,
    V_ROUTE_RE: String.raw`/^\/v\/[^/]+$/`,
    API_V_POST_RE: String.raw`/^\/api\/v\/[^/]+\/(?:track|cta-click)$/`,
    T_ROUTE_RE: String.raw`/^\/t\/[A-Za-z0-9_-]{10,40}$/`,
    T_BADGE_RE: String.raw`/^\/t\/[A-Za-z0-9_-]{10,40}\/status\.svg$/`,
    T_POST_RE: String.raw`/^\/t\/[A-Za-z0-9_-]{10,40}\/(?:complete|cancel)$/`,
    D_POST_RE: String.raw`/^\/d\/[A-Za-z0-9_-]{10,40}\/respond$/`,
    D_ROUTE_RE: String.raw`/^\/d\/[A-Za-z0-9_-]{10,40}$/`,
    D_VALUE_RE: String.raw`/^\/d\/[A-Za-z0-9_-]{10,40}\/[A-Za-z0-9_-]{1,64}$/`,
    C_POST_RE: String.raw`/^\/c\/[A-Za-z0-9_-]{10,40}\/respond$/`,
    C_ROUTE_RE: String.raw`/^\/c\/[A-Za-z0-9_-]{10,40}$/`,
    C_VALUE_RE: String.raw`/^\/c\/[A-Za-z0-9_-]{10,40}\/[A-Za-z0-9_-]{1,64}$/`,
    U_PREFS_RE: String.raw`/^\/u\/[A-Za-z0-9_-]{10,40}\/prefs$/`,
    U_ROUTE_RE: String.raw`/^\/u\/[A-Za-z0-9_-]{10,40}$/`,
    DOCS_GET_RE: String.raw`/^\/api\/public\/docs\/[^/]+$/`,
    DOCS_POST_RE: String.raw`/^\/api\/public\/(?:get-upload-link|upload-landed|upload-complete)$/`,
  };
  /** The names (ALL_CAPS identifiers) the conditions use, in order of first use. */
  const namesOf = (src) => [...new Set(conditionsOf(src).flatMap((c) => c.match(/\b[A-Z][A-Z0-9_]{2,}\b/g) || []))];
  /** How the source declares a name: the text between `const NAME =` and the `;` — '' when it is not declared once. */
  const declOf = (src, name) => { const m = [...src.matchAll(new RegExp(`^const ${name}\\s*=\\s*(.+?);`, 'gm'))]; return m.length === 1 ? m[0][1] : ''; };
  /** What does not hold between the allowlist's source, the rows and a route list → messages (none = in step). */
  const drift = (src, rows = ROWS, paths = PATHS) => {
    const conds = conditionsOf(src);
    const out = [];
    if (!conds.length) out.push('landingAllowed was not found in routes/pageLanding.js, or none of its lines reads `if (…) return …;` — this guard reads nothing');
    if (returnLinesOf(src).length !== conds.length + 1) out.push(`landingAllowed has ${returnLinesOf(src).length} lines that return and ${conds.length} of them read \`if (…) return …;\` on one line (plus the closing \`return false;\`) — a line of another shape is not read by this guard: write it as the others, or teach the guard`);
    for (const n of namesOf(src)) {
      const now = declOf(src, n);
      if (!(n in NAMED)) out.push(`the landing allowlist uses \`${n}\`, which this guard has no pin for — ${HELP}; then pin \`${n}\` in NAMED`);
      else if (now !== NAMED[n]) out.push(`\`${n}\` of routes/pageLanding.js changed: ${now || '(not declared once as `const NAME = …;`)'} — it was ${NAMED[n]}. What the allowlist serves through it may no longer be what the routes cover: ${HELP}; then pin the new text in NAMED`);
    }
    for (const n of Object.keys(NAMED)) if (!namesOf(src).includes(n)) out.push(`NAMED pins \`${n}\`, which no line of the allowlist uses any more — take the pin out`);
    for (const c of conds) if (!rows.some((r) => r[0] === c)) out.push(`the landing allowlist serves something the route list does not know: \`if (${c}) …\` — a link of that kind minted on a brand's public host would reach the brand's own site. ${HELP}`);
    for (const r of rows) if (!conds.includes(r[0])) out.push(`a row names a line the allowlist no longer has: \`${r[0]}\` — take the row out, and its route out of PUBLIC_ROUTE_PATHS if nothing else needs it`);
    for (const [c, m, p, q] of rows) {
      const routed = covers(paths, p + q);
      if (EXEMPT.includes(c) ? routed : !routed) out.push(EXEMPT.includes(c) ? `${p}${q} is exempt (the brand's own site's) and a route covers it` : `no route of PUBLIC_ROUTE_PATHS covers ${m} ${p}${q} (\`${c}\`) — ${HELP}`);
    }
    return out;
  };

  test('the allowlist\'s lines, pinned: a line added to or changed in routes/pageLanding.js landingAllowed fails here, and the message says what to do', () => {
    // the conditions as they stand — a text snapshot, so a NEW line (a new kind of public link) cannot land without its route
    expect(conditionsOf(LANDING_SRC)).toEqual([...new Set(ROWS.map((r) => r[0]))]);
    expect(conditionsOf(LANDING_SRC)).toHaveLength(38);
    expect(returnLinesOf(LANDING_SRC)).toHaveLength(39);
    expect(drift(LANDING_SRC)).toEqual([]);
    // the guard bites — a line added to a copy of the source, with and without a route that would carry it
    const FAV = "  if (p === '/favicon.ico')            return isRead;";
    const THEME = "  if (p === '/theme.css')              return isRead;\n";
    /** `src` with the BODY of landingAllowed changed — the same lines stand in the portal's allowlist too. */
    const inAllow = (edit) => { const body = allowOf(LANDING_SRC); const at = LANDING_SRC.indexOf(body); const next = edit(body); expect(next).not.toBe(body); return LANDING_SRC.slice(0, at) + next + LANDING_SRC.slice(at + body.length); };
    const added = inAllow((b) => b.replace(FAV, FAV + '\n  if (NEW_KIND_RE.test(p))             return isRead;'));
    expect(drift(added)).toEqual([expect.stringContaining('the landing allowlist uses `NEW_KIND_RE`, which this guard has no pin for'), expect.stringContaining('the landing allowlist serves something the route list does not know: `if (NEW_KIND_RE.test(p)) …`')]);
    for (const msg of drift(added)) expect(msg).toContain('add its route to PUBLIC_ROUTE_PATHS in scripts/front-door/lib.js');
    expect(drift(added, ROWS, [...PATHS, '/n/*'])).toHaveLength(2);                 // a route alone is not enough: the row is the proof
    // …a line taken away, a line of another shape, and a source the guard cannot read
    expect(drift(inAllow((b) => b.replace(THEME, '')))).toEqual([expect.stringContaining("a row names a line the allowlist no longer has: `p === '/theme.css'`")]);
    expect(drift(inAllow((b) => b.replace(FAV, "  if (p === '/favicon.ico') {\n    return isRead;\n  }")))).toEqual(expect.arrayContaining([expect.stringContaining('a line of another shape is not read by this guard')]));
    expect(drift('const x = 1;')[0]).toMatch(/this guard reads nothing/);
  });

  test('the named regexes behind the lines, pinned: one WIDENED in routes/pageLanding.js fails here with the same "add the route or the exemption" message', () => {
    expect(namesOf(LANDING_SRC)).toEqual(Object.keys(NAMED));
    expect(Object.keys(NAMED)).toHaveLength(26);
    for (const n of Object.keys(NAMED)) expect([n, declOf(LANDING_SRC, n)]).toEqual([n, NAMED[n]]);
    // the pinned text is the regex the app runs, not a comment beside it
    const live = require('../routes/pageLanding');
    expect(new RegExp(NAMED.F_ROUTE_RE.replace(/^\/|\/$/g, '')).test('/f/intake')).toBe(true);
    expect(typeof live._landingAllowed).toBe('function');
    // widened in a copy of the source: /f/<key> → /f/<key>/<anything>, which `/f/*` happens to cover — the guard cannot know, so it fails
    const swap = (from, to) => { expect(LANDING_SRC.split(from)).toHaveLength(2); return LANDING_SRC.replace(from, to); };
    const wide = drift(swap('const F_ROUTE_RE   = /^\\/f\\/[^/]+$/;', 'const F_ROUTE_RE   = /^\\/f(?:orms)?\\/.+$/;'));
    expect(wide).toHaveLength(1);
    expect(wide[0]).toMatch(/^`F_ROUTE_RE` of routes\/pageLanding\.js changed: \/\^\\\/f\(\?:orms\)\?\\\/\.\+\$\/ — it was /);
    expect(wide[0]).toContain('add its route to PUBLIC_ROUTE_PATHS in scripts/front-door/lib.js');
    expect(wide[0]).toContain('or name it in EXEMPT here with the reason');
    // the constant of the diagnostic path, a name declared twice, and a new name with no pin
    expect(drift(swap("const FRONT_DOOR_DIAG   = '/api/readonly/front-door';", "const FRONT_DOOR_DIAG   = '/api/readonly/sql';"))).toEqual([expect.stringContaining('`FRONT_DOOR_DIAG` of routes/pageLanding.js changed')]);
    expect(drift(LANDING_SRC + '\nconst V_ROUTE_RE = /^\\/v\\/.*$/;\n')).toEqual([expect.stringContaining('`V_ROUTE_RE` of routes/pageLanding.js changed: (not declared once')]);
    const body = allowOf(LANDING_SRC);
    const renamed = LANDING_SRC.replace(body, body.replace('if (V_ROUTE_RE.test(p))', 'if (V2_ROUTE_RE.test(p))'));
    expect(drift(renamed)).toEqual(expect.arrayContaining([expect.stringContaining('the landing allowlist uses `V2_ROUTE_RE`, which this guard has no pin for'), expect.stringContaining('NAMED pins `V_ROUTE_RE`, which no line of the allowlist uses any more')]));
    // a vendored file renamed: the failure says what has to happen on every brand host before the deploy
    const bumped = LANDING_SRC.replace(body, body.replace("p === '/js/vendor/sweetalert2-11.26.25.all.min.js'", "p === '/js/vendor/sweetalert2-11.27.0.all.min.js'"));
    const msg = drift(bumped).find((m) => m.includes('the landing allowlist serves something the route list does not know'));
    expect(msg).toContain('run `node scripts/frontDoor.js routes --host <each brand host> --apply` and save each zone\'s new Cache Rule expression BEFORE the deploy that serves the new file name');
    expect(msg).toContain('the old name\'s route is deleted by hand after the deploy');
  });

  test('every row is a request the app really serves on a public host (the real landingAllowed), and a route covers its URL — /favicon.ico alone is served and not routed', () => {
    const frontDoor = require('../lib/frontDoor');
    const landingAllowed = require('../routes/pageLanding')._landingAllowed;
    expect(typeof landingAllowed).toBe('function');
    const spy = jest.spyOn(frontDoor, 'isFromFrontDoor');
    try {
      for (const [c, m, p, q] of ROWS) {
        const diag = c === 'p === FRONT_DOOR_DIAG';
        // the diagnostic path is served only to a request the front door sent: refused without, served with
        spy.mockReturnValue(false);
        expect([m, p, landingAllowed({ method: m, path: p, headers: {} })]).toEqual([m, p, !diag]);
        spy.mockReturnValue(true);
        expect([m, p, landingAllowed({ method: m, path: p, headers: {} })]).toEqual([m, p, true]);
        expect([m, p + q, covers(PATHS, p + q)]).toEqual([m, p + q, !EXEMPT.includes(c)]);
      }
    } finally { spy.mockRestore(); }
    expect(EXEMPT).toEqual(["p === '/favicon.ico'"]);
    expect(covers(PATHS, '/favicon.ico')).toBe(false);
  });

  test('every route is needed: with any ONE taken out of the list a row loses its route — and no route is there without a row', () => {
    for (const gone of PATHS) {
      const without = PATHS.filter((p) => p !== gone);
      const lost = drift(LANDING_SRC, ROWS, without);
      expect([gone, lost.length > 0]).toEqual([gone, true]);
      expect(lost.every((msg) => /^no route of PUBLIC_ROUTE_PATHS covers /.test(msg))).toBe(true);
    }
  });

  test('how the pages ask for their files decides exact or *: no page names a routed static file with a query string, and the form page is only ever asked WITH one', () => {
    const exact = ['/theme.css', '/css/yc-forms.css', '/js/yc-forms.js', '/css/vendor/bootstrap-5.3.3.min.css', '/js/vendor/sweetalert2-11.26.25.all.min.js'];
    expect(PATHS.filter((x) => /vendor/.test(x))).toEqual(exact.slice(3));   // each vendored file by its full name: never a folder route
    for (const p of exact) expect(PATHS).toContain(p);
    // every HTML and JS file the app serves or renders from: a reference to one of the three with a `?` after it would
    // be the brand's own site's on a path-routed host
    const files = [];
    const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== 'vendor') walk(f); } else if (/\.(html|js)$/.test(e.name)) files.push(f); } };
    for (const d of ['public', 'routes', 'views', 'services', 'lib']) if (fs.existsSync(path.join(REPO, d))) walk(path.join(REPO, d));
    expect(files.length).toBeGreaterThan(100);
    const withQuery = /(?:\/theme\.css|\/css\/yc-forms\.css|\/js\/yc-forms\.js|\/vendor\/bootstrap-[0-9.]+\.min\.css|\/vendor\/sweetalert2-[0-9.]+\.all\.min\.js)\?/;
    expect(withQuery.test('<link href="/theme.css?v=2">')).toBe(true);
    expect(files.filter((f) => withQuery.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(REPO, f))).toEqual([]);
    // the form page: its five files as it names them, each covered as written
    const render = fs.readFileSync(path.join(REPO, 'public', 'forms', 'render.html'), 'utf8');
    const refs = [...render.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map((m) => m[1]);
    expect(refs.sort()).toEqual(['/css/vendor/bootstrap-5.3.3.min.css', '/css/yc-forms.css', '/js/vendor/sweetalert2-11.26.25.all.min.js', '/js/yc-forms.js', '/theme.css']);
    for (const r of refs) expect([r, covers(PATHS, r)]).toEqual([r, true]);
    expect(render).toContain("'/forms/hooks/' + name + '.js'");
    // /f/<key> sends the visitor to the form page with a query string, never to the bare path: its route must end in *
    const f = fs.readFileSync(path.join(REPO, 'routes', 'f.js'), 'utf8');
    expect(f).toMatch(/\/forms\/render\.html\?/);
    expect(PATHS).toContain('/forms/render.html*');
    expect(PATHS).not.toContain('/forms/render.html');
  });

  // ── the Cache Rule expression ───────────────────────────────────────────────
  test('the Cache Rule expression is generated from the list: eq for an exact route, starts_with for a route ending in *, in the list\'s order', () => {
    const e = L.publicCacheRuleExpression(H);
    const clauses = PATHS.map((p) => (p.endsWith('*') ? `starts_with(http.request.uri.path, "${p.slice(0, -1)}")` : `http.request.uri.path eq "${p}"`));
    expect(e).toBe(`(http.host eq "${H}" and (${clauses.join(' or ')}))`);
    expect(e.match(/http\.request\.uri\.path/g)).toHaveLength(PATHS.length);
    expect(e).toContain('http.request.uri.path eq "/m" or starts_with(http.request.uri.path, "/m/")');
    expect(e).toContain('starts_with(http.request.uri.path, "/forms/render.html")');
    expect(e).toContain('http.request.uri.path eq "/theme.css"');
    expect(e).not.toMatch(/"\/m"\)|"\/p"\)|\*/);                    // never starts_with on a bare letter, and no * in an expression
    expect(e.endsWith('starts_with(http.request.uri.path, "/api/readonly/front-door")))')).toBe(true);
    for (const bad of ['', 'A.example.test', 'a.example.test/x', 'a" or true or "', null]) expect(() => L.publicCacheRuleExpression(bad)).toThrow(/not a host name/);
  });

  test('the runbook prints that expression and that route table — text for text what the stage prints and the list holds', () => {
    const rb = fs.readFileSync(path.join(REPO, 'ref', 'FRONT_DOOR_RUNBOOK.md'), 'utf8');
    const a = rb.indexOf("### A brand's public host on someone else's site (path routes)");
    const sec = rb.slice(a, rb.indexOf('\n### ', a + 10));
    expect(a).toBeGreaterThan(0);
    const want = L.publicCacheRuleExpression('host.example').replace('host.example', '<host>');
    const blocks = [...sec.matchAll(/```\n([^`]*?)\n```/g)].map((m) => m[1]);
    expect(blocks.filter((b) => b.startsWith('(http.host eq '))).toEqual([want]);
    // the route table: one row per route, in the list's order, and no other route row
    expect([...sec.matchAll(/^\| `<host>([^`]+)` \|/gm)].map((m) => m[1])).toEqual([...PATHS]);
    expect(sec).toContain('node scripts/frontDoor.js routes --host <host> --apply');
    expect(sec).not.toMatch(/\bnine\b|\ball 9\b/);
    // the limits, said plainly
    expect(sec).toMatch(/A page at the ROOT of the hostname cannot work/);
    expect(sec).toMatch(/Routed means TAKEN/);
    expect(sec).toMatch(/DELETING A ROUTE KILLS EVERY LINK OF THAT KIND ALREADY SENT ON THE HOST/);
    expect(sec).toMatch(/`brands\.unsub_own_host`/);
  });

  // ── the routes stage ────────────────────────────────────────────────────────
  const API_TOKEN = 'cfat_' + 'R'.repeat(40);
  const ZONE_ID = '0f'.repeat(16);
  const ROW = [{ hostname: 'firm.example-platform.test' }, { hostname: H, role: 'public', brand_id: 7 }];
  // a route of ours as Cloudflare lists it — stated fail closed; `bare` is the same list with no failure mode stated
  const ours = (paths = PATHS) => paths.map((p, i) => ({ id: String(i).padStart(32, 'e'), pattern: H + p, script: 'yc-front-door', request_limit_fail_open: false }));
  const bare = (paths = PATHS) => ours(paths).map(({ request_limit_fail_open: _m, ...r }) => r);
  const gitRules = (over = {}) => [
    [/^git .* rev-parse --short HEAD$/, { stdout: 'abc1234\n' }],
    [/^git .* status --porcelain/, over.status || { stdout: '' }],
    [/^git .* fetch --quiet origin main$/, over.fetch || {}],
    [/^git .* merge-base --is-ancestor HEAD refs\/remotes\/origin\/main$/, over.anc || {}],
  ];
  /**
   * Cloudflare as the stage meets it: the zone's routes (a list that POSTs change), the Custom Domains, the Worker's switch.
   * post: { status (every POST answers it, nothing made), refuse: n, lost: n, throws: n, ignoresMode, silent }; readFails: n = the
   * nth GET of the routes and every later one is a 500.
   */
  function world({ hosts = ROW, routes = [], routesInfo = null, domains = [], domainsInfo = null, zones = undefined, listSilent = false, domainsFail = false, client = null, post = {}, readFails = 0, git = {}, env = { FRONT_DOOR_CF_API_TOKEN: API_TOKEN } } = {}) {
    const st = { routes: routes.map((r) => ({ ...r })), posts: [], reads: 0, calls: [] };
    const reply = (status, obj) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(obj)) });
    const request = async (url, opts = {}) => {
      const u = new URL(url);
      const method = opts.method || 'GET';
      st.calls.push({ method, url, auth: (opts.headers || {}).authorization || null });
      if (u.host !== 'api.cloudflare.com') return noRequest(url);
      if (/\/subdomain$/.test(u.pathname)) return reply(200, { success: true, result: { enabled: false, previews_enabled: false } });
      if (/\/workers\/domains$/.test(u.pathname)) return domainsFail ? reply(500, { success: false, errors: [{ code: 1, message: 'down' }] }) : reply(200, { success: true, result: domains, ...(domainsInfo ? { result_info: domainsInfo } : {}) });
      if (u.pathname === `/client/v4/zones/${ZONE_ID}/workers/routes` && method === 'GET') {
        st.reads += 1;
        if (readFails && st.reads >= readFails) return reply(500, { success: false, errors: [{ code: 1, message: 'x' }] });
        return reply(200, { success: true, result: st.routes.map(({ request_limit_fail_open: mode, ...r }) => (listSilent ? r : { ...r, ...(mode === undefined ? {} : { request_limit_fail_open: mode }) })), ...(routesInfo ? { result_info: routesInfo(st.routes.length) } : {}) });
      }
      if (u.pathname === `/client/v4/zones/${ZONE_ID}/workers/routes` && method === 'POST') {
        const b = JSON.parse(opts.body.toString('utf8'));
        st.posts.push({ auth: (opts.headers || {}).authorization, type: (opts.headers || {})['content-type'], body: b, timeoutMs: opts.timeoutMs });
        const n = st.posts.length;
        if (post.status) return reply(post.status, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
        if (post.throws === n) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
        if (post.refuse === n) return reply(500, { success: false, errors: [{ code: 10001, message: 'internal error' }] });
        const made = { id: String(n).padStart(32, 'd'), pattern: b.pattern, script: b.script, ...(post.silent ? {} : { request_limit_fail_open: post.ignoresMode ? true : b.request_limit_fail_open === true }) };
        st.routes.push(made);
        if (post.lost === n) return reply(500, { success: false, errors: [{ code: 10001, message: 'internal error' }] });
        return reply(200, { success: true, result: made });
      }
      return noRequest(url);
    };
    const f = fakeRunner(baseRules(gitRules(git)));
    const conn = fakeConn({ hosts, client });
    const run = (argv = ['routes', '--host', H]) => runMain([...argv, '--config', configFile()], { runChild: f.run, request, connect: async () => conn, env, zones }).then((r) => ({ ...r, st, f, conn }));
    return { run, st, f, conn };
  }
  const APPLY = ['routes', '--host', H, '--apply'];
  const changing = (st) => st.calls.filter((c) => c.method !== 'GET');
  const noSecretsOut = (r) => { expect(r.text).not.toContain(API_TOKEN); expect(r.text).not.toContain(TOKEN); expect(r.text).not.toContain(ZONE_ID); expect(r.text).not.toContain(ACCOUNT); for (const x of r.st.routes) expect(r.text).not.toContain(x.id); };

  test('read-only, nothing routed: every route named missing, the whole Cache Rule expression on a line of its own, GO naming --apply — and nothing sent that changes anything', async () => {
    const r = await world().run();
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toBe(`GO — CHECK passed, nothing written. --apply will create ${NP} route(s) to yc-front-door, fail closed: ${PATHS.map((p) => H + p).join(', ')}. Save the Cache Rule expression above in the zone FIRST, by hand. Next: node scripts/frontDoor.js routes --host ${H} --apply`);
    expect(r.lines.filter((l) => l.trim() === L.publicCacheRuleExpression(H))).toHaveLength(1);
    expect(r.text).toContain(`· expected routes of ${H} that name yc-front-door: 0 of ${NP}`);
    expect(r.text).toContain(`! expected routes of ${H} that do not exist: ${PATHS.map((p) => H + p).join('  ')}`);
    expect(r.text).toMatch(/the Cache Rule of the zone \(Bypass cache\) is set BY HAND and BEFORE the routes — this stage neither reads nor writes it/);
    expect(changing(r.st)).toEqual([]);
    // read-only: no git question, no API token read (wrangler's login alone), no write to the database
    expect(r.f.calls.some((c) => /^git /.test(c.line))).toBe(false);
    expect(r.st.calls.every((c) => c.auth === 'Bearer ' + TOKEN)).toBe(true);
    expect(r.conn.calls.every((q) => /^(SELECT|SET SESSION)/.test(q))).toBe(true);
    noSecretsOut(r);
  });

  test('read-only needs no API token; with some routes there it names exactly the others', async () => {
    const have = ['/b/*', '/book/*', '/api/book/*', '/m', '/m/*', '/api/m/*', '/api/manage-config', '/u/*', '/api/readonly/front-door*'];
    const r = await world({ routes: ours(have), env: {} }).run();
    expectOneVerdict(r, true);
    const lack = PATHS.filter((p) => !have.includes(p));
    expect(lack).toHaveLength(NP - 9);
    expect(r.verdicts[0]).toContain(`--apply will create ${lack.length} route(s) to yc-front-door, fail closed: ${lack.map((p) => H + p).join(', ')}.`);
    expect(r.text).toContain(`· expected routes of ${H} that name yc-front-door: 9 of ${NP} — ${have.map((p) => H + p).join('  ')}`);
  });

  test('read-only, every route there: ✓, GO "nothing to create", next is check', async () => {
    const r = await world({ routes: ours() }).run();
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toBe(`GO — all ${NP} expected routes of ${H} name yc-front-door; nothing to create. Next: node scripts/frontDoor.js check --host ${H}`);
    expect(r.text).toContain(`✓ expected routes of ${H} that name yc-front-door: ${NP} of ${NP}`);
    expect(r.text).toContain(`✓ expected routes of ${H} that do not exist: none`);
  });

  test('--apply creates exactly the missing routes — one POST each, in the list\'s order, the Worker by name, fail closed, with the API token and a time limit — then reads the list again', async () => {
    const have = ['/b/*', '/m', '/api/readonly/front-door*'];
    const w = world({ routes: ours(have) });
    const before = w.st.routes.map((x) => JSON.stringify(x));
    const r = await w.run(APPLY);
    expectOneVerdict(r, true);
    const lack = PATHS.filter((p) => !have.includes(p));
    expect(r.st.posts.map((p) => p.body)).toEqual(lack.map((p) => ({ pattern: H + p, script: 'yc-front-door', request_limit_fail_open: false })));
    expect(r.st.posts.every((p) => p.auth === 'Bearer ' + API_TOKEN && p.type === 'application/json' && p.timeoutMs === 20000)).toBe(true);
    // nothing but those POSTs changed anything: no PUT, PATCH or DELETE, and every one went to the zone's route list
    expect(changing(r.st).map((c) => [c.method, c.url])).toEqual(lack.map(() => ['POST', `https://api.cloudflare.com/client/v4/zones/${ZONE_ID}/workers/routes`]));
    // wrangler's login token never wrote; the API token never read through wrangler's path
    expect(r.st.calls.filter((c) => c.method !== 'GET').every((c) => c.auth === 'Bearer ' + API_TOKEN)).toBe(true);
    expect(r.st.calls.filter((c) => c.method === 'GET').every((c) => c.auth === 'Bearer ' + TOKEN)).toBe(true);
    // the routes that were there are untouched; the list was read before the first POST and again after the last
    expect(r.st.routes.slice(0, have.length).map((x) => JSON.stringify(x))).toEqual(before);
    expect(r.st.reads).toBe(2);
    const order = r.st.calls.filter((c) => /\/workers\/routes$/.test(c.url)).map((c) => c.method);
    expect(order).toEqual(['GET', ...lack.map(() => 'POST'), 'GET']);
    expect(r.verdicts[0]).toBe(`GO — ${lack.length} route(s) created; all ${NP} expected routes of ${H} name yc-front-door. Next: node scripts/frontDoor.js check --host ${H}`);
    expect(r.text).toContain(`✓ read again: all ${NP} expected routes of ${H} name yc-front-door`);
    expect(r.text).not.toMatch(/did not state the failure mode/);
    // the landed-tree gate and the account guard both ran before the first POST
    expect(r.text).toMatch(/✓ a clean checkout of abc1234, which is on origin\/main/);
    expect(r.text).toMatch(/✓ the zone example-platform\.test is a zone of the configured account/);
    expect(r.conn.calls.every((q) => /^(SELECT|SET SESSION)/.test(q))).toBe(true);
    noSecretsOut(r);
  });

  test('--apply again writes nothing: no POST, no API token needed, GO', async () => {
    const r = await world({ routes: ours(), env: {} }).run(APPLY);
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toBe(`GO — all ${NP} expected routes of ${H} name yc-front-door; nothing was written. Next: node scripts/frontDoor.js check --host ${H}`);
    expect(r.st.posts).toEqual([]);
    expect(changing(r.st)).toEqual([]);
    expect(r.st.reads).toBe(1);
    expect(r.text).toContain('nothing to create: no request that changes anything was sent');
  });

  test.each([
    ['no hosts row', [{ hostname: 'firm.example-platform.test' }], null, /has no hosts row — path routes are for a brand's public host: node scripts\/frontDoor\.js host --public --brand <id> --host shop\.example-platform\.test --allow-other-zone first/],
    ['a row that is off', [{ hostname: H, role: 'public', brand_id: 7, status: 'off' }], null, /the hosts row of shop\.example-platform\.test is 'off', not active/],
    ['an app host', [{ hostname: H }], null, /is an app host, not a brand's public host: the WHOLE hostname goes to the Worker \(a Custom Domain or the route shop\.example-platform\.test\/\*\), never path routes/],
    ['a portal host', [{ hostname: H, role: 'portal', brand_id: 7 }], null, /is a portal host, not a brand's public host: the WHOLE hostname/],
    ['a row of a role nobody knows', [{ hostname: H, role: 'landing', brand_id: 7 }], null, /is a 'landing' host, not a brand's public host: this stage will not guess what it is/],
    ['the firm\'s own public host (no brand)', [{ hostname: H, role: 'public' }], null, /is a public host of the FIRM \(its row carries no brand\): the app answers every path of it, so it takes the one route shop\.example-platform\.test\/\* \(runbook, "The firm's own hosts/],
    ['a client\'s own hostname', [{ hostname: H, role: 'public', brand_id: 7 }], { [H]: 'c'.repeat(36) }, /is a client's own hostname \(its row carries a custom hostname id\): its zone is not ours/],
  ])('refused for %s — read-only and --apply alike, before ANYTHING is asked of Cloudflare or of git', async (_n, hosts, client, re) => {
    for (const argv of [['routes', '--host', H], APPLY]) {
      const r = await world({ hosts, client }).run(argv);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      expect(r.verdicts[0]).toMatch(/Nothing was written$/);
      expect(r.st.calls).toEqual([]);
      expect(r.f.calls).toEqual([]);
    }
  });

  test.each([
    ['the host is a Custom Domain of the Worker', { domains: [{ hostname: H, service: 'yc-front-door' }] }, /is a Custom Domain of yc-front-door: the WHOLE hostname has that Worker for its origin/],
    ['the host is a Custom Domain of the Worker and of another', { domains: [{ hostname: H, service: 'brand-site' }, { hostname: H, service: 'yc-front-door' }] }, /is a Custom Domain of yc-front-door: the WHOLE hostname/],
    ['a route sends the whole hostname to the Worker', { routes: [...ours(), { pattern: `${H}/*`, script: 'yc-front-door' }] }, /a route sends more of shop\.example-platform\.test to yc-front-door than the expected paths: shop\.example-platform\.test\/\* → yc-front-door — pages of the brand's own site go to the app\. Delete it by hand first; this stage deletes nothing/],
    ['a wildcard-hostname route sends the whole hostname to the Worker', { routes: [{ pattern: '*.example-platform.test/*', script: 'yc-front-door' }] }, /a route sends more of .* than the expected paths: \*\.example-platform\.test\/\* → yc-front-door/],
    ['a wider path route of ours (/m*)', { routes: [{ pattern: `${H}/m*`, script: 'yc-front-door' }] }, /than the expected paths: shop\.example-platform\.test\/m\* → yc-front-door/],
    ['an expected pattern names another Worker', { routes: [{ pattern: `${H}/b/*`, script: 'older-worker' }] }, /an expected route of shop\.example-platform\.test names another Worker or none: shop\.example-platform\.test\/b\/\* → older-worker\. Repoint each to yc-front-door in place, by hand .*this stage edits no route/],
    ['an expected pattern names no Worker', { routes: [{ pattern: `${H}/c/*`, script: null }] }, /names another Worker or none: shop\.example-platform\.test\/c\/\* → \(no Worker\)/],
  ])('refused when %s — nothing created, nothing edited, nothing deleted', async (_n, over, re) => {
    for (const argv of [['routes', '--host', H], APPLY]) {
      const r = await world(over).run(argv);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(re);
      expect(r.verdicts[0]).toMatch(/Nothing was written$/);
      expect(changing(r.st)).toEqual([]);
    }
  });

  test('the brand\'s own site is a Worker holding the hostname as a Custom Domain (the first brand host): no refusal — a route runs before a Custom Domain — one line naming it, and the missing routes are created', async () => {
    const domains = [{ hostname: H, service: 'brand-site' }, { hostname: 'x' + H, service: 'yc-front-door' }];
    const ro = await world({ domains }).run();
    expectOneVerdict(ro, true);
    expect(ro.verdicts[0]).toContain(`--apply will create ${NP} route(s) to yc-front-door`);
    expect(ro.lines.filter((l) => l.includes('is a Custom Domain of another Worker'))).toEqual([`  · ${H} is a Custom Domain of another Worker (${H} → brand-site): the brand's own site. A route runs before a Custom Domain, so only the expected paths leave it; this stage leaves it as it is`]);
    expect(changing(ro.st)).toEqual([]);
    const r = await world({ domains }).run(APPLY);
    expectOneVerdict(r, true);
    expect(r.st.posts).toHaveLength(NP);
    expect(changing(r.st).every((c) => c.method === 'POST')).toBe(true);
    const none = await world().run();
    expect(none.text).not.toContain('is a Custom Domain of another Worker');
  });

  test('a route of the brand\'s own, or one that only overlaps an expected path, is left alone: a ! for the overlap, and the missing routes are still created', async () => {
    const theirs = [{ id: 'a'.repeat(32), pattern: `${H}/blog/*`, script: 'brand-site' }, { id: 'b'.repeat(32), pattern: `${H}/m*`, script: 'older-worker' }];
    const r = await world({ routes: theirs }).run(APPLY);
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/! route overlapping an expected path of shop\.example-platform\.test: shop\.example-platform\.test\/m\* → older-worker — not yc-front-door's and not an expected pattern; this stage leaves it as it is/);
    expect(r.st.posts).toHaveLength(NP);
    expect(r.st.routes.slice(0, 2)).toEqual(theirs);
  });

  test('a brand host whose zone is not a zone of the configured account: refused, pointing at the runbook — nothing written', async () => {
    const OWN = 'brand-own.test';
    for (const argv of [['routes', '--host', OWN], ['routes', '--host', OWN, '--apply']]) {
      const r = await world({ hosts: [{ hostname: OWN, role: 'public', brand_id: 7 }] }).run(argv);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/the zone of brand-own\.test, its routes or its Custom Domains could not be read \(zone brand-own\.test is not in the configured account\) — the zone must be a zone of the configured account, found by the host's last two labels .*Nothing was written$/);
      expect(changing(r.st)).toEqual([]);
    }
  });

  test('the routes or the Custom Domains not read: refused, nothing written', async () => {
    const r = await world({ readFails: 1 }).run(APPLY);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/the zone of shop\.example-platform\.test, its routes or its Custom Domains could not be read \(routes of example-platform\.test unread \(HTTP 500\)\).*Nothing was written$/);
    expect(r.st.posts).toEqual([]);
  });

  test.each([
    ['an unclean checkout', { status: { stdout: ' M scripts/frontDoor.js\n' } }, /has uncommitted changes — routes only from a clean checkout of a landed commit; nothing was changed/],
    ['a commit that is not on origin/main', { anc: { code: 1 } }, /is not on origin\/main — routes only what has landed; nothing was changed/],
  ])('--apply from %s is refused before anything is asked of Cloudflare; the read-only run is not', async (_n, git, re) => {
    let r = await world({ git }).run(APPLY);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(re);
    expect(r.st.calls).toEqual([]);
    r = await world({ git }).run();
    expectOneVerdict(r, true);
  });

  test('--allow-unlanded is refused outside a rehearsal, before anything is read or sent', async () => {
    const r = await world().run([...APPLY, '--allow-unlanded']);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/--allow-unlanded is for the rehearsal against the stand-in API only/);
    expect(r.st.calls).toEqual([]);
  });

  test('--apply with routes to create and no API token: refused naming both variables and the permission — nothing sent that changes anything', async () => {
    const r = await world({ env: {} }).run(APPLY);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/this stage calls Cloudflare's Workers Routes API and found no API token: set FRONT_DOOR_CF_API_TOKEN in the environment, or CF_FULL_ACCESS_TOKEN .* — a token with "Workers Routes: Edit" on the brand's zone\. Nothing was sent$/);
    expect(changing(r.st)).toEqual([]);
  });

  test.each([[401], [403]])('Cloudflare refuses the API token (%i): NO-GO after ONE call, naming the permission, printing no part of the token; nothing was created', async (status) => {
    const r = await world({ post: { status } }).run(APPLY);
    expectOneVerdict(r, false);
    expect(r.st.posts).toHaveLength(1);
    expect(r.text).toContain(`✗ ${H}${PATHS[0]}: HTTP ${status}: Cloudflare refused the API token — it is not a live token, or it lacks "Workers Routes: Edit" on the brand's zone (the token comes from FRONT_DOOR_CF_API_TOKEN, else CF_FULL_ACCESS_TOKEN)`);
    expect(r.verdicts[0]).toMatch(new RegExp(`^NO-GO — no route was created, then a call failed \\(.*\\); ${NP} of the ${NP} expected routes of \\S+ still do not exist: .*Run node scripts/frontDoor\\.js routes --host \\S+ --apply again: it creates only what is missing\\.$`));
    noSecretsOut(r);
  });

  test.each([
    ['Cloudflare fails the third call', { refuse: 3 }, 3, 2],
    ['the third call does not answer (a time limit)', { throws: 3 }, 3, 2],
    ['the answer to the third call is lost — the route was made all the same', { lost: 3 }, 3, 3],
  ])('%s: the writing stops there, what was made is counted from the list READ AGAIN, the rest is named, and the same command finishes it', async (_n, post, sent, made) => {
    const w = world({ post });
    let r = await w.run(APPLY);
    expectOneVerdict(r, false);
    expect(r.st.posts).toHaveLength(sent);
    expect(r.st.routes).toHaveLength(made);
    expect(r.verdicts[0]).toContain(`${made} route(s) were created (${PATHS.slice(0, made).map((p) => H + p).join(', ')}), then a call failed (${H}${PATHS[2]}: `);
    expect(r.verdicts[0]).toContain(`${NP - made} of the ${NP} expected routes of ${H} still do not exist: ${PATHS.slice(made).map((p) => H + p).join(', ')}.`);
    expect(r.verdicts[0]).toMatch(/--apply again: it creates only what is missing\. The same reason twice in a row means the API refuses the request itself: create the routes in the dashboard \(runbook, "A brand's public host on someone else's site", step \(c\)\)\.$/);
    // the same command again, the fault gone: only the rest, and GO
    post.refuse = post.throws = post.lost = null;
    r = await w.run(APPLY);
    expectOneVerdict(r, true);
    expect(r.st.posts.slice(sent).map((p) => p.body.pattern)).toEqual(PATHS.slice(made).map((p) => H + p));
    expect(r.st.routes.map((x) => x.pattern)).toEqual(PATHS.map((p) => H + p));
    expect(new Set(r.st.routes.map((x) => x.pattern)).size).toBe(NP);          // no pattern was ever posted twice
  });

  test('the Custom Domain list cannot be read: NO-GO on both runs, nothing is posted — a whole-hostname Custom Domain could be hiding', async () => {
    for (const args of [undefined, APPLY]) {
      const r = await world({ domainsFail: true }).run(args);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/^NO-GO — /);
      expect(r.verdicts[0]).toMatch(/HTTP 500/);
      expect(r.st.posts).toHaveLength(0);
      expect(changing(r.st)).toEqual([]);
    }
  });

  test('the list cannot be read again after the writes: NO-GO that says so, never a GO on the answers of the calls', async () => {
    const r = await world({ readFails: 2 }).run(APPLY);
    expectOneVerdict(r, false);
    expect(r.st.posts).toHaveLength(NP);
    expect(r.verdicts[0]).toMatch(new RegExp(`^NO-GO — ${NP} call\\(s\\) answered that a route was created \\(.*\\), and the zone's routes could not be read again \\(routes of example-platform\\.test unread \\(HTTP 500\\)\\) — what stands now is not shown\\. Run .* --apply again`));
  });

  test('Cloudflare makes the routes failing OPEN whatever was asked: NO-GO naming them — the stage believes what it reads back, not what it sent', async () => {
    const r = await world({ routes: ours(PATHS.slice(0, NP - 2)).map((x) => ({ ...x, request_limit_fail_open: false })), post: { ignoresMode: true } }).run(APPLY);
    expectOneVerdict(r, false);
    expect(r.st.posts.every((p) => p.body.request_limit_fail_open === false)).toBe(true);
    expect(r.verdicts[0]).toBe(`NO-GO — 2 route(s) were created (${PATHS.slice(NP - 2).map((p) => H + p).join(', ')}); 2 route(s) of ${H} naming yc-front-door FAIL OPEN (past the account's daily request limit the brand's own site would answer them): ${PATHS.slice(NP - 2).map((p) => H + p).join(', ')} — set each to "Fail closed (block)" by hand (runbook, "A brand's public host on someone else's site", step (c)); this stage edits no route.`);
  });

  test('an existing route of ours that fails open is a NO-GO of the read-only run too, and nothing is edited', async () => {
    const routes = ours().map((x, i) => ({ ...x, request_limit_fail_open: i === 8 }));
    const r = await world({ routes }).run();
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toContain(`1 route(s) of ${H} naming yc-front-door FAIL OPEN`);
    expect(r.verdicts[0]).toContain(`: ${H}${PATHS[8]} — set each to "Fail closed (block)" by hand`);
    expect(changing(r.st)).toEqual([]);
  });

  test('Cloudflare states no failure mode — not in the answers, not in the list: GO with a ! naming every such route to read in the dashboard', async () => {
    const r = await world({ routes: ours(PATHS.slice(0, NP - 2)), post: { silent: true } }).run(APPLY);
    expectOneVerdict(r, true);
    expect(r.lines.filter((l) => /did not state the failure mode/.test(l))).toHaveLength(1);
    expect(r.text).toContain(`! Cloudflare did not state the failure mode of 2 route(s) of ${H} naming yc-front-door: ${PATHS.slice(NP - 2).map((p) => H + p).join('  ')} — read each once in the dashboard: "Fail closed (block)"`);
    expect(r.verdicts[0]).toBe(`GO — 2 route(s) created; all ${NP} expected routes of ${H} name yc-front-door — the failure mode of 2 route(s) was not stated by Cloudflare: read it in the dashboard (the ! line above). Next: node scripts/frontDoor.js check --host ${H}`);
  });

  test('the failure mode is judged on the list READ AGAIN, over every route of ours: a route whose answer was LOST is named on the NO-GO, and the rerun names the routes of the run before', async () => {
    const post = { lost: 3, silent: true };
    const w = world({ post });
    let r = await w.run(APPLY);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toContain('3 route(s) were created');
    // three routes stand — two answered, one whose answer was lost — and Cloudflare stated the mode of none: all three, on a NO-GO
    expect(r.text).toContain(`! Cloudflare did not state the failure mode of 3 route(s) of ${H} naming yc-front-door: ${PATHS.slice(0, 3).map((p) => H + p).join('  ')} — read each once in the dashboard`);
    // the rerun creates the rest: the three of the run before are routes it did not create, and still nobody stated their mode
    post.lost = null;
    r = await w.run(APPLY);
    expectOneVerdict(r, true);
    expect(r.st.posts).toHaveLength(NP);
    expect(r.text).toContain(`! Cloudflare did not state the failure mode of ${NP} route(s) of ${H} naming yc-front-door: ${PATHS.map((p) => H + p).join('  ')} — read each once in the dashboard`);
    expect(r.verdicts[0]).toBe(`GO — ${NP - 3} route(s) created; all ${NP} expected routes of ${H} name yc-front-door — the failure mode of ${NP} route(s) was not stated by Cloudflare: read it in the dashboard (the ! line above). Next: node scripts/frontDoor.js check --host ${H}`);
  });

  test('a rerun after a part-way failure: the routes of the first run carry no stated mode in the list, the new ones were answered `false` — only the first run\'s are named', async () => {
    // the list never carries the field; the create answers do
    const post = { refuse: 3 };
    const w = world({ post });
    const strip = () => { w.st.routes.forEach((x) => { delete x.request_limit_fail_open; }); };
    let r = await w.run(APPLY);
    expectOneVerdict(r, false);
    expect(r.st.routes).toHaveLength(2);
    expect(r.text).not.toMatch(/did not state the failure mode/);       // both stand in the list as fail closed
    strip();                                                            // from here the LIST says nothing of the two
    post.refuse = null;
    r = await w.run(APPLY);
    // the new ones are in the list with their mode (the world lists what it made); the two of the first run are not stated anywhere
    expectOneVerdict(r, true);
    expect(r.text).toContain(`! Cloudflare did not state the failure mode of 2 route(s) of ${H} naming yc-front-door: ${PATHS.slice(0, 2).map((p) => H + p).join('  ')} — read each once in the dashboard`);
    expect(r.verdicts[0]).toContain(`${NP - 2} route(s) created; all ${NP} expected routes of ${H} name yc-front-door — the failure mode of 2 route(s) was not stated by Cloudflare`);
    // …and a create answer that said `false` counts as stated even when the list is silent about that route
    const w2 = world({ routes: bare(PATHS.slice(0, 1)) });
    const run2 = w2.run(APPLY);
    r = await run2;
    expectOneVerdict(r, true);
    expect(r.text).toContain(`! Cloudflare did not state the failure mode of 1 route(s) of ${H} naming yc-front-door: ${H}${PATHS[0]} — read`);
  });

  test('the LIST carries no failure mode at all, the create answers do: a route this run created and was answered `false` for is stated — the rerun, which created none, names them all', async () => {
    const w = world({ listSilent: true });
    let r = await w.run(APPLY);
    expectOneVerdict(r, true);
    expect(r.text).not.toMatch(/did not state the failure mode/);
    expect(r.verdicts[0]).toBe(`GO — ${NP} route(s) created; all ${NP} expected routes of ${H} name yc-front-door. Next: node scripts/frontDoor.js check --host ${H}`);
    r = await w.run(APPLY);
    expectOneVerdict(r, true);
    expect(r.text).toContain(`! Cloudflare did not state the failure mode of ${NP} route(s) of ${H} naming yc-front-door: `);
  });

  test('the read-only run and a rerun with nothing to create say it too; a route stated fail closed is never named', async () => {
    let r = await world({ routes: [...ours(PATHS.slice(0, NP - 1)), ...bare(PATHS.slice(NP - 1))] }).run();
    expectOneVerdict(r, true);
    expect(r.text).toContain(`! Cloudflare did not state the failure mode of 1 route(s) of ${H} naming yc-front-door: ${H}${PATHS[NP - 1]} — read`);
    r = await world({ routes: bare() }).run(APPLY);
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toBe(`GO — all ${NP} expected routes of ${H} name yc-front-door; nothing was written — the failure mode of ${NP} route(s) was not stated by Cloudflare: read it in the dashboard (the ! line above). Next: node scripts/frontDoor.js check --host ${H}`);
    r = await world({ routes: ours() }).run(APPLY);
    expect(r.text).not.toMatch(/did not state the failure mode/);
  });

  test('a route that FAILS OPEN and others with no mode stated: the NO-GO for the open one, and the ! line for the others above it', async () => {
    const routes = [...bare(PATHS.slice(0, 2)), ...ours(PATHS.slice(2)).map((x, i) => ({ ...x, request_limit_fail_open: i === 0 }))];
    const r = await world({ routes }).run(APPLY);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toContain(`1 route(s) of ${H} naming yc-front-door FAIL OPEN`);
    expect(r.text).toContain(`! Cloudflare did not state the failure mode of 2 route(s) of ${H} naming yc-front-door: ${H}${PATHS[0]}  ${H}${PATHS[1]} — read`);
  });

  test.each([
    ['total_count above the rows returned', { routesInfo: (n) => ({ page: 1, per_page: 20, count: n, total_count: n + 6, total_pages: 1 }) }, /routes of example-platform\.test unread \(the answer holds \d+ of \d+ — a part of a list is not the list\)/],
    ['more than one page', { routesInfo: () => ({ page: 1, total_pages: 2 }) }, /routes of example-platform\.test unread \(the answer is page 1 of 2 — a part of a list is not the list\)/],
    ['the Custom Domain list cut short', { domainsInfo: { total_count: 2 } }, /custom domains of example-platform\.test unread \(the answer holds 0 of 2 — a part of a list is not the list\)/],
  ])('a list whose own result_info says there is more (%s) is NOT READ: refused on both runs, nothing posted — a route on the part not returned would be created twice or missed', async (_n, o, re) => {
    for (const args of [undefined, APPLY]) {
      const r = await world({ routes: ours(PATHS.slice(0, 5)), ...o }).run(args);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/could not be read \(/);
      expect(r.verdicts[0]).toMatch(re);
      expect(r.st.posts).toHaveLength(0);
    }
  });

  test('a result_info that agrees with the rows is a list that was read: the stage goes on', async () => {
    const r = await world({ routesInfo: (n) => ({ page: 1, per_page: 50, count: n, total_count: n, total_pages: 1 }), domainsInfo: { total_count: 0, total_pages: 0 } }).run(APPLY);
    expectOneVerdict(r, true);
    expect(r.st.posts).toHaveLength(NP);
  });

  test.each([
    ['another account', { id: OTHER }],
    ['no account at all', undefined],
  ])('the zone of a brand host is answered under %s — the request\'s account filter is not proof: "not in the configured account", no list read, nothing posted', async (_n, account) => {
    const OWN = 'www.brand-own.test';
    const zobj = (acct) => ({ id: ZONE_ID, name: 'brand-own.test', status: 'active', plan: { name: 'Free Website' }, ...(acct ? { account: acct } : {}) });
    const zones = (acct) => (url) => (new URL(url).searchParams.get('name') === 'brand-own.test' ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result: [zobj(acct)] })) } : zonesAnswer(url));
    const hosts = [{ hostname: OWN, role: 'public', brand_id: 7 }];
    for (const more of [[], ['--apply']]) {
      const r = await world({ hosts, zones: zones(account) }).run(['routes', '--host', OWN, ...more]);
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/could not be read \(zone brand-own\.test is not in the configured account \(Cloudflare lists it under another account, or under none\)\)/);
      expect(r.st.calls.some((c) => /workers\/(routes|domains)/.test(c.url))).toBe(false);
      expect(r.st.posts).toHaveLength(0);
    }
    // the same zone under the configured account (in capitals) is read
    const ok = await world({ hosts, zones: zones({ id: ACCOUNT.toUpperCase() }) }).run(['routes', '--host', OWN]);
    expectOneVerdict(ok, true);
    expect(ok.verdicts[0]).toContain(`--apply will create ${NP} route(s)`);
  });

  const OLD = { id: 'c'.repeat(32), pattern: `${H}/js/vendor/sweetalert2-11.20.0.all.min.js`, script: 'yc-front-door', request_limit_fail_open: false };
  test('a vendored file\'s OLD route (a version bump leaves it; the stage deletes nothing): a ! line, and the stage works beside it — the new name\'s route is created', async () => {
    const NEW = '/js/vendor/sweetalert2-11.26.25.all.min.js';
    const w = world({ routes: [...ours(PATHS.filter((p) => p !== NEW)), OLD] });
    let r = await w.run();
    expectOneVerdict(r, true);
    expect(r.text).toContain(`! route of yc-front-door for a vendored file the list no longer names: ${OLD.pattern} → yc-front-door — left as it is (a version bump's old file name). Delete it by hand once the deploy serving the new name is live; until then node scripts/frontDoor.js check --host ${H} marks it ✗`);
    expect(r.verdicts[0]).toContain(`--apply will create 1 route(s) to yc-front-door, fail closed: ${H}${NEW}.`);
    r = await w.run(APPLY);
    expectOneVerdict(r, true);
    expect(r.st.posts.map((x) => x.body.pattern)).toEqual([H + NEW]);
    expect(r.st.routes.some((x) => x.pattern === OLD.pattern)).toBe(true);     // still there: nothing is deleted
    expect(changing(r.st).every((c) => c.method === 'POST')).toBe(true);
  });

  test.each([
    ['a folder of vendored files', `${H}/js/vendor/*`],
    ['a file deeper than the vendor folder', `${H}/js/vendor/x/y.js`],
    ['a file outside the vendor folders', `${H}/js/app.js`],
    ['the vendor folder itself', `${H}/css/vendor/`],
    ['a vendored file on http only', `http://${H}/js/vendor/old.js`],
    ['a vendored file of every host of the zone', `*example-platform.test/js/vendor/old.js`],
  ])('only ONE exact vendored file is worked beside: %s is refused like every other extra route of ours', async (_n, pattern) => {
    const r = await world({ routes: [...ours(PATHS.slice(0, 4)), { pattern, script: 'yc-front-door' }] }).run(APPLY);
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toContain(`a route sends more of ${H} to yc-front-door than the expected paths: ${pattern} → yc-front-door`);
    expect(r.st.posts).toHaveLength(0);
  });

  test('cloudflareTriggers reads a route\'s failure mode only when Cloudflare states it as a boolean', async () => {
    const routes = [{ pattern: `${H}/b/*`, script: 'yc-front-door', request_limit_fail_open: true }, { pattern: `${H}/m`, script: 'yc-front-door', request_limit_fail_open: 'no' }, { pattern: `${H}/m/*`, script: 'yc-front-door' }];
    const r = await world({ routes }).run();
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toContain(`1 route(s) of ${H} naming yc-front-door FAIL OPEN`);
    expect(r.verdicts[0]).toContain(`: ${H}/b/* — set each`);
  });

  test('the stage\'s source: one changing verb (POST), to the zone\'s route list alone; no DELETE, PUT or PATCH; no write to the database; the Cache Rule is never asked', () => {
    const src = fs.readFileSync(path.join(REPO, 'scripts', 'frontDoor.js'), 'utf8');
    const a = src.indexOf('async function stageRoutes(ctx) {');
    const body = src.slice(a, src.indexOf('\n}\n', a));
    expect(a).toBeGreaterThan(0);
    expect(body.match(/ctx\.cfApi\('(\w+)'/g)).toEqual(["ctx.cfApi('POST'"]);
    expect(body).toContain("ctx.cfApi('POST', `/zones/${s0.trig.zone.id}/workers/routes`, { pattern, script: WORKER, request_limit_fail_open: false })");
    expect(body).not.toMatch(/DELETE|'PUT'|'PATCH'|rulesets|ctx\.wrangler\(|INSERT|UPDATE |ctx\.req\(|writeFile/);
    expect(body).toContain("await assertLandedTree(ctx, 'routes');");
    expect(body.indexOf("await assertLandedTree(ctx, 'routes');")).toBeLessThan(body.indexOf('cloudflareTriggers(ctx, host)') < 0 ? Infinity : body.indexOf('const s0 = await read();'));
    // the whole-run dispatch knows the stage
    expect(src).toContain('host: stageHost, routes: stageRoutes, prove: stageProve,');
  });
});

// The database a run reads is the ENVIRONMENT's: .env's unless a variable was set before the run (dotenv is called
// without override, which is how prove is pointed at another tenant's schema). The label printed on the stage's
// lines must not say otherwise, and must not carry the schema's name — those lines are pasted into shared places.
// Pinned on source: the branch that sets it opens the real connection, which no test may.
describe('the label of the database a run reads', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'frontDoor.js'), 'utf8');
  test('it says the environment names the database, never ".env" alone and never the schema', () => {
    const labels = src.split('\n').filter((l) => /^\s*ctx\.dbLabel = /.test(l));
    expect(labels).toHaveLength(2);                                   // the rehearsal's, and the real one
    const real = labels.find((l) => !l.includes('L.TEST_DB'));
    expect(real.match(/the database the environment names \(production; \.env unless set before the run\)/g)).toHaveLength(2);   // with and without admin_user
    expect(real).not.toMatch(/the database of \.env/);
    expect(real).not.toMatch(/process\.env\.database|\$\{/);          // no schema name, nothing interpolated
    expect(src).not.toContain("Host and database are always .env's");
    expect(src.match(/require\('dotenv'\)\.config\(\{ path: path\.join\(ROOT, '\.env'\) \}\)/g)).toHaveLength(2);   // no override: a variable already set wins
  });
});
