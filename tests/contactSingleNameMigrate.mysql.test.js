// tests/contactSingleNameMigrate.mysql.test.js
//
/**
 * scripts/contactSingleNameMigrate.js against a real engine (YC_TEST_MYSQL_URL,
 * a *_test database, never port 3306 — the intakeNameReview.mysql guard).
 *
 * WHAT IS LOCKED
 *   - The file parses to both triggers; the new bodies differ from the old one.
 *   - CHECK on the OLD triggers: GO, lists exactly the rows the old body broke,
 *     changes nothing.
 *   - --apply: both triggers carry the file's body, no temporary trigger is
 *     left, the broken rows are re-derived, and every other row is untouched.
 *   - The new bodies: "Sharron" (blank last name) → contact_name "Sharron",
 *     contact_lfm_name "Sharron"; full names and orgs exactly as before; an
 *     UPDATE re-derives through the update trigger.
 *   - Re-runs are idempotent; a swap stopped after the old trigger was dropped
 *     resumes (no window: the temporary trigger names rows meanwhile).
 *   - A trigger with an unknown body is NO-GO and nothing changes.
 *
 * Run: YC_TEST_MYSQL_URL=mysql://u:p@127.0.0.1:3307/yc_test npx jest tests/contactSingleNameMigrate.mysql.test.js
 */
'use strict';

const mysql = require('mysql2/promise');
const mig = require('../scripts/contactSingleNameMigrate');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
// What is marked db-free runs without it, in CI.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[contactSingleNameMigrate.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;

// twin: db-free — runs with no URL; it builds no connection
test('the migration file parses to both triggers, each changed from the old body', () => {
  const b = mig.fileBodies();
  expect(Object.keys(b).sort()).toEqual(['contact_name_insert', 'contact_name_update']);
  expect(b.contact_name_insert).toBe(b.contact_name_update);
  expect(b.contact_name_insert).not.toBe(mig.OLD_BODY);
  // contact_rname is untouched.
  const rname = (s) => s.slice(s.indexOf('NEW.contact_rname'));
  expect(rname(b.contact_name_insert)).toBe(rname(mig.OLD_BODY));
});

d('contactSingleNameMigrate (real engine)', () => {
  let conn;
  const q = async (sql, p) => (await conn.query(sql, p))[0];
  const quiet = { say: () => {} };
  const names = async (id) => (await q('SELECT contact_name AS n, contact_lfm_name AS l, contact_rname AS r FROM contacts WHERE contact_id = ?', [id]))[0];
  const triggers = async () => (await q(mig.SQL.triggers)).map((r) => r.name).sort();

  async function oldWorld() {
    await q('DROP TABLE IF EXISTS contacts');
    await q(`CREATE TABLE contacts (
      contact_id INT AUTO_INCREMENT PRIMARY KEY,
      contact_kind VARCHAR(12) DEFAULT 'person',
      contact_fname VARCHAR(100) DEFAULT '', contact_mname VARCHAR(100) DEFAULT '', contact_lname VARCHAR(100) DEFAULT '',
      contact_org_name VARCHAR(120) DEFAULT '',
      contact_name VARCHAR(255) DEFAULT '', contact_lfm_name VARCHAR(255) DEFAULT '', contact_rname VARCHAR(255) DEFAULT ''
    ) COLLATE utf8mb4_general_ci`);
    for (const [name, event] of Object.entries(mig.TRIGGERS)) {
      await q(`CREATE TRIGGER \`${name}\` BEFORE ${event} ON \`contacts\` FOR EACH ROW ${mig.OLD_BODY}`);
    }
    await q(`INSERT INTO contacts (contact_id, contact_kind, contact_fname, contact_mname, contact_lname, contact_org_name) VALUES
      (1, 'person', 'Ann', '', 'Lee', ''),
      (2, 'person', 'John', 'Q', 'Public Jr.', ''),
      (3, 'person', 'Chardonnay', '', '', ''),
      (4, 'org', '', '', '', 'Acme, Inc.'),
      (5, NULL, 'Tamika', NULL, NULL, '')`);
  }

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
  });
  afterAll(async () => {
    if (!conn) return;
    await q('DROP TABLE IF EXISTS contacts');
    await conn.end();
  });

  test('the old body is what broke single names', async () => {
    await oldWorld();
    expect(await names(3)).toEqual({ n: 'Chardonnay ', l: ', Chardonnay', r: '' });
  });

  test('CHECK: GO, lists the broken rows, changes nothing', async () => {
    await oldWorld();
    const r = await mig.run(conn, { apply: false, ...quiet });
    expect(r).toMatchObject({ ok: true, applied: false });
    const st = await mig.state(conn);
    expect(st.rows.map((x) => x.contact_id)).toEqual([3, 5]);
    expect(st.triggers.contact_name_insert).toMatchObject({ main: 'old', tmp: 'absent' });
    expect(await names(3)).toEqual({ n: 'Chardonnay ', l: ', Chardonnay', r: '' });
  });

  test('--apply swaps both triggers, re-derives the broken rows, leaves the rest alone', async () => {
    await oldWorld();
    const before = await q('SELECT * FROM contacts WHERE contact_id IN (1, 2, 4) ORDER BY contact_id');
    const r = await mig.run(conn, { apply: true, ...quiet });
    expect(r).toMatchObject({ ok: true, applied: true });
    expect(await triggers()).toEqual(['contact_name_insert', 'contact_name_update']);
    expect(await names(3)).toEqual({ n: 'Chardonnay', l: 'Chardonnay', r: '' });
    expect(await names(5)).toEqual({ n: 'Tamika', l: 'Tamika', r: '' });
    expect(await q('SELECT * FROM contacts WHERE contact_id IN (1, 2, 4) ORDER BY contact_id')).toEqual(before);

    // The new bodies on fresh writes.
    await q("INSERT INTO contacts (contact_id, contact_fname, contact_lname) VALUES (10, 'Sharron', '')");
    expect(await names(10)).toEqual({ n: 'Sharron', l: 'Sharron', r: '' });
    await q("INSERT INTO contacts (contact_id, contact_fname, contact_mname, contact_lname) VALUES (11, 'Mary', 'Ann', '')");
    expect(await names(11)).toEqual({ n: 'Mary Ann', l: 'Mary Ann', r: 'Ann' });
    await q("INSERT INTO contacts (contact_id, contact_fname, contact_lname) VALUES (12, 'Ann', 'Lee')");
    expect(await names(12)).toEqual(await names(1));
    await q("UPDATE contacts SET contact_lname = 'Smith' WHERE contact_id = 10");
    expect(await names(10)).toEqual({ n: 'Sharron Smith', l: 'Smith, Sharron', r: 'Smith' });
    await q("UPDATE contacts SET contact_lname = '' WHERE contact_id = 10");
    expect(await names(10)).toEqual({ n: 'Sharron', l: 'Sharron', r: '' });
    expect(await names(4)).toEqual({ n: 'Acme, Inc.', l: 'Acme, Inc.', r: 'Acme, Inc.' });

    // Idempotent.
    expect(await mig.run(conn, { apply: true, ...quiet })).toMatchObject({ ok: true, applied: false });
  });

  test('a swap that stopped after the old trigger was dropped resumes', async () => {
    await oldWorld();
    const body = mig.fileBodies().contact_name_insert;
    await q(`CREATE TRIGGER \`contact_name_insert_sn_tmp\` BEFORE INSERT ON \`contacts\` FOR EACH ROW FOLLOWS \`contact_name_insert\` ${body}`);
    await q('DROP TRIGGER `contact_name_insert`');
    // The temporary trigger names rows in the meantime — no window.
    await q("INSERT INTO contacts (contact_id, contact_fname, contact_lname) VALUES (20, 'Vishu', '')");
    expect(await names(20)).toEqual({ n: 'Vishu', l: 'Vishu', r: '' });
    expect((await mig.state(conn)).triggers.contact_name_insert).toMatchObject({ main: 'absent', tmp: 'new' });
    const r = await mig.run(conn, { apply: true, ...quiet });
    expect(r).toMatchObject({ ok: true, applied: true });
    expect(await triggers()).toEqual(['contact_name_insert', 'contact_name_update']);
  });

  test('an unknown trigger body is NO-GO and nothing changes', async () => {
    await oldWorld();
    await q('DROP TRIGGER `contact_name_update`');
    await q("CREATE TRIGGER `contact_name_update` BEFORE UPDATE ON `contacts` FOR EACH ROW SET NEW.contact_name = 'x'");
    const r = await mig.run(conn, { apply: true, ...quiet });
    expect(r).toMatchObject({ ok: false, applied: false });
    expect((await mig.state(conn)).triggers.contact_name_insert.main).toBe('old');
    expect(await names(3)).toEqual({ n: 'Chardonnay ', l: ', Chardonnay', r: '' });
  });
});
