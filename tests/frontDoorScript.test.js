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

const ACCOUNT = 'a1'.repeat(16);
const OTHER = 'b2'.repeat(16);
const TOKEN = 'tok_' + 'Q'.repeat(40);
const ORIGIN = 'https://svc-abc123-ue.a.run.app';

const unstubbed = [];
const realFetch = global.fetch;
beforeAll(() => { global.fetch = async (u) => { unstubbed.push('fetch ' + String(u)); throw new Error('UNSTUBBED fetch'); }; });
afterAll(() => { global.fetch = realFetch; });
afterEach(() => { const seen = unstubbed.splice(0); expect(seen).toEqual([]); });
const noRequest = async (url) => { unstubbed.push('request ' + String(url)); throw new Error('UNSTUBBED request ' + url); };
const noRun = async (cmd, args) => { unstubbed.push('child ' + [cmd, ...(args || [])].join(' ').slice(0, 120)); throw new Error('UNSTUBBED child ' + cmd); };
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

  test.each([
    [[], /name a stage/], [['nonsense'], /unknown stage/], [['check', 'deploy'], /one stage at a time/], [['check', '--apply'], /read-only/],
    [['prove', '--apply', '--host', 'a.example.test'], /read-only/], [['deploy', '--yes'], /unknown argument/], [['host', '--apply'], /needs --host/],
    [['host', '--host'], /needs a value/], [['host', '--host', '--apply'], /needs a value/], [['host', '--host', 'A.Example.test'], /lower-case DNS/],
    [['host', '--host', 'https://a.example.test'], /lower-case DNS/], [['host', '--host', 'a.example.test/x'], /lower-case DNS/],
    [['prove'], /--host <hostname> or --direct/], [['prove', '--direct', '--host', 'a.example.test'], /not both/], [['secret', '--direct'], /belongs to prove/],
  ])('refused: %j', (argv, re) => expect(() => FD.parseArgs(argv)).toThrow(re));
});

// ─────────────────────────────────────────────────────────────────────────────
// main() with the outside world replaced
// ─────────────────────────────────────────────────────────────────────────────

function configFile(extra = '', { account = ACCOUNT, other = OTHER, zone = 'example-platform.test' } = {}) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-fd-test-')), 'front-door.env');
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
  return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result: hit ? [{ id: '0f'.repeat(16), name: 'example-platform.test', plan: { name: 'Free Website' }, account: { id: owner } }] : [] })) };
};
/** `inner`, with the zone list answered first — by `zones(url)` when given. */
const withZones = (inner, zones = zonesAnswer) => async (url, opts) => (String(url).startsWith(ZONES_URL) ? zones(url) : inner(url, opts));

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
const baseRules = (over = []) => [
  ...over,
  [/wrangler@4\.168\.0 --config \S+ --version$/, { stdout: ' ⛅️ wrangler 4.168.0\n' }],
  [/wrangler@4\.168\.0 --config \S+ whoami --json$/, { stdout: WHOAMI }],
  [/wrangler@4\.168\.0 --config \S+ auth token --json$/, { stdout: JSON.stringify({ type: 'oauth', token: TOKEN }) }],
];

async function runMain(argv, { zones, ...deps } = {}) {
  const lines = [];
  const r = await FD.main(argv, { write: (s) => lines.push(s), sleep: async () => {}, env: {}, runChild: noRun, connect: noConnect, ...deps, request: withZones(deps.request || noRequest, zones) });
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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-fd-tmp-'));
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
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-fd-wdir-'));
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
    const request = async (url, opts = {}) => {
      const u = new URL(url);
      const through = u.host === TARGET;
      const p = opts.rawPath != null ? opts.rawPath : u.pathname + u.search;
      const reply = (status, obj, headers = {}) => ({ status, headers, body: Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)) });
      if (u.host === 'api.cloudflare.com') {
        // Cloudflare's API, as the public host's key gate reads it: the zone (runMain's `zones`), the Worker's switch, the Custom Domains, the routes
        if (over.cfDown) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
        if (/\/subdomain$/.test(u.pathname)) return reply(200, { success: true, result: { enabled: false, previews_enabled: false } });
        if (/\/workers\/domains$/.test(u.pathname)) return reply(200, { success: true, result: [] });
        if (/\/workers\/routes$/.test(u.pathname)) return over.cfRoutesReply ? reply(...over.cfRoutesReply) : reply(200, { success: true, result: over.cfRoutes || L.PUBLIC_ROUTE_PATHS.map((p) => ({ pattern: TARGET + p, script: 'yc-front-door' })) });
        return reply(404, { success: false });
      }
      if (u.host === 'www.cloudflare.com') return reply(200, u.pathname === '/ips-v4' ? Array.from({ length: 12 }, (_, i) => `173.245.${48 + i}.0/24`).join('\n') : '2400:cb00::/32\n2606:4700::/32');
      if (over.unreachable && through) throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
      if (over.uploadTimeout && opts.method === 'POST' && through) throw Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' });
      if (over.dnsDown && opts.method === 'POST') throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${u.host}`), { code: 'ENOTFOUND' });
      if (opts.family === 6 && !over.v6) throw Object.assign(new Error('no route'), { code: 'ENETUNREACH' });
      if (p === '/p') return reply(over.followed && through ? 200 : 302, '', over.followed && through ? {} : { location: 'https://public.example.test/p' });
      if (p === '/scripts.js') return reply(200, over.poison && through ? 'other bytes' : 'console.log(1)', through && over.cache ? { 'cf-cache-status': over.cache } : {});
      if (p === '/api/manage-config' && through) {
        const i = manageAsked++;
        const cache = Array.isArray(over.manageCache) ? over.manageCache[i] : over.cache;
        return reply(over.manageStatus ? over.manageStatus[i] : 200, { firm: TARGET }, cache ? { 'cf-cache-status': cache } : {});
      }
      if (!p.startsWith('/api/readonly/front-door')) return reply(404, 'not found');
      const key = (opts.headers || {})['x-readonly-api-key'];
      if (over.keylessThrows && through && !key) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      if (over.keylessStatus && through && !key && opts.method !== 'POST') return reply(over.keylessStatus, 'the brand\'s own site');
      if (over.status && through && (key || !over.host)) return reply(over.status, { error: 'x' });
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
  const DB = { appUrl: APP, hosts: [{ hostname: HOST }, { hostname: 'public.example.test', role: 'public' }, { hostname: 'off.example-platform.test', status: 'off' }] };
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
    return runMain([...argv, '--config', configFile()], { runChild: fakeRunner([]).run, request, env, uploadBytes: UP, connect: async () => conn, ...deps }).then((r) => ({ ...r, w, calls, conn }));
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
      write: (s) => lines.push(s), sleep: async () => {}, env: { YC_SESSION_KEY: KEY }, runChild: fakeRunner([]).run, connect: async () => fakeConn(DB), uploadBytes: UP,
      request: async (_u, opts) => { throw new Error(`Invalid character in header content ["x-readonly-api-key"]: ${opts.headers['x-readonly-api-key']}`); },
    });
    expect(r.ok).toBe(false);
    expect(lines.join('\n')).toMatch(/did not answer \(Invalid character in header content/);
    expect(lines.join('\n')).not.toContain(KEY);
  });

  test('an unreachable host is a NO-GO', async () => {
    const r = await prove({ unreachable: true });
    expectOneVerdict(r, false);
    expect(r.verdicts[0]).toMatch(/did not answer/);
  });

  // ── a brand's public host: the proofs are picked by the ROLE of the host's active row ──
  describe('a public host (the row\'s role is public)', () => {
    const PUB = 'public.example.test';                       // an active public row of DB; its zone is example.test
    const pubZones = (url) => {
      const q = new URL(url).searchParams;
      const hit = q.get('name') === 'example.test' && q.get('account.id') === ACCOUNT;
      return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result: hit ? [{ id: '0e'.repeat(16), name: 'example.test', plan: { name: 'Free Website' }, account: { id: ACCOUNT } }] : [] })) };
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

    test('an APP host asks no keyless question per family — its proofs are what they were', async () => {
      const r = await prove({ v6: true });
      expectOneVerdict(r, true);
      for (const fam of [4, 6]) expect(r.calls.filter((c) => new URL(c.url).host === HOST && c.family === fam).map((c) => !!c.key)).toEqual([true]);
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
      expect(app.calls.some((c) => new URL(c.url).host === 'api.cloudflare.com')).toBe(false);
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
        expect(src).toMatch(/const send = keyedSender\(ctx, key, pub \? \{ origin: new URL\(via\)\.origin, families: gate\.families \} : false\);/);
        expect(src.match(/keyedSender\(/g)).toHaveLength(3);          // the definition, prove --direct's (an app host), and the stage's one
      });
    });

    test('everything as the contract says → GO naming what is left by hand; only the routed paths were asked of the host', async () => {
      const r = await provePub();
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toBe('GO — every proof passed through the public host public.example.test. Next: Fred: open a booking link and a manage link on public.example.test by hand (runbook, "A brand\'s public host on someone else\'s site")');
      expect(r.text).toMatch(/✓ the host is a public host/);
      expect(r.text).not.toMatch(/the host is an app host|sign in at the host|runbook step 8/);
      // through the host: the diagnostic path and /api/manage-config — and nothing else, since nothing else is routed
      expect([...new Set(pathsAsked(r, PUB))].sort()).toEqual(['/api/manage-config', ...SENT].sort());
      expect(pathsAsked(r, PUB).filter((p) => p === '/api/manage-config')).toHaveLength(2);
      // no byte comparison with the direct path, no /p and no /scripts.js anywhere
      expect([...new Set(pathsAsked(r, 'app.example.test'))].sort()).toEqual([...SENT].sort());
      expect(r.calls.some((c) => c.path === '/p' || c.path === '/scripts.js')).toBe(false);
      expect(r.text.match(/NOT tested on a public host: that a redirect passes unfollowed \(GET \/p\)/g)).toHaveLength(1);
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

    test('the ROW decides, not what the origin says: an APP row whose origin answers "public" fails host_kind and still gets the app proofs', async () => {
      const r = await prove({ kind: 'public' });
      expectOneVerdict(r, false);
      expect(r.verdicts[0]).toMatch(/failed through firm\.example-platform\.test: host_kind\.$/);
      expect(r.text).toMatch(/GET \/p: 302/);
      expect(r.text).toMatch(/\/scripts\.js twice/);
      expect(r.text).not.toMatch(/NOT tested on a public host|is a PUBLIC host/);
      expect(r.calls.some((c) => new URL(c.url).pathname === '/api/manage-config')).toBe(false);
      expect(r.calls.some((c) => new URL(c.url).host === 'api.cloudflare.com')).toBe(false);        // the app variant asks Cloudflare nothing
    });

    test('the app\'s own host is never looked up and gets the app proofs, whatever rows exist', async () => {
      const db = { appUrl: 'https://public.example.test', hosts: [{ hostname: PUB, role: 'public' }] };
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
function fakeConn({ appUrl = 'https://app.example.test', hosts = [], secretSet = false, mode = null } = {}) {
  const calls = [];
  const host = (h, i) => ({ id: i + 1, hostname: h.hostname, role: h.role || 'app', is_primary: 0, redirect_to_primary: 0, brand_id: null, status: h.status || 'active' });
  const query = async (sql) => {
    calls.push(sql);
    if (/^SET SESSION /.test(sql)) return [[]];
    if (/`key` = 'app_url'/.test(sql)) return [appUrl == null ? [] : [{ v: appUrl }]];
    if (/`key` = 'front_door_mode'/.test(sql)) return [mode ? [{ v: mode }] : []];
    if (/information_schema\.COLUMNS .*'app_settings'/.test(sql)) return [[{ c: 'key', t: 'varchar', k: 'PRI' }, { c: 'value', t: 'text', k: '' }, { c: 'is_secret', t: 'tinyint', k: '' }, { c: 'updated_at', t: 'timestamp', k: '', x: 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP' }]];
    if (/information_schema\.COLUMNS .*'hosts'/.test(sql)) return [['id', 'hostname', 'role', 'is_primary', 'redirect_to_primary', 'brand_id', 'status'].map((c) => ({ c, d: null }))];
    if (/information_schema\.STATISTICS .*'hosts'/.test(sql)) return [[{ i: 'uq_hosts_hostname' }]];
    if (/^SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts ORDER BY/.test(sql)) return [hosts.map(host)];
    if (/^SELECT `key` AS k, \(`value` IS NOT NULL/.test(sql)) return [secretSet ? [{ k: 'front_door_secret', is_set: 1, s: 1, age: 9000 }] : []];
    throw new Error('fakeConn: a statement this stand-in does not answer: ' + sql.slice(0, 80));
  };
  return { calls, query, end: async () => {} };
}

// ─────────────────────────────────────────────────────────────────────────────
describe('routes that cover a host (Cloudflare\'s matching rules)', () => {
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
    ['*.example.com/*', true], ['*example.com/*', true], ['*/*', true], ['https://*.Example.com/*', true],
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
  const PUBROW = [{ hostname: H, role: 'public', status: 'active' }];
  const full = { accountProven: true, host: H, worker: { deployed: true }, secretSet: true, workerReady: true, mode: 'accept', hosts: [{ hostname: H, role: 'app', status: 'active' }], routed: true, log: { unread: null } };

  test.each([
    ['nothing exists', { worker: { deployed: false } }, true, /Next: node scripts\/frontDoor\.js deploy --apply$/],
    ['no secret row', { secretSet: false }, true, /Next: node scripts\/frontDoor\.js secret --apply$/],
    ['the Worker lacks a secret', { workerReady: false }, true, /Next: node scripts\/frontDoor\.js secret --apply$/],
    ['the mode is unread', { mode: null }, true, /mode could not be read.*Next: log gcloud in and run check again$/],
    ['mode off, the log read', { mode: 'off' }, true, /still runs mode off\. Next: Fred: runbook step 4 \(FRONT_DOOR_MODE=accept/],
    ['mode off, the log read and empty', { mode: 'off', log: { unread: null } }, true, /runbook step 4/],
    ['no hosts row: both forms of the host stage are named', { hosts: [] }, true, /^GO — mode accept; no hosts row for the host yet\. Next: node scripts\/frontDoor\.js host --apply --host firm\.example-platform\.test \(an app host under the platform domain\), or node scripts\/frontDoor\.js host --public --brand <id> --host firm\.example-platform\.test \(a brand's public host\)$/],
    ['the row is off', { hosts: [{ hostname: H, role: 'app', status: 'off' }] }, true, /host --apply --host/],
    ['the row is public and off', { hosts: [{ hostname: H, role: 'public', status: 'off' }] }, true, /no hosts row for the host yet\. Next: node scripts\/frontDoor\.js host --apply --host/],
    ['a row of an unknown role', { hosts: [{ hostname: H, role: 'staff', status: 'active' }] }, true, /host --apply --host/],
    ['a public row of another host', { hosts: [{ hostname: 'x' + H, role: 'public', status: 'active' }] }, true, /host --apply --host/],
    ['a public row, every expected route names the Worker', { hosts: PUBROW, missing: [] }, true, /^GO — mode accept, firm\.example-platform\.test is a public host and all 8 of its expected routes name the Worker\. Next: node scripts\/frontDoor\.js prove --host firm\.example-platform\.test$/],
    ['a public row, no expected route', { hosts: PUBROW, missing: [...L.PUBLIC_ROUTE_PATHS], routed: false }, true, /is a public host; none of its 8 expected routes exists\. Next: Fred: runbook, "A brand's public host on someone else's site" \(the Cache Rule, then the path routes\), then node scripts\/frontDoor\.js check --host firm\.example-platform\.test$/],
    ['a public row, two expected routes missing', { hosts: PUBROW, missing: ['/m', '/api/readonly/front-door*'], routed: false }, true, /^GO — mode accept, firm\.example-platform\.test is a public host; 2 of its 8 expected routes do not exist: firm\.example-platform\.test\/m, firm\.example-platform\.test\/api\/readonly\/front-door\*\. Next: Fred: runbook, "A brand's public host on someone else's site", step \(c\) — add them, each to yc-front-door, then node scripts\/frontDoor\.js check --host firm\.example-platform\.test$/],
    ['a public row whose routes were not read', { hosts: PUBROW, routed: undefined }, true, /is a public host; its routes were not read \(the ! line above\)\. Next: put that right, then node scripts\/frontDoor\.js check --host/],
    ['a public row: "routed" alone never sends it to prove', { hosts: PUBROW, routed: true }, true, /its routes were not read/],
    ['a public row with one route missing never goes to prove, whatever routed says', { hosts: PUBROW, missing: ['/m'], routed: true }, true, /1 of its 8 expected routes do not exist: firm\.example-platform\.test\/m\./],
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
  function checkWorld({ log = { stdout: '[]' }, routes = [], domains = [], domainsReply = null, secrets = ['FRONT_DOOR_SECRET', 'ORIGIN_URL'], conn = {}, describe: desc = { stdout: describeJson() }, hostDiag = null } = {}) {
    const f = fakeRunner(baseRules([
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
      if (/api\.cloudflare\.com\/client\/v4\/accounts\/[0-9a-f]{32}\/workers\/scripts\/yc-front-door\/subdomain$/.test(url)) return reply(200, { success: true, result: { enabled: false, previews_enabled: false } });
      if (/api\.cloudflare\.com\/client\/v4\/zones\/[0-9a-f]{32}\/workers\/routes$/.test(url)) return reply(200, { success: true, result: routes });
      if (/api\.cloudflare\.com\/client\/v4\/accounts\/[0-9a-f]{32}\/workers\/domains\?/.test(url)) return domainsReply || reply(200, { success: true, result: domains });
      return noRequest(url);
    };
    return { f, request, requests, connect: async () => fakeConn({ appUrl: APP, secretSet: true, hosts: [{ hostname: H }], ...conn }) };
  }
  const check = async (w, argv = ['check', '--host', H], { cfg = configFile(), zones } = {}) => runMain([...argv, '--config', cfg], { runChild: w.f.run, request: w.request, connect: w.connect, zones });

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
    ['a wildcard over everything, with a scheme', 'https://*/*'],
  ];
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

  // ── a brand's public host: path routes, each a route of its own ───────────────
  describe('a public host and its path routes', () => {
    const PATHS = L.PUBLIC_ROUTE_PATHS;
    const ours = (paths = PATHS) => paths.map((p) => ({ pattern: H + p, script: 'yc-front-door' }));
    const pubConn = { mode: 'accept', hosts: [{ hostname: H, role: 'public' }] };
    const pubCheck = (o) => check(checkWorld({ conn: pubConn, hostDiag: 401, ...o }));
    const lineOf = (r, re) => r.lines.find((l) => re.test(l));

    test('the expected routes are the eight paths the app serves on a public host — /m and /m/*, never /m*', () => {
      expect([...PATHS]).toEqual(['/b/*', '/book/*', '/api/book/*', '/m', '/m/*', '/api/m/*', '/api/manage-config', '/api/readonly/front-door*']);
      expect(Object.isFrozen(PATHS)).toBe(true);
      // what routes/pageLanding.js serves for booking and manage is covered, and /media… of the brand's own site is not
      const covered = (path) => PATHS.some((p) => L.routeCoversUrl(H + p, H, path));
      for (const path of ['/b/slug', '/book/slug', '/b/slug?c=tok', '/api/book/slug/config', '/api/book/slug/slots?date=2026-12-09', '/api/book/slug', '/m', '/m/', '/m/tok', '/api/m/tok', '/api/m/tok/slots?date=x', '/api/m/tok/cancel', '/api/manage-config', FD.DIAG, FD.DIAG + '?x=%2F']) expect([path, covered(path)]).toEqual([path, true]);
      for (const path of ['/', '/media', '/mediation/about', '/menu', '/b', '/book', '/api/readonly/sql', '/api/version', '/scripts.js', '/p', '/m?x=1', '/api/manage-config?x=1']) expect([path, covered(path)]).toEqual([path, false]);
    });

    test('all eight name our Worker: ✓, next is prove; the host is asked for the diagnostic path without a key, not /api/version', async () => {
      const w = checkWorld({ conn: pubConn, routes: ours(), hostDiag: 401 });
      const r = await check(w);
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/is a public host and all 8 of its expected routes name the Worker\. Next: node scripts\/frontDoor\.js prove --host/);
      expect(lineOf(r, /expected routes of /)).toMatch(/^\s+✓ expected routes of firm\.example-platform\.test\s+all 8 name yc-front-door$/);
      expect(r.text).not.toMatch(/✗ (route|Custom)/);
      expect(w.requests.filter((q) => new URL(q.url).host === H).map((q) => new URL(q.url).pathname)).toEqual([FD.DIAG]);
      expect(r.text).toMatch(/✓ https:\/\/firm\.example-platform\.test\/api\/readonly\/front-door\s+401 without a key, through Cloudflare — the app's key gate: this path reaches the app/);
      expect(w.requests.filter((q) => new URL(q.url).host === H).every((q) => !q.headers.authorization && !q.headers['x-readonly-api-key'])).toBe(true);
    });

    test.each(PATHS.map((p) => [p]))('with %s missing the host is NOT routed: a ! row naming exactly that route, GO to the runbook step and never to prove', async (gone) => {
      const r = await pubCheck({ routes: ours(PATHS.filter((p) => p !== gone)) });
      expectOneVerdict(r, true);
      expect(lineOf(r, /that do not exist/)).toMatch(new RegExp(`^\\s+! expected routes of \\S+ that do not exist\\s+${(H + gone).replace(/[.*+?/]/g, '\\$&')}$`));
      expect(r.verdicts[0]).toContain(`1 of its 8 expected routes do not exist: ${H}${gone}.`);
      expect(r.verdicts[0]).toMatch(/step \(c\) — add them/);
      expect(r.verdicts[0]).not.toMatch(/prove --host/);
      expect(r.text).not.toMatch(/all 8 name/);
    });

    test('a route of the hostname that only LOOKS like an expected one does not count: /m* for /m and /m/*, another case, http only, another host', async () => {
      const r = await pubCheck({ routes: [...ours(PATHS.filter((p) => !['/m', '/m/*', '/b/*', '/book/*'].includes(p))), { pattern: `${H}/B/*`, script: 'older-worker' }, { pattern: `http://${H}/book/*`, script: 'older-worker' }, { pattern: `x${H}/m`, script: 'yc-front-door' }, { pattern: `${H}/m*`, script: 'older-worker' }] });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toContain(`4 of its 8 expected routes do not exist: ${H}/b/*, ${H}/book/*, ${H}/m, ${H}/m/*.`);
    });

    test('no route of the host: none of the eight exists → the runbook section; the brand\'s own site answering the diagnostic path is a fact, not a ✗', async () => {
      const r = await pubCheck({ routes: [{ pattern: `other.${H}/b/*`, script: 'yc-front-door' }], hostDiag: 404 });
      expectOneVerdict(r, true);
      expect(r.verdicts[0]).toMatch(/is a public host; none of its 8 expected routes exists\. Next: Fred: runbook, "A brand's public host/);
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
    ])('a route naming OUR Worker that is not an expected one (%s) is a ✗ — with all eight in place too: pages of the brand\'s own site would go to the app', async (_n, pattern) => {
      for (const base of [[], ours()]) {
        const r = await pubCheck({ routes: [...base, { pattern, script: 'yc-front-door' }] });
        expectOneVerdict(r, false);
        expect(r.verdicts[0]).toMatch(/marked ✗/);
        const line = lineOf(r, /✗ route sending more of/);
        expect(line).toContain(`${pattern} → yc-front-door — names yc-front-door and is not one of the expected path routes: it hands pages of the brand's own site to the app. Delete it`);
        expect(r.text).not.toMatch(/Next: .*prove --host/);
      }
    });

    test('a Custom Domain of the public host naming OUR Worker is a ✗ and never "routed" — with all eight routes and with none', async () => {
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

    test('Custom Domains unread for a public host: a ✗ and NO-GO even with all eight routes in place — it could hide the whole hostname', async () => {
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

  test('Custom Domains unread: a ! line, never "routed"; a route alone still routes', async () => {
    const bad = { status: 403, headers: {}, body: Buffer.from(JSON.stringify({ success: false, errors: [{ code: 10000 }] })) };
    let r = await check(checkWorld({ conn: { mode: 'accept' }, domainsReply: bad }));
    expectOneVerdict(r, true);
    expect(r.text).toMatch(/! Cloudflare \(read\)\s+custom domains of \S+ unread \(HTTP 403\)/);
    expect(r.verdicts[0]).toMatch(/neither a route nor a Custom Domain/);
    r = await check(checkWorld({ conn: { mode: 'accept' }, domainsReply: bad, routes: [OURS] }));
    expectOneVerdict(r, true);
    expect(r.verdicts[0]).toMatch(/is routed to the Worker/);
  });

  test('--app-url that is not the app_url row: NO-GO, and no request was made anywhere', async () => {
    const w = checkWorld();
    const r = await check(w, ['check', '--host', H, '--app-url', 'https://app.elsewhere.test']);
    expectOneVerdict(r, false);
    expect(r.text).toMatch(/--app-url is not the app this database names/);
    expect(w.requests.filter((q) => /elsewhere/.test(q.url))).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the wrong-account guard: the platform zone is a zone of the configured account', () => {
  const H = 'firm.example-platform.test';
  // the two ids swapped in the config file: wrangler's login lists BOTH accounts, so only the zone tells
  const swapped = () => configFile('', { account: OTHER, other: ACCOUNT });
  const reply = (status, obj) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(obj)) });
  const zoneObj = (over = {}) => ({ id: '0f'.repeat(16), name: 'example-platform.test', plan: { name: 'Free Website' }, account: { id: ACCOUNT }, ...over });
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-fd-nodb-'));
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
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-fd-int-'));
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
