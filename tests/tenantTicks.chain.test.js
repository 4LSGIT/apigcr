// tests/tenantTicks.chain.test.js
//
/**
 * Tenancy T7 — doorbells and ticks through the REAL server.js, with two
 * registry tenants whose databases hold COLLIDING ids (job 41, domain event
 * 41, hook execution 41 exist in both).
 *
 *  DOORBELLS (the four task handlers; lib/doorbellTenant.js)
 *   - a task for tenant A's id on A's host reaches A's handle only;
 *   - the SAME task on B's host touches no row on either handle, is answered
 *     200 with a body that says so, and raises one alert on the platform sink;
 *   - a task with NO tenant header runs on the implicit tenant and is refused
 *     on tenant two.
 *  TICKS (routes/process_jobs.js, routes/mailboxIngest.js; lib/tickFanOut.js)
 *   - on the implicit host, from the Scheduler's kind of key (the internal key,
 *     or a machine key holding tick.fanout): both tenants' passes run, in
 *     registry order, each on its own handle, in its own ambient;
 *   - tenant one THROWING: tenant two still runs; the answer is today's 500
 *     (the implicit tenant's claim failed);
 *   - tenant two throwing: 200, the implicit tenant's result on top, an entry
 *     under `tenants`, one alert;
 *   - tenant one HANGING past its wait: tenant two still runs;
 *   - on tenant two's host: tenant two only; a staff token and an unscoped
 *     machine key on the implicit host: the implicit tenant only (the key
 *     raises tick_no_fanout, the staff token nothing).
 *   - the wait each tick asks for (N = 2): 240 s for /process-jobs; for
 *     /mailbox-ingest a run budget + 30 s, the budget rolling forward (50 s
 *     for the first tenant, what is left for the second).
 *
 * HOW server.js LOADS HERE — the harness of tests/tenantChain.test.js:
 * `dotenv` is mocked (.env is never read: on a dev machine 127.0.0.1:3306 is
 * production), the three startup/ pool modules are stubs, startup/init is
 * mocked, lib/alerting's alert() is a recorder. lib/tenant is real; the
 * request entry is tests/helpers/hostEntryStub.js, answering a second
 * registry tenant for ONE made-up host;
 * lib/tenantDb is real except that the second tenant has a (stub) database.
 * The two drains and the mailbox run are recorders — what each route hands
 * them is the subject; the job pass (runJobPass) is the real one, on stub
 * handles that record every statement. lib/tickFanOut is real, wrapped only to
 * record the wait each tick asks for and (one test) to shorten it. Keys and
 * hosts are made up; nothing reaches a pool or Google.
 *
 * Every wait is bounded: AbortSignal on each fetch, and the one hanging pass
 * is released by the test.
 *
 * Run: npx jest tests/tenantTicks.chain.test.js
 */
'use strict';

process.env.JWT_SECRET = 'tenant-ticks-chain-test-secret';
delete process.env.JWT_VERSION;
delete process.env.CLOUD_TASKS_TARGET_URL;
delete process.env.INTERNAL_API_KEY;

jest.setTimeout(20000);

const mockKeys = {
  internalA: 'FAKE-internal-key-of-tenant-one',   // secret-scan: allow
  internalB: 'FAKE-internal-key-of-tenant-two',   // secret-scan: allow
  fanout: 'yck_FAKEfanoutFAKEfanoutFAKE',          // secret-scan: allow
  unscoped: 'yck_FAKEunscopedFAKEunscopedF',       // secret-scan: allow
  routeOnly: 'yck_FAKErouteonlyFAKErouteonl',      // secret-scan: allow
  fanoutNoRoute: 'yck_FAKEnorouteFAKEnorouteFA',   // secret-scan: allow
};
const mockOrder = [];
const mockPool = (name, internalKey) => {
  const pool = {
    __pool: name,
    queries: [],
    claim: 'ok',                 // 'ok' | 'throw' | 'hang'
    release: null,
    query: async (sql, params = []) => {
      const f = String(sql).replace(/\s+/g, ' ').trim();
      pool.queries.push({ sql: f, params });
      if (/min_client_build/.test(f)) return [[{ value: '2026-01-02 03:04' }], []];
      if (/FROM app_settings WHERE `key` IN/.test(f)) {
        return [[{ key: 'internal_api_key', value: internalKey }, { key: 'app_url', value: `https://${name}.example.test` }], []];
      }
      if (/FROM api_keys WHERE key_hash = \?/.test(f)) {
        const { hashKey } = require('../lib/apiKeys');
        const rows = {
          [hashKey(mockKeys.fanout)]: { id: 70, label: 'scheduler process-jobs', revoked_at: null, expires_at: null, scopes: ['route:/process-jobs', 'route:/mailbox-ingest', 'tick.fanout'] },
          [hashKey(mockKeys.unscoped)]: { id: 71, label: 'scheduler process-jobs', revoked_at: null, expires_at: null, scopes: null },
          [hashKey(mockKeys.routeOnly)]: { id: 72, label: 'scheduler', revoked_at: null, expires_at: null, scopes: ['route:/process-jobs'] },
          [hashKey(mockKeys.fanoutNoRoute)]: { id: 73, label: 'scheduler', revoked_at: null, expires_at: null, scopes: ['tick.fanout'] },
        };
        return [[rows[params[0]]].filter(Boolean), []];
      }
      if (/^SELECT user_auth, roles FROM users WHERE user = \?/.test(f)) return [[{ user_auth: 'authorized', roles: 'staff' }], []];
      return [[], []];
    },
    execute: async (...a) => pool.query(...a),
    withTransaction: async (fn) => {
      mockOrder.push({ step: 'claim', pool: name, ambient: require('../lib/tenant').current() });
      if (pool.claim === 'throw') throw Object.assign(new Error(`claim failed on ${name}: row 41 is private`), { code: 'ER_LOCK_DEADLOCK' });
      if (pool.claim === 'hang') await new Promise((resolve) => { pool.release = resolve; });
      return fn(pool);
    },
    getConnection: async () => ({ query: async () => [[], []], execute: async () => [[], []], release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
  };
  return pool;
};
const mockDb = mockPool('main', mockKeys.internalA);
const mockSecondDb = mockPool('second', mockKeys.internalB);
const mockRo = mockPool('readonly', 'x');
const mockReport = mockPool('report', 'x');

jest.mock('dotenv', () => ({ config: () => ({}) }));
jest.mock('../startup/db', () => mockDb);
jest.mock('../startup/dbReadonly', () => mockRo);
jest.mock('../startup/dbReport', () => mockReport);
jest.mock('../startup/init', () => jest.fn());
const mockAlerts = [];
jest.mock('../lib/alerting', () => ({
  ...jest.requireActual('../lib/alerting'),
  alert: async (db, o) => { mockAlerts.push({ db, o }); return { id: null }; },
}));

jest.mock('../lib/tenant', () => {
  const real = jest.requireActual('../lib/tenant');
  real._test({ add: { id: 2, slug: 'second' } });
  return real;
});
// T8c: which tenant a request is entered as is lib/frontDoor.js's; this suite is about what
// follows the entry, so the entry is the stub of tests/helpers/hostEntryStub.js (the host
// `tenant-two.test` → the second tenant; the real gate, told no request is loopback).
jest.mock('../lib/frontDoor', () => require('./helpers/hostEntryStub')());
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  return Object.freeze({ ...real, getDb: (t) => (t && t.id === 2 && require('../lib/tenant').isTenant(t) ? mockSecondDb : real.getDb(t)) });
});

// The two drains and the mailbox run: recorders. What the ROUTE hands them is the subject.
const mockDrained = [];
const mockRecorder = (lib) => ({
  drainOne: jest.fn(async (db, id) => { mockDrained.push({ lib, fn: 'drainOne', db, id, ambient: require('../lib/tenant').current() }); return { processed: 1, results: [{ id, status: 'done' }] }; }),
  drainBatch: jest.fn(async (db) => { mockDrained.push({ lib, fn: 'drainBatch', db, ambient: require('../lib/tenant').current() }); return { processed: 0, results: [] }; }),
  sweepStale: jest.fn(async (db) => { mockDrained.push({ lib, fn: 'sweepStale', db, ambient: require('../lib/tenant').current() }); }),
});
jest.mock('../lib/domainEventDrain', () => mockRecorder('domainEventDrain'));
jest.mock('../lib/hookDrain', () => mockRecorder('hookDrain'));
const mockIngest = [];
jest.mock('../services/mailbox/mailboxIngestService', () => ({
  ...jest.requireActual('../services/mailbox/mailboxIngestService'),
  runIngest: jest.fn(async (db, opts) => {
    mockIngest.push({ db, opts, ambient: require('../lib/tenant').current() });
    if (db.ingest === 'throw') throw Object.assign(new Error('IMAP login failed for secret@example.test'), { code: 'EAUTH' });
    return { skipped: false, mailboxes: 1, stored: db.__pool === 'main' ? 3 : 5, details: [{ mailbox: `${db.__pool} inbox` }], durationMs: 1 };
  }),
}));

const mockWaits = [];
const mockShrink = { to: null };
const mockRunAllRejects = { with: null };       // H1: a runAll that rejects (its caller's bug) must still be answered
jest.mock('../lib/tickFanOut', () => {
  const real = jest.requireActual('../lib/tickFanOut');
  return Object.freeze({
    ...real,
    // budgetMs is a number (/process-jobs) or a function asked per tenant (/mailbox-ingest, H1): then the
    // waits it answered are recorded, in order.
    runAll: (tick, list, pass, budgetMs, opts) => {
      const entry = { tick, budgetMs: typeof budgetMs === 'function' ? [] : budgetMs, tenants: list.map((t) => t.id) };
      mockWaits.push(entry);
      if (mockRunAllRejects.with) return Promise.reject(mockRunAllRejects.with);
      const given = typeof budgetMs !== 'function' ? budgetMs : (t, i, l) => { const ms = budgetMs(t, i, l); entry.budgetMs.push(ms); return ms; };
      return real.runAll(tick, list, pass, mockShrink.to || given, opts);
    },
  });
});

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const tenant = require('../lib/tenant');
const A = tenant.implicit();
const B = tenant.byId(2);
const HOST_B = 'tenant-two.test';

let app;
let server;
let base;

beforeAll(async () => {
  const hadGuards = global.__ycProcessGuards;
  global.__ycProcessGuards = true;             // server.js must not hang process handlers on jest
  const quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  const listen = jest.spyOn(express.application, 'listen').mockImplementation(function captureApp() { app = this; return { close() {} }; });
  const firmConfig = require('../lib/firmConfig');
  firmConfig._test({ viaTenantDb: true });
  firmConfig._test({ tenant: B, db: mockSecondDb });
  require('../lib/publicHosts')._test({ viaTenantDb: true });
  require('../lib/publicHosts')._test({ tenant: B, db: mockSecondDb });
  require('../lib/appBuild')._test({ viaPlatformDb: true });
  try {
    require('../server.js');
  } finally {
    listen.mockRestore();
    quiet.forEach((s) => s.mockRestore());
    global.__ycProcessGuards = hadGuards;
  }
  await firmConfig.prime(A);
  await firmConfig.prime(B);
  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
}, 60000);

afterAll((done) => {
  for (const p of [mockDb, mockSecondDb]) if (p.release) p.release();
  if (!server) return done();
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(() => done());
});

let quiet;
beforeEach(() => {
  quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  for (const p of [mockDb, mockSecondDb]) { p.queries.length = 0; p.claim = 'ok'; p.ingest = 'ok'; }
  mockOrder.length = 0; mockDrained.length = 0; mockIngest.length = 0; mockAlerts.length = 0; mockWaits.length = 0;
  mockShrink.to = null;
  mockRunAllRejects.with = null;
  require('../lib/tickFanOut')._test({ resetFailures: true });
  delete process.env.MAILBOX_INGEST_BUDGET_MS;
  require('../routes/mailboxIngest')._resetStaffThrottle();
});
afterEach(() => { quiet.forEach((s) => s.mockRestore()); });

/** POST path on host (null = the implicit tenant's) with headers; → { status, body }. */
async function post(pathname, { host = null, headers = {} } = {}) {
  const res = await fetch(base + pathname, {
    method: 'POST',
    headers: { ...(host ? { 'x-original-host': host } : {}), ...headers },
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch (_) { body = text; }
  return { status: res.status, body, text };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));     // fire-and-forget audit inserts land
const taskHeaders = (t, key) => ({ 'x-api-key': key, 'x-yc-task-tenant': String(t.id) });
const rowWork = (pool) => pool.queries.filter((q) => /scheduled_jobs|domain_event_queue|hook_executions|workflow_executions|client_upload_batches/.test(q.sql));
const jobClaims = (pool, id) => pool.queries.filter((q) => /FROM scheduled_jobs/.test(q.sql) && JSON.stringify(q.params).includes(String(id)));
const mismatchAlerts = () => mockAlerts.filter((a) => a.o.kind === 'task_tenant_mismatch');
const staffToken = (t) => jwt.sign(require('../lib/tokenTenant').stamp({ sub: 6, username: 'IT', user_type: 1, user_auth: 'authorized', roles: 'staff', aud: 'staff' }, t), process.env.JWT_SECRET, { expiresIn: 600 });

test('the fixture: two registry tenants, each with its own handle and its own internal key', async () => {
  expect(tenant.all()).toEqual([A, B]);
  const { cfgFor } = require('../lib/firmConfig');
  expect(cfgFor(A, 'internal_api_key')).toBe(mockKeys.internalA);
  expect(cfgFor(B, 'internal_api_key')).toBe(mockKeys.internalB);
  // Each host accepts only its own tenant's key.
  expect((await post('/process-job/41', { headers: { 'x-api-key': mockKeys.internalB } })).status).toBe(401);
  expect((await post('/process-job/41', { host: HOST_B, headers: { 'x-api-key': mockKeys.internalA } })).status).toBe(401);
});

// ═════════════════════════════════════════════════════════════════════════
describe('doorbells — colliding id 41 in both tenants', () => {
  const HANDLERS = [
    ['job', '/process-job/41'],
    ['domain_event', '/process-domain-event/41'],
    ['hook_execution', '/process-hook-execution/41'],
  ];
  const touched = (kind, pool) => {
    if (kind === 'job') return jobClaims(pool, 41).length > 0;
    const lib = kind === 'domain_event' ? 'domainEventDrain' : 'hookDrain';
    return mockDrained.some((d) => d.lib === lib && d.fn === 'drainOne' && d.db === pool && d.id === 41);
  };

  describe.each(HANDLERS)('%s task', (kind, pathname) => {
    test.each([
      ['tenant one', A, null, () => mockDb, () => mockSecondDb, mockKeys.internalA],
      ['tenant two', B, HOST_B, () => mockSecondDb, () => mockDb, mockKeys.internalB],
    ])('%s\'s task on its own host runs on its own handle only', async (_l, t, host, own, other, key) => {
      const r = await post(pathname, { host, headers: taskHeaders(t, key) });
      expect(r.status).toBe(200);
      expect(r.body.refused).toBeUndefined();
      expect(touched(kind, own())).toBe(true);
      expect(touched(kind, other())).toBe(false);
      expect(rowWork(other())).toEqual([]);
      if (kind !== 'job') expect(mockDrained.filter((d) => d.fn === 'drainOne').map((d) => d.ambient)).toEqual([t]);
      expect(mismatchAlerts()).toEqual([]);
    });

    test.each([
      ['tenant one\'s task delivered to tenant two\'s host', A, HOST_B, mockKeys.internalB, 2, '1'],
      ['tenant two\'s task delivered to the implicit host', B, null, mockKeys.internalA, 1, '2'],
    ])('%s: touches NO row on either handle, 200 with a body that says so, ONE alert on the platform sink', async (_l, t, host, key, hostTenant, claimed) => {
      const r = await post(pathname, { host, headers: taskHeaders(t, key) });
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ processed: 0, results: [], refused: 'task_tenant_mismatch', reason: 'other_tenant' });
      await settle();
      expect(rowWork(mockDb)).toEqual([]);
      expect(rowWork(mockSecondDb)).toEqual([]);
      expect(mockDrained).toEqual([]);
      expect(mockOrder).toEqual([]);
      expect(mismatchAlerts()).toHaveLength(1);
      expect(mismatchAlerts()[0].db).toBe(mockDb);                              // the platform sink = the implicit tenant's handle
      expect(mismatchAlerts()[0].o).toEqual(expect.objectContaining({
        group_key: `task_tenant_mismatch:${kind}`, severity: 'error',
        context: { task_kind: kind, reason: 'other_tenant', task_tenant: claimed, host_tenant: hostTenant, path: pathname },
      }));
    });

    test('NO header: runs on the implicit tenant (a task from before T7); refused on tenant two', async () => {
      const onA = await post(pathname, { headers: { 'x-api-key': mockKeys.internalA } });
      expect(onA.status).toBe(200);
      expect(onA.body.refused).toBeUndefined();
      expect(touched(kind, mockDb)).toBe(true);
      expect(mismatchAlerts()).toEqual([]);

      mockDb.queries.length = 0; mockDrained.length = 0; mockOrder.length = 0;
      const onB = await post(pathname, { host: HOST_B, headers: { 'x-api-key': mockKeys.internalB } });
      expect(onB.status).toBe(200);
      expect(onB.body).toEqual({ processed: 0, results: [], refused: 'task_tenant_mismatch', reason: 'absent_on_named_tenant' });
      await settle();
      expect(rowWork(mockSecondDb)).toEqual([]);
      expect(mockDrained).toEqual([]);
      expect(mismatchAlerts()).toHaveLength(1);
    });

    test('a malformed header on its own host is refused; a bad key is still a 401 before the check; a bad id still a 400', async () => {
      const bad = await post(pathname, { host: HOST_B, headers: { 'x-api-key': mockKeys.internalB, 'x-yc-task-tenant': '2,2' } });
      expect(bad.body).toEqual({ processed: 0, results: [], refused: 'task_tenant_mismatch', reason: 'malformed' });
      expect(rowWork(mockSecondDb)).toEqual([]);
      mockAlerts.length = 0;
      const noKey = await post(pathname, { host: HOST_B, headers: { 'x-api-key': 'FAKE-wrong', 'x-yc-task-tenant': '1' } });   // secret-scan: allow
      expect(noKey.status).toBe(401);
      expect(mismatchAlerts()).toEqual([]);
      const badId = await post(pathname.replace('41', '0'), { host: HOST_B, headers: taskHeaders(A, mockKeys.internalB) });
      expect(badId.status).toBe(400);
      expect(mismatchAlerts()).toEqual([]);
    });
  });

  describe('hook_spool task (/internal/hook-replay)', () => {
    const body = () => {
      const spool_id = 'ab'.repeat(16);
      return JSON.stringify({ spool_id, slug: 'a-hook', input: { body: {}, headers: {}, meta: { spool_id } } });
    };
    const replay = (host, headers) => fetch(base + '/internal/hook-replay', {
      method: 'POST', body: body(), signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/json', ...(host ? { 'x-original-host': host } : {}), ...headers },
    }).then(async (res) => ({ status: res.status, body: await res.json() }));

    test('its own tenant\'s spooled event goes on to the replay, on that tenant\'s handle only', async () => {
      const r = await replay(HOST_B, taskHeaders(B, mockKeys.internalB));
      expect(r.status).toBe(200);
      expect(r.body.refused).toBeUndefined();
      expect(rowWork(mockSecondDb).length).toBeGreaterThan(0);                  // the idempotency read on hook_executions
      expect(rowWork(mockDb)).toEqual([]);
    });
    test('another tenant\'s, and a header-less one on tenant two: no row touched, 200, one alert each', async () => {
      const other = await replay(HOST_B, taskHeaders(A, mockKeys.internalB));
      expect(other).toEqual({ status: 200, body: { processed: 0, results: [], refused: 'task_tenant_mismatch', reason: 'other_tenant' } });
      const absent = await replay(HOST_B, { 'x-api-key': mockKeys.internalB });
      expect(absent.body.reason).toBe('absent_on_named_tenant');
      await settle();
      expect(rowWork(mockSecondDb)).toEqual([]);
      expect(rowWork(mockDb)).toEqual([]);
      expect(mismatchAlerts().map((a) => a.o.group_key)).toEqual(['task_tenant_mismatch:hook_spool', 'task_tenant_mismatch:hook_spool']);
    });
    test('header-less on the implicit tenant replays (the spool can hold a pre-T7 task for 31 days)', async () => {
      const r = await replay(null, { 'x-api-key': mockKeys.internalA });
      expect(r.body.refused).toBeUndefined();
      expect(rowWork(mockDb).length).toBeGreaterThan(0);
      expect(rowWork(mockSecondDb)).toEqual([]);
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════
describe('the /process-jobs tick', () => {
  const claims = () => mockOrder.filter((o) => o.step === 'claim').map((o) => o.pool);
  const sweeps = (pool) => mockDrained.filter((d) => d.db === pool).map((d) => `${d.lib}.${d.fn}`);
  const CHORES = ['domainEventDrain.sweepStale', 'domainEventDrain.drainBatch', 'hookDrain.sweepStale', 'hookDrain.drainBatch'];

  test.each([
    ['the internal key', () => mockKeys.internalA],
    ['a machine key holding tick.fanout', () => mockKeys.fanout],
  ])('implicit host, %s: BOTH tenants\' passes, in registry order, each on its own handle in its own ambient', async (_l, key) => {
    const r = await post('/process-jobs', { headers: { 'x-api-key': key() } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ processed: 0, results: [], tenants: [{ id: 1, ok: true, processed: 0 }, { id: 2, ok: true, processed: 0 }] });
    expect(claims()).toEqual(['main', 'second']);
    expect(mockOrder.map((o) => o.ambient)).toEqual([A, B]);
    expect(sweeps(mockDb)).toEqual(CHORES);
    expect(sweeps(mockSecondDb)).toEqual(CHORES);
    expect(mockDrained.filter((d) => d.db === mockDb).every((d) => d.ambient === A)).toBe(true);
    expect(mockDrained.filter((d) => d.db === mockSecondDb).every((d) => d.ambient === B)).toBe(true);
    // every chore of tenant one came before any of tenant two: one at a time
    expect(mockDrained.map((d) => d.db.__pool)).toEqual([...CHORES.map(() => 'main'), ...CHORES.map(() => 'second')]);
    await settle();
    // each tenant's heartbeat is stamped in its OWN database
    for (const p of [mockDb, mockSecondDb]) expect(p.queries.some((q) => /process_jobs_last_heartbeat_at/.test(q.sql))).toBe(true);
    expect(mockWaits).toEqual([{ tick: 'process-jobs', budgetMs: 240000, tenants: [1, 2] }]);
    expect(mockAlerts.filter((a) => /^tick_/.test(a.o.kind))).toEqual([]);
  });

  test('tenant ONE throws: tenant two still runs; the answer is today\'s 500 for the implicit tenant\'s failed claim', async () => {
    mockDb.claim = 'throw';
    const r = await post('/process-jobs', { headers: { 'x-api-key': mockKeys.internalA } });
    expect(claims()).toEqual(['main', 'second']);
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: 'Failed to claim jobs', code: 'ER_LOCK_DEADLOCK', detail: 'claim failed on main: row 41 is private' });
    const failed = mockAlerts.filter((a) => a.o.kind === 'tick_tenant_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0].db).toBe(mockDb);
    expect(failed[0].o.group_key).toBe('tick_tenant_failed:process-jobs:1');
    expect(failed[0].o.message).toContain('claim failed on main: row 41 is private');   // its own database: one row, the full text
  });

  test('tenant TWO throws: 200, the implicit tenant\'s result on top, a CODE under `tenants`, one alert — and nothing of tenant two\'s message', async () => {
    mockSecondDb.claim = 'throw';
    const r = await post('/process-jobs', { headers: { 'x-api-key': mockKeys.internalA } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ processed: 0, results: [], tenants: [{ id: 1, ok: true, processed: 0 }, { id: 2, ok: false, error: 'ER_LOCK_DEADLOCK' }] });
    expect(r.text).not.toMatch(/private|row 41|second/);
    const failed = mockAlerts.filter((a) => a.o.kind === 'tick_tenant_failed');
    // Two rows: the platform sink (= the implicit tenant's handle) gets a code; the text stays in tenant two's own database.
    expect(failed.map((a) => [a.o.group_key, a.db])).toEqual([['tick_tenant_failed:process-jobs:2', mockDb], ['tick_tenant_failed:process-jobs:2', mockSecondDb]]);
    expect(JSON.stringify(failed[0].o)).not.toMatch(/private|row 41|second|tenant-two/);
    expect(failed[0].o.context).toEqual({ tick: 'process-jobs', tenant_id: 2, code: 'ER_LOCK_DEADLOCK', timed_out: false, transient: false, consecutive: 1 });
    expect(failed[1].o.message).toContain('claim failed on second: row 41 is private');
  });

  test('tenant ONE hangs past its wait: tenant two still runs, and the tick answers', async () => {
    mockDb.claim = 'hang';
    mockShrink.to = 150;
    const r = await post('/process-jobs', { headers: { 'x-api-key': mockKeys.internalA } });
    expect(claims()).toEqual(['main', 'second']);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ processed: 0, results: [], tenants: [{ id: 1, ok: false, error: 'timeout' }, { id: 2, ok: true, processed: 0 }] });
    expect(mockWaits[0].budgetMs).toBe(240000);                                  // what the route asked for, before the test shortened it
    const failed = mockAlerts.filter((a) => a.o.kind === 'tick_tenant_failed');
    expect(failed.map((a) => [a.o.group_key, a.o.severity])).toEqual([['tick_tenant_failed:process-jobs:1', 'warning']]);
    mockDb.release();                                                            // the abandoned pass ends; nothing is left hanging
    mockDb.release = null;
    await settle();
  });

  test('tenant TWO\'s host: tenant two only — no fan-out, no `tenants` key, no timer asked for', async () => {
    const r = await post('/process-jobs', { host: HOST_B, headers: { 'x-api-key': mockKeys.internalB } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ processed: 0, results: [] });
    expect(claims()).toEqual(['second']);
    expect(rowWork(mockDb)).toEqual([]);
    expect(sweeps(mockDb)).toEqual([]);
    expect(mockWaits).toEqual([]);
  });

  test('a STAFF token on the implicit host: the implicit tenant only, and no alert', async () => {
    const r = await post('/process-jobs', { headers: { authorization: `Bearer ${staffToken(A)}` } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ processed: 0, results: [] });
    expect(claims()).toEqual(['main']);
    expect(rowWork(mockSecondDb)).toEqual([]);
    expect(mockWaits).toEqual([]);
    expect(mockAlerts.filter((a) => /^tick_/.test(a.o.kind))).toEqual([]);
  });

  test.each([
    ['an UNSCOPED (legacy) machine key', () => mockKeys.unscoped, 71],
    ['a machine key scoped to the route, without tick.fanout', () => mockKeys.routeOnly, 72],
  ])('%s on the implicit host: the implicit tenant only, and ONE tick_no_fanout alert', async (_l, key, keyId) => {
    const r = await post('/process-jobs', { headers: { 'x-api-key': key() } });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ processed: 0, results: [] });
    expect(claims()).toEqual(['main']);
    expect(rowWork(mockSecondDb)).toEqual([]);
    const noFan = mockAlerts.filter((a) => a.o.kind === 'tick_no_fanout');
    expect(noFan).toHaveLength(1);
    expect(noFan[0].db).toBe(mockDb);
    expect(noFan[0].o).toEqual(expect.objectContaining({ group_key: 'tick_no_fanout:process-jobs', severity: 'error', context: { tick: 'process-jobs', tenants: 2, key_id: keyId } }));
  });

  test('tick.fanout WITHOUT the route scope is locked out of its own route: 403, no pass at all (always grant the pair)', async () => {
    const r = await post('/process-jobs', { headers: { 'x-api-key': mockKeys.fanoutNoRoute } });
    expect(r.status).toBe(403);
    expect(claims()).toEqual([]);
    expect(mockDrained).toEqual([]);
  });
});

// ═════════════════════════════════════════════════════════════════════════
describe('a fan-out loop that REJECTS is answered, not left hanging (Express 4 answers nothing for a rejected async handler)', () => {
  test.each([
    ['/process-jobs', { error: 'Failed to claim jobs', code: null, detail: 'tickFanOut.runAll: budgetMs must answer a positive number for every tenant' }],
    ['/mailbox-ingest', { error: 'Mailbox ingest run failed', code: null, detail: 'tickFanOut.runAll: budgetMs must answer a positive number for every tenant' }],
  ])('%s: 500 in the route\'s own failure shape, logged', async (route, body) => {
    mockRunAllRejects.with = new TypeError('tickFanOut.runAll: budgetMs must answer a positive number for every tenant');
    const errs = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const r = await post(route, { headers: { 'x-api-key': mockKeys.fanout } });
      expect(r.status).toBe(500);
      expect(r.body).toEqual(body);
      expect(mockWaits).toHaveLength(1);                                         // the fan-out path, not the one-tenant one
      expect(errs.mock.calls.some((c) => /Claim failed|run failed/.test(String(c[0])))).toBe(true);
    } finally { errs.mockRestore(); }
  });
});

/** A share measured on a real clock: at most `figure`, and no more than `slack` ms under it. */
const near = (ms, figure, slack = 1000) => { expect(ms).toBeLessThanOrEqual(figure); expect(ms).toBeGreaterThan(figure - slack); };

describe('the /mailbox-ingest tick', () => {
  test('implicit host, the Scheduler\'s key: one run per tenant, in order, each on its own handle with its share of the budget', async () => {
    const r = await post('/mailbox-ingest', { headers: { 'x-api-key': mockKeys.fanout } });
    expect(r.status).toBe(200);
    expect(mockIngest.map((i) => i.db)).toEqual([mockDb, mockSecondDb]);
    expect(mockIngest.map((i) => i.ambient)).toEqual([A, B]);
    // The share rolls forward (H1; exact, on a fake clock, in tests/mailboxIngest.fanOutBudget.test.js): half for
    // the first, and for the second all that is left — the first run here took a moment of real time.
    // (a real clock: a share may be a few ms under its figure; `near` allows a second)
    near(mockIngest[0].opts.budgetMs, 50000);
    near(mockIngest[1].opts.budgetMs, 100000, 5000);
    expect(mockWaits).toEqual([{ tick: 'mailbox-ingest', budgetMs: [mockIngest[0].opts.budgetMs + 30000, mockIngest[1].opts.budgetMs + 30000], tenants: [1, 2] }]);
    expect(r.body).toEqual({
      skipped: false, mailboxes: 1, stored: 3, details: [{ mailbox: 'main inbox' }], durationMs: 1,
      tenants: [{ id: 1, ok: true, skipped: false, stored: 3 }, { id: 2, ok: true, skipped: false, stored: 5 }],
    });
    expect(r.text).not.toContain('second inbox');                                // tenant two's details stay home
  });

  test('the share is of the run\'s OWN budget: MAILBOX_INGEST_BUDGET_MS is honoured, and the floor is 20 s', async () => {
    process.env.MAILBOX_INGEST_BUDGET_MS = '60000';
    await post('/mailbox-ingest', { headers: { 'x-api-key': mockKeys.fanout } });
    near(mockIngest[0].opts.budgetMs, 30000);
    near(mockIngest[1].opts.budgetMs, 60000, 5000);
    expect(mockWaits[0].budgetMs).toEqual([mockIngest[0].opts.budgetMs + 30000, mockIngest[1].opts.budgetMs + 30000]);
    process.env.MAILBOX_INGEST_BUDGET_MS = '30000'; mockIngest.length = 0; mockWaits.length = 0;
    await post('/mailbox-ingest', { headers: { 'x-api-key': mockKeys.fanout } });
    expect(mockIngest[0].opts).toEqual({ budgetMs: 20000 });                     // 15 s would be the half: the floor
    near(mockIngest[1].opts.budgetMs, 30000, 5000);
    expect(mockWaits[0].budgetMs[0]).toBe(50000);
  });

  test('tenant two\'s run throws: 200, the implicit tenant\'s summary, a code for tenant two; tenant one\'s throwing is today\'s 500 and tenant two still ran', async () => {
    mockSecondDb.ingest = 'throw';
    const r = await post('/mailbox-ingest', { headers: { 'x-api-key': mockKeys.internalA } });
    expect(r.status).toBe(200);
    expect(r.body.tenants).toEqual([{ id: 1, ok: true, skipped: false, stored: 3 }, { id: 2, ok: false, error: 'EAUTH' }]);
    expect(r.text).not.toContain('secret@example.test');
    const failed = mockAlerts.filter((a) => a.o.kind === 'tick_tenant_failed');
    expect(failed.map((a) => [a.o.group_key, a.db])).toEqual([['tick_tenant_failed:mailbox-ingest:2', mockDb], ['tick_tenant_failed:mailbox-ingest:2', mockSecondDb]]);
    expect(JSON.stringify(failed[0].o)).not.toContain('secret@example.test');

    mockSecondDb.ingest = 'ok'; mockDb.ingest = 'throw'; mockIngest.length = 0;
    const r2 = await post('/mailbox-ingest', { headers: { 'x-api-key': mockKeys.internalA } });
    expect(r2.status).toBe(500);
    expect(r2.body).toEqual({ error: 'Mailbox ingest run failed', code: 'EAUTH', detail: 'IMAP login failed for secret@example.test' });
    expect(mockIngest.map((i) => i.db)).toEqual([mockDb, mockSecondDb]);
  });

  test('tenant two\'s host: tenant two only, the run\'s own default budget, today\'s body', async () => {
    const r = await post('/mailbox-ingest', { host: HOST_B, headers: { 'x-api-key': mockKeys.internalB } });
    expect(r.status).toBe(200);
    expect(mockIngest.map((i) => [i.db, i.opts])).toEqual([[mockSecondDb, undefined]]);
    expect(r.body).toEqual({ skipped: false, mailboxes: 1, stored: 5, details: [{ mailbox: 'second inbox' }], durationMs: 1 });
    expect(mockWaits).toEqual([]);
  });

  test('a STAFF Refresh on the implicit host never fans out; each tenant has its own throttle bucket', async () => {
    const asA = { headers: { authorization: `Bearer ${staffToken(A)}` } };
    const asB = { host: HOST_B, headers: { authorization: `Bearer ${staffToken(B)}` } };
    const first = await post('/mailbox-ingest', asA);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ skipped: false, mailboxes: 1, stored: 3, durationMs: 1 });   // counts only: not a superuser
    expect(mockIngest.map((i) => i.db)).toEqual([mockDb]);
    expect(mockWaits).toEqual([]);
    expect(mockAlerts.filter((a) => /^tick_/.test(a.o.kind))).toEqual([]);
    // tenant one's Refresh has spent tenant one's bucket — not tenant two's
    expect((await post('/mailbox-ingest', asA)).body).toEqual(expect.objectContaining({ throttled: true }));
    const onB = await post('/mailbox-ingest', asB);
    expect(onB.body.throttled).toBeUndefined();
    expect(mockIngest.map((i) => i.db)).toEqual([mockDb, mockSecondDb]);
    expect((await post('/mailbox-ingest', asB)).body).toEqual(expect.objectContaining({ throttled: true }));
  });

  test('an unscoped machine key on the implicit host: the implicit tenant only + one tick_no_fanout alert for THIS tick', async () => {
    const r = await post('/mailbox-ingest', { headers: { 'x-api-key': mockKeys.unscoped } });
    expect(r.status).toBe(200);
    expect(mockIngest.map((i) => i.db)).toEqual([mockDb]);
    expect(r.body.tenants).toBeUndefined();
    expect(mockAlerts.filter((a) => a.o.kind === 'tick_no_fanout').map((a) => a.o.group_key)).toEqual(['tick_no_fanout:mailbox-ingest']);
  });
});
