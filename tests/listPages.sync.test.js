/**
 * tests/listPages.sync.test.js — a list page hears a write made somewhere else
 * (casey-bus, 2027-01-01).
 *
 * Booking Views, Availability, Tasks and Trigger rules, each page's own script
 * in jsdom with the real public/js/yc-sync.js. "Somewhere else" is elsewhere():
 * the scripted server changes its rows, then the bus sniffs the route's answer
 * exactly as the shell's apiSend (or casey.html, for a card's step) does. The
 * answers are the routes' own shapes: routes/api.bookingViews.js,
 * availabilityAdmin.js, api.closedDays.js, api.tasks.js, api.triggers.js.
 *
 * Run:  npx jest tests/listPages.sync.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const bcPolyfill = require('./helpers/bcPolyfill');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', 'public', p), 'utf8');
const BUS = read('js/yc-sync.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what) => { for (let i = 0; i < 300; i++) { if (fn()) return; await wait(10); } throw new Error('never: ' + what); };
const clone = (x) => JSON.parse(JSON.stringify(x));
const SETTLED = 450;   // past the bus's 250 ms quiet time

const OPEN = [];
afterEach(() => { while (OPEN.length) OPEN.pop()(); bcPolyfill.reset(); });

/** A page with its remote scripts removed, the named local ones and the real bus in. */
function load(file, { get, before = () => {}, scripts = [] }) {
  const html = read(file);
  expect(html).toContain('<script src="/js/yc-sync.js"></script>');   // evaluated here by hand: the page must load it
  const gets = [], errors = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(e.message));
  const page = { hidden: false, gets, errors, fail: null };
  const dom = new JSDOM(html.replace(/<script[^>]*\bsrc=[^>]*><\/script>/g, '').replace(/<link [^>]*>/g, ''), {
    url: 'https://app.example/' + file, runScripts: 'dangerously', virtualConsole: vc,
    beforeParse(w) {
      OPEN.push(bcPolyfill.install(w), () => w.close());
      Object.defineProperty(w.document, 'hidden', { get: () => page.hidden, configurable: true });
      w.apiSend = async (url, method = 'GET', body) => {
        if (method !== 'GET') return page.write ? page.write(url, method, body) : { status: 'success' };
        gets.push(String(url).split('?')[0]);
        if (page.fail) throw new Error(page.fail);
        return clone(await get(String(url).split('?')[0], url));
      };
      w.eval(BUS);
      for (const s of scripts) w.eval(read(s));
      before(w);
    },
  });
  page.w = dom.window;
  page.E = (id) => dom.window.document.getElementById(id);
  page.count = (url) => gets.filter((u) => u === url).length;
  page.elsewhere = (method, url, answer) => dom.window.YC._sniff(method, url, answer);
  return page;
}

// ── Booking Views ───────────────────────────────────────────
describe('Booking Views', () => {
  const VIEW = (id, slug, extra = {}) => ({
    id, slug, title: `Book ${slug}`, subtitle: null, accent_color: null, logo_url: null, logo_link_url: null, active: 1,
    appt_type: 'Consultation', type_key: null, platform: 'telephone', appt_length: 30, granularity_min: 15, buffer_min: 0,
    min_notice_min: 120, horizon_days: 30, source_tag: null, page_windows: null, provider_mode: 'client_choice', provider_ids: [1],
    identity_mode: 'public', collect_note: 0, confirm_template: 'Ok.', confirm_sms: 1, confirm_email: 0, hook_id: null,
    thankyou_html: null, redirect_url: null, footer_html: null, brand_id: null, created_at: '2026-12-01T00:00:00Z',
    create_case_type: null, share_image_url: null, questions: null, ...extra,
  });
  const LIST = '/api/booking-views';
  async function open() {
    const db = { views: [VIEW(1, 'consult')] };
    const p = load('bookingviewsmanager.html', { get: (u) => {
      if (u === LIST) return { views: db.views };
      if (u === LIST + '/stats') return { days: 30, first_day: '', counting_since: '', views: [] };
      if (u === LIST + '/providers') return { providers: [{ id: 1, name: 'Pat' }] };
      return {};
    } });
    p.db = db;
    p.slugs = () => [...p.w.document.querySelectorAll('#list-region tr[data-id]')].map((r) => Number(r.dataset.id));
    await until(() => p.slugs().length, 'the list');
    return p;
  }

  test('a view made elsewhere appears in the list and in the link picker', async () => {
    const p = await open();
    p.db.views.push(VIEW(2, 'mediate'));
    p.elsewhere('POST', LIST, { status: 'success', id: 2 });
    await until(() => p.slugs().length === 2, 'the new row');
    expect(p.slugs()).toEqual([1, 2]);
    expect([...p.E('mint-view').options].map((o) => o.value)).toEqual(['consult', 'mediate']);
    expect(p.errors).toEqual([]);
  });

  test('a deactivate elsewhere is heard; a failed background read leaves the list', async () => {
    const p = await open();
    p.db.views[0].active = 0;
    p.elsewhere('DELETE', LIST + '/1', { status: 'success' });
    await until(() => ![...p.E('mint-view').options].some((o) => o.value === 'consult'), 'the deactivate');
    p.fail = 'down';
    const n = p.count(LIST);
    p.elsewhere('PATCH', LIST + '/1', { status: 'success' });
    await until(() => p.count(LIST) === n + 1, 'the re-read');
    await wait(30);
    expect(p.slugs()).toEqual([1]);
  });

  test('the open editor: untouched, it is refilled without taking the focus; typed in, it keeps the typing and says so', async () => {
    const p = await open();
    p.w.document.querySelector('tr[data-id="1"]').click();
    p.E('f-title').focus();
    p.db.views[0].appt_length = 45;
    p.elsewhere('PATCH', LIST + '/1', { status: 'success' });
    await until(() => p.E('f-length').value === '45', 'the refill');
    expect(p.w.document.activeElement.id).toBe('f-title');
    expect(p.E('modal-err').classList.contains('show')).toBe(false);

    p.E('f-title').value = 'My title';
    p.db.views[0].appt_length = 60;
    p.elsewhere('PATCH', LIST + '/1', { status: 'success' });
    await until(() => p.E('modal-err').classList.contains('show'), 'the warning');
    expect([p.E('f-title').value, p.E('f-length').value]).toEqual(['My title', '45']);

    // another view's change says nothing about this one
    p.w.hideErr();
    p.db.views.push(VIEW(2, 'mediate'));
    p.elsewhere('POST', LIST, { status: 'success', id: 2 });
    await until(() => p.slugs().length === 2, 'the other view');
    await wait(30);
    expect(p.E('modal-err').classList.contains('show')).toBe(false);
  });

  test('hidden: waits, then reads once when shown', async () => {
    const p = await open();
    const n = p.count(LIST);
    p.hidden = true;
    p.elsewhere('POST', LIST, { status: 'success', id: 2 });
    p.elsewhere('POST', LIST, { status: 'success', id: 3 });
    await wait(SETTLED);
    expect(p.count(LIST)).toBe(n);
    p.hidden = false;
    await until(() => p.count(LIST) > n, 'the read on return');
    await wait(SETTLED);
    expect(p.count(LIST)).toBe(n + 1);
  });
});

// ── Availability ────────────────────────────────────────────
describe('Availability', () => {
  const FIRM = (over = {}) => ({ today: '2027-01-01', stamp: 's1', can_edit: true, rules: [], hours: [null, null, null, null, null, null, null], night: [], before: 0, after: 0, calendars: [], days: {}, catalog: {}, ...over });
  async function open() {
    const db = { ua: [], ab: [], firm: FIRM() };
    const p = load('availabilitymanager.html', { get: (u) => {
      if (u.endsWith('/providers')) return { providers: [{ id: 1, name: 'Pat' }] };
      if (u === '/api/user-availability') return { rows: db.ua };
      if (u === '/api/availability-blocks') return { rows: db.ab };
      if (u === '/api/closed-days') return db.firm;
      return {};
    } });
    p.db = db;
    await until(() => /No weekly hours/.test(p.E('ua-region').textContent) && /blocks/.test(p.E('ab-region').textContent), 'the lists');
    return p;
  }
  const UA = (id) => ({ id, weekday: 1, start_time: '09:00:00', end_time: '17:00:00', valid_from: null, valid_to: null, active: 1 });

  test('a card that writes several rows in a row ends on the last one, in few reads', async () => {
    const p = await open();
    const n = p.count('/api/user-availability');
    for (let i = 1; i <= 8; i++) { p.db.ua.push(UA(i)); p.elsewhere('POST', '/api/user-availability', { status: 'success', id: i }); await wait(60); }
    await until(() => p.E('ua-region').querySelectorAll('tbody tr').length === 8, 'eight rows');
    expect(p.count('/api/user-availability') - n).toBe(1);
    expect(p.count('/api/availability-blocks')).toBe(1);   // the other list was not read
  });

  test('a write that lands while the list is being read brings another read', async () => {
    const p = await open();
    const real = p.w.apiSend;
    let release;
    p.w.apiSend = async (...a) => { const r = await real(...a); if (String(a[0]).startsWith('/api/user-availability') && !release) await new Promise((ok) => { release = ok; }); return r; };
    p.db.ua.push(UA(1));
    p.elsewhere('POST', '/api/user-availability', { status: 'success', id: 1 });
    await until(() => release, 'the first read');
    p.db.ua.push(UA(2));
    p.elsewhere('PATCH', '/api/user-availability/2', { status: 'success' });
    await wait(SETTLED);
    release();
    await until(() => p.E('ua-region').querySelectorAll('tbody tr').length === 2, 'both rows');
  });

  test('blocks', async () => {
    const p = await open();
    p.db.ab.push({ id: 4, block_start: '2027-01-05 09:00:00', block_end: '2027-01-05 10:00:00', reason: 'Dentist', active: 1 });
    p.elsewhere('POST', '/api/availability-blocks', { status: 'success', id: 4 });
    await until(() => /Dentist/.test(p.E('ab-region').textContent), 'the block');
    p.db.ab = [];
    p.elsewhere('DELETE', '/api/availability-blocks/4', { status: 'success' });
    await until(() => !/Dentist/.test(p.E('ab-region').textContent), 'the delete');
  });

  test("the firm's days are read again, but not over changes that are not saved", async () => {
    const p = await open();
    const fd = () => p.w.eval('fd');
    await until(() => fd().saved, 'the firm');
    p.db.firm = FIRM({ before: 18, stamp: 's2' });
    p.elsewhere('PUT', '/api/closed-days', p.db.firm);
    await until(() => fd().saved.stamp === 's2', 'the re-read');
    fd().cur.after = 50;
    p.db.firm = FIRM({ before: 20, stamp: 's3' });
    p.elsewhere('PUT', '/api/closed-days', p.db.firm);
    await wait(SETTLED);
    expect([fd().saved.stamp, fd().cur.after]).toEqual(['s2', 50]);
    fd().cur.after = 0;                                     // put back: nothing unsaved
    await until(() => fd().saved.stamp === 's3', 'the parked re-read');
  });
});

// ── Tasks ───────────────────────────────────────────────────
describe('Tasks', () => {
  const TASK = (id) => ({ id, status: 'Pending', title: 'Task ' + id, desc: '', due: null, start: null, created: '2026-12-01T12:00:00.000Z', notify: false, from: { id: 6, name: 'F' }, to: { id: 6, name: 'F' }, link: null, source: null });
  async function open() {
    const db = { tasks: [TASK(1)] };
    const p = load('tasks.html', {
      get: () => ({ data: db.tasks, total: db.tasks.length }),
      before: (w) => {
        w.firmData = { users: [] }; w.user = { user: 6 };
        w.E = (id) => w.document.getElementById(id);
        w.getTabPref = (t, k, d) => d; w.setTabPref = () => {};
        w.YcPager = { getLimit: (k, d) => d, setLimit() {}, renderFooter() {}, renderPages() {} };
        w.Toast = { fire() {} }; w.ycFiltersSync = () => {}; w.ycFiltersToggle = () => {};
        w.sortMarksSync = () => {}; w.sortMarkStrip = (s) => s; w.sort = () => {}; w.sortSelect = () => {};
      },
    });
    p.db = db;
    p.ids = () => [...p.w.document.querySelectorAll('#tasksTable input[data-tid]')].map((c) => Number(c.dataset.tid));
    await until(() => p.ids().length, 'the list');
    return p;
  }

  test('a task made, and one completed, elsewhere', async () => {
    const p = await open();
    p.db.tasks.push(TASK(2));
    p.elsewhere('POST', '/api/tasks', { status: 'success', task_id: 2, action_token: 'x' });
    await until(() => p.ids().length === 2, 'the new task');
    p.db.tasks.splice(0, 1);   // task 1 leaves the open list
    p.elsewhere('PATCH', '/api/tasks/1/complete', { status: 'success', data: {} });
    await until(() => p.ids().length === 1, 'the completed one gone');
    expect(p.ids()).toEqual([2]);
  });

  test('a bulk selection is not redrawn under the user', async () => {
    const p = await open();
    p.w.toggleSelect(1, true);
    const n = p.count('/api/tasks');
    p.elsewhere('PATCH', '/api/tasks/9', { status: 'success' });
    await wait(SETTLED);
    expect(p.count('/api/tasks')).toBe(n);
    p.w.clearSelection();
    await until(() => p.count('/api/tasks') === n + 1, 'the parked read');
  });

  test('an older answer never replaces a newer one', async () => {
    const p = await open();
    const real = p.w.apiSend;
    let release, first = true;
    p.w.apiSend = async (...a) => { const r = await real(...a); if (first) { first = false; await new Promise((ok) => { release = ok; }); } return r; };
    const slow = p.w.fetchTasks(0, true);
    await until(() => release, 'the slow read');
    p.db.tasks = [TASK(5)];
    await p.w.fetchTasks(0, true);
    release(); await slow;
    expect(p.ids()).toEqual([5]);
  });

  test('the shell badge listens for the same messages, and the page no longer pokes it', () => {
    const shell = read('index.html');
    expect(shell.split("YC.refetchOn(['task:*'], tasksBadgeRefresh)").length).toBe(2);
    expect(read('tasks.html')).not.toMatch(/pokeBadge|tasksBadgeRefresh\?/);
  });
});

// ── Trigger rules ───────────────────────────────────────────
describe('Trigger rules', () => {
  const RULE = (id, name, extra = {}) => ({ id, event_type: 'appt.created', name, description: '', active: 1, position: 0, min_interval_s: 0, match_mode: 'conditions', match_config: { operator: 'and', conditions: [] }, transform_mode: 'passthrough', transform_config: null, actions: [], match_count: 0, error_count: 0, last_matched_at: null, last_error_at: null, updated_at: 'a', ...extra });
  const LIST = '/api/triggers/rules';
  async function open() {
    const db = { rules: [RULE(1, 'First')] };
    const toasts = [];
    const p = load('automation/triggers.html', {
      get: (u) => (u === LIST ? { rules: db.rules } : { events: { 'appt.created': { label: 'x', fields: [] } }, functions: [], action_types: [] }),
      scripts: ['automation/fnPicker.js', 'automation/paramsMapping.js', 'automation/matchBuilder.js'],
      before: (w) => { w.setTopbarButtons = () => {}; w.P = w; w.Swal = { mixin: () => ({ fire: (o) => toasts.push(o) }), fire: async () => ({ isConfirmed: true }) }; },
    });
    p.db = db; p.toasts = toasts;
    p.names = () => [...p.w.document.querySelectorAll('#tg-rule-list .nm')].map((n) => n.textContent);
    await until(() => p.names().length, 'the rules');
    return p;
  }

  test('a rule made, changed and deleted elsewhere', async () => {
    const p = await open();
    p.db.rules.push(RULE(2, 'Second'));
    p.elsewhere('POST', LIST, { status: 'success', rule: { id: 2 } });
    await until(() => p.names().length === 2, 'the new rule');
    p.db.rules[1].name = 'Renamed';
    p.elsewhere('PUT', LIST + '/2', { status: 'success', rule: {} });
    await until(() => /Renamed/.test(p.names()[1]), 'the rename');
    p.db.rules.pop();
    p.elsewhere('DELETE', LIST + '/2', { status: 'success' });
    await until(() => p.names().length === 1, 'the delete');
  });

  test('the open rule: untouched, refilled; typed in, kept and said; a run that only counted is not an edit', async () => {
    const p = await open();
    await p.w.tgSelectRule(1);
    const box = p.E('tg-f-name');
    p.db.rules[0].match_count = 7; p.db.rules[0].updated_at = 'b';
    p.elsewhere('PUT', LIST + '/9', { status: 'success' });
    await until(() => /matched 7/.test(p.E('tg-rule-list').textContent), 'the count');
    await wait(30);
    expect(p.E('tg-f-name')).toBe(box);                     // the form was not rebuilt

    p.db.rules[0].name = 'By Casey';
    p.elsewhere('PUT', LIST + '/1', { status: 'success' });
    await until(() => p.E('tg-f-name').value === 'By Casey', 'the refill');

    p.E('tg-f-name').value = 'Mine';
    p.E('tg-f-name').dispatchEvent(new p.w.Event('input', { bubbles: true }));
    p.db.rules[0].name = 'By Casey again';
    p.elsewhere('PUT', LIST + '/1', { status: 'success' });
    await until(() => p.toasts.length, 'the warning');
    expect(p.E('tg-f-name').value).toBe('Mine');
    expect(p.toasts[0].title).toMatch(/changed somewhere else/);
  });
});

// ── What stays silent ───────────────────────────────────────
test('an answer without an id, and the routes that store nothing, announce nothing', () => {
  const dom = new JSDOM('', { url: 'https://app.example/', runScripts: 'dangerously' });
  OPEN.push(bcPolyfill.install(dom.window), () => dom.window.close());
  dom.window.eval(BUS);
  const YC = dom.window.YC;
  for (const u of ['/api/tasks', '/api/booking-views', '/api/triggers/rules', '/api/user-availability', '/api/availability-blocks']) { YC._sniff('POST', u, { status: 'success' }); YC._sniff('POST', u, null); }
  YC._sniff('POST', '/api/closed-days/preview', {});
  YC._sniff('POST', '/api/triggers/test-draft', { rule: { id: 1 } });
  expect(YC._log).toEqual([]);
  YC._sniff('PATCH', '/api/tasks/$1.task_id/complete', {});   // why casey.html must pass the path it sent
  expect(YC._log).toEqual([]);
});
