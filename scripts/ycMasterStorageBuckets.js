#!/usr/bin/env node
// scripts/ycMasterStorageBuckets.js
//
/**
 * Add `tenants.uploads_bucket` and `tenants.archive_bucket` to a control-plane
 * database made before the two columns existed: the NAME of a tenant's
 * uploads bucket and of its comms-archive bucket, NULL when it has none, each
 * with its unique key and its CHECK, and one more CHECK that the three bucket
 * names of a row (these two and doc_bucket) differ. scripts/ycMasterCreate.js
 * makes a NEW registry with them; this script is for the registry that is
 * already there. The statement is below and filed as
 * ref/migrations/2026-12-30_yc_master_storage_buckets.sql; each column's
 * COMMENT is its documentation.
 *
 * The same statement writes doc_bucket's COMMENT as it reads now. The one
 * scripts/ycMasterDocBucket.js wrote says "For tenant 1 the column is NOT
 * read"; the tenant it means is the environment-wired one, whatever its id
 * (env IMPLICIT_TENANT_ID). Only the comment changes: the column's type, key
 * and CHECK are as they were. A doc_bucket comment that is neither of the
 * two is not overwritten (NO-GO).
 *
 * It needs the registry scripts/ycMasterCreate.js made, WITH its doc_bucket
 * column: a schema or a `tenants` table that is missing is a NO-GO naming
 * that script, a table still without doc_bucket a NO-GO naming
 * scripts/ycMasterDocBucket.js (run that first).
 *
 * ── ORDER ────────────────────────────────────────────────────────────────────
 * Run it BEFORE scripts/tenants.js is asked for one of the two buckets
 * (set-uploads-bucket, set-archive-bucket): they refuse until the columns
 * are there.
 * PREFERRED: deploy the code that knows the columns first, then run this
 * script. Either order is safe; the difference is one alert's severity (see
 * the end of CONVENTIONS).
 * The SERVICE does not depend on the order: lib/tenantRegistry.js asks
 * whether the two columns exist before it reads them, so a revision that
 * knows them starts on a registry without them (every tenant but the
 * environment-wired one then has neither bucket on its record, and one
 * warning alert names this script), and a revision from before them is not
 * disturbed (it names the columns it reads).
 *
 * ── USAGE ────────────────────────────────────────────────────────────────────
 *   admin_user=root admin_password=<root pw> \
 *     node scripts/ycMasterStorageBuckets.js             # CHECK — read-only
 *   … node scripts/ycMasterStorageBuckets.js --apply     # add + verify
 *   … --database <name>                                  # another registry schema
 *
 * The connection is the `.env` login or the admin_* overrides (admin_host,
 * admin_port, admin_user, admin_password), as scripts/ycMasterCreate.js takes
 * them. No default database is used: every name is written out. The first
 * line printed names the server the run is talking to.
 *
 * ── CONVENTIONS (CLAUDE.md "A migration that needs a session") ───────────────
 * ONE connection; read-only CHECK by default (SELECTs only); --apply takes
 * the registry's provisioning lock (no scripts/tenants.js run is mid-way),
 * sets lock_wait_timeout low, runs ONE statement and VERIFIES the table by
 * reading it again; one GO / NO-GO line naming the next command.
 *
 * ONE STATEMENT, so there is no half-way state to resume from: both columns,
 * both unique keys and the three CHECKs arrive together or not at all (DDL
 * is atomic), and a run that failed or was interrupted is simply run again.
 * ALGORITHM=COPY, LOCK=SHARED, written out: the engine adds a CHECK
 * constraint by no other algorithm. The copy is of a table with a handful of
 * rows; reads go on during it, writes wait for it, and it ends on a moment's
 * exclusive lock. If the table is in use for longer than lock_wait_timeout
 * the statement gives up having changed nothing. "In use" is wider than
 * `tenants`: the statement also needs the metadata lock of every table with a
 * foreign key to it — tenant_hosts, tenant_credentials,
 * tenant_provisioning_steps, tenant_migrations — so a transaction left open
 * on any of them is the same NO-GO after 3 s. A registry load whose snapshot
 * was opened before the copy ended and reads `tenants` after it is refused
 * by the engine once (ER_TABLE_DEF_CHANGED): that instance keeps its last
 * good registry and reads again within the minute — a warning alert,
 * tenant_registry_load_failed.
 *
 * It never drops, and alters nothing it does not recognise: `tenants` must be
 * exactly the table with doc_bucket and without the two columns (then the
 * statement runs) or exactly the table with them (then there is nothing to
 * do — or, where doc_bucket still carries its first comment, one statement
 * that writes the comment and nothing else). Anything else — one of the two
 * columns there without the other, a column without its key or its CHECK,
 * another column — is a NO-GO to read.
 *
 * A server that does not answer is a NO-GO that says nothing was started;
 * "could not finish" is said only once a connection has answered.
 *
 * KNOWN LIMIT, not this script's to close: the CHECKs hold a name's shape and
 * its least length, not its greatest — the column's own length does, and
 * under the relaxed sql_mode this server runs (CLAUDE.md) a value past 222
 * characters written by hand is cut to 222 by the engine, with a warning,
 * rather than refused. scripts/tenants.js judges the whole name before it
 * writes (lib/tenant.js isBucketName), and it is the only writer.
 */
'use strict';

const path = require('path');
const master = require('./ycMasterCreate');
const { withRegistryLock } = require('./ycMasterProvisioningLedger');

const TABLE = 'tenants';
const { STORAGE_BUCKETS, DOC_BUCKET } = master;
const NAMES = STORAGE_BUCKETS.columns.map((c) => c.column);
const SCHEMA_RE = /^[a-z0-9_]{1,64}$/;
// Shorter than the registry loader's own statement limit (lib/tenantRegistry.js QUERY_TIMEOUT_MS, 5 s): while this
// statement waits for the table, a load's read of `tenants` queues behind it — and must outlast the wait.
const LOCK_WAIT_S = 3;
const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';
const UNKNOWN_COMMENT = (masterDb) => `column ${masterDb}.${TABLE}.${DOC_BUCKET.column} carries a COMMENT this script does not know — not overwriting it`;

// doc_bucket's definition as scripts/ycMasterCreate.js writes it, with the COMMENT that is true now ("the
// environment-wired tenant"; the first one said "tenant 1"). Nothing of the column changes but its comment.
const DOC_COMMENT_SQL = `MODIFY COLUMN \`${DOC_BUCKET.column}\` varchar(63) DEFAULT NULL COMMENT '${DOC_BUCKET.comment}'`;
const asStored = (sqlText) => sqlText.replace(/''/g, "'");      // a comment as information_schema hands it back

/** The ALTER TABLE. `m` is the back-quoted registry schema name. */
function ddl(m) {
  const parts = [`  ${DOC_COMMENT_SQL}`];
  for (const c of STORAGE_BUCKETS.columns) parts.push(`  ADD COLUMN \`${c.column}\` varchar(222) DEFAULT NULL COMMENT '${c.comment}' AFTER \`${c.after}\``);
  for (const c of STORAGE_BUCKETS.columns) parts.push(`  ADD UNIQUE KEY \`${c.index}\` (\`${c.column}\`)`);
  for (const c of STORAGE_BUCKETS.columns) parts.push(`  ADD CONSTRAINT \`${c.check}\` CHECK (regexp_like(\`${c.column}\`, '${STORAGE_BUCKETS.pattern}', 'c'))`);
  parts.push(`  ADD CONSTRAINT \`${STORAGE_BUCKETS.distinct.check}\` CHECK (${STORAGE_BUCKETS.distinct.sql})`);
  return `ALTER TABLE ${m}.\`${TABLE}\`\n${parts.join(',\n')},\n  ALGORITHM=COPY, LOCK=SHARED`;
}

/** The ALTER for a registry that has the two columns and doc_bucket's first comment: the comment, nothing else. */
function commentDdl(m) {
  return `ALTER TABLE ${m}.\`${TABLE}\`\n  ${DOC_COMMENT_SQL}`;
}

/** doc_bucket's COMMENT: 'now' (as this script leaves it), 'first' (as scripts/ycMasterDocBucket.js wrote it), or null — one this script does not know. */
async function docComment(conn, masterDb) {
  const [[row]] = await conn.query(
    'SELECT column_comment AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?',
    [masterDb, TABLE, DOC_BUCKET.column]);
  const text = row ? String(row.c) : null;
  return text === asStored(DOC_BUCKET.comment) ? 'now' : text === asStored(DOC_BUCKET.commentFirst) ? 'first' : null;
}

/** Read-only. → { problems: [text], action: { what, sql } | null } */
async function inspect(conn, { masterDb }) {
  if (!SCHEMA_RE.test(String(masterDb))) return { problems: [`the schema name "${masterDb}" is not lower-case [a-z0-9_] (1-64)`], action: null };
  const [cols] = await conn.query(
    'SELECT column_name AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
    [masterDb, TABLE]);
  const have = cols.map((r) => r.c);
  const tail = masterDb === master.DEFAULT_MASTER ? '' : ` --database ${masterDb}`;
  if (!have.length) {
    // not seen is not absent: an account without a right on the registry is shown none of it
    const blind = await master.cannotSee(conn, masterDb);
    return { problems: [blind || `${masterDb}.${TABLE} does not exist — create the registry first: node scripts/ycMasterCreate.js`], action: null };
  }
  const never = ' — this script adds two columns to the table scripts/ycMasterCreate.js made, and alters nothing else';
  if (have.join(',') === master.BEFORE_DOC_BUCKET.columns.join(',')) {
    return { problems: [`table ${masterDb}.${TABLE} has no ${DOC_BUCKET.column} column yet, and the two columns are added after it — run first: node ${DOC_BUCKET.script}${tail} --apply`], action: null };
  }
  if (have.join(',') === master.BEFORE_STORAGE_BUCKETS.columns.join(',')) {
    const faults = await master.shapeFaults(conn, masterDb, TABLE, master.BEFORE_STORAGE_BUCKETS.shape);
    if (faults.length) return { problems: faults.map((f) => `table ${masterDb}.${TABLE}: ${f}${never}`), action: null };
    if (await docComment(conn, masterDb) === null) return { problems: [UNKNOWN_COMMENT(masterDb)], action: null };
    return { problems: [], action: { what: `add columns ${NAMES.map((n) => `${TABLE}.${n}`).join(' and ')} (varchar(222), NULL = no bucket), their unique keys, their CHECKs and the CHECK ${STORAGE_BUCKETS.distinct.check}, and write the COMMENT of ${TABLE}.${DOC_BUCKET.column} as it reads now`, sql: ddl(q(masterDb)) } };
  }
  if (have.join(',') === master.COLUMNS[TABLE].join(',')) {
    const faults = await master.shapeFaults(conn, masterDb, TABLE);
    if (faults.length) return { problems: faults.map((f) => `table ${masterDb}.${TABLE} has the columns ${NAMES.join(' and ')}, and: ${f}${never}`), action: null };
    const comment = await docComment(conn, masterDb);
    if (comment === null) return { problems: [UNKNOWN_COMMENT(masterDb)], action: null };
    // the columns are there and doc_bucket still says "tenant 1": the comment alone is owed
    if (comment === 'first') return { problems: [], action: { what: `write the COMMENT of ${TABLE}.${DOC_BUCKET.column} as it reads now (the two columns are there already)`, sql: commentDdl(q(masterDb)) } };
    return { problems: [], action: null };
  }
  return { problems: [`table ${masterDb}.${TABLE} exists with other columns (${have.join(', ')})${never}`], action: null };
}

/** CHECK (default) or --apply. `conn` is ONE mysql2 promise connection. → { ok, applied, pending } */
async function run(conn, { apply = false, masterDb = master.DEFAULT_MASTER, log = console.log } = {}) {
  const tail = masterDb === master.DEFAULT_MASTER ? '' : ` --database ${masterDb}`;
  const rerun = `node scripts/ycMasterStorageBuckets.js${tail}`;
  const next = `node scripts/tenants.js list${masterDb === master.DEFAULT_MASTER ? '' : ` --master ${masterDb}`}`;
  const both = NAMES.map((n) => `${masterDb}.${TABLE}.${n}`).join(' and ');
  log(`uploads and comms-archive bucket columns — ${apply ? 'APPLY' : 'CHECK (read-only)'}; registry schema ${masterDb}`);
  let state = await inspect(conn, { masterDb });
  if (state.problems.length) {
    for (const p of state.problems) log(`  ✗ ${p}`);
    log(`\nNO-GO — ${state.problems.length} problem(s) above; nothing was changed. Fix them, then: ${rerun}`);
    return { ok: false, applied: 0, pending: 0 };
  }
  if (!state.action) {
    log(`  = the columns ${both} are ALREADY THERE, with their unique keys and the three CHECKs, and ${TABLE}.${DOC_BUCKET.column}'s COMMENT reads as it should`);
    log(`\nGO — ${both} are complete (nothing to do). Next: ${next}`);
    return { ok: true, applied: 0, pending: 0 };
  }
  log(`  ${apply ? 'will' : 'would'}: ${state.action.what}`);
  if (!apply) {
    log(`\nGO — 1 step(s) to run, nothing changed yet. Next: ${rerun} --apply`);
    return { ok: true, applied: 0, pending: 1 };
  }
  const send = async (sql, params) => (await conn.query(sql, params || []))[0];
  let code = null;
  const held = await withRegistryLock(send, masterDb, async () => {
    await conn.query(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);
    try { await conn.query(state.action.sql); } catch (err) { code = String((err && err.code) || 'ERROR').slice(0, 64); }
  });
  if (held.locked) {
    log('  ✗ another run holds the provisioning lock of this registry — wait for it, then run again');
    log(`\nNO-GO — nothing was changed. Run again: ${rerun} --apply`);
    return { ok: false, applied: 0, pending: 1 };
  }
  if (code !== null) {
    // the statement is atomic: a failure left the table as it was (the read below says so, not this line)
    log(`  ✗ ${state.action.what}: failed (${code})${code === 'ER_LOCK_WAIT_TIMEOUT' ? ` — the table was in use for more than ${LOCK_WAIT_S} s` : ''}`);
  } else log(`  ✓ ${state.action.what}`);
  state = await inspect(conn, { masterDb });               // the end state, read again
  if (state.problems.length || state.action) {
    for (const p of state.problems) log(`  ✗ ${p}`);
    log(`\nNO-GO — ${code !== null && state.action && !state.problems.length ? 'the statement failed and the table is as it was: nothing was changed' : 'the end state is not what was written'}. Run again: ${rerun} --apply`);
    return { ok: false, applied: code === null ? 1 : 0, pending: state.action ? 1 : 0 };
  }
  log(`\nGO — ${both} are complete (${code === null ? '1 statement ran' : 'the statement reported a failure and the columns are there'}, end state verified). Next: ${next}`);
  return { ok: true, applied: 1, pending: 0 };
}

/**
 * ONE connection that has answered: nothing is asked of the registry through one that has not, so a server that
 * cannot be reached is told apart from a run that stopped part-way. Throws NOT_REACHED (the driver's code in the text).
 */
async function open(mysql, options) {
  const conn = mysql.createConnection({ ...options, timezone: 'Z', connectTimeout: 15_000 }).promise();
  try { await conn.query('SELECT 1'); } catch (err) {
    await conn.end().catch(() => {});
    throw Object.assign(new Error(`the server did not answer (${String((err && err.code) || 'ERROR').slice(0, 64)})`), { code: 'NOT_REACHED' });
  }
  return conn;
}
/** The last line when the run threw: `started` = a connection had answered. */
const closing = (started) => (started
  ? 'NO-GO — could not finish. Nothing was changed unless a ✓ line says so. Run again to resume.'
  : 'NO-GO — nothing was started and nothing was changed. Fix what the line above says, then run again.');

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const argv = process.argv.slice(2);
  const at = argv.indexOf('--database');
  const masterDb = at >= 0 ? String(argv[at + 1] || '') : master.DEFAULT_MASTER;
  const adminHost = process.env.admin_host || process.env.host;
  const adminPort = process.env.admin_port ? Number(process.env.admin_port) : undefined;
  const adminUser = process.env.admin_user || process.env.user;
  const adminPass = process.env.admin_password !== undefined ? process.env.admin_password : process.env.password;
  (async () => {
    let conn;
    try {
      for (const [k, v] of Object.entries({ host: adminHost, user: adminUser })) {
        if (!v) throw new Error(`missing connection env "${k}" (is .env present?)`);
      }
      try {
        const { ensureSqlProxy } = require('./ensure-sql-proxy');
        const proxy = await ensureSqlProxy();
        if (proxy && proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      } catch (e) {
        if (/proxy is not working/.test(e.message)) throw e;
        // ensure-sql-proxy is inert without DEV_SQL_PROXY_INSTANCE — ignore.
      }
      console.log(`server ${adminHost}:${adminPort || 3306} as ${adminUser}`);
      conn = await open(mysql, { host: adminHost, ...(adminPort ? { port: adminPort } : {}), user: adminUser, password: adminPass });
      const r = await run(conn, { apply: argv.includes('--apply'), masterDb });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\n${closing(!!conn)}`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}

module.exports = { run, inspect, ddl, commentDdl, open, closing, TABLE };
