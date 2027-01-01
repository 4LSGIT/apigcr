// tests/leadsL3b.mysql.test.js
//
/**
 * Leads L3b on a REAL engine: the counts of a booking page
 * (services/bookingStatsService.js) over the real tables.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l3b_test \
 *     npx jest tests/leadsL3b.mysql.test.js --runInBand
 * The database name must end in _test (never point it at 3306 — on a dev
 * machine that IS production). The suite creates the database when it is
 * absent, DROPs and rebuilds the three tables it reads FROM ref/database.sql
 * (page_visits, appts, booking_views — live types and indexes; sibling twins
 * make these too, so each run starts from its own) and drops them when done.
 * It NEEDS THE SERVER'S NAMED TIME ZONES (mysql_tzinfo_to_sql
 * /usr/share/zoneinfo | mysql mysql): the window begins at the firm's
 * midnight, which the engine works out from a zone NAME. Without them the
 * suite fails in its first hook and says so.
 *
 * WHAT ONLY AN ENGINE CAN SHOW
 *   - THE WINDOW BEGINS AT THE FIRM'S MIDNIGHT, as the engine reads a named
 *     zone: a visit and a booking one second before it are out, at it are in;
 *     the same instant read in another zone is another day; across a change
 *     of clocks the boundary keeps the offset of ITS day, not today's.
 *   - A zone the server does not know is REFUSED (the engine answers NULL),
 *     never read as "nothing happened".
 *   - What mysql2 hands back: the boundary a Date, the counts numbers after
 *     the service (COUNT + SUM is a DECIMAL, a string on the wire).
 *   - COUNT(DISTINCT) leaves NULL hashes out, so they are added one each.
 *   - The window function's cut: the "none" group always kept, the top rows
 *     per view and no more, another view's rows never mixed in.
 *   - A reschedule successor, an appointment with no view and one with no
 *     creation time are not bookings; a canceled one is.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const { checkTwinUrl } = require('./helpers/twinUrl');
const svc = require('../services/bookingStatsService');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadsL3b.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const GC = 'utf8mb4_general_ci';
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const OWN = ['page_visits', 'appts', 'booking_views'];
const DETROIT = 'America/Detroit';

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

d('leads L3b: the counts of a booking page (real engine)', () => {
  let pool;
  let token = 0;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const dropOwn = async () => { for (const t of OWN) await q(`DROP TABLE IF EXISTS \`${t}\``); };
  const clear = async () => { for (const t of OWN) await q(`DELETE FROM \`${t}\``); };

  const view = (id, slug, sourceTag = null) => q(
    `INSERT INTO booking_views (id, slug, provider_ids, appt_type, appt_length, title, source_tag)
     VALUES (?, ?, '[1]', 'Consult', 30, ?, ?)`, [id, slug, slug, sourceTag]);
  // at: 'YYYY-MM-DD HH:MM:SS' UTC, as the service writes visited_at
  const visit = (viewId, at, v = {}) => q(
    `INSERT INTO page_visits (token, kind, target_id, visited_at, src, utm_source, utm_medium, utm_campaign, ref_host, ad, visitor_day_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [String(++token).padStart(22, '0'), v.kind || 'booking', viewId, at,
      v.src === undefined ? null : v.src, v.utm_source || null, v.utm_medium || null, v.utm_campaign || null,
      v.ref_host || null, v.ad || null, v.hash === undefined ? null : v.hash]);
  const appt = async (viewId, createdAt, a = {}) => (await q(
    `INSERT INTO appts (appt_case_id, appt_status, appt_date, appt_gcal, appt_ref_id, appt_note, appt_platform,
                        appt_create_date, appt_source, appt_view_id, rescheduled_from_appt_id)
     VALUES ('', ?, '2027-01-05 10:00:00', '', '', '', 'telephone', ?, ?, ?, ?)`,
    [a.status || 'Scheduled', createdAt, a.source === undefined ? null : a.source, viewId, a.from || null])).insertId;
  const run = (days, now, zone = DETROIT) => svc.stats(pool, { days, zone, now: new Date(now) });
  const of = (out, id) => out.views.find((v) => v.id === id);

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

  // ── the window ───────────────────────────────────────────────────────────
  describe('the window begins at the firm\'s midnight', () => {
    // 2026-12-28 04:30 UTC is 2026-12-27 23:30 in Detroit (UTC-5).
    const NOW = '2026-12-28T04:30:00Z';

    test('7 days in Detroit: from the firm\'s midnight six days back, to the second, for visits and for bookings', async () => {
      await view(1, 'consult');
      await visit(1, '2026-12-21 04:59:59');
      await visit(1, '2026-12-21 05:00:00');
      await visit(1, '2026-12-28 04:29:00');
      await appt(1, '2026-12-21 04:59:59');
      await appt(1, '2026-12-21 05:00:00');
      const out = await run(7, NOW);
      expect([out.days, out.zone, out.since, out.first_day]).toEqual([7, DETROIT, '2026-12-21T05:00:00.000Z', '2026-12-21']);
      expect([of(out, 1).visits, of(out, 1).bookings]).toEqual([2, 1]);
    });

    test('30 and 90 days reach further back by whole firm days', async () => {
      await view(1, 'consult');
      await visit(1, '2026-11-28 04:59:59');
      await visit(1, '2026-11-28 05:00:00');
      await visit(1, '2026-09-29 03:59:59');     // 90 days: the boundary day is in summer time (UTC-4)
      await visit(1, '2026-09-29 04:00:00');
      const m = await run(30, NOW);
      expect([m.since, m.first_day, of(m, 1).visits]).toEqual(['2026-11-28T05:00:00.000Z', '2026-11-28', 1]);
      const y = await run(90, NOW);
      expect([y.since, y.first_day, of(y, 1).visits]).toEqual(['2026-09-29T04:00:00.000Z', '2026-09-29', 3]);
    });

    test('the same instant in another zone is another day', async () => {
      await view(1, 'consult');
      await visit(1, '2026-12-21 22:30:00');
      await visit(1, '2026-12-21 21:59:59');
      const utc = await run(7, NOW, 'UTC');                    // 04:30 on the 28th
      expect([utc.since, utc.first_day, of(utc, 1).visits]).toEqual(['2026-12-22T00:00:00.000Z', '2026-12-22', 0]);
      const east = await run(7, NOW, 'Asia/Jerusalem');        // 06:30 on the 28th, UTC+2
      expect([east.since, east.first_day, of(east, 1).visits]).toEqual(['2026-12-21T22:00:00.000Z', '2026-12-22', 1]);
    });

    test('across a change of clocks the boundary has the offset of its own day', async () => {
      // 2026-03-10 12:00 UTC is 08:00 in Detroit, in summer time since the 8th (UTC-4).
      // Six days back is the 4th, still winter time: its midnight is 05:00 UTC, not 04:00.
      await view(1, 'consult');
      await visit(1, '2026-03-04 04:30:00');
      await visit(1, '2026-03-04 05:00:00');
      const out = await run(7, '2026-03-10T12:00:00Z');
      expect([out.since, out.first_day, of(out, 1).visits]).toEqual(['2026-03-04T05:00:00.000Z', '2026-03-04', 1]);
    });

    test('with no clock given the server\'s own is read: a visit just made is in, one of 8 days ago is out', async () => {
      await view(1, 'consult');
      await q(`INSERT INTO page_visits (token, kind, target_id, visited_at) VALUES ('${'n'.repeat(22)}', 'booking', 1, UTC_TIMESTAMP())`);
      await q(`INSERT INTO page_visits (token, kind, target_id, visited_at) VALUES ('${'o'.repeat(22)}', 'booking', 1, UTC_TIMESTAMP() - INTERVAL 8 DAY)`);
      const out = await svc.stats(pool, { days: 7, zone: DETROIT });
      expect(of(out, 1).visits).toBe(1);
      const [[srv]] = await pool.query('SELECT DATE_FORMAT(DATE(CONVERT_TZ(UTC_TIMESTAMP(), \'+00:00\', ?)) - INTERVAL 6 DAY, \'%Y-%m-%d\') AS d', [DETROIT]);
      expect(out.first_day).toBe(srv.d);
    });

    test('a zone the server does not know is refused, not read as an empty window', async () => {
      await view(1, 'consult');
      await visit(1, '2026-12-27 12:00:00');
      await expect(run(7, NOW, 'Nowhere/Atall')).rejects.toMatchObject({ code: 'BOOKING_STATS_NO_WINDOW' });
    });

    test('the boundary comes back from the engine as a Date, and is bound as one', async () => {
      const [[w]] = await pool.query(svc.WINDOW_SQL, [DETROIT, 6, DETROIT, DETROIT, 6, 'booking', DETROIT, new Date(NOW)]);
      expect(w.since).toBeInstanceOf(Date);
      expect(w.since.toISOString()).toBe('2026-12-21T05:00:00.000Z');
      expect(typeof w.first_day).toBe('string');
    });

    test('counting_since is the firm\'s day of the first booking visit ever recorded, whatever the window; null with none', async () => {
      await view(1, 'consult');
      expect((await run(7, NOW)).counting_since).toBeNull();
      await visit(1, '2026-09-01 12:00:00', { kind: 'page' });   // a landing page's visit is not a booking page's (leads L3d)
      expect((await run(7, NOW)).counting_since).toBeNull();
      await visit(1, '2026-10-02 03:30:00');      // the evening of the 1st in Detroit (UTC-4)
      await visit(1, '2026-12-27 12:00:00');
      expect((await run(7, NOW)).counting_since).toBe('2026-10-01');
    });
  });

  // ── visits ───────────────────────────────────────────────────────────────
  describe('visits and visitor-days', () => {
    const NOW = '2026-12-28T18:00:00Z';
    const AT = '2026-12-28 15:00:00';

    test('every row is a visit; a hash seen twice is one visitor-day; a row without a hash is one each', async () => {
      await view(1, 'consult');
      await view(2, 'mediate');
      await visit(1, AT, { hash: 'aaaaaaaaaaaaaaaa' });
      await visit(1, AT, { hash: 'aaaaaaaaaaaaaaaa' });
      await visit(1, AT, { hash: 'bbbbbbbbbbbbbbbb' });
      await visit(1, AT);
      await visit(1, AT);
      await visit(2, AT, { hash: 'aaaaaaaaaaaaaaaa' });
      const out = await run(7, NOW);
      expect([of(out, 1).visits, of(out, 1).visitor_days]).toEqual([5, 4]);
      expect([of(out, 2).visits, of(out, 2).visitor_days]).toEqual([1, 1]);
      expect(typeof of(out, 1).visitor_days).toBe('number');
    });

    test('a view nobody opened is listed with zeros; a visit of another kind, or to a view that is gone, is nowhere', async () => {
      await view(1, 'consult');
      await view(2, 'mediate', 'med');
      await visit(1, AT, { kind: 'landing' });
      await visit(99, AT);
      const out = await run(7, NOW);
      expect(out.views.map((v) => [v.id, v.slug, v.visits, v.visitor_days, v.bookings])).toEqual([[1, 'consult', 0, 0, 0], [2, 'mediate', 0, 0, 0]]);
      expect(of(out, 1).sources).toEqual({ none: { visits: 0, bookings: 0 }, rows: [], other: { visits: 0, bookings: 0 } });
      expect(of(out, 1).utm_source).toEqual({ none: 0, top: [], other: 0 });
    });
  });

  // ── bookings ─────────────────────────────────────────────────────────────
  describe('bookings', () => {
    const NOW = '2026-12-28T18:00:00Z';
    const AT = '2026-12-28 15:00:00';

    test('made on the view inside the window, whatever became of it; a reschedule successor is not a new booking', async () => {
      await view(1, 'consult');
      await view(2, 'mediate');
      const first = await appt(1, AT, { status: 'Rescheduled' });
      await appt(1, AT, { from: first });                    // its successor
      await appt(1, AT, { status: 'Canceled' });
      await appt(1, AT, { status: 'No Show' });
      await appt(1, null);                                   // no creation time
      await appt(null, AT);                                  // made by staff, on no view
      await appt(1, '2026-12-01 15:00:00');                  // before the window
      await appt(2, AT);
      const out = await run(7, NOW);
      expect([of(out, 1).bookings, of(out, 2).bookings]).toEqual([3, 1]);
    });

    test('the successor of a booking made before the window is still not a booking', async () => {
      await view(1, 'consult');
      const old = await appt(1, '2026-12-01 15:00:00', { status: 'Rescheduled' });
      await appt(1, AT, { from: old });
      expect(of(await run(7, NOW), 1).bookings).toBe(0);
    });
  });

  // ── by source ────────────────────────────────────────────────────────────
  describe('by source', () => {
    const NOW = '2026-12-28T18:00:00Z';
    const AT = '2026-12-28 15:00:00';

    test('visits by the page\'s tag beside bookings by the tag read out of appt_source, per view', async () => {
      await view(1, 'consult', 'web:google');     // a view tag that itself holds a ':'
      await view(2, 'mediate');
      for (let i = 0; i < 3; i++) await visit(1, AT, { src: 'site-a' });
      await visit(1, AT, { src: 'site-b' });
      await visit(1, AT);
      await visit(1, AT);
      await visit(2, AT, { src: 'site-a' });
      await appt(1, AT, { source: 'web:google' });             // untagged: the view's own tag, whole
      await appt(1, AT, { source: 'web:google:site-b' });
      await appt(1, AT, { source: 'web:google:site-b' });
      await appt(1, AT, { source: 'web:google:flyer' });       // booked, and no visit carried it
      await appt(1, AT, { source: 'web:google:site-b', from: 1 });   // a successor carries the source; not counted
      await appt(2, AT, { source: 'mediate:site-a' });
      await appt(2, AT, { source: null });
      const out = await run(7, NOW);
      expect(of(out, 1).sources).toEqual({
        none: { visits: 2, bookings: 1 },
        rows: [
          { src: 'site-b', visits: 1, bookings: 2 },
          { src: 'flyer', visits: 0, bookings: 1 },
          { src: 'site-a', visits: 3, bookings: 0 },
        ],
        other: { visits: 0, bookings: 0 },
      });
      expect(of(out, 2).sources).toEqual({
        none: { visits: 0, bookings: 1 },
        rows: [{ src: 'site-a', visits: 1, bookings: 1 }],
        other: { visits: 0, bookings: 0 },
      });
    });

    test('the other values of a visit: the top ten of each, none apart, the rest in one number', async () => {
      await view(1, 'consult');
      await view(2, 'mediate');
      // twelve utm_source values, v01 seen 12 times down to v12 seen once; three visits with none
      for (let i = 1; i <= 12; i++) {
        for (let n = 0; n <= 12 - i; n++) await visit(1, AT, { utm_source: 'v' + String(i).padStart(2, '0'), utm_medium: 'cpc', ref_host: i % 2 ? 'a.example' : 'b.example' });
      }
      for (let n = 0; n < 3; n++) await visit(1, AT, { utm_campaign: 'spring', ad: n ? 'google' : 'facebook' });
      await visit(2, AT, { utm_source: 'zz' });
      const v = of(await run(7, NOW), 1);
      expect(v.visits).toBe(81);
      expect(v.utm_source.none).toBe(3);
      expect(v.utm_source.top).toHaveLength(svc.TOP_VALUES);
      expect(v.utm_source.top[0]).toEqual({ value: 'v01', visits: 12 });
      expect(v.utm_source.top[9]).toEqual({ value: 'v10', visits: 3 });
      expect(v.utm_source.other).toBe(3);                      // v11 twice, v12 once
      expect(v.utm_medium).toEqual({ none: 3, top: [{ value: 'cpc', visits: 78 }], other: 0 });
      expect(v.utm_campaign).toEqual({ none: 78, top: [{ value: 'spring', visits: 3 }], other: 0 });
      expect(v.ref_host).toEqual({ none: 3, top: [{ value: 'a.example', visits: 42 }, { value: 'b.example', visits: 36 }], other: 0 });
      expect(v.ad).toEqual({ none: 78, top: [{ value: 'google', visits: 2 }, { value: 'facebook', visits: 1 }], other: 0 });
    });

    test('more tags than are read: ten listed, the rest in other, and a booked tag that was not read has no visits of its own', async () => {
      await view(1, 'consult');
      const rows = [];
      // 60 tags, one visit each; t01 and t02 twice. zz-last sorts after all of them.
      for (let i = 1; i <= 60; i++) rows.push('t' + String(i).padStart(2, '0'));
      rows.push('t01', 't02', 'zz-last');
      for (const src of rows) await visit(1, AT, { src });
      await visit(1, AT);
      await appt(1, AT, { source: 'consult:zz-last' });
      await appt(1, AT, { source: 'consult:t40' });
      const s = of(await run(7, NOW), 1).sources;
      expect(s.rows).toHaveLength(svc.SOURCE_ROWS);
      expect(s.rows.slice(0, 4)).toEqual([
        { src: 't40', visits: 1, bookings: 1 },
        { src: 'zz-last', visits: null, bookings: 1 },         // not among the 50 read
        { src: 't01', visits: 2, bookings: 0 },
        { src: 't02', visits: 2, bookings: 0 },
      ]);
      expect(s.none).toEqual({ visits: 1, bookings: 0 });
      // 64 visits: 1 none, 1 + 2 + 2 + 6 listed, the remaining 52 (zz-last's among them) in other
      expect(s.other).toEqual({ visits: 52, bookings: 0 });
      const listed = s.rows.reduce((n, r) => n + (r.visits || 0), 0);
      expect(s.none.visits + listed + s.other.visits).toBe(64);
    });

    test('the engine\'s cut is per view and keeps the visits with no tag, however many tags outnumber them', async () => {
      await view(1, 'consult');
      await view(2, 'mediate');
      // 55 tags seen twice each, and ONE visit with no tag: by count alone it would be cut
      for (let i = 1; i <= 55; i++) { await visit(1, AT, { src: 'a' + i }); await visit(1, AT, { src: 'a' + i }); }
      await visit(1, AT);
      await visit(2, AT, { src: 'only' });
      const since = new Date('2026-12-22T05:00:00Z');
      const binds = [];
      for (let i = 0; i < 1 + svc.VALUE_DIMS.length; i++) binds.push('booking', since, i ? svc.TOP_VALUES + 1 : svc.SOURCE_FETCH + 1);
      const [dims] = await pool.query(svc.BREAKDOWN_SQL, binds);
      const src = dims.filter((r) => r.dim === 'src');
      const one = src.filter((r) => Number(r.view_id) === 1);
      expect(one).toHaveLength(51);
      expect(one.filter((r) => r.val === null).map((r) => Number(r.n))).toEqual([1]);
      expect(src.filter((r) => Number(r.view_id) === 2).map((r) => [r.val, Number(r.n)])).toEqual([['only', 1]]);
      const out = await run(7, NOW);
      expect(of(out, 1).sources.none).toEqual({ visits: 1, bookings: 0 });
      expect(of(out, 1).sources.other.visits).toBe(111 - 1 - 20);
      expect(of(out, 2).sources.rows).toEqual([{ src: 'only', visits: 1, bookings: 0 }]);
    });
  });
});
