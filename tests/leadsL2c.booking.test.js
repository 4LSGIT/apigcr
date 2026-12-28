/**
 * Leads L2c — the public booking route and a question whose answer is also
 * saved to a custom field (routes/booking.js + services/bookingFieldService.js
 * + lib/bookingQuestions.js + the real services/fieldDefService.js registry
 * and validateValue), run for real over an in-memory world.
 *
 * createAppt, the availability engine, the contact resolver and the case
 * finder are mocks. The two WRITERS are stand-ins that keep the contract the
 * real ones have with { customFillOnly: true } — write a key only where the
 * record holds none, answer { filled, kept } — and refuse any other call; what
 * the real writers do on the engine, under the row lock, is the twin's:
 * tests/leadsL2c.mysql.test.js.
 *
 *   GET  /api/book/:slug/config   never carries the mapping
 *   POST /api/book/:slug          never reads one; FILL-EMPTY ONLY:
 *        every way a visitor is identified (token, phone, created, email)
 *        × the field empty / holding the same / holding another value
 *        × a contact field, a field of a lead that existed, a field of the
 *          case this booking opened
 *        a stale mapping writes nothing and alerts; a writer that throws
 *        does not fail the booking; no response says anything about it
 *
 * Run:  npx jest tests/leadsL2c.booking.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'leads-l2c-test-signing-key'; // secret-scan: allow

const express = require('express');
const { DateTime } = require('luxon');

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn(async () => ({})) }));
jest.mock('../services/apptService', () => ({
  createAppt: jest.fn(async () => ({ appt_id: 9001 })),
  insertApptLog: jest.fn(async () => ({})),
}));
jest.mock('../services/contactService', () => ({
  ...jest.requireActual('../services/contactService'),
  resolveContactsByValue: jest.fn(async () => ({ matches: [] })),
  createContact: jest.fn(async () => ({ contact_id: 501 })),
  updateContact: jest.fn(),
}));
jest.mock('../services/caseService', () => ({ updateCase: jest.fn() }));
jest.mock('../services/intakeService', () => ({ findIntakeCase: jest.fn(), intakeCase: jest.fn() }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const { getSlots } = require('../services/availabilityService');
const apptService = require('../services/apptService');
const contactService = require('../services/contactService');
const caseService = require('../services/caseService');
const intakeService = require('../services/intakeService');
const fieldDefs = require('../services/fieldDefService');
const { alert } = require('../lib/alerting');
const FIRM_TZ = require('../lib/firmTime').firmTz();
const booking = require('../routes/booking');
const { signTs, bookUnderLock } = booking._test;

const IMG = '<img src=x onerror=window.__pwned=1>';
const QUESTIONS = [
  { id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', required: false, field_entity: 'case', field_key: 'cf_garnish' },
  { id: 'q_heard', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend', 'Radio'], field_entity: 'contact', field_key: 'cf_source' },
  { id: 'q_emp', label: 'Employer', type: 'short_text', required: false, field_entity: 'contact', field_key: 'cf_employer' },
  { id: 'q_more', label: 'Anything else?', type: 'long_text', required: false },
];
const PAGE_QUESTIONS = QUESTIONS.map(({ field_entity, field_key, ...q }) => q);
const VIEW = { id: 7, slug: 'bk-consult', active: 1, source_tag: null, provider_mode: 'fixed_one',
  provider_ids: '[1]', appt_type: 'Free Consult', type_key: 'iss', appt_length: 15, title: 'Book', subtitle: null,
  platform: 'telephone', granularity_min: 15, horizon_days: 30, min_notice_min: 0, buffer_min: 0, identity_mode: 'public',
  page_windows: null, collect_note: 1, confirm_template: null, confirm_sms: 0, confirm_email: 0,
  thankyou_html: '<p>Booked.</p>', redirect_url: null, brand_id: null, create_case_type: 'Bankruptcy', questions: QUESTIONS,
  sms_consent_mode: null, sms_consent_text: null };
// contact fields only, no case
const CONTACT_ONLY = { ...VIEW, id: 8, slug: 'contact-only', create_case_type: null, questions: [QUESTIONS[1], QUESTIONS[2]] };
const UNMAPPED = { ...VIEW, id: 9, slug: 'unmapped', questions: PAGE_QUESTIONS };

const DEF = (id, entity, field_key, label, field_type, extra = {}) => ({
  id, entity, field_key, label, field_type, options: null, validation: null, show_when: null, default_value: null,
  indexed: 0, list_column: 0, sort_order: id, active: 1, created_at: new Date(0), updated_at: new Date(0), ...extra,
});
const SOURCE_OPTIONS = [{ value: 'search', label: 'Search', active: true }, { value: 'friend', label: 'A friend', active: true }, { value: 'radio', label: 'Radio', active: true }];
const DEFS = () => [
  DEF(1, 'case', 'cf_garnish', 'Garnishment', 'boolean'),
  DEF(2, 'contact', 'cf_source', 'Lead source', 'select', { options: SOURCE_OPTIONS }),
  DEF(3, 'contact', 'cf_employer', 'Employer', 'text'),
];

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const TYPES = JSON.stringify({ Bankruptcy: ['Chapter 7'] });

/** The world: views, the field registry, each record's `custom`, and a log of what was asked in order. */
let VIEWS = {};
let world;
function makeWorld({ defs = DEFS(), contacts = {}, cases = {}, fail = {} } = {}) {
  const w = { defs, custom: { contact: contacts, case: cases }, fail, order: [], unmatched: [], writes: [] };
  const conn = {
    query: async (sql) => {
      const f = flat(sql);
      if (/GET_LOCK/.test(f)) { w.order.push('lock'); return [[{ lockAcquired: 1 }]]; }
      if (/RELEASE_LOCK/.test(f)) { w.order.push('unlock'); return [[{ released: 1 }]]; }
      w.unmatched.push(f); return [[]];
    },
    release: () => {}, destroy: () => {},
  };
  w.db = {
    query: async (sql, params = []) => {
      const f = flat(sql);
      if (/^SELECT \* FROM booking_views WHERE slug = \? AND active = 1/i.test(f)) { const v = VIEWS[params[0]]; return [v ? [JSON.parse(JSON.stringify(v))] : []]; }
      if (/^SELECT contact_id FROM contacts WHERE contact_token = \?/i.test(f)) { w.order.push('token'); return [[{ contact_id: 77 }]]; }
      if (/^SELECT user, weekday,/i.test(f)) return [[]];
      if (/^SELECT contact_phone FROM contacts WHERE contact_id = \? LIMIT 1$/i.test(f)) return [[{ contact_phone: '' }]];
      if (f === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') return [[{ value: TYPES }]];
      if (/^SELECT id, entity, field_key, .* FROM field_defs WHERE entity = \? ORDER BY sort_order ASC, id ASC$/i.test(f)) {
        w.order.push(`defs:${params[0]}`);
        if (w.fail.registry) throw new Error('registry down');
        return [w.defs.filter((d) => d.entity === params[0]).map((d) => ({ ...d }))];
      }
      w.unmatched.push(f); return [[]];
    },
    getConnection: async () => conn,
  };
  return w;
}

/** The writers' contract with customFillOnly — and a refusal of anything else the booking page might send. */
const writer = (entity) => async (db, id, fields, opts = {}) => {
  world.order.push(`write:${entity}`);
  world.writes.push({ entity, id: String(id), fields: JSON.parse(JSON.stringify(fields)), opts: { ...opts } });
  if (db !== world.db) throw new Error('the writer was not handed the request\'s db');
  if (opts.customFillOnly !== true) throw new Error('the booking page may only FILL: customFillOnly was not set');
  if (world.fail[entity]) throw world.fail[entity];
  const bags = world.custom[entity];
  const bag = bags[id] || (bags[id] = {});
  const filled = []; const kept = {};
  for (const [k, v] of Object.entries(fields)) {
    if (Object.prototype.hasOwnProperty.call(bag, k)) kept[k] = bag[k];
    else { bag[k] = v; filled.push(k); }
  }
  return { updated_fields: filled, changes: {}, filled, kept };
};

const START = DateTime.now().setZone(FIRM_TZ).plus({ days: 1 }).toFormat('yyyy-MM-dd') + ' 10:00';
const TOKEN = 'tok_' + 'a'.repeat(20);
const PUBLIC = { c: undefined, first: 'Pat', last: 'Visitor', phone: '(313) 555-0199', email: 'pat@example.test' };
let server; let base; let ipN = 0;
const ip = () => `10.13.${Math.floor(++ipN / 250)}.${ipN % 250}`;
async function post(slug, extra = {}) {
  const ts = Date.now() - 5000;
  const body = { start: START, website: '', ts, sig: signTs(ts), c: TOKEN, ...extra };
  const r = await fetch(`${base}/api/book/${slug}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip() },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const text = await r.text();
  return { status: r.status, body: JSON.parse(text), text };
}
async function config(slug) {
  const r = await fetch(`${base}/api/book/${slug}/config`, { headers: { 'x-forwarded-for': ip() }, signal: AbortSignal.timeout(8000) });
  const text = await r.text();
  return { status: r.status, body: JSON.parse(text), text };
}
const created = () => apptService.createAppt.mock.calls[apptService.createAppt.mock.calls.length - 1][1];
const fieldsOf = () => Object.fromEntries(created().intake.questions.filter((q) => q.field).map((q) => [q.id, q.field]));
const alerts = (kind) => alert.mock.calls.map((c) => c[1]).filter((a) => a.kind === kind);
const SUCCESS = { success: true, thankyou_html: '<p>Booked.</p>', redirect_url: null, calendar: expect.any(Object) };
const MAPPING_WORDS = /field|cf_|garnish(?!ed)|Lead source|filled|differs|not_written|kept|custom/i;

/** How the visitor is identified: the request, and the contact it resolves to. */
const WHO = {
  token:   { extra: {}, contactId: 77, arrange: () => {} },
  phone:   { extra: PUBLIC, contactId: 55, arrange: () => contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [{ contact_id: 55, matched_by_phone: { source: 'child_active' } }] })) },
  created: { extra: PUBLIC, contactId: 501, arrange: () => {} },
  email:   { extra: PUBLIC, contactId: 55, arrange: () => contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [{ contact_id: 55, matched_by_email: { source: 'child_active' } }] })) },
};
/** The case of the booking: a lead that existed (joined) or one this booking opens. */
const CASE = {
  joined:  { caseId: 'LEAD9', arrange: () => intakeService.findIntakeCase.mockImplementation(async () => ({ case_id: 'LEAD9' })) },
  opened:  { caseId: 'NEWCASE1', arrange: () => {} },
};
const ANSWERS = { q_garnish: 'yes', q_heard: 'A friend', q_emp: 'Acme' };
const VALUE = { cf_garnish: true, cf_source: 'friend', cf_employer: 'Acme' };
const OTHER = { cf_garnish: false, cf_source: 'radio', cf_employer: 'Globex' };

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = world.db; next(); });
  app.use(booking);
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { server.closeAllConnections(); server.close(done); });
beforeEach(() => {
  VIEWS = { 'bk-consult': VIEW, 'contact-only': CONTACT_ONLY, unmapped: UNMAPPED };
  world = makeWorld();
  fieldDefs.bump();                                                       // the registry cache is per process
  jest.clearAllMocks();
  getSlots.mockImplementation(async (_db, { providerIds }) => { world.order.push('slots'); return Object.fromEntries(providerIds.map((p) => [p, [START]])); });
  apptService.createAppt.mockImplementation(async () => { world.order.push('createAppt'); return { appt_id: 9001 }; });
  contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [] }));
  contactService.createContact.mockImplementation(async () => ({ contact_id: 501 }));
  contactService.updateContact.mockImplementation(writer('contact'));
  caseService.updateCase.mockImplementation(writer('case'));
  intakeService.findIntakeCase.mockImplementation(async () => null);
  intakeService.intakeCase.mockImplementation(async () => { world.order.push('case'); return { outcome: 'created', case_id: 'NEWCASE1', case_relate_id: 5 }; });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

// ═════════════════════════════════════════════════════════════════════════════
describe('the mapping is staff configuration: the public page is never told, and never tells', () => {
  test('/config sends each question\'s id, label, type, required, options — byte for byte what an unmapped view sends', async () => {
    const mapped = await config('bk-consult');
    const plain = await config('unmapped');
    expect(mapped.status).toBe(200);
    expect(mapped.body.questions).toEqual(PAGE_QUESTIONS);
    expect(JSON.stringify(mapped.body.questions)).toBe(JSON.stringify(plain.body.questions));
    expect(JSON.stringify(mapped.body.questions)).not.toMatch(/field_|cf_|"contact"|"case"/);
    expect(mapped.text).not.toMatch(/field_entity|field_key|cf_garnish|cf_source|cf_employer/);
    expect(world.order.filter((o) => /^defs:/.test(o))).toEqual([]);      // the page's config reads no registry
  });

  test('a mapping sent WITH the answers is refused as an answer nobody asked for; nothing is made or written', async () => {
    for (const answers of [
      { ...ANSWERS, field_key: 'cf_employer' },
      { ...ANSWERS, field_entity: 'contact' },
      { q_emp: { answer: 'Acme', field_key: 'cf_source' } },
      { q_emp: ['Acme'] },
    ]) {
      const r = await post('bk-consult', { answers });
      expect([JSON.stringify(answers), r.status, r.body]).toEqual([JSON.stringify(answers), 400, { status: 'error', code: 'invalid_answers' }]);
    }
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(world.writes).toEqual([]);
    expect(world.order).toEqual([]);
  });

  test('a mapping sent beside the answers changes nothing: the view\'s own stored field is the one written', async () => {
    const r = await post('bk-consult', {
      answers: ANSWERS, field_key: 'cf_other', field_entity: 'contact',
      questions: [{ id: 'q_emp', field_entity: 'contact', field_key: 'cf_other' }], fields: { q_emp: 'contact:cf_other' },
    });
    expect(r.status).toBe(200);
    expect(world.writes.map((w) => [w.entity, w.fields])).toEqual([
      ['contact', { cf_source: 'friend', cf_employer: 'Acme' }], ['case', { cf_garnish: true }],
    ]);
    expect(JSON.stringify(world.writes)).not.toContain('cf_other');
  });

  test('the response of a booking that wrote fields, of one that could not, and of an unmapped view are the same body', async () => {
    const wrote = await post('bk-consult', { answers: ANSWERS });
    world = makeWorld({ contacts: { 77: { ...OTHER } }, cases: { NEWCASE1: { ...OTHER } } });
    const differed = await post('bk-consult', { answers: ANSWERS });
    world = makeWorld({ fail: { contact: new Error('contact writer down'), case: new Error('case writer down') } });
    const failed = await post('bk-consult', { answers: ANSWERS });
    world = makeWorld();
    const plain = await post('unmapped', { answers: ANSWERS });
    for (const r of [wrote, differed, failed, plain]) {
      expect(r.status).toBe(200);
      expect(r.body).toEqual(SUCCESS);
      expect(Object.keys(r.body).sort()).toEqual(['calendar', 'redirect_url', 'success', 'thankyou_html']);
      expect(r.text).not.toMatch(MAPPING_WORDS);
    }
    expect(differed.text).toBe(wrote.text);
    expect(failed.text).toBe(wrote.text);
  });

  test('a view with no mapping: no registry read, no writer call, the snapshot as before L2c', async () => {
    const r = await post('unmapped', { answers: ANSWERS });
    expect(r.status).toBe(200);
    expect(world.writes).toEqual([]);
    expect(world.order.filter((o) => /^defs:|^write:/.test(o))).toEqual([]);
    expect(created().intake.questions.every((q) => !('field' in q))).toBe(true);
    expect(alert).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('FILL-EMPTY ONLY — every way a visitor is identified × what the field holds', () => {
  const TRUSTED = ['token', 'phone', 'created'];
  const STATES = ['empty', 'same', 'differs'];
  const seed = (state) => (state === 'empty' ? {} : state === 'same' ? { ...VALUE } : { ...OTHER });
  const OUTCOME = { empty: 'filled', same: 'same', differs: 'differs' };

  describe.each(TRUSTED)('identified by %s (the record is theirs)', (who) => {
    describe.each(Object.keys(CASE))('the case was %s', (which) => {
      test.each(STATES)('fields %s', async (state) => {
        const { extra, contactId, arrange } = WHO[who];
        const { caseId } = CASE[which];
        world = makeWorld({ contacts: { [contactId]: seed(state) }, cases: { [caseId]: seed(state) } });
        arrange(); CASE[which].arrange();
        const r = await post('bk-consult', { ...extra, answers: ANSWERS });
        expect([r.status, r.body]).toEqual([200, SUCCESS]);

        // one fill-only call per record, as the system user, with the values converted to the field's type
        expect(world.writes).toEqual([
          { entity: 'contact', id: String(contactId), fields: { cf_source: 'friend', cf_employer: 'Acme' }, opts: { userId: 0, customFillOnly: true } },
          { entity: 'case', id: caseId, fields: { cf_garnish: true }, opts: { userId: 0, source: 'booking_page', customFillOnly: true } },
        ]);
        // what the records hold afterwards: filled when empty, untouched otherwise
        const after = state === 'differs' ? OTHER : VALUE;
        expect(world.custom.contact[contactId]).toEqual({ cf_source: after.cf_source, cf_employer: after.cf_employer, ...(state === 'empty' ? {} : { cf_garnish: after.cf_garnish }) });
        expect(world.custom.case[caseId].cf_garnish).toBe(after.cf_garnish);
        // the snapshot handed to createAppt says what happened, per question
        expect(fieldsOf()).toEqual({
          q_garnish: { entity: 'case', key: 'cf_garnish', label: 'Garnishment', outcome: OUTCOME[state] },
          q_heard: { entity: 'contact', key: 'cf_source', label: 'Lead source', outcome: OUTCOME[state] },
          q_emp: { entity: 'contact', key: 'cf_employer', label: 'Employer', outcome: OUTCOME[state] },
        });
        expect(created().case_id).toBe(caseId);
        // ONE warning when an answer differs, none otherwise — and never an answer in it
        const review = alerts('booking_field_review');
        expect(review).toHaveLength(state === 'differs' ? 1 : 0);
        if (state === 'differs') {
          expect(review[0].severity).toBe('warning');
          expect(review[0].title).toBe('Booked online: 3 answers need a look against the record (view bk-consult)');
          expect(review[0].message).toContain(`appt=9001 contact=${contactId} case=${caseId}: question 1 → Garnishment (case field): differs from the value on file (the field was not changed); question 2 → Lead source (contact field)`);
          expect(review[0].message).not.toMatch(/Acme|A friend|Globex|radio/);
          expect(review[0].context).toEqual({ view_id: 7, slug: 'bk-consult', contact_id: contactId, case_id: caseId, appt_id: 9001 });
        }
        expect(alert).toHaveBeenCalledTimes(state === 'differs' ? 1 : 0);
      });
    });
  });

  describe('identified by EMAIL only (the number typed is not the contact\'s: the record may be somebody else\'s)', () => {
    test.each(STATES)('a contact field %s, and a field of a lead that existed: NOT written, whatever they hold — the answer is held for review', async (state) => {
      world = makeWorld({ contacts: { 55: seed(state) }, cases: { LEAD9: seed(state) } });
      WHO.email.arrange(); CASE.joined.arrange();
      const before = JSON.stringify(world.custom);
      const r = await post('bk-consult', { ...PUBLIC, answers: ANSWERS });
      expect([r.status, r.body]).toEqual([200, SUCCESS]);
      expect(world.writes).toEqual([]);                                   // neither writer was called at all
      expect(JSON.stringify(world.custom)).toBe(before);
      const held = { outcome: 'not_written', reason: 'matched_by_email' };
      expect(fieldsOf()).toEqual({
        q_garnish: { entity: 'case', key: 'cf_garnish', label: 'Garnishment', ...held },
        q_heard: { entity: 'contact', key: 'cf_source', label: 'Lead source', ...held },
        q_emp: { entity: 'contact', key: 'cf_employer', label: 'Employer', ...held },
      });
      expect(created().intake.typed_phone).toBe('3135550199');            // L2a's own record of the same doubt
      const review = alerts('booking_field_review');
      expect(review).toHaveLength(1);
      expect(review[0].message).toContain('question 2 → Lead source (contact field): not saved — the visitor was matched to the contact by email only');
      expect(alert).toHaveBeenCalledTimes(1);
    });

    test.each(STATES)('a field of the case THIS booking opened (%s) is filled like anyone\'s; the contact fields are still held', async (state) => {
      world = makeWorld({ contacts: { 55: seed(state) }, cases: { NEWCASE1: seed(state) } });
      WHO.email.arrange();
      const r = await post('bk-consult', { ...PUBLIC, answers: ANSWERS });
      expect(r.status).toBe(200);
      expect(world.writes).toEqual([{ entity: 'case', id: 'NEWCASE1', fields: { cf_garnish: true }, opts: { userId: 0, source: 'booking_page', customFillOnly: true } }]);
      expect(fieldsOf().q_garnish).toEqual({ entity: 'case', key: 'cf_garnish', label: 'Garnishment', outcome: OUTCOME[state] });
      expect(fieldsOf().q_emp).toEqual({ entity: 'contact', key: 'cf_employer', label: 'Employer', outcome: 'not_written', reason: 'matched_by_email' });
      expect(world.custom.case.NEWCASE1.cf_garnish).toBe(state === 'differs' ? false : true);
    });

    test('a view with contact fields only: nothing written, one review alert', async () => {
      WHO.email.arrange();
      const r = await post('contact-only', { ...PUBLIC, answers: { q_heard: 'Radio', q_emp: 'Acme' } });
      expect(r.status).toBe(200);
      expect(world.writes).toEqual([]);
      expect(alerts('booking_field_review')).toHaveLength(1);
      expect(alerts('booking_field_review')[0].message).toContain('case=none: ');
    });
  });

  test('a way of being identified the route does not know is not trusted either', async () => {
    const report = {};
    const intake = { v: 1, questions: [{ id: 'q_emp', label: 'Employer', type: 'short_text', answer: 'Acme', field: { entity: 'contact', key: 'cf_employer' } }] };
    for (const matchedBy of [null, undefined, 'cookie', ['token'], 'TOKEN']) {
      world = makeWorld();
      await bookUnderLock(world.db, CONTACT_ONLY, 1, START.slice(0, 10), START, 77, '', null, intake, { matchedBy, report });
      expect([matchedBy, world.writes, report.fieldOutcomes[0].outcome]).toEqual([matchedBy, [], 'not_written']);
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('the answer as the field\'s value', () => {
  test('yes / no as true / false, a choice as the option\'s stored value, text as typed — markup included, as text', async () => {
    const r = await post('bk-consult', { answers: { q_garnish: 'no', q_heard: 'Radio', q_emp: IMG } });
    expect(r.status).toBe(200);
    expect(world.custom).toEqual({ contact: { 77: { cf_source: 'radio', cf_employer: IMG } }, case: { NEWCASE1: { cf_garnish: false } } });
    expect(typeof world.custom.case.NEWCASE1.cf_garnish).toBe('boolean');
  });

  test('an optional question left blank writes nothing for its field and says nothing', async () => {
    const r = await post('bk-consult', { answers: { q_emp: 'Acme' } });
    expect(r.status).toBe(200);
    expect(world.writes.map((w) => [w.entity, w.fields])).toEqual([['contact', { cf_employer: 'Acme' }]]);   // no case call at all
    expect(fieldsOf().q_garnish).toEqual({ entity: 'case', key: 'cf_garnish', label: 'Garnishment', outcome: 'no_answer' });
    expect(fieldsOf().q_heard.outcome).toBe('no_answer');
    expect(fieldsOf().q_emp.outcome).toBe('filled');
    expect(alert).not.toHaveBeenCalled();
  });

  test('an answer the field\'s own rules refuse is not written; the others are; one review alert names it', async () => {
    world = makeWorld({ defs: DEFS().map((d) => (d.field_key === 'cf_employer' ? { ...d, validation: { max_len: 3 } } : d)) });
    const r = await post('bk-consult', { answers: ANSWERS });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect(world.writes.map((w) => [w.entity, w.fields])).toEqual([['contact', { cf_source: 'friend' }], ['case', { cf_garnish: true }]]);
    expect(fieldsOf().q_emp).toEqual({ entity: 'contact', key: 'cf_employer', label: 'Employer', outcome: 'not_written', reason: 'invalid' });
    expect(alerts('booking_field_review')).toHaveLength(1);
    expect(alerts('booking_field_review')[0].message).toContain('question 3 → Employer (contact field): not saved — the answer does not pass the field\'s rules');
    expect(alert).toHaveBeenCalledTimes(1);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('a stored mapping that has gone stale writes nothing, alerts, and the page still books', () => {
  const STALE = { outcome: 'not_written', reason: 'stale' };
  const cases = [
    ['the field was retired', (defs) => defs.map((d) => (d.field_key === 'cf_employer' ? { ...d, active: 0 } : d)), 'q_emp', 'Employer'],
    ['the field is gone from the registry', (defs) => defs.filter((d) => d.field_key !== 'cf_employer'), 'q_emp', null],
    ['the field changed type', (defs) => defs.map((d) => (d.field_key === 'cf_employer' ? { ...d, field_type: 'number' } : d)), 'q_emp', 'Employer'],
    ['the select lost an option the question offers', (defs) => defs.map((d) => (d.field_key === 'cf_source' ? { ...d, options: SOURCE_OPTIONS.filter((o) => o.value !== 'radio') } : d)), 'q_heard', 'Lead source'],
    ['the option was retired', (defs) => defs.map((d) => (d.field_key === 'cf_source' ? { ...d, options: SOURCE_OPTIONS.map((o) => (o.value === 'radio' ? { ...o, active: false } : o)) } : d)), 'q_heard', 'Lead source'],
  ];
  test.each(cases)('%s', async (_name, change, qid, label) => {
    world = makeWorld({ defs: change(DEFS()) });
    const r = await post('bk-consult', { answers: ANSWERS });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
    const f = fieldsOf()[qid];
    expect(f).toEqual({ entity: 'contact', key: f.key, label, ...STALE });
    expect(JSON.stringify(world.writes)).not.toContain(f.key);            // the stale field is in no writer call
    expect(world.custom.contact[77] && world.custom.contact[77][f.key]).toBe(undefined);
    // the healthy mappings of the same booking still fill
    expect(fieldsOf().q_garnish.outcome).toBe('filled');
    const stale = alerts('booking_view_field_stale');
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatchObject({ source: 'app', severity: 'error', group_key: 'booking_view_field:bk-consult',
      title: 'Booking view "bk-consult" saves an answer to a field that is no longer available' });
    expect(stale[0].message).toContain(`question ${qid === 'q_emp' ? 3 : 2} → ${f.key} (contact field)`);
    expect(alerts('booking_field_review')).toEqual([]);                   // a configuration fault, not an answer to review
  });

  test('stale is said whatever was answered — a blank answer included — so the first booking surfaces it', async () => {
    world = makeWorld({ defs: [] });
    const r = await post('bk-consult', { answers: {} });
    expect(r.status).toBe(200);
    expect(Object.values(fieldsOf()).map((f) => [f.outcome, f.reason, f.label])).toEqual([['not_written', 'stale', null], ['not_written', 'stale', null], ['not_written', 'stale', null]]);
    expect(world.writes).toEqual([]);
    expect(alerts('booking_view_field_stale')).toHaveLength(1);
    expect(alerts('booking_view_field_stale')[0].message).toContain('question 1 → cf_garnish (case field); question 2 → cf_source (contact field); question 3 → cf_employer (contact field)');
  });

  test('a case field on a booking that has no case (a row edited by hand) is stale, not a crash', async () => {
    VIEWS['bk-consult'] = { ...VIEW, create_case_type: null };
    const r = await post('bk-consult', { answers: ANSWERS });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect(fieldsOf().q_garnish).toEqual({ entity: 'case', key: 'cf_garnish', label: 'Garnishment', ...STALE });
    expect(caseService.updateCase).not.toHaveBeenCalled();
    expect(fieldsOf().q_emp.outcome).toBe('filled');
    expect(alerts('booking_view_field_stale')).toHaveLength(1);
  });

  test('a field that GAINED a default value after the view was saved is not stale: it still takes fill-empty', async () => {
    world = makeWorld({ defs: DEFS().map((d) => (d.field_key === 'cf_garnish' ? { ...d, default_value: false } : d)), cases: { NEWCASE1: { cf_garnish: false } } });
    const r = await post('bk-consult', { answers: ANSWERS });
    expect(r.status).toBe(200);
    expect(fieldsOf().q_garnish.outcome).toBe('differs');                 // the stamped default is a value on file
    expect(alerts('booking_view_field_stale')).toEqual([]);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('a failure never fails or rolls back the booking', () => {
  test('the contact writer throws: booked, the case field still filled, the snapshot says failed, an error alert', async () => {
    world = makeWorld({ fail: { contact: Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' }) } });
    const r = await post('bk-consult', { answers: ANSWERS });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
    expect(fieldsOf()).toEqual({
      q_garnish: { entity: 'case', key: 'cf_garnish', label: 'Garnishment', outcome: 'filled' },
      q_heard: { entity: 'contact', key: 'cf_source', label: 'Lead source', outcome: 'not_written', reason: 'failed' },
      q_emp: { entity: 'contact', key: 'cf_employer', label: 'Employer', outcome: 'not_written', reason: 'failed' },
    });
    expect(world.custom.case.NEWCASE1).toEqual({ cf_garnish: true });
    const failed = alerts('booking_field_write_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ source: 'app', severity: 'error', group_key: 'booking_field:bk-consult',
      title: 'Booking: an answer was not saved to its contact field (view bk-consult)',
      context: { view_id: 7, slug: 'bk-consult', contact_id: 77, case_id: 'NEWCASE1' } });
    expect(failed[0].message).toContain('Lock wait timeout exceeded');
    expect(failed[0].message).not.toMatch(/Acme|A friend/);
    expect(alerts('booking_field_review')).toEqual([]);
    // the answers themselves are safe: the snapshot holds them
    expect(created().intake.questions.map((q) => q.answer)).toEqual(['yes', 'A friend', 'Acme', null]);
  });

  test('the case writer throws: booked, the contact fields still filled', async () => {
    world = makeWorld({ fail: { case: new Error('case writer down') } });
    const r = await post('bk-consult', { answers: ANSWERS });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect(fieldsOf().q_garnish).toEqual({ entity: 'case', key: 'cf_garnish', label: 'Garnishment', outcome: 'not_written', reason: 'failed' });
    expect(fieldsOf().q_emp.outcome).toBe('filled');
    expect(alerts('booking_field_write_failed').map((a) => a.title)).toEqual(['Booking: an answer was not saved to its case field (view bk-consult)']);
  });

  test('the registry cannot be read: booked, every mapped answer marked failed, nothing written', async () => {
    world = makeWorld({ fail: { registry: true } });
    const r = await post('bk-consult', { answers: ANSWERS });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect(world.writes).toEqual([]);
    expect(Object.values(fieldsOf()).map((f) => [f.outcome, f.reason])).toEqual([['not_written', 'failed'], ['not_written', 'failed'], ['not_written', 'failed']]);
    expect(alerts('booking_field_write_failed')).toHaveLength(1);              // one alert for the booking, not one per question
    expect(alerts('booking_view_field_stale')).toEqual([]);               // a read that failed is not a verdict on the view
  });

  test('a writer that answers nonsense is a failure, never a claimed write', async () => {
    contactService.updateContact.mockImplementation(async () => ({ updated_fields: [] }));
    const r = await post('contact-only', { answers: { q_heard: 'Radio', q_emp: 'Acme' } });
    expect(r.status).toBe(200);
    expect(Object.values(fieldsOf()).map((f) => [f.outcome, f.reason])).toEqual([['not_written', 'failed'], ['not_written', 'failed']]);
    expect(alerts('booking_field_write_failed')).toHaveLength(1);
  });

  test('createAppt fails AFTER the fill: the visitor gets the ordinary error, the fields keep the answers, no review alert', async () => {
    world = makeWorld({ contacts: { 77: { cf_employer: 'Globex' } } });
    apptService.createAppt.mockImplementation(async () => { throw new Error('appts down'); });
    const r = await post('bk-consult', { answers: ANSWERS });
    expect([r.status, r.body]).toEqual([500, { status: 'error', message: 'Internal error' }]);
    expect(world.custom.case.NEWCASE1).toEqual({ cf_garnish: true });
    expect(alerts('booking_field_review')).toEqual([]);
    expect(r.text).not.toMatch(MAPPING_WORDS);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('where it runs', () => {
  test('under the provider lock: after the slot re-check and the case, before createAppt', async () => {
    const r = await post('bk-consult', { answers: ANSWERS });
    expect(r.status).toBe(200);
    const o = world.order;
    const at = (x) => o.indexOf(x);
    expect(at('lock')).toBeGreaterThanOrEqual(0);
    expect(o.slice(at('lock'))).toEqual(['lock', 'slots', 'case', 'defs:case', 'defs:contact', 'write:contact', 'write:case', 'createAppt', 'unlock']);
  });

  test('a slot that was taken writes nothing: no registry read, no writer, no case', async () => {
    getSlots.mockImplementation(async (_db, { providerIds }) => Object.fromEntries(providerIds.map((p) => [p, []])));
    const r = await post('bk-consult', { answers: ANSWERS });
    expect([r.status, r.body]).toEqual([409, { status: 'error', code: 'slot_taken' }]);
    expect(world.writes).toEqual([]);
    expect(world.order.filter((x) => /^defs:|^write:|^case$/.test(x))).toEqual([]);
    expect(r.text).not.toMatch(MAPPING_WORDS);
  });

  test('every refusal before the booking writes nothing', async () => {
    const refusals = [
      [{ answers: { q_garnish: 'maybe' } }, 400, 'invalid_answers'],
      [{ answers: ANSWERS, start: 'not a time' }, 400, 'invalid_start'],
      [{ answers: ANSWERS, sig: 'bad' }, 400, 'invalid_request'],
      [{ answers: ANSWERS, c: undefined, first: 'Pat' }, 400, 'missing_name'],
    ];
    for (const [extra, status, code] of refusals) {
      const r = await post('bk-consult', extra);
      expect([code, r.status, r.body.code]).toEqual([code, status, code]);
      expect(r.text).not.toMatch(MAPPING_WORDS);
    }
    const bot = await post('bk-consult', { answers: ANSWERS, website: 'http://spam.example' });
    expect(bot.status).toBe(200);
    expect(bot.text).not.toMatch(MAPPING_WORDS);
    expect(world.writes).toEqual([]);
    expect(apptService.createAppt).not.toHaveBeenCalled();
  });

  test('bookUnderLock still answers { apptId }; a report object is filled with the case and the outcomes', async () => {
    const intake = { v: 1, questions: [{ id: 'q_garnish', label: 'G?', type: 'yes_no', answer: 'yes', field: { entity: 'case', key: 'cf_garnish' } }] };
    await expect(bookUnderLock(world.db, VIEW, 1, START.slice(0, 10), START, 77, '', null, intake, { matchedBy: 'token' })).resolves.toEqual({ apptId: 9001 });
    world = makeWorld();
    const report = {};
    await expect(bookUnderLock(world.db, VIEW, 1, START.slice(0, 10), START, 77, '', null, intake, { matchedBy: 'token', report })).resolves.toEqual({ apptId: 9001 });
    expect(report).toEqual({ caseId: 'NEWCASE1', fieldOutcomes: [{ id: 'q_garnish', n: 1, entity: 'case', key: 'cf_garnish', label: 'Garnishment', outcome: 'filled', reason: null }] });
    expect(JSON.stringify(intake)).not.toContain('outcome');              // the caller's snapshot is not changed
    // and a caller that hands neither a snapshot nor options books as before
    world = makeWorld();
    await expect(bookUnderLock(world.db, VIEW, 1, START.slice(0, 10), START, 77, '', null)).resolves.toEqual({ apptId: 9001 });
    expect(created().intake).toBe(null);
    expect(world.writes).toEqual([]);
  });
});
