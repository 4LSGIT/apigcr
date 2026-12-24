// scripts/front-door/testDb.js
//
/**
 * The scratch database of the front-door script's tests and rehearsal:
 * `app_settings`, `hosts` and `brands` (a brand's public host is judged by
 * its brand's row), built from ref/database.sql's own definitions
 * (CREATE + the ALTER blocks that carry the keys), in a LOCAL database named
 * yc_frontdoor_test on a port other than 3306 — lib.assertTestUrl refuses
 * anything else, because on a dev machine 127.0.0.1:3306 is production.
 * Used by tests/frontDoorScript.mysql.test.js and scripts/front-door/stubRun.js;
 * both drop and rebuild these three tables, so they never run at the same time.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { assertTestUrl, TEST_DB, TEST_REGISTRY } = require('./lib');

const SCHEMA = path.join(__dirname, '..', '..', 'ref', 'database.sql');
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['app_settings', 'hosts', 'brands'];

function tableDdl(name) {
  const lines = fs.readFileSync(SCHEMA, 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('CREATE TABLE `' + name + '`'));
  if (i < 0) throw new Error(name + ' missing from ref/database.sql');
  const out = [];
  for (let j = i; j < lines.length; j++) { out.push(lines[j]); if (/^\) ENGINE=.*;$/.test(lines[j])) break; }
  return out.join('\n').replace(/;$/, '');
}

function tableAlters(name) {
  const lines = fs.readFileSync(SCHEMA, 'utf8').split('\n');
  const out = [];
  lines.forEach((l, i) => {
    if (l !== 'ALTER TABLE `' + name + '`') return;
    const stmt = [];
    for (let j = i; j < lines.length; j++) { stmt.push(lines[j]); if (/;$/.test(lines[j])) break; }
    out.push(stmt.join('\n').replace(/;$/, ''));
  });
  if (!out.length) throw new Error(`${name}: no ALTER block in ref/database.sql (its keys live there)`);
  return out;
}

/** A connection to the scratch database (created when missing), prod's sql_mode. */
async function connect(rawUrl) {
  const url = assertTestUrl(rawUrl);
  const mysql = require('mysql2/promise');
  const base = { host: url.hostname, port: Number(url.port), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), timezone: 'Z', connectTimeout: 10000 };
  const admin = await mysql.createConnection(base);
  await admin.query('CREATE DATABASE IF NOT EXISTS `' + TEST_DB + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
  await admin.end();
  const conn = await mysql.createConnection({ ...base, database: TEST_DB });
  await conn.query('SET SESSION sql_mode = ?', [PROD_SQL_MODE]);
  return conn;
}

/** Drop and rebuild the three tables, empty. */
async function rebuild(conn) {
  const [[{ db }]] = await conn.query('SELECT DATABASE() AS db');
  if (db !== TEST_DB) throw new Error('refusing to rebuild tables outside ' + TEST_DB);
  for (const t of TABLES) {
    await conn.query('DROP TABLE IF EXISTS `' + t + '`');
    await conn.query(tableDdl(t));
    for (const a of tableAlters(t)) await conn.query(a);
  }
}

/**
 * `hosts` as it stands BEFORE scripts/hostsS5bCustomHostname.js: no
 * cf_custom_hostname_id column. ref/database.sql gains that column the day
 * the migration runs on the live database, so a test of "the migration has
 * not run" takes it out rather than trusting the dump of the day.
 */
async function withoutCustomHostnameColumn(conn) {
  const [[{ n }]] = await conn.query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' AND COLUMN_NAME = 'cf_custom_hostname_id'");
  await withoutAdoptedColumn(conn);
  if (Number(n)) await conn.query('ALTER TABLE `hosts` DROP COLUMN `cf_custom_hostname_id`');
}

/** `hosts` as it stands BEFORE scripts/hostsS5eAdoptedAt.js: no cf_adopted_at column (S5b's column is left as it is). */
async function withoutAdoptedColumn(conn) {
  const [[{ n }]] = await conn.query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' AND COLUMN_NAME = 'cf_adopted_at'");
  if (Number(n)) await conn.query('ALTER TABLE `hosts` DROP COLUMN `cf_adopted_at`');
}

/**
 * `hosts` AFTER both client-hostname migrations (S5b's id column, S5e's adoption mark) — by running the migrations
 * themselves, each a no-op once the dump carries its column. `adopted: false` stops after S5b's.
 */
async function withCustomHostnameColumn(conn, { adopted = true } = {}) {
  const [[{ db }]] = await conn.query('SELECT DATABASE() AS db');
  if (db !== TEST_DB) throw new Error('refusing to migrate tables outside ' + TEST_DB);
  const r = await require('../hostsS5bCustomHostname').run(conn, { apply: true, log: () => {} });
  if (!r.ok) throw new Error('the S5b migration did not finish on the scratch database');
  if (!adopted) return;
  const e = await require('../hostsS5eAdoptedAt').run(conn, { apply: true, log: () => {} });
  if (!e.ok) throw new Error('the S5e migration did not finish on the scratch database');
}

/**
 * The tenant registry beside the scratch database: the schema lib.TEST_REGISTRY, built from scripts/ycMasterCreate.js's
 * own DDL (its CHECKs and its primary key on tenant_hosts.hostname are what the write-through leans on), with one
 * `tenants` row per entry — [{ id, slug, dbName, status }]. Dropped and made again on every call; dropRegistry leaves
 * the server with no such schema, which is what every test that does not ask for one runs on.
 */
const REGISTRY_RE = /^yc_frontdoor_test_registry$/;
async function dropRegistry(conn) {
  if (!REGISTRY_RE.test(TEST_REGISTRY)) throw new Error('refusing to drop a schema that is not the test registry');
  await conn.query('DROP DATABASE IF EXISTS `' + TEST_REGISTRY + '`');
}
async function rebuildRegistry(conn, tenants = [{ id: 1, slug: 'firm-one', dbName: TEST_DB, status: 'active' }]) {
  await dropRegistry(conn);
  await conn.query('CREATE DATABASE `' + TEST_REGISTRY + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
  const { ddl } = require('../ycMasterCreate');
  for (const [, sql] of ddl('`' + TEST_REGISTRY + '`')) await conn.query(sql);
  for (const t of tenants) {
    await conn.query('INSERT INTO `' + TEST_REGISTRY + '`.`tenants` (id, slug, db_name, status) VALUES (?, ?, ?, ?)', [t.id, t.slug, t.dbName, t.status || 'active']);
  }
}

module.exports = { connect, rebuild, dropRegistry, rebuildRegistry, withCustomHostnameColumn, withoutCustomHostnameColumn, withoutAdoptedColumn, tableDdl, tableAlters, TABLES, PROD_SQL_MODE };
