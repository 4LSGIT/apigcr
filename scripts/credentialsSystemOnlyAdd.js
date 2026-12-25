#!/usr/bin/env node
// scripts/credentialsSystemOnlyAdd.js
//
/**
 * credentials.system_only — 1 reserves a credential for the one built-in
 * integration made for it: lib/credentialInjection.loadCredential hands the
 * row only to a caller that passes { system: true }, and reads it as absent
 * to everything a person points at a credential (webhook steps, HTTP actions
 * and hook targets, the API Tester). The applied SQL is recorded in
 * ref/migrations/2026-12-25_credentials_system_only.sql.
 *
 * MUST RUN BEFORE the code lands: loadCredential, oauthService's row reader
 * (authorize, refresh, revoke, every OAuth token) and both GET routes select
 * the column, so the new code on the old table fails every credential load
 * (Unknown column) — every outbound integration.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/credentialsSystemOnlyAdd.js            # CHECK — read-only
 *   node scripts/credentialsSystemOnlyAdd.js --apply    # run it (resumable)
 *
 * Both end on ONE GO / NO-GO line. --apply reads the live state every time and
 * does only what is left.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER.
 * Every ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. credentials is read by every outbound call.
 *
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the table.
 * NOT NULL DEFAULT 0: every existing row reads 0 — nothing is reserved until
 * someone ticks the box on the Connections page — and the code that is live
 * now (INSERT … SET with named columns, SELECTs that name theirs) goes on
 * working. No existing value changes and there is nothing to back up.
 */
'use strict';

const path = require('path');

const TABLE = 'credentials';
const COLUMN = 'system_only';
const TYPE = 'tinyint(1)';
const COMMENT = '1 = reserved for the one built-in integration made for this credential (today: Migadu mail). lib/credentialInjection.loadCredential returns the row only to a caller passing { system: true }; to every other caller - webhook steps, HTTP actions, hook targets, the API Tester - it reads as absent and nothing is sent. Default-refuse: a new caller is refused without opting in. Set on the Connections page (SU). 0 = an ordinary credential';
const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;
const DDL = `ALTER TABLE ${TABLE}
  ADD COLUMN ${COLUMN} ${TYPE} NOT NULL DEFAULT 0 COMMENT ${sqlString(COMMENT)} AFTER verbose,
  ALGORITHM=INSTANT`;
const CMD = 'node scripts/credentialsSystemOnlyAdd.js';

async function columnNow(conn) {
  const [rows] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [TABLE, COLUMN]);
  return rows[0] || null;
}

function assertShape(got) {
  if (got.type !== TYPE || got.nullable !== 'NO' || String(got.dflt) !== '0' || got.comment !== COMMENT) {
    throw new Error(`${TABLE}.${COLUMN} exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, comment ${got.comment === COMMENT ? 'ok' : 'differs'})`);
  }
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  const [[{ anchor }]] = await conn.query(
    `SELECT COUNT(*) AS anchor FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN ('allowed_urls', 'oauth_status', 'verbose')`, [TABLE]);
  if (Number(anchor) !== 3) throw new Error(`${TABLE}.allowed_urls / oauth_status / verbose are not all there — this is not the expected table`);

  const live = await columnNow(conn);
  if (live) assertShape(live);
  const [[{ total }]] = await conn.query(`SELECT COUNT(*) AS total FROM ${TABLE}`);
  log(`${TABLE}: ${total} rows`);
  log(`${COLUMN}: ${live ? 'already there' : 'to add'}`);

  if (live) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }
  if (!apply) {
    log(`\nGO — CHECK passed, nothing written. Next: ${CMD} --apply`);
    return { ok: true };
  }

  await conn.query(DDL);
  log(`  ✓ added ${COLUMN}`);
  const after = await columnNow(conn);
  if (!after) throw new Error(`${COLUMN} did not land`);
  assertShape(after);
  const [[end]] = await conn.query(`SELECT COUNT(*) AS total, COALESCE(SUM(${COLUMN} <> 0), 0) AS set_rows FROM ${TABLE}`);
  if (Number(end.total) !== Number(total)) throw new Error(`row count moved from ${total} to ${end.total}`);
  if (Number(end.set_rows)) throw new Error(`${end.set_rows} credential(s) are already reserved with no code having set it`);
  log('\nGO — column live, every credential at 0 (nothing is reserved yet). Next: land the code.');
  return { ok: true };
}

module.exports = { run, TABLE, COLUMN, TYPE, COMMENT, DDL };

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
