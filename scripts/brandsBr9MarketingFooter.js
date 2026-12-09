#!/usr/bin/env node
// scripts/brandsBr9MarketingFooter.js
//
/**
 * Brands BR9a — a nullable marketing_footer on `brands` (ref/BRANDS_DESIGN.md
 * "Marketing campaigns").
 *
 * RUNS BEFORE the BR9 code lands (SQL → backend → frontend): that code reads
 * and writes the column. Nothing names it before then (brandService reads
 * SELECT * and writes a fixed field list), and every existing brand gets NULL —
 * the firm's attorney, statement and label, exactly as today.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr9MarketingFooter.js            # CHECK — read-only
 *   node scripts/brandsBr9MarketingFooter.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and does only what is left. No backup step: it adds one
 * NULL column and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER.
 * An ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. Every branded send reads its brand row.
 *
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the table
 * (real-engine twin: tests/brandsBr9a.mysql.test.js runs this ALTER on the
 * table as ref/database.sql has it).
 */
'use strict';

const path = require('path');

const ADD_MARKETING_FOOTER = "ADD COLUMN `marketing_footer` json DEFAULT NULL COMMENT 'what a MARKETING email sent as this brand says in its compliance footer: {attorney_name, debt_relief_statement, ad_label}, each {\"mode\":\"none\"} (the line is left out) or {\"mode\":\"own\",\"text\":\"...\"}; a key that is absent = the firm''s value. NULL = the firm''s for all three (lib/complianceFooter.js, brandService.marketingFooterValues)'";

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

/** → true when brands.marketing_footer is there and right, false when absent; throws on a wrong shape. */
async function footerState(conn) {
  const got = await column(conn, 'brands', 'marketing_footer');
  if (!got) return false;
  if (got.type !== 'json' || got.nullable !== 'YES' || got.dflt != null || /GENERATED/i.test(got.extra || '')) {
    throw new Error(`brands.marketing_footer exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
  }
  return true;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  if (!(await tableExists(conn, 'brands'))) throw new Error('brands is missing — this is not the expected database (brands comes from scripts/brandsBr1Migrate.js)');
  for (const c of ['id', 'name', 'postal_address']) {
    if (!(await column(conn, 'brands', c))) throw new Error(`brands.${c} is missing — this is not the expected table`);
  }

  const has = await footerState(conn);
  const [[{ brands }]] = await conn.query('SELECT COUNT(*) AS brands FROM brands');
  log(`brands.marketing_footer: ${has ? 'present' : 'to add'} (${brands} brands)`);

  if (!apply) {
    log(has
      ? '\nGO — CHECK passed, nothing left to do.'
      : '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr9MarketingFooter.js --apply');
    return { ok: true };
  }
  if (has) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  await conn.query(`ALTER TABLE \`brands\` ${ADD_MARKETING_FOOTER}, ALGORITHM=INSTANT`);
  log('  ✓ added brands.marketing_footer');

  // End state, read fresh.
  if (!(await footerState(conn))) throw new Error('brands.marketing_footer is still missing');
  const [[end]] = await conn.query(
    'SELECT (SELECT COUNT(*) FROM brands) AS brands, (SELECT COUNT(*) FROM brands WHERE marketing_footer IS NOT NULL) AS filled');
  if (Number(end.brands) < Number(brands)) throw new Error(`brands row count fell from ${brands} to ${end.brands}`);
  if (Number(end.filled) !== 0) throw new Error(`${end.filled} brand(s) carry a marketing_footer straight after the column was added`);
  log(`\nGO — brands.marketing_footer is live (${end.brands} brands, none set). Next: tell Claude; the BR9 code lands after this.`);
  return { ok: true };
}

module.exports = { run, ADD_MARKETING_FOOTER };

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
