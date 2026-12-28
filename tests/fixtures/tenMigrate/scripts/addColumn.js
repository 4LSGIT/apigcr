#!/usr/bin/env node
// tests/fixtures/tenMigrate/scripts/addColumn.js
//
// A migration script as the ordinary ones are written, for tests/tenantMigrate.mysql.test.js: it loads a `.env`
// file with dotenv, connects with env host / port / user / password / database, is a read-only CHECK by default
// and writes with --apply, asks information_schema about DATABASE(), adds ONE column, and ends on one GO / NO-GO
// line with exit code 0 for GO. scripts/tenants.js `migrate` starts it once per tenant.
//
// It is a FIXTURE, so it is stricter than a real one about where it may go: the `.env` file is the one env
// TEN_MIGRATE_FIXTURE_ENV names (never the repository's), the port must be given and must not be 3306 (on a dev
// machine that is production), and the database name must end in _test.
//   TEN_MIGRATE_FIXTURE_FAIL_ON=<schema>   exit 1 on that schema, having changed nothing
//   TEN_MIGRATE_FIXTURE_TEST_DB_URL=<url>  as some thirty real scripts do with a variable of their own: when it is
//                                          set, connect THERE and ignore env database (the same two refusals apply)
'use strict';

const TABLE = 'ten_migrate_things';
const COLUMN = 'added_by_fixture';

async function main() {
  const envFile = process.env.TEN_MIGRATE_FIXTURE_ENV;
  if (!envFile) throw new Error('TEN_MIGRATE_FIXTURE_ENV is not set');
  require('dotenv').config({ path: envFile, quiet: true });
  const host = process.env.host;
  const user = process.env.user;
  const database = process.env.database;
  const password = process.env.password === undefined ? '' : process.env.password;
  const port = Number(process.env.port);
  if (!host || !user || !database) throw new Error('missing env host / user / database');
  if (!Number.isInteger(port) || port <= 0 || port === 3306) throw new Error('env port must be given, and not 3306');
  if (!/_test$/.test(database)) throw new Error('the database name does not end in _test');
  const apply = process.argv.includes('--apply');
  const rest = process.argv.slice(2).filter((a) => a !== '--apply');
  const testUrl = process.env.TEN_MIGRATE_FIXTURE_TEST_DB_URL;
  if (testUrl) {
    const u = new URL(testUrl);
    if (!u.port || Number(u.port) === 3306) throw new Error('the test URL must name a port, and not 3306');
    if (!/_test$/.test(u.pathname)) throw new Error('the test URL\'s database name does not end in _test');
  }
  const conn = await require('mysql2/promise').createConnection(testUrl ? { uri: testUrl, connectTimeout: 10000 } : { host, port, user, password, database, connectTimeout: 10000 });
  try {
    const [[at]] = await conn.query('SELECT DATABASE() AS db, @@port AS port');
    console.log(`fixture on schema ${at.db}, port ${at.port}, args ${JSON.stringify(rest)}`);
    if (process.env.TEN_MIGRATE_FIXTURE_FAIL_ON === at.db) {
      console.error('the fixture was told to fail on this schema');
      console.log('\nNO-GO — refused on this schema. Nothing was changed.');
      return 1;
    }
    const [[{ n }]] = await conn.query(
      'SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [TABLE, COLUMN]);
    if (Number(n) === 1) { console.log('\nGO — nothing to do.'); return 0; }
    if (!apply) { console.log('\nGO — CHECK passed, 1 column to add, nothing written.'); return 0; }
    await conn.query('SET SESSION lock_wait_timeout = 5');
    await conn.query(`ALTER TABLE ${TABLE} ADD COLUMN ${COLUMN} int DEFAULT NULL`);
    console.log('\nGO — column added.');
    return 0;
  } finally { await conn.end().catch(() => {}); }
}

main().then((code) => { process.exitCode = code; }, (err) => {
  console.log(`\nNO-GO — ${err.message}`);
  process.exitCode = 1;
});
