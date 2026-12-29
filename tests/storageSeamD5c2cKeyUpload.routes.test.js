// tests/storageSeamD5c2cKeyUpload.routes.test.js
//
/**
 * storage-seam D5c-2c — the staff upload on storage that hands out a KEY.
 *
 *   POST /api/documents/upload-link    issue a destination + a signed ticket
 *   POST /api/documents/upload-commit  register what landed
 *
 * A stand-in provider that answers a key from directUpload (and whose stat
 * knows neither a path nor a name, as the Google bucket provider's does) is
 * registered through the seam's own registry (documentSourceService.register
 * + _setConfigured). The REAL router, the real ticket (lib/uploadTicket.js),
 * the real ladder (uploadTargetService), the real entityFolderService,
 * caseService and documentIngestService run over a scripted, stateful
 * database. documentService is a recorder here: what the commit hands it is
 * the subject; the row it then writes is proven on a real engine in
 * tests/storageSeamD5c2cKeyUpload.mysql.test.js.
 *
 * Every block is paired with the same requests on the Dropbox provider (the
 * real built-in one over a jest-mocked dropboxService), where nothing a client
 * can see may change: the same provider calls with the same arguments, the
 * same response keys, the same refusals.
 *
 * A ticket of another tenant: tests/tokenTenant.sites.test.js and
 * tests/tokenTenant.chain.test.js issue theirs through upload-link, so they
 * carry the new claim and are refused as before.
 *
 *   npx jest tests/storageSeamD5c2cKeyUpload.routes.test.js
 */

'use strict';

process.env.JWT_SECRET = 'test-secret-for-upload-tickets';

jest.mock('../services/dropboxService', () => ({
  _resolveCredential: jest.fn(async () => 8),
  resolveLocation: jest.fn(async () => '/Clients/Smith, John'),
  getTemporaryUploadLink: jest.fn(),
  getMetadata: jest.fn(),
  createFolderWithOptions: jest.fn(async (db, { path, subfolders }) => ({ path, existed: false, subfolders: subfolders || [], shared_link: 'https://www.dropbox.com/scl/fo/made?dl=0', id: 'id:made' })),
  getOrCreateSharedLink: jest.fn(async () => 'https://www.dropbox.com/scl/fo/adopted?dl=0'),
  isPathNotFoundError: (e) => !!(e && e.notFound),
  normalizePath: (p) => p,
  joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/'),
}));
jest.mock('../services/documentService', () => {
  const real = jest.requireActual('../services/documentService');
  return {
    RELATION_PATH: real.RELATION_PATH,
    getByExternal: jest.fn(),
    freeLogicalPath: jest.fn(),
    upsertFromEntry: jest.fn(),
    link: jest.fn(),
  };
});
jest.mock('../services/documentSyncService', () => ({}));
jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/taskService', () => ({ createTask: jest.fn(async () => ({ task_id: 77 })) }));
jest.mock('../services/esignAlertService', () => ({ resolveAlertAssignee: jest.fn(async () => 22) }));
jest.mock('../services/settingsService', () => ({ ...jest.requireActual('../services/settingsService'), getSetting: jest.fn(async () => null) }));
jest.mock('../services/timezoneService', () => ({ ...jest.requireActual('../services/timezoneService'), nowLocal: () => ({ toFormat: () => '2026-12-29' }) }));
jest.mock('../lib/auth.jwtOrApiKey', () => jest.fn((req, res, next) => { req.auth = { userId: 9 }; next(); }));

const express = require('express');
const sources = require('../services/documentSourceService');
const dropbox = require('../services/dropboxService');
const documents = require('../services/documentService');
const taskService = require('../services/taskService');
const uploadTarget = require('../services/uploadTargetService');
const tickets = require('../lib/uploadTicket');
const router = require('../routes/api.documents');

// ─────────────────────────────────────────────────────────────────────────────
// The stand-in provider: a key per upload, a stat that knows no path
// ─────────────────────────────────────────────────────────────────────────────

const KEYED = 'keyed_test';
const calls = [];               // [method, ...args after db]
const objects = new Map();      // key → what the bucket holds
let minted = 0;
let failUpload = null;          // (dest) => Error | null
let statError = null;           // an Error stat throws instead of answering
const join = (base, ...segs) => [String(base == null ? '' : base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/');
const refuse = (name) => async (db, ...a) => {
  calls.push([name, ...a]);
  throw Object.assign(new Error('this storage has no human links'), { code: 'STORAGE_NO_HUMAN_LINK' });
};
const SIGNED_HEADERS = Object.freeze({
  'Content-Type': 'application/pdf', 'x-goog-meta-yc-name': 'statement.pdf',
  'x-goog-if-generation-match': '0', 'x-goog-content-length-range': '0,1048576',
});
const keyedProvider = {
  capabilities: Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false }),
  context: async () => ({}),
  joinPath: join,
  normalizePath: (p) => p,
  isNotFound: (e) => !!(e && e.code === 'KEYED_NO_OBJECT'),
  ensureSharedLink: refuse('ensureSharedLink'),
  resolveHumanLink: refuse('resolveHumanLink'),
  async ensureFolder(db, dest, opts) {
    calls.push(['ensureFolder', dest, opts]);
    return { externalId: null, path: dest.path, existed: true, subfolders: ((opts && opts.subfolders) || []).map((s) => join(dest.path, s)), humanLink: null };
  },
  async directUpload(db, dest, ...rest) {
    calls.push(['directUpload', dest, ...rest]);
    const err = failUpload && failUpload(dest);
    if (err) throw err;
    const key = `doc/k${++minted}`;
    return {
      url: `https://bucket.example/${key}?X-Goog-Signature=abc`, method: 'PUT', headers: { ...SIGNED_HEADERS },
      path: join(dest.path, dest.subfolder, dest.filename), externalId: key, expiresInSec: 900, maxBytes: 1048576,
    };
  },
  async stat(db, key, ...rest) {
    calls.push(['stat', key, ...rest]);
    if (statError) throw statError;
    const o = objects.get(key);
    if (!o) throw Object.assign(new Error(`No such object: ${key}`), { code: 'KEYED_NO_OBJECT', status: 404 });
    // No path and no name: the provider knows the object by its key alone.
    return { '.tag': 'file', id: key, name: null, path_display: null, path_lower: null, size: 4321, server_modified: '2026-12-29T10:00:00.000Z', client_modified: '2026-12-29T10:00:00.000Z', content_hash: 'md5:q1w2e3', content_type: 'application/pdf', mime: 'application/pdf', rev: '1767000000000000', ...o };
  },
};
sources.register(KEYED, keyedProvider);
const names = () => calls.map((c) => c[0]);

// ─────────────────────────────────────────────────────────────────────────────
// A scripted, stateful database: entity_folders rows live in a Map
// ─────────────────────────────────────────────────────────────────────────────

const TREE = { case: { potential: { default: '/Cases/{{lfm_name}} - {{case_id}}', subfolders: ['Docket'] } } };
const UNSORTED = require('../lib/storageDefaults').STORAGE_DEFAULTS.dropbox_unsorted_uploads_path;
const CASE_PATH = '/Cases/Doe, Jane - hjSFMabb';
const pathRow = (display) => ({ external_id: null, path_lower: display.toLowerCase(), path_display: display, human_link: null, resolve_error: null });
const linkRow = (link) => ({ external_id: null, path_lower: null, path_display: null, human_link: link, resolve_error: null });

function world({ cases = ['hjSFMabb'], bindings = {} } = {}) {
  const rows = new Map(Object.entries(bindings));   // "kind:id:source" → row
  const key = (p) => `${p[0]}:${p[1]}:${p[2]}`;
  return {
    rows,
    query: jest.fn(async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/FROM app_settings WHERE `key` = 'storage_folders'/.test(s)) return [[{ value: JSON.stringify(TREE) }], []];
      if (/^SELECT (\*|external_id, path_lower, path_display, human_link|path_lower, resolve_error) FROM entity_folders WHERE entity_kind = \? AND entity_id = \? AND source = \? LIMIT 1$/.test(s)) {
        const r = rows.get(key(params));
        return [r ? [r] : [], []];
      }
      if (/^INSERT INTO entity_folders \(entity_kind, entity_id, source, external_id, path_lower, path_display, human_link, resolve_error, resolved_at\)/.test(s)) {
        rows.set(key(params), { external_id: params[3] ?? null, path_lower: params[4] ?? null, path_display: params[5] ?? null, human_link: params[6] ?? null, resolve_error: null });
        return [{ affectedRows: 1 }];
      }
      if (/^SELECT case_id, case_type, case_subtype, case_number, case_number_full FROM cases WHERE case_id = \?$/.test(s)) {
        return [cases.includes(String(params[0])) ? [{ case_id: String(params[0]), case_type: 'Bankruptcy', case_subtype: 'Chapter 7', case_number: '', case_number_full: '' }] : [], []];
      }
      if (/^SELECT case_id FROM cases WHERE case_id = \?( LIMIT 1)?$/.test(s)) return [cases.includes(String(params[0])) ? [{ case_id: String(params[0]) }] : [], []];
      if (/^SELECT c\.contact_lfm_name FROM case_relate cr JOIN contacts c/.test(s)) return [[{ contact_lfm_name: 'Doe, Jane' }], []];
      if (/FROM case_relate cr JOIN contacts c/.test(s)) return [[{ contact_id: 502, contact_name: 'Jane Doe', contact_lfm_name: 'Doe, Jane' }], []];
      return [[], []];
    }),
  };
}

let DB = world();
const app = express();
app.use(express.json());
app.use((req, res, next) => { req.db = DB; next(); });
app.use(router);

let server; let base;
beforeAll(async () => {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });

let logSpy; let warnSpy; let errSpy;
beforeEach(() => {
  calls.length = 0;
  objects.clear();
  minted = 0;
  failUpload = null;
  statError = null;
  jest.clearAllMocks();
  DB = world();
  expect(sources._setConfigured(KEYED)).toBe(true);
  dropbox.getTemporaryUploadLink.mockImplementation(async (db, o) => ({
    link: 'https://content.dropboxapi.com/apitul/1/xyz',
    path: join(o.path != null ? o.path : '/resolved/case folder', o.subfolder, o.filename),
  }));
  dropbox.getMetadata.mockImplementation(async (db, { path }) => ({
    '.tag': 'file', id: 'id:LANDED', name: 'statement.pdf', path_display: '/Resolved/Case Folder/statement.pdf', path_lower: '/resolved/case folder/statement.pdf', size: 10, rev: '1', asked: path,
  }));
  documents.getByExternal.mockResolvedValue(null);
  documents.freeLogicalPath.mockImplementation(async (db, source, path, name) => ({ path, name }));
  documents.upsertFromEntry.mockImplementation(async (db, source, entry) => ({
    row: { id: 77, source, external_id: entry.id, name: entry.name, path: entry.path_display, path_lower: entry.path_lower }, created: true, changes: {},
  }));
  documents.link.mockResolvedValue({ linked: true, created: true, row: {} });
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { sources._setConfigured('dropbox'); logSpy.mockRestore(); warnSpy.mockRestore(); errSpy.mockRestore(); });
const onDropbox = () => { expect(sources._setConfigured('dropbox')).toBe(true); };

const post = async (path, body) => {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const claimOf = (ticket) => { const c = tickets.verify(ticket); delete c.exp; return c; };
/** The ticket with one claim changed and the signature kept. */
function tampered(ticket, change) {
  const [p, sig] = ticket.split('.');
  const body = JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  const evil = Buffer.from(JSON.stringify({ ...body, ...change })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${evil}.${sig}`;
}
const INVALID = { status: 'error', message: 'the upload ticket is invalid or has expired — start the upload again' };

// ─────────────────────────────────────────────────────────────────────────────
// upload-link
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/documents/upload-link — storage that hands out a key', () => {
  test('a case bound by its PATH: one directUpload into the stored path, and the response says how to send', async () => {
    DB = world({ bindings: { [`case:hjSFMabb:${KEYED}`]: pathRow(CASE_PATH) } });
    const r = await post('/api/documents/upload-link', { case_id: 'hjSFMabb', filename: 'statement.pdf' });
    expect(r.status).toBe(200);
    expect(calls).toEqual([['directUpload', { path: CASE_PATH, filename: 'statement.pdf' }]]);
    expect(r.body).toEqual({
      status: 'success', link: 'https://bucket.example/doc/k1?X-Goog-Signature=abc', path: `${CASE_PATH}/statement.pdf`, placement: 'case',
      ticket: expect.any(String), method: 'PUT', headers: SIGNED_HEADERS, key: 'doc/k1', max_bytes: 1048576,
    });
    expect(claimOf(r.body.ticket)).toEqual({
      path: `${CASE_PATH}/statement.pdf`, link_type: 'case', link_id: 'hjSFMabb', source: KEYED, key: 'doc/k1', name: 'statement.pdf',
    });
    expect(taskService.createTask).not.toHaveBeenCalled();
  });

  test('the ticket signs the SANITISED name', async () => {
    const r = await post('/api/documents/upload-link', { filename: '../a/b\\c.pdf' });
    expect(claimOf(r.body.ticket).name).toBe('_a_b_c.pdf');
    expect(calls[0][1].filename).toBe('_a_b_c.pdf');
  });

  test('an UNBOUND case: the ladder makes the folder (no task, no link asked) and issues into Client Uploads under it', async () => {
    const r = await post('/api/documents/upload-link', { case_id: 'hjSFMabb', filename: 'statement.pdf' });
    expect(r.status).toBe(200);
    expect(names()).toEqual(['ensureFolder', 'directUpload']);
    expect(calls[1]).toEqual(['directUpload', { path: CASE_PATH, filename: 'statement.pdf', subfolder: 'Client Uploads' }]);
    expect(r.body).toEqual({
      status: 'success', link: 'https://bucket.example/doc/k1?X-Goog-Signature=abc', path: `${CASE_PATH}/Client Uploads/statement.pdf`, placement: 'created',
      ticket: expect.any(String), method: 'PUT', headers: SIGNED_HEADERS, key: 'doc/k1', max_bytes: 1048576,
    });
    expect(claimOf(r.body.ticket)).toMatchObject({ source: KEYED, key: 'doc/k1', name: 'statement.pdf', link_type: 'case', link_id: 'hjSFMabb' });
    await new Promise((res) => setImmediate(res));
    expect(taskService.createTask).not.toHaveBeenCalled();
    // the binding the creator stored is a path, and the next file takes the case rung
    expect(DB.rows.get(`case:hjSFMabb:${KEYED}`)).toMatchObject({ path_display: CASE_PATH, human_link: null });
    calls.length = 0;
    const again = await post('/api/documents/upload-link', { case_id: 'hjSFMabb', filename: 'second.pdf' });
    expect(calls).toEqual([['directUpload', { path: CASE_PATH, filename: 'second.pdf' }]]);
    expect(again.body.placement).toBe('case');
  });

  test('a bound case whose folder cannot be issued into: the ladder, then the per-case unsorted folder — with the key of the answer that was used', async () => {
    DB = world({ bindings: { [`case:hjSFMabb:${KEYED}`]: pathRow(CASE_PATH) } });
    failUpload = (dest) => (String(dest.path).startsWith('/Cases/') ? new Error('bucket said no') : null);
    const r = await post('/api/documents/upload-link', { case_id: 'hjSFMabb', filename: 'statement.pdf' });
    expect(r.status).toBe(200);
    expect(calls).toEqual([
      ['directUpload', { path: CASE_PATH, filename: 'statement.pdf' }],
      ['directUpload', { path: CASE_PATH, filename: 'statement.pdf', subfolder: 'Client Uploads' }],
      ['directUpload', { path: `${UNSORTED}/hjSFMabb - Doe, Jane`, filename: 'statement.pdf' }],
    ]);
    expect(r.body).toMatchObject({ placement: 'unsorted_case', key: 'doc/k1', method: 'PUT', max_bytes: 1048576, path: `${UNSORTED}/hjSFMabb - Doe, Jane/statement.pdf` });
    expect(r.body.note).toMatch(/unsorted uploads folder/);
    // the ticket signs the FILE's path, not the ladder's folder
    expect(claimOf(r.body.ticket)).toMatchObject({ key: 'doc/k1', name: 'statement.pdf', source: KEYED, path: `${UNSORTED}/hjSFMabb - Doe, Jane/statement.pdf` });
    failUpload = null;
    objects.set(r.body.key, {});
    const c = await post('/api/documents/upload-commit', { ticket: r.body.ticket });
    expect(c.status).toBe(201);
    expect(documents.freeLogicalPath.mock.calls.map((x) => x.slice(1, 4))).toEqual([[KEYED, `${UNSORTED}/hjSFMabb - Doe, Jane/statement.pdf`, 'statement.pdf']]);
    expect(documents.upsertFromEntry.mock.calls[0][2]).toMatchObject({ name: 'statement.pdf', path_display: `${UNSORTED}/hjSFMabb - Doe, Jane/statement.pdf` });
  });

  test('a CONTACT and a GLOBAL upload carry the key too', async () => {
    const c = await post('/api/documents/upload-link', { contact_id: 1001, filename: 'id.png' });
    expect(calls).toEqual([['directUpload', { path: UNSORTED, filename: 'id.png' }]]);
    expect(c.body).toMatchObject({ placement: 'unsorted_contact', key: 'doc/k1', method: 'PUT', headers: SIGNED_HEADERS, max_bytes: 1048576 });
    expect(claimOf(c.body.ticket)).toEqual({ path: `${UNSORTED}/id.png`, link_type: 'contact', link_id: '1001', source: KEYED, key: 'doc/k1', name: 'id.png' });
    const g = await post('/api/documents/upload-link', { filename: 'loose.pdf' });
    expect(claimOf(g.body.ticket)).toEqual({ path: `${UNSORTED}/loose.pdf`, source: KEYED, key: 'doc/k2', name: 'loose.pdf' });
  });
});

describe('POST /api/documents/upload-link — Dropbox, unchanged', () => {
  beforeEach(onDropbox);

  test('a linked case: the one call it always made, and a response with no new key', async () => {
    DB = world({ bindings: { 'case:hjSFMabb:dropbox': linkRow('https://www.dropbox.com/s/case1') } });
    const r = await post('/api/documents/upload-link', { case_id: 'hjSFMabb', filename: 'statement.pdf' });
    expect(dropbox.getTemporaryUploadLink.mock.calls.map((c) => c[1])).toEqual([{ sharedLink: 'https://www.dropbox.com/s/case1', subfolder: undefined, filename: 'statement.pdf' }]);
    expect(dropbox.resolveLocation).not.toHaveBeenCalled();
    expect(r.body).toEqual({
      status: 'success', link: 'https://content.dropboxapi.com/apitul/1/xyz', path: '/resolved/case folder/statement.pdf', placement: 'case', ticket: expect.any(String),
    });
    // signed for the commit; the client cannot see it
    expect(claimOf(r.body.ticket)).toEqual({ path: '/resolved/case folder/statement.pdf', link_type: 'case', link_id: 'hjSFMabb', source: 'dropbox' });
    expect(calls).toEqual([]);
  });

  test('a Dropbox row holding a path and NO link is not a folder: the ladder creates one and raises its task, as before', async () => {
    DB = world({ bindings: { 'case:hjSFMabb:dropbox': pathRow(CASE_PATH) } });
    dropbox.getMetadata.mockImplementation(async () => { throw Object.assign(new Error('path/not_found/'), { notFound: true }); });
    const r = await post('/api/documents/upload-link', { case_id: 'hjSFMabb', filename: 'statement.pdf' });
    expect(dropbox.createFolderWithOptions).toHaveBeenCalledTimes(1);
    expect(dropbox.getTemporaryUploadLink.mock.calls.map((c) => c[1])).toEqual([
      { sharedLink: 'https://www.dropbox.com/scl/fo/made?dl=0', subfolder: 'Client Uploads', filename: 'statement.pdf' },
    ]);
    expect(Object.keys(r.body).sort()).toEqual(['link', 'path', 'placement', 'status', 'ticket']);
    expect(r.body.placement).toBe('created');
    await new Promise((res) => setImmediate(res));
    expect(taskService.createTask).toHaveBeenCalledTimes(1);
    expect(taskService.createTask.mock.calls[0][1].desc).toContain('https://www.dropbox.com/scl/fo/made?dl=0');
  });

  test('a case that falls to the unsorted folder: the ticket signs the FILE (the ladder answers its folder), so the commit of what landed there is accepted', async () => {
    const caseService = require('../services/caseService');
    DB = world({});
    const spy = jest.spyOn(caseService, 'ensureCaseDropboxFolder').mockRejectedValue(new Error('creator down'));
    try {
      const r = await post('/api/documents/upload-link', { case_id: 'hjSFMabb', filename: 'a.pdf' });
      expect(r.status).toBe(200);
      const file = `${UNSORTED}/hjSFMabb - Doe, Jane/a.pdf`;
      expect(r.body).toMatchObject({ placement: 'unsorted_case', path: file });
      expect(Object.keys(r.body).sort()).toEqual(['link', 'note', 'path', 'placement', 'status', 'ticket']);
      expect(claimOf(r.body.ticket).path).toBe(file);
      // autorename: what landed is a sibling of the issued path
      dropbox.getMetadata.mockImplementation(async (db, { path }) => ({
        '.tag': 'file', id: 'id:U1', name: 'a (1).pdf', path_display: `${UNSORTED}/hjSFMabb - Doe, Jane/a (1).pdf`, path_lower: `${UNSORTED}/hjSFMabb - Doe, Jane/a (1).pdf`.toLowerCase(), size: 10, rev: '1', asked: path,
      }));
      const c = await post('/api/documents/upload-commit', { ticket: r.body.ticket, external_id: 'id:U1' });
      expect(c.status).toBe(201);
      expect(documents.upsertFromEntry.mock.calls[0][2]).toMatchObject({ id: 'id:U1', name: 'a (1).pdf' });
    } finally { spy.mockRestore(); }
  });

  test('contact and global: the bare bin, the same keys', async () => {
    const c = await post('/api/documents/upload-link', { contact_id: 1001, filename: 'id.png' });
    expect(dropbox.getTemporaryUploadLink.mock.calls.map((x) => x[1])).toEqual([{ path: UNSORTED, filename: 'id.png' }]);
    expect(Object.keys(c.body).sort()).toEqual(['link', 'note', 'path', 'placement', 'status', 'ticket']);
    const g = await post('/api/documents/upload-link', { filename: 'loose.pdf' });
    expect(claimOf(g.body.ticket)).toEqual({ path: `${UNSORTED}/loose.pdf`, source: 'dropbox' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The ladder's own return
// ─────────────────────────────────────────────────────────────────────────────

describe('uploadTargetService.issueClientUploadLink hands back the provider\'s whole answer', () => {
  test('on keys: the case rung and the unsorted rung both carry `upload`; link and path are its url and path', async () => {
    DB = world({ bindings: { [`case:hjSFMabb:${KEYED}`]: pathRow(CASE_PATH) } });
    const a = await uploadTarget.issueClientUploadLink(DB, { caseId: 'hjSFMabb', filename: 'a.pdf' });
    expect(a).toEqual({
      case_id: 'hjSFMabb', link: 'https://bucket.example/doc/k1?X-Goog-Signature=abc', placement: 'case', path: `${CASE_PATH}/Client Uploads/a.pdf`,
      upload: { url: 'https://bucket.example/doc/k1?X-Goog-Signature=abc', method: 'PUT', headers: SIGNED_HEADERS, path: `${CASE_PATH}/Client Uploads/a.pdf`, externalId: 'doc/k1', expiresInSec: 900, maxBytes: 1048576 },
    });
    failUpload = (dest) => (String(dest.path).startsWith('/Cases/') ? new Error('no') : null);
    const u = await uploadTarget.issueClientUploadLink(DB, { caseId: 'hjSFMabb', filename: 'a.pdf' });
    expect(u).toMatchObject({ placement: 'unsorted', path: `${UNSORTED}/hjSFMabb - Doe, Jane`, link: 'https://bucket.example/doc/k2?X-Goog-Signature=abc' });
    expect(u.upload).toMatchObject({ externalId: 'doc/k2', method: 'PUT', path: `${UNSORTED}/hjSFMabb - Doe, Jane/a.pdf` });
  });

  test('on Dropbox a creator answer with a path and NO link is not a folder to issue into: the task, then the unsorted folder, as before', async () => {
    onDropbox();
    const caseService = require('../services/caseService');
    const spy = jest.spyOn(caseService, 'ensureCaseDropboxFolder').mockResolvedValue({ existed: false, path: '/Made/Without Link', shared_link: '' });
    try {
      const a = await uploadTarget.issueClientUploadLink(DB, { caseId: 'hjSFMabb', filename: 'a.pdf' });
      expect(a).toMatchObject({ placement: 'unsorted', path: `${UNSORTED}/hjSFMabb - Doe, Jane` });
      expect(dropbox.getTemporaryUploadLink.mock.calls.map((c) => c[1])).toEqual([{ path: `${UNSORTED}/hjSFMabb - Doe, Jane`, filename: 'a.pdf' }]);
      await new Promise((res) => setImmediate(res));
      expect(taskService.createTask).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
  });

  test('on Dropbox: link, path, placement and case_id are what they were', async () => {
    onDropbox();
    DB = world({ bindings: { 'case:hjSFMabb:dropbox': linkRow('https://www.dropbox.com/s/case1') } });
    const a = await uploadTarget.issueClientUploadLink(DB, { caseId: 'hjSFMabb', filename: 'a.pdf' });
    const { upload, ...rest } = a;
    expect(rest).toEqual({ case_id: 'hjSFMabb', link: 'https://content.dropboxapi.com/apitul/1/xyz', placement: 'case', path: '/resolved/case folder/Client Uploads/a.pdf' });
    expect(upload).toEqual({ url: rest.link, method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, path: rest.path, expiresInSec: 7200 });
    expect(dropbox.getTemporaryUploadLink.mock.calls.map((c) => c[1])).toEqual([{ sharedLink: 'https://www.dropbox.com/s/case1', subfolder: 'Client Uploads', filename: 'a.pdf' }]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The ticket
// ─────────────────────────────────────────────────────────────────────────────

describe('the ticket\'s new claims', () => {
  const OLD = () => tickets.sign({ path: '/a/b.pdf', link_type: 'case', link_id: 'C1' });   // the shape before D5c-2c
  const KEY = () => tickets.sign({ path: '/a/b.pdf', source: KEYED, key: 'doc/k9', name: 'b.pdf' });

  test('a ticket issued before D5c-2c (no source, no key, no name) still verifies', () => {
    const c = tickets.verify(OLD());
    expect(c).toMatchObject({ path: '/a/b.pdf', link_type: 'case', link_id: 'C1' });
    expect('source' in c || 'key' in c || 'name' in c).toBe(false);
  });

  test.each([['key', { key: 'doc/other' }], ['source', { source: 'dropbox' }], ['name', { name: 'evil.exe' }], ['path', { path: '/elsewhere/b.pdf' }]])(
    'a changed %s fails the signature', (what, change) => {
      expect(() => tickets.verify(tampered(KEY(), change))).toThrow(/invalid or has expired/);
      expect(tickets.verify(KEY())).toMatchObject({ key: 'doc/k9', source: KEYED, name: 'b.pdf' });
    });

  test.each([
    ['a source that is not text', { path: '/a', source: ['dropbox'] }],
    ['an empty source', { path: '/a', source: '' }],
    ['a key that is not text', { path: '/a/b', source: KEYED, key: 7, name: 'b' }],
    ['a name that is not text', { path: '/a/b', source: KEYED, key: 'doc/k', name: { x: 1 } }],
    ['a key without a name', { path: '/a/b', source: KEYED, key: 'doc/k' }],
    ['a key without a path', { source: KEYED, key: 'doc/k', name: 'b' }],
    ['a key with a path that is not text', { path: 5, source: KEYED, key: 'doc/k', name: 'b' }],
  ])('%s is refused even when signed, as any invalid ticket', (what, payload) => {
    let err = null;
    try { tickets.verify(tickets.sign(payload)); } catch (e) { err = e; }
    expect(err).toBeTruthy();
    expect(err.status).toBe(400);
    expect(err.message).toBe(INVALID.message);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// upload-commit
// ─────────────────────────────────────────────────────────────────────────────

/** Issue a link on the keyed provider and (by default) let the browser's PUT land. */
async function issueKeyed(body = { case_id: 'hjSFMabb', filename: 'statement.pdf' }, { landed = true } = {}) {
  DB = world({ bindings: { [`case:hjSFMabb:${KEYED}`]: pathRow(CASE_PATH) } });
  const r = await post('/api/documents/upload-link', body);
  expect(r.status).toBe(200);
  if (landed) objects.set(r.body.key, {});
  calls.length = 0;
  DB.query.mockClear();
  return r.body;
}

describe('POST /api/documents/upload-commit — a ticket with a key', () => {
  test('{ ticket } alone: the signed key is statted, and the row is the ticket\'s path and name with the provider\'s size, hash and type', async () => {
    const issued = await issueKeyed();
    const r = await post('/api/documents/upload-commit', { ticket: issued.ticket });
    expect(r.status).toBe(201);
    expect(calls).toEqual([['stat', 'doc/k1']]);
    expect(documents.getByExternal.mock.calls.map((c) => c.slice(1))).toEqual([[KEYED, 'doc/k1']]);
    expect(documents.freeLogicalPath.mock.calls.map((c) => c.slice(1))).toEqual([[KEYED, `${CASE_PATH}/statement.pdf`, 'statement.pdf', { exceptExternalId: 'doc/k1' }]]);
    expect(documents.upsertFromEntry).toHaveBeenCalledTimes(1);
    const [, source, entry, opts] = documents.upsertFromEntry.mock.calls[0];
    expect(source).toBe(KEYED);
    expect(entry).toEqual({
      '.tag': 'file', id: 'doc/k1', name: 'statement.pdf', path_display: `${CASE_PATH}/statement.pdf`, path_lower: `${CASE_PATH}/statement.pdf`.toLowerCase(),
      size: 4321, server_modified: '2026-12-29T10:00:00.000Z', client_modified: '2026-12-29T10:00:00.000Z',
      content_hash: 'md5:q1w2e3', content_type: 'application/pdf', mime: 'application/pdf', rev: '1767000000000000',
    });
    expect(opts).toMatchObject({ emit: true, eventSource: 'upload', actorUserId: 9 });
    expect(documents.link.mock.calls.map((c) => c.slice(1, 4))).toEqual([[77, 'case', 'hjSFMabb']]);
    expect(r.body).toEqual({
      status: 'success',
      document: { id: 77, source: KEYED, external_id: 'doc/k1', name: 'statement.pdf', path: `${CASE_PATH}/statement.pdf`, path_lower: `${CASE_PATH}/statement.pdf`.toLowerCase() },
      link_type: 'case', link_id: 'hjSFMabb', relation: 'path',
    });
  });

  test('the key is the ticket\'s: a body external_id naming anything else is a 400 before any stat; the same key is accepted', async () => {
    const issued = await issueKeyed();
    for (const other of ['doc/k999', 'id:LANDED', ['doc/k1'], 0, { a: 1 }]) {
      const r = await post('/api/documents/upload-commit', { ticket: issued.ticket, external_id: other });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ status: 'error', message: 'external_id does not match the file this upload was issued for' });
    }
    expect(calls).toEqual([]);
    expect(documents.upsertFromEntry).not.toHaveBeenCalled();
    const same = await post('/api/documents/upload-commit', { ticket: issued.ticket, external_id: 'doc/k1' });
    expect(same.status).toBe(201);
    expect(calls).toEqual([['stat', 'doc/k1']]);
  });

  test('the provider is the ticket\'s, not the configured one and not the body\'s', async () => {
    const issued = await issueKeyed();
    onDropbox();   // the firm's setting changed after the link was issued
    const wrong = await post('/api/documents/upload-commit', { ticket: issued.ticket, source: 'dropbox' });
    expect(wrong.status).toBe(400);
    expect(wrong.body).toEqual({ status: 'error', message: 'source does not match the storage this upload was issued on' });
    expect(calls).toEqual([]);
    expect(dropbox.getMetadata).not.toHaveBeenCalled();
    const arr = await post('/api/documents/upload-commit', { ticket: issued.ticket, source: [KEYED] });
    expect(arr.status).toBe(400);
    const r = await post('/api/documents/upload-commit', { ticket: issued.ticket, source: KEYED });
    expect(r.status).toBe(201);
    expect(calls).toEqual([['stat', 'doc/k1']]);
    expect(dropbox.getMetadata).not.toHaveBeenCalled();
    expect(documents.upsertFromEntry.mock.calls[0][1]).toBe(KEYED);
    expect(documents.getByExternal.mock.calls[0][1]).toBe(KEYED);
    expect(documents.freeLogicalPath.mock.calls[0][1]).toBe(KEYED);
  });

  test('an object that is not there: the 404 an unfinished upload always got, and nothing registered', async () => {
    const issued = await issueKeyed(undefined, { landed: false });
    const r = await post('/api/documents/upload-commit', { ticket: issued.ticket });
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ status: 'error', message: 'that file is not in Dropbox — the upload did not complete, so there is nothing to register' });
    expect(documents.upsertFromEntry).not.toHaveBeenCalled();
    expect(documents.freeLogicalPath).not.toHaveBeenCalled();
  });

  test('a stat failure the provider does not call not-found is NOT answered "the upload did not complete"', async () => {
    const issued = await issueKeyed();
    statError = Object.assign(new Error('the document bucket did not answer for this object'), { code: 'KEYED_BUCKET_MISSING', status: null });
    const r = await post('/api/documents/upload-commit', { ticket: issued.ticket });
    expect(r.status).toBe(502);
    expect(r.body.message).toBe('the document bucket did not answer for this object');
    // a provider's own 401 / 403 is the storage's fault, never passed on as ours
    statError = Object.assign(new Error('forbidden'), { status: 403 });
    expect((await post('/api/documents/upload-commit', { ticket: issued.ticket })).status).toBe(502);
    expect(documents.upsertFromEntry).not.toHaveBeenCalled();
  });

  test('a path a live row already holds: the row takes the name documentService found free', async () => {
    const issued = await issueKeyed();
    documents.freeLogicalPath.mockResolvedValue({ path: `${CASE_PATH}/statement (1).pdf`, name: 'statement (1).pdf' });
    const r = await post('/api/documents/upload-commit', { ticket: issued.ticket });
    expect(r.status).toBe(201);
    expect(documents.upsertFromEntry.mock.calls[0][2]).toMatchObject({
      id: 'doc/k1', name: 'statement (1).pdf', path_display: `${CASE_PATH}/statement (1).pdf`, path_lower: `${CASE_PATH}/statement (1).pdf`.toLowerCase(),
    });
  });

  test('no free name left: documentService\'s 409 is the answer and nothing is registered', async () => {
    const issued = await issueKeyed();
    documents.freeLogicalPath.mockRejectedValue(Object.assign(new Error('too many documents named "statement.pdf" in this folder — rename the file and upload it again'), { status: 409 }));
    const r = await post('/api/documents/upload-commit', { ticket: issued.ticket });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ status: 'error', message: 'too many documents named "statement.pdf" in this folder — rename the file and upload it again' });
    expect(documents.upsertFromEntry).not.toHaveBeenCalled();
  });

  test('a ticket committed twice keeps the row it made (its path and name are not searched again)', async () => {
    const issued = await issueKeyed();
    documents.getByExternal.mockResolvedValue({ id: 77, status: 'active', path: `${CASE_PATH}/statement (1).pdf`, name: 'statement (1).pdf' });
    const r = await post('/api/documents/upload-commit', { ticket: issued.ticket });
    expect(r.status).toBe(201);
    expect(documents.freeLogicalPath).not.toHaveBeenCalled();
    expect(documents.upsertFromEntry.mock.calls[0][2]).toMatchObject({ id: 'doc/k1', name: 'statement (1).pdf', path_display: `${CASE_PATH}/statement (1).pdf` });
  });

  test('a row of that key that was DELETED does not keep its old path: a free one is searched', async () => {
    const issued = await issueKeyed();
    documents.getByExternal.mockResolvedValue({ id: 77, status: 'deleted', path: '/Old/elsewhere.pdf', name: 'elsewhere.pdf' });
    await post('/api/documents/upload-commit', { ticket: issued.ticket });
    expect(documents.freeLogicalPath).toHaveBeenCalledTimes(1);
    expect(documents.upsertFromEntry.mock.calls[0][2]).toMatchObject({ name: 'statement.pdf', path_display: `${CASE_PATH}/statement.pdf` });
  });

  test('a folder under the key is refused; a global key upload registers with no link and echoes no target', async () => {
    const issued = await issueKeyed();
    objects.set('doc/k1', { '.tag': 'folder' });
    const f = await post('/api/documents/upload-commit', { ticket: issued.ticket });
    expect(f.status).toBe(400);
    expect(f.body.message).toBe('upload-commit targets files, not folders');
    expect(documents.upsertFromEntry).not.toHaveBeenCalled();

    const g = await issueKeyed({ filename: 'loose.pdf' });
    const r = await post('/api/documents/upload-commit', { ticket: g.ticket });
    expect(r.status).toBe(201);
    expect(documents.link).not.toHaveBeenCalled();
    expect(Object.keys(r.body).sort()).toEqual(['document', 'status']);
  });

  test('a changed key or name in the ticket is an invalid ticket: nothing is statted', async () => {
    const issued = await issueKeyed();
    objects.set('doc/other', {});
    for (const change of [{ key: 'doc/other' }, { name: 'other.pdf' }, { source: 'dropbox' }, { key: undefined, name: undefined }]) {
      const r = await post('/api/documents/upload-commit', { ticket: tampered(issued.ticket, change) });
      expect(r.status).toBe(400);
      expect(r.body).toEqual(INVALID);
    }
    expect(calls).toEqual([]);
  });
});

describe('POST /api/documents/upload-commit — Dropbox, unchanged', () => {
  beforeEach(onDropbox);
  const NEW = (over = {}) => tickets.sign({ path: '/resolved/case folder/statement.pdf', link_type: 'case', link_id: 'hjSFMabb', source: 'dropbox', ...over });
  const OLD = () => tickets.sign({ path: '/resolved/case folder/statement.pdf', link_type: 'case', link_id: 'hjSFMabb' });

  test.each([['a ticket with the source claim', NEW], ['a ticket issued before D5c-2c', OLD]])(
    '%s: the body\'s id is statted, the parent is checked, the entry is registered as Dropbox gave it', async (what, mint) => {
      const r = await post('/api/documents/upload-commit', { ticket: mint(), external_id: 'id:LANDED' });
      expect(r.status).toBe(201);
      expect(dropbox.getMetadata.mock.calls.map((c) => c[1])).toEqual([{ path: 'id:LANDED' }]);
      expect(documents.upsertFromEntry.mock.calls[0].slice(1, 3)).toEqual(['dropbox', {
        '.tag': 'file', id: 'id:LANDED', name: 'statement.pdf', path_display: '/Resolved/Case Folder/statement.pdf', path_lower: '/resolved/case folder/statement.pdf', size: 10, rev: '1', asked: 'id:LANDED',
      }]);
      expect(documents.getByExternal).not.toHaveBeenCalled();
      expect(documents.freeLogicalPath).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(Object.keys(r.body).sort()).toEqual(['document', 'link_id', 'link_type', 'relation', 'status']);

      // no external_id: the issued path, as before
      const p = await post('/api/documents/upload-commit', { ticket: mint() });
      expect(p.status).toBe(201);
      expect(dropbox.getMetadata.mock.calls[1][1]).toEqual({ path: '/resolved/case folder/statement.pdf' });

      // the parent check still refuses a file somewhere else
      dropbox.getMetadata.mockResolvedValueOnce({ '.tag': 'file', id: 'id:X', name: 'statement.pdf', path_display: '/Other/statement.pdf', path_lower: '/other/statement.pdf' });
      const bad = await post('/api/documents/upload-commit', { ticket: mint(), external_id: 'id:X' });
      expect(bad.status).toBe(400);
      expect(bad.body.message).toBe('that file is not in the folder this upload was issued for');

      // a body source that is the ticket's own is accepted; another is refused
      expect((await post('/api/documents/upload-commit', { ticket: mint(), external_id: 'id:LANDED', source: 'dropbox' })).status).toBe(201);
      const other = await post('/api/documents/upload-commit', { ticket: mint(), external_id: 'id:LANDED', source: KEYED });
      expect(other.status).toBe(400);
      expect(other.body.message).toBe('source does not match the storage this upload was issued on');
    });

  test('any stat failure is the 404 it always was, whatever the provider calls it', async () => {
    dropbox.getMetadata.mockRejectedValueOnce(Object.assign(new Error('Dropbox API files/get_metadata → 500: boom'), { status: 500 }));
    const r = await post('/api/documents/upload-commit', { ticket: NEW(), external_id: 'id:LANDED' });
    expect(r.status).toBe(404);
    expect(r.body.message).toMatch(/the upload did not complete/);
  });

  test('an old ticket is committed on the CONFIGURED provider', async () => {
    sources._setConfigured(KEYED);
    const r = await post('/api/documents/upload-commit', { ticket: OLD(), external_id: 'id:LANDED' });
    // the keyed stand-in is asked (and has no such object): never Dropbox
    expect(calls).toEqual([['stat', 'id:LANDED']]);
    expect(dropbox.getMetadata).not.toHaveBeenCalled();
    expect(r.status).toBe(404);
  });
});
