// tests/publicHosts.test.js
//
/**
 * lib/publicHosts.js — the one reader of the `hosts` table (hosts-routes S3a).
 *
 * The db is a scripted fake: every query it is asked is recorded, and each
 * answer is whatever the test queued (rows, an error, or a promise the test
 * settles itself). Rows arrive as mysql2 hands them over — tinyint as 1 / 0.
 * The real table and the real statement are exercised in
 * tests/hostsS3aMigrate.mysql.test.js (gated, real engine).
 *
 * The queue is drift-guarded (scriptGuard): every answer queued is consumed.
 * Every wait is bounded (settle() is a fixed number of macrotasks; a promise
 * that must not settle is raced against a timer).
 *
 * Mutation-checked (S3a report).
 */
'use strict';

const publicHosts = require('../lib/publicHosts');
const { scriptGuard } = require('./helpers/scriptGuard');
const firmConfig = require('../lib/firmConfig');

const ROWS = [
  { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: 'www.4lsg.com', is_primary: 0, redirect_to_primary: 1 },
  { id: 3, hostname: 'go.4lsg.com', is_primary: 0, redirect_to_primary: 0 },
];

function scriptedDb() {
  const db = { calls: [], answers: [] };
  // Drift guard (tests/helpers/scriptGuard.js): a query with no answer queued,
  // or an answer nobody asked for, fails the test in the global afterEach.
  const guard = scriptGuard('scriptedDb', db.answers);
  db.query = (sql) => {
    db.calls.push(sql);
    if (!db.answers.length) {
      try { guard.overrun(sql); } catch (err) { return Promise.reject(err); }
    }
    const a = db.answers.shift();
    if (a instanceof Error) return Promise.reject(a);
    if (a && typeof a.then === 'function') return a;
    return Promise.resolve([a]);
  };
  return db;
}
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const settle = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
/** 'settled' | 'pending' after `ms` — never waits longer. */
const stateAfter = (p, ms) => {
  let timer;
  return Promise.race([p.then(() => 'settled', () => 'rejected'), new Promise((r) => { timer = setTimeout(() => r('pending'), ms); })])
    .finally(() => clearTimeout(timer));
};

let db, errSpy, now;
beforeEach(() => {
  db = scriptedDb();
  publicHosts._test({ db, resetCache: true });
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  now = 1_800_000_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  jest.restoreAllMocks();
  publicHosts._test({ db: null, resetCache: true, loadTimeoutMs: null });
});

describe('what it reads', () => {
  test('one statement: the active rows of the three roles, primary first, then by id', async () => {
    db.answers.push(ROWS);
    await publicHosts.prime();
    expect(db.calls).toEqual([publicHosts.SELECT_SQL]);
    expect(publicHosts.SELECT_SQL).toMatch(/FROM hosts WHERE role IN \('public', 'app', 'portal'\) AND status = 'active' ORDER BY \(brand_id IS NULL\) DESC, is_primary DESC, id$/);
    expect(publicHosts.SELECT_SQL).toMatch(/^SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id FROM hosts /);
  });

  test('list() is the hostnames in that order; primary() the first; rows() carries booleans', async () => {
    db.answers.push(ROWS);
    await publicHosts.prime();
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);
    expect(publicHosts.primary()).toBe('4lsg.com');
    expect(publicHosts.rows()).toEqual([
      { id: 1, hostname: '4lsg.com', is_primary: true, redirect_to_primary: false, brand_id: null },
      { id: 2, hostname: 'www.4lsg.com', is_primary: false, redirect_to_primary: true, brand_id: null },
      { id: 3, hostname: 'go.4lsg.com', is_primary: false, redirect_to_primary: false, brand_id: null },
    ]);
  });

  test('order is is_primary DESC, id — whatever order the rows arrive in', async () => {
    db.answers.push([ROWS[2], ROWS[1], ROWS[0]]);
    await publicHosts.prime();
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);
  });

  test('hostnames are normalized: case, scheme, port and path dropped; a blank one is skipped', async () => {
    db.answers.push([
      { id: 1, hostname: ' HTTPS://4LSG.com:443/x ', is_primary: 1, redirect_to_primary: 0 },
      { id: 2, hostname: '   ', is_primary: 0, redirect_to_primary: 1 },
      { id: 3, hostname: 'WWW.4lsg.com', is_primary: 0, redirect_to_primary: 1 },
    ]);
    await publicHosts.prime();
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com']);
  });

  test('rows() hands out copies — a caller cannot edit the cache', async () => {
    db.answers.push(ROWS);
    await publicHosts.prime();
    publicHosts.rows()[0].hostname = 'evil.example';
    publicHosts.list().push('evil.example');
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);
  });

  test('before the first load there is no host, no primary, and nothing redirects', () => {
    publicHosts._test({ db: null, resetCache: true });   // under jest no db is opened
    expect(publicHosts.list()).toEqual([]);
    expect(publicHosts.primary()).toBeNull();
    expect(publicHosts.redirectsToPrimary('www.4lsg.com')).toBe(false);
  });
});

describe('redirectsToPrimary', () => {
  beforeEach(async () => { db.answers.push(ROWS); await publicHosts.prime(); });

  test('true only for a public host that is flagged and is not the primary', () => {
    expect(publicHosts.redirectsToPrimary('www.4lsg.com')).toBe(true);
    expect(publicHosts.redirectsToPrimary('go.4lsg.com')).toBe(false);      // flag off: serves in place
    expect(publicHosts.redirectsToPrimary('4lsg.com')).toBe(false);         // the primary
    expect(publicHosts.redirectsToPrimary('app.4lsg.com')).toBe(false);     // not a public host
    expect(publicHosts.redirectsToPrimary('')).toBe(false);
    expect(publicHosts.redirectsToPrimary(undefined)).toBe(false);
  });

  test('the host is matched normalized', () => {
    expect(publicHosts.redirectsToPrimary('WWW.4lsg.com:443')).toBe(true);
  });

  test('a primary that carries the flag does not redirect to itself', async () => {
    db.answers.push([{ id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 1 }, ROWS[1]]);
    await publicHosts.prime();
    expect(publicHosts.redirectsToPrimary('4lsg.com')).toBe(false);
    expect(publicHosts.redirectsToPrimary('www.4lsg.com')).toBe(true);
  });
});

describe('two primaries, or none', () => {
  test('two: no throw, order still is_primary DESC then id, logged once for the refresh', async () => {
    db.answers.push([
      { id: 5, hostname: 'b.example', is_primary: 1, redirect_to_primary: 0 },
      { id: 2, hostname: 'c.example', is_primary: 0, redirect_to_primary: 1 },
      { id: 4, hostname: 'a.example', is_primary: 1, redirect_to_primary: 0 },
    ]);
    await publicHosts.prime();
    expect(publicHosts.list()).toEqual(['a.example', 'b.example', 'c.example']);
    expect(publicHosts.primary()).toBe('a.example');
    expect(errSpy.mock.calls.map((c) => c[0])).toEqual(['[publicHosts] 2 active public hosts of the firm are marked primary (expected 1) — using a.example']);
  });

  test('none: the lowest id leads, logged once', async () => {
    db.answers.push([ROWS[2], ROWS[1]]);
    await publicHosts.prime();
    expect(publicHosts.primary()).toBe('www.4lsg.com');
    expect(errSpy.mock.calls.map((c) => c[0])).toEqual(['[publicHosts] 0 active public hosts of the firm are marked primary (expected 1) — using www.4lsg.com']);
  });

  test('exactly one — and an empty table — log nothing', async () => {
    db.answers.push(ROWS);
    await publicHosts.prime();
    db.answers.push([]);
    await publicHosts.prime();
    expect(publicHosts.list()).toEqual([]);
    expect(errSpy).not.toHaveBeenCalled();
  });
});

describe('the cache', () => {
  test('fresh for 60 s: no second query; stale after: one refresh, served on the read after it lands', async () => {
    db.answers.push(ROWS);
    await publicHosts.prime();
    now += publicHosts.TTL_MS - 1;
    publicHosts.list(); publicHosts.primary(); publicHosts.redirectsToPrimary('www.4lsg.com'); publicHosts.rows();
    expect(db.calls).toHaveLength(1);

    now += 1;
    db.answers.push([ROWS[0]]);
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);   // the read that starts the refresh serves the old copy
    expect(db.calls).toHaveLength(2);
    await settle();
    expect(publicHosts.list()).toEqual(['4lsg.com']);
    expect(db.calls).toHaveLength(2);
  });

  test('every reader starts the refresh of a stale cache', async () => {
    for (const read of [() => publicHosts.list(), () => publicHosts.primary(), () => publicHosts.rows(), () => publicHosts.redirectsToPrimary('www.4lsg.com'), () => publicHosts.isReady()]) {
      publicHosts._test({ resetCache: true });
      db.calls.length = 0;
      db.answers.push(ROWS);
      read();
      expect(db.calls).toHaveLength(1);
      await settle();
    }
  });

  test('invalidate() makes the next read refresh at once', async () => {
    db.answers.push(ROWS);
    await publicHosts.prime();
    publicHosts.invalidate();
    db.answers.push([ROWS[0]]);
    publicHosts.list();
    await settle();
    expect(db.calls).toHaveLength(2);
    expect(publicHosts.list()).toEqual(['4lsg.com']);
  });

  test('one refresh at a time: reads during a load do not start another', async () => {
    const d = deferred();
    db.answers.push(d.promise);
    publicHosts.list(); publicHosts.list(); publicHosts.primary();
    expect(db.calls).toHaveLength(1);
    d.resolve([ROWS]);
    await settle();
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);
    expect(db.calls).toHaveLength(1);
  });

  test('FAIL OPEN: a refresh that throws after a good load keeps the last good rows, and retries in 5 s', async () => {
    db.answers.push(ROWS);
    await publicHosts.prime();
    now += publicHosts.TTL_MS;
    db.answers.push(new Error('connect ETIMEDOUT'));
    publicHosts.list();
    await settle();
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);
    expect(publicHosts.primary()).toBe('4lsg.com');
    expect(publicHosts.redirectsToPrimary('www.4lsg.com')).toBe(true);
    expect(errSpy.mock.calls.map((c) => c.join(' '))).toEqual(['[publicHosts] refresh failed: connect ETIMEDOUT']);
    expect(db.calls).toHaveLength(2);

    now += 4999;                       // not yet
    publicHosts.list();
    expect(db.calls).toHaveLength(2);
    now += 1;                          // 5 s after the failure
    db.answers.push([ROWS[0]]);
    publicHosts.list();
    await settle();
    expect(db.calls).toHaveLength(3);
    expect(publicHosts.list()).toEqual(['4lsg.com']);
  });

  test('a db whose query throws synchronously is a failed refresh, not a thrown read', async () => {
    db.answers.push(ROWS);
    await publicHosts.prime();
    now += publicHosts.TTL_MS;
    publicHosts._test({ db: { query() { throw new Error('pool is closed'); } } });
    expect(() => publicHosts.list()).not.toThrow();
    await settle();
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);
  });
});

describe('ready() — the first load attempt has finished', () => {
  test('pending while the first load is out; settles when it lands, and the rows are there', async () => {
    const d = deferred();
    db.answers.push(d.promise);
    expect(publicHosts.isReady()).toBe(false);
    const r = publicHosts.ready();
    expect(await stateAfter(r, 30)).toBe('pending');
    d.resolve([ROWS]);
    expect(await stateAfter(r, 1000)).toBe('settled');
    expect(publicHosts.isReady()).toBe(true);
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);
    expect(db.calls).toHaveLength(1);                // ready() started the load itself, once
  });

  test('settles — never rejects — when the first load FAILS; the list stays empty', async () => {
    const d = deferred();
    db.answers.push(d.promise);
    const r = publicHosts.ready();
    d.reject(new Error('ER_NO_SUCH_TABLE'));
    expect(await stateAfter(r, 1000)).toBe('settled');
    expect(publicHosts.isReady()).toBe(true);
    expect(publicHosts.list()).toEqual([]);
  });

  test('a FAILED first attempt is over too: the retry 5 s later is an ordinary refresh, nothing waits for it', async () => {
    db.answers.push(new Error('down'));
    await publicHosts.prime();
    expect(publicHosts.isReady()).toBe(true);
    now += 5000;
    db.answers.push(deferred().promise);             // the retry, never landing
    publicHosts.list();
    expect(db.calls).toHaveLength(2);
    expect(publicHosts.isReady()).toBe(true);
    expect(await stateAfter(publicHosts.ready(), 1000)).toBe('settled');
  });

  test('once the first attempt is over it resolves at once, even while a later refresh is out', async () => {
    db.answers.push(ROWS);
    await publicHosts.prime();
    now += publicHosts.TTL_MS;
    db.answers.push(deferred().promise);             // a refresh that never lands
    publicHosts.list();
    expect(publicHosts.isReady()).toBe(true);
    expect(await stateAfter(publicHosts.ready(), 1000)).toBe('settled');
  });

  test('with no db to ask (jest, nothing injected) there is nothing to wait for', async () => {
    publicHosts._test({ db: null, resetCache: true });
    expect(publicHosts.isReady()).toBe(true);
    expect(await stateAfter(publicHosts.ready(), 1000)).toBe('settled');
  });

  test('prime() awaits the load and never throws', async () => {
    db.answers.push(new Error('down'));
    await expect(publicHosts.prime()).resolves.toBeUndefined();
    expect(publicHosts.isReady()).toBe(true);
  });
});

describe('a load that never answers is ended after its time limit', () => {
  const LIMIT = 60;                                   // ms, for this block (5 s in production)
  beforeEach(() => publicHosts._test({ loadTimeoutMs: LIMIT }));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  test('the default limit is 5 s', () => {
    expect(publicHosts.LOAD_TIMEOUT_MS).toBe(5000);
    expect(publicHosts.RETRY_MS).toBe(5000);
  });

  test('FIRST load: ready() settles within the limit, the list is empty, and it is logged', async () => {
    db.answers.push(deferred().promise);
    const t0 = process.hrtime.bigint();
    const r = publicHosts.ready();
    expect(await stateAfter(r, LIMIT - 30)).toBe('pending');          // not before the limit
    expect(await stateAfter(r, 1000)).toBe('settled');
    expect(Number(process.hrtime.bigint() - t0) / 1e6).toBeLessThan(LIMIT + 500);
    expect(publicHosts.isReady()).toBe(true);
    expect(publicHosts.list()).toEqual([]);
    expect(errSpy.mock.calls.map((c) => c[0])).toEqual([`[publicHosts] refresh did not answer in ${LIMIT} ms — keeping the last rows, retrying in 5 s`]);
  });

  test('after it, nothing waits again; the retry starts 5 s later — not before — and can succeed', async () => {
    db.answers.push(deferred().promise);
    await publicHosts.ready();
    expect(db.calls).toHaveLength(1);
    // a second caller: ready at once, and no new load inside the retry window
    expect(publicHosts.isReady()).toBe(true);
    expect(await stateAfter(publicHosts.ready(), 20)).toBe('settled');
    now += 4999;
    publicHosts.list();
    expect(db.calls).toHaveLength(1);
    now += 1;
    db.answers.push(ROWS);
    publicHosts.list();                                // the stuck attempt no longer blocks a refresh
    expect(db.calls).toHaveLength(2);
    expect(publicHosts.isReady()).toBe(true);          // and nobody waits for the retry
    await settle();
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);
  });

  test('a REFRESH that never answers keeps the last good rows and stops blocking later refreshes', async () => {
    db.answers.push(ROWS);
    await publicHosts.prime();
    now += publicHosts.TTL_MS;
    db.answers.push(deferred().promise);
    publicHosts.list();
    await wait(LIMIT + 40);
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);
    expect(db.calls).toHaveLength(2);
    now += 5000;
    db.answers.push([ROWS[0]]);
    publicHosts.list();
    await settle();
    expect(db.calls).toHaveLength(3);
    expect(publicHosts.list()).toEqual(['4lsg.com']);
  });

  test('a late answer from the abandoned attempt does not clear a newer attempt in flight', async () => {
    const stuck = deferred();
    db.answers.push(stuck.promise);
    await publicHosts.ready();                         // attempt 1 timed out
    now += 5000;
    const second = deferred();
    db.answers.push(second.promise);
    publicHosts.list();                                // attempt 2 is out
    expect(db.calls).toHaveLength(2);
    stuck.reject(new Error('late failure'));           // attempt 1 answers at last
    await settle();
    publicHosts.invalidate();
    publicHosts.list();                                // attempt 2 still holds the slot: no third query
    expect(db.calls).toHaveLength(2);
    second.resolve([ROWS]);
    await settle();
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);
    // the late failure was not logged a second time, and moved no clock
    expect(errSpy.mock.calls.map((c) => c.join(' ')).filter((m) => /late failure/.test(m))).toEqual([]);
  });

  test('a late GOOD answer is installed when no newer load has landed', async () => {
    const stuck = deferred();
    db.answers.push(stuck.promise);
    await publicHosts.ready();
    expect(publicHosts.list()).toEqual([]);
    stuck.resolve([ROWS]);
    await settle();
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'go.4lsg.com']);
    expect(db.calls).toHaveLength(1);
  });

  test('…but never over the rows of a newer load that already landed', async () => {
    const stuck = deferred();
    db.answers.push(stuck.promise);
    await publicHosts.ready();
    now += 5000;
    db.answers.push([ROWS[0]]);
    publicHosts.list();
    await settle();
    expect(publicHosts.list()).toEqual(['4lsg.com']);
    stuck.resolve([ROWS]);                             // older than what is cached
    await settle();
    expect(publicHosts.list()).toEqual(['4lsg.com']);
  });

  test.each([['answers', ROWS], ['fails', new Error('down')]])('a load that %s in time clears its timer at once — and the timer never holds the process open', async (_n, answer) => {
    const set = jest.spyOn(global, 'setTimeout');
    const clr = jest.spyOn(global, 'clearTimeout');
    db.answers.push(answer);
    await publicHosts.prime();
    const timers = set.mock.results.filter((_r, i) => set.mock.calls[i][1] === LIMIT).map((r) => r.value);
    expect(timers).toHaveLength(1);                    // one timer per attempt
    expect(timers[0].hasRef()).toBe(false);            // unref'd
    expect(clr).toHaveBeenCalledWith(timers[0]);       // cleared when the query settled
    await wait(LIMIT + 40);
    expect(errSpy.mock.calls.map((c) => c[0]).filter((m) => /did not answer/.test(m))).toEqual([]);
  });
});

// hosts-routes S4a: the app rows are read, and kept apart.
describe('app rows (role app) are read apart from the public hosts', () => {
  const MIXED = [
    { id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 2, hostname: 'App.4LSG.com:443', role: 'app', is_primary: 1, redirect_to_primary: 1, brand_id: null },
    { id: 3, hostname: 'www.4lsg.com', role: 'public', is_primary: 0, redirect_to_primary: 1, brand_id: null },
    { id: 4, hostname: 'staff.vmc.example', role: 'app', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
    { id: 5, hostname: 'api.4lsg.com', role: 'api', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 6, hostname: 'blank-role.example', role: '', is_primary: 0, redirect_to_primary: 0, brand_id: null },
  ];

  test('appHosts(): the app rows\' names, normalized, id order', async () => {
    db.answers.push([MIXED[3], ...MIXED.slice(0, 3), ...MIXED.slice(4)]);
    await publicHosts.prime();
    expect(publicHosts.appHosts()).toEqual(['app.4lsg.com', 'staff.vmc.example']);
  });

  test('an app row is NEVER a public host: not in list() / rows(), no primary, no brand, no redirect', async () => {
    db.answers.push(MIXED);
    await publicHosts.prime();
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com']);
    expect(publicHosts.rows().map((r) => r.id)).toEqual([1, 3]);
    expect(publicHosts.primary()).toBe('4lsg.com');
    expect(publicHosts.primaryFor(7)).toBeNull();                 // brand 7 has an app row only
    expect(publicHosts.brandOf('staff.vmc.example')).toBeNull();
    expect(publicHosts.primaryOfGroup('app.4lsg.com')).toBeNull();
    expect(publicHosts.redirectsToPrimary('app.4lsg.com')).toBe(false);   // its row is flagged — and is not a public row
    expect(errSpy).not.toHaveBeenCalled();                        // the app rows' is_primary are not counted as a second primary
  });

  test('a public row is NEVER an app host; a row of any other role is neither', async () => {
    db.answers.push(MIXED);
    await publicHosts.prime();
    const app = publicHosts.appHosts();
    for (const h of ['4lsg.com', 'www.4lsg.com', 'api.4lsg.com', 'blank-role.example']) expect(app).not.toContain(h);
    for (const h of ['api.4lsg.com', 'blank-role.example']) expect(publicHosts.list()).not.toContain(h);
  });

  test('the role is matched as the column\'s collation would: case and trailing spaces ignored', async () => {
    db.answers.push([
      { id: 1, hostname: 'a.example', role: 'PUBLIC', is_primary: 1, redirect_to_primary: 0 },
      { id: 2, hostname: 'b.example', role: 'App ', is_primary: 0, redirect_to_primary: 0 },
      { id: 3, hostname: 'c.example', role: ' app', is_primary: 0, redirect_to_primary: 0 },
      { id: 4, hostname: 'd.example', role: 'apps', is_primary: 0, redirect_to_primary: 0 },
    ]);
    await publicHosts.prime();
    expect(publicHosts.list()).toEqual(['a.example']);
    expect(publicHosts.appHosts()).toEqual(['b.example']);
  });

  test('app rows: a blank name is skipped, a repeated one counted once, the caller gets a copy', async () => {
    db.answers.push([
      { id: 3, hostname: 'app.4lsg.com', role: 'app' }, { id: 1, hostname: '  ', role: 'app' },
      { id: 2, hostname: 'APP.4lsg.com', role: 'app' }, { id: 9, hostname: 'z.example', role: 'app' }, { hostname: 'noid.example', role: 'app' },
    ]);
    await publicHosts.prime();
    expect(publicHosts.appHosts()).toEqual(['noid.example', 'app.4lsg.com', 'z.example']);
    publicHosts.appHosts().push('evil.example');
    expect(publicHosts.appHosts()).toEqual(['noid.example', 'app.4lsg.com', 'z.example']);
  });

  test('a failed refresh keeps the last app rows; a reset empties them; a seed sets them', async () => {
    db.answers.push(MIXED);
    await publicHosts.prime();
    db.answers.push(new Error('blip'));
    await publicHosts.prime();
    expect(publicHosts.appHosts()).toEqual(['app.4lsg.com', 'staff.vmc.example']);
    publicHosts._test({ resetCache: true });
    publicHosts._test({ db: null });
    expect(publicHosts.appHosts()).toEqual([]);
    publicHosts._test({ rows: [{ id: 1, hostname: '4lsg.com', is_primary: 1 }, { id: 2, hostname: 'app.4lsg.com', role: 'app' }] });
    expect(publicHosts.appHosts()).toEqual(['app.4lsg.com']);
    expect(publicHosts.list()).toEqual(['4lsg.com']);              // a seed row without a role is a public row
    publicHosts._test({ rows: [{ id: 1, hostname: '4lsg.com', is_primary: 1 }] });
    expect(publicHosts.appHosts()).toEqual([]);                    // a later load without app rows clears them
  });

  test('appHosts() starts a refresh when the copy is stale, like every other read', async () => {
    db.answers.push(MIXED);
    await publicHosts.prime();
    now += publicHosts.TTL_MS;
    db.answers.push([MIXED[0]]);
    expect(publicHosts.appHosts()).toEqual(['app.4lsg.com', 'staff.vmc.example']);   // the current copy
    await settle();
    expect(db.calls).toHaveLength(2);
    expect(publicHosts.appHosts()).toEqual([]);
  });
});

// hosts-routes S4d: the portal rows are read, and kept apart from both.
describe('portal rows (role portal) are read apart from the public and the app hosts', () => {
  const MIXED = [
    { id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 2, hostname: 'app.4lsg.com', role: 'app', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 3, hostname: 'vmc.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
    { id: 4, hostname: 'Portal.VMC.example:443', role: 'portal', is_primary: 1, redirect_to_primary: 1, brand_id: 7 },
    { id: 5, hostname: 'portal.4lsg.com', role: 'Portal ', is_primary: 1, redirect_to_primary: 1, brand_id: null },   // the firm's own: no brand
    { id: 6, hostname: 'portal.lonely.example', role: 'portal', is_primary: 1, redirect_to_primary: 0, brand_id: '9' },   // a brand with no public host
    { id: 7, hostname: 'api.4lsg.com', role: 'api', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
    { id: 8, hostname: 'portals.example', role: 'portals', is_primary: 0, redirect_to_primary: 0, brand_id: 7 },
  ];
  const load = async (rows = MIXED) => { db.answers.push(rows); await publicHosts.prime(); };

  test('portalHosts(): the portal rows\' names, normalized, id order, a copy; isPortal() matches normalized', async () => {
    await load([MIXED[5], MIXED[4], ...MIXED.slice(0, 4), ...MIXED.slice(6)]);
    expect(publicHosts.portalHosts()).toEqual(['portal.vmc.example', 'portal.4lsg.com', 'portal.lonely.example']);
    publicHosts.portalHosts().push('evil.example');
    expect(publicHosts.portalHosts()).toHaveLength(3);
    for (const h of ['portal.vmc.example', 'HTTPS://PORTAL.vmc.example:8443/portal/x', 'portal.4lsg.com', 'portal.lonely.example']) expect([h, publicHosts.isPortal(h)]).toEqual([h, true]);
    for (const h of ['4lsg.com', 'vmc.example', 'app.4lsg.com', 'api.4lsg.com', 'portals.example', 'evil.example', 'xportal.vmc.example', '', null, undefined]) expect([h, publicHosts.isPortal(h)]).toEqual([h, false]);
  });

  test('a portal row is NEVER a public or an app host: no list, no rows, no primary, no group, no redirect — and it is not counted as a primary', async () => {
    await load();
    expect(publicHosts.list()).toEqual(['4lsg.com', 'vmc.example']);
    expect(publicHosts.rows().map((r) => r.id)).toEqual([1, 3]);
    expect(publicHosts.appHosts()).toEqual(['app.4lsg.com']);
    expect(publicHosts.primary()).toBe('4lsg.com');
    expect(publicHosts.primaryFor(7)).toBe('vmc.example');
    expect(publicHosts.primaryFor(9)).toBeNull();                  // brand 9 has a portal row only
    for (const h of ['portal.vmc.example', 'portal.4lsg.com', 'portal.lonely.example']) {
      expect([h, publicHosts.primaryOfGroup(h)]).toEqual([h, null]);
      expect([h, publicHosts.redirectsToPrimary(h)]).toEqual([h, false]);   // flagged rows — and not public rows
      expect([h, publicHosts.brandOf(h)]).toEqual([h, null]);       // brandOf stays public-only
    }
    expect(errSpy).not.toHaveBeenCalled();
  });

  test('brandOfHost(): the brand of a public OR a portal host; null for the firm\'s, an app row, any other role, an unknown host', async () => {
    await load();
    expect(publicHosts.brandOfHost('vmc.example')).toBe(7);
    expect(publicHosts.brandOfHost('portal.vmc.example')).toBe(7);
    expect(publicHosts.brandOfHost('https://PORTAL.vmc.example:443/x')).toBe(7);
    expect(publicHosts.brandOfHost('portal.lonely.example')).toBe(9);
    for (const h of ['4lsg.com', 'portal.4lsg.com', 'app.4lsg.com', 'api.4lsg.com', 'portals.example', 'nobody.example', '', null, undefined]) expect([h, publicHosts.brandOfHost(h)]).toEqual([h, null]);
  });

  test('a row of any other role is in none of the lists', async () => {
    await load();
    for (const h of ['api.4lsg.com', 'portals.example']) {
      expect(publicHosts.list()).not.toContain(h);
      expect(publicHosts.appHosts()).not.toContain(h);
      expect(publicHosts.portalHosts()).not.toContain(h);
    }
  });

  test('portal rows: a blank name is skipped, a repeated one counted once', async () => {
    await load([{ id: 3, hostname: 'p.example', role: 'portal', brand_id: 7 }, { id: 1, hostname: ' ', role: 'portal' }, { id: 2, hostname: 'P.example', role: 'portal', brand_id: 9 }, { hostname: 'noid.example', role: 'portal' }]);
    expect(publicHosts.portalHosts()).toEqual(['noid.example', 'p.example']);
    expect(publicHosts.brandOfHost('p.example')).toBe(7);          // the first one seen stands
  });

  test('a failed refresh keeps the last portal rows; a reset empties them; a seed sets them; a later load without them clears them', async () => {
    await load();
    db.answers.push(new Error('blip'));
    await publicHosts.prime();
    expect(publicHosts.portalHosts()).toEqual(['portal.vmc.example', 'portal.4lsg.com', 'portal.lonely.example']);
    expect(publicHosts.brandOfHost('portal.vmc.example')).toBe(7);
    publicHosts._test({ resetCache: true });
    publicHosts._test({ db: null });
    expect(publicHosts.portalHosts()).toEqual([]);
    expect(publicHosts.isPortal('portal.vmc.example')).toBe(false);
    publicHosts._test({ rows: [{ id: 1, hostname: '4lsg.com', is_primary: 1 }, { id: 2, hostname: 'portal.vmc.example', role: 'portal', brand_id: 7 }] });
    expect(publicHosts.portalHosts()).toEqual(['portal.vmc.example']);
    expect(publicHosts.list()).toEqual(['4lsg.com']);
    publicHosts._test({ rows: [{ id: 1, hostname: '4lsg.com', is_primary: 1 }] });
    expect(publicHosts.portalHosts()).toEqual([]);
  });

  test.each([
    ['portalHosts', () => publicHosts.portalHosts()],
    ['isPortal', () => publicHosts.isPortal('portal.vmc.example')],
    ['brandOfHost', () => publicHosts.brandOfHost('portal.vmc.example')],
  ])('%s() starts a refresh when the copy is stale, like every other read', async (_n, read) => {
    await load();
    now += publicHosts.TTL_MS;
    db.answers.push([MIXED[0]]);
    read();
    await settle();
    expect(db.calls).toHaveLength(2);
    expect(publicHosts.portalHosts()).toEqual([]);
  });
});

describe('the test seam', () => {
  test('rows seeds a finished, fresh load: no query, ready, shaped like a real one', () => {
    publicHosts._test({ resetCache: true, rows: [ROWS[1], ROWS[0]] });
    expect(publicHosts.isReady()).toBe(true);
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com']);
    expect(db.calls).toHaveLength(0);
  });

  test('a load that was out when the cache was reset writes nothing afterwards', async () => {
    const d = deferred();
    db.answers.push(d.promise);
    publicHosts.list();
    publicHosts._test({ resetCache: true, rows: [ROWS[0]] });
    d.resolve([ROWS]);
    await settle();
    expect(publicHosts.list()).toEqual(['4lsg.com']);
  });
});

// hosts-routes S3c: hosts.brand_id groups the hosts — the firm's (NULL) and
// each brand's — with one primary per group.
describe('brand groups', () => {
  const B = [
    { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 2, hostname: 'www.4lsg.com', is_primary: 0, redirect_to_primary: 1, brand_id: null },
    { id: 3, hostname: 'www.vmc.example', is_primary: 0, redirect_to_primary: 1, brand_id: 7 },
    { id: 4, hostname: 'vmc.example', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
    { id: 5, hostname: 'other.example', is_primary: 0, redirect_to_primary: 1, brand_id: '9' },   // a brand with no primary marked, and alone
    { id: 6, hostname: 'second.other.example', is_primary: 0, redirect_to_primary: 1, brand_id: 9 },
  ];
  const load = async (rows = B) => { db.answers.push(rows); await publicHosts.prime(); };

  test('list(): every active public host, the firm\'s first — a brand\'s primary never leads', async () => {
    await load([B[3], B[2], B[1], B[0]]);
    expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'vmc.example', 'www.vmc.example']);
    expect(publicHosts.primary()).toBe('4lsg.com');
    expect(errSpy).not.toHaveBeenCalled();           // one primary in each group
  });

  test('primary() is the FIRM\'s; with only brand hosts there is none', async () => {
    await load([B[2], B[3]]);
    expect(publicHosts.list()).toEqual(['vmc.example', 'www.vmc.example']);
    expect(publicHosts.primary()).toBeNull();
  });

  test('primaryFor(brand): that brand\'s primary; the lowest id when none is marked; null for the firm, an unknown brand, or junk', async () => {
    await load();
    expect(publicHosts.primaryFor(7)).toBe('vmc.example');
    expect(publicHosts.primaryFor('7')).toBe('vmc.example');
    expect(publicHosts.primaryFor(9)).toBe('other.example');
    for (const v of [null, undefined, '', 0, -7, 8, 'vmc', NaN, 7.5, {}, true, '0x7', '7e0', [7], ' 7', '7 ', Infinity]) expect([v, publicHosts.primaryFor(v)]).toEqual([v, null]);
  });

  test('a brand id is a whole number or a string of digits — nothing Number() would merely coerce', async () => {
    await load([B[0], { id: 9, hostname: 'one.example', is_primary: 1, redirect_to_primary: 0, brand_id: 1 }]);
    expect([publicHosts.primaryFor(1), publicHosts.primaryFor('1')]).toEqual(['one.example', 'one.example']);
    for (const v of [true, '0x1', '1e0', [1], ' 1', '1.0', '+1']) expect([v, publicHosts.primaryFor(v)]).toEqual([v, null]);
    // the same rule shapes a row: a row whose brand_id is such a value is the firm's
    await load([B[0], { id: 9, hostname: 'one.example', is_primary: 0, redirect_to_primary: 1, brand_id: true }]);
    expect(publicHosts.brandOf('one.example')).toBeNull();
  });

  test('brandOf(host): the brand id, matched normalized; null for a firm host and for a host that is not public', async () => {
    await load();
    expect(publicHosts.brandOf('vmc.example')).toBe(7);
    expect(publicHosts.brandOf('HTTPS://WWW.VMC.example:443/m/x')).toBe(7);
    expect(publicHosts.brandOf('other.example')).toBe(9);
    for (const h of ['4lsg.com', 'www.4lsg.com', 'app.4lsg.com', '', null, undefined]) expect([h, publicHosts.brandOf(h)]).toEqual([h, null]);
  });

  test('primaryOfGroup(host): its own group\'s primary; null for a host that is not public', async () => {
    await load();
    expect(['4lsg.com', 'www.4lsg.com', 'vmc.example', 'www.vmc.example', 'second.other.example', 'app.4lsg.com', ''].map((h) => publicHosts.primaryOfGroup(h)))
      .toEqual(['4lsg.com', '4lsg.com', 'vmc.example', 'vmc.example', 'other.example', null, null]);
  });

  test('redirectsToPrimary is judged inside the group: a brand\'s primary does not redirect, its flagged sibling does', async () => {
    await load();
    expect(['4lsg.com', 'www.4lsg.com', 'vmc.example', 'www.vmc.example', 'other.example', 'second.other.example'].map((h) => publicHosts.redirectsToPrimary(h)))
      .toEqual([false, true, false, true, false, true]);
  });

  test('a brand id that is not a positive integer is the firm\'s group', async () => {
    await load([{ id: 1, hostname: 'a.example', is_primary: 1, redirect_to_primary: 0, brand_id: 0 }, { id: 2, hostname: 'b.example', is_primary: 0, redirect_to_primary: 1, brand_id: 'x' },
      { id: 3, hostname: 'c.example', is_primary: 0, redirect_to_primary: 1, brand_id: 7.5 }, { id: 4, hostname: 'd.example', is_primary: 0, redirect_to_primary: 0, brand_id: -2 }]);
    expect(publicHosts.rows().map((r) => r.brand_id)).toEqual([null, null, null, null]);
    expect(publicHosts.primaryOfGroup('c.example')).toBe('a.example');
    expect(publicHosts.primary()).toBe('a.example');
    expect(publicHosts.redirectsToPrimary('b.example')).toBe(true);
  });

  test('one primary per group is checked per group, and logged per group', async () => {
    await load([B[0], B[3], { ...B[2], is_primary: 1 }, B[4]]);
    expect(errSpy.mock.calls.map((c) => c[0])).toEqual([
      '[publicHosts] 2 active public hosts of brand 7 are marked primary (expected 1) — using www.vmc.example',
      '[publicHosts] 0 active public hosts of brand 9 are marked primary (expected 1) — using other.example',
    ]);
  });

  describe('firmConfig.publicUrlFor(brand)', () => {
    const saved = process.env.APP_URL;
    beforeEach(() => { process.env.APP_URL = 'https://app.example.test/'; firmConfig._test({ db: null, resetCache: true }); });
    afterAll(() => { if (saved === undefined) delete process.env.APP_URL; else process.env.APP_URL = saved; });

    test('the brand\'s primary host; the firm\'s publicUrl() for no brand, an unknown one, or one with no host', async () => {
      await load();
      expect(firmConfig.publicUrlFor(7)).toBe('https://vmc.example');
      for (const v of [null, undefined, 8, 'x', 0]) expect([v, firmConfig.publicUrlFor(v)]).toEqual([v, 'https://4lsg.com']);
      expect(firmConfig.publicUrl()).toBe('https://4lsg.com');
    });

    test('never null: with no public host at all it is app_url, like publicUrl()', async () => {
      await load([]);
      expect(firmConfig.publicUrlFor(7)).toBe('https://app.example.test');
    });

    test('a reader that throws still gives the firm\'s', async () => {
      await load();
      jest.spyOn(publicHosts, 'primaryFor').mockImplementation(() => { throw new Error('boom'); });
      expect(firmConfig.publicUrlFor(7)).toBe('https://4lsg.com');
    });
  });
});

describe('firmConfig.publicUrl() mints on the primary public host', () => {
  const saved = process.env.APP_URL;
  beforeEach(() => { process.env.APP_URL = 'https://app.example.test/'; firmConfig._test({ db: null, resetCache: true }); });
  afterAll(() => { if (saved === undefined) delete process.env.APP_URL; else process.env.APP_URL = saved; });

  test('https://<primary>; app_url (no trailing slash) when no public host is known', async () => {
    db.answers.push(ROWS);
    await publicHosts.prime();
    expect(firmConfig.publicUrl()).toBe('https://4lsg.com');
    db.answers.push([]);
    await publicHosts.prime();
    expect(firmConfig.publicUrl()).toBe('https://app.example.test');
  });

  test('firmConfig no longer knows a landing_hosts key', () => {
    expect(Object.keys(firmConfig.REGISTRY)).not.toContain('landing_hosts');
    expect(Object.keys(firmConfig.REGISTRY)).toContain('landing_redirect');
    expect(() => firmConfig.cfg('landing_hosts')).toThrow(/unknown key/);
  });
});
