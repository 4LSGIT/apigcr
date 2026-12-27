/**
 * Leads L1b — the two new fields of a booking view, as the staff API stores
 * them (routes/api.bookingViews.js validateView), and the two small rule
 * modules behind them (lib/caseTypeVocab.js, lib/shareImageUrl.js).
 *
 *   create_case_type   null, or one of the firm's case types — the names in
 *                      the fe-case_types setting, the row the editor's picker
 *                      is built from. Stored in the firm's spelling. Anything
 *                      else is refused WITH THE REASON; the one exception is
 *                      the value the row already holds (a type removed later
 *                      must not make the view unsaveable).
 *   share_image_url    null, or an https address that is not an SVG.
 *
 * The table is in memory, routed by SQL, in the harness of
 * tests/unifiedEventsU5.booking.test.js.
 *
 * Run:  npx jest tests/leadsL1b.views.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());

const express = require('express');
const calendarTypeService = require('../services/calendarTypeService');
const caseTypeVocab = require('../lib/caseTypeVocab');
const shareImageUrl = require('../lib/shareImageUrl');
const brandService = require('../services/brandService');
const SEED = require('./fixtures/calendar_item_types.seed.json');

const TYPES = { Bankruptcy: ['Chapter 7', 'Chapter 13'], 'Civil Litigation': [], 'Traffic (Civil)': [], Other: ['Probate'] };

function makeDb(seedViews = [], { types = JSON.stringify(TYPES) } = {}) {
  const rows = new Map(seedViews.map((v) => [Number(v.id), { ...v }]));
  const unmatched = [];
  const writes = [];
  let nextId = 100;
  const query = async (sql, params = []) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT user FROM users/i.test(flat)) return [(Array.isArray(params[0]) ? params[0] : []).map((u) => ({ user: u }))];
    if (/^SELECT id FROM hooks/i.test(flat)) return [[]];
    if (flat === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') {
      if (params[0] !== 'fe-case_types') throw new Error(`unexpected setting read: ${params[0]}`);
      return [types == null ? [] : [{ value: types }]];
    }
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

const use = (views, opts) => { DB = makeDb(views, opts); return DB; };
async function call(method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}
const NEW = { slug: 'bk', title: 'Free Consult', provider_mode: 'fixed_one', provider_ids: [1], appt_type: 'Free Consult', appt_length: 15, type_key: 'iss' };
const STORED = { id: 7, slug: 'bk-consult', active: 1, title: 'Free Consult', provider_mode: 'fixed_one', provider_ids: '[1]',
  appt_type: 'Free Consult', type_key: 'iss', appt_length: 15, platform: 'telephone', buffer_min: 0, min_notice_min: 120,
  horizon_days: 30, granularity_min: 15, identity_mode: 'public', collect_note: 1, confirm_sms: 1, confirm_email: 1,
  brand_id: null, create_case_type: null, share_image_url: null };
const created = (db, r) => db.rows.get(r.body.id);

describe('create_case_type on POST /api/booking-views', () => {
  test('absent, null and blank store NULL — a view makes no case unless it says so', async () => {
    for (const v of [undefined, null, '', '   ']) {
      const db = use();
      const r = await call('POST', '/api/booking-views', { ...NEW, create_case_type: v });
      expect([v, r.status]).toEqual([v, 200]);
      expect([v, created(db, r).create_case_type]).toEqual([v, null]);
    }
  });

  test('one of the firm\'s types is stored, in the firm\'s own spelling', async () => {
    for (const [given, stored] of [['Bankruptcy', 'Bankruptcy'], ['  bankruptcy ', 'Bankruptcy'], ['CIVIL LITIGATION', 'Civil Litigation'], ['Traffic (Civil)', 'Traffic (Civil)']]) {
      const db = use();
      const r = await call('POST', '/api/booking-views', { ...NEW, create_case_type: given });
      expect([given, r.status, created(db, r) && created(db, r).create_case_type]).toEqual([given, 200, stored]);
    }
  });

  test('a type the firm does not have is refused with the reason and the list; nothing is written', async () => {
    const db = use();
    for (const bad of ['Mediation', 'Chapter 7', 'Bankruptc', 'Bankruptcy ISS']) {
      const r = await call('POST', '/api/booking-views', { ...NEW, create_case_type: bad });
      expect([bad, r.status, r.body.message]).toEqual([bad, 400,
        `${JSON.stringify(bad)} is not one of the firm's case types (Bankruptcy, Civil Litigation, Traffic (Civil), Other).`]);
    }
    expect(db.writes).toEqual([]);
  });

  test('not text (a number, a boolean, an array, an object) and over 40 characters: refused', async () => {
    const db = use();
    for (const bad of [5, 0, true, ['Bankruptcy'], { t: 'Bankruptcy' }]) {
      const r = await call('POST', '/api/booking-views', { ...NEW, create_case_type: bad });
      expect([JSON.stringify(bad), r.status, r.body.message]).toEqual([JSON.stringify(bad), 400, 'create_case_type must be a case type name or null.']);
    }
    const long = await call('POST', '/api/booking-views', { ...NEW, create_case_type: 'B'.repeat(41) });
    expect([long.status, long.body.message]).toEqual([400, 'create_case_type is longer than 40 characters.']);
    expect(db.writes).toEqual([]);
  });

  test('the firm has no case types (the setting absent or not an object): refused, saying where they are set up', async () => {
    for (const types of [null, '', '[]', 'nope', '{}']) {
      const db = use([], { types });
      const r = await call('POST', '/api/booking-views', { ...NEW, create_case_type: 'Bankruptcy' });
      expect([types, r.status, r.body.message]).toEqual([types, 400,
        '"Bankruptcy" is not one of the firm\'s case types — no case types are set up (YisraCase Config, Types & Subtypes).']);
      expect(db.writes).toEqual([]);
    }
  });

  test('both columns are in the INSERT', async () => {
    const db = use();
    await call('POST', '/api/booking-views', { ...NEW, create_case_type: 'Bankruptcy', share_image_url: 'https://firm.example/card.png' });
    expect(db.writes[0]).toEqual(expect.arrayContaining(['create_case_type', 'share_image_url']));
    expect(db.unmatched).toEqual([]);
  });
});

describe('create_case_type on PATCH /api/booking-views/:id', () => {
  test('set, changed and cleared', async () => {
    const db = use([STORED]);
    expect((await call('PATCH', '/api/booking-views/7', { create_case_type: 'bankruptcy' })).status).toBe(200);
    expect(db.rows.get(7).create_case_type).toBe('Bankruptcy');
    expect((await call('PATCH', '/api/booking-views/7', { create_case_type: 'Other' })).status).toBe(200);
    expect(db.rows.get(7).create_case_type).toBe('Other');
    expect((await call('PATCH', '/api/booking-views/7', { create_case_type: null })).status).toBe(200);
    expect(db.rows.get(7).create_case_type).toBeNull();
  });

  test('an unknown type is refused and the row keeps what it had', async () => {
    const db = use([{ ...STORED, create_case_type: 'Bankruptcy' }]);
    const r = await call('PATCH', '/api/booking-views/7', { create_case_type: 'Mediation' });
    expect([r.status, r.body.message]).toEqual([400, '"Mediation" is not one of the firm\'s case types (Bankruptcy, Civil Litigation, Traffic (Civil), Other).']);
    expect(db.rows.get(7).create_case_type).toBe('Bankruptcy');
    expect(db.writes).toEqual([]);
  });

  test('a view whose stored type the firm has since removed can still be edited: the stored value is kept as it is', async () => {
    const db = use([{ ...STORED, create_case_type: 'Mediation' }]);
    expect((await call('PATCH', '/api/booking-views/7', { title: 'Free Consultation' })).status).toBe(200);
    expect([db.rows.get(7).title, db.rows.get(7).create_case_type]).toEqual(['Free Consultation', 'Mediation']);
    // sent back unchanged by the editor (its picker keeps the stored value as an option): still kept
    expect((await call('PATCH', '/api/booking-views/7', { title: 'T2', create_case_type: 'Mediation' })).status).toBe(200);
    expect(db.rows.get(7).create_case_type).toBe('Mediation');
    // but it cannot be picked anew on another view, nor re-spelled into acceptance
    const other = await call('PATCH', '/api/booking-views/7', { create_case_type: 'mediation' });
    expect(other.status).toBe(400);
    const fresh = await call('POST', '/api/booking-views', { ...NEW, create_case_type: 'Mediation' });
    expect(fresh.status).toBe(400);
  });

  test('a PATCH that names neither field leaves both as they were', async () => {
    const db = use([{ ...STORED, create_case_type: 'Bankruptcy', share_image_url: 'https://firm.example/card.png' }]);
    expect((await call('PATCH', '/api/booking-views/7', { subtitle: 'Fifteen minutes, by phone.' })).status).toBe(200);
    expect([db.rows.get(7).create_case_type, db.rows.get(7).share_image_url]).toEqual(['Bankruptcy', 'https://firm.example/card.png']);
  });
});

describe('share_image_url on a booking view', () => {
  test('an https PNG / JPG address is stored trimmed; blank and null store NULL', async () => {
    const db = use([STORED]);
    for (const [given, stored] of [
      ['https://firm.example/og-card.png', 'https://firm.example/og-card.png'],
      ['  https://cdn.example/a/b/card.JPG?v=3  ', 'https://cdn.example/a/b/card.JPG?v=3'],
      ['https://cdn.example/i/9f2c1e', 'https://cdn.example/i/9f2c1e'],
      ['', null], ['   ', null], [null, null],
    ]) {
      const r = await call('PATCH', '/api/booking-views/7', { share_image_url: given });
      expect([given, r.status, db.rows.get(7).share_image_url]).toEqual([given, 200, stored]);
    }
  });

  test('http, no scheme, an SVG, a space or a quote, not text, and over 500 characters: refused with the reason, nothing written', async () => {
    const db = use([{ ...STORED, share_image_url: 'https://firm.example/card.png' }]);
    const FULL = 'Share image must be a full https:// address with no spaces or quotes.';
    const SVG = 'Share image cannot be an SVG: link previews do not show one. Use a PNG or JPG (1200 x 630).';
    for (const [bad, why] of [
      ['http://firm.example/card.png', FULL], ['//firm.example/card.png', FULL], ['/assets/card.png', FULL], ['firm.example/card.png', FULL],
      ['javascript:alert(1)', FULL], ['data:image/png;base64,AAAA', FULL],
      ['https://firm.example/a b.png', FULL], ['https://firm.example/"a".png', FULL], ["https://firm.example/'a'.png", FULL], ['https://firm.example/<a>.png', FULL],
      ['https://firm.example/logo-mark.svg', SVG], ['https://firm.example/LOGO.SVG', SVG], ['https://firm.example/logo.svg?v=2', SVG],
      ['https://firm.example/logo.svgz#x', SVG],
      [5, 'Share image must be a web address.'], [['https://firm.example/card.png'], 'Share image must be a web address.'],
      ['https://firm.example/' + 'a'.repeat(480) + '.png', 'Share image address may be up to 500 characters.'],
    ]) {
      const r = await call('PATCH', '/api/booking-views/7', { share_image_url: bad });
      expect([String(bad).slice(0, 60), r.status, r.body.message]).toEqual([String(bad).slice(0, 60), 400, why]);
    }
    expect(db.rows.get(7).share_image_url).toBe('https://firm.example/card.png');
    expect(db.writes).toEqual([]);
  });
});

describe('lib/shareImageUrl', () => {
  test('isSvg reads the PATH: a query or fragment naming .svg is not one, and a .svg path with a query is', () => {
    for (const [url, is] of [
      ['https://x.example/a.svg', true], ['https://x.example/a.SVG', true], ['https://x.example/a.svgz', true],
      ['https://x.example/a.svg?v=1', true], ['https://x.example/a.svg#frag', true],
      ['https://x.example/a.png', false], ['https://x.example/a.png?format=.svg', false], ['https://x.example/svg', false],
      ['https://x.example/a.svg.png', false], ['https://x.example/', false],
      ['/relative/a.svg', true], ['', false], [null, false], [undefined, false], [5, false],
    ]) expect([url, shareImageUrl.isSvg(url)]).toEqual([url, is]);
  });

  test('clean: the trimmed address, null for blank or not text', () => {
    expect(shareImageUrl.clean('  https://x.example/a.png ')).toBe('https://x.example/a.png');
    for (const v of ['', '  ', null, undefined, 5, ['a']]) expect([v, shareImageUrl.clean(v)]).toEqual([v, null]);
  });

  test('exactly 500 characters passes, 501 does not', () => {
    const at = (n) => 'https://x.example/' + 'a'.repeat(n - 'https://x.example/'.length - 4) + '.png';
    expect([at(500).length, shareImageUrl.problem(at(500))]).toEqual([500, null]);
    expect([at(501).length, shareImageUrl.problem(at(501))]).toEqual([501, 'Share image address may be up to 500 characters.']);
  });
});

describe('a brand\'s share image — brandService.cleanField, the same rule', () => {
  test('stored as given (trimmed), NULL for blank; the same refusals as a view\'s, as a 400', () => {
    expect(brandService.cleanField('share_image_url', ' https://vmc.example/assets/og-card.png ')).toBe('https://vmc.example/assets/og-card.png');
    for (const v of [null, undefined, '', '  ']) expect([v, brandService.cleanField('share_image_url', v)]).toEqual([v, null]);
    for (const [bad, why] of [
      ['http://vmc.example/og-card.png', 'Share image must be a full https:// address with no spaces or quotes.'],
      ['https://vmc.example/assets/logo-mark.svg', 'Share image cannot be an SVG: link previews do not show one. Use a PNG or JPG (1200 x 630).'],
      [7, 'Share image must be a web address.'],
    ]) {
      let err = null;
      try { brandService.cleanField('share_image_url', bad); } catch (e) { err = e; }
      expect([bad, err && err.status, err && err.message]).toEqual([bad, 400, why]);
    }
  });

  test('it is a field a caller may set (FIELDS), and not one a template reads ({{brand.*}} RAW_FIELDS, {{firm.*}} overrides)', () => {
    expect(brandService.FIELDS).toContain('share_image_url');
    expect(brandService.RAW_FIELDS).not.toContain('share_image_url');
    expect(Object.keys(brandService.mergeTemplateIdentity({ id: 1, name: 'B', share_image_url: 'https://b.example/c.png' }, new Set()))).not.toContain('share_image_url');
  });
});

describe('lib/caseTypeVocab', () => {
  const dbOf = (value) => ({ query: async (_sql, p) => { if (p[0] !== 'fe-case_types') throw new Error('wrong key'); return [value === undefined ? [] : [{ value }]]; } });

  test('names: the setting\'s keys in order, trimmed, blanks dropped; [] for anything that is not an object of types', async () => {
    expect(await caseTypeVocab.names(dbOf(JSON.stringify({ ' Bankruptcy ': [], '': [], Other: ['x'] })))).toEqual(['Bankruptcy', 'Other']);
    for (const v of [undefined, null, '', '  ', '[]', '["a"]', '"a"', '5', 'null', '{bad']) {
      expect([v, await caseTypeVocab.names(dbOf(v))]).toEqual([v, []]);
    }
  });

  test('canonical: the firm\'s spelling for a name in any letter case; null for an unknown, a blank or a non-string', async () => {
    const db = dbOf(JSON.stringify(TYPES));
    expect(await caseTypeVocab.canonical(db, ' civil litigation ')).toBe('Civil Litigation');
    expect(await caseTypeVocab.canonical(db, 'Bankruptcy')).toBe('Bankruptcy');
    for (const v of ['Mediation', 'Chapter 7', '', '   ', null, undefined, 0, ['Bankruptcy'], { toString: () => 'Bankruptcy' }]) {
      expect([v, await caseTypeVocab.canonical(db, v)]).toEqual([v, null]);
    }
  });

  test('a read that fails throws — the caller decides, and both callers refuse', async () => {
    const db = { query: async () => { throw new Error('down'); } };
    await expect(caseTypeVocab.names(db)).rejects.toThrow('down');
    await expect(caseTypeVocab.canonical(db, 'Bankruptcy')).rejects.toThrow('down');
  });
});
