/**
 * Leads L3c — what apptService.createAppt does with the visit a booking was
 * made on (`attribution`, services/pageVisitService.js findBookingVisit).
 *
 *   - the visit is CLAIMED and the copy stored by statements of their own, on
 *     the transaction's connection, after the INSERT (and the intake
 *     snapshot) and before the log entry, under a savepoint:
 *       SAVEPOINT appt_attribution
 *       UPDATE page_visits SET appt_id = ? WHERE id = ? AND appt_id IS NULL   [appt id, visit id]
 *       UPDATE appts SET appt_attribution = ? WHERE appt_id = ?               [JSON text, appt id]
 *       RELEASE SAVEPOINT appt_attribution
 *     The INSERT itself is untouched (other suites read its binds by position).
 *   - a claim that changes no row (another booking took the visit first)
 *     stores nothing on the appointment, and the appointment is made.
 *   - a statement of the step that throws is undone to the savepoint and the
 *     appointment is made WITHOUT an attribution: one warning alert, keyed by
 *     the day. When the savepoint is gone too, the first error is thrown.
 *   - the view hook's `created` payload gains `attribution` — only when the
 *     visit was claimed.
 *   - a caller without one (every caller but the public booking, a reschedule
 *     successor and a rebook included) sends none of these statements. The
 *     staff route pins the parameter to null AFTER spreading its body.
 *
 * Driven through the real createAppt over a SQL-matching stub (the harness of
 * tests/leadsL2a.appt.test.js). The engine's part — the row lock between two
 * bookings, the savepoint, the JSON round trip: tests/leadsL3c.mysql.test.js.
 *
 * Run:  npx jest tests/leadsL3c.appt.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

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
const domainEvents = require('../lib/domainEvents');
const { alert } = require('../lib/alerting');
const calendarTypeService = require('../services/calendarTypeService');
const pageVisits = require('../services/pageVisitService');
const BQ = require('../lib/bookingQuestions');

beforeAll(() => calendarTypeService._primeCache(require('./fixtures/calendar_item_types.seed.json')));
afterAll(() => calendarTypeService.invalidate());

const CLAIM = 'UPDATE page_visits SET appt_id = ? WHERE id = ? AND appt_id IS NULL';
const STORE = 'UPDATE appts SET appt_attribution = ? WHERE appt_id = ?';
const SAVE = 'SAVEPOINT appt_attribution';
const RELEASE = 'RELEASE SAVEPOINT appt_attribution';
const UNDO = 'ROLLBACK TO SAVEPOINT appt_attribution';

/**
 * A pool whose transaction connection is told apart from the pool: every
 * statement is logged as [where, sql, params]. `visits` — page_visits rows by
 * id ({ appt_id }). `fail` — { [statement]: Error } thrown when it is sent.
 */
function makeDb({ visits = { 31: { appt_id: null } }, fail = {} } = {}) {
  const sent = [];
  const unmatched = [];
  const rows = new Map();
  const visitRows = new Map(Object.entries(visits).map(([id, v]) => [Number(id), { ...v }]));
  let nextInsertId = 900;
  let saved = null;
  const handler = (where) => async (sql, params = []) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    sent.push([where, flat, params]);
    if (fail[flat]) throw fail[flat];
    if (/^INSERT INTO appts/i.test(flat)) {
      const id = ++nextInsertId;
      rows.set(id, { appt_id: id, appt_client_id: params[0], appt_case_id: params[1], appt_type: params[2], appt_length: params[3],
        appt_platform: params[4], appt_date: params[5], appt_status: 'Scheduled', appt_with: params[7], appt_note: params[8],
        appt_source: params[9], appt_gcal: '', appt_gcal_user: null, appt_view_id: params[12], rescheduled_from_appt_id: params[13] });
      return [{ insertId: id, affectedRows: 1 }];
    }
    if (flat === 'UPDATE appts SET appt_intake = ? WHERE appt_id = ?') { const r = rows.get(Number(params[1])); if (r) r.appt_intake = params[0]; return [{ affectedRows: r ? 1 : 0 }]; }
    if (flat === SAVE) { saved = JSON.stringify([...visitRows]); return [{}]; }
    if (flat === RELEASE) { saved = null; return [{}]; }
    if (flat === UNDO) { visitRows.clear(); for (const [k, v] of JSON.parse(saved)) visitRows.set(k, v); return [{}]; }
    if (flat === CLAIM) {
      const v = visitRows.get(Number(params[1]));
      if (!v || v.appt_id !== null) return [{ affectedRows: 0 }];
      v.appt_id = params[0];
      return [{ affectedRows: 1 }];
    }
    if (flat === STORE) { const r = rows.get(Number(params[1])); if (r) r.appt_attribution = params[0]; return [{ affectedRows: r ? 1 : 0 }]; }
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
  return { sent, unmatched, rows, visitRows, query: handler('pool'), getConnection: async () => conn, withTransaction: async (fn) => fn(conn) };
}

const flush = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };
const hookPayloads = () => hookService.executeHook.mock.calls.map(([, , payload]) => payload);
/** Every statement that names either column of this slice, or its savepoint. */
const L3C = /appt_attribution|page_visits/;
const l3c = (db) => db.sent.filter(([, sql]) => L3C.test(sql));

const BASE = { contact_id: 77, appt_length: 30, appt_type: 'Consultation', appt_platform: 'Zoom', appt_date: '2026-09-10 14:00', source: 'client', appt_view_id: 7 };
const ATTR = Object.freeze({
  v: 1, visit_id: 31, visited_at: '2026-09-09T18:22:05Z', host: 'book.example.test', src: 'ditchurdebt',
  utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring sale', ref_host: 'blog.example.test', ad: 'google',
});
const boom = (message, code) => Object.assign(new Error(message), { code });

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('createAppt with the visit a booking was made on', () => {
  test('the claim is the service\'s own statement', () => {
    expect(pageVisits.CLAIM_VISIT_SQL).toBe(CLAIM);
  });

  test('four statements on the transaction, in order, after the INSERT and before the log entry; the visit is claimed and the copy stored', async () => {
    const db = makeDb();
    let sentWhenLogged = null;
    require('../services/logService').createLogEntry.mockImplementationOnce(async () => { sentWhenLogged = db.sent.map(([, sql]) => sql); return { log_id: 1 }; });
    const r = await apptService.createAppt(db, { ...BASE, attribution: ATTR });
    await flush();
    expect(l3c(db)).toEqual([
      ['tx', SAVE, []],
      ['tx', CLAIM, [r.appt_id, 31]],
      ['tx', STORE, [JSON.stringify(ATTR), r.appt_id]],
      ['tx', RELEASE, []],
    ]);
    const tx = db.sent.filter(([where]) => where === 'tx').map(([, sql]) => sql);
    expect(tx[0]).toMatch(/^INSERT INTO appts \(/);
    expect(tx.slice(1, 5)).toEqual([SAVE, CLAIM, STORE, RELEASE]);
    // the log entry (the next step of the transaction) was written after all four
    expect(sentWhenLogged.filter((sql) => L3C.test(sql))).toEqual([SAVE, CLAIM, STORE, RELEASE]);
    expect(db.visitRows.get(31)).toEqual({ appt_id: r.appt_id });
    expect(JSON.parse(db.rows.get(r.appt_id).appt_attribution)).toEqual(ATTR);
    expect(alert).not.toHaveBeenCalled();
    expect(db.unmatched).toEqual([]);
  });

  test('with an intake snapshot too: the snapshot first, then the visit — each in a statement of its own', async () => {
    const snap = BQ.snapshot({ id: 7, slug: 'bk-consult' }, [{ id: 'q_a', label: 'Why?', type: 'short_text', required: false }], { q_a: 'because' }, {});
    const db = makeDb();
    const r = await apptService.createAppt(db, { ...BASE, intake: snap, attribution: ATTR });
    await flush();
    const tx = db.sent.filter(([where]) => where === 'tx').map(([, sql]) => sql);
    expect(tx.slice(1, 6)).toEqual(['UPDATE appts SET appt_intake = ? WHERE appt_id = ?', SAVE, CLAIM, STORE, RELEASE]);
    expect(JSON.parse(db.rows.get(r.appt_id).appt_intake)).toEqual(snap);
  });

  test('the INSERT is the same statement with the same binds, with or without a visit', async () => {
    const withVisit = makeDb();
    const without = makeDb();
    await apptService.createAppt(withVisit, { ...BASE, attribution: ATTR });
    await apptService.createAppt(without, { ...BASE });
    const ins = (db) => db.sent.find(([, sql]) => /^INSERT INTO appts/.test(sql));
    const binds = (db) => ins(db)[2].map((v, i) => (i === 11 ? '<manage token>' : v));
    expect(ins(withVisit)[1]).toBe(ins(without)[1]);
    expect(binds(withVisit)).toEqual(binds(without));
    expect(ins(withVisit)[1]).not.toMatch(/appt_attribution/);
  });

  test('appt_source is what the caller gave, untouched by the visit\'s own src', async () => {
    const db = makeDb();
    const r = await apptService.createAppt(db, { ...BASE, appt_source: 'bk-consult:other-tag', attribution: ATTR });
    await flush();
    expect(db.rows.get(r.appt_id).appt_source).toBe('bk-consult:other-tag');
    expect(hookPayloads()[0].source).toBe('bk-consult:other-tag');
  });

  test('the view hook\'s created payload carries the same object as `attribution`', async () => {
    const db = makeDb();
    const r = await apptService.createAppt(db, { ...BASE, attribution: ATTR });
    await flush();
    expect(hookPayloads()).toEqual([{
      event: 'created', appt_id: r.appt_id, contact_id: 77, provider: 1, start: '2026-09-10 14:00',
      view_slug: 'bk-consult', source: null, attribution: ATTR,
    }]);
  });

  test('appt.created publishes the re-read row, the stored column with it', async () => {
    const db = makeDb();
    const r = await apptService.createAppt(db, { ...BASE, attribution: ATTR });
    await flush();
    const emitted = domainEvents.emit.mock.calls.find((c) => c[1] === 'appt.created');
    expect(JSON.parse(emitted[2].data.appt_attribution)).toEqual(ATTR);
    expect(JSON.parse(r.appt.appt_attribution)).toEqual(ATTR);
  });

  test('a visit another booking took first: the claim changes no row, nothing is stored on the appointment, and the appointment is made', async () => {
    const db = makeDb({ visits: { 31: { appt_id: 555 } } });
    const r = await apptService.createAppt(db, { ...BASE, attribution: ATTR });
    await flush();
    expect(l3c(db).map(([, sql]) => sql)).toEqual([SAVE, CLAIM, RELEASE]);
    expect(db.visitRows.get(31)).toEqual({ appt_id: 555 });
    expect(db.rows.get(r.appt_id).appt_attribution).toBeUndefined();
    expect(Object.keys(hookPayloads()[0])).not.toContain('attribution');
    expect(alert).not.toHaveBeenCalled();
    expect(r.appt_id).toBeGreaterThan(900);
  });

  test('a visit id that names no row: the same', async () => {
    const db = makeDb({ visits: {} });
    const r = await apptService.createAppt(db, { ...BASE, attribution: ATTR });
    await flush();
    expect(l3c(db).map(([, sql]) => sql)).toEqual([SAVE, CLAIM, RELEASE]);
    expect(db.rows.get(r.appt_id).appt_attribution).toBeUndefined();
    expect(Object.keys(hookPayloads()[0])).not.toContain('attribution');
  });

  test('no attribution — and anything that is not one — sends none of the statements and fires the payload it always did', async () => {
    const not = [undefined, null, 'text', 5, true, [ATTR], [], {}, { visit_id: '31' }, { visit_id: 0 }, { visit_id: -3 }, { visit_id: 1.5 },
      { visit_id: [31] }, { visit_id: null }, { visit_id: Number.MAX_SAFE_INTEGER + 2 }, { ...ATTR, visit_id: undefined }];
    for (const attribution of not) {
      hookService.executeHook.mockClear();
      const db = makeDb();
      const r = await apptService.createAppt(db, attribution === undefined ? { ...BASE } : { ...BASE, attribution });
      await flush();
      expect([JSON.stringify(attribution), l3c(db)]).toEqual([JSON.stringify(attribution), []]);
      expect(db.sent.filter(([, sql]) => /SAVEPOINT/.test(sql))).toEqual([]);
      expect(db.visitRows.get(31)).toEqual({ appt_id: null });
      expect(hookPayloads()).toEqual([{ event: 'created', appt_id: r.appt_id, contact_id: 77, provider: 1, start: '2026-09-10 14:00', view_slug: 'bk-consult', source: null }]);
    }
    expect(alert).not.toHaveBeenCalled();
  });
});

describe('a step that fails never fails the appointment', () => {
  test('the copy cannot be stored (the column is absent): undone to the savepoint — the claim with it — and the appointment is made without one', async () => {
    const db = makeDb({ fail: { [STORE]: boom("Unknown column 'appt_attribution' in 'field list'", 'ER_BAD_FIELD_ERROR') } });
    const r = await apptService.createAppt(db, { ...BASE, attribution: ATTR });
    await flush();
    expect(l3c(db).map(([, sql]) => sql)).toEqual([SAVE, CLAIM, STORE, UNDO]);
    expect(db.visitRows.get(31)).toEqual({ appt_id: null });           // the claim went back with the savepoint
    expect(db.rows.has(r.appt_id)).toBe(true);
    expect(db.rows.get(r.appt_id).appt_attribution).toBeUndefined();
    expect(Object.keys(hookPayloads()[0])).not.toContain('attribution');
    // the transaction went on: the log entry was written after it
    expect(require('../services/logService').createLogEntry).toHaveBeenCalledTimes(1);
  });

  test('the claim itself throws (the table is absent): the same', async () => {
    const db = makeDb({ fail: { [CLAIM]: boom("Table 'x.page_visits' doesn't exist", 'ER_NO_SUCH_TABLE') } });
    const r = await apptService.createAppt(db, { ...BASE, attribution: ATTR });
    await flush();
    expect(l3c(db).map(([, sql]) => sql)).toEqual([SAVE, CLAIM, UNDO]);
    expect(db.rows.has(r.appt_id)).toBe(true);
    expect(Object.keys(hookPayloads()[0])).not.toContain('attribution');
  });

  test('the release throws AFTER the copy was stored: undone the same, and the hook is not told of an attribution that went back', async () => {
    const db = makeDb({ fail: { [RELEASE]: boom('savepoint trouble', 'ER_X') } });
    const r = await apptService.createAppt(db, { ...BASE, attribution: ATTR });
    await flush();
    expect(l3c(db).map(([, sql]) => sql)).toEqual([SAVE, CLAIM, STORE, RELEASE, UNDO]);
    expect(db.rows.has(r.appt_id)).toBe(true);
    expect(Object.keys(hookPayloads()[0])).not.toContain('attribution');
    expect(alert).toHaveBeenCalledTimes(1);
  });

  test('ONE warning alert, keyed by the day, that names the appointment, the error and the script — and nothing of the visit', async () => {
    const db = makeDb({ fail: { [STORE]: boom("Unknown column 'appt_attribution' in 'field list'", 'ER_BAD_FIELD_ERROR') } });
    const r = await apptService.createAppt(db, { ...BASE, attribution: ATTR });
    await flush();
    expect(alert).toHaveBeenCalledTimes(1);
    const [, a] = alert.mock.calls[0];
    const day = new Date().toISOString().slice(0, 10);
    expect(a).toMatchObject({ source: 'app', kind: 'booking_attribution_failed', severity: 'warning', group_key: 'booking_attribution_failed' });
    expect([day, new Date(Date.now() - 60000).toISOString().slice(0, 10)].map((d) => `booking_attribution_failed:${d}`)).toContain(a.dedup_key);
    expect(a.message).toContain(`Appointment ${r.appt_id} was booked`);
    expect(a.message).toContain('ER_BAD_FIELD_ERROR');
    expect(a.message).toContain('node scripts/leadsL3cMigrate.js');
    for (const v of ['ditchurdebt', 'book.example.test', 'blog.example.test', 'spring sale']) expect(a.message).not.toContain(v);
  });

  test('an alert that rejects is swallowed', async () => {
    alert.mockImplementationOnce(() => Promise.reject(new Error('alerts down')));
    const db = makeDb({ fail: { [STORE]: boom('nope', 'ER_X') } });
    const r = await apptService.createAppt(db, { ...BASE, attribution: ATTR });
    await flush();
    expect(r.appt_id).toBeGreaterThan(900);
  });

  test('the savepoint is gone too (the engine rolled the whole transaction back): the FIRST error is thrown, as any failed statement of the transaction is', async () => {
    const first = boom('Deadlock found when trying to get lock; try restarting transaction', 'ER_LOCK_DEADLOCK');
    const db = makeDb({ fail: { [CLAIM]: first, [UNDO]: boom('SAVEPOINT appt_attribution does not exist', 'ER_SP_DOES_NOT_EXIST') } });
    await expect(apptService.createAppt(db, { ...BASE, attribution: ATTR })).rejects.toBe(first);
    await flush();
    expect(l3c(db).map(([, sql]) => sql)).toEqual([SAVE, CLAIM, UNDO]);
    expect(hookService.executeHook).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  test('the savepoint cannot be set: that is an ordinary failed statement — no appointment', async () => {
    const db = makeDb({ fail: { [SAVE]: boom('connection lost', 'PROTOCOL_CONNECTION_LOST') } });
    await expect(apptService.createAppt(db, { ...BASE, attribution: ATTR })).rejects.toThrow('connection lost');
    expect(l3c(db).map(([, sql]) => sql)).toEqual([SAVE]);
    expect(hookService.executeHook).not.toHaveBeenCalled();
  });
});

describe('who may pass an attribution', () => {
  const ROOT = path.join(__dirname, '..');
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const walk = (dir) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = path.join(dir, e.name);
    return e.isDirectory() ? walk(rel) : (rel.endsWith('.js') ? [rel] : []);
  });
  /** The argument object of every createAppt( call in a source: from the call to the `})` that closes it at the call's own indent. */
  function calls(src) {
    const out = [];
    const lines = src.split('\n');
    lines.forEach((line, i) => {
      const m = line.match(/^(\s*).*\bcreateAppt\((?:req\.)?db, \{\s*$/);
      if (!m || /function createAppt\(/.test(line)) return;
      const close = lines.findIndex((l, j) => j > i && new RegExp('^' + m[1] + '\\}\\)').test(l));
      out.push(lines.slice(i, close + 1).join('\n'));
    });
    return out;
  }

  test('every caller of createAppt is known, and only the public booking hands it a visit', () => {
    const callers = ['routes', 'services', 'lib'].flatMap(walk).filter((f) => /\bcreateAppt\(/.test(read(f))).sort();
    expect(callers).toEqual([
      'lib/internal_functions/appointments.js', 'routes/api.appts.js', 'routes/booking.js', 'routes/manage.js',
      'services/apptService.js', 'services/calendarWriteService.js', 'services/courtExecutor.js',
    ]);
    const naming = {};
    for (const f of callers) {
      const found = calls(read(f));
      expect([f, found.length >= 1]).toEqual([f, true]);
      naming[f] = found.map((c) => (c.match(/^\s*attribution\b.*$/m) || [''])[0].trim().replace(/\s+/g, ' ').replace(/\s*\/\/.*$/, ''));
    }
    expect(naming).toEqual({
      'lib/internal_functions/appointments.js': [''],
      'routes/api.appts.js': ['attribution: null'],
      'routes/booking.js': ['attribution,'],
      'routes/manage.js': [''],                    // a rebook: the canceled appointment keeps the visit
      'services/apptService.js': [''],             // rescheduleAppt's successor: the first appointment keeps it
      'services/calendarWriteService.js': [''],
      'services/courtExecutor.js': [''],
    });
  });

  test('the staff route spreads its body, so it pins the parameter AFTER the spread', () => {
    const [call] = calls(read('routes/api.appts.js'));
    expect(call.indexOf('...req.body')).toBeGreaterThan(-1);
    expect(call.indexOf('attribution:  null')).toBeGreaterThan(call.indexOf('...req.body'));
  });

  test('a body that carries one reaches createAppt as null (the route, with createAppt watched)', async () => {
    let seen;
    jest.resetModules();
    jest.doMock('../lib/auth.jwtOrApiKey', () => (req, res, next) => { req.auth = { userId: 6 }; next(); });
    jest.doMock('../services/apptService', () => ({ createAppt: jest.fn(async (db, args) => { seen = args; return { appt_id: 77 }; }) }));
    jest.doMock('../services/brandService', () => ({ stampable: jest.fn(async () => null) }));
    jest.doMock('../lib/requestIdempotency', () => ({
      idempotentRequest: async (req, name, fn) => ({ value: await fn(), replayed: false }),
      sendIdempotencyError: () => false,
    }));
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = {}; next(); });
    app.use(require('../routes/api.appts'));
    const server = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
    try {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api/appts`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contact_id: 77, appt_type: 'Consultation', attribution: { ...ATTR }, intake: { v: 1, consent: { mode: 'required', text: 'x', ticked: true } }, source: 'client' }),
        signal: AbortSignal.timeout(8000),
      });
      expect(r.status).toBe(200);
      expect(seen).toMatchObject({ contact_id: 77, appt_type: 'Consultation', attribution: null, source: 'staff', actingUserId: 6 });
      expect(seen.intake).toBeNull();   // a staff body never writes the booking page's intake snapshot
    } finally {
      await new Promise((res) => server.close(res));
      jest.dontMock('../lib/auth.jwtOrApiKey'); jest.dontMock('../services/apptService'); jest.dontMock('../services/brandService'); jest.dontMock('../lib/requestIdempotency');
      jest.resetModules();
    }
  });
});
