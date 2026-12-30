#!/usr/bin/env node
/**
 * scripts/billingClioImport.js — step 2 of the clio_mirror import: write the
 * bills, line items and allocations that scripts/billingClioFetch.js saved
 * into the billing tables, through the one writer (services/billing/ledger.js
 * by way of services/billing/clioMirror.js, which holds the rules).
 *
 *   node scripts/billingClioImport.js --from <dir> --matter-field <key> --client-field <key> [--apply]
 *
 *   --from          the folder billingClioFetch.js wrote (bills.json, line_items.json, allocations.json)
 *   --matter-field  the case custom field that holds a Clio matter id   (cases.custom → '$.<key>')
 *   --client-field  the contact custom field that holds a Clio contact id (contacts.custom → '$.<key>')
 *
 * CHECK by default: SELECTs only. It prints what would be imported, every
 * bill it would leave out and why, and how many of the bills are stored
 * already. --apply writes, one bill per transaction; a bill that is refused
 * is listed and nothing of it is written, and the rest go on.
 *
 * Repeatable: run it again after a later fetch and only what Clio has gained
 * is written. It never corrects: a bill Clio now tells differently than it is
 * stored, and an invoice whose derived balance is not Clio's, are LISTED.
 * The lists (bill numbers and case ids — client records) are also written to
 * <dir>/import_report.json.
 *
 * It connects with .env, as the app does: the environment-wired tenant.
 * One GO / NO-GO line.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const FILES = { bills: 'bills.json', lineItems: 'line_items.json', allocations: 'allocations.json' };
const KEY = /^[A-Za-z0-9_]{1,64}$/;

function parseArgs(argv) {
  const out = { from: null, matterField: null, clientField: null, apply: false };
  const names = { '--from': 'from', '--matter-field': 'matterField', '--client-field': 'clientField' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply' && !out.apply) out.apply = true;
    else if (names[a] && argv[i + 1] !== undefined && out[names[a]] === null) out[names[a]] = argv[++i];
    else return { error: `unknown or repeated argument "${a}"` };
  }
  if (!out.from) return { error: '--from <dir> is required' };
  for (const [flag, v] of [['--matter-field', out.matterField], ['--client-field', out.clientField]]) {
    if (!v || !KEY.test(v)) return { error: `${flag} <custom field key> is required (letters, digits and _)` };
  }
  return out;
}

function readData(dir) {
  // fetched.json is written last by the fetch: without it, or with other counts, the folder is not one whole fetch
  let counts;
  try { counts = JSON.parse(fs.readFileSync(path.join(dir, 'fetched.json'), 'utf8')).counts; } catch (_) { counts = null; }
  if (!counts || typeof counts !== 'object') throw new Error(`${dir} holds no whole fetch (fetched.json is missing or unreadable): run scripts/billingClioFetch.js again`);
  const data = {};
  for (const [name, file] of Object.entries(FILES)) {
    const rows = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    if (!Array.isArray(rows)) throw new Error(`${file} is not a list`);
    if (counts[file] !== rows.length) throw new Error(`${file} holds ${rows.length} rows, the fetch counted ${counts[file]}: run scripts/billingClioFetch.js again`);
    data[name] = rows;
  }
  return data;
}

/** The ids the firm stored: Clio id → every row that carries it (more than one is a bill left out, never a guess). */
async function readMaps(db, { matterField, clientField }) {
  const many = (rows, id) => {
    const m = new Map();
    for (const r of rows) { const k = String(r.clio).trim(); if (k === '') continue; if (!m.has(k)) m.set(k, []); m.get(k).push(r[id]); }
    return m;
  };
  const [cases] = await db.query('SELECT case_id, JSON_UNQUOTE(JSON_EXTRACT(custom, ?)) AS clio FROM cases HAVING clio IS NOT NULL', [`$.${matterField}`]);
  const [contacts] = await db.query('SELECT contact_id, JSON_UNQUOTE(JSON_EXTRACT(custom, ?)) AS clio FROM contacts HAVING clio IS NOT NULL', [`$.${clientField}`]);
  return { caseByMatter: many(cases, 'case_id'), contactByClient: many(contacts.map((c) => ({ ...c, contact_id: Number(c.contact_id) })), 'contact_id') };
}

const money = (minor) => (minor / 100).toFixed(2);

/**
 * @param {object} db    a mysql2 promise pool on the tenant's schema
 * @param {object} opts  { data, matterField, clientField, apply, log, reportPath }
 * @returns {{ ok: boolean, line: string, report: object }}
 */
async function run(db, { data, matterField, clientField, apply = false, log = console.log, reportPath = null }) {
  const mirror = require('../services/billing/clioMirror');
  const say = (s) => log(s);
  say(`billing Clio import — ${apply ? 'APPLY' : 'CHECK (read-only)'}; ${data.bills.length} bills, ${data.lineItems.length} line items, ${data.allocations.length} allocations`);

  let planned;
  try {
    planned = mirror.plan(data, await readMaps(db, { matterField, clientField }));
  } catch (err) {
    const line = `NO-GO — ${err.message}. Nothing was written.`;
    say(line);
    return { ok: false, line, report: null };
  }
  const report = { applied: apply, planned: planned.bills.length, skipped: planned.skipped, loose: planned.loose };
  const count = (k) => planned.bills.reduce((s, b) => s + b[k].length, 0);
  say(`  to import: ${planned.bills.length} bills (${planned.bills.filter((b) => b.state === 'void').length} void), ${count('lines')} line items, ${count('allocations')} allocations`);
  say(`  left out: ${planned.skipped.length} bills; on no bill of this export: ${planned.loose.lines} line items, ${planned.loose.allocations} allocations`);
  for (const s of planned.skipped) say(`    bill ${s.number === null ? `(Clio id ${s.bill_id})` : s.number}: ${s.reason}`);
  // rows of a planned bill that are not written: a void bill's lines and money, and lines that are not activities
  const inside = planned.bills.reduce((t, b) => ({ lines: t.lines + b.left_out.lines, allocations: t.allocations + b.left_out.allocations }), { lines: 0, allocations: 0 });
  report.not_written = inside;
  say(`  not written, on bills that are imported: ${inside.lines} line items, ${inside.allocations} allocations (a void bill's rows; lines that are not activities)`);
  for (const b of planned.bills) if (b.left_out.allocations) say(`    bill ${b.clio.number === null ? `(Clio id ${b.bill_id})` : b.clio.number} (case ${b.case_id}) is void in Clio and has ${b.left_out.allocations} allocations there`);
  // stored by an earlier run, still standing here, and not covered by this one
  const orphans = await mirror.storedNotPlanned(db, planned);
  report.stored_not_covered = orphans;
  for (const o of orphans) say(`    STORED HERE, not covered by this run — bill ${o.number === null ? `(Clio id ${o.bill_id})` : o.number} (case ${o.case_id}): ${o.reason}. It stays as stored.`);

  const [[stored]] = await db.query('SELECT COUNT(*) AS n FROM billing_invoices WHERE source = ?', [mirror.SOURCE]);
  report.stored_before = Number(stored.n);

  let line;
  let ok = true;
  if (!apply) {
    line = `GO (CHECK) — ${planned.bills.length} bills would be imported or brought up to date, ${planned.skipped.length} left out, ${orphans.length} stored and not covered (above); ${report.stored_before} are stored already. Nothing was written. Next: the same command with --apply`;
  } else {
    let n = 0;
    let out;
    try {
      out = await mirror.run(db, planned, { onBill: () => { if (++n % 50 === 0) say(`  … ${n} of ${planned.bills.length}`); } });
    } catch (err) {
      if (!err || err.code !== 'CLIO_MIRROR_BUSY') throw err;
      line = `NO-GO — ${err.message}. Nothing was written by this run. Wait for it and run again.`;
      say(`\n${line}`);
      return { ok: false, line, report };
    }
    Object.assign(report, out);
    say(`  ✓ ${out.imported} bills; written now: ${out.wrote.invoice} invoices, ${out.wrote.charges} charges, ${out.wrote.payments} payments, ${out.wrote.credits} credits, ${out.wrote.reversals} reversals`);
    for (const c of out.changed) say(`    CHANGED IN CLIO, left as stored — bill ${c.number} (case ${c.case_id}): ${c.reason}`);
    for (const f of out.failed) say(`    REFUSED, not written — bill ${f.number} (case ${f.case_id}): ${f.code} ${f.reason}`);
    for (const d of out.differing) say(`    BALANCE DIFFERS — bill ${d.number} (case ${d.case_id}): Clio says ${money(d.clio_due_minor)} due, the ledger derives ${money(d.derived_minor)}`);
    ok = out.failed.length === 0;
    const notes = `${out.changed.length} changed in Clio and left as stored, ${out.differing.length} whose balance differs from Clio's, ${planned.skipped.length} left out, ${orphans.length} stored and not covered`;
    line = ok
      ? `GO — ${out.imported} of ${planned.bills.length} bills are imported and up to date (${notes}; each is listed above).`
      : `NO-GO — ${out.failed.length} bills were refused and not written (listed above); ${out.imported} are imported (${notes}). Run it again; if the same bills are refused, paste the REFUSED lines to Claude.`;
  }
  // bills Clio voided after they were imported: void here, their entries still in the ledger
  report.void_with_entries = await mirror.voidWithEntries(db);
  for (const v of report.void_with_entries) say(`    VOID IN CLIO, ${v.entries} entries still in the ledger — bill ${v.number === null ? `(Clio id ${v.bill_id})` : v.number} (case ${v.case_id}): they add ${money(v.derived_minor)} to what the case owes`);
  if (report.void_with_entries.length) line += ` ${report.void_with_entries.length} void bills still have ledger entries (listed above).`;
  if (reportPath) fs.writeFileSync(reportPath, JSON.stringify(report, null, 1));
  say(`\n${line}`);
  return { ok, line, report };
}

module.exports = { parseArgs, readData, readMaps, run };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  (async () => {
    let db;
    try {
      const args = parseArgs(process.argv.slice(2));
      if (args.error) throw new Error(args.error);
      const data = readData(path.resolve(args.from));
      const { ensureSqlProxy } = require('./ensure-sql-proxy');
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'database']) if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      if (process.env.password == null) throw new Error('missing env var "password" (is .env present?)');
      db = require('mysql2/promise').createPool({
        host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined, user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15000, connectionLimit: 2,
      });
      // a bill waits a short while for a row staff are saving, then is listed as refused — it never queues behind them for long
      db.pool.on('connection', (c) => c.query('SET SESSION innodb_lock_wait_timeout = 10'));
      const r = await run(db, { ...args, data, reportPath: path.join(path.resolve(args.from), 'import_report.json') });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${db ? 'finish' : 'start'}. A bill is written whole or not at all; run it again.`);
      process.exitCode = 1;
    } finally {
      if (db) await db.end().catch(() => {});
    }
  })();
}
