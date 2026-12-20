// tests/tenantTicks.oneTenant.test.js
//
/**
 * Tenancy T7 — with ONE registry tenant (production today) a tick is what it
 * was: the route runs one pass on the request's handle and answers that
 * pass's result, byte for byte. Pinned by running the same pass twice on
 * identical recording handles — once by calling runJobPass / runIngest
 * directly (what the route did before T7), once through the route's handler —
 * and comparing:
 *   - the statements each handle saw (same text, same params, same order);
 *   - the response body (deep-equal to the direct result; no `tenants` key);
 *   - the timers created (the same count: the fan-out's wait is never armed);
 *   - that lib/tickFanOut.runAll is not called and nothing is alerted.
 * For every caller kind: the internal key, an unscoped machine key, a machine
 * key holding tick.fanout, and a staff token. The 500 shape on a failed claim
 * is the same too.
 *
 * The task handlers with one tenant: a task with the tenant's header, and one
 * without any (every task in the queue at deploy time), both run.
 *
 * The handlers are called directly (no HTTP server, so no timers but the
 * code's own). No pool, no Google.
 *
 * Run: npx jest tests/tenantTicks.oneTenant.test.js
 */
'use strict';

const mockAlerts = [];
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(async (db, o) => { mockAlerts.push(o); return { id: null }; }) }));
const mockRunAll = jest.fn();
jest.mock('../lib/tickFanOut', () => {
  const real = jest.requireActual('../lib/tickFanOut');
  return Object.freeze({ ...real, runAll: (...a) => { mockRunAll(...a); return real.runAll(...a); } });
});
const mockIngestCalls = [];
jest.mock('../services/mailbox/mailboxIngestService', () => ({
  ...jest.requireActual('../services/mailbox/mailboxIngestService'),
  runIngest: jest.fn(async (db, opts) => {
    mockIngestCalls.push({ db, opts, args: opts === undefined ? 1 : 2 });
    await db.query('SELECT 1 FROM mailboxes');
    return { skipped: false, mailboxes: 2, stored: 4, details: [{ mailbox: 'inbox' }], durationMs: 7 };
  }),
}));
jest.mock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => next());      // the caller kind is set on req.auth by each test

const tenant = require('../lib/tenant');
const processJobs = require('../routes/process_jobs');
const mailboxIngest = require('../routes/mailboxIngest');
const { runIngest } = require('../services/mailbox/mailboxIngestService');

const A = tenant.implicit();

function recordingDb({ failClaim = false } = {}) {
  const db = {
    seen: [],
    query: async (sql, params = []) => {
      db.seen.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params: JSON.parse(JSON.stringify(params, (k, v) => (k === '0' && typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? '<now>' : v))) });
      if (/^SELECT user_auth, roles FROM users/.test(String(sql).trim())) return [[{ user_auth: 'authorized', roles: 'staff' }], []];
      return [[], []];
    },
    withTransaction: async (fn) => {
      db.seen.push({ sql: 'BEGIN', params: [] });
      if (failClaim) throw Object.assign(new Error('claim blew up'), { code: 'ER_LOCK_WAIT_TIMEOUT' });
      return fn(db);
    },
  };
  return db;
}

/** The last handler of the route registered for `method path` on a router. */
function handlerOf(router, routePath) {
  const layer = router.stack.find((l) => l.route && l.route.path === routePath);
  if (!layer) throw new Error('no route ' + routePath);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
function call(handler, req) {
  return new Promise((resolve, reject) => {
    const res = { statusCode: 200 };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (b) => { resolve({ status: res.statusCode, body: b }); return res; };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

const CALLERS = [
  ['the internal key', { type: 'api_key', key_label: 'internal' }],
  ['an unscoped machine key (the Scheduler\'s, today)', { type: 'api_key', key_id: 3, key_label: 'scheduler process-jobs', scopes: null }],
  ['a machine key holding tick.fanout', { type: 'api_key', key_id: 4, key_label: 's', scopes: ['route:/process-jobs', 'route:/mailbox-ingest', 'tick.fanout'] }],
  ['a staff token', { type: 'jwt', userId: 6, username: 'IT' }],
];

let quiet, timers;
beforeEach(() => {
  mockAlerts.length = 0; mockRunAll.mockClear(); mockIngestCalls.length = 0; runIngest.mockClear();
  mailboxIngest._resetStaffThrottle();
  quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  timers = jest.spyOn(global, 'setTimeout');
});
afterEach(() => { quiet.forEach((s) => s.mockRestore()); timers.mockRestore(); });

test('the fixture: one tenant in the registry', () => {
  expect(tenant.all()).toEqual([A]);
});

describe.each(CALLERS)('/process-jobs with one tenant — %s', (_label, auth) => {
  test.each([
    ['with the tenant on the request (server.js)', () => ({ tenant: A })],
    ['with no tenant on the request (a bare router)', () => ({})],
  ])('%s: the same statements, the same body, the same timers as the pass itself', async (_l, extra) => {
    const direct = recordingDb();
    const directOut = await processJobs.runJobPass(direct);
    await flush();
    const directTimers = timers.mock.calls.length;
    timers.mockClear();

    const viaRoute = recordingDb();
    const r = await call(handlerOf(processJobs, '/process-jobs'), { db: viaRoute, auth, headers: {}, path: '/process-jobs', ...extra() });
    await flush();

    expect(r.status).toBe(200);
    expect(r.body).toEqual(directOut);
    expect(JSON.stringify(r.body)).toBe(JSON.stringify(directOut));
    expect(Object.keys(r.body)).toEqual(['processed', 'results']);
    expect(viaRoute.seen).toEqual(direct.seen);
    expect(direct.seen.length).toBeGreaterThan(3);                     // the pass really ran: recovery, claim, heartbeat
    expect(timers.mock.calls.length).toBe(directTimers);
    expect(mockRunAll).not.toHaveBeenCalled();
    expect(mockAlerts).toEqual([]);
  });

  test('a failed claim is today\'s 500, with today\'s body', async () => {
    const r = await call(handlerOf(processJobs, '/process-jobs'), { db: recordingDb({ failClaim: true }), auth, headers: {}, tenant: A });
    expect(r).toEqual({ status: 500, body: { error: 'Failed to claim jobs', code: 'ER_LOCK_WAIT_TIMEOUT', detail: 'claim blew up' } });
    expect(mockRunAll).not.toHaveBeenCalled();
  });
});

describe.each(CALLERS)('/mailbox-ingest with one tenant — %s', (_label, auth) => {
  test('one run on the request\'s handle, called with the handle ALONE (the run\'s own budget), no fan-out, no timer', async () => {
    const db = recordingDb();
    const r = await call(handlerOf(mailboxIngest, '/mailbox-ingest'), { db, auth, headers: {}, tenant: A });
    expect(r.status).toBe(200);
    expect(mockIngestCalls).toEqual([{ db, opts: undefined, args: 1 }]);
    expect(runIngest.mock.calls[0]).toHaveLength(1);
    const full = { skipped: false, mailboxes: 2, stored: 4, details: [{ mailbox: 'inbox' }], durationMs: 7 };
    // a staff caller who is not a superuser gets the counts only — as before
    expect(r.body).toEqual(auth.type === 'jwt' ? { skipped: false, mailboxes: 2, stored: 4, durationMs: 7 } : full);
    expect(r.body.tenants).toBeUndefined();
    expect(timers).not.toHaveBeenCalled();
    expect(mockRunAll).not.toHaveBeenCalled();
    expect(mockAlerts).toEqual([]);
  });
});

test('/mailbox-ingest: the staff throttle still holds within the tenant (second Refresh inside the window is skipped)', async () => {
  const auth = { type: 'jwt', userId: 6, username: 'IT' };
  const h = handlerOf(mailboxIngest, '/mailbox-ingest');
  await call(h, { db: recordingDb(), auth, headers: {}, tenant: A });
  const second = await call(h, { db: recordingDb(), auth, headers: {}, tenant: A });
  expect(second.body).toEqual({ skipped: true, throttled: true, reason: 'a staff-triggered check ran moments ago' });
  expect(mockIngestCalls).toHaveLength(1);
  // the Scheduler's key is never throttled
  const key = await call(h, { db: recordingDb(), auth: { type: 'api_key', key_label: 'internal' }, headers: {}, tenant: A });
  expect(key.body.throttled).toBeUndefined();
});

describe('the task handlers with one tenant', () => {
  test.each([
    ['with the tenant\'s header (a task created after T7)', { 'x-yc-task-tenant': '1' }],
    ['with NO header (every task already in the queue at deploy)', {}],
  ])('POST /process-job/:id %s runs the targeted pass, exactly as a direct call does', async (_l, headers) => {
    const direct = recordingDb();
    const directOut = await processJobs.runJobPass(direct, { jobId: 41 });
    const viaRoute = recordingDb();
    const r = await call(handlerOf(processJobs, '/process-job/:id'), { db: viaRoute, params: { id: '41' }, headers, tenant: A, path: '/process-job/41' });
    expect(r).toEqual({ status: 200, body: directOut });
    expect(r.body).toEqual({ processed: 0, results: [{ id: 41, status: 'already_claimed' }] });
    expect(viaRoute.seen).toEqual(direct.seen);
    expect(mockAlerts).toEqual([]);
  });

  test('a header naming ANOTHER tenant is refused even with one tenant in the registry: no statement, 200, one alert', async () => {
    const db = recordingDb();
    const r = await call(handlerOf(processJobs, '/process-job/:id'), { db, params: { id: '41' }, headers: { 'x-yc-task-tenant': '2' }, tenant: A, path: '/process-job/41' });
    expect(r).toEqual({ status: 200, body: { processed: 0, results: [], refused: 'task_tenant_mismatch', reason: 'other_tenant' } });
    expect(db.seen).toEqual([]);
    expect(mockAlerts.map((o) => o.group_key)).toEqual(['task_tenant_mismatch:job']);
  });

  test('THE ROLLOUT MINUTE — a row rung twice (old name d-41-<due>, new name d-t1-41-<due>): the second delivery claims nothing and runs nothing', async () => {
    // The first delivery claimed the row (status running); the second finds no
    // claimable row under the same predicate and answers already_claimed.
    let claimable = true;
    const ran = [];
    const db = {
      query: async (sql, params = []) => {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        if (/^SELECT .* FROM scheduled_jobs WHERE id = \?/i.test(f) && /FOR UPDATE/i.test(f)) {
          expect(f).toContain("status = 'pending'");                    // the claim predicate is what makes the second a no-op
          if (!claimable) return [[], []];
          claimable = false;
          return [[{ id: 41, type: 'one_time', job_type: 'internal_function', data: '{}', attempts: 0, max_attempts: 1, name: 'x' }], []];
        }
        if (/^UPDATE scheduled_jobs SET status = 'running'/.test(f)) { ran.push(params); return [{ affectedRows: 1 }, []]; }
        return [[], []];
      },
      withTransaction: async (fn) => fn(db),
    };
    const h = handlerOf(processJobs, '/process-job/:id');
    await call(h, { db, params: { id: '41' }, headers: {}, tenant: A, path: '/process-job/41' });              // the old-format task
    const second = await call(h, { db, params: { id: '41' }, headers: { 'x-yc-task-tenant': '1' }, tenant: A, path: '/process-job/41' });
    expect(second).toEqual({ status: 200, body: { processed: 0, results: [{ id: 41, status: 'already_claimed' }] } });
    expect(ran).toHaveLength(1);                                         // claimed exactly once
  });
});
