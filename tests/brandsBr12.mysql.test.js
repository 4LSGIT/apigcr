/**
 * Brands BR12 — each portal shows its own cases, on the real engine.
 *
 * The rule is three SQL predicates (services/portalCaseService.js
 * _scopedCaseRows + getCaseView, services/portalDocsService.js _scopedCaseRow)
 * built from lib/portalBrand.js caseScope: `c.brand_id IS NULL` on the firm's
 * portal, `c.brand_id = ?` on a brand's. A mocked query cannot show that a
 * NULL brand is excluded by `= ?` and matched only by `IS NULL`, or that the
 * clause sits inside the WHERE of each statement — so the services run here
 * against `cases` and `case_relate` lifted from ref/database.sql as it stands.
 *
 * pipelineService answers 404 for every case (a mock of a collaborator, not of
 * the module under test): listCases then keeps the row with a null stage, and
 * getCaseView returns null after its scope query — so what each scope query
 * FOUND is read off the connection, not inferred from the return value.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds cases and case_relate.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands12_test npx jest tests/brandsBr12.mysql.test.js
 */
'use strict';

jest.mock('../services/pipelineService', () => ({
  getPipeline: jest.fn(async () => { const e = new Error('no pipeline'); e.status = 404; throw e; }),
}));

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const portalCases = require('../services/portalCaseService');
const portalDocs = require('../services/portalDocsService');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr12.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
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

// contact 55: a firm case, two cases of brand 3 (one as Secondary), one of brand 4,
// and a brand-3 case it is only 'Other' on. contact 66: its own brand-3 case.
const CASES = [['F1', null], ['V1', 3], ['V2', 3], ['W1', 4], ['O1', 3], ['V9', 3], ['F9', null]];
const RELATE = [[1, 'F1', 55, 'Primary'], [2, 'V1', 55, 'Primary'], [3, 'V2', 55, 'Secondary'], [4, 'W1', 55, 'Primary'],
  [5, 'O1', 55, 'Other'], [6, 'V9', 66, 'Primary'], [7, 'F9', 66, 'Primary']];
const PORTALS = [[null, ['F1']], [3, ['V1', 'V2']], [4, ['W1']], [99, []]];

suite('each portal shows its own cases — the three scope queries on the real engine', () => {
  let conn;
  let found;   // case ids returned by the statements of the call under test
  const db = { query: async (...a) => { const r = await conn.query(...a); if (Array.isArray(r[0])) r[0].forEach((row) => row.case_id && found.push(String(row.case_id))); return r; } };

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    for (const t of ['case_relate', 'cases']) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.query(ddl('cases'));
    await conn.query(ddl('case_relate'));
    for (const [id, brand] of CASES) await conn.query('INSERT INTO cases (case_id, brand_id, case_type) VALUES (?, ?, ?)', [id, brand, 'Mediation']);
    for (const r of RELATE) await conn.query('INSERT INTO case_relate (case_relate_id, case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (?, ?, ?, ?)', r);
  });
  afterAll(async () => { if (conn) await conn.end(); });
  beforeEach(() => { found = []; });

  test('the lift carries cases.brand_id, nullable — the column the rule reads', async () => {
    const [[col]] = await conn.query("SELECT IS_NULLABLE n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cases' AND COLUMN_NAME = 'brand_id'");
    expect(col).toEqual({ n: 'YES' });
    const [[n]] = await conn.query('SELECT COUNT(*) AS n, COUNT(brand_id) AS branded FROM cases');
    expect([Number(n.n), Number(n.branded)]).toEqual([7, 5]);
  });

  test.each(PORTALS)('the case list on portal %p is exactly its own cases', async (brandId, ids) => {
    const list = await portalCases.listCases(db, 55, brandId);
    expect(list.map((c) => c.case_id).sort()).toEqual(ids);
  });

  test('no brand argument is the firm\'s portal', async () => {
    expect((await portalCases.listCases(db, 55)).map((c) => c.case_id)).toEqual(['F1']);
  });

  test.each(PORTALS)('a case by id on portal %p: found only when it is that portal\'s', async (brandId, ids) => {
    for (const id of ['F1', 'V1', 'V2', 'W1', 'O1', 'V9']) {
      found = [];
      await portalCases.getCaseView(db, 55, id, brandId);
      expect([id, found]).toEqual([id, ids.includes(id) ? [id] : []]);
    }
  });

  test.each(PORTALS)('a case\'s documents on portal %p: the same rule', async (brandId, ids) => {
    for (const id of ['F1', 'V1', 'V2', 'W1', 'O1', 'V9']) {
      const row = await portalDocs._scopedCaseRow(db, 55, id, brandId);
      expect([id, row && row.case_id]).toEqual([id, ids.includes(id) ? id : null]);
    }
    // and through the public function: a case of another portal is the uniform "not found"
    const other = ['F1', 'V1', 'W1'].find((id) => !ids.includes(id));
    expect(await portalDocs.listDocs(db, 55, other, brandId)).toBeNull();
  });

  test('another client\'s cases stay theirs on every portal', async () => {
    expect((await portalCases.listCases(db, 66, null)).map((c) => c.case_id)).toEqual(['F9']);
    expect((await portalCases.listCases(db, 66, 3)).map((c) => c.case_id)).toEqual(['V9']);
    expect(await portalDocs._scopedCaseRow(db, 66, 'V1', 3)).toBeNull();
  });

  test('every case of the client is on exactly one portal (the visible ones; \'Other\' on none)', async () => {
    const seen = [];
    for (const brandId of [null, 3, 4]) seen.push(...(await portalCases.listCases(db, 55, brandId)).map((c) => c.case_id));
    expect(seen.sort()).toEqual(['F1', 'V1', 'V2', 'W1']);
  });
});
