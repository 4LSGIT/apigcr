// tests/hookSpool.warmupAmbient.test.js
//
/**
 * Tenancy T8d-3 lane A — lib/hookSpool.js warmup() with MORE THAN ONE tenant.
 *
 * warmup() reads its config through the ambient-or-only reader. So, with two
 * tenants in the registry:
 *   - called INSIDE a tenant's ambient (how startup/init.js calls it per
 *     tenant on a maintenance revision, after that tenant's settings) it
 *     answers for THAT tenant: its app_url and internal key — a tenant with
 *     none is "unconfigured" whatever the other holds, and the deployment's
 *     env configures tenant 1 only;
 *   - called outside every tenant it cannot name one: 'error', and the queue
 *     is not looked at — which is why init enters each tenant first.
 * (With ONE tenant, warmup() and every line it logs are pinned byte for byte
 * by tests/tenantSettingsLoad.oneTenant.capture.test.js.)
 *
 * lib/hookSpool and lib/firmConfig are real; the Cloud Tasks client is a fake
 * and each tenant's settings come from a handle injected through
 * firmConfig's own seam. No timer, no network, no pool.
 *
 * Run: npx jest tests/hookSpool.warmupAmbient.test.js
 */
'use strict';

jest.mock('../startup/db', () => ({ __pool: 'main', query: async () => [[]] }));

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const hookSpool = require('../lib/hookSpool');

const A = tenant.implicit();
const B = tenant._test({ add: { id: 2, slug: 'second' } });
const rowsA = [{ key: 'app_url', value: 'https://one.example.test' }, { key: 'internal_api_key', value: 'FAKE-key-of-one' }];   // secret-scan: allow
const rowsB = [{ key: 'app_url', value: 'https://two.example.test' }, { key: 'internal_api_key', value: 'FAKE-key-of-two' }];   // secret-scan: allow
const dbA = { rows: rowsA, query: async () => [dbA.rows] };
const dbB = { rows: rowsB, query: async () => [dbB.rows] };
const ENV = ['APP_URL', 'INTERNAL_API_KEY', 'CLOUD_TASKS_LOCATION', 'CLOUD_TASKS_SPOOL_QUEUE', 'CLOUD_TASKS_TARGET_URL'];
const inside = (t) => tenant.run(t, () => hookSpool.warmup());

let saved, lines, asked;

beforeEach(async () => {
  saved = {};
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.CLOUD_TASKS_LOCATION = 'us-test1';
  lines = [];
  for (const stream of ['log', 'warn', 'error']) jest.spyOn(console, stream).mockImplementation((...a) => { lines.push(`${stream}: ${a.join(' ')}`); });
  dbA.rows = rowsA; dbB.rows = rowsB;
  firmConfig._test({ db: dbA, tenant: A, resetCache: true });
  firmConfig._test({ db: dbB, tenant: B, resetCache: true });
  await firmConfig.prime(A);
  await firmConfig.prime(B);
  asked = [];
  hookSpool._test({
    client: {
      getProjectId: async () => 'proj-test',
      queuePath: (p, l, q) => `projects/${p}/locations/${l}/queues/${q}`,
      getQueue: (req) => { asked.push(req.name); return Promise.resolve([{ state: 'PAUSED' }]); },
    },
  });
});
afterEach(() => {
  hookSpool._test({ client: null });
  jest.restoreAllMocks();
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

test('the registry holds two tenants and nothing here runs inside one', () => {
  expect(tenant.all()).toEqual([A, B]);
  expect(tenant.current()).toBeNull();
});

test('inside a tenant\'s ambient the warmup is that tenant\'s: both configured → both look at the queue', async () => {
  await expect(inside(B)).resolves.toBe('paused');
  await expect(inside(A)).resolves.toBe('paused');
  expect(asked).toEqual(['projects/proj-test/locations/us-test1/queues/yc-hook-spool', 'projects/proj-test/locations/us-test1/queues/yc-hook-spool']);
});

test('it is THAT tenant\'s rows: a tenant with no app_url and no key is unconfigured, whatever the other holds — and the reverse', async () => {
  dbB.rows = [];
  await firmConfig.prime(B);
  await expect(inside(B)).resolves.toBe('unconfigured');
  await expect(inside(A)).resolves.toBe('paused');
  expect(asked).toHaveLength(1);                     // no client call for the unconfigured one
  expect(lines[0]).toBe('error: [hookSpool] NOT CONFIGURED (missing app_url, internal_api_key) — captured hooks CANNOT be stored; the receiver will answer 503');
  dbB.rows = rowsB; dbA.rows = [];
  await firmConfig.prime(B);
  await firmConfig.prime(A);
  asked.length = 0;
  await expect(inside(A)).resolves.toBe('unconfigured');
  await expect(inside(B)).resolves.toBe('paused');
  expect(asked).toHaveLength(1);
});

test('another tenant never borrows the deployment\'s env: APP_URL and INTERNAL_API_KEY configure tenant 1 only', async () => {
  dbA.rows = []; dbB.rows = [];
  await firmConfig.prime(A);
  await firmConfig.prime(B);
  process.env.APP_URL = 'https://one.example.test';
  process.env.INTERNAL_API_KEY = 'FAKE-env-key';     // secret-scan: allow
  await expect(inside(A)).resolves.toBe('paused');
  await expect(inside(B)).resolves.toBe('unconfigured');
});

test('outside every tenant it cannot name one: "error", the queue is not looked at — why init enters each tenant', async () => {
  await expect(hookSpool.warmup()).resolves.toBe('error');
  expect(asked).toEqual([]);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^warn: \[hookSpool\] warmup failed: No tenant in context/);
});
