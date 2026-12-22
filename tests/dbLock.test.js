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

  test('one GET, one RELEASE, the per-database name', async () => {
    const w = lockWorld();
    const c = conn(w);
    const lock = await dbLock.acquire(c, 'field_defs_reconcile', 0);
    expect([lock.granted, lock.value, lock.held, lock.base]).toEqual([true, 1, ['suffixed'], 'field_defs_reconcile']);
    expect(w.held()).toEqual({ 'field_defs_reconcile:yc_app': 'c#1' });
    await dbLock.release(c, lock);
    expect(lockSteps(w.log)).toEqual([
      ['c#1', 'GET', 'suffixed', 'field_defs_reconcile'], ['c#1', 'RELEASE', 'suffixed', 'field_defs_reconcile'],
    ]);
    expect(w.held()).toEqual({});
    expect(w.log[0][2]).toEqual(['field_defs_reconcile', 'field_defs_reconcile', 'field_defs_reconcile', 0]);
  });

  test('the statements, byte for byte: the alias names the answer column; a second release sends nothing', async () => {
    const w = lockWorld();
    const c = conn(w);
    const lock = await dbLock.acquire(c, 'book:9', 10, { alias: 'lockAcquired' });
    expect(lock.granted).toBe(true);
    await dbLock.release(c, lock);
    expect(w.log.map(([, sql, params]) => [sql, params])).toEqual([
      [dbLock.getLockSql('lockAcquired'), ['book:9', 'book:9', 'book:9', 10]],
      [dbLock.RELEASE_SQL, ['book:9', 'book:9', 'book:9']],
    ]);
    expect(lock.held).toEqual([]);
    await dbLock.release(c, lock);
    expect(w.log).toHaveLength(2);
  });

  test('the name refused → nothing held, one statement, and release() sends none', async () => {
    const w = lockWorld();
    w.holdElsewhere('book:9:yc_app');
    const lock = await dbLock.acquire(conn(w), 'book:9', 10);
    expect([lock.granted, lock.value, lock.held]).toEqual([false, 0, []]);
    await dbLock.release(conn(w), lock);
    expect(w.log).toHaveLength(1);
  });

  // T5b: the bare name is gone. Whoever holds 'book:9' on this server (another
  // tenant's database would have, before T5) neither refuses this lock nor is
  // touched by it.
  test('a BARE name held elsewhere does not refuse the lock, is never asked for and is never released', async () => {
    const w = lockWorld();
    w.holdElsewhere('book:9');
    const c = conn(w);
    const lock = await dbLock.acquire(c, 'book:9', 10, { alias: 'lockAcquired' });
    expect([lock.granted, lock.held]).toEqual([true, ['suffixed']]);
    expect(w.held()).toEqual({ 'book:9': 'elsewhere', 'book:9:yc_app': 'c#1' });
    await dbLock.release(c, lock);
    expect(w.held()).toEqual({ 'book:9': 'elsewhere' });
    expect(lockSteps(w.log).map(([, k, f]) => `${k} ${f}`)).toEqual(['GET suffixed', 'RELEASE suffixed']);
    for (const [, sql] of w.log) expect(sql).toContain('DATABASE()');
  });

  // An option acquire() does not know is a lock the caller thinks it asked
  // for: refused loudly, before anything is sent — never silently ignored.
  test.each([
    ['the deleted rollout option', { alsoBare: true }, 'alsoBare'],
    ['an unknown key beside a good alias', { alias: 'lockAcquired', wait: 1 }, 'wait'],
    ['two unknown keys', { a: 1, b: 2 }, 'a, b'],
  ])('%s → TypeError naming it, nothing sent, no dbLockMayBeHeld', async (_l, opts, named) => {
    const c = { query: jest.fn() };
    const err = await dbLock.acquire(c, 'book:9', 10, opts).catch((e) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toBe(`dbLock.acquire: unknown option ${named} (the only option is alias)`);
    expect('dbLockMayBeHeld' in err).toBe(false);
    expect(c.query).not.toHaveBeenCalled();
  });

  test('no options, an empty object and { alias } are all accepted', async () => {
    for (const opts of [undefined, {}, { alias: 'lockAcquired' }]) {
      const w = lockWorld();
      const lock = await dbLock.acquire(conn(w), 'book:9', 10, opts);
      expect(lock.granted).toBe(true);
      expect(w.log[0][1]).toBe(dbLock.getLockSql(opts && opts.alias ? opts.alias : 'got'));
    }
  });

  test.each([[0], [null], [undefined], ['2']])('GET_LOCK answering %p is not granted — an ANSWER, so nothing may be held and nothing is flagged', async (v) => {
    const c = { query: jest.fn(async () => [[{ got: v }]]) };
    const lock = await dbLock.acquire(c, 'b', 0);
    expect(lock.granted).toBe(false);
    expect(lock.held).toEqual([]);
    expect('dbLockMayBeHeld' in lock).toBe(false);
  });

  // T5b: a GET_LOCK that throws may have been applied (a query timeout, a lost
  // acknowledgement on a live connection). The sites that destroy a connection
  // on doubt read this flag.
  test.each([
    ['rejects', () => { throw Object.assign(new Error('get boom'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' }); }],
    ['answers a shape that cannot be read', () => undefined],
  ])('a GET_LOCK that %s → the error carries dbLockMayBeHeld, one statement sent, nothing else', async (_l, answer) => {
    const c = { query: jest.fn(async () => answer()) };
    const err = await dbLock.acquire(c, 'b', 0).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.dbLockMayBeHeld).toBe(true);
    expect(c.query).toHaveBeenCalledTimes(1);
  });

  test('a refused base or alias throws BEFORE anything is sent: no flag', async () => {
    const c = { query: jest.fn() };
    for (const bad of [() => dbLock.acquire(c, '', 0), () => dbLock.acquire(c, 'b', 0, { alias: 'a b' })]) {
      const err = await bad().catch((e) => e);
      expect(err).toBeInstanceOf(TypeError);
      expect('dbLockMayBeHeld' in err).toBe(false);
    }
    expect(c.query).not.toHaveBeenCalled();
  });

  test('the module exports exactly this — no rollout constant, no bare statement', () => {
    expect(Object.keys(dbLock).sort()).toEqual([
      'HASH_PREFIX', 'MAX_NAME_CHARS', 'NAME_SQL', 'RELEASE_SQL', 'acquire', 'getLockSql', 'literalExpr', 'lockName', 'nameParams', 'release', 'releaseName',
    ]);
  });
});

describe('a RELEASE_LOCK answer other than 1 is a failure (T5 review)', () => {
  const conn = (w) => w.connection('c#1');
  const take = async (w) => dbLock.acquire(conn(w), 'book:9', 10);

  test.each([
    ['the name lost (NULL)', (w) => w.lose('book:9:yc_app'), null],
    ['the name another session\'s (0)', (w) => w.lose('book:9:yc_app', 'elsewhere'), 0],
  ])('%s → release() throws DB_LOCK_NOT_RELEASED after its one RELEASE', async (_l, lose, answer) => {
    const w = lockWorld();
    const lock = await take(w);
    lose(w);
    const err = await dbLock.release(conn(w), lock).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect([err.code, err.dbLockAnswer]).toEqual(['DB_LOCK_NOT_RELEASED', answer]);
    expect(err.message).toBe(`dbLock: RELEASE_LOCK of the suffixed name for book:9 answered ${answer}, not 1`);
    expect(lockSteps(w.log).map(([, k, f]) => `${k} ${f}`)).toEqual(['GET suffixed', 'RELEASE suffixed']);
    expect(lock.held).toEqual([]);
  });

  test.each([[0], [null], [undefined], ['0'], [2]])('a RELEASE answering %p throws', async (v) => {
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

  test('a RELEASE that throws: the error leaves release(), and the lock is not released twice', async () => {
    const c = { query: jest.fn(async (sql) => { if (sql === dbLock.RELEASE_SQL) throw new Error('release boom'); return [[{ got: 1 }]]; }) };
    const lock = await dbLock.acquire(c, 'b', 0);
    await expect(dbLock.release(c, lock)).rejects.toThrow('release boom');
    expect(lock.held).toEqual([]);
    await expect(dbLock.release(c, lock)).resolves.toBeUndefined();
    expect(c.query).toHaveBeenCalledTimes(2);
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
