#!/usr/bin/env node
// scripts/brandsBr14MarketingSender.js
//
/**
 * Brands BR14 — a brand's own marketing transport and Reply-To: two nullable
 * columns on `brands` (ref/BRANDS_DESIGN.md "Marketing campaigns").
 *
 *   marketing_sender    the bulk_ok email_credentials address the brand's
 *                       marketing email goes out from
 *   marketing_reply_to  where a reply to that email goes
 *
 * RUNS BEFORE the BR14 code lands (SQL → backend → frontend): brandService
 * names both columns in every brand create, the campaign compose options
 * read one, and so do the transport check of every create on a bulk sender
 * and the promotional send, so BR14 code on a table without them answers
 * those with a 500. Nothing names the columns before that code, and every existing
 * brand gets NULL — no transport of its own.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr14MarketingSender.js            # CHECK — read-only
 *   node scripts/brandsBr14MarketingSender.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and adds only the column that is missing. No backup step:
 * it adds NULL columns and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER.
 * An ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. Every branded send reads this table.
 *
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the table
 * (real-engine twin: tests/brandsBr14a.mysql.test.js runs these ALTERs on the
 * table as ref/database.sql has it). `brands` is not a report-manifest table:
 * no yc_report regrant follows.
 */
'use strict';

const path = require('path');

const COLUMNS = Object.freeze({
  marketing_sender: "ADD COLUMN `marketing_sender` varchar(255) DEFAULT NULL COMMENT 'the brand''s MARKETING transport: the email of a bulk_ok email_credentials row, claimed by at most one brand (brandService.assertSenders). A marketing campaign, test send or promotional send as this brand goes out from it and from no other; a send as the firm, or as another brand, is refused it (campaignService.assertTransportFor). NULL = none: marketing as this brand is refused — never sent from the firm''s transport'",
  marketing_reply_to: "ADD COLUMN `marketing_reply_to` varchar(255) DEFAULT NULL COMMENT 'Reply-To of a marketing email sent as this brand; NULL = the brand''s email, and when that is NULL too no Reply-To (a reply reaches the transport address). Never the firm setting marketing_reply_to (campaignService.marketingReplyTo)'",
});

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

/** → true when brands.<name> is there and right, false when absent; throws on a wrong shape. */
async function columnState(conn, name) {
  const got = await column(conn, 'brands', name);
  if (!got) return false;
  if (got.type !== 'varchar(255)' || got.nullable !== 'YES' || got.dflt != null || /GENERATED/i.test(got.extra || '')) {
    throw new Error(`brands.${name} exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
  }
  return true;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  for (const t of ['brands', 'email_credentials']) {
    if (!(await tableExists(conn, t))) throw new Error(`${t} is missing — this is not the expected database (brands comes from scripts/brandsBr1Migrate.js)`);
  }
  for (const c of ['id', 'name', 'email', 'email_from']) {
    if (!(await column(conn, 'brands', c))) throw new Error(`brands.${c} is missing — this is not the expected table`);
  }
  if (!(await column(conn, 'email_credentials', 'bulk_ok'))) throw new Error('email_credentials.bulk_ok is missing — there is no marketing transport to name');

  const names = Object.keys(COLUMNS);
  const has = {};
  for (const n of names) has[n] = await columnState(conn, n);
  const todo = names.filter((n) => !has[n]);
  const [[{ brands }]] = await conn.query('SELECT COUNT(*) AS brands FROM brands');
  for (const n of names) log(`brands.${n}: ${has[n] ? 'present' : 'to add'}`);
  log(`(${brands} brands)`);

  if (!apply) {
    log(todo.length
      ? '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr14MarketingSender.js --apply'
      : '\nGO — CHECK passed, nothing left to do.');
    return { ok: true };
  }
  if (!todo.length) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  // One column per statement: a failure between them leaves a state the next run reads and finishes.
  for (const n of todo) {
    await conn.query(`ALTER TABLE \`brands\` ${COLUMNS[n]}, ALGORITHM=INSTANT`);
    log(`  ✓ added brands.${n}`);
  }

  // End state, read fresh.
  for (const n of names) {
    if (!(await columnState(conn, n))) throw new Error(`brands.${n} is still missing`);
  }
  const [[end]] = await conn.query(
    'SELECT (SELECT COUNT(*) FROM brands) AS brands, (SELECT COUNT(*) FROM brands WHERE marketing_sender IS NOT NULL OR marketing_reply_to IS NOT NULL) AS filled');
  if (Number(end.brands) < Number(brands)) throw new Error(`brands row count fell from ${brands} to ${end.brands}`);
  if (todo.length === names.length && Number(end.filled) !== 0) throw new Error(`${end.filled} brand(s) carry a value straight after the columns were added`);
  log(`\nGO — brands.marketing_sender and brands.marketing_reply_to are live (${end.brands} brands). Next: tell Claude; the BR14 code lands after this.`);
  return { ok: true };
}

module.exports = { run, COLUMNS };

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
