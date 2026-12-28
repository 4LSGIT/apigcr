// tests/leadsL1b.pages.test.js
//
/**
 * Leads L1b — the two new controls on the Booking Manager's view editor
 * (public/bookingviewsmanager.html), run for REAL in jsdom: the page's own
 * markup and whole inline script as the top window (the harness of
 * tests/bookingBrandPicker.test.js), window.apiSend an in-memory API that
 * records every call. Driven on the rendered controls only.
 *
 *   · "Create a case when someone books" (#f-case-type): "No" first, then the
 *     firm's case types from firmData.settings.case_types (the fe-case_types
 *     row the server checks a save against). A stored type the list does not
 *     hold is its OWN option and is sent back unchanged — opening and saving a
 *     view must never turn the setting off or re-point it.
 *   · "Share image URL" (#f-share-image): loaded, sent trimmed, null when blank.
 *   · the markup: labels and hints by the page's classes, no inline style, no
 *     inline handler.
 *
 * The brand page's share image field is tested in tests/configBrandsTab.test.js.
 *
 * Run:  npx jest tests/leadsL1b.pages.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const RAW = fs.readFileSync(path.join(__dirname, '..', 'public', 'bookingviewsmanager.html'), 'utf8');
const HTML = RAW.replace(/<script src=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');

const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const clone = (x) => JSON.parse(JSON.stringify(x));

const VIEW = (id, slug, extra = {}) => ({
  id, slug, title: `Book ${slug}`, subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, active: 1,
  appt_type: 'Consultation', type_key: 'consult', platform: 'telephone', appt_length: 30, granularity_min: 15, buffer_min: 0,
  min_notice_min: 120, horizon_days: 30, source_tag: null, page_windows: null, provider_mode: 'client_choice', provider_ids: [1],
  identity_mode: 'public', collect_note: 0, confirm_template: 'Confirmed.', confirm_sms: 1, confirm_email: 0, hook_id: null,
  thankyou_html: null, redirect_url: null, footer_html: null, brand_id: null, created_at: '2026-12-01T00:00:00Z',
  create_case_type: null, share_image_url: null, ...extra,
});
const VIEWS = [
  VIEW(1, 'plain'),
  VIEW(2, 'bk', { create_case_type: 'Bankruptcy', share_image_url: 'https://cdn.example/share.png' }),
  VIEW(3, 'gone', { create_case_type: 'Probate <old>' }),
  VIEW(4, 'cased', { create_case_type: 'bankruptcy' }),
];
// An older answer: the server row has neither column (the migration has not run).
const BARE = (() => { const v = VIEW(5, 'bare'); delete v.create_case_type; delete v.share_image_url; return v; })();
const TYPES = { Bankruptcy: ['Chapter 7', 'Chapter 13'], 'Civil Litigation': [], Other: [] };

const NO = ['', 'No — the appointment is linked to the contact only'];
const LISTED = [['Bankruptcy', 'Yes — Bankruptcy'], ['Civil Litigation', 'Yes — Civil Litigation'], ['Other', 'Yes — Other']];

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });

async function boot({ views = VIEWS, settings = { case_types: TYPES } } = {}) {
  const calls = [];
  async function api(endpoint, method = 'GET', payload) {
    calls.push({ endpoint, method, payload: payload == null ? null : clone(payload) });
    const p = String(endpoint).split('?')[0];
    if (method !== 'GET') return { status: 'success', id: 50 };
    if (p === '/api/booking-views/providers') return { providers: [{ id: 1, name: 'Pat Provider' }] };
    if (p === '/api/hooks') return { hooks: [] };
    if (p === '/api/calendar-types') return { data: [{ type_key: 'consult', label: 'Consultation' }] };
    if (p === '/api/booking-views') return { views: clone(views) };
    if (p === '/api/brands') return { status: 'success', brands: [] };
    return {};
  }
  const dom = new JSDOM(HTML, {
    runScripts: 'dangerously', url: 'https://app.test/bookingviewsmanager.html', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.apiSend = api;
      window.firmData = settings === null ? undefined : { settings, publicUrl: 'https://firm.example' };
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
    pick: (v) => { const el = $('#f-case-type'); el.value = v; el.dispatchEvent(new w.Event('change', { bubbles: true })); },
    type: (id, v) => { const el = $('#' + id); el.value = v; el.dispatchEvent(new w.Event('input', { bubbles: true })); },
    options: () => [...$('#f-case-type').options].map((o) => [o.value, o.textContent]),
    hint: () => $('#f-case-type-hint').textContent,
    save: () => click($('#f-save')),
    writes: () => calls.filter((c) => c.method !== 'GET'),
    lastBody: () => calls.filter((c) => c.method !== 'GET').slice(-1)[0].payload,
  };
}

describe('the case picker', () => {
  test('a view with no case: "No" is selected, the firm\'s types follow in the setting\'s order; saving sends null', async () => {
    const t = await boot();
    await t.openView(1);
    expect(t.options()).toEqual([NO, ...LISTED]);
    expect(t.$('#f-case-type').value).toBe('');
    expect(t.hint()).toMatch(/^With a case type, a booking joins the contact's open lead of that type, or opens a new case of that type/);
    await t.save();
    expect(t.writes().map((c) => [c.method, c.endpoint])).toEqual([['PATCH', '/api/booking-views/1']]);
    expect(t.lastBody().create_case_type).toBeNull();
  });

  test('a stored type the firm has is selected and sent back; picking another sends that one; picking No sends null', async () => {
    const t = await boot();
    await t.openView(2);
    expect(t.options()).toEqual([NO, ...LISTED]);
    expect(t.$('#f-case-type').value).toBe('Bankruptcy');
    await t.save();
    expect(t.lastBody().create_case_type).toBe('Bankruptcy');
    await t.openView(2);
    t.pick('Civil Litigation');
    await t.save();
    expect(t.lastBody().create_case_type).toBe('Civil Litigation');
    await t.openView(2);
    t.pick('');
    await t.save();
    expect(t.lastBody().create_case_type).toBeNull();
  });

  test('a stored type in another letter case selects the firm\'s own option, with no extra one', async () => {
    const t = await boot();
    await t.openView(4);
    expect(t.options()).toEqual([NO, ...LISTED]);
    expect(t.$('#f-case-type').value).toBe('Bankruptcy');
  });

  test('a stored type the firm no longer has is its own option (escaped), selected, said so, and saved back unchanged', async () => {
    const t = await boot();
    await t.openView(3);
    expect(t.options()).toEqual([NO, ...LISTED, ['Probate <old>', 'Yes — Probate <old> (not a current case type)']]);
    expect(t.$('#f-case-type').value).toBe('Probate <old>');
    expect(t.$('#f-case-type').querySelector('old')).toBeNull();
    expect(t.hint()).toMatch(/^This view names a case type the firm no longer has: bookings on it are refused until another is picked\. /);
    await t.save();
    expect(t.lastBody().create_case_type).toBe('Probate <old>');
  });

  test('the next view opened does not inherit the previous view\'s extra option', async () => {
    const t = await boot();
    await t.openView(3);
    await t.openView(1);
    expect(t.options()).toEqual([NO, ...LISTED]);
    expect(t.$('#f-case-type').value).toBe('');
    expect(t.hint()).not.toMatch(/no longer has/);
  });

  test.each([
    ['no settings at all', {}],
    ['no firmData', null],
    ['an array', { case_types: ['Bankruptcy'] }],
    ['unparseable text', { case_types: '{oops' }],
  ])('the types cannot be read (%s): the stored type is still offered and sent back, and the hint says to reload', async (_n, settings) => {
    const t = await boot({ settings });
    await t.openView(2);
    expect(t.options()).toEqual([NO, ['Bankruptcy', 'Yes — Bankruptcy']]);
    expect(t.$('#f-case-type').value).toBe('Bankruptcy');
    expect(t.hint()).toMatch(/^The firm's case types could not be read here — reload YisraCase to pick one\. /);
    expect(t.hint()).not.toMatch(/no longer has/);
    await t.save();
    expect(t.lastBody().create_case_type).toBe('Bankruptcy');
  });

  test('the setting as JSON text is read too', async () => {
    const t = await boot({ settings: { case_types: JSON.stringify(TYPES) } });
    await t.openView(1);
    expect(t.options()).toEqual([NO, ...LISTED]);
  });

  test('a new view starts on No and POSTs null unless a type is picked', async () => {
    const t = await boot();
    await t.click(t.$('#new-btn'));
    expect(t.$('#f-case-type').value).toBe('');
    t.type('f-slug', 'new-one');
    t.type('f-title', 'New one');
    t.type('f-appt-type', 'Consultation');
    { const el = t.$('#f-type-key'); el.value = 'consult'; el.dispatchEvent(new t.w.Event('change', { bubbles: true })); }
    await t.click(t.$('#f-providers input'));
    t.pick('Other');
    await t.save();
    expect(t.$('#modal-err').classList.contains('show') ? t.$('#modal-err').textContent : null).toBeNull();
    const w = t.writes();
    expect(w.map((c) => [c.method, c.endpoint])).toEqual([['POST', '/api/booking-views']]);
    expect(w[0].payload.create_case_type).toBe('Other');
    expect(w[0].payload.share_image_url).toBeNull();
  });

  test('a row without the columns (the migration has not run) reads as No and no picture', async () => {
    const t = await boot({ views: [BARE] });
    await t.openView(5);
    expect([t.$('#f-case-type').value, t.$('#f-share-image').value]).toEqual(['', '']);
    await t.save();
    expect([t.lastBody().create_case_type, t.lastBody().share_image_url]).toEqual([null, null]);
  });
});

describe('the share image field', () => {
  test('loads the stored address, sends it trimmed, null when cleared', async () => {
    const t = await boot();
    await t.openView(2);
    expect(t.$('#f-share-image').value).toBe('https://cdn.example/share.png');
    t.type('f-share-image', '  https://cdn.example/new.jpg ');
    await t.save();
    expect(t.lastBody().share_image_url).toBe('https://cdn.example/new.jpg');
    await t.openView(2);
    t.type('f-share-image', '   ');
    await t.save();
    expect(t.lastBody().share_image_url).toBeNull();
  });

  test('a view with none opens blank — the previous view\'s address is not left in the box', async () => {
    const t = await boot();
    await t.openView(2);
    await t.openView(1);
    expect(t.$('#f-share-image').value).toBe('');
  });
});

describe('the markup', () => {
  const dom = new JSDOM(RAW.replace(/<script[\s\S]*?<\/script>/g, ''));
  const doc = dom.window.document;
  afterAll(() => dom.window.close());

  test.each([['f-case-type', 'SELECT'], ['f-share-image', 'INPUT']])('#%s sits in a .field with a label for it and a .hint, and carries no inline style or handler', (id, tag) => {
    const el = doc.getElementById(id);
    expect(el.tagName).toBe(tag);
    const field = el.parentElement;
    expect(field.className).toBe('field');
    expect(field.querySelector('label').getAttribute('for')).toBe(id);
    expect(field.querySelectorAll('.hint')).toHaveLength(1);
    for (const n of [field, ...field.querySelectorAll('*')]) {
      expect(n.getAttributeNames().filter((a) => a === 'style' || /^on/.test(a))).toEqual([]);
    }
  });

  test('the share image hint names what a preview needs; the field is capped at the column\'s 500', () => {
    const el = doc.getElementById('f-share-image');
    expect(el.getAttribute('maxlength')).toBe('500');
    expect(el.parentElement.querySelector('.hint').textContent).toMatch(/PNG or JPG, 1200 × 630 — not an SVG\. Empty = the brand's share image, else the logo\./);
  });

  test('the three functions this slice adds are not names a document or element member could shadow', () => {
    for (const fn of ['firmCaseTypes', 'renderCaseTypeSelect']) {
      expect(RAW).toContain(`function ${fn}(`);
      expect(fn in doc).toBe(false);
      expect(fn in doc.createElement('select')).toBe(false);
    }
  });
});
