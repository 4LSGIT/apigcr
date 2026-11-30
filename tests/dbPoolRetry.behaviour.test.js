'use strict';
/**
 * tests/dbPoolRetry.behaviour.test.js — startup/db.js's transient-retry
 * wrapper, BEHAVIOURALLY, over a fake mysql2 (no pool, no socket): the module
 * opens a pool at load, so the real driver is replaced before it is required.
 * tests/dbTransientRetry.test.js pins the DECISION (lib/dbTransientRetry.js);
 * this pins that the wrapper OBEYS it on both entry points:
 *   - a write after a coded socket error is NOT re-run and the ORIGINAL error
 *     (code intact — lib/requestIdempotency.js keeps the claim on that code)
 *     surfaces;
 *   - a read after a coded error is re-run once with the same arguments
 *     (options object included);
 *   - a write after a never-sent error (closed state, a connect timeout) is
 *     re-run once.
 * Written by the S6d-3 reviewer as a spike (two mutations survived the source
 * pin alone: a re-run slipped into the write branch; the error rethrown as a
 * copy without its code), folded here.
 */
const mockCalls = [];
// The scripted results, guarded against drift in both directions (tests/helpers/scriptGuard.js):
// `script([...])` installs a fresh array and its guard; the fake shifts from it and records an overrun.
const mockHolder = { script: [], guard: null };
jest.mock('mysql2', () => {
  const fake = (kind) => async (...args) => {
    mockCalls.push([kind, args]);
    if (!mockHolder.script.length) mockHolder.guard.overrun(`${kind} ${JSON.stringify(args[0])}`);
    const s = mockHolder.script.shift(); if (s instanceof Error) throw s; return s;
  };
  const promisePool = { query: fake('query'), execute: fake('execute'), getConnection: async () => { throw new Error('no connections in this fake'); } };
  return { createPool: () => ({ on() {}, promise: () => promisePool, _removeIdleTimeoutConnectionsTimer: {} }) };
});
const { scriptGuard } = require('./helpers/scriptGuard');
const script = (arr) => { mockHolder.script = arr; mockHolder.guard = scriptGuard('mysql2 fake', arr); };
const coded = (code) => Object.assign(new Error(code), { code, fatal: true });
const closed = () => Object.assign(new Error("Can't add new command when connection is in closed state"), { fatal: true });
const connectTimeout = () => Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'connect', fatal: true });
let db;
beforeAll(() => {
  delete process.env.ENVIRONMENT;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  db = require('../startup/db');
});
afterAll(() => jest.restoreAllMocks());
beforeEach(() => { mockCalls.length = 0; script([]); });

test.each(['query', 'execute'])('%s: a write after a coded socket error is NOT re-run and the ORIGINAL error surfaces (code intact)', async (m) => {
  const e = coded('PROTOCOL_CONNECTION_LOST'); script([e]);   // the second result is never asked for: a write is not re-run
  await expect(db[m]('INSERT INTO t VALUES (?)', [1])).rejects.toBe(e);
  expect(mockCalls.length).toBe(1);
  expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/NOT retried/));
});
test.each(['query', 'execute'])('%s: a read after a coded error is re-run once with the same args (options object included); a second failure surfaces', async (m) => {
  script([coded('ECONNRESET'), [[{ x: 1 }]]]);
  await expect(db[m]({ sql: 'SELECT 1', timeout: 5 }, [7])).resolves.toEqual([[{ x: 1 }]]);
  expect(mockCalls.map((c) => c[1])).toEqual([[{ sql: 'SELECT 1', timeout: 5 }, [7]], [{ sql: 'SELECT 1', timeout: 5 }, [7]]]);
  mockCalls.length = 0;
  const again = coded('ECONNRESET'); script([coded('ECONNRESET'), again]);
  await expect(db[m]('SELECT 2')).rejects.toBe(again);
  expect(mockCalls.length).toBe(2);
});
test.each([['closed state', closed], ['a connect-phase timeout', connectTimeout]])('a write after %s (never sent) is re-run once', async (_n, mk) => {
  script([mk(), [{ insertId: 3 }]]);
  await expect(db.query('INSERT INTO t VALUES (1)')).resolves.toEqual([{ insertId: 3 }]);
  expect(mockCalls.length).toBe(2);
});
test('an ordinary error is never re-run', async () => {
  const e = Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' }); script([e]);
  await expect(db.query('INSERT INTO t VALUES (1)')).rejects.toBe(e);
  expect(mockCalls.length).toBe(1);
});
