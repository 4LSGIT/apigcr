#!/usr/bin/env node
// scripts/leadsL2aMigrate.js
//
/**
 * Leads L2a — two nullable JSON columns, added only where absent:
 *
 *   booking_views.questions   the intake questions the view's public page asks
 *                             (lib/bookingQuestions.js); NULL = none
 *   appts.appt_intake         what a booking's view asked and was answered,
 *                             as shown at the time; NULL = nothing to record
 *                             (not booked through the public page, a page
 *                             that asked nothing, or booked before this)
 *
 * Each is ONE statement, built below from one list — the list the result is
 * read back against, so what is added and what is verified cannot differ
 * (ref/migrations/2026-12-28_leads_l2a_columns.sql holds the same text;
 * tests/leadsL2a.migrate.test.js keeps the two together):
 *
 *   ALTER TABLE <table> ADD COLUMN <name> json DEFAULT NULL COMMENT '…', ALGORITHM=INSTANT
 *
 * ALGORITHM=INSTANT is written out, not left to the server: adding a nullable
 * column at the end of an InnoDB table is a metadata-only change on MySQL
 * 8.0.12 and later (production is 8.4) — no table copy, no rebuild, the rows
 * are not touched, and it holds the metadata lock for an instant. Written out,
 * the server REFUSES the statement where it cannot do it that way instead of
 * quietly rebuilding `appts` under every booking and every calendar read; a
 * refusal adds nothing and is this script's NO-GO. `appts` has no trigger and
 * no foreign key; its one generated column (appt_end, STORED) does not stand in
 * the way of an instant ADD COLUMN.
 *
 * Every column is NULL on every existing row, and NULL is "as before": no view
 * asks a question and no appointment has answers until staff add questions.
 * No index, no data is written. A json column has no collation.
 *
 * DEPLOY ORDER (SQL first): run THIS, then land + deploy L2a. Deployed first,
 * the code names the columns: a booking that has something to record (its view
 * asks questions, or the visitor was matched by email and typed a number)
 * answers 500 (the appointment's transaction rolls back — nothing half-made)
 * and saving a booking view answers 500, until this has run. A booking on a
 * view that asks nothing names no new column; staff-made appointments,
 * reschedules and every read go on as before.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/leadsL2aMigrate.js           # CHECK — read-only, prints the plan
 *   node scripts/leadsL2aMigrate.js --apply   # add what is absent, verify both
 *
 * Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE
 * and resumable: every run reads the live state first and --apply adds only
 * the columns that are absent, so a run that stopped after one column picks up
 * at the next. A column that is there with any other shape (type, null,
 * default, comment) is a NO-GO, never altered. One connection,
 * lock_wait_timeout 5: an ALTER queued behind a long transaction would stall
 * every query on the table for as long as it waited, and the global default
 * is a year.
 */
'use strict';

const GC = 'utf8mb4_general_ci';
const SELF = 'node scripts/leadsL2aMigrate.js';

const COLUMNS = Object.freeze([
  { table: 'booking_views', name: 'questions', type: 'json',
    comment: 'Leads L2a: the intake questions this view\'s public page asks, at most 5: [{id, label, type, required, options?}], type short_text | long_text | yes_no | choice. NULL = none. An id is made once by the editor and never changes: an answer is keyed by it. App-validated (lib/bookingQuestions.js), not DB-enforced; a value that no longer passes is ignored at booking and alerted. The public config sends only the keys forPage names' },
  { table: 'appts', name: 'appt_intake', type: 'json',
    comment: 'Leads L2a: what the booking page asked and the visitor answered, AS SHOWN when this appointment was booked: {v, view_id, view_slug, questions: [{id, label, type, required, options?, answer}], typed_phone?}. A snapshot: never re-read from booking_views, never edited. typed_phone = the number typed by a visitor matched to the contact by email (not the contact\'s). NULL = nothing to record: not booked on a public page, a page that asked nothing (and no such number), or before L2a; a reschedule successor has none. Visitor-typed TEXT: show as text only' },
]);

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const alterSql = (c) => `ALTER TABLE ${c.table} ADD COLUMN ${c.name} ${c.type} DEFAULT NULL COMMENT ${sqlString(c.comment)}, ALGORITHM=INSTANT`;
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
  if (r.coll !== null) problems.push(`${label(c)} has the collation ${r.coll} — a json column has none`);
  if (r.extra) problems.push(`${label(c)} carries "${r.extra}"`);
  if (r.comment !== c.comment) problems.push(`${label(c)} has another comment`);
  return { exists: true, problems };
}

/** What the ALTERs rest on, live → the problems (none = they may run). */
async function baseProblems(conn) {
  const problems = [];
  for (const table of [...new Set(COLUMNS.map((c) => c.table))]) {
    const [[t]] = await conn.query(
      `SELECT TABLE_COLLATION AS coll, ENGINE AS engine, ROW_FORMAT AS rowFormat FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`, [table]);
    if (!t) { problems.push(`the table ${table} does not exist in this database`); continue; }
    if (t.coll !== GC) problems.push(`${table}'s collation is ${t.coll}, not ${GC}`);
    if (t.engine !== 'InnoDB') problems.push(`${table} is ${t.engine}, not InnoDB — ALGORITHM=INSTANT is InnoDB's`);
    if (/compressed/i.test(String(t.rowFormat || ''))) problems.push(`${table} is ROW_FORMAT=${t.rowFormat} — an instant ADD COLUMN is refused there`);
  }
  const [trg] = await conn.query(
    `SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS
      WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = 'appts'`);
  // Not a problem for the ALTER (a trigger that names no new column is
  // untouched by it) — but this script was written for an `appts` without one.
  if (trg.length) problems.push(`appts has ${trg.length} trigger(s) (${trg.map((x) => x.name).join(', ')}) — it had none when this script was written; read them before adding a column`);
  return problems;
}

/** How big the tables are and how the ALTER will run, for the CHECK output. Never a reason to stop. */
async function facts(conn) {
  const lines = [];
  for (const table of [...new Set(COLUMNS.map((c) => c.table))]) {
    const [[t]] = await conn.query(
      `SELECT TABLE_ROWS AS n, DATA_LENGTH AS bytes, ROW_FORMAT AS rowFormat FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`, [table]);
    let versions = 'not readable by this account';
    try {
      const [[v]] = await conn.query(
        `SELECT TOTAL_ROW_VERSIONS AS n FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), '/', ?)`, [table]);
      if (v) versions = String(v.n);
    } catch (_) { /* the PROCESS privilege is needed; without it the line says so */ }
    lines.push(`${table}: about ${t ? t.n : '?'} rows, ${t ? Math.round(Number(t.bytes) / 1024) : '?'} KB, ROW_FORMAT=${t ? t.rowFormat : '?'}, instant row versions so far: ${versions}`);
  }
  lines.push('ADD COLUMN … json DEFAULT NULL, ALGORITHM=INSTANT: metadata only on MySQL 8.0.12+ — no table copy, no rebuild, rows untouched. A server that cannot do it instantly refuses the statement (nothing added).');
  return lines;
}

/** CHECK (apply:false) or add + verify (apply:true). → { ok, line, added: [labels] } */
async function run(conn, { apply = false, say = console.log } = {}) {
  const added = [];
  const end = (ok, line) => { say(line); return { ok, line, added }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Leads L2a — ${COLUMNS.length} columns — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  const base = await baseProblems(conn);
  if (base.length) {
    base.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }

  (await facts(conn)).forEach((x) => say(`  · ${x}`));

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
  if (!todo.length) return end(true, 'GO — both columns are in place as expected; nothing to apply. Next: land + deploy leads L2a.');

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
  say('  ✓ verified: both columns read back exactly as written — json, NULL default, comment');
  return end(true, 'GO — migration applied. Next: land + deploy leads L2a (any commit regenerates ref/database.sql).');
}

module.exports = { run, columnState, baseProblems, facts, COLUMNS, ALTERS, alterSql };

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
