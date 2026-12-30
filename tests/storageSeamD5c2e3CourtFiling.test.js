// tests/storageSeamD5c2e3CourtFiling.test.js
//
// storage-seam D5c-2e-3 — services/courtDocFilingService on storage that hands
// out keys, without an engine. tests/storageSeamD5c2e3CourtFiling.mysql.test.js
// runs the same sweep over the real tables; this file holds what an engine
// does not show: which branch the CONFIGURED provider selects, the order of
// the writes, every way a move can end, and that a report issues no write.
//
// Real: courtDocFilingService and documentSourceService (two stand-in
// providers are registered through it — one that lists, one that answers as
// services/gcsDocumentProvider.js does — and the sweep finds its provider
// there, as in production). In memory: `db` (it answers exactly the service's
// own SQL constants; an unknown statement throws), the registry (`documents`)
// and the registration, which moves the registry's row. One `log` holds every
// write and every provider call in order.
//
// Every name, case number and path here is made up.
//
//   npx jest tests/storageSeamD5c2e3CourtFiling.test.js

'use strict';

const svc = require('../services/courtDocFilingService');
const sources = require('../services/documentSourceService');
const dbLock = require('../lib/dbLock');

const { SQL } = svc;
const NOW = new Date('2026-12-24T12:00:00Z');
const INBOX = '/Law/ To Sort';
const CASE_DIR = '/Law/Cases/Roe - 99-40786';
const DOCKET_DIR = `${CASE_DIR}/Docket - Roe - 99-40786`;
const NAME = '99-40786 - 054 - Notice of Hearing.pdf';
const TO = `${DOCKET_DIR}/${NAME}`;
const KEY = 'doc/00000000-0000-4000-8000-000000000001';
const KEYED = 'keyed_2e3_unit';
const LISTING = 'listing_2e3_unit';

const stamp = (doc) => `99-40786-abc    Doc ${doc}    Filed 12/21/26    Entered 12/21/26 11:26:57    Page 1 of 1`;
const nef = (doc, docketText) => [
  'Notice of Electronic Filing',
  'The following transaction was received from Roe, Pat entered on 12/21/2026 at 11:26 AM EST and filed on 12/21/2026',
  'Case Name: Sam Example', 'Case Number: 99-40786-abc', `Document Number: ${doc}`, '', 'Docket Text:', docketText, '',
  'The following document(s) are associated with this transaction:',
].join('\n');
const norm = (p) => { const parts = String(p == null ? '' : p).split('/').filter((s) => s !== ''); return parts.length ? `/${parts.join('/')}` : ''; };
const parent = (p) => p.slice(0, p.lastIndexOf('/'));

// The world of one test. Both providers read it, so a test picks its storage
// by naming the configured source and nothing else.
let W;

const fileOf = (r) => ({
  '.tag': 'file', id: r.key, name: r.path.slice(r.path.lastIndexOf('/') + 1), path_display: r.path, path_lower: r.path.toLowerCase(),
  size: 100, server_modified: r.mod || '2026-12-24T10:00:00.000Z',
});
const liveRows = () => W.rows.filter((r) => r.status === 'active');

sources.register(KEYED, {
  nameRules: Object.freeze({ duplicateNames: 'allowed' }),
  joinPath: (...parts) => norm(parts.join('/')),
  normalizePath: norm,
  async stat(db, key) { W.log.push(['stat', key]); return { '.tag': 'file', id: key, name: null, path_display: null, path_lower: null }; },
  async list() { W.log.push(['list']); throw Object.assign(new Error('listed from the registry'), { code: 'STORAGE_NO_LISTING' }); },
  async download(db, key) { W.log.push(['download', key]); return { buffer: Buffer.from(W.texts[key] || ''), metadata: { id: key, content_hash: `md5:${key.slice(-4)}` } }; },
  async ensureFolder(db, dest) { W.log.push(['ensureFolder', dest.path]); return { path: dest.path }; },
  async move(db, key, toPath, opts) {
    W.log.push(['move', key, toPath, opts]);
    if (W.moveThrows) throw new Error(W.moveThrows);
    if (W.moveAnswers !== undefined) return W.moveAnswers;
    return { metadata: { '.tag': 'file', id: key, name: toPath.slice(toPath.lastIndexOf('/') + 1), path_display: toPath, path_lower: toPath.toLowerCase(), size: 100 }, stored: 'unchanged' };
  },
});
sources.register(LISTING, {
  joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs].join('/'),
  async list(db, dest, opts) {
    W.log.push(['list', dest, opts]);
    const here = liveRows().filter((r) => parent(r.path) === dest.path).map((r) => ({ ...fileOf(r), content_hash: 'h'.repeat(64) }));
    const folders = dest.path === CASE_DIR ? [{ '.tag': 'folder', name: 'Docket - Roe - 99-40786', path_display: DOCKET_DIR }] : [];
    return { entries: [...folders, ...here], truncated: !!W.truncated };
  },
  async download(db, key) { W.log.push(['download', key]); return { buffer: Buffer.from(W.texts[key] || ''), metadata: null }; },
  async ensureFolder(db, dest) { W.log.push(['ensureFolder', dest.path]); return {}; },
  async move(db, key, toPath, opts) {
    W.log.push(['move', key, toPath, opts]);
    const r = W.rows.find((x) => x.key === key);
    r.path = toPath;
    return { metadata: fileOf(r) };
  },
  async stat(db, key) { W.log.push(['stat', key]); return fileOf(W.rows.find((x) => x.key === key)); },
});

function makeWorld(o = {}) {
  W = {
    log: [],
    rows: o.rows || [{ key: KEY, path: `${INBOX}/show_temp.pdf`, status: 'active' }],   // the registry (and, for the listing provider, the folder tree)
    texts: { [KEY]: stamp(54), ...(o.texts || {}) },
    files: [],      // court_doc_files
    entries: [],    // court_docket_entries
    truncated: o.truncated,
    moveThrows: o.moveThrows,
    moveAnswers: o.moveAnswers,
  };
  let nextFile = 100;
  const conn = {
    async query(sql) {
      if (sql === dbLock.getLockSql('got')) return [[{ got: 1 }]];
      if (sql === dbLock.RELEASE_SQL) return [[{ r: 1 }]];
      throw new Error(`fake lock connection: unexpected statement ${sql}`);
    },
    release() {},
  };
  const db = {
    async getConnection() { return conn; },
    async query(sql, params = []) {
      if (sql === SQL.existing) return [W.files.filter((f) => params[0].includes(f.inbox_external_id)).map((f) => ({ ...f }))];
      if (sql === SQL.entryByKey) {
        const e = W.entries.find((x) => x.docket_key === params[0]);
        if (!e) return [[]];
        const f = W.files.find((x) => x.id === e.file_id);
        return [[{ id: e.id, file_id: e.file_id, file_status: f ? f.status : null, file_hash: f ? f.content_hash : null }]];
      }
      if (sql === SQL.notices) return [[{ id: 1, subject: 'x', body: nef(54, 'Notice of Hearing') }]];
      if (sql === SQL.moving) return [W.files.filter((f) => f.status === 'moving').map((f) => ({ ...f }))];
      if (sql === SQL.fileId) return [W.files.filter((f) => f.inbox_external_id === params[0]).map((f) => ({ id: f.id }))];
      if (sql === SQL.upsertEntry) {
        W.log.push(['db', 'upsertEntry', params[0]]);
        if (!W.entries.some((x) => x.docket_key === params[0])) W.entries.push({ id: 500 + W.entries.length, docket_key: params[0], file_id: null });
        return [{}];
      }
      if (sql === SQL.upsertFile) {
        const [inbox_external_id, content_hash, , , from_path, status, reason, detail, docket_key, case_id, , , , to_path, last_seen_at] = params;
        W.log.push(['db', 'upsertFile', status]);
        const vals = { content_hash, from_path, status, reason, detail, docket_key, case_id, to_path, last_seen_at };
        const f = W.files.find((x) => x.inbox_external_id === inbox_external_id);
        if (!f) W.files.push({ id: nextFile++, inbox_external_id, attempts: 1, ...vals });
        else Object.assign(f, vals, { attempts: f.attempts + 1 });
        return [{}];
      }
      if (sql === SQL.setEntryFile) {
        W.log.push(['db', 'setEntryFile', ...params]);
        const e = W.entries.find((x) => x.docket_key === params[1]);
        if (e && e.file_id == null) e.file_id = params[0];
        return [{}];
      }
      if (sql === SQL.markFiled) {
        W.log.push(['db', 'markFiled', ...params]);
        const f = W.files.find((x) => x.id === params[2] && x.status === 'moving');
        if (f) Object.assign(f, { status: 'filed', reason: null, to_path: params[0] });
        return [{}];
      }
      if (sql === SQL.markReview) {
        W.log.push(['db', 'markReview', ...params]);
        const f = W.files.find((x) => x.id === params[3] && x.status === 'moving');
        if (f) Object.assign(f, { status: 'review', reason: params[0], detail: params[1] });
        return [{}];
      }
      throw new Error(`fake db: unexpected statement ${sql}`);
    },
  };

  // the registry, as documentService answers
  const documents = {
    async listFolder(_db, source, path, opts) {
      W.log.push(['listFolder', source, path, opts]);
      if (o.listFolderThrows === path) throw new Error('registry unreachable');
      const low = path.toLowerCase();
      const files = liveRows().filter((r) => parent(r.path).toLowerCase() === low).map(fileOf);
      const dirs = [...new Set(liveRows().filter((r) => parent(r.path).toLowerCase().startsWith(`${low}/`)).map((r) => r.path.slice(0, r.path.indexOf('/', path.length + 1))))];
      return { entries: [...dirs.map((p) => ({ '.tag': 'folder', name: p.slice(p.lastIndexOf('/') + 1), path_display: p, path_lower: p.toLowerCase() })), ...files], truncated: !!W.truncated };
    },
    async freeLogicalPath(_db, source, path, name, opts) {
      W.log.push(['freeLogicalPath', source, path, name, opts]);
      if (o.freeThrows) throw new Error('registry unreachable');
      const held = (p) => W.rows.some((r) => r.status !== 'deleted' && r.key !== opts.exceptExternalId && r.path.toLowerCase() === p.toLowerCase());
      if (!held(path)) return { path, name };
      const dot = name.lastIndexOf('.');
      const next = `${name.slice(0, dot)} (1)${name.slice(dot)}`;
      return { path: `${parent(path)}/${next}`, name: next };
    },
    async getByExternal(_db, source, key) {
      W.log.push(['getByExternal', source, key]);
      if (o.rowThrows) throw new Error('registry unreachable');
      const r = W.rows.find((x) => x.key === key);
      return r ? { id: 1, source, external_id: key, name: r.path.slice(r.path.lastIndexOf('/') + 1), path: r.path, path_lower: r.noLower ? null : r.path.toLowerCase(), status: r.status } : null;
    },
  };
  const deps = {
    parsePdf: async (buffer) => ({ text: buffer.toString(), totalPages: 1 }),
    resolveCase: async () => ({ found: true, case_id: 'C1' }),
    caseFolder: async () => ({ path: CASE_DIR }),
    settings: { getSetting: async (_db, k) => ({ court_docs_inbox_path: o.inbox || INBOX, court_docs_filing_enabled: '1' }[k] ?? null) },
    register: async (_db, opts) => {
      W.log.push(['register', opts]);
      const how = o.register || 'ok';                    // ok | refused | lost (committed, the answer lost) | gone
      if (how === 'refused') return { ok: false, error: 'deadlock' };
      const r = W.rows.find((x) => x.key === opts.entry.id);
      if (how === 'gone') { r.status = 'deleted'; return { ok: false, error: 'deadlock' }; }
      r.path = opts.entry.path_display;
      return how === 'lost' ? { ok: false, error: 'socket hang up' } : { ok: true, document: { id: 1 } };
    },
    documents,
    templateFolders: o.templateFolders || (async () => ['Docket - Roe - 99-40786/Orders', 'Drafts']),
  };
  return { db, deps };
}

const ops = (kind) => W.log.filter((c) => c[0] === kind);
const kinds = () => W.log.map((c) => (c[0] === 'db' ? `db:${c[1]}` : c[0]));
const WRITES = ['db:upsertEntry', 'db:upsertFile', 'db:setEntryFile', 'db:markFiled', 'db:markReview', 'register', 'move', 'ensureFolder'];
const live = (w, o = {}, over = {}) => svc.sweep(w.db, { dryRun: false, now: NOW, ...o }, { ...w.deps, ...over });

afterEach(() => { sources._setConfigured('dropbox'); });

describe('which storage: the configured provider decides, asked as the mail-attachment filer asks', () => {
  test('storage that hands out keys: every folder is the registry\'s, the provider lists and stats nothing', async () => {
    expect(sources._setConfigured(KEYED)).toBe(true);
    const w = makeWorld();
    const out = await live(w);
    expect(out.results).toEqual([expect.objectContaining({ action: 'file', toPath: TO, applied: true })]);
    expect(ops('listFolder')).toEqual([
      ['listFolder', KEYED, INBOX, { recursive: false, limit: 2000 }],
      ['listFolder', KEYED, CASE_DIR, { recursive: false, limit: 2000 }],
    ]);
    expect(ops('list')).toEqual([]);
    expect(ops('stat')).toEqual([]);
  });

  test('storage that lists: the provider is asked exactly as before, and the registry is never read', async () => {
    expect(sources._setConfigured(LISTING)).toBe(true);
    const w = makeWorld();
    const out = await live(w);
    expect(out.results).toEqual([expect.objectContaining({ action: 'file', toPath: TO })]);
    expect(ops('list')).toEqual([
      ['list', { path: INBOX }, { recursive: false, max: 2000 }],
      ['list', { path: CASE_DIR }, { recursive: false, max: 2000 }],
      ['list', { path: DOCKET_DIR }, { recursive: false, max: 2000 }],
    ]);
    expect(kinds().filter((k) => ['listFolder', 'freeLogicalPath', 'getByExternal'].includes(k))).toEqual([]);
    // the writes in the order they always had, and a registration that is not asked to be one transaction
    expect(kinds().filter((k) => WRITES.includes(k))).toEqual(['db:upsertEntry', 'db:upsertFile', 'move', 'db:markFiled', 'db:setEntryFile', 'register']);
    expect(ops('move')).toEqual([['move', KEY, TO, { autorename: false }]]);
    expect(ops('register')[0][1]).toEqual({ entry: expect.objectContaining({ id: KEY, path_display: TO }), links: [{ type: 'case', id: 'C1' }], createdBy: null, eventSource: 'court_doc_filing' });
    expect(W.files[0].content_hash).toBe('h'.repeat(64));
  });

  test('an injected storage is storage that lists unless the test says keyed', async () => {
    sources._setConfigured(KEYED);
    const w = makeWorld();
    await live(w, {}, { storage: sources.get(LISTING) });
    expect(ops('list')).toHaveLength(3);
    expect(ops('listFolder')).toEqual([]);

    const w2 = makeWorld();
    sources._setConfigured(LISTING);
    await live(w2, {}, { storage: sources.get(KEYED), keyed: true, source: 'named' });
    expect(ops('list')).toEqual([]);
    expect(ops('listFolder').map((c) => c[1])).toEqual(['named', 'named']);
  });

  test('the folder path is read in the provider\'s spelling: a setting with no leading slash still finds its rows', async () => {
    sources._setConfigured(KEYED);
    const w = makeWorld({ inbox: 'Law// To Sort/' });
    const out = await live(w);
    expect(ops('listFolder')[0]).toEqual(['listFolder', KEYED, INBOX, { recursive: false, limit: 2000 }]);
    expect(out.counts.file).toBe(1);
  });
});

describe('a file is filed on storage that hands out keys', () => {
  beforeEach(() => { sources._setConfigured(KEYED); });

  test('the order of the writes: the moving row, the name asked again, the move, the registration in one transaction, the claim, then filed', async () => {
    const w = makeWorld();
    await live(w);
    expect(kinds().filter((k) => WRITES.includes(k))).toEqual(['db:upsertEntry', 'db:upsertFile', 'move', 'register', 'db:setEntryFile', 'db:markFiled']);
    expect(ops('freeLogicalPath')).toEqual([
      ['freeLogicalPath', KEYED, TO, NAME, { exceptExternalId: KEY }],     // the plan
      ['freeLogicalPath', KEYED, TO, NAME, { exceptExternalId: KEY }],     // the move
    ]);
    expect(ops('move')).toEqual([['move', KEY, TO, { autorename: false }]]);
    expect(ops('register')).toEqual([['register', {
      entry: expect.objectContaining({ id: KEY, name: NAME, path_display: TO }),
      links: [{ type: 'case', id: 'C1' }], createdBy: null, eventSource: 'court_doc_filing', atomic: true,
    }]]);
    expect(W.log.find((c) => c[1] === 'setEntryFile')).toEqual(['db', 'setEntryFile', 100, '99-40786#54']);
    expect(W.log.find((c) => c[1] === 'markFiled')).toEqual(['db', 'markFiled', TO, '2026-12-24 12:00:00', 100]);
    expect(W.files[0]).toMatchObject({ status: 'filed', to_path: TO, from_path: `${INBOX}/show_temp.pdf`, content_hash: 'md5:0001' });
    expect(W.entries[0].file_id).toBe(100);
  });

  test('the Docket folder: the first level of the template is offered; with none and no row a new one is named for the case and nothing lists it', async () => {
    const w = makeWorld();
    expect((await live(w)).results[0].toPath).toBe(TO);   // 'Docket - Roe - 99-40786/Orders' → its first level
    expect(ops('ensureFolder')).toEqual([]);

    for (const templateFolders of [async () => [], async () => null, async () => { throw new Error('no template'); }]) {
      const w2 = makeWorld({ templateFolders });
      const out = await live(w2);
      expect(out.results[0].toPath).toBe(`${CASE_DIR}/Docket - 99-40786/${NAME}`);
      expect(ops('ensureFolder')).toEqual([['ensureFolder', `${CASE_DIR}/Docket - 99-40786`]]);
      expect(ops('freeLogicalPath')).toHaveLength(2);     // a folder no row is in yet is asked about too
    }
  });

  test('the registry\'s folder is the one filed into when the template names it in another letter case', async () => {
    const w = makeWorld({ rows: [{ key: KEY, path: `${INBOX}/show_temp.pdf`, status: 'active' }, { key: 'doc/old', path: `${CASE_DIR}/DOCKET - ROE - 99-40786/old.pdf`, status: 'active' }] });
    expect((await live(w)).results[0].toPath).toBe(`${CASE_DIR}/DOCKET - ROE - 99-40786/${NAME}`);
  });

  test('a listing entry that carries its own content hash keeps it', async () => {
    const w = makeWorld();
    const listFolder = w.deps.documents.listFolder;
    w.deps.documents.listFolder = async (...a) => { const got = await listFolder(...a); for (const e of got.entries) if (e['.tag'] === 'file') e.content_hash = 'own'; return got; };
    await live(w);
    expect(W.files[0].content_hash).toBe('own');
  });

  test('the registry cannot be read: the case folder → storage_error; the name → storage_error; neither moves anything', async () => {
    const w = makeWorld({ listFolderThrows: CASE_DIR });
    expect((await live(w)).results[0]).toMatchObject({ action: 'review', reason: 'storage_error', detail: 'registry unreachable', docketKey: '99-40786#54' });
    expect(ops('move')).toEqual([]);

    const w2 = makeWorld({ freeThrows: true });
    expect((await live(w2)).results[0]).toMatchObject({ action: 'review', reason: 'storage_error', detail: 'registry unreachable' });
    expect(ops('move')).toEqual([]);
    expect(W.files[0]).toMatchObject({ status: 'review', reason: 'storage_error' });
  });

  test('a cut listing says truncated AND more, with nothing to look at too; storage that lists says truncated alone', async () => {
    const w = makeWorld({ truncated: true });
    const out = await live(w);
    expect(out).toMatchObject({ truncated: true, more: true, considered: 1 });
    const empty = makeWorld({ truncated: true, rows: [] });
    expect(await live(empty)).toMatchObject({ truncated: true, more: true, considered: 0, results: [] });
    const whole = makeWorld();
    const all = await live(whole);
    expect(all.more).toBeUndefined();
    expect(all.truncated).toBeUndefined();

    sources._setConfigured(LISTING);
    const dbx = await live(makeWorld({ truncated: true }));
    expect(dbx.truncated).toBe(true);
    expect(dbx.more).toBeUndefined();
  });
});

describe('every way the move can end — where the ROW is decides', () => {
  beforeEach(() => { sources._setConfigured(KEYED); });

  test('the registration is refused and the row is where it was: storage_error, back to review, no claim', async () => {
    const w = makeWorld({ register: 'refused' });
    const out = await live(w);
    expect(out.results[0]).toMatchObject({ action: 'review', reason: 'storage_error', detail: 'its document record could not be moved: deadlock' });
    expect(W.log.find((c) => c[1] === 'markReview')).toEqual(['db', 'markReview', 'storage_error', 'its document record could not be moved: deadlock', '2026-12-24 12:00:00', 100]);
    expect(kinds()).not.toContain('db:setEntryFile');
    expect(kinds()).not.toContain('db:markFiled');
    expect(ops('getByExternal')).toEqual([['getByExternal', KEYED, KEY]]);
    expect(ops('stat')).toEqual([]);
  });

  test('the registration\'s answer was lost and the row is at the new path: filed, with the claim', async () => {
    const w = makeWorld({ register: 'lost' });
    const out = await live(w);
    expect(out.results[0]).toMatchObject({ action: 'file', toPath: TO });
    expect(kinds().filter((k) => WRITES.includes(k)).slice(-2)).toEqual(['db:setEntryFile', 'db:markFiled']);
    expect(ops('register')).toHaveLength(1);                // the row there is the registration: it is not run again
    expect(W.files[0]).toMatchObject({ status: 'filed', to_path: TO });
  });

  test('the row is at neither place, is not a live document, has no row, or cannot be read: move_unconfirmed and the row stays moving', async () => {
    for (const o of [{ register: 'gone' }, { register: 'refused', rowThrows: true }]) {
      const w = makeWorld(o);
      const out = await live(w);
      expect(out.results[0]).toMatchObject({ action: 'review', reason: 'move_unconfirmed' });
      expect(kinds()).not.toContain('db:markReview');
      expect(kinds()).not.toContain('db:markFiled');
      expect(W.files[0].status).toBe('moving');
    }
    const w = makeWorld({ moveThrows: 'timeout' });
    w.deps.documents.getByExternal = async () => null;
    expect((await live(w)).results[0]).toMatchObject({ action: 'review', reason: 'move_unconfirmed', detail: 'timeout' });
    const w2 = makeWorld({ moveThrows: 'timeout' });
    w2.deps.documents.getByExternal = async () => ({ status: 'active', path: '/Elsewhere/x.pdf', path_lower: '/elsewhere/x.pdf' });
    expect((await live(w2)).results[0]).toMatchObject({ action: 'review', reason: 'move_unconfirmed' });
  });

  test('the provider throws, or answers no entry: nothing is registered and the file is where it was', async () => {
    for (const o of [{ moveThrows: 'No such object' }, { moveAnswers: null }, { moveAnswers: { metadata: { id: KEY, name: NAME } } }, { moveAnswers: { metadata: { id: KEY, path_display: TO } } }]) {
      const w = makeWorld(o);
      const out = await live(w);
      expect(out.results[0]).toMatchObject({ action: 'review', reason: 'storage_error' });
      expect(out.results[0].detail).toBe(o.moveThrows || 'the storage did not answer where the file is now');
      expect(ops('register')).toEqual([]);
      expect(W.files[0]).toMatchObject({ status: 'review', reason: 'storage_error' });
    }
  });

  test('a row with no lower-case path is compared by its path', async () => {
    const w = makeWorld({ register: 'refused', rows: [{ key: KEY, path: `${INBOX}/show_temp.pdf`, status: 'active', noLower: true }] });
    expect((await live(w)).results[0]).toMatchObject({ reason: 'storage_error' });
  });

  test('rows an earlier run left moving are settled from the row: at to_path → the claim then filed; at from_path → review; else left', async () => {
    const w = makeWorld({ rows: [
      { key: 'doc/a', path: '/Dest/a.pdf', status: 'active' },
      { key: 'doc/b', path: `${INBOX}/b.pdf`, status: 'active', mod: '2026-12-24T11:59:30.000Z' },   // too new to be looked at
      { key: 'doc/c', path: '/Elsewhere/c.pdf', status: 'active' },
      { key: 'doc/d', path: '/Dest/d.pdf', status: 'missing' },
      { key: 'doc/e', path: '/DEST/E.pdf', status: 'active' },
    ] });
    const moving = (id, key, to, docket_key) => ({ id, inbox_external_id: key, status: 'moving', from_path: `${INBOX}/${key.slice(4)}.pdf`, to_path: to, docket_key, case_id: 'C1', attempts: 1 });
    W.files.push(moving(1, 'doc/a', '/Dest/a.pdf', 'K#1'), moving(2, 'doc/b', '/Dest/b.pdf', 'K#2'), moving(3, 'doc/c', '/Dest/c.pdf', 'K#3'),
      moving(4, 'doc/d', '/Dest/d.pdf', 'K#4'), moving(5, 'doc/e', '/Dest/e.pdf', null), moving(6, 'doc/none', '/Dest/n.pdf', 'K#6'));
    const out = await live(w);
    expect(out.reconciled).toEqual({ filed: 2, review: 1, left: 3 });
    expect(W.log.filter((c) => c[0] === 'db')).toEqual([
      ['db', 'setEntryFile', 1, 'K#1'],
      ['db', 'markFiled', '/Dest/a.pdf', '2026-12-24 12:00:00', 1],
      ['db', 'markReview', 'move_unconfirmed', null, '2026-12-24 12:00:00', 2],
      ['db', 'markFiled', '/Dest/e.pdf', '2026-12-24 12:00:00', 5],          // no docket key: no claim to write
    ]);
    expect(ops('register')).toEqual([]);
    expect(ops('stat')).toEqual([]);
    expect(ops('getByExternal')).toHaveLength(6);
  });

  test('a registry that cannot be read leaves a moving row as it is', async () => {
    const w = makeWorld({ rowThrows: true, rows: [] });
    W.files.push({ id: 1, inbox_external_id: 'doc/a', status: 'moving', from_path: '/x', to_path: '/y', docket_key: 'K', attempts: 1 });
    expect((await live(w)).reconciled).toEqual({ filed: 0, review: 0, left: 1 });
  });
});

describe('a second copy on storage that hands out keys', () => {
  beforeEach(() => { sources._setConfigured(KEYED); });
  const SECOND = 'doc/00000000-0000-4000-8000-100000000001';   // its last four characters are the first file's: the stand-in's hash
  const world = (o = {}) => {
    const w = makeWorld({ ...o, rows: [{ key: SECOND, path: `${INBOX}/two.pdf`, status: 'active' }, ...(o.more || [])], texts: { [SECOND]: stamp(54) } });
    W.files.push({ id: 1, inbox_external_id: KEY, status: 'filed', content_hash: 'md5:0001', attempts: 1 });
    W.entries.push({ id: 500, docket_key: '99-40786#54', file_id: 1 });
    return w;
  };

  test('the hash of the download makes it a duplicate: moved to Already filed by its row, no case link', async () => {
    const out = await live(world());
    const to = `${INBOX}/Already filed/two.pdf`;
    expect(out.results[0]).toMatchObject({ action: 'duplicate', reason: 'already_filed', toPath: to });
    expect(ops('freeLogicalPath')).toEqual([['freeLogicalPath', KEYED, to, 'two.pdf', { exceptExternalId: SECOND }]]);
    expect(ops('move')).toEqual([['move', SECOND, to, { autorename: true }]]);
    expect(ops('register')[0][1]).toMatchObject({ links: [], atomic: true, createdBy: null, eventSource: 'court_doc_filing' });
    expect(W.files[1]).toMatchObject({ status: 'duplicate', to_path: to });
  });

  test('a name held there gets the registry\'s next one', async () => {
    const out = await live(world({ more: [{ key: 'doc/x', path: `${INBOX}/Already filed/TWO.pdf`, status: 'active' }] }));
    expect(out.results[0]).toMatchObject({ action: 'duplicate', toPath: `${INBOX}/Already filed/two (1).pdf` });
    expect(ops('move')[0][2]).toBe(`${INBOX}/Already filed/two (1).pdf`);
  });
});

describe('report mode on storage that hands out keys', () => {
  test('no write reaches the database, the registry or the provider — only reads and the download', async () => {
    sources._setConfigured(KEYED);
    const w = makeWorld();
    const out = await svc.sweep(w.db, { dryRun: true, now: NOW }, w.deps);
    expect(out).toMatchObject({ dryRun: true, counts: { file: 1, duplicate: 0, review: 0 } });
    expect(out.results[0]).toMatchObject({ action: 'file', toPath: TO, applied: false });
    expect(out.reconciled).toBeUndefined();
    expect(kinds()).toEqual(['listFolder', 'download', 'listFolder', 'freeLogicalPath']);
    expect(kinds().filter((k) => WRITES.includes(k))).toEqual([]);
    expect(W.files).toEqual([]);
    expect(W.entries).toEqual([]);
    expect(W.rows).toEqual([{ key: KEY, path: `${INBOX}/show_temp.pdf`, status: 'active' }]);
  });
});
