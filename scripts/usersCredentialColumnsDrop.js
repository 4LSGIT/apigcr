#!/usr/bin/env node
// scripts/usersCredentialColumnsDrop.js
//
/**
 * Drop users.password_hash, users.reset_token and users.reset_expires. Staff
 * credentials live in user_secrets (lib/userSecrets.js, ref/AI_CONTEXT.md §30);
 * the app neither reads nor writes the three on `users`. The index on
 * reset_token goes with its column. Then the COMMENT on users.password_version,
 * which says the hash is written in the same statement, is made true. The SQL
 * is recorded in ref/migrations/2026-12-24_users_credential_columns_drop.sql.
 *
 * USAGE (repo root of an up-to-date main; .env reaches production, same setup
 * as npm run db:ref):
 *   node scripts/usersCredentialColumnsDrop.js            # CHECK — read-only
 *   node scripts/usersCredentialColumnsDrop.js --apply    # drop, then the comment
 *
 * WHEN: once the code that stopped naming the columns is LIVE and nothing older
 * is still serving — the reverse of the usual SQL-first order, because this is
 * a drop. The script checks what it can: the commit the live image was built
 * from (`commit` of https://app.4lsg.com/api/version, whatever this machine's
 * environment says) must contain the newest commit on
 * origin/main that ADDED tests/helpers/usersLegacyColumns.js (it landed with
 * that code), and lib/userSecrets.js AT the live commit must hold no UPDATE of
 * `users` but the version bump — a later revert fails the second. An older
 * revision still draining its last requests is not visible to it: wait a few
 * minutes after the deploy. After the drop, no build from before that code can
 * serve, 48a35d0 included, and there is no way back.
 *
 * ONE connection (CLAUDE.md: a migration that needs a session). Before any
 * write, CHECK and --apply alike assert:
 *   - the three columns are exactly as they were defined, all three there;
 *   - every users row has a user_secrets row. Values are NOT compared: users
 *     stopped being written, so they differ after the next new password;
 *   - nothing else names the columns: no trigger, view, routine, event,
 *     generated column, CHECK constraint, foreign key, nor any index but the
 *     one on reset_token (a trigger naming a dropped column lets the DROP
 *     succeed and then fails every UPDATE on the table), and no definition
 *     stored in an app table (DEFS: 80 columns). A trigger, routine or event
 *     that names `users` together with a `*`, TABLE users or a NATURAL JOIN is
 *     a stop as well: its text does not list the columns it takes. (Not looked
 *     for: an INSERT INTO users with no column list.) A name found is a stop
 *     even when it means another table's column: a person reads the rows, with
 *     the query printed for each stored definition, and then edits the
 *     definition, or — another table's column, or a history row nobody should
 *     edit — takes the entry out of DEFS in a reviewed commit, which leaves that
 *     whole column out of the sweep. There is no flag that skips it;
 *   - this account can see all of that: information_schema leaves out, without a
 *     word, what an account has no privilege on. SHOW GRANTS must show ALL
 *     PRIVILEGES, or SELECT, SHOW VIEW, TRIGGER, EVENT and one that lists
 *     routines, in exactly one of these forms: ON *.*, ON `db`.*, or ON `db`.*
 *     with EVERY underscore escaped (what *.* gives counts together with one of
 *     the other two). NO-GO by design: a privilege held only through a role, a
 *     grant on any other pattern that could mean this schema, two schema grants
 *     that both do, any partial revoke. A view / routine / event listed without
 *     its definition is a stop too;
 *   - the new code is live (above).
 * It never reads or prints a credential — counts only. There is NO rollback of
 * the values, by design.
 * --apply then, on that one session: SET SESSION lock_wait_timeout = 5 (the
 * global default is a year), re-reads and re-asserts, and runs the two ALTERs
 * in SQL.drop and SQL.comment. The drop is one statement: all three columns or
 * none. INPLACE, not INSTANT, on purpose: INSTANT is metadata only and leaves
 * the old values in the table's pages; INPLACE rebuilds the table (a handful
 * of rows). Verified after: the columns and the index are gone, every other
 * column is exactly as before (definition and order; password_version's comment
 * aside), the row counts are unchanged, the sweep is clean, and in a
 * ROLLED-BACK transaction the sign-in read finds everyone and a one-row UPDATE
 * matches.
 * RE-RUNNABLE: stopped between the two ALTERs, the next --apply writes the
 * comment; with both done, CHECK and --apply re-run the checks and change
 * nothing. Ends on ONE GO / NO-GO line, which names the next command; one that
 * stops after the DROP says that the columns ARE dropped.
 *
 * COLUMN GRANTS: a DROP leaves a per-column GRANT on the dropped name behind in
 * mysql.columns_priv (harmless until a column of that name comes back). The
 * script counts them when its account may read that table and prints what to run
 * as root when it may not, or when it finds some. It revokes nothing. Only if
 * that query lists yc_report does the report account need its grants made again
 * (reportGrantUserProvision.js --apply --rotate), and then REPORT_DB_PASSWORD
 * must be the password Cloud Run ALREADY holds: with another one the live
 * report pool loses its login.
 */
'use strict';

const TABLE = 'users';
const SECRETS = 'user_secrets';
const RECORD = 'ref/migrations/2026-12-24_users_credential_columns_drop.sql';
const CMD = 'node scripts/usersCredentialColumnsDrop.js';

const col = (type, coll, comment = '') => ({
  COLUMN_TYPE: type, IS_NULLABLE: 'YES', COLUMN_DEFAULT: null, EXTRA: '',
  CHARACTER_SET_NAME: coll ? 'utf8mb4' : null, COLLATION_NAME: coll, COLUMN_COMMENT: comment,
});
/** The three, as they stand on 2026-12-24. */
const EXPECT = {
  password_hash: col('varchar(255)', 'utf8mb4_general_ci'),
  reset_token: col('varchar(64)', 'utf8mb4_bin', 'password-reset bearer; 22-char base62 via lib/token, legacy 64-hex; _bin: case-sensitive'),
  reset_expires: col('datetime', null),
};
const COLUMNS = Object.keys(EXPECT);
const INDEX = 'idx_reset_token';          // (reset_token): it goes with the column

const VERSION = 'password_version';
const VERSION_EXPECT = { COLUMN_TYPE: 'int unsigned', IS_NULLABLE: 'NO', COLUMN_DEFAULT: '0', EXTRA: '' };
const VERSION_OLD = require('./usersPasswordVersionAdd').COMMENT;
const VERSION_NEW = 'Which password this person has: 0 until it first changes after the column was added (2026-12-24), +1 with every new password (a change, an emailed reset, an admin set) and when disabling an account clears it - in the SAME transaction that writes user_secrets.password_hash, by lib/userSecrets.js alone, this row locked first. Sign-in and the superuser step-up read it together with the hash, in one statement, and carry it in their token (pwv); the AI-app consent approves only when the token\'s equals this, read under a share lock. A counter, not a time: a sign-in racing a change is signed after it. Never shown to staff (USER_STRIP)';
const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;

// A column's name as a whole identifier (word boundaries that respect `_` and `$`), read the same by JavaScript and by
// MySQL. An escape written out in the text ends in a letter or a digit and is a boundary too: \n \r \t \b \f \v \0 \xHH
// \uHHHH (JSON read as text spells a newline that way) and %HH in an address, encoded over or not. The backslash is
// matched as "not a word character", so ` nreset_token` is a hit as well: rather that than a miss. The name comes first
// and what is before it is looked back at: written the other way round, MySQL gives up on ~100 KB of HTML. It can still
// give up on megabytes: defLooseSql.
const BEFORE = '^|[^A-Za-z0-9_$]|[^A-Za-z0-9_$](?:[nrtbfv0]|x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4})|%(?:25){0,4}[0-9A-Fa-f]{2}';
const DEF_PATTERN = `(?:${COLUMNS.map((c) => `${c}(?<=(?:${BEFORE})${c})`).join('|')})(?:[^A-Za-z0-9_$]|$)`;
const NAMES_RE = new RegExp(DEF_PATTERN, 'i');
const SHA_RE = /^[0-9a-f]{40}$/;
const IN = COLUMNS.map((c) => `'${c}'`).join(', ');

const SQL = {
  who:      '/* credrop:who */ SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v',
  columns:  '/* credrop:columns */ SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, EXTRA, CHARACTER_SET_NAME, ' +
            'COLLATION_NAME, COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ' +
            'ORDER BY ORDINAL_POSITION',
  // counts only, of one moment
  people:   `/* credrop:people */ SELECT COUNT(*) AS n, COALESCE(SUM(s.user IS NULL), 0) AS missing FROM ${TABLE} u LEFT JOIN ${SECRETS} s ON s.user = u.user`,
  triggers: '/* credrop:triggers */ SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tbl, ACTION_STATEMENT AS body ' +
            'FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()',
  views:    '/* credrop:views */ SELECT TABLE_NAME AS name, VIEW_DEFINITION AS body FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE()',
  routines: '/* credrop:routines */ SELECT ROUTINE_NAME AS name, ROUTINE_DEFINITION AS body FROM information_schema.ROUTINES ' +
            'WHERE ROUTINE_SCHEMA = DATABASE()',
  events:   '/* credrop:events */ SELECT EVENT_NAME AS name, EVENT_DEFINITION AS body FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE()',
  generated: '/* credrop:generated */ SELECT CONCAT(TABLE_NAME, \'.\', COLUMN_NAME) AS name, GENERATION_EXPRESSION AS body ' +
            'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND GENERATION_EXPRESSION <> \'\'',
  checks:   '/* credrop:checks */ SELECT CONSTRAINT_NAME AS name, CHECK_CLAUSE AS body FROM information_schema.CHECK_CONSTRAINTS ' +
            'WHERE CONSTRAINT_SCHEMA = DATABASE()',
  // an index on an expression has no COLUMN_NAME: its hidden column is not in `generated`, so its text is read here
  indexes:  '/* credrop:indexes */ SELECT INDEX_NAME AS name, GROUP_CONCAT(COALESCE(COLUMN_NAME, EXPRESSION) ORDER BY SEQ_IN_INDEX) AS body ' +
            `FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${TABLE}' GROUP BY INDEX_NAME`,
  fks:      '/* credrop:fks */ SELECT CONSTRAINT_NAME AS name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() ' +
            `AND ((TABLE_NAME = '${TABLE}' AND COLUMN_NAME IN (${IN}) AND REFERENCED_TABLE_NAME IS NOT NULL) ` +
            `OR (REFERENCED_TABLE_NAME = '${TABLE}' AND REFERENCED_COLUMN_NAME IN (${IN})))`,
  defCols:  '/* credrop:defCols */ SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()',
  // what this account may do: information_schema omits, silently, what it may not see
  mine:     '/* credrop:mine */ SHOW GRANTS FOR CURRENT_USER()',
  keys:     '/* credrop:keys */ SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.STATISTICS ' +
            "WHERE TABLE_SCHEMA = DATABASE() AND INDEX_NAME = 'PRIMARY' ORDER BY TABLE_NAME, SEQ_IN_INDEX",
  grants:   `/* credrop:grants */ SELECT COUNT(*) AS n FROM mysql.columns_priv WHERE Db = DATABASE() AND Table_name = '${TABLE}' AND Column_name IN (${IN})`,
  lockWait: 'SET SESSION lock_wait_timeout = 5',
  drop:     `ALTER TABLE \`${TABLE}\` ${COLUMNS.map((c) => `DROP COLUMN \`${c}\``).join(', ')}, ALGORITHM=INPLACE`,
  // comment-only: the definition is restated exactly, and INSTANT refuses anything more
  comment:  `ALTER TABLE \`${TABLE}\` MODIFY COLUMN \`${VERSION}\` int unsigned NOT NULL DEFAULT 0 COMMENT ${sqlString(VERSION_NEW)}, ALGORITHM=INSTANT`,
  smokeRow: `/* credrop:smoke */ SELECT * FROM \`${TABLE}\` ORDER BY \`user\` LIMIT 1`,
  // the shape of the sign-in read (lib/userSecrets.js personWithHash), counted
  smokeRead: `/* credrop:smoke */ SELECT COUNT(*) AS n, COUNT(s.user) AS held FROM ${TABLE} u LEFT JOIN ${SECRETS} s ON s.user = u.user WHERE u.${VERSION} >= 0 AND (s.password_hash IS NULL OR s.password_hash IS NOT NULL)`,
  smokeUpd: `/* credrop:smoke */ UPDATE ${TABLE} SET ${VERSION} = ${VERSION} + 1 WHERE user = ?`,
};
const QUERY_TIMEOUT_MS = 60_000;
const DDL_TIMEOUT_MS = 120_000;

const SWEEP = [['trigger', 'triggers'], ['view', 'views'], ['routine', 'routines'], ['event', 'events'],
  ['generated column', 'generated'], ['CHECK constraint', 'checks'], ['index', 'indexes'], ['foreign key', 'fks']];
const UNREADABLE_MATTERS = new Set(['views', 'routines', 'events']);
// stored as written: a `SELECT *` in one of these is worked out when it runs (a view's is spelled out when it is made)
const STAR_MATTERS = new Set(['triggers', 'routines', 'events']);
const USERS_RE = /(^|[^A-Za-z0-9_$])users([^A-Za-z0-9_$]|$)/i;
/** Does the text take columns of `users` it does not name: a `*` (COUNT(*) takes none), TABLE users, a NATURAL JOIN? */
const usersStar = (body) => USERS_RE.test(body) && (body.replace(/\bCOUNT\s*\(\s*\*\s*\)/gi, '').includes('*')
  || /\bTABLE\s+(?:`?[\w$]+`?\s*\.\s*)?`?users(?![\w$])/i.test(body) || /\bNATURAL\b/i.test(body));

// listing the schema's objects takes these; ROUTINE is any one of the four
const NEEDS = ['SELECT', 'SHOW VIEW', 'TRIGGER', 'EVENT'];
const LISTS_ROUTINES = ['EXECUTE', 'CREATE ROUTINE', 'ALTER ROUTINE', 'SHOW_ROUTINE'];
const shortOf = (has) => (has.has('ALL PRIVILEGES') ? [] : [...NEEDS.filter((x) => !has.has(x)),
  ...(LISTS_ROUTINES.some((x) => has.has(x)) ? [] : [`one of ${LISTS_ROUTINES.join(' / ')}`])]);
/** Could the name in a schema grant (a LIKE pattern to the server) mean `db`? */
const couldMean = (name, db) => new RegExp(`^${name.replace(/\\([_%\\])|([_%])|([^A-Za-z0-9])/g, (m, lit, wild, other) => (wild ? (wild === '_' ? '.' : '.*') : `\\${lit || other}`))}$`, 'is').test(db);
/**
 * SHOW GRANTS' lines → what this account does not show on the whole schema (pure). Accepted: *.*, `db`.*, and `db`.*
 * with EVERY underscore escaped. The server uses ONE of the schema grants that fit, it does not add them up, so two
 * that fit are not judged, nor is one written as any other pattern; what *.* gives counts with either.
 */
function lacking(grants, db) {
  const spellings = [db, db.replace(/_/g, '\\_')];
  const everywhere = new Set(); const onSchema = new Map(); const taken = [];
  for (const g of grants) {
    const m = /^(GRANT|REVOKE) (.+?) ON (\*\.\*|`(.+?)`\.\*) (?:TO|FROM) /.exec(g);
    if (!m || (m[4] !== undefined && !couldMean(m[4], db))) continue;
    if (m[1] === 'REVOKE') { taken.push(`${m[2]} (revoked on ${m[3]})`); continue; }
    if (m[4] !== undefined && !onSchema.has(m[4])) onSchema.set(m[4], new Set());
    m[2].split(/,\s*/).forEach((x) => (m[4] === undefined ? everywhere : onSchema.get(m[4])).add(x));
  }
  if (!shortOf(everywhere).length) return taken;
  const names = [...onSchema.keys()];
  if (names.length > 1 || names.some((x) => !spellings.includes(x))) {
    return [`one plain grant (${names.map((x) => `\`${x}\`.*`).join(' and ')}: the server uses one of the grants that fit, and a pattern is not judged)`, ...taken];
  }
  return [...shortOf(new Set([...everywhere, ...(names.length ? onSchema.get(names[0]) : [])])), ...taken];
}
// Where the app stores definitions that can carry SQL, a column name or a {{table.column}} placeholder. Fixed
// identifiers, never input; tests/usersCredentialColumnsDrop.test.js holds each to a column of ref/database.sql.
const DEFS = [
  // SQL and code
  ['report_definitions', 'sql_text'], ['report_definitions', 'params'], ['report_definitions', 'viz'],
  ['report_definition_versions', 'sql_text'], ['report_definition_versions', 'params'], ['report_definition_versions', 'viz'],
  ['admin_saved_queries', 'query_text'], ['api_saved_requests', 'url'], ['api_saved_requests', 'body'],
  ['tools', 'html'], ['tool_versions', 'html'], ['pages', 'html'],
  // automations
  ['workflow_steps', 'config'], ['sequence_steps', 'action_config'], ['sequence_steps', 'condition'], ['sequence_steps', 'fire_guard'],
  ['sequence_templates', 'condition'], ['sequence_templates', 'filters'], ['sequence_template_versions', 'template_condition'],
  ['trigger_rules', 'match_config'], ['trigger_rules', 'transform_config'], ['trigger_rule_actions', 'config'],
  ['scheduled_jobs', 'data'], ['hooks', 'filter_config'], ['hooks', 'transform_config'],
  ['hook_targets', 'conditions'], ['hook_targets', 'transform_config'], ['hook_targets', 'body_template'], ['hook_targets', 'config'],
  ['email_ingest_rules', 'match_config'], ['email_ingest_rules', 'transform_config'], ['email_ingest_rule_actions', 'config'],
  ['phone_ingest_rules', 'match_config'], ['phone_ingest_rules', 'transform_config'], ['phone_ingest_rule_actions', 'config'],
  ['email_ingest_log_suppressions', 'match_config'], ['phone_log_suppressions', 'match_config'],
  ['pipeline_stages', 'config'], ['pipeline_stage_requirements', 'detector_config'],
  // forms, templates, settings
  ['form_templates', 'definition'], ['form_templates', 'draft_definition'], ['contract_templates', 'body'], ['contract_templates', 'prefill_schema'],
  ['email_designs', 'html'], ['email_designs', 'text'], ['portal_cards', 'body_template'], ['portal_cards', 'conditions'],
  ['booking_views', 'confirm_template'], ['campaigns', 'subject'], ['campaigns', 'body'], ['campaign_segments', 'filter_json'],
  ['cta_links', 'options'], ['field_defs', 'show_when'], ['ui_config', 'config'], ['shared_values', 'v'], ['app_settings', 'value'],
  // the rest of the same tables, and their versions
  ['workflow_steps', 'error_policy'], ['sequence_steps', 'timing'], ['sequence_steps', 'error_policy'],
  ['hook_targets', 'url'], ['hook_targets', 'headers'], ['api_saved_requests', 'headers'], ['credentials', 'config'],
  ['form_template_versions', 'definition'], ['field_defs', 'options'], ['field_defs', 'validation'], ['field_defs', 'default_value'],
  ['contract_templates', 'placement_json'], ['contract_templates', 'completion_targets'],
  ['email_designs', 'design_json'], ['email_credentials', 'signature_html'],
  ['brands', 'manage_cancel_template'], ['brands', 'manage_reschedule_template'],
  ['booking_views', 'thankyou_html'], ['booking_views', 'footer_html'], ['booking_views', 'subtitle'],
  ['cta_links', 'context_html'], ['casey_card_steps', 'body'], ['casey_notes', 'body'], ['ui_config_versions', 'config'],
];
const textOf = (c) => `LOWER(CAST(\`${c}\` AS CHAR))`;
// The plain look first: it reads megabytes at once and is never narrower than the pattern (`_` is any character to it).
const holds = (c) => `(${COLUMNS.map((n) => `${textOf(c)} LIKE '%${n}%'`).join(' OR ')})`;
const defCountSql = (t, c) => `/* credrop:def */ SELECT COUNT(*) AS n FROM \`${t}\` WHERE ${holds(c)} AND ${textOf(c)} REGEXP ?`;
/** The plain look alone, for a text MySQL cannot match the pattern on within its limits: it finds more, never less. */
const defLooseSql = (t, c) => `/* credrop:loose */ SELECT COUNT(*) AS n FROM \`${t}\` WHERE ${holds(c)}`;
/** For a person to run: which rows. Keys only — the text itself can hold a secret. */
const findSql = (t, c, keys, loose = false) => `SELECT ${keys.length ? keys.map((k) => `\`${k}\``).join(', ') : 'COUNT(*)'} FROM \`${t}\` WHERE ${holds(c)}${loose ? '' : ` AND ${textOf(c)} REGEXP '${DEF_PATTERN}'`};`;

async function q(conn, sql, params = [], timeout = QUERY_TIMEOUT_MS) {
  const [rows] = await conn.query({ sql, timeout }, params);
  return rows;
}

/** The live state, read on `conn`. Counts and definitions only. at: run()'s — kept up to date for a failure's line. */
async function readState(conn, at = {}) {
  const [who] = await q(conn, SQL.who);
  const columns = (await q(conn, SQL.columns, [TABLE])).map((c) => ({ ...c }));
  if (at.dropped === undefined && columns.length) at.dropped = !columns.some((c) => COLUMNS.includes(c.COLUMN_NAME));
  const secrets = (await q(conn, SQL.columns, [SECRETS])).map((c) => c.COLUMN_NAME);
  let people = null;
  if (secrets.length) {
    const [p] = await q(conn, SQL.people);
    people = { n: Number(p.n), missing: Number(p.missing) };
  }
  const lacks = lacking((await q(conn, SQL.mine)).map((r) => String(Object.values(r)[0])), who.db);
  const refs = [];
  let index = false;
  for (const [label, key] of SWEEP) {
    for (const r of await q(conn, SQL[key])) {
      const body = String(r.body == null ? '' : r.body);
      if (key === 'indexes' && r.name === INDEX && body === 'reset_token') { index = true; continue; }
      if (key === 'fks' || NAMES_RE.test(body)) refs.push(`${label} ${r.name}${r.tbl ? ` (on ${r.tbl})` : ''}`);
      else if (STAR_MATTERS.has(key) && usersStar(body)) refs.push(`${label} ${r.name}${r.tbl ? ` (on ${r.tbl})` : ''} — it names users together with a *, TABLE or NATURAL, so the columns it takes are not spelled out`);
      // a view / routine / event whose definition this account may not read cannot be called clean
      else if (UNREADABLE_MATTERS.has(key) && body.trim() === '') refs.push(`${label} ${r.name} — its definition is not readable by this account, so it cannot be ruled out`);
    }
  }
  const have = new Set((await q(conn, SQL.defCols)).map((r) => `${r.t}.${r.c}`));
  const keys = await q(conn, SQL.keys);
  const finds = [];
  const doing = at.step;
  for (const [t, c] of DEFS) {
    if (!have.has(`${t}.${c}`)) continue;
    at.step = `${doing}: the stored definitions in ${t}.${c}`;
    let r; let loose = false;
    try { [r] = await q(conn, defCountSql(t, c), [DEF_PATTERN]); } catch (e) {
      if (!/^ER_REGEXP_(TIME_OUT|STACK_OVERFLOW)$/.test(String(e && e.code))) throw e;
      loose = true;
      [r] = await q(conn, defLooseSql(t, c));
    }
    if (Number(r.n) > 0) {
      refs.push(`stored definition ${t}.${c} (${Number(r.n)} row(s)${loose ? '; too long for MySQL to match whole names in, so part of a longer name counts too' : ''})`);
      finds.push(findSql(t, c, keys.filter((k) => k.t === t).map((k) => k.c), loose));
    }
  }
  at.step = doing;
  const colOf = (name) => columns.find((c) => c.COLUMN_NAME === name) || null;
  return { user: who.cu, db: who.db, version: who.v, columns, secrets, people, index, lacks, refs, finds,
    left: COLUMNS.filter((c) => colOf(c)), pv: colOf(VERSION) };
}

/** The live state → { left, stale, problems } (pure; the live-build check is run()'s). */
function plan(s) {
  const problems = [];
  if (COLUMNS.some((c) => !s.secrets.includes(c)) || !s.secrets.includes('user')) problems.push(`${SECRETS} is not there with its columns — this is not the expected database`);
  if (s.left.length && s.left.length !== COLUMNS.length) problems.push(`only ${s.left.join(', ')} left on ${TABLE} — the drop is one statement, so someone else changed the table`);
  for (const name of s.left) {
    const c = s.columns.find((x) => x.COLUMN_NAME === name);
    for (const k of Object.keys(EXPECT[name])) {
      if (c[k] !== EXPECT[name][k]) problems.push(`${TABLE}.${name} ${k} is ${JSON.stringify(c[k])}, expected ${JSON.stringify(EXPECT[name][k])}`);
    }
  }
  if (!s.pv) problems.push(`${TABLE}.${VERSION} is not there — this is not the expected table`);
  else {
    for (const k of Object.keys(VERSION_EXPECT)) {
      if (s.pv[k] !== VERSION_EXPECT[k]) problems.push(`${TABLE}.${VERSION} ${k} is ${JSON.stringify(s.pv[k])}, expected ${JSON.stringify(VERSION_EXPECT[k])}`);
    }
    if (s.pv.COLUMN_COMMENT !== VERSION_OLD && s.pv.COLUMN_COMMENT !== VERSION_NEW) problems.push(`the comment on ${TABLE}.${VERSION} is neither the one this script replaces nor the one it writes — someone changed it`);
  }
  if (!s.people || !(s.people.n > 0) || s.people.missing !== 0) {
    problems.push(`${s.people ? `${s.people.missing} of ${s.people.n}` : 'unknown:'} users have no ${SECRETS} row — a password set for them in Admin → Users makes it`);
  }
  if (s.lacks.length) problems.push(`${s.user} does not show ${s.lacks.join(', ')} on this schema, and what an account may not see is left out without a word — run it as one with ALL PRIVILEGES on the schema`);
  for (const r of s.refs) problems.push(`something still names a column: ${r}`);
  return { left: s.left.length > 0, stale: !!s.pv && s.pv.COLUMN_COMMENT !== VERSION_NEW, problems };
}

/** A column's definition, for the before / after comparison; password_version's comment is judged by itself. */
const defOf = (c) => JSON.stringify([c.COLUMN_NAME, c.COLUMN_TYPE, c.IS_NULLABLE, c.COLUMN_DEFAULT, c.EXTRA,
  c.CHARACTER_SET_NAME, c.COLLATION_NAME, c.COLUMN_NAME === VERSION ? '' : c.COLUMN_COMMENT]);

/** The rolled-back smoke → problems. */
async function smoke(conn, people) {
  const out = [];
  await conn.beginTransaction();
  try {
    const [row] = await q(conn, SQL.smokeRow);
    for (const c of COLUMNS) if (Object.prototype.hasOwnProperty.call(row, c)) out.push(`SELECT * still returns ${c}`);
    const [r] = await q(conn, SQL.smokeRead);
    if (Number(r.n) !== people || Number(r.held) !== people) out.push(`the sign-in read finds ${r.held} of ${r.n} people, expected ${people}`);
    const res = await q(conn, SQL.smokeUpd, [row.user]);
    if (!res || res.affectedRows !== 1) out.push(`a one-row UPDATE matched ${res && res.affectedRows} rows`);
  } finally {
    await conn.rollback();
  }
  return out;
}

const asRoot = (db) => `SELECT Db, User, Host, Column_name FROM mysql.columns_priv WHERE Db = '${db}' AND Table_name = '${TABLE}' AND Column_name IN (${IN});`;
/** Leftover column grants, as far as this account can see → the sentence that goes with a GO. */
async function grantsNote(conn, log, db) {
  let n = null;
  try { n = Number((await q(conn, SQL.grants))[0].n); } catch (e) { if (!/^ER_(TABLEACCESS|DBACCESS|SPECIFIC|COLUMNACCESS)/.test(String(e && e.code))) throw e; }
  if (n === 0) { log('column grants: none name the three'); return ''; }
  log(n === null ? 'column grants: this account cannot read mysql.columns_priv' : `column grants: ${n} still name the three`);
  log(`  as root:  ${asRoot(db)}`);
  log('  no row: nothing to do, and the report account needs nothing. A row for yc_report:  node scripts/reportGrantUserProvision.js --apply --rotate');
  log('    (as root; its header says which variables). REPORT_DB_PASSWORD must be the password Cloud Run ALREADY holds: with another one the live report pool loses its login.');
  log('  a row for any other account: REVOKE by hand.');
  return n === null ? ' Then, as root, the column-grant query above (an empty answer = nothing to do).' : ` Then, as root, clean up the ${n} column grant(s) above.`;
}

/** Did the server answer that the statement failed (→ it did nothing), or did the answer never come? */
const refused = (e) => !!(e && e.sqlState && /^ER_/.test(String(e.code)) && e.code !== 'ER_SERVER_SHUTDOWN');

/**
 * run(conn, { apply, log, live }) → { ok, state, line } — the whole script, testable.
 * live: async () => { ok, detail, code } — the deployed-code check (the CLI's liveCheck);
 * code = the commit that stopped naming the columns, short.
 * at.step: what is being done; at.dropped: undefined (not read yet) | false | true | null (sent, no answer yet).
 */
async function run(conn, { apply = false, log = console.log, live } = {}) {
  if (typeof live !== 'function') throw new Error('run(): a live-build check is required');
  const end = (ok, state, line) => { log('\n' + line); return { ok, state, line }; };
  const at = { step: 'reading the state' };
  try {
    return await steps(conn, { apply, log, live, end, at });
  } catch (e) {
    const why = `${at.step} failed (${[e && e.code, e && e.message].filter(Boolean).join(': ')})`;
    if (at.dropped === true) return end(false, 'stopped-dropped', `NO-GO — the columns ARE dropped; ${why}. Rerun to finish: ${CMD} --apply`);
    if (at.dropped === null && !refused(e)) return end(false, 'stopped-unknown', `NO-GO — ${why} with no answer from the server: the columns may or may not be dropped. Next: ${CMD} says which.`);
    return end(false, 'stopped', `NO-GO — ${why}. ${at.dropped === undefined ? 'Whether the columns are dropped is not known. ' : 'The columns are NOT dropped. '}Nothing was changed by this run. Next: ${CMD}`);
  }
}

/** The problems, and for the stored definitions among them: which rows, and what to do. */
function tell(problems, finds, log) {
  problems.forEach((x) => log('  ✗ ' + x));
  if (!finds.length) return;
  log('  which rows (SU console; keys only — the text itself can hold a secret):');
  finds.forEach((x) => log('    ' + x));
  log('  two ways forward for each, once a person has read EVERY row listed:');
  log('    a live definition that means the columns of users → edit the definition;');
  log('    one that means another table\'s column, or a history row nobody should edit (any *_versions table, casey_card_steps, casey_notes) → a reviewed commit that takes the entry out of DEFS in this script.');
  log('    That removes the WHOLE column from the sweep, not one row: a row added later is not looked at either.');
}

async function steps(conn, { apply, log, live, end, at }) {
  log(`\n=== drop ${COLUMNS.map((c) => `${TABLE}.${c}`).join(', ')} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  let s = await readState(conn, at);
  log(`database ${s.db} on MySQL ${s.version}, connected as ${s.user}; ${s.people ? s.people.n : '?'} users, ${s.columns.length} columns`);
  let p = plan(s);
  log(`the three columns: ${s.left.length ? `${s.left.length} there` : 'already dropped'}; the comment on ${VERSION}: ${p.stale ? 'to rewrite' : 'current'}`);

  const problems = [...p.problems];
  let code = 'the code that stopped naming the columns';
  if (p.left) {
    log('PRECONDITION: the code that stopped naming the columns is live, and nothing older has served for a few minutes.');
    at.step = 'the live-code check';
    const L = await live();
    log(`live code: ${L.detail}`);
    if (!L.ok) problems.push('the code that stopped naming the columns is not confirmed live (above)');
    if (L.code) code = L.code;
  }
  if (problems.length) {
    tell(problems, s.finds, log);
    return end(false, 'blocked', `NO-GO — ${problems.length} problem(s) above. ${at.dropped ? 'The columns are already dropped. Nothing was changed by this run.' : 'Nothing was changed.'} Once they are settled: ${CMD}`);
  }
  if (!p.left && !p.stale) {
    at.step = 'counting the column grants';
    const note = await grantsNote(conn, log, s.db);
    return end(true, 'applied', `ALREADY APPLIED — GO. Nothing to do; the next commit regenerates ref/database.sql.${note}`);
  }
  log('  ✓ every user has a user_secrets row, nothing else names the columns' + (p.left ? ', the new code is live' : ''));
  if (!apply) {
    return end(true, 'check', `CHECK OK — GO. Next: ${CMD} --apply${p.left
      ? ` — after it no build from before ${code} can serve (48a35d0 included), and there is no way back`
      : ' — the columns are already dropped; it writes the comment'}`);
  }

  at.step = 'the second look, on the session that writes';
  await q(conn, SQL.lockWait);
  const first = s;
  s = await readState(conn, at);      // re-read on the session that will write
  p = plan(s);
  if (p.problems.length || s.left.length !== first.left.length) {
    tell(p.problems, s.finds, log);
    return end(false, 'changed', `NO-GO — the state changed between CHECK and apply. Nothing was changed by this run. Next: ${CMD}`);
  }
  if (p.left) {
    at.step = 'the DROP'; at.dropped = null;
    await q(conn, SQL.drop, [], DDL_TIMEOUT_MS);
    at.dropped = true;
    log(`  ✓ ${SQL.drop}`);
  }
  if (p.stale) {
    at.step = `the comment on ${TABLE}.${VERSION}`;
    await q(conn, SQL.comment, [], DDL_TIMEOUT_MS);
    log(`  ✓ rewrote the comment on ${TABLE}.${VERSION}`);
  }

  at.step = 'verifying';
  const after = await readState(conn, at);
  const issues = [...plan(after).problems];
  if (after.left.length) issues.push(`still there: ${after.left.join(', ')}`);
  if (after.index) issues.push(`the index ${INDEX} is still there`);
  if (!after.pv || after.pv.COLUMN_COMMENT !== VERSION_NEW) issues.push(`the comment on ${VERSION} did not land`);
  const want = s.columns.filter((c) => !COLUMNS.includes(c.COLUMN_NAME)).map(defOf);
  if (JSON.stringify(want) !== JSON.stringify(after.columns.map(defOf))) issues.push('the other columns do not read back exactly as before (definition or order)');
  if (after.people && after.people.n !== s.people.n) issues.push(`the row count went from ${s.people.n} to ${after.people.n}`);
  if (!issues.length) issues.push(...await smoke(conn, after.people.n));
  if (issues.length) {
    issues.forEach((x) => log('  ✗ ' + x));
    return end(false, 'verify-failed', `NO-GO — ${after.left.length ? 'it ran but the columns are still there' : 'the columns ARE dropped, but the result does not verify'}. Paste this output (the record is ${RECORD}); then: ${CMD}`);
  }
  log(`  ✓ verified: ${after.columns.length} columns, ${after.people.n} rows, sweep clean, the sign-in read and a one-row UPDATE fine (rolled back)`);
  at.step = 'counting the column grants';
  const note = await grantsNote(conn, log, s.db);
  return end(true, 'applied-now', `APPLIED — GO. The three columns are gone from ${TABLE}: no build from before ${code} can serve. Next: any commit regenerates ref/database.sql (pre-commit hook).${note}`);
}

// ── the live-code check ──────────────────────────────────────────────────────

const LANDED_WITH = 'tests/helpers/usersLegacyColumns.js';     // added by the commit that stopped naming the columns
const HELPER = 'lib/userSecrets.js';
const LIVE_URL = 'https://app.4lsg.com/api/version';           // production, by name: never from the environment
const BUMP = `UPDATE ${TABLE} SET ${VERSION} = ${VERSION} + 1 WHERE user = ?`;
/** lib/userSecrets.js's text: does it write to `users` nothing but the version? */
const bumpsOnly = (src) => {
  const writes = src.match(/UPDATE users\b[^'"`]*/g) || [];
  return writes.length === 1 && writes[0] === BUMP;
};

/** git, time-limited. */
function gitOf(root) {
  const { spawnSync } = require('child_process');
  const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 10_000 });
  return {
    codeCommit() {
      const r = git('log', '-1', '--format=%H', '--diff-filter=A', 'origin/main', '--', LANDED_WITH);
      return r.status === 0 ? r.stdout.trim() || null : null;
    },
    head() {
      const r = git('rev-parse', 'HEAD');
      return r.status === 0 ? r.stdout.trim() || null : null;
    },
    // → true | false | null (git does not know one of the commits here)
    isAncestor(a, b) {
      const r = git('merge-base', '--is-ancestor', a, b);
      return r.status === 0 ? true : r.status === 1 ? false : null;
    },
    fileAt(commit, file) {
      const r = git('show', `${commit}:${file}`);
      return r.status === 0 ? r.stdout : null;
    },
  };
}

/** url / fetchImpl / git: injectable for tests, the CLI passes none. → { ok, detail, code }. */
async function liveCheck({ root, url = LIVE_URL, fetchImpl = fetch, git } = {}) {
  const g = git || gitOf(root);
  const short = (x) => x.slice(0, 7);
  const here = `this checkout: HEAD ${short(String(await g.head() || 'unknown'))}`;
  const no = (detail) => ({ ok: false, detail: `${detail} [${here}]` });
  const mine = await g.codeCommit();
  if (!mine || !SHA_RE.test(mine)) return no('origin/main here does not have the code that stopped naming the columns — git fetch, then run again');
  let v;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return no(`${url} answered ${res.status}`);
    v = await res.json();
  } catch (e) {
    return no(`could not read ${url} (${e && e.name === 'TimeoutError' ? 'timed out after 10 s' : e && e.message})`);
  }
  const live = String((v && v.commit) || '');
  if (!SHA_RE.test(live)) return no(`${url} did not name the commit the live build was made from`);
  const yes = await g.isAncestor(mine, live);
  if (yes === null) return no(`this checkout does not know the live commit ${short(live)} — git fetch, then run again`);
  if (yes !== true) return no(`${url} says ${short(live)}, which does not contain ${short(mine)}, which stopped naming the columns — deploy main first`);
  const src = await g.fileAt(live, HELPER);
  if (typeof src !== 'string' || !bumpsOnly(src)) return no(`${HELPER} at the live build ${short(live)} writes more to ${TABLE} than the password version — it was changed or reverted`);
  return { ok: true, code: short(mine), detail: `${url} says ${short(live)}: it contains ${short(mine)}, and its ${HELPER} writes only ${VERSION} to ${TABLE} [${here}]` };
}

/**
 * One connection. A connection lost while nothing is running on it is an 'error' event, which ends the process when
 * nobody listens; listened to, the next statement fails and the NO-GO line is said.
 */
function openConnection(mysql, config) {
  const raw = mysql.createConnection({ ...config, timezone: 'Z', connectTimeout: 15_000 });
  raw.on('error', () => {});
  return raw.promise();
}

module.exports = { run, plan, readState, liveCheck, gitOf, bumpsOnly, SQL, EXPECT, COLUMNS, INDEX, VERSION_OLD, VERSION_NEW, NAMES_RE, SWEEP, RECORD, DEFS, DEF_PATTERN, defCountSql, findSql, lacking, usersStar, defLooseSql, openConnection, LANDED_WITH, HELPER, LIVE_URL };

if (require.main === module) {
  const path = require('path');
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  const root = path.join(__dirname, '..');
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      conn = openConnection(mysql, { host: process.env.host, user: process.env.user, password: process.env.password, database: process.env.database });
      const r = await run(conn, { apply, live: () => liveCheck({ root }) });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped before the database was read. Whether the columns are dropped is not known. Nothing was changed by this run. Next: ${CMD}`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
