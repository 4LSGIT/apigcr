/**
 * Leads L2a — the public booking route and a view's intake questions
 * (routes/booking.js), run for real over a scripted pool. createAppt, the
 * availability engine and the contact resolver are mocks, so what is pinned
 * here is what the ROUTE does:
 *
 *   GET  /api/book/:slug/config   sends each question's id, label, type,
 *        required and options — and no other key of the stored question; a
 *        stored list that no longer passes asks nothing and alerts.
 *   POST /api/book/:slug          judges `answers` BEFORE the contact is looked
 *        up or made: every refusal is 400 with a code and nothing else, no
 *        contact read, no contact made, no appointment. TEXT first — an array
 *        is never an answer. The rate-limit / honeypot / too-fast drops still
 *        come first and still answer the fake success. Nothing a visitor typed
 *        is in any response. What was asked and answered goes to createAppt as
 *        `intake` — never into the note — and a visitor matched to a contact by
 *        EMAIL has the number they typed kept there (it is not the contact's).
 *
 * What createAppt does with `intake` (the column, the log lines, the hook):
 * tests/leadsL2a.appt.test.js; on the engine: tests/leadsL2a.mysql.test.js.
 *
 * Run:  npx jest tests/leadsL2a.booking.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'leads-l2a-test-signing-key'; // secret-scan: allow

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
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const { getSlots } = require('../services/availabilityService');
const apptService = require('../services/apptService');
const contactService = require('../services/contactService');
const { alert } = require('../lib/alerting');
const FIRM_TZ = require('../lib/firmTime').firmTz();
const booking = require('../routes/booking');
const { signTs } = booking._test;

const QUESTIONS = [
  { id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', required: true },
  { id: 'q_heard', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend', 'Radio'] },
  { id: 'q_emp', label: 'Employer', type: 'short_text', required: false },
  { id: 'q_more', label: 'Anything else?', type: 'long_text', required: false },
];
const VIEW = { id: 7, slug: 'bk-consult', active: 1, source_tag: null, provider_mode: 'fixed_one',
  provider_ids: '[1]', appt_type: 'Free Consult', type_key: 'iss', appt_length: 15, title: 'Book', subtitle: null,
  platform: 'telephone', granularity_min: 15, horizon_days: 30, min_notice_min: 0, buffer_min: 0, identity_mode: 'public',
  page_windows: null, collect_note: 1, confirm_template: null, confirm_sms: 0, confirm_email: 0,
  thankyou_html: '<p>Booked.</p>', redirect_url: null, brand_id: null, create_case_type: null, questions: QUESTIONS };
const PLAIN = { ...VIEW, id: 1, slug: 'plain', questions: null };

let VIEWS = {};
function makeDb() {
  const log = [];
  const unmatched = [];
  const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
  const conn = {
    query: async (sql) => {
      const f = flat(sql);
      if (/GET_LOCK/.test(f)) return [[{ lockAcquired: 1 }]];
      if (/RELEASE_LOCK/.test(f)) return [[{ released: 1 }]];
      unmatched.push(f); return [[]];
    },
    release: () => {}, destroy: () => {},
  };
  return {
    log, unmatched,
    query: async (sql, params = []) => {
      const f = flat(sql);
      if (/^SELECT \* FROM booking_views WHERE slug = \? AND active = 1/i.test(f)) { const v = VIEWS[params[0]]; return [v ? [JSON.parse(JSON.stringify(v))] : []]; }
      if (/^SELECT contact_id FROM contacts WHERE contact_token = \?/i.test(f)) { log.push('token'); return [[{ contact_id: 77 }]]; }
      if (/^SELECT user, weekday,/i.test(f)) return [[]];                    // config's availability read
      // leads L2b: after a booking, the contact's number is read to see whether texts are turned off (none here)
      if (/^SELECT contact_phone FROM contacts WHERE contact_id = \? LIMIT 1$/i.test(f)) return [[{ contact_phone: '' }]];
      unmatched.push(f); return [[]];
    },
    getConnection: async () => conn,
  };
}

const START = DateTime.now().setZone(FIRM_TZ).plus({ days: 1 }).toFormat('yyyy-MM-dd') + ' 10:00';
const TOKEN = 'tok_' + 'a'.repeat(20);
let server; let base; let db; let ipN = 0;
const ip = () => `10.12.${Math.floor(++ipN / 250)}.${ipN % 250}`;       // a fresh address per request: the limiter never fires unasked
async function post(slug, extra = {}, { headers = {}, raw = false } = {}) {
  const ts = Date.now() - 5000;
  const body = { start: START, website: '', ts, sig: signTs(ts), c: TOKEN, ...extra };
  const r = await fetch(`${base}/api/book/${slug}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip(), ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const text = await r.text();
  return raw ? { status: r.status, text } : { status: r.status, body: JSON.parse(text), text };
}
async function config(slug) {
  const r = await fetch(`${base}/api/book/${slug}/config`, { headers: { 'x-forwarded-for': ip() }, signal: AbortSignal.timeout(8000) });
  const text = await r.text();
  return { status: r.status, body: JSON.parse(text), text };
}
const lastCreate = () => apptService.createAppt.mock.calls[apptService.createAppt.mock.calls.length - 1][1];
const SUCCESS = { success: true, thankyou_html: '<p>Booked.</p>', redirect_url: null, calendar: expect.any(Object) };
const GOOD = { q_garnish: 'yes', q_heard: 'A friend', q_emp: 'Acme', q_more: 'Two lines\nof text' };
const nothingMade = () => {
  expect(apptService.createAppt).not.toHaveBeenCalled();
  expect(contactService.resolveContactsByValue).not.toHaveBeenCalled();
  expect(contactService.createContact).not.toHaveBeenCalled();
  expect(db.log).toEqual([]);                                             // not even the token's contact read
};

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(booking);
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { server.closeAllConnections(); server.close(done); });
beforeEach(() => {
  VIEWS = { 'bk-consult': VIEW, plain: PLAIN };
  db = makeDb();
  jest.clearAllMocks();
  getSlots.mockImplementation(async (_db, { providerIds }) => Object.fromEntries(providerIds.map((p) => [p, [START]])));
  apptService.createAppt.mockImplementation(async () => ({ appt_id: 9001 }));
  contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [] }));
  contactService.createContact.mockImplementation(async () => ({ contact_id: 501 }));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

// ═════════════════════════════════════════════════════════════════════════════
describe('GET /api/book/:slug/config — the questions the page is told', () => {
  test('each question\'s id, label, type, required and options, in the view\'s order', async () => {
    const r = await config('bk-consult');
    expect(r.status).toBe(200);
    expect(r.body.questions).toEqual(QUESTIONS);
    expect(r.body.questions.map((q) => Object.keys(q))).toEqual([
      ['id', 'label', 'type', 'required'], ['id', 'label', 'type', 'required', 'options'], ['id', 'label', 'type', 'required'], ['id', 'label', 'type', 'required'],
    ]);
  });

  test('a view that asks nothing sends an empty list', async () => {
    expect((await config('plain')).body.questions).toEqual([]);
  });

  test('questions stored as JSON text are the same list', async () => {
    VIEWS['bk-consult'] = { ...VIEW, questions: JSON.stringify(QUESTIONS) };
    expect((await config('bk-consult')).body.questions).toEqual(QUESTIONS);
  });

  test('a key a stored question carries beyond those five never reaches the page', async () => {
    VIEWS['bk-consult'] = { ...VIEW, questions: QUESTIONS.map((q) => ({ ...q, staff_key: 'case_secret_field', staff_note: 'internal only' })) };   // field_key is a known key since L2c: tests/leadsL2c.booking.test.js
    const r = await config('bk-consult');
    expect(r.body.questions).toEqual(QUESTIONS);
    expect(r.text).not.toMatch(/staff_key|case_secret_field|staff_note|internal only/);
  });

  test('a stored list that no longer passes: the page is served with no questions, and staff get one alert', async () => {
    VIEWS['bk-consult'] = { ...VIEW, questions: [QUESTIONS[0], { ...QUESTIONS[0] }] };          // the same id twice
    const r = await config('bk-consult');
    expect([r.status, r.body.questions, r.body.title]).toEqual([200, [], 'Book']);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toMatchObject({ kind: 'booking_view_questions_invalid', severity: 'error', group_key: 'booking_view_questions:bk-consult' });
    expect(alert.mock.calls[0][1].message).toContain('Question 2 repeats the id of an earlier question.');
  });

  test('a valid list raises no alert', async () => {
    await config('bk-consult'); await config('plain');
    expect(alert).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('POST /api/book/:slug — answers that pass', () => {
  test('the booking is made; createAppt is handed the snapshot of what was asked and answered', async () => {
    const r = await post('bk-consult', { answers: GOOD });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
    expect(lastCreate().intake).toEqual({
      v: 1, view_id: 7, view_slug: 'bk-consult',
      questions: [
        { ...QUESTIONS[0], answer: 'yes' }, { ...QUESTIONS[1], answer: 'A friend' },
        { ...QUESTIONS[2], answer: 'Acme' }, { ...QUESTIONS[3], answer: 'Two lines\nof text' },
      ],
    });
    expect(lastCreate()).toMatchObject({ contact_id: 77, appt_view_id: 7, source: 'client' });
    expect(db.unmatched).toEqual([]);
  });

  test('the answers are never put in the note: the note is the visitor\'s own, or empty', async () => {
    await post('bk-consult', { answers: GOOD });
    expect(lastCreate().note).toBe('');
    await post('bk-consult', { answers: GOOD, note: '  call after five  ' });
    expect(lastCreate().note).toBe('call after five');
  });

  test('what is stored is the answer as JUDGED, not as sent: trimmed, control characters out, a blank one null', async () => {
    const r = await post('bk-consult', { answers: { q_garnish: 'yes', q_heard: '', q_emp: '  Acme\u0007 Corp \n', q_more: '  a\r\nb\u0000  ' } });
    expect(r.status).toBe(200);
    expect(lastCreate().intake.questions.map((q) => q.answer)).toEqual(['yes', null, 'Acme  Corp', 'a\nb']);
  });

  test('only the required question answered: the others are null in the snapshot', async () => {
    const r = await post('bk-consult', { answers: { q_garnish: 'no' } });
    expect(r.status).toBe(200);
    expect(lastCreate().intake.questions.map((q) => q.answer)).toEqual(['no', null, null, null]);
  });

  test('nothing a visitor typed is in the response', async () => {
    const typed = { q_garnish: 'yes', q_emp: 'ZZ-EMPLOYER-ZZ', q_more: 'ZZ-MORE-ZZ' };
    const r = await post('bk-consult', { answers: typed, note: 'ZZ-NOTE-ZZ' });
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(['calendar', 'redirect_url', 'success', 'thankyou_html']);
    expect(r.text).not.toMatch(/ZZ-|garnish|Employer|q_emp|answers|intake/);
  });

  test('a view that asks nothing: no answers, {} and null all book, and no snapshot is handed over', async () => {
    for (const answers of [undefined, {}, null]) {
      apptService.createAppt.mockClear();
      const r = await post('plain', answers === undefined ? {} : { answers });
      expect([answers, r.status]).toEqual([answers, 200]);
      expect([answers, 'intake' in lastCreate(), lastCreate().intake]).toEqual([answers, true, null]);
    }
  });

  test('a stored list that no longer passes: the page books without asking, and answers to it are refused', async () => {
    VIEWS['bk-consult'] = { ...VIEW, questions: [{ id: 'BAD ID', label: 'x', type: 'yes_no' }] };
    const r = await post('bk-consult');
    expect([r.status, lastCreate().intake]).toEqual([200, null]);
    apptService.createAppt.mockClear();
    const refused = await post('bk-consult', { answers: { 'BAD ID': 'yes' } });
    expect([refused.status, refused.body]).toEqual([400, { status: 'error', code: 'invalid_answers' }]);
    expect(apptService.createAppt).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('POST /api/book/:slug — answers that are refused create nothing', () => {
  const INVALID = [
    ['an id the view does not ask', { ...GOOD, q_unknown: 'x' }],
    ['answers as a list', ['yes']],
    ['answers as text', 'yes'],
    ['answers as a number', 5],
    ['more keys than a view can ask', { a: '1', b: '2', c: '3', d: '4', e: '5', f: '6' }],
    ['a yes/no sent as a list', { ...GOOD, q_garnish: ['yes'] }],
    ['a yes/no sent as true', { ...GOOD, q_garnish: true }],
    ['a yes/no that is neither', { ...GOOD, q_garnish: 'maybe' }],
    ['a choice sent as a list', { ...GOOD, q_heard: ['A friend'] }],
    ['a choice not on the list', { ...GOOD, q_heard: 'Television' }],
    ['a choice in another letter case', { ...GOOD, q_heard: 'a friend' }],
    ['short text sent as a list', { ...GOOD, q_emp: ['Acme'] }],
    ['short text sent as a number', { ...GOOD, q_emp: 5 }],
    ['short text sent as an object', { ...GOOD, q_emp: { length: 1 } }],
    ['short text of 201 characters', { ...GOOD, q_emp: 'ZZ' + 'x'.repeat(199) }],
    ['long text sent as a list', { ...GOOD, q_more: ['a'] }],
    ['long text of 1001 characters', { ...GOOD, q_more: 'ZZ' + 'x'.repeat(999) }],
  ];
  test.each(INVALID)('%s: 400 invalid_answers, a code and nothing else', async (_name, answers) => {
    const r = await post('bk-consult', { answers });
    expect([r.status, r.body]).toEqual([400, { status: 'error', code: 'invalid_answers' }]);
    expect(r.text).not.toMatch(/ZZ|Acme|Television|maybe/);
    nothingMade();
  });

  const MISSING = [
    ['no answers at all', undefined],
    ['null', null],
    ['an empty object', {}],
    ['the required one left out', { q_heard: 'Radio', q_emp: 'Acme' }],
    ['the required one blank', { ...GOOD, q_garnish: '' }],
    ['the required one null', { ...GOOD, q_garnish: null }],
  ];
  test.each(MISSING)('a required question unanswered — %s: 400 missing_answer', async (_name, answers) => {
    const r = await post('bk-consult', answers === undefined ? {} : { answers });
    expect([r.status, r.body]).toEqual([400, { status: 'error', code: 'missing_answer' }]);
    nothingMade();
  });

  test('on the public path too: a refused answer makes no contact', async () => {
    const r = await post('bk-consult', { c: undefined, first: 'Pat', last: 'Visitor', phone: '313-555-0199', answers: { q_garnish: ['yes'] } });
    expect([r.status, r.body.code]).toEqual([400, 'invalid_answers']);
    nothingMade();
  });

  test('a view that asks nothing refuses answers it did not ask for', async () => {
    const r = await post('plain', { answers: { q_garnish: 'yes' } });
    expect([r.status, r.body]).toEqual([400, { status: 'error', code: 'invalid_answers' }]);
    nothingMade();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('POST /api/book/:slug — where the answers are judged', () => {
  const BAD = { q_garnish: ['yes'] };

  test('the honeypot still answers the fake success, bad answers or not, and creates nothing', async () => {
    const r = await post('bk-consult', { website: 'http://spam.example', answers: BAD });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    nothingMade();
  });

  test('a form sent too fast still answers the fake success', async () => {
    const ts = Date.now();
    const r = await post('bk-consult', { ts, sig: signTs(ts), answers: BAD });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    nothingMade();
  });

  test('the sixth POST from one address still answers the fake success', async () => {
    const one = { 'x-forwarded-for': '10.99.0.1' };
    for (let i = 0; i < 5; i++) expect((await post('bk-consult', { answers: BAD }, { headers: one })).status).toBe(400);
    const sixth = await post('bk-consult', { answers: BAD }, { headers: one });
    expect([sixth.status, sixth.body]).toEqual([200, SUCCESS]);
    nothingMade();
  });

  test('a bad signature and a bad start are answered as before, ahead of the answers', async () => {
    const sig = await post('bk-consult', { sig: 'f'.repeat(64), answers: BAD });
    expect([sig.status, sig.body.code]).toEqual([400, 'invalid_request']);
    const start = await post('bk-consult', { start: 'tomorrow', answers: BAD });
    expect([start.status, start.body.code]).toEqual([400, 'invalid_start']);
  });

  test('good answers with a bad identity: the identity\'s own refusal, nothing made', async () => {
    const r = await post('bk-consult', { c: undefined, first: 'Pat', last: '', phone: '313-555-0199', answers: GOOD });
    expect([r.status, r.body.code]).toEqual([400, 'missing_name']);
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(contactService.createContact).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('POST /api/book/:slug — the number a visitor typed', () => {
  const PUBLIC = { c: undefined, first: 'Pat', last: 'Visitor', phone: '(313) 555-0199', email: 'Pat@Example.test', answers: GOOD };
  const match = (id, by) => ({ contact_id: id, matched_by_phone: by === 'phone' ? { source: 'child_active' } : null, matched_by_email: by === 'email' ? { source: 'child_active' } : null });

  test('matched to an existing contact by EMAIL: the typed number is kept in the snapshot, and the contact is not touched', async () => {
    contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [match(55, 'email')] }));
    const r = await post('bk-consult', PUBLIC);
    expect(r.status).toBe(200);
    expect(lastCreate().contact_id).toBe(55);
    expect(lastCreate().intake.typed_phone).toBe('3135550199');
    expect(contactService.createContact).not.toHaveBeenCalled();
    expect(db.unmatched).toEqual([]);                                     // no statement of ours wrote to the contact
    expect(r.text).not.toMatch(/3135550199|555-0199/);
  });

  test('matched by PHONE (alone, or with the email too): the number is the contact\'s — nothing extra is kept', async () => {
    contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [match(55, 'phone')] }));
    await post('bk-consult', PUBLIC);
    expect([lastCreate().contact_id, 'typed_phone' in lastCreate().intake]).toEqual([55, false]);
    contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [match(60, 'email'), match(55, 'phone')] }));
    await post('bk-consult', PUBLIC);
    expect([lastCreate().contact_id, 'typed_phone' in lastCreate().intake]).toEqual([55, false]);
  });

  test('a new contact is made with the typed number: nothing extra is kept', async () => {
    await post('bk-consult', PUBLIC);
    expect(contactService.createContact).toHaveBeenCalledTimes(1);
    expect(contactService.createContact.mock.calls[0][1]).toMatchObject({ phone: '3135550199', email: 'pat@example.test' });
    expect([lastCreate().contact_id, 'typed_phone' in lastCreate().intake]).toEqual([501, false]);
  });

  test('a saved-details link (token): no number was typed, none is kept', async () => {
    await post('bk-consult', { answers: GOOD });
    expect([lastCreate().contact_id, 'typed_phone' in lastCreate().intake]).toEqual([77, false]);
  });

  test('a view that asks nothing keeps the typed number of an email match all the same', async () => {
    contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [match(55, 'email')] }));
    await post('plain', { ...PUBLIC, answers: undefined });
    expect(lastCreate().intake).toEqual({ v: 1, view_id: 1, view_slug: 'plain', questions: [], typed_phone: '3135550199' });
  });
});
