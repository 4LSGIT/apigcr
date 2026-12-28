#!/usr/bin/env node
// scripts/aiUserA1AddColumn.js
//
/**
 * AI user A1 — one column, added only where absent:
 *
 *   users.ai_as_staff   the "show as staff" switch of an AI user
 *                       (users.user_type = 2, lib/userKind.js): 1 = the AI
 *                       user is offered wherever staff are picked, 0 = it is
 *                       not. Means nothing on any other row.
 *
 * ONE statement, built below from the same description the result is read
 * back against, so what is added and what is verified cannot differ
 * (ref/migrations/2026-12-28_ai_user_a1_ai_as_staff.sql holds the same text;
 * tests/aiUserA1.migrate.test.js keeps the two together):
 *
 *   ALTER TABLE users ADD COLUMN ai_as_staff tinyint(1) NOT NULL DEFAULT 0 COMMENT '…', ALGORITHM=INSTANT
 *
 * ALGORITHM=INSTANT is written out, not left to the server: a column with a
 * constant default added at the end of an InnoDB table is a metadata-only
 * change on MySQL 8.0.12 and later (production is 8.4) — no table copy, no
 * rebuild, the rows are not touched, and the metadata lock is held for an
 * instant. Written out, the server REFUSES the statement where it cannot do
 * it that way instead of rebuilding `users` under every request; a refusal
 * adds nothing and is this script's NO-GO.
 *
 * Every existing row reads 0, and 0 is "as before": no AI user exists when
 * this runs (a row that already reads user_type = 2 while the column is absent
 * is a person the deployed code would lock out: a NO-GO that names the ids; a
 * row with the switch on before any code could set it is a NO-GO too). No index, no data
 * is written.
 *
 * DEPLOY ORDER (SQL first): run THIS on every tenant schema, then land + deploy
 * AI user A1. The column is NOT in lib/reportSchema/manifest.js yet, so no report
 * grant changes with it (the slice that creates AI users adds it). Right after the
 * deploy run the CHECK again and read "AI users (user_type = 2) today: 0": until
 * the new code was live the Users page could still set a person to 2. Deployed
 * first, the code names the column in statements every page depends on
 * (GET /api/firm-data, GET /api/users, the task-assignee check, the mailbox
 * grant join, list_users / lookup_user …): each answers 500 on a schema
 * without it. With more than one tenant it runs once per tenant schema,
 * before the deploy: `--database <schema>`.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/aiUserA1AddColumn.js                        # CHECK — read-only, prints the plan
 *   node scripts/aiUserA1AddColumn.js --apply                # add it if absent, verify
 *   node scripts/aiUserA1AddColumn.js --database <schema> [--apply]   # another tenant's schema
 *   With admin_user and admin_password set in the environment the run connects as that account
 *   (root through the Auth Proxy: the .env account holds nothing on another tenant's schema).
 *
 * Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE:
 * every run reads the live state first and --apply adds the column only when
 * it is absent. A column that is there with any other shape (type, null,
 * default, comment) is a NO-GO, never altered. One connection,
 * lock_wait_timeout 5: an ALTER queued behind a long transaction would stall
 * every query on `users` for as long as it waited, and the global default is
 * a year.
 */
'use strict';

const GC = 'utf8mb4_general_ci';
const SELF = 'node scripts/aiUserA1AddColumn.js';
const AI = 2;   // users.user_type of an AI user (lib/userKind.js; written out so this script stays the record of its run)

const COLUMN = Object.freeze({
  table: 'users', name: 'ai_as_staff', type: 'tinyint(1)', dflt: '0',
  comment: 'AI users (lib/userKind.js): the "show as staff" switch of an AI user. 1 = this AI user is offered wherever staff are picked (task assignees, staff lists), so the firm may give it tasks; 0 = it is not. Means nothing unless user_type = 2: on a person or the automations user it is 0 and is never read. App-validated: only routes/admin.users.js writes it, and only on an AI user',
});

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const alterSql = (c) => `ALTER TABLE ${c.table} ADD COLUMN ${c.name} ${c.type} NOT NULL DEFAULT ${c.dflt} COMMENT ${sqlString(c.comment)}, ALGORITHM=INSTANT`;
const ALTER = alterSql(COLUMN);
const label = (c) => `${c.table}.${c.name}`;

/** The column, live → { exists, problems }: absent, or there and compared with what this script adds. */
async function columnState(conn, c = COLUMN) {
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
  if (r.nullable !== 'NO') problems.push(`${label(c)} is nullable`);
  if (String(r.dflt) !== c.dflt) problems.push(`${label(c)} has the default ${JSON.stringify(r.dflt)}, not ${c.dflt}`);
  if (r.coll !== null) problems.push(`${label(c)} has the collation ${r.coll} — a number has none`);
  if (r.extra) problems.push(`${label(c)} carries "${r.extra}"`);
  if (r.comment !== c.comment) problems.push(`${label(c)} has another comment`);
  return { exists: true, problems };
}

/** What the ALTER rests on, live → the problems (none = it may run). */
async function baseProblems(conn) {
  const problems = [];
  const [[t]] = await conn.query(
    `SELECT TABLE_COLLATION AS coll, ENGINE AS engine, ROW_FORMAT AS rowFormat FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`, [COLUMN.table]);
  if (!t) return [`the table ${COLUMN.table} does not exist in this database`];
  if (t.coll !== GC) problems.push(`${COLUMN.table}'s collation is ${t.coll}, not ${GC}`);
  if (t.engine !== 'InnoDB') problems.push(`${COLUMN.table} is ${t.engine}, not InnoDB — ALGORITHM=INSTANT is InnoDB's`);
  if (/compressed/i.test(String(t.rowFormat || ''))) problems.push(`${COLUMN.table} is ROW_FORMAT=${t.rowFormat} — an instant ADD COLUMN is refused there`);
  const [kind] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'user_type'`, [COLUMN.table]);
  if (!kind.length) problems.push(`${COLUMN.table}.user_type does not exist — the column this switch belongs to`);
  else if (kind[0].nullable !== 'NO') problems.push(`${COLUMN.table}.user_type is nullable — lib/userKind.js's SQL rests on NOT NULL`);
  const [trg] = await conn.query(
    `SELECT TRIGGER_NAME AS name FROM information_schema.TRIGGERS
      WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = ?`, [COLUMN.table]);
  // Not a problem for the ALTER itself — but this script was written for a `users` without one.
  if (trg.length) problems.push(`${COLUMN.table} has ${trg.length} trigger(s) (${trg.map((x) => x.name).join(', ')}) — it had none when this script was written; read them before adding a column`);
  return problems;
}

/** How big the table is and how many AI users there are, for the output. Never a reason to stop. */
async function facts(conn) {
  const [[t]] = await conn.query(
    `SELECT TABLE_ROWS AS n, ROW_FORMAT AS rowFormat FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`, [COLUMN.table]);
  const [[k]] = await conn.query(`SELECT COUNT(*) AS n FROM ${COLUMN.table} WHERE user_type = ${AI}`);
  return [
    `${COLUMN.table}: about ${t ? t.n : '?'} rows, ROW_FORMAT=${t ? t.rowFormat : '?'}; AI users (user_type = ${AI}) today: ${k.n}`,
    'ADD COLUMN … NOT NULL DEFAULT 0, ALGORITHM=INSTANT: metadata only on MySQL 8.0.12+ — no table copy, no rebuild, rows untouched. A server that cannot do it instantly refuses the statement (nothing added).',
  ];
}

/** Rows whose switch is on though they are not an AI user: there must be none. */
async function strayCount(conn) {
  const [[r]] = await conn.query(`SELECT COUNT(*) AS n FROM ${COLUMN.table} WHERE ${COLUMN.name} <> 0 AND user_type <> ${AI}`);
  return Number(r.n);
}

/**
 * Rows that read user_type = 2 BEFORE the column exists. Until AI user A1 the number meant nothing
 * (the Users page takes any 0-9), so such a row is a person — and the code this migration precedes
 * refuses that row its sign-in, its password and its superuser role. There must be none. → ids (≤ 20)
 */
async function earlierKindTwo(conn) {
  const [rows] = await conn.query(`SELECT user FROM ${COLUMN.table} WHERE user_type = ${AI} ORDER BY user LIMIT 20`);
  return rows.map((r) => Number(r.user));
}

/** CHECK (apply:false) or add + verify (apply:true). → { ok, line, added } */
async function run(conn, { apply = false, say = console.log, self = SELF } = {}) {
  let added = false;
  const end = (ok, line) => { say(line); return { ok, line, added }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== AI user A1 — ${label(COLUMN)} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  const base = await baseProblems(conn);
  if (base.length) {
    base.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }
  (await facts(conn)).forEach((x) => say(`  · ${x}`));

  // The live state is read and judged BEFORE any write.
  const st = await columnState(conn);
  say(`${label(COLUMN)}: ${st.exists ? (st.problems.length ? 'present, NOT as expected' : 'present, as expected') : 'absent — to do: add'}`);
  if (st.exists && st.problems.length) {
    st.problems.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the column is there with another shape (above); this script never alters a column. Nothing was changed.');
  }
  if (st.exists) {
    const stray = await strayCount(conn);
    if (stray) return end(false, `NO-GO — ${stray} row(s) that are not an AI user have ${COLUMN.name} set. Nothing was changed. Paste this output to Claude.`);
    return end(true, 'GO — the column is in place as expected; nothing to apply. Next: the same on every other tenant schema (--database <schema>), then land + deploy AI user A1.');
  }

  const earlier = await earlierKindTwo(conn);
  if (earlier.length) {
    return end(false, `NO-GO — ${COLUMN.table} row(s) ${earlier.join(', ')} already read user_type = ${AI}. Until now that number meant nothing; with AI user A1 deployed such a row cannot sign in, hold a password or be a superuser. Give each person user_type 1 (Users page) and re-run ${self}. Nothing was changed.`);
  }

  if (!apply) {
    say(`\nPlan (1 statement):\n${ALTER};\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${self} --apply`);
  }

  try {
    await conn.query(ALTER);
  } catch (err) {
    return end(false, `NO-GO — adding ${label(COLUMN)} failed: ${err.code || ''} ${err.message}. A failed ALTER adds nothing. Re-run ${self} (CHECK), then --apply.`);
  }
  added = true;
  say(`  ✓ added ${label(COLUMN)}`);

  const after = await columnState(conn);
  const problems = after.exists ? [...after.problems] : [`${label(COLUMN)} is still absent`];
  if (!problems.length) {
    const [[on]] = await conn.query(`SELECT COUNT(*) AS n FROM ${COLUMN.table} WHERE ${COLUMN.name} <> 0`);
    if (Number(on.n)) problems.push(`${on.n} row(s) read ${COLUMN.name} <> 0 straight after the column was added`);
  }
  if (problems.length) {
    problems.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
  }
  say('  ✓ verified: the column reads back exactly as written — tinyint(1), NOT NULL, default 0, comment — and every row is 0');
  return end(true, 'GO — migration applied. Next: the same on every other tenant schema (--database <schema>), then land + deploy AI user A1 (any commit regenerates ref/database.sql).');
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

module.exports = { run, columnState, baseProblems, facts, strayCount, earlierKindTwo, parseArgs, COLUMN, ALTER, alterSql };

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
