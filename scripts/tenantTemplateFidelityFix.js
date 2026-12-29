#!/usr/bin/env node
// scripts/tenantTemplateFidelityFix.js
//
/**
 * Template fidelity — a tenant built from the schema template BEFORE the
 * template kept them gets back two things tenant 1 has (found by
 * `node scripts/tenants.js drift`, 2026-12-29):
 *
 *   A  VIEW ai_spend is SQL SECURITY INVOKER. The schema dump did not say a
 *      view's SQL SECURITY, so provisioning built the view with the server's
 *      default: SQL SECURITY DEFINER, with the provisioning account as its
 *      definer — a view that reads with that account's rights whatever its
 *      reader holds. The definition of record is
 *      scripts/accessSec3SensitiveTier.js (VIEW_SQL); this script requires it
 *      and writes the same text as an ALTER VIEW.
 *   B  The COMMENT of an AUTO_INCREMENT column. The dump adds AUTO_INCREMENT
 *      with a MODIFY after the CREATE TABLE, and that MODIFY did not repeat the
 *      column's comment, so it removed it. The rule is general: EVERY column
 *      the template makes AUTO_INCREMENT is compared with what the template
 *      (services/platform/schemaTemplate.js over ref/database.sql of this
 *      checkout) says its comment is. On 2026-12-29 two columns carry one:
 *      email_designs.id and key_renewal_requests.id.
 *
 * WHAT IT CHANGES, AND WHAT IT NEVER DOES
 *   A  only a view named ai_spend that selects exactly the columns of record
 *      from ai_calls, with no CHECK OPTION and the default ALGORITHM, and is
 *      SQL SECURITY DEFINER: `ALTER SQL SECURITY INVOKER VIEW … AS <the text of
 *      record>`. A view of any other body is a NO-GO, never altered; so is a
 *      missing view (scripts/accessSec3SensitiveTier.js makes it) and a base
 *      table of that name.
 *   B  only a column whose comment is EMPTY where the template says one: a
 *      comment-only `ALTER TABLE … MODIFY COLUMN <the column's own line of SHOW
 *      CREATE TABLE> COMMENT '…', ALGORITHM=INSTANT` (metadata only; refused by
 *      the server rather than run as a table copy). Before and after, the
 *      column's information_schema row is read: anything but the comment that
 *      moved is a NO-GO. A column with ANOTHER comment is reported and left as
 *      it is, and a table or column the tenant does not have is said and
 *      skipped (a missed migration is the drift check's finding, not this
 *      script's): both are counted in the last line.
 *
 * AFTER A, a reader of ai_spend needs SELECT on ai_calls' columns too (that is
 * what INVOKER means, and how tenant 1 has always been). The read-only account
 * holds both (lib/roGrants.js grants every table and view whole and withholds
 * neither); the report account holds neither, before and after.
 *
 * DEPLOY ORDER: none. No code reads the difference.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/tenantTemplateFidelityFix.js           # CHECK — read-only, prints the plan
 *   node scripts/tenantTemplateFidelityFix.js --apply   # write, verify
 * On every tenant, tenant 1 first (ref/TENANCY_RUNBOOK.md):
 *   node scripts/tenants.js migrate scripts/tenantTemplateFidelityFix.js [--only <slug>] [--apply]
 * The schema is env `database` and the port env `port`, as the runner hands
 * them. The runner WARNS that this script loads app modules: it loads the
 * schema template, which reads no setting and no environment — what it says
 * is the same for every tenant.
 *
 * Both end with ONE line: GO or NO-GO. RE-RUNNABLE: every run reads the live
 * state first and does only what is left; on a schema that is already right
 * (tenant 1) it says so and writes nothing. One connection, lock_wait_timeout
 * 5: an ALTER queued behind a long transaction would stall every query on the
 * table for as long as it waited, and the global default is a year.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const sec3 = require('./accessSec3SensitiveTier');

const SELF = 'node scripts/tenantTemplateFidelityFix.js';
const DUMP_FILE = path.join(__dirname, '..', 'ref', 'database.sql');
const VIEW = 'ai_spend';
const BASE = 'ai_calls';
const WANTED_SECURITY = 'INVOKER';
const CREATE_HEAD = `CREATE SQL SECURITY ${WANTED_SECURITY} VIEW \`${VIEW}\` AS `;
if (!sec3.VIEW_SQL.startsWith(CREATE_HEAD)) throw new Error(`scripts/accessSec3SensitiveTier.js VIEW_SQL no longer starts with "${CREATE_HEAD}"`);
// The same statement of record, as a change to a view that exists.
const ALTER_VIEW_SQL = `ALTER SQL SECURITY ${WANTED_SECURITY} VIEW \`${VIEW}\` AS ${sec3.VIEW_SQL.slice(CREATE_HEAD.length)}`;
// What information_schema says of a view made by that statement, without the schema's own name.
const VIEW_DEFINITION = `select ${sec3.SPEND_COLUMNS.map((c) => `\`${BASE}\`.\`${c}\` AS \`${c}\``).join(',')} from \`${BASE}\``;

// The template's AUTO_INCREMENT statement: the table, the column, its definition, then what follows AUTO_INCREMENT.
const MODIFY_RE = /^ALTER TABLE `([^`]+)`\n {2}MODIFY `([^`]+)` (.+?) AUTO_INCREMENT(.*)$/;
// What may follow: nothing, or one COMMENT with its text as the dump quotes it.
const COMMENT_TAIL = /^ COMMENT ('(?:[^'\\]|''|\\[\s\S])*')$/;

const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';
const short = (text) => { const s = String(text); return s.length > 60 ? `${s.slice(0, 57)}...` : s; };
/** Where two texts first differ, and what each says around there → 'at character N: it reads "…", expected "…"'. */
function firstDifference(got, want) {
  let at = 0;
  while (at < got.length && at < want.length && got[at] === want[at]) at += 1;
  const around = (s) => `${at > 30 ? '...' : ''}${s.slice(Math.max(0, at - 30), at + 40)}${s.length > at + 40 ? '...' : ''}`;
  return `at character ${at + 1}: it reads "${around(got)}", expected "${around(want)}"`;
}

/**
 * Every column the template makes AUTO_INCREMENT → [{ table, column, literal }]: `literal` is its comment as the
 * dump quotes it ('…'), or null when the template gives it none. Throws on a template this script cannot read.
 */
function templateColumns(dumpText) {
  const { buildTemplate } = require('../services/platform/schemaTemplate');   // lazy: it loads the field-definition service
  const out = [];
  for (const s of buildTemplate(dumpText).statements) {
    if (s.kind !== 'alter' || !/\bMODIFY\b/.test(s.sql.split('\n')[1] || '')) continue;
    const m = MODIFY_RE.exec(s.sql);
    if (!m) throw new Error(`the template's MODIFY of ${s.name} is not one this script reads`);
    const tail = m[4] === '' ? null : COMMENT_TAIL.exec(m[4]);
    if (m[4] !== '' && !tail) throw new Error(`the template's ${m[1]}.${m[2]} carries more than a COMMENT after AUTO_INCREMENT`);
    out.push({ table: m[1], column: m[2], literal: tail ? tail[1] : null });
  }
  if (!out.length) throw new Error('the template makes no column AUTO_INCREMENT: this is not the dump this script reads');
  return out;
}

/** The view, live → { state: 'present' | 'todo' | 'problem', lines, problems }. */
async function viewState(conn) {
  const problems = [];
  const lines = [];
  const [[{ db }]] = await conn.query('SELECT DATABASE() AS db');
  const [[t]] = await conn.query('SELECT TABLE_TYPE AS type FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [VIEW]);
  if (!t) problems.push(`${VIEW} does not exist — scripts/accessSec3SensitiveTier.js makes it; this script only changes one that is there`);
  else if (t.type !== 'VIEW') problems.push(`${VIEW} exists as a ${t.type}, not a view`);
  if (problems.length) return { state: 'problem', lines, problems };
  const [[v]] = await conn.query(
    'SELECT VIEW_DEFINITION AS def, CHECK_OPTION AS chk, SECURITY_TYPE AS sec FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [VIEW]);
  const [[show]] = await conn.query(`SHOW CREATE VIEW ${q(VIEW)}`);
  const algorithm = (/^CREATE ALGORITHM=(\w+) /.exec(String(show['Create View'])) || [])[1];
  const def = v && v.def !== null ? String(v.def).split(`${q(db)}.`).join('') : null;
  if (def === null) problems.push(`the definition of ${VIEW} cannot be read by this account (it needs SHOW VIEW)`);
  else if (def !== VIEW_DEFINITION) problems.push(`${VIEW} is not the view of record: ${firstDifference(def, VIEW_DEFINITION)}`);
  if (v && v.chk !== 'NONE') problems.push(`${VIEW} has WITH ${v.chk} CHECK OPTION; the view of record has none`);
  if (algorithm !== 'UNDEFINED') problems.push(`${VIEW} is ALGORITHM=${algorithm}; the view of record names none`);
  if (v && !['DEFINER', WANTED_SECURITY].includes(v.sec)) problems.push(`${VIEW} is SQL SECURITY ${v.sec}`);
  if (problems.length) return { state: 'problem', lines, problems };
  lines.push(`${VIEW}: the view of record, SQL SECURITY ${v.sec}${v.sec === WANTED_SECURITY ? '' : ` — to do: ${WANTED_SECURITY}`}`);
  return { state: v.sec === WANTED_SECURITY ? 'present' : 'todo', lines, problems };
}

/** The live information_schema row of one column, every field as text (null stays null) — or null when there is none. */
async function columnRow(conn, table, column) {
  const [[row]] = await conn.query(
    `SELECT ORDINAL_POSITION AS pos, COLUMN_DEFAULT AS dflt, IS_NULLABLE AS nullable, DATA_TYPE AS data_type, COLUMN_TYPE AS type,
            CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, COLUMN_KEY AS col_key, EXTRA AS extra,
            GENERATION_EXPRESSION AS expr, SRS_ID AS srs, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, column]);
  if (!row) return null;
  return Object.fromEntries(Object.entries(row).map(([k, val]) => [k, val === null ? null : String(val)]));
}
const withoutComment = (row) => JSON.stringify({ ...row, comment: undefined });

/**
 * Every template AUTO_INCREMENT column against the live schema →
 * { todo: [{ table, column, literal, comment }], different: [...], absent: [...], same: n }.
 */
async function commentState(conn, columns) {
  const out = { todo: [], different: [], absent: [], same: 0 };
  const [live] = await conn.query(
    'SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_COMMENT AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()');
  const found = new Map(live.map((r) => [`${r.t}\u0000${r.c}`, String(r.k === null ? '' : r.k)]));
  for (const col of columns) {
    const key = `${col.table}\u0000${col.column}`;
    if (!found.has(key)) { out.absent.push(col); continue; }
    // the comment's text is the server's own reading of the dump's quoted text
    const comment = col.literal === null ? '' : String((await conn.query(`SELECT ${col.literal} AS c`))[0][0].c);
    const has = found.get(key);
    if (has === comment) out.same += 1;
    else if (has === '') out.todo.push({ ...col, comment });
    else out.different.push({ ...col, comment, has });
  }
  return out;
}

/** The comment-only MODIFY of one column, from its own line of SHOW CREATE TABLE → { sql } or { problem }. */
async function commentStatement(conn, col) {
  const [[show]] = await conn.query(`SHOW CREATE TABLE ${q(col.table)}`);
  const lines = String(show['Create Table']).split('\n').filter((l) => l.startsWith(`  ${q(col.column)} `));
  if (lines.length !== 1) return { problem: `SHOW CREATE TABLE ${col.table} has ${lines.length} lines for ${col.column}` };
  const line = lines[0].trim().replace(/,$/, '');
  if (/\sCOMMENT\s+'/.test(line)) return { problem: `${col.table}.${col.column} already carries a COMMENT in SHOW CREATE TABLE` };
  return { sql: `ALTER TABLE ${q(col.table)} MODIFY COLUMN ${line} COMMENT ${col.literal}, ALGORITHM=INSTANT` };
}

/** CHECK (apply:false) or write + verify (apply:true). → { ok, line, changed } */
async function run(conn, { apply = false, say = console.log, dumpText = null } = {}) {
  let changed = 0;
  const end = (ok, line) => { say(line); return { ok, line, changed }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  await conn.query('SET SESSION innodb_lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Template fidelity — ${VIEW}'s SQL SECURITY, AUTO_INCREMENT column comments — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);
  if (!who.db) return end(false, 'NO-GO — no database is selected (env `database`). Nothing was changed.');

  let columns;
  try { columns = templateColumns(dumpText === null ? fs.readFileSync(DUMP_FILE, 'utf8') : dumpText); } catch (err) {
    return end(false, `NO-GO — the schema template cannot be read: ${err.message}. Nothing was changed.`);
  }

  const view = await viewState(conn);
  view.lines.forEach((x) => say(`  · ${x}`));
  const comments = await commentState(conn, columns);
  say(`  · AUTO_INCREMENT columns of the template: ${columns.length} — comment as the template says: ${comments.same}, empty where it says one: ${comments.todo.length}, another comment: ${comments.different.length}, not in this schema: ${comments.absent.length}`);
  comments.todo.forEach((c) => say(`      to do: ${c.table}.${c.column} — "${short(c.comment)}"`));
  comments.different.forEach((c) => say(`      left as it is: ${c.table}.${c.column} has "${short(c.has)}", the template says "${short(c.comment)}"`));
  comments.absent.forEach((c) => say(`      not in this schema: ${c.table}.${c.column}`));
  if (view.problems.length) {
    view.problems.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the view is not in a state this script expects (above); it never alters a view it does not know. Nothing was changed.');
  }

  // the statements, each from the column's own live definition, before anything is written
  const plan = [];
  if (view.state === 'todo') plan.push({ what: `${VIEW} → SQL SECURITY ${WANTED_SECURITY}`, sql: ALTER_VIEW_SQL, view: true });
  for (const col of comments.todo) {
    const st = await commentStatement(conn, col);
    if (st.problem) return end(false, `NO-GO — ${st.problem}. Nothing was changed.`);
    plan.push({ what: `${col.table}.${col.column} comment`, sql: st.sql, col });
  }
  const left = `${comments.different.length} column(s) with another comment left as found, ${comments.absent.length} not in this schema`;
  if (!plan.length) return end(true, `GO — nothing to do: ${VIEW} is SQL SECURITY ${WANTED_SECURITY} and no AUTO_INCREMENT column lacks its comment (${left}).`);
  if (!apply) {
    say(`\nPlan (${plan.length} statement${plan.length === 1 ? '' : 's'}):\n${plan.map((p) => `${p.sql};`).join('\n')}\n`);
    return end(true, `GO — CHECK passed, nothing written (${left}). Next: ${SELF} --apply`);
  }

  for (const step of plan) {
    const before = step.col ? await columnRow(conn, step.col.table, step.col.column) : null;
    try {
      await conn.query(step.sql);
    } catch (err) {
      return end(false, `NO-GO — ${step.what} failed: ${err.code || ''} ${err.message}. A failed statement changes nothing; what a line above marks ✓ stays done. Re-run ${SELF} (CHECK), then --apply.`);
    }
    changed += 1;
    if (step.view) {
      const after = await viewState(conn);
      if (after.state !== 'present') {
        after.problems.forEach((x) => say(`  ✗ ${x}`));
        return end(false, `NO-GO — ${VIEW} does not verify after the change (above). Paste this output to Claude.`);
      }
      const [, fields] = await conn.query(`SELECT * FROM ${q(VIEW)} LIMIT 1`);
      if (fields.map((f) => f.name).join(',') !== sec3.SPEND_COLUMNS.join(',')) return end(false, `NO-GO — ${VIEW} answers other columns than the view of record. Paste this output to Claude.`);
    } else {
      const after = await columnRow(conn, step.col.table, step.col.column);
      if (!after || withoutComment(after) !== withoutComment(before)) {
        return end(false, `NO-GO — ${step.what}: more than the comment changed (before ${JSON.stringify(before)}, after ${JSON.stringify(after)}). Paste this output to Claude.`);
      }
      if (after.comment !== step.col.comment) return end(false, `NO-GO — ${step.what}: the comment reads "${short(after.comment)}" after the change. Paste this output to Claude.`);
    }
    say(`  ✓ ${step.what}`);
  }
  return end(true, `GO — applied and verified: ${changed} statement${changed === 1 ? '' : 's'} (${left}).`);
}

module.exports = { run, viewState, commentState, commentStatement, templateColumns, firstDifference, ALTER_VIEW_SQL, VIEW_DEFINITION, VIEW };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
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
      for (const k of ['host', 'user', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      if (process.env.password === undefined) throw new Error('missing env var "password" (is .env present?)');
      conn = mysql.createConnection({
        host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined,
        user: process.env.user, password: process.env.password,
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
