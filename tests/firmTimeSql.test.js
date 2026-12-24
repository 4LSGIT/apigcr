// tests/firmTimeSql.test.js
//
/**
 * Tenancy T8d-2e — the nine SQL statements that convert to the firm's zone
 * take it as a BOUND PARAMETER from lib/firmTime.js firmTz() at call time;
 * none spells a zone. No database: the statements are read from the source
 * (tests/helpers/firmTimeSqlSites.js) and the two assembled ones are run
 * against a recorder. The engine's half — that the bound form writes the same
 * wall clock the spelled form did — is tests/firmTimeSql.mysql.test.js.
 *
 *  1. Nine CONVERT_TZ fragments in six files, each with `?` as its zone.
 *  2. The five statements written in one piece: as many placeholders as
 *     parameters, and firmTz() sits at the zone placeholder's position.
 *  3. petitionIntake's UPDATE (a spliced file date): the splice and its
 *     parameter list keep step on both branches.
 *  4. logService.createLogEntry, both forms, for tenant 1 and for a second
 *     tenant: placeholder count == parameter count, the zone at the zone
 *     placeholder, the caller's instant before it.
 *  (caseService.createCase's per-column splice: tests/customFields.s6.test.js,
 *  whose fake refuses an INSERT whose placeholders and parameters differ.)
 *
 * Run:  npx jest --maxWorkers=2 tests/firmTimeSql.test.js
 */
'use strict';

const { FILES, fragments, queries, bindings } = require('./helpers/firmTimeSqlSites');

const one = (s) => s.replace(/\s+/g, ' ').trim();

describe('the statements, read from the source', () => {
  test('nine CONVERT_TZ fragments in six files, and every one takes the zone as a placeholder', () => {
    const got = Object.fromEntries(FILES.map((f) => [f, fragments(f).reduce((n, s) => n + (s.match(/CONVERT_TZ\(/g) || []).length, 0)]));
    expect(got).toEqual({
      'routes/logs.js': 1, 'services/emailIngestService.js': 1, 'services/logService.js': 2,
      'services/intakeService.js': 2, 'services/petitionIntakeService.js': 2, 'services/caseService.js': 1,
    });
    for (const f of FILES) {
      for (const s of fragments(f)) {
        expect(() => bindings(s)).not.toThrow();
        expect([f, bindings(s).zoneAt.length]).toEqual([f, (s.match(/CONVERT_TZ\(/g) || []).length]);
        expect([f, /America|EST5EDT|Detroit|New_York/.test(s)]).toEqual([f, false]);
      }
    }
  });

  test('the five statements written in one piece: placeholders == parameters, firmTz() at the zone\'s position', () => {
    const whole = FILES.flatMap((f) => queries(f).filter((q) => q.holes.length === 0).map((q) => ({ f, ...q })));
    expect(whole.map((q) => q.f)).toEqual(['routes/logs.js', 'services/emailIngestService.js', 'services/intakeService.js', 'services/intakeService.js', 'services/petitionIntakeService.js']);
    for (const q of whole) {
      const b = bindings(q.sql);
      expect([q.f, q.elements.some((e) => e.startsWith('...'))]).toEqual([q.f, false]);
      expect([q.f, b.placeholders]).toEqual([q.f, q.elements.length]);
      expect(b.zoneAt).toHaveLength(1);
      expect([q.f, q.elements.map((e, i) => (e === 'firmTz()' ? i : -1)).filter((i) => i >= 0)]).toEqual([q.f, b.zoneAt]);
    }
  });

  test('petitionIntake\'s spliced file date: text and parameters keep step on both branches', () => {
    const [q] = queries('services/petitionIntakeService.js').filter((x) => x.holes.length);
    expect(q.holes).toEqual(['fileDateSql']);
    const [before, after] = q.sql.split('${fileDateSql}');
    const at = q.elements.indexOf('...fileDateParam');
    expect(at).toBeGreaterThan(-1);
    expect((before.match(/\?/g) || []).length).toBe(at);
    expect((after.match(/\?/g) || []).length).toBe(q.elements.length - at - 1);
    expect(q.elements.filter((e) => e.startsWith('...'))).toHaveLength(1);
    // the pair: one placeholder and one parameter either way
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'services/petitionIntakeService.js'), 'utf8');
    expect(src).toContain(`const fileDateSql = fileDate ? "?" : "CONVERT_TZ(NOW(), 'UTC', ?)";`);
    expect(src).toContain('const fileDateParam = fileDate ? [fileDate] : [firmTz()];');
    expect(bindings(`CONVERT_TZ(NOW(), 'UTC', ?)`)).toEqual({ placeholders: 1, zoneAt: [0] });
  });

  test('the reader itself: a spelled zone is refused, placeholders are counted in order', () => {
    expect(() => bindings("VALUES (?, CONVERT_TZ(NOW(), 'UTC', 'America/New_York'))")).toThrow(/do not take the zone/);
    expect(() => bindings('VALUES (?, CONVERT_TZ(NOW(), @@session.time_zone, \'EST5EDT\'))')).toThrow(/do not take the zone/);
    expect(bindings("VALUES (?, CONVERT_TZ(?, '+00:00', ?), ?, CONVERT_TZ(NOW(), 'UTC', ?))")).toEqual({ placeholders: 5, zoneAt: [2, 4] });
  });
});

describe('logService.createLogEntry on a recorder', () => {
  let envBackup;
  beforeEach(() => {
    envBackup = process.env.FIRM_TIMEZONE;
    delete process.env.FIRM_TIMEZONE;
    jest.resetModules();
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (envBackup === undefined) delete process.env.FIRM_TIMEZONE; else process.env.FIRM_TIMEZONE = envBackup;
  });
  const recorder = () => {
    const calls = [];
    return { calls, query: async (sql, params) => { calls.push({ sql: one(sql), params }); return [{ insertId: 5, affectedRows: 1 }]; } };
  };
  const ENTRY = { type: 'note', link_type: 'contact', link_id: '7', by: 3, data: '{"a":1}', subject: 's', message: 'm', direction: 'incoming' };

  test('no date: NOW() converted to the bound zone; one placeholder per parameter', async () => {
    const { createLogEntry } = require('../services/logService');
    const db = recorder();
    await createLogEntry(db, ENTRY);
    const { sql, params } = db.calls[0];
    expect(sql).toContain('VALUES (?, CONVERT_TZ(NOW(), @@session.time_zone, ?), ?, ?, ?,');
    const b = bindings(sql);
    expect(b.placeholders).toBe(params.length);
    expect(b.zoneAt).toEqual([1]);
    expect(params.slice(0, 5)).toEqual(['note', 'America/Detroit', '7', 'contact', '7']);
  });

  test('a date: the caller\'s instant, then the zone; one placeholder per parameter', async () => {
    const { createLogEntry } = require('../services/logService');
    const db = recorder();
    await createLogEntry(db, { ...ENTRY, date: new Date('2026-11-01T05:59:00Z') });
    const { sql, params } = db.calls[0];
    expect(sql).toContain("VALUES (?, CONVERT_TZ(?, '+00:00', ?), ?, ?, ?,");
    const b = bindings(sql);
    expect(b.placeholders).toBe(params.length);
    expect(b.zoneAt).toEqual([2]);
    expect(params.slice(0, 6)).toEqual(['note', '2026-11-01 05:59:00', 'America/Detroit', '7', 'contact', '7']);
  });

  test('an unparseable date falls back to NOW() with ONE log_date parameter', async () => {
    const { createLogEntry } = require('../services/logService');
    const db = recorder();
    await createLogEntry(db, { ...ENTRY, date: 'last tuesday' });
    const { sql, params } = db.calls[0];
    expect(bindings(sql)).toEqual({ placeholders: params.length, zoneAt: [1] });
    expect(params[1]).toBe('America/Detroit');
  });

  test('env names the zone for tenant 1; a second tenant binds its own; without a row it writes nothing', async () => {
    process.env.FIRM_TIMEZONE = 'America/Chicago';
    const tenant = require('../lib/tenant');
    const fc = require('../lib/firmConfig');
    const { createLogEntry } = require('../services/logService');
    const db = recorder();
    await createLogEntry(db, ENTRY);
    expect(db.calls[0].params[1]).toBe('America/Chicago');

    const two = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    const rows = { v: [{ key: 'firm_timezone', value: 'Asia/Jerusalem' }] };
    fc._test({ db: { query: async () => [rows.v] }, tenant: two });
    await fc.prime(two);
    await tenant.run(two, () => createLogEntry(db, { ...ENTRY, date: '2026-07-01 12:00:00' }));
    expect(db.calls[1].params.slice(0, 3)).toEqual(['note', '2026-07-01 12:00:00', 'Asia/Jerusalem']);
    await tenant.run(tenant.implicit(), () => createLogEntry(db, ENTRY));
    expect(db.calls[2].params[1]).toBe('America/Chicago');

    rows.v = [];
    await fc.prime(two);
    await expect(tenant.run(two, () => createLogEntry(db, ENTRY))).rejects.toMatchObject({ code: 'FIRM_TZ_UNSET' });
    expect(db.calls).toHaveLength(3);
  });
});
