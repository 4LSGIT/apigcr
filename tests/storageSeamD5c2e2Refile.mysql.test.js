// tests/storageSeamD5c2e2Refile.mysql.test.js
//
/**
 * storage-seam D5c-2e-2 on real MySQL — the email-attachment filer on storage
 * that hands out keys (the Google bucket provider, unregistered today): a
 * file's name and folder are its `documents` row's, the provider moves
 * nothing, lists nothing and has no folder links.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (yc_storage_d5c2e2_test):
 * it drops and rebuilds its tables, lifted from ref/database.sql with their
 * key blocks (tests/helpers/commsArchiveSchema.js; no triggers, no FK
 * constraints).
 *
 * Real on a real pool: emailAttachmentFilingService, emailAttachmentCommsService
 * .caseFolders, filePlacementService's ladder, entityFolderService,
 * documentService and documentIngestService (the registration IS the row
 * move). A stand-in provider registered through documentSourceService that
 * answers as services/gcsDocumentProvider.js does: stat with no name and no
 * path, a move that answers the entry at the new path and checks no
 * collision, no listing, no human links.
 *
 * What it pins on the engine (a scripted query cannot):
 *   - the id stamp's UPDATE … JOIN: the key of the CONFIGURED source's row
 *     reaches mail_attachment_filings.dropbox_id byte for byte (utf8mb4_bin),
 *     a row of another source is never stamped;
 *   - a refile: the documents row's five place columns, the filing row
 *     (link, placement, path, key, document id, refiled_at), the case link and
 *     its relation, and the machine's path-link to the case the file left;
 *   - a case link the engine refuses (a trigger): the row's move is rolled back
 *     with it; and a link to the old case left by a failed try is taken back
 *     by the next one;
 *   - the registry's free name when the destination already holds the name,
 *     and for two parts of one name in one refile;
 *   - "already there" read from the row; a part found by its document id when
 *     the filing row holds no key; a part with neither failing alone;
 *   - the default folder aligned with the registry's folder names and the
 *     firm's template subfolders, and the folder picker's answer.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/storageSeamD5c2e2Refile.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2e2 npx jest tests/storageSeamD5c2e2Refile.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2e2_test npx jest tests/storageSeamD5c2e2Refile.mysql.test.js --runInBand
 */

'use strict';

const mysql = require('mysql2/promise');
const crypto = require('crypto');

const mockDropboxCalls = [];
jest.mock('../services/dropboxService', () => {
  const rec = (fn, answer) => jest.fn(async (db, arg) => { mockDropboxCalls.push(fn); return answer(arg); });
  return {
    _resolveCredential: jest.fn(async () => 8),
    getMetadata: rec('getMetadata', () => { const e = new Error('path/not_found/'); e.notFound = true; throw e; }),
    getOrCreateSharedLink: rec('getOrCreateSharedLink', () => 'https://www.dropbox.com/scl/fo/never'),
    isPathNotFoundError: (e) => !!(e && e.notFound),
    normalizePath: (p) => p,
    joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/'),
  };
});
jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/settingsService', () => ({ ...jest.requireActual('../services/settingsService'), getSetting: jest.fn(async () => null) }));
jest.mock('../services/taskService', () => ({ createTask: jest.fn(async () => ({ task_id: 77 })) }));

const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const sources = require('../services/documentSourceService');
const documents = require('../services/documentService');
const filing = require('../services/emailAttachmentFilingService');
const comms = require('../services/emailAttachmentCommsService');

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[storageSeamD5c2e2Refile.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const TABLES = ['cases', 'case_relate', 'contacts', 'app_settings', 'entity_folders', 'documents', 'document_links', 'mail_attachment_filings', 'mail_messages'];

const KEYED = 'keyed_2e2_twin';
const objects = new Set();     // the keys the bucket holds
const asked = [];              // [what, ...args] — every provider call, in order
const norm = (p) => { const parts = String(p == null ? '' : p).split('/').filter((s) => s !== ''); return parts.length ? `/${parts.join('/')}` : ''; };
const gone = (key) => Object.assign(new Error(`No such object: ${key}`), { code: 'KEYED_NO_OBJECT', status: 404 });
const noLink = () => Object.assign(new Error('this storage has no human links'), { code: 'STORAGE_NO_HUMAN_LINK' });
const entry = (key, path) => ({
  '.tag': 'file', id: key, name: path == null ? null : path.slice(path.lastIndexOf('/') + 1), path_display: path, path_lower: path == null ? null : path.toLowerCase(),
  size: 4321, server_modified: '2026-12-29T10:00:00.000Z', client_modified: '2026-12-29T10:00:00.000Z', content_hash: 'md5:1B2M2Y8AsgTpgAmY7PhCfg==', content_type: 'application/pdf', mime: 'application/pdf', rev: '1767000000000000',
});
sources.register(KEYED, {
  capabilities: Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false }),
  nameRules: Object.freeze({ duplicateNames: 'allowed', caseSensitive: true }),
  context: async () => ({}),
  joinPath: (...parts) => norm(parts.filter((x) => x != null && x !== '').join('/')),
  normalizePath: norm,
  isNotFound: (e) => !!(e && e.code === 'KEYED_NO_OBJECT'),
  async stat(db, key) { asked.push(['stat', key]); if (!objects.has(key)) throw gone(key); return entry(key, null); },
  async move(db, key, toPath) { asked.push(['move', key, toPath]); if (!objects.has(key)) throw gone(key); return { metadata: entry(key, norm(toPath)), stored: 'unchanged' }; },
  async ensureFolder(db, dest) { asked.push(['ensureFolder', dest.path]); return { externalId: null, path: norm(dest.path), existed: true, subfolders: [], humanLink: null }; },
  async list() { asked.push(['list']); throw Object.assign(new Error('a folder of this storage is listed from the registry'), { code: 'STORAGE_NO_LISTING' }); },
  async ensureSharedLink() { asked.push(['ensureSharedLink']); throw noLink(); },
  async resolveHumanLink() { asked.push(['resolveHumanLink']); throw noLink(); },
});

const CASE = 'keyCase1';
const CASE_PATH = '/Cases/Doe, Jane - keyCase1';
const OTHER = 'keyCase2';
const OTHER_PATH = '/Cases/Roe, Rick - keyCase2';
const BIN = '/Unsorted/Client Uploads/Emailed 261105 - Doe, Jane';
const DEST = `${CASE_PATH}/Client Uploads/Emailed 261105`;
const sha1 = (s) => crypto.createHash('sha1').update(s, 'utf8').digest('hex');

d('storage-seam D5c-2e-2 on real MySQL', () => {
  let db;
  let minted = 0;
  const q = async (sql, p) => (await db.query(sql, p))[0];
  const doc = async (id) => (await q('SELECT * FROM documents WHERE id = ?', [id]))[0];
  const filings = (mid = 501) => q(
    `SELECT part, link_type, link_id, placement, match_method, dropbox_path, dropbox_id, document_id, filed_by, refiled_at IS NOT NULL AS refiled
       FROM mail_attachment_filings WHERE mail_message_id = ? ORDER BY id`, [mid]);
  const links = (documentId) => q('SELECT link_type, link_id, relation, created_by FROM document_links WHERE document_id = ? ORDER BY link_type, link_id', [documentId]);
  const names = () => asked.map((c) => c[0]);

  /** A stored file: its object in the bucket and its row, written the way every writer writes one. */
  async function put(path, { source = KEYED, stored = true, key: given } = {}) {
    const key = given || `doc/00000000-0000-4000-8000-${String(++minted).padStart(12, '0')}`;
    if (stored) objects.add(key);
    const { row } = await documents.upsertFromEntry(db, source, entry(key, path), { emit: false });
    return row;
  }
  /** A filed part of message 501, as fileMessageAttachments leaves one in the unsorted folder. */
  async function filed(part, row, over = {}) {
    const f = {
      mail_message_id: 501, part: String(part), status: 'filed', filename: row ? row.name : `part${part}.pdf`, size: 4321,
      link_type: 'contact', link_id: '502', placement: 'unsorted', match_method: 'none',
      dropbox_path: row ? row.path : null, dropbox_id: row ? row.external_id : null, document_id: row ? row.id : null,
      filed_by: null, filed_at: '2026-11-05 20:00:00', ...over,
    };
    await q('INSERT INTO mail_attachment_filings SET ?', [f]);
  }
  const refile = (over = {}) => filing.refileMessageAttachments(db, { mailMessageId: 501, caseId: CASE, log: false, ...over });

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
    objects.clear(); asked.length = 0; mockDropboxCalls.length = 0; minted = 0;
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(sources._setConfigured(KEYED)).toBe(true);
    for (const t of TABLES) await q(`TRUNCATE TABLE \`${t}\``);
    await q("INSERT INTO cases (case_id, case_type, case_subtype, case_number, case_number_full) VALUES (?, 'Bankruptcy', 'Ch 7', '', ''), (?, 'Bankruptcy', 'Ch 7', '', '')", [CASE, OTHER]);
    await q(`INSERT INTO entity_folders (entity_kind, entity_id, source, external_id, path_lower, path_display, human_link, resolve_error, resolved_at) VALUES
      ('case', ?, ?, NULL, ?, ?, NULL, NULL, NOW()), ('case', ?, ?, NULL, ?, ?, NULL, NULL, NOW())`,
    [CASE, KEYED, CASE_PATH.toLowerCase(), CASE_PATH, OTHER, KEYED, OTHER_PATH.toLowerCase(), OTHER_PATH]);
  });
  afterEach(() => { jest.restoreAllMocks(); });

  // ───────────────────────────────────────────────────────────
  // The id stamp
  // ───────────────────────────────────────────────────────────

  describe('the id stamp', () => {
    test('the key of the configured source\'s row reaches the filing row byte for byte; a row of another source is never stamped', async () => {
      const mine = await put(`${BIN}/a.pdf`, { key: 'doc/AbCdEf00-0000-4000-8000-00000000000A' });
      const theirs = await put('/Old/b.pdf', { source: 'dropbox', key: 'id:DbxMixedCASE01' });
      await filed(1, mine, { dropbox_id: null });
      await filed(2, theirs, { dropbox_id: null });
      await filed(3, mine, { dropbox_id: null, status: 'filing' });
      await filing.stampDropboxIds(db, 501);
      expect((await q('SELECT part, dropbox_id FROM mail_attachment_filings ORDER BY id')).map((r) => [r.part, r.dropbox_id])).toEqual([
        ['1', 'doc/AbCdEf00-0000-4000-8000-00000000000A'], ['2', null], ['3', null],
      ]);
    });

    test('on Dropbox the same statement stamps the Dropbox row and not the keyed one; a stamped row is left alone', async () => {
      sources._setConfigured('dropbox');
      const keyed = await put(`${BIN}/a.pdf`);
      const dbx = await put('/Old/b.pdf', { source: 'dropbox', key: 'id:DbxMixedCASE01' });
      await filed(1, keyed, { dropbox_id: null });
      await filed(2, dbx, { dropbox_id: null });
      await filed(3, dbx, { dropbox_id: 'id:KEPT' });
      await filing.stampDropboxIds(db, 501);
      expect((await q('SELECT part, dropbox_id FROM mail_attachment_filings ORDER BY id')).map((r) => [r.part, r.dropbox_id])).toEqual([
        ['1', null], ['2', 'id:DbxMixedCASE01'], ['3', 'id:KEPT'],
      ]);
    });
  });

  // ───────────────────────────────────────────────────────────
  // refile
  // ───────────────────────────────────────────────────────────

  describe('refileMessageAttachments', () => {
    test('a part in the unsorted folder moves into the case: the row, the filing row and the case link agree, and nothing is asked of the provider but the move', async () => {
      const row = await put(`${BIN}/Pay Stub.PDF`);
      await filed(1, row);
      await q("INSERT INTO document_links (document_id, link_type, link_id, relation, created_by) VALUES (?, 'contact', '502', 'upload', NULL)", [row.id]);
      const out = await refile({ filedBy: 9 });

      const to = `${DEST}/Pay Stub.PDF`;
      expect(out).toMatchObject({ case_id: CASE, placement: 'case', folder_path: DEST, folder_link: null, failed: [], already_there: [] });
      expect(out.moved).toEqual([{ part: '1', filename: 'Pay Stub.PDF', path: to }]);
      expect(out.warnings).toEqual([]);
      expect(await doc(row.id)).toMatchObject({
        source: KEYED, external_id: row.external_id, name: 'Pay Stub.PDF', path: to, path_lower: to.toLowerCase(), path_hash: sha1(to.toLowerCase()), ext: 'pdf', status: 'active',
      });
      expect(await filings()).toEqual([{
        part: '1', link_type: 'case', link_id: CASE, placement: 'case', match_method: 'refiled',
        dropbox_path: to, dropbox_id: row.external_id, document_id: row.id, filed_by: 9, refiled: 1,
      }]);
      expect(await links(row.id)).toEqual([
        { link_type: 'case', link_id: CASE, relation: 'path', created_by: 9 },
        { link_type: 'contact', link_id: '502', relation: 'upload', created_by: null },
      ]);
      expect(asked).toEqual([['ensureFolder', DEST], ['move', row.external_id, to]]);
      expect(mockDropboxCalls).toEqual([]);
      expect((await q('SELECT COUNT(*) AS n FROM documents'))[0].n).toBe(1);
    });

    test('the name in the new folder is the registry\'s: a name already there, and two parts of one name, each get their own', async () => {
      const there = await put(`${DEST}/a.pdf`);
      const one = await put(`${BIN}/a.pdf`);
      const two = await put('/Unsorted/Client Uploads/Other/a.pdf');
      await filed(1, one);
      await filed(2, two);
      const out = await refile();
      expect(out.moved.map((m) => m.path)).toEqual([`${DEST}/a (1).pdf`, `${DEST}/a (2).pdf`]);
      expect((await doc(there.id)).path).toBe(`${DEST}/a.pdf`);
      expect(await doc(one.id)).toMatchObject({ name: 'a (1).pdf', path: `${DEST}/a (1).pdf`, path_hash: sha1(`${DEST}/a (1).pdf`.toLowerCase()) });
      expect(await doc(two.id)).toMatchObject({ name: 'a (2).pdf', path: `${DEST}/a (2).pdf` });
      expect((await filings()).map((f) => f.dropbox_path)).toEqual([`${DEST}/a (1).pdf`, `${DEST}/a (2).pdf`]);
      expect((await q("SELECT COUNT(*) AS n FROM documents WHERE status = 'active' GROUP BY path_hash HAVING n > 1")).length).toBe(0);
    });

    test('a file moved a second time keeps its own name: its own row does not take the name from it', async () => {
      const row = await put(`${BIN}/a.pdf`);
      await filed(1, row);
      await refile();
      expect((await doc(row.id)).path).toBe(`${DEST}/a.pdf`);
      const again = await refile({ folder: 'Court' });
      expect(again.moved.map((m) => m.path)).toEqual([`${CASE_PATH}/Court/a.pdf`]);
      const back = await refile();
      expect(back.moved.map((m) => m.path)).toEqual([`${DEST}/a.pdf`]);
    });

    test('already there is the ROW\'s folder (whatever the filing row says): no move, the row untouched, the case linked, the object checked', async () => {
      const row = await put(`${DEST}/a.pdf`);
      await filed(1, row, { dropbox_path: `${BIN}/stale.pdf` });
      const out = await refile();
      expect(out.already_there).toEqual([{ part: '1', filename: 'stale.pdf', path: `${DEST}/a.pdf` }]);
      expect(out.moved).toEqual([]);
      expect(await doc(row.id)).toMatchObject({ name: 'a.pdf', path: `${DEST}/a.pdf`, status: 'active' });
      expect(await filings()).toEqual([expect.objectContaining({ link_type: 'case', link_id: CASE, dropbox_path: `${DEST}/a.pdf`, dropbox_id: row.external_id, match_method: 'refiled' })]);
      expect(await links(row.id)).toEqual([{ link_type: 'case', link_id: CASE, relation: 'path', created_by: null }]);
      expect(names()).toEqual(['ensureFolder', 'stat']);
    });

    test('a filing row with no key is found by its document id, and the move stamps the key', async () => {
      const row = await put(`${BIN}/a.pdf`);
      await filed(1, row, { dropbox_id: null });
      const out = await refile();
      expect(out.moved).toHaveLength(1);
      expect(await filings()).toEqual([expect.objectContaining({ dropbox_id: row.external_id, document_id: row.id, dropbox_path: `${DEST}/a.pdf` })]);
    });

    test('a part with no key and no row, a deleted row, a row of other storage and an object that is gone each fail ALONE with a reason; the rest move', async () => {
      const ok = await put(`${BIN}/ok.pdf`);
      const deleted = await put(`${BIN}/deleted.pdf`);
      await q("UPDATE documents SET status = 'deleted' WHERE id = ?", [deleted.id]);
      const dbx = await put('/Old/dbx.pdf', { source: 'dropbox', key: 'id:DBX1' });
      const lost = await put(`${BIN}/lost.pdf`, { stored: false });
      await filed(1, null);
      await filed(2, deleted);
      await filed(3, dbx);
      await filed(4, lost);
      await filed(5, ok);
      const out = await refile();
      expect(out.failed).toEqual([
        { part: '1', filename: 'part1.pdf', error: 'no document record was found for it (no storage key and no row)' },
        { part: '2', filename: 'deleted.pdf', error: 'it is no longer among the firm\'s documents' },
        { part: '3', filename: 'dbx.pdf', error: 'no document record was found for it (no storage key and no row)' },
        { part: '4', filename: 'lost.pdf', error: expect.stringMatching(/No such object/) },
      ]);
      expect(out.moved).toEqual([{ part: '5', filename: 'ok.pdf', path: `${DEST}/ok.pdf` }]);
      // a part that failed is where it was: its row and its filing row untouched
      expect((await doc(lost.id)).path).toBe(`${BIN}/lost.pdf`);
      expect((await doc(dbx.id)).path).toBe('/Old/dbx.pdf');
      expect((await filings()).map((f) => [f.part, f.placement, f.refiled])).toEqual([['1', 'unsorted', 0], ['2', 'unsorted', 0], ['3', 'unsorted', 0], ['4', 'unsorted', 0], ['5', 'case', 1]]);
    });

    test('out of another case: the machine\'s path-link to the case it left goes, a person\'s link to it stays', async () => {
      const from = `${OTHER_PATH}/Client Uploads/Emailed 261105`;
      const auto = await put(`${from}/auto.pdf`);
      const person = await put(`${from}/person.pdf`);
      await filed(1, auto, { link_type: 'case', link_id: OTHER, placement: 'case' });
      await filed(2, person, { link_type: 'case', link_id: OTHER, placement: 'case' });
      await q("INSERT INTO document_links (document_id, link_type, link_id, relation, created_by) VALUES (?, 'case', ?, 'path', NULL), (?, 'case', ?, 'path', 7)", [auto.id, OTHER, person.id, OTHER]);
      const out = await refile();
      expect(out.moved).toHaveLength(2);
      expect(await links(auto.id)).toEqual([{ link_type: 'case', link_id: CASE, relation: 'path', created_by: null }]);
      expect(await links(person.id)).toEqual([
        { link_type: 'case', link_id: CASE, relation: 'path', created_by: null },
        { link_type: 'case', link_id: OTHER, relation: 'path', created_by: 7 },
      ]);
    });

    test('the case link cannot be written: nothing moved — the row is where it was with the link it had, the filing row says so, and the next try moves it', async () => {
      const from = `${OTHER_PATH}/Client Uploads/Emailed 261105`;
      const row = await put(`${from}/a.pdf`);
      await filed(1, row, { link_type: 'case', link_id: OTHER, placement: 'case' });
      await q("INSERT INTO document_links (document_id, link_type, link_id, relation, created_by) VALUES (?, 'case', ?, 'path', NULL)", [row.id, OTHER]);
      // the engine itself refuses the link: the row's upsert has run by then, in the same transaction
      await q("CREATE TRIGGER d5c2e2_no_link BEFORE INSERT ON document_links FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'link refused'");
      let out;
      try {
        out = await refile();
      } finally {
        await q('DROP TRIGGER IF EXISTS d5c2e2_no_link');
      }
      expect(out.moved).toEqual([]);
      expect(out.failed).toEqual([{ part: '1', filename: 'a.pdf', error: 'its document record could not be moved: link refused' }]);
      expect(names()).toContain('move');   // the provider was asked; it moves nothing on such storage
      const still = await doc(row.id);
      expect([still.path, still.path_lower, still.name]).toEqual([`${from}/a.pdf`, `${from}/a.pdf`.toLowerCase(), 'a.pdf']);
      expect(await links(row.id)).toEqual([{ link_type: 'case', link_id: OTHER, relation: 'path', created_by: null }]);
      expect((await filings()).map((f) => [f.link_id, f.dropbox_path, f.refiled])).toEqual([[OTHER, `${from}/a.pdf`, 0]]);

      const again = await refile();
      expect(again.failed).toEqual([]);
      expect(again.moved).toEqual([{ part: '1', filename: 'a.pdf', path: `${DEST}/a.pdf` }]);
      expect((await doc(row.id)).path).toBe(`${DEST}/a.pdf`);
      expect(await links(row.id)).toEqual([{ link_type: 'case', link_id: CASE, relation: 'path', created_by: null }]);
    });

    test('the old case\'s link could not be taken back once: the part still moved, and the next refile, finding the file in place, takes it back', async () => {
      const from = `${OTHER_PATH}/Client Uploads/Emailed 261105`;
      const row = await put(`${from}/a.pdf`);
      await filed(1, row, { link_type: 'case', link_id: OTHER, placement: 'case' });
      await q("INSERT INTO document_links (document_id, link_type, link_id, relation, created_by) VALUES (?, 'case', ?, 'path', NULL)", [row.id, OTHER]);
      jest.spyOn(documents, 'reconcilePathLinks').mockRejectedValueOnce(new Error('Lock wait timeout'));
      const out = await refile();
      expect(out.moved).toHaveLength(1);
      expect(out.failed).toEqual([]);
      expect(await links(row.id)).toEqual([
        { link_type: 'case', link_id: CASE, relation: 'path', created_by: null },
        { link_type: 'case', link_id: OTHER, relation: 'path', created_by: null },
      ]);

      const again = await refile();
      expect(again.already_there).toEqual([{ part: '1', filename: 'a.pdf', path: `${DEST}/a.pdf` }]);
      expect(again.moved).toEqual([]);
      expect(await links(row.id)).toEqual([{ link_type: 'case', link_id: CASE, relation: 'path', created_by: null }]);
    });

    test('the default folder takes the case folder\'s own names from the registry and from the firm\'s template; a person\'s pick is taken exactly', async () => {
      const tree = (subfolders) => JSON.stringify({ case: { potential: { default: '/Cases/x', subfolders } }, contact: null });
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('storage_folders', ?)", [tree([])]);
      await put(`${CASE_PATH}/ client uploads/Old/x.pdf`);
      const row = await put(`${BIN}/a.pdf`);
      await filed(1, row);
      const out = await refile();
      expect(out.folder_path).toBe(`${CASE_PATH}/ client uploads/Emailed 261105`);
      expect((await doc(row.id)).path).toBe(`${CASE_PATH}/ client uploads/Emailed 261105/a.pdf`);

      // no row names the folder: the template's spelling is the one filed into
      await q('TRUNCATE TABLE documents'); await q('TRUNCATE TABLE mail_attachment_filings');
      await q("UPDATE app_settings SET `value` = ? WHERE `key` = 'storage_folders'", [tree([' CLIENT Uploads', 'Docket - {{contact_name}}'])]);
      const second = await put(`${BIN}/b.pdf`);
      await filed(1, second);
      expect((await refile()).folder_path).toBe(`${CASE_PATH}/ CLIENT Uploads/Emailed 261105`);
      const picked = await refile({ folder: 'client uploads' });
      expect(picked.folder_path).toBe(`${CASE_PATH}/client uploads`);
      expect(names()).not.toContain('list');
      expect(names()).not.toContain('resolveHumanLink');
    });
  });

  // ───────────────────────────────────────────────────────────
  // The folder picker
  // ───────────────────────────────────────────────────────────

  describe('caseFolders (POST /api/mail/attachments/folders)', () => {
    test('a case bound by its path: the registry\'s folders and the template\'s, one answer, no provider call', async () => {
      await q("INSERT INTO contacts (contact_id, contact_name, contact_lfm_name) VALUES (502, 'Jane Doe', 'Doe, Jane')");
      await q("INSERT INTO case_relate (case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (?, 502, 'Primary')", [CASE]);
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('storage_folders', ?)", [JSON.stringify({ case: { potential: { default: '/Cases/x', subfolders: ['Client Uploads', 'Drafts - {{contact_name}}'] } }, contact: null })]);
      await put(`${CASE_PATH}/client uploads/Emailed 261105/a.pdf`);
      await put(`${CASE_PATH}/Court/Orders/2026/Signed/deep.pdf`);
      await put(`${CASE_PATH}/loose.pdf`);
      await put(`${OTHER_PATH}/Elsewhere/x.pdf`);
      await put(`${CASE_PATH}/Gone/x.pdf`).then((r) => q("UPDATE documents SET status = 'deleted' WHERE id = ?", [r.id]));
      const out = await comms.caseFolders(db, 9, { case_id: CASE });
      expect(out).toEqual({
        case_id: CASE, reason: null, truncated: false,
        folders: ['client uploads', 'client uploads/Emailed 261105', 'Court', 'Court/Orders', 'Court/Orders/2026', 'Court/Orders/2026/Signed', 'Drafts - Jane Doe'],
      });
      expect(asked).toEqual([]);
    });

    test('a case with no binding still answers no_case_folder; with nothing filed and no template rows, the code default\'s folders', async () => {
      await q('DELETE FROM entity_folders WHERE entity_id = ?', [OTHER]);
      expect(await comms.caseFolders(db, 9, { case_id: OTHER })).toEqual({ case_id: OTHER, folders: [], truncated: false, reason: 'no_case_folder' });
      expect(await comms.caseFolders(db, 9, { case_id: CASE })).toEqual({ case_id: CASE, folders: ['Client Uploads'], truncated: false, reason: null });
    });
  });
});
