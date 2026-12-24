#!/usr/bin/env node
// scripts/userSecretsCreate.js
//
/**
 * user_secrets — a staff member's password hash and emailed reset link, kept
 * apart from the staff directory (`users`). One row per users.user.
 * The app writes both tables (lib/userSecrets.js); reads still use `users`,
 * which is the authority. The applied SQL is recorded in
 * ref/migrations/2026-12-24_user_secrets_create.sql.
 *
 * RUN IT TWICE:
 *   1. BEFORE the code lands — the code writes user_secrets on every password
 *      change, reset request and new user, so without the table those fail.
 *   2. AGAIN AFTER the deploy is live — until then the running code writes
 *      `users` only, and whatever it wrote since run 1 is picked up here.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/userSecretsCreate.js            # CHECK — read-only
 *   node scripts/userSecretsCreate.js --apply    # run it
 *
 * Both end on ONE verdict line: GO, NO-GO, or — a CHECK that finds the two
 * tables apart — DRIFT with the number of rows and "run --apply" (expected
 * before the second run; exit code 1). A GO over an existing table means zero
 * drift: after the deploy, that is what slice B waits for.
 *
 * --apply reads the live state every time: the table is created when absent
 * and its shape verified either way; every row that is missing or differs is
 * copied again from `users`; a row whose users row is gone (none expected) is
 * removed; then the two tables are compared. It changes nothing in `users`.
 *
 * LOCK ORDER is the app's: users first, then user_secrets (the copy reads
 * users under a share lock and then writes). The removal of stray rows takes
 * them the other way round and could deadlock with a person changing a
 * password, so it is issued only when a count has found one.
 *
 * RETIRED BY SLICE B: it copies users → user_secrets, which is right only
 * while `users` is the authority. The slice that makes user_secrets the
 * authority removes this script or reverses it — run after that, it would put
 * old values over new ones. (With the three columns gone it refuses.)
 *
 * It prints counts only — never a hash, a token or a name.
 */
'use strict';

const path = require('path');

const TABLE = 'user_secrets';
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
  copy: `INSERT INTO ${TABLE} (user, ${COLUMNS.join(', ')})
SELECT u.user, ${COLUMNS.map((c) => `u.${c}`).join(', ')} FROM users u
ON DUPLICATE KEY UPDATE ${COLUMNS.map((c) => `${c} = u.${c}`).join(', ')}`,
  removeOrphans: `DELETE s FROM ${TABLE} s LEFT JOIN users u ON u.user = s.user WHERE u.user IS NULL`,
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

/** users must hold the four columns in the very types the copy has. */
async function assertSource(conn) {
  const rows = await columnsOf(conn, 'users', Object.keys(SHAPE));
  for (const [name, [type, nullable, coll]] of Object.entries(SHAPE)) {
    const r = rows.find((x) => x.name === name);
    if (!r) throw new Error(`users.${name} is not there — this is not the expected database, or the credentials have already left users (then this script's work is over)`);
    if (r.type !== type || r.nullable !== nullable || r.coll !== coll) throw new Error(`users.${name} has another type (${r.type}, nullable ${r.nullable}, ${r.coll}) than ${TABLE}.${name}`);
  }
}

async function compare(conn) {
  const [[c]] = await conn.query(SQL.compare);
  const [[o]] = await conn.query(SQL.orphans);
  return { people: Number(c.people), missing: Number(c.missing), differing: Number(c.differing), orphans: Number(o.n) };
}
/** Rows that keep the two tables from being equal. */
const drift = (c) => c.missing + c.differing + c.orphans;
const say = (c) => `${c.people} user(s): ${c.missing} with no ${TABLE} row, ${c.differing} that differ; ${c.orphans} row(s) with no user`;

const NEXT = 'Next: land and deploy the code that writes both tables, then run --apply once more. If that deploy is already live, the data step is done.';

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  await conn.query('SET SESSION innodb_lock_wait_timeout = 10');

  await assertSource(conn);

  const live = await columnsOf(conn, TABLE);
  if (live.length) {
    assertShape(live);
    log(`${TABLE}: already there, shape verified`);
    const now = await compare(conn);
    log(say(now));
    if (!drift(now)) {
      log(`\nGO — the two tables agree (0 rows apart), nothing to do. ${NEXT}`);
      return { ok: true, drift: 0 };
    }
    if (!apply) {
      log(`\nDRIFT — ${drift(now)} row(s) apart, nothing written. Expected before the run that follows the deploy. Next: node scripts/userSecretsCreate.js --apply`);
      return { ok: false, drift: drift(now) };
    }
  } else {
    const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM users');
    log(`${TABLE}: to create, and fill from ${n} user(s)`);
  }
  if (!apply) {
    log('\nGO — CHECK passed, nothing written. Next: node scripts/userSecretsCreate.js --apply');
    return { ok: true };
  }

  if (!live.length) {
    await conn.query(DDL);
    log(`  ✓ created ${TABLE}`);
    const after = await columnsOf(conn, TABLE);
    if (!after.length) throw new Error(`${TABLE} did not land`);
    assertShape(after);
  }
  await conn.query(SQL.copy);
  log('  ✓ copied from users');
  const [[stray]] = await conn.query(SQL.orphans);
  if (Number(stray.n) > 0) {                       // see LOCK ORDER above
    const [gone] = await conn.query(SQL.removeOrphans);
    log(`  ✓ removed ${gone.affectedRows} row(s) whose user is gone`);
  }

  const end = await compare(conn);
  log(say(end));
  if (drift(end)) throw new Error(`${drift(end)} row(s) still apart after the copy (a password may have changed during it): run --apply again`);
  log(`\nGO — the two tables agree (0 rows apart). ${NEXT}`);
  return { ok: true, drift: 0 };
}

module.exports = { run, compare, TABLE, DDL, SHAPE, SQL };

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
