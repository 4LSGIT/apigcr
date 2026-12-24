/**
 * The firm's closed and quiet days: the rule list (lib/closedDays.js) and the
 * calendar service that schedules around it. No day is built in — every
 * expectation below comes from a rule the test wrote. Hebcal is a fetch stub.
 */
'use strict';
const { DateTime } = require('luxon');
const cd = require('../lib/closedDays');
const cal = require('../services/calendarService');
const fns = require('../lib/internal_functions');
const firmConfig = require('../lib/firmConfig');
const registry = require('../lib/settingsRegistry');
const { SHABBOS, YOM_TOV, CHRISTMAS, FIRM, useRules, clearRules } = require('./helpers/closedDayRules');

const Z = 'America/Detroit';
const at = (s) => DateTime.fromISO(s, { zone: Z }).toJSDate();
const local = (d) => DateTime.fromJSDate(new Date(d), { zone: Z }).toFormat("yyyy-LL-dd'T'HH:mm");
const rule = (when, more = {}) => ({ id: 'r', name: 'R', effect: 'closed', when, ...more });
const dates = (r, a, b, ev) => [...cd.expand([r], a, b, ev).keys()];
const realFetch = global.fetch;
const hebcal = (items = []) => { global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ items: items.map(([date, title]) => ({ date, title, category: 'holiday' })) }) })); };
beforeEach(() => hebcal());
afterEach(() => { global.fetch = realFetch; clearRules(); });

describe('which dates a rule names', () => {
  test('a weekday', () => expect(dates(rule({ type: 'weekly', weekday: 0 }), '2026-12-01', '2026-12-14')).toEqual(['2026-12-06', '2026-12-13']));
  test('the same date every year', () => expect(dates(rule({ type: 'yearly', month: 7, day: 4 }), '2026-01-01', '2027-12-31')).toEqual(['2026-07-04', '2027-07-04']));
  test('Feb 29 comes only in a leap year', () => expect(dates(rule({ type: 'yearly', month: 2, day: 29 }), '2026-01-01', '2028-12-31')).toEqual(['2028-02-29']));
  test('the 4th Thursday of November', () => expect(dates(rule({ type: 'nth', month: 11, weekday: 4, nth: 4 }), '2026-01-01', '2028-12-31')).toEqual(['2026-11-26', '2027-11-25', '2028-11-23']));
  test('the first Monday of September', () => expect(dates(rule({ type: 'nth', month: 9, weekday: 1, nth: 1 }), '2026-01-01', '2027-12-31')).toEqual(['2026-09-07', '2027-09-06']));
  test('the last Monday of May, in a month with four and with five', () => expect(dates(rule({ type: 'nth', month: 5, weekday: 1, nth: -1 }), '2026-01-01', '2027-12-31')).toEqual(['2026-05-25', '2027-05-31']));
  test('one-off dates, one day and a range', () => {
    expect(dates(rule({ type: 'dates', from: '2027-08-03' }), '2027-08-01', '2027-08-31')).toEqual(['2027-08-03']);
    expect(dates(rule({ type: 'dates', from: '2027-08-03', to: '2027-08-05' }), '2027-08-04', '2027-08-31')).toEqual(['2027-08-04', '2027-08-05']);
  });
  test('only the ticked days of a holiday calendar, never the eve or a lookalike', () => {
    const ev = [['2027-04-21', 'Erev Pesach'], ['2027-04-22', 'Pesach I'], ['2027-04-24', "Pesach III (CH''M)"], ['2027-10-01', 'Erev Rosh Hashana'], ['2027-10-02', 'Rosh Hashana 5788'], ['2027-10-11', 'Yom Kippur']]
      .map(([date, title]) => ({ date, title, category: 'holiday' }));
    expect(dates(rule({ type: 'calendar', calendar: 'jewish', days: ['Pesach I', 'Rosh Hashana'] }), '2027-01-01', '2027-12-31', ev)).toEqual(['2027-04-22', '2027-10-02']);
    expect(cd.expand([YOM_TOV], '2027-10-01', '2027-10-31', ev).get('2027-10-02').name).toBe('Rosh Hashana 5788');
  });
  test('a run of dates is one stretch: closed from the first eve to the last end', () => {
    const r = rule({ type: 'dates', from: '2027-08-10', to: '2027-08-12' }, { eve: '17:00', end: '12:00', fixed: true });
    expect(cd.stretches(cd.expand([r], '2027-08-01', '2027-08-31'))).toMatchObject([{ starts: '2027-08-09T17:00', ends: '2027-08-12T12:00' }]);
    expect(cd.stretches(cd.expand([{ ...r, when: { type: 'dates', from: '2027-08-10' } }], '2027-08-01', '2027-08-31'))).toMatchObject([{ starts: '2027-08-09T17:00', ends: '2027-08-10T12:00' }]);
    expect(cd.expand([r, { ...r, id: 'b', when: { type: 'weekly', weekday: 3 } }], '2027-08-11', '2027-08-11').get('2027-08-11').end).toBe(null);   // the later end: midnight
  });
  test('what a rule does not know is not kept', () => {
    expect(cd.clean({ ...SHABBOS, x: 1, when: { ...SHABBOS.when, month: 3, note: 'y' } })).toEqual(SHABBOS);
    for (const r of FIRM) expect(cd.clean(r)).toEqual(r);
  });
  test('closed wins over quiet, whichever is listed first', () => {
    for (const rules of [[SHABBOS, CHRISTMAS], [CHRISTMAS, SHABBOS]]) {
      expect(cd.expand(rules, '2027-12-25', '2027-12-25').get('2027-12-25')).toMatchObject({ effect: 'closed', name: 'Shabbos', eve: '18:00', end: '22:00' });
    }
  });
});

describe('a list that cannot be used says why', () => {
  const ok = rule({ type: 'weekly', weekday: 1 });
  test.each([
    ['not a list', {}, /list of rules/],
    ['no effect', [{ ...ok, effect: 'shut' }], /closed or quiet/],
    ['no name', [{ ...ok, name: ' ' }], /name/],
    ['the same id twice', [ok, ok], /used twice/],
    ['a bad hour', [{ ...ok, eve: '6pm' }], /eve must be a time/],
    ['weekday 7', [rule({ type: 'weekly', weekday: 7 })], /weekday/],
    ['Feb 30', [rule({ type: 'yearly', month: 2, day: 30 })], /real month and day/],
    ['nth 0', [rule({ type: 'nth', month: 5, weekday: 1, nth: 0 })], /nth/],
    ['an unknown calendar', [rule({ type: 'calendar', calendar: 'toString', days: ['x'] })], /no known holiday calendar/],
    ['an unknown holiday', [rule({ type: 'calendar', calendar: 'jewish', days: ['Groundhog Day'] })], /holidays of that calendar/],
    ['a date that is not one', [rule({ type: 'dates', from: '2027-02-30' })], /real dates/],
    ['a range backwards', [rule({ type: 'dates', from: '2027-02-03', to: '2027-02-01' })], /ends before/],
    ['an unknown kind', [rule({ type: 'moon' })], /unknown kind/],
  ])('%s', (_l, rules, want) => {
    expect(cd.problem(rules)).toMatch(want);
    expect(() => cd.parse(JSON.stringify(rules))).toThrow(want);
    expect(registry.validate('firm_closed_days', JSON.stringify(rules))).toMatch(want);
  });
  test('a good list passes', () => {
    expect(cd.problem(FIRM)).toBeNull();
    expect(cd.problem([])).toBeNull();
    expect(registry.validate('firm_closed_days', JSON.stringify(FIRM))).toBe(true);
  });
});

describe('the rules must be known before anything is scheduled', () => {
  test('no row, a blank row, a broken row, an unreadable database: each throws', async () => {
    for (const [v, why] of [[null, /not set/], ['  ', /not set/], ['{', /not valid JSON/], ['[{}]', /rule 1/]]) {
      useRules(v);
      await expect(cal.nextBusinessDay(at('2026-12-22T12:00'))).rejects.toThrow(why);
      await expect(cal.isWorkday('2026-12-22T12:00:00')).rejects.toThrow(why);
    }
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    firmConfig._test({ resetCache: true, db: { query: async () => { throw new Error('down'); } } });
    await expect(cal.nextOpenTime(at('2026-12-22T12:00'))).rejects.toThrow(/could not be read/);
    err.mockRestore();
  });
  test('an empty list is a firm open every day, and nobody asks Hebcal', async () => {
    useRules([]);
    expect(local(await cal.nextBusinessDay(at('2026-12-25T19:30'), { timeOfDay: '09:00' }))).toBe('2026-12-26T09:00');
    expect((await cal.isWorkday('2026-12-26T12:00:00')).workday).toBe(true);
    useRules([CHRISTMAS]);
    await cal.nextBusinessDay(at('2026-12-24T12:00'));
    expect(global.fetch).not.toHaveBeenCalled();
    useRules(FIRM);
    await cal.nextBusinessDay(at('2026-12-24T12:00'));
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('a quiet day (Friday, Dec 25 2026)', () => {
  beforeEach(() => useRules(FIRM));
  const deadline = async (from, params) => local((await fns.business_deadline({ from: at(from).toISOString(), ...params })).output.deadline_at);

  test('a message due that day moves to the next allowed day at its own hour', async () => {
    expect(await deadline('2026-12-24T15:16', { days: 1, time: '09:18', noSunday: true })).toBe('2026-12-28T09:18');
    expect(await deadline('2026-12-24T15:16', { days: 1, time: '09:18' })).toBe('2026-12-27T09:18');
  });
  test('"now" is not open on it, and is the evening before and after midnight on Sunday', async () => {
    expect(await deadline('2026-12-25T12:02', { days: 0, time: '09:00', orNow: true, noSunday: true })).toBe('2026-12-28T09:00');
    expect(await deadline('2026-12-24T19:30', { days: 0, time: '09:00', orNow: true, noSunday: true })).toBe('2026-12-24T19:30');
  });
  test('a staff deadline may fall on it', async () => {
    for (const quietDays of [false, 'false']) expect(await deadline('2026-12-24T15:16', { days: 1, time: '09:18', quietDays })).toBe('2026-12-25T09:18');
    for (const quietDays of [true, 'true', '', null]) expect(await deadline('2026-12-24T15:16', { days: 1, time: '09:18', quietDays })).toBe('2026-12-27T09:18');
  });
  test('an appointment reminder keeps its time; the office is open; a welcome is not held', async () => {
    const r = await cal.prevBusinessDay(at('2026-12-27T11:00'), [{ hoursBack: 48, sameTimeAsAnchor: true }], { notBefore: at('2026-12-01T00:00') });
    expect(local(r.scheduledAt)).toBe('2026-12-25T11:00');
    expect(await cal.isWorkday('2026-12-25T12:00:00')).toMatchObject({ workday: true, closedName: null });
    expect(local(await cal.nextOpenTime(at('2026-12-25T12:00'), { delayMs: 660000 }))).toBe('2026-12-25T12:11');
  });
});

describe('a closed day', () => {
  beforeEach(() => useRules(FIRM));
  test('from its eve to its end, for every kind of scheduling', async () => {
    expect(local(await cal.nextBusinessDay(at('2026-12-18T18:00'), { orNow: true }))).toBe('2026-12-20T09:00');
    expect(local(await cal.nextBusinessDay(at('2026-12-18T17:59'), { orNow: true }))).toBe('2026-12-18T17:59');
    expect(local(await cal.nextOpenTime(at('2026-12-19T12:00')))).toBe('2026-12-19T22:00');
    const r = await cal.prevBusinessDay(at('2026-12-20T11:00'), [{ hoursBack: 24, sameTimeAsAnchor: true }], { notBefore: at('2026-12-01T00:00') });
    expect(local(r.scheduledAt)).toBe('2026-12-18T11:00');
  });
  test('isWorkday says which rule, and when it opens again', async () => {
    expect(await cal.isWorkday('2026-12-18T19:00:00')).toMatchObject({ workday: false, isShabbos: true, isHoliday: false, closedName: 'Shabbos', workdayIn: 27 * 60 });
    expect((await cal.isWorkday('2026-12-19T22:00:00')).workday).toBe(true);
    hebcal([['2026-12-17', 'Pesach I'], ['2026-12-18', 'Pesach II']]);
    // Thursday, Friday and Shabbos run together: open Saturday at 22:00.
    expect(await cal.isWorkday('2026-12-17T12:00:00')).toMatchObject({ workday: false, isShabbos: false, isHoliday: true, holidayName: 'Pesach I', closedName: 'Pesach I', workdayIn: 58 * 60 });
  });
  test('a rule with no hours is the whole civil day', async () => {
    useRules([rule({ type: 'weekly', weekday: 0 }, { name: 'Sunday' })]);
    expect((await cal.isWorkday('2026-12-19T23:59:00')).workday).toBe(true);
    expect(await cal.isWorkday('2026-12-20T23:00:00')).toMatchObject({ workday: false, closedName: 'Sunday', workdayIn: 60 });
    expect(local(await cal.nextOpenTime(at('2026-12-20T12:00')))).toBe('2026-12-21T09:00');
    expect(local(await cal.nextOpenTime(at('2026-12-20T12:00'), { rollTime: '10:30' }))).toBe('2026-12-21T10:30');
  });
});

describe('the script that stores this firm\'s list', () => {
  const SRC = require('fs').readFileSync(require.resolve('../ref/migrations/2026-12-23_closed_days.console.js'), 'utf8');
  /** A console: one settings row behind the SU query route, as routes/admin.dbConsole.js answers. */
  const run = async (row, broken = false) => {
    const lines = [], writes = [];
    const apiSend = async (url, method, { query, allowWrite }) => {
      expect([url, method]).toEqual(['/admin/db/query', 'POST']);
      if (/^SELECT /.test(query)) return { ok: true, rows: row === null ? [] : [{ value: row }] };
      expect(allowWrite).toBe(true); writes.push(query);
      if (!broken) row = /VALUES \('firm_closed_days', '([^']*)'\)$/.exec(query)[1];
      return { ok: true, rows: { affectedRows: 1 } };
    };
    await new Function('apiSend', 'console', `return ${SRC.slice(SRC.indexOf('(async'))}`)(apiSend, { log: (l) => lines.push(l) });
    return { lines, writes, row };
  };
  test('stores a list the code accepts: the rules the tests above run on', async () => {
    const r = await run(null);
    expect(r.lines).toEqual([expect.stringMatching(/^GO — /)]);
    expect(cd.parse(r.row)).toEqual(FIRM);
    expect((await run(r.row)).writes).toEqual([]);          // again: nothing to do
  });
  test('refuses to overwrite another list, and says so when the write did not take', async () => {
    const other = await run('[]');
    expect(other.writes).toEqual([]);
    expect(other.lines[0]).toMatch(/^NO-GO — .*already holds/);
    expect((await run(null, true)).lines[0]).toMatch(/^NO-GO — .*read back/);
  });
});

describe('the script that adds the five quiet holidays', () => {
  const SRC = require('fs').readFileSync(require.resolve('../ref/migrations/2026-12-23_quiet_holidays.console.js'), 'utf8');
  const unq = (s) => s.replace(/''/g, "'");
  const run = async (row, broken = false) => {
    const lines = [], writes = [];
    const apiSend = async (url, method, { query, allowWrite }) => {
      expect([url, method]).toEqual(['/admin/db/query', 'POST']);
      if (/^SELECT /.test(query)) return { ok: true, rows: row === null ? [] : [{ value: row }] };
      expect(allowWrite).toBe(true); writes.push(query);
      const m = /SET `value` = '((?:[^']|'')*)' WHERE `key` = 'firm_closed_days' AND `value` = '((?:[^']|'')*)'$/.exec(query);
      if (!broken && unq(m[2]) === row) row = unq(m[1]);
      return { ok: true, rows: { affectedRows: 1 } };
    };
    await new Function('apiSend', 'console', `return ${SRC.slice(SRC.indexOf('(async'))}`)(apiSend, { log: (l) => lines.push(l) });
    return { lines, writes, row };
  };
  test('adds them, quiet, on the right dates; again changes nothing', async () => {
    const r = await run(JSON.stringify(FIRM));
    expect(r.lines).toEqual([expect.stringMatching(/^GO — /)]);
    const rules = cd.parse(r.row);
    expect(rules.slice(0, 3)).toEqual(FIRM);
    const quiet = [...cd.expand(rules, '2027-01-01', '2027-12-31')].filter(([, v]) => v.effect === 'quiet').map(([d, v]) => [d, v.name]);
    expect(quiet).toEqual([['2027-01-01', "New Year's Day"], ['2027-05-31', 'Memorial Day'], ['2027-07-04', 'July 4th'], ['2027-09-06', 'Labor Day'], ['2027-11-25', 'Thanksgiving']]);
    expect((await run(r.row)).writes).toEqual([]);
  });
  test('refuses a missing or different list, and says so when the write did not take', async () => {
    for (const other of [null, '[]']) {
      const r = await run(other);
      expect(r.writes).toEqual([]);
      expect(r.lines[0]).toMatch(/^NO-GO — /);
    }
    expect((await run(JSON.stringify(FIRM), true)).lines[0]).toMatch(/^NO-GO — .*read back/);
  });
});
