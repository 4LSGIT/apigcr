// tests/tenantBlankDefaults.appt.test.js
//
/**
 * Tenancy T8d-4 — who an appointment is with when nobody said.
 *
 * services/apptService.js createAppt defaulted `appt_with` to user 1: a named
 * person at the first firm, and in every other tenant the platform operator.
 * The default now answers the implicit tenant only (lib/tenantDefaults.js);
 * any other tenant is refused, with a 400, BEFORE anything is read or written.
 *
 * The three ways in that carried the literal, each for the implicit tenant
 * first (one tenant, no ambient; then inside tenant.run) and then as tenant 2:
 *   createAppt itself                         (the real function; the INSERT's bind is read)
 *   the create_appointment workflow function  (through the real createAppt)
 *   calendarWriteService.schedule, a meeting  (through the real createAppt)
 *
 * Stub posture mirrors tests/apptService.typeKey.test.js: an SQL-routing db
 * whose calls are recorded; everything that leaves the process is a mock.
 *
 * Run: npx jest tests/tenantBlankDefaults.appt.test.js
 */
'use strict';

jest.mock('../services/settingsService', () => ({ getSettings: jest.fn(async () => ({})) }));
jest.mock('../services/phoneService',    () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../services/emailService',    () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../services/gcalService', () => ({
  createEvent:    jest.fn(async () => ({ id: 'gcal-evt-1' })),
  deleteEvent:    jest.fn(async () => ({})),
  _resolveTarget: jest.fn(async () => ({ calendarId: 'firm@example.test' })),
}));
jest.mock('../services/taskService',     () => ({ createTask: jest.fn(async () => ({ task_id: 1 })) }));
jest.mock('../services/logService',      () => ({ createLogEntry: jest.fn(async () => ({ log_id: 1 })) }));
jest.mock('../services/resolverService', () => ({ resolve: jest.fn(async (s) => s) }));
jest.mock('../lib/sequenceEngine', () => ({
  cancelSequences: jest.fn(async () => ({})),
  cancelByApptId:  jest.fn(async () => ({})),
  enrollContact:   jest.fn(async () => ({})),
}));
jest.mock('../services/hookService', () => ({ executeHook: jest.fn(async () => ({})) }));
jest.mock('../services/pipelineService', () => ({ advanceStage: jest.fn(async () => ({})) }));
jest.mock('../lib/domainEvents', () => ({
  emit:         jest.fn(() => Promise.resolve()),
  buildChanges: jest.fn(() => ({})),
  runAsAction:  (_ruleId, fn) => fn(),
  MAX_DEPTH:    4,
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const tenant              = require('../lib/tenant');
const firmConfig          = require('../lib/firmConfig');
const apptService         = require('../services/apptService');
const calendarTypeService = require('../services/calendarTypeService');
const calendarWrite       = require('../services/calendarWriteService');
const fns                 = require('../lib/internal_functions/appointments');

const A = tenant.implicit();
let B = null;
const WITH = 7;                       // the bind of appt_with in createAppt's INSERT (tests/apptService.typeKey.test.js)

function makeDb() {
  const calls = [];
  const rows = new Map();
  let nextId = 900;
  const handler = async (sql, params = []) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    calls.push({ sql: flat, params });
    if (/^INSERT INTO appts/i.test(flat)) {
      const id = ++nextId;
      rows.set(id, { appt_id: id, appt_client_id: params[0], appt_case_id: params[1], appt_type: params[2], appt_length: params[3], appt_platform: params[4],
        appt_date: params[5], appt_status: 'Scheduled', appt_with: params[WITH], appt_note: params[8], appt_gcal: '', appt_gcal_user: null, type_key: params[14] });
      return [{ insertId: id, affectedRows: 1 }];
    }
    if (/^SELECT \* FROM appts WHERE appt_id/i.test(flat) || /^SELECT appt_client_id, appt_case_id, appt_type, appt_date/i.test(flat)) {
      const row = rows.get(Number(params[0])); return [row ? [row] : []];
    }
    if (/^UPDATE /i.test(flat)) return [{ affectedRows: 1 }];
    if (/sequence_enrollments/i.test(flat)) return [[{ activeEnrollments: 0 }]];
    return [[]];
  };
  const conn = { query: handler, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, destroy: () => {} };
  return { calls, rows, query: handler, getConnection: async () => conn, withTransaction: async (fn) => fn(conn) };
}
const inserted = (db) => db.calls.filter((c) => /^INSERT INTO appts/i.test(c.sql));
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };

const BASE = { contact_id: 77, appt_length: 30, appt_platform: 'Zoom', appt_date: '2026-09-10 14:00', appt_type: 'Planning call' };
const MEETING = [{ type_key: 'planning', label: 'Planning call', kind: 'meeting', singleton: 0, blocks_default: 'attendee', client_attends: 1, default_length: 30,
  approaching_offsets: null, ingest_aliases: null, case_types: null, active: 1, sort_order: 0 }];

// The three ways in. Each → the db it ran on (so the INSERT can be read), or throws.
const WAYS = {
  'createAppt': async (db, extra) => { await apptService.createAppt(db, { ...BASE, ...extra }); },
  'create_appointment (workflow function)': async (db, extra) => { await fns.create_appointment({ ...BASE, ...extra }, db); },
  'calendarWriteService.schedule (a meeting)': async (db, extra) => {
    await calendarWrite.schedule(db, { type_key: 'planning', anchor: { contact_id: 77 }, starts_at: '2026-09-10 14:00', length_min: 30,
      ...(extra.appt_with === undefined ? {} : { with_user_id: extra.appt_with }) });
  },
};

beforeAll(async () => {
  calendarTypeService._primeCache(MEETING);
  firmConfig._test({ db: { query: async () => [[{ key: 'firm_timezone', value: 'America/Chicago' }]] }, tenant: A, resetCache: true });
  await firmConfig.ensureLoaded(A);
});
afterAll(() => calendarTypeService.invalidate());
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

function implicitRuns(inside) {
  const run = (fn) => (inside ? tenant.run(A, fn) : fn());
  test.each(Object.keys(WAYS))('%s: nobody named → user 1, as it always was; a named provider is kept', async (way) => {
    let db = makeDb();
    await run(() => WAYS[way](db, {}));
    await flush();
    expect(inserted(db).map((c) => c.params[WITH])).toEqual([1]);
    db = makeDb();
    await run(() => WAYS[way](db, { appt_with: 5 }));
    await flush();
    expect(inserted(db).map((c) => c.params[WITH])).toEqual([5]);
  });
}

describe('one tenant, no ambient — the implicit tenant', () => { implicitRuns(false); });
describe('one tenant, inside tenant.run — the same', () => { implicitRuns(true); });

describe('two tenants', () => {
  beforeAll(async () => {
    B = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    firmConfig._test({ db: { query: async () => [[{ key: 'firm_timezone', value: 'America/Chicago' }]] }, tenant: B, resetCache: true });
    await firmConfig.ensureLoaded(B);
    tenant.run(B, () => calendarTypeService._primeCache(MEETING));   // the registry cache is per tenant
  });

  describe('the implicit tenant is as before', () => { implicitRuns(true); });

  test.each(Object.keys(WAYS))('tenant 2 — %s: nobody named → refused with a 400 before anything is read or written', async (way) => {
    const db = makeDb();
    let err = null;
    try { await tenant.run(B, () => WAYS[way](db, {})); } catch (e) { err = e; }
    await flush();
    expect(err).toMatchObject({ message: 'Missing appt_with — name the user this appointment is with', status: 400 });
    expect(inserted(db)).toEqual([]);
    // createAppt itself asked the database for nothing (the facade's own type lookup is primed; the function validates first)
    expect(db.calls.filter((c) => !/calendar_item_types/i.test(c.sql))).toEqual([]);
  });

  test.each(Object.keys(WAYS))('tenant 2 — %s: a named provider is written as named, never user 1', async (way) => {
    const db = makeDb();
    await tenant.run(B, () => WAYS[way](db, { appt_with: 5 }));
    await flush();
    expect(inserted(db).map((c) => c.params[WITH])).toEqual([5]);
  });

  test('tenant 2 — an explicit 0 (nobody) and null are the caller\'s own words and are not replaced', async () => {
    for (const given of [0, null]) {
      const db = makeDb();
      await tenant.run(B, () => apptService.createAppt(db, { ...BASE, appt_with: given }));
      await flush();
      expect([given, inserted(db).map((c) => c.params[WITH])]).toEqual([given, [given]]);
    }
  });
});

test('no code line of the three files defaults the provider to a user id (source)', () => {
  const fs = require('fs');
  const path = require('path');
  const code = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  for (const rel of ['services/apptService.js', 'lib/internal_functions/appointments.js', 'services/calendarWriteService.js']) {
    expect([rel, /(appt_with|with_user_id)\s*(=|\?\?|\|\|)\s*[1-9]/.test(code(rel)), /\?\s*[1-9]\d*\s*:\s*Number\(with_user_id\)/.test(code(rel))]).toEqual([rel, false, false]);
  }
  expect((code('services/apptService.js').match(/implicitOnly\(1, 'appt_with'\)/g) || []).length).toBe(1);
});
