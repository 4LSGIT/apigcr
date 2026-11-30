/**
 * tests/transformFn.test.js — the `transform` internal function (AUTO_UI T1,
 * 2026-11-30) and the transforms it brought to services/hookTransforms.js.
 *
 * WHY: 41 live custom_code workflow steps (2026-11-30), a third of them date
 * arithmetic (court deadlines: filed ± N days → "yyyy-LL-dd"), a third field
 * extraction from a webhook payload, a third composition or a decision flag.
 * The declarative mapper that already runs hook and ingest-rule transforms can
 * do the first two and the flags without code. `transform` runs it inside a
 * workflow step and stores the output as variables.
 *
 * Everything here runs the REAL function from the registry over the REAL
 * mapper and transform kernel — nothing mocked. The save-time validation is
 * the registry's own (validateInternalFunctionParams), as routes/workflows.js
 * calls it.
 *
 *   npx jest tests/transformFn.test.js
 */
'use strict';

const internalFunctions = require('../lib/internal_functions');
const { resolvePlaceholders } = require('../lib/workflow_engine');
const { transforms, applyChain, listTransforms } = require('../services/hookTransforms');
const { CTA_FN_DENYLIST, eligibleFunctionNames } = require('../services/ctaService');

const run = (params) => internalFunctions.transform(params, /* db */ null);
// What a real step does: the engine resolves every {{…}} in the params against
// the execution's variables (lib/workflow_engine.js resolvePlaceholders — the
// SAME function, exported), THEN calls the function. Tests of anything a
// template or a placeholder touches go through this, never through `run` alone.
const runAsStep = (params, variables) => run(resolvePlaceholders(params, { variables, this: {}, env: {} }));

describe('transform — the function', () => {
  test('is registered, workflow-only, in the variables category, with meta for the editor', () => {
    const meta = internalFunctions.__getMeta('transform');
    expect(meta).toMatchObject({ category: 'variables', workflowOnly: true });
    expect(meta.params.map((p) => p.name)).toEqual(['input', 'rules', 'output_var']);
    expect(meta.params.find((p) => p.name === 'input')).toMatchObject({ type: 'object', placeholderAllowed: true, required: false });
    expect(meta.params.find((p) => p.name === 'rules')).toMatchObject({ type: 'array', required: true });
  });

  test('the live court shape: filed ± N days → ISO dates, one variable per rule', async () => {
    // wf 23 step 2 / wf 24 step 6 / wf 25 step 3 do exactly this in code today
    const res = await run({
      input: { filed: '12/15/2026', m341: '2027-01-20' },
      rules: [
        { to: 'sched_deadline', from: 'filed', transforms: ['date_add:14'] },
        { to: 'sched_reminder', from: 'filed', transforms: ['date_add:12'] },
        { to: 'docs_deadline',  from: 'm341',  transforms: ['date_add:-14'] },
        { to: 'case_180_iso',   from: 'm341',  transforms: ['date_add:180'] },
      ],
    });
    expect(res.success).toBe(true);
    expect(res.set_vars).toEqual({
      sched_deadline: '2026-12-29', sched_reminder: '2026-12-27', docs_deadline: '2027-01-06', case_180_iso: '2027-07-19',
    });
    expect(res.output).toEqual(res.set_vars);   // {{this.output.x}} reads the same
  });

  test('AS A STEP: a {{body}} input, field extraction, literals, a template of workflow placeholders, defaults', async () => {
    const variables = {
      body: { payload: { invitee: { email: 'A@Example.com', questions: [{ answer: '(248) 555-0100' }] }, event: 'bk-consult' } },
      fname: 'Stuart', lname: 'Sandweiss',
    };
    const res = await runAsStep({
      input: '{{body}}',                                   // the whole variable, through the engine's single-placeholder fast path
      rules: [
        { to: 'leadEmail', from: 'payload.invitee.email', transforms: ['lowercase', 'trim'] },
        { to: 'leadPhone', from: 'payload.invitee.questions.0.answer', transforms: ['digits_only'] },
        { to: 'source', value: 'calendly' },
        { to: 'missing', from: 'payload.nope', default: 'n/a' },        // the rule-level default the hooks manual documents (T1 made it real)
        { to: 'subject', template: 'Lead from {{body.payload.event}} for {{fname}} {{lname}}' },   // WORKFLOW placeholders, filled by the engine
      ],
    }, variables);
    expect(res.set_vars).toEqual({
      leadEmail: 'a@example.com', leadPhone: '2485550100', source: 'calendly', missing: 'n/a',
      subject: 'Lead from bk-consult for Stuart Sandweiss',
    });
    // default: null / undefined only — an empty string is a value the source produced
    const d = await run({ input: { e: '', n: null }, rules: [{ to: 'a', from: 'e', default: 'x' }, { to: 'b', from: 'n', default: 'y' }, { to: 'c', value: null, default: 'z' }] });
    expect(d.set_vars).toEqual({ a: '', b: 'y', c: 'z' });
  });

  test('AS A STEP: a template is workflow text — a mapper-style path into input is not a variable and blanks; a |pipe is not interpreted', async () => {
    const res = await runAsStep({
      input: '{{webhook}}',
      rules: [{ to: 'subject', template: 'Lead from {{payload.event}}' }],   // looks like a mapper path; the engine finds no such variable
    }, { webhook: { payload: { event: 'bk-consult' } } });
    expect(res.set_vars).toEqual({ subject: 'Lead from ' });   // documented: not a mapper template
  });

  test('SECURITY, as a step: a variable VALUE carrying {{…|transform}} text is stored as written — never re-read as a mapper template', async () => {
    // A webhook body or an email is sender-controlled. Before the fix the mapper
    // re-read the engine-filled template and ran the sender's pipes — including
    // |regex:<pattern> through new RegExp in this process (review r1, 2026-11-30).
    const hostile = 'Client wrote {{payload.event|uppercase}} and {{payload.event|regex:(a+)+$}} and {{payload.event|required}}';
    const res = await runAsStep({
      input: { payload: { event: 'bk-consult' }, note: '{{note}}' },
      rules: [
        { to: 'subject', template: 'Re: {{note}}' },         // the engine fills {{note}} with the hostile text
        { to: 'copy', from: 'note' },                         // and a from-rule reads it verbatim
      ],
    }, { note: hostile });
    expect(res.set_vars.subject).toBe(`Re: ${hostile}`);     // byte for byte — nothing uppercased, no regex ran, `required` did not fail the step
    expect(res.set_vars.copy).toBe(hostile);
    // and a template rule that reaches the function with a literal pipe-token (only possible outside a saved step,
    // which refuses {{x|t}}) is still stored as written, not interpreted
    const direct = await run({ input: { payload: { event: 'x' } }, rules: [{ to: 's', template: 'A {{payload.event|uppercase}}' }] });
    expect(direct.set_vars).toEqual({ s: 'A {{payload.event|uppercase}}' });
    // a hand-written rule carrying BOTH template and from: the mapper's own precedence (template wins) is kept
    const both = await run({ input: { x: 'from-value' }, rules: [{ to: 's', template: 'template text', from: 'x' }] });
    expect(both.set_vars).toEqual({ s: 'template text' });
  });

  test('decision flags: eq / ne / empty / not_empty / length feed a later evaluate_condition', async () => {
    const res = await run({
      input: { matches: [], email: 'x@y.z', verdict: 'spam', note: '' },
      rules: [
        { to: 'needEmailLookup', from: 'matches', transforms: ['empty'] },
        { to: 'hasEmail', from: 'email', transforms: ['not_empty'] },
        { to: 'isSpam', from: 'verdict', transforms: ['eq:spam'] },
        { to: 'notSpam', from: 'verdict', transforms: ['ne:spam'] },
        { to: 'matchCount', from: 'matches', transforms: ['length'] },
        { to: 'noteEmpty', from: 'note', transforms: ['empty'] },
      ],
    });
    expect(res.set_vars).toEqual({ needEmailLookup: true, hasEmail: true, isSpam: true, notSpam: false, matchCount: 0, noteEmpty: true });
  });

  test('output_var namespaces the whole result; a nested `to` builds an object', async () => {
    const res = await run({ input: { a: 1 }, rules: [{ to: 'x.y', from: 'a' }, { to: 'z', value: 2 }], output_var: 'shaped' });
    expect(res.set_vars).toEqual({ shaped: { x: { y: 1 }, z: 2 } });
    const flat = await run({ input: { a: 1 }, rules: [{ to: 'x.y', from: 'a' }] });
    expect(flat.set_vars).toEqual({ x: { y: 1 } });
  });

  test('a whole-object input (what "{{body}}" resolves to) and an absent input', async () => {
    const res = await run({ input: { k: 'v' }, rules: [{ to: 'k2', from: 'k' }] });
    expect(res.set_vars).toEqual({ k2: 'v' });
    const none = await run({ rules: [{ to: 'c', value: 'const' }] });
    expect(none.set_vars).toEqual({ c: 'const' });
  });

  test('FAILS THE STEP, naming the rule, when a rule throws — required, an unknown transform, no source, no `to`', async () => {
    await expect(run({ input: {}, rules: [{ to: 'a', from: 'x', transforms: ['required'] }] }))
      .rejects.toThrow(/transform: Rule 0 \(→ a\): Required field is missing/);
    await expect(run({ input: { x: 1 }, rules: [{ to: 'a', from: 'x', transforms: ['frobnicate'] }] }))
      .rejects.toThrow(/Unknown transform: "frobnicate"/);
    await expect(run({ input: {}, rules: [{ to: 'a' }] })).rejects.toThrow(/no source/);
    await expect(run({ input: {}, rules: [{ from: 'x' }] })).rejects.toThrow(/missing "to"/);
    // nothing partial comes back — the whole step fails (unlike a hook's partial delivery)
  });

  test('refuses a non-object input, empty rules and a bad output_var', async () => {
    await expect(run({ input: 'text', rules: [{ to: 'a', value: 1 }] })).rejects.toThrow(/input must resolve to an object/);
    await expect(run({ input: [1], rules: [{ to: 'a', value: 1 }] })).rejects.toThrow(/input must resolve to an object/);
    await expect(run({ input: {}, rules: [] })).rejects.toThrow(/requires rules/);
    await expect(run({ input: {} })).rejects.toThrow(/requires rules/);
    await expect(run({ input: {}, rules: [{ to: 'a', value: 1 }], output_var: 'bad name' })).rejects.toThrow(/output_var/);
  });
});

describe('transform — save-time validation through the registry (what routes/workflows.js runs)', () => {
  // the registry answers null (valid) or { status: 400, error } — what routes/workflows.js relays
  const validate = (params) => { const r = internalFunctions.__validateFunctionParams('transform', params); return r == null ? null : r.error; };

  test('a stored step with a {{body}} placeholder on input and literal rules is valid', () => {
    expect(validate({ input: '{{body}}', rules: [{ to: 'a', from: 'payload.x' }] })).toBeNull();
    expect(validate({ input: { filed: '{{file_date}}' }, rules: [{ to: 'd', from: 'filed', transforms: ['date_add:14'] }], output_var: 'deadlines' })).toBeNull();
  });

  test('rules must be an array and is required; input must be an object', () => {
    expect(validate({ rules: 'x' })).toMatch(/rules/);
    expect(validate({ input: {} })).toMatch(/rules/);
    expect(validate({ input: 'x', rules: [] })).toMatch(/input/);
  });
});

describe('transform — exposure decisions', () => {
  test('denied to CTA link plans (plumbing: a public link has no variables to shape)', () => {
    expect(CTA_FN_DENYLIST).toContain('transform');
    expect(eligibleFunctionNames()).not.toContain('transform');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('hookTransforms — the T1 additions', () => {
  test('date_add: calendar days on a date-only input stay date-only, across DST and month ends, both date shapes', () => {
    expect(applyChain('2026-12-15', ['date_add:14'])).toBe('2026-12-29');
    expect(applyChain('12/15/2026', ['date_add:14'])).toBe('2026-12-29');
    expect(applyChain('3/1/26', ['date_add:-1'])).toBe('2026-02-28');
    expect(applyChain('2026-03-07', ['date_add:2'])).toBe('2026-03-09');     // over the US DST change: still a day, not 23 hours
    expect(applyChain('2026-01-31', ['date_add:1:month'])).toBe('2026-02-28');
    expect(applyChain('2026-11-30', ['date_add:2:weeks'])).toBe('2026-12-14');
    expect(applyChain('2026-11-30', ['date_add:1:year'])).toBe('2027-11-30');
    expect(applyChain('2026-11-30', ['date_add:180'])).toBe('2027-05-29');
  });

  test('date_add on a datetime keeps the time and the zone; chains with date: for a display format', () => {
    expect(applyChain('2026-11-30T15:00:00.000Z', ['date_add:2:hours'])).toBe('2026-11-30T17:00:00.000Z');
    expect(applyChain('2026-11-30T15:00:00-05:00', ['date_add:90:minutes'])).toBe('2026-11-30T16:30:00.000-05:00');
    expect(applyChain('12/15/2026', ['date_add:14', 'date:MM/dd/yyyy'])).toBe('12/29/2026');
  });

  test('date_add passes through what it cannot shift: unparseable dates, a non-numeric N, an unknown unit, blanks', () => {
    expect(transforms.date_add('not a date', '3')).toBe('not a date');
    expect(transforms.date_add('2026-11-30', 'x')).toBe('2026-11-30');
    expect(transforms.date_add('2026-11-30', '3', 'fortnights')).toBe('2026-11-30');
    expect(transforms.date_add('', '3')).toBe('');
    expect(transforms.date_add(null, '3')).toBeNull();
    // luxon's lenient ISO parser reads "12" as today at noon and "2026" as Jan 1 — not dates to shift
    expect(transforms.date_add('12', '3')).toBe('12');
    expect(transforms.date_add('2026', '3')).toBe('2026');
    expect(transforms.date_add(42, '3')).toBe(42);
    expect(applyChain('2026-11-30 15:00', ['date_add:1'])).toMatch(/^2026-12-01T15:00:00/);   // a datetime without seconds still shifts
  });

  test('the shared parser widens date: / tz: to the court shape; every previously parsed shape is unchanged', () => {
    expect(transforms.date('12/15/2026', 'yyyy-LL-dd')).toBe('2026-12-15');   // passed through before T1
    expect(transforms.date('2026-12-15', 'MM/dd/yyyy')).toBe('12/15/2026');
    expect(transforms.date('2026-12-15 10:30:00', 'HH:mm')).toBe('10:30');
    expect(transforms.date('Tue, 15 Dec 2026 10:30:00 +0000', 'yyyy')).toBe('2026');
    expect(transforms.date('garbage', 'yyyy')).toBe('garbage');
    expect(transforms.tz('2026-12-15T15:00:00', 'America/Detroit')).toBe('2026-12-15T10:00:00.000-05:00');
    expect(transforms.tz('12/15/2026', 'America/Detroit')).toBe('2026-12-14T19:00:00.000-05:00');   // midnight UTC, shown in Detroit
  });

  test('eq / ne / empty / not_empty / length', () => {
    expect(transforms.eq('yes', 'yes')).toBe(true);
    expect(transforms.eq(5, '5')).toBe(true);
    expect(transforms.eq(null, '')).toBe(true);
    expect(transforms.ne('a', 'b')).toBe(true);
    expect(transforms.empty('')).toBe(true);
    expect(transforms.empty([])).toBe(true);
    expect(transforms.empty({})).toBe(true);
    expect(transforms.empty(0)).toBe(false);
    expect(transforms.empty('x')).toBe(false);
    expect(transforms.not_empty([1])).toBe(true);
    expect(transforms.length('abc')).toBe(3);
    expect(transforms.length([1, 2])).toBe(2);
    expect(transforms.length({ a: 1 })).toBe(1);
    expect(transforms.length(null)).toBe(0);
    expect(transforms.length(1234)).toBe(0);   // nothing with a length
    expect(transforms.length(true)).toBe(0);
  });

  test('the five new names are listed for the editor', () => {
    for (const n of ['date_add', 'eq', 'ne', 'empty', 'not_empty', 'length']) expect(listTransforms()).toContain(n);
  });
});
