#!/usr/bin/env node
// scripts/brandsBr6aStaffColumns.js
//
/**
 * Brands BR6a — the columns behind {{staff.*}} (ref/BRANDS_DESIGN.md "The
 * person a message is from"), and one stale column comment:
 *
 *   1. cases.staff_user   — the staff member who carries the case.
 *   2. brands.staff_user  — the brand's default person.
 *   3. brands.public_url  — COMMENT only: since BR4a a blank value falls back to
 *      the brand's primary public host before the firm's address.
 *
 * RUNS BEFORE the BR6 code lands (SQL → backend → frontend): that code reads
 * and writes both columns. Nothing names them before then, and every existing
 * row gets NULL — nobody set, exactly as today.
 *
 * ONE THING cases.staff_user CHANGES AT ONCE: caseService accepts any real
 * column of `cases` on a create or an update (fieldDefService.writableColumns
 * reads information_schema), so from the moment this runs an API caller can
 * write cases.staff_user, unchecked, until the BR6 code — which validates it —
 * is live. Nothing reads the column in that window, and no screen offers it.
 * `brands` has no such window: brandService writes a fixed column list.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr6aStaffColumns.js            # CHECK — read-only
 *   node scripts/brandsBr6aStaffColumns.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and does only what is left. No backup step: it adds two
 * NULL columns, rewrites one comment and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach each
 * ALTER. An ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. `cases` is read on nearly every page.
 *
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding a table
 * (`cases` carries the custom-field VIRTUAL columns and two triggers; the
 * real-engine twin tests/brandsBr6a.mysql.test.js runs these ALTERs on both
 * tables as ref/database.sql has them).
 *
 * tinyint, like users.user and every other column that holds one. No FK, by
 * the schema's convention: a user is deactivated, never deleted.
 */
'use strict';

const path = require('path');

const ADD_CASE_STAFF = "ADD COLUMN `staff_user` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention): the staff member who carries this case; NULL = nobody set. Set by staff on the case, never derived. Read as {{staff.*}} by a message about the case that has no appointment of its own (an appointment''s person is appts.appt_with)' AFTER `brand_id`";
const ADD_BRAND_STAFF = "ADD COLUMN `staff_user` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention): the brand''s default person; NULL = inherit the firm setting firm_default_staff. Read as {{staff.*}} by a branded message whose appointment or case names nobody' AFTER `email_from`";
const PUBLIC_URL_COMMENT = "https base URL the brand's client links are minted on, no trailing slash; NULL = the brand's primary public host (hosts.brand_id) when it has one, else the firm's public URL";
const PUBLIC_URL_SHAPE = { type: 'varchar(255)', nullable: 'YES', dflt: null, collation: 'utf8mb4_general_ci' };

async function tableExists(conn, name) {
  const [[r]] = await conn.query(
    'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [name]);
  return Number(r.n) === 1;
}

async function column(conn, table, name) {
  const [[row]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra,
            COLLATION_NAME AS collation, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, name]);
  return row || null;
}

/** → true when <table>.staff_user is there and right, false when absent; throws on a wrong shape. */
async function staffState(conn, table) {
  const got = await column(conn, table, 'staff_user');
  if (!got) return false;
  if (got.type !== 'tinyint' || got.nullable !== 'YES' || got.dflt != null || /GENERATED/i.test(got.extra || '')) {
    throw new Error(`${table}.staff_user exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
  }
  return true;
}

/** brands.public_url: throws unless its shape is the one the MODIFY restates; → true when the comment is already right. */
async function publicUrlState(conn) {
  const got = await column(conn, 'brands', 'public_url');
  if (!got) throw new Error('brands.public_url is missing — this is not the expected table');
  for (const k of Object.keys(PUBLIC_URL_SHAPE)) {
    if (got[k] !== PUBLIC_URL_SHAPE[k]) throw new Error(`brands.public_url ${k} is ${got[k]}, expected ${PUBLIC_URL_SHAPE[k]} — the comment rewrite restates the column and would change it`);
  }
  return got.comment === PUBLIC_URL_COMMENT;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  for (const t of ['cases', 'brands', 'users']) {
    if (!(await tableExists(conn, t))) throw new Error(`${t} is missing — this is not the expected database`);
  }
  if (!(await column(conn, 'cases', 'brand_id'))) throw new Error('cases.brand_id is missing — run scripts/brandsBr5CasesBrandId.js first');
  if (!(await column(conn, 'brands', 'email_from'))) throw new Error('brands.email_from is missing — this is not the expected table');
  const usersUser = await column(conn, 'users', 'user');
  if (!usersUser || usersUser.type !== 'tinyint') throw new Error('users.user is not tinyint — staff_user would not match it');

  const before = {
    cases: await staffState(conn, 'cases'),
    brands: await staffState(conn, 'brands'),
    comment: await publicUrlState(conn),
  };
  const [[n]] = await conn.query('SELECT (SELECT COUNT(*) FROM cases) AS cases, (SELECT COUNT(*) FROM brands) AS brands');
  log(`cases.staff_user: ${before.cases ? 'present' : 'to add'} (${n.cases} cases)`);
  log(`brands.staff_user: ${before.brands ? 'present' : 'to add'} (${n.brands} brands)`);
  log(`brands.public_url comment: ${before.comment ? 'current' : 'to rewrite'}`);
  const left = !before.cases || !before.brands || !before.comment;

  if (!apply) {
    log(left
      ? '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr6aStaffColumns.js --apply'
      : '\nGO — CHECK passed, nothing left to do.');
    return { ok: true };
  }
  if (!left) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  if (!before.cases) {
    await conn.query(`ALTER TABLE \`cases\` ${ADD_CASE_STAFF}, ALGORITHM=INSTANT`);
    log('  ✓ added cases.staff_user');
  }
  if (!before.brands) {
    await conn.query(`ALTER TABLE \`brands\` ${ADD_BRAND_STAFF}, ALGORITHM=INSTANT`);
    log('  ✓ added brands.staff_user');
  }
  if (!before.comment) {
    await conn.query(
      'ALTER TABLE `brands` MODIFY COLUMN `public_url` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT ?, ALGORITHM=INSTANT',
      [PUBLIC_URL_COMMENT]);
    log('  ✓ rewrote the brands.public_url comment');
  }

  // End state, read fresh.
  if (!(await staffState(conn, 'cases'))) throw new Error('cases.staff_user is still missing');
  if (!(await staffState(conn, 'brands'))) throw new Error('brands.staff_user is still missing');
  if (!(await publicUrlState(conn))) throw new Error('the brands.public_url comment did not change');
  const [[end]] = await conn.query(
    `SELECT (SELECT COUNT(*) FROM cases) AS cases, (SELECT COUNT(*) FROM brands) AS brands,
            (SELECT COUNT(*) FROM cases WHERE staff_user IS NOT NULL) AS case_set,
            (SELECT COUNT(*) FROM brands WHERE staff_user IS NOT NULL) AS brand_set`);
  if (Number(end.cases) < Number(n.cases)) throw new Error(`cases row count fell from ${n.cases} to ${end.cases}`);
  if (Number(end.brands) !== Number(n.brands)) throw new Error(`brands row count went from ${n.brands} to ${end.brands}`);
  if (!before.cases && Number(end.case_set) !== 0) throw new Error(`${end.case_set} case(s) carry a staff_user straight after the column was added`);
  if (!before.brands && Number(end.brand_set) !== 0) throw new Error(`${end.brand_set} brand(s) carry a staff_user straight after the column was added`);
  log(`\nGO — cases.staff_user and brands.staff_user are live (${end.cases} cases, ${end.brands} brands). Next: tell Claude; the BR6 code lands after this.`);
  return { ok: true };
}

module.exports = { run, ADD_CASE_STAFF, ADD_BRAND_STAFF, PUBLIC_URL_COMMENT };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  (async () => {
    let conn;
    try {
      const testUrl = process.env.BRANDS_TEST_DB_URL;
      if (testUrl) {
        if (!/_test$/.test(new URL(testUrl).pathname)) throw new Error('BRANDS_TEST_DB_URL must name a *_test database');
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
