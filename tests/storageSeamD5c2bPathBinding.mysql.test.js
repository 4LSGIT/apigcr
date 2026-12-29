// tests/storageSeamD5c2bPathBinding.mysql.test.js
//
/**
 * storage-seam D5c-2b on real MySQL — a binding WITHOUT a human link.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database
 * (yc_storage_d5c2b_test): it drops and rebuilds every table it touches
 * (cases, case_relate, contacts, field_defs, app_settings, log,
 * entity_folders), lifted from ref/database.sql with their key blocks
 * (tests/helpers/commsArchiveSchema.js; no triggers, no FK constraints).
 *
 * Real entityFolderService and caseService on a real pool, the real provider
 * registry (documentSourceService) with dropboxService stubbed to record, and
 * a stand-in provider that declares capabilities.humanLink false registered
 * beside Dropbox.
 *
 * What it pins on the engine (a scripted query cannot):
 *   - caseFolderLink's SELECT, with the new path_display column, on real rows:
 *     `bound` and `path` for a path row, a path_lower-only row, a row with no
 *     path, a linked row — under each provider, and that the row read is the
 *     configured SOURCE's when a case holds one under each;
 *   - contactFolder's `bound` on the same kinds of row;
 *   - setHumanLink on storage without links: a blank link writes NOTHING and
 *     the row is still there (on Dropbox the same call deletes the row); a
 *     link is refused and no row changes;
 *   - updateCase / createCase carrying case_dropbox there: refused before the
 *     UPDATE / the INSERT (the other field is not saved, no case is made);
 *   - ensureCaseDropboxFolder there: the row stored with the path, a NULL
 *     link and a NULL handle, and read back as bound.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/storageSeamD5c2bPathBinding.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2b npx jest tests/storageSeamD5c2bPathBinding.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2b_test npx jest tests/storageSeamD5c2bPathBinding.mysql.test.js --runInBand
 */

'use strict';

const mysql = require('mysql2/promise');

const mockDropboxCalls = [];
jest.mock('../services/dropboxService', () => {
  const rec = (fn, answer) => jest.fn(async (db, arg) => { mockDropboxCalls.push(fn); return answer(arg); });
  return {
    _resolveCredential: jest.fn(async () => 8),
    getMetadata: rec('getMetadata', () => { const e = new Error('path/not_found/'); e.notFound = true; throw e; }),
    createFolderWithOptions: rec('createFolderWithOptions', ({ path }) => ({ path, existed: false, subfolders: [], shared_link: 'https://www.dropbox.com/scl/fo/MADE0001?dl=0' })),
    isPathNotFoundError: (e) => !!(e && e.notFound),
    normalizePath: (p) => p,
    joinPath: (p) => p,
  };
});
jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(() => Promise.resolve()) }));

const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const sources = require('../services/documentSourceService');
const entityFolders = require('../services/entityFolderService');
const caseService = require('../services/caseService');

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[storageSeamD5c2bPathBinding.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const TABLES = ['cases', 'case_relate', 'contacts', 'field_defs', 'app_settings', 'log', 'entity_folders'];

const NOLINK = 'nolink_twin';
const asked = [];
sources.register(NOLINK, {
  capabilities: Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false }),
  context: async () => ({}),
  isNotFound: () => false,
  stat: async () => { asked.push('stat'); throw new Error('never asked'); },
  ensureSharedLink: async () => { asked.push('ensureSharedLink'); throw new Error('never asked'); },
  resolveHumanLink: async () => { asked.push('resolveHumanLink'); throw new Error('never asked'); },
  ensureFolder: async (db, dest, opts) => { asked.push(['ensureFolder', dest, opts]); return { externalId: null, path: dest.path, existed: true, subfolders: [], humanLink: null }; },
});
const POISON = 'https://www.dropbox.com/scl/fo/POISON00?dl=0';

d('storage-seam D5c-2b on real MySQL', () => {
  let db;
  const q = async (sql, p) => (await db.query(sql, p))[0];
  const bindings = () => q('SELECT entity_kind, entity_id, source, external_id, path_lower, path_display, human_link, resolve_error, resolved_at IS NOT NULL AS resolved FROM entity_folders ORDER BY entity_kind, entity_id, source');

  beforeAll(async () => {
    db = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    const [[mode]] = await db.query('SELECT @@sql_mode AS m');
    if (/STRICT_TRANS_TABLES|ONLY_FULL_GROUP_BY|NO_BACKSLASH_ESCAPES/.test(mode.m)) throw new Error(`relaxed sql_mode required, got ${mode.m}`);
    await build(db, TABLES);
  });
  afterAll(async () => {
    sources._setConfigured('dropbox');
    if (db) { await q('SET FOREIGN_KEY_CHECKS = 0'); for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); await db.end(); }
  });
  beforeEach(async () => {
    asked.length = 0; mockDropboxCalls.length = 0;
    sources._setConfigured('dropbox');
    for (const t of TABLES) await q(`TRUNCATE TABLE \`${t}\``);
    await q("INSERT INTO cases (case_id, case_type, case_subtype) VALUES ('pathOnly', 'Bankruptcy', 'Ch 7'), ('lowerOnl', '', ''), ('noPath01', '', ''), ('linked01', '', ''), ('bare0003', 'Bankruptcy', 'Ch 7')");
    // 'pathOnly' and contact 502 hold a row under EACH source: the row read is the configured source's.
    await q(`INSERT INTO entity_folders (entity_kind, entity_id, source, external_id, path_lower, path_display, human_link, resolve_error, resolved_at) VALUES
      ('case', 'pathOnly', ?, NULL, '/cases/doe, jane - pathonly', '/Cases/Doe, Jane - pathOnly', NULL, NULL, NOW()),
      ('case', 'lowerOnl', ?, NULL, '/cases/lower only', NULL, NULL, NULL, NOW()),
      ('case', 'noPath01', ?, NULL, NULL, NULL, NULL, 'x', NOW()),
      ('contact', '502', ?, NULL, '/clients/doe, jane', '/Clients/Doe, Jane', NULL, NULL, NOW()),
      ('case', 'pathOnly', 'dropbox', 'id:old1', '/old/never linked', '/Old/Never Linked', NULL, 'dead link', NOW()),
      ('case', 'linked01', 'dropbox', 'id:lnk1', '/active/linked', '/Active/Linked', ' https://www.dropbox.com/scl/fo/LINKED01?dl=0 ', NULL, NOW()),
      ('contact', '502', 'dropbox', NULL, '/old/contact', '/Old/Contact', NULL, NULL, NOW())`, [NOLINK, NOLINK, NOLINK, NOLINK]);
  });

  test('on Dropbox a path with no link is a never-linked error row — NOT bound; a link is; the new column is read', async () => {
    expect(await entityFolders.caseFolderLink(db, 'pathOnly')).toEqual({ found: true, link: null, via: null, externalId: 'id:old1', pathLower: '/old/never linked', path: '/Old/Never Linked', bound: false });
    expect(await entityFolders.caseFolderLink(db, 'linked01')).toEqual({ found: true, link: 'https://www.dropbox.com/scl/fo/LINKED01?dl=0', via: 'binding', externalId: 'id:lnk1', pathLower: '/active/linked', path: '/Active/Linked', bound: true });
    expect(await entityFolders.caseFolderLink(db, 'bare0003')).toEqual({ found: true, link: null, via: null, externalId: null, pathLower: null, path: null, bound: false });
    expect(await entityFolders.caseFolderLink(db, 'noSuchCs')).toEqual({ found: false, link: null, via: null, externalId: null, pathLower: null, path: null, bound: false });
    expect(await entityFolders.contactFolder(db, 502)).toEqual({ bound: false, link: null, externalId: null, pathLower: '/old/contact', pathDisplay: '/Old/Contact' });
    await expect(entityFolders.folderPath(db, await entityFolders.caseFolderLink(db, 'pathOnly'), {})).rejects.toThrow(/no folder \(no link\)/);
    // the source a caller names decides, whatever is configured
    expect(await entityFolders.caseFolderLink(db, 'pathOnly', { source: NOLINK })).toMatchObject({ bound: true, path: '/Cases/Doe, Jane - pathOnly' });
  });

  test('on storage without human links the stored path IS the binding: bound, its path, no provider read', async () => {
    expect(sources._setConfigured(NOLINK)).toBe(true);
    const bound = await entityFolders.caseFolderLink(db, 'pathOnly');
    expect(bound).toEqual({ found: true, link: null, via: null, externalId: null, pathLower: '/cases/doe, jane - pathonly', path: '/Cases/Doe, Jane - pathOnly', bound: true });
    expect(await entityFolders.folderPath(db, bound, {})).toBe('/Cases/Doe, Jane - pathOnly');
    expect(await entityFolders.caseFolderLink(db, 'lowerOnl')).toMatchObject({ bound: true, path: '/cases/lower only', pathLower: '/cases/lower only' });   // path_display NULL → path_lower
    expect(await entityFolders.caseFolderLink(db, 'noPath01')).toMatchObject({ found: true, bound: false, path: null });
    expect(await entityFolders.caseFolderLink(db, 'linked01')).toMatchObject({ found: true, bound: false, link: null, path: null });   // its row is Dropbox's: none under this source
    const contact = await entityFolders.contactFolder(db, 502);
    expect(contact).toEqual({ bound: true, link: null, externalId: null, pathLower: '/clients/doe, jane', pathDisplay: '/Clients/Doe, Jane' });
    expect(await entityFolders.folderPath(db, contact, {})).toBe('/Clients/Doe, Jane');
    expect((await entityFolders.contactFolder(db, 999)).bound).toBe(false);
    expect(asked).toEqual([]);
  });

  test('setHumanLink there: a blank link writes nothing and KEEPS the row; a link is refused; on Dropbox the same blank call deletes the Dropbox row alone', async () => {
    const before = await bindings();
    sources._setConfigured(NOLINK);
    for (const blank of ['', '   ', null]) {
      expect(await entityFolders.setHumanLink(db, { kind: 'case', id: 'pathOnly', humanLink: blank })).toEqual({ affectedRows: 0 });
    }
    await expect(entityFolders.setHumanLink(db, { kind: 'case', id: 'pathOnly', humanLink: POISON })).rejects.toMatchObject({ code: 'STORAGE_NO_HUMAN_LINK', status: 400 });
    await expect(entityFolders.setHumanLink(db, { kind: 'case', id: 'bare0003', humanLink: POISON })).rejects.toMatchObject({ status: 400 });   // no first row either
    expect(await bindings()).toEqual(before);
    sources._setConfigured('dropbox');
    await entityFolders.setHumanLink(db, { kind: 'case', id: 'pathOnly', humanLink: '' });
    expect((await bindings()).filter((r) => r.entity_id === 'pathOnly').map((r) => r.source)).toEqual([NOLINK]);
  });

  test('the case form\'s field through the real writers there: blank saves the rest and leaves the binding; a link is refused BEFORE the write', async () => {
    const before = await bindings();
    sources._setConfigured(NOLINK);
    const r = await caseService.updateCase(db, 'pathOnly', { case_notes: 'kept', case_dropbox: '' }, { userId: 6, source: 'manual' });
    expect(r.updated_fields).toEqual(expect.arrayContaining(['case_notes']));
    const refused = await caseService.updateCase(db, 'pathOnly', { case_notes: 'never', case_dropbox: POISON }, { userId: 6 }).catch((e) => e);
    expect(refused).toMatchObject({ code: 'STORAGE_NO_HUMAN_LINK', status: 400 });
    expect((await q('SELECT case_notes FROM cases WHERE case_id = ?', ['pathOnly']))[0].case_notes).toBe('kept');
    const n = (await q('SELECT COUNT(*) AS c FROM cases'))[0].c;
    await expect(caseService.createCase(db, { case_type: 'Bankruptcy', case_dropbox: POISON })).rejects.toMatchObject({ status: 400 });
    expect((await q('SELECT COUNT(*) AS c FROM cases'))[0].c).toBe(n);
    expect(await bindings()).toEqual(before);
    expect((await caseService.getCase(db, 'pathOnly')).case.case_dropbox).toBeNull();
    // on Dropbox the same two calls still bind
    sources._setConfigured('dropbox');
    await caseService.updateCase(db, 'bare0003', { case_dropbox: 'https://www.dropbox.com/scl/fo/BYHAND01?dl=0' }, { userId: 6 });
    expect(await entityFolders.caseFolderLink(db, 'bare0003')).toMatchObject({ link: 'https://www.dropbox.com/scl/fo/BYHAND01?dl=0', bound: true, path: null });
    const made = await caseService.createCase(db, { case_type: 'Bankruptcy', case_dropbox: 'https://www.dropbox.com/scl/fo/ATCREATE?dl=0' });
    expect((await entityFolders.caseFolderLink(db, made.case_id)).link).toBe('https://www.dropbox.com/scl/fo/ATCREATE?dl=0');
  });

  test('ensureCaseDropboxFolder there: one ensureFolder (no humanLink asked), the row stored as path + NULL link + NULL handle and read back bound; on Dropbox the probe and the link as ever', async () => {
    await q("INSERT INTO contacts (contact_id, contact_kind, contact_name, contact_lfm_name) VALUES (504, 'person', 'Pat Path', 'Path, Pat')");
    await q("INSERT INTO case_relate (case_relate_id, case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (8004, 'bare0003', 504, 'Primary')");
    sources._setConfigured(NOLINK);
    const made = await caseService.ensureCaseDropboxFolder(db, 'bare0003');
    expect(made).toMatchObject({ existed: false, shared_link: null, stage: 'potential' });
    expect(made.path).toMatch(/Path, Pat/);
    expect(asked).toEqual([['ensureFolder', { path: made.path }, { subfolders: expect.any(Array) }]]);
    expect(asked[0][2]).not.toHaveProperty('humanLink');
    const row = (await bindings()).find((r) => r.entity_id === 'bare0003');
    expect([row.source, row.external_id, row.path_lower, row.path_display, row.human_link, row.resolve_error, !!row.resolved]).toEqual([NOLINK, null, made.path.toLowerCase(), made.path, null, null, true]);
    expect(await entityFolders.caseFolderLink(db, 'bare0003')).toMatchObject({ bound: true, path: made.path, link: null });
    expect(await caseService.ensureCaseDropboxFolder(db, 'bare0003')).toEqual({ existed: true, stage: null, path: made.path, shared_link: null });
    expect(asked).toHaveLength(1);
    expect(mockDropboxCalls).toEqual([]);   // Dropbox was never asked for anything

    sources._setConfigured('dropbox');
    const dbx = await caseService.ensureCaseDropboxFolder(db, 'bare0003');   // the row above is another source's: unbound here
    expect(dbx).toMatchObject({ existed: false, shared_link: 'https://www.dropbox.com/scl/fo/MADE0001?dl=0' });
    expect(mockDropboxCalls).toEqual(['getMetadata', 'createFolderWithOptions']);
    expect(await caseService.ensureCaseDropboxFolder(db, 'bare0003')).toEqual({ existed: true, stage: null, path: null, shared_link: 'https://www.dropbox.com/scl/fo/MADE0001?dl=0' });
    expect((await bindings()).filter((r) => r.entity_id === 'bare0003').map((r) => [r.source, r.human_link])).toEqual([['dropbox', 'https://www.dropbox.com/scl/fo/MADE0001?dl=0'], [NOLINK, null]]);
  });
});
