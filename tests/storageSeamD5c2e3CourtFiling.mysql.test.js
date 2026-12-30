// tests/storageSeamD5c2e3CourtFiling.mysql.test.js
//
/**
 * storage-seam D5c-2e-3 on real MySQL — the court-document filing sweep on
 * storage that hands out keys (the Google bucket provider, unregistered
 * today): a file's name and folder are its `documents` row's, the provider
 * moves nothing, lists nothing, and its stat knows no path.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (yc_storage_d5c2e3_test):
 * it drops and rebuilds its tables, lifted from ref/database.sql with their
 * key blocks (tests/helpers/commsArchiveSchema.js; no triggers, no FK
 * constraints).
 *
 * Real on a real pool: courtDocFilingService (sweep, evaluate, apply,
 * reconcileMoving), documentService (listFolder, freeLogicalPath,
 * getByExternal, the upsert), documentIngestService (the registration IS the
 * row move, one transaction), entityFolderService (the case folder and the
 * link's relation), emailAttachmentFilingService.templateSubfolders, lib/dbLock.
 * A stand-in provider registered through documentSourceService that answers as
 * services/gcsDocumentProvider.js does. Injected: the PDF reader and the case
 * resolver; settingsService.getSetting answers from a map.
 *
 * What it pins on the engine:
 *   - a file filed: the row's five place columns, its case link and relation,
 *     court_doc_files (status, paths, the content hash from the download) and
 *     the entry's claim; the Docket folder from the firm's template and from
 *     the registry's own spelling; nothing asked of the provider but the
 *     download and the move;
 *   - a taken name (letter case ignored, a `missing` row counted, a `deleted`
 *     one not): review, never a rename;
 *   - a half-finished apply and the next run: a link the engine refuses rolls
 *     the row's move back; a run that died after the registration is settled
 *     from the row; a registration whose answer was lost is read from the row;
 *     a row left `moving` with the file still in the folder goes back to review;
 *   - report mode leaves every table byte for byte as it was;
 *   - paging over two calls, dry (skip) and live, and the deadline;
 *   - a second copy goes to "Already filed" under the registry's free name.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/storageSeamD5c2e3CourtFiling.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2e3 npx jest tests/storageSeamD5c2e3CourtFiling.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2e3_test npx jest tests/storageSeamD5c2e3CourtFiling.mysql.test.js --runInBand
 *
 * All data is made up.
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
    listFolder: rec('listFolder', () => ({ entries: [], count: 0, truncated: false })),
    isPathNotFoundError: (e) => !!(e && e.notFound),
    normalizePath: (p) => p,
    joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/'),
  };
});
const mockSettings = {};
jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));
jest.mock('../services/settingsService', () => ({
  ...jest.requireActual('../services/settingsService'),
  getSetting: jest.fn(async (db, k) => (Object.prototype.hasOwnProperty.call(mockSettings, k) ? mockSettings[k] : null)),
}));

const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const sources = require('../services/documentSourceService');
const documents = require('../services/documentService');
const ingest = require('../services/documentIngestService');
const svc = require('../services/courtDocFilingService');

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[storageSeamD5c2e3CourtFiling.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const TABLES = ['cases', 'case_relate', 'contacts', 'app_settings', 'entity_folders', 'documents', 'document_links', 'court_doc_files', 'court_docket_entries', 'email_log'];

const KEYED = 'keyed_2e3_twin';
const objects = new Map();     // key → the text the bucket holds
const asked = [];              // [what, ...args] — every provider call, in order
const norm = (p) => { const parts = String(p == null ? '' : p).split('/').filter((s) => s !== ''); return parts.length ? `/${parts.join('/')}` : ''; };
const gone = (key) => Object.assign(new Error(`No such object: ${key}`), { code: 'KEYED_NO_OBJECT', status: 404 });
const md5 = (text) => `md5:${crypto.createHash('md5').update(String(text)).digest('base64')}`;
const entry = (key, path, mod = '2026-12-24T10:00:00.000Z') => ({
  '.tag': 'file', id: key, name: path == null ? null : path.slice(path.lastIndexOf('/') + 1), path_display: path, path_lower: path == null ? null : path.toLowerCase(),
  size: 4321, server_modified: mod, client_modified: mod, content_hash: md5(objects.get(key)), content_type: 'application/pdf', mime: 'application/pdf', rev: '1767000000000000',
});
sources.register(KEYED, {
  capabilities: Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false }),
  nameRules: Object.freeze({ duplicateNames: 'allowed', caseSensitive: true }),
  context: async () => ({}),
  joinPath: (...parts) => norm(parts.filter((x) => x != null && x !== '').join('/')),
  normalizePath: norm,
  isNotFound: (e) => !!(e && e.code === 'KEYED_NO_OBJECT'),
  async stat(db, key) { asked.push(['stat', key]); if (!objects.has(key)) throw gone(key); return entry(key, null); },
  async download(db, key) { asked.push(['download', key]); if (!objects.has(key)) throw gone(key); return { buffer: Buffer.from(objects.get(key)), metadata: entry(key, null) }; },
  async move(db, key, toPath) { asked.push(['move', key, toPath]); if (!objects.has(key)) throw gone(key); return { metadata: entry(key, norm(toPath)), stored: 'unchanged' }; },
  async ensureFolder(db, dest) { asked.push(['ensureFolder', dest.path]); return { externalId: null, path: norm(dest.path), existed: true, subfolders: [], humanLink: null }; },
  async list() { asked.push(['list']); throw Object.assign(new Error('a folder of this storage is listed from the registry'), { code: 'STORAGE_NO_LISTING' }); },
});

const NOW = new Date('2026-12-24T15:00:00Z');
const INBOX = '/Law/ To Sort';
const CASE = 'C1';
const CASE_PATH = '/Law/Cases/Example - 99-40786';
const DOCKET = `${CASE_PATH}/Docket - Sam Example - 99-40786`;
const N54 = '99-40786 - 054 - Notice of Hearing.pdf';
const N55 = '99-40786 - 055 - Order Granting Motion.pdf';
const N56 = '99-40786 - 056 - Trustee Report.pdf';
const sha1 = (s) => crypto.createHash('sha1').update(s, 'utf8').digest('hex');
const stamp = (doc, filed = '12/21/26') => `99-40786-abc    Doc ${doc}    Filed ${filed}    Entered ${filed} 11:26:57    Page 1 of 1`;
const nef = (doc, docketText) => [
  'Notice of Electronic Filing',
  'The following transaction was received from Roe, Pat entered on 12/21/2026 at 11:26 AM EST and filed on 12/21/2026',
  'Case Name: Sam Example',
  'Case Number: 99-40786-abc',
  `Document Number: ${doc}`,
  '',
  'Docket Text:',
  docketText,
  '',
  'The following document(s) are associated with this transaction:',
].join('\n');

d('storage-seam D5c-2e-3 on real MySQL', () => {
  let db;
  let minted = 0;
  const q = async (sql, p) => (await db.query(sql, p))[0];
  const doc = async (id) => (await q('SELECT * FROM documents WHERE id = ?', [id]))[0];
  const links = (documentId) => q('SELECT link_type, link_id, relation, created_by FROM document_links WHERE document_id = ? ORDER BY link_type, link_id', [documentId]);
  const courtFiles = () => q('SELECT * FROM court_doc_files ORDER BY id');
  const names = () => asked.map((c) => c[0]);
  const deps = (over = {}) => ({
    parsePdf: async (buffer) => ({ text: buffer.toString(), totalPages: 1 }),
    resolveCase: async (_db, docket) => (docket === '99-40786-abc' ? { found: true, case_id: CASE } : { found: false, case_id: null }),
    ...over,
  });
  const live = (o = {}, over = {}, on = db) => svc.sweep(on, { dryRun: false, now: NOW, ...o }, deps(over));
  const dry = (o = {}, over = {}) => svc.sweep(db, { dryRun: true, now: NOW, ...o }, deps(over));
  const later = (h) => new Date(NOW.getTime() + h * 3600e3);
  const addNotice = (id, docNo, docketText) => q(
    'INSERT INTO email_log (id, source, message_id, from_email, subject, body, processed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, 'twin', `m-${id}`, 'ecf@mieb.uscourts.gov', 'Ch-7 99-40786-abc Sam Example', nef(docNo, docketText), '2026-12-21 16:26:00'],
  );
  /** A stored file: its object in the bucket and its row, written the way every writer writes one. */
  async function put(path, { text = 'not a court paper', mod } = {}) {
    const key = `doc/00000000-0000-4000-8000-${String(++minted).padStart(12, '0')}`;
    objects.set(key, text);
    const { row } = await documents.upsertFromEntry(db, KEYED, entry(key, path, mod), { emit: false });
    return row;
  }
  /** Every table, row for row, as text. */
  async function snapshot() {
    const out = {};
    for (const t of TABLES) out[t] = JSON.stringify(await q(`SELECT * FROM \`${t}\` ORDER BY 1`));
    return out;
  }
  /** `db` whose one statement `sql` throws the first time it is issued. */
  function failingOnce(sql) {
    let done = false;
    return {
      getConnection: () => db.getConnection(),
      query: (s, p) => {
        if (s === sql && !done) { done = true; return Promise.reject(new Error('connection lost')); }
        return db.query(s, p);
      },
    };
  }

  beforeAll(async () => {
    db = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    const [[mode]] = await db.query('SELECT @@sql_mode AS m');
    if (/STRICT_TRANS_TABLES|ONLY_FULL_GROUP_BY|NO_BACKSLASH_ESCAPES/.test(mode.m)) throw new Error(`relaxed sql_mode required, got ${mode.m}`);
    await build(db, TABLES);
  }, 30000);
  afterAll(async () => {
    sources._setConfigured('dropbox');
    if (db) { await q('SET FOREIGN_KEY_CHECKS = 0'); for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); await db.end(); }
  });
  beforeEach(async () => {
    objects.clear(); asked.length = 0; mockDropboxCalls.length = 0; minted = 0;
    for (const k of Object.keys(mockSettings)) delete mockSettings[k];
    Object.assign(mockSettings, { court_docs_inbox_path: INBOX, court_docs_filing_enabled: '1' });
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(sources._setConfigured(KEYED)).toBe(true);
    await q('DROP TRIGGER IF EXISTS d5c2e3_no_link');
    for (const t of TABLES) await q(`TRUNCATE TABLE \`${t}\``);
    await q("INSERT INTO cases (case_id, case_type, case_subtype, case_number, case_number_full) VALUES (?, 'Bankruptcy', 'Ch 7', '99-40786', '99-40786-abc')", [CASE]);
    await q("INSERT INTO contacts (contact_id, contact_name, contact_lfm_name) VALUES (502, 'Sam Example', 'Example, Sam')");
    await q("INSERT INTO case_relate (case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (?, 502, 'Primary')", [CASE]);
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('storage_folders', ?)",
      [JSON.stringify({ case: { active: { default: '/Law/Cases/x', subfolders: ['Docket - {{contact_name}} - {{case_number}}', 'Drafts/Old'] } }, contact: null })]);
    await q(`INSERT INTO entity_folders (entity_kind, entity_id, source, external_id, path_lower, path_display, human_link, resolve_error, resolved_at)
             VALUES ('case', ?, ?, NULL, ?, ?, NULL, NULL, NOW())`, [CASE, KEYED, CASE_PATH.toLowerCase(), CASE_PATH]);
    await addNotice(1, 54, 'Notice of Hearing Filed by Debtor Sam Example (Roe, Pat)');
    await addNotice(2, 55, 'Order Granting Motion');
    await addNotice(3, 56, 'Trustee Report');
  });
  afterEach(() => { jest.restoreAllMocks(); });

  // ───────────────────────────────────────────────────────────
  // sweep → evaluate → apply
  // ───────────────────────────────────────────────────────────

  describe('a file is filed', () => {
    test('the row is the move: its place, its case link, the file row and the entry\'s claim agree, and the provider is asked for the bytes and the move only', async () => {
      const row = await put(`${INBOX}/show_temp.pdf`, { text: stamp(54) });
      await put(`${INBOX}/Already filed/older.pdf`, { text: stamp(54) });   // a folder of the inbox is not a candidate
      await put('/Law/ To Sort Else/x.pdf', { text: stamp(55) });           // nor is a sibling folder that starts the same
      const out = await live();

      const to = `${DOCKET}/${N54}`;
      expect(out).toMatchObject({ ok: true, dryRun: false, inbox: INBOX, seen: 2, considered: 1, counts: { file: 1, duplicate: 0, review: 0 }, reconciled: { filed: 0, review: 0, left: 0 } });
      expect(out.more).toBeUndefined();
      expect(out.truncated).toBeUndefined();
      expect(out.results).toEqual([expect.objectContaining({ name: 'show_temp.pdf', externalId: row.external_id, action: 'file', filedName: N54, toPath: to, applied: true })]);
      expect(await doc(row.id)).toMatchObject({
        source: KEYED, external_id: row.external_id, name: N54, path: to, path_lower: to.toLowerCase(), path_hash: sha1(to.toLowerCase()), ext: 'pdf', status: 'active', size: 4321,
      });
      expect(await links(row.id)).toEqual([{ link_type: 'case', link_id: CASE, relation: 'path', created_by: null }]);
      const [f] = await courtFiles();
      expect(f).toMatchObject({
        inbox_external_id: row.external_id, status: 'filed', reason: null, docket_key: '99-40786#54', case_id: CASE,
        original_name: 'show_temp.pdf', from_path: `${INBOX}/show_temp.pdf`, to_path: to, filed_name: N54, attempts: 1,
        content_hash: md5(stamp(54)), size_bytes: 4321,
      });
      expect(f.filed_at.toISOString()).toBe('2026-12-24T15:00:00.000Z');
      expect(await q('SELECT docket_key, case_id, file_id FROM court_docket_entries')).toEqual([{ docket_key: '99-40786#54', case_id: CASE, file_id: f.id }]);
      expect(asked).toEqual([['download', row.external_id], ['move', row.external_id, to]]);
      expect(mockDropboxCalls).toEqual([]);

      // filed: the file is no longer in the folder's listing, and nothing is looked at again
      asked.length = 0;
      const again = await live();
      expect(again).toMatchObject({ seen: 1, considered: 0, results: [] });
      expect(asked).toEqual([]);
    });

    test('the Docket folder: the registry\'s own spelling of the template\'s folder wins; with no template and no row it is "Docket - <case number>"', async () => {
      const spelled = `${CASE_PATH}/DOCKET - sam example - 99-40786`;
      await put(`${spelled}/Sub/old.pdf`);
      const one = await put(`${INBOX}/a.pdf`, { text: stamp(54) });
      expect((await live()).results[0]).toMatchObject({ action: 'file', toPath: `${spelled}/${N54}` });
      expect((await doc(one.id)).path).toBe(`${spelled}/${N54}`);

      await q('TRUNCATE TABLE documents');
      const two = await put(`${INBOX}/b.pdf`, { text: stamp(55) });
      asked.length = 0;
      const out = await live({}, { templateFolders: async () => { throw new Error('no template'); } });
      const made = `${CASE_PATH}/Docket - 99-40786`;
      expect(out.results[0]).toMatchObject({ action: 'file', toPath: `${made}/${N55}` });
      expect((await doc(two.id)).path).toBe(`${made}/${N55}`);
      expect(asked).toEqual([['download', two.external_id], ['ensureFolder', made], ['move', two.external_id, `${made}/${N55}`]]);
    });

    test('a Docket folder of the rows that is not the template\'s makes two: a person picks, nothing is moved', async () => {
      await put(`${CASE_PATH}/Docket 99-40786 old/x.pdf`);
      const row = await put(`${INBOX}/a.pdf`, { text: stamp(54) });
      expect((await live()).results[0]).toMatchObject({ action: 'review', reason: 'docket_folder_ambiguous' });
      expect((await doc(row.id)).path).toBe(`${INBOX}/a.pdf`);
      expect(names()).toEqual(['download']);
    });
  });

  // ───────────────────────────────────────────────────────────
  // A taken name
  // ───────────────────────────────────────────────────────────

  describe('a taken name', () => {
    test('held by a live row in another letter case, or by a missing row: review, never a rename; a deleted row holds nothing', async () => {
      const holder = await put(`${DOCKET}/${N54.toUpperCase()}`);
      const row = await put(`${INBOX}/a.pdf`, { text: stamp(54) });
      const out = await live();
      expect(out.results[0]).toMatchObject({ action: 'review', reason: 'name_taken', filedName: N54 });
      expect(out.results[0].toPath).toBeUndefined();
      expect((await doc(row.id)).path).toBe(`${INBOX}/a.pdf`);
      expect(await links(row.id)).toEqual([]);
      expect(names()).toEqual(['download']);
      // a review's row holds the hash too: the listing gave none, the download did
      expect(await q('SELECT status, reason, to_path, content_hash FROM court_doc_files')).toEqual([{ status: 'review', reason: 'name_taken', to_path: null, content_hash: md5(stamp(54)) }]);
      expect(await q('SELECT COUNT(*) AS n FROM court_docket_entries')).toEqual([{ n: 0 }]);

      // a row the registry has not promoted to deleted still holds its name (it is in no listing)
      await q("UPDATE documents SET status = 'missing' WHERE id = ?", [holder.id]);
      await q('TRUNCATE TABLE court_doc_files');
      expect((await live()).results[0]).toMatchObject({ action: 'review', reason: 'name_taken' });

      await q("UPDATE documents SET status = 'deleted' WHERE id = ?", [holder.id]);
      await q('TRUNCATE TABLE court_doc_files');
      expect((await live()).results[0]).toMatchObject({ action: 'file', toPath: `${DOCKET}/${N54}` });
      expect((await doc(row.id)).name).toBe(N54);
    });

    test('taken between the plan and the move: the name is asked for again at the move, and the file stays', async () => {
      const row = await put(`${INBOX}/a.pdf`, { text: stamp(54) });
      let taken = false;
      const real = documents.freeLogicalPath;
      jest.spyOn(documents, 'freeLogicalPath').mockImplementation(async (...a) => {
        const ans = await real(...a);
        if (!taken) { taken = true; await put(`${DOCKET}/${N54}`); }   // someone files that name once the plan is made
        return ans;
      });
      const out = await live();
      expect(out.results[0]).toMatchObject({ action: 'review', reason: 'name_taken', detail: 'the name is already held in that folder' });
      expect((await doc(row.id)).path).toBe(`${INBOX}/a.pdf`);
      expect(names()).toEqual(['download']);
      expect(await q('SELECT status, reason FROM court_doc_files')).toEqual([{ status: 'review', reason: 'name_taken' }]);
      expect(await q('SELECT file_id FROM court_docket_entries')).toEqual([{ file_id: null }]);
    });
  });

  // ───────────────────────────────────────────────────────────
  // A half-finished apply, and the next run
  // ───────────────────────────────────────────────────────────

  describe('a half-finished apply converges', () => {
    test('the case link cannot be written: the row\'s move is rolled back with it, the file row says storage_error, and the next try files it', async () => {
      const row = await put(`${INBOX}/a.pdf`, { text: stamp(54) });
      await q("CREATE TRIGGER d5c2e3_no_link BEFORE INSERT ON document_links FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'link refused'");
      let out;
      try {
        out = await live();
      } finally {
        await q('DROP TRIGGER IF EXISTS d5c2e3_no_link');
      }
      expect(out.results[0]).toMatchObject({ action: 'review', reason: 'storage_error', detail: expect.stringMatching(/its document record could not be moved: .*link refused/) });
      expect(out.counts).toEqual({ file: 0, duplicate: 0, review: 1 });
      expect(await doc(row.id)).toMatchObject({ name: 'a.pdf', path: `${INBOX}/a.pdf`, path_hash: sha1(`${INBOX}/a.pdf`.toLowerCase()) });
      expect(await links(row.id)).toEqual([]);
      expect(await q('SELECT status, reason, attempts FROM court_doc_files')).toEqual([{ status: 'review', reason: 'storage_error', attempts: 1 }]);
      expect(await q('SELECT file_id FROM court_docket_entries')).toEqual([{ file_id: null }]);

      expect((await live({ now: later(5) })).considered).toBe(0);            // not yet
      const next = await live({ now: later(7) });
      expect(next.results[0]).toMatchObject({ action: 'file', toPath: `${DOCKET}/${N54}` });
      expect((await doc(row.id)).path).toBe(`${DOCKET}/${N54}`);
      expect(await links(row.id)).toEqual([{ link_type: 'case', link_id: CASE, relation: 'path', created_by: null }]);
      const [f] = await courtFiles();
      expect(f).toMatchObject({ status: 'filed', reason: null, attempts: 2 });
      expect(await q('SELECT file_id FROM court_docket_entries')).toEqual([{ file_id: f.id }]);
    });

    test('a run that died after the registration: the next one reads the ROW, finishes the file row and the claim, and asks the provider nothing', async () => {
      const row = await put(`${INBOX}/a.pdf`, { text: stamp(54) });
      await expect(live({}, {}, failingOnce(svc.SQL.setEntryFile))).rejects.toThrow('connection lost');
      const to = `${DOCKET}/${N54}`;
      expect((await doc(row.id)).path).toBe(to);
      expect(await links(row.id)).toEqual([{ link_type: 'case', link_id: CASE, relation: 'path', created_by: null }]);
      expect(await q('SELECT status, to_path FROM court_doc_files')).toEqual([{ status: 'moving', to_path: to }]);
      expect(await q('SELECT file_id FROM court_docket_entries')).toEqual([{ file_id: null }]);

      asked.length = 0;
      const next = await live({ now: later(1) });
      expect(next.reconciled).toEqual({ filed: 1, review: 0, left: 0 });
      expect(next.considered).toBe(0);
      expect(asked).toEqual([]);
      const [f] = await courtFiles();
      expect(f).toMatchObject({ status: 'filed', reason: null, to_path: to });
      expect(f.filed_at.toISOString()).toBe(later(1).toISOString());
      expect(await q('SELECT file_id FROM court_docket_entries')).toEqual([{ file_id: f.id }]);
      expect(await links(row.id)).toHaveLength(1);
    });

    test('a run that died between the claim and filed leaves a moving row, and the next one settles it', async () => {
      await put(`${INBOX}/a.pdf`, { text: stamp(54) });
      await expect(live({}, {}, failingOnce(svc.SQL.markFiled))).rejects.toThrow('connection lost');
      const [mid] = await courtFiles();
      expect(mid.status).toBe('moving');
      expect(await q('SELECT file_id FROM court_docket_entries')).toEqual([{ file_id: mid.id }]);
      expect((await live({ now: later(1) })).reconciled).toEqual({ filed: 1, review: 0, left: 0 });
      expect(await q('SELECT status FROM court_doc_files')).toEqual([{ status: 'filed' }]);
      expect(await q('SELECT file_id FROM court_docket_entries')).toEqual([{ file_id: mid.id }]);
    });

    test('a registration whose answer was lost: where the row IS decides — filed at once', async () => {
      const row = await put(`${INBOX}/a.pdf`, { text: stamp(54) });
      const register = async (pool, o) => { await ingest.registerWrittenSafe(pool, o); return { ok: false, error: 'socket hang up' }; };
      const out = await live({}, { register });
      expect(out.results[0]).toMatchObject({ action: 'file', toPath: `${DOCKET}/${N54}` });
      expect((await doc(row.id)).path).toBe(`${DOCKET}/${N54}`);
      const [f] = await courtFiles();
      expect(f).toMatchObject({ status: 'filed', to_path: `${DOCKET}/${N54}` });
      expect(await q('SELECT file_id FROM court_docket_entries')).toEqual([{ file_id: f.id }]);
      expect(names()).toEqual(['download', 'move']);   // no stat: its answer has no path
    });

    test('a row left moving with the file still in the folder goes back to review; a row whose file is no longer a live document is left', async () => {
      const row = await put(`${INBOX}/a.pdf`, { text: stamp(54) });
      jest.spyOn(sources.get(KEYED), 'move').mockImplementation(async (pool, key) => { asked.push(['move', key]); throw gone(key); });
      await expect(live({}, {}, failingOnce(svc.SQL.markReview))).rejects.toThrow('connection lost');
      expect(await q('SELECT status FROM court_doc_files')).toEqual([{ status: 'moving' }]);
      expect((await doc(row.id)).path).toBe(`${INBOX}/a.pdf`);

      // the file's row is gone from the live documents: nobody can say where it is
      await q("UPDATE documents SET status = 'deleted' WHERE id = ?", [row.id]);
      expect((await live({ now: later(1) })).reconciled).toEqual({ filed: 0, review: 0, left: 1 });
      expect(await q('SELECT status FROM court_doc_files')).toEqual([{ status: 'moving' }]);

      await q("UPDATE documents SET status = 'active' WHERE id = ?", [row.id]);
      asked.length = 0;
      const next = await live({ now: later(2) });
      expect(next.reconciled).toEqual({ filed: 0, review: 1, left: 0 });
      expect(next.considered).toBe(0);   // just seen: retried after the usual wait
      expect(asked).toEqual([]);
      expect(await q('SELECT status, reason, detail FROM court_doc_files')).toEqual([{ status: 'review', reason: 'move_unconfirmed', detail: null }]);

      jest.restoreAllMocks();
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const last = await live({ now: later(9) });
      expect(last.results[0]).toMatchObject({ action: 'file' });
      expect((await doc(row.id)).path).toBe(`${DOCKET}/${N54}`);
    });

    test('the object is gone from the bucket: the move fails, the row is where it was, storage_error', async () => {
      const row = await put(`${INBOX}/a.pdf`, { text: stamp(54) });
      const download = sources.get(KEYED).download;
      jest.spyOn(sources.get(KEYED), 'download').mockImplementation(async (pool, key) => { const got = await download(pool, key); objects.delete(key); return got; });
      const out = await live();
      expect(out.results[0]).toMatchObject({ action: 'review', reason: 'storage_error', detail: expect.stringMatching(/No such object/) });
      expect((await doc(row.id)).path).toBe(`${INBOX}/a.pdf`);
      expect(await q('SELECT status, reason FROM court_doc_files')).toEqual([{ status: 'review', reason: 'storage_error' }]);
    });
  });

  // ───────────────────────────────────────────────────────────
  // Report mode
  // ───────────────────────────────────────────────────────────

  describe('report mode', () => {
    test('writes nothing: every table is byte for byte as it was, and the provider is asked for bytes only — dry by request and dry by the switch', async () => {
      await put(`${INBOX}/a.pdf`, { text: stamp(54), mod: '2026-12-24T10:00:00.000Z' });
      await put(`${INBOX}/b.pdf`, { text: stamp(54), mod: '2026-12-24T10:01:00.000Z' });      // the same bytes again: a second copy
      await put(`${INBOX}/c.pdf`, { text: stamp(55), mod: '2026-12-24T10:02:00.000Z' });
      await put(`${DOCKET}/${N55}`);                                                         // its name is taken
      await put(`${INBOX}/d.pdf`, { text: 'no stamp at all', mod: '2026-12-24T10:03:00.000Z' });
      const before = await snapshot();

      const out = await dry();
      expect(out).toMatchObject({ dryRun: true, forcedDryRun: false, considered: 4, counts: { file: 1, duplicate: 1, review: 2 } });
      expect(out.reconciled).toBeUndefined();
      expect(out.results.map((r) => [r.name, r.action, r.reason, r.applied])).toEqual([
        ['a.pdf', 'file', undefined, false],
        ['b.pdf', 'duplicate', 'already_filed', false],
        ['c.pdf', 'review', 'name_taken', false],
        ['d.pdf', 'review', 'no_stamp', false],
      ]);
      expect(out.results[1].toPath).toBe(`${INBOX}/Already filed/b.pdf`);
      expect(await snapshot()).toEqual(before);
      expect([...new Set(names())]).toEqual(['download']);
      expect(asked).toHaveLength(4);

      // the switch off: a caller asking for a live run gets a report
      mockSettings.court_docs_filing_enabled = '0';
      asked.length = 0;
      const forced = await live();
      expect(forced).toMatchObject({ dryRun: true, forcedDryRun: true, counts: { file: 1, duplicate: 1, review: 2 } });
      expect(await snapshot()).toEqual(before);
      expect([...new Set(names())]).toEqual(['download']);
    });
  });

  // ───────────────────────────────────────────────────────────
  // Paging
  // ───────────────────────────────────────────────────────────

  describe('paging', () => {
    const three = async () => {
      // oldest first by the file's own time, whatever the names say
      const c = await put(`${INBOX}/c.pdf`, { text: stamp(54), mod: '2026-12-24T10:00:00.000Z' });
      const b = await put(`${INBOX}/b.pdf`, { text: stamp(55), mod: '2026-12-24T10:01:00.000Z' });
      const a = await put(`${INBOX}/a.pdf`, { text: stamp(56), mod: '2026-12-24T10:02:00.000Z' });
      return { a, b, c };
    };

    test('a dry run in two calls: the limit says more, skip gives the rest, and nothing is written', async () => {
      const { a, b, c } = await three();
      const before = await snapshot();
      const one = await dry({ limit: 2 });
      expect(one.results.map((r) => r.externalId)).toEqual([c.external_id, b.external_id]);
      expect(one).toMatchObject({ seen: 3, considered: 2, more: true });
      const two = await dry({ limit: 2, skip: one.results.map((r) => r.externalId) });
      expect(two.results.map((r) => r.externalId)).toEqual([a.external_id]);
      expect(two.considered).toBe(1);
      expect(two.more).toBeUndefined();
      expect(await snapshot()).toEqual(before);
    });

    test('a live run in two calls: the files filed by the first leave the folder and the second takes the next, in the same order', async () => {
      const { a, b, c } = await three();
      const one = await live({ limit: 2 });
      expect(one.results.map((r) => [r.externalId, r.action])).toEqual([[c.external_id, 'file'], [b.external_id, 'file']]);
      expect(one.more).toBe(true);
      const two = await live({ limit: 2 });
      expect(two).toMatchObject({ seen: 1, considered: 1 });
      expect(two.results.map((r) => [r.externalId, r.action])).toEqual([[a.external_id, 'file']]);
      expect(two.more).toBeUndefined();
      expect((await q('SELECT name FROM documents ORDER BY id')).map((r) => r.name)).toEqual([N54, N55, N56]);
    });

    test('a deadline: no file is started at or after it, and the sweep says more', async () => {
      const { c } = await three();
      let t = 1000;
      const out = await live({ deadlineMs: 1002 }, { clock: () => t++ });   // 1000, 1001 start a file; 1002 does not
      expect(out.results.map((r) => r.externalId)).toEqual([c.external_id, expect.any(String)]);
      expect(out).toMatchObject({ considered: 2, more: true });
      expect(await q("SELECT COUNT(*) AS n FROM court_doc_files WHERE status = 'filed'")).toEqual([{ n: 2 }]);
    });
  });

  // ───────────────────────────────────────────────────────────
  // A second copy
  // ───────────────────────────────────────────────────────────

  describe('a second copy', () => {
    test('the same bytes go to Already filed under the registry\'s free name, with no case link; other bytes are key_taken', async () => {
      const first = await put(`${INBOX}/one.pdf`, { text: stamp(54) });
      expect((await live()).counts.file).toBe(1);
      await put(`${INBOX}/Already filed/two.pdf`);                                              // the name is held there already
      const same = await put(`${INBOX}/two.pdf`, { text: stamp(54), mod: '2026-12-24T10:05:00.000Z' });
      const other = await put(`${INBOX}/three.pdf`, { text: `${stamp(54)} `, mod: '2026-12-24T10:06:00.000Z' });
      asked.length = 0;
      const out = await live({ now: later(1) });
      const to = `${INBOX}/Already filed/two (1).pdf`;
      expect(out.results.map((r) => [r.name, r.action, r.reason, r.toPath])).toEqual([
        ['two.pdf', 'duplicate', 'already_filed', to],
        ['three.pdf', 'review', 'key_taken', undefined],
      ]);
      expect(await doc(same.id)).toMatchObject({ name: 'two (1).pdf', path: to, path_hash: sha1(to.toLowerCase()) });
      expect(await links(same.id)).toEqual([]);
      expect((await doc(other.id)).path).toBe(`${INBOX}/three.pdf`);
      expect(asked).toEqual([
        ['download', same.external_id], ['ensureFolder', `${INBOX}/Already filed`], ['move', same.external_id, to],
        ['download', other.external_id],
      ]);
      expect(await q('SELECT inbox_external_id, status, reason, to_path FROM court_doc_files ORDER BY id')).toEqual([
        { inbox_external_id: first.external_id, status: 'filed', reason: null, to_path: `${DOCKET}/${N54}` },
        { inbox_external_id: same.external_id, status: 'duplicate', reason: 'already_filed', to_path: to },
        { inbox_external_id: other.external_id, status: 'review', reason: 'key_taken', to_path: null },
      ]);
      const [f] = await courtFiles();
      expect(await q('SELECT file_id FROM court_docket_entries')).toEqual([{ file_id: f.id }]);
    });

    test('a second copy whose row cannot be moved stays where it is: storage_error', async () => {
      await put(`${INBOX}/one.pdf`, { text: stamp(54) });
      await live();
      const same = await put(`${INBOX}/two.pdf`, { text: stamp(54) });
      const out = await live({ now: later(1) }, { register: async () => ({ ok: false, error: 'deadlock' }) });
      expect(out.results[0]).toMatchObject({ action: 'review', reason: 'storage_error', detail: 'its document record could not be moved: deadlock' });
      expect((await doc(same.id)).path).toBe(`${INBOX}/two.pdf`);
    });
  });
});
