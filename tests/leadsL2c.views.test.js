/**
 * Leads L2c — "also save the answer to" on a booking view's questions, as the
 * staff API stores it (routes/api.bookingViews.js validateView →
 * services/bookingFieldService.js checkMappings, both real; the real
 * fieldDefService reads the registry from the in-memory field_defs here).
 *
 *   questions[].field_entity + field_key   stored inside booking_views.questions
 *                                          (JSON text), on the question
 *   a refusal is 400 with the sentence and writes nothing:
 *     the field does not exist / is retired / has a default value / does not
 *     fit the question's type; a case field on a view that creates no case
 *     (create_case_type AS IT WILL BE STORED); two questions on one field
 *   a mapping the row already holds on an unchanged question is kept
 *
 * The table harness is tests/leadsL1b.views.test.js's. The rules one by one:
 * tests/leadsL2c.questions.test.js.
 *
 * Run:  npx jest tests/leadsL2c.views.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());

const express = require('express');
const calendarTypeService = require('../services/calendarTypeService');
const SEED = require('./fixtures/calendar_item_types.seed.json');

const TYPES = JSON.stringify({ Bankruptcy: ['Chapter 7'], Mediation: [] });
const DEF = (id, entity, field_key, label, field_type, extra = {}) => ({
  id, entity, field_key, label, field_type, options: null, validation: null, show_when: null, default_value: null,
  indexed: 0, list_column: 0, sort_order: id, active: 1, created_at: new Date(0), updated_at: new Date(0), ...extra,
});
const DEFS = [
  DEF(1, 'case', 'cf_garnish', 'Garnishment', 'boolean'),
  DEF(2, 'contact', 'cf_source', 'Lead source', 'select', { options: [{ value: 'search', label: 'Search', active: true }, { value: 'friend', label: 'A friend', active: true }] }),
  DEF(3, 'contact', 'cf_employer', 'Employer', 'text'),
  DEF(4, 'contact', 'cf_old', 'Old note', 'text', { active: 0 }),
  DEF(5, 'case', 'cf_rush', 'Rush', 'boolean', { default_value: false }),
  DEF(6, 'contact', 'cf_veteran', 'Veteran', 'boolean'),
];

function makeDb(seedViews = [], { defs = DEFS } = {}) {
  const rows = new Map(seedViews.map((v) => [Number(v.id), { ...v }]));
  const unmatched = [];
  const writes = [];
  const defReads = [];
  let nextId = 100;
  const query = async (sql, params = []) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT user FROM users/i.test(flat)) return [(Array.isArray(params[0]) ? params[0] : []).map((u) => ({ user: u }))];
    if (/^SELECT id FROM hooks/i.test(flat)) return [[]];
    if (flat === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') {
      if (params[0] !== 'fe-case_types') throw new Error(`unexpected setting read: ${params[0]}`);
      return [[{ value: TYPES }]];
    }
    if (/^SELECT id, entity, field_key, .* FROM field_defs WHERE entity = \? ORDER BY sort_order ASC, id ASC$/i.test(flat)) {
      defReads.push(params[0]);
      return [defs.filter((d) => d.entity === params[0]).map((d) => ({ ...d }))];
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
  return { rows, unmatched, writes, defReads, query };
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
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  return { status: res.status, body: await res.json() };
}
const NEW = { slug: 'bk', title: 'Free Consult', provider_mode: 'fixed_one', provider_ids: [1], appt_type: 'Free Consult', appt_length: 15, type_key: 'iss' };
const STORED = { id: 7, slug: 'bk-consult', active: 1, title: 'Free Consult', provider_mode: 'fixed_one', provider_ids: '[1]',
  appt_type: 'Free Consult', type_key: 'iss', appt_length: 15, platform: 'telephone', buffer_min: 0, min_notice_min: 120,
  horizon_days: 30, granularity_min: 15, identity_mode: 'public', collect_note: 1, confirm_sms: 1, confirm_email: 1,
  brand_id: null, create_case_type: null, share_image_url: null, questions: null, sms_consent_mode: null, sms_consent_text: null };
const created = (db, r) => db.rows.get(r.body.id);
const stored = (row) => (row.questions == null ? null : JSON.parse(row.questions));

const GARNISH = { id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', required: true, field_entity: 'case', field_key: 'cf_garnish' };
const SOURCE = { id: 'q_heard', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend'], field_entity: 'contact', field_key: 'cf_source' };
const EMPLOYER = { id: 'q_emp', label: 'Employer', type: 'short_text', required: false, field_entity: 'contact', field_key: 'cf_employer' };
const PLAIN = { id: 'q_more', label: 'Anything else?', type: 'long_text', required: false };
const NO_CASE = (n) => `Question ${n} saves its answer to a case field, but this view creates no case. Pick a case type under "Create a case when someone books", or save the answer to a contact field.`;

describe('POST /api/booking-views — a new view whose questions save to custom fields', () => {
  test('contact and case fields that fit are stored inside questions, on their question, as sent', async () => {
    const db = use();
    const r = await call('POST', '/api/booking-views', { ...NEW, create_case_type: 'Bankruptcy', questions: [GARNISH, SOURCE, EMPLOYER, PLAIN] });
    expect([r.status, r.body.message]).toEqual([200, undefined]);
    const row = created(db, r);
    expect(typeof row.questions).toBe('string');                           // JSON text, bound as one value
    expect(stored(row)).toEqual([GARNISH, SOURCE, EMPLOYER, PLAIN]);
    expect(db.writes[0].filter((c) => /field/.test(c))).toEqual([]);       // no column of its own: no migration
    expect(db.defReads.sort()).toEqual(['case', 'contact']);
  });

  test('a view that maps nothing never reads the registry', async () => {
    const db = use();
    const r = await call('POST', '/api/booking-views', { ...NEW, questions: [PLAIN] });
    expect(r.status).toBe(200);
    expect(db.defReads).toEqual([]);
  });

  test('contact fields need no case; a case field on a view that creates no case is refused and nothing is written', async () => {
    const ok = use();
    expect((await call('POST', '/api/booking-views', { ...NEW, questions: [SOURCE, EMPLOYER] })).status).toBe(200);
    expect(stored([...ok.rows.values()][0])).toEqual([SOURCE, EMPLOYER]);
    for (const create_case_type of [undefined, null, '', '   ']) {
      const db = use();
      const r = await call('POST', '/api/booking-views', { ...NEW, create_case_type, questions: [EMPLOYER, GARNISH] });
      expect([create_case_type, r.status, r.body.message]).toEqual([create_case_type, 400, NO_CASE(2)]);
      expect(db.rows.size).toBe(0);
    }
  });

  test.each([
    ['a field that does not exist', { ...GARNISH, field_key: 'cf_nowhere' }, 'Question 1: the field its answer is saved to does not exist.'],
    ['a contact key named on the case', { ...GARNISH, field_key: 'cf_veteran' }, 'Question 1: the field its answer is saved to does not exist.'],
    ['a retired field', { ...EMPLOYER, field_key: 'cf_old' }, 'Question 1: the field "Old note" is retired.'],
    ['a field with a default value', { ...GARNISH, field_key: 'cf_rush' }, 'Question 1: the field "Rush" has a default value, so every new record already holds one and an answer could never be saved to it.'],
    ['a yes / no answer into a text field', { ...GARNISH, field_entity: 'contact', field_key: 'cf_employer' }, 'Question 1: a yes / no answer cannot be saved to the text field "Employer" (it can be saved to a boolean field).'],
    ['a text answer into a boolean field', { ...EMPLOYER, field_key: 'cf_veteran' }, 'Question 1: a short text answer cannot be saved to the boolean field "Veteran" (it can be saved to a text field).'],
    ['a choice with an option the select does not have', { ...SOURCE, options: ['Search', 'Billboard'] }, 'Question 1: the option "Billboard" is not one of the active options of the field "Lead source".'],
    ['a long text answer', { ...PLAIN, field_entity: 'contact', field_key: 'cf_employer' }, 'Question 1: a long text answer cannot be saved to a custom field (a field holds at most 255 characters). Make it short text, or keep the answer on the appointment only.'],
    ['a real column in place of a custom field', { ...GARNISH, field_key: 'case_garnish' }, 'Question 1: the field its answer is saved to is not a custom field of a contact or a case.'],
    ['a key that is a list', { ...GARNISH, field_key: ['cf_garnish'] }, 'Question 1: the field its answer is saved to is not a custom field of a contact or a case.'],
    ['an entity that is neither', { ...GARNISH, field_entity: 'appt' }, 'Question 1: the field its answer is saved to is not a custom field of a contact or a case.'],
  ])('refused with the reason, nothing written: %s', async (_name, question, message) => {
    const db = use();
    const r = await call('POST', '/api/booking-views', { ...NEW, create_case_type: 'Bankruptcy', questions: [question] });
    expect([r.status, r.body.message]).toEqual([400, message]);
    expect(db.rows.size).toBe(0);
    expect(db.writes).toEqual([]);
  });

  test('two questions on one field are refused', async () => {
    const db = use();
    const r = await call('POST', '/api/booking-views', { ...NEW, questions: [EMPLOYER, { ...EMPLOYER, id: 'q_emp2' }] });
    expect([r.status, r.body.message]).toEqual([400, 'Question 2 saves its answer to the same field as an earlier question.']);
    expect(db.rows.size).toBe(0);
  });
});

describe('PATCH /api/booking-views/:id', () => {
  const view = (extra = {}) => ({ ...STORED, ...extra });

  test('a mapping is added, changed and removed; the question keeps its id', async () => {
    const db = use([view({ create_case_type: 'Bankruptcy', questions: JSON.stringify([{ ...EMPLOYER, field_entity: undefined, field_key: undefined }]) })]);
    expect((await call('PATCH', '/api/booking-views/7', { questions: [EMPLOYER] })).status).toBe(200);
    expect(stored(db.rows.get(7))).toEqual([EMPLOYER]);
    const moved = { ...EMPLOYER, type: 'yes_no', field_key: 'cf_veteran' };
    expect((await call('PATCH', '/api/booking-views/7', { questions: [moved] })).status).toBe(200);
    expect(stored(db.rows.get(7))).toEqual([moved]);
    const bare = { id: 'q_emp', label: 'Employer', type: 'yes_no', required: false };
    expect((await call('PATCH', '/api/booking-views/7', { questions: [{ ...bare, field_entity: null, field_key: null }] })).status).toBe(200);
    expect(stored(db.rows.get(7))).toEqual([bare]);
  });

  test('the case rule reads create_case_type as it WILL be stored: set in the same request it allows, cleared in the same request it refuses', async () => {
    const off = use([view()]);
    expect((await call('PATCH', '/api/booking-views/7', { questions: [GARNISH] })).body.message).toBe(NO_CASE(1));
    expect(off.rows.get(7).questions).toBe(null);
    expect((await call('PATCH', '/api/booking-views/7', { questions: [GARNISH], create_case_type: 'bankruptcy' })).status).toBe(200);
    expect([off.rows.get(7).create_case_type, stored(off.rows.get(7))]).toEqual(['Bankruptcy', [GARNISH]]);

    const on = use([view({ create_case_type: 'Bankruptcy', questions: JSON.stringify([GARNISH]) })]);
    const r = await call('PATCH', '/api/booking-views/7', { create_case_type: null });           // the stored mapping is not exempt
    expect([r.status, r.body.message]).toEqual([400, NO_CASE(1)]);
    expect(on.rows.get(7).create_case_type).toBe('Bankruptcy');
    expect(on.writes).toEqual([]);
    expect((await call('PATCH', '/api/booking-views/7', { create_case_type: null, questions: [{ ...GARNISH, field_entity: null, field_key: null }] })).status).toBe(200);
  });

  describe('a mapping the row already holds, whose field has since gone', () => {
    const GONE = [{ ...EMPLOYER, field_key: 'cf_old' }, { ...SOURCE, field_key: 'cf_deleted' }];
    const seeded = () => use([view({ questions: JSON.stringify(GONE) })]);

    test('an unrelated edit still saves, and the mapping is stored back as it was — without a registry read', async () => {
      const db = seeded();
      const r = await call('PATCH', '/api/booking-views/7', { active: 0 });
      expect([r.status, r.body.message]).toEqual([200, undefined]);
      expect(stored(db.rows.get(7))).toEqual(GONE);
      expect(db.defReads).toEqual([]);
    });

    test('the editor sending the same questions back saves too; a reworded question keeps its mapping', async () => {
      const db = seeded();
      expect((await call('PATCH', '/api/booking-views/7', { questions: GONE })).status).toBe(200);
      const reworded = [{ ...GONE[0], label: 'Where do you work?', required: true }, GONE[1]];
      expect((await call('PATCH', '/api/booking-views/7', { questions: reworded })).status).toBe(200);
      expect(stored(db.rows.get(7))).toEqual(reworded);
    });

    test('but it is not carried to another question, another type or other options: that is a new mapping, and refused', async () => {
      for (const questions of [
        [{ ...GONE[0], id: 'q_other' }, GONE[1]],
        [{ ...GONE[0], type: 'yes_no' }, GONE[1]],
        [GONE[0], { ...GONE[1], options: ['Search', 'A friend', 'Radio'] }],
      ]) {
        const db = seeded();
        const r = await call('PATCH', '/api/booking-views/7', { questions });
        expect([JSON.stringify(questions), r.status]).toEqual([JSON.stringify(questions), 400]);
        expect(stored(db.rows.get(7))).toEqual(GONE);
      }
    });

    test('a NEW view may not start with it', async () => {
      const db = use();
      const r = await call('POST', '/api/booking-views', { ...NEW, questions: GONE });
      expect([r.status, r.body.message]).toEqual([400, 'Question 1: the field "Old note" is retired.']);
      expect(db.rows.size).toBe(0);
    });
  });

  test('GET hands the editor the stored mapping (staff API), parsed', async () => {
    use([view({ create_case_type: 'Bankruptcy', questions: JSON.stringify([GARNISH, SOURCE]) })]);
    const r = await call('GET', '/api/booking-views/7');
    expect(r.body.view.questions).toEqual([GARNISH, SOURCE]);
  });
});
