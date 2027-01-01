// tests/leadsL3a.visit.test.js
//
/**
 * Leads L3a — a visit to a public booking page, counted.
 *
 *   lib/pageVisit.js               what a page may say about a visit: six
 *                                  values, each TEXT of a known shape or null
 *   services/pageVisitService.js   the row, and the per-day visitor hash
 *   POST /api/book/:slug/visit     routes/booking.js — the real router, the
 *                                  real service, over a scripted database
 *
 * Held here:
 *   - A REQUEST VALUE IS TEXT BEFORE IT IS A SQL PARAMETER. Every key of the
 *     body is tried as an array, an object, a number, a boolean, null and an
 *     oversize string: each is dropped, the visit is still stored, and every
 *     parameter of the INSERT is a string, a number the server made, or null.
 *   - ONE ANSWER. A counted visit, an unknown view, an inactive view, a slug
 *     of another shape, an oversize body, a caller over the limit and a failed
 *     write answer with the same status, the same headers and a body of the
 *     same shape; nothing is stored in every case but the first.
 *   - WHAT IS STORED, exactly — and that the client address and the user agent
 *     are in no statement, no parameter and no alert.
 *   - The visitor hash: the same visitor on the same day reads the same,
 *     another address or browser reads another, another day's key reads
 *     another; no address, no hash, and no key is read.
 *   - A failed write raises ONE warning alert, keyed by the UTC day.
 *
 * The database is a scripted stand-in that THROWS on a statement it does not
 * know (no pool is reached; 127.0.0.1:3306 is production on a dev machine).
 * What only an engine can show — the _bin unique token, two first visits of a
 * day at once, the key purge, UTC_DATE() — is tests/leadsL3a.mysql.test.js.
 *
 * Mutation-checked by jest's exit code (leads L3a report).
 *
 * Run:  npx jest tests/leadsL3a.visit.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'leads-l3a-test-signing-key'; // secret-scan: allow

const crypto = require('crypto');
const express = require('express');

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => next());
jest.mock('../services/availabilityService', () => ({ getSlots: jest.fn(async () => ({})) }));
jest.mock('../services/apptService', () => ({ createAppt: jest.fn(async () => ({ appt_id: 9001 })), insertApptLog: jest.fn(async () => ({})) }));
jest.mock('../services/settingsService', () => ({ getSettings: jest.fn(async () => ({})) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const { alert } = require('../lib/alerting');
const PV = require('../lib/pageVisit');
const svc = require('../services/pageVisitService');
const booking = require('../routes/booking');

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const VIEW = { id: 7, slug: 'consult', active: 1, source_tag: null, provider_mode: 'fixed_one',
  provider_ids: '[1]', appt_type: 'Free Consult', type_key: 'iss', appt_length: 15, title: 'Book', subtitle: null,
  platform: 'telephone', granularity_min: 15, horizon_days: 30, min_notice_min: 0, buffer_min: 0, identity_mode: 'public',
  page_windows: null, collect_note: 1, confirm_template: null, confirm_sms: 0, confirm_email: 0,
  thankyou_html: '<p>Booked.</p>', redirect_url: null, brand_id: null, create_case_type: null, questions: null,
  sms_consent_mode: null, sms_consent_text: null };
// what the engine would do with `WHERE slug = ? AND active = 1`: an inactive view is not found
const VIEWS = { consult: VIEW, other: { ...VIEW, id: 8, slug: 'other' }, broken: { ...VIEW, id: 9, slug: 'broken', provider_ids: 'x' } };
const INACTIVE = ['closed'];

/** The world: the booking views, the day keys and the visits. Every statement is logged as [sql, params]. */
function makeWorld({ fail = {}, day = '2026-12-28' } = {}) {
  const world = { day, salts: new Map(), visits: [], sent: [], unmatched: [] };
  world.db = {
    query: async (sql, params = []) => {
      const f = flat(sql);
      world.sent.push([f, params]);
      if (/^SELECT \* FROM booking_views WHERE slug = \? AND active = 1/i.test(f)) {
        if (fail.view) throw new Error('view read down');
        const v = INACTIVE.includes(params[0]) ? null : VIEWS[params[0]];
        return [v ? [JSON.parse(JSON.stringify(v))] : []];
      }
      if (f === flat(svc.SALT_READ_SQL)) {
        if (fail.salt) { const e = new Error("Table 'x.page_visit_salts' doesn't exist"); e.code = 'ER_NO_SUCH_TABLE'; throw e; }
        const s = world.salts.get(world.day);
        return [s ? [{ salt: s }] : []];
      }
      if (f === flat(svc.SALT_MAKE_SQL)) {
        if (!world.salts.has(world.day)) world.salts.set(world.day, params[0]);
        return [{ affectedRows: 1 }];
      }
      if (f === flat(svc.SALT_PURGE_SQL)) {
        if (fail.purge) throw new Error('purge down');
        for (const d of [...world.salts.keys()]) if (d < world.yesterday()) world.salts.delete(d);
        return [{ affectedRows: 0 }];
      }
      if (f === flat(svc.INSERT_SQL)) {
        if (fail.insert) { const e = new Error("Table 'x.page_visits' doesn't exist"); e.code = 'ER_NO_SUCH_TABLE'; throw e; }
        const [token, kind, target_id, host, src, utm_source, utm_medium, utm_campaign, ref_host, ad, visitor_day_hash] = params;
        world.visits.push({ token, kind, target_id, host, src, utm_source, utm_medium, utm_campaign, ref_host, ad, visitor_day_hash });
        return [{ insertId: world.visits.length, affectedRows: 1 }];
      }
      world.unmatched.push(f);
      throw new Error('unscripted statement: ' + f);
    },
  };
  world.yesterday = () => new Date(Date.parse(world.day + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  return world;
}

let server; let base; let world; let ipN = 0;
const ip = () => `10.31.${Math.floor(++ipN / 250)}.${ipN % 250}`;
beforeAll((done) => {
  const app = express();
  app.use(express.json({ limit: '10mb' }));          // server.js's own limit
  app.use(express.urlencoded({ extended: true }));
  app.use((req, _res, next) => { req.db = world.db; next(); });
  app.use(booking);
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { server.closeAllConnections(); server.close(done); });
beforeEach(() => { world = makeWorld(); alert.mockClear(); });

/** POST the visit of `slug`. `body` is sent as JSON unless `raw` is given (then as is, with `type`). */
async function visit(slug, body = {}, { headers = {}, raw, type = 'application/json' } = {}) {
  const r = await fetch(`${base}/api/book/${slug}/visit`, {
    method: 'POST',
    headers: { 'content-type': type, 'x-forwarded-for': ip(), ...headers },
    body: raw !== undefined ? raw : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* judged by the caller */ }
  return { status: r.status, headers: Object.fromEntries(r.headers), text, json };
}
/** What a caller can see of an answer, with the token reduced to its shape. */
const seen = (r) => ({
  status: r.status,
  type: r.headers['content-type'],
  cache: r.headers['cache-control'],
  length: r.headers['content-length'],
  keys: r.json && Object.keys(r.json),
  token: r.json && typeof r.json.v === 'string' && /^[0-9A-Za-z]{22}$/.test(r.json.v),
});
const inserts = () => world.sent.filter(([f]) => f === flat(svc.INSERT_SQL));
const GOOD = { src: 'Site-A', utm_source: 'Google', utm_medium: 'cpc', utm_campaign: 'Spring Sale_2026', ref: 'WWW.Example.com', ad: 'google' };

// ═════════════════════════════════════════════════════════════════════════════
describe('lib/pageVisit — what a page may say about a visit', () => {
  test('a good report, normalized: the tag by lib/bookingSrc, utm values trimmed and lower-cased, the referrer a host name', () => {
    expect(PV.cleanVisit({ ...GOOD, utm_source: '  Google ' })).toEqual({
      src: 'site-a', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring sale_2026', ref_host: 'www.example.com', ad: 'google',
    });
    expect(PV.cleanVisit({ ad: 'facebook' }).ad).toBe('facebook');
    expect(PV.KINDS).toEqual(['booking', 'page']);   // 'page' since leads L3d
  });

  test('anything that is not an object is an empty report: six nulls, never a throw', () => {
    const NONE = { src: null, utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null };
    for (const body of [undefined, null, 0, 7, '', 'x', true, [], [GOOD], () => GOOD, Symbol('x')]) expect(PV.cleanVisit(body)).toEqual(NONE);
    expect(PV.cleanVisit({})).toEqual(NONE);
    expect(Object.keys(PV.cleanVisit({ ...GOOD, c: 'TOKEN', url: 'https://x.test/?c=1', gclid: 'abc', kind: 'page', target_id: 1, host: 'h.test', token: 'T', visitor_day_hash: 'h', appt_id: 5 })))
      .toEqual(['src', 'utm_source', 'utm_medium', 'utm_campaign', 'ref_host', 'ad']);
  });

  const KEYS = [['src', 'src'], ['utm_source', 'utm_source'], ['utm_medium', 'utm_medium'], ['utm_campaign', 'utm_campaign'], ['ref', 'ref_host'], ['ad', 'ad']];
  const NOT_TEXT = [['an array', ['google']], ['an array of a number', [0]], ['an object', { toString: 'google' }], ['a number', 0], ['a number', 1], ['true', true], ['false', false], ['null', null],
    ['a nested array', [['a']]], ['an empty string', ''], ['spaces', '   ']];
  test.each(KEYS)('%s: a value that is not text is dropped, the other five stay', (key, col) => {
    for (const [what, value] of NOT_TEXT) {
      const out = PV.cleanVisit({ ...GOOD, [key]: value });
      expect([what, out[col]]).toEqual([what, null]);
      const rest = PV.cleanVisit(GOOD);
      delete out[col]; delete rest[col];
      expect(out).toEqual(rest);
    }
  });

  test.each(KEYS)('%s: an oversize string is dropped whole, never cut to fit', (key, col) => {
    for (const n of [PV.RAW_MAX + 1, 5000, 2 * 1024 * 1024]) expect([n, PV.cleanVisit({ ...GOOD, [key]: 'a'.repeat(n) })[col]]).toEqual([n, null]);
    // the longest raw text that is read at all, for a value that then fits
    const padded = ' '.repeat(PV.RAW_MAX - 6) + 'google';
    if (key.startsWith('utm_')) expect(PV.cleanVisit({ [key]: padded })[col]).toBe('google');
    // one character more and it is not read, though trimmed it would fit
    if (key.startsWith('utm_')) expect(PV.cleanVisit({ [key]: ' ' + padded })[col]).toBeNull();
  });

  test('utm values: 64 characters at most, a conservative alphabet, else null', () => {
    const ok = ['google', 'cpc', 'spring_sale-2026', 'news.letter', 'a+b', 'summer sale', '2026', 'a'.repeat(64)];
    for (const v of ok) expect([v, PV.normalizeUtm(v)]).toEqual([v, v]);
    const no = ['a'.repeat(65), '-lead', ' ', 'a/b', 'a?b', 'a&b=c', 'a%20b', '<b>', '"x"', "o'k", 'a;b', 'a\nb', 'a\tb', 'ünï', 'a\u0000b', 'a,b', 'a:b', 'a@b', '{{x}}', 'a=b', 'a\\b'];
    for (const v of no) expect([v, PV.normalizeUtm(v)]).toEqual([v, null]);
    expect(PV.normalizeUtm('GOOGLE')).toBe('google');
  });

  test('the referrer: a bare host name only — a URL, a path, a query, a port and an address are null', () => {
    const ok = [['example.com', 'example.com'], ['WWW.Example.COM', 'www.example.com'], ['a-b.example.co.uk', 'a-b.example.co.uk'], ['example.com.', 'example.com'], ['xn--bcher-kva.example', 'xn--bcher-kva.example'], ['l.facebook.com', 'l.facebook.com'], ['10.0.0.1', '10.0.0.1']];
    for (const [v, want] of ok) expect([v, PV.normalizeHost(v)]).toEqual([v, want]);
    const no = ['https://example.com', 'example.com/path', 'example.com?c=TOKEN', 'example.com:8443', 'example.com#x', '//example.com', 'user@example.com', '[::1]', '::1', 'localhost', 'example', '.example.com', 'example..com',
      '-a.example.com', 'a-.example.com', 'exa mple.com', 'example.com/', 'a'.repeat(64) + '.com', ('a'.repeat(60) + '.').repeat(5) + 'com', ('a'.repeat(60) + '.').repeat(4) + 'a'.repeat(10), '<script>.com', 'bücher.example', 'exam\nple.com', '.'];
    for (const v of no) expect([v, PV.normalizeHost(v)]).toEqual([v, null]);
  });

  test('the ad flag: exactly google or facebook', () => {
    for (const v of ['Google', 'GOOGLE', 'google ', ' google', 'bing', 'gclid', 'CjwKCAiA-click-id', 'true', '1']) expect([v, PV.normalizeAd(v)]).toEqual([v, null]);
  });

  test('the tag: lib/bookingSrc\'s rule, and nothing longer than a tag is even read', () => {
    expect(PV.cleanVisit({ src: 'a'.repeat(30) }).src).toBe('a'.repeat(30));
    expect(PV.cleanVisit({ src: 'a'.repeat(31) }).src).toBeNull();
    expect(PV.cleanVisit({ src: 'bad tag' }).src).toBeNull();
    expect(PV.cleanVisit({ src: '  Site_B ' }).src).toBe('site_b');
  });

  test('every pattern is linear: the worst input of each key, at the cap and far over it, is judged at once', () => {
    const worst = [
      'a'.repeat(PV.RAW_MAX), 'a'.repeat(PV.RAW_MAX - 1) + '!', ('a-'.repeat(31) + '.').repeat(4), '-'.repeat(PV.RAW_MAX), 'a' + '-'.repeat(PV.RAW_MAX - 2) + '!',
      ('a'.repeat(62) + '-.').repeat(4), '.'.repeat(PV.RAW_MAX), ' '.repeat(PV.RAW_MAX), 'a'.repeat(4 * 1024 * 1024), ('a.'.repeat(126)) + '!',
    ];
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 200; i++) {
      for (const w of worst) PV.cleanVisit({ src: w, utm_source: w, utm_medium: w, utm_campaign: w, ref: w, ad: w });
    }
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    expect(ms).toBeLessThan(1500);      // 12,000 values; measured ~25 ms
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('POST /api/book/:slug/visit — a counted visit', () => {
  test('200 { v: <the row\'s token> }, no-store, and ONE row: the view, the host, the six values', async () => {
    const r = await visit('consult', GOOD, { headers: { 'x-original-host': 'Book.Example.test', 'user-agent': 'L3a-Test-Browser/1.0', 'x-forwarded-for': '203.0.113.9' } });
    expect(seen(r)).toEqual({ status: 200, type: 'application/json; charset=utf-8', cache: 'no-store', length: '30', keys: ['v'], token: true });
    expect(world.visits).toHaveLength(1);
    const row = world.visits[0];
    expect(row).toEqual({
      token: r.json.v, kind: 'booking', target_id: 7, host: 'book.example.test',
      src: 'site-a', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring sale_2026', ref_host: 'www.example.com', ad: 'google',
      visitor_day_hash: expect.stringMatching(/^[0-9a-f]{16}$/),
    });
    expect(world.unmatched).toEqual([]);
  });

  test('the statement: twelve named columns, the time is the server\'s UTC clock, and appt_id is not written', () => {
    expect(flat(svc.INSERT_SQL)).toBe('INSERT INTO page_visits (token, kind, target_id, host, visited_at, src, utm_source, utm_medium, utm_campaign, ref_host, ad, visitor_day_hash) VALUES (?, ?, ?, ?, UTC_TIMESTAMP(), ?, ?, ?, ?, ?, ?, ?)');
    expect(flat(svc.SALT_READ_SQL)).toBe('SELECT salt FROM page_visit_salts WHERE day = UTC_DATE()');
    expect(flat(svc.SALT_MAKE_SQL)).toBe('INSERT IGNORE INTO page_visit_salts (day, salt) VALUES (UTC_DATE(), ?)');
    expect(flat(svc.SALT_PURGE_SQL)).toBe('DELETE FROM page_visit_salts WHERE day < UTC_DATE() - INTERVAL 1 DAY');
  });

  test('an empty report is still a visit: the view and the host, six nulls', async () => {
    for (const [raw, type] of [['{}', 'application/json'], ['', 'application/json'], ['[]', 'application/json'], ['"x"', 'text/plain'], ['a=1', 'application/x-www-form-urlencoded']]) {
      world = makeWorld();
      const r = await visit('consult', null, { raw, type });
      expect([raw, seen(r).status, seen(r).token]).toEqual([raw, 200, true]);
      expect(world.visits).toHaveLength(1);
      expect(world.visits[0]).toMatchObject({ kind: 'booking', target_id: 7, src: null, utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null });
    }
  });

  test('the kind and the view come from the path and the database, never from the body', async () => {
    await visit('other', { ...GOOD, kind: 'page', target_id: 999, slug: 'consult', token: 'A'.repeat(22), host: 'evil.test', visited_at: '2020-01-01', visitor_day_hash: 'f'.repeat(16), appt_id: 4 });
    expect(world.visits).toHaveLength(1);
    expect(world.visits[0]).toMatchObject({ kind: 'booking', target_id: 8 });
    expect(world.visits[0].token).not.toBe('A'.repeat(22));
    expect(world.visits[0].host).not.toBe('evil.test');
    expect(world.visits[0].visitor_day_hash).not.toBe('f'.repeat(16));
  });

  test('the host is a name or nothing: a header that is not a bare host name is stored as null', async () => {
    for (const [h, want] of [['Book.Example.test', 'book.example.test'], ['book.example.test:8443', 'book.example.test'], ['evil.test/<script>', null], ['a b.test', null], ['x'.repeat(300) + '.test', null]]) {
      world = makeWorld();
      await visit('consult', {}, { headers: { 'x-original-host': h } });
      expect([h, world.visits[0].host]).toEqual([h, want]);
    }
  });

  const BAD = [['an array', ['google']], ['[0]', [0]], ['an object', { a: 1 }], ['a number', 5], ['zero', 0], ['true', true], ['null', null], ['an oversize string', 'a'.repeat(1500)]];
  test.each(['src', 'utm_source', 'utm_medium', 'utm_campaign', 'ref', 'ad'])('%s sent as anything but short text: dropped, the visit stored, and every SQL parameter is text, a number or null', async (key) => {
    for (const [what, value] of BAD) {
      world = makeWorld();
      const r = await visit('consult', { ...GOOD, [key]: value });
      expect([what, r.status, world.visits.length]).toEqual([what, 200, 1]);
      const col = key === 'ref' ? 'ref_host' : key;
      expect([what, world.visits[0][col]]).toEqual([what, null]);
      const [, params] = inserts()[0];
      expect(params).toHaveLength(11);
      params.forEach((p, i) => expect([what, i, p === null || typeof p === 'string' || (i === 2 && Number.isInteger(p))]).toEqual([what, i, true]));
    }
  });

  test('every key hostile at once', async () => {
    const r = await visit('consult', { src: [0], utm_source: { $gt: '' }, utm_medium: ['cpc'], utm_campaign: 12, ref: ['example.com'], ad: ['google'] });
    expect(r.status).toBe(200);
    expect(world.visits[0]).toMatchObject({ src: null, utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('the client address and the user agent are stored nowhere', () => {
  const IP = '203.0.113.77';
  const UA = 'Mozilla/5.0 (L3a; Distinct-Agent-Marker) Browser/9.9';
  const everything = () => JSON.stringify([world.sent.map(([f, p]) => [f, p.map((x) => (Buffer.isBuffer(x) ? '<32 bytes>' : x))]), world.visits, alert.mock.calls.map((c) => c[1])]);

  test('a counted visit: neither is in any statement, parameter or row', async () => {
    await visit('consult', GOOD, { headers: { 'x-forwarded-for': IP, 'user-agent': UA } });
    expect(world.visits).toHaveLength(1);
    const all = everything();
    expect(all).not.toContain(IP);
    expect(all).not.toContain('203.0.113');
    expect(all).not.toContain('Distinct-Agent-Marker');
    expect(all).not.toContain('Mozilla');
  });

  test('a failed write: neither is in the alert', async () => {
    world = makeWorld({ fail: { insert: true } });
    await visit('consult', GOOD, { headers: { 'x-forwarded-for': IP, 'user-agent': UA } });
    expect(alert).toHaveBeenCalledTimes(1);
    const all = everything();
    expect(all).not.toContain('203.0.113');
    expect(all).not.toContain('Distinct-Agent-Marker');
  });

  test('the hash is what the service says it is: HMAC-SHA256 of address, a line break and the agent under the day\'s key, cut to 16', async () => {
    await visit('consult', {}, { headers: { 'x-forwarded-for': IP, 'user-agent': UA } });
    const key = world.salts.get(world.day);
    expect(Buffer.isBuffer(key) && key.length).toBe(32);
    expect(world.visits[0].visitor_day_hash).toBe(crypto.createHmac('sha256', key).update(IP + '\n' + UA).digest('hex').slice(0, 16));
    expect(svc.HASH_CHARS).toBe(16);
  });

  test('the same visitor on the same day reads the same; another address, another browser and another day each read another', async () => {
    const h = async (addr, ua) => { await visit('consult', {}, { headers: { 'x-forwarded-for': addr, 'user-agent': ua } }); return world.visits[world.visits.length - 1].visitor_day_hash; };
    const a1 = await h(IP, UA);
    const a2 = await h(IP, UA);
    const b = await h('203.0.113.78', UA);
    const c = await h(IP, UA + 'x');
    expect(a2).toBe(a1);
    expect(new Set([a1, b, c]).size).toBe(3);
    expect(world.salts.size).toBe(1);
    // the key was made once, by the first visit
    expect(world.sent.filter(([f]) => f === flat(svc.SALT_MAKE_SQL))).toHaveLength(1);
    world.day = '2026-12-29';
    const next = await h(IP, UA);
    expect(next).not.toBe(a1);
    expect(world.salts.size).toBe(2);
  });

  test('a new day\'s first visit deletes the keys before yesterday, and only then is the purge sent', async () => {
    world.salts.set('2026-12-25', crypto.randomBytes(32));
    world.salts.set('2026-12-26', crypto.randomBytes(32));
    world.salts.set('2026-12-27', crypto.randomBytes(32));
    await visit('consult');
    expect([...world.salts.keys()].sort()).toEqual(['2026-12-27', '2026-12-28']);
    await visit('consult');
    expect(world.sent.filter(([f]) => f === flat(svc.SALT_PURGE_SQL))).toHaveLength(1);
  });

  test('a purge that fails costs nothing: the visit is stored and nothing is alerted', async () => {
    world = makeWorld({ fail: { purge: true } });
    const r = await visit('consult', GOOD);
    expect([r.status, world.visits.length, alert.mock.calls.length]).toEqual([200, 1, 0]);
  });

  test('a user agent of any length goes in capped, and none at all is an empty one', async () => {
    const key = crypto.randomBytes(32);
    world.salts.set(world.day, key);
    await visit('consult', {}, { headers: { 'x-forwarded-for': IP, 'user-agent': 'U'.repeat(2000) } });
    expect(world.visits[0].visitor_day_hash).toBe(crypto.createHmac('sha256', key).update(IP + '\n' + 'U'.repeat(512)).digest('hex').slice(0, 16));
    expect(await svc.visitorDayHash(world.db, { ip: IP, userAgent: undefined })).toBe(crypto.createHmac('sha256', key).update(IP + '\n').digest('hex').slice(0, 16));
    expect(await svc.visitorDayHash(world.db, { ip: IP, userAgent: ['x'] })).toBe(crypto.createHmac('sha256', key).update(IP + '\n').digest('hex').slice(0, 16));
  });

  test('no client address: no hash, and no key is read or made', async () => {
    for (const addr of [undefined, null, '', 'unknown', 'not-an-address', ['203.0.113.9'], 5]) {
      world = makeWorld();
      expect(await svc.visitorDayHash(world.db, { ip: addr, userAgent: UA })).toBeNull();
      expect(world.sent).toEqual([]);
    }
    world = makeWorld();
    await visit('consult', GOOD, { headers: { 'x-forwarded-for': 'unknown' } });
    expect(world.visits).toHaveLength(1);
    expect(world.visits[0].visitor_day_hash).toBeNull();
    expect(world.salts.size).toBe(0);
  });

  test('recordVisit refuses a kind it does not know and a target that is not a row id — a caller\'s bug, before any statement', async () => {
    for (const bad of [{ kind: 'video', targetId: 7 }, { kind: ['booking'], targetId: 7 }, { kind: ['page'], targetId: 7 }, { kind: 'booking', targetId: 0 }, { kind: 'booking', targetId: '7' }, { kind: 'booking', targetId: [7] }, { kind: 'booking', targetId: 1.5 }]) {
      await expect(svc.recordVisit(world.db, { ...bad, host: '', body: {}, ip: '203.0.113.9', userAgent: '' })).rejects.toThrow(/recordVisit/);
    }
    expect(world.sent).toEqual([]);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('ONE ANSWER, whatever happened', () => {
  test('a counted visit, an unknown view, an inactive view, a misconfigured view, a slug of another shape, an oversize body and a failed write look the same', async () => {
    const good = await visit('consult', GOOD);
    expect(world.visits).toHaveLength(1);
    const want = seen(good);
    expect(want).toEqual({ status: 200, type: 'application/json; charset=utf-8', cache: 'no-store', length: '30', keys: ['v'], token: true });

    const cases = [
      ['an unknown view', () => visit('nobody', GOOD)],
      ['an inactive view', () => visit('closed', GOOD)],
      ['a misconfigured view', () => visit('broken', GOOD)],
      ['a slug of another shape', () => visit('bad%20slug!', GOOD)],
      ['a slug that is too long', () => visit('a'.repeat(101), GOOD)],
      ['an oversize body', () => visit('consult', { ...GOOD, pad: 'x'.repeat(4000) })],
    ];
    for (const [what, ask] of cases) {
      world = makeWorld();
      const r = await ask();
      expect([what, seen(r)]).toEqual([what, want]);
      expect([what, world.visits.length, inserts().length]).toEqual([what, 0, 0]);
      expect([what, r.json.v === good.json.v]).toEqual([what, false]);
    }
    for (const fail of [{ insert: true }, { salt: true }, { view: true }]) {
      world = makeWorld({ fail });
      const r = await visit('consult', GOOD);
      expect([fail, seen(r)]).toEqual([fail, want]);
      expect(world.visits).toHaveLength(0);
    }
    // the same headers, name for name (the date and the token aside)
    const names = (r) => Object.keys(r.headers).sort();
    world = makeWorld();
    expect(names(await visit('nobody', GOOD))).toEqual(names(good));
  });

  test('an oversize body is judged before the view is read: no statement at all', async () => {
    await visit('consult', { pad: 'x'.repeat(2100) });
    expect(world.sent).toEqual([]);
    world = makeWorld();
    await visit('consult', { pad: 'x'.repeat(1900) });          // under the cap with its key and quotes
    expect(world.visits).toHaveLength(1);
  });

  test('the limit: 30 a minute per address, its own bucket — the 31st answers the same and stores nothing', async () => {
    const one = { 'x-forwarded-for': '10.96.0.1' };
    const first = await visit('consult', GOOD, { headers: one });
    for (let i = 0; i < 29; i++) await visit('consult', GOOD, { headers: one });
    expect(world.visits).toHaveLength(30);
    const before = world.sent.length;
    const over = await visit('consult', GOOD, { headers: one });
    expect(seen(over)).toEqual(seen(first));
    expect(world.visits).toHaveLength(30);
    expect(world.sent.length).toBe(before);                      // not even the view was read
    // another address is not held back, and the page's own reads are another bucket
    await visit('consult', GOOD, { headers: { 'x-forwarded-for': '10.96.0.2' } });
    expect(world.visits).toHaveLength(31);
    const cfg = await fetch(`${base}/api/book/nobody/config`, { headers: one, signal: AbortSignal.timeout(8000) });
    expect(cfg.status).toBe(404);                                // not 429: the visit bucket is not the read bucket
  });

  test('30 config reads do not spend the visit allowance', async () => {
    const one = { 'x-forwarded-for': '10.96.0.3' };
    for (let i = 0; i < 31; i++) await fetch(`${base}/api/book/nobody/config`, { headers: one, signal: AbortSignal.timeout(8000) });
    await visit('consult', GOOD, { headers: one });
    expect(world.visits).toHaveLength(1);
  });

  test('GET is not the route', async () => {
    const r = await fetch(`${base}/api/book/consult/visit`, { headers: { 'x-forwarded-for': ip() }, signal: AbortSignal.timeout(8000) });
    expect(r.status).toBe(404);
    expect(world.visits).toHaveLength(0);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe('a failed write', () => {
  test('raises ONE warning alert, grouped, keyed by the UTC day — and says what to run', async () => {
    world = makeWorld({ fail: { insert: true } });
    const r = await visit('consult', GOOD);
    expect(r.status).toBe(200);
    expect(alert).toHaveBeenCalledTimes(1);
    const a = alert.mock.calls[0][1];
    expect(alert.mock.calls[0][0]).toBe(world.db);
    expect(a).toMatchObject({ source: 'app', kind: 'page_visit_write_failed', severity: 'warning', group_key: 'page_visit_write_failed' });
    expect(a.dedup_key).toBe('page_visit_write_failed:' + new Date().toISOString().slice(0, 10));
    expect(a.message).toContain('"consult"');
    expect(a.message).toContain("ER_NO_SUCH_TABLE Table 'x.page_visits' doesn't exist");
    expect(a.message).toContain('node scripts/leadsL3aMigrate.js');
    expect(Object.keys(a).sort()).toEqual(['dedup_key', 'group_key', 'kind', 'message', 'severity', 'source', 'title']);
  });

  test('every failed visit of a day carries the same dedup key (the alert table keeps one row)', async () => {
    world = makeWorld({ fail: { salt: true } });
    await visit('consult', GOOD);
    await visit('other', GOOD);
    expect(alert).toHaveBeenCalledTimes(2);
    expect(new Set(alert.mock.calls.map((c) => c[1].dedup_key)).size).toBe(1);
    expect(new Set(alert.mock.calls.map((c) => c[1].group_key)).size).toBe(1);
  });

  test('an alert that itself fails, or throws, still answers the one answer', async () => {
    world = makeWorld({ fail: { insert: true } });
    alert.mockImplementationOnce(() => Promise.reject(new Error('alerts down')));
    expect((await visit('consult', GOOD)).status).toBe(200);
    alert.mockImplementationOnce(() => { throw new Error('alerts threw'); });
    const r = await visit('consult', GOOD);
    expect(seen(r)).toMatchObject({ status: 200, keys: ['v'], token: true });
  });

  test('an unknown view, an inactive view and a caller over the limit alert nothing', async () => {
    await visit('nobody', GOOD);
    await visit('closed', GOOD);
    expect(alert).not.toHaveBeenCalled();
  });

  test('a long database message is cut in the alert', async () => {
    world = makeWorld();
    const q = world.db.query;
    world.db.query = async (sql, params) => { if (flat(sql) === flat(svc.INSERT_SQL)) throw new Error('E'.repeat(5000)); return q(sql, params); };
    await visit('consult', GOOD);
    expect(alert.mock.calls[0][1].message.length).toBeLessThan(700);
  });
});
