/**
 * Leads L2b — what apptService.createAppt does with a snapshot that carries
 * the view's text-message consent (`intake.consent`, lib/bookingConsent.js
 * evidence, placed by lib/bookingQuestions.js snapshot).
 *
 *   - the consent block is stored with the rest of the snapshot, by the same
 *     ONE statement on the transaction's connection — the wording verbatim;
 *   - the creation log entry gains ONE line, "Text consent": how the wording
 *     was shown. Never the wording, the address or the browser;
 *   - a snapshot that holds ONLY consent (a view that asks nothing) is stored
 *     all the same: with a mode there is always a snapshot;
 *   - the view hook's payload is unchanged: consent is not handed to a hook;
 *   - createAppt itself writes NOTHING to the consent ledger: that is
 *     services/bookingConsentService.js, after the commit
 *     (tests/leadsL2b.booking.test.js, tests/leadsL2b.mysql.test.js).
 *
 * The harness is tests/leadsL2a.appt.test.js's.
 *
 * Run:  npx jest tests/leadsL2b.appt.test.js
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
const BC = require('../lib/bookingConsent');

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
const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';
const WORDING = `By booking I agree to receive text messages.\n${IMG} ${SCRIPT}`;
const AT = new Date('2026-12-28T15:04:05.678Z');
const REQ = { viewId: 7, host: 'book.example.test', ip: '203.0.113.9', userAgent: 'L2b-Test-Browser/1.0', at: AT };
const TICKED = BC.evidence(BC.normalize('required', WORDING), { ...REQ, ticked: true });
const NOTICE = BC.evidence(BC.normalize('notice', WORDING), REQ);
const ASKED = [{ id: 'q_garnish', label: 'Are your wages being garnished?', type: 'yes_no', required: true }];

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('createAppt with a snapshot that carries consent', () => {
  test('a view that asks nothing but shows consent: the snapshot is stored — one statement, in the transaction, the wording verbatim', async () => {
    const snap = BQ.snapshot(VIEW, null, {}, { consent: TICKED });
    const db = makeDb();
    const r = await apptService.createAppt(db, { ...BASE, intake: snap });
    await flush();
    expect(intakeWrites(db)).toEqual([['tx', 'UPDATE appts SET appt_intake = ? WHERE appt_id = ?', [JSON.stringify(snap), r.appt_id]]]);
    const stored = JSON.parse(db.rows.get(r.appt_id).appt_intake);
    expect(stored).toEqual({ v: 1, view_id: 7, view_slug: 'bk-consult', questions: [],
      consent: { mode: 'required', text: WORDING, ticked: true, view_id: 7, host: 'book.example.test', ip: '203.0.113.9', user_agent: 'L2b-Test-Browser/1.0', at: '2026-12-28T15:04:05.678Z' } });
    expect(db.unmatched).toEqual([]);
  });

  test('the creation log entry gains ONE line — how it was shown — and nothing of the wording, the address or the browser', async () => {
    const db = makeDb();
    await apptService.createAppt(db, { ...BASE, note: 'call after five', intake: BQ.snapshot(VIEW, ASKED, { q_garnish: 'yes' }, { typedPhone: '3135550199', consent: TICKED }) });
    await flush();
    const entry = creationLog();
    expect(Object.keys(entry.data).filter((k) => !/^Appt /.test(k))).toEqual(['Status', 'Note', 'Intake 1: Are your wages being garnished?', 'Phone typed', 'Text consent']);
    expect(entry.data['Text consent']).toBe('The visitor ticked the consent checkbox on the booking page; the wording shown is kept with the appointment');
    expect(JSON.stringify(entry.data)).not.toMatch(/203\.0\.113\.9|L2b-Test-Browser|book\.example\.test|By booking|onerror/);
    for (const v of Object.values(entry.data)) expect(typeof v).toBe('string');
  });

  test('a notice: the line says a notice, no checkbox', async () => {
    const db = makeDb();
    await apptService.createAppt(db, { ...BASE, intake: BQ.snapshot(VIEW, null, {}, { consent: NOTICE }) });
    await flush();
    expect(creationLog().data['Text consent']).toBe('The consent wording was shown on the booking page (a notice, no checkbox); it is kept with the appointment');
  });

  test('a snapshot without consent — and no snapshot — log no such line', async () => {
    for (const intake of [BQ.snapshot(VIEW, ASKED, { q_garnish: 'no' }, {}), null]) {
      jest.clearAllMocks();
      const db = makeDb();
      await apptService.createAppt(db, { ...BASE, intake });
      await flush();
      expect('Text consent' in creationLog().data).toBe(false);
    }
  });

  test('the note handed to the INSERT is the visitor\'s alone; the INSERT names no consent', async () => {
    const db = makeDb();
    await apptService.createAppt(db, { ...BASE, note: 'call after five', intake: BQ.snapshot(VIEW, null, {}, { consent: TICKED }) });
    const ins = db.sent.find(([, sql]) => /^INSERT INTO appts/.test(sql));
    expect(ins[2][8]).toBe('call after five');
    expect(ins[1]).not.toMatch(/consent|appt_intake/);
    expect(JSON.stringify(ins[2])).not.toMatch(/By booking/);
  });

  test('the view hook\'s payload is the one it was: consent is not handed to a hook', async () => {
    const withConsent = makeDb();
    await apptService.createAppt(withConsent, { ...BASE, intake: BQ.snapshot(VIEW, ASKED, { q_garnish: 'yes' }, { consent: TICKED }) });
    await flush();
    const [a] = hookPayloads();
    jest.clearAllMocks();
    const without = makeDb();
    await apptService.createAppt(without, { ...BASE, intake: BQ.snapshot(VIEW, ASKED, { q_garnish: 'yes' }, {}) });
    await flush();
    const [b] = hookPayloads();
    const strip = ({ appt_id, ...rest }) => rest;
    expect(strip(a)).toEqual(strip(b));
    expect(JSON.stringify(a)).not.toMatch(/consent|By booking|203\.0\.113\.9/);
    // …and a view that asks nothing hands the hook no answers at all
    jest.clearAllMocks();
    await apptService.createAppt(makeDb(), { ...BASE, intake: BQ.snapshot(VIEW, null, {}, { consent: TICKED }) });
    await flush();
    expect('answers' in hookPayloads()[0]).toBe(false);
  });

  test('createAppt writes nothing to the consent ledger and reads no consent: that is after the commit, and not its job', async () => {
    const db = makeDb();
    await apptService.createAppt(db, { ...BASE, intake: BQ.snapshot(VIEW, null, {}, { consent: TICKED }) });
    await flush();
    expect(db.sent.filter(([, sql]) => /comm_consent|contact_phones|sms_optout/.test(sql))).toEqual([]);
  });
});
