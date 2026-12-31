#!/usr/bin/env node
// scripts/systemAlertsSentToOperatorComments.js
//
// Tenancy E2 — COMMENT-ONLY: the comments of system_alerts.sent_to_operator_at
// and sent_to_operator_by, rewritten so they are true for both ways an alert
// reaches the platform operator.
//
// The two columns were added by scripts/systemAlertsSentToOperatorMigrate.js
// (tenancy E1), when the only send was a superuser's own act on the System
// Alerts page, and their comments say only that. Since E2 the alert sweep
// stamps the same columns when the firm's setting alert_auto_send_to_operator
// is on (lib/alerting.js _autoSendToOperator): sent_to_operator_at set,
// sent_to_operator_by NULL. A row with a time and no person is such a row,
// and the old comment of sent_to_operator_by ("NULL unless sent_to_operator_at
// is set") reads as though it could not exist.
//
// TWO statements, one per column, each built below from the column's one
// definition (ref/migrations/2026-12-31_system_alerts_sent_to_operator_comments.sql
// holds them; tests/systemAlertsSentToOperatorComments.migrate.test.js keeps
// them together):
//
//   ALTER TABLE system_alerts MODIFY COLUMN sent_to_operator_at datetime DEFAULT NULL COMMENT '…', ALGORITHM=INSTANT
//   ALTER TABLE system_alerts MODIFY COLUMN sent_to_operator_by int DEFAULT NULL COMMENT '…', ALGORITHM=INSTANT
//
// MODIFY COLUMN restates the column's whole definition, so the definition
// written here is the one the first migration wrote — type, DEFAULT NULL, no
// NOT NULL — and nothing but the COMMENT differs. No AFTER / FIRST: the column
// keeps its place. ALGORITHM=INSTANT is written out, not left to the server: a
// comment change is a data-dictionary change only on MySQL 8.4 (proven on 8.4.11
// by tests/systemAlertsSentToOperatorComments.mysql.test.js) — no table copy,
// no rebuild, no row touched. Written out, the server REFUSES the statement
// where it cannot do it that way instead of quietly rebuilding the table; a
// refusal changes nothing and is this script's NO-GO.
//
// No data is read or written, no index, no key. Nothing in the code reads a
// column comment: this may run before or after any deploy, in any order with
// it, and a tenant where it has not run behaves exactly the same.
//
// USAGE (repo root, .env reaches production — same setup as npm run db:ref):
//   node scripts/systemAlertsSentToOperatorComments.js                        # CHECK — read-only, prints the plan
//   node scripts/systemAlertsSentToOperatorComments.js --apply                # rewrite the comments that are still the old ones, verify
//   node scripts/systemAlertsSentToOperatorComments.js --database <schema> [--apply]   # another tenant's schema
//   node scripts/tenants.js migrate scripts/systemAlertsSentToOperatorComments.js [--apply]   # every tenant (ref/TENANCY_RUNBOOK.md)
//   With admin_user and admin_password set in the environment the run connects as that account
//   (root through the Auth Proxy: the .env account holds nothing on another tenant's schema).
//
// Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE,
// and it RESUMES: every run reads the live state first and --apply sends only
// the statement of a column whose comment is still the first migration's, so a
// run that stopped after the first column rewrites the second and nothing
// else. The whole state is judged BEFORE the first write, and ANY difference
// from what the first migration left is a NO-GO with nothing altered: a
// column that is absent, of another type, NOT NULL, with a default, with
// anything in EXTRA, in another place, or with a comment that is neither the
// first migration's nor this one's. After the writes every column of the
// table is read back and compared with what was read before: name, place,
// type, nullability, default and EXTRA must be the same for all of them, and
// only the two comments may differ. One connection, lock_wait_timeout 5: an
// ALTER queued behind a long transaction would stall every query on the table
// for as long as it waited, and the global default is a year. It asks
// information_schema about DATABASE() and qualifies no table with a schema
// name.
'use strict';

const TABLE = 'system_alerts';
const ANCHOR = 'created_at';                      // the column the first migration put the two after
const SELF = 'node scripts/systemAlertsSentToOperatorComments.js';
const RUNNER = 'node scripts/tenants.js migrate scripts/systemAlertsSentToOperatorComments.js';

// name, type, the column it stands directly after, the comment the first migration wrote (`was`: a frozen copy —
// scripts/systemAlertsSentToOperatorMigrate.js is the record of its own run and is not loaded here) and the comment
// this one writes. Both columns take NULL and default to it.
const COLUMNS = Object.freeze([
  {
    name: 'sent_to_operator_at', type: 'datetime', after: ANCHOR,
    was: 'when a superuser of this firm sent this alert (its title, message and context) to the platform operator (UTC), by their own act on the System Alerts page (POST /admin/system-alerts/:id/send-to-operator). '
      + 'Set once, after the operator\'s mail service accepted the notice or stored it to go out when the operator reopens; an alert is sent at most once. NULL: never sent that way',
    comment: 'when this alert (its title, message and context) was sent to the platform operator (UTC). Two ways, told apart by sent_to_operator_by: a superuser of this firm sent it, by their own act on the System Alerts page '
      + '(POST /admin/system-alerts/:id/send-to-operator); or the alert sweep sent it automatically, because this firm\'s setting alert_auto_send_to_operator is on (error and critical alerts only). '
      + 'Set once, after the operator\'s mail service accepted the notice or stored it to go out when the operator reopens; an alert is sent at most once, by either way. NULL: never sent',
  },
  {
    name: 'sent_to_operator_by', type: 'int', after: 'sent_to_operator_at',
    was: 'users.user of the person who sent the alert to the platform operator: the signed-in caller\'s own id, never a value from a request. No foreign key. NULL unless sent_to_operator_at is set',
    comment: 'who sent the alert to the platform operator. A superuser\'s own act: their users.user, the signed-in caller\'s own id, never a value from a request. '
      + 'The automatic sweep (the firm\'s setting alert_auto_send_to_operator is on): NULL, with sent_to_operator_at set. No foreign key. NULL with sent_to_operator_at NULL: never sent',
  },
]);
const NAMES = COLUMNS.map((c) => c.name).join(' and ');

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const alterSql = (c) => `ALTER TABLE ${TABLE} MODIFY COLUMN ${c.name} ${c.type} DEFAULT NULL COMMENT ${sqlString(c.comment)}, ALGORITHM=INSTANT`;
const ALTERS = Object.freeze(COLUMNS.map(alterSql));

// int(11) and int are one type; nothing else is rewritten.
const normType = (t) => String(t || '').toLowerCase().replace(/\bint\(\d+\)/g, 'int');

// Every column of the table as information_schema has it, in place order.
async function columnsOf(conn) {
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [TABLE]);
  return cols;
}
// What must not change: everything of a column but its comment, as one line of text.
const shapeOf = (c) => [Number(c.pos), c.name, normType(c.type), c.nullable, c.dflt == null ? 'NULL' : `'${c.dflt}'`, String(c.extra || '')].join(' | ');

// The table, live → { exists, cols, todo: [names still carrying the first migration's comment], problems: [text] }.
// `problems` are about the two columns only: this script knows nothing of the rest of the table and judges none of it.
async function state(conn) {
  const [[t]] = await conn.query(
    `SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`, [TABLE]);
  if (!t) return { exists: false, cols: [], todo: [], problems: [] };
  const cols = await columnsOf(conn);
  const by = new Map(cols.map((c) => [c.name, c]));
  const problems = [];
  const todo = [];
  for (const def of COLUMNS) {
    const c = by.get(def.name);
    const w = `${TABLE}.${def.name}`;
    if (!c) { problems.push(`${w} is not there — the first migration (scripts/systemAlertsSentToOperatorMigrate.js) has not run here`); continue; }
    if (normType(c.type) !== def.type) problems.push(`${w} is ${c.type}, expected ${def.type}`);
    if (c.nullable !== 'YES') problems.push(`${w} IS_NULLABLE ${c.nullable}, expected YES`);
    if (c.dflt != null) problems.push(`${w} DEFAULT ${c.dflt}, expected NULL`);
    if (String(c.extra || '') !== '') problems.push(`${w} EXTRA ${c.extra}, expected none`);
    const before = by.get(def.after);
    if (!before || Number(c.pos) !== Number(before.pos) + 1) problems.push(`${w} is not directly after ${def.after}`);
    const comment = String(c.comment || '');
    if (comment === def.was) todo.push(def.name);
    else if (comment !== def.comment) problems.push(`${w} has a comment that is neither the first migration's nor this one's`);
  }
  return { exists: true, cols, todo, problems };
}

// CHECK (apply:false) or write + verify (apply:true). → { ok, line, changed: [names] }
async function run(conn, { apply = false, say = console.log, self = SELF } = {}) {
  const changed = [];
  const end = (ok, line) => { say(line); return { ok, line, changed }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Tenancy E2 — ${TABLE}: the comments of ${NAMES} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  // The whole live state is read and judged BEFORE the first write.
  const st = await state(conn);
  if (!st.exists) return end(false, `NO-GO — ${TABLE} is not a base table in this database: this is not a YisraCase schema. Nothing was changed.`);
  if (st.problems.length) {
    say(`${TABLE}: NOT as expected`);
    st.problems.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — a column is not as the first migration left it (above); this script alters nothing it does not know. Nothing was changed.');
  }
  if (!st.todo.length) {
    say(`${TABLE}: both comments already read as this migration writes them`);
    return end(true, 'GO — the two comments are in place; nothing to apply. Nothing depends on them: no deploy waits for this.');
  }
  const todo = COLUMNS.filter((c) => st.todo.includes(c.name));
  say(`${TABLE}: ${COLUMNS.map((c) => `${c.name} ${st.todo.includes(c.name) ? 'has the first migration\'s comment — to rewrite' : 'already rewritten'}`).join('; ')}`);
  say('  · the column\'s own definition restated with a new COMMENT, ALGORITHM=INSTANT: the data dictionary only — no table copy, no rebuild, rows untouched. A server that cannot do it instantly refuses the statement (nothing changed).');
  if (!apply) {
    say(`\nPlan (${todo.length} statement${todo.length === 1 ? '' : 's'}):\n${todo.map((c) => `${alterSql(c)};`).join('\n')}\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${self} --apply (every tenant schema at once: ${RUNNER} --apply)`);
  }

  const before = st.cols.map(shapeOf);
  for (const c of todo) {
    try {
      await conn.query(alterSql(c));
    } catch (err) {
      return end(false, `NO-GO — could not rewrite the comment of ${c.name}: ${err.code || ''} ${err.message}. A failed ALTER changes nothing${changed.length ? `; the comment of ${changed.join(', ')} was rewritten before it and stays` : ''}. Re-run ${self} (CHECK), then --apply: it rewrites only what is still the old comment.`);
    }
    changed.push(c.name);
    say(`  ✓ rewrote the comment of ${TABLE}.${c.name}`);
  }
  const now = await state(conn);
  const after = now.cols.map(shapeOf);
  const moved = [];
  for (let i = 0; i < Math.max(before.length, after.length); i++) if (before[i] !== after[i]) moved.push(`was ${before[i] || '(no column)'} — is ${after[i] || '(no column)'}`);
  if (!now.exists || now.todo.length || now.problems.length || moved.length) {
    (now.exists ? [...now.todo.map((n) => `${TABLE}.${n} still has the first migration's comment`), ...now.problems, ...moved.map((m) => `a column changed in more than its comment: ${m}`)]
      : [`${TABLE} is not there`]).forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude.');
  }
  say(`  ✓ verified: both comments read back exactly as written; every column of ${TABLE} (${after.length}) has the place, type, nullability, default and EXTRA it had before`);
  return end(true, `GO — comments rewritten. Next: the same on every other tenant schema (${RUNNER} --apply runs them all). Nothing depends on them: no deploy waits for this (any commit regenerates ref/database.sql).`);
}

// argv → { apply, database } or { error }.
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

module.exports = { run, state, parseArgs, normType, shapeOf, TABLE, ANCHOR, COLUMNS, ALTERS, SELF, RUNNER };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
  // The arguments are judged before .env is read: a mistyped flag ends here, with nothing loaded and nothing connected.
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.log(`${args.error}\n\nNO-GO — pass nothing (CHECK), --apply, and optionally --database <schema>. Nothing was changed.`);
    process.exit(1);
  }
  const path = require('path');
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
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
