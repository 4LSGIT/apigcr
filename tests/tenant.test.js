// tests/tenant.test.js
//
/**
 * Tenancy P0, slice T1 — lib/tenant.js: the tenant object, the registry in
 * implicit mode, and the ambient (AsyncLocalStorage).
 *
 * Every test loads a FRESH copy of the module (jest.isolateModules), because
 * the test seam registers tenants in module state. A second registry tenant
 * exists only through that seam, and the seam only under jest — its absence
 * from a production load is pinned below.
 *
 * Every wait is bounded (timers of a few ms, awaited).
 * Mutation-checked by jest exit code (T1 report).
 *
 * Run: npx jest tests/tenant.test.js
 */
'use strict';

function fresh(env = {}) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  let mod;
  try {
    jest.isolateModules(() => { mod = require('../lib/tenant'); });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  return mod;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('the tenant object and the implicit registry', () => {
  test('the implicit tenant: id 1, a slug, frozen, and the same object every time', () => {
    const tenant = fresh({ TENANT_SLUG: undefined });
    const t = tenant.implicit();
    expect(t).toEqual({ id: 1, slug: '4lsg' });
    expect(Object.isFrozen(t)).toBe(true);
    expect(() => { 'use strict'; t.id = 2; }).toThrow(TypeError);
    expect(() => { 'use strict'; t.db = 'x'; }).toThrow(TypeError);
    expect(tenant.implicit()).toBe(t);
    expect(tenant.isTenant(t)).toBe(true);
  });

  test('the slug comes from TENANT_SLUG; blank means the default; not a slug fails the load', () => {
    expect(fresh({ TENANT_SLUG: 'firm-two' }).implicit()).toEqual({ id: 1, slug: 'firm-two' });
    expect(fresh({ TENANT_SLUG: '  ' }).implicit().slug).toBe('4lsg');
    expect(fresh({ TENANT_SLUG: ' padded ' }).implicit().slug).toBe('padded');
    for (const bad of ['Has Space', 'UPPER', 'a.b', '-lead', 'x'.repeat(64), '../etc']) {
      expect(() => fresh({ TENANT_SLUG: bad })).toThrow(/slug/);
    }
  });

  test('the module is frozen: no export can be replaced or added', () => {
    const tenant = fresh();
    expect(Object.isFrozen(tenant)).toBe(true);
    expect(() => { 'use strict'; tenant.isTenant = () => true; }).toThrow(TypeError);
    expect(() => { 'use strict'; tenant.ownerOfHost = () => ({ kind: 'tenant', tenant: { id: 9, slug: 'x' } }); }).toThrow(TypeError);
    expect(() => { 'use strict'; tenant.extra = 1; }).toThrow(TypeError);
    expect(tenant.isTenant({ id: 1, slug: '4lsg' })).toBe(false);
    // and under production conditions too (no seam to attach)
    expect(Object.isFrozen(fresh({ NODE_ENV: 'production' }))).toBe(true);
  });

  test('all() and byId(): one tenant; byId takes the integer only', () => {
    const tenant = fresh();
    const t = tenant.implicit();
    expect(tenant.all()).toEqual([t]);
    expect(tenant.all()[0]).toBe(t);
    expect(Object.isFrozen(tenant.all())).toBe(true);
    expect(tenant.byId(1)).toBe(t);
    for (const no of [2, 0, -1, '1', 1.5, null, undefined, NaN, {}]) expect(tenant.byId(no)).toBeNull();
  });

  test('ownerOfHost(): in implicit mode no name is anybody\'s — and there is no resolveHost, no default tenant for a host (T8c)', () => {
    const tenant = fresh();
    for (const h of ['app.4lsg.com', '4lsg.com', 'www.4lsg.com', 'unknown.example', '', undefined, null, 7, {}]) {
      expect(tenant.ownerOfHost(h)).toEqual({ kind: 'none' });
    }
    expect(tenant.resolveHost).toBeUndefined();
    // the one-tenant answer of the request entry: the implicit tenant while it is the only object
    expect(tenant.soleOrNull()).toBe(tenant.implicit());
  });

  test('isTenant() is identity, never shape: a copy, a look-alike and a derived object are refused', () => {
    const tenant = fresh();
    const t = tenant.implicit();
    expect(tenant.isTenant({ ...t })).toBe(false);
    expect(tenant.isTenant(Object.freeze({ id: 1, slug: t.slug }))).toBe(false);
    expect(tenant.isTenant(Object.create(t))).toBe(false);
    expect(tenant.isTenant(JSON.parse(JSON.stringify(t)))).toBe(false);
    for (const no of ['4lsg', 'app.4lsg.com', 1, null, undefined, true, [], () => {}]) expect(tenant.isTenant(no)).toBe(false);
    // another registry's tenant is not this registry's
    expect(tenant.isTenant(fresh().implicit())).toBe(false);
  });
});

describe('the test seam', () => {
  test('exists under jest, and makes a real registry tenant', () => {
    const tenant = fresh();
    expect(typeof tenant._test).toBe('function');
    const b = tenant._test({ add: { id: 2, slug: 'second' } });
    expect(b).toEqual({ id: 2, slug: 'second' });
    expect(Object.isFrozen(b)).toBe(true);
    expect(tenant.isTenant(b)).toBe(true);
    expect(tenant.byId(2)).toBe(b);
    expect(tenant.all()).toEqual([tenant.implicit(), b]);
    // no name becomes anybody's through the seam (names come from an installed load alone),
    // and a second OBJECT ends the entry's one-tenant answer for good
    expect(tenant.ownerOfHost('second.example')).toEqual({ kind: 'none' });
    expect(tenant.soleOrNull()).toBeNull();
    // ids and slugs are unique; a bad shape is refused
    expect(() => tenant._test({ add: { id: 2, slug: 'third' } })).toThrow(/already registered/);
    expect(() => tenant._test({ add: { id: 3, slug: 'second' } })).toThrow(/already registered/);
    expect(() => tenant._test({ add: { id: '3', slug: 'third' } })).toThrow(TypeError);
    expect(() => tenant._test({ add: { id: 3, slug: 'Not A Slug' } })).toThrow(TypeError);
    expect(tenant.all()).toHaveLength(2);
  });

  test('is not a production path: no _test export unless jest is running the process', () => {
    expect(fresh({ NODE_ENV: 'production' })._test).toBeUndefined();
    expect(fresh({ NODE_ENV: undefined })._test).toBeUndefined();
    expect(fresh({ JEST_WORKER_ID: undefined })._test).toBeUndefined();
    // and nothing else on the module can make a tenant — but claimRegistry(), which is the
    // registry loader's, once (T8a: tests/tenantRecords.test.js, tests/tenantSpine.sweep.test.js)
    expect(Object.keys(fresh({ NODE_ENV: 'production' })).sort())
      .toEqual(['active', 'all', 'ambientOrSoleOrNull', 'byId', 'claimRegistry', 'countNoAmbient', 'current', 'currentOrOnly', 'implicit', 'isPlatform', 'isTenant', 'must', 'noAmbientSites', 'ownerOfHost', 'platform', 'probeNoAmbient', 'record', 'rules', 'run', 'soleOrNull']);
  });
});

describe('the ambient', () => {
  test('run() refuses anything that is not a registry tenant, and never calls fn', () => {
    const tenant = fresh();
    const t = tenant.implicit();
    const fn = jest.fn();
    for (const no of [{ ...t }, Object.freeze({ id: 1, slug: t.slug }), '4lsg', 1, null, undefined]) {
      expect(() => tenant.run(no, fn)).toThrow(/not a tenant from the registry/);
    }
    expect(fn).not.toHaveBeenCalled();
    expect(() => tenant.run(t, 'nope')).toThrow(/fn must be a function/);
    expect(tenant.current()).toBeNull();
  });

  test('current(): null outside, the tenant inside; run() passes arguments and the return value', () => {
    const tenant = fresh();
    const t = tenant.implicit();
    expect(tenant.current()).toBeNull();
    const out = tenant.run(t, (a, b) => { expect(tenant.current()).toBe(t); return a + b; }, 2, 3);
    expect(out).toBe(5);
    expect(tenant.current()).toBeNull();
  });

  test('must(): the tenant inside, a NO_TENANT error outside', () => {
    const tenant = fresh();
    const t = tenant.implicit();
    expect(tenant.run(t, () => tenant.must())).toBe(t);
    let err;
    try { tenant.must(); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('NO_TENANT');
    expect(err.message).toMatch(/No tenant in context/);
  });

  test('inside an awaited chain, inside a setTimeout, and in a promise settled after run() returned', async () => {
    const tenant = fresh();
    const t = tenant.implicit();
    const seen = {};
    let left;                                  // a promise started in run, still pending when run returns
    let timerFired;
    const timer = new Promise((r) => { timerFired = r; });

    const ret = tenant.run(t, () => {
      setTimeout(() => { seen.timeout = tenant.current(); timerFired(); }, 5);
      left = (async () => {
        await sleep(15);
        await Promise.resolve();
        seen.leftRunning = tenant.current();
        return tenant.must();
      })();
      return (async () => {
        seen.first = tenant.current();
        await null;
        seen.afterAwait = tenant.current();
        await sleep(1);
        seen.afterSleep = tenant.current();
        return [1].map(() => tenant.current())[0];
      })();
    });

    expect(tenant.current()).toBeNull();        // run() has returned; nothing has settled
    expect(seen.leftRunning).toBeUndefined();
    expect(await ret).toBe(t);
    await timer;
    expect(await left).toBe(t);
    expect(seen).toEqual({ first: t, afterAwait: t, afterSleep: t, timeout: t, leftRunning: t });
    expect(Object.values(seen).every((v) => v === t)).toBe(true);
    expect(tenant.current()).toBeNull();
  });

  test('two interleaved runs never see each other\'s tenant', async () => {
    const tenant = fresh();
    const a = tenant.implicit();
    const b = tenant._test({ add: { id: 2, slug: 'second' } });
    const order = [];
    const walk = async (label, delays) => {
      const seen = [tenant.current()];
      for (const d of delays) {
        await sleep(d);
        order.push(label);
        seen.push(tenant.current());
        await Promise.resolve();
        seen.push(tenant.must());
        await new Promise((r) => setImmediate(r));
        seen.push(tenant.current());
      }
      return seen;
    };
    const pa = tenant.run(a, walk, 'a', [1, 6, 1, 6, 1]);
    const pb = tenant.run(b, walk, 'b', [4, 1, 6, 1, 6]);
    const pa2 = tenant.run(a, walk, 'a', [2, 2, 2, 2, 2]);
    const [sa, sb, sa2] = await Promise.all([pa, pb, pa2]);
    // the runs really did interleave: each tenant has a step between the other's first and last
    expect(order.indexOf('b')).toBeLessThan(order.lastIndexOf('a'));
    expect(order.indexOf('a')).toBeLessThan(order.lastIndexOf('b'));
    expect(sa).toHaveLength(16);
    expect(sb).toHaveLength(16);
    expect(sa.every((x) => x === a)).toBe(true);
    expect(sa2.every((x) => x === a)).toBe(true);
    expect(sb.every((x) => x === b)).toBe(true);
    expect(tenant.current()).toBeNull();
  });

  test('a run inside a run: the inner tenant until it returns, then the outer one again', async () => {
    const tenant = fresh();
    const a = tenant.implicit();
    const b = tenant._test({ add: { id: 2, slug: 'second' } });
    await tenant.run(a, async () => {
      expect(tenant.current()).toBe(a);
      const inner = tenant.run(b, async () => { await sleep(2); return tenant.current(); });
      expect(tenant.current()).toBe(a);
      expect(await inner).toBe(b);
      expect(tenant.current()).toBe(a);
    });
  });

  // The hazard lib/tenant.js's header names: the ambient can be WRONG, not just
  // absent. These two pin the mechanism; nothing in the module prevents it.
  test('a timer created inside one run fires in THAT run\'s tenant, whoever is waiting on it', async () => {
    const tenant = fresh();
    const a = tenant.implicit();
    const b = tenant._test({ add: { id: 2, slug: 'second' } });
    const fired = [];
    let ticker;
    let twice;
    const done = new Promise((r) => { twice = r; });
    // "request" A lazily creates a shared, long-lived resource
    tenant.run(a, () => {
      ticker = setInterval(() => { fired.push(tenant.must()); if (fired.length === 2) twice(); }, 2);
    });
    // "request" B waits on it: the callback runs in A's tenant — must() does not throw
    const seenByB = await tenant.run(b, async () => { await done; return tenant.current(); });
    clearInterval(ticker);
    expect(fired.slice(0, 2)).toEqual([a, a]);
    expect(fired[0]).toBe(a);
    expect(seenByB).toBe(b);                   // B's own await continuation is B's
  });

  test('a single-flight loader runs in its FIRST caller\'s tenant; each awaiting caller continues in its own', async () => {
    const tenant = fresh();
    const a = tenant.implicit();
    const b = tenant._test({ add: { id: 2, slug: 'second' } });
    let inFlight = null;
    const loads = [];
    const load = () => {
      if (!inFlight) {
        inFlight = (async () => { await sleep(5); loads.push(tenant.current()); return 'value'; })();
      }
      return inFlight;
    };
    const fromA = tenant.run(a, async () => { await load(); return tenant.current(); });
    const fromB = tenant.run(b, async () => { await load(); return tenant.current(); });
    expect(await fromA).toBe(a);
    expect(await fromB).toBe(b);
    expect(loads).toHaveLength(1);
    expect(loads[0]).toBe(a);                  // B was served a load that ran as A
  });

  test('an error thrown by fn passes through and leaves no ambient behind', () => {
    const tenant = fresh();
    expect(() => tenant.run(tenant.implicit(), () => { throw new Error('boom'); })).toThrow('boom');
    expect(tenant.current()).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// T3 — currentOrOnly(): the ambient; with none, the registry's ONLY tenant
// (counted by call site); with none and more than one tenant, a throw. It is
// not a default tenant: it answers only while there is nothing to choose.
describe('currentOrOnly()', () => {
  test('inside a run it is the ambient tenant, whatever the registry holds — and nothing is counted', () => {
    const tenant = fresh();
    const a = tenant.implicit();
    const b = tenant._test({ add: { id: 2, slug: 'second' }, countNoAmbient: true });
    expect(tenant.run(a, () => tenant.currentOrOnly('x'))).toBe(a);
    expect(tenant.run(b, () => tenant.currentOrOnly('x'))).toBe(b);
    expect(tenant.noAmbientSites()).toEqual({ calls: 0, overflow: 0, sites: [] });
  });

  test('no ambient, ONE tenant registered: that tenant', () => {
    const tenant = fresh();
    expect(tenant.current()).toBeNull();
    expect(tenant.currentOrOnly()).toBe(tenant.implicit());
    expect(tenant.currentOrOnly('cfg:email_it')).toBe(tenant.implicit());
  });

  test('no ambient, TWO tenants registered: NO_TENANT — never the implicit one, never the first', () => {
    const tenant = fresh();
    tenant._test({ add: { id: 2, slug: 'second' } });
    let thrown;
    try { tenant.currentOrOnly('cfg:email_it'); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown.code).toBe('NO_TENANT');
    expect(thrown.message).toMatch(/registry holds 2 tenants/);
    // and the moment the second tenant appears is the moment it starts: same module, one call earlier it answered
    const t2 = fresh();
    expect(t2.currentOrOnly()).toBe(t2.implicit());
    t2._test({ add: { id: 9, slug: 'ninth' } });
    expect(() => t2.currentOrOnly()).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
  });

  describe('the tally of no-ambient answers', () => {
    let logSpy;
    beforeEach(() => { logSpy = jest.spyOn(console, 'log').mockImplementation(() => {}); });
    afterEach(() => logSpy.mockRestore());
    const lines = () => logSpy.mock.calls.map((c) => c.join(' ')).filter((l) => l.startsWith('[tenant] no ambient'));

    test('off under jest unless a test turns it on: nothing counted, nothing logged', () => {
      const tenant = fresh();
      for (let i = 0; i < 50; i += 1) tenant.currentOrOnly('cfg:x');
      expect(tenant.noAmbientSites()).toEqual({ calls: 0, overflow: 0, sites: [] });
      expect(lines()).toEqual([]);
    });

    test('OFF by default outside jest too: a process that never asks (any script) counts nothing and prints nothing', () => {
      const tenant = fresh({ JEST_WORKER_ID: undefined });
      for (let i = 0; i < 20; i += 1) tenant.currentOrOnly('cfg:x');
      expect(tenant.noAmbientSites()).toEqual({ calls: 0, overflow: 0, sites: [] });
      expect(lines()).toEqual([]);
    });

    test('countNoAmbient(true) turns it on for the process — what server.js calls at load; (false) turns it off again', () => {
      const saved = process.env.JEST_WORKER_ID;
      const tenant = fresh({ JEST_WORKER_ID: undefined });
      delete process.env.JEST_WORKER_ID;                    // the call itself checks for jest
      try {
        expect(tenant.countNoAmbient(true)).toBe(undefined);
        tenant.currentOrOnly('cfg:x');
        expect(tenant.noAmbientSites().calls).toBe(1);
        expect(lines()).toHaveLength(1);
        tenant.countNoAmbient(false);
        tenant.currentOrOnly('cfg:y');
        expect(tenant.noAmbientSites().calls).toBe(1);
        expect(lines()).toHaveLength(1);
      } finally { process.env.JEST_WORKER_ID = saved; }
    });

    test('under jest the public call is ignored: a suite that loads server.js never counts or prints', () => {
      const tenant = fresh();
      tenant.countNoAmbient(true);
      for (let i = 0; i < 20; i += 1) tenant.currentOrOnly('cfg:x');
      expect(tenant.noAmbientSites()).toEqual({ calls: 0, overflow: 0, sites: [] });
      expect(lines()).toEqual([]);
    });

    // Site NAMES are proven in a plain node child: jest's source maps rename
    // stack frames (the caller comes out named after the callee), so in here a
    // site's name proves nothing. tests/fixtures/noAmbientSites.fixture.js.
    describe('in plain node, as production runs it', () => {
      let out, off;
      beforeAll(() => {
        const { execFileSync } = require('child_process');
        const path = require('path');
        const env = { ...process.env };
        delete env.JEST_WORKER_ID;
        const run = (...args) => {
          const stdout = execFileSync(process.execPath, [path.join(__dirname, 'fixtures', 'noAmbientSites.fixture.js'), ...args], {
            env, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'],
          });
          return { json: JSON.parse(stdout.trim().split('\n').pop()), stdout };
        };
        out = run().json;
        off = run('off');
      });

      test('a process that never turns the tally on — the same 678 reads — prints no line and counts nothing', () => {
        expect(off.json.lines).toEqual([]);
        expect(off.json.tally).toEqual({ calls: 0, overflow: 0, sites: [] });
        expect(off.json.poolIsFake).toBe(true);
        expect(off.stdout).not.toMatch(/no ambient/);       // nothing on the script's own stdout
        expect(out.tally.calls).toBe(678);                   // …while the same reads, counted, are these
      });

      const F = 'tests/fixtures/noAmbientSites.fixture.js';

      test('the fixture reached no real pool, and ran without the test seam', () => {
        expect(out.poolIsFake).toBe(true);
        expect(out.hasTestSeam).toBe(false);
      });

      test('one log line per NEW call site, named <file>:<function>, never one per call', () => {
        expect(out.lines.slice(0, 2)).toEqual([
          `[tenant] no ambient: ${F}:readerOne`,
          `[tenant] no ambient: ${F}:readerTwo`,
        ]);
        expect(out.lines).toHaveLength(18);
        expect(out.tally.calls).toBe(678);
      });

      test('a second site behind an already-busy hint is still found (the sampling), and is logged once', () => {
        expect(out.lines.slice(2, 4)).toEqual([
          `[tenant] no ambient: ${F}:first`,
          `[tenant] no ambient: ${F}:latecomer`,
        ]);
      });

      test('the frames of the config caches are skipped: the site is THEIR caller', () => {
        expect(out.lines[4]).toBe(`[tenant] no ambient: ${F}:whoAsksForTheItEmail`);
        expect(out.tally.sites.map(([site]) => site)).not.toEqual(expect.arrayContaining([expect.stringMatching(/lib\/(tenant|firmConfig|publicHosts)\.js/)]));
      });

      test('T7\'s entry (ambientOrSoleOrNull) names a site too — never (unknown) — and skips taskQueue and hookSpool: the site is whoever enqueued', () => {
        expect(out.lines.slice(5, 8)).toEqual([
          `[tenant] no ambient: ${F}:ringsWithoutATenant`,
          `[tenant] no ambient: ${F}:whoEnqueuesADomainEvent`,
          `[tenant] no ambient: ${F}:whoSpoolsAnEvent`,
        ]);
        expect(out.lines.slice(0, 8).filter((s) => /unknown/.test(s))).toEqual([]);
        expect(out.tally.sites.map(([site]) => site).filter((s) => /lib\/(taskQueue|hookSpool)\.js/.test(s))).toEqual([]);
        expect([out.enqueued, out.spooled]).toEqual([false, false]);    // no config in the fixture: nothing was created
      });

      test('T4\'s helper (tenantDb.tenantFor) names a site: its caller, or the function of the cache that was handed the db — never lib/tenantDb.js', () => {
        expect(out.lines.slice(8, 10)).toEqual([
          `[tenant] no ambient: ${F}:whoHoldsOnlyAHandle`,
          `[tenant] no ambient: ${F}:whoStripsHookHeaders`,                    // the cache names itself as `caller`: the site is whoever called it
        ]);
        expect(out.tally.sites.map(([site]) => site).filter((s) => /lib\/tenantDb\.js/.test(s))).toEqual([]);
        expect(out.helperTenant).toBe(true);                             // one tenant: the answer is that tenant
        expect(out.headerNames).toEqual(['x-fixture']);                  // and the cache went on to load, on the handle it was given
      });

      test('T4b: a cache that passes its FILE (`from`) is never the site — the caller is, by name; after the cache\'s own await only a caller that awaited it', () => {
        expect(out.lines.slice(10)).toEqual([
          `[tenant] no ambient: ${F}:whoListsFieldDefs`,
          `[tenant] no ambient: ${F}:whoReadsWritableColumns`,
          `[tenant] no ambient: ${F}:whoResolvesACalendarType`,
          `[tenant] no ambient: ${F}:whoListsCalendarOptions`,           // listOptions' first read: the caller is on the stack
          `[tenant] no ambient: ${F}:whoReadsADefAfterAnAwait`,          // entered after the caller's own await: still the caller
          '[tenant] no ambient: (unknown)',                              // listOptions' second read, after ITS await, for a caller that did not await it
          `[tenant] no ambient: ${F}:whoAwaitsCalendarOptions`,
          `[tenant] no ambient: ${F}:async whoAwaitsCalendarOptions`,    // …and for one that did: V8's async frame names it
        ]);
        expect(out.tally.sites.map(([site]) => site).filter((s) => /services\/(fieldDefService|calendarTypeService)\.js/.test(s))).toEqual([]);
        expect(out.tally.sites.filter(([site]) => site === '(unknown)')).toEqual([['(unknown)', 1]]);
      });
    });

    test('under jest: one log line per new site however many calls', () => {
      const tenant = fresh();
      tenant._test({ countNoAmbient: true });
      function readerOne() { return tenant.currentOrOnly('cfg:a'); }
      for (let i = 0; i < 40; i += 1) readerOne();
      expect(lines()).toHaveLength(1);
      expect(lines()[0]).toMatch(/^\[tenant\] no ambient: tests\/tenant\.test\.js:/);
      expect(tenant.noAmbientSites().calls).toBe(40);
    });

    test('a stack is captured for the first calls of a hint, then for one call in many — a busy read does not pay for one each time', () => {
      const tenant = fresh();
      tenant._test({ countNoAmbient: true });
      const capture = jest.spyOn(Error, 'captureStackTrace');
      try {
        function busy() { return tenant.currentOrOnly('cfg:busy'); }
        for (let i = 0; i < 2000; i += 1) busy();
        // 8 first calls, then calls 256, 512, … 1792: 7 more
        expect(capture).toHaveBeenCalledTimes(15);
        expect(tenant.noAmbientSites().calls).toBe(2000);
      } finally { capture.mockRestore(); }
    });

    test('bounded: past the cap of sites nothing more is stored or logged, the overflow is counted, and the answer is unchanged', () => {
      const tenant = fresh();
      tenant._test({ countNoAmbient: true });
      const makers = [];
      for (let i = 0; i < 230; i += 1) {
        // 230 distinct call sites: a function of its own name each
        makers.push(new Function('t', `return function site${i}() { return t.currentOrOnly('h${i}'); };`)(tenant));
      }
      for (const fn of makers) expect(fn()).toBe(tenant.implicit());
      const tally = tenant.noAmbientSites();
      expect(tally.sites).toHaveLength(200);
      expect(tally.overflow).toBe(30);
      expect(lines()).toHaveLength(200);
      expect(tally.calls).toBe(230);
    });

    test('noAmbientSites() hands out a copy, busiest site first; resetNoAmbient empties it', () => {
      const tenant = fresh();
      tenant._test({ countNoAmbient: true });
      const quiet = new Function('t', 'return function quiet() { return t.currentOrOnly("q"); };')(tenant);
      const loud = new Function('t', 'return function loud() { return t.currentOrOnly("l"); };')(tenant);
      quiet();
      for (let i = 0; i < 5; i += 1) loud();
      const tally = tenant.noAmbientSites();
      expect(tally.sites.map(([, n]) => n)).toEqual([5, 1]);
      expect(tally.sites[0][0]).toMatch(/:loud$/);
      tally.sites.length = 0;
      expect(tenant.noAmbientSites().sites).toHaveLength(2);
      tenant._test({ resetNoAmbient: true });
      expect(tenant.noAmbientSites()).toEqual({ calls: 0, overflow: 0, sites: [] });
    });

    test('a tally that throws never breaks the read', () => {
      const tenant = fresh();
      tenant._test({ countNoAmbient: true });
      const capture = jest.spyOn(Error, 'captureStackTrace').mockImplementation(() => { throw new Error('no stacks today'); });
      try {
        expect(tenant.currentOrOnly('cfg:x')).toBe(tenant.implicit());
      } finally { capture.mockRestore(); }
    });
  });
});

