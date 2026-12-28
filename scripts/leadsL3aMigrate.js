#!/usr/bin/env node
// scripts/leadsL3aMigrate.js
//
/**
 * Leads L3a — create the two tables behind the visit count of a public
 * booking page (services/pageVisitService.js, POST /api/book/:slug/visit):
 *
 *   page_visits        one row per page load that ran the page's script: which
 *                      page, when, and where the visitor came from as the
 *                      page's own address says it (src, utm_*, the referring
 *                      HOST, an ad flag). No IP address, no user agent, no
 *                      full URL, no query string, no contact.
 *   page_visit_salts   one random key per UTC day. A visit's visitor_day_hash
 *                      is an HMAC under that day's key, so the same visitor
 *                      reads the same within one day and nothing links two
 *                      days. Only today's and yesterday's rows are kept.
 *
 * Each is ONE statement, built below from one column list — the same list the
 * result is read back against, so what is created and what is verified cannot
 * differ (ref/migrations/2026-12-28_leads_l3a_page_visits.sql holds the same
 * text; tests/leadsL3a.migrate.test.js keeps the two together):
 *
 *   CREATE TABLE page_visits ( … ) ENGINE=InnoDB COMMENT='…'
 *   CREATE TABLE page_visit_salts ( … ) ENGINE=InnoDB COMMENT='…'
 *
 * The tables inherit utf8mb4_general_ci (no DEFAULT CHARSET clause,
 * ref/SCHEMA_CONVENTIONS.md). ONE column is utf8mb4_bin on purpose:
 * page_visits.token, a lib/token.js mint whose case is meaningful. No foreign
 * key: target_id names booking_views.id while kind is 'booking', and will name
 * another table's row for another kind; appt_id (unused until leads L3c) names
 * appts.appt_id. Nothing reads either table yet; nothing is written to them
 * but by the route.
 *
 * DEPLOY ORDER (SQL first): run THIS, then land + deploy L3a. Deployed first,
 * the code fails soft: the booking page books exactly as before, every visit
 * goes uncounted, and ONE warning alert a day (page_visit_write_failed) says
 * the write failed.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/leadsL3aMigrate.js                        # CHECK — read-only, prints the plan
 *   node scripts/leadsL3aMigrate.js --apply                # create what is absent, verify both
 *   node scripts/leadsL3aMigrate.js --database <schema> [--apply]   # another tenant's schema
 *   With admin_user and admin_password set in the environment the run connects as that account
 *   (root through the Auth Proxy: the .env account holds nothing on another tenant's schema).
 *
 * Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE
 * and resumable: every run reads the live state first and --apply creates only
 * the tables that are absent. A table that is there with any other shape
 * (columns and their order, types, nullability, defaults, collations,
 * comments, keys, the table's collation and comment) is a NO-GO, never
 * altered. One connection, lock_wait_timeout 5.
 */
'use strict';

const { tableState } = require('./mcpOauthP1a1Migrate');   // the read-back of one table against a shape

const GC = 'utf8mb4_general_ci';
const BIN = 'utf8mb4_bin';
const SELF = 'node scripts/leadsL3aMigrate.js';

// name, type, then: notNull, dflt (as information_schema reports it), autoInc, coll (a text column's own), comment
const TABLES = Object.freeze([
  {
    table: 'page_visits',
    comment: 'Leads L3a: one row per load of a public page that ran the page\'s script (POST /api/book/:slug/visit, services/pageVisitService.js). PRIVACY CONTRACT: no IP address, no user agent, no full URL, no query string, no click id, no contact — only what the columns below say. '
      + 'A page that runs no script (a link preview, most robots) is not counted. Written once, never updated, except appt_id (leads L3c)',
    columns: [
      { name: 'id', type: 'bigint unsigned', notNull: true, autoInc: true },
      { name: 'token', type: 'char(22)', notNull: true, coll: BIN, comment: 'lib/token.js generateToken, answered to the page that made the visit and held there in a variable only (no cookie, no browser storage). Leads L3c sends it back with a booking. Not a credential: it reads nothing. _bin: case-sensitive' },
      { name: 'kind', type: 'varchar(20)', notNull: true, comment: 'what was visited: booking = a public booking page. App-validated (lib/pageVisit.js KINDS), not DB-enforced' },
      { name: 'target_id', type: 'int unsigned', notNull: true, comment: 'the row visited: booking_views.id while kind is booking. No foreign key' },
      { name: 'host', type: 'varchar(255)', comment: 'the host name the page was served on, as the request says it (lib/frontDoor.js hostOf), lower case. A name only: no path, no query' },
      { name: 'visited_at', type: 'datetime', notNull: true, comment: 'when the page reported the visit (UTC, the server\'s clock)' },
      { name: 'src', type: 'varchar(30)', comment: 'the page\'s attribution tag (?src=, else the pinned address\'s default), in the shape of lib/bookingSrc.js; NULL = none or not of that shape' },
      { name: 'utm_source', type: 'varchar(64)', comment: '?utm_source= of the page\'s own address, trimmed and lower-cased; letters, digits, space and _ . + - only, at most 64 (lib/pageVisit.js); NULL = none or anything else' },
      { name: 'utm_medium', type: 'varchar(64)', comment: '?utm_medium=, by the rule of utm_source' },
      { name: 'utm_campaign', type: 'varchar(64)', comment: '?utm_campaign=, by the rule of utm_source' },
      { name: 'ref_host', type: 'varchar(255)', comment: 'the HOST NAME of the page the visitor came from (document.referrer), lower case; never its path or query. For an embedded page: the site that embeds it. NULL = none, or not a host name' },
      { name: 'ad', type: 'varchar(20)', comment: 'google = the address carried a gclid, facebook = an fbclid; the click id itself is never sent or stored. NULL = neither' },
      { name: 'visitor_day_hash', type: 'char(16)', comment: 'the same visitor on the same UTC day reads the same: the first 16 hex characters of HMAC-SHA256 over the client address and user agent under that day\'s key (page_visit_salts). Neither input is stored; the key is deleted after its second day, and nothing links two days. NULL = the request had no client address' },
      { name: 'appt_id', type: 'int', comment: 'appts.appt_id of the appointment booked on this visit. Unused until leads L3c; NULL = none. No foreign key' },
    ],
    primary: ['id'],
    keys: [
      { name: 'uk_page_visits_token', cols: ['token'], unique: true },
      { name: 'idx_page_visits_target', cols: ['kind', 'target_id', 'visited_at'], unique: false },
      { name: 'idx_page_visits_visited', cols: ['visited_at'], unique: false },
    ],
  },
  {
    table: 'page_visit_salts',
    comment: 'Leads L3a: the key of page_visits.visitor_day_hash, one random key per UTC day, made by the first visit of that day (services/pageVisitService.js). A new day\'s first visit deletes every row before yesterday. '
      + 'A KEY: with it a known address and user agent can be tested against that day\'s visits. Sensitive tier (lib/sqlGuard.js)',
    columns: [
      { name: 'day', type: 'date', notNull: true, comment: 'the UTC day this key serves (UTC_DATE() when it was made)' },
      { name: 'salt', type: 'binary(32)', notNull: true, comment: '32 random bytes (crypto.randomBytes). Never logged, never sent' },
      { name: 'created_at', type: 'datetime', notNull: true, dflt: 'CURRENT_TIMESTAMP', comment: 'when the day\'s first visit made it (UTC)' },
    ],
    primary: ['day'],
    keys: [],
  },
]);

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const columnSql = (c) => `  ${c.name} ${c.type}`
  + (c.coll ? ` CHARACTER SET utf8mb4 COLLATE ${c.coll}` : '')
  + (c.notNull ? ' NOT NULL' : '')
  + (c.autoInc ? ' AUTO_INCREMENT' : c.dflt ? ` DEFAULT ${c.dflt}` : c.notNull ? '' : ' DEFAULT NULL')
  + (c.comment ? ` COMMENT ${sqlString(c.comment)}` : '');
const createSql = (t) => [
  `CREATE TABLE ${t.table} (`,
  [
    ...t.columns.map(columnSql),
    `  PRIMARY KEY (${t.primary.join(', ')})`,
    ...t.keys.map((k) => `  ${k.unique ? 'UNIQUE KEY' : 'KEY'} ${k.name} (${k.cols.join(', ')})`),
  ].join(',\n'),
  `) ENGINE=InnoDB COMMENT=${sqlString(t.comment)}`,
].join('\n');
const CREATES = Object.freeze(TABLES.map(createSql));

const TEXTUAL = /^(varchar|char)\b/;
/** What a table must read back as (scripts/mcpOauthP1a1Migrate.js tableState). */
const shapeOf = (t) => ({
  comment: t.comment,
  columns: t.columns.map((c) => ({
    name: c.name, type: c.type,
    nullable: c.notNull ? 'NO' : 'YES',
    dflt: c.dflt || null,
    coll: c.coll || (TEXTUAL.test(c.type) ? GC : null),
    extra: c.autoInc ? 'auto_increment' : c.dflt === 'CURRENT_TIMESTAMP' ? 'DEFAULT_GENERATED' : '',
    comment: c.comment || '',
  })),
  indexes: Object.fromEntries([
    ['PRIMARY', { cols: t.primary, unique: true }],
    ...t.keys.map((k) => [k.name, { cols: k.cols, unique: k.unique }]),
  ]),
  fks: {},
});
const SHAPES = Object.freeze(TABLES.map(shapeOf));

/** What the CREATEs rest on, live → the problems (none = they may run). */
async function baseProblems(conn) {
  const problems = [];
  const [[db]] = await conn.query('SELECT @@collation_database AS coll');
  if (db.coll !== GC) problems.push(`this database's default collation is ${db.coll}, not ${GC} — the tables would inherit it`);
  return problems;
}

/** CHECK (apply:false) or create + verify (apply:true). → { ok, line, created: [tables made by this run] } */
async function run(conn, { apply = false, say = console.log, self = SELF } = {}) {
  const created = [];
  const end = (ok, line) => { say(line); return { ok, line, created }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Leads L3a — the tables ${TABLES.map((t) => t.table).join(' and ')} — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  // The whole live state is read and judged BEFORE the first write: a table
  // of another shape stops the run with nothing changed.
  const todo = [];
  const wrong = [];
  for (let i = 0; i < TABLES.length; i++) {
    const t = TABLES[i];
    const st = await tableState(conn, t.table, SHAPES[i]);
    say(`${t.table}: ${st.exists ? (st.problems.length ? 'present, NOT as expected' : 'present, as expected') : 'absent — to do: create'}`);
    wrong.push(...st.problems);
    if (!st.exists) todo.push(i);
  }
  if (wrong.length) {
    wrong.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — a table is there with another shape (above); this script never alters a table. Nothing was changed.');
  }
  if (!todo.length) return end(true, 'GO — both tables are in place as expected; nothing to apply. Next: the same on every other tenant schema (--database <schema>), then land + deploy leads L3a.');

  const base = await baseProblems(conn);
  if (base.length) {
    base.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }
  if (!apply) {
    say(`\nPlan (${todo.length} statement${todo.length === 1 ? '' : 's'}):\n${todo.map((i) => CREATES[i] + ';').join('\n')}\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${self} --apply`);
  }

  for (const i of todo) {
    try {
      await conn.query(CREATES[i]);
    } catch (err) {
      return end(false, `NO-GO — CREATE TABLE ${TABLES[i].table} failed: ${err.code || ''} ${err.message}. A failed CREATE leaves nothing behind${created.length ? `; already created: ${created.join(', ')}` : ''}. Re-run ${self} (CHECK), then --apply: it creates only what is absent.`);
    }
    created.push(TABLES[i].table);
    say(`  ✓ created ${TABLES[i].table}`);
  }

  const after = [];
  for (let i = 0; i < TABLES.length; i++) {
    const st = await tableState(conn, TABLES[i].table, SHAPES[i]);
    if (!st.exists) after.push(`${TABLES[i].table} is still absent`);
    after.push(...st.problems);
  }
  if (after.length) {
    after.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.');
  }
  say('  ✓ verified: both tables read back exactly as written — columns, types, defaults, collations, comments, keys');
  return end(true, 'GO — migration applied. Next: the same on every other tenant schema (--database <schema>), then land + deploy leads L3a (any commit regenerates ref/database.sql).');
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

module.exports = { run, baseProblems, parseArgs, TABLES, CREATES, SHAPES, createSql };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
  const path = require('path');
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.log(`${args.error}\n\nNO-GO — pass nothing (CHECK), --apply, and optionally --database <schema>. Nothing was changed.`);
    process.exit(1);
  }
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
