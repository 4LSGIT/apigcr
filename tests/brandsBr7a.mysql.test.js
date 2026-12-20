/**
 * Brands BR7a — scripts/brandsBr7CampaignsBrandId.js on the real engine.
 *
 * `campaigns` and `brands` are lifted from ref/database.sql as it stands, so
 * this twin proves what a mock cannot: the ADD COLUMN is accepted
 * ALGORITHM=INSTANT on the real table definition (its enums, JSON columns and
 * long comments included), lands last, typed like brands.id, and leaves every
 * existing row NULL.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds campaigns and brands.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands7_test npx jest tests/brandsBr7a.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/brandsBr7CampaignsBrandId');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr7a.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');

/** A table from the dump; `campaigns` WITHOUT brand_id (the dump gains it once the migration has run live). */
function ddl(table) {
  const i = DUMP.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (i < 0) throw new Error(`${table} missing from ref/database.sql`);
  const out = [];
  for (let j = i; j < DUMP.length; j++) { out.push(DUMP[j]); if (/^\) ENGINE=.*;$/.test(DUMP[j])) break; }
  const kept = table === 'campaigns' ? out.filter((l) => !l.trim().startsWith('`brand_id`')) : out;
  kept[kept.length - 2] = kept[kept.length - 2].replace(/,\s*$/, '');
  return kept.join('\n').replace(/;$/, '');
}
const names = async (conn) => (await conn.query(
  "SELECT COLUMN_NAME n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'campaigns' ORDER BY ORDINAL_POSITION"))[0].map((r) => r.n);
const col = async (conn, table, name) => (await conn.query(
  'SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLUMN_COMMENT c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, name]))[0][0];
const quiet = { log: () => {} };

suite('campaigns.brand_id on the real engine', () => {
  let conn;
  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    for (const t of ['campaigns', 'brands']) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.query(ddl('campaigns'));
    await conn.query("INSERT INTO campaigns (campaign_id, type, sender, body, class, send_snapshot) VALUES (7, 'email', 'office@firm.test', 'Hello', 'marketing', JSON_OBJECT('footer', 'x'))");
  });
  afterAll(async () => { if (conn) await conn.end(); });

  test('the lift is the table before the migration', async () => {
    const n = await names(conn);
    expect(n.includes('brand_id')).toBe(false);
    expect(n[n.length - 1]).toBe('design_id');
  });

  test('without brands the script refuses, in CHECK and in --apply, and adds nothing', async () => {
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/brands is missing/);
    expect((await names(conn)).includes('brand_id')).toBe(false);
  });

  test('CHECK reads and writes nothing', async () => {
    await conn.query(ddl('brands'));
    const out = [];
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out).toEqual(['campaigns.brand_id: to add (1 campaigns)', '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr7CampaignsBrandId.js --apply']);
    expect((await names(conn)).includes('brand_id')).toBe(false);
  });

  test('--apply adds the column INSTANT, last, typed like brands.id; the existing row is NULL and untouched', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ added campaigns.brand_id']);
    expect(out[out.length - 1]).toMatch(/^\nGO — campaigns\.brand_id is live \(1 campaigns, none branded\)/);
    const n = await names(conn);
    expect(n.slice(-2)).toEqual(['design_id', 'brand_id']);
    const c = await col(conn, 'campaigns', 'brand_id');
    expect(c).toMatchObject({ t: (await col(conn, 'brands', 'id')).t, n: 'YES', d: null });
    expect(c.c).toMatch(/^brands\.id this campaign speaks for; NULL = the firm\./);
    const [[row]] = await conn.query('SELECT brand_id, class, sender, body, send_snapshot FROM campaigns WHERE campaign_id = 7');
    expect({ ...row, send_snapshot: typeof row.send_snapshot === 'string' ? JSON.parse(row.send_snapshot) : row.send_snapshot })
      .toEqual({ brand_id: null, class: 'marketing', sender: 'office@firm.test', body: 'Hello', send_snapshot: { footer: 'x' } });
  });

  test('the table still works: a branded row inserts and reads back', async () => {
    await conn.query("INSERT INTO campaigns (campaign_id, type, sender, body, brand_id) VALUES (8, 'sms', '2485550001', 'Hi', 3)");
    const [[row]] = await conn.query('SELECT brand_id, class, status FROM campaigns WHERE campaign_id = 8');
    expect(row).toEqual({ brand_id: 3, class: 'operational', status: 'draft' });
  });

  test('a rerun, and a CHECK after it, find nothing left to do and keep the value', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — nothing left to do.');
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — CHECK passed, nothing left to do.');
    const [[row]] = await conn.query('SELECT brand_id FROM campaigns WHERE campaign_id = 8');
    expect(row.brand_id).toBe(3);
  });

  test('a brand_id of the wrong shape is refused, never altered', async () => {
    await conn.query('ALTER TABLE campaigns MODIFY COLUMN brand_id int DEFAULT NULL');
    await expect(migrate.run(conn, { apply: true, ...quiet })).rejects.toThrow(/campaigns\.brand_id exists with the wrong shape \(int,/);
    expect((await col(conn, 'campaigns', 'brand_id')).t).toBe('int');
  });
});
