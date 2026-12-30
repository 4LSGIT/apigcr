// tests/alertSinkOwner.seam.test.js
//
// Tenancy R2a — the operator's alert sink has ONE owner, lib/platformDb.js
// sinkOwner(), and every site follows it. Its answer today is the
// environment-wired tenant; this suite puts ANOTHER tenant in its place and
// shows that the sites follow, which is what moving the sink (R2c) stands on.
//
// THE WORLD is production's shape: env IMPLICIT_TENANT_ID=3, so the wired
// tenant is 3 (the firm), tenant 1 is `platform` (lib/tenant.js platform()
// answers it) and tenant 2 is another firm. The substituted owner is
// tenant.platform() itself, through platformDb._test({ sinkOwner }).
//
// WHAT IS LOCKED, with the platform tenant as the owner
//   (a) which database the operator's alert is written into: tenant 1's, and
//       no other — lib/platformDb.js platformDb / owns, a tick that could not
//       fan out, a boot step, a 5xx, a saturated guest-code lane;
//   (b) is THIS tenant the owner: the platform tenant's own fault is ONE row
//       with the text on the sink; the WIRED tenant is then another tenant —
//       a coded row on the sink, the text in its own database (about, raise,
//       raise5xx, the tick's failed pass) or in the process log (a boot step);
//   (c) nothing is kept: a module given the sink's handle while one tenant
//       owned it alerts on the other's once the owner changes;
//   and what does NOT move with the sink: wiredDb() — the build floor, the
//       health probe's default database, an operator notice's handle.
// With the seam off (the real answer) every one of these is what it was.
//
// lib/alerting's alert() is a recorder and every handle a named object:
// nothing reaches a database. The real lib/alerting.js with another owner:
// tests/alertSinkOwner.alerting.test.js. Every name and text is invented.
// Mutation-checked by jest exit code (R2a report).
//
// Run: npx jest tests/alertSinkOwner.seam.test.js
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read once, when lib/tenant.js loads below; this file's own process.env
process.env.GUEST_CODE_MAX_CHILDREN = '4';
process.env.GUEST_CODE_TIMEOUT_MS = '6000';
process.env.GUEST_CODE_QUEUE_WAIT_MS_PREVIEW = '20000';
process.env.GUEST_CODE_MAX_QUEUE_PREVIEW = '1';

const mockHandle = (name) => {
  const h = { name, calls: [], floor: null };
  h.query = jest.fn(async (q) => {
    const sql = typeof q === 'string' ? q : q.sql;
    h.calls.push(sql);
    if (/SELECT 1 AS ok/.test(sql)) return [[{ ok: 1 }], []];
    if (/min_client_build/.test(sql)) return [h.floor === null ? [] : [{ value: h.floor }], []];
    return [[], []];
  });
  return h;
};
const mockWired = mockHandle('the wired tenant (3)');
const mockPlat = mockHandle('the platform tenant (1)');
const mockDemo = mockHandle('the other firm (2)');
const mockAlerts = [];

jest.mock('../startup/db', () => mockWired);
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const byId = (id) => require('../lib/tenant').byId(id);
  return Object.freeze({
    ...real,
    getDb: (t) => (t && t === byId(1) ? mockPlat : t && t === byId(2) ? mockDemo : real.getDb(t)),
    tenantOf: (h) => (h === mockPlat ? byId(1) : h === mockDemo ? byId(2) : real.tenantOf(h)),
  });
});
jest.mock('../lib/alerting', () => ({
  ...jest.requireActual('../lib/alerting'),
  alert: jest.fn((db, o) => { mockAlerts.push({ db, o }); return Promise.resolve(); }),
}));

const cp = require('child_process');
const { EventEmitter } = require('events');
const tenant = require('../lib/tenant');
const tenantDb = require('../lib/tenantDb');
const platform = require('../lib/platformDb');
const firmConfig = require('../lib/firmConfig');
const tickFanOut = require('../lib/tickFanOut');
const errorMiddleware = require('../lib/errorMiddleware');
const guestCode = require('../lib/guestCode');
const appBuild = require('../lib/appBuild');
const healthProbe = require('../lib/healthProbe');
const operatorNotice = require('../lib/operatorNotice');
const init = require('../startup/init');

jest.setTimeout(30000);

const W = tenant.implicit();
const P = tenant._test({ add: { id: 1, slug: 'platform' } });
const D = tenant._test({ add: { id: 2, slug: 'birch-firm' } });
const settingsOk = { query: async () => [[]] };

const asPlatform = () => platform._test({ sinkOwner: () => tenant.platform() });
const asToday = () => platform._test({ sinkOwner: null });
const where = () => mockAlerts.map((a) => a.db.name);
const settle = () => new Promise((r) => setImmediate(r));
const SECRET = 'PLUM-ORCHARD row 41';
let lines;

beforeAll(() => {
  for (const t of [P, D]) firmConfig._test({ db: settingsOk, tenant: t });
});
beforeEach(() => {
  mockAlerts.length = 0;
  for (const h of [mockWired, mockPlat, mockDemo]) { h.calls.length = 0; h.query.mockClear(); h.floor = null; }
  tickFanOut._test({ resetFailures: true });
  lines = [];
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { lines.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')); });
});
afterEach(() => { asToday(); jest.restoreAllMocks(); });

test('the world: the wired tenant is 3, the platform tenant is tenant 1, and each handle is known as its tenant\'s', () => {
  expect(tenant.all().map((t) => [t.id, t.slug])).toEqual([[1, 'platform'], [2, 'birch-firm'], [3, '4lsg']]);
  expect(tenant.platform()).toBe(P);
  expect(tenant.implicit()).toBe(W);
  expect([tenantDb.getDb(W), tenantDb.getDb(P), tenantDb.getDb(D)]).toEqual([mockWired, mockPlat, mockDemo]);
  expect([mockWired, mockPlat, mockDemo].map((h) => tenantDb.tenantOf(h))).toEqual([W, P, D]);
});

describe('lib/platformDb.js: one answer, and everything else asks it', () => {
  test('today the owner is the wired tenant — the handle, owns, about, exactly as before', () => {
    expect(platform.sinkOwner()).toBe(W);
    expect(platform.platformDb()).toBe(mockWired);
    expect([platform.owns(mockWired), platform.owns(mockPlat), platform.owns(mockDemo)]).toEqual([true, false, false]);
    expect([platform.isSinkOwner(W), platform.isSinkOwner(P), platform.isSinkOwner(null)]).toEqual([true, false, false]);
    expect(platform.about(W)).toEqual({ full: true, tenantId: 3 });
    expect(platform.about(P)).toEqual({ full: false, tenantId: 1 });
    expect(platform.about(null)).toEqual({ full: false, tenantId: null });
  });

  test('another owner: the handle, owns and about all follow it; the wired tenant is another tenant', () => {
    asPlatform();
    expect(platform.sinkOwner()).toBe(P);
    expect(platform.platformDb()).toBe(mockPlat);
    expect([platform.owns(mockWired), platform.owns(mockPlat), platform.owns(mockDemo)]).toEqual([false, true, false]);
    expect([platform.isSinkOwner(W), platform.isSinkOwner(P), platform.isSinkOwner(D)]).toEqual([false, true, false]);
    expect(platform.about(P)).toEqual({ full: true, tenantId: 1 });
    expect(platform.about(W)).toEqual({ full: false, tenantId: 3 });
    expect(platform.about(D)).toEqual({ full: false, tenantId: 2 });
    expect(platform.about(undefined)).toEqual({ full: false, tenantId: null });
  });

  test('the owner is asked again at every call: nothing is kept from the call before', () => {
    const answers = [P, W, D];
    let n = 0;
    platform._test({ sinkOwner: () => answers[n++ % 3] });
    expect([platform.platformDb(), platform.platformDb(), platform.platformDb(), platform.platformDb()]).toEqual([mockPlat, mockWired, mockDemo, mockPlat]);
  });

  test('wiredDb() and ownsWired() do not move with the sink', () => {
    asPlatform();
    expect(platform.wiredDb()).toBe(mockWired);
    expect([platform.ownsWired(mockWired), platform.ownsWired(mockPlat)]).toEqual([true, false]);
  });

  test('the seam takes a function or null, and nothing else', () => {
    expect(() => platform._test({ sinkOwner: P })).toThrow(TypeError);
    expect(platform.sinkOwner()).toBe(W);
  });

  test('the seam is jest\'s alone: outside a jest worker it throws and names no owner', () => {
    const worker = process.env.JEST_WORKER_ID;
    expect(worker).toBeDefined();
    delete process.env.JEST_WORKER_ID;
    try {
      expect(() => platform._test({ sinkOwner: () => P })).toThrow('platformDb._test is a test seam');
      expect(() => platform._test({ sinkOwner: null })).toThrow('platformDb._test is a test seam');
      expect(() => platform._test()).toThrow('platformDb._test is a test seam');
      expect(platform.sinkOwner()).toBe(W);
      expect(platform.platformDb()).toBe(mockWired);
    } finally {
      process.env.JEST_WORKER_ID = worker;
    }
    expect(process.env.JEST_WORKER_ID).toBe(worker);
  });

  const FULL = { kind: 'k', title: 'with the text', message: SECRET };
  const CODED = { kind: 'k', title: 'codes', message: 'code X' };
  test('raise(): the owner\'s own fault is ONE row with the text on the sink', () => {
    asPlatform();
    platform.raise(P, FULL, CODED);
    expect(mockAlerts).toEqual([{ db: mockPlat, o: FULL }]);
  });
  test('raise(): the wired tenant\'s fault is a coded row on the sink and the text in ITS OWN database', () => {
    asPlatform();
    platform.raise(W, FULL, CODED);
    expect(mockAlerts).toEqual([{ db: mockPlat, o: CODED }, { db: mockWired, o: FULL }]);
  });
  test('raise(): any other tenant\'s likewise; today the wired tenant\'s is the one row with the text', () => {
    asPlatform();
    platform.raise(D, FULL, CODED);
    expect(mockAlerts).toEqual([{ db: mockPlat, o: CODED }, { db: mockDemo, o: FULL }]);
    mockAlerts.length = 0;
    asToday();
    platform.raise(W, FULL, CODED);
    expect(mockAlerts).toEqual([{ db: mockWired, o: FULL }]);
  });
});

describe('a 5xx (lib/errorMiddleware.js raise5xx, the one place both emitters raise from)', () => {
  const req = (t, n) => ({ tenant: t, method: 'GET', originalUrl: `/api/r2a-${n}/41?q=${SECRET}`, baseUrl: '', route: { path: `/api/r2a-${n}/:id` }, auth: null });
  const fault = { status: 500, titleStatus: 500, message: `Error: ${SECRET}`, user: 'wren.tester' };
  const seams = () => ({ platformDb: platform.platformDb });

  test('the wired tenant\'s request, another owner: codes on the sink, the text in the wired tenant\'s own database', () => {
    asPlatform();
    errorMiddleware.raise5xx(seams(), req(W, 'a'), fault);
    expect(where()).toEqual([mockPlat.name, mockWired.name]);
    expect(mockAlerts[0].o.group_key).toMatch(/^route_500:t3:/);
    expect(JSON.stringify(mockAlerts[0].o)).not.toContain('PLUM');
    expect(JSON.stringify(mockAlerts[0].o)).not.toContain('wren');
    expect(mockAlerts[1].o.message).toContain(SECRET);
  });
  test('the owner\'s own request: one row with the text on the sink', () => {
    asPlatform();
    errorMiddleware.raise5xx(seams(), req(P, 'b'), fault);
    expect(where()).toEqual([mockPlat.name]);
    expect(mockAlerts[0].o.message).toContain(SECRET);
    expect(mockAlerts[0].o.group_key).not.toMatch(/^route_500:t\d/);
  });
  test('today: the wired tenant\'s request is the one row with the text', () => {
    errorMiddleware.raise5xx(seams(), req(W, 'c'), fault);
    expect(where()).toEqual([mockWired.name]);
    expect(mockAlerts[0].o.message).toContain(SECRET);
  });
});

describe('the tick fan-out (lib/tickFanOut.js)', () => {
  const boom = () => Object.assign(new Error(`Deadlock found — ${SECRET}`), { code: 'ER_LOCK_DEADLOCK' });
  const failing = (who) => async (t) => { if (t === who) throw boom(); return {}; };

  test('the wired tenant\'s pass fails, another owner: a code on the sink, the text in the wired tenant\'s own database', async () => {
    asPlatform();
    await tickFanOut.runAll('process-jobs', [P, D, W], failing(W), 5000);
    expect(where()).toEqual([mockPlat.name, mockWired.name]);
    expect(mockAlerts[0].o.title).toBe('The process-jobs tick failed for tenant 3');
    expect(JSON.stringify(mockAlerts[0].o)).not.toContain('PLUM');
    expect(mockAlerts[1].o.message).toContain(SECRET);
  });
  test('the owner\'s own pass fails: one row with the text on the sink', async () => {
    asPlatform();
    await tickFanOut.runAll('process-jobs', [P, D, W], failing(P), 5000);
    expect(where()).toEqual([mockPlat.name]);
    expect(mockAlerts[0].o.title).toBe('The process-jobs tick failed for this firm');
    expect(mockAlerts[0].o.message).toContain(SECRET);
  });
  test('today: the wired tenant\'s is the one row with the text, the platform tenant\'s is coded with its text in its own', async () => {
    await tickFanOut.runAll('process-jobs', [P, D, W], failing(W), 5000);
    expect(where()).toEqual([mockWired.name]);
    expect(mockAlerts[0].o.message).toContain(SECRET);
    mockAlerts.length = 0;
    await tickFanOut.runAll('mailbox-ingest', [P, D, W], failing(P), 5000);
    expect(where()).toEqual([mockWired.name, mockPlat.name]);
    expect(JSON.stringify(mockAlerts[0].o)).not.toContain('PLUM');
  });
  test('a tick that could not fan out is told to the sink\'s owner, whoever that is', () => {
    const call = { tenant: W, auth: { type: 'api_key', key_id: 9, key_label: 'scheduler', scopes: ['route:/process-jobs'] } };
    asPlatform();
    expect(tickFanOut.plan(call, 'process-jobs')).toBeNull();
    expect(mockAlerts.map((a) => [a.db.name, a.o.kind])).toEqual([[mockPlat.name, 'tick_no_fanout']]);
    mockAlerts.length = 0;
    asToday();
    tickFanOut.plan(call, 'process-jobs');
    expect(where()).toEqual([mockWired.name]);
  });
});

describe('a boot step that fails (startup/init.js)', () => {
  const reconciler = require('../services/fieldDefReconciler');
  const own = new Map([[W, { pool: 'own 3' }], [P, { pool: 'own 1' }], [D, { pool: 'own 2' }]]);
  async function boot(failsFor) {
    jest.spyOn(require('../lib/taskQueue'), 'warmup').mockImplementation(() => {});
    jest.spyOn(guestCode, 'setAlertDb').mockImplementation(() => {});
    jest.spyOn(require('../services/documentSourceService'), 'refreshConfigured').mockImplementation(async () => false);
    jest.spyOn(require('../lib/roGrants'), 'reconcile').mockImplementation(async () => ({ granted: [] }));
    jest.spyOn(reconciler, 'scheduleReconcile').mockImplementation((db) => { if (db === own.get(failsFor)) throw new Error(`reconcile broke — ${SECRET}`); });
    // the sink's resolver is the default one: lib/platformDb's own
    await init({ getDb: (t) => own.get(t), getRoDb: () => ({}), getReportDb: () => ({}), onAdded: () => {} });
    await settle(); await settle();
  }
  const failed = () => mockAlerts.filter((a) => a.o.kind === 'boot_step_failed');

  test('the wired tenant\'s step, another owner: the sink gets the step, the id and a code — never the text', async () => {
    asPlatform();
    await boot(W);
    expect(failed().map((a) => [a.db.name, a.o.title, a.o.message])).toEqual([[mockPlat.name, 'Boot step "custom-field reconcile" failed for tenant 3', 'code Error; step custom-field reconcile; tenant 3']]);
    expect(lines.join('\n')).not.toContain('PLUM');
  });
  test('the owner\'s own step: its alert carries the text, on the sink', async () => {
    asPlatform();
    await boot(P);
    expect(failed().map((a) => [a.db.name, a.o.title])).toEqual([[mockPlat.name, 'Boot step "custom-field reconcile" failed for tenant platform']]);
    expect(failed()[0].o.message).toContain(SECRET);
  });
  test('today: the wired tenant\'s carries the text, the platform tenant\'s a code — both on the wired tenant\'s database', async () => {
    await boot(W);
    expect(failed().map((a) => [a.db.name, a.o.title])).toEqual([[mockWired.name, 'Boot step "custom-field reconcile" failed for tenant 4lsg']]);
    expect(failed()[0].o.message).toContain(SECRET);
    mockAlerts.length = 0;
    await boot(P);
    expect(failed().map((a) => [a.db.name, a.o.message])).toEqual([[mockWired.name, 'code Error; step custom-field reconcile; tenant 1']]);
  });
});

describe('a saturated guest-code lane (lib/guestCode.js): the handle given at boot is not kept', () => {
  const forkReal = cp.fork;
  const held = [];
  const IDLE = { active: { events: 0, hooks: 0, preview: 0 }, queued: { events: 0, hooks: 0, preview: 0 }, total: 0 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let running;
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
  beforeEach(() => {
    guestCode._resetSaturationForTests();
    guestCode.setAlertDb(null);
    running = [1, 2].map(() => guestCode.runBodies('return true;', [{}], { lane: 'preview', timeoutMs: 6000 }));
  });
  afterEach(async () => {
    const t = Date.now();
    while (JSON.stringify(guestCode._poolState()) !== JSON.stringify(IDLE) && Date.now() - t < 10000) {   // bounded
      for (const c of held.splice(0)) c.release();
      await sleep(5);
    }
    expect(guestCode._poolState()).toEqual(IDLE);
    await Promise.all(running);
    guestCode.setAlertDb(null);
  });
  async function refused() {
    const [r] = await guestCode.runBodies('return true;', [{}], { lane: 'preview' });
    expect(r.error && r.error.reason).toBe('queue_full');
    guestCode._resetSaturationForTests();
  }

  test('given the wired handle while the wired tenant owns the sink, it alerts on the platform tenant\'s once that tenant owns it — and back', async () => {
    guestCode.setAlertDb(platform.platformDb());          // what startup/init.js hands over at boot
    await refused();
    asPlatform();
    await refused();
    asToday();
    await refused();
    expect(mockAlerts.map((a) => [a.db.name, a.o.kind])).toEqual([[mockWired.name, 'guest_code_saturated'], [mockPlat.name, 'guest_code_saturated'], [mockWired.name, 'guest_code_saturated']]);
  });
  test('given the platform tenant\'s handle while it owns the sink, it follows the owner back to the wired tenant', async () => {
    asPlatform();
    guestCode.setAlertDb(platform.platformDb());
    await refused();
    asToday();
    await refused();
    expect(where()).toEqual([mockPlat.name, mockWired.name]);
  });
});

describe('NOT the sink: what stays the wired tenant\'s whoever owns it', () => {
  afterEach(() => { appBuild._test({ viaPlatformDb: false, resetCache: true }); healthProbe._test({ viaPlatformDb: false, resetCache: true }); });

  test('the build floor (min_client_build) is read from the wired tenant\'s settings', async () => {
    asPlatform();
    mockWired.floor = '2030-01-01';
    mockPlat.floor = '2040-01-01';
    appBuild._test({ viaPlatformDb: true, resetCache: true });
    expect(await appBuild.getMinBuild()).toBe(Date.parse('2030-01-01'));
    expect(mockWired.calls.filter((q) => /min_client_build/.test(q))).toHaveLength(1);
    expect(mockPlat.query).not.toHaveBeenCalled();
  });

  test('the health probe\'s default database is the wired tenant\'s; the platform tenant\'s handle is probed for itself', async () => {
    asPlatform();
    healthProbe._test({ viaPlatformDb: true, resetCache: true });
    await expect(healthProbe.check()).resolves.toBe(true);
    await expect(healthProbe.check(mockWired)).resolves.toBe(true);      // the default answer, cached: no second probe
    expect(mockWired.query).toHaveBeenCalledTimes(1);
    expect(mockPlat.query).not.toHaveBeenCalled();
    await expect(healthProbe.check(mockPlat)).resolves.toBe(true);       // another tenant's host: its own database, its own answer
    expect(mockPlat.query).toHaveBeenCalledTimes(1);
    expect(mockWired.query).toHaveBeenCalledTimes(1);
  });

  test('an operator notice from another firm is sent as the wired tenant, through the wired tenant\'s handle', async () => {
    asPlatform();
    operatorNotice._test({ reset: true });
    const seen = await tenant.run(D, () => operatorNotice.asOperator(mockDemo, async (db, origin) => ({ db, as: tenant.current(), from: origin && origin.id })));
    expect(seen).toEqual({ db: mockWired, as: W, from: 2 });
  });
});
