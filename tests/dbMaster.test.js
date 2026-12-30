// tests/dbMaster.test.js
//
/**
 * Tenancy T8a — startup/dbMaster.js, the control-plane pool: which
 * credentials, schema and target it is built from, and that a switch set
 * without its account throws at load. mysql2 is mocked: createPool records
 * its config and opens nothing.
 */
'use strict';

const mockPools = [];
jest.mock('mysql2', () => ({
  createPool: (config) => {
    const pool = { config, on: () => pool, promise: () => ({ __promiseOf: pool }) };
    mockPools.push(pool);
    return pool;
  },
}));
const mockUnref = jest.fn();
jest.mock('../lib/unrefPoolIdleSweeper', () => ({ unrefPoolIdleSweeper: (...a) => mockUnref(...a) }));

const ENV = ['MASTER_DATABASE', 'MASTER_DB_USER', 'MASTER_DB_PASSWORD', 'INSTANCE_CONNECTION_NAME', 'host', 'user', 'password', 'database'];
const kept = {};

beforeEach(() => {
  for (const k of ENV) { kept[k] = process.env[k]; delete process.env[k]; }
  mockPools.length = 0;
  mockUnref.mockReset();
});
afterEach(() => {
  for (const k of ENV) { if (kept[k] === undefined) delete process.env[k]; else process.env[k] = kept[k]; }
});

function load(env) {
  Object.assign(process.env, env);
  let mod;
  jest.isolateModules(() => { mod = require('../startup/dbMaster'); });
  return mod;
}

const MAIN = { host: 'db.example.test', user: 'app_user', password: 'app-pw', database: 'yc_one' };

test('built from the MASTER_* account and schema on the main pool\'s host — never the app\'s credentials or database', () => {
  const mod = load({ ...MAIN, MASTER_DATABASE: ' yc_master ', MASTER_DB_USER: 'yc_registry', MASTER_DB_PASSWORD: 'reg-pw' });
  expect(mockPools).toHaveLength(1);
  expect(mockPools[0].config).toEqual({
    host: 'db.example.test', user: 'yc_registry', password: 'reg-pw', database: 'yc_master', timezone: 'Z',
    connectionLimit: 2, waitForConnections: true, queueLimit: 0, enableKeepAlive: true, keepAliveInitialDelay: 10000,
    maxIdle: 1, idleTimeout: 300000,
  });
  expect(mod).toEqual({ __promiseOf: mockPools[0] });
  expect(mockUnref).toHaveBeenCalledWith(mockPools[0]);
});

test('the idle timeout outlasts the registry\'s reload interval, so the one connection is reused and not dialled again each minute', () => {
  load({ ...MAIN, MASTER_DATABASE: 'yc_master', MASTER_DB_USER: 'yc_registry', MASTER_DB_PASSWORD: 'reg-pw' });
  let reg;
  jest.isolateModules(() => { reg = require('../lib/tenantRegistry'); });
  const { idleTimeout, maxIdle, connectionLimit } = mockPools[0].config;
  expect(reg.TTL_MS).toBe(60000);
  // two reload intervals and both tries of a failed reload: a reload that fires late still finds it
  expect(idleTimeout).toBeGreaterThanOrEqual(2 * reg.TTL_MS + 2 * reg.LOAD_TIMEOUT_MS);
  // mysql2 arms its idle sweeper only when maxIdle < connectionLimit, and keeps maxIdle free connections: one
  expect(maxIdle).toBe(1);
  expect(maxIdle).toBeLessThan(connectionLimit);
});

test('on Cloud Run it takes the same socket as the main pool', () => {
  load({ ...MAIN, INSTANCE_CONNECTION_NAME: 'proj:region:inst', MASTER_DATABASE: 'yc_master', MASTER_DB_USER: 'yc_registry', MASTER_DB_PASSWORD: 'reg-pw' });
  expect(mockPools[0].config.socketPath).toBe('/cloudsql/proj:region:inst');
  expect(mockPools[0].config.host).toBeUndefined();
});

test.each([
  ['no switch', { ...MAIN }, 'MASTER_DB_SWITCH_MISSING'],
  ['a blank switch', { ...MAIN, MASTER_DATABASE: '  ', MASTER_DB_USER: 'u', MASTER_DB_PASSWORD: 'p' }, 'MASTER_DB_SWITCH_MISSING'],
  ['no user', { ...MAIN, MASTER_DATABASE: 'yc_master', MASTER_DB_PASSWORD: 'p' }, 'MASTER_DB_ACCOUNT_MISSING'],
  ['a blank user', { ...MAIN, MASTER_DATABASE: 'yc_master', MASTER_DB_USER: '  ', MASTER_DB_PASSWORD: 'p' }, 'MASTER_DB_ACCOUNT_MISSING'],
  ['no password', { ...MAIN, MASTER_DATABASE: 'yc_master', MASTER_DB_USER: 'u' }, 'MASTER_DB_ACCOUNT_MISSING'],
  ['an empty password', { ...MAIN, MASTER_DATABASE: 'yc_master', MASTER_DB_USER: 'u', MASTER_DB_PASSWORD: '' }, 'MASTER_DB_ACCOUNT_MISSING'],
])('%s → throws at load WITH A CODE and opens no pool (it never falls back to the app account)', (_l, env, code) => {
  let err;
  try { load(env); } catch (e) { err = e; }
  expect(err && err.code).toBe(code);
  expect(mockPools).toEqual([]);
});
