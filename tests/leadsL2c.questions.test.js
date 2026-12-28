/**
 * Leads L2c — an intake question's answer that is also saved to a custom field:
 * the rules, with no database and no request.
 *
 *   lib/bookingQuestions.js          the SHAPE of a mapping on a stored
 *                                    question (field_entity + field_key), that
 *                                    forPage never sends it and readAnswers
 *                                    never reads one, the snapshot's `field`,
 *                                    withFieldOutcomes, the words staff read
 *   services/bookingFieldService.js  FIT — which question type fits which
 *                                    field type, in BOTH directions over every
 *                                    pair — optionFor, valueFor, checkMappings
 *                                    (the registry is a list handed in), review
 *
 * What a booking does with it: tests/leadsL2c.booking.test.js. The engine and
 * the real writers: tests/leadsL2c.mysql.test.js.
 *
 * Run:  npx jest tests/leadsL2c.questions.test.js
 */
'use strict';

jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const BQ = require('../lib/bookingQuestions');
const BF = require('../services/bookingFieldService');
const fieldDefs = require('../services/fieldDefService');
const { alert } = require('../lib/alerting');

const IMG = '<img src=x onerror=window.__pwned=1>';
const Q = (extra = {}) => ({ id: 'q_one', label: 'Are your wages being garnished?', type: 'yes_no', required: true, ...extra });
const CHOICE = (extra = {}) => ({ id: 'q_how', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend', 'Radio'], ...extra });
const TEXT = (extra = {}) => ({ id: 'q_emp', label: 'Employer', type: 'short_text', required: false, ...extra });
const LONG = (extra = {}) => ({ id: 'q_more', label: 'Anything else?', type: 'long_text', required: false, ...extra });

const DEF = (extra = {}) => ({ id: 1, entity: 'case', field_key: 'cf_garnish', label: 'Garnishment', field_type: 'boolean', options: null, validation: null, default_value: null, active: 1, ...extra });
const SELECT = (extra = {}) => DEF({ id: 2, entity: 'contact', field_key: 'cf_source', label: 'Lead source', field_type: 'select',
  options: [{ value: 'search', label: 'Search', active: true }, { value: 'friend', label: 'A friend', active: true }, { value: 'radio', label: 'Radio', active: true }, { value: 'tv', label: 'Television', active: false }], ...extra });
const TEXTDEF = (extra = {}) => DEF({ id: 3, entity: 'contact', field_key: 'cf_employer', label: 'Employer', field_type: 'text', ...extra });

// ═════════════════════════════════════════════════════════════════════════════
describe('normalizeQuestions — the mapping on a stored question', () => {
  test('field_entity + field_key are kept, last, on the question that names them; a question without stays as it was', () => {
    const r = BQ.normalizeQuestions([
      Q({ field_entity: 'case', field_key: 'cf_garnish' }),
      CHOICE({ field_entity: 'contact', field_key: 'cf_source' }),
      TEXT(),
    ]);
    expect(r).toEqual({ ok: true, value: [
      { id: 'q_one', label: 'Are your wages being garnished?', type: 'yes_no', required: true, field_entity: 'case', field_key: 'cf_garnish' },
      { id: 'q_how', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend', 'Radio'], field_entity: 'contact', field_key: 'cf_source' },
      { id: 'q_emp', label: 'Employer', type: 'short_text', required: false },
    ] });
    expect(Object.keys(r.value[2])).toEqual(['id', 'label', 'type', 'required']);
  });

  test('no mapping: both keys absent, null or blank store neither key', () => {
    for (const none of [{}, { field_entity: null, field_key: null }, { field_entity: '', field_key: '' }, { field_entity: undefined, field_key: null }]) {
      const r = BQ.normalizeQuestions([Q(none)]);
      expect([JSON.stringify(none), r.ok, Object.keys(r.value[0])]).toEqual([JSON.stringify(none), true, ['id', 'label', 'type', 'required']]);
    }
  });

  const NOT_A_FIELD = 'Question 1: the field its answer is saved to is not a custom field of a contact or a case.';
  test.each([
    ['one key without the other (key only)', { field_key: 'cf_garnish' }],
    ['one key without the other (entity only)', { field_entity: 'case' }],
    ['an entity that is not contact or case', { field_entity: 'appt', field_key: 'cf_garnish' }],
    ['an entity in another letter case', { field_entity: 'Case', field_key: 'cf_garnish' }],
    ['a real column, not a custom field', { field_entity: 'case', field_key: 'case_garnish' }],
    ['a key in upper case', { field_entity: 'case', field_key: 'CF_GARNISH' }],
    ['a key with a path in it', { field_entity: 'case', field_key: 'cf_a.b' }],
    ['a key that carries SQL', { field_entity: 'case', field_key: "cf_a') OR 1=1 -- " }],
    ['an entity that is a list', { field_entity: ['case'], field_key: 'cf_garnish' }],
    ['a key that is a list', { field_entity: 'case', field_key: ['cf_garnish'] }],
    ['a key that is a number', { field_entity: 'case', field_key: 7 }],
    ['a key that is an object', { field_entity: 'case', field_key: { toString: () => 'cf_garnish' } }],
  ])('refused, with the reason: %s', (_name, extra) => {
    expect(BQ.normalizeQuestions([Q(extra)])).toEqual({ ok: false, reason: NOT_A_FIELD });
  });

  test('the key shape is field_defs\' own', () => {
    expect(BQ.FIELD_KEY_RE.source).toBe(fieldDefs.KEY_RE.source);
    expect(BQ.FIELD_KEY_RE.flags).toBe(fieldDefs.KEY_RE.flags);
    expect(BQ.FIELD_ENTITIES).toEqual(fieldDefs.ENTITIES.slice().sort().reverse());   // contact, case
  });

  test('a long text answer is never mapped — refused with the reason; unmapped it is still a question', () => {
    expect(BQ.normalizeQuestions([LONG({ field_entity: 'contact', field_key: 'cf_notes' })])).toEqual({
      ok: false,
      reason: 'Question 1: a long text answer cannot be saved to a custom field (a field holds at most 255 characters). Make it short text, or keep the answer on the appointment only.',
    });
    expect(BQ.normalizeQuestions([LONG()]).ok).toBe(true);
  });

  test('no two questions of a view save to one field; the same key on the OTHER entity is another field', () => {
    expect(BQ.normalizeQuestions([
      Q({ field_entity: 'case', field_key: 'cf_x1' }), TEXT({ field_entity: 'case', field_key: 'cf_x1' }),
    ])).toEqual({ ok: false, reason: 'Question 2 saves its answer to the same field as an earlier question.' });
    expect(BQ.normalizeQuestions([
      Q({ field_entity: 'case', field_key: 'cf_x1' }), TEXT({ field_entity: 'contact', field_key: 'cf_x1' }),
    ]).ok).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('the mapping never reaches the public page, and is never read from it', () => {
  const STORED = BQ.normalizeQuestions([
    Q({ field_entity: 'case', field_key: 'cf_garnish' }), CHOICE({ field_entity: 'contact', field_key: 'cf_source' }), TEXT({ field_entity: 'contact', field_key: 'cf_employer' }),
  ]).value;

  test('forPage sends id, label, type, required and options — and nothing of the mapping', () => {
    const out = BQ.forPage(STORED);
    expect(out.map((q) => Object.keys(q))).toEqual([['id', 'label', 'type', 'required'], ['id', 'label', 'type', 'required', 'options'], ['id', 'label', 'type', 'required']]);
    expect(JSON.stringify(out)).not.toMatch(/field|cf_|contact|case/);
  });

  test('readAnswers reads answers by question id only: a mapping sent with them is refused, an answer is never an object', () => {
    const bad = { ok: false, code: 'invalid_answers' };
    expect(BQ.readAnswers(STORED, { q_one: 'yes', field_key: 'cf_other' })).toEqual(bad);
    expect(BQ.readAnswers(STORED, { q_one: 'yes', field_entity: 'contact' })).toEqual(bad);
    expect(BQ.readAnswers(STORED, { q_one: { answer: 'yes', field_key: 'cf_other' } })).toEqual(bad);
    expect(BQ.readAnswers(STORED, { q_one: ['yes'] })).toEqual(bad);
    expect(BQ.readAnswers(STORED, { q_one: 'yes' })).toEqual({ ok: true, answers: { q_one: 'yes', q_how: null, q_emp: null } });
  });

  test('hookAnswers hands the view\'s hook id, label, type and answer — never the mapping or what became of it', () => {
    const snap = BQ.withFieldOutcomes(BQ.snapshot({ id: 7, slug: 'bk' }, STORED, { q_one: 'yes', q_how: 'Radio', q_emp: 'Acme' }), [
      { id: 'q_one', label: 'Garnishment', outcome: 'filled' }, { id: 'q_how', label: 'Lead source', outcome: 'differs' },
    ]);
    const out = BQ.hookAnswers(snap);
    expect(out.map((a) => Object.keys(a))).toEqual([['id', 'label', 'type', 'answer'], ['id', 'label', 'type', 'answer'], ['id', 'label', 'type', 'answer']]);
    expect(JSON.stringify(out)).not.toMatch(/field|cf_|filled|differs|Garnishment|Lead source/);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('the snapshot — the mapping as configured, then what became of it', () => {
  const STORED = BQ.normalizeQuestions([Q({ field_entity: 'case', field_key: 'cf_garnish' }), TEXT(), CHOICE({ field_entity: 'contact', field_key: 'cf_source' })]).value;
  const snap = () => BQ.snapshot({ id: 7, slug: 'bk' }, STORED, { q_one: 'yes', q_emp: 'Acme', q_how: 'Radio' });

  test('a mapped question carries field { entity, key }; an unmapped one carries no field key at all', () => {
    const s = snap();
    expect(s.questions[0].field).toEqual({ entity: 'case', key: 'cf_garnish' });
    expect(Object.prototype.hasOwnProperty.call(s.questions[1], 'field')).toBe(false);
    expect(s.questions[2].field).toEqual({ entity: 'contact', key: 'cf_source' });
    expect(s.v).toBe(1);
  });

  test('fieldOf: only a whole, well-shaped mapping is one', () => {
    expect(BQ.fieldOf({ field: { entity: 'case', key: 'cf_garnish' } })).toEqual({ entity: 'case', key: 'cf_garnish' });
    for (const field of [undefined, null, 'case:cf_x1', ['case', 'cf_x1'], {}, { entity: 'case' }, { key: 'cf_x1' }, { entity: 'appt', key: 'cf_x1' },
      { entity: 'case', key: 'case_garnish' }, { entity: ['case'], key: 'cf_x1' }, { entity: 'case', key: ['cf_x1'] }]) {
      expect([JSON.stringify(field), BQ.fieldOf({ field })]).toEqual([JSON.stringify(field), null]);
    }
    expect(BQ.fieldOf(null)).toBe(null);
    expect(BQ.fieldOf('x')).toBe(null);
  });

  test('withFieldOutcomes adds label, outcome and (for not_written) the reason — to a NEW snapshot', () => {
    const before = snap();
    const frozen = JSON.stringify(before);
    const after = BQ.withFieldOutcomes(before, [
      { id: 'q_one', entity: 'case', key: 'cf_garnish', label: 'Garnishment', outcome: 'filled', reason: null },
      { id: 'q_how', entity: 'contact', key: 'cf_source', label: 'Lead source', outcome: 'not_written', reason: 'matched_by_email' },
    ]);
    expect(JSON.stringify(before)).toBe(frozen);                           // the one handed in is not changed
    expect(after).not.toBe(before);
    expect(after.questions[0].field).toEqual({ entity: 'case', key: 'cf_garnish', label: 'Garnishment', outcome: 'filled' });
    expect(after.questions[1]).toBe(before.questions[1]);                 // unmapped: the same object, untouched
    expect(after.questions[2].field).toEqual({ entity: 'contact', key: 'cf_source', label: 'Lead source', outcome: 'not_written', reason: 'matched_by_email' });
    expect([after.v, after.view_id, after.view_slug]).toEqual([1, 7, 'bk']);
  });

  test('withFieldOutcomes: the entity and key are the SNAPSHOT\'s, never the outcome\'s; an unknown outcome or reason is not stored as given', () => {
    const after = BQ.withFieldOutcomes(snap(), [
      { id: 'q_one', entity: 'contact', key: 'cf_other', label: 7, outcome: 'filled' },
      { id: 'q_how', outcome: 'not_written', reason: 'whatever' },
    ]);
    expect(after.questions[0].field).toEqual({ entity: 'case', key: 'cf_garnish', label: null, outcome: 'filled' });
    expect(after.questions[2].field).toEqual({ entity: 'contact', key: 'cf_source', label: null, outcome: 'not_written', reason: 'failed' });
    const odd = BQ.withFieldOutcomes(snap(), [{ id: 'q_one', outcome: 'overwritten' }, null, 'x']);
    expect(odd.questions[0].field).toEqual({ entity: 'case', key: 'cf_garnish' });
  });

  test('withFieldOutcomes leaves what is not a snapshot alone', () => {
    for (const v of [null, undefined, 'x', 5, { questions: 'x' }]) expect(BQ.withFieldOutcomes(v, [])).toBe(v);
    const s = snap();
    expect(BQ.withFieldOutcomes(s, 'not a list').questions[0].field).toEqual({ entity: 'case', key: 'cf_garnish' });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('fieldWords and the log entry', () => {
  const q = (field) => ({ id: 'q_one', label: 'Garnished?', type: 'yes_no', answer: 'yes', field });
  const F = (extra) => ({ entity: 'case', key: 'cf_garnish', label: 'Garnishment', ...extra });

  test('one sentence per outcome staff must know about; none for a value already there, a blank answer or no outcome', () => {
    expect(BQ.fieldWords(q(F({ outcome: 'filled' })))).toBe('Saved to Garnishment (case field)');
    expect(BQ.fieldWords(q(F({ outcome: 'differs' })))).toBe('Differs from the value on file in Garnishment (case field); the field was not changed');
    expect(BQ.fieldWords(q(F({ outcome: 'not_written', reason: 'matched_by_email' })))).toBe('Not saved to Garnishment (case field): the visitor was matched to this contact by email only, so the answer is kept here for review');
    expect(BQ.fieldWords(q(F({ outcome: 'not_written', reason: 'invalid' })))).toBe('Not saved to Garnishment (case field): the answer does not pass the field\u2019s rules');
    expect(BQ.fieldWords(q(F({ outcome: 'not_written', reason: 'stale' })))).toBe('Not saved to Garnishment (case field): the field is no longer available for this question');
    expect(BQ.fieldWords(q(F({ outcome: 'not_written', reason: 'failed' })))).toBe('Not saved to Garnishment (case field): the write failed, and IT was told');
    for (const none of [F({ outcome: 'same' }), F({ outcome: 'no_answer' }), F({}), F({ outcome: 7 }), undefined, null]) {
      expect([JSON.stringify(none), BQ.fieldWords(q(none))]).toEqual([JSON.stringify(none), null]);
    }
  });

  test('a field with no label (gone from the registry) is named by its key', () => {
    expect(BQ.fieldWords(q({ entity: 'contact', key: 'cf_gone', label: null, outcome: 'not_written', reason: 'stale' })))
      .toBe('Not saved to cf_gone (contact field): the field is no longer available for this question');
  });

  test('logFields: the answer lines as before, then "Intake N field" for the mapped questions that have something to say', () => {
    const snap = { v: 1, questions: [
      { id: 'a', label: 'Garnished?', type: 'yes_no', answer: 'yes', field: F({ outcome: 'filled' }) },
      { id: 'b', label: 'field', type: 'short_text', answer: IMG },
      { id: 'c', label: 'Source', type: 'choice', answer: 'Radio', field: { entity: 'contact', key: 'cf_source', label: 'Lead source', outcome: 'differs' } },
      { id: 'd', label: 'Employer', type: 'short_text', answer: 'Acme', field: { entity: 'contact', key: 'cf_employer', label: 'Employer', outcome: 'same' } },
      { id: 'e', label: 'Other', type: 'short_text', answer: null, field: { entity: 'contact', key: 'cf_other', label: 'Other', outcome: 'no_answer' } },
    ] };
    const out = BQ.logFields(snap);
    expect(out).toEqual({
      'Intake 1: Garnished?': 'Yes',
      'Intake 2: field': IMG,
      'Intake 3: Source': 'Radio',
      'Intake 4: Employer': 'Acme',
      'Intake 5: Other': '(no answer)',
      'Intake 1 field': 'Saved to Garnishment (case field)',
      'Intake 3 field': 'Differs from the value on file in Lead source (contact field); the field was not changed',
    });
    // the visitor's words never share a value with the system's
    expect(out['Intake 2: field']).toBe(IMG);
    expect(Object.keys(out).slice(0, 5).every((k) => /^Intake \d: /.test(k))).toBe(true);
  });

  test('logFields of a snapshot with no mapping is exactly what it was before L2c', () => {
    expect(BQ.logFields({ v: 1, questions: [{ id: 'a', label: 'Garnished?', type: 'yes_no', answer: 'no' }] })).toEqual({ 'Intake 1: Garnished?': 'No' });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('FIT — which question type fits which field type', () => {
  const QUESTIONS = { yes_no: Q(), choice: CHOICE(), short_text: TEXT(), long_text: LONG() };
  // every option of CHOICE() is a valid value of each of these
  const DEFS = {
    text: TEXTDEF(), number: DEF({ field_type: 'number' }), date: DEF({ field_type: 'date' }),
    select: SELECT(), multiselect: SELECT({ field_type: 'multiselect' }), boolean: DEF(),
  };
  const EXPECTED = { yes_no: ['boolean'], choice: ['select', 'text'], short_text: ['text'], long_text: [] };

  test('the table itself, and it names every question type and only real field types', () => {
    expect(JSON.parse(JSON.stringify(BF.FIT))).toEqual(EXPECTED);
    expect(Object.keys(BF.FIT).sort()).toEqual(BQ.TYPES.slice().sort());
    for (const types of Object.values(BF.FIT)) for (const t of types) expect(fieldDefs.FIELD_TYPES).toContain(t);
    expect(Object.keys(DEFS).sort()).toEqual(fieldDefs.FIELD_TYPES.slice().sort());
  });

  test('every pair, both directions: fit() says yes exactly where the table does', () => {
    let pairs = 0;
    for (const qType of BQ.TYPES) {
      for (const fType of fieldDefs.FIELD_TYPES) {
        pairs++;
        expect([qType, fType, BF.fit(QUESTIONS[qType], DEFS[fType]).ok]).toEqual([qType, fType, EXPECTED[qType].includes(fType)]);
      }
    }
    expect(pairs).toBe(24);
  });

  test('a refusal is a clause for staff naming the field and what would fit', () => {
    expect(BF.fit(Q(), TEXTDEF())).toEqual({ ok: false, reason: 'a yes / no answer cannot be saved to the text field "Employer" (it can be saved to a boolean field)' });
    expect(BF.fit(TEXT(), DEF())).toEqual({ ok: false, reason: 'a short text answer cannot be saved to the boolean field "Garnishment" (it can be saved to a text field)' });
    expect(BF.fit(CHOICE(), DEF({ field_type: 'multiselect' })).reason).toBe('a choice answer cannot be saved to the multiselect field "Garnishment" (it can be saved to a select or text field)');
    expect(BF.fit(LONG(), TEXTDEF())).toEqual({ ok: false, reason: 'a long text answer cannot be saved to the text field "Employer"' });
  });

  test('no field, a retired field, and a field with a default value are refused', () => {
    expect(BF.fit(Q(), null)).toEqual({ ok: false, reason: 'the field its answer is saved to does not exist' });
    expect(BF.fit(Q(), DEF({ active: 0 }))).toEqual({ ok: false, reason: 'the field "Garnishment" is retired' });
    for (const dv of [false, true, 0, '']) {
      expect([dv, BF.fit(Q(), DEF({ default_value: dv }))]).toEqual([dv, { ok: false, reason: 'the field "Garnishment" has a default value, so every new record already holds one and an answer could never be saved to it' }]);
    }
  });

  test('at booking the default-value rule does not apply (a field that gained one later still takes fill-empty)', () => {
    expect(BF.fit(Q(), DEF({ default_value: false }), { atBooking: true })).toEqual({ ok: true });
    expect(BF.fit(Q(), DEF({ active: 0, default_value: false }), { atBooking: true }).ok).toBe(false);
    expect(BF.fit(Q(), null, { atBooking: true }).ok).toBe(false);
  });

  test('choice → select: every option of the question must be an ACTIVE option of the field', () => {
    expect(BF.fit(CHOICE(), SELECT())).toEqual({ ok: true });
    expect(BF.fit(CHOICE({ options: ['Search', 'Billboard'] }), SELECT())).toEqual({ ok: false, reason: 'the option "Billboard" is not one of the active options of the field "Lead source"' });
    expect(BF.fit(CHOICE({ options: ['Search', 'Television'] }), SELECT()).reason).toBe('the option "Television" is not one of the active options of the field "Lead source"');   // retired
    expect(BF.fit(CHOICE({ options: ['Search', 'tv'] }), SELECT()).ok).toBe(false);                                                                              // retired, by value
    expect(BF.fit(CHOICE(), SELECT({ options: null })).ok).toBe(false);
  });

  test('choice → text: every option must pass the field\'s own rules', () => {
    expect(BF.fit(CHOICE(), TEXTDEF())).toEqual({ ok: true });
    expect(BF.fit(CHOICE(), TEXTDEF({ validation: { max_len: 5 } }))).toEqual({ ok: false, reason: 'the option "Search" does not pass the rules of the field "Employer"' });
    expect(BF.fit(CHOICE({ options: ['AB', 'CD'] }), TEXTDEF({ validation: { pattern: '[A-Z]{2}' } })).ok).toBe(true);
    expect(BF.fit(CHOICE({ options: ['AB', 'cd'] }), TEXTDEF({ validation: { pattern: '[A-Z]{2}' } })).reason).toBe('the option "cd" does not pass the rules of the field "Employer"');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('optionFor and valueFor — an answer as the field\'s value', () => {
  test('optionFor: the stored value exactly, else its letter case ignored, else the ONE active label', () => {
    const def = SELECT({ options: [
      { value: 'search', label: 'Search', active: true }, { value: 'Friend', label: 'A friend' }, { value: 'x1', label: 'Twin' }, { value: 'x2', label: 'twin' },
      { value: 'tv', label: 'Television', active: false }, { value: 'A friend', label: 'Named like a label' },
    ] });
    expect(BF.optionFor(def, 'search').value).toBe('search');
    expect(BF.optionFor(def, 'SEARCH').value).toBe('search');
    expect(BF.optionFor(def, '  Search ').value).toBe('search');
    expect(BF.optionFor(def, 'A friend').value).toBe('A friend');           // a value wins over another option's label
    expect(BF.optionFor(def, 'Named like a label').value).toBe('A friend');
    expect(BF.optionFor(def, 'Twin')).toBe(null);                           // two active options carry the label
    expect(BF.optionFor(def, 'Television')).toBe(null);                     // retired
    expect(BF.optionFor(def, 'tv')).toBe(null);
    for (const v of ['', '   ', null, undefined, 5, ['search'], { value: 'search' }]) expect([v, BF.optionFor(def, v)]).toEqual([v, null]);
    expect(BF.optionFor({ options: null }, 'search')).toBe(null);
    expect(BF.optionFor(null, 'search')).toBe(null);
  });

  test('valueFor: yes / no as true / false; a choice as the select option\'s STORED value; text as typed', () => {
    expect(BF.valueFor(Q(), DEF(), 'yes')).toBe(true);
    expect(BF.valueFor(Q(), DEF(), 'no')).toBe(false);
    expect(BF.valueFor(Q(), DEF(), 'maybe')).toBe(undefined);
    expect(BF.valueFor(CHOICE(), SELECT(), 'A friend')).toBe('friend');
    expect(BF.valueFor(CHOICE(), SELECT(), 'Billboard')).toBe(undefined);
    expect(BF.valueFor(CHOICE(), TEXTDEF(), 'A friend')).toBe('A friend');
    expect(BF.valueFor(TEXT(), TEXTDEF(), IMG)).toBe(IMG);
  });

  test('what valueFor hands over passes the real validateValue as the value the field stores', () => {
    expect(fieldDefs.validateValue(DEF(), BF.valueFor(Q(), DEF(), 'yes'))).toEqual({ ok: true, value: true });
    expect(fieldDefs.validateValue(DEF(), BF.valueFor(Q(), DEF(), 'no'))).toEqual({ ok: true, value: false });
    expect(fieldDefs.validateValue(SELECT(), BF.valueFor(CHOICE(), SELECT(), 'Radio'))).toEqual({ ok: true, value: 'radio' });
    expect(fieldDefs.validateValue(TEXTDEF(), BF.valueFor(TEXT(), TEXTDEF(), 'Acme'))).toEqual({ ok: true, value: 'Acme' });
    // an answer the field would not take clears nothing: it is "no value", which fill treats as invalid
    expect(fieldDefs.validateValue(SELECT(), BF.valueFor(CHOICE(), SELECT(), 'Billboard'))).toEqual({ ok: true, value: null });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('checkMappings — a view is saved', () => {
  const registry = (defs) => {
    const reads = [];
    return { reads, query: async (sql, params) => { reads.push(params[0]); return [defs.filter((d) => d.entity === params[0]).map((d) => ({ ...d }))]; } };
  };
  const ALL = [DEF(), SELECT(), TEXTDEF(), DEF({ id: 9, field_key: 'cf_old', label: 'Old flag', active: 0 })];
  const norm = (list) => BQ.normalizeQuestions(list).value;

  test('nothing mapped: fine, and the registry is not read', async () => {
    const db = registry(ALL);
    expect(await BF.checkMappings(db, norm([Q(), TEXT()]), {})).toEqual({ ok: true });
    expect(await BF.checkMappings(db, null, {})).toEqual({ ok: true });
    expect(db.reads).toEqual([]);
  });

  test('fields that exist, are active and fit: fine — one fresh read per entity', async () => {
    const db = registry(ALL);
    const qs = norm([Q({ field_entity: 'case', field_key: 'cf_garnish' }), CHOICE({ field_entity: 'contact', field_key: 'cf_source' }), TEXT({ field_entity: 'contact', field_key: 'cf_employer' })]);
    expect(await BF.checkMappings(db, qs, { createCaseType: 'Bankruptcy' })).toEqual({ ok: true });
    expect(db.reads).toEqual(['case', 'contact']);
  });

  test('a case field on a view that creates no case is refused — whatever the registry holds, even for a stored mapping', async () => {
    const qs = norm([TEXT(), Q({ field_entity: 'case', field_key: 'cf_garnish' })]);
    const reason = 'Question 2 saves its answer to a case field, but this view creates no case. Pick a case type under "Create a case when someone books", or save the answer to a contact field.';
    for (const createCaseType of [null, undefined, '', '   ', 7, ['Bankruptcy']]) {
      const db = registry(ALL);
      expect([createCaseType, await BF.checkMappings(db, qs, { createCaseType, stored: qs })]).toEqual([createCaseType, { ok: false, reason }]);
      expect(db.reads).toEqual([]);
    }
    expect((await BF.checkMappings(registry(ALL), qs, { createCaseType: 'Bankruptcy' })).ok).toBe(true);
  });

  test.each([
    ['a field that does not exist', Q({ field_entity: 'case', field_key: 'cf_nowhere' }), 'Question 1: the field its answer is saved to does not exist.'],
    ['a key that exists on the OTHER entity only', Q({ field_entity: 'contact', field_key: 'cf_garnish' }), 'Question 1: the field its answer is saved to does not exist.'],
    ['a retired field', Q({ field_entity: 'case', field_key: 'cf_old' }), 'Question 1: the field "Old flag" is retired.'],
    ['a field of a type the question does not fit', TEXT({ field_entity: 'case', field_key: 'cf_garnish' }), 'Question 1: a short text answer cannot be saved to the boolean field "Garnishment" (it can be saved to a text field).'],
    ['a choice with an option the select does not have', CHOICE({ options: ['Search', 'Billboard'], field_entity: 'contact', field_key: 'cf_source' }), 'Question 1: the option "Billboard" is not one of the active options of the field "Lead source".'],
  ])('refused with the reason: %s', async (_name, question, reason) => {
    expect(await BF.checkMappings(registry(ALL), norm([question]), { createCaseType: 'Bankruptcy' })).toEqual({ ok: false, reason });
  });

  test('the question number in the reason is the question\'s place in the view', async () => {
    const r = await BF.checkMappings(registry(ALL), norm([TEXT(), CHOICE(), Q({ field_entity: 'case', field_key: 'cf_nowhere' })]), { createCaseType: 'Bankruptcy' });
    expect(r.reason).toBe('Question 3: the field its answer is saved to does not exist.');
  });

  describe('a mapping the row already holds', () => {
    const stored = norm([Q({ field_entity: 'case', field_key: 'cf_old' }), CHOICE({ field_entity: 'contact', field_key: 'cf_gone' })]);

    test('unchanged, it is kept without asking the registry — a field retired afterwards does not make the view unsaveable', async () => {
      const db = registry(ALL);
      expect(await BF.checkMappings(db, stored, { createCaseType: 'Bankruptcy', stored })).toEqual({ ok: true });
      expect(await BF.checkMappings(db, stored, { createCaseType: 'Bankruptcy', stored: JSON.stringify(stored) })).toEqual({ ok: true });   // the row's json as text
      expect(db.reads).toEqual([]);
    });

    test('a changed wording or "required" keeps it; a changed type, options, field or id is a NEW mapping and is checked', async () => {
      const kept = [{ ...stored[0], label: 'Reworded?', required: false }, stored[1]];
      expect((await BF.checkMappings(registry(ALL), kept, { createCaseType: 'Bankruptcy', stored })).ok).toBe(true);
      const changes = [
        [{ ...stored[0], id: 'q_new' }, stored[1]],
        [stored[0], { ...stored[1], options: ['Search', 'A friend'] }],
        [stored[0], { ...stored[1], type: 'short_text', options: undefined }],
        [{ ...stored[0], field_key: 'cf_nowhere' }, stored[1]],
        [{ ...stored[0], field_entity: 'contact' }, stored[1]],
      ];
      for (const list of changes) {
        const r = await BF.checkMappings(registry(ALL), norm(list), { createCaseType: 'Bankruptcy', stored });
        expect([JSON.stringify(list), r.ok]).toEqual([JSON.stringify(list), false]);
      }
    });

    test('without a stored row (a new view) the same mapping is refused', async () => {
      expect((await BF.checkMappings(registry(ALL), stored, { createCaseType: 'Bankruptcy' })).ok).toBe(false);
      expect((await BF.checkMappings(registry(ALL), stored, { createCaseType: 'Bankruptcy', stored: 'not json' })).ok).toBe(false);
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('review — the one warning alert of a booking', () => {
  const VIEW = { id: 7, slug: 'bk-consult' };
  const O = (extra) => ({ id: 'q', n: 1, entity: 'contact', key: 'cf_employer', label: 'Employer', outcome: 'filled', reason: null, ...extra });
  beforeEach(() => jest.clearAllMocks());

  test('nothing to look at — filled, same, a blank answer, stale, failed: no alert', () => {
    const list = [O({}), O({ outcome: 'same' }), O({ outcome: 'no_answer' }), O({ outcome: 'not_written', reason: 'stale' }), O({ outcome: 'not_written', reason: 'failed' })];
    expect(BF.review({}, { view: VIEW, apptId: 9001, contactId: 77, outcomes: list })).toEqual([]);
    expect(BF.review({}, { view: VIEW, apptId: 9001, contactId: 77, outcomes: [] })).toEqual([]);
    expect(BF.review({}, { view: VIEW, apptId: 9001, contactId: 77 })).toEqual([]);
    expect(alert).not.toHaveBeenCalled();
  });

  test('ONE warning for the booking naming every field to look at — and no answer', () => {
    const db = { marker: 1 };
    const named = BF.review(db, { view: VIEW, apptId: 9001, contactId: 77, caseId: 'CASE1', outcomes: [
      O({ n: 1, outcome: 'differs' }),
      O({ n: 2, entity: 'case', key: 'cf_garnish', label: 'Garnishment', outcome: 'not_written', reason: 'matched_by_email' }),
      O({ n: 3, key: 'cf_zip', label: null, outcome: 'not_written', reason: 'invalid' }),
      O({ n: 4, outcome: 'filled' }),
    ] });
    expect(named.map((o) => o.n)).toEqual([1, 2, 3]);
    expect(alert).toHaveBeenCalledTimes(1);
    const [handle, a] = alert.mock.calls[0];
    expect(handle).toBe(db);
    expect(a).toEqual({
      source: 'app', kind: 'booking_field_review', severity: 'warning', group_key: 'booking_field_review:bk-consult',
      title: 'Booked online: 3 answers need a look against the record (view bk-consult)',
      message: 'view=bk-consult appt=9001 contact=77 case=CASE1: '
        + 'question 1 → Employer (contact field): differs from the value on file (the field was not changed); '
        + 'question 2 → Garnishment (case field): not saved — the visitor was matched to the contact by email only; '
        + 'question 3 → cf_zip (contact field): not saved — the answer does not pass the field\'s rules'
        + '. Open the appointment: its "Intake answers" show what the visitor answered. Nothing on the record was changed.',
      context: { view_id: 7, slug: 'bk-consult', contact_id: 77, case_id: 'CASE1', appt_id: 9001 },
    });
  });

  test('one answer: the title says so; a booking with no case says none', () => {
    BF.review({}, { view: VIEW, apptId: 9001, contactId: 77, outcomes: [O({ outcome: 'differs' })] });
    const a = alert.mock.calls[0][1];
    expect(a.title).toBe('Booked online: an answer needs a look against the record (view bk-consult)');
    expect(a.message).toContain('case=none: ');
    expect(a.context.case_id).toBe(null);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('fill — it never throws, whatever breaks under it', () => {
  const VIEW = { id: 7, slug: 'bk-consult' };
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  test('an error nobody planned for (the field\'s own check throws): every answer is "failed", one error alert, a result all the same', async () => {
    const n = BQ.normalizeQuestions([TEXT({ field_entity: 'contact', field_key: 'cf_employer' }), Q({ required: false, field_entity: 'contact', field_key: 'cf_vet' })]);
    const intake = BQ.snapshot(VIEW, n.value, { q_emp: 'Acme', q_one: 'yes' });
    jest.spyOn(fieldDefs, 'getByKey').mockImplementation(async (_db, _e, key) => (key === 'cf_employer' ? TEXTDEF() : DEF({ entity: 'contact', field_key: 'cf_vet', label: 'Veteran' })));
    jest.spyOn(fieldDefs, 'validateValue').mockImplementation(() => { throw new Error('boom'); });
    jest.spyOn(console, 'error').mockImplementation(() => {});

    const r = await BF.fill({}, { view: VIEW, intake, contactId: 77, matchedBy: 'created' });
    expect(r.outcomes.map((o) => [o.key, o.outcome, o.reason])).toEqual([
      ['cf_employer', 'not_written', 'failed'], ['cf_vet', 'not_written', 'failed'],
    ]);
    expect(r.intake.questions.map((x) => x.field.reason)).toEqual(['failed', 'failed']);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1].kind).toBe('booking_field_write_failed');
    expect(alert.mock.calls[0][1].message).toContain('boom');
  });

  test('a snapshot with no mapped question is handed back as it came, with nothing read', async () => {
    const n = BQ.normalizeQuestions([TEXT()]);
    const intake = BQ.snapshot(VIEW, n.value, { q_emp: 'Acme' });
    const read = jest.spyOn(fieldDefs, 'getByKey');
    const r = await BF.fill({}, { view: VIEW, intake, contactId: 77, matchedBy: 'created' });
    expect(r.intake).toBe(intake);
    expect(r.outcomes).toEqual([]);
    expect(await BF.fill({}, { view: VIEW, intake: null, contactId: 77 })).toEqual({ intake: null, outcomes: [] });
    expect(read).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });
});
