/**
 * tests/tenantCaches.freebusy.test.js — tenancy T4b
 *
 * services/availabilityService.js fetchGcalBusy keeps its short free/busy
 * cache under the tenant (`t<id>|provider|window|calendars`): the same
 * provider id, window and calendar list for two tenants are two lookups,
 * never one tenant's busy times answered to the other.
 *
 * The module under test is real. Mocked: lib/credentialInjection's
 * buildHeadersForCredential (no credential row, no database) and global
 * fetch (no network). `credentialId` is passed, so gcalService is not asked.
 * No database handle is ever queried: the handle given is a bare object.
 * No timers are waited on.
 */
'use strict';

jest.mock('../lib/credentialInjection', () => ({
  ...jest.requireActual('../lib/credentialInjection'),
  buildHeadersForCredential: jest.fn(async () => ({ Authorization: 'Bearer fixture' })),
}));

const tenant = require('../lib/tenant');
const availability = require('../services/availabilityService');

const A = tenant.implicit();
const FROM = Date.UTC(2031, 0, 6, 5);
const TO = Date.UTC(2031, 0, 7, 5);
const ask = (db) => availability.fetchGcalBusy(db, { providerId: 4, calendarIds: ['cal-one'], from: FROM, to: TO, credentialId: 9 });
const busyOf = (hour) => ({ ok: true, status: 200, text: async () => JSON.stringify({ calendars: { 'cal-one': { busy: [{ start: `2031-01-06T${hour}:00:00Z`, end: `2031-01-06T${hour}:30:00Z` }] } } }) });

let realFetch;
beforeAll(() => { realFetch = global.fetch; });
afterAll(() => { global.fetch = realFetch; });

test('one tenant: the second identical lookup is answered from the cache — one fetch', async () => {
  global.fetch = jest.fn(async () => busyOf('15'));
  const first = await ask({});
  const second = await ask({});
  expect(first).toHaveLength(1);
  expect(second).toBe(first);
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('two tenants, the same provider id, window and calendars: two lookups, each its own answer; no tenant nameable rejects', async () => {
  const B = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
  // T8d-2: a second tenant's zone is its own row (lib/firmTime.js) — the same zone, so the two answers differ only by tenant
  const firmConfig = require('../lib/firmConfig');
  firmConfig._test({ tenant: B, db: { query: async () => [[{ key: 'firm_timezone', value: require('../lib/firmTime').firmTzFor(A) }]] } });
  await firmConfig.prime(B);
  global.fetch = jest.fn(async () => busyOf('16'));
  const a = await tenant.run(A, () => ask({}));          // A's slot is already filled by the test above: no fetch
  const b = await tenant.run(B, () => ask({}));
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(new Date(a[0].start).getUTCHours()).toBe(15);
  expect(new Date(b[0].start).getUTCHours()).toBe(16);
  expect(await tenant.run(B, () => ask({}))).toBe(b);    // B's own slot serves B
  expect(await tenant.run(A, () => ask({}))).toBe(a);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  // the docstring's one rejection: the slot cannot be named
  await expect(ask({})).rejects.toMatchObject({ code: 'NO_TENANT' });
});
