// tests/caseUi.billing.test.js
//
// Billing B1c — the case page's Billing tab: public/js/case-billing.js over the
// pane's REAL markup, cut out of public/case.html, with the real
// public/scripts.js (E, escText) evaluated first and the shell's apiSend stood in.
//
// What it holds: the tab asks the one route for THIS case; amounts are drawn
// from minor units in their own currency; a void invoice's balance says it is
// not counted; an empty answer (the mobile survey's unmocked GET is an empty
// 200) draws an empty tab, not an error; a failure clears the rows it had; and
// every string that came from a record is escaped.
//
// Run: npx jest tests/caseUi.billing.test.js

'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/case.html'), 'utf8');
const SCRIPTS = fs.readFileSync(path.join(ROOT, 'public/scripts.js'), 'utf8');
const BILLING = fs.readFileSync(path.join(ROOT, 'public/js/case-billing.js'), 'utf8');
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/mobile-survey/fixtures/api/cases/TESTCASE1/billing.json'), 'utf8'));

// the pane as case.html has it: from its opening tag to the next pane's
function pane() {
  const from = HTML.indexOf('<div id="tabBilling" class="tab-content">');
  const to = HTML.indexOf('<div id="tabTimeline" class="tab-content">');
  expect(from).toBeGreaterThan(-1);
  expect(to).toBeGreaterThan(from);
  return HTML.slice(from, to);
}

const DOMS = [];
afterEach(() => { DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { /* noop */ } }); });

function boot(answer) {
  const dom = new JSDOM(`<!doctype html><body>${pane()}</body>`, { runScripts: 'dangerously', url: 'https://app.example/case.html?caseID=C%2F1' });
  DOMS.push(dom);
  const w = dom.window;
  const calls = [];
  w.apiSend = (p, method, body) => { calls.push([p, method, body]); return typeof answer === 'function' ? answer() : Promise.resolve(answer); };
  // what scripts.js touches while it loads
  w.Swal = { mixin: () => ({ fire: () => {} }), fire: async () => ({ isConfirmed: false }), close: () => {} };
  w.firmData = { users: [], settings: {}, currentUser: { user: 6 }, firmTimezone: 'America/Detroit' };
  // as <script> elements, the way the page loads them: a top-level const (E, P,
  // caseID) is then one global lexical scope; under eval each would be its own
  for (const code of [SCRIPTS, 'const caseID = "C/1";', BILLING]) {
    const el = w.document.createElement('script');
    el.textContent = code;
    w.document.head.appendChild(el);
  }
  const text = (id) => w.document.getElementById(id).textContent.replace(/\s+/g, ' ').trim();
  // the data rows: a body's first row is its headings
  const trs = (id) => [...w.document.getElementById(id).querySelectorAll('tr')].filter((tr) => !tr.querySelector('th'));
  const rows = (id) => trs(id).map((tr) => [...tr.children].map((td) => td.textContent.replace(/\s+/g, ' ').trim()));
  const heads = (id) => [...w.document.getElementById(id).querySelectorAll('th')].map((th) => th.textContent);
  return { w, calls, text, rows, trs, heads, el: (id) => w.document.getElementById(id) };
}

test('case.html carries the tab: its script, its button before Case Log, and tables that are direct children of the pane', () => {
  expect(HTML.match(/<script src="\/js\/case-billing\.js"><\/script>/g)).toHaveLength(1);
  const button = HTML.match(/<button data-ws-tab="billing" class="tab" id="billingButton" onclick="openTab\(this, 'tabBilling'\); blEnter\(\);">/g);
  expect(button).toHaveLength(1);
  expect(HTML.indexOf('id="billingButton"')).toBeLessThan(HTML.indexOf('data-ws-tab="log"'));
  expect(HTML.indexOf('id="billingButton"')).toBeGreaterThan(HTML.indexOf('id="autoButton"'));
  const dom = new JSDOM(`<!doctype html><body>${pane()}</body>`);
  DOMS.push(dom);
  const tables = [...dom.window.document.querySelectorAll('table')];
  expect(tables).toHaveLength(3);
  for (const t of tables) expect([t.className, t.parentElement.id]).toEqual(['logTable', 'tabBilling']);
  // The phone rule makes each <tbody> a table of its own, so the headings are the
  // body's first row; a <thead> would lose its columns at phone width.
  expect(dom.window.document.querySelectorAll('thead')).toHaveLength(0);
  expect(['blInvoiceRows', 'blPaymentRows', 'blChargeRows'].map((id) => {
    const body = dom.window.document.getElementById(id);
    return [body.tagName, body.rows.length, body.rows[0].querySelectorAll('th').length];
  })).toEqual([['TBODY', 1, 8], ['TBODY', 1, 6], ['TBODY', 1, 6]]);
});

test('entering the tab asks the route for this case and draws what it says', async () => {
  const p = boot(FIXTURE);
  await p.w.blEnter();
  expect(p.calls).toEqual([['/api/cases/C%2F1/billing', 'GET', undefined]]);
  expect(p.el('blBody').hidden).toBe(false);
  expect([...p.el('blTotals').querySelectorAll('.bl-total')].map((x) => x.textContent.replace(/\s+/g, ' ').trim())).toEqual(['Owed $1,234.50', 'Held $500.00', 'On void invoices, not counted $300.00']);
  expect(p.rows('blInvoiceRows')).toEqual([
    ['1001', '1/5/2026', '2/4/2026', 'issued', 'Testy Example-Longsurname', '$2,338.00', '$1,103.50', '$1,234.50'],
    ['1000 (void)', '12/1/2025', '', 'void', 'Testy Example-Longsurname', '$300.00', '$0.00', '$300.00 not counted'],
  ]);
  expect(p.trs('blInvoiceRows').map((tr) => tr.className)).toEqual(['', 'bl-void']);
  expect(p.rows('blPaymentRows')).toEqual([
    ['1/20/2026', '', 'succeeded', '1001', 'Payment plan installment 1 of 6, card on file', '$1,103.50'],
    ['1/22/2026', '', 'voided', '1001', '', '$500.00'],
  ]);
  expect(p.trs('blPaymentRows').map((tr) => tr.className)).toEqual(['', 'bl-void']);
  // every body still has its headings above the rows, a cell for each column drawn
  expect([p.heads('blInvoiceRows').length, p.heads('blPaymentRows').length, p.heads('blChargeRows').length]).toEqual([8, 6, 6]);
  expect([p.heads('blInvoiceRows')[7], p.heads('blPaymentRows')[5], p.heads('blChargeRows')[3]]).toEqual(['Balance', 'Amount', 'Description']);
  for (const id of ['blInvoiceRows', 'blPaymentRows', 'blChargeRows']) expect(p.el(id).rows[0].querySelector('th')).not.toBe(null);
  expect(p.rows('blChargeRows').map((r) => [r[0], r[1], r[2], r[4], r[5]])).toEqual([
    ['1/5/2026', '1001', 'fee', '', '$2,000.00'],
    ['1/5/2026', '1001', 'expense', '', '$338.00'],
    ['12/1/2025', '1000', 'fee', '1.5', '$300.00'],
  ]);
  expect(p.trs('blChargeRows').map((tr) => tr.className)).toEqual(['', '', 'bl-void']);
  // amounts sit in the right-aligned cells
  expect(p.el('blInvoiceRows').querySelectorAll('td.bl-num')).toHaveLength(6);
  expect(p.el('blNote').hidden).toBe(false);
  expect(p.text('blNote')).toMatch(/^Copied from Clio by an import that is run by hand; the newest row it copied, on any case, was written .*2026.*\. Clio is still the record: .* Nothing on this tab can be changed\.$/);
});

test('an empty answer draws an empty tab; rows that are the firm\'s own carry no Clio note', async () => {
  for (const answer of [{}, '', null, { status: 'success', billing: { case_id: 'C/1', totals: [], invoices: [], charges: [], payments: [], imported: null } }]) {
    const p = boot(answer);
    await p.w.blEnter();
    expect(p.text('blMsg')).toBe('');
    expect(p.text('blTotals')).toBe('No billing on this case.');
    expect([p.rows('blInvoiceRows'), p.rows('blPaymentRows'), p.rows('blChargeRows')]).toEqual([[['No invoices.']], [['No payments.']], [['No charges.']]]);
    expect([p.el('blNote').hidden, p.text('blNote')]).toEqual([true, '']);
  }
});

test('zero held and zero uncounted are not drawn; a second currency has its own line; an attempt with no ledger day shows its moment\'s day', async () => {
  const p = boot({ billing: {
    totals: [{ currency: 'EUR', owed_minor: 900, held_minor: 0, not_counted_minor: 0 }, { currency: 'JPY', owed_minor: 5000, held_minor: 0, not_counted_minor: 0 }],
    payments: [{ state: 'failed', kind: 'refund', failure_category: 'declined', amount_minor: 2500, currency: 'USD', received_date: null, received_at: '2026-01-07T12:00:00Z', method: 'visa …4242', note: 'x', applied_to: [] }],
  } });
  await p.w.blEnter();
  expect([...p.el('blTotals').querySelectorAll('.bl-total-row')].map((r) => r.textContent.replace(/\s+/g, ' ').trim())).toEqual(['Owed €9.00', 'Owed ¥5,000']);
  expect(p.rows('blPaymentRows')).toEqual([['1/7/2026', 'refund', 'failed (declined)', '', 'visa …4242 — x', '$25.00']]);
});

test('what does not count says why: a draft or reversed charge, a payment on a void invoice, a void invoice whose entries net to nothing; a payment spread over cases says its part', async () => {
  const p = boot({ billing: {
    invoices: [
      { number: 'A', state: 'void', currency: 'USD', charged_minor: 5000, paid_minor: 5000, balance_minor: 0, entries: 2, counted: false },
      { number: 'B', state: 'void', currency: 'USD', charged_minor: 0, paid_minor: 0, balance_minor: 0, entries: 0, counted: false },
      { number: 'C', state: 'issued', currency: 'USD', charged_minor: 0, paid_minor: 0, balance_minor: 0, entries: 3, counted: true },
    ],
    charges: [
      { kind: 'fee', posted: false, reversed: false, counted: false, amount_minor: 1, currency: 'USD' },
      { kind: 'fee', posted: true, reversed: true, counted: false, amount_minor: 1, currency: 'USD' },
      { kind: 'fee', posted: true, reversed: false, counted: true, amount_minor: 1, currency: 'USD' },
    ],
    payments: [
      { state: 'succeeded', kind: 'payment', counted: false, applied_to: ['A'], amount_minor: 5000, applied_minor: 5000, held_minor: 0, currency: 'USD' },
      { state: 'succeeded', kind: 'payment', counted: true, applied_to: ['C'], amount_minor: 5000, applied_minor: 1500, held_minor: 500, currency: 'USD' },
      { state: 'succeeded', kind: 'payment', counted: true, applied_to: [], amount_minor: 700, applied_minor: 0, held_minor: 700, currency: 'USD' },
      { state: 'failed', kind: 'payment', counted: true, applied_to: [], amount_minor: 900, applied_minor: 0, held_minor: 0, currency: 'USD' },
      { state: 'succeeded', kind: 'payment', applied_to: [], amount_minor: 900, currency: 'USD' },
    ],
  } });
  await p.w.blEnter();
  expect(p.rows('blInvoiceRows').map((r) => r[7])).toEqual(['$0.00 not counted', '$0.00', '$0.00']);
  expect(p.rows('blChargeRows').map((r) => r[2])).toEqual(['fee (draft)', 'fee (reversed)', 'fee']);
  expect(p.rows('blPaymentRows').map((r) => [r[3], r[5]])).toEqual([
    ['A (void)', '$50.00 not counted'], ['C', '$50.00 $20.00 on this case'], ['', '$7.00'], ['', '$9.00'], ['', '$9.00'],
  ]);
  expect(p.trs('blPaymentRows').map((tr) => tr.className)).toEqual(['bl-void', '', '', 'bl-void', '']);
});

test('a failure says so, hides the totals and clears the rows of the load before it', async () => {
  let fail = false;
  const p = boot(() => (fail ? Promise.reject(new Error('Case not <found>')) : Promise.resolve(FIXTURE)));
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await p.w.blEnter();
    expect(p.rows('blInvoiceRows')).toHaveLength(2);
    fail = true;
    await p.w.blEnter();
  } finally { quiet.mockRestore(); }
  expect(p.calls).toHaveLength(2);
  expect(p.text('blMsg')).toBe('Billing unavailable: Case not <found>');
  expect(p.el('blMsg').querySelector('.ct-err')).not.toBe(null);
  expect(p.el('blMsg').querySelector('found')).toBe(null);
  expect([p.el('blBody').hidden, p.el('blNote').hidden]).toEqual([true, true]);
  expect([p.rows('blInvoiceRows'), p.rows('blPaymentRows'), p.rows('blChargeRows')]).toEqual([[], [], []]);
  expect(p.heads('blInvoiceRows')).toHaveLength(8);
});

test('a second entry while one is loading sends nothing more', async () => {
  let release;
  const p = boot(() => new Promise((resolve) => { release = () => resolve(FIXTURE); }));
  const first = p.w.blEnter();
  await p.w.blEnter();
  expect(p.calls).toHaveLength(1);
  release();
  await first;
  expect(p.rows('blInvoiceRows')).toHaveLength(2);
  await Promise.race([p.w.blEnter(), new Promise((resolve) => setTimeout(resolve, 50))]);
  expect(p.calls).toHaveLength(2);
});

test('text from a record is drawn as text, in every column that carries it', async () => {
  const X = '<img src=x onerror=alert(1)>&"\'';
  const p = boot({ billing: {
    totals: [{ currency: X, owed_minor: 1, held_minor: 1, not_counted_minor: 1 }],
    invoices: [{ number: X, issued_date: X, due_date: X, state: X, payer: { name: X }, currency: X, charged_minor: 1, paid_minor: 2, balance_minor: 5, counted: false },
      { number: null, other_number: X, state: 'void', currency: 'USD' }],
    payments: [{ received_date: X, received_at: X, kind: X, state: X, failure_category: X, applied_to: [X], method: X, note: X, amount_minor: 1, currency: X }],
    charges: [{ charge_date: X, invoice_number: X, kind: X, description: X, quantity: X, amount_minor: 1, currency: X }],
    imported: { newest_row_at: X },
  } });
  await p.w.blEnter();
  expect(p.el('tabBilling').querySelectorAll('img')).toHaveLength(0);
  expect(p.el('tabBilling').innerHTML).not.toMatch(/onerror=alert\(1\)>/);
  expect(p.rows('blInvoiceRows')[0].slice(0, 5)).toEqual([X, '', '', X, X]);
  expect(p.rows('blInvoiceRows')[1][0]).toBe(`${X} (void)`);
  expect(p.rows('blChargeRows')[0].slice(1, 4)).toEqual([X, X, X]);
  expect(p.rows('blPaymentRows')[0].slice(1, 5)).toEqual([X, `${X} (${X})`, X, `${X} — ${X}`]);
  expect(p.text('blNote')).toMatch(/^Copied from Clio by an import that is run by hand\. /);
});

test('money is drawn from minor units by the currency\'s own decimals; a day is a string, never a Date', () => {
  const p = boot({});
  expect([p.w.blMoney(123456, 'USD'), p.w.blMoney(-50, 'USD'), p.w.blMoney(0, 'USD'), p.w.blMoney(5000, 'JPY'), p.w.blMoney(1234, 'KWD').replace(/\u00a0/g, ' '), p.w.blMoney(undefined, undefined)])
    .toEqual(['$1,234.56', '-$0.50', '$0.00', '¥5,000', 'KWD 1.234', '$0.00']);
  expect(p.w.blMoney(1234, 'not a code')).toBe('not a code 12.34');
  expect([p.w.blDay('2026-01-05'), p.w.blDay('2026-12-31'), p.w.blDay(null), p.w.blDay('01/05/2026')]).toEqual(['1/5/2026', '12/31/2026', '', '']);
});
