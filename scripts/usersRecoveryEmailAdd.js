#!/usr/bin/env node
// scripts/usersRecoveryEmailAdd.js
//
/**
 * users.recovery_email — where a staff member's forgotten-password link is
 * mailed when it is set (lib/resetAddress.js; routes/auth.password.js). NULL =
 * the link goes to users.email, as before. The applied SQL is recorded in
 * ref/migrations/2026-12-23_users_recovery_email.sql.
 *
 * MUST RUN BEFORE the code lands: /auth/forgot-password and the AI-app consent
 * routes SELECT the column, so the new code on the old table sends no reset
 * mail at all (Unknown column).
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/usersRecoveryEmailAdd.js            # CHECK — read-only
 *   node scripts/usersRecoveryEmailAdd.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply reads the live state every time and
 * does only what is left: add the column, or — where it was added with its
 * first comment — rewrite the comment (nothing else changes).
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER.
 * Every ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. users is read by every sign-in.
 *
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the table.
 * The column is nullable with no default and nothing is backfilled, so no
 * existing value changes and there is nothing to back up.
 *
 * NOTE: scripts/usersCredentialColumnsDrop.js takes password_hash and
 * reset_token out of `users`. From then on this script stops at "not the
 * expected table": it is kept as the record of its run.
 */
'use strict';

const path = require('path');

const COLUMN = 'recovery_email';
const TYPE = 'varchar(254)';
// The comment the column was first created with (2026-12-23). It claimed more than the code does —
// an old recovery address IS told when it is changed or removed, and the inside test runs only at
// write time — so --apply rewrites it (a comment-only change) wherever it is still found.
const FIRST_COMMENT = 'Where this person\'s forgotten-password link is mailed when set (lib/resetAddress.js); NULL = it goes to email. One plain address, lower-cased, never one YisraCase itself reads (a firm domain or a mailbox domain) - app-validated. Written only by POST /api/auth/recovery-email, with the person\'s own password. Not a contact address: nothing else is ever sent here';
const COMMENT = 'Where this person\'s forgotten-password link is mailed when set (lib/resetAddress.js); NULL = it goes to email. One plain address, lower-cased. Refused at write time when YisraCase itself reads it (a firm domain or a mailbox domain) - app-validated, not re-checked later. Written only by POST /api/auth/recovery-email, with the person\'s own password. Not a contact address: besides the reset link, only the notice that it was changed or removed is sent here';
const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const DDL = `ALTER TABLE users
  ADD COLUMN ${COLUMN} ${TYPE} NULL DEFAULT NULL COMMENT ${sqlString(COMMENT)} AFTER email,
  ALGORITHM=INSTANT`;
// Comment-only: the definition is restated exactly, so nothing but the comment changes.
const RECOMMENT = `ALTER TABLE users
  MODIFY COLUMN ${COLUMN} ${TYPE} NULL DEFAULT NULL COMMENT ${sqlString(COMMENT)},
  ALGORITHM=INSTANT`;

async function columnNow(conn) {
  const [rows] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = ?`,
    [COLUMN]);
  return rows[0] || null;
}

function assertShape(got, comments = [COMMENT]) {
  if (got.type !== TYPE || got.nullable !== 'YES' || got.dflt !== null || !comments.includes(got.comment)) {
    throw new Error(`users.${COLUMN} exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, comment ${got.comment === COMMENT ? 'ok' : 'differs'})`);
  }
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  const [[{ anchor }]] = await conn.query(
    `SELECT COUNT(*) AS anchor FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('email', 'reset_token', 'password_hash')`);
  if (Number(anchor) !== 3) throw new Error('users.email / reset_token / password_hash are not all there — this is not the expected table');

  const live = await columnNow(conn);
  if (live) assertShape(live, [COMMENT, FIRST_COMMENT]);
  const stale = !!live && live.comment === FIRST_COMMENT;
  const [[{ total }]] = await conn.query('SELECT COUNT(*) AS total FROM users');
  log(`users: ${total} rows`);
  log(`${COLUMN}: ${live ? (stale ? 'there, with its first comment — the comment is to be rewritten' : 'already there') : 'to add'}`);

  if (live && !stale) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }
  if (!apply) {
    log('\nGO — CHECK passed, nothing written. Next: node scripts/usersRecoveryEmailAdd.js --apply');
    return { ok: true };
  }
  if (stale) {
    const [[before]] = await conn.query(`SELECT COUNT(*) AS total, COALESCE(SUM(${COLUMN} IS NOT NULL), 0) AS set_rows FROM users`);
    await conn.query(RECOMMENT);
    log(`  ✓ rewrote the comment on ${COLUMN}`);
    const now = await columnNow(conn);
    if (!now) throw new Error(`${COLUMN} is gone after a comment-only change`);
    assertShape(now);
    const [[end]] = await conn.query(`SELECT COUNT(*) AS total, COALESCE(SUM(${COLUMN} IS NOT NULL), 0) AS set_rows FROM users`);
    if (Number(end.total) !== Number(before.total) || Number(end.set_rows) !== Number(before.set_rows)) {
      throw new Error(`rows moved under a comment-only change (${before.total}/${before.set_rows} → ${end.total}/${end.set_rows})`);
    }
    log('\nGO — the comment is current; no value changed.');
    return { ok: true };
  }

  await conn.query(DDL);
  log(`  ✓ added ${COLUMN}`);

  // End state, read fresh.
  const after = await columnNow(conn);
  if (!after) throw new Error(`${COLUMN} did not land`);
  assertShape(after);
  const [[end]] = await conn.query(
    `SELECT COUNT(*) AS total, COALESCE(SUM(${COLUMN} IS NOT NULL), 0) AS set_rows FROM users`);
  if (Number(end.total) !== Number(total)) throw new Error(`row count moved from ${total} to ${end.total}`);
  if (Number(end.set_rows)) throw new Error(`${end.set_rows} user(s) already carry a recovery address with no code writing it`);
  log('\nGO — column live, every user NULL (reset mail goes to the staff address, as before). Next: land the recovery-address code.');
  return { ok: true };
}

module.exports = { run, COLUMN, TYPE, COMMENT, FIRST_COMMENT, DDL, RECOMMENT };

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
