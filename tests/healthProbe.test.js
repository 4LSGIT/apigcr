// tests/healthProbe.test.js
//
/**
 * lib/healthProbe.js — the database probe behind GET /api/healthz.
 *
 * WHAT IS LOCKED
 *   - the answer: `SELECT 1 AS ok` answered with ok = 1 → true; a rejecting
 *     handle, a handle that throws, a wrong result → false;
 *   - the bound: a handle that never answers → false at 3 s, not later (fake
 *     timers: nothing waits in wall clock, and every wait is bounded), and
 *     the query itself carries mysql2's `timeout`;
 *   - the cache: 15 s per process for success AND failure; N calls inside it
 *     are one query, the first call after it is a second; concurrent callers
 *     share one probe; a recovery flips the answer back;
 *   - the logs: one warn when the answer turns down, one log when it turns
 *     back, nothing per call, and never an error message;
 *   - the handle: lib/platformDb (the implicit tenant's main pool), with no
 *     tenant ambient and with two tenants registered and the OTHER one
 *     entered; under jest with nothing injected, no pool module is loaded.
 *
 * The pool modules are mocked (on a dev machine 127.0.0.1:3306 is
 * production); the main one counts its loads and its queries.
 *
 * Run: npx jest tests/healthProbe.test.js
 */
'use strict';

const mockLoads = { main: 0 };
const mockMain = { mode: 'ok', calls: [] };
mockMain.query = jest.fn((arg) => {
  mockMain.calls.push(arg);
  if (mockMain.mode === 'fail') return Promise.reject(Object.assign(new Error('connect ECONNREFUSED 10.20.30.40:3306'), { code: 'ECONNREFUSED' }));
  return Promise.resolve([[{ ok: 1 }], []]);
});
jest.mock('../startup/db', () => { mockLoads.main += 1; return mockMain; });
jest.mock('../startup/dbReadonly', () => { throw new Error('the read-only pool is not part of this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('the report pool is not part of this suite'); });

const tenant = require('../lib/tenant');
const healthProbe = require('../lib/healthProbe');

const TWO = tenant._test({ add: { id: 2, slug: 'tenant-two' } });

/** A handle whose query answers what `answer()` returns (a value or a promise). */
function stubDb(answer) {
  const db = { calls: [] };
  db.query = jest.fn((arg) => { db.calls.push(arg); return answer(); });
  return db;
}
const okDb = () => stubDb(() => Promise.resolve([[{ ok: 1 }], []]));
const failDb = () => stubDb(() => Promise.reject(Object.assign(new Error('connect ETIMEDOUT 10.20.30.40:3306'), { code: 'ETIMEDOUT' })));
const hangDb = () => stubDb(() => new Promise(() => {}));

let warnSpy, logSpy;
beforeEach(() => {
  jest.useFakeTimers({ now: 1800000000000 });
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  healthProbe._test({ db: null, viaPlatformDb: false, resetCache: true });
  mockLoads.main = 0;
  mockMain.mode = 'ok';
  mockMain.calls.length = 0;
  mockMain.query.mockClear();
});
afterEach(() => {
  jest.useRealTimers();
  warnSpy.mockRestore();
  logSpy.mockRestore();
});

describe('the answer', () => {
  test('SELECT 1 AS ok answered with 1 → true; the query carries the 3 s timeout', async () => {
    const db = okDb();
    healthProbe._test({ db });
    await expect(healthProbe.check()).resolves.toBe(true);
    expect(db.calls).toEqual([{ sql: 'SELECT 1 AS ok', timeout: 3000 }]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('a rejecting handle → false, and the warn names the code, never the message', async () => {
    healthProbe._test({ db: failDb() });
    await expect(healthProbe.check()).resolves.toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('ETIMEDOUT');
    expect(warnSpy.mock.calls[0][0]).not.toContain('10.20.30.40');
  });

  test('a handle that throws synchronously → false', async () => {
    healthProbe._test({ db: { query() { throw new Error('pool closed'); } } });
    await expect(healthProbe.check()).resolves.toBe(false);
  });

  test.each([
    ['no rows', [[], []]],
    ['ok = 0', [[{ ok: 0 }], []]],
    ['two rows', [[{ ok: 1 }, { ok: 1 }], []]],
    ['not an array', 'yes'],
  ])('an unexpected result (%s) → false', async (_n, result) => {
    healthProbe._test({ db: stubDb(() => Promise.resolve(result)) });
    await expect(healthProbe.check()).resolves.toBe(false);
  });

  test('under jest with nothing injected: false, and no pool module is loaded', async () => {
    await expect(healthProbe.check()).resolves.toBe(false);
    expect(mockLoads.main).toBe(0);
    expect(mockMain.query).not.toHaveBeenCalled();
  });
});

describe('the bound', () => {
  test('a handle that never answers → false at 3 s, not before', async () => {
    healthProbe._test({ db: hangDb() });
    let settled = null;
    const p = healthProbe.check().then((v) => { settled = v; });
    await jest.advanceTimersByTimeAsync(2999);
    expect(settled).toBe(null);
    await jest.advanceTimersByTimeAsync(1);
    await p;
    expect(settled).toBe(false);
    expect(warnSpy.mock.calls[0][0]).toContain('timeout');
  });

  test('a late answer from a query the guard gave up on changes nothing', async () => {
    let resolveLate;
    healthProbe._test({ db: stubDb(() => new Promise((r) => { resolveLate = r; })) });
    const p = healthProbe.check();
    await jest.advanceTimersByTimeAsync(3000);
    await expect(p).resolves.toBe(false);
    resolveLate([[{ ok: 1 }], []]);
    await jest.advanceTimersByTimeAsync(0);
    await expect(healthProbe.check()).resolves.toBe(false);   // still the cached down
  });
});

describe('the cache', () => {
  test('N calls inside 15 s are ONE query; the first after 15 s is a second', async () => {
    const db = okDb();
    healthProbe._test({ db });
    for (let i = 0; i < 5; i++) {
      await expect(healthProbe.check()).resolves.toBe(true);
      await jest.advanceTimersByTimeAsync(2000);
    }
    expect(db.query).toHaveBeenCalledTimes(1);            // calls at t = 0 … 8 s; now t = 10 s
    await jest.advanceTimersByTimeAsync(4999);             // t = 14.999 s after the answer
    await expect(healthProbe.check()).resolves.toBe(true);
    expect(db.query).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);                // 15 s
    await expect(healthProbe.check()).resolves.toBe(true);
    expect(db.query).toHaveBeenCalledTimes(2);
  });

  test('concurrent callers share one probe', async () => {
    let release;
    const db = stubDb(() => new Promise((r) => { release = r; }));
    healthProbe._test({ db });
    const all = Promise.all([healthProbe.check(), healthProbe.check(), healthProbe.check(), healthProbe.check()]);
    await jest.advanceTimersByTimeAsync(100);
    expect(db.query).toHaveBeenCalledTimes(1);
    release([[{ ok: 1 }], []]);
    await expect(all).resolves.toEqual([true, true, true, true]);
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  test('a failure is cached too, and the recovery flips back — one warn, one log, nothing per call', async () => {
    let mode = 'fail';
    const db = stubDb(() => (mode === 'fail'
      ? Promise.reject(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))
      : Promise.resolve([[{ ok: 1 }], []])));
    healthProbe._test({ db });
    await expect(healthProbe.check()).resolves.toBe(false);
    mode = 'ok';
    await jest.advanceTimersByTimeAsync(14999);
    await expect(healthProbe.check()).resolves.toBe(false);   // the dead answer is held, not re-asked
    expect(db.query).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(healthProbe.check()).resolves.toBe(true);
    expect(db.query).toHaveBeenCalledTimes(2);
    mode = 'fail';
    await jest.advanceTimersByTimeAsync(15000);
    await expect(healthProbe.check()).resolves.toBe(false);
    await jest.advanceTimersByTimeAsync(15000);
    await expect(healthProbe.check()).resolves.toBe(false);   // still down: no second warn
    expect(warnSpy).toHaveBeenCalledTimes(2);                 // ok→down twice (the first answer counts)
    expect(logSpy).toHaveBeenCalledTimes(1);                  // down→ok once
    expect(logSpy.mock.calls[0][0]).toContain('ok again');
  });

  test('ok answers log nothing', async () => {
    healthProbe._test({ db: okDb() });
    for (let i = 0; i < 3; i++) {
      await expect(healthProbe.check()).resolves.toBe(true);
      await jest.advanceTimersByTimeAsync(15000);
    }
    expect(warnSpy).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });
});

describe('the handle is lib/platformDb, whatever the ambient', () => {
  beforeEach(() => healthProbe._test({ viaPlatformDb: true }));

  test('two tenants registered, NO ambient: the implicit tenant\'s main pool answers', async () => {
    expect(tenant.all().length).toBe(2);
    expect(tenant.current()).toBe(null);
    await expect(healthProbe.check()).resolves.toBe(true);
    expect(mockMain.calls).toEqual([{ sql: 'SELECT 1 AS ok', timeout: 3000 }]);
    expect(require('../lib/tenantDb').tenantOf(mockMain)).toBe(tenant.implicit());   // handed out as the implicit tenant's
  });

  test('the OTHER tenant entered: still the platform pool, no NO_TENANT', async () => {
    const v = await tenant.run(TWO, () => healthProbe.check());
    expect(v).toBe(true);
    expect(mockMain.query).toHaveBeenCalledTimes(1);
  });

  test('the platform pool failing → false', async () => {
    mockMain.mode = 'fail';
    await expect(healthProbe.check()).resolves.toBe(false);
    expect(warnSpy.mock.calls[0][0]).toContain('ECONNREFUSED');
    expect(warnSpy.mock.calls[0][0]).not.toContain('10.20.30.40');
  });
});

describe('check(db): a handle that is not the platform\'s is probed itself, with an answer of its own (T8d-3)', () => {
  beforeEach(() => healthProbe._test({ viaPlatformDb: true }));

  test('the platform\'s own handle (the implicit tenant\'s request) is the platform answer: one cache, one probe', async () => {
    const platform = require('../lib/platformDb').platformDb();
    expect(platform).toBe(mockMain);
    await expect(healthProbe.check(platform)).resolves.toBe(true);
    await expect(healthProbe.check()).resolves.toBe(true);
    await expect(healthProbe.check(platform)).resolves.toBe(true);
    expect(mockMain.query).toHaveBeenCalledTimes(1);
  });

  test.each([[undefined], [null], [0], ['a string'], [true]])('%p is no handle: the platform answer', async (v) => {
    await expect(healthProbe.check(v)).resolves.toBe(true);
    expect(mockMain.query).toHaveBeenCalledTimes(1);
  });

  test('another handle: ITS query, ITS answer — the platform\'s pool is not asked, and neither answer is the other\'s', async () => {
    const theirs = failDb();
    await expect(healthProbe.check(theirs)).resolves.toBe(false);
    expect(theirs.calls).toEqual([{ sql: 'SELECT 1 AS ok', timeout: 3000 }]);
    expect(mockMain.query).not.toHaveBeenCalled();
    await expect(healthProbe.check()).resolves.toBe(true);          // the platform is up, and says so
    await expect(healthProbe.check(theirs)).resolves.toBe(false);   // …while theirs stays down, from its cache
    expect(theirs.query).toHaveBeenCalledTimes(1);
    mockMain.mode = 'fail';
    healthProbe._test({ resetCache: true });
    const up = okDb();
    await expect(healthProbe.check()).resolves.toBe(false);
    await expect(healthProbe.check(up)).resolves.toBe(true);
  });

  test('its own 15 s cache and one probe in flight; two handles never share', async () => {
    let release;
    let n = 0;
    const a = stubDb(() => ((n += 1) === 1 ? new Promise((r) => { release = r; }) : Promise.resolve([[{ ok: 1 }], []])));   // only the first answer waits
    const b = okDb();
    const calls = [healthProbe.check(a), healthProbe.check(a), healthProbe.check(a)];
    await expect(healthProbe.check(b)).resolves.toBe(true);
    release([[{ ok: 1 }], []]);
    await expect(Promise.all(calls)).resolves.toEqual([true, true, true]);
    expect([a.query.mock.calls.length, b.query.mock.calls.length]).toEqual([1, 1]);
    jest.advanceTimersByTime(healthProbe.TTL_MS - 1);
    await healthProbe.check(a);
    expect(a.query).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1);
    await healthProbe.check(a);
    expect(a.query).toHaveBeenCalledTimes(2);
    expect(b.query).toHaveBeenCalledTimes(1);
  });

  test('bounded: a handle that never answers is down at 3 s; one that throws is down at once', async () => {
    const p = healthProbe.check(hangDb());
    let done = null; p.then((v) => { done = v; });
    await jest.advanceTimersByTimeAsync(healthProbe.TIMEOUT_MS - 1);
    expect(done).toBe(null);
    await jest.advanceTimersByTimeAsync(1);
    expect(done).toBe(false);
    await expect(healthProbe.check(stubDb(() => { throw new Error('no pool'); }))).resolves.toBe(false);
  });

  test('the logs: one warn when it turns down, one log when it is back, a code and never a message or a tenant', async () => {
    let mode = 'fail';
    const db = stubDb(() => (mode === 'fail' ? Promise.reject(Object.assign(new Error('connect ECONNREFUSED 10.20.30.40:3306'), { code: 'ECONNREFUSED' })) : Promise.resolve([[{ ok: 1 }], []])));
    await healthProbe.check(db); await healthProbe.check(db);
    jest.advanceTimersByTime(healthProbe.TTL_MS); await healthProbe.check(db);
    expect(warnSpy.mock.calls).toEqual([['[healthz] a tenant\'s database probe failed (ECONNREFUSED) — /api/healthz answers down on its host']]);
    mode = 'ok';
    jest.advanceTimersByTime(healthProbe.TTL_MS); await healthProbe.check(db);
    expect(logSpy.mock.calls).toEqual([['[healthz] a tenant\'s database probe ok again — /api/healthz answers ok on its host']]);
  });

  test('the handle a test injected is the platform\'s stand-in, not "another"', async () => {
    const injected = okDb();
    healthProbe._test({ db: injected, viaPlatformDb: false });
    await healthProbe.check(injected); await healthProbe.check();
    expect(injected.query).toHaveBeenCalledTimes(1);
  });
});

// LAST in the file: it replaces lib/platformDb in a fresh module registry.
describe('check(db) when whose handle it is cannot be told (T8d-3)', () => {
  afterAll(() => { jest.dontMock('../lib/platformDb'); jest.resetModules(); });
  test('the ownership read throws: the handle itself is asked — never the platform in its place', async () => {
    jest.resetModules();
    const platformQuery = jest.fn(async () => [[{ ok: 1 }], []]);
    jest.doMock('../lib/platformDb', () => ({
      platformDb: () => ({ query: platformQuery }),
      owns: () => { throw new Error('registry not readable'); },
    }));
    const probe = require('../lib/healthProbe');   // required inside the test: the late require of platformDb resolves in this registry
    const theirs = { query: jest.fn(async () => { throw Object.assign(new Error('down'), { code: 'ECONNREFUSED' }); }) };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(probe.check(theirs)).resolves.toBe(false);
    expect(theirs.query).toHaveBeenCalledTimes(1);
    expect(platformQuery).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
