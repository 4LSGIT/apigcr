// tests/courtDocsDigestFn.test.js
//
// The internal function court_docs_digest (lib/internal_functions/court.js):
// what it hands services/courtDocDigestService.send, and its envelope. The
// service is replaced here (it is not the module under test — its own suite is
// tests/courtDocDigestService.test.js); nothing reaches a database or a mailer.
//
//   npx jest tests/courtDocsDigestFn.test.js

'use strict';

const fs = require('fs');
const path = require('path');

const mockSend = jest.fn();
jest.mock('../services/courtDocDigestService', () => ({ send: (...a) => mockSend(...a) }));

const court = require('../lib/internal_functions/court');

const DB = { tag: 'db' };

beforeEach(() => {
  mockSend.mockReset();
  mockSend.mockResolvedValue({ ok: true, sent: true, to: 7, counts: { review: 1, filed: 2 }, mode: 'report' });
});

describe('court_docs_digest', () => {
  test('with no params it asks for a limit of 100, and returns what the service returned', async () => {
    const out = await court.court_docs_digest({}, DB);
    expect(mockSend.mock.calls).toEqual([[DB, { limit: 100 }]]);
    expect(out).toEqual({ success: true, output: { ok: true, sent: true, to: 7, counts: { review: 1, filed: 2 }, mode: 'report' } });
    await court.court_docs_digest(undefined, DB);
    expect(mockSend.mock.calls[1]).toEqual([DB, { limit: 100 }]);
    await court.court_docs_digest({ limit: 12 }, DB);
    expect(mockSend.mock.calls[2]).toEqual([DB, { limit: 12 }]);
  });

  test('nothing to report is a success; no reviewer or no folder is not', async () => {
    mockSend.mockResolvedValue({ ok: true, sent: false, reason: 'nothing_to_report' });
    expect((await court.court_docs_digest({}, DB)).success).toBe(true);
    for (const reason of ['no_reviewer', 'no_inbox_path']) {
      mockSend.mockResolvedValue({ ok: false, reason });
      expect(await court.court_docs_digest({}, DB)).toEqual({ success: false, output: { ok: false, reason } });
    }
  });

  test('a mail failure is the run\'s failure', async () => {
    mockSend.mockRejectedValue(new Error('smtp refused'));
    await expect(court.court_docs_digest({}, DB)).rejects.toThrow('smtp refused');
  });

  test('it carries system metadata with its one param, and is denied to CTA plans on both lists', () => {
    const meta = court.court_docs_digest.__meta;
    expect(meta.category).toBe('system');
    expect(meta.params.map((p) => [p.name, p.default])).toEqual([['limit', 100]]);
    const cta = require('../services/ctaService');
    expect(cta.CTA_FN_DENYLIST).toContain('court_docs_digest');
    expect(cta.isCtaEligible('court_docs_digest')).toBe(false);
    const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'ctaManager.html'), 'utf8');
    expect(page).toMatch(/const CTA_FN_DENYLIST = \[[^\]]*'court_docs_digest'[^\]]*\];/);
  });
});
