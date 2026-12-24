// tests/processGuards.capture.test.js
//
/**
 * Tenancy T8d-3 lane C — with ONE tenant (the implicit one: production today)
 * server.js's two process guards raise what they raised before the slice.
 * PROVEN BY CAPTURE, not asserted:
 *
 *   tests/fixtures/processGuards.base.json was RECORDED BY THIS FILE on the
 *   commit before the slice (411b3ce, `T8D3C_CAPTURE_RECORD=1 npx jest
 *   tests/processGuards.capture.test.js`). This suite hands the same faults to
 *   the guards of the server.js it runs on and compares every row whole.
 *
 * THE GUARDS ARE THE REAL ONES: server.js is loaded as tests/tenantChain.test.js
 * loads it (dotenv, the pool modules and startup/init mocked, express's
 * listen replaced), with process.on recording — not registering — the two
 * handlers it is given. Each is then called as node would call it: with no
 * ambient tenant, and inside the implicit tenant's.
 *
 * A ROW: every alert raised, in order — which handle (the platform sink = the
 * implicit tenant's main pool) and the alert whole — every console line, and
 * the exit timer the uncaught-exception guard arms (never run: process.exit
 * is not reached). Masked: a stack's file positions, and the context values
 * that name this machine or run (pid, node version, build, host).
 *
 * lib/alerting's alert() is a recorder (delivery:
 * tests/alertTenant1.delivery.capture.test.js). Nothing polls.
 *
 * Run: npx jest tests/processGuards.capture.test.js
 */
'use strict';

jest.setTimeout(60000);

const fs = require('fs');
const path = require('path');

const FIXTURE = path.join(__dirname, 'fixtures', 'processGuards.base.json');
const RECORD = process.env.T8D3C_CAPTURE_RECORD === '1';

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

const maskStack = (s) => String(s).replace(/\((?:[^()\s]*[\\/])?([^()\\/\s]+?):\d+:\d+\)/g, '($1)').replace(/ at (?:[^()\s]*[\\/])([^()\\/\s]+?):\d+:\d+/g, ' at $1');
const MACHINE = ['pid', 'node_version', 'build', 'instance', 'service', 'revision'];
function mask(v, key) {
  if (MACHINE.includes(key)) return `<${typeof v}>`;
  if (typeof v === 'string') return maskStack(v);
  if (Array.isArray(v)) return v.map((x) => mask(x));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, mask(x, k)]));
  return v;
}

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
  mockAlerts.length = 0; lines.length = 0; timers.length = 0;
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

const fixture = RECORD || !fs.existsSync(FIXTURE) ? {} : JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const recorded = {};
afterAll(() => { if (RECORD) fs.writeFileSync(FIXTURE, JSON.stringify(recorded, null, 1) + '\n'); });

test('server.js registered both guards, once', () => {
  expect(Object.keys(guards).sort()).toEqual(['uncaughtException', 'unhandledRejection']);
});

// a FIXED stack: the frames above a test's own call differ from run to run, and are not the guard's doing
const fixedStack = (e) => Object.assign(e, { stack: `${e.name}: ${e.message}\n    at inventedHandler (/srv/invented/routes/x.js:12:34)\n    at inventedCaller (/srv/invented/lib/y.js:56:7)` });
const boom = () => fixedStack(new Error('invented fault: client "Jane Roe"'));
const FAULTS = [
  ['unhandledRejection', 'an Error', boom],
  ['unhandledRejection', 'a string', () => 'a bare string reason (invented)'],
  ['unhandledRejection', 'nothing', () => undefined],
  ['unhandledRejection', 'an Error with a code', () => Object.assign(boom(), { code: 'ER_DUP_ENTRY' })],
  ['uncaughtException', 'an Error', boom],
  ['uncaughtException', 'a TypeError with a code', () => Object.assign(fixedStack(new TypeError('invented type fault')), { code: 'ERR_INVALID_ARG_TYPE' })],
  ['uncaughtException', 'not an Error', () => ({ odd: 'object' })],
];
const ENTRIES = [
  ['no ambient tenant', (fn) => fn()],
  ['inside the implicit tenant', (fn) => tenant.run(T1, fn)],
];

describe.each(ENTRIES)('%s', (entry, enter) => {
  test.each(FAULTS)('%s: %s', async (guard, what, make) => {
    enter(() => guards[guard](make()));
    await new Promise((r) => setImmediate(r));
    const name = `${guard} | ${what} | ${entry}`;
    const row = JSON.parse(JSON.stringify(mask({
      alerts: mockAlerts.map(({ db, o }) => ({ to: db === mockDb ? 'platform' : 'other', o })),
      lines: [...lines],
      timers: [...timers],
    })));
    if (RECORD) { recorded[name] = row; return; }
    expect(Object.keys(fixture)).toContain(name);
    expect(row).toEqual(fixture[name]);
  });
});

test('the fixture holds exactly the rows this file runs', () => {
  if (RECORD) return;
  expect(Object.keys(fixture).length).toBe(FAULTS.length * ENTRIES.length);
});
