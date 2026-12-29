#!/usr/bin/env node
// scripts/mcpSnippetOpenersS4Migrate.js
//
/**
 * Snippet box S4 — create the table mcp_snippet_openers: the people a person
 * has named to open, read and run the code their AI connections file
 * (ref/MCP_OAUTH_DESIGN.md §13.6; services/mcpSnippets.js openersOf /
 * setOpeners / isOpener / readFor, routes/api.codeBox.js).
 *
 * ONE statement, built below from one column list — the same list the result
 * is read back against, so what is created and what is verified cannot
 * differ (ref/migrations/2026-12-27_mcp_snippet_openers.sql holds the same
 * text; tests/codeBoxSnippetOpeners.test.js keeps the two together):
 *
 *   CREATE TABLE mcp_snippet_openers ( … ) ENGINE=InnoDB COMMENT='…'
 *
 * The table inherits utf8mb4_general_ci (no DEFAULT CHARSET clause,
 * ref/SCHEMA_CONVENTIONS.md) and has no text column. No foreign key: both
 * columns name users.user, as mcp_snippets.user_id does without one. A row
 * means "named"; taking a person off the list deletes their row, and the
 * owner's whole list is replaced in one transaction. A row whose person is no
 * longer active staff stays and opens nothing: the readers join users.
 *
 * LATER TEXTS. scripts/aiUserB2Comments.js rewrites two comments this file
 * wrote: the table's and owner_user_id's. A table that is there counts as
 * "exactly this shape" with this file's text OR that later one in each of
 * the two, so a CHECK after that migration (or half way through it) is GO.
 * This script still never alters a table, and a table it creates carries
 * this file's texts.
 *
 * DEPLOY ORDER (SQL first): run THIS, then land + deploy S4. Deployed first,
 * the code fails closed: with no table nobody is named, so every snippet is
 * its owner's alone, as before S4, and saving a list answers 503.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/mcpSnippetOpenersS4Migrate.js           # CHECK — read-only, prints the plan
 *   node scripts/mcpSnippetOpenersS4Migrate.js --apply   # create it, verify it
 *
 * Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE:
 * every run reads the live state first. CHECK passes when the table is absent
 * and the database's default collation is as expected, or when it is present
 * with EXACTLY this shape — columns and their order, types, nullability,
 * defaults, comments, the primary key (and no other key), the table's
 * collation and comment. A table that is there with any other shape is a
 * NO-GO, never altered. One connection, lock_wait_timeout 5.
 */
'use strict';

const { tableState } = require('./mcpOauthP1a1Migrate');   // the read-back of one table against a shape
const { laterComment } = require('./aiUserB2Comments');     // the texts a later comment-only migration puts in place of two of this file's

const TABLE = 'mcp_snippet_openers';
const GC = 'utf8mb4_general_ci';
const SELF = 'node scripts/mcpSnippetOpenersS4Migrate.js';

const TABLE_COMMENT = 'Snippet box S4 (ref/MCP_OAUTH_DESIGN.md §13.6): one row per person an owner has named. A named person may open, read and run, as themselves, the code that the owner\'s AI connections filed (mcp_snippets.user_id = owner_user_id). '
  + 'A row counts only while the named person is active staff. Written by services/mcpSnippets.js setOpeners only, the owner\'s whole list at a time. Sensitive tier (lib/sqlGuard)';

// name, type, then: notNull, dflt (as information_schema reports it), comment
const COLUMNS = Object.freeze([
  { name: 'owner_user_id', type: 'int', notNull: true, comment: 'users.user — the person whose AI connections filed the code, and who named opener_user_id. No foreign key' },
  { name: 'opener_user_id', type: 'int', notNull: true, comment: 'users.user — the person named. Never the owner. Counts only while this person is active staff (user_auth authorized…, user_type not 0), asked at every read. No foreign key' },
  { name: 'added_at', type: 'datetime', notNull: true, dflt: 'CURRENT_TIMESTAMP', comment: 'when the owner last saved a list that holds this person (UTC). Saving replaces every row of the owner, so it is the time of the last save, not of the first naming' },
]);
const PRIMARY = Object.freeze(['owner_user_id', 'opener_user_id']);
const INDEXES = Object.freeze({
  PRIMARY: { cols: PRIMARY, unique: true },
});
const FKS = Object.freeze({});

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const columnSql = (c) => `  ${c.name} ${c.type}`
  + (c.notNull ? ' NOT NULL' : '')
  + (c.dflt ? ` DEFAULT ${c.dflt}` : c.notNull ? '' : ' DEFAULT NULL')
  + (c.comment ? ` COMMENT ${sqlString(c.comment)}` : '');
const CREATE_SQL = [
  `CREATE TABLE ${TABLE} (`,
  [
    ...COLUMNS.map(columnSql),
    `  PRIMARY KEY (${PRIMARY.join(', ')})`,
  ].join(',\n'),
  `) ENGINE=InnoDB COMMENT=${sqlString(TABLE_COMMENT)}`,
].join('\n');

/** What the table must read back as (scripts/mcpOauthP1a1Migrate.js tableState). */
const SHAPE = Object.freeze({
  comment: TABLE_COMMENT,
  columns: COLUMNS.map((c) => ({
    name: c.name, type: c.type,
    nullable: c.notNull ? 'NO' : 'YES',
    dflt: c.dflt || null,
    coll: null,                       // no text column
    extra: c.dflt === 'CURRENT_TIMESTAMP' ? 'DEFAULT_GENERATED' : '',
    comment: c.comment || '',
  })),
  indexes: INDEXES,
  fks: FKS,
});

// What scripts/aiUserB2Comments.js writes over two of the texts above.
const LATER = Object.freeze({ table: laterComment(TABLE), owner_user_id: laterComment(TABLE, 'owner_user_id') });
/** SHAPE with the later text in the table's comment, in owner_user_id's, or in both. */
const shapeWith = ({ table = false, owner = false } = {}) => ({
  ...SHAPE,
  comment: table ? LATER.table : SHAPE.comment,
  columns: SHAPE.columns.map((c) => (owner && c.name === 'owner_user_id' ? { ...c, comment: LATER.owner_user_id } : c)),
});
// This file's shape first; then each state the later migration leaves or passes through.
const ACCEPTED = Object.freeze([
  { shape: SHAPE, later: [] },
  { shape: shapeWith({ table: true, owner: true }), later: ['the table', 'owner_user_id'] },
  { shape: shapeWith({ table: true }), later: ['the table'] },
  { shape: shapeWith({ owner: true }), later: ['owner_user_id'] },
]);

/**
 * The table, live, against every accepted shape → { exists, problems, later }. The first shape it matches
 * whole decides; matching none, the problems are those against this file's own shape.
 */
async function liveState(conn) {
  let first = null;
  for (const a of ACCEPTED) {
    const st = await tableState(conn, TABLE, a.shape);
    if (!st.exists) return { ...st, later: [] };
    if (!st.problems.length) return { ...st, later: a.later };
    if (!first) first = st;
  }
  return { ...first, later: [] };
}

/** What the CREATE rests on, live → the problems (none = it may run). */
async function baseProblems(conn) {
  const problems = [];
  const [[db]] = await conn.query('SELECT @@collation_database AS coll');
  if (db.coll !== GC) problems.push(`this database's default collation is ${db.coll}, not ${GC} — the table would inherit it`);
  return problems;
}

/** CHECK (apply:false) or create + verify (apply:true). → { ok, line, created } */
async function run(conn, { apply = false, say = console.log } = {}) {
  const end = (ok, line, created = false) => { say(line); return { ok, line, created }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Snippet box S4 — the table ${TABLE} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  let st = await liveState(conn);
  say(`${TABLE}: ${st.exists ? (st.problems.length ? 'present, NOT as expected' : 'present, as expected') : 'absent — to do: create'}`);
  if (st.later.length) say(`   the later text of scripts/aiUserB2Comments.js is in place: ${st.later.join(', ')}`);
  if (st.exists && st.problems.length) {
    st.problems.forEach((x) => say(`  ✗ ${x}`));
    return end(false, `NO-GO — ${TABLE} is there with another shape (above); this script never alters a table. Nothing was changed.`);
  }
  if (st.exists) return end(true, `GO — ${TABLE} is in place as expected; nothing to apply. Next: land + deploy snippet box S4.`);

  const base = await baseProblems(conn);
  if (base.length) {
    base.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }
  if (!apply) {
    say(`\nPlan:\n${CREATE_SQL}\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${SELF} --apply`);
  }

  try {
    await conn.query(CREATE_SQL);
  } catch (err) {
    return end(false, `NO-GO — CREATE TABLE ${TABLE} failed: ${err.code || ''} ${err.message}. A failed CREATE leaves nothing behind. Re-run ${SELF} (CHECK), then --apply.`);
  }
  say(`  ✓ created ${TABLE}`);
  st = await tableState(conn, TABLE, SHAPE);
  if (!st.exists || st.problems.length) {
    (st.exists ? st.problems : [`${TABLE} is still absent`]).forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.', true);
  }
  say(`  ✓ verified: ${TABLE} reads back exactly as written — columns, types, defaults, comments, the key`);
  return end(true, 'GO — migration applied. Next: land + deploy snippet box S4 (any commit regenerates ref/database.sql).', true);
}

module.exports = { run, baseProblems, liveState, TABLE, CREATE_SQL, SHAPE, COLUMNS, LATER, ACCEPTED };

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
