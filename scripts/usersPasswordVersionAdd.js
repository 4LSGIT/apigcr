#!/usr/bin/env node
// scripts/usersPasswordVersionAdd.js
//
/**
 * users.password_version — which password a person has: 0 until it first
 * changes, +1 in the statement that writes each new password_hash
 * (services/mcpOauthTokens.replacePassword). Sign-in and the superuser step-up
 * read it WITH the hash and put it in their token; the AI-app consent
 * (approveRequest) requires the token's to be the row's, so a session opened
 * under an old password cannot make a new connection
 * (ref/MCP_OAUTH_DESIGN.md §12 P1a-4c). The applied SQL is recorded in
 * ref/migrations/2026-12-24_users_password_version.sql.
 *
 * MUST RUN BEFORE the code lands: SIGN-IN selects the column, so the new code
 * on the old table lets nobody in (Unknown column), and no password can be
 * changed.
 *
 * Also rewrites the COMMENT on the table app_settings_versions, which named
 * its writers and did not know the AI connections page (P1a-4b) is one.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/usersPasswordVersionAdd.js            # CHECK — read-only
 *   node scripts/usersPasswordVersionAdd.js --apply    # run it (resumable)
 *
 * Both end on ONE GO / NO-GO line. --apply reads the live state every time and
 * does only what is left.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER.
 * Every ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. users is read by every sign-in.
 *
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the table.
 * NOT NULL DEFAULT 0: every existing row reads 0 and the code that is live
 * now (its INSERTs name their columns) goes on working; no existing value
 * changes and there is nothing to back up.
 *
 * NOTE: scripts/usersCredentialColumnsDrop.js takes password_hash and
 * reset_token out of `users`. From then on this script stops at "not the
 * expected table": it is kept as the record of its run.
 */
'use strict';

const path = require('path');

const COLUMN = 'password_version';
const TYPE = 'int unsigned';
const COMMENT = 'Which password this person has: 0 until it first changes after the column was added (2026-12-24), +1 in the SAME statement that writes a new password_hash - services/mcpOauthTokens.replacePassword, the only writer of a new hash on an existing user (a change, an emailed reset, an admin set) - and when disabling an account clears the hash. Sign-in and the superuser step-up read it with the hash and carry it in their token (pwv); the AI-app consent approves only when the token\'s equals this, read under a share lock. A counter, not a time: a sign-in racing a change is signed after it. Never shown to staff (USER_STRIP)';
const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const DDL = `ALTER TABLE users
  ADD COLUMN ${COLUMN} ${TYPE} NOT NULL DEFAULT 0 COMMENT ${sqlString(COMMENT)} AFTER password_hash,
  ALGORITHM=INSTANT`;

const VERSIONS = 'app_settings_versions';
const VERSIONS_OLD = 'Change history of app_settings values: one row per value change made through routes/api.appSettings.js (PUT, POST create, restore) or services/closedDaysService.js save (Availability Manager), written in the same transaction as the change; none when a save left the value unchanged. Never holds a secret: those routes never write one. Writes made elsewhere (automation set_setting / update_db, runtime state, key rotation, the SU db console) are not recorded.';
const VERSIONS_NEW = 'Change history of app_settings values: one row per value change made through routes/api.appSettings.js (PUT, POST create, restore), services/closedDaysService.js save (Availability Manager) or services/mcpOauthService.js writeSetting (the AI connections page), written in the same transaction as the change; none when a save left the value unchanged. Never holds a secret: those writers never write one. Writes made elsewhere (automation set_setting / update_db, runtime state, key rotation, the SU db console) are not recorded.';
const VERSIONS_DDL = `ALTER TABLE ${VERSIONS} COMMENT = ${sqlString(VERSIONS_NEW)}`;
const CMD = 'node scripts/usersPasswordVersionAdd.js';

async function columnNow(conn) {
  const [rows] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = ?`,
    [COLUMN]);
  return rows[0] || null;
}

function assertShape(got) {
  if (got.type !== TYPE || got.nullable !== 'NO' || String(got.dflt) !== '0' || got.comment !== COMMENT) {
    throw new Error(`users.${COLUMN} exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, comment ${got.comment === COMMENT ? 'ok' : 'differs'})`);
  }
}

async function versionsComment(conn) {
  const [rows] = await conn.query(
    `SELECT TABLE_COMMENT AS comment FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [VERSIONS]);
  return rows.length ? rows[0].comment : null;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  const [[{ anchor }]] = await conn.query(
    `SELECT COUNT(*) AS anchor FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('email', 'reset_token', 'password_hash')`);
  if (Number(anchor) !== 3) throw new Error('users.email / reset_token / password_hash are not all there — this is not the expected table');

  const live = await columnNow(conn);
  if (live) assertShape(live);
  const tableComment = await versionsComment(conn);
  if (tableComment === null) throw new Error(`${VERSIONS} is not there — this is not the expected database`);
  if (tableComment !== VERSIONS_OLD && tableComment !== VERSIONS_NEW) {
    throw new Error(`the comment on ${VERSIONS} is neither the one this script replaces nor the one it writes — someone changed it; read it and update VERSIONS_OLD`);
  }
  const [[{ total }]] = await conn.query('SELECT COUNT(*) AS total FROM users');
  log(`users: ${total} rows`);
  log(`${COLUMN}: ${live ? 'already there' : 'to add'}`);
  log(`${VERSIONS} comment: ${tableComment === VERSIONS_NEW ? 'already current' : 'to rewrite'}`);

  if (live && tableComment === VERSIONS_NEW) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }
  if (!apply) {
    log(`\nGO — CHECK passed, nothing written. Next: ${CMD} --apply`);
    return { ok: true };
  }

  if (!live) {
    await conn.query(DDL);
    log(`  ✓ added ${COLUMN}`);
    const after = await columnNow(conn);
    if (!after) throw new Error(`${COLUMN} did not land`);
    assertShape(after);
    const [[end]] = await conn.query(`SELECT COUNT(*) AS total, COALESCE(SUM(${COLUMN} <> 0), 0) AS set_rows FROM users`);
    if (Number(end.total) !== Number(total)) throw new Error(`row count moved from ${total} to ${end.total}`);
    if (Number(end.set_rows)) throw new Error(`${end.set_rows} user(s) already carry a version with no code writing it`);
  }
  if (tableComment !== VERSIONS_NEW) {
    const [[before]] = await conn.query(`SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS top FROM ${VERSIONS}`);
    await conn.query(VERSIONS_DDL);
    log(`  ✓ rewrote the comment on ${VERSIONS}`);
    if ((await versionsComment(conn)) !== VERSIONS_NEW) throw new Error(`the comment on ${VERSIONS} did not land`);
    const [[end]] = await conn.query(`SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS top FROM ${VERSIONS}`);
    if (Number(end.n) < Number(before.n) || Number(end.top) < Number(before.top)) throw new Error(`rows of ${VERSIONS} went missing under a comment-only change`);
  }
  log('\nGO — column live, every user at 0 (nobody is refused until a password next changes); the table comment is current. Next: land the code.');
  return { ok: true };
}

module.exports = { run, COLUMN, TYPE, COMMENT, DDL, VERSIONS_OLD, VERSIONS_NEW, VERSIONS_DDL };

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
      console.log(`\n${err.message}\n\nNO-GO — stopped. A ✓ above is what landed; rerun to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
      process.exit();
    }
  })();
}
