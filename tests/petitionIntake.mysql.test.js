/**
 * REAL-ENGINE TWIN of tests/petitionIntake.test.js — which client a petition
 * belongs to, and what lands on the case, over MySQL 8 with the production
 * schema (its triggers included).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Protocol of tests/logCommDate.mysql.test.js (read its header): a FRESH
 * throwaway *_test database loaded from ref/database.sql, timezone tables
 * loaded, --runInBand.
 */
'use strict';

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[petitionIntake.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

maybe('petition intake on real MySQL', () => {
  const mysql = require('mysql2/promise');
  const domainEvents = require('../lib/domainEvents');
  const { withTransaction } = require('../lib/withTransaction');
  const { processPetition } = require('../services/petitionIntakeService');
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const contact = async (fname, lname) => (await q(
    "INSERT INTO contacts (contact_type, contact_fname, contact_mname, contact_lname) VALUES ('Client', ?, '', ?)", [fname, lname])).insertId;
  const openCase = async (id, contactId, { opened = 'CURDATE()', subtype = '', stage = 'Open' } = {}) => {
    await q(`INSERT INTO cases (case_id, case_type, case_subtype, case_stage, case_status, case_open_date)
             VALUES (?, 'Bankruptcy', ?, ?, 'Lead', ${opened})`, [id, subtype, stage]);
    await q("INSERT INTO case_relate (case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (?, ?, 'Primary')", [id, contactId]);
  };
  const file = (over) => processPetition(pool, { case_name: 'Martin Sample', case_number: '26-99001', chapter: '13', file_date: '12/10/2026', ...over });
  const caseRow = async (id) => (await q(
    "SELECT case_number, case_subtype, case_chapter, case_stage, DATE_FORMAT(case_file_date, '%Y-%m-%d') AS filed FROM cases WHERE case_id = ?", [id]))[0];

  beforeAll(() => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 4 });
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);
    pool.pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    jest.spyOn(domainEvents, 'emit').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterAll(async () => { jest.restoreAllMocks(); if (pool) await pool.end(); });
  beforeEach(async () => { for (const t of ['log', 'case_relate', 'cases', 'contacts']) await q(`DELETE FROM ${t}`); });

  test('namesakes: the one with this year\'s open case is stamped; the repeat notice changes nothing', async () => {
    const old = await contact('Martin', 'Sample'); const now = await contact('Martin', 'Sample');
    await openCase('PETAAAA1', now, { subtype: 'Chapter 13' });
    const first = (await file()).body;
    expect([first.action, first.case_id, first.contact_id]).toEqual(['stamped', 'PETAAAA1', now]);
    expect(await caseRow('PETAAAA1')).toEqual({ case_number: '26-99001', case_subtype: 'Chapter 13', case_chapter: '13', case_stage: 'Filed', filed: '2026-12-10' });
    const again = (await file()).body;
    expect([again.action, again.contact_id, again.review]).toEqual(['already_filed', now, []]);
    expect(await q('SELECT COUNT(*) AS n FROM cases')).toEqual([{ n: 1 }]);
    expect(old).not.toBe(now);
  });

  test.each([
    ['opened over a year ago', { opened: 'DATE_SUB(CURDATE(), INTERVAL 13 MONTH)' }],
    ['for another chapter', { subtype: 'Chapter 7' }],
    ['already filed', { stage: 'Filed' }],
  ])('namesakes: a case %s is not evidence', async (_l, opts) => {
    await contact('Martin', 'Sample'); const b = await contact('Martin', 'Sample');
    await openCase('PETAAAA1', b, opts);
    const before = await caseRow('PETAAAA1');
    const r = await file();
    expect([r.httpStatus, r.body.action]).toEqual([409, 'ambiguous_primary']);
    expect(await caseRow('PETAAAA1')).toEqual(before);
  });

  test('namesakes who both have an open case: nobody is picked', async () => {
    await openCase('PETAAAA1', await contact('Martin', 'Sample')); await openCase('PETAAAA2', await contact('Martin', 'Sample'));
    expect((await file()).httpStatus).toBe(409);
  });

  test('an unknown company becomes an organization with a filed case', async () => {
    const { body } = await file({ case_name: 'SMITH AND SONS, LLC', chapter: '11' });
    expect(body.action).toBe('created');
    expect(await q('SELECT contact_kind, contact_name FROM contacts')).toEqual([{ contact_kind: 'org', contact_name: 'SMITH AND SONS, LLC' }]);
    expect(await caseRow(body.case_id)).toMatchObject({ case_number: '26-99001', case_stage: 'Filed', case_subtype: 'Chapter 11' });
  });

  test('a couple: both are linked in their own roles', async () => {
    const a = await contact('Ann', 'Lee'); await openCase('PETAAAA1', a);
    const { body } = await file({ case_name: 'Ann Lee and Bob Lee' });
    expect([body.action, body.secondary.status, body.review]).toEqual(['stamped', 'created', []]);
    expect(await q('SELECT case_relate_client_id AS c, case_relate_type AS t FROM case_relate ORDER BY t')).toEqual(
      [{ c: a, t: 'Primary' }, { c: body.secondary.contact_id, t: 'Secondary' }]);
  });
});
