#!/usr/bin/env node
// scripts/brandsBr1Migrate.js
//
/**
 * Brands BR1 — the `brands` table, and a nullable brand_id on booking_views
 * and appts (ref/BRANDS_DESIGN.md "Schema"). The applied SQL is recorded in
 * ref/migrations/2026-12-07_brands_br1.sql.
 *
 * RUNS BEFORE the BR1 code lands (SQL → backend → frontend): the code reads
 * and writes all three. Nothing reads them before that, so the old code on the
 * new schema is unaffected — every column added here is NULL by default.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/brandsBr1Migrate.js            # CHECK — read-only
 *   node scripts/brandsBr1Migrate.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and does only what is left. No backup step: it creates an
 * empty table and adds NULL columns, and changes no existing value.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the ALTER.
 * An ALTER takes an exclusive metadata lock; one queued behind a long
 * transaction stalls every query on the table, and the global default is a
 * year. appts is read on nearly every page.
 *
 * ALGORITHM=INSTANT makes a refused plan fail instead of rebuilding the table.
 */
'use strict';

const path = require('path');

const INHERIT = (key) => `NULL = inherit the firm setting ${key}`;

// [name, COLUMN_TYPE as information_schema reports it, nullable, DDL]
const BRAND_COLUMNS = [
  ['id', 'int unsigned', false, '`id` int unsigned NOT NULL AUTO_INCREMENT'],
  ['slug', 'varchar(60)', false, "`slug` varchar(60) NOT NULL COMMENT 'short lower-case key, unique; never shown to a client'"],
  ['name', 'varchar(150)', false, "`name` varchar(150) NOT NULL COMMENT 'the brand''s public name; overrides the firm setting firm_name for a branded send'"],
  ['active', 'tinyint(1)', false, "`active` tinyint(1) NOT NULL DEFAULT '1' COMMENT '0 = retired: kept for the rows that point at it, offered nowhere; brands are deactivated, never deleted'"],
  ['logo_url', 'varchar(500)', true, `\`logo_url\` varchar(500) DEFAULT NULL COMMENT '${INHERIT('fe-firm_logo_url')}'`],
  ['phone', 'varchar(20)', true, `\`phone\` varchar(20) DEFAULT NULL COMMENT 'digits; the number a client is told to call; ${INHERIT('fe-firm_phone')}'`],
  ['site_url', 'varchar(500)', true, `\`site_url\` varchar(500) DEFAULT NULL COMMENT '${INHERIT('fe-firm_site_url')}'`],
  ['email', 'varchar(255)', true, `\`email\` varchar(255) DEFAULT NULL COMMENT 'contact address shown to clients; ${INHERIT('firm_email')}'`],
  ['postal_address', 'json', true, `\`postal_address\` json DEFAULT NULL COMMENT 'array of address lines; ${INHERIT('firm_address')}'`],
  ['sms_from', 'varchar(20)', true, `\`sms_from\` varchar(20) DEFAULT NULL COMMENT 'digits of an active phone_lines number; client texts for a branded record send from it; ${INHERIT('sms_default_from')}'`],
  ['email_from', 'varchar(255)', true, `\`email_from\` varchar(255) DEFAULT NULL COMMENT 'an email_credentials address; client email for a branded record sends from it; ${INHERIT('email_default_from')}'`],
  ['manage_cancel_template', 'text', true, `\`manage_cancel_template\` text COMMENT 'SMS after a client cancels on the manage page (resolver text); ${INHERIT('manage_cancel_template')}'`],
  ['manage_reschedule_template', 'text', true, `\`manage_reschedule_template\` text COMMENT 'SMS after a client reschedules on the manage page (resolver text); ${INHERIT('manage_reschedule_template')}'`],
  ['manage_fallback_url', 'json', true, `\`manage_fallback_url\` json DEFAULT NULL COMMENT '{url, button_text} offered when the manage page has nothing to manage; ${INHERIT('manage_fallback_url')}'`],
  ['public_url', 'varchar(255)', true, "`public_url` varchar(255) DEFAULT NULL COMMENT 'https base URL the brand''s client links are minted on, no trailing slash; NULL = the firm''s public URL. Interim: the hosts table takes this over (ref/BRANDS_DESIGN.md)'"],
  ['favicon_url', 'varchar(500)', true, "`favicon_url` varchar(500) DEFAULT NULL COMMENT 'NULL = the pages'' built-in favicon'"],
  ['created_at', 'datetime', false, '`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP'],
  ['updated_at', 'datetime', true, '`updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP'],
  ['created_by', 'tinyint', true, "`created_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)'"],
  ['updated_by', 'tinyint', true, "`updated_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)'"],
];

// Columns a LATER slice adds to this table — tolerated when present, never
// created or checked here (staff_user: scripts/brandsBr6aStaffColumns.js;
// marketing_footer: scripts/brandsBr9MarketingFooter.js; marketing_sender,
// marketing_reply_to: scripts/brandsBr14MarketingSender.js; unsub_own_host:
// scripts/brandsBr14bUnsubBrand.js; share_image_url: scripts/leadsL1bMigrate.js).
const LATER_COLUMNS = Object.freeze(['staff_user', 'marketing_footer', 'marketing_sender', 'marketing_reply_to', 'unsub_own_host', 'accent_color', 'docs_email', 'share_image_url']);

const CREATE_BRANDS = `CREATE TABLE \`brands\` (
  ${BRAND_COLUMNS.map((c) => c[3]).join(',\n  ')},
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uq_brands_slug\` (\`slug\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='A separately branded public face of the one firm account (ref/BRANDS_DESIGN.md). An override layer: every nullable column inherits the firm setting it names. Not a tenant: brands share data, staff and calendars.'`;

const BRAND_ID = {
  booking_views: "ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this view books for; NULL = the firm. Stamped onto appts.brand_id at booking. No FK: brands are deactivated, never deleted'",
  appts: "ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this appointment belongs to; NULL = the firm. STAMPED at create (from booking_views.brand_id, or set by staff) and carried to a reschedule successor; never derived through appt_view_id. No FK: brands are deactivated, never deleted'",
};

async function tableExists(conn, name) {
  const [[r]] = await conn.query(
    'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [name]);
  return Number(r.n) === 1;
}

async function columnsOf(conn, table) {
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table]);
  return new Map(rows.map((r) => [r.name, r]));
}

/**
 * Throws unless a live `brands` matches the table this script creates in what
 * the code depends on: the table collation, every column's name, type and
 * nullability (and no other column), an auto-increment primary key on id, and
 * a unique key on slug alone. Defaults and COMMENTs are not compared.
 */
async function assertBrandsShape(conn) {
  const [[t]] = await conn.query(
    "SELECT TABLE_COLLATION AS collation FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands'");
  if (!t || t.collation !== 'utf8mb4_general_ci') throw new Error(`brands has the collation ${t && t.collation}, not utf8mb4_general_ci`);
  const [[idCol]] = await conn.query(
    `SELECT EXTRA AS extra, COLUMN_KEY AS col_key FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands' AND COLUMN_NAME = 'id'`);
  if (!idCol || idCol.col_key !== 'PRI' || !/auto_increment/i.test(idCol.extra)) throw new Error('brands.id is not an auto-increment primary key');
  const live = await columnsOf(conn, 'brands');
  const want = new Map(BRAND_COLUMNS.map((c) => [c[0], c]));
  for (const [name, [, type, nullable]] of want) {
    const got = live.get(name);
    if (!got) throw new Error(`brands exists without the column ${name} — not the table this script creates`);
    if (got.type !== type || (got.nullable === 'YES') !== nullable) {
      throw new Error(`brands.${name} has the wrong shape (${got.type}, nullable ${got.nullable})`);
    }
  }
  for (const name of live.keys()) {
    if (!want.has(name) && !LATER_COLUMNS.includes(name)) throw new Error(`brands has an unexpected column ${name}`);
  }
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS col
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands'`);
  const uniqueOnSlugAlone = idx.some((i) => i.col === 'slug' && Number(i.non_unique) === 0
    && idx.filter((j) => j.name === i.name).length === 1);
  if (!uniqueOnSlugAlone) throw new Error('brands.slug is not unique on its own');
}

/** → true when the column is there and right, false when absent; throws on a wrong shape. */
async function brandIdState(conn, table) {
  const got = (await columnsOf(conn, table)).get('brand_id');
  if (!got) return false;
  if (got.type !== 'int unsigned' || got.nullable !== 'YES' || got.dflt != null) {
    throw new Error(`${table}.brand_id exists with the wrong shape (${got.type}, nullable ${got.nullable}, default ${got.dflt})`);
  }
  return true;
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  for (const t of ['booking_views', 'appts']) {
    if (!(await tableExists(conn, t))) throw new Error(`${t} is missing — this is not the expected database`);
  }
  if (!(await columnsOf(conn, 'appts')).has('appt_view_id')) throw new Error('appts.appt_view_id is missing — this is not the expected table');

  const hasBrands = await tableExists(conn, 'brands');
  if (hasBrands) await assertBrandsShape(conn);
  const has = { booking_views: await brandIdState(conn, 'booking_views'), appts: await brandIdState(conn, 'appts') };
  const [[{ appts }]] = await conn.query('SELECT COUNT(*) AS appts FROM appts');
  const [[{ views }]] = await conn.query('SELECT COUNT(*) AS views FROM booking_views');

  log(`brands table: ${hasBrands ? 'present, shape correct' : 'to create'}`);
  log(`booking_views.brand_id: ${has.booking_views ? 'present' : 'to add'} (${views} views)`);
  log(`appts.brand_id: ${has.appts ? 'present' : 'to add'} (${appts} appointments)`);

  const nothingLeft = hasBrands && has.booking_views && has.appts;
  if (!apply) {
    log(nothingLeft
      ? '\nGO — CHECK passed, nothing left to do.'
      : '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr1Migrate.js --apply');
    return { ok: true };
  }
  if (nothingLeft) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  if (!hasBrands) {
    await conn.query(CREATE_BRANDS);
    log('  ✓ created brands');
  }
  for (const t of ['booking_views', 'appts']) {
    if (has[t]) continue;
    await conn.query(`ALTER TABLE \`${t}\` ${BRAND_ID[t]}, ALGORITHM=INSTANT`);
    log(`  ✓ added ${t}.brand_id`);
  }

  // End state, read fresh.
  if (!(await tableExists(conn, 'brands'))) throw new Error('brands is still missing');
  await assertBrandsShape(conn);
  for (const t of ['booking_views', 'appts']) {
    if (!(await brandIdState(conn, t))) throw new Error(`${t}.brand_id is still missing`);
  }
  const [[end]] = await conn.query(
    `SELECT (SELECT COUNT(*) FROM appts) AS appts, (SELECT COUNT(*) FROM booking_views) AS views,
            (SELECT COUNT(*) FROM appts WHERE brand_id IS NOT NULL) AS stamped,
            (SELECT COUNT(*) FROM booking_views WHERE brand_id IS NOT NULL) AS branded`);
  if (Number(end.appts) < Number(appts)) throw new Error(`appts row count fell from ${appts} to ${end.appts}`);
  if (Number(end.views) !== Number(views)) throw new Error(`booking_views row count changed from ${views} to ${end.views}`);
  if (Number(end.stamped) !== 0 && !has.appts) throw new Error(`${end.stamped} appointment(s) carry a brand_id straight after the column was added`);
  if (Number(end.branded) !== 0 && !has.booking_views) throw new Error(`${end.branded} view(s) carry a brand_id straight after the column was added`);
  log(`\nGO — brands exists; booking_views.brand_id and appts.brand_id are live (${end.branded} view(s) and ${end.stamped} appointment(s) carry one). Next: the grant re-provision for yc_report, then land BR1.`);
  return { ok: true };
}

module.exports = { run, BRAND_COLUMNS, LATER_COLUMNS, CREATE_BRANDS, BRAND_ID };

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
