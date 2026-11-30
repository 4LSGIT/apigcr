/**
 * tests/mapperRules.test.js — public/automation/mapperRules.js, the one mapper
 * rule builder (AUTO_UI T2, 2026-11-30), and its two mounts: hooks.html's
 * Transform tab (replacing that pane's own functions) and the `rules` param of a
 * `transform` step in workflows.html.
 *
 * The module runs REAL in jsdom (its inline handlers dispatched on the rendered
 * controls, since `ycMapperRules.at(id)` is how they resolve); the pane mounts
 * are lifted from the shipped files by brace-matching (the editor.roundtrip /
 * editorPane pattern) and run over stubs at the edges only.
 *
 *   npx jest tests/mapperRules.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MODULE = read('public/automation/mapperRules.js');
const HOOKS = read('public/automation/hooks.html');
const WORKFLOWS = read('public/automation/workflows.html');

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

function page(bodyHtml = '<div id="mapper-rules"></div>') {
  const dom = new JSDOM(`<!doctype html><html><head></head><body>${bodyHtml}</body></html>`, { runScripts: 'dangerously', url: 'https://app.4lsg.com/' });
  const w = dom.window;
  w.eval(MODULE);
  return w;
}
const NAMES = ['trim', 'lowercase', 'regex', 'date', 'date_add', 'eq', 'default', 'phone'];
const cards = (w, id = 'mapper-rules') => [...w.document.querySelectorAll(`#${id} .mrb-card`)];
const fire = (w, el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
// jsdom runs inline handlers; a select's onchange needs the value set then 'change'
const setSelect = (w, sel, value) => { sel.value = value; fire(w, sel, 'change'); };

// ─────────────────────────────────────────────────────────────────────────────
describe('ycMapperRules — render ↔ collect', () => {
  test('the three rule shapes round-trip, transforms one per line, default carried, no spurious keys', () => {
    const w = page();
    const inst = w.ycMapperRules.create({ container: 'mapper-rules', transforms: NAMES });
    const rules = [
      { to: 'email', from: 'body.payload.invitee.email', transforms: ['lowercase', 'trim'] },
      { to: 'deadline', from: 'filed', transforms: ['date_add:14', 'date:yyyy-LL-dd'], default: '2026-01-01' },
      { to: 'subject', template: 'Lead from {{body.event}}' },
      { to: 'source', value: 'calendly' },
      { to: 'plain', from: 'x' },
    ];
    inst.render(rules);
    expect(cards(w)).toHaveLength(5);
    expect(inst.collect()).toEqual([
      { to: 'email', from: 'body.payload.invitee.email', transforms: ['lowercase', 'trim'] },
      { to: 'deadline', from: 'filed', transforms: ['date_add:14', 'date:yyyy-LL-dd'], default: '2026-01-01' },
      { to: 'subject', template: 'Lead from {{body.event}}' },
      { to: 'source', value: 'calendly' },
      { to: 'plain', from: 'x' },                       // no transforms key, no default key
    ]);
    // the transforms textarea is one descriptor per line — a regex with a comma quantifier stays one line
    inst.render([{ to: 'n', from: 'text', transforms: ['regex:(\\d{4,8})', 'trim'] }]);
    expect(w.document.querySelector('.mrb-transforms').value).toBe('regex:(\\d{4,8})\ntrim');
    expect(inst.collect()[0].transforms).toEqual(['regex:(\\d{4,8})', 'trim']);
  });

  test('an empty list paints the placeholder; isRendered tells a painted container from a never-painted one', () => {
    const w = page();
    const inst = w.ycMapperRules.create({ container: 'mapper-rules' });
    expect(inst.isRendered()).toBe(false);
    expect(inst.sync()).toBeNull();                      // never rendered → not a wipe
    inst.render([]);
    expect(inst.isRendered()).toBe(true);
    expect(w.document.querySelector('.mrb-empty')).not.toBeNull();
    expect(inst.collect()).toEqual([]);
  });

  test('a typed-then-Add edit survives: add / remove / setType harvest the DOM before mutating', () => {
    const w = page();
    const inst = w.ycMapperRules.create({ container: 'mapper-rules', transforms: NAMES });
    inst.render([{ to: 'a', from: 'x', transforms: [] }]);
    w.document.querySelector('.mrb-transforms').value = 'trim\nlowercase';
    w.document.querySelector('.mrb-to').value = 'renamed';
    inst.add();
    expect(inst.collect()).toEqual([{ to: 'renamed', from: 'x', transforms: ['trim', 'lowercase'] }, { to: '', from: '' }]);
    // the remove button of card 0 — through its inline handler
    fire(w, cards(w)[0].querySelector('.mrb-remove'), 'click');
    expect(inst.collect()).toEqual([{ to: '', from: '' }]);
    // switching type clears the source and keeps `to`
    w.document.querySelector('.mrb-to').value = 'kept';
    w.document.querySelector('.mrb-source').value = 'some.path';
    setSelect(w, w.document.querySelector('.mrb-type'), 'template');
    expect(inst.collect()).toEqual([{ to: 'kept', template: '' }]);
    setSelect(w, w.document.querySelector('.mrb-type'), 'value');
    expect(inst.collect()).toEqual([{ to: 'kept', value: '' }]);
    setSelect(w, w.document.querySelector('.mrb-type'), 'from');
    expect(inst.collect()).toEqual([{ to: 'kept', from: '' }]);
  });

  test('the transform picker appends a line; without names there is no picker and the textarea is free text', () => {
    const w = page();
    const inst = w.ycMapperRules.create({ container: 'mapper-rules', transforms: NAMES });
    inst.render([{ to: 'd', from: 'filed', transforms: ['trim'] }]);
    const pick = w.document.querySelector('.mrb-pick');
    expect([...pick.options].map((o) => o.value)).toEqual(['', ...NAMES]);
    setSelect(w, pick, 'date_add');
    expect(inst.collect()[0].transforms).toEqual(['trim', 'date_add']);
    const bare = page();
    const b = bare.ycMapperRules.create({ container: 'mapper-rules', transforms: () => null });
    b.render([{ to: 'd', from: 'filed' }]);
    expect(bare.document.querySelector('.mrb-pick')).toBeNull();
    expect(bare.document.querySelector('.mrb-transforms')).not.toBeNull();
  });
});

describe('ycMapperRules — the shape notes', () => {
  test('missing to, empty source, duplicate to, unknown transform — noted on the card, never blocking collect', () => {
    const w = page();
    const inst = w.ycMapperRules.create({ container: 'mapper-rules', transforms: NAMES });
    inst.render([
      { to: '', from: 'x' },
      { to: 'a', from: '' },
      { to: 'a', template: '' },
      { to: 'b', from: 'y', transforms: ['trim', 'frobnicate:3', 'regex:(x)'] },
      { to: 'ok', from: 'z', transforms: ['trim'] },
    ]);
    const notes = cards(w).map((c) => (c.querySelector('.mrb-note') || {}).textContent || '');
    expect(notes[0]).toMatch(/Needs a variable name/);
    expect(notes[1]).toMatch(/Another rule also writes "a"/);
    expect(notes[1]).toMatch(/Needs a path to read/);
    expect(notes[2]).toMatch(/Another rule also writes "a"/);
    expect(notes[2]).toMatch(/Needs template text/);
    expect(notes[3]).toBe('Unknown transform: frobnicate.');
    expect(notes[4]).toBe('');
    expect(inst.collect()).toHaveLength(5);
  });

  test('notes follow keystrokes without re-rendering (the caret stays), and vanish when fixed', () => {
    const w = page();
    const inst = w.ycMapperRules.create({ container: 'mapper-rules', transforms: NAMES });
    inst.render([{ to: '', from: 'x' }]);
    const card = cards(w)[0];
    const to = card.querySelector('.mrb-to');
    expect(card.querySelector('.mrb-note').textContent).toMatch(/Needs a variable name/);
    to.value = 'named';
    fire(w, to, 'input');
    expect(cards(w)[0]).toBe(card);                    // same node — no re-render
    expect(card.querySelector('.mrb-note')).toBeNull();
    const tf = card.querySelector('.mrb-transforms');
    tf.value = 'nope';
    fire(w, tf, 'input');
    expect(card.querySelector('.mrb-note').textContent).toBe('Unknown transform: nope.');
    expect(inst.collect()).toEqual([{ to: 'named', from: 'x', transforms: ['nope'] }]);
  });

  test('without a names list, unknown transforms are not judged', () => {
    const w = page();
    const inst = w.ycMapperRules.create({ container: 'mapper-rules', transforms: () => null });
    inst.render([{ to: 'b', from: 'y', transforms: ['whatever'] }]);
    expect(cards(w)[0].querySelector('.mrb-note')).toBeNull();
  });
});

describe('ycMapperRules — the optional JSON textarea (the transform step)', () => {
  test('cards → textarea on every edit (and an input event for the page); textarea → cards when it parses to an array', () => {
    const w = page('<div id="e-rules-panel"></div><textarea id="e-pf-rules">[{"to":"a","from":"x"}]</textarea>');
    const inst = w.ycMapperRules.create({ container: 'e-rules-panel', textarea: 'e-pf-rules', transforms: NAMES });
    const ta = w.document.getElementById('e-pf-rules');
    let inputs = 0;
    ta.addEventListener('input', () => inputs++);
    inst.pullFromTextarea();
    expect(cards(w, 'e-rules-panel')).toHaveLength(1);
    // edit a card → the textarea follows
    const to = w.document.querySelector('.mrb-to');
    to.value = 'renamed';
    fire(w, to, 'input');
    expect(JSON.parse(ta.value)).toEqual([{ to: 'renamed', from: 'x' }]);
    expect(inputs).toBe(1);
    inst.add();
    expect(JSON.parse(ta.value)).toEqual([{ to: 'renamed', from: 'x' }, { to: '', from: '' }]);
    // edit the textarea → the cards follow, once it parses
    ta.value = '[{"to":"z","value":"v"}';           // half typed
    fire(w, ta, 'input');
    expect(cards(w, 'e-rules-panel')).toHaveLength(2);   // left alone
    ta.value = '[{"to":"z","value":"v"}]';
    fire(w, ta, 'input');
    expect(cards(w, 'e-rules-panel')).toHaveLength(1);
    expect(inst.collect()).toEqual([{ to: 'z', value: 'v' }]);
    ta.value = '';
    fire(w, ta, 'input');
    expect(w.document.querySelector('#e-rules-panel .mrb-empty')).not.toBeNull();
  });
});

describe('ycMapperRules — the fold of review r1', () => {
  test('REMOUNT: after the form is re-rendered (a new textarea node), the JSON box still drives the cards', () => {
    const w = page('<div id="form"><div id="e-rules-panel"></div><textarea id="e-pf-rules">[{"to":"a","from":"x"}]</textarea></div>');
    const inst = w.ycMapperRules.create({ container: 'e-rules-panel', textarea: 'e-pf-rules' });
    inst.pullFromTextarea();
    expect(cards(w, 'e-rules-panel')).toHaveLength(1);
    // the editor re-renders its form: both nodes are NEW
    w.document.getElementById('form').innerHTML = '<div id="e-rules-panel"></div><textarea id="e-pf-rules">[{"to":"y","from":"b"}]</textarea>';
    inst.pullFromTextarea();
    expect(cards(w, 'e-rules-panel')).toHaveLength(1);
    const ta = w.document.getElementById('e-pf-rules');
    ta.value = '[{"to":"y","from":"b"},{"to":"z","from":"c"}]';
    fire(w, ta, 'input');
    expect(cards(w, 'e-rules-panel')).toHaveLength(2);          // the typed rule reached the cards…
    inst.add();
    expect(JSON.parse(ta.value)).toEqual([{ to: 'y', from: 'b' }, { to: 'z', from: 'c' }, { to: '', from: '' }]);   // …and survives the next click
    expect(ta.dataset.mrbWired).toBe('1');
  });

  test('a Static value or a Default keeps its JSON type until that field is edited', () => {
    const w = page('<div id="e-rules-panel"></div><textarea id="e-pf-rules"></textarea>');
    const inst = w.ycMapperRules.create({ container: 'e-rules-panel', textarea: 'e-pf-rules' });
    inst.render([{ to: 'n', value: 5 }, { to: 'f', value: true }, { to: 'z', value: null }, { to: 'o', value: { a: 1 } }, { to: 'd', from: 'x', default: 0 }, { to: 's', value: 'text' }]);
    expect(inst.collect()).toEqual([{ to: 'n', value: 5 }, { to: 'f', value: true }, { to: 'z', value: null }, { to: 'o', value: { a: 1 } }, { to: 'd', from: 'x', default: 0 }, { to: 's', value: 'text' }]);
    // a keystroke on ANOTHER card changes nothing about these
    const to = cards(w, 'e-rules-panel')[5].querySelector('.mrb-to');
    to.value = 'renamed'; fire(w, to, 'input');
    expect(JSON.parse(w.document.getElementById('e-pf-rules').value)[0]).toEqual({ to: 'n', value: 5 });
    // editing the typed field itself makes it text
    const src = cards(w, 'e-rules-panel')[0].querySelector('.mrb-source');
    src.value = '6'; fire(w, src, 'input');
    expect(inst.collect()[0]).toEqual({ to: 'n', value: '6' });
    const def = cards(w, 'e-rules-panel')[4].querySelector('.mrb-default');
    def.value = '0'; fire(w, def, 'input');                        // same text → the number stays
    expect(inst.collect()[4]).toEqual({ to: 'd', from: 'x', default: 0 });
    def.value = '00'; fire(w, def, 'input');
    expect(inst.collect()[4]).toEqual({ to: 'd', from: 'x', default: '00' });
  });

  test('removing the last card mirrors an EMPTY textarea, not "[]" — so Save still refuses the required rules', () => {
    const w = page('<div id="e-rules-panel"></div><textarea id="e-pf-rules">[{"to":"a","from":"x"}]</textarea>');
    const inst = w.ycMapperRules.create({ container: 'e-rules-panel', textarea: 'e-pf-rules' });
    inst.pullFromTextarea();
    inst.remove(0);
    expect(w.document.getElementById('e-pf-rules').value).toBe('');
    expect(w.document.querySelector('#e-rules-panel .mrb-empty')).not.toBeNull();
  });

  test('the destination placeholder is the caller\'s (hooks keeps contact_name)', () => {
    const w = page('<div id="a"></div><div id="b"></div>');
    w.ycMapperRules.create({ container: 'a', toHint: 'contact_name' }).render([{ to: '', from: '' }]);
    w.ycMapperRules.create({ container: 'b' }).render([{ to: '', from: '' }]);
    expect(w.document.querySelector('#a .mrb-to').placeholder).toBe('contact_name');
    expect(w.document.querySelector('#b .mrb-to').placeholder).toBe('variable_name');
  });
});

describe('ycMapperRules — module mechanics', () => {
  test('inline handlers resolve through ycMapperRules.at(id), a name nothing shadows; unknown id throws; CSS injected once', () => {
    const w = page('<div id="a"></div><div id="b"></div>');
    const ia = w.ycMapperRules.create({ container: 'a' });
    const ib = w.ycMapperRules.create({ container: 'b' });
    expect(w.ycMapperRules.at('a')).toBe(ia);
    expect(w.ycMapperRules.at('b')).toBe(ib);
    expect(() => w.ycMapperRules.at('nope')).toThrow(/no builder/);
    ia.render([{ to: 'x', from: 'y' }]);
    expect(w.document.querySelector('#a .mrb-remove').getAttribute('onclick')).toBe("ycMapperRules.at('a').remove(0)");   // single quotes inside the double-quoted attribute
    expect(() => w.ycMapperRules.create({ container: 'x"y' })).toThrow(/must be/);
    expect(w.document.querySelectorAll('style#yc-mapper-rules-css')).toHaveLength(1);
    expect(w.document.getElementById('yc-mapper-rules-css').textContent).toMatch(/\.mrb-card/);
    expect(() => w.ycMapperRules.create({})).toThrow(/container id/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('hooks.html uses the shared builder', () => {
  test('its own builder is gone; the wrappers keep the mapperRules buffer contract and the exports', () => {
    expect(HOOKS).toContain('<script src="/automation/mapperRules.js"></script>');
    expect(HOOKS).not.toMatch(/function renderMapperRules\(\) \{\s*const el = E\('mapper-rules'\)/);
    expect(HOOKS).not.toContain("querySelectorAll('.card')");
    expect(HOOKS).not.toContain('.rule-transforms {');
    expect(HOOKS).toMatch(/\.rule-remove \{[^}]*cursor: pointer/);   // the Filter tab's condition builder still uses it
    expect(HOOKS).toMatch(/class="rule-remove"/);
    expect(fnSrc(HOOKS, 'mapperBuilderInst')).toMatch(/toHint: 'contact_name'/);
    expect(fnSrc(HOOKS, 'mapperBuilderInst')).toMatch(/ycMapperRules\.create\(\{\s*container: 'mapper-rules'/);
    expect(fnSrc(HOOKS, 'mapperBuilderInst')).toMatch(/meta\.transforms/);
    expect(fnSrc(HOOKS, 'renderMapperRules')).toMatch(/\.render\(mapperRules\)/);
    expect(fnSrc(HOOKS, 'collectMapperRules')).toMatch(/\.collect\(\)/);
    expect(fnSrc(HOOKS, 'syncMapperRulesFromDom')).toMatch(/isRendered\(\)\) mapperRules = b\.collect\(\)/);
    for (const name of ['hookAddMapperRule', 'removeMapperRule', 'ruleTypeChanged']) expect(HOOKS).toMatch(new RegExp(`window\\.${name}\\s*=`));
    // the markup's Add button and the module's cards both still address #mapper-rules
    expect(HOOKS).toContain('<div id="mapper-rules"></div>');
  });

  test('the wrappers over the real module: a hook\'s rules render, Save harvests them, a never-rendered container is not a wipe', () => {
    const w = page('<div id="mapper-rules"></div>');
    const ctx = vm.createContext({ window: w, document: w.document, ycMapperRules: w.ycMapperRules, console });
    vm.runInContext(
      "var meta = { transforms: ['trim', 'lowercase'] }; var mapperRules = [{ to: 'a', from: 'x', transforms: ['trim'], default: 'd' }]; var mapperBuilder = null;\n" +
      fnSrc(HOOKS, 'mapperBuilderInst') + '\n' + fnSrc(HOOKS, 'renderMapperRules') + '\n' + fnSrc(HOOKS, 'syncMapperRulesFromDom') + '\n' + fnSrc(HOOKS, 'ensurePainted') + '\n' +
      fnSrc(HOOKS, 'addMapperRule') + '\n' + fnSrc(HOOKS, 'removeMapperRule') + '\n' + fnSrc(HOOKS, 'ruleTypeChanged') + '\n' + fnSrc(HOOKS, 'collectMapperRules'), ctx);
    vm.runInContext('syncMapperRulesFromDom()', ctx);               // before any render: the buffer must survive
    expect(vm.runInContext('mapperRules', ctx)).toEqual([{ to: 'a', from: 'x', transforms: ['trim'], default: 'd' }]);
    // Add before any render: the buffer is painted first, then appended — never started from []
    vm.runInContext('addMapperRule()', ctx);
    expect(vm.runInContext('mapperRules', ctx)).toEqual([{ to: 'a', from: 'x', transforms: ['trim'], default: 'd' }, { to: '', from: '' }]);
    vm.runInContext('removeMapperRule(1)', ctx);
    vm.runInContext('renderMapperRules()', ctx);
    expect(cards(w)).toHaveLength(1);
    expect(vm.runInContext('collectMapperRules()', ctx)).toEqual([{ to: 'a', from: 'x', transforms: ['trim'], default: 'd' }]);   // default KEPT on save
    vm.runInContext('addMapperRule()', ctx);
    expect(vm.runInContext('mapperRules', ctx)).toHaveLength(2);
    vm.runInContext("ruleTypeChanged(1, 'value')", ctx);
    expect(vm.runInContext('mapperRules[1]', ctx)).toEqual({ to: '', value: '' });
    vm.runInContext('removeMapperRule(0)', ctx);
    expect(vm.runInContext('mapperRules', ctx)).toEqual([{ to: '', value: '' }]);
  });
});

describe('workflows.html mounts the builder over a transform step\'s rules', () => {
  test('the param form puts #e-rules-panel above the rules JSON for transform only, and wires it', () => {
    const w = page('');
    const internalFunctions = require('../lib/internal_functions');
    const ctx = vm.createContext({
      window: w, document: w.document, console, setTimeout: (fn) => w.__timers.push(fn),
      FUNCTIONS: { meta: { transform: internalFunctions.__getMeta('transform'), noop: internalFunctions.__getMeta('noop') } },
      P: {}, esc: (s) => String(s ?? ''), wfRenderParamField: (spec) => `<div class="field"><textarea id="e-pf-${spec.name}"></textarea></div>`,
      _wfDetectMode: () => ({ modes: [], current: null }), _wfHumanizeMode: (s) => s,
      wfWireStartWorkflowPanel() {}, wfWireEnrollSequencePanel() {}, wfWireEsignTplPanel() {}, wfWireDocTplPanel() {}, wfWireRulesPanel() { w.__wired++; },
    });
    w.__timers = []; w.__wired = 0;
    vm.runInContext(fnSrc(WORKFLOWS, 'wfRenderInternalFnBody'), ctx);
    const html = vm.runInContext("wfRenderInternalFnBody('transform', {})", ctx);
    expect(html.indexOf('<div id="e-rules-panel"></div>')).toBeGreaterThan(-1);
    expect(html.indexOf('<div id="e-rules-panel"></div>')).toBeLessThan(html.indexOf('id="e-pf-rules"'));
    w.__timers.forEach((fn) => fn());
    expect(w.__wired).toBe(1);
    w.__timers = []; w.__wired = 0;
    const other = vm.runInContext("wfRenderInternalFnBody('noop', {})", ctx);
    expect(other).not.toContain('e-rules-panel');
    w.__timers.forEach((fn) => fn());
    expect(w.__wired).toBe(0);
  });

  test('wfWireRulesPanel: one instance over e-pf-rules, cards painted from the stored JSON, the names fetched once and the picker appearing', async () => {
    const w = page('<div id="e-rules-panel"></div><textarea id="e-pf-rules">[{"to":"d","from":"filed","transforms":["date_add:14"]}]</textarea>');
    const apiCalls = [];
    let resolveMeta;
    const ctx = vm.createContext({
      window: w, document: w.document, console, ycMapperRules: w.ycMapperRules,
      api: (url) => { apiCalls.push(url); return new Promise((r) => { resolveMeta = r; }); },
    });
    vm.runInContext('let WF_RULES = null; let WF_TRANSFORM_NAMES = null; let WF_TRANSFORM_NAMES_ASKED = false;\n' + fnSrc(WORKFLOWS, 'wfWireRulesPanel'), ctx);
    vm.runInContext('wfWireRulesPanel()', ctx);
    expect(cards(w, 'e-rules-panel')).toHaveLength(1);
    expect(w.document.querySelector('.mrb-pick')).toBeNull();          // names not here yet: free text
    expect(apiCalls).toEqual(['/api/hooks/meta']);
    vm.runInContext('wfWireRulesPanel()', ctx);                          // a re-render of the form: same instance, one fetch
    expect(apiCalls).toEqual(['/api/hooks/meta']);
    resolveMeta({ transforms: ['trim', 'date_add'] });
    await new Promise((r) => setImmediate(r));
    expect([...w.document.querySelector('.mrb-pick').options].map((o) => o.value)).toEqual(['', 'trim', 'date_add']);
    expect(w.document.querySelector('.mrb-source').placeholder).toBe('body.payload.name');
    // the template hint is the workflow's
    vm.runInContext('WF_RULES.render([{ to: "s", template: "" }])', ctx);
    expect(w.document.querySelector('.mrb-source').placeholder).toBe('text with {{workflow placeholders}}');
    // a card edit reaches the textarea the gather reads
    const to = w.document.querySelector('.mrb-to');
    to.value = 'subject';
    fire(w, to, 'input');
    expect(JSON.parse(w.document.getElementById('e-pf-rules').value)).toEqual([{ to: 'subject', template: '' }]);
  });

  test('a failed names fetch (no hooks.manage) leaves the builder working as free text', async () => {
    const w = page('<div id="e-rules-panel"></div><textarea id="e-pf-rules">[]</textarea>');
    const ctx = vm.createContext({
      window: w, document: w.document, console, ycMapperRules: w.ycMapperRules,
      api: () => Promise.reject(new Error('403')),
    });
    vm.runInContext('let WF_RULES = null; let WF_TRANSFORM_NAMES = null; let WF_TRANSFORM_NAMES_ASKED = false;\n' + fnSrc(WORKFLOWS, 'wfWireRulesPanel'), ctx);
    vm.runInContext('wfWireRulesPanel()', ctx);
    await new Promise((r) => setImmediate(r));
    expect(w.document.querySelector('#e-rules-panel .mrb-empty')).not.toBeNull();
    vm.runInContext('WF_RULES.add()', ctx);
    expect(w.document.querySelector('.mrb-transforms')).not.toBeNull();
    expect(w.document.querySelector('.mrb-pick')).toBeNull();
    expect(WORKFLOWS).toContain('<script src="/automation/mapperRules.js"></script>');
  });
});
