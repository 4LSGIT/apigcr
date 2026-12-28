// tests/leadsL3a.mysql.test.js
//
/**
 * Leads L3a on a REAL engine: the two tables of the visit count, made by the
 * migration script itself, and the service that writes them.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l3a_test \
 *     npx jest tests/leadsL3a.mysql.test.js --runInBand
 * The database name must end in _test (never point it at 3306 — on a dev
 * machine that IS production). The suite creates the database when it is
 * absent, DROPs and creates only its own two tables (page_visits,
 * page_visit_salts; tests/leadsL3b.mysql.test.js makes page_visits too, from
 * ref/database.sql, so each drops it before building) and drops them when done.
 * It needs no named time zones: every day here is a UTC day.
 *
 * WHAT ONLY AN ENGINE CAN SHOW
 *   - THE SCRIPT'S STATEMENTS ARE ACCEPTED AND READ BACK AS WRITTEN: its own
 *     verify passes on what MySQL stored, a second run does nothing, and a
 *     table altered behind its back is a NO-GO.
 *   - THE TOKEN IS CASE-SENSITIVE AND UNIQUE: two tokens differing only in
 *     case are two rows and each is found by itself; the same token twice is
 *     refused by the engine.
 *   - TWO FIRST VISITS OF A DAY AT ONCE end with ONE key and the same hash:
 *     INSERT IGNORE on the day's primary key, then the read.
 *   - THE PURGE keeps today's and yesterday's key and deletes the rest, by
 *     the engine's own UTC_DATE() — whatever zone the session is in.
 *   - The types that come back: the key a 32-byte Buffer, visited_at the
 *     server's UTC clock, every dropped value a real NULL.
 *   - Deployed before the migration: the write fails with ER_NO_SUCH_TABLE —
 *     the failure the route turns into its one answer and one alert.
 */
'use strict';

const crypto = require('crypto');
const mysql = require('mysql2/promise');

const { checkTwinUrl } = require('./helpers/twinUrl');
const M = require('../scripts/leadsL3aMigrate');
const svc = require('../services/pageVisitService');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadsL3a.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const GC = 'utf8mb4_general_ci';
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const OWN = ['page_visits', 'page_visit_salts'];
const IP = '203.0.113.77';
const UA = 'L3a-Twin-Browser/1.0';

// Every wait is bounded: a promise that never settles fails the test, it does not hang the run.
const within = (p, ms, what) => {
  let timer;
  const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} did not settle within ${ms} ms`)), ms); });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
};

d('leads L3a: the visit count (real engine)', () => {
  let pool;
  let conn;                      // ONE connection for the script, as the script is run
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const run = async (apply) => { const out = []; const r = await M.run(conn, { apply, say: (l) => out.push(l) }); return { ...r, out: out.join('\n') }; };
  const dropOwn = async () => { for (const t of OWN) await q(`DROP TABLE IF EXISTS \`${t}\``); };
  const day = async (offset = 0) => (await q('SELECT DATE_FORMAT(UTC_DATE() + INTERVAL ? DAY, \'%Y-%m-%d\') AS d', [offset]))[0].d;
  const salts = async () => (await q('SELECT DATE_FORMAT(day, \'%Y-%m-%d\') AS d FROM page_visit_salts ORDER BY day')).map((r) => r.d);

  beforeAll(async () => {
    const cfg = TWIN.config;
    const root = await mysql.createConnection({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${cfg.database}\` CHARACTER SET utf8mb4 COLLATE ${GC}`);
    // a database this suite did not make may be on the server's default: the tables inherit the database's
    await root.query(`ALTER DATABASE \`${cfg.database}\` CHARACTER SET utf8mb4 COLLATE ${GC}`);
    await root.end();
    pool = mysql.createPool({ ...cfg, connectionLimit: 8, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    conn = await mysql.createConnection({ ...cfg, timezone: 'Z' });
    await dropOwn();
  });

  afterAll(async () => {
    if (conn) await conn.end().catch(() => {});
    if (!pool) return;
    await dropOwn();
    await pool.end();
  });

  // ── the migration script ─────────────────────────────────────────────────
  describe('scripts/leadsL3aMigrate.js', () => {
    beforeEach(dropOwn);

    test('CHECK on a database without the tables: GO with the plan, and nothing was made', async () => {
      const r = await run(false);
      expect([r.ok, r.created]).toEqual([true, []]);
      expect(r.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/leadsL3aMigrate.js --apply');
      expect(await q('SHOW TABLES LIKE \'page_visit%\'')).toEqual([]);
    });

    test('--apply: MySQL takes both statements and reads them back exactly as written; again is nothing to do', async () => {
      const r = await run(true);
      expect(r.out).not.toContain('✗');
      expect([r.ok, r.created]).toEqual([true, ['page_visits', 'page_visit_salts']]);
      expect(r.out).toContain('✓ verified: both tables read back exactly as written');
      const again = await run(true);
      expect([again.ok, again.created]).toEqual([true, []]);
      expect(again.line).toContain('nothing to apply');
      const check = await run(false);
      expect([check.ok, check.line]).toEqual([true, again.line]);
    });

    test('what the engine holds: the token alone is utf8mb4_bin, the tables are on the schema\'s collation, the salt is binary', async () => {
      await run(true);
      const cols = await q(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS type, COLLATION_NAME AS coll FROM information_schema.COLUMNS
                             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('page_visits', 'page_visit_salts') AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> ?`, [GC]);
      expect(cols).toEqual([{ t: 'page_visits', c: 'token', type: 'char(22)', coll: 'utf8mb4_bin' }]);
      const tables = await q(`SELECT TABLE_NAME AS t, TABLE_COLLATION AS coll, ENGINE AS e FROM information_schema.TABLES
                               WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('page_visits', 'page_visit_salts') ORDER BY TABLE_NAME`);
      expect(tables).toEqual([{ t: 'page_visit_salts', coll: GC, e: 'InnoDB' }, { t: 'page_visits', coll: GC, e: 'InnoDB' }]);
      const [salt] = await q(`SELECT DATA_TYPE AS dt, COLUMN_TYPE AS ct FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'page_visit_salts' AND COLUMN_NAME = 'salt'`);
      expect(salt).toEqual({ dt: 'binary', ct: 'binary(32)' });
      const fks = await q(`SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('page_visits', 'page_visit_salts') AND REFERENCED_TABLE_NAME IS NOT NULL`);
      expect(fks).toEqual([]);
    });

    test('a run that stopped after the first table picks up at the second', async () => {
      await conn.query(M.CREATES[0]);
      const r = await run(true);
      expect([r.ok, r.created]).toEqual([true, ['page_visit_salts']]);
    });

    test.each([
      ['a column widened', 'ALTER TABLE page_visits MODIFY COLUMN ad varchar(40) DEFAULT NULL', 'page_visits.ad is varchar(40), expected varchar(20)'],
      ['the token moved to the table\'s collation', `ALTER TABLE page_visits MODIFY COLUMN token char(22) NOT NULL`, 'page_visits.token collation utf8mb4_general_ci, expected utf8mb4_bin'],
      ['an index dropped', 'ALTER TABLE page_visits DROP INDEX idx_page_visits_visited', 'index idx_page_visits_visited is missing'],
      ['a column added', 'ALTER TABLE page_visits ADD COLUMN ip varchar(45) DEFAULT NULL', 'page_visits columns are ('],
      ['the salt made text', 'ALTER TABLE page_visit_salts MODIFY COLUMN salt char(64) NOT NULL', 'page_visit_salts.salt is char(64), expected binary(32)'],
    ])('a table changed behind its back — %s — is a NO-GO, and the script alters nothing', async (_name, change, says) => {
      await run(true);
      await conn.query(change);
      const before = await q(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS ty, COLLATION_NAME AS co FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'page_visit%' ORDER BY 1, ORDINAL_POSITION`);
      const r = await run(true);
      expect([r.ok, r.created]).toEqual([false, []]);
      expect(r.out).toContain(says);
      expect(r.line).toBe('NO-GO — a table is there with another shape (above); this script never alters a table. Nothing was changed.');
      const after = await q(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS ty, COLLATION_NAME AS co FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'page_visit%' ORDER BY 1, ORDINAL_POSITION`);
      expect(after).toEqual(before);
    });

    test('deployed before the migration: the write fails with ER_NO_SUCH_TABLE, which the route answers and alerts', async () => {
      await expect(svc.recordVisit(pool, { kind: 'booking', targetId: 7, host: 'book.example.test', body: {}, ip: IP, userAgent: UA }))
        .rejects.toMatchObject({ code: 'ER_NO_SUCH_TABLE' });
      // with no client address no key is read: the failure is then the visit's own table
      await expect(svc.recordVisit(pool, { kind: 'booking', targetId: 7, host: 'book.example.test', body: {}, ip: 'unknown', userAgent: UA }))
        .rejects.toMatchObject({ code: 'ER_NO_SUCH_TABLE' });
    });
  });

  // ── the tables as the script made them ───────────────────────────────────
  describe('on the migrated tables', () => {
    beforeAll(async () => {
      await dropOwn();
      const r = await run(true);
      if (!r.ok) throw new Error(r.line);
    });
    beforeEach(async () => { for (const t of OWN) await q(`DELETE FROM \`${t}\``); });

    test('a visit, as the engine stores it: every column, real NULLs, the server\'s UTC clock, appt_id untouched', async () => {
      const token = await svc.recordVisit(pool, {
        kind: 'booking', targetId: 7, host: 'Book.Example.test',
        body: { src: 'Site-A', utm_source: 'Google', utm_medium: ['cpc'], utm_campaign: 'Spring Sale', ref: 'https://www.example.com/path', ad: 'google' },
        ip: IP, userAgent: UA,
      });
      expect(token).toMatch(/^[0-9A-Za-z]{22}$/);
      const rows = await q('SELECT *, TIMESTAMPDIFF(SECOND, visited_at, UTC_TIMESTAMP()) AS age FROM page_visits');
      expect(rows).toHaveLength(1);
      const { id, visited_at: at, age, visitor_day_hash: hash, ...rest } = rows[0];
      expect(rest).toEqual({
        token, kind: 'booking', target_id: 7, host: 'book.example.test',
        src: 'site-a', utm_source: 'google', utm_medium: null, utm_campaign: 'spring sale', ref_host: null, ad: 'google', appt_id: null,
      });
      expect(id).toBeGreaterThan(0);
      expect(at).toBeInstanceOf(Date);
      expect(Math.abs(age)).toBeLessThanOrEqual(5);
      expect(Math.abs(at.getTime() - Date.now())).toBeLessThan(60 * 1000);          // read back as the UTC instant it is
      const [key] = await q('SELECT salt, DATE_FORMAT(day, \'%Y-%m-%d\') AS d FROM page_visit_salts');
      expect(Buffer.isBuffer(key.salt) && key.salt.length).toBe(32);
      expect(key.d).toBe(await day());
      expect(hash).toBe(crypto.createHmac('sha256', key.salt).update(IP + '\n' + UA).digest('hex').slice(0, 16));
      // nothing of the address or the browser is in either table
      const dump = JSON.stringify([rows, await q('SELECT DATE_FORMAT(day, \'%Y-%m-%d\') AS d, HEX(salt) AS s FROM page_visit_salts')]);
      expect(dump).not.toContain('203.0.113');
      expect(dump).not.toContain('L3a-Twin-Browser');
    });

    test('the token is CASE-SENSITIVE and UNIQUE: two that differ only in case are two rows, the same one twice is refused', async () => {
      const lower = 'abcdefghijklmnopqrstuv';
      const upper = lower.toUpperCase();
      const ins = (t) => pool.query(svc.INSERT_SQL, [t, 'booking', 7, null, null, null, null, null, null, null, null]);
      await ins(lower);
      await ins(upper);
      expect((await q('SELECT COUNT(*) AS n FROM page_visits'))[0].n).toBe(2);
      for (const t of [lower, upper]) {
        const hit = await q('SELECT token FROM page_visits WHERE token = ?', [t]);
        expect(hit).toEqual([{ token: t }]);
      }
      expect(await q('SELECT token FROM page_visits WHERE token = ?', ['Abcdefghijklmnopqrstuv'])).toEqual([]);
      await expect(ins(lower)).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
      expect((await q('SELECT COUNT(*) AS n FROM page_visits'))[0].n).toBe(2);
    });

    test('TWO FIRST VISITS OF A DAY AT ONCE: one key, and every visit of the same visitor reads the same hash', async () => {
      for (let round = 0; round < 15; round++) {
        await q('DELETE FROM page_visit_salts');
        const hashes = await within(Promise.all(Array.from({ length: 6 }, () => svc.visitorDayHash(pool, { ip: IP, userAgent: UA }))), 15000, 'six first visits');
        expect([round, new Set(hashes).size]).toEqual([round, 1]);
        expect(hashes[0]).toMatch(/^[0-9a-f]{16}$/);
        const rows = await q('SELECT salt FROM page_visit_salts');
        expect([round, rows.length]).toEqual([round, 1]);
        expect(hashes[0]).toBe(crypto.createHmac('sha256', rows[0].salt).update(IP + '\n' + UA).digest('hex').slice(0, 16));
      }
    });

    test('two sessions that both found no key: the second INSERT IGNORE changes nothing and both read the first one\'s key', async () => {
      const a = await pool.getConnection();
      const b = await pool.getConnection();
      try {
        expect((await a.query(svc.SALT_READ_SQL))[0]).toEqual([]);
        expect((await b.query(svc.SALT_READ_SQL))[0]).toEqual([]);
        const ka = crypto.randomBytes(32);
        const kb = crypto.randomBytes(32);
        const [ra] = await a.query(svc.SALT_MAKE_SQL, [ka]);
        const [rb] = await b.query(svc.SALT_MAKE_SQL, [kb]);
        expect([ra.affectedRows, rb.affectedRows]).toEqual([1, 0]);
        const [[sa]] = await a.query(svc.SALT_READ_SQL);
        const [[sb]] = await b.query(svc.SALT_READ_SQL);
        expect(sa.salt.equals(ka)).toBe(true);
        expect(sb.salt.equals(ka)).toBe(true);
      } finally { a.release(); b.release(); }
    });

    test('a new day\'s first visit deletes the keys before yesterday: today\'s and yesterday\'s stay', async () => {
      for (const off of [-30, -3, -2, -1]) await q('INSERT INTO page_visit_salts (day, salt) VALUES (UTC_DATE() + INTERVAL ? DAY, ?)', [off, crypto.randomBytes(32)]);
      expect(await salts()).toHaveLength(4);
      await svc.recordVisit(pool, { kind: 'booking', targetId: 7, host: '', body: {}, ip: IP, userAgent: UA });
      expect(await salts()).toEqual([await day(-1), await day(0)]);
    });

    test('while today\'s key exists nothing is deleted: the purge runs only when a day\'s key is made', async () => {
      await svc.visitorDayHash(pool, { ip: IP, userAgent: UA });
      await q('INSERT INTO page_visit_salts (day, salt) VALUES (UTC_DATE() - INTERVAL 9 DAY, ?)', [crypto.randomBytes(32)]);
      await svc.recordVisit(pool, { kind: 'booking', targetId: 7, host: '', body: {}, ip: IP, userAgent: UA });
      expect(await salts()).toEqual([await day(-9), await day(0)]);
    });

    test('yesterday\'s key gives another hash than today\'s for the same visitor', async () => {
      const yesterdayKey = crypto.randomBytes(32);
      await q('INSERT INTO page_visit_salts (day, salt) VALUES (UTC_DATE() - INTERVAL 1 DAY, ?)', [yesterdayKey]);
      const today = await svc.visitorDayHash(pool, { ip: IP, userAgent: UA });
      expect(today).not.toBe(crypto.createHmac('sha256', yesterdayKey).update(IP + '\n' + UA).digest('hex').slice(0, 16));
    });

    test('the day is the UTC day whatever zone the session is in', async () => {
      for (const zone of ['+14:00', '-11:00']) {
        await q('DELETE FROM page_visit_salts');
        await q('DELETE FROM page_visits');
        const c = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
        try {
          await c.query('SET SESSION time_zone = ?', [zone]);
          const [[now]] = await c.query('SELECT DATE_FORMAT(CURRENT_DATE(), \'%Y-%m-%d\') AS local, DATE_FORMAT(UTC_DATE(), \'%Y-%m-%d\') AS utc');
          await svc.recordVisit(c, { kind: 'booking', targetId: 7, host: '', body: {}, ip: IP, userAgent: UA });
          expect([zone, await salts()]).toEqual([zone, [now.utc]]);
          const [[v]] = await c.query('SELECT TIMESTAMPDIFF(SECOND, visited_at, UTC_TIMESTAMP()) AS age FROM page_visits');
          expect([zone, Math.abs(v.age) <= 5]).toEqual([zone, true]);
          // one of the two zones is on another calendar day than UTC at any moment: the key's day did not follow it
          if (now.local !== now.utc) expect((await salts())[0]).not.toBe(now.local);
        } finally { await c.end(); }
      }
    });

    test('the index a count by page and time reads: (kind, target_id, visited_at)', async () => {
      const plan = await q('EXPLAIN SELECT COUNT(*) FROM page_visits WHERE kind = ? AND target_id = ? AND visited_at >= UTC_TIMESTAMP() - INTERVAL 30 DAY', ['booking', 7]);
      expect(plan[0].key).toBe('idx_page_visits_target');
    });
  });
});
