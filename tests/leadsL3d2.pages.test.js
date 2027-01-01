/**
 * Leads L3d-2 — the Landing Pages pane's counts (public/pageManager.html), run
 * for REAL in jsdom: the page's own script on a scripted apiSend, driven on
 * the rendered controls (clicks on the buttons and rows, change events on the
 * select, Escape on the document).
 *
 *   the list     one cell per page: visits · visitor-days, and a Sources
 *                button. A page the answer does not list had nothing.
 *   the window   a 7 / 30 / 90-day selector; a slower answer for a window that
 *                is no longer chosen is dropped
 *   apart        the counts are read beside the list: the list is drawn before
 *                they answer, and when they fail every cell reads "—" — never
 *                a zero nobody counted — and the list works as before
 *   THE CACHE    the list is drawn again from what was last read (a page
 *                deleted, the addresses read again): every outcome of a read
 *                of the counts — an answer, a failure, a new request — has
 *                replaced it first, so a count that is no longer true is never
 *                drawn again under a live Sources button
 *   Sources      a dialog per page: its tags, the utm values, the referring
 *                site, the ad click and BY HOST — the firm's own names apart
 *                from any other domain the page was opened on
 *   HOSTILE TEXT a tag, a utm value and a host are a visitor's own text: each
 *                is in the page as text, creates no element and runs nothing
 *
 * jsdom lays nothing out: that a 255-character host does not widen the dialog
 * is pinned on source here and seen in the mobile survey
 * (panel:landingPagesDiv:sources, scripts/mobile-survey/fixtures/api/pages/stats.json).
 *
 * Run:  npx jest tests/leadsL3d2.pages.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const RAW = fs.readFileSync(path.join(ROOT, 'public', 'pageManager.html'), 'utf8');
const BARE = RAW.replace(/<script[^>]*\bsrc=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, '');
const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';
const LONG_HOST = ['h'.repeat(63), 'o'.repeat(63), 's'.repeat(63), 't'.repeat(63)].join('.');   // 255 characters, one run
const DASH = '\u2014';
const DOT = ' \u00B7 ';
const HEADS = ['By source tag', 'utm_source', 'utm_medium', 'utm_campaign', 'Came from (the site that linked or embeds the page)',
  'Ad click (google: the address carried a gclid; facebook: an fbclid)', 'By host (the domain the page was opened on)'];

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop().close(); });
const flush = async (n = 30) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const clone = (x) => JSON.parse(JSON.stringify(x));

const PAGES = [
  { id: 1, slug: 'spring', status: 'live', hook_slug: 'lp-spring', updated_at: '2026-12-01T00:00:00Z' },
  { id: 2, slug: 'wip', status: 'draft', hook_slug: null, updated_at: '2026-12-01T00:00:00Z' },
  { id: 3, slug: 'quiet', status: 'live', hook_slug: null, updated_at: '2026-12-01T00:00:00Z' },
  { id: 4, slug: 'new', status: 'live', hook_slug: null, updated_at: '2026-12-30T00:00:00Z' },
];
const EMPTY_DIM = { none: 0, top: [], other: 0 };
const NOTHING = { src: EMPTY_DIM, utm_source: EMPTY_DIM, utm_medium: EMPTY_DIM, utm_campaign: EMPTY_DIM, ref_host: EMPTY_DIM, ad: EMPTY_DIM, host: EMPTY_DIM };
const STATS = (days, over = {}) => ({
  status: 'success', days, zone: 'America/Detroit', since: '2026-11-29T05:00:00.000Z', first_day: '2026-11-29', counting_since: '2026-12-31',
  pages: [
    {
      id: 1, slug: 'spring', visits: 1234, visitor_days: 987,
      src: { none: 1000, top: [{ value: 'site-a', visits: 200 }, { value: IMG, visits: 30 }], other: 4 },
      utm_source: { none: 1200, top: [{ value: 'google', visits: 20 }, { value: SCRIPT, visits: 10 }], other: 4 },
      utm_medium: { none: 1234, top: [], other: 0 },
      utm_campaign: { none: 1230, top: [{ value: 'x'.repeat(64), visits: 4 }], other: 0 },
      ref_host: { none: 1233, top: [{ value: 'www.google.com', visits: 1 }], other: 0 },
      ad: { none: 1134, top: [{ value: 'google', visits: 100 }], other: 0 },
      host: { none: 2, top: [{ value: 'firm.example', visits: 1000 }, { value: 'go.client.example', visits: 200 }, { value: LONG_HOST, visits: 30 }], other: 2 },
    },
    { id: 2, slug: 'wip', visits: 0, visitor_days: 0, ...NOTHING },
    { id: 3, slug: 'quiet', visits: 4, visitor_days: 3, ...NOTHING, host: { none: 0, top: [{ value: 'firm.example', visits: 4 }], other: 0 } },
    // page 4 is not in the answer: it was made after the counts were read
  ],
  ...over,
});

// stats: (days, call number) → the answer, or a promise of one, or throws
// pagesGate: a promise the page list waits for before it answers
async function boot({ stats = (days) => STATS(days), pages = PAGES, failPages = false, pagesGate = null } = {}) {
  const calls = [];
  const db = { pages: clone(pages) };
  let statsCalls = 0;
  async function api(endpoint, method = 'GET', payload) {
    calls.push({ endpoint, method, payload: payload == null ? null : clone(payload) });
    const p = String(endpoint).split('?')[0];
    if (p === '/api/pages/stats') return stats(Number(String(endpoint).split('days=')[1]), ++statsCalls);
    if (p === '/api/pages' && method === 'GET') {
      if (pagesGate) await pagesGate;
      if (failPages) throw new Error('pages are down');
      return { status: 'success', pages: clone(db.pages) };
    }
    if (p === '/api/host-routes') return { status: 'success', routes: [], hosts: ['firm.example'] };
    const one = /^\/api\/pages\/(\d+)$/.exec(p);
    if (one && method === 'GET') return { status: 'success', page: { ...db.pages.find((x) => x.id === Number(one[1])), html: '<h1>x</h1>', meta_title: null, thankyou_url: null } };
    if (one && method === 'DELETE') { db.pages = db.pages.filter((x) => x.id !== Number(one[1])); return { status: 'success' }; }
    return {};
  }
  const dom = new JSDOM(BARE, {
    runScripts: 'dangerously', url: 'https://app.test/pageManager.html', pretendToBeVisual: true, virtualConsole: new VirtualConsole(),
    beforeParse(window) {
      window.apiSend = api;
      window.firmData = { publicUrl: 'https://firm.example', currentUser: { roles: 'admin' } };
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
  const cell = (id) => $(`#list-region tr[data-id="${id}"] td.stats-cell`);
  // a cell as staff read it: [visits, visitor-days, has a Sources button]
  const read = (id) => {
    const td = cell(id);
    const t = (s) => (td.querySelector(s) ? td.querySelector(s).textContent : null);
    return [t('.st-visits'), t('.st-days'), !!td.querySelector('button[data-action=sources]')];
  };
  const pick = async (days) => { const s = $('#stats-days'); s.value = String(days); s.dispatchEvent(new w.Event('change', { bubbles: true })); await flush(); };
  const statsCallsMade = () => calls.filter((c) => c.endpoint.startsWith('/api/pages/stats'));
  const sourcesOpen = () => $('#st-backdrop').classList.contains('open');
  const editorOpen = () => $('#edit-backdrop').classList.contains('open');
  const openSources = (id) => click(cell(id).querySelector('button[data-action=sources]'));
  // a table of the dialog as text, row by row
  const table = (t) => [...t.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => td.textContent));
  const cells = () => $$('#list-region td.stats-cell').map((td) => td.textContent);
  return { w, $, $$, calls, db, click, cell, read, pick, statsCallsMade, sourcesOpen, editorOpen, openSources, table, cells };
}

describe('the list: visits and visitor-days, per page', () => {
  test('one count cell per page, under its own heading, from one request for 30 days', async () => {
    const p = await boot();
    expect(p.statsCallsMade().map((c) => [c.endpoint, c.method])).toEqual([['/api/pages/stats?days=30', 'GET']]);
    expect(p.$$('#list-region table.list thead th').map((th) => th.textContent)).toEqual(['Slug', 'Addresses', 'Status', 'Hook', 'Visits \u00B7 visitor-days', 'Updated', 'Actions']);
    expect(p.$$('#list-region table.list tbody tr').map((tr) => tr.children.length)).toEqual([7, 7, 7, 7]);
    expect(p.read(1)).toEqual(['1,234', '987', true]);
    expect(p.cell(1).textContent).toBe('1,234' + DOT + '987Sources');
    expect(p.$('#stats-days').value).toBe('30');
    expect(p.$('label[for=stats-days]').textContent).toBe('Visits for');
  });

  test('a draft with nothing reads 0 · 0; a page the answer does not list had nothing', async () => {
    const p = await boot();
    expect(p.read(2)).toEqual(['0', '0', true]);
    expect(p.read(3)).toEqual(['4', '3', true]);
    expect(p.read(4)).toEqual(['0', '0', true]);
  });

  test('no page at all: the empty row spans the whole table, counts column included', async () => {
    const p = await boot({ pages: [] });
    expect(p.$('#list-region tr.empty-row td').getAttribute('colspan')).toBe(String(p.$$('#list-region table.list thead th').length));
    expect(p.$$('td.stats-cell')).toHaveLength(0);
    expect(p.$('#stats-hint').textContent).toContain('in the last 30 days');
  });

  test('the hint says what the window is, since when visits are counted, and what the numbers are not', async () => {
    const p = await boot();
    const hint = p.$('#stats-hint').textContent;
    expect(hint).toContain('how often the page was opened in the last 30 days (from 2026-11-29, by the firm\'s days), then on how many visitor-days.');
    expect(hint).toContain('Visits are counted from 2026-12-31; a page that runs no script (a link preview, most robots) is not counted.');
    expect(hint).toContain('Visitor-days are not people: one visitor on two days is two.');
  });

  test('before any visit was counted the hint says so; a date that is not a date is never shown', async () => {
    const none = await boot({ stats: (d) => STATS(d, { counting_since: null }) });
    expect(none.$('#stats-hint').textContent).toContain('No visit has been counted yet; a page that runs no script');
    const odd = await boot({ stats: (d) => STATS(d, { counting_since: IMG, first_day: IMG }) });
    expect(odd.$('#stats-hint').textContent).not.toContain('<img');
    expect(odd.$('#stats-hint').textContent).toContain('in the last 30 days, then on how many');
    expect(odd.$$('#stats-hint img')).toHaveLength(0);
  });
});

describe('the window: 7, 30 or 90 days', () => {
  const byDays = (days) => STATS(days, { pages: [{ ...STATS(days).pages[0], visits: days * 10, visitor_days: days }] });

  test('choosing another window asks again and repaints; the choice survives the list being drawn again', async () => {
    const p = await boot({ stats: byDays });
    expect(p.read(1).slice(0, 2)).toEqual(['300', '30']);
    await p.pick(7);
    expect(p.statsCallsMade().map((c) => c.endpoint)).toEqual(['/api/pages/stats?days=30', '/api/pages/stats?days=7']);
    expect(p.read(1).slice(0, 2)).toEqual(['70', '7']);
    expect(p.$('#stats-hint').textContent).toContain('in the last 7 days');
    await p.pick(90);
    expect(p.read(1).slice(0, 2)).toEqual(['900', '90']);
    // deleting a page reads the list again and draws it again — not the counts
    await p.click(p.$('tr[data-id="4"] button[data-action=delete]'));
    expect(p.$$('#list-region tr[data-id]')).toHaveLength(3);
    expect(p.$('#stats-days').value).toBe('90');
    expect(p.read(1).slice(0, 2)).toEqual(['900', '90']);
    expect(p.$('#stats-hint').textContent).toContain('in the last 90 days');
    expect(p.statsCallsMade()).toHaveLength(3);
  });

  test('an answer that arrives after another window was chosen is dropped', async () => {
    let release7;
    const slow = new Promise((r) => { release7 = r; });
    const p = await boot({ stats: (days) => (days === 7 ? slow.then(() => STATS(7, { pages: [{ ...STATS(7).pages[0], visits: 7 }] })) : STATS(days)) });
    await p.pick(7);
    expect(p.read(1)).toEqual([null, null, false]);        // waiting: not the 30-day numbers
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
    expect(p.$$('#list-region table.list tbody tr[data-id]')).toHaveLength(4);
    expect(p.cells()).toEqual(['\u2026', '\u2026', '\u2026', '\u2026']);
    expect(p.$('#stats-hint').textContent).toBe('Loading visits\u2026');
    release();
    await flush();
    expect(p.read(1)[0]).toBe('1,234');
  });

  test.each([
    ['the request fails', () => { throw new Error('counts are down'); }],
    ['the request is refused later', () => Promise.reject(new Error('500'))],
    ['an answer with no pages', () => ({ status: 'error', message: 'no' })],
    ['an answer whose pages are not a list', () => ({ status: 'success', pages: 'none' })],
    ['the booking pages\' answer by mistake', () => ({ status: 'success', views: [{ id: 1, visits: 5 }] })],
    ['no answer', () => null],
  ])('%s: every cell is a dash — never a zero — the hint says so, and the list works as before', async (_n, stats) => {
    const p = await boot({ stats });
    expect(p.$$('#list-region table.list tbody tr[data-id]')).toHaveLength(4);
    expect(p.cells()).toEqual([DASH, DASH, DASH, DASH]);
    expect(p.$$('#list-region .st-visits, #list-region .st-days')).toHaveLength(0);
    expect(p.$$('button[data-action=sources]')).toHaveLength(0);
    expect(p.$('#stats-hint').textContent).toBe('Visits could not be loaded. The list is complete without them.');
    expect(p.$('tr[data-id="1"] .slug-cell').textContent).toBe('spring');
    expect(p.$$('tr[data-id="1"] .actions-cell button').map((b) => b.textContent)).toEqual(['Copy URL', 'Preview', 'Edit', 'Address\u2026', 'Delete']);
    await p.click(p.$('tr[data-id="1"] td'));
    expect(p.editorOpen()).toBe(true);
    expect(p.$('#f-slug').value).toBe('spring');
  });

  test('after a failure, choosing a window tries again', async () => {
    const p = await boot({ stats: (days, n) => { if (n === 1) throw new Error('once'); return STATS(days); } });
    expect(p.cell(1).textContent).toBe(DASH);
    await p.pick(7);
    expect(p.read(1)[0]).toBe('1,234');
    expect(p.$('#stats-hint').textContent).toContain('in the last 7 days');
  });

  test('an entry of the wrong shape costs its own cell and nothing else', async () => {
    const p = await boot({ stats: (d) => STATS(d, { pages: [null, 'x', 7, { id: 1, visits: '12', visitor_days: {} }, STATS(d).pages[2]] }) });
    expect(p.read(1)).toEqual([DASH, DASH, true]);
    expect(p.read(3)).toEqual(['4', '3', true]);
    await p.openSources(1);
    expect(p.sourcesOpen()).toBe(true);
    expect(p.$('#st-summary').textContent).toBe('The last 30 days: ' + DASH + ' visits on ' + DASH + ' visitor-days.');
    expect(p.$$('#st-body table')).toHaveLength(0);
    expect(p.$$('#st-body .st-empty')).toHaveLength(7);
  });

  test('the counts are asked for at once, not after the list: a slow list does not hold them up, and is painted from them when it comes', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const p = await boot({ pagesGate: gate });
    expect(p.$$('#list-region tr[data-id]')).toHaveLength(0);
    expect(p.statsCallsMade().map((c) => c.endpoint)).toEqual(['/api/pages/stats?days=30']);
    release();
    await flush();
    expect(p.read(1)).toEqual(['1,234', '987', true]);
    expect(p.statsCallsMade()).toHaveLength(1);
  });

  test('with no counts read there is nothing to open: the dialog stays shut even when asked for by name', async () => {
    const p = await boot({ stats: () => { throw new Error('down'); } });
    expect(p.$$('button[data-action=sources]')).toHaveLength(0);
    expect(() => p.w.openSources(1)).not.toThrow();
    expect(p.$('#st-title').textContent).toBe('Where visitors came from');
    expect(p.sourcesOpen()).toBe(false);
  });

  test('the page list could not be read: its error stands, and the counts arriving do not break the pane', async () => {
    const p = await boot({ failPages: true });
    expect(p.$('#list-region .inline-error').textContent).toBe('Failed to load pages: pages are down');
    expect(p.$$('td.stats-cell')).toHaveLength(0);
    expect(p.statsCallsMade()).toHaveLength(1);
  });
});

describe('THE CACHE: what is drawn again is what was last read', () => {
  // the list is drawn again without a new read of the counts: a page is deleted
  const redraw = async (p, id = 4) => { await p.click(p.$(`tr[data-id="${id}"] button[data-action=delete]`)); };

  test('an answer: drawn again from the cache, no second request', async () => {
    const p = await boot();
    await redraw(p);
    expect(p.$$('#list-region tr[data-id]').map((tr) => tr.dataset.id)).toEqual(['1', '2', '3']);
    expect(p.cells()).toEqual(['1,234' + DOT + '987Sources', '0' + DOT + '0Sources', '4' + DOT + '3Sources']);
    expect(p.statsCallsMade()).toHaveLength(1);
    // the button of a cell drawn again is live
    await p.openSources(3);
    expect(p.$('#st-title').textContent).toBe('Where visitors came from: quiet');
  });

  test('A FAILURE AFTER AN ANSWER replaces it: the old counts are not drawn, not then and not when the list is drawn again', async () => {
    const p = await boot({ stats: (days, n) => { if (n === 2) throw new Error('down'); return STATS(days); } });
    expect(p.read(1)).toEqual(['1,234', '987', true]);
    await p.pick(7);
    expect(p.cells()).toEqual([DASH, DASH, DASH, DASH]);
    expect(p.$$('button[data-action=sources]')).toHaveLength(0);
    await redraw(p);
    expect(p.cells()).toEqual([DASH, DASH, DASH]);
    expect(p.$$('button[data-action=sources]')).toHaveLength(0);
    expect(p.$('#stats-days').value).toBe('7');
    expect(p.$('#stats-hint').textContent).toBe('Visits could not be loaded. The list is complete without them.');
  });

  test('AN ANSWER WITH NO PAGES after a full one replaces it: every page reads zero, not its old count', async () => {
    const p = await boot({ stats: (days, n) => (n === 2 ? STATS(days, { pages: [] }) : STATS(days)) });
    await p.pick(90);
    expect(p.cells()).toEqual(['0' + DOT + '0Sources', '0' + DOT + '0Sources', '0' + DOT + '0Sources', '0' + DOT + '0Sources']);
    await redraw(p);
    expect(p.read(1)).toEqual(['0', '0', true]);
    await p.openSources(1);
    expect(p.$('#st-summary').textContent).toBe('The last 90 days: 0 visits on 0 visitor-days.');
    expect(p.$$('#st-body table')).toHaveLength(0);
  });

  test('A REQUEST ON ITS WAY has already emptied it: a list drawn again meanwhile shows "…", not the last window\'s counts', async () => {
    let release;
    const slow = new Promise((r) => { release = r; });
    const p = await boot({ stats: (days) => (days === 7 ? slow.then(() => STATS(7, { pages: [{ ...STATS(7).pages[0], visits: 7, visitor_days: 5 }] })) : STATS(days)) });
    await p.pick(7);
    await redraw(p);
    expect(p.cells()).toEqual(['\u2026', '\u2026', '\u2026']);
    expect(p.$$('button[data-action=sources]')).toHaveLength(0);
    release();
    await flush();
    expect(p.read(1)).toEqual(['7', '5', true]);
  });

  test('a page that is gone is gone from the list, and its Sources with it', async () => {
    const p = await boot();
    await redraw(p, 1);
    expect(p.cell(1)).toBeNull();
    expect(p.$$('button[data-action=sources]')).toHaveLength(3);
  });
});

describe('Sources: where one page\'s visitors came from', () => {
  test('opens on the page, without opening the editor, and says what was counted', async () => {
    const p = await boot();
    await p.openSources(1);
    expect([p.sourcesOpen(), p.editorOpen()]).toEqual([true, false]);
    expect(p.calls.filter((c) => /^\/api\/pages\/\d+$/.test(c.endpoint))).toEqual([]);
    expect(p.$('#st-title').textContent).toBe('Where visitors came from: spring');
    expect(p.$('#st-summary').textContent).toBe('The last 30 days: 1,234 visits on 987 visitor-days.');
    expect(p.$$('#st-body h4').map((h) => h.textContent)).toEqual(HEADS);
  });

  test('the tags: the top of them, the rest in one line, no tag apart — in a tag\'s own words', async () => {
    const p = await boot();
    await p.openSources(1);
    const t = p.$$('#st-body table')[0];
    expect([...t.querySelectorAll('thead th')].map((th) => th.textContent)).toEqual(['Source tag (?src=)', 'Visits']);
    expect(p.table(t)).toEqual([['site-a', '200'], [IMG, '30'], ['Other tags', '4'], ['(no tag)', '1,000']]);
  });

  test('BY HOST: the firm\'s own name apart from another domain the page was opened on, the longest name whole', async () => {
    const p = await boot();
    await p.openSources(1);
    const tables = p.$$('#st-body table');
    const t = tables[tables.length - 1];
    expect(t.previousElementSibling.textContent).toBe('By host (the domain the page was opened on)');
    expect([...t.querySelectorAll('thead th')].map((th) => th.textContent)).toEqual(['Value', 'Visits']);
    expect(p.table(t)).toEqual([['firm.example', '1,000'], ['go.client.example', '200'], [LONG_HOST, '30'], ['Other values', '2'], ['(none)', '2']]);
    await p.click(p.$('#st-close'));
    await p.openSources(3);
    expect(p.table(p.$('#st-body table'))).toEqual([['firm.example', '4'], ['(none)', '0']]);
    expect(p.$('#st-body table').previousElementSibling.textContent).toBe('By host (the domain the page was opened on)');
  });

  test('the other values: the top of each, the rest in one line, none apart; a value nobody carried says so', async () => {
    const p = await boot();
    await p.openSources(1);
    const tables = p.$$('#st-body table');
    expect(tables).toHaveLength(6);               // six of the seven lists; utm_medium has none
    expect(p.table(tables[1])).toEqual([['google', '20'], [SCRIPT, '10'], ['Other values', '4'], ['(none)', '1,200']]);
    expect(p.table(tables[2])).toEqual([['x'.repeat(64), '4'], ['(none)', '1,230']]);
    expect(p.table(tables[3])).toEqual([['www.google.com', '1'], ['(none)', '1,233']]);
    expect(p.table(tables[4])).toEqual([['google', '100'], ['(none)', '1,134']]);
    expect(p.$$('#st-body .st-empty').map((d) => d.textContent)).toEqual(['None on any visit.']);
    expect(p.$('#st-body .st-empty').previousElementSibling.textContent).toBe('utm_medium');
  });

  test('a page with nothing: every list says so, and no number is claimed', async () => {
    const p = await boot();
    await p.openSources(4);
    expect(p.$('#st-title').textContent).toBe('Where visitors came from: new');
    expect(p.$('#st-summary').textContent).toBe('The last 30 days: 0 visits on 0 visitor-days.');
    expect(p.$$('#st-body table')).toHaveLength(0);
    expect(p.$$('#st-body h4').map((h) => h.textContent)).toEqual(HEADS);
    expect(p.$$('#st-body .st-empty')).toHaveLength(7);
  });

  test('HOSTILE TEXT stays text: no element is made of it, nothing runs, and it reads back exactly', async () => {
    const hostile = (d) => {
      const s = STATS(d);
      s.pages[0].host.top.push({ value: '<img src=x onerror=1>', visits: 1 }, { value: SCRIPT, visits: 1 });
      s.pages[0].ref_host.top.push({ value: '<svg onload=window.__pwned=4>', visits: 1 });
      return s;
    };
    const p = await boot({ stats: hostile });
    await p.openSources(1);
    expect(p.$$('#st-backdrop img, #st-backdrop script, #st-backdrop svg, #list-region td.stats-cell img')).toHaveLength(0);
    expect(p.w.__pwned).toBeUndefined();
    const values = p.$$('#st-body td.st-value').map((td) => td.textContent);
    expect(values).toEqual(['site-a', IMG, 'google', SCRIPT, 'x'.repeat(64), 'www.google.com', '<svg onload=window.__pwned=4>', 'google',
      'firm.example', 'go.client.example', LONG_HOST, '<img src=x onerror=1>', SCRIPT]);
    for (const td of p.$$('#st-body td')) expect(td.children).toHaveLength(0);
    // the words the page itself supplies are marked apart from a visitor's
    expect(p.$$('#st-body td.st-fixed').map((td) => td.textContent)).toEqual(['Other tags', '(no tag)', 'Other values', '(none)', '(none)', '(none)', '(none)', 'Other values', '(none)']);
  });

  test('a count that is hostile text is a dash, in the cell and in the dialog', async () => {
    const p = await boot({ stats: (d) => STATS(d, { pages: [{ ...STATS(d).pages[0], visits: IMG, visitor_days: SCRIPT, host: { none: IMG, top: [{ value: 'firm.example', visits: SCRIPT }], other: 0 } }] }) });
    expect(p.read(1)).toEqual([DASH, DASH, true]);
    await p.openSources(1);
    const tables = p.$$('#st-body table');
    expect(p.table(tables[tables.length - 1])).toEqual([['firm.example', DASH], ['(none)', DASH]]);
    expect(p.$$('#st-backdrop img, #st-backdrop script, #list-region td.stats-cell img')).toHaveLength(0);
    expect(p.w.__pwned).toBeUndefined();
  });

  test('a page whose own name is hostile is a title in text', async () => {
    const p = await boot({ pages: [{ ...PAGES[0], slug: IMG }] });
    await p.openSources(1);
    expect(p.$('#st-title').textContent).toBe('Where visitors came from: ' + IMG);
    expect(p.$$('#st-title *')).toHaveLength(0);
    expect(p.w.__pwned).toBeUndefined();
  });

  test('opening another page replaces what was shown', async () => {
    const p = await boot();
    await p.openSources(1);
    await p.click(p.$('#st-close'));
    expect(p.sourcesOpen()).toBe(false);
    await p.openSources(3);
    expect(p.$('#st-title').textContent).toBe('Where visitors came from: quiet');
    expect(p.$$('#st-body table')).toHaveLength(1);
    expect(p.$('#st-summary').textContent).toBe('The last 30 days: 4 visits on 3 visitor-days.');
  });

  test('the dialog names the window the counts were read for', async () => {
    const p = await boot();
    await p.pick(90);
    await p.openSources(1);
    expect(p.$('#st-summary').textContent).toBe('The last 90 days: 1,234 visits on 987 visitor-days.');
  });

  test('closes by its button, by Escape and by a click on the backdrop — not by a click inside; Escape closes it before the editor', async () => {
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
    // the editor open underneath: one Escape closes the dialog only
    await p.click(p.$('tr[data-id="1"] td'));
    expect(p.editorOpen()).toBe(true);
    await p.openSources(1);
    p.w.document.dispatchEvent(new p.w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect([p.sourcesOpen(), p.editorOpen()]).toEqual([false, true]);
  });
});

describe('on source', () => {
  const start = RAW.indexOf('// ── Visits (leads L3d)');
  const end = RAW.indexOf('// ── Editor ──');
  const BLOCK = RAW.slice(start, end);
  const css = RAW.slice(RAW.indexOf('<style>'), RAW.indexOf('</style>'));
  const BOOKING = fs.readFileSync(path.join(ROOT, 'public', 'bookingviewsmanager.html'), 'utf8');

  test('the block that draws the counts writes text only', () => {
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    expect(BLOCK).toContain('function openSources(id)');
    expect(BLOCK).toContain('function paintStats()');
    expect(BLOCK).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\.html\(|esc\(/);
    expect(BLOCK.match(/textContent/g).length).toBeGreaterThanOrEqual(6);
    // the one cell the list's markup makes for a count is empty, and carries the page's id as a number
    expect(RAW).toContain('<td class="stats-cell" data-stats-for="${Number(p.id)}"></td>');
  });

  test('the dialog\'s tables have fixed columns and break a long run anywhere; the hint, the bar and the title wrap', () => {
    expect(css).toMatch(/\.st-table \{[^}]*table-layout: fixed;/);
    expect(css).toMatch(/\.st-table th, \.st-table td \{[^}]*overflow-wrap: anywhere;[^}]*word-break: break-word;/);
    expect(css).toMatch(/\.stats-hint \{[^}]*overflow-wrap: anywhere;/);
    expect(css).toMatch(/\.stats-bar \{[^}]*flex-wrap: wrap;/);
    expect(css).toMatch(/\.st-summary, \.st-empty \{[^}]*overflow-wrap: anywhere;/);
    expect(css).toMatch(/\.modal\.st-modal h3 \{[^}]*overflow-wrap: anywhere;/);
  });

  test('the wrapping rules are the Booking Manager\'s own, rule for rule', () => {
    const bcss = BOOKING.slice(BOOKING.indexOf('<style>'), BOOKING.indexOf('</style>'));
    const rules = (text) => (text.match(/^ {2}(?:@media[^\n]*|\.st-[^{]*\{[^}]*\})$/gm) || []).filter((r) => /\.st-(table|summary|empty)/.test(r)).map((r) => r.replace(/\s+/g, ' '));
    expect(rules(css).length).toBeGreaterThanOrEqual(8);
    expect(rules(css)).toEqual(rules(bcss));
  });

  test('both panes head the host list with the same words, and the Booking Manager draws it', () => {
    const label = "['host', 'By host (the domain the page was opened on)']";
    expect(RAW.split(label)).toHaveLength(2);
    expect(BOOKING.split(label)).toHaveLength(2);
  });

  test('the survey\'s fixture draws the counts: the page of the list fixture, long values, sums that hold', () => {
    const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'mobile-survey', 'fixtures', 'api', 'pages', 'stats.json'), 'utf8'));
    const pages = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'mobile-survey', 'fixtures', 'api', 'pages.json'), 'utf8')).pages;
    expect(fx.pages.map((p) => [p.id, p.slug])).toEqual(pages.map((p) => [p.id, p.slug]));
    const one = fx.pages[0];
    const lengths = (d) => d.top.map((r) => r.value.length);
    expect(Math.max(...lengths(one.host))).toBe(255);
    expect(Math.max(...lengths(one.utm_source))).toBe(100);
    expect(Math.max(...lengths(one.ref_host))).toBe(253);
    expect(Math.max(...lengths(one.src))).toBe(30);
    expect(one.src.top).toHaveLength(10);
    expect(one.utm_source.top).toHaveLength(10);
    expect(one.host.top.length).toBeGreaterThanOrEqual(3);
    // the long values are ONE run: nothing in them a browser would break at
    for (const v of [one.host.top.find((r) => r.value.length === 255).value, one.utm_source.top.find((r) => r.value.length === 100).value]) expect(v).toMatch(/^[a-z.]+$/);
    for (const k of ['src', 'utm_source', 'utm_medium', 'utm_campaign', 'ref_host', 'ad', 'host']) {
      expect([k, one[k].none + one[k].other + one[k].top.reduce((n, r) => n + r.visits, 0)]).toEqual([k, one.visits]);
    }
    expect(one.visitor_days).toBeLessThanOrEqual(one.visits);
  });

  test('the survey opens the dialog on that page and fails when the 255-character host was not drawn', () => {
    const survey = fs.readFileSync(path.join(ROOT, 'scripts', 'mobile-survey', 'survey.js'), 'utf8');
    const i = survey.indexOf("record('panel:landingPagesDiv:sources'");
    expect(i).toBeGreaterThan(0);
    const step = survey.slice(survey.lastIndexOf('const drawnP', i), i);
    expect(step).toContain('tr[data-id="4"] td.stats-cell button[data-action=sources]');
    expect(step).toContain("drawnP === 255 ? [await fr.evaluate(measureBox, '#st-backdrop .modal')]");
    expect(step).toContain('missing: true');
  });
});
