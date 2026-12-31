// tests/billingTemp.page.test.js
//
// The TEMPORARY "Who owes" page: public/billingTemp.html's real markup with
// public/js/billing-temp.js, the real public/scripts.js and csvSafe.js loaded as
// the page loads them, and the shell's apiSend / addFile stood in.
//
// What it holds: the page says it is temporary; it asks the one route with the
// two custom-field names; rows with nothing owed are hidden until asked for;
// the find box narrows; a case opens on its Billing tab and a client as a
// client; a Clio id becomes a link only when it is digits; every record string
// is text; the CSV is the rows on screen with amounts as plain numbers and no
// cell a spreadsheet would run; the registry item and the shell panel exist.
//
// Run: npx jest tests/billingTemp.page.test.js

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const HTML = read('public/billingTemp.html');
const FIXTURE = JSON.parse(read('scripts/mobile-survey/fixtures/api/billing/receivables.json').replace(/\{\{TODAY([+-]\d+)?\}\}/g, (m, n) => {
  const d = new Date(Date.now() + Number(n || 0) * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}));

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }); });

async function boot(answer) {
  const body = HTML.replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '').replace(/<link[^>]*>/g, '');
  const dom = new JSDOM(body, { runScripts: 'dangerously', url: 'https://app.example/billingTemp.html' });
  DOMS.push(dom);
  const w = dom.window;
  const calls = [];
  const opened = [];
  w.apiSend = (p, method, params) => { calls.push([p, method, params]); return typeof answer === 'function' ? answer() : Promise.resolve(answer); };
  w.addFile = (...a) => { opened.push(a); };
  w.Swal = { mixin: () => ({ fire: () => {} }), fire: async () => ({ isConfirmed: false }), close: () => {} };
  w.firmData = { users: [], settings: {}, currentUser: { user: 6 }, firmTimezone: 'America/Detroit' };
  // the page's own scripts, in its order (the CDN ones are not the page's)
  const srcs = [...HTML.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<script src="(\/[^"]+)"><\/script>/g)].map((m) => m[1]);
  expect(srcs).toEqual(['/js/diag.js', '/js/csvSafe.js', '/scripts.js', '/themeSync.js', '/js/billing-temp.js']);
  for (const src of ['/js/csvSafe.js', '/scripts.js', '/js/billing-temp.js']) {
    const el = w.document.createElement('script');
    el.textContent = read(`public${src}`);
    w.document.body.appendChild(el);
  }
  for (let i = 0; i < 50 && !w.document.getElementById('btRows').children.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  const el = (id) => w.document.getElementById(id);
  const rows = () => [...el('btRows').querySelectorAll('tr')].map((tr) => [...tr.children].map((td) => td.textContent.replace(/\s+/g, ' ').trim()));
  const set = (id, fn, type) => { fn(el(id)); el(id).dispatchEvent(new w.Event(type, { bubbles: true })); };
  return { w, calls, opened, el, rows, set };
}

test('the page says it is temporary, asks the route once with the two field names, and draws the rows that owe', async () => {
  const p = await boot(FIXTURE);
  expect(p.w.document.querySelector('.bt-temp').textContent).toMatch(/Temporary\. This list is here for a need of the moment and will be replaced by the real billing pages\./);
  expect(p.w.document.querySelector('h2').textContent).toMatch(/temporary view/);
  expect(p.w.document.title).toBe('Who owes (temporary)');
  expect(p.calls).toEqual([['/api/billing/receivables', 'GET', { case_field: 'cf_clio_matter', contact_field: 'cf_clio_id' }]]);
  expect(p.el('btWhen').textContent).toMatch(/^; the newest row it copied was written .*2026/);
  expect(p.rows().map((r) => [r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[9]])).toEqual([
    ['26-41234-lsg (TESTCASE1)', 'Testy Example-Longsurname Hyphenated-Evenlongersurname', 'Open · Active', '1700000001', '2300000001', '$9,876,543.21', '$123.45', '$9,876,419.76', '3'],
    ['AB12CD34', 'Supercalifragilisticexpialidociouslyunbrokenname', 'Filed · Waiting on documents from the client and the trustee', 'not-a-clio-id', '', '$2,338.00', '$1,103.50', '$1,234.50', '1'],
    ['25-50001 (ZZ99YY88)', 'Pat Short', 'Concluded · Closed', '', '2300000003', '$500.00', '$0.00', '$500.00', '1'],
  ]);
  // past due is said only of a due date before today; no last payment is a dash
  expect(p.rows().map((r) => [r[8] === '—', / \(past due\)$/.test(r[10]), r[10] === ''])).toEqual([[false, true, false], [false, false, false], [true, false, true]]);
  expect([...p.el('btRows').querySelectorAll('td.bt-late')]).toHaveLength(1);
  expect(p.el('btTotals').textContent.replace(/\s+/g, ' ').trim()).toBe('Owed $9,878,154.26 on 3 rowsOverpaid, not netted $100.00');
  expect(p.el('btCsv').disabled).toBe(false);
  expect(p.w.document.querySelectorAll('table.bt thead th')).toHaveLength(11);
  expect(p.el('btRows').querySelector('tr').children).toHaveLength(11);
});

test('days are drawn month/day/year from the stored string; due today is not past due; a currency with nothing overpaid says nothing of it', async () => {
  const d = new Date();
  const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const p = await boot({ rows: [
    { case_id: 'C1', payer_contact_id: 1, currency: 'USD', charged_minor: 100, paid_minor: 0, owed_minor: 100, last_payment_date: '2026-02-03', open_invoices: 1, oldest_due_date: '2021-11-30', case: {}, payer: {} },
    { case_id: 'C2', payer_contact_id: 2, currency: 'USD', charged_minor: 100, paid_minor: 0, owed_minor: 100, last_payment_date: null, open_invoices: 1, oldest_due_date: iso, case: {}, payer: {} },
  ], totals: [{ currency: 'USD', owed_minor: 200, owing_rows: 1, credit_minor: 0 }] });
  expect(p.rows().map((r) => [r[1], r[8], r[10]])).toEqual([
    ['Contact 1', '2/3/2026', '11/30/2021 (past due)'],
    ['Contact 2', '—', `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`],
  ]);
  expect(p.el('btTotals').textContent.replace(/\s+/g, ' ').trim()).toBe('Owed $2.00 on 1 row');
});

test('a Clio id that is digits links to Clio in a new tab; anything else is text', async () => {
  const p = await boot(FIXTURE);
  const links = [...p.el('btRows').querySelectorAll('a[target="_blank"]')].map((a) => [a.getAttribute('href'), a.getAttribute('rel'), a.textContent]);
  expect(links).toEqual([
    ['https://app.clio.com/nc/#/matters/1700000001', 'noopener noreferrer', '1700000001'],
    ['https://app.clio.com/nc/#/contacts/2300000001', 'noopener noreferrer', '2300000001'],
    ['https://app.clio.com/nc/#/contacts/2300000003', 'noopener noreferrer', '2300000003'],
  ]);
});

test('a case opens on its Billing tab and a client opens as a client, through the shell', async () => {
  const p = await boot(FIXTURE);
  const first = p.el('btRows').querySelector('tr');
  first.children[0].querySelector('a').dispatchEvent(new p.w.MouseEvent('click', { bubbles: true, cancelable: true }));
  first.children[1].querySelector('a').dispatchEvent(new p.w.MouseEvent('click', { bubbles: true, cancelable: true }));
  expect(p.opened).toEqual([
    ['26-41234-lsg (TESTCASE1)', 'case', 'TESTCASE1&tab=billing'],
    ['Testy Example-Longsurname Hyphenated-Evenlongersurname', 'client', '1'],
  ]);
});

test('unticking the box shows the rows with nothing owed; the find box narrows by client, case or Clio id; Reload asks again', async () => {
  const p = await boot(FIXTURE);
  p.set('btOwing', (e) => { e.checked = false; }, 'change');
  expect(p.rows().map((r) => r[1])).toEqual(['Testy Example-Longsurname Hyphenated-Evenlongersurname', 'Supercalifragilisticexpialidociouslyunbrokenname', 'Pat Short', 'Paid Up']);
  expect(p.rows()[3][7]).toBe('-$100.00');
  for (const [needle, want] of [['pat sh', ['Pat Short']], ['25-5000', ['Pat Short', 'Paid Up']], ['2300000003', ['Pat Short']], ['ab12', ['Supercalifragilisticexpialidociouslyunbrokenname']], ['  CONCLUDED ', ['Pat Short']]]) {
    p.set('btFind', (e) => { e.value = needle; }, 'input');
    expect([needle, p.rows().map((r) => r[1])]).toEqual([needle, want]);
  }
  p.set('btFind', (e) => { e.value = 'no such thing'; }, 'input');
  expect([p.rows(), p.el('btCsv').disabled]).toEqual([[['No row matches.']], true]);
  p.el('btReload').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(p.calls).toHaveLength(2);
});

test('an empty answer draws an empty page; a failure says so and leaves no rows', async () => {
  for (const answer of [{}, '', null, { status: 'success', rows: [], totals: [], imported: null }]) {
    const p = await boot(answer);
    expect([p.rows(), p.el('btMsg').textContent, p.el('btTotals').textContent, p.el('btWhen').textContent, p.el('btCsv').disabled]).toEqual([[['No billing yet.']], '', '', '', true]);
  }
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    let fail = false;
    const p = await boot(() => (fail ? Promise.reject(new Error('<b>down</b>')) : Promise.resolve(FIXTURE)));
    expect(p.rows()).toHaveLength(3);
    fail = true;
    p.el('btReload').click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // nothing is claimed about the billing: no rows, no totals, not "No billing yet."
    expect([p.rows(), p.el('btTotals').textContent, p.el('btMsg').textContent, p.el('btMsg').querySelector('b'), p.el('btCsv').disabled]).toEqual([[], '', 'Billing unavailable: <b>down</b>', null, true]);
    p.set('btFind', (e) => { e.value = 'pat'; }, 'input');
    expect(p.rows()).toEqual([]);   // still nothing claimed after a filter is touched
  } finally { quiet.mockRestore(); }
});

test('text from a record is drawn as text and never becomes a link target', async () => {
  const X = '<img src=x onerror=alert(1)>"\'&';
  const p = await boot({ rows: [{ case_id: X, payer_contact_id: X, currency: X, charged_minor: 1, paid_minor: 1, owed_minor: 5, last_payment_date: X, open_invoices: X, oldest_due_date: X,
    case: { case_number: X, case_stage: X, case_status: X, other_id: 'javascript:alert(1)' }, payer: { name: X, other_id: `1${X}` } }],
  totals: [{ currency: X, owed_minor: 5, owing_rows: X, credit_minor: 3 }], imported: { newest_row_at: X } });
  expect(p.w.document.querySelectorAll('img')).toHaveLength(0);
  expect(p.w.document.querySelectorAll('[onerror]')).toHaveLength(0);
  expect(p.el('btRows').querySelectorAll('a[target="_blank"]')).toHaveLength(0);
  const r = p.rows()[0];
  expect([r[0], r[1], r[2], r[3], r[4], r[9]]).toEqual([`${X} (${X})`, X, `${X} · ${X}`, 'javascript:alert(1)', `1${X}`, X]);
  p.el('btRows').querySelector('a').dispatchEvent(new p.w.MouseEvent('click', { bubbles: true, cancelable: true }));
  expect(p.opened).toEqual([[`${X} (${X})`, 'case', `${X}&tab=billing`]]);
});

test('the CSV is the rows on screen, amounts as plain numbers, and no cell a spreadsheet would run', async () => {
  const p = await boot({ rows: [
    { case_id: 'C1', payer_contact_id: 1, currency: 'USD', charged_minor: 123456, paid_minor: 3456, owed_minor: 120000, not_counted_minor: 500, last_payment_date: '2026-01-05', open_invoices: 2, oldest_due_date: '2026-02-01',
      case: { case_number: '26-1', case_stage: 'Open', case_status: 'Active, waiting', other_id: '17' }, payer: { name: '=HYPERLINK("http://x","y")', other_id: '23' } },
    { case_id: 'C2', payer_contact_id: 2, currency: 'JPY', charged_minor: 5000, paid_minor: 0, owed_minor: 5000, case: {}, payer: { name: 'Ko "K" Ito' } },
    { case_id: 'C3', payer_contact_id: 3, currency: 'USD', charged_minor: 100, paid_minor: 100, owed_minor: 0, case: {}, payer: { name: 'Hidden' } },
  ] });
  const lines = p.w.btCsvText().split('\n');
  expect(lines).toHaveLength(3);
  expect(lines[0]).toBe('Case,Case number,Client billed,Stage,Status,Clio matter,Clio contact,Currency,Charged,Paid or credited,Owed,Not counted (void bills),Last payment,Unpaid bills,Oldest due');
  expect(lines[1]).toBe(`C1,26-1,${p.w.ycCsvSafe.cell('=HYPERLINK("http://x","y")')},Open,"Active, waiting",17,23,USD,1234.56,34.56,1200.00,5.00,2026-01-05,2,2026-02-01`);
  expect(lines[1]).not.toMatch(/,=HYPERLINK/);
  expect(lines[2]).toBe('C2,,"Ko ""K"" Ito",,,,,JPY,5000,0,5000,0,,,');
});

test('the shell has the panel and the launcher has the item, named temporary, open to all staff', () => {
  const index = read('public/index.html');
  expect(index.match(/\n  <div id="billingTempDiv" class="more-panel" style="display:none">\n    <iframe data-src="\/billingTemp\.html"><\/iframe>\n  <\/div>/g)).toHaveLength(1);
  const w = { };
  new Function('window', read('public/js/featureRegistry.js'))(w);
  expect(w.FEATURE_REGISTRY.moreBillingTemp).toEqual({ label: 'Who owes (temporary)', icon: 'hand-holding-dollar', target: 'billingTempDiv', group: 'more' });
});
