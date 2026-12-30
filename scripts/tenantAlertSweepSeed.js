#!/usr/bin/env node
// scripts/tenantAlertSweepSeed.js
//
/**
 * The alert sweep's scheduled job, for a tenant that has none (tenancy R2b).
 *
 * WHY. lib/alerting.js runErrorSweep is what scans a tenant's automation
 * failures into system_alerts, mails the grouped digest and writes the
 * heartbeat `alert_last_sweep_at`. Nothing in the code starts it: it runs only
 * as the internal function `run_error_sweep` of a recurring scheduled_jobs
 * row, which the job pass (routes/process_jobs.js, once a minute for every
 * active tenant) picks up. The first firm's row was made by hand, long before
 * there was a second tenant, and provisioning writes no scheduled_jobs row —
 * so a tenant built from the template records its alerts and never mails one.
 *
 * WHAT IT WRITES, AND WHAT IT NEVER DOES
 *   ONE INSERT into scheduled_jobs — the row JOB below, a frozen copy of the
 *   definition (this script reads no app module: it must still run, and still
 *   say what it wrote, after the code around it has moved on). Never an
 *   UPDATE, never a DELETE. It writes NO setting: not the recipients, not the
 *   sender, not a password — those are the tenant's own, entered on its pages
 *   (ref/TENANCY_RUNBOOK.md, "Alert mail on the platform tenant").
 *
 *   A TENANT THAT HAS A SWEEP KEEPS IT EXACTLY AS IT IS. "Has a sweep" = at
 *   least one scheduled_jobs row of type `recurring` whose data is the
 *   internal function run_error_sweep — the same reading lib/alerting.js uses
 *   to keep the sweep's own job out of its scan. Such a tenant is answered
 *   "nothing to do", whatever the row's schedule, and also when it is paused,
 *   finished or there are two of them: each difference from the row this
 *   script would write is SAID, none is changed. Whether such a sweep is
 *   actually running is scripts/tenantAlertReadiness.js's question.
 *
 *   WHAT IT DOES NOT UNDERSTAND IT REFUSES. A recurring row that names the
 *   sweep — by its name, by this script's idempotency_key, or anywhere in its
 *   data — and is NOT the internal function run_error_sweep is a NO-GO with
 *   nothing written: seeding beside it could mean two sweeps, i.e. every
 *   digest twice. A row that is not recurring (a one-time run someone
 *   started) is said and otherwise ignored.
 *
 * DEPLOY ORDER: none. run_error_sweep has been registered for as long as the
 * first firm's row has run it.
 *
 * WHEN IT FIRST RUNS. scheduled_time is the moment of the INSERT (UTC), so an
 * active tenant's sweep runs at the next job pass and then on the cron's
 * minutes. The job pass reschedules a recurring job from the time it was DUE,
 * not from now (process_jobs.js rescheduleRecurring): a row that waits days
 * for its tenant to become active is run once a minute until it has caught
 * up. The sweep is idempotent, so that is noise and not harm — but seed a
 * tenant when it is active.
 *
 * USAGE — on every tenant, the wired one first (ref/TENANCY_RUNBOOK.md):
 *   node scripts/tenants.js migrate scripts/tenantAlertSweepSeed.js [--only <slug>]           # CHECK
 *   node scripts/tenants.js migrate scripts/tenantAlertSweepSeed.js [--only <slug>] --apply
 * The runner gives the schema in env `database` and the port in env `port`,
 * and starts the script with `--apply` when asked. It takes no other argument.
 *
 * Both modes end with ONE line: GO or NO-GO. RE-RUNNABLE: every run reads the
 * live state first; the INSERT is made under a named lock (idempotency_key has
 * no unique index) after the state has been read again. One connection,
 * lock_wait_timeout 5, a time limit on every statement.
 */
'use strict';

const path = require('path');

const SELF = 'node scripts/tenantAlertSweepSeed.js';
const FUNCTION = 'run_error_sweep';
const STATEMENT_MS = 30_000;
const LOCK_WAIT_S = 5;

// THE ROW — a frozen copy. The first firm's own row ("Error Alert Sweep", made by hand) is the model: internal
// function data, every 15 minutes, max_attempts 1 (an idempotent sweep runs again at the next tick — no retry
// ladder), backoff 300. ref/migrations/2026-10-07_cta.sql records that shape, copied from the live row.
const JOB = Object.freeze({
  type: 'recurring',
  status: 'pending',
  active: 1,
  name: 'Error Alert Sweep',
  description: 'Scans the automation failure tables into system_alerts and mails one grouped digest of what is new; writes the heartbeat alert_last_sweep_at (lib/alerting.js runErrorSweep).',
  data: '{"type": "internal_function", "params": {}, "function_name": "run_error_sweep"}',
  recurrence_rule: '*/15 * * * *',
  max_attempts: 1,
  backoff_seconds: 300,
  idempotency_key: FUNCTION,
});
const LIVE_STATUS = Object.freeze(['pending', 'running']);

const codeOf = (err) => String((err && err.code) || 'ERROR').slice(0, 64);
const short = (v, n = 60) => { const s = String(v == null ? '' : v); return s.length > n ? `${s.slice(0, n - 3)}...` : s; };

function dataOf(row) {
  let d = row.data;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch (_) { d = null; } }
  return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
}

/** Is this row the sweep — a recurring job whose data is the internal function run_error_sweep? */
function isSweep(row) {
  const d = dataOf(row);
  return row.type === 'recurring' && !!d && d.type === 'internal_function' && d.function_name === FUNCTION;
}

/** How a sweep row differs from the row this script writes — plain words, [] when it does not. */
function differences(row) {
  const out = [];
  if (Number(row.active) !== 1) out.push('it is paused (active 0)');
  if (!LIVE_STATUS.includes(String(row.status))) out.push(`its status is ${short(row.status, 20)}`);
  if (String(row.recurrence_rule) !== JOB.recurrence_rule) out.push(`its schedule is ${short(row.recurrence_rule, 40)}, not ${JOB.recurrence_rule}`);
  return out;
}

/**
 * Every scheduled_jobs row that has anything to do with the sweep, sorted into
 *   sweeps   recurring rows that ARE the sweep (isSweep)
 *   strange  recurring rows that name it and are not it — never written beside
 *   others   rows that are not recurring (a one-time run): said, not counted
 * SELECT only. `send(sql, values)` → rows.
 */
async function sweepState(send) {
  const rows = await send(
    `SELECT id, type, status, active, name, recurrence_rule, max_attempts, backoff_seconds, idempotency_key, scheduled_time, data
       FROM scheduled_jobs
      WHERE JSON_UNQUOTE(JSON_EXTRACT(data, '$.function_name')) = ?
         OR idempotency_key = ?
         OR name = ?
         OR CAST(data AS CHAR) LIKE ?
      ORDER BY id`,
    [FUNCTION, JOB.idempotency_key, JOB.name, `%${FUNCTION}%`]);
  const out = { sweeps: [], strange: [], others: [] };
  for (const r of rows) {
    if (isSweep(r)) out.sweeps.push(r);
    else if (r.type === 'recurring') out.strange.push(r);
    else out.others.push(r);
  }
  return out;
}

/**
 * CHECK (apply:false) or write + verify (apply:true). → { ok, line, changed }
 */
async function run(conn, { apply = false, say = console.log } = {}) {
  let changed = 0;
  const end = (ok, line) => { say(line); return { ok, line, changed }; };
  const send = async (sql, values) => (await conn.query({ sql, values, timeout: STATEMENT_MS }))[0];
  await send(`SET SESSION lock_wait_timeout = ${LOCK_WAIT_S}`);
  await send(`SET SESSION innodb_lock_wait_timeout = ${LOCK_WAIT_S}`);
  const [who] = await send('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== The alert sweep's scheduled job — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);
  if (!who.db) return end(false, 'NO-GO — no database is selected (env `database`). Nothing was changed.');

  const [has] = await send("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = 'scheduled_jobs' AND table_type = 'BASE TABLE'", [who.db]);
  if (Number(has.n) !== 1) return end(false, 'NO-GO — this schema has no `scheduled_jobs` table: a missed migration, which is the drift check\'s finding. Nothing was changed.');

  const report = (st) => {
    for (const r of st.others) say(`  = job ${r.id} names the sweep and is not recurring (type ${short(r.type, 20)}, status ${short(r.status, 20)}) — a one-time run, not counted`);
    for (const r of st.strange) say(`  ✗ job ${r.id} ("${short(r.name)}") is recurring and names the sweep, but its data is not the internal function ${FUNCTION}`);
  };
  let st = await sweepState(send);
  report(st);
  if (st.strange.length) {
    return end(false, `NO-GO — ${st.strange.length} recurring job(s) name the alert sweep in a shape this script does not understand (job ${st.strange.map((r) => r.id).join(', ')}, above): writing a sweep beside ${st.strange.length === 1 ? 'it' : 'them'} could mean two. Look at ${st.strange.length === 1 ? 'that row' : 'those rows'}; nothing was changed.`);
  }
  if (st.sweeps.length) {
    const odd = [];
    for (const r of st.sweeps) {
      const d = differences(r);
      say(`  = job ${r.id} ("${short(r.name)}") is this tenant's alert sweep: ${short(r.recurrence_rule, 40)}, ${Number(r.active) === 1 ? 'active' : 'paused'}, status ${short(r.status, 20)}${d.length ? ` — NOT as this script would write it: ${d.join('; ')}` : ''}`);
      if (d.length) odd.push(`job ${r.id}: ${d.join('; ')}`);
    }
    if (st.sweeps.length > 1) odd.unshift(`there are ${st.sweeps.length} of them (jobs ${st.sweeps.map((r) => r.id).join(', ')})`);
    if (odd.length) return end(true, `GO — nothing to do, nothing changed: this tenant has an alert sweep of its own, which is NOT as this script would write it (${odd.join(' | ')}). It is left exactly as it is; whether it runs is node scripts/tenantAlertReadiness.js's question.`);
    return end(true, `GO — nothing to do: this tenant has its alert sweep (job ${st.sweeps[0].id}, ${JOB.recurrence_rule}, active).`);
  }

  say(`  ${apply ? 'will' : 'would'} write: scheduled job "${JOB.name}" — ${JOB.type}, ${JOB.recurrence_rule} (UTC), internal function ${FUNCTION}, max_attempts ${JOB.max_attempts}, idempotency_key ${JOB.idempotency_key}; first run at the next job pass`);
  if (!apply) return end(true, `GO — CHECK passed, nothing written: 1 row to write (the alert sweep's job). Next: ${SELF} --apply`);

  // Under a lock named for THIS schema (lock names are the server's, not a schema's): idempotency_key has no unique
  // index, so two runs at once would otherwise both find no row and both write one.
  const lock = `yc_alert_sweep_seed:${who.db}`.slice(0, 64);
  const [got] = await send('SELECT GET_LOCK(?, ?) AS ok', [lock, LOCK_WAIT_S]);
  if (Number(got.ok) !== 1) return end(false, `NO-GO — another run holds this schema's seed lock. Nothing was changed; rerun ${SELF} --apply.`);
  let wrote = null;
  try {
    // asked again under the lock: what was missing a moment ago may not be now
    st = await sweepState(send);
    if (st.sweeps.length || st.strange.length) return end(false, `NO-GO — a job that names the alert sweep appeared while this ran (job ${[...st.sweeps, ...st.strange].map((r) => r.id).join(', ')}). Nothing was written; rerun ${SELF} to read it.`);
    const cols = Object.keys(JOB);
    const ins = await send(
      `INSERT INTO scheduled_jobs (scheduled_time, ${cols.map((c) => `\`${c}\``).join(', ')}) VALUES (UTC_TIMESTAMP(), ${cols.map(() => '?').join(', ')})`,
      cols.map((c) => JOB[c]));
    wrote = Number(ins && ins.insertId);
    changed = 1;
    // the end state, read back: exactly one sweep, the row just written, in the shape written
    const after = await sweepState(send);
    const mine = after.sweeps.length === 1 ? after.sweeps[0] : null;
    const same = !!mine && Number(mine.id) === wrote && !after.strange.length && !differences(mine).length
      && mine.name === JOB.name && mine.idempotency_key === JOB.idempotency_key
      && Number(mine.max_attempts) === JOB.max_attempts && Number(mine.backoff_seconds) === JOB.backoff_seconds;
    if (!same) return end(false, `NO-GO — scheduled job ${wrote} was written and does not read back as the one alert sweep of this schema (${after.sweeps.length} sweep row(s), ${after.strange.length} not understood). Look at scheduled_jobs rows whose data names ${FUNCTION}; this script changes no row.`);
  } catch (err) {
    if (wrote === null) return end(false, `NO-GO — not written (${codeOf(err)}: ${short(err && err.message, 200)}). Nothing was changed.`);
    return end(false, `NO-GO — scheduled job ${wrote} was written and could not be read back (${codeOf(err)}). Run ${SELF} (CHECK) to read it.`);
  } finally {
    await send('SELECT RELEASE_LOCK(?)', [lock]).catch(() => {});
  }
  say(`  ✓ scheduled job ${wrote} "${JOB.name}" (${JOB.recurrence_rule} UTC)`);
  return end(true, `GO — applied and verified: 1 row written, scheduled job ${wrote} — the alert sweep runs at the next job pass and then every 15 minutes.`);
}

module.exports = { run, sweepState, isSweep, differences, JOB, FUNCTION, LIVE_STATUS };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const argv = process.argv.slice(2);
  let apply = false;
  let bad = null;
  for (const a of argv) {
    if (a === '--apply' && !apply) apply = true;
    else bad = a;
  }
  if (bad !== null) {
    console.log(`Unknown argument: ${bad}\n\nNO-GO — pass nothing (CHECK) or --apply. Nothing was changed.`);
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
      conn = mysql.createConnection({
        host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined,
        user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
      }).promise();
      const r = await run(conn, { apply });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. Nothing was changed unless a line above says ✓.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
