/**
 * Leads L2a — the intake questions of a booking view: the rule module
 * (lib/bookingQuestions.js) as tables, and the staff API that stores them
 * (routes/api.bookingViews.js validateView, POST and PATCH).
 *
 *   normalizeQuestions  what a view may store: null, or up to five questions
 *                       { id, label, type, required, options? }; refused with
 *                       the reason, never cut; unknown keys dropped
 *   forPage             what the public config sends: the named keys only
 *   readAnswers         a booking's `answers`, judged: TEXT first (an array is
 *                       never an answer), limits, unknown ids, choices, required
 *   snapshot / logFields / hookAnswers / answerText
 *                       what is stored, logged and handed to the hook
 *
 * The API runs for real on an in-memory table routed by SQL (the harness of
 * tests/leadsL1b.views.test.js). The json column on the engine:
 * tests/leadsL2a.mysql.test.js.
 *
 * Run:  npx jest tests/leadsL2a.questions.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());

const express = require('express');
const BQ = require('../lib/bookingQuestions');
const calendarTypeService = require('../services/calendarTypeService');
const SEED = require('./fixtures/calendar_item_types.seed.json');

const Q = (over = {}) => ({ id: 'q_one', label: 'Are your wages being garnished?', type: 'yes_no', required: true, ...over });
const CHOICE = (over = {}) => ({ id: 'q_how', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend', 'Radio'], ...over });
const FIVE = ['a', 'b', 'c', 'd', 'e'].map((x) => Q({ id: 'q_' + x, label: 'Question ' + x }));

// ═════════════════════════════════════════════════════════════════════════════
describe('normalizeQuestions — what a view may store', () => {
  test('nothing to ask: undefined, null, blank, "null" and an empty list are all NULL', () => {
    for (const v of [undefined, null, '', '   ', 'null', '[]', []]) {
      expect([v, BQ.normalizeQuestions(v)]).toEqual([v, { ok: true, value: null }]);
    }
  });

  test('a valid list is kept in order, each question reduced to its own keys', () => {
    const r = BQ.normalizeQuestions([
      Q({ label: '  Are your wages being garnished?  ', extra: 'dropped', staff_note: 'dropped_too' }),   // field_key is a known key since L2c: tests/leadsL2c.questions.test.js
      CHOICE({ options: [' Search ', 'A friend', 'Radio'] }),
      { id: 'q_note', label: 'Anything else?', type: 'long_text' },
      { id: 'q_emp', label: 'Employer', type: 'short_text', required: 1, options: ['ignored', 'for text'] },
    ]);
    expect(r).toEqual({ ok: true, value: [
      { id: 'q_one', label: 'Are your wages being garnished?', type: 'yes_no', required: true },
      { id: 'q_how', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend', 'Radio'] },
      { id: 'q_note', label: 'Anything else?', type: 'long_text', required: false },
      { id: 'q_emp', label: 'Employer', type: 'short_text', required: true },
    ] });
  });

  test('a JSON string (a row read as text) is the same list', () => {
    expect(BQ.normalizeQuestions(JSON.stringify([Q()]))).toEqual({ ok: true, value: [Q()] });
    expect(BQ.normalizeQuestions('{not json')).toEqual({ ok: false, reason: 'Questions are not valid JSON.' });
  });

  test('five are allowed, six are refused', () => {
    expect(BQ.normalizeQuestions(FIVE).value).toHaveLength(5);
    expect(BQ.normalizeQuestions([...FIVE, Q({ id: 'q_f' })])).toEqual({ ok: false, reason: 'A booking view may ask at most 5 questions.' });
  });

  test('every refusal, with its reason', () => {
    const table = [
      [{ a: 1 }, 'Questions must be a list.'],
      [7, 'Questions must be a list.'],
      [[null], 'Question 1 is not a question.'],
      [[['x']], 'Question 1 is not a question.'],
      [['text'], 'Question 1 is not a question.'],
      [[Q({ id: undefined })], 'Question 1 has no usable id (lower-case letters, digits and _, at most 24).'],
      [[Q({ id: 5 })], 'Question 1 has no usable id (lower-case letters, digits and _, at most 24).'],
      [[Q({ id: ['q_one'] })], 'Question 1 has no usable id (lower-case letters, digits and _, at most 24).'],
      [[Q({ id: 'Q One' })], 'Question 1 has no usable id (lower-case letters, digits and _, at most 24).'],
      [[Q({ id: 'q'.repeat(25) })], 'Question 1 has no usable id (lower-case letters, digits and _, at most 24).'],
      [[Q({ id: '' })], 'Question 1 has no usable id (lower-case letters, digits and _, at most 24).'],
      [[Q(), Q()], 'Question 2 repeats the id of an earlier question.'],
      [[Q({ label: undefined })], 'Question 1 needs its wording.'],
      [[Q({ label: ['Are you?'] })], 'Question 1 needs its wording.'],
      [[Q({ label: '   ' })], 'Question 1 needs its wording.'],
      [[Q({ label: 'x'.repeat(201) })], 'Question 1: the wording is longer than 200 characters.'],
      [[Q({ type: 'number' })], 'Question 1: the type must be one of short_text, long_text, yes_no, choice.'],
      [[Q({ type: ['yes_no'] })], 'Question 1: the type must be one of short_text, long_text, yes_no, choice.'],
      [[Q({ type: undefined })], 'Question 1: the type must be one of short_text, long_text, yes_no, choice.'],
      [[Q({ required: 'yes' })], 'Question 1: "required" must be yes or no.'],
      [[Q({ required: [true] })], 'Question 1: "required" must be yes or no.'],
      [[Q(), CHOICE({ options: undefined })], 'Question 2: a choice needs its list of options.'],
      [[CHOICE({ options: 'Search' })], 'Question 1: a choice needs its list of options.'],
      [[CHOICE({ options: ['Only one'] })], 'Question 1: a choice needs 2 to 12 options.'],
      [[CHOICE({ options: Array.from({ length: 13 }, (_, i) => 'o' + i) })], 'Question 1: a choice needs 2 to 12 options.'],
      [[CHOICE({ options: ['Search', 5] })], 'Question 1: every option must be text.'],
      [[CHOICE({ options: ['Search', ['A friend']] })], 'Question 1: every option must be text.'],
      [[CHOICE({ options: ['Search', '  '] })], 'Question 1: an option is blank.'],
      [[CHOICE({ options: ['Search', 'x'.repeat(81)] })], 'Question 1: an option is longer than 80 characters.'],
      [[CHOICE({ options: ['Search', ' Search '] })], 'Question 1: the option "Search" is listed twice.'],
    ];
    for (const [given, reason] of table) {
      expect([JSON.stringify(given).slice(0, 80), BQ.normalizeQuestions(given)]).toEqual([JSON.stringify(given).slice(0, 80), { ok: false, reason }]);
    }
  });

  test('the limits themselves are allowed: a 200-character wording, 24-character id, 12 options of 80', () => {
    const r = BQ.normalizeQuestions([CHOICE({ id: 'q'.repeat(24), label: 'x'.repeat(200), options: Array.from({ length: 12 }, (_, i) => String(i).padStart(2, '0') + 'y'.repeat(78)) })]);
    expect(r.ok).toBe(true);
    expect([r.value[0].label.length, r.value[0].options.length, r.value[0].options[0].length]).toEqual([200, 12, 80]);
  });

  test('a wording or an option is one line: control characters and new lines become a space', () => {
    const r = BQ.normalizeQuestions([CHOICE({ label: 'How did\nyou hear\u0000?', options: ['A\tfriend', 'Radio'] })]);
    expect([r.value[0].label, r.value[0].options]).toEqual(['How did you hear ?', ['A friend', 'Radio']]);
  });

  test('markup in a wording is kept as the text it is — it is shown as text everywhere', () => {
    const r = BQ.normalizeQuestions([Q({ label: '<b>Owe</b> > $10k?' })]);
    expect(r.value[0].label).toBe('<b>Owe</b> > $10k?');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('forPage — what the public config sends', () => {
  test('always a list; null and anything that is not one give []', () => {
    for (const v of [null, undefined, 'x', {}]) expect(BQ.forPage(v)).toEqual([]);
  });

  test('the named keys and no other, whatever the stored question holds', () => {
    const stored = [{ ...Q(), field_key: 'garnish', internal: 'x' }, { ...CHOICE(), field_key: 'referral' }];
    const out = BQ.forPage(stored);
    expect(out).toEqual([
      { id: 'q_one', label: 'Are your wages being garnished?', type: 'yes_no', required: true },
      { id: 'q_how', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend', 'Radio'] },
    ]);
    expect(out.map((q) => Object.keys(q))).toEqual([['id', 'label', 'type', 'required'], ['id', 'label', 'type', 'required', 'options']]);
    out[1].options.push('changed');
    expect(stored[1].options).toEqual(['Search', 'A friend', 'Radio']);          // a copy, not the view's own list
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('readAnswers — a booking\'s answers', () => {
  const VIEW = [
    Q(),                                                              // yes_no, required
    CHOICE(),                                                         // choice, optional
    { id: 'q_emp', label: 'Employer', type: 'short_text', required: false },
    { id: 'q_note', label: 'Anything else?', type: 'long_text', required: false },
  ];
  const GOOD = { q_one: 'yes', q_how: 'A friend', q_emp: '  Acme  ', q_note: 'line one\r\nline two' };

  test('good answers come back cleaned, one entry per question, in the view\'s order', () => {
    const r = BQ.readAnswers(VIEW, GOOD);
    expect(r).toEqual({ ok: true, answers: { q_one: 'yes', q_how: 'A friend', q_emp: 'Acme', q_note: 'line one\nline two' } });
    expect(Object.keys(r.answers)).toEqual(['q_one', 'q_how', 'q_emp', 'q_note']);
  });

  test('a question left out, null or blank answers null when it is not required', () => {
    expect(BQ.readAnswers(VIEW, { q_one: 'no' })).toEqual({ ok: true, answers: { q_one: 'no', q_how: null, q_emp: null, q_note: null } });
    expect(BQ.readAnswers(VIEW, { q_one: 'no', q_how: '', q_emp: '   ', q_note: null }).answers).toEqual({ q_one: 'no', q_how: null, q_emp: null, q_note: null });
  });

  test('a required question left out, null, blank or white space only: missing_answer', () => {
    const req = [{ id: 'q_emp', label: 'Employer', type: 'short_text', required: true }, Q(), CHOICE({ required: true })];
    const full = { q_emp: 'Acme', q_one: 'yes', q_how: 'Radio' };
    expect(BQ.readAnswers(req, full).ok).toBe(true);
    for (const id of ['q_emp', 'q_one', 'q_how']) {
      for (const blank of [undefined, null, '', ...(id === 'q_emp' ? ['   ', '\n\t'] : [])]) {
        const body = { ...full, [id]: blank };
        if (blank === undefined) delete body[id];
        expect([id, blank, BQ.readAnswers(req, body)]).toEqual([id, blank, { ok: false, code: 'missing_answer' }]);
      }
    }
  });

  test('a view with no questions: no answers, an empty object and null all pass with nothing', () => {
    for (const none of [null, undefined, []]) {
      for (const raw of [undefined, null, {}]) expect(BQ.readAnswers(none, raw)).toEqual({ ok: true, answers: {} });
    }
  });

  test('TEXT first: a value that is not a string is refused, whatever it would read as', () => {
    for (const [id, v] of [
      ['q_one', ['yes']], ['q_one', true], ['q_one', 1], ['q_one', { toString: 'yes' }],
      ['q_how', ['A friend']], ['q_how', 0], ['q_how', { 0: 'A friend' }],
      ['q_emp', ['Acme']], ['q_emp', 5], ['q_emp', false], ['q_emp', {}],
      ['q_note', ['a', 'b']], ['q_note', 0],
    ]) {
      expect([id, JSON.stringify(v), BQ.readAnswers(VIEW, { ...GOOD, [id]: v })]).toEqual([id, JSON.stringify(v), { ok: false, code: 'invalid_answers' }]);
    }
  });

  test('answers that are not an object, or carry more keys than a view can ask', () => {
    for (const raw of ['yes', 5, true, ['yes'], [{ q_one: 'yes' }]]) {
      expect([JSON.stringify(raw), BQ.readAnswers(VIEW, raw)]).toEqual([JSON.stringify(raw), { ok: false, code: 'invalid_answers' }]);
    }
    const six = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((x) => ['q_' + x, 'yes']));
    expect(BQ.readAnswers(FIVE, six)).toEqual({ ok: false, code: 'invalid_answers' });
  });

  test('an id the view does not ask is refused — also on a view that asks nothing, also "__proto__"', () => {
    expect(BQ.readAnswers(VIEW, { ...GOOD, q_other: 'x' })).toEqual({ ok: false, code: 'invalid_answers' });
    expect(BQ.readAnswers(null, { q_one: 'yes' })).toEqual({ ok: false, code: 'invalid_answers' });
    expect(BQ.readAnswers(VIEW, JSON.parse('{"q_one":"yes","__proto__":"x"}'))).toEqual({ ok: false, code: 'invalid_answers' });
    expect(BQ.readAnswers(VIEW, { q_one: 'yes', constructor: 'x' })).toEqual({ ok: false, code: 'invalid_answers' });
  });

  test('a question named like an Object member is read from the body, never from the prototype', () => {
    const odd = [{ id: 'constructor', label: 'Odd', type: 'short_text', required: true }];
    expect(BQ.readAnswers(odd, {})).toEqual({ ok: false, code: 'missing_answer' });
    expect(BQ.readAnswers(odd, { constructor: 'x' })).toEqual({ ok: true, answers: { constructor: 'x' } });
  });

  test('length: 200 and 1000 characters pass, one more is refused — never cut', () => {
    expect(BQ.readAnswers(VIEW, { ...GOOD, q_emp: 'x'.repeat(200) }).answers.q_emp).toHaveLength(200);
    expect(BQ.readAnswers(VIEW, { ...GOOD, q_emp: 'x'.repeat(201) })).toEqual({ ok: false, code: 'invalid_answers' });
    expect(BQ.readAnswers(VIEW, { ...GOOD, q_note: 'x'.repeat(1000) }).answers.q_note).toHaveLength(1000);
    expect(BQ.readAnswers(VIEW, { ...GOOD, q_note: 'x'.repeat(1001) })).toEqual({ ok: false, code: 'invalid_answers' });
    expect(BQ.readAnswers(VIEW, { ...GOOD, q_emp: ' '.repeat(201) })).toEqual({ ok: false, code: 'invalid_answers' });   // judged as sent
  });

  test('yes/no is "yes" or "no" exactly; a choice is one of the view\'s options exactly', () => {
    for (const v of ['Yes', 'YES', 'true', 'y', ' yes', 'maybe']) expect([v, BQ.readAnswers(VIEW, { ...GOOD, q_one: v }).ok]).toEqual([v, false]);
    for (const v of ['a friend', 'A friend ', 'Other', 'Search,Radio']) expect([v, BQ.readAnswers(VIEW, { ...GOOD, q_how: v }).ok]).toEqual([v, false]);
    for (const v of ['Search', 'A friend', 'Radio']) expect([v, BQ.readAnswers(VIEW, { ...GOOD, q_how: v }).answers.q_how]).toEqual([v, v]);
  });

  test('short text is one line; long text keeps its lines and tabs and loses other control characters', () => {
    const r = BQ.readAnswers(VIEW, { ...GOOD, q_emp: 'Acme\nCorp\u0000 Ltd', q_note: 'a\tb\rc\u0007d\u007fe' });
    expect([r.answers.q_emp, r.answers.q_note]).toEqual(['Acme Corp  Ltd', 'a\tb\nc d e']);
  });

  test('markup is an answer like any other: kept as the text it is', () => {
    const evil = '<img src=x onerror=alert(1)>"><script>alert(2)</script>';
    expect(BQ.readAnswers(VIEW, { ...GOOD, q_emp: evil }).answers.q_emp).toBe(evil);
  });

  test('a worst case is quick: a megabyte in one value is refused on its length, before any pattern runs', () => {
    const t = Date.now();
    expect(BQ.readAnswers(VIEW, { ...GOOD, q_note: '\u0000 '.repeat(500000) }).ok).toBe(false);
    expect(BQ.readAnswers(VIEW, { ...GOOD, q_note: '\u0000 '.repeat(500) }).ok).toBe(true);   // 1000 characters of the pattern's worst input
    expect(Date.now() - t).toBeLessThan(200);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('snapshot, logFields, hookAnswers — what is kept', () => {
  const VIEW = { id: 7, slug: 'bk-consult' };
  const ASKED = [Q(), CHOICE(), { id: 'q_note', label: 'Anything else?', type: 'long_text', required: false }];
  const ANSWERS = { q_one: 'no', q_how: 'Radio', q_note: null };

  test('the snapshot: every question as shown, with its answer', () => {
    expect(BQ.snapshot(VIEW, ASKED, ANSWERS)).toEqual({
      v: 1, view_id: 7, view_slug: 'bk-consult',
      questions: [
        { id: 'q_one', label: 'Are your wages being garnished?', type: 'yes_no', required: true, answer: 'no' },
        { id: 'q_how', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend', 'Radio'], answer: 'Radio' },
        { id: 'q_note', label: 'Anything else?', type: 'long_text', required: false, answer: null },
      ],
    });
  });

  test('nothing to record — no questions and no typed number — is no snapshot at all', () => {
    for (const none of [null, undefined, [], 'x']) {
      expect([String(none), BQ.snapshot(VIEW, none, {})]).toEqual([String(none), null]);
      expect(BQ.snapshot(VIEW, none, { q_a: 'x' }, { typedPhone: null })).toBeNull();
      expect(BQ.snapshot(VIEW, none, {}, { typedPhone: '' })).toBeNull();
    }
  });

  test('a view that asks something gives a snapshot even when every answer is blank', () => {
    const asked = [{ id: 'q_a', label: 'A', type: 'short_text', required: false }];
    expect(BQ.snapshot(VIEW, asked, {})).toEqual({ v: 1, view_id: 7, view_slug: 'bk-consult', questions: [{ ...asked[0], answer: null }] });
  });

  test('no questions, but a typed number to keep: a snapshot with the number and an empty list', () => {
    expect(BQ.snapshot(VIEW, null, {}, { typedPhone: '3135550199' })).toEqual({ v: 1, view_id: 7, view_slug: 'bk-consult', questions: [], typed_phone: '3135550199' });
  });

  test('an answer in the snapshot is text or null, whatever it is handed', () => {
    const asked = [{ id: 'q_a', label: 'A', type: 'short_text', required: false }];
    for (const v of [['x'], 5, { a: 1 }, true, undefined, null]) {
      expect([String(v), BQ.snapshot(VIEW, asked, { q_a: v }).questions[0].answer]).toEqual([String(v), null]);
    }
    expect(BQ.snapshot(VIEW, asked, null).questions[0].answer).toBeNull();
  });

  test('typed_phone is there only when a number was handed over', () => {
    const asked = [{ id: 'q_a', label: 'A', type: 'short_text', required: false }];
    expect(BQ.snapshot(VIEW, asked, {}, { typedPhone: '3135550199' }).typed_phone).toBe('3135550199');
    for (const none of [null, undefined, '', 3135550199, ['3135550199']]) {
      expect([none, 'typed_phone' in BQ.snapshot(VIEW, asked, {}, { typedPhone: none })]).toEqual([none, false]);
      expect([none, BQ.snapshot(VIEW, null, {}, { typedPhone: none })]).toEqual([none, null]);
    }
  });

  test('the snapshot is a copy: editing the view\'s options afterwards does not change it', () => {
    const asked = [CHOICE()];
    const snap = BQ.snapshot(VIEW, asked, { q_how: 'Radio' });
    asked[0].options.push('Later');
    expect(snap.questions[0].options).toEqual(['Search', 'A friend', 'Radio']);
  });

  test('answerText: Yes / No, the text itself, and "(no answer)"', () => {
    expect(BQ.answerText({ type: 'yes_no', answer: 'yes' })).toBe('Yes');
    expect(BQ.answerText({ type: 'yes_no', answer: 'no' })).toBe('No');
    expect(BQ.answerText({ type: 'short_text', answer: 'yes' })).toBe('yes');
    for (const none of [null, undefined, '', 5, ['x']]) expect([none, BQ.answerText({ type: 'short_text', answer: none })]).toEqual([none, '(no answer)']);
    expect(BQ.answerText(null)).toBe('(no answer)');
  });

  test('logFields: one numbered line per question, and the typed number in words', () => {
    const snap = BQ.snapshot(VIEW, ASKED, ANSWERS, { typedPhone: '3135550199' });
    expect(BQ.logFields(snap)).toEqual({
      'Intake 1: Are your wages being garnished?': 'No',
      'Intake 2: How did you hear about us?': 'Radio',
      'Intake 3: Anything else?': '(no answer)',
      'Phone typed': '(313) 555-0199 — differs from the number on file; the contact\'s number was not changed',
    });
    expect(Object.keys(BQ.logFields(snap))).toEqual(['Intake 1: Are your wages being garnished?', 'Intake 2: How did you hear about us?', 'Intake 3: Anything else?', 'Phone typed']);
  });

  test('logFields: two questions with one wording, and one worded like a line the entry already has, stay apart', () => {
    const asked = [Q({ id: 'a', label: 'Note' }), Q({ id: 'b', label: 'Note' }), Q({ id: 'c', label: 'note' })];
    const lines = BQ.logFields(BQ.snapshot(VIEW, asked, { a: 'yes', b: 'no', c: 'yes' }));
    expect(lines).toEqual({ 'Intake 1: Note': 'Yes', 'Intake 2: Note': 'No', 'Intake 3: note': 'Yes' });
    expect(new Set(Object.keys(lines).map((k) => k.toLowerCase())).size).toBe(3);   // the log table folds keys by letter case
    expect(Object.keys(lines).map((k) => k.toLowerCase())).not.toContain('note');
  });

  test('logFields: nothing asked and no number → no line; anything that is not a snapshot → no line', () => {
    expect(BQ.logFields(BQ.snapshot(VIEW, null, {}))).toEqual({});
    expect(BQ.logFields({ v: 1, questions: [] })).toEqual({});
    for (const junk of [null, undefined, 'x', 5, ['x'], { questions: 'x' }, { questions: [null, 'x', 5] }]) expect([junk, BQ.logFields(junk)]).toEqual([junk, {}]);
  });

  test('hookAnswers: id, label, type and answer per question; null when nothing was asked', () => {
    expect(BQ.hookAnswers(BQ.snapshot(VIEW, ASKED, ANSWERS, { typedPhone: '3135550199' }))).toEqual([
      { id: 'q_one', label: 'Are your wages being garnished?', type: 'yes_no', answer: 'no' },
      { id: 'q_how', label: 'How did you hear about us?', type: 'choice', answer: 'Radio' },
      { id: 'q_note', label: 'Anything else?', type: 'long_text', answer: null },
    ]);
    for (const none of [BQ.snapshot(VIEW, null, {}, { typedPhone: '3135550199' }), { v: 1, questions: [] }, null, 'x', { questions: 'x' }]) expect(BQ.hookAnswers(none)).toBeNull();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// The staff API
// ═════════════════════════════════════════════════════════════════════════════

function makeDb(seedViews = []) {
  const rows = new Map(seedViews.map((v) => [Number(v.id), { ...v }]));
  const unmatched = [];
  const writes = [];
  let nextId = 100;
  const query = async (sql, params = []) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT user FROM users/i.test(flat)) return [(Array.isArray(params[0]) ? params[0] : []).map((u) => ({ user: u }))];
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
  brand_id: null, create_case_type: null, share_image_url: null, questions: null };
const created = (db, r) => db.rows.get(r.body.id);

describe('questions on POST /api/booking-views', () => {
  test('absent, null and an empty list store NULL — a view asks nothing unless it says so', async () => {
    for (const v of [undefined, null, []]) {
      const db = use();
      const r = await call('POST', '/api/booking-views', { ...NEW, questions: v });
      expect([v, r.status]).toEqual([v, 200]);
      expect([v, created(db, r).questions]).toEqual([v, null]);
      expect(db.writes[0]).toContain('questions');
    }
  });

  test('a valid list is bound as JSON TEXT of the normalized questions (a json column takes text)', async () => {
    const db = use();
    const r = await call('POST', '/api/booking-views', { ...NEW, questions: [Q({ label: ' Garnished? ', junk: 1 }), CHOICE()] });
    expect(r.status).toBe(200);
    const stored = created(db, r).questions;
    expect(typeof stored).toBe('string');
    expect(JSON.parse(stored)).toEqual([
      { id: 'q_one', label: 'Garnished?', type: 'yes_no', required: true },
      { id: 'q_how', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend', 'Radio'] },
    ]);
    expect(db.unmatched).toEqual([]);
  });

  test('a list that does not pass is a 400 with the module\'s reason, and nothing is written', async () => {
    for (const [given, reason] of [
      [[...FIVE, Q({ id: 'q_f' })], 'A booking view may ask at most 5 questions.'],
      [[Q(), Q()], 'Question 2 repeats the id of an earlier question.'],
      [[CHOICE({ options: ['One'] })], 'Question 1: a choice needs 2 to 12 options.'],
      [[Q({ label: 'x'.repeat(201) })], 'Question 1: the wording is longer than 200 characters.'],
      ['not json', 'Questions are not valid JSON.'],
      [{ id: 'q_one' }, 'Questions must be a list.'],
    ]) {
      const db = use();
      const r = await call('POST', '/api/booking-views', { ...NEW, questions: given });
      expect([reason, r.status, r.body]).toEqual([reason, 400, { status: 'error', message: reason }]);
      expect([reason, db.writes]).toEqual([reason, []]);
    }
  });
});

describe('questions on PATCH /api/booking-views/:id', () => {
  const ASKED = [Q(), CHOICE()];

  test('a patch that does not name them keeps the stored questions, written back as they were', async () => {
    for (const held of [JSON.stringify(ASKED), ASKED]) {                 // read as text, or parsed by the driver
      const db = use([{ ...STORED, questions: held }]);
      const r = await call('PATCH', '/api/booking-views/7', { title: 'Free Consultation' });
      expect(r.status).toBe(200);
      expect(JSON.parse(db.rows.get(7).questions)).toEqual(ASKED);
      expect(db.rows.get(7).title).toBe('Free Consultation');
    }
  });

  test('null and [] clear them; a new list replaces them', async () => {
    for (const none of [null, []]) {
      const db = use([{ ...STORED, questions: JSON.stringify(ASKED) }]);
      expect((await call('PATCH', '/api/booking-views/7', { questions: none })).status).toBe(200);
      expect(db.rows.get(7).questions).toBeNull();
    }
    const db = use([{ ...STORED, questions: JSON.stringify(ASKED) }]);
    expect((await call('PATCH', '/api/booking-views/7', { questions: [ASKED[1]] })).status).toBe(200);
    expect(JSON.parse(db.rows.get(7).questions)).toEqual([ASKED[1]]);
  });

  test('a list that does not pass is a 400 and the row is untouched', async () => {
    const db = use([{ ...STORED, questions: JSON.stringify(ASKED) }]);
    const r = await call('PATCH', '/api/booking-views/7', { questions: [Q({ type: 'number' })] });
    expect([r.status, r.body.message]).toEqual([400, 'Question 1: the type must be one of short_text, long_text, yes_no, choice.']);
    expect([db.writes, db.rows.get(7).questions]).toEqual([[], JSON.stringify(ASKED)]);
  });

  test('a row from before the column (no such key) saves with NULL', async () => {
    const bare = { ...STORED }; delete bare.questions;
    const db = use([bare]);
    expect((await call('PATCH', '/api/booking-views/7', { title: 'T' })).status).toBe(200);
    expect(db.rows.get(7).questions).toBeNull();
  });
});

describe('GET /api/booking-views/:id', () => {
  test('questions read as text come back parsed; text that is not JSON comes back null', async () => {
    use([{ ...STORED, questions: JSON.stringify([Q()]) }]);
    expect((await call('GET', '/api/booking-views/7')).body.view.questions).toEqual([Q()]);
    use([{ ...STORED, questions: '{broken' }]);
    expect((await call('GET', '/api/booking-views/7')).body.view.questions).toBeNull();
  });
});
