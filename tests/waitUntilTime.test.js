// tests/waitUntilTime.test.js
//
/**
 * The workflow step wait_until_time (lib/internal_functions/timing.js):
 * "resume at the next HH:MM in this time zone".
 *
 * THE BUG THIS FILE WAS WRITTEN AGAINST. The step built the target wall time
 * in the given zone and then corrected it by the PROCESS's offset from UTC
 * instead of the ZONE's, so `delayed_until` was the wall time read as UTC:
 * "09:00 America/Detroit" came back as …T09:00:00.000Z (05:00 EDT, 04:00
 * EST). The zone only decided which day. It also carried the milliseconds of
 * "now" into the answer. Section 1 fails on that code.
 *
 * WHAT IS PINNED
 *  1. America/Detroit 09:00 before, at and after 09:00 local, in EDT and EST.
 *  2. Zones far from UTC around midnight UTC — which DAY is the next one.
 *  3. Both 2026 clock changes in America/Detroit:
 *       - 02:30 on 2026-03-08 does not exist. The step answers 03:30 EDT
 *         (07:30Z): the wall time moved forward by the hour that was skipped,
 *         which is what Luxon does; from 03:30 on it is the next day's 02:30.
 *       - 01:30 on 2026-11-01 happens twice (EDT 05:30Z, EST 06:30Z). The
 *         step answers the FIRST of the two that is still in the future — so
 *         a run that asks at 01:30 EDT exactly, or between the two, gets the
 *         second one, an hour or less away, not tomorrow's.
 *       - a target on the day after a change is 23 h / 25 h away, not 24.
 *  4. `timezone: "UTC"` — the only zone a live step used when this was fixed —
 *     answers what the old code answered: equal to a FROZEN COPY of the old
 *     algorithm at every whole-second instant, and equal to its answer with
 *     the milliseconds dropped at any other instant (the carried milliseconds
 *     were an accident of the bug; TEN_MAN ruling 2026-12-24).
 *     THE FROZEN COMPARISON IS VALID ONLY IN A PROCESS ZONE WITHOUT DST: the
 *     old code parsed wall-clock strings in the process's zone, and in a zone
 *     with clock changes it was itself an hour off on those days. Production
 *     (Cloud Run) and CI run in UTC. In a process zone with DST that block is
 *     SKIPPED; the literal UTC pins beside it run everywhere.
 *  5. The default zone is the firm's (lib/firmTime.js firmTz()), read per call;
 *     a zone that is not one throws and names the parameter.
 *  6. The return shape, the string's shape, the log line, the time checks.
 *
 * Every expected instant is a literal written out by hand, so nothing here
 * depends on the zone the test process runs in. Run it in two:
 *
 *   TZ=UTC        npx jest --maxWorkers=2 tests/waitUntilTime.test.js
 *   TZ=Asia/Tokyo npx jest --maxWorkers=2 tests/waitUntilTime.test.js
 *
 * No pool is opened: the settings handle is a fake injected through
 * firmConfig's own seam.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('base64');

const REAL_ONLY_DATE = ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance', 'hrtime'];

let envBackup;
let logSpy;
beforeEach(() => {
  envBackup = process.env.FIRM_TIMEZONE;
  delete process.env.FIRM_TIMEZONE;
  jest.useFakeTimers({ doNotFake: REAL_ONLY_DATE, now: new Date('2026-01-01T00:00:00Z') });
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  if (envBackup === undefined) delete process.env.FIRM_TIMEZONE; else process.env.FIRM_TIMEZONE = envBackup;
});

const timing = () => require('../lib/internal_functions/timing');

/** The step's answer at the instant `now` (an ISO string with its offset). */
async function at(now, time, timezone) {
  jest.setSystemTime(new Date(now));
  const params = { time, nextStep: 6 };
  if (timezone !== undefined) params.timezone = timezone;
  return (await timing().wait_until_time(params)).delayed_until;
}

/** [now, expected] rows → what the step answered, beside what was expected. */
async function table(time, timezone, rows) {
  const got = [];
  for (const [now] of rows) got.push([now, await at(now, time, timezone)]);
  expect(got).toEqual(rows);
}

// ═══ 1. the bug: the zone's offset, not the process's ═════════════════════

describe('09:00 America/Detroit is 09:00 in Detroit', () => {
  test('EDT (UTC-4): before, one ms before, at, and after 09:00 local', async () => {
    await table('09:00', 'America/Detroit', [
      ['2026-07-01T12:00:00.000Z', '2026-07-01T13:00:00.000Z'],   // 08:00 → today
      ['2026-07-01T12:59:59.999Z', '2026-07-01T13:00:00.000Z'],
      ['2026-07-01T13:00:00.000Z', '2026-07-02T13:00:00.000Z'],   // exactly 09:00 → tomorrow
      ['2026-07-01T13:00:00.001Z', '2026-07-02T13:00:00.000Z'],
      ['2026-07-01T20:00:00.000Z', '2026-07-02T13:00:00.000Z'],   // 16:00 → tomorrow
      ['2026-07-02T02:00:00.000Z', '2026-07-02T13:00:00.000Z'],   // 22:00 on the 1st there, already the 2nd in UTC
    ]);
  });

  test('EST (UTC-5): before, at, and after 09:00 local', async () => {
    await table('09:00', 'America/Detroit', [
      ['2026-12-24T13:00:00.000Z', '2026-12-24T14:00:00.000Z'],   // 08:00 → today
      ['2026-12-24T14:00:00.000Z', '2026-12-25T14:00:00.000Z'],
      ['2026-12-24T15:00:00.000Z', '2026-12-25T14:00:00.000Z'],
      ['2026-12-25T03:00:00.000Z', '2026-12-25T14:00:00.000Z'],   // 22:00 on the 24th there
    ]);
  });
});

// ═══ 2. which day, far from UTC ═══════════════════════════════════════════

describe('the day is the zone\'s day', () => {
  test('Asia/Jerusalem (UTC+3 in July) around midnight UTC', async () => {
    await table('01:00', 'Asia/Jerusalem', [
      ['2026-07-01T20:30:00.000Z', '2026-07-01T22:00:00.000Z'],   // 23:30 on the 1st there → 01:00 on the 2nd
      ['2026-07-01T23:30:00.000Z', '2026-07-02T22:00:00.000Z'],   // 02:30 on the 2nd there → 01:00 on the 3rd
    ]);
    await table('09:00', 'Asia/Jerusalem', [
      ['2026-07-01T23:30:00.000Z', '2026-07-02T06:00:00.000Z'],
      ['2026-07-02T00:30:00.000Z', '2026-07-02T06:00:00.000Z'],
      ['2026-12-24T23:30:00.000Z', '2026-12-25T07:00:00.000Z'],   // UTC+2 in winter
    ]);
  });

  test('Pacific/Auckland (UTC+12 in July, UTC+13 in December) around midnight UTC', async () => {
    await table('09:00', 'Pacific/Auckland', [
      ['2026-07-01T23:30:00.000Z', '2026-07-02T21:00:00.000Z'],   // 11:30 on the 2nd there → 09:00 on the 3rd
      ['2026-07-02T00:30:00.000Z', '2026-07-02T21:00:00.000Z'],
      ['2026-12-24T00:30:00.000Z', '2026-12-24T20:00:00.000Z'],   // 13:30 on the 24th there → 09:00 on the 25th
      ['2026-12-24T11:30:00.000Z', '2026-12-24T20:00:00.000Z'],   // 00:30 on the 25th there → 09:00 the same day
    ]);
    await table('12:00', 'Pacific/Auckland', [
      ['2026-07-01T23:30:00.000Z', '2026-07-02T00:00:00.000Z'],   // 11:30 → noon the same day, the next UTC date
    ]);
  });
});

// ═══ 3. the two clock changes of 2026 in America/Detroit ══════════════════

describe('2026-03-08, 02:00 EST → 03:00 EDT (07:00Z)', () => {
  test('02:30 does not exist that day: the answer is 03:30 EDT, then the next day\'s 02:30', async () => {
    await table('02:30', 'America/Detroit', [
      ['2026-03-07T12:00:00.000Z', '2026-03-08T07:30:00.000Z'],   // the morning before
      ['2026-03-08T05:00:00.000Z', '2026-03-08T07:30:00.000Z'],   // 00:00 EST
      ['2026-03-08T06:59:59.000Z', '2026-03-08T07:30:00.000Z'],   // 01:59:59 EST
      ['2026-03-08T07:10:00.000Z', '2026-03-08T07:30:00.000Z'],   // 03:10 EDT — still ahead
      ['2026-03-08T07:30:00.000Z', '2026-03-09T06:30:00.000Z'],   // 03:30 EDT exactly → 02:30 EDT on the 9th
      ['2026-03-08T12:00:00.000Z', '2026-03-09T06:30:00.000Z'],
    ]);
  });

  test('a target across the change is 23 hours away, and the day after is ordinary', async () => {
    await table('09:00', 'America/Detroit', [
      ['2026-03-07T14:00:00.000Z', '2026-03-08T13:00:00.000Z'],   // 09:00 EST on the 7th → 09:00 EDT on the 8th
      ['2026-03-08T04:00:00.000Z', '2026-03-08T13:00:00.000Z'],   // 23:00 EST on the 7th
      ['2026-03-08T13:00:00.000Z', '2026-03-09T13:00:00.000Z'],   // 09:00 EDT on the 8th → 24 h
    ]);
  });
});

describe('2026-11-01, 02:00 EDT → 01:00 EST (06:00Z)', () => {
  test('01:30 happens twice: the first one still in the future', async () => {
    await table('01:30', 'America/Detroit', [
      ['2026-10-31T12:00:00.000Z', '2026-11-01T05:30:00.000Z'],   // the morning before → the EDT one
      ['2026-11-01T04:00:00.000Z', '2026-11-01T05:30:00.000Z'],   // 00:00 EDT
      ['2026-11-01T05:29:59.999Z', '2026-11-01T05:30:00.000Z'],
      ['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z'],   // 01:30 EDT exactly → the EST one
      ['2026-11-01T05:45:00.000Z', '2026-11-01T06:30:00.000Z'],   // 01:45 EDT
      ['2026-11-01T06:10:00.000Z', '2026-11-01T06:30:00.000Z'],   // 01:10 EST
      ['2026-11-01T06:30:00.000Z', '2026-11-02T06:30:00.000Z'],   // 01:30 EST exactly → the 2nd
      ['2026-11-01T08:00:00.000Z', '2026-11-02T06:30:00.000Z'],
    ]);
  });

  test('a target across the change is 25 hours away, and the day after is ordinary', async () => {
    await table('09:00', 'America/Detroit', [
      ['2026-10-31T13:00:00.000Z', '2026-11-01T14:00:00.000Z'],   // 09:00 EDT on the 31st → 09:00 EST on the 1st
      ['2026-11-01T03:00:00.000Z', '2026-11-01T14:00:00.000Z'],   // 23:00 EDT on the 31st
      ['2026-11-01T14:00:00.000Z', '2026-11-02T14:00:00.000Z'],   // 09:00 EST on the 1st → 24 h
    ]);
  });
});

// ═══ 4. timezone "UTC" answers what it always answered ════════════════════

// THE FROZEN PRE-FIX BEHAVIOUR — a verbatim copy of the body of
// fns.wait_until_time as it was at 856166b, with `now` passed in. It is here
// only to be compared against; never "fix" it.
function frozenPreFix(now, time, timezone) {
  const [hours, minutes] = time.split(':').map(Number);
  const tzDate = new Date(now.toLocaleString('en-US', { timeZone: timezone }));
  tzDate.setHours(hours, minutes, 0, 0);

  const nowInTz = new Date(now.toLocaleString('en-US', { timeZone: timezone }));
  if (tzDate <= nowInTz) {
    tzDate.setDate(tzDate.getDate() + 1);
  }

  const utcEquivalent = new Date(now.toLocaleString('en-US', { timeZone: 'UTC' }));
  const offsetMs = now - utcEquivalent;
  return new Date(tzDate.getTime() + offsetMs).toISOString();
}

// The process zone has no clock change in 2026 (same offset at every month's
// start and on both US change days) — see the header for why this matters.
const PROCESS_ZONE_HAS_NO_DST = new Set([
  ...Array.from({ length: 12 }, (_, m) => new Date(Date.UTC(2026, m, 1, 12)).getTimezoneOffset()),
  new Date('2026-03-08T12:00:00Z').getTimezoneOffset(), new Date('2026-11-01T12:00:00Z').getTimezoneOffset(),
]).size === 1;

describe('timezone "UTC", time "16:00" — the one live use', () => {
  test('literal pins, in any process zone', async () => {
    await table('16:00', 'UTC', [
      ['2026-12-24T00:00:00.000Z', '2026-12-24T16:00:00.000Z'],
      ['2026-12-24T15:59:59.000Z', '2026-12-24T16:00:00.000Z'],
      ['2026-12-24T15:59:59.999Z', '2026-12-24T16:00:00.000Z'],   // the old code answered …16:00:00.999Z
      ['2026-12-24T16:00:00.000Z', '2026-12-25T16:00:00.000Z'],
      ['2026-12-24T16:00:00.500Z', '2026-12-25T16:00:00.000Z'],   // the old code answered …16:00:00.500Z
      ['2026-12-24T23:59:59.000Z', '2026-12-25T16:00:00.000Z'],
      ['2026-03-08T07:00:00.000Z', '2026-03-08T16:00:00.000Z'],
      ['2026-11-01T06:00:00.000Z', '2026-11-01T16:00:00.000Z'],
    ]);
  });

  (PROCESS_ZONE_HAS_NO_DST ? describe : describe.skip)('against the frozen pre-fix algorithm (a process zone without DST only)', () => {
    const DAYS = ['2026-03-07', '2026-03-08', '2026-03-09', '2026-07-01', '2026-10-31', '2026-11-01', '2026-11-02', '2026-12-31'];
    // every 15 minutes of the day, and the seconds around 16:00
    const SECONDS = [...Array.from({ length: 96 }, (_, q) => q * 900), 57599, 57601, 86399];

    test('the frozen copy is the old code: it has the bug', () => {
      expect(frozenPreFix(new Date('2026-07-01T12:00:00.000Z'), '09:00', 'America/Detroit')).toBe('2026-07-01T09:00:00.000Z');
      expect(frozenPreFix(new Date('2026-07-01T12:00:00.123Z'), '16:00', 'UTC')).toBe('2026-07-01T16:00:00.123Z');
    });

    test('at every whole-second instant: the same string', async () => {
      const differ = [];
      let n = 0;
      for (const day of DAYS) {
        for (const s of SECONDS) {
          const now = new Date(Date.parse(`${day}T00:00:00.000Z`) + s * 1000);
          const got = await at(now.toISOString(), '16:00', 'UTC');
          const was = frozenPreFix(now, '16:00', 'UTC');
          n++;
          if (got !== was) differ.push([now.toISOString(), got, was]);
        }
      }
      expect(n).toBe(DAYS.length * SECONDS.length);
      expect(differ).toEqual([]);
    });

    test('at any other instant: the old answer with its milliseconds dropped', async () => {
      const differ = [];
      let n = 0; let carried = 0;
      for (const day of DAYS) {
        for (const s of SECONDS) {
          for (const ms of [1, 499, 500, 999]) {
            const now = new Date(Date.parse(`${day}T00:00:00.000Z`) + s * 1000 + ms);
            const got = await at(now.toISOString(), '16:00', 'UTC');
            const was = frozenPreFix(now, '16:00', 'UTC');
            n++;
            if (was.endsWith(`.${String(ms).padStart(3, '0')}Z`)) carried++;
            if (got !== was.replace(/\.\d{3}Z$/, '.000Z')) differ.push([now.toISOString(), got, was]);
          }
        }
      }
      expect(n).toBe(DAYS.length * SECONDS.length * 4);
      expect(carried).toBe(n);                    // the old code carried them every time
      expect(differ).toEqual([]);
    });
  });
});

// ═══ 5. the zone: the firm's by default, refused when it is not one ═══════

describe('the zone', () => {
  const NOW = '2026-07-01T12:00:00.000Z';
  const settingsDb = (zone) => ({ query: async () => [[{ key: 'firm_timezone', value: zone }]] });

  test('no timezone param → firmTz(): the default, env, and the firm\'s own row, read per call', async () => {
    jest.resetModules();
    expect(await at(NOW, '09:00')).toBe('2026-07-01T13:00:00.000Z');            // America/Detroit, the implicit tenant's default
    process.env.FIRM_TIMEZONE = 'Asia/Jerusalem';
    expect(await at(NOW, '09:00')).toBe('2026-07-02T06:00:00.000Z');            // 15:00 there → tomorrow 09:00 (UTC+3)
    const fc = require('../lib/firmConfig');
    fc._test({ db: settingsDb('Pacific/Auckland'), resetCache: true });
    await fc.prime();
    expect(await at(NOW, '09:00')).toBe('2026-07-01T21:00:00.000Z');            // 00:00 on the 2nd there → 09:00 (UTC+12)
    expect(await at(NOW, '09:00', 'UTC')).toBe('2026-07-02T09:00:00.000Z');     // a named zone wins over the firm's
    jest.resetModules();
  });

  test('nothing is kept: the default follows the firm\'s zone from one call to the next', async () => {
    jest.resetModules();
    expect(await at(NOW, '09:00')).toBe('2026-07-01T13:00:00.000Z');
    process.env.FIRM_TIMEZONE = 'Asia/Tokyo';
    expect(await at(NOW, '09:00')).toBe('2026-07-02T00:00:00.000Z');            // 21:00 there → tomorrow 09:00 (UTC+9)
    delete process.env.FIRM_TIMEZONE;
    expect(await at(NOW, '09:00')).toBe('2026-07-01T13:00:00.000Z');
    jest.resetModules();
  });

  test('a zone that is not one throws and names the parameter — never UTC, never the firm\'s', async () => {
    jest.setSystemTime(new Date(NOW));
    for (const bad of ['Nope/Zone', 'Detroit', '', ' UTC', 'UTC+5', null, 5, {}]) {
      let err = null; let out = null;
      try { out = await timing().wait_until_time({ time: '09:00', timezone: bad, nextStep: 6 }); } catch (e) { err = e; }
      expect([bad, out, err && /wait_until_time: timezone .*not a time zone/.test(err.message)]).toEqual([bad, null, true]);
    }
    await expect(timing().wait_until_time({ time: '09:00', timezone: 'Nope/Zone', nextStep: 6 }))
      .rejects.toThrow('wait_until_time: timezone "Nope/Zone" is not a time zone — use an IANA name, or leave it out for the firm\'s');
  });

  test('the spellings accepted before are still accepted', async () => {
    expect(await at(NOW, '16:00', 'utc')).toBe('2026-07-01T16:00:00.000Z');
    expect(await at(NOW, '16:00', 'Etc/UTC')).toBe('2026-07-01T16:00:00.000Z');
    expect(await at(NOW, '09:00', 'america/detroit')).toBe('2026-07-01T13:00:00.000Z');
    expect(await at(NOW, '18:00', '+05:00')).toBe('2026-07-01T13:00:00.000Z');  // 17:00 there
    expect(await at(NOW, '09:00', 'EST5EDT')).toBe('2026-07-01T13:00:00.000Z');
  });
});

// ═══ 6. shape ═════════════════════════════════════════════════════════════

describe('what comes back', () => {
  test('{ success, delayed_until, next_step } and nothing else; the log line', async () => {
    jest.setSystemTime(new Date('2026-07-01T12:00:00.123Z'));
    const out = await timing().wait_until_time({ time: '09:00', timezone: 'America/Detroit', nextStep: 6 });
    expect(out).toEqual({ success: true, delayed_until: '2026-07-01T13:00:00.000Z', next_step: 6 });
    expect(Object.keys(out)).toEqual(['success', 'delayed_until', 'next_step']);
    expect(logSpy.mock.calls.map((c) => c.join(' '))).toEqual(['[WAIT_UNTIL_TIME] Resume at 09:00 America/Detroit → 2026-07-01T13:00:00.000Z, step 6']);
  });

  test('delayed_until is YYYY-MM-DDTHH:mm:00.000Z — an instant the engine reads back as itself', async () => {
    const cases = [
      ['2026-07-01T12:00:00.123Z', '09:00', 'America/Detroit'], ['2026-03-08T06:59:59.999Z', '02:30', 'America/Detroit'],
      ['2026-11-01T05:30:00.001Z', '01:30', 'America/Detroit'], ['2026-12-31T23:59:59.999Z', '00:00', 'Pacific/Auckland'],
      ['2026-02-28T23:59:59.500Z', '23:59', 'UTC'], ['2026-07-01T12:00:00.777Z', '9:5', 'Asia/Kolkata'],
    ];
    for (const [now, time, zone] of cases) {
      const iso = await at(now, time, zone);
      expect([now, /^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/.test(iso), new Date(iso).toISOString() === iso, Date.parse(iso) > Date.parse(now), Date.parse(iso) - Date.parse(now) <= 25 * 3600 * 1000])
        .toEqual([now, true, true, true, true]);
    }
    expect(await at('2026-07-01T12:00:00.777Z', '9:5', 'Asia/Kolkata')).toBe('2026-07-02T03:35:00.000Z');   // UTC+5:30
  });

  test('time: what was accepted still is, what is not a time of day is refused', async () => {
    const NOW = '2026-07-01T12:00:00.000Z';
    expect(await at(NOW, '00:00', 'UTC')).toBe('2026-07-02T00:00:00.000Z');
    expect(await at(NOW, '23:59', 'UTC')).toBe('2026-07-01T23:59:00.000Z');
    expect(await at(NOW, '9:5', 'UTC')).toBe('2026-07-02T09:05:00.000Z');
    expect(await at(NOW, '16:00:30', 'UTC')).toBe('2026-07-01T16:00:00.000Z');   // a seconds part was always ignored
    jest.setSystemTime(new Date(NOW));
    for (const bad of ['24:00', '25:30', '09:60', '-1:00', '09:-5', '9.5:00', '09:0.5']) {
      let err = null; let out = null;
      try { out = await timing().wait_until_time({ time: bad, timezone: 'UTC', nextStep: 6 }); } catch (e) { err = e; }
      expect([bad, out, err && err.message]).toEqual([bad, null, `Invalid time: "${bad}". Use HH:MM, from 00:00 to 23:59`]);
    }
    for (const bad of ['abc', '9', 'nine:00']) {
      await expect(timing().wait_until_time({ time: bad, timezone: 'UTC', nextStep: 6 })).rejects.toThrow(`Invalid time format: "${bad}". Use HH:MM`);
    }
    await expect(timing().wait_until_time({ timezone: 'UTC', nextStep: 6 })).rejects.toThrow('wait_until_time requires time (HH:MM)');
    await expect(timing().wait_until_time({ time: '09:00', timezone: 'UTC' })).rejects.toThrow('wait_until_time requires nextStep');
  });

  test('the editor help names no firm and no env var', () => {
    const meta = timing().wait_until_time.__meta;
    expect(meta.params.find((p) => p.name === 'timezone')).toEqual({
      name: 'timezone', type: 'string', required: false,
      description: 'IANA timezone. Defaults to the firm\'s time zone.',
      example: 'America/Detroit',
    });
    expect(meta.example).toEqual({ time: '09:00', timezone: 'America/Detroit', nextStep: 6 });
  });
});
