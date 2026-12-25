// tests/tenantZoneSwallows.test.js
//
/**
 * Tenancy T8d-3 lane D (server) — a tenant whose time zone is not known is
 * never answered with a default, a blank or "go".
 *
 * lib/firmTime.js firmTz() throws FIRM_TZ_UNSET / FIRM_TZ_NOT_LOADED for a
 * tenant other than the implicit one with no valid `firm_timezone`. Seven
 * sites caught that (or everything) and carried on. Each now either lets the
 * zone fault out, or says in what it writes that the zone is not known.
 *
 * PART 1 — THE IMPLICIT TENANT IS UNCHANGED. tests/helpers/zoneSwallowCapture.js
 * calls every site at fixed instants with scripted databases; its answer equals
 * tests/fixtures/zoneSwallow.golden.json, which the same helper wrote on the
 * commit before the lane (d9a90dd; YC_ZONE_RECORD=1). Checked with no ambient
 * and inside tenant 1's ambient, with one tenant registered and with two.
 *
 * PART 2 — A SECOND TENANT with no zone, site by site.
 *
 * No pool is opened: every db is a scripted recorder, the settings handle is a
 * fake injected through firmConfig's own seam. ./calendarService is the real
 * module with ONE function scriptable (openStates — it would ask Hebcal); for
 * the second tenant the real openStates runs, and throws at its first line.
 * Every wait is bounded (nothing here waits on a timer).
 *
 * Run:  npx jest tests/tenantZoneSwallows.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('base64');

const fs = require('fs');
const path = require('path');

const GOLDEN_PATH = path.join(__dirname, 'fixtures', 'zoneSwallow.golden.json');
const RECORD = process.env.YC_ZONE_RECORD === '1';

let mockOpenStates = null;
jest.mock('../services/calendarService', () => {
  const real = jest.requireActual('../services/calendarService');
  return { ...real, openStates: (...a) => (mockOpenStates ? mockOpenStates(...a) : real.openStates(...a)) };
});
const calendar = { openStates: (fn) => { mockOpenStates = fn; }, UNKNOWN: 'CLOSED_DAYS_UNKNOWN' };

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const { capture, scriptedDb, NOW } = require('./helpers/zoneSwallowCapture');

const REAL_ONLY_DATE = ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance', 'hrtime'];
const settingsDb = (rows) => ({ query: async () => [Object.entries(rows).map(([key, value]) => ({ key, value }))] });

let envBackup;
beforeEach(() => {
  envBackup = process.env.FIRM_TIMEZONE;
  delete process.env.FIRM_TIMEZONE;
  jest.useFakeTimers({ doNotFake: REAL_ONLY_DATE, now: NOW });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockOpenStates = null;
  firmConfig._test({ db: settingsDb({}), resetCache: true });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  if (envBackup === undefined) delete process.env.FIRM_TIMEZONE; else process.env.FIRM_TIMEZONE = envBackup;
});

const A = tenant.implicit();

describe('PART 1 — the implicit tenant: every site answers what it answered on the base', () => {
  if (RECORD) {
    test('record', async () => {
      const first = await capture(calendar);
      const second = await tenant.run(A, () => capture(calendar));
      expect(second).toEqual(first);
      fs.writeFileSync(GOLDEN_PATH, JSON.stringify(first, null, 1) + '\n');
    });
    return;
  }
  const GOLDEN = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));

  test('one tenant, no ambient', async () => {
    expect(await capture(calendar)).toEqual(GOLDEN);
  });
  test('one tenant, inside its ambient', async () => {
    expect(await tenant.run(A, () => capture(calendar))).toEqual(GOLDEN);
  });
  test('the golden file holds nothing of the machine: no path, and every site is in it', () => {
    const text = fs.readFileSync(GOLDEN_PATH, 'utf8');
    expect(text).not.toMatch(/\/Users\/|\/home\/|\\\\/);
    expect(Object.keys(GOLDEN).sort()).toEqual(['cardFirmTime', 'crashGrade', 'digestButtons', 'fmtStampDate', 'revokeEmail', 'sendGate', 'why']);
    expect(GOLDEN.digestButtons.every((d) => d.alerts.length === 1)).toBe(true);
  });
});

// ═══ PART 2 — a second tenant ════════════════════════════════════════════
// Registering a second tenant cannot be undone in a process, so everything
// from here on runs with two; PART 1's golden comparison is repeated first.

describe('PART 2 — a second tenant whose time zone is not known', () => {
  let B;
  const late = new Date('2026-07-16T03:30:00.000Z');
  const coded = async (fn) => { try { await fn(); return null; } catch (e) { return e && e.code; } };
  /** B's settings: `rows` as its app_settings; loaded (prime) unless `cold`. */
  async function bSettings(rows, { cold = false } = {}) {
    firmConfig._test({ tenant: B, db: settingsDb(rows), resetCache: true });
    if (!cold) await firmConfig.prime(B);
  }
  const inB = (fn) => tenant.run(B, fn);
  const alertOf = (p) => ({ source: p[0], kind: p[1], group_key: p[2], severity: p[3], title: p[4], message: p[5], context: p[6], dedup_key: p[9] });

  beforeAll(() => { B = tenant._test({ add: { id: 2, slug: 'two' } }) || tenant.all().find((t) => t.id === 2); });
  beforeEach(async () => { await firmConfig.prime(A); await bSettings({}); });

  if (!RECORD) {
    test('two tenants registered: the implicit tenant, in its ambient, still answers the golden capture', async () => {
      const GOLDEN = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
      expect(await tenant.run(A, () => capture(calendar))).toEqual(GOLDEN);
    });
  }

  test('the harness: tenant two has no zone — UNSET once its settings are read, NOT_LOADED before', async () => {
    const { firmTz } = require('../lib/firmTime');
    expect(await coded(() => inB(() => firmTz()))).toBe('FIRM_TZ_UNSET');
    await bSettings({}, { cold: true });
    expect(await coded(() => inB(() => firmTz()))).toBe('FIRM_TZ_NOT_LOADED');
    expect(tenant.run(A, () => firmTz())).toBe('America/Detroit');
  });

  describe('services/taskService.js fmtStampDate — no date rather than a UTC one', () => {
    const task = require('../services/taskService');
    test('a real instant throws the zone\'s code; what never read the zone is unchanged', async () => {
      expect(await coded(() => inB(() => task.fmtStampDate(new Date('2026-03-08T04:30:00Z'))))).toBe('FIRM_TZ_UNSET');
      expect(await coded(() => inB(() => task.fmtStampDate('2026-11-01 03:30:00')))).toBe('FIRM_TZ_UNSET');
      await bSettings({}, { cold: true });
      expect(await coded(() => inB(() => task.fmtStampDate('2026-11-01 03:30:00')))).toBe('FIRM_TZ_NOT_LOADED');
      expect(inB(() => [task.fmtStampDate(null), task.fmtStampDate('garbage')])).toEqual(['—', 'garbage']);
    });
    test('with its own zone it gets ITS day, and no ambient with two tenants is a NO_TENANT throw', async () => {
      await bSettings({ firm_timezone: 'Asia/Jerusalem' });
      expect(inB(() => task.fmtStampDate(new Date('2026-03-08T04:30:00Z')))).toBe('March 8, 2026');   // the 7th in Detroit
      expect(await coded(() => task.fmtStampDate(new Date('2026-03-08T04:30:00Z')))).toBe('NO_TENANT');
    });
  });

  describe('lib/caseyCardPreview.js firmTime — the engine\'s UTC time, said to be UTC', () => {
    const card = require('../lib/caseyCardPreview');
    test('no zone: the ISO string with the label, never the bare string', async () => {
      const iso = '2026-12-02T14:15:00.000Z';
      expect(inB(() => card.firmTime(iso))).toBe(`${iso} (UTC — this firm's time zone is not set)`);
      await bSettings({}, { cold: true });
      expect(inB(() => card.firmTime(iso))).toBe(`${iso} (UTC — this firm's time zone is not set)`);
      expect(inB(() => card.firmTime(null))).toBeNull();
    });
    test('its own zone: its clock; no tenant at all: a throw', async () => {
      await bSettings({ firm_timezone: 'Asia/Jerusalem' });
      expect(inB(() => card.firmTime('2026-12-02T14:15:00.000Z'))).toBe('Wed Dec 2, 4:15 PM');
      expect(await coded(() => card.firmTime('2026-12-02T14:15:00.000Z'))).toBe('NO_TENANT');
    });
  });

  describe('services/followupSweepService.js gradeOf — a crash that cannot be graded says why', () => {
    const sweep = require('../services/followupSweepService');
    const transient = Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' });
    test.each([['triage', '../services/followupTriageService'], ['expiry', '../services/followupExpiryService']])(
      '%s: its crashGrade throws the zone\'s code; gradeOf → error, the UTC day, and the code', async (_n, file) => {
        const stage = require(file);
        const db = scriptedDb();
        expect(await coded(() => inB(() => stage.crashGrade(db, transient, late)))).toBe('FIRM_TZ_UNSET');
        const grade = await inB(() => sweep.gradeOf(stage, db, transient));
        expect(grade).toEqual({ severity: 'error', day: '2026-07-15', zone: 'FIRM_TZ_UNSET' });   // the clock is NOW (16:00Z)
        expect(db.calls).toEqual([]);
        expect(sweep.ungradedNote(grade)).toBe('\n\nNot graded: this firm\'s time zone is not known (FIRM_TZ_UNSET), so "the first today" cannot be told — set firm_timezone. The day in this alert\'s key is UTC.');
      });
    test('a grading that fails for another reason is ungraded as before: no code, no note', async () => {
      const grade = await sweep.gradeOf({ crashGrade: async () => { throw new Error('boom'); } }, scriptedDb(), transient);
      expect(grade).toEqual({ severity: 'error', day: '2026-07-15' });
      expect(sweep.ungradedNote(grade)).toBe('');
      expect(sweep.ungradedNote({ severity: 'warning', day: '2026-07-15' })).toBe('');
    });
    test('the implicit tenant is graded by the stage itself', async () => {
      const stage = require('../services/followupTriageService');
      expect(await tenant.run(A, () => sweep.gradeOf(stage, scriptedDb(), transient))).toEqual({ severity: 'warning', day: '2026-07-15' });
    });
    test('both crash sites of the tick grade through gradeOf and append the note', () => {
      const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'followupSweepService.js'), 'utf8');
      expect(src.match(/const grade = await gradeOf\(require\('\.\/followup(Triage|Expiry)Service'\), db, err\);/g)).toHaveLength(2);
      expect(src.match(/\$\{ungradedNote\(grade\)\}`,/g)).toHaveLength(2);
      expect(src.match(/not_graded: grade\.zone/g)).toHaveLength(2);
      expect(src).not.toMatch(/ungraded → error \*\/ \}/);
    });
  });

  describe('services/followupDigestService.js — the "no buttons" alert is not lost', () => {
    const digest = require('../services/followupDigestService');
    const g = () => ({ due_soon: [{ id: 31, last_inbound_at: '2026-07-15 12:00:00' }], new: [], open: [], folded: { count: 0, ids: [] }, unknown: { count: 0, ids: [] } });
    test('no zone: the alert is raised on ITS handle, dated in UTC, and says so', async () => {
      const db = scriptedDb();
      await inB(() => digest.mintButtons(db, { digestId: 9, user: { user: 7 }, now: late, g: g() }));
      expect(db.alerts).toHaveLength(1);
      const a = alertOf(db.alerts[0]);
      expect([a.kind, a.severity, a.dedup_key]).toEqual(['followup_digest_buttons', 'warning', 'followup_digest_buttons:7:2026-07-16']);
      expect(a.message).toBe('User 7, 2026-07-16: 1 of 1 item(s) went out without Done / Snooze / Not needed (Error:no_superuser). ' +
        'The digest itself was not held back; those lines link to the Follow-ups page only. This firm\'s time zone is not known (FIRM_TZ_UNSET): the date above is UTC.');
      // the UTC day, not the machine's: 22:30Z is already the 16th east of UTC (03:30Z above is still the 15th west of it)
      const db2 = scriptedDb();
      await inB(() => digest.mintButtons(db2, { digestId: 9, user: { user: 7 }, now: new Date('2026-07-15T22:30:00Z'), g: g() }));
      expect(alertOf(db2.alerts[0]).dedup_key).toBe('followup_digest_buttons:7:2026-07-15');
    });
    test('only a zone that is not known is answered in UTC: with no firm entered at all (NO_TENANT) no alert is dated', async () => {
      const db = scriptedDb();
      const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
      await digest.mintButtons(db, { digestId: 9, user: { user: 7 }, now: late, g: g() }).catch(() => {});
      expect(db.alerts.filter((p) => /UTC/.test(JSON.stringify(p)))).toEqual([]);
      errors.mockRestore();
    });
    test('its own zone: its own day, no note', async () => {
      await bSettings({ firm_timezone: 'Asia/Jerusalem' });
      const db = scriptedDb();
      await inB(() => digest.mintButtons(db, { digestId: 9, user: { user: 7 }, now: new Date('2026-07-15T22:30:00Z'), g: g() }));
      const a = alertOf(db.alerts[0]);
      expect(a.dedup_key).toBe('followup_digest_buttons:7:2026-07-16');
      expect(a.message).not.toMatch(/time zone/);
    });
  });

  describe('routes/api.keySelfRevoke.js buildEmail — the creator is still told', () => {
    const revoke = require('../routes/api.keySelfRevoke');
    const mail = { kind: 'api_key', key: { id: 12, label: 'night sweep', key_prefix: 'yck_abcd', parent_key_id: null }, reason: 'rotation', ip: '192.0.2.7', userAgent: 'curl/8', at: late };
    test('no zone: the time is UTC and says so, in the text and the html', () => {
      const m = inB(() => revoke.buildEmail(mail));
      expect(m.text).toContain('When:     Jul 16, 2026 3:30 AM UTC (this firm\'s time zone is not set)');
      expect(m.html).toContain('Jul 16, 2026 3:30 AM UTC (this firm&#39;s time zone is not set)');
      expect(m.text).not.toMatch(/EDT|EST|11:30 PM/);
    });
    test('its own zone: its clock; no tenant at all still throws', async () => {
      await bSettings({ firm_timezone: 'Asia/Jerusalem' });
      expect(inB(() => revoke.buildEmail(mail)).text).toContain('When:     Jul 16, 2026 6:30 AM GMT+3');
      expect(await coded(() => revoke.buildEmail(mail))).toBe('NO_TENANT');
    });
  });

  describe('services/sendGate.js check — unknown hours HOLD, for a send set for later too', () => {
    const gate = require('../services/sendGate');
    const asking = ['later', 'automated', 'staff', 'reminder'];

    test.each(asking)('%s: held as unknown with the zone\'s code, retried in ten minutes; one row in ITS alert list', async (purpose) => {
      const db = scriptedDb();
      const held = await inB(() => gate.check(db, { purpose, now: NOW }));
      expect(held).toEqual({ state: 'unknown', zone: 'FIRM_TZ_UNSET', name: null, until: new Date('2026-07-15T16:10:00.000Z') });
      expect(gate.why(held)).toBe('the firm\'s time zone is not set');
      expect(db.alerts).toHaveLength(1);
      const a = alertOf(db.alerts[0]);
      expect([a.source, a.kind, a.group_key, a.severity, a.dedup_key]).toEqual(['send_gate', 'send_held_no_time_zone', 'send_held_no_time_zone', 'error', 'send_held_no_time_zone:FIRM_TZ_UNSET:2026-07-15']);
      expect(JSON.parse(a.context)).toEqual({ code: 'FIRM_TZ_UNSET' });
      expect(a.message).toContain('(FIRM_TZ_UNSET)');
      expect(console.error.mock.calls.some((c) => c[0] === '[sendGate] held: the firm\'s time zone is not known (FIRM_TZ_UNSET)')).toBe(true);
    });

    test('the three that never ask still go: alert, reply, person — and write nothing', async () => {
      for (const purpose of ['alert', 'reply', 'person']) {
        const db = scriptedDb();
        expect(await inB(() => gate.check(db, { purpose, now: NOW }))).toBeNull();
        expect(db.calls).toEqual([]);
      }
    });

    test('settings not read yet: the same hold, the alert a warning (it may end by itself)', async () => {
      await bSettings({}, { cold: true });
      const db = scriptedDb();
      const held = await inB(() => gate.check(db, { purpose: 'later', now: NOW }));
      expect([held.state, held.zone]).toEqual(['unknown', 'FIRM_TZ_NOT_LOADED']);
      expect(alertOf(db.alerts[0]).severity).toBe('warning');
    });

    test('no tenant at all (two registered, no ambient): held, logged, and no alert row — nobody\'s list to write to', async () => {
      const db = scriptedDb();
      const held = await gate.check(db, { purpose: 'later', now: NOW });
      expect([held.state, held.zone]).toEqual(['unknown', 'NO_TENANT']);
      expect(db.alerts).toEqual([]);
    });

    test('a send for later is STORED, not sent: holdMessage answers held with the reason', async () => {
      const db = scriptedDb();
      const out = await inB(() => gate.holdMessage(db, { channel: 'email', to: 'someone@two.example.test', purpose: 'later', sentBy: 0, args: [{ to: 'someone@two.example.test', subject: 's' }] }));
      expect(out).toMatchObject({ held: true, reason: 'the firm\'s time zone is not set', until: '2026-07-15T16:10:00.000Z' });
      const job = db.calls.find(([q]) => q.startsWith('INSERT INTO scheduled_jobs'));
      expect(job[1][0]).toBe('2026-07-15T16:10:00.000Z');
      expect(JSON.parse(job[1][2])).toMatchObject({ type: 'held_message', channel: 'email', purpose: 'later' });
    });

    test('a held message released while the zone is still unknown is deferred again, never sent', async () => {
      const db = scriptedDb();
      const job = { id: 5, data: JSON.stringify({ type: 'held_message', channel: 'email', purpose: 'later', args: [{ to: 'someone@two.example.test', subject: 's' }] }) };
      expect(await inB(() => gate.release(db, job))).toEqual({ deferred: true, retryAtMs: new Date('2026-07-15T16:10:00.000Z').getTime(), reason: 'the firm\'s time zone is not set' });
    });

    test('its own zone and an open day: goes; a calendar that cannot be read still lets "later" go, as for tenant 1', async () => {
      await bSettings({ firm_timezone: 'Asia/Jerusalem' });
      mockOpenStates = () => () => ({ state: 'open', name: null, until: null });
      expect(await inB(() => gate.check(scriptedDb(), { purpose: 'later', now: NOW }))).toBeNull();
      mockOpenStates = () => { throw Object.assign(new Error('unknown'), { code: 'CLOSED_DAYS_UNKNOWN' }); };
      const db = scriptedDb();
      expect(await inB(() => gate.check(db, { purpose: 'later', now: NOW }))).toBeNull();
      expect((await inB(() => gate.check(db, { purpose: 'automated', now: NOW }))).zone).toBeUndefined();
      expect(db.alerts).toEqual([]);
    });
  });
});
