// tests/processGuards.twoTenants.test.js
//
/**
 * Tenancy T8d-3 lane C — server.js's two process guards while the registry
 * holds TWO tenants. (One tenant: tests/processGuards.capture.test.js, a
 * capture recorded before the slice.)
 *
 * A guard runs wherever the fault surfaced: inside some tenant's context, or
 * in none. WHAT IS LOCKED
 *   - inside the implicit tenant's context: the alert it always raised, with
 *     the stack, on the platform sink;
 *   - inside another tenant's, or in none: the platform sink gets ONE alert
 *     made of codes — kind, the error's code or class, the tenant's id (null
 *     for none) — grouped per tenant, with the same severity (an uncaught
 *     exception is still `critical`, so it is still delivered at once), and
 *     the fault's text stays in the process log, where the guard has always
 *     printed it;
 *   - NEITHER guard writes a copy to the ambient tenant's own database, and
 *     neither asks for that tenant's handle: a guard's ambient can be another
 *     request's — an exception thrown from a timer or socket callback, a
 *     promise REJECTED from one (its handler runs in the rejecting context:
 *     pinned below on the real process event) — and a stack in the wrong
 *     firm's table is worse than one in the log;
 *   - the uncaught-exception guard arms its exit whichever it was, and neither
 *     guard throws.
 *
 * The guards are the real ones, loaded as the capture file loads them.
 * lib/alerting's alert() is a recorder; the pools are sentinels. Every name
 * and message below is invented.
 * Mutation-checked by jest exit code (T8d-3 lane C report).
 *
 * Run: npx jest tests/processGuards.twoTenants.test.js
 */
'use strict';

jest.setTimeout(60000);

const mockPool = (name) => {
  const pool = {
    __pool: name,
    query: async () => [[], []],
    execute: async () => [[], []],
    withTransaction: async (fn) => fn(pool),
    getConnection: async () => ({ query: async () => [[], []], execute: async () => [[], []], release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
  };
  return pool;
};
const mockDb = mockPool('main');
jest.mock('dotenv', () => ({ config: () => ({}) }));
jest.mock('../startup/db', () => mockDb);
jest.mock('../startup/dbReadonly', () => mockPool('readonly'));
jest.mock('../startup/dbReport', () => mockPool('report'));
jest.mock('../startup/init', () => jest.fn());
// lib/tenantDb is the real module with one seam: the second tenant's handle (a real one needs a credential and a server)
const mockTwoDb = { __pool: 'tenant 2' };
const mockTwo = { asked: 0 };
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const isTwo = (t) => !!t && t.id === 2 && require('../lib/tenant').isTenant(t);
  return Object.freeze({
    ...real,
    getDb: (t) => {
      if (!isTwo(t)) return real.getDb(t);
      mockTwo.asked += 1;
      return mockTwoDb;
    },
    tenantOf: (h) => (h === mockTwoDb ? require('../lib/tenant').all().find((t) => t.id === 2) || null : real.tenantOf(h)),
  });
});
const mockAlerts = [];
jest.mock('../lib/alerting', () => ({
  ...jest.requireActual('../lib/alerting'),
  alert: jest.fn((db, o) => { mockAlerts.push({ db, o }); return Promise.resolve(); }),
}));

const express = require('express');
const tenant = require('../lib/tenant');

const T1 = tenant.implicit();
const guards = {};
const lines = [];
const timers = [];
let spies = [];

beforeAll(() => {
  const hadGuards = global.__ycProcessGuards;
  delete global.__ycProcessGuards;                  // server.js registers its guards — into the recorder below
  const quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  const realOn = process.on;
  const on = jest.spyOn(process, 'on').mockImplementation(function recordGuard(ev, fn) {
    if (ev === 'unhandledRejection' || ev === 'uncaughtException') { guards[ev] = fn; return process; }
    return realOn.call(process, ev, fn);
  });
  const listen = jest.spyOn(express.application, 'listen').mockImplementation(() => ({ close() {} }));
  try {
    require('../server.js');
  } finally {
    listen.mockRestore();
    on.mockRestore();
    quiet.forEach((s) => s.mockRestore());
    global.__ycProcessGuards = hadGuards;
  }
});

beforeEach(() => {
  mockAlerts.length = 0; lines.length = 0; timers.length = 0; mockTwo.asked = 0;
  spies = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation((...a) => { lines.push([m, a.map((x) => (x instanceof Error ? `${x.name}: ${x.message}` : String(x))).join(' ')]); }));
  const realSetTimeout = global.setTimeout;
  spies.push(jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...rest) => {
    // the guard's exit timer is recorded and never armed; anything else is a real timer
    if (ms === 2000 && /process\.exit/.test(String(fn))) { timers.push({ ms, does: String(fn).replace(/\s+/g, ' ') }); return 0; }
    return realSetTimeout(fn, ms, ...rest);
  }));
  spies.push(jest.spyOn(process, 'exit').mockImplementation(() => { throw new Error('process.exit reached in a test'); }));
});
afterEach(() => { spies.forEach((s) => s.mockRestore()); });


const TWO = tenant._test({ add: { id: 2, slug: 'second-firm' } });
const SECRET = 'PLUM-ORCHARD';
const fault = (Cls, code) => {
  const e = new Cls(`invented fault: client "${SECRET}"`);
  e.stack = `${e.name}: ${e.message}\n    at inventedHandler (/srv/invented/routes/${SECRET}.js:12:34)`;
  if (code) e.code = code;
  return e;
};
const settle = () => new Promise((r) => setImmediate(r));
const GUARDS = [
  ['unhandledRejection', 'unhandled_rejection', 'error', 'Unhandled promise rejection'],
  ['uncaughtException', 'uncaught_exception', 'critical', 'Uncaught exception'],
];

test('server.js registered both guards; the registry holds two tenants', () => {
  expect(Object.keys(guards).sort()).toEqual(['uncaughtException', 'unhandledRejection']);
  expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
});

describe.each(GUARDS)('%s', (guard, kind, severity, what) => {
  // the alert the implicit tenant's context raises — the reference the coded one is compared with
  async function reference() {
    tenant.run(T1, () => guards[guard](fault(Error, 'ER_DUP_ENTRY')));
    await settle();
    expect(mockAlerts).toHaveLength(1);
    const ref = mockAlerts[0];
    mockAlerts.length = 0; lines.length = 0; timers.length = 0;
    return ref;
  }

  test('inside the implicit tenant: the alert with the stack, on the platform sink — a second tenant changes nothing', async () => {
    const ref = await reference();
    expect(ref.db).toBe(mockDb);
    expect(ref.o.kind).toBe(kind);
    expect(ref.o.severity).toBe(severity);
    expect(ref.o.title).toMatch(new RegExp(`^\\[[^\\]]+\\] ${what}$`));
    expect(ref.o.message).toContain(SECRET);
    expect(ref.o.message).toContain('inventedHandler');
    expect(ref.o.context).not.toHaveProperty('tenant_id');
    expect(ref.o.context).not.toHaveProperty('code');
    expect(ref.o.group_key).not.toMatch(/:t[-\d]+$/);
  });

  test.each([
    ['inside tenant 2', (fn) => tenant.run(TWO, fn), 2, 'tenant 2', 't2'],
    ['with no tenant in context', (fn) => fn(), null, 'no tenant in context', 't-'],
  ])('%s: codes on the platform sink; the text only where it may go', async (_n, enter, id, whose, tag) => {
    const ref = await reference();
    expect(() => enter(() => guards[guard](fault(Error, 'ER_DUP_ENTRY')))).not.toThrow();
    await settle();
    // the sink alone: no copy to any tenant's database, and tenant 2's handle is not even asked for
    expect(mockAlerts.map((a) => a.db)).toEqual([mockDb]);
    expect(mockTwo.asked).toBe(0);
    const where = 'the process log';
    const { db, o } = mockAlerts[0];
    expect(db).toBe(mockDb);
    expect(o).toEqual({
      source: 'app',
      kind,
      severity,
      group_key: `${ref.o.group_key}:${tag}`,
      title: `${ref.o.title} (${whose})`,
      message: `code ER_DUP_ENTRY; ${whose}. The text of the fault is in ${where}, not here.`,
      context: { ...ref.o.context, code: 'ER_DUP_ENTRY', tenant_id: id },
    });
    expect(JSON.stringify(o)).not.toContain(SECRET);
    expect(JSON.stringify(o)).not.toContain('second-firm');
    expect(JSON.stringify(o)).not.toContain('inventedHandler');
    // the process log still has it
    expect(lines.filter(([m, l]) => m === 'error' && l.includes(SECRET))).toHaveLength(1);
    expect(timers).toHaveLength(guard === 'uncaughtException' ? 1 : 0);
  });

  test.each([
    ['an Error with no code', () => fault(TypeError), 'TypeError'],
    ['a bare string', () => `a bare ${SECRET} reason`, 'error'],
    ['nothing', () => undefined, 'error'],
    ['a code that is not shaped like one', () => fault(Error, `bad code ${SECRET}`), 'Error'],
    ['a free-form code on a plain object', () => ({ code: 'JaneRoe', message: SECRET }), 'error'],
  ])('inside tenant 2, %s: the code is a short identifier or "error"', async (_n, make, code) => {
    expect(() => tenant.run(TWO, () => guards[guard](make()))).not.toThrow();
    await settle();
    expect(mockAlerts[0].db).toBe(mockDb);
    expect(mockAlerts[0].o.context.code).toBe(code);
    expect(mockAlerts[0].o.message).toMatch(new RegExp(`^code ${code}; tenant 2\\. The text of the fault is in `));
    expect(JSON.stringify(mockAlerts[0].o)).not.toContain(SECRET);
    expect(mockAlerts.filter((a) => a.db !== mockDb && a.db !== mockTwoDb)).toEqual([]);
  });
});

// WHY no copy for a rejection: the handler's context is where the promise was REJECTED, not where it was made.
// Asked of node itself, in a child (jest does not deliver the real process event to a listener in its sandbox).
test('node runs an unhandled-rejection handler in the REJECTING context: a promise made in one context and rejected from another\'s timer reads the other', () => {
  const script = `
    const { AsyncLocalStorage } = require('async_hooks');
    const als = new AsyncLocalStorage();
    process.on('unhandledRejection', () => { process.stdout.write(String(als.getStore())); process.exit(0); });
    let reject;
    als.run('made-for-1', () => { new Promise((_res, rej) => { reject = rej; }); });
    als.run('rejected-in-2', () => setTimeout(() => reject(new Error('invented')), 5));
    setTimeout(() => { process.stdout.write('no event'); process.exit(3); }, 3000);
  `;
  const out = require('child_process').execFileSync(process.execPath, ['-e', script], { timeout: 15000, encoding: 'utf8', env: { PATH: process.env.PATH } });
  expect(out).toBe('rejected-in-2');
});
