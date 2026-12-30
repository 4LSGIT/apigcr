// services/billing/clioMirror.js
//
// The `clio_mirror` import: Clio's bills, their line items and the money
// allocated to them, copied into the billing tables through the one writer
// (services/billing/ledger.js). Read-only towards Clio; it makes no HTTP call
// itself — scripts/billingClioFetch.js fetches, scripts/billingClioImport.js
// hands the rows in.
//
// It mirrors, it does not decide:
//   - a bill is one invoice, a line item one posted charge, an allocation of a
//     payment one payment with one application, an allocation of a credit memo
//     one credit, a voided allocation the reversal of its entry;
//   - a matter is a case and a client is a contact only through the ids the
//     firm stored (cases.cf_clio_matter, contacts.cf_clio_id). A bill whose
//     matter or client is on no row, or on more than one, is LISTED and left
//     out — never guessed;
//   - a bill that says something else than what was imported before
//     (BILLING_DIFFERS) is LISTED and left as it is stored — never corrected;
//   - where what the ledger derives for an invoice is not what Clio says is
//     due, the invoice is LISTED. Both figures stand.
//
// One bill is one transaction (ledger.transaction): the writer holds the case
// and the payer rows until commit, and staff are working on them.
//
// Repeatable: every row carries source `clio_mirror` and an external id with
// its kind in front — bill:<id>, line:<id>, payment:<payment id>:<allocation id>,
// allocation:<id>, allocation_void:<id> (and charge:line:<id>, the writer's own, on a posting
// entry). A second run writes only what Clio has gained since.

'use strict';

const ledger = require('./ledger');
const dbLock = require('../../lib/dbLock');

const SOURCE = 'clio_mirror';
const CURRENCY = 'USD';   // Clio Manage bills in the account's one currency; a second currency is a new slice
const FUND = { code: 'clio', label: 'Clio (bank account not recorded)', kind: 'other' };
const KINDS = { Service: 'service', Expense: 'expense' };
const LOCK_BASE = 'billing_clio_import';   // one import writes at a time; lib/dbLock names the lock per database

function fail(message) {
  const err = new Error(message);
  err.code = 'CLIO_MIRROR_DATA';
  return err;
}

/** Clio's decimal amount → whole minor units; a figure finer than a cent is not rounded away. */
function cents(what, v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw fail(`${what}: a number is expected`);
  const n = Math.round(v * 100);
  if (Math.abs(v * 100 - n) > 1e-6) throw fail(`${what}: ${v} is finer than a cent`);
  return n;
}
/** The calendar date at the start of a Clio date or timestamp, as it is written (an office-local date). */
function dayOf(what, v, { optional = false } = {}) {
  if ((v === null || v === undefined) && optional) return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) throw fail(`${what}: a date is expected`);
  return v.slice(0, 10);
}
/** The first `max` characters, never ending on half of a character pair (it would be stored as another character and the next run would differ). */
function cut(s, max) {
  const t = s.slice(0, max);
  const last = t.charCodeAt(t.length - 1);
  // and half a pair Clio itself sent is the replacement character here, as the database would store it
  return (last >= 0xd800 && last <= 0xdbff ? t.slice(0, -1) : t).toWellFormed();
}
const numberOf = (b) => (b.number === null || b.number === undefined || String(b.number).trim() === '' ? null : String(b.number));
const one = (list) => (Array.isArray(list) && list.length === 1 ? list[0] : null);
const group = (rows, key) => {
  const m = new Map();
  for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
  return m;
};

/**
 * What the import would write, from Clio's rows alone. Pure.
 *
 * @param {{ bills: object[], lineItems: object[], allocations: object[] }} data
 * @param {{ caseByMatter: Map<string, string[]>, contactByClient: Map<string, number[]> }} maps
 * @returns {{ bills: object[], skipped: { bill_id, number, reason }[], loose: { lines: number, allocations: number } }}
 */
function plan(data, maps) {
  const lines = group(data.lineItems, (x) => x.bill && x.bill.id);
  const allocs = group(data.allocations, (a) => a.bill && a.bill.id);
  const bills = [];
  const skipped = [];
  const known = new Set(data.bills.map((b) => b.id));
  // rows that are on no bill of this export (time not yet billed, money not allocated to a bill): counted, not written
  const loose = { lines: data.lineItems.filter((x) => !x.bill || !known.has(x.bill.id)).length, allocations: data.allocations.filter((a) => !a.bill || !known.has(a.bill.id)).length };
  for (const b of [...data.bills].sort((x, y) => x.id - y.id)) {
    const skip = (reason) => skipped.push({ bill_id: b.id, number: numberOf(b), reason });
    const matter = one(b.matters);
    if (!matter) { skip(`the bill names ${(b.matters || []).length} matters`); continue; }
    if (!b.client || !b.client.id) { skip('the bill names no client'); continue; }
    const cases = maps.caseByMatter.get(String(matter.id)) || [];
    const contacts = maps.contactByClient.get(String(b.client.id)) || [];
    if (cases.length !== 1) { skip(cases.length ? `matter ${matter.id} is on ${cases.length} cases` : `matter ${matter.id} is on no case`); continue; }
    if (contacts.length !== 1) { skip(contacts.length ? `client ${b.client.id} is on ${contacts.length} contacts` : `client ${b.client.id} is on no contact`); continue; }
    const dead = b.state === 'void' || b.state === 'deleted';
    // a draft or a bill awaiting approval is not owed yet: it is imported once Clio has issued it
    if (!dead && b.state !== 'awaiting_payment' && b.state !== 'paid') { skip(`the bill is ${b.state} in Clio`); continue; }
    const mine = lines.get(b.id) || [];
    const money = allocs.get(b.id) || [];
    const what = `bill ${b.id}`;
    bills.push({
      bill_id: b.id,
      case_id: cases[0],
      payer_contact_id: contacts[0],
      state: dead ? 'void' : 'issued',
      // a void bill keeps no number here: Clio may give its number to another bill, and the number is unique
      number: dead ? null : numberOf(b),
      issued_date: dayOf(`${what} issued_at`, b.issued_at, { optional: true }),
      due_date: dayOf(`${what} due_at`, b.due_at, { optional: true }),
      // a void bill's figures are not used: nothing of it is owed here
      clio: { state: b.state, number: numberOf(b), total_minor: dead ? null : cents(`${what} total`, b.total), due_minor: dead ? null : cents(`${what} due`, b.due) },
      // a void bill's lines are not owed and nothing is allocated to it: they are counted, not written
      left_out: dead ? { lines: mine.length, allocations: money.length } : { lines: mine.filter((x) => x.type !== 'ActivityLineItem').length, allocations: 0 },
      lines: dead ? [] : mine.filter((x) => x.type === 'ActivityLineItem').sort((x, y) => x.id - y.id).map((x) => ({
        id: x.id,
        kind: KINDS[x.kind] || 'fee',
        description: typeof x.description === 'string' ? cut(x.description, 500) : '',
        quantity: typeof x.quantity === 'number' && Number.isFinite(x.quantity) ? Math.round(x.quantity * 1e4) / 1e4 : 1,
        unit_amount_minor: typeof x.price === 'number' && Number.isFinite(x.price) ? Math.round(x.price * 100) : null,
        amount_minor: cents(`line ${x.id} total`, x.total),
        charge_date: dayOf(`line ${x.id} date`, x.date),
      })),
      allocations: dead ? [] : [...money].sort((x, y) => x.id - y.id).map((a) => {
        const type = a.parent && a.parent.type;
        if (type !== 'Payment' && type !== 'CreditMemo') throw fail(`allocation ${a.id}: a parent of type ${type} is not known`);
        const amount = cents(`allocation ${a.id} amount`, a.amount);
        if (amount <= 0) throw fail(`allocation ${a.id}: an amount of ${a.amount} is not known`);
        return {
          id: a.id, parent: type, parent_id: a.parent.id, amount_minor: amount, date: dayOf(`allocation ${a.id} date`, a.date),
          description: typeof a.description === 'string' && a.description.trim() !== '' ? cut(a.description, 500) : null,
          voided_date: dayOf(`allocation ${a.id} voided_at`, a.voided_at, { optional: true }),
        };
      }),
    });
  }
  return { bills, skipped, loose };
}

/**
 * The fund Clio's money is recorded in: Clio's API does not say which bank account an allocation was paid into.
 * The one row the import writes itself (the writer has no fund function); `run` lets one import write at a time.
 */
async function fundId(conn) {
  const [rows] = await conn.query('SELECT fund_id, kind, currency FROM billing_funds WHERE code = ?', [FUND.code]);
  if (rows[0]) return Number(rows[0].fund_id);
  const [r] = await conn.query('INSERT INTO billing_funds (code, label, kind, currency) VALUES (?, ?, ?, ?)', [FUND.code, FUND.label, FUND.kind, CURRENCY]);
  return Number(r.insertId);
}

/**
 * One bill, inside the caller's transaction (ledger.transaction).
 * @returns {{ invoice_id, wrote: { invoice, charges, payments, credits, reversals }, derived_minor }}
 */
async function importBill(conn, f) {
  const SRC = { source: SOURCE };
  const who = { case_id: f.case_id, payer_contact_id: f.payer_contact_id };
  const wrote = { invoice: 0, charges: 0, payments: 0, credits: 0, reversals: 0 };
  const details = { number: f.number, issued_date: f.issued_date, due_date: f.due_date };

  const attributes = { clio_state: f.clio.state, clio_number: f.clio.number };
  const inv = await ledger.createInvoice(conn, { ...SRC, external_id: `bill:${f.bill_id}`, ...who, ...details, state: f.state, currency: CURRENCY, attributes });
  if (inv.existing) {
    // what Clio may have given or changed since: the number and dates of a bill, its state there, and whether it stands
    await ledger.setInvoiceDetails(conn, inv.invoice_id, { ...details, attributes });
    if (inv.state !== f.state) await ledger.setInvoiceState(conn, inv.invoice_id, f.state);
  } else wrote.invoice = 1;

  for (const x of f.lines) {
    const made = await ledger.addCharge(conn, {
      ...SRC, external_id: `line:${x.id}`, ...who, invoice_id: inv.invoice_id, kind: x.kind, description: x.description,
      quantity: x.quantity, unit_amount_minor: x.unit_amount_minor, amount_minor: x.amount_minor, currency: CURRENCY, charge_date: x.charge_date,
    });
    if (!made.existing) wrote.charges += 1;
  }

  const fund = f.allocations.some((a) => a.parent === 'Payment') ? await fundId(conn) : null;
  for (const a of f.allocations) {
    const ext = `allocation:${a.id}`;
    let payment = null;
    if (a.parent === 'Payment') {
      payment = await ledger.recordPayment(conn, {
        // one row per allocation: a Clio payment split over two bills, or voided and allocated again, is two rows that name it
        ...SRC, external_id: `payment:${a.parent_id}:${a.id}`, ...who, fund_id: fund, amount_minor: a.amount_minor, currency: CURRENCY, state: 'succeeded', driver: SOURCE,
        received_date: a.date, attributes: a.description === null ? { clio_payment_id: a.parent_id } : { clio_payment_id: a.parent_id, description: a.description },
        applications: [{ amount_minor: a.amount_minor, invoice_id: inv.invoice_id, external_id: ext }],
      });
      if (!payment.existing) wrote.payments += 1;
    } else {
      const made = await ledger.adjust(conn, { ...SRC, external_id: ext, type: 'credit', ...who, invoice_id: inv.invoice_id, amount_minor: a.amount_minor, currency: CURRENCY, effective_date: a.date, memo: a.description });
      if (!made.existing) wrote.credits += 1;
    }
    if (a.voided_date !== null) {
      const [[entry]] = await conn.query('SELECT entry_id FROM billing_ledger WHERE source = ? AND external_id = ? AND external_rev = 0', [SOURCE, ext]);
      const back = await ledger.reverseEntry(conn, Number(entry.entry_id), { ...SRC, external_id: `allocation_void:${a.id}`, effective_date: a.voided_date });
      if (!back.existing) wrote.reversals += 1;
      if (payment && payment.state !== 'voided') await ledger.setPaymentState(conn, payment.payment_id, 'voided');
    }
  }

  const [[sum]] = await conn.query("SELECT COALESCE(SUM(amount_minor), 0) AS due FROM billing_ledger WHERE invoice_id = ? AND account = 'receivable'", [inv.invoice_id]);
  return { invoice_id: inv.invoice_id, wrote, derived_minor: Number(sum.due) };
}

/**
 * The invoices this import stored that the plan does not cover and that still
 * stand here: a bill gone from Clio's export, back to a draft there, or whose
 * matter or client link was lost. They are listed — nothing is done to them.
 */
async function storedNotPlanned(db, planned) {
  const [rows] = await db.query("SELECT external_id, number, case_id FROM billing_invoices WHERE source = ? AND state <> 'void' ORDER BY invoice_id", [SOURCE]);
  const covered = new Set(planned.bills.map((b) => `bill:${b.bill_id}`));
  const why = new Map(planned.skipped.map((s) => [`bill:${s.bill_id}`, s.reason]));
  return rows.filter((r) => !covered.has(r.external_id)).map((r) => ({
    bill_id: Number(String(r.external_id).slice(5)), number: r.number, case_id: r.case_id, reason: why.get(r.external_id) || 'the bill is not in this export',
  }));
}

/**
 * The invoices this import stored that are void and still have entries in the
 * ledger: bills Clio voided after they were imported. Their charges and money
 * still count in the sums (ref/plans.md). Listed whatever the entries add up
 * to, and whether or not the bill is in the export.
 */
async function voidWithEntries(db) {
  const [rows] = await db.query(
    "SELECT i.external_id, i.case_id, i.attributes, COUNT(*) AS entries, SUM(CASE WHEN l.account = 'receivable' THEN l.amount_minor ELSE 0 END) AS owed "
    + "FROM billing_invoices i JOIN billing_ledger l ON l.invoice_id = i.invoice_id WHERE i.source = ? AND i.state = 'void' GROUP BY i.invoice_id, i.external_id, i.case_id, i.attributes ORDER BY i.invoice_id", [SOURCE]);
  return rows.map((r) => {
    const a = typeof r.attributes === 'string' ? JSON.parse(r.attributes) : r.attributes;
    return { bill_id: Number(String(r.external_id).slice(5)), number: (a && a.clio_number) || null, case_id: r.case_id, entries: Number(r.entries), derived_minor: Number(r.owed) };
  });
}

/**
 * Import every planned bill, each in its own transaction. A bill that is
 * refused is listed with the reason and nothing of it is written; the rest
 * go on. One import writes at a time (a named lock on its own connection):
 * a second one beside it would read what is stored from an older snapshot.
 * The pool therefore needs two connections: with one, the work waits for ever.
 *
 * @returns {{ imported, wrote, changed: [], failed: [], differing: [] }}
 *   changed: stored bills Clio now tells differently (BILLING_DIFFERS) — left as stored;
 *   failed: any other refusal, and a bill that is not stored at all; differing: imported, and the ledger's figure is not Clio's.
 */
async function run(db, planned, { onBill = null } = {}) {
  const out = { imported: 0, wrote: { invoice: 0, charges: 0, payments: 0, credits: 0, reversals: 0 }, changed: [], failed: [], differing: [] };
  const guard = await db.getConnection();
  let lock = null;
  let spoiled = false;
  try {
    try {
      lock = await dbLock.acquire(guard, LOCK_BASE, 0);
    } catch (err) {
      spoiled = true;   // the statement may have been applied: this connection is not given back
      throw err;
    }
    if (!lock.granted) {
      const err = new Error('another Clio import is writing to this database');
      err.code = 'CLIO_MIRROR_BUSY';
      throw err;
    }
    const attempt = async (f) => {
      try {
        const r = await ledger.transaction(db, (conn) => importBill(conn, f));
        return { r };
      } catch (err) { return { err }; }
    };
    let again = [];
    const settle = async (f, { r, err }) => {
      const label = { bill_id: f.bill_id, number: f.clio.number, case_id: f.case_id };
      if (r) {
        out.imported += 1;
        for (const k of Object.keys(out.wrote)) out.wrote[k] += r.wrote[k];
        const expected = f.state === 'void' ? 0 : f.clio.due_minor;
        if (r.derived_minor !== expected) out.differing.push({ ...label, clio_due_minor: expected, derived_minor: r.derived_minor });
        return;
      }
      const row = { ...label, code: (err && err.code) || 'ERROR', reason: String((err && err.message) || err).slice(0, 300) };
      let differs = Boolean(err && err.code === 'BILLING_DIFFERS');
      if (differs) {
        // "left as stored" is only true of a bill that is stored
        const [[stored]] = await db.query('SELECT COUNT(*) AS n FROM billing_invoices WHERE source = ? AND external_id = ?', [SOURCE, `bill:${f.bill_id}`]);
        differs = Number(stored.n) > 0;
      }
      (differs ? out.changed : out.failed).push(row);
    };
    for (const f of planned.bills) {
      const res = await attempt(f);
      // a number another bill still holds here: that bill may give it up later in this run (voided, renumbered)
      if (res.err && res.err.code === 'ER_DUP_ENTRY') again.push(f);
      else await settle(f, res);
      if (onBill) onBill(f);
    }
    // tried again for as long as a pass frees a number; what is left is refused
    for (;;) {
      const still = [];
      const tried = [];
      for (const f of again) {
        const res = await attempt(f);
        if (res.err && res.err.code === 'ER_DUP_ENTRY') { still.push(f); tried.push(res); } else await settle(f, res);
      }
      if (still.length === again.length || still.length === 0) {
        for (let i = 0; i < still.length; i++) await settle(still[i], tried[i]);
        break;
      }
      again = still;
    }
  } finally {
    // a release that fails leaves the lock on a live connection: closing the connection is what frees it
    await dbLock.release(guard, lock).catch(() => { spoiled = true; });
    if (spoiled) guard.destroy(); else guard.release();
  }
  return out;
}

module.exports = { SOURCE, FUND, plan, importBill, run, storedNotPlanned, voidWithEntries, cents, dayOf };
