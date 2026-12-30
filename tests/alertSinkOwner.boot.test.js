// tests/alertSinkOwner.boot.test.js
//
// Tenancy R2c — lib/platformDb.js sinkOwner() BEFORE the registry's first
// load, with env ALERT_SINK=platform. This process has then made ONE tenant
// object (the wired one) and no platform tenant can be known: the wired
// tenant answers, the log says so, and the alert about the fallback waits
// FALLBACK_BOOT_GRACE_MS — a boot is not an alert, a registry that never
// loads is. startup/init.js asks for the sink before server.js loads the
// registry, so every boot passes through this state.
//
// Each test builds its own world (jest.resetModules, then require): a tenant
// once added cannot be taken away. The rest of the fallback, in a world of
// three tenants: tests/alertSinkOwner.flip.test.js. lib/alerting's alert() is
// a recorder; nothing reaches a database. Mutation-checked by jest exit code
// (R2c report).
//
// Run: npx jest tests/alertSinkOwner.boot.test.js
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read when lib/tenant.js loads, in each test's world; this file's own process.env

const mockWired = { name: 'the wired tenant (3)' };
const mockPlat = { name: 'the platform tenant (1)' };
const mockAlerts = [];

jest.mock('../startup/db', () => mockWired);
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const isPlat = (t) => !!t && t.id === 1 && require('../lib/tenant').isTenant(t);
  return Object.freeze({ ...real, getDb: (t) => (isPlat(t) ? mockPlat : real.getDb(t)) });
});
jest.mock('../lib/alerting', () => ({
  alert: jest.fn((db, o) => { mockAlerts.push({ db, o }); return Promise.resolve(); }),
}));

const T0 = Date.parse('2026-12-30T10:00:00.000Z');
const MIN = 60 * 1000;
const savedEnv = process.env.ALERT_SINK;
const told = () => mockAlerts.map((a) => [a.db.name, a.o.severity, a.o.dedup_key, a.o.context.code]);
let lines;
let said;
let clock;
let sole;
let soleTenant;

beforeEach(() => {
  jest.resetModules();
  soleTenant = require('../lib/tenant');
  sole = require('../lib/platformDb');
  mockAlerts.length = 0;
  process.env.ALERT_SINK = 'platform';
  clock = T0;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  lines = [];
  said = [];
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { lines.push(a.map(String).join(' ')); said.push(m); });
});
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => { if (savedEnv === undefined) delete process.env.ALERT_SINK; else process.env.ALERT_SINK = savedEnv; });

test('the wired tenant answers and the log says so, but no alert is raised until it has lasted FALLBACK_BOOT_GRACE_MS', () => {
  expect(soleTenant.all().map((t) => t.id)).toEqual([3]);
  expect(soleTenant.platform()).toBeNull();
  expect(sole.sinkOwner()).toBe(soleTenant.implicit());
  expect(sole.platformDb()).toBe(mockWired);
  expect(sole.about(null)).toEqual({ full: true, tenantId: null });
  expect(lines).toEqual(['[platformDb] env ALERT_SINK is "platform" and the platform tenant\'s store cannot be had (no_platform_tenant): the alert sink is the wired tenant\'s']);
  expect(said).toEqual(['warn']);   // every boot passes here: not an error line
  clock = T0 + sole.FALLBACK_BOOT_GRACE_MS - 1;
  sole.sinkOwner();
  expect(mockAlerts).toEqual([]);
  // a registry that never loads is not silent
  clock = T0 + sole.FALLBACK_BOOT_GRACE_MS;
  sole.sinkOwner();
  sole.sinkOwner();
  expect(told()).toEqual([[mockWired.name, 'warning', 'alert_sink:fallback:warning:2026-12-30', 'no_platform_tenant']]);
  clock = T0 + sole.FALLBACK_ERROR_MS;
  sole.sinkOwner();
  expect(told().map((r) => r[1])).toEqual(['warning', 'error']);
  expect(sole.FALLBACK_BOOT_GRACE_MS).toBe(2 * MIN);
});

test('the load arrives inside the grace: the platform tenant owns the sink and nothing was raised', () => {
  sole.sinkOwner();
  clock = T0 + 30 * 1000;
  const p = soleTenant._test({ add: { id: 1, slug: 'platform' } });
  expect(sole.sinkOwner()).toBe(p);
  expect(sole.platformDb()).toBe(mockPlat);
  expect(mockAlerts).toEqual([]);
  expect(lines).toHaveLength(2);
  expect(lines[1]).toBe('[platformDb] the alert sink is the platform tenant\'s again (it was the wired tenant\'s: no_platform_tenant)');
  expect(said).toEqual(['warn', 'log']);
});

test('with a second tenant known and still no platform tenant, there is no grace: told at once', () => {
  soleTenant._test({ add: { id: 2, slug: 'birch-firm' } });
  sole.sinkOwner();
  expect(told()).toEqual([[mockWired.name, 'warning', 'alert_sink:fallback:warning:2026-12-30', 'no_platform_tenant']]);
  expect(said).toEqual(['error']);
});
