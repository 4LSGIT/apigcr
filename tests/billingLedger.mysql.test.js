/**
 * Billing B1b — services/billing/ledger.js, the one writer, on the real engine.
 *
 * What a mock cannot show: that the rows the writer makes are rows the
 * schema's CHECKs and triggers accept; that each of its own rules (the ones no
 * CHECK can hold — a posting entry equals its charge, applications never
 * exceed their payment, an entry and the row it names share a payer and a
 * currency, held money is not applied twice) refuses BEFORE anything is
 * written; that a repeated import changes nothing; that a date is not moved
 * by the connection's time zone; and that a failure inside the transaction
 * leaves no half fact — also when the caller catches the refusal and commits.
 * That a row found by another system's id is answered `existing` only when it
 * says the same thing. And mergeCases' refusal of a case that has billing,
 * against a billing write made at the same moment.
 *
 * ── GATED ON YC_BILLING_LEDGER_MYSQL_URL — SKIPPED OTHERWISE ────────────────
 * Its OWN local *_test DB, dropped and rebuilt once per run as the WHOLE tenant
 * schema from ref/database.sql (the real `cases` and `contacts`, so a merge
 * really runs); between tests the billing tables, cases and contacts are
 * emptied. The server needs its named time zones (the contacts trigger).
 *   YC_BILLING_LEDGER_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_billing_ledger_test npx jest tests/billingLedger.mysql.test.js
 */
'use strict';

const mysql = require('mysql2/promise');

const fs = require('fs');
const path = require('path');
const migrate = require('../scripts/billingB1aSchema');
const ledger = require('../services/billing/ledger');
const { withTransaction } = require('../lib/withTransaction');
const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_BILLING_LEDGER_MYSQL_URL);
if (!TWIN.ok && process.env.YC_BILLING_LEDGER_MYSQL_URL) {
  console.warn(`[billingLedger.mysql] YC_BILLING_LEDGER_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

// twin: db-free — runs with no URL; it builds no connection
test('the writer exports the words the schema checks, spelled as the migration spells them', () => {
  const sql = migrate.statements().map((s) => s.sql).join('\n');
  const listed = (name) => sql.match(new RegExp(`CONSTRAINT ${name} CHECK \\(CAST\\(\\w+ AS BINARY\\) IN \\(([^)]*)\\)`))[1].split(',').map((w) => w.trim().replace(/'/g, ''));
  expect(ledger.CHARGE_KINDS).toEqual(listed('ck_billing_charges_kind'));
  expect(ledger.PAYMENT_STATES).toEqual(listed('ck_billing_payments_state'));
  expect(ledger.INVOICE_STATES).toEqual(listed('ck_billing_invoices_state'));
  for (const t of ledger.ADJUST_TYPES) expect(listed('ck_billing_ledger_type')).toContain(t);
});

// twin: db-free — runs with no URL; it builds no connection
test('the merge route answers a billing refusal as a conflict, not a server error', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'api.cases.js'), 'utf8');
  expect(src).toMatch(/MERGE_BILLING: 409,/);
});

suite('the billing writer on the real engine', () => {
  let db;        // a pool on UTC, as the app's
  let far;       // a pool thirteen hours east: a DATE read as a JS Date there is another day in UTC
  const q = (sql, params) => db.query(sql, params);
  const tx = (fn, pool = db) => withTransaction(pool, fn);
  const code = async (p) => { try { await p; } catch (err) { return err.code || `no code: ${err.message}`; } return 'NOT REFUSED'; };
  const count = async (table) => Number((await q(`SELECT COUNT(*) AS n FROM ${table}`))[0][0].n);
  const counts = async () => [await count('billing_invoices'), await count('billing_charges'), await count('billing_payments'), await count('billing_ledger')];
  const entries = async (where = '1 = 1') => (await q(
    `SELECT entry_type AS t, account AS a, payer_contact_id AS payer, case_id AS c, invoice_id AS inv, charge_id AS ch, posts_charge_id AS posts, payment_id AS pay,
            fund_id AS fund, amount_minor AS amt, currency AS cur, DATE_FORMAT(effective_date, '%Y-%m-%d') AS d, reverses_entry_id AS rev, group_key AS g, source AS src, external_id AS ext
       FROM billing_ledger WHERE ${where} ORDER BY entry_id`))[0].map((r) => ({ ...r, amt: Number(r.amt) }));
  const sum = async (where) => Number((await q(`SELECT COALESCE(SUM(amount_minor), 0) AS s FROM billing_ledger WHERE ${where}`))[0][0].s);

  const CHARGE = { case_id: 'C1', payer_contact_id: 7, kind: 'fee', description: 'Attorney fee', amount_minor: 5000, currency: 'USD', charge_date: '2026-01-01' };
  const PAYMENT = { payer_contact_id: 7, case_id: 'C1', fund_id: 1, amount_minor: 2000, currency: 'USD', state: 'succeeded', driver: 'manual', received_date: '2026-01-05' };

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
      for (const t of [...migrate.TABLES, 'cases', 'contacts']) await one.query(`TRUNCATE TABLE \`${t}\``);   // TRUNCATE fires no trigger: the ledger's refusal of DELETE does not apply
      await one.query('SET FOREIGN_KEY_CHECKS = 1');
    } finally { one.release(); }
    await q("INSERT INTO cases (case_id) VALUES ('C1'), ('C2'), ('C3'), ('C4')");
    await q("INSERT INTO contacts (contact_id, contact_fname, contact_lname) VALUES (7, 'Ann', 'Payer'), (8, 'Bo', 'Other')");
    await q("INSERT INTO billing_funds (code, label, kind, currency) VALUES ('op', 'Operating', 'operating', 'USD'), ('trust', 'Trust', 'trust', 'USD'), ('eur', 'Euro', 'other', 'EUR')");
  });

  test('a charge added is posted with one entry that equals it; a negative line posts as a credit; a zero line posts nothing', async () => {
    const a = await tx((c) => ledger.addCharge(c, { ...CHARGE, group_key: 'g1', created_by: 6 }));
    const b = await tx((c) => ledger.addCharge(c, { ...CHARGE, kind: 'adjustment', description: 'Discount', amount_minor: -500 }));
    const z = await tx((c) => ledger.addCharge(c, { ...CHARGE, description: 'No charge', amount_minor: 0 }));
    expect([a.existing, typeof a.entry_id, typeof b.entry_id, z.entry_id]).toEqual([false, 'number', 'number', null]);
    expect(await entries()).toEqual([
      { t: 'charge', a: 'receivable', payer: 7, c: 'C1', inv: null, ch: a.charge_id, posts: a.charge_id, pay: null, fund: null, amt: 5000, cur: 'USD', d: '2026-01-01', rev: null, g: 'g1', src: 'native', ext: null },
      { t: 'credit', a: 'receivable', payer: 7, c: 'C1', inv: null, ch: b.charge_id, posts: b.charge_id, pay: null, fund: null, amt: -500, cur: 'USD', d: '2026-01-01', rev: null, g: null, src: 'native', ext: null },
    ]);
    expect(Number((await q('SELECT COUNT(*) AS n FROM billing_charges WHERE posted_at IS NOT NULL'))[0][0].n)).toBe(3);
    expect(await ledger.owedOnCase(db, 'C1')).toEqual([{ currency: 'USD', owed_minor: 4500 }]);
    expect(await ledger.owedOnCase(db, 'C2')).toEqual([]);
  });

  test('a draft is not owed until it is posted, is posted once, and a failure after posting leaves it a draft', async () => {
    const { charge_id: id } = await tx((c) => ledger.createDraftCharge(c, CHARGE));
    expect([await count('billing_ledger'), await ledger.owedOnCase(db, 'C1')]).toEqual([0, []]);
    await expect(tx(async (c) => { await ledger.postCharge(c, id); throw new Error('later step failed'); })).rejects.toThrow('later step failed');
    expect([await count('billing_ledger'), Number((await q('SELECT posted_at IS NULL AS draft FROM billing_charges'))[0][0].draft)]).toEqual([0, 1]);
    const posted = await tx((c) => ledger.postCharge(c, id));
    expect(posted).toEqual({ charge_id: id, entry_id: expect.any(Number) });
    expect(await code(tx((c) => ledger.postCharge(c, id)))).toBe('BILLING_ALREADY_POSTED');
    expect(await code(tx((c) => ledger.postCharge(c, 999)))).toBe('BILLING_NOT_FOUND');
    expect(await count('billing_ledger')).toBe(1);
  });

  test('the entry carries the charge date as the server holds it, on a connection far from UTC', async () => {
    await tx((c) => ledger.addCharge(c, { ...CHARGE, charge_date: '2026-03-01' }), far);
    expect((await entries())[0].d).toBe('2026-03-01');
  });

  test('a value the relaxed mode would coerce or cut is refused by the writer, and nothing is written', async () => {
    for (const [what, over] of [
      ['an amount as text', { amount_minor: '5000' }], ['a fraction of a cent', { amount_minor: 50.5 }], ['no amount', { amount_minor: undefined }], ['NaN', { amount_minor: NaN }],
      ['a date that does not exist', { charge_date: '2026-02-30' }], ['a date in another form', { charge_date: '01/02/2026' }], ['a date before 2000', { charge_date: '1999-12-31' }], ['a Date object', { charge_date: new Date() }],
      ['a description too long', { description: 'x'.repeat(501) }], ['an unknown kind', { kind: 'gift' }], ['a kind in capitals', { kind: 'Fee' }],
      ['currency in lower case', { currency: 'usd' }], ['a payer of zero', { payer_contact_id: 0 }], ['a payer as text', { payer_contact_id: '7' }], ['a blank case', { case_id: '  ' }],
      ['a case id too long', { case_id: 'x'.repeat(21) }], ['attributes that are a list', { attributes: [1] }], ['an external id on a native row', { external_id: 'x' }],
      ['a revision that is no whole number', { source: 'clio_mirror', external_id: 'x', external_rev: 1.5 }], ['a group key too long', { group_key: 'g'.repeat(65) }],
      // the relaxed mode would store the largest number the column holds, and cut the text
      ['a payer larger than its column', { payer_contact_id: 5e9 }], ['a user larger than its column', { created_by: 3e9 }], ['a staff user larger than its column', { staff_user: 3e9 }],
      ['minutes larger than their column', { duration_minutes: 3e9 }], ['negative minutes', { duration_minutes: -1 }], ['a quantity finer than four decimals', { quantity: 0.00001 }],
      ['an external id whose posting entry would not fit', { source: 'clio_mirror', external_id: 'x'.repeat(185) }],
    ]) expect([what, await code(tx((c) => ledger.addCharge(c, { ...CHARGE, ...over })))]).toEqual([what, 'BILLING_INVALID']);
    for (const [what, over] of [
      ['last four that are not four digits', { method_last4: '12a4' }], ['a whole card number', { method_last4: '4242424242424242' }], ['a payment of zero', { amount_minor: 0 }],
      ['a negative payment', { amount_minor: -5 }], ['an unknown state', { state: 'done' }], ['no driver', { driver: '' }], ['a received time in another form', { received_at: '2026-01-05T10:00:00Z' }],
      ['applications that are not a list', { applications: { amount_minor: 5 } }], ['an application of zero', { applications: [{ amount_minor: 0 }] }], ['held money of zero', { held_minor: 0 }],
      ['money moved with no received date', { applications: [{ amount_minor: 5 }], received_date: undefined }],
      ['a received date that is no date, on a payment that moves no money', { received_date: 'garbage' }],
    ]) expect([what, await code(tx((c) => ledger.recordPayment(c, { ...PAYMENT, ...over })))]).toEqual([what, 'BILLING_INVALID']);
    expect(await counts()).toEqual([0, 0, 0, 0]);
  });

  test('a payment lowers what is owed by exactly its applications, each naming rows of the same payer, case and currency', async () => {
    const a = await tx((c) => ledger.addCharge(c, CHARGE));
    const other = await tx((c) => ledger.addCharge(c, { ...CHARGE, payer_contact_id: 8 }));
    const c2 = await tx((c) => ledger.addCharge(c, { ...CHARGE, case_id: 'C2' }));
    const draft = await tx((c) => ledger.createDraftCharge(c, CHARGE));
    const inv = await tx((c) => ledger.createInvoice(c, { case_id: 'C1', payer_contact_id: 7, number: 'INV-1', state: 'issued', issued_date: '2026-01-02', currency: 'USD' }));
    const before = await counts();
    for (const [what, over, want] of [
      ['more applied than paid', { applications: [{ amount_minor: 1500, charge_id: a.charge_id }, { amount_minor: 501 }] }, 'BILLING_OVER_APPLIED'],
      ['applied and held more than paid', { applications: [{ amount_minor: 1500 }], held_minor: 501 }, 'BILLING_OVER_APPLIED'],
      ['money moved by a pending attempt', { state: 'pending', applications: [{ amount_minor: 5 }] }, 'BILLING_NOT_SUCCEEDED'],
      ['money moved by a failed attempt', { state: 'failed', held_minor: 5 }, 'BILLING_NOT_SUCCEEDED'],
      ['another payer\'s charge', { applications: [{ amount_minor: 5, charge_id: other.charge_id }] }, 'BILLING_MISMATCH'],
      ['a charge of another case', { applications: [{ amount_minor: 5, charge_id: c2.charge_id }] }, 'BILLING_MISMATCH'],
      ['a draft charge', { applications: [{ amount_minor: 5, charge_id: draft.charge_id }] }, 'BILLING_NOT_POSTED'],
      ['a charge that does not exist', { applications: [{ amount_minor: 5, charge_id: 999 }] }, 'BILLING_NOT_FOUND'],
      ['an invoice that does not exist', { applications: [{ amount_minor: 5, invoice_id: 999 }] }, 'BILLING_NOT_FOUND'],
      ['a fund in another currency', { fund_id: 3 }, 'BILLING_MISMATCH'],
      ['a fund that does not exist', { fund_id: 99 }, 'BILLING_NOT_FOUND'],
      ['a payment in a currency its charge is not in', { fund_id: 3, currency: 'EUR', applications: [{ amount_minor: 5, charge_id: a.charge_id }] }, 'BILLING_MISMATCH'],
    ]) expect([what, await code(tx((c) => ledger.recordPayment(c, { ...PAYMENT, ...over })))]).toEqual([what, want]);
    expect(await counts()).toEqual(before);   // a refusal after the payment row was written took the row back with it

    const paid = await tx((c) => ledger.recordPayment(c, {
      ...PAYMENT, method_kind: 'card', method_brand: 'visa', method_last4: '4242', method_holder: 'A Payer', received_at: '2026-01-05 15:00:00', idempotency_key: 'K1', group_key: 'p1',
      applications: [{ amount_minor: 1200, charge_id: a.charge_id, invoice_id: inv.invoice_id }, { amount_minor: 300, case_id: 'C2', charge_id: c2.charge_id, memo: 'the other case' }],
    }));
    expect(paid.entry_ids).toHaveLength(2);
    expect(await entries(`payment_id = ${paid.payment_id}`)).toEqual([
      { t: 'payment', a: 'receivable', payer: 7, c: 'C1', inv: inv.invoice_id, ch: a.charge_id, posts: null, pay: paid.payment_id, fund: 1, amt: -1200, cur: 'USD', d: '2026-01-05', rev: null, g: 'p1', src: 'native', ext: null },
      { t: 'payment', a: 'receivable', payer: 7, c: 'C2', inv: null, ch: c2.charge_id, posts: null, pay: paid.payment_id, fund: 1, amt: -300, cur: 'USD', d: '2026-01-05', rev: null, g: 'p1', src: 'native', ext: null },
    ]);
    expect([await ledger.owedOnCase(db, 'C1'), await ledger.owedOnCase(db, 'C2')]).toEqual([[{ currency: 'USD', owed_minor: 5000 + 5000 - 1200 }], [{ currency: 'USD', owed_minor: 4700 }]]);
    const [[p]] = await q('SELECT kind, state, amount_minor, method_last4, idempotency_key FROM billing_payments WHERE payment_id = ?', [paid.payment_id]);
    expect([p.kind, p.state, Number(p.amount_minor), p.method_last4, p.idempotency_key]).toEqual(['payment', 'succeeded', 2000, '4242', 'K1']);

    // an attempt that failed is a row with no entries
    const failed = await tx((c) => ledger.recordPayment(c, { ...PAYMENT, state: 'failed', failure_category: 'insufficient_funds', received_date: undefined }));
    expect([failed.entry_ids, await count('billing_payments')]).toEqual([[], 2]);
    await tx((c) => ledger.setPaymentState(c, failed.payment_id, 'voided'));
    expect((await q('SELECT state, failure_category FROM billing_payments WHERE payment_id = ?', [failed.payment_id]))[0][0]).toEqual({ state: 'voided', failure_category: null });
    expect(await code(tx((c) => ledger.setPaymentState(c, failed.payment_id, 'gone')))).toBe('BILLING_INVALID');
    expect(await code(tx((c) => ledger.setPaymentState(c, 999, 'failed')))).toBe('BILLING_NOT_FOUND');
  });

  test('money held is not owed money: it is applied once, never beyond what is held, as two entries with one key', async () => {
    const a = await tx((c) => ledger.addCharge(c, CHARGE));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, fund_id: 2, amount_minor: 3000, held_minor: 3000 }));
    const held = () => sum("account = 'held' AND payer_contact_id = 7 AND fund_id = 2");
    expect([await ledger.owedOnCase(db, 'C1'), await held()]).toEqual([[{ currency: 'USD', owed_minor: 5000 }], 3000]);
    const APPLY = { payer_contact_id: 7, case_id: 'C1', fund_id: 2, amount_minor: 2000, currency: 'USD', effective_date: '2026-01-10', charge_id: a.charge_id, group_key: 'apply-1' };
    for (const [what, over, want] of [
      ['more than is held', { amount_minor: 3001 }, 'BILLING_NOT_HELD'], ['another payer\'s money', { payer_contact_id: 8 }, 'BILLING_NOT_HELD'],
      ['money in another fund', { fund_id: 1 }, 'BILLING_NOT_HELD'], ['no group key', { group_key: undefined }, 'BILLING_INVALID'],
      ['a fund in another currency', { fund_id: 3 }, 'BILLING_MISMATCH'],
    ]) expect([what, await code(tx((c) => ledger.applyHeld(c, { ...APPLY, ...over })))]).toEqual([what, want]);
    expect(await count('billing_ledger')).toBe(2);
    await tx((c) => ledger.applyHeld(c, APPLY));
    expect(await entries("group_key = 'apply-1'")).toEqual([
      { t: 'transfer', a: 'held', payer: 7, c: 'C1', inv: null, ch: null, posts: null, pay: null, fund: 2, amt: -2000, cur: 'USD', d: '2026-01-10', rev: null, g: 'apply-1', src: 'native', ext: null },
      { t: 'transfer', a: 'receivable', payer: 7, c: 'C1', inv: null, ch: a.charge_id, posts: null, pay: null, fund: 2, amt: -2000, cur: 'USD', d: '2026-01-10', rev: null, g: 'apply-1', src: 'native', ext: null },
    ]);
    expect([await ledger.owedOnCase(db, 'C1'), await held()]).toEqual([[{ currency: 'USD', owed_minor: 3000 }], 1000]);
    expect(await code(tx((c) => ledger.applyHeld(c, { ...APPLY, amount_minor: 1001, group_key: 'apply-2' })))).toBe('BILLING_NOT_HELD');
    // two applications at once see the money once
    const both = await Promise.all([1, 2].map((n) => code(tx((c) => ledger.applyHeld(c, { ...APPLY, amount_minor: 1000, group_key: `race-${n}` })))));
    expect(both.sort()).toEqual(['BILLING_NOT_HELD', 'NOT REFUSED']);
    expect(await held()).toBe(0);

    // … also when each transaction had already read the ledger before it applied: its snapshot predates the other's commit
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, fund_id: 2, amount_minor: 1000, held_minor: 1000 }));
    const late = await Promise.all([3, 4].map((n) => code(tx(async (c) => {
      await c.query('SELECT COUNT(*) FROM billing_ledger');
      await new Promise((r) => setTimeout(r, 150));   // both have read before either applies
      return ledger.applyHeld(c, { ...APPLY, amount_minor: 1000, group_key: `race-${n}` });
    }))));
    expect(late.sort()).toEqual(['BILLING_NOT_HELD', 'NOT REFUSED']);
    expect(await held()).toBe(0);
  });

  test('a credit and a write-off lower what is owed; each names rows of its own payer, case and currency', async () => {
    const a = await tx((c) => ledger.addCharge(c, CHARGE));
    const ADJ = { type: 'credit', payer_contact_id: 7, case_id: 'C1', amount_minor: 700, currency: 'USD', effective_date: '2026-01-08', charge_id: a.charge_id, memo: 'Courtesy' };
    for (const [what, over, want] of [
      ['an unknown type', { type: 'refund' }, 'BILLING_INVALID'], ['an amount of zero', { amount_minor: 0 }, 'BILLING_INVALID'], ['a negative amount', { amount_minor: -700 }, 'BILLING_INVALID'],
      ['another payer', { payer_contact_id: 8 }, 'BILLING_MISMATCH'], ['another case than the charge\'s', { case_id: 'C2' }, 'BILLING_MISMATCH'], ['another currency', { currency: 'EUR' }, 'BILLING_MISMATCH'],
    ]) expect([what, await code(tx((c) => ledger.adjust(c, { ...ADJ, ...over })))]).toEqual([what, want]);
    await tx((c) => ledger.adjust(c, ADJ));
    await tx((c) => ledger.adjust(c, { ...ADJ, type: 'writeoff', amount_minor: 4300, charge_id: undefined }));
    expect((await entries("entry_type IN ('credit', 'writeoff')")).map((e) => [e.t, e.a, e.amt, e.ch])).toEqual([['credit', 'receivable', -700, a.charge_id], ['writeoff', 'receivable', -4300, null]]);
    expect(await ledger.owedOnCase(db, 'C1')).toEqual([{ currency: 'USD', owed_minor: 0 }]);
  });

  test('a reversal is the mirror of its entry, written once, and is not itself reversed', async () => {
    const a = await tx((c) => ledger.addCharge(c, CHARGE));
    const inv = await tx((c) => ledger.createInvoice(c, { case_id: 'C1', payer_contact_id: 7, state: 'issued', currency: 'USD' }));
    const paid = await tx((c) => ledger.recordPayment(c, { ...PAYMENT, applications: [{ amount_minor: 2000, charge_id: a.charge_id, invoice_id: inv.invoice_id }] }));
    expect(await code(tx((c) => ledger.reverseEntry(c, paid.entry_ids[0], {})))).toBe('BILLING_INVALID');   // no date
    const back = await tx((c) => ledger.reverseEntry(c, paid.entry_ids[0], { effective_date: '2026-01-20', memo: 'Returned by the bank', group_key: 'r1', created_by: 6 }));
    await tx((c) => ledger.setPaymentState(c, paid.payment_id, 'failed', { failure_category: 'bank_return' }));
    expect(await entries(`entry_id = ${back.entry_id}`)).toEqual([
      { t: 'reversal', a: 'receivable', payer: 7, c: 'C1', inv: inv.invoice_id, ch: a.charge_id, posts: null, pay: paid.payment_id, fund: 1, amt: 2000, cur: 'USD', d: '2026-01-20', rev: paid.entry_ids[0], g: 'r1', src: 'native', ext: null },
    ]);
    expect(await ledger.owedOnCase(db, 'C1')).toEqual([{ currency: 'USD', owed_minor: 5000 }]);
    expect(await code(tx((c) => ledger.reverseEntry(c, paid.entry_ids[0], { effective_date: '2026-01-21' })))).toBe('BILLING_ALREADY_REVERSED');
    expect(await code(tx((c) => ledger.reverseEntry(c, back.entry_id, { effective_date: '2026-01-21' })))).toBe('BILLING_REVERSAL');
    expect(await code(tx((c) => ledger.reverseEntry(c, 999, { effective_date: '2026-01-21' })))).toBe('BILLING_NOT_FOUND');
    // the posting entry of a charge is reversed the same way
    await tx((c) => ledger.reverseEntry(c, a.entry_id, { effective_date: '2026-01-22' }));
    expect([await ledger.owedOnCase(db, 'C1'), await count('billing_ledger')]).toEqual([[{ currency: 'USD', owed_minor: 0 }], 4]);
  });

  test('a posted charge is put on an invoice of its own payer and currency, moved and taken off; nothing else about it moves', async () => {
    const a = await tx((c) => ledger.addCharge(c, CHARGE));
    const mine = await tx((c) => ledger.createInvoice(c, { case_id: 'C1', payer_contact_id: 7, state: 'draft', currency: 'USD' }));
    const theirs = await tx((c) => ledger.createInvoice(c, { payer_contact_id: 8, state: 'draft', currency: 'USD' }));
    const euro = await tx((c) => ledger.createInvoice(c, { payer_contact_id: 7, state: 'draft', currency: 'EUR' }));
    const on = async () => (await q('SELECT invoice_id FROM billing_charges WHERE charge_id = ?', [a.charge_id]))[0][0].invoice_id;
    await tx((c) => ledger.setChargeInvoice(c, a.charge_id, mine.invoice_id));
    expect(Number(await on())).toBe(mine.invoice_id);
    expect(await code(tx((c) => ledger.setChargeInvoice(c, a.charge_id, theirs.invoice_id)))).toBe('BILLING_MISMATCH');
    expect(await code(tx((c) => ledger.setChargeInvoice(c, a.charge_id, euro.invoice_id)))).toBe('BILLING_MISMATCH');
    expect(await code(tx((c) => ledger.setChargeInvoice(c, a.charge_id, 999)))).toBe('BILLING_NOT_FOUND');
    expect(await code(tx((c) => ledger.createDraftCharge(c, { ...CHARGE, invoice_id: theirs.invoice_id })))).toBe('BILLING_MISMATCH');
    expect(Number(await on())).toBe(mine.invoice_id);
    await tx((c) => ledger.setChargeInvoice(c, a.charge_id, null));
    expect(await on()).toBeNull();
    await tx((c) => ledger.setInvoiceState(c, mine.invoice_id, 'issued'));
    expect((await q('SELECT state FROM billing_invoices WHERE invoice_id = ?', [mine.invoice_id]))[0][0].state).toBe('issued');
    expect(await code(tx((c) => ledger.setInvoiceState(c, mine.invoice_id, 'paid')))).toBe('BILLING_INVALID');
    expect(await code(tx((c) => ledger.createInvoice(c, { payer_contact_id: 7, state: 'draft', currency: 'USD', due_date: '2026-13-01' })))).toBe('BILLING_INVALID');
  });

  test('an import is repeatable: a row another system names is written once, and its next revision is another row', async () => {
    const SRC = { source: 'clio_mirror' };
    const run = () => tx(async (c) => {
      const inv = await ledger.createInvoice(c, { ...SRC, external_id: 'bill:1', case_id: 'C1', payer_contact_id: 7, state: 'issued', currency: 'USD' });
      const ch = await ledger.addCharge(c, { ...CHARGE, ...SRC, external_id: 'line:1', invoice_id: inv.invoice_id });
      const pay = await ledger.recordPayment(c, { ...PAYMENT, ...SRC, driver: 'clio_mirror', external_id: 'payment:1', applications: [{ amount_minor: 2000, invoice_id: inv.invoice_id, external_id: 'allocation:1' }] });
      const adj = await ledger.adjust(c, { ...SRC, external_id: 'credit:1', type: 'credit', payer_contact_id: 7, case_id: 'C1', invoice_id: inv.invoice_id, amount_minor: 100, currency: 'USD', effective_date: '2026-01-06' });
      const rev = await ledger.reverseEntry(c, adj.entry_id, { ...SRC, external_id: 'credit_void:1', effective_date: '2026-01-07' });
      return [inv.existing, ch.existing, pay.existing, adj.existing, rev.existing];
    });
    expect(await run()).toEqual([false, false, false, false, false]);
    const after = await counts();
    expect(after).toEqual([1, 1, 1, 4]);
    expect(await run()).toEqual([true, true, true, true, true]);
    expect(await counts()).toEqual(after);
    expect((await entries()).map((e) => [e.t, e.src, e.ext])).toEqual([
      ['charge', 'clio_mirror', 'charge:line:1'], ['payment', 'clio_mirror', 'allocation:1'], ['credit', 'clio_mirror', 'credit:1'], ['reversal', 'clio_mirror', 'credit_void:1'],
    ]);
    // the corrected copy of a row that was imported wrong
    const again = await tx((c) => ledger.addCharge(c, { ...CHARGE, ...SRC, external_id: 'line:1', external_rev: 1, amount_minor: 4000 }));
    expect([again.existing, await count('billing_charges')]).toEqual([false, 2]);
    expect(await ledger.owedOnCase(db, 'C1')).toEqual([{ currency: 'USD', owed_minor: 5000 - 2000 + 4000 }]);
  });

  test('a row another system names is answered as existing only when it says the same thing; otherwise the write is refused', async () => {
    const SRC = { source: 'clio_mirror' };
    const INV = { ...SRC, external_id: 'bill:1', case_id: 'C1', payer_contact_id: 7, state: 'issued', currency: 'USD' };
    const LINE = { ...CHARGE, ...SRC, external_id: 'line:1' };
    const PAY = { ...PAYMENT, ...SRC, driver: 'clio_mirror', external_id: 'payment:1', applications: [{ amount_minor: 1500, external_id: 'allocation:1' }], held_minor: undefined };
    const ADJ = { ...SRC, external_id: 'credit:1', type: 'credit', payer_contact_id: 7, case_id: 'C1', amount_minor: 100, currency: 'USD', effective_date: '2026-01-06' };
    const inv = await tx((c) => ledger.createInvoice(c, INV));
    const line = await tx((c) => ledger.addCharge(c, LINE));
    await tx((c) => ledger.recordPayment(c, PAY));
    const adj = await tx((c) => ledger.adjust(c, ADJ));
    const other = await tx((c) => ledger.adjust(c, { ...ADJ, external_id: 'credit:2' }));
    await tx((c) => ledger.reverseEntry(c, adj.entry_id, { ...SRC, external_id: 'void:1', effective_date: '2026-01-07' }));
    await q("INSERT INTO billing_funds (code, label, kind, currency) VALUES ('op2', 'Second operating', 'operating', 'USD')");
    const before = await counts();
    for (const [what, write] of [
      ['an invoice of another payer', (c) => ledger.createInvoice(c, { ...INV, payer_contact_id: 8 })],
      ['an invoice of another case', (c) => ledger.createInvoice(c, { ...INV, case_id: 'C2' })],
      ['an invoice in another currency', (c) => ledger.createInvoice(c, { ...INV, currency: 'EUR' })],
      ['a charge of another amount', (c) => ledger.addCharge(c, { ...LINE, amount_minor: 4000 })],
      ['a charge of another kind', (c) => ledger.addCharge(c, { ...LINE, kind: 'expense' })],
      ['a charge of another payer', (c) => ledger.createDraftCharge(c, { ...LINE, payer_contact_id: 8 })],
      ['a charge of another case', (c) => ledger.addCharge(c, { ...LINE, case_id: 'C2' })],
      ['a payment of another amount', (c) => ledger.recordPayment(c, { ...PAY, amount_minor: 2500 })],
      ['a payment by another payer', (c) => ledger.recordPayment(c, { ...PAY, payer_contact_id: 8 })],
      ['a payment into another fund of the same kind', (c) => ledger.recordPayment(c, { ...PAY, fund_id: 4 })],
      ['a payment that also held money', (c) => ledger.recordPayment(c, { ...PAY, held_minor: 500 })],
      ['a payment of the same total applied to another case', (c) => ledger.recordPayment(c, { ...PAY, applications: [{ amount_minor: 1500, case_id: 'C2', external_id: 'allocation:1' }] })],
      ['a payment of the same total applied to a charge', (c) => ledger.recordPayment(c, { ...PAY, applications: [{ amount_minor: 1500, charge_id: line.charge_id, external_id: 'allocation:1' }] })],
      ['a payment of the same total applied to an invoice', (c) => ledger.recordPayment(c, { ...PAY, applications: [{ amount_minor: 1500, invoice_id: inv.invoice_id, external_id: 'allocation:1' }] })],
      ['a payment whose application has another id', (c) => ledger.recordPayment(c, { ...PAY, applications: [{ amount_minor: 1500, external_id: 'allocation:9' }] })],
      ['a payment split otherwise', (c) => ledger.recordPayment(c, { ...PAY, applications: [{ amount_minor: 1000, external_id: 'allocation:1' }, { amount_minor: 500 }] })],
      ['a payment received on another day', (c) => ledger.recordPayment(c, { ...PAY, received_date: '2026-01-06' })],
      ['a payment for another case, applied as before', (c) => ledger.recordPayment(c, { ...PAY, case_id: 'C2', applications: [{ amount_minor: 1500, case_id: 'C1', external_id: 'allocation:1' }] })],
      ['a charge in another currency', (c) => ledger.addCharge(c, { ...LINE, currency: 'EUR' })],
      ['a charge of another date', (c) => ledger.addCharge(c, { ...LINE, charge_date: '2026-01-02' })],
      ['a charge described otherwise', (c) => ledger.addCharge(c, { ...LINE, description: 'Filing fee' })],
      ['a credit of another payer', (c) => ledger.adjust(c, { ...ADJ, payer_contact_id: 8 })],
      ['a credit on another case', (c) => ledger.adjust(c, { ...ADJ, case_id: 'C2' })],
      ['a credit in another currency', (c) => ledger.adjust(c, { ...ADJ, currency: 'EUR' })],
      ['a credit that names a charge', (c) => ledger.adjust(c, { ...ADJ, charge_id: line.charge_id })],
      ['a credit that names an invoice', (c) => ledger.adjust(c, { ...ADJ, invoice_id: inv.invoice_id })],
      ['a credit on another day', (c) => ledger.adjust(c, { ...ADJ, effective_date: '2026-01-07' })],
      ['a payment in another state', (c) => ledger.recordPayment(c, { ...PAY, state: 'failed', applications: [], received_date: undefined })],
      ['a payment into another fund', (c) => ledger.recordPayment(c, { ...PAY, fund_id: 2, applications: [], held_minor: 1500 })],
      ['a payment applied differently', (c) => ledger.recordPayment(c, { ...PAY, applications: [{ amount_minor: 2000 }] })],
      ['a payment held, not applied', (c) => ledger.recordPayment(c, { ...PAY, applications: [], held_minor: 1500 })],
      ['a credit of another amount', (c) => ledger.adjust(c, { ...ADJ, amount_minor: 101 })],
      ['a write-off under a credit\'s id', (c) => ledger.adjust(c, { ...ADJ, type: 'writeoff' })],
      ['a credit under the id of a charge\'s posting entry', (c) => ledger.adjust(c, { ...ADJ, external_id: 'charge:line:1' })],
      ['a credit under an application\'s id', (c) => ledger.adjust(c, { ...ADJ, external_id: 'allocation:1' })],
      ['a reversal of another entry under a reversal\'s id', (c) => ledger.reverseEntry(c, other.entry_id, { ...SRC, external_id: 'void:1', effective_date: '2026-01-07' })],
      ['a reversal under a credit\'s id', (c) => ledger.reverseEntry(c, other.entry_id, { ...SRC, external_id: 'credit:1', effective_date: '2026-01-07' })],
    ]) expect([what, await code(tx(write))]).toEqual([what, 'BILLING_DIFFERS']);
    expect(await counts()).toEqual(before);
    // the same facts again: nothing written, each answered as existing — the case id in whatever capitals the caller used
    expect((await tx((c) => ledger.createInvoice(c, { ...INV, case_id: 'c1' })))).toEqual({ invoice_id: inv.invoice_id, existing: true, state: 'issued' });
    expect(await tx((c) => ledger.addCharge(c, LINE))).toEqual({ charge_id: line.charge_id, entry_id: line.entry_id, existing: true });
    expect(await tx((c) => ledger.recordPayment(c, PAY))).toEqual({ payment_id: expect.any(Number), entry_ids: [], existing: true, state: 'succeeded' });
    // a posted charge that was since moved to an invoice is still the same charge
    await tx((c) => ledger.setChargeInvoice(c, line.charge_id, inv.invoice_id));
    expect((await tx((c) => ledger.addCharge(c, LINE))).existing).toBe(true);
    // a payment one of whose applications was since reversed is still the same payment
    const [[app]] = await q("SELECT entry_id FROM billing_ledger WHERE external_id = 'allocation:1'");
    await tx((c) => ledger.reverseEntry(c, Number(app.entry_id), { effective_date: '2026-01-09' }));
    expect((await tx((c) => ledger.recordPayment(c, PAY))).existing).toBe(true);
    before[3] += 1;
    expect(await tx((c) => ledger.adjust(c, ADJ))).toEqual({ entry_id: adj.entry_id, existing: true });
    expect(await counts()).toEqual(before);

    // the same total over the same cases, the amounts the other way round
    const TWO = { ...PAY, external_id: 'payment:3', applications: [{ amount_minor: 1000, case_id: 'C1' }, { amount_minor: 500, case_id: 'C2' }] };
    await tx((c) => ledger.recordPayment(c, TWO));
    expect(await code(tx((c) => ledger.recordPayment(c, { ...TWO, applications: [{ amount_minor: 500, case_id: 'C1' }, { amount_minor: 1000, case_id: 'C2' }] })))).toBe('BILLING_DIFFERS');
    // what was true when a row was written need not be true at its replay: the fund is out of use, the invoice void
    const onInv = { ...LINE, external_id: 'line:inv', invoice_id: inv.invoice_id };
    const credit = { ...ADJ, external_id: 'credit:inv', invoice_id: inv.invoice_id };
    await tx((c) => ledger.createDraftCharge(c, onInv));
    await tx((c) => ledger.adjust(c, credit));
    await q('UPDATE billing_funds SET active = 0 WHERE fund_id = 1');
    await tx((c) => ledger.setInvoiceState(c, inv.invoice_id, 'void'));
    expect([(await tx((c) => ledger.recordPayment(c, TWO))).existing, (await tx((c) => ledger.createDraftCharge(c, onInv))).existing, (await tx((c) => ledger.adjust(c, credit))).existing]).toEqual([true, true, true]);
    await q('UPDATE billing_funds SET active = 1 WHERE fund_id = 1');
    await tx((c) => ledger.setInvoiceState(c, inv.invoice_id, 'issued'));

    // a payment that was imported while pending is not silently called the same once it succeeded and moved money
    const PENDING = { ...PAY, external_id: 'payment:2', state: 'pending', applications: [], received_date: undefined };
    const pending = await tx((c) => ledger.recordPayment(c, PENDING));
    expect(await code(tx((c) => ledger.recordPayment(c, { ...PAY, external_id: 'payment:2', applications: [{ amount_minor: 1500 }] })))).toBe('BILLING_DIFFERS');
    // a state is the one thing that moves: it is not compared, the stored one is returned, and the caller moves it
    expect(await tx((c) => ledger.recordPayment(c, { ...PENDING, state: 'failed' }))).toEqual({ payment_id: pending.payment_id, entry_ids: [], existing: true, state: 'pending' });
    expect(await tx((c) => ledger.createInvoice(c, { ...INV, state: 'void' }))).toEqual({ invoice_id: inv.invoice_id, existing: true, state: 'issued' });
  });

  test('a charge imported as a draft is posted when the import adds it, once', async () => {
    const LINE = { ...CHARGE, source: 'clio_mirror', external_id: 'line:9' };
    const draft = await tx((c) => ledger.createDraftCharge(c, LINE));
    expect(await count('billing_ledger')).toBe(0);
    // what would be posted is what is stored: a draft that says something else is not posted under the new words
    const inv = await tx((c) => ledger.createInvoice(c, { case_id: 'C1', payer_contact_id: 7, state: 'issued', currency: 'USD' }));
    for (const over of [{ charge_date: '2026-02-02' }, { invoice_id: inv.invoice_id }, { description: 'Other words' }, { amount_minor: 1 }]) {
      expect([over, await code(tx((c) => ledger.addCharge(c, { ...LINE, ...over })))]).toEqual([over, 'BILLING_DIFFERS']);
    }
    expect(await counts()).toEqual([1, 1, 0, 0]);
    const posted = await tx((c) => ledger.addCharge(c, LINE));
    expect(posted).toEqual({ charge_id: draft.charge_id, entry_id: expect.any(Number), existing: true });
    expect(await ledger.owedOnCase(db, 'C1')).toEqual([{ currency: 'USD', owed_minor: 5000 }]);
    expect(await tx((c) => ledger.addCharge(c, LINE))).toEqual(posted);
    expect(await counts()).toEqual([1, 1, 0, 1]);
    // the longest id a charge may carry: its posting entry's id fits the column
    await tx((c) => ledger.addCharge(c, { ...LINE, external_id: 'y'.repeat(184) }));
    expect((await entries("external_id LIKE 'charge:y%'"))[0].ext).toHaveLength(191);
  });

  test('a write that is refused part-way leaves nothing, also when the caller catches the refusal and commits', async () => {
    const SRC = { source: 'clio_mirror' };
    await tx((c) => ledger.adjust(c, { ...SRC, external_id: 'charge:line:5', type: 'credit', payer_contact_id: 7, case_id: 'C1', amount_minor: 100, currency: 'USD', effective_date: '2026-01-06' }));
    await tx((c) => ledger.adjust(c, { ...SRC, external_id: 'allocation:5', type: 'credit', payer_contact_id: 7, case_id: 'C1', amount_minor: 100, currency: 'USD', effective_date: '2026-01-06' }));
    const before = await counts();
    const caught = await tx(async (c) => {
      const out = [];
      // the charge row is written, then its posting entry meets an id that is taken
      out.push(await code(ledger.addCharge(c, { ...CHARGE, ...SRC, external_id: 'line:5' })));
      // the payment row and its first entry are written, then the second entry meets an id that is taken
      out.push(await code(ledger.recordPayment(c, { ...PAYMENT, ...SRC, external_id: 'payment:5', applications: [{ amount_minor: 5, external_id: 'allocation:4' }, { amount_minor: 5, external_id: 'allocation:5' }] })));
      // a rule of the writer's own, met after the charge's draft would have been written
      out.push(await code(ledger.addCharge(c, { ...CHARGE, invoice_id: 999 })));
      await ledger.addCharge(c, { ...CHARGE, description: 'the one that goes through' });
      return out;
    });
    expect(caught).toEqual(['ER_DUP_ENTRY', 'ER_DUP_ENTRY', 'BILLING_NOT_FOUND']);
    expect(await counts()).toEqual([before[0], before[1] + 1, before[2], before[3] + 1]);
    expect((await q('SELECT description FROM billing_charges'))[0].map((r) => r.description)).toEqual(['the one that goes through']);
  });

  test('a case and a payer that do not exist are refused, and a case is stored as the case table spells it', async () => {
    const before = await counts();
    const ADJ = { type: 'credit', payer_contact_id: 7, case_id: 'C1', amount_minor: 5, currency: 'USD', effective_date: '2026-01-06' };
    for (const [what, write] of [
      ['a charge on no case', (c) => ledger.addCharge(c, { ...CHARGE, case_id: 'NOPE' })],
      ['a draft for no payer', (c) => ledger.createDraftCharge(c, { ...CHARGE, payer_contact_id: 999 })],
      ['an invoice on no case', (c) => ledger.createInvoice(c, { case_id: 'NOPE', payer_contact_id: 7, state: 'draft', currency: 'USD' })],
      ['an invoice for no payer', (c) => ledger.createInvoice(c, { payer_contact_id: 999, state: 'draft', currency: 'USD' })],
      ['a payment on no case', (c) => ledger.recordPayment(c, { ...PAYMENT, case_id: 'NOPE', state: 'failed', received_date: undefined })],
      ['a payment by no payer', (c) => ledger.recordPayment(c, { ...PAYMENT, payer_contact_id: 999, state: 'failed', received_date: undefined })],
      ['an application to no case', (c) => ledger.recordPayment(c, { ...PAYMENT, applications: [{ amount_minor: 5, case_id: 'NOPE' }] })],
      ['a credit on no case', (c) => ledger.adjust(c, { ...ADJ, case_id: 'NOPE' })],
      ['a credit for no payer', (c) => ledger.adjust(c, { ...ADJ, payer_contact_id: 999 })],
    ]) expect([what, await code(tx(write))]).toEqual([what, 'BILLING_NOT_FOUND']);
    expect(await counts()).toEqual(before);
    await tx((c) => ledger.addCharge(c, { ...CHARGE, case_id: 'c1' }));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, case_id: 'c1', applications: [{ amount_minor: 5 }, { amount_minor: 5, case_id: 'c2' }] }));
    expect([(await q('SELECT CAST(case_id AS BINARY) AS c FROM billing_charges'))[0][0].c.toString(), (await entries()).map((e) => e.c)]).toEqual(['C1', ['C1', 'C1', 'C2']]);
  });

  test('a fund not in use takes no payment; a trust fund takes money to hold, never a direct application', async () => {
    const a = await tx((c) => ledger.addCharge(c, CHARGE));
    expect(await code(tx((c) => ledger.recordPayment(c, { ...PAYMENT, fund_id: 2, applications: [{ amount_minor: 5, charge_id: a.charge_id }] })))).toBe('BILLING_TRUST');
    await q('UPDATE billing_funds SET active = 0 WHERE fund_id = 1');
    expect(await code(tx((c) => ledger.recordPayment(c, { ...PAYMENT, applications: [{ amount_minor: 5 }] })))).toBe('BILLING_FUND_INACTIVE');
    expect(await code(tx((c) => ledger.recordPayment(c, { ...PAYMENT, state: 'failed', received_date: undefined })))).toBe('BILLING_FUND_INACTIVE');
    expect(await counts()).toEqual([0, 1, 0, 1]);
  });

  test('nothing is applied to a void invoice or to an invoice of another case', async () => {
    const a = await tx((c) => ledger.addCharge(c, CHARGE));
    const inv2 = await tx((c) => ledger.createInvoice(c, { case_id: 'C2', payer_contact_id: 7, state: 'issued', currency: 'USD' }));
    const dead = await tx((c) => ledger.createInvoice(c, { case_id: 'C1', payer_contact_id: 7, state: 'issued', currency: 'USD' }));
    const open = await tx((c) => ledger.createInvoice(c, { payer_contact_id: 7, state: 'issued', currency: 'USD' }));   // an invoice with no case takes any case of its payer
    await tx((c) => ledger.setInvoiceState(c, dead.invoice_id, 'void'));
    const before = await counts();
    const ADJ = { type: 'credit', payer_contact_id: 7, case_id: 'C1', amount_minor: 5, currency: 'USD', effective_date: '2026-01-06' };
    for (const [what, write, want] of [
      ['a payment to another case\'s invoice', (c) => ledger.recordPayment(c, { ...PAYMENT, applications: [{ amount_minor: 5, invoice_id: inv2.invoice_id }] }), 'BILLING_MISMATCH'],
      ['a payment to a void invoice', (c) => ledger.recordPayment(c, { ...PAYMENT, applications: [{ amount_minor: 5, invoice_id: dead.invoice_id }] }), 'BILLING_VOID'],
      ['a credit on a void invoice', (c) => ledger.adjust(c, { ...ADJ, invoice_id: dead.invoice_id }), 'BILLING_VOID'],
      ['a credit on another case\'s invoice', (c) => ledger.adjust(c, { ...ADJ, invoice_id: inv2.invoice_id }), 'BILLING_MISMATCH'],
      ['a charge put on another case\'s invoice', (c) => ledger.setChargeInvoice(c, a.charge_id, inv2.invoice_id), 'BILLING_MISMATCH'],
      ['a charge put on a void invoice', (c) => ledger.setChargeInvoice(c, a.charge_id, dead.invoice_id), 'BILLING_VOID'],
      ['a draft on a void invoice', (c) => ledger.createDraftCharge(c, { ...CHARGE, invoice_id: dead.invoice_id }), 'BILLING_VOID'],
    ]) expect([what, await code(tx(write))]).toEqual([what, want]);
    expect(await counts()).toEqual(before);
    // a draft put on an invoice that was voided afterwards is not posted onto it
    const late = await tx((c) => ledger.createInvoice(c, { case_id: 'C1', payer_contact_id: 7, state: 'draft', currency: 'USD' }));
    const draft = await tx((c) => ledger.createDraftCharge(c, { ...CHARGE, invoice_id: late.invoice_id }));
    await tx((c) => ledger.setInvoiceState(c, late.invoice_id, 'void'));
    expect(await code(tx((c) => ledger.postCharge(c, draft.charge_id)))).toBe('BILLING_VOID');
    expect((await q('SELECT posted_at FROM billing_charges WHERE charge_id = ?', [draft.charge_id]))[0][0].posted_at).toBeNull();
    before[0] += 1; before[1] += 1;
    await tx((c) => ledger.adjust(c, { ...ADJ, invoice_id: open.invoice_id }));
    expect(await count('billing_ledger')).toBe(before[3] + 1);
  });

  test('held money is applied once per group key, an application is native, and one leg of it is not reversed alone', async () => {
    const a = await tx((c) => ledger.addCharge(c, CHARGE));
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, fund_id: 2, amount_minor: 3000, held_minor: 3000 }));
    const APPLY = { payer_contact_id: 7, case_id: 'C1', fund_id: 2, amount_minor: 1000, currency: 'USD', effective_date: '2026-01-10', charge_id: a.charge_id, group_key: 'apply-1' };
    expect(await code(tx((c) => ledger.applyHeld(c, { ...APPLY, source: 'clio_mirror', external_id: 'apply:1' })))).toBe('BILLING_INVALID');
    expect(await code(tx((c) => ledger.applyHeld(c, { ...APPLY, case_id: 'NOPE' })))).toBe('BILLING_NOT_FOUND');
    const theirs = await tx((c) => ledger.addCharge(c, { ...CHARGE, case_id: 'C2', payer_contact_id: 8 }));
    const draft = await tx((c) => ledger.createDraftCharge(c, CHARGE));
    expect(await code(tx((c) => ledger.applyHeld(c, { ...APPLY, charge_id: theirs.charge_id })))).toBe('BILLING_MISMATCH');
    expect(await code(tx((c) => ledger.applyHeld(c, { ...APPLY, charge_id: draft.charge_id })))).toBe('BILLING_NOT_POSTED');
    const made = await tx((c) => ledger.applyHeld(c, APPLY));
    expect(await code(tx((c) => ledger.applyHeld(c, APPLY)))).toBe('BILLING_DUPLICATE');   // the same call again: the money is not applied twice
    expect([await sum("account = 'held'"), await ledger.owedOnCase(db, 'C1')]).toEqual([2000, [{ currency: 'USD', owed_minor: 4000 }]]);
    for (const leg of made.entry_ids) expect(await code(tx((c) => ledger.reverseEntry(c, leg, { effective_date: '2026-01-11' })))).toBe('BILLING_TRANSFER');
    expect(await count('billing_ledger')).toBe(5);
  });

  test('what a row is given is what is stored, not a blank the relaxed mode would take', async () => {
    const inv = await tx((c) => ledger.createInvoice(c, { case_id: 'C1', payer_contact_id: 7, number: 'INV-7', state: 'issued', issued_date: '2026-01-02', due_date: '2026-02-01', currency: 'USD', attributes: { a: 1 }, created_by: 6 }), far);
    const ch = await tx((c) => ledger.createDraftCharge(c, { ...CHARGE, invoice_id: inv.invoice_id, kind: 'service', quantity: 1.5, unit_amount_minor: 20000, amount_minor: 30000, staff_user: 6, duration_minutes: 90, attributes: { b: 2 }, created_by: 6 }), far);
    const pay = await tx((c) => ledger.recordPayment(c, { ...PAYMENT, fund_id: 2, held_minor: 2000, received_at: '2026-01-05 23:30:00', created_by: 6 }), far);
    const [[i]] = await q("SELECT number, state, DATE_FORMAT(issued_date, '%Y-%m-%d') AS issued, DATE_FORMAT(due_date, '%Y-%m-%d') AS due, attributes, created_by FROM billing_invoices WHERE invoice_id = ?", [inv.invoice_id]);
    expect(i).toEqual({ number: 'INV-7', state: 'issued', issued: '2026-01-02', due: '2026-02-01', attributes: { a: 1 }, created_by: 6 });
    const [[c]] = await q("SELECT invoice_id, kind, quantity + 0 AS quantity, unit_amount_minor, amount_minor, staff_user, duration_minutes, attributes, created_by, DATE_FORMAT(charge_date, '%Y-%m-%d') AS d FROM billing_charges WHERE charge_id = ?", [ch.charge_id]);
    expect({ ...c, quantity: Number(c.quantity), unit_amount_minor: Number(c.unit_amount_minor), amount_minor: Number(c.amount_minor) })
      .toEqual({ invoice_id: inv.invoice_id, kind: 'service', quantity: 1.5, unit_amount_minor: 20000, amount_minor: 30000, staff_user: 6, duration_minutes: 90, attributes: { b: 2 }, created_by: 6, d: '2026-01-01' });
    const [[p]] = await q("SELECT case_id, driver, DATE_FORMAT(received_at, '%Y-%m-%d %H:%i:%s') AS at, created_by FROM billing_payments WHERE payment_id = ?", [pay.payment_id]);
    expect(p).toEqual({ case_id: 'C1', driver: 'manual', at: '2026-01-05 23:30:00', created_by: 6 });
    // the held entry keeps the case the money was paid for
    expect((await entries()).map((e) => [e.t, e.a, e.c, e.amt, e.fund, e.d])).toEqual([['payment', 'held', 'C1', 2000, 2, '2026-01-05']]);
  });

  test('a write is refused outside a transaction and while another runs on the same connection', async () => {
    const bare = await db.getConnection();
    try { expect(await code(ledger.addCharge(bare, CHARGE))).toBe('BILLING_NO_TX'); } finally { bare.release(); }
    expect(await counts()).toEqual([0, 0, 0, 0]);
    const both = await tx((c) => Promise.all([code(ledger.addCharge(c, CHARGE)), code(ledger.addCharge(c, { ...CHARGE, description: 'second' }))]));
    expect(both.sort()).toEqual(['BILLING_BUSY', 'NOT REFUSED']);
    expect(await counts()).toEqual([0, 1, 0, 1]);
  });

  test('a row committed by another import after this transaction began is found, compared and answered as existing', async () => {
    const SRC = { source: 'clio_mirror' };
    const facts = async (c) => {
      const inv = await ledger.createInvoice(c, { ...SRC, external_id: 'bill:1', case_id: 'C1', payer_contact_id: 7, state: 'issued', currency: 'USD' });
      const ch = await ledger.addCharge(c, { ...CHARGE, ...SRC, external_id: 'line:1', invoice_id: inv.invoice_id });
      const pay = await ledger.recordPayment(c, { ...PAYMENT, ...SRC, driver: 'clio_mirror', external_id: 'payment:1', applications: [{ amount_minor: 2000, invoice_id: inv.invoice_id, external_id: 'allocation:1' }] });
      const adj = await ledger.adjust(c, { ...SRC, external_id: 'credit:1', type: 'credit', payer_contact_id: 7, case_id: 'C1', invoice_id: inv.invoice_id, amount_minor: 100, currency: 'USD', effective_date: '2026-01-06' });
      const rev = await ledger.reverseEntry(c, adj.entry_id, { ...SRC, external_id: 'void:1', effective_date: '2026-01-07' });
      return { existing: [inv.existing, ch.existing, pay.existing, adj.existing, rev.existing], entry: ch.entry_id };
    };
    const second = await tx(async (c) => {
      await c.query('SELECT COUNT(*) FROM billing_ledger');   // this transaction's snapshot: an empty ledger
      const first = await tx(facts);                          // another import writes the same rows and commits
      expect(first.existing).toEqual([false, false, false, false, false]);
      const again = await facts(c);
      expect(again.entry).toBe(first.entry);                  // the posting entry it cannot see in its snapshot
      return again.existing;
    });
    expect(second).toEqual([true, true, true, true, true]);
    expect(await counts()).toEqual([1, 1, 1, 4]);
    // … and one that says something else is still refused, not met as a bare duplicate key
    expect(await tx(async (c) => {
      await c.query('SELECT COUNT(*) FROM billing_ledger');
      await tx((o) => ledger.addCharge(o, { ...CHARGE, ...SRC, external_id: 'line:2' }));
      return code(ledger.addCharge(c, { ...CHARGE, ...SRC, external_id: 'line:2', amount_minor: 1 }));
    })).toBe('BILLING_DIFFERS');

    // a draft this transaction saw, posted by another since: it is read again, not posted twice
    const DRAFT = { ...CHARGE, ...SRC, external_id: 'line:3' };
    await tx((c) => ledger.createDraftCharge(c, DRAFT));
    expect(await tx(async (c) => {
      await c.query('SELECT COUNT(*) FROM billing_ledger');
      const first = await tx((o) => ledger.addCharge(o, DRAFT));
      const again = await ledger.addCharge(c, DRAFT);
      return [again.existing, again.entry_id === first.entry_id, typeof again.entry_id];
    })).toEqual([true, true, 'number']);

    // held money applied by another transaction after this one began: the same key is still refused
    await tx((c) => ledger.recordPayment(c, { ...PAYMENT, fund_id: 2, held_minor: 2000 }));
    const APPLY = { payer_contact_id: 7, case_id: 'C1', fund_id: 2, amount_minor: 500, currency: 'USD', effective_date: '2026-01-10', group_key: 'apply-s' };
    expect(await tx(async (c) => {
      await c.query('SELECT COUNT(*) FROM billing_ledger');
      await tx((o) => ledger.applyHeld(o, APPLY));
      return code(ledger.applyHeld(c, APPLY));
    })).toBe('BILLING_DUPLICATE');
  });

  test('two imports of different new rows at once do not deadlock', async () => {
    const SRC = { source: 'clio_mirror' };
    const out = [];
    for (let n = 0; n < 15; n++) {
      out.push(...await Promise.all([['C1', 7], ['C2', 8]].map(([case_id, payer]) => code(tx(async (c) => {
        const inv = await ledger.createInvoice(c, { ...SRC, external_id: `bill:${n}:${case_id}`, case_id, payer_contact_id: payer, state: 'issued', currency: 'USD' });
        await ledger.addCharge(c, { ...CHARGE, ...SRC, case_id, payer_contact_id: payer, external_id: `line:${n}:${case_id}`, invoice_id: inv.invoice_id });
        await ledger.recordPayment(c, { ...PAYMENT, ...SRC, case_id, payer_contact_id: payer, external_id: `payment:${n}:${case_id}`, applications: [{ amount_minor: 5, external_id: `allocation:${n}:${case_id}` }] });
      }, db)))));
    }
    expect(out.filter((r) => r !== 'NOT REFUSED')).toEqual([]);
    expect(await counts()).toEqual([30, 30, 30, 60]);
  });

  test('the writer waits for the payer row; a lock wait that times out takes back its own call and the transaction goes on', async () => {
    const holder = await db.getConnection();
    const writer = await db.getConnection();
    try {
      await holder.beginTransaction();
      await holder.query('SELECT contact_id FROM contacts WHERE contact_id = 7 FOR UPDATE');
      await writer.query('SET SESSION innodb_lock_wait_timeout = 1');
      await writer.beginTransaction();
      await ledger.addCharge(writer, { ...CHARGE, payer_contact_id: 8, description: 'before' });
      expect(await code(ledger.addCharge(writer, { ...CHARGE, description: 'waits' }))).toBe('ER_LOCK_WAIT_TIMEOUT');
      await holder.rollback();
      await ledger.addCharge(writer, { ...CHARGE, description: 'after' });
      await writer.commit();
    } finally {
      try { await holder.rollback(); } catch (_) { /* done */ }
      try { await writer.rollback(); await writer.query('SET SESSION innodb_lock_wait_timeout = 50'); } catch (_) { /* done */ }
      holder.release(); writer.release();
    }
    expect((await q('SELECT description FROM billing_charges ORDER BY charge_id'))[0].map((r) => r.description)).toEqual(['before', 'after']);
    expect(await count('billing_ledger')).toBe(2);
  });

  test('after a deadlock nothing more is written on that connection and its transaction cannot be committed', async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const a = await db.getConnection();
    const b = await db.getConnection();
    const done = {};
    try {
      await a.beginTransaction();
      await b.beginTransaction();
      await ledger.addCharge(a, { ...CHARGE, case_id: 'C3', description: 'a early' });
      await ledger.addCharge(b, { ...CHARGE, case_id: 'C4', payer_contact_id: 8, description: 'b early' });
      await a.query("SELECT case_id FROM cases WHERE case_id = 'C1' FOR UPDATE");
      await b.query("SELECT case_id FROM cases WHERE case_id = 'C2' FOR UPDATE");
      const pa = code(ledger.addCharge(a, { ...CHARGE, case_id: 'C2', description: 'a cross' }));   // waits for b's lock on C2
      await wait(300);
      const pb = code(ledger.addCharge(b, { ...CHARGE, case_id: 'C1', payer_contact_id: 8, description: 'b cross' }));   // waits for a's lock on C1: a deadlock
      done.cross = [await pa, await pb];
      // the caller that catches and goes on, as an import does row by row
      done.late = [await code(ledger.addCharge(a, { ...CHARGE, case_id: 'C3', description: 'a late' })), await code(ledger.addCharge(b, { ...CHARGE, case_id: 'C4', payer_contact_id: 8, description: 'b late' }))];
      done.commit = [await code(a.commit()), await code(b.commit())];
    } finally {
      for (const c of [a, b]) { try { await c.rollback(); } catch (_) { /* closed */ } try { c.release(); } catch (_) { /* closed */ } }
    }
    expect([...done.cross].sort()).toEqual(['ER_LOCK_DEADLOCK', 'NOT REFUSED']);
    const victim = done.cross[0] === 'ER_LOCK_DEADLOCK' ? 0 : 1;
    expect([done.late[victim], done.late[1 - victim]]).toEqual(['BILLING_TX_LOST', 'NOT REFUSED']);
    expect([done.commit[victim] === 'NOT REFUSED', done.commit[1 - victim]]).toEqual([false, 'NOT REFUSED']);
    const who = victim === 0 ? 'b' : 'a';
    expect((await q('SELECT description FROM billing_charges ORDER BY charge_id'))[0].map((r) => r.description)).toEqual([`${who} early`, `${who} cross`, `${who} late`]);
    expect(Number((await q('SELECT COUNT(*) AS n FROM billing_charges c LEFT JOIN billing_ledger e ON e.posts_charge_id = c.charge_id WHERE c.posted_at IS NOT NULL AND e.entry_id IS NULL'))[0][0].n)).toBe(0);
    expect(await count('billing_ledger')).toBe(3);
  });

  test('an invoice\'s number and dates are set together, null clears one; nothing else of it moves, and the setter keeps the guard', async () => {
    const inv = await tx((c) => ledger.createInvoice(c, { case_id: 'C1', payer_contact_id: 7, state: 'issued', currency: 'USD', number: 'A-1', issued_date: '2026-01-02', due_date: '2026-02-01' }));
    const other = await tx((c) => ledger.createInvoice(c, { case_id: 'C1', payer_contact_id: 7, state: 'issued', currency: 'USD', number: 'A-2' }));
    const row = async (id) => (await q("SELECT number, DATE_FORMAT(issued_date, '%Y-%m-%d') AS issued, DATE_FORMAT(due_date, '%Y-%m-%d') AS due, state, case_id, payer_contact_id AS payer, currency FROM billing_invoices WHERE invoice_id = ?", [id]))[0][0];
    await tx((c) => ledger.setInvoiceDetails(c, inv.invoice_id, { number: 'A-9', issued_date: '2026-01-03', due_date: null }));
    expect(await row(inv.invoice_id)).toEqual({ number: 'A-9', issued: '2026-01-03', due: null, state: 'issued', case_id: 'C1', payer: 7, currency: 'USD' });
    expect(await row(other.invoice_id)).toMatchObject({ number: 'A-2', issued: null });
    await tx((c) => ledger.setInvoiceDetails(c, inv.invoice_id, { number: null, issued_date: null, due_date: '2026-03-01' }));
    expect(await row(inv.invoice_id)).toMatchObject({ number: null, issued: null, due: '2026-03-01' });
    // attributes are written only when given: null clears them, leaving them out keeps them
    const attrs = async () => (await q('SELECT attributes FROM billing_invoices WHERE invoice_id = ?', [inv.invoice_id]))[0][0].attributes;
    await tx((c) => ledger.setInvoiceDetails(c, inv.invoice_id, { due_date: '2026-03-01', attributes: { their_state: 'paid' } }));
    expect(await attrs()).toEqual({ their_state: 'paid' });
    expect((await q('SELECT attributes FROM billing_invoices WHERE invoice_id = ?', [other.invoice_id]))[0][0].attributes).toBeNull();
    await tx((c) => ledger.setInvoiceDetails(c, other.invoice_id, { number: 'A-2', attributes: { theirs: 1 } }));
    await tx((c) => ledger.setInvoiceDetails(c, inv.invoice_id, { due_date: '2026-03-01' }));
    expect(await attrs()).toEqual({ their_state: 'paid' });
    expect(await code(tx((c) => ledger.setInvoiceDetails(c, inv.invoice_id, { due_date: '2026-03-01', attributes: ['x'] })))).toBe('BILLING_INVALID');
    await tx((c) => ledger.setInvoiceDetails(c, inv.invoice_id, { due_date: '2026-03-01', attributes: null }));
    expect([await attrs(), await row(other.invoice_id)]).toEqual([null, expect.objectContaining({ number: 'A-2' })]);
    expect((await q('SELECT attributes FROM billing_invoices WHERE invoice_id = ?', [other.invoice_id]))[0][0].attributes).toEqual({ theirs: 1 });
    for (const [o, want] of [[{ number: 'x'.repeat(41) }, 'BILLING_INVALID'], [{ number: 7 }, 'BILLING_INVALID'], [{ issued_date: '2026-02-30' }, 'BILLING_INVALID'], [{ due_date: new Date() }, 'BILLING_INVALID'], [{ number: 'A-2' }, 'ER_DUP_ENTRY']]) {
      expect([o, await code(tx((c) => ledger.setInvoiceDetails(c, inv.invoice_id, o)))]).toEqual([o, want]);
    }
    expect(await code(tx((c) => ledger.setInvoiceDetails(c, 999, { number: 'A-3' })))).toBe('BILLING_NOT_FOUND');
    expect(await code(tx((c) => ledger.setInvoiceDetails(c, '1', { number: 'A-3' })))).toBe('BILLING_INVALID');
    const bare = await db.getConnection();
    try { expect(await code(ledger.setInvoiceDetails(bare, inv.invoice_id, { number: 'A-3' }))).toBe('BILLING_NO_TX'); } finally { bare.release(); }
    expect(await tx((c) => Promise.all([code(ledger.addCharge(c, { ...CHARGE, description: 'beside' })), code(ledger.setInvoiceDetails(c, inv.invoice_id, { number: 'A-3' }))]))).toEqual(['NOT REFUSED', 'BILLING_BUSY']);
    // a refusal after the write takes the write back, also when the caller goes on and commits
    await tx(async (c) => { await ledger.setInvoiceDetails(c, inv.invoice_id, { number: 'A-4' }); await code(ledger.setInvoiceDetails(c, inv.invoice_id, { number: 'A-2' })); });
    expect(await row(inv.invoice_id)).toMatchObject({ number: 'A-4', issued: null, due: null });
  });

  test('the three setters keep the same guard: no transaction, an overlapping call and a lost transaction are refused', async () => {
    const inv = await tx((c) => ledger.createInvoice(c, { case_id: 'C1', payer_contact_id: 7, state: 'issued', currency: 'USD' }));
    const ch = await tx((c) => ledger.addCharge(c, CHARGE));
    const pay = await tx((c) => ledger.recordPayment(c, { ...PAYMENT, state: 'pending', received_date: undefined }));
    const bare = await db.getConnection();
    try {
      expect([await code(ledger.setInvoiceState(bare, inv.invoice_id, 'void')), await code(ledger.setChargeInvoice(bare, ch.charge_id, inv.invoice_id)), await code(ledger.setPaymentState(bare, pay.payment_id, 'failed'))])
        .toEqual(['BILLING_NO_TX', 'BILLING_NO_TX', 'BILLING_NO_TX']);
    } finally { bare.release(); }
    for (const set of [(c) => ledger.setInvoiceState(c, inv.invoice_id, 'void'), (c) => ledger.setChargeInvoice(c, ch.charge_id, inv.invoice_id), (c) => ledger.setPaymentState(c, pay.payment_id, 'failed')]) {
      // beside a write that is still running on the same connection, a setter would be taken back with it if it failed
      const both = await tx((c) => Promise.all([code(ledger.addCharge(c, { ...CHARGE, description: 'beside' })), code(set(c))]));
      expect(both).toEqual(['NOT REFUSED', 'BILLING_BUSY']);
    }
    const [[now]] = await q('SELECT (SELECT state FROM billing_invoices) AS i, (SELECT invoice_id FROM billing_charges WHERE charge_id = ?) AS c, (SELECT state FROM billing_payments) AS p', [ch.charge_id]);
    expect(now).toEqual({ i: 'issued', c: null, p: 'pending' });
    // a deadlock met inside a setter loses the transaction as one met inside any other write does
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const other = await tx((c) => ledger.createInvoice(c, { case_id: 'C2', payer_contact_id: 8, state: 'issued', currency: 'USD' }));
    const a = await db.getConnection();
    const b = await db.getConnection();
    const done = {};
    try {
      await a.beginTransaction();
      await b.beginTransaction();
      await ledger.setInvoiceState(a, inv.invoice_id, 'draft');
      await ledger.setInvoiceState(b, other.invoice_id, 'draft');
      const pa = code(ledger.setInvoiceState(a, other.invoice_id, 'void'));
      await wait(300);
      const pb = code(ledger.setInvoiceState(b, inv.invoice_id, 'void'));
      done.cross = [await pa, await pb];
      done.late = [await code(ledger.setPaymentState(a, pay.payment_id, 'failed')), await code(ledger.setPaymentState(b, pay.payment_id, 'failed'))];
      done.commit = [await code(a.commit()), await code(b.commit())];
    } finally {
      for (const c of [a, b]) { try { await c.rollback(); } catch (_) { /* closed */ } try { c.release(); } catch (_) { /* closed */ } }
    }
    expect([...done.cross].sort()).toEqual(['ER_LOCK_DEADLOCK', 'NOT REFUSED']);
    const victim = done.cross[0] === 'ER_LOCK_DEADLOCK' ? 0 : 1;
    expect([done.late[victim], done.late[1 - victim], done.commit[victim] === 'NOT REFUSED', done.commit[1 - victim]]).toEqual(['BILLING_TX_LOST', 'NOT REFUSED', false, 'NOT REFUSED']);
    const states = (await q('SELECT invoice_id, state FROM billing_invoices ORDER BY invoice_id'))[0].map((r) => r.state);
    expect(states).toEqual(victim === 0 ? ['void', 'draft'] : ['draft', 'void']);   // the winner's two changes, none of the victim's
  });

  test('ledger.transaction runs the whole callback again after a deadlock, also when the callback caught it and went on', async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const runs = { a: 0, b: 0 };
    const job = (who, mine, theirs, payer) => ledger.transaction(db, async (c) => {
      runs[who] += 1;
      const caught = [];
      await ledger.addCharge(c, { ...CHARGE, case_id: mine, payer_contact_id: payer, description: `${who} first` });
      await c.query('SELECT case_id FROM cases WHERE case_id = ? FOR UPDATE', [mine]);
      if (runs[who] === 1) await wait(who === 'a' ? 100 : 400);   // both hold their own case before either reaches for the other's
      for (const d of ['cross', 'later']) caught.push(await code(ledger.addCharge(c, { ...CHARGE, case_id: d === 'cross' ? theirs : mine, payer_contact_id: payer, description: `${who} ${d}` })));
      return caught;
    });
    const [ra, rb] = await Promise.all([job('a', 'C1', 'C2', 7), job('b', 'C2', 'C1', 8)]);
    expect([ra, rb]).toEqual([['NOT REFUSED', 'NOT REFUSED'], ['NOT REFUSED', 'NOT REFUSED']]);
    expect(runs.a + runs.b).toBe(3);   // one of the two was the deadlock's victim and ran again
    expect((await q('SELECT description FROM billing_charges ORDER BY description'))[0].map((r) => r.description)).toEqual(['a cross', 'a first', 'a later', 'b cross', 'b first', 'b later']);
    expect(await count('billing_ledger')).toBe(6);
  });

  test('reversals of different entries at once do not deadlock; one committed after this transaction began is met as already reversed', async () => {
    const made = [];
    for (let n = 0; n < 30; n++) made.push(await tx((c) => ledger.adjust(c, { type: 'credit', payer_contact_id: n % 2 ? 7 : 8, case_id: n % 2 ? 'C1' : 'C2', amount_minor: 5, currency: 'USD', effective_date: '2026-01-06' })));
    const out = [];
    for (let n = 0; n < 30; n += 2) {
      out.push(...await Promise.all([made[n], made[n + 1]].map((m) => code(tx(async (c) => {
        const r = await ledger.reverseEntry(c, m.entry_id, { effective_date: '2026-01-07' });
        await new Promise((res) => setTimeout(res, 5));
        return r;
      })))));
    }
    expect(out.filter((r) => r !== 'NOT REFUSED')).toEqual([]);
    const one = await tx((c) => ledger.adjust(c, { type: 'credit', payer_contact_id: 7, case_id: 'C1', amount_minor: 5, currency: 'USD', effective_date: '2026-01-06' }));
    expect(await tx(async (c) => {
      await c.query('SELECT COUNT(*) FROM billing_ledger');
      await tx((o) => ledger.reverseEntry(o, one.entry_id, { effective_date: '2026-01-07' }));
      return code(ledger.reverseEntry(c, one.entry_id, { effective_date: '2026-01-08' }));
    })).toBe('BILLING_ALREADY_REVERSED');
    expect(await count('billing_ledger')).toBe(62);
  });

  test('a case with any billing row is not merged into another, in the preview or with force; kept as the survivor, it is merged into and keeps its balance', async () => {
    const caseService = require('../services/caseService');
    expect(await ledger.caseHasBilling(db, 'C3')).toBe(false);
    for (const [table, write] of [
      ['billing_invoices', (c) => ledger.createInvoice(c, { case_id: 'C3', payer_contact_id: 7, state: 'draft', currency: 'USD' })],
      ['billing_charges', (c) => ledger.createDraftCharge(c, { ...CHARGE, case_id: 'C3' })],
      ['billing_payments', (c) => ledger.recordPayment(c, { ...PAYMENT, case_id: 'C3', state: 'failed', received_date: undefined })],
      ['billing_ledger', (c) => ledger.adjust(c, { type: 'credit', payer_contact_id: 7, case_id: 'C3', amount_minor: 5, currency: 'USD', effective_date: '2026-01-06' })],
    ]) {
      await expect(tx(async (c) => { await write(c); throw new Error('undo'); })).rejects.toThrow('undo');
      expect([table, await ledger.caseHasBilling(db, 'C3')]).toEqual([table, false]);
      const conn = await db.getConnection();
      try {
        await conn.beginTransaction();
        await write(conn);
        const [[seen]] = await conn.query(`SELECT COUNT(*) AS n FROM ${table} WHERE case_id = 'C3'`);
        expect([table, Number(seen.n), await ledger.caseHasBilling(conn, 'C3'), await ledger.caseHasBilling(conn, 'C3', { lock: true })]).toEqual([table, 1, true, true]);
      } finally { await conn.rollback(); conn.release(); }
    }
    await tx((c) => ledger.addCharge(c, CHARGE));   // C1 has billing, C2 has none
    for (const opts of [{}, { dryRun: true }, { force: true }, { dryRun: true, force: true }]) {
      expect([opts, await code(caseService.mergeCases(db, 'C2', 'C1', opts))]).toEqual([opts, 'MERGE_BILLING']);
    }
    expect(await count('cases')).toBe(4);
    // the other way round the merge runs to its end: C2 is gone, C1 and what is owed on it are as they were
    await caseService.mergeCases(db, 'C1', 'C2', { force: true });
    expect([(await q('SELECT case_id FROM cases ORDER BY case_id'))[0].map((r) => r.case_id), await ledger.owedOnCase(db, 'C1')]).toEqual([['C1', 'C3', 'C4'], [{ currency: 'USD', owed_minor: 5000 }]]);
  });

  test('a merge and a billing write at the same moment: the case is kept with its billing, or the write finds no case — never billing on a deleted case', async () => {
    const caseService = require('../services/caseService');
    const real = ledger.caseHasBilling;
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const stranded = async (id) => [Number((await q('SELECT COUNT(*) AS n FROM cases WHERE case_id = ?', [id]))[0][0].n), await real(db, id)];
    const spy = jest.spyOn(ledger, 'caseHasBilling');
    try {
      // 1. a charge is committed after the merge's first look and before its transaction
      spy.mockImplementation(async (d, i, o) => {
        const seen = await real(d, i, o);
        if (!o || !o.lock) await tx((c) => ledger.addCharge(c, { ...CHARGE, case_id: 'C4' }));
        return seen;
      });
      expect(await code(caseService.mergeCases(db, 'C3', 'C4', { force: true }))).toBe('MERGE_BILLING');
      expect(await stranded('C4')).toEqual([1, true]);

      // 2. a write that holds the case and has written nothing yet when the merge begins: the merge waits for it
      spy.mockImplementation(real);
      const writer = await db.getConnection();
      let merging;
      try {
        await writer.beginTransaction();
        await writer.query("SELECT case_id FROM cases WHERE case_id = 'C2' FOR SHARE");   // the writer's first statement on a case
        merging = code(caseService.mergeCases(db, 'C3', 'C2', { force: true }));
        await wait(400);
        await ledger.addCharge(writer, { ...CHARGE, case_id: 'C2' });
        await writer.commit();
      } finally { writer.release(); }
      expect(await merging).toBe('MERGE_BILLING');
      expect(await stranded('C2')).toEqual([1, true]);

      // 3. a write that begins while the merge holds the case waits, and finds the case gone
      await q("INSERT INTO cases (case_id) VALUES ('C5'), ('C6')");
      let writing;
      spy.mockImplementation(async (d, i, o) => {
        const seen = await real(d, i, o);
        if (o && o.lock) { writing = code(tx((c) => ledger.addCharge(c, { ...CHARGE, case_id: 'C6' }))); await wait(400); }
        return seen;
      });
      await caseService.mergeCases(db, 'C5', 'C6', { force: true });
      expect(await writing).toBe('BILLING_NOT_FOUND');
      expect(await stranded('C6')).toEqual([0, false]);
    } finally { spy.mockRestore(); }
  });
});
