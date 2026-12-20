/**
 * Brands BR6a — scripts/brandsBr6aStaffColumns.js on the real engine.
 *
 * `cases`, `brands` and `users` are lifted from ref/database.sql as it stands —
 * the custom-field VIRTUAL columns and both `cases` triggers included — so this
 * twin proves what a mock cannot: each ALGORITHM=INSTANT ALTER (two ADD COLUMN
 * with an AFTER clause, one comment-only MODIFY) is accepted on the real table
 * definitions, the triggers and generated columns still work afterwards, and
 * the comment rewrite moves nothing else on its column.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds cases, brands, users.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands6_test npx jest tests/brandsBr6a.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/brandsBr6aStaffColumns');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr6a.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
// What the dump said before this migration ran live; the lift puts it back.
const OLD_PUBLIC_URL_COMMENT = "https base URL the brand's client links are minted on, no trailing slash; NULL = the firm's public URL. Interim: the hosts table takes this over (ref/BRANDS_DESIGN.md)";

/** A table from the dump WITHOUT staff_user (the dump gains it once the migration has run live). */
function ddl(table) {
  const i = DUMP.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (i < 0) throw new Error(`${table} missing from ref/database.sql`);
  const out = [];
  for (let j = i; j < DUMP.length; j++) { out.push(DUMP[j]); if (/^\) ENGINE=.*;$/.test(DUMP[j])) break; }
  const kept = out.filter((l) => !l.trim().startsWith('`staff_user`'));
  const close = kept.length - 1;
  kept[close - 1] = kept[close - 1].replace(/,\s*$/, '');   // if the dropped line was the last definition
  return kept.join('\n').replace(/;$/, '');
}

/** The dump's two `cases` triggers, each as one CREATE TRIGGER statement. */
function casesTriggers() {
  const out = [];
  for (let i = 0; i < DUMP.length; i++) {
    if (!/^CREATE TRIGGER `trg_cases_/.test(DUMP[i])) continue;
    const body = [];
    for (let j = i; j < DUMP.length && DUMP[j] !== '$$'; j++) body.push(DUMP[j]);
    out.push(body.join('\n'));
  }
  return out;
}

const names = async (conn, table) => (await conn.query(
  'SELECT COLUMN_NAME n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', [table]))[0].map((r) => r.n);
const col = async (conn, table, name) => (await conn.query(
  `SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLLATION_NAME k, COLUMN_COMMENT c, ORDINAL_POSITION p
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, name]))[0][0];
const quiet = { log: () => {} };

suite('the staff columns on the real engine', () => {
  let conn;
  let publicUrlBefore;
  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['cases', 'brands', 'users']) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.query(ddl('cases'));
    const triggers = casesTriggers();
    if (triggers.length !== 2) throw new Error(`expected the 2 cases triggers in the dump, found ${triggers.length}`);
    for (const t of triggers) await conn.query(t);
    await conn.query(ddl('brands'));
    await conn.query('ALTER TABLE `brands` MODIFY COLUMN `public_url` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT ?', [OLD_PUBLIC_URL_COMMENT]);
    await conn.query("INSERT INTO cases (case_id, case_type, custom) VALUES ('OLD1', 'Bankruptcy - Ch. 7', JSON_OBJECT('cf_court', 'EDMI'))");
    await conn.query("INSERT INTO brands (id, slug, name, public_url) VALUES (1, 'vmc', 'Virtual Mediation Center', 'https://vmc.example')");
    publicUrlBefore = await col(conn, 'brands', 'public_url');
  });
  afterAll(async () => { if (conn) await conn.end(); });

  test('the lift is the real tables: virtual cf_ columns, the insert trigger, no staff_user, the old comment', async () => {
    expect((await names(conn, 'cases')).includes('staff_user')).toBe(false);
    expect((await names(conn, 'brands')).includes('staff_user')).toBe(false);
    expect(publicUrlBefore.c).toBe(OLD_PUBLIC_URL_COMMENT);
    const [[row]] = await conn.query("SELECT case_type, case_subtype, cf_court FROM cases WHERE case_id = 'OLD1'");
    expect(row).toEqual({ case_type: 'Bankruptcy', case_subtype: 'Chapter 7', cf_court: 'EDMI' });
  });

  test('without users the script refuses, in CHECK and in --apply, and adds nothing', async () => {
    for (const apply of [false, true]) {
      await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/users is missing/);
    }
    expect((await names(conn, 'cases')).includes('staff_user')).toBe(false);
    expect((await names(conn, 'brands')).includes('staff_user')).toBe(false);
  });

  test('CHECK reads and writes nothing', async () => {
    await conn.query(ddl('users'));
    const out = [];
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out).toEqual([
      'cases.staff_user: to add (1 cases)',
      'brands.staff_user: to add (1 brands)',
      'brands.public_url comment: to rewrite',
      '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr6aStaffColumns.js --apply',
    ]);
    expect((await names(conn, 'cases')).includes('staff_user')).toBe(false);
    expect((await names(conn, 'brands')).includes('staff_user')).toBe(false);
    expect(await col(conn, 'brands', 'public_url')).toEqual(publicUrlBefore);
  });

  test('--apply adds both columns INSTANT where it says, every row NULL, and rewrites only the comment', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual([
      '  ✓ added cases.staff_user', '  ✓ added brands.staff_user', '  ✓ rewrote the brands.public_url comment']);
    expect(out[out.length - 1]).toMatch(/^\nGO — cases\.staff_user and brands\.staff_user are live \(1 cases, 1 brands\)/);

    const cn = await names(conn, 'cases');
    expect(cn[cn.indexOf('staff_user') - 1]).toBe('brand_id');
    expect(cn[cn.indexOf('staff_user') + 1]).toBe('custom');
    const bn = await names(conn, 'brands');
    expect(bn[bn.indexOf('staff_user') - 1]).toBe('email_from');

    const usersUser = await col(conn, 'users', 'user');
    for (const t of ['cases', 'brands']) {
      const c = await col(conn, t, 'staff_user');
      expect(c).toMatchObject({ t: usersUser.t, n: 'YES', d: null });
      expect(c.c).toMatch(/^users\.user \(FK by convention\): /);
    }
    const [[k]] = await conn.query("SELECT staff_user, cf_court FROM cases WHERE case_id = 'OLD1'");
    expect(k).toEqual({ staff_user: null, cf_court: 'EDMI' });
    const [[b]] = await conn.query('SELECT staff_user, public_url, name FROM brands WHERE id = 1');
    expect(b).toEqual({ staff_user: null, public_url: 'https://vmc.example', name: 'Virtual Mediation Center' });

    // The MODIFY restates the column: everything but the comment (and the position, one later) is as it was.
    const after = await col(conn, 'brands', 'public_url');
    expect(after.c).toBe(migrate.PUBLIC_URL_COMMENT);
    expect({ ...after, c: null, p: null }).toEqual({ ...publicUrlBefore, c: null, p: null });
    expect(after.p).toBe(publicUrlBefore.p + 1);
  });

  test('the tables still work: both triggers, the generated columns, and a staff_user write on each', async () => {
    await conn.query("INSERT INTO cases (case_id, case_type, staff_user, custom) VALUES ('NEW1', 'Bankruptcy - Ch. 13', 6, JSON_OBJECT('cf_court', 'WDMI'))");
    await conn.query("UPDATE cases SET case_chapter = '7' WHERE case_id = 'NEW1'");
    const [[row]] = await conn.query("SELECT case_type, case_subtype, case_chapter, staff_user, cf_court FROM cases WHERE case_id = 'NEW1'");
    expect(row).toEqual({ case_type: 'Bankruptcy', case_subtype: 'Chapter 7', case_chapter: '7', staff_user: 6, cf_court: 'WDMI' });
    await conn.query('UPDATE brands SET staff_user = 6 WHERE id = 1');
    const [[b]] = await conn.query('SELECT staff_user FROM brands WHERE id = 1');
    expect(b.staff_user).toBe(6);
  });

  test('a rerun, and a CHECK after it, find nothing left to do and keep the values set since', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — nothing left to do.');
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — CHECK passed, nothing left to do.');
    const [[b]] = await conn.query('SELECT staff_user FROM brands WHERE id = 1');
    expect(b.staff_user).toBe(6);
  });

  test('a half-done run resumes: only what is missing is done', async () => {
    await conn.query('ALTER TABLE brands DROP COLUMN staff_user');
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ added brands.staff_user']);
    const [[k]] = await conn.query("SELECT staff_user FROM cases WHERE case_id = 'NEW1'");
    expect(k.staff_user).toBe(6);
  });

  test('a staff_user of the wrong shape is refused, never altered', async () => {
    await conn.query('ALTER TABLE cases MODIFY COLUMN staff_user int DEFAULT NULL');
    await expect(migrate.run(conn, { apply: true, ...quiet })).rejects.toThrow(/cases\.staff_user exists with the wrong shape \(int,/);
    expect((await col(conn, 'cases', 'staff_user')).t).toBe('int');
    await conn.query('ALTER TABLE cases MODIFY COLUMN staff_user tinyint DEFAULT NULL');
  });

  test('a public_url of another shape is refused before anything is written', async () => {
    await conn.query('ALTER TABLE brands DROP COLUMN staff_user');
    await conn.query("ALTER TABLE brands MODIFY COLUMN public_url varchar(500) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'x'");
    await expect(migrate.run(conn, { apply: true, ...quiet })).rejects.toThrow(/brands\.public_url type is varchar\(500\), expected varchar\(255\)/);
    expect((await names(conn, 'brands')).includes('staff_user')).toBe(false);
  });
});
