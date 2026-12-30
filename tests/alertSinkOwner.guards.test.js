// tests/alertSinkOwner.guards.test.js
//
// Tenancy R2a — server.js's two process guards and the OWNER of the operator's
// alert sink. The seam and sweep suites (tests/alertSinkOwner.seam.test.js,
// tests/alertSinkOwner.sweep.test.js) show that lib/platformDb.js answers for
// the owner; this one shows that a crash alert FOLLOWS it: with another tenant
// named as the owner (platformDb._test, the seam R2c's flip will replace), an
// unhandled rejection and an uncaught exception are recorded in THAT tenant's
// database, the owner's own fault keeps its text, and the wired tenant's fault
// becomes codes. A guard that asked for the wired tenant's pool by name
// (wiredDb()) would pass every test written while the two are one tenant.
//
// The guards are the real ones, loaded as tests/processGuards.twoTenants.test.js
// loads them (its setup, kept the same on purpose); lib/alerting's alert() is a
// recorder; the pools are sentinels. Every name and message is invented.
// Mutation-checked by jest exit code.
//
// Run: npx jest tests/alertSinkOwner.guards.test.js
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

const sinkOwner = require('../lib/platformDb');
afterEach(() => { sinkOwner._test({ sinkOwner: null }); });

test('server.js registered both guards; the registry holds two tenants; the owner is the wired tenant until one is named', () => {
  expect(Object.keys(guards).sort()).toEqual(['uncaughtException', 'unhandledRejection']);
  expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
  expect(sinkOwner.sinkOwner()).toBe(T1);
});

describe.each(GUARDS)('%s, the owner being tenant 2', (guard, kind, severity, what) => {
  const asTwo = () => sinkOwner._test({ sinkOwner: () => TWO });

  test('today (no owner named): the wired tenant\'s fault, with its text, in the wired tenant\'s database', async () => {
    tenant.run(T1, () => guards[guard](fault(Error, 'ER_DUP_ENTRY')));
    await settle();
    expect(mockAlerts.map((a) => a.db)).toEqual([mockDb]);
    expect(mockAlerts[0].o.message).toContain(SECRET);
    expect(mockTwo.asked).toBe(0);
  });

  test('a fault inside the OWNER: one alert, in the owner\'s database, with the text and the stack', async () => {
    asTwo();
    expect(() => tenant.run(TWO, () => guards[guard](fault(Error, 'ER_DUP_ENTRY')))).not.toThrow();
    await settle();
    expect(mockAlerts.map((a) => a.db)).toEqual([mockTwoDb]);
    const { o } = mockAlerts[0];
    expect(o.kind).toBe(kind);
    expect(o.severity).toBe(severity);
    expect(o.title).toMatch(new RegExp(`^\\[[^\\]]+\\] ${what}$`));
    expect(o.message).toContain(SECRET);
    expect(o.message).toContain('inventedHandler');
    expect(o.context).not.toHaveProperty('tenant_id');
    expect(o.group_key).not.toMatch(/:t[-\d]+$/);
    expect(timers).toHaveLength(guard === 'uncaughtException' ? 1 : 0);
  });

  test.each([
    ['inside the wired tenant', (fn) => tenant.run(T1, fn), 1, 'tenant 1', 't1'],
    ['with no tenant in context', (fn) => fn(), null, 'no tenant in context', 't-'],
  ])('a fault %s: codes, in the owner\'s database — nothing in the wired tenant\'s', async (_n, enter, id, whose, tag) => {
    asTwo();
    expect(() => enter(() => guards[guard](fault(Error, 'ER_DUP_ENTRY')))).not.toThrow();
    await settle();
    expect(mockAlerts.map((a) => a.db)).toEqual([mockTwoDb]);
    const { o } = mockAlerts[0];
    expect(o.kind).toBe(kind);
    expect(o.severity).toBe(severity);
    expect(o.group_key).toMatch(new RegExp(`:${tag}$`));
    expect(o.title).toMatch(new RegExp(` \\(${whose}\\)$`));
    expect(o.message).toBe(`code ER_DUP_ENTRY; ${whose}. The text of the fault is in the process log, not here.`);
    expect(o.context).toMatchObject({ code: 'ER_DUP_ENTRY', tenant_id: id });
    expect(JSON.stringify(o)).not.toContain(SECRET);
    expect(JSON.stringify(o)).not.toContain('inventedHandler');
    expect(lines.filter(([m, l]) => m === 'error' && l.includes(SECRET))).toHaveLength(1);
    expect(timers).toHaveLength(guard === 'uncaughtException' ? 1 : 0);
  });

  test('the owner is asked when the fault happens, not when the guards were registered', async () => {
    asTwo();
    tenant.run(TWO, () => guards[guard](fault(Error)));
    await settle();
    sinkOwner._test({ sinkOwner: null });
    tenant.run(TWO, () => guards[guard](fault(Error)));
    await settle();
    expect(mockAlerts.map((a) => a.db)).toEqual([mockTwoDb, mockDb]);
    expect(mockAlerts[0].o.message).toContain(SECRET);
    expect(JSON.stringify(mockAlerts[1].o)).not.toContain(SECRET);
  });
});
