/**
 * Brands BR9c — scripts/brandsBr9cCampaignsBrandIdComment.js on the real engine.
 *
 * `campaigns` is lifted from ref/database.sql as it stands and its brand_id
 * comment set back to the BR7 text, so the twin starts where production stood
 * before the migration whichever comment the dump carries. It proves what a
 * mock cannot: the MODIFY is accepted ALGORITHM=INSTANT on the real table,
 * changes the comment and nothing else (type, default, position, rows), and a
 * comment the script does not know is left alone.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds campaigns.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands9c_test npx jest tests/brandsBr9c.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/brandsBr9cCampaignsBrandIdComment');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr9c.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');

function ddl(table) {
  const i = DUMP.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (i < 0) throw new Error(`${table} missing from ref/database.sql`);
  const out = [];
  for (let j = i; j < DUMP.length; j++) { out.push(DUMP[j]); if (/^\) ENGINE=.*;$/.test(DUMP[j])) break; }
  return out.join('\n').replace(/;$/, '');
}
const setComment = (conn, text) => conn.query('ALTER TABLE `campaigns` MODIFY COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT ?', [text]);
const col = async (conn) => (await conn.query(
  "SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLUMN_COMMENT c, ORDINAL_POSITION p FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'campaigns' AND COLUMN_NAME = 'brand_id'"))[0][0];
const rows = async (conn) => (await conn.query('SELECT campaign_id, brand_id, class, body FROM campaigns ORDER BY campaign_id'))[0];
const quiet = { log: () => {} };

suite('the comment on campaigns.brand_id on the real engine', () => {
  let conn;
  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await conn.query('DROP TABLE IF EXISTS `campaigns`');
    await conn.query(ddl('campaigns'));
    await setComment(conn, migrate.OLD_COMMENT);
    await conn.query("INSERT INTO campaigns (campaign_id, type, sender, body, class, brand_id) VALUES (7, 'email', 'office@firm.test', 'Hello', 'marketing', NULL), (8, 'email', 'office@firm.test', 'Hi', 'operational', 3)");
  });
  afterAll(async () => { if (conn) await conn.end(); });

  test('the old text is the one BR7 wrote, and the two differ where BR9 changed the rule', () => {
    const br7 = require('../scripts/brandsBr7CampaignsBrandId').ADD_BRAND_ID;
    expect(br7).toContain(`COMMENT '${migrate.OLD_COMMENT.replace(/'/g, "''")}'`);
    expect(migrate.OLD_COMMENT).toMatch(/OPERATIONAL campaigns only/);
    expect(migrate.NEW_COMMENT).not.toMatch(/only|refuses/);
    expect(migrate.NEW_COMMENT).toMatch(/on either class/);
    expect(migrate.NEW_COMMENT.length).toBeLessThanOrEqual(1024);
  });

  test('CHECK reads and writes nothing', async () => {
    const out = [];
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out).toEqual(['campaigns.brand_id comment: to change (2 campaigns, 1 branded)',
      '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr9cCampaignsBrandIdComment.js --apply']);
    expect((await col(conn)).c).toBe(migrate.OLD_COMMENT);
  });

  test('a comment the script does not know is refused in CHECK and in --apply, and left alone', async () => {
    await setComment(conn, 'somebody else wrote this');
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/does not know — not overwriting/);
    expect((await col(conn)).c).toBe('somebody else wrote this');
    await setComment(conn, migrate.OLD_COMMENT);
  });

  test('--apply changes the comment INSTANT and nothing else: type, default, position and rows are what they were', async () => {
    const before = await col(conn);
    const had = await rows(conn);
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ changed the comment on campaigns.brand_id']);
    expect(out[out.length - 1]).toMatch(/^\nGO — the comment on campaigns\.brand_id is current \(2 campaigns, 1 branded\)/);
    const after = await col(conn);
    expect(after).toEqual({ ...before, c: migrate.NEW_COMMENT });
    expect(await rows(conn)).toEqual(had);
    expect(had[1].brand_id).toBe(3);
  });

  test('a second --apply and a CHECK find nothing to do and run no ALTER', async () => {
    const seen = [];
    const spy = { query: (...a) => { seen.push(String(a[0])); return conn.query(...a); } };
    const out = [];
    await migrate.run(spy, { apply: true, log: (s) => out.push(s) });
    await migrate.run(spy, { apply: false, log: (s) => out.push(s) });
    expect(out.filter((l) => /GO/.test(l))).toEqual(['\nGO — nothing left to do.', '\nGO — CHECK passed, nothing left to do.']);
    expect(seen.some((q) => /ALTER/i.test(q))).toBe(false);
  });

  test('a column of another shape is refused, comment untouched', async () => {
    for (const shape of ['int unsigned NOT NULL', 'int unsigned DEFAULT 0', 'bigint unsigned DEFAULT NULL']) {
      await conn.query(`ALTER TABLE \`campaigns\` MODIFY COLUMN \`brand_id\` ${shape} COMMENT ?`, [migrate.OLD_COMMENT]);
      await expect(migrate.run(conn, { apply: true, ...quiet })).rejects.toThrow(/unexpected shape/);
      expect((await col(conn)).c).toBe(migrate.OLD_COMMENT);
    }
  });

  test('without the column the script refuses', async () => {
    await conn.query('ALTER TABLE `campaigns` DROP COLUMN `brand_id`');
    await expect(migrate.run(conn, { apply: true, ...quiet })).rejects.toThrow(/brand_id is missing/);
  });
});
