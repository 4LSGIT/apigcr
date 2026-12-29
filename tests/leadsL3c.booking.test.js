/**
 * Leads L3c — the public booking route and the visit a booking was made on
 * (routes/booking.js + services/pageVisitService.js findBookingVisit), run for
 * real over an in-memory world. createAppt, the availability engine and the
 * contact resolver are mocks; the visit lookup is the real one, its ONE
 * statement answered by identity (pageVisitService.BOOKING_VISIT_SQL) from a
 * list of visit rows the way the engine reads its WHERE. What the ENGINE does
 * with that statement and with the claim is the twin's:
 * tests/leadsL3c.mysql.test.js.
 *
 *   POST /api/book/:slug   body.visit is OPTIONAL and is never an error.
 *     - not a string of the token's shape (an array, an object, a number, a
 *       boolean, text of another length or alphabet): no statement names
 *       page_visits at all, createAppt gets attribution null;
 *     - a token of the right shape: ONE read, bound [token, 'booking', the
 *       view's id, 24]; a row → createAppt gets the copy of the STORED row;
 *       no row (unknown, another view's, older than a day, already taken) →
 *       null;
 *     - a read that fails → null, the booking is made.
 *
 * NO ORACLE ON TOKENS: the status and the body of every answer are byte for
 * byte the same whatever `visit` was — absent, malformed, unknown, another
 * view's, stale, taken or good — and so is every other argument createAppt
 * receives. A request that books nothing (the honeypot, a refused answer)
 * never reads page_visits.
 *
 * Run:  npx jest tests/leadsL3c.booking.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'leads-l3c-test-signing-key'; // secret-scan: allow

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
const { alert } = require('../lib/alerting');
const pageVisits = require('../services/pageVisitService');
const FIRM_TZ = require('../lib/firmTime').firmTz();
const booking = require('../routes/booking');
const { signTs } = booking._test;

const VIEW = { id: 7, slug: 'bk-consult', active: 1, source_tag: 'web', provider_mode: 'fixed_one',
  provider_ids: '[1]', appt_type: 'Free Consult', type_key: 'iss', appt_length: 15, title: 'Book', subtitle: null,
  platform: 'telephone', granularity_min: 15, horizon_days: 30, min_notice_min: 0, buffer_min: 0, identity_mode: 'public',
  page_windows: null, collect_note: 1, confirm_template: null, confirm_sms: 0, confirm_email: 0,
  thankyou_html: '<p>Booked.</p>', redirect_url: null, brand_id: null, create_case_type: null, questions: null,
  sms_consent_mode: null, sms_consent_text: null };
const OTHER_VIEW = { ...VIEW, id: 8, slug: 'other' };

// All-upper placeholders: 22 characters of the token's alphabet, none of them a real token.
const T = (c) => String(c).repeat(22).slice(0, 22);
const GOOD = T('A');
const OTHERS = T('B');      // a visit to view 8
const STALE = T('C');       // 24 hours and a second old
const TAKEN = T('D');       // appt_id already set
const LANDING = T('E');     // another kind, same target id
const EDGE = T('F');        // 24 hours less a second
const BARE = T('G');        // a visit with nothing but its time
const UNKNOWN = T('Z');

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const HOUR = 3600 * 1000;

/**
 * The world: booking views and page_visits rows. The visit read is answered
 * the way its WHERE reads — token, kind, target, not taken, not older than
 * the bound — and hands back the columns the statement selects, the time as
 * the engine formats it. Every statement is logged as [where, sql, params].
 */
function makeWorld({ visits, failVisitRead = null } = {}) {
  const now = Date.now();
  const world = { sent: [], unmatched: [], now };
  world.visits = visits || [
    { id: 31, token: GOOD, kind: 'booking', target_id: 7, appt_id: null, visited_at: new Date(now - 2 * HOUR), host: 'book.example.test', src: 'ditchurdebt', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring sale', ref_host: 'blog.example.test', ad: 'google', visitor_day_hash: '0123456789abcdef' },
    { id: 32, token: OTHERS, kind: 'booking', target_id: 8, appt_id: null, visited_at: new Date(now - HOUR), host: 'book.example.test', src: 'elsewhere', utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null, visitor_day_hash: null },
    { id: 33, token: STALE, kind: 'booking', target_id: 7, appt_id: null, visited_at: new Date(now - 24 * HOUR - 1000), host: 'book.example.test', src: 'old', utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null, visitor_day_hash: null },
    { id: 34, token: TAKEN, kind: 'booking', target_id: 7, appt_id: 4000, visited_at: new Date(now - HOUR), host: 'book.example.test', src: 'used', utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null, visitor_day_hash: null },
    { id: 35, token: LANDING, kind: 'page', target_id: 7, appt_id: null, visited_at: new Date(now - HOUR), host: 'book.example.test', src: 'landing', utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null, visitor_day_hash: null },
    { id: 36, token: EDGE, kind: 'booking', target_id: 7, appt_id: null, visited_at: new Date(now - 24 * HOUR + 60 * 1000), host: null, src: 'edge', utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: 'facebook', visitor_day_hash: null },
    { id: 37, token: BARE, kind: 'booking', target_id: 7, appt_id: null, visited_at: new Date(now - HOUR), host: null, src: null, utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null, visitor_day_hash: null },
  ];
  const handler = (where) => async (sql, params = []) => {
    const f = flat(sql);
    world.sent.push([where, f, params]);
    if (/GET_LOCK/.test(f)) return [[{ lockAcquired: 1 }]];
    if (/RELEASE_LOCK/.test(f)) return [[{ released: 1 }]];
    if (/^SELECT \* FROM booking_views WHERE slug = \? AND active = 1/i.test(f)) { const v = VIEWS[params[0]]; return [v ? [JSON.parse(JSON.stringify(v))] : []]; }
    if (/^SELECT contact_id FROM contacts WHERE contact_token = \?/i.test(f)) return [[{ contact_id: 77 }]];
    if (/^SELECT user, weekday,/i.test(f)) return [[]];
    if (f === flat(pageVisits.BOOKING_VISIT_SQL)) {
      if (failVisitRead) throw failVisitRead;
      const [token, kind, target, hours] = params;
      const row = world.visits.find((v) => v.token === token && v.kind === kind && v.target_id === target
        && v.appt_id === null && v.visited_at.getTime() >= Date.now() - hours * HOUR);
      if (!row) return [[]];
      return [[{ id: row.id, visited_at: row.visited_at.toISOString().slice(0, 19) + 'Z', host: row.host, src: row.src,
        utm_source: row.utm_source, utm_medium: row.utm_medium, utm_campaign: row.utm_campaign, ref_host: row.ref_host, ad: row.ad }]];
    }
    world.unmatched.push(f);
    return [[]];
  };
  const conn = { query: handler('conn'), beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, destroy: () => {} };
  world.query = handler('pool');
  world.getConnection = async () => conn;
  return world;
}
let VIEWS = {};
const visitReads = (w) => w.sent.filter(([, sql]) => /page_visits/.test(sql));

const START = DateTime.now().setZone(FIRM_TZ).plus({ days: 1 }).toFormat('yyyy-MM-dd') + ' 10:00';
const CONTACT = 'tok_' + 'a'.repeat(20);
let server; let base; let db; let ipN = 0;
const ip = () => `10.14.${Math.floor(++ipN / 250)}.${ipN % 250}`;
/** `extra` is merged over the page's ordinary body; a key set to undefined is left out by JSON. */
async function post(slug, extra = {}) {
  const ts = Date.now() - 5000;
  const body = { start: START, website: '', ts, sig: signTs(ts), c: CONTACT, ...extra };
  const r = await fetch(`${base}/api/book/${slug}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip() },
    body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  return { status: r.status, text: await r.text(), cacheControl: r.headers.get('cache-control'), type: r.headers.get('content-type') };
}
const flush = async () => { for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)); };
const lastCreate = () => apptService.createAppt.mock.calls[apptService.createAppt.mock.calls.length - 1][1];
/** What createAppt received, less the one key this slice adds. */
const rest = (args) => { const { attribution, ...others } = args; return others; };

const STORED = Object.freeze({
  v: 1, visit_id: 31, visited_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/), host: 'book.example.test', src: 'ditchurdebt',
  utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring sale', ref_host: 'blog.example.test', ad: 'google',
});

beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(booking);
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { server.closeAllConnections(); server.close(done); });
beforeEach(() => {
  VIEWS = { 'bk-consult': VIEW, other: OTHER_VIEW };
  db = makeWorld();
  jest.clearAllMocks();
  getSlots.mockImplementation(async (_db, { providerIds }) => Object.fromEntries(providerIds.map((p) => [p, [START]])));
  apptService.createAppt.mockImplementation(async () => ({ appt_id: 9001 }));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => { await flush(); jest.restoreAllMocks(); });

// ═════════════════════════════════════════════════════════════════════════════
describe('the token\'s shape and the bound', () => {
  test('a visit token is 22 characters of the mint\'s alphabet and nothing else; a visit counts for a day', () => {
    expect(pageVisits.VISIT_TOKEN_RE.source).toBe('^[0-9A-Za-z]{22}$');
    expect(pageVisits.ATTRIBUTION_MAX_HOURS).toBe(24);
    const { generateToken } = require('../lib/token');
    for (let i = 0; i < 50; i++) expect(pageVisits.VISIT_TOKEN_RE.test(generateToken())).toBe(true);
  });

  test('the read: this view\'s, a booking page\'s, not taken, not older than the bound — and it selects no token and no visitor hash', () => {
    const sql = flat(pageVisits.BOOKING_VISIT_SQL);
    expect(sql).toBe("SELECT id, DATE_FORMAT(visited_at, '%Y-%m-%dT%H:%i:%sZ') AS visited_at, host, src, utm_source, utm_medium, utm_campaign, ref_host, ad "
      + 'FROM page_visits WHERE token = ? AND kind = ? AND target_id = ? AND appt_id IS NULL AND visited_at >= UTC_TIMESTAMP() - INTERVAL ? HOUR LIMIT 1');
    expect(sql.split(' FROM ')[0]).not.toMatch(/token|visitor_day_hash/);
  });
});

describe('POST /api/book/:slug with a good token', () => {
  test('createAppt receives the copy of the STORED row — exactly these ten keys', async () => {
    const r = await post('bk-consult', { visit: GOOD });
    expect(r.status).toBe(200);
    const args = lastCreate();
    expect(args.attribution).toEqual(STORED);
    expect(Object.keys(args.attribution)).toEqual(['v', 'visit_id', 'visited_at', 'host', 'src', 'utm_source', 'utm_medium', 'utm_campaign', 'ref_host', 'ad']);
    expect(args.attribution.visited_at).toBe(db.visits[0].visited_at.toISOString().slice(0, 19) + 'Z');
    expect(JSON.stringify(args.attribution)).not.toContain(GOOD);                  // never the token
    expect(JSON.stringify(args.attribution)).not.toContain('0123456789abcdef');    // never the visitor hash
  });

  test('ONE read, on the pool, before the booking lock, bound [token, booking, the view\'s id, 24]', async () => {
    await post('bk-consult', { visit: GOOD });
    expect(visitReads(db)).toEqual([['pool', flat(pageVisits.BOOKING_VISIT_SQL), [GOOD, 'booking', 7, 24]]]);
    const order = db.sent.map(([, sql]) => sql);
    expect(order.findIndex((s) => /page_visits/.test(s))).toBeLessThan(order.findIndex((s) => /GET_LOCK/.test(s)));
    expect(db.unmatched.filter((sql) => /page_visits|appt_attribution/.test(sql))).toEqual([]);
  });

  test('nothing of the booking\'s own body reaches the attribution: its src, utm values, referrer, ad and host are the row\'s', async () => {
    await post('bk-consult', {
      visit: GOOD, src: 'forged-tag', utm_source: 'forged', utm_medium: 'forged', utm_campaign: 'forged', ref: 'forged.example', ref_host: 'forged.example',
      ad: 'facebook', host: 'forged.example', visit_id: 999, visited_at: '1999-01-01T00:00:00Z', attribution: { visit_id: 999, src: 'forged' },
    });
    const args = lastCreate();
    expect(args.attribution).toEqual(STORED);
    expect(JSON.stringify(args.attribution)).not.toContain('forged');
    // …and appt_source is composed from the body's src exactly as before this slice
    expect(args.appt_source).toBe('web:forged-tag');
  });

  test('appt_source is the same with and without a token', async () => {
    await post('bk-consult', { src: 'radio' });
    const without = lastCreate().appt_source;
    await post('bk-consult', { src: 'radio', visit: GOOD });
    expect([without, lastCreate().appt_source]).toEqual(['web:radio', 'web:radio']);
    await post('bk-consult', { visit: GOOD });
    expect(lastCreate().appt_source).toBe('web');
  });

  test('a visit with nothing but its time is still a visit: every value null', async () => {
    await post('bk-consult', { visit: BARE });
    expect(lastCreate().attribution).toEqual({ v: 1, visit_id: 37, visited_at: expect.any(String), host: null, src: null, utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null });
  });

  test('a visit a minute inside the bound is taken', async () => {
    await post('bk-consult', { visit: EDGE });
    expect(lastCreate().attribution).toMatchObject({ visit_id: 36, src: 'edge', ad: 'facebook', host: null });
  });

  test('the same token on the view it does NOT belong to names nothing there', async () => {
    await post('other', { visit: GOOD });
    expect(lastCreate().attribution).toBeNull();
    expect(visitReads(db)[0][2]).toEqual([GOOD, 'booking', 8, 24]);
    await post('other', { visit: OTHERS });
    expect(lastCreate().attribution).toMatchObject({ visit_id: 32, src: 'elsewhere' });
  });
});

describe('a value that is not a token is ignored — never an error, and never bound', () => {
  const NOT_TOKENS = [
    ['absent', undefined], ['null', null], ['an empty string', ''], ['a number', 31], ['zero', 0], ['true', true],
    ['an array holding the token', [GOOD]], ['an array of a number (mysql2 would write it bare)', [0]], ['an empty array', []],
    ['an object', { token: GOOD }], ['an object with toString', { toString: 'x' }],
    ['21 characters', GOOD.slice(1)], ['23 characters', GOOD + 'A'], ['a space in front', ' ' + GOOD.slice(1)], ['a line break at the end', GOOD.slice(1) + '\n'],
    ['a hyphen (the legacy base64url alphabet)', GOOD.slice(0, 21) + '-'], ['an underscore', GOOD.slice(0, 21) + '_'], ['32 hex (a legacy token)', 'a'.repeat(32)],
    ['a percent sign', GOOD.slice(0, 21) + '%'], ['a quote', GOOD.slice(0, 21) + "'"], ['a non-ASCII letter', GOOD.slice(0, 21) + '\u00e9'],
    ['a very long text', 'A'.repeat(5000)],
  ];
  test.each(NOT_TOKENS)('%s: the booking is made, attribution null, page_visits never read', async (_name, visit) => {
    const r = await post('bk-consult', { visit });
    expect(r.status).toBe(200);
    expect(apptService.createAppt).toHaveBeenCalledTimes(1);
    expect(lastCreate().attribution).toBeNull();
    expect(visitReads(db)).toEqual([]);
  });
});

describe('a token that names no usable visit is the same as none', () => {
  test.each([
    ['unknown', UNKNOWN], ['another view\'s', OTHERS], ['older than a day', STALE], ['already taken by a booking', TAKEN], ['another kind of page with the same target id', LANDING],
  ])('%s: one read, attribution null, the booking made', async (_name, visit) => {
    const r = await post('bk-consult', { visit });
    expect(r.status).toBe(200);
    expect(lastCreate().attribution).toBeNull();
    expect(visitReads(db)).toHaveLength(1);
    expect(visitReads(db)[0][2]).toEqual([visit, 'booking', 7, 24]);
  });

  test.each([
    ['the table is absent', Object.assign(new Error("Table 'x.page_visits' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' })],
    ['the connection died', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
    ['a thrown value that is no Error', 'boom'],
  ])('the read fails — %s: the booking is made without one, nothing is alerted, the visitor sees the ordinary answer', async (_name, failure) => {
    db = makeWorld({ failVisitRead: failure });
    const good = await post('bk-consult', { visit: GOOD });
    expect(good.status).toBe(200);
    expect(lastCreate().attribution).toBeNull();
    expect(alert).not.toHaveBeenCalled();
    db = makeWorld();
    const plain = await post('bk-consult');
    expect(good.text).toBe(plain.text);
  });

  test('a row whose id is not a whole number is no visit', async () => {
    for (const id of ['x', 0, -1, null, 1.5]) {
      db = makeWorld({ visits: [{ id, token: GOOD, kind: 'booking', target_id: 7, appt_id: null, visited_at: new Date(), host: null, src: 's', utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null }] });
      await post('bk-consult', { visit: GOOD });
      expect([String(id), lastCreate().attribution]).toEqual([String(id), null]);
    }
  });
});

describe('no oracle on tokens', () => {
  const CASES = [
    ['absent', undefined], ['an array', [GOOD]], ['an object', { a: 1 }], ['a number', 7], ['wrong shape', 'short'],
    ['unknown', UNKNOWN], ['another view\'s', OTHERS], ['stale', STALE], ['taken', TAKEN], ['good', GOOD],
  ];

  test('the status, the body and the headers that vary are byte for byte the same for every kind of `visit`', async () => {
    const answers = [];
    for (const [name, visit] of CASES) {
      db = makeWorld();
      const r = await post('bk-consult', { visit });
      answers.push([name, r.status, r.text, r.cacheControl, r.type]);
    }
    const [, status, text, cc, type] = answers[0];
    expect(status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ success: true, thankyou_html: '<p>Booked.</p>' });
    for (const a of answers) expect(a).toEqual([a[0], status, text, cc, type]);
    expect(text).not.toMatch(/visit|attribution/i);
  });

  test('everything else createAppt receives is the same for every kind of `visit`', async () => {
    const seen = [];
    for (const [name, visit] of CASES) {
      db = makeWorld();
      await post('bk-consult', { visit, note: 'call after five', src: 'radio' });
      seen.push([name, rest(lastCreate())]);
    }
    for (const [name, args] of seen) expect([name, args]).toEqual([name, seen[0][1]]);
    expect(Object.keys(lastCreate())).toContain('attribution');
  });

  test('the refusals do not differ either: a slot that is gone answers 409 with and without a good token', async () => {
    getSlots.mockImplementation(async () => ({ 1: [] }));
    const a = await post('bk-consult');
    const b = await post('bk-consult', { visit: GOOD });
    expect([a.status, b.status, a.text]).toEqual([409, 409, b.text]);
    expect(apptService.createAppt).not.toHaveBeenCalled();
  });

  test('a request that books nothing never reads page_visits: the honeypot, a form filled too fast, a bad signature, a bad start', async () => {
    const now = Date.now();
    const drops = [
      [{ website: 'http://spam.example' }, 200],
      [{ ts: now, sig: signTs(now) }, 200],
      [{ sig: 'f'.repeat(64) }, 400],
      [{ start: 'tomorrow' }, 400],
    ];
    for (const [extra, status] of drops) {
      const r = await post('bk-consult', { visit: GOOD, ...extra });
      expect([JSON.stringify(Object.keys(extra)), r.status]).toEqual([JSON.stringify(Object.keys(extra)), status]);
    }
    expect(apptService.createAppt).not.toHaveBeenCalled();
    expect(visitReads(db)).toEqual([]);
  });

  test('an unknown view: 404 with and without a token, and no read', async () => {
    const a = await post('nope');
    const b = await post('nope', { visit: GOOD });
    expect([a.status, b.status, a.text]).toEqual([404, 404, b.text]);
    expect(visitReads(db)).toEqual([]);
  });
});

describe('findBookingVisit on its own', () => {
  const q = (rows) => ({ query: jest.fn(async () => [rows]) });

  test('a view id that is not a positive whole number names no view: no read', async () => {
    for (const viewId of [0, -1, 1.5, 'x', '', ' 7', '7 ', '-7', '7.0', '1e1', null, undefined, NaN, Infinity, true, [7], ['7'], {}]) {
      const d = q([{ id: 31 }]);
      expect([String(viewId), await pageVisits.findBookingVisit(d, { token: GOOD, viewId })]).toEqual([String(viewId), null]);
      expect(d.query).not.toHaveBeenCalled();
    }
  });

  test('a view id as digits (how a row may hand it over) is the number', async () => {
    const d = q([{ id: '31', visited_at: '2026-12-29T01:02:03Z', host: '', src: 'x', utm_source: null, utm_medium: undefined, utm_campaign: 5, ref_host: ['a'], ad: {} }]);
    const got = await pageVisits.findBookingVisit(d, { token: GOOD, viewId: '7' });
    expect(d.query.mock.calls[0][1]).toEqual([GOOD, 'booking', 7, 24]);
    // a value that is not non-empty text is null, never passed on as it came
    expect(got).toEqual({ v: 1, visit_id: 31, visited_at: '2026-12-29T01:02:03Z', host: null, src: 'x', utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null });
  });

  test('it never throws: a database that rejects, one that answers nonsense', async () => {
    await expect(pageVisits.findBookingVisit({ query: async () => { throw new Error('down'); } }, { token: GOOD, viewId: 7 })).resolves.toBeNull();
    await expect(pageVisits.findBookingVisit({ query: async () => null }, { token: GOOD, viewId: 7 })).resolves.toBeNull();
    await expect(pageVisits.findBookingVisit({ query: async () => [[]] }, { token: GOOD, viewId: 7 })).resolves.toBeNull();
    await expect(pageVisits.findBookingVisit(null, { token: GOOD, viewId: 7 })).resolves.toBeNull();
  });
});
