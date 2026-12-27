#!/usr/bin/env node
// scripts/leadsL1bMigrate.js
//
/**
 * Leads L1b — three nullable columns, added only where absent:
 *
 *   booking_views.create_case_type   a booking on the view finds or makes a
 *                                    case of this type (routes/booking.js
 *                                    bookingCase); NULL = no case
 *   booking_views.share_image_url    the picture a link preview of the view
 *                                    shows (lib/shellMeta.js); NULL = the brand's
 *   brands.share_image_url           the same, for every booking page of the brand
 *
 * Each is ONE statement, built below from one list — the list the result is
 * read back against, so what is added and what is verified cannot differ
 * (ref/migrations/2026-12-28_leads_l1b_columns.sql holds the same text;
 * tests/leadsL1b.migrate.test.js keeps the two together):
 *
 *   ALTER TABLE <table> ADD COLUMN <name> varchar(n) DEFAULT NULL COMMENT '…'
 *
 * Every column is NULL on every existing row, and NULL is "as before": no view
 * makes a case and no page has a share image until staff set one. No index,
 * no foreign key, no data is written. The columns inherit their table's
 * utf8mb4_general_ci (ref/SCHEMA_CONVENTIONS.md) — the tables' collation is
 * asserted first.
 *
 * DEPLOY ORDER (SQL first): run THIS, then land + deploy L1b. Deployed first,
 * the code names the columns: saving a booking view or a brand answers 500
 * until this has run (reads, bookings and the public pages go on as before —
 * a view with no such column asks for no case and has no share image).
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/leadsL1bMigrate.js           # CHECK — read-only, prints the plan
 *   node scripts/leadsL1bMigrate.js --apply   # add what is absent, verify all three
 *
 * Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE
 * and resumable: every run reads the live state first and --apply adds only
 * the columns that are absent, so a run that stopped after one column picks up
 * at the next. A column that is there with any other shape (type, null,
 * default, collation, comment) is a NO-GO, never altered. One connection,
 * lock_wait_timeout 5: an ALTER queued behind a long transaction would stall
 * every query on the table for as long as it waited, and the global default
 * is a year.
 */
'use strict';

const GC = 'utf8mb4_general_ci';
const SELF = 'node scripts/leadsL1bMigrate.js';

const COLUMNS = Object.freeze([
  { table: 'booking_views', name: 'create_case_type', type: 'varchar(40)',
    comment: 'Leads L1b: a booking on this view belongs to a case. NULL = no case (the appointment is linked to the contact only). A value = one of the firm\'s case types (setting fe-case_types): the booking reuses the contact\'s open lead, else creates a case of this type, before the appointment is written (routes/booking.js bookingCase). App-validated, not DB-enforced' },
  { table: 'booking_views', name: 'share_image_url', type: 'varchar(500)',
    comment: 'Leads L1b: the picture a link preview of this booking page shows (og:image, lib/shellMeta.js). An https address of a PNG or JPG, never an SVG (lib/shareImageUrl). NULL = the brand\'s share_image_url, else the logo when it is not an SVG' },
  { table: 'brands', name: 'share_image_url', type: 'varchar(500)',
    comment: 'Leads L1b: the picture a link preview of the brand\'s booking pages shows (og:image, lib/shellMeta.js) unless the view has its own. An https address of a PNG or JPG, never an SVG (lib/shareImageUrl). NULL = none: the logo is used when it is not an SVG' },
]);

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const alterSql = (c) => `ALTER TABLE ${c.table} ADD COLUMN ${c.name} ${c.type} DEFAULT NULL COMMENT ${sqlString(c.comment)}`;
const ALTERS = Object.freeze(COLUMNS.map(alterSql));
const label = (c) => `${c.table}.${c.name}`;

/** One column, live → { exists, problems }: absent, or there and compared with what this script adds. */
async function columnState(conn, c) {
  const [rows] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt,
            COLLATION_NAME AS coll, EXTRA AS extra, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [c.table, c.name]);
  if (!rows.length) return { exists: false, problems: [] };
  const r = rows[0];
  const problems = [];
  if (r.type !== c.type) problems.push(`${label(c)} is ${r.type}, not ${c.type}`);
  if (r.nullable !== 'YES') problems.push(`${label(c)} is NOT NULL`);
  if (r.dflt !== null) problems.push(`${label(c)} has the default ${JSON.stringify(r.dflt)}, not NULL`);
  if (r.coll !== GC) problems.push(`${label(c)} has the collation ${r.coll}, not ${GC}`);
  if (r.extra) problems.push(`${label(c)} carries "${r.extra}"`);
  if (r.comment !== c.comment) problems.push(`${label(c)} has another comment`);
  return { exists: true, problems };
}

/** What the ALTERs rest on, live → the problems (none = they may run). */
async function baseProblems(conn) {
  const problems = [];
  for (const table of [...new Set(COLUMNS.map((c) => c.table))]) {
    const [[t]] = await conn.query(
      `SELECT TABLE_COLLATION AS coll, ENGINE AS engine FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`, [table]);
    if (!t) { problems.push(`the table ${table} does not exist in this database`); continue; }
    if (t.coll !== GC) problems.push(`${table}'s collation is ${t.coll}, not ${GC} — a new column would inherit it`);
    if (t.engine !== 'InnoDB') problems.push(`${table} is ${t.engine}, not InnoDB`);
  }
  return problems;
}

/** CHECK (apply:false) or add + verify (apply:true). → { ok, line, added: [labels] } */
async function run(conn, { apply = false, say = console.log } = {}) {
  const added = [];
  const end = (ok, line) => { say(line); return { ok, line, added }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Leads L1b — ${COLUMNS.length} columns — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  const base = await baseProblems(conn);
  if (base.length) {
    base.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }

  // The whole live state is read and judged BEFORE the first write: a column
  // of another shape stops the run with nothing added.
  const todo = [];
  const wrong = [];
  for (const c of COLUMNS) {
    const st = await columnState(conn, c);
    say(`${label(c)}: ${st.exists ? (st.problems.length ? 'present, NOT as expected' : 'present, as expected') : 'absent — to do: add'}`);
    if (st.exists && st.problems.length) wrong.push(...st.problems);
    if (!st.exists) todo.push(c);
  }
  if (wrong.length) {
    wrong.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — a column is there with another shape (above); this script never alters a column. Nothing was changed.');
  }
  if (!todo.length) return end(true, 'GO — all three columns are in place as expected; nothing to apply. Next: land + deploy leads L1b.');

  if (!apply) {
    say(`\nPlan (${todo.length} statement${todo.length === 1 ? '' : 's'}):\n${todo.map((c) => alterSql(c) + ';').join('\n')}\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${SELF} --apply`);
  }

  for (const c of todo) {
    try {
      await conn.query(alterSql(c));
    } catch (err) {
      return end(false, `NO-GO — adding ${label(c)} failed: ${err.code || ''} ${err.message}. A failed ALTER adds nothing${added.length ? `; already added: ${added.join(', ')}` : ''}. Re-run ${SELF} (CHECK), then --apply: it adds only what is absent.`);
    }
    added.push(label(c));
    say(`  ✓ added ${label(c)}`);
  }

  const after = [];
  for (const c of COLUMNS) {
    const st = await columnState(conn, c);
    if (!st.exists) after.push(`${label(c)} is still absent`);
    after.push(...st.problems);
  }
  if (after.length) {
    after.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
  }
  say('  ✓ verified: all three columns read back exactly as written — type, NULL default, collation, comment');
  return end(true, 'GO — migration applied. Next: land + deploy leads L1b (any commit regenerates ref/database.sql).');
}

module.exports = { run, columnState, baseProblems, COLUMNS, ALTERS, alterSql };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
  const path = require('path');
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const argv = process.argv.slice(2);
  if (argv.some((a) => a !== '--apply') || argv.length > 1) {
    console.log(`Unknown flags: ${argv.join(' ')}\n\nNO-GO — pass nothing (CHECK) or --apply. Nothing was changed.`);
    process.exit(1);
  }
  const apply = argv[0] === '--apply';
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      conn = mysql.createConnection({
        host: process.env.host, user: process.env.user, password: process.env.password,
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
