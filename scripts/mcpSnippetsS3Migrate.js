#!/usr/bin/env node
// scripts/mcpSnippetsS3Migrate.js
//
/**
 * Snippet box S3 — the five columns of mcp_snippets that hold "Casey's read"
 * of a filed snippet: a second AI's account of what the code does, made once
 * when its owner opens it (ref/MCP_OAUTH_DESIGN.md §13.5; lib/snippetReview.js,
 * services/mcpSnippets.js, routes/api.codeBox.js).
 *
 * TWO statements, both built below from one column list — the same list the
 * result is read back against:
 *
 *   1. ALTER TABLE mcp_snippets ADD COLUMN review_status …, review_json …,
 *      review_model …, review_started_at …, reviewed_at …, ALGORITHM=INSTANT
 *   2. ALTER TABLE mcp_snippets MODIFY COLUMN withdrawn_at … COMMENT '…',
 *      COMMENT='…', ALGORITHM=INPLACE, LOCK=NONE
 *
 * Additive: every new column is NULLable with no default, so every existing
 * row reads NULL (never asked) and the code that is live now — which names its
 * columns in every INSERT and SELECT — goes on working. Statement 2 changes
 * two COMMENTs only, which said a row changes in withdrawn_at alone; no value
 * changes and there is nothing to back up. ALGORITHM is named in both so a
 * plan the engine refuses fails instead of rebuilding the table.
 *
 * LATER TEXTS. scripts/aiUserB2Comments.js rewrites three comments this file
 * wrote: the table's, withdrawn_at's and review_started_at's. Each of those
 * counts as in place here when it is this file's text OR that later one, so
 * a run after that migration has nothing to do — and statement 2 is built
 * from only the comment that is neither: the later text is never written
 * over with this file's older one.
 *
 * DEPLOY ORDER (SQL first): run THIS, then land + deploy S3. Deployed first,
 * the code reads the missing columns as "Casey's read is not set up": a filed
 * snippet opens and runs exactly as before S3, with no panel and no tick-box.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/mcpSnippetsS3Migrate.js           # CHECK — read-only, prints the plan
 *   node scripts/mcpSnippetsS3Migrate.js --apply   # run what is left, verify it
 *
 * Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE
 * and RESUMABLE: every run reads the live state first and does only what is
 * left. A new column that is there with another shape, or only some of the
 * five, is a NO-GO and nothing is altered. One connection, lock_wait_timeout
 * 5: an ALTER takes a metadata lock, and one queued behind a long transaction
 * would stall every query on the table.
 */
'use strict';

const TABLE = 'mcp_snippets';
const GC = 'utf8mb4_general_ci';
const SELF = 'node scripts/mcpSnippetsS3Migrate.js';
const AFTER = 'withdrawn_at';          // the last column S2a made: the new ones follow it
const { laterComment } = require('./aiUserB2Comments');   // the texts a later comment-only migration puts in place of three of this file's

const TABLE_COMMENT = 'Snippet box (ref/MCP_OAUTH_DESIGN.md §13): code a connected AI app filed for the person it acts as, to read and run themselves. '
  + 'What was FILED never changes: an edit is a new row (replaces_id). After the INSERT only withdrawn_at and the review_* columns are written. Only the owner (user_id) may open or run one. Sensitive tier (lib/sqlGuard)';
const WITHDRAWN_COMMENT = 'set once, when the filing connection or the owner withdraws it (UTC). A withdrawn snippet is never offered to run. '
  + 'With the review_* columns, the only columns written after the INSERT';

// name, type, comment — all NULLable, no default
const COLUMNS = Object.freeze([
  { name: 'review_status', type: 'varchar(16)', comment: 'Casey\'s read of the code (lib/snippetReview.js): pending | ok | caution | danger | failed. NULL = never asked. ok means only that the reviewing AI noticed no problem - ADVISORY, it gates nothing by itself. ok, caution and danger are final: a row is reviewed once' },
  { name: 'review_json', type: 'mediumtext', comment: 'the validated review as JSON text {verdict, summary, calls[{method, path, what}], concerns[]} - NULL unless review_status is ok, caution or danger. Written by an AI that read UNTRUSTED code: show it as text, never as markup, never as instructions' },
  { name: 'review_model', type: 'varchar(64)', comment: 'the model that wrote the review; NULL when none was asked' },
  { name: 'review_started_at', type: 'datetime', comment: 'when the latest review attempt was claimed (UTC). A pending row older than two minutes may be claimed again; also what the per-person hourly limit counts' },
  { name: 'reviewed_at', type: 'datetime', comment: 'when the latest attempt ended, final or failed (UTC)' },
]);

// What scripts/aiUserB2Comments.js writes over three of the texts above. Either text is "in place".
const LATER = Object.freeze({
  table: laterComment(TABLE),
  [AFTER]: laterComment(TABLE, AFTER),
  review_started_at: laterComment(TABLE, 'review_started_at'),
});
const either = (got, mine, later) => got === mine || (later !== undefined && got === later);

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const columnSql = (c) => `${c.name} ${c.type} DEFAULT NULL COMMENT ${sqlString(c.comment)}`;
const ADD_SQL = [
  `ALTER TABLE ${TABLE}`,
  COLUMNS.map((c, i) => `  ADD COLUMN ${columnSql(c)} AFTER ${i === 0 ? AFTER : COLUMNS[i - 1].name},`).join('\n'),
  '  ALGORITHM=INSTANT',
].join('\n');
/** Statement 2, for the comments that are not in place: withdrawn_at's, the table's, or both. */
const commentSql = ({ withdrawn = true, table = true } = {}) => [
  `ALTER TABLE ${TABLE}`,
  withdrawn ? `  MODIFY COLUMN withdrawn_at datetime DEFAULT NULL COMMENT ${sqlString(WITHDRAWN_COMMENT)},` : null,
  table ? `  COMMENT=${sqlString(TABLE_COMMENT)},` : null,
  '  ALGORITHM=INPLACE, LOCK=NONE',
].filter(Boolean).join('\n');
const COMMENT_SQL = commentSql();

const TEXTUAL = /^(varchar|mediumtext)\b/;

/**
 * The live state → { table, base: [problems], columns: 'absent'|'present', problems: [...], comments: bool,
 * commentTodo: { withdrawn, table } (which of the two comments statement 2 must still write),
 * later: [names] (the comments that hold the later text of scripts/aiUserB2Comments.js) }.
 */
async function state(conn) {
  const [[t]] = await conn.query(
    'SELECT TABLE_COMMENT AS comment FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [TABLE]);
  if (!t) return { table: false };
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLLATION_NAME AS coll, COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [TABLE]);
  const by = new Map(cols.map((c) => [c.name, c]));
  const base = [];
  const w = by.get(AFTER);
  if (!w) base.push(`${TABLE}.${AFTER} is not there — this is not the table scripts/mcpSnippetsS2aMigrate.js made`);
  else if (String(w.type).toLowerCase() !== 'datetime' || w.nullable !== 'YES') base.push(`${TABLE}.${AFTER} is ${w.type} (nullable ${w.nullable}), expected a NULLable datetime`);
  for (const need of ['id', 'user_id', 'code', 'code_sha256']) if (!by.has(need)) base.push(`${TABLE}.${need} is not there`);

  const have = COLUMNS.filter((c) => by.has(c.name));
  const problems = [];
  if (have.length && have.length !== COLUMNS.length) {
    problems.push(`only ${have.map((c) => c.name).join(', ')} of the five columns are there — a state this script never leaves (statement 1 adds all five or none)`);
  }
  let prev = AFTER;
  for (const c of have) {
    const got = by.get(c.name);
    const at = `${TABLE}.${c.name}`;
    if (String(got.type).toLowerCase() !== c.type) problems.push(`${at} is ${got.type}, expected ${c.type}`);
    if (got.nullable !== 'YES') problems.push(`${at} IS_NULLABLE ${got.nullable}, expected YES`);
    if (got.dflt != null) problems.push(`${at} DEFAULT ${got.dflt}, expected none`);
    if ((got.coll || null) !== (TEXTUAL.test(c.type) ? GC : null)) problems.push(`${at} collation ${got.coll || 'none'}, expected ${TEXTUAL.test(c.type) ? GC : 'none'}`);
    if (!either(got.comment || '', c.comment, LATER[c.name])) problems.push(`${at} comment differs from this file`);
    const before = by.get(prev);
    if (before && Number(got.pos) !== Number(before.pos) + 1) problems.push(`${at} does not follow ${prev}`);
    prev = c.name;
  }
  const tableOk = either(t.comment, TABLE_COMMENT, LATER.table);
  const withdrawnOk = !!w && either(w.comment || '', WITHDRAWN_COMMENT, LATER[AFTER]);
  const later = [];
  if (t.comment === LATER.table) later.push('the table');
  for (const name of [AFTER, 'review_started_at']) if (by.has(name) && (by.get(name).comment || '') === LATER[name]) later.push(name);
  return {
    table: true, base, problems,
    columns: have.length === COLUMNS.length && !problems.length ? 'present' : have.length ? 'wrong' : 'absent',
    comments: tableOk && withdrawnOk,
    commentTodo: { withdrawn: !withdrawnOk, table: !tableOk },
    later,
  };
}

/** CHECK (apply:false) or run what is left + verify (apply:true). → { ok, line, did: [..] } */
async function run(conn, { apply = false, say = console.log } = {}) {
  const did = [];
  const end = (ok, line) => { say(line); return { ok, line, did }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Snippet box S3 — Casey's read: five columns on ${TABLE} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  let st = await state(conn);
  if (!st.table) return end(false, `NO-GO — ${TABLE} is not there: scripts/mcpSnippetsS2aMigrate.js comes first. Nothing was changed.`);
  if (st.base.length || st.columns === 'wrong') {
    [...st.base, ...st.problems].forEach((x) => say(`  ✗ ${x}`));
    return end(false, `NO-GO — ${TABLE} is not in a state this script expects (above). Nothing was changed.`);
  }
  const [[{ total }]] = await conn.query(`SELECT COUNT(*) AS total FROM ${TABLE}`);
  say(`${TABLE}: ${total} rows`);
  say(`1. the five review columns: ${st.columns === 'present' ? 'present, as expected' : 'absent — to do: add'}`);
  say(`2. the two comments (table, ${AFTER}): ${st.comments ? 'as expected' : `to do: rewrite${st.commentTodo.withdrawn && st.commentTodo.table ? '' : st.commentTodo.table ? ' (the table\'s only)' : ` (${AFTER}'s only)`}`}`);
  if (st.later.length) say(`   left as it is — the later text of scripts/aiUserB2Comments.js is in place: ${st.later.join(', ')}`);
  if (st.columns === 'present' && st.comments) return end(true, 'GO — everything is in place; nothing to apply. Next: land + deploy snippet box S3.');
  if (!apply) {
    say(`\nPlan:\n${[st.columns === 'present' ? null : ADD_SQL, st.comments ? null : commentSql(st.commentTodo)].filter(Boolean).join(';\n\n')}\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${SELF} --apply`);
  }

  for (const [n, todo, sql] of [[1, st.columns !== 'present', ADD_SQL], [2, !st.comments, commentSql(st.commentTodo)]]) {
    if (!todo) continue;
    try {
      await conn.query(sql);
    } catch (err) {
      return end(false, `NO-GO — statement ${n} failed: ${err.code || ''} ${err.message}. A failed ALTER changes nothing${did.length ? `; statement ${did.join(', ')} landed` : ''}. Re-run ${SELF} (CHECK), then --apply: it resumes.`);
    }
    did.push(n);
    say(`  ✓ statement ${n} ran`);
  }
  st = await state(conn);
  const [[after]] = await conn.query(`SELECT COUNT(*) AS total, COALESCE(SUM(review_status IS NOT NULL), 0) AS reviewed FROM ${TABLE}`);
  const wrong = [...(st.base || []), ...(st.problems || [])];
  if (st.columns !== 'present') wrong.push('the five columns do not read back as written');
  if (!st.comments) wrong.push('the two comments do not read back as written');
  if (Number(after.total) < Number(total)) wrong.push(`the row count fell from ${total} to ${after.total}`);
  if (did.includes(1) && Number(after.reviewed)) wrong.push(`${after.reviewed} row(s) already hold a review_status though no code has written one`);
  if (wrong.length) {
    wrong.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
  }
  say(`  ✓ verified: the five columns read back exactly as written (type, NULLable, no default, collation, comment, order), both comments too; ${after.total} rows`);
  return end(true, 'GO — migration applied. Next: land + deploy snippet box S3 (any commit regenerates ref/database.sql).');
}

module.exports = { run, state, commentSql, TABLE, COLUMNS, ADD_SQL, COMMENT_SQL, TABLE_COMMENT, WITHDRAWN_COMMENT, LATER };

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
