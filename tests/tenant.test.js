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
    expect(() => { 'use strict'; tenant.resolveHost = () => ({ id: 9, slug: 'x' }); }).toThrow(TypeError);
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

  test('resolveHost(): the implicit tenant for every host in implicit mode', () => {
    const tenant = fresh();
    const t = tenant.implicit();
    for (const h of ['app.4lsg.com', '4lsg.com', 'www.4lsg.com', 'unknown.example', '', undefined, null]) {
      expect(tenant.resolveHost(h)).toBe(t);
    }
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
    // the implicit tenant and resolveHost are untouched by it
    expect(tenant.resolveHost('second.example')).toBe(tenant.implicit());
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
    // and nothing else on the module can make a tenant
    expect(Object.keys(fresh({ NODE_ENV: 'production' })).sort())
      .toEqual(['all', 'byId', 'current', 'implicit', 'isTenant', 'must', 'resolveHost', 'run']);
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
