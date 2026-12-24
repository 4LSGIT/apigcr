#!/usr/bin/env node
// scripts/userRecoveryPendingCreate.js
//
/**
 * user_recovery_pending — a recovery address a person has asked for and not
 * yet confirmed (routes/auth.recovery.js). One row per person; the address
 * moves to users.recovery_email only when the code mailed to it is entered.
 * The applied SQL is recorded in
 * ref/migrations/2026-12-24_user_recovery_pending.sql.
 *
 * MUST RUN BEFORE the code lands: GET /api/auth/recovery-email reads the
 * table, so the new code without it cannot show the Password recovery
 * section of Settings (Table doesn't exist).
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/userRecoveryPendingCreate.js            # CHECK — read-only
 *   node scripts/userRecoveryPendingCreate.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply reads the live state every time:
 * the table is created when absent, and verified column by column either way.
 * A new, empty table: no existing row or table is touched, nothing to back up.
 */
'use strict';

const path = require('path');

const TABLE = 'user_recovery_pending';
const DDL = `CREATE TABLE ${TABLE} (
  user tinyint NOT NULL COMMENT 'users.user - whose request this is. One live request per person: a new one replaces it',
  address varchar(254) NOT NULL COMMENT 'The address asked for: one plain address, lower-cased, judged outside firm mail when asked for and again when confirmed',
  code_hash char(64) NOT NULL COMMENT 'SHA-256 of the mailed code (bound to the user id); the code itself is never stored',
  tries tinyint unsigned NOT NULL DEFAULT 0 COMMENT 'Codes tried against this request; at 5 it is dead (counted before the code is compared)',
  expires_at datetime NOT NULL COMMENT 'UTC. The code works until then (60 minutes from the request)',
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC. When the request was last made',
  PRIMARY KEY (user)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='A recovery address asked for and not yet confirmed (routes/auth.recovery.js). Only that route acts on it: until the code is entered, users.recovery_email is unchanged. The row is deleted when confirmed, withdrawn or replaced'`;

// name → [COLUMN_TYPE, IS_NULLABLE]
const SHAPE = {
  user: ['tinyint', 'NO'], address: ['varchar(254)', 'NO'], code_hash: ['char(64)', 'NO'],
  tries: ['tinyint unsigned', 'NO'], expires_at: ['datetime', 'NO'], created_at: ['datetime', 'NO'],
};

async function shapeNow(conn) {
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS col_key
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [TABLE]);
  return rows;
}

function assertShape(rows) {
  const names = rows.map((r) => r.name);
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(SHAPE))) throw new Error(`${TABLE} exists with other columns (${names.join(', ')})`);
  for (const r of rows) {
    const [type, nullable] = SHAPE[r.name];
    if (r.type !== type || r.nullable !== nullable) throw new Error(`${TABLE}.${r.name} has the wrong shape (${r.type}, nullable ${r.nullable})`);
  }
  if (rows.find((r) => r.name === 'user').col_key !== 'PRI') throw new Error(`${TABLE}.user is not the primary key`);
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  const [[{ anchor }]] = await conn.query(
    `SELECT COUNT(*) AS anchor FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('user', 'recovery_email') AND (COLUMN_NAME <> 'user' OR COLUMN_TYPE = 'tinyint')`);
  if (Number(anchor) !== 2) throw new Error('users.user (tinyint) and users.recovery_email are not both there — this is not the expected database');

  const live = await shapeNow(conn);
  if (live.length) {
    assertShape(live);
    log(`${TABLE}: already there, shape verified`);
    log('\nGO — nothing left to do.');
    return { ok: true };
  }
  log(`${TABLE}: to create`);
  if (!apply) {
    log('\nGO — CHECK passed, nothing written. Next: node scripts/userRecoveryPendingCreate.js --apply');
    return { ok: true };
  }
  await conn.query(DDL);
  log(`  ✓ created ${TABLE}`);
  const after = await shapeNow(conn);
  if (!after.length) throw new Error(`${TABLE} did not land`);
  assertShape(after);
  const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM ${TABLE}`);
  if (Number(n) !== 0) throw new Error(`${TABLE} was created with ${n} row(s) in it`);
  log('\nGO — table live and empty. Next: land the recovery-address confirm code.');
  return { ok: true };
}

module.exports = { run, TABLE, DDL, SHAPE };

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
