// tests/courtDocFilingService.test.js
//
// services/courtDocFilingService — the sweep that names and files court PDFs.
//
// NO database and NO storage provider is reached: `db` is an in-memory object
// that answers exactly the statements the service issues (matched on the
// service's own SQL constants — an unknown statement throws), and storage,
// the PDF reader, the case resolver, the folder binding and the documents
// registry are injected fakes that record their calls. One shared `events`
// list holds row writes and storage calls in the order they happened.
//
// Every name, case number and path here is made up.
//
//   npx jest tests/courtDocFilingService.test.js

'use strict';

const svc = require('../services/courtDocFilingService');
const dbLock = require('../lib/dbLock');

const { SQL } = svc;
const NOW = new Date('2026-12-24T12:00:00Z');
const NOW_SQL = '2026-12-24 12:00:00';
const INBOX = '/Law/ To Sort';
const CASE_DIR = '/Law/Cases/Roe - 99-40786';
const DOCKET_DIR = `${CASE_DIR}/Docket - Roe - 99-40786`;
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

const stamp = (cn, doc, page = 1, pages = 1, filed = '12/21/26') =>
  `${cn}    Doc ${doc}    Filed ${filed}    Entered ${filed} 11:26:57    Page ${page} of ${pages}`;

const nef = (cn, doc, docketText) => [
  'Notice of Electronic Filing',
  'The following transaction was received from Roe, Pat entered on 12/21/2026 at 11:26 AM EST and filed on 12/21/2026',
  'Case Name: Sam Example',
  `Case Number: ${cn}`,
  `Document Number: ${doc}`,
  '',
  'Docket Text:',
  docketText,
  '',
  'The following document(s) are associated with this transaction:',
].join('\n');

const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600 * 1000);
const fileEntry = (id, name, o = {}) => ({
  '.tag': 'file', id, name,
  path_display: `${o.dir || INBOX}/${name}`, path_lower: `${o.dir || INBOX}/${name}`.toLowerCase(),
  size: 1000, server_modified: '2026-12-24T10:00:00Z', content_hash: HASH_A, ...o.over,
});
const folderEntry = (dir, name) => ({ '.tag': 'folder', id: `id:dir-${name}`, name, path_display: `${dir}/${name}`, path_lower: `${dir}/${name}`.toLowerCase() });

/** MySQL's LIKE with the default backslash escape, for the fake email_log. */
function likeMatches(pattern, value) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\' && i + 1 < pattern.length) { re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue; }
    if (c === '%') re += '[\\s\\S]*';
    else if (c === '_') re += '[\\s\\S]';
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i').test(String(value));
}

function makeWorld(o = {}) {
  const events = [];
  const state = {
    files: (o.fileRows || []).map((r) => ({ ...r })),       // court_doc_files
    entries: (o.entryRows || []).map((r) => ({ ...r })),    // court_docket_entries
    emails: o.emails || [],
    nextFileId: 100,
    nextEntryId: 500,
    noticeParams: [],
    lockAnswer: o.lockAnswer === undefined ? 1 : o.lockAnswer,
    lockHeld: false,
  };

  const conn = {
    queries: [],
    released: 0,
    destroyed: 0,
    async query(sql, params) {
      conn.queries.push({ sql, params });
      if (sql === dbLock.getLockSql('got')) {
        if (Number(state.lockAnswer) === 1) state.lockHeld = true;
        return [[{ got: state.lockAnswer }]];
      }
      if (sql === dbLock.RELEASE_SQL) {
        const was = state.lockHeld;
        state.lockHeld = false;
        return [[{ r: was ? 1 : null }]];
      }
      throw new Error(`fake lock connection: unexpected statement ${sql}`);
    },
    release() { conn.released++; },
    destroy() { conn.destroyed++; },
  };

  const db = {
    async getConnection() { return conn; },
    async query(sql, params = []) {
      if (sql === SQL.existing) {
        const ids = params[0];
        return [state.files.filter((f) => ids.includes(f.inbox_external_id)).map((f) => ({ ...f }))];
      }
      if (sql === SQL.entryByKey) {
        const e = state.entries.find((x) => x.docket_key === params[0]);
        if (!e) return [[]];
        const f = state.files.find((x) => x.id === e.file_id);
        return [[{ id: e.id, file_id: e.file_id == null ? null : e.file_id, file_status: f ? f.status : null, file_hash: f ? f.content_hash : null }]];
      }
      if (sql === SQL.notices) {
        state.noticeParams.push(params);
        return [state.emails.filter((m) => likeMatches(params[0], m.subject)).map((m) => ({ ...m }))];
      }
      if (sql === SQL.upsertEntry) {
        const [docket_key, case_number, doc_no, att_no, case_id, notice_email_log_id, docket_text, filed_date] = params;
        events.push({ t: 'db', op: 'upsertEntry', params });
        const e = state.entries.find((x) => x.docket_key === docket_key);
        if (!e) {
          state.entries.push({ id: state.nextEntryId++, docket_key, case_number, doc_no, att_no, case_id, notice_email_log_id, docket_text, filed_date, file_id: null });
        } else {
          for (const [k, v] of [['case_id', case_id], ['notice_email_log_id', notice_email_log_id], ['docket_text', docket_text], ['filed_date', filed_date]]) {
            if (e[k] == null) e[k] = v;
          }
        }
        return [{ affectedRows: 1 }];
      }
      if (sql === SQL.setEntryFile) {
        events.push({ t: 'db', op: 'setEntryFile', params });
        const e = state.entries.find((x) => x.docket_key === params[1]);
        if (e && e.file_id == null) e.file_id = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql === SQL.upsertFile) {
        const [inbox_external_id, content_hash, size_bytes, original_name, from_path, status, reason, detail,
          docket_key, case_id, title, title_source, filed_name, to_path, last_seen_at] = params;
        events.push({ t: 'db', op: 'upsertFile', status, params });
        const vals = { content_hash, size_bytes, original_name, from_path, status, reason, detail, docket_key, case_id, title, title_source, filed_name, to_path, last_seen_at };
        const f = state.files.find((x) => x.inbox_external_id === inbox_external_id);
        if (!f) state.files.push({ id: state.nextFileId++, inbox_external_id, source: 'folder', attempts: 1, filed_at: null, ...vals });
        else Object.assign(f, vals, { attempts: f.attempts + 1 });
        return [{ affectedRows: 1 }];
      }
      if (sql === SQL.fileId) {
        const f = state.files.find((x) => x.inbox_external_id === params[0]);
        return [f ? [{ id: f.id }] : []];
      }
      if (sql === SQL.markFiled) {
        events.push({ t: 'db', op: 'markFiled', params });
        const f = state.files.find((x) => x.id === params[2] && x.status === 'moving');
        if (f) Object.assign(f, { status: 'filed', reason: null, to_path: params[0], filed_at: params[1] });
        return [{ affectedRows: f ? 1 : 0 }];
      }
      if (sql === SQL.markReview) {
        events.push({ t: 'db', op: 'markReview', params });
        const f = state.files.find((x) => x.id === params[3] && x.status === 'moving');
        if (f) Object.assign(f, { status: 'review', reason: params[0], detail: params[1], last_seen_at: params[2] });
        return [{ affectedRows: f ? 1 : 0 }];
      }
      if (sql === SQL.moving) {
        return [state.files.filter((f) => f.status === 'moving').map((f) => ({ ...f }))];
      }
      throw new Error(`fake db: unexpected statement ${sql}`);
    },
  };

  // storage: folders → entries; texts by file id
  const tree = {
    [INBOX]: [fileEntry('id:F1', 'show_temp.pdf')],
    [CASE_DIR]: [folderEntry(CASE_DIR, 'Docket - Roe - 99-40786'), folderEntry(CASE_DIR, 'Drafts - Roe')],
    [DOCKET_DIR]: [fileEntry('id:old1', '99-40786 - 001 - Petition.pdf', { dir: DOCKET_DIR })],
    ...(o.tree || {}),
  };
  const texts = { 'id:F1': stamp('99-40786-abc', 54), ...(o.texts || {}) };
  const storage = {
    joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs].join('/'),
    async list(_db, dest, opts) {
      events.push({ t: 'storage', op: 'list', path: dest.path, opts });
      if (o.listThrows && o.listThrows === dest.path) throw new Error('path/not_found/..');
      if (!tree[dest.path]) throw new Error(`path/not_found ${dest.path}`);
      return { entries: tree[dest.path], count: tree[dest.path].length, truncated: false };
    },
    async download(_db, from) {
      events.push({ t: 'storage', op: 'download', from });
      if (o.downloadThrows) throw new Error('download exploded');
      if (o.bigBuffer) return { buffer: { length: svc.MAX_BYTES + 1 }, metadata: null };
      return { buffer: Buffer.from(texts[from] == null ? '' : texts[from]), metadata: null };
    },
    async move(_db, from, toPath, opts) {
      events.push({ t: 'storage', op: 'move', from, toPath, opts });
      if (o.moveThrows) throw new Error(o.moveThrows);
      const at = o.moveLandsAt || toPath;
      return { metadata: { '.tag': 'file', id: from, name: at.split('/').pop(), path_display: at, path_lower: at.toLowerCase() } };
    },
    async ensureFolder(_db, dest) {
      events.push({ t: 'storage', op: 'ensureFolder', path: dest.path });
      return { externalId: null, path: dest.path, existed: false, subfolders: [], humanLink: null };
    },
    async stat(_db, id) {
      events.push({ t: 'storage', op: 'stat', id });
      const at = (o.statPaths || {})[id];
      if (!at) throw new Error('path/not_found');
      return { '.tag': 'file', id, name: at.split('/').pop(), path_display: at, path_lower: at.toLowerCase() };
    },
  };

  const cases = { '99-40786-abc': 'C1', ...(o.cases || {}) };
  const folders = { C1: CASE_DIR, ...(o.caseFolders || {}) };
  const settings = { court_docs_inbox_path: INBOX, court_docs_filing_enabled: '1', ...(o.settings || {}) };
  const deps = {
    storage,
    parsePdf: async (buffer) => {
      const text = buffer.toString();
      if (text.startsWith('BROKEN')) throw new Error('bad XRef entry');
      // one stamp per page in these fixtures, so the stamps are the page count
      // (a fixture with two kinds of stamp says its page count itself: "%%PAGES=3")
      const said = /%%PAGES=(\d+)/.exec(text);
      return { text, totalPages: said ? Number(said[1]) : (text.match(/Page \d+ of \d+/g) || []).length || 1 };
    },
    resolveCase: async (_db, docket) => (cases[docket] ? { found: true, case_id: cases[docket] } : { found: false, case_id: null }),
    caseFolder: async (_db, caseId) => ({ path: folders[caseId] || null }),
    ensureCaseFolder: async (_db, caseId) => {
      events.push({ t: 'ensureCaseFolder', caseId });
      if (o.ensureCaseFolderThrows) throw new Error('template names no folder');
      folders[caseId] = o.ensuredPath || null;
      if (o.ensuredPath && !tree[o.ensuredPath]) tree[o.ensuredPath] = [];
      return { existed: false, path: o.ensuredPath || null, shared_link: 'https://storage.example/s/x' };
    },
    register: async (_db, opts) => { events.push({ t: 'register', opts }); return { ok: true }; },
    // the AI read: every call is an event; with no `o.nameDoc` it throws
    nameDoc: async (_db, doc) => {
      events.push({ t: 'ai', id: Object.keys(texts).find((k) => texts[k] === doc.text) || null, doc });
      if (!o.nameDoc) throw new Error('no AI read is expected here');
      return o.nameDoc(doc);
    },
    settings: { getSetting: async (_db, key) => (settings[key] === undefined ? null : settings[key]) },
    ...(o.clock ? { clock: o.clock } : {}),
  };

  const ops = (t) => events.filter((e) => e.t === t).map((e) => e.op);
  const writes = () => events.filter((e) => e.t === 'db');
  const storageWrites = () => events.filter((e) => e.t === 'storage' && ['move', 'ensureFolder'].includes(e.op));
  return { db, conn, deps, state, events, tree, ops, writes, storageWrites };
}

const run = (w, o = {}) => svc.sweep(w.db, { dryRun: false, now: NOW, ...o }, w.deps);
const NOTICE = { id: 900, subject: 'Ch-7 99-40786-abc Sam Example Notice of Hearing', body: nef('99-40786-abc', 54, 'Notice of Hearing Filed by Trustee Pat Roe (RE: related document(s)[50] Motion). Hearing to be held on 1/8/2027.') };
const FILED_NAME = '99-40786 - 054 - Notice of Hearing.pdf';
const FILED_TO = `${DOCKET_DIR}/${FILED_NAME}`;

// ─────────────────────────────────────────────────────────────
describe('the switch, the folder setting and the lock', () => {
  test('filing not enabled: a live call is forced to a dry run — nothing written, nothing moved', async () => {
    for (const off of ['0', null, '', 'true', 1, '1\n']) {
      const w = makeWorld({ settings: { court_docs_filing_enabled: off }, emails: [NOTICE] });
      const out = await run(w, { dryRun: false });
      expect(out).toMatchObject({ ok: true, dryRun: true, forcedDryRun: true, considered: 1, counts: { file: 1, duplicate: 0, review: 0 } });
      expect(out.results[0]).toMatchObject({ action: 'file', applied: false, toPath: FILED_TO });
      expect(w.writes()).toEqual([]);
      expect(w.storageWrites()).toEqual([]);
      expect(w.events.filter((e) => e.t === 'register' || e.t === 'ensureCaseFolder')).toEqual([]);
      expect(w.state.files).toEqual([]);
      expect(w.state.entries).toEqual([]);
    }
  });

  test("enabled is exactly the string '1', and then forcedDryRun is false", async () => {
    const w = makeWorld({ emails: [NOTICE] });
    const out = await run(w);
    expect(out).toMatchObject({ ok: true, dryRun: false, forcedDryRun: false });
    expect(out.results[0].applied).toBe(true);
  });

  test('the caller default is a dry run, switch on or not', async () => {
    const w = makeWorld({ emails: [NOTICE] });
    const out = await svc.sweep(w.db, { now: NOW }, w.deps);
    expect(out).toMatchObject({ dryRun: true, forcedDryRun: false });
    expect(w.writes()).toEqual([]);
    expect(w.storageWrites()).toEqual([]);
  });

  test('only dryRun === false is a live run: null, 0 and the empty string stay dry', async () => {
    for (const given of [null, 0, '', 'false']) {
      const w = makeWorld({ emails: [NOTICE] });
      const out = await svc.sweep(w.db, { dryRun: given, now: NOW }, w.deps);
      expect([given, out.dryRun, out.forcedDryRun]).toEqual([given, true, false]);
      expect(w.writes()).toEqual([]);
      expect(w.storageWrites()).toEqual([]);
    }
  });

  test('a blank folder setting: no_inbox_path, and nothing is touched — not even the lock', async () => {
    for (const blank of [null, '', '   ', '\n']) {
      const w = makeWorld({ settings: { court_docs_inbox_path: blank } });
      expect(await run(w)).toEqual({ ok: false, reason: 'no_inbox_path' });
      expect(w.events).toEqual([]);
      expect(w.conn.queries).toEqual([]);
    }
  });

  test('another sweep holds the lock: skipped busy, nothing read, the connection handed back', async () => {
    for (const answer of [0, null]) {
      const w = makeWorld({ lockAnswer: answer });
      expect(await run(w)).toEqual({ ok: true, skipped: 'busy' });
      expect(w.events).toEqual([]);
      expect(w.conn.released).toBe(1);
      expect(w.conn.queries.map((q) => q.sql)).toEqual([dbLock.getLockSql('got')]);   // a refused lock holds nothing to release
    }
  });

  test("the lock is lib/dbLock's per-database 'court_docs_sweep', wait 0, on ONE pinned connection, released after the work", async () => {
    const w = makeWorld({ emails: [NOTICE] });
    await run(w);
    expect(w.conn.queries).toEqual([
      { sql: dbLock.getLockSql('got'), params: ['court_docs_sweep', 'court_docs_sweep', 'court_docs_sweep', 0] },
      { sql: dbLock.RELEASE_SQL, params: ['court_docs_sweep', 'court_docs_sweep', 'court_docs_sweep'] },
    ]);
    expect(w.state.lockHeld).toBe(false);
    expect(w.conn.released).toBe(1);
    expect(w.conn.destroyed).toBe(0);
  });

  test('the lock is released when the sweep throws', async () => {
    const w = makeWorld({ listThrows: INBOX });
    await expect(run(w)).rejects.toThrow(/not_found/);
    expect(w.state.lockHeld).toBe(false);
    expect(w.conn.queries.map((q) => q.sql)).toEqual([dbLock.getLockSql('got'), dbLock.RELEASE_SQL]);
    expect(w.conn.released).toBe(1);
  });

  test('a db with no getConnection is one connection: it takes and releases the lock itself', async () => {
    const w = makeWorld({ emails: [NOTICE] });
    const seen = [];
    const single = { query: async (sql, params) => {
      if (sql === dbLock.getLockSql('got') || sql === dbLock.RELEASE_SQL) { seen.push(sql); return w.conn.query(sql, params); }
      return w.db.query(sql, params);
    } };
    const out = await svc.sweep(single, { dryRun: true, now: NOW }, w.deps);
    expect(out.ok).toBe(true);
    expect(seen).toEqual([dbLock.getLockSql('got'), dbLock.RELEASE_SQL]);
    expect(w.conn.released).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────
describe('filing a document', () => {
  test('the happy path: entry, the `moving` row, the move, `filed`, the entry claim, the registry — in that order', async () => {
    const w = makeWorld({ emails: [NOTICE] });
    const out = await run(w);

    expect(out).toEqual({
      ok: true, dryRun: false, forcedDryRun: false, inbox: INBOX, seen: 1, considered: 1,
      reconciled: { filed: 0, review: 0, left: 0 },
      results: [{
        name: 'show_temp.pdf', externalId: 'id:F1', action: 'file', docketKey: '99-40786#54', caseId: 'C1',
        title: 'Notice of Hearing', titleSource: 'rule', filedName: FILED_NAME, toPath: FILED_TO, applied: true,
      }],
      counts: { file: 1, duplicate: 0, review: 0 },
    });

    const order = w.events
      .filter((e) => e.t === 'db' || e.t === 'register' || (e.t === 'storage' && e.op === 'move'))
      .map((e) => (e.t === 'db' ? `${e.op}${e.status ? `:${e.status}` : ''}` : e.t === 'register' ? 'register' : 'move'));
    expect(order).toEqual(['upsertEntry', 'upsertFile:moving', 'move', 'markFiled', 'setEntryFile', 'register']);

    // the `moving` row carries the destination BEFORE the move
    const moving = w.events.find((e) => e.op === 'upsertFile');
    expect(moving.params).toEqual([
      'id:F1', HASH_A, 1000, 'show_temp.pdf', `${INBOX}/show_temp.pdf`, 'moving', null, null,
      '99-40786#54', 'C1', 'Notice of Hearing', 'rule', FILED_NAME, FILED_TO, NOW_SQL,
    ]);

    // one move, by the move-stable handle, never autorenamed
    const moves = w.events.filter((e) => e.op === 'move');
    expect(moves).toEqual([{ t: 'storage', op: 'move', from: 'id:F1', toPath: FILED_TO, opts: { autorename: false } }]);
    expect(w.ops('storage')).not.toContain('ensureFolder');   // the Docket folder exists

    expect(w.events.find((e) => e.op === 'upsertEntry').params)
      .toEqual(['99-40786#54', '99-40786', 54, null, 'C1', 900, NOTICE.body.split('Docket Text:\n')[1].split('\n')[0], '2026-12-21']);
    expect(w.events.find((e) => e.op === 'markFiled').params).toEqual([FILED_TO, NOW_SQL, 100]);
    expect(w.events.find((e) => e.op === 'setEntryFile').params).toEqual([100, '99-40786#54']);

    expect(w.state.files).toHaveLength(1);
    expect(w.state.files[0]).toMatchObject({ id: 100, status: 'filed', reason: null, to_path: FILED_TO, filed_at: NOW_SQL, attempts: 1, from_path: `${INBOX}/show_temp.pdf` });
    expect(w.state.entries).toHaveLength(1);
    expect(w.state.entries[0]).toMatchObject({ docket_key: '99-40786#54', file_id: 100, case_id: 'C1', notice_email_log_id: 900 });

    // registered with the case link
    const reg = w.events.filter((e) => e.t === 'register');
    expect(reg).toHaveLength(1);
    expect(reg[0].opts).toEqual({
      entry: { '.tag': 'file', id: 'id:F1', name: FILED_NAME, path_display: FILED_TO, path_lower: FILED_TO.toLowerCase() },
      links: [{ type: 'case', id: 'C1' }],
      createdBy: null,
      eventSource: 'court_doc_filing',
    });
  });

  test('the listings are one level deep', async () => {
    const w = makeWorld({ emails: [NOTICE] });
    await run(w);
    const lists = w.events.filter((e) => e.op === 'list');
    expect(lists.map((l) => l.path)).toEqual([INBOX, CASE_DIR, DOCKET_DIR]);
    for (const l of lists) expect(l.opts.recursive).toBe(false);
  });

  test('a dry run plans the same thing and writes nothing, moves nothing, creates nothing, reconciles nothing', async () => {
    const w = makeWorld({
      emails: [NOTICE],
      fileRows: [{ id: 7, inbox_external_id: 'id:GONE', status: 'moving', from_path: '/a', to_path: '/b', docket_key: '99-11111#1', case_id: 'C9', attempts: 1 }],
      statPaths: { 'id:GONE': '/b' },
    });
    const before = JSON.stringify(w.state.files);
    const out = await run(w, { dryRun: true });
    expect(out).toMatchObject({ ok: true, dryRun: true, forcedDryRun: false, considered: 1, counts: { file: 1, duplicate: 0, review: 0 } });
    expect(out.reconciled).toBeUndefined();
    expect(out.results).toEqual([{
      name: 'show_temp.pdf', externalId: 'id:F1', action: 'file', docketKey: '99-40786#54', caseId: 'C1',
      title: 'Notice of Hearing', titleSource: 'rule', filedName: FILED_NAME, toPath: FILED_TO, applied: false,
    }]);
    expect(w.writes()).toEqual([]);
    expect(w.storageWrites()).toEqual([]);
    expect(w.ops('storage')).not.toContain('stat');
    expect(w.events.filter((e) => e.t === 'register')).toEqual([]);
    expect(JSON.stringify(w.state.files)).toBe(before);
    expect(w.state.entries).toEqual([]);
  });

  test('no notice matched: the file is NOT filed under a made-up title — it waits as no_notice, retried later', async () => {
    const other = { id: 901, subject: 'Ch-7 99-40786-abc Sam Example Order', body: nef('99-40786-abc', 55, 'Order Granting Motion.') };
    const w = makeWorld({ emails: [other] });
    const out = await run(w);
    expect(out.results[0]).toMatchObject({ action: 'review', reason: 'no_notice', detail: 'no notice matched', docketKey: '99-40786#54', applied: true });
    expect(out.results[0].filedName).toBeUndefined();
    expect(w.ops('storage').filter((op) => op === 'move' || op === 'ensureFolder')).toEqual([]);
    expect(w.state.entries).toEqual([]);
    expect(w.state.files[0]).toMatchObject({ status: 'review', reason: 'no_notice' });
    expect(svc.RETRYABLE).toContain('no_notice');
    // a notice that names the entry but gives this attachment no title waits the same way
    const w2 = makeWorld({ emails: [NOTICE], texts: { 'id:F1': '99-40786-abc    Doc 54-7    Filed 12/21/26    Entered 12/21/26 11:26:57    Page 1 of 1' } });
    expect((await run(w2)).results[0]).toMatchObject({ action: 'review', reason: 'no_notice', detail: 'the notice gives no title for this document' });
  });

  test('an entry with two notices: the one with docket text names the file, not the clerk\'s newer textless edit', async () => {
    const edited = nef('99-40786-abc', 54, '').replace(/Docket Text:\n\n/, '');
    const w = makeWorld({ emails: [{ id: 950, subject: '99-40786-abc Docket Entry #54 added', body: edited }, NOTICE] });
    const out = await run(w, { dryRun: true });
    expect(out.results[0]).toMatchObject({ action: 'file', filedName: FILED_NAME });
    const only = makeWorld({ emails: [{ id: 950, subject: '99-40786-abc Docket Entry #54 added', body: edited }] });
    expect((await run(only, { dryRun: true })).results[0]).toMatchObject({ action: 'review', reason: 'no_notice', detail: 'no notice matched' });
  });

  test('one sweep asks email_log once per case and window, however many of its attachments it holds', async () => {
    const body = nef('99-40786-abc', 54, 'Motion to Extend Time Filed by Debtor Sam Example (Attachments: # 1 Brief in Support # 2 Index Of Exhibits) (Roe, Pat)');
    const att = (n) => `99-40786-abc    Doc 54-${n}    Filed 12/21/26    Entered 12/21/26 11:26:57    Page 1 of 1`;
    const w = makeWorld({
      emails: [{ id: 902, subject: '99-40786-abc Motion', body }],
      tree: { [INBOX]: [fileEntry('id:F1', 'a.pdf'), fileEntry('id:F2', 'b.pdf')] },
      texts: { 'id:F1': att(1), 'id:F2': att(2) },
    });
    const out = await run(w, { dryRun: true });
    expect(out.results.map((r) => r.title)).toEqual(['Brief in Support', 'Index Of Exhibits']);
    expect(w.state.noticeParams).toHaveLength(1);
  });

  test('an attachment takes its title from the notice list, and its own docket key', async () => {
    const body = nef('99-40786-abc', 54, 'Motion to Extend Time Filed by Debtor Sam Example (Attachments: # 1 Brief in Support # 2 Index Of Exhibits) (Roe, Pat)');
    const w = makeWorld({
      emails: [{ id: 902, subject: '99-40786-abc Motion', body }],
      texts: { 'id:F1': '99-40786-abc    Doc 54-2    Filed 12/21/26    Entered 12/21/26 11:26:57    Page 1 of 3' },
    });
    const out = await run(w);
    expect(out.results[0]).toMatchObject({
      action: 'file', docketKey: '99-40786#54-2', title: 'Index Of Exhibits',
      filedName: '99-40786 - 054-2 - Index Of Exhibits.pdf',
    });
    expect(w.events.find((e) => e.op === 'upsertEntry').params.slice(0, 4)).toEqual(['99-40786#54-2', '99-40786', 54, 2]);
  });

  test('the notice is looked for by the case number as written, in a window of filed −2 … +20 days', async () => {
    const w = makeWorld({ emails: [NOTICE] });
    await run(w, { dryRun: true });
    expect(w.state.noticeParams).toEqual([['%99-40786%', '2026-12-19 00:00:00', '2027-01-10 23:59:59']]);
    expect(SQL.notices).toMatch(/from_email LIKE '%uscourts\.gov%'/);
    expect(SQL.notices).toMatch(/subject LIKE \?/);
    expect(SQL.notices).toMatch(/processed_at BETWEEN \? AND \?/);
  });

  test('a notice for another case whose subject merely matches is not used', async () => {
    const wrong = { id: 903, subject: 're 99-40786 and others', body: nef('99-40787-abc', 54, 'Wrong Case Paper.') };
    const w = makeWorld({ emails: [wrong, NOTICE] });
    const out = await run(w, { dryRun: true });
    expect(out.results[0].title).toBe('Notice of Hearing');
  });

  test('no Docket folder at all: one is created under the case folder, in a live run only', async () => {
    const tree = { [CASE_DIR]: [folderEntry(CASE_DIR, 'Drafts - Roe'), fileEntry('id:x', 'Docket notes.pdf', { dir: CASE_DIR })] };
    const made = `${CASE_DIR}/Docket - 99-40786`;

    const dry = makeWorld({ emails: [NOTICE], tree });
    const d = await run(dry, { dryRun: true });
    expect(d.results[0]).toMatchObject({ action: 'file', toPath: `${made}/${FILED_NAME}` });
    expect(dry.storageWrites()).toEqual([]);

    const w = makeWorld({ emails: [NOTICE], tree });
    const out = await run(w);
    expect(out.results[0]).toMatchObject({ action: 'file', toPath: `${made}/${FILED_NAME}`, applied: true });
    expect(w.storageWrites().map((e) => [e.op, e.path || e.toPath])).toEqual([['ensureFolder', made], ['move', `${made}/${FILED_NAME}`]]);
    const seq = w.events.filter((e) => e.op === 'upsertFile' || e.op === 'ensureFolder' || e.op === 'move').map((e) => e.op);
    expect(seq).toEqual(['upsertFile', 'ensureFolder', 'move']);
    expect(w.state.files[0].status).toBe('filed');
  });

  test('the provider reports where the file landed, and that is what is recorded', async () => {
    const landed = `${DOCKET_DIR}/${FILED_NAME}`.replace('Docket - Roe', 'DOCKET - Roe');
    const w = makeWorld({ emails: [NOTICE], moveLandsAt: landed });
    const out = await run(w);
    expect(out.results[0].toPath).toBe(landed);
    expect(w.state.files[0].to_path).toBe(landed);
  });
});

// ─────────────────────────────────────────────────────────────
describe('left for a person', () => {
  const reviewOf = async (o, sweepOpts) => {
    const w = makeWorld(o);
    const out = await run(w, sweepOpts);
    return { w, out, r: out.results[0] };
  };
  const nothingMoved = (w) => {
    expect(w.storageWrites()).toEqual([]);
    expect(w.events.filter((e) => e.t === 'register')).toEqual([]);
    expect(w.state.entries).toEqual([]);
  };

  test('no stamp', async () => {
    const { w, out, r } = await reviewOf({ texts: { 'id:F1': 'A letter with no court stamp.' } });
    expect(r).toEqual({ name: 'show_temp.pdf', externalId: 'id:F1', action: 'review', reason: 'no_stamp', applied: true });
    expect(out.counts).toEqual({ file: 0, duplicate: 0, review: 1 });
    nothingMoved(w);
    expect(w.state.files).toHaveLength(1);
    expect(w.state.files[0]).toMatchObject({ status: 'review', reason: 'no_stamp', attempts: 1, last_seen_at: NOW_SQL, original_name: 'show_temp.pdf', to_path: null });
  });

  test('several documents merged into one PDF: mixed', async () => {
    const text = `${stamp('99-40786-abc', 54, 1, 2)}\nbody\n${stamp('99-40786-abc', 54, 2, 2)}\nmore\n${stamp('99-40786-abc', 60, 1, 1)}`;
    const { w, r } = await reviewOf({ texts: { 'id:F1': text }, emails: [NOTICE] });
    expect(r).toMatchObject({ action: 'review', reason: 'mixed', docketKey: '99-40786#54' });
    nothingMoved(w);
    expect(w.state.files[0]).toMatchObject({ status: 'review', reason: 'mixed' });
  });

  test('the case number resolves to no case', async () => {
    const { w, r } = await reviewOf({ texts: { 'id:F1': stamp('99-55555-xyz', 3) } });
    expect(r).toMatchObject({ action: 'review', reason: 'no_case', docketKey: '99-55555#3' });
    nothingMoved(w);
    expect(w.state.files[0]).toMatchObject({ status: 'review', reason: 'no_case', docket_key: '99-55555#3', case_id: null });
  });

  test('a PDF that cannot be read: parse_failed, with the reason', async () => {
    const { w, r } = await reviewOf({ texts: { 'id:F1': 'BROKEN' } });
    expect(r).toMatchObject({ action: 'review', reason: 'parse_failed', detail: 'bad XRef entry' });
    nothingMoved(w);
  });

  test('over 40 MB by its listing: too_large, and it is not downloaded', async () => {
    const tree = { [INBOX]: [fileEntry('id:F1', 'show_temp.pdf', { over: { size: svc.MAX_BYTES + 1 } })] };
    const { w, r } = await reviewOf({ tree });
    expect(r).toMatchObject({ action: 'review', reason: 'too_large' });
    expect(w.ops('storage')).not.toContain('download');
    const ok = await reviewOf({ tree: { [INBOX]: [fileEntry('id:F1', 'show_temp.pdf', { over: { size: svc.MAX_BYTES } })] }, emails: [NOTICE] });
    expect(ok.r.action).toBe('file');
  });

  test('over 40 MB once downloaded (the listing gave no size): too_large', async () => {
    const tree = { [INBOX]: [fileEntry('id:F1', 'show_temp.pdf', { over: { size: undefined } })] };
    const { r } = await reviewOf({ tree, bigBuffer: true });
    expect(r).toMatchObject({ action: 'review', reason: 'too_large' });
  });

  test('a download that fails: storage_error', async () => {
    const { w, r } = await reviewOf({ downloadThrows: true });
    expect(r).toMatchObject({ action: 'review', reason: 'storage_error', detail: 'download exploded' });
    nothingMoved(w);
  });

  test('the same docket key already filed with OTHER bytes: key_taken', async () => {
    const { w, r } = await reviewOf({
      emails: [NOTICE],
      fileRows: [{ id: 40, inbox_external_id: 'id:EARLIER', status: 'filed', content_hash: HASH_B, attempts: 1 }],
      entryRows: [{ id: 9, docket_key: '99-40786#54', file_id: 40 }],
    });
    expect(r).toMatchObject({ action: 'review', reason: 'key_taken', docketKey: '99-40786#54', caseId: 'C1' });
    expect(w.storageWrites()).toEqual([]);
    expect(w.state.entries[0].file_id).toBe(40);
    expect(w.state.files.find((f) => f.inbox_external_id === 'id:F1')).toMatchObject({ status: 'review', reason: 'key_taken' });
  });

  test('a filed copy whose hash is unknown is never called a duplicate: key_taken', async () => {
    const { r } = await reviewOf({
      fileRows: [{ id: 40, inbox_external_id: 'id:EARLIER', status: 'filed', content_hash: null, attempts: 1 }],
      entryRows: [{ id: 9, docket_key: '99-40786#54', file_id: 40 }],
      tree: { [INBOX]: [fileEntry('id:F1', 'show_temp.pdf', { over: { content_hash: undefined } })] },
    });
    expect(r).toMatchObject({ action: 'review', reason: 'key_taken' });
  });

  test('an entry whose file is not filed (only a notice so far) does not block the filing', async () => {
    const { w, r } = await reviewOf({ emails: [NOTICE], entryRows: [{ id: 9, docket_key: '99-40786#54', file_id: null, case_id: 'C1', notice_email_log_id: 77, docket_text: 'kept', filed_date: null }] });
    expect(r.action).toBe('file');
    expect(w.state.entries).toHaveLength(1);
    expect(w.state.entries[0]).toMatchObject({ id: 9, file_id: 100, notice_email_log_id: 77, docket_text: 'kept', filed_date: '2026-12-21' });
  });

  test('the destination already holds that name (any letter case): name_taken', async () => {
    const tree = { [DOCKET_DIR]: [fileEntry('id:old2', FILED_NAME.toUpperCase().replace('.PDF', '.pdf'), { dir: DOCKET_DIR })] };
    const { w, r } = await reviewOf({ emails: [NOTICE], tree });
    expect(r).toMatchObject({ action: 'review', reason: 'name_taken', filedName: FILED_NAME, title: 'Notice of Hearing', caseId: 'C1' });
    nothingMoved(w);
    expect(w.state.files[0]).toMatchObject({ status: 'review', reason: 'name_taken', filed_name: FILED_NAME });
  });

  test('two Docket folders and none names the case alone: docket_folder_ambiguous, nothing created', async () => {
    const tree = { [CASE_DIR]: [folderEntry(CASE_DIR, 'Docket - Roe - 99-40786'), folderEntry(CASE_DIR, 'Docket 99-40786 (old)')] };
    const { w, r } = await reviewOf({ emails: [NOTICE], tree });
    expect(r).toMatchObject({ action: 'review', reason: 'docket_folder_ambiguous', caseId: 'C1' });
    nothingMoved(w);
    const other = await reviewOf({ emails: [NOTICE], tree: { [CASE_DIR]: [folderEntry(CASE_DIR, 'Docket - Adversary 99-04092')] } });
    expect(other.r).toMatchObject({ action: 'review', reason: 'docket_folder_ambiguous' });
    nothingMoved(other.w);
  });

  test('a case with no folder on record: no_case_folder, dry or live — the sweep never makes a case folder', async () => {
    const dry = await reviewOf({ emails: [NOTICE], caseFolders: { C1: null } }, { dryRun: true });
    expect(dry.r).toMatchObject({ action: 'review', reason: 'no_case_folder', caseId: 'C1' });
    nothingMoved(dry.w);

    const live = await reviewOf({ emails: [NOTICE], caseFolders: { C1: null } });
    expect(live.r).toMatchObject({ action: 'review', reason: 'no_case_folder', caseId: 'C1', applied: true });
    expect(live.r.detail).toBeUndefined();
    // linked today, location not read yet: the same wait, said as what it is
    const w3 = makeWorld({ emails: [NOTICE] });
    w3.deps.caseFolder = async () => ({ path: null, linked: true });
    const out3 = await run(w3, { dryRun: true });
    expect(out3.results[0]).toMatchObject({ reason: 'no_case_folder', detail: 'the case is linked to a folder whose location has not been read yet' });
    nothingMoved(live.w);
    expect(live.w.events.filter((e) => e.t === 'ensureCaseFolder' || e.t === 'ensureFolder')).toEqual([]);
    // the real module is never reached for one either
    expect(require('fs').readFileSync(require.resolve('../services/courtDocFilingService'), 'utf8')).not.toMatch(/ensureCaseDropboxFolder\(/);
  });

  test('an attachment made of older entries is identified by the page count parsePdf reports, not flagged mixed', async () => {
    const text = `${stamp('99-40786-abc', '128-2', 1, 3, '12/03/26')}\nold\n${stamp('99-40786-abc', 8, 1, 2, '03/02/26')}\nold\n${stamp('99-40786-abc', 8, 2, 2, '03/02/26')}`;
    const { r } = await reviewOf({ texts: { 'id:F1': text } }, { dryRun: true });
    expect(r).toMatchObject({ action: 'review', reason: 'no_notice', docketKey: '99-40786#128-2' });   // identified; only its notice is missing
  });

  test('a file with no bytes: empty_file, and it is not retried', async () => {
    const { w, r } = await reviewOf({ texts: { 'id:F1': '' } });
    expect(r).toMatchObject({ action: 'review', reason: 'empty_file' });
    nothingMoved(w);
    expect(svc.RETRYABLE).not.toContain('empty_file');
  });

  test('a case folder that cannot be listed: storage_error', async () => {
    const { r } = await reviewOf({ emails: [NOTICE], listThrows: CASE_DIR });
    expect(r).toMatchObject({ action: 'review', reason: 'storage_error', caseId: 'C1' });
  });

  test('the move throws but the file HAS moved (the answer was lost): it ends filed, claimed and registered', async () => {
    const dest = `${DOCKET_DIR}/${FILED_NAME}`;
    const { w, r } = await reviewOf({ emails: [NOTICE], moveThrows: 'socket hang up', statPaths: { 'id:F1': dest } });
    expect(r).toMatchObject({ action: 'file', toPath: dest, applied: true });
    expect(w.state.files[0]).toMatchObject({ status: 'filed', to_path: dest });
    expect(w.state.entries[0].file_id).toBe(w.state.files[0].id);
    expect(w.events.filter((e) => e.t === 'register')).toHaveLength(1);
  });

  test('the move throws and storage cannot say where the file is: the row stays moving for the next run', async () => {
    const { w, r } = await reviewOf({ emails: [NOTICE], moveThrows: 'socket hang up' });   // stat throws: no statPaths
    expect(r).toMatchObject({ action: 'review', reason: 'move_unconfirmed', detail: 'socket hang up' });
    expect(w.state.files[0]).toMatchObject({ status: 'moving' });
    expect(w.ops('db')).toEqual(['upsertEntry', 'upsertFile']);
    expect(w.events.filter((e) => e.t === 'register')).toEqual([]);
  });

  test('the move throws and the file is still in the folder: storage_error with the message, the row is NOT filed, nothing is registered or claimed', async () => {
    const msg = `path/conflict/file/${'x'.repeat(600)}`;
    const { w, out, r } = await reviewOf({ emails: [NOTICE], moveThrows: msg, statPaths: { 'id:F1': `${INBOX}/show_temp.pdf` } });
    expect(r).toMatchObject({ action: 'review', reason: 'storage_error', applied: true, docketKey: '99-40786#54' });
    expect(r.detail).toBe(msg.slice(0, 500));
    expect(out.counts).toEqual({ file: 0, duplicate: 0, review: 1 });
    expect(w.state.files).toHaveLength(1);
    expect(w.state.files[0]).toMatchObject({ status: 'review', reason: 'storage_error', detail: msg.slice(0, 500), filed_at: null, last_seen_at: NOW_SQL });
    expect(w.ops('db')).toEqual(['upsertEntry', 'upsertFile', 'markReview']);
    expect(w.state.entries[0].file_id).toBeNull();
    expect(w.events.filter((e) => e.t === 'register')).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────
describe('a second copy of something already filed', () => {
  const world = (o = {}) => makeWorld({
    emails: [NOTICE],
    fileRows: [{ id: 40, inbox_external_id: 'id:EARLIER', status: 'filed', content_hash: HASH_A, attempts: 1 }],
    entryRows: [{ id: 9, docket_key: '99-40786#54', file_id: 40 }],
    ...o,
  });
  const DUP_TO = `${INBOX}/Already filed/show_temp.pdf`;

  test('the same bytes: moved to <inbox>/Already filed (autorename allowed), row `duplicate`', async () => {
    const w = world();
    const out = await run(w);
    expect(out.results[0]).toEqual({
      name: 'show_temp.pdf', externalId: 'id:F1', action: 'duplicate', reason: 'already_filed',
      docketKey: '99-40786#54', caseId: 'C1', toPath: DUP_TO, applied: true,
    });
    expect(out.counts).toEqual({ file: 0, duplicate: 1, review: 0 });
    expect(w.storageWrites()).toEqual([
      { t: 'storage', op: 'ensureFolder', path: `${INBOX}/Already filed` },
      { t: 'storage', op: 'move', from: 'id:F1', toPath: DUP_TO, opts: { autorename: true } },
    ]);
    expect(w.ops('db')).toEqual(['upsertFile']);
    expect(w.state.files.find((f) => f.inbox_external_id === 'id:F1')).toMatchObject({ status: 'duplicate', reason: 'already_filed', to_path: DUP_TO, docket_key: '99-40786#54' });
    expect(w.state.entries[0].file_id).toBe(40);
    expect(w.events.filter((e) => e.t === 'register')).toEqual([]);
  });

  test('the provider renamed it on the way in: the row records the real path', async () => {
    const landed = `${INBOX}/Already filed/show_temp (1).pdf`;
    const w = world({ moveLandsAt: landed });
    const out = await run(w);
    expect(out.results[0].toPath).toBe(landed);
    expect(w.state.files.find((f) => f.inbox_external_id === 'id:F1').to_path).toBe(landed);
  });

  test('a dry run plans it and moves nothing', async () => {
    const w = world();
    const out = await run(w, { dryRun: true });
    expect(out.results[0]).toMatchObject({ action: 'duplicate', toPath: DUP_TO, applied: false });
    expect(w.storageWrites()).toEqual([]);
    expect(w.writes()).toEqual([]);
  });

  test('its move throws: review / storage_error, not `duplicate`', async () => {
    const w = world({ moveThrows: 'too_many_write_operations' });
    const out = await run(w);
    expect(out.results[0]).toMatchObject({ action: 'review', reason: 'storage_error', detail: 'too_many_write_operations' });
    expect(w.state.files.find((f) => f.inbox_external_id === 'id:F1')).toMatchObject({ status: 'review', reason: 'storage_error' });
  });

  test('two copies in ONE sweep: the first is filed, the second is its duplicate — live and dry alike', async () => {
    const tree = { [INBOX]: [
      fileEntry('id:F1', 'show_temp.pdf', { over: { server_modified: '2026-12-24T09:00:00Z' } }),
      fileEntry('id:F2', 'show_temp-2.pdf'),
      fileEntry('id:F3', 'show_temp-3.pdf', { over: { content_hash: HASH_B, server_modified: '2026-12-24T11:00:00Z' } }),
    ] };
    const texts = { 'id:F2': stamp('99-40786-abc', 54), 'id:F3': stamp('99-40786-abc', 54) };
    for (const dryRun of [false, true]) {
      const w = makeWorld({ emails: [NOTICE], tree, texts });
      const out = await run(w, { dryRun });
      expect(out.results.map((r) => [r.externalId, r.action, r.reason])).toEqual([
        ['id:F1', 'file', undefined], ['id:F2', 'duplicate', 'already_filed'], ['id:F3', 'review', 'key_taken'],
      ]);
      expect(out.counts).toEqual({ file: 1, duplicate: 1, review: 1 });
    }
  });
});

// ─────────────────────────────────────────────────────────────
describe('which files a sweep looks at', () => {
  test('a file modified 30 s ago is skipped; one 121 s old is taken', async () => {
    const at = (s) => new Date(NOW.getTime() - s * 1000).toISOString();
    const tree = { [INBOX]: [
      fileEntry('id:F1', 'fresh.pdf', { over: { server_modified: at(30) } }),
      fileEntry('id:F2', 'edge.pdf', { over: { server_modified: at(119) } }),
      fileEntry('id:F3', 'settled.pdf', { over: { server_modified: at(121) } }),
      fileEntry('id:F4', 'undated.pdf', { over: { server_modified: undefined } }),
    ] };
    const w = makeWorld({ tree, texts: { 'id:F3': 'no stamp' } });
    const out = await run(w, { dryRun: true });
    expect(out.seen).toBe(4);
    expect(out.considered).toBe(1);
    expect(out.results.map((r) => r.externalId)).toEqual(['id:F3']);
    expect(w.events.filter((e) => e.op === 'download').map((e) => e.from)).toEqual(['id:F3']);
  });

  test('folders and files that are not PDFs are skipped; .PDF counts', async () => {
    const tree = { [INBOX]: [
      { ...folderEntry(INBOX, 'Scans.pdf'), server_modified: '2026-12-24T08:00:00Z' },
      folderEntry(INBOX, 'Already filed'),
      fileEntry('id:F5', 'notes.docx'),
      fileEntry('id:F6', 'pdf'),
      fileEntry('id:F7', 'report.pdf.txt'),
      fileEntry('id:F8', 'UPPER.PDF'),
    ] };
    const w = makeWorld({ tree, texts: { 'id:F8': 'no stamp' } });
    const out = await run(w, { dryRun: true });
    expect(out.seen).toBe(6);
    expect(out.results.map((r) => r.name)).toEqual(['UPPER.PDF']);
  });

  test('limit is honoured, oldest first, and a file the sweep leaves alone does not use it up', async () => {
    const tree = { [INBOX]: [
      fileEntry('id:N3', 'c.pdf', { over: { server_modified: '2026-12-24T09:00:00Z' } }),
      fileEntry('id:N1', 'a.pdf', { over: { server_modified: '2026-12-22T09:00:00Z' } }),
      fileEntry('id:N0', 'known.pdf', { over: { server_modified: '2026-12-20T09:00:00Z' } }),
      fileEntry('id:N2', 'b.pdf', { over: { server_modified: '2026-12-23T09:00:00Z' } }),
    ] };
    const fileRows = [{ id: 1, inbox_external_id: 'id:N0', status: 'review', reason: 'no_stamp', attempts: 1, last_seen_at: hoursAgo(48) }];
    const w = makeWorld({ tree, fileRows });
    const out = await run(w, { dryRun: true, limit: 2 });
    expect(out.seen).toBe(4);
    expect(out.considered).toBe(2);
    expect(out.results.map((r) => r.externalId)).toEqual(['id:N1', 'id:N2']);
    expect(w.events.filter((e) => e.op === 'download')).toHaveLength(2);

    const all = await run(makeWorld({ tree, fileRows }), { dryRun: true });
    expect(all.results.map((r) => r.externalId)).toEqual(['id:N1', 'id:N2', 'id:N3']);
    const junk = await run(makeWorld({ tree, fileRows }), { dryRun: true, limit: 'many' });
    expect(junk.considered).toBe(3);   // an unreadable limit is the default 25
  });

  test('a file with a row: filed, duplicate, moving and a non-retryable review are left alone', async () => {
    for (const row of [
      { status: 'filed', reason: null },
      { status: 'duplicate', reason: 'already_filed' },
      { status: 'moving', reason: null },
      { status: 'error', reason: 'no_case' },
      { status: 'review', reason: 'no_stamp' },
      { status: 'review', reason: 'mixed' },
      { status: 'review', reason: 'key_taken' },
      { status: 'review', reason: 'name_taken' },
      { status: 'review', reason: null },
    ]) {
      const w = makeWorld({ fileRows: [{ id: 1, inbox_external_id: 'id:F1', attempts: 1, last_seen_at: hoursAgo(72), ...row }] });
      const out = await run(w, { dryRun: true });
      expect([row, out.considered]).toEqual([row, 0]);
      expect(w.ops('storage')).toEqual(['list']);
    }
  });

  test('a retryable review is tried again only after 6 hours and under 12 attempts', async () => {
    const tryRow = async (row) => {
      const w = makeWorld({ emails: [NOTICE], fileRows: [{ id: 1, inbox_external_id: 'id:F1', status: 'review', attempts: 1, ...row }] });
      const out = await run(w);
      return { w, out };
    };
    for (const reason of svc.RETRYABLE) {
      expect((await tryRow({ reason, last_seen_at: hoursAgo(7) })).out.considered).toBe(1);
      expect((await tryRow({ reason, last_seen_at: hoursAgo(5) })).out.considered).toBe(0);
    }
    expect(svc.RETRYABLE).toEqual(['no_case', 'no_case_folder', 'no_notice', 'no_creditor', 'parse_failed', 'storage_error', 'move_unconfirmed']);
    expect((await tryRow({ reason: 'no_case', last_seen_at: hoursAgo(6) })).out.considered).toBe(0);            // exactly 6 h is not "more than"
    expect((await tryRow({ reason: 'no_case', last_seen_at: hoursAgo(7), attempts: 11 })).out.considered).toBe(1);
    expect((await tryRow({ reason: 'no_case', last_seen_at: hoursAgo(700), attempts: 12 })).out.considered).toBe(0);
    expect((await tryRow({ reason: 'no_case', last_seen_at: null })).out.considered).toBe(0);
    expect((await tryRow({ reason: 'no_case', last_seen_at: '2026-12-24 04:00:00' })).out.considered).toBe(1);  // a text DATETIME is UTC
    expect((await tryRow({ reason: 'no_case', last_seen_at: '2026-12-24 07:00:00' })).out.considered).toBe(0);

    // the retry that now succeeds reuses the row: one more attempt, filed
    const { w, out } = await tryRow({ reason: 'no_case', last_seen_at: hoursAgo(7), attempts: 3 });
    expect(out.results[0]).toMatchObject({ action: 'file', applied: true });
    expect(w.state.files).toHaveLength(1);
    expect(w.state.files[0]).toMatchObject({ id: 1, status: 'filed', reason: null, attempts: 4, to_path: FILED_TO });
    expect(w.state.entries[0].file_id).toBe(1);
  });

  test('the rows are looked up once, by the handles of the files in the listing', async () => {
    const w = makeWorld();
    const seen = [];
    const inner = w.db.query;
    w.db.query = async (sql, params) => { if (sql === SQL.existing) seen.push(params); return inner(sql, params); };
    await run(w, { dryRun: true });
    expect(seen).toEqual([[['id:F1']]]);
  });
});

// ─────────────────────────────────────────────────────────────
describe('rows a dead run left `moving`', () => {
  const movingRow = { id: 7, inbox_external_id: 'id:M1', status: 'moving', from_path: `${INBOX}/show_temp-9.pdf`, to_path: FILED_TO, docket_key: '99-40786#54', case_id: 'C1', attempts: 1, filed_at: null };
  const world = (statAt, o = {}) => makeWorld({
    tree: { [INBOX]: [] },
    fileRows: [{ ...movingRow }],
    entryRows: [{ id: 9, docket_key: '99-40786#54', file_id: null }],
    statPaths: statAt ? { 'id:M1': statAt } : {},
    ...o,
  });

  test('the file is at to_path (any letter case): filed, the entry claimed, the document registered', async () => {
    const w = world(FILED_TO.toUpperCase());
    const out = await run(w);
    expect(out.reconciled).toEqual({ filed: 1, review: 0, left: 0 });
    expect(w.state.files[0]).toMatchObject({ status: 'filed', filed_at: NOW_SQL, to_path: FILED_TO });
    expect(w.state.entries[0].file_id).toBe(7);
    const reg = w.events.filter((e) => e.t === 'register');
    expect(reg).toHaveLength(1);
    expect(reg[0].opts).toMatchObject({ links: [{ type: 'case', id: 'C1' }], eventSource: 'court_doc_filing', entry: { id: 'id:M1' } });
    expect(w.storageWrites()).toEqual([]);
  });

  test('the file is still at from_path: back to review, move_unconfirmed', async () => {
    const w = world(movingRow.from_path.toUpperCase());
    const out = await run(w);
    expect(out.reconciled).toEqual({ filed: 0, review: 1, left: 0 });
    expect(w.state.files[0]).toMatchObject({ status: 'review', reason: 'move_unconfirmed', last_seen_at: NOW_SQL, filed_at: null });
    expect(w.state.entries[0].file_id).toBeNull();
    expect(w.events.filter((e) => e.t === 'register')).toEqual([]);
  });

  test('the provider does not answer, or the file is somewhere else: the row is left as it is', async () => {
    for (const at of [null, '/Law/Elsewhere/x.pdf']) {
      const w = world(at);
      const out = await run(w);
      expect(out.reconciled).toEqual({ filed: 0, review: 0, left: 1 });
      expect(w.state.files[0]).toEqual(movingRow);
      expect(w.writes()).toEqual([]);
    }
  });

  test('a file still `moving` in the inbox is not evaluated by the same sweep that could not confirm it', async () => {
    const w = world(null, { tree: { [INBOX]: [fileEntry('id:M1', 'show_temp-9.pdf')] } });
    const out = await run(w);
    expect(out.considered).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────
describe('the SQL contract', () => {
  test('the entry upsert never names file_id; the claim sets it only while it is NULL', () => {
    expect(SQL.upsertEntry).not.toMatch(/file_id/);
    expect(SQL.upsertEntry).toMatch(/ON DUPLICATE KEY UPDATE/);
    expect(SQL.setEntryFile).toBe('UPDATE court_docket_entries SET file_id = ? WHERE docket_key = ? AND file_id IS NULL');
  });
  test('`filed` and the review fallback only ever change a row that is `moving`', () => {
    expect(SQL.markFiled).toMatch(/WHERE id = \? AND status = 'moving'$/);
    expect(SQL.markReview).toMatch(/WHERE id = \? AND status = 'moving'$/);
  });
  test('a second look at a file counts an attempt', () => {
    expect(SQL.upsertFile).toMatch(/attempts\s+= court_doc_files\.attempts \+ 1/);
    expect(SQL.upsertFile).toMatch(/last_seen_at\s+= new\.last_seen_at/);
  });
  test('every statement is parameterised: no value is built into the text', () => {
    for (const sql of Object.values(SQL)) expect(sql).not.toMatch(/\$\{|99-/);
  });
  test('no statement deletes, and the service never asks storage to remove anything', () => {
    for (const sql of Object.values(SQL)) expect(sql).not.toMatch(/\bDELETE\b/i);
    const src = require('fs').readFileSync(require.resolve('../services/courtDocFilingService'), 'utf8');
    expect(src).not.toMatch(/storage\.(remove|rename|upload)\(/);
  });
});

// ─────────────────────────────────────────────────────────────
describe('pure helpers', () => {
  test.each([
    ['Notice of Hearing Filed by Trustee Pat Roe (RE: related document(s)[50]).', 'Notice of Hearing'],
    ['Order Granting Motion To Extend Time (RE: related document(s)[12] Motion). (Roe, Pat)', 'Order Granting Motion To Extend Time'],
    ['Certificate of Service (related document(s)[54]) Filed by Debtor Sam Example', 'Certificate of Service'],
    ['Order Confirming Plan (Related Doc # [20]) (Roe, P.)', 'Order Confirming Plan'],
    ['Motion for Relief from Stay (Attachments: # 1 Brief # 2 Exhibit A) Filed by Creditor Example Bank', 'Motion for Relief from Stay'],
    ['Chapter 13 Plan (Roe, Pat)', 'Chapter 13 Plan'],
    ['Chapter 13 Plan (Van-Roe, Pat A.)  ', 'Chapter 13 Plan'],
    ['Trustee Report of No Distribution. I, Pat Roe, having been appointed trustee, report that there is no property.', 'Trustee Report of No Distribution'],
    ['Amended Schedules (Second) Filed by Debtor Sam Example', 'Amended Schedules (Second)'],
    ['Notice of Hearing: Motion/Application <1>', 'Notice of Hearing Motion Application 1'],
    ['  Order   of\n Discharge  ', 'Order of Discharge'],
    ['Filed by nobody', 'Filed by nobody'],
    ['', ''],
    [null, ''],
  ])('ruleTitle(%j) → %j', (text, want) => {
    expect(svc.ruleTitle(text)).toBe(want);
  });

  test('folderOf: the binding row as a path and whether a link is on record', () => {
    expect(svc.folderOf(null)).toEqual({ path: null, linked: false });
    expect(svc.folderOf({ human_link: null, path_lower: null })).toEqual({ path: null, linked: false });
    expect(svc.folderOf({ human_link: 'https://storage.example/s/x', path_lower: null, path_display: null })).toEqual({ path: null, linked: true });
    expect(svc.folderOf({ human_link: 'https://storage.example/s/x', path_lower: '/a/b', path_display: '/A/B' })).toEqual({ path: '/A/B', linked: true });
    expect(svc.folderOf({ human_link: null, path_lower: '/a/b', path_display: null })).toEqual({ path: '/a/b', linked: false });
  });

  test('attachmentTitle reads the list with bare and with parenthesised numbers', () => {
    const paren = 'Designation (Attachments: # (1) Exhibit Part 1 # (2) Exhibit Part 2 # (16) Proposed Order Part 16)(Roe, Pat)';
    expect(svc.attachmentTitle(paren, 1)).toBe('Exhibit Part 1');
    expect(svc.attachmentTitle(paren, 2)).toBe('Exhibit Part 2');
    expect(svc.attachmentTitle(paren, 16)).toBe('Proposed Order Part 16');
    expect(svc.attachmentTitle(paren, 3)).toBe('');
  });

  test('ruleTitle takes the EARLIEST stop, and caps at 80 characters on a word boundary', () => {
    expect(svc.ruleTitle('Notice (RE: x) Filed by y')).toBe('Notice');
    expect(svc.ruleTitle('Objection to Claim filed by Creditor Example Bank (Roe, Pat)')).toBe('Objection to Claim');   // the court writes it both ways
    expect(svc.ruleTitle('Order for U.S. Bank to Appear. Hearing to be held')).toBe('Order for U.S. Bank to Appear');     // "U.S. " is not a sentence end
    expect(svc.ruleTitle('Notice Filed by y (RE: x)')).toBe('Notice');
    const long = 'Order Granting Second Amended Motion For Entry Of An Order Authorizing The Sale Of Certain Real Property Free And Clear';
    const t = svc.ruleTitle(long);
    expect(t).toBe('Order Granting Second Amended Motion For Entry Of An Order Authorizing The Sale');
    expect(t.length).toBeLessThanOrEqual(80);
    expect(svc.ruleTitle(`${'A'.repeat(90)} tail`)).toBe('A'.repeat(80));
    expect(svc.capAtWord('abc def, ghi', 8)).toBe('abc def');
    expect(svc.capAtWord('abc def', 7)).toBe('abc def');
  });

  test.each([
    ['Motion (Attachments: # 1 Brief in Support # 2 Index Of Exhibits) (Roe, Pat)', 1, 'Brief in Support'],
    ['Motion (Attachments: # 1 Brief in Support # 2 Index Of Exhibits) (Roe, Pat)', 2, 'Index Of Exhibits'],
    ['Motion (Attachments: # 1 Brief in Support # 2 Index Of Exhibits) (Roe, Pat)', 3, ''],
    ['Motion (Attachments: #1 Exhibit A (Part 1) #2 Exhibit B: Deed) Filed by x', 1, 'Exhibit A (Part 1)'],
    ['Motion (Attachments: #1 Exhibit A (Part 1) #2 Exhibit B: Deed) Filed by x', 2, 'Exhibit B Deed'],
    ['Motion (attachments: # 10 Proposed Order # 1 Brief)', 10, 'Proposed Order'],
    ['Motion (attachments: # 10 Proposed Order # 1 Brief)', 1, 'Brief'],
    ['Motion with no list # 1 Not A List', 1, ''],
    ['Motion (Attachments: # 1 Brief)', null, ''],
    ['Motion (Attachments: # 1 Brief)', 'x', ''],
    [null, 1, ''],
  ])('attachmentTitle(%j, %j) → %j', (text, att, want) => {
    expect(svc.attachmentTitle(text, att)).toBe(want);
  });

  test('LIKE: a case number passes through unchanged, and a wildcard cannot widen the match', () => {
    expect(svc.subjectLike('99-40786')).toBe('%99-40786%');
    expect(svc.subjectLike('99_40%7\\6')).toBe('%99\\_40\\%7\\\\6%');
    expect(likeMatches(svc.subjectLike('99-40786'), 'Ch-7 99-40786-abc Notice')).toBe(true);
    expect(likeMatches(svc.subjectLike('99_40786'), 'Ch-7 99-40786-abc Notice')).toBe(false);
    expect(likeMatches(svc.subjectLike('99_40786'), 'odd 99_40786 subject')).toBe(true);
    expect(likeMatches(svc.subjectLike('%'), 'anything')).toBe(false);
    expect(likeMatches('%99_40786%', 'Ch-7 99-40786-abc Notice')).toBe(true);   // the fake's LIKE really does honour a bare wildcard
  });

  test('writtenCaseNumber drops only the judge initials', () => {
    expect(svc.writtenCaseNumber('99-40786-abc')).toBe('99-40786');
    expect(svc.writtenCaseNumber('99-4162-abc')).toBe('99-4162');
    expect(svc.writtenCaseNumber('99-40786')).toBe('99-40786');
  });

  test('inboxPathOf keeps leading spaces, drops line ends and trailing slashes', () => {
    expect(svc.inboxPathOf('/Law/ To Sort/\n')).toBe('/Law/ To Sort');
    expect(svc.inboxPathOf('  /Law')).toBe('  /Law');
    expect(svc.inboxPathOf(' \r\n')).toBe('');
    expect(svc.inboxPathOf(undefined)).toBe('');
  });

  test('dates: UTC text for DATETIME columns, whole-day shifts across a year end', () => {
    expect(svc.utcSql(new Date('2026-12-24T23:59:59.900-05:00'))).toBe('2026-12-25 04:59:59');
    expect(svc.shiftIsoDate('2026-12-21', 20)).toBe('2027-01-10');
    expect(svc.shiftIsoDate('2027-01-01', -2)).toBe('2026-12-30');
    expect(svc.shiftIsoDate('12/21/26', 1)).toBeNull();
    expect(svc.utcMs('2026-12-24 04:00:00')).toBe(Date.UTC(2026, 11, 24, 4));
    expect(svc.utcMs(new Date(5))).toBe(5);
    expect(Number.isNaN(svc.utcMs(null))).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────
// court-docs S3b: proofs of claim, the AI read, paging
// ─────────────────────────────────────────────────────────────

const claimStamp = (cn, claim, part, page = 1, pages = 1, filed = '12/22/26') =>
  `Case ${cn} Claim ${claim}${part ? ` Part ${part}` : ''} Filed ${filed} Page ${page} of ${pages}`;
const form410 = (creditor) => [
  'Official Form 410', 'Proof of Claim', 'Part 1: Identify the Claim', '1. Who is the current', 'creditor?',
  creditor, 'Name of the current creditor (the person or entity to be paid for this claim)', 'Other names the creditor used with the debtor',
].join('\n');
const CLAIM_TEXT = `${form410('Example Bank')}\n${claimStamp('99-40786-abc', 26)}`;
const CLAIM_NAME = '99-40786 - Cl026 - Proof of Claim - Example Bank.pdf';
const aiCalls = (w) => w.events.filter((e) => e.t === 'ai');
const answer = (o = {}) => ({
  ok: true,
  answer: { kind: 'state', court: 'Example County Circuit Court', caseNumber: '2099-012345-CH', date: '2026-11-24',
    description: 'Order Granting Summary Disposition', creditor: null, parties: 'Roe v Doe', confidence: 'high', ...o },
});
const AI_ON = { court_docs_ai_naming: '1' };

describe('a proof of claim', () => {
  test('the happy path: filed in the Docket folder under the claim key, named from the form — no notice is looked for, no AI read', async () => {
    const w = makeWorld({ texts: { 'id:F1': CLAIM_TEXT } });
    const out = await run(w);
    expect(out.results).toEqual([{
      name: 'show_temp.pdf', externalId: 'id:F1', action: 'file', docketKey: '99-40786#Cl26', caseId: 'C1',
      title: 'Proof of Claim - Example Bank', titleSource: 'rule', filedName: CLAIM_NAME, toPath: `${DOCKET_DIR}/${CLAIM_NAME}`, applied: true,
    }]);
    expect(out.counts).toEqual({ file: 1, duplicate: 0, review: 0 });
    // the entry row: doc_no 0 (no docket document), att_no the Part, the stamp's filed date, no notice
    expect(w.writes()[0]).toEqual({ t: 'db', op: 'upsertEntry', params: ['99-40786#Cl26', '99-40786', 0, null, 'C1', null, null, '2026-12-22'] });
    expect(w.storageWrites()).toEqual([{ t: 'storage', op: 'move', from: 'id:F1', toPath: `${DOCKET_DIR}/${CLAIM_NAME}`, opts: { autorename: false } }]);
    expect(w.state.files[0]).toMatchObject({ status: 'filed', docket_key: '99-40786#Cl26', filed_name: CLAIM_NAME, title: 'Proof of Claim - Example Bank', title_source: 'rule' });
    expect(w.state.entries[0]).toMatchObject({ docket_key: '99-40786#Cl26', doc_no: 0, att_no: null, file_id: w.state.files[0].id });
    expect(w.state.noticeParams).toEqual([]);
    expect(aiCalls(w)).toEqual([]);
  });

  test('a dry run plans the same and writes nothing', async () => {
    const w = makeWorld({ texts: { 'id:F1': CLAIM_TEXT } });
    const out = await run(w, { dryRun: true });
    expect(out.results[0]).toMatchObject({ action: 'file', docketKey: '99-40786#Cl26', filedName: CLAIM_NAME, applied: false });
    expect(w.writes()).toEqual([]);
    expect(w.storageWrites()).toEqual([]);
  });

  test('an attachment takes the court\'s Part number and the name its claim was given in this sweep', async () => {
    const tree = { [INBOX]: [
      fileEntry('id:P2', 'part.pdf', { over: { server_modified: '2026-12-24T10:30:00Z', content_hash: HASH_B } }),
      fileEntry('id:P1', 'claim.pdf', { over: { server_modified: '2026-12-24T10:00:00Z' } }),
    ] };
    const w = makeWorld({ tree, texts: { 'id:P1': CLAIM_TEXT, 'id:P2': `An account statement.\n${claimStamp('99-40786-abc', 26, 2)}` } });
    const out = await run(w);
    expect(out.results.map((r) => [r.externalId, r.action, r.docketKey, r.filedName, r.titleSource])).toEqual([
      ['id:P1', 'file', '99-40786#Cl26', CLAIM_NAME, 'rule'],
      ['id:P2', 'file', '99-40786#Cl26-2', '99-40786 - Cl026-2 - Proof of Claim - Example Bank.pdf', 'rule'],
    ]);
    expect(w.writes().filter((e) => e.op === 'upsertEntry')[1].params.slice(0, 4)).toEqual(['99-40786#Cl26-2', '99-40786', 0, 2]);
    expect(aiCalls(w)).toEqual([]);
  });

  test('another claim in the same case does not lend its creditor', async () => {
    const tree = { [INBOX]: [
      fileEntry('id:P2', 'other.pdf', { over: { server_modified: '2026-12-24T10:30:00Z', content_hash: HASH_B } }),
      fileEntry('id:P1', 'claim.pdf', { over: { server_modified: '2026-12-24T10:00:00Z' } }),
    ] };
    const w = makeWorld({ tree, texts: { 'id:P1': CLAIM_TEXT, 'id:P2': `A statement.\n${claimStamp('99-40786-abc', 27, 2)}` } });
    const out = await run(w);
    expect(out.results[1]).toMatchObject({ externalId: 'id:P2', action: 'review', reason: 'no_creditor', docketKey: '99-40786#Cl27-2' });
  });

  test('no creditor on the form and the AI read off: no_creditor — retryable, nothing moved, no AI read', async () => {
    const w = makeWorld({ texts: { 'id:F1': claimStamp('99-40786-abc', 26) } });
    const out = await run(w);
    expect(out.results).toEqual([{
      name: 'show_temp.pdf', externalId: 'id:F1', action: 'review', reason: 'no_creditor', docketKey: '99-40786#Cl26', caseId: 'C1',
      detail: "the claim form's creditor line was not read", applied: true,
    }]);
    expect(w.storageWrites()).toEqual([]);
    expect(w.state.entries).toEqual([]);
    expect(w.state.files[0]).toMatchObject({ status: 'review', reason: 'no_creditor', docket_key: '99-40786#Cl26', filed_name: null });
    expect(aiCalls(w)).toEqual([]);
    expect(svc.RETRYABLE).toContain('no_creditor');
  });

  test('no creditor on the form, the AI read on: its creditor names the file — read once, with the text, the bytes and the page count', async () => {
    const text = claimStamp('99-40786-abc', 26);
    const w = makeWorld({ texts: { 'id:F1': text }, settings: AI_ON, nameDoc: () => answer({ kind: 'federal', creditor: 'Example Card Services' }) });
    const out = await run(w);
    expect(out.results[0]).toMatchObject({
      action: 'file', docketKey: '99-40786#Cl26', title: 'Proof of Claim - Example Card Services', titleSource: 'ai',
      filedName: '99-40786 - Cl026 - Proof of Claim - Example Card Services.pdf',
    });
    expect(aiCalls(w)).toHaveLength(1);
    expect(aiCalls(w)[0].doc).toEqual({ text, buffer: Buffer.from(text), totalPages: 1 });
    expect(w.state.files[0]).toMatchObject({ status: 'filed', title_source: 'ai' });
  });

  test.each([
    ['a creditor it is not sure of', () => answer({ creditor: 'Example Card Services', confidence: 'low' }), 'the AI read gave no creditor it was sure of'],
    ['no creditor', () => answer({ creditor: null }), 'the AI read gave no creditor it was sure of'],
    ['a creditor with no letters', () => answer({ creditor: '12 / 34' }), 'the AI read gave no creditor it was sure of'],
    ['a failure it reports', () => ({ ok: false, error: 'timeout' }), 'the AI read failed (timeout)'],
    ['a throw', () => { throw new Error('socket hang up'); }, 'the AI read failed (error)'],
    ['nothing', () => undefined, 'the AI read failed (error)'],
  ])('the AI read gives %s: no_creditor, the sweep goes on', async (_n, nameDoc, detail) => {
    const w = makeWorld({ texts: { 'id:F1': claimStamp('99-40786-abc', 26) }, settings: AI_ON, nameDoc });
    const out = await run(w);
    expect(out.ok).toBe(true);
    expect(out.results[0]).toMatchObject({ action: 'review', reason: 'no_creditor', docketKey: '99-40786#Cl26', detail });
    expect(w.storageWrites()).toEqual([]);
    expect(aiCalls(w)).toHaveLength(1);
  });

  test('the form is read before the AI, and a claim with no case or already filed is not read at all', async () => {
    const formed = makeWorld({ texts: { 'id:F1': CLAIM_TEXT }, settings: AI_ON, nameDoc: () => answer({ creditor: 'Somebody Else' }) });
    expect((await run(formed)).results[0]).toMatchObject({ action: 'file', filedName: CLAIM_NAME, titleSource: 'rule' });
    expect(aiCalls(formed)).toEqual([]);

    const noCase = makeWorld({ texts: { 'id:F1': claimStamp('99-55555-xyz', 3) }, settings: AI_ON, nameDoc: () => answer({ creditor: 'X Bank' }) });
    expect((await run(noCase)).results[0]).toMatchObject({ action: 'review', reason: 'no_case', docketKey: '99-55555#Cl3' });
    expect(aiCalls(noCase)).toEqual([]);

    const taken = makeWorld({
      texts: { 'id:F1': claimStamp('99-40786-abc', 26) }, settings: AI_ON, nameDoc: () => answer({ creditor: 'X Bank' }),
      fileRows: [{ id: 7, inbox_external_id: 'id:old', status: 'filed', content_hash: HASH_B }],
      entryRows: [{ id: 3, docket_key: '99-40786#Cl26', file_id: 7 }],
    });
    expect((await run(taken)).results[0]).toMatchObject({ action: 'review', reason: 'key_taken', docketKey: '99-40786#Cl26' });
    expect(aiCalls(taken)).toEqual([]);
  });

  test('a claim key is not a docket key: docket entry 26 already filed does not block claim 26', async () => {
    const w = makeWorld({
      texts: { 'id:F1': CLAIM_TEXT },
      fileRows: [{ id: 7, inbox_external_id: 'id:old', status: 'filed', content_hash: HASH_A }],
      entryRows: [{ id: 3, docket_key: '99-40786#26', file_id: 7 }],
    });
    expect((await run(w)).results[0]).toMatchObject({ action: 'file', docketKey: '99-40786#Cl26' });
  });

  test('the same bytes already filed for that claim: a duplicate', async () => {
    const w = makeWorld({
      texts: { 'id:F1': CLAIM_TEXT },
      fileRows: [{ id: 7, inbox_external_id: 'id:old', status: 'filed', content_hash: HASH_A }],
      entryRows: [{ id: 3, docket_key: '99-40786#Cl26', file_id: 7 }],
    });
    expect((await run(w)).results[0]).toMatchObject({ action: 'duplicate', reason: 'already_filed', docketKey: '99-40786#Cl26' });
  });

  test('a claim stamp that does not count the file\'s pages never files it: mixed — no name, no creditor read, AI on or off', async () => {
    const exhibit = [1, 2, 3].map((p) => claimStamp('99-40786-abc', 26, null, p, 3)).join('\nbody\n');
    const text = `%%PAGES=9\nA nine-page brief with a claim attached.\n${form410('Example Bank')}\n${exhibit}`;
    for (const settings of [{}, AI_ON]) {
      const w = makeWorld({ texts: { 'id:F1': text }, settings, nameDoc: () => answer({ creditor: 'Example Bank' }) });
      const out = await run(w);
      expect(out.results).toEqual([{
        name: 'show_temp.pdf', externalId: 'id:F1', action: 'review', reason: 'mixed', docketKey: '99-40786#Cl26',
        detail: "the claims-register stamp does not count this file's pages", applied: true,
      }]);
      expect(w.storageWrites()).toEqual([]);
      expect(w.state.entries).toEqual([]);
      expect(w.state.files[0]).toMatchObject({ status: 'review', reason: 'mixed', filed_name: null, to_path: null, title: null });
      expect(aiCalls(w)).toEqual([]);
    }
    // the same three pages as the whole file ARE the claim
    const whole = makeWorld({ texts: { 'id:F1': `%%PAGES=3\n${form410('Example Bank')}\n${exhibit}` } });
    expect((await run(whole)).results[0]).toMatchObject({ action: 'file', docketKey: '99-40786#Cl26', filedName: CLAIM_NAME });
  });

  test('a district-court copy of a claim: mixed', async () => {
    const text = `Case 2:99-cv-13930-AB-CD ECF No. 33-2, PageID.412 Filed 12/28/26 Page 1 of 1 ${CLAIM_TEXT}\n%%PAGES=1`;
    const w = makeWorld({ texts: { 'id:F1': text } });
    expect((await run(w)).results[0]).toMatchObject({ action: 'review', reason: 'mixed', docketKey: '99-40786#Cl26' });
    expect(w.storageWrites()).toEqual([]);
  });

  test('a name read from the form replaces one the AI gave earlier in the sweep: later parts take the form\'s', async () => {
    const at = (h) => ({ over: { server_modified: `2026-12-24T0${h}:00:00Z`, content_hash: String(h).repeat(64) } });
    const tree = { [INBOX]: [fileEntry('id:P2', 'part2.pdf', at(1)), fileEntry('id:P1', 'claim.pdf', at(2)), fileEntry('id:P3', 'part3.pdf', at(3))] };
    const w = makeWorld({
      tree, settings: AI_ON, nameDoc: () => answer({ creditor: 'Example Card Svcs' }),
      texts: { 'id:P2': `A statement.\n${claimStamp('99-40786-abc', 26, 2)}`, 'id:P1': CLAIM_TEXT, 'id:P3': `Another statement.\n${claimStamp('99-40786-abc', 26, 3)}` },
    });
    const out = await run(w, { dryRun: true });
    expect(out.results.map((r) => [r.externalId, r.filedName, r.titleSource])).toEqual([
      ['id:P2', '99-40786 - Cl026-2 - Proof of Claim - Example Card Svcs.pdf', 'ai'],
      ['id:P1', CLAIM_NAME, 'rule'],
      ['id:P3', '99-40786 - Cl026-3 - Proof of Claim - Example Bank.pdf', 'rule'],
    ]);
    expect(aiCalls(w).map((e) => e.id)).toEqual(['id:P2']);
  });

  test('an AI-read name does not replace one already remembered, from the form or from the AI', async () => {
    const at = (h) => ({ over: { server_modified: `2026-12-24T0${h}:00:00Z`, content_hash: String(h).repeat(64) } });
    const tree = { [INBOX]: [fileEntry('id:P2', 'part2.pdf', at(1)), fileEntry('id:P3', 'part3.pdf', at(2))] };
    let n = 0;
    const w = makeWorld({
      tree, settings: AI_ON, nameDoc: () => answer({ creditor: `Creditor ${++n}` }),
      texts: { 'id:P2': `A statement.\n${claimStamp('99-40786-abc', 26, 2)}`, 'id:P3': `Another statement.\n${claimStamp('99-40786-abc', 26, 3)}` },
    });
    const out = await run(w, { dryRun: true });
    expect(out.results.map((r) => r.title)).toEqual(['Proof of Claim - Creditor 1', 'Proof of Claim - Creditor 1']);
    expect(aiCalls(w)).toHaveLength(1);
  });

  test('two forms of one claim that print different names: each keeps its own, and a part with none takes the first', async () => {
    const at = (h) => ({ over: { server_modified: `2026-12-24T0${h}:00:00Z`, content_hash: String(h).repeat(64) } });
    const tree = { [INBOX]: [fileEntry('id:P1', 'claim.pdf', at(1)), fileEntry('id:P2', 'part2.pdf', at(2)), fileEntry('id:P3', 'part3.pdf', at(3))] };
    const w = makeWorld({ tree, texts: {
      'id:P1': CLAIM_TEXT,
      'id:P2': `${form410('Example Servicing')}\n${claimStamp('99-40786-abc', 26, 2)}`,
      'id:P3': `A statement.\n${claimStamp('99-40786-abc', 26, 3)}`,
    } });
    const out = await run(w, { dryRun: true });
    expect(out.results.map((r) => r.title)).toEqual(['Proof of Claim - Example Bank', 'Proof of Claim - Example Servicing', 'Proof of Claim - Example Bank']);
  });

  test('a claim and its attachment merged into one PDF: mixed, with the first one\'s key', async () => {
    const w = makeWorld({ texts: { 'id:F1': `${form410('Example Bank')}\n${claimStamp('99-40786-abc', 26)}\n${claimStamp('99-40786-abc', 26, 2)}` } });
    expect((await run(w)).results[0]).toMatchObject({ action: 'review', reason: 'mixed', docketKey: '99-40786#Cl26' });
    expect(w.storageWrites()).toEqual([]);
  });

  test('a docket filing that attaches a claim is still the docket entry; both stamps counting the file on one day is mixed', async () => {
    const ecf = [1, 2, 3].map((p) => stamp('99-40786-abc', 54, p, 3)).join('\nbody\n');
    const inside = `${claimStamp('99-40786-abc', 5, null, 1, 2, '10/01/26')}\n${claimStamp('99-40786-abc', 5, null, 2, 2, '10/01/26')}`;
    const a = makeWorld({ texts: { 'id:F1': `%%PAGES=3\n${ecf}\n${inside}` }, emails: [NOTICE] });
    expect((await run(a)).results[0]).toMatchObject({ action: 'file', docketKey: '99-40786#54', filedName: FILED_NAME });

    const sameDay = [1, 2, 3].map((p) => claimStamp('99-40786-abc', 5, null, p, 3, '12/21/26')).join('\n');
    const b = makeWorld({ texts: { 'id:F1': `%%PAGES=3\n${ecf}\n${sameDay}` }, emails: [NOTICE] });
    const r = (await run(b)).results[0];
    expect(r).toEqual({ name: 'show_temp.pdf', externalId: 'id:F1', action: 'review', reason: 'mixed', detail: "a docket stamp and a claims-register stamp both count this file's pages, filed the same day", applied: true });
    expect(b.storageWrites()).toEqual([]);
  });

  test('form410Creditor: one line between the form\'s question and its caption, or nothing', () => {
    expect(svc.form410Creditor(form410('Example Bank'))).toBe('Example Bank');
    expect(svc.form410Creditor(form410('  ____Example Bank, N.A.____  '))).toBe('Example Bank, N.A');
    expect(svc.form410Creditor('Who is the current creditor? Example Bank Name of the current creditor (the person')).toBe('Example Bank');
    expect(svc.form410Creditor(form410('a/b:c Lending'))).toBe('a b c Lending');
    expect(svc.form410Creditor('1. Who is the Current\nCreditor?\nExample Bank\nName of the Current Creditor (the person')).toBe('Example Bank');
    for (const none of [
      form410(''), form410('______'), form410('Example Bank\nPO Box 1'), form410('12345'),
      'Who is the current creditor?\nExample Bank\n',                                   // no caption after it
      'Example Bank\nName of the current creditor',                                     // no question before it
      `Who is the current creditor?\n${'x'.repeat(400)}\nName of the current creditor`, // the caption is out of reach
      '', null,
    ]) expect(svc.form410Creditor(none)).toBe('');
    expect(svc.form410Creditor(form410(`${'Example '.repeat(12)}Bank`)).length).toBeLessThanOrEqual(60);
    const t0 = Date.now();
    svc.form410Creditor(`${'Who is the current creditor? '.repeat(50000)}${'_'.repeat(200000)}`);
    expect(Date.now() - t0).toBeLessThan(1500);
  });
});

describe('the AI read of a file with no court stamp', () => {
  const NO_STAMP_TEXT = 'STATE OF MICHIGAN — a paper with no federal stamp.';
  const PROPOSED = '99-012345-CH - 261124 - Order Granting Summary Disposition.pdf';

  test.each([['0'], [null], [''], ['true'], [' 1'], [1], ['on']])('court_docs_ai_naming = %p is off: no_stamp exactly as before, and no read', async (value) => {
    const w = makeWorld({ texts: { 'id:F1': NO_STAMP_TEXT }, settings: { court_docs_ai_naming: value }, nameDoc: () => answer() });
    const out = await run(w);
    expect(out.results).toEqual([{ name: 'show_temp.pdf', externalId: 'id:F1', action: 'review', reason: 'no_stamp', applied: true }]);
    expect(aiCalls(w)).toEqual([]);
    expect(w.state.files[0]).toMatchObject({ status: 'review', reason: 'no_stamp', detail: null, filed_name: null, title: null });
  });

  test('a state-court paper read with confidence: a proposal — named_unfiled, recorded, NOT renamed and NOT moved', async () => {
    const w = makeWorld({ texts: { 'id:F1': NO_STAMP_TEXT }, settings: AI_ON, nameDoc: () => answer() });
    const out = await run(w);
    expect(out.results).toEqual([{
      name: 'show_temp.pdf', externalId: 'id:F1', action: 'review', reason: 'named_unfiled',
      title: 'Order Granting Summary Disposition', titleSource: 'ai', proposedName: PROPOSED,
      proposal: { kind: 'state', court: 'Example County Circuit Court', parties: 'Roe v Doe', caseNumber: '99-012345-CH', date: '2026-11-24', description: 'Order Granting Summary Disposition' },
      detail: 'Example County Circuit Court — Roe v Doe', applied: true,
    }]);
    expect(out.counts).toEqual({ file: 0, duplicate: 0, review: 1 });
    expect(aiCalls(w)).toHaveLength(1);
    expect(aiCalls(w)[0].doc).toEqual({ text: NO_STAMP_TEXT, buffer: Buffer.from(NO_STAMP_TEXT), totalPages: 1 });
    expect(w.storageWrites()).toEqual([]);
    expect(w.events.filter((e) => e.t === 'register')).toEqual([]);
    expect(w.state.entries).toEqual([]);
    expect(w.writes().map((e) => [e.op, e.status])).toEqual([['upsertFile', 'review']]);
    expect(w.state.files[0]).toMatchObject({
      status: 'review', reason: 'named_unfiled', filed_name: PROPOSED, to_path: null, docket_key: null, case_id: null,
      title: 'Order Granting Summary Disposition', title_source: 'ai', detail: 'Example County Circuit Court — Roe v Doe',
    });
    expect(svc.RETRYABLE).not.toContain('named_unfiled');
    expect(svc.RETRYABLE).not.toContain('no_stamp');
  });

  test('a file already named in the state pattern keeps its name as the proposal and is NOT read; other names still are', async () => {
    const KEPT = '99-012345-CH - 261124 - Order Someone Already Named.pdf';
    const w = makeWorld({
      tree: { [INBOX]: [fileEntry('id:K1', KEPT), fileEntry('id:K2', '2099-012345-CH - 261124 - Long Year.pdf'), fileEntry('id:K3', '99-012345-CH - 261340 - No Such Day.pdf')] },
      texts: { 'id:K1': NO_STAMP_TEXT, 'id:K2': NO_STAMP_TEXT, 'id:K3': NO_STAMP_TEXT }, settings: AI_ON, nameDoc: () => answer(),
    });
    const out = await run(w);
    const byId = Object.fromEntries(out.results.map((r) => [r.externalId, r]));
    expect(byId['id:K1']).toEqual({
      name: KEPT, externalId: 'id:K1', action: 'review', reason: 'named_unfiled',
      title: 'Order Someone Already Named', titleSource: 'human', proposedName: KEPT,
      proposal: { kind: 'state', court: null, parties: null, caseNumber: '99-012345-CH', date: '2026-11-24', description: 'Order Someone Already Named' },
      detail: 'the file already has a name in the state-court pattern; it was not read', applied: true,
    });
    expect(byId['id:K2']).toMatchObject({ reason: 'named_unfiled', titleSource: 'ai', proposedName: PROPOSED });
    expect(byId['id:K3']).toMatchObject({ reason: 'named_unfiled', titleSource: 'ai', proposedName: PROPOSED });
    expect(aiCalls(w)).toHaveLength(2);
    expect(w.storageWrites()).toEqual([]);
    expect(w.state.files.find((f) => f.inbox_external_id === 'id:K1')).toMatchObject({ status: 'review', reason: 'named_unfiled', filed_name: KEPT, to_path: null, title_source: 'human' });
  });

  test('the kept name is kept EXACTLY — not rebuilt through the title clean-up', async () => {
    const KEPT = '99-012345-CH - 261124 - Order on Motion (qrs).pdf';   // cleanTitle would drop the tail
    const w = makeWorld({ tree: { [INBOX]: [fileEntry('id:K1', KEPT)] }, texts: { 'id:K1': NO_STAMP_TEXT }, settings: AI_ON, nameDoc: () => answer() });
    const out = await run(w);
    expect(out.results[0]).toMatchObject({ reason: 'named_unfiled', proposedName: KEPT });
    expect(aiCalls(w)).toEqual([]);
  });

  test('with the read off, an already-named file is no_stamp as every unstamped file is', async () => {
    const w = makeWorld({ tree: { [INBOX]: [fileEntry('id:K1', '99-012345-CH - 261124 - Order Someone Already Named.pdf')] }, texts: { 'id:K1': NO_STAMP_TEXT }, nameDoc: () => answer() });
    const out = await run(w);
    expect(out.results[0]).toMatchObject({ reason: 'no_stamp' });
    expect(out.results[0].proposedName).toBeUndefined();
  });

  test('a dry run proposes the same and records nothing', async () => {
    const w = makeWorld({ texts: { 'id:F1': NO_STAMP_TEXT }, settings: AI_ON, nameDoc: () => answer() });
    const out = await run(w, { dryRun: true });
    expect(out.results[0]).toMatchObject({ reason: 'named_unfiled', proposedName: PROPOSED, applied: false });
    expect(w.writes()).toEqual([]);
    expect(w.storageWrites()).toEqual([]);
  });

  test('one spelling per case across the sweep, results in the files\' order; an OCR slip takes its siblings\' suffix', async () => {
    const at = (h) => ({ over: { server_modified: `2026-12-24T0${h}:00:00Z` } });
    const tree = { [INBOX]: [fileEntry('id:S1', 'a.pdf', at(1)), fileEntry('id:S2', 'b.pdf', at(2)), fileEntry('id:S3', 'c.pdf', at(3)), fileEntry('id:S4', 'd.pdf', at(4)), fileEntry('id:S5', 'e.pdf', at(5))] };
    const printed = { 'S1 text': '2099-012345-CH', 'S2 text': '99-12345-CH', 'S4 text': '99-012345-CII', 'S5 text': '99-012345-ch' };
    const w = makeWorld({
      tree, settings: AI_ON,
      texts: { 'id:S1': 'S1 text', 'id:S2': 'S2 text', 'id:S3': stamp('99-55555-xyz', 3), 'id:S4': 'S4 text', 'id:S5': 'S5 text' },
      nameDoc: (doc) => answer({ caseNumber: printed[doc.text] }),
    });
    const out = await run(w);
    expect(out.results.map((r) => [r.externalId, r.reason, r.proposedName || null])).toEqual([
      ['id:S1', 'named_unfiled', PROPOSED], ['id:S2', 'named_unfiled', PROPOSED], ['id:S3', 'no_case', null],
      ['id:S4', 'named_unfiled', PROPOSED], ['id:S5', 'named_unfiled', PROPOSED],
    ]);
    expect(out.results.filter((r) => r.proposal).map((r) => r.proposal.caseNumber)).toEqual(['99-012345-CH', '99-012345-CH', '99-012345-CH', '99-012345-CH']);
    expect(out.counts).toEqual({ file: 0, duplicate: 0, review: 5 });
    expect(w.state.files.map((f) => [f.inbox_external_id, f.reason, f.filed_name]).sort()).toEqual([
      ['id:S1', 'named_unfiled', PROPOSED], ['id:S2', 'named_unfiled', PROPOSED], ['id:S3', 'no_case', null],
      ['id:S4', 'named_unfiled', PROPOSED], ['id:S5', 'named_unfiled', PROPOSED],
    ]);
  });

  test('a case number whose only suffix is an OCR slip is no proposal: no_stamp, with what was read', async () => {
    const w = makeWorld({ texts: { 'id:F1': NO_STAMP_TEXT }, settings: AI_ON, nameDoc: () => answer({ caseNumber: '99-012345-CII' }) });
    const out = await run(w);
    expect(out.results).toEqual([{ name: 'show_temp.pdf', externalId: 'id:F1', action: 'review', reason: 'no_stamp', detail: 'looks like: 99-012345-CII - Order Granting Summary Disposition', applied: true }]);
    expect(w.state.files[0]).toMatchObject({ reason: 'no_stamp', filed_name: null, detail: 'looks like: 99-012345-CII - Order Granting Summary Disposition' });
  });

  test('a Court of Appeals paper keeps its bare docket number', async () => {
    const w = makeWorld({ texts: { 'id:F1': NO_STAMP_TEXT }, settings: AI_ON, nameDoc: () => answer({ kind: 'state_appeals', court: 'Example Court of Appeals', caseNumber: '365432', description: 'Opinion (qrs)' }) });
    const r = (await run(w, { dryRun: true })).results[0];
    expect(r).toMatchObject({ reason: 'named_unfiled', proposedName: '365432 - 261124 - Opinion.pdf', title: 'Opinion' });
    expect(r.proposal).toMatchObject({ kind: 'state_appeals', caseNumber: '365432', description: 'Opinion' });
    // …and a trial-court paper does not get one
    const t = makeWorld({ texts: { 'id:F1': NO_STAMP_TEXT }, settings: AI_ON, nameDoc: () => answer({ caseNumber: '365432' }) });
    expect((await run(t, { dryRun: true })).results[0]).toMatchObject({ reason: 'no_stamp', detail: 'looks like: 365432 - Order Granting Summary Disposition' });
  });

  test.each([
    ['a federal paper', { kind: 'federal', caseNumber: '99-40786', description: 'Order of Dismissal' }, 'looks like: 99-40786 - Order of Dismissal'],
    ['a federal paper whose number has a state shape', { kind: 'federal', caseNumber: '99-012345-CH' }, 'looks like: 99-012345-CH - Order Granting Summary Disposition'],
    ['not a court paper with every field filled', { kind: 'not_court' }, 'not a court document: Order Granting Summary Disposition'],
    ['something it cannot tell, with every field filled', { kind: 'unknown' }, 'looks like: 2099-012345-CH - Order Granting Summary Disposition'],
    ['not a court paper', { kind: 'not_court', caseNumber: null, description: 'Utility Bill' }, 'not a court document: Utility Bill'],
    ['not a court paper, undescribed', { kind: 'not_court', caseNumber: null, description: null }, 'not a court document'],
    ['a state paper it is not sure of', { confidence: 'low' }, 'looks like: 2099-012345-CH - Order Granting Summary Disposition'],
    ['a state paper with no date', { date: null }, 'looks like: 2099-012345-CH - Order Granting Summary Disposition'],
    ['a state paper with no case number', { caseNumber: null }, 'looks like: Order Granting Summary Disposition'],
    ['a state paper with no description', { description: null }, 'looks like: 2099-012345-CH'],
    ['a state paper with a case number of no known shape', { caseNumber: 'File No. 7' }, 'looks like: File No. 7 - Order Granting Summary Disposition'],
    ['something it cannot tell', { kind: 'unknown', caseNumber: null, description: null }, 'the AI read could not tell what this is'],
  ])('%s stays no_stamp, with what the read saw', async (_n, over, detail) => {
    const w = makeWorld({ texts: { 'id:F1': NO_STAMP_TEXT }, settings: AI_ON, nameDoc: () => answer(over) });
    const out = await run(w);
    expect(out.results).toEqual([{ name: 'show_temp.pdf', externalId: 'id:F1', action: 'review', reason: 'no_stamp', detail, applied: true }]);
    expect(w.state.files[0]).toMatchObject({ status: 'review', reason: 'no_stamp', detail, filed_name: null, docket_key: null });
    expect(w.storageWrites()).toEqual([]);
  });

  test('nothing in an answer makes a federal name: docket-like fields are not read, and nothing is filed', async () => {
    const w = makeWorld({
      texts: { 'id:F1': NO_STAMP_TEXT }, settings: AI_ON, emails: [NOTICE],
      nameDoc: () => ({ ok: true, answer: { ...answer({ kind: 'federal', caseNumber: '99-40786-abc', description: 'Notice of Hearing' }).answer,
        docNo: 54, docketNumber: 54, docket_number: 54, claimNo: 26, docketKey: '99-40786#54', filedName: FILED_NAME, toPath: FILED_TO } }),
    });
    const out = await run(w);
    expect(out.results).toEqual([{ name: 'show_temp.pdf', externalId: 'id:F1', action: 'review', reason: 'no_stamp', detail: 'looks like: 99-40786-abc - Notice of Hearing', applied: true }]);
    expect(w.storageWrites()).toEqual([]);
    expect(w.state.entries).toEqual([]);
    expect(w.state.files[0]).toMatchObject({ docket_key: null, filed_name: null, to_path: null, case_id: null });
  });

  test.each([
    ['throws', () => { throw new Error('socket hang up'); }, 'the AI read failed (error)'],
    ['times out', () => ({ ok: false, error: 'timeout' }), 'the AI read failed (timeout)'],
    ['answers with JSON that is not valid', () => ({ ok: false, error: 'invalid_answer' }), 'the AI read failed (invalid_answer)'],
    ['answers nothing', () => null, 'the AI read failed (error)'],
  ])('the read %s: the sweep goes on, the file stays no_stamp and says so', async (_n, nameDoc, detail) => {
    const tree = { [INBOX]: [fileEntry('id:F1', 'show_temp.pdf', { over: { server_modified: '2026-12-24T09:00:00Z' } }), fileEntry('id:F2', 'next.pdf', { over: { content_hash: HASH_B } })] };
    const w = makeWorld({ tree, texts: { 'id:F1': NO_STAMP_TEXT, 'id:F2': stamp('99-40786-abc', 54) }, emails: [NOTICE], settings: AI_ON, nameDoc });
    const out = await run(w);
    expect(out.ok).toBe(true);
    expect(out.results[0]).toEqual({ name: 'show_temp.pdf', externalId: 'id:F1', action: 'review', reason: 'no_stamp', detail, applied: true });
    expect(out.results[1]).toMatchObject({ externalId: 'id:F2', action: 'file', filedName: FILED_NAME });
    expect(aiCalls(w)).toHaveLength(1);
  });

  test('a stamped docket filing is never read, switch on or not', async () => {
    const w = makeWorld({ emails: [NOTICE], settings: AI_ON, nameDoc: () => answer() });
    expect((await run(w)).results[0]).toMatchObject({ action: 'file', filedName: FILED_NAME, titleSource: 'rule' });
    expect(aiCalls(w)).toEqual([]);
  });

  test('live, a file already looked at is not read again: no_stamp and named_unfiled rows are left alone', async () => {
    for (const reason of ['no_stamp', 'named_unfiled']) {
      const w = makeWorld({
        texts: { 'id:F1': NO_STAMP_TEXT }, settings: AI_ON, nameDoc: () => answer(),
        fileRows: [{ id: 1, inbox_external_id: 'id:F1', status: 'review', reason, attempts: 1, last_seen_at: hoursAgo(700) }],
      });
      const out = await run(w);
      expect([reason, out.considered, aiCalls(w).length]).toEqual([reason, 0, 0]);
    }
    // a claim waiting for its creditor IS read again, after the usual six hours
    const again = (h) => makeWorld({
      texts: { 'id:F1': claimStamp('99-40786-abc', 26) }, settings: AI_ON, nameDoc: () => answer({ creditor: 'Example Bank' }),
      fileRows: [{ id: 1, inbox_external_id: 'id:F1', status: 'review', reason: 'no_creditor', attempts: 1, last_seen_at: hoursAgo(h) }],
    });
    const early = again(5);
    expect([(await run(early)).considered, aiCalls(early).length]).toEqual([0, 0]);
    const late = again(7);
    expect((await run(late)).results[0]).toMatchObject({ action: 'file', filedName: CLAIM_NAME });
    expect(aiCalls(late)).toHaveLength(1);
  });

  test('a name part is never cut inside a surrogate pair, and carries no invisible characters', async () => {
    const cat = '\uD83D\uDC08';
    expect(svc.capAtWord(`${'x'.repeat(79)}${cat}tail`)).toBe('x'.repeat(79));
    expect(svc.capAtWord(`${'x'.repeat(78)}${cat}tail`)).toBe(`${'x'.repeat(78)}${cat}`);
    const w = makeWorld({ texts: { 'id:F1': NO_STAMP_TEXT }, settings: AI_ON, nameDoc: () => answer({ description: 'Order\u202E Granting\u200B Relief', court: 'Example\u2066 Court', parties: null }) });
    const r = (await run(w, { dryRun: true })).results[0];
    expect(r).toMatchObject({ proposedName: '99-012345-CH - 261124 - Order Granting Relief.pdf', title: 'Order Granting Relief', detail: 'Example Court' });
  });

  test('looksLike and finishProposal are pure', () => {
    expect(svc.looksLike(null)).toBe('the AI read could not tell what this is');
    expect(svc.looksLike({ kind: 'state', caseNumber: 'a/b', description: 'x:y' })).toBe('looks like: a b - x y');
    const plan = { action: 'review', reason: 'named_unfiled', title: 'Order', titleSource: 'ai', proposal: { kind: 'state', court: null, parties: null, caseNumber: null, date: '2026-11-24', description: 'Order' } };
    expect(svc.finishProposal(plan, { rawCase: 'x', fallback: 'looks like: x' }, new Map([['x', '23-000001-CH']])))
      .toMatchObject({ reason: 'named_unfiled', proposedName: '23-000001-CH - 261124 - Order.pdf', proposal: { caseNumber: '23-000001-CH' } });
    expect(svc.finishProposal(plan, { rawCase: 'x', fallback: 'looks like: x' }, new Map())).toEqual({ action: 'review', reason: 'no_stamp', detail: 'looks like: x' });
  });
});

describe('paging a backlog', () => {
  const at = (h) => ({ over: { server_modified: `2026-12-2${h}T09:00:00Z` } });
  const tree = { [INBOX]: [fileEntry('id:N1', 'a.pdf', at(1)), fileEntry('id:N2', 'b.pdf', at(2)), fileEntry('id:N3', 'c.pdf', at(3))] };
  const texts = { 'id:N1': 'one', 'id:N2': 'two', 'id:N3': 'three' };
  const page = async (o) => {
    const w = makeWorld({ tree, texts });
    return { w, out: await run(w, { dryRun: true, ...o }) };
  };

  test('more: true exactly when the limit left a file the sweep would have looked at', async () => {
    const first = await page({ limit: 2 });
    expect(first.out.results.map((r) => r.externalId)).toEqual(['id:N1', 'id:N2']);
    expect(first.out.more).toBe(true);
    const exact = await page({ limit: 3 });
    expect(exact.out.considered).toBe(3);
    expect('more' in exact.out).toBe(false);
    const over = await page({ limit: 4 });
    expect('more' in over.out).toBe(false);
  });

  test('skip passes files over — not downloaded, not counted — so a dry run can be paged to the end', async () => {
    const second = await page({ limit: 2, skip: ['id:N1', 'id:N2'] });
    expect(second.out.results.map((r) => r.externalId)).toEqual(['id:N3']);
    expect(second.out.considered).toBe(1);
    expect('more' in second.out).toBe(false);
    expect(second.w.events.filter((e) => e.op === 'download').map((e) => e.from)).toEqual(['id:N3']);

    const mid = await page({ limit: 1, skip: ['id:N1'] });
    expect([mid.out.results.map((r) => r.externalId), mid.out.more]).toEqual([['id:N2'], true]);
    const none = await page({ limit: 2, skip: ['id:N1', 'id:N2', 'id:N3'] });
    expect([none.out.considered, 'more' in none.out]).toEqual([0, false]);
  });

  test('deadlineMs: no file is started at or after it — the sweep ends with more: true, as at the limit', async () => {
    let t = 1000;
    const timed = async (deadlineMs, o = {}) => {
      t = 1000;
      const w = makeWorld({ tree, texts, clock: () => { const now = t; t += 100; return now; }, ...o.world });   // each look at the clock costs 100 ms
      return { w, out: await run(w, { dryRun: true, deadlineMs, ...o.sweep }) };
    };
    const two = await timed(1200);                                   // read at 1000, 1100, then 1200: stop
    expect(two.out.results.map((r) => r.externalId)).toEqual(['id:N1', 'id:N2']);
    expect([two.out.considered, two.out.more]).toEqual([2, true]);
    expect(two.w.events.filter((e) => e.op === 'download')).toHaveLength(2);
    const one = await timed(1099);
    expect([one.out.considered, one.out.more]).toEqual([1, true]);
    const none = await timed(1000);                                  // exactly the deadline is past it
    expect([none.out.considered, none.out.more, none.out.ok]).toEqual([0, true, true]);
    const all = await timed(5000);
    expect([all.out.considered, 'more' in all.out]).toEqual([3, false]);
    // every file read before the deadline: nothing is left, so nothing "more"
    const done = await timed(1300);
    expect([done.out.considered, 'more' in done.out]).toEqual([3, false]);
    // a file the sweep would leave alone anyway does not make it "more"
    const left = await timed(1200, { world: { fileRows: [{ id: 1, inbox_external_id: 'id:N3', status: 'review', reason: 'no_stamp', attempts: 1, last_seen_at: hoursAgo(48) }] } });
    expect([left.out.considered, 'more' in left.out]).toEqual([2, false]);
  });

  test('without deadlineMs nothing is timed: the clock is never read, live or dry; a deadline that is not a number is none', async () => {
    const clock = jest.fn(() => 9e15);
    for (const dryRun of [true, false]) {
      const w = makeWorld({ tree, texts, clock });
      const out = await run(w, { dryRun });
      expect([out.considered, 'more' in out]).toEqual([3, false]);
    }
    for (const junk of [null, undefined, '1000', NaN, Infinity, {}]) {
      const w = makeWorld({ tree, texts, clock });
      expect((await run(w, { dryRun: true, deadlineMs: junk })).considered).toBe(3);
    }
    expect(clock).not.toHaveBeenCalled();
  });

  test('proposals read before the deadline are still finished', async () => {
    let t = 0;
    const w = makeWorld({ tree, texts, settings: AI_ON, nameDoc: () => answer(), clock: () => { const now = t; t += 100; return now; } });
    const out = await run(w, { dryRun: true, deadlineMs: 100 });
    expect(out.results).toHaveLength(1);
    expect(out.results[0]).toMatchObject({ reason: 'named_unfiled', proposedName: '99-012345-CH - 261124 - Order Granting Summary Disposition.pdf' });
    expect(out.more).toBe(true);
  });

  test('a file the sweep leaves alone is not "more"; a skip that is not a list of ids is ignored', async () => {
    const w = makeWorld({ tree, texts, fileRows: [{ id: 1, inbox_external_id: 'id:N3', status: 'review', reason: 'no_stamp', attempts: 1, last_seen_at: hoursAgo(48) }] });
    const out = await run(w, { dryRun: true, limit: 2 });
    expect([out.considered, 'more' in out]).toEqual([2, false]);
    for (const junk of ['id:N1', null, 7, { 0: 'id:N1' }, [null, 7, '', ['id:N1']]]) {
      expect((await page({ skip: junk })).out.considered).toBe(3);
    }
  });
});
