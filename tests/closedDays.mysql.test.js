/**
 * The closed-days editor on a REAL MySQL: the migration script from the state
 * production is in, a save, two people saving at once, the monthly job, and
 * the closures booking then reads. hebcal.com is a fake; nothing else is.
 *
 * GATED ON YC_TEST_MYSQL_URL — its OWN fresh *_test database, loaded from
 * ref/database.sql:
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_closed_days_test npx jest --runInBand tests/closedDays.mysql.test.js
 */
'use strict';
process.env.FIRM_TIMEZONE = 'America/Detroit';
const { checkTwinUrl } = require('./helpers/twinUrl');
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[closedDays.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

maybe('the closed-days editor on MySQL', () => {
  const mysql = require('mysql2/promise');
  const { DateTime } = require('luxon');
  const { withTransaction } = require('../lib/withTransaction');
  const service = require('../services/closedDaysService');
  const calendar = require('../services/calendarService');
  const closedHours = require('../services/closedHours');
  const firmConfig = require('../lib/firmConfig');
  const fns = require('../lib/internal_functions');
  const migrate = require('../scripts/closedDaysEditorMigrate');
  const { SHABBOS, CHRISTMAS, FIRM } = require('./helpers/closedDayRules');
  const { hebcalFake } = require('./helpers/hebcalFake');
  const realFetch = global.fetch;
  const NOON = '2026-12-24T12:00';
  let pool, sun;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const clock = (s) => jest.setSystemTime(DateTime.fromISO(s, { zone: 'America/Detroit' }).toMillis());
  const setting = async (k) => { const [r] = await q('SELECT `value` v FROM app_settings WHERE `key` = ?', [k]); return r ? r.v : null; };
  const blocks = () => q("SELECT DATE_FORMAT(block_start, '%Y-%m-%dT%H:%i') s, DATE_FORMAT(block_end, '%Y-%m-%dT%H:%i') e, label, source, active FROM firm_blocks ORDER BY block_start, block_id");
  const draft = (v, more) => ({ rules: v.rules, hours: v.hours, night: v.night, before: v.before, after: v.after, calendars: v.calendars, ...more });
  const jobs = () => q("SELECT * FROM scheduled_jobs WHERE JSON_UNQUOTE(JSON_EXTRACT(data, '$.function_name')) = 'generate_firm_blocks'");
  const migrateRun = async (apply) => {
    const c = await pool.getConnection(), lines = [];
    try { await migrate.run(c, { apply, log: (l) => lines.push(l) }); } catch (e) { lines.push(`NO-GO ${e.message}`); } finally { c.release(); }
    return lines.join('\n');
  };

  beforeAll(async () => {
    jest.useFakeTimers({ now: 0, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 6 });
    pool.pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    pool.withTransaction = (f, o) => withTransaction(pool, f, o);
    for (const n of ['log', 'info', 'warn', 'error']) jest.spyOn(console, n).mockImplementation(() => {});
  });
  beforeEach(async () => {
    clock(NOON);
    sun = hebcalFake(); global.fetch = sun.fetch;
    for (const t of ['firm_blocks', 'app_settings', 'app_settings_versions', 'scheduled_jobs', 'system_alerts']) await q(`DELETE FROM ${t}`);
    // the state production is in before the migration
    await q(`ALTER TABLE firm_blocks MODIFY COLUMN source ${migrate.OLD_TYPE} NOT NULL DEFAULT 'manual'`);
    await q('CREATE TABLE IF NOT EXISTS holidays (holiday_id INT PRIMARY KEY, holiday_name VARCHAR(255))');
    await q('DELETE FROM holidays');
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_closed_days', ?), ('firm_address', '[\"1 Main St\",\"Southfield, MI 48075\"]'), ('shabbos_lead_min', '40'), ('shabbos_end_min', '72')", [JSON.stringify(FIRM)]);
    await q(`INSERT INTO firm_blocks (block_start, block_end, label, source, generated_for, active) VALUES
      ('2026-12-18 16:22', '2026-12-19 18:14', 'Shabbos', 'shabbos', '2026-12-18', 1), ('2026-12-25 16:25', '2026-12-26 18:18', 'Shabbos', 'shabbos', '2026-12-25', 1),
      ('2027-04-21 19:41', '2027-04-24 21:37', 'Shabbos, Pesach I, Pesach II', 'yom_tov', '2027-04-21', 0), ('2027-02-03 13:00', '2027-02-03 15:00', 'Office move', 'manual', NULL, 1)`);
    service._reset(); closedHours._reset();
    firmConfig._test({ resetCache: true, db: pool });
    await firmConfig.ensureLoaded();
  });
  afterAll(async () => { firmConfig._test({ db: null, resetCache: true }); jest.useRealTimers(); global.fetch = realFetch; await pool.end(); });

  describe('the migration', () => {
    test('CHECK writes nothing; --apply does it all; again there is nothing left', async () => {
      const before = await blocks();
      expect(await migrateRun(false)).toMatch(/GO — CHECK passed, nothing written/);
      expect([await setting('firm_hours'), (await q('SHOW TABLES LIKE "holidays"')).length]).toEqual([null, 1]);
      expect(await migrateRun(true)).toMatch(/GO — ready for the closed-days editor/);
      expect(await blocks()).toEqual(before);
      expect(JSON.parse(await setting('firm_hours'))).toEqual([...Array(6).fill(['09:00', '18:00']), null]);
      expect(await setting('firm_calendars')).toBe('["jewish"]');
      expect(JSON.parse(await setting('firm_calendar_data'))).toMatchObject({ from: '2026-11-23', to: '2028-12-24', zip: '48075' });
      expect((await q("SELECT `key` k, is_editable e FROM app_settings WHERE `key` IN ('firm_hours', 'firm_calendar_data') ORDER BY `key`")).map((r) => [r.k, r.e])).toEqual([['firm_calendar_data', 0], ['firm_hours', 1]]);
      expect((await q('SHOW TABLES LIKE "holidays"')).length).toBe(0);
      expect((await q('SHOW FULL COLUMNS FROM firm_blocks LIKE "source"'))[0]).toMatchObject({ Type: migrate.NEW_TYPE, Null: 'NO', Default: 'manual', Comment: migrate.COMMENT });
      expect(await migrateRun(true)).toMatch(/GO — nothing left to do/);
    });
    test('stops before writing: a holiday table in use, a column it does not know, the source down', async () => {
      await q("INSERT INTO holidays VALUES (1, 'x')");
      expect(await migrateRun(true)).toMatch(/NO-GO holidays holds 1 rows/);
      await q('DELETE FROM holidays'); sun.down = true;
      expect(await migrateRun(true)).toMatch(/NO-GO .*could not be looked up/);
      sun.down = false; await q("ALTER TABLE firm_blocks MODIFY COLUMN source VARCHAR(20) NOT NULL DEFAULT 'manual'");
      expect(await migrateRun(true)).toMatch(/NO-GO firm_blocks.source is varchar/);
      expect(await setting('firm_hours')).toBe(null);
    });
    test('keeps what is already set', async () => {
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_hours', '[null,null,null,null,null,null,null]')");
      await migrateRun(true);
      expect(await setting('firm_hours')).toBe('[null,null,null,null,null,null,null]');
    });
  });

  describe('after it', () => {
    beforeEach(async () => { expect(await migrateRun(true)).toMatch(/GO — ready/); firmConfig.invalidate(); await firmConfig.ensureLoaded(); });

    test('a save stores the list, its history, the dates, the closures and the job', async () => {
      const v = await service.view(pool);
      const tisha = { id: 'tisha', name: 'Tisha B\'Av', effect: 'closed', when: { type: 'dates', from: '2027-08-12' } };
      const out = await service.save(pool, draft(v, { rules: [SHABBOS, CHRISTMAS, tisha], before: 18, hours: [null, ...v.hours.slice(1)] }), { was: v.stamp, by: 6 });
      expect(out.rules.map((r) => r.id)).toEqual(['shabbos', 'christmas', 'tisha']);
      expect(out.stamp).not.toBe(v.stamp);
      expect([await setting('shabbos_lead_min'), JSON.parse(await setting('firm_hours'))[0]]).toEqual(['18', null]);
      const hist = await q('SELECT setting_key k, old_value o, new_value n, changed_by b, changed_via via FROM app_settings_versions ORDER BY id');
      expect(hist.map((h) => [h.k, h.b, h.via])).toEqual([['firm_closed_days', 6, 'ui'], ['firm_hours', 6, 'ui'], ['shabbos_lead_min', 6, 'ui']]);
      expect(JSON.parse(hist[0].o)).toEqual(FIRM);
      const b = await blocks();
      // what is over stays; the manual row stays; the old generated ones that are not over are gone
      expect(b[0]).toMatchObject({ s: '2026-12-18T16:22', source: 'shabbos' });
      expect(b[1]).toEqual({ s: '2026-12-25T16:42', e: '2026-12-26T18:12', label: 'Shabbos', source: 'rule', active: 1 });
      expect(b.filter((x) => x.source === 'manual')).toEqual([{ s: '2027-02-03T13:00', e: '2027-02-03T15:00', label: 'Office move', source: 'manual', active: 1 }]);
      expect(b.filter((x) => /Pesach/.test(x.label) || x.source === 'yom_tov' || x.source === '')).toEqual([]);
      expect(b.find((x) => x.label === "Tisha B'Av")).toMatchObject({ s: '2027-08-12T00:00', e: '2027-08-13T00:00' });
      expect(b.filter((x) => x.source === 'rule').length).toBe(106);          // 105 Fridays and Tisha B'Av, to Dec 2028
      expect(await jobs()).toMatchObject([{ type: 'recurring', status: 'pending', recurrence_rule: '45 7 1 * *', scheduled_time: new Date('2027-01-01T07:45:00Z') }]);
      // in force at once
      expect((await calendar.isWorkday('2027-08-12T12:00:00')).workday).toBe(false);
      expect((await calendar.isWorkday('2027-04-22T12:00:00')).workday).toBe(true);
    });
    test('the night is stored only when it is not the usual one; a closed day taken off the list is told to IT', async () => {
      const said = async () => (await q("SELECT severity s, title t, message m FROM system_alerts WHERE kind = 'closed_day_removed' ORDER BY id")).map((r) => [r.s, r.t]);
      let v = await service.view(pool);
      v = await service.save(pool, draft(v, { rules: v.rules.filter((r) => r.id !== 'christmas') }), { was: v.stamp, by: 6 });
      expect([await setting('firm_night'), await said()]).toEqual([null, []]);                  // a quiet day is not a closed one
      v = await service.save(pool, draft(v, { night: [], rules: v.rules.map((r) => (r.id === 'shabbos' ? { ...r, effect: 'quiet' } : r)) }), { was: v.stamp, by: 6 });
      expect([await setting('firm_night'), v.night, await said()]).toEqual(['[]', [], [['error', 'No longer a closed day: Shabbos']]]);
      v = await service.save(pool, draft(v, { night: ['21:00', '08:00'] }), { was: v.stamp, by: 6 });
      expect([await setting('firm_night'), (await said()).length]).toEqual(['["21:00","08:00"]', 1]);
    });
    test('a holiday next to Shabbos is one closure, first day to last; the same save again changes nothing', async () => {
      const v = await service.view(pool);
      const a = await service.save(pool, draft(v), { was: v.stamp, by: 6 });
      const b = await blocks();
      expect(b.find((x) => /Pesach I,/.test(x.label))).toMatchObject({ s: '2027-04-21T20:20', e: '2027-04-24T22:12', label: 'Pesach I, Pesach II, Shabbos' });
      await service.save(pool, draft(a), { was: a.stamp, by: 6 });
      expect(await blocks()).toEqual(b);
      expect((await q('SELECT * FROM app_settings_versions')).length).toBe(0);
      expect((await jobs()).length).toBe(1);
    });
    test('a save stores the dates it looked up, when none were there', async () => {
      await q("DELETE FROM app_settings WHERE `key` = 'firm_calendar_data'");
      const v = await service.view(pool);
      expect(await setting('firm_calendar_data')).toBe(null);
      await service.save(pool, draft(v), { was: v.stamp, by: 6 });
      expect(JSON.parse(await setting('firm_calendar_data'))).toMatchObject({ to: '2028-12-24', zip: '48075' });
    });
    test('two people: the second is told, and nothing of theirs is written', async () => {
      const v = await service.view(pool);
      const both = await Promise.allSettled([1, 2].map((n) => service.save(pool, draft(v, { before: 10 + n }), { was: v.stamp, by: n })));
      expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(both.find((r) => r.status === 'rejected').reason).toMatchObject({ httpStatus: 409, code: 'LIST_CHANGED' });
      const won = both[0].status === 'fulfilled' ? 1 : 2;
      expect(await setting('shabbos_lead_min')).toBe(String(10 + won));
      expect((await q('SELECT changed_by b FROM app_settings_versions')).map((r) => r.b)).toEqual([won]);
      expect((await blocks()).find((x) => x.source === 'rule').s).toBe(`2026-12-25T16:${50 - won}`);
    });
    test('a write that fails part way leaves everything as it was', async () => {
      const v = await service.view(pool), was = await blocks();
      await q('RENAME TABLE scheduled_jobs TO scheduled_jobs_away');
      try { await expect(service.save(pool, draft(v, { rules: [CHRISTMAS] }), { was: v.stamp, by: 6 })).rejects.toThrow(/scheduled_jobs/); } finally { await q('RENAME TABLE scheduled_jobs_away TO scheduled_jobs'); }
      expect([await blocks(), (await service.view(pool)).stamp, (await q('SELECT * FROM app_settings_versions')).length]).toEqual([was, v.stamp, 0]);
    });
    test('a list nobody can read is not replaced by an empty one', async () => {
      await q("UPDATE app_settings SET `value` = '[{' WHERE `key` = 'firm_closed_days'"); await q("DELETE FROM app_settings WHERE `key` = 'firm_closed_days_last_good'");
      firmConfig.invalidate(); await firmConfig.ensureLoaded(); const was = await blocks();
      const v = await service.view(pool);
      expect([v.rules, !!v.broken]).toEqual([[], true]);
      await expect(service.save(pool, draft(v), { was: v.stamp, by: 6 })).rejects.toMatchObject({ httpStatus: 400, code: 'EMPTY_OVER_BROKEN' });
      expect([await setting('firm_closed_days'), await blocks()]).toEqual(['[{', was]);
      await service.save(pool, draft(v, { rules: [SHABBOS], calendars: [] }), { was: v.stamp, by: 6 });
      expect((await blocks()).filter((b) => b.source === 'rule').length).toBe(105);
    });
    test('no rules at all: no closures, and the next save finds an open firm', async () => {
      const v = await service.view(pool);
      const out = await service.save(pool, draft(v, { rules: [], calendars: [] }), { was: v.stamp, by: 6 });
      expect([out.days, (await blocks()).filter((b) => b.source === 'rule')]).toEqual([{}, []]);
    });
    test('the monthly job reaches further and replaces the closures; it keeps the one that is running', async () => {
      const v = await service.view(pool);
      await service.save(pool, draft(v), { was: v.stamp, by: 6 });
      clock('2027-04-23T03:45');                                             // the second day of Pesach
      expect(await fns.generate_firm_blocks({}, pool)).toMatchObject({ from: '2027-03-23', to: '2029-04-23' });
      const b = await blocks();
      expect(b.filter((x) => /Pesach I,/.test(x.label) && x.s < '2028')).toMatchObject([{ s: '2027-04-21T20:20', e: '2027-04-24T22:12' }]);
      expect(b[b.length - 1].s > '2029-04-01').toBe(true);
      expect(b.find((x) => x.s.startsWith('2027-01-01'))).toBeTruthy();       // over: kept
      expect(new Set(b.filter((x) => x.source === 'rule').map((x) => x.s)).size).toBe(b.filter((x) => x.source === 'rule').length);
    });
    test('the job starts over when the list is saved while it was looking the dates up', async () => {
      const v = await service.view(pool);
      let once = true; const f = sun.fetch;
      global.fetch = async (u) => { if (once) { once = false; await service.save(pool, draft(v, { rules: [SHABBOS] }), { was: v.stamp, by: 6 }); } return f(u); };
      await service.refresh(pool);
      expect((await blocks()).filter((x) => /Pesach/.test(x.label))).toEqual([]);
    });
  });
});
