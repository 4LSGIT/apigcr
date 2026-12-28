#!/usr/bin/env node
// scripts/leadsL2bMigrate.js
//
/**
 * Leads L2b — text-message consent on a booking view. Three statements, each
 * run only where its work is not already done:
 *
 *   booking_views.sms_consent_mode   varchar(12) NULL — NULL = off, 'notice',
 *                                    'required' (lib/bookingConsent.js)
 *   booking_views.sms_consent_text   varchar(600) NULL — the view's wording
 *   appts.appt_intake                its COMMENT only: the snapshot now also
 *                                    holds `consent` (the wording as shown)
 *
 * Each is ONE statement, built below from one list — the list the result is
 * read back against, so what is written and what is verified cannot differ
 * (ref/migrations/2026-12-28_leads_l2b_sms_consent.sql holds the same text;
 * tests/leadsL2b.migrate.test.js keeps the two together):
 *
 *   ALTER TABLE booking_views ADD COLUMN <name> varchar(n) DEFAULT NULL COMMENT '…', ALGORITHM=INSTANT
 *   ALTER TABLE appts MODIFY COLUMN appt_intake json DEFAULT NULL COMMENT '…', ALGORITHM=INSTANT
 *
 * ALGORITHM=INSTANT is written out, not left to the server: adding a nullable
 * column at the end of an InnoDB table, and changing a column's comment with
 * its definition otherwise unchanged, are metadata-only changes on MySQL
 * 8.0.12 and later (production is 8.4) — no table copy, no rebuild, no row
 * touched. Written out, the server REFUSES the statement where it cannot do
 * it that way instead of quietly rebuilding `appts` under every booking and
 * every calendar read; a refusal changes nothing and is this script's NO-GO.
 * The two new columns take the table's collation (utf8mb4_general_ci, checked
 * first); the MODIFY restates appt_intake exactly as leads L2a made it —
 * json, NULL default — and is sent only when the column reads back as exactly
 * that with L2a's comment.
 *
 * Every new column is NULL on every existing row, and NULL is "as before": no
 * view shows consent wording until staff set one. No index, no data written.
 *
 * DEPLOY ORDER (SQL first): run THIS, then land + deploy L2b. Deployed first,
 * the code names the two booking_views columns in ONE place that writes:
 * saving a booking view (create or edit, any field) answers 500 until this
 * has run. Nothing else breaks: the public page reads the view with SELECT *,
 * finds no mode and books exactly as before — no consent shown, none
 * recorded — and the appt_intake comment is documentation only.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/leadsL2bMigrate.js           # CHECK — read-only, prints the plan
 *   node scripts/leadsL2bMigrate.js --apply   # do what is not done, verify all three
 *
 * Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE
 * and resumable: every run reads the live state first and --apply sends only
 * the statements whose work is absent, so a run that stopped part-way picks
 * up at the next. A column that is there with any other shape (type, null,
 * default, collation, comment) is a NO-GO, never altered — the one comment
 * this script changes is changed only from the exact text L2a wrote. One
 * connection, lock_wait_timeout 5: an ALTER queued behind a long transaction
 * would stall every query on the table for as long as it waited, and the
 * global default is a year.
 */
'use strict';

const GC = 'utf8mb4_general_ci';
const SELF = 'node scripts/leadsL2bMigrate.js';

// What leads L2a wrote on appts.appt_intake (scripts/leadsL2aMigrate.js), frozen
// here: this script is the record of its own run and must not change meaning
// when that one is edited.
const L2A_INTAKE_COMMENT = 'Leads L2a: what the booking page asked and the visitor answered, AS SHOWN when this appointment was booked: {v, view_id, view_slug, questions: [{id, label, type, required, options?, answer}], typed_phone?}. A snapshot: never re-read from booking_views, never edited. typed_phone = the number typed by a visitor matched to the contact by email (not the contact\'s). NULL = nothing to record: not booked on a public page, a page that asked nothing (and no such number), or before L2a; a reschedule successor has none. Visitor-typed TEXT: show as text only';

// kind 'add'     the column is absent → ADD COLUMN; present → must match.
// kind 'comment' the column must exist as written here; its comment is `from`
//                (→ MODIFY) or `comment` (done); any other text is a NO-GO.
const COLUMNS = Object.freeze([
  { kind: 'add', table: 'booking_views', name: 'sms_consent_mode', type: 'varchar(12)', coll: GC,
    comment: 'Leads L2b: text-message consent on this view\'s public page. NULL = off (nothing shown, nothing recorded); notice = sms_consent_text is shown above the Book button, no checkbox; required = a checkbox with the wording that must be ticked, the booking is refused otherwise. App-validated (lib/bookingConsent.js MODES), not DB-enforced; a value that does not pass shows nothing and is alerted. With a mode, every booking stores the wording as shown in appts.appt_intake (consent) and writes one web_form opt-in to comm_consent_events for the contact\'s own number, never for a number that is opted out' },
  { kind: 'add', table: 'booking_views', name: 'sms_consent_text', type: 'varchar(600)', coll: GC,
    comment: 'Leads L2b: the consent wording this view shows, plain TEXT, at most 600 characters; required when sms_consent_mode is set, kept when it is NULL. The firm\'s own wording, approved by its attorney: the code supplies none. Shown as text only, never as markup. The public config sends it with the mode and nothing else' },
  { kind: 'comment', table: 'appts', name: 'appt_intake', type: 'json', coll: null, from: L2A_INTAKE_COMMENT,
    comment: 'Leads L2a + L2b: what the booking page asked and showed, AS SHOWN when this appointment was booked: {v, view_id, view_slug, questions: [{id, label, type, required, options?, answer}], typed_phone?, consent?}. A snapshot: never re-read from booking_views, never edited. typed_phone = the number typed by a visitor matched to the contact by email (not the contact\'s). consent (L2b) = the view\'s text-message consent as shown, the evidence: {mode notice | required, text, ticked? (required only), view_id, host, ip, user_agent, at (ISO, UTC)}; the ledger event is comm_consent_events source web_form. NULL = nothing to record: not booked on a public page, a page that asked nothing and showed no consent wording (and no such number), or before L2a; a reschedule successor has none. Visitor-typed TEXT and the firm\'s wording: show as text only' },
]);

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const alterSql = (c) => (c.kind === 'add'
  ? `ALTER TABLE ${c.table} ADD COLUMN ${c.name} ${c.type} DEFAULT NULL COMMENT ${sqlString(c.comment)}, ALGORITHM=INSTANT`
  : `ALTER TABLE ${c.table} MODIFY COLUMN ${c.name} ${c.type} DEFAULT NULL COMMENT ${sqlString(c.comment)}, ALGORITHM=INSTANT`);
const ALTERS = Object.freeze(COLUMNS.map(alterSql));
const label = (c) => `${c.table}.${c.name}`;
const what = (c) => (c.kind === 'add' ? `add ${label(c)}` : `set the comment of ${label(c)}`);

/**
 * One column, live → { exists, done, problems }.
 *   add      absent → not done, no problem. Present → done, compared with what this script adds.
 *   comment  absent → a problem (L2a has not run). Present → its shape is compared; done when
 *            the comment is this script's, not done when it is L2a's, a problem otherwise.
 */
async function columnState(conn, c) {
  const [rows] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt,
            COLLATION_NAME AS coll, EXTRA AS extra, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [c.table, c.name]);
  if (!rows.length) {
    if (c.kind === 'add') return { exists: false, done: false, problems: [] };
    return { exists: false, done: false, problems: [`${label(c)} does not exist — leads L2a's migration (scripts/leadsL2aMigrate.js) has not run on this database`] };
  }
  const r = rows[0];
  const problems = [];
  if (r.type !== c.type) problems.push(`${label(c)} is ${r.type}, not ${c.type}`);
  if (r.nullable !== 'YES') problems.push(`${label(c)} is NOT NULL`);
  if (r.dflt !== null) problems.push(`${label(c)} has the default ${JSON.stringify(r.dflt)}, not NULL`);
  if (r.coll !== c.coll) problems.push(`${label(c)} has the collation ${r.coll}, not ${c.coll === null ? 'none (a json column has none)' : c.coll}`);
  if (r.extra) problems.push(`${label(c)} carries "${r.extra}"`);
  let done = true;
  if (r.comment !== c.comment) {
    if (c.kind === 'comment' && r.comment === c.from) done = false;
    else problems.push(`${label(c)} has another comment`);
  }
  return { exists: true, done: done && !problems.length, problems };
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
      WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE IN ('appts', 'booking_views')`);
  // Not a problem for the ALTERs (a trigger that names no new column is
  // untouched by them) — but this script was written for tables without one.
  if (trg.length) problems.push(`appts / booking_views have ${trg.length} trigger(s) (${trg.map((x) => x.name).join(', ')}) — they had none when this script was written; read them before altering a column`);
  return problems;
}

/** How big the tables are and how the ALTERs will run, for the CHECK output. Never a reason to stop. */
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
  lines.push('ADD COLUMN … varchar DEFAULT NULL and a COMMENT-only MODIFY, ALGORITHM=INSTANT: metadata only on MySQL 8.0.12+ — no table copy, no rebuild, rows untouched. A server that cannot do it instantly refuses the statement (nothing changed).');
  return lines;
}

/** CHECK (apply:false) or write + verify (apply:true). → { ok, line, added: [labels done by this run] } */
async function run(conn, { apply = false, say = console.log } = {}) {
  const added = [];
  const end = (ok, line) => { say(line); return { ok, line, added }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Leads L2b — ${COLUMNS.length} statements — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  const base = await baseProblems(conn);
  if (base.length) {
    base.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }

  (await facts(conn)).forEach((x) => say(`  · ${x}`));

  // The whole live state is read and judged BEFORE the first write: a column
  // of another shape stops the run with nothing changed.
  const todo = [];
  const wrong = [];
  for (const c of COLUMNS) {
    const st = await columnState(conn, c);
    say(`${label(c)}: ${st.problems.length ? 'NOT as expected' : (st.done ? 'as expected — nothing to do' : `to do: ${what(c)}`)}`);
    wrong.push(...st.problems);
    if (!st.problems.length && !st.done) todo.push(c);
  }
  if (wrong.length) {
    wrong.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — a column is not as this script expects (above); it alters nothing it did not expect. Nothing was changed.');
  }
  if (!todo.length) return end(true, 'GO — both columns and the comment are in place as expected; nothing to apply. Next: land + deploy leads L2b.');

  if (!apply) {
    say(`\nPlan (${todo.length} statement${todo.length === 1 ? '' : 's'}):\n${todo.map((c) => alterSql(c) + ';').join('\n')}\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${SELF} --apply`);
  }

  for (const c of todo) {
    try {
      await conn.query(alterSql(c));
    } catch (err) {
      return end(false, `NO-GO — could not ${what(c)}: ${err.code || ''} ${err.message}. A failed ALTER changes nothing${added.length ? `; already done: ${added.join(', ')}` : ''}. Re-run ${SELF} (CHECK), then --apply: it does only what is not done.`);
    }
    added.push(label(c));
    say(`  ✓ ${c.kind === 'add' ? 'added' : 'comment set on'} ${label(c)}`);
  }

  const after = [];
  for (const c of COLUMNS) {
    const st = await columnState(conn, c);
    after.push(...st.problems);
    if (!st.problems.length && !st.done) after.push(`${label(c)}: ${what(c)} is still to do`);
  }
  if (after.length) {
    after.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
  }
  say('  ✓ verified: all three read back exactly as written — type, NULL default, collation, comment');
  return end(true, 'GO — migration applied. Next: land + deploy leads L2b (any commit regenerates ref/database.sql).');
}

module.exports = { run, columnState, baseProblems, facts, COLUMNS, ALTERS, alterSql, L2A_INTAKE_COMMENT };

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
