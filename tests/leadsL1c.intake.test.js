/**
 * Leads L1c — services/intakeService.js, the two things the booking page asks
 * of it, with the database scripted (the engine's side is
 * tests/leadsL1c.mysql.test.js):
 *
 *   findIntakeCase(db, contactId[, { caseType }])
 *     - called as before — two arguments, or a third that is not a non-blank
 *       string caseType — it sends the SAME statement and the same one
 *       parameter as before L1c. The statement is frozen below, character for
 *       character, from the commit before this slice (6f5acc0): the
 *       intake_case internal function depends on it staying cross-type.
 *     - with a non-blank string it adds one line, and the type is a BOUND
 *       parameter, trimmed. An array, a number, an object, true — a JSON body's
 *       shapes — never reach the statement (CLAUDE.md: a request value is text
 *       before it is a SQL parameter).
 *
 *   intakeCase(db, body, { brandId })
 *     - the brand of a case it creates comes from the OPTIONS only. Its body is
 *       the request body on POST /api/intake/case (routes/api.intake.js hands
 *       req.body over with no options — pinned on source below), so a
 *       brand_id / brandId key in it must never reach createCase.
 *
 * The real intakeService; caseService.createCase is stubbed (the INSERT is
 * the twin's), the event emit and the detached folder call are not this
 * slice's.
 *
 * Run:  npx jest tests/leadsL1c.intake.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn() }));

const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const caseService = require('../services/caseService');
const intakeService = require('../services/intakeService');

// findIntakeCase's statement as committed before L1c — do not reflow.
const FROZEN_SQL = [
  "SELECT c.case_id, l.stage_key, ps.internal_label",
  "       FROM case_relate cr",
  "       JOIN cases c",
  "         ON c.case_id = cr.case_relate_case_id",
  "       JOIN case_stage_log l",
  "         ON l.case_id = c.case_id",
  "        AND l.id = (SELECT l2.id",
  "                      FROM case_stage_log l2",
  "                     WHERE l2.case_id = c.case_id",
  "                     ORDER BY l2.entered_at DESC, l2.id DESC",
  "                     LIMIT 1)",
  "       JOIN pipeline_stages ps ON ps.id = l.stage_id",
  "       JOIN pipeline_templates pt ON pt.id = l.template_id",
  "      WHERE cr.case_relate_client_id = ?",
  "        AND cr.case_relate_type = 'Primary'",
  "        AND pt.role = 'intake'",
  "        AND COALESCE(ps.is_terminal, 0) = 0",
  "        AND c.case_stage NOT IN ('Closed', 'Concluded')",
  "      ORDER BY c.case_open_date DESC",
  "      LIMIT 1",
].join('\n');
const TYPE_LINE = "\n        AND c.case_type = ?";
const AFTER = "        AND c.case_stage NOT IN ('Closed', 'Concluded')";

function captureDb(rows = []) {
  const calls = [];
  return { calls, query: async (sql, params) => { calls.push([sql, params]); return [rows]; } };
}

describe('findIntakeCase — the statement', () => {
  test('two arguments: the statement and its one parameter are what they were before L1c', async () => {
    const db = captureDb();
    expect(await intakeService.findIntakeCase(db, 77)).toBeNull();
    expect(db.calls).toEqual([[FROZEN_SQL, [77]]]);
  });

  test('a third argument that is not a non-blank string caseType changes nothing: same statement, same parameter', async () => {
    const notTypes = [undefined, null, {}, { caseType: undefined }, { caseType: null }, { caseType: '' }, { caseType: '   ' },
      { caseType: 0 }, { caseType: 5 }, { caseType: true }, { caseType: ['Bankruptcy'] }, { caseType: [0] }, { caseType: { a: 1 } },
      { case_type: 'Bankruptcy' }, 'Bankruptcy', 5];
    for (const opts of notTypes) {
      const db = captureDb();
      await intakeService.findIntakeCase(db, 77, opts);
      expect([opts, db.calls]).toEqual([opts, [[FROZEN_SQL, [77]]]]);
    }
  });

  test('a non-blank string adds ONE line after the stage test and binds the type, trimmed — it is never written into the statement', async () => {
    for (const [given, bound] of [['Mediation', 'Mediation'], ['  Civil Litigation ', 'Civil Litigation'], ["x' OR '1'='1", "x' OR '1'='1"]]) {
      const db = captureDb();
      await intakeService.findIntakeCase(db, 77, { caseType: given });
      expect(db.calls).toHaveLength(1);
      const [sql, params] = db.calls[0];
      expect(sql).toBe(FROZEN_SQL.replace(AFTER, AFTER + TYPE_LINE));
      expect(params).toEqual([77, bound]);
      expect(sql).not.toContain(bound);
    }
    expect(FROZEN_SQL.split(AFTER)).toHaveLength(2);   // the anchor is in the frozen text exactly once
  });

  test('the first row is the answer, null when there is none', async () => {
    const row = { case_id: 'LEAD0001', stage_key: 'lead', internal_label: 'Lead' };
    expect(await intakeService.findIntakeCase(captureDb([row, { case_id: 'OTHER' }]), 77, { caseType: 'Mediation' })).toEqual(row);
    expect(await intakeService.findIntakeCase(captureDb([]), 77, { caseType: 'Mediation' })).toBeNull();
  });
});

describe('intakeCase — the brand of a created case comes from the options, never the body', () => {
  let createCase;
  const db = () => ({ query: async () => [{ insertId: 9 }] });
  const created = () => createCase.mock.calls[createCase.mock.calls.length - 1][1];

  beforeAll(async () => { await primeFirm(); });
  afterAll(() => { resetFirm(); jest.restoreAllMocks(); });
  beforeEach(() => {
    jest.restoreAllMocks();
    createCase = jest.spyOn(caseService, 'createCase').mockResolvedValue({ case_id: 'NEWCASE1' });
    jest.spyOn(caseService, 'ensureCaseDropboxFolder').mockResolvedValue({ existed: true });
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  const BODY = { contact_id: 77, case_type: 'Mediation', duplicate: 'duplicate' };

  test('options { brandId } reach createCase as brand_id', async () => {
    expect(await intakeService.intakeCase(db(), BODY, { brandId: 1 })).toMatchObject({ outcome: 'created', case_id: 'NEWCASE1' });
    expect(created()).toMatchObject({ case_type: 'Mediation', brand_id: 1 });
  });

  test('no options, or brandId null / undefined: createCase is given no brand_id key at all', async () => {
    for (const opts of [undefined, {}, { brandId: null }, { brandId: undefined }, { allowBlankType: true }]) {
      await intakeService.intakeCase(db(), BODY, opts);
      expect([opts, Object.keys(created()).filter((k) => /brand/i.test(k))]).toEqual([opts, []]);
    }
  });

  test('a brand in the BODY — any spelling — is never read: the route\'s call (body, no options) creates an unbranded case', async () => {
    for (const extra of [{ brand_id: 1 }, { brandId: 1 }, { BRAND_ID: 1 }, { brand: 1 }, { opts: { brandId: 1 } }, { brand_id: 1, brandId: 1 }]) {
      await intakeService.intakeCase(db(), { ...BODY, ...extra });
      expect([extra, Object.keys(created()).filter((k) => /brand|opts/i.test(k))]).toEqual([extra, []]);
    }
    // and beside real options the body still loses
    await intakeService.intakeCase(db(), { ...BODY, brand_id: 2, brandId: 2 }, { brandId: 1 });
    expect(created().brand_id).toBe(1);
  });

  test('routes/api.intake.js hands intakeCase the request body and NO options', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'api.intake.js'), 'utf8');
    const calls = src.match(/intakeService\.intakeCase\([^)]*\)/g);
    expect(calls).toEqual(['intakeService.intakeCase(req.db, req.body)']);
  });
});
