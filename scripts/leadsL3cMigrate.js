#!/usr/bin/env node
// scripts/leadsL3cMigrate.js
//
/**
 * Leads L3c — one nullable JSON column: the visit an appointment was booked
 * on, kept on the appointment.
 *
 *   appts.appt_attribution   json NULL — a copy of the page_visits row the
 *                            booking page named when it booked (the visit's
 *                            id and time, the host it was served on, and
 *                            where the visitor came from). NULL = none.
 *
 * ONE statement, built below from one list — the list the result is read back
 * against, so what is written and what is verified cannot differ
 * (ref/migrations/2026-12-29_leads_l3c_appt_attribution.sql holds the same
 * text; tests/leadsL3c.migrate.test.js keeps the two together):
 *
 *   ALTER TABLE appts ADD COLUMN appt_attribution json DEFAULT NULL COMMENT '…', ALGORITHM=INSTANT
 *
 * ALGORITHM=INSTANT is written out, not left to the server: a nullable column
 * added at the end of an InnoDB table is a metadata-only change on MySQL
 * 8.0.12 and later (production is 8.4) — no table copy, no rebuild, no row
 * touched. Written out, the server REFUSES the statement where it cannot do
 * it that way instead of quietly rebuilding `appts` under every booking and
 * every calendar read; a refusal changes nothing and is this script's NO-GO.
 *
 * The column is NULL on every existing row, and NULL is "as before". No index,
 * no foreign key, no data written. page_visits is not altered: its appt_id
 * column has been there since leads L3a, and this script only checks that it
 * is (an appointment's attribution is the other half of that column).
 *
 * DEPLOY ORDER (SQL first): run THIS on every tenant schema, then land +
 * deploy L3c. Deployed first, the code fails soft: a booking whose page names
 * a visit is made exactly as before, WITHOUT its attribution (the two
 * statements that name the new column run under a savepoint inside the
 * appointment's transaction and are undone alone), and ONE warning alert a
 * day (booking_attribution_failed) says so. Every other booking, and every
 * other writer of appts, never names the column.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/leadsL3cMigrate.js                        # CHECK — read-only, prints the plan
 *   node scripts/leadsL3cMigrate.js --apply                # add the column if absent, verify
 *   node scripts/leadsL3cMigrate.js --database <schema> [--apply]   # another tenant's schema
 *   node scripts/tenants.js migrate scripts/leadsL3cMigrate.js [--apply]   # every tenant (ref/TENANCY_RUNBOOK.md)
 *   With admin_user and admin_password set in the environment the run connects as that account
 *   (root through the Auth Proxy: the .env account holds nothing on another tenant's schema).
 *
 * Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE:
 * every run reads the live state first and --apply sends the statement only
 * when the column is absent. A column that is there with any other shape
 * (type, null, default, collation, comment) is a NO-GO, never altered. One
 * connection, lock_wait_timeout 5: an ALTER queued behind a long transaction
 * would stall every query on the table for as long as it waited, and the
 * global default is a year. It asks information_schema about DATABASE() and
 * qualifies no table with a schema name.
 */
'use strict';

const GC = 'utf8mb4_general_ci';
const SELF = 'node scripts/leadsL3cMigrate.js';

const COLUMNS = Object.freeze([
  { table: 'appts', name: 'appt_attribution', type: 'json', coll: null,
    comment: 'Leads L3c: the visit this appointment was booked on, copied at booking from the page_visits row the booking page named: {v, visit_id, visited_at (ISO, UTC), host, src, utm_source, utm_medium, utm_campaign, ref_host, ad}; a value the visit did not have is null. '
      + 'Written by apptService.createAppt in the appointment\'s own transaction, together with page_visits.appt_id of that row: one visit names one appointment, and visit_id is the row whose appt_id is this appointment. A copy: never re-read, never edited; never the visit\'s token or its visitor_day_hash. '
      + 'NULL = none: not booked on a public page, a page that named no visit or one not usable (another view\'s, older than a day, already taken by another booking), or before L3c; a reschedule successor has none (the first appointment keeps it). appt_source is separate and unchanged. Values a visitor\'s address supplied: show as text only' },
]);

// The other half, made by leads L3a (scripts/leadsL3aMigrate.js) and only CHECKED here.
const NEEDS = Object.freeze([{ table: 'page_visits', name: 'appt_id' }]);

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const alterSql = (c) => `ALTER TABLE ${c.table} ADD COLUMN ${c.name} ${c.type} DEFAULT NULL COMMENT ${sqlString(c.comment)}, ALGORITHM=INSTANT`;
const ALTERS = Object.freeze(COLUMNS.map(alterSql));
const label = (c) => `${c.table}.${c.name}`;

/** One column, live → { exists, problems }. Absent is no problem; present, it is compared with what this script adds. */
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
  if (r.coll !== c.coll) problems.push(`${label(c)} has the collation ${r.coll}, not none (a json column has none)`);
  if (r.extra) problems.push(`${label(c)} carries "${r.extra}"`);
  if (r.comment !== c.comment) problems.push(`${label(c)} has another comment`);
  return { exists: true, problems };
}

/** What the ALTER rests on, live → the problems (none = it may run). */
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
  for (const n of NEEDS) {
    const [rows] = await conn.query(
      `SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [n.table, n.name]);
    if (!rows.length) problems.push(`${label(n)} does not exist — leads L3a's migration (scripts/leadsL3aMigrate.js) has not run on this database; run it first`);
  }
  const [trg] = await conn.query(
    `SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS
      WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = 'appts'`);
  // Not a problem for the ALTER (a trigger that names no new column is
  // untouched by it) — but this script was written for a table without one.
  if (trg.length) problems.push(`appts has ${trg.length} trigger(s) (${trg.map((x) => x.name).join(', ')}) — it had none when this script was written; read them before adding a column`);
  return problems;
}

/** How big the table is and how the ALTER will run, for the CHECK output. Never a reason to stop. */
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
    lines.push(`${table}: about ${t ? t.n : '?'} rows, ${t ? Math.round(Number(t.bytes) / 1024) : '?'} KB, ROW_FORMAT=${t ? t.rowFormat : '?'}, instant row versions so far: ${versions} (the engine allows 64)`);
  }
  lines.push('ADD COLUMN … json DEFAULT NULL, ALGORITHM=INSTANT: metadata only on MySQL 8.0.12+ — no table copy, no rebuild, rows untouched. A server that cannot do it instantly refuses the statement (nothing added).');
  return lines;
}

/** CHECK (apply:false) or write + verify (apply:true). → { ok, line, added: [labels done by this run] } */
async function run(conn, { apply = false, say = console.log, self = SELF } = {}) {
  const added = [];
  const end = (ok, line) => { say(line); return { ok, line, added }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Leads L3c — appts.appt_attribution — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  const base = await baseProblems(conn);
  if (base.length) {
    base.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }

  (await facts(conn)).forEach((x) => say(`  · ${x}`));

  // The whole live state is read and judged BEFORE the first write.
  const todo = [];
  const wrong = [];
  for (const c of COLUMNS) {
    const st = await columnState(conn, c);
    say(`${label(c)}: ${st.problems.length ? 'NOT as expected' : (st.exists ? 'as expected — nothing to do' : 'absent — to add')}`);
    wrong.push(...st.problems);
    if (!st.exists) todo.push(c);
  }
  if (wrong.length) {
    wrong.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — a column is there with another shape (above); this script alters nothing it did not add. Nothing was changed.');
  }
  if (!todo.length) return end(true, 'GO — the column is in place as expected; nothing to apply. Next: land + deploy leads L3c.');

  if (!apply) {
    say(`\nPlan (${todo.length} statement${todo.length === 1 ? '' : 's'}):\n${todo.map((c) => alterSql(c) + ';').join('\n')}\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${self} --apply`);
  }

  for (const c of todo) {
    try {
      await conn.query(alterSql(c));
    } catch (err) {
      return end(false, `NO-GO — could not add ${label(c)}: ${err.code || ''} ${err.message}. A failed ALTER changes nothing. Re-run ${self} (CHECK), then --apply.`);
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
  say('  ✓ verified: the column reads back exactly as written — type, NULL default, no collation, comment');
  return end(true, 'GO — migration applied. Next: the same on every other tenant schema (node scripts/tenants.js migrate scripts/leadsL3cMigrate.js --apply runs them all), then land + deploy leads L3c (any commit regenerates ref/database.sql).');
}

/** argv → { apply, database } or { error }. */
function parseArgs(argv) {
  const out = { apply: false, database: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply' && !out.apply) out.apply = true;
    else if (a === '--database' && out.database === null && /^[A-Za-z0-9_]{1,64}$/.test(argv[i + 1] || '')) out.database = argv[++i];
    else return { error: `Unknown or malformed arguments: ${argv.join(' ')}` };
  }
  return out;
}

module.exports = { run, columnState, baseProblems, facts, parseArgs, COLUMNS, NEEDS, ALTERS, alterSql };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
  const path = require('path');
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.log(`${args.error}\n\nNO-GO — pass nothing (CHECK), --apply, and optionally --database <schema>. Nothing was changed.`);
    process.exit(1);
  }
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      // admin_user / admin_password in the environment: another ACCOUNT on the same server (root, for a
      // tenant's schema the .env account holds nothing on). Both or neither; never an argument, never printed.
      const admin = process.env.admin_user ? String(process.env.admin_user) : null;
      if (admin && process.env.admin_password === undefined) throw new Error('admin_user is set without admin_password — set both, or neither');
      if (!admin && process.env.admin_password !== undefined) throw new Error('admin_password is set without admin_user — set both, or neither');
      conn = mysql.createConnection({
        host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined,
        user: admin || process.env.user, password: admin ? process.env.admin_password : process.env.password,
        database: args.database || process.env.database, timezone: 'Z', connectTimeout: 15_000,
      }).promise();
      const self = args.database ? `${SELF} --database ${args.database}` : SELF;
      const r = await run(conn, { apply: args.apply, self });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. Nothing was changed unless a line above says ✓.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
