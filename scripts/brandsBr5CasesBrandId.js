#!/usr/bin/env node
// scripts/brandsBr5CasesBrandId.js
//
/**
 * Brands BR5a — a nullable brand_id on `cases` (ref/BRANDS_DESIGN.md "A brand
 * on a case"). The slice that lands the code records the applied SQL in
 * ref/migrations/.
 *
 * RUNS BEFORE the BR5 code lands (SQL → backend → frontend): that code reads
 * and writes the column. Nothing names it before then, and every existing row
 * gets NULL — the firm, exactly as today.
 *
 * ONE THING THE COLUMN CHANGES AT ONCE: caseService accepts any real column of
 * `cases` on a create or an update (fieldDefService.writableColumns reads
 * information_schema), so from the moment this runs an API caller can write
 * cases.brand_id, unchecked, until the BR5 code — which validates it — is
 * live. Nothing reads the column in that window, and no screen offers it.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr5CasesBrandId.js            # CHECK — read-only
 *   node scripts/brandsBr5CasesBrandId.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and does only what is left. No backup step: it adds one
 * NULL column and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER.
 * An ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. `cases` is read on nearly every page.
 *
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the table
 * (`cases` carries the custom-field VIRTUAL columns and two triggers; the
 * real-engine twin tests/brandsBr5a.mysql.test.js runs this ALTER on the
 * table as ref/database.sql has it).
 *
 * AFTER `bk_7steps_course` puts the column with the table's own columns, ahead
 * of `custom` and the cf_ VIRTUAL columns the custom-fields reconciler adds
 * and drops at the table's end — where it would otherwise sit between them.
 */
'use strict';

const path = require('path');

const ADD_BRAND_ID = "ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this case belongs to; NULL = the firm. Set by staff on the case, never derived. Read by sends about the case that have no appointment of their own, and offered as the brand of an appointment made on the case. No FK: brands are deactivated, never deleted' AFTER `bk_7steps_course`";

async function tableExists(conn, name) {
  const [[r]] = await conn.query(
    'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [name]);
  return Number(r.n) === 1;
}

async function column(conn, table, name) {
  const [[row]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, name]);
  return row || null;
}

/** → true when cases.brand_id is there and right, false when absent; throws on a wrong shape. */
async function brandIdState(conn) {
  const got = await column(conn, 'cases', 'brand_id');
  if (!got) return false;
  if (got.type !== 'int unsigned' || got.nullable !== 'YES' || got.dflt != null || /GENERATED/i.test(got.extra || '')) {
    throw new Error(`cases.brand_id exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
  }
  return true;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  for (const t of ['cases', 'brands']) {
    if (!(await tableExists(conn, t))) throw new Error(`${t} is missing — this is not the expected database (brands comes from scripts/brandsBr1Migrate.js)`);
  }
  for (const c of ['case_id', 'bk_7steps_course']) {
    if (!(await column(conn, 'cases', c))) throw new Error(`cases.${c} is missing — this is not the expected table`);
  }
  const brandsId = await column(conn, 'brands', 'id');
  if (!brandsId || brandsId.type !== 'int unsigned') throw new Error('brands.id is not int unsigned — cases.brand_id would not match it');

  const has = await brandIdState(conn);
  const [[{ cases }]] = await conn.query('SELECT COUNT(*) AS cases FROM cases');
  log(`cases.brand_id: ${has ? 'present' : 'to add'} (${cases} cases)`);

  if (!apply) {
    log(has
      ? '\nGO — CHECK passed, nothing left to do.'
      : '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr5CasesBrandId.js --apply');
    return { ok: true };
  }
  if (has) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  await conn.query(`ALTER TABLE \`cases\` ${ADD_BRAND_ID}, ALGORITHM=INSTANT`);
  log('  ✓ added cases.brand_id');

  // End state, read fresh.
  if (!(await brandIdState(conn))) throw new Error('cases.brand_id is still missing');
  const [[end]] = await conn.query(
    'SELECT (SELECT COUNT(*) FROM cases) AS cases, (SELECT COUNT(*) FROM cases WHERE brand_id IS NOT NULL) AS branded');
  if (Number(end.cases) < Number(cases)) throw new Error(`cases row count fell from ${cases} to ${end.cases}`);
  if (Number(end.branded) !== 0) throw new Error(`${end.branded} case(s) carry a brand_id straight after the column was added`);
  log(`\nGO — cases.brand_id is live (${end.cases} cases, none branded). Next: tell Claude; the BR5 code lands after this.`);
  return { ok: true };
}

module.exports = { run, ADD_BRAND_ID };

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
