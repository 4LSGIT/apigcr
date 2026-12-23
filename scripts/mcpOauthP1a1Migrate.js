#!/usr/bin/env node
// scripts/mcpOauthP1a1Migrate.js
//
/**
 * MCP OAuth connector, P1a-1 — create the six mcp_* tables
 * (ref/MCP_OAUTH_DESIGN.md §8). Nothing reads or writes them yet.
 *
 * The statements, comments included, are read from
 * ref/migrations/2026-12-23_mcp_oauth_p1a1_tables.sql, and the SAME file is
 * parsed into the shape each table must read back as — so what this script
 * creates is what the file says, and a table someone created by hand with
 * another shape is a NO-GO, not a silent pass. (Not compared: a foreign key's
 * ON DELETE / ON UPDATE rule and an index's prefix length — neither can differ
 * on a table this script created.)
 *
 * DEPLOY ORDER (SQL first):
 *   1. node scripts/mcpOauthP1a1Migrate.js            # CHECK — read-only
 *   2. node scripts/mcpOauthP1a1Migrate.js --apply    # CREATE what is missing, verify all six
 *   3. the backend that uses them (P1a-2 on)
 *
 * CHECK (default), read-only: each table is absent, or present with exactly
 * the file's shape — column names and order, types, nullability, defaults,
 * collations, extras, comments, every key (and no other), the foreign keys,
 * the table's collation and comment — and, while any is missing, the
 * database's default collation is utf8mb4_general_ci (the tables inherit it).
 * Anything else is NO-GO, nothing changed.
 * --apply creates the absent tables in file order (parents first) and
 * verifies all six. RE-RUNNABLE: a stopped run resumes with what is missing.
 *
 * ONE connection; session time_zone +00:00, lock_wait_timeout 5. No table
 * here has a foreign key to a table that existed before, so no live table is
 * locked.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const MIGRATION = path.join(__dirname, '..', 'ref', 'migrations', '2026-12-23_mcp_oauth_p1a1_tables.sql');
const GC = 'utf8mb4_general_ci';
const TABLES = Object.freeze(['mcp_clients', 'mcp_auth_requests', 'mcp_grants', 'mcp_grant_levels', 'mcp_tokens', 'mcp_call_log']);
const SELF = 'node scripts/mcpOauthP1a1Migrate.js';

const SQL = Object.freeze({
  who: 'SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v, @@collation_database AS dbColl',
  table: `SELECT TABLE_COLLATION AS coll, TABLE_COMMENT AS comment, ENGINE AS engine FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
  columns: `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt,
                   COLLATION_NAME AS coll, EXTRA AS extra, COLUMN_COMMENT AS comment
              FROM information_schema.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
             ORDER BY ORDINAL_POSITION`,
  indexes: `SELECT INDEX_NAME AS name, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq, NON_UNIQUE AS nonUnique
              FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
             ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
  fks: `SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS col, REFERENCED_TABLE_NAME AS refTable, REFERENCED_COLUMN_NAME AS refCol
          FROM information_schema.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL
         ORDER BY CONSTRAINT_NAME`,
});

const unq = (s) => s.replace(/''/g, "'");
const TEXTUAL = /^(varchar|char|text|mediumtext|longtext|tinytext|enum|set)\b/;
/** MySQL 8 reports `int(11)` on some servers and `int` on others; tinyint(1) is kept everywhere. */
const normType = (t) => String(t || '').toLowerCase().replace(/\b(int|bigint|smallint|mediumint)\(\d+\)/g, '$1')
  .replace(/\btinyint\((?!1\))\d+\)/g, 'tinyint');

/** The file's statements: [{ table, sql }], in file order. A statement ends with ';' at END OF LINE (a COMMENT may hold ';' mid-line). */
function statements(text = fs.readFileSync(MIGRATION, 'utf8')) {
  return text.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n')
    .split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)
    .map((sql) => {
      const m = /^CREATE TABLE IF NOT EXISTS (\w+) \(\n/.exec(sql);
      if (!m) throw new Error(`the migration file holds a statement that is not CREATE TABLE IF NOT EXISTS: ${sql.slice(0, 60)}`);
      return { table: m[1], sql };
    });
}

/** One CREATE statement → the shape it must read back as. Throws on a line it does not understand (never guesses). */
function shapeOf(sql) {
  const lines = sql.split('\n');
  const last = lines[lines.length - 1];
  const tail = /^\) ENGINE=InnoDB COMMENT='((?:[^']|'')*)'$/.exec(last);
  if (!tail) throw new Error(`unreadable table options: ${last.slice(0, 80)}`);
  const shape = { comment: unq(tail[1]), columns: [], indexes: {}, fks: {} };
  for (const raw of lines.slice(1, -1)) {
    const line = raw.trim().replace(/,$/, '');
    let m;
    if ((m = /^PRIMARY KEY \(([\w, ]+)\)$/.exec(line))) { shape.indexes.PRIMARY = { cols: m[1].split(/,\s*/), unique: true }; continue; }
    if ((m = /^(UNIQUE )?KEY (\w+) \(([\w, ]+)\)$/.exec(line))) { shape.indexes[m[2]] = { cols: m[3].split(/,\s*/), unique: !!m[1] }; continue; }
    if ((m = /^CONSTRAINT (\w+) FOREIGN KEY \((\w+)\) REFERENCES (\w+) \((\w+)\)$/.exec(line))) {
      shape.fks[m[1]] = { col: m[2], refTable: m[3], refCol: m[4] }; continue;
    }
    m = /^(\w+) ((?:bigint unsigned|tinyint\(1\)|varchar\(\d+\)|char\(\d+\)|int|tinyint|smallint|datetime|json|text))( CHARACTER SET utf8mb4 COLLATE (\w+))?( NOT NULL)?( DEFAULT (?:NULL|CURRENT_TIMESTAMP|'[^']*'))?( AUTO_INCREMENT)?( COMMENT '((?:[^']|'')*)')?$/.exec(line);
    if (!m) throw new Error(`unreadable column line: ${line.slice(0, 80)}`);
    const [, name, type, , coll, notNull, dfltRaw, autoInc, , comment] = m;
    const d = dfltRaw ? dfltRaw.replace(/^ DEFAULT /, '') : 'NULL';
    const dflt = d === 'NULL' ? null : d === 'CURRENT_TIMESTAMP' ? 'CURRENT_TIMESTAMP' : d.slice(1, -1);
    shape.columns.push({
      name, type,
      nullable: notNull ? 'NO' : 'YES',
      dflt,
      coll: coll || (TEXTUAL.test(type) ? GC : null),
      extra: autoInc ? 'auto_increment' : dflt === 'CURRENT_TIMESTAMP' ? 'DEFAULT_GENERATED' : '',
      comment: comment ? unq(comment) : '',
    });
  }
  if (!shape.columns.length || !shape.indexes.PRIMARY) throw new Error('a table with no columns or no primary key');
  return shape;
}

/** Every table of the file: [{ table, sql, shape }]. Throws unless they are exactly TABLES, in order. */
function plan(text) {
  const st = statements(text).map((s) => ({ ...s, shape: shapeOf(s.sql) }));
  const names = st.map((s) => s.table);
  if (names.join(',') !== TABLES.join(',')) throw new Error(`the migration file creates (${names.join(', ')}), expected (${TABLES.join(', ')})`);
  return st;
}

/** One table, live → { exists, problems }. */
async function tableState(conn, table, shape) {
  const problems = [];
  const [[t]] = await conn.query(SQL.table, [table]);
  if (!t) return { exists: false, problems };
  if (t.coll !== GC) problems.push(`${table} collation ${t.coll}, expected ${GC}`);
  if (String(t.engine) !== 'InnoDB') problems.push(`${table} engine ${t.engine}, expected InnoDB`);
  if (t.comment !== shape.comment) problems.push(`${table} table comment differs from the migration file`);

  const [cols] = await conn.query(SQL.columns, [table]);
  const names = cols.map((c) => c.name), wanted = shape.columns.map((c) => c.name);
  if (names.join(',') !== wanted.join(',')) problems.push(`${table} columns are (${names.join(', ')}), expected (${wanted.join(', ')})`);
  for (const c of cols) {
    const def = shape.columns.find((x) => x.name === c.name);
    if (!def) continue;
    const w = `${table}.${c.name}`;
    if (normType(c.type) !== def.type) problems.push(`${w} is ${c.type}, expected ${def.type}`);
    if (c.nullable !== def.nullable) problems.push(`${w} IS_NULLABLE ${c.nullable}, expected ${def.nullable}`);
    if ((c.dflt == null ? null : String(c.dflt)) !== def.dflt) problems.push(`${w} DEFAULT ${c.dflt}, expected ${def.dflt}`);
    if ((c.coll || null) !== def.coll) problems.push(`${w} collation ${c.coll || 'none'}, expected ${def.coll || 'none'}`);
    if (String(c.extra || '') !== def.extra) problems.push(`${w} EXTRA "${c.extra}", expected "${def.extra}"`);
    if ((c.comment || '') !== def.comment) problems.push(`${w} comment differs from the migration file`);
  }

  const [idx] = await conn.query(SQL.indexes, [table]);
  const by = new Map();
  for (const r of idx) {
    if (!by.has(r.name)) by.set(r.name, { cols: [], unique: Number(r.nonUnique) === 0 });
    by.get(r.name).cols.push(r.col);
  }
  for (const [name, def] of Object.entries(shape.indexes)) {
    const got = by.get(name);
    if (!got) { problems.push(`${table}: index ${name} is missing`); continue; }
    if (got.cols.join(',') !== def.cols.join(',')) problems.push(`${table}: index ${name} is (${got.cols.join(', ')}), expected (${def.cols.join(', ')})`);
    if (got.unique !== def.unique) problems.push(`${table}: index ${name} is ${got.unique ? '' : 'not '}unique, expected ${def.unique ? '' : 'not '}unique`);
  }
  for (const name of by.keys()) if (!(name in shape.indexes)) problems.push(`${table}: unexpected index ${name}`);

  const [fks] = await conn.query(SQL.fks, [table]);
  const gotFk = Object.fromEntries(fks.map((f) => [f.name, { col: f.col, refTable: f.refTable, refCol: f.refCol }]));
  const sorted = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k].col, o[k].refTable, o[k].refCol]));
  if (sorted(gotFk) !== sorted(shape.fks)) {
    problems.push(`${table}: foreign keys are ${sorted(gotFk)}, expected ${sorted(shape.fks)}`);
  }
  return { exists: true, problems };
}

/** All six, live → [{ table, exists, problems }]. */
async function state(conn, p) {
  const out = [];
  for (const { table, shape } of p) out.push({ table, ...await tableState(conn, table, shape) });
  return out;
}

/** CHECK (apply:false) or create + verify (apply:true). → { ok, line, created } */
async function run(conn, { apply = false, say = console.log, text } = {}) {
  let p;
  try { p = plan(text); } catch (err) {
    const line = `NO-GO — ${path.basename(MIGRATION)}: ${err.message}. Nothing was changed.`;
    say(line);
    return { ok: false, line, created: [] };
  }
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query(SQL.who);
  say(`\n=== MCP OAuth P1a-1 — the six mcp_* tables — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  let st = await state(conn, p);
  for (const s of st) say(`${s.table}: ${s.exists ? (s.problems.length ? 'present, NOT as expected' : 'present, as expected') : 'absent — to do: create'}`);
  const bad = st.flatMap((s) => s.problems);
  // the tables carry no collation clause, so a missing one would be born on the database's default
  if (st.some((s) => !s.exists) && who.dbColl !== GC) {
    bad.push(`this database's default collation is ${who.dbColl}, not ${GC} — the tables would inherit it and could never be joined to the core tables`);
  }
  if (bad.length) {
    bad.forEach((x) => say(`  ✗ ${x}`));
    const line = 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.';
    say(line);
    return { ok: false, line, created: [] };
  }
  const missing = st.filter((s) => !s.exists).map((s) => s.table);

  if (!apply) {
    const line = missing.length
      ? `CHECK OK — GO. ${missing.length} of ${TABLES.length} to create. Next: ${SELF} --apply`
      : `CHECK OK — all ${TABLES.length} tables are in place as expected. GO (nothing to apply).`;
    say(line);
    return { ok: true, line, created: [] };
  }

  const created = [];
  for (const { table, sql } of p) {
    if (!missing.includes(table)) continue;
    try {
      await conn.query(sql);
    } catch (err) {
      const line = `NO-GO — CREATE TABLE ${table} failed: ${err.code || ''} ${err.message}. ` +
        `Created so far: ${created.join(', ') || 'none'}. Re-run ${SELF} --apply (it resumes from here).`;
      say(line);
      return { ok: false, line, created };
    }
    created.push(table);
    say(`  ✓ created ${table}`);
  }

  st = await state(conn, p);
  const after = st.flatMap((s) => (s.exists ? s.problems : [`${s.table} is still absent`]));
  if (after.length) {
    after.forEach((x) => say(`  ✗ ${x}`));
    const line = 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.';
    say(line);
    return { ok: false, line, created };
  }
  say(`  ✓ verified: all ${TABLES.length} tables read back exactly as the migration file — columns, types, defaults, collations, comments, keys, foreign keys`);
  const line = `${created.length ? 'APPLIED' : 'ALREADY IN PLACE'} — the ${TABLES.length} mcp_* tables are verified. GO. ` +
    'Next: any commit regenerates ref/database.sql (pre-commit hook).';
  say(line);
  return { ok: true, line, created };
}

module.exports = { run, state, tableState, plan, statements, shapeOf, normType, MIGRATION, TABLES, SQL };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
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
