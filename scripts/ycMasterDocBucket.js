#!/usr/bin/env node
// scripts/ycMasterDocBucket.js
//
/**
 * Add `tenants.doc_bucket` to a control-plane database made before the column
 * existed: the NAME of a tenant's document bucket, NULL when it has none, with
 * its unique key and its CHECK. scripts/ycMasterCreate.js makes a NEW registry
 * with the column; this script is for the registry that is already there. The
 * statement is below and filed as ref/migrations/2026-12-28_yc_master_doc_bucket.sql;
 * the column's COMMENT is its documentation.
 *
 * It needs the registry scripts/ycMasterCreate.js made: a schema or a
 * `tenants` table that is missing is a NO-GO naming that script.
 *
 * ── ORDER ────────────────────────────────────────────────────────────────────
 * Run it BEFORE scripts/tenants.js is asked for a bucket (provision
 * --doc-bucket, set-doc-bucket): they refuse until the column is there.
 * PREFERRED: deploy the code that knows the column first, then run this
 * script. Either order is safe; the difference is one alert's severity (see
 * the end of CONVENTIONS).
 * The SERVICE does not depend on the order: lib/tenantRegistry.js asks
 * whether the column exists before it reads it, so a revision that knows the
 * column starts on a registry without it (every tenant but 1 then has no
 * bucket, and one warning alert names this script), and a revision from
 * before the column is not disturbed by it (it names the columns it reads).
 *
 * ── USAGE ────────────────────────────────────────────────────────────────────
 *   admin_user=root admin_password=<root pw> \
 *     node scripts/ycMasterDocBucket.js             # CHECK — read-only
 *   … node scripts/ycMasterDocBucket.js --apply     # add + verify
 *   … --database <name>                             # another registry schema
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
 * ONE STATEMENT, so there is no half-way state to resume from: column, unique
 * key and CHECK arrive together or not at all (DDL is atomic), and a run that
 * failed is simply run again. ALGORITHM=COPY, LOCK=SHARED, written out: the
 * engine adds a CHECK constraint by no other algorithm (INSTANT and INPLACE
 * are refused — asked of MySQL 8.4). The copy is of a table with a handful of
 * rows; reads go on during it, writes wait for it, and it ends on a moment's
 * exclusive lock. If the table is in use for longer than lock_wait_timeout
 * the statement gives up having changed nothing. "In use" is wider than
 * `tenants`: the statement also needs the metadata lock of every table with a
 * foreign key to it — tenant_hosts, tenant_credentials,
 * tenant_provisioning_steps — so a transaction left open on any of them is
 * the same NO-GO after 3 s. A registry load whose
 * snapshot was opened before the copy ended and reads `tenants` after it is
 * refused by the engine once (ER_TABLE_DEF_CHANGED): that instance keeps its
 * last good registry and reads again within the minute. Under this code that
 * is a transient failure — a warning alert, tenant_registry_load_failed.
 * Under a revision of the service from before this code the same load raises
 * that alert at ERROR severity (the registry is kept there too).
 *
 * It never drops, and alters nothing it does not recognise: `tenants` must be
 * exactly the table scripts/ycMasterCreate.js made before the column (then
 * the statement runs) or exactly the table with it (then there is nothing to
 * do). Anything else — the column there without its key or its CHECK, another
 * column — is a NO-GO to read.
 *
 * "The table with it" is one of two: with the uploads and comms-archive
 * bucket columns that came after doc_bucket (the table a new registry is
 * made with), or still without them — then this script's GO line names the
 * script that adds those (scripts/ycMasterStorageBuckets.js), which runs
 * only on a registry that has doc_bucket.
 */
'use strict';

const path = require('path');
const master = require('./ycMasterCreate');
const { withRegistryLock } = require('./ycMasterProvisioningLedger');

const TABLE = 'tenants';
const { DOC_BUCKET } = master;
const SCHEMA_RE = /^[a-z0-9_]{1,64}$/;
// Shorter than the registry loader's own statement limit (lib/tenantRegistry.js QUERY_TIMEOUT_MS, 5 s): while this
// statement waits for the table, a load's read of `tenants` queues behind it — and must outlast the wait.
const LOCK_WAIT_S = 3;
const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';

/** The ALTER TABLE. `m` is the back-quoted registry schema name. */
function ddl(m) {
  return `ALTER TABLE ${m}.\`${TABLE}\`
  ADD COLUMN \`${DOC_BUCKET.column}\` varchar(63) DEFAULT NULL COMMENT '${DOC_BUCKET.commentFirst}' AFTER \`${DOC_BUCKET.after}\`,
  ADD UNIQUE KEY \`${DOC_BUCKET.index}\` (\`${DOC_BUCKET.column}\`),
  ADD CONSTRAINT \`${DOC_BUCKET.check}\` CHECK (regexp_like(\`${DOC_BUCKET.column}\`, '${DOC_BUCKET.pattern}', 'c')),
  ALGORITHM=COPY, LOCK=SHARED`;
}

/** Read-only. → { problems: [text], action: { what, sql } | null, owesStorage: the table still lacks the two columns added after this one } */
async function inspect(conn, { masterDb }) {
  if (!SCHEMA_RE.test(String(masterDb))) return { problems: [`the schema name "${masterDb}" is not lower-case [a-z0-9_] (1-64)`], action: null };
  const [cols] = await conn.query(
    'SELECT column_name AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
    [masterDb, TABLE]);
  const have = cols.map((r) => r.c);
  if (!have.length) {
    // not seen is not absent: an account without a right on the registry is shown none of it
    const blind = await master.cannotSee(conn, masterDb);
    return { problems: [blind || `${masterDb}.${TABLE} does not exist — create the registry first: node scripts/ycMasterCreate.js`], action: null };
  }
  const never = ' — this script adds one column to the table scripts/ycMasterCreate.js made, and alters nothing else';
  if (have.join(',') === master.BEFORE_DOC_BUCKET.columns.join(',')) {
    const faults = await master.shapeFaults(conn, masterDb, TABLE, master.BEFORE_DOC_BUCKET.shape);
    if (faults.length) return { problems: faults.map((f) => `table ${masterDb}.${TABLE}: ${f}${never}`), action: null };
    return { problems: [], action: { what: `add column ${TABLE}.${DOC_BUCKET.column} (varchar(63), NULL = no bucket), its unique key ${DOC_BUCKET.index} and its CHECK ${DOC_BUCKET.check}`, sql: ddl(q(masterDb)) } };
  }
  if (have.join(',') === master.BEFORE_STORAGE_BUCKETS.columns.join(',')) {
    // with doc_bucket, before the two columns that came after it: this script's end state
    const faults = await master.shapeFaults(conn, masterDb, TABLE, master.BEFORE_STORAGE_BUCKETS.shape);
    return { problems: faults.map((f) => `table ${masterDb}.${TABLE} has the column ${DOC_BUCKET.column}, and: ${f}${never}`), action: null, owesStorage: true };
  }
  if (have.join(',') === master.COLUMNS[TABLE].join(',')) {
    const faults = await master.shapeFaults(conn, masterDb, TABLE);
    return { problems: faults.map((f) => `table ${masterDb}.${TABLE} has the column ${DOC_BUCKET.column}, and: ${f}${never}`), action: null };
  }
  return { problems: [`table ${masterDb}.${TABLE} exists with other columns (${have.join(', ')})${never}`], action: null };
}

/** CHECK (default) or --apply. `conn` is ONE mysql2 promise connection. → { ok, applied, pending } */
async function run(conn, { apply = false, masterDb = master.DEFAULT_MASTER, log = console.log } = {}) {
  const tail = masterDb === master.DEFAULT_MASTER ? '' : ` --database ${masterDb}`;
  const rerun = `node scripts/ycMasterDocBucket.js${tail}`;
  const list = `node scripts/tenants.js list${masterDb === master.DEFAULT_MASTER ? '' : ` --master ${masterDb}`}`;
  // a registry that has doc_bucket and not yet the two columns added after it: the next thing to run is their script
  const nextOf = (st) => (st.owesStorage ? `node ${master.STORAGE_BUCKETS.script}${tail} (the uploads and comms-archive bucket columns)` : list);
  log(`document bucket column — ${apply ? 'APPLY' : 'CHECK (read-only)'}; registry schema ${masterDb}`);
  let state = await inspect(conn, { masterDb });
  if (state.problems.length) {
    for (const p of state.problems) log(`  ✗ ${p}`);
    log(`\nNO-GO — ${state.problems.length} problem(s) above; nothing was changed. Fix them, then: ${rerun}`);
    return { ok: false, applied: 0, pending: 0 };
  }
  if (!state.action) {
    log(`  = the column ${masterDb}.${TABLE}.${DOC_BUCKET.column} is ALREADY THERE, with its unique key and its CHECK`);
    log(`\nGO — ${masterDb}.${TABLE}.${DOC_BUCKET.column} is complete (nothing to do). Next: ${nextOf(state)}`);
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
  log(`\nGO — ${masterDb}.${TABLE}.${DOC_BUCKET.column} is complete (${code === null ? '1 statement ran' : 'the statement reported a failure and the column is there'}, end state verified). Next: ${nextOf(state)}`);
  return { ok: true, applied: 1, pending: 0 };
}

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
      conn = mysql.createConnection({ host: adminHost, ...(adminPort ? { port: adminPort } : {}), user: adminUser, password: adminPass, timezone: 'Z', connectTimeout: 15_000 }).promise();
      const r = await run(conn, { apply: argv.includes('--apply'), masterDb });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'start'}. Nothing was changed unless a ✓ line says so. Run again to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}

module.exports = { run, inspect, ddl, TABLE };
