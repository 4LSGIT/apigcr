#!/usr/bin/env node
// scripts/loginLinkPasswordScrub.js
//
/**
 * Remove the password carried by old auto-login links from stored history
 * (Fred, 2026-12-23). Internal reminder texts of 2025-12 → 2026-05 linked to
 * https://app.4lsg.com?user=…&pass=…; the app dropped those links in SEC-1 and
 * the password has been rotated, but the text was copied into the log, the
 * phone / email / hook / workflow history and the query log. Every one of
 * those is readable through a session key or Casey.
 *
 * The password is READ from the log at run time — never written here, never
 * printed. Exactly one distinct value is expected; anything else is a NO-GO.
 * Only that value is replaced (by [removed]); Zoom's ?pwd= links are untouched.
 *
 * USAGE (repo root, .env reaches production):
 *   node scripts/loginLinkPasswordScrub.js            # CHECK — read-only counts per column
 *   node scripts/loginLinkPasswordScrub.js --apply    # replace, then verify 0 are left
 *
 * ONE connection, short lock waits, ids first and then UPDATE by primary key
 * (a scan under UPDATE would lock every row it reads). RE-RUNNABLE: `log`, the
 * source of the value, is rewritten LAST and in one transaction, so a run that
 * stopped part-way can still read it. One GO / NO-GO line at the end.
 */

'use strict';

const MARK = '[removed]';
const BATCH = 200;
const LINK_RE = /4lsg\.com\/?\?user=[^&\s"\\]+&pass=([^&\s"\\]+)/g;

/** `log` MUST stay last (see above). keep = an ON UPDATE column to hold still. */
const TARGETS = Object.freeze([
  { table: 'phone_event_log', id: 'id', columns: ['body'] },
  { table: 'phone_ingest_executions', id: 'id', columns: ['raw_input'] },
  { table: 'email_log', id: 'id', columns: ['body'] },
  { table: 'email_ingest_executions', id: 'id', columns: ['raw_input'] },
  { table: 'hook_executions', id: 'id', columns: ['raw_input', 'transform_output'] },
  { table: 'hook_delivery_logs', id: 'id', columns: ['request_body'] },
  { table: 'workflow_executions', id: 'id', columns: ['init_data', 'variables'], keep: 'updated_at' },
  { table: 'workflow_execution_steps', id: 'id', columns: ['output_data', 'resolved_config'] },
  { table: 'query_log', id: 'id', columns: ['query'] },
  { table: 'log', id: 'log_id', columns: ['log_data', 'log_message'] },
]);

/** The distinct passwords the log's login links carry (the marker is not one). */
async function readSecrets(conn) {
  const [rows] = await conn.query("SELECT log_data, log_message FROM log WHERE log_data LIKE '%4lsg.com%&pass=%' OR log_message LIKE '%4lsg.com%&pass=%'");
  const found = new Set();
  for (const r of rows) for (const text of [r.log_data, r.log_message]) for (const m of String(text || '').matchAll(LINK_RE)) if (m[1] !== MARK) found.add(m[1]);
  return [...found];
}

/** The value as a literal regex: INSTR finds it in any case (the collation), so the rewrite must too — query_log
 *  holds logins typed with other capitals, which a case-sensitive REPLACE() left behind (2026-12-23). */
const anyCase = (secret) => secret.replace(/[^A-Za-z0-9]/g, '\\$&');

async function idsHolding(conn, t, secret) {
  const [rows] = await conn.query(`SELECT ${t.id} AS id FROM \`${t.table}\` WHERE ${t.columns.map((c) => `INSTR(\`${c}\`, ?) > 0`).join(' OR ')} ORDER BY ${t.id}`, t.columns.map(() => secret));
  return rows.map((r) => r.id);
}

async function rewrite(conn, t, ids, secret) {
  const set = t.columns.map((c) => `\`${c}\` = REGEXP_REPLACE(\`${c}\`, ?, ?, 1, 0, 'i')`).concat(t.keep ? [`${t.keep} = ${t.keep}`] : []).join(', ');
  await conn.beginTransaction();
  try {
    for (let i = 0; i < ids.length; i += BATCH) {
      await conn.query(`UPDATE \`${t.table}\` SET ${set} WHERE ${t.id} IN (?)`, [...t.columns.flatMap(() => [anyCase(secret), MARK]), ids.slice(i, i + BATCH)]);
    }
    const left = await idsHolding(conn, t, secret);
    if (left.length) throw new Error(`${t.table}: ${left.length} row(s) still hold it after the rewrite`);
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  }
}

async function run(conn, { apply = false, log = console.log } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 10');
  await conn.query('SET SESSION innodb_lock_wait_timeout = 10');
  log(`loginLinkPasswordScrub — ${apply ? 'APPLY' : 'CHECK'} — ${new Date().toISOString()}`);
  const end = (ok, line) => { log(line); return { ok, line }; };

  const secrets = await readSecrets(conn);
  if (!secrets.length) return end(true, 'GO — no login link with a password is left in the log. Nothing to do.');
  if (secrets.length !== 1) return end(false, `NO-GO — expected one distinct password in the log's login links, found ${secrets.length}. Paste this to Claude.`);
  const [secret] = secrets;
  if (secret.length < 8) return end(false, 'NO-GO — the value is under 8 characters: too short to replace safely. Paste this to Claude.');

  let total = 0;
  try {
    for (const t of TARGETS) {
      const ids = await idsHolding(conn, t, secret);
      total += ids.length;
      if (apply && ids.length) await rewrite(conn, t, ids, secret);
      log(`  ${t.table}: ${ids.length} row(s)${apply && ids.length ? ' — replaced' : ''}`);
    }
    if (!apply) return end(true, `CHECK OK — ${total} row(s) hold the old password. GO. Next: node scripts/loginLinkPasswordScrub.js --apply`);
    let left = 0;
    for (const t of TARGETS) left += (await idsHolding(conn, t, secret)).length;
    if (left) return end(false, `NO-GO — ${left} row(s) still hold it. Paste this to Claude.`);
    return end(true, `GO — APPLIED: ${total} row(s) rewritten, 0 left.`);
  } catch (err) {
    // A driver error can quote the statement: never print the value with it.
    return end(false, `NO-GO — ${String(err.message).replace(new RegExp(anyCase(secret), 'gi'), MARK)}. Tables reported replaced stay done; re-run --apply.`);
  }
}

module.exports = { run, readSecrets, TARGETS, MARK };

if (require.main === module) {
  const path = require('path');
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      conn = mysql.createConnection({ host: process.env.host, user: process.env.user, password: process.env.password, database: process.env.database, timezone: 'Z', connectTimeout: 15_000 }).promise();
      process.exitCode = (await run(conn, { apply: process.argv.includes('--apply') })).ok ? 0 : 1;
    } catch (err) {
      console.log(`NO-GO — could not ${conn ? 'finish' : 'connect'}: ${err.code || err.message}`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
