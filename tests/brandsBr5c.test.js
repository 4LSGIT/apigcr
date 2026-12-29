// tests/brandsBr5c.test.js
/**
 * Brands BR5c — the case page's Brand box, and Schedule Appointment starting
 * on the case's brand.
 *
 *  1. public/case.html (Overview tab): the Brand row's own markup and its three functions
 *     (the block between "// ── Brand (cases.brand_id)" and caseTypeChanged)
 *     are lifted into jsdom with a stub shell. A change is DISPATCHED on the
 *     rendered <select>, so the inline handler's name is resolved the way a
 *     browser resolves it.
 *  2. public/scripts.js booted whole (the harness of tests/brandsBr3a.test.js):
 *     newApptDialog({ caseFixed: { brand_id } }) starts the Brand box on the
 *     case's ACTIVE brand, the confirmation link follows, the body carries it.
 *  3. Source pins: case.html hands the dialog the case's brand, the first
 *     render and the sync reader both repaint the box.
 *
 * Run:  npx jest tests/brandsBr5c.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const CASE_HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'case.html'), 'utf8');
const SCRIPTS = fs.readFileSync(path.join(__dirname, '..', 'public', 'scripts.js'), 'utf8');

const DOMS = [];
afterEach(() => DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }));
const tick = (w, ms = 20) => new Promise((r) => w.setTimeout(r, ms));
const E = (w, id) => w.document.getElementById(id);
const texts = (w, id) => [...E(w, id).options].map((o) => o.textContent);
const values = (w, id) => [...E(w, id).options].map((o) => o.value);

const LIVE = [
  { id: 1, name: 'Virtual Mediation Center', active: true },
  { id: 2, name: 'Old Brand', active: false },
  { id: 3, name: 'Tax <Prep>', active: true },
];

// ─── 1. the case page ───────────────────────────────────────────────────────
function between(src, a, b) {
  const i = src.indexOf(a); const j = src.indexOf(b, i);
  if (i < 0 || j < 0 || src.indexOf(a, i + 1) >= 0) throw new Error(`brandsBr5c: cannot lift ${a}`);
  return src.slice(i, j);
}
const ROW = between(CASE_HTML, '<div id="caseBrandRow"', '<label class="input-label">Stage</label>');
const FNS = between(CASE_HTML, '// ── Brand (cases.brand_id)', 'async function caseTypeChanged(type) {');

/** `brands`: what GET /api/brands answers ('fail' → throws). `patch`: (body) => throw to refuse. */
function casePage({ brands = LIVE, brandId = null, patch = () => {} } = {}) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div class="yc-stack">${ROW}</div></body></html>`,
    { url: 'https://app.4lsg.com/case.html', runScripts: 'dangerously' });
  DOMS.push(dom);
  const { window } = dom;
  const calls = []; const toasts = [];
  window.P = { apiSend: async (url, method, body) => {
    calls.push({ url, method, body });
    if (url === '/api/brands') { if (brands === 'fail') throw new Error('brands down'); return { status: 'success', brands }; }
    if (url === '/api/cases/C1' && method === 'PATCH') { patch(body); return { status: 'success' }; }
    throw new Error(`brandsBr5c casePage: unexpected call ${method} ${url}`);
  } };
  window.Toast = { fire: (t) => toasts.push(t) };
  window.entityData = { case: { case_id: 'C1', brand_id: brandId } };
  window.eval(`var caseID = 'C1'; function E(id) { return document.getElementById(id); }\n${FNS}
    ;window.renderCaseBrand = renderCaseBrand; window.loadCaseBrand = loadCaseBrand; window.caseBrandChanged = caseBrandChanged;`);
  const pick = async (value) => {
    const sel = E(window, 'caseBrandSelect');
    sel.value = value;
    sel.dispatchEvent(new window.Event('change', { bubbles: true }));
    await tick(window);
  };
  return { window, calls, toasts, pick, shown: () => E(window, 'caseBrandRow').style.display !== 'none' };
}

describe('case page — the Brand box', () => {
  test('the lifted markup is the row: a labelled select with the inline handler, hidden at rest', () => {
    expect(ROW).toMatch(/<div id="caseBrandRow" style="display:none">\s*<label class="input-label" for="caseBrandSelect">Brand<\/label>\s*<select id="caseBrandSelect" onchange="caseBrandChanged\(this\.value\)"><\/select>\s*<\/div>/);
  });

  test.each([['no brands', []], ['only a retired brand', [LIVE[1]]], ['a failed load', 'fail'], ['a malformed answer', null]])(
    'a firm case with %s: the row stays hidden', async (_n, brands) => {
      const p = casePage({ brands });
      await p.window.loadCaseBrand(p.window.entityData.case);
      expect(p.shown()).toBe(false);
    });

  test('a firm case, active brands: shown — the firm first and selected, active brands only, names as text', async () => {
    const p = casePage();
    await p.window.loadCaseBrand(p.window.entityData.case);
    expect(p.shown()).toBe(true);
    expect(texts(p.window, 'caseBrandSelect')).toEqual(['The firm (no brand)', 'Virtual Mediation Center', 'Tax <Prep>']);
    expect(values(p.window, 'caseBrandSelect')).toEqual(['', '1', '3']);
    expect(E(p.window, 'caseBrandSelect').value).toBe('');
    expect(E(p.window, 'caseBrandSelect').querySelector('prep')).toBeNull();
  });

  test('a branded case: its brand is selected (the id may arrive as a string)', async () => {
    for (const brandId of [3, '3']) {
      const p = casePage({ brandId });
      await p.window.loadCaseBrand(p.window.entityData.case);
      expect(E(p.window, 'caseBrandSelect').value).toBe('3');
    }
  });

  test('a case on a RETIRED brand: listed as retired and selected — even when no brand is active', async () => {
    const p = casePage({ brandId: 2 });
    await p.window.loadCaseBrand(p.window.entityData.case);
    expect(texts(p.window, 'caseBrandSelect')).toEqual(['The firm (no brand)', 'Virtual Mediation Center', 'Old Brand (retired)', 'Tax <Prep>']);
    expect(E(p.window, 'caseBrandSelect').value).toBe('2');
    const alone = casePage({ brands: [LIVE[1]], brandId: 2 });
    await alone.window.loadCaseBrand(alone.window.entityData.case);
    expect(alone.shown()).toBe(true);
    expect(E(alone.window, 'caseBrandSelect').value).toBe('2');
  });

  test('a case on a brand the list does not know: shown by its id, never as the firm', async () => {
    const p = casePage({ brands: [], brandId: 9 });
    await p.window.loadCaseBrand(p.window.entityData.case);
    expect(p.shown()).toBe(true);
    expect(texts(p.window, 'caseBrandSelect')).toEqual(['The firm (no brand)', 'Brand 9']);
    expect(E(p.window, 'caseBrandSelect').value).toBe('9');
  });

  test('picking a brand PATCHes brand_id as a number, updates the page\'s case, and toasts', async () => {
    const p = casePage();
    await p.window.loadCaseBrand(p.window.entityData.case);
    await p.pick('3');
    expect(p.calls.filter((c) => c.method === 'PATCH')).toEqual([{ url: '/api/cases/C1', method: 'PATCH', body: { brand_id: 3 } }]);
    expect(p.window.entityData.case.brand_id).toBe(3);
    expect(E(p.window, 'caseBrandSelect').value).toBe('3');
    expect(p.toasts).toEqual([{ icon: 'success', title: 'Brand updated' }]);
  });

  test('picking the firm PATCHes brand_id null; a retired brand just left is offered no more', async () => {
    const p = casePage({ brandId: 2 });
    await p.window.loadCaseBrand(p.window.entityData.case);
    await p.pick('');
    expect(p.calls.filter((c) => c.method === 'PATCH')).toEqual([{ url: '/api/cases/C1', method: 'PATCH', body: { brand_id: null } }]);
    expect(p.window.entityData.case.brand_id).toBeNull();
    expect(texts(p.window, 'caseBrandSelect')).toEqual(['The firm (no brand)', 'Virtual Mediation Center', 'Tax <Prep>']);
    expect(E(p.window, 'caseBrandSelect').value).toBe('');
  });

  test('a refused write: the error is shown and the box goes back to what the case holds', async () => {
    const p = casePage({ brandId: 1, patch: () => { throw new Error('That brand is retired'); } });
    await p.window.loadCaseBrand(p.window.entityData.case);
    await p.pick('3');
    expect(p.window.entityData.case.brand_id).toBe(1);
    expect(E(p.window, 'caseBrandSelect').value).toBe('1');
    expect(p.toasts).toEqual([{ icon: 'error', title: 'Error', text: 'That brand is retired' }]);
  });

  test('renderCaseBrand repaints from the loaded list with no fetch (the sync reader\'s path), and is a no-op before the load', async () => {
    const p = casePage();
    p.window.renderCaseBrand({ brand_id: 3 });                  // before the load: nothing to draw from
    expect(p.shown()).toBe(false);
    expect(p.calls).toEqual([]);
    await p.window.loadCaseBrand(p.window.entityData.case);
    p.window.renderCaseBrand({ brand_id: 3 });                  // another frame changed the case
    expect(E(p.window, 'caseBrandSelect').value).toBe('3');
    expect(p.calls.filter((c) => c.url === '/api/brands')).toHaveLength(1);
  });

  test('a write that lands while the list loads is what the box shows', async () => {
    const p = casePage();
    const loading = p.window.loadCaseBrand({ case_id: 'C1', brand_id: null });
    p.window.entityData.case.brand_id = 1;
    await loading;
    expect(E(p.window, 'caseBrandSelect').value).toBe('1');
  });
});

describe('case.html — wiring (source)', () => {
  test('the first render loads the list once and repaints from it afterwards', () => {
    expect(CASE_HTML).toMatch(/syncCaseTypeSelects\(c\);\n\s*if \(caseBrands\) renderCaseBrand\(c\); else loadCaseBrand\(c\);/);
  });
  test('the sync reader repaints on a brand_id change', () => {
    expect(CASE_HTML).toMatch(/if \(has\('brand_id'\)\) renderCaseBrand\(c\);/);
  });
  test('New Appointment is handed the case\'s brand', () => {
    expect(CASE_HTML).toMatch(/caseFixed:\s*\{ id: caseID, label: caseLabel, case_type: c\.case_type \|\| null,[^\n]*\n\s*brand_id: c\.brand_id == null \? null : c\.brand_id \}/);
  });
  test('the handler\'s name is no member of document, a form or an element', () => {
    const dom = new JSDOM('<!DOCTYPE html><form><select id="s"></select></form>'); DOMS.push(dom);
    const d = dom.window.document;
    for (const o of [d, d.forms[0], d.getElementById('s')]) expect('caseBrandChanged' in o).toBe(false);
  });
});

// ─── 2. Schedule Appointment on a case ──────────────────────────────────────
function boot(brands) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://app.4lsg.com/index.html', runScripts: 'dangerously' });
  DOMS.push(dom);
  const { window } = dom;
  const calls = [];
  window.apiSend = async (url, method, body) => {
    calls.push({ url, method, body });
    if (url === '/api/brands') { if (brands === 'fail') throw new Error('brands down'); return { status: 'success', brands }; }
    if (url.startsWith('/api/calendar-types/options')) {
      return { status: 'success', data: [{ option_id: 2, type_key: 'ss', label: 'Strategy Session', type_label: 'Strategy Session', length: 15, kind: 'meeting' }] };
    }
    if (url === '/api/appts') return { status: 'success', appt_id: 500, title: 'ok', message: 'ok' };
    if (url === '/api/availability') return { slots: {} };
    return { status: 'success' };
  };
  window.firmData = { users: [{ user: 1, user_name: 'Stuart', does_appts: 1 }], settings: {}, currentUser: { user: 1 }, firmTimezone: 'America/Detroit' };   // as the shell holds it: an appointment time is checked against the firm's now
  const swal = { last: null };
  window.Swal = {
    mixin: () => ({ fire: () => {} }),
    isLoading: () => false,
    showValidationMessage: (m) => { swal.validation = m; },
    resetValidationMessage: () => {},
    close: () => {},
    fire: (cfg) => {
      swal.last = cfg;
      window.document.body.innerHTML = `<div class="swal2-popup">${cfg.html || ''}</div>`;
      if (cfg.didOpen) cfg.didOpen();
      return new Promise(() => {});
    },
  };
  window.eval(SCRIPTS + '\n;window.E = E;');
  return { window, calls, swal };
}
// One link text for the firm and for a brand: {{firm.public_url}} is resolved at send time
// against the appointment's brand (appts.brand_id, NULL = the firm), so the body's brand_id
// is what tells them apart. tests/manageLinkFirmAddress.test.js pins that no host is written.
const FIRM_LINK = '{{firm.public_url}}/m/{{appts.appt_manage_token|default:}}';
const BRAND_LINK = '{{firm.public_url}}/m/{{appts.appt_manage_token|default:}}';
const future = () => new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 16);
const OPEN = (brandId) => ({ contactFixed: { id: 3, label: 'Jane' }, caseFixed: { id: 'C1', label: '26-1', case_type: 'Mediation', ...(brandId === undefined ? {} : { brand_id: brandId }) } });

async function fillIn(window) {
  const sel = E(window, 'naTypeSelect');
  sel.value = 'ss'; sel.dispatchEvent(new window.Event('change'));
  E(window, 'naDate').value = future();
  E(window, 'naSMS').checked = true;
  E(window, 'naSMS').dispatchEvent(new window.Event('change', { bubbles: true }));
}

describe('Schedule Appointment opened on a case', () => {
  test.each([[3, '3'], ['3', '3'], [1, '1']])('the case\'s active brand %j: the Brand box starts on it', async (brandId, want) => {
    const { window } = boot(LIVE);
    window.newApptDialog(OPEN(brandId));
    await tick(window);
    expect(E(window, 'naBrand').value).toBe(want);
  });

  test.each([['no brand on the case', null], ['caseFixed without the key', undefined], ['a retired brand', 2], ['an unknown brand', 99], ['zero', 0]])(
    '%s: the firm', async (_n, brandId) => {
      const { window } = boot(LIVE);
      window.newApptDialog(OPEN(brandId));
      await tick(window);
      expect(E(window, 'naBrand').value).toBe('');
      expect(texts(window, 'naBrand')).toEqual(['The firm (no brand)', 'Virtual Mediation Center', 'Tax <Prep>']);
    });

  test('a dialog with no case: the firm, as before', async () => {
    const { window } = boot(LIVE);
    window.newApptDialog({ contactFixed: { id: 3, label: 'Jane' } });
    await tick(window);
    expect(E(window, 'naBrand').value).toBe('');
  });

  test('the confirmation link and the body follow the preselected brand — staff typed nothing in the Brand box', async () => {
    const { window, calls, swal } = boot(LIVE);
    window.newApptDialog(OPEN(3));
    await tick(window);
    await fillIn(window);
    expect(E(window, 'naConfirmMsg').value.endsWith('To view or cancel it: ' + BRAND_LINK)).toBe(true);
    const out = await swal.last.preConfirm();
    expect(out && out.data).toBeTruthy();
    expect(calls.find((c) => c.url === '/api/appts').body).toMatchObject({ contact_id: 3, brand_id: 3 });
  });

  test('a confirmation already on screen is rewritten when the case\'s brand arrives', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { window } = boot(LIVE);
    const real = window.apiSend;
    window.apiSend = async (url, ...rest) => { if (url === '/api/brands') await gate; return real(url, ...rest); };
    window.newApptDialog(OPEN(3));
    await tick(window);
    await fillIn(window);
    expect(E(window, 'naConfirmMsg').value.endsWith(FIRM_LINK)).toBe(true);      // the list has not loaded yet
    release();
    await tick(window);
    expect(E(window, 'naBrand').value).toBe('3');
    expect(E(window, 'naConfirmMsg').value.endsWith(BRAND_LINK)).toBe(true);
  });

  test('staff can still change it: back to the firm sends no brand_id and the firm link', async () => {
    const { window, calls, swal } = boot(LIVE);
    window.newApptDialog(OPEN(3));
    await tick(window);
    await fillIn(window);
    E(window, 'naBrand').value = '';
    E(window, 'naBrand').dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(E(window, 'naConfirmMsg').value.endsWith(FIRM_LINK)).toBe(true);
    await swal.last.preConfirm();
    expect('brand_id' in calls.find((c) => c.url === '/api/appts').body).toBe(false);
  });
});
