/**
 * Brands BR6c — the case page's Staff box (cases.staff_user).
 *
 * The row's markup and the two functions are LIFTED from public/case.html
 * (the block between "// ── Staff (cases.staff_user)" and "// ── Brand
 * (cases.brand_id)") and run in jsdom on a page that holds only the row, a
 * recording P.apiSend, Toast and the shell's firmData.users. The inline
 * handler is driven by a real `change` on the rendered select, so a handler
 * name a document member could shadow would show here. The Brands tab's
 * Default person box is in tests/configBrandsTab.test.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const CASE_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'case.html'), 'utf8');
const DOMS = [];
afterEach(() => { while (DOMS.length) DOMS.pop().window.close(); });
const tick = (w, ms = 20) => new Promise((r) => w.setTimeout(r, ms));
const E = (w, id) => w.document.getElementById(id);
const options = (w) => [...E(w, 'caseStaffSelect').options].map((o) => [o.value, o.textContent]);

function between(src, a, b) {
  const i = src.indexOf(a); const j = src.indexOf(b, i);
  if (i < 0 || j < 0 || src.indexOf(a, i + 1) >= 0) throw new Error(`brandsBr6c: cannot lift ${a}`);
  return src.slice(i, j);
}
const ROW = between(CASE_HTML, '<div id="caseStaffRow"', '<label class="input-label">Stage</label>');
const FNS = between(CASE_HTML, '// ── Staff (cases.staff_user)', '// ── Brand (cases.brand_id)');

const USERS = [
  { user: 0, user_name: 'Automation', active: true },
  { user: 1, user_name: 'Ann <b>Smith</b>', active: true },
  { user: 6, user_name: 'Fred', active: true },
  { user: 9, user_name: 'Gone', active: false },
  { user: 12, user_name: '', active: true },
];

/** `patch`: (body) => throw to refuse. `firmData`: what the shell holds (null = none). */
function casePage({ staffUser = null, patch = () => {}, firmData = { users: USERS } } = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div class="yc-stack">${ROW}</div></body></html>`,
    { url: 'https://app.4lsg.com/case.html', runScripts: 'dangerously' });
  DOMS.push(dom);
  const { window } = dom;
  const calls = []; const toasts = [];
  window.P = { apiSend: async (url, method, body) => {
    calls.push({ url, method, body });
    if (url === '/api/cases/C1' && method === 'PATCH') { patch(body); return { status: 'success' }; }
    throw new Error(`brandsBr6c casePage: unexpected call ${method} ${url}`);
  } };
  window.Toast = { fire: (t) => toasts.push(t) };
  window.firmData = firmData;
  window.entityData = { case: { case_id: 'C1', staff_user: staffUser } };
  window.eval(`var caseID = 'C1'; function E(id) { return document.getElementById(id); }\n${FNS}
    ;window.renderCaseStaff = renderCaseStaff; window.caseStaffChanged = caseStaffChanged;`);
  window.renderCaseStaff(window.entityData.case);
  const pick = async (value) => {
    const sel = E(window, 'caseStaffSelect');
    sel.value = value;
    sel.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick(window);
  };
  return { window, calls, toasts, pick };
}

describe('case page — the Staff box', () => {
  test('the lifted markup is the row: a labelled select with the inline handler, shown at rest, just above Stage', () => {
    expect(ROW).toMatch(/^<div id="caseStaffRow">\s*<label class="input-label" for="caseStaffSelect">Staff<\/label>\s*<select id="caseStaffSelect" onchange="caseStaffChanged\(this\.value\)"><\/select>\s*<\/div>\s*$/);
  });

  test('nobody set: "Nobody set" first and selected; active people only, never user 0; names as text', () => {
    const p = casePage();
    expect(options(p.window)).toEqual([['', 'Nobody set'], ['1', 'Ann <b>Smith</b>'], ['6', 'Fred'], ['12', 'User 12']]);
    expect(E(p.window, 'caseStaffSelect').value).toBe('');
    expect(E(p.window, 'caseStaffSelect').querySelector('b')).toBeNull();
    expect(p.calls).toEqual([]);
  });

  test('the case\'s person is selected (the id may arrive as a string)', () => {
    for (const staffUser of [6, '6']) expect(E(casePage({ staffUser }).window, 'caseStaffSelect').value).toBe('6');
  });

  test('a person no longer active is listed, marked and selected; one the list does not know is shown by id', () => {
    const gone = casePage({ staffUser: 9 });
    expect(options(gone.window)).toEqual([['', 'Nobody set'], ['1', 'Ann <b>Smith</b>'], ['6', 'Fred'], ['9', 'Gone (inactive)'], ['12', 'User 12']]);
    expect(E(gone.window, 'caseStaffSelect').value).toBe('9');
    const unknown = casePage({ staffUser: 55 });
    expect(options(unknown.window).slice(-1)).toEqual([['55', 'User 55']]);
    expect(E(unknown.window, 'caseStaffSelect').value).toBe('55');
  });

  test.each([['no firmData', null], ['no users', {}], ['a malformed list', { users: 'x' }]])(
    'with %s the box still shows what the case holds', (_n, firmData) => {
      const p = casePage({ staffUser: 6, firmData });
      expect(options(p.window)).toEqual([['', 'Nobody set'], ['6', 'User 6']]);
      expect(E(p.window, 'caseStaffSelect').value).toBe('6');
    });

  test('picking a person PATCHes staff_user as a number, updates the page\'s case, and toasts', async () => {
    const p = casePage();
    await p.pick('6');
    expect(p.calls).toEqual([{ url: '/api/cases/C1', method: 'PATCH', body: { staff_user: 6 } }]);
    expect(p.window.entityData.case.staff_user).toBe(6);
    expect(p.toasts).toEqual([{ icon: 'success', title: 'Staff updated' }]);
    expect(E(p.window, 'caseStaffSelect').value).toBe('6');
  });

  test('picking "Nobody set" PATCHes null; an inactive person just left is offered no more', async () => {
    const p = casePage({ staffUser: 9 });
    await p.pick('');
    expect(p.calls).toEqual([{ url: '/api/cases/C1', method: 'PATCH', body: { staff_user: null } }]);
    expect(p.window.entityData.case.staff_user).toBeNull();
    expect(options(p.window).map((o) => o[0])).toEqual(['', '1', '6', '12']);
  });

  test('a refused write toasts the server\'s message and the box goes back to what the case holds', async () => {
    const p = casePage({ staffUser: 1, patch: () => { throw new Error('That user is not active — pick an active user or nobody.'); } });
    await p.pick('6');
    expect(p.toasts).toEqual([{ icon: 'error', title: 'Error', text: 'That user is not active — pick an active user or nobody.' }]);
    expect(p.window.entityData.case.staff_user).toBe(1);
    expect(E(p.window, 'caseStaffSelect').value).toBe('1');
  });

  test('a re-render does not pile options up', () => {
    const p = casePage();
    p.window.renderCaseStaff({ staff_user: 6 });
    p.window.renderCaseStaff({ staff_user: null });
    expect(options(p.window)).toHaveLength(4);
  });
});

describe('case page — wiring', () => {
  test('the first render and the sync reader both draw the box; the row sits under Brand in the Overview form', () => {
    expect(CASE_HTML.match(/renderCaseStaff\(c\);/g)).toHaveLength(2);
    expect(CASE_HTML).toMatch(/if \(caseBrands\) renderCaseBrand\(c\); else loadCaseBrand\(c\);\n  renderCaseStaff\(c\);/);
    expect(CASE_HTML).toMatch(/if \(has\('brand_id'\)\) renderCaseBrand\(c\);\n  if \(has\('staff_user'\)\) renderCaseStaff\(c\);/);
    expect(CASE_HTML.indexOf('id="caseBrandRow"')).toBeLessThan(CASE_HTML.indexOf('id="caseStaffRow"'));
    expect(CASE_HTML.indexOf('id="caseStaffRow"')).toBeLessThan(CASE_HTML.indexOf('id="caseStageSelect"'));
  });
});
