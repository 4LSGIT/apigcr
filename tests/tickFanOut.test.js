// tests/tickFanOut.test.js
//
/**
 * Tenancy T7 — lib/tickFanOut.js: a Scheduler tick runs for every tenant.
 *
 *  1. plan(): who fans out. One tenant → null and nothing else is looked at
 *     (not the request's tenant, not its auth). Two tenants: only the
 *     implicit tenant's host, only an API-key caller that is the internal key
 *     or a machine key holding `tick.fanout`. A staff token never. A machine
 *     key without the scope — NULL-scope included — does not, and that raises
 *     ONE grouped alert per tick name (tick_no_fanout); a staff token raises
 *     none.
 *  2. runAll(): registry order, one at a time, each inside its own tenant's
 *     ambient on the handle the LOOP got for it; a throw, a handle that cannot
 *     be had and a pass that outlasts its wait are each caught and alerted
 *     (tick_tenant_failed, grouped by tick and tenant) and do not stop the
 *     next; every timer it starts is cleared; it never rejects.
 *     T8d-3 — SETTINGS FIRST: for a tenant other than the implicit one the
 *     loop takes the handle, awaits that tenant's settings (lib/firmConfig is
 *     real here; its seam injects tenant two's handle), then calls the pass;
 *     settings that cannot be read SKIP the tenant (TENANT_SETTINGS_NOT_LOADED)
 *     and the pass is never called, not even late.
 *  3. summary(): an error is a code, never a message.
 *  4. The scope: lib/capabilities MACHINE_KEY_SCOPES — explicit, machine keys
 *     only, never a child's.
 *
 * Every wait is bounded by fake timers or by a pass the test itself releases.
 * No pool, no Google: lib/alerting and lib/platformDb are mocks.
 *
 * Run: npx jest tests/tickFanOut.test.js
 */
'use strict';

const mockAlerts = [];
const mockSink = { name: 'platform-sink' };
jest.mock('../lib/alerting', () => ({ alert: jest.fn((db, o) => { mockAlerts.push({ db, o }); }) }));
jest.mock('../lib/platformDb', () => ({ platformDb: jest.fn(() => mockSink), isSinkOwner: (t) => t === require('../lib/tenant').implicit() }));

const tenant = require('../lib/tenant');
const tickFanOut = require('../lib/tickFanOut');
const firmConfig = require('../lib/firmConfig');
const caps = require('../lib/capabilities');

const A = tenant.implicit();
const INTERNAL = { type: 'api_key', key_label: 'internal' };
const SCOPED = { type: 'api_key', key_id: 7, key_label: 'scheduler process-jobs', scopes: ['route:/process-jobs', 'tick.fanout'] };
const UNSCOPED_NULL = { type: 'api_key', key_id: 8, key_label: 'scheduler process-jobs', scopes: null };
const ROUTE_ONLY = { type: 'api_key', key_id: 9, key_label: 'scheduler', scopes: ['route:/process-jobs'] };
const STAFF = { type: 'jwt', userId: 6, username: 'it' };

let errSpy;
beforeEach(() => { mockAlerts.length = 0; tickFanOut._test({ resetFailures: true }); errSpy = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { errSpy.mockRestore(); jest.useRealTimers(); });

describe('one tenant in the registry', () => {
  test('plan() is null for every caller and reads NOTHING of the request', () => {
    expect(tenant.all()).toEqual([A]);
    const trap = new Proxy({}, { get(_t, prop) { throw new Error(`plan() read req.${String(prop)} with one tenant`); } });
    expect(tickFanOut.plan(trap, 'process-jobs')).toBeNull();
    for (const auth of [INTERNAL, SCOPED, UNSCOPED_NULL, STAFF]) expect(tickFanOut.plan({ tenant: A, auth }, 'process-jobs')).toBeNull();
    expect(mockAlerts).toEqual([]);
  });
});

describe('two tenants in the registry', () => {
  let B;
  // T8d-3: the loop reads another tenant's settings before its pass. B's are here, read once
  // (a working handle); the "SETTINGS FIRST" block below resets them and breaks the handle.
  const settingsB = { mode: 'ok', calls: 0, pending: null };
  settingsB.query = () => {
    settingsB.calls += 1;
    if (settingsB.mode === 'ok') return Promise.resolve([[]]);
    if (settingsB.mode === 'hang') return new Promise((resolve, reject) => { settingsB.pending = { resolve, reject }; });
    return Promise.reject(Object.assign(new Error("Access denied for user 'acct_sentinel_app'@'10.9.8.7'"), { code: settingsB.mode }));
  };
  beforeAll(() => {
    B = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    firmConfig._test({ db: settingsB, tenant: B });
  });

  describe('plan() — who fans out', () => {
    test.each([
      ['the internal key', INTERNAL],
      ['a machine key holding tick.fanout', SCOPED],
    ])('%s, on the implicit tenant → every registry tenant, in order; no alert', (_l, auth) => {
      expect(tickFanOut.plan({ tenant: A, auth }, 'process-jobs')).toEqual([A, B]);
      expect(tickFanOut.mayFanOut({ tenant: A, auth })).toBe(true);
      expect(mockAlerts).toEqual([]);
    });

    test.each([
      ['the internal key', INTERNAL],
      ['a machine key holding tick.fanout', SCOPED],
      ['a staff token', STAFF],
      ['an unscoped machine key', UNSCOPED_NULL],
    ])('%s, on tenant TWO\'s host → null (its own tenant only), and no alert', (_l, auth) => {
      expect(tickFanOut.plan({ tenant: B, auth }, 'process-jobs')).toBeNull();
      expect(tickFanOut.mayFanOut({ tenant: B, auth })).toBe(false);
      expect(mockAlerts).toEqual([]);
    });

    test('a staff token on the implicit tenant → null, and NO alert (Refresh is not the Scheduler)', () => {
      expect(tickFanOut.plan({ tenant: A, auth: STAFF }, 'mailbox-ingest')).toBeNull();
      expect(tickFanOut.mayFanOut({ tenant: A, auth: STAFF })).toBe(false);
      expect(mockAlerts).toEqual([]);
    });

    test.each([
      ['a NULL-scope (legacy) machine key', UNSCOPED_NULL],
      ['a machine key scoped to the route only', ROUTE_ONLY],
      ['a machine key with a malformed scopes value', { type: 'api_key', key_id: 3, key_label: 'x', scopes: 'tick.fanout' }],
      ['a key LABELLED internal that has a key id', { type: 'api_key', key_id: 4, key_label: 'internal', scopes: null }],
    ])('%s on the implicit tenant → null, and ONE tick_no_fanout alert grouped by the tick', (_l, auth) => {
      expect(tickFanOut.plan({ tenant: A, auth }, 'process-jobs')).toBeNull();
      expect(tickFanOut.mayFanOut({ tenant: A, auth })).toBe(false);
      expect(mockAlerts).toHaveLength(1);
      expect(mockAlerts[0].db).toBe(mockSink);
      expect(mockAlerts[0].o).toEqual(expect.objectContaining({
        source: 'app', kind: 'tick_no_fanout', group_key: 'tick_no_fanout:process-jobs', severity: 'error',
        context: { tick: 'process-jobs', tenants: 2, key_id: auth.key_id },
      }));
    });

    test('the alert groups per TICK, not per call: every minute folds into one', () => {
      for (let i = 0; i < 3; i++) tickFanOut.plan({ tenant: A, auth: UNSCOPED_NULL }, 'process-jobs');
      tickFanOut.plan({ tenant: A, auth: UNSCOPED_NULL }, 'mailbox-ingest');
      expect(mockAlerts.map((a) => a.o.group_key)).toEqual([
        'tick_no_fanout:process-jobs', 'tick_no_fanout:process-jobs', 'tick_no_fanout:process-jobs', 'tick_no_fanout:mailbox-ingest',
      ]);
    });

    test('T8a: a SUSPENDED tenant is live but not fanned out to — its jobs do not run; active again, it is', () => {
      tenant._test({ setRecord: [B, { status: 'suspended' }] });
      try {
        expect(tenant.all()).toEqual([A, B]);
        expect(tickFanOut.plan({ tenant: A, auth: INTERNAL }, 'process-jobs')).toEqual([A]);
        expect(tickFanOut.plan({ tenant: A, auth: SCOPED }, 'process-jobs')).toEqual([A]);
        // still two live tenants: a key that may not fan out is still the alert
        expect(tickFanOut.plan({ tenant: A, auth: ROUTE_ONLY }, 'process-jobs')).toBeNull();
        expect(mockAlerts.map((a) => a.o.context.tenants)).toEqual([2]);
      } finally {
        tenant._test({ setRecord: [B, { status: 'active' }] });
      }
      expect(tickFanOut.plan({ tenant: A, auth: INTERNAL }, 'process-jobs')).toEqual([A, B]);
    });

    test('no auth at all, or a request with no tenant → null, no alert, no throw', () => {
      expect(tickFanOut.plan({ tenant: A }, 'process-jobs')).toBeNull();
      expect(tickFanOut.plan({ auth: INTERNAL }, 'process-jobs')).toBeNull();     // two tenants: no jest allowance
      expect(tickFanOut.mayFanOut(undefined)).toBe(false);
      expect(mockAlerts).toEqual([]);
    });

    test('an alert that cannot be raised does not change the answer', () => {
      require('../lib/platformDb').platformDb.mockImplementationOnce(() => { throw new Error('no sink'); });
      expect(tickFanOut.plan({ tenant: A, auth: UNSCOPED_NULL }, 'process-jobs')).toBeNull();
      expect(errSpy.mock.calls.join(' ')).toContain('could not raise the no-fan-out alert');
    });
  });

  describe('runAll()', () => {
    const handles = () => { const m = new Map([[A, { name: 'db-A' }], [B, { name: 'db-B' }]]); return { m, getDb: (t) => m.get(t) }; };

    test('registry order, ONE AT A TIME, each in its own ambient on the handle the loop got for it', async () => {
      const { m, getDb } = handles();
      const seen = [];
      let running = 0;
      const pass = async (t, db) => {
        running++;
        seen.push({ t, db, ambientAtStart: tenant.current(), overlapped: running > 1 });
        await new Promise((r) => setImmediate(r));
        seen[seen.length - 1].ambientAfterAwait = tenant.current();
        running--;
        return { processed: t.id * 10 };
      };
      const out = await tickFanOut.runAll('process-jobs', [A, B], pass, 5000, { getDb });
      expect(seen.map((s) => s.t)).toEqual([A, B]);
      expect(seen.map((s) => s.db)).toEqual([m.get(A), m.get(B)]);
      expect(seen.map((s) => s.ambientAtStart)).toEqual([A, B]);
      expect(seen.map((s) => s.ambientAfterAwait)).toEqual([A, B]);
      expect(seen.map((s) => s.overlapped)).toEqual([false, false]);
      expect(out).toEqual([{ of: A, ok: true, value: { processed: 10 } }, { of: B, ok: true, value: { processed: 20 } }]);
      expect(tenant.current()).toBeNull();
      expect(mockAlerts).toEqual([]);
    });

    test('tenant ONE throws → caught, alerted by tick and tenant, and tenant two still runs', async () => {
      const { getDb } = handles();
      const ran = [];
      const boom = Object.assign(new Error('Deadlock found — row 41 of firm one'), { code: 'ER_LOCK_DEADLOCK' });
      const out = await tickFanOut.runAll('process-jobs', [A, B], async (t) => { ran.push(t); if (t === A) throw boom; return { processed: 3 }; }, 5000, { getDb });
      expect(ran).toEqual([A, B]);
      expect(out).toEqual([{ of: A, ok: false, error: boom }, { of: B, ok: true, value: { processed: 3 } }]);
      expect(mockAlerts).toHaveLength(1);
      expect(mockAlerts[0].db).toBe(mockSink);
      expect(mockAlerts[0].o).toEqual(expect.objectContaining({
        source: 'app', kind: 'tick_tenant_failed', group_key: 'tick_tenant_failed:process-jobs:1', severity: 'error',
        context: { tick: 'process-jobs', tenant_id: 1, code: 'ER_LOCK_DEADLOCK', timed_out: false, transient: false, consecutive: 1 },
      }));
      // The implicit tenant's own database IS the platform sink: ONE row, with the full text, as before.
      expect(mockAlerts[0].o.message).toContain('Deadlock found — row 41 of firm one');
    });

    test('a transient failure is a warning; a synchronous throw from the pass is caught like any other', async () => {
      const { getDb } = handles();
      const lost = Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
      const out = await tickFanOut.runAll('mailbox-ingest', [A, B], (t) => { if (t === B) throw lost; return Promise.resolve({}); }, 5000, { getDb });
      expect(out[1]).toEqual({ of: B, ok: false, error: lost });
      expect(mockAlerts).toHaveLength(2);                    // the platform's (a code) and tenant two's own (the text)
      expect(mockAlerts[0].o).toEqual(expect.objectContaining({ severity: 'warning', group_key: 'tick_tenant_failed:mailbox-ingest:2' }));
      expect(mockAlerts[0].o.context.transient).toBe(true);
    });

    test('ANOTHER tenant\'s failure: the platform sink gets a code, the tenant id and the tick — never the text; the text goes to that tenant\'s own database', async () => {
      const { getDb, m } = handles();
      const boom = Object.assign(new Error('Duplicate entry \'jane@example.test\' for key contacts.email'), { code: 'ER_DUP_ENTRY' });
      await tickFanOut.runAll('process-jobs', [A, B], async (t) => { if (t === B) throw boom; return {}; }, 5000, { getDb });
      expect(mockAlerts.map((a) => a.db)).toEqual([mockSink, m.get(B)]);
      const [platform, own] = mockAlerts.map((a) => a.o);
      expect(platform).toEqual({
        source: 'app', kind: 'tick_tenant_failed', group_key: 'tick_tenant_failed:process-jobs:2', severity: 'error',
        title: 'The process-jobs tick failed for tenant 2',
        message: 'ER_DUP_ENTRY. The text of the failure is in tenant 2\'s own alerts, not here.',
        context: { tick: 'process-jobs', tenant_id: 2, code: 'ER_DUP_ENTRY', timed_out: false, transient: false, consecutive: 1 },
      });
      expect(JSON.stringify(platform)).not.toMatch(/jane|Duplicate|contacts|tenant-two/);
      expect(own.message).toContain('Duplicate entry \'jane@example.test\'');
      expect(own).toEqual(expect.objectContaining({ kind: 'tick_tenant_failed', group_key: platform.group_key, severity: 'error', context: platform.context }));
    });

    test('that tenant\'s own alert is best effort: its handle missing, or its write failing, leaves the platform\'s alert and the loop alone', async () => {
      const boom = Object.assign(new Error('x'), { code: 'ER_X' });
      const noDb = Object.assign(new Error('no pool for tenant 2'), { code: 'TENANT_DB_UNAVAILABLE' });
      const out = await tickFanOut.runAll('process-jobs', [B, A], async (t) => { if (t === B) throw boom; return 1; }, 5000, { getDb: (t) => { if (t === B) throw noDb; return {}; } });
      expect(out.map((o) => o.ok)).toEqual([false, true]);
      expect(mockAlerts.map((a) => [a.db, a.o.context.code])).toEqual([[mockSink, 'TENANT_DB_UNAVAILABLE']]);
      expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('tenant 2\'s own alert for process-jobs could not be written: TENANT_DB_UNAVAILABLE');
      // …and a write that REJECTS is swallowed with a line (alert() is not awaited)
      mockAlerts.length = 0;
      const { alert } = require('../lib/alerting');
      const { getDb, m } = handles();
      alert.mockImplementationOnce((db, o) => { mockAlerts.push({ db, o }); })
        .mockImplementationOnce((db, o) => { mockAlerts.push({ db, o }); return Promise.reject(Object.assign(new Error('gone'), { code: 'ECONNREFUSED' })); });
      const unhandled = jest.fn();
      process.once('unhandledRejection', unhandled);
      const again = await tickFanOut.runAll('process-jobs', [B, A], async (t) => { if (t === B) throw boom; return 1; }, 5000, { getDb });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      process.removeListener('unhandledRejection', unhandled);
      expect(unhandled).not.toHaveBeenCalled();
      expect(again.map((o) => o.ok)).toEqual([false, true]);
      expect(mockAlerts.map((a) => a.db)).toEqual([mockSink, m.get(B)]);
      expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('tenant 2\'s own alert for process-jobs failed: ECONNREFUSED');
    });

    test('transient AND first → warning; the second in a row → error; a success in between starts over; counted per tick and per tenant', async () => {
      const { getDb } = handles();
      const lost = Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
      const failing = new Set([A]);
      const tick = (name = 'process-jobs') => tickFanOut.runAll(name, [A, B], async (t) => { if (failing.has(t)) throw lost; return {}; }, 5000, { getDb });
      const seen = () => mockAlerts.filter((a) => a.db === mockSink).map((a) => [a.o.group_key, a.o.severity, a.o.context.consecutive]);
      await tick(); await tick(); await tick();
      expect(seen()).toEqual([
        ['tick_tenant_failed:process-jobs:1', 'warning', 1],
        ['tick_tenant_failed:process-jobs:1', 'error', 2],
        ['tick_tenant_failed:process-jobs:1', 'error', 3],
      ]);
      mockAlerts.length = 0;
      await tick('mailbox-ingest');                           // another tick: its own count
      failing.add(B); await tick();                           // another tenant: its own count; A is at 4
      expect(seen()).toEqual([
        ['tick_tenant_failed:mailbox-ingest:1', 'warning', 1],
        ['tick_tenant_failed:process-jobs:1', 'error', 4],
        ['tick_tenant_failed:process-jobs:2', 'warning', 1],
      ]);
      mockAlerts.length = 0;
      failing.clear(); await tick();                          // both succeed
      failing.add(A); await tick();
      expect(seen()).toEqual([['tick_tenant_failed:process-jobs:1', 'warning', 1]]);
    });

    test('a timeout follows the same rule: the first is a warning, the second in a row an error', async () => {
      jest.useFakeTimers();
      const { getDb } = handles();
      const hang = (t) => (t === A ? new Promise(() => {}) : Promise.resolve({}));
      for (let i = 0; i < 2; i += 1) {
        const p = tickFanOut.runAll('process-jobs', [A, B], hang, 1000, { getDb });
        await jest.advanceTimersByTimeAsync(1000);
        await p;
      }
      expect(mockAlerts.map((a) => [a.o.severity, a.o.context.code, a.o.context.consecutive])).toEqual([['warning', 'timeout', 1], ['error', 'timeout', 2]]);
    });

    test('a tenant whose HANDLE cannot be had fails alone; the pass is never called for it', async () => {
      const called = [];
      const noDb = Object.assign(new Error('no pool for tenant 2'), { code: 'TENANT_DB_UNAVAILABLE' });
      const getDb = (t) => { if (t === A) throw noDb; return { name: 'db-B' }; };
      const out = await tickFanOut.runAll('process-jobs', [A, B], async (t) => { called.push(t); return { processed: 0 }; }, 5000, { getDb });
      expect(called).toEqual([B]);
      expect(out[0]).toEqual({ of: A, ok: false, error: noDb });
      expect(out[1].ok).toBe(true);
    });

    test('tenant ONE hangs past its wait → the loop stops waiting, alerts (a warning), runs tenant two; the hung pass is left running and its late rejection is swallowed', async () => {
      jest.useFakeTimers();
      const { getDb } = handles();
      let rejectA;
      const ran = [];
      const pass = (t) => {
        ran.push(t);
        if (t === A) return new Promise((_r, reject) => { rejectA = reject; });
        return Promise.resolve({ processed: 5 });
      };
      const p = tickFanOut.runAll('process-jobs', [A, B], pass, 240000, { getDb });
      await jest.advanceTimersByTimeAsync(239999);
      expect(ran).toEqual([A]);                              // still waiting, one ms short
      await jest.advanceTimersByTimeAsync(1);
      const out = await p;
      expect(ran).toEqual([A, B]);
      expect(out).toEqual([{ of: A, ok: false, timedOut: true }, { of: B, ok: true, value: { processed: 5 } }]);
      expect(mockAlerts).toHaveLength(1);
      expect(mockAlerts[0].o).toEqual(expect.objectContaining({
        kind: 'tick_tenant_failed', group_key: 'tick_tenant_failed:process-jobs:1', severity: 'warning',
        context: { tick: 'process-jobs', tenant_id: 1, code: 'timeout', timed_out: true, transient: true, consecutive: 1 },
      }));
      expect(jest.getTimerCount()).toBe(0);                  // nothing left ticking
      const unhandled = jest.fn();
      process.once('unhandledRejection', unhandled);
      rejectA(new Error('late failure of the abandoned pass'));
      jest.useRealTimers();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      process.removeListener('unhandledRejection', unhandled);
      expect(unhandled).not.toHaveBeenCalled();
    });

    test('a pass that finishes in time leaves no timer behind', async () => {
      jest.useFakeTimers();
      const { getDb } = handles();
      const out = await tickFanOut.runAll('process-jobs', [A, B], async () => ({ processed: 0 }), 240000, { getDb });
      expect(out.every((o) => o.ok)).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    });

    test('refuses a budget that is not a positive number (a wait with no bound)', async () => {
      for (const bad of [0, -1, NaN, Infinity, undefined, '1000']) {
        await expect(tickFanOut.runAll('process-jobs', [A], async () => 1, bad, { getDb: () => ({}) })).rejects.toThrow(TypeError);
        // before anything runs: with nobody to run for it is refused all the same
        await expect(tickFanOut.runAll('process-jobs', [], async () => 1, bad, { getDb: () => ({}) })).rejects.toThrow(/budgetMs must be a positive number$/);
      }
    });

    // H1: the budget may be a function, asked when each tenant's turn starts (routes/mailboxIngest.js rolls its budget forward).
    test('a FUNCTION budget is asked once per tenant, with (tenant, index, list), when that tenant\'s turn starts — not before', async () => {
      const { getDb } = handles();
      const events = [];
      const list = [A, B];
      const budget = jest.fn((t) => { events.push(`budget ${t.id}`); return 5000; });
      const out = await tickFanOut.runAll('mailbox-ingest', list, async (t) => { events.push(`pass ${t.id}`); await new Promise((r) => setImmediate(r)); events.push(`done ${t.id}`); return 1; }, budget, { getDb });
      expect(out.map((o) => o.ok)).toEqual([true, true]);
      expect(events).toEqual(['budget 1', 'pass 1', 'done 1', 'budget 2', 'pass 2', 'done 2']);
      expect(budget.mock.calls).toEqual([[A, 0, list], [B, 1, list]]);
    });

    test('a FUNCTION budget: each tenant is waited for ITS OWN time, and the log line says it', async () => {
      jest.useFakeTimers();
      const { getDb } = handles();
      const ran = [];
      const p = tickFanOut.runAll('mailbox-ingest', [A, B], (t) => { ran.push(t); return new Promise(() => {}); }, (t) => (t === A ? 1000 : 7000), { getDb });
      await jest.advanceTimersByTimeAsync(999);
      expect(ran).toEqual([A]);
      await jest.advanceTimersByTimeAsync(1);
      expect(ran).toEqual([A, B]);
      await jest.advanceTimersByTimeAsync(6999);
      let settled = false;
      p.then(() => { settled = true; });
      await jest.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);                           // B has 7 s, not A's one
      await jest.advanceTimersByTimeAsync(1);
      const out = await p;
      expect(out).toEqual([{ of: A, ok: false, timedOut: true }, { of: B, ok: false, timedOut: true }]);
      const lines = errSpy.mock.calls.map((c) => c.join(' '));
      expect(lines.filter((l) => /outlasted its 1000 ms wait/.test(l))).toHaveLength(1);
      expect(lines.filter((l) => /outlasted its 7000 ms wait/.test(l))).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    test('a FUNCTION budget that answers something that is not a positive number rejects at that turn: the tenants before it ran, the rest do not', async () => {
      const { getDb } = handles();
      for (const bad of [0, -1, NaN, Infinity, undefined, '1000', null]) {
        const ran = [];
        await expect(tickFanOut.runAll('mailbox-ingest', [A, B, A], async (t) => { ran.push(t); return 1; }, (t, i) => (i === 1 ? bad : 5000), { getDb })).rejects.toThrow(TypeError);
        expect([bad, ran]).toEqual([bad, [A]]);
      }
      expect(mockAlerts).toEqual([]);                        // a caller's bug, not a tenant's failure
    });

    test('an alert that cannot be raised does not stop the loop', async () => {
      const { getDb } = handles();
      require('../lib/platformDb').platformDb.mockImplementationOnce(() => { throw new Error('no sink'); });
      const out = await tickFanOut.runAll('process-jobs', [A, B], async (t) => { if (t === A) throw new Error('x'); return 1; }, 5000, { getDb });
      expect(out.map((o) => o.ok)).toEqual([false, true]);
    });
  });

  describe('runAll() — SETTINGS FIRST (T8d-3): another tenant\'s settings are read before its pass', () => {
    const handles = () => { const m = new Map([[A, { name: 'db-A' }], [B, { name: 'db-B' }]]); return { m, getDb: (t) => m.get(t) }; };
    const settingsA = { calls: 0, query: () => { settingsA.calls += 1; return Promise.resolve([[]]); } };
    const cold = (mode) => {
      settingsB.mode = mode; settingsB.calls = 0; settingsB.pending = null;
      firmConfig._test({ resetCache: true, tenant: B });
    };
    beforeAll(() => { firmConfig._test({ db: settingsA, tenant: A }); });
    beforeEach(() => { settingsA.calls = 0; firmConfig._test({ resetCache: true, tenant: A }); });
    afterEach(() => { cold('ok'); });
    afterAll(() => firmConfig.loadedWithin(B, 1000));     // leave B loaded for the blocks below

    test('a cold tenant: its handle, then its settings read (inside its ambient), then the pass — on the handle taken before the wait', async () => {
      cold('ok');
      const events = [];
      const dbB = { name: 'db-B' };
      const getDb = (t) => { events.push(`getDb ${t.id}`); return t === B ? dbB : { name: 'db-A' }; };
      const realQuery = settingsB.query;
      settingsB.query = (...a) => { events.push(`settings read in tenant ${tenant.current() && tenant.current().id}`); return realQuery(...a); };
      try {
        const out = await tickFanOut.runAll('process-jobs', [A, B], async (t, db) => {
          events.push(`pass ${t.id} in tenant ${tenant.current().id}${t === B ? ` on ${db === dbB ? 'its handle' : 'ANOTHER handle'}` : ''}`);
          return { processed: 1 };
        }, 5000, { getDb });
        expect(events).toEqual(['getDb 1', 'pass 1 in tenant 1', 'getDb 2', 'settings read in tenant 2', 'pass 2 in tenant 2 on its handle']);
        expect(out.map((o) => o.ok)).toEqual([true, true]);
        expect(settingsB.calls).toBe(1);
        expect(mockAlerts).toEqual([]);
      } finally { settingsB.query = realQuery; }
    });

    test('the implicit tenant is NOT waited for: its pass is called before runAll() returns, and its settings are not read', async () => {
      const { getDb } = handles();
      const events = [];
      const p = tickFanOut.runAll('process-jobs', [A], async (t) => { events.push(`pass ${t.id}`); return 1; }, 5000, { getDb });
      events.push('runAll returned');
      await p;
      expect(events).toEqual(['pass 1', 'runAll returned']);
      expect(settingsA.calls).toBe(0);
    });

    test('settings that cannot be read: that tenant is SKIPPED — its pass never called — and the loop goes on; the platform gets a code, never the text', async () => {
      cold('ER_ACCESS_DENIED_ERROR');
      const { m, getDb } = handles();
      const ran = [];
      const out = await tickFanOut.runAll('process-jobs', [B, A], async (t) => { ran.push(t); return { processed: 7 }; }, 5000, { getDb });
      expect(ran).toEqual([A]);
      expect(out[0]).toEqual({ of: B, ok: false, error: expect.objectContaining({ code: 'TENANT_SETTINGS_NOT_LOADED', tenantId: 2, reason: 'failed', causeCode: 'ER_ACCESS_DENIED_ERROR' }) });
      expect(out[1]).toEqual({ of: A, ok: true, value: { processed: 7 } });
      expect(tickFanOut.summary(out, (v) => ({ processed: v.processed }))).toEqual([{ id: 2, ok: false, error: 'TENANT_SETTINGS_NOT_LOADED' }, { id: 1, ok: true, processed: 7 }]);
      expect(mockAlerts).toHaveLength(2);
      expect(mockAlerts[0]).toEqual({ db: mockSink, o: {
        source: 'app', kind: 'tick_tenant_failed', group_key: 'tick_tenant_failed:process-jobs:2', severity: 'error',
        title: 'The process-jobs tick failed for tenant 2',
        message: "TENANT_SETTINGS_NOT_LOADED. The text of the failure is in tenant 2's own alerts, not here.",
        context: { tick: 'process-jobs', tenant_id: 2, code: 'TENANT_SETTINGS_NOT_LOADED', timed_out: false, transient: false, consecutive: 1 },
      } });
      expect(mockAlerts[1].db).toBe(m.get(B));           // the tenant's own copy, on its own handle
      const outside = JSON.stringify(mockAlerts[0]) + errSpy.mock.calls.filter((c) => /tickFanOut/.test(String(c[0]))).map((c) => c.join(' ')).join('\n');
      expect(outside).not.toMatch(/acct_sentinel|10\.9\.8\.7|Access denied/);
      expect(JSON.stringify(mockAlerts[1].o)).not.toMatch(/acct_sentinel|10\.9\.8\.7|Access denied/);
    });

    test('a dead-socket settings failure is a WARNING the first time and an error the second in a row — and the second, inside the back-off, reads nothing', async () => {
      cold('ECONNRESET');
      const { getDb } = handles();
      const ran = [];
      const pass = async (t) => { ran.push(t); return 1; };
      await tickFanOut.runAll('process-jobs', [B], pass, 5000, { getDb });
      await tickFanOut.runAll('process-jobs', [B], pass, 5000, { getDb });
      expect(ran).toEqual([]);
      expect(settingsB.calls).toBe(1);
      const platform = mockAlerts.filter((a) => a.db === mockSink).map((a) => [a.o.severity, a.o.context.code, a.o.context.transient, a.o.context.consecutive]);
      expect(platform).toEqual([['warning', 'TENANT_SETTINGS_NOT_LOADED', true, 1], ['error', 'TENANT_SETTINGS_NOT_LOADED', true, 2]]);
    });

    test('a settings failure that is NOT a dead socket is an error at once', async () => {
      cold('ER_ACCESS_DENIED_ERROR');
      const { getDb } = handles();
      await tickFanOut.runAll('mailbox-ingest', [B], async () => 1, 5000, { getDb });
      expect(mockAlerts.filter((a) => a.db === mockSink).map((a) => [a.o.severity, a.o.context.transient])).toEqual([['error', false]]);
    });

    test('only the settings code is taken at its word: any other error that calls itself transient is still an error', async () => {
      cold('ok');
      const { getDb } = handles();
      await tickFanOut.runAll('process-jobs', [B, A], async () => { throw Object.assign(new Error('x'), { code: 'ER_SOMETHING', transient: true }); }, 5000, { getDb });
      expect(mockAlerts.filter((a) => a.db === mockSink).map((a) => [a.o.context.tenant_id, a.o.severity, a.o.context.transient])).toEqual([[2, 'error', false], [1, 'error', false]]);
    });

    test('a settings read that HANGS: the loop waits firmConfig\'s LOAD_WAIT_MS — not the whole budget — skips the tenant (a warning) and runs the next; the pass is NEVER called, not even when the read lands later', async () => {
      jest.useFakeTimers();
      cold('hang');
      const { getDb } = handles();
      const ran = [];
      const p = tickFanOut.runAll('process-jobs', [B, A], async (t) => { ran.push(t); return { processed: 2 }; }, 240000, { getDb });
      await jest.advanceTimersByTimeAsync(firmConfig.LOAD_WAIT_MS - 1);
      expect(ran).toEqual([]);                              // one ms short: still waiting for B's settings
      await jest.advanceTimersByTimeAsync(1);
      const out = await p;
      expect(ran).toEqual([A]);
      expect(out[0]).toEqual({ of: B, ok: false, error: expect.objectContaining({ code: 'TENANT_SETTINGS_NOT_LOADED', reason: 'timeout' }) });
      expect(out[1]).toEqual({ of: A, ok: true, value: { processed: 2 } });
      expect(mockAlerts.filter((a) => a.db === mockSink).map((a) => [a.o.severity, a.o.context.code, a.o.context.timed_out, a.o.context.transient])).toEqual([['warning', 'TENANT_SETTINGS_NOT_LOADED', false, true]]);
      expect(jest.getTimerCount()).toBe(0);
      settingsB.pending.resolve([[]]);                      // the read lands after the loop moved on
      await jest.advanceTimersByTimeAsync(1000);
      expect(ran).toEqual([A]);
    });

    test('a budget smaller than LOAD_WAIT_MS bounds the settings wait too: the tenant is given up at the budget, and a read that lands later starts nothing', async () => {
      jest.useFakeTimers();
      cold('hang');
      const { getDb } = handles();
      const ran = [];
      const p = tickFanOut.runAll('process-jobs', [B, A], async (t) => { ran.push(t); return 1; }, 2000, { getDb });
      await jest.advanceTimersByTimeAsync(1999);
      expect(ran).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      const out = await p;
      expect(ran).toEqual([A]);
      expect(out[0].ok).toBe(false);
      expect(out[0].timedOut === true || (out[0].error && out[0].error.code === 'TENANT_SETTINGS_NOT_LOADED')).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
      settingsB.pending.resolve([[]]);
      await jest.advanceTimersByTimeAsync(firmConfig.LOAD_WAIT_MS);
      expect(ran).toEqual([A]);
    });

    test('a FUNCTION budget bounds the settings wait the same way: that tenant\'s own number, not another\'s', async () => {
      jest.useFakeTimers();
      cold('hang');
      const { getDb } = handles();
      const ran = [];
      const p = tickFanOut.runAll('mailbox-ingest', [B, A], async (t) => { ran.push(t); return 1; }, (t) => (t === B ? 2000 : 60000), { getDb });
      await jest.advanceTimersByTimeAsync(1999);
      expect(ran).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      const out = await p;
      expect(ran).toEqual([A]);
      expect(out[0].ok).toBe(false);
      expect(out[0].timedOut === true || (out[0].error && out[0].error.code === 'TENANT_SETTINGS_NOT_LOADED')).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
      settingsB.pending.resolve([[]]);
      await jest.advanceTimersByTimeAsync(firmConfig.LOAD_WAIT_MS);
      expect(ran).toEqual([A]);
    });

    test('the handle comes FIRST: a tenant with no database fails with that code, and its settings are not read', async () => {
      cold('ok');
      const noDb = Object.assign(new Error('no database for tenant 2'), { code: 'TENANT_DB_UNAVAILABLE', reason: 'no_credentials' });
      const ran = [];
      const out = await tickFanOut.runAll('process-jobs', [B], async (t) => { ran.push(t); return 1; }, 5000, { getDb: () => { throw noDb; } });
      expect(out).toEqual([{ of: B, ok: false, error: noDb }]);
      expect(ran).toEqual([]);
      expect(settingsB.calls).toBe(0);
    });

    test('once its settings are in, a tenant\'s later ticks read nothing more and a success clears its failure streak', async () => {
      cold('ECONNRESET');
      const { getDb } = handles();
      await tickFanOut.runAll('process-jobs', [B], async () => 1, 5000, { getDb });      // skipped: warning, streak 1
      settingsB.mode = 'ok';
      firmConfig._test({ resetCache: true, tenant: B });                                // (the back-off window, forgotten)
      const ok = await tickFanOut.runAll('process-jobs', [B], async () => 'ran', 5000, { getDb });
      expect(ok).toEqual([{ of: B, ok: true, value: 'ran' }]);
      const calls = settingsB.calls;
      await tickFanOut.runAll('process-jobs', [B], async () => 'ran', 5000, { getDb });
      expect(settingsB.calls).toBe(calls);
      settingsB.mode = 'ECONNRESET';
      firmConfig._test({ resetCache: true, tenant: B });
      mockAlerts.length = 0;
      await tickFanOut.runAll('process-jobs', [B], async () => 1, 5000, { getDb });
      expect(mockAlerts.filter((a) => a.db === mockSink).map((a) => [a.o.severity, a.o.context.consecutive])).toEqual([['warning', 1]]);
    });
  });

  describe('summary() and own()', () => {
    test('one small entry per tenant; an error is a CODE — never a message or a row', () => {
      const secret = Object.assign(new Error('Duplicate entry \'jane@example.test\' for key contacts.email'), { code: 'ER_DUP_ENTRY' });
      const outcomes = [
        { of: A, ok: true, value: { processed: 4, results: [{ id: 41, name: 'private' }] } },
        { of: B, ok: false, error: secret },
      ];
      const s = tickFanOut.summary(outcomes, (v) => ({ processed: v.processed }));
      expect(s).toEqual([{ id: 1, ok: true, processed: 4 }, { id: 2, ok: false, error: 'ER_DUP_ENTRY' }]);
      expect(JSON.stringify(s)).not.toMatch(/jane|private|Duplicate/);
      expect(tickFanOut.summary([{ of: B, ok: false, timedOut: true }], () => ({}))).toEqual([{ id: 2, ok: false, error: 'timeout' }]);
      expect(tickFanOut.summary([{ of: B, ok: false, error: new Error('a message with data') }], () => ({}))).toEqual([{ id: 2, ok: false, error: 'error' }]);
      expect(tickFanOut.summary([{ of: B, ok: false, error: { code: 'X'.repeat(200) } }], () => ({}))[0].error).toHaveLength(60);
      expect(tickFanOut.own(outcomes)).toBe(outcomes[0]);
      expect(tickFanOut.own([outcomes[1]])).toBeNull();
    });
  });
});

describe('the tick.fanout scope (lib/capabilities MACHINE_KEY_SCOPES)', () => {
  test('a third family: well-formed, not a session-surface scope, not a capability, not a child scope', () => {
    expect(Object.keys(caps.MACHINE_KEY_SCOPES)).toEqual(['tick.fanout']);
    expect(tickFanOut.FANOUT_SCOPE).toBe('tick.fanout');
    expect(caps.isKeyScope('tick.fanout')).toBe(true);
    expect(Object.keys(caps.KEY_SCOPES)).not.toContain('tick.fanout');
    expect(Object.keys(caps.CAPABILITIES)).not.toContain('tick.fanout');
    expect(caps.CHILD_SCOPES).toEqual(['sql.ro', 'scratch', 'alert']);
  });
  test('keyAllows: only a list that holds it — a NULL-scope (legacy) key does NOT', () => {
    expect(caps.keyAllows({ scopes: ['route:/process-jobs', 'tick.fanout'] }, 'tick.fanout')).toBe(true);
    expect(caps.keyAllows({ scopes: null }, 'tick.fanout')).toBe(false);
    expect(caps.keyAllows({}, 'tick.fanout')).toBe(false);
    expect(caps.keyAllows({ scopes: ['route:/process-jobs'] }, 'tick.fanout')).toBe(false);
    expect(caps.keyAllows({ scopes: 'tick.fanout' }, 'tick.fanout')).toBe(false);
    expect(caps.keyAllows(null, 'tick.fanout')).toBe(false);
    expect(caps.keyAllows({ scopes: null }, 'sql.ro')).toBe(true);          // the legacy surface is otherwise as it was
    expect(caps.keyAllows({ scopes: null }, 'keys.mint')).toBe(false);
  });
  test('it cannot ride through delegation: a child never holds it, whatever its row or its parent say', () => {
    expect(caps.childEffectiveScopes('["tick.fanout","sql.ro"]', '["sql.ro","tick.fanout"]')).toEqual(['sql.ro']);
    expect(caps.childEffectiveScopes('["tick.fanout"]', null)).toEqual([]);
  });
  test('it grants NO route: alone, a scoped key reaches neither tick; with the route scope it reaches that one', () => {
    expect(caps.routeAllowed({ scopes: ['tick.fanout'] }, '/process-jobs')).toBe(false);
    expect(caps.routeAllowed({ scopes: ['tick.fanout'] }, '/mailbox-ingest')).toBe(false);
    expect(caps.routeAllowed({ scopes: ['route:/process-jobs', 'tick.fanout'] }, '/process-jobs')).toBe(true);
    expect(caps.routeAllowed({ scopes: ['route:/process-jobs', 'tick.fanout'] }, '/mailbox-ingest')).toBe(false);
  });
  test('a machine key may hold it; the mint validator keeps it and still refuses a session-surface scope', () => {
    const apiKeys = require('../lib/apiKeys');
    const machineKeyScopes = apiKeys.machineKeyScopes || apiKeys._machineKeyScopes;
    expect(typeof machineKeyScopes).toBe('function');
    // T4: the scope is judged by the tenant the key belongs to — two tenants are registered here
    expect(machineKeyScopes(['route:/process-jobs', 'tick.fanout'], A)).toEqual(['route:/process-jobs', 'tick.fanout']);
    expect(() => machineKeyScopes(['sql.ro', 'tick.fanout'], A)).toThrow(/session-key scope/);
    expect(machineKeyScopes(undefined)).toBeNull();
  });
  test('T4: only a key of the implicit tenant may be GIVEN it — any other tenant, or none named, is a 400; other scopes are untouched', () => {
    const { machineKeyScopes } = require('../lib/apiKeys');
    const B = tenant.byId(2);
    expect(tenant.isTenant(B)).toBe(true);
    const refused = (fn) => { try { fn(); } catch (e) { return [e.status, e.message]; } return 'accepted'; };
    const MSG = "tick.fanout runs every tenant's tick: only a key of the platform's own tenant may hold it";
    expect(refused(() => machineKeyScopes(['route:/process-jobs', 'tick.fanout'], B))).toEqual([400, MSG]);
    expect(refused(() => machineKeyScopes(['tick.fanout']))).toEqual([400, MSG]);                    // two tenants, none named
    expect(refused(() => machineKeyScopes(['tick.fanout'], { id: 1, slug: A.slug }))).toEqual([400, MSG]);   // a look-alike is not a tenant
    expect(machineKeyScopes(['route:/process-jobs'], B)).toEqual(['route:/process-jobs']);
    expect(machineKeyScopes(['route:/process-jobs'])).toEqual(['route:/process-jobs']);
    expect(tickFanOut.grantableOn(A)).toBe(true);
    for (const t of [B, null, undefined, { id: 1, slug: A.slug }]) expect(tickFanOut.grantableOn(t)).toBe(false);
  });
  test('T4: createKey and setScopes refuse it off the implicit tenant BEFORE anything is written or read', async () => {
    const apiKeys = require('../lib/apiKeys');
    const B = tenant.byId(2);
    const db = { query: jest.fn(async () => [{ insertId: 9, affectedRows: 1 }]) };
    await expect(apiKeys.createKey(db, 'cron', 6, ['route:/process-jobs', 'tick.fanout'], undefined, B)).rejects.toMatchObject({ status: 400 });
    await expect(apiKeys.setScopes(db, 4, ['tick.fanout'], B)).rejects.toMatchObject({ status: 400 });
    expect(db.query).not.toHaveBeenCalled();
    const made = await apiKeys.createKey(db, 'cron', 6, ['route:/process-jobs', 'tick.fanout'], undefined, A);
    expect(made.scopes).toEqual(['route:/process-jobs', 'tick.fanout']);
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});
