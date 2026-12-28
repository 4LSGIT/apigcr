#!/usr/bin/env node
// tests/fixtures/tenMigrate/scripts/echoEnv.js
//
// Says what a child of the runner was started with, and exits with the code its environment names
// (tests/tenantMigrate.rules.test.js). It opens no connection. Reads process.env.database and process.env.port.
'use strict';

const apply = process.argv.includes('--apply');   // its --apply mode: nothing differs but this
console.log(JSON.stringify({ apply, database: process.env.database, port: process.env.port || null, argv: process.argv.slice(2), cwd: process.cwd() }));
console.error('a line on stderr');
process.stdout.write('GO — the last line, without a line end');
process.exitCode = Number(process.env.TEN_MIGRATE_FIXTURE_EXIT || 0);
