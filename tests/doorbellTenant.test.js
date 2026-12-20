// tests/doorbellTenant.test.js
//
/**
 * Tenancy T7 — a Cloud Task says whose it is.
 *
 *  1. lib/doorbellTenant.js: the task name and header for a tenant; the
 *     verdict on a delivered task (equal / different / absent / malformed);
 *     refused() answers 200, touches nothing and raises ONE alert on the
 *     platform sink, grouped by task kind.
 *  2. lib/taskQueue.js: the name, the header, the URL and the key of a task
 *     are the CALLING tenant's — two registry tenants with different app_url
 *     and internal_api_key rows; the ambient is read once, at the top; with
 *     no ambient and two tenants no task is created and nothing rejects; with
 *     no ambient and one tenant it is that tenant's, counted by the tally.
 *  3. lib/hookSpool.js put(): the same four for the spool task; with nobody
 *     to name it REJECTS (the receiver answers 503).
 *  4. lib/firmConfig.cfgFor(t, key): a named tenant's value, whatever the
 *     ambient; refuses a non-tenant and the platform-only keys.
 *  5. tenant.ambientOrSoleOrNull(): never throws.
 *
 * No pool, no Google: the Cloud Tasks client is a fake, the two tenants'
 * settings come from fake handles given to firmConfig's test seam, and
 * lib/platformDb + lib/alerting are mocks. Hosts and keys are made up.
 *
 * Run: npx jest tests/doorbellTenant.test.js
 */
'use strict';

const mockAlerts = [];
const mockSink = { name: 'platform-sink' };
jest.mock('../lib/alerting', () => ({ alert: jest.fn((db, o) => { mockAlerts.push({ db, o }); }) }));
jest.mock('../lib/platformDb', () => ({ platformDb: jest.fn(() => mockSink) }));

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const doorbellTenant = require('../lib/doorbellTenant');
const taskQueue = require('../lib/taskQueue');
const hookSpool = require('../lib/hookSpool');

const A = tenant.implicit();

const settingsDb = (rows) => ({
  query: jest.fn(async (sql) => {
    if (!/FROM app_settings/.test(sql)) throw new Error('unexpected statement: ' + sql);
    return [Object.entries(rows).map(([key, value]) => ({ key, value }))];
  }),
});
const ROWS_A = { cloud_tasks_enabled: '1', app_url: 'https://app-one.example.test/', internal_api_key: 'FAKE-key-one' }; // secret-scan: allow
const ROWS_B = { cloud_tasks_enabled: '1', app_url: 'https://app-two.example.test', internal_api_key: 'FAKE-key-two' }; // secret-scan: allow

function fakeClient(overrides = {}) {
  return {
    queuePath: (p, l, q) => `projects/${p}/locations/${l}/queues/${q}`,
    taskPath: (p, l, q, t) => `projects/${p}/locations/${l}/queues/${q}/tasks/${t}`,
    getProjectId: jest.fn(async () => 'test-proj'),
    createTask: jest.fn(async () => [{ name: 'ok' }]),
    ...overrides,
  };
}
const taskOf = (c, i = 0) => c.createTask.mock.calls[i][0].task;
const idOf = (task) => task.name.split('/tasks/')[1];

const ENV_KEYS = ['CLOUD_TASKS_ENABLED', 'CLOUD_TASKS_LOCATION', 'CLOUD_TASKS_QUEUE', 'CLOUD_TASKS_SPOOL_QUEUE',
  'CLOUD_TASKS_TARGET_URL', 'APP_URL', 'INTERNAL_API_KEY'];
const saved = {};
let warnSpy, logSpy;

beforeEach(async () => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.CLOUD_TASKS_LOCATION = 'us-east1';
  mockAlerts.length = 0;
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  firmConfig._test({ resetCache: true });
  firmConfig._test({ db: settingsDb(ROWS_A) });
  await firmConfig.prime(A);
  taskQueue._test({ client: null, resetWarn: true });
  hookSpool._test({ client: null });
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  warnSpy.mockRestore(); logSpy.mockRestore();
  tenant._test({ countNoAmbient: false, resetNoAmbient: true });
});

const fakeRes = () => {
  const res = { statusCode: null, body: undefined };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

// ═════════════════════════════════════════════════════════════════════════
// ONE registry tenant — this block runs before the second tenant is added.
// ═════════════════════════════════════════════════════════════════════════
describe('one tenant in the registry', () => {
  test('the fixture: the registry holds the implicit tenant alone', () => {
    expect(tenant.all()).toEqual([A]);
  });

  test('ambientOrSoleOrNull: the ambient inside a run; outside, the only tenant — counted under the hint', () => {
    expect(tenant.run(A, () => tenant.ambientOrSoleOrNull('x'))).toBe(A);
    tenant._test({ countNoAmbient: true, resetNoAmbient: true });
    expect(tenant.ambientOrSoleOrNull('taskQueue:job')).toBe(A);
    const tally = tenant.noAmbientSites();
    expect(tally.calls).toBe(1);
    tenant.run(A, () => tenant.ambientOrSoleOrNull('taskQueue:job'));
    expect(tenant.noAmbientSites().calls).toBe(1);            // an ambient read is not counted
  });

  test('an enqueue with NO ambient is the only tenant\'s: its name, header, URL and key — and it is counted', async () => {
    tenant._test({ countNoAmbient: true, resetNoAmbient: true });
    const c = fakeClient();
    taskQueue._test({ client: c });
    await expect(taskQueue.enqueueDomainEventDispatch(41)).resolves.toBe(true);
    const task = taskOf(c);
    expect(idOf(task)).toBe('de-t1-41');
    expect(task.httpRequest.url).toBe('https://app-one.example.test/process-domain-event/41');
    expect(task.httpRequest.headers).toEqual({ 'x-api-key': 'FAKE-key-one', 'x-yc-task-tenant': '1' }); // secret-scan: allow
    expect(tenant.noAmbientSites().calls).toBe(1);
  });

  test('hostTenant: a request with no tenant property is the only tenant under jest; a present non-tenant is refused', () => {
    expect(doorbellTenant.hostTenant({ headers: {} })).toBe(A);
    expect(doorbellTenant.hostTenant({ tenant: A })).toBe(A);
    for (const bad of [{ id: 1, slug: '4lsg' }, 'x', 1, {}]) expect(doorbellTenant.hostTenant({ tenant: bad })).toBeNull();
    expect(doorbellTenant.judge({ tenant: { id: 1 }, headers: { 'x-yc-task-tenant': '1' } })).toEqual({ ok: false, claimed: 'unknown', reason: 'no_request_tenant' });
  });
});

// ═════════════════════════════════════════════════════════════════════════
// TWO registry tenants.
// ═════════════════════════════════════════════════════════════════════════
describe('two tenants in the registry', () => {
  let B;
  beforeAll(() => { B = tenant._test({ add: { id: 2, slug: 'tenant-two' } }); });
  beforeEach(async () => {
    firmConfig._test({ tenant: B, db: settingsDb(ROWS_B) });
    await firmConfig.prime(B);
  });

  describe('lib/doorbellTenant.js', () => {
    test('task names carry the tenant, per kind; the tail keeps what it was', () => {
      expect(doorbellTenant.taskName('job', A, '41-1766220000000')).toBe('d-t1-41-1766220000000');
      expect(doorbellTenant.taskName('job', B, '41-1766220000000')).toBe('d-t2-41-1766220000000');
      expect(doorbellTenant.taskName('domain_event', B, 41)).toBe('de-t2-41');
      expect(doorbellTenant.taskName('hook_execution', B, 41)).toBe('he-t2-41');
      expect(doorbellTenant.taskName('hook_spool', B, 'ab'.repeat(16))).toBe('hs-t2-' + 'ab'.repeat(16));
      expect(doorbellTenant.KINDS).toEqual({ job: 'd', domain_event: 'de', hook_execution: 'he', hook_spool: 'hs' });
    });

    test('taskName / headersFor refuse an unknown kind, a non-tenant and a tail Cloud Tasks would not take', () => {
      expect(() => doorbellTenant.taskName('nope', A, 1)).toThrow(TypeError);
      expect(() => doorbellTenant.taskName('toString', A, 1)).toThrow(TypeError);
      expect(() => doorbellTenant.taskName('job', { id: 2, slug: 'tenant-two' }, 1)).toThrow(TypeError);
      expect(() => doorbellTenant.taskName('job', A, '1/2')).toThrow(TypeError);
      expect(() => doorbellTenant.taskName('job', A, '')).toThrow(TypeError);
      expect(() => doorbellTenant.headersFor({ id: 2 })).toThrow(TypeError);
      expect(doorbellTenant.headersFor(B)).toEqual({ 'x-yc-task-tenant': '2' });
      expect(doorbellTenant.HEADER).toBe('x-yc-task-tenant');
    });

    const req = (t, header) => ({ tenant: t, path: '/process-job/41', headers: header === undefined ? {} : { 'x-yc-task-tenant': header } });

    test.each([
      ['equal on the implicit tenant', () => req(A, '1'), { ok: true, legacy: false }],
      ['equal on tenant two', () => req(B, '2'), { ok: true, legacy: false }],
      ['absent on the implicit tenant — a task from before T7', () => req(A), { ok: true, legacy: true }],
      ['absent on tenant two', () => req(B), { ok: false, claimed: 'none', reason: 'absent_on_named_tenant' }],
      ['tenant one\'s task on tenant two\'s host', () => req(B, '1'), { ok: false, claimed: '1', reason: 'other_tenant' }],
      ['tenant two\'s task on the implicit host', () => req(A, '2'), { ok: false, claimed: '2', reason: 'other_tenant' }],
      ['a tenant that does not exist', () => req(A, '7'), { ok: false, claimed: '7', reason: 'other_tenant' }],
    ])('judge: %s', (_label, make, expected) => {
      expect(doorbellTenant.judge(make())).toEqual(expected);
    });

    test.each([[''], ['0'], ['01'], ['1 '], [' 1'], ['1,1'], ['1, 2'], ['one'], ['-1'], ['1.0'], ['2e0'], ['12345678901234567'], [['1', '1']]])(
      'judge: a malformed header (%j) is "different" on its own tenant — never read as absent', (value) => {
        expect(doorbellTenant.judge(req(A, value))).toEqual({ ok: false, claimed: 'invalid', reason: 'malformed' });
      });

    test('judge: no tenant on the request while two exist → refused (no jest allowance with two tenants)', () => {
      expect(doorbellTenant.hostTenant({ headers: {} })).toBeNull();
      expect(doorbellTenant.judge({ headers: { 'x-yc-task-tenant': '1' } })).toEqual({ ok: false, claimed: 'unknown', reason: 'no_request_tenant' });
      expect(doorbellTenant.judge(undefined)).toEqual({ ok: false, claimed: 'unknown', reason: 'no_request_tenant' });
    });

    test('refused(): an own task → false, nothing sent, no alert', () => {
      const res = fakeRes();
      expect(doorbellTenant.refused(req(B, '2'), res, 'job')).toBe(false);
      expect(res.statusCode).toBeNull();
      expect(res.body).toBeUndefined();
      expect(mockAlerts).toEqual([]);
    });

    test('refused(): another tenant\'s task → true, 200 with a body that says so, ONE alert on the platform sink grouped by KIND', () => {
      const res = fakeRes();
      expect(doorbellTenant.refused(req(B, '1'), res, 'job')).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(res.body).toEqual({ processed: 0, results: [], refused: 'task_tenant_mismatch', reason: 'other_tenant' });
      expect(mockAlerts).toHaveLength(1);
      expect(mockAlerts[0].db).toBe(mockSink);
      expect(mockAlerts[0].o).toEqual(expect.objectContaining({
        source: 'app', kind: 'task_tenant_mismatch', group_key: 'task_tenant_mismatch:job', severity: 'error',
        context: { task_kind: 'job', reason: 'other_tenant', task_tenant: '1', host_tenant: 2, path: '/process-job/41' },
      }));
      // A second task of the same kind: the same group key — the sink folds them.
      doorbellTenant.refused({ ...req(B, '1'), path: '/process-job/42' }, fakeRes(), 'job');
      doorbellTenant.refused(req(B), fakeRes(), 'hook_spool');
      expect(mockAlerts.map((a) => a.o.group_key)).toEqual(['task_tenant_mismatch:job', 'task_tenant_mismatch:job', 'task_tenant_mismatch:hook_spool']);
    });

    test('refused(): a SPOOL task is the event\'s only copy — its payload is logged BEFORE the 200, and the alert says nothing will pick it up', () => {
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const order = [];
      errSpy.mockImplementation((...a) => { order.push('log:' + a.join(' ')); });
      const res = fakeRes();
      const json = res.json;
      res.json = function (b) { order.push('answer'); return json.call(this, b); };
      const body = { spool_id: 'ab'.repeat(16), slug: 'intake', input: { meta: { spool_id: 'ab'.repeat(16) }, body: { caller: 'the only copy' } } };
      try {
        expect(doorbellTenant.refused({ ...req(B, '1'), path: '/internal/hook-replay', body }, res, 'hook_spool')).toBe(true);
        expect(res.statusCode).toBe(200);
        expect(order).toEqual([
          `log:[doorbellTenant] REFUSED spooled event ${'ab'.repeat(16)}: delivered to another tenant's host, nothing ran. PAYLOAD ${JSON.stringify(body)}`,
          'answer',
        ]);
        expect(mockAlerts).toHaveLength(1);
        expect(mockAlerts[0].o.message).toContain(`search for "REFUSED spooled event ${'ab'.repeat(16)}"`);
        expect(mockAlerts[0].o.message).toContain('ONLY copy');
        expect(mockAlerts[0].o.message).not.toContain('next tick');
        expect(mockAlerts[0].o.message).not.toContain('the only copy');       // the payload is in the log, not in the alert
        // a body that is not what hookSpool stored: still logged, the id reduced to id characters
        order.length = 0; mockAlerts.length = 0;
        const loop = {}; loop.self = loop;
        for (const [bad, ref, payload] of [
          [{ spool_id: 'x"; rm -rf <b>' + 'y'.repeat(100) }, 'xrm-rfb' + 'y'.repeat(57), null],
          [undefined, 'unknown', 'null'],
          [loop, 'unknown', '[unserializable]'],
        ]) {
          order.length = 0;
          expect(doorbellTenant.refused({ ...req(B, '1'), body: bad }, fakeRes(), 'hook_spool')).toBe(true);
          expect(order[0]).toContain(`REFUSED spooled event ${ref}:`);
          if (payload) expect(order[0].endsWith(`PAYLOAD ${payload}`)).toBe(true);
        }
        // every other kind has a row behind it: no payload line, and the alert says the tick picks it up
        order.length = 0; mockAlerts.length = 0;
        doorbellTenant.refused({ ...req(B, '1'), body }, fakeRes(), 'job');
        expect(order).toEqual([]);
        expect(mockAlerts[0].o.message).toContain('next tick');
        expect(mockAlerts[0].o.message).not.toContain('ONLY copy');
      } finally { errSpy.mockRestore(); }
    });

    test('refused(): an alert that cannot be raised does not change the answer; an unknown kind throws before anything is sent', () => {
      require('../lib/platformDb').platformDb.mockImplementationOnce(() => { throw new Error('no sink'); });
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const res = fakeRes();
      expect(doorbellTenant.refused(req(B, '1'), res, 'domain_event')).toBe(true);
      expect(res.statusCode).toBe(200);
      expect(errSpy.mock.calls.join(' ')).toContain('could not raise the mismatch alert');
      errSpy.mockRestore();
      const res2 = fakeRes();
      expect(() => doorbellTenant.refused(req(B, '1'), res2, 'nope')).toThrow(TypeError);
      expect(res2.statusCode).toBeNull();
    });
  });

  describe('lib/firmConfig.cfgFor', () => {
    test('a named tenant\'s value, whatever the ambient — and outside every ambient', () => {
      expect(firmConfig.cfgFor(A, 'app_url')).toBe('https://app-one.example.test/');
      expect(firmConfig.cfgFor(B, 'app_url')).toBe('https://app-two.example.test');
      expect(tenant.run(A, () => firmConfig.cfgFor(B, 'internal_api_key'))).toBe('FAKE-key-two'); // secret-scan: allow
      expect(tenant.run(B, () => firmConfig.cfgFor(A, 'internal_api_key'))).toBe('FAKE-key-one'); // secret-scan: allow
    });
    test('refuses a non-tenant, an unknown key and the platform-only keys', () => {
      for (const bad of [undefined, null, 2, { id: 2, slug: 'tenant-two' }]) expect(() => firmConfig.cfgFor(bad, 'app_url')).toThrow(TypeError);
      expect(() => firmConfig.cfgFor(B, 'no_such_key_here')).toThrow(/unknown key/);
      for (const k of ['front_door_mode', 'front_door_secret', 'front_door_secret_prev']) {
        expect(() => firmConfig.cfgFor(A, k)).toThrow(/platform config/);
      }
    });
  });

  describe('lib/taskQueue.js — the task is the calling tenant\'s', () => {
    test.each([
      ['job', (id, due) => taskQueue.enqueueJobDispatch(id, due), (due) => `-41-${Math.floor(due)}`, '/process-job/41', 'd'],
      ['domain event', (id) => taskQueue.enqueueDomainEventDispatch(id), () => '-41', '/process-domain-event/41', 'de'],
      ['hook execution', (id) => taskQueue.enqueueHookExecutionDispatch(id), () => '-41', '/process-hook-execution/41', 'he'],
    ])('%s doorbell: the SAME id from each tenant → two different names, each with its tenant\'s header, URL and key', async (_l, ring, tail, path, prefix) => {
      const c = fakeClient();
      taskQueue._test({ client: c });
      const due = Date.now();
      await expect(tenant.run(A, () => ring(41, due))).resolves.toBe(true);
      await expect(tenant.run(B, () => ring(41, due))).resolves.toBe(true);
      const [ta, tb] = [taskOf(c, 0), taskOf(c, 1)];
      expect(idOf(ta)).toBe(`${prefix}-t1${tail(due)}`);
      expect(idOf(tb)).toBe(`${prefix}-t2${tail(due)}`);
      expect(ta.httpRequest.url).toBe('https://app-one.example.test' + path);
      expect(tb.httpRequest.url).toBe('https://app-two.example.test' + path);
      expect(ta.httpRequest.headers).toEqual({ 'x-api-key': 'FAKE-key-one', 'x-yc-task-tenant': '1' }); // secret-scan: allow
      expect(tb.httpRequest.headers).toEqual({ 'x-api-key': 'FAKE-key-two', 'x-yc-task-tenant': '2' }); // secret-scan: allow
    });

    test('the tenant is read ONCE, at the top: an enqueue started in B whose awaits finish while A runs is still wholly B\'s', async () => {
      let release;
      const gate = new Promise((r) => { release = r; });
      const c = fakeClient({ getProjectId: jest.fn(async () => { await gate; return 'test-proj'; }) });
      taskQueue._test({ client: c });
      const pending = tenant.run(B, () => taskQueue.enqueueHookExecutionDispatch(9));
      await tenant.run(A, async () => { release(); await pending; });
      const task = taskOf(c);
      expect(idOf(task)).toBe('he-t2-9');
      expect(task.httpRequest.url).toBe('https://app-two.example.test/process-hook-execution/9');
      expect(task.httpRequest.headers).toEqual({ 'x-api-key': 'FAKE-key-two', 'x-yc-task-tenant': '2' }); // secret-scan: allow
    });

    test('NO ambient with two tenants: no task, no rejection, no client touched, ONE warning per KIND of task — and it never re-arms', async () => {
      const c = fakeClient();
      taskQueue._test({ client: c });
      await expect(taskQueue.enqueueJobDispatch(41, Date.now())).resolves.toBe(false);
      await expect(taskQueue.enqueueDomainEventDispatch(42)).resolves.toBe(false);
      await expect(taskQueue.enqueueHookExecutionDispatch(43)).resolves.toBe(false);
      expect(c.createTask).not.toHaveBeenCalled();
      expect(c.getProjectId).not.toHaveBeenCalled();
      const lines = warnSpy.mock.calls.map((x) => x.join(' ')).filter((l) => l.includes('no tenant in context'));
      expect(lines).toHaveLength(3);                           // one per kind: job, domain event, hook execution
      expect(lines[0]).toContain('job 41');
      // …and a named enqueue in between does NOT re-arm it: on a busy server
      // named and nameless enqueues interleave, and that would be a line each.
      await tenant.run(B, () => taskQueue.enqueueDomainEventDispatch(44));
      await taskQueue.enqueueDomainEventDispatch(45);
      await taskQueue.enqueueJobDispatch(46, Date.now());
      await taskQueue.enqueueHookExecutionDispatch(47);
      expect(warnSpy.mock.calls.map((x) => x.join(' ')).filter((l) => l.includes('no tenant in context'))).toHaveLength(3);
      expect(c.createTask).toHaveBeenCalledTimes(1);
    });

    test('the switch is each tenant\'s own row: B off, A on → A rings, B does not; the "off" line is logged once PER tenant', async () => {
      firmConfig._test({ tenant: B, db: settingsDb({ ...ROWS_B, cloud_tasks_enabled: '0' }) });
      firmConfig._test({ tenant: B, resetCache: true });
      await firmConfig.prime(B);
      firmConfig._test({ db: settingsDb({ ...ROWS_A, cloud_tasks_enabled: '0' }) });
      firmConfig._test({ tenant: A, resetCache: true });
      await firmConfig.prime(A);
      const c = fakeClient();
      taskQueue._test({ client: c });
      const off = () => logSpy.mock.calls.map((x) => x.join(' ')).filter((l) => l.includes('accelerator off'));
      await tenant.run(A, () => taskQueue.enqueueDomainEventDispatch(1));
      await tenant.run(A, () => taskQueue.enqueueDomainEventDispatch(2));
      expect(off()).toHaveLength(1);
      await tenant.run(B, () => taskQueue.enqueueDomainEventDispatch(1));   // B's first: A's line must not have silenced it
      await tenant.run(B, () => taskQueue.enqueueDomainEventDispatch(2));
      expect(off()).toHaveLength(2);
      expect(c.createTask).not.toHaveBeenCalled();
      // A turned on again: A rings, B still does not.
      firmConfig._test({ db: settingsDb(ROWS_A) });
      firmConfig._test({ tenant: A, resetCache: true });
      await firmConfig.prime(A);
      await expect(tenant.run(A, () => taskQueue.enqueueDomainEventDispatch(3))).resolves.toBe(true);
      await expect(tenant.run(B, () => taskQueue.enqueueDomainEventDispatch(3))).resolves.toBe(false);
      expect(c.createTask).toHaveBeenCalledTimes(1);
      expect(idOf(taskOf(c))).toBe('de-t1-3');
    });

    test('CLOUD_TASKS_TARGET_URL set: every tenant\'s task goes to that one host — still named and headed for its own tenant', async () => {
      process.env.CLOUD_TASKS_TARGET_URL = 'https://one-host.example.test';
      const c = fakeClient();
      taskQueue._test({ client: c });
      await tenant.run(B, () => taskQueue.enqueueDomainEventDispatch(41));
      const task = taskOf(c);
      expect(task.httpRequest.url).toBe('https://one-host.example.test/process-domain-event/41');
      expect(task.httpRequest.headers['x-yc-task-tenant']).toBe('2');
      expect(idOf(task)).toBe('de-t2-41');
    });
  });

  describe('lib/hookSpool.put — the spooled event is the calling tenant\'s', () => {
    const event = () => {
      const spoolId = hookSpool.newSpoolId();
      return { slug: 'a-hook', spoolId, input: { body: { n: 1 }, headers: {}, meta: { spool_id: spoolId } } };
    };
    test('name hs-t<tenant>-<spool id>, the tenant\'s header, URL and key', async () => {
      const c = fakeClient();
      hookSpool._test({ client: c });
      const [ea, eb] = [event(), event()];
      await tenant.run(A, () => hookSpool.put(ea));
      await tenant.run(B, () => hookSpool.put(eb));
      const [ta, tb] = [taskOf(c, 0), taskOf(c, 1)];
      expect(idOf(ta)).toBe(`hs-t1-${ea.spoolId}`);
      expect(idOf(tb)).toBe(`hs-t2-${eb.spoolId}`);
      expect(ta.httpRequest.url).toBe('https://app-one.example.test/internal/hook-replay');
      expect(tb.httpRequest.url).toBe('https://app-two.example.test/internal/hook-replay');
      expect(ta.httpRequest.headers).toEqual({ 'x-api-key': 'FAKE-key-one', 'content-type': 'application/json', 'x-yc-task-tenant': '1' }); // secret-scan: allow
      expect(tb.httpRequest.headers).toEqual({ 'x-api-key': 'FAKE-key-two', 'content-type': 'application/json', 'x-yc-task-tenant': '2' }); // secret-scan: allow
    });
    test('nobody to name (no ambient, two tenants): put() REJECTS and stores nothing', async () => {
      const c = fakeClient();
      hookSpool._test({ client: c });
      await expect(hookSpool.put(event())).rejects.toThrow(/no tenant in context/);
      expect(c.createTask).not.toHaveBeenCalled();
    });
  });

  test('ambientOrSoleOrNull: null with no ambient and two tenants — never a throw; the ambient when there is one', () => {
    expect(tenant.ambientOrSoleOrNull('x')).toBeNull();
    expect(tenant.run(B, () => tenant.ambientOrSoleOrNull('x'))).toBe(B);
    expect(() => tenant.currentOrOnly('x')).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));   // the other one still throws
  });
});

// ═════════════════════════════════════════════════════════════════════════
// Outside jest the allowance does not exist: a plain node child, one tenant.
// ═════════════════════════════════════════════════════════════════════════
describe('in a plain node process (no jest allowance)', () => {
  const { execFileSync } = require('child_process');
  const path = require('path');
  const run = (code) => {
    const env = { ...process.env };
    delete env.JEST_WORKER_ID;
    delete env.NODE_ENV;
    return JSON.parse(execFileSync(process.execPath, ['-e', code], { cwd: path.join(__dirname, '..'), env, timeout: 15000, encoding: 'utf8' }));
  };
  test('a request with NO tenant is refused at the task check, header or not; one WITH the tenant is judged as usual', () => {
    const out = run(`
      const d = require('./lib/doorbellTenant');
      const t = require('./lib/tenant');
      const A = t.implicit();
      console.log(JSON.stringify({
        tenants: t.all().length, seam: typeof t._test,
        none: d.judge({ headers: {} }),
        noneWithHeader: d.judge({ headers: { 'x-yc-task-tenant': '1' } }),
        own: d.judge({ tenant: A, headers: { 'x-yc-task-tenant': '1' } }),
        legacy: d.judge({ tenant: A, headers: {} }),
        host: d.hostTenant({}) === null,
      }));
    `);
    expect(out).toEqual({
      tenants: 1, seam: 'undefined',
      none: { ok: false, claimed: 'unknown', reason: 'no_request_tenant' },
      noneWithHeader: { ok: false, claimed: 'unknown', reason: 'no_request_tenant' },
      own: { ok: true, legacy: false },
      legacy: { ok: true, legacy: true },
      host: true,
    });
  });
});
