/**
 * Brands BR13 — each portal shows its own cards (Fred, 2026-12-10).
 *
 *   lib/portalBrand.js cardScope(brandId)        the clause
 *   lib/portalCardEngine.js renderCards          takes it into its one SELECT
 *   routes/portal.home.js                        hands the engine the seam's brand
 *   routes/api.portalCardsAdmin.js               writes a card's portal
 *   public/portaladmin/portalCards.html          the Portal picker — run for
 *     REAL in jsdom: the page's own markup and whole inline script in a frame
 *     under a parent window playing Portal Manager's part (apiSend,
 *     setTopbarButtons). Writes are reached by dispatching on the RENDERED
 *     control and assert the exact request body.
 *
 * The SQL itself — NULL matched only by IS NULL, the stored value read back —
 * is tests/brandsBr13.mysql.test.js (real engine). getCaseView's hand-off is
 * in tests/portalCaseService.test.js.
 *
 * jsdom lays nothing out: the picker's look is the mobile survey's.
 *
 * Run:  npx jest tests/brandsBr13.test.js
 */
'use strict';

jest.mock('../lib/alerting', () => ({ alert: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../lib/auth.requireAuth', () => jest.fn(() => (req, res, next) => { req.auth = { type: 'portal', contactId: 4242 }; next(); }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const { JSDOM, VirtualConsole } = require('jsdom');

const portalBrand = require('../lib/portalBrand');
const engine = require('../lib/portalCardEngine');
const portalAuth = require('../services/portalAuthService');
const admin = require('../routes/api.portalCardsAdmin');
const { scriptGuard } = require('./helpers/scriptGuard');

const BAD_IDS = ['3', '3 OR 1=1', 0, -1, 1.5, NaN, true, {}, [3], Promise.resolve(3), ''];

describe('cardScope', () => {
  test('no brand: the cards with no brand — the firm\'s portal', () => {
    for (const none of [null, undefined]) expect(portalBrand.cardScope(none)).toEqual({ sql: ' AND brand_id IS NULL', params: [] });
  });

  test('a brand: that brand\'s cards, the id bound, never written into the text', () => {
    expect(portalBrand.cardScope(3)).toEqual({ sql: ' AND brand_id = ?', params: [3] });
    expect(portalBrand.cardScope(2147483647).sql).toBe(' AND brand_id = ?');
  });

  test('anything else throws and is never read as "the firm"', () => {
    for (const bad of BAD_IDS) expect(() => portalBrand.cardScope(bad)).toThrow(/portalBrand\.cardScope: a brand id is null or a positive integer/);
  });

  test('caseScope is unchanged by the shared body: its own alias, its own name in the error', () => {
    expect(portalBrand.caseScope(null)).toEqual({ sql: ' AND c.brand_id IS NULL', params: [] });
    expect(portalBrand.caseScope(3)).toEqual({ sql: ' AND c.brand_id = ?', params: [3] });
    expect(() => portalBrand.caseScope('3')).toThrow(/portalBrand\.caseScope:/);
  });
});

describe('renderCards asks for one portal\'s cards', () => {
  const stub = () => {
    const calls = [];
    return { calls, query: async (sql, params) => { calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params }); return [[]]; } };
  };

  test('the firm\'s portal: active cards with no brand, nothing bound', async () => {
    for (const o of [{}, { brandId: null }, { brandId: undefined }]) {
      const db = stub();
      await engine.renderCards(db, { caseId: null, contactId: 7, ...o });
      expect(db.calls.length).toBe(1);
      expect(db.calls[0].sql).toMatch(/FROM portal_cards WHERE active = 1 AND brand_id IS NULL ORDER BY sort ASC, id ASC$/);
      expect(db.calls[0].params).toEqual([]);
    }
  });

  test('a brand\'s portal: active cards of that brand, the id bound', async () => {
    const db = stub();
    await engine.renderCards(db, { caseId: null, contactId: 7, brandId: 3 });
    expect(db.calls[0].sql).toMatch(/FROM portal_cards WHERE active = 1 AND brand_id = \? ORDER BY sort ASC, id ASC$/);
    expect(db.calls[0].params).toEqual([3]);
  });

  test('a bad brand id: no cards, and the table is never read', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    for (const bad of BAD_IDS) {
      const db = stub();
      expect(await engine.renderCards(db, { caseId: null, contactId: 7, brandId: bad })).toEqual([]);
      expect(db.calls).toEqual([]);
    }
    err.mockRestore();
  });
});

describe('every caller of renderCards names the portal', () => {
  // brandId omitted is null — the firm's cards. A caller that forgets it would
  // show them on a brand's portal, so each call in the app's code must name it.
  test('each renderCards( call under routes/, services/ and lib/ passes brandId', () => {
    const root = path.join(__dirname, '..');
    const calls = [];
    for (const dir of ['routes', 'services', 'lib']) {
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) { walk(p); continue; }
          if (!e.name.endsWith('.js')) continue;
          const src = fs.readFileSync(p, 'utf8');
          const re = /\.renderCards\(/g;
          for (let m; (m = re.exec(src));) calls.push([path.relative(root, p), src.slice(m.index, src.indexOf(');', m.index))]);
        }
      };
      walk(path.join(root, dir));
    }
    expect(calls.map((c) => c[0]).sort()).toEqual(['routes/portal.home.js', 'services/portalCaseService.js']);
    for (const [file, text] of calls) expect([file, /\bbrandId\b/.test(text)]).toEqual([file, true]);
  });
});

describe('GET /api/portal/home hands the engine the seam\'s brand', () => {
  const DB = { marker: 'pool' };
  let server, base, render;
  beforeAll((done) => {
    const app = express();
    app.use((req, res, next) => { req.db = DB; next(); });
    app.use(require('../routes/portal.home'));
    server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
  });
  afterAll((done) => { server.closeAllConnections?.(); server.close(() => done()); });
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(portalAuth, 'getMe').mockResolvedValue({ name: 'Rivka' });
    render = jest.spyOn(engine, 'renderCards').mockResolvedValue([{ key: 'w' }]);
  });
  // a request that carries a brand everywhere a request can: none of it may be used
  const get = () => fetch(`${base}/api/portal/home?brand_id=9&brandId=9`, { headers: { 'x-brand-id': '9' } }).then((r) => r.json());

  test('as shipped (the seam says the firm): null', async () => {
    expect(await get()).toEqual({ status: 'success', name: 'Rivka', cards: [{ key: 'w' }] });
    expect(render.mock.calls).toEqual([[DB, { caseId: null, contactId: 4242, placement: 'home', brandId: null }]]);
  });

  test('on a brand\'s portal: the brand\'s id, whatever the request carries', async () => {
    const seam = jest.spyOn(portalBrand, 'brandIdOf').mockReturnValue(3);
    await get();
    expect(render.mock.calls).toEqual([[DB, { caseId: null, contactId: 4242, placement: 'home', brandId: 3 }]]);
    expect(seam).toHaveBeenCalledTimes(1);
    expect(seam.mock.calls[0][0].auth).toEqual({ type: 'portal', contactId: 4242 });   // it was handed the request
  });
});

describe('the admin routes: a card\'s portal', () => {
  // scripted pool: each entry answers the next query
  // registered with the script guard: a query past the script, or a scripted
  // answer never asked for, fails the test (tests/helpers/scriptGuard.js)
  const stubDb = (script) => {
    const calls = [];
    const guard = scriptGuard('stubDb', script);
    return { calls, guard, query: async (sql, params) => { calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params: params || [] }); if (!script.length) guard.overrun(sql); return [script.shift()]; } };
  };
  const card = (over) => ({ card_key: 'k', title: 'T', body_type: 'template', body_template: 'x', placement: 'case', sort: 1, active: 1, ...over });
  const row = (over) => ({ id: 9, ...card(), coded_key: null, link_url: null, link_label: null, conditions: null, brand_id: null, ...over });

  test('every read of a card selects brand_id', async () => {
    const db = stubDb([[row()], [row()]]);
    await admin._listCards(db);
    await admin._getCard(db, 9);
    for (const c of db.calls) expect(c.sql).toMatch(/SELECT id, card_key, .* active, brand_id, created_at, updated_at FROM portal_cards/);
  });

  test('create with no brand: the brands table is not read, NULL is the last value inserted', async () => {
    for (const none of [undefined, null, '']) {
      const db = stubDb([{ insertId: 9 }, [row()]]);
      await admin._createCard(db, card(none === undefined ? {} : { brand_id: none }));
      expect(db.calls[0].sql).toMatch(/INSERT INTO portal_cards \(.*sort, active, brand_id\) VALUES \((\?, ){11}\?\)/);
      expect(db.calls[0].params.length).toBe(12);
      expect(db.calls[0].params[11]).toBeNull();
    }
  });

  test('create with a brand: checked against brands first, then inserted as a number', async () => {
    for (const given of [3, '3']) {
      const db = stubDb([[{ id: 3 }], { insertId: 9 }, [row({ brand_id: 3 })]]);
      await admin._createCard(db, card({ brand_id: given }));
      expect(db.calls[0]).toEqual({ sql: 'SELECT id FROM brands WHERE id = ? LIMIT 1', params: [3] });
      expect(db.calls[1].params[11]).toBe(3);
    }
  });

  test('create with an unknown brand, or one that is not an id: 400 naming it, nothing inserted', async () => {
    const db = stubDb([[]]);
    await expect(admin._createCard(db, card({ brand_id: 99 }))).rejects.toMatchObject({
      status: 400, message: 'Card failed validation: brand_id 99 does not exist', errors: ['brand_id 99 does not exist'] });
    expect(db.calls.length).toBe(1);
    for (const bad of ['x', '3 OR 1=1', ' 3', 0, -3, 1.5, true, {}, [3], '12345678901']) {
      const none = stubDb([]);
      await expect(admin._createCard(none, card({ brand_id: bad }))).rejects.toMatchObject({ status: 400, errors: ["brand_id must be a brand id, or null for the firm's portal"] });
      expect(none.calls).toEqual([]);
    }
  });

  test('a card that fails its own validation is refused before the brand is looked at', async () => {
    const db = stubDb([]);
    await expect(admin._createCard(db, card({ title: '', brand_id: 99 }))).rejects.toMatchObject({ status: 400, errors: ['title is required'] });
    expect(db.calls).toEqual([]);
  });

  test('update without brand_id in the patch: the card keeps its portal and brands is not read', async () => {
    const db = stubDb([[row({ brand_id: 3 })], { affectedRows: 1 }, [row({ brand_id: 3, active: 0 })]]);
    await admin._updateCard(db, 9, { active: 0 });
    expect(db.calls.map((c) => c.sql.split(' ')[0])).toEqual(['SELECT', 'UPDATE', 'SELECT']);
    expect(db.calls[1].sql).toMatch(/placement = \?, sort = \?, active = \?, brand_id = \? WHERE id = \?$/);
    expect(db.calls[1].params.slice(-3)).toEqual([0, 3, 9]);
  });

  test('update with brand_id: null moves the card to the firm\'s portal; an id is checked, then written', async () => {
    const toFirm = stubDb([[row({ brand_id: 3 })], { affectedRows: 1 }, [row()]]);
    await admin._updateCard(toFirm, 9, { brand_id: null });
    expect(toFirm.calls[1].params.slice(-2)).toEqual([null, 9]);

    const toBrand = stubDb([[row()], [{ id: 4 }], { affectedRows: 1 }, [row({ brand_id: 4 })]]);
    await admin._updateCard(toBrand, 9, { brand_id: 4 });
    expect(toBrand.calls[1]).toEqual({ sql: 'SELECT id FROM brands WHERE id = ? LIMIT 1', params: [4] });
    expect(toBrand.calls[2].params.slice(-2)).toEqual([4, 9]);

    const unknown = stubDb([[row({ brand_id: 3 })], []]);
    await expect(admin._updateCard(unknown, 9, { brand_id: 99 })).rejects.toMatchObject({ status: 400 });
    expect(unknown.calls.some((c) => /^UPDATE/.test(c.sql))).toBe(false);
  });
});

// ── the page ────────────────────────────────────────────────────────────────

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public/portaladmin/portalCards.html'), 'utf8');
const SWAL_STUB = `
window.__swal = []; window.__toasts = [];
window.Swal = {
  fire: async function (o) { window.__swal.push(o); return { isConfirmed: true }; },
  mixin: function () { return { fire: function (o) { window.__toasts.push(o); return Promise.resolve({}); } }; },
};`;
const pageHtml = () => HTML
  .replace('<script src="https://cdn.jsdelivr.net/npm/sweetalert2@11"></script>', () => `<script>${SWAL_STUB}</script>`)
  .replace(/<script src=[^>]*><\/script>/g, '')
  .replace(/<link [^>]*>/g, '');

const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const clone = (x) => JSON.parse(JSON.stringify(x));

const VMC = { id: 1, slug: 'vmc', name: 'Virtual <b>Mediation</b> Center', active: 1 };
const OLD = { id: 2, slug: 'old', name: 'Old Tax Prep', active: 0 };
const TAX = { id: 3, slug: 'tax', name: 'Alpha Tax', active: 1 };
const mkCard = (id, key, over) => ({ id, card_key: key, title: key.toUpperCase(), body_type: 'template', body_template: 'x', coded_key: null,
  link_url: null, link_label: null, conditions: null, placement: 'case', sort: id, active: 1, brand_id: null, ...over });
const META = { status: 'success', whitelist: ['contacts.contact_fname'], operators: ['empty'], placements: ['case_top', 'case', 'home'],
  coded_keys: ['meeting341'], sql_param_paths: [], sql_param_paths_home: [], home_tables: ['contacts'] };

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });

async function boot({ brands = [VMC, OLD, TAX], cards = [mkCard(1, 'payment'), mkCard(2, 'vmc_pay', { brand_id: 1 })], brandsDown = false } = {}) {
  const st = { cards: clone(cards), calls: [], brands, brandsDown };
  const api = async (endpoint, method = 'GET', payload = null) => {
    st.calls.push({ endpoint, method, payload: payload == null ? null : clone(payload) });
    if (endpoint === '/api/portal-cards-admin/meta') return clone(META);
    if (endpoint === '/api/brands') { if (st.brandsDown) throw new Error('brands down'); return { status: 'success', brands: clone(st.brands) }; }
    if (endpoint === '/api/portal-cards-admin/cards' && method === 'GET') return { status: 'success', cards: clone(st.cards) };
    if (endpoint === '/api/portal-cards-admin/cards' && method === 'POST') {
      const made = { ...mkCard(50, payload.card_key), ...payload }; st.cards.push(made); return { status: 'success', card: clone(made) };
    }
    const m = /^\/api\/portal-cards-admin\/cards\/(\d+)$/.exec(endpoint);
    if (m && method === 'PUT') { const c = st.cards.find((x) => x.id === Number(m[1])); Object.assign(c, payload); return { status: 'success', card: clone(c) }; }
    if (endpoint === '/api/portal-cards-admin/preview') return { status: 'success', validation: { valid: true, errors: [] }, passes: true, conditions: { passes: true, mode: 'none', groups: [] }, card: null, hidden_reason: null, note: 'NOTE <b>x</b>', preview_case: { case_id: 'F1', docket: null, primary_contact_id: 5, primary_contact_name: 'A' } };
    if (endpoint === '/api/cases/search') return { status: 'success', cases: [{ case_id: 'F1', case_number: '25-1', contact_name: 'A' }] };
    throw new Error(`no route ${method} ${endpoint}`);
  };
  const top = new JSDOM('<!DOCTYPE html><html><body></body></html>', { runScripts: 'dangerously', url: 'https://app.test/', pretendToBeVisual: true, virtualConsole: new VirtualConsole() }).window;
  OPEN.push(top);
  top.apiSend = api;
  top.setTopbarButtons = () => {};
  const f = top.document.createElement('iframe');
  top.document.body.appendChild(f);
  await flush(5);
  const w = f.contentWindow;
  w.document.open(); w.document.write(pageHtml()); w.document.close();
  await flush();
  const $ = (sel) => w.document.querySelector(sel);
  const $$ = (sel) => [...w.document.querySelectorAll(sel)];
  const click = async (el) => { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); await flush(); };
  return {
    w, $, $$, click, st,
    setBrands: (b) => { st.brands = b; },
    setBrandsDown: (v) => { st.brandsDown = v; },
    openCard: (i) => click($$('#card-list .card-item')[i]),
    newCard: () => click($('.panel-left-head button')),
    save: () => click($$('#card-header button')[0]),
    options: () => [...$('#f-portal').options].map((o) => [o.value, o.textContent, o.selected]),
    pick: (v) => { $('#f-portal').value = v; },
    writes: () => st.calls.filter((c) => c.method !== 'GET').map((c) => [`${c.method} ${c.endpoint}`, c.payload]),
  };
}

describe('Portal Manager → Cards: the Portal picker', () => {
  test('the list names the portal of a brand\'s card, escaped, and says nothing on the firm\'s', async () => {
    const t = await boot();
    const items = t.$$('#card-list .card-item');
    expect(items[0].querySelector('.portal-note')).toBeNull();
    const note = items[1].querySelector('.portal-note');
    expect(note.textContent.trim()).toBe('Virtual <b>Mediation</b> Center');
    expect(note.querySelector('b')).toBeNull();
    expect(note.getAttribute('data-brand')).toBe('1');
  });

  test('the list says so when a card\'s brand is retired or gone', async () => {
    const t = await boot({ cards: [mkCard(1, 'a', { brand_id: 2 }), mkCard(2, 'b', { brand_id: 77 })] });
    expect(t.$$('.portal-note').map((n) => n.textContent.trim())).toEqual(['Old Tax Prep (retired)', 'brand #77']);
  });

  test('a firm card: the picker offers the firm then the active brands, the firm selected; a retired brand is not offered', async () => {
    const t = await boot();
    await t.openCard(0);
    expect(t.$('label[for="f-portal"]').textContent).toBe('Portal');
    expect(t.options()).toEqual([['', 'The firm’s portal', true], ['1', 'Virtual <b>Mediation</b> Center', false], ['3', 'Alpha Tax', false]]);
    expect(t.$('#f-portal').disabled).toBe(false);
    expect(t.$('#f-portal-hint').textContent).toBe('A card shows on one portal only. A brand’s portal shows just the cards made for it.');
  });

  test('a brand\'s card opens on its brand; a retired or missing brand is offered only to the card that carries it', async () => {
    const t = await boot({ cards: [mkCard(1, 'a', { brand_id: 1 }), mkCard(2, 'b', { brand_id: 2 }), mkCard(3, 'c', { brand_id: 77 })] });
    await t.openCard(0);
    expect(t.$('#f-portal').value).toBe('1');
    await t.openCard(1);
    expect(t.options()).toEqual([['', 'The firm’s portal', false], ['1', 'Virtual <b>Mediation</b> Center', false], ['2', 'Old Tax Prep (retired)', true], ['3', 'Alpha Tax', false]]);
    await t.openCard(2);
    expect(t.options().slice(-1)).toEqual([['77', 'Brand #77 (not found)', true]]);
  });

  test('no brands at all: a firm card shows no picker — the page is what it was — and Save still says the firm', async () => {
    const t = await boot({ brands: [], cards: [mkCard(1, 'payment')] });
    await t.openCard(0);
    expect(t.$('#f-portal')).toBeNull();
    expect(t.$('#f-portal-wrap')).toBeNull();
    await t.save();
    expect(t.writes()[0][1].brand_id).toBeNull();
  });

  test('Save sends the picked portal: a brand\'s id as a number, the firm as null', async () => {
    const t = await boot();
    await t.openCard(0);
    t.pick('3');
    await t.save();
    await t.openCard(1);
    t.pick('');
    await t.save();
    const w = t.writes();
    expect(w.map((x) => x[0])).toEqual(['PUT /api/portal-cards-admin/cards/1', 'PUT /api/portal-cards-admin/cards/2']);
    expect(w[0][1].brand_id).toBe(3);
    expect(w[1][1].brand_id).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(w[1][1], 'brand_id')).toBe(true);
  });

  test('a new card starts on the firm\'s portal and is created on the one picked', async () => {
    const t = await boot();
    await t.newCard();
    expect(t.$('#f-portal').value).toBe('');
    t.$('#f-key').value = 'vmc_docs';
    t.$('#f-title').value = 'Documents';
    t.pick('1');
    await t.save();
    const [route, body] = t.writes()[0];
    expect(route).toBe('POST /api/portal-cards-admin/cards');
    expect([body.card_key, body.brand_id]).toEqual(['vmc_docs', 1]);
  });

  test('the picked portal survives a re-render of the editor (changing the placement)', async () => {
    const t = await boot();
    await t.openCard(0);
    t.pick('3');
    const pl = t.$('#f-placement');
    pl.value = 'home';
    pl.dispatchEvent(new t.w.Event('change', { bubbles: true }));
    await flush();
    expect(t.$('#f-portal').value).toBe('3');
  });

  test('the list\'s active toggle sends { active } alone — the card keeps its portal server-side', async () => {
    const t = await boot();
    const box = t.$$('#card-list .card-item')[1].querySelector('input[type=checkbox]');
    box.checked = false;
    box.dispatchEvent(new t.w.Event('change', { bubbles: true }));
    await flush();
    expect(t.writes()).toEqual([['PUT /api/portal-cards-admin/cards/2', { active: 0 }]]);
  });

  test('brands did not load: the picker is locked and says why, and Save leaves brand_id out so the card keeps its portal', async () => {
    const t = await boot({ brandsDown: true });
    await t.openCard(1);
    expect(t.$('#f-portal').disabled).toBe(true);
    expect(t.$('#f-portal-hint').textContent).toBe('The brands could not be loaded — this card keeps the portal it has. Reload the page to change it.');
    await t.save();
    expect(Object.prototype.hasOwnProperty.call(t.writes()[0][1], 'brand_id')).toBe(false);
    // and the list still marks the card as a brand's
    expect(t.$$('.portal-note').map((n) => n.textContent.trim())).toEqual(['brand #1']);
    // a firm card shows the locked picker too: the reader is told why there is no choice
    await t.openCard(0);
    expect(t.$('#f-portal').disabled).toBe(true);
    expect(t.options()).toEqual([['', 'The firm’s portal', true]]);
    // and a brand's card is not shown as the firm's while locked
    await t.openCard(1);
    expect(t.options()).toEqual([['1', 'Brand #1', true]]);
  });

  test('Refresh loads the brands again: a first brand brings the picker, a recovered list unlocks it on the card\'s own portal, and edits in the form are kept', async () => {
    const t = await boot({ brands: [], cards: [mkCard(1, 'payment')] });
    await t.openCard(0);
    expect(t.$('#f-portal')).toBeNull();
    t.$('#f-title').value = 'Edited title';
    t.setBrands([VMC]);
    t.w.onRefresh();
    await flush();
    expect(t.options()).toEqual([['', 'The firm’s portal', true], ['1', 'Virtual <b>Mediation</b> Center', false]]);
    expect(t.$('#f-title').value).toBe('Edited title');
    // a portal picked but not yet saved survives the next change of the list
    t.pick('1');
    t.setBrands([VMC, TAX]);
    t.w.onRefresh();
    await flush();
    expect(t.$('#f-portal').value).toBe('1');
    expect(t.options().length).toBe(3);

    const d = await boot({ brandsDown: true });
    await d.openCard(1);
    expect(d.options()).toEqual([['1', 'Brand #1', true]]);
    d.setBrandsDown(false);
    d.w.onShow();
    await flush();
    expect(d.$('#f-portal').disabled).toBe(false);
    expect(d.$('#f-portal').value).toBe('1');
    expect(d.$('#f-portal-hint').textContent).toMatch(/^A card shows on one portal only/);
    await d.save();
    expect(d.writes()[0][1].brand_id).toBe(1);
  });

  test('Refresh with the brands unchanged leaves the open editor alone (a redraw would clear the preview)', async () => {
    const t = await boot();
    await t.openCard(0);
    const el = t.$('#f-portal');
    t.w.onRefresh();
    await flush();
    expect(t.$('#f-portal')).toBe(el);
  });

  test('a preview carries the card\'s portal — even with the brands unloaded — and shows the server\'s note as text', async () => {
    for (const brandsDown of [false, true]) {
      const t = await boot({ brandsDown });
      await t.openCard(1);
      t.w.pickPreviewCase('F1', '25-1');
      await flush();
      await t.click(t.$$('button').find((b) => /Preview/.test(b.textContent)));
      const [route, body] = t.writes().slice(-1)[0];
      expect(route).toBe('POST /api/portal-cards-admin/preview');
      expect(body.case_id).toBe('F1');
      expect(body.card.brand_id).toBe(1);
      const note = t.$('#pv-out .warn-note');
      expect(note.textContent).toBe('NOTE <b>x</b>');
      expect(note.querySelector('b')).toBeNull();
    }
  });
});
