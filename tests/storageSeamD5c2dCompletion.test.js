// tests/storageSeamD5c2dCompletion.test.js
/**
 * storage-seam D5c-2d — what the reviewer is told about a client's batch on
 * storage that hands out a KEY, and what is raised when a file could not be
 * registered.
 *
 *   services/clientUploadCompletionService   the keyed branch of the one
 *       post-upload phase: a file is CLAIMED only when its registry row is
 *       read back; everything else is a "NOT filed" line, a `failed` entry in
 *       the docs log row and — for an object that may be in the storage with
 *       no row — ONE alert carrying its key.
 *   services/clientUploadBatchService        the list a batch holds: a keyed
 *       file is one file per key, and a bare name from the page stands for it.
 *
 * The notice renderer is REAL (its output is what staff read). Scripted: the
 * registry read, clientUploadKeyService.registerEntry (its own suite is
 * tests/storageSeamD5c2dClientUpload.routes.test.js), the reviewer, the email
 * send, the docs log, lib/alerting. The Dropbox branch is
 * tests/clientUploadCompletion.test.js, unedited; one test here shows the
 * branch is not taken there.
 *
 *   npx jest tests/storageSeamD5c2dCompletion.test.js
 */

'use strict';

let mockConfigured = 'keyed';
let mockConfiguredError = null;      // what asking which storage is configured throws
jest.mock('../services/uploadTargetService', () => ({
  inspectUploadDestination: jest.fn(),
  raiseUnsortedUploadTask: jest.fn(async () => ({ ok: true })),
  unsortedCaseFolderPath: jest.fn(async (db, caseId) => `/Unsorted/${caseId} - Sims, Tristan`),
}));
jest.mock('../services/documentIngestService', () => ({ registerLandedInFolder: jest.fn() }));
jest.mock('../services/documentSourceService', () => {
  const providers = {
    keyed: { capabilities: { humanLink: false }, ensureSharedLink: jest.fn(async () => { throw new Error('no links here'); }) },
    dropbox: { capabilities: { humanLink: true }, ensureSharedLink: jest.fn(async (db, p) => `https://dbx/sh${encodeURIComponent(p)}`) },
  };
  return {
    configured: () => { if (mockConfiguredError) throw mockConfiguredError; return mockConfigured; },
    get: (n) => { if (!providers[n]) throw new Error(`unknown document source "${n}"`); return providers[n]; },
    _providers: providers,
  };
});
jest.mock('../services/clientUploadKeyService', () => ({
  ...jest.requireActual('../services/clientUploadKeyService'),
  registerEntry: jest.fn(),
}));
jest.mock('../services/docsReviewerService', () => ({ resolveReviewer: jest.fn(), REVIEWER_SETTING: 'email_attachments_reviewer' }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/docsIntakeLog', () => ({ logDocsIntake: jest.fn(async () => ({ log_id: 9 })) }));
jest.mock('../services/emailAttachmentFilingService', () => ({
  appUrl: () => 'https://app.test',
  docsChecklist: jest.fn(async () => null),
}));
jest.mock('../lib/firmConfig', () => ({
  cfg: (k) => (k === 'email_automations' ? 'automations@firm.test' : null),
  rowState: () => ({ value: null, loaded: true, implicit: true, tenantId: 1 }),
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => ({ id: 1 })) }));

const uploadTarget = require('../services/uploadTargetService');
const ingest = require('../services/documentIngestService');
const sources = require('../services/documentSourceService');
const uploadKeys = require('../services/clientUploadKeyService');
const reviewerSvc = require('../services/docsReviewerService');
const emailService = require('../services/emailService');
const docsLog = require('../services/docsIntakeLog');
const alerting = require('../lib/alerting');
const svc = require('../services/clientUploadCompletionService');
const batches = require('../services/clientUploadBatchService');

const CASE = 'PVXC1RMM';
const FOLDER = '/Cases/Sims, Tristan - PVXC1RMM/Client Uploads';
let registry;       // id → documents row (what the registry holds now)
const db = {
  query: jest.fn(async (sql, params) => {
    if (/FROM cases c WHERE/.test(sql)) return [[{ case_id: CASE, case_display: '26-44274' }]];
    if (/case_relate_type = 'Primary'/.test(sql)) return [[{ contact_name: 'Tristan P Sims' }]];
    if (sql === 'SELECT id, name, path, size, status FROM documents WHERE id IN (?)') {
      return [params[0].map((id) => registry.get(id)).filter(Boolean)];
    }
    throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
  }),
};
const row = (id, name, size = 1234, status = 'active') => ({ id, name, path: `${FOLDER}/${name}`, size, status });
/** A keyed entry as the batch row holds it. */
const E = (n, over = {}) => ({ name: `f${n}.pdf`, orig: `f${n}.pdf`, item_id: null, item_name: null, key: `doc/k${n}`, source: 'keyed', placement: 'case', document_id: 100 + n, ...over });
const failedEntry = (n, over = {}) => { const { document_id, ...rest } = E(n); return { ...rest, error: 'bucket unreachable', ...over }; };

const sent = () => emailService.sendEmail.mock.calls[0][1];
const logged = () => docsLog.logDocsIntake.mock.calls[0][1];
const BATCH = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const run = (files, over = {}) => svc.completeClientUpload(db, { source: 'docreq', caseId: CASE, files, fileCount: files.length, comment: 'Taxes', batchKey: BATCH, ...over });
/** The hash of a SET of objects, as the alert's dedup_key carries it. */
const setOf = (...keys) => require('crypto').createHash('sha1').update(keys.map((k) => `keyed\n${k}`).sort().join('\n\n'), 'utf8').digest('hex');
// A name as a page sends it (230 characters) and as its ticket was issued (the doors cut at 200).
const LONG_RAW = `${'a'.repeat(196)}.pdf.${'b'.repeat(25)}.pdf`;
const LONG = LONG_RAW.slice(0, 200);

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockConfigured = 'keyed';
  mockConfiguredError = null;
  registry = new Map([[101, row(101, 'f1.pdf')], [102, row(102, 'f2.pdf', 2048)]]);
  reviewerSvc.resolveReviewer.mockResolvedValue({ user_id: 5, name: 'Shoshana Beitner', email: 'sb@firm.test' });
  // by default a retry fails the way the entry already failed
  uploadKeys.registerEntry.mockImplementation(async (d, e) => e);
});
afterEach(() => { console.log.mockRestore(); console.warn.mockRestore(); console.error.mockRestore(); });

describe('files that are in the registry', () => {
  test('claimed from the registry rows, read back by id: nothing is listed, inspected or linked, nothing is raised', async () => {
    const out = await run([E(1), E(2, { item_id: 31, item_name: 'Pay stubs' })]);
    expect(uploadTarget.inspectUploadDestination).not.toHaveBeenCalled();
    expect(ingest.registerLandedInFolder).not.toHaveBeenCalled();
    expect(sources._providers.keyed.ensureSharedLink).not.toHaveBeenCalled();
    expect(uploadKeys.registerEntry).not.toHaveBeenCalled();           // both already name their document
    expect(sent().subject).toMatch(/2 files/);
    expect(sent().html).toContain('f1.pdf');
    expect(sent().html).toContain('f2.pdf');
    expect(sent().html).not.toMatch(/NOT filed/);
    expect(logged()).toMatchObject({
      action: 'client_upload', source: 'docreq', caseId: CASE, fileCount: 2, placement: 'case', folderPath: null, batchKey: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
      files: [
        { name: 'f1.pdf', path: `${FOLDER}/f1.pdf`, document_id: 101, item_id: null, item_name: null },
        { name: 'f2.pdf', path: `${FOLDER}/f2.pdf`, document_id: 102, item_id: 31, item_name: 'Pay stubs' },
      ],
    });
    expect(logged()).not.toHaveProperty('failed');
    expect(out.failed).toEqual([]);
    expect(out.alert).toBeNull();
    expect(alerting.alert).not.toHaveBeenCalled();
    expect(uploadTarget.raiseUnsortedUploadTask).not.toHaveBeenCalled();
    expect(out.registered).toMatchObject({ registered: 2 });
  });

  test('the name shown is the client\'s own, the name filed is the registry\'s', async () => {
    registry.set(101, row(101, 'f1 (1).pdf'));
    await run([E(1, { name: 'f1 (1).pdf' })]);
    expect(sent().html).toContain('f1 (1).pdf');
    expect(logged().files[0]).toMatchObject({ name: 'f1 (1).pdf', document_id: 101 });
  });

  test('one object reported twice is one file; a bare name of the same file is not a second one', async () => {
    await run([E(1), E(1), 'f1.pdf']);
    expect(logged().files).toHaveLength(1);
    expect(logged().fileCount).toBe(1);
    expect(sent().html).not.toMatch(/NOT filed/);
  });

  test('one object reported once as failed and once as registered is the registered file, in either order, and is not tried again', async () => {
    for (const pair of [[failedEntry(1), E(1)], [E(1), failedEntry(1)]]) {
      jest.clearAllMocks();
      const out = await run(pair);
      expect(uploadKeys.registerEntry).not.toHaveBeenCalled();
      expect(logged().files.map((f) => f.document_id)).toEqual([101]);
      expect(out.failed).toEqual([]);
    }
  });

  test('a file on the unsorted rung: the unsorted wording, the folder from the case, the staff task for the files that are filed', async () => {
    await run([E(1, { placement: 'unsorted' }), failedEntry(2, { placement: 'unsorted' })]);
    expect(logged()).toMatchObject({ placement: 'unsorted', folderPath: `/Unsorted/${CASE} - Sims, Tristan`, fileCount: 1 });
    expect(uploadTarget.raiseUnsortedUploadTask.mock.calls.map((c) => c[1])).toEqual([{ caseId: CASE, clientName: 'Tristan P Sims', fileCount: 1, path: `/Unsorted/${CASE} - Sims, Tristan`, link: null }]);
  });

  test('…and no task when nothing on that rung was filed', async () => {
    await run([E(1), failedEntry(2, { placement: 'unsorted' })]);
    expect(logged().placement).toBe('case');
    expect(uploadTarget.raiseUnsortedUploadTask).not.toHaveBeenCalled();
  });

  test('portal: the uploader travels to the retry and the log row', async () => {
    uploadKeys.registerEntry.mockImplementation(async (d, e) => ({ ...e, error: undefined, document_id: 102 }));
    await run([failedEntry(2)], { source: 'portal', contactId: 4242, clientName: 'Jane Doe' });
    expect(uploadKeys.registerEntry.mock.calls[0][2]).toEqual({ door: 'portal', caseId: CASE, contactId: 4242 });
    expect(logged()).toMatchObject({ source: 'portal', contactId: 4242 });
  });
});

describe('a file that is NOT in the registry is raised, never claimed', () => {
  test('an entry that failed before is tried ONCE more; registered now, it is claimed and nothing is raised', async () => {
    uploadKeys.registerEntry.mockImplementation(async (d, e) => { const { error, ...rest } = e; return { ...rest, document_id: 102 }; });
    const out = await run([E(1), failedEntry(2)]);
    expect(uploadKeys.registerEntry).toHaveBeenCalledTimes(1);
    expect(uploadKeys.registerEntry.mock.calls[0].slice(1)).toEqual([failedEntry(2), { door: 'docreq', caseId: CASE, contactId: null }]);
    expect(logged().files.map((f) => f.document_id)).toEqual([101, 102]);
    expect(out.failed).toEqual([]);
    expect(alerting.alert).not.toHaveBeenCalled();
  });

  test('still failing: a NOT filed line, `failed` in the log row, and ONE alert with the key, the case, the door and the name', async () => {
    const out = await run([E(1), failedEntry(2), failedEntry(3, { error: 'Deadlock found' })]);
    const WHY2 = 'uploaded, but it could not be recorded (bucket unreachable)';
    const WHY3 = 'uploaded, but it could not be recorded (Deadlock found)';
    // the notice
    expect(sent().subject).toMatch(/1 file\b/);
    expect(sent().html).toContain(`NOT filed — ${WHY2}`);
    expect(sent().text).toContain(`f3.pdf — NOT filed — ${WHY3}`);
    // the log row claims one file and names the two
    expect(logged().files.map((f) => f.name)).toEqual(['f1.pdf']);
    expect(logged().fileCount).toBe(1);
    expect(logged().failed).toEqual([{ name: 'f2.pdf', error: WHY2 }, { name: 'f3.pdf', error: WHY3 }]);
    // the alert
    expect(alerting.alert).toHaveBeenCalledTimes(1);
    const [adb, a] = alerting.alert.mock.calls[0];
    expect(adb).toBe(db);
    expect(a).toMatchObject({ source: 'app', kind: 'client_upload_unregistered', group_key: 'client_upload_unregistered', severity: 'error' });
    expect(a.context).toEqual({
      case_id: CASE, door: 'docreq', batch_key: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
      files: [
        { key: 'doc/k2', source: 'keyed', name: 'f2.pdf', error: WHY2 },
        { key: 'doc/k3', source: 'keyed', name: 'f3.pdf', error: WHY3 },
      ],
    });
    // one alert per batch AND set of objects: the batch's key, then the hash of the objects' keys
    expect(a.dedup_key).toBe(`client_upload_unregistered:${BATCH}:${setOf('doc/k2', 'doc/k3')}`);
    expect(a.dedup_key.length).toBeLessThanOrEqual(190);
    expect(out.failed).toEqual([
      { name: 'f2.pdf', error: WHY2, key: 'doc/k2', source: 'keyed' },
      { name: 'f3.pdf', error: WHY3, key: 'doc/k3', source: 'keyed' },
    ]);
    expect(a.title).toContain(CASE);
    expect(a.message).toContain('doc/k2');
    expect(a.message).toContain('doc/k3');
    expect(out.alert).toEqual({ kind: 'client_upload_unregistered', severity: 'error', files: 2 });
    expect(out.failed.map((f) => f.key)).toEqual(['doc/k2', 'doc/k3']);
  });

  test('an entry that failed in THIS request (`tried`) is not tried again: one call buys one try of the storage', async () => {
    uploadKeys.registerEntry.mockImplementation(async (d, e) => { const { error, ...rest } = e; return { ...rest, document_id: 102 }; });
    const out = await run([failedEntry(2, { tried: true }), failedEntry(3)]);
    expect(uploadKeys.registerEntry.mock.calls.map((c) => c[1].key)).toEqual(['doc/k3']);
    expect(out.failed.map((f) => f.key)).toEqual(['doc/k2']);
    expect(alerting.alert.mock.calls[0][1].context.files.map((f) => f.key)).toEqual(['doc/k2']);
    // the marker is the request's own: it is in nothing that is written
    expect(JSON.stringify([logged(), alerting.alert.mock.calls[0][1], out.failed])).not.toMatch(/tried/);
  });

  test('a document staff DELETED since: said nothing about — not claimed, not a NOT filed line, not raised; its bare name is not a second file', async () => {
    registry.set(102, row(102, 'f2.pdf', 2048, 'deleted'));
    const out = await run([E(1), E(2), 'f2.pdf']);
    expect(logged().files.map((f) => f.document_id)).toEqual([101]);
    expect(logged()).not.toHaveProperty('failed');
    expect(logged().fileCount).toBe(1);
    expect(sent().html).not.toContain('f2.pdf');
    expect(sent().html).not.toMatch(/NOT filed|more file/);
    expect(out.failed).toEqual([]);
    expect(out.registered.registered).toBe(1);
    expect(alerting.alert).not.toHaveBeenCalled();
    expect(uploadKeys.registerEntry).not.toHaveBeenCalled();
  });

  test('a registry row that is gone since (no row at all): not claimed, raised with its key', async () => {
    registry.delete(102);
    await run([E(1), E(2)]);
    expect(logged().files.map((f) => f.document_id)).toEqual([101]);
    expect(logged().failed).toEqual([{ name: 'f2.pdf', error: 'uploaded, but it could not be recorded (its registry row is gone)' }]);
    expect(alerting.alert.mock.calls[0][1].context.files).toEqual([{ key: 'doc/k2', source: 'keyed', name: 'f2.pdf', error: 'uploaded, but it could not be recorded (its registry row is gone)' }]);
  });

  test('a registry that cannot be read claims nothing EITHER WAY: it throws before a file is called filed or NOT filed, and nothing is sent, logged or raised', async () => {
    db.query.mockImplementationOnce(db.query.getMockImplementation()).mockImplementationOnce(db.query.getMockImplementation()).mockImplementationOnce(async () => { throw new Error('pool down'); });
    await expect(run([E(1), failedEntry(2)])).rejects.toThrow('pool down');
    expect(db.query.mock.calls[2][0]).toMatch(/FROM documents WHERE id IN/);       // it is the registry read that failed
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(docsLog.logDocsIntake).not.toHaveBeenCalled();
    expect(alerting.alert).not.toHaveBeenCalled();                                  // file 1 IS registered: no alert on a read that did not happen
    expect(uploadTarget.raiseUnsortedUploadTask).not.toHaveBeenCalled();
  });

  test('…and the batch stays unnotified: the page\'s final call throws out of finishByClient before the notified stamp, so the sweep runs it again', async () => {
    const stamps = [];
    const conn = { query: jest.fn(async (sql) => {
      if (/^SELECT case_id FROM cases/.test(sql)) return [[{ case_id: CASE }]];
      if (/^INSERT IGNORE INTO client_upload_batches/.test(sql)) return [{ affectedRows: 0 }];
      if (/FOR UPDATE/.test(sql)) return [[{ id: 5, source: 'docreq', case_id: CASE, contact_id: null, comment: null, files: JSON.stringify([E(1)]), file_count: 1, claimable: 1 }]];
      if (/^UPDATE client_upload_batches/.test(sql)) return [{ affectedRows: 1 }];
      throw new Error(`unexpected in the close: ${sql.slice(0, 60)}`);
    }) };
    const pool = { withTransaction: (fn) => fn(conn), query: jest.fn(async (sql, params) => {
      if (/SET notified_at/.test(sql)) { stamps.push(params); return [{ affectedRows: 1 }]; }
      if (/FROM documents WHERE id IN/.test(sql)) throw new Error('pool down');
      return db.query(sql, params);
    }) };
    await expect(batches.finishByClient(pool, { source: 'docreq', batchKey: BATCH, caseId: CASE, files: ['f1.pdf'], fileCount: 1, comment: '' })).rejects.toThrow('pool down');
    expect(stamps).toEqual([]);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  test('always `error`, a passing fault included: by now the file has been tried twice and nothing tries it again', async () => {
    uploadKeys.registerEntry.mockImplementation(async (d, e) => ({ ...e, error: 'timed out', transient: true }));
    const out = await run([failedEntry(2, { error: 'timed out', transient: true })]);
    expect(alerting.alert.mock.calls[0][1].severity).toBe('error');
    expect(out.alert.severity).toBe('error');
  });

  test('with no batch key the alert is one per door, case and SET of objects: the same tickets replayed are one alert, other files their own', async () => {
    const key = async (files, over = {}) => { alerting.alert.mockClear(); await run(files, { batchKey: undefined, ...over }); return alerting.alert.mock.calls[0][1].dedup_key; };
    const a = await key([failedEntry(2), failedEntry(3)]);
    const sha = require('crypto').createHash('sha1').update('keyed\ndoc/k2\n\nkeyed\ndoc/k3', 'utf8').digest('hex');
    expect(a).toBe(`client_upload_unregistered:docreq:${CASE}:${sha}`);
    expect(await key([failedEntry(3), failedEntry(2), E(1)])).toBe(a);                 // the order and the filed files are not part of it
    expect(await key([failedEntry(2)])).not.toBe(a);
    expect(await key([failedEntry(2), failedEntry(3)], { source: 'portal', contactId: 4242 })).toBe(a.replace(':docreq:', ':portal:'));
    expect(a.length).toBeLessThanOrEqual(190);
  });

  test('with a batch key too the alert is one per SET of objects: the same objects raised again are one alert, other objects of the same batch their own', async () => {
    const key = async (files, over = {}) => { alerting.alert.mockClear(); await run(files, over); return alerting.alert.mock.calls[0][1].dedup_key; };
    const a = await key([failedEntry(2), failedEntry(3)]);
    expect(a).toBe(`client_upload_unregistered:${BATCH}:${setOf('doc/k2', 'doc/k3')}`);
    expect(await key([failedEntry(3), E(1), failedEntry(2)], { closedBy: 'sweep' })).toBe(a);   // a stale claim run again, a replayed final call
    expect(await key([failedEntry(3)])).toBe(`client_upload_unregistered:${BATCH}:${setOf('doc/k3')}`);
    expect(await key([failedEntry(2), failedEntry(3)], { batchKey: 'b1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' })).toBe(`client_upload_unregistered:b1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6:${setOf('doc/k2', 'doc/k3')}`);
    // a file whose upload did not finish is no object: it is not part of the set
    expect(await key([failedEntry(2), failedEntry(3), failedEntry(4, { gone: true })])).toBe(a);
  });

  test('the late path: the sweep reported the batch, then the page\'s final call brings a file the sweep never had — its alert has its OWN key and is not swallowed by the first', async () => {
    await run([failedEntry(2)], { closedBy: 'sweep' });
    const first = alerting.alert.mock.calls[0][1].dedup_key;
    // the page's late final call: the row is taken (notified); file 3 is news
    const conn = { query: jest.fn(async (sql) => {
      if (/^SELECT case_id FROM cases/.test(sql)) return [[{ case_id: CASE }]];
      if (/^INSERT IGNORE INTO client_upload_batches/.test(sql)) return [{ affectedRows: 0 }];
      if (/FOR UPDATE/.test(sql)) return [[{ id: 5, source: 'docreq', case_id: CASE, contact_id: null, comment: null, files: JSON.stringify([failedEntry(2)]), file_count: 1, claimable: 0 }]];
      throw new Error(`unexpected in the close: ${sql.slice(0, 60)}`);
    }) };
    const pool = { query: db.query, withTransaction: (fn) => fn(conn) };
    const r = await batches.finishByClient(pool, { source: 'docreq', batchKey: BATCH, caseId: CASE, files: [failedEntry(2), failedEntry(3, { tried: true }), 'f2.pdf', 'f3.pdf'], fileCount: 2, comment: '' });
    expect(r.status).toBe('taken');
    expect(alerting.alert).toHaveBeenCalledTimes(2);
    const second = alerting.alert.mock.calls[1][1];
    expect(second.context.files.map((f) => f.key)).toEqual(['doc/k3']);
    expect(second.context.batch_key).toBe(BATCH);
    expect(first).toBe(`client_upload_unregistered:${BATCH}:${setOf('doc/k2')}`);
    expect(second.dedup_key).toBe(`client_upload_unregistered:${BATCH}:${setOf('doc/k3')}`);
    expect(r.result.alert).toEqual({ kind: 'client_upload_unregistered', severity: 'error', files: 1 });
  });

  test('a run of more than fifty files: EVERY entry is judged; each file that is not filed has its line and is in the alert, and only filed files are folded into "… and N more"', async () => {
    const files = [];
    for (let n = 1; n <= 120; n++) {
      if (n % 2) { registry.set(100 + n, row(100 + n, `f${n}.pdf`)); files.push(E(n)); } else files.push(failedEntry(n, n % 4 ? {} : { error: 'No such object', gone: true }));
    }
    const out = await run(files);
    expect(uploadKeys.registerEntry).toHaveBeenCalledTimes(60);                         // every unregistered one, not the first fifty
    expect(logged().files).toHaveLength(60);
    expect(logged().fileCount).toBe(60);
    expect(logged().failed).toHaveLength(60);
    expect(out.failed).toHaveLength(60);
    const text = sent().text;
    for (let n = 2; n <= 120; n += 2) expect([n, text.includes(`f${n}.pdf — NOT filed`)]).toEqual([n, true]);
    expect(text.split('\n').filter((l) => /NOT filed/.test(l))).toHaveLength(60);
    expect(text).toContain('… and 60 more files not listed');                         // 50 lines, all 60 not-filed first: no room for a filed one
    expect(alerting.alert).toHaveBeenCalledTimes(1);
    expect(alerting.alert.mock.calls[0][1].context.files.map((f) => f.key)).toEqual(Array.from({ length: 30 }, (_, i) => `doc/k${4 * i + 2}`));
  });

  test('…the lines: filed files take what the not-filed ones leave of fifty, and nothing is "more" when all fit', async () => {
    const files = [];
    for (let n = 1; n <= 70; n++) {
      if (n <= 60) { registry.set(100 + n, row(100 + n, `f${n}.pdf`)); files.push(E(n)); } else files.push(failedEntry(n));
    }
    await run(files);
    const text = sent().text;
    expect(text.split('\n').filter((l) => /NOT filed/.test(l))).toHaveLength(10);
    expect(text).toContain('f40.pdf');
    expect(text).not.toContain('f41.pdf');
    expect(text).toContain('… and 20 more files not listed');
    emailService.sendEmail.mockClear();
    await run(files.slice(20));                                                          // 40 filed + 10 not: fifty lines
    expect(sent().text).not.toMatch(/more files? not listed/);
    emailService.sendEmail.mockClear();
    await run(files.slice(19));                                                          // 41 filed + 10 not
    expect(sent().text).toContain('… and 1 more file not listed');
  });

  test('the count the page reported is not what "more" is counted from: a report sent twice makes no phantom file', async () => {
    await run([E(1)], { fileCount: 3 });
    expect(sent().text).not.toMatch(/more files? not listed/);
  });

  test('an upload that did not finish: a NOT filed line and a `failed` entry, and NO alert — there is no object to find', async () => {
    const out = await run([E(1), failedEntry(2, { error: 'No such object: doc/k2', gone: true })]);
    expect(sent().html).toContain('NOT filed — the upload did not finish');
    expect(logged().failed).toEqual([{ name: 'f2.pdf', error: 'the upload did not finish' }]);
    expect(alerting.alert).not.toHaveBeenCalled();
    expect(out.alert).toBeNull();
    expect(out.failed).toHaveLength(1);
  });

  test('a name the page reported with no ticket behind it: NOT filed, and no alert', async () => {
    await run([E(1), 'f1.pdf', 'mystery.pdf', { name: 'f1.pdf' }]);
    expect(sent().html).toContain('NOT filed — reported by the upload page, but no upload was recorded for it');
    // one bare f1.pdf stands for the keyed f1.pdf; the second one is a file nothing is known of
    expect(logged().failed).toEqual([
      { name: 'mystery.pdf', error: 'reported by the upload page, but no upload was recorded for it' },
      { name: 'f1.pdf', error: 'reported by the upload page, but no upload was recorded for it' },
    ]);
    expect(alerting.alert).not.toHaveBeenCalled();
  });

  test('a page names a file by its RAW name, its entry holds the name the ticket was issued under: a leading dot and a name past 200 characters are the same file, not a second one', async () => {
    registry.set(101, row(101, 'scan.pdf'));
    registry.set(102, row(102, LONG));
    const scan = E(1, { name: 'scan.pdf', orig: 'scan.pdf' });
    const long = E(2, { name: LONG, orig: LONG });
    expect(LONG_RAW).toHaveLength(230);
    const out = await run([scan, long, '.scan.pdf', LONG_RAW]);
    expect(out.failed).toEqual([]);
    expect(sent().html).not.toMatch(/NOT filed/);
    expect(logged()).not.toHaveProperty('failed');
    expect(logged().files.map((f) => f.document_id)).toEqual([101, 102]);
    // each stands for ONE file: a second raw name of it is a file nothing is known of
    jest.clearAllMocks();
    await run([scan, '.scan.pdf', '..scan.pdf']);
    expect(logged().failed).toEqual([{ name: '..scan.pdf', error: 'reported by the upload page, but no upload was recorded for it' }]);
    // and the name as it stands is tried first: it is not spent on a sanitised twin
    jest.clearAllMocks();
    await run([scan, E(3, { name: '.scan.pdf', orig: '.scan.pdf', document_id: 101 }), '.scan.pdf', 'scan.pdf']);
    expect(logged()).not.toHaveProperty('failed');
  });

  test('on such storage a batch of bare names (a page cached before this) claims nothing', async () => {
    const out = await run(['W2.pdf', 'Lease.pdf']);
    expect(uploadTarget.inspectUploadDestination).not.toHaveBeenCalled();
    expect(ingest.registerLandedInFolder).not.toHaveBeenCalled();
    expect(logged().files).toEqual([]);
    expect(out.failed).toHaveLength(2);
    expect(sent().html).toMatch(/NOT filed/);
  });

  test('an alert that cannot be written does not stop the notice or the log row', async () => {
    alerting.alert.mockRejectedValue(new Error('alerts table gone'));
    const out = await run([failedEntry(2)]);
    expect(out.alert).toBeNull();
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    expect(docsLog.logDocsIntake).toHaveBeenCalledTimes(1);
  });
});

describe('which branch', () => {
  test('when it cannot tell which storage is configured it THROWS before anything is claimed, sent, logged or raised — never the folder-listing branch on a guess', async () => {
    mockConfiguredError = new Error('no tenant in scope');
    await expect(run(['W2.pdf'])).rejects.toThrow('no tenant in scope');
    expect(uploadTarget.inspectUploadDestination).not.toHaveBeenCalled();
    expect(ingest.registerLandedInFolder).not.toHaveBeenCalled();
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(docsLog.logDocsIntake).not.toHaveBeenCalled();
    expect(alerting.alert).not.toHaveBeenCalled();
  });

  test('a configured provider this build does not know is not one that hands out keys: the old branch', async () => {
    mockConfigured = 'no_such_provider';
    uploadTarget.inspectUploadDestination.mockResolvedValue(null);
    const out = await run(['W2.pdf']);
    expect(uploadTarget.inspectUploadDestination).toHaveBeenCalledTimes(1);
    expect(out).not.toHaveProperty('failed');
  });

  test('Dropbox configured and no keyed entry: the folder is inspected and listed as ever, and the answer has no `failed` or `alert`', async () => {
    mockConfigured = 'dropbox';
    uploadTarget.inspectUploadDestination.mockResolvedValue({ case_id: CASE, placement: 'case', sharedLink: 'https://dbx/case-folder' });
    ingest.registerLandedInFolder.mockResolvedValue({ registered: 1, scanned: 1, folder_path: FOLDER, documents: [{ id: 7, name: 'W2.pdf', path: `${FOLDER}/W2.pdf`, size: 5 }] });
    const out = await run(['W2.pdf']);
    expect(uploadTarget.inspectUploadDestination).toHaveBeenCalledTimes(1);
    expect(ingest.registerLandedInFolder).toHaveBeenCalledTimes(1);
    expect(out).not.toHaveProperty('failed');
    expect(out).not.toHaveProperty('alert');
    expect(logged()).not.toHaveProperty('failed');
    expect(db.query.mock.calls.some((c) => /FROM documents/.test(c[0]))).toBe(false);
  });

  test('an entry that holds a key is judged by its key whatever is configured now (a batch swept after a change of storage)', async () => {
    mockConfigured = 'dropbox';
    await run([E(1)]);
    expect(uploadTarget.inspectUploadDestination).not.toHaveBeenCalled();
    expect(logged().files.map((f) => f.document_id)).toEqual([101]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// the batch's list
// ─────────────────────────────────────────────────────────────────────────────

describe('clientUploadBatchService — the list of a batch that holds keyed files', () => {
  const merge = batches._mergeFiles;
  const subtract = batches._subtractFiles;
  const parse = batches._parseFiles;
  const plain = (name, over = {}) => ({ name, item_id: null, item_name: null, ...over });

  test('one entry per key: the page\'s ticket for a landed file adds nothing, and its bare name stands for it', () => {
    const landed = [{ ...E(1), landed_at: '2026-12-29T10:00:00Z' }];
    expect(merge(landed, [E(1), plain('f1.pdf')])).toEqual(landed);
  });

  test('a landed entry that failed is replaced by the page\'s registered one, keeping when it landed', () => {
    const landed = [{ ...failedEntry(1), landed_at: '2026-12-29T10:00:00Z' }];
    expect(merge(landed, [E(1)])).toEqual([{ ...E(1), landed_at: '2026-12-29T10:00:00Z' }]);
    // and a registered landed entry is never replaced by a failed report
    expect(merge([E(1)], [failedEntry(1)])).toEqual([E(1)]);
  });

  test('`tried` (it failed in the request that is running) travels through the merge, onto a landed entry of the same key too — and is never stored or read back', () => {
    const t = failedEntry(1, { tried: true });
    expect(merge([], [t])).toEqual([t]);
    expect(batches._normFile(t)).toEqual(t);                                      // what closeByClient normalises keeps it for the merge
    expect(merge([{ ...failedEntry(1), landed_at: 'T' }], [t])).toEqual([{ ...failedEntry(1), landed_at: 'T', tried: true }]);
    expect(merge([E(1)], [t])).toEqual([E(1)]);                                   // a registered entry is not marked
    expect(batches._normFile(E(1, { tried: true }))).toEqual(E(1));               // nor is one that names its document
    expect(batches._normFile({ name: 'a.pdf', tried: true })).toEqual(plain('a.pdf'));   // nor a bare name
    expect(batches._storable([t, E(2)])).toEqual([failedEntry(1), E(2)]);
    expect(parse(JSON.stringify([t]))).toEqual([failedEntry(1)]);
  });

  test('read back from the row, one object is one entry: a report stored twice is collapsed, registered if either was, at the first one\'s place and time', () => {
    const a = { ...failedEntry(1), landed_at: 'T1' };
    const b = { ...E(1), landed_at: 'T2' };
    expect(parse(JSON.stringify([a, { ...E(2), landed_at: 'T1' }, b]))).toEqual([{ ...E(1), landed_at: 'T1' }, { ...E(2), landed_at: 'T1' }]);
    expect(parse(JSON.stringify([b, a]))).toEqual([b]);
    expect(parse(JSON.stringify([a, a]))).toEqual([a]);
    // names are never collapsed: two files of one name with no key are two files
    expect(parse(JSON.stringify([plain('a.pdf'), plain('a.pdf')]))).toEqual([plain('a.pdf'), plain('a.pdf')]);
  });

  test('what the completion is handed: ALL of a list that holds a keyed entry; the first fifty of a list of names, as ever', () => {
    const names = Array.from({ length: 120 }, (_, i) => plain(`n${i}.pdf`));
    expect(batches._handed(names)).toEqual(names.slice(0, 50));
    expect(batches.NOTICE_FILES).toBe(50);
    const mixed = [...names, failedEntry(1)];
    expect(batches._handed(mixed)).toBe(mixed);
    expect(batches._handed([E(1), ...names])).toHaveLength(121);
  });

  test('a file whose landed call was lost is appended from its ticket; its bare name is not a second file', () => {
    expect(merge([E(1)], [E(1), E(2), plain('f1.pdf'), plain('f2.pdf')])).toEqual([E(1), E(2)]);
  });

  test('two files of one name are two keys and stay two; a third bare name of it is a file with no ticket', () => {
    const a = E(1, { name: 'stmt.pdf', orig: 'stmt.pdf' });
    const b = E(2, { name: 'stmt (1).pdf', orig: 'stmt.pdf' });
    expect(merge([a, b], [plain('stmt.pdf'), plain('stmt.pdf')])).toEqual([a, b]);
    expect(merge([a, b], [plain('stmt.pdf'), plain('stmt.pdf'), plain('stmt.pdf')])).toEqual([a, b, plain('stmt.pdf')]);
    // the registered name is never what a page's name is matched on
    expect(merge([b], [plain('stmt (1).pdf')])).toEqual([b, plain('stmt (1).pdf')]);
  });

  test('a bare name fills a keyed entry\'s missing item', () => {
    expect(merge([E(1)], [plain('f1.pdf', { item_id: 31, item_name: 'Pay stubs' })])).toEqual([E(1, { item_id: 31, item_name: 'Pay stubs' })]);
  });

  test('entries with no key merge exactly as before', () => {
    expect(merge([plain('a.pdf'), plain('a.pdf')], [plain('a.pdf'), plain('b.pdf'), plain('A.PDF', { item_id: 3, item_name: 'x' })]))
      .toEqual([plain('a.pdf'), plain('a.pdf', { item_id: 3, item_name: 'x' }), plain('b.pdf')]);
  });

  test('a bare name is the file\'s RAW name: it stands for the keyed file its ticket named (leading dots gone, cut at 200), and is not a second file', () => {
    const scan = E(1, { name: 'scan.pdf', orig: 'scan.pdf' });
    const long = E(2, { name: LONG, orig: LONG });
    expect(merge([scan, long], [plain('.scan.pdf'), plain(LONG_RAW)])).toEqual([scan, long]);
    expect(merge([scan], [plain('.scan.pdf', { item_id: 31, item_name: 'Pay stubs' })])).toEqual([E(1, { name: 'scan.pdf', orig: 'scan.pdf', item_id: 31, item_name: 'Pay stubs' })]);
    // one file each: a second raw name is a file with no ticket
    expect(merge([scan], [plain('.scan.pdf'), plain('.scan.pdf')])).toEqual([scan, plain('.scan.pdf')]);
    // the first of several keyed files of that name is taken, and only once
    const twin = E(3, { name: 'scan (1).pdf', orig: 'scan.pdf' });
    expect(merge([scan, twin], [plain('.scan.pdf', { item_id: 7, item_name: 'x' }), plain('.scan.pdf', { item_id: 8, item_name: 'y' })]))
      .toEqual([{ ...scan, item_id: 7, item_name: 'x' }, { ...twin, item_id: 8, item_name: 'y' }]);
    // what a swept batch never had
    expect(subtract([plain('.scan.pdf'), plain(LONG_RAW)], [scan, long])).toEqual([]);
    expect(subtract([plain('.scan.pdf'), plain('.scan.pdf')], [scan])).toEqual([plain('.scan.pdf')]);
    expect(subtract([plain('scan.pdf'), plain('.scan.pdf')], [scan])).toEqual([plain('.scan.pdf')]);
  });

  test('…and only a KEYED file is found that way: files with no key are matched on the name as it stands, exactly as before', () => {
    expect(merge([plain('scan.pdf')], [plain('.scan.pdf')])).toEqual([plain('scan.pdf'), plain('.scan.pdf')]);
    expect(subtract([plain('.scan.pdf')], [plain('scan.pdf')])).toEqual([plain('.scan.pdf')]);
    // a keyed and a plain file of one name: the plain one is spent on the name as it stands, the keyed one is left for the raw name — in either order
    const scan = E(1, { name: 'scan.pdf', orig: 'scan.pdf' });
    expect(subtract([plain('scan.pdf'), plain('.scan.pdf')], [scan, plain('scan.pdf')])).toEqual([]);
    expect(subtract([plain('.scan.pdf'), plain('scan.pdf')], [scan, plain('scan.pdf')])).toEqual([]);
    expect(subtract([plain('.scan.pdf'), plain('scan.pdf'), plain('scan.pdf')], [scan, plain('scan.pdf')])).toEqual([plain('scan.pdf')]);
    expect(merge([plain('scan.pdf'), scan], [plain('.scan.pdf', { item_id: 7, item_name: 'x' })])).toEqual([plain('scan.pdf'), { ...scan, item_id: 7, item_name: 'x' }]);
  });

  test('what a swept batch never had: a key it does not hold; a bare name is matched on the client\'s own name', () => {
    const b = E(2, { name: 'stmt (1).pdf', orig: 'stmt.pdf' });
    expect(subtract([E(1), b, plain('stmt.pdf'), plain('new.pdf')], [b])).toEqual([E(1), plain('new.pdf')]);
    expect(subtract([plain('a.pdf'), plain('a.pdf')], [plain('a.pdf')])).toEqual([plain('a.pdf')]);
  });
});
