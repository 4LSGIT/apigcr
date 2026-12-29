// tests/storageSeamD5c2cKeyUpload.mysql.test.js
//
/**
 * storage-seam D5c-2c on real MySQL — the row a staff upload registers on
 * storage that hands out a KEY.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (yc_storage_d5c2c_test):
 * it drops and rebuilds every table it touches (cases, app_settings,
 * entity_folders, documents, document_links), lifted from ref/database.sql
 * with their key blocks (tests/helpers/commsArchiveSchema.js; no triggers, no
 * FK constraints).
 *
 * The real router (POST /api/documents/upload-link, upload-commit) over HTTP
 * on a real pool, with the real ticket, entityFolderService,
 * documentIngestService and documentService; the real provider registry with
 * dropboxService stubbed, and a stand-in provider registered beside Dropbox
 * that answers a key from directUpload and whose stat knows neither a path
 * nor a name (as the Google bucket provider's does).
 *
 * What it pins on the engine (a scripted query cannot):
 *   - the row of a key upload: source, external_id (the key), name, path,
 *     path_lower, path_hash, ext, mime, size, content_hash, rev, status — and
 *     its document_links row;
 *   - the duplicate-name rule (documentService.freeLogicalPath's SELECT): a
 *     second and a third upload of one name into one folder, a name that
 *     differs only in letter case, a name with no extension; a deleted row
 *     frees its path and a row waiting out a pending delete does not; a row
 *     of ANOTHER source at the same path does not count;
 *   - a ticket committed twice writes one row and keeps its name, a renamed
 *     one included (the upsert's `path = new.path` is given the same path);
 *   - nothing in the schema refuses two live rows of one path (the index on
 *     path_hash is not unique): the rule is the commit's, and it is not atomic;
 *   - on Dropbox the same routes store the entry as the provider's stat gave it.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/storageSeamD5c2cKeyUpload.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2c npx jest tests/storageSeamD5c2cKeyUpload.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2c_test npx jest tests/storageSeamD5c2cKeyUpload.mysql.test.js --runInBand
 */

'use strict';

process.env.JWT_SECRET = 'test-secret-for-upload-tickets';

const mysql = require('mysql2/promise');
const crypto = require('crypto');
const express = require('express');

jest.mock('../services/dropboxService', () => ({
  _resolveCredential: jest.fn(async () => 8),
  getTemporaryUploadLink: jest.fn(async (db, o) => ({ link: 'https://content.dropboxapi.com/apitul/1/xyz', path: `/resolved/case folder/${o.filename}` })),
  getMetadata: jest.fn(async () => ({
    '.tag': 'file', id: 'id:DBX0001', name: 'statement (1).pdf', path_display: '/Resolved/Case Folder/statement (1).pdf', path_lower: '/resolved/case folder/statement (1).pdf',
    size: 10, rev: '0123abc', content_hash: 'c'.repeat(64), server_modified: '2026-12-29T10:00:00Z',
  })),
  isPathNotFoundError: (e) => !!(e && e.notFound),
  normalizePath: (p) => p,
  joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/'),
}));
jest.mock('../services/documentSyncService', () => ({}));
jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));
jest.mock('../lib/auth.jwtOrApiKey', () => jest.fn((req, res, next) => { req.auth = { userId: 9 }; next(); }));

const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const sources = require('../services/documentSourceService');
const documents = require('../services/documentService');
const router = require('../routes/api.documents');

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[storageSeamD5c2cKeyUpload.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const TABLES = ['cases', 'app_settings', 'entity_folders', 'documents', 'document_links'];

const KEYED = 'keyed_twin';
const objects = new Set();
let minted = 0;
const join = (base, ...segs) => [String(base == null ? '' : base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/');
sources.register(KEYED, {
  capabilities: Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false }),
  context: async () => ({}),
  joinPath: join,
  normalizePath: (p) => p,
  isNotFound: (e) => !!(e && e.code === 'KEYED_NO_OBJECT'),
  resolveHumanLink: async () => { throw new Error('never asked'); },
  async directUpload(db, dest) {
    const key = `doc/00000000-0000-4000-8000-${String(++minted).padStart(12, '0')}`;
    return { url: `https://bucket.example/${key}?sig=1`, method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, path: join(dest.path, dest.subfolder, dest.filename), externalId: key, expiresInSec: 900, maxBytes: 1024 };
  },
  async stat(db, key) {
    if (!objects.has(key)) throw Object.assign(new Error(`No such object: ${key}`), { code: 'KEYED_NO_OBJECT', status: 404 });
    return { '.tag': 'file', id: key, name: null, path_display: null, path_lower: null, size: 4321, server_modified: '2026-12-29T10:00:00.000Z', client_modified: '2026-12-29T10:00:00.000Z', content_hash: 'md5:1B2M2Y8AsgTpgAmY7PhCfg==', content_type: 'application/pdf', mime: 'application/pdf', rev: '1767000000000000' };
  },
});

const CASE_PATH = '/Cases/Doe, Jane - keyCase1';
const sha1 = (s) => crypto.createHash('sha1').update(s, 'utf8').digest('hex');

d('storage-seam D5c-2c on real MySQL', () => {
  let db; let server; let base;
  const q = async (sql, p) => (await db.query(sql, p))[0];
  const docs = () => q('SELECT id, source, external_id, name, path, path_lower, path_hash, ext, mime, size, content_hash, rev, status FROM documents ORDER BY id');
  const post = async (path, body) => {
    const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  /** link → (the browser's PUT lands) → commit. */
  async function upload(filename, scope = { case_id: 'keyCase1' }) {
    const issued = await post('/api/documents/upload-link', { ...scope, filename });
    expect(issued.status).toBe(200);
    if (issued.body.key) objects.add(issued.body.key);
    const done = await post('/api/documents/upload-commit', { ticket: issued.body.ticket });
    return { issued: issued.body, done };
  }

  beforeAll(async () => {
    db = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    const [[mode]] = await db.query('SELECT @@sql_mode AS m');
    if (/STRICT_TRANS_TABLES|ONLY_FULL_GROUP_BY|NO_BACKSLASH_ESCAPES/.test(mode.m)) throw new Error(`relaxed sql_mode required, got ${mode.m}`);
    await build(db, TABLES);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = db; next(); });
    app.use(router);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    sources._setConfigured('dropbox');
    if (server) await new Promise((r) => server.close(r));
    if (db) { await q('SET FOREIGN_KEY_CHECKS = 0'); for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); await db.end(); }
  });
  beforeEach(async () => {
    objects.clear(); minted = 0;
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(sources._setConfigured(KEYED)).toBe(true);
    for (const t of TABLES) await q(`TRUNCATE TABLE \`${t}\``);
    await q("INSERT INTO cases (case_id, case_type, case_subtype) VALUES ('keyCase1', 'Bankruptcy', 'Ch 7'), ('dbxCase1', '', '')");
    await q(`INSERT INTO entity_folders (entity_kind, entity_id, source, external_id, path_lower, path_display, human_link, resolve_error, resolved_at) VALUES
      ('case', 'keyCase1', ?, NULL, ?, ?, NULL, NULL, NOW()),
      ('case', 'dbxCase1', 'dropbox', 'id:fold1', '/resolved/case folder', '/Resolved/Case Folder', 'https://www.dropbox.com/scl/fo/LINKED01?dl=0', NULL, NOW())`,
    [KEYED, CASE_PATH.toLowerCase(), CASE_PATH]);
  });
  afterEach(() => { jest.restoreAllMocks(); });

  test('a key upload: the row is the ticket\'s path and name with the provider\'s size, hash and type, under the provider\'s name and the key', async () => {
    const { issued, done } = await upload('Statement.pdf');
    expect(done.status).toBe(201);
    const path = `${CASE_PATH}/Statement.pdf`;
    expect(await docs()).toEqual([{
      id: expect.any(Number), source: KEYED, external_id: issued.key, name: 'Statement.pdf', path, path_lower: path.toLowerCase(), path_hash: sha1(path.toLowerCase()),
      ext: 'pdf', mime: 'application/pdf', size: 4321, content_hash: 'md5:1B2M2Y8AsgTpgAmY7PhCfg==', rev: '1767000000000000', status: 'active',
    }]);
    expect(done.body.document).toMatchObject({ source: KEYED, external_id: issued.key, name: 'Statement.pdf', path });
    // under the case's stored folder path, so the link is a 'path' link; the acting user wrote it
    expect(await q('SELECT link_type, link_id, relation, created_by FROM document_links')).toEqual([{ link_type: 'case', link_id: 'keyCase1', relation: 'path', created_by: 9 }]);
    expect(done.body).toMatchObject({ link_type: 'case', link_id: 'keyCase1', relation: 'path' });
  });

  test('one name into one folder: the later rows are "name (1).ext", "name (2).ext"; letter case does not make a new name', async () => {
    const a = await upload('statement.pdf');
    const b = await upload('statement.pdf');
    const c = await upload('statement.pdf');
    const e = await upload('STATEMENT.pdf');
    expect([a, b, c, e].map((x) => x.done.status)).toEqual([201, 201, 201, 201]);
    expect((await docs()).map((r) => [r.external_id, r.name, r.path])).toEqual([
      [a.issued.key, 'statement.pdf', `${CASE_PATH}/statement.pdf`],
      [b.issued.key, 'statement (1).pdf', `${CASE_PATH}/statement (1).pdf`],
      [c.issued.key, 'statement (2).pdf', `${CASE_PATH}/statement (2).pdf`],
      [e.issued.key, 'STATEMENT (3).pdf', `${CASE_PATH}/STATEMENT (3).pdf`],
    ]);
    const rows = await docs();
    expect(new Set(rows.map((r) => r.path_hash)).size).toBe(4);
    expect(rows[1].path_hash).toBe(sha1(`${CASE_PATH}/statement (1).pdf`.toLowerCase()));
    expect(rows[1].ext).toBe('pdf');
    // every one of them is linked to the case
    expect((await q('SELECT COUNT(*) AS n FROM document_links WHERE link_type = ? AND link_id = ?', ['case', 'keyCase1']))[0].n).toBe(4);
  });

  test('a name with no extension, and one with two dots', async () => {
    await upload('README'); await upload('README');
    await upload('exhibits.tar.gz'); await upload('exhibits.tar.gz');
    expect((await docs()).map((r) => r.name)).toEqual(['README', 'README (1)', 'exhibits.tar.gz', 'exhibits.tar (1).gz']);
  });

  test('a ticket committed twice: one row, the same name — a renamed one included', async () => {
    const a = await upload('statement.pdf');
    const b = await upload('statement.pdf');
    const before = await docs();
    for (const x of [a, b, a]) {
      const again = await post('/api/documents/upload-commit', { ticket: x.issued.ticket });
      expect(again.status).toBe(201);
    }
    expect(await docs()).toEqual(before);
    expect(before.map((r) => r.name)).toEqual(['statement.pdf', 'statement (1).pdf']);
    expect((await q('SELECT COUNT(*) AS n FROM document_links'))[0].n).toBe(2);
  });

  test('a DELETED row frees its path; a row waiting out a pending delete still holds it; another source\'s row at the path does not count', async () => {
    const path = `${CASE_PATH}/statement.pdf`;
    // another provider's row at the very same path
    await q('INSERT INTO documents (source, external_id, name, path, path_lower, path_hash, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['dropbox', 'id:SAMEPATH', 'statement.pdf', path, path.toLowerCase(), sha1(path.toLowerCase()), 'active']);
    const a = await upload('statement.pdf');
    expect((await docs()).find((r) => r.external_id === a.issued.key).name).toBe('statement.pdf');

    await q('UPDATE documents SET pending_delete_at = NOW() WHERE external_id = ?', [a.issued.key]);
    const b = await upload('statement.pdf');
    expect((await docs()).find((r) => r.external_id === b.issued.key).name).toBe('statement (1).pdf');

    await q("UPDATE documents SET status = 'deleted' WHERE external_id = ?", [a.issued.key]);
    const c = await upload('statement.pdf');
    expect((await docs()).find((r) => r.external_id === c.issued.key).name).toBe('statement.pdf');

    // 'missing' is not deleted: it holds its path
    await q("UPDATE documents SET status = 'missing' WHERE external_id = ?", [c.issued.key]);
    const e = await upload('statement.pdf');
    expect((await docs()).find((r) => r.external_id === e.issued.key).name).toBe('statement (2).pdf');
  });

  test('freeLogicalPath: the row being written is not its own collision, the next key\'s is', async () => {
    const a = await upload('statement.pdf');
    const path = `${CASE_PATH}/statement.pdf`;
    expect(await documents.freeLogicalPath(db, KEYED, path, 'statement.pdf', { exceptExternalId: a.issued.key })).toEqual({ path, name: 'statement.pdf' });
    expect(await documents.freeLogicalPath(db, KEYED, path, 'statement.pdf', { exceptExternalId: 'doc/other' })).toEqual({ path: `${CASE_PATH}/statement (1).pdf`, name: 'statement (1).pdf' });
    expect(await documents.freeLogicalPath(db, KEYED, path, 'statement.pdf')).toEqual({ path: `${CASE_PATH}/statement (1).pdf`, name: 'statement (1).pdf' });
    expect(await documents.freeLogicalPath(db, 'dropbox', path, 'statement.pdf')).toEqual({ path, name: 'statement.pdf' });
    // external_id is compared exactly (utf8mb4_bin): a key differing in letter case is another row
    expect(await documents.freeLogicalPath(db, KEYED, path, 'statement.pdf', { exceptExternalId: a.issued.key.toUpperCase() })).toEqual({ path: `${CASE_PATH}/statement (1).pdf`, name: 'statement (1).pdf' });
  });

  test('the schema itself refuses nothing: two live rows of one source may hold one path (the rule is the commit\'s, and not atomic)', async () => {
    const path = `${CASE_PATH}/twice.pdf`;
    const row = (key) => q('INSERT INTO documents (source, external_id, name, path, path_lower, path_hash, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [KEYED, key, 'twice.pdf', path, path.toLowerCase(), sha1(path.toLowerCase()), 'active']);
    await row('doc/a'); await row('doc/b');
    expect((await q('SELECT COUNT(*) AS n FROM documents WHERE source = ? AND path_hash = ?', [KEYED, sha1(path.toLowerCase())]))[0].n).toBe(2);
    await expect(row('doc/a')).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });   // the one unique key: (source, external_id)
  });

  test('an upload that never landed registers nothing; a contact upload is linked as an upload', async () => {
    const issued = await post('/api/documents/upload-link', { case_id: 'keyCase1', filename: 'never.pdf' });
    const done = await post('/api/documents/upload-commit', { ticket: issued.body.ticket });
    expect(done.status).toBe(404);
    expect(await docs()).toEqual([]);

    const c = await upload('id.png', { contact_id: 1001 });
    expect(c.done.status).toBe(201);
    expect(await q('SELECT link_type, link_id, relation, created_by FROM document_links')).toEqual([{ link_type: 'contact', link_id: '1001', relation: 'upload', created_by: 9 }]);
    expect((await docs())[0]).toMatchObject({ source: KEYED, name: 'id.png', ext: 'png' });
  });

  test('on Dropbox the same routes store the entry as the provider\'s stat gave it', async () => {
    expect(sources._setConfigured('dropbox')).toBe(true);
    const issued = await post('/api/documents/upload-link', { case_id: 'dbxCase1', filename: 'statement.pdf' });
    expect(Object.keys(issued.body).sort()).toEqual(['link', 'path', 'placement', 'status', 'ticket']);
    const done = await post('/api/documents/upload-commit', { ticket: issued.body.ticket, external_id: 'id:DBX0001' });
    expect(done.status).toBe(201);
    const path = '/Resolved/Case Folder/statement (1).pdf';
    expect(await docs()).toEqual([{
      id: expect.any(Number), source: 'dropbox', external_id: 'id:DBX0001', name: 'statement (1).pdf', path, path_lower: path.toLowerCase(), path_hash: sha1(path.toLowerCase()),
      ext: 'pdf', mime: null, size: 10, content_hash: 'c'.repeat(64), rev: '0123abc', status: 'active',
    }]);
    expect(await q('SELECT link_type, link_id, relation FROM document_links')).toEqual([{ link_type: 'case', link_id: 'dbxCase1', relation: 'path' }]);
  });
});
