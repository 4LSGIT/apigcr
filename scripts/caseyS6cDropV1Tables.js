#!/usr/bin/env node
// scripts/caseyS6cDropV1Tables.js
//
/**
 * Casey v2 S6c — drop Casey v1's three tables and delete its 24 retired
 * app_settings rows. S6 (c1a9e1b, 2026-11-25) deleted v1 — the service, the
 * page, the routes, every reader and writer of `assistant_chats`,
 * `assistant_chat_messages` and `assistant_action_ledger` — and retired the
 * 23 per-family `casey_*_enabled` switches and `casey_v2_enabled` in
 * lib/settingsRegistry.js (kind `retired`: never served, never reused). The
 * applied SQL is ref/migrations/2026-11-30_casey_s6c_drop_v1_tables.sql;
 * the design record is ref/CASEY_V2_DESIGN.md §9 S6c.
 *
 * USAGE (the MAIN checkout, /Users/FRED/apigcr, on main after the slice
 * landed; .env reaches production, same setup as npm run db:ref):
 *   node scripts/caseyS6cDropV1Tables.js                       # CHECK — read-only
 *   node scripts/caseyS6cDropV1Tables.js --apply               # archive, drop, delete
 *   node scripts/caseyS6cDropV1Tables.js --apply --archive <absolute path>
 *
 * ORDER: this runs AFTER the slice lands and in no hurry — nothing in the
 * backend names the tables (S6 removed every reader), and the slice KEEPS
 * v1's two chat tables in lib/sqlGuard.js's SENSITIVE tier beside v2's, so
 * the tables are covered while they stand and again if the archive ever
 * restores them (S6c review). The archive's default home is the MAIN
 * checkout's gitignored local/archive/ (found through `git rev-parse
 * --git-common-dir`, so a run from a worktree still writes there — a
 * worktree's own local/ dies with `git worktree remove`, ignored files
 * included); a path inside the repo but outside local/ is refused — the chats
 * hold staff questions and the rows they read, and this repo is public.
 *
 * The GO line names the archive DIRECTORY: a run that failed after archiving
 * (or a resume that archived only the rows) leaves earlier files there, and
 * every casey_v1_tables_* file is to be kept — the tables' rows may live only
 * in the first one (S6c review r2).
 *
 * ONE connection (CLAUDE.md: a migration that needs a session). CHECK and
 * --apply alike read the live state and refuse on any of:
 *   - a foreign key from a table OUTSIDE the three into one of them (the
 *     three's own keys — ledger → users, chats → users, messages → chats —
 *     are expected and listed);
 *   - a trigger, view, routine or event whose body names one of the tables,
 *     or whose body information_schema shows EMPTY (an account without the
 *     privilege sees NULL bodies — a sweep that cannot read is not a sweep);
 *   - a stored definition naming one — report SQL (definitions + versions),
 *     saved queries, trigger rules and their actions, ingest rule actions,
 *     hooks and hook targets, scheduled jobs, workflow and sequence steps,
 *     campaign segments, tools (CLAUDE.md's column-drop gate: a soak cannot
 *     reveal these readers; the LIKE is coarse on purpose — any `assistant_`
 *     reference is a human's to read);
 *   - the checkout's registry failing to load, or a frozen key it still
 *     serves (kind other than `retired`): the row is live again, not debris.
 * --apply then: SET SESSION lock_wait_timeout = 5 (the global default is a
 * year; a metadata lock queued behind a long transaction stalls every query
 * on the table), re-reads and re-asserts on that session, and
 *   1. ARCHIVES every row of the three tables, with each table's SHOW CREATE
 *      TABLE, and the settings rows (SELECT *), as ONE JSON file (mode 600)
 *      named with the full timestamp and opened with 'wx' — an archive is
 *      NEVER overwritten (the S6c review's scenario: a run that failed after
 *      archiving, rerun the same day, rewrote the archive with the rows that
 *      were left). The file is re-read and compared with a fresh live
 *      count of every table and of the settings rows — a short archive, or a
 *      row that arrived in between, is a NO-GO with nothing changed.
 *   2. ONE `DROP TABLE a, b, c` for whichever tables stand — atomic DDL on
 *      MySQL 8: a metadata-lock timeout on any of them (the ledger and the
 *      chats both lock `users`, their FK parent, so an open transaction that
 *      merely read `users` blocks them) leaves ALL of them standing. Never
 *      one statement per table: a drop that stopped half-way is a state no
 *      rerun can archive whole.
 *   3. DELETE the retired rows from app_settings (exactly the frozen keys
 *      that are present; affectedRows must equal that count).
 * Verified after: the tables are gone, the rows are gone, the sweep is
 * clean, users has the row count it had (the ledger's FK pointed AT users;
 * dropping the child cannot touch the parent — asserted anyway), and in a
 * ROLLED-BACK transaction a one-row UPDATE on users matches.
 * RE-RUNNABLE: a run that stopped after the DROP deletes the rows on the
 * next --apply (that run writes its own archive of what is left; the earlier
 * file holds the tables); with everything gone, CHECK and --apply re-verify
 * the end state and change nothing. Ends on ONE GO / NO-GO line.
 *
 * ROLLBACK: the archive file — each table's CREATE TABLE statement and its
 * rows, the settings rows with their values (the restore is exercised in
 * tests/caseyS6c.mysql.test.js). The restored tables are SENSITIVE from the
 * moment they exist. No deploy either way: nothing in the code reads or
 * writes any of it.
 */
'use strict';

const fs = require('fs');
const path = require('path');

// Children before parents: messages → chats (fk_assistant_chat_messages_chat).
const TABLES = Object.freeze(['assistant_chat_messages', 'assistant_action_ledger', 'assistant_chats']);
const PK = Object.freeze({ assistant_chat_messages: 'id', assistant_action_ledger: 'created_at, user_id, draft_id', assistant_chats: 'id' });
// The three tables' own foreign keys, as named in ref/database.sql — expected, never a problem.
const OWN_FKS = Object.freeze(['fk_assistant_action_ledger_user', 'fk_assistant_chats_user', 'fk_assistant_chat_messages_chat']);

// HISTORIC (CLAUDE.md: a one-shot script freezes what it read). The 24 keys S6
// retired in lib/settingsRegistry.js, 2026-11-24. The registry is consulted
// only to refuse a key that is LIVE again; a key a LOADED registry no longer
// has is still deleted here. A registry that does not load is a NO-GO.
const RETIRED_KEYS = Object.freeze([
  'casey_hook_authoring_enabled', 'casey_workflow_authoring_enabled', 'casey_workflow_start_enabled',
  'casey_sequence_authoring_enabled', 'casey_sequence_enroll_enabled', 'casey_contact_relations_enabled',
  'casey_record_edits_enabled', 'casey_case_contacts_enabled', 'casey_case_pipeline_enabled',
  'casey_checklists_enabled', 'casey_documents_enabled', 'casey_case_docket_enabled', 'casey_forms_enabled',
  'casey_mail_triage_enabled', 'casey_document_relink_enabled', 'casey_mail_attachments_enabled',
  'casey_document_sync_roots_enabled', 'casey_form_templates_enabled', 'casey_send_enabled',
  'casey_answer_streaming_enabled', 'casey_report_authoring_enabled', 'casey_ingest_authoring_enabled',
  'casey_code_actions_enabled', 'casey_v2_enabled',
]);

// A table's name as a whole identifier (word boundaries that respect `_` and `$`).
const NAMES_RE = /(^|[^A-Za-z0-9_$])assistant_(chats|chat_messages|action_ledger)([^A-Za-z0-9_$]|$)/i;
// The stored-definition sweep: the text / JSON columns of every store whose
// contents can name a table in a query, a condition or a transform (the live
// schema, 2026-11-30). Not swept, by the review's reading: form_templates,
// pages, ui_config, portal_cards, pipeline_stage_requirements — their JSON
// shapes carry no table names; `query_db` steps are allowlisted by table and
// code bodies run in the guest with no DB access, so none of these could
// reach the v1 tables anyway.
const STORED = Object.freeze([
  ['report_definitions', ['sql_text', 'params', 'columns_meta', 'viz', 'caveats', 'description']],
  ['report_definition_versions', ['sql_text', 'params', 'columns_meta', 'viz', 'caveats', 'description']],
  ['admin_saved_queries', ['query_text']],
  ['trigger_rules', ['match_config', 'transform_config', 'description']],
  ['trigger_rule_actions', ['config']],
  ['email_ingest_rule_actions', ['config']],
  ['phone_ingest_rule_actions', ['config']],
  ['hooks', ['filter_config', 'transform_config', 'description']],
  ['hook_targets', ['headers', 'body_template', 'config', 'conditions', 'transform_config']],
  ['scheduled_jobs', ['data', 'description']],
  ['workflow_steps', ['config', 'error_policy', 'note']],
  ['sequence_steps', ['action_config', 'timing', 'condition', 'fire_guard', 'error_policy']],
  ['campaign_segments', ['filter_json']],
  ['tools', ['html', 'visible_to']],
]);
const LIKE = "'%assistant\\_%'";
const storedSql = (t, cols) => `/* s6c:stored */ SELECT COUNT(*) AS n FROM \`${t}\` WHERE ` +
  cols.map((c) => `CAST(\`${c}\` AS CHAR) LIKE ${LIKE}`).join(' OR ');
const inList = (n) => Array.from({ length: n }, () => '?').join(',');

const SQL = {
  who:      '/* s6c:who */ SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v',
  tables:   '/* s6c:tables */ SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ' +
            `AND TABLE_NAME IN (${inList(TABLES.length)})`,
  count:    (t) => `/* s6c:count */ SELECT COUNT(*) AS n FROM \`${t}\``,
  rows:     (t) => `/* s6c:rows */ SELECT * FROM \`${t}\` ORDER BY ${PK[t]}`,
  create:   (t) => `/* s6c:create */ SHOW CREATE TABLE \`${t}\``,
  fks:      '/* s6c:fks */ SELECT CONSTRAINT_NAME AS name, TABLE_NAME AS tbl, REFERENCED_TABLE_NAME AS ref ' +
            'FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() ' +
            `AND (TABLE_NAME IN (${inList(TABLES.length)}) OR REFERENCED_TABLE_NAME IN (${inList(TABLES.length)}))`,
  triggers: '/* s6c:triggers */ SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tbl, ACTION_STATEMENT AS body ' +
            'FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()',
  views:    '/* s6c:views */ SELECT TABLE_NAME AS name, VIEW_DEFINITION AS body FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE()',
  routines: '/* s6c:routines */ SELECT ROUTINE_NAME AS name, ROUTINE_DEFINITION AS body FROM information_schema.ROUTINES ' +
            'WHERE ROUTINE_SCHEMA = DATABASE()',
  events:   '/* s6c:events */ SELECT EVENT_NAME AS name, EVENT_DEFINITION AS body FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE()',
  settings: `/* s6c:settings */ SELECT * FROM \`app_settings\` WHERE \`key\` IN (${inList(RETIRED_KEYS.length)}) ORDER BY \`key\``,
  users:    '/* s6c:users */ SELECT COUNT(*) AS n FROM `users`',
  lockWait: 'SET SESSION lock_wait_timeout = 5',
  drop:     (tables) => `DROP TABLE ${tables.map((t) => `\`${t}\``).join(', ')}`,
  delete:   (n) => `/* s6c:delete */ DELETE FROM \`app_settings\` WHERE \`key\` IN (${inList(n)})`,
  smokeRow: '/* s6c:smoke */ SELECT `user` FROM `users` ORDER BY `user` LIMIT 1',
  smokeUpd: '/* s6c:smoke */ UPDATE `users` SET `user_name` = `user_name` WHERE `user` = ?',
};
const QUERY_TIMEOUT_MS = 60_000;
const DDL_TIMEOUT_MS = 120_000;
const SWEEP = [['trigger', 'triggers'], ['view', 'views'], ['routine', 'routines'], ['event', 'events']];

async function q(conn, sql, params = [], timeout = QUERY_TIMEOUT_MS) {
  const [rows] = await conn.query({ sql, timeout }, params);
  return rows;
}

/**
 * The kind the checkout's registry gives each frozen key: 'retired', another
 * kind (live again), or null when a LOADED registry no longer has it.
 * → { kinds, error } — `error` set when the registry did not load or has no
 * SETTINGS (fail CLOSED: plan() refuses). Injectable loader for tests.
 */
function registryKinds(load) {
  let reg;
  try {
    reg = (load || (() => require('../lib/settingsRegistry')))();
  } catch (e) {
    return { kinds: null, error: `lib/settingsRegistry.js did not load: ${e && e.message}` };
  }
  if (!reg || !reg.SETTINGS || typeof reg.SETTINGS !== 'object') return { kinds: null, error: 'lib/settingsRegistry.js has no SETTINGS export' };
  const kinds = {};
  for (const k of RETIRED_KEYS) kinds[k] = reg.SETTINGS[k] ? String(reg.SETTINGS[k].kind) : null;
  return { kinds, error: null };
}

/** The live counts: each standing table's rows, the settings rows. */
async function readCounts(conn) {
  const present = new Set((await q(conn, SQL.tables, [...TABLES])).map((r) => r.name));
  const counts = {};
  for (const t of TABLES) counts[t] = present.has(t) ? Number((await q(conn, SQL.count(t)))[0].n) : null;
  const settings = (await q(conn, SQL.settings, [...RETIRED_KEYS])).map((r) => ({ ...r }));
  return { present: TABLES.filter((t) => present.has(t)), counts, settings };
}

/** The live state, read on `conn`. `registry` = registryKinds()'s result (injectable). */
async function readState(conn, { registry } = {}) {
  const [who] = await q(conn, SQL.who);
  const { present, counts, settings } = await readCounts(conn);
  const fks = await q(conn, SQL.fks, [...TABLES, ...TABLES]);
  const refs = [];
  for (const f of fks) {
    const own = OWN_FKS.includes(f.name) && TABLES.includes(f.tbl);
    if (!own) refs.push(`foreign key ${f.name} on ${f.tbl} → ${f.ref}`);
  }
  const unreadable = [];
  for (const [label, key] of SWEEP) {
    for (const r of await q(conn, SQL[key])) {
      const body = r.body == null ? '' : String(r.body);
      const where = `${label} ${r.name}${r.tbl ? ` (on ${r.tbl})` : ''}`;
      if (!body.trim()) unreadable.push(where);
      const onTable = r.tbl && TABLES.includes(String(r.tbl));
      if (onTable || NAMES_RE.test(body)) refs.push(where);
    }
  }
  const stored = [];
  for (const [t, cols] of STORED) {
    const [r] = await q(conn, storedSql(t, cols));
    if (Number(r.n) > 0) stored.push(`${t}: ${r.n} row(s)`);
  }
  const [u] = await q(conn, SQL.users);
  const reg = registry || registryKinds();
  return {
    user: who.cu, db: who.db, version: who.v, present, counts,
    ownFks: fks.filter((f) => OWN_FKS.includes(f.name) && TABLES.includes(f.tbl)).map((f) => f.name).sort(),
    refs, unreadable, stored, settings, users: Number(u.n), kinds: reg.kinds, registryError: reg.error,
  };
}

/** The live state → { present (anything left to do), problems } (pure). */
function plan(s) {
  const problems = [];
  for (const r of s.refs) problems.push(`the schema still names a v1 table: ${r}`);
  for (const r of s.unreadable || []) problems.push(`the sweep could not read the body of ${r} (information_schema shows it empty — a privilege gap?)`);
  for (const r of s.stored) problems.push(`a stored definition names a v1 table: ${r}`);
  if (s.registryError) problems.push(`the registry cross-check cannot run: ${s.registryError}`);
  else {
    for (const k of RETIRED_KEYS) {
      const kind = s.kinds[k];
      if (kind != null && kind !== 'retired') problems.push(`app_settings key ${k} is kind '${kind}' in this checkout's registry — live, not retired`);
    }
  }
  const unknown = s.settings.map((r) => r.key).filter((k) => !RETIRED_KEYS.includes(k));
  for (const k of unknown) problems.push(`the settings read returned a key outside the frozen list: ${k}`);
  return { present: s.present.length > 0 || s.settings.length > 0, problems };
}

const SCRIPT_ROOT = path.join(__dirname, '..');   // the checkout this file runs from (a worktree, perhaps)

/**
 * The repo root whose local/ holds the archive: the MAIN checkout's, even when
 * run from a worktree (`git rev-parse --git-common-dir` is the main .git).
 * NULL when git cannot tell (no git, not a repo) — never a silent fallback to
 * the running checkout, whose local/ dies with `git worktree remove` (S6c
 * review). Injectable for tests.
 */
function mainRoot(root, exec) {
  try {
    const run = exec || ((args) => require('child_process').execFileSync('git', args,
      { cwd: root, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
    const common = run(['rev-parse', '--git-common-dir']);
    if (common) return path.dirname(path.resolve(root, common));
  } catch (e) { /* null below */ }
  return null;
}
const DEFAULT_ROOT = mainRoot(SCRIPT_ROOT);   // run()'s and the CLI's archive home; null → --apply needs --archive

/**
 * The archive path's rule: never inside ANY of the given repo roots (the main
 * checkout AND the checkout running the script) unless under that root's
 * local/ (gitignored). → problem or null.
 */
function archivePathProblem(file, roots) {
  const abs = path.resolve(file);
  for (const root of [].concat(roots).filter(Boolean)) {
    const r = path.resolve(root) + path.sep;
    if (abs.startsWith(r) && !abs.startsWith(path.join(r, 'local') + path.sep)) {
      return `the archive path ${abs} is inside the repo (${path.resolve(root)}) but not under its local/ — the chats must never enter the public repo`;
    }
  }
  return null;
}

const stamp = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[:]/g, '');   // 2026-11-30T153000Z
const defaultArchive = (root, now) => path.join(root, 'local', 'archive', `casey_v1_tables_${stamp(now)}.json`);

/** Write the archive (never over an existing file), re-read it, re-count live; → { file, problems }. */
async function archive(conn, s, file, { now = () => new Date() } = {}) {
  const out = { archived_at: now().toISOString(), database: s.db, mysql: s.version, tables: {}, app_settings: s.settings };
  for (const t of s.present) {
    const [c] = await q(conn, SQL.create(t));
    const ddl = c && (c['Create Table'] || c.create || Object.values(c)[1]);
    out.tables[t] = { create: String(ddl || ''), rows: await q(conn, SQL.rows(t)) };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(out, null, 1), { mode: 0o600, flag: 'wx' });   // 'wx': an existing archive is never overwritten
  const back = JSON.parse(fs.readFileSync(file, 'utf8'));
  const live = await readCounts(conn);          // fresh: a row that arrived while we wrote is a mismatch
  const problems = [];
  for (const t of TABLES) {
    const archived = back.tables && back.tables[t] && Array.isArray(back.tables[t].rows) ? back.tables[t].rows.length : null;
    if (live.counts[t] == null && archived == null) continue;
    if (archived !== live.counts[t]) problems.push(`the archive holds ${archived == null ? 'no' : archived} ${t} row(s), the table ${live.counts[t] == null ? 'is gone' : live.counts[t]}`);
    if (!(back.tables && back.tables[t] && /^CREATE TABLE /.test(back.tables[t].create))) problems.push(`the archive has no CREATE TABLE for ${t}`);
  }
  const m = Array.isArray(back.app_settings) ? back.app_settings.length : -1;
  if (m !== live.settings.length) problems.push(`the archive holds ${m} settings row(s), the table ${live.settings.length}`);
  return { file, problems };
}

/** The rolled-back smoke: a one-row UPDATE on users matches. → problems. */
async function smoke(conn) {
  const out = [];
  await conn.beginTransaction();
  try {
    const rows = await q(conn, SQL.smokeRow);
    if (!rows.length) out.push('users returned no row');
    else {
      const res = await q(conn, SQL.smokeUpd, [rows[0].user]);
      if (!res || res.affectedRows !== 1) out.push(`a one-row UPDATE on users matched ${res && res.affectedRows} rows`);
    }
  } finally {
    await conn.rollback();
  }
  return out;
}

const describe = (s) => {
  const t = TABLES.map((x) => `${x}: ${s.counts[x] == null ? 'already dropped' : s.counts[x] + ' rows'}`).join('; ');
  return `${t}; ${s.settings.length} of ${RETIRED_KEYS.length} retired app_settings rows present`;
};

/**
 * run(conn, { apply, archiveFile, root, log, registry, now }) → { ok, state, line, archive? } — the whole script, testable.
 * root: where the archive's local/ lives — the MAIN checkout (DEFAULT_ROOT); archiveFile overrides the default name under it.
 */
async function run(conn, { apply = false, archiveFile, root = DEFAULT_ROOT, log = console.log, registry, now } = {}) {
  log(`\n=== Casey v2 S6c — drop v1's tables, delete its retired settings — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  let s = await readState(conn, { registry });
  log(`database ${s.db} on MySQL ${s.version}, connected as ${s.user}; ${s.users} users`);
  log(describe(s));
  if (s.ownFks.length) log(`own foreign keys (expected, dropped with the tables): ${s.ownFks.join(', ')}`);
  let p = plan(s);

  if (!p.present) {
    p.problems.forEach((x) => log('  ✗ ' + x));
    const line = p.problems.length
      ? `NO-GO — the tables and rows are gone but ${p.problems.length} problem(s) above remain. Paste this output.`
      : 'ALREADY APPLIED — GO. Nothing to do; the pre-commit hook regenerates ref/database.sql on the next commit.';
    log('\n' + line);
    return { ok: !p.problems.length, state: p.problems.length ? 'dropped-dirty' : 'applied', line };
  }
  if (apply) log(`archive home: ${root ? path.join(root, 'local', 'archive') : '(unknown — git could not name the main checkout)'}`);
  const file = archiveFile || (root ? defaultArchive(root, now ? now() : new Date()) : null);
  const pathProblem = !apply ? null
    : !file ? 'no archive path: git could not name the main checkout, so pass --archive <absolute path outside the repo>'
    : archivePathProblem(file, [root, SCRIPT_ROOT]);
  const problems = p.problems.concat(pathProblem ? [pathProblem] : []);
  if (problems.length) {
    problems.forEach((x) => log('  ✗ ' + x));
    const line = `NO-GO — ${problems.length} problem(s) above. Nothing was changed.`;
    log('\n' + line);
    return { ok: false, state: 'blocked', line };
  }
  log('  ✓ no foreign key from outside, no trigger / view / routine / event (all bodies readable), no stored definition names ' +
      'a v1 table; the registry loaded and every frozen key is retired (or gone) in it');
  if (!apply) {
    const line = 'CHECK OK — GO. Next: node scripts/caseyS6cDropV1Tables.js --apply';
    log('\n' + line);
    return { ok: true, state: 'check', line };
  }

  await q(conn, SQL.lockWait);
  s = await readState(conn, { registry });          // re-read on the session that will DROP
  p = plan(s);
  if (!p.present || p.problems.length) {
    p.problems.forEach((x) => log('  ✗ ' + x));
    const line = `NO-GO — the state changed between CHECK and apply${p.present ? '' : ' (everything is already gone)'}. ` +
      'Nothing was changed by this run; run it again.';
    log('\n' + line);
    return { ok: false, state: 'changed', line };
  }

  const a = await archive(conn, s, file, { now });
  if (a.problems.length) {
    a.problems.forEach((x) => log('  ✗ ' + x));
    const line = `NO-GO — the archive at ${a.file} does not match the live rows. Nothing was dropped or deleted; the file stays (never reused).`;
    log('\n' + line);
    return { ok: false, state: 'archive-failed', line, archive: a.file };
  }
  log(`  ✓ archived ${s.present.map((t) => `${s.counts[t]} ${t}`).join(', ')}${s.present.length ? ' and ' : ''}` +
      `${s.settings.length} settings row(s) → ${a.file}`);

  if (s.present.length) {
    await q(conn, SQL.drop(s.present), [], DDL_TIMEOUT_MS);     // ONE statement: all or none
    log(`  ✓ ${SQL.drop(s.present)}`);
  }
  if (s.settings.length) {
    const keys = s.settings.map((r) => r.key);
    const res = await q(conn, SQL.delete(keys.length), keys);
    log(`  ✓ DELETE FROM app_settings — ${res.affectedRows} row(s)`);
    if (res.affectedRows !== keys.length) {
      const line = `NO-GO — the DELETE matched ${res.affectedRows} rows, ${keys.length} were present. Paste this output; the archive is ${a.file}.`;
      log('\n' + line);
      return { ok: false, state: 'verify-failed', line, archive: a.file };
    }
  }

  const after = await readState(conn, { registry });
  const issues = [];
  for (const t of after.present) issues.push(`${t} is still there`);
  if (after.settings.length) issues.push(`${after.settings.length} retired settings row(s) remain: ${after.settings.map((r) => r.key).join(', ')}`);
  if (after.users !== s.users) issues.push(`users went from ${s.users} to ${after.users} rows`);
  for (const r of after.refs) issues.push(`the schema still names a v1 table: ${r}`);
  if (!issues.length) issues.push(...await smoke(conn));
  if (issues.length) {
    issues.forEach((x) => log('  ✗ ' + x));
    const line = `NO-GO — the changes ran but the result does not verify. Paste this output; the archive is ${a.file}.`;
    log('\n' + line);
    return { ok: false, state: 'verify-failed', line, archive: a.file };
  }
  log(`  ✓ verified: the three tables are gone, the retired rows are gone, sweep clean, ${after.users} users as before, ` +
      'a one-row UPDATE on users fine (rolled back)');
  const line = `APPLIED — GO. v1's tables and settings rows are gone. KEEP every casey_v1_tables_* file in ${path.dirname(a.file)} ` +
    `(gitignored; the only copies${s.present.length ? '' : " — this run archived only the settings rows; the tables' rows are in an earlier file there"}). ` +
    'Next: any commit regenerates ref/database.sql (pre-commit hook).';
  log('\n' + line);
  return { ok: true, state: 'applied-now', line, archive: a.file };
}

module.exports = { run, plan, readState, readCounts, archive, archivePathProblem, defaultArchive, mainRoot, registryKinds, smoke,
  SQL, TABLES, RETIRED_KEYS, OWN_FKS, NAMES_RE, STORED, storedSql, SCRIPT_ROOT, DEFAULT_ROOT };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const ai = argv.indexOf('--archive');
  const archiveFile = ai >= 0 ? argv[ai + 1] : undefined;
  if (ai >= 0 && !archiveFile) { console.log('--archive needs a path\n\nNO-GO — nothing was changed.'); process.exit(1); }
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
      const r = await run(conn, { apply, archiveFile });   // root: DEFAULT_ROOT, the main checkout
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. Nothing was dropped or deleted unless a ` +
        '"✓ DROP TABLE" / "✓ DELETE" line appears above; an archive written by this run (a "✓ archived" line) stays where it says.');
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
