/**
 * Leads L3b — the Booking Manager's counts (public/bookingviewsmanager.html),
 * run for REAL in jsdom: the page's own script on a scripted apiSend.
 *
 *   the list     one cell per view: visits → bookings, bookings as a share of
 *                visits ("—" with no visits, over 100% shown as it is), and a
 *                Sources button
 *   the window   a 7 / 30 / 90-day selector; a slower answer for a window that
 *                is no longer chosen is dropped
 *   apart        the counts are read beside the list: the list is drawn before
 *                they answer, and when they fail every cell reads "—" and the
 *                list, the editor and the buttons work as before
 *   Sources      a dialog per view: tags with visits beside bookings, the utm
 *                values, the referring site and the host the page was opened
 *                on (leads L3d)
 *   HOSTILE TEXT a tag, a utm value and a host are a visitor's own text: each
 *                is in the page as text, creates no element and runs nothing
 *
 * jsdom lays nothing out: that a 253-character host does not widen the dialog
 * is pinned on source here and seen in the mobile survey
 * (scripts/mobile-survey/fixtures/api/booking-views/stats.json).
 *
 * Run:  npx jest tests/leadsL3b.pages.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const RAW = fs.readFileSync(path.join(__dirname, '..', 'public', 'bookingviewsmanager.html'), 'utf8');
const BARE = RAW.replace(/<script[^>]*\bsrc=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');
const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';
const HOST_IMG = '<img src=x onerror=window.__pwned=3>.example';   // a Host header is the client's own text
const LONG_HOST = ('a'.repeat(60) + '.').repeat(4) + 'example';   // 251 characters, one run
const DASH = '\u2014';

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });
const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

const VIEW = (id, slug, extra = {}) => ({
  id, slug, title: `Book ${slug}`, subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, active: 1,
  appt_type: 'Consultation', type_key: 'consult', platform: 'telephone', appt_length: 30, granularity_min: 15, buffer_min: 0,
  min_notice_min: 120, horizon_days: 30, source_tag: null, page_windows: null, provider_mode: 'client_choice', provider_ids: [1],
  identity_mode: 'public', collect_note: 0, confirm_template: 'Confirmed.', confirm_sms: 1, confirm_email: 0, hook_id: null,
  thankyou_html: null, redirect_url: null, footer_html: null, brand_id: null, created_at: '2026-12-01T00:00:00Z',
  create_case_type: null, share_image_url: null, questions: null, ...extra,
});
const VIEWS = [VIEW(1, 'consult'), VIEW(2, 'mediate'), VIEW(3, 'old', { active: 0 }), VIEW(4, 'new')];
const EMPTY_DIM = { none: 0, top: [], other: 0 };
const ZERO = { none: { visits: 0, bookings: 0 }, rows: [], other: { visits: 0, bookings: 0 } };
const STATS = (days, over = {}) => ({
  status: 'success', days, zone: 'America/Detroit', since: '2026-11-29T05:00:00.000Z', first_day: '2026-11-29', counting_since: '2026-12-28',
  views: [
    {
      id: 1, slug: 'consult', visits: 1234, visitor_days: 987, bookings: 12,
      sources: {
        none: { visits: 1000, bookings: 5 },
        rows: [
          { src: 'site-a', visits: 200, bookings: 6 },
          { src: IMG, visits: 30, bookings: 1 },
          { src: 'late', visits: null, bookings: 0 },
        ],
        other: { visits: 4, bookings: 0 },
      },
      utm_source: { none: 1200, top: [{ value: 'google', visits: 20 }, { value: SCRIPT, visits: 10 }], other: 4 },
      utm_medium: { none: 1234, top: [], other: 0 },
      utm_campaign: { none: 1230, top: [{ value: 'x'.repeat(64), visits: 4 }], other: 0 },
      ref_host: { none: 1233, top: [{ value: LONG_HOST, visits: 1 }], other: 0 },
      ad: { none: 1134, top: [{ value: 'google', visits: 100 }], other: 0 },
      host: { none: 2, top: [{ value: 'firm.example', visits: 1200 }, { value: HOST_IMG, visits: 30 }], other: 2 },
    },
    { id: 2, slug: 'mediate', visits: 0, visitor_days: 0, bookings: 2, sources: { none: { visits: 0, bookings: 2 }, rows: [], other: { visits: 0, bookings: 0 } }, utm_source: EMPTY_DIM, utm_medium: EMPTY_DIM, utm_campaign: EMPTY_DIM, ref_host: EMPTY_DIM },
    { id: 3, slug: 'old', visits: 4, visitor_days: 3, bookings: 6, sources: ZERO, utm_source: EMPTY_DIM, utm_medium: EMPTY_DIM, utm_campaign: EMPTY_DIM, ref_host: EMPTY_DIM },
    // view 4 is not in the answer: it was made after the counts were read
  ],
  ...over,
});

// stats: (days, call number) → the answer, or a promise of one, or throws
async function boot({ stats = (days) => STATS(days) } = {}) {
  const calls = [];
  const clone = (x) => JSON.parse(JSON.stringify(x));
  let statsCalls = 0;
  async function api(endpoint, method = 'GET', payload) {
    calls.push({ endpoint, method, payload: payload == null ? null : clone(payload) });
    const p = String(endpoint).split('?')[0];
    if (method !== 'GET') return { status: 'success', id: 50 };
    if (p === '/api/booking-views/stats') return stats(Number(String(endpoint).split('days=')[1]), ++statsCalls);
    if (p === '/api/booking-views/providers') return { providers: [{ id: 1, name: 'Pat Provider' }] };
    if (p === '/api/hooks') return { hooks: [] };
    if (p === '/api/calendar-types') return { data: [{ type_key: 'consult', label: 'Consultation' }] };
    if (p === '/api/booking-views') return { views: clone(VIEWS) };
    if (p === '/api/brands') return { status: 'success', brands: [] };
    if (p === '/api/field-defs') return { status: 'success', defs: [] };
    return {};
  }
  const dom = new JSDOM(BARE, {
    runScripts: 'dangerously', url: 'https://app.test/bookingviewsmanager.html', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.apiSend = api;
      window.firmData = { settings: { case_types: { Bankruptcy: [] } }, publicUrl: 'https://firm.example' };
      window.Element.prototype.scrollIntoView = () => {};
      window.confirm = () => true;
    },
  });
  const w = dom.window;
  OPEN.push(w);
  await flush();
  const $ = (sel) => w.document.querySelector(sel);
  const $$ = (sel) => [...w.document.querySelectorAll(sel)];
  const click = async (el) => { el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true })); await flush(); };
  const cell = (id) => $(`tr[data-id="${id}"] td.stats-cell`);
  // a cell as staff read it: [visits, bookings, share, has a Sources button]
  const read = (id) => {
    const td = cell(id);
    const t = (s) => (td.querySelector(s) ? td.querySelector(s).textContent : null);
    return [t('.st-visits'), t('.st-bookings'), t('.st-rate'), !!td.querySelector('button[data-action=sources]')];
  };
  const pick = async (days) => { const s = $('#stats-days'); s.value = String(days); s.dispatchEvent(new w.Event('change', { bubbles: true })); await flush(); };
  const statsCallsMade = () => calls.filter((c) => c.endpoint.startsWith('/api/booking-views/stats'));
  const sourcesOpen = () => $('#st-backdrop').classList.contains('open');
  const editorOpen = () => $('#modal-backdrop').classList.contains('open');
  const openSources = (id) => click(cell(id).querySelector('button[data-action=sources]'));
  // a table of the dialog as text, row by row
  const table = (t) => [...t.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent));
  return { w, $, $$, calls, click, cell, read, pick, statsCallsMade, sourcesOpen, editorOpen, openSources, table };
}

describe('the list: visits, bookings and the share, per view', () => {
  test('one count cell per view, under its own heading, from one request for 30 days', async () => {
    const p = await boot();
    expect(p.statsCallsMade().map((c) => [c.endpoint, c.method])).toEqual([['/api/booking-views/stats?days=30', 'GET']]);
    expect(p.$$('table.list thead th').map((th) => th.textContent)).toEqual(['Slug', 'Title', 'Type / Length', 'Providers', 'Status', 'Visits \u2192 booked', 'Created', 'Actions']);
    expect(p.$$('table.list tbody tr').map((tr) => tr.children.length)).toEqual([8, 8, 8, 8]);
    expect(p.read(1)).toEqual(['1,234', '12', '1.0%', true]);
    expect(p.cell(1).textContent).toBe('1,234 \u2192 121.0%Sources');
    expect(p.$('#stats-days').value).toBe('30');
  });

  test('no visits: the share is a dash, not a division; more bookings than visits is shown as it is', async () => {
    const p = await boot();
    expect(p.read(2)).toEqual(['0', '2', DASH, true]);
    expect(p.read(3)).toEqual(['4', '6', '150%', true]);
  });

  test('a view the answer does not list had nothing: zeros and a dash', async () => {
    const p = await boot();
    expect(p.read(4)).toEqual(['0', '0', DASH, true]);
  });

  test.each([
    [1, 3, '33%'], [1, 1, '100%'], [0, 5, '0%'], [1, 200, '0.5%'], [19, 200, '9.5%'], [20, 200, '10%'], [1, 1000000, '0.0%'], [3, 0, DASH], [0, 0, DASH],
    [3, null, DASH], [3, '7', DASH], ['3', 7, DASH], [-1, 7, DASH], [3, -7, DASH], [null, 7, DASH],
  ])('%p bookings on %p visits reads %s', async (bookings, visits, text) => {
    const p = await boot();
    expect(p.w.rateText(bookings, visits)).toBe(text);
  });

  test('the hint says what the window is, since when visits are counted, and what the numbers are not', async () => {
    const p = await boot();
    const hint = p.$('#stats-hint').textContent;
    expect(hint).toContain('in the last 30 days (from 2026-11-29, by the firm\'s days)');
    expect(hint).toContain('Visits are counted from 2026-12-28; a page that runs no script (a link preview, most robots) is not counted.');
    expect(hint).toContain('the share is not exact and can pass 100%');
    expect(hint).toContain('Visitor-days (under Sources) are not people');
  });

  test('before any visit was counted the hint says so; a date that is not a date is never shown', async () => {
    const none = await boot({ stats: (d) => STATS(d, { counting_since: null }) });
    expect(none.$('#stats-hint').textContent).toContain('No visit has been counted yet; a page that runs no script');
    const odd = await boot({ stats: (d) => STATS(d, { counting_since: IMG, first_day: IMG }) });
    expect(odd.$('#stats-hint').textContent).not.toContain('<img');
    expect(odd.$('#stats-hint').textContent).toContain('in the last 30 days, then bookings');
    expect(odd.$$('#stats-hint img')).toHaveLength(0);
  });
});

describe('the window: 7, 30 or 90 days', () => {
  test('choosing another window asks again and repaints; the choice survives the list being drawn again', async () => {
    const p = await boot({ stats: (days) => STATS(days, { views: [{ ...STATS(days).views[0], visits: days * 10, bookings: days }] }) });
    expect(p.read(1).slice(0, 2)).toEqual(['300', '30']);
    await p.pick(7);
    expect(p.statsCallsMade().map((c) => c.endpoint)).toEqual(['/api/booking-views/stats?days=30', '/api/booking-views/stats?days=7']);
    expect(p.read(1).slice(0, 2)).toEqual(['70', '7']);
    expect(p.$('#stats-hint').textContent).toContain('in the last 7 days');
    await p.pick(90);
    expect(p.read(1).slice(0, 2)).toEqual(['900', '90']);
    // deactivating a view reads the list again and draws it again — not the counts
    await p.click(p.$('tr[data-id="1"] button[data-action=toggle]'));
    expect(p.$('#stats-days').value).toBe('90');
    expect(p.read(1).slice(0, 2)).toEqual(['900', '90']);
    expect(p.statsCallsMade()).toHaveLength(3);
  });

  test('an answer that arrives after another window was chosen is dropped', async () => {
    let release7;
    const slow = new Promise((r) => { release7 = r; });
    const p = await boot({ stats: (days) => (days === 7 ? slow.then(() => STATS(7, { views: [{ ...STATS(7).views[0], visits: 7 }] })) : STATS(days)) });
    await p.pick(7);
    expect(p.read(1)).toEqual([null, null, null, false]);        // waiting
    expect(p.cell(1).textContent).toBe('\u2026');
    await p.pick(90);
    expect(p.read(1)[0]).toBe('1,234');
    release7();
    await flush();
    expect(p.read(1)[0]).toBe('1,234');
    expect(p.$('#stats-days').value).toBe('90');
    expect(p.$('#stats-hint').textContent).toContain('in the last 90 days');
  });

  test('a failure that arrives late does not blank a newer answer', async () => {
    let fail7;
    const slow = new Promise((_r, rej) => { fail7 = rej; });
    const p = await boot({ stats: (days) => (days === 7 ? slow : STATS(days)) });
    await p.pick(7);
    await p.pick(30);
    fail7(new Error('late'));
    await flush();
    expect(p.read(1)[0]).toBe('1,234');
  });

  test('only the three windows are ever asked for', async () => {
    const p = await boot();
    expect(p.$$('#stats-days option').map((o) => [o.value, o.textContent])).toEqual([['7', 'the last 7 days'], ['30', 'the last 30 days'], ['90', 'the last 90 days']]);
    const s = p.$('#stats-days');
    const o = p.w.document.createElement('option'); o.value = '365'; s.appendChild(o);
    await p.pick(365);
    expect(p.statsCallsMade()).toHaveLength(1);
  });
});

describe('apart from the list', () => {
  test('the list is drawn while the counts are still on their way', async () => {
    let release;
    const slow = new Promise((r) => { release = r; });
    const p = await boot({ stats: () => slow.then(() => STATS(30)) });
    expect(p.$$('table.list tbody tr[data-id]')).toHaveLength(4);
    expect(p.$$('td.stats-cell').map((td) => td.textContent)).toEqual(['\u2026', '\u2026', '\u2026', '\u2026']);
    expect(p.$('#stats-hint').textContent).toBe('Loading visits and bookings\u2026');
    release();
    await flush();
    expect(p.read(1)[0]).toBe('1,234');
  });

  test.each([
    ['the request fails', () => { throw new Error('counts are down'); }],
    ['the request is refused later', () => Promise.reject(new Error('500'))],
    ['an answer with no views', () => ({ status: 'error', message: 'no' })],
    ['an answer whose views are not a list', () => ({ status: 'success', views: 'none' })],
    ['no answer', () => null],
  ])('%s: every cell is a dash, the hint says so, and the list works as before', async (_n, stats) => {
    const p = await boot({ stats });
    expect(p.$$('table.list tbody tr[data-id]')).toHaveLength(4);
    expect(p.$$('td.stats-cell').map((td) => td.textContent)).toEqual([DASH, DASH, DASH, DASH]);
    expect(p.$$('button[data-action=sources]')).toHaveLength(0);
    expect(p.$('#stats-hint').textContent).toBe('Visits and bookings could not be loaded. The list is complete without them.');
    expect(p.$('tr[data-id="1"] .slug-cell').textContent).toBe('consult');
    expect(p.$$('tr[data-id="1"] .actions-cell button').map((b) => b.textContent)).toEqual(['Embed', 'Link', 'Test', 'Duplicate', 'Deactivate']);
    await p.click(p.$('tr[data-id="1"] td'));
    expect(p.editorOpen()).toBe(true);
    expect(p.$('#f-slug').value).toBe('consult');
  });

  test('after a failure, choosing a window tries again', async () => {
    const p = await boot({ stats: (days, n) => { if (n === 1) throw new Error('once'); return STATS(days); } });
    expect(p.cell(1).textContent).toBe(DASH);
    await p.pick(7);
    expect(p.read(1)[0]).toBe('1,234');
    expect(p.$('#stats-hint').textContent).toContain('in the last 7 days');
  });

  test('an entry of the wrong shape costs its own cell and nothing else', async () => {
    const p = await boot({ stats: (d) => STATS(d, { views: [null, 'x', 7, { id: 1, visits: '12', bookings: {} }, STATS(d).views[2]] }) });
    expect(p.read(1)).toEqual([DASH, DASH, DASH, true]);
    expect(p.read(3)).toEqual(['4', '6', '150%', true]);
    await p.openSources(1);
    expect(p.sourcesOpen()).toBe(true);
    expect(p.table(p.$('#st-body table'))).toEqual([['(no tag)', DASH, DASH, DASH]]);
  });
});

describe('Sources: where one view\'s visitors came from', () => {
  test('opens on the view, without opening the editor, and says what was counted', async () => {
    const p = await boot();
    await p.openSources(1);
    expect([p.sourcesOpen(), p.editorOpen()]).toEqual([true, false]);
    expect(p.$('#st-title').textContent).toBe('Where visitors came from: consult');
    expect(p.$('#st-summary').textContent).toBe('The last 30 days: 1,234 visits on 987 visitor-days, 12 bookings (1.0% of visits). A booking is counted by the day it was made, canceled ones too; a rescheduled appointment once.');
    expect(p.$$('#st-body h4').map((h) => h.textContent)).toEqual(['By source tag', 'utm_source', 'utm_medium', 'utm_campaign', 'Came from (the site that linked or embeds the page)', 'Ad click (google: the address carried a gclid; facebook: an fbclid)', 'By host (the domain the page was opened on)']);
  });

  test('tags: visits beside bookings and the share; a tag whose visits are not known apart; no tag; the rest', async () => {
    const p = await boot();
    await p.openSources(1);
    const t = p.$$('#st-body table')[0];
    expect([...t.querySelectorAll('thead th')].map((th) => th.textContent)).toEqual(['Source tag (?src=)', 'Visits', 'Booked', 'Share']);
    expect(p.table(t)).toEqual([
      ['site-a', '200', '6', '3.0%'],
      [IMG, '30', '1', '3.3%'],
      ['late', DASH, '0', DASH],
      ['(no tag)', '1,000', '5', '0.5%'],
      ['Other tags', '4', '0', '0%'],
    ]);
  });

  test('the other values: the top of each, the rest in one line, none apart; a value nobody carried says so', async () => {
    const p = await boot();
    await p.openSources(1);
    const tables = p.$$('#st-body table');
    expect(tables).toHaveLength(6);               // tags + five of the six values; utm_medium has none
    expect(p.table(tables[1])).toEqual([['google', '20'], [SCRIPT, '10'], ['Other values', '4'], ['(none)', '1,200']]);
    expect(p.table(tables[2])).toEqual([['x'.repeat(64), '4'], ['(none)', '1,230']]);
    expect(p.table(tables[3])).toEqual([[LONG_HOST, '1'], ['(none)', '1,233']]);
    expect(p.table(tables[4])).toEqual([['google', '100'], ['(none)', '1,134']]);
    // By host (leads L3d): the firm's own name apart from another domain the page was opened on
    expect(p.table(tables[5])).toEqual([['firm.example', '1,200'], [HOST_IMG, '30'], ['Other values', '2'], ['(none)', '2']]);
    expect(tables[5].previousElementSibling.textContent).toBe('By host (the domain the page was opened on)');
    expect(p.$$('#st-body .st-empty').map((d) => d.textContent)).toEqual(['None on any visit.']);
    expect(p.$('#st-body .st-empty').previousElementSibling.textContent).toBe('utm_medium');
  });

  test('a view with nothing: the tag table holds only "(no tag)", and no share is claimed', async () => {
    const p = await boot();
    await p.openSources(4);
    expect(p.$('#st-summary').textContent).toContain('The last 30 days: 0 visits on 0 visitor-days, 0 bookings.');
    expect(p.table(p.$$('#st-body table')[0])).toEqual([['(no tag)', '0', '0', DASH]]);
    expect(p.$$('#st-body .st-empty')).toHaveLength(6);
  });

  test('HOSTILE TEXT stays text: no element is made of it, nothing runs, and it reads back exactly', async () => {
    const p = await boot();
    await p.openSources(1);
    expect(p.$$('#st-backdrop img, #st-backdrop script, #list-region img')).toHaveLength(0);
    expect(p.w.__pwned).toBeUndefined();
    const values = p.$$('#st-body td.st-value').map((td) => td.textContent);
    expect(values).toEqual(['site-a', IMG, 'late', 'google', SCRIPT, 'x'.repeat(64), LONG_HOST, 'google', 'firm.example', HOST_IMG]);
    for (const td of p.$$('#st-body td')) expect(td.children).toHaveLength(0);
    // the words the page itself supplies are marked apart from a visitor's
    expect(p.$$('#st-body td.st-fixed').map((td) => td.textContent)).toEqual(['(no tag)', 'Other tags', 'Other values', '(none)', '(none)', '(none)', '(none)', 'Other values', '(none)']);
  });

  test('a view whose own name is hostile is a title in text', async () => {
    const p = await boot();
    p.w.eval('state.views[0].slug = ' + JSON.stringify(IMG));
    await p.openSources(1);
    expect(p.$('#st-title').textContent).toBe('Where visitors came from: ' + IMG);
    expect(p.$$('#st-title *')).toHaveLength(0);
  });

  test('opening another view replaces what was shown', async () => {
    const p = await boot();
    await p.openSources(1);
    await p.click(p.$('#st-close'));
    expect(p.sourcesOpen()).toBe(false);
    await p.openSources(2);
    expect(p.$('#st-title').textContent).toBe('Where visitors came from: mediate');
    expect(p.$$('#st-body table')).toHaveLength(1);
    expect(p.table(p.$('#st-body table'))).toEqual([['(no tag)', '0', '2', DASH]]);
    expect(p.$('#st-summary').textContent).toContain('0 visits on 0 visitor-days, 2 bookings.');
  });

  test('closes by its button, by Escape and by a click on the backdrop — not by a click inside', async () => {
    const p = await boot();
    await p.openSources(1);
    await p.click(p.$('#st-body'));
    expect(p.sourcesOpen()).toBe(true);
    await p.click(p.$('#st-close'));
    expect(p.sourcesOpen()).toBe(false);
    await p.openSources(1);
    p.w.document.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(p.sourcesOpen()).toBe(false);
    await p.openSources(1);
    await p.click(p.$('#st-backdrop'));
    expect(p.sourcesOpen()).toBe(false);
  });
});

describe('on source', () => {
  const start = RAW.indexOf('// ── Visits and bookings (leads L3b)');
  const end = RAW.indexOf('async function toggleActive(v)');
  const BLOCK = RAW.slice(start, end);

  test('the block that draws the counts writes text only', () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(BLOCK).toContain('function openSources(id)');
    expect(BLOCK).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\.html\(/);
    expect(BLOCK.match(/textContent/g).length).toBeGreaterThanOrEqual(6);
  });

  test('the dialog\'s tables have fixed columns and break a long run anywhere; the hint wraps', () => {
    const css = RAW.slice(RAW.indexOf('<style>'), RAW.indexOf('</style>'));
    expect(css).toMatch(/\.st-table \{[^}]*table-layout: fixed;/);
    expect(css).toMatch(/\.st-table th, \.st-table td \{[^}]*overflow-wrap: anywhere;/);
    expect(css).toMatch(/\.stats-hint \{[^}]*overflow-wrap: anywhere;/);
    expect(css).toMatch(/\.stats-bar \{[^}]*flex-wrap: wrap;/);
  });

  test('the survey\'s fixture draws the counts: long hostile-looking values, a share over 100%, a view with nothing', () => {
    const fx = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'mobile-survey', 'fixtures', 'api', 'booking-views', 'stats.json'), 'utf8'));
    const views = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'mobile-survey', 'fixtures', 'api', 'booking-views.json'), 'utf8')).views;
    expect(fx.views.map((v) => v.id).sort()).toEqual(views.map((v) => v.id).sort());
    const one = fx.views.find((v) => v.id === 1);
    const lengths = (d) => d.top.map((r) => r.value.length);
    expect(Math.max(...lengths(one.utm_source), ...lengths(one.utm_medium), ...lengths(one.utm_campaign))).toBe(64);
    expect(Math.max(...lengths(one.ref_host))).toBe(253);
    expect(Math.max(...lengths(one.host))).toBe(253);          // By host (leads L3d): as long as a name can be
    expect(one.host.top.length).toBeGreaterThanOrEqual(3);     // the firm's own names and another domain
    expect(one.sources.rows).toHaveLength(10);
    expect(Math.max(...one.sources.rows.map((r) => r.src.length))).toBe(30);
    expect(one.sources.rows.some((r) => r.visits === null)).toBe(true);
    expect(one.utm_source.top).toHaveLength(10);
    expect(fx.views.some((v) => v.bookings > v.visits && v.visits > 0)).toBe(true);
    expect(fx.views.some((v) => v.visits === 0 && v.bookings === 0)).toBe(true);
    for (const v of fx.views) {
      const s = v.sources;
      expect(s.none.visits + s.other.visits + s.rows.reduce((n, r) => n + (r.visits || 0), 0)).toBe(v.visits);
      expect(s.none.bookings + s.other.bookings + s.rows.reduce((n, r) => n + r.bookings, 0)).toBe(v.bookings);
      for (const k of ['utm_source', 'utm_medium', 'utm_campaign', 'ref_host', 'ad', 'host']) {
        expect(v[k].none + v[k].other + v[k].top.reduce((n, r) => n + r.visits, 0)).toBe(v.visits);
      }
    }
  });
});
