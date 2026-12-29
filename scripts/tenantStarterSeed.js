#!/usr/bin/env node
// scripts/tenantStarterSeed.js
//
/**
 * The starter rows for a tenant that was provisioned BEFORE provisioning wrote
 * them (tenancy T8d-4). The list is services/platform/tenantStarter.js — the
 * same one the provisioning seed step writes for a new tenant:
 *
 *   setting firm_closed_days = []   without the row nothing can be scheduled
 *                                   (services/calendarService.js loadRules)
 *   setting storage_folders         the platform's folder tree
 *   one intake pipeline, 3 stages   New, In progress, Closed
 *   one appointment type            Meeting, 30 minutes
 *
 * WHAT IT WRITES, AND WHAT IT NEVER DOES
 *   INSERTs only — never an UPDATE, never a DELETE. A setting is written only
 *   when the tenant has NO row under that key. The pipeline is written only
 *   when pipeline_templates AND pipeline_stages are both empty; the
 *   appointment type only when calendar_item_types AND calendar_type_options
 *   are both empty. A tenant that has made its own is left exactly as it is,
 *   and the last line says what was left.
 *
 *   NEVER THE ENVIRONMENT-WIRED TENANT. The firm the service's environment is
 *   wired to keeps its defaults in code and its own rows; it is given nothing.
 *   The script asks the registry which tenant the schema it is connected to
 *   belongs to (`<registry>.tenants.db_name`), and compares that id with this
 *   shell's implicit tenant id (env IMPLICIT_TENANT_ID, unset = 1 — read by
 *   lib/tenant.js exactly as the service reads it). On that tenant it reads
 *   nothing more and answers GO: the runner walks it first, and must be able
 *   to go on. A schema the registry does not know, or a registry that cannot
 *   be read, is a NO-GO: it is not known whose rows these would be.
 *
 *   A SHELL THAT IS WRONG ABOUT WHO IS WIRED must not turn the firm into "some
 *   other tenant" (the registry holds the firm under id 3 and this shell lacks
 *   IMPLICIT_TENANT_ID, so it says 1). Before the ids are compared the shell's
 *   word is checked against the registry by the wired tenant's SLUG
 *   (lib/tenant.js implicit().slug — the registry holds the wired tenant under
 *   that slug, or the service does not load): NO-GO when the schema's own row
 *   carries that slug under another id, when the registry has no row under the
 *   shell's implicit id, or when that row's slug is another. Nothing is read
 *   further and nothing is written.
 *
 * DEPLOY ORDER: none. The code reads these rows as it always did.
 *
 * USAGE — on every tenant, the wired one first (ref/TENANCY_RUNBOOK.md):
 *   node scripts/tenants.js migrate scripts/tenantStarterSeed.js [--only <slug>]           # CHECK
 *   node scripts/tenants.js migrate scripts/tenantStarterSeed.js [--only <slug>] --apply
 * ONLY through the runner — never by hand. The runner refuses a shell whose
 * `database` the registry holds under another id before it starts anything
 * (provisionTenant.js wiredTenantProblem); the check above is the second
 * lock, not a licence to do without the first. The runner gives the schema in
 * env `database` and the port in env `port`, starts the script with `--apply`
 * when asked, and hands on `--master <registry schema>` when given it.
 * The runner WARNS that this script loads app modules: lib/tenant.js for the
 * implicit id, and the starter list, which reads no setting and no
 * environment — the list is the same for every tenant.
 *
 * Both modes end with ONE line: GO or NO-GO. RE-RUNNABLE: every run reads the
 * live state first and writes only what is still missing; the write is one
 * transaction. One connection, lock_wait_timeout 5.
 */
'use strict';

const path = require('path');

const SELF = 'node scripts/tenantStarterSeed.js';
const DEFAULT_MASTER = 'yc_master';
const MASTER_RE = /^[a-z0-9_]{1,64}$/;

const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';
const codeOf = (err) => String((err && err.code) || 'ERROR').slice(0, 64);

/**
 * CHECK (apply:false) or write + verify (apply:true). → { ok, line, changed }
 * `implicitId`, `implicitSlug`: the id and the slug of the environment-wired
 * tenant, as this shell has them (lib/tenant.js).
 */
async function run(conn, { apply = false, say = console.log, masterDb = DEFAULT_MASTER, implicitId, implicitSlug } = {}) {
  const starter = require('../services/platform/tenantStarter');   // lazy: the CLI's argument checks need none of it
  let changed = 0;
  const end = (ok, line) => { say(line); return { ok, line, changed }; };
  const send = async (sql, values) => (await conn.query(sql, values))[0];
  if (!MASTER_RE.test(String(masterDb))) return end(false, 'NO-GO — the registry schema name is not lower-case [a-z0-9_] (1-64). Nothing was changed.');
  if (!Number.isSafeInteger(implicitId) || implicitId < 1) return end(false, 'NO-GO — the id of the environment-wired tenant is not known to this run. Nothing was changed.');
  if (typeof implicitSlug !== 'string' || implicitSlug === '') return end(false, 'NO-GO — the slug of the environment-wired tenant is not known to this run. Nothing was changed.');
  await send('SET SESSION lock_wait_timeout = 5');
  await send('SET SESSION innodb_lock_wait_timeout = 5');
  const [who] = await send('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Tenant starter rows — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);
  if (!who.db) return end(false, 'NO-GO — no database is selected (env `database`). Nothing was changed.');

  // Whose schema is this? The registry says; nothing else is believed.
  let owners;
  let wired;
  try {
    owners = await send(`SELECT id, slug FROM ${q(masterDb)}.\`tenants\` WHERE db_name = ?`, [who.db]);
    wired = await send(`SELECT id, slug FROM ${q(masterDb)}.\`tenants\` WHERE id = ?`, [implicitId]);
  } catch (err) {
    return end(false, `NO-GO — the registry ${masterDb} could not be read (${codeOf(err)}), so it is not known which tenant this schema belongs to. Nothing was changed.`);
  }
  if (owners.length !== 1) return end(false, `NO-GO — the registry ${masterDb} holds ${owners.length} tenants for this schema, not one: it is not known whose rows these would be. Nothing was changed.`);
  const tenantId = Number(owners[0].id);
  say(`tenant ${tenantId} (${owners[0].slug}); the environment-wired tenant is ${implicitId} (${implicitSlug}), as this shell has it`);
  // Is this shell right about who is wired? Asked of the registry, by the wired tenant's slug, BEFORE the ids are
  // compared: a shell that says 1 while the registry holds the firm under 3 would otherwise seed the firm.
  if (String(owners[0].slug) === implicitSlug && tenantId !== implicitId) {
    return end(false, `NO-GO — the registry ${masterDb} holds this schema under tenant ${tenantId} with the slug ${implicitSlug}, the environment-wired tenant's, and this shell takes tenant ${implicitId} for the wired one: set IMPLICIT_TENANT_ID=${tenantId} in this shell, as the service has it. Nothing was changed.`);
  }
  if (wired.length !== 1) return end(false, `NO-GO — the registry ${masterDb} has no tenant ${implicitId}, which this shell takes for the environment-wired one: IMPLICIT_TENANT_ID is not what the service has. Nothing was changed.`);
  if (String(wired[0].slug) !== implicitSlug) {
    return end(false, `NO-GO — tenant ${implicitId} on the registry ${masterDb} has the slug ${String(wired[0].slug).slice(0, 63)}, not ${implicitSlug}: this shell's IMPLICIT_TENANT_ID or TENANT_SLUG does not name the environment-wired tenant. Nothing was changed.`);
  }
  if (tenantId === implicitId) return end(true, `GO — nothing to do: tenant ${tenantId} is the environment-wired tenant, which is never given starter rows. Nothing was read further, nothing was changed.`);

  let plan = await starter.pending(send, who.db);
  if (plan.problems.length) {
    for (const p of plan.problems) say(`  ✗ ${p}`);
    return end(false, 'NO-GO — this schema lacks a table the starter rows go into (above): a missed migration, which is the drift check\'s finding. Nothing was changed.');
  }
  for (const k of plan.kept) say(`  = left as it is — ${k}`);
  const lines = starter.describe(plan);
  for (const l of lines) say(`  ${apply ? 'will' : 'would'} write: ${l}`);
  const left = `${plan.kept.length} left as the tenant has ${plan.kept.length === 1 ? 'it' : 'them'}`;
  if (!lines.length) return end(true, `GO — nothing to do: tenant ${tenantId} has every starter row or its own in their place (${left}).`);
  const rows = starter.rowsOf(plan);
  if (!apply) return end(true, `GO — CHECK passed, nothing written: ${rows} row(s) to write (${left}). Next: ${SELF} --apply`);

  let body = false;                        // the transaction's own statements all ran: only its COMMIT is left
  try {
    await send('START TRANSACTION');
    // asked again inside the transaction: what was missing a moment ago may not be now
    plan = await starter.pending(send, who.db);
    if (plan.problems.length) throw Object.assign(new Error(plan.problems.join('; ')), { code: 'STARTER_NOT_READY' });
    const wrote = await starter.write(send, who.db, plan);
    // the end state, read before the commit: nothing of the starter is still missing, and no table lost a row
    const after = await starter.pending(send, who.db);
    if (after.problems.length || after.settings.length || after.groups.length) throw Object.assign(new Error('the rows do not read back'), { code: 'READ_BACK' });
    body = true;
    await send('COMMIT');
    changed = wrote;
  } catch (err) {
    if (body) return end(false, `NO-GO — the COMMIT failed (${codeOf(err)}): it is NOT known whether the rows were written. Run ${SELF} (CHECK) to read them.`);
    await send('ROLLBACK').catch(() => {});
    return end(false, `NO-GO — not written (${codeOf(err)}: ${String(err && err.message).slice(0, 200)}). The transaction was rolled back; nothing was changed.`);
  }
  for (const l of starter.describe(plan)) say(`  ✓ ${l}`);
  return end(true, `GO — applied and verified: ${changed} row(s) written for tenant ${tenantId} (${left}).`);
}

module.exports = { run, DEFAULT_MASTER };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const argv = process.argv.slice(2);
  let apply = false;
  let masterDb = DEFAULT_MASTER;
  let bad = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--apply' && !apply) apply = true;
    else if (argv[i] === '--master' && argv[i + 1] !== undefined) { masterDb = argv[i + 1]; i += 1; }
    else bad = argv[i];
  }
  if (bad !== null) {
    console.log(`Unknown argument: ${bad}\n\nNO-GO — pass nothing (CHECK), --apply, and --master <registry schema> when the registry is not ${DEFAULT_MASTER}. Nothing was changed.`);
    process.exit(1);
  }
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      if (process.env.password === undefined) throw new Error('missing env var "password" (is .env present?)');
      // the implicit tenant's id and slug, read as the service reads them (a value that is not a plain number stops here)
      const wiredTenant = require('../lib/tenant');
      const implicitId = wiredTenant.rules.IMPLICIT_ID;
      const implicitSlug = wiredTenant.implicit().slug;
      conn = mysql.createConnection({
        host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined,
        user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
      }).promise();
      const r = await run(conn, { apply, masterDb, implicitId, implicitSlug });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. Nothing was changed unless a line above says ✓.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
