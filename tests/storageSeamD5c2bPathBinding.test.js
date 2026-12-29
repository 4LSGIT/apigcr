// tests/storageSeamD5c2bPathBinding.test.js
//
/**
 * storage-seam D5c-2b — a case or contact folder WITHOUT a human link.
 *
 * On a provider whose capabilities.humanLink is false (app-owned storage: the
 * Google bucket provider, unregistered today) a binding is its stored PATH.
 * These tests register a stand-in provider with that capability through the
 * seam's own registry (documentSourceService.register + _setConfigured — the
 * real registry, the real entityFolderService / caseService /
 * filePlacementService / esignFilingService) over a scripted, stateful
 * database, and prove:
 *   - entityFolderService: `bound` / `path` on both kinds of row, folderPath,
 *     setHumanLink's refusal and its blank no-op, assertLinkWritable;
 *   - caseService: ensureCaseDropboxFolder / ensureContactFolder ask the
 *     provider for no stat, no shared link, no humanLink, and store the path;
 *     updateCase / createCase refuse a link BEFORE they write;
 *   - the placement ladder and its preview, and the e-sign ladder: an unbound
 *     case gets its folder with NO task and NO warning, a bound one is read
 *     from the binding with no provider read.
 * Each block is paired with the same calls on the Dropbox provider (the real
 * built-in one over a jest-mocked dropboxService), where nothing may change.
 * The SQL itself (the new SELECT column, the row kinds) is proven on a real
 * engine in tests/storageSeamD5c2bPathBinding.mysql.test.js.
 *
 *   npx jest tests/storageSeamD5c2bPathBinding.test.js
 */

'use strict';

jest.mock('../services/dropboxService', () => ({
  _resolveCredential: jest.fn(async () => 8),
  resolveLocation: jest.fn(async () => '/Clients/Smith, John'),
  createFolder: jest.fn(async (db, { path }) => ({ path, existed: false })),
  createFolderWithOptions: jest.fn(async (db, { path, subfolders }) => ({ path, existed: false, subfolders: subfolders || [], shared_link: 'https://www.dropbox.com/scl/fo/made?dl=0', id: 'id:made' })),
  getMetadata: jest.fn(async () => { const e = new Error('path/not_found/'); e.notFound = true; throw e; }),
  getOrCreateSharedLink: jest.fn(async () => 'https://www.dropbox.com/scl/fo/adopted?dl=0'),
  uploadFile: jest.fn(async (db, { path }) => ({ path_display: path, id: 'id:X' })),
  getTemporaryLink: jest.fn(async () => ({ link: 'https://dl/x', metadata: null })),
  isPathNotFoundError: (e) => !!(e && e.notFound),
  normalizePath: (p) => p,
  joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/'),
}));
jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/taskService', () => ({ createTask: jest.fn(async () => ({ task_id: 77 })) }));
jest.mock('../services/esignAlertService', () => ({ resolveAlertAssignee: jest.fn(async () => 22) }));
jest.mock('../services/documentIngestService', () => ({ registerWrittenSafe: jest.fn(async () => ({ ok: true, document: { id: 909 }, links: [] })) }));
jest.mock('../services/settingsService', () => ({ ...jest.requireActual('../services/settingsService'), getSetting: jest.fn(async () => null) }));
jest.mock('../services/timezoneService', () => ({ ...jest.requireActual('../services/timezoneService'), nowLocal: () => ({ toFormat: () => '2026-12-29' }) }));

const sources = require('../services/documentSourceService');
const dropboxService = require('../services/dropboxService');
const entityFolders = require('../services/entityFolderService');
const caseService = require('../services/caseService');
const taskService = require('../services/taskService');
const fp = require('../services/filePlacementService');
const esignFiling = require('../services/esignFilingService');

// ─────────────────────────────────────────────────────────────────────────────
// The stand-in provider: no human links, folders are a projection of paths
// ─────────────────────────────────────────────────────────────────────────────

const NOLINK = 'nolink_test';
const calls = [];   // [method, ...args after db]
const join = (base, ...segs) => [String(base == null ? '' : base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/');
const refuse = (name) => async (db, ...a) => {
  calls.push([name, ...a]);
  throw Object.assign(new Error('this storage has no human links'), { code: 'STORAGE_NO_HUMAN_LINK' });
};
let folderAnswer = null;   // a test may override what ensureFolder answers
const nolinkProvider = {
  capabilities: Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false }),
  context: async () => ({}),
  joinPath: join,
  normalizePath: (p) => p,
  isNotFound: () => false,
  stat: refuse('stat'),
  ensureSharedLink: refuse('ensureSharedLink'),
  resolveHumanLink: refuse('resolveHumanLink'),
  async ensureFolder(db, dest, opts) {
    calls.push(['ensureFolder', dest, opts]);
    if (folderAnswer) return folderAnswer(dest, opts);
    return { externalId: null, path: dest.path, existed: true, subfolders: ((opts && opts.subfolders) || []).map((s) => join(dest.path, s)), humanLink: null };
  },
  async upload(db, dest) { calls.push(['upload', dest]); return { '.tag': 'file', id: 'doc/k1', name: dest.path.split('/').pop(), path_display: dest.path, path_lower: dest.path.toLowerCase() }; },
  async tempViewUrl(db, id) { calls.push(['tempViewUrl', id]); return { url: 'https://signed/x', metadata: null }; },
};
sources.register(NOLINK, nolinkProvider);
const names = () => calls.map((c) => c[0]);

// ─────────────────────────────────────────────────────────────────────────────
// A scripted, stateful database: entity_folders rows live in a Map
// ─────────────────────────────────────────────────────────────────────────────

const TREE = {
  case: { potential: { default: '/Cases/{{lfm_name}} - {{case_id}}', subfolders: ['Docket', 'Client Docs'] } },
  contact: { default: '/Clients/{{lfm_name}}', subfolders: ['Intake'] },
};
const COLUMNS = ['case_id', 'case_type', 'case_number', 'case_number_full', 'case_notes', 'custom'];

function world({ cases = ['hjSFMabb'], bindings = {}, tree = TREE } = {}) {
  const rows = new Map(Object.entries(bindings));   // "kind:id:source" → row
  const log = [];
  const key = (p) => `${p[0]}:${p[1]}:${p[2]}`;
  const db = {
    rows, log,
    writes: () => log.filter((s) => /^(INSERT|UPDATE|DELETE)/.test(s)),
    query: jest.fn(async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      log.push(s);
      if (/FROM app_settings WHERE `key` = 'storage_folders'/.test(s)) return [tree ? [{ value: JSON.stringify(tree) }] : [], []];
      if (/^SELECT (\*|external_id, path_lower, path_display, human_link|path_lower, resolve_error) FROM entity_folders WHERE entity_kind = \? AND entity_id = \? AND source = \? LIMIT 1$/.test(s)) {
        const r = rows.get(key(params));
        return [r ? [r] : [], []];
      }
      if (/^INSERT INTO entity_folders \(entity_kind, entity_id, source, external_id, path_lower, path_display, human_link, resolve_error, resolved_at\)/.test(s)) {
        const prior = rows.get(key(params)) || {};
        rows.set(key(params), {
          external_id: params[3] ?? prior.external_id ?? null, path_lower: params[4] ?? prior.path_lower ?? null,
          path_display: params[5] ?? prior.path_display ?? null, human_link: params[6] ?? prior.human_link ?? null, resolve_error: null,
        });
        return [{ affectedRows: 1 }];
      }
      if (/^INSERT INTO entity_folders \(entity_kind, entity_id, source, human_link\)/.test(s)) { rows.set(key(params), { human_link: params[3] }); return [{ affectedRows: 1 }]; }
      if (/^DELETE FROM entity_folders WHERE entity_kind = \? AND entity_id = \? AND source = \?$/.test(s)) { rows.delete(key(params)); return [{ affectedRows: 1 }]; }
      if (/^SELECT case_id, case_type, case_subtype, case_number, case_number_full FROM cases WHERE case_id = \?$/.test(s)) {
        return [cases.includes(String(params[0])) ? [{ case_id: String(params[0]), case_type: 'Bankruptcy', case_subtype: 'Chapter 7', case_number: '', case_number_full: '' }] : [], []];
      }
      if (/^SELECT case_id FROM cases WHERE case_id = \? LIMIT 1$/.test(s)) return [cases.includes(String(params[0])) ? [{ case_id: String(params[0]) }] : [], []];
      if (/^SELECT \* FROM cases WHERE case_id/.test(s)) return [cases.includes(String(params[0])) ? [{ case_id: String(params[0]), case_type: '', case_number: '', case_number_full: '', case_notes: '' }] : [], []];
      if (/FROM information_schema\.COLUMNS/.test(s)) return [COLUMNS.map((c) => ({ COLUMN_NAME: c })), []];
      if (/FROM case_relate cr JOIN contacts c/.test(s)) return [[{ contact_id: 502, contact_name: 'Jane Doe', contact_lfm_name: 'Doe, Jane' }], []];
      if (/^SELECT contact_id, contact_name, contact_lfm_name FROM contacts WHERE contact_id = \?/.test(s)) return [[{ contact_id: 502, contact_name: 'Jane Doe', contact_lfm_name: 'Doe, Jane' }], []];
      if (/^(UPDATE|INSERT INTO) cases/.test(s)) return [{ affectedRows: 1 }];
      return [[], []];
    }),
  };
  return db;
}
const pathRow = (display, extra = {}) => ({ external_id: null, path_lower: display.toLowerCase(), path_display: display, human_link: null, resolve_error: null, ...extra });
const CASE_PATH = '/Cases/Doe, Jane - hjSFMabb';

function place(db, over = {}) {
  return fp.placeAndRegister(db, {
    linkType: 'case', linkId: 'hjSFMabb', content: Buffer.from('%PDF-1.7 fake'), fileName: 'Notice.pdf', subfolder: 'Notices',
    unsortedPathKey: 'dropbox_unsorted_generated_path', unsortedDefault: '/Unsorted Generated', unsortedFilenamePrefix: '',
    eventSource: 'generated_doc', taskSource: 'doc_gen', logTag: '[DOC GEN]', artifactLabel: 'generated document', binLabel: 'unsorted generated-documents folder',
    ...over,
  });
}
const preview = (db, over = {}) => fp.describePlacement(db, {
  linkType: 'case', linkId: 'hjSFMabb', subfolder: 'Notices', unsortedPathKey: 'dropbox_unsorted_generated_path', unsortedDefault: '/Unsorted Generated',
  artifactLabel: 'generated document', binLabel: 'unsorted generated-documents folder', ...over,
});

let logSpy; let warnSpy;
beforeEach(() => {
  calls.length = 0;
  folderAnswer = null;
  jest.clearAllMocks();
  expect(sources._setConfigured(NOLINK)).toBe(true);
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { sources._setConfigured('dropbox'); logSpy.mockRestore(); warnSpy.mockRestore(); });
const onDropbox = () => { expect(sources._setConfigured('dropbox')).toBe(true); };

// ─────────────────────────────────────────────────────────────────────────────
// entityFolderService
// ─────────────────────────────────────────────────────────────────────────────

describe('entityFolderService — a binding without a link', () => {
  test('noHumanLink: only "no such provider" reads as false — any other failure is thrown, so a pre-check never passes on a guess', () => {
    const spy = jest.spyOn(sources, 'get').mockImplementation(() => { throw new Error('NO_TENANT: no tenant to ask'); });
    try {
      expect(() => entityFolders.noHumanLink(NOLINK)).toThrow(/NO_TENANT/);
      expect(() => entityFolders.assertLinkWritable({ source: NOLINK, humanLink: 'https://x.test/f' })).toThrow(/NO_TENANT/);
    } finally {
      spy.mockRestore();
    }
    expect(entityFolders.noHumanLink('never_registered')).toBe(false);
  });

  test('noHumanLink: true only for a registered provider that declares humanLink false; the configured one when no source is named', () => {
    expect(entityFolders.noHumanLink(NOLINK)).toBe(true);
    expect(entityFolders.noHumanLink()).toBe(true);
    expect(entityFolders.noHumanLink('dropbox')).toBe(false);
    expect(entityFolders.noHumanLink('never_registered')).toBe(false);
    sources.register('d5c2b_silent', { stat: async () => null });   // declares nothing
    expect(entityFolders.noHumanLink('d5c2b_silent')).toBe(false);
    onDropbox();
    expect(entityFolders.noHumanLink()).toBe(false);
  });

  test('caseFolderLink: a path row is bound and carries its path (display, else lower); no path = not bound; the row is keyed by the configured source', async () => {
    const db = world({ bindings: { [`case:hjSFMabb:${NOLINK}`]: pathRow(CASE_PATH) } });
    expect(await entityFolders.caseFolderLink(db, 'hjSFMabb')).toEqual({ found: true, link: null, via: null, externalId: null, pathLower: CASE_PATH.toLowerCase(), path: CASE_PATH, bound: true });
    expect(db.query.mock.calls[0][1]).toEqual(['case', 'hjSFMabb', NOLINK]);
    const lowerOnly = world({ bindings: { [`case:hjSFMabb:${NOLINK}`]: { external_id: null, path_lower: '/cases/x', path_display: null, human_link: null } } });
    expect(await entityFolders.caseFolderLink(lowerOnly, 'hjSFMabb')).toMatchObject({ bound: true, path: '/cases/x', link: null });
    const noPath = world({ bindings: { [`case:hjSFMabb:${NOLINK}`]: { external_id: null, path_lower: null, path_display: null, human_link: null } } });
    expect(await entityFolders.caseFolderLink(noPath, 'hjSFMabb')).toMatchObject({ found: true, bound: false, path: null });
    expect(await entityFolders.caseFolderLink(world(), 'hjSFMabb')).toEqual({ found: true, link: null, via: null, externalId: null, pathLower: null, path: null, bound: false });
    expect(await entityFolders.caseFolderLink(world({ cases: [] }), 'hjSFMabb')).toMatchObject({ found: false, bound: false, path: null });
  });

  test('caseFolderLink on Dropbox: a path with no link (a never-linked error row) is NOT bound; a link is', async () => {
    onDropbox();
    const errorRow = world({ bindings: { 'case:hjSFMabb:dropbox': pathRow(CASE_PATH, { external_id: 'id:1', resolve_error: 'dead' }) } });
    expect(await entityFolders.caseFolderLink(errorRow, 'hjSFMabb')).toEqual({ found: true, link: null, via: null, externalId: 'id:1', pathLower: CASE_PATH.toLowerCase(), path: CASE_PATH, bound: false });
    const linked = world({ bindings: { 'case:hjSFMabb:dropbox': pathRow(CASE_PATH, { human_link: ' https://l/1 ' }) } });
    expect(await entityFolders.caseFolderLink(linked, 'hjSFMabb')).toMatchObject({ link: 'https://l/1', via: 'binding', bound: true, path: CASE_PATH });
    // the source a caller NAMES decides, not the configured one
    const named = world({ bindings: { [`case:hjSFMabb:${NOLINK}`]: pathRow(CASE_PATH) } });
    expect((await entityFolders.caseFolderLink(named, 'hjSFMabb', { source: NOLINK })).bound).toBe(true);
  });

  test('contactFolder: bound by a stored path on a provider without links, by the link alone on Dropbox', async () => {
    const db = world({ bindings: { [`contact:502:${NOLINK}`]: pathRow('/Clients/Doe, Jane') } });
    expect(await entityFolders.contactFolder(db, 502)).toEqual({ bound: true, link: null, externalId: null, pathLower: '/clients/doe, jane', pathDisplay: '/Clients/Doe, Jane' });
    const lowerOnly = world({ bindings: { [`contact:502:${NOLINK}`]: { path_lower: '/clients/x', path_display: null, human_link: null } } });
    expect((await entityFolders.contactFolder(lowerOnly, 502)).bound).toBe(true);
    expect((await entityFolders.contactFolder(world(), 502)).bound).toBe(false);
    expect((await entityFolders.contactFolder(world({ bindings: { [`contact:502:${NOLINK}`]: { path_lower: null, path_display: null, human_link: null } } }), 502)).bound).toBe(false);
    onDropbox();
    expect((await entityFolders.contactFolder(world({ bindings: { 'contact:502:dropbox': pathRow('/Clients/Doe, Jane') } }), 502)).bound).toBe(false);
    expect((await entityFolders.contactFolder(world({ bindings: { 'contact:502:dropbox': pathRow('/Clients/Doe, Jane', { human_link: 'https://l/c' }) } }), 502)).bound).toBe(true);
    // the source a caller NAMES decides, not the configured one
    expect((await entityFolders.contactFolder(world({ bindings: { [`contact:502:${NOLINK}`]: pathRow('/Clients/Doe, Jane') } }), 502, { source: NOLINK })).bound).toBe(true);
  });

  test('folderPath: the stored path with no provider call — every shape a binding comes in; nothing to answer throws', async () => {
    const db = world();
    expect(await entityFolders.folderPath(db, { link: null, path: CASE_PATH }, {})).toBe(CASE_PATH);
    expect(await entityFolders.folderPath(db, { bound: true, link: null, pathLower: '/clients/x', pathDisplay: '/Clients/X' }, {})).toBe('/Clients/X');
    expect(await entityFolders.folderPath(db, { bound: true, link: null, pathLower: '/clients/x', pathDisplay: null }, {})).toBe('/clients/x');
    expect(calls).toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
    await expect(entityFolders.folderPath(db, { link: null, path: null }, {})).rejects.toThrow(/no folder \(no link and no stored path\)/);
    await expect(entityFolders.folderPath(db, null, {})).rejects.toThrow(/no folder/);
    expect(calls).toEqual([]);
  });

  test('folderPath with a link: exactly the configured provider\'s resolveHumanLink(db, link, { expectFolder: true }, ctx) — and on Dropbox a path alone is refused', async () => {
    const db = world();
    // a link is always resolved by the provider, even where the provider will refuse it
    await expect(entityFolders.folderPath(db, { link: 'https://l/1', path: CASE_PATH }, { a: 1 })).rejects.toMatchObject({ code: 'STORAGE_NO_HUMAN_LINK' });
    expect(calls).toEqual([['resolveHumanLink', 'https://l/1', { expectFolder: true }, { a: 1 }]]);
    onDropbox();
    const ctx = { credentialId: 8 };
    expect(await entityFolders.folderPath(db, { link: 'https://www.dropbox.com/scl/fo/a?dl=0', path: '/ignored' }, ctx)).toBe('/Clients/Smith, John');
    expect(dropboxService.resolveLocation.mock.calls).toEqual([[db, 8, { sharedLink: 'https://www.dropbox.com/scl/fo/a?dl=0', expectFolder: true }]]);
    await expect(entityFolders.folderPath(db, { link: null, path: CASE_PATH }, ctx)).rejects.toThrow(/no folder \(no link\)$/);
    expect(dropboxService.resolveLocation).toHaveBeenCalledTimes(1);
  });

  test('setHumanLink: a link is refused (STORAGE_NO_HUMAN_LINK, 400) and a blank one changes nothing — no statement either way, the path row stays', async () => {
    const db = world({ bindings: { [`case:hjSFMabb:${NOLINK}`]: pathRow(CASE_PATH) } });
    for (const blank of ['', '   ', null, undefined]) {
      expect(await entityFolders.setHumanLink(db, { kind: 'case', id: 'hjSFMabb', humanLink: blank })).toEqual({ affectedRows: 0 });
    }
    const refused = await entityFolders.setHumanLink(db, { kind: 'case', id: 'hjSFMabb', humanLink: ' https://www.dropbox.com/scl/fo/x?dl=0 ' }).catch((e) => e);
    expect(refused).toBeInstanceOf(Error);
    expect(refused).toMatchObject({ code: 'STORAGE_NO_HUMAN_LINK', status: 400 });
    expect(refused.message).toMatch(/no folder links/);
    // best-effort callers are refused too: it is not a failed write
    await expect(entityFolders.setHumanLink(db, { kind: 'case', id: 'hjSFMabb', humanLink: 'https://x' }, { strict: false })).rejects.toMatchObject({ code: 'STORAGE_NO_HUMAN_LINK' });
    expect(db.query).not.toHaveBeenCalled();
    expect(db.rows.get(`case:hjSFMabb:${NOLINK}`)).toEqual(pathRow(CASE_PATH));
    // the source a caller names decides
    onDropbox();
    await expect(entityFolders.setHumanLink(db, { kind: 'case', id: 'hjSFMabb', source: NOLINK, humanLink: 'https://x' })).rejects.toMatchObject({ status: 400 });
    expect(await entityFolders.setHumanLink(db, { kind: 'case', id: 'hjSFMabb', source: NOLINK, humanLink: '' })).toEqual({ affectedRows: 0 });
    expect(db.query).not.toHaveBeenCalled();
  });

  test('setHumanLink on Dropbox is untouched: a blank link is the DELETE, a link is the upsert', async () => {
    onDropbox();
    const db = world({ bindings: { 'case:hjSFMabb:dropbox': pathRow(CASE_PATH, { human_link: 'https://l/old' }) } });
    await entityFolders.setHumanLink(db, { kind: 'case', id: 'hjSFMabb', humanLink: 'https://l/new' });
    expect(db.log).toHaveLength(1);
    expect(db.log[0]).toMatch(/^INSERT INTO entity_folders \(entity_kind, entity_id, source, human_link\) VALUES \(\?, \?, \?, \?\) AS new ON DUPLICATE KEY UPDATE/);
    await entityFolders.setHumanLink(db, { kind: 'case', id: 'hjSFMabb', humanLink: '  ' });
    expect(db.log[1]).toBe('DELETE FROM entity_folders WHERE entity_kind = ? AND entity_id = ? AND source = ?');
    expect(db.rows.size).toBe(0);
  });

  test('assertLinkWritable: throws only for a non-blank link on a provider without links', () => {
    expect(() => entityFolders.assertLinkWritable({ humanLink: 'https://x' })).toThrow(/no folder links/);
    expect(() => entityFolders.assertLinkWritable({ humanLink: '  ' })).not.toThrow();
    expect(() => entityFolders.assertLinkWritable({ humanLink: null })).not.toThrow();
    expect(() => entityFolders.assertLinkWritable({ source: 'dropbox', humanLink: 'https://x' })).not.toThrow();
    onDropbox();
    expect(() => entityFolders.assertLinkWritable({ humanLink: 'https://x' })).not.toThrow();
    expect(() => entityFolders.assertLinkWritable({ source: NOLINK, humanLink: 'https://x' })).toThrow(/no folder links/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// caseService — the creators and the two writers of case_dropbox
// ─────────────────────────────────────────────────────────────────────────────

describe('caseService.ensureCaseDropboxFolder — storage without human links', () => {
  test('an unbound case: ONE provider call (ensureFolder, no humanLink asked), the binding stored as path + no link + no handle, shared_link null', async () => {
    const db = world();
    const r = await caseService.ensureCaseDropboxFolder(db, 'hjSFMabb');
    expect(r).toEqual({
      existed: false, stage: 'potential', path: CASE_PATH, shared_link: null, folder_existed: true,
      subfolders_created: [`${CASE_PATH}/Docket`, `${CASE_PATH}/Client Docs`],
    });
    expect(calls).toEqual([['ensureFolder', { path: CASE_PATH }, { subfolders: ['Docket', 'Client Docs'] }]]);
    expect(db.rows.get(`case:hjSFMabb:${NOLINK}`)).toEqual({ external_id: null, path_lower: CASE_PATH.toLowerCase(), path_display: CASE_PATH, human_link: null, resolve_error: null });
    const insert = db.query.mock.calls.find((c) => /^\s*INSERT INTO entity_folders/.test(c[0]));
    expect(insert[1]).toEqual(['case', 'hjSFMabb', NOLINK, null, CASE_PATH.toLowerCase(), CASE_PATH, null]);
  });

  test('a case bound by its path: its path comes back, no provider call, no write; force creates again', async () => {
    const db = world({ bindings: { [`case:hjSFMabb:${NOLINK}`]: pathRow('/Cases/Kept') } });
    expect(await caseService.ensureCaseDropboxFolder(db, 'hjSFMabb')).toEqual({ existed: true, stage: null, path: '/Cases/Kept', shared_link: null });
    expect(calls).toEqual([]);
    expect(db.writes()).toEqual([]);
    expect(await caseService.ensureCaseDropboxFolder(db, 'hjSFMabb', { force: true })).toMatchObject({ existed: false, path: CASE_PATH, shared_link: null });
    expect(names()).toEqual(['ensureFolder']);
  });

  test('a provider that answers no path is an error, and nothing is bound', async () => {
    folderAnswer = () => ({ externalId: null, path: null, existed: true, subfolders: [], humanLink: null });
    const db = world();
    await expect(caseService.ensureCaseDropboxFolder(db, 'hjSFMabb')).rejects.toThrow(/returned no folder path/);
    expect(db.writes()).toEqual([]);
  });

  test('a link the provider volunteers is not stored: the binding there is the path alone', async () => {
    folderAnswer = (dest) => ({ externalId: null, path: dest.path, existed: true, subfolders: [], humanLink: 'https://stray/link' });
    const db = world();
    expect((await caseService.ensureCaseDropboxFolder(db, 'hjSFMabb')).shared_link).toBeNull();
    expect(db.rows.get(`case:hjSFMabb:${NOLINK}`).human_link).toBeNull();
  });

  test('on Dropbox nothing changed: the adopt probe, humanLink: true, the link stored, path null when already bound, and no link is still a throw', async () => {
    onDropbox();
    const db = world();
    const r = await caseService.ensureCaseDropboxFolder(db, 'hjSFMabb');
    expect(r).toMatchObject({ existed: false, stage: 'potential', path: CASE_PATH, shared_link: 'https://www.dropbox.com/scl/fo/made?dl=0', folder_existed: false });
    expect(dropboxService.getMetadata).toHaveBeenCalledTimes(1);                         // the probe
    expect(dropboxService.createFolderWithOptions.mock.calls[0][1]).toMatchObject({ path: CASE_PATH, subfolders: ['Docket', 'Client Docs'], shareLink: true });
    expect(db.rows.get('case:hjSFMabb:dropbox')).toMatchObject({ path_display: CASE_PATH, human_link: 'https://www.dropbox.com/scl/fo/made?dl=0' });
    expect(await caseService.ensureCaseDropboxFolder(db, 'hjSFMabb')).toEqual({ existed: true, stage: null, path: null, shared_link: 'https://www.dropbox.com/scl/fo/made?dl=0' });
    // a path-only row there is not "already has a folder": the creator runs
    const errorRow = world({ bindings: { 'case:hjSFMabb:dropbox': pathRow('/Cases/Old', { resolve_error: 'dead' }) } });
    expect((await caseService.ensureCaseDropboxFolder(errorRow, 'hjSFMabb')).existed).toBe(false);
    dropboxService.createFolderWithOptions.mockResolvedValueOnce({ path: CASE_PATH, existed: false, subfolders: [], shared_link: null });
    await expect(caseService.ensureCaseDropboxFolder(world(), 'hjSFMabb')).rejects.toThrow(/but no shared link returned/);
  });
});

describe('caseService.ensureContactFolder — storage without human links', () => {
  test('an unbound contact: ensureFolder alone, bound by path; a bound one returns its path with no provider call', async () => {
    const db = world();
    expect(await caseService.ensureContactFolder(db, 502)).toEqual({
      enabled: true, existed: false, path: '/Clients/Doe, Jane', shared_link: null, folder_existed: true, subfolders_created: ['/Clients/Doe, Jane/Intake'],
    });
    expect(calls).toEqual([['ensureFolder', { path: '/Clients/Doe, Jane' }, { subfolders: ['Intake'] }]]);
    expect(db.rows.get(`contact:502:${NOLINK}`)).toEqual({ external_id: null, path_lower: '/clients/doe, jane', path_display: '/Clients/Doe, Jane', human_link: null, resolve_error: null });
    calls.length = 0;
    expect(await caseService.ensureContactFolder(db, 502)).toEqual({ enabled: true, existed: true, path: '/Clients/Doe, Jane', shared_link: null });
    expect(calls).toEqual([]);
  });

  test('a provider that answers no path is an error; on Dropbox the probe and humanLink: true are still asked and no link still throws', async () => {
    folderAnswer = () => ({ externalId: null, path: '', existed: true, subfolders: [], humanLink: null });
    await expect(caseService.ensureContactFolder(world(), 502)).rejects.toThrow(/returned no folder path/);
    // a link the provider volunteers is not stored and not returned
    folderAnswer = (dest) => ({ externalId: null, path: dest.path, existed: true, subfolders: [], humanLink: 'https://stray/link' });
    const stray = world();
    expect((await caseService.ensureContactFolder(stray, 502)).shared_link).toBeNull();
    expect(stray.rows.get(`contact:502:${NOLINK}`).human_link).toBeNull();
    onDropbox();
    const db = world();
    expect(await caseService.ensureContactFolder(db, 502)).toMatchObject({ existed: false, shared_link: 'https://www.dropbox.com/scl/fo/made?dl=0' });
    expect(dropboxService.getMetadata).toHaveBeenCalledTimes(1);
    expect(dropboxService.createFolderWithOptions.mock.calls[0][1]).toMatchObject({ shareLink: true });
    dropboxService.createFolderWithOptions.mockResolvedValueOnce({ path: '/Clients/Doe, Jane', existed: false, subfolders: [], shared_link: null });
    await expect(caseService.ensureContactFolder(world(), 502)).rejects.toThrow(/but no shared link returned/);
  });
});

describe('caseService.updateCase / createCase — case_dropbox on storage without human links', () => {
  test('updateCase: a link is a 400 BEFORE anything is written; a blank one is accepted and leaves the path binding alone', async () => {
    const db = world({ bindings: { [`case:hjSFMabb:${NOLINK}`]: pathRow(CASE_PATH) } });
    const refused = await caseService.updateCase(db, 'hjSFMabb', { case_notes: 'x', case_dropbox: 'https://www.dropbox.com/scl/fo/x?dl=0' }, { userId: 6 }).catch((e) => e);
    expect(refused).toMatchObject({ code: 'STORAGE_NO_HUMAN_LINK', status: 400 });
    expect(db.writes()).toEqual([]);
    await caseService.updateCase(db, 'hjSFMabb', { case_notes: 'x', case_dropbox: '' }, { userId: 6 });
    expect(db.writes().filter((s) => /^UPDATE cases/.test(s))).toHaveLength(1);
    expect(db.writes().filter((s) => /entity_folders/.test(s))).toEqual([]);
    expect(db.rows.get(`case:hjSFMabb:${NOLINK}`)).toEqual(pathRow(CASE_PATH));
  });

  test('createCase: a link is a 400 and NO case is made', async () => {
    const db = world();
    const refused = await caseService.createCase(db, { case_type: 'Bankruptcy', case_dropbox: 'https://www.dropbox.com/scl/fo/x?dl=0' }, { userId: 6 }).catch((e) => e);
    expect(refused).toMatchObject({ code: 'STORAGE_NO_HUMAN_LINK', status: 400 });
    expect(db.writes()).toEqual([]);
  });

  test('on Dropbox both still write the link (and a blank PATCH still removes the row)', async () => {
    onDropbox();
    const db = world({ bindings: { 'case:hjSFMabb:dropbox': pathRow(CASE_PATH, { human_link: 'https://l/old' }) } });
    await caseService.updateCase(db, 'hjSFMabb', { case_dropbox: 'https://l/new' }, { userId: 6 });
    expect(db.rows.get('case:hjSFMabb:dropbox')).toEqual({ human_link: 'https://l/new' });
    await caseService.updateCase(db, 'hjSFMabb', { case_dropbox: '' }, { userId: 6 });
    expect(db.rows.has('case:hjSFMabb:dropbox')).toBe(false);
    const made = await caseService.createCase(db, { case_type: 'Bankruptcy', case_dropbox: 'https://l/atcreate' }, { userId: 6 });
    expect(db.rows.get(`case:${made.case_id}:dropbox`)).toEqual({ human_link: 'https://l/atcreate' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The placement ladder (filePlacementService) and its preview
// ─────────────────────────────────────────────────────────────────────────────

describe('filePlacementService — storage without human links', () => {
  test('a case bound by its path: filed under <stored path>/<subfolder>, the path read from the binding (no stat, no link read)', async () => {
    const db = world({ bindings: { [`case:hjSFMabb:${NOLINK}`]: pathRow('/Cases/Kept') } });
    const v = await place(db);
    expect(v).toMatchObject({ path: '/Cases/Kept/Notices/Notice.pdf', placement: 'case', placement_note: null, warnings: [], document_id: 909 });
    expect(calls).toEqual([
      ['ensureFolder', { path: '/Cases/Kept/Notices' }, {}],
      ['upload', { path: '/Cases/Kept/Notices/Notice.pdf' }],
      ['tempViewUrl', '/Cases/Kept/Notices/Notice.pdf'],
    ]);
    expect(taskService.createTask).not.toHaveBeenCalled();
    // rung 1, not rung 2: the folder creator is never entered for a bound case
    expect(db.log.filter((s) => /^SELECT case_id, case_type, case_subtype/.test(s))).toEqual([]);
    expect(logSpy.mock.calls.filter((c) => /auto-created case folder/.test(String(c[0])))).toEqual([]);
  });

  test('an unbound case: the folder is made and bound, the file lands in it — NO task, NO warning; the next file finds it bound', async () => {
    const db = world();
    const v = await place(db);
    expect(v).toMatchObject({ path: `${CASE_PATH}/Notices/Notice.pdf`, placement: 'case', placement_note: null, warnings: [] });
    expect(taskService.createTask).not.toHaveBeenCalled();
    expect(names()).toEqual(['ensureFolder', 'ensureFolder', 'upload', 'tempViewUrl']);
    expect(calls[0]).toEqual(['ensureFolder', { path: CASE_PATH }, { subfolders: ['Docket', 'Client Docs'] }]);
    expect(db.rows.get(`case:hjSFMabb:${NOLINK}`)).toMatchObject({ path_display: CASE_PATH, human_link: null });
    calls.length = 0;
    expect((await place(db)).path).toBe(`${CASE_PATH}/Notices/Notice.pdf`);
    expect(names()).toEqual(['ensureFolder', 'upload', 'tempViewUrl']);   // the subfolder only: the case folder is bound
    expect(taskService.createTask).not.toHaveBeenCalled();
  });

  test('auto-create fails → the bin with the move task, as on any provider; a case that does not exist → the bin', async () => {
    folderAnswer = () => { throw new Error('bucket is on fire'); };
    const v = await place(world());
    expect(v.placement).toBe('unsorted');
    expect(v.placement_note).toMatch(/auto-creating one failed \(bucket is on fire\)/);
    expect(taskService.createTask).toHaveBeenCalledTimes(1);
    expect(taskService.createTask.mock.calls[0][1].title).toMatch(/^Move generated document for case hjSFMabb out of Unsorted/);
    folderAnswer = null;
    expect((await place(world({ cases: [] }))).placement_note).toMatch(/was not found/);
  });

  test('a contact bound by its path, and one bound on first need: filed under the contact folder, no warning naming a link', async () => {
    const bound = world({ bindings: { [`contact:502:${NOLINK}`]: pathRow('/Clients/Kept') } });
    expect(await place(bound, { linkType: 'contact', linkId: 502, subfolder: 'Intake' })).toMatchObject({ path: '/Clients/Kept/Intake/Notice.pdf', placement: 'contact', warnings: [] });
    expect(names()).toEqual(['ensureFolder', 'upload', 'tempViewUrl']);
    calls.length = 0;
    const fresh = world();
    expect(await place(fresh, { linkType: 'contact', linkId: 502, subfolder: 'Intake' })).toMatchObject({ path: '/Clients/Doe, Jane/Intake/Notice.pdf', placement: 'contact', warnings: [] });
    expect(calls[0]).toEqual(['ensureFolder', { path: '/Clients/Doe, Jane' }, { subfolders: ['Intake'] }]);
    expect(fresh.rows.get(`contact:502:${NOLINK}`)).toMatchObject({ path_display: '/Clients/Doe, Jane', human_link: null });
    expect(taskService.createTask).not.toHaveBeenCalled();
  });

  test('the preview: a path binding is named with no provider call; an unbound case is auto_create with NO task promised, same keys as ever', async () => {
    const bound = world({ bindings: { [`case:hjSFMabb:${NOLINK}`]: pathRow('/Cases/Kept') } });
    expect(await preview(bound)).toEqual({
      rung: 'case', placement: 'case', folder_path: '/Cases/Kept/Notices', subfolder: 'Notices', filename_prefix: '', task: null, note: null, case_dropbox: null, reason: null,
    });
    const auto = await preview(world());
    expect(auto).toEqual({
      rung: 'auto_create', placement: 'case', folder_path: null, subfolder: 'Notices', filename_prefix: '', case_dropbox: null, reason: null, task: null,
      note: 'Case "hjSFMabb" has no folder yet, so one is created automatically and bound to the case.',
    });
    const contact = world({ bindings: { [`contact:502:${NOLINK}`]: pathRow('/Clients/Kept') } });
    expect(await preview(contact, { linkType: 'contact', linkId: 502, subfolder: 'Intake' })).toMatchObject({ rung: 'contact', folder_path: '/Clients/Kept/Intake' });
    expect(await preview(world(), { linkType: 'contact', linkId: 502, subfolder: 'Intake' })).toMatchObject({ rung: 'contact_create', folder_path: null });
    expect(calls).toEqual([]);
    expect(bound.writes()).toEqual([]);
  });

  test('on Dropbox the ladder is as it was: auto-create warns and raises the task; the preview promises it, with the same keys', async () => {
    onDropbox();
    const db = world();
    const v = await place(db);
    expect(v.placement).toBe('case');
    expect(v.warnings).toHaveLength(1);
    expect(v.warnings[0]).toBe(
      'Case "hjSFMabb" had no Dropbox folder linked, so one was created automatically: https://www.dropbox.com/scl/fo/made?dl=0' +
      ' If this case already had a folder that was never linked, merge the two and re-link the original on the case page.');
    expect(taskService.createTask).toHaveBeenCalledTimes(1);
    expect(taskService.createTask.mock.calls[0][1]).toMatchObject({ title: 'Dropbox folder auto-created for case hjSFMabb', desc: v.warnings[0] });
    expect(dropboxService.resolveLocation.mock.calls[0]).toEqual([db, 8, { sharedLink: 'https://www.dropbox.com/scl/fo/made?dl=0', expectFolder: true }]);
    const auto = await preview(world());
    expect(auto.task).toBe('Dropbox folder auto-created for case hjSFMabb');
    expect(auto.note).toMatch(/the two must be merged/);
    expect(Object.keys(auto).sort()).toEqual(Object.keys(await (async () => { sources._setConfigured(NOLINK); const p = await preview(world()); sources._setConfigured('dropbox'); return p; })()).sort());
    // a path-only row is not bound there: the preview says auto_create, the ladder creates
    const errorRow = world({ bindings: { 'case:hjSFMabb:dropbox': pathRow('/Cases/Old', { resolve_error: 'dead' }) } });
    expect((await preview(errorRow)).rung).toBe('auto_create');
    // and a creator answer carrying a path but no link is not a folder there, as before: straight to the bin, no link read
    const spy = jest.spyOn(caseService, 'ensureCaseDropboxFolder').mockResolvedValueOnce({ existed: false, stage: 'potential', path: '/Cases/NoLink', shared_link: null });
    try {
      dropboxService.resolveLocation.mockClear();
      const bin = await place(world());
      expect(bin.placement).toBe('unsorted');
      expect(bin.placement_note).not.toMatch(/Could not open/);
      expect(dropboxService.resolveLocation).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The e-sign ladder (its own copy)
// ─────────────────────────────────────────────────────────────────────────────

describe('esignFilingService — storage without human links', () => {
  const request = { id: 42, linkable_type: 'case', linkable_id: 'hjSFMabb' };

  test('resolveTarget: a path binding is a target (no link, its path); an unbound case is no_case_dropbox', async () => {
    const bound = world({ bindings: { [`case:hjSFMabb:${NOLINK}`]: pathRow('/Cases/Kept') } });
    expect(await esignFiling.resolveTarget(bound, request)).toEqual({ ok: true, sharedLink: null, path: '/Cases/Kept' });
    expect(await esignFiling.resolveTarget(world(), request)).toMatchObject({ ok: false, reason: 'no_case_dropbox' });
  });

  test('prepareCaseFolder: a bound case files under <stored path>/Signed Documents with no provider read; an unbound one is created with NO warning', async () => {
    const bound = world({ bindings: { [`case:hjSFMabb:${NOLINK}`]: pathRow('/Cases/Kept') } });
    expect(await esignFiling.prepareCaseFolder(bound, request)).toMatchObject({ ok: true, placement: 'case', folderPath: `/Cases/Kept/${esignFiling.SUBFOLDER}`, filenamePrefix: '', warnings: [], placementNote: null });
    expect(calls).toEqual([['ensureFolder', { path: `/Cases/Kept/${esignFiling.SUBFOLDER}` }, {}]]);
    calls.length = 0;
    const db = world();
    expect(await esignFiling.prepareCaseFolder(db, request)).toMatchObject({ ok: true, placement: 'case', folderPath: `${CASE_PATH}/${esignFiling.SUBFOLDER}`, warnings: [], placementNote: null });
    expect(names()).toEqual(['ensureFolder', 'ensureFolder']);
    expect(db.rows.get(`case:hjSFMabb:${NOLINK}`)).toMatchObject({ path_display: CASE_PATH, human_link: null });
  });

  test('on Dropbox: the target carries the link and no path key; the auto-create still warns; a path-only row is no target', async () => {
    onDropbox();
    const linked = world({ bindings: { 'case:hjSFMabb:dropbox': pathRow(CASE_PATH, { human_link: 'https://l/1' }) } });
    expect(await esignFiling.resolveTarget(linked, request)).toEqual({ ok: true, sharedLink: 'https://l/1' });
    const errorRow = world({ bindings: { 'case:hjSFMabb:dropbox': pathRow('/Cases/Old', { resolve_error: 'dead' }) } });
    expect(await esignFiling.resolveTarget(errorRow, request)).toMatchObject({ ok: false, reason: 'no_case_dropbox' });
    const made = await esignFiling.prepareCaseFolder(world(), request);
    expect(made).toMatchObject({ ok: true, placement: 'case' });
    expect(made.warnings).toHaveLength(1);
    expect(made.warnings[0]).toMatch(/^Case "hjSFMabb" had no Dropbox folder linked, so one was created automatically: https:\/\/www\.dropbox\.com\/scl\/fo\/made\?dl=0 If this case already had a folder/);
  });
});
