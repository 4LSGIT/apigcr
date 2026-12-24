// tests/tenantSettingsLoad.oneTenant.capture.test.js
//
/**
 * Tenancy T8d-3 lane A — with ONE tenant (the implicit one; production today,
 * MASTER_DATABASE unset) nothing about when and how the settings are read, in
 * what order boot runs its steps, or what it logs, changed when the entry
 * points learnt to wait for ANOTHER tenant's settings. PROVEN BY CAPTURE:
 *
 *   tests/fixtures/tenantSettingsLoad.base.json was RECORDED BY THIS FILE on
 *   the commit before the slice (411b3ce, `T8D3A_CAPTURE_RECORD=1 npx jest
 *   tests/tenantSettingsLoad.oneTenant.capture.test.js`), with lib/firmConfig.js,
 *   lib/tickFanOut.js, startup/init.js and lib/hookSpool.js as they stood there.
 *   This suite replays the same scripts against the commit it runs on and
 *   compares every trace whole.
 *
 * A TRACE is an ordered list of everything observable from outside the four
 * modules: each settings query (its clock offset, its SQL, how many keys it
 * binds), each console line, each value a reader answered or the message it
 * threw, each lookup of a handle, each boot step with the ambient tenant it
 * ran in and its arguments, and markers for "the call returned" / "its promise
 * resolved" — so a step that used to run synchronously and now runs a tick
 * later is a difference.
 *
 *  1. lib/firmConfig.js — cfg(), ensureLoaded(), prime(), invalidate() on a
 *     working, a failing, a hanging and a recovered database, on a fake clock:
 *     which calls query, and at which millisecond. A FAILING read is retried
 *     by every ensureLoaded() call for this tenant, exactly as before (the
 *     back-off the slice adds is for the other tenants).
 *  2. the same with a handle lookup that throws (no pool module).
 *  3. startup/init.js — the ordinary boot and a maintenance boot; and (3c–3e,
 *     recorded on the same base in a detached worktree of 411b3ce) a step that
 *     throws, a step that rejects, and a maintenance boot with a failing step:
 *     the log line and the alert, and whether each lands before or after
 *     init() returns.
 *  4. lib/hookSpool.js warmup() — every outcome, with its log line.
 *  5. lib/tickFanOut.js — plan() and a runAll() over the implicit tenant.
 *
 * Nothing here can reach a database or Google: the three pool modules are
 * stubs, the Cloud Tasks client is a fake, lib/alerting's alert() is a
 * recorder. Every wait is a fake clock or a bounded number of microtask turns.
 *
 * Run: npx jest tests/tenantSettingsLoad.oneTenant.capture.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const FIXTURE = path.join(__dirname, 'fixtures', 'tenantSettingsLoad.base.json');
const RECORD = process.env.T8D3A_CAPTURE_RECORD === '1';

const mockMain = { __pool: 'main' };
const mockState = { mainThrows: false, alerts: [], trace: null };
jest.mock('../startup/db', () => {
  if (mockState.mainThrows) throw new Error('no pool module here');
  return mockMain;
});
jest.mock('../startup/dbReadonly', () => ({ __pool: 'readonly' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'report' }));
jest.mock('../lib/alerting', () => ({
  alert: (db, o) => {
    mockState.alerts.push({ db, o });
    // the boot traces record an alert WHERE it is raised (before or after init() returns)
    if (mockState.trace) mockState.trace.push(`alert on ${db === mockMain ? '<main pool>' : '?'}: ${JSON.stringify({ ...o, message: String(o.message).split('\n')[0] })}`);
    return Promise.resolve({ id: null });
  },
}));

const ENV = ['IT_EMAIL', 'APP_URL', 'INTERNAL_API_KEY', 'CLOUD_TASKS_LOCATION', 'CLOUD_TASKS_SPOOL_QUEUE', 'CLOUD_TASKS_TARGET_URL', 'CLOUD_TASKS_QUEUE', 'MAINTENANCE_MODE', 'MASTER_DATABASE'];
const T0 = Date.UTC(2026, 0, 5, 12, 0, 0);
const captured = {};
let saved;
let spies;

/** A console recorder: every line of the three streams lands in `trace`, in order. */
function tapConsole(trace) {
  for (const stream of ['log', 'warn', 'error']) {
    spies.push(jest.spyOn(console, stream).mockImplementation((...a) => {
      trace.push(`console.${stream}: ${a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')}`);
    }));
  }
}

/** A settings handle: records each query with its clock offset; `mode` decides the answer. */
function settingsDb(trace, rows) {
  const db = {
    mode: 'ok',
    pending: null,
    rows,
    query(sql, params) {
      trace.push(`settings query @${Date.now() - T0}ms: ${String(sql)} [${Array.isArray(params && params[0]) ? params[0].length > 0 ? 'the registry keys' : 'no keys' : 'no list'}]`);
      if (db.mode === 'ok') return Promise.resolve([db.rows]);
      if (db.mode === 'hang') return new Promise((resolve, reject) => { db.pending = { resolve, reject }; });
      return Promise.reject(Object.assign(new Error('the engine is away'), { code: 'ECONNREFUSED' }));
    },
  };
  return db;
}

const turns = async (n = 12) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };
const outcome = (p) => Promise.resolve(p).then((v) => `resolves ${JSON.stringify(v)}`, (e) => `THROWS ${e && e.message}`);

function check(name, trace) {
  captured[name] = trace;
  if (RECORD) return;
  const base = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  expect(Object.keys(base)).toContain(name);
  expect(trace).toEqual(base[name]);
}

beforeEach(() => {
  saved = {};
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  spies = [];
  mockState.mainThrows = false;
  mockState.alerts.length = 0;
  mockState.trace = null;
  jest.resetModules();
});
afterEach(() => {
  for (const s of spies) s.mockRestore();
  jest.useRealTimers();
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});
afterAll(() => {
  if (!RECORD) return;
  fs.writeFileSync(FIXTURE, JSON.stringify(captured, null, 2) + '\n');
});

test('1. firmConfig: which reads query the database, and when — working, failing, hanging, recovered', async () => {
  jest.useFakeTimers({ now: T0 });
  const trace = [];
  tapConsole(trace);
  const tenant = require('../lib/tenant');
  const fc = require('../lib/firmConfig');
  expect(tenant.all()).toHaveLength(1);
  const db = settingsDb(trace, [{ key: 'email_it', value: 'row@example.test' }]);
  fc._test({ db, resetCache: true });
  const say = (label, v) => trace.push(`${label} -> ${v}`);

  say('cfg, cold', fc.cfg('email_it'));
  await turns();
  say('cfg, the read back', fc.cfg('email_it'));
  jest.advanceTimersByTime(59999);
  say('cfg, 59.999 s on', fc.cfg('email_it'));
  jest.advanceTimersByTime(1);
  say('cfg, 60 s on', fc.cfg('email_it'));
  await turns();
  say('ensureLoaded, loaded', await outcome(fc.ensureLoaded()));
  say('ensureLoaded(implicit), loaded', await outcome(fc.ensureLoaded(tenant.implicit())));

  trace.push('-- reset; the database now refuses');
  fc._test({ resetCache: true });
  db.mode = 'fail';
  for (let i = 1; i <= 3; i += 1) say(`ensureLoaded, failing #${i}`, await outcome(fc.ensureLoaded()));
  jest.advanceTimersByTime(1000);
  say('ensureLoaded, failing, 1 s on', await outcome(fc.ensureLoaded()));
  say('ensureLoaded(implicit), failing', await outcome(fc.ensureLoaded(tenant.implicit())));
  say('cfg, right after a failure', fc.cfg('email_it'));
  jest.advanceTimersByTime(4999);
  say('cfg, 4.999 s after the failure', fc.cfg('email_it'));
  jest.advanceTimersByTime(1);
  say('cfg, 5 s after the failure', fc.cfg('email_it'));
  await turns();

  trace.push('-- the database now hangs: three callers at once');
  db.mode = 'hang';
  const three = [outcome(fc.ensureLoaded()), outcome(fc.ensureLoaded()), outcome(fc.ensureLoaded())];
  await turns();
  say('reads in flight', db.pending ? 'one' : 'none');
  db.pending.reject(new Error('gave up'));
  for (const [i, p] of three.entries()) say(`caller ${i + 1}`, await p);

  trace.push('-- the database is back');
  db.mode = 'ok';
  say('ensureLoaded, recovered', await outcome(fc.ensureLoaded()));
  say('ensureLoaded, again', await outcome(fc.ensureLoaded()));
  say('cfg', fc.cfg('email_it'));
  say('prime', await outcome(fc.prime()));
  fc.invalidate();
  say('cfg, after invalidate', fc.cfg('email_it'));
  await turns();
  say('timers left', jest.getTimerCount());
  check('firmConfig', trace);
});

test('2. firmConfig: a handle lookup that throws is retried by every ensureLoaded(), and logged each time', async () => {
  jest.useFakeTimers({ now: T0 });
  const trace = [];
  tapConsole(trace);
  mockState.mainThrows = true;
  const fc = require('../lib/firmConfig');
  fc._test({ viaTenantDb: true, resetCache: true });
  process.env.IT_EMAIL = 'env@example.test';
  const say = (label, v) => trace.push(`${label} -> ${v}`);
  for (let i = 1; i <= 3; i += 1) say(`ensureLoaded #${i}`, await outcome(fc.ensureLoaded()));
  say('cfg (env)', fc.cfg('email_it'));
  jest.advanceTimersByTime(5000);
  say('cfg (env), 5 s on', fc.cfg('email_it'));
  say('prime', await outcome(fc.prime()));
  check('firmConfigNoHandle', trace);
});

/** startup/init with every default but the three handle lookups, which record and call through. */
async function boot(trace, maintenance, broken = {}) {
  tapConsole(trace);
  mockState.trace = trace;
  if (maintenance) process.env.MAINTENANCE_MODE = '1';
  const tenant = require('../lib/tenant');
  const tenantDb = require('../lib/tenantDb');
  const fc = require('../lib/firmConfig');
  fc._test({ db: settingsDb(trace, []), resetCache: true });
  const amb = () => { const t = tenant.current(); return t ? `tenant ${t.id}` : 'no tenant'; };
  const args = (a) => a.map((x) => (x === mockMain ? '<main pool>' : tenant.isTenant(x) ? `<tenant ${x.id}>` : JSON.stringify(x))).join(', ');
  const step = (obj, name, label, ret) => spies.push(jest.spyOn(obj, name).mockImplementation((...a) => {
    trace.push(`${label}(${args(a)}) in ${amb()}`);
    return ret();
  }));
  step(require('../lib/taskQueue'), 'warmup', 'taskQueue.warmup', () => undefined);
  step(require('../lib/guestCode'), 'setAlertDb', 'guestCode.setAlertDb', () => undefined);
  step(require('../services/documentSourceService'), 'refreshConfigured', 'documentSource.refreshConfigured', broken.storageRead || (() => Promise.resolve(false)));
  step(require('../services/fieldDefReconciler'), 'scheduleReconcile', 'reconciler.scheduleReconcile', broken.reconcile || (() => undefined));
  step(require('../lib/hookSpool'), 'warmup', 'hookSpool.warmup', () => Promise.resolve('paused'));
  const lookup = (name) => (t) => { trace.push(`${name}(<tenant ${t && t.id}>) in ${amb()}`); return tenantDb[name](t); };
  const registry = require('../lib/tenantRegistry');
  const hooksBefore = registry._test().hooks;
  const init = require('../startup/init');
  const p = init({ getDb: lookup('getDb'), getRoDb: lookup('getRoDb'), getReportDb: lookup('getReportDb') });
  trace.push('-- init() returned its promise');
  trace.push(`init -> ${await outcome(p)}`);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  trace.push(`-- settled; registry hooks added: ${registry._test().hooks - hooksBefore}; alerts raised: ${mockState.alerts.length}; ambient: ${amb()}`);
}

/**
 * The base has no read-only grants step (lib/roGrants.js, added since). It is
 * the LAST step of an ordinary boot and here asks for its two pools and nothing
 * else (not the production service). Those two lines, there and nowhere else,
 * are taken out; everything the base recorded is still compared whole.
 */
function lessGrantsStep(trace) {
  const end = trace.indexOf('-- init() returned its promise');
  expect(trace.slice(end - 2, end)).toEqual(['getDb(<tenant 1>) in tenant 1', 'getRoDb(<tenant 1>) in tenant 1']);
  return [...trace.slice(0, end - 2), ...trace.slice(end)];
}

test('3a. startup/init: the ordinary boot — its steps, their order, what runs before init() returns, no settings read', async () => {
  const trace = [];
  await boot(trace, false);
  check('bootOrdinary', lessGrantsStep(trace));
});

test('3b. startup/init: a maintenance boot', async () => {
  const trace = [];
  await boot(trace, true);
  check('bootMaintenance', trace);
});

test('3c. startup/init: a step that THROWS for the one tenant — reported where it throws, before init() returns; the later steps still run', async () => {
  const trace = [];
  await boot(trace, false, {
    storageRead: () => { throw Object.assign(new Error('the storage read broke'), { code: 'ER_BAD_FIELD_ERROR' }); },
    reconcile: () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); },
  });
  check('bootStepThrows', lessGrantsStep(trace));
});

test('3d. startup/init: a step that REJECTS for the one tenant — reported after init() returns; nothing unhandled', async () => {
  const trace = [];
  const unhandled = jest.fn();
  process.on('unhandledRejection', unhandled);
  try {
    await boot(trace, false, {
      storageRead: () => Promise.reject(Object.assign(new Error('the storage read was refused'), { code: 'ER_ACCESS_DENIED_ERROR' })),
      reconcile: () => Promise.reject(new Error('the reconcile was refused')),
    });
  } finally { process.removeListener('unhandledRejection', unhandled); }
  trace.push(`unhandled rejections: ${unhandled.mock.calls.length}`);
  check('bootStepRejects', lessGrantsStep(trace));
});

test('3e. startup/init: a maintenance boot whose storage read throws — the spool is still warmed', async () => {
  const trace = [];
  await boot(trace, true, { storageRead: () => { throw new Error('the storage read broke'); } });
  check('bootMaintenanceStepThrows', trace);
});

test('4. hookSpool.warmup(): every outcome, its log line, its settings reads', async () => {
  jest.useFakeTimers({ now: T0 });
  const trace = [];
  tapConsole(trace);
  const fc = require('../lib/firmConfig');
  const hookSpool = require('../lib/hookSpool');
  const db = settingsDb(trace, [{ key: 'app_url', value: 'https://app.example.test' }, { key: 'internal_api_key', value: 'FAKE-internal-key' }]);   // secret-scan: allow
  fc._test({ db, resetCache: true });
  const queue = { answer: () => Promise.resolve([{ state: 'PAUSED' }]) };
  hookSpool._test({
    client: {
      getProjectId: async () => 'proj-test',
      queuePath: (p, l, q) => `projects/${p}/locations/${l}/queues/${q}`,
      getQueue: (req, opts) => { trace.push(`getQueue(${JSON.stringify(req)}, ${JSON.stringify(opts)})`); return queue.answer(); },
    },
  });
  const run = async (label) => { trace.push(`-- ${label}`); trace.push(`warmup() -> ${await outcome(hookSpool.warmup())}`); };

  await run('no CLOUD_TASKS_LOCATION, settings not read yet');
  await turns();
  process.env.CLOUD_TASKS_LOCATION = 'us-test1';
  await run('paused');
  queue.answer = () => Promise.resolve([{ state: 2 }]);
  await run('paused, numeric');
  queue.answer = () => Promise.resolve([{ state: 'RUNNING' }]);
  await run('running');
  queue.answer = () => Promise.reject(Object.assign(new Error('NOT_FOUND: no such queue'), { code: 5 }));
  await run('missing');
  queue.answer = () => Promise.reject(Object.assign(new Error('PERMISSION_DENIED'), { code: 7 }));
  await run('no permission to look');
  queue.answer = () => Promise.reject(new Error('metadata server away'));
  await run('any other failure');
  db.rows = [];
  await fc.prime();
  await run('no app_url, no internal_api_key');
  hookSpool._test({ client: null });
  check('hookSpoolWarmup', trace);
});

test('5. tickFanOut: plan() reads nothing; runAll over the implicit tenant calls the pass at once, on its handle, with no settings read', async () => {
  const trace = [];
  tapConsole(trace);
  const tenant = require('../lib/tenant');
  const fc = require('../lib/firmConfig');
  const tickFanOut = require('../lib/tickFanOut');
  const A = tenant.implicit();
  fc._test({ db: settingsDb(trace, []), resetCache: true });
  const trap = new Proxy({}, { get(_t, prop) { throw new Error(`plan() read req.${String(prop)}`); } });
  trace.push(`plan -> ${JSON.stringify(tickFanOut.plan(trap, 'process-jobs'))}`);
  const amb = () => { const t = tenant.current(); return t ? `tenant ${t.id}` : 'no tenant'; };
  const getDb = (t) => { trace.push(`getDb(<tenant ${t.id}>) in ${amb()}`); return mockMain; };

  const ok = tickFanOut.runAll('process-jobs', [A], async (t, db) => { trace.push(`pass(<tenant ${t.id}>, ${db === mockMain ? '<main pool>' : '?'}) in ${amb()}`); return { processed: 3 }; }, 1000, { getDb });
  trace.push('-- runAll() returned its promise');
  const out = await ok;
  trace.push(`outcomes -> ${JSON.stringify(out.map((o) => ({ id: o.of.id, ok: o.ok, value: o.value })))}`);
  trace.push(`summary -> ${JSON.stringify(tickFanOut.summary(out, (v) => ({ processed: v.processed })))}`);

  const failing = tickFanOut.runAll('process-jobs', [A], async () => { throw Object.assign(new Error('row 41 is broken'), { code: 'ER_BAD_FIELD_ERROR' }); }, 1000, { getDb });
  trace.push('-- runAll() returned its promise');
  const bad = await failing;
  trace.push(`outcomes -> ${JSON.stringify(bad.map((o) => ({ id: o.of.id, ok: o.ok, error: o.error && o.error.code })))}`);
  for (const { db, o } of mockState.alerts) {
    trace.push(`alert on ${db === mockMain ? '<main pool>' : '?'}: ${JSON.stringify({ ...o, message: String(o.message).split('\n')[0] })}`);
  }
  check('tickFanOut', trace);
});
