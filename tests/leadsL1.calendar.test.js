// tests/leadsL1.calendar.test.js
//
/**
 * Leads L1 (b) — "Add to calendar", the routes.
 *
 *   GET  /api/m/:token/calendar.ics            the file of ONE Scheduled
 *        appointment, made from its row, authorised by the manage token
 *   GET  /api/m/:token                         carries `calendar` (the file's
 *        path and a Google Calendar link) for a Scheduled appointment only
 *   POST /api/book/:slug                       its success carries `calendar`
 *        for the slot just booked — real and fake successes alike
 *   GET  /api/book/:slug/calendar.ics?start=   the thank-you step's file, made
 *        from the view and the start
 *
 * Held here:
 *   - the time: appt_date is firm-local naive; the file carries UTC instants
 *   - THE BOOKING RESPONSE NEVER CARRIES THE MANAGE TOKEN or the appointment
 *     id. On the public path a booking attaches to whichever contact owns the
 *     phone number typed in, so the token would hand a stranger that client's
 *     first name and other appointments (GET /api/m/:token). That is why the
 *     thank-you's file is made from the view and the start and needs no token.
 *   - the booking file reads no contact, provider or appointment: the only
 *     statements are the view's (and its brand's)
 *   - the manage file says what the page shows that client and no more: no
 *     name, phone, email or id
 *   - a token or a start is TEXT of its shape before it is used; an array
 *     (a repeated query key) is refused
 *   - the manage link is written into the FILE only on a host the app knows
 *     as its own, and never into the Google link
 *   - the same appointment has the same UID from both places
 *
 * The databases are scripted stand-ins that THROW on a statement they do not
 * know (no pool is reached). Mutation-checked by jest's exit code (leads L1
 * report).
 *
 * Run: npx jest tests/leadsL1.calendar.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'leads-l1-test-secret';   // secret-scan: allow

jest.mock('../services/apptService', () => ({
  cancelAppt: jest.fn(async () => ({})),
  rescheduleAppt: jest.fn(async () => ({ new_appt_id: 778 })),
  createAppt: jest.fn(async () => ({ appt_id: 9001 })),
  insertApptLog: jest.fn(async () => ({})),
}));
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn(async () => ({})) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const express = require('express');
const { DateTime } = require('luxon');
const { getSlots } = require('../services/availabilityService');
const apptService = require('../services/apptService');
const brandService = require('../services/brandService');
const frontDoor = require('../lib/frontDoor');
const apptIcs = require('../lib/apptIcs');
const { BRAND, makeDb: manageDb, primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const { seedPublicHosts } = require('./helpers/publicHostsSeed');
const booking = require('../routes/booking');
const manage = require('../routes/manage');

const ZONE = 'America/Detroit';                  // the implicit firm's zone in a one-firm test process
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';          // a placeholder of the 22-character shape, not a real one
const OTHER_TOKEN = 'ZyXwVuTsRqPoNmLkJiHgFe';
const day = (n) => DateTime.now().setZone(ZONE).plus({ days: n }).toFormat('yyyy-MM-dd');
const START = day(2) + ' 14:30';
const utc = (start, plusMin = 0) => DateTime.fromFormat(start, 'yyyy-MM-dd HH:mm', { zone: ZONE }).plus({ minutes: plusMin }).toUTC().toFormat("yyyyMMdd'T'HHmmss'Z'");
const unfolded = (text) => text.replace(/\r\n /g, '').split('\r\n');
const prop = (text, name) => unfolded(text).filter((l) => l.startsWith(name + ':')).map((l) => l.slice(name.length + 1));

const HOSTS = [
  { id: 1, hostname: 'pub.firm.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
  { id: 2, hostname: 'vmc.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 3 },
];

// ── the booking side ─────────────────────────────────────────────────────────
const VIEW = Object.freeze({
  id: 5, slug: 'mediate', active: 1, provider_mode: 'fixed_one', provider_ids: [6],
  appt_type: 'Mediation', type_key: 'mediation', appt_length: 45, platform: 'Zoom',
  buffer_min: 0, min_notice_min: 0, horizon_days: 30, granularity_min: 15, identity_mode: 'public',
  source_tag: null, collect_note: 0, confirm_template: null, confirm_sms: 0, confirm_email: 0, hook_id: null,
  title: 'Book a Mediation', subtitle: null, accent_color: null,
  logo_url: null, logo_link_url: null, thankyou_html: '<p>Booked.</p>', redirect_url: null, page_windows: null,
  footer_html: null, brand_id: 3,
});
const VIEW_SQL = 'SELECT * FROM booking_views WHERE slug = ? AND active = 1 LIMIT 1';
const BRAND_SQL = 'SELECT * FROM brands WHERE id = ? LIMIT 1';

function bookDb(view = VIEW) {
  const sql = [];
  const conn = { query: async (text) => {
    const flat = String(text).replace(/\s+/g, ' ').trim();
    if (/GET_LOCK/.test(flat)) return [[{ lockAcquired: 1 }]];
    if (/RELEASE_LOCK/.test(flat)) return [[{ released: 1 }]];
    throw new Error('unscripted statement on the lock connection: ' + flat);
  }, release: () => {}, destroy: () => {} };
  return {
    sql,
    query: async (text, params = []) => {
      const flat = String(text).replace(/\s+/g, ' ').trim();
      sql.push(flat);
      if (flat === VIEW_SQL) return [params[0] === view.slug ? [{ ...view }] : []];
      if (flat === BRAND_SQL) return [params[0] === 3 ? [structuredClone(BRAND)] : []];
      if (/^SELECT contact_id FROM contacts WHERE contact_token = \?/.test(flat)) return [[{ contact_id: 77 }]];
      throw new Error('unscripted statement: ' + flat);
    },
    getConnection: async () => conn,
  };
}

// ── the manage side ──────────────────────────────────────────────────────────
const TOKEN_SELECT = /FROM appts a .*WHERE a\.appt_manage_token = \?/;
function apptRow(over = {}) {
  return { appt_id: 700, appt_client_id: 55, appt_case_id: '', appt_status: 'Scheduled', appt_type: 'Mediation', appt_platform: 'Zoom',
    appt_length: 45, appt_with: 9, appt_view_id: 5, appt_source: null, brand_id: 3, appt_start: START,
    contact_fname: 'Dana', user_fname: 'Stuart', user_lname: 'Sandweiss', user_name: 'ss', user_real_name: 'Not Shown',
    view_logo_url: null, view_logo_link_url: null, view_accent_color: null, ...over };
}
function apptDb(appts = { [TOKEN]: apptRow() }) {
  const asked = [];
  const db = manageDb({
    contacts: { 55: { contact_id: 55, contact_fname: 'Dana', contact_lname: 'Client', contact_phone: '3135550155', contact_email: 'dana@example.com' } },
    brands: { 3: BRAND }, appts: {},
    extra: [
      [TOKEN_SELECT, (p) => { asked.push(p[0]); return [appts[p[0]] ? [{ ...appts[p[0]] }] : []]; }],
      [/FROM appts a LEFT JOIN users u ON u\.user = a\.appt_with WHERE a\.appt_client_id = \?/, () => [[]]],
    ],
  });
  db.tokensAsked = asked;
  return db;
}

let bdb;
let mdb;
let server;
let base;
let ipN = 0;
beforeAll(async () => {
  delete process.env.FRONT_DOOR_MODE;
  const app = express();
  app.use(express.json());
  // req.tenant: what server.js puts on every request (the entry) — the manage link's host is judged for it
  app.use((req, _res, next) => { req.db = req.path.startsWith('/api/m/') ? mdb : bdb; req.tenant = require('../lib/tenant').implicit(); next(); });
  app.use(booking);
  app.use(manage);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); resetFirm(); });
beforeEach(async () => {
  jest.clearAllMocks();
  brandService.invalidate();
  await primeFirm();
  seedPublicHosts(HOSTS);
  frontDoor._test({ reset: true });
  bdb = bookDb();
  mdb = apptDb();
  getSlots.mockImplementation(async (_db, { providerIds }) => Object.fromEntries(providerIds.map((p) => [p, [START]])));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const ip = () => `10.8.${Math.floor(++ipN / 250)}.${(ipN % 250) + 1}`;
async function get(urlPath, host) {
  const res = await fetch(base + urlPath, { headers: { 'x-forwarded-for': ip(), ...(host ? { 'x-original-host': host } : {}) }, signal: AbortSignal.timeout(8000) });
  const text = await res.text();
  return { status: res.status, text, headers: Object.fromEntries(res.headers), json: () => JSON.parse(text) };
}
async function book(extra = {}, { ageMs = 5000, from } = {}) {
  const ts = Date.now() - ageMs;
  // identified by a contact link (?c=): the public find-or-create path is contactService's, not this slice's
  const body = { start: START, website: '', ts, sig: booking._test.signTs(ts), c: 'c'.repeat(22), ...extra };
  const res = await fetch(base + '/api/book/mediate', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': from || ip() }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  return { status: res.status, body: await res.json() };
}
const ICS_HEADERS = { 'content-type': 'text/calendar; charset=utf-8', 'content-disposition': 'attachment; filename="appointment.ics"', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' };
const icsPath = (start) => '/api/book/mediate/calendar.ics?start=' + encodeURIComponent(start);

// ─────────────────────────────────────────────────────────────────────────────
describe('GET /api/m/:token/calendar.ics', () => {
  test('a Scheduled appointment: the file, from the row — UTC instants, what the page shows, the manage link', async () => {
    const r = await get(`/api/m/${TOKEN}/calendar.ics`, 'vmc.example');
    expect(r.status).toBe(200);
    expect(r.headers).toMatchObject(ICS_HEADERS);
    expect(r.headers['content-length']).toBe(String(Buffer.byteLength(r.text, 'utf8')));
    expect(r.text.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(prop(r.text, 'DTSTART')).toEqual([utc(START)]);
    expect(prop(r.text, 'DTEND')).toEqual([utc(START, 45)]);
    expect(prop(r.text, 'SUMMARY')).toEqual(['Mediation \u2014 Mediation Center']);
    expect(prop(r.text, 'LOCATION')).toEqual(['Zoom']);
    expect(prop(r.text, 'DESCRIPTION')).toEqual([`With Stuart Sandweiss\\nNeed to change or cancel? https://vmc.example/m/${TOKEN}`]);
    expect(prop(r.text, 'URL')).toEqual([`https://vmc.example/m/${TOKEN}`]);
  });

  test('nothing of the client beyond what the page shows them: no name, phone, email or id; the provider as they work', async () => {
    const r = await get(`/api/m/${TOKEN}/calendar.ics`, 'vmc.example');
    for (const secret of ['Dana', 'Client', '3135550155', 'dana@example.com', 'Not Shown', '700', '55']) {
      expect([secret, unfolded(r.text).filter((l) => !/^(DTSTAMP|DTSTART|DTEND|UID):/.test(l)).join('\n').includes(secret)]).toEqual([secret, false]);
    }
    expect(r.text).not.toMatch(/ATTENDEE|ORGANIZER|CONTACT/);
  });

  test('the firm\'s appointment says the firm\'s name; a legacy appointment with no view is keyed on a hash of its token', async () => {
    mdb = apptDb({ [TOKEN]: apptRow({ brand_id: null, appt_view_id: null, appt_platform: 'telephone', user_fname: null, user_lname: null, user_name: null }) });
    const r = await get(`/api/m/${TOKEN}/calendar.ics`, 'pub.firm.example');
    expect(prop(r.text, 'SUMMARY')).toEqual(['Mediation \u2014 Firm LLP']);
    expect(prop(r.text, 'LOCATION')).toEqual(['Phone call']);
    expect(prop(r.text, 'DESCRIPTION')).toEqual([`Need to change or cancel? https://pub.firm.example/m/${TOKEN}`]);
    expect(prop(r.text, 'UID')).toEqual([apptIcs.uidFor('token:' + TOKEN)]);
    expect(r.text).not.toContain('UID:' + TOKEN);
  });

  test('the manage link is written only on a host the app knows as its own', async () => {
    for (const host of ['evil.example', undefined]) {
      const r = await get(`/api/m/${TOKEN}/calendar.ics`, host);
      expect([host, r.status, prop(r.text, 'URL'), prop(r.text, 'DESCRIPTION')]).toEqual([host, 200, [], ['With Stuart Sandweiss']]);
      expect(r.text).not.toContain('evil');
      expect(r.text).not.toContain(TOKEN);
    }
  });

  test.each(['Canceled', 'Rescheduled', 'Attended', 'No Show'])('a %s appointment is the same 404 as an unknown token', async (status) => {
    mdb = apptDb({ [TOKEN]: apptRow({ appt_status: status }) });
    const r = await get(`/api/m/${TOKEN}/calendar.ics`, 'vmc.example');
    const unknown = await get(`/api/m/${OTHER_TOKEN}/calendar.ics`, 'vmc.example');
    expect([r.status, r.json()]).toEqual([404, { status: 'error', code: 'not_found' }]);
    expect([unknown.status, unknown.json()]).toEqual([404, { status: 'error', code: 'not_found' }]);
    expect(r.headers['content-type']).toMatch(/^application\/json/);
  });

  test('a token that is not the token\'s shape is refused before any statement', async () => {
    for (const bad of ['short', 'x'.repeat(41), '0', encodeURIComponent('a b' + 'x'.repeat(12)), encodeURIComponent("' OR 1=1 -- xxxxx")]) {
      const r = await get(`/api/m/${bad}/calendar.ics`, 'vmc.example');
      expect([bad, r.status]).toEqual([bad, 404]);
    }
    expect(mdb.sql).toEqual([]);
  });

  test('a row no event can be made from (a legacy length) is a 404, never a guessed time', async () => {
    for (const appt_length of [null, 0, 'abc']) {
      mdb = apptDb({ [TOKEN]: apptRow({ appt_length }) });
      expect([appt_length, (await get(`/api/m/${TOKEN}/calendar.ics`, 'vmc.example')).status]).toEqual([appt_length, 404]);
    }
  });
});

describe('GET /api/m/:token — `calendar`', () => {
  test('Scheduled: the file\'s own path and a Google link of the same instants — without the manage link', async () => {
    const { calendar } = (await get(`/api/m/${TOKEN}`, 'vmc.example')).json();
    expect(calendar.ics_url).toBe(`/api/m/${TOKEN}/calendar.ics`);
    const u = new URL(calendar.google_url);
    expect(u.origin + u.pathname).toBe('https://calendar.google.com/calendar/render');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      action: 'TEMPLATE', text: 'Mediation \u2014 Mediation Center', dates: `${utc(START)}/${utc(START, 45)}`, details: 'With Stuart Sandweiss', location: 'Zoom' });
    expect(calendar.google_url).not.toContain(TOKEN);
  });

  test.each(['Canceled', 'Rescheduled', 'Attended'])('%s: null', async (status) => {
    mdb = apptDb({ [TOKEN]: apptRow({ appt_status: status }) });
    expect((await get(`/api/m/${TOKEN}`, 'vmc.example')).json().calendar).toBeNull();
  });

  test('a Scheduled row with no usable length: null, and the rest of the answer is there', async () => {
    mdb = apptDb({ [TOKEN]: apptRow({ appt_length: null }) });
    const body = (await get(`/api/m/${TOKEN}`, 'vmc.example')).json();
    expect([body.calendar, body.status, body.appt.start]).toEqual([null, 'Scheduled', START]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('POST /api/book/:slug — the success carries `calendar`, and never the token', () => {
  const EXPECTED = () => ({
    success: true, thankyou_html: '<p>Booked.</p>', redirect_url: null,
    calendar: { ics_url: icsPath(START), google_url: expect.stringMatching(/^https:\/\/calendar\.google\.com\/calendar\/render\?action=TEMPLATE&/) },
  });

  test('a real booking: the slot\'s two links', async () => {
    const r = await book();
    expect(r.status).toBe(200);
    expect(r.body).toEqual(EXPECTED());
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(new URL(r.body.calendar.google_url).searchParams)).toEqual({
      action: 'TEMPLATE', text: 'Mediation \u2014 Mediation Center', dates: `${utc(START)}/${utc(START, 45)}`, location: 'Zoom' });
  });

  test('the answer holds no manage token, no appointment id and no contact id — keys and text', async () => {
    apptService.createAppt.mockResolvedValueOnce({ appt_id: 918273, appt_manage_token: TOKEN, contact_id: 77 });
    const r = await book();
    expect(Object.keys(r.body)).toEqual(['success', 'thankyou_html', 'redirect_url', 'calendar']);
    expect(Object.keys(r.body.calendar)).toEqual(['ics_url', 'google_url']);
    const text = JSON.stringify(r.body);
    for (const secret of [TOKEN, '918273', 'manage', '/m/', '"77"', ':77', 'c'.repeat(22)]) expect([secret, text.includes(secret)]).toEqual([secret, false]);
  });

  test('the bot-facing fake successes answer with the very same body, and book nothing', async () => {
    const real = (await book()).body;
    apptService.createAppt.mockClear();
    const honeypot = await book({ website: 'https://spam.example' });
    const tooFast = await book({}, { ageMs: 100 });
    const from = '10.250.0.9';
    for (let i = 0; i < 5; i++) await book({}, { from });
    apptService.createAppt.mockClear();
    const limited = await book({}, { from });
    for (const [name, r] of [['honeypot', honeypot], ['too fast', tooFast], ['rate limited', limited]]) {
      expect([name, r.status, r.body]).toEqual([name, 200, real]);
    }
    expect(apptService.createAppt).not.toHaveBeenCalled();
  });

  test('a fake success for a start that is no slot string has no calendar — and still succeeds', async () => {
    for (const start of [undefined, null, 5, ['x'], '2027-01-15', 'tomorrow']) {
      const r = await book({ website: 'x', start });
      expect([JSON.stringify(start), r.status, r.body]).toEqual([JSON.stringify(start), 200, { success: true, thankyou_html: '<p>Booked.</p>', redirect_url: null }]);
    }
  });

  test('links that cannot be made never fail a booking that was made', async () => {
    const { bookedCalendar, successBody } = booking._test;
    const broken = { query: async () => { throw new Error('down'); } };
    // a brand that cannot be read costs the name (never the firm's in its place), not the links
    expect(await bookedCalendar(broken, VIEW, START)).toEqual({ ics_url: icsPath(START), google_url: expect.stringContaining('text=Mediation&') });
    // a view no event can be made from: null, and the body is the old three keys
    expect(await bookedCalendar(bdb, { ...VIEW, appt_length: 0 }, START)).toBeNull();
    expect(successBody(VIEW, null)).toEqual({ success: true, thankyou_html: '<p>Booked.</p>', redirect_url: null });
    expect(successBody(VIEW, undefined)).toEqual(successBody(VIEW));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('GET /api/book/:slug/calendar.ics?start=', () => {
  test('the slot\'s file: UTC instants, the view\'s type, length and platform — and no person at all', async () => {
    const r = await get(icsPath(START), 'vmc.example');
    expect(r.status).toBe(200);
    expect(r.headers).toMatchObject(ICS_HEADERS);
    expect(prop(r.text, 'DTSTART')).toEqual([utc(START)]);
    expect(prop(r.text, 'DTEND')).toEqual([utc(START, 45)]);
    expect(prop(r.text, 'SUMMARY')).toEqual(['Mediation \u2014 Mediation Center']);
    expect(prop(r.text, 'LOCATION')).toEqual(['Zoom']);
    expect(unfolded(r.text).map((l) => l.split(':')[0])).toEqual([
      'BEGIN', 'VERSION', 'PRODID', 'CALSCALE', 'METHOD', 'BEGIN', 'UID', 'DTSTAMP', 'DTSTART', 'DTEND', 'SUMMARY', 'LOCATION', 'END', 'END', '']);
  });

  test('it reads the view and its brand and nothing else: no contact, no appointment, no provider', async () => {
    await get(icsPath(START), 'vmc.example');
    expect(bdb.sql).toEqual([VIEW_SQL, BRAND_SQL]);
  });

  test('the same appointment is the same event from both places: one UID', async () => {
    const fromBooking = await get(icsPath(START), 'vmc.example');
    const fromManage = await get(`/api/m/${TOKEN}/calendar.ics`, 'vmc.example');   // appt_view_id 5, the same start
    expect(prop(fromBooking.text, 'UID')).toEqual(prop(fromManage.text, 'UID'));
    expect(prop(fromBooking.text, 'UID')).toEqual([apptIcs.uidFor(`view:5|${START}`)]);
    expect(prop((await get(icsPath(day(2) + ' 15:00'), 'vmc.example')).text, 'UID')).not.toEqual(prop(fromBooking.text, 'UID'));
  });

  test('`start` is TEXT of the slot shape or the answer is 400 — a repeated key is an array', async () => {
    const enc = encodeURIComponent(START);
    for (const q of ['', '?start=', '?start=tomorrow', '?start=2027-01-15', `?start=${enc}&start=${enc}`, `?start[]=${enc}`, `?start[a]=${enc}`, '?start=' + encodeURIComponent(START + ':00'), '?start=' + encodeURIComponent(START + '\n')]) {
      const r = await get('/api/book/mediate/calendar.ics' + q, 'vmc.example');
      expect([q, r.status, r.json()]).toEqual([q, 400, { status: 'error', code: 'invalid_start' }]);
    }
    // the slot shape, but no such time
    const r = await get(icsPath(day(2) + ' 25:99'), 'vmc.example');
    expect([r.status, r.json().code]).toEqual([400, 'invalid_start']);
  });

  test('only a day this view could have booked: outside its window is not found', async () => {
    for (const start of [day(-1) + ' 10:00', day(31) + ' 10:00', '1999-01-01 10:00', '2999-01-01 10:00']) {
      const r = await get(icsPath(start), 'vmc.example');
      expect([start, r.status, r.json()]).toEqual([start, 404, { status: 'error', code: 'not_found' }]);
    }
    expect((await get(icsPath(day(0) + ' 23:45'), 'vmc.example')).status).toBe(200);
    expect((await get(icsPath(day(30) + ' 00:00'), 'vmc.example')).status).toBe(200);
  });

  test('an unknown or inactive view is the 404 every booking route gives', async () => {
    const r = await get('/api/book/nobody/calendar.ics?start=' + encodeURIComponent(START), 'vmc.example');
    expect([r.status, r.json()]).toEqual([404, { status: 'error', code: 'not_found' }]);
  });

  test('read-limited like the page\'s other reads: the 31st in a minute from one address is a 429', async () => {
    const from = '10.251.0.7';
    const one = () => fetch(base + icsPath(START), { headers: { 'x-forwarded-for': from }, signal: AbortSignal.timeout(8000) }).then((res) => res.status);
    const codes = [];
    for (let i = 0; i < 31; i++) codes.push(await one());
    expect([codes.slice(0, 30).every((c) => c === 200), codes[30]]).toEqual([true, 429]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('both files are public on a landing host, and nothing wider is', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'pageLanding.js'), 'utf8');
  const re = (name) => new RegExp(new RegExp(`^const ${name}\\s*=\\s*/(.+)/;`, 'm').exec(src)[1]);

  test('the two enumerated GET patterns admit calendar.ics and no neighbour of it', () => {
    const book = re('API_BOOK_GET_RE');
    const m = re('API_M_GET_RE');
    expect(['/api/book/x/calendar.ics', '/api/book/x/config', '/api/book/x/slots', '/api/book/x/contact'].map((p) => book.test(p))).toEqual([true, true, true, true]);
    expect(['/api/book/x/calendarXics', '/api/book/x/calendar.ics/y', '/api/book/x/y/calendar.ics', '/api/book/x/calendar', '/api/book/calendar.ics'].map((p) => book.test(p))).toEqual([false, false, false, false, false]);
    expect([`/api/m/${TOKEN}`, `/api/m/${TOKEN}/slots`, `/api/m/${TOKEN}/calendar.ics`].map((p) => m.test(p))).toEqual([true, true, true]);
    expect([`/api/m/${TOKEN}/calendarXics`, `/api/m/${TOKEN}/calendar.ics/y`, `/api/m/${TOKEN}/other`, '/api/m//calendar.ics'].map((p) => m.test(p))).toEqual([false, false, false, false]);
  });
});
