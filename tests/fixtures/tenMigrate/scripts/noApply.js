#!/usr/bin/env node
// tests/fixtures/tenMigrate/scripts/noApply.js
//
// A script that reads its schema and its port from the environment and has NO apply mode: it does its work on
// every run, so the runner refuses it (tests/tenantMigrate.rules.test.js). It is never run.
'use strict';

console.log(`this must never run (${process.env.database}, ${process.env.port})`);
process.exitCode = 1;
