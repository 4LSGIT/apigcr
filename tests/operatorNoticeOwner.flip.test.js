// tests/operatorNoticeOwner.flip.test.js
//
// Tenancy R3 — lib/operatorNotice.js noticeOwner() and asOperator() with their
// real answers: the operator of a notice is the platform tenant while env
// OPERATOR_NOTICES is exactly `platform` and that tenant can be had, and the
// environment-wired tenant in every other case.
//
// THE WORLD is production's shape: env IMPLICIT_TENANT_ID=3, so the wired
// tenant is 3, tenant 1 is `platform`, tenant 2 another firm.
//
// WHAT IS LOCKED
//   - the switch: unset, blank, or any value but `platform` leaves the
//     operator where it was — the wired tenant, through the wired tenant's
//     handle, the platform tenant never asked for; a value that is not
//     understood is said once per value in the log;
//   - `platform`: every tenant but the platform tenant is "another tenant" —
//     the firm too: fn runs in the platform tenant's context on the platform
//     tenant's handle with the caller's origin; the platform tenant's own
//     notice is fn(the caller's handle, null);
//   - the budget follows the operator: the firm is counted while the platform
//     tenant is the operator, and not while it is the operator itself;
//   - the fallback, decided inside noticeOwner(): no platform tenant, one that
//     is not active, a handle lib/tenantDb will not hand out, settings never
//     read — the wired tenant is the operator for that notice;
//   - a fallback is told: one line in the log per change, and through the
//     alert sink one warning when it is first used, one error once it has
//     lasted FALLBACK_ERROR_MS, again on a new UTC day — codes only;
//     settings not read yet waits FALLBACK_BOOT_GRACE_MS (so does the state
//     before the registry's first load: tests/operatorNoticeOwner.boot.test.js);
//   - the two switches are two: ALERT_SINK alone does not move the notices,
//     OPERATOR_NOTICES alone does not move the sink, and the alert about the
//     notices' fallback lands wherever the sink is at that moment;
//   - a question about the sink asked while the notices' owner is being
//     decided is answered and does not loop.
//
// lib/alerting's alert() is a recorder and every handle a named object:
// nothing reaches a database. lib/platformDb.js, lib/firmConfig.js and
// lib/tenant.js are the real ones. Mutation-checked by jest exit code (R3
// report).
//
// Run: npx jest tests/operatorNoticeOwner.flip.test.js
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
const firmConfig = require('../lib/firmConfig');
const notice = require('../lib/operatorNotice');

const W = tenant.implicit();
const P = tenant._test({ add: { id: 1, slug: 'platform' } });
const D = tenant._test({ add: { id: 2, slug: 'birch-firm' } });
const T0 = Date.parse('2026-12-30T10:00:00.000Z');
const MIN = 60 * 1000;
const unavailable = (reason) => Object.assign(new Error('no database'), { code: 'TENANT_DB_UNAVAILABLE', reason });
const OWN = { name: 'the handle the caller gave' };

let lines;
let said;
let clock;
let settingsReads;
const saved = { notices: process.env.OPERATOR_NOTICES, sink: process.env.ALERT_SINK };
const setEnv = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
const set = (v) => setEnv('OPERATOR_NOTICES', v);
const setSink = (v) => setEnv('ALERT_SINK', v);

// One notice from tenant `t`: what fn was handed and where it ran.
const ask = (t, db = OWN) => tenant.run(t, () => notice.asOperator(db, (sendDb, origin) => ({
  db: sendDb.name, as: tenant.current().id, from: origin ? origin.id : null, tag: origin ? origin.tag : null, line: origin ? origin.line : null,
}), { kind: 'alert' }));
// what every tenant's notice sees, in one object
const seen = () => ({ owner: notice.noticeOwner().id, firm: ask(W), demo: ask(D), platform: ask(P) });
const other = (db, as, id, slug) => ({ db, as, from: id, tag: `[tenant ${id} ${slug}] `, line: `From tenant ${id} (${slug}).` });
const own = (as) => ({ db: OWN.name, as, from: null, tag: null, line: null });
const WIRED_OP = { owner: 3, firm: own(3), demo: other(mockWired.name, 3, 2, 'birch-firm'), platform: other(mockWired.name, 3, 1, 'platform') };
const PLAT_OP = { owner: 1, firm: other(mockPlat.name, 1, 3, '4lsg'), demo: other(mockPlat.name, 1, 2, 'birch-firm'), platform: own(1) };
const told = () => mockAlerts.map((a) => [a.db.name, a.o.kind, a.o.severity, a.o.dedup_key, a.o.context.code]);
const warned = (code, day = '2026-12-30') => [mockWired.name, 'operator_notice_fallback', 'warning', `operator_notice:fallback:warning:${day}`, code];
const errored = (code, day = '2026-12-30') => [mockWired.name, 'operator_notice_fallback', 'error', `operator_notice:fallback:error:${day}`, code];

/** The platform tenant's settings: read (a database that answers) or never read (one that does not answer). */
async function platformSettings(read) {
  settingsReads = 0;
  const db = { query: () => { settingsReads += 1; return read ? Promise.resolve([[{ key: 'email_it', value: 'ops@platform.example.test' }], []]) : new Promise(() => {}); } };
  firmConfig._test({ tenant: P, resetCache: true, db });
  if (read) await firmConfig.prime(P);
}

beforeEach(async () => {
  mockAlerts.length = 0;
  Object.assign(mockCtl, { platThrows: null, platAsks: 0, onPlatAsk: null });
  tenant._test({ setRecord: [P, { status: 'active' }] });
  platform._test({ sinkOwner: null, reset: true });
  notice._test({ reset: true });
  set(undefined);
  setSink(undefined);
  await platformSettings(true);
  clock = T0;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  lines = [];
  said = [];
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { lines.push(a.map(String).join(' ')); said.push(m); });
});
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => { set(saved.notices); setSink(saved.sink); platform._test({ sinkOwner: null, reset: true }); notice._test({ reset: true }); });

test('the world: wired tenant 3, platform tenant 1, another firm 2 — and the platform tenant\'s settings have been read', () => {
  expect(tenant.all().map((t) => [t.id, t.slug])).toEqual([[1, 'platform'], [2, 'birch-firm'], [3, '4lsg']]);
  expect(tenant.platform()).toBe(P);
  expect(tenant.implicit()).toBe(W);
  expect(firmConfig.rowState('email_it', P).loaded).toBe(true);
});

describe('the switch', () => {
  test('unset or blank: the wired tenant, as before — the platform tenant is not asked for, nothing is said, nothing raised', () => {
    for (const v of [undefined, '', '   ']) {
      set(v);
      expect([v, seen()]).toEqual([v, WIRED_OP]);
      expect(notice.noticeOwner()).toBe(W);
    }
    expect(mockCtl.platAsks).toBe(0);
    expect(lines).toEqual([]);
    expect(mockAlerts).toEqual([]);
  });

  test('any value but exactly `platform` does not move the notices, and is said once per value', () => {
    for (const v of ['Platform', 'PLATFORM', '1', 'true', ' platform', 'platform ', 'wired', 'yc_platform']) {
      set(v);
      expect([v, seen()]).toEqual([v, WIRED_OP]);
      expect([v, seen()]).toEqual([v, WIRED_OP]);
    }
    expect(mockCtl.platAsks).toBe(0);
    expect(mockAlerts).toEqual([]);
    expect(lines).toHaveLength(8);
    expect(said).toEqual(Array(8).fill('error'));
    expect(lines[0]).toBe('[operatorNotice] env OPERATOR_NOTICES is "Platform", not "platform": the operator of a notice stays the wired tenant');
    expect(lines[4]).toContain('" platform"');
    // a long value is cut, and the same value is not said twice in a row
    set('x'.repeat(500));
    notice.noticeOwner();
    notice.noticeOwner();
    expect(lines).toHaveLength(9);
    expect(lines[8].length).toBeLessThan(150);
  });

  test('`platform`: the platform tenant is the operator — the firm is another tenant, and the platform tenant\'s own notice runs where it stands', () => {
    set('platform');
    expect(seen()).toEqual(PLAT_OP);
    expect(notice.noticeOwner()).toBe(P);
    expect(lines).toEqual([]);
    expect(mockAlerts).toEqual([]);
    // the platform tenant's own notice gets the SAME handle object the caller gave, and no origin
    const got = tenant.run(P, () => notice.asOperator(OWN, (sendDb, origin) => [sendDb, origin]));
    expect(got[0]).toBe(OWN);
    expect(got[1]).toBeNull();
    // another tenant's gets the platform tenant's handle itself, and a frozen origin
    const firm = tenant.run(W, () => notice.asOperator(OWN, (sendDb, origin) => [sendDb, origin]));
    expect(firm[0]).toBe(mockPlat);
    expect(firm[1]).toEqual({ id: 3, slug: '4lsg', tag: '[tenant 3 4lsg] ', line: 'From tenant 3 (4lsg).' });
    expect(Object.isFrozen(firm[1])).toBe(true);
  });

  test('read at each call: the switch set and unset between two notices is followed at once', () => {
    expect(ask(W)).toEqual(WIRED_OP.firm);
    set('platform');
    expect(ask(W)).toEqual(PLAT_OP.firm);
    set(undefined);
    expect(ask(W)).toEqual(WIRED_OP.firm);
    expect(lines).toEqual([]);
  });

  test('no tenant in context, with three registered: NO_TENANT whatever the switch says, and nobody is asked for', () => {
    for (const v of [undefined, 'platform']) {
      set(v);
      let err = null;
      try { notice.asOperator(OWN, () => 'ran'); } catch (e) { err = e; }
      expect([v, err && err.code]).toEqual([v, 'NO_TENANT']);
    }
    expect(mockCtl.platAsks).toBe(0);
  });

  test('a throw inside fn is the caller\'s, in both worlds, and a promise is handed back as it is', async () => {
    for (const v of [undefined, 'platform']) {
      set(v);
      expect(() => tenant.run(D, () => notice.asOperator(OWN, () => { throw new Error('the site failed'); }))).toThrow('the site failed');
      await expect(tenant.run(D, () => notice.asOperator(OWN, async (sendDb, origin) => `${sendDb.name}|${tenant.current().id}|${origin.id}`))).resolves.toBe(v ? `${mockPlat.name}|1|2` : `${mockWired.name}|3|2`);
    }
  });
});

describe('the two switches are two', () => {
  test('ALERT_SINK=platform alone: the sink is the platform tenant\'s and the notices stay the wired tenant\'s', () => {
    setSink('platform');
    expect(platform.sinkOwner()).toBe(P);
    expect(seen()).toEqual(WIRED_OP);
  });

  test('OPERATOR_NOTICES=platform alone: the notices are the platform tenant\'s and the sink stays the wired tenant\'s', () => {
    set('platform');
    expect(seen()).toEqual(PLAT_OP);
    expect(platform.sinkOwner()).toBe(W);
    expect(platform.platformDb()).toBe(mockWired);
  });

  test('the sink\'s test seam does not answer for the notices', () => {
    platform._test({ sinkOwner: () => D });
    expect(seen()).toEqual(WIRED_OP);
    set('platform');
    expect(seen()).toEqual(PLAT_OP);
  });

  test('both set: both the platform tenant\'s', () => {
    set('platform');
    setSink('platform');
    expect(seen()).toEqual(PLAT_OP);
    expect(platform.platformDb()).toBe(mockPlat);
    expect(mockAlerts).toEqual([]);
  });
});

describe('the budget follows the operator', () => {
  const B = notice._test().BUDGET;
  const spend = (t, n) => { let over = 0; for (let i = 0; i < n; i += 1) { try { ask(t); } catch (e) { if (e.code !== 'OPERATOR_NOTICE_BUDGET') throw e; over += 1; } } return over; };

  test('while the platform tenant is the operator the firm is counted like any other tenant; the platform tenant never is', () => {
    set('platform');
    expect(spend(W, B)).toBe(0);
    expect(spend(W, 3)).toBe(3);
    expect(spend(P, B + 5)).toBe(0);
    expect(spend(D, B)).toBe(0);                       // per origin tenant: the other firm's budget is its own
    expect(spend(D, 1)).toBe(1);
    expect(lines.filter((l) => /more than 30 "alert" notices/.test(l))).toEqual([
      '[operatorNotice] tenant 3: more than 30 "alert" notices in an hour — not sent until the window clears',
      '[operatorNotice] tenant 2: more than 30 "alert" notices in an hour — not sent until the window clears',
    ]);
  });

  test('with the switch unset the firm is the operator and is never counted; the platform tenant is another tenant and is', () => {
    expect(spend(W, B + 5)).toBe(0);
    expect(spend(P, B)).toBe(0);
    expect(spend(P, 2)).toBe(2);
  });

  test('during a fallback the firm is the operator for that notice: not counted, and nothing it sent then is held against it', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_credentials');
    expect(spend(W, B + 5)).toBe(0);
    mockCtl.platThrows = null;
    expect(spend(W, B)).toBe(0);
    expect(spend(W, 1)).toBe(1);
  });
});

describe('the fallback: `platform` is asked for and the platform tenant cannot be had', () => {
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

  test.each(CASES)('%s: the wired tenant is the operator for the notice, told once', (_name, arrange, code) => {
    set('platform');
    arrange();
    expect(seen()).toEqual(WIRED_OP);
    expect(told()).toEqual([warned(code)]);
    expect(lines).toEqual([`[operatorNotice] env OPERATOR_NOTICES is "platform" and the platform tenant cannot be had (${code}): the operator of this notice is the wired tenant`]);
    expect(JSON.stringify(mockAlerts) + lines.join('\n')).not.toContain('SECRET-TEXT');
    expect(said).toEqual(['error']);
  });

  test('the handle is lost between the question and the taking of it: still the wired tenant, the code no_handle', () => {
    set('platform');
    mockCtl.onPlatAsk = () => { if (mockCtl.platAsks === 2) mockCtl.platThrows = unavailable('no_credentials'); };
    try {
      expect(notice.noticeOwner().id).toBe(3);
      expect(mockCtl.platAsks).toBe(2);   // the question, then the taking — the alert asks the sink, which is the wired tenant's here
    } finally { mockCtl.onPlatAsk = null; }
    expect(told()).toEqual([warned('no_handle')]);
  });

  test('platformNow() itself never throws: a handle lost between its two asks is the code, never the error or its text', () => {
    mockCtl.onPlatAsk = () => { if (mockCtl.platAsks === 2) mockCtl.platThrows = new TypeError('SECRET-TEXT of a firm'); };
    let got;
    try {
      expect(() => { got = platform.platformNow(); }).not.toThrow();
    } finally { mockCtl.onPlatAsk = null; }
    expect(mockCtl.platAsks).toBe(2);
    expect(got).toEqual({ who: null, db: null, why: 'no_handle' });
  });

  test('the telling itself throws (a log line that cannot be written): the notice still goes out, by the wired tenant', () => {
    set('platform');
    mockCtl.platThrows = unavailable('bad_credentials');
    console.error.mockImplementation(() => { throw new Error('the log is gone'); });
    expect(seen()).toEqual(WIRED_OP);
    // and the way back, with the line about it unwritable too: the platform tenant is the operator again
    mockCtl.platThrows = null;
    console.log.mockImplementation(() => { throw new Error('the log is gone'); });
    expect(seen()).toEqual(PLAT_OP);
  });

  test('the alert about it: one row through the sink, codes only', () => {
    set('platform');
    mockCtl.platThrows = unavailable('bad_credentials');
    ask(D);
    expect(mockAlerts).toHaveLength(1);
    expect(mockAlerts[0].db).toBe(mockWired);
    expect(mockAlerts[0].o).toEqual({
      source: 'app', kind: 'operator_notice_fallback', group_key: 'operator_notice:fallback', severity: 'warning',
      title: 'Notices to the operator are being sent by the wired tenant: the platform tenant cannot be had',
      message: expect.stringMatching(/^code bad_credentials\. Env OPERATOR_NOTICES is "platform"/),
      context: { code: 'bad_credentials' },
      dedup_key: 'operator_notice:fallback:warning:2026-12-30',
    });
    expect(mockAlerts[0].o.message).not.toMatch(/birch|4lsg|example/);
  });

  test('the alert lands where the sink is at that moment: the platform tenant\'s store when it is the sink and can be written to', async () => {
    set('platform');
    setSink('platform');
    await platformSettings(false);                     // the handle is there, the settings were never read
    clock = T0;
    expect(ask(W)).toEqual(WIRED_OP.firm);
    clock = T0 + platform.FALLBACK_BOOT_GRACE_MS;
    expect(ask(W)).toEqual(WIRED_OP.firm);
    expect(told()).toEqual([[mockPlat.name, 'operator_notice_fallback', 'warning', 'operator_notice:fallback:warning:2026-12-30', 'settings_not_loaded']]);
    // and the wired tenant's store when the sink falls back with it (each duty tells its own fallback)
    mockAlerts.length = 0;
    notice._test({ reset: true });
    mockCtl.platThrows = unavailable('no_key');
    ask(W);
    expect(told().sort()).toEqual([
      [mockWired.name, 'alert_sink_fallback', 'warning', 'alert_sink:fallback:warning:2026-12-30', 'no_key'],
      [mockWired.name, 'operator_notice_fallback', 'warning', 'operator_notice:fallback:warning:2026-12-30', 'no_key'],
    ]);
  });

  test('told once, not at each notice: a warning first, an error once it has lasted, and again on a new day', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_credentials');
    for (let i = 0; i < 20; i += 1) notice.noticeOwner();
    expect(told()).toHaveLength(1);
    clock = T0 + platform.FALLBACK_ERROR_MS - 1;
    notice.noticeOwner();
    expect(told()).toHaveLength(1);
    clock = T0 + platform.FALLBACK_ERROR_MS;
    for (let i = 0; i < 20; i += 1) notice.noticeOwner();
    expect(told()).toEqual([warned('no_credentials'), errored('no_credentials')]);
    // still falling back the next UTC day: said again, as an error
    clock = Date.parse('2026-12-31T00:00:01.000Z');
    for (let i = 0; i < 5; i += 1) notice.noticeOwner();
    expect(told().slice(2)).toEqual([errored('no_credentials', '2026-12-31')]);
    expect(lines).toHaveLength(1);
  });

  test('the reason changes while it lasts: one more line in the log, no second alert, and the time it has lasted is kept', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_credentials');
    notice.noticeOwner();
    clock = T0 + 10 * MIN;
    mockCtl.platThrows = unavailable('bad_credentials');
    notice.noticeOwner();
    notice.noticeOwner();
    expect(told()).toHaveLength(1);
    expect(lines[1]).toBe('[operatorNotice] the operator of a notice is still the wired tenant (no_credentials → bad_credentials)');
    expect(lines).toHaveLength(2);
    clock = T0 + 15 * MIN;
    notice.noticeOwner();
    expect(told()[1]).toEqual(errored('bad_credentials'));
    mockCtl.platThrows = null;
    expect(notice.noticeOwner()).toBe(P);
    expect(lines[2]).toBe('[operatorNotice] the operator of a notice is the platform tenant again (it was the wired tenant: bad_credentials)');
    expect(said).toEqual(['error', 'error', 'log']);
  });

  test('it ends by itself: the platform tenant is the operator again at the next notice; a new fallback starts as a warning', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_credentials');
    expect(seen()).toEqual(WIRED_OP);
    clock = T0 + 20 * MIN;
    notice.noticeOwner();
    expect(told().map((r) => r[2])).toEqual(['warning', 'error']);
    mockCtl.platThrows = null;
    expect(seen()).toEqual(PLAT_OP);
    mockAlerts.length = 0;
    clock = T0 + 21 * MIN;
    mockCtl.platThrows = unavailable('no_credentials');
    notice.noticeOwner();
    expect(told().map((r) => r[2])).toEqual(['warning']);
  });

  test('the switch taken away during a fallback: nothing more is said or raised', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_credentials');
    notice.noticeOwner();
    set(undefined);
    clock = T0 + 60 * MIN;
    expect(seen()).toEqual(WIRED_OP);
    expect(told()).toHaveLength(1);
    expect(lines).toHaveLength(1);
  });

  test('an alert that cannot be raised does not stop the notice', () => {
    set('platform');
    mockCtl.platThrows = unavailable('no_credentials');
    require('../lib/alerting').alert.mockImplementationOnce(() => { throw Object.assign(new Error('SECRET-TEXT'), { code: 'ECONNRESET' }); });
    expect(ask(D)).toEqual(WIRED_OP.demo);
    expect(lines[1]).toBe('[operatorNotice] the alert about the notices\' fallback could not be raised: ECONNRESET');
    require('../lib/alerting').alert.mockImplementationOnce(() => Promise.reject(new Error('SECRET-TEXT')));
    clock = T0 + 15 * MIN;
    expect(ask(D)).toEqual(WIRED_OP.demo);
    expect(lines.join('\n')).not.toContain('SECRET-TEXT');
  });

  test('a question about the sink asked while the notices\' owner is being decided is answered, with no loop', () => {
    set('platform');
    setSink('platform');
    const inner = [];
    // lib/tenantDb.js raises about the platform tenant's credential from inside getDb(): its raise() asks for the sink
    mockCtl.onPlatAsk = () => { if (inner.length < 50) inner.push(platform.platformDb().name); };
    mockCtl.platThrows = unavailable('bad_credentials');
    expect(notice.noticeOwner()).toBe(W);
    // Three asks for the platform tenant's handle, and no more: the notices' own; the sink's decision made inside it (the
    // question asked inside THAT is answered the wired tenant at once); and the sink's again when the fallback is told.
    expect(inner).toEqual([mockWired.name, mockWired.name, mockWired.name]);
    expect(mockCtl.platAsks).toBe(3);
  });
});

describe('the platform tenant\'s settings have never been read', () => {
  test('the wired tenant is the operator meanwhile, the read is started, and nothing is alerted inside the boot grace', async () => {
    set('platform');
    await platformSettings(false);
    expect(firmConfig.rowState('email_it', P).loaded).toBe(false);
    const before = settingsReads;
    expect(seen()).toEqual(WIRED_OP);
    expect(settingsReads).toBeGreaterThanOrEqual(1);
    expect(before).toBeLessThanOrEqual(1);
    expect(lines).toEqual(['[operatorNotice] env OPERATOR_NOTICES is "platform" and the platform tenant cannot be had (settings_not_loaded): the operator of this notice is the wired tenant']);
    expect(said).toEqual(['warn']);                    // every boot's state: a warning line, not an error
    clock = T0 + platform.FALLBACK_BOOT_GRACE_MS - 1;
    notice.noticeOwner();
    expect(mockAlerts).toEqual([]);
    clock = T0 + platform.FALLBACK_BOOT_GRACE_MS;
    notice.noticeOwner();
    notice.noticeOwner();
    expect(told()).toEqual([warned('settings_not_loaded')]);
    clock = T0 + platform.FALLBACK_ERROR_MS;
    notice.noticeOwner();
    expect(told()).toEqual([warned('settings_not_loaded'), errored('settings_not_loaded')]);
    expect(platform.FALLBACK_BOOT_GRACE_MS).toBe(2 * MIN);
    expect(platform.FALLBACK_ERROR_MS).toBe(15 * MIN);
  });

  test('once they are read the platform tenant is the operator at the next notice, and the log says so', async () => {
    set('platform');
    await platformSettings(false);
    expect(ask(W)).toEqual(WIRED_OP.firm);
    await platformSettings(true);
    expect(ask(W)).toEqual(PLAT_OP.firm);
    expect(lines[1]).toBe('[operatorNotice] the operator of a notice is the platform tenant again (it was the wired tenant: settings_not_loaded)');
    expect(mockAlerts).toEqual([]);
  });

  test('a settings cache that cannot be asked at all counts as not read', () => {
    set('platform');
    const spy = jest.spyOn(firmConfig, 'rowState').mockImplementation(() => { throw new Error('SECRET-TEXT'); });
    expect(seen()).toEqual(WIRED_OP);
    expect(spy).toHaveBeenCalledWith('email_it', P);
    expect(lines[0]).toContain('(settings_not_loaded)');
    expect(lines.join('\n')).not.toContain('SECRET-TEXT');
  });
});

describe('the seam', () => {
  test('reset forgets the fallback in use and the value last said', () => {
    set('Platform');
    notice.noticeOwner();
    notice._test({ reset: true });
    notice.noticeOwner();
    expect(lines).toHaveLength(2);
    set('platform');
    mockCtl.platThrows = unavailable('no_key');
    notice.noticeOwner();
    notice._test({ reset: true });
    notice.noticeOwner();
    expect(told()).toHaveLength(2);
  });

  test('the module exports the owner beside what it always did', () => {
    expect(Object.keys(notice)).toEqual(['noticeOwner', 'asOperator', 'mark', '_test']);
  });
});
