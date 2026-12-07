// tests/bookingAddressNote.test.js
//
/**
 * Hosts-routes S2b — the read-only Addresses line on the Booking Manager's
 * view editor (public/bookingviewsmanager.html), run for REAL in jsdom on the
 * page's own markup and script (the harness of tests/bookingBrandPicker.test.js).
 *
 * The line lists the addresses (host_routes rows of kind 'booking') whose
 * target is this view's slug — compared without case, as booking_views.slug
 * is (a view renamed Consult → consult keeps its addresses) — and says where
 * addresses are managed. The list is asked for again each time an editor
 * opens: the pane stays loaded all session and addresses are made elsewhere.
 * It writes nothing: a save's body carries no address key. A list that did
 * not load is never shown as "none".
 *
 * Mutation-checked (S2b report).
 *
 * Run:  npx jest tests/bookingAddressNote.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'bookingviewsmanager.html'), 'utf8')
  .replace(/<script src=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');

const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const clone = (x) => JSON.parse(JSON.stringify(x));

const VIEW = (id, slug) => ({
  id, slug, title: `Book ${slug}`, subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, active: 1,
  appt_type: 'Consultation', type_key: 'consult', platform: 'telephone', appt_length: 30, granularity_min: 15, buffer_min: 0,
  min_notice_min: 120, horizon_days: 30, source_tag: null, page_windows: null, provider_mode: 'client_choice', provider_ids: [1],
  identity_mode: 'public', collect_note: 0, confirm_template: 'Confirmed.', confirm_sms: 1, confirm_email: 0, hook_id: null,
  thankyou_html: null, redirect_url: null, footer_html: null, brand_id: null, created_at: '2026-12-01T00:00:00Z',
});
const VIEWS = [VIEW(1, 'consult'), VIEW(2, 'mediate'), VIEW(3, 'big')];
const R = (id, host, p, kind, target, active = true) => ({ id, host, path: p, kind, target, mode: 'serve', src_tag: null, is_site: false, active });
const ROUTES = [
  R(1, '4lsg.com', '/book', 'booking', 'consult'),
  R(2, 'www.4lsg.com', '', 'booking', 'consult', false),
  R(3, '4lsg.com', '/consult', 'page', 'consult'),          // a page of the same name: not this view's
  R(4, '4lsg.com', '/big', 'booking', 'big'),               // another view's
  R(5, '4lsg.com', '/old-case', 'booking', 'Consult'),      // stored before the view was re-cased: still view 1's
];
const WHERE = 'Addresses are managed under Landing Pages → Addresses.';

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });

async function boot(routes = ROUTES) {
  const calls = [];
  const live = { routes };
  async function api(endpoint, method = 'GET', payload) {
    calls.push({ endpoint, method, payload: payload == null ? null : clone(payload) });
    const p = String(endpoint).split('?')[0];
    if (method !== 'GET') return { status: 'success', id: 50 };
    if (p === '/api/booking-views/providers') return { providers: [{ id: 1, name: 'Pat Provider' }] };
    if (p === '/api/hooks') return { hooks: [] };
    if (p === '/api/calendar-types') return { data: [{ type_key: 'consult', label: 'Consultation' }] };
    if (p === '/api/booking-views') return { views: clone(VIEWS) };
    if (p === '/api/brands') return { status: 'success', brands: [] };
    if (p === '/api/host-routes') {
      if (live.routes === 'throw') throw Object.assign(new Error('boom'), { status: 500 });
      if (live.routes === 'shape') return { status: 'success' };
      return { status: 'success', routes: clone(live.routes), hosts: ['4lsg.com'] };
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
  return { w, $, calls, click, live, note: () => $('#f-addresses').textContent, openView: (id) => click($(`tr[data-id="${id}"] td`)) };
}

test('one GET /api/host-routes at boot, and nothing written', async () => {
  // (a second GET follows each editor open — the refetch test below)
  const t = await boot();
  expect(t.calls.filter((c) => c.endpoint === '/api/host-routes').map((c) => c.method)).toEqual(['GET']);
  expect(t.calls.filter((c) => c.method !== 'GET')).toEqual([]);
});

test('a view\'s own booking addresses are listed — an off one marked, another view\'s and a page\'s left out', async () => {
  const t = await boot();
  await t.openView(1);
  expect(t.note()).toBe('4lsg.com/book, www.4lsg.com/ (off), 4lsg.com/old-case. ' + WHERE);
  await t.click(t.$('#f-cancel'));
  await t.openView(3);
  expect(t.note()).toBe('4lsg.com/big. ' + WHERE);
});

test('the list is asked for again on each open: an address made since the pane loaded is there', async () => {
  const t = await boot();
  await t.openView(2);
  expect(t.note()).toBe('None yet — this view opens at /b/mediate only. ' + WHERE);
  await t.click(t.$('#f-cancel'));
  t.live.routes = [R(9, '4lsg.com', '/mediation', 'booking', 'mediate')];
  await t.openView(2);
  expect(t.note()).toBe('4lsg.com/mediation. ' + WHERE);
  // and one that has since failed to load is not shown as the old answer
  await t.click(t.$('#f-cancel'));
  t.live.routes = 'throw';
  await t.openView(2);
  expect(t.note()).toBe(WHERE);
});

test('a view with none says so, with its own link; a new view says to save first', async () => {
  const t = await boot();
  await t.openView(2);
  expect(t.note()).toBe('None yet — this view opens at /b/mediate only. ' + WHERE);
  await t.click(t.$('#f-cancel'));
  await t.click(t.$('#new-btn'));
  expect(t.note()).toBe('Save the view first. ' + WHERE);
});

test('a list that did not load is not shown as "none"', async () => {
  for (const how of ['throw', 'shape']) {
    const t = await boot(how);
    await t.openView(1);
    expect(t.note()).toBe(WHERE);
    expect(t.$('#modal-backdrop').classList.contains('open')).toBe(true);   // the editor still opens
  }
});

test('saving a view sends no address key', async () => {
  const t = await boot();
  await t.openView(1);
  await t.click(t.$('#f-save'));
  const w = t.calls.filter((c) => c.method !== 'GET');
  expect(w).toHaveLength(1);
  expect(Object.keys(w[0].payload).filter((k) => /addr|host|route/i.test(k))).toEqual([]);
});
