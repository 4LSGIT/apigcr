// tests/serverBoot.failFast.test.js
//
/**
 * Tenancy P0, slice T2 — a main-pool module that THROWS when it is created
 * stops the boot: requiring server.js throws, and listen() is never reached.
 *
 * WHY: until T2 server.js required startup/db on its own line, so a pool that
 * could not be built killed the process at load and the revision never went
 * ready. With every handle asked for per request, nothing at load would
 * touch the pool — listen() would run and every request answer 500. server.js
 * therefore makes one bare platformDb() call where the require sat.
 *
 * startup/db is mocked to throw; the other two pool modules, dotenv and
 * startup/init are mocked; express's listen is replaced. Should the guard be
 * removed, server.js loads whole here (as in tests/tenantChain.test.js) and
 * this test fails on the missing throw — nothing listens, no pool exists.
 * Mutation-checked by jest exit code (T2 report).
 *
 * Run: npx jest tests/serverBoot.failFast.test.js
 */
'use strict';

jest.mock('dotenv', () => ({ config: () => ({}) }));
jest.mock('../startup/db', () => { throw new Error('the main pool could not be created'); });
jest.mock('../startup/dbReadonly', () => ({ __pool: 'readonly' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'report' }));
jest.mock('../startup/init', () => jest.fn(async () => {}));

const express = require('express');

test('requiring server.js throws the pool module\'s own error, before listen()', () => {
  const hadGuards = global.__ycProcessGuards;
  global.__ycProcessGuards = true;             // server.js must not hang process handlers on jest
  const listen = jest.spyOn(express.application, 'listen').mockImplementation(function noListen() { return { on() {}, close() {} }; });
  try {
    expect(() => require('../server.js')).toThrow('the main pool could not be created');
    expect(listen).not.toHaveBeenCalled();
    expect(require('../startup/init')).not.toHaveBeenCalled();
  } finally {
    listen.mockRestore();
    global.__ycProcessGuards = hadGuards;
  }
});
