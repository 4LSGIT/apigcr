// tests/firmConfig.loaded.test.js
//
/**
 * Tenancy T8d-3 lane A — lib/firmConfig.js: a tenant's settings are LOADED
 * before its code runs, and a read that failed is not hammered.
 *
 *  1. ensureLoaded(t)'s failure back-off, for a tenant other than the implicit
 *     one: after a failed read it throws at once — no query, no new log line —
 *     until FAIL_BACKOFF_MS has passed, then reads again. A tenant never tried
 *     reads at once; a read in flight is shared; the window is per tenant; a
 *     clock set back does not hold it open; prime() and cfg() keep their own
 *     rules. The implicit tenant is NOT backed off (what it did before is
 *     pinned by tests/tenantSettingsLoad.oneTenant.capture.test.js).
 *  2. loadedWithin(t, waitMs) — what a job entry point awaits: true, or a
 *     coded TENANT_SETTINGS_NOT_LOADED thrown no later than waitMs, carrying
 *     a reason and the failed read's CODE, never its text.
 *  3. A read that NEVER ANSWERS is abandoned after INFLIGHT_MAX_MS (not the
 *     implicit tenant's): the slot is freed, it counts as failed at the
 *     moment it passed the limit, and its late answer can neither overwrite
 *     newer rows nor take a newer read's slot.
 *  4. The log line of a failed read: for another tenant its id and the
 *     error's CODE; for the implicit tenant the line it always was.
 *
 * lib/firmConfig is real (its own _test seam injects each tenant's handle);
 * the clock is jest's fake one, so every wait is bounded by the test itself.
 * startup/db is a stub: nothing here can open a pool.
 *
 * Run: npx jest tests/firmConfig.loaded.test.js
 */
'use strict';

jest.mock('../startup/db', () => ({ __pool: 'main', query: async () => [[]] }));

const T0 = Date.UTC(2026, 0, 5, 12, 0, 0);
const SENTINEL = "Access denied for user 'acct_sentinel_app'@'10.9.8.7' (using password: YES)";

let tenant, fc, A, B, C, errSpy;

/** A settings handle whose answer the test chooses: 'ok' | 'hang' | an error code. */
function handle(rows = [{ key: 'app_url', value: 'https://two.example.test' }]) {
  const db = { mode: 'ok', calls: 0, pending: null, pendings: [], rows };
  db.query = () => {
    db.calls += 1;
    if (db.mode === 'ok') return Promise.resolve([db.rows]);
    if (db.mode === 'hang') return new Promise((resolve, reject) => { db.pending = { resolve, reject }; db.pendings.push(db.pending); });
    return Promise.reject(Object.assign(new Error(SENTINEL), { code: db.mode }));
  };
  return db;
}
const caught = (p) => Promise.resolve(p).then((v) => ({ value: v }), (e) => ({ error: e }));
const turns = async (n = 12) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };

beforeEach(() => {
  jest.resetModules();
  jest.useFakeTimers({ now: T0 });
  tenant = require('../lib/tenant');
  fc = require('../lib/firmConfig');
  A = tenant.implicit();
  B = tenant._test({ add: { id: 2, slug: 'second' } });
  C = tenant._test({ add: { id: 3, slug: 'third' } });
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  errSpy.mockRestore();
  jest.useRealTimers();
});

describe('the two constants', () => {
  test('5 s back-off (refresh()\'s own retry interval), 10 s job wait, 30 s for a read in flight', () => {
    expect(fc.FAIL_BACKOFF_MS).toBe(5000);
    expect(fc.LOAD_WAIT_MS).toBe(10000);
    expect(fc.INFLIGHT_MAX_MS).toBe(30000);
  });
});

describe('ensureLoaded(t): the failure back-off', () => {
  test('a tenant never tried reads at once; once loaded it never reads again', async () => {
    const db = handle();
    fc._test({ db, tenant: B });
    await expect(fc.ensureLoaded(B)).resolves.toBe(true);
    expect(db.calls).toBe(1);
    await expect(fc.ensureLoaded(B)).resolves.toBe(true);
    expect(db.calls).toBe(1);
    expect(fc.cfgFor(B, 'app_url')).toBe('https://two.example.test');
  });

  test('after a failed read: it throws AT ONCE, with no query and no new log line, until 5 s have passed — then it reads again', async () => {
    const db = handle();
    db.mode = 'ER_ACCESS_DENIED_ERROR';
    fc._test({ db, tenant: B });
    await expect(fc.ensureLoaded(B)).rejects.toThrow('[firmConfig] the settings could not be read from the database');
    expect(db.calls).toBe(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    // a stampede inside the window: fifty callers, not one more read
    for (let i = 0; i < 50; i += 1) await expect(fc.ensureLoaded(B)).rejects.toThrow('could not be read');
    expect(db.calls).toBe(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(4999);
    await expect(fc.ensureLoaded(B)).rejects.toThrow('could not be read');
    expect(db.calls).toBe(1);
    jest.advanceTimersByTime(1);                    // 5000 ms after the failure: the window is over
    await expect(fc.ensureLoaded(B)).rejects.toThrow('could not be read');
    expect(db.calls).toBe(2);
    expect(errSpy).toHaveBeenCalledTimes(2);
    // …and that failure opened a window of its own
    await expect(fc.ensureLoaded(B)).rejects.toThrow('could not be read');
    expect(db.calls).toBe(2);
  });

  test('recovery: the database comes back inside the window → the first call after the window loads; nothing is refused after that', async () => {
    const db = handle();
    db.mode = 'ECONNREFUSED';
    fc._test({ db, tenant: B });
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    db.mode = 'ok';                                  // back, 1 s after the failure
    jest.advanceTimersByTime(1000);
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    expect(db.calls).toBe(1);
    jest.advanceTimersByTime(4000);
    await expect(fc.ensureLoaded(B)).resolves.toBe(true);
    expect(db.calls).toBe(2);
    await expect(fc.ensureLoaded(B)).resolves.toBe(true);
    expect(db.calls).toBe(2);
  });

  test('the window is one tenant\'s: another tenant, never tried, reads at once while this one is refused', async () => {
    const dbB = handle(); dbB.mode = 'ECONNREFUSED';
    const dbC = handle([{ key: 'app_url', value: 'https://three.example.test' }]);
    fc._test({ db: dbB, tenant: B });
    fc._test({ db: dbC, tenant: C });
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    await expect(fc.ensureLoaded(C)).resolves.toBe(true);
    expect([dbB.calls, dbC.calls]).toEqual([1, 1]);
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    expect(dbB.calls).toBe(1);
  });

  test('a read in flight is shared: three callers, one query; all three fail with it, and the window opens when it FAILS, not when it started', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: B });
    const three = [caught(fc.ensureLoaded(B)), caught(fc.ensureLoaded(B)), caught(fc.ensureLoaded(B))];
    await turns();
    expect(db.calls).toBe(1);
    jest.advanceTimersByTime(8000);                  // a slow failure: 8 s in flight
    db.pending.reject(Object.assign(new Error(SENTINEL), { code: 'ETIMEDOUT' }));
    for (const p of three) expect((await p).error.message).toMatch(/could not be read/);
    expect(db.calls).toBe(1);
    jest.advanceTimersByTime(4999);                  // 4.999 s after it failed
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    expect(db.calls).toBe(1);
    jest.advanceTimersByTime(1);
    db.mode = 'ok';
    await expect(fc.ensureLoaded(B)).resolves.toBe(true);
    expect(db.calls).toBe(2);
  });

  test('a handle that cannot be had (no query at all): one log line per window, not one per caller', async () => {
    fc._test({ viaTenantDb: true });                 // B has no credentials: lib/tenantDb throws for it
    for (let i = 0; i < 20; i += 1) await expect(fc.ensureLoaded(B)).rejects.toThrow('could not be read');
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]).toEqual(['[firmConfig] db module unavailable for tenant 2:', 'TENANT_DB_UNAVAILABLE']);
    jest.advanceTimersByTime(5000);
    await expect(fc.ensureLoaded(B)).rejects.toThrow('could not be read');
    expect(errSpy).toHaveBeenCalledTimes(2);
  });

  test('a clock set BACK does not hold the window open', async () => {
    const db = handle();
    db.mode = 'ECONNREFUSED';
    fc._test({ db, tenant: B });
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    jest.setSystemTime(T0 - 60000);
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    expect(db.calls).toBe(2);
  });

  test('prime(t) stays a forced read inside the window, and cfg()\'s own 5 s retry clock is what it was', async () => {
    const db = handle();
    db.mode = 'ECONNREFUSED';
    fc._test({ db, tenant: B });
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    expect(fc.cfgFor(B, 'app_url')).toBeNull();
    expect(db.calls).toBe(1);                        // cfg: no read for 5 s after a failure, as before
    await fc.prime(B);
    expect(db.calls).toBe(2);                        // prime: forced
    jest.advanceTimersByTime(4999);
    fc.cfgFor(B, 'app_url');
    expect(db.calls).toBe(2);
    jest.advanceTimersByTime(1);
    fc.cfgFor(B, 'app_url');
    expect(db.calls).toBe(3);
    await turns();
  });

  test('the implicit tenant is not backed off: every call reads, as before the slice', async () => {
    const db = handle();
    db.mode = 'ECONNREFUSED';
    fc._test({ db, tenant: A });
    for (let i = 1; i <= 4; i += 1) {
      await expect(fc.ensureLoaded(A)).rejects.toThrow('could not be read');
      expect(db.calls).toBe(i);
    }
    await tenant.run(A, async () => { await expect(fc.ensureLoaded()).rejects.toThrow('could not be read'); });
    expect(db.calls).toBe(5);
  });

  test('_test({ resetCache }) forgets the failure: the next call reads', async () => {
    const db = handle();
    db.mode = 'ECONNREFUSED';
    fc._test({ db, tenant: B });
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    fc._test({ resetCache: true, tenant: B });
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    expect(db.calls).toBe(2);
  });
});

describe('loadedWithin(t, waitMs): what a job entry point awaits', () => {
  test('settings that load → true, and no timer is left behind', async () => {
    const db = handle();
    fc._test({ db, tenant: B });
    await expect(fc.loadedWithin(B, 1000)).resolves.toBe(true);
    expect(db.calls).toBe(1);
    await expect(fc.loadedWithin(B, 1000)).resolves.toBe(true);
    expect(db.calls).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a failed read → TENANT_SETTINGS_NOT_LOADED with the tenant id, reason "failed" and the read\'s CODE — never its text', async () => {
    const db = handle();
    db.mode = 'ER_ACCESS_DENIED_ERROR';
    fc._test({ db, tenant: B });
    const { error } = await caught(fc.loadedWithin(B, 1000));
    expect(error).toBeInstanceOf(Error);
    expect({ code: error.code, tenantId: error.tenantId, reason: error.reason, causeCode: error.causeCode, transient: error.transient }).toEqual({
      code: 'TENANT_SETTINGS_NOT_LOADED', tenantId: 2, reason: 'failed', causeCode: 'ER_ACCESS_DENIED_ERROR', transient: false,
    });
    expect(error.message).toBe("[firmConfig] tenant 2's settings are not loaded (failed) — its code was not run");
    expect(`${error.message} ${error.stack} ${JSON.stringify(error)}`).not.toMatch(/acct_sentinel|10\.9\.8\.7|Access denied/);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a dead-socket failure is TRANSIENT; inside the back-off window the answer is the same, with no second read', async () => {
    const db = handle();
    db.mode = 'ECONNRESET';
    fc._test({ db, tenant: B });
    const first = (await caught(fc.loadedWithin(B, 1000))).error;
    expect([first.reason, first.causeCode, first.transient]).toEqual(['failed', 'ECONNRESET', true]);
    const again = (await caught(fc.loadedWithin(B, 1000))).error;
    expect([again.code, again.reason, again.causeCode, again.transient]).toEqual(['TENANT_SETTINGS_NOT_LOADED', 'failed', 'ECONNRESET', true]);
    expect(db.calls).toBe(1);
  });

  test('a read that HANGS → it throws at waitMs, not before, reason "timeout" (transient); the read is left in flight and shared; its late failure is nobody\'s unhandled rejection', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: B });
    let settled = null;
    const p = caught(fc.loadedWithin(B, 3000)).then((r) => { settled = r; });
    await jest.advanceTimersByTimeAsync(2999);
    expect(settled).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    await p;
    expect([settled.error.code, settled.error.reason, settled.error.causeCode, settled.error.transient]).toEqual(['TENANT_SETTINGS_NOT_LOADED', 'timeout', null, true]);
    expect(jest.getTimerCount()).toBe(0);
    const next = caught(fc.loadedWithin(B, 3000));   // the next caller joins the same read
    await turns();
    expect(db.calls).toBe(1);
    db.pending.reject(Object.assign(new Error(SENTINEL), { code: 'ETIMEDOUT' }));
    expect((await next).error.reason).toBe('failed');
    await turns();
  });

  test('a read that lands just inside the wait → true', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: B });
    const p = caught(fc.loadedWithin(B, 3000));
    await jest.advanceTimersByTimeAsync(2999);
    db.pending.resolve([db.rows]);
    expect(await p).toEqual({ value: true });
    expect(jest.getTimerCount()).toBe(0);
  });

  test('with no waitMs the wait is LOAD_WAIT_MS', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: B });
    let settled = null;
    const p = caught(fc.loadedWithin(B)).then((r) => { settled = r; });
    await jest.advanceTimersByTimeAsync(fc.LOAD_WAIT_MS - 1);
    expect(settled).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    await p;
    expect(settled.error.reason).toBe('timeout');
    db.pending.resolve([db.rows]);
    await turns();
  });

  test('under jest with no handle injected there is nothing to load: it is refused, never taken for loaded', async () => {
    const { error } = await caught(fc.loadedWithin(B, 1000));
    expect([error.code, error.reason, error.causeCode, error.transient]).toEqual(['TENANT_SETTINGS_NOT_LOADED', 'nothing_to_load', null, false]);
  });

  test.each([[0], [-1], [NaN], [Infinity], ['1000'], [null]])('a wait with no bound is refused before anything is read (%p)', async (waitMs) => {
    const db = handle();
    fc._test({ db, tenant: B });
    await expect(fc.loadedWithin(B, waitMs)).rejects.toThrow(TypeError);
    expect(db.calls).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  test.each([[undefined], [null], [{ id: 2, slug: 'second' }], ['second']])('the tenant is always NAMED — never the ambient (%p)', async (t) => {
    await tenant.run(B, async () => { await expect(fc.loadedWithin(t, 1000)).rejects.toThrow(TypeError); });
  });
});

describe('a read that never answers is abandoned (not the implicit tenant\'s)', () => {
  const abandonedLines = () => errSpy.mock.calls.map((c) => c.join(' ')).filter((l) => /abandoned/.test(l));

  test('younger than 30 s it is shared; at 30 s the next caller frees the slot, is refused at once (the failure is stamped at that moment), and 5 s later a NEW read starts', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: B });
    const first = caught(fc.ensureLoaded(B));
    await turns();
    jest.advanceTimersByTime(29999);
    const joiner = caught(fc.ensureLoaded(B));
    await turns();
    expect(db.calls).toBe(1);
    expect(abandonedLines()).toEqual([]);
    jest.advanceTimersByTime(1);
    await expect(fc.ensureLoaded(B)).rejects.toThrow('could not be read');
    expect(db.calls).toBe(1);
    expect(abandonedLines()).toEqual(['[firmConfig] refresh abandoned for tenant 2: no answer in 30000 ms']);
    const why = (await caught(fc.loadedWithin(B, 1000))).error;
    expect([why.reason, why.causeCode, why.transient]).toEqual(['failed', 'SETTINGS_READ_ABANDONED', true]);
    jest.advanceTimersByTime(4999);
    await expect(fc.ensureLoaded(B)).rejects.toThrow('could not be read');
    expect(db.calls).toBe(1);
    jest.advanceTimersByTime(1);
    db.mode = 'ok';
    await expect(fc.ensureLoaded(B)).resolves.toBe(true);
    expect(db.calls).toBe(2);
    expect(abandonedLines()).toHaveLength(1);
    // the two callers still parked on the dead read are let go when it finally dies — and nothing is unhandled
    db.pendings[0].reject(Object.assign(new Error(SENTINEL), { code: 'ETIMEDOUT' }));
    expect((await first).value).toBe(true);        // the settings ARE loaded by now
    expect((await joiner).value).toBe(true);
  });

  test('found long after the limit (a tick a minute later): abandoned AND a new read started in the same call — the back-off ran from the moment it passed 30 s', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: B });
    caught(fc.ensureLoaded(B));
    await turns();
    jest.advanceTimersByTime(60000);
    db.mode = 'ok';
    await expect(fc.loadedWithin(B, 1000)).resolves.toBe(true);
    expect(db.calls).toBe(2);
    expect(abandonedLines()).toHaveLength(1);
  });

  test('the abandoned read answers late with ROWS and nothing newer has landed: they are taken — the tenant is loaded with no further read', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: B });
    caught(fc.ensureLoaded(B));
    await turns();
    jest.advanceTimersByTime(30000);
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    db.pendings[0].resolve([[{ key: 'app_url', value: 'https://late.example.test' }]]);
    await turns();
    await expect(fc.ensureLoaded(B)).resolves.toBe(true);
    expect(db.calls).toBe(1);
    expect(fc.cfgFor(B, 'app_url')).toBe('https://late.example.test');
  });

  test('…but AFTER a newer read has landed its rows are older: ignored', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: B });
    caught(fc.ensureLoaded(B));
    await turns();
    jest.advanceTimersByTime(60000);
    db.mode = 'ok';
    db.rows = [{ key: 'app_url', value: 'https://newer.example.test' }];
    await expect(fc.ensureLoaded(B)).resolves.toBe(true);
    db.pendings[0].resolve([[{ key: 'app_url', value: 'https://older.example.test' }]]);
    await turns();
    expect(fc.cfgFor(B, 'app_url')).toBe('https://newer.example.test');
  });

  test('the abandoned read FAILS late: logged by code, the back-off window is not moved, and the newer read in flight keeps its slot', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: B });
    caught(fc.ensureLoaded(B));
    await turns();
    jest.advanceTimersByTime(30000);
    await expect(fc.ensureLoaded(B)).rejects.toThrow();               // abandoned; stamped at 30 s
    jest.advanceTimersByTime(4000);
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    db.pendings[0].reject(Object.assign(new Error(SENTINEL), { code: 'ETIMEDOUT' }));   // 34 s: the dead read dies
    await turns();
    expect(errSpy.mock.calls.map((c) => c.join(' '))).toContain('[firmConfig] refresh failed for tenant 2: ETIMEDOUT');
    jest.advanceTimersByTime(1000);                                    // 35 s: 5 s after the stamp, 1 s after the late failure
    const second = caught(fc.ensureLoaded(B));
    await turns();
    expect(db.calls).toBe(2);                                          // the window was not moved to 34 s
    // a late failure of read 1 must not free read 2's slot: a third caller joins read 2
    const third = caught(fc.ensureLoaded(B));
    await turns();
    expect(db.calls).toBe(2);
    db.pendings[1].resolve([db.rows]);
    expect((await second).value).toBe(true);
    expect((await third).value).toBe(true);
    process.removeListener('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  test('a late failure of read 1 while read 2 is in flight leaves read 2\'s slot alone', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: B });
    caught(fc.ensureLoaded(B));
    await turns();
    jest.advanceTimersByTime(60000);
    const second = caught(fc.ensureLoaded(B));                        // abandons read 1, starts read 2
    await turns();
    expect(db.calls).toBe(2);
    db.pendings[0].reject(Object.assign(new Error(SENTINEL), { code: 'ETIMEDOUT' }));
    await turns();
    const third = caught(fc.ensureLoaded(B));
    await turns();
    expect(db.calls).toBe(2);                                          // joined read 2 — its slot was not cleared, no stamp refused it
    db.pendings[1].resolve([db.rows]);
    expect((await second).value).toBe(true);
    expect((await third).value).toBe(true);
  });

  test('cfg() on a loaded tenant whose REFRESH hangs: the slot is freed after 30 s and the values refresh again (5 s later, the failure clock)', async () => {
    const db = handle();
    fc._test({ db, tenant: B });
    await fc.ensureLoaded(B);
    jest.advanceTimersByTime(60000);
    db.mode = 'hang';
    expect(fc.cfgFor(B, 'app_url')).toBe('https://two.example.test');  // starts the refresh that hangs
    expect(db.calls).toBe(2);
    jest.advanceTimersByTime(29999);
    fc.cfgFor(B, 'app_url');
    expect(abandonedLines()).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(fc.cfgFor(B, 'app_url')).toBe('https://two.example.test');  // last known values, as ever
    expect(abandonedLines()).toHaveLength(1);
    expect(db.calls).toBe(2);
    db.mode = 'ok';
    db.rows = [{ key: 'app_url', value: 'https://fresh.example.test' }];
    jest.advanceTimersByTime(5000);
    fc.cfgFor(B, 'app_url');
    expect(db.calls).toBe(3);
    await turns();
    expect(fc.cfgFor(B, 'app_url')).toBe('https://fresh.example.test');
  });

  test('a clock set back does not abandon a read early', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: B });
    caught(fc.ensureLoaded(B));
    await turns();
    jest.setSystemTime(T0 - 600000);
    caught(fc.ensureLoaded(B));
    await turns();
    expect(db.calls).toBe(1);
    expect(abandonedLines()).toEqual([]);
    db.pendings[0].resolve([db.rows]);
    await turns();
  });

  test('the implicit tenant\'s read is NEVER abandoned: ten minutes on, callers still share it', async () => {
    const db = handle();
    db.mode = 'hang';
    fc._test({ db, tenant: A });
    const first = caught(fc.ensureLoaded(A));
    await turns();
    jest.advanceTimersByTime(600000);
    const later = caught(fc.ensureLoaded(A));
    fc.cfgFor(A, 'app_url');
    await turns();
    expect(db.calls).toBe(1);
    expect(abandonedLines()).toEqual([]);
    db.pendings[0].resolve([db.rows]);
    expect((await first).value).toBe(true);
    expect((await later).value).toBe(true);
  });
});

describe('the log line of a failed read', () => {
  const said = () => errSpy.mock.calls.map((c) => c.map(String));

  test('another tenant: its id and the error\'s CODE — never the text', async () => {
    const db = handle();
    db.mode = 'ER_ACCESS_DENIED_ERROR';
    fc._test({ db, tenant: B });
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    expect(said()).toEqual([['[firmConfig] refresh failed for tenant 2:', 'ER_ACCESS_DENIED_ERROR']]);
    expect(JSON.stringify(said())).not.toMatch(/acct_sentinel|10\.9\.8\.7|Access denied/);
  });

  test('another tenant, an error with no code: the word "error"', async () => {
    fc._test({ db: { query: () => Promise.reject(new Error(SENTINEL)) }, tenant: B });
    await expect(fc.ensureLoaded(B)).rejects.toThrow();
    expect(said()).toEqual([['[firmConfig] refresh failed for tenant 2:', 'error']]);
  });

  test('the implicit tenant: the line it always was, with the message', async () => {
    const db = handle();
    db.mode = 'ER_ACCESS_DENIED_ERROR';
    fc._test({ db, tenant: A });
    await expect(fc.ensureLoaded(A)).rejects.toThrow();
    expect(said()).toEqual([['[firmConfig] refresh failed:', SENTINEL]]);
  });
});
