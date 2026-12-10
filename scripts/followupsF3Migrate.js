#!/usr/bin/env node
// scripts/followupsF3Migrate.js
//
/**
 * Follow-ups F3 — the SQL step of the daily digest (ref/FOLLOWUPS_DESIGN.md §6,
 * §13 F3): three columns on `users` (each person's own digest switch, days and
 * time), the send ledger `followup_digests`, and the five digest settings.
 * Then, after the deploy, the recurring job.
 *
 *   node scripts/followupsF3Migrate.js           # CHECK — read-only
 *   node scripts/followupsF3Migrate.js --apply   # columns, table, settings (BEFORE the backend deploys)
 *   node scripts/followupsF3Migrate.js --job     # the recurring job row (AFTER the deploy)
 *
 * WHY --apply RUNS FIRST: followup_digest_enabled is on unless '0', so the row
 * must read '0' before the code that obeys it is live; and the backend reads
 * the new users columns, so they must exist before it deploys.
 *
 * THE LOCK. `users` is read on every request. The three columns are appended
 * with ALGORITHM=INSTANT: a metadata-only change that takes the table's
 * exclusive metadata lock for a moment, no copy and no rebuild. It still
 * queues behind any open transaction that has read `users` — and every query
 * on `users` queues behind IT — so the session sets lock_wait_timeout 5 first:
 * a busy table fails the run in 5 s ("Lock wait timeout exceeded"; rerun),
 * never stalls the app. A server that cannot do it INSTANT refuses the
 * statement rather than silently copying the table.
 *
 * --apply inserts only MISSING setting rows; a row already there is the
 * firm's choice and is kept. Seeds:
 *   followup_digest_enabled         '0' — the digest starts dark
 *   followup_digest_subject         Follow-ups
 *   followup_digest_default_days    Sunday,Monday,Tuesday,Wednesday,Thursday
 *   followup_digest_default_time    18:00
 * Every person starts OFF (users.followup_digest_on DEFAULT 0): nobody gets a
 * digest until their own switch is on AND the global one is.
 *
 * --job refuses — writing nothing — unless the schema is complete, the switch
 * reads '0', and the LIVE backend registers followup_digest (F1's check:
 * GET /api/version's commit, grepped in this checkout's git).
 *
 * Rerunnable; ends on ONE GO / NO-GO. One connection, lock_wait_timeout 5.
 * FOLLOWUPS_TEST_DB_URL (a *_test database) points it at a scratch MySQL.
 */
'use strict';

const path = require('path');
const registry = require('../lib/settingsRegistry');
const f1 = require('./followupsF1Migrate');

const CMD = 'node scripts/followupsF3Migrate.js';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SET_DAYS = `set(${DAYS.map((d) => `'${d}'`).join(',')})`;

/** The appended users columns: the exact definition, and what information_schema must read back. */
const USER_COLUMNS = Object.freeze([
  { name: 'followup_digest_on', def: "tinyint(1) NOT NULL DEFAULT '0'", type: 'tinyint(1)', nullable: 'NO', dflt: '0',
    comment: 'Follow-ups F3: 1 = this person gets the daily follow-ups digest (My Settings), 0 = not. Default 0: nobody gets it until they turn it on' },
  { name: 'followup_digest_days', def: `${SET_DAYS} COLLATE utf8mb4_general_ci DEFAULT NULL`, type: SET_DAYS, nullable: 'YES', dflt: null,
    comment: "Follow-ups F3: the office-time weekdays the digest goes out. NULL = app_settings followup_digest_default_days; '' = no day. A day the office is closed (calendarService) is always skipped" },
  { name: 'followup_digest_time', def: 'time DEFAULT NULL', type: 'time', nullable: 'YES', dflt: null,
    comment: 'Follow-ups F3: the office-local (FIRM_TIMEZONE) time of day the digest goes out, on the 5-minute grid, 00:00-23:50 (app-validated: the tick runs every 5 minutes). NULL = app_settings followup_digest_default_time' },
]);

const T_DIGESTS = `CREATE TABLE \`followup_digests\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`user_id\` tinyint NOT NULL COMMENT 'users.user (FK by convention)',
  \`digest_date\` date NOT NULL COMMENT 'the office-local (FIRM_TIMEZONE) day this digest is for: one row per person per day',
  \`state\` varchar(8) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'claimed (a tick owns it; a claim never sent is never re-sent) | sent | failed (failed before any provider call; retried that day up to 3 attempts) | unsure (failed after the mail may have reached the provider; never retried) | closed (the office was closed when the slot came or at the tick; the day is lost) | empty (nothing to show, nothing sent) — app-validated',
  \`attempts\` tinyint unsigned NOT NULL DEFAULT '1',
  \`claimed_at\` datetime NOT NULL COMMENT 'UTC: the latest claim',
  \`sent_at\` datetime DEFAULT NULL COMMENT 'UTC',
  \`as_of\` datetime DEFAULT NULL COMMENT 'UTC: when the list was read; the next digest''s "new since your last digest" starts here',
  \`shown\` json DEFAULT NULL COMMENT 'what the digest showed: followup_items ids per group {due_soon, new, open, unknown_no_message: {count, ids}}. Ids only — no text, no address',
  \`error\` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'a failed, unsure, closed or stuck row: an error code or class only (office_closed, stuck_claim) — never an address or message text',
  \`alerted_at\` datetime DEFAULT NULL COMMENT 'UTC: the alert for this row was raised — a stuck claim or a send that failed for good (once per row, so once per person per day)',
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uniq_user_day\` (\`user_id\`,\`digest_date\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups F3: the daily digest ledger — one row per person per office day the digest ran for them, and what it showed. Ids only, no text'`;
const DIGEST_SHAPE = ['id', 'user_id', 'digest_date', 'state', 'attempts', 'claimed_at', 'sent_at', 'as_of', 'shown', 'error', 'alerted_at'];

const SEED = Object.freeze({
  followup_digest_enabled: '0',
  followup_digest_subject: 'Follow-ups',
  followup_digest_default_days: 'Sunday,Monday,Tuesday,Wednesday,Thursday',
  followup_digest_default_time: '18:00',
});
const KEYS = Object.freeze(Object.keys(SEED));

const JOB_KEY = 'followup_digest';
const JOB = Object.freeze({
  name: 'Follow-ups Digest',
  description: 'Every 5 minutes: sends the daily follow-ups email to each person whose time has come today, on a day they chose and the office is open — once per person per day (followup_digests). Gated on app_settings followup_digest_enabled (on unless 0) and each person\'s own switch (My Settings). ref/FOLLOWUPS_DESIGN.md §6.',
  data: '{"type": "internal_function", "params": {}, "function_name": "followup_digest"}',
  rule: '*/5 * * * *',
});
const JOB_LOCK = "CONCAT(DATABASE(), ':followups_f3_job')";
const stopWith = f1.stopWith;

async function readUserColumns(conn) {
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME AS n, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN (?)`,
    [USER_COLUMNS.map((c) => c.name)]);
  const out = {};
  for (const c of USER_COLUMNS) {
    const r = rows.find((x) => x.n === c.name);
    if (!r) { out[c.name] = false; continue; }
    const got = { type: String(r.type), nullable: r.nullable, dflt: r.dflt == null ? null : String(r.dflt), comment: String(r.comment) };
    const want = { type: c.type, nullable: c.nullable, dflt: c.dflt, comment: c.comment };
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      throw new Error(`users.${c.name} exists as ${JSON.stringify(got)}, not ${JSON.stringify(want)} — nothing was altered; fix it by hand first`);
    }
    out[c.name] = true;
  }
  return out;
}

async function digestTable(conn) {
  const [cols] = await conn.query(
    `SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'followup_digests' ORDER BY ORDINAL_POSITION`);
  if (!cols.length) return false;
  const names = cols.map((c) => c.n).join(',');
  if (names !== DIGEST_SHAPE.join(',')) throw new Error(`followup_digests exists with another shape: ${names}`);
  const [idx] = await conn.query(
    `SELECT COLUMN_NAME AS c, NON_UNIQUE AS nu FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'followup_digests' AND INDEX_NAME = 'uniq_user_day' ORDER BY SEQ_IN_INDEX`);
  if (idx.map((r) => r.c).join(',') !== 'user_id,digest_date' || idx.some((r) => Number(r.nu) !== 0)) {
    throw new Error('followup_digests lacks UNIQUE uniq_user_day (user_id, digest_date) — the once-a-day guarantee rests on it');
  }
  return true;
}

async function readSettings(conn) {
  const [rows] = await conn.query('SELECT `key`, `value`, is_secret FROM app_settings WHERE `key` IN (?)', [KEYS]);
  const by = new Map();
  for (const r of rows) {
    const key = String(r.key);
    const want = KEYS.find((k) => k.toLowerCase() === key.toLowerCase().trimEnd());
    if (key !== want) throw new Error(`app_settings holds "${key}", which is the row of ${want} (the key column ignores case and trailing spaces) — rename or delete it first`);
    if (Number(r.is_secret)) throw new Error(`app_settings.${key} is flagged is_secret — the digest could not read it`);
    by.set(key, r.value == null ? null : String(r.value));
  }
  return by;
}

async function state(conn) {
  const s = { cols: await readUserColumns(conn), table: await digestTable(conn), settings: await readSettings(conn) };
  const [jobs] = await conn.query('SELECT id, type, recurrence_rule, active, data FROM scheduled_jobs WHERE idempotency_key = ? ORDER BY id', [JOB_KEY]);
  s.job = jobs[0] || null;
  s.jobIds = jobs.map((j) => j.id);
  return s;
}

const schemaLeft = (s) => Object.values(s.cols).some((v) => !v) || !s.table || KEYS.some((k) => !s.settings.has(k));
const switchLabel = (s) => (s.settings.has('followup_digest_enabled') ? JSON.stringify(s.settings.get('followup_digest_enabled')) : 'absent (= on)');

function jobProblems(s) {
  if (s.jobIds.length > 1) return [`${s.jobIds.length} rows carry idempotency_key ${JOB_KEY} (jobs ${s.jobIds.join(', ')})`];
  const job = s.job;
  let data = job.data;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
  const p = [];
  if (job.type !== 'recurring') p.push(`type ${JSON.stringify(job.type)}`);
  if (job.recurrence_rule !== JOB.rule) p.push(`recurrence_rule ${JSON.stringify(job.recurrence_rule)}`);
  if (Number(job.active) !== 1) p.push(`active ${job.active}`);
  if (!data || data.type !== 'internal_function') p.push(`data.type ${JSON.stringify(data ? data.type : null)}`);
  if (!data || data.function_name !== JOB_KEY) p.push(`data.function_name ${JSON.stringify(data ? data.function_name : null)}`);
  return p;
}

async function run(conn, { apply = false, log = console.log } = {}) {
  for (const k of KEYS) if (!registry.isRegistered(k)) throw new Error(`${k} is not registered in lib/settingsRegistry.js — this script belongs to the F3 slice that registers it`);
  for (const [k, v] of Object.entries(SEED)) {
    const ok = registry.validate(k, v);
    if (ok !== true) throw new Error(`the seed for ${k} fails its registry check: ${ok}`);
  }
  await conn.query('SET SESSION lock_wait_timeout = 5');
  let s = await state(conn);
  const addCols = USER_COLUMNS.filter((c) => !s.cols[c.name]);
  for (const c of USER_COLUMNS) log(s.cols[c.name] ? `  ✓ users.${c.name}: present` : `  · users.${c.name}: missing — --apply adds it (ALGORITHM=INSTANT)`);
  log(s.table ? '  ✓ followup_digests: present' : '  · followup_digests: missing — --apply creates it');
  const missing = KEYS.filter((k) => !s.settings.has(k));
  for (const k of KEYS) {
    if (!s.settings.has(k)) log(`  · ${k}: missing — --apply inserts ${JSON.stringify(SEED[k])}`);
    else log(s.settings.get(k) === SEED[k] ? `  ✓ ${k}: present, the seed value` : `  ✓ ${k}: present, the firm's own value (kept): ${JSON.stringify(s.settings.get(k))}`);
  }
  if (s.settings.has('followup_digest_enabled') && String(s.settings.get('followup_digest_enabled')).trim() !== '0') {
    log(`  ! followup_digest_enabled reads ${switchLabel(s)}: the digest is ON (kept — this script never changes a row)`);
  }

  if (!apply) {
    const todo = [...addCols.map((c) => `users.${c.name}`), ...(s.table ? [] : ['followup_digests']), ...missing];
    log(todo.length
      ? `\nGO — CHECK passed, nothing written. --apply does ${todo.length} thing(s): ${todo.join(', ')}. Next: ${CMD} --apply (BEFORE the F3 backend deploys)`
      : `\nGO — CHECK passed: the F3 schema and settings are in place. Next: ${s.job ? `${CMD} --job (it checks the row against the live backend)` : `deploy the F3 backend, then ${CMD} --job`}`);
    return { ok: true, addCols: addCols.map((c) => c.name), table: s.table, missing };
  }

  if (addCols.length) {
    const t0 = Date.now();
    await conn.query(`ALTER TABLE \`users\` ${addCols.map((c) => `ADD COLUMN \`${c.name}\` ${c.def} COMMENT ${conn.escape(c.comment)}`).join(', ')}, ALGORITHM=INSTANT`);
    log(`  ✓ users: added ${addCols.map((c) => c.name).join(', ')} (${Date.now() - t0} ms)`);
  }
  if (!s.table) {
    await conn.query(T_DIGESTS);
    log('  ✓ created followup_digests');
  }
  if (missing.length) {
    await conn.query('START TRANSACTION');
    try {
      for (const k of missing) await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, ?, 0, 1)', [k, SEED[k]]);
      await conn.query('COMMIT');
    } catch (err) {
      await conn.query('ROLLBACK').catch(() => {});
      throw err;
    }
    for (const k of missing) log(`  ✓ inserted ${k}`);
  }

  s = await state(conn);
  if (schemaLeft(s)) throw new Error('after the run the F3 schema is still incomplete');
  for (const k of missing) if (s.settings.get(k) !== SEED[k]) throw new Error(`${k} reads back ${JSON.stringify(s.settings.get(k))}, not the seed`);
  const [[on]] = await conn.query('SELECT COUNT(*) AS n FROM users WHERE followup_digest_on <> 0');
  log(`\nGO — the F3 schema and all ${KEYS.length} settings are in place (${missing.length} inserted); digest switch ${switchLabel(s)}; ${Number(on.n)} person(s) switched on. ` +
    `This step runs BEFORE the backend: the switch is on unless '0'. Next: land and deploy the F3 code, then ${CMD} --job`);
  return { ok: true, addCols: addCols.map((c) => c.name), table: true, missing };
}

/** --job: the recurring row, after the deploy (F1's addJob, for followup_digest). */
async function addJob(conn, { log = console.log, backendCheck = () => f1.liveBackendKnows({ fn: JOB_KEY, slice: 'F3' }) } = {}) {
  await conn.query('SET SESSION innodb_lock_wait_timeout = 5');
  const [[l]] = await conn.query(`SELECT GET_LOCK(${JOB_LOCK}, 10) AS got`);
  if (Number(l.got) !== 1) throw stopWith('another --job run holds its lock', 'nothing was written; rerun in a minute');
  try {
    const s = await state(conn);
    if (schemaLeft(s)) throw stopWith('the F3 schema is not complete', `nothing was written; run ${CMD} --apply first`);
    if (s.job) {
      const probs = jobProblems(s);
      if (probs.length) {
        throw stopWith(`scheduled job ${s.jobIds.join(', ')} (idempotency_key ${JOB_KEY}) is not the digest's row: ${probs.join(', ')}`,
          `nothing was written; fix or delete scheduled job ${s.jobIds.join(', ')}, then rerun ${CMD} --job`);
      }
      const { commit } = await backendCheck();
      log(`live backend ${commit.slice(0, 7)} registers ${JOB_KEY}`);
      log(`\nGO — scheduled job ${s.job.id} is already present and is the digest's row (${JOB.rule}); switch ${switchLabel(s)}. Next: ${s.settings.get('followup_digest_enabled') === '0' ? 'set followup_digest_enabled to 1 when the arc says so' : 'nothing; the digest is on'}`);
      return { ok: true, id: s.job.id };
    }
    if (s.settings.get('followup_digest_enabled') !== '0') {
      throw stopWith(`followup_digest_enabled reads ${switchLabel(s)}, not "0" — the job would start sending at its first tick`,
        'nothing was written; set followup_digest_enabled to 0, rerun, then turn it on when the arc says so');
    }
    const { commit } = await backendCheck();
    log(`live backend ${commit.slice(0, 7)} registers ${JOB_KEY}`);
    const [ins] = await conn.query(
      `INSERT INTO scheduled_jobs (type, scheduled_time, status, active, name, description, data, recurrence_rule, max_attempts, backoff_seconds, idempotency_key)
       VALUES ('recurring', UTC_TIMESTAMP(), 'pending', 1, ?, ?, ?, ?, 1, 300, ?)`,
      [JOB.name, JOB.description, JOB.data, JOB.rule, JOB_KEY]);
    const id = ins.insertId;
    const after = await state(conn);
    if (!after.job || after.jobIds.length !== 1 || after.job.id !== id) {
      throw stopWith(`scheduled job ${id} was written but reads back as ${after.jobIds.length ? `jobs ${after.jobIds.join(', ')}` : 'missing'}`,
        `look at scheduled_jobs rows with idempotency_key ${JOB_KEY}, fix or delete them, then rerun ${CMD} --job`);
    }
    const probs = jobProblems(after);
    if (probs.length) throw stopWith(`scheduled job ${id} was written and reads back wrong: ${probs.join(', ')}`, `fix or delete job ${id}, then rerun ${CMD} --job`);
    log(`  ✓ added scheduled job ${id} (${JOB_KEY})`);
    log(`\nGO — scheduled job ${id} added (${JOB.rule}); the switch is "0", so each tick returns at once and sends nothing. Next: set followup_digest_enabled to 1 when the arc says so`);
    return { ok: true, id };
  } finally {
    await conn.query(`SELECT RELEASE_LOCK(${JOB_LOCK})`).catch(() => {});
  }
}

module.exports = { run, addJob, USER_COLUMNS, T_DIGESTS, DIGEST_SHAPE, SEED, KEYS, JOB, JOB_KEY };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  const job = process.argv.includes('--job');
  (async () => {
    let conn;
    try {
      const unknown = process.argv.slice(2).filter((a) => a !== '--apply' && a !== '--job');
      if (unknown.length) throw new Error(`unknown argument ${unknown.join(' ')} — the stages are --apply and --job`);
      if (apply && job) throw new Error('--apply and --job are separate runs');
      const testUrl = process.env.FOLLOWUPS_TEST_DB_URL;
      let opts;
      if (testUrl) {
        if (!/_test$/.test(new URL(testUrl).pathname)) throw new Error('FOLLOWUPS_TEST_DB_URL must name a *_test database');
        opts = { uri: testUrl, timezone: 'Z' };
      } else {
        const proxy = await ensureSqlProxy();
        if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
        for (const k of ['host', 'user', 'password', 'database']) if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
        opts = { host: process.env.host, user: process.env.user, password: process.env.password,
          database: process.env.database, timezone: 'Z', connectTimeout: 15_000 };
      }
      conn = mysql.createConnection(opts).promise();
      const r = job ? await addJob(conn) : await run(conn, { apply });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(err.next
        ? `\n${err.message}\n\nNO-GO — stopped: ${err.next}.`
        : `\n${err.message}\n\nNO-GO — stopped. A ✓ above is what landed; rerun to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
      process.exit();
    }
  })();
}
