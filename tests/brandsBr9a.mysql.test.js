/**
 * Brands BR9a — scripts/brandsBr9MarketingFooter.js on the real engine.
 *
 * `brands` is lifted from ref/database.sql as it stands, so this twin proves
 * what a mock cannot: the ADD COLUMN is accepted ALGORITHM=INSTANT on the real
 * table definition (its JSON columns and long comments included), lands as a
 * nullable json column, and leaves every existing row NULL and untouched.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds brands.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands9_test npx jest tests/brandsBr9a.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/brandsBr9MarketingFooter');
const br1 = require('../scripts/brandsBr1Migrate');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr9a.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');

/** `brands` from the dump WITHOUT marketing_footer (the dump gains it once the migration has run live), with its keys. */
function ddl() {
  const i = DUMP.findIndex((l) => l.startsWith('CREATE TABLE `brands`'));
  if (i < 0) throw new Error('brands missing from ref/database.sql');
  const out = [];
  for (let j = i; j < DUMP.length; j++) { out.push(DUMP[j]); if (/^\) ENGINE=.*;$/.test(DUMP[j])) break; }
  const kept = out.filter((l) => !l.trim().startsWith('`marketing_footer`'));
  kept[kept.length - 2] = kept[kept.length - 2].replace(/,\s*$/, '');
  return kept.join('\n').replace(/;$/, '');
}
const names = async (conn) => (await conn.query(
  "SELECT COLUMN_NAME n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands' ORDER BY ORDINAL_POSITION"))[0].map((r) => r.n);
const col = async (conn, name) => (await conn.query(
  "SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLUMN_COMMENT c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands' AND COLUMN_NAME = ?", [name]))[0][0];
const quiet = { log: () => {} };

suite('brands.marketing_footer on the real engine', () => {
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
    expect((await names(conn)).includes('marketing_footer')).toBe(false);
    const out = [];
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out).toEqual(['brands.marketing_footer: to add (1 brands)', '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr9MarketingFooter.js --apply']);
    expect((await names(conn)).includes('marketing_footer')).toBe(false);
  });

  test('--apply adds a nullable json column INSTANT, last; the existing brand is NULL and untouched', async () => {
    const before = await names(conn);
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ added brands.marketing_footer']);
    expect(out[out.length - 1]).toMatch(/^\nGO — brands\.marketing_footer is live \(1 brands, none set\)/);
    expect(await names(conn)).toEqual([...before, 'marketing_footer']);
    const c = await col(conn, 'marketing_footer');
    expect(c).toMatchObject({ t: 'json', n: 'YES', d: null });
    expect(c.c).toMatch(/^what a MARKETING email sent as this brand says in its compliance footer/);
    expect(c.c).toContain('{"mode":"none"}');
    const [[row]] = await conn.query('SELECT name, postal_address, marketing_footer FROM brands WHERE id = 3');
    expect(row.name).toBe('Virtual Mediation Center');
    expect(typeof row.postal_address === 'string' ? JSON.parse(row.postal_address) : row.postal_address).toEqual(['9 Brand Ave', 'Novi, MI 48375']);
    expect(row.marketing_footer).toBeNull();
  });

  test('the column stores a footer and reads it back', async () => {
    const v = { attorney_name: { mode: 'none' }, debt_relief_statement: { mode: 'own', text: "A mediator's statement" } };
    await conn.query('UPDATE brands SET marketing_footer = ? WHERE id = 3', [JSON.stringify(v)]);
    const [[row]] = await conn.query('SELECT marketing_footer f FROM brands WHERE id = 3');
    expect(typeof row.f === 'string' ? JSON.parse(row.f) : row.f).toEqual(v);
  });

  test('a rerun, and a CHECK after it, find nothing left to do and keep the value', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — nothing left to do.');
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — CHECK passed, nothing left to do.');
    const [[row]] = await conn.query('SELECT marketing_footer f FROM brands WHERE id = 3');
    expect(row.f).not.toBeNull();
  });

  test('the BR1 script tolerates the column as a later one', () => {
    expect(br1.LATER_COLUMNS).toContain('marketing_footer');
  });

  test('a marketing_footer of the wrong shape is refused, never altered', async () => {
    await conn.query('UPDATE brands SET marketing_footer = NULL');
    await conn.query('ALTER TABLE brands MODIFY COLUMN marketing_footer text');
    await expect(migrate.run(conn, { apply: true, ...quiet })).rejects.toThrow(/brands\.marketing_footer exists with the wrong shape \(text,/);
    expect((await col(conn, 'marketing_footer')).t).toBe('text');
  });
});
