#!/usr/bin/env node
// scripts/ycMasterProvisioningLedger.js
//
/**
 * Add the provisioning ledger to the control-plane database (tenancy T8e):
 * `tenant_provisioning_steps`, one row per tenant and step, written by
 * services/platform/provisionTenant.js as it creates a tenant. The DDL is
 * below and filed as ref/migrations/2026-12-24_yc_master_provisioning_ledger.sql;
 * the table and column COMMENTs are its documentation.
 *
 * It needs the registry scripts/ycMasterCreate.js made (the table's foreign
 * key is `tenants.id`): a schema or a `tenants` table that is missing is a
 * NO-GO naming that script, never something this one creates.
 *
 * ── USAGE ────────────────────────────────────────────────────────────────────
 *   admin_user=root admin_password=<root pw> \
 *     node scripts/ycMasterProvisioningLedger.js             # CHECK — read-only
 *   … node scripts/ycMasterProvisioningLedger.js --apply     # create + verify
 *   … --database <name>                                      # another registry schema
 *
 * The connection is the `.env` login or the admin_* overrides (admin_host,
 * admin_port, admin_user, admin_password), as scripts/ycMasterCreate.js takes
 * them. No default database is used: every name is written out.
 *
 * ── CONVENTIONS (CLAUDE.md "A migration that needs a session") ───────────────
 * ONE connection; read-only CHECK by default (SELECTs only); --apply sets
 * lock_wait_timeout low, creates the table when it is missing and VERIFIES it
 * by reading it again; run again to resume; one GO / NO-GO line naming the
 * next command. It never alters or drops: a table of that name with other
 * columns, CHECK constraints, indexes or foreign keys is a NO-GO to read.
 */
'use strict';

const path = require('path');
const master = require('./ycMasterCreate');

const TABLE = 'tenant_provisioning_steps';
const STATUSES = ['running', 'done', 'failed'];
const STEP_CHECK = '^[a-z][a-z_]{0,31}$';
const STATUS_CHECK = `^(${STATUSES.join('|')})$`;
const SCHEMA_RE = /^[a-z0-9_]{1,64}$/;
const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';

/** The CREATE TABLE. `m` is the back-quoted registry schema name. */
function ddl(m) {
  return `CREATE TABLE ${m}.\`${TABLE}\` (
  \`tenant_id\` int unsigned NOT NULL COMMENT 'tenants.id of the tenant being created',
  \`step\` varchar(32) NOT NULL COMMENT 'The step''s name, lower-case letters and underscores (CHECK). The steps and their order are the STEPS list of services/platform/provisionTenant.js (validate, registry, database, schema, seed, verify), then credentials (the store-credentials verb) and activate',
  \`status\` varchar(16) NOT NULL COMMENT 'running | done | failed (CHECK). running = started and not finished: a run that stopped there, or one in progress. A step is done only when this says done AND the step''s own check of the real state agrees - the ledger is the record, never the authority',
  \`started_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC. When the step last started',
  \`finished_at\` datetime DEFAULT NULL COMMENT 'UTC. When it last ended, done or failed. NULL while running',
  \`detail\` json DEFAULT NULL COMMENT 'What the step left: counts, ids, an error CODE, for the schema step how many statements of which template ran. Codes and ids only - NEVER a password, a key or any other secret, and never an error''s text',
  PRIMARY KEY (\`tenant_id\`,\`step\`),
  CONSTRAINT \`fk_tenant_provisioning_steps_tenant\` FOREIGN KEY (\`tenant_id\`) REFERENCES ${m}.\`tenants\` (\`id\`),
  CONSTRAINT \`chk_tenant_provisioning_steps_step\` CHECK (regexp_like(\`step\`, '${STEP_CHECK}', 'c')),
  CONSTRAINT \`chk_tenant_provisioning_steps_status\` CHECK (regexp_like(\`status\`, '${STATUS_CHECK}', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The provisioning ledger: what creating each tenant has done so far, one row per tenant and step (the latest outcome of that step). Written by services/platform/provisionTenant.js through scripts/tenants.js; a run that stopped is resumed from the first step that is not done. Control plane only - no business data, no secret.'`;
}

const COLUMNS = ['tenant_id', 'step', 'status', 'started_at', 'finished_at', 'detail'];
const SHAPE = {
  checks: { chk_tenant_provisioning_steps_step: ['step', STEP_CHECK], chk_tenant_provisioning_steps_status: ['status', STATUS_CHECK] },
  indexes: { PRIMARY: [true, ['tenant_id', 'step']] },
  fks: { fk_tenant_provisioning_steps_tenant: ['tenant_id', 'tenants', 'id'] },
};

/**
 * fn() while this connection holds the registry's provisioning lock — one
 * writer per registry at a time (scripts/tenants.js: provision,
 * store-credentials, activate, suspend). Not waited for: when another
 * connection holds it → { locked: true }, fn is not called. Else { value }.
 * `send(sql, params)` → rows, on the ONE connection the work runs on. The
 * name is server-wide on purpose and carries the registry's schema: these
 * connections have no default database, and the lock is about the registry,
 * not about a tenant's database.
 */
async function withRegistryLock(send, masterDb, fn) {
  const name = `yc_provision:${masterDb}`.slice(0, 64);
  const [r] = await send('SELECT GET_LOCK(?, 0) AS got', [name]);
  if (Number(r.got) !== 1) return { locked: true };
  try { return { value: await fn() }; } finally { await send('SELECT RELEASE_LOCK(?)', [name]).catch(() => {}); }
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
  const rerun = `node scripts/ycMasterProvisioningLedger.js${masterDb === master.DEFAULT_MASTER ? '' : ` --database ${masterDb}`}`;
  log(`provisioning ledger — ${apply ? 'APPLY' : 'CHECK (read-only)'}; registry schema ${masterDb}`);
  let state = await inspect(conn, { masterDb });
  const noGo = (s) => {
    for (const p of s.problems) log(`  ✗ ${p}`);
    log(`\nNO-GO — ${s.problems.length} problem(s) above; nothing was changed. Fix them, then: ${rerun}`);
    return { ok: false, applied: 0, pending: s.action ? 1 : 0 };
  };
  if (state.problems.length) return noGo(state);
  if (!state.action) {
    log(`\nGO — ${masterDb}.${TABLE} is complete (nothing to do). Next: node scripts/tenants.js list`);
    return { ok: true, applied: 0, pending: 0 };
  }
  log(`  ${apply ? 'will' : 'would'}: ${state.action.what}`);
  if (!apply) {
    log(`\nGO — 1 step(s) to run, nothing changed yet. Next: ${rerun} --apply`);
    return { ok: true, applied: 0, pending: 1 };
  }
  await conn.query('SET SESSION lock_wait_timeout = 5');
  await conn.query(state.action.sql);
  log(`  ✓ ${state.action.what}`);
  state = await inspect(conn, { masterDb });             // the end state, read again
  if (state.problems.length || state.action) {
    for (const p of state.problems) log(`  ✗ ${p}`);
    log(`\nNO-GO — the end state is not what was written (1 statement ran). Run again to resume: ${rerun} --apply`);
    return { ok: false, applied: 1, pending: state.action ? 1 : 0 };
  }
  log(`\nGO — ${masterDb}.${TABLE} is complete (1 statement ran, end state verified). Next: node scripts/tenants.js list`);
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

module.exports = { withRegistryLock, run, inspect, ddl, TABLE, COLUMNS, SHAPE, STATUSES };
