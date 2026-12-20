/**
 * Brands BR14b — scripts/brandsBr14bUnsubBrand.js on the real engine.
 *
 * comm_unsub_tokens and brands are lifted from ref/database.sql as they stand
 * (minus the two columns, which the dump gains once the migration has run
 * live), so this twin proves what a mock cannot: both ADD COLUMNs are accepted
 * ALGORITHM=INSTANT on the real table definitions, land last with the shape
 * the script checks for, leave every existing token NULL and every existing
 * brand 0, and a run that stopped between the two resumes with only the
 * missing one. The P3 script that created the token table still reads it as
 * its own afterwards.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds comm_unsub_tokens, brands
 * and comm_topics.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands14b_test npx jest tests/brandsBr14b.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/brandsBr14bUnsubBrand');
const p3 = require('../scripts/yisramailP3Migrate');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr14b.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
const NEW = { comm_unsub_tokens: 'brand_id', brands: 'unsub_own_host' };
const TOK = (c) => c.repeat(22);

/** A table from the dump, WITHOUT its new column (if it has one); its keys and AUTO_INCREMENT as the dump's ALTERs give them. */
function ddl(table) {
  const i = DUMP.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (i < 0) throw new Error(`${table} missing from ref/database.sql`);
  const out = [];
  for (let j = i; j < DUMP.length; j++) { out.push(DUMP[j]); if (/^\) ENGINE=.*;$/.test(DUMP[j])) break; }
  const kept = out.filter((l) => !(NEW[table] && l.trim().startsWith(`\`${NEW[table]}\``)));
  kept[kept.length - 2] = kept[kept.length - 2].replace(/,\s*$/, '');
  const stmts = [kept.join('\n').replace(/;$/, '')];
  for (let j = 0; j < DUMP.length; j++) {
    if (DUMP[j].startsWith(`ALTER TABLE \`${table}\``)) {
      const a = [];
      for (let k = j; k < DUMP.length; k++) { a.push(DUMP[k]); if (/;\s*$/.test(DUMP[k])) break; }
      stmts.push(a.join('\n').replace(/;\s*$/, ''));
    }
  }
  return stmts;
}
const quiet = { log: () => {} };

suite('comm_unsub_tokens.brand_id / brands.unsub_own_host on the real engine', () => {
  let conn;
  const q = async (sql, p) => (await conn.query(sql, p))[0];
  const names = async (t) => (await q(
    'SELECT COLUMN_NAME n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [t])).map((r) => r.n);
  const col = async (t, name) => (await q(
    'SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLUMN_COMMENT c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [t, name]))[0];
  const build = async (t) => { for (const s of ddl(t)) await conn.query(s); };

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['comm_unsub_tokens', 'brands', 'comm_topics']) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
  });
  afterAll(async () => { if (conn) await conn.end(); });

  test('without its tables the script refuses, in CHECK and in --apply', async () => {
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/comm_unsub_tokens is missing/);
    await build('comm_unsub_tokens');
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/brands is missing/);
    expect(await names('comm_unsub_tokens')).not.toContain('brand_id');
  });

  test('CHECK reads and writes nothing', async () => {
    await build('brands');
    await q("INSERT INTO brands (slug, name, marketing_sender) VALUES ('vmc', 'Virtual Mediation Center', 'news@vmc.example')");
    await q("INSERT INTO comm_unsub_tokens (token, destination, topic_key, campaign_id) VALUES (?, 'pat@example.com', 'newsletter', 5)", [TOK('A')]);
    const before = [await names('comm_unsub_tokens'), await names('brands')];
    const out = [];
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out).toEqual(['comm_unsub_tokens.brand_id: to add', 'brands.unsub_own_host: to add', '(1 tokens, 1 brands)',
      '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr14bUnsubBrand.js --apply']);
    expect([await names('comm_unsub_tokens'), await names('brands')]).toEqual(before);
  });

  test('a run that stopped after the first column: --apply adds only the second, and keeps a brand already stamped', async () => {
    await conn.query(`ALTER TABLE comm_unsub_tokens ${migrate.COLUMNS.comm_unsub_tokens.brand_id[0]}, ALGORITHM=INSTANT`);
    await q('UPDATE comm_unsub_tokens SET brand_id = 1 WHERE token = ?', [TOK('A')]);
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.slice(0, 2)).toEqual(['comm_unsub_tokens.brand_id: present', 'brands.unsub_own_host: to add']);
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ added brands.unsub_own_host']);
    expect(out[out.length - 1]).toMatch(/^\nGO — comm_unsub_tokens\.brand_id and brands\.unsub_own_host are live \(1 tokens, 1 brands\)/);
    expect((await q('SELECT brand_id b FROM comm_unsub_tokens'))[0].b).toBe(1);
    expect((await q('SELECT unsub_own_host u, name, marketing_sender s FROM brands'))[0]).toEqual({ u: 0, name: 'Virtual Mediation Center', s: 'news@vmc.example' });
  });

  test('from nothing: --apply adds both, last, with the shape and comments; every existing row is NULL / 0', async () => {
    await conn.query('ALTER TABLE comm_unsub_tokens DROP COLUMN brand_id');
    await conn.query('ALTER TABLE brands DROP COLUMN unsub_own_host');
    const before = [await names('comm_unsub_tokens'), await names('brands')];
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ added comm_unsub_tokens.brand_id', '  ✓ added brands.unsub_own_host']);
    expect([await names('comm_unsub_tokens'), await names('brands')]).toEqual([[...before[0], 'brand_id'], [...before[1], 'unsub_own_host']]);
    expect(await col('comm_unsub_tokens', 'brand_id')).toMatchObject({ t: 'int unsigned', n: 'YES', d: null });
    expect(await col('brands', 'unsub_own_host')).toMatchObject({ t: 'tinyint(1)', n: 'NO', d: '0' });
    expect((await col('comm_unsub_tokens', 'brand_id')).c).toMatch(/^brands\.id the send that minted this token spoke for; NULL = the firm\. STAMPED at mint/);
    expect((await col('brands', 'unsub_own_host')).c).toMatch(/^1 = this brand's unsubscribe links \(\/u\/<token>\) are built on its own address — brands\.public_url, else its primary public host/);
    expect(await q('SELECT token, brand_id FROM comm_unsub_tokens')).toEqual([{ token: TOK('A'), brand_id: null }]);
    expect((await q('SELECT unsub_own_host u FROM brands'))[0].u).toBe(0);
  });

  test('the token keeps its case-sensitive key, and the service\'s own statements run on the new shape', async () => {
    const unsub = require('../services/unsubService');
    await build('comm_topics');                              // the page's read joins it
    await conn.query(unsub.UNSUB_SQL.insert, [TOK('a'), 'email', 'pat@example.com', 'newsletter', 5, null, '9', 1]);
    await conn.query(unsub.UNSUB_SQL.repoint, ['10', 2, TOK('a')]);
    const [[got]] = await conn.query(unsub.UNSUB_SQL.get, [TOK('a')]);
    expect([got.send_ref, got.brand_id]).toEqual(['10', 2]);
    const [[locked]] = await conn.query(unsub.UNSUB_SQL.lock, [TOK('A')]);
    expect(locked.brand_id).toBeNull();
    expect((await q('SELECT COUNT(*) n FROM comm_unsub_tokens'))[0].n).toBe(2);
  });

  test('a rerun, and a CHECK after it, find nothing left to do', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — nothing left to do.');
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — CHECK passed, nothing left to do.');
  });

  test('the P3 script reads brand_id as a later column, not as another shape', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'yisramailP3Migrate.js'), 'utf8');
    expect(src).toContain("const LATER_COLUMNS = Object.freeze(['brand_id']);");
    expect(typeof p3.run).toBe('function');
    expect(require('../scripts/brandsBr1Migrate').LATER_COLUMNS).toContain('unsub_own_host');   // and BR1's reads the switch the same way
  });

  test('a column of the wrong shape is refused, never altered', async () => {
    await conn.query("ALTER TABLE brands MODIFY COLUMN unsub_own_host tinyint(1) NULL DEFAULT '0'");          // nullable alone
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/brands\.unsub_own_host exists with the wrong shape \(tinyint\(1\), nullable YES, default 0/);
    expect((await col('brands', 'unsub_own_host')).n).toBe('YES');
    await conn.query("ALTER TABLE brands MODIFY COLUMN unsub_own_host tinyint(1) NOT NULL DEFAULT '1'");      // the default alone: on for every brand
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/brands\.unsub_own_host exists with the wrong shape \(tinyint\(1\), nullable NO, default 1/);
    await conn.query("ALTER TABLE brands MODIFY COLUMN unsub_own_host tinyint(1) NOT NULL DEFAULT '0'");
    await conn.query('ALTER TABLE comm_unsub_tokens MODIFY COLUMN brand_id int DEFAULT NULL');
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/comm_unsub_tokens\.brand_id exists with the wrong shape \(int,/);
  });
});
