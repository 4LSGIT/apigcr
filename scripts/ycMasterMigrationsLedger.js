#!/usr/bin/env node
// scripts/ycMasterMigrationsLedger.js
//
/**
 * Add the applied ledger of migrations to a control-plane database made
 * before the table existed: `tenant_migrations`, one row per tenant per run
 * of `node scripts/tenants.js migrate <script> --apply`, written by
 * services/platform/migrateTenants.js when the script has ended on that
 * tenant's schema. scripts/ycMasterCreate.js makes a NEW registry with the
 * table (the statement and its shape live there); this script is for the
 * registry that is already there. The statement is filed as
 * ref/migrations/2026-12-29_yc_master_tenant_migrations.sql; the table and
 * column COMMENTs are its documentation.
 *
 * It needs the registry scripts/ycMasterCreate.js made (the table's foreign
 * key is `tenants.id`): a schema or a `tenants` table that is missing is a
 * NO-GO naming that script, never something this one creates.
 *
 * ── ORDER ────────────────────────────────────────────────────────────────────
 * Either order is safe. `tenants.js migrate` runs without the table and says
 * in one WARNING that nothing is being recorded; `status` and `migrations`
 * say the ledger is not there yet. The service reads nothing of this table.
 *
 * ── USAGE ────────────────────────────────────────────────────────────────────
 *   admin_user=root admin_password=<root pw> \
 *     node scripts/ycMasterMigrationsLedger.js             # CHECK — read-only
 *   … node scripts/ycMasterMigrationsLedger.js --apply     # create + verify
 *   … --database <name>                                    # another registry schema
 *
 * The connection is the `.env` login or the admin_* overrides (admin_host,
 * admin_port, admin_user, admin_password), as scripts/ycMasterCreate.js takes
 * them. No default database is used: every name is written out. The first
 * line printed names the server the run is talking to.
 *
 * ── CONVENTIONS (CLAUDE.md "A migration that needs a session") ───────────────
 * ONE connection; read-only CHECK by default (SELECTs only); --apply takes
 * the registry's provisioning lock (no scripts/tenants.js run is mid-way),
 * sets lock_wait_timeout low, creates the table when it is missing and
 * VERIFIES it by reading it again; run again = nothing to do; one GO / NO-GO
 * line naming the next command. The CREATE needs the metadata lock of
 * `tenants` (the foreign key) for a moment: a transaction left open on it is
 * a NO-GO after the wait, with nothing changed. It never alters or drops: a
 * table of that name with other columns, CHECK constraints, indexes or
 * foreign keys is a NO-GO to read.
 */
'use strict';

const path = require('path');
const master = require('./ycMasterCreate');
const { withRegistryLock } = require('./ycMasterProvisioningLedger');

const TABLE = master.MIGRATIONS.table;
const COLUMNS = master.COLUMNS[TABLE];
const SHAPE = master.SHAPE[TABLE];
const SCHEMA_RE = /^[a-z0-9_]{1,64}$/;
// Shorter than the registry loader's own statement limit (lib/tenantRegistry.js QUERY_TIMEOUT_MS, 5 s): while this
// statement waits for `tenants`, a load's read of it queues behind — and must outlast the wait.
const LOCK_WAIT_S = 3;
const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';

/** The CREATE TABLE — the one scripts/ycMasterCreate.js runs for a new registry. `m` is the back-quoted registry schema name. */
function ddl(m) {
  const found = master.ddl(m).filter(([table]) => table === TABLE);
  if (found.length !== 1) throw new Error(`scripts/ycMasterCreate.js no longer holds one ${TABLE} statement`);
  return found[0][1];
}

/** Read-only. → { problems: [text], action: { what, sql } | null } */
async function inspect(conn, { masterDb }) {
  const problems = [];
  if (!SCHEMA_RE.test(String(masterDb))) return { problems: [`the schema name "${masterDb}" is not lower-case [a-z0-9_] (1-64)`], action: null };
  const [cols] = await conn.query(
    'SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = ? AND table_name IN (?, ?) ORDER BY table_name, ordinal_position',
    [masterDb, 'tenants', TABLE]);
  const have = {};
  for (const { t, c } of cols) (have[t] = have[t] || []).push(c);
  if (!have.tenants) {
    // not seen is not absent: an account without a right on the registry is shown none of it
    const blind = await master.cannotSee(conn, masterDb);
    return { problems: [blind || `${masterDb}.tenants does not exist — create the registry first: node scripts/ycMasterCreate.js`], action: null };
  }
  if (!have[TABLE]) return { problems, action: { what: `create table ${TABLE}`, sql: ddl(q(masterDb)) } };
  if (have[TABLE].join(',') !== COLUMNS.join(',')) {
    problems.push(`table ${masterDb}.${TABLE} exists with other columns (${have[TABLE].join(', ')}) — this script never alters a table`);
  } else {
    for (const f of await master.shapeFaults(conn, masterDb, TABLE, SHAPE)) problems.push(`table ${masterDb}.${TABLE}: ${f} — this script never alters a table`);
  }
  return { problems, action: null };
}

/** CHECK (default) or --apply. `conn` is ONE mysql2 promise connection. → { ok, applied, pending } */
async function run(conn, { apply = false, masterDb = master.DEFAULT_MASTER, log = console.log } = {}) {
  const rerun = `node scripts/ycMasterMigrationsLedger.js${masterDb === master.DEFAULT_MASTER ? '' : ` --database ${masterDb}`}`;
  const next = `node scripts/tenants.js migrations${masterDb === master.DEFAULT_MASTER ? '' : ` --master ${masterDb}`}`;
  log(`migrations ledger — ${apply ? 'APPLY' : 'CHECK (read-only)'}; registry schema ${masterDb}`);
  let state = await inspect(conn, { masterDb });
  if (state.problems.length) {
    for (const p of state.problems) log(`  ✗ ${p}`);
    log(`\nNO-GO — ${state.problems.length} problem(s) above; nothing was changed. Fix them, then: ${rerun}`);
    return { ok: false, applied: 0, pending: 0 };
  }
  if (!state.action) {
    log(`  = the table ${masterDb}.${TABLE} is ALREADY THERE, with its indexes, its foreign key and its CHECKs`);
    log(`\nGO — ${masterDb}.${TABLE} is complete (nothing to do). Next: ${next}`);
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
    // the statement is atomic: a failure left the registry as it was (the read below says so, not this line)
    log(`  ✗ ${state.action.what}: failed (${code})${code === 'ER_LOCK_WAIT_TIMEOUT' ? ` — the tenants table was in use for more than ${LOCK_WAIT_S} s` : ''}`);
  } else log(`  ✓ ${state.action.what}`);
  state = await inspect(conn, { masterDb });               // the end state, read again
  if (state.problems.length || state.action) {
    for (const p of state.problems) log(`  ✗ ${p}`);
    log(`\nNO-GO — ${code !== null && state.action && !state.problems.length ? 'the statement failed and the registry is as it was: nothing was changed' : 'the end state is not what was written'}. Run again: ${rerun} --apply`);
    return { ok: false, applied: code === null ? 1 : 0, pending: state.action ? 1 : 0 };
  }
  log(`\nGO — ${masterDb}.${TABLE} is complete (${code === null ? '1 statement ran' : 'the statement reported a failure and the table is there'}, end state verified). Next: ${next}`);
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

module.exports = { run, inspect, ddl, TABLE, COLUMNS, SHAPE };
