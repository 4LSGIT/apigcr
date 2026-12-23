#!/usr/bin/env node
// scripts/usersPasswordColumnDrop.js
//
/**
 * Drop users.password — the legacy column that held each staff password as
 * typed, beside its bcrypt hash (password_hash). Nothing has authenticated
 * against it since the legacy routes were deleted; the commit this script
 * landed with took it out of its four writers and its one reader
 * (routes/auth.password.js, routes/admin.users.js). The applied SQL is in
 * ref/migrations/2026-12-23_users_drop_plaintext_password.sql.
 *
 * USAGE (repo root of an up-to-date main; .env reaches production, same setup
 * as npm run db:ref):
 *   node scripts/usersPasswordColumnDrop.js            # CHECK — read-only
 *   node scripts/usersPasswordColumnDrop.js --apply    # clear, then drop
 *
 * WHEN: only once the backend this script landed with is LIVE — the reverse of
 * the usual SQL-first order, because this is a drop: under the old backend a
 * password change, a reset, creating a user and disabling one all name the
 * column and would fail (Unknown column). The script checks it: the commit the
 * live image was built from (GET /api/version `commit`) must contain the commit
 * that added this script (`git merge-base --is-ancestor`).
 *
 * ONE connection (CLAUDE.md: a migration that needs a session). Before any
 * write, CHECK and --apply alike assert:
 *   - the column is exactly `varchar(255) NULL`, no default, no extra, no comment;
 *   - no user holds a value there WITHOUT a hash (nobody's only credential);
 *   - nothing else in the schema names it — no trigger, view, routine, event,
 *     generated column, CHECK constraint, index or foreign key (a trigger
 *     naming a dropped column lets the DROP succeed and then fails every
 *     UPDATE on the table), and no definition stored in an app table says
 *     `password` (report SQL, workflow / sequence steps, trigger rules, jobs,
 *     hooks, ingest rules, tools). `password_hash` is another identifier and
 *     is not a hit; a view / routine / event this account cannot read IS one;
 *   - the new backend is live (above).
 * It never reads, prints or keeps a value — counts only. There is NO rollback
 * of the values, by design.
 * --apply then, on that one session: SET SESSION lock_wait_timeout = 5 (the
 * global default is a year), re-reads and re-asserts, and runs
 *   UPDATE `users` SET `password` = NULL WHERE `password` IS NOT NULL
 *   ALTER TABLE `users` DROP COLUMN `password`, ALGORITHM=INPLACE
 * INPLACE, not INSTANT, on purpose: an INSTANT drop is metadata only and
 * leaves every old value in the table's pages; INPLACE rebuilds the table
 * (a handful of rows) so the new file never held them. Copies outside the
 * table — backups, and the binary log, which also records the clear's old
 * values — age out on their own retention (7 days, 2026-12-23).
 * Verified after: the column is gone, the other columns are exactly as before
 * (definition and order), the row count is unchanged, the sweep is clean, and
 * in a ROLLED-BACK transaction a `SELECT *` row comes back without it and a
 * one-row UPDATE matches.
 * RE-RUNNABLE: stopped after the UPDATE, the next --apply finds nothing to
 * clear and drops; with the column gone, CHECK and --apply re-run the sweep
 * and change nothing. Ends on ONE GO / NO-GO line.
 */
'use strict';

const TABLE = 'users';
const COLUMN = 'password';
const RECORD = 'ref/migrations/2026-12-23_users_drop_plaintext_password.sql';
const EXPECT = { COLUMN_TYPE: 'varchar(255)', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, EXTRA: '', COLUMN_COMMENT: '' };
// the column's name as a whole identifier (word boundaries that respect `_` and `$`): never password_hash
const NAMES_RE = /(^|[^A-Za-z0-9_$])password([^A-Za-z0-9_$]|$)/i;
const SHA_RE = /^[0-9a-f]{40}$/;

const SQL = {
  who:      '/* pwdrop:who */ SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v',
  columns:  '/* pwdrop:columns */ SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, CHARACTER_SET_NAME, ' +
            'COLLATION_NAME, COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ' +
            'ORDER BY ORDINAL_POSITION',
  // counts only — no value ever leaves the server
  values:   '/* pwdrop:values */ SELECT COUNT(*) AS n, COALESCE(SUM(`password` IS NOT NULL), 0) AS held, ' +
            'COALESCE(SUM(`password` IS NOT NULL AND `password_hash` IS NULL), 0) AS nohash FROM `users`',
  rows:     '/* pwdrop:rows */ SELECT COUNT(*) AS n FROM `users`',
  triggers: '/* pwdrop:triggers */ SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tbl, ACTION_STATEMENT AS body ' +
            'FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()',
  views:    '/* pwdrop:views */ SELECT TABLE_NAME AS name, VIEW_DEFINITION AS body FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE()',
  routines: '/* pwdrop:routines */ SELECT ROUTINE_NAME AS name, ROUTINE_DEFINITION AS body FROM information_schema.ROUTINES ' +
            'WHERE ROUTINE_SCHEMA = DATABASE()',
  events:   '/* pwdrop:events */ SELECT EVENT_NAME AS name, EVENT_DEFINITION AS body FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE()',
  generated: '/* pwdrop:generated */ SELECT CONCAT(TABLE_NAME, \'.\', COLUMN_NAME) AS name, GENERATION_EXPRESSION AS body ' +
            'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND GENERATION_EXPRESSION <> \'\'',
  checks:   '/* pwdrop:checks */ SELECT CONSTRAINT_NAME AS name, CHECK_CLAUSE AS body FROM information_schema.CHECK_CONSTRAINTS ' +
            'WHERE CONSTRAINT_SCHEMA = DATABASE()',
  indexes:  '/* pwdrop:indexes */ SELECT INDEX_NAME AS name FROM information_schema.STATISTICS ' +
            'WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'users\' AND COLUMN_NAME = \'password\'',
  fks:      '/* pwdrop:fks */ SELECT CONSTRAINT_NAME AS name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() ' +
            'AND ((TABLE_NAME = \'users\' AND COLUMN_NAME = \'password\') ' +
            'OR (REFERENCED_TABLE_NAME = \'users\' AND REFERENCED_COLUMN_NAME = \'password\'))',
  defCols:  '/* pwdrop:defCols */ SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()',
  lockWait: 'SET SESSION lock_wait_timeout = 5',
  clear:    'UPDATE `users` SET `password` = NULL WHERE `password` IS NOT NULL',
  drop:     'ALTER TABLE `users` DROP COLUMN `password`, ALGORITHM=INPLACE',
  smokeRow: '/* pwdrop:smoke */ SELECT * FROM `users` ORDER BY `user` LIMIT 1',
  smokeUpd: '/* pwdrop:smoke */ UPDATE `users` SET `user_name` = `user_name` WHERE `user` = ?',
};
const QUERY_TIMEOUT_MS = 60_000;
const DDL_TIMEOUT_MS = 120_000;
// the sweep: [label, SQL key, whether every row is a hit (index / fk rows only exist when they name the column)]
// A trigger / view / routine / event / generated column / CHECK on ANOTHER table that says `password` about its own
// column is a hit too: the sweep cannot tell whose column a body means, so it stops and a person reads it.
const SWEEP = [
  ['trigger', 'triggers', false], ['view', 'views', false], ['routine', 'routines', false], ['event', 'events', false],
  ['generated column', 'generated', false], ['CHECK constraint', 'checks', false],
  ['index', 'indexes', true], ['foreign key', 'fks', true],
];

const UNREADABLE_MATTERS = new Set(['views', 'routines', 'events']);
// Where the app stores definitions that can carry SQL or a column name. Fixed identifiers, never input.
const DEFS = [
  ['report_definitions', 'sql_text'], ['report_definition_versions', 'sql_text'], ['admin_saved_queries', 'query_text'],
  ['workflow_steps', 'config'], ['sequence_steps', 'action_config'], ['sequence_steps', 'condition'], ['sequence_steps', 'fire_guard'],
  ['sequence_templates', 'condition'], ['sequence_templates', 'filters'], ['sequence_template_versions', 'template_condition'],
  ['trigger_rules', 'match_config'], ['trigger_rules', 'transform_config'], ['trigger_rule_actions', 'config'],
  ['scheduled_jobs', 'data'], ['hooks', 'filter_config'], ['hooks', 'transform_config'],
  ['hook_targets', 'conditions'], ['hook_targets', 'transform_config'], ['hook_targets', 'body_template'],
  ['email_ingest_rules', 'match_config'], ['email_ingest_rules', 'transform_config'],
  ['phone_ingest_rules', 'match_config'], ['phone_ingest_rules', 'transform_config'],
  ['tools', 'html'], ['tool_versions', 'html'],
];
// the same whole-identifier rule as NAMES_RE, for MySQL's REGEXP (case-insensitive under the column's collation)
const DEF_PATTERN = '(^|[^A-Za-z0-9_$])password([^A-Za-z0-9_$]|$)';
const defCountSql = (t, c) => `/* pwdrop:def */ SELECT COUNT(*) AS n FROM \`${t}\` WHERE CAST(\`${c}\` AS CHAR) REGEXP ?`;

async function q(conn, sql, params = [], timeout = QUERY_TIMEOUT_MS) {
  const [rows] = await conn.query({ sql, timeout }, params);
  return rows;
}

/** The live state, read on `conn`. Counts only. */
async function readState(conn) {
  const [who] = await q(conn, SQL.who);
  const columns = (await q(conn, SQL.columns, [TABLE])).map((c) => ({ ...c }));
  const column = columns.find((c) => c.COLUMN_NAME === COLUMN) || null;
  const [rows] = await q(conn, SQL.rows);
  let values = null;
  if (column) {
    const [v] = await q(conn, SQL.values);
    values = { n: Number(v.n), held: Number(v.held), nohash: Number(v.nohash) };
  }
  const refs = [];
  for (const [label, key, all] of SWEEP) {
    for (const r of await q(conn, SQL[key])) {
      const body = String(r.body == null ? '' : r.body);
      if (all || NAMES_RE.test(body)) refs.push(`${label} ${r.name}${r.tbl ? ` (on ${r.tbl})` : ''}`);
      // a view / routine / event whose definition this account may not read cannot be called clean
      else if (UNREADABLE_MATTERS.has(key) && body.trim() === '') refs.push(`${label} ${r.name} — its definition is not readable by this account, so it cannot be ruled out`);
    }
  }
  // definitions stored in app tables (report SQL, workflow / sequence steps, trigger rules, jobs, hooks, ingest rules, tools)
  const have = new Set((await q(conn, SQL.defCols)).map((r) => `${r.t}.${r.c}`));
  for (const [t, c] of DEFS) {
    if (!have.has(`${t}.${c}`)) continue;
    const [r] = await q(conn, defCountSql(t, c), [DEF_PATTERN]);
    if (Number(r.n) > 0) refs.push(`stored definition ${t}.${c} (${Number(r.n)} row(s) say "password" — read them; if none means this column, it is a person's call)`);
  }
  return { user: who.cu, db: who.db, version: who.v, columns, column, rows: Number(rows.n), values, refs };
}

/** The live state → { present, problems } (pure; the live-build check is run()'s). */
function plan(s) {
  const problems = [];
  if (s.column) {
    for (const k of Object.keys(EXPECT)) {
      if (s.column[k] !== EXPECT[k]) problems.push(`${TABLE}.${COLUMN} ${k} is ${JSON.stringify(s.column[k])}, expected ${JSON.stringify(EXPECT[k])}`);
    }
    if (!s.columns.some((c) => c.COLUMN_NAME === 'password_hash')) problems.push(`${TABLE}.password_hash is missing — this is not the table the script was written for`);
    const v = s.values || { n: NaN, held: NaN, nohash: NaN };
    if (!(v.n === s.rows && v.held >= 0 && v.held <= v.n && v.nohash === 0)) {
      problems.push(`${v.nohash} of ${v.n} users hold a value in ${COLUMN} and have no password_hash (row count ${s.rows}) — ` +
        'that is nobody\'s working sign-in, but find out why before dropping');
    }
  }
  for (const r of s.refs) problems.push(`the schema still names ${COLUMN}: ${r}`);
  return { present: !!s.column, problems };
}

/** A column's definition, for the before / after comparison (key-order-free). */
const defOf = (c) => JSON.stringify([c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE, c.COLUMN_DEFAULT, c.EXTRA,
  c.CHARACTER_SET_NAME, c.COLLATION_NAME, c.COLUMN_COMMENT]);

/** The rolled-back smoke: SELECT * no longer carries the column; a one-row UPDATE matches. → problems. */
async function smoke(conn) {
  const out = [];
  await conn.beginTransaction();
  try {
    const rows = await q(conn, SQL.smokeRow);
    if (!rows.length) out.push('SELECT * FROM users returned no row');
    else {
      if (Object.prototype.hasOwnProperty.call(rows[0], COLUMN)) out.push(`SELECT * still returns ${COLUMN}`);
      const res = await q(conn, SQL.smokeUpd, [rows[0].user]);
      if (!res || res.affectedRows !== 1) out.push(`a one-row UPDATE matched ${res && res.affectedRows} rows`);
    }
  } finally {
    await conn.rollback();
  }
  return out;
}

/**
 * run(conn, { apply, log, live }) → { ok, state, line } — the whole script, testable.
 * live: async () => { ok, detail } — the deployed-backend check (the CLI's liveCheck).
 */
async function run(conn, { apply = false, log = console.log, live } = {}) {
  if (typeof live !== 'function') throw new Error('run(): a live-build check is required');
  log(`\n=== drop ${TABLE}.${COLUMN} (the legacy plaintext column) — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  let s = await readState(conn);
  log(`database ${s.db} on MySQL ${s.version}, connected as ${s.user}; ${s.rows} users, ${s.columns.length} columns`);
  log(s.column
    ? `${TABLE}.${COLUMN}: ${s.column.COLUMN_TYPE} ${s.column.IS_NULLABLE === 'NO' ? 'NOT NULL' : 'NULL'}; ` +
      `${s.values.held} of ${s.values.n} rows still hold a value`
    : `${TABLE}.${COLUMN}: already dropped`);
  let p = plan(s);

  if (!p.present) {
    p.problems.forEach((x) => log('  ✗ ' + x));
    const line = p.problems.length
      ? `NO-GO — the column is gone but ${p.problems.length} problem(s) above remain. Paste this output.`
      : 'ALREADY APPLIED — GO. Nothing to do; the pre-commit hook regenerates ref/database.sql on the next commit.';
    log('\n' + line);
    return { ok: !p.problems.length, state: p.problems.length ? 'dropped-dirty' : 'applied', line };
  }

  const L = await live();
  log(`live backend: ${L.detail}`);
  const problems = p.problems.concat(L.ok ? [] : ['the backend that stops naming the column is not confirmed live (above)']);
  if (problems.length) {
    problems.forEach((x) => log('  ✗ ' + x));
    const line = `NO-GO — ${problems.length} problem(s) above. Nothing was changed.`;
    log('\n' + line);
    return { ok: false, state: 'blocked', line };
  }
  log('  ✓ the column is exactly varchar(255) NULL, nobody depends on it, nothing else names it, the new backend is live');
  if (!apply) {
    const line = 'CHECK OK — GO. Next: node scripts/usersPasswordColumnDrop.js --apply';
    log('\n' + line);
    return { ok: true, state: 'check', line };
  }

  await q(conn, SQL.lockWait);
  s = await readState(conn);          // re-read on the session that will write
  p = plan(s);
  if (!p.present || p.problems.length) {
    p.problems.forEach((x) => log('  ✗ ' + x));
    const line = `NO-GO — the state changed between CHECK and apply${p.present ? '' : ' (the column is already gone)'}. ` +
      'Nothing was changed by this run; run it again.';
    log('\n' + line);
    return { ok: false, state: 'changed', line };
  }

  if (s.values.held > 0) {
    const res = await q(conn, SQL.clear);
    log(`  ✓ ${SQL.clear} — ${res && res.affectedRows} rows`);
    const [v] = await q(conn, SQL.values);
    if (Number(v.held) !== 0) {
      const line = `NO-GO — ${Number(v.held)} rows hold a value again right after the clear: something is still writing the column. ` +
        'The column was NOT dropped; find the writer, then run it again.';
      log('\n' + line);
      return { ok: false, state: 'still-written', line };
    }
  } else {
    log('  ✓ nothing to clear (every row is already NULL)');
  }
  await q(conn, SQL.drop, [], DDL_TIMEOUT_MS);
  log(`  ✓ ${SQL.drop}`);

  const after = await readState(conn);
  const issues = [];
  if (after.column) issues.push(`${TABLE}.${COLUMN} is still there`);
  const want = s.columns.filter((c) => c.COLUMN_NAME !== COLUMN).map(defOf);
  const got = after.columns.map(defOf);
  if (JSON.stringify(want) !== JSON.stringify(got)) issues.push('the other columns do not read back exactly as before (definition or order)');
  if (after.rows !== s.rows) issues.push(`the row count went from ${s.rows} to ${after.rows}`);
  for (const r of after.refs) issues.push(`the schema still names ${COLUMN}: ${r}`);
  if (!issues.length) issues.push(...await smoke(conn));
  if (issues.length) {
    issues.forEach((x) => log('  ✗ ' + x));
    const line = `NO-GO — the drop ran but the result does not verify. Paste this output; the record is ${RECORD}.`;
    log('\n' + line);
    return { ok: false, state: 'verify-failed', line };
  }
  log(`  ✓ verified: ${after.columns.length} columns as before minus ${COLUMN}, ${after.rows} rows, sweep clean, ` +
    'SELECT * and a one-row UPDATE fine (rolled back)');
  const line = `APPLIED — GO. ${TABLE}.${COLUMN} is gone. Next: any commit regenerates ref/database.sql (pre-commit hook).`;
  log('\n' + line);
  return { ok: true, state: 'applied-now', line };
}

/** git, for the live check: the commit that added this script, and "is a an ancestor of b". Time-limited. */
function gitOf(root) {
  const { execFileSync, spawnSync } = require('child_process');
  return {
    scriptCommit() {
      return execFileSync('git', ['log', '-1', '--format=%H', '--diff-filter=A', '--', 'scripts/usersPasswordColumnDrop.js'],
        { cwd: root, encoding: 'utf8', timeout: 10_000 }).trim() || null;
    },
    // → true | false | null (git does not know one of the commits here)
    isAncestor(a, b) {
      const r = spawnSync('git', ['merge-base', '--is-ancestor', a, b], { cwd: root, timeout: 10_000 });
      return r.status === 0 ? true : r.status === 1 ? false : null;
    },
  };
}

/**
 * The CLI's live-build check: the commit the live image was built from contains the commit that added this
 * script. url: the app's /api/version; fetchImpl / git injectable for tests. → { ok, detail }.
 */
async function liveCheck({ root, url, fetchImpl = fetch, git } = {}) {
  const g = git || gitOf(root);
  const mine = await g.scriptCommit();
  if (!mine || !SHA_RE.test(mine)) return { ok: false, detail: 'this script is not committed here — run it from a checkout of main' };
  let v;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { ok: false, detail: `${url} answered ${res.status}` };
    v = await res.json();
  } catch (e) {
    return { ok: false, detail: `could not read ${url} (${e && e.name === 'TimeoutError' ? 'timed out after 10 s' : e && e.message})` };
  }
  const liveCommit = String((v && v.commit) || '');
  if (!SHA_RE.test(liveCommit)) return { ok: false, detail: `${url} did not name the commit the live build was made from` };
  const yes = await g.isAncestor(mine, liveCommit);
  const short = (x) => x.slice(0, 7);
  if (yes === null) return { ok: false, detail: `this checkout does not know the live commit ${short(liveCommit)} — git fetch, then run again` };
  if (yes !== true) {
    return { ok: false, detail: `live build ${short(liveCommit)} does not contain this script's commit ${short(mine)} — deploy main first` };
  }
  return { ok: true, detail: `build ${short(liveCommit)} contains this script's commit ${short(mine)}` };
}

module.exports = { run, plan, readState, liveCheck, smoke, SQL, EXPECT, NAMES_RE, SWEEP, RECORD, DEFS, DEF_PATTERN, defCountSql };

if (require.main === module) {
  const path = require('path');
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  const root = path.join(__dirname, '..');
  const url = (process.env.APP_URL || 'https://app.4lsg.com').replace(/\/+$/, '') + '/api/version';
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
      const r = await run(conn, { apply, live: () => liveCheck({ root, url }) });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. Nothing was changed unless a line above says ✓.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
