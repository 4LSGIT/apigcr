// tests/storageSeamD5c2e1Writers.test.js
//
/**
 * storage-seam D5c-2e-1 — the server-side writers on storage that keeps two
 * files of one name (a provider whose nameRules.duplicateNames is 'allowed':
 * the Google bucket provider, unregistered today).
 *
 * Such storage renames nothing on a collision and reads no path, so:
 *   - filePlacementService.placeAndRegister, esignFilingService's upload and
 *     the free-look route's fallback upload ask documentService
 *     .freeLogicalPath for a free name BEFORE the bytes are stored;
 *   - placeAndRegister asks for its temp link by the uploaded file's id;
 *   - esignFilingService asks for no shared link where there are none.
 *
 * Stand-in providers registered through the seam's own registry
 * (documentSourceService.register + _setConfigured) beside the real built-in
 * Dropbox one (over a jest-mocked dropboxService), with the real
 * filePlacementService, esignFilingService, routes/freelook.js,
 * entityFolderService and documentService over a scripted database:
 *   KEYED    no human links, duplicate names allowed (the bucket provider);
 *            its tempViewUrl refuses anything that is not a key, as that one's does
 *   DUPLINK  human links AND duplicate names allowed — tells the two questions apart
 *   NOLINK   no human links, declares no name rules (every stand-in before this slice)
 * Each block is paired with the same call on Dropbox, where nothing may change.
 * freeLogicalPath's own SELECT is proven on a real engine in
 * tests/storageSeamD5c2cKeyUpload.mysql.test.js.
 *
 *   npx jest tests/storageSeamD5c2e1Writers.test.js
 */

'use strict';

jest.mock('../services/dropboxService', () => ({
  _resolveCredential: jest.fn(async () => 8),
  resolveLocation: jest.fn(async () => '/Clients/Smith, John'),
  createFolder: jest.fn(async (db, { path }) => ({ path, existed: false })),
  createFolderWithOptions: jest.fn(async (db, { path, subfolders }) => ({ path, existed: false, subfolders: subfolders || [], shared_link: 'https://www.dropbox.com/scl/fo/made?dl=0', id: 'id:made' })),
  getMetadata: jest.fn(async () => { const e = new Error('path/not_found/'); e.notFound = true; throw e; }),
  getOrCreateSharedLink: jest.fn(async () => 'https://www.dropbox.com/scl/fi/direct?dl=0'),
  uploadFile: jest.fn(async (db, { path }) => ({ '.tag': 'file', path_display: path, path_lower: path.toLowerCase(), name: path.split('/').pop(), id: 'id:X' })),
  getTemporaryLink: jest.fn(async () => ({ link: 'https://dl/x', metadata: null })),
  isPathNotFoundError: (e) => !!(e && e.notFound),
  normalizePath: (p) => p,
  joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/'),
}));
jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));
jest.mock('../lib/auth.jwtOrApiKey', () => jest.fn((req, res, next) => { req.auth = { userId: 9 }; next(); }));
jest.mock('../services/taskService', () => ({ createTask: jest.fn(async () => ({ task_id: 77 })) }));
jest.mock('../services/esignAlertService', () => ({ resolveAlertAssignee: jest.fn(async () => 22) }));
jest.mock('../services/esignService', () => ({ ...jest.requireActual('../services/esignService'), setPdfPaths: jest.fn(async () => ({ changed: true })) }));
jest.mock('../services/documentIngestService', () => ({ registerWrittenSafe: jest.fn(async () => ({ ok: true, document: { id: 909 }, links: [] })) }));
jest.mock('../services/settingsService', () => ({ ...jest.requireActual('../services/settingsService'), getSetting: jest.fn(async () => null) }));
jest.mock('../services/timezoneService', () => ({ ...jest.requireActual('../services/timezoneService'), nowLocal: () => ({ toFormat: () => '2026-12-30' }) }));

const crypto = require('crypto');
const express = require('express');
const sources = require('../services/documentSourceService');
const dropboxService = require('../services/dropboxService');
const ingest = require('../services/documentIngestService');
const fp = require('../services/filePlacementService');
const esignFiling = require('../services/esignFilingService');
const freelook = require('../routes/freelook');

const sha1 = (s) => crypto.createHash('sha1').update(String(s), 'utf8').digest('hex');

// ─────────────────────────────────────────────────────────────────────────────
// The stand-in providers
// ─────────────────────────────────────────────────────────────────────────────

const KEYED = 'keyed_2e1';
const DUPLINK = 'duplink_2e1';
const NOLINK = 'nolink_2e1';
const calls = [];   // [what, ...args] — provider calls AND the registry's free-name read, in the order they happened
let minted = 0;
const join = (base, ...segs) => [String(base == null ? '' : base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/');
const NO_LINKS = Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false });

function provider({ capabilities, nameRules, keysOnly, joinPath }) {
  return {
    capabilities,
    ...(nameRules ? { nameRules } : {}),
    context: async () => ({}),
    joinPath: joinPath || join,
    normalizePath: (p) => p,
    isNotFound: () => false,
    async ensureFolder(db, dest, opts) {
      calls.push(['ensureFolder', dest.path]);
      return { externalId: null, path: dest.path, existed: true, subfolders: ((opts && opts.subfolders) || []).map((s) => join(dest.path, s)), humanLink: null };
    },
    async upload(db, dest) {
      calls.push(['upload', dest]);
      return { '.tag': 'file', id: `doc/k${++minted}`, name: dest.path.split('/').pop(), path_display: dest.path, path_lower: dest.path.toLowerCase() };
    },
    async tempViewUrl(db, id) {
      calls.push(['tempViewUrl', id]);
      if (keysOnly && !/^doc\/k\d+$/.test(String(id))) throw Object.assign(new Error(`tempViewUrl: "${id}" is not a key`), { code: 'STORAGE_GCS_BAD_KEY' });
      return { url: `https://signed/${id}`, metadata: null };
    },
    async ensureSharedLink(db, id) {
      calls.push(['ensureSharedLink', id]);
      if (capabilities.humanLink === false) throw Object.assign(new Error('this storage has no human links'), { code: 'STORAGE_NO_HUMAN_LINK' });
      return 'https://drive.example/direct';
    },
    resolveHumanLink: async () => '/Cases/Kept',
  };
}
sources.register(KEYED, provider({ capabilities: NO_LINKS, nameRules: Object.freeze({ duplicateNames: 'allowed' }), keysOnly: true }));
sources.register(DUPLINK, provider({ capabilities: Object.freeze({ ...NO_LINKS, humanLink: true }), nameRules: Object.freeze({ duplicateNames: 'allowed' }) }));
sources.register(NOLINK, provider({ capabilities: NO_LINKS }));
// A keyed provider that, like the real one, stores a path in ONE spelling: a leading slash, no doubled slash.
const NORMED = 'normed_2e1';
const normJoin = (base, ...segs) => `/${join(base, ...segs)}`.replace(/\/+/g, '/');
sources.register(NORMED, provider({ capabilities: NO_LINKS, nameRules: Object.freeze({ duplicateNames: 'allowed' }), keysOnly: true, joinPath: normJoin }));
const names = () => calls.map((c) => c[0]);

// ─────────────────────────────────────────────────────────────────────────────
// A scripted database: entity_folders rows in a Map, and the registry's
// free-name read answered from a list of TAKEN paths
// ─────────────────────────────────────────────────────────────────────────────

function world({ cases = ['hjSFMabb'], bindings = {}, taken = [], takeAll = false, takeFirst = false, freeFails = false } = {}) {
  const rows = new Map(Object.entries(bindings));
  const held = new Set(taken.map((p) => sha1(p.toLowerCase())));
  const log = [];
  const key = (p) => `${p[0]}:${p[1]}:${p[2]}`;
  return {
    rows, log, held,
    freeReads: () => log.filter((s) => /^SELECT path_hash FROM documents/.test(s)),
    query: jest.fn(async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      log.push(s);
      if (/^SELECT path_hash FROM documents WHERE source = \? AND path_hash IN \(\?\) AND status <> 'deleted' AND \(\? IS NULL OR external_id <> \?\)$/.test(s)) {
        calls.push(['freeLogicalPath', params[0], params[1][0], params[2]]);
        if (freeFails) throw new Error('the database is away');
        const hashes = params[1];
        const out = takeAll ? hashes : takeFirst ? hashes.slice(0, 1) : hashes.filter((h) => held.has(h));
        return [out.map((h) => ({ path_hash: h })), []];
      }
      if (/^SELECT (\*|external_id, path_lower, path_display, human_link|path_lower, resolve_error) FROM entity_folders WHERE entity_kind = \? AND entity_id = \? AND source = \? LIMIT 1$/.test(s)) {
        const r = rows.get(key(params));
        return [r ? [r] : [], []];
      }
      if (/^SELECT case_id FROM cases WHERE case_id = \? LIMIT 1$/.test(s)) return [cases.includes(String(params[0])) ? [{ case_id: String(params[0]) }] : [], []];
      if (/^SELECT case_id FROM cases WHERE case_number = \? LIMIT 1$/.test(s)) return [cases.includes(String(params[0])) ? [{ case_id: String(params[0]) }] : [], []];
      if (/FROM case_relate cr JOIN contacts c/.test(s)) return [[{ contact_id: 502, contact_name: 'Jane Doe', contact_lfm_name: 'Doe, Jane' }], []];
      return [[], []];
    }),
  };
}
const pathRow = (display, extra = {}) => ({ external_id: null, path_lower: display.toLowerCase(), path_display: display, human_link: null, resolve_error: null, ...extra });
const bound = (source, extra = {}) => ({ bindings: { [`case:hjSFMabb:${source}`]: pathRow('/Cases/Kept', extra) } });
const REQUESTED = '/Cases/Kept/Notices/Notice.pdf';

function place(db, over = {}) {
  return fp.placeAndRegister(db, {
    linkType: 'case', linkId: 'hjSFMabb', content: Buffer.from('%PDF-1.7 fake'), fileName: 'Notice.pdf', subfolder: 'Notices',
    unsortedPathKey: 'dropbox_unsorted_generated_path', unsortedDefault: '/Unsorted Generated', unsortedFilenamePrefix: '',
    eventSource: 'generated_doc', taskSource: 'doc_gen', logTag: '[DOC GEN]', artifactLabel: 'generated document', binLabel: 'unsorted generated-documents folder',
    ...over,
  });
}

let logSpy; let warnSpy; let errSpy;
const use = (source) => { expect(sources._setConfigured(source)).toBe(true); };
beforeEach(() => {
  calls.length = 0;
  minted = 0;
  jest.clearAllMocks();
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { sources._setConfigured('dropbox'); logSpy.mockRestore(); warnSpy.mockRestore(); errSpy.mockRestore(); });

// ─────────────────────────────────────────────────────────────────────────────
// The question itself
// ─────────────────────────────────────────────────────────────────────────────

describe('documentSourceService.duplicateNamesAllowed', () => {
  test('true only for a provider that declares duplicateNames "allowed"; one that declares nothing renames and reads a path', () => {
    expect(sources.duplicateNamesAllowed(KEYED)).toBe(true);
    expect(sources.duplicateNamesAllowed(DUPLINK)).toBe(true);
    expect(sources.duplicateNamesAllowed(NOLINK)).toBe(false);
    expect(sources.duplicateNamesAllowed('dropbox')).toBe(false);
    expect(sources.dropboxNameRules.duplicateNames).toBe('autorename');
  });

  test('named none, it asks the CONFIGURED provider', () => {
    use(KEYED);
    expect(sources.duplicateNamesAllowed()).toBe(true);
    use(NOLINK);
    expect(sources.duplicateNamesAllowed()).toBe(false);
    use('dropbox');
    expect(sources.duplicateNamesAllowed()).toBe(false);
    use(KEYED);
    expect(sources.duplicateNamesAllowed('dropbox')).toBe(false);
  });

  test('a source nobody registered is the caller\'s error, never a guess', () => {
    expect(() => sources.duplicateNamesAllowed('no_such_storage')).toThrow(/^unknown document source 'no_such_storage'$/);
  });

  test('the Google bucket provider declares it (and is still not registered)', () => {
    const { gcsProvider } = require('../services/gcsDocumentProvider');
    expect(gcsProvider.nameRules.duplicateNames).toBe('allowed');
    expect(sources.list()).not.toContain('gcs');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// filePlacementService.placeAndRegister
// ─────────────────────────────────────────────────────────────────────────────

describe('filePlacementService.placeAndRegister — storage that keeps two files of one name', () => {
  test('a free name: the registry is asked BEFORE the upload, the file is stored as requested, and the temp link is asked for by the file\'s ID', async () => {
    use(KEYED);
    const db = world(bound(KEYED));
    const v = await place(db);

    expect(calls).toEqual([
      ['ensureFolder', '/Cases/Kept/Notices'],
      ['freeLogicalPath', KEYED, sha1(REQUESTED.toLowerCase()), null],
      ['upload', { path: REQUESTED }],
      ['tempViewUrl', 'doc/k1'],
    ]);
    expect(v).toMatchObject({ path: REQUESTED, file_name: 'Notice.pdf', placement: 'case', temp_link: 'https://signed/doc/k1', document_id: 909, warnings: [] });
    expect(ingest.registerWrittenSafe.mock.calls[0][1].entry).toMatchObject({ id: 'doc/k1', name: 'Notice.pdf', path_display: REQUESTED });
  });

  test('a taken name: stored, registered and reported as "Notice (1).pdf" — and a second taken one as "Notice (2).pdf"', async () => {
    use(KEYED);
    const v = await place(world({ ...bound(KEYED), taken: [REQUESTED] }));
    expect(calls.filter((c) => c[0] === 'upload')).toEqual([['upload', { path: '/Cases/Kept/Notices/Notice (1).pdf' }]]);
    expect(v).toMatchObject({ path: '/Cases/Kept/Notices/Notice (1).pdf', file_name: 'Notice (1).pdf', temp_link: 'https://signed/doc/k1' });
    expect(ingest.registerWrittenSafe.mock.calls[0][1].entry).toMatchObject({ id: 'doc/k1', name: 'Notice (1).pdf', path_display: '/Cases/Kept/Notices/Notice (1).pdf' });

    const again = await place(world({ ...bound(KEYED), taken: [REQUESTED, '/CASES/kept/notices/NOTICE (1).PDF'] }));
    expect(again.file_name).toBe('Notice (2).pdf');
  });

  test('the name that is checked carries the unsorted prefix — the name the file is stored under, not the caller\'s', async () => {
    use(KEYED);
    const db = world({ taken: ['/Unsorted Generated/55 - Doe - Notice.pdf'] });
    const v = await place(db, { linkType: 'contact', linkId: null, unsortedFilenamePrefix: '55 - Doe - ' });
    expect(calls.find((c) => c[0] === 'freeLogicalPath')).toEqual(['freeLogicalPath', KEYED, sha1('/unsorted generated/55 - doe - notice.pdf'), null]);
    expect(v.path).toBe('/Unsorted Generated/55 - Doe - Notice (1).pdf');
    expect(v.file_name).toBe('55 - Doe - Notice (1).pdf');
  });

  test('the registry cannot answer: nothing is uploaded and the placement throws as a failed upload does', async () => {
    use(KEYED);
    await expect(place(world({ ...bound(KEYED), freeFails: true })))
      .rejects.toThrow(`could not upload the generated document to Dropbox (${REQUESTED}): the database is away`);
    expect(names()).toEqual(['ensureFolder', 'freeLogicalPath']);
    expect(ingest.registerWrittenSafe).not.toHaveBeenCalled();
  });

  test('every candidate name is taken: refused with the registry\'s own words, nothing uploaded', async () => {
    use(KEYED);
    await expect(place(world({ ...bound(KEYED), takeAll: true }))).rejects.toThrow(/too many documents named "Notice\.pdf" in this folder/);
    expect(names()).not.toContain('upload');
  });

  test('human links AND duplicate names: the registry is still asked, the file still read by its id', async () => {
    use(DUPLINK);
    const db = world({ cases: [], taken: [] });
    const v = await place(db);
    expect(names().filter((n) => n !== 'ensureFolder')).toEqual(['freeLogicalPath', 'upload', 'tempViewUrl']);
    expect(calls[calls.length - 1]).toEqual(['tempViewUrl', 'doc/k1']);
    expect(v.temp_link).toBe('https://signed/doc/k1');
  });

  test('a provider that declares no name rules is as it was: no registry read, the temp link by the PATH', async () => {
    use(NOLINK);
    const db = world({ ...bound(NOLINK), taken: [REQUESTED] });
    const v = await place(db);
    expect(calls).toEqual([
      ['ensureFolder', '/Cases/Kept/Notices'],
      ['upload', { path: REQUESTED }],
      ['tempViewUrl', REQUESTED],
    ]);
    expect(db.freeReads()).toEqual([]);
    expect(v.path).toBe(REQUESTED);
  });

  test('on Dropbox: no registry read, the requested path is what is uploaded (Dropbox renames), and the temp link is asked for by the path it answered', async () => {
    use('dropbox');
    dropboxService.uploadFile.mockImplementationOnce(async () => ({ '.tag': 'file', id: 'id:AUTORENAMED', name: 'Notice (1).pdf', path_display: '/Clients/Smith, John/Notices/Notice (1).pdf', path_lower: '/clients/smith, john/notices/notice (1).pdf' }));
    const db = world({ ...bound('dropbox', { human_link: 'https://l/1' }), taken: ['/Clients/Smith, John/Notices/Notice.pdf'], takeAll: true });
    const v = await place(db);
    expect(db.freeReads()).toEqual([]);
    expect(dropboxService.uploadFile).toHaveBeenCalledTimes(1);
    expect(dropboxService.uploadFile.mock.calls[0][1]).toMatchObject({ path: '/Clients/Smith, John/Notices/Notice.pdf' });
    expect(dropboxService.getTemporaryLink).toHaveBeenCalledTimes(1);
    expect(dropboxService.getTemporaryLink.mock.calls[0][1]).toEqual({ path: '/Clients/Smith, John/Notices/Notice (1).pdf', credentialId: 8 });
    expect(v).toMatchObject({ path: '/Clients/Smith, John/Notices/Notice (1).pdf', file_name: 'Notice (1).pdf', temp_link: 'https://dl/x' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// esignFilingService
// ─────────────────────────────────────────────────────────────────────────────

describe('esignFilingService — storage that keeps two files of one name', () => {
  const caseReq = { id: 42, linkable_type: 'case', linkable_id: 'hjSFMabb', document_name: 'Retainer', completed_at: '2026-12-30T15:00:00Z' };
  const lostReq = { ...caseReq, linkable_id: 'goneCase' };   // no such case: the unsorted rung
  const file = (db, request = caseReq) => esignFiling.fileExternalDocument(db, request, { buffer: Buffer.from('%PDF-1.7 signed') });
  const uploaded = () => calls.filter((c) => c[0] === 'upload').map((c) => c[1].path);

  test('a free name is stored as requested, after the registry was asked; a taken one as "… (1).pdf", which is the path recorded on the request', async () => {
    use(KEYED);
    const first = await file(world(bound(KEYED)));
    expect(first).toMatchObject({ filed: true, placement: 'case' });
    const requested = first.signedPdfPath;
    expect(requested).toMatch(/^\/Cases\/Kept\/Signed Documents\/.+ Retainer \(signed - external\)\.pdf$/);
    expect(calls.slice(-2)).toEqual([
      ['freeLogicalPath', KEYED, sha1(requested.toLowerCase()), null],
      ['upload', { path: requested }],
    ]);

    calls.length = 0;
    const second = await file(world({ ...bound(KEYED), taken: [requested] }));
    const renamed = requested.replace(/\.pdf$/, ' (1).pdf');
    expect(uploaded()).toEqual([renamed]);
    expect(second).toMatchObject({ filed: true, signedPdfPath: renamed });
    expect(ingest.registerWrittenSafe.mock.calls[1][1].entry).toMatchObject({ path_display: renamed, name: renamed.split('/').pop() });
    expect(require('../services/esignService').setPdfPaths.mock.calls[1][2]).toEqual({ signedPdfPath: renamed });
  });

  test('the registry cannot answer: the document is not filed, and nothing was uploaded', async () => {
    use(KEYED);
    const out = await file(world({ ...bound(KEYED), freeFails: true }));
    expect(out).toMatchObject({ filed: false, reason: 'signed_upload_failed', note: 'Dropbox rejected the document: the database is away' });
    expect(uploaded()).toEqual([]);
  });

  test('unsorted, on storage without human links: the note is kept, NO shared link is asked for and no failure is logged for one', async () => {
    for (const source of [KEYED, NOLINK]) {
      calls.length = 0;
      warnSpy.mockClear();
      use(source);
      const out = await file(world({ cases: [] }), lostReq);
      expect(out).toMatchObject({ filed: true, placement: 'unsorted' });
      expect(names()).not.toContain('ensureSharedLink');
      expect(out.warnings.filter((w) => /Direct link/.test(w))).toEqual([]);
      expect(out.warnings.some((w) => /was not found/.test(w))).toBe(true);
      expect(warnSpy.mock.calls.filter((c) => /could not create a shared link/.test(String(c[0])))).toEqual([]);
    }
  });

  test('never throws: a failure while asking whether the storage has human links leaves the document filed', async () => {
    use(KEYED);
    // Only the question asked while annotating fails: the placement ladder asks the same one earlier, for its own reasons.
    const folders = require('../services/entityFolderService');
    const real = folders.noHumanLink;
    let thrown = 0;
    const spy = jest.spyOn(folders, 'noHumanLink').mockImplementation((...a) => {
      if (/_annotateUnsorted/.test(String(new Error().stack))) { thrown += 1; throw new Error('no tenant here'); }
      return real(...a);
    });
    let out;
    try { out = await file(world({ cases: [] }), lostReq); } finally { spy.mockRestore(); }
    expect(thrown).toBe(1);
    expect(out).toMatchObject({ filed: true, placement: 'unsorted' });
    expect(warnSpy.mock.calls.some((c) => /could not create a shared link .*no tenant here/.test(String(c[0])))).toBe(true);
  });

  test('the two questions are separate: no name rules → no registry read; human links → the shared link is asked for, by the stored path', async () => {
    use(NOLINK);
    const nolinkDb = world({ cases: [] });
    await file(nolinkDb, lostReq);
    expect(nolinkDb.freeReads()).toEqual([]);

    calls.length = 0;
    use(DUPLINK);
    const out = await file(world({ cases: [] }), lostReq);
    expect(names().slice(-3)).toEqual(['freeLogicalPath', 'upload', 'ensureSharedLink']);
    expect(calls[calls.length - 1]).toEqual(['ensureSharedLink', out.signedPdfPath]);
    expect(out.warnings).toContain('Direct link to the signed document: https://drive.example/direct');
  });

  test('a case filing asks for no shared link on any storage', async () => {
    use(DUPLINK);
    const out = await file(world({ bindings: { [`case:hjSFMabb:${DUPLINK}`]: pathRow('/Cases/Kept', { human_link: 'https://l/1' }) } }));
    expect(out).toMatchObject({ filed: true, placement: 'case' });
    expect(names()).not.toContain('ensureSharedLink');
  });

  test('on Dropbox: no registry read, the requested path uploaded, and an unsorted filing still gets its direct link', async () => {
    use('dropbox');
    const db = world({ cases: [], takeAll: true });
    const out = await file(db, lostReq);
    expect(db.freeReads()).toEqual([]);
    expect(out).toMatchObject({ filed: true, placement: 'unsorted' });
    expect(dropboxService.uploadFile).toHaveBeenCalledTimes(1);
    expect(dropboxService.uploadFile.mock.calls[0][1].path).toBe(out.signedPdfPath);
    expect(dropboxService.getOrCreateSharedLink).toHaveBeenCalledTimes(1);
    expect(dropboxService.getOrCreateSharedLink.mock.calls[0][1]).toEqual({ path: out.signedPdfPath, credentialId: 8 });
    expect(out.warnings).toContain('Direct link to the signed document: https://www.dropbox.com/scl/fi/direct?dl=0');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The free-look capture's fallback upload
// ─────────────────────────────────────────────────────────────────────────────

describe('POST /api/court/free-look — the fallback upload on storage that keeps two files of one name', () => {
  let server; let base; let db; let realFetch;
  const post = async (body) => {
    const r = await realFetch(`${base}/api/court/free-look`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const BODY = { url: 'https://ecf.mieb.uscourts.gov/doc1/0009', case_number: '26-40001', title: 'Order' };
  beforeAll(async () => {
    realFetch = global.fetch;
    global.fetch = async (url, init) => (String(url).includes('uscourts.gov')
      ? new Response(Buffer.from('%PDF-1.7 court'), { status: 200, headers: { 'content-type': 'application/pdf' } })
      : realFetch(url, init));
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = db; next(); });
    app.use(freelook);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    global.fetch = realFetch;
    if (server) await new Promise((r) => server.close(r));
  });
  const uploads = () => calls.filter((c) => c[0] === 'upload').map((c) => c[1].path);

  test('a free name: the registry is asked first, for the fallback path, and the file is stored there', async () => {
    use(KEYED);
    db = world({ cases: [] });
    const r = await post(BODY);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'success', target: 'fallback', reason: 'no_case_row' });
    expect(names()).toEqual(['freeLogicalPath', 'upload']);
    expect(uploads()).toEqual([r.body.dropbox_path]);
    expect(r.body.dropbox_path).toMatch(/\/26-40001 - Order - \d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.pdf$/);
    expect(calls[0]).toEqual(['freeLogicalPath', KEYED, sha1(r.body.dropbox_path.toLowerCase()), null]);
    expect(ingest.registerWrittenSafe.mock.calls[0][1].entry).toMatchObject({ id: 'doc/k1', path_display: r.body.dropbox_path });
  });

  test('a taken name is stored as "… (1).pdf"', async () => {
    use(KEYED);
    db = world({ cases: [], takeFirst: true });
    const r = await post(BODY);
    expect(r.status).toBe(200);
    expect(r.body.dropbox_path).toMatch(/\/26-40001 - Order - [\d_-]+ \(1\)\.pdf$/);
    expect(uploads()).toEqual([r.body.dropbox_path]);
  });

  test('the look is consumed: a name that could not be checked is stored AS ASKED, never lost', async () => {
    use(KEYED);
    db = world({ cases: [], freeFails: true });
    const r = await post(BODY);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'success', target: 'fallback' });
    expect(names()).toEqual(['freeLogicalPath', 'upload']);
    expect(r.body.dropbox_path).toMatch(/\/26-40001 - Order - [\d_-]+\.pdf$/);
    expect(errSpy.mock.calls.some((c) => /could not check the name for 26-40001: the database is away/.test(String(c[0])))).toBe(true);
    expect(ingest.registerWrittenSafe).toHaveBeenCalledTimes(1);
  });

  test('the name is checked under the spelling the provider STORES, not the setting\'s (no leading slash, a doubled slash)', async () => {
    use(NORMED);
    db = world({ cases: [] });
    const spy = jest.spyOn(require('../services/settingsService'), 'getSetting').mockResolvedValue('Unsorted//Court');
    let r; let asked = 0;
    try { r = await post(BODY); asked = spy.mock.calls.length; } finally { spy.mockRestore(); }
    expect(r.status).toBe(200);
    expect(asked).toBeGreaterThan(0);
    const file = r.body.dropbox_path.split('/').pop();
    expect(file).toMatch(/^26-40001 - Order - [\d_-]+\.pdf$/);
    expect(calls[0]).toEqual(['freeLogicalPath', NORMED, sha1(`/unsorted/court/${file}`.toLowerCase()), null]);
    expect(uploads()).toEqual([`/Unsorted/Court/${file}`]);
  });

  test('a provider that declares no name rules, and Dropbox: no registry read', async () => {
    use(NOLINK);
    db = world({ cases: [], takeAll: true });
    const a = await post(BODY);
    expect(a.status).toBe(200);
    expect(db.freeReads()).toEqual([]);
    expect(names()).toEqual(['upload']);

    use('dropbox');
    db = world({ cases: [], takeAll: true });
    const b = await post(BODY);
    expect(b.status).toBe(200);
    expect(db.freeReads()).toEqual([]);
    expect(dropboxService.uploadFile).toHaveBeenCalledTimes(1);
    expect(dropboxService.uploadFile.mock.calls[0][1].path).toBe(b.body.dropbox_path);
  });
});
