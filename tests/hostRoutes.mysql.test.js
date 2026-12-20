/**
 * Hosts-routes S2 — host_routes and services/hostRouteService on the real engine.
 *
 * The table is built by the migration's OWN run() (scripts/hostRoutesS2Migrate.js),
 * beside real `pages`, `booking_views`, `form_templates` and `redirects`
 * lifted from ref/database.sql, so this twin proves what a mock cannot:
 *   - the script's CREATE is accepted, its CHECK / --apply / rerun lines are
 *     what Fred will read, and assertShape refuses a table that is not the one
 *     the code depends on;
 *   - UNIQUE(host, path) is the engine's to refuse — for the ROOT too (path is
 *     the empty string, not NULL, for exactly this) and case-insensitively;
 *   - the target lookup's `WHERE slug = ?` answers under the tables' own
 *     collation, and the stored target is the table's spelling;
 *   - tinyint(1) columns reach JS as numbers and leave the service as booleans;
 *     the lookup's `active = 1` predicate hides a switched-off row.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds host_routes, pages,
 * booking_views, form_templates and redirects.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_hostroutes_test npx jest tests/hostRoutes.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const firmConfig = require('../lib/firmConfig');
const { seedPublicHosts } = require('./helpers/publicHostsSeed');
const svc = require('../services/hostRouteService');
const migrate = require('../scripts/hostRoutesS2Migrate');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[hostRoutes.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TARGET_TABLES = ['pages', 'booking_views', 'form_templates', 'redirects'];

/** A table's CREATE from ref/database.sql — line-based: COMMENTs contain ';'. */
function tableDdl(name) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('CREATE TABLE `' + name + '`'));
  if (i < 0) throw new Error(name + ' missing from ref/database.sql');
  const out = [];
  for (let j = i; j < lines.length; j++) { out.push(lines[j]); if (/^\) ENGINE=.*;$/.test(lines[j])) break; }
  return out.join('\n').replace(/;$/, '');
}

suite('host_routes on the real engine', () => {
  let conn;
  const check = [];
  const apply = [];
  const saved = {};

  beforeAll(async () => {
    for (const k of ['APP_URL']) saved[k] = process.env[k];
    seedPublicHosts('4lsg.com,www.4lsg.com');
    process.env.APP_URL = 'https://app.4lsg.com';
    firmConfig._test({ resetCache: true });

    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['host_routes', ...TARGET_TABLES]) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of TARGET_TABLES) await conn.query(tableDdl(t));

    await migrate.run(conn, { apply: false, log: (s) => check.push(s) });
    await migrate.run(conn, { apply: true, log: (s) => apply.push(s) });

    await conn.query("INSERT INTO pages (id, slug, html, status) VALUES (1, 'promo', '<h1>x</h1>', 'live'), (2, 'ch7', '<h1>y</h1>', 'draft')");
    await conn.query(
      `INSERT INTO booking_views (id, slug, provider_ids, appt_type, appt_length, title)
       VALUES (1, 'Mediate', '[1]', 'Mediation', 60, 'Mediation'), (2, 'bk-consult', '[1]', 'Consult', 30, 'Consult')`);
    // relaxed sql_mode: NOT-NULL columns without a default take their implicit default
    await conn.query("INSERT INTO form_templates (id, form_key) VALUES (1, 'intake_form')");
    await conn.query("INSERT INTO redirects (id, slug, target_url) VALUES (1, 'Payment', 'https://example.com/pay')");
  });
  afterAll(async () => {
    for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    firmConfig._test({ resetCache: true });
    if (conn) await conn.end();
  });
  beforeEach(async () => { svc._reset(); await conn.query('DELETE FROM host_routes'); });

  test('CHECK wrote nothing and named the next command; --apply created the table; both end on one GO line', () => {
    expect(check).toEqual([
      'host_routes table: to create',
      '\nGO — CHECK passed, nothing written. Next: node scripts/hostRoutesS2Migrate.js --apply',
    ]);
    expect(apply).toEqual([
      'host_routes table: to create',
      '  ✓ created host_routes',
      '\nGO — host_routes exists, empty, shape verified. Next: land hosts-routes S2.',
    ]);
  });

  test('a rerun, CHECK or --apply, finds nothing left to do', async () => {
    for (const [applyFlag, last] of [[false, '\nGO — CHECK passed, nothing left to do.'], [true, '\nGO — nothing left to do.']]) {
      const out = [];
      await migrate.run(conn, { apply: applyFlag, log: (s) => out.push(s) });
      expect(out).toEqual(['host_routes table: present, shape correct', last]);
    }
  });

  test('the wrong database is refused before anything is created', async () => {
    await conn.query('RENAME TABLE redirects TO redirects_away');
    try {
      await expect(migrate.run(conn, { apply: true, log: () => {} })).rejects.toThrow(/redirects is missing — this is not the expected database/);
    } finally {
      await conn.query('RENAME TABLE redirects_away TO redirects');
    }
  });

  test('assertShape refuses a host_routes that is not the table the code depends on', async () => {
    const rebuild = async () => { await conn.query('DROP TABLE host_routes'); await migrate.run(conn, { apply: true, log: () => {} }); };
    const tamper = [
      ['ALTER TABLE host_routes DROP INDEX uq_host_routes_host_path', /no unique key over exactly \(host, path\)/],
      ['ALTER TABLE host_routes DROP INDEX uq_host_routes_host_path, ADD UNIQUE KEY u2 (path, host)', /no unique key over exactly \(host, path\)/],
      ['ALTER TABLE host_routes DROP INDEX uq_host_routes_host_path, ADD KEY k2 (host, path)', /no unique key over exactly \(host, path\)/],
      ['ALTER TABLE host_routes MODIFY `path` varchar(255) DEFAULT NULL', /host_routes\.path has the wrong shape/],
      ["ALTER TABLE host_routes MODIFY `path` varchar(255) NOT NULL DEFAULT '/'", /path defaults to "\/"/],
      // defaults the service leaves to the table: an address born switched off, or in no mode
      ["ALTER TABLE host_routes MODIFY `active` tinyint(1) NOT NULL DEFAULT '0'", /host_routes\.active defaults to "0", not "1"/],
      ['ALTER TABLE host_routes MODIFY `mode` varchar(20) NOT NULL', /host_routes\.mode defaults to null, not "serve"/],
      ["ALTER TABLE host_routes MODIFY `is_site` tinyint(1) NOT NULL DEFAULT '1'", /host_routes\.is_site defaults to "1", not "0"/],
      ['ALTER TABLE host_routes ADD COLUMN extra int', /unexpected column extra/],
      ['ALTER TABLE host_routes DROP COLUMN src_tag', /without the column src_tag/],
      ['ALTER TABLE host_routes CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin', /collation utf8mb4_bin/],
      ['ALTER TABLE host_routes MODIFY `id` int unsigned NOT NULL', /not an auto-increment primary key/],
    ];
    try {
      for (const [ddl, re] of tamper) {
        await conn.query(ddl);
        await expect(migrate.run(conn, { apply: true, log: () => {} })).rejects.toThrow(re);
        await rebuild();
      }
    } finally {
      await rebuild();
    }
  });

  test('one of each kind: the target is found under the table\'s collation and stored in its spelling', async () => {
    const page = await svc.create(conn, { host: '4lsg.com', path: '/offer', kind: 'page', target: 'PROMO' }, 6);
    const booking = await svc.create(conn, { host: '4lsg.com', path: '/booknow', kind: 'booking', target: 'mediate', src_tag: 'Ads' }, 6);
    const form = await svc.create(conn, { host: '4lsg.com', path: '/apply', kind: 'form', target: 'intake_form' }, 6);
    const redirect = await svc.create(conn, { host: 'www.4lsg.com', path: '', kind: 'redirect', target: 'payment', mode: 'redirect' }, 6);

    // mode, is_site and active were not sent: the table's defaults
    expect(page).toMatchObject({ host: '4lsg.com', path: '/offer', kind: 'page', target: 'promo', mode: 'serve', src_tag: null, is_site: false, active: true, created_by: 6, updated_by: null });
    expect(booking).toMatchObject({ target: 'Mediate', src_tag: 'ads' });
    expect(form.target).toBe('intake_form');
    expect(redirect).toMatchObject({ host: 'www.4lsg.com', path: '', target: 'Payment', mode: 'redirect' });
    expect(page.created_at).toBeInstanceOf(Date);
    expect(page.updated_at).toBeNull();

    await expect(svc.create(conn, { host: '4lsg.com', path: '/nope', kind: 'page', target: 'missing' }, 6)).rejects.toMatchObject({ status: 400, message: 'no page "missing" exists' });
    await expect(svc.create(conn, { host: '4lsg.com', path: '/nope', kind: 'booking', target: 'promo' }, 6)).rejects.toMatchObject({ status: 400 });

    // list: by host, then path
    expect((await svc.list(conn)).map((r) => r.host + r.path)).toEqual(['4lsg.com/apply', '4lsg.com/booknow', '4lsg.com/offer', 'www.4lsg.com']);
  });

  test('UNIQUE(host, path) is the engine\'s: a second row at the same address is ER_DUP_ENTRY — the root included', async () => {
    await svc.create(conn, { host: '4lsg.com', path: '/offer', kind: 'page', target: 'promo' }, 6);
    await expect(svc.create(conn, { host: '4lsg.com', path: '/OFFER/', kind: 'booking', target: 'bk-consult' }, 6)).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    await svc.create(conn, { host: '4lsg.com', path: '', kind: 'page', target: 'promo' }, 6);
    await expect(svc.create(conn, { host: '4lsg.com', path: '/', kind: 'page', target: 'ch7' }, 6)).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    // the same path on another host is another address
    await svc.create(conn, { host: 'www.4lsg.com', path: '/offer', kind: 'page', target: 'promo' }, 6);
    // a row written past the service in another case still collides (general_ci)
    await expect(conn.query("INSERT INTO host_routes (host, path, kind, target) VALUES ('WWW.4LSG.COM', '/Offer', 'page', 'promo')")).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    // a PATCH that moves a row onto a taken address
    const other = await svc.create(conn, { host: '4lsg.com', path: '/other', kind: 'page', target: 'promo' }, 6);
    await expect(svc.update(conn, other.id, { path: '/offer' }, 6)).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM host_routes');
    expect(Number(n)).toBe(4);
  });

  test('update: only what is sent changes; updated_by and updated_at are stamped; delete removes', async () => {
    const row = await svc.create(conn, { host: '4lsg.com', path: '/offer', kind: 'page', target: 'promo', is_site: true }, 6);
    const after = await svc.update(conn, row.id, { active: false, mode: 'redirect' }, 5);
    expect(after).toMatchObject({ id: row.id, path: '/offer', target: 'promo', is_site: true, active: false, mode: 'redirect', created_by: 6, updated_by: 5 });
    expect(after.updated_at).toBeInstanceOf(Date);
    expect(await svc.update(conn, 999999, { active: true }, 5)).toBeNull();
    expect(await svc.remove(conn, row.id)).toBe(true);
    expect(await svc.remove(conn, row.id)).toBe(false);
    expect(await svc.get(conn, row.id)).toBeNull();
  });

  test('lookup reads ACTIVE rows only, with booleans; a switched-off row is as good as absent', async () => {
    const on = await svc.create(conn, { host: '4lsg.com', path: '/offer', kind: 'page', target: 'promo', is_site: 1 }, 6);
    const off = await svc.create(conn, { host: '4lsg.com', path: '/hidden', kind: 'page', target: 'promo', active: false }, 6);
    expect(await svc.lookup(conn, '4lsg.com', '/offer')).toMatchObject({ id: on.id, is_site: true, active: true, kind: 'page', target: 'promo', mode: 'serve' });
    expect(await svc.lookup(conn, '4lsg.com', '/hidden')).toBeNull();
    await svc.update(conn, off.id, { active: true }, 6);
    expect(await svc.lookup(conn, '4lsg.com', '/hidden')).toMatchObject({ id: off.id });
    await svc.update(conn, on.id, { active: false }, 6);
    expect(await svc.lookup(conn, '4lsg.com', '/offer')).toBeNull();
  });
});
