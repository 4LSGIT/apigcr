// tests/firmTime.lane2b.test.js
//
/**
 * Tenancy T8d-2b — services/timezoneService.js and the modules that imported
 * its FIRM_TZ constant now read the zone per call (lib/firmTime.js firmTz()).
 *
 *  1. TENANT 1 UNCHANGED: tests/helpers/firmTimeCapture2b.js — one call per
 *     kind of use, at fixed instants around 2026-03-08 and 2026-11-01 — gives
 *     exactly tests/fixtures/firmTime2b.golden.json, which the SAME helper
 *     wrote on the commit before this lane (a2e4e62, module-scope constant),
 *     with env FIRM_TIMEZONE unset. Checked here with env unset, env set to
 *     the default, with no ambient and inside the implicit tenant's ambient.
 *  2. A SECOND TENANT (Asia/Jerusalem — a stand-in zone, nobody's config)
 *     gets ITS zone from the same calls in its ambient, the first firm's zone
 *     appears nowhere in its output, and tenant 1's output beside it is still
 *     the golden one.
 *  3. With no valid row the second tenant gets a coded throw from every one
 *     of those modules, never a default.
 *  4. Nothing is kept: a changed row is the next call's answer; and no file
 *     of the lane still names the old constant or reads the env var.
 *
 * No pool is opened: the settings handle is a fake injected through
 * firmConfig's own seam, the one db the capture passes is a recorder.
 *
 * Run:  npx jest --maxWorkers=2 tests/firmTime.lane2b.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('base64');

const fs = require('fs');
const path = require('path');
const GOLDEN = require('./fixtures/firmTime2b.golden.json');

const REAL_ONLY_DATE = ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance', 'hrtime'];
const setNow = (iso) => jest.setSystemTime(new Date(iso));

let envBackup;
beforeEach(() => {
  envBackup = process.env.FIRM_TIMEZONE;
  delete process.env.FIRM_TIMEZONE;
  jest.useFakeTimers({ doNotFake: REAL_ONLY_DATE, now: new Date('2026-01-01T00:00:00Z') });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  if (envBackup === undefined) delete process.env.FIRM_TIMEZONE; else process.env.FIRM_TIMEZONE = envBackup;
});

function load() {
  jest.resetModules();
  const tenant = require('../lib/tenant');
  const fc = require('../lib/firmConfig');
  const { capture } = require('./helpers/firmTimeCapture2b');
  return { tenant, fc, capture, one: tenant.implicit() };
}
const settingsDb = (zone) => ({ query: async () => [zone === undefined ? [] : [{ key: 'firm_timezone', value: zone }]] });

// ═══ 1. tenant 1 ══════════════════════════════════════════════════════════

describe('tenant 1 is unchanged: the capture equals what the commit before the lane produced', () => {
  test('env unset, no ambient (a one-tenant process)', async () => {
    const m = load();
    expect(await m.capture(setNow)).toEqual(GOLDEN);
  });

  test('env unset, inside the implicit tenant\'s ambient', async () => {
    const m = load();
    expect(await m.tenant.run(m.one, () => m.capture(setNow))).toEqual(GOLDEN);
  });

  test('env set to the zone the default names', async () => {
    process.env.FIRM_TIMEZONE = 'America/Detroit';
    const m = load();
    expect(await m.capture(setNow)).toEqual(GOLDEN);
  });

  test('a row holding the same zone', async () => {
    const m = load();
    m.fc._test({ db: settingsDb('America/Detroit'), resetCache: true });
    await m.fc.prime();
    expect(await m.capture(setNow)).toEqual(GOLDEN);
  });

  test('the golden file is the real thing: both clock changes are in it', () => {
    expect(GOLDEN.utcToLocal).toContain('2026-03-08T01:59:00.000-05:00');
    expect(GOLDEN.utcToLocal).toContain('2026-03-08T03:00:00.000-04:00');
    expect(GOLDEN.utcToLocal).toContain('2026-11-01T01:59:00.000-04:00');
    expect(GOLDEN.utcToLocal).toContain('2026-11-01T01:00:00.000-05:00');
    expect(GOLDEN.reminders).toContain('2026-03-07T13:00:00.000Z');   // 08:00 EST
    expect(GOLDEN.reminders).toContain('2026-03-08T12:00:00.000Z');   // 08:00 EDT
    expect(GOLDEN.gcalTime[0].timeZone).toBe('America/Detroit');
    expect(GOLDEN.firmToday[0]).toBe('2026-03-07');                    // 04:30Z is still the 7th in the office
  });

  test('env naming another zone moves every kind of output (the calls really read it, per call)', async () => {
    process.env.FIRM_TIMEZONE = 'Asia/Tokyo';
    const m = load();
    const got = await m.capture(setNow);
    for (const k of Object.keys(GOLDEN)) {
      if (k === 'gcalDate' || k === 'birthdaysAt') continue;           // zone-free by construction
      expect([k, JSON.stringify(got[k]) === JSON.stringify(GOLDEN[k])]).toEqual([k, false]);
    }
    expect(JSON.stringify(got)).not.toContain('America/Detroit');
  });
});

// ═══ 2–3. a second tenant ═════════════════════════════════════════════════

describe('a second tenant', () => {
  async function two(zone) {
    const m = load();
    m.two = m.tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    m.fc._test({ db: settingsDb(zone), tenant: m.two });
    m.fc._test({ db: settingsDb(undefined), tenant: m.one });
    await m.fc.prime(m.two);
    await m.fc.prime(m.one);
    return m;
  }

  test('its zone at every captured site; the first firm\'s zone nowhere; tenant 1 beside it unchanged', async () => {
    const m = await two('Asia/Jerusalem');
    const got = await m.tenant.run(m.two, () => m.capture(setNow));
    expect(JSON.stringify(got)).not.toContain('America/');
    // the conversions
    expect(got.utcToLocal[0]).toBe('2026-03-08T06:30:00.000+02:00');
    expect(got.utcToLocal[8]).toBe('2026-07-01T15:00:00.000+03:00');
    expect(got.nowLocal[8]).toBe('2026-07-01T15:00:00.000+03:00');
    expect(got.localToUTC[5]).toBe('2026-07-01T06:00:00.000Z');       // 09:00 in Jerusalem (summer, +03)
    expect(got.parseUserDateTime[5]).toBe('2026-07-01T06:00:00.000Z');
    // the calendar and the slot grid
    expect(got.gcalTime.map((t) => t.timeZone)).toEqual(Array(6).fill('Asia/Jerusalem'));
    expect(got.slotMs[5]).toBe(Date.parse('2026-07-01T06:00:00Z'));
    expect(got.slots[0][0]).toBe('2026-03-08 07:00');                  // 05:00Z is 07:00 there, not midnight
    // a reminder: 08:00 there
    expect(got.reminders[0]).toBe('2026-03-07T06:00:00.000Z');
    expect(got.reminders).toContain('2026-07-01T05:00:00.000Z');
    // "today"
    expect(got.firmToday[0]).toBe('2026-03-08');                       // 04:30Z is already the 8th there
    expect(got.stampDate[0]).toBe('March 8, 2026');
    expect(got.issueFiled[0]).toBe('Mar 8, 2026');
    expect(got.birthdays[0]).toEqual(['0308', '0309']);
    // every zone-bearing kind differs from tenant 1's
    for (const k of Object.keys(GOLDEN)) {
      if (k === 'gcalDate' || k === 'birthdaysAt') continue;
      expect([k, JSON.stringify(got[k]) === JSON.stringify(GOLDEN[k])]).toEqual([k, false]);
    }
    // and tenant 1, in the same process, is still the golden output
    expect(await m.tenant.run(m.one, () => m.capture(setNow))).toEqual(GOLDEN);
  });

  test('no valid row → FIRM_TZ_UNSET from each module, never a default; no ambient → NO_TENANT', async () => {
    process.env.FIRM_TIMEZONE = 'America/Chicago';
    const m = await two(undefined);
    const tz = require('../services/timezoneService');
    const sites = {
      'timezoneService.utcToLocal': () => tz.utcToLocal(new Date(0)),
      'timezoneService.localToUTC': () => tz.localToUTC(new Date(0)),
      'timezoneService.nowLocal': () => tz.nowLocal(),
      'timezoneService.parseUserDateTime': () => tz.parseUserDateTime('2026-03-08 10:00:00'),
      'gcalService._normalizeTime': () => require('../services/gcalService')._normalizeTime('2026-03-08T10:00:00'),
      'availabilityService.localStrToMs': () => require('../services/availabilityService').localStrToMs('2026-03-08 10:00'),
      'availabilityService.walkSlots': () => require('../services/availabilityService').walkSlots([{ start: 0, end: 3600000 }], { lengthMin: 30, granularityMin: 30 }),
      'esignPrefillLists.firmToday': () => require('../services/esignPrefillLists').firmToday(new Date(0)),
      'contactService.birthdayDays': () => require('../services/contactService').birthdayDays('next7'),
      'taskService.fmtStampDate': () => { const v = require('../services/taskService').fmtStampDate(new Date(0)); if (/1970|1969/.test(v) && !/^19(69|70)-/.test(v)) throw Object.assign(new Error('rendered a date'), { code: 'RENDERED' }); const e = new Error('swallowed'); e.code = 'SWALLOWED'; throw e; },
      'issueReportService.buildReplyEmail': () => require('../services/issueReportService').buildReplyEmail({ id: 1, kind: 'bug', note: 'n', createdAt: '2026-03-08T04:30:00Z', outcome: { label: 'x', text: '' } }),
    };
    const inTwo = {}; const bare = {};
    for (const [name, fn] of Object.entries(sites)) {
      try { m.tenant.run(m.two, fn); inTwo[name] = 'returned'; } catch (err) { inTwo[name] = err.code || err.message; }
      try { fn(); bare[name] = 'returned'; } catch (err) { bare[name] = err.code || err.message; }
    }
    const want = Object.fromEntries(Object.keys(sites).map((k) => [k, 'FIRM_TZ_UNSET']));
    // fmtStampDate has its own try/catch that falls back to the raw date text
    // (pre-existing): it must not have RENDERED a date in some zone.
    want['taskService.fmtStampDate'] = 'SWALLOWED';
    expect(inTwo).toEqual(want);
    const wantBare = Object.fromEntries(Object.keys(sites).map((k) => [k, 'NO_TENANT']));
    wantBare['taskService.fmtStampDate'] = 'SWALLOWED';
    expect(bare).toEqual(wantBare);
    // the async site: the reminder is not scheduled, the throw reaches the caller
    const db = { query: jest.fn(async () => [{ insertId: 1 }]) };
    await expect(m.tenant.run(m.two, () => require('../services/taskService').scheduleDueReminder(db, 1, '2026-07-01'))).rejects.toMatchObject({ code: 'FIRM_TZ_UNSET' });
    expect(db.query).not.toHaveBeenCalled();
  });

  test('a changed row is the next call\'s answer — nothing in these modules kept the zone', async () => {
    const m = load();
    m.two = m.tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    const db = { rows: [{ key: 'firm_timezone', value: 'Asia/Jerusalem' }], query: async () => [db.rows] };
    m.fc._test({ db, tenant: m.two });
    await m.fc.prime(m.two);
    const tz = require('../services/timezoneService');
    const gcal = require('../services/gcalService');
    const read = () => m.tenant.run(m.two, () => [tz.utcToLocal(new Date('2026-07-01T12:00:00Z')).toISO(), gcal._normalizeTime('2026-07-01T09:00:00').timeZone]);
    expect(read()).toEqual(['2026-07-01T15:00:00.000+03:00', 'Asia/Jerusalem']);
    db.rows = [{ key: 'firm_timezone', value: 'Asia/Tokyo' }];
    await m.fc.prime(m.two);
    expect(read()).toEqual(['2026-07-01T21:00:00.000+09:00', 'Asia/Tokyo']);
  });
});

// ═══ 4. the lane's files ══════════════════════════════════════════════════

describe('the lane\'s files', () => {
  const FILES = [
    'services/timezoneService.js',
    'lib/internal_functions/events.js', 'lib/internal_functions/inbound.js',
    'routes/api.appts.js', 'routes/availabilityAdmin.js', 'routes/booking.js', 'routes/manage.js',
    'services/apptService.js', 'services/availabilityService.js', 'services/caseEventService.js', 'services/contactService.js',
    'services/courtExecutor.js', 'services/entityCommsService.js', 'services/esignPrefillLists.js', 'services/esignPrefillService.js',
    'services/eventService.js', 'services/gcalService.js', 'services/issueReportService.js', 'services/portalCallbackService.js',
    'services/taskService.js', 'services/videoService.js',
  ];
  const src = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  test('none names the old constant, reads the env var, or keeps firmTz() at module scope', () => {
    expect(FILES).toHaveLength(21);
    for (const rel of FILES) {
      const code = src(rel);
      expect([rel, /\bFIRM_TZ\b/.test(code)]).toEqual([rel, false]);
      expect([rel, /process\.env\.FIRM_TIMEZONE/.test(code)]).toEqual([rel, false]);
      expect([rel, /^const \{ firmTz \}\s*= require\('(\.\.\/lib\/firmTime|\.\.\/firmTime)'\);$/m.test(code)]).toEqual([rel, true]);
      // no zone is spelled out in code: a literal would be the first firm's zone for every tenant
      const codeLines = code.split('\n').filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).map((l) => l.replace(/\s\/\/ .*$/, ''));
      const literals = codeLines.filter((l) => /['"`](America|US|Asia|Europe|Africa|Australia|Pacific|Etc)\/[A-Za-z_]+['"`]|['"`]EST5EDT['"`]/.test(l));
      expect([rel, literals]).toEqual([rel, []]);
      // a call at column 0 would be evaluated at load — one tenant's zone for the whole process
      const atLoad = code.split('\n').filter((l) => /^\S/.test(l) && /firmTz\(\)/.test(l) && !/^(\/\/|\/\*|\*|async function|function) ?/.test(l) && !/=>/.test(l));
      expect([rel, atLoad]).toEqual([rel, []]);
    }
  });

  test('timezoneService exports no zone constant, and nothing in the app asks it for one', () => {
    jest.resetModules();
    expect(Object.keys(require('../services/timezoneService')).sort()).toEqual(['formatLocal', 'localToUTC', 'nowLocal', 'parseUserDateTime', 'utcToLocal']);
    const walk = (dir) => fs.readdirSync(path.join(__dirname, '..', dir), { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name.endsWith('.js') ? [`${dir}/${e.name}`] : []));
    const askers = [...walk('lib'), ...walk('routes'), ...walk('services'), ...walk('startup'), 'server.js']
      .filter((rel) => /\{[^}]*\bFIRM_TZ\b[^}]*\}\s*=\s*require\([^)]*timezoneService/.test(src(rel)) || /timezoneService['"]\)\.FIRM_TZ/.test(src(rel)));
    expect(askers).toEqual([]);
  });
});
