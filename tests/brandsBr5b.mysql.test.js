/**
 * Brands BR5b on real MySQL — a case's brand (cases.brand_id).
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Tables are lifted from ref/database.sql, so the
 * column is the one scripts/brandsBr5CasesBrandId.js added. Builds every
 * table it touches and drops them first (it shares `cases` / `brands` with
 * tests/brandsBr5a.mysql.test.js). Real caseService, brandService and
 * resolverService on a real pool; only the event emit is stubbed.
 *
 * What it pins on the engine:
 *   - createCase / updateCase store NULL or an ACTIVE brand's id, read back
 *     as a NUMBER; a malformed id, an unknown brand and a retired brand are a
 *     400 and nothing is written.
 *   - updateCase keeps the brand a case already holds after that brand is
 *     retired (number or digit string), and still lets it be cleared.
 *   - The resolver: a send about a case with no appointment takes the case's
 *     brand; an appointment in the send decides alone (an unbranded
 *     appointment on a branded case is the firm's); refs.brand_id wins.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn() }));

const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const fieldDefs = require('../services/fieldDefService');
const brandService = require('../services/brandService');
const caseService = require('../services/caseService');
const { resolve } = require('../services/resolverService');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr5b.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['cases', 'brands', 'appts', 'field_defs', 'entity_folders'];

function creates(tables) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    for (const t of tables) {
      if (lines[i].startsWith(`CREATE TABLE \`${t}\` (`)) {
        const buf = [];
        for (; i < lines.length; i++) { buf.push(lines[i]); if (/^\) ENGINE=.*;$/.test(lines[i])) break; }
        out.push(buf.join('\n'));
      }
    }
  }
  if (out.length !== tables.length) throw new Error(`schema extraction found ${out.length} of ${tables.length} CREATE blocks`);
  return out;
}

const ACTIVE = 3; const RETIRED = 4; const CASE = 'BR5BCASE';
const TEXT = '{{firm.name}}|{{brand.slug|default:NONE}}';

d('a case\'s brand on real MySQL', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const brandOf = async (id) => (await q('SELECT brand_id FROM cases WHERE case_id = ?', [id]))[0].brand_id;
  const refusal = async (p) => { try { await p; return 'no error'; } catch (e) { return e.status; } };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 5, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const sql of creates(TABLES)) await q(sql);
    await q('SET FOREIGN_KEY_CHECKS = 1');
  });

  beforeEach(async () => {
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    fieldDefs.bump();
    brandService.invalidate();
    await primeFirm();
    await q(`INSERT INTO brands (id, slug, name, active) VALUES (?, 'live', 'Live Brand', 1), (?, 'gone', 'Gone Brand', 0)`, [ACTIVE, RETIRED]);
    await q(`INSERT INTO cases (case_id, case_type, custom) VALUES (?, 'Mediation', '{}')`, [CASE]);
  });

  afterAll(async () => {
    resetFirm();
    if (!pool) return;
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await pool.end();
  });

  test('the column is the one the migration added: int unsigned, nullable, NULL by default', async () => {
    const [col] = await q(`SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM information_schema.COLUMNS
                            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cases' AND COLUMN_NAME = 'brand_id'`);
    expect(col).toEqual({ COLUMN_TYPE: 'int unsigned', IS_NULLABLE: 'YES', COLUMN_DEFAULT: null });
    expect(await brandOf(CASE)).toBeNull();
  });

  describe('createCase', () => {
    test('an active brand is stored (number or digit string) and reads back as a number; none = NULL', async () => {
      const a = await caseService.createCase(pool, { case_type: 'Mediation', brand_id: ACTIVE });
      const b = await caseService.createCase(pool, { case_type: 'Mediation', BRAND_ID: String(ACTIVE) });
      const c = await caseService.createCase(pool, { case_type: 'Mediation' });
      const e = await caseService.createCase(pool, { case_type: 'Mediation', brand_id: '' });
      expect([await brandOf(a.case_id), await brandOf(b.case_id), await brandOf(c.case_id), await brandOf(e.case_id)])
        .toEqual([ACTIVE, ACTIVE, null, null]);
    });

    test.each([['a retired brand', RETIRED], ['an unknown brand', 999], ['a non-id', 'abc'], ['a negative', -3],
      ['a decimal', '3.5'], ['true', true], ['an object', { id: 3 }]])('%s is a 400 and no case is made', async (_n, v) => {
      expect(await refusal(caseService.createCase(pool, { case_type: 'Mediation', brand_id: v }))).toBe(400);
      expect((await q('SELECT COUNT(*) AS n FROM cases'))[0].n).toBe(1);
    });
  });

  describe('updateCase', () => {
    test('set, change nothing else, clear — and the diff names brand_id', async () => {
      const r = await caseService.updateCase(pool, CASE, { brand_id: String(ACTIVE) });
      expect(r.updated_fields).toContain('brand_id');
      expect(await brandOf(CASE)).toBe(ACTIVE);
      await caseService.updateCase(pool, CASE, { brand_id: null });
      expect(await brandOf(CASE)).toBeNull();
      await caseService.updateCase(pool, CASE, { brand_id: ACTIVE });
      await caseService.updateCase(pool, CASE, { brand_id: '' });
      expect(await brandOf(CASE)).toBeNull();
    });

    test.each([['a retired brand', RETIRED], ['an unknown brand', 999], ['a non-id', 'abc'], ['zero', 0], ['true', true]])(
      '%s is a 400 and the case keeps what it had, other fields included', async (_n, v) => {
        await caseService.updateCase(pool, CASE, { brand_id: ACTIVE });
        expect(await refusal(caseService.updateCase(pool, CASE, { brand_id: v, case_type: 'Changed' }))).toBe(400);
        expect(await q('SELECT brand_id, case_type FROM cases WHERE case_id = ?', [CASE])).toEqual([{ brand_id: ACTIVE, case_type: 'Mediation' }]);
      });

    test('a brand retired AFTER it was set: sending it back unchanged saves; another retired one does not; clearing does', async () => {
      await caseService.updateCase(pool, CASE, { brand_id: ACTIVE });
      await q('UPDATE brands SET active = 0 WHERE id = ?', [ACTIVE]);
      await caseService.updateCase(pool, CASE, { brand_id: ACTIVE, case_type: 'One' });
      await caseService.updateCase(pool, CASE, { BRAND_ID: String(ACTIVE), case_type: 'Two' });
      expect(await q('SELECT brand_id, case_type FROM cases WHERE case_id = ?', [CASE])).toEqual([{ brand_id: ACTIVE, case_type: 'Two' }]);
      expect(await refusal(caseService.updateCase(pool, CASE, { brand_id: RETIRED }))).toBe(400);
      await caseService.updateCase(pool, CASE, { brand_id: null });
      expect(await brandOf(CASE)).toBeNull();
      // two spellings of the key in one write are refused whole
      expect(await refusal(caseService.updateCase(pool, CASE, { brand_id: null, BRAND_ID: RETIRED }))).toBe(400);
      expect(await brandOf(CASE)).toBeNull();
      // …and once cleared, the retired brand cannot be put back
      expect(await refusal(caseService.updateCase(pool, CASE, { brand_id: ACTIVE }))).toBe(400);
    });
  });

  describe('the resolver', () => {
    beforeEach(async () => {
      await q('UPDATE cases SET brand_id = ? WHERE case_id = ?', [ACTIVE, CASE]);
      await q(`INSERT INTO cases (case_id, case_type, custom) VALUES ('BR5BFIRM', 'Bankruptcy', '{}')`);
      await q(`INSERT INTO appts (appt_id, appt_case_id, brand_id) VALUES (70, ?, NULL), (71, 'BR5BFIRM', ?)`, [CASE, RETIRED]);
    });
    const out = async (refs) => (await resolve({ db: pool, text: TEXT, refs })).text;

    test('a send about a case, no appointment: the case\'s brand; a case without one is the firm\'s', async () => {
      expect(await out({ cases: { case_id: CASE } })).toBe('Live Brand|live');
      expect(await out({ cases: { case_id: 'BR5BFIRM' } })).toBe('Firm LLP|NONE');
      expect(await out({ cases: { case_id: 'NOSUCHCASE' } })).toBe('Firm LLP|NONE');
    });

    test('a RETIRED brand still brands its case', async () => {
      await q('UPDATE cases SET brand_id = ? WHERE case_id = ?', [RETIRED, CASE]);
      expect(await out({ cases: { case_id: CASE } })).toBe('Gone Brand|gone');
    });

    test('an appointment in the send decides alone, whatever the case holds', async () => {
      expect(await out({ cases: { case_id: CASE }, appts: { appt_id: 70 } })).toBe('Firm LLP|NONE');          // unbranded appt, branded case
      expect(await out({ cases: { case_id: 'BR5BFIRM' }, appts: { appt_id: 71 } })).toBe('Gone Brand|gone');  // branded appt, firm case
    });

    test('refs.brand_id wins over the case — null included', async () => {
      expect(await out({ cases: { case_id: CASE }, brand_id: RETIRED })).toBe('Gone Brand|gone');
      expect(await out({ cases: { case_id: CASE }, brand_id: null })).toBe('Firm LLP|NONE');
    });
  });
});
