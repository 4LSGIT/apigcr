#!/usr/bin/env node
// tests/fixtures/tenMigrate/scripts/ignoresSchema.js
//
// A script that names its schema itself and never reads it from the environment: the runner refuses it
// (tests/tenantMigrate.rules.test.js). It is never run.
'use strict';

console.log('this must never run');
process.exitCode = 1;
