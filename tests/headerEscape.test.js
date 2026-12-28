/**
 * tests/headerEscape.test.js
 *
 * A stored value that a person outside the firm can set is TEXT on the staff
 * pages. tests/apptRowEscape.test.js pins the appointment tables; this file
 * pins the rest of what that sweep found:
 *
 *   - public/case.html: the header (client name, phone, case id, case number,
 *     case type) on a full paint, after a type or subtype change made in the
 *     page, after a field arrives on the sync bus, and after the firm's case
 *     types change; the "Couldn't add <name> to case" toast;
 *   - public/contact.html: the header (first and last name, an organisation's
 *     name, phone) on a full paint and after a field arrives on the bus;
 *   - public/index.html: the id cell of the Appts tab;
 *   - public/scripts.js: the client list of the new-appointment dialog;
 *   - POST /api/book/:slug: an email holding < > " white space or a control
 *     character is refused as invalid_email.
 *
 * How: the two pages are BOOTED in jsdom the way tests/apptRowEscape.test.js
 * boots them (the shipped scripts.js and the page's own inline blocks in one
 * eval, a stub shell on window; see that file's header for `window.P`).
 * A control is driven by dispatching on it: the type selects by a change
 * event, the toast by a click on the dialog's own button, the id link by a
 * click. For every site an ordinary value is shown as it always was.
 *
 * Two things jsdom cannot show, pinned otherwise:
 *   - the toast: SweetAlert2 is a CDN script, not in node_modules. The test
 *     pins that the name is handed over as `titleText` (SweetAlert2 writes it
 *     as text) and never as `title` (which it reads as HTML);
 *   - the dialog's option TEXT: escAttr escapes & and <, which is all a text
 *     node needs, so the page renders the same with either helper. The use of
 *     escText there is pinned on source; the option's VALUE is pinned on the
 *     rendered control.
 *
 * Run:  npx jest tests/headerEscape.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'header-escape-test-secret';

const fs   = require('fs');
const path = require('path');
const express = require('express');
const { DateTime } = require('luxon');
const { JSDOM } = require('jsdom');
const bcPolyfill = require('./helpers/bcPolyfill');

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn(async () => ({})) }));
jest.mock('../services/apptService', () => ({
  createAppt: jest.fn(async () => ({ appt_id: 9001 })),
  insertApptLog: jest.fn(async () => ({})),
}));
jest.mock('../services/intakeService', () => ({
  findIntakeCase: jest.fn(async () => null),
  intakeCase: jest.fn(async () => ({ outcome: 'created', case_id: 'NEWCASE1', case_relate_id: 5 })),
}));
jest.mock('../services/contactService', () => ({
  ...jest.requireActual('../services/contactService'),
  createContact: jest.fn(async () => ({ contact_id: 501 })),
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const ROOT    = path.join(__dirname, '..');
const read    = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const CASE_HTML    = read('public/case.html');
const CONTACT_HTML = read('public/contact.html');
const INDEX   = read('public/index.html');
const YCSYNC  = read('public/js/yc-sync.js');
const SCRIPTS = read('public/scripts.js');

const DOMS = [];
const TEARDOWNS = [];
afterEach(() => {
  TEARDOWNS.splice(0).forEach(fn => fn());
  bcPolyfill.reset();
  DOMS.splice(0).forEach(d => { try { d.window.close(); } catch (_) { /* noop */ } });
});

const tick = (w, ms) => new Promise(r => w.setTimeout(r, ms));

// The two shapes the bug report names, in one value.
const MARKUP = '<img src=x onerror="window.__pwn=1">"><script>window.__pwn=1</script>&amp;';
const BREAKOUT = '1);window.__pwn=2;(';

const CASE_ID = 'AAAAAAAA';
const CLIENT_ID = '1001';

/**
 * Boot one of the two pages in jsdom against a stub shell.
 *   o.caseRow / o.client / o.contact — values laid over the ordinary payloads
 *   o.caseTypes — the firm's case-type map
 *   o.fail(url, method) — true makes that request throw
 */
async function boot(page, o = {}) {
  const isCase = page === 'case';
  const HTML = isCase ? CASE_HTML : CONTACT_HTML;
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: isCase ? `https://app.4lsg.com/case.html?caseID=${CASE_ID}`
                : `https://app.4lsg.com/contact.html?clientID=${CLIENT_ID}`,
    runScripts: 'dangerously',
  });
  DOMS.push(dom);
  const { window } = dom;
  Object.defineProperty(window.document, 'hidden', { configurable: true, get: () => false });

  const casePayload = {
    case: { case_id: CASE_ID, case_stage: 'Open', case_status: 'New', case_rec: 'N/A',
            case_source: 'Referral', case_notes: '', case_alerts: '', case_caption: '',
            case_type: 'Bankruptcy', case_subtype: 'Ch. 7', case_number: '', case_number_full: '25-41234-mar',
            ...(o.caseRow || {}) },
    clients: [{ contact_id: 1001, contact_name: 'Ann Applebaum', contact_phone: '2485550001',
                relate_type: 'Primary', ...(o.client || {}) }],
    appts: [], log: [],
  };
  const contactPayload = {
    contact: { contact_id: 1001, contact_fname: 'Ann', contact_lname: 'Applebaum',
               contact_phone: '2485550001', contact_email: 'ann@example.com', ...(o.contact || {}) },
    phones: [{ id: 1, phone: '2485550001', is_primary: 1 }],
    emails: [], addresses: [], cases: [], appts: [], log: [],
  };

  const apiSend = async (url, method, params) => {
    if (o.fail && o.fail(url, method)) throw new Error('refused by the test');
    let data;
    if (url === `/api/cases/${CASE_ID}/pipeline`) {
      data = { template: { id: 1, name: 'Intake', role: 'intake' },
               stages: [{ stage_key: 'consult', internal_label: 'Consult', client_label: 'Booked' }],
               history: [], current: null };
    } else if (/^\/api\/cases\/[^/]+$/.test(url) && method === 'GET') {
      data = params && params.include === 'appts' ? { appts: [] } : casePayload;
    } else if (/^\/api\/contacts\/\d+$/.test(url) && method === 'GET') {
      data = contactPayload;
    } else if (url === '/api/log') {
      data = { entries: [], total: 0 };
    } else if (url === '/api/events') {
      data = { data: [] };
    } else if (url === '/api/contact-relations') {
      data = { relations: [] };
    } else {
      data = { status: 'success' };
    }
    return data;
  };

  const toasts = [];          // every config handed to Toast.fire
  const dialogs = [];         // every config handed to Swal.fire
  window.P = window;
  window.apiSend  = apiSend;
  window.firmData = { users: [], phoneLines: [], emailFrom: [],
                      settings: { case_types: o.caseTypes || { Bankruptcy: ['Ch. 7', 'Ch. 13'] },
                                  lead_sources: ['Referral', 'Google'] },
                      currentUser: { user: 6 }, firmTimezone: 'America/Detroit' };
  window.limit    = 100;
  window.addFile  = () => {};
  window.Swal = {
    mixin: () => ({ fire: (cfg) => { toasts.push(cfg); } }),
    // A dialog with markup of its own is put on the page and opened, as
    // SweetAlert2 does; it never resolves (nobody confirms it here).
    fire: (cfg) => {
      dialogs.push(cfg);
      if (cfg && cfg.html && cfg.didOpen) {
        const pop = window.document.createElement('div');
        pop.className = 'swal2-popup';
        pop.innerHTML = cfg.html;
        window.document.body.appendChild(pop);
        cfg.didOpen();
        return new Promise(() => {});
      }
      return Promise.resolve({ isConfirmed: false });
    },
    close: () => {}, showLoading: () => {}, update: () => {},
    showValidationMessage: () => {}, resetValidationMessage: () => {},
    getConfirmButton: () => null, isLoading: () => false,
    stopTimer: () => {}, resumeTimer: () => {},
  };

  TEARDOWNS.push(bcPolyfill.install(window));
  window.eval(YCSYNC);

  const noComments = HTML.replace(/<!--[\s\S]*?-->/g, '');
  window.document.body.innerHTML = noComments.replace(/<script[\s\S]*?<\/script>/g, '');
  const inline = [...noComments.matchAll(
    /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  // The same fences as the two sync harnesses: another block means this boot is stale.
  expect(inline.length).toBe(isCase ? 7 : 2);

  const errors = [];
  window.addEventListener('error', e => errors.push(String(e.error || e.message)));
  window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)));

  window.eval([SCRIPTS, ...inline].join('\n;\n'));
  await tick(window, 60);

  const el = (id) => window.document.getElementById(id);
  return { window, el, toasts, dialogs, errors };
}

/** The element shows `want` as text and holds no element of its own. */
function expectText(node, want) {
  expect([node.id, node.textContent]).toEqual([node.id, want]);
  expect([node.id, node.children.length]).toEqual([node.id, 0]);
}
/** Nothing on the page was made of a hostile value, and nothing ran. */
function expectInert(window, errors) {
  expect(window.document.querySelectorAll('img, script[src], body script').length).toBe(0);
  expect(window.__pwn).toBeUndefined();
  expect(errors).toEqual([]);
}
const change = (w, node) => node.dispatchEvent(new w.Event('change', { bubbles: true }));
const click  = (w, node) => node.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));

// ── case.html ──────────────────────────────────────────────────────────────
describe('case.html — the header writes stored values as text', () => {
  test('an ordinary case paints the header it always did', async () => {
    const { el, errors } = await boot('case');
    expect(['clientName', 'phone', 'leadID', 'case', 'type'].map(id => el(id).innerHTML))
      .toEqual(['Ann Applebaum', '248-555-0001', CASE_ID, '25-41234-mar', 'Bankruptcy: Ch. 7']);
    expect(errors).toEqual([]);
  });

  test('the fallbacks are unchanged: no primary client, no docket, no type', async () => {
    const { el } = await boot('case', {
      client: { relate_type: 'Other' },
      caseRow: { case_number_full: '', case_number: '', case_type: '', case_subtype: '' } });
    expect(['clientName', 'phone', 'case', 'type'].map(id => el(id).innerHTML))
      .toEqual(['', '', 'Not Filed', 'N/A']);
  });

  test('a name with an ampersand and an apostrophe reads as it is stored', async () => {
    const { el } = await boot('case', { client: { contact_name: "Tom & Ann O'Neil" } });
    expect(el('clientName').textContent).toBe("Tom & Ann O'Neil");
    expect(el('clientName').innerHTML).toBe("Tom &amp; Ann O'Neil");
  });

  test('every header value is markup: each span shows the raw value, and no element is made of it', async () => {
    const { window, el, errors } = await boot('case', {
      client: { contact_name: MARKUP, contact_phone: MARKUP },
      caseRow: { case_id: MARKUP, case_number_full: MARKUP, case_type: MARKUP, case_subtype: MARKUP },
    });
    expectText(el('clientName'), MARKUP);
    expectText(el('phone'), MARKUP);
    expectText(el('leadID'), MARKUP);
    expectText(el('case'), MARKUP);
    expectText(el('type'), `${MARKUP}: ${MARKUP}`);
    expectInert(window, errors);
  });

  test('the short docket is text too, when there is no full one', async () => {
    const { window, el, errors } = await boot('case', { caseRow: { case_number_full: '', case_number: MARKUP } });
    expectText(el('case'), MARKUP);
    expectInert(window, errors);
  });

  test('choosing a case type in the page: the header shows the type as text', async () => {
    const { window, el, errors } = await boot('case', { caseTypes: { Bankruptcy: ['Ch. 7'], [MARKUP]: [] } });
    expect(el('type').innerHTML).toBe('Bankruptcy: Ch. 7');
    const sel = el('caseTypeSelect');
    sel.value = MARKUP;
    expect(sel.value).toBe(MARKUP);               // the option exists
    change(window, sel);
    await tick(window, 30);
    expectText(el('type'), MARKUP);
    expectInert(window, errors);
  });

  test('choosing a subtype in the page: the header shows it as text', async () => {
    const { window, el, errors } = await boot('case', { caseTypes: { Bankruptcy: ['Ch. 7', MARKUP] } });
    const sel = el('caseSubtypeSelect');
    sel.value = MARKUP;
    expect(sel.value).toBe(MARKUP);
    change(window, sel);
    await tick(window, 30);
    expectText(el('type'), `Bankruptcy: ${MARKUP}`);
    expectInert(window, errors);
  });

  test('an ordinary type and subtype change paint as before', async () => {
    const { window, el } = await boot('case', { caseTypes: { Bankruptcy: ['Ch. 7', 'Ch. 13'], Tax: [] } });
    const sub = el('caseSubtypeSelect');
    sub.value = 'Ch. 13'; change(window, sub);
    await tick(window, 30);
    expect(el('type').innerHTML).toBe('Bankruptcy: Ch. 13');
    const sel = el('caseTypeSelect');
    sel.value = 'Tax'; change(window, sel);
    await tick(window, 30);
    expect(el('type').innerHTML).toBe('Tax');
  });

  test('a docket arriving on the sync bus is text', async () => {
    const { window, el, errors } = await boot('case');
    window.YC.emit(`case:${CASE_ID}`, { case_number_full: { from: '25-41234-mar', to: MARKUP } }, 'test');
    await tick(window, 100);
    expectText(el('case'), MARKUP);
    expectInert(window, errors);
    window.YC.emit(`case:${CASE_ID}`, { case_number_full: { from: MARKUP, to: '26-1-x' } }, 'test');
    await tick(window, 100);
    expect(el('case').innerHTML).toBe('26-1-x');
  });

  test('a case type arriving on the sync bus is text', async () => {
    const { window, el, errors } = await boot('case');
    window.YC.emit(`case:${CASE_ID}`, { case_type: { from: 'Bankruptcy', to: MARKUP } }, 'test');
    await tick(window, 100);
    expectText(el('type'), `${MARKUP}: Ch. 7`);
    expectInert(window, errors);
    window.YC.emit(`case:${CASE_ID}`, { case_type: { from: MARKUP, to: 'Tax' } }, 'test');
    await tick(window, 100);
    expect(el('type').innerHTML).toBe('Tax: Ch. 7');
  });

  test('the firm changes its case types: the header is repainted as text', async () => {
    const { window, el, errors } = await boot('case');
    window.entityData.case.case_type = MARKUP;     // what the case holds by then
    window.YC.emit('setting:fe-case_types', { value: JSON.stringify({ Bankruptcy: ['Ch. 7'], Tax: [] }) }, 'test');
    await tick(window, 100);
    expectText(el('type'), `${MARKUP}: Ch. 7`);
    expectInert(window, errors);
    window.entityData.case.case_type = 'Tax';
    window.YC.emit('setting:fe-case_types', { value: JSON.stringify({ Tax: ['Ch. 7'] }) }, 'test');
    await tick(window, 100);
    expect(el('type').innerHTML).toBe('Tax: Ch. 7');
  });
});

describe('case.html — "Add Person to Case": a failed attach names the contact as text', () => {
  /** Open the dialog, press "Or create new contact", and answer the new-contact dialog with `data`. */
  async function failedAttach(data) {
    const b = await boot('case', { fail: (url, method) => method === 'POST' && url === `/api/cases/${CASE_ID}/contacts` });
    const { window, el } = b;
    let answer = null;
    window.ContactPicker = () => ({ destroy() {}, focus() {} });
    window.newContact = (_prefill, cb) => { answer = cb; };
    window.addCaseClient();
    el('acc-relate').value = 'Other';
    click(window, el('acc-create-new'));
    expect(typeof answer).toBe('function');
    b.toasts.length = 0;
    await answer(data);
    return b;
  }

  test.each([
    ['a contact that existed', 'existing', (n) => `Couldn't add ${n} to case`],
    ['a contact just created', 'created',  (n) => `Created ${n}, but failed to add to case`],
  ])('%s: the name goes to SweetAlert2 as titleText, never as title', async (_n, action, line) => {
    const { toasts, errors } = await failedAttach({ status: 'success', id: 7, name: MARKUP, action });
    expect(toasts.length).toBe(1);
    expect(toasts[0]).toEqual({ icon: 'error', titleText: line(MARKUP), text: 'refused by the test' });
    expect(Object.keys(toasts[0])).not.toContain('title');
    expect(errors).toEqual([]);
  });

  test('an ordinary name, and no name at all, read as before', async () => {
    const a = await failedAttach({ status: 'success', id: 7, name: 'Ann Applebaum', action: 'existing' });
    expect(a.toasts[0].titleText).toBe("Couldn't add Ann Applebaum to case");
    const b = await failedAttach({ status: 'success', id: 7, action: 'created' });
    expect(b.toasts[0].titleText).toBe('Created contact, but failed to add to case');
  });
});

// ── contact.html ───────────────────────────────────────────────────────────
describe('contact.html — the header writes stored values as text', () => {
  test('an ordinary person paints the header it always did', async () => {
    const { el, errors } = await boot('contact');
    expect(['fname', 'lname', 'phone'].map(id => el(id).innerHTML)).toEqual(['Ann', 'Applebaum', '248-555-0001']);
    expect(errors).toEqual([]);
  });

  test('an ordinary organisation: its name in the first span, the second empty', async () => {
    const { el } = await boot('contact', { contact: {
      contact_kind: 'org', contact_fname: '', contact_lname: '', contact_name: 'Acme & Sons LLC', contact_phone: '' } });
    expect(['fname', 'lname', 'phone'].map(id => el(id).innerHTML)).toEqual(['Acme &amp; Sons LLC', '', '']);
    expect(el('fname').textContent).toBe('Acme & Sons LLC');
  });

  test('a person whose name and phone are markup: each span shows the raw value', async () => {
    const { window, el, errors } = await boot('contact', { contact: {
      contact_fname: MARKUP, contact_lname: MARKUP, contact_phone: MARKUP } });
    expectText(el('fname'), MARKUP);
    expectText(el('lname'), MARKUP);
    expectText(el('phone'), MARKUP);
    expectInert(window, errors);
  });

  test.each([
    ['contact_name', { contact_name: MARKUP, contact_org_name: 'Acme' }],
    ['contact_org_name, when contact_name is empty', { contact_name: '', contact_org_name: MARKUP }],
  ])('an organisation whose %s is markup: the span shows the raw value', async (_n, names) => {
    const { window, el, errors } = await boot('contact', { contact: {
      contact_kind: 'org', contact_fname: '', contact_lname: '', ...names } });
    expectText(el('fname'), MARKUP);
    expectText(el('lname'), '');
    expectInert(window, errors);
  });

  test.each([
    ['contact_fname', 'fname', 'Ann', 'Anne'],
    ['contact_lname', 'lname', 'Applebaum', 'Baum'],
    ['contact_phone', 'phone', '2485550001', '3135550002'],
  ])('%s arriving on the sync bus is text, and an ordinary value paints as before', async (key, id, from, plain) => {
    const { window, el, errors } = await boot('contact');
    window.YC.emit(`contact:${CLIENT_ID}`, { [key]: { from, to: MARKUP } }, 'test');
    await tick(window, 100);
    expectText(el(id), MARKUP);
    expectInert(window, errors);
    window.YC.emit(`contact:${CLIENT_ID}`, { [key]: { from: MARKUP, to: plain } }, 'test');
    await tick(window, 100);
    expect(el(id).innerHTML).toBe(key === 'contact_phone' ? '313-555-0002' : plain);
  });
});

// ── index.html: the Appts tab's id cell ────────────────────────────────────
describe('index.html — the id cell of the Appts tab', () => {
  // The column model and the shell's own escText, lifted from the page.
  function constSrc(src, name) {
    const m = new RegExp(`const\\s+${name}\\s*=\\s*`).exec(src);
    if (!m) throw new Error(`const ${name} not found`);
    const open = m.index + m[0].length;
    let depth = 0;
    for (let j = open; j < src.length; j++) {
      if (src[j] === '[') depth++;
      else if (src[j] === ']' && --depth === 0) return src.slice(m.index, j + 1) + ';';
    }
    throw new Error(`const ${name}: unbalanced`);
  }
  function idCell(id) {
    const dom = new JSDOM('<!DOCTYPE html><html><body><table><tr><td id="cell"></td></tr></table></body></html>',
      { url: 'https://app.4lsg.com/', runScripts: 'dangerously' });
    DOMS.push(dom);
    const { window } = dom;
    const m = /function escText\(s\) \{[\s\S]*?\n {6}\}/.exec(INDEX);
    expect(m).not.toBeNull();
    window.calls = [];
    window.showAppt = (...a) => { window.calls.push(a); };
    window.eval(`${m[0]}\n${constSrc(INDEX, 'APPTS_COLUMNS')}\nwindow.__col = APPTS_COLUMNS.find(c => c.key === 'id');`);
    const td = window.document.getElementById('cell');
    td.innerHTML = window.__col.render({ id });
    return { window, td };
  }

  test('an ordinary id renders the link it always did, and opens that appointment', () => {
    const { window, td } = idCell(4321);
    expect(td.innerHTML).toBe('<a href="#" onclick="showAppt(4321)">4321</a>');
    click(window, td.querySelector('a'));
    expect(window.calls).toEqual([[4321]]);
  });

  test.each([['markup', MARKUP], ['a call breakout', BREAKOUT]])('an id that is %s: one link holding the raw value, and the handler gets a number', (_n, v) => {
    const { window, td } = idCell(v);
    expect(td.children.length).toBe(1);
    const a = td.firstElementChild;
    expect([a.tagName, a.children.length, a.textContent, td.textContent]).toEqual(['A', 0, v, v]);
    click(window, a);
    expect(window.calls).toEqual([[NaN]]);
    expect(window.__pwn).toBeUndefined();
  });
});

// ── scripts.js: the new-appointment dialog's client list ───────────────────
describe('scripts.js — the client list of the new-appointment dialog', () => {
  function openWith(contactList) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://app.4lsg.com/index.html', runScripts: 'dangerously' });
    DOMS.push(dom);
    const { window } = dom;
    window.apiSend = async (url) => {
      if (url === '/api/brands') return { status: 'success', brands: [] };
      if (url.startsWith('/api/calendar-types/options')) {
        return { status: 'success', data: [{ option_id: 2, type_key: 'ss', label: 'Strategy Session', type_label: 'Strategy Session', length: 15, kind: 'meeting' }] };
      }
      if (url === '/api/availability') return { slots: {} };
      return { status: 'success' };
    };
    window.firmData = { users: [{ user: 1, user_name: 'Stuart', does_appts: 1 }], settings: {}, currentUser: { user: 1 }, firmTimezone: 'America/Detroit' };
    window.Swal = {
      mixin: () => ({ fire: () => {} }),
      isLoading: () => false, showValidationMessage: () => {}, resetValidationMessage: () => {}, close: () => {},
      fire: (cfg) => {
        window.document.body.innerHTML = `<div class="swal2-popup">${cfg.html || ''}</div>`;
        if (cfg.didOpen) cfg.didOpen();
        return new Promise(() => {});
      },
    };
    window.eval(SCRIPTS);
    window.ContactPicker = () => ({ destroy() {}, focus() {} });
    window.CasePicker    = () => ({ destroy() {}, focus() {} });
    window.newApptDialog({ contactList, caseFixed: { id: 'AAAAAAAA', label: '25-1' } });
    const sel = window.document.getElementById('naContactSel');
    expect(sel).not.toBeNull();
    return { window, sel };
  }
  const HOSTILE_ID = '7"><img src=x onerror="window.__pwn=1">';

  test('an ordinary list renders the options it always did', () => {
    const { sel } = openWith([
      { contact_id: 1001, contact_name: 'Ann Applebaum', relate_type: 'Primary' },
      { contact_id: 1002, contact_name: "Tom & Ann O'Neil" },
    ]);
    expect([...sel.options].map(o => [o.value, o.textContent])).toEqual([
      ['1001', '1001 - Ann Applebaum (Primary)'],
      ['1002', "1002 - Tom & Ann O'Neil"],
    ]);
    expect(sel.value).toBe('1001');                          // the Primary is preselected
  });

  test('a client whose id, name and relation are markup: one option, the raw values as its value and its text', () => {
    const { window, sel } = openWith([
      { contact_id: HOSTILE_ID, contact_name: MARKUP, relate_type: MARKUP },
      { contact_id: 1002, contact_name: MARKUP },
    ]);
    expect([...sel.options].map(o => [o.value, o.textContent])).toEqual([
      ['', 'Select a client'],
      [HOSTILE_ID, `${HOSTILE_ID} - ${MARKUP} (${MARKUP})`],
      ['1002', `1002 - ${MARKUP}`],
    ]);
    expect(sel.querySelectorAll('*').length).toBe(3);        // the three options and nothing else
    expect(window.document.querySelectorAll('img, body script').length).toBe(0);
    expect(window.__pwn).toBeUndefined();
  });

  test('on source: the option text is written with escText, the value with escAttr', () => {
    expect(SCRIPTS).toContain("? `${escText(c.contact_id)} - ${escText(c.contact_name || '')} (${escText(rel)})`");
    expect(SCRIPTS).toContain(": `${escText(c.contact_id)} - ${escText(c.contact_name || '')}`;");
    expect(SCRIPTS).toContain('sel += `<option value="${escAttr(c.contact_id)}"');
  });
});

// ── POST /api/book/:slug ───────────────────────────────────────────────────
describe('POST /api/book/:slug — an email holding markup, a quote, white space or a control character is refused', () => {
  const { getSlots } = require('../services/availabilityService');
  const apptService = require('../services/apptService');
  const contactService = require('../services/contactService');
  const FIRM_TZ = require('../lib/firmTime').firmTz();
  const booking = require('../routes/booking');
  const { signTs } = booking._test;
  const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

  const VIEW = { id: 7, slug: 'consult', active: 1, source_tag: null, provider_mode: 'fixed_one',
    provider_ids: '[1]', appt_type: 'Free Consult', type_key: 'iss', appt_length: 15,
    platform: 'telephone', granularity_min: 15, horizon_days: 30, min_notice_min: 0, buffer_min: 0,
    page_windows: null, collect_note: 1, confirm_template: null, confirm_sms: 0, confirm_email: 0,
    thankyou_html: '<p>Booked.</p>', redirect_url: null, brand_id: null, create_case_type: null };
  const WHEN = DateTime.now().setZone(FIRM_TZ).plus({ days: 1 }).toFormat('yyyy-MM-dd') + ' 10:00';

  /** A pool that knows the view and the lock; every other read finds nothing. `log` is what was asked, in order. */
  function makeDb() {
    const log = [];
    const conn = {
      query: async (sql) => {
        const f = flat(sql);
        if (/GET_LOCK/.test(f)) { log.push('GET_LOCK'); return [[{ lockAcquired: 1 }]]; }
        if (/RELEASE_LOCK/.test(f)) { log.push('RELEASE_LOCK'); return [[{ released: 1 }]]; }
        log.push('conn:' + f.slice(0, 40)); return [[]];
      },
      release: () => {}, destroy: () => {},
    };
    return {
      log,
      query: async (sql) => {
        const f = flat(sql);
        if (/^SELECT \* FROM booking_views WHERE slug = \? AND active = 1/i.test(f)) { log.push('view'); return [[{ ...VIEW }]]; }
        log.push('read'); return [[]];
      },
      getConnection: async () => conn,
    };
  }

  let server, base, db;
  let ipN = 0;
  async function post(extra) {
    const ts = Date.now() - 5000;
    const body = { start: WHEN, website: '', ts, sig: signTs(ts),
      first: 'Ann', last: 'Applebaum', phone: '248-555-0142', ...extra };
    const r = await fetch(`${base}/api/book/consult`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.9.0.${++ipN}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(booking);
    server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
  });
  afterAll((done) => { server.closeAllConnections(); server.close(done); });
  beforeEach(() => {
    jest.clearAllMocks();
    db = makeDb();
    getSlots.mockImplementation(async (_db, { providerIds }) => Object.fromEntries(providerIds.map((p) => [p, [WHEN]])));
    apptService.createAppt.mockImplementation(async () => ({ appt_id: 9001 }));
    contactService.createContact.mockImplementation(async () => ({ contact_id: 501 }));
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { console.error.mockRestore(); });

  test.each([
    ['an ordinary address', 'ann@example.com', 'ann@example.com'],
    ['an address with a plus tag and an apostrophe', "o'neil+court@example.co.uk", "o'neil+court@example.co.uk"],
    ['an address with spaces around it and capitals: trimmed and lowered, as before', '  Ann@Example.COM ', 'ann@example.com'],
  ])('the control, %s: books, and the contact is made with it', async (_n, email, stored) => {
    const r = await post({ email });
    expect([r.status, r.body.success]).toEqual([200, true]);
    expect(contactService.createContact).toHaveBeenCalledTimes(1);
    expect(contactService.createContact.mock.calls[0][1]).toMatchObject({ fname: 'Ann', email: stored });
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
  });

  test('the control: no email at all still books', async () => {
    const r = await post({});
    expect([r.status, r.body.success]).toEqual([200, true]);
    expect(contactService.createContact).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['<', 'ann<b@example.com'],
    ['>', 'ann>@example.com'],
    ['a whole element', '<img src=x onerror=alert(1)>@example.com'],
    ['a double quote', 'ann"@example.com'],
    ['a quote closing an attribute', '"><script>alert(1)</script>@x.co'],
    ['a space inside', 'ann applebaum@example.com'],
    ['a tab inside', 'ann\tb@example.com'],
    ['a line break inside', 'ann@example.com\r\nbcc:x@example.com'],
    ['a NUL', 'ann\u0000@example.com'],
    ['an escape character', 'ann\u001b@example.com'],
    ['a DEL', 'ann\u007f@example.com'],
  ])('%s: 400 invalid_email, nothing read past the view, no contact and no appointment', async (_n, email) => {
    const r = await post({ email });
    expect([r.status, r.body]).toEqual([400, { status: 'error', code: 'invalid_email' }]);
    expect(contactService.createContact).not.toHaveBeenCalled();
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(db.log).toEqual(['view']);
  });
});

// The new-appointment dialog's case list: a case number is free text a person
// typed, so the option's label is text and its value an attribute. Pinned on
// source (the dialog is not booted here; escAttr and escText render alike in jsdom).
describe('new-appointment dialog: the case option', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'scripts.js'), 'utf8');
  test('label and type are escText, the value escAttr', () => {
    expect(src.split("const label = escText(caseLabelOf(c)) + (typeLabel ? `  ·  ${escText(typeLabel)}` : '');").length).toBe(2);
    expect(src.split('sel += `<option value="${escAttr(c.case_id)}">${label}</option>`;').length).toBe(2);
    expect(src.includes('const label = caseLabelOf(c)')).toBe(false);
  });
});
