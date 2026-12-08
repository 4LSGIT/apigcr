/**
 * Brands BR5b — a case's brand (cases.brand_id), in memory.
 *
 * The same contract tests/brandsBr5b.mysql.test.js proves on a real engine
 * (CI skips that one), here on scripted databases that THROW on any statement
 * they do not know:
 *   - caseService.createCase / updateCase: brand_id is NULL or an ACTIVE
 *     brand (brandService.stampable — a 400 otherwise, before any write);
 *     updateCase keeps the value the case already holds without asking.
 *   - resolverService: with no refs.brand_id and no appointment, a send
 *     anchored on refs.cases.case_id takes the case's brand, by ONE query,
 *     and only when the text holds a firm.* / brand.* placeholder.
 * Only the event emit is stubbed; no module under test is mocked.
 */
'use strict';

jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));

const { BRAND, makeDb, primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const fieldDefs = require('../services/fieldDefService');
const brandService = require('../services/brandService');
const caseService = require('../services/caseService');
const { resolve } = require('../services/resolverService');

const BRAND_CHECK = 'SELECT id, active FROM brands WHERE id = ? LIMIT 1';
const CASE_BRAND = /^SELECT brand_id FROM cases WHERE case_id = \? LIMIT 1$/;   // makeDb().count takes a RegExp

/** A cases world for caseService: one case C1, brands 3 (active) and 4 (retired). */
function caseWorld({ brandId = null, brands = { 3: 1, 4: 0 } } = {}) {
  const sql = []; const writes = [];
  const row = { case_id: 'C1', case_type: 'Mediation', brand_id: brandId, custom: '{}' };
  const query = async (text, params = []) => {
    const flat = String(text).replace(/\s+/g, ' ').trim();
    sql.push(flat);
    if (/^SELECT COLUMN_NAME FROM information_schema\.COLUMNS/.test(flat)) {
      return [['case_id', 'case_type', 'brand_id', 'custom'].map((c) => ({ COLUMN_NAME: c }))];
    }
    if (flat === BRAND_CHECK) return [params[0] in brands ? [{ id: params[0], active: brands[params[0]] }] : []];
    if (flat === 'SELECT * FROM cases WHERE case_id = ?') return [[{ ...row }]];
    if (flat === 'SELECT case_id FROM cases WHERE case_id = ? LIMIT 1') return [[{ case_id: row.case_id }]];
    if (/^UPDATE cases SET /.test(flat) || /^INSERT INTO cases /.test(flat)) { writes.push([flat, params]); return [{ affectedRows: 1 }]; }
    if (/FROM field_defs/.test(flat) || /entity_folders/.test(flat)) return [[]];
    throw new Error(`brandsBr5b caseWorld: unexpected statement: ${flat}`);
  };
  return { query, sql, writes, count: (s) => sql.filter((x) => x === s).length };
}
const refusal = async (p) => { try { await p; return 'no error'; } catch (e) { return e.status; } };

beforeEach(async () => {
  fieldDefs.bump();
  brandService.invalidate();
  await primeFirm();
});
afterAll(() => resetFirm());

describe('caseService.updateCase: brand_id', () => {
  test('an active brand is written as a NUMBER, from a number or a digit string, after one fresh check', async () => {
    for (const v of [3, '3']) {
      const db = caseWorld();
      const r = await caseService.updateCase(db, 'C1', { brand_id: v });
      expect(db.writes).toEqual([['UPDATE cases SET `brand_id` = ? WHERE case_id = ?', [3, 'C1']]]);
      expect(db.count(BRAND_CHECK)).toBe(1);
      expect(r.updated_fields).toEqual(['brand_id']);
    }
  });

  test('null and "" clear it (NULL), with no brand lookup', async () => {
    for (const v of [null, '']) {
      const db = caseWorld({ brandId: 3 });
      await caseService.updateCase(db, 'C1', { brand_id: v });
      expect(db.writes).toEqual([['UPDATE cases SET `brand_id` = ? WHERE case_id = ?', [null, 'C1']]]);
      expect(db.count(BRAND_CHECK)).toBe(0);
    }
  });

  test.each([['a retired brand', 4], ['an unknown brand', 999], ['a non-id', 'abc'], ['zero', 0], ['a negative', -3],
    ['a decimal string', '3.5'], ['true', true], ['an array', [3]]])('%s → 400, and NOTHING is written', async (_n, v) => {
    const db = caseWorld({ brandId: 3 });
    expect(await refusal(caseService.updateCase(db, 'C1', { case_type: 'Changed', brand_id: v }))).toBe(400);
    expect(db.writes).toEqual([]);
  });

  test('the brand the case already holds is kept without a check — retired since, number or string, any key case', async () => {
    for (const fields of [{ brand_id: 4 }, { brand_id: '4' }, { BRAND_ID: 4 }]) {
      const db = caseWorld({ brandId: 4 });                       // 4 is retired
      await caseService.updateCase(db, 'C1', { ...fields, case_type: 'Edited' });
      expect(db.count(BRAND_CHECK)).toBe(0);
      expect(db.writes).toHaveLength(1);
      expect(db.writes[0][1]).toEqual(expect.arrayContaining([4, 'Edited', 'C1']));
    }
  });

  test('…but a DIFFERENT retired brand is refused, and so is the retired one on a case that has none', async () => {
    expect(await refusal(caseService.updateCase(caseWorld({ brandId: 3 }), 'C1', { brand_id: 4 }))).toBe(400);
    expect(await refusal(caseService.updateCase(caseWorld({ brandId: null }), 'C1', { brand_id: 4 }))).toBe(400);
    // the key in any letter case is the same column (MySQL would take it)
    const upper = caseWorld({ brandId: 3 });
    expect(await refusal(caseService.updateCase(upper, 'C1', { BRAND_ID: 4 }))).toBe(400);
    expect(upper.writes).toEqual([]);
    // two spellings in one write: refused whole, whichever would have passed alone
    for (const fields of [{ brand_id: null, BRAND_ID: 4 }, { brand_id: 3, Brand_Id: 3 }, { BRAND_ID: 4, brand_id: 3 }]) {
      const two = caseWorld({ brandId: 3 });
      expect(await refusal(caseService.updateCase(two, 'C1', fields))).toBe(400);
      expect(two.writes).toEqual([]);
    }
    // 0 is not "the same as none": Number(null) is 0 too
    const db = caseWorld({ brandId: null });
    expect(await refusal(caseService.updateCase(db, 'C1', { brand_id: 0 }))).toBe(400);
    expect(db.writes).toEqual([]);
  });

  test('a write that does not name brand_id asks nothing about brands', async () => {
    const db = caseWorld({ brandId: 4 });
    await caseService.updateCase(db, 'C1', { case_type: 'Edited' });
    expect(db.sql.filter((s) => /brands/.test(s))).toEqual([]);
    expect(db.writes).toEqual([['UPDATE cases SET `case_type` = ? WHERE case_id = ?', ['Edited', 'C1']]]);
  });
});

describe('caseService.createCase: brand_id', () => {
  const insert = (db) => db.writes.filter(([s]) => /^INSERT INTO cases/.test(s));

  test('an active brand is inserted as a number; "" and null as NULL', async () => {
    for (const [v, stored] of [[3, 3], ['3', 3], ['', null], [null, null]]) {
      const db = caseWorld();
      await caseService.createCase(db, { case_type: 'Mediation', brand_id: v });
      const [[text, params]] = insert(db);
      expect(text).toMatch(/^INSERT INTO cases \(`case_id`, `case_type`, `brand_id`\) VALUES \(\?, \?, \?\)$/);
      expect(params.slice(1)).toEqual(['Mediation', stored]);
    }
  });

  test('the key in any letter case is checked too, and two spellings at once are refused', async () => {
    const db = caseWorld();
    expect(await refusal(caseService.createCase(db, { case_type: 'Mediation', Brand_Id: 4 }))).toBe(400);
    expect(await refusal(caseService.createCase(db, { case_type: 'Mediation', brand_id: 3, BRAND_ID: 3 }))).toBe(400);
    expect(db.writes).toEqual([]);
  });

  test.each([['a retired brand', 4], ['an unknown brand', 999], ['a non-id', 'abc'], ['true', true]])(
    '%s → 400 and no INSERT', async (_n, v) => {
      const db = caseWorld();
      expect(await refusal(caseService.createCase(db, { case_type: 'Mediation', brand_id: v }))).toBe(400);
      expect(db.writes).toEqual([]);
    });

  test('a create that names no brand asks nothing about brands', async () => {
    const db = caseWorld();
    await caseService.createCase(db, { case_type: 'Mediation' });
    expect(db.sql.filter((s) => /brands/.test(s))).toEqual([]);
    expect(insert(db)).toHaveLength(1);
  });
});

describe('the resolver: the brand of a send about a case', () => {
  const CASES = { K1: { brand_id: 3 }, K2: { brand_id: null } };
  const APPTS = { 700: { appt_id: 700, brand_id: null }, 701: { appt_id: 701, brand_id: 3 } };
  const world = () => makeDb({ appts: APPTS, brands: { 3: BRAND }, extra: [
    [CASE_BRAND, ([id]) => [CASES[id] ? [{ ...CASES[id] }] : []]],
  ] });
  const TEXT = '{{firm.name}}|{{brand.slug|default:NONE}}';
  const run = async (refs, text = TEXT) => { const db = world(); const r = await resolve({ db, text, refs }); return { text: r.text, db }; };

  test('refs.cases.case_id, no appointment: the case\'s brand, by one query', async () => {
    const { text, db } = await run({ cases: { case_id: 'K1' } });
    expect(text).toBe(`${BRAND.name}|${BRAND.slug}`);
    expect(db.count(CASE_BRAND)).toBe(1);
  });

  test('a case without a brand, and a case that does not exist: the firm', async () => {
    expect((await run({ cases: { case_id: 'K2' } })).text).toBe('Firm LLP|NONE');
    expect((await run({ cases: { case_id: 'NOPE' } })).text).toBe('Firm LLP|NONE');
  });

  test('an appointment in the send decides alone: the case is not asked', async () => {
    const unbranded = await run({ cases: { case_id: 'K1' }, appts: { appt_id: 700 } });
    expect(unbranded.text).toBe('Firm LLP|NONE');
    expect(unbranded.db.count(CASE_BRAND)).toBe(0);
    const branded = await run({ cases: { case_id: 'K2' }, appts: { appt_id: 701 } });
    expect(branded.text).toBe(`${BRAND.name}|${BRAND.slug}`);
    expect(branded.db.count(CASE_BRAND)).toBe(0);
  });

  test('refs.brand_id decides before both — null is the firm, and the case is not asked', async () => {
    const r = await run({ cases: { case_id: 'K1' }, brand_id: null });
    expect(r.text).toBe('Firm LLP|NONE');
    expect(r.db.count(CASE_BRAND)).toBe(0);
  });

  test('a refs.firm snapshot: no brand, no query (campaigns)', async () => {
    const db = world();
    const r = await resolve({ db, text: '{{firm.name}}', refs: { firm: { name: 'Snapshot' }, cases: { case_id: 'K1' } } });
    expect(r.text).toBe('Snapshot');
    expect(db.count(CASE_BRAND)).toBe(0);
  });

  test('a text with no firm.* / brand.* placeholder never asks for the case\'s brand', async () => {
    const db = world();
    await resolve({ db, text: 'plain text, nothing to fill', refs: { cases: { case_id: 'K1' } } });
    expect(db.count(CASE_BRAND)).toBe(0);
  });

  test('a cases ref anchored on another column, or empty, is not read as a case id', async () => {
    for (const cases of [{ case_number: 'K1' }, { case_id: '' }, { case_id: null }, {}]) {
      const db = world();
      const { text } = await resolve({ db, text: '{{firm.name}}', refs: { cases } });
      expect([cases, text, db.count(CASE_BRAND)]).toEqual([cases, 'Firm LLP', 0]);
    }
  });
});
