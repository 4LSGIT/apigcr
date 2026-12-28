#!/usr/bin/env node
// tests/fixtures/tenMigrate/scripts/appModules.js
//
// A script that names an app module, as the real ones that derive a value from lib/ or services/ do: the runner
// says a WARNING before it on every tenant but tenant 1 (tests/tenantMigrate.rules.test.js). The module is never
// loaded here, and the script opens no connection. Reads process.env.database and process.env.port.
'use strict';

const firmTime = () => require('../lib/firmTime');
const apply = process.argv.includes('--apply');
console.log(`GO — ${apply ? 'applied' : 'checked'} on ${process.env.database} (port ${process.env.port || 'default'}); ${typeof firmTime}`);
