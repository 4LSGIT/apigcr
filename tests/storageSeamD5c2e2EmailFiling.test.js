// tests/storageSeamD5c2e2EmailFiling.test.js
//
/**
 * storage-seam D5c-2e-2 — the email-attachment filer on storage that hands out
 * keys (services/gcsDocumentProvider.js, unregistered today): a file's name
 * and folder are its `documents` row's, the provider moves nothing, lists
 * nothing and has no folder links.
 *
 *   - emailAttachmentFilingService: the id stamp reads the CONFIGURED source's
 *     row; refile works from the row (found by key, else by id), asks the
 *     registry for the name, never asks such storage for a folder link, and a
 *     part with no row fails alone; the default folder is aligned with the
 *     registry's folders and the firm's template subfolders; a filing result
 *     says its folder is shown in the app.
 *   - emailAttachmentCommsService.caseFolders: the picker's answer from the
 *     registry and the template, in the shape it always had.
 *   - emailAttachmentNotice: no "Dropbox" and no dead link for such a result.
 *   - documentService.moveRow / renameRow refuse a row of human-managed storage.
 *
 * The real services over a scripted database, with a stand-in provider
 * registered through the seam's own registry (documentSourceService.register +
 * _setConfigured) beside the built-in Dropbox one (over a jest-mocked
 * dropboxService). Every block is paired with the same call on Dropbox, where
 * nothing may change. The registry's reads and the registration are spied
 * here; their SQL runs on a real engine in
 * tests/storageSeamD5c2e2Refile.mysql.test.js.
 *
 *   npx jest tests/storageSeamD5c2e2EmailFiling.test.js
 */

'use strict';

process.env.APP_URL = 'https://app.test';

const mockDbx = { listing: null, calls: [] };
jest.mock('../services/dropboxService', () => ({
  _resolveCredential: jest.fn(async () => 8),
  resolveLocation: jest.fn(async () => { mockDbx.calls.push('resolveLocation'); return '/Clients/Smith, John'; }),
  createFolder: jest.fn(async (db, { path }) => ({ path, existed: false })),
  getMetadata: jest.fn(async (db, { path }) => {
    mockDbx.calls.push(['getMetadata', path]);
    return { '.tag': 'file', id: 'id:F1', name: 'a.pdf', path_display: '/Unsorted/a.pdf', path_lower: '/unsorted/a.pdf' };
  }),
  movePath: jest.fn(async (db, { fromPath, toPath, autorename }) => {
    mockDbx.calls.push(['movePath', fromPath, toPath, autorename]);
    return { metadata: { '.tag': 'file', id: 'id:F1', name: toPath.split('/').pop(), path_display: toPath, path_lower: toPath.toLowerCase() } };
  }),
  getOrCreateSharedLink: jest.fn(async (db, { path }) => { mockDbx.calls.push(['getOrCreateSharedLink', path]); return `https://dbx/sh${path}`; }),
  listFolder: jest.fn(async (db, { path, recursive }) => {
    mockDbx.calls.push(['listFolder', path, !!recursive]);
    return mockDbx.listing || { entries: [], count: 0, truncated: false };
  }),
  isPathNotFoundError: (e) => !!(e && e.notFound),
  normalizePath: (p) => p,
  joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/'),
}));
jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/taskService', () => ({ createTask: jest.fn(async () => ({ task_id: 77 })) }));
jest.mock('../services/settingsService', () => ({ ...jest.requireActual('../services/settingsService'), getSetting: jest.fn(async () => null) }));
jest.mock('../services/documentIngestService', () => ({ registerWrittenSafe: jest.fn() }));
jest.mock('../services/docsIntakeLog', () => ({ logDocsIntake: jest.fn(async () => {}) }));

const sources = require('../services/documentSourceService');
const entityFolders = require('../services/entityFolderService');
const documents = require('../services/documentService');
const ingest = require('../services/documentIngestService');
const docsLog = require('../services/docsIntakeLog');
const filing = require('../services/emailAttachmentFilingService');
const comms = require('../services/emailAttachmentCommsService');
const notice = require('../services/emailAttachmentNotice');
const attachments = require('../services/mailbox/mailAttachmentService');
const caseMatch = require('../services/emailCaseMatchService');
const placement = require('../services/filePlacementService');
const shell = require('../lib/shellLinks');

// ─────────────────────────────────────────────────────────────────────────────
// The stand-in providers
// ─────────────────────────────────────────────────────────────────────────────

const KEYED = 'keyed_2e2';
const HUMAN = 'human_2e2';        // human-managed storage that is not Dropbox
const calls = [];                 // [what, ...args] — provider calls and the registry reads, in the order they happened
const norm = (p) => { const parts = String(p == null ? '' : p).split('/').filter((s) => s !== ''); return parts.length ? `/${parts.join('/')}` : ''; };
const keyedEntry = (key, path) => ({
  '.tag': 'file', id: key, name: path == null ? null : path.slice(path.lastIndexOf('/') + 1), path_display: path, path_lower: path == null ? null : path.toLowerCase(), size: 10, mime: 'application/pdf',
});
let moveAnswer = null;            // a test's own answer to the provider's move
let moveFails = null;
sources.register(KEYED, {
  capabilities: Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false }),
  nameRules: Object.freeze({ duplicateNames: 'allowed' }),
  context: async () => ({}),
  joinPath: (...parts) => norm(parts.filter((x) => x != null && x !== '').join('/')),
  normalizePath: norm,
  isNotFound: () => false,
  async stat(db, key) { calls.push(['stat', key]); return keyedEntry(key, null); },
  async move(db, key, toPath, opts) {
    calls.push(['move', key, toPath, opts]);
    if (moveFails) throw moveFails;
    return moveAnswer || { metadata: keyedEntry(key, norm(toPath)), stored: 'unchanged' };
  },
  async ensureFolder(db, dest) { calls.push(['ensureFolder', dest.path]); return { externalId: null, path: norm(dest.path), existed: true, subfolders: [], humanLink: null }; },
  async list() { calls.push(['list']); throw Object.assign(new Error('listed from the registry'), { code: 'STORAGE_NO_LISTING' }); },
  async ensureSharedLink() { calls.push(['ensureSharedLink']); throw Object.assign(new Error('this storage has no human links'), { code: 'STORAGE_NO_HUMAN_LINK' }); },
  async resolveHumanLink() { calls.push(['resolveHumanLink']); throw Object.assign(new Error('this storage has no human links'), { code: 'STORAGE_NO_HUMAN_LINK' }); },
});
sources.register(HUMAN, { capabilities: Object.freeze({ humanManaged: true, humanLink: true }) });
const names = () => calls.map((c) => c[0]);

// ─────────────────────────────────────────────────────────────────────────────
// A scripted database
// ─────────────────────────────────────────────────────────────────────────────

const CASE = 'hjSFMabb';
const CASE_PATH = '/Cases/Kept';
const DEST = `${CASE_PATH}/Client Uploads/Emailed 261105`;
const KEY = 'doc/00000000-0000-4000-8000-000000000001';
const LINK = 'https://www.dropbox.com/scl/fo/LINKED01?dl=0';

function world({ bindings = {}, filings = [], caseRow = {}, contact = { contact_name: 'Jane Doe', contact_lfm_name: 'Doe, Jane' }, tree, casesFail = false } = {}) {
  const rows = new Map(Object.entries(bindings));
  const log = [];
  const updates = [];
  const db = {
    log, updates,
    query: jest.fn(async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      log.push({ sql: s, params });
      if (/^SELECT case_id, case_number, case_number_full, case_type, case_stage, case_status, pipeline_phase FROM cases WHERE case_id = \? LIMIT 1$/.test(s)) {
        return [[{ case_id: CASE, case_number: '', case_number_full: '', case_type: 'Bankruptcy', case_stage: 'Open', ...caseRow }], []];
      }
      if (/^SELECT case_id, case_type, case_subtype, case_number, case_number_full FROM cases WHERE case_id = \? LIMIT 1$/.test(s)) {
        if (casesFail) throw new Error('the database is away');
        return [caseRow === null ? [] : [{ case_id: CASE, case_type: 'Bankruptcy', case_subtype: 'Ch 7', case_number: '', case_number_full: '', ...caseRow }], []];
      }
      if (/^SELECT c\.contact_name, c\.contact_lfm_name FROM case_relate cr JOIN contacts c ON c\.contact_id = cr\.case_relate_client_id WHERE cr\.case_relate_case_id = \? ORDER BY \(cr\.case_relate_type = 'Primary'\) DESC, cr\.case_relate_client_id ASC LIMIT 1$/.test(s)) {
        return [contact ? [contact] : [], []];
      }
      if (/^SELECT `value` FROM app_settings WHERE `key` = 'storage_folders' LIMIT 1$/.test(s)) return [tree === undefined ? [] : [{ value: typeof tree === 'string' ? tree : JSON.stringify(tree) }], []];
      if (/^SELECT case_id FROM cases WHERE case_id = \? LIMIT 1$/.test(s)) return [[{ case_id: String(params[0]) }], []];
      if (/^SELECT \* FROM mail_attachment_filings WHERE mail_message_id = \? AND status = 'filed' ORDER BY id ASC$/.test(s)) return [filings, []];
      if (/^SELECT .* FROM mail_messages WHERE id = \? LIMIT 1$/.test(s)) return [[], []];
      if (/^SELECT (\*|external_id, path_lower, path_display, human_link|path_lower, resolve_error) FROM entity_folders WHERE entity_kind = \? AND entity_id = \? AND source = \? LIMIT 1$/.test(s)) {
        const r = rows.get(`${params[0]}:${params[1]}:${params[2]}`);
        return [r ? [r] : [], []];
      }
      if (/^UPDATE mail_attachment_filings/.test(s)) { updates.push({ sql: s, params }); return [{ affectedRows: 1 }, []]; }
      if (/^INSERT IGNORE INTO mail_attachment_filings/.test(s)) return [{ affectedRows: 1, insertId: 31 }, []];
      if (/^SELECT cl\.id AS list_id/.test(s)) return [[], []];
      throw new Error(`world: unhandled SQL: ${s}`);
    }),
  };
  return db;
}
const pathRow = (display, extra = {}) => ({ external_id: null, path_lower: display.toLowerCase(), path_display: display, human_link: null, resolve_error: null, ...extra });
const keyedCase = { [`case:${CASE}:${KEYED}`]: pathRow(CASE_PATH) };
const dropboxCase = { [`case:${CASE}:dropbox`]: pathRow('/Clients/Smith, John', { human_link: LINK }) };
const docRow = (over = {}) => {
  const path = over.path === undefined ? '/Unsorted/Emailed 261105 - Doe/a.pdf' : over.path;
  return { id: 909, source: KEYED, external_id: KEY, name: path == null ? null : path.split('/').pop(), path, path_lower: path == null ? null : path.toLowerCase(), status: 'active', pending_delete_at: null, ...over };
};
const filedRow = (over = {}) => ({
  id: 31, mail_message_id: 501, part: '1', status: 'filed', filename: 'a.pdf', dropbox_path: '/Unsorted/Emailed 261105 - Doe/a.pdf', dropbox_id: KEY, document_id: 909,
  link_type: 'contact', link_id: '502', placement: 'unsorted', filed_at: new Date('2026-11-05T20:00:00Z'), ...over,
});

/** The registry's reads, spied on the real module: each answers from what the test hands it. */
function registry({ byKey = {}, byId = {}, free, listing, listFails } = {}) {
  jest.spyOn(documents, 'getByExternal').mockImplementation(async (db, source, key) => { calls.push(['getByExternal', source, key]); return byKey[`${source}:${key}`] || null; });
  jest.spyOn(documents, 'getById').mockImplementation(async (db, id) => { calls.push(['getById', id]); return byId[id] || null; });
  jest.spyOn(documents, 'freeLogicalPath').mockImplementation(async (db, source, path, name, o) => {
    calls.push(['freeLogicalPath', source, path, name, o]);
    if (free instanceof Error) throw free;
    return free || { path, name };
  });
  jest.spyOn(documents, 'reconcilePathLinks').mockImplementation(async (db, id, keep) => { calls.push(['reconcilePathLinks', id, keep]); return 0; });
  jest.spyOn(documents, 'listFolder').mockImplementation(async (db, source, folder, o) => {
    calls.push(['listFolder', source, folder, o]);
    if (listFails) throw listFails;
    return listing || { entries: [], count: 0, truncated: false };
  });
}
const folderEntry = (path) => ({ '.tag': 'folder', name: path.split('/').pop(), path_display: path, path_lower: path.toLowerCase() });
const fileEntry = (path) => ({ '.tag': 'file', id: 'doc/x', name: path.split('/').pop(), path_display: path, path_lower: path.toLowerCase() });

const use = (source) => { expect(sources._setConfigured(source)).toBe(true); };
let warnSpy;
function quiet() {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
}
/** Drop a test's registry spies so it can script the registry again. */
function again() { jest.restoreAllMocks(); quiet(); }
beforeEach(() => {
  calls.length = 0; mockDbx.calls.length = 0; mockDbx.listing = null; moveAnswer = null; moveFails = null;
  jest.clearAllMocks();
  ingest.registerWrittenSafe.mockImplementation(async (db, o) => { calls.push(['registerWrittenSafe', o]); return { ok: true, document: { id: 909 }, links: [] }; });
  quiet();
});
afterEach(() => { sources._setConfigured('dropbox'); jest.restoreAllMocks(); });

const refile = (db, over = {}) => filing.refileMessageAttachments(db, { mailMessageId: 501, caseId: CASE, ...over });

// ─────────────────────────────────────────────────────────────────────────────
// The id stamp
// ─────────────────────────────────────────────────────────────────────────────

describe('the id stamp', () => {
  const STAMP = "UPDATE mail_attachment_filings f JOIN documents d ON d.id = f.document_id SET f.dropbox_id = d.external_id WHERE f.mail_message_id = ? AND f.status = 'filed' AND f.dropbox_id IS NULL AND d.source = ?";

  test('it joins the row of the CONFIGURED source — the keyed one\'s, and on Dropbox the Dropbox one\'s as before', async () => {
    use(KEYED);
    const db = world();
    await filing.stampDropboxIds(db, 501);
    expect(db.updates).toEqual([{ sql: STAMP, params: [501, KEYED] }]);

    use('dropbox');
    const dbx = world();
    await filing.stampDropboxIds(dbx, 501);
    expect(dbx.updates).toEqual([{ sql: STAMP, params: [501, 'dropbox'] }]);
  });

  test('a failed stamp is a warning, never the filing\'s failure', async () => {
    use(KEYED);
    const db = { query: jest.fn(async () => { throw new Error('the database is away'); }) };
    await expect(filing.stampDropboxIds(db, 501)).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/id stamp failed for message 501: the database is away/));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// refile
// ─────────────────────────────────────────────────────────────────────────────

describe('refileMessageAttachments on storage that hands out keys', () => {
  beforeEach(() => use(KEYED));

  test('the row names the file; the registry gives the name; the provider\'s move answers the entry that is registered; the filing row follows', async () => {
    registry({ byKey: { [`${KEYED}:${KEY}`]: docRow() } });
    const db = world({ bindings: keyedCase, filings: [filedRow()] });
    const out = await refile(db, { filedBy: 9 });

    const to = `${DEST}/a.pdf`;
    expect(calls).toEqual([
      ['listFolder', KEYED, CASE_PATH, { recursive: true, limit: 4000 }],
      ['ensureFolder', DEST],
      ['getByExternal', KEYED, KEY],
      ['freeLogicalPath', KEYED, to, 'a.pdf', { exceptExternalId: KEY }],
      ['move', KEY, to, { credentialId: undefined }],
      ['registerWrittenSafe', { entry: keyedEntry(KEY, to), links: [{ type: 'case', id: CASE }], createdBy: 9, eventSource: 'email_attachment', credentialId: undefined, atomic: true }],
      ['reconcilePathLinks', 909, CASE],
    ]);
    expect(out).toEqual({
      case_id: CASE, placement: 'case', folder_path: DEST, folder_link: null,
      moved: [{ part: '1', filename: 'a.pdf', path: to }], already_there: [], failed: [], warnings: [],
    });
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0].params).toEqual([CASE, 'case', to, KEY, 909, 9, 31]);
    expect(docsLog.logDocsIntake).toHaveBeenCalledWith(db, expect.objectContaining({ action: 'email_refiled', caseId: CASE, files: [{ name: 'a.pdf', path: to }], folderPath: DEST }));
  });

  test('the name the registry gives is the one moved to and recorded, and the file keeps the ROW\'s name — not the filing row\'s', async () => {
    registry({ byKey: { [`${KEYED}:${KEY}`]: docRow({ path: '/Unsorted/x/Renamed since.pdf' }) }, free: { path: `${DEST}/Renamed since (1).pdf`, name: 'Renamed since (1).pdf' } });
    const db = world({ bindings: keyedCase, filings: [filedRow()] });
    const out = await refile(db);
    expect(calls.find((c) => c[0] === 'freeLogicalPath')).toEqual(['freeLogicalPath', KEYED, `${DEST}/Renamed since.pdf`, 'Renamed since.pdf', { exceptExternalId: KEY }]);
    expect(calls.find((c) => c[0] === 'move').slice(1, 3)).toEqual([KEY, `${DEST}/Renamed since (1).pdf`]);
    expect(out.moved).toEqual([{ part: '1', filename: 'a.pdf', path: `${DEST}/Renamed since (1).pdf` }]);
    expect(db.updates[0].params[2]).toBe(`${DEST}/Renamed since (1).pdf`);
  });

  test('already there is the row\'s folder, letter case aside: the object is checked, nothing moves, no name is asked, the case is linked from the row\'s place', async () => {
    const at = '/CASES/kept/Client Uploads/EMAILED 261105/a.pdf';
    registry({ byKey: { [`${KEYED}:${KEY}`]: docRow({ path: at }) } });
    const db = world({ bindings: keyedCase, filings: [filedRow()] });
    const out = await refile(db);
    // the links are reconciled for a file already there too: a try that moved the row and stopped leaves them to this one
    expect(names()).toEqual(['listFolder', 'ensureFolder', 'getByExternal', 'stat', 'registerWrittenSafe', 'reconcilePathLinks']);
    expect(calls.find((c) => c[0] === 'reconcilePathLinks')).toEqual(['reconcilePathLinks', 909, CASE]);
    expect(calls.find((c) => c[0] === 'registerWrittenSafe')[1].atomic).toBe(true);
    expect(calls.find((c) => c[0] === 'stat')).toEqual(['stat', KEY]);
    expect(calls.find((c) => c[0] === 'registerWrittenSafe')[1].entry).toEqual({ ...keyedEntry(KEY, null), id: KEY, name: 'a.pdf', path_display: at, path_lower: at.toLowerCase() });
    expect(out).toMatchObject({ moved: [], already_there: [{ part: '1', filename: 'a.pdf', path: at }], failed: [] });
    expect(db.updates[0].params).toEqual([CASE, 'case', at, KEY, 909, null, 31]);
    expect(docsLog.logDocsIntake).not.toHaveBeenCalled();
  });

  test('a filing row with no key is found by its document id — only a row of THIS storage', async () => {
    registry({ byId: { 909: docRow() } });
    const db = world({ bindings: keyedCase, filings: [filedRow({ dropbox_id: null })] });
    const out = await refile(db);
    expect(names()).toEqual(['listFolder', 'ensureFolder', 'getById', 'freeLogicalPath', 'move', 'registerWrittenSafe', 'reconcilePathLinks']);
    expect(calls.find((c) => c[0] === 'getById')).toEqual(['getById', 909]);
    expect(out.moved).toHaveLength(1);
    expect(db.updates[0].params[3]).toBe(KEY);

    calls.length = 0;
    again();
    registry({ byId: { 909: docRow({ source: 'dropbox', external_id: 'id:DBX1' }) } });
    const other = world({ bindings: keyedCase, filings: [filedRow({ dropbox_id: null })] });
    expect((await refile(other)).failed).toEqual([{ part: '1', filename: 'a.pdf', error: 'no document record was found for it (no storage key and no row)' }]);
    expect(other.updates).toEqual([]);
  });

  test.each([
    ['no key and no row', filedRow({ dropbox_id: null, document_id: null, dropbox_path: null }), {}, 'no document record was found for it (no storage key and no row)'],
    ['a key no row holds', filedRow({ document_id: null }), {}, 'no document record was found for it (no storage key and no row)'],
    ['a deleted row', filedRow(), { byKey: { [`${KEYED}:${KEY}`]: docRow({ status: 'deleted' }) } }, 'it is no longer among the firm\'s documents'],
    ['a missing row', filedRow(), { byKey: { [`${KEYED}:${KEY}`]: docRow({ status: 'missing' }) } }, 'it is no longer among the firm\'s documents'],
    ['a row waiting out a delete', filedRow(), { byKey: { [`${KEYED}:${KEY}`]: docRow({ pending_delete_at: new Date() }) } }, 'it is no longer among the firm\'s documents'],
    ['a row with no path', filedRow(), { byKey: { [`${KEYED}:${KEY}`]: docRow({ path: null, name: 'a.pdf' }) } }, 'its document record has no name or folder'],
    ['a row with no name', filedRow(), { byKey: { [`${KEYED}:${KEY}`]: docRow({ name: null }) } }, 'its document record has no name or folder'],
    ['no free name', filedRow(), { byKey: { [`${KEYED}:${KEY}`]: docRow() }, free: Object.assign(new Error('too many documents named "a.pdf" in this folder'), { status: 409 }) }, 'too many documents named "a.pdf" in this folder'],
  ])('%s: the part fails with its reason — nothing moved, nothing registered, the filing row untouched, and the call does not throw', async (what, row, reg, error) => {
    registry(reg);
    const db = world({ bindings: keyedCase, filings: [row] });
    const out = await refile(db);
    expect(out.failed).toEqual([{ part: '1', filename: row.dropbox_path ? 'a.pdf' : row.filename, error }]);
    expect(out.moved).toEqual([]);
    expect(names()).not.toContain('move');
    expect(names()).not.toContain('stat');
    expect(names()).not.toContain('registerWrittenSafe');
    expect(db.updates).toEqual([]);
  });

  test('a move the provider refuses, an answer with no place, and a registration that fails: the part failed and the filing row keeps saying where the file is', async () => {
    registry({ byKey: { [`${KEYED}:${KEY}`]: docRow() } });
    moveFails = Object.assign(new Error('No such object: ' + KEY), { status: 404 });
    let db = world({ bindings: keyedCase, filings: [filedRow()] });
    expect((await refile(db)).failed).toEqual([{ part: '1', filename: 'a.pdf', error: `No such object: ${KEY}` }]);
    expect(db.updates).toEqual([]);
    expect(names()).not.toContain('registerWrittenSafe');

    moveFails = null;
    for (const answer of [null, {}, { metadata: keyedEntry(KEY, null) }, { metadata: { ...keyedEntry(KEY, `${DEST}/a.pdf`), name: '' } }]) {
      calls.length = 0;
      moveAnswer = answer || { stored: 'unchanged' };
      db = world({ bindings: keyedCase, filings: [filedRow()] });
      expect((await refile(db)).failed).toEqual([{ part: '1', filename: 'a.pdf', error: 'the storage did not answer where the file is now' }]);
      expect(names()).not.toContain('registerWrittenSafe');
      expect(db.updates).toEqual([]);
    }

    moveAnswer = null;
    calls.length = 0;
    ingest.registerWrittenSafe.mockImplementation(async () => ({ ok: false, error: 'Deadlock found' }));
    db = world({ bindings: keyedCase, filings: [filedRow()] });
    const out = await refile(db);
    expect(out.failed).toEqual([{ part: '1', filename: 'a.pdf', error: 'its document record could not be moved: Deadlock found' }]);
    expect(out.moved).toEqual([]);
    expect(db.updates).toEqual([]);
    expect(names()).not.toContain('reconcilePathLinks');
  });

  test('one part failing leaves the others to move', async () => {
    const K2 = 'doc/00000000-0000-4000-8000-000000000002';
    registry({ byKey: { [`${KEYED}:${K2}`]: docRow({ id: 910, external_id: K2, path: '/Unsorted/x/b.pdf' }) } });
    const db = world({ bindings: keyedCase, filings: [filedRow(), filedRow({ id: 32, part: '2', dropbox_id: K2, document_id: 910, dropbox_path: '/Unsorted/x/b.pdf' })] });
    const out = await refile(db);
    expect(out.failed.map((f) => f.part)).toEqual(['1']);
    expect(out.moved).toEqual([{ part: '2', filename: 'b.pdf', path: `${DEST}/b.pdf` }]);
    expect(db.updates.map((u) => u.params[6])).toEqual([32]);
  });

  test('the links to the folder it left: taken back for the case it is now in, which is kept in the unsorted folder too; a failure there is a warning and the part still moved', async () => {
    registry({ byKey: { [`${KEYED}:${KEY}`]: docRow() } });
    // no binding and no way to make a folder: the ladder's unsorted rung
    jest.spyOn(require('../services/caseService'), 'ensureCaseDropboxFolder').mockRejectedValue(new Error('no folder template'));
    const db = world({ bindings: {}, filings: [filedRow()] });
    const out = await refile(db);
    expect(out.placement).toBe('unsorted');
    expect(out.moved).toHaveLength(1);
    expect(calls.find((c) => c[0] === 'reconcilePathLinks')).toEqual(['reconcilePathLinks', 909, CASE]);

    documents.reconcilePathLinks.mockImplementation(async () => { throw new Error('Lock wait timeout'); });
    const again = world({ bindings: keyedCase, filings: [filedRow()] });
    const second = await refile(again);
    expect(second.moved).toHaveLength(1);
    expect(second.failed).toEqual([]);
    expect(again.updates).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/links to its old folder were not cleared \(Lock wait timeout\)/));
  });

  test('no folder link is asked of storage that has none — also when nothing moved', async () => {
    registry({});
    const db = world({ bindings: keyedCase, filings: [filedRow({ dropbox_id: null, document_id: null })] });
    const out = await refile(db);
    expect(out.folder_link).toBeNull();
    expect(out.warnings).toEqual([]);
    expect(names()).not.toContain('ensureSharedLink');
    expect(names()).not.toContain('resolveHumanLink');
    expect(names()).not.toContain('list');
  });
});

describe('refileMessageAttachments on Dropbox — as it was', () => {
  test('the file is found by its handle in Dropbox, moved with autorename, registered from the answer, and the folder link is made; the registry is asked nothing', async () => {
    use('dropbox');
    registry({ byKey: { [`dropbox:id:F1`]: docRow({ source: 'dropbox' }) } });
    const db = world({ bindings: dropboxCase, filings: [filedRow({ dropbox_id: 'id:F1' })] });
    const out = await refile(db, { filedBy: 9 });
    const folder = '/Clients/Smith, John/Client Uploads/Emailed 261105';
    expect(mockDbx.calls).toEqual([
      'resolveLocation', ['listFolder', '/Clients/Smith, John', false],
      'resolveLocation',
      ['getMetadata', 'id:F1'],
      ['movePath', 'id:F1', `${folder}/a.pdf`, true],
      ['getOrCreateSharedLink', folder],
    ]);
    expect(names()).toEqual(['registerWrittenSafe']);
    expect(calls[0][1]).not.toHaveProperty('atomic');
    expect(out).toEqual({
      case_id: CASE, placement: 'case', folder_path: folder, folder_link: `https://dbx/sh${folder}`,
      moved: [{ part: '1', filename: 'a.pdf', path: `${folder}/a.pdf` }], already_there: [], failed: [], warnings: [],
    });
    expect(db.updates[0].params).toEqual([CASE, 'case', `${folder}/a.pdf`, 'id:F1', 909, 9, 31]);
  });

  test('a row with no handle keeps its own words, and a failed registration is still a moved file there (the sync finds it)', async () => {
    use('dropbox');
    registry({});
    const db = world({ bindings: dropboxCase, filings: [filedRow({ dropbox_id: null, dropbox_path: null })] });
    expect((await refile(db)).failed).toEqual([{ part: '1', filename: 'a.pdf', error: 'no Dropbox path or id recorded' }]);

    ingest.registerWrittenSafe.mockImplementation(async () => ({ ok: false, error: 'Deadlock found' }));
    const second = world({ bindings: dropboxCase, filings: [filedRow({ dropbox_id: 'id:F1' })] });
    const out = await refile(second);
    expect(out.moved).toHaveLength(1);
    expect(out.failed).toEqual([]);
    expect(second.updates[0].params[4]).toBeNull();
    expect(names()).toEqual([]);
  });

  test('a question about the storage that throws does not lose the refile: it runs as on storage with human links, and the link that cannot be asked for is a warning', async () => {
    use('dropbox');
    registry({});
    jest.spyOn(sources, 'duplicateNamesAllowed').mockImplementation(() => { throw new Error('no provider'); });
    // the placement ladder asks too (not this module's): the question fails only once the part is registered
    jest.spyOn(entityFolders, 'noHumanLink').mockImplementation(() => {
      if (names().includes('registerWrittenSafe')) throw new Error('no provider');
      return false;
    });
    const db = world({ bindings: dropboxCase, filings: [filedRow({ dropbox_id: 'id:F1' })] });
    const out = await refile(db);
    expect(out.moved).toHaveLength(1);
    expect(out.failed).toEqual([]);
    expect(out.folder_link).toBeNull();
    expect(out.warnings).toEqual([expect.stringMatching(/^Could not make a link to .*: no provider$/)]);
    expect(mockDbx.calls).toContainEqual(['movePath', 'id:F1', '/Clients/Smith, John/Client Uploads/Emailed 261105/a.pdf', true]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/the storage's name rules were not read \(no provider\)/));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The case folder's folders: the registry and the firm's template
// ─────────────────────────────────────────────────────────────────────────────

describe('templateSubfolders', () => {
  const tree = (c) => ({ case: c, contact: null });

  test('the stage is the docket number\'s; the names are the firm\'s templates with the case\'s values, each segment\'s end trimmed', async () => {
    const t = tree({
      potential: { default: '/x', subfolders: [' Client Uploads', 'Intake - {{lfm_name}} - {{case_id}}'] },
      active: { default: '/x', subfolders: ['Docket - {{contact_name}} - {{case_subtype}} - {{case_number}}', 'Drafts - {{contact_name}}/{{number}} {{case_type_full}}', 'Odd {{nope}}'] },
    });
    expect(await filing.templateSubfolders(world({ tree: t }), CASE)).toEqual([' Client Uploads', 'Intake - Doe, Jane - hjSFMabb']);
    const active = world({ tree: t, caseRow: { case_number: '26-40001', case_number_full: '' }, contact: { contact_name: 'Legacy Properties, Inc.', contact_lfm_name: 'x' } });
    expect(await filing.templateSubfolders(active, CASE)).toEqual([
      'Docket - Legacy Properties, Inc. - Ch 7 - 26-40001', 'Drafts - Legacy Properties, Inc/26-40001 Bankruptcy: Ch 7', 'Odd {{nope}}',
    ]);
    const full = world({ tree: t, caseRow: { case_number: '26-40001', case_number_full: '26-40001-abc' } });
    expect((await filing.templateSubfolders(full, CASE))[1]).toBe('Drafts - Jane Doe/26-40001-abc Bankruptcy: Ch 7');
  });

  test('no row, or a stage with no list: the code default for the tenant; no contact: "Unknown"; a blank type: "Other"', async () => {
    expect(await filing.templateSubfolders(world(), CASE)).toEqual(['Client Uploads']);
    const active = world({ caseRow: { case_number_full: '26-40001-abc', case_type: '', case_subtype: '' }, contact: null });
    expect(await filing.templateSubfolders(active, CASE)).toEqual(['Docket - Unknown -  -', 'Drafts - Unknown', 'Client Docs - Unknown', 'Correspondence - Unknown']);
    expect(await filing.templateSubfolders(world({ tree: tree({ potential: { default: '/x', subfolders: ['{{case_type}} files'] } }), caseRow: { case_type: '' } }), CASE)).toEqual(['Other files']);
    // no docket number: {{number}} is the case id; no contact: both names read "Unknown"
    expect(await filing.templateSubfolders(world({ tree: tree({ potential: { default: '/x', subfolders: ['{{number}} - {{lfm_name}} - {{contact_name}}'] } }), contact: null }), CASE))
      .toEqual([`${CASE} - Unknown - Unknown`]);
    const dated = await filing.templateSubfolders(world({ tree: tree({ potential: { default: '/x', subfolders: ['Scans {{date}}'] } }) }), CASE);
    expect(dated).toEqual([expect.stringMatching(/^Scans 20\d\d-[01]\d-[0-3]\d$/)]);
  });

  test('a template naming {{contact_folder}}, a non-string, an empty name and a repeat are left out; an empty list is an empty answer', async () => {
    const t = tree({ potential: { default: '/x', subfolders: ['{{contact_folder}}/Docs', 7, null, '', '/', 'A', 'A', 'B. /'] } });
    expect(await filing.templateSubfolders(world({ tree: t }), CASE)).toEqual(['A', 'B']);
    expect(await filing.templateSubfolders(world({ tree: tree({ potential: { default: '/x', subfolders: [] } }) }), CASE)).toEqual([]);
  });

  test('a case that is not there, or a read that fails: an empty answer and a warning, never a throw', async () => {
    expect(await filing.templateSubfolders(world({ caseRow: null }), CASE)).toEqual([]);
    expect(await filing.templateSubfolders(world({ casesFail: true }), CASE)).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/subfolders were not read \(the database is away\)/));
  });
});

describe('registryCaseFolders', () => {
  test('folders only, relative to the case folder, the registry\'s spelling first, the template\'s names and their parents added, one per lower-case path', async () => {
    use(KEYED);
    registry({ listing: {
      entries: [
        folderEntry(`${CASE_PATH}/ client uploads`), folderEntry(`${CASE_PATH}/ client uploads/Emailed 261105`), folderEntry(`${CASE_PATH}/court`),
        fileEntry(`${CASE_PATH}/loose.pdf`), folderEntry('/Cases/Kept other/x'), folderEntry(CASE_PATH), null,
        { '.tag': 'folder', name: 'İ', path_display: `${CASE_PATH}/İstanbul`, path_lower: `${CASE_PATH}/i̇stanbul`.toLowerCase() },
      ], truncated: true,
    } });
    const db = world({ tree: { case: { potential: { default: '/x', subfolders: ['Court', 'Drafts/Old/2025', ' CLIENT UPLOADS'] } }, contact: null } });
    const out = await filing.registryCaseFolders(db, CASE, `${CASE_PATH}//`);
    expect(calls[0]).toEqual(['listFolder', KEYED, CASE_PATH, { recursive: true, limit: 4000 }]);
    expect(out).toEqual({
      folders: [' client uploads', ' client uploads/Emailed 261105', 'court', 'i̇stanbul', 'Drafts', 'Drafts/Old', 'Drafts/Old/2025'],
      truncated: true,
    });
  });

  test('a registry read that fails is the caller\'s to judge', async () => {
    use(KEYED);
    registry({ listFails: new Error('the database is away') });
    await expect(filing.registryCaseFolders(world(), CASE, CASE_PATH)).rejects.toThrow('the database is away');
  });
});

describe('alignCaseFolder', () => {
  const listing = { entries: [folderEntry(`${CASE_PATH}/ client uploads`), folderEntry(`${CASE_PATH}/ client uploads/EMAILED 261105`), folderEntry(`${CASE_PATH}/Court`)], truncated: false };

  test('a case bound by its path: each level against the registry\'s and the template\'s names — exact first, else edges and letter case aside; no match is kept as written', async () => {
    use(KEYED);
    registry({ listing });
    const db = world({ bindings: keyedCase, tree: { case: { potential: { default: '/x', subfolders: ['Drafts - {{contact_name}}', 'court '] } }, contact: null } });
    expect(await filing.alignCaseFolder(db, CASE, 'Client Uploads/Emailed 261105')).toBe(' client uploads/EMAILED 261105');
    expect(await filing.alignCaseFolder(db, CASE, 'Client Uploads/Emailed 261106')).toBe(' client uploads/Emailed 261106');
    expect(await filing.alignCaseFolder(db, CASE, 'COURT/Client Uploads')).toBe('Court/Client Uploads');
    expect(await filing.alignCaseFolder(db, CASE, 'drafts - jane doe')).toBe('Drafts - Jane Doe');
    expect(await filing.alignCaseFolder(db, CASE, ' COURT /x')).toBe('Court/x');   // the wanted name's own edges are trimmed too
    expect(await filing.alignCaseFolder(db, CASE, 'New/Emailed 261105')).toBe('New/Emailed 261105');
    expect(names().filter((n) => n !== 'listFolder')).toEqual([]);
    expect(mockDbx.calls).toEqual([]);
  });

  test('an exact name wins over an earlier one that only resembles it; a child is found under its parent whatever case the parent is spelled in', async () => {
    use(KEYED);
    registry({ listing: { entries: [folderEntry(`${CASE_PATH}/ docs`), folderEntry(`${CASE_PATH}/Docs`), folderEntry(`${CASE_PATH}/DOCS/Inner`), folderEntry(`${CASE_PATH}/ docs/Other`)], truncated: false } });
    const db = world({ bindings: keyedCase, tree: { case: { potential: { default: '/x', subfolders: [] } }, contact: null } });
    expect(await filing.alignCaseFolder(db, CASE, 'Docs/inner')).toBe('Docs/Inner');
    expect(await filing.alignCaseFolder(db, CASE, 'DoCs')).toBe(' docs');
    expect(await filing.alignCaseFolder(db, CASE, 'DoCs/inner')).toBe(' docs/inner');   // Inner is under Docs, not under " docs"
    expect(await filing.alignCaseFolder(db, CASE, 'Docs/other')).toBe('Docs/other');
  });

  test('a case with no folder, a path-less row, or a registry that cannot be read: the folder as written', async () => {
    use(KEYED);
    registry({ listing });
    expect(await filing.alignCaseFolder(world({ bindings: {} }), CASE, 'Client Uploads/x')).toBe('Client Uploads/x');
    expect(await filing.alignCaseFolder(world({ bindings: { [`case:${CASE}:${KEYED}`]: { external_id: null, path_lower: null, path_display: null, human_link: null, resolve_error: 'x' } } }), CASE, 'Client Uploads/x')).toBe('Client Uploads/x');
    expect(names()).toEqual([]);
    again();
    registry({ listFails: new Error('the database is away') });
    expect(await filing.alignCaseFolder(world({ bindings: keyedCase }), CASE, 'Client Uploads/x')).toBe('Client Uploads/x');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/folder names not compared \(the database is away\)/));
  });

  test('on Dropbox the folder is listed in Dropbox, level by level, and the registry is not read; a path with no link there is not a folder', async () => {
    use('dropbox');
    registry({ listing });
    mockDbx.listing = { entries: [{ '.tag': 'folder', name: ' Client Uploads' }], truncated: false };
    expect(await filing.alignCaseFolder(world({ bindings: dropboxCase }), CASE, 'client uploads/Emailed 261105')).toBe(' Client Uploads/Emailed 261105');
    expect(mockDbx.calls).toEqual(['resolveLocation', ['listFolder', '/Clients/Smith, John', false], ['listFolder', '/Clients/Smith, John/ Client Uploads', false]]);
    expect(names()).toEqual([]);
    mockDbx.calls.length = 0;
    expect(await filing.alignCaseFolder(world({ bindings: { [`case:${CASE}:dropbox`]: pathRow('/Old/Never Linked') } }), CASE, 'client uploads')).toBe('client uploads');
    expect(mockDbx.calls).toEqual([]);
    expect(names()).toEqual([]);
  });
});

describe('caseFolders — the Comms folder picker', () => {
  test('a case bound by its path: the registry\'s folders and the template\'s, at most four levels, sorted without regard to case, no provider call', async () => {
    use(KEYED);
    registry({ listing: { entries: [
      folderEntry(`${CASE_PATH}/court`), folderEntry(`${CASE_PATH}/court/a/b/c`), folderEntry(`${CASE_PATH}/court/a/b/c/d`),
      folderEntry(`${CASE_PATH}/ Client Uploads`), fileEntry(`${CASE_PATH}/x.pdf`),
    ], truncated: false } });
    const db = world({ bindings: keyedCase, tree: { case: { potential: { default: '/x', subfolders: ['Billing', 'COURT', 'apple'] } }, contact: null } });
    expect(await comms.caseFolders(db, 9, { case_id: CASE })).toEqual({
      case_id: CASE, folders: [' Client Uploads', 'apple', 'Billing', 'court', 'court/a/b/c'], truncated: false, reason: null,
    });
    expect(names()).toEqual(['listFolder']);
    expect(mockDbx.calls).toEqual([]);
  });

  test('a registry answer that was cut short says so; more than the picker shows is cut and says so', async () => {
    use(KEYED);
    registry({ listing: { entries: [folderEntry(`${CASE_PATH}/a`)], truncated: true } });
    const none = { case: { potential: { default: '/x', subfolders: [] } }, contact: null };
    expect(await comms.caseFolders(world({ bindings: keyedCase, tree: none }), 9, { case_id: CASE })).toMatchObject({ folders: ['a'], truncated: true, reason: null });

    again();
    registry({ listing: { entries: Array.from({ length: 401 }, (_, i) => folderEntry(`${CASE_PATH}/f${String(i).padStart(3, '0')}`)), truncated: false } });
    const many = await comms.caseFolders(world({ bindings: keyedCase, tree: none }), 9, { case_id: CASE });
    expect(many.folders).toHaveLength(400);
    expect(many.folders[399]).toBe('f399');
    expect(many.truncated).toBe(true);
  });

  test('no binding: no_case_folder, nothing read; a registry that cannot be read: unavailable with its reason', async () => {
    use(KEYED);
    registry({});
    expect(await comms.caseFolders(world({ bindings: {} }), 9, { case_id: CASE })).toEqual({ case_id: CASE, folders: [], truncated: false, reason: 'no_case_folder' });
    expect(names()).toEqual([]);
    again();
    registry({ listFails: new Error('the database is away') });
    expect(await comms.caseFolders(world({ bindings: keyedCase }), 9, { case_id: CASE })).toEqual({ case_id: CASE, folders: [], truncated: false, reason: 'unavailable', error: 'the database is away' });
  });

  test('on Dropbox: one recursive listing of the linked folder, as before; a never-linked row is no folder', async () => {
    use('dropbox');
    registry({});
    mockDbx.listing = { entries: [{ '.tag': 'folder', path_lower: '/clients/smith, john/ client uploads', path_display: '/Clients/Smith, John/ Client Uploads' }], truncated: false };
    expect(await comms.caseFolders(world({ bindings: dropboxCase }), 9, { case_id: CASE })).toEqual({ case_id: CASE, folders: [' Client Uploads'], truncated: false, reason: null });
    expect(mockDbx.calls).toEqual(['resolveLocation', ['listFolder', '/Clients/Smith, John', true]]);
    expect(await comms.caseFolders(world({ bindings: { [`case:${CASE}:dropbox`]: pathRow('/Old/Never Linked') } }), 9, { case_id: CASE })).toMatchObject({ reason: 'no_case_folder', folders: [] });
    expect(names()).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A filing's result, and its notice
// ─────────────────────────────────────────────────────────────────────────────

describe('fileMessageAttachments', () => {
  const msg = {
    id: 501, mailbox_id: 2, from_addr: 'Jane Doe <jane@x.test>', to_addrs: 'docs@firm.test', subject: 'my docs', date: new Date('2026-11-05T20:00:00Z'),
    body_text: 'here they are', body_html: null, attachments: [{ part: '1', filename: 'a.pdf', mime: 'application/pdf', size: 4000 }],
  };
  function wire(folder) {
    jest.spyOn(attachments, 'resolveMessage').mockResolvedValue(msg);
    jest.spyOn(attachments, 'fetchPartBuffer').mockResolvedValue({ buffer: Buffer.from('bytes') });
    jest.spyOn(caseMatch, 'matchCase').mockResolvedValue({ case_id: null, method: null, flag: null, reason: null, contact: null, candidates: [] });
    jest.spyOn(placement, 'placeAndRegister').mockImplementation(async (db, o) => ({
      path: `${folder}/${o.subfolder}/${o.fileName}`, file_name: o.fileName, placement: 'case', warnings: [], document_id: 909,
    }));
  }

  test('on storage without human links: no folder link is asked; the result says its folder is in the app, links the case\'s Documents tab and each file by its document id; the notice names no Dropbox', async () => {
    use(KEYED);
    registry({});
    wire(CASE_PATH);
    const db = world({ bindings: keyedCase });
    const out = await filing.fileMessageAttachments(db, { ref: { mail_message_id: 501 }, target: 'case', caseId: CASE });
    expect(names()).not.toContain('ensureSharedLink');
    expect(out.folder_path).toBe(DEST);
    expect(out.folder_link).toBeNull();
    expect(out.folder_in_app).toBe(true);
    expect(out.documents_link).toBe(shell.caseLink('https://app.test', CASE, 'documents'));
    expect(out.documents_link).toBe(`https://app.test/?files=c${CASE}~documents&open=file:0`);
    expect(out.files).toEqual([{ part: '1', filename: 'a.pdf', status: 'filed', path: `${DEST}/a.pdf`, filed_name: 'a.pdf', bytes: 5, document_id: 909, link: 'https://app.test/?document=909' }]);
    expect(out.warnings).toEqual([]);
    expect(out.notice_html).not.toMatch(/dropbox/i);
    expect(out.notice_text).not.toMatch(/dropbox/i);
    expect(out.notice_html).toContain(`<a href="https://app.test/?files=c${CASE}~documents&amp;open=file:0"`);
    expect(out.notice_html).toContain('<a href="https://app.test/?document=909" style="color:#1f3a5f;">a.pdf</a>');
    expect(out.notice_text).toContain(`Folder: ${DEST}\nDocuments: https://app.test/?files=c${CASE}~documents&open=file:0`);
  });

  test('a file whose registration gave no id has no link; nothing landed, or the unsorted folder: no Documents link', async () => {
    use(KEYED);
    registry({});
    wire(CASE_PATH);
    placement.placeAndRegister.mockImplementation(async (db, o) => ({ path: `/Unsorted/${o.fileName}`, file_name: o.fileName, placement: 'unsorted', warnings: [], document_id: null }));
    const out = await filing.fileMessageAttachments(world({ bindings: keyedCase }), { ref: { mail_message_id: 501 }, target: 'case', caseId: CASE });
    expect(out.files[0]).not.toHaveProperty('link');
    expect(out).toMatchObject({ folder_in_app: true, documents_link: null, placement: 'unsorted', folder_link: null });
    expect(out.notice_html).not.toMatch(/dropbox/i);
    expect(out.notice_html).not.toContain('Open the case documents');

    placement.placeAndRegister.mockRejectedValue(new Error('the bucket is away'));
    const none = await filing.fileMessageAttachments(world({ bindings: keyedCase }), { ref: { mail_message_id: 501 }, target: 'case', caseId: CASE });
    expect(none).toMatchObject({ folder_in_app: true, documents_link: null, folder_path: null });
  });

  test('the storage\'s kind cannot be read after the files landed: the result and the notice are still returned, as on storage with human links', async () => {
    use('dropbox');
    registry({});
    wire('/Clients/Smith, John');
    jest.spyOn(entityFolders, 'noHumanLink').mockImplementation(() => { throw new Error('no provider'); });
    const out = await filing.fileMessageAttachments(world({ bindings: dropboxCase }), { ref: { mail_message_id: 501 }, target: 'case', caseId: CASE });
    const folder = '/Clients/Smith, John/Client Uploads/Emailed 261105';
    expect(out.files).toHaveLength(1);
    expect(out.files[0]).toMatchObject({ status: 'filed', link: `https://dbx/sh${folder}?preview=a.pdf` });
    expect(out.folder_link).toBe(`https://dbx/sh${folder}`);
    expect(out).not.toHaveProperty('folder_in_app');
    expect(out.notice_html).toContain('a.pdf');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/message 501: the storage's kind was not read \(no provider\)/));
  });

  test('on Dropbox the result is the one it always was: the folder link, each file opened in it, and neither new field', async () => {
    use('dropbox');
    registry({});
    wire('/Clients/Smith, John');
    const out = await filing.fileMessageAttachments(world({ bindings: dropboxCase }), { ref: { mail_message_id: 501 }, target: 'case', caseId: CASE });
    const folder = '/Clients/Smith, John/Client Uploads/Emailed 261105';
    expect(out.folder_link).toBe(`https://dbx/sh${folder}`);
    expect(out.files[0].link).toBe(`https://dbx/sh${folder}?preview=a.pdf`);
    expect(out).not.toHaveProperty('folder_in_app');
    expect(out).not.toHaveProperty('documents_link');
    expect(out.notice_html).toContain('Open the Dropbox folder');
    expect(out.notice_html).toContain(`Dropbox: ${folder.replace(/,/g, ',')}`);
    expect(out.notice_text).toContain(`Dropbox: ${folder}\nFolder: https://dbx/sh${folder}`);
    expect(names()).toEqual([]);
  });
});

describe('emailAttachmentNotice', () => {
  const base = {
    mail_message_id: 501, from: { email: 'jane@x.test', name: 'Jane Doe' }, subject: 'my docs', date: '2026-11-05T20:00:00.000Z', text: 'here',
    match: { reason: 'Filed to case hjSFMabb as the automation directed.', candidates: [] }, placement: 'case', case_id: CASE,
    folder_path: DEST, folder_link: null, app_url: 'https://app.test', case_link: 'https://app.test/?files=chjSFMabb&open=file:0', contact_link: null,
    files: [{ part: '1', filename: 'a.pdf', status: 'filed', filed_name: 'a.pdf', bytes: 5, document_id: 909 }], skipped: [], docs_checklist: null,
  };
  const DOCS = 'https://app.test/?files=chjSFMabb~documents&open=file:0';

  test('a result whose folder is in the app: "Folder", the Documents button first, the Documents line in the text — and no Dropbox anywhere', () => {
    const n = notice.render({ result: { ...base, folder_in_app: true, documents_link: DOCS } });
    expect(n.html).not.toMatch(/dropbox/i);
    expect(n.text).not.toMatch(/dropbox/i);
    expect(n.html).toContain(`word-break:break-all;">Folder: ${DEST}</div>`);
    const buttons = [...n.html.matchAll(/<a href="([^"]+)" style="display:inline-block;[^>]*>([^<]+)<\/a>/g)].map((m) => [m[1], m[2]]);
    expect(buttons).toEqual([[DOCS.replace('&', '&amp;'), 'Open the case documents'], ['https://app.test/?files=chjSFMabb&amp;open=file:0', `Open case ${CASE} in YisraCase`]]);
    expect(n.text.split('\n')).toEqual(expect.arrayContaining([`Folder: ${DEST}`, `Documents: ${DOCS}`]));
    // the folder button is the filled one, as the Dropbox button is
    expect(n.html).toMatch(/color:#ffffff;background:#1f3a5f;border-radius:6px;padding:8px 13px;text-decoration:none;margin:0 6px 6px 0;">Open the case documents</);
  });

  test('with no Documents link there is no folder button and no dead link: the folder is text', () => {
    const n = notice.render({ result: { ...base, folder_in_app: true, documents_link: null, case_link: null } });
    expect(n.html).not.toMatch(/dropbox/i);
    expect(n.html).not.toMatch(/<a href="[^"]*" style="display:inline-block;/);
    expect(n.html).toContain(`Folder: ${DEST}`);
    expect(n.text).not.toMatch(/^Documents:/m);
  });

  test('without the flag nothing changes, whatever else the result carries: a Dropbox result whose link could not be made still says Dropbox', () => {
    const plain = notice.render({ result: base });
    expect(notice.render({ result: { ...base, documents_link: DOCS } })).toEqual(plain);
    expect(notice.render({ result: { ...base, folder_in_app: 'true', documents_link: DOCS } })).toEqual(plain);
    expect(plain.html).toContain(`Dropbox: ${DEST}`);
    expect(plain.text).toContain(`Dropbox: ${DEST}`);
    expect(plain.html).not.toContain('Open the case documents');
    // a Dropbox result with its link: the Dropbox button, and the flag does not add a second one
    const linked = notice.render({ result: { ...base, folder_link: 'https://dbx/sh/x' } });
    expect(linked.html).toContain('Open the Dropbox folder');
    const both = notice.render({ result: { ...base, folder_link: 'https://dbx/sh/x', folder_in_app: true, documents_link: DOCS } });
    expect(both.html).not.toContain('Open the case documents');
    expect(both.text).not.toMatch(/^Documents:/m);
    expect(both.text).toContain('Folder: https://dbx/sh/x');
  });

  test('an upload notice with nothing found: the app\'s words for such a result, Dropbox\'s otherwise', () => {
    const lost = { ...base, files: [{ part: '1', filename: 'a.pdf', status: 'failed', error: 'x' }], folder_path: null };
    expect(notice.render({ result: lost, kind: 'upload' }).text).toContain('Check the Dropbox folder.');
    const inApp = notice.render({ result: { ...lost, folder_in_app: true }, kind: 'upload' });
    expect(inApp.text).toContain('should have landed. Check the case\'s documents.');
    expect(inApp.html).not.toMatch(/dropbox/i);
    expect(notice.render({ result: { ...lost, folder_in_app: true } }).text).toContain(notice.KINDS.email.notFiledBody);
  });

  test('a burst: each group\'s folder word and Documents button from its own results; a Dropbox burst unchanged', () => {
    const second = { ...base, mail_message_id: 502, date: '2026-11-05T20:05:00.000Z', excerpt: { body: 'two', trimmed: false, cut: 0 } };
    const unsorted = { ...base, mail_message_id: 503, case_id: null, placement: 'unsorted', folder_path: '/Unsorted/Emailed', match: { reason: 'No case.', candidates: [] } };
    const plain = notice.renderDigest({ results: [base, second, unsorted] });
    expect(plain.html.match(/Dropbox: /g)).toHaveLength(2);
    expect(plain.text).toContain(`Dropbox: ${DEST}`);
    expect(plain.html).not.toContain('Open the case documents');

    const app = (r, link) => ({ ...r, folder_in_app: true, documents_link: link });
    const n = notice.renderDigest({ results: [app(base, DOCS), app(second, DOCS), app(unsorted, null)] });
    expect(n.html).not.toMatch(/dropbox/i);
    expect(n.text).not.toMatch(/dropbox/i);
    expect(n.html.match(/Folder: /g)).toHaveLength(2);
    expect(n.html.match(/Open the case documents/g)).toHaveLength(1);
    expect(n.html).toContain(`<a href="${DOCS.replace('&', '&amp;')}" style="display:inline-block;`);
    expect(n.text.split('\n').filter((l) => l.startsWith('Documents: '))).toEqual([`Documents: ${DOCS}`]);
    expect(n.text).toContain('Folder: /Unsorted/Emailed');
    expect(n.html).toMatch(/background:#1f3a5f;[^>]*>Open the case documents</);

    // the flag is `true` and nothing else; a result that has a folder link keeps that as its button
    expect(notice.renderDigest({ results: [{ ...base, folder_in_app: 'true', documents_link: DOCS }, second, unsorted] })).toEqual(plain);
    const linked = notice.renderDigest({ results: [{ ...app(base, DOCS), folder_link: 'https://dbx/sh/x' }, app(second, null)] });
    expect(linked.html).toContain('Open the Dropbox folder');
    expect(linked.html).not.toContain('Open the case documents');
    expect(linked.text).not.toMatch(/^Documents:/m);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// documentService.moveRow / renameRow: whose rows
// ─────────────────────────────────────────────────────────────────────────────

describe('documentService.moveRow / renameRow refuse a row of human-managed storage', () => {
  function rowDb(row) {
    const sqls = [];
    let held = { ...row };
    return {
      sqls, row: () => held,
      query: async (sql, params = []) => {
        const s = String(sql).replace(/\s+/g, ' ').trim();
        sqls.push(s);
        if (s === 'SELECT * FROM documents WHERE id = ?') return [[{ ...held }]];
        if (/^UPDATE documents SET /.test(s)) { held = { ...held, path: params[1] }; return [{ affectedRows: 1 }]; }
        throw new Error(`rowDb: unhandled SQL: ${s}`);
      },
    };
  }
  const row = (source) => ({ id: 7, source, external_id: 'x', name: 'Old.pdf', path: '/A/Old.pdf', path_lower: '/a/old.pdf', path_hash: 'h', ext: 'pdf', status: 'active' });
  const refusal = async (fn) => { try { await fn(); } catch (e) { return e; } throw new Error('expected a refusal'); };

  test.each([['dropbox'], [HUMAN]])('a %s row: refused with a code, before anything is written — a move, a rename, and a move to where it already is', async (source) => {
    for (const run of [
      (db) => documents.moveRow(db, 7, { path: '/B/New.pdf' }),
      (db) => documents.renameRow(db, 7, 'New.pdf'),
      (db) => documents.moveRow(db, 7, { path: '/A/Old.pdf' }),
    ]) {
      const db = rowDb(row(source));
      const e = await refusal(() => run(db));
      expect(e).toMatchObject({ code: 'DOC_PLACE_HUMAN_MANAGED', status: 400 });
      expect(e.message).toContain(`document 7 is in storage people manage themselves (${source})`);
      expect(db.sqls).toEqual(['SELECT * FROM documents WHERE id = ?']);
      expect(db.row().path).toBe('/A/Old.pdf');
    }
  });

  test('a row of storage the app alone writes, and a row whose source no provider is registered for, move as before', async () => {
    for (const source of [KEYED, 'gcs_not_registered']) {
      const db = rowDb(row(source));
      const out = await documents.moveRow(db, 7, { path: '/B/New.pdf' });
      expect(out.path).toBe('/B/New.pdf');
      expect(db.sqls.filter((s) => /^UPDATE/.test(s))).toHaveLength(1);
    }
  });

  test('a registry that fails for another reason is the caller\'s error, never a move on a guess', async () => {
    jest.spyOn(sources, 'get').mockImplementation(() => { throw new Error('no tenant in context'); });
    const db = rowDb(row(KEYED));
    await expect(documents.moveRow(db, 7, { path: '/B/New.pdf' })).rejects.toThrow('no tenant in context');
    expect(db.sqls.filter((s) => /^UPDATE/.test(s))).toEqual([]);
  });
});
