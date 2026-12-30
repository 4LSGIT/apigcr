// tests/storageSeamD5c2e4Functions.test.js
//
/**
 * storage-seam D5c-2e-4 — the automation functions take a DOCUMENT NUMBER
 * (`document_id`) beside the path and link params they always took:
 * storage_move, storage_rename, storage_delete, storage_human_link, parse_pdf,
 * query_ai; and storage_list / storage_import_url / storage_ensure_folder
 * answer on storage that hands out keys.
 *
 * Driven through the REAL registry (lib/internal_functions) and the REAL
 * documentSourceService. Three parts:
 *
 *   1. THE GOLDEN — every function with today's params on Dropbox, over the
 *      recording fake (tests/helpers/recordingDropbox.js): the provider calls,
 *      the output, what was handed to the AI service and to the registry, and
 *      that no SQL ran. tests/fixtures/storageSeamD5c2e4.dropboxGolden.json was
 *      recorded on the commit BEFORE this slice (c1d9b27) and is compared deep
 *      equal: a call added, dropped, reordered or re-argued fails here.
 *      `D5C2E4_GOLDEN_WRITE=1` rewrites it and is refused when CI is set.
 *      HOW IT WAS RECORDED: with lib/internal_functions/storage.js, pdf.js and
 *      ai.js replaced by `git show c1d9b27:<file>` (this test file as it is),
 *      `D5C2E4_GOLDEN_WRITE=1 npx jest <this file> -t "deep equal with the
 *      golden"`, then the three files restored and compared byte for byte.
 *      A case whose step FAILS records `error` ({ message, code }) in place
 *      of `output`. Never record it from the slice's own code.
 *   2. document_id ON DROPBOX — the row's external id reaches the provider in
 *      the call a path makes, and the row is not written (the db stand-in
 *      throws on anything but the one row read).
 *   3. STORAGE THAT HANDS OUT KEYS — a stand-in provider that answers as
 *      services/gcsDocumentProvider.js does. The registry (documentService,
 *      documentIngestService, entityFolderService) is spied here for ORDER and
 *      ARGUMENTS; what the rows end up as on a real engine is
 *      tests/storageSeamD5c2e4Functions.mysql.test.js.
 *
 * All data is made up.
 */

'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('base64');

const fs = require('fs');
const path = require('path');

jest.mock('../services/dropboxService', () => require('./helpers/recordingDropbox').factory());
jest.mock('../services/pdfService', () => ({
  ...jest.requireActual('../services/pdfService'),
  parsePdf: jest.fn(async (buf) => ({ text: `parsed ${buf.length} bytes`, textLength: buf.length, totalPages: 1, pagesReturned: 1, truncated: false, fromMatched: null, toMatched: null })),
  fetchPdfFromUrl: jest.fn(async () => Buffer.from('%PDF from url')),
}));
const mockAi = { calls: [] };
jest.mock('../services/aiService', () => ({
  call: jest.fn(async (db, o) => { mockAi.calls.push(o); return { ok: true, output: 'said', json: null, usage: null, callId: 31 }; }),
}));
const mockCap = { value: null };
jest.mock('../services/mailbox/mailAttachmentService', () => {
  const actual = jest.requireActual('../services/mailbox/mailAttachmentService');
  return { ...actual, get DEFAULT_MAX_BYTES() { return mockCap.value == null ? actual.DEFAULT_MAX_BYTES : mockCap.value; } };
});

const { scrub } = require('./helpers/recordingDropbox');
const fake = require('../services/dropboxService').__fake;
const registry = require('../lib/internal_functions');
const sources = require('../services/documentSourceService');
const documents = require('../services/documentService');
const ingest = require('../services/documentIngestService');
const entityFolders = require('../services/entityFolderService');
const cta = require('../services/ctaService');

const GOLDEN_FILE = path.join(__dirname, 'fixtures', 'storageSeamD5c2e4.dropboxGolden.json');
const SIX = ['storage_move', 'storage_rename', 'storage_delete', 'storage_human_link', 'parse_pdf', 'query_ai'];

const CASE_A = '/  Law/ Case A';
const STATEMENT = `${CASE_A}/Client Uploads/Statement.pdf`;
const SCAN = `${CASE_A}/Drafts/scan.png`;
const OLD = '/  Law/Bin/old.pdf';
const URL_A = 'https://files.example/a.pdf';

function seedDropbox() {
  fake.reset();
  fake.seed({
    folders: [`${CASE_A}/Client Uploads`, `${CASE_A}/Drafts`, '/  Law/Bin'],
    files: [{ path: STATEMENT, bytes: '%PDF-1.7 statement' }, { path: SCAN, bytes: 'PNG bytes' }, { path: OLD, bytes: '%PDF old' }],
    links: [CASE_A, STATEMENT],
    saveUrlBodies: { [URL_A]: Buffer.from('%PDF-1.7 fetched') },
  });
}

/** A db that answers the one row read documentService.getById makes and throws on anything else. */
function rowDb(rows = {}) {
  const db = {
    sql: [],
    query: jest.fn(async (sql, params) => {
      db.sql.push(sql);
      if (sql === 'SELECT * FROM documents WHERE id = ?') {
        const r = rows[String(params[0])];
        return [r ? [{ ...r }] : []];
      }
      throw new Error(`unexpected SQL: ${sql}`);
    }),
  };
  return db;
}
const noSqlDb = () => rowDb({});
const code = async (p) => { try { await p; } catch (e) { return e.code || `uncoded: ${e.message}`; } return 'no throw'; };

let quiet;
/** Silence the functions' own log lines; called again after a restoreAllMocks inside a test. */
function hush() {
  quiet = [jest.spyOn(console, 'log').mockImplementation(() => {}), jest.spyOn(console, 'warn').mockImplementation(() => {})];
}
beforeEach(() => {
  mockAi.calls.length = 0;
  mockCap.value = null;
  hush();
});
afterEach(() => { jest.restoreAllMocks(); sources._setConfigured('dropbox'); });

// ─────────────────────────────────────────────────────────────
// 1. The golden: today's params on Dropbox
// ─────────────────────────────────────────────────────────────

const L = (p) => () => fake.linkFor(p);
const GOLDEN_CASES = [
  ['storage_ensure_folder with subfolders and a link', 'storage_ensure_folder', () => ({ path: '/  Law/ New Case', subfolders: ['Client Uploads'], with_link: true })],
  ['storage_ensure_folder plain', 'storage_ensure_folder', () => ({ path: '/  Law/Bin/ Plain' })],
  ['storage_human_link by path', 'storage_human_link', () => ({ path: `${CASE_A}/Drafts` })],
  ['storage_list by path, recursive, bounded', 'storage_list', () => ({ path: CASE_A, recursive: true, max_entries: 50 })],
  ['storage_list by link and subfolder', 'storage_list', () => ({ human_link: L(CASE_A)(), subfolder: 'Client Uploads' })],
  ['storage_list by link', 'storage_list', () => ({ human_link: L(CASE_A)() })],
  ['storage_move by path', 'storage_move', () => ({ from_path: OLD, to_path: `${CASE_A}/Drafts/old.pdf` })],
  ['storage_move by link, autorename', 'storage_move', () => ({ from_human_link: L(CASE_A)(), to_path: '/  Law/ Case A moved', autorename: true })],
  ['storage_rename by path', 'storage_rename', () => ({ path: OLD, new_name: ' older.pdf' })],
  ['storage_rename by link', 'storage_rename', () => ({ human_link: L(CASE_A)(), new_name: ' Case A2' })],
  ['storage_delete by path', 'storage_delete', () => ({ path: OLD })],
  ['storage_delete by link', 'storage_delete', () => ({ human_link: L(STATEMENT)() })],
  ['storage_import_url to a path, for a case', 'storage_import_url', () => ({ url: URL_A, path: '/  Law/Bin/a.pdf', case_id: 'C1' })],
  ['storage_import_url to a link, no wait, a contact', 'storage_import_url', () => ({ url: URL_A, human_link: L(CASE_A)(), filename: ' a.pdf', subfolder: 'Client Uploads', wait: false, timeout_ms: 90000, contact_id: 7 })],
  ['parse_pdf by path', 'parse_pdf', () => ({ dropbox_path: STATEMENT })],
  ['parse_pdf by link with a credential', 'parse_pdf', () => ({ dropbox_link: L(STATEMENT)(), credential_id: 21 })],
  ['parse_pdf by url', 'parse_pdf', () => ({ url: 'https://court.example/1.pdf' })],
  ['query_ai with a file by path', 'query_ai', () => ({ prompt: 'p', file_dropbox_path: SCAN })],
  ['query_ai with a file by link and a credential', 'query_ai', () => ({ prompt: 'p', file_dropbox_link: L(STATEMENT)(), credential_id: 21 })],
  ['query_ai with a file by url', 'query_ai', () => ({ prompt: 'p', file_url: 'https://x.example/a.pdf' })],
  ['query_ai text only', 'query_ai', () => ({ prompt: 'p', input: 'text' })],
  // steps that FAIL on Dropbox: the same provider calls, the same error
  ['storage_move by path, a source that is not there', 'storage_move', () => ({ from_path: `${CASE_A}/nothing.pdf`, to_path: `${CASE_A}/Drafts/n.pdf` })],
  ['storage_rename by path, a file that is not there', 'storage_rename', () => ({ path: `${CASE_A}/nothing.pdf`, new_name: 'n.pdf' })],
  ['storage_delete of the root', 'storage_delete', () => ({ path: '/' })],
  ['storage_delete by path, a file that is not there', 'storage_delete', () => ({ path: `${CASE_A}/nothing.pdf` })],
  ['storage_list of a folder that is not there', 'storage_list', () => ({ path: '/  Law/No Such Folder' })],
  ['storage_human_link of a path that is not there', 'storage_human_link', () => ({ path: `${CASE_A}/nothing.pdf` })],
  ['parse_pdf by path, a file that is not there', 'parse_pdf', () => ({ dropbox_path: `${CASE_A}/nothing.pdf` })],
  ['query_ai with a file by path that is not there', 'query_ai', () => ({ prompt: 'p', file_dropbox_path: `${CASE_A}/nothing.pdf` })],
  ['storage_import_url with a link and no file name', 'storage_import_url', () => ({ url: URL_A, human_link: L(CASE_A)() })],
];

async function recordGolden() {
  const out = {};
  for (const [label, fn, params] of GOLDEN_CASES) {
    seedDropbox();
    mockAi.calls.length = 0;
    const registered = [];
    jest.spyOn(ingest, 'registerWrittenSafe').mockImplementation(async (db, o) => { registered.push(o); return { ok: true }; });
    const db = noSqlDb();
    const p = params();
    let r = null;
    let error = null;
    try { r = await registry[fn](p, db); } catch (e) { error = { message: String(e && e.message), code: e && e.code !== undefined ? e.code : null }; }
    out[label] = scrub({ fn, params: p, calls: fake.calls, ...(error ? { error } : { output: r.output }), ai: mockAi.calls, registered, sql: db.sql });
    jest.restoreAllMocks();
    hush();
  }
  return out;
}

describe('1. today\'s params on Dropbox: the provider calls and outputs are the ones recorded before this slice', () => {
  test('every function, deep equal with the golden', async () => {
    const now = await recordGolden();
    if (process.env.D5C2E4_GOLDEN_WRITE === '1') {
      if (process.env.CI) throw new Error('the golden is not rewritten in CI');
      fs.writeFileSync(GOLDEN_FILE, `${JSON.stringify(now, null, 2)}\n`);
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN_FILE, 'utf8'));
    expect(Object.keys(now)).toEqual(GOLDEN_CASES.map((c) => c[0]));
    expect(Object.keys(golden)).toEqual(Object.keys(now));
    for (const label of Object.keys(golden)) expect({ label, ...now[label] }).toEqual({ label, ...golden[label] });
  });

  test('the golden is not vacuous: every case recorded a provider call or an output, and none ran SQL', () => {
    const golden = JSON.parse(fs.readFileSync(GOLDEN_FILE, 'utf8'));
    const perFn = {};
    for (const [label, g] of Object.entries(golden)) {
      expect({ label, sql: g.sql }).toEqual({ label, sql: [] });
      perFn[g.fn] = (perFn[g.fn] || 0) + g.calls.length;
    }
    for (const fn of ['storage_ensure_folder', 'storage_human_link', 'storage_list', 'storage_move', 'storage_rename', 'storage_delete', 'storage_import_url', 'parse_pdf', 'query_ai']) {
      expect({ fn, calls: perFn[fn] > 0 }).toEqual({ fn, calls: true });
    }
    expect(golden['storage_move by path'].calls).toEqual([{ fn: 'movePath', args: [{ fromPath: OLD, toPath: `${CASE_A}/Drafts/old.pdf`, autorename: false }] }]);
    expect(golden['storage_delete by path'].calls).toEqual([{ fn: 'deletePath', args: [{ path: OLD }] }]);
    expect(golden['storage_import_url to a path, for a case'].registered).toHaveLength(1);
    expect(golden['query_ai with a file by path'].ai[0].attachments[0].media_type).toBe('image/png');
    const failed = Object.entries(golden).filter(([, g]) => g.error).map(([label]) => label);
    expect(failed).toEqual(GOLDEN_CASES.slice(21).map((c) => c[0]));
    for (const label of failed) {
      expect({ label, message: typeof golden[label].error.message === 'string' && golden[label].error.message.length > 0, output: 'output' in golden[label] }).toEqual({ label, message: true, output: false });
    }
  });
});

// ─────────────────────────────────────────────────────────────
// The param itself
// ─────────────────────────────────────────────────────────────

describe('document_id: what it may be, and one way to name the file per call', () => {
  const BASE = {
    storage_move: { to_path: '/x/y.pdf' }, storage_rename: { new_name: 'y.pdf' }, storage_delete: {},
    storage_human_link: {}, parse_pdf: {}, query_ai: { prompt: 'p' },
  };
  const BAD = [[12], ['12'], { id: 12 }, true, 0, -3, 1.5, '1.5', '012', '12abc', ' ', '1e3', '9999999999999999', Number.MAX_SAFE_INTEGER + 2];

  test.each(SIX)('%s refuses a value that is not a document number, before any query', async (fn) => {
    seedDropbox();
    for (const bad of BAD) {
      const db = noSqlDb();
      expect({ bad, code: await code(registry[fn]({ ...BASE[fn], document_id: bad }, db)) }).toEqual({ bad, code: 'DOCUMENT_ID_INVALID' });
      expect(db.query).not.toHaveBeenCalled();
    }
    expect(fake.calls).toEqual([]);
  });

  const OTHER = {
    storage_move: [{ from_path: OLD }, { from_human_link: 'https://l.example/x' }],
    storage_rename: [{ path: OLD }, { human_link: 'https://l.example/x' }],
    storage_delete: [{ path: OLD }, { human_link: 'https://l.example/x' }],
    storage_human_link: [{ path: OLD }],
    parse_pdf: [{ url: 'https://c.example/1.pdf' }, { dropbox_path: OLD }, { dropbox_link: 'https://l.example/x' }],
    query_ai: [{ file_url: 'https://c.example/1.pdf' }, { file_dropbox_path: OLD }, { file_dropbox_link: 'https://l.example/x' }, { file_asset_id: 4 }],
  };
  test.each(SIX)('%s refuses document_id together with a path or a link, before any query or provider call', async (fn) => {
    seedDropbox();
    for (const other of OTHER[fn]) {
      const db = noSqlDb();
      const p = registry[fn]({ ...BASE[fn], ...other, document_id: 12 }, db);
      await expect(p).rejects.toThrow(`give document_id or ${Object.keys(other)[0]}, not both`);
      expect({ other, code: await code(registry[fn]({ ...BASE[fn], ...other, document_id: '12' }, db)) }).toEqual({ other, code: 'DOCUMENT_ID_CONFLICT' });
      expect(db.query).not.toHaveBeenCalled();
    }
    expect(fake.calls).toEqual([]);
    expect(mockAi.calls).toEqual([]);
  });

  test('nothing given ("", null, undefined — a placeholder with no value) is "not given": the function asks for a source', async () => {
    for (const none of ['', null, undefined]) {
      await expect(registry.storage_move({ to_path: '/x', document_id: none }, noSqlDb())).rejects.toThrow('storage_move requires from_path, from_human_link or document_id');
      await expect(registry.storage_rename({ new_name: 'x', document_id: none }, noSqlDb())).rejects.toThrow('storage_rename requires path, human_link or document_id');
      await expect(registry.storage_delete({ document_id: none }, noSqlDb())).rejects.toThrow('storage_delete requires path, human_link or document_id');
      await expect(registry.storage_human_link({ document_id: none }, noSqlDb())).rejects.toThrow('storage_human_link requires path or document_id');
      await expect(registry.parse_pdf({ document_id: none }, noSqlDb())).rejects.toThrow('parse_pdf: provide exactly one of url, dropbox_path, dropbox_link, document_id');
    }
    // query_ai's file is optional: no document, no file
    await registry.query_ai({ prompt: 'p', document_id: '' }, noSqlDb());
    expect(mockAi.calls[0].attachments).toBeUndefined();
  });

  test.each(SIX)('%s: an unknown number, a row that is not live and a row of unknown storage are coded failures with no provider call', async (fn) => {
    seedDropbox();
    const row = (o) => ({ id: 12, source: 'dropbox', external_id: 'id:f0001', name: 'a.pdf', path: '/a.pdf', path_lower: '/a.pdf', status: 'active', pending_delete_at: null, ...o });
    const run = (rows) => code(registry[fn]({ ...BASE[fn], document_id: 12 }, rowDb(rows)));
    expect(await run({})).toBe('DOCUMENT_NOT_FOUND');
    expect(await run({ 12: row({ status: 'deleted' }) })).toBe('DOCUMENT_NOT_AVAILABLE');
    expect(await run({ 12: row({ status: 'missing' }) })).toBe('DOCUMENT_NOT_AVAILABLE');
    expect(await run({ 12: row({ pending_delete_at: new Date() }) })).toBe('DOCUMENT_NOT_AVAILABLE');
    expect(await run({ 12: row({ external_id: null }) })).toBe('DOCUMENT_NOT_AVAILABLE');
    expect(await run({ 12: row({ external_id: '' }) })).toBe('DOCUMENT_NOT_AVAILABLE');
    expect(await run({ 12: row({ source: 'nowhere' }) })).toBe('DOCUMENT_STORAGE_UNKNOWN');
    expect(fake.calls).toEqual([]);
    expect(mockAi.calls).toEqual([]);
    await expect(registry[fn]({ ...BASE[fn], document_id: 12 }, rowDb({}))).rejects.toThrow(`${fn}: document 12 is not on record`);
  });

  test('the save-time check: document_id alone passes, with a path or link it does not, and yesterday\'s configs still pass', () => {
    const v = registry.__validateFunctionParams;
    expect(v('storage_move', { document_id: 12, to_path: '/x/y.pdf' })).toBeNull();
    expect(v('storage_move', { document_id: '{{pdf.document_id}}', to_path: '/x/y.pdf' })).toBeNull();
    expect(v('storage_move', { document_id: '12', to_path: '/x/y.pdf' })).toBeNull();
    expect(v('storage_move', { document_id: 12, from_path: '/a', to_path: '/x' }).error).toMatch(/only one of: from_path, from_human_link, document_id/);
    expect(v('storage_move', { document_id: 0, to_path: '/x' }).error).toMatch(/document_id: must be >= 1/);
    expect(v('storage_move', { document_id: [12], to_path: '/x' }).error).toMatch(/document_id: must be an integer/);
    expect(v('storage_move', { to_path: '/x' }).error).toMatch(/exactly one of: from_path, from_human_link, document_id/);
    expect(v('storage_rename', { document_id: 12, new_name: 'a' })).toBeNull();
    expect(v('storage_rename', { document_id: 12, path: '/a', new_name: 'a' }).error).toMatch(/only one of/);
    expect(v('storage_delete', { document_id: 12 })).toBeNull();
    expect(v('storage_delete', { document_id: 12, human_link: 'https://l' }).error).toMatch(/only one of/);
    expect(v('storage_human_link', { document_id: 12 })).toBeNull();
    expect(v('storage_human_link', { path: '/a' })).toBeNull();
    expect(v('storage_human_link', {}).error).toMatch(/exactly one of: path, document_id/);
    expect(v('storage_human_link', { path: '/a', document_id: 12 }).error).toMatch(/only one of/);
    expect(v('parse_pdf', { document_id: 12 })).toBeNull();
    expect(v('parse_pdf', { document_id: 12, url: 'https://c.example/1.pdf' }).error).toMatch(/only one of: url, dropbox_path, dropbox_link, document_id/);
    expect(v('query_ai', { prompt: 'p', document_id: 12 })).toBeNull();
    expect(v('query_ai', { prompt: 'p', document_id: 'abc' }).error).toMatch(/document_id: must be an integer/);
    const golden = JSON.parse(fs.readFileSync(GOLDEN_FILE, 'utf8'));
    for (const [label, g] of Object.entries(golden)) expect({ label, problem: v(g.fn, g.params) }).toEqual({ label, problem: null });
  });

  test('no function opens document_id to a clicker, and the helper file adds no function', () => {
    const metas = registry.__getAllMeta();
    for (const [fn, meta] of Object.entries(metas)) {
      expect({ fn, opened: Object.keys(meta.ctaInputParams || {}).includes('document_id') }).toEqual({ fn, opened: false });
    }
    const opened = cta.openedInputParams();
    for (const fn of [...SIX, 'storage_list', 'storage_import_url', 'storage_ensure_folder']) {
      expect({ fn, opened: opened[fn] }).toEqual({ fn, opened: undefined });
      expect({ fn, eligible: cta.isCtaEligible(fn) }).toEqual({ fn, eligible: true });
    }
    expect(cta.isCtaEligible('_documentRef')).toBe(false);
    for (const fn of [...SIX]) {
      expect({ fn, has: metas[fn].params.filter((p) => p.name === 'document_id').map((p) => [p.type, p.required, p.min]) }).toEqual({ fn, has: [['integer', false, 1]] });
    }
    for (const fn of ['storage_list', 'storage_import_url', 'storage_ensure_folder', 'storage_ensure_case_folder']) {
      expect(metas[fn].params.some((p) => p.name === 'document_id')).toBe(false);
    }
    const helper = require('../lib/internal_functions/_documentRef');
    for (const name of Object.keys(helper)) expect(registry[name]).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────
// 2. document_id on Dropbox
// ─────────────────────────────────────────────────────────────

describe('2. document_id on Dropbox: the row\'s external id in the call a path makes; the row is not written', () => {
  const rowFor = (id, p, over = {}) => {
    const n = fake.node(p);
    return { id, source: 'dropbox', external_id: n.id, name: n.name, path: n.path_display, path_lower: n.path_lower, status: 'active', pending_delete_at: null, ...over };
  };
  const golden = () => JSON.parse(fs.readFileSync(GOLDEN_FILE, 'utf8'));
  const ONE_READ = ['SELECT * FROM documents WHERE id = ?'];

  beforeEach(() => { seedDropbox(); });

  test('storage_move: the path call with the id as its source', async () => {
    const id = fake.node(OLD).id;
    const db = rowDb({ 5: rowFor(5, OLD) });
    const r = await registry.storage_move({ document_id: 5, to_path: `${CASE_A}/Drafts/old.pdf` }, db);
    const want = golden()['storage_move by path'].calls;
    want[0].args[0].fromPath = id;
    expect(scrub(fake.calls)).toEqual(want);
    expect(fake.calls).toEqual([{ fn: 'movePath', args: [{ fromPath: id, toPath: `${CASE_A}/Drafts/old.pdf`, autorename: false }] }]);
    expect(r.output.metadata.path_display).toBe(`${CASE_A}/Drafts/old.pdf`);
    expect(r.output.document_id).toBe(5);
    expect(fake.node(OLD)).toBeNull();
    expect(db.sql).toEqual(ONE_READ);
  });

  test('storage_move: autorename true is passed on, and a string of digits is the same document', async () => {
    const id = fake.node(OLD).id;
    await registry.storage_move({ document_id: '5', to_path: STATEMENT, autorename: true }, rowDb({ 5: rowFor(5, OLD) }));
    expect(fake.calls).toEqual([{ fn: 'movePath', args: [{ fromPath: id, toPath: STATEMENT, autorename: true }] }]);
  });

  test('storage_rename: the provider\'s rename of an id (it reads the path, then moves)', async () => {
    const id = fake.node(OLD).id;
    const db = rowDb({ 5: rowFor(5, OLD) });
    const r = await registry.storage_rename({ document_id: 5, new_name: ' older.pdf' }, db);
    expect(fake.calls).toEqual([
      { fn: 'getMetadata', args: [{ path: id }] },
      { fn: 'movePath', args: [{ fromPath: id, toPath: '/  Law/Bin/ older.pdf' }] },
    ]);
    expect(r.output.metadata.name).toBe(' older.pdf');
    expect(r.output.document_id).toBe(5);
    expect(db.sql).toEqual(ONE_READ);
  });

  test('storage_delete: the path call with the id', async () => {
    const id = fake.node(OLD).id;
    const db = rowDb({ 5: rowFor(5, OLD) });
    const r = await registry.storage_delete({ document_id: 5 }, db);
    expect(fake.calls).toEqual([{ fn: 'deletePath', args: [{ path: id }] }]);
    expect(r.output.document_id).toBe(5);
    expect(fake.node(OLD)).toBeNull();
    expect(db.sql).toEqual(ONE_READ);
  });

  test('storage_human_link: the provider\'s link for the id, and no in-app answer', async () => {
    const id = fake.node(STATEMENT).id;
    const db = rowDb({ 6: rowFor(6, STATEMENT) });
    const r = await registry.storage_human_link({ document_id: 6 }, db);
    expect(fake.calls).toEqual([{ fn: 'getOrCreateSharedLink', args: [{ path: id }] }]);
    expect(r.output).toEqual({ shared_link: fake.linkFor(STATEMENT), document_id: 6 });
    expect(db.sql).toEqual(ONE_READ);
  });

  test('parse_pdf: the download by id, the credential only when given', async () => {
    const id = fake.node(STATEMENT).id;
    const db = rowDb({ 6: rowFor(6, STATEMENT) });
    const r = await registry.parse_pdf({ document_id: 6 }, db);
    expect(fake.calls).toEqual([{ fn: 'downloadFile', args: [{ path: id }] }]);
    expect(r.output.text).toBe(golden()['parse_pdf by path'].output.text);
    fake.calls.length = 0;
    await registry.parse_pdf({ document_id: 6, credential_id: 21 }, db);
    expect(fake.calls).toEqual([{ fn: 'downloadFile', args: [{ path: id, credentialId: 21 }] }]);
    expect(db.sql).toEqual([...ONE_READ, ...ONE_READ]);
  });

  test('query_ai: the download by id, and the attachment the path call builds', async () => {
    const id = fake.node(SCAN).id;
    const db = rowDb({ 7: rowFor(7, SCAN) });
    await registry.query_ai({ prompt: 'p', document_id: 7 }, db);
    expect(fake.calls).toEqual([{ fn: 'downloadFile', args: [{ path: id }] }]);
    expect(scrub(mockAi.calls)).toEqual(golden()['query_ai with a file by path'].ai);
    expect(db.sql).toEqual(ONE_READ);
  });

  test('query_ai on Dropbox: the provider\'s name for the file decides its type, not a row the sync has not caught up with', async () => {
    const db = rowDb({ 7: rowFor(7, SCAN, { name: 'renamed-since.docx' }) });
    await registry.query_ai({ prompt: 'p', document_id: 7 }, db);
    expect(mockAi.calls[0].attachments[0]).toMatchObject({ type: 'image', media_type: 'image/png' });
  });

  test('storage_delete of a row already deleted is refused on Dropbox (only key storage finishes a delete)', async () => {
    const db = rowDb({ 5: rowFor(5, OLD, { status: 'deleted' }) });
    expect(await code(registry.storage_delete({ document_id: 5 }, db))).toBe('DOCUMENT_NOT_AVAILABLE');
    expect(fake.calls).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────
// 3. Storage that hands out keys
// ─────────────────────────────────────────────────────────────

const KEYED = 'keyed_2e4_unit';
const K = { log: [], objects: new Map(), fail: {}, minted: 0 };
const norm = (p) => { const parts = String(p == null ? '' : p).split('/').filter((s) => s !== ''); return parts.length ? `/${parts.join('/')}` : ''; };
const gone = (key) => Object.assign(new Error(`No such object: ${key}`), { code: 'KEYED_NO_OBJECT', status: 404 });
const noLink = () => Object.assign(new Error('document storage (keyed): this storage has no human links'), { code: 'STORAGE_NO_HUMAN_LINK' });
const kEntry = (key, p) => ({ '.tag': 'file', id: key, name: p == null ? null : p.slice(p.lastIndexOf('/') + 1), path_display: p, path_lower: p == null ? null : p.toLowerCase(), size: K.objects.has(key) ? K.objects.get(key).length : null, rev: '1' });
const need = (what, key) => {
  if (key && typeof key === 'object') throw noLink();
  if (typeof key !== 'string' || !/^doc\//.test(key)) throw Object.assign(new Error(`document storage (keyed): ${what} takes a key`), { code: 'STORAGE_GCS_BAD_KEY' });
  if (K.fail[what]) throw K.fail[what];
  if (!K.objects.has(key)) throw gone(key);
};
sources.register(KEYED, {
  capabilities: Object.freeze({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false }),
  nameRules: Object.freeze({
    duplicateNames: 'allowed', caseSensitive: true,
    // services/gcsDocumentProvider.js's rule: no "/", no control character, 255 at most
    canStore(name) {
      if (typeof name !== 'string' || name === '') return { ok: false, reason: 'empty' };
      if (name.length > 255) return { ok: false, reason: 'longer than 255 characters' };
      for (let i = 0; i < name.length; i++) { const c = name.charCodeAt(i); if (c === 47 || c < 32) return { ok: false, reason: 'illegal character' }; }
      return { ok: true };
    },
  }),
  context: async () => ({}),
  joinPath: (...parts) => norm(parts.filter((x) => x != null && x !== '').join('/')),
  normalizePath: norm,
  isNotFound: (e) => !!(e && e.code === 'KEYED_NO_OBJECT'),
  async stat(db, key) { K.log.push(['stat', key]); need('stat', key); return kEntry(key, null); },
  async download(db, key, opts) { K.log.push(['download', key, opts]); need('download', key); return { buffer: K.objects.get(key), metadata: kEntry(key, null) }; },
  async move(db, key, toPath, opts) { K.log.push(['move', key, toPath, opts]); need('move', key); return { metadata: kEntry(key, norm(toPath)), stored: 'unchanged' }; },
  async rename(db, key, newName) { K.log.push(['rename', key, newName]); need('rename', key); return { metadata: { ...kEntry(key, null), name: newName }, stored: 'unchanged' }; },
  async remove(db, key) { K.log.push(['remove', key]); need('remove', key); K.objects.delete(key); return { id: key, removed: true }; },
  async upload(db, dest, content) {
    K.log.push(['upload', dest, content.length]);
    if (K.fail.upload) throw K.fail.upload;
    const key = `doc/00000000-0000-4000-8000-${String(++K.minted).padStart(12, '0')}`;
    K.objects.set(key, Buffer.from(content));
    return kEntry(key, norm(dest.path));
  },
  async ensureFolder(db, dest, opts) { K.log.push(['ensureFolder', dest, opts]); return { externalId: null, path: norm(dest.path), existed: true, subfolders: (opts.subfolders || []).map((s) => norm(`${dest.path}/${s}`)), humanLink: null }; },
  async ensureSharedLink() { K.log.push(['ensureSharedLink']); throw noLink(); },
  async resolveHumanLink() { K.log.push(['resolveHumanLink']); throw noLink(); },
  async list() { K.log.push(['list']); throw Object.assign(new Error('a folder of this storage is listed from the registry'), { code: 'STORAGE_NO_LISTING' }); },
  async importUrl() { K.log.push(['importUrl']); throw Object.assign(new Error('this storage cannot fetch a URL itself'), { code: 'STORAGE_NO_IMPORT_URL' }); },
});

const KEY1 = 'doc/11111111-1111-4111-8111-111111111111';
const kRow = (o = {}) => ({ id: 40, source: KEYED, external_id: KEY1, name: 'Notice.pdf', path: '/Law/Inbox/Notice.pdf', path_lower: '/law/inbox/notice.pdf', status: 'active', pending_delete_at: null, ...o });
const names = () => K.log.map((c) => c[0]);

describe('3. storage that hands out keys', () => {
  let order;
  beforeEach(() => {
    K.log.length = 0; K.objects.clear(); K.fail = {}; K.minted = 0;
    K.objects.set(KEY1, Buffer.from('%PDF-1.7 notice'));
    expect(sources._setConfigured(KEYED)).toBe(true);
    seedDropbox();
    order = [];
  });
  const spy = (obj, name, impl) => jest.spyOn(obj, name).mockImplementation(async (...a) => { order.push(name); return impl(...a); });

  describe('a path or a link names no file there', () => {
    const CALLS = [
      ['storage_move', { from_path: '/Law/Inbox/Notice.pdf', to_path: '/Law/x.pdf' }, 'from_path'],
      ['storage_move', { from_human_link: 'https://l.example/x', to_path: '/Law/x.pdf' }, 'from_human_link'],
      ['storage_move', { from_path: KEY1, to_path: '/Law/x.pdf' }, 'from_path'],
      ['storage_rename', { path: '/Law/Inbox/Notice.pdf', new_name: 'x.pdf' }, 'path'],
      ['storage_rename', { human_link: 'https://l.example/x', new_name: 'x.pdf' }, 'human_link'],
      ['storage_delete', { path: '/Law/Inbox/Notice.pdf' }, 'path'],
      ['storage_delete', { path: KEY1 }, 'path'],
      ['storage_delete', { human_link: 'https://l.example/x' }, 'human_link'],
      ['parse_pdf', { dropbox_path: '/Law/Inbox/Notice.pdf' }, 'dropbox_path'],
      ['parse_pdf', { dropbox_link: 'https://l.example/x' }, 'dropbox_link'],
      ['query_ai', { prompt: 'p', file_dropbox_path: '/Law/Inbox/Notice.pdf' }, 'file_dropbox_path'],
      ['query_ai', { prompt: 'p', file_dropbox_link: 'https://l.example/x' }, 'file_dropbox_link'],
    ];
    test.each(CALLS)('%s %j is refused with one message that names document_id; the provider is not asked', async (fn, params, word) => {
      const db = noSqlDb();
      const p = registry[fn](params, db);
      await expect(p).rejects.toThrow(new RegExp(`^${fn}: ${word} names no file on this firm's storage, which keeps each file under its document number — pass document_id`));
      expect(await code(registry[fn](params, db))).toBe('STORAGE_NEEDS_DOCUMENT_ID');
      expect(K.log).toEqual([]);
      expect(db.query).not.toHaveBeenCalled();
      expect(K.objects.has(KEY1)).toBe(true);
      expect(mockAi.calls).toEqual([]);
    });

    test('a url source and an asset are not storage: parse_pdf by url and query_ai by file_url still run', async () => {
      const r = await registry.parse_pdf({ url: 'https://court.example/1.pdf' }, noSqlDb());
      expect(r.output.text).toBe('parsed 13 bytes');
      await registry.query_ai({ prompt: 'p', file_url: 'https://x.example/a.pdf' }, noSqlDb());
      expect(mockAi.calls[0].attachments).toEqual([{ type: 'document', url: 'https://x.example/a.pdf' }]);
      expect(K.log).toEqual([]);
    });
  });

  describe('storage_move by document_id', () => {
    const wire = (o = {}) => {
      spy(documents, 'freeLogicalPath', async (db, source, p, name) => o.free || { path: p, name });
      spy(documents, 'moveRow', async (db, id, place) => (o.noRow ? null : { ...kRow(), path: place.path, name: place.name, path_lower: place.path.toLowerCase() }));
      spy(documents, 'listLinks', async () => o.links || []);
      spy(documents, 'reconcilePathLinks', async () => 1);
      spy(entityFolders, 'casePathLower', async (db, caseId) => (o.folders || {})[caseId] || null);
      const origMove = sources.get(KEYED).move;
      jest.spyOn(sources.get(KEYED), 'move').mockImplementation(async (...a) => { order.push('provider.move'); return origMove(...a); });
    };

    test('the registry\'s free name, then the provider, then the row — with the provider\'s own answer', async () => {
      wire();
      const db = rowDb({ 40: kRow() });
      const r = await registry.storage_move({ document_id: 40, to_path: '/Law//Cases/A/Notice.pdf/' }, db);
      expect(order).toEqual(['freeLogicalPath', 'provider.move', 'moveRow', 'listLinks']);
      expect(documents.freeLogicalPath).toHaveBeenCalledWith(db, KEYED, '/Law/Cases/A/Notice.pdf', 'Notice.pdf', { exceptExternalId: KEY1 });
      expect(K.log).toEqual([['move', KEY1, '/Law/Cases/A/Notice.pdf', { autorename: false }]]);
      expect(documents.moveRow).toHaveBeenCalledWith(db, 40, { path: '/Law/Cases/A/Notice.pdf', name: 'Notice.pdf' }, { eventSource: 'automation' });
      expect(r).toEqual({ success: true, output: {
        metadata: { ...kEntry(KEY1, '/Law/Cases/A/Notice.pdf'), document_id: 40 }, stored: 'unchanged', document_id: 40,
      } });
      expect(documents.reconcilePathLinks).not.toHaveBeenCalled();
    });

    test('a taken name is refused unless autorename is true, and then the free name is the one moved to and written', async () => {
      wire({ free: { path: '/Law/Cases/A/Notice (1).pdf', name: 'Notice (1).pdf' } });
      const db = rowDb({ 40: kRow() });
      const p = registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/Notice.pdf' }, db);
      await expect(p).rejects.toThrow('storage_move: "Notice.pdf" is already in that folder — pass autorename: true to file it as "Notice (1).pdf"');
      expect(await code(registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/Notice.pdf', autorename: 'true' }, db))).toBe('STORAGE_NAME_TAKEN');
      expect(K.log).toEqual([]);
      expect(documents.moveRow).not.toHaveBeenCalled();

      const r = await registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/Notice.pdf', autorename: true }, db);
      expect(K.log).toEqual([['move', KEY1, '/Law/Cases/A/Notice (1).pdf', { autorename: true }]]);
      expect(documents.moveRow).toHaveBeenCalledWith(db, 40, { path: '/Law/Cases/A/Notice (1).pdf', name: 'Notice (1).pdf' }, { eventSource: 'automation' });
      expect(r.output.metadata.name).toBe('Notice (1).pdf');
    });

    test('a provider that fails after the free name, or answers no place, writes no row; a row gone at the write is a failure', async () => {
      wire();
      const db = rowDb({ 40: kRow() });
      K.fail.move = new Error('bucket down');
      await expect(registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/Notice.pdf' }, db)).rejects.toThrow('bucket down');
      expect(documents.moveRow).not.toHaveBeenCalled();
      K.fail = {};
      K.objects.delete(KEY1);
      await expect(registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/Notice.pdf' }, db)).rejects.toThrow('No such object');
      expect(documents.moveRow).not.toHaveBeenCalled();
      K.objects.set(KEY1, Buffer.from('x'));
      for (const answer of [null, {}, { metadata: null }, { metadata: { name: 'a.pdf', path_display: null } }, { metadata: { name: null, path_display: '/a.pdf' } }]) {
        sources.get(KEYED).move.mockImplementationOnce(async () => answer);
        expect(await code(registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/Notice.pdf' }, db))).toBe('STORAGE_MOVE_UNANSWERED');
      }
      expect(documents.moveRow).not.toHaveBeenCalled();
      expect(await code(registry.storage_move({ document_id: 40, to_path: '///' }, db))).toBe('STORAGE_BAD_DEST');
    });

    test('a row that vanished before the write is DOCUMENT_NOT_FOUND', async () => {
      wire({ noRow: true });
      expect(await code(registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/Notice.pdf' }, rowDb({ 40: kRow() })))).toBe('DOCUMENT_NOT_FOUND');
      expect(documents.listLinks).not.toHaveBeenCalled();
    });

    test('the machine\'s links to the folder it left are taken back; the case whose folder now holds it is kept; a person\'s links are not looked at', async () => {
      const links = [
        { link_type: 'case', link_id: 'OLD', relation: 'path', created_by: null },
        { link_type: 'case', link_id: 'NEW', relation: 'path', created_by: null },
        { link_type: 'case', link_id: 'HUMAN', relation: 'path', created_by: 6 },
        { link_type: 'case', link_id: 'UPLOAD', relation: 'upload', created_by: null },
        { link_type: 'contact', link_id: '9', relation: 'path', created_by: null },
      ];
      wire({ links, folders: { OLD: '/law/inbox', NEW: '/law/cases/a', HUMAN: '/law/cases/a', UPLOAD: '/law/cases/a' } });
      const db = rowDb({ 40: kRow() });
      await registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/Notice.pdf' }, db);
      expect(entityFolders.casePathLower.mock.calls.map((c) => [c[1], c[2]])).toEqual([['OLD', { source: KEYED }], ['NEW', { source: KEYED }]]);
      expect(documents.reconcilePathLinks).toHaveBeenCalledWith(db, 40, 'NEW');
      expect(order.slice(-1)).toEqual(['reconcilePathLinks']);
    });

    test('no case folder holds it now: every machine path-link goes; a folder that only shares a prefix does not keep one', async () => {
      wire({ links: [{ link_type: 'case', link_id: 'OLD', relation: 'path', created_by: null }], folders: { OLD: '/law/cases/a-old' } });
      const db = rowDb({ 40: kRow() });
      await registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A-old.pdf' }, db);
      expect(documents.reconcilePathLinks).toHaveBeenCalledWith(db, 40, null);
    });

    test.each([
      ['a person\'s path-link', { link_type: 'case', link_id: 'A', relation: 'path', created_by: 6 }],
      ['an upload link', { link_type: 'case', link_id: 'A', relation: 'upload', created_by: null }],
      ['a contact\'s path-link', { link_type: 'contact', link_id: 'A', relation: 'path', created_by: null }],
    ])('%s alone is no machine case link: no folder is asked and nothing is reconciled', async (label, link) => {
      wire({ links: [link], folders: { A: '/law/cases/a' } });
      const r = await registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/Notice.pdf' }, rowDb({ 40: kRow() }));
      expect(r.success).toBe(true);
      expect(documents.listLinks).toHaveBeenCalledTimes(1);
      expect(entityFolders.casePathLower).not.toHaveBeenCalled();
      expect(documents.reconcilePathLinks).not.toHaveBeenCalled();
    });

    test('a name the storage or the registry cannot hold is refused before the registry or the provider is asked', async () => {
      wire();
      const db = rowDb({ 40: kRow() });
      for (const [to, why] of [
        ['/Law/Cases/A/a\u0001b.pdf', 'the file\'s name cannot be stored (illegal character)'],
        [`/Law/Cases/A/${'n'.repeat(252)}.pdf`, 'the file\'s name cannot be stored (longer than 255 characters)'],
      ]) {
        await expect(registry.storage_move({ document_id: 40, to_path: to }, db)).rejects.toThrow(`storage_move: ${why}`);
        expect(await code(registry.storage_move({ document_id: 40, to_path: to }, db))).toBe('STORAGE_BAD_NAME');
      }
      expect(order).toEqual([]);
      expect(K.log).toEqual([]);
      // the registry's own free name is judged before the provider is asked
      jest.restoreAllMocks(); hush();
      wire({ free: { path: '/Law/Cases/A/a\u0001 (1).pdf', name: 'a\u0001 (1).pdf' } });
      expect(await code(registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/a.pdf', autorename: true }, db))).toBe('STORAGE_BAD_NAME');
      expect(K.log).toEqual([]);
      expect(documents.moveRow).not.toHaveBeenCalled();
    });

    test('where the storage states no rule, documents.name is the limit: 512 characters kept, 513 refused (counted as characters)', async () => {
      wire();
      jest.replaceProperty(sources.get(KEYED), 'nameRules', Object.freeze({ duplicateNames: 'allowed' }));
      expect(documents.COLUMN_LIMITS.name).toBe(512);
      const db = rowDb({ 40: kRow() });
      const ok = `${'é'.repeat(508)}.pdf`;
      expect((await registry.storage_move({ document_id: 40, to_path: `/Law/${ok}` }, db)).success).toBe(true);
      const emoji = `${'\u{1F600}'.repeat(508)}.pdf`;   // 512 characters, 1020 UTF-16 units
      expect((await registry.storage_move({ document_id: 40, to_path: `/Law/${emoji}` }, db)).success).toBe(true);
      K.log.length = 0; order.length = 0;
      const p = registry.storage_move({ document_id: 40, to_path: `/Law/e${ok}` }, db);
      await expect(p).rejects.toThrow('storage_move: the file\'s name is longer than 512 characters');
      expect(await code(registry.storage_move({ document_id: 40, to_path: `/Law/e${ok}` }, db))).toBe('STORAGE_BAD_NAME');
      expect(order).toEqual([]);
      expect(K.log).toEqual([]);
    });

    test('a link clean-up that fails does not fail the move', async () => {
      wire({ links: [{ link_type: 'case', link_id: 'OLD', relation: 'path', created_by: null }] });
      documents.reconcilePathLinks.mockImplementation(async () => { throw new Error('lock wait'); });
      const r = await registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/Notice.pdf' }, rowDb({ 40: kRow() }));
      expect(r.success).toBe(true);
      expect(quiet[1]).toHaveBeenCalledWith(expect.stringMatching(/document 40: links to the folder it left were not cleared \(lock wait\)/));
    });
  });

  describe('storage_rename by document_id', () => {
    const wire = (o = {}) => {
      spy(documents, 'freeLogicalPath', async (db, source, p, name) => o.free || { path: p, name });
      spy(documents, 'renameRow', async (db, id, name) => (o.noRow ? null : { ...kRow(), name, path: `/Law/Inbox/${name}`, path_lower: `/law/inbox/${name}`.toLowerCase() }));
      spy(documents, 'upsertFromEntry', async () => { throw new Error('the rename entry has no path: it is never registered'); });
      const orig = sources.get(KEYED).rename;
      jest.spyOn(sources.get(KEYED), 'rename').mockImplementation(async (...a) => { order.push('provider.rename'); return orig(...a); });
    };

    test('a name the storage or the registry cannot hold is refused before the registry or the provider is asked', async () => {
      wire();
      const db = rowDb({ 40: kRow() });
      for (const [name, why] of [
        ['a\u0001b.pdf', 'the file\'s name cannot be stored (illegal character)'],
        [`${'n'.repeat(252)}.pdf`, 'the file\'s name cannot be stored (longer than 255 characters)'],
      ]) {
        await expect(registry.storage_rename({ document_id: 40, new_name: name }, db)).rejects.toThrow(`storage_rename: ${why}`);
        expect(await code(registry.storage_rename({ document_id: 40, new_name: name }, db))).toBe('STORAGE_BAD_NAME');
      }
      jest.replaceProperty(sources.get(KEYED), 'nameRules', Object.freeze({ duplicateNames: 'allowed' }));
      await expect(registry.storage_rename({ document_id: 40, new_name: 'n'.repeat(513) }, db)).rejects.toThrow('storage_rename: the file\'s name is longer than 512 characters');
      expect(order).toEqual([]);
      expect(K.log).toEqual([]);
      expect((await registry.storage_rename({ document_id: 40, new_name: 'n'.repeat(512) }, db)).success).toBe(true);
    });

    test('a free name in the row\'s own folder, the provider asked, then the row; the output\'s place is the row\'s', async () => {
      wire();
      const db = rowDb({ 40: kRow() });
      const r = await registry.storage_rename({ document_id: 40, new_name: ' Order.pdf' }, db);
      expect(order).toEqual(['freeLogicalPath', 'provider.rename', 'renameRow']);
      expect(documents.freeLogicalPath).toHaveBeenCalledWith(db, KEYED, '/Law/Inbox/ Order.pdf', ' Order.pdf', { exceptExternalId: KEY1 });
      expect(K.log).toEqual([['rename', KEY1, ' Order.pdf']]);
      expect(documents.renameRow).toHaveBeenCalledWith(db, 40, ' Order.pdf', { eventSource: 'automation' });
      expect(r.output).toEqual({
        metadata: { ...kEntry(KEY1, null), name: ' Order.pdf', path_display: '/Law/Inbox/ Order.pdf', path_lower: '/law/inbox/ order.pdf', document_id: 40 },
        stored: 'unchanged', document_id: 40,
      });
      expect(documents.upsertFromEntry).not.toHaveBeenCalled();
    });

    test('a taken name, a name with "/", a row with no folder, a provider failure: nothing is written', async () => {
      wire({ free: { path: '/Law/Inbox/Order (1).pdf', name: 'Order (1).pdf' } });
      const db = rowDb({ 40: kRow(), 41: kRow({ id: 41, path: null, path_lower: null }), 42: kRow({ id: 42, path: '' }) });
      await expect(registry.storage_rename({ document_id: 40, new_name: 'Order.pdf' }, db)).rejects.toThrow('storage_rename: "Order.pdf" is already in that folder');
      expect(await code(registry.storage_rename({ document_id: 40, new_name: 'Order.pdf' }, db))).toBe('STORAGE_NAME_TAKEN');
      expect(await code(registry.storage_rename({ document_id: 40, new_name: 'a/b.pdf' }, db))).toBe('STORAGE_BAD_NAME');
      expect(await code(registry.storage_rename({ document_id: 40, new_name: ['Order.pdf'] }, db))).toBe('STORAGE_BAD_NAME');
      expect(await code(registry.storage_rename({ document_id: 41, new_name: 'Order.pdf' }, db))).toBe('DOCUMENT_NOT_AVAILABLE');
      expect(await code(registry.storage_rename({ document_id: 42, new_name: 'Order.pdf' }, db))).toBe('DOCUMENT_NOT_AVAILABLE');
      expect(K.log).toEqual([]);
      documents.freeLogicalPath.mockImplementation(async (d, s, p, name) => ({ path: p, name }));
      K.fail.rename = new Error('bucket down');
      await expect(registry.storage_rename({ document_id: 40, new_name: 'Order.pdf' }, db)).rejects.toThrow('bucket down');
      expect(documents.renameRow).not.toHaveBeenCalled();
    });

    test('a row that vanished before the write is DOCUMENT_NOT_FOUND', async () => {
      wire({ noRow: true });
      expect(await code(registry.storage_rename({ document_id: 40, new_name: 'Order.pdf' }, rowDb({ 40: kRow() })))).toBe('DOCUMENT_NOT_FOUND');
    });
  });

  describe('storage_delete by document_id', () => {
    const wire = (o = {}) => {
      spy(documents, 'update', async (db, id, fields) => (o.noRow ? null : { ...kRow(), ...(o.stays ? {} : fields) }));
      const orig = sources.get(KEYED).remove;
      jest.spyOn(sources.get(KEYED), 'remove').mockImplementation(async (...a) => { order.push('provider.remove'); return orig(...a); });
    };

    test('the row is marked deleted first, the object removed second', async () => {
      wire();
      const db = rowDb({ 40: kRow() });
      const r = await registry.storage_delete({ document_id: 40 }, db);
      expect(order).toEqual(['update', 'provider.remove']);
      expect(documents.update).toHaveBeenCalledWith(db, 40, { status: 'deleted' }, { eventSource: 'automation' });
      expect(K.log).toEqual([['remove', KEY1]]);
      expect(K.objects.has(KEY1)).toBe(false);
      expect(r).toEqual({ success: true, output: { id: KEY1, removed: true, document_id: 40 } });
    });

    test('the object could not be removed: the row is already deleted and the step fails saying so', async () => {
      wire();
      K.fail.remove = new Error('bucket down');
      const db = rowDb({ 40: kRow() });
      const p = registry.storage_delete({ document_id: 40 }, db);
      await expect(p).rejects.toThrow('storage_delete: document 40 is marked deleted, but its stored file was not removed (bucket down) — run the step again');
      expect(order).toEqual(['update', 'provider.remove']);
      expect(await code(registry.storage_delete({ document_id: 40 }, db))).toBe('STORAGE_DELETE_INCOMPLETE');
      expect(K.objects.has(KEY1)).toBe(true);
    });

    test('a second run finishes it: a row already deleted is not written again, and the object goes', async () => {
      wire();
      const db = rowDb({ 40: kRow({ status: 'deleted' }) });
      const r = await registry.storage_delete({ document_id: 40 }, db);
      expect(order).toEqual(['provider.remove']);
      expect(r.output).toEqual({ id: KEY1, removed: true, document_id: 40 });
      expect(K.objects.has(KEY1)).toBe(false);
    });

    test('an object already gone is a delete that is done, for a live row and for a deleted one', async () => {
      wire();
      K.objects.delete(KEY1);
      const r = await registry.storage_delete({ document_id: 40 }, rowDb({ 40: kRow() }));
      expect(order).toEqual(['update', 'provider.remove']);
      expect(r.output).toEqual({ id: KEY1, removed: true, already_gone: true, document_id: 40 });
      const again = await registry.storage_delete({ document_id: 40 }, rowDb({ 40: kRow({ status: 'deleted' }) }));
      expect(again.output.already_gone).toBe(true);
    });

    test('a row that could not be marked deleted leaves the object alone', async () => {
      wire({ noRow: true });
      expect(await code(registry.storage_delete({ document_id: 40 }, rowDb({ 40: kRow() })))).toBe('DOCUMENT_NOT_FOUND');
      expect(K.log).toEqual([]);
      jest.restoreAllMocks(); hush();
      order.length = 0;
      wire({ stays: true });
      expect(await code(registry.storage_delete({ document_id: 40 }, rowDb({ 40: kRow() })))).toBe('DOCUMENT_NOT_FOUND');
      expect(K.log).toEqual([]);
      expect(K.objects.has(KEY1)).toBe(true);
    });

    test('a missing row, or one waiting out a delete, is still refused', async () => {
      wire();
      expect(await code(registry.storage_delete({ document_id: 40 }, rowDb({ 40: kRow({ status: 'missing' }) })))).toBe('DOCUMENT_NOT_AVAILABLE');
      expect(await code(registry.storage_delete({ document_id: 40 }, rowDb({ 40: kRow({ pending_delete_at: new Date() }) })))).toBe('DOCUMENT_NOT_AVAILABLE');
      expect(order).toEqual([]);
    });
  });

  describe('parse_pdf and query_ai by document_id', () => {
    test('parse_pdf downloads by the key', async () => {
      const db = rowDb({ 40: kRow() });
      const r = await registry.parse_pdf({ document_id: 40, output_var: 'notice' }, db);
      expect(K.log).toEqual([['download', KEY1, {}]]);
      expect(r.output.text).toBe('parsed 15 bytes');
      expect(r.set_vars.notice.text).toBe('parsed 15 bytes');
    });

    test('parse_pdf: a file over 25 MB is refused, and a provider failure is the step\'s', async () => {
      K.objects.set(KEY1, Buffer.alloc(25 * 1024 * 1024 + 1));
      await expect(registry.parse_pdf({ document_id: 40 }, rowDb({ 40: kRow() }))).rejects.toThrow('parse_pdf: file exceeds 25MB');
      K.objects.set(KEY1, Buffer.alloc(25 * 1024 * 1024));
      await expect(registry.parse_pdf({ document_id: 40 }, rowDb({ 40: kRow() }))).resolves.toMatchObject({ success: true });
      K.fail.download = new Error('bucket down');
      await expect(registry.parse_pdf({ document_id: 40 }, rowDb({ 40: kRow() }))).rejects.toThrow('parse_pdf: bucket down');
    });

    test('query_ai takes the file\'s type from the ROW\'s name: the storage knows none', async () => {
      K.objects.set(KEY1, Buffer.from('PNG bytes'));
      await registry.query_ai({ prompt: 'p', document_id: 40 }, rowDb({ 40: kRow({ name: 'Scan.PNG' }) }));
      expect(K.log).toEqual([['download', KEY1, {}]]);
      expect(mockAi.calls[0].attachments).toEqual([{ type: 'image', media_type: 'image/png', data_base64: Buffer.from('PNG bytes').toString('base64') }]);
      await registry.query_ai({ prompt: 'p', document_id: 40 }, rowDb({ 40: kRow({ name: 'Notice.pdf' }) }));
      expect(mockAi.calls[1].attachments[0]).toMatchObject({ type: 'document', media_type: 'application/pdf' });
      expect(quiet[0].mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[QUERY_AI]')).every((l) => l.endsWith(' file=document:40'))).toBe(true);
      expect(quiet[0].mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[QUERY_AI]')).length).toBe(2);
      await expect(registry.query_ai({ prompt: 'p', document_id: 40 }, rowDb({ 40: kRow({ name: 'Letter.docx' }) }))).rejects.toThrow('unsupported file type ".docx"');
      await expect(registry.query_ai({ prompt: 'p', document_id: 40 }, rowDb({ 40: kRow({ name: null }) }))).rejects.toThrow('cannot infer file type');
    });

    test('query_ai: the 20 MB cap and a provider failure', async () => {
      K.objects.set(KEY1, Buffer.alloc(20 * 1024 * 1024 + 1));
      await expect(registry.query_ai({ prompt: 'p', document_id: 40 }, rowDb({ 40: kRow() }))).rejects.toThrow('query_ai: file exceeds 20MB attachment cap');
      K.fail.download = new Error('bucket down');
      await expect(registry.query_ai({ prompt: 'p', document_id: 40 }, rowDb({ 40: kRow() }))).rejects.toThrow('query_ai: bucket down');
      expect(mockAi.calls).toEqual([]);
    });
  });

  describe('links, where storage has none', () => {
    test('storage_human_link by document_id answers the staff link that opens the document in the app', async () => {
      const shell = require('../lib/shellLinks');
      const r = await registry.storage_human_link({ document_id: 40 }, rowDb({ 40: kRow() }));
      expect(r.output).toEqual({ shared_link: shell.documentLink(null, 40), in_app: true, document_id: 40 });
      expect(r.output.shared_link).toMatch(/^https:\/\/[^/]+\/\?document=40$/);
      expect(K.log).toEqual([]);
    });

    test('storage_human_link by path fails with a message that says what to do, not the provider\'s raw words', async () => {
      const p = registry.storage_human_link({ path: '/Law/Cases/A' }, noSqlDb());
      await expect(p).rejects.toThrow('storage_human_link: this firm\'s storage has no link to a path — pass document_id for the link that opens one document in the app');
      expect(await code(registry.storage_human_link({ path: '/Law/Cases/A' }, noSqlDb()))).toBe('STORAGE_NO_HUMAN_LINK');
    });

    test('storage_human_link by path: any other provider failure is passed on as it is', async () => {
      jest.spyOn(sources.get(KEYED), 'ensureSharedLink').mockImplementation(async () => { throw Object.assign(new Error('bucket down'), { code: 'STORAGE_GCS' }); });
      const p = registry.storage_human_link({ path: '/Law/Cases/A' }, noSqlDb());
      await expect(p).rejects.toThrow(/^bucket down$/);
    });

    test('storage_ensure_folder with_link: the folder is made, shared_link is null, and the output says why', async () => {
      const r = await registry.storage_ensure_folder({ path: '/Law/Cases/B', subfolders: ['Docs'], with_link: true }, noSqlDb());
      expect(K.log).toEqual([['ensureFolder', { path: '/Law/Cases/B' }, { subfolders: ['Docs'], humanLink: true }]]);
      expect(r).toEqual({ success: true, output: {
        path: '/Law/Cases/B', existed: true, subfolders_created: ['/Law/Cases/B/Docs'], shared_link: null,
        link_unavailable: 'this storage has no folder links: the folder is its path, and a case\'s files are on its Documents tab',
      } });
      expect(quiet[1]).toHaveBeenCalledWith(expect.stringMatching(/with_link asked of storage that has no links/));
    });

    test('storage_ensure_folder without with_link says nothing about links', async () => {
      const r = await registry.storage_ensure_folder({ path: '/Law/Cases/B' }, noSqlDb());
      expect(r.output).toEqual({ path: '/Law/Cases/B', existed: true, subfolders_created: [], shared_link: null });
      const f = await registry.storage_ensure_folder({ path: '/Law/Cases/B', with_link: 'true' }, noSqlDb());
      expect(f.output).not.toHaveProperty('link_unavailable');
    });
  });

  describe('storage_list', () => {
    test('a path is answered from the registry, with recursive and max_entries passed on and the answer as it came', async () => {
      const listing = { entries: [{ '.tag': 'folder', name: 'Docs', path_display: '/Law/Cases/A/Docs', path_lower: '/law/cases/a/docs' }, { '.tag': 'file', id: KEY1, name: 'Notice.pdf', path_display: '/Law/Cases/A/Notice.pdf', path_lower: '/law/cases/a/notice.pdf', size: 15, server_modified: null, document_id: 40 }], count: 2, truncated: true };
      spy(documents, 'listFolder', async () => listing);
      const db = noSqlDb();
      const r = await registry.storage_list({ path: '/Law/Cases/A', recursive: true, max_entries: 2 }, db);
      expect(K.log).toEqual([['list']]);
      expect(documents.listFolder).toHaveBeenCalledWith(db, KEYED, '/Law/Cases/A', { recursive: true, limit: 2 });
      expect(r).toEqual({ success: true, output: listing });
      await registry.storage_list({ path: '/Law/Cases/A' }, db);
      expect(documents.listFolder).toHaveBeenLastCalledWith(db, KEYED, '/Law/Cases/A', { recursive: false, limit: undefined });
      // the registry matches the stored spelling: a path typed without its first "/" or with "//" is the same folder
      for (const typed of ['Law/Cases/A/Client Uploads', '/Law//Cases/A/Client Uploads', '/Law/Cases/A/Client Uploads/']) {
        await registry.storage_list({ path: typed }, db);
        expect({ typed, asked: documents.listFolder.mock.calls.at(-1)[2] }).toEqual({ typed, asked: '/Law/Cases/A/Client Uploads' });
      }
    });

    test('a link fails clearly — alone, and with a subfolder — and the registry is not read', async () => {
      spy(documents, 'listFolder', async () => ({ entries: [], count: 0, truncated: false }));
      for (const params of [{ human_link: 'https://l.example/x' }, { human_link: 'https://l.example/x', subfolder: 'Docs' }]) {
        await expect(registry.storage_list(params, noSqlDb())).rejects.toThrow('storage_list: this firm\'s storage has no folder links — list the folder by path');
        expect(await code(registry.storage_list(params, noSqlDb()))).toBe('STORAGE_NO_HUMAN_LINK');
      }
      expect(documents.listFolder).not.toHaveBeenCalled();
    });

    test('the registry\'s refusal (the root) keeps its code and is named as the step\'s; another provider failure is passed on', async () => {
      const p = registry.storage_list({ path: '/' }, noSqlDb());
      await expect(p).rejects.toThrow(/^storage_list: documentService: listFolder does not list the root/);
      expect(await code(registry.storage_list({ path: '/' }, noSqlDb()))).toBe('DOC_FOLDER_REQUIRED');
      jest.spyOn(sources.get(KEYED), 'list').mockImplementation(async () => { throw Object.assign(new Error('bucket down'), { code: 'STORAGE_GCS' }); });
      spy(documents, 'listFolder', async () => ({ entries: [], count: 0, truncated: false }));
      await expect(registry.storage_list({ path: '/Law' }, noSqlDb())).rejects.toThrow(/^bucket down$/);
      expect(documents.listFolder).not.toHaveBeenCalled();
    });
  });

  describe('storage_import_url: the app fetches and uploads', () => {
    let fetched;
    const answer = (body, init = {}) => new Response(body, { status: 200, ...init });
    const wire = (o = {}) => {
      fetched = [];
      jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => { fetched.push([String(url), init]); return o.fetch ? o.fetch(String(url), init) : answer('%PDF-1.7 fetched'); });
      spy(documents, 'freeLogicalPath', async (db, source, p, name) => o.free || { path: p, name });
      spy(ingest, 'registerWritten', async () => { if (o.registerThrows) throw new Error(o.registerThrows); return { document: { id: 77 }, links: [] }; });
      spy(ingest, 'registerWrittenSafe', async () => { throw new Error('the safe registration is not used here'); });
      spy(entityFolders, 'caseFolderLink', async () => o.bound || { found: true, link: null, path: '/Law/Cases/A', bound: true });
      const orig = sources.get(KEYED).upload;
      jest.spyOn(sources.get(KEYED), 'upload').mockImplementation(async (...a) => { order.push('provider.upload'); return orig(...a); });
    };
    const NEW_KEY = 'doc/00000000-0000-4000-8000-000000000001';

    test('to a path: fetched, named by the registry, uploaded, and registered with its links in one transaction', async () => {
      wire();
      const db = noSqlDb();
      const r = await registry.storage_import_url({ url: URL_A, path: '/Law//Inbox/a.pdf', case_id: 'C1', contact_id: 7, wait: false }, db);
      expect(fetched.map((f) => f[0])).toEqual([URL_A]);
      expect(order).toEqual(['freeLogicalPath', 'provider.upload', 'registerWritten']);
      expect(documents.freeLogicalPath).toHaveBeenCalledWith(db, KEYED, '/Law/Inbox/a.pdf', 'a.pdf');
      expect(K.log).toEqual([['upload', { path: '/Law/Inbox/a.pdf' }, 16]]);
      expect(K.objects.get(NEW_KEY).toString()).toBe('%PDF-1.7 fetched');
      expect(ingest.registerWritten).toHaveBeenCalledWith(db, {
        entry: kEntry(NEW_KEY, '/Law/Inbox/a.pdf'), source: KEYED,
        links: [{ type: 'case', id: 'C1' }, { type: 'contact', id: 7 }],
        createdBy: null, eventSource: 'automation', atomic: true,
      });
      expect(r).toEqual({ success: true, output: { status: 'complete', metadata: { ...kEntry(NEW_KEY, '/Law/Inbox/a.pdf'), document_id: 77 }, document_id: 77 } });
      expect(names()).not.toContain('importUrl');
    });

    test('only a provider that SAYS it cannot fetch is fetched for: one that declares nothing is asked itself', async () => {
      wire();
      const p = sources.get(KEYED);
      const { importUrl, ...undeclared } = p.capabilities;
      expect(importUrl).toBe(false);
      jest.replaceProperty(p, 'capabilities', Object.freeze(undeclared));
      await expect(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, noSqlDb())).rejects.toThrow('this storage cannot fetch a URL itself');
      expect(names()).toContain('importUrl');
      expect(fetched).toEqual([]);
      expect(names()).not.toContain('upload');
    });

    test('a taken name: the registry\'s free name is the one uploaded under; no links when none are named', async () => {
      wire({ free: { path: '/Law/Inbox/a (1).pdf', name: 'a (1).pdf' } });
      const db = noSqlDb();
      const r = await registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf', case_id: '', contact_id: null }, db);
      expect(K.log).toEqual([['upload', { path: '/Law/Inbox/a (1).pdf' }, 16]]);
      expect(ingest.registerWritten.mock.calls[0][1].links).toEqual([]);
      expect(r.output.metadata.name).toBe('a (1).pdf');
    });

    test('no path: the case\'s folder, with the subfolder and the file name — a link is not needed and not read', async () => {
      wire();
      const db = noSqlDb();
      await registry.storage_import_url({ url: URL_A, human_link: 'https://l.example/ignored', filename: ' a.pdf', subfolder: 'Client Uploads', case_id: 'C1' }, db);
      expect(entityFolders.caseFolderLink).toHaveBeenCalledWith(db, 'C1');
      expect(K.log).toEqual([['upload', { path: '/Law/Cases/A/Client Uploads/ a.pdf' }, 16]]);
      K.log.length = 0;
      await registry.storage_import_url({ url: URL_A, filename: 'b.pdf', case_id: 'C1' }, db);
      expect(K.log).toEqual([['upload', { path: '/Law/Cases/A/b.pdf' }, 16]]);
      expect(names()).not.toContain('resolveHumanLink');
    });

    test('no path and no case, no file name, a name with "/", a case with no folder: clear failures before anything is fetched', async () => {
      wire({ bound: { found: true, link: null, path: null, bound: false } });
      const db = noSqlDb();
      const p = registry.storage_import_url({ url: URL_A, human_link: 'https://l.example/x', filename: 'a.pdf' }, db);
      await expect(p).rejects.toThrow('storage_import_url: this firm\'s storage has no folder links — give path (ending in the file\'s name), or case_id with filename to file into that case\'s folder');
      expect(await code(registry.storage_import_url({ url: URL_A, human_link: 'https://l.example/x', filename: 'a.pdf', case_id: '' }, db))).toBe('STORAGE_NO_HUMAN_LINK');
      expect(await code(registry.storage_import_url({ url: URL_A, case_id: 'C1' }, db))).toBe('STORAGE_NO_HUMAN_LINK');
      expect(await code(registry.storage_import_url({ url: URL_A, case_id: 'C1', filename: ['a.pdf'] }, db))).toBe('STORAGE_NO_HUMAN_LINK');
      expect(await code(registry.storage_import_url({ url: URL_A }, db))).toBe('STORAGE_NO_HUMAN_LINK');
      expect(await code(registry.storage_import_url({ url: URL_A, case_id: 'C1', filename: 'x/a.pdf' }, db))).toBe('STORAGE_BAD_NAME');
      await expect(registry.storage_import_url({ url: URL_A, case_id: 'C1', filename: 'a.pdf' }, db)).rejects.toThrow('storage_import_url: case C1 has no folder yet — run storage_ensure_case_folder first');
      entityFolders.caseFolderLink.mockImplementation(async () => ({ found: true, link: null, path: '/Law/Cases/A', bound: false }));
      expect(await code(registry.storage_import_url({ url: URL_A, case_id: 'C1', filename: 'a.pdf' }, db))).toBe('STORAGE_CASE_FOLDER_MISSING');
      entityFolders.caseFolderLink.mockImplementation(async () => ({ found: true, link: 'https://l.example/x', path: null, bound: true }));
      expect(await code(registry.storage_import_url({ url: URL_A, case_id: 'C1', filename: 'a.pdf' }, db))).toBe('STORAGE_CASE_FOLDER_MISSING');
      expect(await code(registry.storage_import_url({ url: URL_A, path: '///' }, db))).toBe('STORAGE_BAD_DEST');
      await expect(registry.storage_import_url({ path: '/Law/a.pdf' }, db)).rejects.toThrow('storage_import_url requires url');
      expect(fetched).toEqual([]);
      expect(K.log).toEqual([]);
    });

    test('a private or internal address is refused, and so is a redirect to one; nothing is stored', async () => {
      wire({ fetch: (url) => (url === 'https://files.example/hop' ? answer(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } }) : answer('secret')) });
      const db = noSqlDb();
      for (const bad of ['http://localhost/x.pdf', 'http://127.0.0.1/x.pdf', 'http://169.254.169.254/computeMetadata/v1/', 'http://10.0.0.5/x.pdf', 'http://[::1]/x.pdf', 'https://files.example/hop']) {
        expect({ bad, code: await code(registry.storage_import_url({ url: bad, path: '/Law/Inbox/a.pdf' }, db)) }).toEqual({ bad, code: 'ADDRESS_NOT_ALLOWED' });
      }
      expect(fetched.map((f) => f[0])).toEqual(['https://files.example/hop']);
      expect(await code(registry.storage_import_url({ url: 'file:///etc/passwd', path: '/Law/Inbox/a.pdf' }, db))).toBe('STORAGE_IMPORT_FETCH_FAILED');
      expect(K.log).toEqual([]);
      expect(documents.freeLogicalPath).not.toHaveBeenCalled();
    });

    test('the size cap: stated in Content-Length, or met while the body streams; a file of exactly the cap is kept', async () => {
      const actual = jest.requireActual('../services/mailbox/mailAttachmentService').DEFAULT_MAX_BYTES;
      expect(actual).toBe(40 * 1024 * 1024);
      const db = noSqlDb();
      wire({ fetch: () => answer('small', { headers: { 'content-length': String(actual + 1) } }) });
      await expect(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, db)).rejects.toThrow('storage_import_url: the file is larger than 40 MB');
      expect(await code(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, db))).toBe('STORAGE_IMPORT_TOO_LARGE');
      expect(K.log).toEqual([]);
      jest.restoreAllMocks(); hush();
      wire({ fetch: () => answer('small', { headers: { 'content-length': String(actual) } }) });
      expect((await registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/stated.pdf' }, db)).output.status).toBe('complete');
      K.log.length = 0;

      jest.restoreAllMocks(); hush();
      mockCap.value = 10;
      const chunks = (parts) => new ReadableStream({ start(c) { for (const p of parts) c.enqueue(Buffer.from(p)); c.close(); } });
      wire({ fetch: () => answer(chunks(['12345', '67890', '1'])) });
      expect(await code(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, db))).toBe('STORAGE_IMPORT_TOO_LARGE');
      expect(K.log).toEqual([]);
      expect(documents.freeLogicalPath).not.toHaveBeenCalled();

      jest.restoreAllMocks(); hush();
      wire({ fetch: () => answer(chunks(['12345', '67890'])) });
      const r = await registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, db);
      expect(r.output.status).toBe('complete');
      expect(K.log).toEqual([['upload', { path: '/Law/Inbox/a.pdf' }, 10]]);
    });

    test('an answer that is not 2xx, a fetch that fails, a body that breaks: the step fails and nothing is stored', async () => {
      const db = noSqlDb();
      wire({ fetch: () => answer('gone', { status: 404 }) });
      await expect(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, db)).rejects.toThrow('storage_import_url: the URL answered HTTP 404');
      jest.restoreAllMocks(); hush();
      wire({ fetch: () => { throw new TypeError('fetch failed', { cause: new Error('ECONNREFUSED') }); } });
      await expect(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, db)).rejects.toThrow('storage_import_url: the URL could not be fetched (ECONNREFUSED)');
      jest.restoreAllMocks(); hush();
      wire({ fetch: () => answer(new ReadableStream({ start(c) { c.enqueue(Buffer.from('12')); c.error(new Error('socket hang up')); } })) });
      await expect(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, db)).rejects.toThrow('storage_import_url: the download stopped (socket hang up)');
      expect(await code(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, db))).toBe('STORAGE_IMPORT_FETCH_FAILED');
      expect(K.log).toEqual([]);
    });

    test('what the editor is told about timeout_ms is true of both storages: 25000 declared (Dropbox\'s poll), 60000 said for the app\'s own download', () => {
      const t = registry.storage_import_url.__meta.params.find((p) => p.name === 'timeout_ms');
      expect(t.default).toBe(25000);
      expect(t.description).toContain('(default 25000)');
      expect(t.description).toContain('a step that leaves it unset gets 60000ms there, not 25000');
      expect(registry.storage_import_url.__meta.params.find((p) => p.name === 'wait').description).toContain('Means nothing on storage where the app fetches the file itself');
    });

    test('the time limit: 60 s for the whole fetch, or timeout_ms (capped at the function\'s ceiling)', async () => {
      const limits = [];
      const real = AbortSignal.timeout.bind(AbortSignal);
      jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { limits.push(ms); return real(ms); });
      wire();
      const db = noSqlDb();
      await registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, db);
      await registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/b.pdf', timeout_ms: 90000 }, db);
      await registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/c.pdf', timeout_ms: 99999999 }, db);
      expect(limits).toEqual([60000, 90000, 300000]);
      expect(fetched[0][1].signal).toBeInstanceOf(AbortSignal);
    });

    test('a registration that fails: the uploaded object is removed and the step fails — no file without a row', async () => {
      wire({ registerThrows: 'link refused' });
      const db = noSqlDb();
      const p = registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf', case_id: 'C1' }, db);
      await expect(p).rejects.toThrow('storage_import_url: the file was fetched but its document record could not be written (link refused) — nothing was kept');
      expect(names()).toEqual(['upload', 'remove']);
      expect(K.log[1]).toEqual(['remove', NEW_KEY]);
      expect(K.objects.has(NEW_KEY)).toBe(false);
      K.fail.remove = new Error('bucket down');
      expect(await code(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf', case_id: 'C1' }, db))).toBe('STORAGE_IMPORT_NOT_REGISTERED');
      expect(quiet[1]).toHaveBeenCalledWith(expect.stringMatching(/the unregistered file doc\/\S+ was not removed \(bucket down\)/));
    });

    test('a file that is stored, not registered and not removed again raises ONE error alert naming its key; the step fails either way', async () => {
      const alerting = require('../lib/alerting');
      const sent = [];
      jest.spyOn(alerting, 'alert').mockImplementation(async (db, o) => { sent.push([db, o]); });
      wire({ registerThrows: 'link refused' });
      const db = noSqlDb();
      // removed again: nothing to tell anyone
      expect(await code(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf', case_id: 'C1' }, db))).toBe('STORAGE_IMPORT_NOT_REGISTERED');
      expect(sent).toEqual([]);
      K.fail.remove = new Error('bucket down');
      const SIGNED = 'https://files.example/a.pdf?sig=SECRETSIGNATURE';
      expect(await code(registry.storage_import_url({ url: SIGNED, path: '/Law/Inbox/a.pdf', case_id: 'C1', contact_id: 7 }, db))).toBe('STORAGE_IMPORT_NOT_REGISTERED');
      const key = 'doc/00000000-0000-4000-8000-000000000002';
      expect(K.objects.has(key)).toBe(true);
      expect(sent).toHaveLength(1);
      expect(sent[0][0]).toBe(db);
      expect(sent[0][1]).toEqual({
        source: 'app', kind: 'storage_import_unregistered', severity: 'error', group_key: 'storage_import_unregistered',
        dedup_key: `storage_import_unregistered:${KEYED}:${key}`,
        title: 'Automation import: a file is stored but not registered',
        message: expect.stringContaining(`key ${key}, ${KEYED}`),
        context: { key, source: KEYED, path: '/Law/Inbox/a.pdf', url_host: 'files.example', case_id: 'C1', contact_id: 7, register_error: 'link refused', remove_error: 'bucket down' },
      });
      expect(sent[0][1].message).toContain('(link refused)');
      expect(sent[0][1].message).toContain('(bucket down)');
      expect(JSON.stringify(sent[0][1])).not.toContain('SECRETSIGNATURE');
      // an alert that cannot be raised changes nothing about the step's own failure
      alerting.alert.mockImplementation(async () => { throw new Error('alerts down'); });
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      expect(await code(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, db))).toBe('STORAGE_IMPORT_NOT_REGISTERED');
      expect(err).toHaveBeenCalledWith(expect.stringContaining('the unregistered-file alert failed: alerts down'));
    });

    test('an empty answer is refused: nothing is named, stored or registered', async () => {
      wire({ fetch: () => answer('') });
      const p = registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, noSqlDb());
      await expect(p).rejects.toThrow('storage_import_url: the URL answered an empty file — nothing was stored');
      expect(await code(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, noSqlDb()))).toBe('STORAGE_IMPORT_EMPTY');
      expect(order).toEqual([]);
      expect(K.log).toEqual([]);
    });

    test('a name the storage or the registry cannot hold is refused before anything is fetched', async () => {
      wire();
      for (const [params, why] of [
        [{ path: '/Law/Inbox/a\u0001b.pdf' }, 'illegal character'],
        [{ path: `/Law/Inbox/${'n'.repeat(252)}.pdf` }, 'longer than 255 characters'],
        [{ case_id: 'C1', filename: 'a\u0001b.pdf' }, 'illegal character'],
      ]) {
        const p = registry.storage_import_url({ url: URL_A, ...params }, noSqlDb());
        await expect(p).rejects.toThrow(`storage_import_url: the file's name cannot be stored (${why})`);
        expect(await code(registry.storage_import_url({ url: URL_A, ...params }, noSqlDb()))).toBe('STORAGE_BAD_NAME');
      }
      expect(fetched).toEqual([]);
      expect(order.filter((o) => o !== 'caseFolderLink')).toEqual([]);
      // the registry's free name is judged too, before the upload
      jest.restoreAllMocks(); hush();
      wire({ free: { path: '/Law/Inbox/a\u0001 (1).pdf', name: 'a\u0001 (1).pdf' } });
      expect(await code(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, noSqlDb()))).toBe('STORAGE_BAD_NAME');
      expect(K.log).toEqual([]);
      // a name of exactly the limit is kept
      jest.restoreAllMocks(); hush();
      wire();
      const ok = await registry.storage_import_url({ url: URL_A, path: `/Law/Inbox/${'n'.repeat(251)}.pdf` }, noSqlDb());
      expect(ok.output.status).toBe('complete');
    });

    test('an upload that fails registers nothing', async () => {
      wire();
      K.fail.upload = new Error('bucket down');
      await expect(registry.storage_import_url({ url: URL_A, path: '/Law/Inbox/a.pdf' }, noSqlDb())).rejects.toThrow('bucket down');
      expect(ingest.registerWritten).not.toHaveBeenCalled();
    });
  });
});

describe('a firm with rows of two storages: the ROW\'s own storage decides how a document is handled', () => {
  beforeEach(() => {
    K.log.length = 0; K.objects.clear(); K.fail = {}; K.minted = 0;
    K.objects.set(KEY1, Buffer.from('%PDF-1.7 notice'));
    seedDropbox();
  });

  test('configured Dropbox, a row of key storage: moved the registry\'s way, and its link is the in-app one', async () => {
    expect(sources.configured()).toBe('dropbox');
    jest.spyOn(documents, 'freeLogicalPath').mockImplementation(async (db, source, p, name) => ({ path: p, name }));
    jest.spyOn(documents, 'moveRow').mockImplementation(async (db, id, place) => ({ ...kRow(), path: place.path, name: place.name, path_lower: place.path.toLowerCase() }));
    jest.spyOn(documents, 'listLinks').mockImplementation(async () => []);
    const db = rowDb({ 40: kRow() });
    await registry.storage_move({ document_id: 40, to_path: '/Law/Cases/A/Notice.pdf' }, db);
    expect(documents.freeLogicalPath).toHaveBeenCalledWith(db, KEYED, '/Law/Cases/A/Notice.pdf', 'Notice.pdf', { exceptExternalId: KEY1 });
    expect(K.log).toEqual([['move', KEY1, '/Law/Cases/A/Notice.pdf', { autorename: false }]]);
    expect(documents.moveRow).toHaveBeenCalledTimes(1);
    const link = await registry.storage_human_link({ document_id: 40 }, db);
    expect(link.output).toMatchObject({ in_app: true, document_id: 40 });
    expect(fake.calls).toEqual([]);
  });

  test('configured key storage, a Dropbox row: the provider\'s own move by its id, the row left to the sync, a real link', async () => {
    expect(sources._setConfigured(KEYED)).toBe(true);
    jest.spyOn(documents, 'moveRow').mockImplementation(async () => { throw new Error('a Dropbox row is not written'); });
    const n = fake.node(OLD);
    const db = rowDb({ 5: { id: 5, source: 'dropbox', external_id: n.id, name: n.name, path: n.path_display, path_lower: n.path_lower, status: 'active', pending_delete_at: null } });
    await registry.storage_move({ document_id: 5, to_path: `${CASE_A}/Drafts/old.pdf` }, db);
    expect(fake.calls).toEqual([{ fn: 'movePath', args: [{ fromPath: n.id, toPath: `${CASE_A}/Drafts/old.pdf`, autorename: false }] }]);
    expect(K.log).toEqual([]);
    fake.calls.length = 0;
    const link = await registry.storage_human_link({ document_id: 5 }, db);
    expect(link.output).toEqual({ shared_link: fake.linkFor(`${CASE_A}/Drafts/old.pdf`), document_id: 5 });
    expect(db.sql).toEqual(['SELECT * FROM documents WHERE id = ?', 'SELECT * FROM documents WHERE id = ?']);
  });
});

describe('the questions asked of storage read as "Dropbox" when they cannot be answered', () => {
  test('a source service that cannot say whether names repeat does not refuse a path', () => {
    const helper = require('../lib/internal_functions/_documentRef');
    jest.spyOn(sources, 'duplicateNamesAllowed').mockImplementation(() => { throw new Error('NO_TENANT'); });
    expect(helper.byNumberOnly()).toBe(false);
    sources.duplicateNamesAllowed.mockImplementation(() => 'yes');
    expect(helper.byNumberOnly()).toBe(false);
    sources.duplicateNamesAllowed.mockImplementation(() => true);
    expect(sources.configured()).toBe('dropbox');
    expect(helper.byNumberOnly()).toBe(false);   // people arrange Dropbox: a path names a file there whatever it says of names
    expect(sources._setConfigured(KEYED)).toBe(true);
    expect(helper.byNumberOnly()).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────
// Storage that keeps two files of one name AND is arranged by people
// ─────────────────────────────────────────────────────────────

const BOTH = 'both_2e4_unit';
const B = { log: [] };
sources.register(BOTH, {
  capabilities: Object.freeze({ humanManaged: true, directUpload: false, humanLink: true, listChanges: true, changeNotify: false, importUrl: true }),
  nameRules: Object.freeze({ duplicateNames: 'allowed', caseSensitive: true }),
  context: async () => ({}),
  normalizePath: (p) => String(p),
  isNotFound: () => false,
  async move(db, id, toPath, opts) { B.log.push(['move', id, toPath, opts]); return { metadata: { id, name: 'moved.pdf', path_display: toPath } }; },
  async rename(db, id, newName) { B.log.push(['rename', id, newName]); return { metadata: { id, name: newName } }; },
  async remove(db, id) { B.log.push(['remove', id]); return { id, removed: true }; },
  async download(db, id, opts) { B.log.push(['download', id, opts]); return { buffer: Buffer.from('%PDF both'), metadata: { name: 'b.pdf' } }; },
});

describe('a provider that allows repeated names AND is human-managed is handled as Dropbox is: its own call, the row never written', () => {
  const bRow = (o = {}) => ({ id: 60, source: BOTH, external_id: 'b:1', name: 'b.pdf', path: '/X/b.pdf', path_lower: '/x/b.pdf', status: 'active', pending_delete_at: null, ...o });
  beforeEach(() => {
    B.log.length = 0;
    for (const name of ['moveRow', 'renameRow', 'update', 'freeLogicalPath']) {
      jest.spyOn(documents, name).mockImplementation(async () => { throw new Error(`documentService.${name} is not for a human-managed row`); });
    }
  });

  test('the real moveRow refuses such a row — which is why it is never reached', async () => {
    jest.restoreAllMocks(); hush();
    const db = { query: jest.fn(async () => [[bRow()]]) };
    expect(await code(documents.moveRow(db, 60, { path: '/Y/b.pdf', name: 'b.pdf' }))).toBe('DOC_PLACE_HUMAN_MANAGED');
  });

  test('move, rename and delete by number: one provider call each, with the caller\'s own arguments', async () => {
    const db = rowDb({ 60: bRow() });
    const m = await registry.storage_move({ document_id: 60, to_path: '/Y//b.pdf', autorename: true }, db);
    expect(m.output.document_id).toBe(60);
    await registry.storage_rename({ document_id: 60, new_name: 'c\u0001.pdf' }, db);
    await registry.storage_delete({ document_id: 60 }, db);
    expect(B.log).toEqual([['move', 'b:1', '/Y//b.pdf', { autorename: true }], ['rename', 'b:1', 'c\u0001.pdf'], ['remove', 'b:1']]);
    for (const name of ['moveRow', 'renameRow', 'update', 'freeLogicalPath']) expect(documents[name]).not.toHaveBeenCalled();
    expect(await code(registry.storage_delete({ document_id: 60 }, rowDb({ 60: bRow({ status: 'deleted' }) })))).toBe('DOCUMENT_NOT_AVAILABLE');
  });

  test('and storage that keeps ONE file per name is never the registry\'s to move, human-managed or not', async () => {
    K.log.length = 0; K.objects.clear(); K.fail = {};
    K.objects.set(KEY1, Buffer.from('%PDF-1.7 notice'));
    jest.spyOn(sources, 'duplicateNamesAllowed').mockImplementation(() => false);
    await registry.storage_move({ document_id: 40, to_path: '/Y//b.pdf' }, rowDb({ 40: kRow() }));
    expect(K.log).toEqual([['move', KEY1, '/Y//b.pdf', { autorename: false }]]);
    expect(documents.moveRow).not.toHaveBeenCalled();
    expect(documents.freeLogicalPath).not.toHaveBeenCalled();
  });

  test('configured, it does not refuse a path: the question "by number only?" is no', () => {
    expect(sources._setConfigured(BOTH)).toBe(true);
    expect(sources.duplicateNamesAllowed()).toBe(true);
    expect(require('../lib/internal_functions/_documentRef').byNumberOnly()).toBe(false);
  });
});
