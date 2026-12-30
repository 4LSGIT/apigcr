#!/usr/bin/env node
// scripts/mcpDraftsD1Migrate.js
//
// Message drafts D1 — create the table mcp_drafts: one email or one text a
// connected AI app files for the person it acts as, to read, change and send
// themselves (ref/MCP_OAUTH_DESIGN.md §15; services/mcpDrafts.js,
// services/mcp/draftTools.js).
//
// ONE statement, built below from one column list — the same list the result
// is read back against, so what is created and what is verified cannot
// differ (ref/migrations/2026-12-30_mcp_drafts_d1.sql holds the same text;
// tests/mcpDraftsD1.migrate.test.js keeps the two together):
//
//   CREATE TABLE mcp_drafts ( … ) ENGINE=InnoDB COMMENT='…'
//
// The table inherits utf8mb4_general_ci (no DEFAULT CHARSET clause,
// ref/SCHEMA_CONVENTIONS.md). One foreign key, grant_id → mcp_grants(id), as
// mcp_snippets has: a grant row is never deleted (ended = revoked_at), so it
// refuses only an orphan. user_id, from_id and in_reply_to_message_fk hold
// ids without one, like every mcp_* table. Three CHECK constraints — the
// server's sql_mode is relaxed, so the column types refuse nothing by
// themselves:
//   ck_mcp_drafts_channel     channel is exactly 'email' or 'sms' (compared as
//                             bytes: no other letter case, no trailing space)
//   ck_mcp_drafts_one_end     sent_at and discarded_at are never both set
//   ck_mcp_drafts_email_only  subject and in_reply_to_message_fk are an
//                             email's: NULL on a text
//
// The columns sent_at, discarded_at and provider_message_id are NULL at
// filing; the view and Send (message drafts D2, routes/api.mcpDrafts.js)
// write them.
//
// A LATER MIGRATION ADDS TWO COLUMNS: scripts/mcpDraftsD2Migrate.js adds
// send_started_at and send_starts after created_at. This script creates the
// D1 shape, as it always did, and takes the table WITH that pair as its own
// shape too (SHAPE_D2 below): run after D2 it says GO, nothing to apply, and
// alters nothing. It never adds or drops either column. Both or neither: a
// table with one of the two is not a shape this script knows.
//
// DEPLOY ORDER (SQL first): run THIS on every tenant schema, then land +
// deploy message drafts D1. Deployed first, the tool stays closed either way —
// it is offered only while the setting mcp_drafts_enabled is '1' (absent =
// off), and with the setting on and no table it answers "not set up" and
// writes nothing. Nothing else reads the table.
//
// USAGE (repo root, .env reaches production — same setup as npm run db:ref):
//   node scripts/mcpDraftsD1Migrate.js                        # CHECK — read-only, prints the plan
//   node scripts/mcpDraftsD1Migrate.js --apply                # create it, verify it
//   node scripts/mcpDraftsD1Migrate.js --database <schema> [--apply]   # another tenant's schema
//   node scripts/tenants.js migrate scripts/mcpDraftsD1Migrate.js [--apply]   # every tenant (ref/TENANCY_RUNBOOK.md)
//   With admin_user and admin_password set in the environment the run connects as that account
//   (root through the Auth Proxy: the .env account holds nothing on another tenant's schema).
//
// Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE:
// every run reads the live state first. CHECK passes when the table is absent
// and its parent (mcp_grants.id) and the database's default collation are as
// expected, or when it is present with EXACTLY this shape — columns and their
// order, types, nullability, defaults, collations, comments, every key (and no
// other), the foreign key, the three CHECK constraints (and no other), the
// table's collation and comment. (That shape, or the same with the one column scripts/mcpDraftsD2Migrate.js
// adds.) A table that is there with any other shape is
// a NO-GO, never altered. A failed CREATE leaves nothing behind, so a run that
// stopped is simply run again. One connection, lock_wait_timeout 5: the
// foreign key takes a metadata lock on mcp_grants, and one queued behind a
// long transaction would stall every query on it. It asks information_schema
// about DATABASE() and qualifies no table with a schema name.
'use strict';

const { tableState, normType } = require('./mcpOauthP1a1Migrate');   // the read-back of one table against a shape

const TABLE = 'mcp_drafts';
const PARENT = 'mcp_grants';
const GC = 'utf8mb4_general_ci';
const SELF = 'node scripts/mcpDraftsD1Migrate.js';

const TABLE_COMMENT = 'Message drafts (ref/MCP_OAUTH_DESIGN.md §15): ONE email or ONE text a connected AI app filed for the person it acts as, to read, change and send themselves under their own login. '
  + 'Filing sends nothing and nothing here is ever sent by the server on its own. Only the person (user_id) may open one. A row is sent once or discarded once, never both. '
  + 'Holds message text and recipients, never a secret. Sensitive tier (lib/sqlGuard)';

// name, type, then: notNull, dflt (as information_schema reports it), autoInc, comment
const COLUMNS = Object.freeze([
  { name: 'id', type: 'int', notNull: true, autoInc: true },
  { name: 'grant_id', type: 'int', notNull: true, comment: 'mcp_grants.id of the connection that filed it. The filing limit (20 an hour) is counted per connection on this column and created_at. A draft whose connection has ended is kept, never deleted by a cascade' },
  { name: 'user_id', type: 'tinyint', notNull: true, comment: 'users.user — the PERSON the filing connection acts as, and the only one who may open, change, send or discard the draft. Taken from the connection, never from an argument. Never an AI user: such a connection files no draft' },
  { name: 'channel', type: 'varchar(8)', notNull: true, comment: 'email | sms, exactly (ck_mcp_drafts_channel compares bytes). Says what from_id and recipients hold' },
  { name: 'from_id', type: 'int unsigned', notNull: true, comment: 'what it is sent from: mailboxes.id when channel is email, phone_lines.id when sms. No foreign key. The person held Send access on it when the draft was filed; the send route asks again when it is sent' },
  { name: 'recipients', type: 'json', notNull: true, comment: 'who it goes to, in the shape the send route\'s body takes. email: {"to": [address, …], "cc": [address, …]} — bare lower-case addresses, To and Cc together at most 5, no Bcc. sms: {"to": "2485550123"} — one US number, ten digits. What the AI named, unverified: show whose address or number each is before it is sent' },
  { name: 'subject', type: 'varchar(500)', comment: 'email only (NULL on a text: ck_mcp_drafts_email_only): one line, never empty. For a reply filed without one, the subject the send route would write ("Re: …")' },
  { name: 'body', type: 'mediumtext', notNull: true, comment: 'the message as PLAIN TEXT, written by the AI: at most 200,000 characters for an email, 1,000 for a text (checked by the writer). Never HTML: render it as text and send it as text (body_text / message), whatever it looks like' },
  { name: 'in_reply_to_message_fk', type: 'bigint unsigned', comment: 'email only (NULL on a text): mail_messages.id of the stored message this answers, as POST /api/mail/send names it. No foreign key. The person could read that message when the draft was filed; the send route asks again' },
  { name: 'created_at', type: 'datetime', notNull: true, dflt: 'CURRENT_TIMESTAMP', comment: 'when it was filed (UTC)' },
  { name: 'sent_at', type: 'datetime', comment: 'set once, when the person sent it (UTC). NULL at filing. Never set together with discarded_at (ck_mcp_drafts_one_end)' },
  { name: 'discarded_at', type: 'datetime', comment: 'set once, when the person discarded it or it was removed unsent (UTC). NULL at filing. Never set together with sent_at (ck_mcp_drafts_one_end)' },
  { name: 'provider_message_id', type: 'varchar(512)', comment: 'what was sent, as the send route answered: provider_message_id of POST /api/mail/send, or the provider\'s id of the text. NULL until sent, and NULL when the route gave none. A reference for a person to trace, never compared' },
]);
// The two columns a later migration adds (scripts/mcpDraftsD2Migrate.js, message drafts D2), and where. Kept here so
// that this script knows the table with them, and so that the two scripts read ONE definition.
const SEND_STARTED = Object.freeze({ name: 'send_started_at', type: 'datetime', after: 'created_at',
  comment: 'when the FIRST send was started from this draft: set once, by the owner\'s own page just before it calls the send route (UTC), and never cleared. It says only that a send was STARTED: the message may or may not have gone out. '
    + 'sent_at is the record that it did. NULL: no send was started (send_starts is then 0)' });
const SEND_STARTS = Object.freeze({ name: 'send_starts', type: 'smallint unsigned', notNull: true, dflt: '0', after: 'send_started_at',
  comment: 'how many times a send was started from this draft: raised by one each time the owner\'s own page is about to call the send route, and only ever raised (the route refuses at 200). 0: none. '
    + 'Each page remembers the number its own start was given, so a number it does not know is a start made elsewhere: the draft is then shown with a warning and sent only after the person says they checked' });
const D2_COLUMNS = Object.freeze([SEND_STARTED, SEND_STARTS]);
const COLUMNS_D2 = Object.freeze(COLUMNS.flatMap((c) => (c.name === SEND_STARTED.after ? [c, ...D2_COLUMNS] : [c])));
const INDEXES = Object.freeze({
  PRIMARY: { cols: ['id'], unique: true },
  idx_mcp_drafts_user: { cols: ['user_id', 'created_at'], unique: false },
  idx_mcp_drafts_grant: { cols: ['grant_id', 'created_at'], unique: false },
});
const FKS = Object.freeze({ fk_mcp_drafts_grant: { col: 'grant_id', refTable: PARENT, refCol: 'id' } });
// name → { sql: as written, reads: as information_schema.CHECK_CONSTRAINTS gives it back on MySQL 8.4, through checkText }
const CHECKS = Object.freeze({
  ck_mcp_drafts_channel: {
    sql: "CAST(channel AS CHAR CHARACTER SET binary) IN ('email', 'sms')",
    reads: "(cast(`channel` as char charset binary) in ('email','sms'))",
  },
  ck_mcp_drafts_one_end: {
    sql: 'sent_at IS NULL OR discarded_at IS NULL',
    reads: '((`sent_at` is null) or (`discarded_at` is null))',
  },
  ck_mcp_drafts_email_only: {
    sql: "channel = 'email' OR (subject IS NULL AND in_reply_to_message_fk IS NULL)",
    reads: "((`channel` = 'email') or ((`subject` is null) and (`in_reply_to_message_fk` is null)))",
  },
});

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const columnSql = (c) => `  ${c.name} ${c.type}`
  + (c.notNull ? ' NOT NULL' : '')
  + (c.dflt ? ` DEFAULT ${c.dflt}` : c.notNull ? '' : ' DEFAULT NULL')
  + (c.autoInc ? ' AUTO_INCREMENT' : '')
  + (c.comment ? ` COMMENT ${sqlString(c.comment)}` : '');
const CREATE_SQL = [
  `CREATE TABLE ${TABLE} (`,
  [
    ...COLUMNS.map(columnSql),
    '  PRIMARY KEY (id)',
    ...Object.entries(INDEXES).filter(([n]) => n !== 'PRIMARY').map(([n, i]) => `  KEY ${n} (${i.cols.join(', ')})`),
    ...Object.entries(FKS).map(([n, f]) => `  CONSTRAINT ${n} FOREIGN KEY (${f.col}) REFERENCES ${f.refTable} (${f.refCol})`),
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
    extra: c.autoInc ? 'auto_increment' : c.dflt === 'CURRENT_TIMESTAMP' ? 'DEFAULT_GENERATED' : '',
    comment: c.comment || '',
  })),
  indexes: INDEXES,
  fks: FKS,
});

const shapeOf = (columns) => Object.freeze({ ...SHAPE, columns: columns.map((c) => ({
  name: c.name, type: c.type, nullable: c.notNull ? 'NO' : 'YES', dflt: c.dflt || null, coll: TEXTUAL.test(c.type) ? GC : null,
  extra: c.autoInc ? 'auto_increment' : c.dflt === 'CURRENT_TIMESTAMP' ? 'DEFAULT_GENERATED' : '', comment: c.comment || '' })) });
// The table once scripts/mcpDraftsD2Migrate.js has run: the same, with send_started_at after created_at.
const SHAPE_D2 = shapeOf(COLUMNS_D2);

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

// The whole table, live → { exists, problems, d2 }: tableState's read-back and the CHECK constraints. The table is
// as expected in EITHER of its two shapes — as this script creates it, or with the two columns the D2 migration adds
// (d2: true). When it is neither, the problems named are those against the shape this script creates.
async function draftsState(conn) {
  const st = await tableState(conn, TABLE, SHAPE);
  if (!st.exists) return st;
  const checks = await checkProblems(conn);
  if (!st.problems.length) return { exists: true, problems: checks, d2: false };
  const later = await tableState(conn, TABLE, SHAPE_D2);
  if (!later.problems.length) return { exists: true, problems: checks, d2: true };
  return { exists: true, problems: [...st.problems, ...checks], d2: false };
}

// What the CREATE rests on, live → the problems (none = it may run).
async function baseProblems(conn) {
  const problems = [];
  const [[db]] = await conn.query('SELECT @@collation_database AS coll');
  if (db.coll !== GC) problems.push(`this database's default collation is ${db.coll}, not ${GC} — the table would inherit it and could never be joined to the core tables`);
  const [[p]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, COLUMN_KEY AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'id'`, [PARENT]);
  if (!p) problems.push(`${PARENT}.id is not there — the MCP OAuth tables come first (scripts/mcpOauthP1a1Migrate.js)`);
  else if (normType(p.type) !== 'int' || p.k !== 'PRI') problems.push(`${PARENT}.id is ${p.type} (key ${p.k || 'none'}), expected int PRIMARY KEY — the foreign key could not be made`);
  return problems;
}

// CHECK (apply:false) or create + verify (apply:true). → { ok, line, created }
async function run(conn, { apply = false, say = console.log, self = SELF } = {}) {
  const end = (ok, line, created = false) => { say(line); return { ok, line, created }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Message drafts D1 — the table ${TABLE} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  let st = await draftsState(conn);
  say(`${TABLE}: ${st.exists ? (st.problems.length ? 'present, NOT as expected' : 'present, as expected') : 'absent — to do: create'}`);
  if (st.exists && st.problems.length) {
    st.problems.forEach((x) => say(`  ✗ ${x}`));
    return end(false, `NO-GO — ${TABLE} is there with another shape (above); this script never alters a table. Nothing was changed.`);
  }
  if (st.exists && st.d2) return end(true, `GO — ${TABLE} is in place as expected, with the columns ${D2_COLUMNS.map((c) => c.name).join(' and ')} that scripts/mcpDraftsD2Migrate.js adds; nothing to apply, nothing altered.`);
  if (st.exists) return end(true, `GO — ${TABLE} is in place as expected; nothing to apply. Next: land + deploy message drafts D1.`);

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
  st = await draftsState(conn);
  if (!st.exists || st.problems.length) {
    (st.exists ? st.problems : [`${TABLE} is still absent`]).forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.', true);
  }
  say(`  ✓ verified: ${TABLE} reads back exactly as written — columns, types, defaults, collations, comments, keys, the foreign key, the three CHECK constraints`);
  return end(true, 'GO — migration applied. Next: the same on every other tenant schema (node scripts/tenants.js migrate scripts/mcpDraftsD1Migrate.js --apply runs them all), then land + deploy message drafts D1 (any commit regenerates ref/database.sql).', true);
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

module.exports = { run, draftsState, checkProblems, baseProblems, parseArgs, checkText, TABLE, CREATE_SQL, SHAPE, SHAPE_D2, SEND_STARTED, SEND_STARTS, D2_COLUMNS, COLUMNS, COLUMNS_D2, INDEXES, FKS, CHECKS };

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
