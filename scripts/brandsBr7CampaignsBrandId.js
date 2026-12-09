#!/usr/bin/env node
// scripts/brandsBr7CampaignsBrandId.js
//
/**
 * Brands BR7a — a nullable brand_id on `campaigns` (ref/BRANDS_DESIGN.md
 * "Campaigns").
 *
 * RUNS BEFORE the BR7 code lands (SQL → backend → frontend): that code reads
 * and writes the column. Nothing names it before then, and every existing row
 * gets NULL — the firm, exactly as today. campaignService inserts a fixed
 * column list, so no caller can write the column until that code is live.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr7CampaignsBrandId.js            # CHECK — read-only
 *   node scripts/brandsBr7CampaignsBrandId.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and does only what is left. No backup step: it adds one
 * NULL column and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER.
 * An ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. A campaign mid-send reads its row for every recipient.
 *
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the table
 * (real-engine twin: tests/brandsBr7a.mysql.test.js runs this ALTER on the
 * table as ref/database.sql has it).
 */
'use strict';

const path = require('path');

const ADD_BRAND_ID = "ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this campaign speaks for; NULL = the firm. Chosen at compose, OPERATIONAL campaigns only (campaignService.createCampaign refuses it on a marketing one: that send is the law firm''s own). Read at send as the brand behind {{firm.*}}, {{brand.*}} and {{staff.*}}. No FK: brands are deactivated, never deleted' AFTER `design_id`";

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

/** → true when campaigns.brand_id is there and right, false when absent; throws on a wrong shape. */
async function brandIdState(conn) {
  const got = await column(conn, 'campaigns', 'brand_id');
  if (!got) return false;
  if (got.type !== 'int unsigned' || got.nullable !== 'YES' || got.dflt != null || /GENERATED/i.test(got.extra || '')) {
    throw new Error(`campaigns.brand_id exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
  }
  return true;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  for (const t of ['campaigns', 'brands']) {
    if (!(await tableExists(conn, t))) throw new Error(`${t} is missing — this is not the expected database (brands comes from scripts/brandsBr1Migrate.js)`);
  }
  for (const c of ['campaign_id', 'class', 'design_id']) {
    if (!(await column(conn, 'campaigns', c))) throw new Error(`campaigns.${c} is missing — this is not the expected table`);
  }
  const brandsId = await column(conn, 'brands', 'id');
  if (!brandsId || brandsId.type !== 'int unsigned') throw new Error('brands.id is not int unsigned — campaigns.brand_id would not match it');

  const has = await brandIdState(conn);
  const [[{ cases }]] = await conn.query('SELECT COUNT(*) AS cases FROM campaigns');
  log(`campaigns.brand_id: ${has ? 'present' : 'to add'} (${cases} campaigns)`);

  if (!apply) {
    log(has
      ? '\nGO — CHECK passed, nothing left to do.'
      : '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr7CampaignsBrandId.js --apply');
    return { ok: true };
  }
  if (has) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  await conn.query(`ALTER TABLE \`campaigns\` ${ADD_BRAND_ID}, ALGORITHM=INSTANT`);
  log('  ✓ added campaigns.brand_id');

  // End state, read fresh.
  if (!(await brandIdState(conn))) throw new Error('campaigns.brand_id is still missing');
  const [[end]] = await conn.query(
    'SELECT (SELECT COUNT(*) FROM campaigns) AS cases, (SELECT COUNT(*) FROM campaigns WHERE brand_id IS NOT NULL) AS branded');
  if (Number(end.cases) < Number(cases)) throw new Error(`campaigns row count fell from ${cases} to ${end.cases}`);
  if (Number(end.branded) !== 0) throw new Error(`${end.branded} campaign(s) carry a brand_id straight after the column was added`);
  log(`\nGO — campaigns.brand_id is live (${end.cases} campaigns, none branded). Next: tell Claude; the BR7 code lands after this.`);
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
