#!/usr/bin/env node
// tests/fixtures/tenMigrate/scripts/hang.js
//
// A script that never ends, for the runner's time limit (tests/tenantMigrate.rules.test.js). It opens no
// connection. It names process.env.database, process.env.port and its --apply option only so that the runner's
// source checks pass. Its first line names its own process id, for the test that must see it gone.
// TEN_MIGRATE_FIXTURE_DEAF=1: it ignores SIGTERM, so only SIGKILL ends it.
'use strict';

const apply = process.argv.includes('--apply');
console.log(`hanging on ${process.env.database} (port ${process.env.port || 'default'}${apply ? ', apply' : ''}) pid ${process.pid}`);
if (process.env.TEN_MIGRATE_FIXTURE_DEAF === '1') process.on('SIGTERM', () => { console.log('SIGTERM ignored'); });
setInterval(() => {}, 1000);
