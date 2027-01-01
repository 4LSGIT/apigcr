/**
 * "Times shown per day" (booking_views.slots_per_day).
 *
 *  1. lib/bookingSlotPick.js — how many, spread, the same on a reload, and
 *     what stays when a shown time is booked.
 *  2. GET /api/book/:slug/slots on the real route: the limit is applied, and a
 *     view without one (or from before the column) answers every open time.
 *  3. The booking itself: bookUnderLock books an open time that is NOT shown.
 *  4. The views API: what is stored, what is refused.
 *  5. The editor: loads, sends, clears, refuses.
 * The column: tests/bookingSlotsPerDayColumn.mysql.test.js (real engine).
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'booking-slots-per-day-test'; // secret-scan: allow

const fs = require('fs');
const path = require('path');
const express = require('express');
const { DateTime } = require('luxon');
const { JSDOM, VirtualConsole } = require('jsdom');

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn() }));
jest.mock('../services/apptService', () => ({ createAppt: jest.fn(async () => ({ appt_id: 9001 })), insertApptLog: jest.fn() }));
jest.mock('../services/calendarTypeService', () => ({ getType: jest.fn(async (db, k) => ({ type_key: k })) }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const { getSlots } = require('../services/availabilityService');
const { pick } = require('../lib/bookingSlotPick');
const { firmTz } = require('../lib/firmTime');
const booking = require('../routes/booking');
const viewsApi = require('../routes/api.bookingViews');

const day = (date, from = 540, to = 1020, step = 15) => {
  const out = [];
  for (let m = from; m < to; m += step) out.push(`${date} ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  return out;
};
const minute = (s) => Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16));
const DATES = Array.from({ length: 28 }, (_, i) => `2027-02-${String(i + 1).padStart(2, '0')}`);

describe('pick', () => {
  test.each([[null], [undefined], [0], [-1], [2.5], ['junk']])('a limit of %p shows every time', (limit) => {
    expect(pick(day(DATES[0]), limit, { viewId: 1, date: DATES[0] })).toEqual(day(DATES[0]));
    expect(pick(day(DATES[0]).reverse(), limit, { viewId: 1, date: DATES[0] })).toEqual(day(DATES[0]));   // in time order
  });

  test('exactly the number asked for, all of them open, in time order; fewer open than asked = all', () => {
    for (const date of DATES) {
      for (const n of [1, 2, 3, 4, 6, 10]) {
        const open = day(date);
        const got = pick(open, n, { viewId: 7, date });
        expect(got).toHaveLength(n);
        expect(got.every((s) => open.includes(s))).toBe(true);
        expect(got).toEqual([...got].sort());
      }
    }
    expect(pick(day(DATES[0], 540, 585), 4, { viewId: 7, date: DATES[0] })).toHaveLength(3);
  });

  test('spread across the day: 4 of a 9-to-5 day are never closer than 80 minutes, at any spacing', () => {
    for (const step of [5, 15, 20]) {
      for (const date of DATES) {
        const m = pick(day(date, 540, 1020, step), 4, { viewId: 1, date }).map(minute);
        expect(Math.min(...m.slice(1).map((x, i) => x - m[i]))).toBeGreaterThanOrEqual(80);
      }
    }
  });

  test('the same on a reload, whatever order the open times arrive in', () => {
    const open = day(DATES[3]);
    const seed = { viewId: 1, date: DATES[3] };
    expect(pick([...open].reverse(), 4, seed)).toEqual(pick(open, 4, seed));
  });

  test('booking a shown time: the other three stay and one more appears', () => {
    for (const date of DATES) {
      const open = day(date);
      const before = pick(open, 4, { viewId: 1, date });
      for (const taken of before) {
        const after = pick(open.filter((s) => s !== taken), 4, { viewId: 1, date });
        expect(after).toHaveLength(4);
        expect(after).toEqual(expect.arrayContaining(before.filter((s) => s !== taken)));
      }
    }
  });

  test('not the same hours every day', () => {
    const hours = new Set(DATES.map((date) => pick(day(date), 4, { viewId: 1, date }).map(minute).join()));
    expect(hours.size).toBeGreaterThan(3);
  });
});

const VIEW = { id: 7, slug: 'consult', active: 1, source_tag: null, provider_mode: 'fixed_one', provider_ids: '[1]',
  appt_type: 'Consult', type_key: 'consult', appt_length: 15, platform: 'telephone', granularity_min: 15, horizon_days: 30,
  min_notice_min: 0, buffer_min: 0, page_windows: null, collect_note: 0, confirm_template: null, confirm_sms: 0,
  confirm_email: 0, hook_id: null, title: 'Book', brand_id: null, create_case_type: null };

let server; let base; let view; let writes; let ip = 0;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.db = { query: async (sql, params) => {
      const f = String(sql).replace(/\s+/g, ' ').trim();
      if (/^SELECT \* FROM booking_views WHERE/.test(f)) return [[{ ...view }]];
      if (/^(INSERT INTO|UPDATE) booking_views/.test(f)) { writes.push({ f, params }); return [{ insertId: 50, affectedRows: 1 }]; }
      if (/^SELECT user FROM users/.test(f)) return [[{ user: 1 }]];
      throw new Error('unscripted statement: ' + f);
    } };
    next();
  });
  app.use(booking);
  app.use(viewsApi);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });
const TOMORROW = DateTime.now().setZone(firmTz()).plus({ days: 1 }).toFormat('yyyy-MM-dd');
beforeEach(() => { view = { ...VIEW }; writes = []; getSlots.mockReset().mockResolvedValue({ 1: day(TOMORROW) }); });

const call = async (url, method = 'GET', body) => {
  const res = await fetch(base + url, { method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(8000),
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.9.0.${++ip}` } });
  return { status: res.status, body: await res.json() };
};

describe('GET /api/book/:slug/slots', () => {
  test('no limit, and a row from before the column: every open time', async () => {
    expect((await call(`/api/book/consult/slots?date=${TOMORROW}`)).body).toEqual({ success: true, slots: day(TOMORROW) });
    view.slots_per_day = null;
    expect((await call(`/api/book/consult/slots?date=${TOMORROW}`)).body.slots).toHaveLength(32);
  });

  test('with a limit: that many, the same twice, and nothing in the answer says more are open', async () => {
    view.slots_per_day = 4;
    const a = await call(`/api/book/consult/slots?date=${TOMORROW}`);
    expect(a.body).toEqual({ success: true, slots: pick(day(TOMORROW), 4, { viewId: 7, date: TOMORROW }) });
    expect(a.body.slots).toHaveLength(4);
    expect((await call(`/api/book/consult/slots?date=${TOMORROW}`)).body).toEqual(a.body);
  });

  test('any_auto: the limit is on the page\'s whole list, not on each host\'s', async () => {
    Object.assign(view, { provider_mode: 'any_auto', provider_ids: '[1,2]', slots_per_day: 4 });
    getSlots.mockResolvedValue({ 1: day(TOMORROW, 540, 720), 2: day(TOMORROW, 780, 1020) });
    expect((await call(`/api/book/consult/slots?date=${TOMORROW}`)).body.slots).toHaveLength(4);
  });
});

test('an open time the page does not show still books', async () => {
  const hidden = day(TOMORROW).find((s) => !pick(day(TOMORROW), 4, { viewId: 7, date: TOMORROW }).includes(s));
  const conn = { release() {}, destroy() {}, query: async (sql) => {
    if (/GET_LOCK/.test(sql)) return [[{ lockAcquired: 1 }]];
    if (/RELEASE_LOCK/.test(sql)) return [[{ released: 1 }]];
    return [[]];
  } };
  const db = { getConnection: async () => conn, query: async () => [[]] };
  const out = await booking._test.bookUnderLock(db, { ...VIEW, slots_per_day: 4, _provider_ids: [1], _page_windows: null }, 1, TOMORROW, hidden, 501, '', null);
  expect(out).toEqual({ apptId: 9001 });
});

describe('the views API', () => {
  const stored = () => {
    const { f, params } = writes[0];
    const cols = f.startsWith('INSERT') ? f.match(/\(([^)]*)\)/)[1].split(', ') : [...f.matchAll(/(\w+) = \?/g)].map((m) => m[1]);
    return params[cols.indexOf('slots_per_day')];
  };
  test.each([[4, 4], ['6', 6], [1, 1], [100, 100], [null, null], ['', null]])('PATCH %p stores %p', async (sent, want) => {
    view.slots_per_day = 9;
    expect((await call('/api/booking-views/7', 'PATCH', { slots_per_day: sent })).body).toEqual({ status: 'success' });
    expect(stored()).toBe(want);
  });
  test('a PATCH of something else keeps it', async () => {
    view.slots_per_day = 9;
    await call('/api/booking-views/7', 'PATCH', { title: 'New' });
    expect(stored()).toBe(9);
  });
  test.each([[0], [-1], [101], [2.5], ['x']])('PATCH %p is refused, nothing written', async (sent) => {
    const r = await call('/api/booking-views/7', 'PATCH', { slots_per_day: sent });
    expect([r.status, r.body.message]).toEqual([400, 'slots_per_day must be an integer 1–100, or null to show every open time.']);
    expect(writes).toEqual([]);
  });
  test('a new view without it shows every time', async () => {
    const { id, ...body } = VIEW;
    expect((await call('/api/booking-views', 'POST', { ...body, provider_ids: [1] })).body).toEqual({ status: 'success', id: 50 });
    expect(stored()).toBeNull();
  });
});

describe('the editor', () => {
  const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'bookingviewsmanager.html'), 'utf8')
    .replace(/<script src=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');
  const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  let w;
  afterEach(() => w.close());
  async function boot() {
    const sent = [];
    const views = [{ ...VIEW, id: 1, provider_ids: [1], slots_per_day: 4 }, { ...VIEW, id: 2, slug: 'all', provider_ids: [1] }];
    w = new JSDOM(HTML, { runScripts: 'dangerously', url: 'https://app.test/bookingviewsmanager.html', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
      beforeParse(win) {
        win.firmData = { settings: {}, publicUrl: 'https://firm.example' };
        win.Element.prototype.scrollIntoView = () => {};
        win.apiSend = async (p, method = 'GET', body) => {
          if (method !== 'GET') { sent.push(JSON.parse(JSON.stringify(body))); return { status: 'success', id: 50 }; }
          const url = String(p).split('?')[0];
          if (url === '/api/booking-views') return { views };
          if (url === '/api/booking-views/providers') return { providers: [{ id: 1, name: 'Pat' }] };
          if (url === '/api/calendar-types') return { data: [{ type_key: 'consult', label: 'Consult' }] };
          return { hooks: [], brands: [] };
        };
      } }).window;
    await flush();
    const click = async (sel) => { w.document.querySelector(sel).dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); await flush(); };
    const box = w.document.getElementById('f-slots-per-day');
    return { sent, box, open: (id) => click(`tr[data-id="${id}"] td`), save: () => click('#f-save'), err: () => w.document.getElementById('modal-err') };
  }

  test('loads the number and sends the new one; clearing it sends null', async () => {
    const t = await boot();
    await t.open(1);
    expect(t.box.value).toBe('4');
    t.box.value = '6';
    await t.save();
    await t.open(1);
    t.box.value = '';
    await t.save();
    expect(t.sent.map((b) => b.slots_per_day)).toEqual([6, null]);
  });
  test('a view with none opens blank after one that has it, and saves null', async () => {
    const t = await boot();
    await t.open(1);
    await t.open(2);
    expect(t.box.value).toBe('');
    await t.save();
    expect(t.sent[0].slots_per_day).toBeNull();
  });
  test.each([['0'], ['101'], ['2.5']])('%s is refused before anything is sent', async (v) => {
    const t = await boot();
    await t.open(1);
    t.box.value = v;
    await t.save();
    expect(t.sent).toEqual([]);
    expect(t.err().textContent).toMatch(/^Times shown per day must be 1–100/);
  });
  test('text the number box cannot read is refused, not taken for blank', async () => {
    const t = await boot();
    await t.open(1);
    t.box.value = '';
    Object.defineProperty(t.box, 'validity', { value: { badInput: true } });
    await t.save();
    expect(t.sent).toEqual([]);
    expect(t.err().textContent).toMatch(/^Times shown per day/);
  });
});
