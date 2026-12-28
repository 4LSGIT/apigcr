/**
 * Leads L1b — a booking view may ask for a case (booking_views.create_case_type).
 *
 * routes/booking.js bookUnderLock / bookingCase, with the engine stubbed: the
 * lock, the availability engine, createAppt and services/intakeService are
 * mocks, so what is pinned here is the ORDER and the WIRING —
 *   - a view without the setting books exactly as before: case_id '', the
 *     intake service and the case-type setting never asked;
 *   - a view with it resolves the case AFTER the in-lock slot check and BEFORE
 *     createAppt, and hands createAppt that case_id (createAppt freezes it
 *     into the reminder sequence's trigger_data — services/apptService.js
 *     enrollApptReminderSequences, unchanged);
 *   - which case: the contact's open lead OF THE VIEW'S TYPE (findIntakeCase
 *     with { caseType }, leads L1c), else a NEW case of the view's type —
 *     intakeCase is told `duplicate`, so its own same-type find never runs;
 *   - the brand (leads L1c): a case the booking creates takes the view's
 *     brand through intakeCase's options; a joined lead is not touched; a
 *     brand that cannot be stamped gives an unbranded case and a warning,
 *     never a refused booking;
 *   - a case that cannot be had refuses the booking: no createAppt, the
 *     route's ordinary 500, one error alert naming the view and the contact id;
 *   - a slot that is gone, and every dropped request (rate limit, honeypot,
 *     too fast), creates nothing.
 * The SQL of the reuse rule, the NOT-NULL columns of `cases` and the link row
 * are proven on the engine: tests/leadsL1b.mysql.test.js.
 *
 * Run:  npx jest tests/leadsL1b.booking.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'leads-l1b-test-secret';

const express = require('express');
const { DateTime } = require('luxon');

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn(async () => ({})) }));
jest.mock('../services/apptService', () => ({
  createAppt: jest.fn(async () => ({ appt_id: 9001 })),
  insertApptLog: jest.fn(async () => ({})),
}));
jest.mock('../services/intakeService', () => ({
  findIntakeCase: jest.fn(async () => null),
  intakeCase: jest.fn(async () => ({ outcome: 'created', case_id: 'NEWCASE1', case_relate_id: 5 })),
}));
jest.mock('../services/contactService', () => ({
  ...jest.requireActual('../services/contactService'),
  createContact: jest.fn(async () => ({ contact_id: 501 })),
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const { getSlots } = require('../services/availabilityService');
const apptService = require('../services/apptService');
const intakeService = require('../services/intakeService');
const contactService = require('../services/contactService');
const { alert } = require('../lib/alerting');
const FIRM_TZ = require('../lib/firmTime').firmTz();
const booking = require('../routes/booking');
const { bookUnderLock, bookingCase, wantsCase, signTs } = booking._test;

const TYPES = JSON.stringify({ Bankruptcy: ['Chapter 7'], 'Civil Litigation': [], Other: [] });
const SETTING_SQL = 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1';
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const VIEW = { id: 7, slug: 'bk-consult', active: 1, source_tag: null, provider_mode: 'fixed_one',
  provider_ids: '[1]', appt_type: 'Free Consult', type_key: 'iss', appt_length: 15,
  platform: 'telephone', granularity_min: 15, horizon_days: 30, min_notice_min: 0, buffer_min: 0,
  page_windows: null, collect_note: 0, confirm_template: null, confirm_sms: 0, confirm_email: 0,
  thankyou_html: '<p>Booked.</p>', redirect_url: null, brand_id: null, create_case_type: 'Bankruptcy' };

/** A pool: the lock's connection, the case-type setting, and a log of every statement in order. */
function makeDb({ types = TYPES, views = {}, brands = {} } = {}) {
  const log = [];
  const unmatched = [];
  const conn = {
    query: async (sql) => {
      const f = flat(sql);
      if (/GET_LOCK/.test(f)) { log.push('GET_LOCK'); return [[{ lockAcquired: 1 }]]; }
      if (/RELEASE_LOCK/.test(f)) { log.push('RELEASE_LOCK'); return [[{ released: 1 }]]; }
      unmatched.push(f); return [[]];
    },
    release: () => { log.push('conn.release'); },
    destroy: () => { log.push('conn.destroy'); },
  };
  return {
    log, unmatched,
    query: async (sql, params = []) => {
      const f = flat(sql);
      if (f === SETTING_SQL) { log.push(`setting:${params[0]}`); return [types == null ? [] : [{ value: types }]]; }
      if (/^SELECT \* FROM booking_views WHERE slug = \? AND active = 1/i.test(f)) {
        log.push('view'); const v = views[params[0]]; return [v ? [{ ...v }] : []];
      }
      if (/^SELECT contact_id FROM contacts WHERE contact_token = \?/i.test(f)) { log.push('contact'); return [[{ contact_id: 77 }]]; }
      // brandService.stampable (leads L1c): the view's brand, judged before the case is made
      if (f === 'SELECT id, active FROM brands WHERE id = ? LIMIT 1') {
        log.push(`brand:${params[0]}`);
        const b = brands[params[0]];
        if (b instanceof Error) throw b;
        return [b ? [{ id: Number(params[0]), active: b.active }] : []];
      }
      unmatched.push(f); return [[]];
    },
    getConnection: async () => conn,
  };
}

const START = '2030-01-02 10:00';
const book = (db, view = VIEW, contactId = 77) => bookUnderLock(db, view, 1, '2030-01-02', START, contactId, '', null);
const lastCreate = () => apptService.createAppt.mock.calls[apptService.createAppt.mock.calls.length - 1][1];

beforeEach(() => {
  jest.clearAllMocks();
  getSlots.mockImplementation(async (_db, { providerIds }) => Object.fromEntries(providerIds.map((p) => [p, [START]])));
  intakeService.findIntakeCase.mockImplementation(async () => null);
  intakeService.intakeCase.mockImplementation(async () => ({ outcome: 'created', case_id: 'NEWCASE1', case_relate_id: 5 }));
  apptService.createAppt.mockImplementation(async () => ({ appt_id: 9001 }));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { console.error.mockRestore(); });

describe('wantsCase — only a non-blank string asks for a case', () => {
  test('a type name asks; NULL, blank, an absent column and every non-string do not', () => {
    expect(wantsCase({ create_case_type: 'Bankruptcy' })).toBe(true);
    for (const v of [null, undefined, '', '   ', 0, 1, true, ['Bankruptcy'], { a: 1 }]) {
      expect([v, wantsCase({ create_case_type: v })]).toEqual([v, false]);
    }
    expect(wantsCase({})).toBe(false);
  });
});

describe('bookUnderLock — a view WITHOUT create_case_type books exactly as before', () => {
  test('case_id is \'\', the intake service and the case-type setting are never asked', async () => {
    for (const none of [null, undefined, '', '  ']) {
      jest.clearAllMocks();
      const db = makeDb();
      await expect(book(db, { ...VIEW, create_case_type: none })).resolves.toEqual({ apptId: 9001 });
      expect(lastCreate().case_id).toBe('');
      expect(intakeService.findIntakeCase).not.toHaveBeenCalled();
      expect(intakeService.intakeCase).not.toHaveBeenCalled();
      expect(db.log).toEqual(['GET_LOCK', 'RELEASE_LOCK', 'conn.release']);
      expect(alert).not.toHaveBeenCalled();
    }
  });
});

describe('bookUnderLock — a view WITH create_case_type', () => {
  test('no open lead: a NEW case of the view\'s type, made after the slot check and before createAppt, and handed to it', async () => {
    const db = makeDb();
    const order = [];
    getSlots.mockImplementation(async () => { order.push('slots'); return { 1: [START] }; });
    intakeService.findIntakeCase.mockImplementation(async () => { order.push('findLead'); return null; });
    intakeService.intakeCase.mockImplementation(async () => { order.push('intakeCase'); return { outcome: 'created', case_id: 'NEWCASE1', case_relate_id: 5 }; });
    apptService.createAppt.mockImplementation(async () => { order.push('createAppt'); return { appt_id: 9001 }; });

    await expect(book(db)).resolves.toEqual({ apptId: 9001 });
    expect(order).toEqual(['slots', 'findLead', 'intakeCase', 'createAppt']);
    // the lead lookup is narrowed to the view's type (leads L1c)
    expect(intakeService.findIntakeCase.mock.calls).toEqual([[db, 77, { caseType: 'Bankruptcy' }]]);
    // duplicate: intakeCase's own same-type find must not run (see bookingCase); a view with no brand stamps none
    expect(intakeService.intakeCase.mock.calls).toEqual([[db, { contact_id: 77, case_type: 'Bankruptcy', duplicate: 'duplicate' }, { brandId: null }]]);
    expect(lastCreate()).toMatchObject({ case_id: 'NEWCASE1', contact_id: 77, appt_view_id: 7, type_key: 'iss', source: 'client' });
    // the lock is held across the case and the appointment, then released
    expect(db.log).toEqual(['GET_LOCK', 'setting:fe-case_types', 'RELEASE_LOCK', 'conn.release']);
    expect(alert).not.toHaveBeenCalled();
    expect(db.unmatched).toEqual([]);
  });

  test('an open lead is reused: no case is made, createAppt gets the lead\'s id', async () => {
    const db = makeDb();
    intakeService.findIntakeCase.mockImplementation(async () => ({ case_id: 'LEAD0001', stage_key: 'no_show', internal_label: 'No Show' }));
    await expect(book(db)).resolves.toEqual({ apptId: 9001 });
    expect(intakeService.intakeCase).not.toHaveBeenCalled();
    expect(lastCreate().case_id).toBe('LEAD0001');
    expect(alert).not.toHaveBeenCalled();
  });

  test('the type is written in the firm\'s own spelling, whatever the row\'s', async () => {
    const db = makeDb();
    await book(db, { ...VIEW, create_case_type: '  civil litigation ' });
    expect(intakeService.intakeCase.mock.calls[0][1]).toEqual({ contact_id: 77, case_type: 'Civil Litigation', duplicate: 'duplicate' });
    // and the lead lookup is asked for that same spelling, not the row's
    expect(intakeService.findIntakeCase.mock.calls[0][2]).toEqual({ caseType: 'Civil Litigation' });
  });

  // ── leads L1c: the brand of a case the booking CREATES ──────────────────────
  test('a view with an active brand: the case is stamped with it through intakeCase\'s OPTIONS — the body carries no brand', async () => {
    const db = makeDb({ brands: { 3: { active: 1 } } });
    await expect(book(db, { ...VIEW, brand_id: 3 })).resolves.toEqual({ apptId: 9001 });
    expect(intakeService.intakeCase.mock.calls).toEqual([[db, { contact_id: 77, case_type: 'Bankruptcy', duplicate: 'duplicate' }, { brandId: 3 }]]);
    expect(Object.keys(intakeService.intakeCase.mock.calls[0][1]).sort()).toEqual(['case_type', 'contact_id', 'duplicate']);
    expect(lastCreate()).toMatchObject({ case_id: 'NEWCASE1', brand_id: 3 });   // the APPOINTMENT's brand is the view's, as before
    expect(db.log).toEqual(['GET_LOCK', 'setting:fe-case_types', 'brand:3', 'RELEASE_LOCK', 'conn.release']);
    expect(alert).not.toHaveBeenCalled();
    expect(db.unmatched).toEqual([]);
  });

  test('a lead that is JOINED keeps its own brand: the view\'s brand is not even read, and nothing is written to the case', async () => {
    const db = makeDb({ brands: { 3: { active: 1 } } });
    intakeService.findIntakeCase.mockImplementation(async () => ({ case_id: 'LEAD0001', stage_key: 'lead' }));
    await expect(book(db, { ...VIEW, brand_id: 3 })).resolves.toEqual({ apptId: 9001 });
    expect(intakeService.intakeCase).not.toHaveBeenCalled();
    expect(db.log).toEqual(['GET_LOCK', 'setting:fe-case_types', 'RELEASE_LOCK', 'conn.release']);
    expect(lastCreate()).toMatchObject({ case_id: 'LEAD0001', brand_id: 3 });
    expect(db.unmatched).toEqual([]);
  });

  test('a brand that cannot be stamped — retired, unknown, a malformed id: the booking goes through, the case is UNBRANDED, one warning names the view and the brand id', async () => {
    const cases = [
      ['retired', 3, { 3: { active: 0 } }, 'That brand is retired — pick an active brand or the firm.'],
      ['unknown', 4, {}, 'Brand 4 does not exist.'],
      ['malformed', 'vmc', {}, 'brand_id must be a brand id or null.'],
      ['zero', 0, {}, 'brand_id must be a brand id or null.'],
    ];
    for (const [name, brandId, brands, why] of cases) {
      jest.clearAllMocks();
      const db = makeDb({ brands });
      await expect(book(db, { ...VIEW, brand_id: brandId })).resolves.toEqual({ apptId: 9001 });
      expect([name, intakeService.intakeCase.mock.calls]).toEqual([name, [[db, { contact_id: 77, case_type: 'Bankruptcy', duplicate: 'duplicate' }, { brandId: null }]]]);
      expect([name, lastCreate().case_id]).toEqual([name, 'NEWCASE1']);
      expect([name, alert.mock.calls.length]).toEqual([name, 1]);
      expect(alert.mock.calls[0][1]).toEqual({
        source: 'app', kind: 'booking_case_brand', severity: 'warning', group_key: 'booking_case:bk-consult',
        title: 'Booking: the case was created without the view\'s brand (view bk-consult)',
        message: `view=bk-consult contact=77 brand_id=${JSON.stringify(brandId)}: ${why}`,
        context: { view_id: 7, slug: 'bk-consult', contact_id: 77, brand_id: brandId },
      });
    }
  });

  test('the brand cannot be READ (not a verdict on the brand): the L1b refusal — no case, no appointment, an error alert', async () => {
    const db = makeDb({ brands: { 3: new Error('read ECONNRESET') } });
    let thrown = null;
    try { await book(db, { ...VIEW, brand_id: 3 }); } catch (e) { thrown = e; }
    expect(thrown && thrown.message).toBe('read ECONNRESET');
    expect(intakeService.intakeCase).not.toHaveBeenCalled();
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(alert.mock.calls.map((c) => [c[1].kind, c[1].severity])).toEqual([['booking_case_failed', 'error']]);
  });

  test('the case insert refuses the brand after all (retired between the two reads): still the refusal — never a second, unbranded try', async () => {
    const db = makeDb({ brands: { 3: { active: 1 } } });
    intakeService.intakeCase.mockImplementation(async () => { const e = new Error('That brand is retired — pick an active brand or the firm.'); e.status = 400; throw e; });
    let thrown = null;
    try { await book(db, { ...VIEW, brand_id: 3 }); } catch (e) { thrown = e; }
    expect(thrown && thrown.status).toBe(400);
    expect(intakeService.intakeCase).toHaveBeenCalledTimes(1);
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(alert.mock.calls.map((c) => [c[1].kind, c[1].severity])).toEqual([['booking_case_failed', 'error']]);
  });

  test('the slot is gone: null, and nothing was asked or made', async () => {
    const db = makeDb();
    getSlots.mockImplementation(async () => ({ 1: [] }));
    await expect(book(db)).resolves.toBeNull();
    expect(intakeService.findIntakeCase).not.toHaveBeenCalled();
    expect(intakeService.intakeCase).not.toHaveBeenCalled();
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(db.log).toEqual(['GET_LOCK', 'RELEASE_LOCK', 'conn.release']);
  });
});

describe('bookUnderLock — the case cannot be had: the booking is refused', () => {
  const refused = async (db, view = VIEW) => {
    let thrown = null;
    try { await book(db, view); } catch (e) { thrown = e; }
    return thrown;
  };
  const oneAlert = () => { expect(alert).toHaveBeenCalledTimes(1); return alert.mock.calls[0][1]; };

  test('a type the firm no longer has: no lead lookup, no case, no appointment; one error alert; the lock released', async () => {
    const db = makeDb();
    const e = await refused(db, { ...VIEW, create_case_type: 'Mediation' });
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('BOOKING_CASE_TYPE_UNKNOWN');
    expect(intakeService.findIntakeCase).not.toHaveBeenCalled();
    expect(intakeService.intakeCase).not.toHaveBeenCalled();
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(db.log).toEqual(['GET_LOCK', 'setting:fe-case_types', 'RELEASE_LOCK', 'conn.release']);
    const a = oneAlert();
    expect(a).toMatchObject({ source: 'app', kind: 'booking_case_failed', severity: 'error', group_key: 'booking_case:bk-consult',
      title: 'Booking refused: its case could not be created (view bk-consult)',
      context: { view_id: 7, slug: 'bk-consult', contact_id: 77 } });
    expect(a.message).toBe('view=bk-consult contact=77 case_type="Mediation": the view\'s case type "Mediation" is not one of the firm\'s case types');
  });

  test('no case types at all (the setting absent, blank, not an object, not JSON) is the same refusal', async () => {
    for (const types of [null, '', '   ', '[]', '["Bankruptcy"]', '"Bankruptcy"', 'not json', '{}']) {
      jest.clearAllMocks();
      const e = await refused(makeDb({ types }));
      expect([types, e && e.code]).toEqual([types, 'BOOKING_CASE_TYPE_UNKNOWN']);
      expect(apptService.createAppt).not.toHaveBeenCalled();
      expect(intakeService.intakeCase).not.toHaveBeenCalled();
    }
  });

  test('the setting cannot be read: refused, never a case-less booking', async () => {
    const db = makeDb();
    const real = db.query;
    db.query = async (sql, p) => { if (flat(sql) === SETTING_SQL) throw new Error('read ECONNRESET'); return real(sql, p); };
    const e = await refused(db);
    expect(e.message).toBe('read ECONNRESET');
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(oneAlert()).toMatchObject({ kind: 'booking_case_failed', severity: 'error' });
  });

  test('the lead lookup throws, intakeCase throws, or it answers anything but "created": refused, alerted, no appointment', async () => {
    const cases = [
      ['findIntakeCase throws', () => intakeService.findIntakeCase.mockImplementation(async () => { throw new Error('lookup down'); }), 'lookup down'],
      ['intakeCase throws', () => intakeService.intakeCase.mockImplementation(async () => { throw new Error('insert down'); }), 'insert down'],
      ['invalid', () => intakeService.intakeCase.mockImplementation(async () => ({ outcome: 'invalid', message: 'contact_id and case_type are required' })), 'the case was not created (invalid: contact_id and case_type are required)'],
      ['found (the same-type rule answered)', () => intakeService.intakeCase.mockImplementation(async () => ({ outcome: 'found', case_id: 'OLD00001' })), 'the case was not created (found)'],
      ['created with no id', () => intakeService.intakeCase.mockImplementation(async () => ({ outcome: 'created' })), 'the case was not created (created)'],
      ['no answer', () => intakeService.intakeCase.mockImplementation(async () => undefined), 'the case was not created (no answer)'],
    ];
    for (const [name, arrange, message] of cases) {
      jest.clearAllMocks();
      intakeService.findIntakeCase.mockImplementation(async () => null);
      arrange();
      const db = makeDb();
      const e = await refused(db);
      expect([name, e && e.message]).toEqual([name, message]);
      expect([name, apptService.createAppt.mock.calls.length]).toEqual([name, 0]);
      expect([name, oneAlert().kind, oneAlert().severity]).toEqual([name, 'booking_case_failed', 'error']);
      expect([name, db.log.slice(-2)]).toEqual([name, ['RELEASE_LOCK', 'conn.release']]);
    }
  });

  test('the alert names the view and the contact by id — no name, phone or address is in it', async () => {
    intakeService.intakeCase.mockImplementation(async () => { throw new Error('insert down'); });
    await refused(makeDb());
    const a = oneAlert();
    expect(a.title).toBe('Booking refused: its case could not be created (view bk-consult)');
    expect(a.message).toBe('view=bk-consult contact=77 case_type="Bankruptcy": insert down');
    expect(Object.keys(a).sort()).toEqual(['context', 'group_key', 'kind', 'message', 'severity', 'source', 'title']);
  });

  test('createAppt fails after a case was MADE: the error is the appointment\'s, and IT is told which case has none', async () => {
    apptService.createAppt.mockImplementation(async () => { throw new Error('appt insert down'); });
    const e = await refused(makeDb());
    expect(e.message).toBe('appt insert down');
    expect(oneAlert()).toMatchObject({ kind: 'booking_case_orphan', severity: 'error', group_key: 'booking_case:bk-consult',
      title: 'Booking failed after its case was created (view bk-consult)',
      message: 'view=bk-consult contact=77 case_type="Bankruptcy": case NEWCASE1 has no appointment: appt insert down' });
  });

  test('createAppt fails after a lead was REUSED, or on a view with no case: nothing was made, so no alert', async () => {
    apptService.createAppt.mockImplementation(async () => { throw new Error('appt insert down'); });
    intakeService.findIntakeCase.mockImplementation(async () => ({ case_id: 'LEAD0001', stage_key: 'lead' }));
    expect((await refused(makeDb())).message).toBe('appt insert down');
    expect((await refused(makeDb(), { ...VIEW, create_case_type: null })).message).toBe('appt insert down');
    expect(alert).not.toHaveBeenCalled();
  });
});

describe('bookingCase — the answer', () => {
  test('{ case_id, created } with the id as a string', async () => {
    intakeService.findIntakeCase.mockImplementation(async () => ({ case_id: 12345 }));
    expect(await bookingCase(makeDb(), VIEW, 77)).toEqual({ case_id: '12345', created: false });
    intakeService.findIntakeCase.mockImplementation(async () => null);
    expect(await bookingCase(makeDb(), VIEW, 77)).toEqual({ case_id: 'NEWCASE1', created: true });
  });
});

// ── POST /api/book/:slug ───────────────────────────────────────────────────
describe('POST /api/book/:slug on a view that asks for a case', () => {
  let server, base, db;
  const VIEWS = {
    'bk-consult': VIEW,
    mediate: { ...VIEW, id: 5, slug: 'mediate', type_key: 'consultation', create_case_type: null },
    anyone: { ...VIEW, id: 8, slug: 'anyone', provider_mode: 'any_auto', provider_ids: '[1,6]' },
  };
  const WHEN = DateTime.now().setZone(FIRM_TZ).plus({ days: 1 }).toFormat('yyyy-MM-dd') + ' 10:00';
  let ipN = 0;
  const freshIp = () => `10.7.${Math.floor(++ipN / 250)}.${ipN % 250}`;
  async function post(slug, extra = {}, { ip = freshIp(), age = 5000 } = {}) {
    const ts = Date.now() - age;
    const body = { start: WHEN, website: '', ts, sig: signTs(ts), c: 'tok_' + 'a'.repeat(20), ...extra };
    const r = await fetch(`${base}/api/book/${slug}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  }
  const madeNothing = () => {
    expect(intakeService.findIntakeCase).not.toHaveBeenCalled();
    expect(intakeService.intakeCase).not.toHaveBeenCalled();
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(contactService.createContact).not.toHaveBeenCalled();
    expect(db.log).toEqual(['view']);            // the view was read; no contact, no setting, no lock
    expect(db.unmatched).toEqual([]);
  };

  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(booking);
    server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
  });
  afterAll((done) => { server.closeAllConnections(); server.close(done); });
  beforeEach(() => {
    db = makeDb({ views: VIEWS });
    getSlots.mockImplementation(async (_db, { providerIds }) => Object.fromEntries(providerIds.map((p) => [p, [WHEN]])));
  });

  test('a real booking: 200, the case made once and handed to createAppt; the response says nothing of it', async () => {
    const r = await post('bk-consult');
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(['calendar', 'redirect_url', 'success', 'thankyou_html']);
    expect(JSON.stringify(r.body)).not.toMatch(/NEWCASE1|case/i);
    expect(intakeService.intakeCase).toHaveBeenCalledTimes(1);
    expect(lastCreate()).toMatchObject({ case_id: 'NEWCASE1', contact_id: 77, appt_view_id: 7 });
  });

  test('the same request on a view without the setting: booked, no case', async () => {
    const r = await post('mediate');
    expect(r.status).toBe(200);
    expect(lastCreate()).toMatchObject({ case_id: '', appt_view_id: 5 });
    expect(intakeService.findIntakeCase).not.toHaveBeenCalled();
    expect(intakeService.intakeCase).not.toHaveBeenCalled();
  });

  test('the honeypot filled: the success answer, and nothing was made', async () => {
    const r = await post('bk-consult', { website: 'https://spam.example' });
    expect([r.status, r.body.success, r.body.thankyou_html]).toEqual([200, true, '<p>Booked.</p>']);
    madeNothing();
  });

  test('sent too fast (under 3 s after the form was served): the success answer, and nothing was made', async () => {
    const r = await post('bk-consult', {}, { age: 500 });
    expect([r.status, r.body.success]).toEqual([200, true]);
    madeNothing();
  });

  test('the 6th POST from one address in ten minutes: the success answer, and nothing more was made', async () => {
    const ip = '10.99.0.1';
    for (let i = 0; i < 5; i++) expect((await post('bk-consult', {}, { ip })).status).toBe(200);
    expect([intakeService.intakeCase.mock.calls.length, apptService.createAppt.mock.calls.length]).toEqual([5, 5]);
    jest.clearAllMocks();
    db = makeDb({ views: VIEWS });
    const r = await post('bk-consult', {}, { ip });
    expect([r.status, r.body.success]).toEqual([200, true]);
    madeNothing();
  });

  test('the fake answer is the real one, field for field', async () => {
    const real = await post('bk-consult');
    const fake = await post('bk-consult', { website: 'x' });
    expect(fake).toEqual(real);
  });

  test('the case cannot be made: the page\'s ordinary error, no appointment', async () => {
    intakeService.intakeCase.mockImplementation(async () => { throw new Error('insert down'); });
    const r = await post('bk-consult');
    expect(r).toEqual({ status: 500, body: { status: 'error', message: 'Internal error' } });
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledTimes(1);
  });

  test('the slot was taken: 409, no case', async () => {
    getSlots.mockImplementation(async () => ({ 1: [] }));
    const r = await post('bk-consult');
    expect(r).toEqual({ status: 409, body: { status: 'error', code: 'slot_taken' } });
    expect(intakeService.findIntakeCase).not.toHaveBeenCalled();
    expect(intakeService.intakeCase).not.toHaveBeenCalled();
  });

  test('any provider, the first one\'s slot gone under its lock: ONE case, made for the provider who holds the slot', async () => {
    // the pick pass sees both free; under provider 1's lock the slot is gone
    let lockedChecks = 0;
    getSlots.mockImplementation(async (_db, { providerIds }) => {
      if (providerIds.length > 1) return { 1: [WHEN], 6: [WHEN] };
      lockedChecks++;
      return { [providerIds[0]]: providerIds[0] === 6 ? [WHEN] : [] };
    });
    const r = await post('anyone');
    expect(r.status).toBe(200);
    expect(lockedChecks).toBe(2);
    expect(intakeService.findIntakeCase).toHaveBeenCalledTimes(1);
    expect(intakeService.intakeCase).toHaveBeenCalledTimes(1);
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
    expect(lastCreate()).toMatchObject({ case_id: 'NEWCASE1', appt_with: 6 });
  });
});

// ── GET /api/book/:slug/config ─────────────────────────────────────────────
describe('GET /api/book/:slug/config — the public config says nothing of the case setting or the share image', () => {
  let server, base, db;
  beforeAll((done) => {
    const app = express();
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(booking);
    server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
  });
  afterAll((done) => { server.closeAllConnections(); server.close(done); });

  test('neither key, nor either value, is in the answer', async () => {
    db = makeDb({ views: { 'bk-consult': { ...VIEW, title: 'Free Consult', share_image_url: 'https://firm.example/SHARECARD.png', create_case_type: 'Bankruptcy' } } });
    const r = await fetch(`${base}/api/book/bk-consult/config`, { headers: { 'x-forwarded-for': '10.6.0.1' } });
    const text = await r.text();
    expect(r.status).toBe(200);
    expect(JSON.parse(text).title).toBe('Free Consult');
    expect(text).not.toMatch(/create_case_type|share_image_url|SHARECARD|Bankruptcy/);
  });
});
