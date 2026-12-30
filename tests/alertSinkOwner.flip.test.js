// tests/alertSinkOwner.flip.test.js
//
// Tenancy R2c — lib/platformDb.js sinkOwner() with its real answer (no
// seam): the operator's alert sink is the platform tenant's while env
// ALERT_SINK is exactly `platform` and that tenant can be written to, and the
// environment-wired tenant's in every other case.
//
// THE WORLD is production's shape: env IMPLICIT_TENANT_ID=3, so the wired
// tenant is 3, tenant 1 is `platform`, tenant 2 another firm.
//
// WHAT IS LOCKED
//   - the switch: unset, blank, or any value but `platform` leaves the sink
//     where it was and asks nothing of the platform tenant; a value that is
//     not understood is said once per value in the log;
//   - `platform`: the owner, the handle, owns(), about() and isSinkOwner()
//     are the platform tenant's, and the wired tenant is another tenant;
//   - the fallback, decided inside sinkOwner(): no platform tenant, one that
//     is not active, a handle lib/tenantDb will not hand out — the answer is
//     the wired tenant, and the five functions agree with one another;
//   - a fallback is told: one line in the log per change, and on the WIRED
//     store one warning when it is first used, one error once it has lasted
//     FALLBACK_ERROR_MS, again on a new UTC day — codes only, never repeated
//     at each call (before the registry's first load it waits:
//     tests/alertSinkOwner.boot.test.js);
//   - a question asked while sinkOwner() is deciding (lib/tenantDb raising
//     about the platform tenant's own credential) is answered the wired
//     tenant and does not recurse;
//   - the test seam still answers first.
//
// lib/alerting's alert() is a recorder and every handle a named object:
// nothing reaches a database. Mutation-checked by jest exit code (R2c report).
//
// Run: npx jest tests/alertSinkOwner.flip.test.js
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read once, when lib/tenant.js loads below; this file's own process.env

const mockWired = { name: 'the wired tenant (3)' };
const mockPlat = { name: 'the platform tenant (1)' };
const mockDemo = { name: 'the other firm (2)' };
const mockAlerts = [];
const mockCtl = { platThrows: null, platAsks: 0, onPlatAsk: null };

jest.mock('../startup/db', () => mockWired);
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const byId = (id) => require('../lib/tenant').byId(id);
  const isPlat = (t) => !!t && t.id === 1 && require('../lib/tenant').isTenant(t);
  return Object.freeze({
    ...real,
    getDb: (t) => {
      if (isPlat(t)) {
        mockCtl.platAsks += 1;
        if (mockCtl.onPlatAsk) mockCtl.onPlatAsk();
        if (mockCtl.platThrows) throw mockCtl.platThrows;
        return mockPlat;
      }
      return t && t === byId(2) ? mockDemo : real.getDb(t);
    },
    tenantOf: (h) => (h === mockPlat ? byId(1) : h === mockDemo ? byId(2) : real.tenantOf(h)),
  });
});
jest.mock('../lib/alerting', () => ({
  alert: jest.fn((db, o) => { mockAlerts.push({ db, o }); return Promise.resolve(); }),
}));

const tenant = require('../lib/tenant');
const platform = require('../lib/platformDb');

const W = tenant.implicit();
const P = tenant._test({ add: { id: 1, slug: 'platform' } });
const D = tenant._test({ add: { id: 2, slug: 'birch-firm' } });
const T0 = Date.parse('2026-12-30T10:00:00.000Z');
const MIN = 60 * 1000;
const unavailable = (reason) => Object.assign(new Error('no database'), { code: 'TENANT_DB_UNAVAILABLE', reason });

let lines;
let said;
let clock;
const savedEnv = process.env.ALERT_SINK;
const set = (v) => { if (v === undefined) delete process.env.ALERT_SINK; else process.env.ALERT_SINK = v; };
// what every site that asks about the sink sees, in one object
const seen = () => ({
  owner: platform.sinkOwner().id,
  handle: platform.platformDb().name,
  owns: [platform.owns(mockWired), platform.owns(mockPlat), platform.owns(mockDemo)],
  is: [platform.isSinkOwner(W), platform.isSinkOwner(P), platform.isSinkOwner(D)],
  full: [platform.about(W).full, platform.about(P).full, platform.about(D).full],
});
const WIRED_SINK = { owner: 3, handle: mockWired.name, owns: [true, false, false], is: [true, false, false], full: [true, false, false] };
const PLAT_SINK = { owner: 1, handle: mockPlat.name, owns: [false, true, false], is: [false, true, false], full: [false, true, false] };
const told = () => mockAlerts.map((a) => [a.db.name, a.o.severity, a.o.dedup_key, a.o.context.code]);

beforeEach(() => {
  mockAlerts.length = 0;
  Object.assign(mockCtl, { platThrows: null, platAsks: 0, onPlatAsk: null });
  tenant._test({ setRecord: [P, { status: 'active' }] });
  platform._test({ sinkOwner: null, reset: true });
  set(undefined);
  clock = T0;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  lines = [];
  said = [];
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { lines.push(a.map(String).join(' ')); said.push(m); });
});
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => { set(savedEnv); platform._test({ sinkOwner: null, reset: true }); });

test('the world: wired tenant 3, platform tenant 1, another firm 2', () => {
  expect(tenant.all().map((t) => [t.id, t.slug])).toEqual([[1, 'platform'], [2, 'birch-firm'], [3, '4lsg']]);
  expect(tenant.platform()).toBe(P);
  expect(tenant.implicit()).toBe(W);
});

describe('the switch', () => {
  test('unset or blank: the wired tenant, as before — the platform tenant is not asked for, nothing is said, nothing raised', () => {
    for (const v of [undefined, '', '   ']) {
      set(v);
      expect([v, seen()]).toEqual([v, WIRED_SINK]);
    }
    expect(mockCtl.platAsks).toBe(0);
    expect(lines).toEqual([]);
    expect(mockAlerts).toEqual([]);
  });

  test('any value but exactly `platform` does not move the sink, and is said once per value', () => {
    for (const v of ['Platform', 'PLATFORM', '1', 'true', ' platform', 'platform ', 'wired', 'yc_platform']) {
      set(v);
      expect([v, seen()]).toEqual([v, WIRED_SINK]);
      expect([v, seen()]).toEqual([v, WIRED_SINK]);
    }
    expect(mockCtl.platAsks).toBe(0);
    expect(mockAlerts).toEqual([]);
    expect(lines).toHaveLength(8);
    expect(lines[0]).toBe('[platformDb] env ALERT_SINK is "Platform", not "platform": the alert sink stays the wired tenant\'s');
    expect(lines[4]).toContain('" platform"');
    // a long value is cut, and the same value is not said twice in a row
    set('x'.repeat(500));
    platform.sinkOwner();
    platform.sinkOwner();
    expect(lines).toHaveLength(9);
    expect(lines[8].length).toBeLessThan(140);
  });

  test('`platform`: the platform tenant owns the sink — the handle, owns, about and isSinkOwner all follow', () => {
    set('platform');
    expect(seen()).toEqual(PLAT_SINK);
    expect(platform.about(W)).toEqual({ full: false, tenantId: 3 });
    expect(platform.about(P)).toEqual({ full: true, tenantId: 1 });
    expect(lines).toEqual([]);
    expect(mockAlerts).toEqual([]);
    // what is not the sink does not move
    expect(platform.wiredDb()).toBe(mockWired);
    expect([platform.ownsWired(mockWired), platform.ownsWired(mockPlat)]).toEqual([true, false]);
  });

  test('read at each call: the switch set and unset between two questions is followed at once', () => {
    set('platform');
    expect(platform.platformDb()).toBe(mockPlat);
    set(undefined);
    expect(platform.platformDb()).toBe(mockWired);
    set('platform');
    expect(platform.platformDb()).toBe(mockPlat);
  });

  test('the test seam answers first, whatever the switch says', () => {
    set('platform');
    platform._test({ sinkOwner: () => D });
    expect(platform.sinkOwner()).toBe(D);
    expect(platform.platformDb()).toBe(mockDemo);
    expect(mockCtl.platAsks).toBe(0);
  });
});

describe('the fallback: `platform` is asked for and the platform tenant cannot be written to', () => {
  const CASES = [
    ['its row is suspended', () => tenant._test({ setRecord: [P, { status: 'suspended' }] }), 'not_active'],
    ['it is not live (provisioning)', () => tenant._test({ setRecord: [P, { status: 'provisioning' }] }), 'no_platform_tenant'],
    ['its row is gone', () => tenant._test({ setRecord: [P, null] }), 'no_platform_tenant'],
    ['it has no credentials', () => { mockCtl.platThrows = unavailable('no_credentials'); }, 'no_credentials'],
    ['its credential cannot be used', () => { mockCtl.platThrows = unavailable('bad_credentials'); }, 'bad_credentials'],
    ['the service holds no key', () => { mockCtl.platThrows = unavailable('no_key'); }, 'no_key'],
    ['the getter throws something else', () => { mockCtl.platThrows = new TypeError('SECRET-TEXT of a firm'); }, 'no_handle'],
    ['a reason that is not a code', () => { mockCtl.platThrows = unavailable('SECRET-TEXT of a firm'); }, 'no_handle'],
    ['a reason on an error that is not lib/tenantDb\'s refusal', () => { mockCtl.platThrows = Object.assign(new Error('x'), { code: 'ER_SOMETHING', reason: 'looks_like_ours' }); }, 'no_handle'],
  ];

  test.each(CASES)('%s: the wired tenant answers, and every question agrees', (_name, arrange, code) => {
    set('platform');
    arrange();
    expect(seen()).toEqual(WIRED_SINK);
    // the property lib/guestCode.js stands on: the handle handed out is the sink's own at that moment
    expect(platform.owns(platform.platformDb())).toBe(true);
    expect(told()).toEqual([[mockWired.name, 'warning', 'alert_sink:fallback:warning:2026-12-30', code]]);
    expect(lines).toEqual([`[platformDb] env ALERT_SINK is "platform" and the platform tenant's store cannot be had (${code}): the alert sink is the wired tenant's`]);
    expect(JSON.stringify(mockAlerts) + lines.join('\n')).not.toContain('SECRET-TEXT');
    expect(said).toEqual(['error']);
  });

  test('the alert about it: one row, on the wired store, codes only', () => {
    set('platform');
    mockCtl.platThrows = unavailable('bad_credentials');
    platform.platformDb();
    expect(mockAlerts).toHaveLength(1);
    expect(mockAlerts[0].db).toBe(mockWired);
    expect(mockAlerts[0].o).toEqual({
      source: 'app', kind: 'alert_sink_fallback', group_key: 'alert_sink:fallback', severity: 'warning',
      title: 'The operator\'s alerts are being written here: the platform tenant\'s store cannot be had',
      message: expect.stringMatching(/^code bad_credentials\. Env ALERT_SINK is "platform"/),
      context: { code: 'bad_credentials' },
      dedup_key: 'alert_sink:fallback:warning:2026-12-30',
    });
  });

  test('told once, not at each question: a warning first, an error once it has lasted, and again on a new day', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_credentials');
    for (let i = 0; i < 20; i += 1) seen();
    expect(told()).toHaveLength(1);
    clock = T0 + platform.FALLBACK_ERROR_MS - 1;
    seen();
    expect(told()).toHaveLength(1);
    clock = T0 + platform.FALLBACK_ERROR_MS;
    for (let i = 0; i < 20; i += 1) seen();
    expect(told()).toEqual([
      [mockWired.name, 'warning', 'alert_sink:fallback:warning:2026-12-30', 'no_credentials'],
      [mockWired.name, 'error', 'alert_sink:fallback:error:2026-12-30', 'no_credentials'],
    ]);
    // still falling back the next UTC day: said again, as an error
    clock = Date.parse('2026-12-31T00:00:01.000Z');
    for (let i = 0; i < 5; i += 1) seen();
    expect(told().slice(2)).toEqual([[mockWired.name, 'error', 'alert_sink:fallback:error:2026-12-31', 'no_credentials']]);
    expect(lines).toHaveLength(1);
    expect(platform.FALLBACK_ERROR_MS).toBe(15 * MIN);
  });

  test('the reason changes while it lasts: one more line in the log, no second alert, and the time it has lasted is kept', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_credentials');
    seen();
    clock = T0 + 10 * MIN;
    mockCtl.platThrows = unavailable('bad_credentials');
    seen();
    seen();
    expect(told()).toHaveLength(1);
    expect(lines[1]).toBe('[platformDb] the alert sink is still the wired tenant\'s (no_credentials → bad_credentials)');
    expect(lines).toHaveLength(2);
    clock = T0 + 15 * MIN;
    seen();
    expect(told()[1]).toEqual([mockWired.name, 'error', 'alert_sink:fallback:error:2026-12-30', 'bad_credentials']);
    mockCtl.platThrows = null;
    seen();
    expect(lines[2]).toBe('[platformDb] the alert sink is the platform tenant\'s again (it was the wired tenant\'s: bad_credentials)');
  });

  test('it ends by itself: the platform tenant is the owner again at the next question, said in the log; a new fallback starts as a warning', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_credentials');
    expect(seen()).toEqual(WIRED_SINK);
    clock = T0 + 20 * MIN;
    seen();
    expect(told().map((r) => r[1])).toEqual(['warning', 'error']);
    mockCtl.platThrows = null;
    expect(seen()).toEqual(PLAT_SINK);
    expect(lines[1]).toBe('[platformDb] the alert sink is the platform tenant\'s again (it was the wired tenant\'s: no_credentials)');
    mockAlerts.length = 0;
    clock = T0 + 21 * MIN;
    mockCtl.platThrows = unavailable('no_credentials');
    seen();
    expect(told().map((r) => r[1])).toEqual(['warning']);
  });

  test('the switch taken away during a fallback: nothing more is said or raised', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_credentials');
    seen();
    set(undefined);
    clock = T0 + 60 * MIN;
    expect(seen()).toEqual(WIRED_SINK);
    expect(told()).toHaveLength(1);
    expect(lines).toHaveLength(1);
  });

  test('an alert that cannot be raised does not stop the answer', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_credentials');
    require('../lib/alerting').alert.mockImplementationOnce(() => { throw Object.assign(new Error('SECRET-TEXT'), { code: 'ECONNRESET' }); });
    expect(seen()).toEqual(WIRED_SINK);
    expect(lines[1]).toBe('[platformDb] the alert about the sink\'s fallback could not be raised: ECONNRESET');
    require('../lib/alerting').alert.mockImplementationOnce(() => Promise.reject(new Error('SECRET-TEXT')));
    clock = T0 + 15 * MIN;
    expect(seen()).toEqual(WIRED_SINK);
  });

  test('a question asked while the owner is being decided is answered the wired tenant, once, with no loop', () => {
    set('platform');
    const inner = [];
    // lib/tenantDb.js raises about the platform tenant's credential from inside getDb(): its raise() asks for the sink
    mockCtl.onPlatAsk = () => { if (inner.length < 50) inner.push(platform.platformDb().name, platform.sinkOwner().id, platform.owns(mockPlat)); };
    mockCtl.platThrows = unavailable('bad_credentials');
    expect(platform.sinkOwner()).toBe(W);
    expect(inner).toEqual([mockWired.name, 3, false]);
    expect(mockCtl.platAsks).toBe(1);
    // and when the handle IS handed out, the question asked inside is still the wired tenant's: nothing recursed
    mockCtl.platThrows = null;
    inner.length = 0;
    expect(platform.sinkOwner()).toBe(P);
    expect(inner).toEqual([mockWired.name, 3, false]);
  });
});

describe('the seam', () => {
  test('reset forgets the fallback in use and the value last said; it is jest\'s alone', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_key');
    platform.sinkOwner();
    platform._test({ reset: true });
    platform.sinkOwner();
    expect(told()).toHaveLength(2);
    const worker = process.env.JEST_WORKER_ID;
    delete process.env.JEST_WORKER_ID;
    try { expect(() => platform._test({ reset: true })).toThrow('platformDb._test is a test seam'); } finally { process.env.JEST_WORKER_ID = worker; }
  });
});
