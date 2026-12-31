// services/billing/reader.js
//
// What one case's billing says, for a screen. Reads only; the writer is
// services/billing/ledger.js.
//
// Balances are derived here as everywhere: what is owed is the sum of the
// `receivable` entries, what is held the sum of the `held` entries, and the
// two are never added. One rule is this reader's own: entries that name a
// VOID invoice are left out of what is owed and shown beside that invoice
// instead. A bill voided in another system after it was imported keeps its
// entries (ref/BILLING_DESIGN.md, the Clio import), and counting them would
// show a bill twice once it is issued again.
//
// Held money is kept per payer and fund; the case on a held entry is a note
// (the writer's rule). `held_minor` here is the held entries that name this
// case: money deposited on one case and used on another reads as held on the
// first and as a negative on the second. A screen that must say what a payer
// has on deposit asks per payer, not here.

'use strict';

const num = (v) => Number(v || 0);
const obj = (v) => { if (typeof v !== 'string') return v || null; try { return JSON.parse(v); } catch (_) { return null; } };

function notFound() {
  const err = new Error('Case not found');
  err.status = 404;
  return err;
}

const key = (v) => (v === null || v === undefined ? null : `${v}`);

// How entries are read, for every reader here: which invoice an entry counts
// on, and whether it is a charge's posting (or the taking back of one).
function reading(entries, chargeRows) {
  const entryById = new Map(entries.map((e) => [key(e.entry_id), e]));
  const chargeById = new Map(chargeRows.map((c) => [key(c.charge_id), c]));
  const reversed = new Set(entries.filter((e) => e.reverses_entry_id !== null).map((e) => key(e.reverses_entry_id)));
  // What an entry is about is what the entry it reverses is about.
  const about = (e) => (e.reverses_entry_id !== null && entryById.get(key(e.reverses_entry_id))) || e;
  // The invoice an entry counts on: its charge's invoice AS IT IS NOW (a charge
  // can be put on an invoice, or moved, after it was posted, and an application
  // may name a charge alone), else the invoice the entry names.
  const invoiceOf = (e) => {
    const t = about(e);
    const charge = chargeById.get(key(t.posts_charge_id !== null ? t.posts_charge_id : t.charge_id));
    return key(charge ? charge.invoice_id : t.invoice_id);
  };
  const posts = (e) => about(e).posts_charge_id !== null;
  return { reversed, invoiceOf, posts };
}

/**
 * @param {object} db      a pool on the tenant's schema
 * @param {string} caseId
 * @returns {Promise<{ case_id, totals: [], invoices: [], charges: [], payments: [], imported: object|null }>}
 * @throws 404 (err.status) for a case that does not exist
 */
async function caseBilling(db, caseId) {
  if (typeof caseId !== 'string' || caseId === '' || caseId.length > 20) throw notFound();
  const [[kase]] = await db.query('SELECT case_id FROM cases WHERE case_id = ?', [caseId]);
  if (!kase) throw notFound();
  const id = kase.case_id;

  // Every entry of the case, once: all sums are made from these rows here, so
  // each figure on the screen is the same reading of the same entries.
  const [entries] = await db.query(
    "SELECT entry_id, account, amount_minor, currency, invoice_id, charge_id, posts_charge_id, payment_id, reverses_entry_id, source, DATE_FORMAT(effective_date, '%Y-%m-%d') AS day "
    + 'FROM billing_ledger WHERE case_id = ? ORDER BY entry_id', [id]);
  const [chargeRows] = await db.query(
    "SELECT charge_id, invoice_id, kind, description, quantity + 0 AS quantity, amount_minor, currency, DATE_FORMAT(charge_date, '%Y-%m-%d') AS charge_date, posted_at IS NOT NULL AS posted, source "
    + 'FROM billing_charges WHERE case_id = ? ORDER BY charge_date, charge_id', [id]);

  const { reversed, invoiceOf, posts } = reading(entries, chargeRows);

  // The invoices of the case, and any other invoice its entries count on (an
  // invoice may hold no case of its own).
  const named = [...new Set(entries.map(invoiceOf).concat(chargeRows.map((c) => key(c.invoice_id))).filter((v) => v !== null))];
  const [invoiceRows] = await db.query(
    "SELECT i.invoice_id, i.number, i.state, DATE_FORMAT(i.issued_date, '%Y-%m-%d') AS issued_date, DATE_FORMAT(i.due_date, '%Y-%m-%d') AS due_date, "
    + 'i.currency, i.source, i.attributes, i.payer_contact_id, c.contact_fname, c.contact_lname '
    + `FROM billing_invoices i LEFT JOIN contacts c ON c.contact_id = i.payer_contact_id WHERE i.case_id = ?${named.length ? ' OR i.invoice_id IN (?)' : ''} `
    + 'ORDER BY i.issued_date IS NULL, i.issued_date, i.invoice_id', named.length ? [id, named] : [id]);
  const paymentIds = [...new Set(entries.map((e) => key(e.payment_id)).filter((v) => v !== null))];
  const [paymentRows] = await db.query(
    "SELECT p.payment_id, p.kind, p.state, p.amount_minor, p.currency, DATE_FORMAT(p.received_at, '%Y-%m-%dT%H:%i:%sZ') AS received_at, "
    + 'p.method_kind, p.method_brand, p.method_last4, p.failure_category, p.attributes, p.source, f.label AS fund_label '
    + `FROM billing_payments p LEFT JOIN billing_funds f ON f.fund_id = p.fund_id WHERE p.case_id = ?${paymentIds.length ? ' OR p.payment_id IN (?)' : ''}`,
    paymentIds.length ? [id, paymentIds] : [id]);

  const invoiceById = new Map(invoiceRows.map((i) => [key(i.invoice_id), i]));
  const isVoid = (invoiceKey) => invoiceKey !== null && (invoiceById.get(invoiceKey) || {}).state === 'void';
  const numberOf = (invoiceKey) => {
    const i = invoiceById.get(invoiceKey);
    return i ? (i.number || (obj(i.attributes) || {}).clio_number || null) : null;
  };

  const totals = new Map();
  const total = (currency) => { if (!totals.has(currency)) totals.set(currency, { currency, owed_minor: 0, held_minor: 0, not_counted_minor: 0 }); return totals.get(currency); };
  const perInvoice = new Map();   // invoice → { charged, balance, entries }
  const perPayment = new Map();   // payment → { day, applied, held, on: Set(invoice), live: entries not on a void invoice }
  for (const e of entries) {
    const amount = num(e.amount_minor);
    const inv = invoiceOf(e);
    const dead = isVoid(inv);
    if (e.account === 'held') total(e.currency).held_minor += amount;
    else if (dead) total(e.currency).not_counted_minor += amount;
    else total(e.currency).owed_minor += amount;
    if (e.account !== 'held' && inv !== null) {
      if (!perInvoice.has(inv)) perInvoice.set(inv, { charged: 0, balance: 0, entries: 0 });
      const s = perInvoice.get(inv);
      s.balance += amount;
      s.entries += 1;
      if (posts(e)) s.charged += amount;   // a charge and its reversal: a charge taken back was never paid
    }
    if (e.payment_id !== null) {
      const k = key(e.payment_id);
      if (!perPayment.has(k)) perPayment.set(k, { day: null, applied: 0, held: 0, on: new Set(), entries: 0, live: 0 });
      const p = perPayment.get(k);
      if (e.day !== null && (p.day === null || e.day < p.day)) p.day = e.day;   // the earliest: a later reversal does not move the day it was paid
      if (e.account === 'held') p.held += amount;
      else {
        p.applied -= amount;
        p.entries += 1;
        if (!dead) p.live += 1;
        if (inv !== null) p.on.add(numberOf(inv) || `#${inv}`);
      }
    }
  }

  const invoices = invoiceRows.map((i) => {
    const s = perInvoice.get(key(i.invoice_id)) || { charged: 0, balance: 0, entries: 0 };
    const a = obj(i.attributes) || {};
    return {
      invoice_id: num(i.invoice_id),
      number: i.number || null,
      // the number the other system knows it by, when it holds none here (a void bill keeps no number)
      other_number: i.number ? null : (a.clio_number || null),
      state: i.state,
      issued_date: i.issued_date,
      due_date: i.due_date,
      currency: i.currency,
      source: i.source,
      payer: { contact_id: num(i.payer_contact_id), name: [i.contact_fname, i.contact_lname].filter(Boolean).join(' ') || null },
      charged_minor: s.charged,
      paid_minor: s.charged - s.balance,      // everything else that lowered it: payments, credits, write-offs, less what was reversed
      balance_minor: s.balance,
      entries: s.entries,
      counted: i.state !== 'void',            // false: its entries are not in what is owed
    };
  });

  const day = (p) => (perPayment.get(key(p.payment_id)) || {}).day || null;
  const order = (p) => day(p) || (p.received_at || '').slice(0, 10) || '9999';
  const payments = paymentRows.slice().sort((a, b) => order(a).localeCompare(order(b)) || num(a.payment_id) - num(b.payment_id)).map((p) => {
    const s = perPayment.get(key(p.payment_id)) || { applied: 0, held: 0, on: new Set(), entries: 0, live: 0 };
    return {
      payment_id: num(p.payment_id), kind: p.kind, state: p.state, amount_minor: num(p.amount_minor), currency: p.currency,
      // the day money moved is its entries' day; a payment row holds a moment only when one was given
      received_date: day(p), received_at: p.received_at,
      applied_minor: s.applied, held_minor: s.held,   // of it, on THIS case
      method: [p.method_brand || p.method_kind, p.method_last4 ? `…${p.method_last4}` : null].filter(Boolean).join(' ') || null,
      failure_category: p.failure_category, note: (obj(p.attributes) || {}).description || null, fund: p.fund_label, source: p.source,
      applied_to: [...s.on],
      counted: !(s.entries > 0 && s.live === 0),   // false: everything it paid here is on void invoices
    };
  });

  const charges = chargeRows.map((c) => {
    const posting = entries.find((e) => e.posts_charge_id !== null && key(e.posts_charge_id) === key(c.charge_id));
    const taken = !!posting && reversed.has(key(posting.entry_id));
    return {
      charge_id: num(c.charge_id), invoice_id: c.invoice_id === null ? null : num(c.invoice_id), invoice_number: numberOf(key(c.invoice_id)),
      kind: c.kind, description: c.description, quantity: num(c.quantity), amount_minor: num(c.amount_minor), currency: c.currency, charge_date: c.charge_date,
      posted: !!c.posted, reversed: taken, counted: !!c.posted && !taken && !isVoid(key(c.invoice_id)), source: c.source,
    };
  });

  // Rows copied from another system are as old as its last import. The time is
  // the newest copied ledger row of the whole tenant: a run that found nothing
  // new leaves it where it was, so it is a floor, not the time of the last run.
  let imported = null;
  if ([invoiceRows, chargeRows, paymentRows, entries].some((rows) => rows.some((r) => r.source !== 'native'))) {
    const [[last]] = await db.query("SELECT DATE_FORMAT(MAX(created_at), '%Y-%m-%dT%H:%i:%sZ') AS at FROM billing_ledger WHERE source = 'clio_mirror'");
    imported = { source: 'clio_mirror', newest_row_at: last ? last.at : null };
  }

  return { case_id: id, totals: [...totals.values()].sort((a, b) => a.currency.localeCompare(b.currency)), invoices, charges, payments, imported };
}

const FIELD = /^[A-Za-z0-9_]{1,64}$/;

/**
 * TEMPORARY (ref/plans.md, billing arc): every case and payer that has
 * billing, with what was charged, paid and is owed, read as caseBilling reads
 * one case (void invoices left out). For the firm's bookkeeper while the real
 * billing pages are not built; it is replaced by them, not grown.
 *
 * `caseField` / `contactField` name a custom field of cases / contacts to show
 * beside each row (the id the same matter and person carry in another system).
 *
 * @returns {Promise<{ rows: object[], totals: object[], imported: object|null }>}
 * @throws err.status 400 for a field name that could not be one
 */
async function receivables(db, { caseField = null, contactField = null } = {}) {
  for (const f of [caseField, contactField]) {
    if (f !== null && (typeof f !== 'string' || !FIELD.test(f))) { const err = new Error('A field name is letters, digits and underscores'); err.status = 400; throw err; }
  }
  const [entries] = await db.query(
    "SELECT entry_id, account, payer_contact_id, case_id, amount_minor, currency, invoice_id, charge_id, posts_charge_id, payment_id, reverses_entry_id, source, DATE_FORMAT(effective_date, '%Y-%m-%d') AS day "
    + 'FROM billing_ledger ORDER BY entry_id');
  const [chargeRows] = await db.query('SELECT charge_id, invoice_id FROM billing_charges');
  const [invoiceRows] = await db.query("SELECT invoice_id, state, DATE_FORMAT(due_date, '%Y-%m-%d') AS due_date FROM billing_invoices");
  const { reversed, invoiceOf, posts } = reading(entries, chargeRows);
  const invoiceById = new Map(invoiceRows.map((i) => [key(i.invoice_id), i]));

  const groups = new Map();      // case | payer | currency → the row
  const perInvoice = new Map();  // group | invoice → balance
  for (const e of entries) {
    if (e.account !== 'receivable') continue;   // held money is kept per payer and fund: not a case's, not here
    const g = `${e.case_id === null ? '' : e.case_id}|${e.payer_contact_id}|${e.currency}`;
    if (!groups.has(g)) {
      groups.set(g, { case_id: e.case_id, payer_contact_id: num(e.payer_contact_id), currency: e.currency, charged_minor: 0, paid_minor: 0, owed_minor: 0, not_counted_minor: 0,
        last_payment_date: null, open_invoices: 0, oldest_due_date: null });
    }
    const row = groups.get(g);
    const amount = num(e.amount_minor);
    const inv = invoiceOf(e);
    if (inv !== null && (invoiceById.get(inv) || {}).state === 'void') { row.not_counted_minor += amount; continue; }
    row.owed_minor += amount;
    if (posts(e)) row.charged_minor += amount; else row.paid_minor -= amount;
    // a payment taken back (a voided allocation) is not a payment: neither the reversal nor the entry it reversed
    if (e.payment_id !== null && e.reverses_entry_id === null && !reversed.has(key(e.entry_id)) && e.day !== null && (row.last_payment_date === null || e.day > row.last_payment_date)) row.last_payment_date = e.day;
    if (inv !== null) perInvoice.set(`${g}|${inv}`, (perInvoice.get(`${g}|${inv}`) || 0) + amount);
  }
  for (const [k, balance] of perInvoice) {
    if (balance <= 0) continue;
    const row = groups.get(k.slice(0, k.lastIndexOf('|')));
    const due = (invoiceById.get(k.slice(k.lastIndexOf('|') + 1)) || {}).due_date || null;
    row.open_invoices += 1;
    if (due !== null && (row.oldest_due_date === null || due < row.oldest_due_date)) row.oldest_due_date = due;
  }

  const rows = [...groups.values()];
  const caseIds = [...new Set(rows.map((r) => r.case_id).filter((v) => v !== null))];
  const payerIds = [...new Set(rows.map((r) => r.payer_contact_id))];
  const cases = new Map();
  const payers = new Map();
  if (caseIds.length) {
    const [found] = await db.query(
      // the whole custom object, the key picked here: a custom value is never read by path in SQL (the column's COMMENT)
      'SELECT case_id, case_number, case_type, case_stage, case_status, custom FROM cases WHERE case_id IN (?)', [caseIds]);
    for (const c of found) cases.set(c.case_id.toLowerCase(), c);
  }
  if (payerIds.length) {
    const [found] = await db.query(
      'SELECT contact_id, contact_fname, contact_lname, custom FROM contacts WHERE contact_id IN (?)', [payerIds]);
    for (const c of found) payers.set(num(c.contact_id), c);
  }
  const field = (row, name) => {
    const custom = obj(row.custom) || {};
    const v = name === null || !Object.prototype.hasOwnProperty.call(custom, name) ? null : custom[name];   // its own key: never something every object has
    return v === null || v === undefined || v === '' || typeof v === 'object' ? null : `${v}`;
  };
  for (const r of rows) {
    const c = (r.case_id !== null && cases.get(r.case_id.toLowerCase())) || {};
    const p = payers.get(r.payer_contact_id) || {};
    r.case = { case_number: c.case_number || null, case_type: c.case_type || null, case_stage: c.case_stage || null, case_status: c.case_status || null, other_id: field(c, caseField) };
    r.payer = { name: [p.contact_fname, p.contact_lname].filter(Boolean).join(' ') || null, other_id: field(p, contactField) };
  }
  rows.sort((a, b) => b.owed_minor - a.owed_minor || `${a.case_id}`.localeCompare(`${b.case_id}`) || a.payer_contact_id - b.payer_contact_id);

  const totals = new Map();
  for (const r of rows) {
    if (!totals.has(r.currency)) totals.set(r.currency, { currency: r.currency, owed_minor: 0, owing_rows: 0, credit_minor: 0 });
    const t = totals.get(r.currency);
    // what is owed to the firm and what the firm holds in overpayments are not netted
    if (r.owed_minor > 0) { t.owed_minor += r.owed_minor; t.owing_rows += 1; } else t.credit_minor -= r.owed_minor;
  }
  let imported = null;
  if (entries.some((e) => e.source !== 'native')) {
    const [[last]] = await db.query("SELECT DATE_FORMAT(MAX(created_at), '%Y-%m-%dT%H:%i:%sZ') AS at FROM billing_ledger WHERE source = 'clio_mirror'");
    imported = { source: 'clio_mirror', newest_row_at: last ? last.at : null };
  }
  return { rows, totals: [...totals.values()].sort((a, b) => a.currency.localeCompare(b.currency)), imported };
}

module.exports = { caseBilling, receivables };
