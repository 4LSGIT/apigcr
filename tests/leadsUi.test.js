/**
 * tests/leadsUi.test.js
 *
 * BOOTS public/leads.html for real, in jsdom, against a stub shell — with the
 * REAL public/js/yc-sync.js and public/scripts.js evaluated first
 * (tests/pipelineBoardUi.sync.test.js is the harness; its notes on eval scope
 * and on document.hidden apply here unchanged).
 *
 *   - a payload renders one row per entry: file links for the contact and
 *     the case, the badge, stage, appointments, the right buttons per row
 *   - everything a submitter typed is escaped
 *   - the chips, the channel select and the search box filter in the browser
 *     (no request); only the window select fetches
 *   - Not spam → POST /api/leads/reenter { execution_id }, then a reload; a
 *     lost race (already_reentered) reloads without an error toast
 *   - Move… → the board's advance endpoint with the chosen stage
 *   - a failed load clears the list (no stale rows under an error)
 *   - the bus: a case:* message refetches while visible, marks stale hidden
 *
 *   npx jest tests/leadsUi.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const bcPolyfill = require('./helpers/bcPolyfill');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/leads.html'), 'utf8');
const YCSYNC = fs.readFileSync(path.join(ROOT, 'public/js/yc-sync.js'), 'utf8');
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

function payload() {
  return {
    status: 'success', days: 30, firm_tz: 'America/Detroit', truncated: false,
    template: { id: 1, name: 'Intake' },
    setup: { intake_template: true, lead_workflows: true },
    stages: { 1: [
      { stage_key: 'lead', label: 'Lead', lane: 'main', terminal: false },
      { stage_key: 'consult_booked', label: 'Consult booked', lane: 'main', terminal: false },
      { stage_key: 'dead_lead', label: 'Dead lead', lane: 'offramp', terminal: true },
    ] },
    channels: [{ value: 'web_form', label: 'Web form' }, { value: 'phone', label: 'Phone <call>' }],
    counts: { all: 3, dropped: 1, needs_look: 0, open: 1, booked: 1, offramp: 0, converted: 0, closed: 0 },
    rows: [
      { key: 'case:WEB00001', at: '2026-11-30T15:00:00.000Z', name: 'Ann <b>Lee</b>', email: 'ann@x.test', phone: '3135550100',
        channel: 'web_form', channel_label: 'Web form', channel_detail: 'MDBL', message: 'Need help <script>alert(1)</script>', status: 'open', note: '',
        screening: { verdict: 'suspicious', flag: 'suspicious', category: 'client_inquiry', capped: false, reasons: 'odd "link"' },
        case: { case_id: 'WEB00001', display: 'WEB00001', case_stage: 'Open', case_status: 'Lead', case_type: 'Bankruptcy' },
        contact: { id: 11, name: 'Ann Lee' },
        stage: { key: 'lead', label: 'Lead', lane: 'main', terminal: false, template_id: 1, template_name: 'Intake', days: 1 },
        next_appt: null, last_appt: null, runs: [{ id: 101 }], reentry: null },
      { key: 'case:BOOK0001', at: '2026-11-28T15:00:00.000Z', name: 'Bob Booker', email: '', phone: '',
        channel: 'phone', channel_label: 'Phone <call>', channel_detail: '', message: '', status: 'booked', note: '', screening: null,
        case: { case_id: 'BOOK0001', display: '26-12345', case_stage: 'Open', case_status: 'Booked', case_type: 'Bankruptcy' },
        contact: { id: 12, name: 'Bob Booker' },
        stage: { key: 'consult_booked', label: 'Consult booked', lane: 'main', terminal: false, template_id: 1, template_name: 'Intake', days: 3 },
        next_appt: { type: 'ISS', date: '2026-12-03 14:30:00', status: 'Scheduled' },
        last_appt: { type: 'Call', date: '2026-11-20 09:05:00', status: 'No Show' }, runs: [], reentry: null },
      { key: 'run:102', at: '2026-11-27T15:00:00.000Z', name: 'Vendor Guy', email: 'v@spam.test', phone: '',
        channel: 'web_form', channel_label: 'Web form', channel_detail: 'LSG', message: 'Buy our SEO', status: 'dropped', note: '',
        screening: { verdict: 'yes', flag: null, category: 'vendor_pitch', capped: false, reasons: 'vendor pitch' },
        case: null, contact: null, stage: null, next_appt: null, last_appt: null, runs: [{ id: 102 }],
        reentry: { execution_id: 102, state: 'active', can: true } },
    ],
  };
}

async function boot({ leads = payload(), failLoad = false, reenterError = null, swal = null } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://app.4lsg.com/leads.html', runScripts: 'dangerously' });
  DOMS.push(dom);
  const { window } = dom;
  setHidden(window, false);

  const calls = [];
  const toasts = [];
  const state = { failLoad, reenterError };
  window.apiSend = async (url, method, params) => {
    calls.push({ url, method, params });
    let data;
    if (url === '/api/leads') {
      if (state.failLoad) { const e = new Error('boom'); e.status = 500; throw e; }
      data = leads;
    } else if (url === '/api/leads/reenter') {
      if (state.reenterError) { const e = new Error(state.reenterError.message); e.status = 409; e.body = state.reenterError; throw e; }
      data = { status: 'success', via: 'cta' };
    } else {
      data = { status: 'success', noop: false };
    }
    window.setTimeout(() => { try { window.YC && window.YC._sniff(method, url, data); } catch (_) { /* noop */ } }, 0);
    return data;
  };
  window.addFile = jest.fn();
  window.Swal = {
    mixin: () => ({ fire: (o) => { toasts.push(o); } }),
    fire: swal || (async () => ({ isConfirmed: true, value: '' })),
    showValidationMessage: () => {},
    close: () => {},
  };

  TEARDOWNS.push(bcPolyfill.install(window));
  window.eval(YCSYNC);
  window.eval(SCRIPTS + '\n;Object.assign(window, { E, escAttr, escText, fileLinkHtml });');
  window.document.body.innerHTML = HTML.slice(HTML.indexOf('<body>') + 6, HTML.lastIndexOf('<script>'));
  const script = HTML.slice(HTML.lastIndexOf('<script>') + 8, HTML.lastIndexOf('</script>'));
  const errors = [];
  window.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
  window.eval(script + '\n;Object.assign(window, { __t: { age: (ms) => { lastLoad -= ms; }, isStale: () => stale } });');
  await tick(window, 5);
  const $ = (sel) => window.document.querySelector(sel);
  const $$ = (sel) => [...window.document.querySelectorAll(sel)];
  const loads = () => calls.filter((c) => c.url === '/api/leads').length;
  return { window, calls, toasts, errors, state, $, $$, loads };
}

const fire = (window, el, type) => el.dispatchEvent(new window.Event(type, { bubbles: true }));

test('renders one row per person: links, badges, stage, appointments, and only the buttons that apply', async () => {
  const { $, $$, errors, calls } = await boot();
  expect(errors).toEqual([]);
  expect(calls[0]).toEqual({ url: '/api/leads', method: 'GET', params: { days: '30' } });
  const rows = $$('.ld-row');
  expect(rows.map((r) => r.dataset.key)).toEqual(['case:WEB00001', 'case:BOOK0001', 'run:102']);

  const [web, book, drop] = rows;
  const contact = web.querySelector('.ld-name a.yc-file-link');
  expect([contact.dataset.fileKind, contact.dataset.fileId]).toEqual(['client', '11']);
  const caseLink = web.querySelector('.ld-state a.yc-file-link');
  expect([caseLink.dataset.fileKind, caseLink.dataset.fileId, caseLink.textContent]).toEqual(['case', 'WEB00001', 'WEB00001']);
  expect(web.querySelector('.ld-state .ld-badge').textContent).toBe('New');
  expect(web.querySelector('.ld-b-flag').textContent).toBe('Screen: suspicious');
  expect(web.querySelector('.ld-why').textContent).toBe('AI screen: odd "link"');
  expect(web.querySelector('a[href^="tel:"]').textContent).toBe('(313) 555-0100');
  expect([...web.querySelectorAll('[data-act]')].map((b) => b.dataset.act)).toEqual(['move']);
  // typed text is text
  expect(web.querySelector('.ld-name').textContent).toBe('Ann <b>Lee</b>');
  expect(web.querySelector('.ld-msg').textContent).toBe('Need help <script>alert(1)</script>');
  expect(web.querySelector('.ld-msg script, .ld-name b')).toBeNull();

  expect(book.querySelector('.ld-state').textContent).toContain('Consult booked');
  expect(book.querySelector('.ld-state a.yc-file-link').textContent).toBe('26-12345');
  // firm-local naive strings, formatted from their own digits
  expect(book.querySelector('.ld-appt').textContent).toBe('ISS · Dec 3, 2:30 PMLast: Call · Nov 20, 9:05 AM (No Show)');
  expect(web.querySelector('.ld-appt').textContent).toBe('No appointment');

  expect(drop.classList.contains('ld-s-dropped')).toBe(true);
  expect(drop.querySelector('.ld-name a')).toBeNull();
  expect([...drop.querySelectorAll('[data-act]')].map((b) => b.dataset.act)).toEqual(['reenter']);
  expect($$('.ld-chip').map((c) => c.textContent)).toEqual(
    ['All3', 'Needs a look0', 'Dropped as spam1', 'New1', 'Booked1', 'Off-ramp0', 'Converted0', 'Closed0']);
  expect($('#ld-notes').textContent).toBe('');
});

test('chips, channel and search filter the loaded window without a request; the window select fetches', async () => {
  const { window, $, $$, loads } = await boot();
  const keys = () => $$('.ld-row').map((r) => r.dataset.key);
  const chip = $('.ld-chip input[value="dropped"]');
  chip.checked = true; fire(window, chip, 'change');
  expect(keys()).toEqual(['run:102']);
  expect($('.ld-chip input[value="dropped"]').checked).toBe(true);   // survives the re-render
  const all = $('.ld-chip input[value=""]'); all.checked = true; fire(window, all, 'change');

  // the choices are the server's, labels escaped
  expect([...$('#ld-channel').options].map((o) => [o.value, o.textContent])).toEqual([['', 'all'], ['web_form', 'Web form'], ['phone', 'Phone <call>']]);
  $('#ld-channel').value = 'phone'; fire(window, $('#ld-channel'), 'change');
  expect(keys()).toEqual(['case:BOOK0001']);
  expect($('#ld-channel').value).toBe('phone');                      // survives the re-render
  expect($('.ld-row .ld-what .ld-badge').textContent).toBe('Phone <call>');
  $('#ld-channel').value = ''; fire(window, $('#ld-channel'), 'change');

  $('#ld-q').value = 'seo'; fire(window, $('#ld-q'), 'input');
  expect(keys()).toEqual(['run:102']);
  $('#ld-q').value = '555-01'; fire(window, $('#ld-q'), 'input');
  expect(keys()).toEqual(['case:WEB00001']);
  $('#ld-q').value = 'nobody at all'; fire(window, $('#ld-q'), 'input');
  expect($('#ld-list').textContent).toBe('Nothing matches these filters.');
  expect(loads()).toBe(1);

  $('#ld-days').value = '7'; fire(window, $('#ld-days'), 'change');
  await tick(window, 5);
  expect(loads()).toBe(2);
});

test('a long message or a long screen reason gets a "more" link that opens the row and survives a re-render', async () => {
  const p = payload();
  p.rows[2].screening.reasons = 'x'.repeat(200);
  p.rows[0].message = 'line\n'.repeat(6);
  const { window, $, $$ } = await boot({ leads: p });
  expect($$('.ld-more').map((a) => [a.tagName, a.closest('.ld-row').dataset.key, a.textContent]))
    .toEqual([['A', 'case:WEB00001', 'more'], ['A', 'run:102', 'more']]);
  expect($('.ld-row[data-key="run:102"] .ld-why').className).toBe('ld-why ld-clamp');
  $('.ld-row[data-key="run:102"] .ld-more').click();
  expect($('.ld-row[data-key="run:102"] .ld-why').className).toBe('ld-why ld-clamp open');
  expect($('.ld-row[data-key="run:102"] .ld-more').textContent).toBe('less');
  expect($('.ld-row[data-key="case:WEB00001"] .ld-msg').className).toBe('ld-msg');   // the other row stays shut
  $('#ld-q').value = 'seo'; fire(window, $('#ld-q'), 'input');     // a re-render keeps it open
  expect($('.ld-row[data-key="run:102"] .ld-msg').className).toBe('ld-msg open');
});

test('Not spam posts the run id and reloads; losing the race to the emailed button reloads quietly', async () => {
  const a = await boot();
  a.$('[data-act="reenter"]').click();
  await tick(a.window, 10);
  expect(a.calls.find((c) => c.url === '/api/leads/reenter')).toEqual({ url: '/api/leads/reenter', method: 'POST', params: { execution_id: 102 } });
  expect(a.loads()).toBe(2);
  expect(a.toasts.map((t) => t.icon)).toEqual(['success']);

  const b = await boot({ reenterError: { status: 'error', message: 'That submission was already re-entered', code: 'already_reentered' } });
  b.$('[data-act="reenter"]').click();
  await tick(b.window, 10);
  expect(b.toasts.map((t) => t.icon)).toEqual(['info']);
  expect(b.loads()).toBe(2);

  const c = await boot({ reenterError: { status: 'error', message: 'The re-entry link for that submission was disabled', code: 'link_disabled' } });
  c.$('[data-act="reenter"]').click();
  await tick(c.window, 10);
  expect(c.toasts[0]).toMatchObject({ icon: 'error', text: 'The re-entry link for that submission was disabled' });
  expect(c.loads()).toBe(1);

  const d = await boot({ swal: async () => ({ isConfirmed: false }) });
  d.$('[data-act="reenter"]').click();
  await tick(d.window, 10);
  expect(d.calls.some((x) => x.url === '/api/leads/reenter')).toBe(false);
});

test('Move… offers the case\'s pipeline stages and advances through the board\'s endpoint', async () => {
  let shown = null;
  const { window, $, calls, loads } = await boot({ swal: async (o) => { shown = o; return { isConfirmed: true, value: { stage: 'consult_booked', note: 'called' } }; } });
  $('.ld-row[data-key="case:WEB00001"] [data-act="move"]').click();
  await tick(window, 10);
  const frag = new window.DOMParser().parseFromString(shown.html, 'text/html');
  const opts = [...frag.querySelectorAll('#ldMvStage option')].map((o) => [o.value, o.disabled, o.parentElement.tagName]);
  expect(opts).toEqual([['', false, 'SELECT'], ['lead', true, 'SELECT'], ['consult_booked', false, 'SELECT'], ['dead_lead', false, 'OPTGROUP']]);
  expect(calls.find((c) => /advance$/.test(c.url))).toEqual(
    { url: '/api/cases/WEB00001/pipeline/advance', method: 'POST', params: { stage: 'consult_booked', note: 'called' } });
  expect(loads()).toBe(2);
});

test('a failed load shows the error and no rows; setup gaps are named', async () => {
  const bad = await boot({ failLoad: true });
  expect(bad.$('#ld-msg').textContent).toBe('Error loading leads: boom');
  expect(bad.$$('.ld-row')).toHaveLength(0);

  // a good list, then a failing refresh: the old rows must not stay up
  const flip = await boot();
  expect(flip.$$('.ld-row')).toHaveLength(3);
  flip.state.failLoad = true;
  flip.$('.ld-top button').click();
  await tick(flip.window, 10);
  expect(flip.$('#ld-list').style.display).toBe('none');
  expect(flip.$('#ld-chips').textContent).toBe('');

  const p = payload(); p.rows = []; p.counts = { all: 0 }; p.setup = { intake_template: false, lead_workflows: false }; p.truncated = true;
  const empty = await boot({ leads: p });
  expect(empty.$$('.ld-note')).toHaveLength(3);
  expect(empty.$('#ld-notes').textContent).toMatch(/Notifications & routing → Lead workflows/);
  expect(empty.$('#ld-list').textContent).toBe('Nobody in this window.');
});

test('the bus: a case write refetches while visible, only marks stale while hidden, and never emits', async () => {
  const { window, loads, calls } = await boot();
  window.__t.age(5000);                       // past the echo guard
  window.YC.emit('case:WEB00001', { case_stage: 'Filed' }, 'test');
  await tick(window, 400);
  expect(loads()).toBe(2);

  setHidden(window, true);
  window.__t.age(5000);
  window.YC.emit('case:WEB00001', { case_stage: 'Filed' }, 'test');
  await tick(window, 400);
  expect(loads()).toBe(2);
  expect(window.__t.isStale()).toBe(true);
  setHidden(window, false);
  window.ycBecameVisible();
  await tick(window, 10);
  expect(loads()).toBe(3);
  expect(calls.every((c) => c.method === 'GET')).toBe(true);
});
