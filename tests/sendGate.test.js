/**
 * The block at sending (services/sendGate.js) and what it stands on: the real
 * hours of a closure, the last good list, the stored holiday dates. The rules
 * and the stored dates are this file's own; the clock is fixed per test.
 */
'use strict';
process.env.FIRM_TIMEZONE = 'America/Detroit';
const { DateTime } = require('luxon');
const { SHABBOS, YOM_TOV, CHRISTMAS, FIRM, calendarData } = require('./helpers/closedDayRules');

const mockAlert = jest.fn(async () => {});
jest.mock('../lib/alerting', () => ({ alert: (...a) => mockAlert(...a) }));
const mockOut = [];
let mockFail = null;
jest.mock('../services/adapters/phone/ringcentral', () => ({
  capabilities: { sms: true, mms: true },
  sendSms: async (db, m) => { if (mockFail) throw mockFail; mockOut.push(['sms', m.to, m.message]); return { id: 1 }; },
  sendMms: async (db, m) => { mockOut.push(['mms', m.to, m.text]); return { id: 1 }; },
}));
jest.mock('../services/adapters/email/smtp', () => ({ sendEmail: async (db, m) => { mockOut.push(['email', m.to, m.subject]); return { messageId: 'm' }; } }));
jest.mock('../lib/credentialInjection', () => ({ ...jest.requireActual('../lib/credentialInjection'), loadCredential: async () => ({ id: 1, type: 'oauth2' }) }));
const mockOptedOut = new Set();
jest.mock('../services/optoutService', () => ({
  findOptedOut: async (db, c, to) => (mockOptedOut.has(to) ? [{ destination: to }] : []),
  assertNotOptedOut: async () => {}, isOptOutRefusal: () => false,
}));

const firmConfig = require('../lib/firmConfig');
const closedHours = require('../services/closedHours');
const cal = require('../services/calendarService');
const gate = require('../services/sendGate');
const phone = require('../services/phoneService');
const email = require('../services/emailService');
const comm = require('../lib/internal_functions/communication');

const at = (s) => DateTime.fromISO(s, { zone: 'America/Detroit' }).toJSDate();
const local = (d) => DateTime.fromJSDate(new Date(d), { zone: 'America/Detroit' }).toFormat("yyyy-LL-dd'T'HH:mm");
// Far enough either side that a 45-day look ahead is covered by what is stored.
const RANGE = { from: '2026-05-01', to: '2028-12-31' };
// Real sunsets, 48075. The firm closes 40 minutes before and reopens 72 after.
const SUNS = { '2026-06-12': '21:10', '2026-06-13': '21:11', '2026-12-18': '17:02', '2026-12-19': '17:02', '2026-12-25': '17:05', '2026-12-26': '17:06' };
const WINTER = calendarData({ ...RANGE, suns: SUNS });

let settings, jobs, claims, db;
function firm({ rules = FIRM, data = WINTER, last, more = {} } = {}) {
  settings = { ...more };
  if (data) settings.firm_calendar_data = data;
  if (rules !== null) settings.firm_closed_days = typeof rules === 'string' ? rules : JSON.stringify(rules);
  if (last !== undefined) settings.firm_closed_days_last_good = last;
  jobs = []; claims = new Set();
  db = {
    getConnection: async () => {},
    query: async (sql, p = []) => {
      if (/FROM app_settings/.test(sql)) return [Object.entries(settings).map(([key, value]) => ({ key, value }))];
      if (/INTO app_settings/.test(sql)) { settings.firm_closed_days_last_good = p[0]; return [{}]; }
      if (/FROM users/.test(sql)) return [[{ email: 'It@firm.example', phone: '(248) 555-0100' }]];
      if (/SELECT email FROM email_credentials/.test(sql)) return [[{ email: 'office@firm.example' }]];
      if (/FROM email_credentials/.test(sql)) return [[{ id: 1, email: p[0], provider: 'smtp', from_name: 'F' }]];
      if (/FROM phone_lines/.test(sql)) return [[{ id: 1, phone_number: '2485550199', provider: 'ringcentral', active: 1, mms_capable: 1, credential_id: 1 }]];
      if (/INTO scheduled_jobs/.test(sql)) { jobs.push({ id: jobs.length + 1, when: local(p[0]), name: p[1], data: p[2] }); return [{ insertId: jobs.length }]; }
      if (/INTO request_idempotency/.test(sql)) {
        if (claims.has(p[2])) throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
        claims.add(p[2]); return [{ insertId: 1 }];
      }
      if (/DELETE FROM request_idempotency/.test(sql)) { claims.clear(); return [{}]; }
      if (/SELECT.*FROM request_idempotency/s.test(sql)) return [[{ status: 'applied', result: '{"id":1}' }]];
      return [[]];
    },
  };
  closedHours._reset();
  firmConfig._test({ resetCache: true, db });
}
const clock = (s) => jest.setSystemTime(at(s));
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
  mockOut.length = 0; mockAlert.mockClear(); mockOptedOut.clear(); mockFail = null;
  global.fetch = jest.fn(async () => { throw new Error('offline'); });
  jest.spyOn(console, 'log').mockImplementation(() => {}); jest.spyOn(console, 'warn').mockImplementation(() => {}); jest.spyOn(console, 'error').mockImplementation(() => {});
  firm();
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });
afterAll(() => firmConfig._test({ db: null, resetCache: true }));

const state = async (s) => { const r = (await cal.openStates(at(s), 5))(at(s)); return [r.state, r.until && local(r.until)]; };

describe('when the firm is closed', () => {
  test('from before the stored sunset to after it, not the rule\'s fixed hours', async () => {
    expect(await state('2026-12-25T16:24')).toEqual(['quiet', '2026-12-26T00:00']);
    expect(await state('2026-12-25T16:25')).toEqual(['closed', '2026-12-26T18:18']);
    expect(await state('2026-12-26T18:17')).toEqual(['closed', '2026-12-26T18:18']);
    expect(await state('2026-12-26T18:18')).toEqual(['open', null]);
    expect(await state('2026-06-12T20:29')).toEqual(['open', null]);
    expect(await state('2026-06-12T20:30')).toEqual(['closed', '2026-06-13T22:23']);
  });
  test('by the rule\'s own hours where no sunset is stored', async () => {
    expect(await state('2027-01-08T17:59')).toEqual(['open', null]);
    expect(await state('2027-01-08T18:00')).toEqual(['closed', '2027-01-09T22:00']);
  });
  test('a sunset is not lent to a rule for the plain civil day, nor to a quiet day', async () => {
    firm({ rules: [{ id: 's', name: 'Saturday', effect: 'closed', when: { type: 'weekly', weekday: 6 } }, { ...CHRISTMAS, when: { type: 'yearly', month: 12, day: 25 } }] });
    expect(await state('2026-12-25T17:00')).toEqual(['quiet', '2026-12-26T00:00']);
    expect(await state('2026-12-26T20:00')).toEqual(['closed', '2026-12-27T00:00']);
  });
  test('the firm\'s own minutes around sunset; a blank or odd value is the usual one', async () => {
    firm({ more: { shabbos_lead_min: '18', shabbos_end_min: '0' } });
    expect(await state('2026-12-25T16:47')).toEqual(['closed', '2026-12-26T17:06']);
    expect((await state('2026-12-25T16:46'))[0]).toBe('quiet');
    firm({ more: { shabbos_lead_min: '', shabbos_end_min: 'x' } });
    expect(await state('2026-12-25T16:25')).toEqual(['closed', '2026-12-26T18:18']);
  });
  test('a rule with hours of its own keeps them', async () => {
    firm({ rules: [{ ...SHABBOS, fixed: true }] });
    expect(await state('2026-12-25T17:59')).toEqual(['open', null]);
    expect(await state('2026-12-25T18:00')).toEqual(['closed', '2026-12-26T22:00']);
    expect(mockAlert).not.toHaveBeenCalled();
  });
  test('no sunset times stored, or unreadable: the fixed hours, said once an hour', async () => {
    for (const data of [null, '{']) {
      firm({ data, rules: [SHABBOS] }); mockAlert.mockClear(); clock('2026-12-25T10:00');
      for (let i = 0; i < 3; i++) expect(await state('2026-12-25T17:30')).toEqual(['open', null]);
      expect(mockAlert.mock.calls.map(([, a]) => [a.kind, a.severity])).toEqual([['closed_days_no_sunset', 'critical']]);
      clock('2026-12-25T11:01'); await state('2026-12-25T17:30');
      expect(mockAlert).toHaveBeenCalledTimes(2);
    }
  });
  test('sunset times that end within 45 days are said while there is still time', async () => {
    for (const [to, n] of [['2027-02-08', 0], ['2027-02-07', 1]]) {
      firm({ data: calendarData({ ...RANGE, to, suns: SUNS }), rules: [SHABBOS] }); mockAlert.mockClear(); clock('2026-12-24T12:00');
      await state('2026-12-22T10:00');
      expect(mockAlert).toHaveBeenCalledTimes(n);
    }
  });
  test('new dates are read as soon as they are stored', async () => {
    expect((await state('2026-12-25T17:30'))[0]).toBe('closed');
    settings.firm_calendar_data = calendarData({ ...RANGE, suns: { '2026-12-25': '20:00' } }); firmConfig._test({ resetCache: true, db });
    expect((await state('2026-12-25T17:30'))[0]).toBe('quiet');
  });
  test('scheduling keeps the same hours: 17:00 on a winter Friday is after sunset', async () => {
    expect(local(await cal.nextBusinessDay(at('2026-12-18T09:00'), { timeOfDay: '17:00' }))).toBe('2026-12-20T17:00');
    expect(local(await cal.nextBusinessDay(at('2026-12-18T09:00'), { timeOfDay: '16:00' }))).toBe('2026-12-18T16:00');
    expect((await cal.isWorkday('2026-12-18T16:00:00-05:00')).workday).toBe(true);     // read as written, whatever the server's zone
    expect((await cal.isWorkday('2026-12-18T16:30:00-05:00')).workday).toBe(false);
  });
});

describe('the holiday dates', () => {
  const PESACH = calendarData({ ...RANGE, suns: { '2027-04-21': '20:21', '2027-04-24': '20:25' }, holidays: [['2027-04-21', 'Erev Pesach'], ['2027-04-22', 'Pesach I'], ['2027-04-23', 'Pesach II'], ['2027-04-24', "Pesach III (CH''M)"]] });
  const answers = (items) => { global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ items }) })); };
  test('come from what is stored, and nobody waits on Hebcal', async () => {
    firm({ data: PESACH });
    expect(await state('2027-04-21T19:40')).toEqual(['open', null]);
    expect(await state('2027-04-21T19:41')).toEqual(['closed', '2027-04-22T22:00']);
    expect(await state('2027-04-23T12:00')).toEqual(['closed', '2027-04-23T22:00']);
    expect(await state('2027-04-24T12:00')).toEqual(['closed', '2027-04-24T21:37']);
    expect((await state('2027-04-25T12:00'))[0]).toBe('open');                       // Chol Hamoed is not on this list
    expect(local(await cal.nextBusinessDay(at('2027-04-21T12:00'), { timeOfDay: '10:00' }))).toBe('2027-04-25T10:00');
    expect(global.fetch).not.toHaveBeenCalled();
  });
  const SHORT = calendarData({ from: '2026-05-01', to: '2026-12-31', suns: SUNS });
  test('are not guessed: past what is stored Hebcal is asked, and no answer is an error', async () => {
    firm({ data: SHORT });
    await expect(cal.nextBusinessDay(at('2026-12-22T12:00'))).rejects.toMatchObject({ code: 'CLOSED_DAYS_UNKNOWN' });
    answers([{ date: '2027-01-12', title: 'Pesach I', category: 'holiday' }]);
    expect(local(await cal.nextBusinessDay(at('2027-01-12T08:00'), { timeOfDay: '10:00' }))).toBe('2027-01-13T10:00');
  });
  test('a calendar that is not among the stored ones is asked for, not taken as empty', async () => {
    firm({ data: JSON.stringify({ ...JSON.parse(WINTER), holidays: {} }) });
    await expect(cal.nextBusinessDay(at('2026-12-22T12:00'))).rejects.toMatchObject({ code: cal.UNKNOWN });
  });
  test('an error answer is no answer, whatever its body says', async () => {
    firm({ data: null }); global.fetch = jest.fn(async () => ({ ok: false, status: 503, json: async () => ({ items: [] }) }));
    await expect(cal.nextBusinessDay(at('2026-12-21T09:00'), { timeOfDay: '10:00' })).rejects.toMatchObject({ code: cal.UNKNOWN });
  });
  test('with nothing stored Hebcal is asked once, not at every message', async () => {
    firm({ data: null }); clock('2027-02-02T12:00'); answers([]);
    for (let i = 0; i < 3; i++) expect(await gate.check(db)).toBe(null);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
  test('an ordinary day whose name begins like a holiday\'s is not one', () => {
    const { expand } = require('../lib/closedDays');
    const ev = (title) => [...expand([YOM_TOV], '2026-08-14', '2026-08-14', [{ date: '2026-08-14', title, category: 'holiday' }])].length;
    expect(['Rosh Hashana LaBehemot', 'Rosh Hashana 5787', 'Rosh Hashana II', 'Rosh Hashana'].map(ev)).toEqual([0, 1, 1, 1]);
  });
});

describe('when the list cannot be read', () => {
  test('a list that reads well is saved once, and used with an alert when the list breaks', async () => {
    clock('2026-12-22T10:00');
    await cal.loadRules();
    expect(settings.firm_closed_days_last_good).toBe(JSON.stringify(FIRM));
    for (const broken of [null, '{oops', '[{"id":"x"}]']) {
      firm({ rules: broken, last: JSON.stringify([SHABBOS]) });
      expect(await cal.loadRules()).toEqual([SHABBOS]);
      expect(settings.firm_closed_days_last_good).toBe(JSON.stringify([SHABBOS]));
    }
    mockAlert.mockClear();
    firm({ rules: null, last: JSON.stringify([SHABBOS]) });
    for (let i = 0; i < 3; i++) await cal.loadRules();
    expect(mockAlert).toHaveBeenCalledTimes(1);          // one an hour, not one a send
    clock('2026-12-22T11:01'); await cal.loadRules(); expect(mockAlert).toHaveBeenCalledTimes(2);
    expect(mockAlert.mock.calls[0][1]).toMatchObject({ severity: 'critical', title: expect.stringMatching(/last good copy/) });
  });
  test('no copy either: automated mail waits ten minutes; replies, people and alerts go', async () => {
    clock('2026-12-22T12:30');
    firm({ rules: null });
    const ask = async (purpose) => { const h = await gate.check(db, { purpose }); return h && [h.state, local(h.until)]; };
    for (const p of ['automated', 'staff', 'reminder']) expect(await ask(p)).toEqual(['unknown', '2026-12-22T12:40']);
    for (const p of ['reply', 'person', 'alert', 'later']) expect(await ask(p)).toBe(null);
  });
});

describe('who waits, and until when', () => {
  const until = async (now, o) => { const h = await gate.check(db, { now: at(now), ...o }); return h && local(h.until); };
  test.each([
    // purpose     closed (Shabbos)       quiet (Christmas noon)
    ['automated', '2026-12-26T18:18', '2026-12-26T18:18'],
    ['staff', '2026-12-26T18:18', null],
    ['reminder', '2026-12-26T18:18', null],
    ['later', '2026-12-26T18:18', null],
    ['alert', null, null],
    ['reply', null, null],
    ['person', null, null],
  ])('%s', async (purpose, closed, quiet) => {
    expect(await until('2026-12-26T10:00', { purpose })).toBe(closed);
    expect(await until('2026-12-25T12:00', { purpose })).toBe(quiet);
    expect(await until('2026-12-22T12:00', { purpose })).toBe(null);
  });
  test('an unknown purpose is an error, not a pass', async () => {
    await expect(gate.check(db, { purpose: 'urgent' })).rejects.toThrow(/unknown purpose/);
  });
  test('the firm\'s own people count as staff on a quiet day; one outsider on the line does not', async () => {
    const q = (to) => until('2026-12-25T12:00', { to });
    for (const to of ['it@FIRM.example', 'IT <it@firm.example>', 'it@firm.example, office@firm.example', '+12485550100']) expect(await q(to)).toBe(null);
    for (const to of ['client@example.com', 'it@firm.example,client@example.com', '2485550101', '', null]) expect(await q(to)).toBe('2026-12-26T18:18');
  });
  test('reopening at night waits for the morning; a next-day message keeps its hour', async () => {
    expect(await until('2026-06-13T12:00', {})).toBe('2026-06-14T09:00');
    expect(await until('2026-12-18T17:10', { how: 'next_day' })).toBe('2026-12-20T17:10');
    expect(await until('2026-12-25T11:00', { how: 'next_day' })).toBe('2026-12-27T11:00');
    expect(await until('2026-12-18T23:10', { how: 'next_day' })).toBe('2026-12-20T09:00');
    expect(await until('2026-12-25T11:00', { how: 'next_day', purpose: 'reminder' })).toBe(null);
  });
  test('the next morning is when the firm opens, not nine by habit', async () => {
    // Sunday first. 2026-06-14 and 2026-12-20 are Sundays.
    const sunday = (h) => firm({ more: { firm_hours: JSON.stringify([h, null, null, null, null, null, null]) } });
    for (const [h, want] of [[['10:30', '18:00'], '10:30'], [['08:15', '18:00'], '08:15'], [null, '09:00'], [['06:00', '18:00'], '09:00'], [['22:00', '23:00'], '09:00']]) {
      sunday(h);
      expect(await until('2026-06-13T12:00', {})).toBe(`2026-06-14T${want}`);
      expect(await until('2026-12-18T23:10', { how: 'next_day' })).toBe(`2026-12-20T${want}`);
    }
    firm({ more: { firm_hours: 'x' } });
    expect(await until('2026-06-13T12:00', {})).toBe('2026-06-14T09:00');
  });
  test('Christmas on a Shabbos: quiet for what is left of the day after nightfall', async () => {
    expect(await state('2027-12-25T12:00')).toEqual(['closed', '2027-12-25T22:00']);
    expect(await state('2027-12-25T22:30')).toEqual(['quiet', '2027-12-26T00:00']);
  });
  test('a step may say it is fine on a quiet day; a decision asked of staff is', async () => {
    const step = async (now, fn, params) => { const h = await gate.beforeStep(db, { fn, params, now: at(now) }); return h && local(h.until); };
    expect(await step('2026-12-25T12:00', 'send_sms', { to: '2485550123', when_closed: 'quiet' })).toBe(null);
    expect(await step('2026-12-26T12:00', 'send_sms', { to: '2485550123', when_closed: 'quiet' })).toBe('2026-12-26T18:18');
    expect(await step('2026-12-25T12:00', 'request_decision', { recipient_kind: 'user' })).toBe(null);
    expect(await step('2026-12-25T12:00', 'request_decision', { recipient_kind: 'contact' })).toBe('2026-12-26T18:18');
    for (const fn of ['request_decision', 'esign_send_from_template', 'esign_recall', 'esign_remind']) expect(await step('2026-12-26T12:00', fn, { recipient_kind: 'user' })).toBe('2026-12-26T18:18');
  });
  test('the check itself failing holds the message for ten minutes; it is not an error', async () => {
    clock('2026-12-22T12:00'); jest.spyOn(cal, 'openStates').mockRejectedValue(new Error('db gone'));
    expect(local((await gate.check(db)).until)).toBe('2026-12-22T12:10');
    expect(await gate.check(db, { purpose: 'alert' })).toBe(null);
  });
  test('not knowing who is staff waits', async () => {
    const q = db.query; db.query = async (s, p) => { if (/FROM users/.test(s)) throw new Error('gone'); return q(s, p); };
    expect(await until('2026-12-25T12:00', { to: 'it@firm.example' })).toBe('2026-12-26T18:18');
  });
  test('a stretch that ends before the working day waits for the morning', () => {
    const ends = at('2026-12-24T05:00'), states = (t) => (t < ends ? { state: 'closed', until: ends } : { state: 'open' });
    expect(local(gate.releaseAt(states, at('2026-12-23T22:00'), (x) => x.state === 'closed', 'reopen'))).toBe('2026-12-24T09:00');
  });
  test('a step set to skip is put off, not passed over, while the days are unknown', async () => {
    firm({ rules: null }); clock('2026-12-23T12:00');
    const r = await gate.beforeStep(db, { fn: 'send_sms', params: { to: '2485550123', when_closed: 'skip' } });
    expect([r.skip, r.state, local(r.until)]).toEqual([undefined, 'unknown', '2026-12-23T12:10']);
  });
  test('a firm with no closed days sends always', async () => {
    firm({ rules: [] });
    expect(await until('2026-12-26T10:00', {})).toBe(null);
  });
});

describe('the two senders', () => {
  const sms = (opts) => phone.sendSms(db, '2485550199', '2485550123', 'hi', opts);
  const mail = (o) => email.sendEmail(db, { from: 'office@firm.example', to: 'client@example.com', subject: 's', text: 't', ...o });
  test('open: nothing is stored', async () => {
    clock('2026-12-22T12:00');
    await sms({ sentBy: 0 }); await mail({ sent_by: 0 });
    expect(mockOut.map((x) => x[0])).toEqual(['sms', 'email']); expect(jobs).toEqual([]);
  });
  test('closed: held unless a person sent it or it answers someone; an unlabelled caller is held', async () => {
    clock('2026-12-26T10:00');
    for (const o of [undefined, {}, { sentBy: 0 }, { sentBy: 0, purpose: 'staff' }]) expect(await sms(o)).toMatchObject({ held: true, until: at('2026-12-26T18:18').toISOString() });
    expect(await mail({})).toMatchObject({ held: true }); expect(await mail({ sent_by: 0 })).toMatchObject({ held: true });
    expect(await phone.sendMms(db, '2485550199', '2485550123', 'pic', 'https://x.example/a.png', { sentBy: 0 })).toMatchObject({ held: true });
    expect(mockOut).toEqual([]); expect(jobs).toHaveLength(7); expect(new Set(jobs.map((j) => j.when))).toEqual(new Set(['2026-12-26T18:18']));
    await sms({ sentBy: 6 }); await sms({ sentBy: 0, purpose: 'reply' }); await mail({ sent_by: 6 }); await mail({ sent_by: 0, purpose: 'reply' });
    expect(mockOut).toHaveLength(4); expect(jobs).toHaveLength(7);
  });
  test('a held message goes once, whole, when the firm reopens', async () => {
    clock('2026-12-26T10:00');
    await sms({ sentBy: 0 }); await mail({ sent_by: 0, attachments: [{ filename: 'a', content: Buffer.from('xyz') }] });
    expect(JSON.parse(jobs[1].data).args[0].attachments).toEqual([{ filename: 'a', content: 'eHl6', encoding: 'base64' }]);
    expect(await gate.release(db, jobs[0])).toMatchObject({ deferred: true, retryAtMs: at('2026-12-26T18:18').getTime() });
    expect(mockOut).toEqual([]);
    clock('2026-12-26T18:18');
    for (const j of jobs) expect(await gate.release(db, j)).toMatchObject({ sent: true });
    expect(mockOut).toEqual([['sms', '+12485550123', 'hi'], ['email', 'client@example.com', 's']]);
    await gate.release(db, jobs[0]);                       // delivered twice by the queue
    expect(mockOut).toHaveLength(2);
  });
  test.each([
    ['a reply lost on the way', () => new TypeError('fetch failed')],
    ['a connection cut after sending', () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })],
    ['the provider\'s own 5xx', () => new Error('RingCentral SMS 502: bad gateway')],
  ])('%s: it may have gone, so it is never sent again', async (_n, err) => {
    clock('2026-12-26T10:00'); await sms({ sentBy: 0 }); clock('2026-12-26T18:18');
    mockFail = err();
    await expect(gate.release(db, jobs[0])).rejects.toThrow();
    mockFail = null;
    await gate.release(db, jobs[0]).catch(() => {});
    expect(mockOut).toEqual([]);
  });
  test('a refusal, or a connection that never opened, is tried again', () => {
    for (const e of [new Error('RingCentral SMS 429: slow down'), Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), Object.assign(new Error('no'), { responseCode: 451 })]) expect(gate.mayHaveGone(e)).toBe(false);
  });
  test('a refused send can be tried again; an opt-out that came meanwhile stands', async () => {
    clock('2026-12-26T10:00'); await sms({ sentBy: 0 }); clock('2026-12-26T18:18');
    mockFail = new Error('provider down');
    await expect(gate.release(db, jobs[0])).rejects.toThrow('provider down');
    mockFail = null; mockOptedOut.add('2485550123');
    expect(await gate.release(db, jobs[0])).toMatchObject({ skipped: true });
    mockOptedOut.clear();
    expect(await gate.release(db, jobs[0])).toMatchObject({ sent: true });
  });
  test('only the callers named here reach sendEmailDirect, which does not ask', () => {
    const { execSync } = require('child_process');
    const files = execSync("grep -rl 'sendEmailDirect(' services routes lib --include='*.js'", { cwd: require('path').join(__dirname, '..') }).toString().trim().split('\n').sort();
    expect(files).toEqual(['routes/internal/emailTest.js', 'services/campaignService.js', 'services/emailService.js', 'services/mailbox/mailboxSendService.js']);
  });
});

describe('the e-sign functions, whose email is the provider\'s own', () => {
  const esign = require('../lib/internal_functions/esign');
  const esignSend = require('../services/esignSendService');
  const esignRows = require('../services/esignService');
  test('sent or recalled while closed: nothing reaches the provider, the call is stored', async () => {
    const sent = jest.spyOn(esignSend, 'sendFromTemplate').mockResolvedValue({}), recalled = jest.spyOn(esignSend, 'recallPipeline').mockResolvedValue({ row: { status: 'recalled' } });
    jest.spyOn(esignRows, 'getById').mockResolvedValue({ id: 4, status: 'sent', tracking_id: 'T' });
    const P = { template_id: 3, linkable_type: 'contact', linkable_id: '9', recipients: [{ name: 'A', email: 'a@example.com' }] };
    clock('2026-12-26T10:00');
    expect((await esign.esign_send_from_template(P, db)).output).toMatchObject({ sent: false, held: true });
    expect((await esign.esign_recall({ signing_request_id: 4 }, db)).output).toMatchObject({ recalled: false, held: true, request_id: 4 });
    expect(sent).not.toHaveBeenCalled(); expect(recalled).not.toHaveBeenCalled();
    expect(jobs.map((j) => [j.when, JSON.parse(j.data)])).toEqual([
      ['2026-12-26T18:18', { type: 'held_call', function_name: 'esign_send_from_template', params: P }],
      ['2026-12-26T18:18', { type: 'held_call', function_name: 'esign_recall', params: { signing_request_id: 4 } }]]);
    clock('2026-12-26T18:18');
    await esign.esign_recall({ signing_request_id: 4 }, db);
    expect(recalled).toHaveBeenCalledTimes(1);
  });
  test('the notice of a recall goes at once when a person recalled it, and waits when an automation did', async () => {
    jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => (k === 'email_automations' ? 'office@firm.example' : null));
    const row = { id: 4, document_name: 'D', recipients: [{ email: 'a@example.com' }] };
    clock('2026-12-26T10:00');
    await esignSend._tryNotifyRecall(db, row, 'r', 0);
    expect([mockOut.length, jobs.length]).toEqual([0, 1]);
    await esignSend._tryNotifyRecall(db, row, 'r', 6);
    expect([mockOut.length, jobs.length]).toEqual([1, 1]);
  });
});

describe('send functions run outside an engine', () => {
  const P = { from: '2485550199', to: '2485550123', message: 'hi', _variables: { a: 1 } };
  test('the call itself is stored, and runs again', async () => {
    clock('2026-12-26T10:00');
    expect(await comm.send_sms(P, db)).toMatchObject({ success: true, output: { held: true } });
    const data = JSON.parse(jobs[0].data);
    expect(data).toEqual({ type: 'held_call', function_name: 'send_sms', params: { from: P.from, to: P.to, message: 'hi' } });
    clock('2026-12-26T18:18');
    await comm.send_sms(data.params, db);
    expect(mockOut).toHaveLength(1); expect(jobs).toHaveLength(1);
  });
  describe('running it', () => {
    const { executeJob, JOB_DEFER } = require('../lib/job_executor');
    const go = () => executeJob(jobs[0], db);
    test('closed still: the same job, later', async () => {
      clock('2026-12-26T10:00'); await comm.send_sms(P, db);
      const out = await go();
      expect([out[JOB_DEFER], out.retryAtMs, jobs.length]).toEqual([true, at('2026-12-26T18:18').getTime(), 1]);
    });
    test('a text that may have gone is not sent again; one that surely did not is', async () => {
      clock('2026-12-26T10:00'); await comm.send_sms(P, db); clock('2026-12-26T18:18');
      mockFail = new Error('RingCentral SMS 429: slow down'); await expect(go()).rejects.toThrow('429');
      mockFail = new Error('RingCentral SMS 504: timeout'); await expect(go()).rejects.toThrow('504');
      mockFail = null; await go().catch(() => {});
      expect(mockOut).toEqual([]);
    });
    test('an e-sign call is tried once, whatever went wrong', async () => {
      clock('2026-12-26T10:00');
      const F = require('../lib/internal_functions');
      await F.esign_send_from_template({ template_id: 3, linkable_type: 'contact', linkable_id: '9', recipients: [{ name: 'A', email: 'a@example.com' }] }, db);
      const send = jest.spyOn(require('../services/esignSendService'), 'sendFromTemplate').mockRejectedValue(new Error('refused'));
      clock('2026-12-26T18:18');
      await expect(go()).rejects.toThrow('refused'); await go().catch(() => {});
      expect(send).toHaveBeenCalledTimes(1);
    });
  });
  test('when_closed: send goes, skip does not, next_day keeps the hour; a reminder goes on a quiet day only', async () => {
    clock('2026-12-26T10:00');
    await comm.send_sms({ ...P, when_closed: 'send' }, db); expect(mockOut).toHaveLength(1);
    expect(await comm.send_sms({ ...P, when_closed: 'skip' }, db)).toMatchObject({ output: { skipped: true } }); expect(jobs).toEqual([]);
    await comm.send_email({ from: 'office@firm.example', to: 'c@example.com', subject: 's', text: 't', when_closed: 'next_day' }, db);
    expect(jobs[0].when).toBe('2026-12-27T10:00');
    await comm.send_mms({ ...P, attachment_url: 'https://x.example/a.png' }, db); expect(jobs).toHaveLength(2);
    clock('2026-12-25T10:00');
    await comm.send_sms({ ...P, _send_purpose: 'reminder' }, db); expect(mockOut).toHaveLength(2);
    await comm.send_sms(P, db); expect(jobs).toHaveLength(3);
  });
  test('a stored reminder is still a reminder; the engine\'s other private marks are not kept', async () => {
    clock('2026-12-26T12:00');
    await comm.send_sms({ from: '2485550199', to: '2485550123', message: 'x', _send_purpose: 'reminder', _executionId: 4 }, db);
    expect(JSON.parse(jobs[0].data).params).toEqual({ from: '2485550199', to: '2485550123', message: 'x', _send_purpose: 'reminder' });
  });
  test('a reminder that would come after its appointment is passed over', async () => {
    const ask = (before) => gate.beforeStep(db, { fn: 'send_sms', params: P, reminder: true, before, now: at('2026-12-26T10:00') });
    expect(await ask('2026-12-26T17:00:00-05:00')).toMatchObject({ skip: true });
    expect(await ask('2026-12-27T17:00:00-05:00')).toMatchObject({ until: at('2026-12-26T18:18') });
    expect(await gate.beforeStep(db, { fn: 'create_task', params: {}, now: at('2026-12-26T10:00') })).toBe(null);
  });
});

describe('a person sending while the firm is closed', () => {
  const ask = async (auth, header, body) => {
    const out = {};
    await gate.confirmClosed({ auth, body, get: () => header }, { status: (c) => { out.status = c; return { json: (b) => { out.body = b; } }; } }, (e) => { out.next = e || true; });
    return out;
  };
  const JWT = { type: 'jwt', userId: 6 };
  test('is asked once; a yes, a quiet day, an open day and an API key are not', async () => {
    clock('2026-12-26T10:00');
    expect(await ask(JWT)).toMatchObject({ status: 409, body: { code: 'FIRM_CLOSED', closed_name: 'Shabbos', message: expect.stringMatching(/until Saturday at 6:18 PM/) } });
    expect(await ask(JWT, '1')).toEqual({ next: true });
    expect(await ask({ type: 'api_key' })).toEqual({ next: true });
    expect(await ask(JWT, undefined, { dry_run: true })).toEqual({ next: true });          // a preview sends nothing
    expect(await ask(JWT, undefined, { dry_run: 'no' })).toMatchObject({ status: 409 });
    clock('2026-12-25T10:00'); expect(await ask(JWT)).toEqual({ next: true });
    clock('2026-12-22T10:00'); expect(await ask(JWT)).toEqual({ next: true });
    firm({ rules: null }); expect(await ask(JWT)).toEqual({ next: true });
  });
});
