// tests/mailboxIngest.fanOutBudget.test.js
//
// Tenancy H1: the /mailbox-ingest tick's budget ROLLS FORWARD. Shared out up
// front (a third each with three tenants), the firm that runs last got a
// third of the run budget while the two tenants before it, with no mailboxes,
// returned at once and used none. Now each tenant's share is worked out when
// its turn starts: what is left of the budget over the tenants still to run,
// never under the minimum.
//
// The route's real handler and the real lib/tickFanOut.js loop, on a registry
// of THREE tenants; runIngest is a recorder that says how long each run took
// by moving a fake clock (jest's: Date.now and the loop's timer are both
// faked). Nothing here waits in wall clock, and every wait there is is the
// loop's own bounded one. No pool module is loaded: the three are mocked to
// throw.
'use strict';

jest.mock('../startup/db', () => { throw new Error('the main pool is not part of this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('the read-only pool is not part of this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('the report pool is not part of this suite'); });
jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
const mockAlerts = [];
jest.mock('../lib/alerting', () => ({ alert: jest.fn((db, o) => { mockAlerts.push(o); }) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ name: 'sink' }), isSinkOwner: (t) => t === require('../lib/tenant').implicit() }));
jest.mock('../lib/tenantDb', () => ({
  ...jest.requireActual('../lib/tenantDb'),
  getDb: (t) => ({ tenantId: t.id }),
}));
jest.mock('../lib/firmConfig', () => ({
  ...jest.requireActual('../lib/firmConfig'),
  loadedWithin: jest.fn(async () => {}),            // another tenant's settings: read, at once
}));
// What each tenant's run does, by tenant id: { takes: ms the run lasts (the clock moves), hang: never answers }.
const mockRuns = { plan: {}, calls: [] };
jest.mock('../services/mailbox/mailboxIngestService', () => ({
  ...jest.requireActual('../services/mailbox/mailboxIngestService'),
  runIngest: jest.fn((db, opts) => {
    const how = mockRuns.plan[db.tenantId] || {};
    mockRuns.calls.push({ tenant: db.tenantId, budgetMs: opts && opts.budgetMs, at: Date.now() });
    if (how.hang) return new Promise(() => {});
    if (how.takes) jest.setSystemTime(Date.now() + how.takes);
    return Promise.resolve({ skipped: false, stored: db.tenantId });
  }),
}));
const mockWaits = [];
jest.mock('../lib/tickFanOut', () => {
  const real = jest.requireActual('../lib/tickFanOut');
  return Object.freeze({
    ...real,
    runAll: (tick, list, pass, budget, opts) => real.runAll(tick, list, pass, typeof budget !== 'function' ? budget : (t, i, l) => {
      const ms = budget(t, i, l);
      mockWaits.push({ tenant: t.id, waitMs: ms });
      return ms;
    }, opts),
  });
});

const tenant = require('../lib/tenant');
const router = require('../routes/mailboxIngest');

const A = tenant.implicit();
const ID2 = A.id + 1;
const ID3 = A.id + 2;
tenant._test({ add: { id: ID2, slug: 'tenant-two' } });
tenant._test({ add: { id: ID3, slug: 'tenant-three' } });
const INTERNAL = { type: 'api_key', key_label: 'internal' };
const T0 = new Date('2026-12-30T12:00:00.000Z').getTime();
const { FANOUT_BUDGET_MIN_MS: MIN, FANOUT_GRACE_MS: GRACE } = router._fanOutLimits;

const handler = (() => {
  const layer = router.stack.find((l) => l.route && l.route.path === '/mailbox-ingest');
  return layer.route.stack[layer.route.stack.length - 1].handle;
})();

/** One Scheduler tick on the platform's host. Resolves with { status, body } once the handler has answered. */
function tick() {
  let status = 200;
  return new Promise((resolve, reject) => {
    const res = { status(c) { status = c; return res; }, json(body) { resolve({ status, body }); return res; } };
    Promise.resolve(handler({ tenant: A, auth: INTERNAL, db: { tenantId: 'req.db must not be used' } }, res)).catch(reject);
  });
}
const budgets = () => mockRuns.calls.map((c) => c.budgetMs);
const waits = () => mockWaits.map((w) => w.waitMs);

let errSpy, kept;
beforeEach(() => {
  kept = process.env.MAILBOX_INGEST_BUDGET_MS;
  delete process.env.MAILBOX_INGEST_BUDGET_MS;
  mockRuns.plan = {}; mockRuns.calls.length = 0; mockWaits.length = 0; mockAlerts.length = 0;
  require('../lib/tickFanOut')._test({ resetFailures: true });
  jest.useFakeTimers({ now: T0 });
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  if (kept === undefined) delete process.env.MAILBOX_INGEST_BUDGET_MS; else process.env.MAILBOX_INGEST_BUDGET_MS = kept;
  errSpy.mockRestore();
  jest.useRealTimers();
});

test('the fixture: three live tenants, the implicit one first, and the route\'s limits are 20 s and 30 s', () => {
  expect(tenant.active().map((t) => t.id)).toEqual([A.id, ID2, ID3]);
  expect([MIN, GRACE]).toEqual([20000, 30000]);
  expect(typeof handler).toBe('function');
});

describe('three tenants, the default 100 s budget', () => {
  test('the first two finish at once: the THIRD gets the whole budget (shared up front it got a third)', async () => {
    const r = await tick();
    expect(r.status).toBe(200);
    expect(mockRuns.calls.map((c) => c.tenant)).toEqual([A.id, ID2, ID3]);
    expect(budgets()).toEqual([33333, 50000, 100000]);
    expect(waits()).toEqual([33333 + GRACE, 50000 + GRACE, 100000 + GRACE]);
    expect(r.body.tenants).toEqual([
      { id: A.id, ok: true, skipped: false, stored: A.id }, { id: ID2, ok: true, skipped: false, stored: ID2 }, { id: ID3, ok: true, skipped: false, stored: ID3 },
    ]);
    expect(jest.getTimerCount()).toBe(0);
  });

  test('the first two take 10 s and 5 s: each later share is what is LEFT over the tenants left', async () => {
    mockRuns.plan = { [A.id]: { takes: 10000 }, [ID2]: { takes: 5000 } };
    await tick();
    expect(budgets()).toEqual([33333, 45000, 85000]);            // 100/3; (100-10)/2; 100-10-5
    expect(waits()).toEqual([33333 + GRACE, 45000 + GRACE, 85000 + GRACE]);
    expect(mockRuns.calls.map((c) => c.at - T0)).toEqual([0, 10000, 15000]);
  });

  test('every run uses its whole share: the shares add up to the budget, as before', async () => {
    mockRuns.plan = { [A.id]: { takes: 33333 }, [ID2]: { takes: 33333 }, [ID3]: { takes: 33334 } };
    await tick();
    expect(budgets()).toEqual([33333, 33333, 33334]);
    expect(Date.now() - T0).toBe(100000);
  });

  test('little or NOTHING left: a share is never under the minimum', async () => {
    mockRuns.plan = { [A.id]: { takes: 33333 }, [ID2]: { takes: 60000 } };      // the second overran its 33 s share (inside its wait)
    await tick();
    expect(budgets()).toEqual([33333, 33333, MIN]);                 // 6667 ms left → the floor
    mockRuns.calls.length = 0; mockWaits.length = 0;
    jest.setSystemTime(T0);
    mockRuns.plan = { [A.id]: { takes: 60000 }, [ID2]: { takes: 60000 } };      // more than the whole budget gone
    await tick();
    expect(budgets()).toEqual([33333, MIN, MIN]);
    expect(waits()).toEqual([33333 + GRACE, MIN + GRACE, MIN + GRACE]);
  });

  test('a run that never stops: the tick waits its share plus 30 s, goes on, and the time it took comes off the others', async () => {
    mockRuns.plan = { [A.id]: { hang: true } };
    const p = tick();
    await jest.advanceTimersByTimeAsync(33333 + GRACE - 1);
    expect(mockRuns.calls.map((c) => c.tenant)).toEqual([A.id]);    // one ms short of the wait
    await jest.advanceTimersByTimeAsync(1);
    const r = await p;
    expect(mockRuns.calls.map((c) => c.tenant)).toEqual([A.id, ID2, ID3]);
    expect(budgets()).toEqual([33333, MIN, 36667]);                 // (100000 - 63333) / 2 = 18333 → the floor; then all that is left
    expect(r.body).toMatchObject({ skipped: true, reason: 'the run outlasted its wait' });
    expect(r.body.tenants[0]).toEqual({ id: A.id, ok: false, error: 'timeout' });
    expect(mockAlerts.map((a) => [a.kind, a.severity])).toEqual([['tick_tenant_failed', 'warning']]);
    expect(jest.getTimerCount()).toBe(0);
  });
});

test('the budget shared is the run\'s OWN (MAILBOX_INGEST_BUDGET_MS), read once per tick', async () => {
  process.env.MAILBOX_INGEST_BUDGET_MS = '240000';
  mockRuns.plan = { [A.id]: { takes: 1000 } };
  await tick();
  expect(budgets()).toEqual([80000, 119500, 239000]);
});

describe('tenantBudgetMs(remaining, tenantsLeft)', () => {
  const share = router._tenantBudgetMs;
  test('what is left over who is left, floored to a whole ms; never under the minimum; nonsense in is the minimum out', () => {
    expect(share(100000, 3)).toBe(33333);
    expect(share(100000, 1)).toBe(100000);
    expect(share(59999, 3)).toBe(MIN);
    expect(share(60003, 3)).toBe(20001);
    expect(share(0, 2)).toBe(MIN);
    expect(share(-5000, 1)).toBe(MIN);
    expect(share(100000, 0)).toBe(100000);          // "nobody left" cannot divide by zero
  });

  // The whole-tick bound of the up-front split, kept: budget (or the minimum for everyone, when that is more) + 30 s
  // per tenant. Every way three kinds of run can follow each other — at once, exactly its share, its whole wait.
  test('the whole tick is still bounded by max(budget, 20 s x tenants) + 30 s per tenant, whatever each run does', () => {
    let worstSeen = 0;
    let cases = 0;
    for (const total of [30000, 60000, 100000, 240000]) {
      for (let n = 1; n <= 5; n += 1) {
        const bound = Math.max(total, MIN * n) + GRACE * n;
        for (let pattern = 0; pattern < 3 ** n; pattern += 1) {
          let elapsed = 0;
          for (let i = 0, p = pattern; i < n; i += 1, p = Math.floor(p / 3)) {
            const s = share(total - elapsed, n - i);
            elapsed += [0, s, s + GRACE][p % 3];
          }
          cases += 1;
          worstSeen = Math.max(worstSeen, elapsed / bound);
          if (elapsed > bound) throw new Error(`budget ${total}, ${n} tenants, pattern ${pattern}: ${elapsed} ms > ${bound} ms`);
        }
      }
    }
    expect(cases).toBe(4 * (3 + 9 + 27 + 81 + 243));
    expect(worstSeen).toBeLessThanOrEqual(1);
    expect(worstSeen).toBeGreaterThan(0.9);          // the bound is met, not merely far away
  });
});
