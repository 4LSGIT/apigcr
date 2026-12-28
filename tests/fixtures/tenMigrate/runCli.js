#!/usr/bin/env node
// tests/fixtures/tenMigrate/runCli.js
//
// scripts/tenants.js as its own PROCESS over this fixture tree, for the one test that sends the runner a real
// signal (tests/tenantMigrate.mysql.test.js): the real main(), a real connection, the real child_process.spawn and
// the real `process` for signals; only the root (this directory, so `scripts/hang.js` is the fixture) and the grace
// period (1 s) are the test's. It connects with env admin_host / admin_port / admin_user / admin_password and
// refuses port 3306 and an absent port: on a dev machine that is production.
'use strict';

const cli = require('../../../scripts/tenants');

(async () => {
  const port = Number(process.env.admin_port);
  if (!process.env.admin_host || !process.env.admin_user) throw new Error('missing env admin_host / admin_user');
  if (!Number.isInteger(port) || port <= 0 || port === 3306) throw new Error('env admin_port must be given, and not 3306');
  const conn = await require('mysql2/promise').createConnection({
    host: process.env.admin_host, port, user: process.env.admin_user, password: process.env.admin_password || '', timezone: 'Z', connectTimeout: 10000,
  });
  try {
    const r = await cli.main(process.argv.slice(2), {
      conn, log: console.log, env: process.env, spawn: require('child_process').spawn, root: __dirname, graceMs: 1000,
      readStdin: async () => { throw new Error('stdin must not be read'); },
    });
    process.exitCode = r.ok ? 0 : 1;
  } finally { await conn.end().catch(() => {}); }
})().catch((err) => {
  console.log(`\nNO-GO — the fixture could not run the command line: ${err.message}`);
  process.exitCode = 1;
});
