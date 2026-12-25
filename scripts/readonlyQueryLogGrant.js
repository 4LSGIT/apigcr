#!/usr/bin/env node
// scripts/readonlyQueryLogGrant.js
//
/**
 * MCP OAuth P1c-2 — readonly_query_log can record a CONNECTION (a grant) where
 * it recorded only a session key (ref/MCP_OAUTH_DESIGN.md §8, §12 P1c-2).
 * Additive; no row is rewritten by a statement of ours:
 *
 *   1. api_key_id becomes NULLABLE (it was NOT NULL), with a COMMENT. Its
 *      foreign key to readonly_api_keys (fk_rqlog_key, ON DELETE CASCADE)
 *      stays: it is read before and after, and a table without it — or with
 *      it pointing elsewhere — is a shape this script stops on.
 *   2. grant_id int NULL, after it — mcp_grants.id, whose type it copies. No
 *      foreign key: a log, as mcp_call_log.grant_id.
 *   3. KEY idx_grant_time (grant_id, created_at), the twin of idx_key_time.
 *   4. The COMMENT on sensitive_key, which said "the session key".
 *
 * EXACTLY ONE OF api_key_id / grant_id IS SET ON A ROW. That is kept by the
 * code — services/devTools/queryLog.js is the only writer of this table
 * (tests/devToolsQueryLog.test.js sweeps for another) and refuses any other
 * shape — NOT by a CHECK constraint: on MySQL 8.4 adding an enforced CHECK
 * takes ALGORITHM=COPY, which blocks every write to the table for the length
 * of a full copy, and every session-key request writes a row here.
 *
 * WHEN. Before the backend that lets a connection use the developer tools
 * (the slice after P1c-2). Any time before that is safe, in either order with
 * the P1c-2 backend: a session key's INSERT names its columns and never names
 * grant_id, before and after.
 *
 * HOW. One statement, ALGORITHM=INPLACE, LOCK=NONE: the table is rebuilt in
 * place (a NULL-ability change is not INSTANT) while reads and writes go on.
 * One connection; lock_wait_timeout 5 first — the statement needs the table's
 * metadata lock for a moment at its start and its end, and queued behind a
 * long transaction it would stall every query on the table (the default wait
 * is a year). A refused lock is a NO-GO with nothing changed: run it again.
 *
 * USAGE (from a checkout whose .env reaches production):
 *
 *   node scripts/readonlyQueryLogGrant.js           # CHECK — read-only, prints the plan
 *   node scripts/readonlyQueryLogGrant.js --apply   # run it (resumable)
 *
 * Ends on ONE GO / NO-GO line that names the next command. --apply asserts
 * the live shape first (any other shape stops it, nothing written), does only
 * what is left, reads the end state back, and proves it with three INSERTs in
 * a transaction it rolls back: a connection's row, and a session key's row in
 * both column lists the deployed routes use. It prints counts and column
 * definitions, never a row.
 *
 * A statement that outlasts its time limit HERE (30 s for a read, 15 min for
 * the ALTER) ends the run at once: the connection is closed without waiting
 * for the server, which may still be finishing the statement — the NO-GO line
 * says so, and CHECK shows what the table then is.
 * The applied SQL is recorded in ref/migrations/2026-12-25_readonly_query_log_grant.sql.
 */
'use strict';

const path = require('path');

const TABLE = 'readonly_query_log';
const INDEX = 'idx_grant_time';
const FK = 'fk_rqlog_key';
const FK_IS = { col: 'api_key_id', ref_table: 'readonly_api_keys', ref_col: 'id', on_delete: 'CASCADE' };
const CMD = 'node scripts/readonlyQueryLogGrant.js';
const READ_MS = 30_000;
const ALTER_MS = 15 * 60_000;      // a rebuild of a log table; the server goes on if this client gives up

const COMMENTS = {
  api_key_id: 'readonly_api_keys.id: the session key that made the call. NULL when a connection made it (grant_id). The code writes exactly one of the two (services/devTools/queryLog.js); no CHECK constraint',
  grant_id: 'mcp_grants.id: the AI connection that made the call (MCP OAuth). NULL for a session key (api_key_id). No foreign key: a log, as mcp_call_log.grant_id',
  sensitive_key: '1 = the caller could read the sensitive tables: a session key holding sql.ro.sensitive (access SEC-3), or a connection allowed them',
};
const FIRST_SENSITIVE_COMMENT = '1 = the session key held sql.ro.sensitive (access SEC-3)';
const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;

// Each definition is restated exactly, so nothing but what is named changes.
const CLAUSES = {
  nullable: `MODIFY COLUMN api_key_id int NULL COMMENT ${sqlString(COMMENTS.api_key_id)}`,
  column: `ADD COLUMN grant_id int NULL COMMENT ${sqlString(COMMENTS.grant_id)} AFTER api_key_id`,
  index: `ADD KEY ${INDEX} (grant_id, created_at)`,
  comment: `MODIFY COLUMN sensitive_key tinyint(1) NOT NULL DEFAULT '0' COMMENT ${sqlString(COMMENTS.sensitive_key)}`,
};
const ORDER = ['nullable', 'column', 'index', 'comment'];
const alterSql = (parts) => `ALTER TABLE ${TABLE}\n  ${parts.map((p) => CLAUSES[p]).join(',\n  ')},\n  ALGORITHM=INPLACE, LOCK=NONE`;

// The three INSERT shapes proven on the end state (the two a session key's routes send today, and a connection's).
const KEY_COLUMNS = 'api_key_id, ip, user_agent, sql_text, params_json, row_count, duration_ms, status, sensitive_key, error_text';
const KEY_COLUMNS_SCRATCH = 'api_key_id, ip, user_agent, sql_text, params_json, row_count, duration_ms, status, error_text';
const GRANT_COLUMNS = 'grant_id, ip, user_agent, sql_text, params_json, row_count, duration_ms, status, sensitive_key, error_text';
const marks = (cols) => cols.split(',').map(() => '?').join(', ');
const SMOKE_TEXT = 'readonlyQueryLogGrant smoke (rolled back)';

function stopWith(message, next) { const e = new Error(message); e.next = next; return e; }

/**
 * One statement under a time limit. Past it, the connection is DESTROYED —
 * not ended: end() waits for the server to answer the statement still running
 * on it, and the run would sit there after its NO-GO — and the error says
 * what is and is not known (`timedOut`).
 */
async function q(conn, sql, params = [], timeout = READ_MS) {
  try {
    const [rows] = await conn.query({ sql, timeout }, params);
    return rows;
  } catch (err) {
    if (err && err.code === 'PROTOCOL_SEQUENCE_TIMEOUT') {
      try { conn.destroy(); } catch (_) { /* already gone */ }
      const e = stopWith(`a statement got no answer within ${Math.round(timeout / 1000)} s and the connection was closed: ${sql.replace(/\s+/g, ' ').trim().slice(0, 60)}`,
        `the server may still be finishing that statement. Next: ${CMD} (CHECK reads the live state)`);
      e.timedOut = true;
      throw e;
    }
    throw err;
  }
}

/** The live shape: the three columns, the index's columns in order, the approximate size, mcp_grants.id's type. Definitions and counts only. */
async function readState(conn) {
  const cols = await q(conn,
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN ('id', 'api_key_id', 'grant_id', 'sensitive_key')`, [TABLE]);
  const by = Object.fromEntries(cols.map((c) => [c.name, c]));
  const idx = await q(conn,
    `SELECT COLUMN_NAME AS name FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? ORDER BY SEQ_IN_INDEX`, [TABLE, INDEX]);
  const [size] = await q(conn,
    `SELECT TABLE_ROWS AS approx_rows, ROUND((DATA_LENGTH + INDEX_LENGTH) / 1048576) AS mb
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [TABLE]);
  const [grants] = await q(conn,
    `SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_grants' AND COLUMN_NAME = 'id'`);
  const fk = await q(conn,
    `SELECT kcu.COLUMN_NAME AS col, kcu.REFERENCED_TABLE_NAME AS ref_table, kcu.REFERENCED_COLUMN_NAME AS ref_col, rc.DELETE_RULE AS on_delete
       FROM information_schema.REFERENTIAL_CONSTRAINTS rc
       JOIN information_schema.KEY_COLUMN_USAGE kcu
         ON kcu.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA AND kcu.CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND kcu.TABLE_NAME = rc.TABLE_NAME
      WHERE rc.CONSTRAINT_SCHEMA = DATABASE() AND rc.TABLE_NAME = ? AND rc.CONSTRAINT_NAME = ?`, [TABLE, FK]);
  return { cols: by, index: idx.map((r) => r.name), size: size || null, grantsIdType: grants ? grants.type : null, fk };
}

/**
 * What is left to do, or why the table is not the expected one.
 * → { pending: [clause names in ORDER], problems: [sentence…] } — any problem stops the run before a write.
 */
function plan(s) {
  const problems = [];
  const pending = [];
  if (!s.size) return { pending, problems: [`${TABLE} is not there — this is not the expected database`] };
  if (s.grantsIdType !== 'int') problems.push(`mcp_grants.id is ${s.grantsIdType === null ? 'not there' : s.grantsIdType}, not int — grant_id copies its type`);

  const k = s.cols.api_key_id;
  if (!k) problems.push('api_key_id is not there');
  else if (k.type !== 'int' || k.dflt !== null) problems.push(`api_key_id has another shape (${k.type}, default ${k.dflt})`);
  else if (k.nullable === 'NO' && k.comment === '') pending.push('nullable');
  else if (!(k.nullable === 'YES' && k.comment === COMMENTS.api_key_id)) problems.push(`api_key_id is neither the old nor the new definition (nullable ${k.nullable}, comment ${k.comment === COMMENTS.api_key_id ? 'ok' : 'differs'})`);

  // the foreign key the header says stays: there, on this column, to that table, cascading — before and after
  const fk = Array.isArray(s.fk) ? s.fk : [];
  if (fk.length === 0) problems.push(`${FK} is not there (api_key_id's foreign key to readonly_api_keys)`);
  else if (fk.length !== 1 || Object.keys(FK_IS).some((x) => fk[0][x] !== FK_IS[x])) problems.push(`${FK} is not api_key_id → readonly_api_keys.id ON DELETE CASCADE (${fk.map((r) => `${r.col} → ${r.ref_table}.${r.ref_col} ON DELETE ${r.on_delete}`).join('; ')})`);

  const g = s.cols.grant_id;
  if (!g) pending.push('column');
  else if (g.type !== 'int' || g.nullable !== 'YES' || g.dflt !== null || g.comment !== COMMENTS.grant_id) problems.push(`grant_id is there with another shape (${g.type}, nullable ${g.nullable}, default ${g.dflt}, comment ${g.comment === COMMENTS.grant_id ? 'ok' : 'differs'})`);
  else if (k && Number(g.pos) !== Number(k.pos) + 1) problems.push('grant_id is there but not after api_key_id');

  if (s.index.length === 0) pending.push('index');
  else if (s.index.join(',') !== 'grant_id,created_at') problems.push(`${INDEX} is there over other columns (${s.index.join(', ')})`);

  const v = s.cols.sensitive_key;
  if (!v) problems.push('sensitive_key is not there (access SEC-3 has not run)');
  else if (v.type !== 'tinyint(1)' || v.nullable !== 'NO' || v.dflt !== '0') problems.push(`sensitive_key has another shape (${v.type}, nullable ${v.nullable}, default ${v.dflt})`);
  else if (v.comment === FIRST_SENSITIVE_COMMENT) pending.push('comment');
  else if (v.comment !== COMMENTS.sensitive_key) problems.push('sensitive_key carries a comment that is neither the old nor the new one');

  return { pending: ORDER.filter((p) => pending.includes(p)), problems };
}

/**
 * Three INSERTs on the end state, in a transaction that is always rolled back.
 * → the sentences of what went wrong (none when all is well). Reads back shapes, never content.
 */
async function smoke(conn) {
  const out = [];
  let closed = false;
  await conn.beginTransaction();
  try {
    const rest = ['192.0.2.1', 'readonlyQueryLogGrant', SMOKE_TEXT, null, null, null, 'smoke'];
    const g = await q(conn, `INSERT INTO ${TABLE} (${GRANT_COLUMNS}) VALUES (${marks(GRANT_COLUMNS)})`, [0, ...rest, 1, null]);
    const [gr] = await q(conn, `SELECT api_key_id IS NULL AS no_key, grant_id FROM ${TABLE} WHERE id = ?`, [g.insertId]);
    if (!gr || Number(gr.no_key) !== 1 || Number(gr.grant_id) !== 0) out.push('a connection\'s row did not read back with grant_id set and api_key_id NULL');
    const [key] = await q(conn, 'SELECT id FROM readonly_api_keys ORDER BY id DESC LIMIT 1');
    if (!key) out.push('no readonly_api_keys row to prove a session key\'s INSERT with (the table is empty)');
    else {
      const a = await q(conn, `INSERT INTO ${TABLE} (${KEY_COLUMNS}) VALUES (${marks(KEY_COLUMNS)})`, [key.id, ...rest, 0, null]);
      const b = await q(conn, `INSERT INTO ${TABLE} (${KEY_COLUMNS_SCRATCH}) VALUES (${marks(KEY_COLUMNS_SCRATCH)})`, [key.id, ...rest, null]);
      const rows = await q(conn, `SELECT api_key_id = ? AS same_key, grant_id IS NULL AS no_grant FROM ${TABLE} WHERE id IN (?, ?)`, [key.id, a.insertId, b.insertId]);
      if (rows.length !== 2 || rows.some((r) => Number(r.same_key) !== 1 || Number(r.no_grant) !== 1)) out.push('a session key\'s row did not read back with api_key_id set and grant_id NULL');
    }
  } catch (err) {
    if (err.timedOut) {
      // q() closed the connection, and a closed connection's transaction is rolled back by the server: no ROLLBACK can be sent, none is needed
      closed = true;
      throw stopWith(`the schema change is in place, but the proof did not finish: ${err.message}`,
        `the proof's rows are rolled back with the closed connection (the server may still be finishing the statement first). Next: ${CMD} --apply (it alters nothing and proves again)`);
    }
    out.push(`an INSERT was refused: ${err.code || err.message}`);
  } finally {
    if (!closed) await conn.rollback();
  }
  const [left] = await q(conn, `SELECT COUNT(*) AS n FROM ${TABLE} WHERE sql_text = ? AND status = 'smoke'`, [SMOKE_TEXT]);
  if (Number(left.n) !== 0) out.push(`${left.n} smoke row(s) were NOT rolled back`);
  return out;
}

async function run(conn, { apply = false, log = console.log } = {}) {
  await q(conn, 'SET SESSION lock_wait_timeout = 5');
  await q(conn, 'SET SESSION innodb_lock_wait_timeout = 5');

  const before = await readState(conn);
  const p = plan(before);
  if (p.problems.length) {
    throw stopWith(`${TABLE} is not in a shape this script knows:\n  - ${p.problems.join('\n  - ')}`,
      `nothing was written. Next: read the table's definition (SHOW CREATE TABLE ${TABLE}) against ref/migrations/2026-12-25_readonly_query_log_grant.sql, then ${CMD}`);
  }
  log(`${TABLE}: about ${before.size.approx_rows} rows, ${before.size.mb} MB`);
  for (const name of ORDER) log(`  ${p.pending.includes(name) ? 'to do' : 'done '}  ${CLAUSES[name].split(' COMMENT ')[0]}`);

  if (!apply) {
    log(p.pending.length
      ? `\nGO — CHECK passed, nothing written. ${p.pending.length} of ${ORDER.length} steps left, as one in-place ALTER. Next: ${CMD} --apply`
      : `\nGO — nothing left to do (the end state is in place; --apply would only re-prove it). Nothing else to run.`);
    return { ok: true, pending: p.pending };
  }

  if (p.pending.length) {
    const [n0] = await q(conn, `SELECT COUNT(*) AS n FROM ${TABLE}`);
    try {
      await q(conn, alterSql(p.pending), [], ALTER_MS);
    } catch (err) {
      if (err.timedOut) throw stopWith(`the ALTER got no answer within ${ALTER_MS / 60000} min and the connection was closed`, `the server may still be finishing the ALTER, and whether it applied is not known from here. Next: ${CMD} (CHECK reads the live state; run it again in a few minutes if it still shows steps left)`);
      if (err.code === 'ER_LOCK_WAIT_TIMEOUT') throw stopWith('the table was busy: the ALTER could not get its lock within 5 s', `nothing was changed. Next: ${CMD} --apply`);
      throw stopWith(`the ALTER did not finish: ${err.code || err.message}`, `whether it applied is not known from here. Next: ${CMD} (CHECK reads the live state)`);
    }
    log(`  ✓ ALTER applied (${p.pending.join(', ')})`);
    const [n1] = await q(conn, `SELECT COUNT(*) AS n FROM ${TABLE}`);
    log(`    rows ${n0.n} → ${n1.n} (session keys go on writing while it runs)`);
    if (Number(n1.n) < Number(n0.n)) throw stopWith(`the table holds FEWER rows than before the ALTER (${n0.n} → ${n1.n})`, `the ALTER itself removes none: find what deleted them before anything else. Next: ${CMD}`);
  }

  const after = plan(await readState(conn));
  if (after.problems.length || after.pending.length) {
    throw stopWith(`the end state does not read back: ${[...after.problems, ...after.pending.map((x) => `${x} still to do`)].join('; ')}`, `Next: ${CMD}`);
  }
  const bad = await smoke(conn);
  if (bad.length) throw stopWith(`the columns are in place but the proof failed: ${bad.join('; ')}`, `the schema change stands and is additive. Next: paste this to Claude, then ${CMD} --apply`);
  log('  ✓ proven in a rolled-back transaction: a connection\'s row, and a session key\'s row in both column lists');

  log(`\nGO — ${TABLE} records a session key or a connection. Nothing else to run.`);
  return { ok: true, pending: [] };
}

module.exports = { run, plan, readState, smoke, alterSql, q, TABLE, INDEX, FK, COMMENTS, FIRST_SENSITIVE_COMMENT, CLAUSES, ORDER, KEY_COLUMNS, KEY_COLUMNS_SCRATCH, GRANT_COLUMNS, CMD };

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
      const raw = mysql.createConnection({
        host: process.env.host, user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
      });
      raw.on('error', () => {});
      conn = raw.promise();
      const r = await run(conn, { apply });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(err.next
        ? `\n${err.message}\n\nNO-GO — stopped: ${err.next}`
        : `\n${err.message}\n\nNO-GO — stopped. A ✓ above is what was applied; without one nothing was. Next: ${CMD} (CHECK reads the live state)`);
      process.exitCode = 1;
    } finally {
      // never wait on the server here: a connection q() destroyed has nothing to end, and a healthy one gets 5 s
      if (conn) await Promise.race([conn.end().catch(() => {}), new Promise((r) => { setTimeout(r, 5000).unref(); })]);
      process.exit();
    }
  })();
}
