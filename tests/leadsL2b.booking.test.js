/**
 * Leads L2b — the public booking route and a view's text-message consent
 * (routes/booking.js + services/bookingConsentService.js), run for real over an
 * in-memory world. createAppt, the availability engine, the contact resolver,
 * the template resolver and the two senders are mocks; the consent service,
 * services/optoutService.js (findOptedOut, scopeState, recordConsent) and
 * lib/withTransaction are the real ones, their statements answered by
 * IDENTITY (optoutService FIND_SQL / WRITE_SQL, tests/helpers/optoutFake.js).
 * What the ENGINE does with those statements is the twin's:
 * tests/leadsL2b.mysql.test.js.
 *
 *   GET  /api/book/:slug/config   sends `sms_consent`: the mode and the wording
 *        and no other key, or null; a stored pair that no longer passes shows
 *        nothing and alerts.
 *   POST /api/book/:slug          the tick is a BOOLEAN or the answer is 400
 *        invalid_consent; a required tick that is absent is 400
 *        consent_required — both before any contact is read or made. The
 *        wording as shown goes to createAppt in the snapshot's `consent`. AFTER
 *        the booking: one web_form opt-in for the contact's OWN number, none
 *        for a number matched by email only, none for a number that is opted
 *        out — whose booker is told (`texts_off`), in the success body alone.
 *
 * NO OPT-OUT ORACLE: every answer short of a completed booking — config,
 * slots, each refusal, the fake success — is byte for byte the same whether
 * the number is opted out or not, and is made without one consent read.
 *
 * Run:  npx jest tests/leadsL2b.booking.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'leads-l2b-test-signing-key'; // secret-scan: allow

const express = require('express');
const { DateTime } = require('luxon');

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn(async () => ({})) }));
jest.mock('../services/apptService', () => ({
  createAppt: jest.fn(async () => ({ appt_id: 9001 })),
  insertApptLog: jest.fn(async () => ({})),
}));
jest.mock('../services/contactService', () => ({
  ...jest.requireActual('../services/contactService'),
  resolveContactsByValue: jest.fn(async () => ({ matches: [] })),
  createContact: jest.fn(async () => ({ contact_id: 501 })),
}));
jest.mock('../services/settingsService', () => ({ getSettings: jest.fn(async () => ({})) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../services/resolverService', () => ({ resolve: jest.fn(async ({ text }) => ({ text, unresolved: [] })) }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const { getSlots } = require('../services/availabilityService');
const apptService = require('../services/apptService');
const contactService = require('../services/contactService');
const settingsService = require('../services/settingsService');
const phoneService = require('../services/phoneService');
const emailService = require('../services/emailService');
const { alert } = require('../lib/alerting');
const optout = require('../services/optoutService');
const consentService = require('../services/bookingConsentService');
const { answerOptout } = require('./helpers/optoutFake');
const FIRM_TZ = require('../lib/firmTime').firmTz();
const booking = require('../routes/booking');
const { signTs } = booking._test;

const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';
const WORDING = `By booking I agree to receive text messages about my appointment.\n${IMG} ${SCRIPT}`;
const VIEW = { id: 7, slug: 'bk-consult', active: 1, source_tag: null, provider_mode: 'fixed_one',
  provider_ids: '[1]', appt_type: 'Free Consult', type_key: 'iss', appt_length: 15, title: 'Book', subtitle: null,
  platform: 'telephone', granularity_min: 15, horizon_days: 30, min_notice_min: 0, buffer_min: 0, identity_mode: 'public',
  page_windows: null, collect_note: 1, confirm_template: null, confirm_sms: 0, confirm_email: 0,
  thankyou_html: '<p>Booked.</p>', redirect_url: null, brand_id: null, create_case_type: null, questions: null,
  sms_consent_mode: null, sms_consent_text: null };
const OFF = { ...VIEW, id: 1, slug: 'off' };
const NOTICE = { ...VIEW, id: 2, slug: 'notice', sms_consent_mode: 'notice', sms_consent_text: WORDING };
const REQUIRED = { ...VIEW, id: 3, slug: 'required', sms_consent_mode: 'required', sms_consent_text: WORDING };
const MAILS = { ...REQUIRED, id: 4, slug: 'mails', confirm_template: 'You are booked.', confirm_sms: 1, confirm_email: 1, title: 'Your consult' };
const OFF_MAILS = { ...MAILS, id: 5, slug: 'off-mails', sms_consent_mode: null };

const TOKEN_PHONE = '3135550100';     // contact 77's number (the saved-details link)
const TYPED = '3135550199';           // what the public form types
const OTHER = '3135550142';

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const W = optout.WRITE_SQL;

/**
 * The world: booking views, contacts' numbers, contact_phones rows, consent
 * state and the ledger. Every statement is logged as [where, sql]; a statement
 * nothing answers is `unmatched`.
 */
let VIEWS = {};
function makeWorld({ phones = [], states = [], contactPhones = { 77: TOKEN_PHONE, 501: TYPED, 55: OTHER }, contactEmails = {}, fail = {} } = {}) {
  const world = { phones: phones.map((p) => ({ end_date: null, sms_optout: 0, ...p })), states: states.map((s) => ({ ...s })), events: [], sent: [], unmatched: [], tx: [] };
  let nextEvent = 400;
  const stateOf = (channel, destination, scope) => world.states.find((s) => s.channel === channel && s.destination === destination && s.scope === scope);
  const handler = (where) => async (sql, params = []) => {
    const f = flat(sql);
    world.sent.push([where, f]);
    if (/GET_LOCK/.test(f)) return [[{ lockAcquired: 1 }]];
    if (/RELEASE_LOCK/.test(f)) return [[{ released: 1 }]];
    if (/^SELECT \* FROM booking_views WHERE slug = \? AND active = 1/i.test(f)) { const v = VIEWS[params[0]]; return [v ? [JSON.parse(JSON.stringify(v))] : []]; }
    if (/^SELECT contact_id FROM contacts WHERE contact_token = \?/i.test(f)) return [[{ contact_id: 77 }]];
    if (/^SELECT user, weekday,/i.test(f)) return [[]];
    if (f === consentService.CONTACT_PHONE_SQL) {
      if (fail.contactRead) throw new Error('contact read down');
      return [[{ contact_phone: contactPhones[params[0]] == null ? '' : contactPhones[params[0]] }]];
    }
    if (f === 'SELECT contact_phone, contact_email FROM contacts WHERE contact_id = ?') {
      return [[{ contact_phone: contactPhones[params[0]] || '', contact_email: contactEmails[params[0]] || '' }]];
    }
    const read = answerOptout(sql, params, { phones: world.phones, states: world.states });
    if (read !== undefined) return read;
    // ── the consent service's own lock, and optoutService's writers ──
    if (f === consentService.ACTIVE_ROW_LOCK_SQL) {
      const r = world.phones.find((p) => p.end_date == null && p.phone === params[0]);
      return [r ? [{ id: r.id, contact_id: r.contact_id, sms_optout: r.sms_optout }] : []];
    }
    if (f === flat(W.read) || f === flat(W.lock)) { const s = stateOf(params[0], params[1], params[2]); return [s ? [{ state: s.state, last_event_id: s.last_event_id }] : []]; }
    if (f === flat(W.event)) {
      if (fail.eventInsert) throw new Error('ledger down');
      const [channel, destination, scope, action, source, provider_event_id, occurred_at, contact_id, line_number, send_ref, evidence, actor_user_id] = params;
      if (provider_event_id != null && world.events.some((e) => e.source === source && e.provider_event_id === provider_event_id)) {
        const e = new Error("Duplicate entry for key 'comm_consent_events.uk_source_event'"); e.code = 'ER_DUP_ENTRY'; e.sqlMessage = e.message; throw e;
      }
      const id = ++nextEvent;
      world.events.push({ id, channel, destination, scope, action, source, provider_event_id, occurred_at, contact_id, line_number, send_ref, evidence: evidence == null ? null : JSON.parse(evidence), actor_user_id });
      return [{ insertId: id, affectedRows: 1 }];
    }
    if (f === flat(W.seed)) {
      const [channel, destination, scope, state, occurred_at, last_event_id] = params;
      if (!stateOf(channel, destination, scope)) world.states.push({ channel, destination, scope, state, occurred_at, last_event_id });
      return [{ affectedRows: 1 }];
    }
    if (f === flat(W.guard)) {
      const [state, occurred_at, last_event_id, channel, destination, scope] = params;
      const s = stateOf(channel, destination, scope);
      if (s && (s.occurred_at < occurred_at || (+s.occurred_at === +occurred_at && s.last_event_id < last_event_id))) Object.assign(s, { state, occurred_at, last_event_id });
      return [{ affectedRows: 1 }];
    }
    if (f === flat(W.cacheRow.sms)) { const r = world.phones.find((p) => p.id === params[1] && p.end_date == null); if (r) r.sms_optout = params[0]; return [{ affectedRows: 1 }]; }
    world.unmatched.push(f);
    return [[]];
  };
  const conn = {
    query: handler('tx'),
    beginTransaction: async () => { world.tx.push('begin'); }, commit: async () => { world.tx.push('commit'); },
    rollback: async () => { world.tx.push('rollback'); }, release: () => {}, destroy: () => {},
  };
  world.query = handler('pool');
  world.getConnection = async () => conn;
  return world;
}
const row = (id, contact_id, phone, extra = {}) => ({ id, contact_id, phone, ...extra });
const optedOut = (destination) => ({ channel: 'sms', destination, scope: 'all', state: 'opted_out', occurred_at: new Date('2026-11-01T00:00:00Z'), last_event_id: 12 });
/** Statements that read or write anything of consent: none may run before a booking is complete. */
const CONSENT_SQL = /comm_consent|contact_phones|contact_phone\b|comm_topics|sms_optout/;
const consentStatements = (w) => w.sent.filter(([, sql]) => CONSENT_SQL.test(sql)).map(([, sql]) => sql);

const START = DateTime.now().setZone(FIRM_TZ).plus({ days: 1 }).toFormat('yyyy-MM-dd') + ' 10:00';
const TOKEN = 'tok_' + 'a'.repeat(20);
let server; let base; let db; let ipN = 0;
const ip = () => `10.13.${Math.floor(++ipN / 250)}.${ipN % 250}`;
async function post(slug, extra = {}, { headers = {} } = {}) {
  const ts = Date.now() - 5000;
  const body = { start: START, website: '', ts, sig: signTs(ts), c: TOKEN, ...extra };
  const r = await fetch(`${base}/api/book/${slug}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip(), ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  const text = await r.text();
  return { status: r.status, body: JSON.parse(text), text };
}
async function get(pathAndQuery) {
  const r = await fetch(`${base}${pathAndQuery}`, { headers: { 'x-forwarded-for': ip() }, signal: AbortSignal.timeout(8000) });
  const text = await r.text();
  return { status: r.status, body: JSON.parse(text), text };
}
const flush = async () => { for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)); };
const lastCreate = () => apptService.createAppt.mock.calls[apptService.createAppt.mock.calls.length - 1][1];
const SUCCESS = { success: true, thankyou_html: '<p>Booked.</p>', redirect_url: null, calendar: expect.any(Object) };
const PUBLIC = { c: undefined, first: 'Pat', last: 'Visitor', phone: '(313) 555-0199', email: 'Pat@Example.test' };
const match = (id, by) => ({ contact_id: id, matched_by_phone: by === 'phone' ? { source: 'child_active' } : null, matched_by_email: by === 'email' ? { source: 'child_active' } : null });
const alertsOf = (kind) => alert.mock.calls.map((c) => c[1]).filter((a) => a.kind === kind);
const LINE = 'Text messages to the phone number for this appointment are turned off, so you will not get reminders by text. To turn appointment reminders by text back on, text START to (248) 555-0100.';
const LINE_NO_NUMBER = LINE.replace('(248) 555-0100', 'our office number');
const nothingMade = () => {
  expect(apptService.createAppt).not.toHaveBeenCalled();
  expect(contactService.resolveContactsByValue).not.toHaveBeenCalled();
  expect(contactService.createContact).not.toHaveBeenCalled();
  expect(db.sent.filter(([, sql]) => /contact_token/.test(sql))).toEqual([]);   // not even the token's contact read
  expect(consentStatements(db)).toEqual([]);
  expect(db.events).toEqual([]);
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
  VIEWS = { off: OFF, notice: NOTICE, required: REQUIRED, mails: MAILS, 'off-mails': OFF_MAILS };
  db = makeWorld({ phones: [row(1, 77, TOKEN_PHONE), row(2, 501, TYPED)] });
  jest.clearAllMocks();
  getSlots.mockImplementation(async (_db, { providerIds }) => Object.fromEntries(providerIds.map((p) => [p, [START]])));
  apptService.createAppt.mockImplementation(async () => ({ appt_id: 9001 }));
  contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [] }));
  contactService.createContact.mockImplementation(async () => ({ contact_id: 501 }));
  settingsService.getSettings.mockImplementation(async () => ({ sms_default_from: '2485550100', email_default_from: 'office@firm.example' }));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => { await flush(); jest.restoreAllMocks(); });

// ═════════════════════════════════════════════════════════════════════════════
describe('GET /api/book/:slug/config — what the page is told of consent', () => {
  test('a view with no mode: sms_consent is null', async () => {
    const r = await get('/api/book/off/config');
    expect([r.status, r.body.sms_consent, 'sms_consent' in r.body]).toEqual([200, null, true]);
  });

  test.each([['notice', 'notice'], ['required', 'required']])('mode %s: the mode and the wording — those two keys and nothing else', async (slug, mode) => {
    const r = await get(`/api/book/${slug}/config`);
    expect(r.body.sms_consent).toEqual({ mode, text: WORDING });
    expect(Object.keys(r.body.sms_consent)).toEqual(['mode', 'text']);
    expect(Object.keys(r.body).filter((k) => /consent|sms|text|opt/i.test(k))).toEqual(['sms_consent']);
  });

  test('a mode stored without a wording — and the wording kept — shows nothing: no wording is sent', async () => {
    VIEWS.off = { ...OFF, sms_consent_text: WORDING };
    const r = await get('/api/book/off/config');
    expect(r.body.sms_consent).toBeNull();
    expect(r.text).not.toContain('By booking');
    expect(alert).not.toHaveBeenCalled();
  });

  test.each([
    ['an unknown mode', { sms_consent_mode: 'optional', sms_consent_text: WORDING }],
    ['a mode with no wording', { sms_consent_mode: 'required', sms_consent_text: null }],
    ['a mode with blank wording', { sms_consent_mode: 'notice', sms_consent_text: '  ' }],
    ['wording past 600 characters', { sms_consent_mode: 'required', sms_consent_text: 'x'.repeat(601) }],
  ])('a stored pair that no longer passes — %s: the page is served with no consent, and staff get one alert', async (_n, extra) => {
    VIEWS.required = { ...REQUIRED, ...extra };
    const r = await get('/api/book/required/config');
    expect([r.status, r.body.sms_consent, r.body.title]).toEqual([200, null, 'Book']);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toMatchObject({ kind: 'booking_view_consent_invalid', severity: 'error', group_key: 'booking_view_consent:required' });
    // …and such a view books as a view with no mode: no tick is asked for, nothing is recorded
    const b = await post('required');
    expect([b.status, lastCreate().intake, db.events]).toEqual([200, null, []]);
  });

  test('a row from before the columns (neither key on it) is a view with no mode, and raises no alert', async () => {
    const old = { ...OFF }; delete old.sms_consent_mode; delete old.sms_consent_text;
    VIEWS.off = old;
    expect((await get('/api/book/off/config')).body.sms_consent).toBeNull();
    expect((await post('off')).status).toBe(200);
    expect(alert).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('POST /api/book/:slug — the tick', () => {
  const NOT_BOOLEAN = [['the text "true"', 'true'], ['the number 1', 1], ['a list holding true', [true]], ['a list holding the text', ['true']],
    ['an empty list', []], ['an object', { ticked: true }], ['an empty string', ''], ['the number 0', 0]];

  describe.each([['off'], ['notice'], ['required']])('view %s', (slug) => {
    test.each(NOT_BOOLEAN)('%s is not a tick: 400 invalid_consent, a code and nothing else, nothing made', async (_n, value) => {
      const r = await post(slug, { sms_consent: value });
      expect([r.status, r.body]).toEqual([400, { status: 'error', code: 'invalid_consent' }]);
      nothingMade();
    });
  });

  test.each([['absent', undefined], ['false', false], ['null', null]])('required, the tick %s: 400 consent_required, nothing made', async (_n, value) => {
    const r = await post('required', value === undefined ? {} : { sms_consent: value });
    expect([r.status, r.body]).toEqual([400, { status: 'error', code: 'consent_required' }]);
    nothingMade();
  });

  test('required, on the public path: a missing tick makes no contact', async () => {
    const r = await post('required', PUBLIC);
    expect([r.status, r.body.code]).toEqual([400, 'consent_required']);
    nothingMade();
  });

  test('required and ticked: booked; createAppt is handed the wording as shown, the tick and where the request came from', async () => {
    const before = Date.now();
    const r = await post('required', { sms_consent: true }, { headers: { 'x-forwarded-for': '203.0.113.9', 'user-agent': 'L2b-Test-Browser/1.0', 'x-original-host': 'Book.Example.test' } });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
    const { intake } = lastCreate();
    expect(intake).toEqual({
      v: 1, view_id: 3, view_slug: 'required', questions: [],
      consent: { mode: 'required', text: WORDING, ticked: true, view_id: 3, host: expect.any(String), ip: '203.0.113.9', user_agent: 'L2b-Test-Browser/1.0', at: expect.any(String) },
    });
    expect(intake.consent.host).toBe(booking._test.servedHost({ headers: { host: 'x', 'x-original-host': 'Book.Example.test' }, hostname: 'x', get() {} }));
    expect(intake.consent.host.length).toBeGreaterThan(0);
    expect(new Date(intake.consent.at).toISOString()).toBe(intake.consent.at);
    expect(Date.parse(intake.consent.at)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(intake.consent.at)).toBeLessThanOrEqual(Date.now() + 1000);
    expect(lastCreate().note).toBe('');                                   // never put in the note
  });

  test('a browser string of 2,000 characters is kept to 300', async () => {
    await post('required', { sms_consent: true }, { headers: { 'user-agent': 'U'.repeat(2000) } });
    expect(lastCreate().intake.consent.user_agent).toBe('U'.repeat(300));
  });

  test('notice: booked with no tick at all — and a boolean sent anyway is ignored; the snapshot carries no `ticked`', async () => {
    for (const extra of [{}, { sms_consent: true }, { sms_consent: false }, { sms_consent: null }]) {
      apptService.createAppt.mockClear();
      const r = await post('notice', extra);
      expect([JSON.stringify(extra), r.status]).toEqual([JSON.stringify(extra), 200]);
      expect(Object.keys(lastCreate().intake.consent)).toEqual(['mode', 'text', 'view_id', 'host', 'ip', 'user_agent', 'at']);
      expect([lastCreate().intake.consent.mode, lastCreate().intake.consent.text]).toEqual(['notice', WORDING]);
    }
  });

  test('no mode: booked; a boolean sent by a page loaded earlier is ignored; no snapshot is handed over', async () => {
    for (const extra of [{}, { sms_consent: true }, { sms_consent: false }]) {
      apptService.createAppt.mockClear();
      const r = await post('off', extra);
      expect([JSON.stringify(extra), r.status, lastCreate().intake]).toEqual([JSON.stringify(extra), 200, null]);
    }
    expect(db.events).toEqual([]);
  });

  test('the wording is in no response: not in the success, not in a refusal', async () => {
    const ok = await post('required', { sms_consent: true });
    const no = await post('required');
    for (const r of [ok, no]) expect(r.text).not.toMatch(/By booking|onerror|__pwned|consent"/);
    expect(Object.keys(ok.body).sort()).toEqual(['calendar', 'redirect_url', 'success', 'thankyou_html']);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('POST /api/book/:slug — where the tick is judged', () => {
  test('the honeypot, a form sent too fast and the sixth POST still answer the fake success — tick or no tick — and create nothing', async () => {
    const honey = await post('required', { website: 'http://spam.example' });
    expect([honey.status, honey.body]).toEqual([200, SUCCESS]);
    const ts = Date.now();
    const fast = await post('required', { ts, sig: signTs(ts), sms_consent: ['true'] });
    expect([fast.status, fast.body]).toEqual([200, SUCCESS]);
    const one = { 'x-forwarded-for': '10.98.0.1' };
    for (let i = 0; i < 5; i++) expect((await post('required', {}, { headers: one })).status).toBe(400);
    const sixth = await post('required', {}, { headers: one });
    expect([sixth.status, sixth.body]).toEqual([200, SUCCESS]);
    nothingMade();
  });

  test('a bad signature and a bad start are answered as before, ahead of the tick', async () => {
    const sig = await post('required', { sig: 'f'.repeat(64) });
    expect([sig.status, sig.body.code]).toEqual([400, 'invalid_request']);
    const start = await post('required', { start: 'tomorrow' });
    expect([start.status, start.body.code]).toEqual([400, 'invalid_start']);
  });

  test('ticked with a bad identity: the identity\'s own refusal, nothing made and nothing recorded', async () => {
    const r = await post('required', { ...PUBLIC, last: '', sms_consent: true });
    expect([r.status, r.body.code]).toEqual([400, 'missing_name']);
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect([db.events, consentStatements(db)]).toEqual([[], []]);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('after the booking — the ledger', () => {
  test('a saved-details link, the number not opted out: ONE web_form opt-in for the contact\'s number, with the evidence', async () => {
    const r = await post('required', { sms_consent: true }, { headers: { 'x-forwarded-for': '203.0.113.9', 'user-agent': 'L2b-Test-Browser/1.0' } });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect(db.events).toHaveLength(1);
    const [e] = db.events;
    const shown = lastCreate().intake.consent;
    expect(e).toEqual({
      id: 401, channel: 'sms', destination: TOKEN_PHONE, scope: 'all', action: 'opt_in', source: 'web_form',
      provider_event_id: 'booking:appt:9001', occurred_at: new Date(shown.at), contact_id: 77, line_number: null, send_ref: null, actor_user_id: null,
      evidence: { via: 'booking_page', appt_id: 9001, view_id: 3, view_slug: 'required', mode: 'required', wording: WORDING, ticked: true,
        host: shown.host, ip: '203.0.113.9', user_agent: 'L2b-Test-Browser/1.0' },
    });
    expect(db.states).toEqual([{ channel: 'sms', destination: TOKEN_PHONE, scope: 'all', state: 'opted_in', occurred_at: new Date(shown.at), last_event_id: 401 }]);
    expect(db.tx).toEqual(['begin', 'commit']);                           // its own transaction, committed
    expect(db.unmatched).toEqual([]);
    expect(alert).not.toHaveBeenCalled();
  });

  test('the write comes AFTER createAppt returned, and every statement of it runs on the transaction\'s connection', async () => {
    let eventsWhenCreated = null;
    apptService.createAppt.mockImplementation(async () => { eventsWhenCreated = db.sent.filter(([, sql]) => CONSENT_SQL.test(sql)).length; return { appt_id: 9001 }; });
    await post('required', { sms_consent: true });
    expect(eventsWhenCreated).toBe(0);
    const writes = db.sent.filter(([, sql]) => /^(INSERT|UPDATE)/.test(sql) || / FOR UPDATE$/.test(sql));
    expect(writes.length).toBeGreaterThanOrEqual(5);
    expect(writes.map(([where]) => where)).toEqual(writes.map(() => 'tx'));
    // lock order: the number's row first, then the state read, then the event
    // (the booking's own named lock borrows a connection too: GET_LOCK / RELEASE_LOCK are not the transaction's)
    const tx = db.sent.filter(([where, sql]) => where === 'tx' && !/(GET|RELEASE)_LOCK\(/.test(sql)).map(([, sql]) => sql);
    expect(tx[0]).toBe(consentService.ACTIVE_ROW_LOCK_SQL);
    expect(tx[1]).toBe(flat(W.read));
    expect(tx[2]).toBe(flat(W.event));
  });

  test('notice writes the same opt-in, without a tick in the evidence', async () => {
    await post('notice');
    expect(db.events).toHaveLength(1);
    expect(db.events[0]).toMatchObject({ destination: TOKEN_PHONE, action: 'opt_in', source: 'web_form', scope: 'all', provider_event_id: 'booking:appt:9001' });
    expect(db.events[0].evidence).toEqual({ via: 'booking_page', appt_id: 9001, view_id: 2, view_slug: 'notice', mode: 'notice', wording: WORDING,
      host: expect.any(String), ip: expect.any(String), user_agent: expect.any(String) });
  });

  test('no mode: nothing is written, whatever is sent', async () => {
    await post('off', { sms_consent: true });
    await post('off', PUBLIC);
    expect([db.events, db.states, db.tx]).toEqual([[], [], []]);
  });

  test('a new contact made with the typed number: the opt-in is for that number', async () => {
    const r = await post('required', { ...PUBLIC, sms_consent: true });
    expect(r.status).toBe(200);
    expect(lastCreate().contact_id).toBe(501);
    expect(db.events.map((e) => [e.destination, e.contact_id, e.action])).toEqual([[TYPED, 501, 'opt_in']]);
  });

  test('matched by PHONE: the typed number is the contact\'s — the opt-in is for it', async () => {
    db = makeWorld({ phones: [row(9, 55, TYPED)] });
    contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [match(55, 'phone')] }));
    await post('required', { ...PUBLIC, sms_consent: true });
    expect(db.events.map((e) => [e.destination, e.contact_id])).toEqual([[TYPED, 55]]);
  });

  test('matched by EMAIL, the typed number is not the contact\'s: NO ledger write — for the typed number or the contact\'s; the wording is still kept', async () => {
    db = makeWorld({ phones: [row(9, 55, OTHER)] });
    contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [match(55, 'email')] }));
    const r = await post('required', { ...PUBLIC, sms_consent: true });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect([db.events, db.states, db.tx]).toEqual([[], [], []]);
    expect(lastCreate().intake).toMatchObject({ typed_phone: TYPED, consent: { mode: 'required', ticked: true, text: WORDING } });
    expect(alert).not.toHaveBeenCalled();
  });

  test('the typed number\'s active row belongs to ANOTHER contact, or no active row holds it: no ledger write', async () => {
    contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [match(55, 'phone')] }));
    for (const phones of [[row(9, 60, TYPED)], [row(9, 55, TYPED, { end_date: '2026-01-01' })], []]) {
      db = makeWorld({ phones });
      const r = await post('required', { ...PUBLIC, sms_consent: true });
      expect([r.status, r.body]).toEqual([200, SUCCESS]);
      expect([db.events, db.states]).toEqual([[], []]);
      expect(db.tx).toEqual(['begin', 'commit']);                         // decided under the lock, nothing written
    }
  });

  test('a contact with no number (a saved-details link): no ledger write, no flag', async () => {
    db = makeWorld({ contactPhones: { 77: '' } });
    const r = await post('required', { sms_consent: true });
    expect([r.status, r.body, db.events, db.tx]).toEqual([200, SUCCESS, [], []]);
  });

  test('the same appointment recorded twice (a re-run): the second records nothing', async () => {
    await post('required', { sms_consent: true });
    await post('required', { sms_consent: true });                        // the mock hands back appt 9001 again
    expect(db.events).toHaveLength(1);
    apptService.createAppt.mockImplementation(async () => ({ appt_id: 9002 }));
    await post('required', { sms_consent: true });
    expect(db.events.map((e) => e.provider_event_id)).toEqual(['booking:appt:9001', 'booking:appt:9002']);
  });

  test('the ledger write fails: the booking stands, staff are alerted, and the wording had already gone to createAppt', async () => {
    db = makeWorld({ phones: [row(1, 77, TOKEN_PHONE)], fail: { eventInsert: true } });
    const r = await post('required', { sms_consent: true });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
    expect(lastCreate().intake.consent.text).toBe(WORDING);
    expect([db.events, db.states]).toEqual([[], []]);
    expect(db.tx).toEqual(['begin', 'rollback']);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toMatchObject({ kind: 'booking_consent_ledger_failed', severity: 'error', group_key: 'booking_consent:required' });
    expect(alert.mock.calls[0][1].message).toContain('ledger down');
    expect(alert.mock.calls[0][1].message).not.toMatch(/By booking|3135550100/);
  });

  test('the contact\'s number cannot be read: the booking stands, one warning, nothing said to the booker', async () => {
    db = makeWorld({ fail: { contactRead: true } });
    const r = await post('required', { sms_consent: true });
    expect([r.status, r.body]).toEqual([200, SUCCESS]);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toMatchObject({ kind: 'booking_consent_check_failed', severity: 'warning' });
    expect(db.events).toEqual([]);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('after the booking — a number with text messages turned off', () => {
  const OUT_BY = [
    ['the consent state', () => makeWorld({ phones: [row(1, 77, TOKEN_PHONE)], states: [optedOut(TOKEN_PHONE)] })],
    ['the row\'s flag alone', () => makeWorld({ phones: [row(1, 77, TOKEN_PHONE, { sms_optout: 1 })] })],
  ];

  describe.each(OUT_BY)('opted out by %s', (_n, world) => {
    test.each([['required', { sms_consent: true }], ['notice', {}]])('view %s: the booking is made, NOTHING is written to the ledger, the state is unchanged, and the booker is told', async (slug, extra) => {
      db = world();
      const before = JSON.parse(JSON.stringify({ states: db.states, phones: db.phones }));
      const r = await post(slug, extra);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ ...SUCCESS, texts_off: true, texts_off_line: LINE });
      expect(apptService.createAppt).toHaveBeenCalledTimes(1);
      expect(lastCreate().intake.consent).toMatchObject({ mode: slug, text: WORDING });   // the wording shown is still kept
      expect(db.events).toEqual([]);
      expect(JSON.parse(JSON.stringify({ states: db.states, phones: db.phones }))).toEqual(before);
      expect(db.sent.filter(([, sql]) => /^(INSERT|UPDATE)/.test(sql))).toEqual([]);
    });

    test('a view with NO mode tells the booker too — and writes nothing', async () => {
      db = world();
      const r = await post('off');
      expect(r.body).toEqual({ ...SUCCESS, texts_off: true, texts_off_line: LINE });
      expect([db.events, db.tx]).toEqual([[], []]);
    });
  });

  test('ONE staff alert per such booking: a warning, grouped by the contact, naming no number and none of the wording', async () => {
    db = makeWorld({ phones: [row(1, 77, TOKEN_PHONE)], states: [optedOut(TOKEN_PHONE)] });
    await post('required', { sms_consent: true });
    expect(alert).toHaveBeenCalledTimes(1);
    const a = alert.mock.calls[0][1];
    expect(a).toMatchObject({ source: 'app', kind: 'booking_texts_off', severity: 'warning', group_key: 'booking_texts_off:77',
      context: { view_id: 3, slug: 'required', appt_id: 9001, contact_id: 77 } });
    expect(a.message).toContain('NO opt-in was written: a public form never undoes an opt-out');
    expect(a.title + a.message).not.toMatch(/3135550100|555-0100|By booking/);
    // a view with no mode: the same alert, without the sentence about wording
    alert.mockClear();
    await post('off');
    expect(alertsOf('booking_texts_off')).toHaveLength(1);
    expect(alert.mock.calls[0][1].message).toContain('Reach them by phone or email.');
    expect(alert.mock.calls[0][1].message).not.toContain('opt-in');
  });

  test('not opted out: neither key is in the answer, and no alert', async () => {
    for (const [slug, extra] of [['off', {}], ['notice', {}], ['required', { sms_consent: true }]]) {
      const r = await post(slug, extra);
      expect([slug, Object.keys(r.body).sort()]).toEqual([slug, ['calendar', 'redirect_url', 'success', 'thankyou_html']]);
    }
    expect(alert).not.toHaveBeenCalled();
  });

  test('a brand\'s or firm\'s text line that cannot be read: "our office number", no number', async () => {
    db = makeWorld({ phones: [row(1, 77, TOKEN_PHONE)], states: [optedOut(TOKEN_PHONE)] });
    settingsService.getSettings.mockImplementation(async () => ({}));
    expect((await post('off')).body.texts_off_line).toBe(LINE_NO_NUMBER);
    settingsService.getSettings.mockImplementation(async () => { throw new Error('settings down'); });
    const r = await post('off');
    expect([r.status, r.body.texts_off, r.body.texts_off_line]).toEqual([200, true, LINE_NO_NUMBER]);
  });

  test('matched by EMAIL: it is the CONTACT\'s number that counts — the typed one being opted out says nothing', async () => {
    contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [match(55, 'email')] }));
    db = makeWorld({ phones: [row(9, 55, OTHER)], states: [optedOut(TYPED)] });
    expect((await post('required', { ...PUBLIC, sms_consent: true })).body).toEqual(SUCCESS);
    db = makeWorld({ phones: [row(9, 55, OTHER)], states: [optedOut(OTHER)] });
    const r = await post('required', { ...PUBLIC, sms_consent: true });
    expect(r.body).toEqual({ ...SUCCESS, texts_off: true, texts_off_line: LINE });
    expect(db.events).toEqual([]);
  });

  test('matched by PHONE on a second number: the typed number opted out is told, and not opted in', async () => {
    contactService.resolveContactsByValue.mockImplementation(async () => ({ matches: [match(55, 'phone')] }));
    db = makeWorld({ phones: [row(8, 55, OTHER), row(9, 55, TYPED)], states: [optedOut(TYPED)] });      // contacts.contact_phone is OTHER
    const r = await post('required', { ...PUBLIC, sms_consent: true });
    expect(r.body).toEqual({ ...SUCCESS, texts_off: true, texts_off_line: LINE });
    expect(db.events).toEqual([]);
  });

  test('the confirmation EMAIL carries the line as its last paragraph, as text; the confirmation text is not sent to that number', async () => {
    db = makeWorld({ phones: [row(1, 77, TOKEN_PHONE)], states: [optedOut(TOKEN_PHONE)], contactEmails: { 77: 'pat@example.test' } });
    const r = await post('mails', { sms_consent: true });
    expect(r.body.texts_off).toBe(true);
    await flush();
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    const mail = emailService.sendEmail.mock.calls[0][1];
    expect(mail).toMatchObject({ to: 'pat@example.test', from: 'office@firm.example', subject: 'Your consult', purpose: 'reply' });
    expect(mail.text).toBe(`You are booked.\n\n${LINE}`);
    expect('html' in mail).toBe(false);                                   // text only: nothing of it is markup
    expect(phoneService.sendSms).not.toHaveBeenCalled();
    // …on a view with no mode too
    emailService.sendEmail.mockClear();
    await post('off-mails');
    await flush();
    expect(emailService.sendEmail.mock.calls[0][1].text).toBe(`You are booked.\n\n${LINE}`);
  });

  test('not opted out: the confirmation email is the template\'s text and nothing more, and the text is sent', async () => {
    db = makeWorld({ phones: [row(1, 77, TOKEN_PHONE)], contactEmails: { 77: 'pat@example.test' } });
    await post('mails', { sms_consent: true });
    await flush();
    expect(emailService.sendEmail.mock.calls[0][1].text).toBe('You are booked.');
    expect(phoneService.sendSms).toHaveBeenCalledTimes(1);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('no opt-out oracle before a completed booking', () => {
  /** The same request against a world where the number is opted out and one where it is not. */
  async function both(run) {
    const out = [];
    for (const states of [[], [optedOut(TOKEN_PHONE), optedOut(TYPED)]]) {
      db = makeWorld({ phones: [row(1, 77, TOKEN_PHONE, { sms_optout: states.length ? 1 : 0 }), row(2, 501, TYPED, { sms_optout: states.length ? 1 : 0 })], states });
      jest.clearAllMocks();
      const r = await run();
      out.push({ status: r.status, text: r.text.replace(/"ts":\d+,"sig":"[0-9a-f]{64}"/, '"ts":0,"sig":""'), consent: consentStatements(db), events: db.events.length });
    }
    return out;
  }
  const same = ([a, b]) => {
    expect(b.status).toBe(a.status);
    expect(b.text).toBe(a.text);
    expect([a.consent, b.consent, a.events, b.events]).toEqual([[], [], 0, 0]);
    expect(a.text).not.toMatch(/texts_off/);
  };

  test.each([['off'], ['notice'], ['required']])('GET config of view %s', async (slug) => same(await both(() => get(`/api/book/${slug}/config`))));

  test('GET slots', async () => same(await both(() => get(`/api/book/required/slots?date=${START.slice(0, 10)}`))));

  test.each([
    ['consent_required', 'required', {}],
    ['invalid_consent', 'required', { sms_consent: 'true' }],
    ['invalid_request (a bad signature)', 'required', { sig: 'f'.repeat(64), sms_consent: true }],
    ['invalid_start', 'required', { start: 'tomorrow', sms_consent: true }],
    ['missing_name', 'required', { ...PUBLIC, first: 'Pat', last: '', sms_consent: true }],
    ['invalid_phone', 'required', { ...PUBLIC, phone: '555', sms_consent: true }],
    ['invalid_email', 'required', { ...PUBLIC, email: 'not an address', sms_consent: true }],
    ['invalid_answers', 'required', { answers: { q_x: 'y' }, sms_consent: true }],
  ])('a refusal — %s', async (_n, slug, extra) => {
    const pair = await both(() => post(slug, extra));
    expect(pair[0].status).toBe(400);
    same(pair);
  });

  test('a slot that was just taken (409) — the contact was resolved, and still nothing of consent is read or said', async () => {
    const pair = await both(async () => {
      getSlots.mockImplementation(async (_db, { providerIds }) => Object.fromEntries(providerIds.map((p) => [p, []])));
      return post('required', { sms_consent: true });
    });
    expect([pair[0].status, JSON.parse(pair[0].text)]).toEqual([409, { status: 'error', code: 'slot_taken' }]);
    same(pair);
  });

  test.each([
    ['the honeypot', () => post('required', { website: 'http://spam.example', sms_consent: true })],
    ['a form sent too fast', () => { const ts = Date.now(); return post('required', { ts, sig: signTs(ts), sms_consent: true }); }],
    ['the honeypot on a view with no mode', () => post('off', { website: 'x' })],
  ])('the fake success — %s — never carries the flag, opted out or not', async (_n, run) => {
    const pair = await both(run);
    expect(pair[0].status).toBe(200);
    expect(Object.keys(JSON.parse(pair[1].text)).sort()).toEqual(['calendar', 'redirect_url', 'success', 'thankyou_html']);
    same(pair);
    expect(apptService.createAppt).not.toHaveBeenCalled();
  });

  test('the sixth POST from one address (the rate limit\'s fake success) never carries the flag', async () => {
    db = makeWorld({ phones: [row(1, 77, TOKEN_PHONE)], states: [optedOut(TOKEN_PHONE)] });
    const one = { 'x-forwarded-for': '10.97.0.1' };
    for (let i = 0; i < 5; i++) expect((await post('required', { sms_consent: true }, { headers: one })).body.texts_off).toBe(true);   // five real bookings: told
    const before = db.sent.length;
    const sixth = await post('required', { sms_consent: true }, { headers: one });
    expect([sixth.status, sixth.body]).toEqual([200, SUCCESS]);
    expect(Object.keys(sixth.body).sort()).toEqual(['calendar', 'redirect_url', 'success', 'thankyou_html']);
    expect(db.sent.slice(before).filter(([, sql]) => CONSENT_SQL.test(sql))).toEqual([]);
  });

  test('the flag is in the answer of a completed booking, and only there: the real and the fake success differ by exactly those two keys', async () => {
    db = makeWorld({ phones: [row(1, 77, TOKEN_PHONE)], states: [optedOut(TOKEN_PHONE)] });
    const real = await post('required', { sms_consent: true });
    const fake = await post('required', { sms_consent: true, website: 'x' });
    expect(Object.keys(real.body).filter((k) => !(k in fake.body))).toEqual(['texts_off', 'texts_off_line']);
    const { texts_off, texts_off_line, ...rest } = real.body;
    expect([texts_off, texts_off_line]).toEqual([true, LINE]);
    expect(rest).toEqual(fake.body);
  });
});
