// tests/pageManagerAddresses.test.js
//
/**
 * Hosts-routes S2b — the Addresses view of the Landing Pages pane
 * (public/pageManager.html), run for REAL in jsdom: the page's own markup and
 * whole inline script as the top window, with window.apiSend (the page's one
 * transport, read off window.top) an in-memory API that answers from fixtures
 * and records every call.
 *
 * Driven on the rendered controls only: clicks on the tabs, rows and buttons,
 * change events on the selects; request bodies are asserted as sent.
 *
 * What it pins:
 *   · a page no longer has Host / Path fields, and saving one sends neither;
 *   · the Pages list shows each page's addresses, read from host_routes;
 *   · the Addresses list: every outcome of a load (rows, none, an error)
 *     replaces the list, and an answer older than the latest request is dropped;
 *   · a new address is POSTed whole — src_tag only for a booking view, is_site
 *     only for a page; an edit PATCHes only what changed (the server re-checks
 *     whatever it is sent, so an address whose target is gone can still be
 *     switched off), and no change sends nothing;
 *   · opening the editor never re-points an address: a target that is gone, or
 *     whose list did not load, stays selected;
 *   · a server refusal is shown in the editor, which stays open.
 *
 * Mutation-checked (S2b report).
 *
 * Run:  npx jest tests/pageManagerAddresses.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'pageManager.html'), 'utf8')
  .replace(/<script src=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');

const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const clone = (x) => JSON.parse(JSON.stringify(x));

const PAGES = [
  { id: 1, slug: 'promo', status: 'live', hook_slug: 'promo-hook', updated_at: '2026-12-01T00:00:00Z' },
  { id: 2, slug: 'wip', status: 'draft', hook_slug: null, updated_at: '2026-12-01T00:00:00Z' },
  { id: 3, slug: 'plain', status: 'live', hook_slug: 'h', updated_at: '2026-12-01T00:00:00Z' },
];
const R = (id, host, p, kind, target, extra = {}) => ({ id, host, path: p, kind, target, mode: 'serve', src_tag: null, is_site: false, active: true, ...extra });
const ROUTES = [
  R(11, '4lsg.com', '/offer', 'page', 'promo'),
  R(12, 'www.4lsg.com', '', 'page', 'promo', { is_site: true, active: false }),
  R(13, '4lsg.com', '/book', 'booking', 'Consult', { mode: 'redirect', src_tag: 'ads' }),
  R(14, '4lsg.com', '/draft', 'page', 'wip'),
  R(15, '4lsg.com', '/gone', 'page', 'deleted-page'),
  R(16, '4lsg.com', '/apply', 'form', 'old_form'),
];
const HOSTS = ['4lsg.com', 'www.4lsg.com'];
const VIEWS = [{ id: 1, slug: 'Consult', title: 'Free <b>consult</b>', active: 1 }, { id: 2, slug: 'mediate', title: '', active: 1 }];
const TEMPLATES = [{ id: 1, form_key: 'intake_form', title: 'Intake' }];
const REDIRECTS = [{ id: 1, slug: 'payment' }];

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });

async function boot({ routes = ROUTES, hosts = HOSTS, hostRows, fail = {}, write = null } = {}) {
  const calls = [];
  const db = { routes: clone(routes) };
  async function api(endpoint, method = 'GET', payload) {
    calls.push({ endpoint, method, payload: payload === undefined || payload === null ? null : clone(payload) });
    const p = String(endpoint).split('?')[0];
    if (fail[p]) {
      if (fail[p] === 'shape') return { status: 'success' };
      throw Object.assign(new Error(fail[p]), { status: 500 });
    }
    if (method !== 'GET') {
      if (write) return write(endpoint, method, payload, db);
      if (p.startsWith('/api/pages')) return { status: 'success', page: { id: 1, slug: 'promo', hook_slug: 'promo-hook' } };
      return { status: 'success', route: { id: 99 } };
    }
    if (p === '/api/pages') return { status: 'success', pages: clone(PAGES) };
    if (/^\/api\/pages\/\d+$/.test(p)) return { status: 'success', page: { ...clone(PAGES[0]), html: '<p>hi</p>', meta_title: null, thankyou_url: null } };
    if (p === '/api/host-routes') return { status: 'success', routes: clone(db.routes), hosts: clone(hosts), ...(hostRows === undefined ? {} : { host_rows: clone(hostRows) }) };
    if (p === '/api/booking-views') return { status: 'success', views: clone(VIEWS) };
    if (p === '/api/form-templates') return { status: 'success', templates: clone(TEMPLATES) };
    if (p === '/api/redirects') return { status: 'success', redirects: clone(REDIRECTS) };
    return {};
  }
  const dom = new JSDOM(HTML, { runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const win = dom.window;
  OPEN.push(win);
  let impl = api;                              // swappable: a test can gate or fail later calls
  win.apiSend = (...a) => impl(...a);
  win.firmData = { publicUrl: 'https://4lsg.com', currentUser: { roles: 'su' } };
  win.confirmAnswer = true;
  win.confirmAsked = [];
  win.confirm = (msg) => { win.confirmAsked.push(msg); return win.confirmAnswer; };
  const script = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
  win.eval(script);
  await flush();
  const doc = win.document;
  const E = (id) => doc.getElementById(id);
  const click = async (el) => { el.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); await flush(); };
  const change = async (el, value) => { el.value = value; el.dispatchEvent(new win.Event('change', { bubbles: true })); await flush(); };
  const writes = () => calls.filter((c) => c.method !== 'GET');
  const gets = (p) => calls.filter((c) => c.method === 'GET' && c.endpoint === p).length;
  const addrRows = () => [...E('addr-region').querySelectorAll('tr[data-addr-id]')];
  const cells = (tr) => [...tr.children].map((td) => td.textContent.replace(/\s+/g, ' ').trim());
  const options = (id) => [...E(id).options].map((o) => [o.value, o.textContent]);
  return { win, doc, E, calls, db, click, change, writes, gets, addrRows, cells, options, api, setApi: (f) => { impl = f; } };
}

describe('a page no longer carries a host or a path', () => {
  test('the editor has no Host / Path fields, and a save sends neither key', async () => {
    const t = await boot();
    expect(t.E('f-host')).toBeNull();
    expect(t.E('f-path')).toBeNull();
    await t.click(t.E('list-region').querySelector('tr[data-id="1"] td'));
    expect(t.E('edit-backdrop').classList.contains('open')).toBe(true);
    await t.click(t.E('f-save'));
    const [w] = t.writes();
    expect([w.method, w.endpoint]).toEqual(['PATCH', '/api/pages/1']);
    expect(Object.keys(w.payload).sort()).toEqual(['html', 'meta_title', 'slug', 'status', 'thankyou_url']);
  });

  test('the Pages list shows each page\'s addresses from host_routes, a dash when it has none', async () => {
    const t = await boot();
    const head = [...t.E('list-region').querySelectorAll('th')].map((th) => th.textContent);
    expect(head[1]).toBe('Addresses');
    const cell = (id) => t.E('list-region').querySelector(`tr[data-id="${id}"] .host-cell`).textContent.trim();
    expect(cell(1)).toBe('4lsg.com/offer, www.4lsg.com/');
    expect(cell(2)).toBe('4lsg.com/draft');
    expect(cell(3)).toBe('—');
  });

  test('a booking view or form that shares a page\'s slug is not that page\'s address', async () => {
    const t = await boot({ routes: [R(1, '4lsg.com', '/b-view', 'booking', 'plain'), R(2, '4lsg.com', '/a-form', 'form', 'plain')] });
    expect(t.E('list-region').querySelector('tr[data-id="3"] .host-cell').textContent.trim()).toBe('—');
  });

  test('a pages reload that fails empties the list for good: a later address reload does not bring the old rows back', async () => {
    let down = false;
    const t = await boot();
    t.setApi(async (p, m, d) => { if (down && p === '/api/pages') throw new Error('down'); return t.api(p, m, d); });
    down = true;
    t.win.eval('loadPages()');
    await flush();
    expect(t.E('list-region').textContent).toMatch(/Failed to load pages: down/);
    // the address list stops vouching for pages it cannot see, at once
    expect(t.cells(t.addrRows()[3])[1]).toBe('Landing page wip');
    t.win.eval('loadRoutes()');
    await flush();
    expect(t.E('list-region').querySelectorAll('tr[data-id]')).toHaveLength(0);
    expect(t.E('list-region').textContent).toMatch(/Failed to load pages: down/);
    // and the address list no longer vouches for pages it cannot see
    expect(t.cells(t.addrRows()[3])[1]).toBe('Landing page wip');
    await t.click(t.E('tab-addresses'));
    await t.click(t.E('addr-new-btn'));
    expect(t.options('a-target')).toEqual([['', 'Choose…']]);
  });

  test('a value with a quote in it cannot leave the title attribute', async () => {
    const t = await boot({ routes: [R(1, 'x" onmouseover="boom', '/p', 'page', 'promo')] });
    const cell = t.E('list-region').querySelector('tr[data-id="1"] .host-cell');
    expect(cell.getAttribute('onmouseover')).toBeNull();
    expect(cell.getAttribute('title')).toBe('x" onmouseover="boom/p');
  });

  test('when the addresses fail to load the Pages list still renders, with dashes', async () => {
    const t = await boot({ fail: { '/api/host-routes': 'boom' } });
    expect(t.E('list-region').querySelectorAll('tr[data-id]')).toHaveLength(3);
    expect(t.E('list-region').querySelector('tr[data-id="1"] .host-cell').textContent.trim()).toBe('—');
  });
});

describe('Pages | Addresses', () => {
  test('one view shows at a time; the tab says which', async () => {
    const t = await boot();
    const shown = () => [t.E('list-region').hidden, t.E('instructions').hidden, t.E('addr-region').hidden,
      t.E('tab-pages').classList.contains('on'), t.E('tab-addresses').classList.contains('on'),
      t.E('tab-pages').getAttribute('aria-selected'), t.E('tab-addresses').getAttribute('aria-selected')];
    expect(shown()).toEqual([false, false, true, true, false, 'true', 'false']);
    await t.click(t.E('tab-addresses'));
    expect(shown()).toEqual([true, true, false, false, true, 'false', 'true']);
    await t.click(t.E('tab-pages'));
    expect(shown()).toEqual([false, false, true, true, false, 'true', 'false']);
  });
});

describe('the Addresses list', () => {
  test('a row per address: where, what it points at, how it opens, on or off', async () => {
    const t = await boot();
    const rows = t.addrRows().map((tr) => t.cells(tr).slice(0, 4));
    expect(rows).toEqual([
      ['4lsg.com/offer', 'Landing page promo', 'Shown here', 'On'],
      ['www.4lsg.com/', 'Landing page promo', 'Shown here', 'Off'],
      ['4lsg.com/book', 'Booking view Consult · tag ads', 'Redirects to /b/Consult', 'On'],
      ['4lsg.com/draft', 'Landing page wip page is a draft', 'Shown here', 'On'],
      ['4lsg.com/gone', 'Landing page deleted-page page is gone', 'Shown here', 'On'],
      ['4lsg.com/apply', 'Form old_form', 'Shown here', 'On'],
    ]);
  });

  test('no addresses: one empty row; a failed load: an error and no table; an answer with no list is a failed load', async () => {
    const none = await boot({ routes: [] });
    expect(none.addrRows()).toHaveLength(0);
    expect(none.E('addr-region').querySelector('.empty-row').textContent).toMatch(/No addresses yet/);
    for (const how of ['boom', 'shape']) {
      const t = await boot({ fail: { '/api/host-routes': how } });
      expect(t.E('addr-load-error').textContent).toMatch(/^Failed to load addresses: /);
      expect(t.E('addr-region').querySelector('table')).toBeNull();
      expect(t.E('addr-new-btn')).not.toBeNull();
    }
  });

  test('a load that fails after one that worked leaves no old rows behind', async () => {
    let failNow = false;
    const t = await boot();
    expect(t.addrRows()).toHaveLength(6);
    t.setApi(async (p, m, d) => { if (failNow && p === '/api/host-routes') throw new Error('down'); return t.api(p, m, d); });
    failNow = true;
    t.win.confirmAnswer = true;
    await t.click(t.addrRows()[0].querySelector('button[data-action=delete]'));
    expect(t.addrRows()).toHaveLength(0);
    expect(t.E('addr-load-error')).not.toBeNull();
    // and the Pages list lost its addresses with it
    expect(t.E('list-region').querySelector('tr[data-id="1"] .host-cell').textContent.trim()).toBe('—');
  });

  test('an answer older than the latest request is dropped', async () => {
    const t = await boot();
    const gates = [];
    t.setApi(() => new Promise((res) => gates.push(res)));
    t.win.eval('loadRoutes(); loadRoutes();');
    await flush();
    expect(gates).toHaveLength(2);
    gates[1]({ routes: [R(21, '4lsg.com', '/new', 'page', 'promo')], hosts: HOSTS });
    await flush();
    gates[0]({ routes: [R(20, '4lsg.com', '/old', 'page', 'promo')], hosts: HOSTS });
    await flush();
    expect(t.addrRows().map((tr) => t.cells(tr)[0])).toEqual(['4lsg.com/new']);
  });

  test('Delete asks first; a no sends nothing, a yes deletes and reloads', async () => {
    const t = await boot();
    t.win.confirmAnswer = false;
    await t.click(t.addrRows()[2].querySelector('button[data-action=delete]'));
    expect(t.win.confirmAsked).toEqual(['Delete the address 4lsg.com/book? The booking view itself is not touched.']);
    expect(t.writes()).toHaveLength(0);
    expect(t.E('addr-backdrop').classList.contains('open')).toBe(false);
    t.win.confirmAnswer = true;
    const before = t.gets('/api/host-routes');
    await t.click(t.addrRows()[2].querySelector('button[data-action=delete]'));
    expect(t.writes().map((w) => [w.method, w.endpoint])).toEqual([['DELETE', '/api/host-routes/13']]);
    expect(t.gets('/api/host-routes')).toBe(before + 1);
  });
});

describe('the address editor', () => {
  async function openNew(t) {
    await t.click(t.E('tab-addresses'));
    await t.click(t.E('addr-new-btn'));
    expect(t.E('addr-backdrop').classList.contains('open')).toBe(true);
  }

  // hosts-routes S3b: the firm's public hosts, read-only, above the list.
  describe('the public hosts line', () => {
    const ROWS = [
      { hostname: '4lsg.com', is_primary: true, redirect_to_primary: false },
      { hostname: 'www.4lsg.com', is_primary: false, redirect_to_primary: true },
      { hostname: 'offers.example', is_primary: false, redirect_to_primary: false },
    ];
    test('names each host and what it does: where links are made, which one sends visitors on, which one just serves', async () => {
      const t = await boot({ hostRows: ROWS, hosts: ROWS.map((r) => r.hostname) });
      expect(t.E('addr-hosts').textContent).toBe(
        'Public hosts: 4lsg.com (links are made on this one) · www.4lsg.com (sends visitors on to 4lsg.com) · offers.example');
      expect([...t.E('addr-hosts').querySelectorAll('.slug-cell')].map((n) => n.textContent)).toEqual(['4lsg.com', 'www.4lsg.com', 'offers.example']);
    });
    test('a server that sends only the names: the names, nothing claimed about them', async () => {
      const t = await boot();
      expect(t.E('addr-hosts').textContent).toBe('Public hosts: 4lsg.com · www.4lsg.com');
    });
    test('a redirecting host with no primary to send to says nothing about redirecting', async () => {
      const t = await boot({ hostRows: [{ hostname: 'www.4lsg.com', is_primary: false, redirect_to_primary: true }] });
      expect(t.E('addr-hosts').textContent).toBe('Public hosts: www.4lsg.com');
    });
    test('a brand\'s hosts: its primary is named as a brand\'s, and its sibling sends visitors to IT (the server says where)', async () => {
      const t = await boot({ hostRows: [
        { hostname: '4lsg.com', is_primary: true, redirect_to_primary: false, redirects_to: null, brand_id: null },
        { hostname: 'www.4lsg.com', is_primary: false, redirect_to_primary: true, redirects_to: '4lsg.com', brand_id: null },
        { hostname: 'vmc.example', is_primary: true, redirect_to_primary: false, redirects_to: null, brand_id: 7 },
        { hostname: 'www.vmc.example', is_primary: false, redirect_to_primary: true, redirects_to: 'vmc.example', brand_id: 7 },
        { hostname: 'plain.example', is_primary: false, redirect_to_primary: true, redirects_to: null, brand_id: null },
      ] });
      expect(t.E('addr-hosts').textContent).toBe(
        'Public hosts: 4lsg.com (links are made on this one) · www.4lsg.com (sends visitors on to 4lsg.com) · '
        + "vmc.example (a brand's links are made on this one) · www.vmc.example (sends visitors on to vmc.example) · plain.example");
    });
    test('where a host sends visitors is text too', async () => {
      const t = await boot({ hostRows: [{ hostname: 'a.example', is_primary: false, redirect_to_primary: true, redirects_to: '<b>x</b>.example' }, { hostname: 'b.example', redirects_to: 7 }] });
      expect(t.E('addr-hosts').querySelector('b')).toBeNull();
      expect(t.E('addr-hosts').textContent).toBe('Public hosts: a.example (sends visitors on to <b>x</b>.example) · b.example');
    });
    test('no host at all: says an address cannot be added yet', async () => {
      const t = await boot({ hosts: [], hostRows: [] });
      expect(t.E('addr-hosts').textContent).toBe('No public host is set up, so an address cannot be added yet.');
    });
    test('a hostname is text, never markup; a row without a hostname is dropped', async () => {
      const t = await boot({ hostRows: [{ hostname: '<img src=x onerror=1>.example', is_primary: true }, { is_primary: false }, null, { hostname: 7 }] });
      expect(t.E('addr-hosts').querySelector('img')).toBeNull();
      expect(t.E('addr-hosts').textContent).toBe('Public hosts: <img src=x onerror=1>.example (links are made on this one)');
    });
    test('when the addresses fail to load there is no hosts line (nothing is known)', async () => {
      const t = await boot({ fail: { '/api/host-routes': 'boom' }, hostRows: ROWS });
      expect(t.E('addr-load-error')).not.toBeNull();
      expect(t.E('addr-hosts')).toBeNull();
    });
  });

  test('new: the firm\'s hosts, the first one chosen; a page by default; On', async () => {
    const t = await boot();
    await openNew(t);
    expect(t.E('addr-title').textContent).toBe('New Address');
    expect(t.options('a-host')).toEqual([['4lsg.com', '4lsg.com'], ['www.4lsg.com', 'www.4lsg.com']]);
    expect([t.E('a-host').value, t.E('a-kind').value, t.E('a-target').value, t.E('a-mode').value, t.E('a-active').checked, t.E('a-site').checked])
      .toEqual(['4lsg.com', 'page', '', 'serve', true, false]);
    expect(t.options('a-target')).toEqual([['', 'Choose…'], ['promo', 'promo'], ['wip', 'wip (draft — not shown until live)'], ['plain', 'plain']]);
    expect([t.E('a-src-field').hidden, t.E('a-site-field').hidden]).toEqual([true, false]);
  });

  test('each kind offers its own list, as text; the tag field is the booking view\'s, the index box the page\'s', async () => {
    const t = await boot();
    await openNew(t);
    await t.change(t.E('a-kind'), 'booking');
    expect(t.options('a-target')).toEqual([['', 'Choose…'], ['Consult', 'Consult — Free <b>consult</b>'], ['mediate', 'mediate']]);
    expect(t.E('a-target').querySelector('b')).toBeNull();
    expect([t.E('a-src-field').hidden, t.E('a-site-field').hidden]).toEqual([false, true]);
    await t.change(t.E('a-kind'), 'form');
    expect(t.options('a-target')).toEqual([['', 'Choose…'], ['intake_form', 'intake_form — Intake']]);
    expect([t.E('a-src-field').hidden, t.E('a-site-field').hidden]).toEqual([true, true]);
    await t.change(t.E('a-kind'), 'redirect');
    expect(t.options('a-target')).toEqual([['', 'Choose…'], ['payment', 'payment']]);
    // the three lists are asked for again each time the editor opens: the pane stays loaded all session
    expect([t.gets('/api/booking-views'), t.gets('/api/form-templates'), t.gets('/api/redirects')]).toEqual([1, 1, 1]);
    await t.click(t.E('a-cancel'));
    await t.click(t.E('addr-new-btn'));
    expect([t.gets('/api/booking-views'), t.gets('/api/form-templates'), t.gets('/api/redirects')]).toEqual([2, 2, 2]);
  });

  test('new booking address: POST of the whole address, then the list reloads and the editor closes', async () => {
    const t = await boot();
    await openNew(t);
    await t.change(t.E('a-host'), 'www.4lsg.com');
    t.E('a-path').value = '  /Book-Now ';
    await t.change(t.E('a-kind'), 'booking');
    await t.change(t.E('a-target'), 'Consult');
    await t.change(t.E('a-mode'), 'redirect');
    t.E('a-src').value = ' ads ';
    t.E('a-site').checked = true;                 // a hidden leftover: not a page, so not sent as true
    const before = t.gets('/api/host-routes');
    await t.click(t.E('a-save'));
    expect(t.writes()).toEqual([{ endpoint: '/api/host-routes', method: 'POST',
      payload: { host: 'www.4lsg.com', path: '/Book-Now', kind: 'booking', target: 'Consult', mode: 'redirect', src_tag: 'ads', is_site: false, active: true } }]);
    expect(t.E('addr-backdrop').classList.contains('open')).toBe(false);
    expect(t.gets('/api/host-routes')).toBe(before + 1);
  });

  test('new page address: no tag is sent even if one was typed for a booking view first; a blank tag is null', async () => {
    const t = await boot();
    await openNew(t);
    await t.change(t.E('a-kind'), 'booking');
    t.E('a-src').value = 'ads';
    await t.change(t.E('a-kind'), 'page');
    await t.change(t.E('a-target'), 'promo');
    t.E('a-site').checked = true;
    t.E('a-active').checked = false;
    await t.click(t.E('a-save'));
    expect(t.writes()[0].payload).toEqual({ host: '4lsg.com', path: '', kind: 'page', target: 'promo', mode: 'serve', src_tag: null, is_site: true, active: false });
  });

  test('nothing is sent without a target, and the editor says what is missing', async () => {
    const t = await boot();
    await openNew(t);
    await t.click(t.E('a-save'));
    expect(t.writes()).toHaveLength(0);
    expect(t.E('addr-err').classList.contains('show')).toBe(true);
    expect(t.E('addr-err').textContent).toBe('Choose the landing page this address points at.');
  });

  test('edit: the row\'s values fill the editor; Save is a PATCH of what changed, and only that', async () => {
    const t = await boot();
    await t.click(t.E('tab-addresses'));
    await t.click(t.addrRows()[2].children[0]);
    expect(t.E('addr-title').textContent).toBe('Edit Address');
    expect([t.E('a-host').value, t.E('a-path').value, t.E('a-kind').value, t.E('a-target').value, t.E('a-mode').value, t.E('a-src').value, t.E('a-active').checked])
      .toEqual(['4lsg.com', '/book', 'booking', 'Consult', 'redirect', 'ads', true]);
    t.E('a-src').value = '';
    await t.click(t.E('a-save'));
    expect(t.writes()).toEqual([{ endpoint: '/api/host-routes/13', method: 'PATCH', payload: { src_tag: null } }]);
  });

  test('edit with nothing changed: no request, the editor closes', async () => {
    const t = await boot();
    await t.click(t.E('tab-addresses'));
    for (const i of [0, 1, 2, 5]) {
      await t.click(t.addrRows()[i].children[0]);
      await t.click(t.E('a-save'));
      expect(t.E('addr-backdrop').classList.contains('open')).toBe(false);
    }
    expect(t.writes()).toHaveLength(0);
  });

  test('each field travels alone when it alone changed', async () => {
    const t = await boot();
    await t.click(t.E('tab-addresses'));
    const edit = async (i, f) => { await t.click(t.addrRows()[i].children[0]); await f(); await t.click(t.E('a-save')); return t.writes().pop().payload; };
    expect(await edit(0, () => t.change(t.E('a-host'), 'www.4lsg.com'))).toEqual({ host: 'www.4lsg.com' });
    expect(await edit(0, () => { t.E('a-path').value = '/other'; })).toEqual({ path: '/other' });
    expect(await edit(1, () => { t.E('a-path').value = '/now-a-path'; })).toEqual({ path: '/now-a-path' });
    expect(await edit(0, () => t.change(t.E('a-target'), 'plain'))).toEqual({ target: 'plain' });
    expect(await edit(0, () => t.change(t.E('a-mode'), 'redirect'))).toEqual({ mode: 'redirect' });
    expect(await edit(0, () => { t.E('a-site').checked = true; })).toEqual({ is_site: true });
    expect(await edit(0, () => { t.E('a-active').checked = false; })).toEqual({ active: false });
    expect(await edit(1, () => { t.E('a-active').checked = true; })).toEqual({ active: true });
  });

  test('a new kind drops what belonged to the old kind', async () => {
    const t = await boot();
    await t.click(t.E('tab-addresses'));
    await t.click(t.addrRows()[2].children[0]);                // booking Consult, tag ads
    await t.change(t.E('a-kind'), 'page');
    await t.change(t.E('a-target'), 'promo');
    await t.click(t.E('a-save'));
    expect(t.writes()[0].payload).toEqual({ kind: 'page', target: 'promo', src_tag: null });
  });

  test('an address whose target is gone can be switched off: only "active" is sent', async () => {
    const t = await boot();
    await t.click(t.E('tab-addresses'));
    await t.click(t.addrRows()[4].children[0]);                // page deleted-page
    t.E('a-active').checked = false;
    await t.click(t.E('a-save'));
    expect(t.writes()).toEqual([{ endpoint: '/api/host-routes/15', method: 'PATCH', payload: { active: false } }]);
  });

  test('a booking target stored in another case than the view\'s slug is that view: selected, and a save re-spells it', async () => {
    const t = await boot({ routes: [R(30, '4lsg.com', '/book', 'booking', 'consult'), R(31, '4lsg.com', '/pg', 'page', 'PROMO')] });
    await t.click(t.E('tab-addresses'));
    await t.click(t.addrRows()[0].children[0]);
    expect(t.E('a-target').value).toBe('Consult');
    expect(t.options('a-target').some(([, label]) => /no longer exists/.test(label))).toBe(false);
    await t.click(t.E('a-save'));
    expect(t.writes()).toEqual([{ endpoint: '/api/host-routes/30', method: 'PATCH', payload: { target: 'Consult' } }]);
    // a page slug is lower-case only: another case is another (missing) page
    await t.click(t.addrRows()[1].children[0]);
    expect(t.options('a-target').pop()).toEqual(['PROMO', 'PROMO (no longer exists)']);
  });

  test('a row of a kind this screen does not know is not opened', async () => {
    for (const kind of ['video', 'constructor']) {
      const t = await boot({ routes: [R(40, '4lsg.com', '/odd', kind, 'x1')] });
      await t.click(t.E('tab-addresses'));
      expect(t.cells(t.addrRows()[0])[1]).toBe(kind + ' x1');
      await t.click(t.addrRows()[0].children[0]);
      expect(t.E('addr-backdrop').classList.contains('open')).toBe(false);
      expect(t.E('toast').textContent).toMatch(/of a kind this screen does not know/);
      t.win.confirmAnswer = false;
      await t.click(t.addrRows()[0].querySelector('button[data-action=delete]'));
      expect(t.win.confirmAsked).toEqual(['Delete the address 4lsg.com/odd? The target itself is not touched.']);
    }
  });

  test('two quick opens: the later one is the editor that shows', async () => {
    const t = await boot();
    await t.click(t.E('tab-addresses'));
    const [a, b] = [t.addrRows()[0].children[0], t.addrRows()[2].children[0]];
    // the first open's three lists answer AFTER the second's
    const held = [];
    t.setApi((p, m, d) => (m === 'GET' && held.length < 3 ? new Promise((res) => held.push(() => res(t.api(p, m, d)))) : t.api(p, m, d)));
    a.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true }));
    b.dispatchEvent(new t.win.MouseEvent('click', { bubbles: true }));
    await flush();
    expect(held).toHaveLength(3);
    expect([t.E('a-path').value, t.E('a-kind').value]).toEqual(['/book', 'booking']);
    held.forEach((go) => go());
    await flush();
    expect([t.E('a-path').value, t.E('a-kind').value]).toEqual(['/book', 'booking']);
    t.E('a-active').checked = false;
    await t.click(t.E('a-save'));
    expect(t.writes().map((w) => w.endpoint)).toEqual(['/api/host-routes/13']);
  });

  test('Escape while a save is in flight does not close the editor: its refusal is still shown', async () => {
    let answer;
    const t = await boot({ write: () => new Promise((res, rej) => { answer = { res, rej }; }) });
    await openNew(t);
    await t.change(t.E('a-target'), 'promo');
    await t.click(t.E('a-save'));
    t.doc.dispatchEvent(new t.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(t.E('addr-backdrop').classList.contains('open')).toBe(true);
    answer.rej(Object.assign(new Error('That address is already in use'), { status: 409 }));
    await flush();
    expect([t.E('addr-backdrop').classList.contains('open'), t.E('addr-err').textContent]).toEqual([true, 'That address is already in use']);
    t.doc.dispatchEvent(new t.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(t.E('addr-backdrop').classList.contains('open')).toBe(false);
  });

  test('new address after the addresses failed to load: one more try; still failing, Save says so — not that the firm has no host', async () => {
    let down = true;
    const t = await boot();
    t.setApi(async (p, m, d) => { if (down && p === '/api/host-routes') throw new Error('down'); return t.api(p, m, d); });
    t.win.eval('loadRoutes()');
    await flush();
    await t.click(t.E('tab-addresses'));
    await t.click(t.E('addr-new-btn'));
    expect(t.options('a-host')).toEqual([]);
    await t.change(t.E('a-target'), 'promo');
    await t.click(t.E('a-save'));
    expect(t.E('addr-err').textContent).toBe('The addresses could not be loaded — close this and try again.');
    expect(t.writes()).toHaveLength(0);
    await t.click(t.E('a-cancel'));
    down = false;                                   // the retry on open now succeeds
    await t.click(t.E('addr-new-btn'));
    expect(t.E('a-host').value).toBe('4lsg.com');
    expect(t.addrRows()).toHaveLength(6);
  });

  test('edit an off, indexable root address: the boxes show it', async () => {
    const t = await boot();
    await t.click(t.E('tab-addresses'));
    await t.click(t.addrRows()[1].querySelector('button[data-action=edit]'));
    expect([t.E('a-host').value, t.E('a-path').value, t.E('a-site').checked, t.E('a-active').checked]).toEqual(['www.4lsg.com', '', true, false]);
  });

  test('a target that is gone stays selected and marked; changing kind and coming back offers it again', async () => {
    const t = await boot();
    await t.click(t.E('tab-addresses'));
    await t.click(t.addrRows()[4].children[0]);
    expect(t.E('a-target').value).toBe('deleted-page');
    expect(t.options('a-target').pop()).toEqual(['deleted-page', 'deleted-page (no longer exists)']);
    await t.change(t.E('a-kind'), 'form');
    expect(t.E('a-target').value).toBe('');
    expect(t.options('a-target').some(([v]) => v === 'deleted-page')).toBe(false);
    await t.change(t.E('a-kind'), 'page');
    expect(t.E('a-target').value).toBe('deleted-page');
  });

  test('a host that is no longer a public host is kept on the row that has it, marked', async () => {
    const t = await boot({ hosts: ['4lsg.com'] });
    await t.click(t.E('tab-addresses'));
    await t.click(t.addrRows()[1].children[0]);
    expect(t.E('a-host').value).toBe('www.4lsg.com');
    expect(t.options('a-host')).toEqual([['4lsg.com', '4lsg.com'], ['www.4lsg.com', 'www.4lsg.com (not a public host)']]);
  });

  test('a list that did not load: the stored target is kept and locked; a new address of that kind cannot be saved', async () => {
    for (const how of ['boom', 'shape']) {
      const t = await boot({ fail: { '/api/form-templates': how } });
      await t.click(t.E('tab-addresses'));
      await t.click(t.addrRows()[5].children[0]);
      expect([t.E('a-target').value, t.E('a-target').disabled]).toEqual(['old_form', true]);
      expect(t.E('a-target-hint').textContent).toBe('The list of forms could not be loaded — close this and open it again to choose one.');
      await t.change(t.E('a-kind'), 'booking');        // the other kinds still work
      expect([t.E('a-target').disabled, t.options('a-target').length]).toEqual([false, 3]);
      await t.click(t.E('a-cancel'));
      await t.click(t.E('addr-new-btn'));
      await t.change(t.E('a-kind'), 'form');
      expect([t.E('a-target').value, t.E('a-target').disabled]).toEqual(['', true]);
      await t.click(t.E('a-save'));
      expect(t.writes()).toHaveLength(0);
    }
  });

  test('a refusal from the server is shown in the editor, which stays open; the next try can succeed', async () => {
    let refuse = true;
    const t = await boot({ write: () => {
      if (refuse) throw Object.assign(new Error('That address is already in use'), { status: 409 });
      return { status: 'success', route: { id: 99 } };
    } });
    await openNew(t);
    await t.change(t.E('a-target'), 'promo');
    await t.click(t.E('a-save'));
    expect(t.E('addr-backdrop').classList.contains('open')).toBe(true);
    expect([t.E('addr-err').classList.contains('show'), t.E('addr-err').textContent]).toEqual([true, 'That address is already in use']);
    expect(t.E('a-save').disabled).toBe(false);
    refuse = false;
    await t.click(t.E('a-save'));
    expect(t.E('addr-backdrop').classList.contains('open')).toBe(false);
    expect(t.E('addr-err').classList.contains('show')).toBe(false);
  });

  test('"Address…" on a page row opens a new address for that page, on the Addresses view', async () => {
    const t = await boot();
    await t.click(t.E('list-region').querySelector('tr[data-id="3"] button[data-action=addr]'));
    expect(t.E('edit-backdrop').classList.contains('open')).toBe(false);
    expect([t.E('addr-region').hidden, t.E('addr-backdrop').classList.contains('open')]).toEqual([false, true]);
    expect([t.E('addr-title').textContent, t.E('a-kind').value, t.E('a-target').value]).toEqual(['New Address', 'page', 'plain']);
  });

  test('Escape and Cancel close the editor without a write', async () => {
    const t = await boot();
    await openNew(t);
    t.doc.dispatchEvent(new t.win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(t.E('addr-backdrop').classList.contains('open')).toBe(false);
    await t.click(t.E('addr-new-btn'));
    await t.click(t.E('a-cancel'));
    expect(t.E('addr-backdrop').classList.contains('open')).toBe(false);
    expect(t.writes()).toHaveLength(0);
  });
});
