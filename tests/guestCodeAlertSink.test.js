// tests/guestCodeAlertSink.test.js
//
/**
 * Tenancy T8d-3 lane C — lib/guestCode.js's saturation alert: WHERE it goes
 * and WHOSE fact it is.
 *
 * WHAT IS LOCKED
 *   - handed the platform's own handle at boot (startup/init.js does), the
 *     module does not KEEP it: each alert asks lib/platformDb.platformDb()
 *     again, so a sink that changes is followed;
 *   - a function is taken as that resolver and called per alert; any other
 *     handle (a test's fake) is used as given; null turns the alerts off;
 *   - the alert is the platform's fact: the same row whichever tenant's call
 *     was refused — lane, reason, counts and constants, no tenant, no body —
 *     and the fold is per LANE: a second tenant's refusal inside the minute
 *     folds into the first's alert (the `saturation` object is state the
 *     tenantState sweep cannot see: an object literal, keyed by lane only).
 *
 * lib/platformDb and lib/alerting are stand-ins (which handle is "the
 * platform's" and which is current are the test's to move). The lane is
 * filled with fake children at child_process.fork, as
 * tests/guestCodeLanes.test.js does; no process is forked.
 * Mutation-checked by jest exit code (T8d-3 lane C report).
 *
 * Run: npx jest tests/guestCodeAlertSink.test.js
 */
'use strict';

process.env.GUEST_CODE_MAX_CHILDREN = '4';
process.env.GUEST_CODE_TIMEOUT_MS = '6000';
process.env.GUEST_CODE_QUEUE_WAIT_MS_PREVIEW = '20000';
process.env.GUEST_CODE_MAX_QUEUE_PREVIEW = '1';

const mockBoot = { marker: 'the handle given at boot' };
const mockSink = { now: { marker: 'sink A' }, calls: 0 };
jest.mock('../lib/platformDb', () => ({
  owns: (h) => h === mockBoot,
  platformDb: () => { mockSink.calls += 1; return mockSink.now; },
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const cp = require('child_process');
const { EventEmitter } = require('events');
const guestCode = require('../lib/guestCode');
const { alert } = require('../lib/alerting');
const tenant = require('../lib/tenant');

jest.setTimeout(30000);

const forkReal = cp.fork;
const held = [];
beforeAll(() => {
  cp.fork = function fakeFork() {
    const c = new EventEmitter();
    let msg = null;
    Object.assign(c, {
      pid: 900000 + held.length, connected: true,
      send(m) { msg = m; }, kill() {}, disconnect() { c.connected = false; }, unref() {},
      release() {
        const batch = ((msg && msg.batch) || []).map(() => ({ ok: true, valueJson: JSON.stringify({ ok: true, value: true }), logs: [] }));
        c.emit('message', { ok: true, batch });
        setImmediate(() => c.emit('exit', 0, null));
      },
    });
    held.push(c);
    return c;
  };
});
afterAll(() => { cp.fork = forkReal; });

const IDLE = { active: { events: 0, hooks: 0, preview: 0 }, queued: { events: 0, hooks: 0, preview: 0 }, total: 0 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let running;
let warn;

/** Fill the preview lane (one slot, one queue place); every later preview call is refused `queue_full` at once. */
function fill() {
  running = [1, 2].map(() => guestCode.runBodies('return true;', [{}], { lane: 'preview', timeoutMs: 6000 }));
  expect(guestCode._poolState()).toEqual({ active: { events: 0, hooks: 0, preview: 1 }, queued: { events: 0, hooks: 0, preview: 1 }, total: 1 });
}
async function refused() {
  const [r] = await guestCode.runBodies('return true;', [{}], { lane: 'preview' });
  expect(r.error && r.error.reason).toBe('queue_full');
}
async function drain() {
  const t = Date.now();
  // a held child is released once its fork has happened; the queued call forks after the first exits (bounded)
  while (JSON.stringify(guestCode._poolState()) !== JSON.stringify(IDLE) && Date.now() - t < 10000) {
    for (const c of held.splice(0)) c.release();
    await sleep(5);
  }
  expect(guestCode._poolState()).toEqual(IDLE);
  await Promise.all(running);
}

beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  guestCode._resetSaturationForTests();
  guestCode.setAlertDb(null);
  alert.mockClear();
  mockSink.now = { marker: 'sink A' };
  mockSink.calls = 0;
  fill();
});
afterEach(async () => {
  await drain();
  guestCode.setAlertDb(null);
  warn.mockRestore();
});

test('given the platform\'s own handle, it is not kept: each alert asks platformDb() again', async () => {
  guestCode.setAlertDb(mockBoot);
  expect(mockSink.calls).toBe(0);                     // not resolved when it is set
  const a = mockSink.now;
  await refused();
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert.mock.calls[0][0]).toBe(a);
  expect(alert.mock.calls[0][0]).not.toBe(mockBoot);
  expect(mockSink.calls).toBe(1);

  const b = { marker: 'sink B' };
  mockSink.now = b;                                    // the sink changes after boot
  guestCode._resetSaturationForTests();
  await refused();
  expect(alert).toHaveBeenCalledTimes(2);
  expect(alert.mock.calls[1][0]).toBe(b);
  expect(mockSink.calls).toBe(2);
});

test('a function is the resolver, called per alert; another handle is used as given; null is off', async () => {
  const handles = [{ marker: 'first' }, { marker: 'second' }];
  const resolver = jest.fn(() => handles[resolver.mock.calls.length - 1]);
  guestCode.setAlertDb(resolver);
  expect(resolver).not.toHaveBeenCalled();
  await refused();
  guestCode._resetSaturationForTests();
  await refused();
  expect(alert.mock.calls.map((c) => c[0])).toEqual(handles);

  alert.mockClear();
  const fake = { marker: 'a test fake' };
  guestCode.setAlertDb(fake);
  guestCode._resetSaturationForTests();
  await refused();
  expect(alert.mock.calls.map((c) => c[0])).toEqual([fake]);
  expect(mockSink.calls).toBe(0);

  alert.mockClear();
  guestCode.setAlertDb(null);
  guestCode._resetSaturationForTests();
  await refused();
  expect(alert).not.toHaveBeenCalled();
  expect(warn.mock.calls.filter((c) => /\[guestCode\] preview lane saturated \(queue_full\)/.test(String(c[0]))).length).toBe(4);
});

test('the platform\'s fact: the same alert whichever tenant was refused, and the fold is per lane, not per tenant', async () => {
  const two = tenant._test({ add: { id: 2, slug: 'second-firm' } });
  guestCode.setAlertDb(mockBoot);

  await tenant.run(two, refused);
  expect(alert).toHaveBeenCalledTimes(1);
  const asTwo = alert.mock.calls[0];
  expect(asTwo[0]).toBe(mockSink.now);
  expect(asTwo[1]).toEqual({
    source: 'app', kind: 'guest_code_saturated', severity: 'warning',
    group_key: 'guest_code_saturated:preview',
    title: 'Code sandbox preview lane saturated',
    message: expect.stringMatching(/^1 code call\(s\) in the preview lane could not get a sandbox slot \(queue full\) and failed closed: editor tests and previews returned an error\./),
    context: { lane: 'preview', reason: 'queue_full', count: 1, lane_active: 1, active: 1, max_children: 4, queued: 1, queue_wait_ms: 20000, max_queue: 1 },
  });
  expect(JSON.stringify(asTwo[1])).not.toMatch(/tenant|second-firm/);

  // inside the same minute, the implicit tenant's refusal folds into the lane's alert: no second row
  await tenant.run(tenant.implicit(), refused);
  await refused();
  expect(alert).toHaveBeenCalledTimes(1);

  // and with the fold cleared, the implicit tenant's alert is the very same row
  guestCode._resetSaturationForTests();
  await tenant.run(tenant.implicit(), refused);
  expect(alert).toHaveBeenCalledTimes(2);
  expect(alert.mock.calls[1][1]).toEqual(asTwo[1]);
  expect(alert.mock.calls[1][0]).toBe(asTwo[0]);
});
