#!/usr/bin/env node
// scripts/mcpDraftsD2Migrate.js
//
// Message drafts D2 — two columns on mcp_drafts: when the first send was
// STARTED from a draft, and how many were (ref/MCP_OAUTH_DESIGN.md §15.2;
// routes/api.mcpDrafts.js POST /api/mcp-drafts/:id/sending,
// services/mcpDrafts.js markSendingOwned).
//
//   mcp_drafts.send_started_at   datetime NULL — when the FIRST send was
//                                started: set once, by the owner's own page
//                                just before it calls the send route (UTC);
//                                never cleared. It says only that a send was
//                                started: the message may or may not have
//                                gone out. sent_at is the record that it did.
//   mcp_drafts.send_starts       smallint unsigned NOT NULL DEFAULT 0 — how
//                                many times a send was started; only ever
//                                raised. A page remembers the number its own
//                                start was given, so a number it does not
//                                know is a start made elsewhere.
//
// ONE statement adds both, built below from the columns' one definition — which
// lives in scripts/mcpDraftsD1Migrate.js (D2_COLUMNS), so that the script that
// makes the table and this one read the same text, and the result is read back
// against the same list (ref/migrations/2026-12-30_mcp_drafts_d2_send_started.sql
// holds the statement; tests/mcpDraftsD2.migrate.test.js keeps the two together):
//
//   ALTER TABLE mcp_drafts ADD COLUMN send_started_at datetime DEFAULT NULL COMMENT '…' AFTER created_at,
//     ADD COLUMN send_starts smallint unsigned NOT NULL DEFAULT 0 COMMENT '…' AFTER send_started_at, ALGORITHM=INSTANT
//
// ALGORITHM=INSTANT is written out, not left to the server: a column with a
// constant default added to an InnoDB table, at any position, is a metadata-only change on
// MySQL 8.0.29 and later (production is 8.4) — no table copy, no rebuild, no
// row touched. Written out, the server REFUSES the statement where it cannot
// do it that way instead of quietly rebuilding the table; a refusal changes
// nothing and is this script's NO-GO.
//
// On every existing row the time reads NULL and the count 0: "no send was started".
// No index, no foreign key, no CHECK, no data written.
//
// DEPLOY ORDER (SQL first): run THIS on every tenant schema, then land +
// deploy message drafts D2. Deployed first, the code FAILS CLOSED: every
// statement of the draft's own routes names the columns, so on a schema without
// them each route answers 500 ("The draft could not be read" and its siblings)
// and the view shows no draft and no Send. Filing (draft_message) names no
// such column and works as before. The setting mcp_drafts_enabled is off
// until this has run.
//
// scripts/mcpDraftsD1Migrate.js knows the table with this column: run after
// this script it says GO and alters nothing.
//
// USAGE (repo root, .env reaches production — same setup as npm run db:ref):
//   node scripts/mcpDraftsD2Migrate.js                        # CHECK — read-only, prints the plan
//   node scripts/mcpDraftsD2Migrate.js --apply                # add the two columns if absent, verify
//   node scripts/mcpDraftsD2Migrate.js --database <schema> [--apply]   # another tenant's schema
//   node scripts/tenants.js migrate scripts/mcpDraftsD2Migrate.js [--apply]   # every tenant (ref/TENANCY_RUNBOOK.md)
//   With admin_user and admin_password set in the environment the run connects as that account
//   (root through the Auth Proxy: the .env account holds nothing on another tenant's schema).
//
// Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE:
// every run reads the live state first and --apply sends the statement only
// when the table is exactly as scripts/mcpDraftsD1Migrate.js creates it. With
// both columns in place and the whole table as expected: GO, nothing to apply.
// A table that is neither (another column, type, comment, key or CHECK; the
// one of the two columns without the other, or with another shape or place) is a NO-GO, never
// altered; no table at all is a NO-GO that names the D1 script. One
// connection, lock_wait_timeout 5: an ALTER queued behind a long transaction
// would stall every query on the table for as long as it waited, and the
// global default is a year. It asks information_schema about DATABASE() and
// qualifies no table with a schema name.
'use strict';

const { tableState } = require('./mcpOauthP1a1Migrate');   // the read-back of one table against a shape
const D1 = require('./mcpDraftsD1Migrate');                // the table, its two shapes and the columns' one definition

const TABLE = D1.TABLE;
const COLUMNS = D1.D2_COLUMNS;                             // send_started_at, send_starts — both or neither
const NAMES = COLUMNS.map((c) => c.name).join(' and ');
const SELF = 'node scripts/mcpDraftsD2Migrate.js';
const RUNNER = 'node scripts/tenants.js migrate scripts/mcpDraftsD2Migrate.js';

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const addSql = (c) => `ADD COLUMN ${c.name} ${c.type}${c.notNull ? ' NOT NULL' : ''} DEFAULT ${c.dflt === undefined ? 'NULL' : c.dflt} COMMENT ${sqlString(c.comment)} AFTER ${c.after}`;
const ALTER_SQL = `ALTER TABLE ${TABLE} ${COLUMNS.map(addSql).join(', ')}, ALGORITHM=INSTANT`;

// The table, live → { exists, has, before, after }: whether a column of either name is there (`has`), the problems against
// the shape D1 creates (`before`) and against that shape with the two columns (`after`); the CHECK constraints count in both.
async function state(conn) {
  const b = await tableState(conn, TABLE, D1.SHAPE);
  if (!b.exists) return { exists: false, has: false, before: [], after: [] };
  const a = await tableState(conn, TABLE, D1.SHAPE_D2);
  const checks = await D1.checkProblems(conn);
  const [named] = await conn.query(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN (?)', [TABLE, COLUMNS.map((c) => c.name)]);
  return { exists: true, has: named.length > 0, before: [...b.problems, ...checks], after: [...a.problems, ...checks] };
}

// What an instant ADD COLUMN rests on, live → the problems (none = it may run).
async function baseProblems(conn) {
  const problems = [];
  const [[t]] = await conn.query(
    `SELECT ROW_FORMAT AS rowFormat FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`, [TABLE]);
  if (!t) problems.push(`${TABLE} is not a base table in this database`);
  else if (/compressed/i.test(String(t.rowFormat || ''))) problems.push(`${TABLE} is ROW_FORMAT=${t.rowFormat} — an instant ADD COLUMN is refused there`);
  const [trg] = await conn.query(
    `SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = ?`, [TABLE]);
  if (trg.length) problems.push(`${TABLE} has ${trg.length} trigger(s) (${trg.map((x) => x.name).join(', ')}) — it had none when this script was written; read them before adding a column`);
  return problems;
}

// CHECK (apply:false) or write + verify (apply:true). → { ok, line, added }
async function run(conn, { apply = false, say = console.log, self = SELF } = {}) {
  const end = (ok, line, added = false) => { say(line); return { ok, line, added }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Message drafts D2 — ${TABLE}: ${NAMES} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  // The whole live state is read and judged BEFORE the first write.
  let st = await state(conn);
  if (!st.exists) {
    return end(false, `NO-GO — ${TABLE} is not there. Its own migration comes first: node scripts/mcpDraftsD1Migrate.js (CHECK, then --apply), then ${self}. Nothing was changed.`);
  }
  if (!st.after.length) {
    say(`${TABLE}: ${NAMES} in place, and the table is as expected`);
    return end(true, `GO — the two columns are in place as expected; nothing to apply. Next: land + deploy message drafts D2.`);
  }
  if (st.before.length) {
    say(`${TABLE}: NOT as expected`);
    // Named against the shape the table is nearer to: with the two columns when a column of either name is there.
    (st.has ? st.after : st.before).forEach((x) => say(`  ✗ ${x}`));
    return end(false, `NO-GO — ${TABLE} is neither as scripts/mcpDraftsD1Migrate.js creates it nor that with ${NAMES} after ${COLUMNS[0].after} (above); this script alters nothing it does not know. Nothing was changed.`);
  }
  say(`${TABLE}: as scripts/mcpDraftsD1Migrate.js creates it; ${NAMES}: absent — to add`);

  const base = await baseProblems(conn);
  if (base.length) {
    base.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }
  say('  · two ADD COLUMN with a constant default, ALGORITHM=INSTANT: metadata only on MySQL 8.0.29+ — no table copy, no rebuild, rows untouched. A server that cannot do it instantly refuses the statement (nothing added).');
  if (!apply) {
    say(`\nPlan (1 statement):\n${ALTER_SQL};\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${self} --apply (every tenant schema at once: ${RUNNER} --apply)`);
  }

  try {
    await conn.query(ALTER_SQL);
  } catch (err) {
    return end(false, `NO-GO — could not add ${NAMES} to ${TABLE}: ${err.code || ''} ${err.message}. A failed ALTER changes nothing. Re-run ${self} (CHECK), then --apply.`);
  }
  say(`  ✓ added ${NAMES} to ${TABLE}`);
  st = await state(conn);
  if (!st.exists || st.after.length) {
    (st.exists ? st.after : [`${TABLE} is not there`]).forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.', true);
  }
  say(`  ✓ verified: ${TABLE} reads back exactly as expected with the two columns — their place, type, default, comment; every other column, key and CHECK as before`);
  return end(true, `GO — migration applied. Next: the same on every other tenant schema (${RUNNER} --apply runs them all), then land + deploy message drafts D2 (any commit regenerates ref/database.sql).`, true);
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

module.exports = { run, state, baseProblems, parseArgs, TABLE, COLUMNS, ALTER_SQL, SELF, RUNNER };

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
