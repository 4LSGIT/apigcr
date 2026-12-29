// tests/storageSeamD5c2dClientUpload.routes.test.js
//
/**
 * storage-seam D5c-2d — the two CLIENT upload doors on storage that hands out
 * a KEY.
 *
 *   docreq   POST /api/public/get-upload-link | upload-landed | upload-complete
 *   portal   POST /api/portal/cases/:id/docs/upload-link | upload-landed | upload-complete
 *
 * A stand-in provider that answers a key from directUpload (and whose stat
 * knows neither a path nor a name, as the Google bucket provider's does) is
 * registered through the seam's own registry. The REAL routers, the real
 * ticket (lib/uploadTicket.js), the real ladder (uploadTargetService), the
 * real portalDocsService, clientUploadKeyService, entityFolderService and
 * documentIngestService run over a scripted database. Recorders: what is
 * handed to documentService (the row it writes is proven on a real engine in
 * tests/storageSeamD5c2dClientUpload.mysql.test.js), to the batch service's
 * two writers, and to the completion phase (tests/storageSeamD5c2dCompletion
 * .test.js is its suite).
 *
 * Every block is paired with the same requests on the Dropbox provider (the
 * real built-in one over a jest-mocked dropboxService), where nothing a client
 * or an old cached page can see may change: the same provider call with the
 * same arguments, the same response keys, the same things handed on.
 *
 *   npx jest tests/storageSeamD5c2dClientUpload.routes.test.js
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
// The signed-in client of a portal request is named by the test, in a header.
jest.mock('../lib/auth.requireAuth', () => jest.fn(() => (req, res, next) => {
  req.auth = { type: 'portal', contactId: Number(req.headers['x-test-contact'] || 4242) };
  next();
}));
// The batch row's two writers and the completion phase are recorders here.
jest.mock('../services/clientUploadBatchService', () => ({
  ...jest.requireActual('../services/clientUploadBatchService'),
  landed: jest.fn(),
  finishByClient: jest.fn(),
}));
jest.mock('../services/clientUploadCompletionService', () => ({ completeClientUpload: jest.fn() }));

const express = require('express');
const sources = require('../services/documentSourceService');
const dropbox = require('../services/dropboxService');
const documents = require('../services/documentService');
const batches = require('../services/clientUploadBatchService');
const completion = require('../services/clientUploadCompletionService');
const tickets = require('../lib/uploadTicket');
const uploadKeys = require('../services/clientUploadKeyService');
const checklistsRouter = require('../routes/api.checklists');
const portalRouter = require('../routes/portal.docs');
const documentsRouter = require('../routes/api.documents');

// ─────────────────────────────────────────────────────────────────────────────
// The stand-in provider: a key per upload, a stat that knows no path
// ─────────────────────────────────────────────────────────────────────────────

const KEYED = 'keyed_client_test';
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
  'x-goog-if-generation-match': '0', 'x-goog-content-length-range': '0,52428800',
});
const keyedProvider = {
  capabilities: Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false }),
  context: async () => ({}),
  joinPath: join,
  normalizePath: (p) => p,
  isNotFound: (e) => !!(e && e.code === 'KEYED_NO_OBJECT'),
  isTransient: (e) => !!(e && e.code === 'KEYED_TIMEOUT'),
  ensureSharedLink: refuse('ensureSharedLink'),
  resolveHumanLink: refuse('resolveHumanLink'),
  list: refuse('list'),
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
      path: join(dest.path, dest.subfolder, dest.filename), externalId: key, expiresInSec: 900, maxBytes: (rest[0] && rest[0].maxBytes) || 1048576,
    };
  },
  async stat(db, key, ...rest) {
    calls.push(['stat', key, ...rest]);
    if (statError) throw statError;
    const o = objects.get(key);
    if (!o) throw Object.assign(new Error(`No such object: ${key}`), { code: 'KEYED_NO_OBJECT', status: 404 });
    return { '.tag': 'file', id: key, name: null, path_display: null, path_lower: null, size: 4321, server_modified: '2026-12-29T10:00:00.000Z', client_modified: '2026-12-29T10:00:00.000Z', content_hash: 'md5:q1w2e3', content_type: 'application/pdf', mime: 'application/pdf', rev: '1767000000000000', ...o };
  },
};
sources.register(KEYED, keyedProvider);
const names = () => calls.map((c) => c[0]);

// ─────────────────────────────────────────────────────────────────────────────
// A scripted, stateful database
// ─────────────────────────────────────────────────────────────────────────────

const UNSORTED = require('../lib/storageDefaults').STORAGE_DEFAULTS.dropbox_unsorted_uploads_path;
const CASE = 'hjSFMabb';
const OTHER = 'zzOTHER1';
const CASE_PATH = '/Cases/Doe, Jane - hjSFMabb';
const OTHER_PATH = '/Cases/Roe, Richard - zzOTHER1';
const MAX = 50 * 1024 * 1024;
const pathRow = (display) => ({ external_id: null, path_lower: display.toLowerCase(), path_display: display, human_link: null, resolve_error: null });
const linkRow = (link) => ({ external_id: null, path_lower: null, path_display: null, human_link: link, resolve_error: null });
const KEYED_WORLD = { [`case:${CASE}:${KEYED}`]: pathRow(CASE_PATH), [`case:${OTHER}:${KEYED}`]: pathRow(OTHER_PATH) };
const DBX_WORLD = { [`case:${CASE}:dropbox`]: linkRow('https://www.dropbox.com/scl/fo/CASE?dl=0') };

function world({ cases = [CASE, OTHER], bindings = KEYED_WORLD, relations = { 4242: [CASE, OTHER], 5151: [CASE] }, items = { 31: { name: 'Pay stubs', case: CASE } }, brands = {} } = {}) {
  const rows = new Map(Object.entries(bindings));   // "kind:id:source" → row
  const key = (p) => `${p[0]}:${p[1]}:${p[2]}`;
  const canon = (id) => cases.find((c) => c.toLowerCase() === String(id).toLowerCase());
  // A registration runs in a transaction: the pool hands out ONE connection,
  // which answers the same script and records what was done with it (`tx`).
  const tx = [];
  const conn = {
    beginTransaction: async () => { tx.push('begin'); },
    commit: async () => { tx.push('commit'); },
    rollback: async () => { tx.push('rollback'); },
    release: () => { tx.push('release'); },
  };
  const pool = {
    rows,
    tx,
    conn,
    getConnection: jest.fn(async () => conn),
    query: jest.fn(async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/^SELECT (\*|external_id, path_lower, path_display, human_link|path_lower, resolve_error|path_lower) FROM entity_folders WHERE entity_kind = \? AND entity_id = \? AND source = \? LIMIT 1$/.test(s)) {
        const r = rows.get(key(params));
        return [r ? [r] : [], []];
      }
      if (/^SELECT case_id FROM cases WHERE case_id = \?( LIMIT 1)?$/.test(s)) return [canon(params[0]) ? [{ case_id: canon(params[0]) }] : [], []];
      if (/FROM case_relate cr JOIN cases c ON c\.case_id = cr\.case_relate_case_id WHERE cr\.case_relate_client_id = \?/.test(s)) {
        const c = canon(params[1]);
        return [c && (relations[params[0]] || []).includes(c) ? [{ case_id: c, case_display: '26-40001' }] : [], []];
      }
      if (/FROM checkitems ci JOIN checklists cl ON cl\.id = ci\.checklist_id WHERE ci\.id IN \(\?\)/.test(s)) {
        return [params[0].filter((id) => items[id] && items[id].case === params[1]).map((id) => ({ id, name: items[id].name })), []];
      }
      if (/^SELECT contact_name FROM contacts WHERE contact_id = \?$/.test(s)) return [[{ contact_name: 'Jane Doe' }], []];
      // a brand's own host (lib/hostBrand): which brand a case is stamped with
      if (s === 'SELECT brand_id FROM cases WHERE case_id = ? LIMIT 1') return [canon(params[0]) ? [{ brand_id: brands[canon(params[0])] ?? null }] : [], []];
      if (/^SELECT \* FROM brands WHERE id = \? LIMIT 1$/.test(s)) return [[{ id: Number(params[0]), name: `B${params[0]}`, active: 1 }], []];
      if (/^SELECT c\.contact_lfm_name FROM case_relate cr JOIN contacts c/.test(s)) return [[{ contact_lfm_name: 'Doe, Jane' }], []];
      throw new Error(`unscripted query: ${s.slice(0, 160)}`);
    }),
  };
  conn.query = pool.query;
  return pool;
}

let DB = world();
const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use((req, res, next) => { req.db = DB; next(); });
app.use(checklistsRouter);
app.use(portalRouter);
app.use(documentsRouter);

let server; let base;
beforeAll(async () => {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });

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
  dropbox.getTemporaryUploadLink.mockImplementation(async () => ({ link: 'https://content.dropboxapi.com/apitul/1/xyz', path: '/resolved/case folder/Client Uploads/statement.pdf' }));
  documents.getByExternal.mockResolvedValue(null);
  documents.freeLogicalPath.mockImplementation(async (db, source, path, name) => ({ path, name }));
  documents.upsertFromEntry.mockImplementation(async (db, source, entry) => ({
    row: { id: 77, source, external_id: entry.id, name: entry.name, path: entry.path_display, path_lower: entry.path_lower }, created: true, changes: {},
  }));
  documents.link.mockResolvedValue({ linked: true, created: true, row: {} });
  batches.landed.mockResolvedValue({ accepted: true, id: 1, opened: true });
  batches.finishByClient.mockResolvedValue({ status: 'owned', result: {} });
  completion.completeClientUpload.mockResolvedValue({});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { sources._setConfigured('dropbox'); logSpy.mockRestore(); warnSpy.mockRestore(); errSpy.mockRestore(); });
const onDropbox = () => { expect(sources._setConfigured('dropbox')).toBe(true); DB = world({ bindings: DBX_WORLD }); };

// Every request is its own visitor: no test meets a route's limiter.
let ipSeq = 0;
const post = async (path, body, { contact, host } = {}) => {
  const n = ++ipSeq;
  const r = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `198.51.${Math.floor(n / 250)}.${(n % 250) + 1}`, ...(contact ? { 'x-test-contact': String(contact) } : {}), ...(host ? { 'x-original-host': host } : {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};
const decoded = (ticket) => JSON.parse(Buffer.from(ticket.split('.')[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
const claimOf = (ticket) => { const c = tickets.verify(ticket); delete c.exp; return c; };
/** The ticket with one claim changed and the signature kept. */
function tampered(ticket, change) {
  const [p, sig] = ticket.split('.');
  const evil = Buffer.from(JSON.stringify({ ...decoded(`${p}.x`), ...change })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${evil}.${sig}`;
}
/** The side effects of an upload-complete run after its answer: wait for the hand-off. */
async function settled(mockFn, times = 1) {
  for (let i = 0; i < 100 && mockFn.mock.calls.length < times; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20));
}
const INVALID = { status: 'error', message: 'the upload ticket is invalid or has expired — start the upload again' };
const BATCH = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const P = (id) => `/api/portal/cases/${id}/docs`;

const docreqLink = (case_id = CASE, filename = 'statement.pdf') => post('/api/public/get-upload-link', { case_id, filename, size: 1000 });
const portalLink = (caseId = CASE, extra = {}, contact = 4242) => post(`${P(caseId)}/upload-link`, { filename: 'statement.pdf', size: 1000, ...extra }, { contact });
/** A link issued and its object put in the bucket. */
async function sentDocreq(caseId = CASE, filename = 'statement.pdf') {
  const r = await docreqLink(caseId, filename);
  expect(r.status).toBe(200);
  objects.set(claimOf(r.body.ticket).key, {});
  calls.length = 0;
  return r.body.ticket;
}
async function sentPortal(caseId = CASE, extra = {}, contact = 4242) {
  const r = await portalLink(caseId, extra, contact);
  expect(r.status).toBe(200);
  objects.set(claimOf(r.body.ticket).key, {});
  calls.length = 0;
  return r.body.ticket;
}
const ENTRY = (over = {}) => ({ name: 'statement.pdf', orig: 'statement.pdf', item_id: null, item_name: null, key: 'doc/k1', source: KEYED, placement: 'case', document_id: 77, ...over });

// ─────────────────────────────────────────────────────────────────────────────
// docreq: the link
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/public/get-upload-link — storage that hands out a key', () => {
  test('one directUpload into the case\'s Client Uploads, with the 50 MB limit and no path label asked; the answer says how to send and carries a ticket', async () => {
    const r = await docreqLink();
    expect(r.status).toBe(200);
    expect(calls).toEqual([['directUpload', { path: CASE_PATH, filename: 'statement.pdf', subfolder: 'Client Uploads' }, { maxBytes: MAX, pathLabel: false }]]);
    expect(r.body).toEqual({
      link: 'https://bucket.example/doc/k1?X-Goog-Signature=abc', method: 'PUT', headers: SIGNED_HEADERS, max_bytes: MAX, ticket: expect.any(String),
    });
    expect(claimOf(r.body.ticket)).toEqual({
      source: KEYED, key: 'doc/k1', name: 'statement.pdf', link_type: 'case', link_id: CASE, door: 'docreq', placement: 'case',
    });
  });

  test('nothing the browser is handed names the folder: no path and no key in the answer, no path in the ticket', async () => {
    const r = await docreqLink();
    expect(Object.keys(r.body).sort()).toEqual(['headers', 'link', 'max_bytes', 'method', 'ticket']);
    const readable = JSON.stringify({ ...r.body, ticket: decoded(r.body.ticket) });
    expect(readable).not.toMatch(/Doe|Jane|\/Cases|Client Uploads/);
    expect(decoded(r.body.ticket)).not.toHaveProperty('path');
  });

  test('the ticket signs the SANITISED name and the case as the database spells it', async () => {
    const r = await post('/api/public/get-upload-link', { case_id: 'HJSFMABB', filename: '../a/b\\c.pdf' });
    expect(claimOf(r.body.ticket)).toMatchObject({ name: '_a_b_c.pdf', link_id: CASE });
    expect(calls[0][1].filename).toBe('_a_b_c.pdf');
  });

  test('the unsorted rung is signed as the placement; every rung is asked with the client options', async () => {
    failUpload = (dest) => (String(dest.path).startsWith('/Cases/') ? new Error('bucket said no') : null);
    const r = await docreqLink();
    expect(r.status).toBe(200);
    expect(calls.map((c) => c[2])).toEqual(calls.map(() => ({ maxBytes: MAX, pathLabel: false })));
    expect(calls[calls.length - 1][1]).toEqual({ path: `${UNSORTED}/${CASE} - Doe, Jane`, filename: 'statement.pdf' });
    expect(claimOf(r.body.ticket)).toMatchObject({ placement: 'unsorted', key: 'doc/k1' });
    const readable = JSON.stringify({ ...r.body, ticket: decoded(r.body.ticket) });
    expect(readable).not.toMatch(/Doe|Jane/);
    expect(readable).not.toContain(UNSORTED);
  });

  test('a refused extension, an oversize file and an unknown case ask nothing of the storage', async () => {
    expect((await post('/api/public/get-upload-link', { case_id: CASE, filename: 'run.exe' })).status).toBe(400);
    expect((await post('/api/public/get-upload-link', { case_id: CASE, filename: 'a.pdf', size: MAX + 1 })).status).toBe(400);
    expect((await post('/api/public/get-upload-link', { case_id: 'nope', filename: 'a.pdf' })).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe('POST /api/public/get-upload-link — Dropbox, unchanged', () => {
  beforeEach(onDropbox);

  test('the provider is called with ONE argument after the database, and the answer is { link }', async () => {
    const spy = jest.spyOn(sources.get('dropbox'), 'directUpload');
    const r = await docreqLink();
    expect(r).toEqual({ status: 200, body: { link: 'https://content.dropboxapi.com/apitul/1/xyz' } });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0].length).toBe(2);
    expect(spy.mock.calls[0][1]).toEqual({ humanLink: 'https://www.dropbox.com/scl/fo/CASE?dl=0', filename: 'statement.pdf', subfolder: 'Client Uploads' });
    expect(dropbox.getTemporaryUploadLink.mock.calls.map((c) => c[1])).toEqual([{ sharedLink: 'https://www.dropbox.com/scl/fo/CASE?dl=0', subfolder: 'Client Uploads', filename: 'statement.pdf' }]);
    spy.mockRestore();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// docreq: one file landed
// ─────────────────────────────────────────────────────────────────────────────

describe('uploadTargetService.issueClientUploadLink — `client` on Dropbox', () => {
  test('is not read: the provider call keeps its one argument even when a caller passes it', async () => {
    onDropbox();
    const spy = jest.spyOn(sources.get('dropbox'), 'directUpload');
    await require('../services/uploadTargetService').issueClientUploadLink(DB, { caseId: CASE, filename: 'a.pdf', client: { maxBytes: MAX } });
    expect(spy.mock.calls.map((c) => c.length)).toEqual([2]);
    spy.mockRestore();
  });
});

describe('POST /api/public/upload-landed — a ticket', () => {
  const landed = (body) => post('/api/public/upload-landed', { case_id: CASE, batch: BATCH, file: { name: 'statement.pdf', size: 10 }, comment: 'hi', ...body });

  test('the file is registered by the ticket\'s KEY, into the case\'s Client Uploads, linked to the case, and the batch row is given the entry', async () => {
    const ticket = await sentDocreq();
    const r = await landed({ ticket });
    expect(r).toEqual({ status: 200, body: { status: 'success' } });
    expect(calls).toEqual([['stat', 'doc/k1']]);                       // nothing listed, no link asked
    expect(documents.getByExternal.mock.calls.map((c) => c.slice(1))).toEqual([[KEYED, 'doc/k1']]);
    expect(documents.freeLogicalPath.mock.calls.map((c) => c.slice(1))).toEqual([[KEYED, `${CASE_PATH}/Client Uploads/statement.pdf`, 'statement.pdf', { exceptExternalId: 'doc/k1' }]]);
    const [, source, entry, opts] = documents.upsertFromEntry.mock.calls[0];
    expect(source).toBe(KEYED);
    expect(entry).toMatchObject({ id: 'doc/k1', name: 'statement.pdf', path_display: `${CASE_PATH}/Client Uploads/statement.pdf`, path_lower: `${CASE_PATH}/Client Uploads/statement.pdf`.toLowerCase(), size: 4321, content_hash: 'md5:q1w2e3' });
    expect(opts).toMatchObject({ eventSource: 'client_upload', actorUserId: null });
    expect(documents.link.mock.calls.map((c) => c.slice(1))).toEqual([[77, 'case', CASE, { relation: 'path', createdBy: null, eventSource: 'client_upload', events: expect.any(Array) }]]);
    expect(batches.landed).toHaveBeenCalledTimes(1);
    expect(batches.landed.mock.calls[0][1]).toEqual({ source: 'docreq', batchKey: BATCH, caseId: CASE, file: ENTRY(), comment: 'hi' });
  });

  test('the name is the TICKET\'s, never the body\'s; a taken name is kept as the registry renamed it, with the client\'s own beside it', async () => {
    const ticket = await sentDocreq();
    documents.freeLogicalPath.mockImplementation(async (db, source, path) => ({ path: path.replace('statement.pdf', 'statement (1).pdf'), name: 'statement (1).pdf' }));
    await landed({ ticket, file: { name: 'something else.pdf' } });
    expect(documents.upsertFromEntry.mock.calls[0][2]).toMatchObject({ name: 'statement (1).pdf', path_display: `${CASE_PATH}/Client Uploads/statement (1).pdf` });
    expect(batches.landed.mock.calls[0][1].file).toEqual(ENTRY({ name: 'statement (1).pdf', orig: 'statement.pdf' }));
  });

  test('a link issued on the unsorted rung registers into the per-case unsorted folder', async () => {
    failUpload = (dest) => (String(dest.path).startsWith('/Cases/') ? new Error('bucket said no') : null);
    const ticket = await sentDocreq();
    failUpload = null;
    await landed({ ticket });
    expect(documents.freeLogicalPath.mock.calls[0].slice(2, 4)).toEqual([`${UNSORTED}/${CASE} - Doe, Jane/statement.pdf`, 'statement.pdf']);
    expect(batches.landed.mock.calls[0][1].file).toEqual(ENTRY({ placement: 'unsorted' }));
  });

  test('a case that LOST its folder since the link was issued: the file goes to the unsorted folder, and the entry says so — not the rung of the ticket', async () => {
    const ticket = await sentDocreq();
    expect(claimOf(ticket).placement).toBe('case');
    DB.rows.delete(`case:${CASE}:${KEYED}`);
    await landed({ ticket });
    expect(documents.freeLogicalPath.mock.calls[0].slice(2, 4)).toEqual([`${UNSORTED}/${CASE} - Doe, Jane/statement.pdf`, 'statement.pdf']);
    expect(batches.landed.mock.calls[0][1].file).toEqual(ENTRY({ placement: 'unsorted' }));
    // an entry tried again from the row (no ticket) is judged the same way
    expect(await uploadKeys.registerEntry(DB, { name: 'statement.pdf', orig: 'statement.pdf', key: 'doc/k1', source: KEYED, placement: 'case', error: 'x' }, { door: 'docreq', caseId: CASE }))
      .toEqual({ name: 'statement.pdf', orig: 'statement.pdf', key: 'doc/k1', source: KEYED, placement: 'unsorted', document_id: 77 });
  });

  test('a key handled before keeps the rung its entry holds: where that row went is not asked again', async () => {
    DB.rows.delete(`case:${CASE}:${KEYED}`);
    documents.getByExternal.mockResolvedValue({ id: 41, status: 'active', name: 'statement.pdf' });
    const e = { name: 'statement.pdf', orig: 'statement.pdf', key: 'doc/k1', source: KEYED, placement: 'case', error: 'x' };
    expect(await uploadKeys.registerEntry(DB, e, { door: 'docreq', caseId: CASE })).toEqual({ name: 'statement.pdf', orig: 'statement.pdf', key: 'doc/k1', source: KEYED, placement: 'case', document_id: 41 });
  });

  describe('the row and its links are ONE transaction', () => {
    /** documentService as a recorder of the handle it was given and of the event it held. */
    function recording() {
      documents.upsertFromEntry.mockImplementation(async (db, source, entry, opts) => {
        DB.tx.push(`upsert on ${db === DB.conn ? 'the connection' : 'ANOTHER HANDLE'}`);
        opts.events.push((h) => DB.tx.push(`created on ${h === DB ? 'the pool' : 'ANOTHER HANDLE'}`));
        return { row: { id: 77, source, external_id: entry.id, name: entry.name, path: entry.path_display, path_lower: entry.path_lower }, created: true, changes: {} };
      });
      documents.link.mockImplementation(async (db, id, type, lid, opts) => {
        DB.tx.push(`link ${type} on ${db === DB.conn ? 'the connection' : 'ANOTHER HANDLE'}`);
        opts.events.push((h) => DB.tx.push(`linked ${type} on ${h === DB ? 'the pool' : 'ANOTHER HANDLE'}`));
        return { linked: true, created: true, row: {} };
      });
    }
    const portalLanded = (ticket) => post(`${P(CASE)}/upload-landed`, { batch: BATCH, file: { name: 'statement.pdf' }, ticket }, { contact: 4242 });

    test('written on the transaction\'s connection and committed once; the events are emitted on the POOL, after the commit', async () => {
      const ticket = await sentPortal();
      recording();
      expect((await portalLanded(ticket)).status).toBe(200);
      expect(DB.tx).toEqual([
        'begin', 'upsert on the connection', 'link case on the connection', 'link contact on the connection', 'commit', 'release',
        'created on the pool', 'linked case on the pool', 'linked contact on the pool',
      ]);
      expect(DB.getConnection).toHaveBeenCalledTimes(1);
      expect(batches.landed.mock.calls[0][1].file).toMatchObject({ key: 'doc/k1', document_id: 77 });
    });

    test('a link that fails takes the row with it: rolled back, nothing committed, NO event emitted, and the entry carries the error', async () => {
      const ticket = await sentPortal();
      recording();
      documents.link.mockImplementation(async (db, id, type, lid, opts) => {
        if (type === 'contact') throw new Error('link refused');
        opts.events.push((h) => DB.tx.push('linked case'));
        return { linked: true, created: true, row: {} };
      });
      batches.landed.mockResolvedValue({ accepted: true, id: 1, opened: false, stored: true });
      expect((await portalLanded(ticket)).status).toBe(200);
      expect(DB.tx).toEqual(['begin', 'upsert on the connection', 'rollback', 'release']);
      expect(batches.landed.mock.calls[0][1].file).toMatchObject({ key: 'doc/k1', error: 'link refused' });
      expect(batches.landed.mock.calls[0][1].file).not.toHaveProperty('document_id');
    });

    test('a pool with its own withTransaction (the app\'s) is asked for a pure-DB span: one retry', async () => {
      const ticket = await sentDocreq();
      recording();
      DB.withTransaction = jest.fn(async (fn) => fn(DB.conn));
      expect((await landed({ ticket })).status).toBe(200);
      expect(DB.withTransaction.mock.calls.map((c) => c[1])).toEqual([{ retries: 1 }]);
      expect(DB.getConnection).not.toHaveBeenCalled();
      expect(DB.tx).toEqual(['upsert on the connection', 'link case on the connection', 'created on the pool', 'linked case on the pool']);
    });

    test('the staff commit route (not atomic) is given no list: its events are emitted where they always were', async () => {
      const ingest = require('../services/documentIngestService');
      await ingest.registerWritten(DB, { entry: { id: 'id:1', name: 'a.pdf', path_display: '/x/a.pdf', path_lower: '/x/a.pdf' }, source: 'dropbox', links: [{ type: 'case', id: CASE }], createdBy: 9, eventSource: 'upload' });
      expect(DB.getConnection).not.toHaveBeenCalled();
      expect(DB.tx).toEqual([]);
      expect(documents.upsertFromEntry.mock.calls[0][0]).toBe(DB);
      expect(documents.upsertFromEntry.mock.calls[0][3]).toEqual({ emit: true, eventSource: 'upload', actorUserId: 9 });
      expect(Object.keys(documents.upsertFromEntry.mock.calls[0][3])).toEqual(['emit', 'eventSource', 'actorUserId']);
      expect(Object.keys(documents.link.mock.calls[0][4])).toEqual(['relation', 'createdBy', 'eventSource']);
      expect(documents.link.mock.calls[0][0]).toBe(DB);
    });
  });

  test('a ticket presented again finds its row: the storage is not asked, nothing is written and NOTHING is linked; the name is the row\'s', async () => {
    const ticket = await sentDocreq();
    documents.getByExternal.mockResolvedValue({ id: 41, status: 'active', name: 'statement (2).pdf', path: `${CASE_PATH}/Client Uploads/statement (2).pdf`, path_lower: `${CASE_PATH}/Client Uploads/statement (2).pdf`.toLowerCase() });
    const r = await landed({ ticket });
    expect(r.status).toBe(200);
    expect(calls).toEqual([]);
    expect(documents.upsertFromEntry).not.toHaveBeenCalled();
    expect(documents.freeLogicalPath).not.toHaveBeenCalled();
    // a document staff unlinked from the case since stays unlinked: the row is there, so no link is written
    expect(documents.link).not.toHaveBeenCalled();
    expect(batches.landed.mock.calls[0][1].file).toEqual(ENTRY({ name: 'statement (2).pdf', document_id: 41 }));
  });

  test('a row of that key that staff DELETED since is still a row: nothing is asked of the storage, registered or linked again', async () => {
    const ticket = await sentDocreq();
    documents.getByExternal.mockResolvedValue({ id: 41, status: 'deleted', name: 'statement.pdf', path: `${CASE_PATH}/Client Uploads/statement.pdf` });
    const r = await landed({ ticket });
    expect(r).toEqual({ status: 200, body: { status: 'success' } });
    expect(calls).toEqual([]);
    expect(documents.upsertFromEntry).not.toHaveBeenCalled();
    expect(documents.link).not.toHaveBeenCalled();
    expect(batches.landed.mock.calls[0][1].file).toEqual(ENTRY({ document_id: 41 }));
  });

  test('at the portal too: a row of the key means no second link to the case or to the client', async () => {
    const ticket = await sentPortal();
    documents.getByExternal.mockResolvedValue({ id: 41, status: 'active', name: 'statement.pdf' });
    const r = await post(`${P(CASE)}/upload-landed`, { batch: BATCH, file: { name: 'statement.pdf' }, ticket }, { contact: 4242 });
    expect(r).toEqual({ status: 200, body: { status: 'success' } });
    expect(calls).toEqual([]);
    expect(documents.link).not.toHaveBeenCalled();
  });

  const NOT_RECORDED = { status: 503, body: { status: 'error', message: 'The upload could not be recorded' } };

  test('an object that is not there: the page is told 503, the entry is still recorded with its error and `gone`, no document claimed', async () => {
    const ticket = await sentDocreq();
    objects.clear();
    const r = await landed({ ticket });
    expect(r).toEqual(NOT_RECORDED);
    expect(documents.upsertFromEntry).not.toHaveBeenCalled();
    const { document_id, ...rest } = ENTRY();
    expect(document_id).toBe(77);
    expect(batches.landed.mock.calls[0][1].file).toEqual({ ...rest, error: 'No such object: doc/k1', gone: true });
  });

  describe('a file that is NOT registered and that the batch row did not take: 503, so the page shows it failed', () => {
    const fault = () => { statError = Object.assign(new Error('bucket unreachable'), { code: 'KEYED_DOWN' }); };
    test.each([
      ['the row refused it (closed, or another case\'s)', { accepted: false, reason: 'closed' }],
      ['the row is full: accepted, and the entry is not in it', { accepted: true, id: 1, opened: false, stored: false }],
      ['no answer at all', undefined],
    ])('%s', async (_, taken) => {
      const ticket = await sentDocreq();
      fault();
      batches.landed.mockResolvedValue(taken);
      expect(await landed({ ticket })).toEqual(NOT_RECORDED);
    });

    test('held in the row for another try: 200 — the server has it', async () => {
      const ticket = await sentDocreq();
      fault();
      batches.landed.mockResolvedValue({ accepted: true, id: 1, opened: false, stored: true });
      expect(await landed({ ticket })).toEqual({ status: 200, body: { status: 'success' } });
    });

    test('a REGISTERED file is a success whatever the row answered: it is on the case', async () => {
      for (const taken of [{ accepted: false, reason: 'closed' }, { accepted: true, id: 1, opened: false, stored: false }]) {
        const ticket = await sentDocreq();
        batches.landed.mockResolvedValue(taken);
        expect(await landed({ ticket })).toEqual({ status: 200, body: { status: 'success' } });
      }
    });

    test('no ticket: the answer never depends on the row (Dropbox and every cached page)', async () => {
      batches.landed.mockResolvedValue({ accepted: false, reason: 'closed' });
      expect(await landed({})).toEqual({ status: 200, body: { status: 'success' } });
    });
  });

  test('a storage fault is recorded as an error that is not `gone`; one the provider calls passing is marked transient', async () => {
    const ticket = await sentDocreq();
    statError = Object.assign(new Error('bucket unreachable'), { code: 'KEYED_DOWN' });
    await landed({ ticket });
    expect(batches.landed.mock.calls[0][1].file).toMatchObject({ key: 'doc/k1', error: 'bucket unreachable' });
    expect(batches.landed.mock.calls[0][1].file).not.toHaveProperty('gone');
    expect(batches.landed.mock.calls[0][1].file).not.toHaveProperty('transient');
    expect(batches.landed.mock.calls[0][1].file).not.toHaveProperty('document_id');
    statError = Object.assign(new Error('timed out'), { code: 'KEYED_TIMEOUT' });
    await landed({ ticket });
    expect(batches.landed.mock.calls[1][1].file).toMatchObject({ error: 'timed out', transient: true });
  });

  test('a registry write that fails is recorded too, never thrown at the page (held in the row: 200)', async () => {
    const ticket = await sentDocreq();
    documents.upsertFromEntry.mockRejectedValue(new Error('Deadlock found'));
    batches.landed.mockResolvedValue({ accepted: true, id: 1, opened: false, stored: true });
    const r = await landed({ ticket });
    expect(r.status).toBe(200);
    expect(batches.landed.mock.calls[0][1].file).toMatchObject({ key: 'doc/k1', error: 'Deadlock found' });
    expect(batches.landed.mock.calls[0][1].file).not.toHaveProperty('document_id');
  });

  describe('a ticket that is not this caller\'s: 400 in one wording, the storage is not asked, nothing is recorded', () => {
    const refusedCleanly = (r) => {
      expect(r).toEqual({ status: 400, body: INVALID });
      expect(calls).toEqual([]);
      expect(documents.getByExternal).not.toHaveBeenCalled();
      expect(documents.upsertFromEntry).not.toHaveBeenCalled();
      expect(batches.landed).not.toHaveBeenCalled();
    };

    test('another case\'s', async () => {
      const ticket = await sentDocreq(OTHER);
      refusedCleanly(await landed({ ticket }));
    });
    test('the portal\'s', async () => {
      const ticket = await sentPortal();
      refusedCleanly(await landed({ ticket }));
    });
    test('a staff ticket (a path, no door)', async () => {
      objects.set('doc/k9', {});
      const ticket = tickets.sign({ path: `${CASE_PATH}/statement.pdf`, link_type: 'case', link_id: CASE, source: KEYED, key: 'doc/k9', name: 'statement.pdf' });
      refusedCleanly(await landed({ ticket }));
    });
    test('a forged case, a forged key', async () => {
      const ticket = await sentDocreq(OTHER);
      refusedCleanly(await landed({ ticket: tampered(ticket, { link_id: CASE }) }));
      const mine = await sentDocreq();
      objects.set('doc/k1', {});
      refusedCleanly(await landed({ ticket: tampered(mine, { key: 'doc/k1' }) }));
    });
    test('an expired one', async () => {
      objects.set('doc/k9', {});
      const ticket = tickets.sign({ source: KEYED, key: 'doc/k9', name: 'statement.pdf', link_type: 'case', link_id: CASE, door: 'docreq', placement: 'case' }, -1000);
      refusedCleanly(await landed({ ticket }));
    });
    test('one carrying a contact at the door that has none', async () => {
      objects.set('doc/k9', {});
      const ticket = tickets.sign({ source: KEYED, key: 'doc/k9', name: 'statement.pdf', link_type: 'case', link_id: CASE, door: 'docreq', placement: 'case', contact: 4242 });
      refusedCleanly(await landed({ ticket }));
    });
    test('a provider this app does not know', async () => {
      const ticket = tickets.sign({ source: 'nowhere', key: 'doc/k9', name: 'statement.pdf', link_type: 'case', link_id: CASE, door: 'docreq', placement: 'case' });
      refusedCleanly(await landed({ ticket }));
    });
    test.each([[['x']], [{ a: 1 }], [5], [true], ['']])('what is not a ticket: %j', async (bad) => {
      const good = await sentDocreq();
      const r = await landed({ ticket: Array.isArray(bad) ? [good] : bad });
      refusedCleanly(r);
    });
  });
});

describe('POST /api/public/upload-landed — no ticket (Dropbox, and every page cached before this)', () => {
  test.each([['dropbox'], [KEYED]])('on %s the batch row is given { name } and nothing is asked of the storage or the registry', async (source) => {
    if (source === 'dropbox') onDropbox();
    for (const extra of [{}, { ticket: null }]) {
      batches.landed.mockClear();
      const r = await post('/api/public/upload-landed', { case_id: CASE, batch: BATCH, file: { name: 'W2.pdf', size: 3 }, comment: 'taxes', ...extra });
      expect(r).toEqual({ status: 200, body: { status: 'success' } });
      expect(batches.landed.mock.calls.map((c) => c[1])).toEqual([{ source: 'docreq', batchKey: BATCH, caseId: CASE, file: { name: 'W2.pdf' }, comment: 'taxes' }]);
    }
    expect(calls).toEqual([]);
    expect(documents.getByExternal).not.toHaveBeenCalled();
    expect(dropbox.getMetadata).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// docreq: the page's final call
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/public/upload-complete — tickets', () => {
  const OK = { status: 200, body: { status: 'success', message: 'Notification received. Thank you!' } };

  test('each ticket\'s file is registered by its key and handed on AHEAD of the page\'s names; a ticket sent twice is one file', async () => {
    const a = await sentDocreq(CASE, 'statement.pdf');
    const b = await sentDocreq(CASE, 'lease.pdf');
    documents.upsertFromEntry.mockImplementation(async (db, source, entry) => ({ row: { id: entry.id === 'doc/k1' ? 77 : 78, name: entry.name, path_lower: entry.path_lower } }));
    const r = await post('/api/public/upload-complete', { case_id: CASE, files: ['statement.pdf', 'lease.pdf'], comment: 'two', batch: BATCH, tickets: [a, b, a] });
    expect(r).toEqual(OK);
    await settled(batches.finishByClient);
    expect(calls).toEqual([['stat', 'doc/k1'], ['stat', 'doc/k2'], ['stat', 'doc/k1']]);
    expect(batches.finishByClient).toHaveBeenCalledTimes(1);
    expect(batches.finishByClient.mock.calls[0][1]).toEqual({
      source: 'docreq', batchKey: BATCH, caseId: CASE, fileCount: 2, comment: 'two',
      files: [ENTRY(), ENTRY({ name: 'lease.pdf', orig: 'lease.pdf', key: 'doc/k2', document_id: 78 }), 'statement.pdf', 'lease.pdf'],
    });
    expect(completion.completeClientUpload).not.toHaveBeenCalled();
  });

  test('without a batch key the same list goes to the completion phase', async () => {
    const a = await sentDocreq();
    await post('/api/public/upload-complete', { case_id: CASE, files: ['statement.pdf'], tickets: [a] });
    await settled(completion.completeClientUpload);
    expect(completion.completeClientUpload.mock.calls[0][1]).toEqual({ source: 'docreq', caseId: CASE, files: [ENTRY(), 'statement.pdf'], fileCount: 1, comment: null });
  });

  test('a ticket that is not this case\'s is dropped — the storage is not asked for it — and the rest is reported', async () => {
    const foreign = await sentDocreq(OTHER);
    const portal = await sentPortal();
    const mine = await sentDocreq();
    const r = await post('/api/public/upload-complete', { case_id: CASE, files: ['statement.pdf'], batch: BATCH, tickets: [foreign, portal, 7, null, 'junk', mine] });
    expect(r).toEqual(OK);
    await settled(batches.finishByClient);
    expect(calls).toEqual([['stat', 'doc/k3']]);
    expect(batches.finishByClient.mock.calls[0][1].files).toEqual([ENTRY({ key: 'doc/k3' }), 'statement.pdf']);
  });

  test('a file that fails here is handed on marked `tried` (the completion, next in this request, does not try it again); a registered one is not marked', async () => {
    const a = await sentDocreq(CASE, 'statement.pdf');
    const b = await sentDocreq(CASE, 'lease.pdf');
    objects.delete('doc/k2');
    await post('/api/public/upload-complete', { case_id: CASE, files: ['statement.pdf'], batch: BATCH, tickets: [a, b] });
    await settled(batches.finishByClient);
    const { document_id, ...rest } = ENTRY({ name: 'lease.pdf', orig: 'lease.pdf', key: 'doc/k2' });
    expect(document_id).toBe(77);
    expect(batches.finishByClient.mock.calls[0][1].files).toEqual([ENTRY(), { ...rest, error: 'No such object: doc/k2', gone: true, tried: true }, 'statement.pdf']);
  });

  test('more than fifty tickets: fifty are read', async () => {
    const a = await sentDocreq();
    const junk = Array.from({ length: 50 }, () => 'junk');
    await post('/api/public/upload-complete', { case_id: CASE, files: ['statement.pdf'], batch: BATCH, tickets: [...junk, a] });
    await settled(batches.finishByClient);
    expect(calls).toEqual([]);
    expect(batches.finishByClient.mock.calls[0][1].files).toEqual(['statement.pdf']);
  });

  test.each([['a string', 'x.y'], ['an object', { 0: 'x' }], ['an empty list', []]])('tickets that are %s are no tickets: the list is the page\'s', async (_, tix) => {
    await post('/api/public/upload-complete', { case_id: CASE, files: ['statement.pdf'], batch: BATCH, tickets: tix });
    await settled(batches.finishByClient);
    expect(calls).toEqual([]);
    expect(batches.finishByClient.mock.calls[0][1]).toEqual({ source: 'docreq', batchKey: BATCH, caseId: CASE, files: ['statement.pdf'], fileCount: 1, comment: null });
  });
});

describe('POST /api/public/upload-complete — no tickets (Dropbox, and every page cached before this)', () => {
  test.each([['dropbox'], [KEYED]])('on %s what is handed on is what it always was', async (source) => {
    if (source === 'dropbox') onDropbox();
    await post('/api/public/upload-complete', { case_id: CASE, files: ['W2.pdf', 'Lease.pdf'], comment: 'c', batch: BATCH });
    await settled(batches.finishByClient);
    expect(batches.finishByClient.mock.calls[0][1]).toEqual({ source: 'docreq', batchKey: BATCH, caseId: CASE, files: ['W2.pdf', 'Lease.pdf'], fileCount: 2, comment: 'c' });
    await post('/api/public/upload-complete', { case_id: CASE, files: ['W2.pdf'] });
    await settled(completion.completeClientUpload);
    expect(completion.completeClientUpload.mock.calls[0][1]).toEqual({ source: 'docreq', caseId: CASE, files: ['W2.pdf'], fileCount: 1, comment: null });
    expect(calls).toEqual([]);
    expect(DB.query).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// the portal
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/portal/cases/:id/docs/upload-link — storage that hands out a key', () => {
  test('the answer says how to send; the ticket names the door, the signed-in client and the checked item', async () => {
    const r = await portalLink(CASE, { item_id: 31 });
    expect(r.status).toBe(200);
    expect(calls).toEqual([['directUpload', { path: CASE_PATH, filename: 'statement.pdf', subfolder: 'Client Uploads' }, { maxBytes: MAX, pathLabel: false }]]);
    expect(r.body).toEqual({ status: 'success', link: 'https://bucket.example/doc/k1?X-Goog-Signature=abc', method: 'PUT', headers: SIGNED_HEADERS, max_bytes: MAX, ticket: expect.any(String) });
    expect(claimOf(r.body.ticket)).toEqual({ source: KEYED, key: 'doc/k1', name: 'statement.pdf', link_type: 'case', link_id: CASE, door: 'portal', placement: 'case', contact: 4242, item: 31 });
    expect(JSON.stringify({ ...r.body, ticket: decoded(r.body.ticket) })).not.toMatch(/Doe|Jane|\/Cases|Client Uploads/);
  });

  test('no item: none in the ticket; another case\'s item is the uniform 404 and asks nothing', async () => {
    const r = await portalLink();
    expect(claimOf(r.body.ticket)).toEqual({ source: KEYED, key: 'doc/k1', name: 'statement.pdf', link_type: 'case', link_id: CASE, door: 'portal', placement: 'case', contact: 4242 });
    calls.length = 0;
    expect((await portalLink(OTHER, { item_id: 31 })).status).toBe(404);
    expect((await portalLink(CASE, {}, 9999)).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe('POST /api/portal/cases/:id/docs/upload-link — Dropbox, unchanged', () => {
  beforeEach(onDropbox);

  test('one argument to the provider, { status, link } to the page', async () => {
    const spy = jest.spyOn(sources.get('dropbox'), 'directUpload');
    const r = await portalLink(CASE, { item_id: 31 });
    expect(r).toEqual({ status: 200, body: { status: 'success', link: 'https://content.dropboxapi.com/apitul/1/xyz' } });
    expect(spy.mock.calls.map((c) => c.length)).toEqual([2]);
    expect(spy.mock.calls[0][1]).toEqual({ humanLink: 'https://www.dropbox.com/scl/fo/CASE?dl=0', filename: 'statement.pdf', subfolder: 'Client Uploads' });
    spy.mockRestore();
  });
});

describe('POST /api/portal/cases/:id/docs/upload-landed — a ticket', () => {
  const landed = (caseId, body, contact = 4242) => post(`${P(caseId)}/upload-landed`, { batch: BATCH, file: { name: 'statement.pdf' }, ...body }, { contact });

  test('registered by key and linked to the case AND the signed-in client; the item is the ticket\'s, its name the database\'s', async () => {
    const ticket = await sentPortal(CASE, { item_id: 31 });
    const r = await landed(CASE, { ticket, file: { name: 'other.pdf', item_id: 999 }, comment: 'c' });
    expect(r).toEqual({ status: 200, body: { status: 'success' } });
    expect(calls).toEqual([['stat', 'doc/k1']]);
    expect(documents.upsertFromEntry.mock.calls[0][3]).toMatchObject({ eventSource: 'portal_upload', actorUserId: null });
    expect(documents.link.mock.calls.map((c) => c.slice(1))).toEqual([
      [77, 'case', CASE, { relation: 'path', createdBy: null, eventSource: 'portal_upload', events: expect.any(Array) }],
      [77, 'contact', '4242', { relation: 'upload', createdBy: null, eventSource: 'portal_upload', events: expect.any(Array) }],
    ]);
    expect(batches.landed.mock.calls[0][1]).toEqual({
      source: 'portal', batchKey: BATCH, caseId: CASE, contactId: 4242, comment: 'c',
      file: ENTRY({ item_id: 31, item_name: 'Pay stubs' }),
    });
  });

  test('not registered and not held (the object is not there; the row did not take it): 503 in the docreq wording; held: 200', async () => {
    const NOT_RECORDED = { status: 503, body: { status: 'error', message: 'The upload could not be recorded' } };
    let ticket = await sentPortal();
    objects.clear();
    expect(await landed(CASE, { ticket })).toEqual(NOT_RECORDED);
    expect(batches.landed.mock.calls[0][1].file).toMatchObject({ key: 'doc/k1', gone: true });

    statError = Object.assign(new Error('bucket unreachable'), { code: 'KEYED_DOWN' });
    for (const taken of [{ accepted: false, reason: 'closed' }, { accepted: true, id: 1, stored: false }]) {
      ticket = await sentPortal();
      batches.landed.mockResolvedValue(taken);
      expect(await landed(CASE, { ticket })).toEqual(NOT_RECORDED);
    }
    ticket = await sentPortal();
    batches.landed.mockResolvedValue({ accepted: true, id: 1, stored: true });
    expect(await landed(CASE, { ticket })).toEqual({ status: 200, body: { status: 'success' } });
    statError = null;
    ticket = await sentPortal();
    batches.landed.mockResolvedValue({ accepted: false, reason: 'closed' });
    expect(await landed(CASE, { ticket })).toEqual({ status: 200, body: { status: 'success' } });   // registered
    batches.landed.mockResolvedValue({ accepted: false, reason: 'closed' });
    expect(await landed(CASE, {})).toEqual({ status: 200, body: { status: 'success' } });           // no ticket
  });

  describe('refused with a 400, the storage not asked, nothing recorded', () => {
    const refusedCleanly = (r) => {
      expect(r).toEqual({ status: 400, body: INVALID });
      expect(calls).toEqual([]);
      expect(documents.getByExternal).not.toHaveBeenCalled();
      expect(batches.landed).not.toHaveBeenCalled();
    };
    test('another client\'s ticket for the same case', async () => {
      const ticket = await sentPortal(CASE, {}, 5151);
      refusedCleanly(await landed(CASE, { ticket }, 4242));
    });
    test('this client\'s ticket for another of their cases', async () => {
      const ticket = await sentPortal(OTHER);
      refusedCleanly(await landed(CASE, { ticket }));
    });
    test('the public page\'s ticket for the same case', async () => {
      const ticket = await sentDocreq();
      refusedCleanly(await landed(CASE, { ticket }));
    });
    test('a ticket with the contact forged, and one with none', async () => {
      const ticket = await sentPortal(CASE, {}, 5151);
      refusedCleanly(await landed(CASE, { ticket: tampered(ticket, { contact: 4242 }) }));
      const bare = tickets.sign({ source: KEYED, key: 'doc/k1', name: 'statement.pdf', link_type: 'case', link_id: CASE, door: 'portal', placement: 'case' });
      refusedCleanly(await landed(CASE, { ticket: bare }));
    });
    test('what is not text', async () => {
      const ticket = await sentPortal();
      refusedCleanly(await landed(CASE, { ticket: [ticket] }));
    });
  });

  test('a case that is not the client\'s is the uniform 404 before any ticket is read', async () => {
    const ticket = await sentPortal(CASE, {}, 4242);
    const r = await landed(OTHER, { ticket }, 5151);
    expect(r.status).toBe(404);
    expect(calls).toEqual([]);
  });

  test.each([['dropbox'], [KEYED]])('no ticket, on %s: the batch row is given what it always was', async (source) => {
    if (source === 'dropbox') onDropbox();
    const r = await landed(CASE, { file: { name: 'W2.pdf', item_id: 31 }, comment: 'c' });
    expect(r).toEqual({ status: 200, body: { status: 'success' } });
    expect(batches.landed.mock.calls.map((c) => c[1])).toEqual([{ source: 'portal', batchKey: BATCH, caseId: CASE, contactId: 4242, file: { name: 'W2.pdf', item_id: 31, item_name: 'Pay stubs' }, comment: 'c' }]);
    expect(calls).toEqual([]);
    expect(documents.getByExternal).not.toHaveBeenCalled();
  });
});

describe('POST /api/portal/cases/:id/docs/upload-complete', () => {
  test('tickets: each file registered by key for this client, handed on ahead of the page\'s list with its item\'s name', async () => {
    const a = await sentPortal(CASE, { item_id: 31 });
    const foreign = await sentPortal(CASE, {}, 5151);
    const r = await post(`${P(CASE)}/upload-complete`, { files: [{ name: 'statement.pdf', item_id: 31 }], comment: 'c', batch: BATCH, tickets: [a, foreign, a] }, { contact: 4242 });
    expect(r).toEqual({ status: 200, body: { status: 'success', message: 'Notification received. Thank you!' } });
    await settled(batches.finishByClient);
    expect(calls).toEqual([['stat', 'doc/k1'], ['stat', 'doc/k1']]);
    const handed = batches.finishByClient.mock.calls[0][1];
    expect(handed).toMatchObject({ source: 'portal', batchKey: BATCH, caseId: CASE, contactId: 4242 });
    expect(handed.files).toEqual([ENTRY({ item_id: 31, item_name: 'Pay stubs' }), { name: 'statement.pdf', item_id: 31, item_name: 'Pay stubs' }]);
  });

  test.each([['dropbox'], [KEYED]])('no tickets, on %s: what is handed on is what it always was', async (source) => {
    if (source === 'dropbox') onDropbox();
    await post(`${P(CASE)}/upload-complete`, { files: [{ name: 'W2.pdf', item_id: 31 }], comment: 'c', batch: BATCH }, { contact: 4242 });
    await settled(batches.finishByClient);
    expect(batches.finishByClient.mock.calls[0][1].files).toEqual([{ name: 'W2.pdf', item_id: 31, item_name: 'Pay stubs' }]);
    expect(calls).toEqual([]);
    expect(documents.getByExternal).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// the staff commit, and the ticket's own rules
// ─────────────────────────────────────────────────────────────────────────────

describe('a BRAND\'s own host and a ticket (routes/api.checklists.js caseOnThisHost comes before the ticket is read)', () => {
  const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
  const brandService = require('../services/brandService');
  const BRAND_HOST = 'go.brand.test';
  beforeEach(() => {
    seedPublicHosts([
      { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: null },
      { id: 2, hostname: BRAND_HOST, is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
    ]);
    brandService.invalidate();
  });
  afterEach(() => { resetPublicHosts(); brandService.invalidate(); });
  const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Case not found' } };

  test.each([['the firm\'s case', {}], ['another brand\'s case', { [CASE]: 9 }]])('%s with a VALID ticket of its own is an unknown case: the ticket is not read, the storage and the registry not asked, nothing recorded', async (_, brands) => {
    const ticket = await sentDocreq();
    DB = world({ brands });
    jest.clearAllMocks();
    const r = await post('/api/public/upload-landed', { case_id: CASE, batch: BATCH, file: { name: 'statement.pdf' }, ticket }, { host: BRAND_HOST });
    expect(r).toEqual(NOT_FOUND);
    expect(DB.query.mock.calls.some((c) => /SELECT brand_id FROM cases/.test(c[0]))).toBe(true);
    expect(calls).toEqual([]);
    expect(documents.getByExternal).not.toHaveBeenCalled();
    expect(batches.landed).not.toHaveBeenCalled();

    const done = await post('/api/public/upload-complete', { case_id: CASE, files: ['statement.pdf'], batch: BATCH, tickets: [ticket] }, { host: BRAND_HOST });
    // this route answers before it looks (as for a case id that does not exist), and then does nothing
    expect(done).toEqual({ status: 200, body: { status: 'success', message: 'Notification received. Thank you!' } });
    await new Promise((res) => setTimeout(res, 60));
    expect(calls).toEqual([]);
    expect(documents.getByExternal).not.toHaveBeenCalled();
    expect(batches.finishByClient).not.toHaveBeenCalled();
    expect(completion.completeClientUpload).not.toHaveBeenCalled();
  });

  test('the brand\'s own case on its host: the ticket is read and the file registered, as on any host', async () => {
    const ticket = await sentDocreq();
    DB = world({ brands: { [CASE]: 7 } });
    const r = await post('/api/public/upload-landed', { case_id: CASE, batch: BATCH, file: { name: 'statement.pdf' }, ticket }, { host: BRAND_HOST });
    expect(r).toEqual({ status: 200, body: { status: 'success' } });
    expect(calls).toEqual([['stat', 'doc/k1']]);
    expect(batches.landed.mock.calls[0][1].file).toEqual(ENTRY());
  });
});

describe('a client door\'s ticket at the staff commit', () => {
  test.each([['docreq'], ['portal']])('a %s ticket is refused in the invalid-ticket wording and the storage is not asked', async (door) => {
    const ticket = door === 'docreq' ? await sentDocreq() : await sentPortal();
    const r = await post('/api/documents/upload-commit', { ticket });
    expect(r).toEqual({ status: 400, body: INVALID });
    expect(calls).toEqual([]);
    expect(documents.upsertFromEntry).not.toHaveBeenCalled();
  });
});

describe('lib/uploadTicket — the door claim', () => {
  const base = { source: KEYED, key: 'doc/k1', name: 'a.pdf', link_type: 'case', link_id: CASE };
  const bad = (payload) => { expect(() => tickets.verify(tickets.sign(payload))).toThrow(expect.objectContaining({ status: 400 })); };

  test('the doors are docreq and portal', () => {
    expect(tickets.DOORS).toEqual(['docreq', 'portal']);
    expect(tickets.verify(tickets.sign({ ...base, door: 'docreq' }))).toMatchObject({ door: 'docreq', key: 'doc/k1' });
    expect(tickets.verify(tickets.sign({ ...base, door: 'portal' }))).toMatchObject({ door: 'portal' });
  });
  test('a door ticket never carries a path, always a key and a name, and only a known door', () => {
    bad({ ...base, door: 'docreq', path: '/Cases/Doe, Jane/a.pdf' });
    bad({ ...base, door: 'staff' });
    bad({ ...base, door: '' });
    bad({ ...base, door: 1 });
    bad({ ...base, door: ['docreq'] });
    bad({ source: KEYED, name: 'a.pdf', door: 'docreq' });
    bad({ source: KEYED, key: 'doc/k1', door: 'docreq' });
  });
  test('without a door the old rule stands: a key needs its name and its path', () => {
    bad(base);
    expect(tickets.verify(tickets.sign({ ...base, path: '/x/a.pdf' }))).toMatchObject({ path: '/x/a.pdf' });
  });
});

describe('clientUploadKeyService', () => {
  test('keyed() follows the configured provider; ticketOwner is null where there is no ticket', () => {
    expect(uploadKeys.keyed()).toBe(true);
    expect(uploadKeys.ticketOwner({})).toBeTruthy();
    sources._setConfigured('dropbox');
    expect(uploadKeys.keyed()).toBe(false);
    expect(uploadKeys.ticketOwner({})).toBeNull();
  });
  test('keyed() is false for a provider this build does not know and THROWS on any other failure — "could not tell" is never "Dropbox"', () => {
    const configured = jest.spyOn(sources, 'configured');
    configured.mockReturnValue('no_such_provider_here');
    expect(uploadKeys.keyed()).toBe(false);
    configured.mockImplementation(() => { throw new Error('no tenant in scope'); });
    expect(() => uploadKeys.keyed()).toThrow('no tenant in scope');
    configured.mockRestore();
  });
  test('unrecorded: only a file that is NOT registered, and whose object is gone or whose entry the row did not take', () => {
    const { document_id, ...failed } = ENTRY();
    expect(document_id).toBe(77);
    const held = { accepted: true, id: 1, stored: true };
    expect(uploadKeys.unrecorded({ ...failed, error: 'x' }, held)).toBe(false);
    expect(uploadKeys.unrecorded({ ...failed, error: 'x' }, { accepted: true, id: 1 })).toBe(false);          // `stored` not read (no key asked): not a no
    expect(uploadKeys.unrecorded({ ...failed, error: 'x', gone: true }, held)).toBe(true);
    expect(uploadKeys.unrecorded({ ...failed, error: 'x' }, { accepted: true, id: 1, stored: false })).toBe(true);
    expect(uploadKeys.unrecorded({ ...failed, error: 'x' }, { accepted: false })).toBe(true);
    expect(uploadKeys.unrecorded({ ...failed, error: 'x' }, null)).toBe(true);
    for (const taken of [held, { accepted: false }, { accepted: true, stored: false }, null]) expect(uploadKeys.unrecorded(ENTRY(), taken)).toBe(false);
    expect(uploadKeys.unrecorded(null, null)).toBe(false);
  });
  test('linkAnswer: {} when the provider answered no key; a key with no tenant settled is a throw, never an unsigned answer', () => {
    expect(uploadKeys.linkAnswer(null, { door: 'docreq', out: { link: 'x', upload: { url: 'x' } }, name: 'a.pdf', caseId: CASE })).toEqual({});
    expect(() => uploadKeys.linkAnswer(null, { door: 'docreq', out: { upload: { externalId: 'doc/k1' } }, name: 'a.pdf', caseId: CASE })).toThrow(/no tenant/);
  });
  test('registerEntry hands back an entry that names its document, and one with no key, untouched', async () => {
    const done = ENTRY();
    expect(await uploadKeys.registerEntry(DB, done, { door: 'docreq', caseId: CASE })).toBe(done);
    const plain = { name: 'a.pdf' };
    expect(await uploadKeys.registerEntry(DB, plain, { door: 'docreq', caseId: CASE })).toBe(plain);
    expect(calls).toEqual([]);
  });
  test('registerEntry tries a failed entry again from the entry alone, and clears its old error', async () => {
    objects.set('doc/k1', {});
    const { document_id, ...rest } = ENTRY();
    const out = await uploadKeys.registerEntry(DB, { ...rest, error: 'timed out', transient: true }, { door: 'docreq', caseId: CASE });
    expect(out).toEqual(ENTRY({ document_id }));
    expect(calls).toEqual([['stat', 'doc/k1']]);
  });
});
