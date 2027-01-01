// tests/leadsL3d2.mysql.test.js
//
/**
 * Leads L3d-2 on a REAL engine: the counts of a landing page
 * (services/bookingStatsService.js pageStats) over the real tables, beside the
 * counts of a booking page read by the same statements.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l3d2_test \
 *     npx jest tests/leadsL3d2.mysql.test.js --runInBand
 * The database name must end in _test (never point it at the default port —
 * on a dev machine that IS production). The suite creates the database when
 * it is absent, DROPs and rebuilds the four tables it reads FROM
 * ref/database.sql (pages, page_visits, appts, booking_views — live types and
 * indexes; sibling twins make these too, so each run starts from its own, and
 * this twin has its OWN database) and drops them when done. It NEEDS THE
 * SERVER'S NAMED TIME ZONES (mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql
 * mysql): the window begins at the firm's midnight, which the engine works
 * out from a zone NAME. Without them the suite fails in its first hook and
 * says so.
 *
 * WHAT ONLY AN ENGINE CAN SHOW
 *   - WHAT mysql2 HANDS BACK for a page: the boundary a Date, the page's id a
 *     number, the counts numbers after the service (COUNT + SUM is a DECIMAL,
 *     a string on the wire).
 *   - THE WINDOW BEGINS AT THE FIRM'S MIDNIGHT for a page's visits too: one
 *     second before it is out, at it is in; across a change of clocks the
 *     boundary has the offset of its own day.
 *   - A PAGE AND A BOOKING VIEW THAT SHARE AN ID NEVER MIX, in either answer:
 *     not the visits, not the visitor-days, not one value list, and not the
 *     day since which each kind is counted.
 *   - THE LISTS ARE CUT BY THE ENGINE, per page: the rows with no value kept
 *     apart as "none" however many values outnumber them, the ten biggest
 *     listed, the rest one "other" number, another page's values never mixed
 *     in. A host of the column's whole width (255) comes back whole.
 *   - A draft and a page nobody opened are listed with zeros; a visit to a
 *     page that is gone is nowhere.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const { checkTwinUrl } = require('./helpers/twinUrl');
const svc = require('../services/bookingStatsService');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not the default, no socket path, a *_test
// database); refused, the suite is skipped — no hook runs, nothing connects.
// Every connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadsL3d2.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const GC = 'utf8mb4_general_ci';
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const OWN = ['pages', 'page_visits', 'appts', 'booking_views'];
const DETROIT = 'America/Detroit';
const EMPTY = { none: 0, top: [], other: 0 };

// CREATE TABLE + its ALTER blocks, line-based (COMMENTs contain ';').
function tableBlocks(lines, table) {
  const out = [];
  let cur = null;
  const start = new RegExp(`^(?:CREATE TABLE|ALTER TABLE) \`${table}\`[ (]*$`);
  for (const line of lines) {
    if (cur == null) { if (start.test(line)) cur = [line]; continue; }
    cur.push(line);
    if (/;\s*$/.test(line)) { out.push(cur.join('\n').replace(/;\s*$/, '')); cur = null; }
  }
  return out;
}

d('leads L3d-2: the counts of a landing page (real engine)', () => {
  let pool;
  let token = 0;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const dropOwn = async () => { for (const t of OWN) await q(`DROP TABLE IF EXISTS \`${t}\``); };
  const clear = async () => { for (const t of OWN) await q(`DELETE FROM \`${t}\``); };

  const page = (id, slug, status = 'live') => q('INSERT INTO pages (id, slug, html, status) VALUES (?, ?, ?, ?)', [id, slug, '<h1>x</h1>', status]);
  const view = (id, slug) => q(
    `INSERT INTO booking_views (id, slug, provider_ids, appt_type, appt_length, title, source_tag)
     VALUES (?, ?, '[1]', 'Consult', 30, ?, NULL)`, [id, slug, slug]);
  // at: 'YYYY-MM-DD HH:MM:SS' UTC, as the service writes visited_at
  const visit = (kind, targetId, at, v = {}) => q(
    `INSERT INTO page_visits (token, kind, target_id, host, visited_at, src, utm_source, utm_medium, utm_campaign, ref_host, ad, visitor_day_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [String(++token).padStart(22, '0'), kind, targetId, v.host || null, at,
      v.src || null, v.utm_source || null, v.utm_medium || null, v.utm_campaign || null,
      v.ref_host || null, v.ad || null, v.hash || null]);
  const pv = (pageId, at, v) => visit('page', pageId, at, v);
  const run = (days, now, zone = DETROIT) => svc.pageStats(pool, { days, zone, now: new Date(now) });
  const runViews = (days, now) => svc.stats(pool, { days, zone: DETROIT, now: new Date(now) });
  const of = (out, id) => out.pages.find((p) => p.id === id);

  beforeAll(async () => {
    const cfg = TWIN.config;
    const root = await mysql.createConnection({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${cfg.database}\` CHARACTER SET utf8mb4 COLLATE ${GC}`);
    await root.query(`ALTER DATABASE \`${cfg.database}\` CHARACTER SET utf8mb4 COLLATE ${GC}`);
    await root.end();
    pool = mysql.createPool({ ...cfg, connectionLimit: 6, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    const [[z]] = await pool.query('SELECT CONVERT_TZ(\'2026-07-01 12:00:00\', \'+00:00\', ?) AS t', [DETROIT]);
    if (!(z.t instanceof Date)) throw new Error('this MySQL has no named time zones — load them: mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql mysql');
    await dropOwn();
    const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
    for (const t of OWN) {
      const blocks = tableBlocks(lines, t);
      if (blocks.length < 2) throw new Error(`ref/database.sql: ${blocks.length} block(s) for ${t}, expected its CREATE and its ALTERs`);
      for (const sql of blocks) await q(sql);
    }
  });

  afterAll(async () => {
    if (!pool) return;
    await dropOwn();
    await pool.end();
  });

  beforeEach(clear);

  // 2026-12-28 04:30 UTC is 2026-12-27 23:30 in Detroit (UTC-5).
  const NOW = '2026-12-28T04:30:00Z';
  const AT = '2026-12-27 15:00:00';

  describe('what the engine hands back', () => {
    test('the boundary an instant, the id and every count a number, the slug and the values text', async () => {
      await page(7, 'spring');
      await pv(7, AT, { hash: 'aaaaaaaaaaaaaaaa', src: 'flyer', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring 2027', ref_host: 'www.google.com', ad: 'google', host: 'firm.example' });
      await pv(7, AT, { hash: 'aaaaaaaaaaaaaaaa', host: 'firm.example' });
      await pv(7, AT, { hash: 'bbbbbbbbbbbbbbbb', host: 'go.client.example' });
      await pv(7, AT);
      await pv(7, AT);
      const out = await run(7, NOW);
      expect([out.days, out.zone, out.since, out.first_day, out.counting_since]).toEqual([7, DETROIT, '2026-12-21T05:00:00.000Z', '2026-12-21', '2026-12-27']);
      expect(Object.keys(out)).toEqual(['days', 'zone', 'since', 'first_day', 'counting_since', 'pages']);
      // five rows; the hash seen twice is one visitor-day, the two rows with none are one each
      expect(out.pages).toEqual([{
        id: 7, slug: 'spring', visits: 5, visitor_days: 4,
        src: { none: 4, top: [{ value: 'flyer', visits: 1 }], other: 0 },
        utm_source: { none: 4, top: [{ value: 'google', visits: 1 }], other: 0 },
        utm_medium: { none: 4, top: [{ value: 'cpc', visits: 1 }], other: 0 },
        utm_campaign: { none: 4, top: [{ value: 'spring 2027', visits: 1 }], other: 0 },
        ref_host: { none: 4, top: [{ value: 'www.google.com', visits: 1 }], other: 0 },
        ad: { none: 4, top: [{ value: 'google', visits: 1 }], other: 0 },
        host: { none: 2, top: [{ value: 'firm.example', visits: 2 }, { value: 'go.client.example', visits: 1 }], other: 0 },
      }]);
      for (const k of ['id', 'visits', 'visitor_days']) expect([k, typeof out.pages[0][k]]).toEqual([k, 'number']);
    });

    test('a draft and a page nobody opened are listed with zeros, in id order; a visit to a page that is gone is nowhere', async () => {
      // by id, which is neither order of the slugs
      await page(9, 'alpha');
      await page(3, 'mid', 'draft');
      await page(5, 'zeta');
      await pv(404, AT, { host: 'firm.example' });
      const out = await run(7, NOW);
      expect(out.pages.map((p) => [p.id, p.slug, p.visits, p.visitor_days])).toEqual([[3, 'mid', 0, 0], [5, 'zeta', 0, 0], [9, 'alpha', 0, 0]]);
      for (const dim of svc.PAGE_DIMS) expect([dim, of(out, 3)[dim]]).toEqual([dim, EMPTY]);
    });

    test('no page at all: an empty list, and the window all the same', async () => {
      const out = await run(30, NOW);
      expect([out.pages, out.first_day, out.counting_since]).toEqual([[], '2026-11-28', null]);
    });
  });

  describe('the window begins at the firm\'s midnight', () => {
    test('7, 30 and 90 days in Detroit, to the second', async () => {
      await page(1, 'spring');
      await pv(1, '2026-12-21 04:59:59');
      await pv(1, '2026-12-21 05:00:00');
      await pv(1, '2026-11-28 04:59:59');
      await pv(1, '2026-11-28 05:00:00');
      await pv(1, '2026-09-29 03:59:59');       // the 90-day boundary day is in summer time (UTC-4)
      await pv(1, '2026-09-29 04:00:00');
      const w = await run(7, NOW);
      expect([w.since, w.first_day, of(w, 1).visits]).toEqual(['2026-12-21T05:00:00.000Z', '2026-12-21', 1]);
      const m = await run(30, NOW);
      expect([m.since, m.first_day, of(m, 1).visits]).toEqual(['2026-11-28T05:00:00.000Z', '2026-11-28', 3]);
      const y = await run(90, NOW);
      expect([y.since, y.first_day, of(y, 1).visits]).toEqual(['2026-09-29T04:00:00.000Z', '2026-09-29', 5]);
    });

    test('the same instant in another zone is another day; a zone the server does not know is refused', async () => {
      await page(1, 'spring');
      await pv(1, '2026-12-21 22:30:00');
      await pv(1, '2026-12-21 21:59:59');
      const east = await run(7, NOW, 'Asia/Jerusalem');        // 06:30 on the 28th, UTC+2
      expect([east.since, east.first_day, of(east, 1).visits]).toEqual(['2026-12-21T22:00:00.000Z', '2026-12-22', 1]);
      await expect(run(7, NOW, 'Nowhere/Atall')).rejects.toMatchObject({ code: 'BOOKING_STATS_NO_WINDOW' });
    });

    test('with no clock given the server\'s own is read: a visit just made is in, one of 8 days ago is out', async () => {
      await page(1, 'spring');
      await q(`INSERT INTO page_visits (token, kind, target_id, visited_at) VALUES ('${'n'.repeat(22)}', 'page', 1, UTC_TIMESTAMP())`);
      await q(`INSERT INTO page_visits (token, kind, target_id, visited_at) VALUES ('${'o'.repeat(22)}', 'page', 1, UTC_TIMESTAMP() - INTERVAL 8 DAY)`);
      const out = await svc.pageStats(pool, { days: 7, zone: DETROIT });
      expect(of(out, 1).visits).toBe(1);
    });
  });

  describe('a page and a booking view that share an id never mix', () => {
    test('each answer holds its own kind only: visits, visitor-days, every list, and since when it is counted', async () => {
      await page(1, 'spring');
      await view(1, 'consult');
      // the booking page was counted first, months before any landing page
      await visit('booking', 1, '2026-10-02 03:30:00', { host: 'old.example' });
      for (let i = 0; i < 3; i++) await visit('booking', 1, AT, { hash: 'cccccccccccccccc', host: 'book.example', src: 'b-tag', utm_source: 'b-utm', ref_host: 'b.ref.example', ad: 'facebook' });
      await pv(1, '2026-12-24 12:00:00', { hash: 'dddddddddddddddd', host: 'page.example', src: 'p-tag', utm_source: 'p-utm', ref_host: 'p.ref.example', ad: 'google' });
      await pv(1, AT, { hash: 'dddddddddddddddd', host: 'page.example', src: 'p-tag', utm_source: 'p-utm', ref_host: 'p.ref.example', ad: 'google' });
      const pages = await run(7, NOW);
      const views = await runViews(7, NOW);
      const p = of(pages, 1);
      const v = views.views.find((x) => x.id === 1);
      expect([p.slug, p.visits, p.visitor_days]).toEqual(['spring', 2, 1]);
      expect([v.slug, v.visits, v.visitor_days]).toEqual(['consult', 3, 1]);
      expect([p.host, p.src, p.utm_source, p.ref_host, p.ad]).toEqual([
        { none: 0, top: [{ value: 'page.example', visits: 2 }], other: 0 },
        { none: 0, top: [{ value: 'p-tag', visits: 2 }], other: 0 },
        { none: 0, top: [{ value: 'p-utm', visits: 2 }], other: 0 },
        { none: 0, top: [{ value: 'p.ref.example', visits: 2 }], other: 0 },
        { none: 0, top: [{ value: 'google', visits: 2 }], other: 0 },
      ]);
      expect([v.host, v.utm_source, v.ref_host, v.ad]).toEqual([
        { none: 0, top: [{ value: 'book.example', visits: 3 }], other: 0 },
        { none: 0, top: [{ value: 'b-utm', visits: 3 }], other: 0 },
        { none: 0, top: [{ value: 'b.ref.example', visits: 3 }], other: 0 },
        { none: 0, top: [{ value: 'facebook', visits: 3 }], other: 0 },
      ]);
      expect(v.sources.rows).toEqual([{ src: 'b-tag', visits: 3, bookings: 0 }]);
      // since when: each kind by its own first visit, as the firm writes the day
      expect([pages.counting_since, views.counting_since]).toEqual(['2026-12-24', '2026-10-01']);
    });

    test('only booking pages were ever visited: the pages have nothing and are counted since never', async () => {
      await page(1, 'spring');
      await view(1, 'consult');
      await visit('booking', 1, AT, { host: 'book.example' });
      const pages = await run(7, NOW);
      expect([of(pages, 1).visits, of(pages, 1).host, pages.counting_since]).toEqual([0, EMPTY, null]);
      expect((await runViews(7, NOW)).counting_since).toBe('2026-12-27');
    });
  });

  describe('every list is bounded, by the engine, per page', () => {
    test('By host: the ten biggest, the rest in one number, no host apart; a 255-character host whole; another page\'s never mixed in', async () => {
      await page(1, 'spring');
      await page(2, 'fall');
      const LONG = ['h'.repeat(63), 'o'.repeat(63), 's'.repeat(63), 't'.repeat(63)].join('.');
      expect(LONG).toHaveLength(255);
      // twelve hosts: h01 seen 12 times down to h12 seen once; the long one 20 times; three visits with none
      for (let i = 1; i <= 12; i++) {
        for (let n = 0; n <= 12 - i; n++) await pv(1, AT, { host: `h${String(i).padStart(2, '0')}.example` });
      }
      for (let n = 0; n < 20; n++) await pv(1, AT, { host: LONG });
      for (let n = 0; n < 3; n++) await pv(1, AT);
      await pv(2, AT, { host: 'only.example' });
      const out = await run(7, NOW);
      const h = of(out, 1).host;
      expect(of(out, 1).visits).toBe(101);
      expect(h.none).toBe(3);
      expect(h.top).toHaveLength(svc.TOP_VALUES);
      expect(h.top[0]).toEqual({ value: LONG, visits: 20 });
      expect(h.top[1]).toEqual({ value: 'h01.example', visits: 12 });
      expect(h.top[9]).toEqual({ value: 'h09.example', visits: 4 });
      expect(h.other).toBe(6);                                  // h10 three times, h11 twice, h12 once
      expect(h.none + h.other + h.top.reduce((n, r) => n + r.visits, 0)).toBe(101);
      expect(of(out, 2).host).toEqual({ none: 0, top: [{ value: 'only.example', visits: 1 }], other: 0 });
    });

    test('tags: sixty of them and ONE visit with none — ten listed, the rest in other, the one with none still counted apart', async () => {
      await page(1, 'spring');
      for (let i = 1; i <= 60; i++) { await pv(1, AT, { src: 't' + String(i).padStart(2, '0') }); await pv(1, AT, { src: 't' + String(i).padStart(2, '0') }); }
      await pv(1, AT, { src: 't01' });
      await pv(1, AT);
      const s = of(await run(7, NOW), 1).src;
      expect(s.none).toBe(1);
      expect(s.top).toHaveLength(svc.TOP_VALUES);
      expect(s.top.slice(0, 3)).toEqual([{ value: 't01', visits: 3 }, { value: 't02', visits: 2 }, { value: 't03', visits: 2 }]);
      expect(s.other).toBe(122 - 1 - 21);
      // the statement itself never hands over more than its cap for a page, and always the row with no value
      const binds = [];
      for (let i = 0; i < svc.PAGE_DIMS.length; i++) binds.push('page', new Date('2026-12-21T05:00:00Z'), i ? svc.TOP_VALUES + 1 : svc.SOURCE_FETCH + 1);
      const [dims] = await pool.query(svc.BREAKDOWN_SQL, binds);
      const src = dims.filter((r) => r.dim === 'src');
      expect(src).toHaveLength(svc.SOURCE_FETCH + 1);
      expect(src.filter((r) => r.val === null).map((r) => Number(r.n))).toEqual([1]);
      const host = dims.filter((r) => r.dim === 'host');
      expect(host.map((r) => [r.val, Number(r.n)])).toEqual([[null, 122]]);
    });
  });
});
