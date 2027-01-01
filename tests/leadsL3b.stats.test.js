/**
 * Leads L3b — the counts of a booking page, without an engine:
 *
 *   lib/bookingSrc.js   composeApptSource and its inverse apptSourceTag: the
 *                       tag comes back for every shape of view and tag, and
 *                       the two cases the stored text cannot settle are pinned
 *   ?days=              services/bookingStatsService.js parseDays — TEXT first
 *   GET /api/booking-views/stats   the gate, the 400s, what is bound to each
 *                       statement (the zone a bound value, the boundary a
 *                       Date), the shape of the answer and its arithmetic
 *                       over a scripted database, and the failures
 *
 * The statements themselves — the firm's midnight, DISTINCT and NULL, the
 * per-view cut — are proven on a real engine: tests/leadsL3b.mysql.test.js.
 * Here the database is scripted and answers ONLY the service's own statements,
 * compared whole; anything else throws.
 *
 * Run:  npx jest tests/leadsL3b.stats.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);

// The gate, stood in for by one that needs a header, so "the same gate as the
// list" and "refused before the database is read" can both be shown.
jest.mock('../lib/auth.jwtOrApiKey', () => function mockGate(req, res, next) {
  if (!req.headers['x-test-staff']) return res.status(401).json({ status: 'error', message: 'no credentials' });
  next();
});
let mockZone = 'America/Detroit';
jest.mock('../lib/firmTime', () => ({
  ...jest.requireActual('../lib/firmTime'),
  firmTz: jest.fn(() => { if (mockZone instanceof Error) throw mockZone; return mockZone; }),
}));

const express = require('express');
const src = require('../lib/bookingSrc');
const svc = require('../services/bookingStatsService');
const router = require('../routes/api.bookingViews');

// ── lib/bookingSrc.js ──────────────────────────────────────────────────────
describe('apptSourceTag — the inverse of composeApptSource', () => {
  const { composeApptSource, apptSourceTag, normalizeSrcTag, APPT_SOURCE_MAX } = src;
  const VIEWS = [
    { slug: 'bk-consult', source_tag: null },
    { slug: 'bk-consult', source_tag: '' },
    { slug: 'bk-consult', source_tag: undefined },
    { slug: 'consult', source_tag: 'test-consult' },
    { slug: 'consult', source_tag: 'web:google' },            // a view tag that holds a ':'
    { slug: 'consult', source_tag: 'a:b:c' },
    { slug: 'consult', source_tag: 'ends-in-colon:' },
    { slug: 'consult', source_tag: ':starts' },
    { slug: 'consult', source_tag: 'Web Site, Spring 2027' }, // free text: spaces, capitals, a comma
    { slug: 'consult', source_tag: 'y'.repeat(60) },           // the column's whole width
    { slug: 'a'.repeat(100), source_tag: null },               // the longest slug: the base is cut
    { slug: 'a'.repeat(59), source_tag: null },
    { slug: 'x', source_tag: null },
  ];
  const TAGS = [null, 'a', '7', 'site-1', 'ditchurdebt', 'a_b-c', 'z'.repeat(30)];

  test.each(VIEWS.map((v) => [`${String(v.source_tag).slice(0, 24)} / ${v.slug.slice(0, 12)}`, v]))('%s: every tag comes back, and no tag comes back as none', (_n, view) => {
    for (const tag of TAGS) {
      const stored = composeApptSource(view, tag);
      if (stored !== null) expect(stored.length).toBeLessThanOrEqual(APPT_SOURCE_MAX);
      expect([tag, apptSourceTag(stored, view)]).toEqual([tag, tag]);
    }
  });

  test('the tag survives a view edited since the booking: the base is never checked', () => {
    expect(apptSourceTag('old-slug:site-1', { source_tag: 'renamed' })).toBe('site-1');
    expect(apptSourceTag('old-slug:site-1', { source_tag: null })).toBe('site-1');
    expect(apptSourceTag('old-slug:site-1', null)).toBe('site-1');
    expect(apptSourceTag('old-slug:site-1', undefined)).toBe('site-1');
    expect(apptSourceTag('a:b:site-1', {})).toBe('site-1');   // the LAST ':'
  });

  test('untagged: no text, the view\'s own tag whole, or nothing after a ":" that is a tag in normal form', () => {
    expect(apptSourceTag(null, { source_tag: 'x' })).toBeNull();
    expect(apptSourceTag('', { source_tag: 'x' })).toBeNull();
    expect(apptSourceTag('test-consult', { source_tag: 'test-consult' })).toBeNull();
    expect(apptSourceTag('plain', { source_tag: 'other' })).toBeNull();
    expect(apptSourceTag('web:google', { source_tag: 'web:google' })).toBeNull();
    for (const tail of ['', 'Site', 'SITE', ' site', 'site ', '-site', '_site', 'si te', 'si.te', 'z'.repeat(31), 'é']) {
      expect([tail, apptSourceTag('base:' + tail, { source_tag: 'base' })]).toEqual([tail, null]);
    }
  });

  test('a tag is what normalizeSrcTag would leave alone', () => {
    for (const tail of ['a', '0', 'a-b', 'a_b', '0-_', 'z'.repeat(30)]) {
      expect(normalizeSrcTag(tail)).toBe(tail);
      expect(apptSourceTag('base:' + tail, { source_tag: 'base' })).toBe(tail);
    }
  });

  test('anything that is not text is no tag, and nothing throws', () => {
    for (const v of [undefined, 0, 7, true, ['a:b'], { a: 'b:c' }, () => 'a:b', Symbol('a:b')]) {
      expect(apptSourceTag(v, { source_tag: 'a' })).toBeNull();
    }
    for (const view of [7, 'a:b', [], { source_tag: ['a:b'] }, { source_tag: 7 }]) {
      expect(apptSourceTag('a:b', view)).toBe('b');
    }
  });

  test('WHAT THE STORED TEXT CANNOT SETTLE — pinned, so a change to either is seen', () => {
    // the view's tag held a ':' when the booking was made and is another value now
    expect(apptSourceTag('web:google', { source_tag: 'web' })).toBe('google');
    // a 60-character view tag ending in ":<tag>": tagged and untagged are stored as the same text
    const own = 'y'.repeat(57) + ':ab';
    expect(own).toHaveLength(60);
    expect(composeApptSource({ slug: 'x', source_tag: own }, 'ab')).toBe(own);
    expect(composeApptSource({ slug: 'x', source_tag: own }, null)).toBe(own);
    expect(apptSourceTag(own, { source_tag: own })).toBeNull();
  });

  test('the booking route composes with this module\'s function, not a copy', () => {
    expect(require('../routes/booking')._test.composeApptSource).toBe(composeApptSource);
  });
});

// ── ?days= ─────────────────────────────────────────────────────────────────
describe('parseDays — 7, 30 or 90, as text', () => {
  test('absent is 30; the three windows are themselves', () => {
    expect(svc.parseDays(undefined)).toBe(30);
    expect([svc.parseDays('7'), svc.parseDays('30'), svc.parseDays('90')]).toEqual([7, 30, 90]);
    expect(svc.DAYS).toEqual([7, 30, 90]);
  });

  test.each([
    ['30abc'], ['abc'], [''], [' 30'], ['30 '], ['030'], ['07'], ['0'], ['1'], ['31'], ['365'], ['-7'], ['+7'], ['7.0'], ['7.5'], ['1e1'], ['0x1e'], ['٣٠'], ['9'.repeat(400)],
    [30], [7], [null], [true], [['30']], [['7', '30']], [{ a: '30' }], [{ toString: () => '30' }], [NaN],
  ])('%p is refused', (v) => {
    expect(svc.parseDays(v)).toBeNull();
  });
});

// ── the route ──────────────────────────────────────────────────────────────
const flat = (s) => String(s).replace(/\s+/g, ' ').trim();
const SINCE = new Date('2026-12-21T05:00:00.000Z');
const WINDOW = { since: SINCE, first_day: '2026-12-21', counting_since: '2026-12-28' };

function makeDb(world = {}) {
  const calls = [];
  const answers = new Map([
    [flat(svc.WINDOW_SQL), () => [[world.window === undefined ? WINDOW : world.window].filter((w) => w !== null)]],
    [flat(svc.VIEWS_SQL), () => [world.views || []]],
    [flat(svc.VISITS_SQL), () => [world.visits || []]],
    [flat(svc.BREAKDOWN_SQL), () => [world.dims || []]],
    [flat(svc.BOOKINGS_SQL), () => [world.bookings || []]],
    [flat(svc.BOOKING_SOURCES_SQL), () => [world.bookingSources || []]],
  ]);
  const names = new Map([[flat(svc.WINDOW_SQL), 'window'], [flat(svc.VIEWS_SQL), 'views'], [flat(svc.VISITS_SQL), 'visits'],
    [flat(svc.BREAKDOWN_SQL), 'dims'], [flat(svc.BOOKINGS_SQL), 'bookings'], [flat(svc.BOOKING_SOURCES_SQL), 'bookingSources']]);
  return {
    calls,
    query: async (sql, params) => {
      const f = flat(sql);
      if (!answers.has(f)) throw new Error('a statement the service does not own: ' + f.slice(0, 80));
      const name = names.get(f);
      calls.push({ name, params });
      if (world.fail === name) throw new Error('scripted failure of ' + name);
      return answers.get(f)();
    },
  };
}

let server = null; let base = null; let DB = null;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = DB; next(); });
  app.use(router);
  server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { if (server.closeAllConnections) server.closeAllConnections(); server.close(done); });
beforeEach(() => { mockZone = 'America/Detroit'; jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { console.error.mockRestore(); });

const use = (world) => { DB = makeDb(world); return DB; };
async function get(path, { staff = true } = {}) {
  const res = await fetch(base + path, { headers: staff ? { 'x-test-staff': '1' } : {}, signal: AbortSignal.timeout(8000) });
  return { status: res.status, body: await res.json() };
}
const paramsOf = (db, name) => db.calls.find((c) => c.name === name).params;

describe('GET /api/booking-views/stats — who may ask, and for what', () => {
  test('behind the same gate as the list, and refused before the database is read', async () => {
    const db = use();
    const r = await get('/api/booking-views/stats', { staff: false });
    expect(r.status).toBe(401);
    expect(db.calls).toEqual([]);
    const layer = (p) => router.stack.find((l) => l.route && l.route.path === p && l.route.methods.get);
    const gate = require('../lib/auth.jwtOrApiKey');
    expect(layer('/api/booking-views/stats').route.stack.map((s) => s.handle)[0]).toBe(gate);
    expect(layer('/api/booking-views').route.stack.map((s) => s.handle)[0]).toBe(gate);
    expect(layer('/api/booking-views/stats').route.stack).toHaveLength(2);
  });

  test('it is declared before /:id, or "stats" would be read as an id', async () => {
    const paths = router.stack.filter((l) => l.route && l.route.methods.get).map((l) => l.route.path);
    expect(paths.indexOf('/api/booking-views/stats')).toBeGreaterThan(-1);
    expect(paths.indexOf('/api/booking-views/stats')).toBeLessThan(paths.indexOf('/api/booking-views/:id'));
  });

  test.each([
    ['days=30abc'], ['days='], ['days=0'], ['days=31'], ['days=030'], ['days=-7'], ['days=7.5'], ['days=%2030'],
    ['days[]=30'], ['days=30&days=7'], ['days[a]=30'], ['days[0]=30'],
  ])('?%s is a 400 and nothing is read', async (qs) => {
    const db = use();
    const r = await get('/api/booking-views/stats?' + qs);
    expect([r.status, r.body]).toEqual([400, { status: 'error', message: 'days must be 7, 30 or 90.' }]);
    expect(db.calls).toEqual([]);
  });

  test.each([['', 30], ['?days=7', 7], ['?days=30', 30], ['?days=90', 90], ['?other=1', 30]])('"%s" reads %i firm days: today and the days before it', async (qs, days) => {
    const db = use();
    const r = await get('/api/booking-views/stats' + qs);
    expect([r.status, r.body.days]).toEqual([200, days]);
    // the kind is bound too: counting_since is the first BOOKING visit, not a landing page's (leads L3d)
    expect(paramsOf(db, 'window')).toEqual(['America/Detroit', days - 1, 'America/Detroit', 'America/Detroit', days - 1, 'booking', 'America/Detroit', null]);
  });
});

describe('GET /api/booking-views/stats — what is bound', () => {
  test('the zone is firmTz()\'s answer at the time of the request, bound; no statement spells a zone', async () => {
    mockZone = 'Asia/Jerusalem';
    const db = use();
    const r = await get('/api/booking-views/stats?days=7');
    expect(r.body.zone).toBe('Asia/Jerusalem');
    expect(paramsOf(db, 'window').filter((p) => typeof p === 'string')).toEqual(['Asia/Jerusalem', 'Asia/Jerusalem', 'Asia/Jerusalem', 'booking', 'Asia/Jerusalem']);
    for (const sql of [svc.WINDOW_SQL, svc.VIEWS_SQL, svc.VISITS_SQL, svc.BREAKDOWN_SQL, svc.BOOKINGS_SQL, svc.BOOKING_SOURCES_SQL]) {
      expect(sql).not.toMatch(/[A-Z][a-z]+\/[A-Z]/);
      expect(sql).not.toMatch(/\$\{/);
    }
  });

  test('the boundary the database answered is the Date every other statement is bound with, and every cap is bound', async () => {
    const db = use();
    await get('/api/booking-views/stats');
    expect(db.calls.map((c) => c.name).sort()).toEqual(['bookingSources', 'bookings', 'dims', 'views', 'visits', 'window']);
    expect(db.calls[0].name).toBe('window');
    expect(paramsOf(db, 'visits')).toEqual(['booking', SINCE]);
    expect(paramsOf(db, 'bookings')).toEqual([SINCE]);
    expect(paramsOf(db, 'bookingSources')).toEqual([SINCE, 2000]);
    expect(paramsOf(db, 'dims')).toEqual([
      'booking', SINCE, 51, 'booking', SINCE, 11, 'booking', SINCE, 11, 'booking', SINCE, 11, 'booking', SINCE, 11, 'booking', SINCE, 11, 'booking', SINCE, 11,
    ]);
    expect(svc.VALUE_DIMS).toEqual(['utm_source', 'utm_medium', 'utm_campaign', 'ref_host', 'ad', 'host']);   // host: leads L3d
    expect(paramsOf(db, 'views')).toBeUndefined();
    expect([svc.SOURCE_FETCH, svc.SOURCE_ROWS, svc.TOP_VALUES, svc.BOOKING_SOURCE_ROWS]).toEqual([50, 10, 10, 2000]);
  });

  test('a booking is: on a view, not a reschedule successor, created in the window — and no status is left out', () => {
    for (const sql of [svc.BOOKINGS_SQL, svc.BOOKING_SOURCES_SQL]) {
      expect(flat(sql)).toContain('WHERE appt_view_id IS NOT NULL AND rescheduled_from_appt_id IS NULL AND appt_create_date >= ? GROUP BY');
      expect(sql).not.toMatch(/appt_status/);
    }
    expect(flat(svc.VISITS_SQL)).toContain('COUNT(DISTINCT visitor_day_hash) + SUM(visitor_day_hash IS NULL) AS visitor_days');
    expect(flat(svc.VISITS_SQL)).toContain('WHERE kind = ? AND visited_at >= ?');
  });
});

describe('GET /api/booking-views/stats — the answer', () => {
  const VIEWS = [{ id: 1, slug: 'consult', source_tag: 'web:google' }, { id: 2, slug: 'mediate', source_tag: null }, { id: 3, slug: 'old', source_tag: null }];

  test('one entry per view, counts as numbers, visits beside bookings by tag, the other values with none and other apart', async () => {
    use({
      views: VIEWS,
      // COUNT is a number on the wire, COUNT + SUM a DECIMAL: a string
      visits: [{ view_id: 1, visits: 40, visitor_days: '31' }, { view_id: 2, visits: 2, visitor_days: '2' }, { view_id: 77, visits: 9, visitor_days: '9' }],
      // as a UNION hands them back: in no order
      dims: [
        { dim: 'utm_source', view_id: 1, val: 'newsletter', n: 4 },
        { dim: 'src', view_id: 1, val: 'site-a', n: 10 },
        { dim: 'src', view_id: 1, val: null, n: 25 },
        { dim: 'utm_source', view_id: 1, val: 'google', n: 9 },
        { dim: 'src', view_id: 1, val: 'site-b', n: 5 },
        { dim: 'utm_source', view_id: 1, val: null, n: 20 },
        { dim: 'ref_host', view_id: 1, val: 'b.example', n: 3 },
        { dim: 'ref_host', view_id: 1, val: 'a.example', n: 3 },
        { dim: 'utm_medium', view_id: 1, val: null, n: 40 },
        { dim: 'ad', view_id: 1, val: 'google', n: 6 },
        { dim: 'ad', view_id: 1, val: null, n: 34 },
        { dim: 'host', view_id: 1, val: 'go.client.example', n: 12 },
        { dim: 'host', view_id: 1, val: 'firm.example', n: 27 },
        { dim: 'host', view_id: 1, val: null, n: 1 },
        { dim: 'src', view_id: 2, val: 'site-a', n: 2 },
        { dim: 'src', view_id: 77, val: 'ghost', n: 9 },
      ],
      bookings: [{ view_id: 1, bookings: 6 }, { view_id: 3, bookings: 1 }, { view_id: 77, bookings: 4 }],
      bookingSources: [
        { view_id: 1, appt_source: 'web:google:site-b', n: 3 },
        { view_id: 1, appt_source: 'web:google', n: 2 },
        { view_id: 1, appt_source: 'web:google:flyer', n: 1 },
        { view_id: 3, appt_source: null, n: 1 },
        { view_id: 77, appt_source: 'ghost:x', n: 4 },
      ],
    });
    const r = await get('/api/booking-views/stats?days=7');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      status: 'success',
      days: 7,
      zone: 'America/Detroit',
      since: '2026-12-21T05:00:00.000Z',
      first_day: '2026-12-21',
      counting_since: '2026-12-28',
      views: [
        {
          id: 1, slug: 'consult', visits: 40, visitor_days: 31, bookings: 6,
          sources: {
            none: { visits: 25, bookings: 2 },
            rows: [
              { src: 'site-b', visits: 5, bookings: 3 },
              { src: 'flyer', visits: 0, bookings: 1 },
              { src: 'site-a', visits: 10, bookings: 0 },
            ],
            other: { visits: 0, bookings: 0 },
          },
          utm_source: { none: 20, top: [{ value: 'google', visits: 9 }, { value: 'newsletter', visits: 4 }], other: 7 },
          utm_medium: { none: 40, top: [], other: 0 },
          utm_campaign: { none: 0, top: [], other: 40 },
          ref_host: { none: 0, top: [{ value: 'a.example', visits: 3 }, { value: 'b.example', visits: 3 }], other: 34 },
          ad: { none: 34, top: [{ value: 'google', visits: 6 }], other: 0 },
          host: { none: 1, top: [{ value: 'firm.example', visits: 27 }, { value: 'go.client.example', visits: 12 }], other: 0 },
        },
        {
          id: 2, slug: 'mediate', visits: 2, visitor_days: 2, bookings: 0,
          sources: { none: { visits: 0, bookings: 0 }, rows: [{ src: 'site-a', visits: 2, bookings: 0 }], other: { visits: 0, bookings: 0 } },
          utm_source: { none: 0, top: [], other: 2 }, utm_medium: { none: 0, top: [], other: 2 },
          utm_campaign: { none: 0, top: [], other: 2 }, ref_host: { none: 0, top: [], other: 2 }, ad: { none: 0, top: [], other: 2 },
          host: { none: 0, top: [], other: 2 },
        },
        {
          id: 3, slug: 'old', visits: 0, visitor_days: 0, bookings: 1,
          sources: { none: { visits: 0, bookings: 1 }, rows: [], other: { visits: 0, bookings: 0 } },
          utm_source: { none: 0, top: [], other: 0 }, utm_medium: { none: 0, top: [], other: 0 },
          utm_campaign: { none: 0, top: [], other: 0 }, ref_host: { none: 0, top: [], other: 0 }, ad: { none: 0, top: [], other: 0 },
          host: { none: 0, top: [], other: 0 },
        },
      ],
    });
  });

  test('more than is listed goes into other, so none + rows + other is always the view\'s total', async () => {
    const tags = Array.from({ length: 14 }, (_v, i) => 't' + String(i + 1).padStart(2, '0'));
    const utm = Array.from({ length: 11 }, (_v, i) => ({ dim: 'utm_source', view_id: 1, val: 'u' + String(i + 1).padStart(2, '0'), n: 11 - i }));
    use({
      views: [{ id: 1, slug: 'consult', source_tag: null }],
      visits: [{ view_id: 1, visits: 100, visitor_days: '100' }],
      dims: [...tags.map((t, i) => ({ dim: 'src', view_id: 1, val: t, n: 14 - i })), { dim: 'src', view_id: 1, val: null, n: 1 }, ...utm],
      // 9 bookings in all; the grouped read was cut short of two of them
      bookings: [{ view_id: 1, bookings: 9 }],
      bookingSources: [{ view_id: 1, appt_source: 'consult:t14', n: 4 }, { view_id: 1, appt_source: 'consult:t13', n: 2 }, { view_id: 1, appt_source: null, n: 1 }],
    });
    const v = (await get('/api/booking-views/stats')).body.views[0];
    expect(v.sources.rows).toHaveLength(10);
    // by bookings, then visits, then name: the booked tags first though they have the fewest visits
    expect(v.sources.rows.map((r) => r.src)).toEqual(['t14', 't13', 't01', 't02', 't03', 't04', 't05', 't06', 't07', 't08']);
    expect(v.sources.rows[0]).toEqual({ src: 't14', visits: 1, bookings: 4 });
    expect(v.sources.none).toEqual({ visits: 1, bookings: 1 });
    // visits: 100 - 1 none - (1 + 2 + 14 + 13 + 12 + 11 + 10 + 9 + 8 + 7); bookings: 9 - 1 - 6
    expect(v.sources.other).toEqual({ visits: 12, bookings: 2 });
    expect(v.utm_source.top).toHaveLength(10);
    expect(v.utm_source.top[9]).toEqual({ value: 'u10', visits: 2 });
    expect(v.utm_source.other).toBe(100 - 65);
  });

  test('a booked tag is listed with no visits of its own only when the tags read were cut', async () => {
    const fifty = Array.from({ length: 50 }, (_v, i) => ({ dim: 'src', view_id: 1, val: 'x' + String(i).padStart(2, '0'), n: 1 }));
    const world = (dims) => ({
      views: [{ id: 1, slug: 'consult', source_tag: null }], visits: [{ view_id: 1, visits: 60, visitor_days: '60' }], dims,
      bookings: [{ view_id: 1, bookings: 1 }], bookingSources: [{ view_id: 1, appt_source: 'consult:late', n: 1 }],
    });
    use(world(fifty));
    expect((await get('/api/booking-views/stats')).body.views[0].sources.rows[0]).toEqual({ src: 'late', visits: null, bookings: 1 });
    use(world(fifty.slice(0, 49)));
    expect((await get('/api/booking-views/stats')).body.views[0].sources.rows[0]).toEqual({ src: 'late', visits: 0, bookings: 1 });
  });

  test('a view with no visit and no booking is listed all the same, with zeros', async () => {
    use({ views: [{ id: 5, slug: 'quiet', source_tag: null }, { id: 6, slug: 'busy', source_tag: null }], visits: [{ view_id: 6, visits: 1, visitor_days: '1' }] });
    const r = await get('/api/booking-views/stats');
    expect(r.body.views.map((v) => [v.id, v.slug, v.visits, v.visitor_days, v.bookings])).toEqual([[5, 'quiet', 0, 0, 0], [6, 'busy', 1, 1, 0]]);
    expect(r.body.views[0].sources).toEqual({ none: { visits: 0, bookings: 0 }, rows: [], other: { visits: 0, bookings: 0 } });
    expect(r.body.views[0].ad).toEqual({ none: 0, top: [], other: 0 });
  });

  test('one tag booked under two bases is one line; booked tags that tie are in name order', async () => {
    use({
      views: [{ id: 1, slug: 'consult', source_tag: 'new-base' }],
      bookings: [{ view_id: 1, bookings: 5 }],
      // as the engine orders them: by count, then by the stored text (the base first)
      bookingSources: [
        { view_id: 1, appt_source: 'old-base:site', n: 2 },
        { view_id: 1, appt_source: 'a-base:zeta', n: 1 },
        { view_id: 1, appt_source: 'b-base:alpha', n: 1 },
        { view_id: 1, appt_source: 'new-base:site', n: 1 },
      ],
    });
    const v = (await get('/api/booking-views/stats')).body.views[0];
    expect(v.sources.rows).toEqual([
      { src: 'site', visits: 0, bookings: 3 },
      { src: 'alpha', visits: 0, bookings: 1 },
      { src: 'zeta', visits: 0, bookings: 1 },
    ]);
    expect(v.sources.other).toEqual({ visits: 0, bookings: 0 });
  });

  test('hostile text in a tag or a value is carried as it is — it is the page that must write it as text', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    use({
      views: [{ id: 1, slug: 'consult', source_tag: null }],
      visits: [{ view_id: 1, visits: 1, visitor_days: '1' }],
      dims: [{ dim: 'ref_host', view_id: 1, val: evil, n: 1 }],
      bookingSources: [{ view_id: 1, appt_source: evil, n: 1 }], bookings: [{ view_id: 1, bookings: 1 }],
    });
    const v = (await get('/api/booking-views/stats')).body.views[0];
    expect(v.ref_host.top).toEqual([{ value: evil, visits: 1 }]);
    expect(v.sources.none.bookings).toBe(1);       // not a tag: the booking is untagged, never dropped
  });
});

describe('GET /api/booking-views/stats — when it cannot answer', () => {
  test.each([
    ['the engine answers no boundary (no named zones)', { window: { since: null, first_day: null, counting_since: null } }],
    ['the boundary is not a Date', { window: { since: '2026-12-21 05:00:00', first_day: '2026-12-21', counting_since: null } }],
    ['the boundary is an invalid Date', { window: { since: new Date(NaN), first_day: null, counting_since: null } }],
    ['no window row at all', { window: null }],
  ])('%s: a 500 that says so, and no count is read', async (_n, world) => {
    const db = use(world);
    const r = await get('/api/booking-views/stats');
    expect(r.status).toBe(500);
    expect(r.body.status).toBe('error');
    expect(db.calls.map((c) => c.name)).toEqual(['window']);
  });

  test('the refusal is coded', async () => {
    await expect(svc.stats(makeDb({ window: { since: null } }), { days: 7, zone: 'America/Detroit' })).rejects.toMatchObject({ code: 'BOOKING_STATS_NO_WINDOW' });
    await expect(svc.stats(makeDb(), { days: 31, zone: 'America/Detroit' })).rejects.toMatchObject({ code: 'BOOKING_STATS_DAYS' });
    await expect(svc.stats(makeDb(), { days: '30', zone: 'America/Detroit' })).rejects.toMatchObject({ code: 'BOOKING_STATS_DAYS' });
    await expect(svc.stats(makeDb(), { days: 30, zone: '' })).rejects.toMatchObject({ code: 'BOOKING_STATS_ZONE' });
    await expect(svc.stats(makeDb(), { days: 30, zone: ['America/Detroit'] })).rejects.toMatchObject({ code: 'BOOKING_STATS_ZONE' });
  });

  test.each([['visits'], ['dims'], ['bookings'], ['bookingSources'], ['views']])('a failed read of %s is a 500, never half an answer', async (name) => {
    use({ fail: name });
    const r = await get('/api/booking-views/stats');
    expect([r.status, r.body.status, r.body.views]).toEqual([500, 'error', undefined]);
  });

  test('a firm whose zone is not known: a 500, nothing read', async () => {
    mockZone = Object.assign(new Error('This firm has no valid time zone setting (firm_timezone)'), { code: 'FIRM_TZ_UNSET' });
    const db = use();
    const r = await get('/api/booking-views/stats');
    expect(r.status).toBe(500);
    expect(db.calls).toEqual([]);
  });

  test('the list answers as before whatever the counts do', async () => {
    DB = { query: async (sql) => { if (/FROM booking_views ORDER BY active DESC, slug/.test(sql)) return [[{ id: 1, slug: 'consult', provider_ids: '[1]' }]]; throw new Error('counts are down'); } };
    const stats = await get('/api/booking-views/stats');
    const list = await get('/api/booking-views');
    expect(stats.status).toBe(500);
    expect([list.status, list.body.views]).toEqual([200, [{ id: 1, slug: 'consult', provider_ids: [1] }]]);
  });
});
