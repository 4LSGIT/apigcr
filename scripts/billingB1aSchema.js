#!/usr/bin/env node
// scripts/billingB1aSchema.js
//
/**
 * Billing B1a — the engine's first six tables and the triggers that keep
 * money history fixed (ref/BILLING_DESIGN.md):
 *   billing_funds, billing_items, billing_invoices, billing_charges,
 *   billing_payments, billing_ledger
 *   billing_ledger_no_update / _no_delete            (the ledger is append-only)
 *   billing_ledger_reversal_insert                   (a reversal mirrors what it reverses)
 *   billing_charges_posted_no_update / _no_delete    (a posted charge is fixed, its invoice excepted)
 *   billing_payments_fixed_update                    (an attempt keeps payer, fund, amount, currency)
 *   billing_funds_used_update                        (a used fund keeps kind and currency)
 * The statements are read from ref/migrations/2026-12-29_billing_b1a_ledger.sql,
 * so the file and the applied schema cannot differ. The shape each object must
 * have once it exists is scripts/billingB1aSchema.expected.json, taken from a
 * MySQL 8.4 server the file was applied to (tests/billingB1aSchema.mysql.test.js
 * fails when the file and that record part).
 *
 * Additive only: new tables, no existing table is touched. Nothing reads them
 * until the B1b backend, so this is the SQL step of that deploy.
 *
 *   node scripts/tenants.js migrate scripts/billingB1aSchema.js            # CHECK, every tenant
 *   node scripts/tenants.js migrate scripts/billingB1aSchema.js --apply
 *
 * CHECK (default), read-only: every object is absent, or present with exactly
 * the recorded shape. A HALF state is fine: --apply creates what is missing,
 * in the file's order, and verifies the whole. Anything misshapen is NO-GO and
 * nothing is changed.
 *
 * ONE connection; session time_zone +00:00, lock_wait_timeout 10.
 * The triggers' definer is the account that runs this: root under
 * `tenants.js migrate`, as for the triggers earlier migrations created. The
 * definer is not compared (it differs by environment); ref/INFRA_GCP.md §7
 * says what a definer that no longer exists does.
 * It loads no app module: the tenant runner's child differs from tenant 1's
 * only in `database` and the login.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const MIGRATION = path.join(__dirname, '..', 'ref', 'migrations', '2026-12-29_billing_b1a_ledger.sql');
const EXPECTED = path.join(__dirname, 'billingB1aSchema.expected.json');
const SEPARATOR = /^-- ;;$/m;
const TABLES = Object.freeze(['billing_funds', 'billing_items', 'billing_invoices', 'billing_charges', 'billing_payments', 'billing_ledger']);
const TRIGGERS = Object.freeze([
  'billing_ledger_no_update', 'billing_ledger_no_delete', 'billing_ledger_reversal_insert',
  'billing_charges_posted_no_update', 'billing_charges_posted_no_delete',
  'billing_payments_fixed_update', 'billing_funds_used_update',
]);

/** The file's statements, in order: [{ kind: 'table' | 'trigger', name, sql }]. */
function statements(file = MIGRATION) {
  const out = [];
  for (const chunk of fs.readFileSync(file, 'utf8').split(SEPARATOR)) {
    const sql = chunk.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n').trim();
    if (!sql) continue;
    const t = /^CREATE TABLE IF NOT EXISTS (\w+) \(/.exec(sql);
    const g = /^CREATE TRIGGER (\w+) /.exec(sql);
    if (!t && !g) throw new Error(`the migration file holds a statement that is neither CREATE TABLE IF NOT EXISTS nor CREATE TRIGGER: ${sql.slice(0, 60)}`);
    out.push({ kind: t ? 'table' : 'trigger', name: (t || g)[1], sql });
  }
  return out;
}

const squash = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
/** A CHECK clause as information_schema renders it, without the charset introducers and the escaping of quotes, which follow the connection that created it. */
const checkText = (s) => squash(s).replace(/_utf8mb4\\?'/g, "'").replace(/\\'/g, "'");

/** The live shape of every billing B1a object that exists: { tables: { name → … }, triggers: { name → … } }. */
async function shape(conn) {
  const inList = TABLES.map(() => '?').join(',');
  const tables = {};
  const [trows] = await conn.query(
    `SELECT TABLE_NAME AS name, ENGINE AS engine, TABLE_COLLATION AS coll, TABLE_COMMENT AS comment
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${inList})`, TABLES);
  for (const t of trows) tables[t.name] = { engine: t.engine, collation: t.coll, comment: t.comment, columns: [], indexes: {}, foreignKeys: {}, checks: {} };

  const [cols] = await conn.query(
    `SELECT TABLE_NAME AS tbl, COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt,
            COLLATION_NAME AS coll, EXTRA AS extra, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${inList})
      ORDER BY TABLE_NAME, ORDINAL_POSITION`, TABLES);
  for (const c of cols) {
    tables[c.tbl].columns.push({
      name: c.name, type: String(c.type).toLowerCase(), nullable: c.nullable, default: c.dflt == null ? null : String(c.dflt),
      collation: c.coll || null, extra: String(c.extra || '').toLowerCase(), comment: c.comment || '',
    });
  }

  const [idx] = await conn.query(
    `SELECT TABLE_NAME AS tbl, INDEX_NAME AS name, NON_UNIQUE AS nonUnique, COLUMN_NAME AS col, SUB_PART AS subPart, IS_VISIBLE AS visible
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${inList})
      ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`, TABLES);
  for (const r of idx) {
    const t = tables[r.tbl];
    if (!t.indexes[r.name]) t.indexes[r.name] = { unique: Number(r.nonUnique) === 0, visible: String(r.visible).toUpperCase() === 'YES', columns: [] };
    t.indexes[r.name].columns.push(r.subPart == null ? r.col : `${r.col}(${r.subPart})`);   // a prefix index is another index
  }

  const [fks] = await conn.query(
    `SELECT k.TABLE_NAME AS tbl, k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS rtbl,
            k.REFERENCED_COLUMN_NAME AS rcol, r.UPDATE_RULE AS onUpdate, r.DELETE_RULE AS onDelete
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
      WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME IN (${inList}) AND k.REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME`, TABLES);
  for (const f of fks) tables[f.tbl].foreignKeys[f.name] = { column: f.col, references: `${f.rtbl}.${f.rcol}`, onUpdate: f.onUpdate, onDelete: f.onDelete };

  const [cks] = await conn.query(
    `SELECT t.TABLE_NAME AS tbl, c.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS clause, t.ENFORCED AS enforced
       FROM information_schema.TABLE_CONSTRAINTS t
       JOIN information_schema.CHECK_CONSTRAINTS c
         ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME
      WHERE t.TABLE_SCHEMA = DATABASE() AND t.CONSTRAINT_TYPE = 'CHECK' AND t.TABLE_NAME IN (${inList})
      ORDER BY t.TABLE_NAME, c.CONSTRAINT_NAME`, TABLES);
  for (const c of cks) tables[c.tbl].checks[c.name] = { clause: checkText(c.clause), enforced: String(c.enforced).toUpperCase() === 'YES' };

  const triggers = {};
  const [trg] = await conn.query(
    `SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tbl, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event, ACTION_STATEMENT AS body
       FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME IN (${TRIGGERS.map(() => '?').join(',')})`, TRIGGERS);
  for (const g of trg) triggers[g.name] = { table: g.tbl, timing: g.timing, event: g.event, body: squash(g.body) };

  // A trigger on these tables that this migration does not know is a difference too.
  const [other] = await conn.query(
    `SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS
      WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE IN (${inList}) ORDER BY TRIGGER_NAME`, TABLES);
  const unknownTriggers = other.map((r) => r.name).filter((n) => !TRIGGERS.includes(n));

  return { tables, triggers, unknownTriggers };
}

function expected() { return JSON.parse(fs.readFileSync(EXPECTED, 'utf8')); }

/** Differences between what exists and the record; an absent object is not a difference. → string[] */
function problems(live, want = expected()) {
  const out = [];
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  for (const name of TABLES) {
    const got = live.tables[name];
    if (!got) continue;
    const w = want.tables[name];
    for (const k of ['engine', 'collation', 'comment']) if (got[k] !== w[k]) out.push(`${name}: ${k} is "${got[k]}", expected "${w[k]}"`);
    const gn = got.columns.map((c) => c.name).join(', ');
    const wn = w.columns.map((c) => c.name).join(', ');
    if (gn !== wn) out.push(`${name}: columns are (${gn}), expected (${wn})`);
    for (const wc of w.columns) {
      const gc = got.columns.find((c) => c.name === wc.name);
      if (!gc) continue;
      for (const k of ['type', 'nullable', 'default', 'collation', 'extra', 'comment']) {
        if (gc[k] !== wc[k]) out.push(`${name}.${wc.name}: ${k} is ${JSON.stringify(gc[k])}, expected ${JSON.stringify(wc[k])}`);
      }
    }
    for (const part of ['indexes', 'foreignKeys', 'checks']) {
      for (const k of Object.keys(w[part])) {
        if (!(k in got[part])) out.push(`${name}: ${part} ${k} is missing`);
        else if (!same(got[part][k], w[part][k])) out.push(`${name}: ${part} ${k} is ${JSON.stringify(got[part][k])}, expected ${JSON.stringify(w[part][k])}`);
      }
      for (const k of Object.keys(got[part])) if (!(k in w[part])) out.push(`${name}: unexpected ${part} ${k}`);
    }
  }
  for (const name of TRIGGERS) {
    const got = live.triggers[name];
    if (got && !same(got, want.triggers[name])) out.push(`trigger ${name} is ${JSON.stringify(got)}, expected ${JSON.stringify(want.triggers[name])}`);
  }
  for (const n of live.unknownTriggers) out.push(`unexpected trigger ${n} on a billing table`);
  return out;
}

/** CHECK (apply:false) or create what is missing and verify (apply:true). → { ok, line, applied } */
async function run(conn, { apply = false, say = console.log, file = MIGRATION } = {}) {
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 10');

  let stmts;
  try {
    stmts = statements(file);
  } catch (err) {
    const line = `NO-GO — ${err.message}. Nothing was changed.`;
    say(line);
    return { ok: false, line, applied: [] };
  }
  const named = stmts.map((s) => s.name).join(',');
  if (named !== [...TABLES, ...TRIGGERS].join(',')) {
    const line = `NO-GO — the migration file's statements are (${named}), expected (${[...TABLES, ...TRIGGERS].join(',')}). Nothing was changed.`;
    say(line);
    return { ok: false, line, applied: [] };
  }

  let live = await shape(conn);
  const has = (s, l) => (s.kind === 'table' ? !!l.tables[s.name] : !!l.triggers[s.name]);
  const todo = stmts.filter((s) => !has(s, live));
  for (const s of stmts) say(`${s.kind} ${s.name}: ${has(s, live) ? 'present' : 'absent — to do: create'}`);

  let bad = problems(live);
  if (bad.length) {
    bad.forEach((p) => say(`  ✗ ${p}`));
    const line = 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.';
    say(line);
    return { ok: false, line, applied: [] };
  }

  if (!apply) {
    const line = todo.length
      ? `CHECK OK — GO (${todo.length} to create). Next: the same command with --apply`
      : 'CHECK OK — the billing B1a schema is in place as expected. GO (nothing to apply).';
    say(line);
    return { ok: true, line, applied: [] };
  }

  const applied = [];
  for (const s of todo) {
    try {
      await conn.query(s.sql);
    } catch (err) {
      const line = `NO-GO — ${s.kind} ${s.name} failed: ${err.code || ''} ${err.message}. Re-run --apply (it resumes from here).`;
      say(line);
      return { ok: false, line, applied };
    }
    applied.push(s.name);
    say(`  ✓ created ${s.kind} ${s.name}`);
  }

  live = await shape(conn);
  const missing = stmts.filter((s) => !has(s, live)).map((s) => `${s.kind} ${s.name} still absent`);
  bad = problems(live).concat(missing);
  if (bad.length) {
    bad.forEach((p) => say(`  ✗ ${p}`));
    const line = 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.';
    say(line);
    return { ok: false, line, applied };
  }
  say('  ✓ verified: tables, columns, comments, keys, foreign keys, checks and triggers as recorded');
  const line = `${applied.length ? 'APPLIED' : 'ALREADY IN PLACE'} — billing B1a schema verified. GO.`;
  say(line);
  return { ok: true, line, applied };
}

module.exports = { run, shape, problems, statements, expected, checkText, MIGRATION, EXPECTED, TABLES, TRIGGERS };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      if (process.env.password == null) throw new Error('missing env var "password" (is .env present?)');
      conn = mysql.createConnection({
        host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined,
        user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
      }).promise();
      const r = await run(conn, { apply });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. Nothing was changed unless a line above says ✓.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
