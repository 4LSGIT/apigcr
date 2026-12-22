#!/usr/bin/env node
// scripts/staffNameMigrate.js
//
/**
 * Staff titles and names — users.user_title, user_pname, user_name_style
 * (lib/staffName.js). NULL for every existing user: greeted by first name,
 * exactly as today.
 *
 * RUNS BEFORE the staff-name code lands (SQL → backend → frontend): that code
 * selects the columns wherever a {{staff.X}} is filled in (client messages
 * included), in the daily digests, in lookup_user and on the Users page, so
 * before they exist each of those would fail on an unknown column.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/staffNameMigrate.js            # CHECK — read-only
 *   node scripts/staffNameMigrate.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state and adds only the columns that are missing. No backup: it adds NULL
 * columns and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER
 * (an ALTER queued behind a long transaction stalls every query on `users`,
 * which every login reads; the global default is a year). ALGORITHM=INSTANT
 * makes a refused plan fail instead of rebuilding the table. Not in the report
 * manifest (lib/reportSchema/manifest.js lists users' columns one by one): no
 * regrant.
 */
'use strict';

const path = require('path');

const COLUMNS = Object.freeze({
  user_title: { type: 'varchar(20)', comment: "lib/staffName: Mr., Mrs., Ms., Rabbi… as typed, with its period. NULL = none set" },
  user_pname: { type: 'varchar(50)', comment: "lib/staffName: preferred name, used when user_name_style is ''preferred''. NULL = none; read through lib/staffName, which falls back to the first name" },
  user_name_style: { type: 'varchar(10)', comment: "lib/staffName: how the system greets this person. NULL or ''first'' = first name; ''preferred'' = user_pname; ''formal'' = title + last name. App-validated" },
});

const addSql = (name) => `ADD COLUMN \`${name}\` ${COLUMNS[name].type} DEFAULT NULL COMMENT '${COLUMNS[name].comment}'`;

async function column(conn, table, name) {
  const [[row]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, name]);
  return row || null;
}

/** → the names still to add; throws when one is there with the wrong shape. */
async function missing(conn) {
  const out = [];
  for (const [name, want] of Object.entries(COLUMNS)) {
    const got = await column(conn, 'users', name);
    if (!got) { out.push(name); continue; }
    if (got.type !== want.type || got.nullable !== 'YES' || got.dflt != null || /GENERATED/i.test(got.extra || '')) {
      throw new Error(`users.${name} exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
    }
    if (!String(got.comment || '').startsWith('lib/staffName:')) {
      throw new Error(`users.${name} exists without its COMMENT — add it by hand (ALTER … MODIFY with the COMMENT in COLUMNS), then rerun`);
    }
  }
  return out;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  for (const c of ['user', 'user_fname', 'user_lname', 'user_name']) {
    if (!(await column(conn, 'users', c))) throw new Error(`users.${c} is missing — this is not the expected database`);
  }
  const todo = await missing(conn);
  const [[{ users }]] = await conn.query('SELECT COUNT(*) AS users FROM users');
  for (const name of Object.keys(COLUMNS)) log(`users.${name}: ${todo.includes(name) ? 'to add' : 'present'}`);
  log(`(${users} users)`);

  if (!apply) {
    log(todo.length
      ? '\nGO — CHECK passed, nothing written. Next: node scripts/staffNameMigrate.js --apply'
      : '\nGO — CHECK passed, nothing left to do.');
    return { ok: true };
  }
  if (!todo.length) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  // One statement: the missing columns arrive together or not at all.
  await conn.query(`ALTER TABLE \`users\` ${todo.map(addSql).join(', ')}, ALGORITHM=INSTANT`);
  log(`  ✓ added ${todo.map((n) => `users.${n}`).join(', ')}`);

  // End state, read fresh.
  const left = await missing(conn);
  if (left.length) throw new Error(`still missing: ${left.join(', ')}`);
  const [[end]] = await conn.query(
    `SELECT COUNT(*) AS users, SUM(${todo.map((n) => `${n} IS NOT NULL`).join(' OR ')}) AS set_rows FROM users`);
  if (Number(end.users) !== Number(users)) throw new Error(`users row count went from ${users} to ${end.users}`);
  if (Number(end.set_rows || 0) !== 0) throw new Error(`${end.set_rows} user(s) carry a value straight after the columns were added`);
  log(`\nGO — the columns are live, NULL for all ${end.users} users. The staff-name code can land now.`);
  return { ok: true };
}

module.exports = { run, COLUMNS, addSql };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  (async () => {
    let conn;
    try {
      const testUrl = process.env.STAFF_NAME_TEST_DB_URL;
      if (testUrl) {
        if (!/_test$/.test(new URL(testUrl).pathname)) throw new Error('STAFF_NAME_TEST_DB_URL must name a *_test database');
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
