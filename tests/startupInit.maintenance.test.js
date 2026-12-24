/**
 * tests/startupInit.maintenance.test.js
 *
 * startup/init.js under MAINTENANCE_MODE=1.
 *
 * WHAT IS LOCKED SHUT
 *   - A maintenance revision NEVER schedules the custom-field reconcile at
 *     boot. That reconcile is DDL; the database is meant to be frozen.
 *   - It DOES warm the hook spool (captured webhooks depend on that channel,
 *     and the warmup's log line is how the operator learns the spool queue is
 *     missing or not paused).
 *   - Off = exactly the boot it has always been: reconcile scheduled, spool
 *     untouched.
 *
 * Run: npx jest tests/startupInit.maintenance.test.js
 */

'use strict';

// Every lookup is injected below; mocked all the same, so no call here can create a real pool.
jest.mock('../startup/db', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));

const taskQueue = require('../lib/taskQueue');
const hookSpool = require('../lib/hookSpool');
const reconciler = require('../services/fieldDefReconciler');
const init = require('../startup/init');

let savedMode, tqSpy, spoolSpy, spoolAmbient, recSpy, warnSpy;
const pool = { marker: 'pool' };
// startup/init takes no pool since tenancy T2: it asks lib/tenantDb per tenant
// and lib/platformDb for the alert sink. Both lookups are injected here, so
// this suite opens nothing.
const roPool = { marker: 'ro' };
const reportPool = { marker: 'report' };
const getRoDb = jest.fn(() => roPool);
const getReportDb = jest.fn(() => reportPool);
const seams = { getDb: () => pool, getRoDb, getReportDb, platformDb: () => pool };
const documentSource = require('../services/documentSourceService');
let refreshSpy;

beforeEach(() => {
  savedMode = process.env.MAINTENANCE_MODE;
  delete process.env.MAINTENANCE_MODE;
  tqSpy = jest.spyOn(taskQueue, 'warmup').mockImplementation(() => {});
  spoolAmbient = [];
  spoolSpy = jest.spyOn(hookSpool, 'warmup').mockImplementation(async () => { spoolAmbient.push(require('../lib/tenant').current()); return 'paused'; });
  recSpy = jest.spyOn(reconciler, 'scheduleReconcile').mockImplementation(() => {});
  refreshSpy = jest.spyOn(documentSource, 'refreshConfigured').mockImplementation(async () => false);
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  getRoDb.mockClear();
  getReportDb.mockClear();
});
afterEach(() => {
  if (savedMode === undefined) delete process.env.MAINTENANCE_MODE; else process.env.MAINTENANCE_MODE = savedMode;
  jest.restoreAllMocks();
});

test('maintenance OFF: the ordinary boot — reconcile scheduled, spool not touched', async () => {
  await init(seams);
  expect(tqSpy).toHaveBeenCalledTimes(1);
  expect(refreshSpy).toHaveBeenCalledTimes(1);
  expect(refreshSpy).toHaveBeenCalledWith(pool);
  expect(recSpy).toHaveBeenCalledTimes(1);
  expect(recSpy).toHaveBeenCalledWith(pool, { trigger: 'boot' });
  expect(spoolSpy).not.toHaveBeenCalled();
  expect(warnSpy).not.toHaveBeenCalled();
  // the read-only and report pools are created at boot (startup/dbReport's boot line is a deploy check);
  // the read-only pool is asked for once more by the grants step (lib/roGrants.js), which a maintenance boot skips
  expect(getRoDb).toHaveBeenCalledTimes(2);
  expect(getReportDb).toHaveBeenCalledTimes(1);
});

test('maintenance ON: no reconcile (DDL on a frozen database); the spool is warmed; says so loudly', async () => {
  process.env.MAINTENANCE_MODE = '1';
  await init(seams);
  expect(recSpy).not.toHaveBeenCalled();
  // the storage-provider read is a read: it runs on a maintenance revision too (as it did from server.js)
  expect(refreshSpy).toHaveBeenCalledTimes(1);
  expect(refreshSpy).toHaveBeenCalledWith(pool);
  expect(spoolSpy).toHaveBeenCalledTimes(1);
  // one tenant: the call it always was — no tenant named, outside every ambient (T8d-3 names them only when there are more)
  expect(spoolSpy.mock.calls).toEqual([[]]);
  expect(spoolAmbient).toEqual([null]);
  expect(tqSpy).toHaveBeenCalledTimes(1);
  // …and so are the read-only and report pools created, as route load did on a maintenance revision before T2
  expect(getRoDb).toHaveBeenCalledTimes(1);
  expect(getReportDb).toHaveBeenCalledTimes(1);
  expect(warnSpy.mock.calls.flat().join(' ')).toMatch(/MAINTENANCE_MODE=1/);
});

test("MAINTENANCE_MODE='0' is the ordinary boot", async () => {
  process.env.MAINTENANCE_MODE = '0';
  await init(seams);
  expect(recSpy).toHaveBeenCalledTimes(1);
  expect(spoolSpy).not.toHaveBeenCalled();
});

test('a spool warmup that rejects does not reject boot', async () => {
  process.env.MAINTENANCE_MODE = '1';
  spoolSpy.mockImplementation(() => Promise.reject(new Error('metadata server down')));
  await expect(init(seams)).resolves.toBeUndefined();
  // let the rejection settle; an unhandled one would fail the run
  await new Promise((r) => setImmediate(r));
});

test('a pool passed the old way is refused, not ignored', async () => {
  await expect(init({ query: async () => [[]] })).rejects.toThrow(/no longer takes a pool/);
  expect(tqSpy).not.toHaveBeenCalled();
  expect(recSpy).not.toHaveBeenCalled();
});
