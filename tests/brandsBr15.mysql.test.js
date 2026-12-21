/**
 * Brands BR15 — scripts/brandsBr15AccentColor.js on the real engine.
 *
 * `brands` is lifted from ref/database.sql as it stands, so this twin proves
 * what a mock cannot: the ADD COLUMN is accepted ALGORITHM=INSTANT on the real
 * table definition (its JSON columns and long comments included), lands as a
 * nullable varchar(7) column, and leaves every existing row NULL and untouched.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds brands.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands15_test npx jest tests/brandsBr15.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/brandsBr15AccentColor');
const br1 = require('../scripts/brandsBr1Migrate');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr15.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');

/** `brands` from the dump WITHOUT accent_color (the dump gains it once the migration has run live), with its keys. */
function ddl() {
  const i = DUMP.findIndex((l) => l.startsWith('CREATE TABLE `brands`'));
  if (i < 0) throw new Error('brands missing from ref/database.sql');
  const out = [];
  for (let j = i; j < DUMP.length; j++) { out.push(DUMP[j]); if (/^\) ENGINE=.*;$/.test(DUMP[j])) break; }
  const kept = out.filter((l) => !l.trim().startsWith('`accent_color`'));
  kept[kept.length - 2] = kept[kept.length - 2].replace(/,\s*$/, '');
  return kept.join('\n').replace(/;$/, '');
}
const names = async (conn) => (await conn.query(
  "SELECT COLUMN_NAME n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands' ORDER BY ORDINAL_POSITION"))[0].map((r) => r.n);
const col = async (conn, name) => (await conn.query(
  "SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLUMN_COMMENT c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands' AND COLUMN_NAME = ?", [name]))[0][0];
const quiet = { log: () => {} };

suite('brands.accent_color on the real engine', () => {
  let conn;
  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await conn.query('DROP TABLE IF EXISTS `brands`');
  });
  afterAll(async () => { if (conn) await conn.end(); });

  test('without brands the script refuses, in CHECK and in --apply', async () => {
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/brands is missing/);
  });

  test('CHECK reads and writes nothing', async () => {
    await conn.query(ddl());
    await conn.query("INSERT INTO brands (id, slug, name, postal_address) VALUES (3, 'vmc', 'Virtual Mediation Center', JSON_ARRAY('9 Brand Ave', 'Novi, MI 48375'))");
    expect((await names(conn)).includes('accent_color')).toBe(false);
    const out = [];
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out).toEqual(['brands.accent_color: to add (1 brands)', '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr15AccentColor.js --apply']);
    expect((await names(conn)).includes('accent_color')).toBe(false);
  });

  test('--apply adds a nullable varchar(7) column INSTANT, last; the existing brand is NULL and untouched', async () => {
    const before = await names(conn);
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ added brands.accent_color']);
    expect(out[out.length - 1]).toMatch(/^\nGO — brands\.accent_color is live \(1 brands, none set\)/);
    expect(await names(conn)).toEqual([...before, 'accent_color']);
    const c = await col(conn, 'accent_color');
    expect(c).toMatchObject({ t: 'varchar(7)', n: 'YES', d: null });
    expect(c.c).toMatch(/^the brand's accent colour on its public pages/);
    expect(c.c).toContain('#rrggbb');
    const [[row]] = await conn.query('SELECT name, postal_address, accent_color FROM brands WHERE id = 3');
    expect(row.name).toBe('Virtual Mediation Center');
    expect(typeof row.postal_address === 'string' ? JSON.parse(row.postal_address) : row.postal_address).toEqual(['9 Brand Ave', 'Novi, MI 48375']);
    expect(row.accent_color).toBeNull();
  });

  test('the column stores a colour and reads it back', async () => {
    await conn.query("UPDATE brands SET accent_color = '#8c52ff' WHERE id = 3");
    const [[row]] = await conn.query('SELECT accent_color f FROM brands WHERE id = 3');
    expect(row.f).toBe('#8c52ff');
  });

  test('a rerun, and a CHECK after it, find nothing left to do and keep the value', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — nothing left to do.');
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — CHECK passed, nothing left to do.');
    const [[row]] = await conn.query('SELECT accent_color f FROM brands WHERE id = 3');
    expect(row.f).not.toBeNull();
  });

  test('the BR1 script tolerates the column as a later one', () => {
    expect(br1.LATER_COLUMNS).toContain('accent_color');
  });

  test('a accent_color of the wrong shape is refused, never altered', async () => {
    await conn.query('UPDATE brands SET accent_color = NULL');
    await conn.query('ALTER TABLE brands MODIFY COLUMN accent_color text');
    await expect(migrate.run(conn, { apply: true, ...quiet })).rejects.toThrow(/brands\.accent_color exists with the wrong shape \(text,/);
    expect((await col(conn, 'accent_color')).t).toBe('text');
  });
});
