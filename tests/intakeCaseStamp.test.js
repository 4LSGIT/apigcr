/**
 * tests/intakeCaseStamp.test.js — intake_case's `stamp` param
 * (lib/internal_functions/intake.js): fields FILLED on the resolved case
 * through update_case with every key in only_if_empty, on all three ways a
 * case is resolved (reused / found / created), and NEVER failing the step.
 */
'use strict';

jest.mock('../services/intakeService', () => ({
  findIntakeCase: jest.fn(),
  countOpenCases: jest.fn(async () => 0),
  intakeCase: jest.fn(),
}));
jest.mock('../lib/internal_functions/cases', () => ({ update_case: jest.fn() }));

const intakeService = require('../services/intakeService');
const cases = require('../lib/internal_functions/cases');
const fns = require('../lib/internal_functions/intake');

const db = {};
const STAMP = { cf_intake_channel: 'web_form', case_source: 'Google' };

beforeEach(() => {
  intakeService.findIntakeCase.mockReset(); intakeService.intakeCase.mockReset(); cases.update_case.mockReset();
  cases.update_case.mockResolvedValue({ success: true, output: { case_id: 'X', updated_fields: ['cf_intake_channel'], skipped_only_if_empty: ['case_source'] } });
});

test('no stamp: update_case is never called and the output carries no stamp keys', async () => {
  intakeService.findIntakeCase.mockResolvedValue({ case_id: 'REUSE001', stage_key: 'lead' });
  const out = (await fns.intake_case({ contact_id: 5 }, db)).output;
  expect(cases.update_case).not.toHaveBeenCalled();
  expect(Object.keys(out).sort()).toEqual(['action', 'case_id', 'case_relate_id', 'message', 'other_open_cases', 'stage_key']);
});

test('the lead lookup is asked with the contact alone — no case type: intake_case stays cross-type (leads L1c)', async () => {
  intakeService.findIntakeCase.mockResolvedValue({ case_id: 'REUSE001', stage_key: 'lead' });
  await fns.intake_case({ contact_id: 5, case_type: 'Bankruptcy', case_subtype: 'Chapter 7' }, db);
  await fns.intake_case({ contact_id: '5', case_type: 'Mediation', reuse: 'intake' }, db);
  expect(intakeService.findIntakeCase.mock.calls).toEqual([[db, 5], [db, 5]]);
});

test('reused, found and created cases are all stamped fill-only, with what was written reported', async () => {
  intakeService.findIntakeCase.mockResolvedValueOnce({ case_id: 'REUSE001', stage_key: 'lead' });
  const reused = (await fns.intake_case({ contact_id: 5, stamp: STAMP }, db)).output;
  expect(reused).toMatchObject({ action: 'reused', case_id: 'REUSE001', stamped: ['cf_intake_channel'], stamp_error: null });
  expect(cases.update_case).toHaveBeenLastCalledWith(
    { case_id: 'REUSE001', fields: STAMP, only_if_empty: ['cf_intake_channel', 'case_source'] }, db);

  for (const outcome of ['found', 'created']) {
    intakeService.findIntakeCase.mockResolvedValueOnce(null);
    intakeService.intakeCase.mockResolvedValueOnce({ outcome, case_id: 'NEW00001', case_relate_id: 9 });
    const out = (await fns.intake_case({ contact_id: 5, stamp: STAMP }, db)).output;
    expect(out).toMatchObject({ action: outcome, case_id: 'NEW00001', stamped: ['cf_intake_channel'], stamp_error: null });
    expect(cases.update_case).toHaveBeenLastCalledWith(
      { case_id: 'NEW00001', fields: STAMP, only_if_empty: ['cf_intake_channel', 'case_source'] }, db);
  }
  expect(cases.update_case).toHaveBeenCalledTimes(3);
});

test('a refused stamp never fails the step: the case comes back with stamp_error', async () => {
  intakeService.findIntakeCase.mockResolvedValue(null);
  intakeService.intakeCase.mockResolvedValue({ outcome: 'created', case_id: 'NEW00001', case_relate_id: 9 });
  cases.update_case.mockRejectedValue(new Error('Unknown custom field: cf_intake_channel'));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const res = await fns.intake_case({ contact_id: 5, stamp: STAMP }, db);
  warn.mockRestore();
  expect(res.success).toBe(true);
  expect(res.output).toMatchObject({ action: 'created', case_id: 'NEW00001', stamped: [], stamp_error: 'Unknown custom field: cf_intake_channel' });
});

test('an invalid outcome is not stamped; a malformed stamp fails before any case is resolved', async () => {
  intakeService.findIntakeCase.mockResolvedValue(null);
  intakeService.intakeCase.mockResolvedValue({ outcome: 'invalid', message: 'bad type' });
  const out = (await fns.intake_case({ contact_id: 5, stamp: STAMP }, db)).output;
  expect(out.action).toBe('invalid');
  expect(cases.update_case).not.toHaveBeenCalled();

  for (const bad of ['cf_x', [], {}, 5]) {
    await expect(fns.intake_case({ contact_id: 5, stamp: bad }, db)).rejects.toThrow(/stamp must be a non-empty object/);
  }
  expect(intakeService.findIntakeCase).toHaveBeenCalledTimes(1);   // only the valid call above reached the service
});
