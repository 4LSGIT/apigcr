#!/usr/bin/env node
// scripts/brandsBr14bUnsubBrand.js
//
/**
 * Brands BR14b — a brand's own unsubscribe page (ref/BRANDS_DESIGN.md
 * "Marketing campaigns"). Two columns, both dark until the BR14b code reads them:
 *
 *   comm_unsub_tokens.brand_id   the brand the marketing send that minted the
 *                                token spoke for; NULL = the firm. STAMPED at
 *                                mint: /u/<token> names that brand, not the firm
 *   brands.unsub_own_host        1 = this brand's unsubscribe links are built on
 *                                its own public host; 0 = on the firm's
 *
 * RUNS BEFORE the BR14b code lands (SQL → backend → frontend): unsubService
 * names brand_id in every mint and in the page's read, and brandService names
 * unsub_own_host in every brand create — code on tables without them answers a
 * marketing send and a brand create with a 500. Nothing names the columns
 * before that code. Every existing token gets NULL (the firm's page, as today)
 * and every existing brand 0 (links on the firm's host, as today).
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr14bUnsubBrand.js            # CHECK — read-only
 *   node scripts/brandsBr14bUnsubBrand.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and adds only the column that is missing. No backup step:
 * it adds columns and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER.
 * An ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. Every marketing send writes comm_unsub_tokens and reads brands.
 *
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the table
 * (real-engine twin: tests/brandsBr14b.mysql.test.js runs these ALTERs on the
 * tables as ref/database.sql has them). Neither column is in the report
 * manifest: no yc_report regrant follows. scripts/yisramailP3Migrate.js (the
 * one-shot that created comm_unsub_tokens) lists brand_id as a later column,
 * so its CHECK still reads the table as its own.
 */
'use strict';

const path = require('path');

// table → column → [ALTER clause, the shape information_schema reports]
const COLUMNS = Object.freeze({
  comm_unsub_tokens: Object.freeze({
    brand_id: ["ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id the send that minted this token spoke for; NULL = the firm. STAMPED at mint (unsubService), never derived: /u/<token> names this brand (name, address, phone) and a note left there says so. Consent itself is not per brand: an opt-out is global. No FK: brands are deactivated, never deleted'",
      { type: 'int unsigned', nullable: 'YES', dflt: null }],
  }),
  brands: Object.freeze({
    unsub_own_host: ["ADD COLUMN `unsub_own_host` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = this brand''s unsubscribe links (/u/<token>) are built on its own address — brands.public_url, else its primary public host (unsubService.baseFor); 0 = on the firm''s. Turning it off also moves the rest of a running campaign to the firm''s host. Turn on only after that host routes /u/* to the app: a brand''s site hosted elsewhere sends only listed paths here (scripts/front-door), and the app cannot see that list'",
      { type: 'tinyint(1)', nullable: 'NO', dflt: '0' }],
  }),
});
const PAIRS = Object.freeze(Object.entries(COLUMNS).flatMap(([t, cs]) => Object.keys(cs).map((c) => [t, c])));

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

/** → true when <table>.<name> is there and right, false when absent; throws on a wrong shape. */
async function columnState(conn, table, name) {
  const got = await column(conn, table, name);
  if (!got) return false;
  const want = COLUMNS[table][name][1];
  if (got.type !== want.type || got.nullable !== want.nullable || (got.dflt == null ? null : String(got.dflt)) !== want.dflt || /GENERATED/i.test(got.extra || '')) {
    throw new Error(`${table}.${name} exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
  }
  return true;
}

async function counts(conn) {
  const [[r]] = await conn.query('SELECT (SELECT COUNT(*) FROM comm_unsub_tokens) AS tokens, (SELECT COUNT(*) FROM brands) AS brands');
  return { tokens: Number(r.tokens), brands: Number(r.brands) };
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  for (const t of Object.keys(COLUMNS)) {
    if (!(await tableExists(conn, t))) throw new Error(`${t} is missing — this is not the expected database`);
  }
  for (const [t, c] of [['comm_unsub_tokens', 'token'], ['comm_unsub_tokens', 'campaign_id'], ['brands', 'id'], ['brands', 'marketing_sender']]) {
    if (!(await column(conn, t, c))) throw new Error(`${t}.${c} is missing — this is not the expected table (brands.marketing_sender comes from scripts/brandsBr14MarketingSender.js)`);
  }

  const has = {};
  for (const [t, c] of PAIRS) has[`${t}.${c}`] = await columnState(conn, t, c);
  const todo = PAIRS.filter(([t, c]) => !has[`${t}.${c}`]);
  const before = await counts(conn);
  for (const [t, c] of PAIRS) log(`${t}.${c}: ${has[`${t}.${c}`] ? 'present' : 'to add'}`);
  log(`(${before.tokens} tokens, ${before.brands} brands)`);

  if (!apply) {
    log(todo.length
      ? '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr14bUnsubBrand.js --apply'
      : '\nGO — CHECK passed, nothing left to do.');
    return { ok: true };
  }
  if (!todo.length) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  // One column per statement: a failure between them leaves a state the next run reads and finishes.
  for (const [t, c] of todo) {
    await conn.query(`ALTER TABLE \`${t}\` ${COLUMNS[t][c][0]}, ALGORITHM=INSTANT`);
    log(`  ✓ added ${t}.${c}`);
  }

  // End state, read fresh.
  for (const [t, c] of PAIRS) {
    if (!(await columnState(conn, t, c))) throw new Error(`${t}.${c} is still missing`);
  }
  const after = await counts(conn);
  if (after.tokens < before.tokens) throw new Error(`comm_unsub_tokens row count fell from ${before.tokens} to ${after.tokens}`);
  if (after.brands < before.brands) throw new Error(`brands row count fell from ${before.brands} to ${after.brands}`);
  const added = (t, c) => todo.some(([a, b]) => a === t && b === c);
  if (added('comm_unsub_tokens', 'brand_id')) {
    // Tokens minted by the old code while this ran carry NULL too: only a non-NULL is wrong.
    const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM comm_unsub_tokens WHERE brand_id IS NOT NULL');
    if (Number(n) !== 0) throw new Error(`${n} token(s) carry a brand straight after the column was added`);
  }
  if (added('brands', 'unsub_own_host')) {
    const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM brands WHERE unsub_own_host <> 0');
    if (Number(n) !== 0) throw new Error(`${n} brand(s) have unsub_own_host on straight after the column was added`);
  }
  log(`\nGO — comm_unsub_tokens.brand_id and brands.unsub_own_host are live (${after.tokens} tokens, ${after.brands} brands). Next: tell Claude; the BR14b code lands after this.`);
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
