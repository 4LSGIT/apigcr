/**
 * tests/workflows.plainEnglish.test.js — the plain-English skin on the workflow
 * step editor (AUTO_UI U1, 2026-11-30).
 *
 * WHY: 47 published workflow versions, every one by IT; the editor spoke the
 * registry's dialect — `internal_function`, `evaluate_condition`, param names
 * as labels, `retry_then_abort`. The skin changes WORDS only: stored values,
 * option values, ids and the gather are byte-identical. These tests pin that:
 * the label a person reads, and the value the save still writes.
 *
 * The shipped functions are lifted by brace-matching (the editorPane pattern);
 * the humanizer is the shared /automation/fnPicker.js, read from disk.
 *
 *   npx jest tests/workflows.plainEnglish.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const HTML = read('public/automation/workflows.html');
const SCRIPT = HTML.match(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/)[1];
const FN_PICKER = read('public/automation/fnPicker.js');

function fnSrc(src, name) {
  const m = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(src);
  if (!m) throw new Error(`function ${name} not found`);
  let i = src.indexOf('{', m.index + m[0].length - 1);
  let paren = 0;
  for (let j = m.index + m[0].length - 1; j < src.length; j++) {
    if (src[j] === '(') paren++;
    else if (src[j] === ')' && --paren === 0) { i = src.indexOf('{', j); break; }
  }
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(m.index, j + 1);
  }
  throw new Error(`function ${name}: unbalanced`);
}
const constSrc = (src, name) => {
  const m = new RegExp(`const ${name} = [\\s\\S]*?\\n(?:\\}\\);|\\]\\);|\\};|\\];)\\n`).exec(src);
  if (!m) throw new Error(`const ${name} not found`);
  return m[0];
};

function harness() {
  const dom = new JSDOM('<!doctype html><body><div id="wf-editor-body"></div><div id="wf-editor-foot"></div></body>', { runScripts: 'outside-only' });
  const w = dom.window;
  w.eval(FN_PICKER);
  const ctx = vm.createContext({
    window: w, document: w.document, console, URL,   // trimUrl parses with the URL constructor
    ycHumanize: w.ycHumanize,
    WF: { steps: [], activeStepIdx: null, tab: 'edit', jsonMode: false, origConfig: null, origStepType: null },
    P: {}, FUNCTIONS: { workflow: ['send_email', 'noop'], meta: {} }, CREDENTIALS: { loaded: true, list: [] },
    wfRenderConfigFields: () => '<div id="e-config-area-stub"></div>', wfUpdateCredWarning() {}, buildFnOptions: () => '',
    wfRenderInternalFnBody: () => '',
  });
  vm.runInContext([
    fnSrc(SCRIPT, 'esc'), fnSrc(SCRIPT, 'trimUrl'),
    constSrc(SCRIPT, 'WF_STEP_TYPE_LABELS'), constSrc(SCRIPT, 'WF_STRATEGY_LABELS'), constSrc(SCRIPT, 'WF_STRATEGY_BADGES'),
    fnSrc(SCRIPT, 'wfStepHeadline'), fnSrc(SCRIPT, 'wfStepCardHTML'), fnSrc(SCRIPT, '_wfEdgeChip'),
    fnSrc(SCRIPT, 'wfRenderEditor'), fnSrc(SCRIPT, 'wfRenderParamField'),
  ].join('\n\n'), ctx);
  return { ctx, w, run: (c) => vm.runInContext(c, ctx) };
}

describe('ycHumanize (shared, /automation/fnPicker.js)', () => {
  test('registry names read as words; the firm\'s acronyms stay upper-case; odd input is safe', () => {
    const w = new JSDOM('<!doctype html>', { runScripts: 'outside-only' }).window;
    w.eval(FN_PICKER);
    const h = w.ycHumanize;
    expect(h('send_email')).toBe('Send email');
    expect(h('evaluate_condition')).toBe('Evaluate condition');
    expect(h('send_sms')).toBe('Send SMS');
    expect(h('send_mms')).toBe('Send MMS');
    expect(h('query_db')).toBe('Query DB');
    expect(h('query_ai')).toBe('Query AI');
    expect(h('create_cta')).toBe('Create CTA');
    expect(h('render_submission_pdf')).toBe('Render submission PDF');
    expect(h('contact_id')).toBe('Contact ID');
    expect(h('webhook_url')).toBe('Webhook URL');
    expect(h('recipient_contact_ids')).toBe('Recipient contact IDs');   // a plural acronym keeps its lower-case s
    expect(h('attachment_urls')).toBe('Attachment URLs');
    expect(h('sms')).toBe('SMS');
    expect(h('init_data')).toBe('Init data');
    expect(h('transform')).toBe('Transform');
    expect(h('')).toBe('');
    expect(h(null)).toBe('');
    expect(h(undefined)).toBe('');
    expect(h('already Human')).toBe('Already Human');
  });
});

describe('the step card', () => {
  test('a built-in action reads as words with the raw name beneath; webhook and code keep their shapes; the strategy badge reads as a sentence', () => {
    const { run } = harness();
    const card = (step, edges = []) => run(`wfStepCardHTML(${JSON.stringify(step)}, 0, ${JSON.stringify(edges)}, { known: new Set([1, 2, 3]), targets: new Map(), inbound: [], names: new Map([[2, 'Send email'], [3, 'Create task']]) })`);
    const fn = card({ id: 1, step_number: 1, type: 'internal_function', config: { function_name: 'evaluate_condition', params: {} }, error_policy: { strategy: 'retry_then_abort', max_retries: 2 } });
    expect(fn).toMatch(/step-label-main">Evaluate condition</);
    expect(fn).toMatch(/step-label-sub">evaluate_condition</);
    expect(fn).toMatch(/badge-abort" title="retry_then_abort">retries, then stops</);   // the raw strategy rides in the title
    const web = card({ id: 2, step_number: 2, type: 'webhook', config: { url: 'https://api.example.test/x', method: 'POST' }, error_policy: { strategy: 'abort' } });
    expect(web).toMatch(/step-label-main">api\.example\.test\/x</);
    expect(web).toMatch(/badge-abort" title="abort">stops on error</);
    const code = card({ id: 3, step_number: 3, type: 'custom_code', config: { code: 'x', code_mode: 'safe' }, error_policy: { strategy: 'retry_then_ignore' } });
    expect(code).toMatch(/step-label-main">Code \(safe\)</);
    expect(code).toMatch(/badge-retry" title="retry_then_ignore">retries, then continues</);
    // an authored label still wins the headline, the derived words drop to the sub line
    const labelled = card({ id: 4, step_number: 1, type: 'internal_function', label: 'Tell the client', config: { function_name: 'send_sms', params: { to: '+1' } }, error_policy: {} });
    expect(labelled).toMatch(/step-label-main">Tell the client</);
    expect(labelled).toMatch(/step-label-sub">Send SMS · send_sms · \+1</);   // the words, the raw name, the detail
  });

  test('a "goes to" chip names the target step beside its number; a dead target still reads as broken', () => {
    const { run } = harness();
    const chip = run(`_wfEdgeChip({ kind: 'step', step: 2, label: 'then' }, new Set([1, 2]), false, new Map([[2, 'Send email']]))`);
    expect(chip).toMatch(/<b>2<\/b> <span class="tg-name">Send email<\/span>/);
    const anon = run(`_wfEdgeChip({ kind: 'step', step: 2, label: 'then' }, new Set([1, 2]), false, new Map())`);
    expect(anon).toMatch(/<b>2<\/b>/);
    expect(anon).not.toMatch(/tg-name/);
    const dead = run(`_wfEdgeChip({ kind: 'step', step: 9, label: 'else' }, new Set([1, 2]), false, new Map())`);
    expect(dead).toMatch(/tg-bad/);
    const end = run(`_wfEdgeChip({ kind: 'end', label: 'then' }, new Set(), false, new Map())`);
    expect(end).toMatch(/<b>end<\/b>/);
  });
});

describe('the editor', () => {
  test('step types and error strategies read in plain English; their VALUES are the stored ones, unchanged', () => {
    const { run, w } = harness();
    run(`wfRenderEditor({ type: 'internal_function', config: { function_name: 'noop', params: {} }, error_policy: { strategy: 'retry_then_abort', max_retries: 3, backoff_seconds: 9 } })`);
    const typeOpts = [...w.document.querySelectorAll('#e-type option')].map((o) => [o.value, o.textContent, o.selected]);
    expect(typeOpts).toEqual([
      ['webhook', 'Call a URL (webhook)', false],
      ['internal_function', 'Built-in action', true],
      ['custom_code', 'Code (JavaScript)', false],
    ]);
    const stratOpts = [...w.document.querySelectorAll('#e-ep-strategy option')].map((o) => [o.value, o.textContent, o.selected]);
    expect(stratOpts).toEqual([
      ['ignore', 'Ignore the error and continue', false],
      ['abort', 'Stop the workflow', false],
      ['retry_then_ignore', 'Retry, then continue', false],
      ['retry_then_abort', 'Retry, then stop', true],
    ]);
    expect(w.document.getElementById('e-ep-retries').value).toBe('3');
    expect(w.document.getElementById('e-ep-backoff').value).toBe('9');
    // the gather reads these ids and values — unchanged
    expect(w.document.getElementById('e-type').value).toBe('internal_function');
    expect(w.document.getElementById('e-ep-strategy').value).toBe('retry_then_abort');
  });

  test('a param field is labelled in words with the raw name as a code hint; the control keeps its id', () => {
    const { run, w } = harness();
    w.document.getElementById('wf-editor-body').innerHTML =
      run(`wfRenderParamField({ name: 'contact_id', type: 'integer', required: true, description: 'Who to text.' }, 42, true)`) +
      run(`wfRenderParamField({ name: 'send_assignment_email', type: 'boolean', default: true }, undefined, true)`);
    const labels = [...w.document.querySelectorAll('label')].map((l) => l.textContent.replace(/\s+/g, ' ').trim());
    expect(labels[0]).toMatch(/^Contact ID \* ?contact_id$/);   // required → the asterisk
    expect(labels[1]).toMatch(/^Send assignment email send_assignment_email$/);
    expect(w.document.querySelector('label code.pname').textContent).toBe('contact_id');
    // .field label upper-cases its text; the hint must not — jsdom applies no text-transform, so the rule itself is pinned
    expect(HTML).toMatch(/\.field label code\.pname \{[^}]*text-transform: none;[^}]*letter-spacing: normal;/);
    expect(w.document.getElementById('e-pf-contact_id').value).toBe('42');
    expect(w.document.getElementById('e-pf-send_assignment_email').checked).toBe(true);
  });
});
