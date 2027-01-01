/**
 * Leads L3d-2 — the counts of a landing page, without an engine:
 *
 *   services/bookingStatsService.js pageStats   what is bound to each statement
 *                       (the kind 'page', the zone a bound value, the boundary
 *                       a Date, every cap), the shape of the answer and its
 *                       arithmetic over a scripted database, the refusals
 *   ONE SET OF STATEMENTS   a page's counts are read with the booking page's
 *                       own window, visits and value-list statements — the
 *                       same text, another kind bound — and never read an
 *                       appointment
 *   GET /api/pages/stats   the gate of the page list, the 400s, the bounded
 *                       answer, the failures
 *
 * The statements themselves — the firm's midnight, DISTINCT and NULL, the
 * per-page cut, a page and a booking view sharing an id — are proven on a real
 * engine: tests/leadsL3d2.mysql.test.js (the ORDER of the window's binds was
 * wrong once and only the engine said so). Here the database is scripted and
 * answers ONLY the service's own statements, compared whole; anything else
 * throws.
 *
 * Run:  npx jest tests/leadsL3d2.stats.test.js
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
const svc = require('../services/bookingStatsService');
const router = require('../routes/api.pages');

const flat = (s) => String(s).replace(/\s+/g, ' ').trim();
const SINCE = new Date('2026-12-21T05:00:00.000Z');
const WINDOW = { since: SINCE, first_day: '2026-12-21', counting_since: '2026-12-31' };
const IMG = '<img src=x onerror=1>';
const DIMS = ['src', 'utm_source', 'utm_medium', 'utm_campaign', 'ref_host', 'ad', 'host'];
const EMPTY = { none: 0, top: [], other: 0 };

function makeDb(world = {}) {
  const calls = [];
  const answers = new Map([
    [flat(svc.WINDOW_SQL), () => [[world.window === undefined ? WINDOW : world.window].filter((w) => w !== null)]],
    [flat(svc.PAGES_SQL), () => [world.pages || []]],
    [flat(svc.VISITS_SQL), () => [world.visits || []]],
    [flat(svc.BREAKDOWN_SQL), () => [world.dims || []]],
  ]);
  const names = new Map([[flat(svc.WINDOW_SQL), 'window'], [flat(svc.PAGES_SQL), 'pages'], [flat(svc.VISITS_SQL), 'visits'], [flat(svc.BREAKDOWN_SQL), 'dims']]);
  return {
    calls,
    query: async (sql, params) => {
      const f = flat(sql);
      // the booking page's own reads (its views, appointments) are not among these: they throw
      if (!answers.has(f)) throw new Error('a statement a page\'s counts do not own: ' + f.slice(0, 80));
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
const PAGES = [{ id: 1, slug: 'spring' }, { id: 2, slug: 'wip' }, { id: 3, slug: 'quiet' }];

describe('GET /api/pages/stats — who may ask, and for what', () => {
  test('behind the same gate as the page list — no more, no less — and refused before the database is read', async () => {
    const db = use();
    const r = await get('/api/pages/stats', { staff: false });
    expect(r.status).toBe(401);
    expect(db.calls).toEqual([]);
    const layer = (p) => router.stack.find((l) => l.route && l.route.path === p && l.route.methods.get);
    const gate = require('../lib/auth.jwtOrApiKey');
    expect(layer('/api/pages/stats').route.stack.map((s) => s.handle)[0]).toBe(gate);
    expect(layer('/api/pages').route.stack.map((s) => s.handle)[0]).toBe(gate);
    expect(layer('/api/pages/stats').route.stack).toHaveLength(layer('/api/pages').route.stack.length);
    expect(layer('/api/pages/stats').route.stack).toHaveLength(2);
    // a read only: no other method is declared on the path
    expect(router.stack.filter((l) => l.route && l.route.path === '/api/pages/stats').map((l) => Object.keys(l.route.methods))).toEqual([['get']]);
  });

  test('it is declared before /:id, or "stats" would be read as an id', async () => {
    const paths = router.stack.filter((l) => l.route && l.route.methods.get).map((l) => l.route.path);
    expect(paths.indexOf('/api/pages/stats')).toBeGreaterThan(-1);
    expect(paths.indexOf('/api/pages/stats')).toBeLessThan(paths.indexOf('/api/pages/:id'));
    const db = use({ pages: PAGES });
    const r = await get('/api/pages/stats');
    expect([r.status, r.body.status, Array.isArray(r.body.pages), r.body.page]).toEqual([200, 'success', true, undefined]);
    expect(db.calls.map((c) => c.name)).toContain('window');
  });

  test.each([
    ['days=30abc'], ['days='], ['days=0'], ['days=31'], ['days=030'], ['days=-7'], ['days=7.5'], ['days=%2030'], ['days=365'],
    ['days[]=30'], ['days=30&days=7'], ['days[a]=30'], ['days[0]=30'],
  ])('?%s is a 400 and nothing is read', async (qs) => {
    const db = use();
    const r = await get('/api/pages/stats?' + qs);
    expect([r.status, r.body]).toEqual([400, { status: 'error', message: 'days must be 7, 30 or 90.' }]);
    expect(db.calls).toEqual([]);
  });

  test.each([['', 30], ['?days=7', 7], ['?days=30', 30], ['?days=90', 90], ['?other=1', 30]])('"%s" reads %i firm days: today and the days before it', async (qs, days) => {
    const db = use();
    const r = await get('/api/pages/stats' + qs);
    expect([r.status, r.body.days]).toEqual([200, days]);
    expect(paramsOf(db, 'window')).toEqual(['America/Detroit', days - 1, 'America/Detroit', 'America/Detroit', days - 1, 'page', 'America/Detroit', null]);
  });
});

describe('a page\'s counts — what is bound', () => {
  test('the zone is firmTz()\'s answer at the time of the request, bound; no statement spells a zone', async () => {
    mockZone = 'Asia/Jerusalem';
    const db = use();
    const r = await get('/api/pages/stats?days=7');
    expect(r.body.zone).toBe('Asia/Jerusalem');
    expect(paramsOf(db, 'window').filter((p) => typeof p === 'string')).toEqual(['Asia/Jerusalem', 'Asia/Jerusalem', 'Asia/Jerusalem', 'page', 'Asia/Jerusalem']);
    for (const sql of [svc.WINDOW_SQL, svc.PAGES_SQL, svc.VISITS_SQL, svc.BREAKDOWN_SQL]) {
      expect(sql).not.toMatch(/[A-Z][a-z]+\/[A-Z]/);
      expect(sql).not.toMatch(/\$\{/);
    }
  });

  test('the kind bound everywhere is page, the boundary the database answered is the Date of every read, every cap is bound', async () => {
    const db = use({ pages: PAGES });
    await get('/api/pages/stats');
    // four reads and no other: a page has no appointments to count
    expect(db.calls.map((c) => c.name).sort()).toEqual(['dims', 'pages', 'visits', 'window']);
    expect(db.calls[0].name).toBe('window');
    expect(paramsOf(db, 'visits')).toEqual(['page', SINCE]);
    expect(paramsOf(db, 'dims')).toEqual([
      'page', SINCE, 51, 'page', SINCE, 11, 'page', SINCE, 11, 'page', SINCE, 11, 'page', SINCE, 11, 'page', SINCE, 11, 'page', SINCE, 11,
    ]);
    expect(paramsOf(db, 'pages')).toBeUndefined();
    expect(svc.PAGE_DIMS).toEqual(DIMS);
  });

  test('ONE SET OF STATEMENTS: the window counts since the first visit of the bound kind; no statement names a kind itself', () => {
    expect(flat(svc.WINDOW_SQL)).toContain('(SELECT MIN(visited_at) FROM page_visits WHERE kind = ?)');
    expect(flat(svc.VISITS_SQL)).toContain('WHERE kind = ? AND visited_at >= ?');
    expect(flat(svc.BREAKDOWN_SQL).match(/WHERE kind = \? AND visited_at >= \?/g)).toHaveLength(DIMS.length);
    for (const sql of [svc.WINDOW_SQL, svc.VISITS_SQL, svc.BREAKDOWN_SQL]) expect(sql).not.toMatch(/'booking'|'page'/);
    expect(flat(svc.PAGES_SQL)).toBe('SELECT id, slug FROM pages ORDER BY id');
    // the page's own HTML is never read for a count
    expect(svc.PAGES_SQL).not.toMatch(/html|\*/);
  });
});

describe('a page\'s counts — the answer', () => {
  test('one entry per page, counts as numbers, every value list with none and other apart', async () => {
    use({
      pages: PAGES,
      visits: [{ view_id: 1, visits: 40, visitor_days: '31' }, { view_id: '2', visits: '3', visitor_days: 3 }, { view_id: 99, visits: 7, visitor_days: 7 }],
      dims: [
        { dim: 'src', view_id: 1, val: null, n: 10 }, { dim: 'src', view_id: 1, val: 'flyer', n: '5' }, { dim: 'src', view_id: 1, val: 'ads', n: 25 },
        { dim: 'utm_source', view_id: 1, val: 'google', n: 12 }, { dim: 'utm_source', view_id: 1, val: null, n: 28 },
        { dim: 'host', view_id: 1, val: 'firm.example', n: 30 }, { dim: 'host', view_id: 1, val: 'go.client.example', n: 9 }, { dim: 'host', view_id: 1, val: null, n: 1 },
        { dim: 'host', view_id: 2, val: 'firm.example', n: 3 },
        { dim: 'host', view_id: 99, val: 'gone.example', n: 7 },
      ],
    });
    const r = await get('/api/pages/stats?days=7');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      status: 'success', days: 7, zone: 'America/Detroit', since: '2026-12-21T05:00:00.000Z', first_day: '2026-12-21', counting_since: '2026-12-31',
      pages: [
        {
          id: 1, slug: 'spring', visits: 40, visitor_days: 31,
          src: { none: 10, top: [{ value: 'ads', visits: 25 }, { value: 'flyer', visits: 5 }], other: 0 },
          utm_source: { none: 28, top: [{ value: 'google', visits: 12 }], other: 0 },
          // a value nobody carried, and no row for it at all: every visit is in "other" until a row says otherwise
          utm_medium: { none: 0, top: [], other: 40 }, utm_campaign: { none: 0, top: [], other: 40 }, ref_host: { none: 0, top: [], other: 40 }, ad: { none: 0, top: [], other: 40 },
          host: { none: 1, top: [{ value: 'firm.example', visits: 30 }, { value: 'go.client.example', visits: 9 }], other: 0 },
        },
        {
          id: 2, slug: 'wip', visits: 3, visitor_days: 3,
          src: { none: 0, top: [], other: 3 }, utm_source: { none: 0, top: [], other: 3 }, utm_medium: { none: 0, top: [], other: 3 },
          utm_campaign: { none: 0, top: [], other: 3 }, ref_host: { none: 0, top: [], other: 3 }, ad: { none: 0, top: [], other: 3 },
          host: { none: 0, top: [{ value: 'firm.example', visits: 3 }], other: 0 },
        },
        { id: 3, slug: 'quiet', visits: 0, visitor_days: 0, src: EMPTY, utm_source: EMPTY, utm_medium: EMPTY, utm_campaign: EMPTY, ref_host: EMPTY, ad: EMPTY, host: EMPTY },
      ],
    });
    // no booking is claimed for a page, under any name
    for (const p of r.body.pages) expect(Object.keys(p)).toEqual(['id', 'slug', 'visits', 'visitor_days', ...DIMS]);
  });

  test('EVERY LIST IS BOUNDED: ten values listed whatever the database hands over, the rest one number, and the sum is the page\'s visits', async () => {
    const many = (dim, n) => Array.from({ length: n }, (_x, i) => ({ dim, view_id: 1, val: `${dim}-${String(i).padStart(3, '0')}`, n: 2 }));
    use({
      pages: [{ id: 1, slug: 'spring' }],
      visits: [{ view_id: 1, visits: 1000, visitor_days: 900 }],
      // more rows than any cap asks for: the answer must not trust the statement's own cut
      dims: [...DIMS.flatMap((dim) => many(dim, 300)), ...DIMS.map((dim) => ({ dim, view_id: 1, val: null, n: 100 }))],
    });
    const r = await get('/api/pages/stats');
    const p = r.body.pages[0];
    for (const dim of DIMS) {
      expect([dim, p[dim].top.length]).toEqual([dim, 10]);
      expect([dim, p[dim].none, p[dim].other]).toEqual([dim, 100, 880]);
      expect(p[dim].none + p[dim].other + p[dim].top.reduce((s, x) => s + x.visits, 0)).toBe(1000);
      // ties are in name order, so the ten listed are the same ten every time
      expect(p[dim].top.map((x) => x.value)).toEqual(Array.from({ length: 10 }, (_x, i) => `${dim}-00${i}`));
    }
    expect(JSON.stringify(r.body).length).toBeLessThan(6000);
  });

  test('a list is ordered biggest first, then by name; "other" is never below zero', async () => {
    use({
      pages: [{ id: 1, slug: 'spring' }],
      visits: [{ view_id: 1, visits: 5, visitor_days: 5 }],
      dims: [
        { dim: 'host', view_id: 1, val: 'b.example', n: 2 }, { dim: 'host', view_id: 1, val: 'a.example', n: 2 }, { dim: 'host', view_id: 1, val: 'z.example', n: 9 },
      ],
    });
    const p = (await get('/api/pages/stats')).body.pages[0];
    expect(p.host).toEqual({ none: 0, top: [{ value: 'z.example', visits: 9 }, { value: 'a.example', visits: 2 }, { value: 'b.example', visits: 2 }], other: 0 });
  });

  test('hostile text in a slug or a value is carried as it is — it is the page that must write it as text', async () => {
    use({
      pages: [{ id: 1, slug: IMG }],
      visits: [{ view_id: 1, visits: 2, visitor_days: 2 }],
      dims: [{ dim: 'host', view_id: 1, val: IMG, n: 2 }],
    });
    const p = (await get('/api/pages/stats')).body.pages[0];
    expect([p.slug, p.host.top]).toEqual([IMG, [{ value: IMG, visits: 2 }]]);
  });

  test('before any page visit was counted, counting_since is null', async () => {
    use({ pages: PAGES, window: { since: SINCE, first_day: '2026-12-21', counting_since: null } });
    expect((await get('/api/pages/stats')).body.counting_since).toBeNull();
  });
});

describe('a page\'s counts — when they cannot be read', () => {
  test.each([
    ['the engine answers no boundary (no named zones)', { window: { since: null, first_day: null, counting_since: null } }],
    ['the boundary is not a Date', { window: { since: '2026-12-21 05:00:00', first_day: '2026-12-21', counting_since: null } }],
    ['the boundary is an invalid Date', { window: { since: new Date(NaN), first_day: null, counting_since: null } }],
    ['no window row at all', { window: null }],
  ])('%s: a 500 in the route\'s own words, and no count is read', async (_n, world) => {
    const db = use(world);
    const r = await get('/api/pages/stats');
    expect([r.status, r.body]).toEqual([500, { status: 'error', message: 'Failed to read page visits' }]);
    expect(db.calls.map((c) => c.name)).toEqual(['window']);
  });

  test('the refusal is coded, and days and zone are judged before anything is read', async () => {
    await expect(svc.pageStats(makeDb({ window: { since: null } }), { days: 7, zone: 'America/Detroit' })).rejects.toMatchObject({ code: 'BOOKING_STATS_NO_WINDOW' });
    for (const [args, code] of [
      [{ days: 31, zone: 'America/Detroit' }, 'BOOKING_STATS_DAYS'], [{ days: '30', zone: 'America/Detroit' }, 'BOOKING_STATS_DAYS'],
      [{ days: 30, zone: '' }, 'BOOKING_STATS_ZONE'], [{ days: 30, zone: ['America/Detroit'] }, 'BOOKING_STATS_ZONE'],
    ]) {
      const db = makeDb();
      await expect(svc.pageStats(db, args)).rejects.toMatchObject({ code });
      expect(db.calls).toEqual([]);
    }
  });

  test.each([['visits'], ['dims'], ['pages']])('a failed read of %s is a 500, never half an answer, and the database\'s words stay on the server', async (name) => {
    use({ fail: name });
    const r = await get('/api/pages/stats');
    expect([r.status, r.body]).toEqual([500, { status: 'error', message: 'Failed to read page visits' }]);
    expect(console.error).toHaveBeenCalled();
  });

  test('a firm whose zone is not known: a 500, nothing read', async () => {
    mockZone = Object.assign(new Error('This firm has no valid time zone setting (firm_timezone)'), { code: 'FIRM_TZ_UNSET' });
    const db = use();
    const r = await get('/api/pages/stats');
    expect(r.status).toBe(500);
    expect(db.calls).toEqual([]);
  });

  test('the page list answers as before whatever the counts do', async () => {
    DB = { query: async (sql) => { if (/FROM pages/.test(sql) && !/^SELECT id, slug FROM pages ORDER BY id$/.test(flat(sql))) return [[{ id: 1, slug: 'spring', status: 'live' }]]; throw new Error('counts are down'); } };
    const stats = await get('/api/pages/stats');
    const list = await get('/api/pages');
    expect(stats.status).toBe(500);
    expect([list.status, list.body.pages]).toEqual([200, [{ id: 1, slug: 'spring', status: 'live' }]]);
  });
});
