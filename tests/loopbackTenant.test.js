// tests/loopbackTenant.test.js
//
/**
 * Tenancy T8c — lib/loopbackTenant.js: the pair of headers the app's calls to
 * itself carry, and the proof nobody else can know.
 *
 *   - headersFor(): a registry tenant by IDENTITY gets its id and the nonce;
 *     anything else gets nothing.
 *   - proves(): this process's nonce and nothing else, strings only, and
 *     nothing before a nonce exists.
 *   - the nonce is memory only: not in the module's exports, an env var, a
 *     log line, or what a code child is forked with — and NOTHING on a code
 *     child's load path requires this module (a child that did would mint a
 *     nonce of its own, which this process does not accept: also shown).
 *   - two of the three callers, with a recording fetch: the pair goes out with
 *     the ctx's tenant, to 127.0.0.1 only, redirects never followed, and not
 *     at all for a ctx with no tenant. (The third, api_get, needs a route
 *     catalog: tests/tenantEntry.stack.test.js runs all three for real.)
 *
 * Mutation-checked by jest exit code (T8c report).
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const tenant = require('../lib/tenant');
const loopbackTenant = require('../lib/loopbackTenant');

const ONE = tenant.implicit();
const TWO = tenant._test({ add: { id: 2, slug: 'two' } });

function fresh() {
  let out;
  jest.isolateModules(() => { out = { tenant: require('../lib/tenant'), lt: require('../lib/loopbackTenant') }; });
  return out;
}

describe('headersFor', () => {
  test('a registry tenant: its id as a string, and the nonce — 64 hex characters, the same every time', () => {
    const one = loopbackTenant.headersFor(ONE);
    const two = loopbackTenant.headersFor(TWO);
    expect(one).toEqual({ 'x-yc-tenant': '1', 'x-yc-tenant-proof': expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(two).toEqual({ 'x-yc-tenant': '2', 'x-yc-tenant-proof': one['x-yc-tenant-proof'] });
    expect(Object.keys(one)).toEqual([loopbackTenant.HEADER, loopbackTenant.PROOF_HEADER]);
  });

  test('anything that is not a registry tenant — by identity, never shape — gets NO header', () => {
    for (const x of [undefined, null, 2, '2', {}, { id: 2, slug: 'two' }, Object.freeze({ id: 1, slug: ONE.slug }), { ...TWO }, [TWO], fresh().tenant.implicit()]) {
      expect(loopbackTenant.headersFor(x)).toEqual({});
    }
  });
});

describe('proves', () => {
  test('this process\'s nonce, and nothing else', () => {
    const p = loopbackTenant.headersFor(ONE)['x-yc-tenant-proof'];
    expect(loopbackTenant.proves(p)).toBe(true);
    const others = [
      '', ' ', p.slice(1), p + '0', ' ' + p, p + ' ', p.toUpperCase() === p ? p + 'x' : p.toUpperCase(),
      (p[0] === '0' ? '1' : '0') + p.slice(1), p.slice(0, -1) + (p.endsWith('0') ? '1' : '0'), '0'.repeat(64),
      undefined, null, 0, 1, true, [p], { toString: () => p }, Buffer.from(p),
    ];
    for (const x of others) expect([String(x).slice(0, 8), loopbackTenant.proves(x)]).toEqual([String(x).slice(0, 8), false]);
  });

  test('before a nonce exists nothing proves — and asking does not make one', () => {
    const { lt, tenant: t } = fresh();
    for (const x of ['', 'null', 'undefined', '0'.repeat(64), undefined, null]) expect(lt.proves(x)).toBe(false);
    expect(lt.proves('')).toBe(false);
    const made = lt.headersFor(t.implicit())['x-yc-tenant-proof'];
    expect(lt.proves(made)).toBe(true);
  });

  test('another copy of the module — what a child process would hold — has another nonce, and neither accepts the other\'s', () => {
    const a = fresh();
    const b = fresh();
    const pa = a.lt.headersFor(a.tenant.implicit())['x-yc-tenant-proof'];
    const pb = b.lt.headersFor(b.tenant.implicit())['x-yc-tenant-proof'];
    const here = loopbackTenant.headersFor(ONE)['x-yc-tenant-proof'];
    expect(new Set([pa, pb, here]).size).toBe(3);
    expect([a.lt.proves(pb), b.lt.proves(pa), loopbackTenant.proves(pa), a.lt.proves(here)]).toEqual([false, false, false, false]);
    expect([a.lt.proves(pa), b.lt.proves(pb)]).toEqual([true, true]);
  });
});

describe('the nonce is memory only', () => {
  const proof = () => loopbackTenant.headersFor(ONE)['x-yc-tenant-proof'];

  test('the module exports four names, frozen, and none of them is the nonce', () => {
    expect(Object.keys(loopbackTenant).sort()).toEqual(['HEADER', 'PROOF_HEADER', 'headersFor', 'proves']);
    expect(Object.isFrozen(loopbackTenant)).toBe(true);
    expect(JSON.stringify(loopbackTenant)).not.toContain(proof());
    expect(`${loopbackTenant.headersFor}${loopbackTenant.proves}`).not.toContain(proof());
  });

  test('the source reads no env var, prints nothing, writes nothing, and builds no error text', () => {
    const code = fs.readFileSync(path.join(ROOT, 'lib/loopbackTenant.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(code).toMatch(/randomBytes\(32\)/);
    expect(code).toMatch(/timingSafeEqual/);
    for (const re of [/process\.env/, /console\./, /\bfs\b/, /new Error|throw /, /global(This)?\./, /JSON\.stringify/, /child_process|fork\(|spawn\(/]) {
      expect([String(re), re.test(code)]).toEqual([String(re), false]);
    }
    const requires = [...code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]).sort();
    expect(requires).toEqual(['./tenant', 'crypto']);
  });

  test('it is in no env var, and not in what a code child is forked with', () => {
    const p = proof();
    expect(JSON.stringify(process.env)).not.toContain(p);
    const opts = require('../lib/customCodeRunner').customCodeChildOptions();
    expect(opts.env).toEqual({});
    expect(JSON.stringify(opts)).not.toContain(p);
    expect(JSON.stringify([process.argv, process.execArgv])).not.toContain(p);
  });
});

describe('a code child cannot load it', () => {
  /** Every repo file reachable by require() — lazy ones included — from `entries`. */
  function closure(entries) {
    const seen = new Set();
    const todo = entries.map((e) => path.join(ROOT, e));
    while (todo.length) {
      const file = todo.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      if (!/\.(js|cjs)$/.test(file)) continue;
      const code = fs.readFileSync(file, 'utf8');
      for (const m of code.matchAll(/require(?:\.resolve)?\(\s*['"`](\.[^'"`]+)['"`]\s*\)/g)) {
        let target;
        try { target = require.resolve(path.resolve(path.dirname(file), m[1])); } catch (_) { continue; }
        if (!target.includes(`${path.sep}node_modules${path.sep}`)) todo.push(target);
      }
    }
    return [...seen].map((f) => path.relative(ROOT, f)).sort();
  }
  const CHILD_ENTRIES = ['lib/customCodeRunner.js', 'lib/customCodeHarden.js'];

  test('the child\'s entry files are the ones the parent forks', () => {
    const opts = require('../lib/customCodeRunner').customCodeChildOptions();
    expect(opts.execArgv.slice(-2)).toEqual(['--require', path.join(ROOT, 'lib/customCodeHarden.js')]);
    expect(fs.readFileSync(path.join(ROOT, 'lib/guestCode.js'), 'utf8')).toMatch(/const runner = require\.resolve\('\.\/customCodeRunner\.js'\);/);
    expect(fs.readFileSync(path.join(ROOT, 'lib/customCodeRunner.js'), 'utf8')).toMatch(/const runner = require\.resolve\('\.\/customCodeRunner\.js'\);/);
  });

  test('nothing the child can require — at load or lazily — is lib/loopbackTenant.js, or a file that requires it', () => {
    const files = closure(CHILD_ENTRIES);
    expect(files).toEqual(expect.arrayContaining(CHILD_ENTRIES));
    expect(files.length).toBeGreaterThan(2);                         // the walk follows requires (safeCodeRunner at least)
    expect(files).toContain('lib/safeCodeRunner.js');
    expect(files).not.toContain('lib/loopbackTenant.js');
    for (const f of ['lib/frontDoor.js', 'lib/tenant.js', 'services/mcp/tools.js', 'services/casey/tools/api_get.js', 'services/casey/tools/issueReportPost.js']) {
      expect([f, files.includes(f)]).toEqual([f, false]);
    }
    // the walk can see such a path: from a file that does require it, the module is reached
    expect(closure(['services/mcp/tools.js'])).toContain('lib/loopbackTenant.js');
    expect(closure(['lib/frontDoor.js'])).toContain('lib/loopbackTenant.js');
  });
});

describe('the callers, with a recording fetch', () => {
  const sent = [];
  const fetchStub = async (url, init) => {
    sent.push({ url, init });
    return { status: 201, ok: true, headers: { get: () => 'application/json' }, text: async () => '{"id":7,"emailed":true}', json: async () => ({ id: 7, emailed: true }) };
  };
  const ctxFor = (t) => ({ tenant: t, port: 4321, fetch: fetchStub, headers: { authorization: 'Bearer not-a-token' }, rawKey: 'not-a-key', ip: null, via: 'test' });
  const pairOf = (h) => Object.fromEntries(Object.entries(h).filter(([k]) => /^x-yc-tenant/i.test(k)));
  beforeEach(() => { sent.length = 0; });

  const CALLERS = [
    ['services/mcp/tools.js loopback()', (ctx) => require('../services/mcp/tools').loopback(ctx, 'GET', '/api/readonly/whoami'), 'http://127.0.0.1:4321/api/readonly/whoami'],
    ['services/casey/tools/issueReportPost.js postReport()', (ctx) => require('../services/casey/tools/issueReportPost').postReport(ctx, { kind: 'bug', note: 'x' }, { failCode: 'F', timeoutMessage: 't' }), 'http://127.0.0.1:4321/api/issue-reports'],
  ];

  test.each(CALLERS)('%s: the ctx\'s tenant and the proof, to 127.0.0.1, redirects never followed', async (_label, run, url) => {
    await run(ctxFor(TWO));
    await run(ctxFor(ONE));
    expect(sent.map((s) => s.url)).toEqual([url, url]);
    expect(sent.map((s) => s.init.redirect)).toEqual(['manual', 'manual']);
    expect(pairOf(sent[0].init.headers)).toEqual(loopbackTenant.headersFor(TWO));
    expect(pairOf(sent[1].init.headers)).toEqual(loopbackTenant.headersFor(ONE));
    expect(loopbackTenant.proves(sent[0].init.headers['x-yc-tenant-proof'])).toBe(true);
  });

  test.each(CALLERS)('%s: a ctx with no tenant, or a look-alike, sends neither header', async (_label, run) => {
    await run(ctxFor(undefined));
    await run(ctxFor({ id: 2, slug: 'two' }));
    expect(sent).toHaveLength(2);
    expect(sent.map((s) => pairOf(s.init.headers))).toEqual([{}, {}]);
  });

  test('a header the CALLER\'s own request carried is not what goes out: the pair is set last, from the ctx', async () => {
    const ctx = ctxFor(TWO);
    ctx.headers = { ...ctx.headers, 'x-yc-tenant': '1', 'x-yc-tenant-proof': 'from-outside', 'user-agent': 'ua' };
    for (const [, run] of CALLERS) await run(ctx);
    for (const s of sent) expect(pairOf(s.init.headers)).toEqual(loopbackTenant.headersFor(TWO));
  });
});
