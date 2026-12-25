// tests/courtDocsSweepFn.test.js
//
// The internal function court_docs_sweep (lib/internal_functions/court.js): what
// it hands services/courtDocFilingService.sweep, and its envelope. The service
// is replaced here (it is not the module under test — its own suite is
// tests/courtDocFilingService.test.js); nothing reaches a database or storage.
//
//   npx jest tests/courtDocsSweepFn.test.js

'use strict';

const mockSweep = jest.fn();
jest.mock('../services/courtDocFilingService', () => ({ sweep: (...a) => mockSweep(...a) }));

const court = require('../lib/internal_functions/court');

const DB = { tag: 'db' };

beforeEach(() => {
  mockSweep.mockReset();
  mockSweep.mockResolvedValue({ ok: true, dryRun: true, results: [] });
});

describe('court_docs_sweep', () => {
  test('with no params it is a dry run of 25', async () => {
    const out = await court.court_docs_sweep({}, DB);
    expect(mockSweep.mock.calls).toEqual([[DB, { dryRun: true, limit: 25 }]]);
    expect(out).toEqual({ success: true, output: { ok: true, dryRun: true, results: [] } });
    await court.court_docs_sweep(undefined, DB);
    expect(mockSweep.mock.calls[1]).toEqual([DB, { dryRun: true, limit: 25 }]);
  });

  test('only an explicit false asks for a live run', async () => {
    for (const [given, dryRun] of [
      [false, false], ['false', false], [0, false], ['0', false],
      [true, true], ['true', true], [null, true], ['', true], ['no', true], [1, true], ['FALSE', true],
    ]) {
      mockSweep.mockClear();
      await court.court_docs_sweep({ dry_run: given, limit: 5 }, DB);
      expect([given, mockSweep.mock.calls[0][1]]).toEqual([given, { dryRun, limit: 5 }]);
    }
  });

  test('skip is handed on only when it is a list', async () => {
    await court.court_docs_sweep({ skip: ['id:A', 'id:B'] }, DB);
    expect(mockSweep.mock.calls[0]).toEqual([DB, { dryRun: true, limit: 25, skip: ['id:A', 'id:B'] }]);
    for (const junk of ['id:A', null, 7, { 0: 'id:A' }]) {
      mockSweep.mockClear();
      await court.court_docs_sweep({ skip: junk }, DB);
      expect(mockSweep.mock.calls[0]).toEqual([DB, { dryRun: true, limit: 25 }]);
    }
  });

  test('success mirrors the sweep: a missing folder setting is not a success', async () => {
    mockSweep.mockResolvedValue({ ok: false, reason: 'no_inbox_path' });
    expect(await court.court_docs_sweep({}, DB)).toEqual({ success: false, output: { ok: false, reason: 'no_inbox_path' } });
  });

  test('it carries system metadata with both params, and is denied to CTA plans', () => {
    const meta = court.court_docs_sweep.__meta;
    expect(meta.category).toBe('system');
    expect(meta.params.map((p) => [p.name, p.default])).toEqual([['dry_run', true], ['limit', 25], ['skip', undefined]]);
    expect(require('../services/ctaService').CTA_FN_DENYLIST).toContain('court_docs_sweep');
  });
});
