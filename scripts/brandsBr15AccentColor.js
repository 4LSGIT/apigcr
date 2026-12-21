#!/usr/bin/env node
// scripts/brandsBr15AccentColor.js
//
/**
 * Brands BR15 — a nullable accent_color on `brands` (ref/BRANDS_DESIGN.md
 * "The client-facing surfaces").
 *
 * RUNS BEFORE the brand-colour code lands (SQL → backend → frontend): that
 * code writes the column. Nothing names it before then (brandService reads
 * SELECT * and writes a fixed field list), and every existing brand gets NULL —
 * no colour of its own, every page exactly as today.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr15AccentColor.js            # CHECK — read-only
 *   node scripts/brandsBr15AccentColor.js --apply    # run it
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
 * (real-engine twin: tests/brandsBr15.mysql.test.js runs this ALTER on the
 * table as ref/database.sql has it). Not in the report manifest: no regrant.
 */
'use strict';

const path = require('path');

const ADD_ACCENT_COLOR = "ADD COLUMN `accent_color` varchar(7) DEFAULT NULL COMMENT 'the brand''s accent colour on its public pages - the document-request page''s headings, buttons and progress bars, a booking page whose view sets none, a short link''s dead-link page: #rrggbb, lower case, nothing else (brandService cleanField). NULL = no colour of its own: each page keeps the colour it had (lib/pageBrand.identity)'";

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

/** → true when brands.accent_color is there and right, false when absent; throws on a wrong shape. */
async function colourState(conn) {
  const got = await column(conn, 'brands', 'accent_color');
  if (!got) return false;
  if (got.type !== 'varchar(7)' || got.nullable !== 'YES' || got.dflt != null || /GENERATED/i.test(got.extra || '')) {
    throw new Error(`brands.accent_color exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
  }
  return true;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  if (!(await tableExists(conn, 'brands'))) throw new Error('brands is missing — this is not the expected database (brands comes from scripts/brandsBr1Migrate.js)');
  for (const c of ['id', 'name', 'favicon_url']) {
    if (!(await column(conn, 'brands', c))) throw new Error(`brands.${c} is missing — this is not the expected table`);
  }

  const has = await colourState(conn);
  const [[{ brands }]] = await conn.query('SELECT COUNT(*) AS brands FROM brands');
  log(`brands.accent_color: ${has ? 'present' : 'to add'} (${brands} brands)`);

  if (!apply) {
    log(has
      ? '\nGO — CHECK passed, nothing left to do.'
      : '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr15AccentColor.js --apply');
    return { ok: true };
  }
  if (has) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  await conn.query(`ALTER TABLE \`brands\` ${ADD_ACCENT_COLOR}, ALGORITHM=INSTANT`);
  log('  ✓ added brands.accent_color');

  // End state, read fresh.
  if (!(await colourState(conn))) throw new Error('brands.accent_color is still missing');
  const [[end]] = await conn.query(
    'SELECT (SELECT COUNT(*) FROM brands) AS brands, (SELECT COUNT(*) FROM brands WHERE accent_color IS NOT NULL) AS filled');
  if (Number(end.brands) < Number(brands)) throw new Error(`brands row count fell from ${brands} to ${end.brands}`);
  if (Number(end.filled) !== 0) throw new Error(`${end.filled} brand(s) carry an accent_color straight after the column was added`);
  log(`\nGO — brands.accent_color is live (${end.brands} brands, none set). Next: tell Claude; the brand-colour code lands after this.`);
  return { ok: true };
}

module.exports = { run, ADD_ACCENT_COLOR };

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
