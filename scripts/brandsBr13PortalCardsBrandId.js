#!/usr/bin/env node
// scripts/brandsBr13PortalCardsBrandId.js
//
/**
 * Brands BR13 — a nullable brand_id on `portal_cards`: the portal a card is on
 * (ref/BRANDS_DESIGN.md "The portal").
 *
 * RUNS BEFORE the BR13 code lands (SQL → backend → frontend), and the order
 * matters more than usual: the card engine reads the column in its one SELECT
 * and fails closed, so BR13 code on a table without the column shows NO cards
 * on any portal, and Portal Manager → Cards cannot list or save a card (its
 * reads name the column: a 500). Nothing names the column before that code, and every existing
 * row gets NULL — the firm's portal, exactly as today.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr13PortalCardsBrandId.js            # CHECK — read-only
 *   node scripts/brandsBr13PortalCardsBrandId.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and does only what is left. No backup step: it adds one
 * NULL column and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER.
 * An ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. Every portal home and case view reads this table.
 *
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the table
 * (real-engine twin: tests/brandsBr13.mysql.test.js runs this ALTER on the
 * table as ref/database.sql has it). portal_cards is not a report-manifest
 * table: no yc_report regrant follows.
 */
'use strict';

const path = require('path');

const ADD_BRAND_ID = "ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id of the brand whose client portal shows this card; NULL = the firm''s portal. A card is on ONE portal and each portal renders only its own (lib/portalBrand.cardScope, read by lib/portalCardEngine.renderCards). Set in Portal Manager. card_key stays unique across all portals. No FK: brands are deactivated, never deleted' AFTER `active`";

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

/** → true when portal_cards.brand_id is there and right, false when absent; throws on a wrong shape. */
async function brandIdState(conn) {
  const got = await column(conn, 'portal_cards', 'brand_id');
  if (!got) return false;
  if (got.type !== 'int unsigned' || got.nullable !== 'YES' || got.dflt != null || /GENERATED/i.test(got.extra || '')) {
    throw new Error(`portal_cards.brand_id exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt}, ${got.extra || 'plain'})`);
  }
  return true;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  for (const t of ['portal_cards', 'brands']) {
    if (!(await tableExists(conn, t))) throw new Error(`${t} is missing — this is not the expected database (brands comes from scripts/brandsBr1Migrate.js)`);
  }
  for (const c of ['id', 'card_key', 'placement', 'active']) {
    if (!(await column(conn, 'portal_cards', c))) throw new Error(`portal_cards.${c} is missing — this is not the expected table`);
  }
  const brandsId = await column(conn, 'brands', 'id');
  if (!brandsId || brandsId.type !== 'int unsigned') throw new Error('brands.id is not int unsigned — portal_cards.brand_id would not match it');

  const has = await brandIdState(conn);
  const [[{ cards }]] = await conn.query('SELECT COUNT(*) AS cards FROM portal_cards');
  log(`portal_cards.brand_id: ${has ? 'present' : 'to add'} (${cards} cards)`);

  if (!apply) {
    log(has
      ? '\nGO — CHECK passed, nothing left to do.'
      : '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr13PortalCardsBrandId.js --apply');
    return { ok: true };
  }
  if (has) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  await conn.query(`ALTER TABLE \`portal_cards\` ${ADD_BRAND_ID}, ALGORITHM=INSTANT`);
  log('  ✓ added portal_cards.brand_id');

  // End state, read fresh.
  if (!(await brandIdState(conn))) throw new Error('portal_cards.brand_id is still missing');
  const [[end]] = await conn.query(
    'SELECT (SELECT COUNT(*) FROM portal_cards) AS cards, (SELECT COUNT(*) FROM portal_cards WHERE brand_id IS NOT NULL) AS branded');
  if (Number(end.cards) < Number(cards)) throw new Error(`portal_cards row count fell from ${cards} to ${end.cards}`);
  if (Number(end.branded) !== 0) throw new Error(`${end.branded} card(s) carry a brand_id straight after the column was added`);
  log(`\nGO — portal_cards.brand_id is live (${end.cards} cards, all on the firm's portal). Next: tell Claude; the BR13 code lands after this.`);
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
