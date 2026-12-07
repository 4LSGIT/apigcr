#!/usr/bin/env node
// scripts/hostRoutesS2Migrate.js
//
/**
 * Hosts-routes S2 — the `host_routes` table (ref/plans.md "Front door, hosts
 * and routes"): one row binds an address on a public host (host + path) to a
 * page, a booking view, a form or a short link. The applied SQL is recorded in
 * ref/migrations/2026-12-07_host_routes_s2.sql.
 *
 * RUNS BEFORE the S2 code lands (SQL → backend → frontend): the public-host
 * middleware reads the table on every request that is not on the allowlist.
 * Nothing reads it before that, and it is created empty.
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/hostRoutesS2Migrate.js            # CHECK — read-only
 *   node scripts/hostRoutesS2Migrate.js --apply    # run it
 *
 * Both end on ONE GO / NO-GO line. --apply is resumable: it reads the live
 * state every time and does only what is left. No backup step: it creates one
 * empty table and changes nothing that exists.
 *
 * One connection, lock_wait_timeout low — the house rule for every migration
 * script, though a CREATE TABLE of a new name waits on nothing.
 */
'use strict';

const path = require('path');

// [name, COLUMN_TYPE as information_schema reports it, nullable, DDL]
const COLUMNS = [
  ['id', 'int unsigned', false, '`id` int unsigned NOT NULL AUTO_INCREMENT'],
  ['host', 'varchar(255)', false, "`host` varchar(255) NOT NULL COMMENT 'a registered public host, lower-case, no scheme or port (landing_hosts today); never the app host'"],
  ['path', 'varchar(255)', false, "`path` varchar(255) NOT NULL DEFAULT '' COMMENT 'empty string = the host root; else /a or /a/b: lower-case [a-z0-9-] segments, no trailing slash, first segment never one character (reserved). Empty, not NULL, so UNIQUE(host, path) holds for the root too'"],
  ['kind', 'varchar(20)', false, "`kind` varchar(20) NOT NULL COMMENT 'page | booking | form | redirect (app-validated): what the address serves'"],
  ['target', 'varchar(100)', false, "`target` varchar(100) NOT NULL COMMENT 'the natural key of what is served: pages.slug, booking_views.slug, form_templates.form_key or redirects.slug, by kind. Not an id and not an FK: renaming the target leaves the address dead until it is re-pointed'"],
  ['mode', 'varchar(20)', false, "`mode` varchar(20) NOT NULL DEFAULT 'serve' COMMENT 'serve = answer at this address; redirect = 302 to the same thing on the primary public host (/p/, /b/, /f/ or /r/ + target). App-validated'"],
  ['src_tag', 'varchar(30)', true, "`src_tag` varchar(30) DEFAULT NULL COMMENT 'kind booking only: the attribution tag used when the visitor''s URL carries no ?src= (lib/bookingSrc.js shape); NULL = none'"],
  ['is_site', 'tinyint(1)', false, "`is_site` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'kind page only: 1 = this page is the real content of this host and may be indexed. 0 = a page served on a host other than the primary public host carries X-Robots-Tag noindex (look-alike pages across domains)'"],
  ['active', 'tinyint(1)', false, "`active` tinyint(1) NOT NULL DEFAULT '1' COMMENT '0 = kept but not served: the address behaves as if the row were absent'"],
  ['created_at', 'datetime', false, '`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP'],
  ['updated_at', 'datetime', true, '`updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP'],
  ['created_by', 'tinyint', true, "`created_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)'"],
  ['updated_by', 'tinyint', true, "`updated_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)'"],
];

const CREATE_HOST_ROUTES = `CREATE TABLE \`host_routes\` (
  ${COLUMNS.map((c) => c[3]).join(',\n  ')},
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uq_host_routes_host_path\` (\`host\`, \`path\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Addresses: host + path on a public host bound to a page, booking view, form or short link (services/hostRouteService.js; served by routes/pageLanding.js before any canonical-host redirect). The platform allowlist (/p /b /m ...) always wins over a row here.'`;

async function tableExists(conn, name) {
  const [[r]] = await conn.query(
    'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [name]);
  return Number(r.n) === 1;
}

/**
 * Throws unless a live `host_routes` is the table this script creates in what
 * the code depends on: the collation (host and path compare case-insensitively),
 * every column's name, type and nullability (and no other column), an
 * auto-increment primary key on id, the defaults the service leaves to the
 * table (path '', mode 'serve', is_site 0, active 1), and a unique key over
 * exactly (host, path) in that order. COMMENTs are not compared.
 */
async function assertShape(conn) {
  const [[t]] = await conn.query(
    "SELECT TABLE_COLLATION AS collation FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'host_routes'");
  if (!t || t.collation !== 'utf8mb4_general_ci') throw new Error(`host_routes has the collation ${t && t.collation}, not utf8mb4_general_ci`);
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt,
            EXTRA AS extra, COLUMN_KEY AS col_key
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'host_routes'`);
  const live = new Map(rows.map((r) => [r.name, r]));
  const want = new Map(COLUMNS.map((c) => [c[0], c]));
  for (const [name, [, type, nullable]] of want) {
    const got = live.get(name);
    if (!got) throw new Error(`host_routes exists without the column ${name} — not the table this script creates`);
    if (got.type !== type || (got.nullable === 'YES') !== nullable) {
      throw new Error(`host_routes.${name} has the wrong shape (${got.type}, nullable ${got.nullable})`);
    }
  }
  for (const name of live.keys()) {
    if (!want.has(name)) throw new Error(`host_routes has an unexpected column ${name}`);
  }
  const id = live.get('id');
  if (id.col_key !== 'PRI' || !/auto_increment/i.test(id.extra)) throw new Error('host_routes.id is not an auto-increment primary key');
  for (const [name, dflt] of [['path', ''], ['mode', 'serve'], ['is_site', '0'], ['active', '1']]) {
    if (live.get(name).dflt !== dflt) {
      throw new Error(`host_routes.${name} defaults to ${JSON.stringify(live.get(name).dflt)}, not ${JSON.stringify(dflt)}`);
    }
  }
  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS col, SEQ_IN_INDEX AS seq
       FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'host_routes'
      ORDER BY INDEX_NAME, SEQ_IN_INDEX`);
  const byName = new Map();
  for (const i of idx) {
    if (!byName.has(i.name)) byName.set(i.name, { unique: Number(i.non_unique) === 0, cols: [] });
    byName.get(i.name).cols.push(i.col);
  }
  const ok = [...byName.values()].some((k) => k.unique && k.cols.join(',') === 'host,path');
  if (!ok) throw new Error('host_routes has no unique key over exactly (host, path)');
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  // The expected database: the tables a row's target names.
  for (const t of ['pages', 'booking_views', 'form_templates', 'redirects']) {
    if (!(await tableExists(conn, t))) throw new Error(`${t} is missing — this is not the expected database`);
  }

  const has = await tableExists(conn, 'host_routes');
  if (has) await assertShape(conn);
  log(`host_routes table: ${has ? 'present, shape correct' : 'to create'}`);

  if (!apply) {
    log(has
      ? '\nGO — CHECK passed, nothing left to do.'
      : '\nGO — CHECK passed, nothing written. Next: node scripts/hostRoutesS2Migrate.js --apply');
    return { ok: true };
  }
  if (has) {
    log('\nGO — nothing left to do.');
    return { ok: true };
  }

  await conn.query(CREATE_HOST_ROUTES);
  log('  ✓ created host_routes');

  // End state, read fresh.
  if (!(await tableExists(conn, 'host_routes'))) throw new Error('host_routes is still missing');
  await assertShape(conn);
  const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM host_routes');
  if (Number(n) !== 0) throw new Error(`host_routes holds ${n} row(s) straight after it was created`);
  log('\nGO — host_routes exists, empty, shape verified. Next: land hosts-routes S2.');
  return { ok: true };
}

module.exports = { run, COLUMNS, CREATE_HOST_ROUTES, assertShape };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  (async () => {
    let conn;
    try {
      const testUrl = process.env.HOST_ROUTES_TEST_DB_URL;
      if (testUrl) {
        if (!/_test$/.test(new URL(testUrl).pathname)) throw new Error('HOST_ROUTES_TEST_DB_URL must name a *_test database');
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
