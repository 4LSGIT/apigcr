// tests/configBrandsTab.test.js
//
/**
 * Brands arc BR1c — Config → Brands (public/caseconfig/brands.html), run for
 * REAL in jsdom: the page's own markup and whole inline script in a frame,
 * under a parent window playing the Config shell's part (apiSend,
 * setTopbarButtons, firmData, the configCanEdit getter). apiSend is an
 * in-memory brands API shaped from routes/api.brands.js (GET → {brands},
 * POST / PATCH → {brand}; a PATCH merges only the keys it was sent) plus
 * GET /api/app-settings?home=firm for the "Blank = the firm's: …" hints.
 * SweetAlert2 (a CDN library, not the module under test) is a stub that
 * records each dialog and answers what the test set.
 *
 * Every write here is reached by dispatching on the RENDERED control (a click
 * on the list row, the New / Save / Retire buttons; input events on the
 * fields) — never by calling a page function — and asserts the exact request
 * body. The two shell hooks (onNew, onAccess, onRefresh) are the shell's own
 * entry points and are called as the shell calls them.
 *
 * Locks: the list (active first, retired marked); the inherit hints and their
 * two fallbacks; the sender pickers; create (every field, null for a blank);
 * edit (only what changed); clear-to-inherit (null); retire / restore behind
 * the app's dialog, never window.confirm; no delete anywhere; the server's
 * message verbatim; the dirty guards; the §3b read-only handshake and THE
 * SWEEP (every rendered control driven → no write reaches apiSend).
 *
 * jsdom applies no text-transform and lays nothing out: what this file says
 * about visibility is `hidden` / computed `display` only. The layout is the
 * mobile survey's (scripts/mobile-survey, the brands sub-tab and its editor).
 *
 * Mutation-checked (the BR1c worker report).
 *
 * Run:  npx jest tests/configBrandsTab.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/caseconfig/brands.html'), 'utf8');
const SHELL = fs.readFileSync(path.join(ROOT, 'public/caseConfigManager.html'), 'utf8');

const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const clone = (x) => JSON.parse(JSON.stringify(x));
const isWrite = (c) => !/^(GET|HEAD)$/i.test(c.method || 'GET');

const SESSION_MSG = 'Your session predates a permissions change — sign out and back in.';
const RO_MSG = 'Read-only — changing YisraCase Config needs the admin permission.';

const SWAL_STUB = `
window.__swal = []; window.__toasts = []; window.__swalAnswer = true;
window.Swal = {
  fire: async function (o) { window.__swal.push(o); return { isConfirmed: !!window.__swalAnswer }; },
  mixin: function () { return { fire: function (o) { window.__toasts.push(o); return Promise.resolve({}); } }; },
};`;
const pageHtml = (swal = true) => HTML
  .replace('<script src="https://cdn.jsdelivr.net/npm/sweetalert2@11"></script>', () => (swal ? `<script>${SWAL_STUB}</script>` : ''))
  .replace(/<script src=[^>]*><\/script>/g, '')
  .replace(/<link [^>]*>/g, '');

// ── Fixtures (synthetic) ───────────────────────────────────────────────────
const NULLS = { logo_url: null, phone: null, site_url: null, email: null, docs_email: null, postal_address: null, sms_from: null, email_from: null, staff_user: null,
  manage_cancel_template: null, manage_reschedule_template: null, manage_fallback_url: null, public_url: null, favicon_url: null, accent_color: null, marketing_footer: null };
const VMC = { ...NULLS, id: 1, slug: 'vmc', name: 'Virtual Mediation Center', active: 1,
  phone: '2485550100', site_url: 'https://vmc.example/', email: 'office@vmc.example',
  postal_address: ['1 Main St', 'Troy, MI 48084'], sms_from: '5555550101',
  manage_reschedule_template: 'Hi {{contacts.contact_fname}}, moved.',
  manage_fallback_url: { url: 'https://vmc.example/book', button_text: 'Book again' }, public_url: 'https://vmc.example' };
const OLD = { ...NULLS, id: 2, slug: 'old-tax', name: 'Old Tax Prep', active: 0 };
const ALPHA = { ...NULLS, id: 3, slug: 'alpha', name: 'Alpha Tax', active: 1, sms_from: '5555550999', email_from: 'gone@example.com' };

const FIRM_DATA = {
  phoneLines: [{ phone_number: '5555550100', display_name: 'Main Line' }, { phone_number: '+1 (555) 555-0101', display_name: 'Automations' }],
  emailFrom: [{ email: 'Office@Example.com', from_name: 'Example Law' }, { email: 'auto@example.com', from_name: '' }],
  settings: { firm_phone: '5555550177', firm_logo_url: 'https://firm.example/fe-logo.png' },
  users: [{ user: 0, user_name: 'Automation', active: true }, { user: 1, user_name: 'Ann <b>Smith</b>', active: true },
    { user: 6, user_name: 'Fred', active: true }, { user: 9, user_name: 'Gone', active: false }],
};
const LONG = 'Sorry to see you go. '.repeat(20).trim();
const FIRM_SETTINGS = [
  { key: 'fe-firm_phone', value: '2484179800', type: 'phone' },
  { key: 'firm_email', value: 'office@firm.example', type: 'email' },
  { key: 'firm_address', value: '["10 Firm Rd","Detroit, MI"]', type: 'json_array' },
  { key: 'sms_default_from', value: '5555550100', type: 'phone' },
  { key: 'manage_cancel_template', value: LONG, type: 'template' },
  { key: 'manage_fallback_url', value: '{"url":"https://firm.example/book","button_text":"Book"}', type: 'json' },
  { key: 'email_default_from', value: null, type: 'email' },       // no row: env default — nothing to show
];

const apiError = (status, message) => Object.assign(new Error(message), { status });

function makeApi({ brands = [VMC, OLD, ALPHA], settings = FIRM_SETTINGS } = {}) {
  const st = { brands: clone(brands), calls: [], fail: null, hold: null, holdFirm: null, nextId: 10 };
  const order = () => st.brands.slice().sort((a, b) => (b.active - a.active) || a.name.localeCompare(b.name) || a.id - b.id);
  async function api(endpoint, method = 'GET', payload = null) {
    const call = { endpoint, method, payload: payload == null ? null : clone(payload) };
    st.calls.push(call);
    if (st.fail) { const e = st.fail(call); if (e) throw e; }
    const p = String(endpoint).split('?')[0];
    if (method === 'GET' && p === '/api/brands') {
      const out = { status: 'success', brands: clone(order()) };   // answered NOW; st.hold delays its delivery
      if (st.hold) await st.hold();
      return out;
    }
    if (method === 'GET' && p === '/api/app-settings') {
      if (settings === null) throw apiError(500, 'settings down');
      if (st.holdFirm) await st.holdFirm();
      return { status: 'success', settings: clone(settings) };
    }
    if (method === 'POST' && p === '/api/brands') {
      const row = { ...NULLS, active: 1, ...payload, id: st.nextId++ };
      st.brands.push(row);
      return { status: 'success', brand: clone(row) };
    }
    const m = /^\/api\/brands\/(\d+)$/.exec(p);
    if (method === 'PATCH' && m) {
      const row = st.brands.find((b) => b.id === Number(m[1]));
      if (!row) throw apiError(404, 'Brand not found.');
      Object.assign(row, payload);
      if ('active' in payload) row.active = payload.active ? 1 : 0;
      return { status: 'success', brand: clone(row) };
    }
    throw apiError(404, `no route ${method} ${p}`);
  }
  return { api, st };
}

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });

async function boot(opts = {}) {
  const canEdit = Object.prototype.hasOwnProperty.call(opts, 'canEdit') ? opts.canEdit : true;
  const fake = makeApi(opts);
  if (opts.fail) fake.st.fail = opts.fail;
  const top = new JSDOM('<!DOCTYPE html><html><body></body></html>', { runScripts: 'dangerously', url: 'https://app.test/', pretendToBeVisual: true, virtualConsole: new VirtualConsole() }).window;
  OPEN.push(top);
  const access = { canEdit };
  const topbar = [];
  top.apiSend = fake.api;
  top.setTopbarButtons = (b) => topbar.push(b);
  top.firmData = Object.prototype.hasOwnProperty.call(opts, 'firmData') ? opts.firmData : clone(FIRM_DATA);
  Object.defineProperty(top, 'configCanEdit', { get: () => access.canEdit, configurable: true });
  const f = top.document.createElement('iframe');
  top.document.body.appendChild(f);
  await flush(5);
  const w = f.contentWindow;
  const confirms = [];
  w.confirm = (m) => { confirms.push(m); return true; };
  w.document.open(); w.document.write(pageHtml(opts.swal !== false)); w.document.close();
  await flush();
  const $ = (sel) => w.document.querySelector(sel);
  const $$ = (sel) => [...w.document.querySelectorAll(sel)];
  const fire = (el, type) => el.dispatchEvent(new w.Event(type, { bubbles: true }));
  const click = async (el) => { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); await flush(); };
  const t = {
    top, w, $, $$, fire, click, fake, access, topbar, confirms,
    setVal: (id, v) => { const el = $('#' + id); el.value = v; fire(el, el.tagName === 'SELECT' ? 'change' : 'input'); },
    open: (id) => click($(`[data-br-open="${id}"]`)),
    rows: () => $$('#br-list .br-row').map((r) => [r.querySelector('.br-name').textContent, r.querySelector('.br-slug').textContent,
      r.querySelector('.br-badge') ? r.querySelector('.br-badge').textContent : null, r.classList.contains('sel')]),
    writes: () => fake.st.calls.filter(isWrite).map((c) => [`${c.method} ${c.endpoint}`, c.payload]),
    gets: () => fake.st.calls.filter((c) => !isWrite(c)).map((c) => c.endpoint),
    banner: () => ($('#br-banner').hidden ? null : $('#br-banner').textContent),
    hint: (f) => $(`[data-inherit="${f}"]`).textContent,
    swal: () => w.__swal,
    answer: (yes) => { w.__swalAnswer = yes; },
    shown: (el) => {
      for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
        if (e.hidden || w.getComputedStyle(e).display === 'none') return false;
      }
      return true;
    },
  };
  return t;
}

const FORM_IDS = ['br-name', 'br-slug', 'br-phone', 'br-email', 'br-docs_email', 'br-logo_url', 'br-site_url', 'br-postal_address', 'br-sms_from', 'br-email_from', 'br-staff_user',
  'br-manage_cancel_template', 'br-manage_reschedule_template', 'br-fallback-url', 'br-fallback-text', 'br-public_url', 'br-favicon_url', 'br-accent_color'];
const WRITE_IDS = ['br-new', 'br-save', 'br-cancel', 'br-retire'];

// ═══════════════════════════════════════════════════════════════════════════
describe('the list', () => {
  test('one GET of the brands (+ the firm settings for the hints); active first, retired marked; nothing open', async () => {
    const t = await boot();
    expect(t.gets()).toEqual(['/api/brands', '/api/app-settings?home=firm']);
    expect(t.rows()).toEqual([
      ['Alpha Tax', 'alpha', null, false],
      ['Virtual Mediation Center', 'vmc', null, false],
      ['Old Tax Prep', 'old-tax', 'Retired', false],
    ]);
    expect(t.$('#br-count').textContent).toBe('2 active, 1 retired');
    expect(t.$('#br-editor').hidden).toBe(true);
    expect(t.writes()).toEqual([]);
    expect(t.topbar[0]).toEqual({ new: true, refresh: true });
  });

  test('no brands: an empty state that says what that means', async () => {
    const t = await boot({ brands: [] });
    expect(t.rows()).toEqual([]);
    expect(t.$('#br-list').textContent).toContain('No brands yet — everything goes out as the firm.');
    expect(t.$('#br-count').textContent).toBe('0 active');
  });

  test('a failed load says why, in the list and the banner; a 403 is the session sentence', async () => {
    let t = await boot({ fail: (c) => (c.endpoint === '/api/brands' ? apiError(500, 'db is down') : null) });
    expect(t.banner()).toBe('Could not load the brands: db is down');
    expect(t.$('#br-list').textContent).toContain('Could not load the brands: db is down');
    t = await boot({ fail: (c) => (c.endpoint === '/api/brands' ? apiError(403, 'Forbidden') : null) });
    expect(t.banner()).toBe(SESSION_MSG);
  });

  test('the page no longer says its details are unused: the sends and the manage page read the brand (BR2)', () => {
    expect(HTML).not.toMatch(/br-coming/);
    const dom = new JSDOM(pageHtml().replace(/<script>[\s\S]*?<\/script>/g, ''));
    const text = dom.window.document.body.textContent.replace(/\s+/g, ' ');
    expect(text).not.toMatch(/coming update|stored now|still goes out as the firm/i);
    // the intro is now the first thing on the page, straight above the (hidden) banner
    expect(dom.window.document.querySelector('.br-intro').nextElementSibling.id).toBe('br-banner');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('the editor: a brand opens with its values; blank fields say what they inherit', () => {
  test('opening a brand fills every field from its row', async () => {
    const t = await boot();
    await t.open(1);
    expect(t.$('#br-editor').hidden).toBe(false);
    expect(t.$('#br-ed-title').textContent).toBe('Virtual Mediation Center');
    expect(Object.fromEntries(FORM_IDS.map((id) => [id, t.$('#' + id).value]))).toEqual({
      'br-name': 'Virtual Mediation Center', 'br-slug': 'vmc', 'br-phone': '2485550100', 'br-email': 'office@vmc.example', 'br-docs_email': '',
      'br-logo_url': '', 'br-site_url': 'https://vmc.example/', 'br-postal_address': '1 Main St\nTroy, MI 48084',
      'br-sms_from': '5555550101', 'br-email_from': '', 'br-staff_user': '', 'br-manage_cancel_template': '',
      'br-manage_reschedule_template': 'Hi {{contacts.contact_fname}}, moved.',
      'br-fallback-url': 'https://vmc.example/book', 'br-fallback-text': 'Book again',
      'br-public_url': 'https://vmc.example', 'br-favicon_url': '', 'br-accent_color': '',
    });
    expect(t.rows().map((r) => r[3])).toEqual([false, true, false]);
    expect(t.$('#br-status').textContent).toBe('All changes saved');
    expect(t.$('#br-save').disabled).toBe(true);
    expect(t.writes()).toEqual([]);
  });

  test('the hints: the firm\'s value where the settings GET served one (phone formatted, address joined, link + button, long text clipped)', async () => {
    const t = await boot();
    await t.open(1);
    expect(t.hint('phone')).toBe("Blank = the firm's: (248) 417-9800");            // the settings row beats firmData's copy
    expect(t.hint('email')).toBe("Blank = the firm's: office@firm.example");
    expect(t.hint('postal_address')).toBe("Blank = the firm's: 10 Firm Rd, Detroit, MI");
    expect(t.hint('sms_from')).toBe("Blank = the firm's: (555) 555-0100");
    expect(t.hint('manage_fallback_url')).toBe("Blank = the firm's: https://firm.example/book (button: Book)");
    expect(t.hint('manage_cancel_template')).toBe("Blank = the firm's: " + LONG.slice(0, 159) + '…');
    // not served (or served with no value) → firmData's fe-* copy, else the plain sentence
    expect(t.hint('logo_url')).toBe("Blank = the firm's: https://firm.example/fe-logo.png");
    expect(t.hint('email_from')).toBe("Blank = use the firm's.");
    expect(t.hint('site_url')).toBe("Blank = use the firm's.");
    expect(t.hint('manage_reschedule_template')).toBe("Blank = use the firm's.");
    // no firm setting behind these two
    expect(t.hint('public_url')).toBe("Blank = this brand's main public host if it has one, else the firm's address for client links.");
    expect(t.hint('favicon_url')).toBe("Blank = the pages' built-in icon.");
  });

  test('the hints when the settings GET fails: firmData\'s fe-* values, the plain sentence for the rest — the page still works', async () => {
    const t = await boot({ settings: null });
    await t.open(1);
    expect(t.banner()).toBeNull();
    expect(t.hint('phone')).toBe("Blank = the firm's: (555) 555-0177");
    expect(t.hint('email')).toBe("Blank = use the firm's.");
    expect(t.hint('postal_address')).toBe("Blank = use the firm's.");
  });

  test('the two message boxes say placeholders work', () => {
    const dom = new JSDOM(pageHtml().replace(/<script>[\s\S]*?<\/script>/g, ''));
    for (const id of ['br-manage_cancel_template', 'br-manage_reschedule_template']) {
      const field = dom.window.document.getElementById(id).closest('.br-field');
      expect([id, field.textContent.includes('{{placeholders}} work here')]).toEqual([id, true]);
    }
  });

  test('labels and hints by CLASS only (AI_CONTEXT §12): every field has a .yc-flabel for it; no inline font / colour on either', () => {
    const dom = new JSDOM(pageHtml().replace(/<script>[\s\S]*?<\/script>/g, ''));
    const d = dom.window.document;
    for (const id of FORM_IDS) {
      const lab = d.querySelector(`label[for="${id}"]`);
      expect([id, !!lab && lab.className]).toEqual([id, 'yc-flabel']);
    }
    for (const el of d.querySelectorAll('.yc-flabel, .yc-hint')) expect(el.getAttribute('style')).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('the sender pickers', () => {
  const options = (t, id) => [...t.$('#' + id).options].map((o) => [o.value, o.textContent]);

  test('selects from the shell\'s firmData: the firm first, every active line / sending address (digits, lower-case)', async () => {
    const t = await boot();
    await t.open(1);
    expect(t.$('#br-sms_from').tagName).toBe('SELECT');
    expect(options(t, 'br-sms_from')).toEqual([
      ['', "The firm's (no override)"],
      ['5555550100', 'Main Line — (555) 555-0100'],
      ['5555550101', 'Automations — (555) 555-0101'],
    ]);
    expect(options(t, 'br-email_from')).toEqual([
      ['', "The firm's (no override)"],
      ['office@example.com', 'Example Law <Office@Example.com>'],
      ['auto@example.com', 'auto@example.com'],
    ]);
    expect([t.$('#br-sms_from').value, t.$('#br-email_from').value]).toEqual(['5555550101', '']);
  });

  test('a stored sender that is no longer offered stays selected as its own option — and opening + saving something else never sends it', async () => {
    const t = await boot();
    await t.open(3);
    expect(options(t, 'br-sms_from').slice(-1)).toEqual([['5555550999', '(555) 555-0999 (not offered any more)']]);
    expect(options(t, 'br-email_from').slice(-1)).toEqual([['gone@example.com', 'gone@example.com (not offered any more)']]);
    expect([t.$('#br-sms_from').value, t.$('#br-email_from').value]).toEqual(['5555550999', 'gone@example.com']);
    expect(t.$('#br-save').disabled).toBe(true);                // not dirty from the draw
    t.setVal('br-phone', '2485550111');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/3', { phone: '2485550111' }]]);
  });

  test('no lists in firmData → text inputs (the server checks the sender either way)', async () => {
    const t = await boot({ firmData: {} });
    await t.open(1);
    expect([t.$('#br-sms_from').tagName, t.$('#br-sms_from').value]).toEqual(['INPUT', '5555550101']);
    expect([t.$('#br-email_from').tagName, t.$('#br-email_from').value]).toEqual(['INPUT', '']);
    t.setVal('br-email_from', 'New@Vmc.example');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { email_from: 'New@Vmc.example' }]]);
  });

  test('picking a sender, and picking the firm again', async () => {
    const t = await boot();
    await t.open(1);
    t.setVal('br-email_from', 'auto@example.com');
    t.setVal('br-sms_from', '');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { sms_from: null, email_from: 'auto@example.com' }]]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('the marketing sender (BR14)', () => {
  test('both fields draw what the brand holds, say what blank means, and save only what changed', async () => {
    const t = await boot({ brands: [{ ...VMC, marketing_sender: 'news@news.vmc.example', marketing_reply_to: null }, ALPHA] });
    await t.open(1);
    expect([t.$('#br-marketing_sender').value, t.$('#br-marketing_reply_to').value]).toEqual(['news@news.vmc.example', '']);
    expect(t.hint('marketing_sender')).toBe('The address of a sender marked Bulk in Admin → Channels → Senders, used by this brand only. Blank = none: this brand sends no marketing email.');
    expect(t.hint('marketing_reply_to')).toBe("Blank = this brand's email above; if that is blank too, replies go to the marketing sender.");
    expect(t.$('#br-save').disabled).toBe(true);
    t.setVal('br-marketing_reply_to', ' replies@vmc.example ');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { marketing_reply_to: 'replies@vmc.example' }]]);
  });

  test('clearing the sender sends null', async () => {
    const t = await boot({ brands: [{ ...VMC, marketing_sender: 'news@news.vmc.example' }, ALPHA] });
    await t.open(1);
    t.setVal('br-marketing_sender', '');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { marketing_sender: null }]]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('unsubscribe links (BR14b)', () => {
  test('draws off for a brand without the switch, on for one with it; a change saves 1 / 0 and nothing else', async () => {
    const t = await boot({ brands: [{ ...VMC, unsub_own_host: 0 }, { ...ALPHA, unsub_own_host: 1 }] });
    await t.open(3);                                      // the one that is on, first: the box's own default is off
    expect(t.$('#br-unsub_own_host').value).toBe('1');
    await t.open(1);
    const sel = t.$('#br-unsub_own_host');
    expect([...sel.options].map((o) => [o.value, o.textContent])).toEqual([['0', "On the firm's site"], ['1', "On this brand's own site address"]]);
    expect(sel.value).toBe('0');
    expect(sel.parentElement.querySelector('.yc-hint').textContent).toMatch(/only once that site sends \/u\/ links to YisraCase/);
    expect(t.$('#br-save').disabled).toBe(true);
    t.setVal('br-unsub_own_host', '1');
    expect(t.$('#br-save').disabled).toBe(false);
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { unsub_own_host: 1 }]]);
    await t.open(3);
    expect(t.$('#br-unsub_own_host').value).toBe('1');
    t.setVal('br-unsub_own_host', '0');
    await t.click(t.$('#br-save'));
    expect(t.writes().slice(-1)).toEqual([['PATCH /api/brands/3', { unsub_own_host: 0 }]]);
  });

  test('a row without the column (an older answer) reads off', async () => {
    const { unsub_own_host: _gone, ...bare } = { ...VMC, unsub_own_host: 1 };
    const t = await boot({ brands: [bare, ALPHA] });
    await t.open(1);
    expect(t.$('#br-unsub_own_host').value).toBe('0');
    expect(t.$('#br-save').disabled).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('create', () => {
  test('New brand → the fields → Save: ONE POST with every field, null for each blank; the new brand is listed and open', async () => {
    const t = await boot();
    await t.click(t.$('#br-new'));
    expect(t.$('#br-ed-title').textContent).toBe('New brand');
    expect(FORM_IDS.map((id) => t.$('#' + id).value).join('')).toBe('');
    expect([t.$('#br-retire').hidden, t.$('#br-cancel').hidden, t.$('#br-save').disabled]).toEqual([true, false, true]);
    t.setVal('br-name', '  Michigan Tax Prep ');
    t.setVal('br-slug', 'mich-tax');
    t.setVal('br-phone', '(248) 555-0142');
    t.setVal('br-postal_address', ' 5 Elm St \n\n Royal Oak, MI \n');
    t.setVal('br-fallback-url', 'https://michtax.example/book');
    t.setVal('br-accent_color', ' #8C52FF ');
    t.setVal('br-docs_email', ' Docs@MichTax.example ');
    expect(t.$('#br-status').textContent).toBe('Unsaved changes');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['POST /api/brands', {
      name: 'Michigan Tax Prep', slug: 'mich-tax', logo_url: null, phone: '(248) 555-0142', site_url: null, email: null, docs_email: 'Docs@MichTax.example',
      postal_address: ['5 Elm St', 'Royal Oak, MI'], sms_from: null, email_from: null, staff_user: null,
      manage_cancel_template: null, manage_reschedule_template: null,
      manage_fallback_url: { url: 'https://michtax.example/book' }, public_url: null, favicon_url: null, accent_color: '#8C52FF',
      marketing_footer: null, marketing_sender: null, marketing_reply_to: null, unsub_own_host: 0, share_image_url: null,
    }]]);
    expect(t.rows()).toEqual([
      ['Alpha Tax', 'alpha', null, false],
      ['Michigan Tax Prep', 'mich-tax', null, true],
      ['Virtual Mediation Center', 'vmc', null, false],
      ['Old Tax Prep', 'old-tax', 'Retired', false],
    ]);
    expect([t.$('#br-ed-title').textContent, t.$('#br-status').textContent, t.$('#br-retire').hidden]).toEqual(['Michigan Tax Prep', 'All changes saved', false]);
    expect(t.w.__toasts.map((x) => x.title)).toEqual(['Saved']);
  });

  test('the shell\'s New (onNew) opens the same blank editor', async () => {
    const t = await boot();
    await t.w.onNew();
    await flush();
    expect([t.$('#br-editor').hidden, t.$('#br-ed-title').textContent]).toEqual([false, 'New brand']);
  });

  test('the page checks only what the server would take silently: no name, no slug, a button text with no link → nothing is sent', async () => {
    const t = await boot();
    await t.click(t.$('#br-new'));
    t.setVal('br-slug', 'x');
    await t.click(t.$('#br-save'));
    expect(t.banner()).toBe('Name is required.');
    t.setVal('br-name', 'X');
    t.setVal('br-slug', '');
    await t.click(t.$('#br-save'));
    expect(t.banner()).toBe('Slug is required.');
    t.setVal('br-slug', 'x');
    t.setVal('br-fallback-text', 'Book');
    await t.click(t.$('#br-save'));
    expect(t.banner()).toBe('Fallback button text needs a fallback link — add the link, or clear the text.');
    expect(t.writes()).toEqual([]);
    t.setVal('br-fallback-url', 'https://x.example/');
    await t.click(t.$('#br-save'));
    expect(t.writes().map((w) => [w[0], w[1].manage_fallback_url])).toEqual([['POST /api/brands', { url: 'https://x.example/', button_text: 'Book' }]]);
    expect(t.banner()).toBeNull();
  });

  test('Cancel on a new brand closes it; nothing is sent', async () => {
    const t = await boot();
    await t.click(t.$('#br-new'));
    t.setVal('br-name', 'Draft');
    await t.click(t.$('#br-cancel'));
    expect(t.$('#br-editor').hidden).toBe(true);
    expect([t.writes(), t.swal()]).toEqual([[], []]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('the marketing email footer (brands.marketing_footer, BR9)', () => {
  const MODE = (k) => `br-mf-${k}-mode`;
  const TEXT = (k) => `br-mf-${k}-text`;
  const KEYS = ['attorney_name', 'debt_relief_statement', 'ad_label'];
  const mfHint = (t, k) => t.$(`[data-mf-hint="${k}"]`).textContent;
  const SETTINGS = [...FIRM_SETTINGS, { key: 'firm_attorney_name', value: 'Ann <Attorney>', type: 'string' }];

  test('a brand with none set opens on the firm\'s for all three: no own-text box, the hint names the firm\'s value when the page can read it', async () => {
    const t = await boot({ settings: SETTINGS });
    await t.open(1);
    expect(KEYS.map((k) => [t.$('#' + MODE(k)).value, t.$('#' + TEXT(k)).hidden])).toEqual([['firm', true], ['firm', true], ['firm', true]]);
    expect(mfHint(t, 'attorney_name')).toBe("The firm's: Ann <Attorney>");
    expect(t.$('[data-mf-hint="attorney_name"]').children.length).toBe(0);      // written as text
    expect(mfHint(t, 'debt_relief_statement')).toBe("The firm's own line.");
    expect([...t.$('#' + MODE('ad_label')).options].map((o) => [o.value, o.textContent]))
      .toEqual([['firm', "The firm's"], ['none', 'None — leave this line out'], ['own', "This brand's own"]]);
  });

  test('None and the brand\'s own text: ONE PATCH of marketing_footer alone, holding only the lines that are not the firm\'s', async () => {
    const t = await boot();
    await t.open(1);
    t.setVal(MODE('attorney_name'), 'none');
    expect(mfHint(t, 'attorney_name')).toBe('A marketing email sent as this brand does not carry this line.');
    t.setVal(MODE('debt_relief_statement'), 'own');
    expect(t.$('#' + TEXT('debt_relief_statement')).hidden).toBe(false);
    expect(t.shown(t.$('#' + TEXT('attorney_name')))).toBe(false);
    t.setVal(TEXT('debt_relief_statement'), '  Mediation is not legal advice.  ');
    expect(t.$('#br-status').textContent).toBe('Unsaved changes');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { marketing_footer: {
      attorney_name: { mode: 'none' }, debt_relief_statement: { mode: 'own', text: 'Mediation is not legal advice.' } } }]]);
    expect(t.$('#br-status').textContent).toBe('All changes saved');
  });

  test('a stored footer opens as stored; back to the firm\'s on every line sends null', async () => {
    const stored = { ...VMC, marketing_footer: { attorney_name: { mode: 'none' }, ad_label: { mode: 'own', text: 'Sponsored' } } };
    const t = await boot({ brands: [stored, OLD, ALPHA] });
    await t.open(1);
    expect(KEYS.map((k) => [t.$('#' + MODE(k)).value, t.$('#' + TEXT(k)).hidden, t.$('#' + TEXT(k)).value]))
      .toEqual([['none', true, ''], ['firm', true, ''], ['own', false, 'Sponsored']]);
    expect(t.$('#br-save').disabled).toBe(true);                               // opening is not a change
    t.setVal(MODE('attorney_name'), 'firm');
    t.setVal(MODE('ad_label'), 'firm');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { marketing_footer: null }]]);
  });

  test('"This brand\'s own" with no text is not sent: the banner says what to do', async () => {
    const t = await boot();
    await t.open(1);
    t.setVal(MODE('ad_label'), 'own');
    await t.click(t.$('#br-save'));
    expect(t.banner()).toBe("A marketing footer line set to this brand's own needs its text — write it, or choose the firm's or none.");
    expect(t.writes()).toEqual([]);
  });

  test('read-only: the six controls are locked', async () => {
    const t = await boot({ canEdit: false });
    await t.open(1);
    for (const k of KEYS) expect([t.$('#' + MODE(k)).disabled, t.$('#' + TEXT(k)).disabled]).toEqual([true, true]);
  });
});

describe('edit', () => {
  test('Save PATCHes only the fields that changed; an untouched brand has nothing to save', async () => {
    const t = await boot();
    await t.open(1);
    await t.click(t.$('#br-save'));                             // disabled, and save() refuses a clean form
    expect(t.writes()).toEqual([]);
    t.setVal('br-email', 'hello@vmc.example');
    t.setVal('br-manage_cancel_template', 'Cancelled, {{contacts.contact_fname}}. ');
    t.setVal('br-fallback-text', 'Rebook');
    expect([t.$('#br-save').disabled, t.$('#br-status').textContent, t.$('#br-status').classList.contains('dirty')]).toEqual([false, 'Unsaved changes', true]);
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', {
      email: 'hello@vmc.example',
      manage_cancel_template: 'Cancelled, {{contacts.contact_fname}}. ',   // a message is sent as typed
      manage_fallback_url: { url: 'https://vmc.example/book', button_text: 'Rebook' },
    }]]);
    expect([t.$('#br-status').textContent, t.$('#br-save').disabled, t.$('#br-email').value]).toEqual(['All changes saved', true, 'hello@vmc.example']);
  });

  test('a rename shows in the list and the title after the save', async () => {
    const t = await boot();
    await t.open(1);
    t.setVal('br-name', 'VMC');
    t.setVal('br-slug', 'vmc-2');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { name: 'VMC', slug: 'vmc-2' }]]);
    expect(t.rows()[1]).toEqual(['VMC', 'vmc-2', null, true]);
    expect(t.$('#br-ed-title').textContent).toBe('VMC');
  });

  test('typing a value back to what is stored is not a change', async () => {
    const t = await boot();
    await t.open(1);
    t.setVal('br-phone', '9');
    expect(t.$('#br-save').disabled).toBe(false);
    t.setVal('br-phone', ' 2485550100 ');
    expect([t.$('#br-save').disabled, t.$('#br-status').textContent]).toEqual([true, 'All changes saved']);
  });

  test('Cancel puts the stored values back; Close (shown when clean) closes the editor', async () => {
    const t = await boot();
    await t.open(1);
    expect([t.$('#br-cancel').hidden, t.$('#br-close').hidden]).toEqual([true, false]);
    t.setVal('br-phone', '9');
    expect([t.$('#br-cancel').hidden, t.$('#br-close').hidden]).toEqual([false, true]);
    await t.click(t.$('#br-cancel'));
    expect([t.$('#br-phone').value, t.$('#br-editor').hidden, t.$('#br-status').textContent]).toEqual(['2485550100', false, 'All changes saved']);
    await t.click(t.$('#br-close'));
    expect(t.$('#br-editor').hidden).toBe(true);
    expect(t.writes()).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('a write is followed by a FRESH read', () => {
  // A GET that was in flight when the write happened was answered before it.
  const held = (t) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    t.fake.st.hold = () => { t.fake.st.hold = null; return gate; };   // the NEXT list GET only
    return release;
  };
  const listGets = (t) => t.gets().filter((e) => e === '/api/brands').length;

  test('Save while an older list GET is still out: the editor shows the saved row, and the old answer is dropped when it lands', async () => {
    const t = await boot();
    await t.open(1);
    const release = held(t);
    t.w.onShow();                                               // GET 2 leaves, holding the pre-save row
    await flush();
    t.setVal('br-phone', '2485550111');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { phone: '2485550111' }]]);
    expect(listGets(t)).toBe(3);                                // a fresh GET after the PATCH, not a ride on GET 2
    expect([t.$('#br-phone').value, t.$('#br-status').textContent]).toEqual(['2485550111', 'All changes saved']);
    const firmGets = t.gets().filter((e) => e.startsWith('/api/app-settings')).length;
    release();
    await flush();
    expect([t.$('#br-phone').value, t.$('#br-status').textContent, t.$('#br-save').disabled]).toEqual(['2485550111', 'All changes saved', true]);
    // dropped at once: the old answer does not go on to read the firm settings
    expect(t.gets().filter((e) => e.startsWith('/api/app-settings')).length).toBe(firmGets);
  });

  test('…and an older load that already had its list and was waiting on the firm settings is dropped too', async () => {
    const t = await boot();
    await t.open(1);
    let release;
    const gate = new Promise((r) => { release = r; });
    t.fake.st.holdFirm = () => { t.fake.st.holdFirm = null; return gate; };
    t.w.onShow();                                               // its list GET answers (the pre-save row); its settings GET waits
    await flush();
    t.setVal('br-phone', '2485550111');
    await t.click(t.$('#br-save'));
    expect([t.$('#br-phone').value, t.$('#br-status').textContent]).toEqual(['2485550111', 'All changes saved']);
    release();
    await flush();
    expect([t.$('#br-phone').value, t.$('#br-status').textContent]).toEqual(['2485550111', 'All changes saved']);
  });

  test('Retire while an older list GET is still out: listed retired, and it stays retired when the old answer lands', async () => {
    const t = await boot();
    await t.open(1);
    const release = held(t);
    t.w.onShow();
    await flush();
    await t.click(t.$('#br-retire'));
    expect(listGets(t)).toBe(3);
    expect([t.$('#br-retire').textContent, t.$('#br-count').textContent]).toEqual(['Restore this brand', '1 active, 2 retired']);
    release();
    await flush();
    expect([t.$('#br-retire').textContent, t.$('#br-count').textContent]).toEqual(['Restore this brand', '1 active, 2 retired']);
  });

  test('two reads with no write between them still share one GET', async () => {
    const t = await boot();
    const release = held(t);
    t.w.onShow(); t.w.onShow();
    await flush();
    release();
    await flush();
    expect(listGets(t)).toBe(2);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('clear to inherit', () => {
  test('blanking an override sends null for it — text, the address, the message, and the fallback link with its button text', async () => {
    const t = await boot();
    await t.open(1);
    t.setVal('br-phone', '   ');
    t.setVal('br-postal_address', '\n  \n');
    t.setVal('br-manage_reschedule_template', '  ');
    t.setVal('br-fallback-url', '');
    t.setVal('br-fallback-text', '');
    t.setVal('br-public_url', '');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', {
      phone: null, postal_address: null, manage_reschedule_template: null, manage_fallback_url: null, public_url: null,
    }]]);
    expect(t.fake.st.brands.find((b) => b.id === 1)).toMatchObject({ phone: null, postal_address: null, manage_fallback_url: null, email: 'office@vmc.example' });
    expect([t.$('#br-phone').value, t.$('#br-postal_address').value]).toEqual(['', '']);
  });

  test('clearing only the button text keeps the link', async () => {
    const t = await boot();
    await t.open(1);
    t.setVal('br-fallback-text', ' ');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { manage_fallback_url: { url: 'https://vmc.example/book' } }]]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('the default person (brands.staff_user)', () => {
  const options = (t, id) => [...t.$('#' + id).options].map((o) => [o.value, o.textContent]);
  const withStaff = (id) => [{ ...VMC, staff_user: id }, OLD, ALPHA];

  test('a select of the shell\'s active people — the firm first, never user 0 or an inactive one; names as text', async () => {
    const t = await boot();
    await t.open(1);
    expect(t.$('#br-staff_user').tagName).toBe('SELECT');
    expect(options(t, 'br-staff_user')).toEqual([['', "The firm's (no override)"], ['1', 'Ann <b>Smith</b>'], ['6', 'Fred']]);
    expect(t.$('#br-staff_user').value).toBe('');
    expect(t.$('#br-staff_user').querySelector('b')).toBeNull();
    expect(t.$('label[for="br-staff_user"]').textContent).toBe('Default person');
  });

  test('the brand\'s person is selected (the id arrives as a number); one no longer active or unknown stays, marked', async () => {
    const a = await boot({ brands: withStaff(6) });
    await a.open(1);
    expect(a.$('#br-staff_user').value).toBe('6');
    expect(a.$('#br-status').textContent).not.toBe('Unsaved changes');
    const b = await boot({ brands: withStaff(9) });
    await b.open(1);
    expect(options(b, 'br-staff_user').slice(-1)).toEqual([['9', 'Gone (inactive)']]);
    expect(b.$('#br-staff_user').value).toBe('9');
    const c = await boot({ brands: withStaff(55) });
    await c.open(1);
    expect(options(c, 'br-staff_user').slice(-1)).toEqual([['55', 'User 55']]);
    expect(c.$('#br-staff_user').value).toBe('55');
    await c.open(3);                                   // another brand: the stray option does not follow
    expect(options(c, 'br-staff_user').map((o) => o[0])).toEqual(['', '1', '6']);
  });

  test('picking a person PATCHes staff_user alone; picking the firm sends null', async () => {
    const t = await boot({ brands: withStaff(6) });
    await t.open(1);
    t.setVal('br-staff_user', '1');
    expect(t.$('#br-status').textContent).toBe('Unsaved changes');
    await t.click(t.$('#br-save'));
    t.setVal('br-staff_user', '');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { staff_user: '1' }], ['PATCH /api/brands/1', { staff_user: null }]]);
  });

  test('the hint names the firm\'s default person when the page can read it, and says so plainly when it cannot', async () => {
    const t = await boot({ settings: [...FIRM_SETTINGS, { key: 'firm_default_staff', value: ' 6 ', type: 'user' }] });
    await t.open(1);
    expect(t.hint('staff_user')).toBe("Blank = the firm's: Fred");
    const u = await boot({ settings: [...FIRM_SETTINGS, { key: 'firm_default_staff', value: '55', type: 'user' }] });
    await u.open(1);
    expect(u.hint('staff_user')).toBe("Blank = use the firm's.");
    const n = await boot();
    await n.open(1);
    expect(n.hint('staff_user')).toBe("Blank = use the firm's.");
    const g = await boot({ settings: [...FIRM_SETTINGS, { key: 'firm_default_staff', value: '9', type: 'user' }] });   // deactivated: signs nothing
    await g.open(1);
    expect(g.hint('staff_user')).toBe("Blank = use the firm's.");
    expect(g.$('[data-inherit="staff_user"] + .yc-hint').textContent).toBe('Who a message is from ({{staff.name}}) when it has no appointment and its case names nobody.');
  });

  test('without a staff list from the shell the box still shows what the brand holds', async () => {
    const t = await boot({ brands: withStaff(6), firmData: {} });
    await t.open(1);
    expect(options(t, 'br-staff_user')).toEqual([['', "The firm's (no override)"], ['6', 'User 6']]);
    expect(t.$('#br-staff_user').value).toBe('6');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('retire and restore (there is no delete)', () => {
  test('Retire asks in the app\'s dialog (never window.confirm), then PATCH {active:false}; the brand is listed retired and offers Restore', async () => {
    const t = await boot();
    await t.open(1);
    expect(t.$('#br-retire').textContent).toBe('Retire this brand');
    await t.click(t.$('#br-retire'));
    expect(t.swal().map((o) => [o.titleText, o.confirmButtonText, o.showCancelButton])).toEqual([['Retire “Virtual Mediation Center”?', 'Retire', true]]);
    expect(t.swal()[0].text).toContain('Booking views and appointments that already use it keep it.');
    expect(t.confirms).toEqual([]);
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { active: false }]]);
    expect(t.rows()).toEqual([
      ['Alpha Tax', 'alpha', null, false],
      ['Old Tax Prep', 'old-tax', 'Retired', false],
      ['Virtual Mediation Center', 'vmc', 'Retired', true],
    ]);
    expect([t.$('#br-ed-title').textContent, t.$('#br-retire').textContent]).toEqual(['Virtual Mediation Center (retired)', 'Restore this brand']);
    expect(t.$('#br-count').textContent).toBe('1 active, 2 retired');
  });

  test('Restore asks, then PATCH {active:true}', async () => {
    const t = await boot();
    await t.open(2);
    expect(t.$('#br-retire').textContent).toBe('Restore this brand');
    await t.click(t.$('#br-retire'));
    expect(t.swal().map((o) => [o.titleText, o.confirmButtonText])).toEqual([['Restore “Old Tax Prep”?', 'Restore']]);
    expect(t.writes()).toEqual([['PATCH /api/brands/2', { active: true }]]);
    expect(t.rows().map((r) => r[2])).toEqual([null, null, null]);
  });

  test('a brand name is TEXT in the dialog: it arrives as titleText, and no dialog option that is parsed as HTML is ever set', async () => {
    // SweetAlert2 parses `title`, `html` and `footer` as HTML; brandService stores a name as typed.
    const evil = { ...NULLS, id: 5, slug: 'evil', name: '<img src=x onerror=alert(1)>', active: 1 };
    const t = await boot({ brands: [evil, OLD] });
    await t.open(5);
    await t.click(t.$('#br-retire'));
    await t.open(2);
    await t.click(t.$('#br-retire'));
    t.setVal('br-phone', '9');
    await t.open(5);                                            // the discard question
    expect(t.swal().map((o) => o.titleText)).toEqual(['Retire “<img src=x onerror=alert(1)>”?', 'Restore “Old Tax Prep”?', 'Discard unsaved changes?']);
    for (const o of t.swal()) expect(Object.keys(o).filter((k) => ['title', 'html', 'footer'].includes(k))).toEqual([]);
    // the list and the editor title hold the name as text too
    expect(t.$$('#br-list img, #br-ed-title img')).toEqual([]);
    expect(t.rows().map((r) => r[0])).toContain('<img src=x onerror=alert(1)>');
  });

  test('declined → nothing is sent', async () => {
    const t = await boot();
    await t.open(1);
    t.answer(false);
    await t.click(t.$('#br-retire'));
    expect(t.swal()).toHaveLength(1);
    expect(t.writes()).toEqual([]);
    expect(t.rows()[1][2]).toBeNull();
  });

  test('with no dialog library on the page, nothing is confirmed and nothing is sent — and window.confirm is still not used', async () => {
    const t = await boot({ swal: false });
    await t.open(1);
    await t.click(t.$('#br-retire'));
    expect(t.writes()).toEqual([]);
    expect(t.confirms).toEqual([]);
    expect(t.banner()).toBe('The confirm dialog did not load — reload the page and try again.');
  });

  test('unsaved edits first: Retire is disabled while the form is dirty, and says so', async () => {
    const t = await boot();
    await t.open(1);
    expect(t.$('#br-retire').disabled).toBe(false);
    t.setVal('br-phone', '9');
    expect(t.$('#br-retire').disabled).toBe(true);
    expect(t.$('#br-retire-hint').textContent).toBe('Save or cancel your changes before retiring or restoring.');
    await t.click(t.$('#br-retire'));
    expect([t.swal(), t.writes()]).toEqual([[], []]);
  });

  test('a refused retire says why and changes nothing', async () => {
    const t = await boot({ fail: (c) => (c.method === 'PATCH' ? apiError(409, 'Busy.') : null) });
    await t.open(1);
    await t.click(t.$('#br-retire'));
    expect(t.banner()).toBe('Not retired: Busy.');
    expect([t.rows()[1][2], t.$('#br-retire').disabled]).toEqual([null, false]);
  });

  test('no delete: the page has no delete control and never asks the shell for its Delete button', async () => {
    const t = await boot();
    await t.open(1);
    expect(t.$$('button').map((b) => b.textContent.trim()).filter((x) => /delete|remove/i.test(x))).toEqual([]);
    expect(t.topbar.some((b) => b.delete || b.save)).toBe(false);
    expect(HTML).not.toMatch(/'DELETE'|"DELETE"|window\.onDelete|\bconfirm\(/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('the server is the validator', () => {
  test('its message is shown verbatim; the form keeps the edits and stays dirty; a second Save retries', async () => {
    let refuse = true;
    const t = await boot({ fail: (c) => (isWrite(c) && refuse ? apiError(400, 'Text-from number 5555550100 has no credential to send with.') : null) });
    await t.open(1);
    t.setVal('br-sms_from', '5555550100');
    await t.click(t.$('#br-save'));
    expect(t.banner()).toBe('Not saved: Text-from number 5555550100 has no credential to send with.');
    expect([t.$('#br-sms_from').value, t.$('#br-status').textContent, t.$('#br-save').disabled]).toEqual(['5555550100', 'Unsaved changes', false]);
    refuse = false;
    await t.click(t.$('#br-save'));
    expect(t.banner()).toBeNull();
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { sms_from: '5555550100' }], ['PATCH /api/brands/1', { sms_from: '5555550100' }]]);
  });

  test('a 403 on a write is the session sentence', async () => {
    const t = await boot({ fail: (c) => (isWrite(c) ? apiError(403, 'Forbidden') : null) });
    await t.open(1);
    t.setVal('br-phone', '9');
    await t.click(t.$('#br-save'));
    expect(t.banner()).toBe(SESSION_MSG);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('the dirty guards', () => {
  test('opening another brand over unsaved edits asks first: declined keeps them, accepted discards', async () => {
    const t = await boot();
    await t.open(1);
    t.setVal('br-phone', '9');
    t.answer(false);
    await t.open(3);
    expect(t.swal().map((o) => [o.titleText, o.confirmButtonText])).toEqual([['Discard unsaved changes?', 'Discard']]);
    expect([t.$('#br-ed-title').textContent, t.$('#br-phone').value]).toEqual(['Virtual Mediation Center', '9']);
    t.answer(true);
    await t.open(3);
    expect([t.$('#br-ed-title').textContent, t.$('#br-phone').value]).toEqual(['Alpha Tax', '']);
    await t.open(1);                                            // clean: no question
    expect(t.swal()).toHaveLength(2);
    expect(t.$('#br-phone').value).toBe('2485550100');
    expect([t.writes(), t.confirms]).toEqual([[], []]);
  });

  test('the shell\'s Refresh asks over unsaved edits; onShow reloads only when clean', async () => {
    const t = await boot();
    await t.open(1);
    const gets = () => t.gets().filter((e) => e === '/api/brands').length;
    t.w.onShow(); await flush();
    expect(gets()).toBe(2);
    t.setVal('br-phone', '9');
    t.w.onShow(); await flush();
    expect(gets()).toBe(2);
    t.answer(false);
    await t.w.onRefresh(); await flush();
    expect([gets(), t.$('#br-phone').value]).toEqual([2, '9']);
    t.answer(true);
    await t.w.onRefresh(); await flush();
    expect([gets(), t.$('#br-phone').value]).toEqual([3, '2485550100']);
    expect(t.confirms).toEqual([]);
  });

  test('beforeunload is held only while there are unsaved edits', async () => {
    const t = await boot();
    await t.open(1);
    const leave = () => { const e = new t.w.Event('beforeunload', { cancelable: true }); t.w.dispatchEvent(e); return e.defaultPrevented; };
    expect(leave()).toBe(false);
    t.setVal('br-phone', '9');
    expect(leave()).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// The §3b read-only handshake.
// ═══════════════════════════════════════════════════════════════════════════
function act(t, el) {
  const tag = el.tagName;
  if (tag === 'SELECT') {
    const other = [...el.options].find((o) => !o.selected);
    if (other) el.value = other.value;
    t.fire(el, 'input'); t.fire(el, 'change');
  } else if (tag === 'INPUT' || tag === 'TEXTAREA') {
    el.value = 'abc';
    t.fire(el, 'input'); t.fire(el, 'change');
  } else {
    el.dispatchEvent(new t.w.MouseEvent('click', { bubbles: true, cancelable: true }));
  }
}
const CTRL = 'button, input, select, textarea, a, [onclick]';
/** Drive every control the page draws — hidden and disabled ones too — once
 *  with nothing open and once per brand open. Re-queried by position: the
 *  page re-renders under the drive. */
async function sweep(t) {
  let driven = 0;
  for (const openId of [null, 1, 2, 3]) {
    if (openId !== null) await t.open(openId);
    // Close goes last: driven in document order it would shut the editor
    // before Retire is reached, and Retire would be driven on nothing.
    const all = t.$$(CTRL);
    const order = all.map((el, i) => i).filter((i) => all[i].id !== 'br-close')
      .concat(all.map((el, i) => i).filter((i) => all[i].id === 'br-close'));
    for (const i of order) {
      const el = t.$$(CTRL)[i];
      if (!el) continue;
      act(t, el);
      await flush(10);
      driven++;
    }
  }
  return driven;
}

describe('read-only (the Config handshake)', () => {
  test('read-only at init for every answer but true: write controls hidden, a brand still opens to LOOK with every field disabled', async () => {
    for (const canEdit of [false, null, undefined, 'true', 1]) {
      const t = await boot({ canEdit });
      expect([canEdit, t.w.document.body.classList.contains('cc-ro')]).toEqual([canEdit, true]);
      await t.open(1);
      expect(t.$('#br-editor').hidden).toBe(false);
      expect(t.$('#br-phone').value).toBe('2485550100');
      expect(WRITE_IDS.filter((id) => t.shown(t.$('#' + id)))).toEqual([]);
      expect(t.shown(t.$('#br-retire-hint'))).toBe(false);
      expect(FORM_IDS.filter((id) => !t.$('#' + id).disabled)).toEqual([]);
      expect([t.$('#br-status').textContent, t.shown(t.$('#br-close'))]).toEqual(['Read-only', true]);
      // nothing is a draft read-only: a value forced into a disabled field changes no state
      t.setVal('br-phone', '9');
      t.w.onAccess({ canEdit: false });                         // the shell repeating its answer redraws the state
      expect([t.$('#br-status').textContent, t.shown(t.$('#br-close')), t.$('#br-status').classList.contains('dirty')]).toEqual(['Read-only', true, false]);
      await t.click(t.$('#br-close'));
      expect(t.$('#br-editor').hidden).toBe(true);
    }
  });

  test('editable at init when P.configCanEdit === true: write controls shown, fields enabled', async () => {
    const t = await boot({ canEdit: true });
    expect(t.w.document.body.classList.contains('cc-ro')).toBe(false);
    await t.open(1);
    expect(['br-new', 'br-save', 'br-retire'].filter((id) => !t.shown(t.$('#' + id)))).toEqual([]);
    expect(FORM_IDS.filter((id) => t.$('#' + id).disabled)).toEqual([]);
  });

  test('onAccess re-applies it both ways, on an open brand', async () => {
    const t = await boot({ canEdit: null });
    await t.open(1);
    t.w.onAccess({ canEdit: true });
    expect(t.w.document.body.classList.contains('cc-ro')).toBe(false);
    expect(FORM_IDS.filter((id) => t.$('#' + id).disabled)).toEqual([]);
    expect(t.$('#br-status').textContent).toBe('All changes saved');
    for (const access of [{ canEdit: false }, undefined, { canEdit: 'true' }, {}]) {
      t.w.onAccess({ canEdit: true });
      t.w.onAccess(access);
      expect([access, t.w.document.body.classList.contains('cc-ro')]).toEqual([access, true]);
      expect(FORM_IDS.filter((id) => !t.$('#' + id).disabled)).toEqual([]);
      expect(t.$('#br-status').textContent).toBe('Read-only');
    }
    // the page never touches the topbar from onAccess (it may be a hidden tab)
    expect(t.topbar).toHaveLength(1);
  });

  test('New does nothing read-only — the button, and the shell\'s onNew', async () => {
    const t = await boot({ canEdit: false });
    await t.click(t.$('#br-new'));
    await t.w.onNew();
    await flush();
    expect(t.$('#br-editor').hidden).toBe(true);
  });

  test('api() is the one write gate: a non-GET is refused before it reaches the shell', async () => {
    const t = await boot({ canEdit: false });
    for (const m of ['POST', 'PATCH', 'PUT', 'DELETE']) {
      await expect(t.w.BrandsPage.api('/api/brands/1', m, { active: false })).rejects.toThrow(RO_MSG);
    }
    await expect(t.w.BrandsPage.api('/api/brands')).resolves.toMatchObject({ status: 'success' });
    expect(t.writes()).toEqual([]);
    // and the two writers refuse on their own, before the gate: no control reaches them read-only
    // (Save is disabled, Retire hidden), so they are called directly here — nothing sent, asked or said
    await t.open(1);
    t.$('#br-phone').value = '9';
    await t.w.BrandsPage.Page.save();
    await t.w.BrandsPage.Page.setActive();
    expect([t.writes(), t.swal().length, t.banner()]).toEqual([[], 0, null]);
  });

  test('THE SWEEP, read-only: every rendered control driven (hidden and disabled ones too) — no write reaches apiSend', async () => {
    const t = await boot({ canEdit: false });
    const driven = await sweep(t);
    expect(driven).toBeGreaterThanOrEqual(4 * (WRITE_IDS.length + 1) + 3 * FORM_IDS.length);
    expect(t.writes()).toEqual([]);
    expect(t.gets().length).toBeGreaterThan(0);
    expect(t.confirms).toEqual([]);
    expect([t.banner(), t.swal().length]).toEqual([null, 0]);   // no write was even attempted, nothing was asked
  });

  test('THE SWEEP, editable: the same drive reaches the writes (so the read-only sweep exercises them)', async () => {
    const t = await boot({ canEdit: true });
    await sweep(t);
    const kinds = new Set(t.writes().map(([what, body]) => `${what.split(' ')[0]} ${'active' in body ? 'active' : 'fields'}`));
    expect([...kinds].sort()).toEqual(['PATCH active', 'PATCH fields']);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('share image (leads L1b)', () => {
  test('the stored address is shown; an edit PATCHes that one field, trimmed; clearing it sends null', async () => {
    const t = await boot({ brands: [{ ...VMC, share_image_url: 'https://cdn.example/vmc-share.png' }, ALPHA] });
    await t.open(1);
    expect(t.$('#br-share_image_url').value).toBe('https://cdn.example/vmc-share.png');
    t.setVal('br-share_image_url', '  https://cdn.example/new.jpg ');
    await t.click(t.$('#br-save'));
    expect(t.writes()).toEqual([['PATCH /api/brands/1', { share_image_url: 'https://cdn.example/new.jpg' }]]);
    t.setVal('br-share_image_url', '');
    await t.click(t.$('#br-save'));
    expect(t.writes().slice(-1)).toEqual([['PATCH /api/brands/1', { share_image_url: null }]]);
  });

  test('a brand with none opens blank and unchanged; the hint says what a preview needs and what blank means', async () => {
    const t = await boot();
    await t.open(3);
    expect([t.$('#br-share_image_url').value, t.$('#br-save').disabled]).toEqual(['', true]);
    expect(t.hint('share_image_url')).toBe("The picture shown when a link to one of this brand's booking pages is pasted into a text, a chat or a post. An https address of a PNG or JPG, 1200 × 630 — not an SVG. A booking view may set its own. Blank = the logo, unless the logo is an SVG: then no picture.");
  });

  test('the field is a labelled .br-field with a .yc-hint, capped at the column\'s 500, and locked with the rest when read-only', async () => {
    const t = await boot({ canEdit: false });
    await t.open(1);
    const el = t.$('#br-share_image_url');
    expect([el.parentElement.className, el.getAttribute('maxlength'), el.getAttribute('style'), el.disabled]).toEqual(['br-field', '500', null, true]);
    expect(el.parentElement.querySelector('label.yc-flabel').getAttribute('for')).toBe('br-share_image_url');
    expect(el.parentElement.querySelectorAll('.yc-hint')).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
describe('the source idiom (configReadOnly.test.js\'s, for this page) and the shell entry', () => {
  test('body starts read-only; api() is the one write gate; init reads P.configCanEdit; onAccess is exposed', () => {
    expect(HTML).toMatch(/<body class="cc-ro">/);
    expect(HTML).toMatch(/body\.cc-ro \.cc-w \{ display: none; \}/);
    expect(HTML.match(/const api = /g)).toHaveLength(1);
    expect(HTML.match(/P\.apiSend\(/g)).toHaveLength(1);                  // nothing bypasses api()
    expect(HTML).toMatch(/ccApplyAccess\(P\.configCanEdit\);/);
    expect(HTML).toMatch(/window\.onAccess = onAccess;/);
  });

  test('no inline handlers (a page function can be shadowed by a document member there)', () => {
    expect(HTML.match(/\son[a-z]+="/g)).toBeNull();
  });

  test('the Config shell lists it as a VOCABULARY tab (no gate) between Lists and Firm', () => {
    const block = SHELL.slice(SHELL.indexOf('const SUB_PAGES = ['), SHELL.indexOf('// gate → the GET'));
    const ids = [...block.matchAll(/\{ id: '([a-z]+)'/g)].map((m) => m[1]);
    expect(ids.slice(ids.indexOf('lists'), ids.indexOf('firm') + 1)).toEqual(['lists', 'brands', 'firm']);
    const line = block.split('\n').find((l) => l.includes("id: 'brands'"));
    expect(line).toContain("src: '/caseconfig/brands.html'");
    expect(line).not.toContain('gate:');
  });
});
