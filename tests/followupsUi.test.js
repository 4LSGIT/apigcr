/**
 * tests/followupsUi.test.js
 *
 * BOOTS public/followups.html for real, in jsdom, against a stub shell — with
 * the REAL public/js/yc-sync.js, public/js/ycSubTab.js and public/scripts.js
 * evaluated first (tests/leadsUi.test.js is the harness).
 *
 *   - rows render by the server's groups; unknown callers start collapsed
 *     with a count; only the buttons that apply to the row's state, every one
 *     of them shown (no More menu, F4b); Flag on every row
 *   - F4b: the edge key, the Low / High badges and the Flagged chip; Flag… and
 *     Report a problem… send the note and the reviewer the dialog chose
 *   - comms text (want, names, snippets) is text, never markup
 *   - every fetch outcome — success, empty, error — reassigns the row cache
 *     and re-renders; an older load cannot overwrite a newer one
 *   - the filters are the server's query; actions dispatch on the rendered
 *     controls with the right body, then reload; a 409 'changed' reloads
 *   - the shell's deep link item-<id> opens the details once
 *   - the bus: a followup:* message refetches while visible, stale while hidden
 *
 * Synthetic data only (202-555 numbers, example.com).
 *
 *   npx jest tests/followupsUi.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const bcPolyfill = require('./helpers/bcPolyfill');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/followups.html'), 'utf8');
const YCSYNC = fs.readFileSync(path.join(ROOT, 'public/js/yc-sync.js'), 'utf8');
const SUBTAB = fs.readFileSync(path.join(ROOT, 'public/js/ycSubTab.js'), 'utf8');
const SCRIPTS = fs.readFileSync(path.join(ROOT, 'public/scripts.js'), 'utf8');

const DOMS = [];
const TEARDOWNS = [];
afterEach(() => {
  TEARDOWNS.splice(0).forEach((fn) => fn());
  bcPolyfill.reset();
  DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } });
});

const tick = (w, ms = 0) => new Promise((r) => w.setTimeout(r, ms));
function setHidden(window, hidden) {
  Object.defineProperty(window.document, 'hidden', { configurable: true, get: () => hidden });
}
const HOSTILE = '<img src=x onerror="window.__pwned=1"><b>bold</b>';

function row(over) {
  return {
    id: 1, party_key: 'contact:11', who: { kind: 'contact', contact_id: 11, name: 'Ann Example', display: 'Ann Example' },
    channels: ['email'], category: 'client', needs_reply: true, want: 'Wants the hearing date', suggested_action: 'Reply with the date',
    priority: 'normal', effective_priority: 'normal',
    case: { case_id: 'CASE0001', number: '26-10001', caption: 'In re Example', type: 'Bankruptcy', stage: 'Filed' },
    next_event: { event_id: 5, date: '2026-12-14', title: '341 meeting', type: '341' },
    owner: { user_id: 6, name: 'Pat Staff' }, opened_at: '2026-12-08T15:00:00.000Z', last_inbound_at: '2026-12-09T15:00:00.000Z',
    last_outbound_at: null, days_open: 2, inbound_count: 2, state: 'open', stored_state: 'open', snooze_until: null, snooze_ended: false,
    closed_at: null, close_reason: null, closed_by: null, group: 'main', ...over,
  };
}
function payload() {
  return {
    status: 'success', firm_tz: 'America/Detroit', counts: { open: 3, snoozed: 1 },
    groups: [{ key: 'main', label: 'Waiting', count: 2 }, { key: 'unknown_calls', label: 'Unknown callers, no message', count: 2 }],
    rows: [
      row({ id: 1, who: { kind: 'contact', contact_id: 11, name: HOSTILE, display: HOSTILE }, want: HOSTILE, suggested_action: HOSTILE }),
      row({ id: 2, party_key: 'email:bob@example.com', who: { kind: 'email', contact_id: null, name: null, display: 'bob@example.com' },
        case: null, next_event: null, owner: null, state: 'snoozed', stored_state: 'snoozed', snooze_until: '2026-12-12T05:00:00.000Z',
        category: 'lead', priority: 'high', effective_priority: 'high' }),
      row({ id: 3, party_key: 'phone:+12025550101', who: { kind: 'phone', contact_id: null, name: null, display: '(202) 555-0101' },
        channels: ['call'], category: 'unknown', want: null, suggested_action: null, case: null, next_event: null, owner: null, group: 'unknown_calls' }),
      row({ id: 4, party_key: 'phone:+12025550102', who: { kind: 'phone', contact_id: null, name: null, display: '(202) 555-0102' },
        channels: ['call'], category: 'unknown', want: null, suggested_action: null, case: null, next_event: null, owner: null, group: 'unknown_calls' }),
    ],
  };
}
function droppedPayload() {
  return {
    status: 'success', firm_tz: 'America/Detroit', counts: { open: 0, snoozed: 0 },
    groups: [{ key: 'closed', label: 'Closed', count: 1 }, { key: 'dropped', label: 'Dropped', count: 1 }],
    rows: [
      row({ id: 8, state: 'done', stored_state: 'done', close_reason: 'manual', closed_by: 6, closed_at: '2026-12-09T16:00:00.000Z', group: 'closed' }),
      row({ id: 9, state: 'dismissed', stored_state: 'dismissed', close_reason: 'dismissed', closed_at: '2026-12-09T16:00:00.000Z', group: 'dropped', category: 'spam' }),
    ],
  };
}

async function boot({ list = payload(), failLoad = false, actError = null, actAnswer = null, swal = null, held = null, detail = null, slowFirst = false } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://app.4lsg.com/followups.html', runScripts: 'dangerously' });
  DOMS.push(dom);
  const { window } = dom;
  setHidden(window, false);

  const calls = [];
  const toasts = [];
  const swals = [];
  const state = { failLoad, actError, actAnswer, list, release: null };
  let listCalls = 0;
  window.apiSend = async (url, method, params) => {
    calls.push({ url, method, params });
    let data;
    if (url === '/api/followups') {
      listCalls++;
      if (slowFirst && listCalls === 1) await new Promise((r) => { state.release = r; });
      if (state.failLoad) { const e = new Error('boom'); e.status = 500; throw e; }
      data = JSON.parse(JSON.stringify(state.list));
    } else if (/^\/api\/followups\/\d+$/.test(url)) {
      if (!detail) { const e = new Error('Follow-up not found'); e.status = 404; throw e; }
      data = detail;
    } else {
      if (state.actError) { const e = new Error(state.actError.message); e.status = state.actError.status || 409; e.body = state.actError; throw e; }
      data = state.actAnswer || { status: 'success', changed: true, item: {}, changes: { state: 'done' } };
    }
    window.setTimeout(() => { try { window.YC && window.YC._sniff(method, url, data); } catch (_) { /* noop */ } }, 0);
    return data;
  };
  window.firmData = {
    currentUser: { user: 6 },
    users: [
      { user: 0, user_name: 'Automations', user_type: 1, active: true },
      { user: 6, user_name: 'Pat Staff', user_type: 1, active: true },
      { user: 7, user_name: 'Sam <i>Clerk</i>', user_type: 1, active: true },
      { user: 8, user_name: 'Gone User', user_type: 1, active: false },
    ],
  };
  window.addFile = jest.fn();
  window.Swal = {
    mixin: () => ({ fire: (o) => { toasts.push(o); } }),
    fire: async (o) => { swals.push(o); return swal ? swal(o) : { isConfirmed: true, value: '' }; },
    showValidationMessage: () => {},
    close: () => {},
  };

  TEARDOWNS.push(bcPolyfill.install(window));
  window.eval(YCSYNC);
  window.eval(SUBTAB);
  const leaf = { take: jest.fn(() => held), report: jest.fn() };
  window.ycSubTab = { ...window.ycSubTab, leaf };
  window.eval(SCRIPTS + '\n;Object.assign(window, { E, escAttr, escText, fileLinkHtml });');
  window.document.body.innerHTML = HTML.slice(HTML.indexOf('<body>') + 6, HTML.lastIndexOf('<script>'));
  const script = HTML.slice(HTML.lastIndexOf('<script>') + 8, HTML.lastIndexOf('</script>'));
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  window.eval(script + '\n;Object.assign(window, { __t: { age: (ms) => { fuLastLoad -= ms; }, isStale: () => fuStale, cache: () => fuData } });');
  await tick(window, 5);
  const $ = (sel) => window.document.querySelector(sel);
  const $$ = (sel) => [...window.document.querySelectorAll(sel)];
  const loads = () => calls.filter((c) => c.url === '/api/followups');
  const posts = () => calls.filter((c) => c.method === 'POST');
  return { window, calls, toasts, swals, errors, state, leaf, $, $$, loads, posts };
}

const fire = (window, el, type) => el.dispatchEvent(new window.Event(type, { bubbles: true }));
const acts = (el) => [...el.querySelectorAll('[data-act]')].map((b) => b.dataset.act);

test('rows render by the server\'s groups; unknown callers start collapsed with a count; buttons follow the state', async () => {
  const { window, $, $$, errors, loads } = await boot();
  expect(errors).toEqual([]);
  expect(loads()[0].params).toEqual({ days: '14', owner: 'mine', includeUnowned: '1', state: 'active' });
  expect($$('.fu-group').map((g) => [g.dataset.group, g.textContent.trim()])).toEqual(
    [['main', 'Waiting(2)'], ['unknown_calls', 'Unknown callers, no message(2)']]);
  expect($$('.fu-row').map((r) => r.dataset.id)).toEqual(['1', '2']);   // the unknown callers are folded away
  $('.fu-group[data-group="unknown_calls"] [data-act="group"]').click();
  expect($$('.fu-row').map((r) => r.dataset.id)).toEqual(['1', '2', '3', '4']);
  $('.fu-group[data-group="unknown_calls"] [data-act="group"]').click();
  expect($$('.fu-row').map((r) => r.dataset.id)).toEqual(['1', '2']);

  const [ann, bob] = $$('.fu-row');
  expect(acts(ann)).toEqual(['done', 'snooze', 'not-needed', 'reassign', 'task', 'flag', 'detail']);
  expect(acts(bob)).toEqual(['done', 'snooze', 'not-needed', 'reassign', 'task', 'flag', 'detail']);
  const link = ann.querySelector('.fu-name a.yc-file-link');
  expect([link.dataset.fileKind, link.dataset.fileId]).toEqual(['client', '11']);
  const kase = ann.querySelector('.fu-matter a.yc-file-link');
  expect([kase.dataset.fileKind, kase.dataset.fileId, kase.textContent]).toEqual(['case', 'CASE0001', '26-10001']);
  expect(ann.querySelector('.fu-matter').textContent).toContain('Next: 341 meeting · Dec 14');
  expect(ann.querySelector('.fu-state').textContent).toContain('Pat Staff');
  expect(bob.querySelector('.fu-name').textContent).toBe('bob@example.com');
  expect(bob.querySelector('.fu-name a')).toBeNull();
  expect(bob.querySelector('.fu-b-snoozed').textContent).toBe('Snoozed to Dec 12');   // a firm-local day, no time
  expect(bob.querySelector('.fu-b-high').textContent).toBe('High');
  expect(bob.classList.contains('fu-p-high')).toBe(true);
  expect(bob.querySelector('.fu-state').textContent).toContain('Unowned');
  expect($$('.fu-chip').map((c) => c.textContent)).toEqual(['Waiting4', 'Open3', 'Snoozed1', 'Closed', 'Dropped', 'All']);
  expect(window.__pwned).toBeUndefined();
});

test('every button is shown on the row itself — no More menu, nothing hidden, one container; a dropped row: Restore, Flag', async () => {
  const t = await boot();
  const ann = t.$('.fu-row[data-id="1"]');
  expect(ann.querySelector('[data-act="more"], .fu-acts-main, .fu-acts-more, [aria-expanded]')).toBeNull();
  expect([...ann.querySelectorAll('.fu-acts > *')].map((el) => el.dataset.act)).toEqual(['done', 'snooze', 'not-needed', 'reassign', 'task', 'flag', 'detail']);
  // each one dispatches from where it is rendered
  ann.querySelector('[data-act="not-needed"]').click();
  await tick(t.window, 10);
  expect(t.posts().map((c) => c.url)).toEqual(['/api/followups/1/not-needed']);
  const d = await boot({ list: droppedPayload() });
  expect(acts(d.$('.fu-row[data-id="9"]'))).toEqual(['restore', 'flag', 'detail']);
});

test('the actions CSS: one wrapping row across the card at every width; no rule hides a button (source)', () => {
  const css = HTML.match(/<style>([\s\S]*?)<\/style>/)[1].replace(/\/\*[\s\S]*?\*\//g, '');
  expect(css).toMatch(/\.fu-acts \{ grid-column: 1 \/ -1; display: flex; flex-wrap: wrap;/);
  expect(css).not.toMatch(/fu-more|fu-acts-main|fu-acts-more/);
  expect(css).not.toMatch(/\.fu-acts[^{]*\{[^}]*display: (none|contents)/);
  const mid = css.split('@media (max-width: 900px)')[1].split('@media (max-width: 560px)')[0];
  expect(mid).not.toMatch(/fu-acts/);   // nothing changes for the buttons below 900px
});

test('the edge key is on the page, and the row says high / low in words too', async () => {
  const p = payload();
  p.rows[0].priority = 'low'; p.rows[0].effective_priority = 'low';
  const t = await boot({ list: p });
  const key = t.$('#fu-key').textContent.replace(/\s+/g, ' ').trim();
  expect(key).toBe('Red edge: high priority (marked High) Blue edge: normal No edge: low (marked Low), or not sorted yet');
  expect([t.$('#fu-key').getAttribute('role'), t.$('#fu-key').getAttribute('aria-label')]).toEqual(['note', 'What the coloured edge means']);   // a div's aria-label is announced only with a role
  const [ann, bob] = t.$$('.fu-row');
  expect([ann.classList.contains('fu-p-low'), [...ann.querySelectorAll('.fu-what .fu-badge')].map((b) => b.textContent)]).toEqual([true, ['Client', 'Low']]);
  expect(bob.querySelector('.fu-b-high').getAttribute('title')).toMatch(/within 3 days/);
});

test('the Flagged chip: shown while the row carries an open flag, the reviewer\'s name as text in its title', async () => {
  const p = payload();
  p.rows[0].flagged = { task_id: 901, reviewer: { user_id: 7, name: HOSTILE } };
  const t = await boot({ list: p });
  const chip = t.$('.fu-row[data-id="1"] .fu-b-flag');
  expect(chip.textContent.trim()).toBe('Flagged');
  expect(chip.getAttribute('title')).toBe(`Flagged for review: task #901 for ${HOSTILE}`);
  expect(t.$('.fu-row[data-id="1"] .fu-state img, .fu-row[data-id="1"] .fu-state b')).toBeNull();
  expect(t.$('.fu-row[data-id="2"] .fu-b-flag')).toBeNull();
  await tick(t.window, 5);
  expect(t.window.__pwned).toBeUndefined();
});

test('Flag… sends the note and the reviewer (preselected from the list answer), with no stale guard, on any row; then reloads', async () => {
  let answer = { note: HOSTILE, to: 7 };
  const p = payload(); p.review_user_id = 7;
  const t = await boot({ list: p, swal: () => ({ isConfirmed: true, value: answer }) });
  t.$('.fu-row[data-id="1"] [data-act="flag"]').click();
  await tick(t.window, 10);
  expect(t.posts()).toEqual([{ url: '/api/followups/1/flag', method: 'POST', params: { note: HOSTILE, to: 7 } }]);
  expect(t.loads()).toHaveLength(2);
  expect(t.toasts.map((x) => x.title)).toEqual(['Flagged: the reviewer has a task']);
  const dlg = new t.window.DOMParser().parseFromString(t.swals[0].html, 'text/html');
  expect([t.swals[0].title, dlg.querySelector('#fuFlagNote').tagName, dlg.querySelector('#fuFlagNote').getAttribute('maxlength')]).toEqual(['Flag for review', 'TEXTAREA', '700']);
  expect([...dlg.querySelectorAll('#fuFlagTo option')].map((o) => [o.value, o.hasAttribute('selected')])).toEqual([['6', false], ['7', true]]);
  // no reviewer set: the person must pick (a placeholder first, nothing preselected)
  const n = await boot({ swal: () => ({ isConfirmed: false }) });
  n.$('.fu-row[data-id="1"] [data-act="flag"]').click();
  await tick(n.window, 10);
  const nd = new n.window.DOMParser().parseFromString(n.swals[0].html, 'text/html');
  expect([...nd.querySelectorAll('#fuFlagTo option')].map((o) => [o.value, o.hasAttribute('selected')])).toEqual([['', false], ['6', false], ['7', false]]);
  expect(n.posts()).toEqual([]);
  // a closed row can be flagged too
  answer = { note: 'Closed by mistake', to: 6 };
  const d = await boot({ list: droppedPayload(), swal: () => ({ isConfirmed: true, value: answer }) });
  expect(acts(d.$('.fu-row[data-id="8"]'))).toEqual(['flag', 'detail']);
  d.$('.fu-row[data-id="8"] [data-act="flag"]').click();
  await tick(d.window, 10);
  expect(d.posts()).toEqual([{ url: '/api/followups/8/flag', method: 'POST', params: { note: 'Closed by mistake', to: 6 } }]);
});

test('Flag… with a reviewer the staff list leaves out (inactive, or unknown): the placeholder first, so the person must pick — never the first staff member', async () => {
  for (const id of [8, 42]) {   // 8 is inactive (fuStaff drops it); 42 is not in firmData at all
    const p = payload(); p.review_user_id = id;
    const t = await boot({ list: p, swal: () => ({ isConfirmed: false }) });
    const msgs = [];
    t.window.Swal.showValidationMessage = (m) => msgs.push(m);
    t.$('.fu-row[data-id="1"] [data-act="flag"]').click();
    await tick(t.window, 10);
    t.window.document.body.insertAdjacentHTML('beforeend', `<div id="dlg">${t.swals[0].html}</div>`);
    const sel = t.window.document.getElementById('fuFlagTo');
    expect([...sel.options].map((o) => [o.value, o.hasAttribute('selected')])).toEqual([['', false], ['6', false], ['7', false]]);
    expect(sel.value).toBe('');   // what the browser would send untouched
    t.window.document.getElementById('fuFlagNote').value = 'Wrong owner';
    expect(t.swals[0].preConfirm()).toBe(false);
    expect(msgs).toEqual(['Pick who should look at it']);
    expect(t.posts()).toEqual([]);
  }
});

test('the Flag dialog\'s own check: a blank note or no reviewer is refused in the dialog; the note is trimmed', async () => {
  const t = await boot();
  const msgs = [];
  t.window.Swal.showValidationMessage = (m) => msgs.push(m);
  t.$('.fu-row[data-id="1"] [data-act="flag"]').click();
  await tick(t.window, 5);
  const o = t.swals[0];
  t.window.document.body.insertAdjacentHTML('beforeend', `<div id="dlg">${o.html}</div>`);
  const note = t.window.document.getElementById('fuFlagNote'), to = t.window.document.getElementById('fuFlagTo');
  note.value = '   '; to.value = '6';
  expect(o.preConfirm()).toBe(false);
  note.value = '  Wrong owner  '; to.value = '';
  expect(o.preConfirm()).toBe(false);
  to.value = '7';
  expect(o.preConfirm()).toEqual({ note: 'Wrong owner', to: 7 });
  expect(msgs).toEqual(['Say what is wrong', 'Pick who should look at it']);
});

test('Report a problem… (header) posts the note and the reviewer to /report, no item; a cancelled dialog posts nothing', async () => {
  const p = payload(); p.review_user_id = 6;
  const t = await boot({ list: p, swal: () => ({ isConfirmed: true, value: { note: 'Pat called twice and is not listed', to: 6 } }), actAnswer: { status: 'success', task_id: 902 } });
  const btn = t.$('#fu-report');
  expect([btn.tagName, btn.textContent.trim()]).toEqual(['BUTTON', 'Report a problem…']);
  btn.click();
  await tick(t.window, 10);
  expect(t.posts()).toEqual([{ url: '/api/followups/report', method: 'POST', params: { note: 'Pat called twice and is not listed', to: 6 } }]);
  expect(t.swals[0].title).toBe('Report a problem');
  expect(t.toasts.map((x) => [x.icon, x.title])).toEqual([['success', 'Sent as a task']]);
  const c = await boot({ swal: () => ({ isConfirmed: false }) });
  c.$('#fu-report').click();
  await tick(c.window, 10);
  expect(c.posts()).toEqual([]);
  const e = await boot({ swal: () => ({ isConfirmed: true, value: { note: 'x', to: 6 } }), actError: { status: 400, message: 'No reviewer is set', code: 'no_reviewer' } });
  e.$('#fu-report').click();
  await tick(e.window, 10);
  expect(e.toasts.map((x) => [x.icon, x.title])).toEqual([['error', 'Could not send it']]);
});

test('comms text is text: a hostile name, want and action render inert', async () => {
  const p = payload();
  p.rows[1].who = { kind: 'email', contact_id: null, name: null, display: HOSTILE };
  const { window, $ } = await boot({ list: p });
  expect($('.fu-row[data-id="2"] .fu-name').textContent).toBe(HOSTILE);
  expect($('.fu-row[data-id="2"] .fu-name img, .fu-row[data-id="2"] .fu-name b')).toBeNull();
  const ann = $('.fu-row[data-id="1"]');
  expect(ann.querySelector('.fu-want').textContent).toBe(HOSTILE);
  expect(ann.querySelector('.fu-action').textContent).toBe(HOSTILE);
  expect(ann.querySelector('.fu-name').textContent).toBe(HOSTILE);
  expect(ann.querySelector('img, b')).toBeNull();
  await tick(window, 5);
  expect(window.__pwned).toBeUndefined();
});

test('every fetch outcome reassigns the cache and re-renders: success, empty, error, and back', async () => {
  const t = await boot();
  expect(t.window.__t.cache().rows).toHaveLength(4);
  expect(t.$$('.fu-row')).toHaveLength(2);

  // empty
  t.state.list = { status: 'success', firm_tz: 'America/Detroit', counts: { open: 0, snoozed: 0 }, groups: [], rows: [] };
  t.$('#fu-refresh').click();
  await tick(t.window, 5);
  expect(t.window.__t.cache().rows).toEqual([]);
  expect(t.$$('.fu-row')).toHaveLength(0);
  expect(t.$('#fu-list').textContent).toBe('Nobody is waiting here.');

  // a good list, then a failing refresh: no row may stay up under live buttons
  t.state.list = payload();
  t.$('#fu-refresh').click();
  await tick(t.window, 5);
  expect(t.$$('.fu-row')).toHaveLength(2);
  t.state.failLoad = true;
  t.$('#fu-refresh').click();
  await tick(t.window, 5);
  expect(t.window.__t.cache()).toBeNull();
  expect(t.$$('.fu-row')).toHaveLength(0);
  expect(t.$('#fu-list').style.display).toBe('none');
  expect(t.$('#fu-msg').textContent).toBe('Error loading follow-ups: boom');
  expect(t.$$('.fu-chip b')).toHaveLength(0);                 // no counts from a list we do not have

  // and back
  t.state.failLoad = false;
  t.$('#fu-refresh').click();
  await tick(t.window, 5);
  expect(t.$('#fu-msg').style.display).toBe('none');
  expect(t.$$('.fu-row')).toHaveLength(2);
});

test('a slower older load cannot overwrite a newer one', async () => {
  const t = await boot({ slowFirst: true });
  expect(t.$$('.fu-row')).toHaveLength(0);                    // the first load is still out
  t.state.list = { status: 'success', firm_tz: 'America/Detroit', counts: { open: 0, snoozed: 0 }, groups: [], rows: [] };
  t.$('#fu-refresh').click();
  await tick(t.window, 5);
  expect(t.$('#fu-list').textContent).toBe('Nobody is waiting here.');
  t.state.list = payload();
  t.state.release();                                           // the old answer arrives late
  await tick(t.window, 5);
  expect(t.$('#fu-list').textContent).toBe('Nobody is waiting here.');
  expect(t.window.__t.cache().rows).toEqual([]);
});

test('the filters are the server\'s query', async () => {
  const t = await boot();
  const last = () => t.loads().slice(-1)[0].params;
  const view = (v) => { const i = t.$(`.fu-chip input[value="${v}"]`); i.checked = true; fire(t.window, i, 'change'); };
  view('dropped'); await tick(t.window, 5);
  expect(last()).toEqual({ days: '14', owner: 'mine', includeUnowned: '1', dropped: '1' });
  expect(t.$('.fu-chip input[value="dropped"]').checked).toBe(true);   // survives the re-render
  view('closed'); await tick(t.window, 5);
  expect(last()).toEqual({ days: '14', owner: 'mine', includeUnowned: '1', state: 'closed' });
  t.$('#fu-owner').value = 'all'; fire(t.window, t.$('#fu-owner'), 'change'); await tick(t.window, 5);
  expect(last()).toEqual({ days: '14', owner: 'all', state: 'closed' });
  t.$('#fu-category').value = 'untriaged'; fire(t.window, t.$('#fu-category'), 'change'); await tick(t.window, 5);
  expect(last()).toEqual({ days: '14', owner: 'all', category: 'untriaged', state: 'closed' });
  t.$('#fu-days').value = '90'; fire(t.window, t.$('#fu-days'), 'change'); await tick(t.window, 5);
  expect(last()).toEqual({ days: '90', owner: 'all', category: 'untriaged', state: 'closed' });
  expect(t.loads()).toHaveLength(6);
});

test('Done and Not needed post the stale guard and reload; Restore shows only on a dropped row and posts nothing else', async () => {
  const t = await boot();
  t.$('.fu-row[data-id="1"] [data-act="done"]').click();
  await tick(t.window, 10);
  t.$('.fu-row[data-id="2"] [data-act="not-needed"]').click();
  await tick(t.window, 10);
  expect(t.posts()).toEqual([
    { url: '/api/followups/1/done', method: 'POST', params: { expect_last_inbound_at: '2026-12-09T15:00:00.000Z' } },
    { url: '/api/followups/2/not-needed', method: 'POST', params: { expect_last_inbound_at: '2026-12-09T15:00:00.000Z' } },
  ]);
  expect(t.loads()).toHaveLength(3);
  expect(t.toasts.map((x) => x.icon)).toEqual(['success', 'success']);

  const d = await boot({ list: droppedPayload() });
  expect(acts(d.$('.fu-row[data-id="8"]'))).toEqual(['flag', 'detail']);         // closed by a person: only Flag (F4b)
  expect(d.$('.fu-row[data-id="8"] .fu-state .fu-badge').textContent).toBe('closed by staff');
  const r = d.$('.fu-row[data-id="9"]');
  expect(acts(r)).toEqual(['restore', 'flag', 'detail']);
  r.querySelector('[data-act="restore"]').click();
  await tick(d.window, 10);
  expect(d.posts()).toEqual([{ url: '/api/followups/9/restore', method: 'POST', params: {} }]);
});

test('Snooze, Reassign and Make task send what the dialog chose', async () => {
  let answer = null;
  const t = await boot({ swal: () => ({ isConfirmed: true, value: answer }) });
  answer = '2026-12-20';
  t.$('.fu-row[data-id="1"] [data-act="snooze"]').click();
  await tick(t.window, 10);
  answer = '7';
  t.$('.fu-row[data-id="1"] [data-act="reassign"]').click();
  await tick(t.window, 10);
  answer = '';
  t.$('.fu-row[data-id="2"] [data-act="reassign"]').click();
  await tick(t.window, 10);
  answer = { title: 'Call back', to: 7, due: '2026-12-15' };
  t.$('.fu-row[data-id="1"] [data-act="task"]').click();
  await tick(t.window, 10);
  expect(t.posts()).toEqual([
    { url: '/api/followups/1/snooze', method: 'POST', params: { until: '2026-12-20', expect_last_inbound_at: '2026-12-09T15:00:00.000Z' } },
    { url: '/api/followups/1/reassign', method: 'POST', params: { owner_user_id: 7 } },
    { url: '/api/followups/2/reassign', method: 'POST', params: { owner_user_id: null } },
    { url: '/api/followups/1/task', method: 'POST', params: { title: 'Call back', to: 7, due: '2026-12-15', expect_last_inbound_at: '2026-12-09T15:00:00.000Z' } },
  ]);
  // the pickers: active staff only (no automations user, no disabled user), names as text, the owner preselected
  const dlg = new t.window.DOMParser().parseFromString(t.swals[1].html, 'text/html');
  expect([...dlg.querySelectorAll('#fuOwner option')].map((o) => [o.value, o.textContent, o.selected]))
    .toEqual([['', 'Nobody', false], ['6', 'Pat Staff', true], ['7', 'Sam <i>Clerk</i>', false]]);
  const task = new t.window.DOMParser().parseFromString(t.swals[3].html, 'text/html');
  expect(task.querySelector('#fuTaskTitle').value).toBe(HOSTILE);
  expect(task.querySelector('#fuTaskTo option[selected]').value).toBe('6');
  // the task goes to the item's owner, else to whoever clicks
  const p = payload(); p.rows[0].owner = { user_id: 7, name: 'Sam' };
  const o = await boot({ list: p, swal: () => ({ isConfirmed: false }) });
  o.$('.fu-row[data-id="1"] [data-act="task"]').click();
  o.$('.fu-row[data-id="2"] [data-act="task"]').click();
  await tick(o.window, 10);
  const sel = (i) => new o.window.DOMParser().parseFromString(o.swals[i].html, 'text/html').querySelector('#fuTaskTo option[selected]').value;
  expect([sel(0), sel(1)]).toEqual(['7', '6']);

  // a cancelled dialog posts nothing
  const c = await boot({ swal: () => ({ isConfirmed: false }) });
  for (const a of ['snooze', 'reassign', 'task']) c.$(`.fu-row[data-id="1"] [data-act="${a}"]`).click();
  await tick(c.window, 10);
  expect(c.posts()).toEqual([]);
});

test('a new message since the list loaded (409 changed) reloads and says so; a second click is info, not an error', async () => {
  const t = await boot({ actError: { status: 409, message: 'This follow-up changed', code: 'changed' } });
  t.$('.fu-row[data-id="1"] [data-act="done"]').click();
  await tick(t.window, 10);
  expect(t.toasts[0]).toMatchObject({ icon: 'warning', title: 'They wrote in again' });
  expect(t.loads()).toHaveLength(2);

  const e = await boot({ actError: { status: 400, message: 'until must be after today', code: 'bad_input' } });
  e.$('.fu-row[data-id="1"] [data-act="done"]').click();
  await tick(e.window, 10);
  expect(e.toasts[0]).toMatchObject({ icon: 'error', text: 'until must be after today' });

  const s = await boot({ actAnswer: { status: 'success', changed: false, changes: {}, message: 'Already closed.' } });
  s.$('.fu-row[data-id="1"] [data-act="done"]').click();
  await tick(s.window, 10);
  expect(s.toasts[0]).toMatchObject({ icon: 'info', title: 'Already closed.' });
  expect(s.loads()).toHaveLength(2);
});

test('the deep link item-<id> opens the details once, as text; a missing item is a toast', async () => {
  const detail = {
    status: 'success', item: row({ id: 7, want: HOSTILE, who: { kind: 'contact', contact_id: 11, name: HOSTILE, display: HOSTILE } }),
    snippets: [
      { kind: 'email', at: '2026-12-09T15:00:00.000Z', from: 'ann@example.com', subject: HOSTILE, text: HOSTILE, attachments: 1 },
      { kind: 'call', at: '2026-12-08T15:00:00.000Z', direction: 'inbound', status: 'missed', seconds: 0, text: null, withheld: true },
    ],
    events: [{ id: 3, at: '2026-12-09T15:00:00.000Z', actor: 'user:6', actor_name: HOSTILE, action: 'snoozed', detail: null }],
  };
  const t = await boot({ held: 'item-7', detail });
  expect(t.leaf.take).toHaveBeenCalledTimes(1);
  expect(t.leaf.report).toHaveBeenCalledWith('');
  expect(t.calls.some((c) => c.url === '/api/followups/7' && c.method === 'GET')).toBe(true);
  const shown = t.swals.find((o) => o.html && o.html.includes('fu-detail'));
  const frag = new t.window.DOMParser().parseFromString(`<h2>${shown.title}</h2>${shown.html}`, 'text/html');
  expect(frag.querySelector('img, [onerror]')).toBeNull();
  expect([...frag.querySelectorAll('b')].map((b) => b.textContent)).toEqual(['Email · Dec 9, 10:00 AM', 'Call · inbound · Dec 8, 10:00 AM']);   // the page's own heads only
  expect(frag.querySelector('h2').textContent).toBe(HOSTILE);
  expect(frag.querySelector('.fu-want').textContent).toBe(HOSTILE);
  expect([...frag.querySelectorAll('.fu-snip')].map((s) => s.textContent)).toEqual([
    `Email · Dec 9, 10:00 AMFrom ann@example.com · ${HOSTILE} · 1 attachment${HOSTILE}`,
    'Call · inbound · Dec 8, 10:00 AM0s · missedRecording restricted: text withheld.',
  ]);
  expect(frag.querySelector('.fu-ev').textContent).toBe(`Dec 9, 10:00 AM · ${HOSTILE} · snoozed`);

  const none = await boot({ held: 'bogus~x' });
  expect(none.leaf.report).not.toHaveBeenCalled();
  expect(none.calls.some((c) => /^\/api\/followups\/\d+$/.test(c.url))).toBe(false);

  const gone = await boot({ held: 'item-99' });
  expect(gone.toasts[0]).toMatchObject({ icon: 'error', title: 'That follow-up does not exist' });
});

test('the Details link opens the same view for its row', async () => {
  const t = await boot({ detail: { status: 'success', item: row({ id: 2 }), snippets: [], events: [] } });
  t.$('.fu-row[data-id="2"] [data-act="detail"]').click();
  await tick(t.window, 10);
  expect(t.calls.filter((c) => /^\/api\/followups\/\d+$/.test(c.url)).map((c) => c.url)).toEqual(['/api/followups/2']);
});

test('the bus: a followup write refetches while visible, only marks stale while hidden, and the page never emits', async () => {
  const { window, loads, calls } = await boot();
  window.__t.age(5000);
  window.YC.emit('followup:1', { state: 'done' }, 'test');
  await tick(window, 400);
  expect(loads()).toHaveLength(2);

  setHidden(window, true);
  window.__t.age(5000);
  window.YC.emit('followup:1', { state: 'done' }, 'test');
  await tick(window, 400);
  expect(loads()).toHaveLength(2);
  expect(window.__t.isStale()).toBe(true);
  setHidden(window, false);
  window.ycBecameVisible();
  await tick(window, 10);
  expect(loads()).toHaveLength(3);

  // another entity's message is not ours
  window.__t.age(5000);
  window.YC.emit('case:CASE0001', { case_stage: 'Closed' }, 'test');
  await tick(window, 400);
  expect(loads()).toHaveLength(3);
  expect(calls.every((c) => c.method === 'GET')).toBe(true);
});
