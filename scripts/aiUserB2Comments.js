#!/usr/bin/env node
// scripts/aiUserB2Comments.js
//
/**
 * AI user B2 — seven schema COMMENTs brought in line with who a snippet opens
 * for (ref/MCP_OAUTH_DESIGN.md §14.11 and §14.12).
 *
 *   mcp_snippets.user_id               said "the staff member … Only this person may ever open or run"
 *   mcp_snippets (table)               said "Only the owner (user_id) may open or run one"
 *   mcp_snippet_openers (table)        said the code "the owner's AI connections filed" and no more
 *   mcp_grants.user_id                 said "the staff member this connection acts as"
 *   mcp_snippets.withdrawn_at          said "the filing connection or the owner withdraws it"
 *   mcp_snippets.review_started_at     said "the per-person hourly limit"
 *   mcp_snippet_openers.owner_user_id  said "the person whose AI connections filed the code"
 *
 * What the code does (services/mcpSnippets.js openOwnerOf, openFor, isOpener;
 * services/mcpOauthTokens.js): user_id on a grant or a snippet may be an AI
 * user (users.user_type = 2); such a grant carries approved_by, the superuser
 * who approved it; a snippet such a connection filed opens for that superuser
 * and the people on that superuser's own list, never for the AI user; and a
 * list's owner is always a person. A person's snippet is as it was. The one
 * who may discard an AI user's snippet is that superuser
 * (routes/api.codeBox.js ownSnippet), and Casey's hourly limit for such code
 * is counted per that superuser (reviewsLastHourForApprover).
 *
 * COMMENTS ONLY. Each statement is built below from one list, the list the
 * result is read back against (ref/migrations/2026-12-29_ai_user_b2_comments.sql
 * holds the same text; tests/aiUserB2Comments.test.js keeps the two together):
 *
 *   ALTER TABLE `t` MODIFY COLUMN `c` <the column, restated whole> COMMENT '…', ALGORITHM=INSTANT
 *   ALTER TABLE `t` COMMENT = '…', ALGORITHM=INPLACE, LOCK=NONE
 *
 * A MODIFY COLUMN restates the whole column, and whatever it leaves out is
 * dropped. So each restated definition (`tinyint NOT NULL`, `datetime DEFAULT
 * NULL`, `int NOT NULL`) is sent only to a column that IS that, read from
 * information_schema at this run: type, nullability, default, no extra, no
 * character set or collation, not generated, its place in a key. Any other
 * shape is a NO-GO and nothing is written. The algorithm is written out, not left to
 * the server: a column comment is a metadata-only change (INSTANT) and a
 * table comment is done in place without a copy (MySQL 8.4 refuses INSTANT
 * for it); a server that cannot do it that way REFUSES the statement instead
 * of quietly rebuilding a table every connection's call reads. INSTANT is a
 * second guard on the column: the engine refuses, as not instant, a MODIFY
 * that would change the column's type or make it nullable.
 *
 * After each statement the table is read again: its comment is the new one,
 * and everything else — the table's engine, collation and row format, every
 * column's definition and comment, the keys, the foreign keys, the triggers —
 * is exactly what it was before the statement. No row is read or written.
 * A read-back that fails is a NO-GO that names what was already sent.
 *
 * The two older scripts that hold the old texts of these tables,
 * scripts/mcpSnippetsS3Migrate.js and scripts/mcpSnippetOpenersS4Migrate.js,
 * take the new text from this file (laterComment) and count it as done: they
 * never write an old comment back over it.
 *
 * ORDER: any. Nothing reads a comment at run time, so this may run before or
 * after the code. It changes what ref/database.sql holds at the next commit.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/aiUserB2Comments.js                        # CHECK — read-only, prints the plan
 *   node scripts/aiUserB2Comments.js --apply                # write the comments that differ, verify
 *   node scripts/aiUserB2Comments.js --database <schema> [--apply]   # another tenant's schema
 *   node scripts/tenants.js migrate scripts/aiUserB2Comments.js [--apply]   # every tenant (ref/TENANCY_RUNBOOK.md)
 *   With admin_user and admin_password set in the environment the run connects as that account
 *   (root through the Auth Proxy: the .env account holds nothing on another tenant's schema).
 *
 * Both end with ONE line: GO or NO-GO. RE-RUNNABLE: every run reads the live
 * state first; a comment that is already the new one is left alone, so a run
 * that stopped half way resumes. A comment that is neither the old text nor
 * the new one is a NO-GO, never overwritten (someone else changed it: read it
 * first). Every target is judged before the first write. Through the runner
 * the next command named is the runner's, never a bare command that would
 * reach the environment-wired tenant when another was meant. One connection,
 * lock_wait_timeout 5: an ALTER queued behind a long transaction would stall
 * every query on the table for as long as it waited, and the global default
 * is a year. It asks information_schema about DATABASE() and qualifies no
 * table with a schema name. Proven on a real engine in
 * tests/aiUserB2Comments.mysql.test.js.
 */
'use strict';

const SELF = 'node scripts/aiUserB2Comments.js';
const RUNNER = 'node scripts/tenants.js migrate scripts/aiUserB2Comments.js';

// What a column must be, live, for its `ddl` to restate it whole.
const USER_ID = Object.freeze({ ddl: 'tinyint NOT NULL', type: 'tinyint', nullable: 'NO', dflt: null, extra: '', charset: null, collation: null, generated: '', key: 'MUL' });
const NULL_DATETIME = Object.freeze({ ddl: 'datetime DEFAULT NULL', type: 'datetime', nullable: 'YES', dflt: null, extra: '', charset: null, collation: null, generated: '', key: '' });
const OWNER_ID = Object.freeze({ ddl: 'int NOT NULL', type: 'int', nullable: 'NO', dflt: null, extra: '', charset: null, collation: null, generated: '', key: 'PRI' });

const TARGETS = Object.freeze([
  { table: 'mcp_snippets', column: 'user_id', shape: USER_ID,
    old: 'users.user — the OWNER: the staff member the filing connection acts as. Only this person may ever open or run the snippet',
    new: 'users.user — the user the row is stored under: the user the filing connection acts as, a person or an AI user (users.user_type = 2). A person is the OWNER of the snippet: it opens for that person and for the people that person named (mcp_snippet_openers). '
      + 'An AI user never opens one: for its snippet the code and the routes take as owner the superuser who approved the filing connection (approved_by of the mcp_grants row that grant_id names, read at every read and never copied here); it opens for that superuser and for the people on that superuser\'s own list. '
      + 'Where that grant is missing, is another user\'s or names no approver, an AI user\'s snippet opens for nobody (services/mcpSnippets.js openOwnerOf)' },
  { table: 'mcp_snippets', column: null,
    old: 'Snippet box (ref/MCP_OAUTH_DESIGN.md §13): code a connected AI app filed for the person it acts as, to read and run themselves. What was FILED never changes: an edit is a new row (replaces_id). '
      + 'After the INSERT only withdrawn_at and the review_* columns are written. Only the owner (user_id) may open or run one. Sensitive tier (lib/sqlGuard)',
    new: 'Snippet box (ref/MCP_OAUTH_DESIGN.md §13, §14.12): code a connected AI app filed, for people to read and run themselves under their own login. What was FILED never changes: an edit is a new row (replaces_id). '
      + 'After the INSERT only withdrawn_at and the review_* columns are written. A snippet filed by a person\'s connection opens for that person (user_id) and the people that person named (mcp_snippet_openers). '
      + 'One filed by a connection that acts as an AI user (user_id is that AI user, users.user_type = 2) opens for the superuser who approved the connection (mcp_grants.approved_by) and the people that superuser named, never for the AI user. Sensitive tier (lib/sqlGuard)' },
  { table: 'mcp_snippet_openers', column: null,
    old: 'Snippet box S4 (ref/MCP_OAUTH_DESIGN.md §13.6): one row per person an owner has named. A named person may open, read and run, as themselves, the code that the owner\'s AI connections filed (mcp_snippets.user_id = owner_user_id). '
      + 'A row counts only while the named person is active staff. Written by services/mcpSnippets.js setOpeners only, the owner\'s whole list at a time. Sensitive tier (lib/sqlGuard)',
    new: 'Snippet box S4 (ref/MCP_OAUTH_DESIGN.md §13.6, §14.12): one row per person an owner has named. The owner is always a person: rows held under an AI user\'s id name nobody. '
      + 'A named person may open, read and run, as themselves, the code that the owner\'s AI connections filed (mcp_snippets.user_id = owner_user_id), '
      + 'and the code filed by a connection the owner approved for an AI user (mcp_snippets.user_id is that AI user; mcp_grants.approved_by of the filing grant = owner_user_id). '
      + 'A row counts only while the named person is active staff. Written by services/mcpSnippets.js setOpeners only, the owner\'s whole list at a time. Sensitive tier (lib/sqlGuard)' },
  { table: 'mcp_grants', column: 'user_id', shape: USER_ID,
    old: 'users.user — the staff member this connection acts as. Every call re-reads that users row: a disabled user\'s grant is dead at once',
    new: 'users.user — who this connection acts as: the staff member who approved it (approved_by is NULL), or an AI user (users.user_type = 2) for whom a superuser approved it (approved_by is that superuser). '
      + 'Every call re-reads that users row: a disabled user\'s grant is dead at once' },
  { table: 'mcp_snippets', column: 'withdrawn_at', shape: NULL_DATETIME,
    old: 'set once, when the filing connection or the owner withdraws it (UTC). A withdrawn snippet is never offered to run. With the review_* columns, the only columns written after the INSERT',
    new: 'set once, when the filing connection withdraws it or the person it opens for discards it (UTC): the owner of a person\'s snippet, or for an AI user\'s snippet the superuser who approved its connection; never a person named on a list. '
      + 'A withdrawn snippet is never offered to run. With the review_* columns, the only columns written after the INSERT' },
  { table: 'mcp_snippets', column: 'review_started_at', shape: NULL_DATETIME,
    old: 'when the latest review attempt was claimed (UTC). A pending row older than two minutes may be claimed again; also what the per-person hourly limit counts',
    new: 'when the latest review attempt was claimed (UTC). A pending row older than two minutes may be claimed again; also what the hourly limit counts: per person (user_id) for a person\'s snippets, '
      + 'and for code an AI user\'s connection filed per the superuser who approved that connection (mcp_grants.approved_by), apart from that superuser\'s own snippets' },
  { table: 'mcp_snippet_openers', column: 'owner_user_id', shape: OWNER_ID,
    old: 'users.user — the person whose AI connections filed the code, and who named opener_user_id. No foreign key',
    new: 'users.user — the person who named opener_user_id: the person whose AI connections filed the code, or who approved the connection of an AI user that filed it. Always a person, never an AI user. No foreign key' },
]);
const TABLES = Object.freeze([...new Set(TARGETS.map((t) => t.table))]);

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const label = (t) => (t.column ? `${t.table}.${t.column}` : `${t.table} (table)`);
const alterSql = (t) => (t.column
  ? `ALTER TABLE \`${t.table}\` MODIFY COLUMN \`${t.column}\` ${t.shape.ddl} COMMENT ${sqlString(t.new)}, ALGORITHM=INSTANT`
  : `ALTER TABLE \`${t.table}\` COMMENT = ${sqlString(t.new)}, ALGORITHM=INPLACE, LOCK=NONE`);
const ALTERS = Object.freeze(TARGETS.map(alterSql));

/** The new text of one comment (column null = the table's), for the older scripts that hold its old text. Throws on a target this file does not have. */
function laterComment(table, column = null) {
  const t = TARGETS.find((x) => x.table === table && x.column === column);
  if (!t) throw new Error(`scripts/aiUserB2Comments.js has no comment for ${column ? `${table}.${column}` : `the table ${table}`}`);
  return t.new;
}

/** One table, live → null when it is not there, else everything this script reads of it. */
async function tableState(conn, table) {
  const [tables] = await conn.query(
    `SELECT ENGINE AS engine, TABLE_COLLATION AS collation, ROW_FORMAT AS rowFormat, CREATE_OPTIONS AS options, TABLE_COMMENT AS comment
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`, [table]);
  if (!tables.length) return null;
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS name, ORDINAL_POSITION AS pos, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, GENERATION_EXPRESSION AS \`generated\`, COLUMN_KEY AS \`key\`, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [table]);
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col, SUB_PART AS part, INDEX_TYPE AS type
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [table]);
  const [fks] = await conn.query(
    `SELECT CONSTRAINT_NAME AS name, ORDINAL_POSITION AS seq, COLUMN_NAME AS col, REFERENCED_TABLE_NAME AS refTable, REFERENCED_COLUMN_NAME AS refCol
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`, [table]);
  const [trg] = await conn.query(
    `SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event
       FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = ? ORDER BY TRIGGER_NAME`, [table]);
  const t = tables[0];
  return {
    props: `engine:${t.engine}|collation:${t.collation}|row_format:${t.rowFormat}|options:${t.options || ''}`,
    comment: String(t.comment || ''),
    cols: cols.map((c) => ({
      name: c.name, pos: Number(c.pos), type: c.type, nullable: c.nullable, dflt: c.dflt === undefined ? null : c.dflt, extra: c.extra || '',
      charset: c.charset || null, collation: c.collation || null, generated: c.generated || '', key: c.key || '', comment: String(c.comment || ''),
    })),
    keys: idx.map((i) => `${i.name}:${Number(i.nonUnique)}:${Number(i.seq)}:${i.col}:${i.part === null || i.part === undefined ? '' : i.part}:${i.type}`).join('|'),
    fks: fks.map((f) => `${f.name}:${Number(f.seq)}:${f.col}>${f.refTable}.${f.refCol}`).join('|'),
    triggers: trg.map((x) => `${x.name}:${x.timing}:${x.event}`).join('|'),
  };
}

const defOf = (c) => `${c.pos}|${c.type}|${c.nullable}|${c.dflt === null ? 'NULL' : JSON.stringify(c.dflt)}|${c.extra}|${c.charset}|${c.collation}|${c.generated}|${c.key}`;

/** Everything of a table's state that the statement for `target` must leave as it was: all of it but that one comment. */
function kept(st, target) {
  return [
    st.props,
    target.column ? `comment:${st.comment}` : 'comment:(the target)',
    st.cols.map((c) => `${c.name}=${defOf(c)}|${target.column === c.name ? '(the target)' : c.comment}`).join('\n'),
    `keys:${st.keys}`, `fks:${st.fks}`, `triggers:${st.triggers}`,
  ].join('\n--\n');
}

/** The comment `target` names, in a table's state (undefined when its column is not there). */
function commentOf(st, target) {
  if (!target.column) return st.comment;
  const c = st.cols.find((x) => x.name === target.column);
  return c ? c.comment : undefined;
}

/** One target against its table's live state → { status: 'new' | 'old' | 'wrong', problems }. Nothing is written here. */
function judge(st, target) {
  if (!st) return { status: 'wrong', problems: [`the table ${target.table} does not exist in this database`] };
  const problems = [];
  if (target.column) {
    const c = st.cols.find((x) => x.name === target.column);
    if (!c) return { status: 'wrong', problems: [`${label(target)} does not exist`] };
    const s = target.shape;
    if (c.type !== s.type) problems.push(`${label(target)} is ${c.type}, not ${s.type}`);
    if (c.nullable !== s.nullable) problems.push(`${label(target)} is ${c.nullable === 'YES' ? 'nullable' : 'NOT NULL'}, and the statement restates it as ${s.ddl}`);
    if (c.dflt !== s.dflt) problems.push(`${label(target)} has the default ${JSON.stringify(c.dflt)}, and the statement restates it as ${s.ddl}`);
    if (c.extra !== s.extra) problems.push(`${label(target)} carries "${c.extra}", and the statement restates none of it`);
    if (c.charset !== s.charset || c.collation !== s.collation) problems.push(`${label(target)} has the character set ${c.charset} and the collation ${c.collation}; a ${s.type} has neither`);
    if (c.generated !== s.generated) problems.push(`${label(target)} is a generated column`);
    if (c.key !== s.key) problems.push(`${label(target)} has the key "${c.key}", not "${s.key}" — this is not the table this script was written for`);
  }
  if (problems.length) return { status: 'wrong', problems };
  const now = commentOf(st, target);
  if (now === target.new) return { status: 'new', problems };
  if (now === target.old) return { status: 'old', problems };
  return { status: 'wrong', problems: [`${label(target)} carries a comment that is neither the old text nor the new one — read it before changing it: "${now}"`] };
}

/** CHECK (apply:false) or write + verify (apply:true). → { ok, line, changed: [labels written by this run] } */
async function run(conn, { apply = false, say = console.log, self = SELF } = {}) {
  const changed = [];
  const end = (ok, line) => { say(line); return { ok, line, changed }; };
  const landed = () => (changed.length ? `Statements this run sent: ${changed.join(', ')}.` : 'Nothing was changed.');
  // The command to name next: the runner's, unless this run was started for one named schema.
  const next = self === SELF ? RUNNER : self;
  const failed = (err) => `${err && err.code ? `${err.code} ` : ''}${err && err.message ? err.message : err}`;
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== AI user B2 — seven schema comments — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  // The whole live state is read and judged BEFORE the first write.
  const live = {};
  for (const table of TABLES) live[table] = await tableState(conn, table);
  const todo = [];
  const wrong = [];
  for (const t of TARGETS) {
    const j = judge(live[t.table], t);
    say(`${label(t)}: ${j.status === 'new' ? 'the new comment — nothing to do' : j.status === 'old' ? 'the old comment — to rewrite' : 'NOT as expected'}`);
    wrong.push(...j.problems);
    if (j.status === 'old') todo.push(t);
  }
  if (wrong.length) {
    wrong.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }
  if (!todo.length) return end(true, 'GO — the seven comments are the new ones; nothing to apply.');

  if (!apply) {
    say(`\nPlan (${todo.length} statement${todo.length === 1 ? '' : 's'}, comments only):\n${todo.map((t) => alterSql(t) + ';').join('\n')}\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${next} --apply`);
  }

  for (const t of todo) {
    const before = live[t.table];
    try {
      await conn.query(alterSql(t));
    } catch (err) {
      return end(false, `NO-GO — could not rewrite the comment of ${label(t)}: ${err.code || ''} ${err.message}. A failed ALTER changes nothing. ${landed()} Re-run ${next} (CHECK), then --apply.`);
    }
    changed.push(label(t));     // sent and taken: named in every line below, verified or not
    let now;
    try {
      now = await tableState(conn, t.table);
    } catch (err) {
      // The statement was taken; only its read-back failed. Never let this reach a line that says nothing changed.
      return end(false, `NO-GO — the comment of ${label(t)} was rewritten, and ${t.table} could not be read back: ${failed(err)}. ${landed()} None of the rest was sent. Re-run ${next} (CHECK): it reads the live state, and --apply resumes.`);
    }
    const bad = [];
    if (!now) bad.push(`the table ${t.table} is no longer there`);
    else {
      if (commentOf(now, t) !== t.new) bad.push(`${label(t)} does not carry the new comment after the ALTER`);
      if (kept(now, t) !== kept(before, t)) bad.push(`${t.table} changed beyond the comment of ${label(t)}:\nwas\n${kept(before, t)}\nnow\n${kept(now, t)}`);
    }
    if (bad.length) {
      bad.forEach((x) => say(`  ✗ ${x}`));
      return end(false, `NO-GO — the result does not verify at ${label(t)} (above). ${landed()} Paste this output to Claude.`);
    }
    live[t.table] = now;
    say(`  ✓ ${label(t)}`);
  }

  // End state, read fresh: every target carries the new comment, on a column of the shape it had.
  const left = [];
  try {
    for (const t of TARGETS) {
      const j = judge(await tableState(conn, t.table), t);
      if (j.status !== 'new') left.push(...(j.problems.length ? j.problems : [`${label(t)} still carries the old comment`]));
    }
  } catch (err) {
    return end(false, `NO-GO — every statement was sent and read back, and the end state could not be read once more: ${failed(err)}. ${landed()} Re-run ${next} (CHECK): it reads the live state.`);
  }
  if (left.length) {
    left.forEach((x) => say(`  ✗ ${x}`));
    return end(false, `NO-GO — the end state does not verify (above). ${landed()} Paste this output to Claude.`);
  }
  say('  ✓ verified: each comment reads back as written; every column definition, key, foreign key and trigger is as it was');
  return end(true, `GO — comments rewritten: ${changed.join(', ')}; nothing else changed. Next: the same on every other tenant schema (${RUNNER} --apply runs them all); any commit then regenerates ref/database.sql.`);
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

module.exports = { run, tableState, judge, kept, commentOf, parseArgs, alterSql, laterComment, TARGETS, TABLES, ALTERS, USER_ID, NULL_DATETIME, OWNER_ID, SELF, RUNNER };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
  // The arguments are judged first: a mistyped option loads no .env and reaches nothing.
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
