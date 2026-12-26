/**
 * A file link that died while a workflow waited is replaced as the email goes
 * (lib/freshFileLinks.js, called by send_email). The SQL
 * itself runs on MySQL in tests/sendGate.mysql.test.js.
 */
'use strict';
jest.mock('../services/dropboxService', () => ({ getTemporaryLink: jest.fn() }));
const dropbox = require('../services/dropboxService');
const { refresh } = require('../lib/freshFileLinks');

const OLD = 'https://x.dl.dropboxusercontent.com/cd/0/get/OLD/file', NEW = 'https://x.dl.dropboxusercontent.com/cd/0/get/NEW/file';
const ROUTE = { url: 'https://app.4lsg.com/api/forms/submissions/1008/pdf/file', method: 'POST' };
const FILE = { path: '/Cases/a.pdf', file_name: 'a.pdf', temp_link: OLD, document_id: 5, credential_id: '8' };
const row = (o = {}) => ({ type: 'webhook', resolved_config: ROUTE, output_data: FILE, age: 90000, ...o });
const dbOf = (rows, doc = { source: 'dropbox', external_id: 'id:abc' }) => ({ asked: [], async query(sql, p) { this.asked.push(sql); return /FROM documents/.test(sql) ? [doc && p[0] === 5 ? [doc] : []] : [rows]; } });
beforeEach(() => { dropbox.getTemporaryLink.mockReset().mockResolvedValue({ link: NEW }); });

test('the same file, found by its id, in the shape it came in', async () => {
  for (const [given, want] of [
    [[{ url: OLD, name: 'a.pdf' }, { url: 'https://other.example/b.pdf' }], [{ url: NEW, name: 'a.pdf' }, { url: 'https://other.example/b.pdf' }]],
    [{ url: OLD, name: 'a.pdf' }, { url: NEW, name: 'a.pdf' }], [OLD, NEW]]) {
    expect(await refresh(dbOf([row()]), 1, given)).toEqual(want);
  }
  expect(dropbox.getTemporaryLink.mock.calls[0][1]).toEqual({ path: 'id:abc', credentialId: '8' });
});
test('the filing functions count too, their output one level down and JSON as text', async () => {
  for (const f of ['document_generate_from_template', 'render_submission_pdf']) {
    const r = row({ type: 'internal_function', resolved_config: JSON.stringify({ function_name: f }), output_data: JSON.stringify({ success: true, output: FILE }) });
    expect(await refresh(dbOf([r]), 1, OLD)).toBe(NEW);
  }
});
test('no document row: by its path', async () => {
  for (const [file, doc] of [[{ ...FILE, document_id: null }], [FILE, null]]) {
    expect(await refresh(dbOf([row({ output_data: file })], doc), 1, OLD)).toBe(NEW);
    expect(dropbox.getTemporaryLink.mock.calls.pop()[1]).toMatchObject({ path: '/Cases/a.pdf' });
  }
});
test.each([
  ['custom code', { type: 'custom_code', resolved_config: { ...ROUTE, code: 'x', function_name: 'render_submission_pdf' } }],
  ['another function', { type: 'internal_function', resolved_config: { function_name: 'set_var' } }],
  ['another host', { resolved_config: { url: 'https://evil.example/api/forms/submissions/1/pdf/file' } }],
  ['another route of ours', { resolved_config: { url: 'https://app.4lsg.com/api/forms/latest' } }],
  ['a config that is not known', { resolved_config: null }],
])('a file named by %s is not fetched', async (_n, o) => {
  expect(await refresh(dbOf([row(o)]), 1, OLD)).toBe(OLD);
  expect(dropbox.getTemporaryLink).not.toHaveBeenCalled();
});
test('nothing to look up: no question to the database', async () => {
  const db = dbOf([row()]);
  for (const a of ['', [{ url: '', name: '' }], [null]]) expect(await refresh(db, 1, a)).toEqual(a);
  expect(await refresh(db, undefined, OLD)).toBe(OLD);
  expect(db.asked).toEqual([]);
});
test('no new link: an email whose link is dead fails and says which file; one that still works goes', async () => {
  dropbox.getTemporaryLink.mockRejectedValue(new Error('path/not_found'));
  await expect(refresh(dbOf([row()]), 1, OLD)).rejects.toThrow(/"a\.pdf".*path\/not_found/);
  expect(await refresh(dbOf([row({ age: 3.5 * 3600 })]), 1, OLD)).toBe(OLD);
  dropbox.getTemporaryLink.mockRejectedValue(new Error('dropbox: request timed out after 30000ms'));
  const err = await refresh(dbOf([row()]), 1, OLD).catch((e) => e);
  expect(err.message).toMatch(/timed out/);
  expect(require('../services/sendGate').mayHaveGone(err)).toBe(false);   // nothing was sent: a held call tries again
});

test('send_email asks last: somebody who opted out is passed over, whatever became of the file', async () => {
  jest.resetModules();
  const refused = Object.assign(new Error('opted out'), { refused: true });
  jest.doMock('../services/sendGate', () => ({ holdCall: async () => null }));
  jest.doMock('../services/optoutService', () => ({ ...jest.requireActual('../services/optoutService'), assertNotOptedOut: async () => { throw refused; } }));
  const comm = require('../lib/internal_functions/communication');
  require('../services/dropboxService').getTemporaryLink.mockRejectedValue(new Error('path/not_found'));
  await expect(comm.send_email({ from: 'a@firm.example', to: 'b@home.example', subject: 's', text: 't', attachment_urls: OLD, _execution_id: 1 }, dbOf([row()]))).rejects.toBe(refused);
});
