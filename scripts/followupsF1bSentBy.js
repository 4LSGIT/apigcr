#!/usr/bin/env node
// scripts/followupsF1bSentBy.js
//
/**
 * Follow-ups F1b — who sent an outgoing text or email: a nullable `sent_by` on
 * `rc_messages_log` and `email_log` (Fred's ruling 2026-12-09; lib/sentBy.js):
 *
 *   a users.user   a signed-in staff member typed and sent it
 *   0              an automation or an API-key caller (users.user 0 = Automations)
 *   NULL           written before F1b, or a send path that states nothing
 *
 * Typed exactly like users.user (signed tinyint), so a value is a user id.
 *
 * RUNS BEFORE the F1b code lands (SQL → backend): phoneService and the email
 * adapters name the column in their INSERTs from that commit on, and an INSERT
 * naming a missing column fails — fire-and-forget, so the send would go out
 * with NO log row. Every existing row gets NULL; nothing reads the column yet.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/followupsF1bSentBy.js            # CHECK — read-only
 *   node scripts/followupsF1bSentBy.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and adds only the column(s) still missing. No backup step:
 * it adds a NULL column to each table and changes no existing value.
 *
 * LOCKS. Both tables are written on every send (and email_log on every ingest
 * tick). ALGORITHM=INSTANT (MySQL 8.4 — live is 8.4.11) is a metadata-only
 * change: no table copy, no row touched, no rebuild. It still takes an
 * EXCLUSIVE metadata lock for an instant, and an ALTER queued behind a long
 * transaction blocks every later query on the table while it waits — the
 * global lock_wait_timeout is a year. So the session sets it to 5 s: a busy
 * table makes the ALTER fail fast (rerun), never stall the app. A refused
 * INSTANT plan fails instead of falling back to a copy (ALGORITHM is explicit).
 * INSTANT columns count against InnoDB's 64 row versions per table; CHECK
 * prints the count it can read.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER
 * (CLAUDE.md, Deploy). Real-engine twin: tests/followupsF1bSentBy.mysql.test.js.
 * The SQL is recorded in ref/migrations/2026-12-09_followups_f1b_sent_by.sql.
 */
'use strict';

const path = require('path');

const COMMON = "Who sent this outgoing message (Follow-ups F1b, 2026-12): users.user of the signed-in staff member who typed and sent it; 0 = an automation or an API-key caller (users.user 0 = Automations); NULL = written before F1b, or a send path that states nothing (the legacy /ringcentral shims) - never read as staff or as automation. lib/sentBy.js.";
const COMMENTS = Object.freeze({
  rc_messages_log: `${COMMON} Written by phoneService.sendSms / sendMms.`,
  email_log: `${COMMON} Outbound rows only, written by the email adapters from emailService's sent_by; ingest rows (gmail-firm, mailbox-imap, ...) are always NULL, even mail staff sent from Gmail itself.`,
});
const TABLES = Object.keys(COMMENTS);
// Columns that must be there for this to be the expected table.
const ANCHORS = Object.freeze({
  rc_messages_log: ['id', 'type', 'from_number', 'to_number', 'status'],
  email_log: ['id', 'source', 'message_id', 'from_email', 'processed_at'],
});

const sqlString = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
const addSql = (table) =>
  `ALTER TABLE \`${table}\` ADD COLUMN \`sent_by\` tinyint DEFAULT NULL COMMENT ${sqlString(COMMENTS[table])}, ALGORITHM=INSTANT`;

async function column(conn, table, name) {
  const [[row]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, name]);
  return row || null;
}

/** → true when <table>.sent_by is there and right, false when absent; throws on any other shape. */
async function sentByState(conn, table) {
  const got = await column(conn, table, 'sent_by');
  if (!got) return false;
  const bad = [];
  if (got.type !== 'tinyint') bad.push(`type ${got.type}`);
  if (got.nullable !== 'YES') bad.push('NOT NULL');
  if (got.dflt != null) bad.push(`default ${got.dflt}`);
  if (/GENERATED/i.test(got.extra || '')) bad.push(got.extra);
  if (got.comment !== COMMENTS[table]) bad.push('a comment this script did not write');
  if (bad.length) throw new Error(`${table}.sent_by exists with the wrong shape (${bad.join(', ')}) — not touched`);
  return true;
}

async function rowVersions(conn, table) {
  try {
    const [[r]] = await conn.query(
      'SELECT TOTAL_ROW_VERSIONS AS v FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), ?)', [`/${table}`]);
    return r ? Number(r.v) : null;
  } catch { return null; }   // needs PROCESS; the ALTER itself refuses past the limit
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  // users.user is what sent_by holds: its type must be the one this script copies.
  const userCol = await column(conn, 'users', 'user');
  if (!userCol) throw new Error('users.user is missing — this is not the expected database');
  if (userCol.type !== 'tinyint') throw new Error(`users.user is ${userCol.type}, not tinyint — sent_by would not hold every user id; stop and re-plan`);
  const [[auto]] = await conn.query('SELECT username FROM users WHERE user = 0 LIMIT 1');
  if (!auto || auto.username !== 'automations') throw new Error('users.user 0 is not the "automations" user — 0 would not mean automation here');

  const has = {};
  for (const t of TABLES) {
    for (const c of ANCHORS[t]) {
      if (!(await column(conn, t, c))) throw new Error(`${t}.${c} is missing — this is not the expected table`);
    }
    has[t] = await sentByState(conn, t);
    const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${t}\``);
    const v = await rowVersions(conn, t);
    log(`${t}.sent_by: ${has[t] ? 'present' : 'to add'} (${n} rows${v == null ? '' : `, ${v} instant row versions of 64`})`);
  }
  const todo = TABLES.filter((t) => !has[t]);

  if (!apply) {
    log(todo.length
      ? '\nGO — CHECK passed, nothing written. Next: node scripts/followupsF1bSentBy.js --apply'
      : '\nGO — CHECK passed, nothing left to do.');
    return { ok: true };
  }
  if (!todo.length) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  for (const t of todo) {
    const [[before]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${t}\``);
    const t0 = Date.now();
    await conn.query(addSql(t));
    log(`  ✓ added ${t}.sent_by (${Date.now() - t0} ms)`);
    // End state, read fresh: the column right, no row carries a value, no row lost.
    if (!(await sentByState(conn, t))) throw new Error(`${t}.sent_by is still missing`);
    const [[end]] = await conn.query(`SELECT COUNT(*) AS n, COUNT(sent_by) AS stated FROM \`${t}\``);
    if (Number(end.n) < Number(before.n)) throw new Error(`${t} row count fell from ${before.n} to ${end.n}`);
    if (Number(end.stated) !== 0) throw new Error(`${end.stated} ${t} row(s) carry a sent_by straight after the column was added`);
  }
  log('\nGO — rc_messages_log.sent_by and email_log.sent_by are live (every existing row NULL). Next: tell Claude; the F1b code lands after this.');
  return { ok: true };
}

module.exports = { run, addSql, COMMENTS, TABLES };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  (async () => {
    let conn;
    try {
      const testUrl = process.env.FOLLOWUPS_TEST_DB_URL;
      if (testUrl) {
        if (!/_test$/.test(new URL(testUrl).pathname)) throw new Error('FOLLOWUPS_TEST_DB_URL must name a *_test database');
        conn = mysql.createConnection({ uri: testUrl, timezone: 'Z' }).promise();
      } else {
        const proxy = await ensureSqlProxy();
        if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
        for (const k of ['host', 'user', 'password', 'database']) {
          if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
        }
        conn = mysql.createConnection({
          host: process.env.host, user: process.env.user, password: process.env.password,
          database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
        }).promise();
      }
      const r = await run(conn, { apply });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped. A ✓ above is what landed; rerun to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
      process.exit();
    }
  })();
}
