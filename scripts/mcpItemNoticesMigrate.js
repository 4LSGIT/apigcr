#!/usr/bin/env node
// scripts/mcpItemNoticesMigrate.js
//
// "From your AI", slice A — create the table mcp_item_notices: what ONE person
// was told about, and said about, ONE item a connected AI app filed for them
// (ref/MCP_OAUTH_DESIGN.md §16; services/aiInbox.js, routes/api.aiInbox.js).
// An item is a filed snippet (mcp_snippets) or a message draft (mcp_drafts).
//
// ONE statement, built below from one column list — the same list the result
// is read back against, so what is created and what is verified cannot
// differ (ref/migrations/2026-12-30_mcp_item_notices.sql holds the same text;
// tests/mcpItemNotices.migrate.test.js keeps the two together):
//
//   CREATE TABLE mcp_item_notices ( … ) ENGINE=InnoDB COMMENT='…'
//
// The table inherits utf8mb4_general_ci (no DEFAULT CHARSET clause,
// ref/SCHEMA_CONVENTIONS.md). NO foreign key: item_id names a row of one of
// TWO tables, by kind, and user_id holds an id without one like every mcp_*
// table. One key, the primary key (user_id, kind, item_id): one row per person
// and item, and every statement of the service names all three or the first
// two. Three CHECK constraints — the server's sql_mode is relaxed, so the
// column types refuse nothing by themselves:
//   ck_mcp_item_notices_kind    kind is exactly 'snippet' or 'draft' (compared
//                               as bytes: no other letter case, no trailing space)
//   ck_mcp_item_notices_reason  flag_reason is NULL or exactly one of
//                               'not_asked', 'wrong', 'other' (bytes again)
//   ck_mcp_item_notices_flag    flagged_at and flag_reason are set together
//                               or not at all
//
// DEPLOY ORDER (SQL first): run THIS on every tenant schema, then the code may
// be relied on. Deployed first, the code fails quiet: with no table nothing is
// remembered as noticed (the list still answers, GET /api/ai-inbox/new answers
// nothing new, POST …/noticed writes nothing) and POST …/flag answers 503.
// Nothing else reads the table.
//
// USAGE (repo root, .env reaches production — same setup as npm run db:ref):
//   node scripts/mcpItemNoticesMigrate.js                        # CHECK — read-only, prints the plan
//   node scripts/mcpItemNoticesMigrate.js --apply                # create it, verify it
//   node scripts/mcpItemNoticesMigrate.js --database <schema> [--apply]   # another tenant's schema
//   node scripts/tenants.js migrate scripts/mcpItemNoticesMigrate.js [--apply]   # every tenant (ref/TENANCY_RUNBOOK.md)
//   With admin_user and admin_password set in the environment the run connects as that account
//   (root through the Auth Proxy: the .env account holds nothing on another tenant's schema).
//
// Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE:
// every run reads the live state first. CHECK passes when the table is absent
// and what it rests on is as expected (the database's default collation; the
// types of users.user and, where those tables are there, of mcp_snippets.id and
// mcp_drafts.id), or when it is present with EXACTLY this shape — columns and
// their order, types, nullability, defaults, collations, comments, the one
// key (and no other), no foreign key, the three CHECK constraints (and no
// other), the table's collation and comment. A table that is there with any
// other shape is a NO-GO, never altered. A failed CREATE leaves nothing
// behind, so a run that stopped is simply run again. One connection,
// lock_wait_timeout 5. It asks information_schema about DATABASE() and
// qualifies no table with a schema name.
'use strict';

const { tableState, normType } = require('./mcpOauthP1a1Migrate');   // the read-back of one table against a shape

const TABLE = 'mcp_item_notices';
const GC = 'utf8mb4_general_ci';
const SELF = 'node scripts/mcpItemNoticesMigrate.js';
const KINDS = Object.freeze(['snippet', 'draft']);
const REASONS = Object.freeze(['not_asked', 'wrong', 'other']);

const TABLE_COMMENT = '"From your AI" (ref/MCP_OAUTH_DESIGN.md §16): one row per person and item a connected AI app filed that the person may open — a filed snippet (mcp_snippets) or a message draft (mcp_drafts). '
  + 'It holds when that person was first told the item arrived, whether they flagged it, and when IT was alerted of that flag. Ids and times only: no code, no message text, no recipient, never a secret. '
  + 'No foreign key: item_id names a row of one of two tables, by kind. A row is written by services/aiInbox.js only, and never deleted';

// name, type, then: notNull, dflt (as information_schema reports it), comment
const COLUMNS = Object.freeze([
  { name: 'user_id', type: 'tinyint', notNull: true, comment: 'users.user — the PERSON this row is about: the one who was told, and who flagged. The signed-in caller\'s own id, never a value from a request. Not always the item\'s owner: a filed snippet also opens for the people its owner named, and each of them has a row of their own' },
  { name: 'kind', type: 'varchar(8)', notNull: true, comment: 'snippet | draft, exactly (ck_mcp_item_notices_kind compares bytes). Says which table item_id names: mcp_snippets or mcp_drafts' },
  { name: 'item_id', type: 'int', notNull: true, comment: 'mcp_snippets.id when kind is snippet, mcp_drafts.id when draft. No foreign key. Written only for an item that was waiting for this person at that moment; the row stays when the item is later discarded, sent or closed to them' },
  { name: 'noticed_at', type: 'datetime', comment: 'when this person was first told the item arrived (UTC): set once and never changed. NULL: not told yet — the item is NEW to them and is offered once more by GET /api/ai-inbox/new' },
  { name: 'flagged_at', type: 'datetime', comment: 'when this person flagged the item (UTC): set once, with flag_reason (ck_mcp_item_notices_flag), and never changed. NULL: not flagged. A flag alerts IT once and discards the item where this person may discard it' },
  { name: 'flag_reason', type: 'varchar(16)', comment: 'why it was flagged, exactly one of (ck_mcp_item_notices_reason compares bytes): not_asked = I did not ask for this | wrong = it is wrong or misleading | other. NULL unless flagged_at is set. A word the person picked, never free text' },
  { name: 'alerted_at', type: 'datetime', comment: 'when the alert to IT about this flag was recorded as raised (UTC): written after its row was found stored in system_alerts, the first time kept. NULL while flagged_at is set: no alert was stored, or the look for it failed or gave no answer in time — the same person flagging the item again then raises it once more; nothing else writes it. NULL when not flagged' },
  { name: 'created_at', type: 'datetime', notNull: true, dflt: 'CURRENT_TIMESTAMP', comment: 'when the row was first written (UTC)' },
]);
const INDEXES = Object.freeze({
  PRIMARY: { cols: ['user_id', 'kind', 'item_id'], unique: true },
});
const FKS = Object.freeze({});
const quoted = (list) => list.map((x) => `'${x}'`);
// name → { sql: as written, reads: as information_schema.CHECK_CONSTRAINTS gives it back on MySQL 8.4, through checkText }
const CHECKS = Object.freeze({
  ck_mcp_item_notices_kind: {
    sql: `CAST(kind AS CHAR CHARACTER SET binary) IN (${quoted(KINDS).join(', ')})`,
    reads: `(cast(\`kind\` as char charset binary) in (${quoted(KINDS).join(',')}))`,
  },
  ck_mcp_item_notices_reason: {
    sql: `flag_reason IS NULL OR CAST(flag_reason AS CHAR CHARACTER SET binary) IN (${quoted(REASONS).join(', ')})`,
    reads: `((\`flag_reason\` is null) or (cast(\`flag_reason\` as char charset binary) in (${quoted(REASONS).join(',')})))`,
  },
  ck_mcp_item_notices_flag: {
    sql: '(flagged_at IS NULL) = (flag_reason IS NULL)',
    reads: '((`flagged_at` is null) = (`flag_reason` is null))',
  },
});

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const columnSql = (c) => `  ${c.name} ${c.type}`
  + (c.notNull ? ' NOT NULL' : '')
  + (c.dflt ? ` DEFAULT ${c.dflt}` : c.notNull ? '' : ' DEFAULT NULL')
  + (c.comment ? ` COMMENT ${sqlString(c.comment)}` : '');
const CREATE_SQL = [
  `CREATE TABLE ${TABLE} (`,
  [
    ...COLUMNS.map(columnSql),
    `  PRIMARY KEY (${INDEXES.PRIMARY.cols.join(', ')})`,
    ...Object.entries(CHECKS).map(([n, c]) => `  CONSTRAINT ${n} CHECK (${c.sql})`),
  ].join(',\n'),
  `) ENGINE=InnoDB COMMENT=${sqlString(TABLE_COMMENT)}`,
].join('\n');

const TEXTUAL = /^(varchar|char|text|mediumtext)\b/;
// What the table must read back as (scripts/mcpOauthP1a1Migrate.js tableState).
const SHAPE = Object.freeze({
  comment: TABLE_COMMENT,
  columns: COLUMNS.map((c) => ({
    name: c.name, type: c.type,
    nullable: c.notNull ? 'NO' : 'YES',
    dflt: c.dflt || null,
    coll: TEXTUAL.test(c.type) ? GC : null,
    extra: c.dflt === 'CURRENT_TIMESTAMP' ? 'DEFAULT_GENERATED' : '',
    comment: c.comment || '',
  })),
  indexes: INDEXES,
  fks: FKS,
});

// A CHECK clause as the server stores it → one spelling: no charset introducer, no escaped quote, single spaces.
const checkText = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().replace(/_utf8mb4\\?'/g, "'").replace(/\\'/g, "'");

// The table's CHECK constraints, live → the problems (none = exactly the three, enforced, as written).
async function checkProblems(conn) {
  const [rows] = await conn.query(
    `SELECT c.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS clause, t.ENFORCED AS enforced
       FROM information_schema.TABLE_CONSTRAINTS t
       JOIN information_schema.CHECK_CONSTRAINTS c
         ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME
      WHERE t.TABLE_SCHEMA = DATABASE() AND t.CONSTRAINT_TYPE = 'CHECK' AND t.TABLE_NAME = ?
      ORDER BY c.CONSTRAINT_NAME`, [TABLE]);
  const problems = [];
  const got = new Map(rows.map((r) => [r.name, r]));
  for (const [name, def] of Object.entries(CHECKS)) {
    const r = got.get(name);
    if (!r) { problems.push(`${TABLE}: the CHECK constraint ${name} is missing`); continue; }
    if (String(r.enforced).toUpperCase() !== 'YES') problems.push(`${TABLE}: the CHECK constraint ${name} is NOT ENFORCED`);
    if (checkText(r.clause) !== def.reads) problems.push(`${TABLE}: the CHECK constraint ${name} reads ${checkText(r.clause)}, expected ${def.reads}`);
  }
  for (const name of got.keys()) if (!(name in CHECKS)) problems.push(`${TABLE}: unexpected CHECK constraint ${name}`);
  return problems;
}

// The whole table, live → { exists, problems }: tableState's read-back and the CHECK constraints.
async function noticesState(conn) {
  const st = await tableState(conn, TABLE, SHAPE);
  if (!st.exists) return st;
  return { exists: true, problems: [...st.problems, ...(await checkProblems(conn))] };
}

// The ids the columns hold: [table, column, type, must the table be there]. users always is; the two item tables
// are made by their own migrations and may not be there yet on a schema (the table has no foreign key to them).
const HOLDS = Object.freeze([['users', 'user', 'tinyint', true], ['mcp_snippets', 'id', 'int', false], ['mcp_drafts', 'id', 'int', false]]);

// What the CREATE rests on, live → the problems (none = it may run).
async function baseProblems(conn) {
  const problems = [];
  const [[db]] = await conn.query('SELECT @@collation_database AS coll');
  if (db.coll !== GC) problems.push(`this database's default collation is ${db.coll}, not ${GC} — the table would inherit it and could never be joined to the core tables`);
  for (const [table, column, type, required] of HOLDS) {
    const [[p]] = await conn.query(
      'SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    if (!p) { if (required) problems.push(`${table}.${column} is not there — this is not a YisraCase schema`); continue; }
    if (normType(p.type) !== type) problems.push(`${table}.${column} is ${p.type}, expected ${type} — the column that holds its ids would not fit it`);
  }
  return problems;
}

// CHECK (apply:false) or create + verify (apply:true). → { ok, line, created }
async function run(conn, { apply = false, say = console.log, self = SELF } = {}) {
  const end = (ok, line, created = false) => { say(line); return { ok, line, created }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== "From your AI" slice A — the table ${TABLE} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  let st = await noticesState(conn);
  say(`${TABLE}: ${st.exists ? (st.problems.length ? 'present, NOT as expected' : 'present, as expected') : 'absent — to do: create'}`);
  if (st.exists && st.problems.length) {
    st.problems.forEach((x) => say(`  ✗ ${x}`));
    return end(false, `NO-GO — ${TABLE} is there with another shape (above); this script never alters a table. Nothing was changed.`);
  }
  if (st.exists) return end(true, `GO — ${TABLE} is in place as expected; nothing to apply.`);

  const base = await baseProblems(conn);
  if (base.length) {
    base.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }
  if (!apply) {
    say(`\nPlan:\n${CREATE_SQL}\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${self} --apply`);
  }

  try {
    await conn.query(CREATE_SQL);
  } catch (err) {
    return end(false, `NO-GO — CREATE TABLE ${TABLE} failed: ${err.code || ''} ${err.message}. A failed CREATE leaves nothing behind. Re-run ${self} (CHECK), then --apply.`);
  }
  say(`  ✓ created ${TABLE}`);
  st = await noticesState(conn);
  if (!st.exists || st.problems.length) {
    (st.exists ? st.problems : [`${TABLE} is still absent`]).forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.', true);
  }
  say(`  ✓ verified: ${TABLE} reads back exactly as written — columns, types, defaults, collations, comments, the one key, no foreign key, the three CHECK constraints`);
  return end(true, 'GO — migration applied. Next: the same on every other tenant schema (node scripts/tenants.js migrate scripts/mcpItemNoticesMigrate.js --apply runs them all); any commit then regenerates ref/database.sql.', true);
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

module.exports = { run, noticesState, checkProblems, baseProblems, parseArgs, checkText, TABLE, KINDS, REASONS, CREATE_SQL, SHAPE, COLUMNS, INDEXES, FKS, CHECKS, HOLDS };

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
