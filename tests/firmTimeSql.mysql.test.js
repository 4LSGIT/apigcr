// tests/firmTimeSql.mysql.test.js
//
/**
 * Tenancy T8d-2e on the REAL ENGINE — the nine SQL statements that convert
 * to the firm's zone bind it (`CONVERT_TZ(…, ?)` ← lib/firmTime.js firmTz())
 * where they used to spell 'EST5EDT' or 'America/New_York'.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 with the NAMED time zones loaded
 * (`mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql mysql`), global time zone
 * +00:00, and a `*_test` database of this twin's own: it builds `log`,
 * `email_log`, `cases` and `field_defs` from ref/database.sql (dropping them
 * first) and drops them when done. ONE connection, so `SET TIMESTAMP` pins
 * NOW() for the statement that follows.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest --runInBand tests/firmTimeSql.mysql.test.js
 *
 * What it proves, at a table of instants holding both 2026 clock changes and
 * at the real NOW():
 *  1. the three expression forms give the same wall clock bound to tenant 1's
 *     zone as spelled the old way — and that wall clock is the one Luxon
 *     computes for the zone;
 *  2. each of the nine statements, as the CODE issues it (the real function
 *     where it can run alone, else the statement text read from the source by
 *     tests/helpers/firmTimeSqlSites.js), stores the same value as the
 *     statement the commit before the lane issued (BASE below, frozen text);
 *  3. caseService.createCase's per-column splice with 0, 1 and 2 firm-now
 *     columns is accepted by the engine and stores them all;
 *  4. a second tenant (Asia/Jerusalem — a stand-in, nobody's config) gets ITS
 *     wall clock from the same code, tenant 1 beside it its own;
 *  5. every string lib/firmTime.js isValidZone accepts — the server's own
 *     zone names, Intl's, aliases, case variants, offsets — is one
 *     CONVERT_TZ accepts (a zone the engine does not know makes CONVERT_TZ
 *     NULL, and log_date is NOT NULL).
 *
 * Run three ways (2026-12-24, MySQL 8.4.11): URL unset → skipped; a 3306 URL
 * → refused, skipped, nothing connected; the scratch URL → green.
 */
'use strict';

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[firmTimeSql.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['log', 'email_log', 'cases', 'field_defs'];

// just before / after 2026-03-08 07:00Z (02:00 EST → 03:00 EDT), just before /
// after 2026-11-01 06:00Z (02:00 EDT → 01:00 EST), the evenings where the
// office's date is the day before UTC's, a summer and a winter noon.
const INSTANTS = [
  ['2026-03-08 04:30:00', '2026-03-07 23:30:00'], ['2026-03-08 06:59:59', '2026-03-08 01:59:59'], ['2026-03-08 07:00:00', '2026-03-08 03:00:00'],
  ['2026-03-09 03:30:00', '2026-03-08 23:30:00'], ['2026-11-01 03:30:00', '2026-10-31 23:30:00'], ['2026-11-01 05:59:59', '2026-11-01 01:59:59'],
  ['2026-11-01 06:00:00', '2026-11-01 01:00:00'], ['2026-11-02 04:30:00', '2026-11-01 23:30:00'], ['2026-07-01 12:00:00', '2026-07-01 08:00:00'],
  ['2026-01-15 12:00:00', '2026-01-15 07:00:00'],
];

// What the commit before the lane (856166b) issued, frozen.
const BASE = {
  logNow: `INSERT INTO log (log_type, log_date, log_link, log_by, log_data, log_message) VALUES ('note', CONVERT_TZ(NOW(), @@session.time_zone, 'EST5EDT'), 'B', 0, '{}', '')`,
  logAt: `INSERT INTO log (log_type, log_date, log_link, log_by, log_data, log_message) VALUES ('note', CONVERT_TZ(?, '+00:00', 'EST5EDT'), 'B', 0, '{}', '')`,
  logNy: `INSERT INTO log (log_type, log_date, log_link, log_by, log_data, log_message) VALUES ('update', CONVERT_TZ(NOW(), 'UTC', 'America/New_York'), 'B', 0, '{}', '')`,
  mail: `INSERT INTO email_log (source, message_id, from_email, to_email, subject, body, attachments, processed_at) VALUES ('base', 'base', 'a', 'b', 's', 'x', '[]', CONVERT_TZ(NOW(), @@session.time_zone, 'EST5EDT'))`,
  caseRow: `INSERT INTO cases (case_id, case_open_date, case_file_date) VALUES ('BASE', CONVERT_TZ(NOW(), 'UTC', 'America/New_York'), CONVERT_TZ(NOW(), 'UTC', 'America/New_York'))`,
};

maybe('the firm\'s zone as a bound SQL parameter, on real MySQL', () => {
  const fs = require('fs');
  const path = require('path');
  const mysql = require('mysql2/promise');
  const { DateTime } = require('luxon');
  const tenant = require('../lib/tenant');
  const firmConfig = require('../lib/firmConfig');
  const { firmTz, isValidZone } = require('../lib/firmTime');
  const logService = require('../services/logService');
  const caseService = require('../services/caseService');
  const sites = require('./helpers/firmTimeSqlSites');

  let conn; let envBackup; let two;
  const ONE = tenant.implicit();
  const q = async (sql, p) => (await conn.query(sql, p))[0];
  const at = (utc) => q('SET TIMESTAMP = UNIX_TIMESTAMP(?)', [utc]);
  const text = (col) => `DATE_FORMAT(${col}, '%Y-%m-%d %H:%i:%s')`;
  const inOne = (fn) => tenant.run(ONE, fn);
  const luxon = (utc, zone) => DateTime.fromSQL(utc, { zone: 'utc' }).setZone(zone).toFormat('yyyy-MM-dd HH:mm:ss');

  function ddl(table) {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const create = new RegExp('CREATE TABLE `' + table + '` \\([\\s\\S]*?\\n\\) ENGINE[^\\n]*;').exec(dump);
    if (!create) throw new Error(`firmTimeSql.mysql: no CREATE TABLE for ${table} in ref/database.sql`);
    const alters = [...dump.matchAll(new RegExp('ALTER TABLE `' + table + '`\\n[\\s\\S]*?;\\n', 'g'))].map((m) => m[0]).filter((a) => !/ADD CONSTRAINT/.test(a));
    return [create[0], ...alters].map((s) => s.trim().replace(/;$/, ''));
  }

  beforeAll(async () => {
    envBackup = process.env.FIRM_TIMEZONE;
    delete process.env.FIRM_TIMEZONE;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000 });
    await q(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await q('SET SESSION foreign_key_checks = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of TABLES) for (const s of ddl(t)) await q(s);
  }, 60000);
  afterAll(async () => {
    jest.restoreAllMocks();
    if (envBackup === undefined) delete process.env.FIRM_TIMEZONE; else process.env.FIRM_TIMEZONE = envBackup;
    if (conn) {
      try { for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); } finally { await conn.end(); }
    }
  }, 60000);
  beforeEach(async () => {
    await q('SET TIMESTAMP = DEFAULT');
    for (const t of ['log', 'email_log', 'cases']) await q(`DELETE FROM \`${t}\``);
  });

  test('the session is the production shape: UTC, named zones loaded, tenant 1 reads the default zone', async () => {
    const [r] = await q("SELECT @@session.time_zone AS tz, CONVERT_TZ('2026-07-01 12:00:00', 'UTC', 'America/Detroit') AS d");
    expect(r.tz).toBe('+00:00');
    expect(r.d).not.toBeNull();                                        // NULL = no named zones on this server: load them first
    expect(inOne(() => firmTz())).toBe('America/Detroit');
  });

  test.each(INSTANTS)('NOW() = %s UTC: bound == spelled == %s, in all three expression forms', async (utc, wall) => {
    await at(utc);
    const zone = inOne(() => firmTz());
    const [r] = await q(
      `SELECT ${text("CONVERT_TZ(NOW(), @@session.time_zone, 'EST5EDT')")} AS a_old, ${text('CONVERT_TZ(NOW(), @@session.time_zone, ?)')} AS a_new,
              ${text("CONVERT_TZ(NOW(), 'UTC', 'America/New_York')")} AS b_old, ${text("CONVERT_TZ(NOW(), 'UTC', ?)")} AS b_new,
              ${text("CONVERT_TZ(?, '+00:00', 'EST5EDT')")} AS c_old, ${text("CONVERT_TZ(?, '+00:00', ?)")} AS c_new`,
      [zone, zone, utc, utc, zone]);
    expect(r).toEqual({ a_old: wall, a_new: wall, b_old: wall, b_new: wall, c_old: wall, c_new: wall });
    expect(luxon(utc, zone)).toBe(wall);
  });

  test.each(INSTANTS)('NOW() = %s UTC: logService.createLogEntry stores what the spelled statement stored (%s), NOW() and a caller\'s instant', async (utc, wall) => {
    await at(utc);
    const a = await inOne(() => logService.createLogEntry(conn, { type: 'note', link_type: 'contact', link_id: '7', by: 0, data: '{}' }));
    await at('2026-05-05 05:05:05');                                   // the caller's instant decides, not NOW()
    const b = await inOne(() => logService.createLogEntry(conn, { type: 'note', link_type: 'contact', link_id: '7', by: 0, data: '{}', date: `${utc.replace(' ', 'T')}Z` }));
    await at(utc);
    const c = (await q(BASE.logNow)).insertId;
    const d = (await q(BASE.logAt, [utc])).insertId;
    const rows = await q(`SELECT log_id, ${text('log_date')} AS d FROM log ORDER BY log_id`);
    expect(rows).toEqual([a.log_id, b.log_id, c, d].map((id) => ({ log_id: id, d: wall })));
  });

  test.each(INSTANTS)('NOW() = %s UTC: the five statements written in one piece, read from the source, store %s like the spelled ones', async (utc, wall) => {
    await at(utc);
    const zone = inOne(() => firmTz());
    const whole = sites.FILES.flatMap((f) => sites.queries(f).filter((s) => s.holes.length === 0).map((s) => ({ f, ...s })));
    expect(whole).toHaveLength(5);
    let n = 0;
    for (const s of whole) {
      n += 1;
      const params = s.elements.map((e, i) => (e === 'firmTz()' ? zone : /email_log/.test(s.sql) && i === 1 ? `m${n}` : '[]'));
      const res = await q(s.sql, params);
      expect([s.f, res.affectedRows]).toEqual([s.f, 1]);
    }
    await q(BASE.mail);
    await q(BASE.logNy);
    expect(await q(`SELECT ${text('processed_at')} AS d FROM email_log ORDER BY id`)).toEqual(Array(3).fill({ d: wall }));
    expect(await q(`SELECT ${text('log_date')} AS d FROM log ORDER BY log_id`)).toEqual(Array(4).fill({ d: wall }));
  });

  test.each(INSTANTS)('NOW() = %s UTC: createCase\'s firm-now columns and petitionIntake\'s file-date default store what the spelled SQL stored', async (utc) => {
    await at(utc);
    const zone = inOne(() => firmTz());
    const NOW = caseService.NOW_FIRM;
    const recorded = [];
    const db = { query: (sql, params) => { if (/^INSERT INTO cases/.test(sql)) recorded.push({ sql, params }); return conn.query(sql, params); } };
    const made = [];
    for (const given of [{ case_type: 'X' }, { case_open_date: NOW, case_type: 'X' }, { case_type: 'X', case_open_date: NOW, case_file_date: NOW, case_caption: 'S' }]) {
      made.push((await inOne(() => caseService.createCase(db, given))).case_id);
    }
    // the engine took each INSERT with exactly as many placeholders as parameters
    expect(recorded.map((r) => [(r.sql.match(/\?/g) || []).length, r.params.length])).toEqual([[2, 2], [3, 3], [5, 5]]);
    expect(recorded.map((r) => sites.bindings(r.sql).zoneAt)).toEqual([[], [1], [1, 2]]);
    expect(recorded[2].params.slice(1)).toEqual([zone, zone, 'X', 'S']);   // after the case id: a zone per firm-now column, then the bound values (field_defs is empty: no custom)
    await q(BASE.caseRow);
    // petitionIntake's UPDATE, text from the source, its default branch
    const [upd] = sites.queries('services/petitionIntakeService.js').filter((s) => s.holes.length);
    await q("INSERT INTO cases (case_id) VALUES ('PET')");
    const res = await q(upd.sql.replace('${fileDateSql}', "CONVERT_TZ(NOW(), 'UTC', ?)"), ['26-40001', 'Bankruptcy', 'Chapter 7', '7', zone, 'PET']);
    expect(res.affectedRows).toBe(1);

    const rows = await q(`SELECT case_id, ${text('case_open_date')} AS o, ${text('case_file_date')} AS f, case_type, case_stage, case_caption FROM cases`);
    const by = Object.fromEntries(rows.map((r) => [r.case_id, r]));
    const base = by.BASE;
    expect(base.o).not.toBeNull();
    expect(by[made[1]]).toMatchObject({ o: base.o, case_type: 'X' });
    expect(by[made[2]]).toMatchObject({ o: base.o, f: base.f, case_type: 'X', case_caption: 'S' });
    expect(by.PET).toMatchObject({ f: base.f, case_type: 'Bankruptcy', case_stage: 'Filed' });
    expect(by[made[0]].case_type).toBe('X');
  });

  test('at the real NOW(): the bound statement and the spelled one store the same second (± the tick between them)', async () => {
    const a = await inOne(() => logService.createLogEntry(conn, { type: 'note', link_type: 'contact', link_id: '7', by: 0, data: '{}' }));
    const b = (await q(BASE.logNow)).insertId;
    const c = (await q(BASE.logNy)).insertId;
    const rows = await q('SELECT log_id, ABS(TIMESTAMPDIFF(SECOND, log_date, (SELECT log_date FROM log WHERE log_id = ?))) AS drift FROM log WHERE log_id IN (?, ?)', [a.log_id, b, c]);
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(Number(r.drift)).toBeLessThanOrEqual(2);
    const [w] = await q(`SELECT ABS(TIMESTAMPDIFF(SECOND, log_date, CONVERT_TZ(UTC_TIMESTAMP(), 'UTC', 'America/Detroit'))) AS drift FROM log WHERE log_id = ?`, [a.log_id]);
    expect(Number(w.drift)).toBeLessThanOrEqual(2);
  });

  test('every zone string the validator accepts is one CONVERT_TZ accepts', async () => {
    const names = (await q('SELECT Name FROM mysql.time_zone_name')).map((r) => r.Name);
    expect(names.length).toBeGreaterThan(300);
    const intl = Intl.supportedValuesOf('timeZone');
    const extra = ['UTC', 'utc', 'GMT', 'Z', 'EST5EDT', 'est5edt', 'US/Eastern', 'us/eastern', 'Etc/UTC', 'Etc/GMT+5', '+02:00', '-05:00', 'UTC+2', 'GMT+2',
      'local', 'system', 'SYSTEM', 'EST', 'EDT', 'MST', 'CET', 'Europe/Kyiv', 'Europe/Kiev', 'Asia/Calcutta', 'Asia/Kolkata', 'America/Buenos_Aires', 'PST8PDT',
      'Factory', 'posix/America/Detroit', 'right/America/Detroit', ' America/Detroit', 'America/Detroit ', '', 'UCT', 'Zulu', 'Israel', 'America/Indiana/Indianapolis'];
    const all = [...new Set([...names, ...intl, ...extra, ...intl.map((z) => z.toLowerCase()), ...intl.map((z) => z.toUpperCase())])];
    const refusedByEngine = [];
    let accepted = 0;
    for (const z of all) {
      if (!isValidZone(z)) continue;
      accepted += 1;
      const [r] = await q("SELECT CONVERT_TZ('2026-07-01 12:00:00', 'UTC', ?) AS v", [z]);
      if (r.v === null) refusedByEngine.push(z);
    }
    expect(accepted).toBeGreaterThan(1000);
    expect(refusedByEngine).toEqual([]);
    expect(isValidZone('system')).toBe(false);                         // the engine's own word for "whatever the server runs in" is not a firm's zone
    expect(isValidZone('America/Detroit ')).toBe(false);
  }, 60000);

  // LAST: a second registry tenant cannot be unmade, and from here a call with
  // no ambient tenant throws.
  test('a second tenant: its wall clock from the same code; tenant 1 beside it its own; no row → nothing written', async () => {
    two = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    const rows = { v: [{ key: 'firm_timezone', value: 'Asia/Jerusalem' }] };
    firmConfig._test({ db: { query: async () => [rows.v] }, tenant: two });
    await firmConfig.prime(two);
    const inTwo = (fn) => tenant.run(two, fn);
    const NOW = caseService.NOW_FIRM;

    for (const [utc, wall] of [['2026-03-08 07:30:00', '2026-03-08 09:30:00'], ['2026-07-01 12:00:00', '2026-07-01 15:00:00'], ['2026-11-01 05:59:59', '2026-11-01 07:59:59'], ['2026-03-27 00:30:00', '2026-03-27 03:30:00']]) {
      await q('DELETE FROM log'); await q('DELETE FROM cases');
      await at(utc);
      expect(luxon(utc, 'Asia/Jerusalem')).toBe(wall);
      const a = await inTwo(() => logService.createLogEntry(conn, { type: 'note', link_type: 'contact', link_id: '7', by: 0, data: '{}' }));
      const b = await inTwo(() => logService.createLogEntry(conn, { type: 'note', link_type: 'contact', link_id: '7', by: 0, data: '{}', date: `${utc.replace(' ', 'T')}Z` }));
      const c = await inOne(() => logService.createLogEntry(conn, { type: 'note', link_type: 'contact', link_id: '7', by: 0, data: '{}' }));
      const mine = luxon(utc, 'America/Detroit');
      expect(await q(`SELECT log_id, ${text('log_date')} AS d FROM log ORDER BY log_id`)).toEqual([{ log_id: a.log_id, d: wall }, { log_id: b.log_id, d: wall }, { log_id: c.log_id, d: mine }]);
      const k2 = await inTwo(() => caseService.createCase(conn, { case_open_date: NOW, case_file_date: NOW }));
      const k1 = await inOne(() => caseService.createCase(conn, { case_open_date: NOW, case_file_date: NOW }));
      const cases = Object.fromEntries((await q(`SELECT case_id, ${text('case_open_date')} AS o, ${text('case_file_date')} AS f,
        ${text("CAST(CONVERT_TZ(NOW(), 'UTC', 'Asia/Jerusalem') AS DATE)")} AS j, ${text("CAST(CONVERT_TZ(NOW(), 'UTC', 'America/Detroit') AS DATE)")} AS d FROM cases`)).map((r) => [r.case_id, r]));
      // the columns are DATEs or DATETIMEs: compare on the firm-local DATE, which is what differs across the two zones late at night
      expect(cases[k2.case_id].o.slice(0, 10)).toBe(wall.slice(0, 10));
      expect(cases[k2.case_id].f.slice(0, 10)).toBe(wall.slice(0, 10));
      expect(cases[k1.case_id].o.slice(0, 10)).toBe(mine.slice(0, 10));
    }

    rows.v = [];
    await firmConfig.prime(two);
    await q('DELETE FROM log');
    await expect(inTwo(() => logService.createLogEntry(conn, { type: 'note', link_type: 'contact', link_id: '7', by: 0, data: '{}' }))).rejects.toMatchObject({ code: 'FIRM_TZ_UNSET' });
    await expect(inTwo(() => caseService.createCase(conn, { case_open_date: NOW }))).rejects.toMatchObject({ code: 'FIRM_TZ_UNSET' });
    expect(await q('SELECT COUNT(*) AS n FROM log')).toEqual([{ n: 0 }]);
  }, 60000);
});
