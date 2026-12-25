// tests/firmTime.lane2d.test.js
//
/**
 * Tenancy T8d-2d — the functions that read env FIRM_TIMEZONE each time they
 * ran now ask lib/firmTime.js firmTz() instead: the same value for tenant 1,
 * another tenant's own zone in its ambient.
 *
 *  1. TENANT 1 UNCHANGED: tests/helpers/firmTimeCapture2d.js — one call per
 *     kind of use, at fixed instants around 2026-03-08 and 2026-11-01 — gives
 *     exactly tests/fixtures/firmTime2d.golden.json, which the SAME helper
 *     wrote on the commit before this lane (a2e4e62, env read in place), with
 *     env FIRM_TIMEZONE unset (the same bytes under TZ=UTC and the machine's
 *     own zone). Checked here with env unset, env set to the default, a row
 *     holding the default, with no ambient and inside tenant 1's ambient.
 *     ONE ROW IS NOT a2e4e62's: `waitUntil`. On that commit the wait_until_time
 *     step returned its wall time read as UTC ("09:00 America/Detroit" →
 *     …T09:00:00.000Z) — a bug of its own, older than the lane, which the
 *     golden row pinned faithfully. The step now returns the instant of 09:00
 *     in the zone, so the row was re-derived by hand: 13:00Z while Detroit is
 *     on EDT, 14:00Z on EST, on the same days as before. What the row is here
 *     to show is unchanged — the default zone decides the answer. The step's
 *     own suite is tests/waitUntilTime.test.js.
 *  2. A SECOND TENANT (Asia/Jerusalem — a stand-in zone, nobody's config)
 *     gets ITS zone from the same calls in its ambient, the first firm's zone
 *     appears nowhere in its output, and tenant 1's output beside it is still
 *     the golden one.
 *  3. With no valid row the second tenant gets a coded throw from every one
 *     of those modules, never a default, never env.
 *  4. Nothing is kept: a changed row is the next call's answer; and no file
 *     of the lane reads the env var or calls firmTz() at module scope.
 *
 * No pool is opened: the settings handle is a fake injected through
 * firmConfig's own seam, every db the capture passes is a recorder.
 *
 * Run:  npx jest --maxWorkers=2 tests/firmTime.lane2d.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('base64');

const fs = require('fs');
const path = require('path');
const GOLDEN = require('./fixtures/firmTime2d.golden.json');

const REAL_ONLY_DATE = ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance', 'hrtime'];
const setNow = (iso) => jest.setSystemTime(new Date(iso));

let envBackup;
beforeEach(() => {
  envBackup = process.env.FIRM_TIMEZONE;
  delete process.env.FIRM_TIMEZONE;
  jest.useFakeTimers({ doNotFake: REAL_ONLY_DATE, now: new Date('2026-01-01T00:00:00Z') });
  jest.spyOn(console, 'log').mockImplementation(() => {});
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
  const { capture } = require('./helpers/firmTimeCapture2d');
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
    expect(GOLDEN.ctaExpires).toContain('Mar 8, 2026 at 1:59 AM EST');
    expect(GOLDEN.ctaExpires).toContain('Mar 8, 2026 at 3:00 AM EDT');
    expect(GOLDEN.ctaExpires).toContain('Nov 1, 2026 at 1:59 AM EDT');
    expect(GOLDEN.ctaExpires).toContain('Nov 1, 2026 at 1:00 AM EST');
    expect(GOLDEN.digestSlot[0]).toBe('2026-03-07T13:30:00.000Z');     // 08:30 EST, on the office's date (the 7th)
    expect(GOLDEN.digestSlot[1]).toBe('2026-03-08T12:30:00.000Z');     // 08:30 EDT
    expect(GOLDEN.crashStart[0]).toBe('2026-03-07T05:00:00.000Z');     // midnight EST
    expect(GOLDEN.crashStart[8]).toBe('2026-07-01T04:00:00.000Z');     // midnight EDT
    expect(GOLDEN.leadsZone).toBe('America/Detroit');
    expect(Object.keys(GOLDEN).sort()).toEqual(['courtSummary', 'crashDay', 'crashStart', 'ctaExpires', 'ctaExpiresIso', 'digestDay', 'digestSlot', 'digestSlotEdge', 'keyRevoked', 'leadSummary', 'leadsZone', 'waitUntil']);
  });

  test('env naming another zone moves every kind of output (the calls really read it, per call)', async () => {
    process.env.FIRM_TIMEZONE = 'Asia/Tokyo';
    const m = load();
    const got = await m.capture(setNow);
    for (const k of Object.keys(GOLDEN)) {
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
    expect(JSON.stringify(got)).not.toMatch(/E[SD]T/);
    // an instant rendered for a person
    expect(got.ctaExpires[0]).toBe('Mar 8, 2026 at 6:30 AM GMT+2');
    expect(got.ctaExpiresIso[8]).toBe('Jul 1, 2026 at 3:00 PM GMT+3');
    expect(got.keyRevoked[8]).toBe('Jul 1, 2026 3:00 PM GMT+3');
    expect(got.leadSummary[0]).toEqual(['Website leads Mar 1 – Mar 8, 2026: 1 lead, 0 dropped as spam', 'Sun Mar 8, 6:30 AM']);
    expect(got.courtSummary[0]).toEqual(['Mar 1 – Mar 8, 2026', '2026-03-08 06:30 GMT+2']);
    // the digest slot: 08:30 there, on its own date
    expect(got.digestSlot[0]).toBe('2026-03-08T06:30:00.000Z');
    expect(got.digestSlot[8]).toBe('2026-07-01T05:30:00.000Z');
    expect(got.digestDay[0]).toBe(true);                               // 04:30Z is already Sunday there
    // "today" and its start
    expect(got.crashDay[0]).toBe('2026-03-08');
    expect(got.crashStart[0]).toBe('2026-03-07T22:00:00.000Z');
    expect(got.leadsZone).toBe('Asia/Jerusalem');
    // the default zone of a wait step: 07:00Z is 09:00 there (UTC+2), so the next 09:00 is tomorrow's, 07:00Z again
    expect(got.waitUntil[2]).toBe('2026-03-09T07:00:00.000Z');
    // every kind differs from tenant 1's
    for (const k of Object.keys(GOLDEN)) {
      expect([k, JSON.stringify(got[k]) === JSON.stringify(GOLDEN[k])]).toEqual([k, false]);
    }
    // and tenant 1, in the same process, is still the golden output
    expect(await m.tenant.run(m.one, () => m.capture(setNow))).toEqual(GOLDEN);
  });

  test('no valid row → FIRM_TZ_UNSET from each module, never a default; no ambient → NO_TENANT', async () => {
    process.env.FIRM_TIMEZONE = 'America/Chicago';
    const m = await two(undefined);
    const db = { query: jest.fn(async () => [[]]) };
    const transient = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const sites = {
      'ctaLinks.fmtFirmTime': () => require('../lib/ctaLinks').fmtFirmTime(new Date(0)),
      'keySelfRevoke.buildEmail': () => require('../routes/api.keySelfRevoke').buildEmail({ kind: 'session_key', key: { id: 1, label: 'l', key_prefix: 'p' }, at: new Date(0) }),
      'followupDigestService.slotFor': () => require('../services/followupDigestService').slotFor({}, new Date(0), { defaultDays: 'Thursday', defaultTime: '08:30' }),
      'leadSummary.build': () => require('../lib/internal_functions/leadSummary').__buildLeadSummary({ items: [], days: 7, now: new Date(0) }),
      'court.buildSummary': () => require('../lib/internal_functions/court').__buildCourtSummaryHtml([], { days: 7 }),
      'followupExpiryService.crashGrade': () => require('../services/followupExpiryService').crashGrade(db, transient, new Date(0)),
      'leadsService.getLeads': () => require('../services/leadsService').getLeads(db, { days: 7, now: new Date(0) }),
      'timing.wait_until_time': () => require('../lib/internal_functions/timing').wait_until_time({ time: '09:00', nextStep: 2 }),
    };
    const inTwo = {}; const bare = {};
    for (const [name, fn] of Object.entries(sites)) {
      try { await m.tenant.run(m.two, fn); inTwo[name] = 'returned'; } catch (err) { inTwo[name] = err.code || err.message; }
      try { await fn(); bare[name] = 'returned'; } catch (err) { bare[name] = err.code || err.message; }
    }
    // the key-revoked notice is still written (T8d-3): its time is UTC and says so — tests/tenantZoneSwallows.test.js
    expect(inTwo).toEqual({ ...Object.fromEntries(Object.keys(sites).map((k) => [k, 'FIRM_TZ_UNSET'])), 'keySelfRevoke.buildEmail': 'returned' });
    expect(bare).toEqual(Object.fromEntries(Object.keys(sites).map((k) => [k, 'NO_TENANT'])));
    expect(db.query).not.toHaveBeenCalled();                           // nothing was read or written on a guessed zone
    // a step that NAMES its zone never asks for the firm's
    await expect(m.tenant.run(m.two, () => require('../lib/internal_functions/timing').wait_until_time({ time: '09:00', timezone: 'Asia/Tokyo', nextStep: 2 }))).resolves.toMatchObject({ success: true });
  });

  test('a changed row is the next call\'s answer — nothing in these modules kept the zone', async () => {
    const m = load();
    m.two = m.tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    const db = { rows: [{ key: 'firm_timezone', value: 'Asia/Jerusalem' }], query: async () => [db.rows] };
    m.fc._test({ db, tenant: m.two });
    await m.fc.prime(m.two);
    const cta = require('../lib/ctaLinks');
    const digest = require('../services/followupDigestService');
    const at = new Date('2026-07-01T12:00:00Z');
    const read = () => m.tenant.run(m.two, () => [cta.fmtFirmTime(at), digest.slotFor({}, at, { defaultDays: 'Wednesday', defaultTime: '08:30' }).toUTC().toISO()]);
    expect(read()).toEqual(['Jul 1, 2026 at 3:00 PM GMT+3', '2026-07-01T05:30:00.000Z']);
    db.rows = [{ key: 'firm_timezone', value: 'Asia/Tokyo' }];
    await m.fc.prime(m.two);
    expect(read()).toEqual(['Jul 1, 2026 at 9:00 PM GMT+9', '2026-06-30T23:30:00.000Z']);
  });
});

// ═══ 4. the lane's files ══════════════════════════════════════════════════

describe('the lane\'s files', () => {
  // [file, how many times it asks for the zone]
  const FILES = [
    ['lib/ctaLinks.js', 1], ['lib/internal_functions/court.js', 3], ['lib/internal_functions/decisions.js', 1],
    ['lib/internal_functions/followupDigest.js', 2], ['lib/internal_functions/leadSummary.js', 2], ['lib/internal_functions/reports.js', 1],
    ['lib/internal_functions/tasks.js', 2], ['lib/internal_functions/timing.js', 1], ['routes/api.firmData.js', 1],
    ['routes/api.keySelfRevoke.js', 1], ['routes/ctaActions.js', 1], ['routes/decisionActions.js', 1],
    ['services/followupDigestService.js', 10], ['services/followupExpiryService.js', 1], ['services/leadsService.js', 2],
    ['services/phoneConsentService.js', 2],
  ];
  const src = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  test('none reads the env var, each imports the accessor once and never calls it at module scope', () => {
    expect(FILES).toHaveLength(16);
    const got = FILES.map(([rel]) => {
      const s = src(rel);
      const depth = rel.split('/').length - 1;
      const want = rel.startsWith('lib/') ? (depth === 1 ? './firmTime' : '../firmTime') : '../lib/firmTime';
      return [
        rel,
        s.split('process.env.FIRM_TIMEZONE').length - 1,
        s.split(`const { firmTz } = require('${want}');`).length - 1,
        s.split('\n').filter((l) => /^\S/.test(l) && /firmTz\(\)/.test(l) && !/^\/\/|^ \*/.test(l)).length,
        (s.match(/firmTz\(\)/g) || []).length - (s.match(/^\s*(\/\/|\*).*firmTz\(\)/gm) || []).length,
      ];
    });
    expect(got).toEqual(FILES.map(([rel, n]) => [rel, 0, 1, 0, n]));
  });

  test('no site falls back when the accessor throws', () => {
    for (const [rel] of FILES) {
      const s = src(rel);
      expect([rel, /firmTz\(\)\s*(\|\||\?\?)/.test(s)]).toEqual([rel, false]);
      // ONE exception, pinned: GET /api/firm-data boots the shell, so a tenant with no zone gets
      // firmTimezone null there instead of a 500 on every page (tests/tenantDefaults.fixes.test.js).
      // It answers null — never another zone.
      if (rel === 'routes/api.firmData.js') {
        expect(s.match(/FIRM_TZ_(UNSET|NOT_LOADED)/g)).toHaveLength(4);   // two in the comment, two in the one catch
        expect(s).toContain("try { return firmTz(); } catch (err) { if (err && (err.code === 'FIRM_TZ_UNSET' || err.code === 'FIRM_TZ_NOT_LOADED')) return null; throw err; }");
        continue;
      }
      expect([rel, /FIRM_TZ_(UNSET|NOT_LOADED)/.test(s)]).toEqual([rel, false]);
    }
  });
});
