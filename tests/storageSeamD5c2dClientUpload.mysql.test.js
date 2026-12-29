// tests/storageSeamD5c2dClientUpload.mysql.test.js
//
/**
 * storage-seam D5c-2d on real MySQL — a client's upload on storage that hands
 * out a KEY, from the link to the reviewer's notice.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (yc_storage_d5c2d_test):
 * it drops and rebuilds every table it touches (cases, contacts, case_relate,
 * app_settings, entity_folders, documents, document_links, checklists,
 * checkitems, client_upload_batches), lifted from ref/database.sql with their
 * key blocks (tests/helpers/commsArchiveSchema.js; no triggers, no FK
 * constraints).
 *
 * The REAL routers of both doors (routes/api.checklists.js, routes/portal
 * .docs.js) over HTTP on a real pool, with the real ticket, ladder,
 * clientUploadKeyService, clientUploadBatchService, documentIngestService,
 * documentService and clientUploadCompletionService; a stand-in provider that
 * answers a key from directUpload and whose stat knows neither a path nor a
 * name. Recorders at the edge only: the email send, the reviewer, the docs log
 * row, lib/alerting, taskService.
 *
 * What it pins on the engine (a scripted query cannot):
 *   - the batch row's `files` JSON as STORED for a keyed file (the landed
 *     statement's JSON_MERGE_PATCH; booleans and the document id keep their
 *     types), and that a file with no key is stored with the four keys it
 *     always had;
 *   - two files of one name are two documents rows, the later "name (1).ext",
 *     both linked and both reported;
 *   - a ticket presented again (landed, then the final call; a replay) is one
 *     row and one reported file, and it undoes nothing staff did since: a
 *     document unlinked from the case stays unlinked, a deleted one deleted;
 *   - whether a keyed file's entry is IN the batch row (`stored`, a JSON_SEARCH
 *     whose wildcards are escaped) — a full row takes no entry, and the page is
 *     told 503 for a file that is neither registered nor held;
 *   - a run of more than fifty keyed files: every entry is judged by the
 *     completion, not the first fifty;
 *   - a file whose landed call was lost is registered from the final call's
 *     ticket; one that could not be registered at landed is registered by the
 *     lost-batch sweep from the STORED key, with no ticket;
 *   - a file that never registers is reported NOT filed and raised with its key;
 *   - the portal's row: linked to the case and the client, the contact on the
 *     batch row, the item's name from the database;
 *   - the row and its links are ONE transaction: a link the engine refuses
 *     after the row and the first link were written (a trigger made for the
 *     test) leaves no documents row and no link, no event is emitted for it,
 *     and the next presentation registers and links the file;
 *   - a case that lost its folder since the link was issued: the unsorted
 *     folder, the entry's rung as stored, the staff task;
 *   - a page's raw names (a leading dot, 230 characters) against the names
 *     the tickets were issued under: one file each;
 *   - a batch the sweep reported and the page then finished with another
 *     file: two alerts under two keys.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/storageSeamD5c2dClientUpload.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2d npx jest tests/storageSeamD5c2dClientUpload.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2d_test npx jest tests/storageSeamD5c2dClientUpload.mysql.test.js --runInBand
 */

'use strict';

process.env.JWT_SECRET = 'test-secret-for-upload-tickets';

const mysql = require('mysql2/promise');
const express = require('express');

jest.mock('../services/dropboxService', () => ({
  _resolveCredential: jest.fn(async () => 8),
  getTemporaryUploadLink: jest.fn(async (db, o) => ({ link: 'https://content.dropboxapi.com/apitul/1/xyz', path: `/resolved/case folder/Client Uploads/${o.filename}` })),
  isPathNotFoundError: (e) => !!(e && e.notFound),
  normalizePath: (p) => p,
  joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/'),
}));
jest.mock('../services/documentSyncService', () => ({}));
jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));
jest.mock('../lib/auth.requireAuth', () => jest.fn(() => (req, res, next) => {
  req.auth = { type: 'portal', contactId: Number(req.headers['x-test-contact']) };
  next();
}));
jest.mock('../services/taskService', () => ({ createTask: jest.fn(async () => ({ task_id: 77 })) }));
jest.mock('../services/esignAlertService', () => ({ resolveAlertAssignee: jest.fn(async () => 22) }));
jest.mock('../services/docsReviewerService', () => ({ resolveReviewer: jest.fn(async () => ({ user_id: 5, name: 'Reviewer', email: 'reviewer@firm.test' })), REVIEWER_SETTING: 'email_attachments_reviewer' }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/docsIntakeLog', () => ({ logDocsIntake: jest.fn(async () => ({ log_id: 9 })) }));
jest.mock('../services/emailAttachmentFilingService', () => ({ appUrl: () => 'https://app.test', docsChecklist: jest.fn(async () => null) }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => ({ id: 1 })) }));

const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const sources = require('../services/documentSourceService');
const batches = require('../services/clientUploadBatchService');
const emailService = require('../services/emailService');
const docsLog = require('../services/docsIntakeLog');
const alerting = require('../lib/alerting');
const domainEvents = require('../lib/domainEvents');
const taskService = require('../services/taskService');
const checklistsRouter = require('../routes/api.checklists');
const portalRouter = require('../routes/portal.docs');

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[storageSeamD5c2dClientUpload.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const TABLES = ['cases', 'contacts', 'case_relate', 'app_settings', 'entity_folders', 'documents', 'document_links', 'checklists', 'checkitems', 'client_upload_batches'];

const KEYED = 'keyed_twin2';
const objects = new Set();
const statCalls = [];
let statFault = null;
let statGate = null;   // a test's barrier: every stat waits on it
let minted = 0;
const join = (base, ...segs) => [String(base == null ? '' : base).replace(/\/+$/, ''), ...segs.filter((s) => s != null && s !== '')].join('/');
sources.register(KEYED, {
  capabilities: Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false }),
  context: async () => ({}),
  joinPath: join,
  normalizePath: (p) => p,
  isNotFound: (e) => !!(e && e.code === 'KEYED_NO_OBJECT'),
  resolveHumanLink: async () => { throw new Error('never asked'); },
  ensureSharedLink: async () => { throw new Error('never asked'); },
  list: async () => { throw new Error('never asked'); },
  async directUpload(db, dest) {
    const key = `doc/00000000-0000-4000-8000-${String(++minted).padStart(12, '0')}`;
    return { url: `https://bucket.example/${key}?sig=1`, method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, path: join(dest.path, dest.subfolder, dest.filename), externalId: key, expiresInSec: 900, maxBytes: 52428800 };
  },
  async stat(db, key) {
    statCalls.push(key);
    if (statGate) await statGate();
    if (statFault) throw statFault;
    if (!objects.has(key)) throw Object.assign(new Error(`No such object: ${key}`), { code: 'KEYED_NO_OBJECT', status: 404 });
    return { '.tag': 'file', id: key, name: null, path_display: null, path_lower: null, size: 4321, server_modified: '2026-12-29T10:00:00.000Z', client_modified: '2026-12-29T10:00:00.000Z', content_hash: 'md5:1B2M2Y8AsgTpgAmY7PhCfg==', content_type: 'application/pdf', mime: 'application/pdf', rev: '1767000000000000' };
  },
});

const CASE = 'keyCase1';
const CASE_PATH = '/Cases/Doe, Jane - keyCase1';
const UPLOADS = `${CASE_PATH}/Client Uploads`;
const B1 = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const B2 = 'b1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const KEY = (n) => `doc/00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LANDED_AT = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
/** The hash of a SET of objects, as the unregistered-files alert's dedup_key carries it. */
const setOf = (...keys) => require('crypto').createHash('sha1').update(keys.map((k) => `${KEYED}\n${k}`).sort().join('\n\n'), 'utf8').digest('hex');

d('storage-seam D5c-2d on real MySQL', () => {
  let db; let server; let base; let jane; let ipSeq = 0;
  const q = async (sql, p) => (await db.query(sql, p))[0];
  const docs = () => q('SELECT id, source, external_id, name, path, status FROM documents ORDER BY id');
  const links = () => q('SELECT document_id, link_type, link_id, relation, created_by FROM document_links ORDER BY id');
  const batch = async (k) => {
    const [r] = await q('SELECT source, case_id, contact_id, file_count, comment, files, closed_by, closed_at IS NOT NULL AS closed, notified_at IS NOT NULL AS notified FROM client_upload_batches WHERE batch_key = ?', [k]);
    if (r) r.files = typeof r.files === 'string' ? JSON.parse(r.files) : r.files;
    return r;
  };
  const post = async (path, body, contact) => {
    const n = ++ipSeq;
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `198.51.${Math.floor(n / 250)}.${(n % 250) + 1}`, ...(contact ? { 'x-test-contact': String(contact) } : {}) },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  /** The page's first two steps for one file: the link, then (unless `put` is false) the browser's PUT. */
  async function issue(filename, { put = true } = {}) {
    const r = await post('/api/public/get-upload-link', { case_id: CASE, filename, size: 10 });
    expect(r.status).toBe(200);
    const key = KEY(minted);
    if (put) objects.add(key);
    return { ticket: r.body.ticket, key };
  }
  const landed = (ticket, name, batchKey = B1) => post('/api/public/upload-landed', { case_id: CASE, batch: batchKey, file: { name }, ticket });
  /** The final call, and its side effects (they run after the answer; the batch row's notified stamp is their last write). */
  async function complete(body, batchKey = B1) {
    const r = await post('/api/public/upload-complete', { case_id: CASE, batch: batchKey, ...body });
    expect(r.status).toBe(200);
    for (let i = 0; i < 300; i++) {
      const b = await batch(batchKey);
      if (b && b.notified) return b;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error('the completion did not finish');
  }
  const notice = () => emailService.sendEmail.mock.calls[emailService.sendEmail.mock.calls.length - 1][1];
  const logged = () => docsLog.logDocsIntake.mock.calls[docsLog.logDocsIntake.mock.calls.length - 1][1];

  beforeAll(async () => {
    db = mysql.createPool({ ...TWIN.config, connectionLimit: 6, timezone: 'Z' });
    const [[mode]] = await db.query('SELECT @@sql_mode AS m');
    if (/STRICT_TRANS_TABLES|ONLY_FULL_GROUP_BY|NO_BACKSLASH_ESCAPES/.test(mode.m)) throw new Error(`relaxed sql_mode required, got ${mode.m}`);
    await build(db, TABLES);
    const app = express();
    app.set('trust proxy', true);
    app.use(express.json());
    app.use((req, res, next) => { req.db = db; next(); });
    app.use(checklistsRouter);
    app.use(portalRouter);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    sources._setConfigured('dropbox');
    if (server) { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); }
    if (db) { await q('SET FOREIGN_KEY_CHECKS = 0'); for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); await db.end(); }
  });
  beforeEach(async () => {
    objects.clear(); statCalls.length = 0; statFault = null; statGate = null; minted = 0;
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    expect(sources._setConfigured(KEYED)).toBe(true);
    await q('DROP TRIGGER IF EXISTS d5c2d_link_fault');   // a killed run's
    for (const t of TABLES) await q(`TRUNCATE TABLE \`${t}\``);
    await q("INSERT INTO cases (case_id, case_type, case_subtype) VALUES (?, 'Bankruptcy', 'Ch 7'), ('dbxCase1', '', '')", [CASE]);
    jane = (await q("INSERT INTO contacts (contact_type, contact_fname, contact_lname, contact_name, contact_lfm_name, contact_rname, contact_mname) VALUES ('Client', 'Jane', 'Doe', 'Jane Doe', 'Doe, Jane', '', '')")).insertId;
    await q("INSERT INTO case_relate (case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (?, ?, 'Primary')", [CASE, jane]);
    await q("INSERT INTO checklists (id, link_type, link, tag, title) VALUES (5, 'case', ?, 'docs_needed', 'Docs Needed')", [CASE]);
    await q("INSERT INTO checkitems (id, checklist_id, name, status, position) VALUES (31, 5, 'Pay stubs', 'incomplete', 1)");
    await q(`INSERT INTO entity_folders (entity_kind, entity_id, source, external_id, path_lower, path_display, human_link, resolve_error, resolved_at) VALUES
      ('case', ?, ?, NULL, ?, ?, NULL, NULL, NOW()),
      ('case', 'dbxCase1', 'dropbox', 'id:fold1', '/resolved/case folder', '/Resolved/Case Folder', 'https://www.dropbox.com/scl/fo/LINKED01?dl=0', NULL, NOW())`,
    [CASE, KEYED, CASE_PATH.toLowerCase(), CASE_PATH]);
  });
  afterEach(() => { jest.restoreAllMocks(); });

  test('one file: registered by its key at landed — the documents row, its link, and the batch entry as stored', async () => {
    const a = await issue('Statement.pdf');
    expect(await landed(a.ticket, 'Statement.pdf')).toEqual({ status: 200, body: { status: 'success' } });
    const rows = await docs();
    expect(rows).toEqual([{ id: expect.any(Number), source: KEYED, external_id: a.key, name: 'Statement.pdf', path: `${UPLOADS}/Statement.pdf`, status: 'active' }]);
    expect(await links()).toEqual([{ document_id: rows[0].id, link_type: 'case', link_id: CASE, relation: 'path', created_by: null }]);
    const b = await batch(B1);
    expect(b).toMatchObject({ source: 'docreq', case_id: CASE, contact_id: null, file_count: 1, closed: 0, notified: 0 });
    // every key and every type, as MySQL hands the JSON back
    expect(b.files).toEqual([{ name: 'Statement.pdf', item_id: null, item_name: null, landed_at: LANDED_AT, key: a.key, source: KEYED, placement: 'case', orig: 'Statement.pdf', document_id: rows[0].id }]);
    expect(statCalls).toEqual([a.key]);
  });

  test('two files of ONE name: two rows, the later "name (1).ext", both kept, both reported; the final call\'s tickets and names add nothing', async () => {
    const a = await issue('statement.pdf');
    await landed(a.ticket, 'statement.pdf');
    const b = await issue('statement.pdf');
    await landed(b.ticket, 'statement.pdf');
    const done = await complete({ files: ['statement.pdf', 'statement.pdf'], tickets: [a.ticket, b.ticket] });

    const rows = await docs();
    expect(rows.map((r) => [r.external_id, r.name, r.path])).toEqual([
      [a.key, 'statement.pdf', `${UPLOADS}/statement.pdf`],
      [b.key, 'statement (1).pdf', `${UPLOADS}/statement (1).pdf`],
    ]);
    expect((await links()).map((l) => [l.document_id, l.link_id, l.relation])).toEqual([[rows[0].id, CASE, 'path'], [rows[1].id, CASE, 'path']]);
    // the batch: two files, not four
    expect(done).toMatchObject({ file_count: 2, closed: 1, closed_by: 'client', notified: 1 });
    expect(done.files.map((f) => [f.key, f.name, f.orig, f.document_id])).toEqual([
      [a.key, 'statement.pdf', 'statement.pdf', rows[0].id],
      [b.key, 'statement (1).pdf', 'statement.pdf', rows[1].id],
    ]);
    // the storage was asked once per object: the final call found both rows
    expect(statCalls).toEqual([a.key, b.key]);
    // the reviewer and the log row: both files, nothing raised
    expect(notice().subject).toMatch(/2 files/);
    expect(notice().html).not.toMatch(/NOT filed/);
    expect(logged().files).toEqual([
      { name: 'statement.pdf', path: `${UPLOADS}/statement.pdf`, document_id: rows[0].id, item_id: null, item_name: null },
      { name: 'statement (1).pdf', path: `${UPLOADS}/statement (1).pdf`, document_id: rows[1].id, item_id: null, item_name: null },
    ]);
    expect(logged()).not.toHaveProperty('failed');
    expect(alerting.alert).not.toHaveBeenCalled();
  });

  test('a ticket presented again and again is one row and one reported file', async () => {
    const a = await issue('statement.pdf');
    await landed(a.ticket, 'statement.pdf');
    expect(await landed(a.ticket, 'statement.pdf')).toEqual({ status: 200, body: { status: 'success' } });   // a replay
    expect((await batch(B1)).files.map((f) => f.key)).toEqual([a.key, a.key]);  // the row takes the report twice…
    const done = await complete({ files: ['statement.pdf'], tickets: [a.ticket, a.ticket] });
    expect((await docs()).map((r) => r.name)).toEqual(['statement.pdf']);
    expect(await links()).toHaveLength(1);
    expect(statCalls).toEqual([a.key]);
    expect(done.files.map((f) => f.key)).toEqual([a.key]);                      // …and is one entry once it is read
    expect(logged().files).toHaveLength(1);
    expect(logged().fileCount).toBe(1);
    expect(notice().subject).toMatch(/1 file\b/);
    expect(notice().html).not.toMatch(/more file/);
  });

  test('a ticket presented again undoes nothing staff did: an unlinked document stays unlinked, a deleted one stays deleted and is said nothing about', async () => {
    const a = await issue('kept.pdf');
    await landed(a.ticket, 'kept.pdf');
    const b = await issue('removed.pdf');
    await landed(b.ticket, 'removed.pdf');
    const [keptRow, removedRow] = await docs();
    await q('DELETE FROM document_links WHERE document_id = ?', [keptRow.id]);                 // staff unlinked it from the case
    await q("UPDATE documents SET status = 'deleted' WHERE id = ?", [removedRow.id]);          // staff deleted it
    await q('DELETE FROM document_links WHERE document_id = ?', [removedRow.id]);
    statCalls.length = 0;

    expect((await landed(a.ticket, 'kept.pdf')).status).toBe(200);
    expect((await landed(b.ticket, 'removed.pdf')).status).toBe(200);
    await complete({ files: ['kept.pdf', 'removed.pdf'], tickets: [a.ticket, b.ticket] });
    expect(statCalls).toEqual([]);                                                              // the storage is not asked again
    expect(await links()).toEqual([]);
    expect((await docs()).map((r) => [r.id, r.name, r.status])).toEqual([[keptRow.id, 'kept.pdf', 'active'], [removedRow.id, 'removed.pdf', 'deleted']]);
    // the reviewer: the live one is a file of the batch; of the deleted one nothing is said, and nothing is raised
    expect(logged().files.map((f) => f.document_id)).toEqual([keptRow.id]);
    expect(logged()).not.toHaveProperty('failed');
    expect(notice().html).not.toContain('removed.pdf');
    expect(notice().html).not.toMatch(/NOT filed/);
    expect(alerting.alert).not.toHaveBeenCalled();
  });

  test('a landed call that was lost: the final call\'s ticket registers the file, and the batch row is born closed with it', async () => {
    const a = await issue('statement.pdf');
    const done = await complete({ files: ['statement.pdf'], tickets: [a.ticket] });
    const rows = await docs();
    expect(rows.map((r) => [r.external_id, r.name])).toEqual([[a.key, 'statement.pdf']]);
    expect(done.file_count).toBe(1);
    expect(done.files).toEqual([{ name: 'statement.pdf', item_id: null, item_name: null, key: a.key, source: KEYED, placement: 'case', orig: 'statement.pdf', document_id: rows[0].id }]);
    expect(logged().files.map((f) => f.document_id)).toEqual([rows[0].id]);
  });

  test('not registered at landed, and the page never comes back: the sweep registers it from the STORED key, with no ticket', async () => {
    const a = await issue('statement.pdf');
    statFault = Object.assign(new Error('bucket unreachable'), { code: 'KEYED_DOWN' });
    expect((await landed(a.ticket, 'statement.pdf')).status).toBe(200);
    expect(await docs()).toEqual([]);
    expect((await batch(B1)).files).toEqual([{ name: 'statement.pdf', item_id: null, item_name: null, landed_at: LANDED_AT, key: a.key, source: KEYED, placement: 'case', orig: 'statement.pdf', error: 'bucket unreachable' }]);

    statFault = null;
    await q('UPDATE client_upload_batches SET last_landed_at = UTC_TIMESTAMP() - INTERVAL 30 MINUTE WHERE batch_key = ?', [B1]);
    expect(await batches.sweepLostBatches(db)).toEqual({ claimed: 1, notified: 1, failed: 0 });
    const rows = await docs();
    expect(rows.map((r) => [r.external_id, r.name, r.path])).toEqual([[a.key, 'statement.pdf', `${UPLOADS}/statement.pdf`]]);
    expect(await links()).toHaveLength(1);
    expect(logged()).toMatchObject({ closedBy: 'sweep', fileCount: 1 });
    expect(logged().files.map((f) => f.document_id)).toEqual([rows[0].id]);
    expect(notice().html).not.toMatch(/NOT filed/);
    expect(alerting.alert).not.toHaveBeenCalled();
  });

  test('`gone` is stored as a JSON true and read back as one; an upload that never finished is reported NOT filed with no alert', async () => {
    const a = await issue('statement.pdf', { put: false });
    // the page is told the file was NOT recorded (it shows it failed); the entry is kept all the same
    expect(await landed(a.ticket, 'statement.pdf')).toEqual({ status: 503, body: { status: 'error', message: 'The upload could not be recorded' } });
    expect((await batch(B1)).files[0]).toEqual({ name: 'statement.pdf', item_id: null, item_name: null, landed_at: LANDED_AT, key: a.key, source: KEYED, placement: 'case', orig: 'statement.pdf', error: `No such object: ${a.key}`, gone: true });
    const done = await complete({ files: ['statement.pdf'], tickets: [a.ticket] });
    expect(await docs()).toEqual([]);
    expect(notice().html).toContain('NOT filed — the upload did not finish');
    expect(alerting.alert).not.toHaveBeenCalled();
    // the final call asked the storage once more (its ticket) and the completion did not ask a third time
    expect(statCalls).toEqual([a.key, a.key]);
    // `tried` belongs to that request: it is not in the row
    expect(done.files).toEqual([{ name: 'statement.pdf', item_id: null, item_name: null, landed_at: LANDED_AT, key: a.key, source: KEYED, placement: 'case', orig: 'statement.pdf', error: `No such object: ${a.key}`, gone: true }]);
  });

  test('a file that never registers: one is filed, the other is NOT filed and raised with its key, the case and the door', async () => {
    const a = await issue('good.pdf');
    await landed(a.ticket, 'good.pdf');
    const b = await issue('bad.pdf');
    statFault = Object.assign(new Error('bucket unreachable'), { code: 'KEYED_DOWN' });
    expect((await landed(b.ticket, 'bad.pdf')).status).toBe(200);              // held in the row: the server will try it again
    statCalls.length = 0;
    await complete({ files: ['good.pdf', 'bad.pdf'], tickets: [a.ticket, b.ticket] });
    expect(statCalls).toEqual([b.key]);                                         // one more try in the final call, not two
    expect((await docs()).map((r) => r.name)).toEqual(['good.pdf']);
    expect(notice().subject).toMatch(/1 file\b/);
    expect(notice().html).toContain('NOT filed — uploaded, but it could not be recorded (bucket unreachable)');
    expect(logged().files.map((f) => f.name)).toEqual(['good.pdf']);
    expect(logged().failed).toEqual([{ name: 'bad.pdf', error: 'uploaded, but it could not be recorded (bucket unreachable)' }]);
    expect(alerting.alert).toHaveBeenCalledTimes(1);
    expect(alerting.alert.mock.calls[0][1]).toMatchObject({
      kind: 'client_upload_unregistered', severity: 'error', dedup_key: `client_upload_unregistered:${B1}:${setOf(b.key)}`,
      context: { case_id: CASE, door: 'docreq', batch_key: B1, files: [{ key: b.key, source: KEYED, name: 'bad.pdf', error: 'uploaded, but it could not be recorded (bucket unreachable)' }] },
    });
  });

  test('a run of more than fifty files: the completion judges EVERY entry of the row — a file past the fiftieth that never registers is raised', async () => {
    const good = [];
    for (let n = 1; n <= 55; n++) { const f = await issue(`g${n}.pdf`); good.push(f); expect((await landed(f.ticket, `g${n}.pdf`)).status).toBe(200); }
    statFault = Object.assign(new Error('bucket unreachable'), { code: 'KEYED_DOWN' });
    const bad = [];
    for (let n = 1; n <= 5; n++) { const f = await issue(`b${n}.pdf`); bad.push(f); expect((await landed(f.ticket, `b${n}.pdf`)).status).toBe(200); }
    statCalls.length = 0;
    // the page's final call: the first fifty names (the route's cap), no tickets
    const done = await complete({ files: good.slice(0, 50).map((_, i) => `g${i + 1}.pdf`) });
    expect(done.files).toHaveLength(60);
    expect(statCalls).toEqual(bad.map((f) => f.key));                           // each unregistered entry tried once more, wherever it stands
    expect(logged().files).toHaveLength(55);
    expect(logged().failed.map((f) => f.name)).toEqual(['b1.pdf', 'b2.pdf', 'b3.pdf', 'b4.pdf', 'b5.pdf']);
    expect(alerting.alert).toHaveBeenCalledTimes(1);
    expect(alerting.alert.mock.calls[0][1].context.files.map((f) => f.key)).toEqual(bad.map((f) => f.key));
    const text = notice().text;
    for (let n = 1; n <= 5; n++) expect(text).toContain(`b${n}.pdf — NOT filed`);
    expect(text).toContain('… and 10 more files not listed');                 // 45 filed lines + 5 not filed = fifty
  });

  test('the lost-batch sweep too is handed every keyed entry', async () => {
    for (let n = 1; n <= 52; n++) { const f = await issue(`g${n}.pdf`); await landed(f.ticket, `g${n}.pdf`); }
    statFault = Object.assign(new Error('bucket unreachable'), { code: 'KEYED_DOWN' });
    const late = await issue('late.pdf');
    await landed(late.ticket, 'late.pdf');
    statFault = null;
    await q('UPDATE client_upload_batches SET last_landed_at = UTC_TIMESTAMP() - INTERVAL 30 MINUTE WHERE batch_key = ?', [B1]);
    expect(await batches.sweepLostBatches(db)).toEqual({ claimed: 1, notified: 1, failed: 0 });
    expect((await docs()).map((r) => r.name)).toContain('late.pdf');            // the 53rd entry was tried again and registered
    expect(logged().files).toHaveLength(53);
    expect(alerting.alert).not.toHaveBeenCalled();
  });

  test('a FULL row (200 entries) takes the count and not the entry: `stored` says so, and the page is told 503 for a file that is not registered — 200 for one that is', async () => {
    const filler = Array.from({ length: 200 }, (_, i) => ({ name: `n${i}.pdf`, item_id: null, item_name: null, landed_at: '2026-12-29T10:00:00Z', ...(i === 7 ? { key: 'doc/aXb', source: KEYED, placement: 'case', orig: 'n7.pdf', document_id: 1 } : {}) }));
    await q("INSERT INTO client_upload_batches (batch_key, source, case_id, contact_id, files, file_count, opened_at, last_landed_at) VALUES (?, 'docreq', ?, NULL, ?, 200, UTC_TIMESTAMP(), UTC_TIMESTAMP())", [B1, CASE, JSON.stringify(filler)]);
    expect(batches.MAX_FILES).toBe(200);

    // the service's own word. A key's `_` and `%` are not wildcards: doc/a_b is not doc/aXb, which the row holds
    const entry = (key) => ({ name: 'x.pdf', orig: 'x.pdf', key, source: KEYED, placement: 'case', error: 'bucket unreachable' });
    expect(await batches.landed(db, { source: 'docreq', batchKey: B1, caseId: CASE, file: entry('doc/a_b') })).toEqual({ accepted: true, id: expect.any(Number), opened: false, stored: false });
    expect(await batches.landed(db, { source: 'docreq', batchKey: B1, caseId: CASE, file: entry('doc/a%') })).toMatchObject({ accepted: true, stored: false });
    expect(await batches.landed(db, { source: 'docreq', batchKey: B1, caseId: CASE, file: entry('doc/aXb') })).toMatchObject({ accepted: true, stored: true });
    expect((await batch(B1)).files).toHaveLength(200);
    // a name alone is not asked about: the answer it always had
    expect(await batches.landed(db, { source: 'docreq', batchKey: B1, caseId: CASE, file: { name: 'w2.pdf' } })).toEqual({ accepted: true, id: expect.any(Number), opened: false });

    // the door: a file that registers is on the case — success, though the row has no room for it
    const ok = await issue('fits.pdf');
    expect((await landed(ok.ticket, 'fits.pdf')).status).toBe(200);
    expect((await docs()).map((r) => r.name)).toEqual(['fits.pdf']);
    // one that does not register is held nowhere: the page must show it failed
    statFault = Object.assign(new Error('bucket unreachable'), { code: 'KEYED_DOWN' });
    const lost = await issue('lost.pdf');
    expect(await landed(lost.ticket, 'lost.pdf')).toEqual({ status: 503, body: { status: 'error', message: 'The upload could not be recorded' } });
  });

  test('`stored` in a row with room, and in a row that opens with the file: true; a key with a wildcard in it is found as itself', async () => {
    const entry = (key) => ({ name: 'x.pdf', orig: 'x.pdf', key, source: KEYED, placement: 'case', error: 'bucket unreachable' });
    expect(await batches.landed(db, { source: 'docreq', batchKey: B1, caseId: CASE, file: entry('doc/a_b%c\\d') })).toEqual({ accepted: true, id: expect.any(Number), opened: true, stored: true });
    expect(await batches.landed(db, { source: 'docreq', batchKey: B1, caseId: CASE, file: entry('doc/k2') })).toEqual({ accepted: true, id: expect.any(Number), opened: false, stored: true });
    // a closed row refuses: no `stored`, and the door's 503 for a file that did not register
    await q('UPDATE client_upload_batches SET closed_at = UTC_TIMESTAMP() WHERE batch_key = ?', [B1]);
    expect(await batches.landed(db, { source: 'docreq', batchKey: B1, caseId: CASE, file: entry('doc/k3') })).toEqual({ accepted: false, reason: 'closed' });
    statFault = Object.assign(new Error('bucket unreachable'), { code: 'KEYED_DOWN' });
    const late = await issue('late.pdf');
    expect((await landed(late.ticket, 'late.pdf')).status).toBe(503);
  });

  test('a file with no key is stored with the four keys it always had — on this storage and on Dropbox', async () => {
    await post('/api/public/upload-landed', { case_id: CASE, batch: B1, file: { name: 'W2.pdf' }, comment: 'taxes' });
    sources._setConfigured('dropbox');
    await post('/api/public/upload-landed', { case_id: 'dbxCase1', batch: B2, file: { name: 'W2.pdf' } });
    for (const k of [B1, B2]) expect((await batch(k)).files).toEqual([{ name: 'W2.pdf', item_id: null, item_name: null, landed_at: LANDED_AT }]);
    expect((await batch(B1)).comment).toBe('taxes');
    expect(statCalls).toEqual([]);
  });

  test('the portal: the row is linked to the case and the client; the batch row holds the contact and the item\'s name from the database', async () => {
    const P = `/api/portal/cases/${CASE}/docs`;
    const link = await post(`${P}/upload-link`, { filename: 'stub.pdf', size: 10, item_id: 31 }, jane);
    expect(link.status).toBe(200);
    objects.add(KEY(1));
    expect((await post(`${P}/upload-landed`, { batch: B1, file: { name: 'stub.pdf', item_id: 999 }, ticket: link.body.ticket }, jane)).status).toBe(200);
    const rows = await docs();
    expect(rows.map((r) => [r.external_id, r.path])).toEqual([[KEY(1), `${UPLOADS}/stub.pdf`]]);
    expect(await links()).toEqual([
      { document_id: rows[0].id, link_type: 'case', link_id: CASE, relation: 'path', created_by: null },
      { document_id: rows[0].id, link_type: 'contact', link_id: String(jane), relation: 'upload', created_by: null },
    ]);
    const b = await batch(B1);
    expect(b).toMatchObject({ source: 'portal', case_id: CASE, contact_id: jane, file_count: 1 });
    expect(b.files).toEqual([{ name: 'stub.pdf', item_id: 31, item_name: 'Pay stubs', landed_at: LANDED_AT, key: KEY(1), source: KEYED, placement: 'case', orig: 'stub.pdf', document_id: rows[0].id }]);

    // another client of no relation presents the same ticket: refused before the storage is asked
    statCalls.length = 0;
    const stranger = (await q("INSERT INTO contacts (contact_type, contact_fname, contact_lname, contact_name, contact_lfm_name, contact_rname, contact_mname) VALUES ('Client', 'Sam', 'Roe', 'Sam Roe', 'Roe, Sam', '', '')")).insertId;
    await q("INSERT INTO case_relate (case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (?, ?, 'Secondary')", [CASE, stranger]);
    expect((await post(`${P}/upload-landed`, { batch: B2, file: { name: 'stub.pdf' }, ticket: link.body.ticket }, stranger)).status).toBe(400);
    expect(statCalls).toEqual([]);
    expect(await batch(B2)).toBeUndefined();
  });

  test('the row and its links are ONE transaction: a link the engine refuses after the row and the first link leaves NO row, no link and no event — and the next presentation registers and links', async () => {
    const P = `/api/portal/cases/${CASE}/docs`;
    const link = await post(`${P}/upload-link`, { filename: 'stub.pdf', size: 10 }, jane);
    objects.add(KEY(1));
    // The engine refuses the SECOND link (the client's), after the row and the case link were written.
    await q(`CREATE TRIGGER d5c2d_link_fault BEFORE INSERT ON document_links FOR EACH ROW
             BEGIN IF NEW.link_type = 'contact' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'link refused (test fault)'; END IF; END`);
    try {
      domainEvents.emit.mockClear();
      expect((await post(`${P}/upload-landed`, { batch: B1, file: { name: 'stub.pdf' }, ticket: link.body.ticket }, jane)).status).toBe(200);   // held in the row
      expect(await docs()).toEqual([]);
      expect(await links()).toEqual([]);
      expect((await batch(B1)).files).toEqual([{ name: 'stub.pdf', item_id: null, item_name: null, landed_at: LANDED_AT, key: KEY(1), source: KEYED, placement: 'case', orig: 'stub.pdf', error: 'link refused (test fault)' }]);
      expect(domainEvents.emit).not.toHaveBeenCalled();
      // presented again while the fault lasts: still no row — it is not "handled before"
      expect((await post(`${P}/upload-landed`, { batch: B1, file: { name: 'stub.pdf' }, ticket: link.body.ticket }, jane)).status).toBe(200);
      expect(await docs()).toEqual([]);
      expect(statCalls).toEqual([KEY(1), KEY(1)]);
    } finally {
      await q('DROP TRIGGER IF EXISTS d5c2d_link_fault');
    }

    // the page's final call: registered and linked, both links, and the events on the POOL once it is committed
    const r = await post(`${P}/upload-complete`, { batch: B1, files: [{ name: 'stub.pdf' }], tickets: [link.body.ticket] }, jane);
    expect(r.status).toBe(200);
    for (let i = 0; i < 300 && !((await batch(B1)) || {}).notified; i++) await new Promise((res) => setTimeout(res, 10));
    const rows = await docs();
    expect(rows.map((x) => [x.external_id, x.path, x.status])).toEqual([[KEY(1), `${UPLOADS}/stub.pdf`, 'active']]);
    expect(await links()).toEqual([
      { document_id: rows[0].id, link_type: 'case', link_id: CASE, relation: 'path', created_by: null },
      { document_id: rows[0].id, link_type: 'contact', link_id: String(jane), relation: 'upload', created_by: null },
    ]);
    expect(domainEvents.emit.mock.calls.map((c) => [c[0] === db, c[1]])).toEqual([[true, 'document.created'], [true, 'document.linked'], [true, 'document.linked']]);
    expect(domainEvents.emit.mock.calls[0][2].data).toMatchObject({ id: rows[0].id });
    expect(logged().files.map((f) => f.document_id)).toEqual([rows[0].id]);
    expect(notice().html).not.toMatch(/NOT filed/);
    expect(alerting.alert).not.toHaveBeenCalled();
  });

  test('ONE file reported twice at the same moment: both reports past the "handled before" read before either wrote — one row, one link, and BOTH reports say filed', async () => {
    const a = await issue('twice.pdf');
    // Both requests are held in the storage read (after the registry read that
    // finds no row) until the second has arrived, or 2 s — a bounded wait.
    let arrived = 0; let open;
    const both = new Promise((res) => { open = res; });
    statGate = () => { if (++arrived >= 2) open(); return Promise.race([both, new Promise((res) => setTimeout(res, 2000))]); };
    const [r1, r2] = await Promise.all([landed(a.ticket, 'twice.pdf'), landed(a.ticket, 'twice.pdf')]);
    statGate = null;
    expect(arrived).toBe(2);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    const rows = await docs();
    expect(rows.map((x) => [x.external_id, x.path, x.status])).toEqual([[a.key, `${UPLOADS}/twice.pdf`, 'active']]);
    expect(await links()).toEqual([{ document_id: rows[0].id, link_type: 'case', link_id: CASE, relation: 'path', created_by: null }]);
    // neither report is stored as a failure: the one that lost the write found the other's row
    const stored = (await batch(B1)).files;
    expect(stored.map((f) => [f.key, f.document_id, f.error])).toEqual([[a.key, rows[0].id, undefined], [a.key, rows[0].id, undefined]]);
    const b = await complete({ files: ['twice.pdf'], tickets: [a.ticket] });
    expect(b.notified).toBe(1);
    expect(notice().html).not.toMatch(/NOT filed/);
    expect(alerting.alert).not.toHaveBeenCalled();
  });

  test('an event that fails AFTER the commit does not unmake the registration: the file is filed, and the events after it still go', async () => {
    const a = await issue('evt.pdf');
    domainEvents.emit.mockClear();
    domainEvents.emit.mockImplementationOnce(() => { throw new Error('event could not be built (test fault)'); });
    expect((await landed(a.ticket, 'evt.pdf')).status).toBe(200);
    const rows = await docs();
    expect(rows.map((x) => x.external_id)).toEqual([a.key]);
    expect((await batch(B1)).files.map((f) => [f.document_id, f.error])).toEqual([[rows[0].id, undefined]]);
    expect(domainEvents.emit.mock.calls.map((c) => c[1])).toEqual(['document.created', 'document.linked']);
  });

  test('a case that LOST its folder since the link was issued: the file is in the unsorted folder, the stored entry says `unsorted`, and the staff task is made', async () => {
    const a = await issue('statement.pdf');
    await q("DELETE FROM entity_folders WHERE entity_kind = 'case' AND entity_id = ?", [CASE]);
    expect((await landed(a.ticket, 'statement.pdf')).status).toBe(200);
    const rows = await docs();
    expect(rows).toHaveLength(1);
    expect(rows[0].path).toMatch(new RegExp(`/${CASE} - Doe, Jane/statement\\.pdf$`));
    expect(rows[0].path).not.toContain(CASE_PATH);
    expect((await links()).map((l) => [l.link_id, l.relation])).toEqual([[CASE, 'upload']]);       // not under a case folder: the link is knowledge, not location
    expect((await batch(B1)).files[0]).toMatchObject({ key: a.key, placement: 'unsorted', document_id: rows[0].id });
    await complete({ files: ['statement.pdf'], tickets: [a.ticket] });
    expect(logged()).toMatchObject({ placement: 'unsorted', fileCount: 1 });
    expect(logged().folderPath).toBe(rows[0].path.replace(/\/statement\.pdf$/, ''));
    expect(taskService.createTask).toHaveBeenCalledTimes(1);
    expect(taskService.createTask.mock.calls[0][1].title).toBe(`Move client uploads to case folder: ${CASE}`);
  });

  test('the page\'s RAW names against the names the tickets were issued under (a leading dot; 230 characters cut at 200): one file each, nothing "NOT filed"', async () => {
    const LONG_RAW = `${'a'.repeat(196)}.pdf.${'b'.repeat(25)}.pdf`;
    expect(LONG_RAW).toHaveLength(230);
    const a = await issue('.scan.pdf');
    await landed(a.ticket, '.scan.pdf');
    const b = await issue(LONG_RAW);
    await landed(b.ticket, LONG_RAW);
    const done = await complete({ files: ['.scan.pdf', LONG_RAW], tickets: [a.ticket, b.ticket] });
    expect((await docs()).map((r) => r.name)).toEqual(['scan.pdf', LONG_RAW.slice(0, 200)]);
    expect(done.file_count).toBe(2);
    expect(done.files.map((f) => [f.key, f.orig])).toEqual([[a.key, 'scan.pdf'], [b.key, LONG_RAW.slice(0, 200)]]);
    expect(logged().files).toHaveLength(2);
    expect(logged().fileCount).toBe(2);
    expect(logged()).not.toHaveProperty('failed');
    expect(notice().subject).toMatch(/2 files/);
    expect(notice().html).not.toMatch(/NOT filed/);
  });

  test('a batch the sweep reported, then finished by the page with a file the sweep never had: a second alert under its own key', async () => {
    statFault = Object.assign(new Error('bucket unreachable'), { code: 'KEYED_DOWN' });
    const a = await issue('first.pdf');
    expect((await landed(a.ticket, 'first.pdf')).status).toBe(200);
    await q('UPDATE client_upload_batches SET last_landed_at = UTC_TIMESTAMP() - INTERVAL 30 MINUTE WHERE batch_key = ?', [B1]);
    expect(await batches.sweepLostBatches(db)).toEqual({ claimed: 1, notified: 1, failed: 0 });
    expect(alerting.alert.mock.calls.map((c) => c[1].dedup_key)).toEqual([`client_upload_unregistered:${B1}:${setOf(a.key)}`]);

    // the page comes back: a file whose landed call the closed row refused
    const b = await issue('second.pdf');
    expect((await landed(b.ticket, 'second.pdf')).status).toBe(503);
    const r = await post('/api/public/upload-complete', { case_id: CASE, batch: B1, files: ['first.pdf', 'second.pdf'], tickets: [a.ticket, b.ticket] });
    expect(r.status).toBe(200);
    for (let i = 0; i < 300 && alerting.alert.mock.calls.length < 2; i++) await new Promise((res) => setTimeout(res, 10));
    expect(alerting.alert.mock.calls.map((c) => c[1].dedup_key)).toEqual([
      `client_upload_unregistered:${B1}:${setOf(a.key)}`,
      `client_upload_unregistered:${B1}:${setOf(b.key)}`,
    ]);
    expect(alerting.alert.mock.calls[1][1].context.files.map((f) => f.name)).toEqual(['second.pdf']);
    expect(notice().html).toContain('second.pdf');
    expect(notice().html).not.toContain('first.pdf');
  });
});
