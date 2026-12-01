// tests/caseyCardPreview.test.js — Casey v2 S8: an enroll / start card shows
// what the client will receive (lib/caseyCardPreview.js), computed on the
// owner's read (services/casey/cards.js presentFor). The library runs for
// REAL; the sequence engine's own dry run (lib/sequenceEngine
// previewEnrollmentSteps — proven in its own suites) is the one dependency
// mocked, so its call shape is pinned here; the workflow branch's reads are
// answered by statement identity.
'use strict';

jest.mock('../lib/sequenceEngine', () => ({ previewEnrollmentSteps: jest.fn() }));
const engine = require('../lib/sequenceEngine');
const P = require('../lib/caseyCardPreview');
const cards = require('../services/casey/cards');
const { answerOptout } = require('./helpers/optoutFake');

const WF = { id: 4, name: 'Contact Intake Sequence', active: 1, current_version: 2, draft_version: 3 };
const STEPS_V2 = [
  { step_number: 1, type: 'internal_function', label: null, config: JSON.stringify({ function_name: 'lookup_contact', params: { contact_id: '{{init.contact_id}}' }, set_vars: {} }) },
  { step_number: 2, type: 'internal_function', label: 'Welcome', config: { function_name: 'send_email', params: { to: '{{contacts.contact_email}}', subject: 'Welcome, {{contacts.contact_fname}}', html: '<p>Hi {{contacts.contact_fname}}, welcome.</p>' } } },
  { step_number: 3, type: 'internal_function', label: null, config: JSON.stringify({ function_name: 'wait_for', params: { hours: 2 } }) },
  { step_number: 4, type: 'internal_function', label: null, config: JSON.stringify({ function_name: 'send_sms', params: { to: '{{contacts.contact_phone}}', message: 'Hi {{contacts.contact_fname|default:there}}, following up.' } }) },
  { step_number: 5, type: 'webhook', label: 'Notify CRM', config: JSON.stringify({ method: 'POST', url: 'https://crm.example.test/hook' }) },
  { step_number: 6, type: 'custom_code', label: 'Score', config: JSON.stringify({ code: 'return 1;' }) },
];
function fakeDb(o = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, p) {
      calls.push({ sql, p });
      if (/FROM sequence_template_types WHERE type = \?/.test(sql)) return [o.types ? o.types.filter((t) => t.type === p[0]) : [{ type: p[0], active: 1 }]];
      if (/FROM sequence_templates WHERE type = \?/.test(sql)) return [o.byType && o.byType[p[0]] || []];
      if (/FROM sequence_templates WHERE id = \?/.test(sql)) return [[{ id: 16, name: 'No Show — Fallback (generic)', active: 1, current_version: 2 }, { id: 99, name: 'Old', active: 1, current_version: 1 }, { id: 20, name: 'Paused', active: 0, current_version: 3 }, { id: 21, name: 'Draft only', active: 1, current_version: 0 }].filter((t) => t.id === Number(p[0])).map((t) => ({ ...t, ...(o.tpl || {}) }))];
      if (/FROM workflows WHERE id = \?/.test(sql)) return [Number(p[0]) === WF.id ? [{ ...WF, ...(o.wf || {}) }] : []];
      if (/FROM workflow_steps WHERE workflow_id = \? AND version = \?/.test(sql)) return [Number(p[1]) === 2 ? STEPS_V2 : Number(p[1]) === 3 ? STEPS_V2.slice(0, 1) : []];
      if (/FROM contacts WHERE contact_id IN/.test(sql)) return [[{ contact_id: 4351, contact_name: 'Heath D. Schmidt', contact_kind: 'person' }]];
      const r = answerOptout(sql, p, { contacts: [], phones: [], emails: [], states: [], topics: [] });
      if (r) return r;
      throw new Error(`unscripted ${sql}`);
    },
  };
}
const step = (o) => ({ step_no: 1, method: 'POST', path: '/sequences/enroll', body: JSON.stringify({ contact_id: 4351, template_id: 16, trigger_data: { appt_id: 7 } }), path_sent: null, body_sent: null, status: 'pending', ...o });
const ENGINE_OUT = {
  template: { id: 16, name: 'No Show — Fallback (generic)', type: 'no_show' }, version: 2, contact_id: 4351, trigger_data: { appt_id: 7 }, enrollment_verdict: 'would_proceed', template_condition_error: null,
  steps: [
    { step_id: 1, step_number: 1, action_type: 'internal_function', computed_time: '2026-12-02T14:05:00.000Z', would_skip: null, resolved_config: { function_name: 'send_sms', params: { to: '2485550100', message: 'Hi Heath, this is a message from the firm.' } }, unresolved: [] },
    { step_id: 2, step_number: 2, action_type: 'internal_function', computed_time: '2026-12-02T16:05:00.000Z', would_skip: 'step_condition_failed', resolved_config: { function_name: 'send_sms', params: { to: '2485550100', message: 'Following up.' } }, unresolved: ['trigger_data.x'] },
    { step_id: 3, step_number: 3, action_type: 'internal_function', computed_time: null, timing_error: 'before_appt needs trigger_data.appt_time', resolved_config: { function_name: 'update_case', params: { case_id: 'MKKHP4AX', pipeline_phase: 'lost' } }, unresolved: [] },
    { step_id: 4, step_number: 4, action_type: 'internal_function', computed_time: '2026-12-03T14:00:00.000Z', would_skip: null, condition_error: 'unknown column', resolved_config: { function_name: 'send_email', params: { to: 'h@example.test', subject: 'We missed you', text: 'Hi Heath, '.padEnd(300, 'x') } }, unresolved: [] },
    { step_id: 5, step_number: 5, action_type: 'start_workflow', computed_time: '2026-12-03T14:00:00.000Z', would_skip: null, resolved_config: { workflow_id: 4 }, unresolved: [] },
  ],
};

beforeEach(() => { engine.previewEnrollmentSteps.mockReset(); });

describe('a sequence enroll by template_id — the engine\'s dry run, published version, one line per step', () => {
  test('the call shape, the firm-local fire times, the exact text, skips and errors named, the verdict quiet when the enroll would proceed', async () => {
    engine.previewEnrollmentSteps.mockResolvedValue(ENGINE_OUT);
    const pv = await P.previewFor(fakeDb(), step());
    expect(engine.previewEnrollmentSteps).toHaveBeenCalledWith(expect.anything(), { template_id: 16, contact_id: 4351, trigger_data: { appt_id: 7 }, version: 'published' });   // what an enroll RUNS, never the editor's draft
    expect(pv.kind).toBe('sequence');
    expect(pv.error).toBeNull();
    expect(pv.title).toBe('No Show — Fallback (generic) (template #16, v2)');
    expect(pv.lines).toEqual([
      { n: 1, when: 'Wed Dec 2, 9:05 AM', what: 'text to 2485550100: Hi Heath, this is a message from the firm.', skip: null },   // 14:05Z = 9:05 AM in America/Detroit (EST)
      { n: 2, when: 'Wed Dec 2, 11:05 AM', what: 'text to 2485550100: Following up. (unresolved: trigger_data.x)', skip: 'step condition failed' },
      { n: 3, when: 'timing error: before_appt needs trigger_data.appt_time', what: 'update_case (case_id, pipeline_phase)', skip: null },
      { n: 4, when: 'Thu Dec 3, 9:00 AM', what: `email to h@example.test — subject: We missed you — ${'Hi Heath, '.padEnd(300, 'x')}`, skip: 'condition error: unknown column' },   // the body in FULL (review r1: nothing else on the card shows it)
      { n: 5, when: 'Thu Dec 3, 9:00 AM', what: 'start workflow #4', skip: null },
    ]);
    expect(pv.note).toBe('Times are from now, as the engine would schedule them; the text is resolved against this contact.');
  });
  test('an engine verdict other than would_proceed is said up front, with the template condition\'s error', async () => {
    engine.previewEnrollmentSteps.mockResolvedValue({ ...ENGINE_OUT, enrollment_verdict: 'would_cancel_at_first_step (template condition failed)', template_condition_error: 'case closed' });
    const pv = await P.previewFor(fakeDb(), step());
    expect(pv.note).toMatch(/^Engine verdict: would cancel at first step \(template condition failed\) — case closed\. Times are from now/);
  });
  test('the engine throwing is SHOWN as the step\'s preview error, never hidden; the route\'s own refusals (no such template, inactive, never published) are the error BEFORE the engine; a string contact_id / template_id is accepted, a reference or junk is refused before the engine', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      engine.previewEnrollmentSteps.mockRejectedValue(new Error('resolver exploded'));
      expect(await P.previewFor(fakeDb(), step({ body: JSON.stringify({ contact_id: '4351', template_id: '99' }) }))).toEqual({ kind: 'sequence', title: null, lines: [], note: null, error: 'could not be previewed: resolver exploded' });
      expect(engine.previewEnrollmentSteps).toHaveBeenCalledWith(expect.anything(), { template_id: 99, contact_id: 4351, trigger_data: {}, version: 'published' });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/preview failed for step 1: resolver exploded/));
      engine.previewEnrollmentSteps.mockClear();
      expect((await P.previewFor(fakeDb(), step({ body: JSON.stringify({ contact_id: 4351, template_id: 77 }) }))).error).toBe('no sequence template #77: the enroll would be refused');
      expect(await P.previewFor(fakeDb(), step({ body: JSON.stringify({ contact_id: 4351, template_id: 20 }) }))).toEqual({ kind: 'sequence', title: 'Paused (template #20)', lines: [], note: null, error: 'template #20 is inactive: the enroll would be refused' });   // review r1: the engine throws "is inactive" → a 500 at Approve
      expect((await P.previewFor(fakeDb(), step({ body: JSON.stringify({ contact_id: 4351, template_id: 21 }) }))).error).toBe('template #21 was never published: the enroll would be refused');
      expect(engine.previewEnrollmentSteps).not.toHaveBeenCalled();
      expect((await P.previewFor(fakeDb(), step({ body: JSON.stringify({ contact_id: '$1.contact_id', template_id: 16 }) }))).error).toMatch(/filled from an earlier step/);
      expect((await P.previewFor(fakeDb(), step({ body: JSON.stringify({ contact_id: 'abc', template_id: 16 }) }))).error).toMatch(/contact_id is not a contact id/);
      expect((await P.previewFor(fakeDb(), step({ body: JSON.stringify({ contact_id: 4351, template_id: 0 }) }))).error).toMatch(/template_id is not a template id/);
      expect((await P.previewFor(fakeDb(), step({ body: JSON.stringify({ contact_id: 4351 }) }))).error).toMatch(/template_id is not a template id/);
      expect(engine.previewEnrollmentSteps).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });
});

describe('a sequence enroll by template_type — the engine picks at run time: candidates listed, the wording honestly not previewed', () => {
  test('the type row first, as the engine checks it (unknown / inactive → the error), the value UNTRIMMED as the route hands it on; then the active, published templates of the type; none → the enroll would fail', async () => {
    const db = fakeDb({ byType: { no_show: [{ id: 16, name: 'No Show — Fallback (generic)' }, { id: 19, name: 'No Show — Consult' }] } });
    const pv = await P.previewFor(db, step({ body: JSON.stringify({ contact_id: 4351, template_type: 'no_show' }) }));
    expect(pv).toEqual({
      kind: 'sequence', title: 'a "no_show" sequence — chosen by the engine when this runs',
      lines: [{ n: 1, when: null, what: 'candidate: No Show — Fallback (generic) (template #16)', skip: null }, { n: 2, when: null, what: 'candidate: No Show — Consult (template #19)', skip: null }],
      note: 'The engine picks ONE of these by its rules for the type and the trigger data; the wording cannot be previewed here — ask Casey to enroll by template id to see it first.', error: null,
    });
    expect(db.calls[0].sql).toMatch(/FROM sequence_template_types WHERE type = \?/);
    expect(db.calls[1].sql).toMatch(/active = 1 AND current_version > 0/);
    expect(db.calls[1].p).toEqual(['no_show']);
    expect(engine.previewEnrollmentSteps).not.toHaveBeenCalled();
    // untrimmed: ' no_show ' is what the route passes to enrollContact, and `WHERE type = ?` will not match it — the card says so
    const sp = fakeDb({ types: [{ type: 'no_show', active: 1 }] });
    expect((await P.previewFor(sp, step({ body: JSON.stringify({ contact_id: 4351, template_type: ' no_show ' }) }))).error).toBe('no sequence type " no_show ": the enroll would be refused');
    expect(sp.calls[0].p).toEqual([' no_show ']);
    expect((await P.previewFor(fakeDb({ types: [{ type: 'old', active: 0 }] }), step({ body: JSON.stringify({ contact_id: 4351, template_type: 'old' }) }))).error).toBe('sequence type "old" is inactive: the enroll would be refused');
    expect((await P.previewFor(fakeDb(), step({ body: JSON.stringify({ contact_id: 4351, template_type: 'none_such' }) }))).note).toBe('No active, published template has type "none_such": the enroll would fail.');
  });
});

describe('a workflow start — the steps of the version the start would run, as authored', () => {
  const start = (o) => step({ path: '/workflows/4/start', body: JSON.stringify({ contact_id: 4351 }), ...o });
  test('published by default: label or function per step, send_sms / send_email with their authored text and placeholders, webhook and custom code named; the note says placeholders fill at run time', async () => {
    const pv = await P.previewFor(fakeDb(), start());
    expect(pv.kind).toBe('workflow');
    expect(pv.error).toBeNull();
    expect(pv.title).toBe('Contact Intake Sequence (workflow #4, published v2)');
    expect(pv.lines).toEqual([
      { n: 1, when: null, what: 'lookup_contact (contact_id)', skip: null },
      { n: 2, when: null, what: 'email to {{contacts.contact_email}} — subject: Welcome, {{contacts.contact_fname}} — <p>Hi {{contacts.contact_fname}}, welcome.</p>', skip: null },
      { n: 3, when: null, what: 'wait_for (hours)', skip: null },
      { n: 4, when: null, what: 'text to {{contacts.contact_phone}}: Hi {{contacts.contact_fname|default:there}}, following up.', skip: null },
      { n: 5, when: null, what: 'webhook POST https://crm.example.test/hook', skip: null },
      { n: 6, when: null, what: 'Score — custom code', skip: null },
    ]);
    expect(pv.note).toBe('6 steps as authored; {{…}} placeholders fill at run time from the contact and the start data.');
  });
  test('the DRAFT when the path says ?use_draft=1|true or a WRAPPED body says use_draft:true (routes/workflows.js); a flat body\'s use_draft is start data, not a switch', async () => {
    for (const path of ['/workflows/4/start?use_draft=1', '/workflows/4/start?x=2&use_draft=true']) expect((await P.previewFor(fakeDb(), start({ path }))).title).toBe('Contact Intake Sequence (workflow #4, DRAFT v3)');
    expect((await P.previewFor(fakeDb(), start({ body: JSON.stringify({ init_data: { a: 1 }, use_draft: true }) }))).title).toMatch(/DRAFT v3/);
    expect((await P.previewFor(fakeDb(), start({ body: JSON.stringify({ use_draft: true }) }))).title).toMatch(/published v2/);
    expect((await P.previewFor(fakeDb(), start({ path: '/workflows/4/start?use_draft=0' }))).title).toMatch(/published v2/);
    expect((await P.previewFor(fakeDb(), start({ path: '/workflows/4/start?use_draft=1' }))).lines).toHaveLength(1);
  });
  test('refusals the route would make are shown as errors: no such workflow, never published, no draft; an inactive workflow is flagged in the title', async () => {
    expect((await P.previewFor(fakeDb(), start({ path: '/workflows/77/start' }))).error).toBe('no workflow #77');
    expect((await P.previewFor(fakeDb({ wf: { current_version: 0 } }), start())).error).toBe('this workflow was never published: the start would be refused');
    expect((await P.previewFor(fakeDb({ wf: { draft_version: null } }), start({ path: '/workflows/4/start?use_draft=1' }))).error).toBe('this workflow has no draft to run');
    expect((await P.previewFor(fakeDb({ wf: { active: 0 } }), start())).title).toBe('Contact Intake Sequence (workflow #4, published v2) — INACTIVE: the start would be refused');
    expect((await P.previewFor(fakeDb(), start({ path: '/workflows/$1.id/start' }))).error).toMatch(/filled from an earlier step/);
    expect((await P.previewFor(fakeDb(), start({ path: '/workflows/abc/start' }))).error).toBe('the path does not name a workflow id');
  });
  test('a db failure is the step\'s preview error, logged, never thrown', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await P.previewFor({ async query() { throw new Error('db down'); } }, start())).toEqual({ kind: 'workflow', title: null, lines: [], note: null, error: 'could not be previewed: db down' });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/preview failed for step 1: db down/));
    } finally { warn.mockRestore(); }
  });
});

describe('previewFor / withPreviews — which steps', () => {
  test('only an enroll or a start (case-insensitive, a trailing slash tolerated; path_sent wins); anything else null', async () => {
    engine.previewEnrollmentSteps.mockResolvedValue(ENGINE_OUT);
    expect(await P.previewFor(fakeDb(), step({ path: '/api/tasks', body: '{"title":"t"}' }))).toBeNull();
    expect(await P.previewFor(fakeDb(), step({ path: '/api/mail/send', body: '{"to":["a@x.test"]}' }))).toBeNull();
    expect(await P.previewFor(fakeDb(), step({ path: '/sequences/enrollments/5/cancel' }))).toBeNull();
    expect((await P.previewFor(fakeDb(), step({ path: '/Sequences/Enroll/' }))).kind).toBe('sequence');
    expect((await P.previewFor(fakeDb(), step({ path: '/api/tasks', path_sent: '/workflows/4/start', body_sent: '{}' }))).kind).toBe('workflow');
    // review r1: api_write keeps a trailing slash and appends the query AFTER it — the query is split off first, then the slash
    expect((await P.previewFor(fakeDb(), step({ path: '/workflows/4/start/?use_draft=1', body: '{}' }))).title).toBe('Contact Intake Sequence (workflow #4, DRAFT v3)');
    expect((await P.previewFor(fakeDb(), step({ path: '/Workflows/4/Start/?a=1', body: '{}' }))).title).toBe('Contact Intake Sequence (workflow #4, published v2)');
    expect((await P.previewFor(fakeDb(), step({ path: '/sequences/enroll/?x=1', body: JSON.stringify({ contact_id: 4351, template_id: 20 }) }))).error).toMatch(/inactive/);
  });
  test('a preview is bounded: past PREVIEW_TIMEOUT_MS the step reads "could not be previewed in time", the engine\'s late answer is dropped', async () => {
    jest.useFakeTimers();
    try {
      let settle; engine.previewEnrollmentSteps.mockReturnValue(new Promise((r) => { settle = r; }));
      const pending = P.previewFor(fakeDb(), step());
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();   // the template row read, then the engine call, then the race is set up
      jest.advanceTimersByTime(P.PREVIEW_TIMEOUT_MS + 1);
      const pv = await pending;
      const LATE = { kind: 'sequence', title: null, lines: [], note: null, error: `could not be previewed in time (${Math.round(P.PREVIEW_TIMEOUT_MS / 1000)} s per step, ${Math.round(P.CARD_PREVIEW_BUDGET_MS / 1000)} s per card)` };
      expect(pv).toEqual(LATE);
      settle(ENGINE_OUT);   // late: nothing happens
      expect(P.PREVIEW_TIMEOUT_MS).toBe(8000);
      expect(P.CARD_PREVIEW_BUDGET_MS).toBe(12000);
      // the CARD's budget (review r2): a step may wait at most what is left of it, so five slow steps cannot hold the card 40 s
      engine.previewEnrollmentSteps.mockReturnValue(new Promise(() => {}));
      const short = P.previewFor(fakeDb(), step(), { budgetMs: 1500 });
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      jest.advanceTimersByTime(1501);
      expect(await short).toEqual(LATE);
      const none = P.previewFor(fakeDb(), step(), { budgetMs: -5 });   // the budget is spent: the step answers at once
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      jest.advanceTimersByTime(1);
      expect(await none).toEqual(LATE);
    } finally { jest.useRealTimers(); }
  });
  test('withPreviews hands each step what is left of ONE card deadline', async () => {
    jest.useFakeTimers();
    try {
      engine.previewEnrollmentSteps.mockReturnValue(new Promise(() => {}));   // every step hangs
      const card = { id: 9, status: 'proposed', steps: [step(), step({ step_no: 2 }), step({ step_no: 3 })] };
      const pending = P.withPreviews(fakeDb(), card);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      jest.advanceTimersByTime(P.PREVIEW_TIMEOUT_MS + 1);          // step 1: its own 8 s
      for (let i = 0; i < 8; i++) await Promise.resolve();
      jest.advanceTimersByTime(P.CARD_PREVIEW_BUDGET_MS - P.PREVIEW_TIMEOUT_MS + 1);   // step 2: the 4 s left of the card's 12 s
      for (let i = 0; i < 8; i++) await Promise.resolve();
      jest.advanceTimersByTime(1);                                 // step 3: nothing left
      const out = await pending;
      expect(out.steps.map((s) => s.preview && s.preview.error)).toEqual(Array(3).fill(expect.stringMatching(/^could not be previewed in time/)));
    } finally { jest.useRealTimers(); }
  });
  test('withPreviews: pending steps of an OPEN card only (a settled step\'s ledger says what ran; a closed card\'s pending steps never run); the input is not mutated', async () => {
    engine.previewEnrollmentSteps.mockResolvedValue(ENGINE_OUT);
    const card = { id: 9, status: 'approved', steps: [step({ status: 'applied' }), step({ step_no: 2 }), step({ step_no: 3, path: '/api/tasks', body: '{"title":"t"}' })] };
    const out = await P.withPreviews(fakeDb(), card);
    expect(out.steps.map((s) => s.preview ? s.preview.kind : null)).toEqual([null, 'sequence', null]);
    expect(card.steps[1]).not.toHaveProperty('preview');
    expect((await P.withPreviews(fakeDb(), { ...card, status: 'declined' })).steps.every((s) => !s.preview)).toBe(true);
    expect((await P.withPreviews(fakeDb(), { ...card, status: 'resumed' })).steps.every((s) => !s.preview)).toBe(true);
    expect(await P.withPreviews(fakeDb(), null)).toBeNull();
    expect(P.OPEN_CARD).toEqual(cards.OPEN);   // the one vocabulary
  });
  test('cards.presentFor carries the preview beside the content block and the names (the one owner read)', async () => {
    engine.previewEnrollmentSteps.mockResolvedValue(ENGINE_OUT);
    const out = await cards.presentFor(fakeDb(), { id: 9, status: 'proposed', steps: [step()] });
    expect(out.steps[0].content.fields.map((f) => f.label)).toEqual(['Contact', 'Sequence template', 'Trigger data']);
    expect(out.steps[0].names).toEqual([{ kind: 'contact', label: 'Contact', id: 4351, name: 'Heath D. Schmidt', from: 'contact_id' }]);
    expect(out.steps[0].preview.title).toBe('No Show — Fallback (generic) (template #16, v2)');
    expect(out.steps[0]).not.toHaveProperty('optout');
  });
});

describe('describe — one line per step config', () => {
  test('the shapes the engines store', () => {
    expect(P.describe('internal_function', { function_name: 'send_sms', params: { message: 'hi' } }, null)).toBe('text: hi');
    expect(P.describe('internal_function', { function_name: 'send_sms', params: {} }, null)).toBe('text: (no message)');
    expect(P.describe('internal_function', { function_name: 'send_email', params: { subject: 's' } }, 'Lbl')).toBe('email — subject: s');
    expect(P.describe('internal_function', { function_name: 'noop' }, 'Lbl')).toBe('Lbl — noop');
    expect(P.describe('webhook', { method: 'GET', url: 'https://x' }, null)).toBe('webhook GET https://x');
    expect(P.describe('start_workflow', { workflow_id: 9 }, null)).toBe('start workflow #9');
    expect(P.describe('custom_code', {}, null)).toBe('custom code');
    expect(P.describe('task', null, null)).toBe('task');
    expect(P.describe(undefined, 'not an object', null)).toBe('step');
    expect(P.describe('internal_function', { function_name: 'send_sms', params: { message: 'x'.repeat(2500) } }, null)).toBe(`text: ${'x'.repeat(P.TEXT_MAX)}… [cut: 2500 chars in all]`);   // a cut is MARKED
    expect(P.TEXT_MAX).toBe(2000);
    expect(P.describe('internal_function', { function_name: 'send_mms', params: { to: '2485550100', text: 'see attached', attachment_url: 'https://x/a.pdf' } }, null)).toBe('picture message to 2485550100: see attached — attachment https://x/a.pdf');
    expect(P.describe('internal_function', { function_name: 'send_mms', params: {} }, null)).toBe('picture message: (no text)');
  });
  test('firmTime: the engine\'s ISO instant in the firm zone; junk passes through', () => {
    expect(P.firmTime('2026-07-04T16:30:00.000Z')).toBe('Sat Jul 4, 12:30 PM');   // EDT
    expect(P.firmTime(null)).toBeNull();
    expect(P.firmTime('nonsense')).toBe('nonsense');
  });
});
