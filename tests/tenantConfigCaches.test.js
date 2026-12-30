// tests/tenantConfigCaches.test.js
//
// Tenancy T3: the two config caches — lib/firmConfig.js (app_settings) and
// lib/publicHosts.js (the hosts table) — hold one cache PER TENANT and load
// each for an EXPLICIT tenant.
//
// The failure these tests exist for: a single-flight load is started by
// whichever caller happens to read first and finishes in that caller's async
// context. A loader that asked "whose request am I in?" would write tenant
// A's rows under tenant B's name whenever the two first reads interleave. So:
// two registry tenants, a fake handle each whose answers are released by the
// test in a chosen order, and every assertion says whose rows landed where
// and how many times each handle was asked.
//
// No pool module is ever loaded: the three are mocked below, and the mock
// COUNTS its own loads (the jest guard's proof is that count staying 0).
// Time is a variable (Date.now is spied) — no test waits out a TTL. Every
// real wait is bounded by the test's own release, or by jest's 5 s default.
// `.test` host names are made up.
'use strict';

const mockPoolLoads = { main: 0 };
const mockMainPool = {
  rows: { settings: [{ key: 'firm_name', value: 'Via TenantDb' }], hosts: [{ id: 1, hostname: 'via-tenantdb.test', role: 'public', is_primary: 1, redirect_to_primary: 0 }] },
  queries: [],
  query: jest.fn(async (sql) => {
    mockMainPool.queries.push(sql);
    if (/FROM app_settings/.test(sql)) return [mockMainPool.rows.settings];
    if (/FROM hosts/.test(sql)) return [mockMainPool.rows.hosts];
    throw new Error('unexpected statement: ' + sql);
  }),
};
jest.mock('../startup/db', () => { mockPoolLoads.main += 1; return mockMainPool; });
jest.mock('../startup/dbReadonly', () => { throw new Error('the read-only pool is not part of this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('the report pool is not part of this suite'); });

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');

const A = tenant.implicit();
const B = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
const inA = (fn) => tenant.run(A, fn);
const inB = (fn) => tenant.run(B, fn);
const NO_TENANT = expect.objectContaining({ code: 'NO_TENANT' });

/**
 * A handle whose answers the test releases. `answer(sql)` gives the rows.
 * release() lets the OLDEST waiting query answer; fail(msg) rejects it.
 */
function heldDb(answer) {
  const waiting = [];
  const db = {
    sqls: [],
    query: jest.fn((sql) => {
      db.sqls.push(sql);
      return new Promise((resolve, reject) => { waiting.push({ resolve: () => resolve([answer(sql)]), reject }); });
    }),
    waiting: () => waiting.length,
    release: () => { if (!waiting.length) throw new Error('nothing to release'); waiting.shift().resolve(); },
    fail: (msg) => { if (!waiting.length) throw new Error('nothing to fail'); waiting.shift().reject(new Error(msg)); },
  };
  return db;
}
const settingsOf = (name) => (sql) => {
  if (!/FROM app_settings WHERE `key` IN/.test(sql)) throw new Error('unexpected statement: ' + sql);
  return [{ key: 'firm_name', value: name }, { key: 'app_url', value: `https://app.${name.toLowerCase().replace(/\s+/g, '-')}.test` }];
};
const hostsOf = (host) => (sql) => {
  if (sql !== publicHosts.SELECT_SQL) throw new Error('unexpected statement: ' + sql);
  return [
    { id: 1, hostname: host, role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 2, hostname: 'www.' + host, role: 'public', is_primary: 0, redirect_to_primary: 1, brand_id: null },
    { id: 3, hostname: 'app.' + host, role: 'app', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 4, hostname: 'portal.' + host, role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: 5 },
    { id: 5, hostname: 'brand.' + host, role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 5 },
  ];
};
/** Let every promise callback already queued run (the loaders chain a few). */
const settle = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve(); };

let NOW, nowSpy, errSpy, logSpy;
const T0 = 1800000000000;
const CFG_TTL = 60 * 1000;      // lib/firmConfig.js TTL_MS (not exported)
beforeEach(() => {
  NOW = T0;
  nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => NOW);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  for (const mod of [firmConfig, publicHosts]) {
    mod._test({ db: null, viaTenantDb: false });
    mod._test({ tenant: B, db: null });
    mod._test({ resetCache: true });
  }
  publicHosts._test({ loadTimeoutMs: null });
  mockPoolLoads.main = 0;
  mockMainPool.queries.length = 0;
  mockMainPool.query.mockClear();
});
afterEach(() => { nowSpy.mockRestore(); errSpy.mockRestore(); logSpy.mockRestore(); });
const errors = (prefix) => errSpy.mock.calls.map((c) => c.join(' ')).filter((l) => l.startsWith(prefix));

test('the fixture: two registry tenants; the pool modules are mocks and none is loaded by requiring the caches', () => {
  expect(tenant.all()).toEqual([A, B]);
  expect(mockPoolLoads.main).toBe(0);
});

// ═════════════════════════════════════════════════════════════════════════
describe('lib/firmConfig.js', () => {
  let dbA, dbB;
  beforeEach(() => {
    dbA = heldDb(settingsOf('Firm One'));
    dbB = heldDb(settingsOf('Firm Two'));
    firmConfig._test({ db: dbA });
    firmConfig._test({ tenant: B, db: dbB });
  });

  describe.each([
    ['A reads first, B\'s answer lands first', ['A', 'B'], ['B', 'A']],
    ['A reads first, A\'s answer lands first', ['A', 'B'], ['A', 'B']],
    ['B reads first, A\'s answer lands first', ['B', 'A'], ['A', 'B']],
    ['B reads first, B\'s answer lands first', ['B', 'A'], ['B', 'A']],
  ])('interleaved first reads — %s', (_label, readOrder, landOrder) => {
    test('each tenant gets its own rows, and each handle is asked exactly once', async () => {
      const run = { A: inA, B: inB };
      const db = { A: dbA, B: dbB };
      // cold: both first reads answer from nothing and start their own load
      for (const who of readOrder) expect(run[who](() => firmConfig.cfg('firm_name'))).toBe(null);
      expect([dbA.query.mock.calls.length, dbB.query.mock.calls.length]).toEqual([1, 1]);
      // more reads while both loads are out: single-flight, per tenant
      for (const who of ['A', 'B', 'B', 'A']) run[who](() => firmConfig.cfg('firm_name'));
      expect([dbA.query.mock.calls.length, dbB.query.mock.calls.length]).toEqual([1, 1]);

      db[landOrder[0]].release();
      await settle();
      const first = landOrder[0];
      const other = landOrder[1];
      expect(run[first](() => firmConfig.cfg('firm_name'))).toBe(first === 'A' ? 'Firm One' : 'Firm Two');
      expect(run[other](() => firmConfig.cfg('firm_name'))).toBe(null);          // the other's load is still out: NOT the first one's rows

      db[other].release();
      await settle();
      expect(inA(() => firmConfig.cfg('firm_name'))).toBe('Firm One');
      expect(inB(() => firmConfig.cfg('firm_name'))).toBe('Firm Two');
      expect(inA(() => firmConfig.cfg('app_url'))).toBe('https://app.firm-one.test');
      expect(inB(() => firmConfig.cfg('app_url'))).toBe('https://app.firm-two.test');
      expect([dbA.query.mock.calls.length, dbB.query.mock.calls.length]).toEqual([1, 1]);
      expect(mockPoolLoads.main).toBe(0);
    });
  });

  test('a load started from INSIDE another tenant\'s context loads the tenant it was asked for', async () => {
    const p = inB(() => firmConfig.prime(A));                 // B's request primes A
    expect([dbA.query.mock.calls.length, dbB.query.mock.calls.length]).toEqual([1, 0]);
    dbA.release();
    await p;
    expect(inA(() => firmConfig.cfg('firm_name'))).toBe('Firm One');
    // and B, whose context that ran in, holds nothing yet: its first read starts its own load
    expect([dbA.query.mock.calls.length, dbB.query.mock.calls.length]).toEqual([1, 0]);
    expect(inB(() => firmConfig.cfg('firm_name'))).toBe(null);
    expect([dbA.query.mock.calls.length, dbB.query.mock.calls.length]).toEqual([1, 1]);
    dbB.release();
    await settle();
    expect(inB(() => firmConfig.cfg('firm_name'))).toBe('Firm Two');
  });

  async function bothLoaded() {
    const p = [firmConfig.prime(A), firmConfig.prime(B)];
    dbA.release(); dbB.release();
    await Promise.all(p);
    dbA.query.mockClear(); dbB.query.mockClear();
  }
  const asked = () => [dbA.query.mock.calls.length, dbB.query.mock.calls.length];

  test('one query per tenant per TTL window — the count one tenant costs today', async () => {
    await bothLoaded();
    for (let i = 0; i < 500; i += 1) { NOW += 100; inA(() => firmConfig.cfg('firm_name')); inB(() => firmConfig.cfg('email_it')); }
    expect(NOW - T0).toBeLessThan(CFG_TTL);
    expect(asked()).toEqual([0, 0]);
    NOW = T0 + CFG_TTL - 1;
    inA(() => firmConfig.cfg('firm_name'));
    expect(asked()).toEqual([0, 0]);
    NOW = T0 + CFG_TTL;
    inA(() => firmConfig.cfg('firm_name'));
    expect(asked()).toEqual([1, 0]);                         // A's window is over; B has not read
    inA(() => firmConfig.cfg('firm_name')); inA(() => firmConfig.cfg('email_it'));
    expect(asked()).toEqual([1, 0]);                         // single-flight while it is out
    inB(() => firmConfig.cfg('firm_name'));
    expect(asked()).toEqual([1, 1]);
    dbA.release(); dbB.release();
    await settle();
    for (let i = 0; i < 100; i += 1) { NOW += 100; inA(() => firmConfig.cfg('firm_name')); inB(() => firmConfig.cfg('firm_name')); }
    expect(asked()).toEqual([1, 1]);
  });

  test('invalidate() is the caller\'s tenant\'s; invalidate(t) the named one\'s; neither reloads the other', async () => {
    await bothLoaded();
    inA(() => firmConfig.invalidate());
    inA(() => firmConfig.cfg('firm_name')); inB(() => firmConfig.cfg('firm_name'));
    expect(asked()).toEqual([1, 0]);
    dbA.release(); await settle();
    firmConfig.invalidate(B);                                // named, from no context at all
    inA(() => firmConfig.cfg('firm_name')); inB(() => firmConfig.cfg('firm_name'));
    expect(asked()).toEqual([1, 1]);
    dbB.release(); await settle();
    inB(() => firmConfig.invalidate(A));                     // named beats the ambient
    inB(() => firmConfig.cfg('firm_name'));
    expect(asked()).toEqual([1, 1]);
    inA(() => firmConfig.cfg('firm_name'));
    expect(asked()).toEqual([2, 1]);
  });

  test('with two tenants and no context, the ordinary readers throw NO_TENANT — nothing is guessed, nothing is queried', async () => {
    await bothLoaded();
    expect(() => firmConfig.cfg('firm_name')).toThrow(NO_TENANT);
    expect(() => firmConfig.cfgList('email_domains')).toThrow(NO_TENANT);
    expect(() => firmConfig.cfgJson('firm_address')).toThrow(NO_TENANT);
    expect(() => firmConfig.invalidate()).toThrow(NO_TENANT);
    await expect(firmConfig.prime()).rejects.toEqual(NO_TENANT);
    expect(asked()).toEqual([0, 0]);
  });

  test('invalidate(t) / prime(t) / _test({tenant}) refuse anything that is not a registry tenant', async () => {
    for (const bad of [null, 2, 'tenant-two', { id: 2, slug: 'tenant-two' }, { ...B }]) {
      expect(() => firmConfig.invalidate(bad)).toThrow(TypeError);
      await expect(firmConfig.prime(bad)).rejects.toThrow(TypeError);
      expect(() => firmConfig._test({ tenant: bad, db: dbB })).toThrow(TypeError);
      expect(() => firmConfig._test({ tenant: bad, resetCache: true })).toThrow(TypeError);
    }
  });

  test('a failed load is one tenant\'s: it keeps its last values and retries in 5 s; the other is untouched', async () => {
    await bothLoaded();
    NOW = T0 + CFG_TTL;
    inA(() => firmConfig.cfg('firm_name')); inB(() => firmConfig.cfg('firm_name'));
    dbA.fail('socket hang up'); dbB.release();
    await settle();
    expect(errors('[firmConfig] refresh failed')).toEqual(['[firmConfig] refresh failed: socket hang up']);
    expect(inA(() => firmConfig.cfg('firm_name'))).toBe('Firm One');     // last known
    expect(asked()).toEqual([1, 1]);
    NOW += 4999;
    inA(() => firmConfig.cfg('firm_name')); inB(() => firmConfig.cfg('firm_name'));
    expect(asked()).toEqual([1, 1]);
    NOW += 1;
    inA(() => firmConfig.cfg('firm_name')); inB(() => firmConfig.cfg('firm_name'));
    expect(asked()).toEqual([2, 1]);                          // A retries at 5 s; B's window is a full minute
  });

  describe('platform config', () => {
    test('PLATFORM_KEYS is the short list, frozen', () => {
      expect(firmConfig.PLATFORM_KEYS).toEqual(['front_door_mode', 'front_door_secret', 'front_door_secret_prev', 'custom_code_child_process', 'hook_async_ack', 'app_url']);
      expect(Object.isFrozen(firmConfig.PLATFORM_KEYS)).toBe(true);
    });

    test('platformCfg() reads the implicit tenant by name: the same answer in any context and in none', async () => {
      await bothLoaded();
      expect(firmConfig.platformCfg('app_url')).toBe('https://app.firm-one.test');
      expect(inB(() => firmConfig.platformCfg('app_url'))).toBe('https://app.firm-one.test');
      expect(inA(() => firmConfig.platformCfg('app_url'))).toBe('https://app.firm-one.test');
      // while the ordinary reader, for the same key, follows the caller
      expect(inB(() => firmConfig.cfg('app_url'))).toBe('https://app.firm-two.test');
    });

    test('platformCfg() keeps the env fallback (FRONT_DOOR_SECRET) and reloads on the implicit tenant\'s clock only', async () => {
      await bothLoaded();
      process.env.FRONT_DOOR_SECRET = 'fixture-env-secret';
      try {
        expect(inB(() => firmConfig.platformCfg('front_door_secret'))).toBe('fixture-env-secret');
        NOW = T0 + CFG_TTL;
        inB(() => firmConfig.platformCfg('front_door_secret'));
        expect(asked()).toEqual([1, 0]);
      } finally { delete process.env.FRONT_DOOR_SECRET; }
    });

    test('platformCfg() refuses every key not on the list — a tenant value cannot be read through it', () => {
      for (const key of ['firm_name', 'email_it', 'gcs_bucket', 'not_a_key', undefined]) {
        expect(() => firmConfig.platformCfg(key)).toThrow(/is not a platform key/);
        expect(() => inB(() => firmConfig.platformCfg(key))).toThrow(/is not a platform key/);
      }
    });

    test.each(['front_door_mode', 'front_door_secret', 'front_door_secret_prev', 'custom_code_child_process', 'hook_async_ack'])('cfg(%j) throws — in a tenant\'s context too, and through cfgList / cfgJson', (key) => {
      for (const read of [firmConfig.cfg, firmConfig.cfgList, firmConfig.cfgJson]) {
        expect(() => read(key)).toThrow(/is platform config — read it with platformCfg\(\)/);
        expect(() => inA(() => read(key))).toThrow(/is platform config/);
        expect(() => inB(() => read(key))).toThrow(/is platform config/);
      }
    });
  });

  describe('the jest guard, and who opts out of it', () => {
    beforeEach(() => {
      firmConfig._test({ db: null });
      firmConfig._test({ tenant: B, db: null });
    });

    test('a test that injects nothing gets no query and no pool module: cfg() answers from env or null', async () => {
      process.env.IT_EMAIL = 'it-env@fixture.test';
      try {
        expect(inA(() => firmConfig.cfg('email_it'))).toBe('it-env@fixture.test');
        expect(inB(() => firmConfig.cfg('firm_name'))).toBe(null);
        await firmConfig.prime(A);
        await firmConfig.prime(B);
        expect(mockPoolLoads.main).toBe(0);
        expect(mockMainPool.query).not.toHaveBeenCalled();
        expect(errSpy).not.toHaveBeenCalled();
      } finally { delete process.env.IT_EMAIL; }
    });

    test('_test({ viaTenantDb: true }) asks lib/tenantDb as production does: the implicit tenant gets the (mocked) main pool', async () => {
      firmConfig._test({ viaTenantDb: true });
      await firmConfig.prime(A);
      expect(inA(() => firmConfig.cfg('firm_name'))).toBe('Via TenantDb');
      expect(mockMainPool.queries).toHaveLength(1);
      expect(mockMainPool.queries[0]).toMatch(/FROM app_settings WHERE `key` IN/);
    });

    test('…and a tenant with NO database fails open for itself alone: one log line, a retry in 5 s, the main pool never asked for it', async () => {
      firmConfig._test({ viaTenantDb: true });
      await firmConfig.prime(A);
      expect(inB(() => firmConfig.cfg('firm_name'))).toBe(null);
      expect(errors('[firmConfig]')).toEqual(['[firmConfig] db module unavailable for tenant 2: TENANT_DB_UNAVAILABLE']);
      expect(mockMainPool.queries).toHaveLength(1);                         // A's load; B's lookup never reached a pool
      expect(inA(() => firmConfig.cfg('firm_name'))).toBe('Via TenantDb');
      NOW += 4999; inB(() => firmConfig.cfg('firm_name'));
      expect(errors('[firmConfig]')).toHaveLength(1);
      NOW += 1; inB(() => firmConfig.cfg('firm_name'));
      expect(errors('[firmConfig]')).toHaveLength(2);
      expect(mockMainPool.queries).toHaveLength(1);
    });

    test('an injected handle wins over viaTenantDb, per tenant', async () => {
      const own = heldDb(settingsOf('Injected Two'));
      firmConfig._test({ viaTenantDb: true });
      firmConfig._test({ tenant: B, db: own });
      const p = firmConfig.prime(B);
      own.release();
      await p;
      expect(inB(() => firmConfig.cfg('firm_name'))).toBe('Injected Two');
      expect(mockMainPool.query).not.toHaveBeenCalled();
    });
  });

  describe('the test seam', () => {
    test('_test({ db }) with no tenant is the implicit tenant\'s — the call every existing suite makes', async () => {
      const mine = heldDb(settingsOf('Seam One'));
      firmConfig._test({ db: mine });
      const p = firmConfig.prime(A);
      mine.release();
      await p;
      expect(inA(() => firmConfig.cfg('firm_name'))).toBe('Seam One');
      expect(dbB.query).not.toHaveBeenCalled();
    });

    test('_test({ resetCache }) with no tenant empties EVERY tenant\'s cache and keeps each handle; with a tenant, that one only', async () => {
      await bothLoaded();
      firmConfig._test({ tenant: B, resetCache: true });
      expect(inA(() => firmConfig.cfg('firm_name'))).toBe('Firm One');
      expect(inB(() => firmConfig.cfg('firm_name'))).toBe(null);
      expect(asked()).toEqual([0, 1]);                       // B reloads from the handle it kept
      dbB.release(); await settle();
      firmConfig._test({ resetCache: true });
      expect(inA(() => firmConfig.cfg('firm_name'))).toBe(null);
      expect(inB(() => firmConfig.cfg('firm_name'))).toBe(null);
      expect(asked()).toEqual([1, 2]);
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════
describe('lib/publicHosts.js', () => {
  let dbA, dbB;
  beforeEach(() => {
    dbA = heldDb(hostsOf('one.test'));
    dbB = heldDb(hostsOf('two.test'));
    publicHosts._test({ db: dbA });
    publicHosts._test({ tenant: B, db: dbB });
  });
  const asked = () => [dbA.query.mock.calls.length, dbB.query.mock.calls.length];

  describe.each([
    ['A reads first, B\'s answer lands first', ['A', 'B'], ['B', 'A']],
    ['A reads first, A\'s answer lands first', ['A', 'B'], ['A', 'B']],
    ['B reads first, A\'s answer lands first', ['B', 'A'], ['A', 'B']],
    ['B reads first, B\'s answer lands first', ['B', 'A'], ['B', 'A']],
  ])('interleaved first reads — %s', (_label, readOrder, landOrder) => {
    test('each tenant gets its own hosts, and each handle is asked exactly once', async () => {
      const run = { A: inA, B: inB };
      const db = { A: dbA, B: dbB };
      const host = { A: 'one.test', B: 'two.test' };
      for (const who of readOrder) expect(run[who](() => publicHosts.list())).toEqual([]);
      expect(asked()).toEqual([1, 1]);
      for (const who of ['A', 'B', 'B', 'A']) run[who](() => publicHosts.primary());
      expect(asked()).toEqual([1, 1]);
      expect([inA(() => publicHosts.isReady()), inB(() => publicHosts.isReady())]).toEqual([false, false]);

      const [first, other] = landOrder;
      db[first].release();
      await settle();
      expect(run[first](() => publicHosts.list())).toEqual([host[first], 'www.' + host[first], 'brand.' + host[first]]);
      expect(run[other](() => publicHosts.list())).toEqual([]);          // NOT the first one's rows
      expect(run[first](() => publicHosts.isReady())).toBe(true);
      expect(run[other](() => publicHosts.isReady())).toBe(false);

      db[other].release();
      await settle();
      for (const who of ['A', 'B']) {
        expect(run[who](() => publicHosts.list())).toEqual([host[who], 'www.' + host[who], 'brand.' + host[who]]);
        expect(run[who](() => publicHosts.primary())).toBe(host[who]);
        expect(run[who](() => publicHosts.appHosts())).toEqual(['app.' + host[who]]);
        expect(run[who](() => publicHosts.portalHosts())).toEqual(['portal.' + host[who]]);
      }
      expect(asked()).toEqual([1, 1]);
      expect(dbA.sqls).toEqual([publicHosts.SELECT_SQL]);
      expect(mockPoolLoads.main).toBe(0);
    });
  });

  async function bothLoaded() {
    const p = [publicHosts.prime(A), publicHosts.prime(B)];
    dbA.release(); dbB.release();
    await Promise.all(p);
    dbA.query.mockClear(); dbB.query.mockClear();
  }

  test('prime(t) / ready(t) / isReady(t) are the NAMED tenant\'s, from any context', async () => {
    const p = inB(() => publicHosts.prime(A));
    expect(asked()).toEqual([1, 0]);
    expect(inB(() => publicHosts.isReady(A))).toBe(false);
    let readyA = false;
    inB(() => publicHosts.ready(A)).then(() => { readyA = true; });
    await settle();
    expect(readyA).toBe(false);
    dbA.release();
    await p;
    await settle();
    expect(readyA).toBe(true);
    expect(publicHosts.isReady(A)).toBe(true);
    expect(inA(() => publicHosts.primary())).toBe('one.test');
    // B was only the context: nothing of A's is B's
    expect(asked()).toEqual([1, 0]);
    expect(publicHosts.isReady(B)).toBe(false);              // asking starts B's own first load
    expect(asked()).toEqual([1, 1]);
    dbB.release(); await settle();
    expect(publicHosts.isReady(B)).toBe(true);
    expect(inB(() => publicHosts.primary())).toBe('two.test');
  });

  test('one query per tenant per TTL window — the count one tenant costs today', async () => {
    await bothLoaded();
    for (let i = 0; i < 500; i += 1) { NOW += 100; inA(() => publicHosts.list()); inB(() => publicHosts.isPortal('portal.two.test')); }
    expect(NOW - T0).toBeLessThan(publicHosts.TTL_MS);
    expect(asked()).toEqual([0, 0]);
    NOW = T0 + publicHosts.TTL_MS;
    inA(() => publicHosts.list());
    expect(asked()).toEqual([1, 0]);
    inA(() => publicHosts.list()); inA(() => publicHosts.rows());
    expect(asked()).toEqual([1, 0]);
    inB(() => publicHosts.list());
    expect(asked()).toEqual([1, 1]);
    dbA.release(); dbB.release(); await settle();
    for (let i = 0; i < 100; i += 1) { NOW += 100; inA(() => publicHosts.list()); inB(() => publicHosts.list()); }
    expect(asked()).toEqual([1, 1]);
  });

  test('invalidate() is the caller\'s tenant\'s; invalidate(t) the named one\'s; neither reloads the other', async () => {
    await bothLoaded();
    inA(() => publicHosts.invalidate());
    inA(() => publicHosts.list()); inB(() => publicHosts.list());
    expect(asked()).toEqual([1, 0]);
    dbA.release(); await settle();
    publicHosts.invalidate(B);
    inA(() => publicHosts.list()); inB(() => publicHosts.list());
    expect(asked()).toEqual([1, 1]);
    dbB.release(); await settle();
    inB(() => publicHosts.invalidate(A));
    inB(() => publicHosts.list());
    expect(asked()).toEqual([1, 1]);
    inA(() => publicHosts.list());
    expect(asked()).toEqual([2, 1]);
  });

  const READERS = {
    list: [], appHosts: [], portalHosts: [], isPortal: ['portal.two.test'], brandOfHost: ['portal.two.test'], primary: [],
    primaryFor: [5], brandOf: ['brand.two.test'], primaryOfGroup: ['www.two.test'], rows: [], redirectsToPrimary: ['www.two.test'],
  };

  test('every ambient reader is the explicit reader of the caller\'s tenant — one code path', async () => {
    await bothLoaded();
    const forB = publicHosts.forTenant(B);
    const forA = publicHosts.forTenant(A);
    expect(Object.keys(forB).sort()).toEqual([...Object.keys(READERS), 'invalidate', 'prime', 'isReady', 'ready'].sort());
    for (const [name, args] of Object.entries(READERS)) {
      const theirs = forB[name](...args);
      expect(inB(() => publicHosts[name](...args))).toEqual(theirs);
      // and the question is a real one: tenant one's answer differs
      expect(inA(() => publicHosts[name](...args))).toEqual(forA[name](...args));
      expect(forA[name](...args)).not.toEqual(theirs);
    }
    expect(inB(() => publicHosts.isPortal('portal.two.test'))).toBe(true);
    expect(inA(() => publicHosts.isPortal('portal.two.test'))).toBe(false);
    expect(inB(() => publicHosts.redirectsToPrimary('www.two.test'))).toBe(true);
    expect(inA(() => publicHosts.redirectsToPrimary('www.two.test'))).toBe(false);
  });

  test('forTenant(t): one frozen reader object per tenant, deaf to the ambient; anything but a registry tenant is refused', async () => {
    await bothLoaded();
    expect(publicHosts.forTenant(A)).toBe(publicHosts.forTenant(A));
    expect(publicHosts.forTenant(A)).not.toBe(publicHosts.forTenant(B));
    expect(Object.isFrozen(publicHosts.forTenant(A))).toBe(true);
    expect(inB(() => publicHosts.forTenant(A).list())).toEqual(['one.test', 'www.one.test', 'brand.one.test']);
    expect(publicHosts.forTenant(B).primary()).toBe('two.test');     // no context needed at all
    for (const bad of [undefined, null, 2, 'tenant-two', { ...B }]) expect(() => publicHosts.forTenant(bad)).toThrow(TypeError);
    for (const bad of [null, 2, { ...B }]) {
      expect(() => publicHosts.invalidate(bad)).toThrow(TypeError);
      expect(() => publicHosts.isReady(bad)).toThrow(TypeError);
      expect(() => publicHosts._test({ tenant: bad, rows: [] })).toThrow(TypeError);
    }
  });

  test('with two tenants and no context, every ambient reader throws NO_TENANT — nothing is guessed, nothing is queried', async () => {
    await bothLoaded();
    for (const [name, args] of Object.entries(READERS)) expect(() => publicHosts[name](...args)).toThrow(NO_TENANT);
    for (const name of ['invalidate', 'prime', 'ready', 'isReady']) expect(() => publicHosts[name]()).toThrow(NO_TENANT);
    expect(asked()).toEqual([0, 0]);
    expect(publicHosts.normalize('HTTPS://One.Test:8080/x')).toBe('one.test');   // no tenant in it: still answers
  });

  test('a load that fails or never answers is one tenant\'s: the other\'s rows, readiness and clock are untouched', async () => {
    await bothLoaded();
    NOW = T0 + publicHosts.TTL_MS;
    inA(() => publicHosts.list()); inB(() => publicHosts.list());
    dbA.fail('socket hang up'); dbB.release();
    await settle();
    expect(errors('[publicHosts]')).toEqual(['[publicHosts] refresh failed: socket hang up']);
    expect(inA(() => publicHosts.list())).toEqual(['one.test', 'www.one.test', 'brand.one.test']);       // last good rows
    expect(asked()).toEqual([1, 1]);
    NOW += publicHosts.RETRY_MS;
    inA(() => publicHosts.list()); inB(() => publicHosts.list());
    expect(asked()).toEqual([2, 1]);                          // A retries; B's window is a full minute
  });

  test('the first-load time limit ends ONE tenant\'s wait: the other is still loading, and still gets its own rows', async () => {
    nowSpy.mockRestore();
    publicHosts._test({ loadTimeoutMs: 40 });
    inA(() => publicHosts.list());
    const readyA = publicHosts.ready(A);
    publicHosts._test({ loadTimeoutMs: 60000 });              // B's attempt, started now, has a long limit
    inB(() => publicHosts.list());
    await readyA;                                             // bounded: A's own 40 ms limit
    expect(errors('[publicHosts] refresh did not answer')).toHaveLength(1);
    expect(publicHosts.isReady(A)).toBe(true);
    expect(publicHosts.forTenant(A).list()).toEqual([]);
    expect(dbB.waiting()).toBe(1);
    // B is not "ready" because A gave up — asked without starting anything new
    let readyB = false;
    publicHosts.ready(B).then(() => { readyB = true; });
    await settle();
    expect(readyB).toBe(false);
    dbB.release();
    await settle();
    expect(readyB).toBe(true);
    expect(publicHosts.forTenant(B).list()).toEqual(['two.test', 'www.two.test', 'brand.two.test']);
    expect(publicHosts.forTenant(A).list()).toEqual([]);
  });

  describe('the jest guard, and who opts out of it', () => {
    beforeEach(() => {
      publicHosts._test({ db: null });
      publicHosts._test({ tenant: B, db: null });
    });

    test('a test that injects nothing gets no query and no pool module; the list is empty and "ready"', async () => {
      expect(inA(() => publicHosts.list())).toEqual([]);
      expect(inB(() => publicHosts.list())).toEqual([]);
      await publicHosts.prime(A);
      await publicHosts.prime(B);
      expect([publicHosts.isReady(A), publicHosts.isReady(B)]).toEqual([true, true]);
      expect(mockPoolLoads.main).toBe(0);
      expect(mockMainPool.query).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
    });

    test('_test({ rows }) seeds ONE tenant — the implicit one unless named', () => {
      publicHosts._test({ rows: [{ id: 1, hostname: 'seed-one.test', is_primary: 1 }] });
      publicHosts._test({ tenant: B, rows: [{ id: 1, hostname: 'seed-two.test', is_primary: 1 }] });
      expect(inA(() => publicHosts.list())).toEqual(['seed-one.test']);
      expect(inB(() => publicHosts.list())).toEqual(['seed-two.test']);
      publicHosts._test({ tenant: B, resetCache: true });
      expect(inA(() => publicHosts.list())).toEqual(['seed-one.test']);
      expect(inB(() => publicHosts.list())).toEqual([]);
      publicHosts._test({ resetCache: true });                // no tenant: every tenant's
      expect(inA(() => publicHosts.list())).toEqual([]);
    });

    test('_test({ viaTenantDb: true }): the implicit tenant loads from the (mocked) main pool; a tenant with NO database fails open for itself alone', async () => {
      publicHosts._test({ viaTenantDb: true });
      await publicHosts.prime(A);
      expect(inA(() => publicHosts.list())).toEqual(['via-tenantdb.test']);
      expect(mockMainPool.queries).toEqual([publicHosts.SELECT_SQL]);
      expect(inB(() => publicHosts.list())).toEqual([]);
      expect(errors('[publicHosts]')).toEqual(['[publicHosts] db module unavailable: tenantDb.getDb: no database for tenant 2 (app: no_credentials)']);
      expect(publicHosts.isReady(B)).toBe(true);              // nothing can be waited for: a request is not held
      expect(mockMainPool.queries).toHaveLength(1);
      expect(inA(() => publicHosts.list())).toEqual(['via-tenantdb.test']);
      NOW += publicHosts.RETRY_MS - 1; inB(() => publicHosts.list());
      expect(errors('[publicHosts]')).toHaveLength(1);
      NOW += 1; inB(() => publicHosts.list());
      expect(errors('[publicHosts]')).toHaveLength(2);
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════
describe('with ONE tenant in the registry (today): a read outside any context answers for that tenant', () => {
  test('cfg() and the host readers, no context, injected rows — unchanged from before the caches were keyed', async () => {
    await new Promise((resolve, reject) => {
      jest.isolateModules(() => {
        (async () => {
          const t = require('../lib/tenant');
          const fc = require('../lib/firmConfig');
          const ph = require('../lib/publicHosts');
          expect(t.all()).toHaveLength(1);
          fc._test({ db: { query: async () => [[{ key: 'firm_name', value: 'Only Firm' }]] } });
          ph._test({ rows: [{ id: 1, hostname: 'only.test', is_primary: 1 }] });
          await fc.prime();
          expect(t.current()).toBe(null);
          expect(fc.cfg('firm_name')).toBe('Only Firm');
          expect(ph.primary()).toBe('only.test');
          expect(ph.isReady()).toBe(true);
          fc.invalidate();
          ph.invalidate();
          // the platform-only keys are refused here too: the rule does not wait for a second tenant
          expect(() => fc.cfg('front_door_mode')).toThrow(/is platform config/);
          // the moment a second tenant exists, the same reads stop answering
          t._test({ add: { id: 2, slug: 'late' } });
          expect(() => fc.cfg('firm_name')).toThrow(NO_TENANT);
          expect(() => ph.primary()).toThrow(NO_TENANT);
          expect(fc.platformCfg('app_url')).toBe(null);
          expect(ph.forTenant(t.implicit()).primary()).toBe('only.test');
        })().then(resolve, reject);
      });
    });
  });
});
