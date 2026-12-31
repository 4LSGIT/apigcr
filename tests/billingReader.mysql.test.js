/**
 * Billing B1c — services/billing/reader.js and GET /api/cases/:id/billing, on
 * the real engine, over rows the one writer made.
 *
 * What a mock cannot show: that the reader's sums are the ledger's (per invoice
 * and per currency, receivable apart from held); that entries on a VOID invoice
 * are left out of what is owed and shown beside the invoice; that a DATE comes
 * back as the day stored on a pool thirteen hours east; that SUMs arrive as
 * numbers; that another case's rows never appear.
 *
 * ── GATED ON YC_BILLING_READER_MYSQL_URL — SKIPPED OTHERWISE ────────────────
 * Its OWN local *_test DB, dropped and rebuilt once per run as the whole tenant
 * schema from ref/database.sql. The server needs its named time zones.
 *   YC_BILLING_READER_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_billing_reader_test npx jest tests/billingReader.mysql.test.js
 */
'use strict';

jest.mock('../lib/auth.jwtOrApiKey', () => jest.fn((req, res, next) => { req.auth = { userId: 9 }; next(); }));

const mysql = require('mysql2/promise');
const fs = require('fs');
const path = require('path');
const express = require('express');
const migrate = require('../scripts/billingB1aSchema');
const ledger = require('../services/billing/ledger');
const reader = require('../services/billing/reader');
const router = require('../routes/api.billing');
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const { withTransaction } = require('../lib/withTransaction');
const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl();
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_BILLING_READER_MYSQL_URL);
if (!TWIN.ok && process.env.YC_BILLING_READER_MYSQL_URL) {
  console.warn(`[billingReader.mysql] YC_BILLING_READER_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

// The route over any pool: the real router, auth stood in.
async function serve(db, fn) {
  const app = express();
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(router);
  let server;
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  try { return await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((resolve) => server.close(resolve)); }
}

// twin: db-free — runs with no URL; it builds no connection
test('the route asks for a sign-in, answers an unknown case 404 and a database failure 500 without its text', async () => {
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const none = { query: async () => [[]] };
    const broken = { query: async () => { throw new Error('Table yc_secret.cases is gone'); } };
    await serve(none, async (base) => {
      const res = await fetch(`${base}/api/cases/NOPE/billing`);
      expect([res.status, await res.json()]).toEqual([404, { status: 'error', message: 'Case not found' }]);
      expect(jwtOrApiKey).toHaveBeenCalledTimes(1);
    });
    await serve(broken, async (base) => {
      const res = await fetch(`${base}/api/cases/C1/billing`);
      expect([res.status, await res.json()]).toEqual([500, { status: 'error', message: 'Billing is unavailable' }]);
    });
  } finally { quiet.mockRestore(); }
});

// twin: db-free — runs with no URL; it builds no connection
test('the temporary list refuses a field name that could not be one, before any query; the route answers it 400 and a failure 500', async () => {
  const db = { query: jest.fn(async () => [[]]) };
  for (const bad of ['a-b', 'x'.repeat(65), "k') OR 1=1 -- ", '$.x', ['cf_a'], 7, {}]) {
    await expect(reader.receivables(db, { caseField: bad })).rejects.toMatchObject({ status: 400 });
    await expect(reader.receivables(db, { contactField: bad })).rejects.toMatchObject({ status: 400 });
  }
  expect(db.query).not.toHaveBeenCalled();
  expect(await reader.receivables(db)).toEqual({ rows: [], totals: [], imported: null });
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await serve(db, async (base) => {
      jwtOrApiKey.mockClear();
      const ok = await fetch(`${base}/api/billing/receivables?case_field=cf_a&contact_field=`);
      expect([ok.status, await ok.json(), jwtOrApiKey.mock.calls.length]).toEqual([200, { status: 'success', rows: [], totals: [], imported: null }, 1]);
      for (const qs of ['case_field=a-b', 'contact_field=a%20b', 'case_field=cf_a&case_field=cf_b']) {
        const res = await fetch(`${base}/api/billing/receivables?${qs}`);
        expect([qs, res.status, (await res.json()).status]).toEqual([qs, 400, 'error']);
      }
    });
    await serve({ query: async () => { throw new Error('Table yc_secret.billing_ledger is gone'); } }, async (base) => {
      const res = await fetch(`${base}/api/billing/receivables`);
      expect([res.status, await res.json()]).toEqual([500, { status: 'error', message: 'Billing is unavailable' }]);
    });
  } finally { quiet.mockRestore(); }
});

// twin: db-free — runs with no URL; it builds no connection
test('a case id that could not be one is refused before any query', async () => {
  const db = { query: jest.fn(async () => [[]]) };
  for (const bad of ['', 'x'.repeat(21), ['C1'], 7, null, undefined]) {
    await expect(reader.caseBilling(db, bad)).rejects.toMatchObject({ status: 404 });
  }
  expect(db.query).not.toHaveBeenCalled();
});

suite('the billing reader on the real engine', () => {
  let db;        // a pool on UTC, as the app's
  let far;       // a pool thirteen hours east: a DATE read as a JS Date there is another day in UTC
  const q = (sql, params) => db.query(sql, params);
  const tx = (fn) => withTransaction(db, fn);

  const CHARGE = { case_id: 'C1', payer_contact_id: 7, kind: 'fee', description: 'Attorney fee', amount_minor: 5000, currency: 'USD', charge_date: '2026-01-01' };
  const PAYMENT = { payer_contact_id: 7, case_id: 'C1', fund_id: 1, amount_minor: 2000, currency: 'USD', state: 'succeeded', driver: 'manual', received_date: '2026-01-05' };
  const INVOICE = { case_id: 'C1', payer_contact_id: 7, state: 'issued', currency: 'USD', issued_date: '2026-01-01', due_date: '2026-01-31' };

  function pool(timezone) {
    const p = mysql.createPool({ ...TWIN.config, timezone, connectionLimit: 5 });
    p.pool.on('connection', (c) => c.query('SET SESSION sql_mode = ?', [PROD_SQL_MODE]));
    return p;
  }

  beforeAll(async () => {
    const { buildTemplate } = require('../services/platform/schemaTemplate');
    const name = TWIN.config.database;
    const root = await mysql.createConnection({ ...TWIN.config, database: undefined });
    try {
      await root.query(`DROP DATABASE IF EXISTS \`${name}\``);
      await root.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
      await root.query(`USE \`${name}\``);
      await root.query('SET SESSION sql_mode = ?', [PROD_SQL_MODE]);
      for (const s of buildTemplate(fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8')).statements) await root.query(s.sql);
    } finally { await root.end(); }
    db = pool('Z');
    far = pool('+13:00');
  }, 120000);
  afterAll(async () => {
    if (db) await db.end();
    if (far) await far.end();
  });
  beforeEach(async () => {
    const one = await db.getConnection();   // FOREIGN_KEY_CHECKS is a session's: one connection for the whole reset
    try {
      await one.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const t of [...migrate.TABLES, 'cases', 'contacts']) await one.query(`TRUNCATE TABLE \`${t}\``);
      await one.query('SET FOREIGN_KEY_CHECKS = 1');
    } finally { one.release(); }
    await q("INSERT INTO cases (case_id) VALUES ('C1'), ('C2')");
    await q("INSERT INTO contacts (contact_id, contact_fname, contact_lname) VALUES (7, 'Ann', 'Payer'), (8, 'Bo', 'Other')");
    await q("INSERT INTO billing_funds (code, label, kind, currency) VALUES ('op', 'Operating', 'operating', 'USD'), ('trust', 'Trust', 'trust', 'USD'), ('eur', 'Euro', 'other', 'EUR')");
  });

  test('a case that is not there is 404; a case with no billing answers empty lists', async () => {
    await expect(reader.caseBilling(db, 'NOPE')).rejects.toMatchObject({ status: 404, message: 'Case not found' });
    expect(await reader.caseBilling(db, 'C1')).toEqual({ case_id: 'C1', totals: [], invoices: [], charges: [], payments: [], imported: null });
  });

  // One case with everything: an open invoice part paid and part credited, a
  // void invoice whose charge is still posted, a charge on no invoice, money
  // held, a failed attempt, a second currency — and another case beside it.
  async function everything() {
    const a = await tx((c) => ledger.createInvoice(c, { ...INVOICE, number: 'A-1' }));
    const b = await tx((c) => ledger.createInvoice(c, { ...INVOICE, number: 'B-2', issued_date: '2026-02-01', due_date: null }));
    const fee = await tx((c) => ledger.addCharge(c, { ...CHARGE, invoice_id: a.invoice_id }));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, invoice_id: a.invoice_id, kind: 'expense', description: 'Filing fee', amount_minor: 1000, quantity: 2, unit_amount_minor: 500, charge_date: '2026-01-02' }));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, invoice_id: b.invoice_id, description: 'Billed twice', amount_minor: 3000, charge_date: '2026-02-01' }));
    await tx((c) => ledger.setInvoiceState(c, b.invoice_id, 'void'));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, description: 'Loose', amount_minor: 400, charge_date: '2026-03-01' }));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, description: 'Euro fee', amount_minor: 900, currency: 'EUR', charge_date: '2026-03-02' }));
    const paid = await tx((c) => ledger.recordPayment(c, { ...PAYMENT, method_kind: 'card', method_brand: 'visa', method_last4: '4242', attributes: { description: 'January' },
      applications: [{ amount_minor: 1500, invoice_id: a.invoice_id }, { amount_minor: 500, charge_id: fee.charge_id, invoice_id: a.invoice_id }] }));
    await tx((c) => ledger.adjust(c, { type: 'credit', payer_contact_id: 7, case_id: 'C1', invoice_id: a.invoice_id, amount_minor: 500, currency: 'USD', effective_date: '2026-01-10' }));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, fund_id: 2, amount_minor: 700, held_minor: 700, received_date: '2026-01-06' }));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, amount_minor: 2500, state: 'failed', failure_category: 'declined', received_date: undefined, received_at: '2026-01-07 23:30:00' }));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, case_id: 'C2', payer_contact_id: 8, description: 'Another case', amount_minor: 77777 }));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, case_id: 'C2', payer_contact_id: 8, amount_minor: 111, applications: [{ amount_minor: 111 }] }));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, case_id: 'C2', payer_contact_id: 8, fund_id: 2, amount_minor: 222, held_minor: 222 }));
    return { a, b, paid };
  }

  test('what is owed is the ledger less the entries on void invoices; held is apart; each invoice carries its own sums', async () => {
    const { a, b } = await everything();
    for (const pool of [db, far]) {
      const got = await reader.caseBilling(pool, 'C1');
      expect(got.totals).toEqual([
        { currency: 'EUR', owed_minor: 900, held_minor: 0, not_counted_minor: 0 },
        // 5000 + 1000 + 400 charged, 2000 paid, 500 credited; the void invoice's 3000 is beside it
        { currency: 'USD', owed_minor: 3900, held_minor: 700, not_counted_minor: 3000 },
      ]);
      expect(got.invoices).toEqual([
        { invoice_id: a.invoice_id, number: 'A-1', other_number: null, state: 'issued', issued_date: '2026-01-01', due_date: '2026-01-31', currency: 'USD', source: 'native',
          payer: { contact_id: 7, name: 'Ann Payer' }, charged_minor: 6000, paid_minor: 2500, balance_minor: 3500, entries: 5, counted: true },
        { invoice_id: b.invoice_id, number: 'B-2', other_number: null, state: 'void', issued_date: '2026-02-01', due_date: null, currency: 'USD', source: 'native',
          payer: { contact_id: 7, name: 'Ann Payer' }, charged_minor: 3000, paid_minor: 0, balance_minor: 3000, entries: 1, counted: false },
      ]);
      expect(got.imported).toBe(null);
      // what the ledger itself says is owed still counts the void invoice: the difference is this reader's rule
      expect(await ledger.owedOnCase(pool, 'C1')).toEqual(expect.arrayContaining([{ currency: 'USD', owed_minor: 6900 }]));
    }
  });

  test('charges and payments are this case\'s, in date order, with the invoice each belongs to and nothing of another case', async () => {
    const { paid } = await everything();
    const got = await reader.caseBilling(far, 'C1');
    expect(got.charges.map((c) => [c.charge_date, c.invoice_number, c.kind, c.description, c.quantity, c.amount_minor, c.currency, c.posted, c.reversed, c.counted])).toEqual([
      ['2026-01-01', 'A-1', 'fee', 'Attorney fee', 1, 5000, 'USD', true, false, true],
      ['2026-01-02', 'A-1', 'expense', 'Filing fee', 2, 1000, 'USD', true, false, true],
      ['2026-02-01', 'B-2', 'fee', 'Billed twice', 1, 3000, 'USD', true, false, false],
      ['2026-03-01', null, 'fee', 'Loose', 1, 400, 'USD', true, false, true],
      ['2026-03-02', null, 'fee', 'Euro fee', 1, 900, 'EUR', true, false, true],
    ]);
    expect(got.payments.map((p) => [p.received_date, p.received_at, p.kind, p.state, p.amount_minor, p.method, p.note, p.fund, p.failure_category, p.applied_to, p.applied_minor, p.held_minor, p.counted])).toEqual([
      ['2026-01-05', null, 'payment', 'succeeded', 2000, 'visa …4242', 'January', 'Operating', null, ['A-1'], 2000, 0, true],
      ['2026-01-06', null, 'payment', 'succeeded', 700, null, null, 'Trust', null, [], 0, 700, true],
      [null, '2026-01-07T23:30:00Z', 'payment', 'failed', 2500, null, null, 'Operating', 'declined', [], 0, 0, true],
    ]);
    expect(got.payments[0].payment_id).toBe(paid.payment_id);
    expect(JSON.stringify(got)).not.toMatch(/77777|Another case|"amount_minor":111\b/);
    for (const row of [...got.charges, ...got.payments, ...got.invoices, ...got.totals]) {
      for (const [k, v] of Object.entries(row)) if (/_minor$|_id$|^quantity$/.test(k) && v !== null) expect([k, typeof v]).toEqual([k, 'number']);
    }
  });

  test('a draft charge is listed and not counted', async () => {
    await tx((c) => ledger.createDraftCharge(c, CHARGE));
    const got = await reader.caseBilling(db, 'C1');
    expect([got.charges.map((c) => [c.posted, c.reversed, c.counted]), got.totals]).toEqual([[[false, false, false]], []]);
  });

  test('rows copied from another system say so, with when the import last wrote; a void bill is known by the number it had there', async () => {
    const SRC = { source: 'clio_mirror', external_rev: 0 };
    const inv = await tx((c) => ledger.createInvoice(c, { ...INVOICE, ...SRC, number: null, external_id: 'bill:1', attributes: { clio_state: 'void', clio_number: '204' } }));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, ...SRC, invoice_id: inv.invoice_id, external_id: 'line:1' }));
    await tx((c) => ledger.setInvoiceState(c, inv.invoice_id, 'void'));
    const got = await reader.caseBilling(db, 'C1');
    expect(got.invoices.map((i) => [i.number, i.other_number, i.source, i.counted])).toEqual([[null, '204', 'clio_mirror', false]]);
    expect(got.charges[0].invoice_number).toBe('204');
    expect(got.totals).toEqual([{ currency: 'USD', owed_minor: 0, held_minor: 0, not_counted_minor: 5000 }]);
    expect(got.imported).toEqual({ source: 'clio_mirror', newest_row_at: expect.stringMatching(/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ$/) });
    expect(Math.abs(Date.parse(got.imported.newest_row_at) - Date.now())).toBeLessThan(120000);
    // the time is the newest COPIED row's: a row the firm wrote itself later does not move it
    const [[copied]] = await q("SELECT DATE_FORMAT(MAX(created_at), '%Y-%m-%dT%H:%i:%sZ') AS at FROM billing_ledger WHERE source = 'clio_mirror'");
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, case_id: 'C2', payer_contact_id: 8 }));
    expect((await reader.caseBilling(db, 'C1')).imported.newest_row_at).toBe(copied.at);
    // a case holding only the firm's own rows says nothing of an import
    expect((await reader.caseBilling(db, 'C2')).imported).toBe(null);
  });

  test('a copied payment alone marks the case as holding copied rows; the case id answered is the stored one', async () => {
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, source: 'clio_mirror', external_id: 'payment:9', external_rev: 0, driver: 'clio_mirror', state: 'failed', received_date: undefined }));
    // a payment with no day at all is listed after those that have one
    const dated = await tx((c) => ledger.recordPayment(c, { ...PAYMENT, applications: [{ amount_minor: 100 }] }));
    const got = await reader.caseBilling(db, 'c1');
    expect([got.case_id, got.imported, got.payments.map((p) => [p.received_date, p.source])]).toEqual(['C1', { source: 'clio_mirror', newest_row_at: null }, [['2026-01-05', 'native'], [null, 'clio_mirror']]]);
    expect(got.payments[0].payment_id).toBe(dated.payment_id);
  });

  // Rows the writer accepts and no import makes today (the review of 2026-12-31).
  test('an entry counts on its charge\'s invoice as it is now: a charge put on an invoice after posting, moved, or paid without naming the invoice', async () => {
    const a = await tx((c) => ledger.createInvoice(c, { ...INVOICE, number: 'A-1' }));
    const b = await tx((c) => ledger.createInvoice(c, { ...INVOICE, number: 'B-2' }));
    const loose = await tx((c) => ledger.addCharge(c, CHARGE));
    await tx((c) => ledger.setChargeInvoice(c, loose.charge_id, a.invoice_id));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, applications: [{ amount_minor: 2000, charge_id: loose.charge_id }] }));
    const figures = async () => { const g = await reader.caseBilling(db, 'C1'); return [g.totals, g.invoices.map((i) => [i.number, i.charged_minor, i.paid_minor, i.balance_minor]), g.payments.map((p) => p.applied_to), g.charges.map((c) => [c.invoice_number, c.counted])]; };
    expect(await figures()).toEqual([[{ currency: 'USD', owed_minor: 3000, held_minor: 0, not_counted_minor: 0 }], [['A-1', 5000, 2000, 3000], ['B-2', 0, 0, 0]], [['A-1']], [['A-1', true]]]);
    await tx((c) => ledger.setChargeInvoice(c, loose.charge_id, b.invoice_id));
    await tx((c) => ledger.setInvoiceState(c, a.invoice_id, 'void'));
    // the charge and what was paid on it moved with it: A is void and holds nothing, nothing is hidden
    expect(await figures()).toEqual([[{ currency: 'USD', owed_minor: 3000, held_minor: 0, not_counted_minor: 0 }], [['A-1', 0, 0, 0], ['B-2', 5000, 2000, 3000]], [['B-2']], [['B-2', true]]]);
    await tx((c) => ledger.setInvoiceState(c, b.invoice_id, 'void'));
    // money applied to a void invoice is left out with it — never a negative owed
    const dead = await reader.caseBilling(db, 'C1');
    expect([dead.totals, dead.payments.map((p) => p.counted)]).toEqual([[{ currency: 'USD', owed_minor: 0, held_minor: 0, not_counted_minor: 3000 }], [false]]);
  });

  test('a void invoice that holds no case of its own is still void for the case whose charge is on it, and is listed', async () => {
    const inv = await tx((c) => ledger.createInvoice(c, { ...INVOICE, case_id: undefined, number: 'N-1' }));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, invoice_id: inv.invoice_id }));
    await tx((c) => ledger.setInvoiceState(c, inv.invoice_id, 'void'));
    const got = await reader.caseBilling(db, 'C1');
    expect([got.totals, got.invoices.map((i) => [i.number, i.counted, i.balance_minor]), got.charges.map((c) => c.counted)])
      .toEqual([[{ currency: 'USD', owed_minor: 0, held_minor: 0, not_counted_minor: 5000 }], [['N-1', false, 5000]], [false]]);
    expect((await reader.caseBilling(db, 'C2')).invoices).toEqual([]);
  });

  test('a charge taken back was never paid: its reversal lowers what was charged, and the charge says reversed', async () => {
    const inv = await tx((c) => ledger.createInvoice(c, { ...INVOICE, number: 'A-1' }));
    const ch = await tx((c) => ledger.addCharge(c, { ...CHARGE, invoice_id: inv.invoice_id }));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, invoice_id: inv.invoice_id, description: 'Kept', amount_minor: 700 }));
    await tx((c) => ledger.reverseEntry(c, ch.entry_id, { effective_date: '2026-01-09' }));
    const got = await reader.caseBilling(db, 'C1');
    expect([got.totals[0].owed_minor, got.invoices.map((i) => [i.charged_minor, i.paid_minor, i.balance_minor]), got.charges.map((c) => [c.description, c.reversed, c.counted])])
      .toEqual([700, [[700, 0, 700]], [['Attorney fee', true, false], ['Kept', false, true]]]);
  });

  test('a payment is listed where its money went: one with no case of its own, one of another case; its day is the day it was paid, not the day it was taken back', async () => {
    await tx((c) => ledger.addCharge(c, CHARGE));
    const free = await tx((c) => ledger.recordPayment(c, { ...PAYMENT, case_id: undefined, amount_minor: 1500, applications: [{ amount_minor: 1500, case_id: 'C1' }] }));
    const other = await tx((c) => ledger.recordPayment(c, { ...PAYMENT, case_id: 'C2', amount_minor: 900, received_date: '2026-01-08', applications: [{ amount_minor: 300, case_id: 'C1' }] }));
    await tx((c) => ledger.reverseEntry(c, free.entry_ids[0], { effective_date: '2026-02-20' }));
    const got = await reader.caseBilling(far, 'C1');
    expect(got.payments.map((p) => [p.payment_id, p.received_date, p.amount_minor, p.applied_minor, p.counted])).toEqual([
      [free.payment_id, '2026-01-05', 1500, 0, true],
      [other.payment_id, '2026-01-08', 900, 300, true],
    ]);
    expect(got.totals).toEqual([{ currency: 'USD', owed_minor: 4700, held_minor: 0, not_counted_minor: 0 }]);
    // on its own case the second payment is listed with nothing of it there
    expect((await reader.caseBilling(db, 'C2')).payments.map((p) => [p.payment_id, p.received_date, p.applied_minor])).toEqual([[other.payment_id, null, 0]]);
  });

  test('a paid bill made void: nothing is owed or left over, and both the invoice and its payment say they are not counted', async () => {
    const inv = await tx((c) => ledger.createInvoice(c, { ...INVOICE, number: 'A-1' }));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, invoice_id: inv.invoice_id }));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, amount_minor: 5000, applications: [{ amount_minor: 5000, invoice_id: inv.invoice_id }] }));
    await tx((c) => ledger.setInvoiceState(c, inv.invoice_id, 'void'));
    const got = await reader.caseBilling(db, 'C1');
    expect([got.totals, got.invoices.map((i) => [i.counted, i.entries, i.balance_minor]), got.payments.map((p) => [p.counted, p.applied_to])])
      .toEqual([[{ currency: 'USD', owed_minor: 0, held_minor: 0, not_counted_minor: 0 }], [[false, 2, 0]], [[false, ['A-1']]]]);
  });

  test('the temporary list: one row per case, payer and currency, read as the case tab reads it, most owed first, with the other system\'s ids', async () => {
    const { a } = await everything();
    await q("UPDATE cases SET case_number = '26-1', case_type = 'Bankruptcy', case_status = 'Active', custom = JSON_OBJECT('cf_m', '9001', 'cf_other', 'x') WHERE case_id = 'C1'");
    await q("UPDATE contacts SET custom = JSON_OBJECT('cf_p', 555) WHERE contact_id = 7");
    // a second payer on C1, and an overpaid case
    await tx((c) => ledger.addCharge(c, { ...CHARGE, payer_contact_id: 8, amount_minor: 250, charge_date: '2026-04-01' }));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, case_id: 'C2', payer_contact_id: 8, amount_minor: 99999, received_date: '2026-05-05', applications: [{ amount_minor: 99999 }] }));
    for (const pool of [db, far]) {
      const got = await reader.receivables(pool, { caseField: 'cf_m', contactField: 'cf_p' });
      expect(got.rows.map((r) => [r.case_id, r.payer_contact_id, r.currency, r.charged_minor, r.paid_minor, r.owed_minor, r.not_counted_minor, r.last_payment_date, r.open_invoices, r.oldest_due_date])).toEqual([
        // as the tab says of C1: 6400 charged, 2500 paid or credited, 3900 owed, the void invoice's 3000 beside it
        ['C1', 7, 'USD', 6400, 2500, 3900, 3000, '2026-01-05', 1, '2026-01-31'],
        ['C1', 7, 'EUR', 900, 0, 900, 0, null, 0, null],
        ['C1', 8, 'USD', 250, 0, 250, 0, null, 0, null],
        ['C2', 8, 'USD', 77777, 100110, -22333, 0, '2026-05-05', 0, null],
      ]);
      expect(got.rows[0].case).toEqual({ case_number: '26-1', case_type: 'Bankruptcy', case_stage: 'Open', case_status: 'Active', other_id: '9001' });
      expect(got.rows.map((r) => [r.payer.name, r.payer.other_id])).toEqual([['Ann Payer', '555'], ['Ann Payer', '555'], ['Bo Other', null], ['Bo Other', null]]);
      // owed and overpaid are not netted; held money is no case's and is not here
      expect(got.totals).toEqual([{ currency: 'EUR', owed_minor: 900, owing_rows: 1, credit_minor: 0 }, { currency: 'USD', owed_minor: 4150, owing_rows: 2, credit_minor: 22333 }]);
      expect(got.imported).toBe(null);
      const tab = await reader.caseBilling(pool, 'C1');
      expect(got.rows[0].owed_minor + got.rows[2].owed_minor).toBe(tab.totals.find((t) => t.currency === 'USD').owed_minor);
    }
    // with no field named, no id is shown; a field the case does not hold is null
    expect((await reader.receivables(db)).rows.map((r) => [r.case.other_id, r.payer.other_id])).toEqual([[null, null], [null, null], [null, null], [null, null]]);
    expect((await reader.receivables(db, { caseField: 'cf_none', contactField: 'cf_m' })).rows[0].case.other_id).toBe(null);
    // the invoice paid off drops out of the open ones; a payment taken back is not the last payment
    const paid = await tx((c) => ledger.recordPayment(c, { ...PAYMENT, amount_minor: 3500, received_date: '2026-06-01', applications: [{ amount_minor: 3500, invoice_id: a.invoice_id }] }));
    expect((await reader.receivables(db)).rows.find((r) => r.case_id === 'C1' && r.currency === 'USD' && r.payer_contact_id === 7)).toMatchObject({ owed_minor: 400, last_payment_date: '2026-06-01', open_invoices: 0, oldest_due_date: null });
    await tx((c) => ledger.reverseEntry(c, paid.entry_ids[0], { effective_date: '2026-06-09' }));
    // neither the day it was taken back nor the day it had been paid: the last payment that stands
    expect((await reader.receivables(db)).rows[0]).toMatchObject({ case_id: 'C1', owed_minor: 3900, paid_minor: 2500, last_payment_date: '2026-01-05', open_invoices: 1 });
    // a field name every object answers to is not a custom field
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      expect((await reader.receivables(db, { caseField: name, contactField: name })).rows.map((r) => [r.case.other_id, r.payer.other_id])).toEqual([[null, null], [null, null], [null, null], [null, null]]);
    }
    await serve(db, async (base) => {
      const body = await (await fetch(`${base}/api/billing/receivables?case_field=cf_m&contact_field=cf_p`)).json();
      expect([body.status, body.rows[0].case.other_id, body.rows[0].payer.other_id, body.rows.length]).toEqual(['success', '9001', '555', 4]);
    });
  });

  test('the temporary list: a charge taken back was never paid; the oldest due date is the oldest; a charge with no case is a row of its own', async () => {
    const a = await tx((c) => ledger.createInvoice(c, { ...INVOICE, number: 'A-1', due_date: '2026-03-31' }));
    const b = await tx((c) => ledger.createInvoice(c, { ...INVOICE, number: 'B-2', due_date: '2026-02-15' }));
    const d = await tx((c) => ledger.createInvoice(c, { ...INVOICE, number: 'D-4', due_date: '2026-01-01' }));
    const gone = await tx((c) => ledger.addCharge(c, { ...CHARGE, invoice_id: d.invoice_id }));
    await tx((c) => ledger.reverseEntry(c, gone.entry_id, { effective_date: '2026-01-09' }));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, invoice_id: a.invoice_id, amount_minor: 300 }));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, invoice_id: b.invoice_id, amount_minor: 200 }));
    await tx((c) => ledger.addCharge(c, { ...CHARGE, case_id: undefined, amount_minor: 40 }));
    const got = await reader.receivables(db);
    expect(got.rows.map((r) => [r.case_id, r.charged_minor, r.paid_minor, r.owed_minor, r.open_invoices, r.oldest_due_date, r.case.case_stage])).toEqual([
      ['C1', 500, 0, 500, 2, '2026-02-15', 'Open'],     // the reversed 5000 is neither charged nor paid, and its invoice is not open
      [null, 40, 0, 40, 0, null, null],
    ]);
    expect(got.totals).toEqual([{ currency: 'USD', owed_minor: 540, owing_rows: 2, credit_minor: 0 }]);
  });

  test('a charge taken off its invoice takes what was paid on it along, though the payment named the invoice', async () => {
    const a = await tx((c) => ledger.createInvoice(c, { ...INVOICE, number: 'A-1' }));
    const ch = await tx((c) => ledger.addCharge(c, { ...CHARGE, invoice_id: a.invoice_id }));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, applications: [{ amount_minor: 2000, charge_id: ch.charge_id, invoice_id: a.invoice_id }] }));
    await tx((c) => ledger.setChargeInvoice(c, ch.charge_id, null));
    await tx((c) => ledger.setInvoiceState(c, a.invoice_id, 'void'));
    const tab = await reader.caseBilling(db, 'C1');
    expect([tab.totals, tab.invoices.map((i) => [i.balance_minor, i.entries]), tab.payments.map((p) => [p.applied_to, p.counted])])
      .toEqual([[{ currency: 'USD', owed_minor: 3000, held_minor: 0, not_counted_minor: 0 }], [[0, 0]], [[[], true]]]);
    expect((await reader.receivables(db)).rows.map((r) => [r.owed_minor, r.not_counted_minor, r.open_invoices])).toEqual([[3000, 0, 0]]);
  });

  test('the temporary list follows a moved charge and says when its rows were copied', async () => {
    const a = await tx((c) => ledger.createInvoice(c, { ...INVOICE, number: 'A-1', source: 'clio_mirror', external_id: 'bill:1', external_rev: 0 }));
    const loose = await tx((c) => ledger.addCharge(c, CHARGE));
    await tx((c) => ledger.setChargeInvoice(c, loose.charge_id, a.invoice_id));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, applications: [{ amount_minor: 2000, charge_id: loose.charge_id }] }));
    expect((await reader.receivables(db)).rows.map((r) => [r.owed_minor, r.open_invoices, r.oldest_due_date])).toEqual([[3000, 1, '2026-01-31']]);
    await tx((c) => ledger.setInvoiceState(c, a.invoice_id, 'void'));
    const got = await reader.receivables(db);
    expect(got.rows.map((r) => [r.charged_minor, r.paid_minor, r.owed_minor, r.not_counted_minor, r.open_invoices])).toEqual([[0, 0, 0, 3000, 0]]);
    expect([got.totals, got.imported]).toEqual([[{ currency: 'USD', owed_minor: 0, owing_rows: 0, credit_minor: 0 }], null]);   // the entries are the firm's own: only the invoice was copied
    await tx((c) => ledger.addCharge(c, { ...CHARGE, case_id: 'C2', payer_contact_id: 8, source: 'clio_mirror', external_id: 'line:1', external_rev: 0 }));
    expect((await reader.receivables(db)).imported).toEqual({ source: 'clio_mirror', newest_row_at: expect.stringMatching(/^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\dZ$/) });
  });

  test('the route answers the reader\'s object in the house envelope', async () => {
    await everything();
    await serve(db, async (base) => {
      const res = await fetch(`${base}/api/cases/C1/billing`);
      const body = await res.json();
      expect([res.status, body.status, body.billing]).toEqual([200, 'success', JSON.parse(JSON.stringify(await reader.caseBilling(db, 'C1')))]);
      const gone = await fetch(`${base}/api/cases/NOPE/billing`);
      expect(gone.status).toBe(404);
    });
  });
});
