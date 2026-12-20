/**
 * Brands BR14a — scripts/brandsBr14MarketingSender.js on the real engine.
 *
 * `brands` is lifted from ref/database.sql as it stands (minus the two columns,
 * which the dump gains once the migration has run live), so this twin proves
 * what a mock cannot: both ADD COLUMNs are accepted ALGORITHM=INSTANT on the
 * real table definition, land as nullable varchar(255) columns after
 * everything else, leave every existing row NULL and untouched, and a run that
 * stopped between the two resumes with only the missing one.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds brands and email_credentials.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands14_test npx jest tests/brandsBr14a.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/brandsBr14MarketingSender');
const br1 = require('../scripts/brandsBr1Migrate');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr14a.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
const NEW = ['marketing_sender', 'marketing_reply_to'];

/** A table from the dump; `brands` WITHOUT the two new columns. */
function ddl(table) {
  const i = DUMP.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (i < 0) throw new Error(`${table} missing from ref/database.sql`);
  const out = [];
  for (let j = i; j < DUMP.length; j++) { out.push(DUMP[j]); if (/^\) ENGINE=.*;$/.test(DUMP[j])) break; }
  const kept = out.filter((l) => !NEW.some((n) => l.trim().startsWith(`\`${n}\``)));
  kept[kept.length - 2] = kept[kept.length - 2].replace(/,\s*$/, '');
  return kept.join('\n').replace(/;$/, '');
}
const names = async (conn) => (await conn.query(
  "SELECT COLUMN_NAME n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands' ORDER BY ORDINAL_POSITION"))[0].map((r) => r.n);
const col = async (conn, name) => (await conn.query(
  "SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLUMN_COMMENT c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands' AND COLUMN_NAME = ?", [name]))[0][0];
const quiet = { log: () => {} };

suite('brands.marketing_sender / marketing_reply_to on the real engine', () => {
  let conn;
  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await conn.query('DROP TABLE IF EXISTS `brands`');
    await conn.query('DROP TABLE IF EXISTS `email_credentials`');
  });
  afterAll(async () => { if (conn) await conn.end(); });

  test('without its tables the script refuses, in CHECK and in --apply', async () => {
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/brands is missing/);
    await conn.query(ddl('brands'));
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/email_credentials is missing/);
    expect(await names(conn)).not.toEqual(expect.arrayContaining(NEW));
  });

  test('CHECK reads and writes nothing', async () => {
    await conn.query(ddl('email_credentials'));
    await conn.query("INSERT INTO brands (id, slug, name, email) VALUES (3, 'vmc', 'Virtual Mediation Center', 'office@vmc.example')");
    const before = await names(conn);
    const out = [];
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out).toEqual(['brands.marketing_sender: to add', 'brands.marketing_reply_to: to add', '(1 brands)',
      '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr14MarketingSender.js --apply']);
    expect(await names(conn)).toEqual(before);
  });

  test('a run that stopped after the first column: --apply adds only the second, INSTANT, and keeps a value already set', async () => {
    await conn.query(`ALTER TABLE brands ${migrate.COLUMNS.marketing_sender}, ALGORITHM=INSTANT`);
    await conn.query("UPDATE brands SET marketing_sender = 'news@vmc.example' WHERE id = 3");
    const before = await names(conn);
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.slice(0, 2)).toEqual(['brands.marketing_sender: present', 'brands.marketing_reply_to: to add']);
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ added brands.marketing_reply_to']);
    expect(out[out.length - 1]).toMatch(/^\nGO — brands\.marketing_sender and brands\.marketing_reply_to are live \(1 brands\)/);
    expect(await names(conn)).toEqual([...before, 'marketing_reply_to']);
    const [[row]] = await conn.query('SELECT name, email, marketing_sender, marketing_reply_to FROM brands WHERE id = 3');
    expect(row).toEqual({ name: 'Virtual Mediation Center', email: 'office@vmc.example', marketing_sender: 'news@vmc.example', marketing_reply_to: null });
  });

  test('from nothing: --apply adds both, last, nullable varchar(255) with their comments; the existing brand is NULL on both', async () => {
    await conn.query('ALTER TABLE brands DROP COLUMN marketing_sender, DROP COLUMN marketing_reply_to');
    const before = await names(conn);
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ added brands.marketing_sender', '  ✓ added brands.marketing_reply_to']);
    expect(await names(conn)).toEqual([...before, ...NEW]);
    for (const n of NEW) expect(await col(conn, n)).toMatchObject({ t: 'varchar(255)', n: 'YES', d: null });
    expect((await col(conn, 'marketing_sender')).c).toMatch(/^the brand's MARKETING transport: the email of a bulk_ok email_credentials row/);
    expect((await col(conn, 'marketing_reply_to')).c).toMatch(/^Reply-To of a marketing email sent as this brand/);
    const [[row]] = await conn.query('SELECT marketing_sender s, marketing_reply_to r FROM brands WHERE id = 3');
    expect(row).toEqual({ s: null, r: null });
  });

  test('a rerun, and a CHECK after it, find nothing left to do', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — nothing left to do.');
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — CHECK passed, nothing left to do.');
  });

  test('the BR1 script tolerates both as later columns', () => {
    for (const n of NEW) expect(br1.LATER_COLUMNS).toContain(n);
  });

  test('a column of the wrong shape is refused, never altered', async () => {
    await conn.query('ALTER TABLE brands MODIFY COLUMN marketing_reply_to text');
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/brands\.marketing_reply_to exists with the wrong shape \(text,/);
    expect((await col(conn, 'marketing_reply_to')).t).toBe('text');
  });
});
