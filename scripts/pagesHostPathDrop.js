#!/usr/bin/env node
// scripts/pagesHostPathDrop.js
//
/**
 * Hosts-routes S2c — DROP `pages.host` and `pages.path`.
 *
 * A page's address on a public host is a `host_routes` row since hosts-routes
 * S2 (services/hostRouteService.js). The two columns were always NULL after
 * that, and since this slice no query in the app names them
 * (services/pageService.js; tests/pageService.hostBinding.test.js pins it).
 *
 * THIS RUNS AFTER ITS BACKEND IS LIVE — the reverse of the usual order. Code
 * that still names a column (`SELECT … host, path … FROM pages`, which is
 * every landing page served) fails the moment the column is gone. So --apply
 * reads the commit production is running (GET <app>/api/version) and refuses
 * unless that commit's services/pageService.js no longer names them.
 *
 * A soak cannot reveal a hidden reader — it keeps working while the column
 * exists (CLAUDE.md "Dropping a COLUMN"). The gate is the sweep, asserted:
 *   · the columns hold no value (every row NULL in both);
 *   · no schema object names them: index (other than their own
 *     idx_pages_host_path, which goes with them), foreign key, trigger,
 *     view, routine, event, generated column, CHECK constraint;
 *   · no stored definition reaches `pages`: a saved query or a report's SQL
 *     that so much as contains the word, and — in the columns that hold
 *     configs and prose (workflow and sequence steps, trigger and ingest-rule
 *     actions, hook targets, scheduled jobs, tools, Casey notes, ui_config) —
 *     anything shaped like SQL on the table. The lists are DEFINITIONS below.
 * `pages` is not in lib/reportSchema/manifest.js, so the least-privilege
 * report account holds no per-column grant on it and none is orphaned.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/pagesHostPathDrop.js            # CHECK — read-only
 *   node scripts/pagesHostPathDrop.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and drops only what is left. No backup step: both columns
 * are all-NULL when the sweep reads them, and no code path can write one
 * (a hand UPDATE in the seconds before the ALTER would be lost).
 *
 * AFTER THE DROP, a revision older than S2c cannot serve a landing page. If
 * production is ever rolled back that far, put the columns back first:
 *   ALTER TABLE pages ADD COLUMN host varchar(255) DEFAULT NULL AFTER slug,
 *                     ADD COLUMN path varchar(255) DEFAULT NULL AFTER host;
 * And give a deploy a few minutes before --apply: /api/version is answered by
 * one instance, while an old one may still be finishing requests.
 *
 * One connection, lock_wait_timeout low: a DROP COLUMN takes a metadata lock
 * on `pages`, and one queued behind a long transaction would stall every
 * landing page. On a timeout nothing has changed — rerun.
 */
'use strict';

const path = require('path');

const TABLE = 'pages';
const COLUMNS = ['host', 'path'];
const OWN_INDEX = 'idx_pages_host_path';   // KEY (host, path): the retired pin lookup

// Stored definitions, [table, column, how it is matched].
//   'word' — the column holds SQL and nothing else: the bare word `pages`
//            anywhere is a hit (a comma join, a schema-qualified name, a
//            subquery — no shape to miss). Fails closed.
//   'sql'  — the column holds a config or prose, where the word alone is
//            ordinary ("Landing Pages" is a launcher label): a hit is the word
//            where SQL puts a table.
const DEFINITIONS = [
  ['admin_saved_queries', 'query_text', 'word'],
  ['report_definitions', 'sql_text', 'word'], ['report_definition_versions', 'sql_text', 'word'],
  ['casey_notes', 'body', 'sql'],
  ['email_ingest_rule_actions', 'config', 'sql'], ['phone_ingest_rule_actions', 'config', 'sql'],
  ['hook_targets', 'body_template', 'sql'], ['hook_targets', 'config', 'sql'],
  ['scheduled_jobs', 'data', 'sql'], ['sequence_steps', 'action_config', 'sql'],
  ['tools', 'html', 'sql'], ['tool_versions', 'html', 'sql'],
  ['trigger_rule_actions', 'config', 'sql'], ['workflow_steps', 'config', 'sql'],
  ['ui_config', 'config', 'sql'], ['ui_config_versions', 'config', 'sql'],
];
// Matched HERE, not by MySQL's REGEXP: the engine's regular expressions time out
// on a large tool page. Rows that hold the word at all are fetched and tested.
// Between the keyword and the table: whitespace — real, or the two characters \n
// a JSON column shows for a newline — a paren or a comment; then, optionally, a
// schema and backticks. No comma-join pattern for `sql`: in those columns
// "a, pages" is prose, or a JavaScript argument list in a tool (production has
// both), and a keyword after a dot is a method call (Array.from(pages)). Prose that says "from pages" IS a hit: a person reads the row.
const MATCH = {
  word: /(^|[^a-z0-9_])pages(?![a-z0-9_])/i,
  sql: /(^|\\[nrt]|[^a-z0-9_.])(from|join|update|into|table|describe|desc)(?:(?:\s|\\[nrt]|\(|\/\*[^*]*\*\/)+`?|`)(?:[a-z0-9_]+`?\.`?)?pages`?(?![a-z0-9_])|"(from|table)"\s*:\s*"pages"/i,
};

// a schema object's body naming the table, then one of the columns as a word
const NAMES_COLUMN = /\bpages\b[\s\S]*\b(host|path)\b|\b(host|path)\b[\s\S]*\bpages\b/i;

/** The service file of `commit` must not select the columns. Throws otherwise. */
function assertCodeDoesNotNameColumns(src, what) {
  const m = /const LEAN_COLS = `([^`]*)`/.exec(src);
  if (!m) throw new Error(`${what}: services/pageService.js has no LEAN_COLS — cannot tell what it selects`);
  if (/\b(host|path)\b/.test(m[1])) throw new Error(`${what} still selects pages.host / pages.path — dropping them would break every landing page. Deploy hosts-routes S2c first.`);
  if (/data\.(host|path)\s*=|out\[k\]\s*=\s*null/.test(src)) throw new Error(`${what} still writes pages.host / pages.path on insert or update. Deploy hosts-routes S2c first.`);
}

async function liveCodeCheck({ log }) {
  const { execFileSync } = require('child_process');
  const base = (process.env.APP_URL || 'https://app.4lsg.com').replace(/\/+$/, '');
  const res = await fetch(base + '/api/version', { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${base}/api/version answered ${res.status}`);
  const commit = String((await res.json()).commit || '');
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${base}/api/version returned no commit`);
  let src;
  try {
    src = execFileSync('git', ['show', `${commit}:services/pageService.js`], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (_) {
    throw new Error(`production runs ${commit.slice(0, 7)}, which this checkout does not have — run "git fetch" and try again`);
  }
  assertCodeDoesNotNameColumns(src, `production (${commit.slice(0, 7)})`);
  log(`live code: ${commit.slice(0, 7)} does not name the columns`);
}

async function presentColumns(conn) {
  const [rows] = await conn.query(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [TABLE]);
  if (!rows.length) throw new Error(`${TABLE} is missing — this is not the expected database`);
  const names = rows.map((r) => r.name);
  for (const need of ['id', 'slug', 'status', 'html']) {
    if (!names.includes(need)) throw new Error(`${TABLE} has no ${need} column — this is not the expected table`);
  }
  return { all: names, left: COLUMNS.filter((c) => names.includes(c)) };
}

/** Every finding that forbids the drop. Empty = clean. */
async function sweep(conn, left) {
  const out = [];
  if (left.length) {
    const where = left.map((c) => `\`${c}\` IS NOT NULL`).join(' OR ');
    const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${TABLE}\` WHERE ${where}`);
    if (Number(n) !== 0) out.push(`${n} row(s) of ${TABLE} hold a value in ${left.join(' / ')}`);
  }
  // The pin lookup's own index goes with its columns (MySQL drops an index whose
  // every column is dropped). Any OTHER index touching them — or that index grown
  // to cover a column that stays — is someone's reader: refuse.
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, SUM(COLUMN_NAME NOT IN (?)) AS others FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? GROUP BY INDEX_NAME HAVING SUM(COLUMN_NAME IN (?)) > 0`, [COLUMNS, TABLE, COLUMNS]);
  for (const r of idx) {
    if (r.name === OWN_INDEX && Number(r.others) === 0) continue;
    out.push(`index ${r.name} is on a column to drop`);
  }
  const [fks] = await conn.query(
    `SELECT DISTINCT CONSTRAINT_NAME AS name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE()
       AND ((TABLE_NAME = ? AND COLUMN_NAME IN (?)) OR (REFERENCED_TABLE_NAME = ? AND REFERENCED_COLUMN_NAME IN (?)))`,
    [TABLE, COLUMNS, TABLE, COLUMNS]);
  for (const r of fks) out.push(`key / foreign key ${r.name} names a column to drop`);
  const bodies = [
    ['trigger', 'SELECT TRIGGER_NAME AS name, CONCAT(EVENT_OBJECT_TABLE, " ", ACTION_STATEMENT) AS body FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()'],
    ['view', 'SELECT TABLE_NAME AS name, VIEW_DEFINITION AS body FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE()'],
    ['routine', 'SELECT ROUTINE_NAME AS name, ROUTINE_DEFINITION AS body FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()'],
    ['event', 'SELECT EVENT_NAME AS name, EVENT_DEFINITION AS body FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE()'],
    ['generated column', `SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS name, CONCAT(TABLE_NAME, ' ', GENERATION_EXPRESSION) AS body FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND GENERATION_EXPRESSION <> ''`],
    ['check constraint', `SELECT cc.CONSTRAINT_NAME AS name, CONCAT(tc.TABLE_NAME, ' ', cc.CHECK_CLAUSE) AS body FROM information_schema.CHECK_CONSTRAINTS cc
        JOIN information_schema.TABLE_CONSTRAINTS tc ON tc.CONSTRAINT_SCHEMA = cc.CONSTRAINT_SCHEMA AND tc.CONSTRAINT_NAME = cc.CONSTRAINT_NAME
       WHERE cc.CONSTRAINT_SCHEMA = DATABASE()`],
  ];
  for (const [kind, sql] of bodies) {
    const [rows] = await conn.query(sql);
    for (const r of rows) if (NAMES_COLUMN.test(String(r.body || ''))) out.push(`${kind} ${r.name} names ${TABLE} and one of the columns`);
  }
  const [tables] = await conn.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()');
  const have = new Set(tables.map((t) => t.name));
  for (const [t, c, how] of DEFINITIONS) {
    if (!have.has(t)) continue;
    const [rows] = await conn.query(`SELECT CAST(\`${c}\` AS CHAR) AS v FROM \`${t}\` WHERE LOWER(CAST(\`${c}\` AS CHAR)) LIKE '%pages%'`);
    const n = rows.filter((r) => MATCH[how].test(String(r.v))).length;
    if (n !== 0) out.push(`${n} row(s) of ${t}.${c} ${how === 'word' ? 'mention' : 'run SQL against'} ${TABLE} — read them before dropping`);
  }
  return out;
}

async function run(conn, { apply, log = console.log, liveCheck = liveCodeCheck }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  let { all, left } = await presentColumns(conn);
  log(`${TABLE}: ${left.length ? 'to drop — ' + left.join(', ') : 'both columns already gone'}`);
  const [[{ n: rowsBefore }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${TABLE}\``);

  const found = await sweep(conn, left);
  if (found.length) throw new Error('the sweep is not clean:\n  · ' + found.join('\n  · '));
  log('sweep: clean (values, schema objects, stored definitions)');

  if (left.length) await liveCheck({ log });

  if (!apply) {
    log(left.length
      ? '\nGO — CHECK passed, nothing written. Next: node scripts/pagesHostPathDrop.js --apply'
      : '\nGO — CHECK passed, nothing left to do.');
    return { ok: true };
  }
  if (!left.length) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  await conn.query(`ALTER TABLE \`${TABLE}\` ${left.map((c) => `DROP COLUMN \`${c}\``).join(', ')}`);
  log(`  ✓ dropped ${left.join(', ')}`);

  // End state, read fresh.
  const after = await presentColumns(conn);
  if (after.left.length) throw new Error(`still present after the ALTER: ${after.left.join(', ')}`);
  const expected = all.filter((c) => !COLUMNS.includes(c));
  if (after.all.join(',') !== expected.join(',')) throw new Error(`${TABLE} columns are ${after.all.join(',')}, expected ${expected.join(',')}`);
  const [[{ n: idxLeft }]] = await conn.query(
    'SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?', [TABLE, OWN_INDEX]);
  if (Number(idxLeft) !== 0) throw new Error(`${OWN_INDEX} is still there after its columns were dropped`);
  const [[{ n: rowsAfter }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${TABLE}\``);
  if (Number(rowsAfter) !== Number(rowsBefore)) throw new Error(`${TABLE} had ${rowsBefore} rows, now ${rowsAfter}`);
  // the app's own read, as services/pageService.js spells it
  await conn.query(`SELECT id, slug, status, hook_slug, thankyou_url, meta_title, created_at, updated_at, html FROM \`${TABLE}\` ORDER BY updated_at DESC, id DESC LIMIT 1`);
  log(`\nGO — ${TABLE}.host and ${TABLE}.path are dropped; ${rowsAfter} rows, ${after.all.length} columns, the app's read works.`);
  return { ok: true };
}

module.exports = { run, sweep, assertCodeDoesNotNameColumns, COLUMNS, DEFINITIONS };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  (async () => {
    let conn;
    try {
      const testUrl = process.env.PAGES_DROP_TEST_DB_URL;
      let opts = { apply };
      if (testUrl) {
        const u = new URL(testUrl);
        if (!/_test$/.test(u.pathname) || !['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port || 3306) === 3306) {
          throw new Error('PAGES_DROP_TEST_DB_URL must name a local *_test database on a port other than 3306 (3306 is production here)');
        }
        conn = mysql.createConnection({ uri: testUrl, timezone: 'Z' }).promise();
        // a test database has no deployment: the working tree stands in for it
        opts.liveCheck = async ({ log }) => {
          assertCodeDoesNotNameColumns(require('fs').readFileSync(path.join(__dirname, '..', 'services', 'pageService.js'), 'utf8'), 'this checkout');
          log('live code: (test database) this checkout does not name the columns');
        };
      } else {
        const proxy = await ensureSqlProxy();
        if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
        for (const k of ['host', 'user', 'password', 'database']) {
          if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
        }
        conn = mysql.createConnection({
          host: process.env.host, user: process.env.user, password: process.env.password,
          database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
        }).promise();
      }
      const r = await run(conn, opts);
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped. A ✓ above is what landed; rerun to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
      process.exit();
    }
  })();
}
