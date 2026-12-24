/**
 * The closed-days editor's service and routes over a fake settings table and a
 * fake hebcal.com: what the page is shown, what is refused and in what words,
 * who may do what, what the outside source is asked. Writing is proven on the
 * real database in closedDays.mysql.test.js.
 */
'use strict';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'closed-days-service-secret';
process.env.FIRM_TIMEZONE = 'America/Detroit';
const express = require('express');
const jwt = require('jsonwebtoken');
const { DateTime } = require('luxon');
const { SHABBOS, YOM_TOV, CHRISTMAS, FIRM } = require('./helpers/closedDayRules');
const { hebcalFake } = require('./helpers/hebcalFake');
const cd = require('../lib/closedDays');
const firmConfig = require('../lib/firmConfig');
const service = require('../services/closedDaysService');
const router = require('../routes/api.closedDays');

const HOURS = [['09:00', '18:00'], ['09:00', '18:00'], ['09:00', '18:00'], ['09:00', '18:00'], ['09:00', '18:00'], ['09:00', '18:00'], null];
const LIST = { rules: FIRM, hours: HOURS, night: ['21:00', '08:00'], before: 40, after: 72, calendars: ['jewish'] };
const realFetch = global.fetch;
let settings, db, sun, writes;
function firm(more = {}) {
  settings = { firm_closed_days: JSON.stringify(FIRM), firm_address: '["1 Main St","Southfield, MI 48075"]', ...more };
  for (const k of Object.keys(settings)) if (settings[k] === null) delete settings[k];
  writes = [];
  db = {
    query: async (sql, p = []) => {
      if (/^INSERT INTO jwt_api_audit_log/.test(sql.trim())) return [{}];
      if (/FROM app_settings/.test(sql)) return [Object.entries(settings).filter(([k]) => !Array.isArray(p[0]) || p[0].includes(k)).map(([key, value]) => ({ key, value }))];
      writes.push(sql); return [[]];
    },
  };
  service._reset();
  firmConfig._test({ resetCache: true, db });
  return firmConfig.ensureLoaded();
}
beforeEach(async () => {
  jest.useFakeTimers({ now: DateTime.fromISO('2026-12-24T12:00', { zone: 'America/Detroit' }).toMillis(), doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance'] });
  sun = hebcalFake(); global.fetch = sun.fetch;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  await firm();
});
afterEach(() => { global.fetch = realFetch; jest.useRealTimers(); jest.restoreAllMocks(); });
afterAll(() => firmConfig._test({ db: null, resetCache: true }));

describe('what the page is shown', () => {
  test('the stored list, the year it makes, the next date of each day, the catalog', async () => {
    const v = await service.view(db);
    expect(v).toMatchObject({ rules: FIRM, before: 40, after: 72, calendars: ['jewish'], broken: null, warning: null, today: '2026-12-24', zip: '48075', stamp: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(v.night).toEqual(['21:00', '08:00']);
    expect(v.hours).toEqual(cd.DEFAULT_HOURS);                                   // none stored yet
    expect(v.days['2026-12-25']).toMatchObject({ effect: 'quiet', name: 'Christmas', id: 'christmas' });
    expect(v.days['2026-12-26']).toMatchObject({ effect: 'closed', name: 'Shabbos', eve: '16:20', end: '18:12' });
    expect(v.days['2027-04-22']).toMatchObject({ effect: 'closed', name: 'Pesach I', eve: '20:20', end: '22:12' });
    expect(v.days['2027-04-26']).toBeUndefined();
    expect(v.next).toEqual({ shabbos: '2026-12-26', yom_tov: '2027-04-22', christmas: '2026-12-25' });
    expect(v.catalog.jewish.groups['Minor holidays']).toEqual(['Purim', 'Chanukah']);
    expect(writes).toEqual([]);
  });
  test('stored hours and minutes; stored dates that reach far enough are used without asking', async () => {
    const data = await service.gather({ rules: FIRM, calendars: [], have: null });
    expect([data.sunsets.length, data.from, data.to]).toEqual([763, '2026-11-23', '2028-12-24']);
    await firm({ firm_calendar_data: JSON.stringify(data), firm_hours: JSON.stringify(HOURS), shabbos_lead_min: '18', shabbos_end_min: '50' });
    sun.calls.length = 0;
    const v = await service.view(db);
    expect([v.hours, v.before, v.after, v.days['2026-12-26'].eve, sun.calls]).toEqual([HOURS, 18, 50, '16:42', []]);
    jest.setSystemTime(DateTime.fromISO('2028-01-02T12:00', { zone: 'America/Detroit' }).toMillis());   // under 400 days left
    await service.view(db);
    expect(sun.calls.length).toBeGreaterThan(0);
  });
  test('dates stored for another ZIP code, or without a calendar the list uses, are looked up again', async () => {
    const data = await service.gather({ rules: FIRM, calendars: [], have: null });
    for (const other of [{ ...data, zip: '10001' }, { ...data, holidays: {} }, { ...data, sunsets: null }]) {
      await firm({ firm_calendar_data: JSON.stringify(other) }); sun.calls.length = 0;
      await service.view(db);
      expect(sun.calls.length).toBeGreaterThan(0);
    }
  });
  test('a firm that follows no sun and no calendar asks nobody and needs no address', async () => {
    await firm({ firm_closed_days: JSON.stringify([CHRISTMAS]), firm_address: null });
    const v = await service.view(db);
    expect([v.warning, v.zip, v.calendars, sun.calls]).toEqual([null, null, [], []]);
  });
  test('the outside source down: the stored list still opens, and says so', async () => {
    sun.down = true;
    const v = await service.view(db);
    expect(v.warning).toMatch(/could not be looked up/);
    expect(v.days['2026-12-26']).toMatchObject({ eve: '18:00', end: '22:00' });
    await expect(service.view(db, { draft: LIST })).rejects.toMatchObject({ httpStatus: 502, code: 'SOURCE_DOWN' });
  });
  test('one missing sunset, an empty holiday answer: refused, never stored with a hole', async () => {
    sun.skip = '2027-08-06';
    await expect(service.gather({ rules: [SHABBOS], calendars: [], have: null })).rejects.toThrow(/No sunset time came back for 2027-08-06/);
    sun.skip = null; const all = sun.holidays;
    for (const some of [[], all.filter(([d]) => d < '2027-06-01'), all.filter(([, t]) => t !== 'Yom Kippur')]) {
      sun.holidays = some;
      await expect(service.gather({ rules: [YOM_TOV], calendars: [], have: null })).rejects.toThrow(/came back incomplete/);
    }
  });
  test('a list nobody can read: the last good copy, marked broken', async () => {
    await firm({ firm_closed_days: '[{', firm_closed_days_last_good: JSON.stringify([SHABBOS]) });
    expect(await service.view(db)).toMatchObject({ broken: expect.stringMatching(/not valid JSON/), rules: [SHABBOS] });
    await firm({ firm_closed_days: null });
    expect(await service.view(db)).toMatchObject({ broken: expect.any(String), rules: [] });
  });
  test('the ZIP code is the one at the end of the address', () => {
    expect([['1 Main St', 'Southfield, MI 48075-1234'], ['10001 Main St', 'Southfield, MI'], ['MI 48075', ''], [], null, 'MI 48075'].map(service.zipOf)).toEqual(['48075', null, null, null, null, null]);
  });
});

describe('a draft', () => {
  test('is shown as it would be, and writes nothing', async () => {
    const v = await service.view(db, { draft: { ...LIST, rules: [...FIRM, { id: 'chm', name: 'Chol Hamoed', effect: 'quiet', when: { type: 'calendar', calendar: 'jewish', days: ['Chol Hamoed Pesach'] } }], before: 18 } });
    expect(v.days['2027-04-24']).toMatchObject({ effect: 'closed', name: 'Shabbos', quietName: 'Chol Hamoed' });
    expect(v.days['2026-12-26'].eve).toBe('16:42');
    expect(writes).toEqual([]);
  });
  test('one more rule: its next three dates, and it is not put on the calendar', async () => {
    const rule = { id: 'peek', name: 'x', effect: 'quiet', when: { type: 'calendar', calendar: 'jewish', days: ['Purim', 'Chanukah'] } };
    const v = await service.view(db, { draft: LIST, rule });
    expect(v.rule_next).toEqual(['2027-03-23']);
    expect(v.days['2027-03-23']).toBeUndefined();
    await expect(service.view(db, { draft: LIST, rule: { ...rule, when: { type: 'moon' } } })).rejects.toMatchObject({ httpStatus: 400 });
  });
  test.each([
    ['nothing', null, /Nothing was sent/],
    ['a bad rule', { ...LIST, rules: [{ ...SHABBOS, effect: 'shut' }] }, /closed or quiet/],
    ['a firm that closes before it opens', { ...LIST, hours: [['18:00', '09:00'], ...HOURS.slice(1)] }, /closes before it opens/],
    ['six days of hours', { ...LIST, hours: HOURS.slice(1) }, /seven days/],
    ['a night with one end', { ...LIST, night: ['21:00'] }, /Night hours: must be an evening time and a morning time/],
    ['no night at all', { ...LIST, night: undefined }, /Load the page again/],
    ['a night that begins in the morning', { ...LIST, night: ['09:00', '11:00'] }, /must begin in the afternoon/],
    ['a night that ends after noon', { ...LIST, night: ['21:00', '13:00'] }, /must end in the morning/],
    ['a night that never ends', { ...LIST, night: ['12:00', '12:00'] }, /different times/],
    ['a night in words', { ...LIST, night: ['nine', 'eight'] }, /HH:MM/],
    ['181 minutes', { ...LIST, before: 181 }, /0 to 180/],
    ['minutes as text', { ...LIST, after: '72' }, /0 to 180/],
    ['a calendar nobody has', { ...LIST, calendars: ['jewish', 'constructor'] }, /not a holiday calendar/],
    ['a holiday whose calendar is off', { ...LIST, calendars: [] }, /Turn on the Jewish calendar first/],
    ['too long to store', { ...LIST, rules: Array.from({ length: 200 }, (_, i) => ({ ...YOM_TOV, id: `r${i}`, name: 'x'.repeat(120) })) }, /too long/],
    ['too long in bytes, not in letters', { ...LIST, rules: Array.from({ length: 200 }, (_, i) => ({ ...CHRISTMAS, id: `r${i}`, name: 'ש'.repeat(120) })) }, /too long/],
  ])('refused, in words: %s', async (_l, draft, want) => {
    await expect(service.save(db, draft, { was: 'x', by: 6 })).rejects.toMatchObject({ httpStatus: 400, message: expect.stringMatching(want) });
    if (draft) await expect(service.view(db, { draft })).rejects.toThrow(want);
    expect(writes).toEqual([]);
  });
  test('sunset without a ZIP code in the address is refused', async () => {
    await firm({ firm_address: '["1 Main St"]' });
    await expect(service.view(db, { draft: LIST })).rejects.toMatchObject({ httpStatus: 400, message: expect.stringMatching(/ZIP code/) });
  });
});

describe('the monthly job', () => {
  test('stops, writing nothing, when the source is down or the list cannot be read', async () => {
    sun.down = true;
    await expect(service.refresh(db)).rejects.toThrow(/could not be looked up/);
    sun.down = false; await firm({ firm_closed_days: '{' });
    await expect(service.refresh(db)).rejects.toThrow(/not valid JSON/);
    expect(writes).toEqual([]);
  });
});

describe('who may', () => {
  let server;
  beforeAll(async () => {
    const app = express(); app.use(express.json()); app.use((req, _r, next) => { req.db = db; next(); }); app.use(router);
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  });
  afterAll(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  const tok = (roles) => 'Bearer ' + jwt.sign({ sub: 5, username: 'sb', user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '5m' });
  const call = async (method, path, roles, body) => {
    const r = await realFetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { 'content-type': 'application/json', ...(roles ? { authorization: tok(roles) } : {}) }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  test('any staff member reads and previews; only firm settings holders are told they can edit, and can', async () => {
    const save = jest.spyOn(service, 'save').mockResolvedValue({ stamp: 'n' });
    expect((await call('GET', '/api/closed-days')).status).toBe(401);
    expect((await call('GET', '/api/closed-days', ['staff'])).body).toMatchObject({ status: 'success', can_edit: false, rules: FIRM });
    expect((await call('GET', '/api/closed-days', ['staff', 'admin'])).body.can_edit).toBe(true);
    expect((await call('POST', '/api/closed-days/preview', ['staff'], { list: LIST })).status).toBe(200);
    expect((await call('PUT', '/api/closed-days', ['staff'], { list: LIST, stamp: 's' })).status).toBe(403);
    expect(save).not.toHaveBeenCalled();
    expect((await call('PUT', '/api/closed-days', ['staff', 'admin'], { list: LIST, stamp: 's' })).body).toMatchObject({ status: 'success', can_edit: true, stamp: 'n' });
    expect(save).toHaveBeenCalledWith(db, LIST, { was: 's', by: 5 });
  });
  test('a refusal keeps its status, code and words; anything else is a plain 500', async () => {
    expect(await call('POST', '/api/closed-days/preview', ['staff'], {})).toMatchObject({ status: 400, body: { message: expect.stringMatching(/must be a list/) } });
    sun.down = true;
    expect(await call('POST', '/api/closed-days/preview', ['staff'], { list: LIST })).toMatchObject({ status: 502, body: { code: 'SOURCE_DOWN' } });
    db.query = async (sql) => { if (/jwt_api_audit/.test(sql)) return [{}]; throw new Error('SECRET dsn'); };
    const r = await call('GET', '/api/closed-days', ['staff']);
    expect(r.status).toBe(500); expect(JSON.stringify(r.body)).not.toMatch(/SECRET/);
  });
});
