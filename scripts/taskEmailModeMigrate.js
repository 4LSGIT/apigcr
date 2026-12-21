#!/usr/bin/env node
// scripts/taskEmailModeMigrate.js
//
/**
 * Task email mode — users.task_email_mode, a person's choice to get the tasks
 * AUTOMATIONS give them in the daily task summary only (lib/taskEmailMode.js).
 * NULL for every existing user: every email, exactly as today.
 *
 * RUNS BEFORE the task-email-mode code lands (SQL → backend → frontend): that
 * code reads the column in every task assignment email and every due / start
 * reminder (`SELECT … task_email_mode FROM users`), so before the column
 * exists each of those sends would fail on an unknown column.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/taskEmailModeMigrate.js            # CHECK — read-only
 *   node scripts/taskEmailModeMigrate.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state and does only what is left (one step). No backup: it adds one NULL
 * column and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER
 * (an ALTER queued behind a long transaction stalls every query on `users`,
 * which every login reads; the global default is a year). ALGORITHM=INSTANT
 * makes a refused plan fail instead of rebuilding the table. Real-engine twin:
 * tests/taskEmailMode.mysql.test.js. Not in the report manifest
 * (lib/reportSchema/manifest.js lists users' columns one by one): no regrant.
 */
'use strict';

const path = require('path');

const ADD_COLUMN = "ADD COLUMN `task_email_mode` varchar(10) DEFAULT NULL COMMENT 'lib/taskEmailMode: NULL or ''all'' = every task email and text; ''digest'' = for tasks from Automations (task_from 0) no assignment email/text and no due-day or start-day reminder, only the daily task summary (task_remind_freq days). Tasks a person gives always notify; a transfer email always goes. App-validated; read at send time'";

async function column(conn, table, name) {
  const [[row]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, name]);
  return row || null;
}

/** → true when users.task_email_mode is there and right, false when absent; throws on a wrong shape. */
async function columnState(conn) {
  const got = await column(conn, 'users', 'task_email_mode');
  if (!got) return false;
  if (got.type !== 'varchar(10)' || got.nullable !== 'YES' || got.dflt != null || /GENERATED/i.test(got.extra || '')) {
    throw new Error(`users.task_email_mode exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
  }
  if (!String(got.comment || '').startsWith('lib/taskEmailMode:')) {
    throw new Error('users.task_email_mode exists without its COMMENT — add it by hand (ALTER … MODIFY with the COMMENT in ADD_COLUMN), then rerun');
  }
  return true;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  for (const c of ['user', 'email', 'allow_sms', 'task_remind_freq']) {
    if (!(await column(conn, 'users', c))) throw new Error(`users.${c} is missing — this is not the expected database`);
  }
  const has = await columnState(conn);
  const [[{ users }]] = await conn.query('SELECT COUNT(*) AS users FROM users');
  log(`users.task_email_mode: ${has ? 'present' : 'to add'} (${users} users)`);

  if (!apply) {
    log(has
      ? '\nGO — CHECK passed, nothing left to do.'
      : '\nGO — CHECK passed, nothing written. Next: node scripts/taskEmailModeMigrate.js --apply');
    return { ok: true };
  }
  if (has) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  await conn.query(`ALTER TABLE \`users\` ${ADD_COLUMN}, ALGORITHM=INSTANT`);
  log('  ✓ added users.task_email_mode');

  // End state, read fresh.
  if (!(await columnState(conn))) throw new Error('users.task_email_mode is still missing');
  const [[end]] = await conn.query(
    'SELECT COUNT(*) AS users, SUM(task_email_mode IS NOT NULL) AS set_rows FROM users');
  if (Number(end.users) !== Number(users)) throw new Error(`users row count went from ${users} to ${end.users}`);
  if (Number(end.set_rows || 0) !== 0) throw new Error(`${end.set_rows} user(s) carry a task_email_mode straight after the column was added`);
  log(`\nGO — users.task_email_mode is live, NULL for all ${end.users} users. Next: tell Claude; the task-email-mode code lands after this.`);
  return { ok: true };
}

module.exports = { run, ADD_COLUMN };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  (async () => {
    let conn;
    try {
      const testUrl = process.env.TASK_EMAIL_MODE_TEST_DB_URL;
      if (testUrl) {
        if (!/_test$/.test(new URL(testUrl).pathname)) throw new Error('TASK_EMAIL_MODE_TEST_DB_URL must name a *_test database');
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
