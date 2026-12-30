// services/billing/ledger.js
//
// The one writer of the billing tables (ref/BILLING_DESIGN.md). Nothing else
// INSERTs or UPDATEs billing_invoices, billing_charges, billing_payments or
// billing_ledger: the database refuses a malformed row, and this module holds
// the rules that span rows, which no CHECK can:
//
//   - a posting entry carries its charge's payer, case, currency and amount,
//     and is written in the transaction that posts the charge;
//   - a payment's entries carry the payment's payer, fund and currency, and
//     together never exceed the payment;
//   - an entry that names a charge or an invoice has that row's payer,
//     currency and case;
//   - the case and the payer a row names exist;
//   - a number is a whole number of minor units, never text (the relaxed
//     sql_mode would store text as 0), and a value fits its column (the mode
//     would cut a string and store the largest number instead of a larger one).
//
// Every write function takes `conn`, a connection that is INSIDE a
// transaction the caller opened with withTransaction: the functions make
// several statements that are one fact. They touch nothing outside the
// database, so the caller may keep withTransaction's retry.
//
// Every write function is one fact or nothing: it checks what it can before
// its first write and runs inside a SAVEPOINT, so a
// caller that catches its refusal and goes on (an import, row by row) commits
// no half of it. It refuses outside a transaction (BILLING_NO_TX) and while
// another call is running on the same connection (BILLING_BUSY). It locks the
// case and the payer it names (FOR SHARE), which is also what makes
// mergeCases' refusal hold against a write made at the same moment — so keep
// the transaction short: one bill, not one import.
//
// A DEADLOCK is the one refusal a caller cannot go on from: the server has
// already rolled the whole transaction back, earlier rows included. The
// writer then closes the connection, so nothing later on it is written
// (BILLING_TX_LOST) and the caller's commit fails. `transaction(db, fn)` below
// is how a caller opens its transaction: it runs the whole callback again
// once after a deadlock, also when the callback caught the error and went on.
//
// Imported rows: `source` + `external_id` name a row of another system. A
// write that carries them is repeatable — when the row already exists AND
// says the same thing, the function changes nothing and returns it with
// `existing: true`; when it says something else it refuses (BILLING_DIFFERS),
// never hiding a different fact behind an id seen before. What "the same"
// compares is tabled in ref/BILLING_DESIGN.md (who, which case, how much,
// where the money went, when) — not every column. The STATE of an invoice
// or a payment moves (setInvoiceState, setPaymentState), so it is not
// compared: the stored state is returned and the caller moves it.

'use strict';

const { withTransaction, retryOnDeadlock } = require('../../lib/withTransaction');

const CHARGE_KINDS = ['service', 'expense', 'fee', 'adjustment', 'tax'];
const PAYMENT_STATES = ['pending', 'succeeded', 'failed', 'refunded', 'disputed', 'voided'];
const INVOICE_STATES = ['draft', 'issued', 'void'];
const ADJUST_TYPES = ['credit', 'writeoff'];

const UINT = 4294967295;   // int unsigned: contacts, funds, items
const INT = 2147483647;    // int: users, minutes

function refuse(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}
const bad = (what, message) => refuse('BILLING_INVALID', `${what}: ${message}`);

// ── values ──────────────────────────────────────────────────────────────────

function minor(what, v, { positive = false } = {}) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw bad(what, 'a whole number of minor units is required');
  if (positive && v <= 0) throw bad(what, 'must be more than zero');
  return v;
}
function id(what, v, { optional = false, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (v === null || v === undefined) {
    if (optional) return null;
    throw bad(what, 'is required');
  }
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) throw bad(what, 'a positive whole number is required');
  if (v > max) throw bad(what, `is larger than its column holds (${max})`);
  return v;
}
const payerId = (v) => id('payer_contact_id', v, { max: UINT });
const userId = (v) => id('created_by', v, { optional: true, max: INT });
function text(what, v, max, { optional = false, blank = false } = {}) {
  if (v === null || v === undefined) {
    if (optional) return null;
    throw bad(what, 'is required');
  }
  if (typeof v !== 'string') throw bad(what, 'text is required');
  if (!blank && v.trim() === '') throw bad(what, 'must not be blank');
  if (v.length > max) throw bad(what, `is longer than ${max} characters`);
  return v;
}
function oneOf(what, v, list) {
  if (typeof v !== 'string' || !list.includes(v)) throw bad(what, `must be one of ${list.join(', ')}`);
  return v;
}
function currency(v) {
  if (typeof v !== 'string' || !/^[A-Z]{3}$/.test(v)) throw bad('currency', 'three capital letters are required');
  return v;
}
/** A calendar date as text, YYYY-MM-DD, that exists and is not before 2000. */
function day(what, v, { optional = false } = {}) {
  if (v === null || v === undefined) {
    if (optional) return null;
    throw bad(what, 'is required');
  }
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null;
  if (!m) throw bad(what, 'a date written YYYY-MM-DD is required');
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) throw bad(what, 'is not a date that exists');
  if (Number(m[1]) < 2000) throw bad(what, 'is before 2000');
  return v;
}
/** A UTC moment as text, YYYY-MM-DD HH:MM:SS. */
function moment(what, v, { optional = false } = {}) {
  if (v === null || v === undefined) {
    if (optional) return null;
    throw bad(what, 'is required');
  }
  const m = typeof v === 'string' ? /^(\d{4}-\d{2}-\d{2}) ([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.exec(v) : null;
  if (!m) throw bad(what, 'a UTC time written YYYY-MM-DD HH:MM:SS is required');
  day(what, m[1]);
  return v;
}
function json(what, v) {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw bad(what, 'an object is required');
  return JSON.stringify(v);
}
function caseId(v) { return text('case_id', v, 20, { optional: true }); }

/** The import identity of a row: { source, external_id, external_rev } — native rows carry none. */
function origin(o) {
  const source = o.source === undefined || o.source === null ? 'native' : text('source', o.source, 30);
  const external_id = text('external_id', o.external_id, 191, { optional: true });
  const rev = o.external_rev === undefined || o.external_rev === null ? 0 : o.external_rev;
  if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 0 || rev > 65535) throw bad('external_rev', 'a whole number from 0 to 65535 is required');
  if (external_id !== null && source === 'native') throw bad('external_id', 'belongs to a source other than native');
  return { source, external_id, external_rev: rev };
}

// ── one fact or nothing ─────────────────────────────────────────────────────

/** The server rolled the whole transaction back, or the savepoint is gone: nothing more is written here. */
function lose(conn) {
  conn.__billingLost = true;
  try { conn.destroy(); } catch (_) { /* already closed */ }
}

/**
 * Run `fn` inside a SAVEPOINT of the caller's transaction: when it throws,
 * everything it wrote is taken back before the error leaves, whatever the
 * caller then does with its transaction.
 */
async function atomic(conn, fn) {
  if (conn.__billingLost) throw refuse('BILLING_TX_LOST', 'this transaction was rolled back by the server: run it again from its start');
  if (conn.__billingBusy) throw refuse('BILLING_BUSY', 'another billing write is running on this connection: one call at a time');
  conn.__billingBusy = true;
  try {
    // Outside a transaction a savepoint is gone the moment it is made, and every statement would commit alone.
    await conn.query('SAVEPOINT billing_sp');
    try { await conn.query('RELEASE SAVEPOINT billing_sp'); } catch (err) {
      if (err && err.code === 'ER_SP_DOES_NOT_EXIST') throw refuse('BILLING_NO_TX', 'a billing write runs inside a transaction');
      throw err;
    }
    await conn.query('SAVEPOINT billing_sp');
    let out;
    try { out = await fn(); } catch (err) {
      // After a deadlock there is no transaction left to go back in: ROLLBACK TO would fail, and the
      // connection would be in autocommit, each later statement committing alone.
      if (err && err.code === 'ER_LOCK_DEADLOCK') lose(conn);
      else { try { await conn.query('ROLLBACK TO SAVEPOINT billing_sp'); } catch (_) { lose(conn); } }
      throw err;
    }
    await conn.query('RELEASE SAVEPOINT billing_sp');
    return out;
  } finally { conn.__billingBusy = false; }
}

/**
 * A transaction for billing writes: withTransaction, run again ONCE when the
 * server rolled it back for a deadlock — also when `fn` caught that error and
 * went on (every later write was refused, and nothing of the first run is
 * stored). `fn` therefore does nothing outside the database.
 */
function transaction(db, fn, opts) {
  return retryOnDeadlock(() => withTransaction(db, async (conn) => {
    const out = await fn(conn);
    if (conn.__billingLost) throw refuse('ER_LOCK_DEADLOCK', 'the transaction was rolled back by the server for a deadlock');
    return out;
  }, opts));
}

// ── reads the writes rest on (all on the caller's connection, rows locked) ───

const TABLES = {
  invoice: ['billing_invoices', 'invoice_id'],
  charge: ['billing_charges', 'charge_id'],
  payment: ['billing_payments', 'payment_id'],
  entry: ['billing_ledger', 'entry_id'],
};

// Dates as the text the server holds: a DATE read as a JS Date moves a day on a connection that is not on UTC.
const DAYS = {
  invoice: '', payment: '',
  charge: ", DATE_FORMAT(charge_date, '%Y-%m-%d') AS charge_day",
  entry: ", DATE_FORMAT(effective_date, '%Y-%m-%d') AS effective_day",
};

/**
 * The row another system's id names, at exactly this revision, or null.
 * Read plainly first: a LOCKING read of a row that is not there locks the gap
 * it would go in, and two imports of different new ids then deadlock on their
 * inserts. A row that is there is read again under a lock — the current row,
 * not this transaction's snapshot. A row committed after the snapshot is
 * missed here and met by the INSERT as a duplicate key: see insertOnce.
 */
async function findExternal(conn, kind, o, { current = false } = {}) {
  if (o.external_id === null) return null;
  const [table, key] = TABLES[kind];
  const sql = `SELECT *${DAYS[kind]} FROM ${table} WHERE source = ? AND external_id = ? AND external_rev = ? LIMIT 1`;
  const params = [o.source, o.external_id, o.external_rev];
  let [rows] = current ? [[]] : await conn.query(sql, params);
  if (rows[0] || current) [rows] = await conn.query(`${sql} FOR UPDATE`, params);
  return rows[0] ? { ...rows[0], id: Number(rows[0][key]) } : null;
}

/**
 * The first INSERT of an imported row. A duplicate key means the row was
 * committed by another transaction after this one's snapshot: it is read
 * (current, locked) and handed back to be compared, as if found at the start.
 * → { id } of the new row, or { was } the stored one.
 */
async function insertOnce(conn, kind, o, insert) {
  try { return { id: await insert() }; } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY' && o.external_id !== null) {
      const was = await findExternal(conn, kind, o, { current: true });
      if (was) return { was };
    }
    throw err;
  }
}

const norm = (v) => (v === null || v === undefined ? null : String(v));
/** A row found by its external id says what this call says, or the call is refused. `pairs`: [name, stored, asked]. */
function sameFact(kind, o, pairs) {
  const off = pairs.filter(([, was, want]) => norm(was) !== norm(want)).map(([name]) => name);
  if (off.length) throw refuse('BILLING_DIFFERS', `${kind} ${o.source}/${o.external_id} (revision ${o.external_rev}) is already stored and differs in ${off.join(', ')}`);
}

async function lockRow(conn, kind, rowId, what, extra = '') {
  const [table, key] = TABLES[kind];
  const [rows] = await conn.query(`SELECT *${extra} FROM ${table} WHERE ${key} = ? FOR UPDATE`, [rowId]);
  if (!rows[0]) throw refuse('BILLING_NOT_FOUND', `${what} ${rowId} does not exist`);
  return rows[0];
}

/**
 * The case and the payer a write names exist, and stay: FOR SHARE holds them
 * until the caller's transaction ends, so a merge that deletes the case waits
 * for this write and then sees it. → the case id as the case table spells it.
 */
async function holdParties(conn, payer, cases) {
  const [p] = await conn.query('SELECT contact_id FROM contacts WHERE contact_id = ? FOR SHARE', [payer]);
  if (!p[0]) throw refuse('BILLING_NOT_FOUND', `contact ${payer} does not exist`);
  const spelled = new Map();
  for (const c of cases) {
    if (c === null || spelled.has(c)) continue;
    const [rows] = await conn.query('SELECT case_id FROM cases WHERE case_id = ? FOR SHARE', [c]);
    if (!rows[0]) throw refuse('BILLING_NOT_FOUND', `case ${c} does not exist`);
    spelled.set(c, rows[0].case_id);
  }
  return (c) => (c === null ? null : spelled.get(c));
}

async function fundFor(conn, fundId, cur) {
  const [rows] = await conn.query('SELECT fund_id, kind, currency, active FROM billing_funds WHERE fund_id = ? FOR SHARE', [fundId]);
  if (!rows[0]) throw refuse('BILLING_NOT_FOUND', `fund ${fundId} does not exist`);
  if (rows[0].currency !== cur) throw refuse('BILLING_MISMATCH', `fund ${fundId} is in ${rows[0].currency}`);
  if (!Number(rows[0].active)) throw refuse('BILLING_FUND_INACTIVE', `fund ${fundId} is not in use`);
  return rows[0];
}

/**
 * An entry that names a charge or an invoice has that row's payer, currency
 * and case; the charge is posted and the invoice is not void.
 * `e`: { charge_id, invoice_id, payer_contact_id, currency, case_id }.
 */
async function references(conn, e) {
  if (e.charge_id !== null && e.charge_id !== undefined) {
    const c = await lockRow(conn, 'charge', e.charge_id, 'charge');
    if (c.posted_at === null) throw refuse('BILLING_NOT_POSTED', `charge ${e.charge_id} is a draft: nothing is applied to it`);
    if (Number(c.payer_contact_id) !== e.payer_contact_id) throw refuse('BILLING_MISMATCH', `charge ${e.charge_id} belongs to another payer`);
    if (c.currency !== e.currency) throw refuse('BILLING_MISMATCH', `charge ${e.charge_id} is in ${c.currency}`);
    if (norm(c.case_id) !== norm(e.case_id)) throw refuse('BILLING_MISMATCH', `charge ${e.charge_id} belongs to another case`);
  }
  if (e.invoice_id !== null && e.invoice_id !== undefined) await invoiceFor(conn, e.invoice_id, e);
}
async function invoiceFor(conn, invoiceId, e) {
  const i = await lockRow(conn, 'invoice', invoiceId, 'invoice');
  if (i.state === 'void') throw refuse('BILLING_VOID', `invoice ${invoiceId} is void`);
  if (Number(i.payer_contact_id) !== e.payer_contact_id) throw refuse('BILLING_MISMATCH', `invoice ${invoiceId} belongs to another payer`);
  if (i.currency !== e.currency) throw refuse('BILLING_MISMATCH', `invoice ${invoiceId} is in ${i.currency}`);
  if (i.case_id !== null && norm(i.case_id) !== norm(e.case_id)) throw refuse('BILLING_MISMATCH', `invoice ${invoiceId} belongs to another case`);
}

const ENTRY_COLS = ['entry_type', 'account', 'payer_contact_id', 'case_id', 'invoice_id', 'charge_id', 'posts_charge_id', 'payment_id', 'fund_id',
  'amount_minor', 'currency', 'effective_date', 'reverses_entry_id', 'group_key', 'memo', 'attributes', 'source', 'external_id', 'external_rev', 'created_by'];

async function insertEntry(conn, e) {
  const row = {
    invoice_id: null, charge_id: null, posts_charge_id: null, payment_id: null, fund_id: null, case_id: null,
    reverses_entry_id: null, group_key: null, memo: null, attributes: null, source: 'native', external_id: null, external_rev: 0, created_by: null, ...e,
  };
  const [r] = await conn.query(
    `INSERT INTO billing_ledger (${ENTRY_COLS.join(', ')}) VALUES (${ENTRY_COLS.map(() => '?').join(', ')})`,
    ENTRY_COLS.map((c) => row[c])
  );
  return Number(r.insertId);
}

async function insertRow(conn, table, row) {
  const cols = Object.keys(row);
  const [r] = await conn.query(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => row[c]));
  return Number(r.insertId);
}

// ── invoices ────────────────────────────────────────────────────────────────

/**
 * A document that groups charges. It holds no amounts.
 * @returns {{ invoice_id: number, existing: boolean, state: string }}  state: as stored
 */
async function createInvoice(conn, o) {
  const og = origin(o);
  const row = {
    case_id: caseId(o.case_id),
    payer_contact_id: payerId(o.payer_contact_id),
    number: text('number', o.number, 40, { optional: true }),
    state: oneOf('state', o.state, INVOICE_STATES),
    issued_date: day('issued_date', o.issued_date, { optional: true }),
    due_date: day('due_date', o.due_date, { optional: true }),
    currency: currency(o.currency),
    attributes: json('attributes', o.attributes),
    ...og,
    created_by: userId(o.created_by),
  };
  return atomic(conn, async () => {
    const spell = await holdParties(conn, row.payer_contact_id, [row.case_id]);
    row.case_id = spell(row.case_id);
    const same = (was) => {
      sameFact('invoice', og, [['payer', was.payer_contact_id, row.payer_contact_id], ['case', was.case_id, row.case_id], ['currency', was.currency, row.currency]]);
      return { invoice_id: was.id, existing: true, state: was.state };
    };
    const was = await findExternal(conn, 'invoice', og);
    if (was) return same(was);
    const made = await insertOnce(conn, 'invoice', og, () => insertRow(conn, 'billing_invoices', row));
    return made.was ? same(made.was) : { invoice_id: made.id, existing: false, state: row.state };
  });
}

/** An invoice's state. Any of the three; the order is the caller's. (Its number, dates and attributes: setInvoiceDetails.) */
async function setInvoiceState(conn, invoiceId, state) {
  id('invoice_id', invoiceId);
  oneOf('state', state, INVOICE_STATES);
  return atomic(conn, async () => {
    await lockRow(conn, 'invoice', invoiceId, 'invoice');
    await conn.query('UPDATE billing_invoices SET state = ? WHERE invoice_id = ?', [state, invoiceId]);
  });
}

/**
 * An invoice's number and dates, which the other system may give or change
 * after the invoice was first imported (a draft that was issued since). All
 * three are written: null clears one. The payer, case and currency never move.
 */
async function setInvoiceDetails(conn, invoiceId, o) {
  id('invoice_id', invoiceId);
  const number = text('number', o.number, 40, { optional: true });
  const issued = day('issued_date', o.issued_date, { optional: true });
  const due = day('due_date', o.due_date, { optional: true });
  // attributes are the other system's own notes about the document: written only when the caller gives them
  const attributes = o.attributes === undefined ? undefined : json('attributes', o.attributes);
  return atomic(conn, async () => {
    await lockRow(conn, 'invoice', invoiceId, 'invoice');
    await conn.query('UPDATE billing_invoices SET number = ?, issued_date = ?, due_date = ? WHERE invoice_id = ?', [number, issued, due, invoiceId]);
    if (attributes !== undefined) await conn.query('UPDATE billing_invoices SET attributes = ? WHERE invoice_id = ?', [attributes, invoiceId]);
  });
}

// ── charges ─────────────────────────────────────────────────────────────────

function minutes(v) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > INT) throw bad('duration_minutes', `a whole number from 0 to ${INT} is required`);
  return v;
}

function chargeRow(o) {
  const quantity = o.quantity === undefined || o.quantity === null ? 1 : o.quantity;
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || Math.abs(quantity) >= 1e8) throw bad('quantity', 'a number is required');
  if (Math.round(quantity * 1e4) / 1e4 !== quantity) throw bad('quantity', 'has more than four decimal places');
  const og = origin(o);
  // The posting entry's external id is `charge:` + this one, and has to fit the same column.
  if (og.external_id !== null && og.external_id.length > 184) throw bad('external_id', 'of a charge is longer than 184 characters');
  return {
    case_id: caseId(o.case_id),
    payer_contact_id: payerId(o.payer_contact_id),
    invoice_id: id('invoice_id', o.invoice_id, { optional: true }),
    item_id: id('item_id', o.item_id, { optional: true, max: UINT }),
    kind: oneOf('kind', o.kind, CHARGE_KINDS),
    description: text('description', o.description === undefined || o.description === null ? '' : o.description, 500, { blank: true }),
    quantity,
    unit_amount_minor: o.unit_amount_minor === undefined || o.unit_amount_minor === null ? null : minor('unit_amount_minor', o.unit_amount_minor),
    amount_minor: minor('amount_minor', o.amount_minor),
    currency: currency(o.currency),
    charge_date: day('charge_date', o.charge_date),
    staff_user: id('staff_user', o.staff_user, { optional: true, max: INT }),
    duration_minutes: o.duration_minutes === undefined || o.duration_minutes === null ? null : minutes(o.duration_minutes),
    attributes: json('attributes', o.attributes),
    ...og,
    created_by: userId(o.created_by),
  };
}

/** The posting entry of a locked charge row: `charge` when it is owed, `credit` for a negative line, none for zero. */
async function writePosting(conn, chargeId, c, groupKey) {
  const amount = Number(c.amount_minor);
  if (amount === 0) return null;
  return insertEntry(conn, {
    entry_type: amount > 0 ? 'charge' : 'credit', account: 'receivable',
    payer_contact_id: Number(c.payer_contact_id), case_id: c.case_id, invoice_id: c.invoice_id === null ? null : Number(c.invoice_id),
    charge_id: chargeId, posts_charge_id: chargeId, amount_minor: amount, currency: c.currency,
    effective_date: c.charge_day,
    group_key: groupKey, source: c.source, external_id: c.external_id === null ? null : `charge:${c.external_id}`, external_rev: Number(c.external_rev),
    created_by: c.created_by,
  });
}

async function draftInside(conn, row) {
  const spell = await holdParties(conn, row.payer_contact_id, [row.case_id]);
  row.case_id = spell(row.case_id);
  const same = (was) => {
    const posted = was.posted_at !== null;
    sameFact('charge', row, [['payer', was.payer_contact_id, row.payer_contact_id], ['case', was.case_id, row.case_id], ['currency', was.currency, row.currency],
      ['amount', was.amount_minor, row.amount_minor], ['kind', was.kind, row.kind], ['date', was.charge_day, row.charge_date], ['description', was.description, row.description],
      // a posted charge may have been moved to another invoice since (setChargeInvoice); a draft is compared on the invoice it is on now
      ...(posted ? [] : [['invoice', was.invoice_id, row.invoice_id]])]);
    return { charge_id: was.id, existing: true, posted };
  };
  const was = await findExternal(conn, 'charge', row);
  if (was) return same(was);
  if (row.invoice_id !== null) await invoiceFor(conn, row.invoice_id, row);
  const made = await insertOnce(conn, 'charge', row, () => insertRow(conn, 'billing_charges', row));
  return made.was ? same(made.was) : { charge_id: made.id, existing: false, posted: false };
}

async function postInside(conn, chargeId, groupKey) {
  // The date as the text the server holds: a DATE read as a JS Date moves a day on a connection that is not on UTC.
  const c = await lockRow(conn, 'charge', chargeId, 'charge', ", DATE_FORMAT(charge_date, '%Y-%m-%d') AS charge_day");
  if (c.posted_at !== null) throw refuse('BILLING_ALREADY_POSTED', `charge ${chargeId} is already posted`);
  await holdParties(conn, Number(c.payer_contact_id), [c.case_id]);
  // the invoice the draft was put on may have been voided since
  if (c.invoice_id !== null) await invoiceFor(conn, Number(c.invoice_id), { payer_contact_id: Number(c.payer_contact_id), currency: c.currency, case_id: c.case_id });
  await conn.query('UPDATE billing_charges SET posted_at = UTC_TIMESTAMP() WHERE charge_id = ?', [chargeId]);
  return writePosting(conn, chargeId, c, groupKey);
}

/**
 * A draft charge: not owed, freely editable until it is posted.
 * @returns {{ charge_id: number, existing: boolean }}
 */
async function createDraftCharge(conn, o) {
  const row = chargeRow(o);
  return atomic(conn, async () => {
    const made = await draftInside(conn, row);
    return { charge_id: made.charge_id, existing: made.existing };
  });
}

/**
 * Post a draft: from here it is owed. Sets posted_at and writes the posting
 * entry in the caller's transaction.
 * @returns {{ charge_id: number, entry_id: number|null }}
 */
async function postCharge(conn, chargeId, { group_key: groupKey = null } = {}) {
  id('charge_id', chargeId);
  const gk = text('group_key', groupKey, 64, { optional: true });
  return atomic(conn, async () => ({ charge_id: chargeId, entry_id: await postInside(conn, chargeId, gk) }));
}

/**
 * Create a charge and post it in one step (what an import and a fee added by
 * staff both do). A repeated import of a charge that is stored as a draft
 * posts it; of one already posted, changes nothing.
 * @returns {{ charge_id: number, entry_id: number|null, existing: boolean }}
 */
async function addCharge(conn, o) {
  const row = chargeRow(o);
  const gk = text('group_key', o.group_key, 64, { optional: true });
  return atomic(conn, async () => {
    const made = await draftInside(conn, row);
    if (made.posted) {
      const [e] = await conn.query('SELECT entry_id FROM billing_ledger WHERE posts_charge_id = ? FOR SHARE', [made.charge_id]);
      return { charge_id: made.charge_id, entry_id: e[0] ? Number(e[0].entry_id) : null, existing: true };
    }
    return { charge_id: made.charge_id, entry_id: await postInside(conn, made.charge_id, gk), existing: made.existing };
  });
}

/** Put a charge on an invoice, move it to another, or take it off (null). The one change a posted charge allows. */
async function setChargeInvoice(conn, chargeId, invoiceId) {
  id('charge_id', chargeId);
  const inv = id('invoice_id', invoiceId, { optional: true });
  return atomic(conn, async () => {
    const c = await lockRow(conn, 'charge', chargeId, 'charge');
    if (inv !== null) await invoiceFor(conn, inv, { payer_contact_id: Number(c.payer_contact_id), currency: c.currency, case_id: c.case_id });
    await conn.query('UPDATE billing_charges SET invoice_id = ? WHERE charge_id = ?', [inv, chargeId]);
  });
}

// ── payments ────────────────────────────────────────────────────────────────

/**
 * One attempt to take or record money, and — when it succeeded — where the
 * money went. `applications` lower what is owed (each may name a charge or an
 * invoice, and a case of its own); `held_minor` is money kept for the payer
 * (a trust deposit, an advance). Together they are at most the payment; the
 * writer never invents an application for the rest. Money paid into a trust
 * fund is held, never applied directly: see applyHeld.
 *
 * @param {object} o  payer_contact_id, fund_id, amount_minor, currency, state,
 *   driver, received_date (YYYY-MM-DD, the entries' effective date; required
 *   when money moves), and optionally case_id, received_at, method_kind /
 *   method_brand / method_last4 / method_holder, failure_category,
 *   idempotency_key, attributes, source / external_id / external_rev,
 *   created_by, group_key, applications [{ amount_minor, case_id?, charge_id?,
 *   invoice_id?, memo?, external_id? }], held_minor.
 * @returns {{ payment_id: number, entry_ids: number[], existing: boolean, state: string }}  state: as stored
 */
async function recordPayment(conn, o) {
  const og = origin(o);
  const row = {
    kind: 'payment',
    payer_contact_id: payerId(o.payer_contact_id),
    case_id: caseId(o.case_id),
    fund_id: id('fund_id', o.fund_id, { max: UINT }),
    amount_minor: minor('amount_minor', o.amount_minor, { positive: true }),
    currency: currency(o.currency),
    state: oneOf('state', o.state, PAYMENT_STATES),
    driver: text('driver', o.driver, 30),
    method_kind: text('method_kind', o.method_kind, 20, { optional: true }),
    method_brand: text('method_brand', o.method_brand, 30, { optional: true }),
    method_last4: o.method_last4 === undefined || o.method_last4 === null ? null : o.method_last4,
    method_holder: text('method_holder', o.method_holder, 160, { optional: true }),
    received_at: moment('received_at', o.received_at, { optional: true }),
    failure_category: text('failure_category', o.failure_category, 40, { optional: true }),
    idempotency_key: text('idempotency_key', o.idempotency_key, 64, { optional: true }),
    attributes: json('attributes', o.attributes),
    ...og,
    created_by: userId(o.created_by),
  };
  if (row.method_last4 !== null && !(typeof row.method_last4 === 'string' && /^\d{4}$/.test(row.method_last4))) throw bad('method_last4', 'exactly four digits are required');
  const gk = text('group_key', o.group_key, 64, { optional: true });
  const apps = o.applications === undefined || o.applications === null ? [] : o.applications;
  if (!Array.isArray(apps)) throw bad('applications', 'a list is required');
  const held = o.held_minor === undefined || o.held_minor === null ? 0 : minor('held_minor', o.held_minor, { positive: true });
  const lines = apps.map((a, n) => {
    if (a === null || typeof a !== 'object' || Array.isArray(a)) throw bad(`applications[${n}]`, 'an object is required');
    return {
      amount_minor: minor(`applications[${n}].amount_minor`, a.amount_minor, { positive: true }),
      case_id: a.case_id === undefined ? row.case_id : caseId(a.case_id),
      charge_id: id(`applications[${n}].charge_id`, a.charge_id, { optional: true }),
      invoice_id: id(`applications[${n}].invoice_id`, a.invoice_id, { optional: true }),
      memo: text(`applications[${n}].memo`, a.memo, 500, { optional: true }),
      external_id: text(`applications[${n}].external_id`, a.external_id, 191, { optional: true }),
    };
  });
  const applied = lines.reduce((s, l) => s + l.amount_minor, 0);
  const moved = applied + held;
  if (moved > row.amount_minor) throw refuse('BILLING_OVER_APPLIED', `the applications and the held money come to ${moved}, more than the payment of ${row.amount_minor}`);
  if (moved > 0 && row.state !== 'succeeded') throw refuse('BILLING_NOT_SUCCEEDED', 'only a payment that succeeded moves money');
  const effective = day('received_date', o.received_date, { optional: moved === 0 });   // checked whenever given; the entries' date, so required when money moves

  return atomic(conn, async () => {
    const spell = await holdParties(conn, row.payer_contact_id, [row.case_id, ...lines.map((l) => l.case_id)]);
    row.case_id = spell(row.case_id);
    for (const l of lines) l.case_id = spell(l.case_id);

    // Where the money went, entry by entry: a replay that applies the same total to another case or charge is another fact.
    const line = (e) => [e.account, norm(e.case_id), norm(e.charge_id), norm(e.invoice_id), String(Number(e.amount_minor)), norm(e.external_id), e.d].join(' | ');
    const same = async (was) => {
      const [rows] = await conn.query(
        "SELECT account, case_id, charge_id, invoice_id, amount_minor, external_id, DATE_FORMAT(effective_date, '%Y-%m-%d') AS d FROM billing_ledger WHERE payment_id = ? AND entry_type = 'payment' FOR SHARE", [was.id]);
      const asked = lines.map((l) => line({ account: 'receivable', case_id: l.case_id, charge_id: l.charge_id, invoice_id: l.invoice_id, amount_minor: -l.amount_minor, external_id: l.external_id, d: effective }));
      if (held > 0) asked.push(line({ account: 'held', case_id: row.case_id, charge_id: null, invoice_id: null, amount_minor: held, external_id: null, d: effective }));
      sameFact('payment', og, [['payer', was.payer_contact_id, row.payer_contact_id], ['fund', was.fund_id, row.fund_id], ['amount', was.amount_minor, row.amount_minor],
        ['currency', was.currency, row.currency], ['case', was.case_id, row.case_id],
        ['where the money went', rows.map(line).sort().join('\n'), asked.sort().join('\n')]]);
      return { payment_id: was.id, entry_ids: [], existing: true, state: was.state };
    };
    const was = await findExternal(conn, 'payment', og);
    if (was) return same(was);

    // Everything is checked before the first INSERT.
    const fund = await fundFor(conn, row.fund_id, row.currency);
    if (fund.kind === 'trust' && lines.length) throw refuse('BILLING_TRUST', `fund ${row.fund_id} is a trust fund: money paid into it is held, then applied`);
    for (const l of lines) await references(conn, { ...l, payer_contact_id: row.payer_contact_id, currency: row.currency });

    const made = await insertOnce(conn, 'payment', og, () => insertRow(conn, 'billing_payments', row));
    if (made.was) return same(made.was);
    const paymentId = made.id;
    const entryIds = [];
    const common = { payer_contact_id: row.payer_contact_id, payment_id: paymentId, fund_id: row.fund_id, currency: row.currency, effective_date: effective, group_key: gk, source: og.source, external_rev: og.external_rev, created_by: row.created_by };
    for (const l of lines) {
      entryIds.push(await insertEntry(conn, { ...common, entry_type: 'payment', account: 'receivable', case_id: l.case_id, charge_id: l.charge_id, invoice_id: l.invoice_id, amount_minor: -l.amount_minor, memo: l.memo, external_id: l.external_id }));
    }
    if (held > 0) entryIds.push(await insertEntry(conn, { ...common, entry_type: 'payment', account: 'held', case_id: row.case_id, amount_minor: held }));
    return { payment_id: paymentId, entry_ids: entryIds, existing: false, state: row.state };
  });
}

/** Move a payment attempt to another state (pending → succeeded, succeeded → failed …). It moves no money: see reverseEntry. */
async function setPaymentState(conn, paymentId, state, { failure_category: failure = null } = {}) {
  id('payment_id', paymentId);
  oneOf('state', state, PAYMENT_STATES);
  const f = text('failure_category', failure, 40, { optional: true });
  return atomic(conn, async () => {
    await lockRow(conn, 'payment', paymentId, 'payment');
    await conn.query('UPDATE billing_payments SET state = ?, failure_category = ? WHERE payment_id = ?', [state, f, paymentId]);
  });
}

// ── other entries ───────────────────────────────────────────────────────────

/**
 * A credit or a write-off: lowers what is owed without money arriving.
 * @param {object} o  type ('credit'|'writeoff'), payer_contact_id, amount_minor
 *   (positive: how much comes off), currency, effective_date, and optionally
 *   case_id, charge_id, invoice_id, memo, group_key, source / external_id /
 *   external_rev, created_by.
 * @returns {{ entry_id: number, existing: boolean }}
 */
async function adjust(conn, o) {
  const og = origin(o);
  const e = {
    entry_type: oneOf('type', o.type, ADJUST_TYPES), account: 'receivable',
    payer_contact_id: payerId(o.payer_contact_id),
    case_id: caseId(o.case_id),
    charge_id: id('charge_id', o.charge_id, { optional: true }),
    invoice_id: id('invoice_id', o.invoice_id, { optional: true }),
    amount_minor: -minor('amount_minor', o.amount_minor, { positive: true }),
    currency: currency(o.currency),
    effective_date: day('effective_date', o.effective_date),
    memo: text('memo', o.memo, 500, { optional: true }),
    group_key: text('group_key', o.group_key, 64, { optional: true }),
    ...og,
    created_by: userId(o.created_by),
  };
  return atomic(conn, async () => {
    const spell = await holdParties(conn, e.payer_contact_id, [e.case_id]);
    e.case_id = spell(e.case_id);
    const same = (was) => {
      sameFact('entry', og, [['type', was.entry_type, e.entry_type], ['amount', was.amount_minor, e.amount_minor], ['payer', was.payer_contact_id, e.payer_contact_id],
        ['case', was.case_id, e.case_id], ['currency', was.currency, e.currency], ['charge', was.charge_id, e.charge_id], ['invoice', was.invoice_id, e.invoice_id],
        ['date', was.effective_day, e.effective_date]]);
      return { entry_id: was.id, existing: true };
    };
    const was = await findExternal(conn, 'entry', og);
    if (was) return same(was);
    await references(conn, e);
    const made = await insertOnce(conn, 'entry', og, () => insertEntry(conn, e));
    return made.was ? same(made.was) : { entry_id: made.id, existing: false };
  });
}

/**
 * Apply money held for a payer to what they owe: out of what is held, off the
 * receivable, as two entries with one group key. What is held is counted per
 * payer and fund; the case on a held entry is a note of what it was paid for.
 * The group key names this one application: a key already in the ledger is
 * refused, so a repeated call cannot apply the money twice.
 * @returns {{ entry_ids: number[] }}
 */
async function applyHeld(conn, o) {
  if ((o.source !== undefined && o.source !== null) || (o.external_id !== undefined && o.external_id !== null)) throw bad('source', 'an application of held money is native: its group key is what makes it happen once');
  const amount = minor('amount_minor', o.amount_minor, { positive: true });
  const payer = payerId(o.payer_contact_id);
  const fundId = id('fund_id', o.fund_id, { max: UINT });
  const cur = currency(o.currency);
  const gk = text('group_key', o.group_key, 64);
  const e = {
    payer_contact_id: payer, case_id: caseId(o.case_id), currency: cur, effective_date: day('effective_date', o.effective_date),
    charge_id: id('charge_id', o.charge_id, { optional: true }), invoice_id: id('invoice_id', o.invoice_id, { optional: true }),
    memo: text('memo', o.memo, 500, { optional: true }), group_key: gk, created_by: userId(o.created_by),
  };
  return atomic(conn, async () => {
    // Two applications at once must not both see the same money. What is held is read with a LOCKING read
    // (that is what holds the rule); the fund row is locked first so that the two queue there in one order
    // and do not deadlock on the ledger's own locks. Why a locking read: a plain SELECT would answer from
    // this transaction's snapshot, taken before the other application committed (REPEATABLE READ).
    const [funds] = await conn.query('SELECT fund_id, currency FROM billing_funds WHERE fund_id = ? FOR UPDATE', [fundId]);
    if (!funds[0]) throw refuse('BILLING_NOT_FOUND', `fund ${fundId} does not exist`);
    if (funds[0].currency !== cur) throw refuse('BILLING_MISMATCH', `fund ${fundId} is in ${funds[0].currency}`);
    const spell = await holdParties(conn, payer, [e.case_id]);
    e.case_id = spell(e.case_id);
    const [[used]] = await conn.query('SELECT COUNT(*) AS n FROM billing_ledger WHERE group_key = ? FOR UPDATE', [gk]);
    if (Number(used.n) > 0) throw refuse('BILLING_DUPLICATE', `group key ${gk} is already in the ledger: this application was made`);
    const [[h]] = await conn.query(
      "SELECT COALESCE(SUM(amount_minor), 0) AS held FROM billing_ledger WHERE account = 'held' AND payer_contact_id = ? AND fund_id = ? AND currency = ? FOR UPDATE",
      [payer, fundId, cur]
    );
    if (Number(h.held) < amount) throw refuse('BILLING_NOT_HELD', `${Number(h.held)} is held for this payer in fund ${fundId}, less than ${amount}`);
    await references(conn, e);
    const out = await insertEntry(conn, { ...e, charge_id: null, invoice_id: null, entry_type: 'transfer', account: 'held', fund_id: fundId, amount_minor: -amount });
    const off = await insertEntry(conn, { ...e, entry_type: 'transfer', account: 'receivable', fund_id: fundId, amount_minor: -amount });
    return { entry_ids: [out, off] };
  });
}

/**
 * Undo one entry with its mirror. An entry is reversed once; a reversal is
 * not reversed (write the entry again instead); one leg of a transfer is not
 * reversed alone (that would make money: held again, and still off the debt).
 * @returns {{ entry_id: number, existing: boolean }}
 */
async function reverseEntry(conn, entryId, o = {}) {
  id('entry_id', entryId);
  const og = origin(o);
  const extra = {
    effective_date: day('effective_date', o.effective_date),
    memo: text('memo', o.memo, 500, { optional: true }),
    group_key: text('group_key', o.group_key, 64, { optional: true }),
    created_by: userId(o.created_by),
  };
  return atomic(conn, async () => {
    const same = (was) => {
      // a row that reverses this entry is a reversal: a CHECK ties the two
      sameFact('entry', og, [['the entry it reverses', was.reverses_entry_id, entryId]]);
      return { entry_id: was.id, existing: true };
    };
    const was = await findExternal(conn, 'entry', og);
    if (was) return same(was);
    const e = await lockRow(conn, 'entry', entryId, 'entry');
    if (e.entry_type === 'reversal') throw refuse('BILLING_REVERSAL', `entry ${entryId} is a reversal: it is not reversed`);
    if (e.entry_type === 'transfer') throw refuse('BILLING_TRANSFER', `entry ${entryId} is one leg of a transfer: it is not reversed alone`);
    // Reversed already? The row lock above puts two reversals of ONE entry in a queue. This read is plain: a locking
    // read of a reversal that is not there locks the gap, and reversals of different entries then deadlock on their
    // inserts. A reversal committed after this transaction's snapshot is missed here and met by the INSERT's unique key.
    const already = async () => {
      const now = await findExternal(conn, 'entry', og, { current: true });   // under this very id, when it is the same import
      if (now) return same(now);
      throw refuse('BILLING_ALREADY_REVERSED', `entry ${entryId} is already reversed`);
    };
    const [[done]] = await conn.query('SELECT COUNT(*) AS n FROM billing_ledger WHERE reverses_entry_id = ?', [entryId]);
    if (Number(done.n) > 0) return already();
    const num = (v) => (v === null ? null : Number(v));
    const made = await insertOnce(conn, 'entry', og, () => insertEntry(conn, {
      entry_type: 'reversal', account: e.account, payer_contact_id: Number(e.payer_contact_id), case_id: e.case_id,
      invoice_id: num(e.invoice_id), charge_id: num(e.charge_id), payment_id: num(e.payment_id), fund_id: num(e.fund_id),
      amount_minor: -Number(e.amount_minor), currency: e.currency, reverses_entry_id: entryId, ...extra, ...og,
    })).catch(async (err) => {
      if (err && err.code === 'ER_DUP_ENTRY') return null;   // the unique key on reverses_entry_id
      // The trigger reads this transaction's snapshot: an entry written AND reversed by a transaction that committed
      // since is refused there as an entry that does not exist. Only on that path, ask under a lock.
      if (err && err.code === 'ER_SIGNAL_EXCEPTION') {
        const [[seen]] = await conn.query('SELECT COUNT(*) AS n FROM billing_ledger WHERE reverses_entry_id = ? FOR UPDATE', [entryId]);
        if (Number(seen.n) > 0) return null;
      }
      throw err;
    });
    if (made === null) return already();
    return made.was ? same(made.was) : { entry_id: made.id, existing: false };
  });
}

// ── reads ───────────────────────────────────────────────────────────────────

/** What is owed on a case, per currency: [{ currency, owed_minor }]. Money held is not in it. */
async function owedOnCase(db, id_) {
  const [rows] = await db.query(
    "SELECT currency, SUM(amount_minor) AS owed FROM billing_ledger WHERE account = 'receivable' AND case_id = ? GROUP BY currency",
    [text('case_id', id_, 20)]
  );
  return rows.map((r) => ({ currency: r.currency, owed_minor: Number(r.owed) }));
}

const BILLING_TABLES = ['billing_ledger', 'billing_charges', 'billing_payments', 'billing_invoices'];

/**
 * Whether any billing row names this case — the question a merge or a delete
 * asks first. The ledger cannot be re-pointed (it is append-only) and a posted
 * charge keeps its case, so a case with billing is neither merged away nor
 * deleted. `lock: true` (inside the transaction that will delete the case,
 * after it locked the case row FOR UPDATE) reads the current rows, not the
 * transaction's snapshot: a write committed a moment ago is seen.
 */
async function caseHasBilling(db, id_, { lock = false } = {}) {
  const c = text('case_id', id_, 20);
  for (const t of BILLING_TABLES) {
    const [rows] = await db.query(`SELECT 1 AS has FROM ${t} WHERE case_id = ? LIMIT 1${lock ? ' FOR SHARE' : ''}`, [c]);
    if (rows.length) return true;
  }
  return false;
}

module.exports = {
  CHARGE_KINDS, PAYMENT_STATES, INVOICE_STATES, ADJUST_TYPES,
  createInvoice, setInvoiceState, setInvoiceDetails,
  createDraftCharge, postCharge, addCharge, setChargeInvoice,
  recordPayment, setPaymentState,
  adjust, applyHeld, reverseEntry,
  transaction,
  owedOnCase, caseHasBilling,
};
