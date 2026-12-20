// tests/apptBrandFollowsCase.mysql.test.js
//
/**
 * The two queries that tell Schedule Appointment a case's brand, on REAL
 * MySQL: contactService.getContact(…, 'cases') (the contact page's case list
 * and the dialog's GET /api/contacts/:id/cases) and caseService.searchCases
 * (the case search). Each row carries cases.brand_id — a number for a branded
 * case, null for the firm's — which is what the dialog's Brand box follows
 * (tests/apptBrandFollowsCase.test.js).
 *
 * ── GATED ON YC_APPT_BRAND_MYSQL_URL — SKIPPED OTHERWISE ───────────────────
 *   YC_APPT_BRAND_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_appt_brand_test \
 *     npx jest tests/apptBrandFollowsCase.mysql.test.js --runInBand
 * A scratch server only: the URL is judged once, at module scope, by
 * tests/helpers/twinUrl.js (an explicit port that is not 3306, a database
 * ending in _test); refused or unset, the suite is skipped and nothing
 * connects. The database must exist. Tables contacts, cases, case_relate are
 * dropped and rebuilt from ref/database.sql — give this twin its own database.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');
const contactService = require('../services/contactService');
const caseService = require('../services/caseService');

const TWIN = checkTwinUrl(process.env.YC_APPT_BRAND_MYSQL_URL);
if (!TWIN.ok && process.env.YC_APPT_BRAND_MYSQL_URL) {
  console.warn(`[apptBrandFollowsCase.mysql] YC_APPT_BRAND_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['contacts', 'cases', 'case_relate'];

function dumpBlocks(dumpLines, table) {
  const out = [];
  let cur = null;
  const start = new RegExp(`^(?:CREATE TABLE|ALTER TABLE) \`${table}\`[ (]*$`);
  for (const line of dumpLines) {
    if (cur == null) { if (start.test(line)) cur = [line]; continue; }
    cur.push(line);
    if (/;\s*$/.test(line)) { out.push(cur.join('\n').replace(/;\s*$/, '')); cur = null; }
  }
  return out;
}

d('a case\'s brand in the rows the appointment dialog reads', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];

  beforeAll(async () => {
    if (!TWIN.ok) throw new Error('apptBrandFollowsCase.mysql: no vetted URL — refusing to connect');
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 2, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    const dumpLines = fs.readFileSync(path.join(__dirname, '..', 'ref/database.sql'), 'utf8').split('\n');
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of [...TABLES].reverse()) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of TABLES) {
      const blocks = dumpBlocks(dumpLines, t);
      if (!blocks.length) throw new Error(`ref/database.sql has no CREATE TABLE for ${t}`);
      for (const b of blocks) await pool.query(b);
    }
    await q(`INSERT INTO contacts (contact_id, contact_fname, contact_lname, contact_name) VALUES (1, 'Jane', 'Smith', 'Jane Q Smith')`);
    await q(`INSERT INTO cases (case_id, case_number, case_number_full, case_type, case_subtype, case_stage, case_status, case_open_date, brand_id) VALUES
      ('ABMED001', '26-1', '26-1-vmc', 'Mediation',  '', 'Open', '', '2026-01-02', 7),
      ('ABFIRM01', '26-2', '26-2-mar', 'Bankruptcy', 'Chapter 7', 'Open', '', '2026-01-01', NULL)`);
    await q(`INSERT INTO case_relate (case_relate_case_id, case_relate_client_id, case_relate_type) VALUES
      ('ABMED001', 1, 'Primary'), ('ABFIRM01', 1, 'Primary')`);
  }, 60000);

  afterAll(async () => { if (pool) await pool.end(); });

  test('a contact\'s cases: brand_id is the case\'s — a number, or null for the firm', async () => {
    const out = await contactService.getContact(pool, 1, 'cases');
    const byId = Object.fromEntries(out.cases.map((c) => [c.case_id, c]));
    expect(Object.keys(byId).sort()).toEqual(['ABFIRM01', 'ABMED001']);
    expect(byId.ABMED001.brand_id).toBe(7);
    expect(byId.ABFIRM01.brand_id).toBeNull();
    expect('brand_id' in byId.ABFIRM01).toBe(true);
  });

  test('the case search: the same on every row it returns', async () => {
    const { cases } = await caseService.searchCases(pool, { q: 'Jane' });
    const byId = Object.fromEntries(cases.map((c) => [c.case_id, c]));
    expect(Object.keys(byId).sort()).toEqual(['ABFIRM01', 'ABMED001']);
    expect(byId.ABMED001.brand_id).toBe(7);
    expect(byId.ABFIRM01.brand_id).toBeNull();
    expect('brand_id' in byId.ABFIRM01).toBe(true);
  });
});
