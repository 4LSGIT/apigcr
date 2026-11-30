/**
 * tests/workflows.editorPane.test.js
 *
 * The right panel of public/automation/workflows.html shows what its state
 * says it shows. Three tabs (Edit Step / Test Step / Executions) share one
 * panel: the Edit and Test tabs render into #wf-editor-body, Executions into
 * #wf-tab-executions-body, and wfSwitchEditorTab is the one place that flips
 * the tab classes and the two bodies' display.
 *
 * WHAT WENT WRONG (found live 2026-11-30 — "the right panel sometimes shows
 * the wrong stuff when I select a new step")
 *   1. wfStepNew hand-toggled two of the three tab classes and never swapped
 *      the bodies. Clicked from the Executions tab: WF.tab said 'edit', the
 *      Executions list stayed on screen with BOTH tabs lit, and every step
 *      clicked after that rendered into the hidden editor body.
 *   2. wfSelectStep rendered into the hidden body when the Executions tab was
 *      up — a step click changed nothing visible.
 *   3. The Test tab with an unsaved new step showed the new-step form under
 *      the Test tab, with a Save button wfStepSave refuses on that tab.
 *   4. Coming back from Executions to Edit with an unsaved new step left the
 *      form on screen without its Save / Cancel foot.
 *   5. The previous step's scroll offset carried over, so a long form opened
 *      mid-way — at the same Error Policy block the last step ended on.
 *   6. After saving a NEW step, activeStepIdx was written but activeStepId
 *      was not, so the next steps reload (wfSyncActiveStep) could not re-derive
 *      the index and the selection stayed on whatever step held it.
 *   7. The oldest and likeliest: since S7.1 (2e60a49, 2026-08-18) the WF
 *      initializer's `tab: 'edit', editingNew: false, jsonMode: false` sat
 *      inside a trailing // comment, so WF.tab booted UNDEFINED and the first
 *      step click after a page load rendered the TESTER under the lit Edit tab
 *      (wfRenderEditor returns early on WF.tab !== 'edit'). Any tab click
 *      cured it, which is what made the whole family read as "sometimes".
 *      This is why the harness below builds WF from the SHIPPED literal — a
 *      hand-written `tab: 'edit'` is exactly how the first review of this suite
 *      missed it (Opus review r1, 2026-11-30).
 *   8. editingNew survived selectWorkflow / delete (wfClearEditor left it set),
 *      so the Test refusal fired over an empty placeholder.
 *
 * MECHANICS — same harness as workflows.reorder.state.test.js: the functions
 * under test are lifted from the shipped inline <script> by brace-matching and
 * run against a jsdom document holding the panel's real element ids. The
 * renderers (wfRenderEditor / wfRenderTester) are the REAL ones; only their
 * leaf collaborators (wfRenderConfigFields, renderWfCanvas, the executions
 * loader and poller, the API) are stubs.
 *
 *   npx jest tests/workflows.editorPane.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const HTML_PATH = path.join(__dirname, '..', 'public', 'automation', 'workflows.html');

// Lift a named function (plain or async) from the inline script by brace
// matching. Throws loudly on a rename or an unbalanced body.
function extractFn(src, name) {
  let start = src.indexOf(`async function ${name}(`);
  if (start === -1) start = src.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`workflows.html: function ${name} not found — did it get renamed?`);
  let depth = 0;
  let i = src.indexOf('{', start);
  for (; i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`workflows.html: unbalanced braces in ${name}`);
}

const HTML = fs.readFileSync(HTML_PATH, 'utf8');
const SCRIPT = HTML.match(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/)[1];

// The shipped `const WF = {…};` literal, brace-matched the same way — the
// harness seeds its state from THIS, never from a hand-written object.
function extractWfLiteral(src) {
  const start = src.indexOf('const WF = {');
  if (start === -1) throw new Error('workflows.html: `const WF = {` not found');
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return src.slice(src.indexOf('{', start), i + 1); }
  }
  throw new Error('workflows.html: unbalanced braces in the WF literal');
}
const WF_LITERAL = extractWfLiteral(SCRIPT);

// U1 (plain-English skin): the renderers read the label tables and the step
// headline helper — lifted with them so the shipped code runs as shipped.
const U1_TABLES = ['WF_STEP_TYPE_LABELS', 'WF_STRATEGY_LABELS', 'WF_STRATEGY_BADGES']
  .map((n) => (SCRIPT.match(new RegExp(`const ${n} = Object\\.freeze\\(\\{[\\s\\S]*?\\}\\);`)) || [''])[0])
  .map((src, i) => { if (!src) throw new Error('U1 table missing: ' + i); return src; }).join('\n');
const SOURCES = [
  U1_TABLES, extractFn(SCRIPT, 'trimUrl'), extractFn(SCRIPT, 'wfStepHeadline'),
  extractFn(SCRIPT, 'esc'),
  extractFn(SCRIPT, 'parseJson'),
  extractFn(SCRIPT, 'wfSelectStep'),
  extractFn(SCRIPT, 'wfClearEditor'),
  extractFn(SCRIPT, 'wfSwitchEditorTab'),
  extractFn(SCRIPT, 'wfRenderEditor'),
  extractFn(SCRIPT, 'wfRenderTester'),
  extractFn(SCRIPT, 'wfVarRowHTML'),
  extractFn(SCRIPT, 'wfSaveTesterState'),
  extractFn(SCRIPT, 'wfStepNew'),
  extractFn(SCRIPT, 'wfStepCancel'),
  extractFn(SCRIPT, 'wfStepSave'),
].join('\n\n');

// The panel's real skeleton: the three tabs, the two bodies, the foot — ids
// and initial display exactly as the page ships them.
const PANEL_HTML = `<body>
  <div class="editor-tabs">
    <button class="editor-tab active" id="wf-tab-edit"></button>
    <button class="editor-tab" id="wf-tab-test"></button>
    <button class="editor-tab" id="wf-tab-executions"></button>
  </div>
  <div class="editor-body" id="wf-editor-body"><div class="editor-placeholder"><p>Click a step to edit it.</p></div></div>
  <div class="editor-body" id="wf-tab-executions-body" style="display:none"></div>
  <div class="editor-foot" id="wf-editor-foot" style="display:none"></div>
</body>`;

function mkStep(id, n, label) {
  return { id, step_number: n, label, type: 'internal_function', config: { function_name: 'noop', params: {} }, error_policy: {} };
}

function makeHarness(opts = {}) {
  const dom = new JSDOM(PANEL_HTML);
  const { window } = dom;
  const d = window.document;
  const calls = { renderCanvas: 0, loadExecutions: 0, stopPolling: 0, swal: [], api: [] };

  // The page's own boot state (every key and value the shipped literal
  // declares), plus the one open workflow a test needs. Nothing about tabs or
  // editing is written here — if the literal loses `tab`, this harness boots
  // without it, as the page does.
  const WF = vm.runInNewContext(`(${WF_LITERAL})`);
  Object.assign(WF, {
    activeWfId: 47,
    activeWf: { test_input: null },
    steps: [mkStep(765, 1, 'Load the sender'), mkStep(766, 2, 'Find the case'), mkStep(767, 3, 'Compose')],
  });

  const ctx = vm.createContext({
    document: d,
    window, URL,
    console,
    WF,
    Swal: { fire: (...a) => { calls.swal.push(a[0]); return Promise.resolve(); } },
    renderWfCanvas: () => { calls.renderCanvas++; },
    wfRenderConfigFields: (type) => `<div id="e-config-area-stub" data-type="${type}"></div>`,
    wfUpdateCredWarning: () => {},
    loadWorkflowExecutions: () => { calls.loadExecutions++; },
    stopWfExecPolling: () => { calls.stopPolling++; },
    // wfStepSave collaborators
    wfFlushMoves: () => Promise.resolve(),
    wfGatherConfig: () => ({ function_name: 'noop', params: {} }),
    api: (url, method, body) => { calls.api.push({ url, method, body }); return Promise.resolve(opts.apiResult || {}); },
    loadWfSteps: () => { if (opts.stepsAfterSave) WF.steps = opts.stepsAfterSave; return Promise.resolve(); },
    loadWorkflows: () => Promise.resolve(),
  });
  vm.runInContext(SOURCES, ctx);

  const el = (id) => d.getElementById(id);
  return {
    WF, calls, d,
    call: (name, ...args) => vm.runInContext(name, ctx)(...args),
    state: () => ({
      tab: WF.tab,
      editorShown: el('wf-editor-body').style.display !== 'none',
      execShown: el('wf-tab-executions-body').style.display !== 'none',
      foot: el('wf-editor-foot').style.display,
      activeTabs: [...d.querySelectorAll('.editor-tab.active')].map(b => b.id.replace('wf-tab-', '')),
      // What the editor body actually holds: the new-step / edit form carries
      // the #e-label input; the tester carries the "Testing:" lead.
      hasEditForm: !!el('e-label'),
      editLabelValue: el('e-label') ? el('e-label').value : null,
      isTester: /Testing:/.test(el('wf-editor-body').textContent),
    }),
  };
}

// ────────────────────────────────────────────────────────────────
describe('Boot state', () => {
  test('the shipped WF literal declares the tab and editing flags as properties', () => {
    const WF = vm.runInNewContext(`(${WF_LITERAL})`);
    expect(WF).toMatchObject({ tab: 'edit', editingNew: false, jsonMode: false, activeStepIdx: null, activeStepId: null });
  });

  test('the first step click after a page load renders the editor, not the tester', () => {
    const h = makeHarness();
    h.call('wfSelectStep', 0);
    expect(h.state()).toMatchObject({ tab: 'edit', activeTabs: ['edit'], editLabelValue: 'Load the sender', isTester: false, foot: 'flex' });
  });
});

describe('Abandoning an unsaved new step', () => {
  test('clearing the editor (another workflow picked, this one deleted) forgets editingNew', () => {
    const h = makeHarness();
    h.call('wfStepNew');
    expect(h.WF.editingNew).toBe(true);
    h.call('wfClearEditor');   // what selectWorkflow / wfDelete / wfStepDelete call
    expect(h.WF.editingNew).toBe(false);
    // …so the Test tab is not refused over the placeholder,
    h.call('wfSwitchEditorTab', 'test');
    expect(h.state()).toMatchObject({ tab: 'test', activeTabs: ['test'] });
    expect(h.calls.swal).toHaveLength(0);
    // …and Executions → Edit does not bring a Save foot back under it.
    h.call('wfSwitchEditorTab', 'executions');
    h.call('wfSwitchEditorTab', 'edit');
    expect(h.state()).toMatchObject({ tab: 'edit', foot: 'none', hasEditForm: false });
  });
});

describe('Add Step from the Executions tab', () => {
  test('swaps the Executions list for the new-step form and lights only the Edit tab', () => {
    const h = makeHarness();
    h.call('wfSwitchEditorTab', 'executions');
    expect(h.state()).toMatchObject({ tab: 'executions', editorShown: false, execShown: true, activeTabs: ['executions'] });

    h.call('wfStepNew');
    expect(h.state()).toMatchObject({
      tab: 'edit',
      editorShown: true,
      execShown: false,
      activeTabs: ['edit'],
      foot: 'flex',
      hasEditForm: true,
    });
    expect(h.WF.editingNew).toBe(true);
    expect(h.WF.activeStepIdx).toBeNull();
    expect(h.WF.activeStepId).toBeNull();
    // Leaving Executions stops its poll, as a tab click does.
    expect(h.calls.stopPolling).toBeGreaterThan(0);
  });

  test('a step clicked afterwards is visible, not rendered into a hidden body', () => {
    const h = makeHarness();
    h.call('wfSwitchEditorTab', 'executions');
    h.call('wfStepNew');
    h.call('wfSelectStep', 2);
    expect(h.state()).toMatchObject({ tab: 'edit', editorShown: true, execShown: false, activeTabs: ['edit'], editLabelValue: 'Compose' });
    expect(h.WF).toMatchObject({ activeStepIdx: 2, activeStepId: 767, editingNew: false });
  });
});

describe('Clicking a step while the Executions tab is up', () => {
  test('switches to Edit Step and shows that step', () => {
    const h = makeHarness();
    h.call('wfSwitchEditorTab', 'executions');
    h.call('wfSelectStep', 1);
    expect(h.state()).toMatchObject({
      tab: 'edit', editorShown: true, execShown: false, activeTabs: ['edit'], foot: 'flex', editLabelValue: 'Find the case',
    });
    expect(h.WF).toMatchObject({ activeStepIdx: 1, activeStepId: 766 });
    expect(h.calls.stopPolling).toBeGreaterThan(0);
  });

  test('on the Edit tab a step click still renders the editor; on Test, the tester', () => {
    const h = makeHarness();
    h.call('wfSelectStep', 0);
    expect(h.state()).toMatchObject({ tab: 'edit', editLabelValue: 'Load the sender', isTester: false });
    h.call('wfSwitchEditorTab', 'test');
    h.call('wfSelectStep', 2);
    expect(h.state()).toMatchObject({ tab: 'test', activeTabs: ['test'], hasEditForm: false, isTester: true, foot: 'none' });
    expect(h.d.getElementById('wf-editor-body').textContent).toMatch(/Compose/);
  });
});

describe('Test tab with an unsaved new step', () => {
  test('is refused with a toast; the form and its Save foot stay', () => {
    const h = makeHarness();
    h.call('wfStepNew');
    h.d.getElementById('e-label').value = 'typed but not saved';
    h.call('wfSwitchEditorTab', 'test');
    expect(h.state()).toMatchObject({
      tab: 'edit', activeTabs: ['edit'], editorShown: true, foot: 'flex', editLabelValue: 'typed but not saved',
    });
    expect(h.calls.swal).toHaveLength(1);
    expect(h.calls.swal[0]).toMatchObject({ toast: true, icon: 'info' });
    expect(h.calls.swal[0].title).toMatch(/Save the new step first/);
  });

  test('a saved step still reaches the Test tab without a toast', () => {
    const h = makeHarness();
    h.call('wfSelectStep', 0);
    h.call('wfSwitchEditorTab', 'test');
    expect(h.state()).toMatchObject({ tab: 'test', isTester: true });
    expect(h.calls.swal).toHaveLength(0);
  });
});

describe('Executions and back with an unsaved new step', () => {
  test('restores the Save / Cancel foot and keeps what was typed', () => {
    const h = makeHarness();
    h.call('wfStepNew');
    h.d.getElementById('e-label').value = 'half done';
    h.call('wfSwitchEditorTab', 'executions');
    expect(h.state()).toMatchObject({ tab: 'executions', editorShown: false, foot: 'none' });
    h.call('wfSwitchEditorTab', 'edit');
    expect(h.state()).toMatchObject({ tab: 'edit', editorShown: true, execShown: false, foot: 'flex', editLabelValue: 'half done' });
    expect(h.WF.editingNew).toBe(true);
  });
});

describe('Scroll position', () => {
  test('a newly selected step opens at the top of its form', () => {
    const h = makeHarness();
    const body = h.d.getElementById('wf-editor-body');
    h.call('wfSelectStep', 0);
    body.scrollTop = 465;
    expect(body.scrollTop).toBe(465);   // jsdom stores the offset — the assertion below is not vacuous
    h.call('wfSelectStep', 1);
    expect(body.scrollTop).toBe(0);
  });

  test('Add Step opens at the top too', () => {
    const h = makeHarness();
    const body = h.d.getElementById('wf-editor-body');
    h.call('wfSelectStep', 0);
    body.scrollTop = 300;
    h.call('wfStepNew');
    expect(body.scrollTop).toBe(0);
  });
});

describe('Saving a new step', () => {
  test('anchors the selection by step id and renders the saved step', async () => {
    const saved = [mkStep(765, 1, 'Load the sender'), mkStep(766, 2, 'Find the case'), mkStep(767, 3, 'Compose'), mkStep(901, 4, 'Brand new')];
    const h = makeHarness({ apiResult: { stepNumber: 4 }, stepsAfterSave: saved });
    h.call('wfStepNew');
    // The form fields wfStepSave reads. wfRenderConfigFields is a stub here,
    // so the type select is added by hand with the value the real form holds.
    h.d.getElementById('wf-editor-body').insertAdjacentHTML('beforeend',
      '<select id="e-type"><option value="internal_function" selected>Internal Function</option></select>');
    h.d.getElementById('e-label').value = 'Brand new';
    await h.call('wfStepSave');

    expect(h.calls.api[0]).toMatchObject({ url: '/workflows/47/steps', method: 'POST' });
    expect(h.WF).toMatchObject({ editingNew: false, activeStepIdx: 3, activeStepId: 901 });
    expect(h.state()).toMatchObject({ tab: 'edit', editorShown: true, foot: 'flex', editLabelValue: 'Brand new' });
  });
});
