// tests/apptBrandFollowsCase.test.js
//
/**
 * The Brand box of Schedule Appointment follows the case chosen IN the dialog.
 *
 * Since BR3a staff pick an appointment's brand; since BR5c the box starts on
 * the case's brand when the dialog is opened on a case page. Opened anywhere
 * else (a contact page's case list, the Appointments tab's and the calendar's
 * case search) the box stayed on the firm when a brand's case was chosen, so
 * its confirmation and reminders went out as the firm unless staff remembered
 * the box. Now:
 *
 *   1. a case list (contact page): choosing a case puts the box on that case's
 *      brand — the firm for no case, an unbranded case, a retired or unknown
 *      brand, a row without brand_id; the confirmation's link and the POST
 *      body follow;
 *   2. once staff change the box themselves it stays where they put it;
 *   3. a brand list that arrives after the case was chosen is applied then;
 *   4. the case search (CasePicker) and the cross-populated list (a contact
 *      picked first → GET /api/contacts/:id/cases) do the same, and the
 *      "change" link puts an untouched box back on the firm;
 *   5. no active brand: nothing shows, nothing is sent;
 *   6. source pins: contact.html hands brand_id to the dialog, and the two
 *      queries that feed the dialog select it (their rows are proven on a real
 *      engine in tests/apptBrandFollowsCase.mysql.test.js).
 *
 * public/scripts.js runs in jsdom with the stub shell of
 * tests/brandsBr5c.test.js; the dialog under test is the real one.
 *
 * Run:  npx jest tests/apptBrandFollowsCase.test.js
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT    = path.join(__dirname, '..');
const read    = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const SCRIPTS = read('public/scripts.js');

const DOMS = [];
afterEach(() => DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }));
const tick = (w, ms = 20) => new Promise((r) => w.setTimeout(r, ms));
const E = (w, id) => w.document.getElementById(id);

const LIVE = [
  { id: 1, name: 'Virtual Mediation Center', active: true },
  { id: 2, name: 'Old Brand', active: false },
  { id: 3, name: 'Tax Prep', active: true },
];
// A contact's cases as GET /api/contacts/:id (include=cases) returns them.
const CASES = [
  { case_id: 'VMC1', case_number: '26-1', case_number_full: '26-1-vmc', case_type: 'Mediation',  brand_id: 1 },
  { case_id: 'FIRM', case_number: '26-2', case_number_full: '26-2-mar', case_type: 'Bankruptcy', brand_id: null },
  { case_id: 'TAX3', case_number: '26-3', case_number_full: '26-3-tax', case_type: 'Tax',        brand_id: '3' },   // a string id, as a hand-built row might carry
  { case_id: 'OLD2', case_number: '26-4', case_number_full: '26-4-old', case_type: 'Tax',        brand_id: 2 },     // a retired brand
  { case_id: 'GONE', case_number: '26-5', case_number_full: '26-5-x',   case_type: 'Tax',        brand_id: 99 },    // no such brand
  { case_id: 'NOKEY', case_number: '26-6', case_number_full: '26-6-x',  case_type: 'Tax' },                         // a row without the key
];

function boot(brands, { contactCases = CASES } = {}) {
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://app.4lsg.com/index.html', runScripts: 'dangerously' });
  DOMS.push(dom);
  const { window } = dom;
  const calls = [];
  window.apiSend = async (url, method, body) => {
    calls.push({ url, method, body });
    if (url === '/api/brands') { if (brands === 'fail') throw new Error('brands down'); return { status: 'success', brands }; }
    if (url.startsWith('/api/calendar-types/options')) {
      return { status: 'success', data: [{ option_id: 2, type_key: 'ss', label: 'Strategy Session', type_label: 'Strategy Session', length: 15, kind: 'meeting' }] };
    }
    if (/^\/api\/contacts\/\d+\/cases$/.test(url)) return { cases: contactCases };
    if (/^\/api\/cases\/[^/]+\/contacts$/.test(url)) return { contacts: [{ contact_id: 3, contact_name: 'Jane', relate_type: 'Primary' }] };
    if (url === '/api/appts') return { status: 'success', appt_id: 500, title: 'ok', message: 'ok' };
    if (url === '/api/availability') return { slots: {} };
    return { status: 'success' };
  };
  window.firmData = { users: [{ user: 1, user_name: 'Stuart', does_appts: 1 }], settings: {}, currentUser: { user: 1 }, firmTimezone: 'America/Detroit' };   // as the shell holds it: an appointment time is checked against the firm's now
  const swal = { last: null };
  window.Swal = {
    mixin: () => ({ fire: () => {} }),
    isLoading: () => false,
    showValidationMessage: (m) => { swal.validation = m; },
    resetValidationMessage: () => {},
    close: () => {},
    fire: (cfg) => {
      swal.last = cfg;
      window.document.body.innerHTML = `<div class="swal2-popup">${cfg.html || ''}</div>`;
      if (cfg.didOpen) cfg.didOpen();
      return new Promise(() => {});
    },
  };
  window.eval(SCRIPTS + '\n;window.E = E;');
  // The two typeahead pickers are replaced by handles the test drives: the
  // dialog's own onSelect is what a clicked result row calls.
  const picks = { contact: null, case: null };
  window.ContactPicker = (_host, opts) => { picks.contact = opts; return { destroy() {}, focus() {} }; };
  window.CasePicker    = (_host, opts) => { picks.case = opts;    return { destroy() {}, focus() {} }; };
  return { window, calls, swal, picks };
}

// One link text for the firm and for a brand: {{firm.public_url}} is resolved at send time
// against the appointment's brand (appts.brand_id, NULL = the firm), so the body's brand_id
// is what tells them apart. tests/manageLinkFirmAddress.test.js pins that no host is written.
const FIRM_LINK = '{{firm.public_url}}/m/{{appts.appt_manage_token|default:}}';
const BRAND_LINK = '{{firm.public_url}}/m/{{appts.appt_manage_token|default:}}';
const future = () => new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 16);
const change = (w, el) => el.dispatchEvent(new w.Event('change', { bubbles: true }));
const brand  = (w) => E(w, 'naBrand').value;
const link   = (w) => E(w, 'naConfirmMsg').value;

function fillIn(window) {
  const sel = E(window, 'naTypeSelect');
  sel.value = 'ss'; sel.dispatchEvent(new window.Event('change'));
  E(window, 'naDate').value = future();
  E(window, 'naSMS').checked = true;
  change(window, E(window, 'naSMS'));
}
/** What staff do: pick a case in the dialog's case list. */
function chooseCase(window, caseId) {
  const sel = E(window, 'naCaseSel');
  sel.value = caseId;
  expect(sel.value).toBe(caseId);            // the option exists
  change(window, sel);
}
/** What staff do: set the Brand box themselves. */
function setBrand(window, v) {
  E(window, 'naBrand').value = v;
  change(window, E(window, 'naBrand'));
}
const onContact = (window, extra = {}) =>
  window.newApptDialog({ contactFixed: { id: 3, label: 'Jane' }, caseList: CASES, ...extra });

// ─── 1. a case list ─────────────────────────────────────────────────────────
describe('a case list (the contact page)', () => {
  test('no case chosen: the firm', async () => {
    const { window } = boot(LIVE);
    onContact(window);
    await tick(window);
    expect(E(window, 'naCaseSel').value).toBe('');
    expect(brand(window)).toBe('');
  });

  test.each([['VMC1', '1'], ['TAX3', '3']])('choosing %s puts the box on brand %s', async (caseId, want) => {
    const { window } = boot(LIVE);
    onContact(window);
    await tick(window);
    chooseCase(window, caseId);
    expect(brand(window)).toBe(want);
  });

  test.each([['an unbranded case', 'FIRM'], ['a retired brand', 'OLD2'], ['an unknown brand', 'GONE'], ['a row without brand_id', 'NOKEY']])(
    '%s after a branded one: back to the firm', async (_n, caseId) => {
      const { window } = boot(LIVE);
      onContact(window);
      await tick(window);
      chooseCase(window, 'VMC1');
      expect(brand(window)).toBe('1');
      chooseCase(window, caseId);
      expect(brand(window)).toBe('');
      expect(E(window, 'naBrand').selectedIndex).toBe(0);        // "The firm (no brand)" is showing — not an empty box
    });

  test('back to "— none —": the firm', async () => {
    const { window } = boot(LIVE);
    onContact(window);
    await tick(window);
    chooseCase(window, 'VMC1');
    chooseCase(window, '');
    expect(brand(window)).toBe('');
  });

  test('the confirmation link and the POST body follow the case — staff never touched the Brand box', async () => {
    const { window, calls, swal } = boot(LIVE);
    onContact(window);
    await tick(window);
    fillIn(window);
    expect(link(window).endsWith('To view or cancel it: ' + FIRM_LINK)).toBe(true);
    chooseCase(window, 'VMC1');
    expect(link(window).endsWith('To view or cancel it: ' + BRAND_LINK)).toBe(true);
    chooseCase(window, 'FIRM');
    expect(link(window).endsWith(FIRM_LINK)).toBe(true);
    chooseCase(window, 'TAX3');
    expect(link(window).endsWith(BRAND_LINK)).toBe(true);
    const out = await swal.last.preConfirm();
    expect(out && out.data).toBeTruthy();
    const body = calls.find((c) => c.url === '/api/appts').body;
    expect(body).toMatchObject({ contact_id: 3, case_id: 'TAX3', brand_id: 3 });
  });

  test('an unbranded case chosen last: no brand_id in the body', async () => {
    const { window, calls, swal } = boot(LIVE);
    onContact(window);
    await tick(window);
    fillIn(window);
    chooseCase(window, 'VMC1');
    chooseCase(window, 'FIRM');
    await swal.last.preConfirm();
    const body = calls.find((c) => c.url === '/api/appts').body;
    expect(body.case_id).toBe('FIRM');
    expect('brand_id' in body).toBe(false);
  });

  test('a required case list: the first case is selected on open, and its brand with it', async () => {
    const { window } = boot(LIVE);
    onContact(window, { caseRequired: true });
    await tick(window);
    expect(E(window, 'naCaseSel').value).toBe('VMC1');
    expect(brand(window)).toBe('1');
  });
});

// ─── 2. staff's own choice wins ─────────────────────────────────────────────
describe('once staff change the Brand box it stays', () => {
  test('a brand picked by hand survives choosing another brand\'s case, an unbranded one, and none', async () => {
    const { window, calls, swal } = boot(LIVE);
    onContact(window);
    await tick(window);
    fillIn(window);
    setBrand(window, '3');
    for (const c of ['VMC1', 'FIRM', '']) {
      chooseCase(window, c);
      expect(brand(window)).toBe('3');
    }
    await swal.last.preConfirm();
    expect(calls.find((c) => c.url === '/api/appts').body.brand_id).toBe(3);
  });

  test('the firm picked by hand on a brand\'s case survives a second branded case', async () => {
    const { window, calls, swal } = boot(LIVE);
    onContact(window);
    await tick(window);
    fillIn(window);
    chooseCase(window, 'VMC1');
    expect(brand(window)).toBe('1');
    setBrand(window, '');
    chooseCase(window, 'TAX3');
    expect(brand(window)).toBe('');
    expect(link(window).endsWith(FIRM_LINK)).toBe(true);
    await swal.last.preConfirm();
    expect('brand_id' in calls.find((c) => c.url === '/api/appts').body).toBe(false);
  });

  test('following a case is not "staff changed it": the box keeps following', async () => {
    const { window } = boot(LIVE);
    onContact(window);
    await tick(window);
    chooseCase(window, 'VMC1');
    chooseCase(window, 'TAX3');
    expect(brand(window)).toBe('3');
    chooseCase(window, 'VMC1');
    expect(brand(window)).toBe('1');
  });

  test('a new dialog starts untouched', async () => {
    const { window } = boot(LIVE);
    onContact(window);
    await tick(window);
    setBrand(window, '3');
    onContact(window);                       // closed and opened again
    await tick(window);
    chooseCase(window, 'VMC1');
    expect(brand(window)).toBe('1');
  });
});

// ─── 3. the brand list arrives late ─────────────────────────────────────────
test('a case chosen before the brands have loaded: the box goes to its brand when they arrive, and the link with it', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { window } = boot(LIVE);
  const real = window.apiSend;
  window.apiSend = async (url, ...rest) => { if (url === '/api/brands') await gate; return real(url, ...rest); };
  onContact(window);
  await tick(window);
  fillIn(window);
  chooseCase(window, 'VMC1');
  expect(brand(window)).toBe('');                               // one option: the list has not loaded
  expect(link(window).endsWith(FIRM_LINK)).toBe(true);
  release();
  await tick(window);
  expect(brand(window)).toBe('1');
  expect(link(window).endsWith(BRAND_LINK)).toBe(true);
});

test('a closed dialog whose brand list arrives late does not move the next dialog\'s box', async () => {
  const gates = [];
  const { window, swal } = boot(LIVE);
  const real = window.apiSend;
  window.apiSend = async (url, ...rest) => {
    if (url === '/api/brands') await new Promise((r) => gates.push(r));
    return real(url, ...rest);
  };
  window.newApptDialog({ contactFixed: { id: 3, label: 'Jane' }, caseFixed: { id: 'TAX3', label: '26-3', brand_id: 3 } });
  const first = swal.last;
  await tick(window);
  first.willClose();                                              // staff close it before the brands arrive
  onContact(window);                                              // the next dialog: no case chosen
  await tick(window);
  expect(gates.length).toBe(2);
  gates[1]();                                                     // the second dialog's list arrives first
  await tick(window);
  expect(E(window, 'naBrandRow').style.display).toBe('');
  expect(brand(window)).toBe('');
  gates[0]();                                                     // then the closed dialog's
  await tick(window);
  expect(brand(window)).toBe('');                                 // not brand 3, the closed dialog's case
});

// ─── 4. the case search and the cross-populated list ────────────────────────
describe('the case search (Appointments tab, calendar)', () => {
  const open = (window) => window.newApptDialog({ contactFixed: { id: 3, label: 'Jane' }, casePick: true });

  test('a picked case puts the box on its brand; "change" puts it back on the firm', async () => {
    const { window, picks } = boot(LIVE);
    open(window);
    await tick(window);
    expect(brand(window)).toBe('');
    picks.case.onSelect('VMC1', CASES[0]);                       // what a clicked search result calls
    expect(brand(window)).toBe('1');
    E(window, 'naCaseChange').dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }));
    expect(brand(window)).toBe('');
    picks.case.onSelect('TAX3', CASES[2]);
    expect(brand(window)).toBe('3');
  });

  test('an unbranded picked case, and a picked case with no row: the firm', async () => {
    const { window, picks } = boot(LIVE);
    open(window);
    await tick(window);
    picks.case.onSelect('VMC1', CASES[0]);
    E(window, 'naCaseChange').dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }));
    picks.case.onSelect('FIRM', CASES[1]);
    expect(brand(window)).toBe('');
    E(window, 'naCaseChange').dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }));
    picks.case.onSelect('X', undefined);
    expect(brand(window)).toBe('');
  });

  test('"change" leaves a box staff set themselves alone', async () => {
    const { window, picks } = boot(LIVE);
    open(window);
    await tick(window);
    picks.case.onSelect('VMC1', CASES[0]);
    setBrand(window, '3');
    E(window, 'naCaseChange').dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }));
    expect(brand(window)).toBe('3');
  });

  test('a contact picked first: their cases are listed, and choosing one sets the brand', async () => {
    const { window, picks, calls } = boot(LIVE);
    window.newApptDialog({ contactPick: true, casePick: true });
    await tick(window);
    picks.contact.onSelect(3, { contact_id: 3, contact_name: 'Jane' });
    await tick(window);
    expect(calls.some((c) => c.url === '/api/contacts/3/cases')).toBe(true);
    expect(brand(window)).toBe('');                               // "— none —"
    chooseCase(window, 'VMC1');
    expect(brand(window)).toBe('1');
    chooseCase(window, 'FIRM');
    expect(brand(window)).toBe('');
  });

  test('a branded case, then another contact picked: the new list starts on no case and the firm', async () => {
    const { window, picks } = boot(LIVE);
    window.newApptDialog({ contactPick: true, casePick: true });
    await tick(window);
    picks.contact.onSelect(3, { contact_id: 3, contact_name: 'Jane' });
    await tick(window);
    chooseCase(window, 'VMC1');
    expect(brand(window)).toBe('1');
    E(window, 'naContactChange').dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }));
    expect(brand(window)).toBe('');
  });
});

// ─── 5. no active brand ─────────────────────────────────────────────────────
test.each([['no brands', []], ['only a retired brand', [LIVE[1]]], ['a failed load', 'fail']])(
  '%s: the row stays hidden, a branded case sends no brand_id', async (_n, brands) => {
    const { window, calls, swal } = boot(brands);
    onContact(window);
    await tick(window);
    fillIn(window);
    chooseCase(window, 'VMC1');
    expect(E(window, 'naBrandRow').style.display).toBe('none');
    expect(brand(window)).toBe('');
    expect(link(window).endsWith(FIRM_LINK)).toBe(true);
    await swal.last.preConfirm();
    expect('brand_id' in calls.find((c) => c.url === '/api/appts').body).toBe(false);
  });

// ─── 6. where the dialog gets a case's brand ────────────────────────────────
describe('the rows that feed the dialog carry brand_id', () => {
  test('contact.html hands each case\'s brand_id to the dialog', () => {
    const html = read('public/contact.html');
    const at = html.indexOf('const caseList = (ed.cases || []).map(cs => ({');
    expect(at).toBeGreaterThan(-1);
    const block = html.slice(at, html.indexOf('newApptDialog({', at));
    expect(block).toMatch(/\bbrand_id:\s*cs\.brand_id\b/);
  });

  test('the contact\'s cases query and the case search select cases.brand_id', () => {
    const contact = read('services/contactService.js');
    const a = contact.indexOf("if (parts.includes('cases')) {");
    expect(contact.slice(a, contact.indexOf('result.cases = cases;', a))).toMatch(/\bca\.brand_id,/);
    const cs = read('services/caseService.js');
    const b = cs.indexOf('async function searchCases(');
    expect(cs.slice(b, cs.indexOf('LIMIT ?`', b))).toMatch(/\bc\.brand_id,/);
  });
});
