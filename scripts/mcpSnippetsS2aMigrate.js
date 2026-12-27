#!/usr/bin/env node
// scripts/mcpSnippetsS2aMigrate.js
//
/**
 * Snippet box S2a — create the table mcp_snippets: the code a connected AI
 * app files for the person it acts as (ref/MCP_OAUTH_DESIGN.md §13.2;
 * services/mcpSnippets.js, services/mcp/snippetTools.js).
 *
 * ONE statement, built below from one column list — the same list the result
 * is read back against, so what is created and what is verified cannot
 * differ:
 *
 *   CREATE TABLE mcp_snippets ( … ) ENGINE=InnoDB COMMENT='…'
 *
 * The table inherits utf8mb4_general_ci (no DEFAULT CHARSET clause,
 * ref/SCHEMA_CONVENTIONS.md); `code` and `code_sha256` are column-level
 * utf8mb4_bin (opaque, compared exactly). One foreign key, grant_id →
 * mcp_grants(id), as mcp_grant_levels and mcp_tokens have: a grant row is
 * never deleted (ended = revoked_at), so it refuses only an orphan. user_id
 * holds users.user without one, and replaces_id names an earlier row of this
 * table without one (as mcp_tokens.rotated_from), like every mcp_* table.
 *
 * DEPLOY ORDER (SQL first): run THIS, then land + deploy S2a. Deployed first,
 * the snippet tools stay closed either way — they are offered only while the
 * setting mcp_snippets_enabled is '1' (absent = off), and with the setting on
 * and no table each answers "not set up" and writes nothing. Nothing else
 * reads the table.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/mcpSnippetsS2aMigrate.js           # CHECK — read-only, prints the plan
 *   node scripts/mcpSnippetsS2aMigrate.js --apply   # create it, verify it
 *
 * Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE:
 * every run reads the live state first. CHECK passes when the table is absent
 * and its parent (mcp_grants.id) and the database's default collation are as
 * expected, or when it is present with EXACTLY this shape — columns and their
 * order, types, nullability, defaults, collations, comments, every key (and no
 * other), the foreign key, the table's collation and comment. A table that is
 * there with any other shape is a NO-GO, never altered. One connection,
 * lock_wait_timeout 5: the foreign key takes a metadata lock on mcp_grants,
 * and one queued behind a long transaction would stall every query on it.
 */
'use strict';

const { tableState, normType } = require('./mcpOauthP1a1Migrate');   // the read-back of one table against a shape

const TABLE = 'mcp_snippets';
const PARENT = 'mcp_grants';
const GC = 'utf8mb4_general_ci';
const BIN = 'utf8mb4_bin';
const SELF = 'node scripts/mcpSnippetsS2aMigrate.js';

const TABLE_COMMENT = 'Snippet box (ref/MCP_OAUTH_DESIGN.md §13): code a connected AI app filed for the person it acts as, to read and run themselves. '
  + 'Rows are immutable but for withdrawn_at; an edit is a new row (replaces_id). Only the owner (user_id) may open or run one. Sensitive tier (lib/sqlGuard)';

// name, type, then: coll (column-level collation), notNull, dflt (as information_schema reports it), autoInc, comment
const COLUMNS = Object.freeze([
  { name: 'id', type: 'int', notNull: true, autoInc: true },
  { name: 'user_id', type: 'tinyint', notNull: true, comment: 'users.user — the OWNER: the staff member the filing connection acts as. Only this person may ever open or run the snippet' },
  { name: 'grant_id', type: 'int', notNull: true, comment: 'mcp_grants.id of the connection that filed it. A snippet whose connection is no longer live (ended, lapsed, signed out, its person de-authorised) is kept as history and read as withdrawn (services/mcpSnippets.js isRunnable) — never deleted, never cascaded' },
  { name: 'client_name', type: 'varchar(200)', comment: 'the connected app\'s name (mcp_clients.client_name) when it was filed — a snapshot, and UNVERIFIED: the name the app gives itself' },
  { name: 'title', type: 'varchar(120)', notNull: true, comment: 'one line, written by the AI. Longer is REFUSED by the writer, never stored cut' },
  { name: 'purpose', type: 'text', notNull: true, comment: 'what the AI SAYS the code does, in plain words (at most 2000 chars, checked by the writer). An UNVERIFIED claim: nothing checked it against the code — show it as the AI\'s claim, never as a description of what the code does' },
  { name: 'code', type: 'mediumtext', coll: BIN, notNull: true, comment: 'the JavaScript, EXACTLY as filed: no trim, no normalisation, at most 100,000 bytes (checked by the writer). Text only — never compiled or run by the server; it runs in the person\'s sealed box, if they choose' },
  { name: 'code_sha256', type: 'char(64)', coll: BIN, notNull: true, comment: 'SHA-256 (hex) of the code\'s UTF-8 bytes, as filed — what the call log holds in place of the code' },
  { name: 'replaces_id', type: 'int', comment: 'the earlier snippet OF THE SAME OWNER this one is a new version of (mcp_snippets.id; no foreign key). NULL = a first filing. Version = the length of this chain' },
  { name: 'created_at', type: 'datetime', notNull: true, dflt: 'CURRENT_TIMESTAMP', comment: 'when it was filed (UTC)' },
  { name: 'withdrawn_at', type: 'datetime', comment: 'set once, when the filing connection (later: the person) withdraws it (UTC). A withdrawn snippet is never offered to run. The only column that changes after the INSERT' },
]);
const INDEXES = Object.freeze({
  PRIMARY: { cols: ['id'], unique: true },
  idx_mcp_snippets_user: { cols: ['user_id', 'created_at'], unique: false },
  idx_mcp_snippets_grant: { cols: ['grant_id'], unique: false },
});
const FKS = Object.freeze({ fk_mcp_snippets_grant: { col: 'grant_id', refTable: PARENT, refCol: 'id' } });

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const columnSql = (c) => `  ${c.name} ${c.type}`
  + (c.coll ? ` CHARACTER SET utf8mb4 COLLATE ${c.coll}` : '')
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
  ].join(',\n'),
  `) ENGINE=InnoDB COMMENT=${sqlString(TABLE_COMMENT)}`,
].join('\n');

const TEXTUAL = /^(varchar|char|text|mediumtext)\b/;
/** What the table must read back as (scripts/mcpOauthP1a1Migrate.js tableState). */
const SHAPE = Object.freeze({
  comment: TABLE_COMMENT,
  columns: COLUMNS.map((c) => ({
    name: c.name, type: c.type,
    nullable: c.notNull ? 'NO' : 'YES',
    dflt: c.dflt || null,
    coll: c.coll || (TEXTUAL.test(c.type) ? GC : null),
    extra: c.autoInc ? 'auto_increment' : c.dflt === 'CURRENT_TIMESTAMP' ? 'DEFAULT_GENERATED' : '',
    comment: c.comment || '',
  })),
  indexes: INDEXES,
  fks: FKS,
});

/** What the CREATE rests on, live → the problems (none = it may run). */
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

/** CHECK (apply:false) or create + verify (apply:true). → { ok, line, created } */
async function run(conn, { apply = false, say = console.log } = {}) {
  const end = (ok, line, created = false) => { say(line); return { ok, line, created }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Snippet box S2a — the table ${TABLE} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  let st = await tableState(conn, TABLE, SHAPE);
  say(`${TABLE}: ${st.exists ? (st.problems.length ? 'present, NOT as expected' : 'present, as expected') : 'absent — to do: create'}`);
  if (st.exists && st.problems.length) {
    st.problems.forEach((x) => say(`  ✗ ${x}`));
    return end(false, `NO-GO — ${TABLE} is there with another shape (above); this script never alters a table. Nothing was changed.`);
  }
  if (st.exists) return end(true, `GO — ${TABLE} is in place as expected; nothing to apply. Next: land + deploy snippet box S2a.`);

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
  say(`  ✓ verified: ${TABLE} reads back exactly as written — columns, types, defaults, collations, comments, keys, the foreign key`);
  return end(true, 'GO — migration applied. Next: land + deploy snippet box S2a (any commit regenerates ref/database.sql).', true);
}

module.exports = { run, baseProblems, TABLE, CREATE_SQL, SHAPE, COLUMNS };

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
