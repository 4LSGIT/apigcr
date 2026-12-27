#!/usr/bin/env node
// scripts/codeRunConfirmS2cMigrate.js
//
/**
 * Snippet box S2c — create the table code_run_confirms: the single-use
 * confirmations of a sealed code run's calls that reach outside
 * (ref/MCP_OAUTH_DESIGN.md §13.4; lib/codeRunConfirm.js, lib/codeRunGate.js).
 *
 * ONE statement, built below from one column list — the same list the result
 * is read back against, so what is created and what is verified cannot
 * differ:
 *
 *   CREATE TABLE code_run_confirms ( … ) ENGINE=InnoDB COMMENT='…'
 *
 * The table inherits utf8mb4_general_ci (no DEFAULT CHARSET clause,
 * ref/SCHEMA_CONVENTIONS.md); the three hashes and `method` are column-level
 * utf8mb4_bin (opaque, compared exactly). No foreign key: run_id names
 * admin_audit_log.id and user_id users.user, as admin_audit_log itself does
 * without one. Nothing is ever deleted by the app; a row is written once and
 * only used_at changes: set when the token is spent, and set back to NULL
 * only when that request was answered with a question for the person.
 *
 * DEPLOY ORDER (SQL first): run THIS, then land + deploy S2c. Deployed first,
 * the code fails closed: with no table, no confirmation can be minted (503)
 * and none is good, so every sealed call to a route that reaches outside is
 * refused. Nothing else reads the table.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/codeRunConfirmS2cMigrate.js           # CHECK — read-only, prints the plan
 *   node scripts/codeRunConfirmS2cMigrate.js --apply   # create it, verify it
 *
 * Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE:
 * every run reads the live state first. CHECK passes when the table is absent
 * and the database's default collation is as expected, or when it is present
 * with EXACTLY this shape — columns and their order, types, nullability,
 * defaults, collations, comments, every key (and no other), the table's
 * collation and comment. A table that is there with any other shape is a
 * NO-GO, never altered. One connection, lock_wait_timeout 5.
 */
'use strict';

const { tableState, normType } = require('./mcpOauthP1a1Migrate');   // the read-back of one table against a shape

const TABLE = 'code_run_confirms';
const GC = 'utf8mb4_general_ci';
const BIN = 'utf8mb4_bin';
const SELF = 'node scripts/codeRunConfirmS2cMigrate.js';

const TABLE_COMMENT = 'Snippet box S2c (ref/MCP_OAUTH_DESIGN.md §13.4): one row per confirmation a person gave to ONE request of a sealed code run that reaches outside. '
  + 'Single use (used_at), good for two minutes; holds a hash of the token, never the token. Written by lib/codeRunConfirm.js only. Sensitive tier (lib/sqlGuard)';

// name, type, then: coll (column-level collation), notNull, dflt (as information_schema reports it), autoInc, comment
const COLUMNS = Object.freeze([
  { name: 'id', type: 'bigint', notNull: true, autoInc: true },
  { name: 'run_id', type: 'bigint', notNull: true, comment: 'admin_audit_log.id of the sealed run (tool code_box) the confirmation is for; no foreign key' },
  { name: 'seq', type: 'smallint', notNull: true, comment: '1, 2, … within the run. UNIQUE with run_id: it is what makes the per-run cap exact under two mints at once' },
  { name: 'user_id', type: 'int', notNull: true, comment: 'users.user — the run\'s owner, who was asked and said yes' },
  { name: 'method', type: 'varchar(8)', coll: BIN, notNull: true, comment: 'the HTTP method of the confirmed request, upper case' },
  { name: 'path', type: 'varchar(2048)', notNull: true, comment: 'the address of the confirmed request as sent, query string included — the record; the comparison is on path_sha256' },
  { name: 'path_sha256', type: 'char(64)', coll: BIN, notNull: true, comment: 'SHA-256 (hex) of path, compared exactly when the token is spent' },
  { name: 'body_sha256', type: 'char(64)', coll: BIN, notNull: true, comment: 'SHA-256 (hex) of the JSON text of the confirmed request\'s body (of the empty string when it has none). The body itself is not kept' },
  { name: 'label', type: 'varchar(120)', notNull: true, comment: 'what the person was told the request does (lib/codeRunRules.js CONFIRM label), as shown' },
  { name: 'token_sha256', type: 'char(64)', coll: BIN, notNull: true, comment: 'SHA-256 (hex) of the token. The token is random, single use and never stored' },
  { name: 'created_at', type: 'datetime', notNull: true, dflt: 'CURRENT_TIMESTAMP', comment: 'when the person confirmed (UTC). A token older than two minutes is not good' },
  { name: 'used_at', type: 'datetime', comment: 'set by the request that spent the token (UTC). Set back to NULL only when that request was answered with the password step-up or the closed-office question, inside the same two minutes. NULL = not spent' },
]);
const INDEXES = Object.freeze({
  PRIMARY: { cols: ['id'], unique: true },
  uq_code_run_confirms_token: { cols: ['token_sha256'], unique: true },
  uq_code_run_confirms_run_seq: { cols: ['run_id', 'seq'], unique: true },
});
const FKS = Object.freeze({});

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
    ...Object.entries(INDEXES).filter(([n]) => n !== 'PRIMARY').map(([n, i]) => `  ${i.unique ? 'UNIQUE KEY' : 'KEY'} ${n} (${i.cols.join(', ')})`),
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
  if (db.coll !== GC) problems.push(`this database's default collation is ${db.coll}, not ${GC} — the table would inherit it`);
  return problems;
}

/** CHECK (apply:false) or create + verify (apply:true). → { ok, line, created } */
async function run(conn, { apply = false, say = console.log } = {}) {
  const end = (ok, line, created = false) => { say(line); return { ok, line, created }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Snippet box S2c — the table ${TABLE} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  let st = await tableState(conn, TABLE, SHAPE);
  say(`${TABLE}: ${st.exists ? (st.problems.length ? 'present, NOT as expected' : 'present, as expected') : 'absent — to do: create'}`);
  if (st.exists && st.problems.length) {
    st.problems.forEach((x) => say(`  ✗ ${x}`));
    return end(false, `NO-GO — ${TABLE} is there with another shape (above); this script never alters a table. Nothing was changed.`);
  }
  if (st.exists) return end(true, `GO — ${TABLE} is in place as expected; nothing to apply. Next: land + deploy snippet box S2c.`);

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
  say(`  ✓ verified: ${TABLE} reads back exactly as written — columns, types, defaults, collations, comments, keys`);
  return end(true, 'GO — migration applied. Next: land + deploy snippet box S2c (any commit regenerates ref/database.sql).', true);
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
