#!/usr/bin/env node
// scripts/systemAlertsSentToOperatorMigrate.js
//
// Tenancy E1 — two columns on system_alerts: when one alert of a firm was SENT
// to the platform operator by a superuser of that firm, and by whom
// (ref/plans.md R2c, Fred's ruling 2026-12-30, thing (1);
// routes/admin.systemAlerts.js POST /admin/system-alerts/:id/send-to-operator).
//
//   system_alerts.sent_to_operator_at   datetime NULL — when the alert's text
//                                       was handed to the operator (UTC). Set
//                                       once; an alert is sent at most once.
//   system_alerts.sent_to_operator_by   int NULL — users.user of the person
//                                       who sent it. No foreign key.
//
// Once scripts/systemAlertsSentToOperatorComments.js has run on a schema, this script's CHECK reads NO-GO there
// ("comment differs from the migration file"), by design: the two comments were rewritten, the columns are as added.
//
// TWO statements, one per column, each built below from the column's one
// definition — the same list the result is read back against, so what is
// added and what is verified cannot differ
// (ref/migrations/2026-12-31_system_alerts_sent_to_operator.sql holds the two
// statements; tests/systemAlertsSentToOperator.migrate.test.js keeps them
// together):
//
//   ALTER TABLE system_alerts ADD COLUMN sent_to_operator_at datetime DEFAULT NULL COMMENT '…' AFTER created_at, ALGORITHM=INSTANT
//   ALTER TABLE system_alerts ADD COLUMN sent_to_operator_by int DEFAULT NULL COMMENT '…' AFTER sent_to_operator_at, ALGORITHM=INSTANT
//
// ALGORITHM=INSTANT is written out, not left to the server: a nullable column
// added to an InnoDB table is a metadata-only change on MySQL 8.0.29 and later
// (production is 8.4) — no table copy, no rebuild, no row touched. Written
// out, the server REFUSES the statement where it cannot do it that way
// instead of quietly rebuilding the table; a refusal changes nothing and is
// this script's NO-GO.
//
// On every existing row both read NULL: "never sent". No index, no foreign
// key, no CHECK, no data written.
//
// DEPLOY ORDER (SQL first): run THIS on every tenant schema, then land +
// deploy the code. Deployed first, the code fails quiet: the list of alerts
// reads as before and offers no "Send to operator", and the send route
// answers 503 in a plain sentence — nothing is mailed.
//
// USAGE (repo root, .env reaches production — same setup as npm run db:ref):
//   node scripts/systemAlertsSentToOperatorMigrate.js                        # CHECK — read-only, prints the plan
//   node scripts/systemAlertsSentToOperatorMigrate.js --apply                # add what is absent, verify
//   node scripts/systemAlertsSentToOperatorMigrate.js --database <schema> [--apply]   # another tenant's schema
//   node scripts/tenants.js migrate scripts/systemAlertsSentToOperatorMigrate.js [--apply]   # every tenant (ref/TENANCY_RUNBOOK.md)
//   With admin_user and admin_password set in the environment the run connects as that account
//   (root through the Auth Proxy: the .env account holds nothing on another tenant's schema).
//
// Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE,
// and it RESUMES: every run reads the live state first and --apply sends only
// the statement of a column that is absent, so a run that stopped after the
// first column adds the second and nothing else. A column of either name that
// is there with another shape (type, nullability, default, comment), or — once
// both are there — in another place, is a NO-GO, never altered; no table at
// all, or one without created_at, is a NO-GO too. One connection,
// lock_wait_timeout 5: an ALTER queued behind a long transaction would stall
// every query on the table for as long as it waited, and the global default
// is a year. It asks information_schema about DATABASE() and qualifies no
// table with a schema name.
'use strict';

const TABLE = 'system_alerts';
const ANCHOR = 'created_at';                      // the table's last column before this migration
const SELF = 'node scripts/systemAlertsSentToOperatorMigrate.js';
const RUNNER = 'node scripts/tenants.js migrate scripts/systemAlertsSentToOperatorMigrate.js';

// name, type, the column it comes after, comment — both take NULL and default to it
const COLUMNS = Object.freeze([
  {
    name: 'sent_to_operator_at', type: 'datetime', after: ANCHOR,
    comment: 'when a superuser of this firm sent this alert (its title, message and context) to the platform operator (UTC), by their own act on the System Alerts page (POST /admin/system-alerts/:id/send-to-operator). '
      + 'Set once, after the operator\'s mail service accepted the notice or stored it to go out when the operator reopens; an alert is sent at most once. NULL: never sent that way',
  },
  {
    name: 'sent_to_operator_by', type: 'int', after: 'sent_to_operator_at',
    comment: 'users.user of the person who sent the alert to the platform operator: the signed-in caller\'s own id, never a value from a request. No foreign key. NULL unless sent_to_operator_at is set',
  },
]);
const NAMES = COLUMNS.map((c) => c.name).join(' and ');

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const alterSql = (c) => `ALTER TABLE ${TABLE} ADD COLUMN ${c.name} ${c.type} DEFAULT NULL COMMENT ${sqlString(c.comment)} AFTER ${c.after}, ALGORITHM=INSTANT`;
const ALTERS = Object.freeze(COLUMNS.map(alterSql));

// int(11) and int are one type; nothing else is rewritten.
const normType = (t) => String(t || '').toLowerCase().replace(/\bint\(\d+\)/g, 'int');

// The table, live → { exists, anchor, rowFormat, absent: [names], problems: [text] }. `problems` are about the two
// columns only: this script knows nothing of the rest of the table and judges none of it.
async function state(conn) {
  const [[t]] = await conn.query(
    `SELECT ROW_FORMAT AS rowFormat FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`, [TABLE]);
  if (!t) return { exists: false, anchor: false, rowFormat: null, absent: COLUMNS.map((c) => c.name), problems: [] };
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [TABLE]);
  const by = new Map(cols.map((c) => [c.name, c]));
  const problems = [];
  const absent = [];
  for (const def of COLUMNS) {
    const c = by.get(def.name);
    const w = `${TABLE}.${def.name}`;
    if (!c) { absent.push(def.name); continue; }
    if (normType(c.type) !== def.type) problems.push(`${w} is ${c.type}, expected ${def.type}`);
    if (c.nullable !== 'YES') problems.push(`${w} IS_NULLABLE ${c.nullable}, expected YES`);
    if (c.dflt != null) problems.push(`${w} DEFAULT ${c.dflt}, expected NULL`);
    if (String(c.comment || '') !== def.comment) problems.push(`${w} comment differs from the migration file`);
  }
  // The place is judged once both are there: each directly after the column its statement names.
  if (!absent.length) {
    for (const def of COLUMNS) {
      const before = by.get(def.after);
      if (!before || Number(by.get(def.name).pos) !== Number(before.pos) + 1) problems.push(`${TABLE}.${def.name} is not directly after ${def.after}`);
    }
  }
  return { exists: true, anchor: by.has(ANCHOR), rowFormat: t.rowFormat || null, absent, problems };
}

// CHECK (apply:false) or write + verify (apply:true). → { ok, line, added: [names] }
async function run(conn, { apply = false, say = console.log, self = SELF } = {}) {
  const added = [];
  const end = (ok, line) => { say(line); return { ok, line, added }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Tenancy E1 — ${TABLE}: ${NAMES} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  // The whole live state is read and judged BEFORE the first write.
  let st = await state(conn);
  if (!st.exists) return end(false, `NO-GO — ${TABLE} is not a base table in this database: this is not a YisraCase schema. Nothing was changed.`);
  if (st.problems.length) {
    say(`${TABLE}: NOT as expected`);
    st.problems.forEach((x) => say(`  ✗ ${x}`));
    return end(false, `NO-GO — a column of this migration is there with another shape or place (above); this script alters nothing it does not know. Nothing was changed.`);
  }
  if (!st.absent.length) {
    say(`${TABLE}: ${NAMES} in place, as expected`);
    return end(true, 'GO — the two columns are in place as expected; nothing to apply. Next: land + deploy the code.');
  }
  const base = [];
  if (!st.anchor) base.push(`${TABLE}.${ANCHOR} is not there — the columns are added after it`);
  if (/compressed/i.test(String(st.rowFormat || ''))) base.push(`${TABLE} is ROW_FORMAT=${st.rowFormat} — an instant ADD COLUMN is refused there`);
  if (base.length) {
    base.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }
  const todo = COLUMNS.filter((c) => st.absent.includes(c.name));
  say(`${TABLE}: ${COLUMNS.map((c) => `${c.name} ${st.absent.includes(c.name) ? 'absent — to add' : 'in place'}`).join('; ')}`);
  say('  · ADD COLUMN of a nullable column, ALGORITHM=INSTANT: metadata only on MySQL 8.0.29+ — no table copy, no rebuild, rows untouched. A server that cannot do it instantly refuses the statement (nothing added).');
  if (!apply) {
    say(`\nPlan (${todo.length} statement${todo.length === 1 ? '' : 's'}):\n${todo.map((c) => `${alterSql(c)};`).join('\n')}\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${self} --apply (every tenant schema at once: ${RUNNER} --apply)`);
  }

  for (const c of todo) {
    try {
      await conn.query(alterSql(c));
    } catch (err) {
      return end(false, `NO-GO — could not add ${c.name} to ${TABLE}: ${err.code || ''} ${err.message}. A failed ALTER changes nothing${added.length ? `; ${added.join(', ')} was added before it and stays` : ''}. Re-run ${self} (CHECK), then --apply: it adds only what is absent.`);
    }
    added.push(c.name);
    say(`  ✓ added ${c.name} to ${TABLE}`);
  }
  st = await state(conn);
  if (!st.exists || st.absent.length || st.problems.length) {
    (st.exists ? [...st.absent.map((n) => `${TABLE}.${n} is still absent`), ...st.problems] : [`${TABLE} is not there`]).forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
  }
  say(`  ✓ verified: ${NAMES} read back exactly as written — place, type, NULL default, comment`);
  return end(true, `GO — migration applied. Next: the same on every other tenant schema (${RUNNER} --apply runs them all), then land + deploy the code (any commit regenerates ref/database.sql).`);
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

module.exports = { run, state, parseArgs, normType, TABLE, ANCHOR, COLUMNS, ALTERS, SELF, RUNNER };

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
