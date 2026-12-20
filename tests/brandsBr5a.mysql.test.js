/**
 * Brands BR5a — scripts/brandsBr5CasesBrandId.js on the real engine.
 *
 * `cases` is lifted from ref/database.sql as it stands — the custom-field
 * VIRTUAL columns and both triggers included — and `brands` is built by the
 * BR1 migration's own DDL, so this twin proves what a mock cannot: the
 * script's ALGORITHM=INSTANT ALTER with its AFTER clause is accepted on the
 * real table definition, the triggers and the generated columns still work
 * after it, and the column lands where the script says.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds cases and brands.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands5_test npx jest tests/brandsBr5a.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/brandsBr5CasesBrandId');
const br1 = require('../scripts/brandsBr1Migrate');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr5a.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');

/** `cases` from the dump, WITHOUT brand_id (the dump gains it once the migration has run live). */
function casesDdl() {
  const i = DUMP.findIndex((l) => l.startsWith('CREATE TABLE `cases`'));
  if (i < 0) throw new Error('cases missing from ref/database.sql');
  const out = [];
  for (let j = i; j < DUMP.length; j++) { out.push(DUMP[j]); if (/^\) ENGINE=.*;$/.test(DUMP[j])) break; }
  // …and without staff_user, which a later slice (BR6a) placed right after it.
  const kept = out.filter((l) => !l.trim().startsWith('`brand_id`') && !l.trim().startsWith('`staff_user`'));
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

const columns = async (conn) => (await conn.query(
  "SELECT COLUMN_NAME n, EXTRA e FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cases' ORDER BY ORDINAL_POSITION"))[0];

suite('cases.brand_id on the real engine', () => {
  let conn;
  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['cases', 'brands']) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.query(casesDdl());
    const triggers = casesTriggers();
    if (triggers.length !== 2) throw new Error(`expected the 2 cases triggers in the dump, found ${triggers.length}`);
    for (const t of triggers) await conn.query(t);
    await conn.query("INSERT INTO cases (case_id, case_type, custom) VALUES ('OLD1', 'Bankruptcy - Ch. 7', JSON_OBJECT('cf_court', 'EDMI'))");
  });
  afterAll(async () => { if (conn) await conn.end(); });

  test('the lift is the real table: virtual cf_ columns and both triggers, and no brand_id yet', async () => {
    const cols = await columns(conn);
    expect(cols.some((c) => c.n === 'brand_id')).toBe(false);
    expect(cols.filter((c) => /^cf_/.test(c.n) && c.e === 'VIRTUAL GENERATED').length).toBeGreaterThanOrEqual(1);
    const [[row]] = await conn.query("SELECT case_type, case_subtype, cf_court FROM cases WHERE case_id = 'OLD1'");
    expect(row).toEqual({ case_type: 'Bankruptcy', case_subtype: 'Chapter 7', cf_court: 'EDMI' });   // the insert trigger ran
  });

  test('without brands the script refuses, in CHECK and in --apply, and adds nothing', async () => {
    for (const apply of [false, true]) {
      await expect(migrate.run(conn, { apply, log: () => {} })).rejects.toThrow(/brands is missing/);
    }
    expect((await columns(conn)).some((c) => c.n === 'brand_id')).toBe(false);
  });

  test('CHECK reads and writes nothing', async () => {
    await conn.query(br1.CREATE_BRANDS);
    const out = [];
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out).toEqual(['cases.brand_id: to add (1 cases)', '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr5CasesBrandId.js --apply']);
    expect((await columns(conn)).some((c) => c.n === 'brand_id')).toBe(false);
  });

  test('--apply adds the column INSTANT, after bk_7steps_course and ahead of custom; every row is NULL', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out.filter((l) => /✓/.test(l))).toEqual(['  ✓ added cases.brand_id']);
    expect(out[out.length - 1]).toMatch(/^\nGO — cases\.brand_id is live \(1 cases, none branded\)/);
    const names = (await columns(conn)).map((c) => c.n);
    const at = names.indexOf('brand_id');
    expect(names[at - 1]).toBe('bk_7steps_course');
    expect(names[at + 1]).toBe('custom');
    const [[c]] = await conn.query(
      "SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLUMN_COMMENT c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cases' AND COLUMN_NAME = 'brand_id'");
    expect(c).toMatchObject({ t: 'int unsigned', n: 'YES', d: null });
    expect(c.c).toMatch(/^brands\.id this case belongs to; NULL = the firm\./);
    const [[row]] = await conn.query("SELECT brand_id, cf_court FROM cases WHERE case_id = 'OLD1'");
    expect(row).toEqual({ brand_id: null, cf_court: 'EDMI' });
  });

  test('the table still works: both triggers, the generated columns, and a brand_id write', async () => {
    await conn.query("INSERT INTO cases (case_id, case_type, brand_id, custom) VALUES ('NEW1', 'Bankruptcy - Ch. 13', 4, JSON_OBJECT('cf_court', 'WDMI'))");
    await conn.query("UPDATE cases SET case_chapter = '7' WHERE case_id = 'NEW1'");
    const [[row]] = await conn.query("SELECT case_type, case_subtype, case_chapter, brand_id, cf_court FROM cases WHERE case_id = 'NEW1'");
    expect(row).toEqual({ case_type: 'Bankruptcy', case_subtype: 'Chapter 7', case_chapter: '7', brand_id: 4, cf_court: 'WDMI' });
    await conn.query("UPDATE cases SET brand_id = NULL WHERE case_id = 'NEW1'");
  });

  test('a rerun, and a CHECK after it, find nothing left to do', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — nothing left to do.');
    await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — CHECK passed, nothing left to do.');
  });

  test('a brand_id of the wrong shape is refused, never altered', async () => {
    await conn.query('ALTER TABLE cases MODIFY COLUMN brand_id int DEFAULT NULL');
    await expect(migrate.run(conn, { apply: true, log: () => {} })).rejects.toThrow(/cases\.brand_id exists with the wrong shape \(int,/);
    await conn.query('ALTER TABLE cases MODIFY COLUMN brand_id int unsigned DEFAULT NULL');
  });
});
