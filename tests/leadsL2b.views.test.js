/**
 * Leads L2b — the two consent fields of a booking view, as the staff API
 * stores them (routes/api.bookingViews.js validateView):
 *
 *   sms_consent_mode   null (off), 'notice' or 'required'
 *   sms_consent_text   the wording: plain TEXT, at most 600 characters,
 *                      required with a mode, kept without one
 *
 * A refusal is 400 with the reason and writes nothing. The wording is stored
 * as written — markup in it is text, nothing interprets it. No wording is
 * supplied by the code.
 *
 * The table is in memory, routed by SQL, in the harness of
 * tests/leadsL1b.views.test.js. The rule itself: tests/leadsL2b.consent.test.js.
 *
 * Run:  npx jest tests/leadsL2b.views.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());

const express = require('express');
const calendarTypeService = require('../services/calendarTypeService');
const SEED = require('./fixtures/calendar_item_types.seed.json');

function makeDb(seedViews = []) {
  const rows = new Map(seedViews.map((v) => [Number(v.id), { ...v }]));
  const unmatched = [];
  const writes = [];
  let nextId = 100;
  const query = async (sql, params = []) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT user FROM users/i.test(flat)) return [(Array.isArray(params[0]) ? params[0] : []).map((u) => ({ user: u }))];
    if (/^SELECT id FROM hooks/i.test(flat)) return [[]];
    if (/^SELECT \* FROM booking_views WHERE id/i.test(flat)) { const r = rows.get(Number(params[0])); return [r ? [r] : []]; }
    if (/^INSERT INTO booking_views/i.test(flat)) {
      const cols = flat.slice(flat.indexOf('(') + 1, flat.indexOf(')')).split(',').map((c) => c.trim());
      const row = { id: ++nextId };
      cols.forEach((c, i) => { row[c] = params[i]; });
      rows.set(row.id, row); writes.push(cols);
      return [{ insertId: row.id, affectedRows: 1 }];
    }
    if (/^UPDATE booking_views SET/i.test(flat)) {
      const id = Number(params[params.length - 1]);
      const cols = flat.slice(flat.indexOf('SET') + 3, flat.indexOf('WHERE')).split(',').map((s) => s.split('=')[0].trim());
      const row = rows.get(id) || {};
      cols.forEach((c, i) => { row[c] = params[i]; });
      rows.set(id, row); writes.push(cols);
      return [{ affectedRows: 1 }];
    }
    unmatched.push(flat);
    return [[]];
  };
  return { rows, unmatched, writes, query };
}

let server = null; let base = null; let DB = null;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = DB; next(); });
  app.use(require('../routes/api.bookingViews'));
  server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { if (server.closeAllConnections) server.closeAllConnections(); server.close(done); });
beforeAll(() => calendarTypeService._primeCache(SEED));
afterAll(() => calendarTypeService.invalidate());
beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { console.error.mockRestore(); });

const use = (views) => { DB = makeDb(views); return DB; };
async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  return { status: res.status, body: await res.json() };
}
const NEW = { slug: 'bk', title: 'Free Consult', provider_mode: 'fixed_one', provider_ids: [1], appt_type: 'Free Consult', appt_length: 15, type_key: 'iss' };
const STORED = { id: 7, slug: 'bk-consult', active: 1, title: 'Free Consult', provider_mode: 'fixed_one', provider_ids: '[1]',
  appt_type: 'Free Consult', type_key: 'iss', appt_length: 15, platform: 'telephone', buffer_min: 0, min_notice_min: 120,
  horizon_days: 30, granularity_min: 15, identity_mode: 'public', collect_note: 1, confirm_sms: 1, confirm_email: 1,
  brand_id: null, create_case_type: null, share_image_url: null, questions: null, sms_consent_mode: null, sms_consent_text: null };
const created = (db, r) => db.rows.get(r.body.id);
const consentOf = (row) => [row.sms_consent_mode, row.sms_consent_text];

const WORDING = 'By booking I agree to receive text messages about my appointment. Reply STOP to end.';
const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';
const NO_WORDING = 'Text message consent: write the wording the page shows (your attorney approves it), or set the mode to off.';
const BAD_MODE = 'Text message consent: the mode must be off, notice or required.';

describe('POST /api/booking-views — the consent fields of a new view', () => {
  test('left out, null or blank: both columns are written NULL — a new view shows nothing', async () => {
    for (const extra of [{}, { sms_consent_mode: null, sms_consent_text: null }, { sms_consent_mode: '', sms_consent_text: '   ' }]) {
      const db = use();
      const r = await call('POST', '/api/booking-views', { ...NEW, ...extra });
      expect([JSON.stringify(extra), r.status]).toEqual([JSON.stringify(extra), 200]);
      expect(consentOf(created(db, r))).toEqual([null, null]);
      expect(db.writes[0]).toEqual(expect.arrayContaining(['sms_consent_mode', 'sms_consent_text']));
    }
  });

  test.each(['notice', 'required'])('mode %s with its wording is stored as sent', async (mode) => {
    const db = use();
    const r = await call('POST', '/api/booking-views', { ...NEW, sms_consent_mode: mode, sms_consent_text: WORDING });
    expect(r.status).toBe(200);
    expect(consentOf(created(db, r))).toEqual([mode, WORDING]);
  });

  test('the wording is stored trimmed, with its line breaks; markup in it is text and is stored as written', async () => {
    const db = use();
    const r = await call('POST', '/api/booking-views', { ...NEW, sms_consent_mode: 'required', sms_consent_text: `  ${IMG}\r\n${SCRIPT}  ` });
    expect(r.status).toBe(200);
    expect(consentOf(created(db, r))).toEqual(['required', `${IMG}\n${SCRIPT}`]);
  });

  test('wording without a mode is kept: turning the mode off does not lose the approved text', async () => {
    const db = use();
    const r = await call('POST', '/api/booking-views', { ...NEW, sms_consent_mode: null, sms_consent_text: WORDING });
    expect(r.status).toBe(200);
    expect(consentOf(created(db, r))).toEqual([null, WORDING]);
  });

  test.each([
    ['an unknown mode', { sms_consent_mode: 'optional', sms_consent_text: WORDING }, BAD_MODE],
    ['a mode in another letter case', { sms_consent_mode: 'Notice', sms_consent_text: WORDING }, BAD_MODE],
    ['a mode sent as a list', { sms_consent_mode: ['required'], sms_consent_text: WORDING }, BAD_MODE],
    ['a mode sent as a number', { sms_consent_mode: 1, sms_consent_text: WORDING }, BAD_MODE],
    ['a mode sent as true', { sms_consent_mode: true, sms_consent_text: WORDING }, BAD_MODE],
    ['notice with no wording', { sms_consent_mode: 'notice' }, NO_WORDING],
    ['required with null wording', { sms_consent_mode: 'required', sms_consent_text: null }, NO_WORDING],
    ['required with blank wording', { sms_consent_mode: 'required', sms_consent_text: ' \n ' }, NO_WORDING],
    ['wording sent as a list', { sms_consent_mode: 'required', sms_consent_text: [WORDING] }, 'Text message consent: the wording must be text.'],
    ['wording sent as a number', { sms_consent_mode: null, sms_consent_text: 5 }, 'Text message consent: the wording must be text.'],
    ['wording of 601 characters', { sms_consent_mode: 'required', sms_consent_text: 'x'.repeat(601) }, 'Text message consent: the wording is longer than 600 characters.'],
    ['wording of 601 characters with no mode', { sms_consent_text: 'x'.repeat(601) }, 'Text message consent: the wording is longer than 600 characters.'],
  ])('%s: 400 with the reason, nothing written', async (_name, extra, reason) => {
    const db = use();
    const r = await call('POST', '/api/booking-views', { ...NEW, ...extra });
    expect([r.status, r.body]).toEqual([400, { status: 'error', message: reason }]);
    expect(db.writes).toEqual([]);
  });

  test('exactly 600 characters is stored whole', async () => {
    const db = use();
    const r = await call('POST', '/api/booking-views', { ...NEW, sms_consent_mode: 'notice', sms_consent_text: 'x'.repeat(600) });
    expect([r.status, created(db, r).sms_consent_text.length]).toEqual([200, 600]);
  });
});

describe('PATCH /api/booking-views/:id — the consent fields of a stored view', () => {
  test('a patch of something else leaves a stored mode and wording as they are', async () => {
    const db = use([{ ...STORED, sms_consent_mode: 'required', sms_consent_text: WORDING }]);
    const r = await call('PATCH', '/api/booking-views/7', { title: 'Renamed' });
    expect(r.status).toBe(200);
    expect([db.rows.get(7).title, ...consentOf(db.rows.get(7))]).toEqual(['Renamed', 'required', WORDING]);
  });

  test('setting a mode on a view that holds no wording is refused; with the wording in the same patch it is stored', async () => {
    const db = use([{ ...STORED }]);
    const refused = await call('PATCH', '/api/booking-views/7', { sms_consent_mode: 'required' });
    expect([refused.status, refused.body.message]).toEqual([400, NO_WORDING]);
    expect(db.writes).toEqual([]);
    const ok = await call('PATCH', '/api/booking-views/7', { sms_consent_mode: 'required', sms_consent_text: WORDING });
    expect(ok.status).toBe(200);
    expect(consentOf(db.rows.get(7))).toEqual(['required', WORDING]);
  });

  test('clearing the wording while a mode is stored is refused: a mode never stands without its wording', async () => {
    const db = use([{ ...STORED, sms_consent_mode: 'notice', sms_consent_text: WORDING }]);
    const r = await call('PATCH', '/api/booking-views/7', { sms_consent_text: null });
    expect([r.status, r.body.message]).toEqual([400, NO_WORDING]);
    expect(consentOf(db.rows.get(7))).toEqual(['notice', WORDING]);
  });

  test('turning the mode off keeps the wording; turning it on again needs nothing more', async () => {
    const db = use([{ ...STORED, sms_consent_mode: 'required', sms_consent_text: WORDING }]);
    expect((await call('PATCH', '/api/booking-views/7', { sms_consent_mode: null })).status).toBe(200);
    expect(consentOf(db.rows.get(7))).toEqual([null, WORDING]);
    expect((await call('PATCH', '/api/booking-views/7', { sms_consent_mode: 'notice' })).status).toBe(200);
    expect(consentOf(db.rows.get(7))).toEqual(['notice', WORDING]);
  });

  test('a row from before the columns (neither key on it) still saves, and is written NULL', async () => {
    const old = { ...STORED }; delete old.sms_consent_mode; delete old.sms_consent_text;
    const db = use([old]);
    const r = await call('PATCH', '/api/booking-views/7', { title: 'Renamed' });
    expect(r.status).toBe(200);
    expect(consentOf(db.rows.get(7))).toEqual([null, null]);
  });

  test('an unknown mode in a patch: refused with the reason, the row untouched', async () => {
    const db = use([{ ...STORED, sms_consent_mode: 'notice', sms_consent_text: WORDING }]);
    const r = await call('PATCH', '/api/booking-views/7', { sms_consent_mode: 'checkbox' });
    expect([r.status, r.body.message]).toEqual([400, BAD_MODE]);
    expect(db.writes).toEqual([]);
  });
});
