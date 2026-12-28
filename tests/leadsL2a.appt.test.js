/**
 * Leads L2a — what apptService.createAppt does with a booking's intake
 * snapshot (`intake`, lib/bookingQuestions.js snapshot).
 *
 *   - the snapshot is stored by ONE extra statement, on the transaction's own
 *     connection, right after the INSERT and before the log entry:
 *       UPDATE appts SET appt_intake = ? WHERE appt_id = ?   [JSON text, id]
 *     The INSERT itself is untouched (other suites read its binds by position).
 *   - the creation log entry gains one line per question ("Intake N: <label>")
 *     and the typed number's line; the visitor's note stays its own line.
 *   - the view hook's `created` payload gains `answers` — only when something
 *     was asked.
 *   - a caller without a snapshot (every caller but the public booking, a
 *     reschedule successor included) sends no such statement, logs no such
 *     line and fires the payload it always did.
 *
 * Driven through the real createAppt over a SQL-matching stub (the harness of
 * tests/bookingSrcTag.hook.test.js). The column on the engine, the real log
 * row and the JSON round trip: tests/leadsL2a.mysql.test.js.
 *
 * Run:  npx jest tests/leadsL2a.appt.test.js
 */
'use strict';

jest.mock('../services/settingsService', () => ({ getSettings: jest.fn(async () => ({})) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../services/gcalService', () => ({
  createEvent:    jest.fn(async () => ({ id: 'gcal-evt-1' })),
  deleteEvent:    jest.fn(async () => ({})),
  _resolveTarget: jest.fn(async () => ({ calendarId: 'firm@example.com' })),
}));
jest.mock('../services/taskService', () => ({ createTask: jest.fn(async () => ({ task_id: 4242 })) }));
jest.mock('../services/logService', () => ({ createLogEntry: jest.fn(async () => ({ log_id: 1 })) }));
jest.mock('../services/resolverService', () => ({ resolve: jest.fn(async (s) => s) }));
jest.mock('../lib/sequenceEngine', () => ({
  cancelSequences: jest.fn(async () => ({})),
  cancelByApptId:  jest.fn(async () => ({})),
  enrollContact:   jest.fn(async () => ({})),
}));
jest.mock('../services/hookService', () => ({ executeHook: jest.fn(async () => ({})) }));
jest.mock('../lib/domainEvents', () => ({
  emit:         jest.fn(() => Promise.resolve()),
  buildChanges: jest.fn(() => ({})),
  runAsAction:  (_ruleId, fn) => fn(),
  MAX_DEPTH:    4,
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const apptService = require('../services/apptService');
const hookService = require('../services/hookService');
const logService = require('../services/logService');
const calendarTypeService = require('../services/calendarTypeService');
const BQ = require('../lib/bookingQuestions');

beforeAll(() => calendarTypeService._primeCache(require('./fixtures/calendar_item_types.seed.json')));
afterAll(() => calendarTypeService.invalidate());

/** A pool whose transaction connection is told apart from the pool: every statement is logged as [where, sql, params]. */
function makeDb() {
  const sent = [];
  const unmatched = [];
  const rows = new Map();
  let nextInsertId = 900;
  const handler = (where) => async (sql, params = []) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    sent.push([where, flat, params]);
    if (/^INSERT INTO appts/i.test(flat)) {
      const id = ++nextInsertId;
      rows.set(id, { appt_id: id, appt_client_id: params[0], appt_case_id: params[1], appt_type: params[2], appt_length: params[3],
        appt_platform: params[4], appt_date: params[5], appt_status: 'Scheduled', appt_with: params[7], appt_note: params[8],
        appt_source: params[9], appt_gcal: '', appt_gcal_user: null, appt_view_id: params[12], rescheduled_from_appt_id: params[13] });
      return [{ insertId: id, affectedRows: 1 }];
    }
    if (flat === 'UPDATE appts SET appt_intake = ? WHERE appt_id = ?') { const r = rows.get(Number(params[1])); if (r) r.appt_intake = params[0]; return [{ affectedRows: r ? 1 : 0 }]; }
    if (/^SELECT \* FROM appts WHERE appt_id/i.test(flat)) { const r = rows.get(Number(params[0])); return [r ? [r] : []]; }
    if (/^SELECT appt_client_id, appt_case_id, appt_type, appt_date/i.test(flat)) { const r = rows.get(Number(params[0])); return [r ? [r] : []]; }
    if (/^UPDATE appts SET appt_gcal(_user)? = \?/i.test(flat)) return [{ affectedRows: 1 }];
    if (/^SELECT user_gcal_id FROM users WHERE user = \?/i.test(flat)) return [[]];
    if (/^SELECT contact_name, contact_email FROM contacts/i.test(flat)) return [[{ contact_name: 'Test Client', contact_email: 'client@example.test' }]];
    if (/^SELECT slug, source_tag, hook_id FROM booking_views WHERE id = \?/i.test(flat)) return [[{ slug: 'bk-consult', source_tag: null, hook_id: 30 }]];
    if (/^SELECT slug FROM hooks WHERE id = \? AND active = 1/i.test(flat)) return [[{ slug: 'booking-hook' }]];
    unmatched.push(flat);
    return [[]];
  };
  const conn = { query: handler('tx'), beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, destroy: () => {} };
  return { sent, unmatched, rows, query: handler('pool'), getConnection: async () => conn, withTransaction: async (fn) => fn(conn) };
}

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const hookPayloads = () => hookService.executeHook.mock.calls.map(([, , payload]) => payload);
const creationLog = () => logService.createLogEntry.mock.calls.map(([, entry]) => entry).find((e) => e.data && e.data.Status === 'Created');
const intakeWrites = (db) => db.sent.filter(([, sql]) => /appt_intake/.test(sql));

const BASE = { contact_id: 77, appt_length: 30, appt_type: 'Consultation', appt_platform: 'Zoom', appt_date: '2026-09-10 14:00', source: 'client', appt_view_id: 7 };
const VIEW = { id: 7, slug: 'bk-consult' };
const ASKED = [
  { id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', required: true },
  { id: 'q_heard', label: 'How did you hear about us?', type: 'choice', required: false, options: ['Search', 'A friend'] },
  { id: 'q_more', label: 'Anything else?', type: 'long_text', required: false },
];
const SNAP = BQ.snapshot(VIEW, ASKED, { q_garnish: 'yes', q_heard: 'A friend', q_more: null }, { typedPhone: '3135550199' });

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('createAppt with an intake snapshot', () => {
  test('one extra statement, in the transaction, between the INSERT and the log entry\'s read: the snapshot as JSON text', async () => {
    const db = makeDb();
    const r = await apptService.createAppt(db, { ...BASE, intake: SNAP });
    await flush();
    expect(intakeWrites(db)).toEqual([['tx', 'UPDATE appts SET appt_intake = ? WHERE appt_id = ?', [JSON.stringify(SNAP), r.appt_id]]]);
    const order = db.sent.filter(([where]) => where === 'tx').map(([, sql]) => sql.slice(0, 40));
    expect(order.slice(0, 3)).toEqual([
      'INSERT INTO appts (appt_client_id, appt_',
      'UPDATE appts SET appt_intake = ? WHERE a',
      'SELECT appt_client_id, appt_case_id, app',                                   // insertApptLog's read, then its entry
    ]);
    expect(JSON.parse(db.rows.get(r.appt_id).appt_intake)).toEqual(SNAP);
    expect(db.unmatched).toEqual([]);
  });

  test('the INSERT is the one it was: the same columns, the same eighteen binds, no snapshot among them', async () => {
    const withSnap = makeDb(); const without = makeDb();
    await apptService.createAppt(withSnap, { ...BASE, intake: SNAP });
    await apptService.createAppt(without, { ...BASE });
    await flush();
    const ins = (db) => db.sent.find(([, sql]) => /^INSERT INTO appts/.test(sql));
    expect(ins(withSnap)[1]).toBe(ins(without)[1]);
    expect(ins(withSnap)[1]).not.toMatch(/appt_intake/);
    expect(ins(withSnap)[2]).toHaveLength(18);
    const strip = (p) => p.map((v, i) => (i === 11 ? 'TOKEN' : v instanceof Date ? v.toISOString() : v));   // bind 11 is the minted manage token
    expect(strip(ins(withSnap)[2])).toEqual(strip(ins(without)[2]));
  });

  test('the creation log entry: one numbered line per question and the typed number, as text; the note keeps its own line', async () => {
    const db = makeDb();
    await apptService.createAppt(db, { ...BASE, note: 'call after five', intake: SNAP });
    await flush();
    const entry = creationLog();
    expect(entry.data).toMatchObject({
      Status: 'Created', Note: 'call after five',
      'Intake 1: Are your wages being garnished?': 'Yes',
      'Intake 2: How did you hear about us?': 'A friend',
      'Intake 3: Anything else?': '(no answer)',
      'Phone typed': '(313) 555-0199 — differs from the number on file; the contact\'s number was not changed',
    });
    for (const v of Object.values(entry.data)) expect(typeof v).toBe('string');
    expect(entry.data.Note).not.toMatch(/garnish|A friend/);
  });

  test('the note handed to the INSERT is the visitor\'s note alone — no answer is appended to it', async () => {
    const db = makeDb();
    await apptService.createAppt(db, { ...BASE, note: 'call after five', intake: SNAP });
    expect(db.sent.find(([, sql]) => /^INSERT INTO appts/.test(sql))[2][8]).toBe('call after five');
  });

  test('the view hook\'s created payload gains `answers`', async () => {
    const db = makeDb();
    const r = await apptService.createAppt(db, { ...BASE, intake: SNAP });
    await flush();
    expect(hookPayloads()).toEqual([{
      event: 'created', appt_id: r.appt_id, contact_id: 77, provider: 1, start: '2026-09-10 14:00', view_slug: 'bk-consult', source: null,
      answers: [
        { id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', answer: 'yes' },
        { id: 'q_heard', label: 'How did you hear about us?', type: 'choice', answer: 'A friend' },
        { id: 'q_more', label: 'Anything else?', type: 'long_text', answer: null },
      ],
    }]);
  });

  test('a booking with nothing to record (lib snapshot → null): no statement names the column, no log line, no payload key', async () => {
    const nothing = BQ.snapshot(VIEW, null, {});
    expect(nothing).toBeNull();
    const db = makeDb();
    await apptService.createAppt(db, { ...BASE, intake: nothing });
    await flush();
    expect(intakeWrites(db)).toEqual([]);
    expect(db.sent.filter(([, sql]) => /intake/i.test(sql))).toEqual([]);
    expect(Object.keys(creationLog().data).filter((k) => /Intake|Phone typed/.test(k))).toEqual([]);
    expect(Object.keys(hookPayloads()[0])).toEqual(['event', 'appt_id', 'contact_id', 'provider', 'start', 'view_slug', 'source']);
  });

  test('no questions but a typed number: stored, its one log line, and still no `answers` on the hook', async () => {
    const typed = BQ.snapshot(VIEW, null, {}, { typedPhone: '3135550199' });
    const db = makeDb();
    const r = await apptService.createAppt(db, { ...BASE, intake: typed });
    await flush();
    expect(intakeWrites(db)).toEqual([['tx', 'UPDATE appts SET appt_intake = ? WHERE appt_id = ?', [JSON.stringify(typed), r.appt_id]]]);
    expect(JSON.parse(intakeWrites(db)[0][2][0])).toEqual({ v: 1, view_id: 7, view_slug: 'bk-consult', questions: [], typed_phone: '3135550199' });
    expect(Object.keys(creationLog().data).filter((k) => /Intake|Phone typed/.test(k))).toEqual(['Phone typed']);
    expect(Object.keys(hookPayloads()[0])).toEqual(['event', 'appt_id', 'contact_id', 'provider', 'start', 'view_slug', 'source']);
  });
});

describe('createAppt without one', () => {
  test('no statement names the column, the log entry and the payload are what they were', async () => {
    const db = makeDb();
    await apptService.createAppt(db, { ...BASE, note: 'n' });
    await flush();
    expect(intakeWrites(db)).toEqual([]);
    expect(Object.keys(creationLog().data)).toEqual(['Appt ID', 'Appt Type', 'Appt Time', 'Status', 'Note']);
    expect(Object.keys(hookPayloads()[0])).toEqual(['event', 'appt_id', 'contact_id', 'provider', 'start', 'view_slug', 'source']);
    expect(db.unmatched).toEqual([]);
  });

  test('anything that is not a plain object is no snapshot: null, a list, text, a number', async () => {
    for (const junk of [null, undefined, [SNAP], JSON.stringify(SNAP), 5, true]) {
      jest.clearAllMocks();
      const db = makeDb();
      await apptService.createAppt(db, { ...BASE, intake: junk });
      await flush();
      expect([String(junk).slice(0, 20), intakeWrites(db)]).toEqual([String(junk).slice(0, 20), []]);
      expect('answers' in hookPayloads()[0]).toBe(false);
    }
  });

  test('a reschedule successor carries none: its payload has no `answers`', async () => {
    const db = makeDb();
    await apptService.createAppt(db, { ...BASE, hook_event: 'rescheduled', hook_rescheduled_from: 501 });
    await flush();
    expect(intakeWrites(db)).toEqual([]);
    expect(hookPayloads()[0]).toMatchObject({ event: 'rescheduled', rescheduled_from: 501 });
    expect('answers' in hookPayloads()[0]).toBe(false);
  });
});
