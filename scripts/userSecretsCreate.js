#!/usr/bin/env node
// scripts/userSecretsCreate.js
//
/**
 * user_secrets — a staff member's password hash and emailed reset link, kept
 * apart from the staff directory (`users`). One row per users.user.
 *
 * WHAT IT DID (2026-12-24): created the table and filled it from `users`, run
 * with --apply before the code that writes both tables was deployed, and once
 * more after it was live. The SQL it ran is recorded in
 * ref/migrations/2026-12-24_user_secrets_create.sql.
 *
 * WHAT IT DOES NOW: a read-only CHECK of the one thing that must hold before
 * the three old columns are dropped from `users` (ref/plans.md): every users
 * row has a user_secrets row. The app reads and writes user_secrets alone
 * (lib/userSecrets.js), so the values in the old columns fall behind with each
 * new password: how many rows differ is printed as information and decides
 * nothing. Copying users → user_secrets again would put old values over new
 * ones, so --apply REFUSES before it connects.
 *
 *   node scripts/userSecretsCreate.js
 *
 * It ends on ONE verdict line: GO, or NO-GO with the number of people who have
 * no row (exit code 1). It writes nothing, and prints counts only — never a
 * hash, a token or a name.
 */
'use strict';

const path = require('path');

const TABLE = 'user_secrets';
// As applied; tests build the table from it.
const DDL = `CREATE TABLE ${TABLE} (
  user tinyint NOT NULL COMMENT 'users.user - whose credentials these are',
  password_hash varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'bcrypt hash of the password; NULL = none set, cannot sign in. Compared by bcrypt, never by SQL (the collation ignores case)',
  reset_token varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT 'password-reset bearer; 22-char base62 via lib/token, legacy 64-hex; _bin: case-sensitive. NULL = no link outstanding',
  reset_expires datetime DEFAULT NULL COMMENT 'UTC. The reset link works until then',
  PRIMARY KEY (user),
  KEY idx_reset_token (reset_token)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Staff credentials, kept apart from the staff directory (users). One row per users.user, written only through lib/userSecrets.js. No read-only or report account is to be granted it; the read-only endpoint refuses its name (lib/sqlGuard.js SECRET_TABLES)'`;

const COLUMNS = ['password_hash', 'reset_token', 'reset_expires'];

// name → [COLUMN_TYPE, IS_NULLABLE, COLLATION_NAME, COLUMN_KEY]
const SHAPE = {
  user: ['tinyint', 'NO', null, 'PRI'],
  password_hash: ['varchar(255)', 'YES', 'utf8mb4_general_ci', ''],
  reset_token: ['varchar(64)', 'YES', 'utf8mb4_bin', 'MUL'],
  reset_expires: ['datetime', 'YES', null, ''],
};

// Byte for byte: password_hash is general_ci, where two hashes that differ
// only in letter case are "equal".
const DIFFERS = COLUMNS.map((c) => `NOT (CAST(u.${c} AS BINARY) <=> CAST(s.${c} AS BINARY))`).join(' OR ');

const SQL = {
  // one query, so the counts are one moment's: people, rows not there yet, rows that differ
  compare: `SELECT COUNT(*) AS people, COALESCE(SUM(s.user IS NULL), 0) AS missing,
       COALESCE(SUM(s.user IS NOT NULL AND (${DIFFERS})), 0) AS differing
  FROM users u LEFT JOIN ${TABLE} s ON s.user = u.user`,
  orphans: `SELECT COUNT(*) AS n FROM ${TABLE} s LEFT JOIN users u ON u.user = s.user WHERE u.user IS NULL`,
};

async function columnsOf(conn, table, names) {
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLLATION_NAME AS coll, COLUMN_KEY AS col_key
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?${names ? ' AND COLUMN_NAME IN (?)' : ''}
      ORDER BY ORDINAL_POSITION`, names ? [table, names] : [table]);
  return rows;
}

function assertShape(rows) {
  const names = rows.map((r) => r.name);
  if (JSON.stringify(names) !== JSON.stringify(Object.keys(SHAPE))) throw new Error(`${TABLE} exists with other columns (${names.join(', ')})`);
  for (const r of rows) {
    const is = [r.type, r.nullable, r.coll, r.col_key];
    if (JSON.stringify(is) !== JSON.stringify(SHAPE[r.name])) throw new Error(`${TABLE}.${r.name} has the wrong shape (${is.join(', ')})`);
  }
}

/** users must hold the four columns in the very types user_secrets has. */
async function assertSource(conn) {
  const rows = await columnsOf(conn, 'users', Object.keys(SHAPE));
  for (const [name, [type, nullable, coll]] of Object.entries(SHAPE)) {
    const r = rows.find((x) => x.name === name);
    if (!r) throw new Error(`users.${name} is not there — this is not the expected database, or the credentials have already left users (then there is nothing left to compare)`);
    if (r.type !== type || r.nullable !== nullable || r.coll !== coll) throw new Error(`users.${name} has another type (${r.type}, nullable ${r.nullable}, ${r.coll}) than ${TABLE}.${name}`);
  }
}

async function compare(conn) {
  const [[c]] = await conn.query(SQL.compare);
  const [[o]] = await conn.query(SQL.orphans);
  return { people: Number(c.people), missing: Number(c.missing), differing: Number(c.differing), orphans: Number(o.n) };
}
const say = (c) => `${c.people} user(s): ${c.missing} with no ${TABLE} row, ${c.differing} that differ; ${c.orphans} row(s) with no user`;

const REFUSED = `NO-GO — --apply is retired, nothing written: the app reads ${TABLE}, and copying users over it would bring old passwords back. Run it without --apply to compare the two tables.`;

async function run(conn, { apply = false, log = console.log } = {}) {
  if (apply) {
    log(REFUSED);
    return { ok: false };
  }
  await conn.query('SET SESSION lock_wait_timeout = 5');
  await assertSource(conn);
  const live = await columnsOf(conn, TABLE);
  if (!live.length) throw new Error(`${TABLE} is not there — this is not the expected database`);
  assertShape(live);
  const now = await compare(conn);
  log(say(now));
  if (now.differing) log('(the old columns of users are no longer written: rows that differ are expected)');
  log(now.missing ? `\nNO-GO — ${now.missing} user(s) with no ${TABLE} row, nothing written. They cannot sign in; a password set for them in Admin → Users makes the row.`
    : `\nGO — every user has a ${TABLE} row.`);
  return { ok: !now.missing, missing: now.missing };
}

module.exports = { run, compare, TABLE, DDL, SHAPE, SQL };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  if (process.argv.includes('--apply')) {          // before anything connects
    console.log(REFUSED);
    process.exit(1);
  }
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
      const r = await run(conn);
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped, nothing written.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
      process.exit();
    }
  })();
}
