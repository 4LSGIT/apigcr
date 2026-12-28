// tests/bookingFirmTz.test.js
//
/**
 * Tenancy T8d-3 lane D — the booking and manage pages take the firm's time
 * zone from their own endpoint's answer.
 *
 * Both pages held `var FIRM_TZ = 'America/New_York'` (the first bookable day)
 * and the fixed words "Eastern Time" / "Eastern". A second firm on Pacific time
 * was shown New York's day and told its times were Eastern.
 *
 *   GET /api/book/:slug/config   + firm_tz: firmTz()   (one key, last)
 *   GET /api/m/:token            + firm_tz: firmTz()   (one key, last)
 *   public/book.html, manage.html  the zone and the words come from firm_tz;
 *                                a missing or unreadable one is the page's
 *                                existing dead-link state — never a guess.
 *
 * PART 1 — the answers. tests/fixtures/bookingFirmTz.golden.json was recorded
 * on the base (YC_BOOKTZ_RECORD=1, before either route changed): each answer
 * minus firm_tz must equal it, key order included, so the one new key is the
 * whole difference. `ts` / `sig` change per call and are replaced. Recorded
 * and replayed under the local zone and TZ=UTC; the file holds no path.
 * PART 2 — firm_tz itself: 4LSG's, another firm's, and a firm with none (both
 * endpoints answer 500, as they did: every date they compute needs the zone).
 * PART 3 — the pages, whole, in jsdom with a scripted fetch. 4LSG's words are
 * held to the exact text the pages carried. jsdom's Intl is node's; the same
 * strings are proven once in headless Chromium (see the slice report).
 *
 * The routes run for real on scripted databases that throw on any statement
 * they do not know. Every wait is bounded.
 * Run: npx jest tests/bookingFirmTz.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'booking-firm-tz-test-signing-key'; // secret-scan: allow

jest.mock('../services/apptService', () => ({
  cancelAppt: jest.fn(async () => ({})), rescheduleAppt: jest.fn(async () => ({})),
  createAppt: jest.fn(async () => ({})), insertApptLog: jest.fn(async () => ({})),
}));
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn() }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const { JSDOM, VirtualConsole } = require('jsdom');

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const brandService = require('../services/brandService');
const { makeDb: manageDb, primeFirm, resetFirm, BRAND } = require('./helpers/brandsBr2World');
const booking = require('../routes/booking');
const manage = require('../routes/manage');

const GOLDEN_FILE = path.join(__dirname, 'fixtures', 'bookingFirmTz.golden.json');
const RECORD = process.env.YC_BOOKTZ_RECORD === '1';
const PAGE = (name) => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');

const TOKEN = 'b'.repeat(32);
const VIEW = Object.freeze({
  id: 5, slug: 'mediate', active: 1, provider_mode: 'fixed_one', provider_ids: [6],
  appt_type: 'Consultation', type_key: 'consultation', appt_length: 20, platform: 'telephone',
  buffer_min: 0, min_notice_min: 120, horizon_days: 30, granularity_min: 20, identity_mode: 'public',
  source_tag: null, collect_note: 0, confirm_template: null, confirm_sms: 0, confirm_email: 0, hook_id: null,
  title: 'Book a Mediation', subtitle: null, accent_color: null,
  logo_url: null, logo_link_url: null, thankyou_html: null, redirect_url: null, page_windows: null,
  footer_html: null, brand_id: null,
});
const APPT = Object.freeze({ appt_id: 700, appt_client_id: 55, appt_case_id: '', appt_status: 'Scheduled', appt_type: 'Mediation', appt_platform: 'Zoom',
  appt_length: 30, appt_with: 9, appt_view_id: 5, appt_source: null, brand_id: null, appt_start: '2099-01-08 10:00',
  contact_fname: 'Dana', user_fname: 'Stuart', user_lname: null, user_name: 'ss', user_real_name: 'Not Shown',
  view_logo_url: null, view_logo_link_url: null, view_accent_color: null });

function bookDb() {
  return { query: async (text, params = []) => {
    const flat = String(text).replace(/\s+/g, ' ').trim();
    if (flat === 'SELECT * FROM booking_views WHERE slug = ? AND active = 1 LIMIT 1') return [params[0] === VIEW.slug ? [{ ...VIEW }] : []];
    if (/^SELECT user, weekday, DATE_FORMAT\(valid_from/.test(flat)) return [[]];
    throw new Error('unscripted statement: ' + flat);
  } };
}
const apptDb = () => manageDb({
  contacts: { 55: { contact_id: 55, contact_fname: 'Dana' } }, brands: { 3: BRAND }, appts: {},
  extra: [
    [/FROM appts a .*WHERE a\.appt_manage_token = \?/, (p) => [p[0] === TOKEN ? [{ ...APPT }] : []]],
    [/FROM appts a LEFT JOIN users u ON u\.user = a\.appt_with WHERE a\.appt_client_id = \?/, () => [[]]],
  ],
});

let server, base, as = null, ipN = 0;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = req.path.startsWith('/api/m/') ? apptDb() : bookDb(); if (!as) return next(); req.tenant = as; return tenant.run(as, next); });
  app.use(booking);
  app.use(manage);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); resetFirm(); });
beforeEach(async () => { as = null; brandService.invalidate(); await tenant.run(tenant.implicit(), primeFirm); jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

async function get(urlPath) {
  const res = await fetch(base + urlPath, { headers: { 'x-forwarded-for': `10.7.${Math.floor(ipN / 250)}.${(ipN++ % 250) + 1}` }, signal: AbortSignal.timeout(8000) });
  return { status: res.status, body: await res.json() };
}
const CONFIG = '/api/book/mediate/config';
const SUMMARY = '/api/m/' + TOKEN;
/** An answer as its ordered [key, value] pairs, the per-call values replaced. */
const pairs = (body) => Object.entries(body).map(([k, v]) => [k, k === 'ts' ? typeof v : k === 'sig' ? /^[0-9a-f]{64}$/.test(String(v)) : v]);
const without = (body, key) => Object.fromEntries(Object.entries(body).filter(([k]) => k !== key));

// ── PART 1 ───────────────────────────────────────────────────────────────────

describe('the answers, against the capture recorded on the base', () => {
  test(RECORD ? 'RECORD the capture' : 'each answer minus firm_tz is the recorded one, key for key, in order', async () => {
    const config = await get(CONFIG);
    const summary = await get(SUMMARY);
    expect([config.status, summary.status]).toEqual([200, 200]);
    // `calendar` (leads L1, tests/leadsL1.calendar.test.js) joined the summary after the capture, as firm_tz did;
    // `questions` (leads L2a, tests/leadsL2a.booking.test.js) joined the config the same way.
    expect(config.body.questions).toEqual([]);
    // `sms_consent` (leads L2b, tests/leadsL2b.booking.test.js) too: null for a view with no consent mode.
    expect(config.body.sms_consent).toBeNull();
    const now = { config: pairs(without(without(without(config.body, 'firm_tz'), 'questions'), 'sms_consent')), summary: pairs(without(without(summary.body, 'firm_tz'), 'calendar')) };
    if (RECORD) {
      expect('firm_tz' in config.body || 'firm_tz' in summary.body).toBe(false);   // recorded BEFORE the routes change
      fs.writeFileSync(GOLDEN_FILE, JSON.stringify(now, null, 1) + '\n');
      return;
    }
    expect(now).toEqual(JSON.parse(fs.readFileSync(GOLDEN_FILE, 'utf8')));
  });

  test('the capture holds no path of the machine that recorded it, and no real token', () => {
    const text = fs.readFileSync(GOLDEN_FILE, 'utf8');
    expect(text).not.toMatch(/\/Users\/|\/home\/|apigcr/);
    expect(text).not.toMatch(/[0-9a-f]{32}/i);
  });
});

if (!RECORD) {
// ── PART 2 ───────────────────────────────────────────────────────────────────

describe('firm_tz on both answers', () => {
  const settingsDb = (rows) => ({ query: async () => [Object.entries(rows).map(([key, value]) => ({ key, value }))] });
  let B;
  // From here the registry holds two firms: every request names its own (no ambient firm = a refused read).
  beforeAll(() => { B = tenant._test({ add: { id: 2, slug: 'two' } }) || tenant.all().find((t) => t.id === 2); });
  beforeEach(() => { as = tenant.implicit(); });
  afterEach(() => { delete process.env.FIRM_TIMEZONE; });

  test('it is the LAST key of each answer, and nothing else was added', async () => {
    for (const p of [CONFIG, SUMMARY]) {
      const keys = Object.keys((await get(p)).body);
      expect([p, keys.indexOf('firm_tz')]).toEqual([p, keys.length - 1]);
    }
  });

  test('4LSG (the implicit firm): what firmTz() answers — America/Detroit, or its configured zone', async () => {
    expect([(await get(CONFIG)).body.firm_tz, (await get(SUMMARY)).body.firm_tz]).toEqual(['America/Detroit', 'America/Detroit']);
    process.env.FIRM_TIMEZONE = 'America/Chicago';
    expect([(await get(CONFIG)).body.firm_tz, (await get(SUMMARY)).body.firm_tz]).toEqual(['America/Chicago', 'America/Chicago']);
  });

  test('another firm: its own zone, on its own requests', async () => {
    firmConfig._test({ tenant: B, db: settingsDb({ firm_timezone: 'America/Los_Angeles', manage_allow_cancel: '1' }), resetCache: true });
    await firmConfig.prime(B);
    as = B;
    expect((await get(CONFIG)).body.firm_tz).toBe('America/Los_Angeles');
    as = tenant.implicit();
    expect((await get(CONFIG)).body.firm_tz).toBe('America/Detroit');
  });

  test('a firm with no zone set: both endpoints answer 500, as before — no zone is made up for the page', async () => {
    firmConfig._test({ tenant: B, db: settingsDb({}), resetCache: true });
    await firmConfig.prime(B);
    as = B;
    for (const p of [CONFIG, SUMMARY]) {
      const r = await get(p);
      expect([p, r.status, r.body]).toEqual([p, 500, { status: 'error', message: 'Internal error' }]);
    }
  });
});

// ── PART 3 ───────────────────────────────────────────────────────────────────

// Every page here runs on a pinned clock (`at`): its "today" is then a fact of the test, not of the hour the suite ran.
const NOON = '2026-07-02T12:00:00.000Z';
function open(name, url, routes, at = NOON) {
  const asked = [];
  const dom = new JSDOM(PAGE(name), {
    url, runScripts: 'dangerously', virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.eval(`(() => { const R = Date, T = R.parse(${JSON.stringify(at)}); globalThis.Date = class extends R { constructor(...a) { if (a.length) super(...a); else super(T); } static now() { return T; } }; })();`);
      w.scrollTo = () => {};
      w.fetch = (p) => {
        const pathOnly = String(p).split('?')[0];
        asked.push(String(p));
        const hit = routes[pathOnly];
        if (!hit) return Promise.reject(new Error('unscripted request: ' + p));
        return Promise.resolve({ ok: hit.status < 400, status: hit.status, json: () => Promise.resolve(hit.body) });
      };
    },
  });
  return { dom, doc: dom.window.document, asked };
}
async function shown(dom, id) {
  const until = Date.now() + 2000;
  for (;;) {
    const el = dom.window.document.getElementById(id);
    if (el && !el.classList.contains('hidden')) return;
    if (Date.now() > until) throw new Error(`#${id} never showed`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const visible = (doc, id) => !doc.getElementById(id).classList.contains('hidden');
const dayIn = (zone, at = NOON) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));
const DEAD_CFG = { fallback: { kind: 'none', url: null, button_text: null }, logo_url: null, logo_link_url: null, firm_phone: null };
const BAD_ZONES = [undefined, null, '', '   ', 'Mars/Phobos', 'Eastern', 7, true, {}, ['America/Detroit'], 'America/Detroit\n'];

describe('public/book.html', () => {
  const URL_ = 'https://book.example.test/b/mediate';
  const today = dayIn('America/Detroit');
  const CFG = {
    title: 'Book a Mediation', subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, favicon_url: null, footer_html: null,
    platform: 'telephone', appt_type: 'Consultation', appt_length: 20, identity_mode: 'public', collect_note: false,
    horizon_days: 30, bookable_dates: [today], page_expired: false, providers: null, ts: 1, sig: 'x',
  };
  const boot = async (extra, at) => {
    const page = open('book.html', URL_, { [CONFIG]: { status: 200, body: { ...CFG, ...extra } }, '/api/manage-config': { status: 200, body: DEAD_CFG } }, at);
    return page;
  };

  test('the page as shipped names no zone and no zone words', () => {
    const src = PAGE('book.html');
    expect(src).not.toMatch(/America\/|Eastern/);
    expect(src).toContain('var FIRM_TZ = null;');
  });

  test('4LSG: exactly the words the page carried — "— Times shown in Eastern Time"', async () => {
    const { dom, doc, asked } = await boot({ firm_tz: 'America/Detroit' });
    await shown(dom, 'main');
    expect(doc.querySelector('.tz-note').textContent).toBe('— Times shown in Eastern Time');
    expect(asked).toEqual([CONFIG, '/api/book/mediate/visit']);   // the zone rode the answer the page already fetched: no request for it (the second is the page's visit report, leads L3a)
    expect(visible(doc, 'state-unavailable')).toBe(false);
  });

  test.each([['America/New_York', 'Eastern Time'], ['America/Chicago', 'Central Time'], ['America/Los_Angeles', 'Pacific Time'], ['Asia/Jerusalem', 'Israel Time']])(
    'a firm in %s is told "%s"', async (zone, words) => {
      const { dom, doc } = await boot({ firm_tz: zone, bookable_dates: [dayIn(zone)] });
      await shown(dom, 'main');
      expect(doc.querySelector('.tz-note').textContent).toBe(`— Times shown in ${words}`);
    });

  test('the first day offered is the FIRM\'s today, not New York\'s (a firm on the far side of midnight)', async () => {
    // Three pinned instants; at each the firm's date is not the UTC date, and at two it is not New York's either
    // (no instant has all three apart: New York is behind UTC only 00:00–04:00Z, when nothing is two days from it).
    //   12:00Z Jul 2 — Kiritimati (UTC+14) is on Jul 3; UTC and New York on Jul 2
    //   05:00Z Jul 2 — Pago Pago (UTC−11) is on Jul 1; UTC and New York on Jul 2
    //   03:30Z Jul 2 — Detroit is on Jul 1; UTC on Jul 2 (the hour a page reading the UTC day would be a day ahead)
    for (const [zone, at, day] of [['Pacific/Kiritimati', NOON, '2026-07-03'], ['Pacific/Pago_Pago', '2026-07-02T05:00:00.000Z', '2026-07-01'], ['America/Detroit', '2026-07-02T03:30:00.000Z', '2026-07-01']]) {
      expect([zone, dayIn(zone, at), dayIn('UTC', at)]).toEqual([zone, day, '2026-07-02']);
      // an answer without bookable_dates makes the page lay the days out itself, from its own "today"
      const { dom, doc } = await boot({ firm_tz: zone, bookable_dates: undefined }, at);
      await shown(dom, 'main');
      expect([zone, doc.querySelector('#date-strip .date-chip').dataset.date]).toEqual([zone, day]);
      dom.window.close();
    }
  });

  test.each(BAD_ZONES.map((z) => [JSON.stringify(z) || 'undefined', z]))('firm_tz %s: the dead-link state — no times, no zone words', async (_n, zone) => {
    const { dom, doc } = await boot(zone === undefined ? {} : { firm_tz: zone });
    await shown(dom, 'state-unavailable');
    expect(visible(doc, 'main')).toBe(false);
    expect(doc.querySelector('.tz-note').textContent).toBe('');
  });
});

describe('public/manage.html', () => {
  const URL_ = 'https://book.example.test/m/' + TOKEN;
  const SUM = {
    status: 'Scheduled',
    appt: { type: 'Mediation', platform: 'Zoom', start: '2030-01-08 10:00', length: 30, provider_name: 'Stuart', contact_first: 'Dana' },
    can_cancel: true, can_reschedule: true, can_modify: true, can_rebook: false,
    canceled_on: null, cutoff_min: 0, horizon_days: 30,
    others: [{ type: 'Follow-up', start: '2030-02-05 14:30', provider_name: 'Stuart', manage_token: 'c'.repeat(32) }],
    fallback: { kind: 'none', url: null, button_text: null },
    logo_url: null, logo_link_url: null, accent_color: null, firm_phone: null, favicon_url: null,
  };
  const boot = (extra, at) => open('manage.html', URL_, { [SUMMARY]: { status: 200, body: { ...SUM, ...extra } }, '/api/manage-config': { status: 200, body: DEAD_CFG } }, at);

  test('the page as shipped names no zone and no zone words', () => {
    const src = PAGE('manage.html');
    expect(src).not.toMatch(/America\/|Eastern/);
    expect(src).toContain('var FIRM_TZ = null;');
  });

  test('4LSG: exactly the words the page carried — "… · 10:00 AM Eastern" on the card and the other appointments, "— Times shown in Eastern Time" on the picker', async () => {
    const { dom, doc, asked } = boot({ firm_tz: 'America/Detroit' });
    await shown(dom, 'main');
    expect(doc.getElementById('appt-when').textContent).toMatch(/^Tuesday, Jan 8 · 10:00 AM Eastern$/);
    expect(doc.querySelector('#others-list .ot-meta').textContent).toMatch(/^Tuesday, Feb 5 · 2:30 PM Eastern · With Stuart$/);
    expect(doc.querySelector('.tz-note').textContent).toBe('— Times shown in Eastern Time');
    expect(asked).toEqual([SUMMARY]);
  });

  test('a firm on Pacific time is told Pacific, in all three places', async () => {
    const LATE = '2026-07-02T05:00:00.000Z';         // 22:00 on Jul 1 in Los Angeles; already Jul 2 in New York and by UTC
    const { dom, doc } = boot({ firm_tz: 'America/Los_Angeles' }, LATE);
    await shown(dom, 'main');
    expect(doc.getElementById('appt-when').textContent).toMatch(/ · 10:00 AM Pacific$/);
    expect(doc.querySelector('#others-list .ot-meta').textContent).toMatch(/ · 2:30 PM Pacific · With Stuart$/);
    expect(doc.querySelector('.tz-note').textContent).toBe('— Times shown in Pacific Time');
    doc.getElementById('btn-resched').click();
    expect([dayIn('America/New_York', LATE), dayIn('UTC', LATE)]).toEqual(['2026-07-02', '2026-07-02']);
    expect(doc.querySelector('#date-strip .date-chip').dataset.date).toBe('2026-07-01');
    // the words reach markup in the list of other appointments: escaped there, like everything else in that line
    expect(PAGE('manage.html')).toContain("fmtTime(o.start.slice(11, 16)) + ' ' + esc(ZONE_SHORT);");
  });

  test.each(BAD_ZONES.map((z) => [JSON.stringify(z) || 'undefined', z]))('firm_tz %s: the invalid-link state — the appointment is not shown with a guessed zone', async (_n, zone) => {
    const { dom, doc } = boot(zone === undefined ? {} : { firm_tz: zone });
    await shown(dom, 'state-invalid');
    expect(visible(doc, 'main')).toBe(false);
    expect(doc.getElementById('appt-when').textContent).toBe('');
  });
});

describe('the zone words (the function both pages carry)', () => {
  const words = (zone) => new JSDOM(PAGE('book.html'), { url: 'https://book.example.test/', runScripts: 'outside-only' }).window.eval(
    PAGE('book.html').match(/function zoneWords\(tz\) \{[\s\S]*?\n  \}/)[0] + `; zoneWords(${JSON.stringify(zone)})`);
  test('both pages carry the same function, byte for byte', () => {
    const fn = (name) => PAGE(name).match(/function zoneWords\(tz\) \{[\s\S]*?\n  \}/)[0];
    expect(fn('manage.html')).toBe(fn('book.html'));
  });
  test('America/Detroit and America/New_York give the same words and the same day on both sides of both clock changes', () => {
    expect([words('America/Detroit'), words('America/New_York')]).toEqual(['Eastern Time', 'Eastern Time']);
    for (const iso of ['2026-01-15T17:00:00Z', '2026-07-15T16:00:00Z', '2026-03-08T04:59:00Z', '2026-03-08T05:00:00Z', '2026-03-08T06:59:00Z', '2026-03-08T07:00:00Z', '2026-11-01T03:59:00Z', '2026-11-01T04:00:00Z', '2026-11-01T05:59:00Z', '2026-11-01T06:00:00Z']) {
      const day = (z) => new Intl.DateTimeFormat('en-CA', { timeZone: z, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
      expect([iso, day('America/Detroit')]).toEqual([iso, day('America/New_York')]);
    }
  });
  test('the words come from the long zone name alone, winter and summer, and inside both clock changes', () => {
    // The generic style is not used: Chromium answers "Eastern Time (Detroit)" with it inside the repeated fall-back hour.
    for (const p of ['book.html', 'manage.html']) expect([p, /longGeneric/.test(PAGE(p))]).toEqual([p, false]);
    const run = (zone, iso) => {
      const w = new JSDOM('<!DOCTYPE html>', { url: 'https://book.example.test/', runScripts: 'outside-only' }).window;
      return w.eval(`(() => {
        const Real = Intl.DateTimeFormat, RD = Date, T = RD.parse(${JSON.stringify(iso)});
        globalThis.Date = class extends RD { constructor(...a) { if (a.length) super(...a); else super(T); } };
        Intl.DateTimeFormat = function (l, o) { if (o && o.timeZoneName && o.timeZoneName !== 'long') throw new RangeError('only the long name is asked for'); return new Real(l, o); };
        ${PAGE('book.html').match(/function zoneWords\(tz\) \{[\s\S]*?\n  \}/)[0]}
        return zoneWords(${JSON.stringify(zone)});
      })()`);
    };
    expect([run('America/Detroit', '2026-01-15T17:00:00Z'), run('America/Detroit', '2026-07-15T16:00:00Z')]).toEqual(['Eastern Time', 'Eastern Time']);
    for (const iso of ['2026-03-08T06:59:00Z', '2026-03-08T07:00:00Z', '2026-11-01T05:00:00Z', '2026-11-01T05:59:00Z', '2026-11-01T06:00:00Z', '2027-03-14T07:00:00Z', '2027-11-07T05:30:00Z', '2027-11-07T06:30:00Z']) {
      expect([iso, run('America/Detroit', iso), run('America/New_York', iso)]).toEqual([iso, 'Eastern Time', 'Eastern Time']);
    }
    expect([run('America/Los_Angeles', '2026-07-15T16:00:00Z'), run('Europe/London', '2026-07-15T16:00:00Z')]).toEqual(['Pacific Time', 'British Time']);
    expect(run('Mars/Phobos', '2026-07-15T16:00:00Z')).toBeNull();
  });

  test('a zone it cannot read gives null, never words', () => {
    for (const bad of BAD_ZONES) expect([String(bad), words(bad)]).toEqual([String(bad), null]);
  });
});
}
