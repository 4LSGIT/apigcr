// tests/leadsL3d.mysql.test.js
//
/**
 * Leads L3d-1 on a REAL engine: a landing page's visit as the route stores it
 * (routes/pageLanding.js POST /p/:slug/visit → services/pageVisitService.js),
 * and the served host as a value of the booking page's counts
 * (services/bookingStatsService.js).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l3d_test \
 *     npx jest tests/leadsL3d.mysql.test.js --runInBand
 * The database name must end in _test (never point it at the default port —
 * on a dev machine that IS production). The suite creates the database when
 * it is absent, DROPs and rebuilds the five tables it touches FROM
 * ref/database.sql (pages, page_visits, page_visit_salts, appts,
 * booking_views — live types and indexes; sibling twins make some of these
 * too, so each run starts from its own, and this twin has its OWN database)
 * and drops them when done. It NEEDS THE SERVER'S NAMED TIME ZONES
 * (mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql mysql) for the counts'
 * window, and says so in its first hook when they are missing.
 *
 * WHAT ONLY AN ENGINE CAN SHOW
 *   - A PAGE'S VISIT IS A ROW THE COLUMNS TAKE: kind 'page' fits the column,
 *     target_id is the page's id as mysql2 hands it over (a number), the host
 *     and every value come back as written, every dropped value a real NULL,
 *     visited_at the server's UTC clock.
 *   - A LIST IN THE BODY NEVER REACHES A STATEMENT AS A LIST (mysql2 would
 *     write it as a bare list): the row is stored with NULLs.
 *   - A PAGE AND A BOOKING VIEW CAN SHARE AN ID: pages.id 1 and
 *     booking_views.id 1 are two things, and a page's visits are never in a
 *     booking view's counts, nor in its host split.
 *   - THE HOST SPLIT is cut by the engine like the other values: the rows
 *     with no host kept apart as "none", the ten biggest listed, the rest one
 *     "other" number, another view's hosts never mixed in — and the counts
 *     are numbers.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const mysql = require('mysql2/promise');

jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const { checkTwinUrl } = require('./helpers/twinUrl');
const { alert } = require('../lib/alerting');
const stats = require('../services/bookingStatsService');
const pageLanding = require('../routes/pageLanding');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not the default, no socket path, a *_test
// database); refused, the suite is skipped — no hook runs, nothing connects.
// Every connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadsL3d.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const GC = 'utf8mb4_general_ci';
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const OWN = ['pages', 'page_visits', 'page_visit_salts', 'appts', 'booking_views'];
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

d('leads L3d-1: a landing page\'s visit, and the host in the counts (real engine)', () => {
  let pool;
  let server;
  let base;
  let token = 0;
  let ipN = 0;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const dropOwn = async () => { for (const t of OWN) await q(`DROP TABLE IF EXISTS \`${t}\``); };
  const clear = async () => { for (const t of OWN) await q(`DELETE FROM \`${t}\``); };
  const page = async (slug, status = 'live') => (await q('INSERT INTO pages (slug, html, status) VALUES (?, ?, ?)', [slug, '<h1>' + slug + '</h1>', status])).insertId;
  const view = (id, slug) => q(
    `INSERT INTO booking_views (id, slug, provider_ids, appt_type, appt_length, title, source_tag)
     VALUES (?, ?, '[1]', 'Consult', 30, ?, NULL)`, [id, slug, slug]);
  // at: 'YYYY-MM-DD HH:MM:SS' UTC, as the service writes visited_at
  const visit = (kind, targetId, at, host) => q(
    'INSERT INTO page_visits (token, kind, target_id, host, visited_at) VALUES (?, ?, ?, ?, ?)',
    [String(++token).padStart(22, '0'), kind, targetId, host === undefined ? null : host, at]);
  const report = (slug, body, host = 'go.client.example') => fetch(`${base}/p/${slug}/visit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-original-host': host, 'x-forwarded-for': `10.51.0.${++ipN}`, 'user-agent': 'L3d-Twin/1.0' },
    body: JSON.stringify(body),
  });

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
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(pageLanding);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    if (server) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
    if (!pool) return;
    await dropOwn();
    await pool.end();
  });

  beforeEach(async () => { await clear(); alert.mockClear(); });

  test('the route stores a page\'s visit: kind page, the page\'s id, the host, the values — and the engine\'s own UTC clock', async () => {
    await page('filler');
    const id = await page('funnel');
    expect(typeof id).toBe('number');
    const res = await report('FUNNEL', { src: 'FB-Ad', utm_source: ' Facebook ', utm_medium: 'cpc', utm_campaign: 'New Year', ref: 'L.Facebook.com', ad: 'facebook', gclid: 'CLICKID' });
    expect(res.status).toBe(200);
    const { v } = await res.json();
    const rows = await q(`SELECT token, kind, target_id, host, src, utm_source, utm_medium, utm_campaign, ref_host, ad, visitor_day_hash, appt_id,
                                 ABS(TIMESTAMPDIFF(SECOND, visited_at, UTC_TIMESTAMP())) AS age FROM page_visits`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      token: v, kind: 'page', target_id: id, host: 'go.client.example',
      src: 'fb-ad', utm_source: 'facebook', utm_medium: 'cpc', utm_campaign: 'new year', ref_host: 'l.facebook.com', ad: 'facebook',
      visitor_day_hash: expect.stringMatching(/^[0-9a-f]{16}$/), appt_id: null, age: expect.any(Number),
    });
    expect(rows[0].age).toBeLessThan(5);
    expect(typeof rows[0].target_id).toBe('number');
    expect(alert).not.toHaveBeenCalled();
    // the day's key was made by this visit
    expect((await q('SELECT COUNT(*) AS n FROM page_visit_salts'))[0].n).toBe(1);
  });

  test('a list, an object and a number in the body: stored as NULLs, never bound as a list; a draft and an unknown slug store nothing', async () => {
    const id = await page('funnel');
    await page('hidden', 'draft');
    expect((await report('funnel', { src: ['a', 'b'], utm_source: { x: 1 }, utm_medium: 0, utm_campaign: [0], ref: ['evil.example'], ad: ['google'] })).status).toBe(200);
    expect((await report('hidden', { src: 'a' })).status).toBe(200);
    expect((await report('nobody', { src: 'a' })).status).toBe(200);
    const rows = await q('SELECT kind, target_id, src, utm_source, utm_medium, utm_campaign, ref_host, ad FROM page_visits');
    expect(rows).toEqual([{ kind: 'page', target_id: id, src: null, utm_source: null, utm_medium: null, utm_campaign: null, ref_host: null, ad: null }]);
    expect(alert).not.toHaveBeenCalled();
  });

  test('a booking visit named by a booking is still found by kind: a page\'s visit with the same token shape and target is not a booking page\'s', async () => {
    const svc = require('../services/pageVisitService');
    const id = await page('funnel');
    const { v } = await (await report('funnel', { src: 'a' })).json();
    expect(await svc.findBookingVisit(pool, { token: v, viewId: id })).toBe(null);
    await q('UPDATE page_visits SET kind = ? WHERE token = ?', ['booking', v]);
    expect(await svc.findBookingVisit(pool, { token: v, viewId: id })).toMatchObject({ v: 1, host: 'go.client.example', src: 'a' });
  });

  describe('the host in a booking view\'s counts', () => {
    const NOW = '2026-12-28T17:00:00Z';
    const AT = '2026-12-28 15:00:00';
    const run = () => stats.stats(pool, { days: 7, zone: DETROIT, now: new Date(NOW) });
    const of = (out, id) => out.views.find((v) => v.id === id);

    test('by host, biggest first, "none" apart; a page with the view\'s id and another view are never mixed in; numbers, not strings', async () => {
      await view(1, 'consult');
      await view(2, 'mediate');
      for (let i = 0; i < 3; i++) await visit('booking', 1, AT, '4lsg.com');
      for (let i = 0; i < 5; i++) await visit('booking', 1, AT, 'go.client.example');
      await visit('booking', 1, AT, null);
      await visit('booking', 1, AT);
      await visit('booking', 2, AT, 'other.example');
      // a landing page whose id is 1: seven visits on a host of its own
      for (let i = 0; i < 7; i++) await visit('page', 1, AT, 'page-only.example');
      // out of the window
      await visit('booking', 1, '2026-12-01 15:00:00', 'old.example');
      const out = await run();
      expect(of(out, 1).visits).toBe(10);
      expect(of(out, 1).host).toEqual({ none: 2, top: [{ value: 'go.client.example', visits: 5 }, { value: '4lsg.com', visits: 3 }], other: 0 });
      expect(of(out, 2).host).toEqual({ none: 0, top: [{ value: 'other.example', visits: 1 }], other: 0 });
      for (const v of out.views) for (const r of v.host.top) expect([typeof r.value, typeof r.visits]).toEqual(['string', 'number']);
      expect(JSON.stringify(out)).not.toContain('page-only.example');
      expect(JSON.stringify(out)).not.toContain('old.example');
      // the other values are as they were: this view's visits carried none of them
      expect(of(out, 1).ref_host).toEqual({ none: 10, top: [], other: 0 });
    });

    test('more hosts than are listed: the ten biggest, the rest in "other", and the three parts add up to the view\'s visits', async () => {
      await view(1, 'consult');
      let total = 0;
      for (let h = 1; h <= 13; h++) {
        for (let i = 0; i < h; i++) { await visit('booking', 1, AT, `h${String(h).padStart(2, '0')}.example`); total++; }
      }
      await visit('booking', 1, AT, null); total++;
      const v = of(await run(), 1);
      expect(v.visits).toBe(total);
      expect(v.host.none).toBe(1);
      expect(v.host.top.map((r) => r.value)).toEqual(['h13', 'h12', 'h11', 'h10', 'h09', 'h08', 'h07', 'h06', 'h05', 'h04'].map((n) => n + '.example'));
      expect(v.host.top.map((r) => r.visits)).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 4]);
      expect(v.host.other).toBe(3 + 2 + 1);
      expect(v.host.none + v.host.other + v.host.top.reduce((s, r) => s + r.visits, 0)).toBe(total);
    });

    test('a view with no visits has the host entry all the same', async () => {
      await view(1, 'consult');
      expect(of(await run(), 1).host).toEqual({ none: 0, top: [], other: 0 });
    });
  });
});

// twin: db-free — runs with no URL; it builds no connection
describe('leads L3d-1: the statements (no engine)', () => {
  test('the host is one of the per-view value lists, cut like the others, and the counts are a booking page\'s only', () => {
    expect(stats.VALUE_DIMS).toContain('host');
    expect(stats.BREAKDOWN_SQL).toContain("SELECT 'host' AS dim, view_id, val, n FROM (");
    expect(stats.BREAKDOWN_SQL).toContain('ROW_NUMBER() OVER (PARTITION BY target_id ORDER BY (host IS NULL) DESC, COUNT(*) DESC, host) AS rn');
    expect(stats.BREAKDOWN_SQL.split('WHERE kind = ? AND visited_at >= ?')).toHaveLength(stats.VALUE_DIMS.length + 2);
    expect(stats.VISITS_SQL).toContain('WHERE kind = ? AND visited_at >= ?');
  });
});
