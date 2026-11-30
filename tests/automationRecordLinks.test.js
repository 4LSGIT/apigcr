/**
 * tests/automationRecordLinks.test.js
 *
 * AUTO_UI S1 (2026-11-30) — a run you opened in an Automations pane has a link.
 *
 * Before: the manager's grammar already accepted `workflows~<id>~execution`
 * (a cold boot of ?open=firm:more~moreAutomations~workflows~11299~execution
 * opened execution 11299's modal — verified live), but nothing REPORTED an
 * open run upward, so the address bar dropped the segment at once and the
 * link was neither visible nor copyable; hooks / triggers / jobs / ingest runs
 * had no URL form at all (`hooks~<id>` opened the HOOK). After:
 *
 *   · automationManager.html RECORD_KINDS is the ONE vocabulary — per sub-page
 *     a primary kind (workflow, sequence, job, hook, rule) and the secondary
 *     kinds (execution, enrollment); parseRecordRest reads a URL rest with it,
 *     ycSubRecordChanged(frame, id, record) reports `<id>` / `<id>~<kind>`
 *     upward with it, the assistant bridge narrows it to its destinations.
 *   · public/automation/recordLink.js — the panes' side: report(id, record)
 *     to the manager; a Copy link button that copies the ADDRESS BAR (the
 *     shell's canonical URL, minus the open-files list).
 *   · each pane reports the run it opens and un-reports it on close; the
 *     record kind 'rule' opens a trigger / ingest rule itself.
 *
 * Mechanics: the shipped functions, lifted by brace-matching, run against
 * jsdom (the wsurlS5ca / assistantSidebar pattern); the real shell round trip
 * (report → address bar) is in tests/wsurlS5ca.test.js.
 *
 *   npx jest tests/automationRecordLinks.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MANAGER = read('public/automationManager.html');
const MODULE = read('public/automation/recordLink.js');
const PANE = {
  workflows: read('public/automation/workflows.html'),
  hooks: read('public/automation/hooks.html'),
  triggers: read('public/automation/triggers.html'),
  sequences: read('public/automation/sequences.html'),
  scheduledJobs: read('public/automation/scheduledJobs.html'),
  emailIngest: read('public/automation/emailIngest.html'),
  phoneIngest: read('public/automation/phoneIngest.html'),
};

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

/** `window.<name> = <arrow or function> …;` lifted up to its balancing brace.
 *  The body's `{` is the first one after `=>` (an arrow with a `{}` default
 *  param — tgSwitchTab's `opts = {}` — would otherwise end the lift early). */
function assignedSrc(src, name) {
  const i = src.indexOf(`window.${name} = `);
  if (i < 0) throw new Error(`window.${name} not found`);
  const arrow = src.indexOf('=>', i);
  const firstBrace = src.indexOf('{', i);
  const start = arrow > 0 && arrow < src.indexOf('\n', i) ? src.indexOf('{', arrow) : firstBrace;
  let depth = 0;
  for (let j = start; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(i, j + 1) + ';';
  }
  throw new Error(`window.${name}: unbalanced`);
}

const slice = (src, from, to) => {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`slice ${from} → ${to} not found`);
  return src.slice(a, b);
};

const SUBS = ['workflows', 'sequences', 'scheduledJobs', 'hooks', 'triggers', 'emailIngest', 'phoneIngest', 'courtReview', 'activity'];

// ─────────────────────────────────────────────────────────────────────────────
describe('automationManager — the record grammar', () => {
  function manager({ active = 'hooks' } = {}) {
    const dom = new JSDOM('<!doctype html><body>' +
      SUBS.map((id) => `<iframe id="subpage-${id}"></iframe>`).join('') + '</body>', { runScripts: 'outside-only' });
    const w = dom.window;
    w.reports = [];
    w.pendingFocus = {};
    w.held = null;
    w.ycSubTab = { leaf: { report: (r) => w.reports.push(r), take: () => w.held } };
    w.eval(
      slice(MANAGER, 'const SUB_PAGES = [', '// ── Shell state') +
      `\nvar activeSubPageId = ${JSON.stringify(active)};\n` +
      slice(MANAGER, '// ── Record grammar (AUTO_UI S1', '// ── Workspace URL: this page') +   // RECORD_KINDS + parseRecordRest (Casey v2 S6d-1 removed the assistant bridge that used to follow)
      slice(MANAGER, 'function wsReportSubPage(', 'window.ycSubRecordChanged') +   // carries `const wsOpenRecordBySub = {}`
      assignedSrc(MANAGER, 'ycSubRecordChanged') + '\n' +
      fnSrc(MANAGER, 'wsBootSubPage') + '\n' +
      'window.parse_ = parseRecordRest; window.boot_ = wsBootSubPage; window.KINDS_ = RECORD_KINDS;');
    return { w, frame: (id) => w.document.getElementById(`subpage-${id}`) };
  }

  test('RECORD_KINDS covers every record-bearing sub-page with a primary kind and a closed secondary list', () => {
    const { w } = manager();
    expect(Object.keys(w.KINDS_).sort()).toEqual(['emailIngest', 'hooks', 'phoneIngest', 'scheduledJobs', 'sequences', 'triggers', 'workflows']);
    expect(w.KINDS_.workflows).toEqual({ primary: 'workflow', secondary: ['execution'] });
    expect(w.KINDS_.sequences).toEqual({ primary: 'sequence', secondary: ['enrollment'] });
    expect(w.KINDS_.hooks).toEqual({ primary: 'hook', secondary: ['execution'] });
    expect(w.KINDS_.triggers).toEqual({ primary: 'rule', secondary: ['execution'] });
    expect(w.KINDS_.emailIngest).toEqual({ primary: 'rule', secondary: ['execution'] });
    expect(w.KINDS_.phoneIngest).toEqual({ primary: 'rule', secondary: ['execution'] });
    expect(w.KINDS_.scheduledJobs).toEqual({ primary: 'job', secondary: [] });
    expect(Object.isFrozen(w.KINDS_)).toBe(true);
  });

  test('parseRecordRest: bare sub, primary id, secondary kind — and everything else fails closed', () => {
    const { w } = manager();
    expect(w.parse_('hooks')).toEqual({ pageId: 'hooks', id: null });
    expect(w.parse_('hooks~41384')).toEqual({ pageId: 'hooks', id: 41384, record: 'hook' });
    expect(w.parse_('hooks~41384~execution')).toEqual({ pageId: 'hooks', id: 41384, record: 'execution' });
    expect(w.parse_('workflows~11299~execution')).toEqual({ pageId: 'workflows', id: 11299, record: 'execution' });
    expect(w.parse_('workflows~27')).toEqual({ pageId: 'workflows', id: 27, record: 'workflow' });
    expect(w.parse_('sequences~812~enrollment')).toEqual({ pageId: 'sequences', id: 812, record: 'enrollment' });
    expect(w.parse_('triggers~5')).toEqual({ pageId: 'triggers', id: 5, record: 'rule' });
    expect(w.parse_('triggers~900~execution')).toEqual({ pageId: 'triggers', id: 900, record: 'execution' });
    expect(w.parse_('emailIngest~7~execution')).toEqual({ pageId: 'emailIngest', id: 7, record: 'execution' });
    expect(w.parse_('phoneIngest~4529~execution')).toEqual({ pageId: 'phoneIngest', id: 4529, record: 'execution' });
    expect(w.parse_('scheduledJobs~3')).toEqual({ pageId: 'scheduledJobs', id: 3, record: 'job' });
    // closed: a kind another pane owns, an unknown kind, a job run (none), a
    // record on a pane with no records, a non-digit id, a 4th segment, an
    // unknown sub, an empty id
    for (const bad of ['hooks~41~enrollment', 'workflows~1~evil', 'scheduledJobs~3~execution', 'sequences~812~execution',
      'courtReview~1', 'activity~1', 'hooks~41x', 'hooks~41~execution~x', 'evil~1', 'hooks~', 'workflows~00000000000']) {
      expect([bad, w.parse_(bad)]).toEqual([bad, null]);
    }
    expect(w.parse_('courtReview')).toEqual({ pageId: 'courtReview', id: null });
    expect(w.parse_('')).toBeNull();
  });

  test('ycSubRecordChanged reports `<id>` for the primary kind and `<id>~<kind>` for a run; unknown kinds report none', () => {
    const { w, frame } = manager({ active: 'hooks' });
    w.ycSubRecordChanged(frame('hooks'), 41384, 'execution');
    w.ycSubRecordChanged(frame('hooks'), 41384, 'execution');   // same tail: no second report
    w.ycSubRecordChanged(frame('hooks'), 43);                    // the primary, implicit
    w.ycSubRecordChanged(frame('hooks'), 43, 'hook');            // the primary, explicit: same tail
    w.ycSubRecordChanged(frame('hooks'), 43, 'enrollment');      // another pane's kind → none
    w.ycSubRecordChanged(frame('hooks'), 44, 'execution');
    w.ycSubRecordChanged(frame('hooks'), null);
    w.ycSubRecordChanged(frame('hooks'), 'DROP TABLE');          // not an id → none (already none: no report)
    expect(w.reports).toEqual(['hooks~41384~execution', 'hooks~43', 'hooks', 'hooks~44~execution', 'hooks']);
  });

  test('a background sub-page stores its record and reports it when it becomes the shown one', () => {
    const { w, frame } = manager({ active: 'hooks' });
    w.ycSubRecordChanged(frame('triggers'), 900, 'execution');
    expect(w.reports).toEqual([]);
    w.eval("activeSubPageId = 'triggers'; wsReportSubPage('triggers');");
    expect(w.reports).toEqual(['triggers~900~execution']);
  });

  test('a sub-page without records (Activity, Court Review) and an unknown frame are ignored', () => {
    const { w, frame } = manager({ active: 'activity' });
    w.ycSubRecordChanged(frame('activity'), 5, 'execution');
    w.ycSubRecordChanged(w.document.createElement('iframe'), 5);
    expect(w.reports).toEqual([]);
  });

  test('a cold boot queues the record payload for every pane, through the one parser', () => {
    const cases = [
      ['hooks~41384~execution', 'hooks', { hooks: { id: 41384, record: 'execution' } }],
      ['hooks~43', 'hooks', { hooks: { id: 43, record: 'hook' } }],
      ['triggers~5', 'triggers', { triggers: { id: 5, record: 'rule' } }],
      ['triggers~900~execution', 'triggers', { triggers: { id: 900, record: 'execution' } }],
      ['emailIngest~7~execution', 'emailIngest', { emailIngest: { id: 7, record: 'execution' } }],
      ['phoneIngest~4529~execution', 'phoneIngest', { phoneIngest: { id: 4529, record: 'execution' } }],
      ['scheduledJobs~3', 'scheduledJobs', { scheduledJobs: { id: 3, record: 'job' } }],
      ['workflows~11299~execution', 'workflows', { workflows: { id: 11299, record: 'execution' } }],
      ['sequences~812~enrollment', 'sequences', { sequences: { id: 812, record: 'enrollment' } }],
      ['scheduledJobs~3~execution', 'scheduledJobs', {}],   // no such kind: the sub-tab, no record
      ['activity~3', 'activity', {}],
      ['evil~3', 'workflows', {}],                           // unknown token → the default
    ];
    for (const [held, page, pending] of cases) {
      const { w } = manager();
      w.held = held;
      expect([held, w.boot_(), w.pendingFocus]).toEqual([held, page, pending]);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('recordLink.js — the pane side', () => {
  function framed({ url = 'https://app.4lsg.com/?files=cABCD2345,p9Q8R7S6&open=firm%3Amore%7EmoreAutomations%7Ehooks%7E41384%7Eexecution', hook = true } = {}) {
    const top = new JSDOM('<!doctype html><body></body>', { url, runScripts: 'dangerously' }).window;
    const frame = top.document.createElement('iframe');
    top.document.body.appendChild(frame);
    const w = frame.contentWindow;
    top.calls = [];
    if (hook) top.ycSubRecordChanged = (f, id, record) => top.calls.push([f === frame, id, record]);
    w.eval(MODULE);
    return { top, frame, w };
  }

  test('report hands the manager this frame, the id and the kind; null clears; no hook → false, nothing thrown', () => {
    const { top, w } = framed();
    expect(w.ycRecordLink.report(41384, 'execution')).toBe(true);
    expect(w.ycRecordLink.report(43)).toBe(true);
    expect(w.ycRecordLink.report(null)).toBe(true);
    expect(top.calls).toEqual([[true, 41384, 'execution'], [true, 43, undefined], [true, null, undefined]]);
    const bare = framed({ hook: false });
    expect(bare.w.ycRecordLink.report(1, 'execution')).toBe(false);
  });

  test('unframed: report is a no-op that returns false', () => {
    const w = new JSDOM('<!doctype html>', { url: 'https://app.4lsg.com/', runScripts: 'dangerously' }).window;
    w.eval(MODULE);
    expect(w.ycRecordLink.report(1, 'execution')).toBe(false);
  });

  test('the link is the ADDRESS BAR of the top window without the open-files list', () => {
    const { w } = framed();
    expect(w.ycRecordLink.linkUrl()).toBe('https://app.4lsg.com/?open=firm%3Amore%7EmoreAutomations%7Ehooks%7E41384%7Eexecution');
    // open=file:N indexes into the files list — kept whole
    const fileUrl = 'https://app.4lsg.com/?files=cABCD2345~documents&open=file:0';
    const f = framed({ url: fileUrl });
    expect(f.w.ycRecordLink.linkUrl()).toBe(fileUrl);
  });

  test('copy writes that link to the clipboard and flashes the button; falls back to execCommand when the API refuses', async () => {
    const { w } = framed();
    const written = [];
    Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async (t) => { written.push(t); } }, configurable: true });
    w.document.body.innerHTML = w.ycRecordLink.buttonHtml();
    const btn = w.document.querySelector('button.yc-copy-link');
    expect(btn.getAttribute('onclick')).toBe('ycRecordLink.copy(this)');
    expect(await w.ycRecordLink.copy(btn)).toBe(true);
    expect(written).toEqual(['https://app.4lsg.com/?open=firm%3Amore%7EmoreAutomations%7Ehooks%7E41384%7Eexecution']);
    expect(btn.textContent).toMatch(/Copied/);

    const g = framed();
    Object.defineProperty(g.w.navigator, 'clipboard', { value: { writeText: async () => { throw new Error('denied'); } }, configurable: true });
    let selected = null;
    g.w.document.execCommand = (cmd) => { selected = cmd === 'copy' ? g.w.document.querySelector('textarea')?.value : null; return cmd === 'copy'; };
    g.w.document.body.innerHTML = g.w.ycRecordLink.buttonHtml();
    const gb = g.w.document.querySelector('button.yc-copy-link');
    expect(await g.w.ycRecordLink.copy(gb)).toBe(true);
    expect(selected).toBe('https://app.4lsg.com/?open=firm%3Amore%7EmoreAutomations%7Ehooks%7E41384%7Eexecution');
    expect(g.w.document.querySelector('textarea')).toBeNull();   // the helper textarea is gone

    const h = framed();
    Object.defineProperty(h.w.navigator, 'clipboard', { value: { writeText: async () => { throw new Error('denied'); } }, configurable: true });
    h.w.document.execCommand = () => false;
    h.w.document.body.innerHTML = h.w.ycRecordLink.buttonHtml();
    const hb = h.w.document.querySelector('button.yc-copy-link');
    expect(await h.w.ycRecordLink.copy(hb)).toBe(false);
    expect(hb.textContent).toMatch(/Copy failed/);
  });

  test('every pane loads the module after themeSync and mounts the Copy link button in its run viewer', () => {
    for (const [name, src] of Object.entries(PANE)) {
      expect([name, src.includes('<script src="/automation/recordLink.js"></script>')]).toEqual([name, true]);
      expect([name, src.indexOf('/themeSync.js') < src.indexOf('/automation/recordLink.js')]).toEqual([name, true]);
      expect([name, (src.match(/ycRecordLink\.buttonHtml\(\)/g) || []).length]).toEqual([name, 1]);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('the panes report what they show', () => {
  function sandbox(extra = {}) {
    const dom = new JSDOM('<!doctype html><body><div id="tg-exec-detail"></div></body>');
    const w = dom.window;
    w.Element.prototype.scrollIntoView = function () {};   // jsdom has no layout; the trigger panel scrolls its card into view
    const calls = [];
    const ctx = vm.createContext(Object.assign({
      window: w, document: w.document, console, setTimeout, clearTimeout,   // the bounded waits race a timer
      ycRecordLink: { report: (id, record) => calls.push(['report', id, record]), buttonHtml: () => '<button class="yc-copy-link"></button>' },
      esc: (s) => String(s ?? ''), parseJson: (v) => (typeof v === 'string' ? JSON.parse(v) : v),
    }, extra));
    w.ycRecordLink = ctx.ycRecordLink;
    // The panes' module-level state the lifted viewers read: a booted pane
    // (list loaded), and the per-viewer open tokens at 0.
    vm.runInContext('var wfLoaded = true; var wfReady = Promise.resolve(); var wfRunOpenToken = 0;' +
      ' var hookRunOpenToken = 0; var seqRunOpenToken = 0; var sjRunOpenToken = 0;', ctx);
    return { ctx, w, calls, run: (code) => vm.runInContext(code, ctx) };
  }
  const idleWF = (o) => Object.assign({ activeStepIdx: null, editingNew: false }, o);

  test('workflows: the run viewer selects the owning workflow FIRST, then reports the run; closing reports the workflow again', async () => {
    const WF = idleWF({ activeWfId: 23, workflows: [{ id: 23 }, { id: 47 }] });
    const swal = [];
    const sb = sandbox({
      WF,
      api: async () => ({ execution: { id: 11299, workflow_id: 47, status: 'completed' }, history: [] }),
      selectWorkflow: async (id) => { sb.calls.push(['select', id]); WF.activeWfId = id; sb.calls.push(['report', id, undefined]); },
      wfReportOpenRecord: () => sb.calls.push(['wfReport']),
      wfExecStatusBadge: (s) => s, wfExecFmtDate: (d) => String(d),
      cancelWorkflowExecution: () => {}, wfRunWorkflow: () => {},
      Swal: { fire: async (o) => { swal.push(o); sb.calls.push(['swal']); return { isConfirmed: false, isDenied: false }; } },
    });
    sb.run(fnSrc(PANE.workflows, 'viewWorkflowExecution'));
    await sb.run('viewWorkflowExecution(11299)');
    expect(sb.calls).toEqual([['select', 47], ['report', 47, undefined], ['report', 11299, 'execution'], ['swal'], ['wfReport']]);
    expect(swal[0].html).toMatch(/yc-copy-link/);
  });

  test('workflows: the open workflow is not re-selected, and a workflow missing from the list is left alone', async () => {
    const WF = idleWF({ activeWfId: 47, workflows: [{ id: 47 }] });
    const sb = sandbox({
      WF,
      api: async () => ({ execution: { id: 1, workflow_id: 47 }, history: [] }),
      selectWorkflow: async (id) => sb.calls.push(['select', id]),
      wfReportOpenRecord: () => sb.calls.push(['wfReport']),
      wfExecStatusBadge: (s) => s, wfExecFmtDate: (d) => String(d),
      Swal: { fire: async () => ({}) },
    });
    sb.run(fnSrc(PANE.workflows, 'viewWorkflowExecution'));
    await sb.run('viewWorkflowExecution(1)');
    expect(sb.calls).toEqual([['report', 1, 'execution'], ['wfReport']]);

    const WF2 = idleWF({ activeWfId: 47, workflows: [{ id: 47 }] });
    const sb2 = sandbox({
      WF: WF2,
      api: async () => ({ execution: { id: 2, workflow_id: 999 }, history: [] }),
      selectWorkflow: async (id) => sb2.calls.push(['select', id]),
      wfReportOpenRecord: () => sb2.calls.push(['wfReport']),
      wfExecStatusBadge: (s) => s, wfExecFmtDate: (d) => String(d),
      Swal: { fire: async () => ({}) },
    });
    sb2.run(fnSrc(PANE.workflows, 'viewWorkflowExecution'));
    await sb2.run('viewWorkflowExecution(2)');
    expect(sb2.calls).toEqual([['report', 2, 'execution'], ['wfReport']]);
  });

  test('workflows, COLD: the viewer waits for the workflow list before looking the owner up', async () => {
    const WF = idleWF({ activeWfId: null, workflows: [] });
    const sb = sandbox({
      WF,
      api: async () => ({ execution: { id: 11299, workflow_id: 47 }, history: [] }),
      selectWorkflow: async (id) => { sb.calls.push(['select', id]); WF.activeWfId = id; },
      wfReportOpenRecord: () => sb.calls.push(['wfReport']),
      wfExecStatusBadge: (s) => s, wfExecFmtDate: (d) => String(d),
      Swal: { fire: async () => { sb.calls.push(['swal']); return {}; } },
    });
    sb.run('var wfReadyResolve; wfLoaded = false; wfReady = new Promise((r) => { wfReadyResolve = r; });');
    sb.run(fnSrc(PANE.workflows, 'viewWorkflowExecution'));
    const pending = sb.run('viewWorkflowExecution(11299)');
    await new Promise((r) => setTimeout(r, 20));
    expect(sb.calls).toEqual([]);                       // the fetch answered; the viewer is waiting, not guessing
    WF.workflows.push({ id: 47 });
    sb.run('wfLoaded = true; wfReadyResolve();');
    await pending;
    expect(sb.calls).toEqual([['select', 47], ['report', 11299, 'execution'], ['swal'], ['wfReport']]);
  });

  test('workflows: an open step editor is never cleared for the owner — the modal opens over it', async () => {
    const WF = { activeWfId: 23, workflows: [{ id: 23 }, { id: 47 }], activeStepIdx: 2, editingNew: false };
    const sb = sandbox({
      WF,
      api: async () => ({ execution: { id: 1, workflow_id: 47 }, history: [] }),
      selectWorkflow: async (id) => sb.calls.push(['select', id]),
      wfReportOpenRecord: () => sb.calls.push(['wfReport']),
      wfExecStatusBadge: (s) => s, wfExecFmtDate: (d) => String(d),
      Swal: { fire: async () => ({}) },
    });
    sb.run(fnSrc(PANE.workflows, 'viewWorkflowExecution'));
    await sb.run('viewWorkflowExecution(1)');
    expect(sb.calls).toEqual([['report', 1, 'execution'], ['wfReport']]);
    const WF2 = { activeWfId: 23, workflows: [{ id: 23 }, { id: 47 }], activeStepIdx: null, editingNew: true };
    const sb2 = sandbox({
      WF: WF2,
      api: async () => ({ execution: { id: 1, workflow_id: 47 }, history: [] }),
      selectWorkflow: async (id) => sb2.calls.push(['select', id]),
      wfReportOpenRecord: () => sb2.calls.push(['wfReport']),
      wfExecStatusBadge: (s) => s, wfExecFmtDate: (d) => String(d),
      Swal: { fire: async () => ({}) },
    });
    sb2.run(fnSrc(PANE.workflows, 'viewWorkflowExecution'));
    await sb2.run('viewWorkflowExecution(1)');
    expect(sb2.calls).toEqual([['report', 1, 'execution'], ['wfReport']]);
  });

  test('workflows: a run opened over another run — only the newer one un-reports when its modal closes', async () => {
    // sweetalert2 resolves the replaced popup's promise when a new one opens
    const WF = idleWF({ activeWfId: 47, workflows: [{ id: 47 }] });
    const resolvers = [];
    const sb = sandbox({
      WF,
      api: async () => ({ execution: { id: 5, workflow_id: 47 }, history: [] }),
      selectWorkflow: async () => {},
      wfReportOpenRecord: () => sb.calls.push(['wfReport']),
      wfExecStatusBadge: (s) => s, wfExecFmtDate: (d) => String(d),
      Swal: { fire: () => new Promise((r) => resolvers.push(r)) },
    });
    sb.run(fnSrc(PANE.workflows, 'viewWorkflowExecution'));
    const a = sb.run('viewWorkflowExecution(5)');
    await new Promise((r) => setTimeout(r, 5));
    const b = sb.run('viewWorkflowExecution(5)');
    await new Promise((r) => setTimeout(r, 5));
    expect(resolvers).toHaveLength(2);
    resolvers[0]({ isDismissed: true });   // A's popup, replaced by B
    await a;
    expect(sb.calls.filter((c) => c[0] === 'wfReport')).toEqual([]);
    resolvers[1]({});                      // B closed by the user
    await b;
    expect(sb.calls.filter((c) => c[0] === 'wfReport')).toEqual([['wfReport']]);
  });

  test('hooks: a replaced modal does not name the hook while the newer run is on screen', async () => {
    const resolvers = [];
    const sb = sandbox({
      api: async () => ({ execution: { id: 1, raw_input: '{}', transform_output: '{}', delivery_logs: [] } }),
      Swal: { fire: () => new Promise((r) => resolvers.push(r)) },
      Toast: { fire: () => {} },
    });
    sb.run('var activeHookId = 22;\n' + fnSrc(PANE.hooks, 'viewExecution'));
    const a = sb.run('viewExecution(1)');
    await new Promise((r) => setTimeout(r, 5));
    const b = sb.run('viewExecution(2)');
    await new Promise((r) => setTimeout(r, 5));
    resolvers[0](); await a;
    expect(sb.calls).toEqual([['report', 1, 'execution'], ['report', 2, 'execution']]);
    resolvers[1](); await b;
    expect(sb.calls).toEqual([['report', 1, 'execution'], ['report', 2, 'execution'], ['report', 22, undefined]]);
  });

  test('triggers, COLD: the `rule` focus waits for the rules to load, then selects the rule', async () => {
    const t = sandbox({
      rules: [],
      tgSwitchTab: (tab) => t.calls.push(['tab', tab]),
      tgSelectRule: (id) => t.calls.push(['rule', id]),
      tgLoadExecutions: async () => {}, tgOpenExecution: async () => {}, E: () => ({}),
    });
    t.run('var tgReadyResolve; var tgReady = new Promise((r) => { tgReadyResolve = r; });');
    t.run(assignedSrc(PANE.triggers, 'onFocusRecord'));
    const pending = t.run("window.onFocusRecord({ id: 5, record: 'rule' })");
    await new Promise((r) => setTimeout(r, 20));
    expect(t.calls).toEqual([]);                        // nothing switched, nothing reported, nothing dropped
    t.run('rules.push({ id: 5 }); tgReadyResolve();');
    await pending;
    expect(t.calls).toEqual([['tab', 'rules'], ['rule', 5]]);
  });

  test('hooks: the delivery viewer reports the run while the modal is open and the open hook (or none) after', async () => {
    const sb = sandbox({
      api: async () => ({ execution: { id: 41384, status: 'delivered', filter_passed: true, raw_input: '{}', transform_output: '{}', delivery_logs: [] } }),
      Swal: { fire: async (o) => { sb.calls.push(['swal', /yc-copy-link/.test(o.html)]); } },
      Toast: { fire: (o) => sb.calls.push(['toast', o.title]) },
    });
    sb.run('var activeHookId = 22;\n' + fnSrc(PANE.hooks, 'viewExecution'));
    await sb.run('viewExecution(41384)');
    expect(sb.calls).toEqual([['report', 41384, 'execution'], ['swal', true], ['report', 22, undefined]]);
    sb.calls.length = 0;
    sb.run('activeHookId = null');
    await sb.run('viewExecution(41384)');
    expect(sb.calls).toEqual([['report', 41384, 'execution'], ['swal', true], ['report', null, undefined]]);
  });

  test('triggers: the execution panel reports the run and mounts the button; a list reload un-reports it', async () => {
    const sb = sandbox({
      api: async () => ({ execution: { id: 900, event_type: 'case.stage_changed', envelope: '{}', outcomes: null } }),
      E: (id) => sb.w.document.getElementById(id),
    });
    sb.run(assignedSrc(PANE.triggers, 'tgOpenExecution'));
    await sb.run('window.tgOpenExecution(900)');
    expect(sb.calls).toEqual([['report', 900, 'execution']]);
    expect(sb.w.document.getElementById('tg-exec-detail').innerHTML).toMatch(/yc-copy-link/);
    // tgLoadExecutions(reset) empties the detail box and reports none (source pin: the loader
    // needs the whole pane's state; the reset branch is what carries the report)
    const loader = assignedSrc(PANE.triggers, 'tgLoadExecutions');
    expect(loader).toMatch(/if \(reset\) \{[^}]*ycRecordLink\.report\(null\)/);
  });

  test('triggers / ingest: the record kind `rule` opens the rule itself; the bare payload stays the run viewer', async () => {
    // triggers
    const t = sandbox({
      rules: [{ id: 5 }],
      tgSwitchTab: (tab) => t.calls.push(['tab', tab]),
      tgSelectRule: (id) => t.calls.push(['rule', id]),
      tgLoadExecutions: async () => t.calls.push(['load']),
      tgOpenExecution: async (id) => t.calls.push(['exec', id]),
      E: () => ({}),
    });
    t.run('var tgReady = Promise.resolve();');
    t.run(assignedSrc(PANE.triggers, 'onFocusRecord'));
    await t.run("window.onFocusRecord({ id: 5, record: 'rule' })");
    await t.run("window.onFocusRecord({ id: 6, record: 'rule' })");   // not in the list: dropped silently
    await t.run('window.onFocusRecord({ id: 900 })');
    await t.run("window.onFocusRecord({ id: 901, record: 'execution' })");
    expect(t.calls).toEqual([['tab', 'rules'], ['rule', 5], ['tab', 'rules'],
      ['tab', 'executions'], ['load'], ['exec', 900], ['tab', 'executions'], ['load'], ['exec', 901]]);

    // the two ingest panes (mirrors)
    for (const [name, pre] of [['emailIngest', 'ei'], ['phoneIngest', 'pi']]) {
      const s = sandbox({
        selectRule: (id) => s.calls.push(['rule', id]),
        selectExecution: (id) => s.calls.push(['exec', id]),
        Toast: { fire: (o) => s.calls.push(['toast', o.title]) },
      });
      s.run(`var activeTab = 'suppressions'; var refuse = false;\n` +
        `async function ${pre}SwitchTab(tab) { if (refuse) return; activeTab = tab; }\n` +
        assignedSrc(PANE[name], 'onFocusRecord'));
      await s.run("window.onFocusRecord({ id: 7, record: 'rule' })");
      await s.run("window.onFocusRecord({ id: 8, record: 'execution' })");
      await s.run('window.onFocusRecord({ id: 9 })');
      s.run('refuse = true');
      await s.run("window.onFocusRecord({ id: 10, record: 'rule' })");
      expect([name, s.calls]).toEqual([name, [['rule', 7], ['exec', 8], ['exec', 9],
        ['toast', 'Finish or discard your edits to open that rule']]]);
    }
  });

  test('source pins: sequences, jobs and the ingest drawers report on open and un-report on close', () => {
    const seq = fnSrc(PANE.sequences, 'viewSequenceEnrollment');
    expect(seq).toMatch(/ycRecordLink\.report\(id, 'enrollment'\)/);
    expect(seq.indexOf("report(id, 'enrollment')")).toBeLessThan(seq.indexOf('await Swal.fire('));
    expect(seq.indexOf('await Swal.fire(')).toBeLessThan(seq.indexOf('seqReportOpenRecord();'));

    const job = fnSrc(PANE.scheduledJobs, 'jobView');
    expect(job.indexOf('ycRecordLink.report(id)')).toBeLessThan(job.indexOf('await Swal.fire('));
    expect(job.indexOf('await Swal.fire(')).toBeLessThan(job.indexOf('ycRecordLink.report(null)'));

    for (const [name, pre] of [['emailIngest', 'ei'], ['phoneIngest', 'pi']]) {
      const sel = fnSrc(PANE[name], 'selectExecution');
      expect([name, /ycRecordLink\.report\(id, 'execution'\)/.test(sel)]).toEqual([name, true]);
      expect([name, sel.includes(`E('${pre}-drawer-body').insertAdjacentHTML('afterbegin'`)]).toEqual([name, true]);
      const close = fnSrc(PANE[name], `${pre}CloseDrawer`);
      expect([name, /activeTab === 'executions'\) ycRecordLink\.report\(null\)/.test(close)]).toEqual([name, true]);
      const rule = fnSrc(PANE[name], 'selectRule');
      expect([name, /selectedId = id;\s*\n\s*if \(window\.ycRecordLink\) ycRecordLink\.report\(id\)/.test(rule)]).toEqual([name, true]);
    }
    // hooks: selecting a hook reports it, hiding the editor and a new unsaved hook clear
    expect(fnSrc(PANE.hooks, 'selectHook')).toMatch(/activeHookId = id;\s*\n\s*if \(window\.ycRecordLink\) ycRecordLink\.report\(id\)/);
    expect(fnSrc(PANE.hooks, 'hideEditor')).toMatch(/ycRecordLink\.report\(null\)/);
    expect(fnSrc(PANE.hooks, 'hooksNew')).toMatch(/activeHookId = null;\s*\n\s*if \(window\.ycRecordLink\) ycRecordLink\.report\(null\)/);
    // ingest: every deselect (new, delete, refresh, tab switch) clears — a deleted rule must not stay in the URL
    for (const name of ['emailIngest', 'phoneIngest']) {
      const deselects = PANE[name].match(/selectedId = null;/g).length;
      const cleared = PANE[name].match(/selectedId = null;(?:[^\n]*\n){1,2}[^\n]*ycRecordLink\.report\(null\)/g).length;
      expect([name, deselects, cleared]).toEqual([name, deselects, deselects - 1]);   // the declaration `let selectedId = null;` is the one
    }
    // triggers: a just-saved NEW rule reports its id
    expect(assignedSrc(PANE.triggers, 'onSave')).toMatch(/selectedId = data\.rule\.id;\s*\n\s*if \(window\.ycRecordLink\) ycRecordLink\.report\(selectedId\)/);
    // triggers: the rule select reports, the tab switch reports the rule or none
    expect(assignedSrc(PANE.triggers, 'tgSelectRule')).toMatch(/selectedId = id;\s*\n\s*if \(window\.ycRecordLink\) ycRecordLink\.report\(id\)/);
    expect(assignedSrc(PANE.triggers, 'tgSwitchTab')).toMatch(/ycRecordLink\.report\(tab === 'rules' \? selectedId : null\)/);
  });
});
