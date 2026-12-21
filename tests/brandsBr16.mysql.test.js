/**
 * Brands BR16 — scripts/brandsBr16DocsEmail.js on the real engine.
 *
 * `brands` and `app_settings` are lifted from ref/database.sql as they stand,
 * so this twin proves what a mock cannot: the ADD COLUMN is accepted
 * ALGORITHM=INSTANT on the real table, lands as a nullable varchar(255), and
 * leaves every existing row untouched; the settings row is inserted once,
 * with the capitals it is seeded in, and a row the firm already has — under
 * the key's own collation, which ignores case — is left as it is.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds brands and app_settings.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands16_test npx jest tests/brandsBr16.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/brandsBr16DocsEmail');
const br1 = require('../scripts/brandsBr1Migrate');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr16.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');

/** A table from the dump with its keys; `drop` names a column to leave out (the dump gains docs_email once the migration has run live). */
function ddl(table, drop) {
  const i = DUMP.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (i < 0) throw new Error(`${table} missing from ref/database.sql`);
  const out = [];
  for (let j = i; j < DUMP.length; j++) { out.push(DUMP[j]); if (/^\) ENGINE=.*;$/.test(DUMP[j])) break; }
  const kept = out.filter((l) => !(drop && l.trim().startsWith(`\`${drop}\``)));
  kept[kept.length - 2] = kept[kept.length - 2].replace(/,\s*$/, '');
  return kept.join('\n').replace(/;$/, '');
}
/** The dump keeps keys apart from CREATE TABLE: app_settings' primary key is what makes a second row a duplicate. */
function primaryKey(table) {
  const i = DUMP.findIndex((l, k) => l.startsWith(`ALTER TABLE \`${table}\``) && /ADD PRIMARY KEY/.test(DUMP[k + 1] || ''));
  if (i < 0) throw new Error(`no primary key for ${table} in ref/database.sql`);
  return `ALTER TABLE \`${table}\` ${DUMP[i + 1].trim().replace(/[,;]$/, '')}`;
}
const names = async (conn) => (await conn.query(
  "SELECT COLUMN_NAME n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands' ORDER BY ORDINAL_POSITION"))[0].map((r) => r.n);
const col = async (conn, name) => (await conn.query(
  "SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLUMN_COMMENT c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands' AND COLUMN_NAME = ?", [name]))[0][0];
const setting = async (conn) => (await conn.query("SELECT `key`, `value`, is_secret, is_editable FROM app_settings WHERE `key` = 'firm_docs_email'"))[0];
const quiet = { log: () => {} };

suite('brands.docs_email and firm_docs_email on the real engine', () => {
  let conn;
  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await conn.query('DROP TABLE IF EXISTS `brands`');
    await conn.query('DROP TABLE IF EXISTS `app_settings`');
  });
  afterAll(async () => { if (conn) await conn.end(); });

  test('without brands, or without app_settings, the script refuses in CHECK and in --apply', async () => {
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/brands is missing/);
    await conn.query(ddl('brands', 'docs_email'));
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/app_settings is missing/);
    expect((await names(conn)).includes('docs_email')).toBe(false);
  });

  test('CHECK reads and writes nothing', async () => {
    await conn.query(ddl('app_settings'));
    await conn.query(primaryKey('app_settings'));
    await conn.query("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_email', 'office@firm.test')");
    await conn.query("INSERT INTO brands (id, slug, name, email, postal_address) VALUES (3, 'vmc', 'Virtual Mediation Center', 'office@brand.test', JSON_ARRAY('9 Brand Ave', 'Novi, MI 48375'))");
    const out = [];
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out).toEqual([
      'brands.docs_email: to add (1 brands)',
      'app_settings firm_docs_email: to add, value DOCS@4LSG.COM',
      '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr16DocsEmail.js --apply',
    ]);
    expect((await names(conn)).includes('docs_email')).toBe(false);
    expect(await setting(conn)).toEqual([]);
  });

  test('--apply adds a nullable varchar(255) column INSTANT, last, and the settings row as seeded; nothing else changes', async () => {
    const before = await names(conn);
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ added brands.docs_email', '  ✓ inserted firm_docs_email']);
    expect(out[out.length - 1]).toMatch(/^\nGO — brands\.docs_email and firm_docs_email are live \(1 brands\)/);
    expect(await names(conn)).toEqual([...before, 'docs_email']);
    const c = await col(conn, 'docs_email');
    expect(c).toMatchObject({ t: 'varchar(255)', n: 'YES', d: null });
    expect(c.c).toMatch(/^where this brand's clients are told to email documents/);
    const [[row]] = await conn.query('SELECT name, email, postal_address, docs_email FROM brands WHERE id = 3');
    expect([row.name, row.email, row.docs_email]).toEqual(['Virtual Mediation Center', 'office@brand.test', null]);
    expect(typeof row.postal_address === 'string' ? JSON.parse(row.postal_address) : row.postal_address).toEqual(['9 Brand Ave', 'Novi, MI 48375']);
    expect(await setting(conn)).toEqual([{ key: 'firm_docs_email', value: 'DOCS@4LSG.COM', is_secret: 0, is_editable: 1 }]);
    const [all] = await conn.query('SELECT `key`, `value` FROM app_settings ORDER BY `key`');
    expect(all).toEqual([{ key: 'firm_docs_email', value: 'DOCS@4LSG.COM' }, { key: 'firm_email', value: 'office@firm.test' }]);
  });

  test('a rerun, and a CHECK after it, find nothing left to do and keep the firm\'s own edit', async () => {
    await conn.query("UPDATE app_settings SET `value` = 'papers@firm.test' WHERE `key` = 'firm_docs_email'");
    await conn.query("UPDATE brands SET docs_email = 'docs@brand.test' WHERE id = 3");
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — nothing left to do.');
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — CHECK passed, nothing left to do.');
    expect((await setting(conn))[0].value).toBe('papers@firm.test');
    expect((await conn.query('SELECT docs_email f FROM brands WHERE id = 3'))[0][0].f).toBe('docs@brand.test');
  });

  test('resumes: the column there and the row missing inserts only the row, and the reverse', async () => {
    await conn.query("DELETE FROM app_settings WHERE `key` = 'firm_docs_email'");
    let out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ inserted firm_docs_email']);
    expect((await setting(conn))[0].value).toBe('DOCS@4LSG.COM');
    expect((await conn.query('SELECT docs_email f FROM brands WHERE id = 3'))[0][0].f).toBe('docs@brand.test');
    await conn.query('UPDATE brands SET docs_email = NULL');
    await conn.query('ALTER TABLE brands DROP COLUMN docs_email');
    out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ added brands.docs_email']);
  });

  test('a row under another spelling of the key is refused, and nothing is written', async () => {
    await conn.query("UPDATE app_settings SET `key` = 'Firm_Docs_Email' WHERE `key` = 'firm_docs_email'");
    for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/under another spelling/);
    const [all] = await conn.query('SELECT `key` FROM app_settings ORDER BY `key`');
    expect(all.map((r) => r.key)).toEqual(['Firm_Docs_Email', 'firm_email']);
    await conn.query("UPDATE app_settings SET `key` = 'firm_docs_email' WHERE `key` = 'Firm_Docs_Email'");
  });

  test('the BR1 script tolerates the column as a later one', () => {
    expect(br1.LATER_COLUMNS).toContain('docs_email');
  });

  test('a docs_email of the wrong shape is refused, never altered', async () => {
    await conn.query('ALTER TABLE brands MODIFY COLUMN docs_email text');
    await expect(migrate.run(conn, { apply: true, ...quiet })).rejects.toThrow(/brands\.docs_email exists with the wrong shape \(text,/);
    expect((await col(conn, 'docs_email')).t).toBe('text');
  });
});
