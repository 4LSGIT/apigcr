// tests/operatorNoticeOwner.boot.test.js
//
// Tenancy R3 — lib/operatorNotice.js noticeOwner() BEFORE the registry's first
// load, with env OPERATOR_NOTICES=platform. This process has then made ONE
// tenant object (the wired one) and no platform tenant can be known: the
// wired tenant is the operator, the log says so as a warning, and the alert
// about the fallback waits FALLBACK_BOOT_GRACE_MS — a boot is not an alert, a
// registry that never loads is.
//
// Each test builds its own world (jest.resetModules, then require): a tenant
// once added cannot be taken away. The rest of the fallback, in a world of
// three tenants: tests/operatorNoticeOwner.flip.test.js. lib/alerting's
// alert() is a recorder; nothing reaches a database. Mutation-checked by jest
// exit code (R3 report).
//
// Run: npx jest tests/operatorNoticeOwner.boot.test.js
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
const savedEnv = process.env.OPERATOR_NOTICES;
const told = () => mockAlerts.map((a) => [a.db.name, a.o.kind, a.o.severity, a.o.dedup_key, a.o.context.code]);
const OWN = { name: 'the handle the caller gave' };
let lines;
let said;
let clock;
let notice;
let platform;
let tenant;

beforeEach(() => {
  jest.resetModules();
  tenant = require('../lib/tenant');
  platform = require('../lib/platformDb');
  notice = require('../lib/operatorNotice');
  mockAlerts.length = 0;
  process.env.OPERATOR_NOTICES = 'platform';
  delete process.env.ALERT_SINK;
  clock = T0;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  lines = [];
  said = [];
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { lines.push(a.map(String).join(' ')); said.push(m); });
});
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => { if (savedEnv === undefined) delete process.env.OPERATOR_NOTICES; else process.env.OPERATOR_NOTICES = savedEnv; });

test('before the registry\'s first load the wired tenant is the operator: a warning line, the notice runs as it always did, and no alert inside the grace', () => {
  expect(tenant.soleOrNull()).toBe(tenant.implicit());
  expect(tenant.platform()).toBeNull();
  expect(notice.noticeOwner()).toBe(tenant.implicit());
  // no ambient tenant and one tenant object: the wired tenant's own notice, on the handle the caller gave
  expect(notice.asOperator(OWN, (db, origin) => [db, origin])).toEqual([OWN, null]);
  expect(lines).toEqual(['[operatorNotice] env OPERATOR_NOTICES is "platform" and the platform tenant cannot be had (no_platform_tenant): the operator of this notice is the wired tenant']);
  expect(said).toEqual(['warn']);
  clock = T0 + platform.FALLBACK_BOOT_GRACE_MS - 1;
  notice.noticeOwner();
  expect(mockAlerts).toEqual([]);
});

test('a registry that never loads is told once the grace is over: a warning, then an error once it has lasted', () => {
  notice.noticeOwner();
  clock = T0 + platform.FALLBACK_BOOT_GRACE_MS;
  notice.noticeOwner();
  notice.noticeOwner();
  expect(told()).toEqual([[mockWired.name, 'operator_notice_fallback', 'warning', 'operator_notice:fallback:warning:2026-12-30', 'no_platform_tenant']]);
  clock = T0 + platform.FALLBACK_ERROR_MS;
  notice.noticeOwner();
  expect(told().map((r) => r[2])).toEqual(['warning', 'error']);
  expect(lines).toHaveLength(1);
});

test('the registry loads, the platform tenant is there and its settings are read: it is the operator, and nothing was ever alerted', async () => {
  notice.noticeOwner();
  const P = tenant._test({ add: { id: 1, slug: 'platform' } });
  const firmConfig = require('../lib/firmConfig');
  // known to the registry, settings not read yet: still the wired tenant, for the other boot reason — one more line, no alert
  clock = T0 + 1000;
  expect(notice.noticeOwner()).toBe(tenant.implicit());
  expect(lines[1]).toBe('[operatorNotice] the operator of a notice is still the wired tenant (no_platform_tenant → settings_not_loaded)');
  firmConfig._test({ tenant: P, resetCache: true, db: { query: async () => [[{ key: 'email_it', value: 'ops@platform.example.test' }], []] } });
  await firmConfig.prime(P);
  clock = T0 + 2000;
  expect(notice.noticeOwner()).toBe(P);
  expect(tenant.run(tenant.implicit(), () => notice.asOperator(OWN, (db, origin) => [db, tenant.current(), origin.id]))).toEqual([mockPlat, P, 3]);
  expect(lines[2]).toBe('[operatorNotice] the operator of a notice is the platform tenant again (it was the wired tenant: settings_not_loaded)');
  expect(mockAlerts).toEqual([]);
});

test('with the registry loaded and no platform tenant in it, the missing tenant is told at once — as an error line and a warning alert', () => {
  tenant._test({ add: { id: 2, slug: 'birch-firm' } });
  expect(tenant.soleOrNull()).toBeNull();
  expect(notice.noticeOwner()).toBe(tenant.implicit());
  expect(said).toEqual(['error']);
  expect(told()).toEqual([[mockWired.name, 'operator_notice_fallback', 'warning', 'operator_notice:fallback:warning:2026-12-30', 'no_platform_tenant']]);
});

test('a tenant that holds id 1 under another slug is not the platform tenant: never the operator', () => {
  const one = tenant._test({ add: { id: 1, slug: 'acme-firm' } });
  expect(tenant.platform()).toBeNull();
  expect(notice.noticeOwner()).toBe(tenant.implicit());
  expect(tenant.run(one, () => notice.asOperator(OWN, (db, origin) => [db, tenant.current().id, origin.id]))).toEqual([mockWired, 3, 1]);
});
