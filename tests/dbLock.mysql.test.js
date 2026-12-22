// tests/dbLock.mysql.test.js
//
/**
 * lib/dbLock.js on REAL MySQL (Tenancy T5): the lock-name expression is what
 * lockName() says it is, the 64-character rule holds where MySQL enforces it,
 * and the names really are per database.
 *
 * ── GATED ON YC_T5_LOCK_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────
 *   YC_T5_LOCK_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_t5_lock_test \
 *     npx jest tests/dbLock.mysql.test.js --runInBand
 * A scratch server only. The URL is judged ONCE, at module scope, by
 * tests/helpers/twinUrl.js checkTwinUrl() — an explicit port that is not 3306
 * (on a dev machine 3306 is the Cloud SQL Auth Proxy, i.e. production), no
 * socket path, a database matching /^[a-z0-9_]+_test$/ — and with any check
 * failing the whole suite is SKIPPED: no hook runs, no connection is opened.
 * (Before the T5 review the checks threw inside beforeAll, and afterAll —
 * which jest runs after a failed beforeAll — then connected and dropped.)
 * Databases: the URL's (yc_t5_lock_test), yc_t5_lock_b_test and one
 * 64-character name ending in _test; each is CREATED by the suite or, if it
 * already exists, used as it is. afterAll drops only the ones this run
 * created. It creates no table.
 *
 * Proves: the expression at 64/65 characters; a hashed name never equal to a
 * plain one; two schemas → two names; GET then RELEASE on one connection
 * answer 1/1; a second connection cannot take the same name and CAN take the
 * other schema's; the three literal expressions equal the pre-T5 CONCATs on a
 * schema that fits, and GET_LOCK on a pre-T5 over-long name is refused where
 * the new one is taken; no default schema → NULL name, GET_LOCK refuses;
 * acquire/release take the per-database name and no bare one (Tenancy T5b),
 * two databases hold one base at once through acquire(); and what MySQL does
 * with letter case in lock names.
 */
'use strict';

const mysql = require('mysql2/promise');
const dbLock = require('../lib/dbLock');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_T5_LOCK_MYSQL_URL);
if (!TWIN.ok && process.env.YC_T5_LOCK_MYSQL_URL) {
  console.warn(`[dbLock.mysql] YC_T5_LOCK_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const ER_DB_CREATE_EXISTS = 1007;

const ER_USER_LOCK_WRONG_NAME = 3057;      // "Incorrect user-level lock name" (a NULL name)
const ER_USER_LOCK_OVERLONG_NAME = 4163;   // "User-level lock name ... should not exceed 64 characters"
const LONG_DB = `yc_t5_${'x'.repeat(64 - 'yc_t5_'.length - '_test'.length)}_test`;

d('lib/dbLock on real MySQL', () => {
  const dbA = TWIN.ok ? TWIN.config.database : null;
  const DB_B = 'yc_t5_lock_b_test';
  const created = [];          // what THIS run created — the only names afterAll drops
  const conns = [];
  const open = async (database) => {
    if (!TWIN.ok) throw new Error('dbLock.mysql: no vetted URL — refusing to connect');
    const { host, port, user, password } = TWIN.config;
    const c = await mysql.createConnection({ host, port, user, password, database: database || undefined, timezone: 'Z' });
    conns.push(c);
    return c;
  };
  const one = async (c, sql, p) => (await c.query(sql, p))[0][0];

  beforeAll(async () => {
    expect(LONG_DB).toHaveLength(64);
    const root = await open(null);
    for (const name of [dbA, DB_B, LONG_DB]) {
      try {
        await root.query(`CREATE DATABASE \`${name}\``);
        created.push(name);
      } catch (err) {
        if (err.errno !== ER_DB_CREATE_EXISTS) throw err;   // left by an earlier run: used as it is, never dropped
      }
    }
  });
  afterAll(async () => {
    try {
      if (created.length) {
        const root = await open(null);
        for (const name of created) await root.query(`DROP DATABASE IF EXISTS \`${name}\``);
      }
    } finally {
      for (const c of conns) await c.end().catch(() => {});
    }
  });

  test('the SQL name equals lockName() — plain at 64 characters, hashed at 65 and beyond', async () => {
    const a = await open(dbA);
    const fit = 64 - 1 - dbA.length;
    for (const len of [1, fit - 1, fit, fit + 1, fit + 2, 64, 120]) {
      const base = 'Ab'.repeat(len).slice(0, len);      // mixed case: the hash input is taken verbatim
      const { n, l } = await one(a, `SELECT ${dbLock.NAME_SQL} AS n, CHAR_LENGTH(${dbLock.NAME_SQL}) AS l`, [...dbLock.nameParams(base), ...dbLock.nameParams(base)]);
      expect(n).toBe(dbLock.lockName(base, dbA));
      expect(Number(l)).toBeLessThanOrEqual(64);
      if (len <= fit) expect(n).toBe(`${base}:${dbA}`);
      else expect(n.startsWith('#')).toBe(true);
    }
    // MySQL takes a 64-character name and refuses a 65-character one; ours are never 65.
    const at64 = 'b'.repeat(fit);
    await expect(one(a, `SELECT GET_LOCK(${dbLock.NAME_SQL}, 0) AS g`, dbLock.nameParams(at64))).resolves.toEqual({ g: 1 });
    await one(a, dbLock.RELEASE_SQL, dbLock.nameParams(at64));
    await expect(a.query("SELECT GET_LOCK(?, 0)", ['c'.repeat(65)])).rejects.toMatchObject({ errno: ER_USER_LOCK_OVERLONG_NAME });
  });

  test('a hashed name never equals a plain one, and a hash covers the schema', async () => {
    const a = await open(dbA);
    const b = await open(DB_B);
    const long = 'z'.repeat(80);
    const [ha, hb] = [await one(a, `SELECT ${dbLock.NAME_SQL} AS n`, dbLock.nameParams(long)), await one(b, `SELECT ${dbLock.NAME_SQL} AS n`, dbLock.nameParams(long))];
    expect(ha.n).toMatch(/^#[0-9a-f]{63}$/);
    expect(ha.n).not.toBe(hb.n);
    expect(dbLock.lockName('book:9', dbA)).not.toMatch(/^#/);
  });

  test('two schemas → two names; one name is one lock across connections; GET then RELEASE answer 1/1', async () => {
    const a1 = await open(dbA);
    const a2 = await open(dbA);
    const b1 = await open(DB_B);
    const P = dbLock.nameParams('book:9');
    const get = (c) => one(c, `${dbLock.getLockSql('got')}`, [...P, 0]);
    expect(await get(a1)).toEqual({ got: 1 });
    expect(await get(a2)).toEqual({ got: 0 });                         // same schema, same name: refused
    expect(await get(b1)).toEqual({ got: 1 });                         // the other schema's name: taken
    const { holder } = await one(a2, `SELECT IS_USED_LOCK(${dbLock.NAME_SQL}) AS holder`, P);
    const { me } = await one(a1, 'SELECT CONNECTION_ID() AS me');
    expect(Number(holder)).toBe(Number(me));
    expect(Object.values(await one(a1, dbLock.RELEASE_SQL, P))).toEqual([1]);
    expect(Object.values(await one(b1, dbLock.RELEASE_SQL, P))).toEqual([1]);
    expect(await get(a2)).toEqual({ got: 1 });
    expect(Object.values(await one(a2, dbLock.RELEASE_SQL, P))).toEqual([1]);
  });

  test.each([
    ['mailbox_ingest', "CONCAT('mailbox_ingest:', DATABASE())"],
    ['sms_consent_sync', "CONCAT('sms_consent_sync:', DATABASE())"],
    ['phone_outbound_sync', "CONCAT('phone_outbound_sync:', DATABASE())"],
  ])('%s: the literal expression is byte-identical to the pre-T5 one where that fit; past 64 the old one is refused and the new one taken', async (base, old) => {
    const a = await open(dbA);
    const r = await one(a, `SELECT ${dbLock.literalExpr(base)} AS n, ${old} AS o, BINARY ${dbLock.literalExpr(base)} = BINARY ${old} AS same`);
    expect(r.n).toBe(r.o);
    expect(Number(r.same)).toBe(1);
    expect(r.n).toBe(`${base}:${dbA}`);
    const l = await open(LONG_DB);
    await expect(l.query(`SELECT GET_LOCK(${old}, 0)`)).rejects.toMatchObject({ errno: ER_USER_LOCK_OVERLONG_NAME });
    const { g, n } = await one(l, `SELECT GET_LOCK(${dbLock.literalExpr(base)}, 0) AS g, ${dbLock.literalExpr(base)} AS n`);
    expect(Number(g)).toBe(1);
    expect(n).toBe(dbLock.lockName(base, LONG_DB));
    await l.query(`SELECT RELEASE_LOCK(${dbLock.literalExpr(base)})`);
  });

  test('no default schema → the name is NULL and GET_LOCK refuses (fails closed)', async () => {
    const none = await open(null);
    expect(await one(none, `SELECT ${dbLock.NAME_SQL} AS n`, dbLock.nameParams('book:9'))).toEqual({ n: null });
    await expect(none.query(dbLock.getLockSql('got'), [...dbLock.nameParams('book:9'), 0])).rejects.toMatchObject({ errno: ER_USER_LOCK_WRONG_NAME });
  });

  test('acquire / release on real connections: ONE name, the per-database one — the bare name is never taken, never needed, never released', async () => {
    const a = await open(dbA);
    const other = await open(dbA);
    const BASE = 'pipeline_case_C1';
    const P = dbLock.nameParams(BASE);
    // Another session on the server holds the BARE name (before T5 another
    // tenant's database would have): it must not block the per-database lock.
    expect(await one(other, 'SELECT GET_LOCK(?, 0) AS g', [BASE])).toEqual({ g: 1 });
    const { them } = await one(other, 'SELECT CONNECTION_ID() AS them');

    const lock = await dbLock.acquire(a, BASE, 0, { alias: 'lockAcquired' });
    expect([lock.granted, Number(lock.value), lock.held]).toEqual([true, 1, ['suffixed']]);
    const { me } = await one(a, 'SELECT CONNECTION_ID() AS me');
    const used = await one(other, `SELECT IS_USED_LOCK(${dbLock.NAME_SQL}) AS s, IS_USED_LOCK(?) AS b`, [...P, BASE]);
    expect([Number(used.s), Number(used.b)]).toEqual([Number(me), Number(them)]);   // ours is the suffixed one only

    // The same database, another connection: refused, holding nothing.
    const second = await open(dbA);
    const refused = await dbLock.acquire(second, BASE, 0, { alias: 'lockAcquired' });
    expect([refused.granted, Number(refused.value), refused.held]).toEqual([false, 0, []]);
    await dbLock.release(second, refused);                                          // sends nothing

    await dbLock.release(a, lock);
    const free = await one(other, `SELECT IS_FREE_LOCK(${dbLock.NAME_SQL}) AS s, IS_USED_LOCK(?) AS b`, [...P, BASE]);
    expect([Number(free.s), Number(free.b)]).toEqual([1, Number(them)]);           // released; the bare name untouched
    expect(Object.values(await one(other, 'SELECT RELEASE_LOCK(?)', [BASE]))).toEqual([1]);
  });

  // The point of the suffix (Tenancy T5), through acquire() itself: two
  // tenants' databases on ONE server take the same base name at the same time.
  test('two connections on DIFFERENT databases of the same server hold the same base at once; each release answers 1', async () => {
    const a = await open(dbA);
    const b = await open(DB_B);
    const watcher = await open(null);
    const BASE = 'book:9';
    const la = await dbLock.acquire(a, BASE, 0, { alias: 'lockAcquired' });
    const lb = await dbLock.acquire(b, BASE, 0, { alias: 'lockAcquired' });
    expect([la.granted, lb.granted]).toEqual([true, true]);
    const ids = [(await one(a, 'SELECT CONNECTION_ID() AS id')).id, (await one(b, 'SELECT CONNECTION_ID() AS id')).id].map(Number);
    const held = await one(watcher, 'SELECT IS_USED_LOCK(?) AS a, IS_USED_LOCK(?) AS b, IS_USED_LOCK(?) AS bare',
      [dbLock.lockName(BASE, dbA), dbLock.lockName(BASE, DB_B), BASE]);
    expect([Number(held.a), Number(held.b), held.bare]).toEqual([ids[0], ids[1], null]);   // two holders, two names, no bare one
    await dbLock.release(a, la);
    const mid = await one(watcher, 'SELECT IS_FREE_LOCK(?) AS a, IS_USED_LOCK(?) AS b', [dbLock.lockName(BASE, dbA), dbLock.lockName(BASE, DB_B)]);
    expect([Number(mid.a), Number(mid.b)]).toEqual([1, ids[1]]);                           // A's release did not touch B's
    await dbLock.release(b, lb);
  });

  // T5b: a GET_LOCK the server REFUSES with an error (no default schema) is a
  // thrown GET — acquire marks it; nothing is held.
  test('acquire on a connection with no default schema throws, flagged dbLockMayBeHeld', async () => {
    const none = await open(null);
    const err = await dbLock.acquire(none, 'book:9', 0).catch((e) => e);
    expect([err.errno, err.dbLockMayBeHeld]).toEqual([ER_USER_LOCK_WRONG_NAME, true]);
  });

  test('letter case in lock names (recorded for the T5 report)', async () => {
    const a = await open(dbA);
    const b = await open(dbA);
    expect(await one(a, "SELECT GET_LOCK('T5_Case_Probe', 0) AS g")).toEqual({ g: 1 });
    const { g } = await one(b, "SELECT GET_LOCK('t5_case_probe', 0) AS g");
    // MySQL 8 folds user-lock names to lower case: names differing only in case are ONE lock.
    expect(Number(g)).toBe(0);
    await a.query("SELECT RELEASE_LOCK('T5_Case_Probe')");
  });
});
