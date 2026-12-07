// tests/bookingBrandPicker.test.js
//
/**
 * Brands arc BR1c — the brand picker on the Booking Manager's view editor
 * (public/bookingviewsmanager.html), run for REAL in jsdom: the page's own
 * markup and whole inline script as the top window, with window.apiSend (the
 * page's one transport, read off window.top) an in-memory API that answers
 * the page's five GETs from fixtures and records every call.
 *
 * Driven on the rendered controls only: a click on the list row or
 * "+ New View" opens the editor, a change event on #f-brand picks, a click on
 * #f-save saves; the request body is asserted as sent.
 *
 * The four cases the picker has:
 *   · the firm          — brand_id null (first option, "The firm (no brand)");
 *   · a brand           — its id, as a number;
 *   · retired but attached — a retired brand is offered ONLY on the view that
 *     already carries it, marked retired, and saving keeps it;
 *   · the brands did not load — the firm option only, disabled, a sentence
 *     saying so, and Save sends NO brand_id key (the PATCH is partial —
 *     routes/api.bookingViews.js merges onto the stored row — so the view
 *     keeps its brand). It must never silently null a brand.
 * And the list: the brand's name on each row that has one.
 *
 * Mutation-checked (the BR1c worker report).
 *
 * Run:  npx jest tests/bookingBrandPicker.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'bookingviewsmanager.html'), 'utf8')
  .replace(/<script src=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');

const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const clone = (x) => JSON.parse(JSON.stringify(x));

const VIEW = (id, slug, brand_id) => ({
  id, slug, title: `Book ${slug}`, subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, active: 1,
  appt_type: 'Consultation', type_key: 'consult', platform: 'telephone', appt_length: 30, granularity_min: 15, buffer_min: 0,
  min_notice_min: 120, horizon_days: 30, source_tag: null, page_windows: null, provider_mode: 'client_choice', provider_ids: [1],
  identity_mode: 'public', collect_note: 0, confirm_template: 'Confirmed.', confirm_sms: 1, confirm_email: 0, hook_id: null,
  thankyou_html: null, redirect_url: null, footer_html: null, brand_id, created_at: '2026-12-01T00:00:00Z',
});
const VIEWS = [VIEW(1, 'consult', null), VIEW(2, 'mediate', 7), VIEW(3, 'old-tax', 8), VIEW(4, 'ghost', 99)];
const BRANDS = [
  { id: 9, slug: 'alpha', name: 'Alpha <Tax>', active: 1 },
  { id: 7, slug: 'vmc', name: 'Virtual Mediation Center', active: 1 },
  { id: 8, slug: 'old-tax', name: 'Old Tax Prep', active: 0 },
];
const FAILED_MSG = 'The brands could not be loaded — this view keeps the brand it has. Reload the page to change it.';

// The page's toast timer outlives a test: close every window it opened.
const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });

async function boot({ brands = BRANDS, views = VIEWS } = {}) {
  const calls = [];
  async function api(endpoint, method = 'GET', payload) {
    calls.push({ endpoint, method, payload: payload == null ? null : clone(payload) });
    const p = String(endpoint).split('?')[0];
    if (method !== 'GET') return { status: 'success', id: 50 };
    if (p === '/api/booking-views/providers') return { providers: [{ id: 1, name: 'Pat Provider' }] };
    if (p === '/api/hooks') return { hooks: [] };
    if (p === '/api/calendar-types') return { data: [{ type_key: 'consult', label: 'Consultation' }] };
    if (p === '/api/booking-views') return { views: clone(views) };
    if (p === '/api/brands') {
      if (brands === 'throw') throw Object.assign(new Error('boom'), { status: 500 });
      if (brands === 'shape') return { status: 'success' };              // an answer with no list is a failed load too
      return { status: 'success', brands: clone(brands) };
    }
    return {};
  }
  const dom = new JSDOM(HTML, {
    runScripts: 'dangerously', url: 'https://app.test/bookingviewsmanager.html', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.apiSend = api;
      window.firmData = { settings: {}, publicUrl: 'https://firm.example' };
      window.Element.prototype.scrollIntoView = () => {};
      window.confirm = () => { throw new Error('unexpected confirm'); };
    },
  });
  const w = dom.window;
  OPEN.push(w);
  await flush();
  const $ = (sel) => w.document.querySelector(sel);
  const click = async (el) => { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); await flush(); };
  return {
    w, $, calls, click,
    openView: (id) => click($(`tr[data-id="${id}"] td`)),
    pick: (v) => { const el = $('#f-brand'); el.value = v; el.dispatchEvent(new w.Event('change', { bubbles: true })); },
    options: () => [...$('#f-brand').options].map((o) => [o.value, o.textContent]),
    save: () => click($('#f-save')),
    writes: () => calls.filter((c) => c.method !== 'GET'),
    err: () => ($('#modal-err').classList.contains('show') ? $('#modal-err').textContent : null),
    titleCell: (id) => $(`tr[data-id="${id}"] td:nth-child(2)`).textContent.trim(),
  };
}

const FIRM = ['', 'The firm (no brand)'];

describe('the picker', () => {
  test('one GET /api/brands at boot, beside the page\'s other reference data', async () => {
    const t = await boot();
    expect(t.calls.map((c) => c.endpoint).filter((e) => e === '/api/brands')).toHaveLength(1);
    expect(t.writes()).toEqual([]);
  });

  test('THE FIRM: first option, selected on a view with no brand and on a new view; saved as brand_id null', async () => {
    const t = await boot();
    await t.openView(1);
    expect(t.options()).toEqual([FIRM, ['9', 'Alpha <Tax>'], ['7', 'Virtual Mediation Center']]);   // active only; retired 8 not offered
    expect([t.$('#f-brand').value, t.$('#f-brand').disabled]).toEqual(['', false]);
    expect(t.$('#f-brand-hint').textContent).toBe('Whose booking page this is. Brands are set up in YisraCase Config → Brands.');
    await t.save();
    expect(t.err()).toBeNull();
    expect(t.writes().map((c) => [c.method, c.endpoint, c.payload.brand_id, 'brand_id' in c.payload])).toEqual([['PATCH', '/api/booking-views/1', null, true]]);

    await t.click(t.$('#new-btn'));
    expect([t.options()[0], t.$('#f-brand').value]).toEqual([FIRM, '']);
  });

  test('A BRAND: picking one saves its id as a number; picking the firm again saves null', async () => {
    const t = await boot();
    await t.openView(1);
    t.pick('7');
    await t.save();
    await t.openView(2);
    expect(t.$('#f-brand').value).toBe('7');                    // the stored brand is selected
    t.pick('');
    await t.save();
    expect(t.writes().map((c) => [c.endpoint, c.payload.brand_id])).toEqual([['/api/booking-views/1', 7], ['/api/booking-views/2', null]]);
    expect(typeof t.writes()[0].payload.brand_id).toBe('number');
  });

  test('a new view with a brand: POST carries it', async () => {
    const t = await boot();
    await t.click(t.$('#new-btn'));
    const set = (id, v) => { t.$('#' + id).value = v; };
    set('f-slug', 'tax'); set('f-title', 'Book tax'); set('f-appt-type', 'Consultation');
    t.$('#f-type-key').value = 'consult';
    t.$('#f-providers input').checked = true;
    t.pick('9');
    await t.save();
    expect(t.err()).toBeNull();
    expect(t.writes().map((c) => [c.method, c.endpoint, c.payload.brand_id])).toEqual([['POST', '/api/booking-views', 9]]);
  });

  test('RETIRED BUT ATTACHED: offered only on the view that carries it, marked retired, and a save keeps it', async () => {
    const t = await boot();
    await t.openView(3);
    expect(t.options()).toEqual([FIRM, ['9', 'Alpha <Tax>'], ['7', 'Virtual Mediation Center'], ['8', 'Old Tax Prep (retired)']]);
    expect(t.$('#f-brand').value).toBe('8');
    await t.save();
    expect(t.writes().map((c) => [c.endpoint, c.payload.brand_id])).toEqual([['/api/booking-views/3', 8]]);
    await t.openView(2);                                        // another view: the retired brand is not offered
    expect(t.options().map((o) => o[0])).toEqual(['', '9', '7']);
  });

  test('a brand the list does not hold stays on the view, as its own option', async () => {
    const t = await boot();
    await t.openView(4);
    expect(t.options().slice(-1)).toEqual([['99', 'Brand #99 (not found)']]);
    expect(t.$('#f-brand').value).toBe('99');
    await t.save();
    expect(t.writes()[0].payload.brand_id).toBe(99);
  });

  test.each(['throw', 'shape'])('THE BRANDS DID NOT LOAD (%s): the firm option only, disabled, it says so — and Save sends NO brand_id, so the view keeps its brand', async (mode) => {
    const t = await boot({ brands: mode });
    await t.openView(2);                                        // this view carries brand 7
    expect(t.options()).toEqual([FIRM]);
    expect(t.$('#f-brand').disabled).toBe(true);
    expect(t.$('#f-brand-hint').textContent).toBe(FAILED_MSG);
    await t.save();
    expect(t.err()).toBeNull();
    const w = t.writes();
    expect(w.map((c) => [c.method, c.endpoint])).toEqual([['PATCH', '/api/booking-views/2']]);
    expect('brand_id' in w[0].payload).toBe(false);
    expect(w[0].payload.slug).toBe('mediate');                  // the rest of the view is still saved
    // a new view under the same failure: the same locked picker, and its POST carries no brand_id either
    // (the server defaults a new view to the firm)
    await t.click(t.$('#new-btn'));
    expect([t.options(), t.$('#f-brand-hint').textContent]).toEqual([[FIRM], FAILED_MSG]);
    t.$('#f-slug').value = 'tax'; t.$('#f-title').value = 'Book tax'; t.$('#f-appt-type').value = 'Consultation';
    t.$('#f-type-key').value = 'consult';
    t.$('#f-providers input').checked = true;
    await t.save();
    expect(t.err()).toBeNull();
    const post = t.writes()[1];
    expect([post.method, post.endpoint, post.payload.slug, 'brand_id' in post.payload]).toEqual(['POST', '/api/booking-views', 'tax', false]);
  });

  test('the rest of the page loads when the brands do not (reference data never blocks the list)', async () => {
    const t = await boot({ brands: 'throw' });
    expect(t.w.document.querySelectorAll('tr[data-id]')).toHaveLength(4);
  });
});

describe('the list', () => {
  test('a view with a brand shows its name beside the title (retired marked, escaped); a firm view shows none', async () => {
    const t = await boot();
    expect(t.titleCell(1)).toBe('Book consult');
    expect(t.titleCell(2)).toBe('Book mediate · Virtual Mediation Center');
    expect(t.titleCell(3)).toBe('Book old-tax · Old Tax Prep (retired)');
    expect(t.titleCell(4)).toBe('Book ghost · brand #99');
    expect(t.$('tr[data-id="2"] [data-brand]').getAttribute('data-brand')).toBe('7');
    expect(t.$('tr[data-id="1"] [data-brand]')).toBeNull();
  });

  test('a brand name is text, never markup — in the list and in the picker', async () => {
    const views = [VIEW(1, 'consult', 9)];
    const t = await boot({ views });
    expect(t.titleCell(1)).toBe('Book consult · Alpha <Tax>');
    expect(t.$('tr[data-id="1"] tax')).toBeNull();
    await t.openView(1);
    expect(t.$('#f-brand tax')).toBeNull();
  });

  test('with the brands unloaded a branded view still shows that it has one', async () => {
    const t = await boot({ brands: 'throw' });
    expect(t.titleCell(2)).toBe('Book mediate · brand #7');
  });
});
