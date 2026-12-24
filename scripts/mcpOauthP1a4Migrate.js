#!/usr/bin/env node
// scripts/mcpOauthP1a4Migrate.js
//
/**
 * MCP OAuth P1a-4 — the two things the cleanup slice needs in the database
 * (ref/MCP_OAUTH_DESIGN.md §12). Run AFTER the P1a-4 code is deployed:
 *
 *   1. The COMMENT on mcp_tokens.successor_enc. It said the ciphertext is
 *      "kept at most 60 s"; it is USABLE for 60 s and can sit longer on a
 *      connection that never refreshes again, until the daily sweep clears
 *      it. Comment-only: the column definition is restated exactly.
 *   2. The scheduled_jobs row "MCP OAuth Sweep" (idempotency_key
 *      mcp_oauth_sweep), daily at 07:20 UTC, calling the internal function
 *      mcp_oauth_sweep (services/mcpOauthSweep.js).
 *
 * WHY AFTER THE DEPLOY (the usual order is SQL → backend): no code reads
 * either, and a job row against a backend that does not register the function
 * fails at its first tick and pages IT. So --apply REFUSES, writing nothing,
 * unless the live backend's commit (GET /api/version) registers
 * mcp_oauth_sweep in a file the registry loads — asked of this checkout's git
 * (scripts/followupsF1Migrate.js liveBackendKnows).
 *
 * USAGE (from a checkout that has fetched the live commit, whose .env reaches production):
 *
 *   node scripts/mcpOauthP1a4Migrate.js           # CHECK — read-only, prints the plan
 *   node scripts/mcpOauthP1a4Migrate.js --apply   # run it (resumable)
 *
 * Ends on ONE GO / NO-GO line. --apply reads the live state and does only what
 * is left; a column or a job row that is there with another shape stops it.
 * One connection, lock_wait_timeout 5: an ALTER queued behind a long
 * transaction would stall every query on mcp_tokens.
 * The applied SQL is recorded in ref/migrations/2026-12-24_mcp_oauth_p1a4.sql.
 */
'use strict';

const path = require('path');

const COLUMN = 'successor_enc';
const TYPE = 'text';
const FIRST_COMMENT = 'kind=refresh, spent: the pair issued in its place, ENCv1 ciphertext (lib/credentialCrypto), kept at most 60 s so a lost response can be answered again; cleared after. The ONLY token material stored anywhere, and never in clear';
const COMMENT = 'kind=refresh, spent: the pair issued in its place, ENCv1 ciphertext (lib/credentialCrypto), USABLE for 60 s (successor_until) so a lost response can be answered again. Cleared when the successor is used, when the grant is revoked, at the grant\'s next refresh after the window, or by the daily sweep an hour after it. The ONLY token material stored anywhere, and never in clear';
const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
// Comment-only: the definition is restated exactly, so nothing but the comment changes.
const RECOMMENT = `ALTER TABLE mcp_tokens
  MODIFY COLUMN ${COLUMN} ${TYPE} COLLATE utf8mb4_general_ci NULL COMMENT ${sqlString(COMMENT)},
  ALGORITHM=INSTANT`;

const JOB_KEY = 'mcp_oauth_sweep';
const JOB = {
  name: 'MCP OAuth Sweep',
  description: 'Daily cleanup of dead AI-connector token rows: expired access tokens and unused codes, the tokens of connections ended over 30 days ago, declined sign-in requests, and token ciphertext past its 60-second use. Never deletes a spent code or refresh token of a live connection (services/mcpOauthSweep.js).',
  data: '{"type": "internal_function", "params": {}, "function_name": "mcp_oauth_sweep"}',
  rule: '20 7 * * *',
};
const JOB_LOCK = "CONCAT(DATABASE(), ':mcp_oauth_p1a4_job')";
const CMD = 'node scripts/mcpOauthP1a4Migrate.js';

async function columnNow(conn) {
  const [rows] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_tokens' AND COLUMN_NAME = ?`,
    [COLUMN]);
  return rows[0] || null;
}

function assertShape(got, comments = [COMMENT]) {
  if (!got) throw new Error(`mcp_tokens.${COLUMN} is not there — this is not the expected table`);
  if (got.type !== TYPE || got.nullable !== 'YES' || got.dflt !== null || got.collation !== 'utf8mb4_general_ci' || !comments.includes(got.comment)) {
    throw new Error(`mcp_tokens.${COLUMN} has another shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.collation}, comment ${comments.includes(got.comment) ? 'ok' : 'differs'})`);
  }
}

/** The job rows carrying our key, and what is wrong with them (nothing, when there is exactly one right row). */
async function jobState(conn) {
  const [rows] = await conn.query('SELECT id, type, status, recurrence_rule, active, data FROM scheduled_jobs WHERE idempotency_key = ? ORDER BY id', [JOB_KEY]);
  const problems = [];
  if (rows.length > 1) problems.push(`${rows.length} rows carry idempotency_key ${JOB_KEY} (jobs ${rows.map((r) => r.id).join(', ')})`);
  if (rows.length === 1) {
    const j = rows[0];
    let data = j.data;
    try { if (typeof data === 'string') data = JSON.parse(data); } catch (_) { data = null; }
    if (j.type !== 'recurring') problems.push(`type ${j.type}`);
    if (j.recurrence_rule !== JOB.rule) problems.push(`rule ${j.recurrence_rule}`);
    if (Number(j.active) !== 1) problems.push('not active');
    if (!data || data.type !== 'internal_function' || data.function_name !== JOB_KEY) problems.push('data names another function');
  }
  return { rows, problems };
}

function stopWith(message, next) { const e = new Error(message); e.next = next; return e; }

async function run(conn, { apply, log = console.log, backendCheck } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  await conn.query('SET SESSION innodb_lock_wait_timeout = 5');

  const col = await columnNow(conn);
  assertShape(col, [COMMENT, FIRST_COMMENT]);
  const stale = col.comment === FIRST_COMMENT;
  const jobs = await jobState(conn);
  if (jobs.problems.length) {
    throw stopWith(`scheduled job (idempotency_key ${JOB_KEY}) is not the sweep's row: ${jobs.problems.join(', ')}`,
      `nothing was written; fix or delete scheduled job ${jobs.rows.map((r) => r.id).join(', ')}, then rerun ${CMD}`);
  }
  const jobThere = jobs.rows.length === 1;
  log(`mcp_tokens.${COLUMN} comment: ${stale ? 'the first one — to be rewritten' : 'current'}`);
  log(`scheduled job ${JOB_KEY}: ${jobThere ? `there (job ${jobs.rows[0].id}, ${JOB.rule})` : `to add (${JOB.rule} UTC)`}`);

  if (!stale && jobThere) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }
  // Both steps wait for the deployed code: asked before CHECK says GO too, so a GO means --apply will run.
  const check = backendCheck || (() => require('./followupsF1Migrate').liveBackendKnows({ fn: JOB_KEY, slice: 'MCP OAuth P1a-4' }));
  const { commit } = await check();
  log(`live backend ${commit.slice(0, 7)} registers ${JOB_KEY}`);
  if (!apply) {
    log(`\nGO — CHECK passed, nothing written. Next: ${CMD} --apply`);
    return { ok: true };
  }

  if (stale) {
    const [[before]] = await conn.query(`SELECT COUNT(*) AS total, COALESCE(SUM(${COLUMN} IS NOT NULL), 0) AS set_rows FROM mcp_tokens`);
    await conn.query(RECOMMENT);
    log(`  ✓ rewrote the comment on ${COLUMN}`);
    assertShape(await columnNow(conn));
    const [[end]] = await conn.query(`SELECT COUNT(*) AS total, COALESCE(SUM(${COLUMN} IS NOT NULL), 0) AS set_rows FROM mcp_tokens`);
    // Tokens come and go while this runs once the connector is on; a comment-only change moves none itself.
    log(`    mcp_tokens rows ${before.total} → ${end.total}, with ciphertext ${before.set_rows} → ${end.set_rows}`);
  }

  if (!jobThere) {
    const [[l]] = await conn.query(`SELECT GET_LOCK(${JOB_LOCK}, 10) AS got`);
    if (Number(l.got) !== 1) throw stopWith('another run holds the job lock', 'the comment step above stands; rerun in a minute');
    try {
      const again = await jobState(conn);
      if (again.rows.length) throw stopWith('a job row appeared while this ran', `rerun ${CMD} — it checks the row already there`);
      // A plain INSERT under the lock (idempotency_key has no UNIQUE and no index).
      const [ins] = await conn.query(
        `INSERT INTO scheduled_jobs (type, scheduled_time, status, active, name, description, data, recurrence_rule, max_attempts, backoff_seconds, idempotency_key)
         VALUES ('recurring', UTC_TIMESTAMP(), 'pending', 1, ?, ?, ?, ?, 1, 300, ?)`,
        [JOB.name, JOB.description, JOB.data, JOB.rule, JOB_KEY]);
      const after = await jobState(conn);
      if (after.rows.length !== 1 || after.rows[0].id !== ins.insertId || after.problems.length) {
        throw stopWith(`scheduled job ${ins.insertId} was written but reads back wrong (${after.problems.join(', ') || `${after.rows.length} rows`})`,
          `look at scheduled_jobs rows with idempotency_key ${JOB_KEY}, fix or delete them, then rerun ${CMD}`);
      }
      log(`  ✓ added scheduled job ${ins.insertId} (${JOB_KEY}, ${JOB.rule} UTC; its first run is the next tick)`);
    } finally {
      await conn.query(`SELECT RELEASE_LOCK(${JOB_LOCK})`).catch(() => {});
    }
  }

  log('\nGO — the comment is current and the daily sweep is scheduled. Nothing else to run.');
  return { ok: true };
}

module.exports = { run, jobState, COLUMN, TYPE, COMMENT, FIRST_COMMENT, RECOMMENT, JOB, JOB_KEY };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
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
      const r = await run(conn, { apply });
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
