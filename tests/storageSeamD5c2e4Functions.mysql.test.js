// tests/storageSeamD5c2e4Functions.mysql.test.js
//
/**
 * storage-seam D5c-2e-4 on real MySQL — the automation functions by DOCUMENT
 * NUMBER on storage that hands out keys (the Google bucket provider,
 * unregistered today): a file's name and folder are its `documents` row's, the
 * provider moves nothing, lists nothing, makes no link and fetches no URL.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (yc_storage_d5c2e4_test):
 * it drops and rebuilds its tables, lifted from ref/database.sql with their
 * key blocks (tests/helpers/commsArchiveSchema.js; no triggers, no FK
 * constraints).
 *
 * Real on a real pool: the registry (lib/internal_functions), documentService
 * (getById, freeLogicalPath, moveRow, renameRow, update, listFolder, the
 * links), documentIngestService (registerWritten, atomic), entityFolderService.
 * A stand-in provider registered through documentSourceService that answers as
 * services/gcsDocumentProvider.js does; its `remove` reads the row's status at
 * the moment it is called, which is how the delete ORDER is observed. Mocked:
 * the PDF parser, the AI service, lib/domainEvents.emit (recorded), and
 * global.fetch for the import.
 *
 * What it pins on the engine:
 *   - move: the row's five place columns and the event; a name another live
 *     row holds (letter case ignored; a deleted row does not count; the file's
 *     own row does not count) is refused, or given "(1)" with autorename; the
 *     provider failing after the free name, and the engine refusing the row
 *     write, each leave the row byte for byte as it was and a second run
 *     moves it; the machine's link to the case folder it left goes, the link
 *     to the case folder that holds it and every person's link stay;
 *   - rename: the same, in the row's own folder;
 *   - delete: the row is 'deleted' BEFORE the object is asked to go; an object
 *     that could not be removed leaves a deleted row over a stored object and
 *     a second run finishes; the links are left;
 *   - list: folders and files of a path with document_id, recursive,
 *     max_entries and truncated, deleted rows left out;
 *   - import: the row and both links in one transaction; a link the engine
 *     refuses leaves no row and no object;
 *   - parse_pdf / query_ai / storage_human_link read the row the engine holds.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/storageSeamD5c2e4Functions.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2e4 npx jest tests/storageSeamD5c2e4Functions.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2e4_test npx jest tests/storageSeamD5c2e4Functions.mysql.test.js --runInBand
 *
 * All data is made up.
 */

'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('base64');

const mysql = require('mysql2/promise');
const crypto = require('crypto');

const mockDropboxCalls = [];
jest.mock('../services/dropboxService', () => {
  const rec = (fn) => jest.fn(async () => { mockDropboxCalls.push(fn); throw new Error(`dropbox ${fn} must not be asked`); });
  return {
    _resolveCredential: rec('_resolveCredential'), getMetadata: rec('getMetadata'), listFolder: rec('listFolder'), movePath: rec('movePath'),
    renamePath: rec('renamePath'), deletePath: rec('deletePath'), downloadFile: rec('downloadFile'), saveUrl: rec('saveUrl'), getOrCreateSharedLink: rec('getOrCreateSharedLink'),
    isPathNotFoundError: () => false, isCursorResetError: () => false, isTransientError: () => false,
    normalizePath: (p) => p,
    joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/'),
  };
});
const mockEvents = [];
jest.mock('../lib/domainEvents', () => ({
  ...jest.requireActual('../lib/domainEvents'),
  emit: jest.fn((db, type, env) => { mockEvents.push([type, env && env.source, env && env.extra && env.extra.via, env && env.changes ? Object.keys(env.changes).sort() : null]); return Promise.resolve(); }),
}));
jest.mock('../services/pdfService', () => ({
  ...jest.requireActual('../services/pdfService'),
  parsePdf: jest.fn(async (buf) => ({ text: `parsed: ${buf.toString()}`, textLength: buf.length, totalPages: 1, pagesReturned: 1, truncated: false, fromMatched: null, toMatched: null })),
}));
const mockAi = { calls: [] };
jest.mock('../services/aiService', () => ({
  call: jest.fn(async (db, o) => { mockAi.calls.push(o); return { ok: true, output: 'said', json: null, usage: null, callId: 31 }; }),
}));

const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const sources = require('../services/documentSourceService');
const documents = require('../services/documentService');
const registry = require('../lib/internal_functions');

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[storageSeamD5c2e4Functions.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const TABLES = ['cases', 'entity_folders', 'documents', 'document_links'];

const KEYED = 'keyed_2e4_twin';
const objects = new Map();     // key → the text the bucket holds
const asked = [];              // [what, ...args] — every provider call, in order
const fail = {};               // what → the Error that call throws
const seenAtRemove = [];       // the row's status when the provider was asked to remove its object
const world = { db: null, minted: 0 };
const norm = (p) => { const parts = String(p == null ? '' : p).split('/').filter((s) => s !== ''); return parts.length ? `/${parts.join('/')}` : ''; };
const gone = (key) => Object.assign(new Error(`No such object: ${key}`), { code: 'KEYED_NO_OBJECT', status: 404 });
const noLink = () => Object.assign(new Error('this storage has no human links'), { code: 'STORAGE_NO_HUMAN_LINK' });
const md5 = (text) => `md5:${crypto.createHash('md5').update(String(text)).digest('base64')}`;
const sha1 = (s) => crypto.createHash('sha1').update(s, 'utf8').digest('hex');
const entry = (key, path) => ({
  '.tag': 'file', id: key, name: path == null ? null : path.slice(path.lastIndexOf('/') + 1), path_display: path, path_lower: path == null ? null : path.toLowerCase(),
  size: objects.has(key) ? String(objects.get(key)).length : null, server_modified: '2026-12-30T10:00:00.000Z', client_modified: '2026-12-30T10:00:00.000Z',
  content_hash: md5(objects.get(key)), content_type: 'application/pdf', mime: 'application/pdf', rev: '1767000000000000',
});
const need = (what, key) => {
  if (key && typeof key === 'object') throw noLink();
  if (typeof key !== 'string' || !/^doc\//.test(key)) throw Object.assign(new Error(`${what} takes a key`), { code: 'STORAGE_GCS_BAD_KEY' });
  if (fail[what]) throw fail[what];
  if (!objects.has(key)) throw gone(key);
};
sources.register(KEYED, {
  capabilities: Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false }),
  nameRules: Object.freeze({ duplicateNames: 'allowed', caseSensitive: true }),
  context: async () => ({}),
  joinPath: (...parts) => norm(parts.filter((x) => x != null && x !== '').join('/')),
  normalizePath: norm,
  isNotFound: (e) => !!(e && e.code === 'KEYED_NO_OBJECT'),
  async stat(db, key) { asked.push(['stat', key]); need('stat', key); return entry(key, null); },
  async download(db, key) { asked.push(['download', key]); need('download', key); return { buffer: Buffer.from(objects.get(key)), metadata: entry(key, null) }; },
  async move(db, key, toPath) { asked.push(['move', key, toPath]); need('move', key); return { metadata: entry(key, norm(toPath)), stored: 'unchanged' }; },
  async rename(db, key, newName) { asked.push(['rename', key, newName]); need('rename', key); return { metadata: { ...entry(key, null), name: newName }, stored: 'unchanged' }; },
  async remove(db, key) {
    asked.push(['remove', key]);
    const [rows] = await world.db.query('SELECT status FROM documents WHERE source = ? AND external_id = ?', [KEYED, key]);
    seenAtRemove.push(rows.length ? rows[0].status : '(no row)');
    need('remove', key);
    objects.delete(key);
    return { id: key, removed: true };
  },
  async upload(db, dest, content) {
    asked.push(['upload', dest.path]);
    if (fail.upload) throw fail.upload;
    const key = `doc/00000000-0000-4000-9000-${String(++world.minted).padStart(12, '0')}`;
    objects.set(key, content.toString());
    return entry(key, norm(dest.path));
  },
  async ensureSharedLink() { asked.push(['ensureSharedLink']); throw noLink(); },
  async resolveHumanLink() { asked.push(['resolveHumanLink']); throw noLink(); },
  async list() { asked.push(['list']); throw Object.assign(new Error('a folder of this storage is listed from the registry'), { code: 'STORAGE_NO_LISTING' }); },
  async importUrl() { asked.push(['importUrl']); throw Object.assign(new Error('this storage cannot fetch a URL itself'), { code: 'STORAGE_NO_IMPORT_URL' }); },
});

const INBOX = '/Law/Inbox';
const CASE_A = '/Law/Cases/Example A';
const CASE_B = '/Law/Cases/Example B';
const NO_UPDATE = "CREATE TRIGGER d5c2e4_no_update BEFORE UPDATE ON documents FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'row write refused'";
const NO_LINK = "CREATE TRIGGER d5c2e4_no_link BEFORE INSERT ON document_links FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'link refused'";

d('storage-seam D5c-2e-4 on real MySQL', () => {
  let db;
  let keyN = 0;
  const q = async (sql, p) => (await db.query(sql, p))[0];
  const doc = async (id) => (await q('SELECT * FROM documents WHERE id = ?', [id]))[0];
  const whole = async (id) => JSON.stringify(await doc(id));
  const links = (documentId) => q('SELECT link_type, link_id, relation, created_by FROM document_links WHERE document_id = ? ORDER BY link_type, link_id', [documentId]);
  const code = async (p) => { try { await p; } catch (e) { return e.code || `uncoded: ${e.message}`; } return 'no throw'; };
  /** A stored file: its object in the bucket and its row, written the way every writer writes one. */
  async function put(path, { text = '%PDF-1.7 a paper', status } = {}) {
    const key = `doc/00000000-0000-4000-8000-${String(++keyN).padStart(12, '0')}`;
    objects.set(key, text);
    const { row } = await documents.upsertFromEntry(db, KEYED, entry(key, path), { emit: false });
    if (status) await q('UPDATE documents SET status = ? WHERE id = ?', [status, row.id]);
    return row;
  }
  const bind = (caseId, path) => q(
    `INSERT INTO entity_folders (entity_kind, entity_id, source, external_id, path_lower, path_display, human_link, resolve_error, resolved_at)
     VALUES ('case', ?, ?, NULL, ?, ?, NULL, NULL, NOW())`, [caseId, KEYED, path.toLowerCase(), path]);
  const place = (p) => ({ name: p.slice(p.lastIndexOf('/') + 1), path: p, path_lower: p.toLowerCase(), path_hash: sha1(p.toLowerCase()) });

  beforeAll(async () => {
    db = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    world.db = db;
    const [[mode]] = await db.query('SELECT @@sql_mode AS m');
    if (/STRICT_TRANS_TABLES|ONLY_FULL_GROUP_BY|NO_BACKSLASH_ESCAPES/.test(mode.m)) throw new Error(`relaxed sql_mode required, got ${mode.m}`);
    await build(db, TABLES);
  }, 30000);
  afterAll(async () => {
    sources._setConfigured('dropbox');
    if (db) {
      await q('DROP TRIGGER IF EXISTS d5c2e4_no_update');
      await q('DROP TRIGGER IF EXISTS d5c2e4_no_link');
      await q('SET FOREIGN_KEY_CHECKS = 0');
      for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
      await db.end();
    }
  });
  beforeEach(async () => {
    objects.clear(); asked.length = 0; seenAtRemove.length = 0; mockDropboxCalls.length = 0; mockEvents.length = 0; mockAi.calls.length = 0;
    for (const k of Object.keys(fail)) delete fail[k];
    keyN = 0; world.minted = 0;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(sources._setConfigured(KEYED)).toBe(true);
    await q('DROP TRIGGER IF EXISTS d5c2e4_no_update');
    await q('DROP TRIGGER IF EXISTS d5c2e4_no_link');
    for (const t of TABLES) await q(`TRUNCATE TABLE \`${t}\``);
    await q("INSERT INTO cases (case_id, case_type, case_subtype) VALUES ('CA', 'Bankruptcy', 'Ch 7'), ('CB', 'Bankruptcy', 'Ch 7')");
    await bind('CA', CASE_A);
    await bind('CB', CASE_B);
  });
  afterEach(() => { jest.restoreAllMocks(); });

  // ───────────────────────────────────────────────────────────
  describe('storage_move', () => {
    test('the row is the move: its five place columns, one event, and the provider asked for the move only', async () => {
      const row = await put(`${INBOX}/Notice.PDF`);
      const to = `${CASE_A}/Docket/Notice of Hearing.pdf`;
      const r = await registry.storage_move({ document_id: String(row.id), to_path: to }, db);
      expect(await doc(row.id)).toMatchObject({ source: KEYED, external_id: row.external_id, ...place(to), ext: 'pdf', status: 'active', pending_delete_at: null });
      expect(r.output).toMatchObject({ stored: 'unchanged', document_id: Number(row.id), metadata: { id: row.external_id, name: 'Notice of Hearing.pdf', path_display: to, document_id: Number(row.id) } });
      expect(asked).toEqual([['move', row.external_id, to]]);
      expect(mockEvents).toEqual([['document.updated', 'automation', 'move', ['name', 'path_lower']]]);
      expect(mockDropboxCalls).toEqual([]);
    });

    test('a name another live row holds is refused (letter case ignored, a `missing` row counted, a `deleted` one not); autorename files it as "(1)"', async () => {
      const row = await put(`${INBOX}/Notice.pdf`);
      const there = await put(`${CASE_A}/NOTICE.pdf`);
      const before = await whole(row.id);
      const to = `${CASE_A}/Notice.pdf`;
      await expect(registry.storage_move({ document_id: row.id, to_path: to }, db)).rejects.toThrow('"Notice.pdf" is already in that folder — pass autorename: true to file it as "Notice (1).pdf"');
      expect(await whole(row.id)).toBe(before);
      expect(asked).toEqual([]);

      await q("UPDATE documents SET status = 'missing' WHERE id = ?", [there.id]);
      expect(await code(registry.storage_move({ document_id: row.id, to_path: to }, db))).toBe('STORAGE_NAME_TAKEN');
      expect(await whole(row.id)).toBe(before);

      const r = await registry.storage_move({ document_id: row.id, to_path: to, autorename: true }, db);
      expect(r.output.metadata.path_display).toBe(`${CASE_A}/Notice (1).pdf`);
      expect(await doc(row.id)).toMatchObject(place(`${CASE_A}/Notice (1).pdf`));
      expect((await doc(there.id)).path).toBe(`${CASE_A}/NOTICE.pdf`);

      await q("UPDATE documents SET status = 'deleted' WHERE id = ?", [there.id]);
      const other = await put(`${INBOX}/Other.pdf`);
      await registry.storage_move({ document_id: other.id, to_path: `${CASE_A}/notice.pdf` }, db);
      expect(await doc(other.id)).toMatchObject(place(`${CASE_A}/notice.pdf`));
    });

    test('the file\'s own row does not take its own name: a move to where it is changes nothing and announces nothing', async () => {
      const row = await put(`${INBOX}/Notice.pdf`);
      const before = await whole(row.id);
      const r = await registry.storage_move({ document_id: row.id, to_path: `${INBOX}/Notice.pdf` }, db);
      expect(r.success).toBe(true);
      expect(await whole(row.id)).toBe(before);
      expect(mockEvents).toEqual([]);
    });

    test('the provider fails after the free name: the row is as it was, and the next run moves it', async () => {
      const row = await put(`${INBOX}/Notice.pdf`);
      const before = await whole(row.id);
      const to = `${CASE_A}/Notice.pdf`;
      fail.move = new Error('bucket down');
      await expect(registry.storage_move({ document_id: row.id, to_path: to }, db)).rejects.toThrow('bucket down');
      expect(await whole(row.id)).toBe(before);
      expect(mockEvents).toEqual([]);
      delete fail.move;
      await registry.storage_move({ document_id: row.id, to_path: to }, db);
      expect(await doc(row.id)).toMatchObject(place(to));
    });

    test('the engine refuses the row write: the step fails, the row is as it was, nothing is announced, and the next run moves it', async () => {
      const row = await put(`${INBOX}/Notice.pdf`);
      const before = await whole(row.id);
      const to = `${CASE_A}/Notice.pdf`;
      await q(NO_UPDATE);
      await expect(registry.storage_move({ document_id: row.id, to_path: to }, db)).rejects.toThrow('row write refused');
      expect(await whole(row.id)).toBe(before);
      expect(asked).toEqual([['move', row.external_id, to]]);
      expect(mockEvents).toEqual([]);
      await q('DROP TRIGGER d5c2e4_no_update');
      await registry.storage_move({ document_id: row.id, to_path: to }, db);
      expect(await doc(row.id)).toMatchObject(place(to));
      expect(objects.has(row.external_id)).toBe(true);
    });

    test('links: the machine\'s link to the case folder it left goes; the case folder that holds it now, a person\'s link and an upload link stay', async () => {
      const row = await put(`${CASE_A}/Notice.pdf`);
      await q(`INSERT INTO document_links (document_id, link_type, link_id, relation, created_by) VALUES
        (?, 'case', 'CA', 'path', NULL), (?, 'case', 'CB', 'path', NULL), (?, 'case', 'CX', 'path', 6), (?, 'case', 'CY', 'upload', NULL), (?, 'contact', '9', 'upload', NULL)`,
        [row.id, row.id, row.id, row.id, row.id]);
      await registry.storage_move({ document_id: row.id, to_path: `${CASE_B}/Docs/Notice.pdf` }, db);
      expect(await links(row.id)).toEqual([
        { link_type: 'case', link_id: 'CB', relation: 'path', created_by: null },
        { link_type: 'case', link_id: 'CX', relation: 'path', created_by: 6 },
        { link_type: 'case', link_id: 'CY', relation: 'upload', created_by: null },
        { link_type: 'contact', link_id: '9', relation: 'upload', created_by: null },
      ]);
      // out of every case folder: the last machine path-link goes too; nothing is added
      await registry.storage_move({ document_id: row.id, to_path: `${INBOX}/Notice.pdf` }, db);
      expect((await links(row.id)).map((l) => l.link_id)).toEqual(['CX', 'CY', '9']);
    });

    test('a row that is deleted, missing or unknown is refused and nothing is asked of the provider', async () => {
      const dead = await put(`${INBOX}/a.pdf`, { status: 'deleted' });
      const lost = await put(`${INBOX}/b.pdf`, { status: 'missing' });
      expect(await code(registry.storage_move({ document_id: dead.id, to_path: `${CASE_A}/a.pdf` }, db))).toBe('DOCUMENT_NOT_AVAILABLE');
      expect(await code(registry.storage_move({ document_id: lost.id, to_path: `${CASE_A}/b.pdf` }, db))).toBe('DOCUMENT_NOT_AVAILABLE');
      expect(await code(registry.storage_move({ document_id: 999999, to_path: `${CASE_A}/c.pdf` }, db))).toBe('DOCUMENT_NOT_FOUND');
      expect(await code(registry.storage_move({ document_id: [dead.id], to_path: `${CASE_A}/c.pdf` }, db))).toBe('DOCUMENT_ID_INVALID');
      expect(asked).toEqual([]);
    });
  });

  // ───────────────────────────────────────────────────────────
  describe('storage_rename', () => {
    test('the name changes in the row\'s own folder; the provider\'s pathless entry is not written', async () => {
      const row = await put(`${CASE_A}/Docs/Notice.pdf`);
      const r = await registry.storage_rename({ document_id: row.id, new_name: ' Order.TXT' }, db);
      expect(await doc(row.id)).toMatchObject({ ...place(`${CASE_A}/Docs/ Order.TXT`), ext: 'txt', external_id: row.external_id, status: 'active' });
      expect(r.output).toMatchObject({ stored: 'unchanged', document_id: Number(row.id), metadata: { name: ' Order.TXT', path_display: `${CASE_A}/Docs/ Order.TXT`, path_lower: `${CASE_A}/Docs/ Order.TXT`.toLowerCase() } });
      expect(asked).toEqual([['rename', row.external_id, ' Order.TXT']]);
      expect(mockEvents).toEqual([['document.updated', 'automation', 'move', ['name', 'path_lower']]]);
      expect(await q('SELECT COUNT(*) AS n FROM documents')).toEqual([{ n: 1 }]);
    });

    test('a name a live row of the folder holds is refused; the same name in another folder is not in the way', async () => {
      const row = await put(`${CASE_A}/Docs/Notice.pdf`);
      await put(`${CASE_A}/Docs/order.pdf`);
      await put(`${CASE_A}/Other/Free.pdf`);
      const before = await whole(row.id);
      expect(await code(registry.storage_rename({ document_id: row.id, new_name: 'Order.pdf' }, db))).toBe('STORAGE_NAME_TAKEN');
      expect(await whole(row.id)).toBe(before);
      expect(asked).toEqual([]);
      await registry.storage_rename({ document_id: row.id, new_name: 'Free.pdf' }, db);
      expect((await doc(row.id)).path).toBe(`${CASE_A}/Docs/Free.pdf`);
    });

    test('the provider failing, and the engine refusing the write, leave the row as it was; the next run renames it', async () => {
      const row = await put(`${CASE_A}/Docs/Notice.pdf`);
      const before = await whole(row.id);
      fail.rename = new Error('bucket down');
      await expect(registry.storage_rename({ document_id: row.id, new_name: 'Order.pdf' }, db)).rejects.toThrow('bucket down');
      expect(await whole(row.id)).toBe(before);
      delete fail.rename;
      await q(NO_UPDATE);
      await expect(registry.storage_rename({ document_id: row.id, new_name: 'Order.pdf' }, db)).rejects.toThrow('row write refused');
      expect(await whole(row.id)).toBe(before);
      expect(mockEvents).toEqual([]);
      await q('DROP TRIGGER d5c2e4_no_update');
      await registry.storage_rename({ document_id: row.id, new_name: 'Order.pdf' }, db);
      expect(await doc(row.id)).toMatchObject(place(`${CASE_A}/Docs/Order.pdf`));
    });
  });

  // ───────────────────────────────────────────────────────────
  describe('storage_delete', () => {
    test('the row is deleted BEFORE the object is asked to go; the listing stops showing it and its links are left', async () => {
      const row = await put(`${CASE_A}/Docs/Notice.pdf`);
      await q("INSERT INTO document_links (document_id, link_type, link_id, relation, created_by) VALUES (?, 'case', 'CA', 'path', NULL)", [row.id]);
      const r = await registry.storage_delete({ document_id: row.id }, db);
      expect(seenAtRemove).toEqual(['deleted']);
      expect(asked).toEqual([['remove', row.external_id]]);
      expect(r.output).toEqual({ id: row.external_id, removed: true, document_id: Number(row.id) });
      expect(await doc(row.id)).toMatchObject({ status: 'deleted', path: `${CASE_A}/Docs/Notice.pdf`, pending_delete_at: null });
      expect(objects.has(row.external_id)).toBe(false);
      expect(mockEvents).toEqual([['document.updated', 'automation', 'edit', ['status']]]);
      expect(await links(row.id)).toHaveLength(1);
      expect((await registry.storage_list({ path: `${CASE_A}/Docs` }, db)).output.entries).toEqual([]);
    });

    test('the object could not be removed: a deleted row over a stored object, never a live row over a missing one; the second run finishes', async () => {
      const row = await put(`${CASE_A}/Docs/Notice.pdf`);
      fail.remove = new Error('bucket down');
      expect(await code(registry.storage_delete({ document_id: row.id }, db))).toBe('STORAGE_DELETE_INCOMPLETE');
      expect((await doc(row.id)).status).toBe('deleted');
      expect(objects.has(row.external_id)).toBe(true);
      delete fail.remove;
      mockEvents.length = 0;
      const r = await registry.storage_delete({ document_id: row.id }, db);
      expect(r.output).toEqual({ id: row.external_id, removed: true, document_id: Number(row.id) });
      expect(objects.has(row.external_id)).toBe(false);
      expect(seenAtRemove).toEqual(['deleted', 'deleted']);
      expect(mockEvents).toEqual([]);
      // a third run: the object is gone, and that is a delete that is done
      expect((await registry.storage_delete({ document_id: row.id }, db)).output.already_gone).toBe(true);
    });

    test('the engine refuses the row write: the object is not touched', async () => {
      const row = await put(`${CASE_A}/Docs/Notice.pdf`);
      await q(NO_UPDATE);
      await expect(registry.storage_delete({ document_id: row.id }, db)).rejects.toThrow('row write refused');
      expect(asked).toEqual([]);
      expect(objects.has(row.external_id)).toBe(true);
      expect((await doc(row.id)).status).toBe('active');
    });

    test('a path is refused there, even one that is a key: the object and its row are untouched', async () => {
      const row = await put(`${CASE_A}/Docs/Notice.pdf`);
      expect(await code(registry.storage_delete({ path: row.external_id }, db))).toBe('STORAGE_NEEDS_DOCUMENT_ID');
      expect(await code(registry.storage_delete({ path: `${CASE_A}/Docs/Notice.pdf` }, db))).toBe('STORAGE_NEEDS_DOCUMENT_ID');
      expect(asked).toEqual([]);
      expect((await doc(row.id)).status).toBe('active');
    });
  });

  // ───────────────────────────────────────────────────────────
  describe('storage_list', () => {
    test('a folder from the registry: its folders, then its files with document_id; recursive; max_entries and truncated; deleted rows left out', async () => {
      const a = await put(`${CASE_A}/b.pdf`);
      const b = await put(`${CASE_A}/a.pdf`);
      const deep = await put(`${CASE_A}/Docs/Sub/c.pdf`);
      await put(`${CASE_A}/gone.pdf`, { status: 'deleted' });
      await put(`${CASE_B}/elsewhere.pdf`);
      const flat = (await registry.storage_list({ path: `${CASE_A}/` }, db)).output;
      expect(flat.truncated).toBe(false);
      expect(flat.count).toBe(3);
      expect(flat.entries.map((e) => [e['.tag'], e.name, e.document_id])).toEqual([['folder', 'Docs', undefined], ['file', 'a.pdf', Number(b.id)], ['file', 'b.pdf', Number(a.id)]]);
      expect(flat.entries[1]).toMatchObject({ id: b.external_id, path_display: `${CASE_A}/a.pdf`, path_lower: `${CASE_A}/a.pdf`.toLowerCase() });

      // a path typed without its first "/", or with "//", is the same folder — not an empty one
      for (const typed of [CASE_A.slice(1), CASE_A.replace('/', '//'), `${CASE_A.replace(/\/([^/]+)$/, '//$1')}`]) {
        const got = (await registry.storage_list({ path: typed }, db)).output;
        expect({ typed, count: got.count, names: got.entries.map((e) => e.name) }).toEqual({ typed, count: 3, names: ['Docs', 'a.pdf', 'b.pdf'] });
      }

      const all = (await registry.storage_list({ path: CASE_A, recursive: true }, db)).output;
      expect(all.entries.filter((e) => e['.tag'] === 'file').map((e) => e.document_id)).toEqual([Number(b.id), Number(a.id), Number(deep.id)]);
      expect(all.entries.filter((e) => e['.tag'] === 'folder').map((e) => e.path_display)).toEqual([`${CASE_A}/Docs`, `${CASE_A}/Docs/Sub`]);

      const cut = (await registry.storage_list({ path: CASE_A, recursive: true, max_entries: 2 }, db)).output;
      expect(cut).toMatchObject({ count: 2, truncated: true });
      expect(asked.every((c) => c[0] === 'list')).toBe(true);
      // a listed document_id is the handle the other functions take
      await registry.storage_move({ document_id: flat.entries[1].document_id, to_path: `${CASE_B}/a.pdf` }, db);
      expect((await doc(b.id)).path).toBe(`${CASE_B}/a.pdf`);
    });

    test('the root and a link are refused', async () => {
      expect(await code(registry.storage_list({ path: '/' }, db))).toBe('DOC_FOLDER_REQUIRED');
      expect(await code(registry.storage_list({ human_link: 'https://l.example/x' }, db))).toBe('STORAGE_NO_HUMAN_LINK');
    });
  });

  // ───────────────────────────────────────────────────────────
  describe('storage_import_url', () => {
    const fetches = (body = '%PDF-1.7 fetched') => jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(body, { status: 200 }));

    test('the row and both links in one transaction; the file is then a document the other functions take', async () => {
      fetches();
      const r = await registry.storage_import_url({ url: 'https://files.example/a.pdf', filename: 'Statement.pdf', subfolder: 'Client Uploads', case_id: 'CA', contact_id: 9 }, db);
      const id = r.output.document_id;
      const to = `${CASE_A}/Client Uploads/Statement.pdf`;
      expect(r.output).toMatchObject({ status: 'complete', metadata: { path_display: to, name: 'Statement.pdf', document_id: id } });
      expect(await doc(id)).toMatchObject({ source: KEYED, external_id: r.output.metadata.id, ...place(to), ext: 'pdf', status: 'active', size: 16 });
      expect(await links(id)).toEqual([
        { link_type: 'case', link_id: 'CA', relation: 'path', created_by: null },
        { link_type: 'contact', link_id: '9', relation: 'upload', created_by: null },
      ]);
      expect(asked).toEqual([['upload', to]]);
      expect(objects.get(r.output.metadata.id)).toBe('%PDF-1.7 fetched');
      expect((await registry.parse_pdf({ document_id: id }, db)).output.text).toBe('parsed: %PDF-1.7 fetched');
    });

    test('a name already in the folder: the second file is "(1)", a second object under its own key', async () => {
      fetches();
      const one = await registry.storage_import_url({ url: 'https://files.example/a.pdf', path: `${INBOX}/a.pdf` }, db);
      const two = await registry.storage_import_url({ url: 'https://files.example/a.pdf', path: `${INBOX}/a.pdf` }, db);
      expect(two.output.metadata.path_display).toBe(`${INBOX}/a (1).pdf`);
      expect(two.output.metadata.id).not.toBe(one.output.metadata.id);
      expect(await q('SELECT name FROM documents ORDER BY id')).toEqual([{ name: 'a.pdf' }, { name: 'a (1).pdf' }]);
      expect(await links(two.output.document_id)).toEqual([]);
    });

    test('a link the engine refuses: no row, no link, and the uploaded object is removed', async () => {
      fetches();
      await q(NO_LINK);
      expect(await code(registry.storage_import_url({ url: 'https://files.example/a.pdf', path: `${INBOX}/a.pdf`, case_id: 'CA' }, db))).toBe('STORAGE_IMPORT_NOT_REGISTERED');
      expect(await q('SELECT COUNT(*) AS n FROM documents')).toEqual([{ n: 0 }]);
      expect(await q('SELECT COUNT(*) AS n FROM document_links')).toEqual([{ n: 0 }]);
      expect(asked.map((c) => c[0])).toEqual(['upload', 'remove']);
      expect(seenAtRemove).toEqual(['(no row)']);
      expect(objects.size).toBe(0);
    });

    test('a case with no folder is refused before anything is fetched', async () => {
      const f = fetches();
      await q("INSERT INTO cases (case_id, case_type, case_subtype) VALUES ('CZ', 'Bankruptcy', 'Ch 7')");
      expect(await code(registry.storage_import_url({ url: 'https://files.example/a.pdf', filename: 'a.pdf', case_id: 'CZ' }, db))).toBe('STORAGE_CASE_FOLDER_MISSING');
      expect(f).not.toHaveBeenCalled();
      expect(asked).toEqual([]);
    });
  });

  // ───────────────────────────────────────────────────────────
  describe('the readers', () => {
    test('parse_pdf and query_ai read the object by the row\'s key; query_ai\'s type is the row\'s name', async () => {
      const pdf = await put(`${CASE_A}/Notice.pdf`, { text: '%PDF-1.7 notice' });
      const img = await put(`${CASE_A}/Scan.png`, { text: 'PNG bytes' });
      expect((await registry.parse_pdf({ document_id: pdf.id }, db)).output.text).toBe('parsed: %PDF-1.7 notice');
      await registry.query_ai({ prompt: 'p', document_id: `${img.id}` }, db);
      expect(mockAi.calls[0].attachments).toEqual([{ type: 'image', media_type: 'image/png', data_base64: Buffer.from('PNG bytes').toString('base64') }]);
      expect(asked).toEqual([['download', pdf.external_id], ['download', img.external_id]]);
      // renamed in the registry: the next read takes the new name's type
      await registry.storage_rename({ document_id: img.id, new_name: 'Scan.docx' }, db);
      await expect(registry.query_ai({ prompt: 'p', document_id: img.id }, db)).rejects.toThrow('unsupported file type ".docx"');
    });

    test('storage_human_link answers the staff link to the document; a deleted document has none', async () => {
      const row = await put(`${CASE_A}/Notice.pdf`);
      const r = await registry.storage_human_link({ document_id: row.id }, db);
      expect(r.output).toEqual({ shared_link: expect.stringMatching(new RegExp(`^https://[^/]+/\\?document=${row.id}$`)), in_app: true, document_id: Number(row.id) });
      await registry.storage_delete({ document_id: row.id }, db);
      expect(await code(registry.storage_human_link({ document_id: row.id }, db))).toBe('DOCUMENT_NOT_AVAILABLE');
      expect(mockDropboxCalls).toEqual([]);
    });
  });
});
