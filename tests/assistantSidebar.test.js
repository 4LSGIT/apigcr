'use strict';

// Casey v1's pane and service went at S6 (2026-11-24): the shell hosts /casey.html alone; the page's own tests are tests/caseyPage.test.js.

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const SHELL = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const MANAGER = fs.readFileSync(path.join(ROOT, 'public/automationManager.html'), 'utf8');

function fnSrc(src, name) {
  const match = new RegExp(`function\\s+${name}\\s*\\(`).exec(src);
  if (!match) throw new Error(`function ${name} not found`);
  const start = match.index;
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`function ${name} unbalanced`);
}

function assignedFnSrc(src, name) {
  const start = src.indexOf(`window.${name} = function`);
  if (start < 0) throw new Error(`window.${name} not found`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1) + ';';
  }
  throw new Error(`window.${name} unbalanced`);
}

describe('Ask Casey sidebar host', () => {
  test('there is exactly one stable assistant iframe and no workspace panel twin', () => {
    const doc = new JSDOM(SHELL).window.document;
    expect(doc.querySelectorAll('iframe[src="/casey.html"], iframe[data-src="/casey.html"]')).toHaveLength(1);
    expect(SHELL).not.toMatch(/assistant\.html/);   // S6: no v1 pane, no fallback
    expect(doc.getElementById('caseyFrame')).not.toBeNull();
    expect(doc.getElementById('assistantDiv')).toBeNull();
    expect(doc.getElementById('askCaseyOpen').textContent).toMatch(/Ask Casey/);
  });

  test('the frame loads /casey.html once, with no boot call and no fallback (S6: the only Casey); a second open never reloads it', async () => {
    const dom = new JSDOM('<!doctype html><body><iframe id="caseyFrame" data-src="/casey.html"></iframe></body>', { url: 'https://app.test/', runScripts: 'outside-only' });
    const w = dom.window;
    w.E = (id) => w.document.getElementById(id);
    w.matchMedia = () => ({ matches: false });
    w.caseySidebarPrior = null;
    const calls = [];
    w.apiSend = async (p) => { calls.push(p); return { status: 'success' }; };
    w.eval(`${fnSrc(SHELL, 'openCasey')}`);
    expect(w.openCasey()).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(w.E('caseyFrame').getAttribute('src')).toBe('/casey.html');
    expect(w.E('caseyFrame').hasAttribute('data-src')).toBe(false);
    expect(calls).toEqual([]);                                        // nothing asked: there is no choice to make
    expect(w.openCasey()).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(w.E('caseyFrame').getAttribute('src')).toBe('/casey.html');
  });

  test('collapse and expand reuse the iframe and never mutate the workspace URL', async () => {
    const dom = new JSDOM('<!doctype html><body><iframe id="caseyFrame" data-src="/casey.html"></iframe></body>', {
      url: 'https://app.test/?files=cCASE1234&open=file%3A0', runScripts: 'outside-only',
    });
    const w = dom.window;
    w.E = (id) => w.document.getElementById(id);
    w.matchMedia = () => ({ matches: false });
    w.caseySidebarPrior = null;
    w.document.body.classList.add('sidebar-skinny');
    w.eval(`${fnSrc(SHELL, 'openCasey')}\n${fnSrc(SHELL, 'closeCasey')}\n${fnSrc(SHELL, 'toggleCaseyExpanded')}`);
    const frame = w.E('caseyFrame');
    const before = w.location.href;
    // S6: the pane loads at once — no boot call, no choice, no apiSend needed (this bare window has none).
    expect(w.openCasey()).toBe(true);
    expect(frame.getAttribute('src')).toBe('/casey.html');
    expect(w.closeCasey()).toBe(true);
    expect(w.document.body.classList.contains('sidebar-skinny')).toBe(true);
    expect(w.openCasey({ expanded: true })).toBe(true);
    expect(w.E('caseyFrame')).toBe(frame);
    expect(frame.hasAttribute('data-src')).toBe(false);
    expect(w.document.body.classList.contains('casey-expanded')).toBe(true);
    expect(w.location.href).toBe(before);
  });

  test('the narrow collector parses the canonical URL and keeps display names outside it', () => {
    const dom = new JSDOM('<!doctype html><body><div id="tabOpenFiles"><div class="file-button" title="Ada Case"></div></div></body>', {
      url: 'https://app.test/', runScripts: 'outside-only',
    });
    const w = dom.window;
    w.currentOpenFilesUrl = () => 'https://app.test/?files=cCASE1234%7Edocuments%2Cp42&open=file%3A0&ask=drop-me';
    w.ycSubTab = { normalize: (rest) => rest };
    w.eval(assignedFnSrc(SHELL, 'ycAssistantContext'));
    expect(w.ycAssistantContext()).toEqual({
      snapshot: {
        v: 1,
        canonical_url: '/?files=cCASE1234%7Edocuments%2Cp42&open=file%3A0',
        files: [
          { kind: 'case', id: 'CASE1234', rest: 'documents' },
          { kind: 'contact', id: '42', rest: '' },
        ],
        active: { kind: 'file', index: 0, entity: { kind: 'case', id: 'CASE1234', rest: 'documents' } },
      },
      display_label: 'Ada Case',
    });
    expect(w.ycAssistantContext().snapshot.canonical_url).not.toContain('Ada');
  });

  test('on a firm page (launcher-nits L4a: ?open=firm:<slug>) the chip reads the page\'s label, and the snapshot passes the server\'s own check', () => {
    const dom = new JSDOM('<!doctype html><body><div id="tabOpenFiles"></div></body>', { url: 'https://app.test/', runScripts: 'outside-only' });
    const w = dom.window;
    w.currentOpenFilesUrl = () => 'https://app.test/?open=firm%3Aops~moreAutomations~workflows';
    w.ycSubTab = { normalize: (rest) => rest };
    w.ycLauncher = { effectiveRegistry: () => [{ id: 'cases', label: 'Cases' }, { id: 'firm:ops', label: 'Operations' }] };
    w.eval(assignedFnSrc(SHELL, 'ycAssistantContext'));
    const ctx = w.ycAssistantContext();
    expect(JSON.parse(JSON.stringify(ctx.snapshot.active))).toEqual({ kind: 'workspace', tab: 'firm:ops', rest: 'moreAutomations~workflows' });
    expect(ctx.display_label).toBe('Operations');
    const snap = JSON.parse(JSON.stringify(ctx.snapshot));
    w.ycLauncher = { effectiveRegistry: () => [] };          // a page the launcher no longer lists: the generic label
    expect(w.ycAssistantContext().display_label).toBe('Current workspace');
  });

  test('launcher-nits C2: the Automations / Court Review chip reads the rest, under any drill head', () => {
    const dom = new JSDOM('<!doctype html><body><div id="tabOpenFiles"></div></body>', { url: 'https://app.test/', runScripts: 'outside-only' });
    const w = dom.window;
    w.ycSubTab = { normalize: (rest) => rest };
    w.ycLauncher = { effectiveRegistry: () => [{ id: 'firm:more', label: 'More Features' }, { id: 'moreAutomations', label: 'Automations' }] };
    w.eval(assignedFnSrc(SHELL, 'ycAssistantContext'));
    for (const [open, label] of [['firm%3Amore~moreAutomations~courtReview', 'Automations → Court Review'], ['tabPanel~moreAutomations', 'Automations'], ['tabMore~moreAutomations~courtReview', 'Automations → Court Review']]) {
      w.currentOpenFilesUrl = () => 'https://app.test/?open=' + open;
      expect([open, w.ycAssistantContext().display_label]).toEqual([open, label]);
    }
  });

  test('workspace URL synchronization refreshes the long-lived assistant chip', () => {
    const sync = fnSrc(SHELL, 'syncWorkspaceUrl');
    expect(sync).toContain('history.replaceState(null, "", currentOpenFilesUrl())');
    expect(sync).toContain('frame.contentWindow.ycAssistantRefreshContext');
    expect(sync.indexOf('history.replaceState')).toBeLessThan(sync.indexOf('ycAssistantRefreshContext'));
  });


  test('mobile uses the same host as a full-width sheet', () => {
    expect(SHELL).toMatch(/body\.casey-sidebar-open #appSidebar \{ transform: translateX\(0\); width: 100vw !important; \}/);
  });
});

describe('Automations deep-link rest tokens (the manager bridge; URL-driven since Casey v2 S6d)', () => {
  test('the manager takes the held rest at boot through the one parser; no warm bridge, no readiness handshake remains (S6d-1)', () => {
    expect(MANAGER).toContain('const held = window.ycSubTab ? ycSubTab.leaf.take() : null;');
    expect(MANAGER).toContain('const parsed = page ? parseRecordRest(held) : null;');
    expect(MANAGER).not.toContain('ASSISTANT_DESTINATION_BY_SUB');
    expect(MANAGER).not.toContain('ycAssistantOpenDestination');
    expect(MANAGER).not.toContain('ycAssistantChildReady');
    expect(MANAGER).not.toContain('notifyAssistantDestinationReady');
    for (const gone of ['YC_ASSISTANT_DESTINATIONS', 'ycAssistantNavigate', 'ycAssistantChildReady', 'assistantNavigationPending']) {
      expect(SHELL).not.toContain(gone);
    }
  });

  test('parseRecordRest accepts only its narrow token grammar (the one parser; URL-driven since S6d-1, RECORD_KINDS since AUTO_UI S1)', () => {
    const dom = new JSDOM('<!doctype html>', { runScripts: 'outside-only' });
    const w = dom.window;
    const subPages = MANAGER.slice(MANAGER.indexOf('const SUB_PAGES = ['), MANAGER.indexOf('// ── Shell state'));
    const map = MANAGER.slice(MANAGER.indexOf('// ── Record grammar (AUTO_UI S1'), MANAGER.indexOf('// ── Workspace URL: this page'));
    w.eval(`${subPages}\n${map}\nwindow.parse_ = parseRecordRest;`);
    // `<sub>~<id>` → the id with the pane's PRIMARY record kind (never an execution —
    // the 2026-10-22 bug: an id opened execution #56)
    expect(w.parse_('workflows~61')).toEqual({ pageId: 'workflows', id: 61, record: 'workflow' });
    expect(w.parse_('hooks~43')).toEqual({ pageId: 'hooks', id: 43, record: 'hook' });
    expect(w.parse_('scheduledJobs~5')).toEqual({ pageId: 'scheduledJobs', id: 5, record: 'job' });
    expect(w.parse_('triggers~5')).toEqual({ pageId: 'triggers', id: 5, record: 'rule' });
    expect(w.parse_('courtReview')).toEqual({ pageId: 'courtReview', id: null });
    expect(w.parse_('triggers')).toEqual({ pageId: 'triggers', id: null });
    // A sub-page with no record kinds takes only its bare id; malformed ids and unknown tokens fail closed.
    expect(w.parse_('courtReview~5')).toBe(null);
    expect(w.parse_('workflows~61x')).toBe(null);
    expect(w.parse_('workflows~')).toBe(null);
    expect(w.parse_('evil~1')).toBe(null);
    expect(w.parse_('')).toBe(null);
    expect(w.parse_(null)).toBe(null);
    // A17.7: a closed SECONDARY record kind — `execution` is the workflows pane's,
    // `enrollment` the sequences pane's, and only theirs; anything else fails closed.
    expect(w.parse_('workflows~77~execution')).toEqual({ pageId: 'workflows', id: 77, record: 'execution' });
    expect(w.parse_('workflows~77~evil')).toBe(null);
    // AUTO_UI S1: a hook delivery has a URL form too (RECORD_KINDS.hooks.secondary); a job has none
    expect(w.parse_('hooks~77~execution')).toEqual({ pageId: 'hooks', id: 77, record: 'execution' });
    expect(w.parse_('scheduledJobs~7~execution')).toBe(null);
    expect(w.parse_('workflows~77~execution~x')).toBe(null);
    expect(w.parse_('sequences~812~enrollment')).toEqual({ pageId: 'sequences', id: 812, record: 'enrollment' });
    expect(w.parse_('sequences~812~execution')).toBe(null);
    expect(w.parse_('workflows~812~enrollment')).toBe(null);
    expect(w.parse_('hooks~812~enrollment')).toBe(null);
    dom.window.close();
  });

  test('a cold manager queues the same secondary-record payload through the one parser', () => {
    const dom = new JSDOM('<!doctype html>', { runScripts: 'outside-only' });
    const w = dom.window;
    const subPages = MANAGER.slice(MANAGER.indexOf('const SUB_PAGES = ['), MANAGER.indexOf('// ── Shell state'));
    const map = MANAGER.slice(MANAGER.indexOf('// ── Record grammar (AUTO_UI S1'), MANAGER.indexOf('// ── Workspace URL: this page'));
    w.eval(`${subPages}\n${map}\nvar pendingFocus = {}; var held = null;\n` +
      'var ycSubTab = { leaf: { take: () => held } };\n' + fnSrc(MANAGER, 'wsBootSubPage') +
      '\nwindow.boot_ = (rest) => { held = rest; pendingFocus = {}; const page = wsBootSubPage(); return [page, pendingFocus]; };');
    expect(w.boot_('workflows~77~execution')).toEqual(['workflows', { workflows: { id: 77, record: 'execution' } }]);
    expect(w.boot_('workflows~61')).toEqual(['workflows', { workflows: { id: 61, record: 'workflow' } }]);
    expect(w.boot_('workflows~61~evil')).toEqual(['workflows', {}]);
    expect(w.boot_('sequences~812~enrollment')).toEqual(['sequences', { sequences: { id: 812, record: 'enrollment' } }]);
    expect(w.boot_('workflows~812~enrollment')).toEqual(['workflows', {}]);
    // The DEFAULT record kind is the sub-page's PRIMARY record, never an
    // execution (the 2026-10-22 bug: an id opened execution #56) — every sub-page.
    expect(w.boot_('hooks~43')).toEqual(['hooks', { hooks: { id: 43, record: 'hook' } }]);
    expect(w.boot_('scheduledJobs~5')).toEqual(['scheduledJobs', { scheduledJobs: { id: 5, record: 'job' } }]);
    expect(w.boot_('sequences~12')).toEqual(['sequences', { sequences: { id: 12, record: 'sequence' } }]);
    dom.window.close();
  });

  test('the boot block switches to the held sub-page AND drains its queued focus — the one path a cold deep link takes', () => {
    const bootStart = MANAGER.indexOf('// ── Boot ───');
    const boot = MANAGER.slice(bootStart, MANAGER.indexOf('</script>', bootStart));
    expect(boot).toContain('const bootPage = wsBootSubPage();');
    const dom = new JSDOM('<!doctype html>', { runScripts: 'outside-only' });
    const w = dom.window;
    w.calls = [];
    w.eval('function renderShellStructure() { calls.push(["render"]); }\nfunction wsBootSubPage() { calls.push(["boot"]); return "workflows"; }\n' +
      'function switchSubPage(id) { calls.push(["switch", id]); }\nfunction drainPendingFocus(id) { calls.push(["drain", id]); }\n' + boot);
    expect(w.calls).toEqual([['render'], ['boot'], ['switch', 'workflows'], ['drain', 'workflows']]);
    dom.window.close();
  });

  test('drainPendingFocus hands the queued payload to the pane\'s onFocusRecord UNCHANGED (record kind included), once, and drops it on a tab switch', () => {
    const dom = new JSDOM('<!doctype html><body><iframe id="subpage-workflows"></iframe></body>', { runScripts: 'outside-only' });
    const w = dom.window;
    w.got = [];
    w.document.getElementById('subpage-workflows').contentWindow.onFocusRecord = (payload) => w.got.push(payload);
    w.eval('var pendingFocus = { workflows: { id: 77, record: "execution" } }; var activeSubPageId = "workflows";\n' + fnSrc(MANAGER, 'drainPendingFocus'));
    w.eval('drainPendingFocus("workflows")');
    expect(w.got).toEqual([{ id: 77, record: 'execution' }]);
    expect(w.eval('Object.keys(pendingFocus)')).toEqual([]);
    // a second drain with nothing queued is a no-op; a payload for a tab the user left is dropped, not delivered
    w.eval('drainPendingFocus("workflows")');
    w.eval('pendingFocus.workflows = { id: 1, record: "workflow" }; activeSubPageId = "hooks"; drainPendingFocus("workflows")');
    expect(w.got).toHaveLength(1);
    expect(w.eval('Object.keys(pendingFocus)')).toEqual([]);
    dom.window.close();
  });

  test('the workflows pane opens an execution-record payload in its execution viewer', () => {
    const PANE = fs.readFileSync(path.join(ROOT, 'public/automation/workflows.html'), 'utf8');
    const start = PANE.indexOf('window.onFocusRecord = (payload) => {');
    const src = PANE.slice(start, PANE.indexOf('};', start) + 2);
    const dom = new JSDOM('<!doctype html>', { runScripts: 'outside-only' });
    const w = dom.window;
    w.calls = [];
    w.eval('function selectWorkflow(id) { calls.push(["workflow", id]); }\nfunction viewWorkflowExecution(id) { calls.push(["execution", id]); }\n' + src);
    w.onFocusRecord({ id: 77, record: 'execution' });
    w.onFocusRecord({ id: 61, record: 'workflow' });
    expect(w.calls).toEqual([['execution', 77], ['workflow', 61]]);
    dom.window.close();
  });

  test('the sequences pane opens an enrollment-record payload in its enrollment viewer', () => {
    const PANE = fs.readFileSync(path.join(ROOT, 'public/automation/sequences.html'), 'utf8');
    const start = PANE.indexOf('window.onFocusRecord = (payload) => {');
    const src = PANE.slice(start, PANE.indexOf('};', start) + 2);
    const dom = new JSDOM('<!doctype html>', { runScripts: 'outside-only' });
    const w = dom.window;
    w.calls = [];
    w.eval('function selectSeqTemplate(id) { calls.push(["sequence", id]); }\nfunction viewSequenceEnrollment(id) { calls.push(["enrollment", id]); }\n' + src);
    w.onFocusRecord({ id: 812, record: 'enrollment' });
    w.onFocusRecord({ id: 12, record: 'sequence' });
    expect(w.calls).toEqual([['enrollment', 812], ['sequence', 12]]);
    dom.window.close();
  });

});
