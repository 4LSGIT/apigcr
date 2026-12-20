// tests/dbLock.test.js
//
/**
 * lib/dbLock.js (Tenancy T5) — the per-database lock name and the take/release
 * mechanics, in JS. The SQL expression is pinned to lockName() on a real
 * engine by the gated twin tests/dbLock.mysql.test.js.
 *
 *   npx jest tests/dbLock.test.js
 */
'use strict';

const crypto = require('crypto');
const dbLock = require('../lib/dbLock');
const { lockWorld, lockSteps } = require('./helpers/lockSessions');

const hashOf = (full) => '#' + crypto.createHash('sha256').update(full, 'utf8').digest('hex').slice(0, 63);
const schemaOf = (n) => 's'.repeat(n);

describe('the expression', () => {
  test('NAME_SQL, byte for byte: base:schema while it fits in 64, else # + 63 hex of SHA-256 over the whole name', () => {
    const full = "CONCAT(?, ':', DATABASE())";
    expect(dbLock.NAME_SQL).toBe(`IF(CHAR_LENGTH(${full}) <= 64, ${full}, CONCAT('#', LEFT(SHA2(${full}, 256), 63)))`);
    expect(dbLock.getLockSql('got')).toBe(`SELECT GET_LOCK(${dbLock.NAME_SQL}, ?) AS got`);
    expect(dbLock.RELEASE_SQL).toBe(`SELECT RELEASE_LOCK(${dbLock.NAME_SQL})`);
    expect(dbLock.nameParams('Book:9_X')).toEqual(['Book:9_X', 'Book:9_X', 'Book:9_X']);   // bound three times, verbatim
  });

  test('literalExpr inlines a constant base into the same expression', () => {
    expect(dbLock.literalExpr('mailbox_ingest')).toBe(dbLock.NAME_SQL.split('?').join("'mailbox_ingest'"));
    for (const bad of ["a'b", 'a b', 'a\\b', 'a)b', '']) expect(() => dbLock.literalExpr(bad)).toThrow(TypeError);
  });

  test.each([
    ['an empty base', ''], ['a non-string', 42], ['undefined', undefined], ['a NUL', 'a\0b'], ["a '#' prefix", '#abc'],
  ])('refuses %s', (_what, base) => {
    expect(() => dbLock.nameParams(base)).toThrow(TypeError);
    expect(() => dbLock.lockName(base, 'yc_app')).toThrow(TypeError);
  });

  test('a bad column alias is refused', () => {
    expect(() => dbLock.getLockSql('got; DROP')).toThrow(TypeError);
  });
});

describe('lockName — the length rule, in JS', () => {
  test('64 characters: plain; 65: hashed, and the hash is 64 characters too', () => {
    const at64 = dbLock.lockName('b'.repeat(64 - 1 - 10), schemaOf(10));
    expect(at64).toBe(`${'b'.repeat(53)}:${schemaOf(10)}`);
    expect(at64).toHaveLength(64);
    const full65 = `${'b'.repeat(54)}:${schemaOf(10)}`;
    const at65 = dbLock.lockName('b'.repeat(54), schemaOf(10));
    expect(at65).toBe(hashOf(full65));
    expect(at65).toHaveLength(64);
    expect(at65.startsWith('#')).toBe(true);
  });

  test('a 64-character schema is hashed with any base, and the schema is in the hashed input', () => {
    const a = dbLock.lockName('field_defs_reconcile', 'a'.repeat(64));
    const b = dbLock.lockName('field_defs_reconcile', 'b'.repeat(64));
    expect(a).toBe(hashOf(`field_defs_reconcile:${'a'.repeat(64)}`));
    expect(a).not.toBe(b);
  });

  test('two schemas → two names; the same schema → the same name', () => {
    expect(dbLock.lockName('book:9', 'yc_a')).not.toBe(dbLock.lockName('book:9', 'yc_b'));
    expect(dbLock.lockName('book:9', 'yc_a')).toBe(dbLock.lockName('book:9', 'yc_a'));
    expect(dbLock.lockName('book:9', 'yc_a')).toBe('book:9:yc_a');
  });

  test('a hashed name never equals a plain one: plain names cannot start with #', () => {
    const hashed = dbLock.lockName('x'.repeat(70), 'yc_app');
    expect(hashed[0]).toBe('#');
    expect(() => dbLock.lockName(hashed.slice(0, 60), 'y')).toThrow(TypeError);
  });

  test('length counts characters, as CHAR_LENGTH does, not bytes', () => {
    const base = 'é'.repeat(50);                 // 100 bytes, 50 characters
    expect(dbLock.lockName(base, schemaOf(13))).toBe(`${base}:${schemaOf(13)}`);
  });

  test('no schema → refused (the SQL is NULL there and GET_LOCK fails closed)', () => {
    expect(() => dbLock.lockName('book:9', null)).toThrow(TypeError);
    expect(() => dbLock.lockName('book:9', '')).toThrow(TypeError);
  });

  test.each([
    ['mailbox_ingest', "CONCAT('mailbox_ingest:', DATABASE())"],
    ['sms_consent_sync', "CONCAT('sms_consent_sync:', DATABASE())"],
    ['phone_outbound_sync', "CONCAT('phone_outbound_sync:', DATABASE())"],
  ])('%s: byte-identical to the pre-T5 %s for EVERY schema that fit in 64; only the over-long ones change (an error then, a hash now)', (base) => {
    const prefix = `${base}:`;
    for (let n = 1; n <= 64; n++) {
      const schema = schemaOf(n);
      const old = prefix + schema;
      if (old.length <= 64) expect(dbLock.lockName(base, schema)).toBe(old);
      else expect(dbLock.lockName(base, schema)).toBe(hashOf(old));
    }
  });
});

describe('acquire / release on one connection', () => {
  const conn = (w) => w.connection('c#1');

  test('single take: one GET, one RELEASE, the per-database name', async () => {
    const w = lockWorld();
    const c = conn(w);
    const lock = await dbLock.acquire(c, 'field_defs_reconcile', 0);
    expect([lock.granted, lock.value, lock.held]).toEqual([true, 1, ['suffixed']]);
    expect(w.held()).toEqual({ 'field_defs_reconcile:yc_app': 'c#1' });
    await dbLock.release(c, lock);
    expect(lockSteps(w.log)).toEqual([
      ['c#1', 'GET', 'suffixed', 'field_defs_reconcile'], ['c#1', 'RELEASE', 'suffixed', 'field_defs_reconcile'],
    ]);
    expect(w.held()).toEqual({});
    expect(w.log[0][2]).toEqual(['field_defs_reconcile', 'field_defs_reconcile', 'field_defs_reconcile', 0]);
  });

  test('double take: suffixed then bare; released bare then suffixed', async () => {
    const w = lockWorld();
    const c = conn(w);
    const lock = await dbLock.acquire(c, 'book:9', 10, { alias: 'lockAcquired', alsoBare: true });
    expect(lock.granted).toBe(true);
    expect(w.held()).toEqual({ 'book:9:yc_app': 'c#1', 'book:9': 'c#1' });
    await dbLock.release(c, lock);
    expect(lockSteps(w.log)).toEqual([
      ['c#1', 'GET', 'suffixed', 'book:9'], ['c#1', 'GET', 'bare', 'book:9'],
      ['c#1', 'RELEASE', 'bare', 'book:9'], ['c#1', 'RELEASE', 'suffixed', 'book:9'],
    ]);
    expect(w.log[1][2]).toEqual(['book:9', 10]);
    expect(w.held()).toEqual({});
    await dbLock.release(c, lock);                // a second release is a no-op
    expect(w.log).toHaveLength(4);
  });

  test('the suffixed name refused → nothing held, the bare name never asked', async () => {
    const w = lockWorld();
    w.holdElsewhere('book:9:yc_app');
    const lock = await dbLock.acquire(conn(w), 'book:9', 10, { alsoBare: true });
    expect([lock.granted, lock.value, lock.held]).toEqual([false, 0, []]);
    expect(w.log).toHaveLength(1);
  });

  test('the bare name refused → the suffixed one released at once; the answer is the bare one', async () => {
    const w = lockWorld();
    w.holdElsewhere('book:9');
    const lock = await dbLock.acquire(conn(w), 'book:9', 10, { alsoBare: true });
    expect([lock.granted, lock.value, lock.held]).toEqual([false, 0, []]);
    expect(lockSteps(w.log).map(([, k, f]) => `${k} ${f}`)).toEqual(['GET suffixed', 'GET bare', 'RELEASE suffixed']);
    expect(w.held()).toEqual({ 'book:9': 'elsewhere' });
  });

  test.each([[0], [null], [undefined], ['2']])('GET_LOCK answering %p is not granted', async (v) => {
    const c = { query: jest.fn(async () => [[{ got: v }]]) };
    const lock = await dbLock.acquire(c, 'b', 0);
    expect(lock.granted).toBe(false);
    expect(lock.held).toEqual([]);
  });

  test('a bare GET that throws releases the suffixed one and rethrows', async () => {
    const calls = [];
    const c = { query: jest.fn(async (sql) => {
      calls.push(sql);
      if (sql.startsWith('SELECT GET_LOCK(?, ?)')) throw new Error('bare boom');
      return [[{ got: 1 }]];
    }) };
    await expect(dbLock.acquire(c, 'b', 0, { alsoBare: true })).rejects.toThrow('bare boom');
    expect(calls[2]).toBe(dbLock.RELEASE_SQL);
  });

  test('a refused bare name whose suffixed release fails → the error carries dbLockMayBeHeld', async () => {
    const c = { query: jest.fn(async (sql) => {
      if (sql === dbLock.RELEASE_SQL) throw new Error('release boom');
      if (sql.startsWith('SELECT GET_LOCK(?, ?)')) return [[{ got: 0 }]];
      return [[{ got: 1 }]];
    }) };
    const err = await dbLock.acquire(c, 'b', 0, { alsoBare: true }).catch((e) => e);
    expect(err.message).toBe('release boom');
    expect(err.dbLockMayBeHeld).toBe(true);
  });

  test('release attempts both names even when the first fails, then throws the first error', async () => {
    const calls = [];
    const c = { query: jest.fn(async (sql) => {
      calls.push(sql);
      if (sql === 'SELECT RELEASE_LOCK(?)') throw new Error('first');
      if (sql === dbLock.RELEASE_SQL) throw new Error('second');
      return [[{ got: 1 }]];
    }) };
    const lock = await dbLock.acquire(c, 'b', 0, { alsoBare: true });
    await expect(dbLock.release(c, lock)).rejects.toThrow('first');
    expect(calls.slice(-2)).toEqual(['SELECT RELEASE_LOCK(?)', dbLock.RELEASE_SQL]);
    expect(lock.held).toEqual([]);
  });

  test('ROLLOUT_ALSO_BARE is on for this slice (the next one deletes it)', () => {
    expect(dbLock.ROLLOUT_ALSO_BARE).toBe(true);
  });
});

describe('a RELEASE_LOCK answer other than 1 is a failure (T5 review)', () => {
  const conn = (w) => w.connection('c#1');
  const take = async (w, opts = { alsoBare: true }) => dbLock.acquire(conn(w), 'book:9', 10, opts);

  test.each([
    ['the suffixed name lost (NULL)', (w) => w.lose('book:9:yc_app'), 'suffixed', null],
    ['the suffixed name another session\'s (0)', (w) => w.lose('book:9:yc_app', 'elsewhere'), 'suffixed', 0],
    ['the bare name lost (NULL)', (w) => w.lose('book:9'), 'bare', null],
    ['the bare name another session\'s (0)', (w) => w.lose('book:9', 'elsewhere'), 'bare', 0],
  ])('%s → release() throws DB_LOCK_NOT_RELEASED after attempting both names', async (_l, lose, which, answer) => {
    const w = lockWorld();
    const lock = await take(w);
    lose(w);
    const err = await dbLock.release(conn(w), lock).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect([err.code, err.dbLockAnswer]).toEqual(['DB_LOCK_NOT_RELEASED', answer]);
    expect(err.message).toContain(`the ${which} name for book:9`);
    expect(lockSteps(w.log).slice(-2).map(([, k, f]) => `${k} ${f}`)).toEqual(['RELEASE bare', 'RELEASE suffixed']);
    expect(lock.held).toEqual([]);
  });

  test.each([[0], [null], [undefined], ['0'], [2]])('a RELEASE answering %p on a single take throws', async (v) => {
    const c = { query: jest.fn(async (sql) => (sql === dbLock.RELEASE_SQL ? [[{ r: v }]] : [[{ got: 1 }]])) };
    const lock = await dbLock.acquire(c, 'b', 0);
    await expect(dbLock.release(c, lock)).rejects.toMatchObject({ code: 'DB_LOCK_NOT_RELEASED' });
  });

  test('an empty result is a failure too; 1 and "1" are not', async () => {
    for (const [rows, ok] of [[[], false], [[{ r: 1 }], true], [[{ r: '1' }], true]]) {
      const c = { query: jest.fn(async (sql) => (sql === dbLock.RELEASE_SQL ? [rows] : [[{ got: 1 }]])) };
      const lock = await dbLock.acquire(c, 'b', 0);
      if (ok) await expect(dbLock.release(c, lock)).resolves.toBeUndefined();
      else await expect(dbLock.release(c, lock)).rejects.toMatchObject({ code: 'DB_LOCK_NOT_RELEASED' });
    }
  });

  test('the bare name refused and the suffixed release answering 0 → the error carries dbLockMayBeHeld', async () => {
    const c = { query: jest.fn(async (sql) => {
      if (sql === dbLock.RELEASE_SQL) return [[{ r: 0 }]];
      if (sql.startsWith('SELECT GET_LOCK(?, ?)')) return [[{ got: 0 }]];
      return [[{ got: 1 }]];
    }) };
    const err = await dbLock.acquire(c, 'b', 0, { alsoBare: true }).catch((e) => e);
    expect([err.code, err.dbLockMayBeHeld]).toEqual(['DB_LOCK_NOT_RELEASED', true]);
  });

  test('a refused GET is never released, so no legitimate release answers 0 or NULL', async () => {
    const w = lockWorld();
    w.holdElsewhere('book:9:yc_app');
    const lock = await take(w);
    await dbLock.release(conn(w), lock);
    expect(lockSteps(w.log)).toEqual([['c#1', 'GET', 'suffixed', 'book:9']]);
    const nested = lockWorld();
    const a = await take(nested);
    const b = await take(nested);                 // the same session again nests: each release answers 1
    await dbLock.release(conn(nested), b);
    await dbLock.release(conn(nested), a);
    expect(nested.held()).toEqual({});
  });

  test('releaseName: the single-take sites\' checked release', async () => {
    const w = lockWorld();
    const c = conn(w);
    await c.query(dbLock.getLockSql('got'), [...dbLock.nameParams('yc_key_tasks_40'), 5]);
    await expect(dbLock.releaseName(c, 'yc_key_tasks_40')).resolves.toBeUndefined();
    expect(w.held()).toEqual({});
    await expect(dbLock.releaseName(c, 'yc_key_tasks_40')).rejects.toMatchObject({ code: 'DB_LOCK_NOT_RELEASED', dbLockAnswer: null });
    w.holdElsewhere(w.suffixed('yc_key_tasks_40'));
    await expect(dbLock.releaseName(c, 'yc_key_tasks_40')).rejects.toMatchObject({ code: 'DB_LOCK_NOT_RELEASED', dbLockAnswer: 0 });
    await expect(dbLock.releaseName(c, '')).rejects.toThrow(TypeError);
  });
});
