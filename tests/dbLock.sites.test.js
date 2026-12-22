// tests/dbLock.sites.test.js
//
/**
 * Tenancy T5 — the lock sites that have no session-aware suite of their own,
 * against tests/helpers/lockSessions.js (per-session MySQL lock semantics).
 *
 *   - routes/booking.js bookUnderLock and routes/manage.js reschedule share
 *     'book:<provider>': ONE take of the per-database name on the pinned
 *     connection (Tenancy T5b — the bare name of the T5 rollout is gone),
 *     released on success, on a slot gone and on a thrown body; the name
 *     held elsewhere is the route's busy answer (a thrown error → 500), with
 *     nothing booked; a bare name held elsewhere blocks nothing. A
 *     connection that may still hold the lock — a failed RELEASE, or a
 *     GET_LOCK that threw — is destroyed, never pooled.
 *   - routes/api.keyTasks.js takes 'yc_key_tasks_<root>' SINGLE: the
 *     per-database name only, 5 s wait — a bare name held elsewhere does not
 *     block it; the suffixed one held is the route's 503.
 * The other sites are proven in their own suites: sequenceEngine
 * (sequences.enrollHardening), pipelineService (pipelineService),
 * oauthService (oauthService.lock), fieldDefReconciler (customFields.s3).
 *
 *   npx jest tests/dbLock.sites.test.js
 */
'use strict';

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
jest.mock('../services/apptService', () => ({
  cancelAppt: jest.fn(async () => ({})),
  rescheduleAppt: jest.fn(async () => ({ new_appt_id: 778 })),
  createAppt: jest.fn(async () => ({ appt_id: 777 })),
  insertApptLog: jest.fn(async () => ({})),
}));
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn() }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../services/optoutService', () => ({
  ...jest.requireActual('../services/optoutService'),
  findOptedOut: jest.fn(async () => []),
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/taskService', () => ({
  ...jest.requireActual('../services/taskService'),
  findAssignableStaff: jest.fn(async () => ({ user: 9 })),
  countRecentSessionKeyTasks: jest.fn(async () => 0),
  createTask: jest.fn(async () => ({ task_id: 501 })),
  getTask: jest.fn(async () => ({ task_id: 501, title: 'x', action_token: 'not-shown' })),
}));

const express = require('express');
const { DateTime } = require('luxon');
const dbLock = require('../lib/dbLock');
const { lockWorld, lockSteps } = require('./helpers/lockSessions');
const { makeDb, primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const apptService = require('../services/apptService');
const availability = require('../services/availabilityService');
const brandService = require('../services/brandService');

const OK_STEPS = (base, s = 'conn#1') => [[s, 'GET', 'suffixed', base], [s, 'RELEASE', 'suffixed', base]];
// The statements themselves, byte for byte, as [sql, params].
const OK_SQL = (base, wait, alias = 'lockAcquired') => [
  [dbLock.getLockSql(alias), [base, base, base, wait]],
  [dbLock.RELEASE_SQL, [base, base, base]],
];
const lockSql = (log) => log.filter(([, s]) => /GET_LOCK|RELEASE_LOCK/.test(s)).map(([, sql, params]) => [sql, params]);

// The pinned connection with statements that fail: a lost socket on RELEASE,
// or a GET_LOCK that throws (acquire() then throws with dbLockMayBeHeld — the
// statement may have been applied, the connection may hold the name).
function failingConnections(pool, { releaseThrows = false, getThrows = false } = {}) {
  const getConnection = pool.getConnection;
  pool.getConnection = async () => {
    const c = await getConnection();
    const q = c.query;
    c.query = async (sql, p) => {
      const lost = () => { throw Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' }); };
      if (releaseThrows && /RELEASE_LOCK/.test(sql)) lost();
      if (getThrows && /GET_LOCK/.test(sql)) lost();
      return q(sql, p);
    };
    return c;
  };
  return pool;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { console.error.mockRestore(); console.log.mockRestore(); console.warn.mockRestore(); });

// ─────────────────────────────────────────────────────────────────────────────
describe('routes/booking.js bookUnderLock — book:<provider>, one take', () => {
  const { bookUnderLock } = require('../routes/booking')._test;
  const VIEW = { id: 7, appt_length: 30, buffer_min: 0, granularity_min: 15, min_notice_min: 0, _page_windows: null,
    appt_type: 'Consultation', type_key: 'consultation', platform: 'telephone', brand_id: null };
  const START = '2030-01-02 10:00';
  const book = (db) => bookUnderLock(db, VIEW, 1, '2030-01-02', START, 55, '', 'test');
  const pool = () => {
    const w = lockWorld({ handle: (session, s) => { throw new Error(`unscripted ${session}: ${s}`); } });
    w.db = w.pool();
    return w;
  };

  test('success: one GET and one RELEASE of the per-database name on one pinned connection; the connection goes back', async () => {
    availability.getSlots.mockResolvedValue({ 1: [START] });
    const w = pool();
    await expect(book(w.db)).resolves.toEqual({ apptId: 777 });
    expect(lockSteps(w.log)).toEqual(OK_STEPS('book:1'));
    expect(lockSql(w.log)).toEqual(OK_SQL('book:1', 10));
    expect(w.held()).toEqual({});
    expect([w.state.pinned, w.state.released, w.state.destroyed]).toEqual([1, 1, 0]);
  });

  test('a BARE book:1 held elsewhere on the server blocks nothing and is not touched: booked', async () => {
    availability.getSlots.mockResolvedValue({ 1: [START] });
    const w = pool();
    w.holdElsewhere('book:1');
    await expect(book(w.db)).resolves.toEqual({ apptId: 777 });
    expect(lockSteps(w.log)).toEqual(OK_STEPS('book:1'));
    expect(w.held()).toEqual({ 'book:1': 'elsewhere' });
    expect([w.state.released, w.state.destroyed]).toEqual([1, 0]);
  });

  test('the name held (a sibling instance) → the busy error, nothing booked, one statement, the connection goes back', async () => {
    const w = pool();
    w.holdElsewhere(w.suffixed('book:1'));
    await expect(book(w.db)).rejects.toThrow('Could not acquire booking lock for provider 1');
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(availability.getSlots).not.toHaveBeenCalled();
    expect(lockSteps(w.log)).toEqual([['conn#1', 'GET', 'suffixed', 'book:1']]);
    expect([w.state.released, w.state.destroyed]).toEqual([1, 0]);
  });

  test('a slot gone and a thrown body both release the name', async () => {
    availability.getSlots.mockResolvedValue({ 1: [] });
    const gone = pool();
    await expect(book(gone.db)).resolves.toBeNull();
    expect(lockSteps(gone.log)).toEqual(OK_STEPS('book:1'));

    availability.getSlots.mockResolvedValue({ 1: [START] });
    apptService.createAppt.mockRejectedValueOnce(new Error('insert failed'));
    const thrown = pool();
    await expect(book(thrown.db)).rejects.toThrow('insert failed');
    expect(lockSteps(thrown.log)).toEqual(OK_STEPS('book:1'));
    expect(thrown.held()).toEqual({});
  });

  // T5 review: a connection that may still hold the lock is DESTROYED, never
  // handed back to the pool (the next borrower would hold the booking lock).
  test.each([
    ['the name lost to another session mid-body (RELEASE answers 0)', (w) => w.lose(w.suffixed('book:1'), 'elsewhere')],
    ['the name lost mid-body (RELEASE answers NULL)', (w) => w.lose(w.suffixed('book:1'))],
  ])('%s → the booking stands, the connection is destroyed', async (_l, lose) => {
    const w = pool();
    availability.getSlots.mockImplementation(async () => { lose(w); return { 1: [START] }; });
    await expect(book(w.db)).resolves.toEqual({ apptId: 777 });
    expect([w.state.released, w.state.destroyed]).toEqual([0, 1]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[booking] RELEASE_LOCK failed — discarding the connection'), expect.any(String));
  });

  test('a RELEASE that throws → the connection is destroyed', async () => {
    availability.getSlots.mockResolvedValue({ 1: [START] });
    const w = pool();
    failingConnections(w.db, { releaseThrows: true });
    await expect(book(w.db)).resolves.toEqual({ apptId: 777 });
    expect([w.state.released, w.state.destroyed]).toEqual([0, 1]);
  });

  // T5b: a GET_LOCK that throws may have been applied — the connection is
  // destroyed, not handed back, and no RELEASE is attempted on it.
  test('a GET_LOCK that throws (dbLockMayBeHeld) → the connection is destroyed, nothing booked', async () => {
    const w = pool();
    failingConnections(w.db, { getThrows: true });
    const err = await book(w.db).catch((e) => e);
    expect([err.message, err.dbLockMayBeHeld]).toEqual(['Connection lost', true]);
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(lockSteps(w.log)).toEqual([]);
    expect([w.state.released, w.state.destroyed]).toEqual([0, 1]);
  });

  test('booking and manage name the same lock: one provider, one base', () => {
    const src = (f) => require('fs').readFileSync(require('path').join(__dirname, '..', f), 'utf8');
    for (const f of ['routes/booking.js', 'routes/manage.js']) {
      expect(src(f)).toContain('const lockKey = `book:${providerId}`;');
      expect(src(f).match(/dbLock\.acquire\(conn, lockKey, LOCK_TIMEOUT_SECONDS,\s+\{ alias: 'lockAcquired' \}\)/g)).toHaveLength(1);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('routes/manage.js reschedule — the same book:<provider>, one take', () => {
  const manage = require('../routes/manage');
  const TOKEN = 'b'.repeat(32);
  const TOKEN_SELECT = /FROM appts a .*WHERE a\.appt_manage_token = \?/;
  const tomorrow10 = () => DateTime.now().setZone('America/Detroit').plus({ days: 1 }).set({ hour: 10, minute: 0 }).toFormat('yyyy-MM-dd HH:mm');
  const dayAfter10 = () => DateTime.now().setZone('America/Detroit').plus({ days: 2 }).set({ hour: 10, minute: 0 }).toFormat('yyyy-MM-dd HH:mm');
  let db; let w; let server; let base; let ipN = 0;

  function world() {
    const appt = { appt_id: 700, appt_client_id: 55, appt_case_id: '', appt_status: 'Scheduled', appt_type: 'Mediation', appt_platform: 'Zoom',
      appt_length: 30, appt_with: 9, appt_view_id: 5, appt_source: null, brand_id: null, appt_start: tomorrow10(),
      contact_fname: 'Dana', user_real_name: 'Stuart', user_name: 'ss',
      view_logo_url: null, view_logo_link_url: null, view_accent_color: null };
    db = makeDb({
      contacts: { 55: { contact_id: 55, contact_fname: 'Dana', contact_phone: '3135550155', contact_email: 'dana@example.com' } },
      extra: [
        [TOKEN_SELECT, (p) => [p[0] === TOKEN ? [{ ...appt }] : []]],
        [/FROM appts a LEFT JOIN users u ON u\.user = a\.appt_with WHERE a\.appt_client_id = \?/, () => [[]]],
        [/^SELECT appt_status FROM appts WHERE appt_id/, () => [[{ appt_status: appt.appt_status }]]],
        [/^SELECT appt_manage_token FROM appts WHERE appt_id = \? LIMIT 1$/, () => [[{ appt_manage_token: 'c'.repeat(32) }]]],
      ],
    });
    // Lock statements go to the session model; everything else to the world.
    w = lockWorld({ handle: (_session, s, p) => db.query(s, p) });
    db.getConnection = w.pool().getConnection;
    return w;
  }

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(manage);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    resetFirm();
  });
  beforeEach(async () => {
    brandService.invalidate();
    await primeFirm();
    availability.getSlots.mockImplementation(async (_c, { providerIds }) => ({ [providerIds[0]]: [dayAfter10()] }));
  });

  const reschedule = () => fetch(`${base}/api/m/${TOKEN}/reschedule`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.8.0.${(ipN++ % 250) + 1}` },
    body: JSON.stringify({ start: dayAfter10() }),
  });

  test('success: one GET and one RELEASE of the per-database name, before the response', async () => {
    world();
    const res = await reschedule();
    expect(res.status).toBe(200);
    expect(apptService.rescheduleAppt).toHaveBeenCalledTimes(1);
    expect(lockSteps(w.log)).toEqual(OK_STEPS('book:9'));
    expect(lockSql(w.log)).toEqual(OK_SQL('book:9', 10));
    expect(w.held()).toEqual({});
  });

  test('a BARE book:9 held elsewhere on the server blocks nothing: moved', async () => {
    world();
    w.holdElsewhere('book:9');
    const res = await reschedule();
    expect(res.status).toBe(200);
    expect(apptService.rescheduleAppt).toHaveBeenCalledTimes(1);
    expect(lockSteps(w.log)).toEqual(OK_STEPS('book:9'));
    expect(w.held()).toEqual({ 'book:9': 'elsewhere' });
  });

  test('the name held (booking or manage, a sibling instance) → today\'s busy answer, nothing moved, the connection goes back', async () => {
    world();
    w.holdElsewhere(w.suffixed('book:9'));
    const res = await reschedule();
    expect(res.status).toBe(500);
    expect(apptService.rescheduleAppt).not.toHaveBeenCalled();
    expect(lockSteps(w.log)).toEqual([['conn#1', 'GET', 'suffixed', 'book:9']]);
    expect([w.state.released, w.state.destroyed]).toEqual([1, 0]);
  });

  test('a thrown body releases the name', async () => {
    world();
    apptService.rescheduleAppt.mockRejectedValueOnce(new Error('write failed'));
    const res = await reschedule();
    expect(res.status).toBe(500);
    expect(lockSteps(w.log)).toEqual(OK_STEPS('book:9'));
    expect(w.held()).toEqual({});
    expect([w.state.released, w.state.destroyed]).toEqual([1, 0]);
  });

  // T5 review: as booking — a connection that may still hold the lock is destroyed.
  test('the lock lost mid-body (RELEASE answers 0) → the reschedule stands, the connection is destroyed', async () => {
    world();
    apptService.rescheduleAppt.mockImplementationOnce(async () => { w.lose(w.suffixed('book:9'), 'elsewhere'); return { new_appt_id: 778 }; });
    const res = await reschedule();
    expect(res.status).toBe(200);
    expect([w.state.released, w.state.destroyed]).toEqual([0, 1]);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[manage] RELEASE_LOCK failed — discarding the connection'), expect.any(String));
  });

  test('a RELEASE that throws → destroyed', async () => {
    world();
    failingConnections(db, { releaseThrows: true });
    const res = await reschedule();
    expect(res.status).toBe(200);
    expect([w.state.released, w.state.destroyed]).toEqual([0, 1]);
  });

  test('a GET_LOCK that throws (dbLockMayBeHeld) → destroyed, nothing moved, the 500', async () => {
    world();
    failingConnections(db, { getThrows: true });
    const res = await reschedule();
    expect(res.status).toBe(500);
    expect(apptService.rescheduleAppt).not.toHaveBeenCalled();
    expect([w.state.released, w.state.destroyed]).toEqual([0, 1]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('routes/api.keyTasks.js POST — yc_key_tasks_<root>, single take', () => {
  const { hashKey } = require('../lib/auth.readonly');
  const taskService = require('../services/taskService');
  const keyTasks = require('../routes/api.keyTasks');
  const KEY = 'ycro_t5unitfixture';   // secret-scan: allow
  const BASE = 'yc_key_tasks_40';

  function keyWorld() {
    const w = lockWorld({
      handle: (_session, s, params) => {
        if (/WHERE k\.key_hash = \?/.test(s)) {
          return [params[0] === hashKey(KEY) ? [{ id: 40, label: 'mgr', expires_at: new Date(Date.now() + 3600e3), revoked_at: null,
            scopes: ['tasks.own'], parent_key_id: null, parent_id: null, created_by: 6 }] : []];
        }
        if (/^UPDATE readonly_api_keys SET last_used_at/.test(s)) return [{}];
        if (/admin_audit_log/.test(s)) return [{}];
        throw new Error('unscripted: ' + s);
      },
    });
    w.db = w.pool();
    return w;
  }
  async function create(w) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = w.db; next(); });
    app.use(keyTasks);
    const server = await new Promise((r) => { const sv = app.listen(0, '127.0.0.1', () => r(sv)); });
    try {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api/key-tasks`, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-readonly-api-key': KEY },
        body: JSON.stringify({ to: 9, title: 'x', send_assignment_email: false }) });
      return r.status;
    } finally { await new Promise((r) => server.close(r)); }
  }

  test('one GET and one RELEASE of the per-database name, 5 s wait, on the pinned connection', async () => {
    const w = keyWorld();
    expect(await create(w)).toBe(200);
    expect(taskService.createTask).toHaveBeenCalledTimes(1);
    expect(lockSteps(w.log)).toEqual([['conn#1', 'GET', 'suffixed', BASE], ['conn#1', 'RELEASE', 'suffixed', BASE]]);
    expect(w.log.find(([, s]) => /GET_LOCK/.test(s))[2]).toEqual([BASE, BASE, BASE, 5]);
    expect(w.held()).toEqual({});
  });

  test('a RELEASE answering 0 is checked (dbLock.releaseName) and, as before, swallowed: 200, the connection goes back', async () => {
    const w = keyWorld();
    taskService.createTask.mockImplementationOnce(async () => { w.lose(w.suffixed(BASE), 'elsewhere'); return { task_id: 501 }; });
    const releaseName = jest.spyOn(dbLock, 'releaseName');
    expect(await create(w)).toBe(200);
    expect(releaseName).toHaveBeenCalledTimes(1);
    await expect(releaseName.mock.results[0].value).rejects.toMatchObject({ code: 'DB_LOCK_NOT_RELEASED', dbLockAnswer: 0 });
    expect([w.state.released, w.state.destroyed]).toEqual([1, 0]);
    releaseName.mockRestore();
  });

  test('a bare name held elsewhere does not block it (single take); the suffixed name held is the 503', async () => {
    const free = keyWorld();
    free.holdElsewhere(BASE);
    expect(await create(free)).toBe(200);
    const busy = keyWorld();
    busy.holdElsewhere(busy.suffixed(BASE));
    expect(await create(busy)).toBe(503);
  });
});
