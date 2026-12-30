// tests/documentServicePlace.test.js
//
/**
 * services/documentService.js — moveRow, renameRow, listFolder
 * (storage-seam D5c-2e-1): a row's logical place, and a folder read from the
 * rows, for storage whose provider moves nothing and lists nothing.
 *
 * NO network, NO real DB. `db` is a stub that dispatches on SQL text and, for
 * the UPDATE, APPLIES the statement's own SET list to the row it holds — so a
 * column paired with the wrong parameter is seen in the row read back.
 * domainEvents.emit is patched on the cached module (documentService looks it
 * up at call time). What only an engine can answer — the LIKE escape, the
 * collations, GROUP BY, ORDER BY, LIMIT — is in
 * tests/storageSeamD5c2e1Registry.mysql.test.js.
 *
 * Run:
 *   npx jest tests/documentServicePlace.test.js
 */

'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('base64');

const crypto       = require('crypto');
const documentSvc  = require('../services/documentService');
const domainEvents = require('../lib/domainEvents');

const sha1 = (s) => crypto.createHash('sha1').update(String(s), 'utf8').digest('hex');

const realEmit = domainEvents.emit;
let emit;
beforeEach(() => { emit = jest.fn(() => Promise.resolve()); domainEvents.emit = emit; });
afterAll(() => { domainEvents.emit = realEmit; });

function docRow(over = {}) {
  const path = over.path === undefined ? '/Cases/Doe, Jane - k1/Notices/Old Name.PDF' : over.path;
  return {
    id: 7, source: 'gcs', external_id: 'doc/00000000-0000-4000-8000-000000000007',
    name: 'Old Name.PDF', path, path_lower: path == null ? null : path.toLowerCase(),
    path_hash: path == null ? null : sha1(path.toLowerCase()), ext: 'pdf',
    mime: 'application/pdf', size: 10, content_hash: 'md5:x', rev: '17', server_modified: new Date('2026-12-30T10:00:00Z'),
    shared_link: 'https://never/in-an-event', title: 'T', doc_type: 'notice', tags: 'a,b', ai_meta: null,
    status: 'active', pending_delete_at: null,
    ...over,
  };
}

/** One documents row (or none); `lists` are the answers to listFolder's statements, in order. */
function makeDb({ row = null, lists = [] } = {}) {
  const calls = [];
  let held = row ? { ...row } : null;
  let listAt = 0;
  return {
    calls,
    row: () => held,
    sqls: () => calls.map((c) => c.sql),
    query: async (sql, params = []) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({ sql: flat, params });
      if (flat === 'SELECT * FROM documents WHERE id = ?') {
        return [held && held.id === params[0] ? [{ ...held }] : []];
      }
      const up = /^UPDATE documents SET (.+) WHERE id = \?$/.exec(flat);
      if (up) {
        const cols = up[1].split(', ').map((c) => /^(\w+) = \?$/.exec(c)[1]);
        if (params.length !== cols.length + 1) throw new Error('stubDb: UPDATE parameter count');
        if (held && held.id === params[cols.length]) cols.forEach((c, i) => { held[c] = params[i]; });
        return [{ affectedRows: 1 }];
      }
      if (/^SELECT .* FROM documents WHERE source = \? AND status = 'active'/.test(flat)) {
        const out = lists[listAt] || [];
        listAt += 1;
        return [out];
      }
      throw new Error('stubDb: unhandled SQL: ' + flat);
    },
  };
}

async function refusal(fn) {
  try { await fn(); } catch (e) { return e; }
  throw new Error('expected a refusal');
}

// ─────────────────────────────────────────────────────────────
// moveRow
// ─────────────────────────────────────────────────────────────

describe('moveRow', () => {
  const TO = '/Cases/Roe, Rick - k2/Filed/New Name.docx';

  test('writes the five place columns by id — and nothing else — and answers the row as it is now', async () => {
    const db = makeDb({ row: docRow() });
    const row = await documentSvc.moveRow(db, 7, { path: TO });

    expect(db.sqls()).toEqual([
      'SELECT * FROM documents WHERE id = ?',
      'UPDATE documents SET name = ?, path = ?, path_lower = ?, path_hash = ?, ext = ? WHERE id = ?',
      'SELECT * FROM documents WHERE id = ?',
    ]);
    expect(db.calls[1].params).toEqual(['New Name.docx', TO, TO.toLowerCase(), sha1(TO.toLowerCase()), 'docx', 7]);
    expect(row).toEqual(docRow({ name: 'New Name.docx', path: TO, path_lower: TO.toLowerCase(), path_hash: sha1(TO.toLowerCase()), ext: 'docx' }));
  });

  test('the place columns are the UPSERT\'s: one entry through upsertFromEntry and the same place through moveRow reach SQL as the same five values', async () => {
    const up = { calls: [], query: async (sql, params) => { up.calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params }); return [[]]; } };
    await documentSvc.upsertFromEntry(up, 'gcs', { id: 'doc/k', name: 'Résumé — FINAL.TAR.GZ', path_display: '/A b/Résumé — FINAL.TAR.GZ', path_lower: '/a b/résumé — final.tar.gz' }, { emit: false });
    const insert = up.calls.find((c) => /^INSERT INTO documents/.test(c.sql));
    const db = makeDb({ row: docRow() });
    await documentSvc.moveRow(db, 7, { path: '/A b/Résumé — FINAL.TAR.GZ' });
    // INSERT: (source, external_id, name, path, path_lower, path_hash, ext, …)
    expect(db.calls[1].params.slice(0, 5)).toEqual(insert.params.slice(2, 7));
    expect(db.calls[1].params[4]).toBe('gz');
  });

  test('emits document.updated with the upsert\'s changes map, in its key order, and via "move"', async () => {
    const db = makeDb({ row: docRow() });
    const row = await documentSvc.moveRow(db, 7, { path: TO }, { eventSource: 'manual', actorUserId: 9 });

    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toBe(db);
    expect(emit.mock.calls[0][1]).toBe('document.updated');
    expect(emit.mock.calls[0][2]).toEqual({
      source: 'manual',
      actor: { user_id: 9 },
      data: { id: 7, source: 'gcs', external_id: row.external_id, name: 'New Name.docx', path: TO, doc_type: 'notice', tags: 'a,b', status: 'active' },
      changes: {
        path_lower: { from: '/cases/doe, jane - k1/notices/old name.pdf', to: TO.toLowerCase() },
        name:       { from: 'Old Name.PDF', to: 'New Name.docx' },
      },
      extra: { updated_fields: ['path_lower', 'name'], via: 'move' },
    });
    expect(Object.keys(emit.mock.calls[0][2].changes)).toEqual(['path_lower', 'name']);
  });

  test('a move that keeps the name announces path_lower alone; attribution is left out when none is given', async () => {
    const db = makeDb({ row: docRow() });
    await documentSvc.moveRow(db, 7, { path: '/Elsewhere/Old Name.PDF' });
    const payload = emit.mock.calls[0][2];
    expect(Object.keys(payload.changes)).toEqual(['path_lower']);
    expect(payload.extra.updated_fields).toEqual(['path_lower']);
    expect('source' in payload).toBe(false);
    expect('actor' in payload).toBe(false);
  });

  test('a name given is taken when it is the path\'s last part', async () => {
    const db = makeDb({ row: docRow() });
    const row = await documentSvc.moveRow(db, 7, { path: TO, name: 'New Name.docx' });
    expect(row.name).toBe('New Name.docx');
  });

  test('nothing changed: the row as it is, no UPDATE, no event', async () => {
    const db = makeDb({ row: docRow() });
    const row = await documentSvc.moveRow(db, 7, { path: docRow().path });
    expect(row).toEqual(docRow());
    expect(db.sqls()).toEqual(['SELECT * FROM documents WHERE id = ?']);
    expect(emit).not.toHaveBeenCalled();
  });

  test('a FOLDER\'s letter case alone: `path` is written, and nothing is announced (path_lower and name did not move)', async () => {
    const db = makeDb({ row: docRow() });
    const to = '/CASES/Doe, Jane - k1/Notices/Old Name.PDF';
    const row = await documentSvc.moveRow(db, 7, { path: to });
    expect(row.path).toBe(to);
    expect(row.path_lower).toBe(docRow().path_lower);
    expect(db.sqls()).toHaveLength(3);
    expect(emit).not.toHaveBeenCalled();
  });

  test.each([
    ['path_hash', { path_hash: null }],
    ['ext', { ext: null }],
    ['path_lower', { path_lower: null }],
  ])('a row whose %s is stale is written even when its path and name are already these', async (col, stale) => {
    const db = makeDb({ row: docRow(stale) });
    const row = await documentSvc.moveRow(db, 7, { path: docRow().path });
    expect(row[col]).toBe(docRow()[col]);
    expect(db.sqls()).toHaveLength(3);
  });

  test('a file with no extension has none', async () => {
    const db = makeDb({ row: docRow() });
    const row = await documentSvc.moveRow(db, 7, { path: '/Cases/README' });
    expect(row.ext).toBeNull();
    expect(row.name).toBe('README');
  });

  test('a path with no folder is a name at the top', async () => {
    const db = makeDb({ row: docRow() });
    const row = await documentSvc.moveRow(db, 7, { path: 'Loose.pdf' });
    expect(row).toMatchObject({ name: 'Loose.pdf', path: 'Loose.pdf', path_lower: 'loose.pdf', path_hash: sha1('loose.pdf') });
  });

  test('a missing row is null: nothing written, nothing emitted', async () => {
    const db = makeDb({ row: null });
    expect(await documentSvc.moveRow(db, 7, { path: TO })).toBeNull();
    expect(db.sqls()).toEqual(['SELECT * FROM documents WHERE id = ?']);
    expect(emit).not.toHaveBeenCalled();
  });

  test('status, the pending-delete stamp and the human columns are not in the statement', async () => {
    const db = makeDb({ row: docRow({ status: 'missing', pending_delete_at: new Date('2026-12-30T09:00:00Z') }) });
    const row = await documentSvc.moveRow(db, 7, { path: TO });
    expect(row.status).toBe('missing');
    expect(row.pending_delete_at).toEqual(new Date('2026-12-30T09:00:00Z'));
    expect(db.calls[1].sql).not.toMatch(/status|pending_delete_at|title|doc_type|tags|shared_link|mime|rev/);
  });

  test.each([
    ['no place at all', undefined, 'DOC_PLACE_PATH_REQUIRED'],
    ['no path', {}, 'DOC_PLACE_PATH_REQUIRED'],
    ['an empty path', { path: '' }, 'DOC_PLACE_PATH_REQUIRED'],
    ['a null path', { path: null }, 'DOC_PLACE_PATH_REQUIRED'],
    ['a path that is an array (a JSON body\'s)', { path: ['/a/b.pdf'] }, 'DOC_PLACE_PATH_REQUIRED'],
    ['a path that ends in "/"', { path: '/Cases/Folder/' }, 'DOC_PLACE_NAME_REQUIRED'],
    ['an empty name', { path: TO, name: '' }, 'DOC_PLACE_NAME_REQUIRED'],
    ['a null name', { path: TO, name: null }, 'DOC_PLACE_NAME_REQUIRED'],
    ['a name that is an array', { path: TO, name: ['New Name.docx'] }, 'DOC_PLACE_NAME_REQUIRED'],
    ['a name that is not the path\'s last part', { path: TO, name: 'Other.docx' }, 'DOC_PLACE_NAME_MISMATCH'],
    ['a name that differs from it in letter case', { path: TO, name: 'new name.docx' }, 'DOC_PLACE_NAME_MISMATCH'],
  ])('refused before anything is read: %s', async (label, place, code) => {
    const db = makeDb({ row: docRow() });
    const e = await refusal(() => documentSvc.moveRow(db, 7, place));
    expect(e.code).toBe(code);
    expect(e.status).toBe(400);
    expect(e.message).toMatch(/^documentService: /);
    expect(db.calls).toEqual([]);
    expect(emit).not.toHaveBeenCalled();
  });

  test('`events` (a list): nothing is emitted — the emission is held, and runs on the handle its caller gives it', async () => {
    const conn = makeDb({ row: docRow() });
    const pool = { name: 'pool' };
    const events = [];
    const row = await documentSvc.moveRow(conn, 7, { path: TO }, { events, eventSource: 'manual' });
    expect(row.path).toBe(TO);
    expect(emit).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    events[0](pool);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][0]).toBe(pool);
    expect(emit.mock.calls[0][1]).toBe('document.updated');
    expect(emit.mock.calls[0][2]).toMatchObject({ source: 'manual', extra: { via: 'move' }, changes: { name: { to: 'New Name.docx' } } });
  });

  test('`events` holds nothing for a move that announces nothing', async () => {
    const events = [];
    await documentSvc.moveRow(makeDb({ row: docRow() }), 7, { path: docRow().path }, { events });
    await documentSvc.moveRow(makeDb({ row: docRow() }), 7, { path: '/CASES/Doe, Jane - k1/Notices/Old Name.PDF' }, { events });
    expect(events).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────
// renameRow
// ─────────────────────────────────────────────────────────────

describe('renameRow', () => {
  test('keeps the row\'s own folder, in its own spelling, and changes the name, both paths, the hash and the extension', async () => {
    const db = makeDb({ row: docRow() });
    const to = '/Cases/Doe, Jane - k1/Notices/Order (signed).docx';
    const row = await documentSvc.renameRow(db, 7, 'Order (signed).docx', { actorUserId: 3 });
    expect(db.calls[1].params).toEqual(['Order (signed).docx', to, to.toLowerCase(), sha1(to.toLowerCase()), 'docx', 7]);
    expect(row).toMatchObject({ name: 'Order (signed).docx', path: to, ext: 'docx' });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][2]).toMatchObject({
      actor: { user_id: 3 },
      changes: { path_lower: { to: to.toLowerCase() }, name: { from: 'Old Name.PDF', to: 'Order (signed).docx' } },
      extra: { updated_fields: ['path_lower', 'name'], via: 'move' },
    });
  });

  test('a row at the top (no folder in its path) is renamed there', async () => {
    const db = makeDb({ row: docRow({ path: 'Old Name.PDF' }) });
    const row = await documentSvc.renameRow(db, 7, 'New.pdf');
    expect(row).toMatchObject({ name: 'New.pdf', path: 'New.pdf', path_lower: 'new.pdf' });
  });

  test('the same name: no UPDATE, no event', async () => {
    const db = makeDb({ row: docRow() });
    expect(await documentSvc.renameRow(db, 7, 'Old Name.PDF')).toEqual(docRow());
    expect(db.sqls()).toEqual(['SELECT * FROM documents WHERE id = ?']);
    expect(emit).not.toHaveBeenCalled();
  });

  test('a missing row is null', async () => {
    const db = makeDb({ row: null });
    expect(await documentSvc.renameRow(db, 7, 'New.pdf')).toBeNull();
    expect(db.sqls()).toEqual(['SELECT * FROM documents WHERE id = ?']);
  });

  test.each([
    ['an empty name', '', 'DOC_PLACE_NAME_REQUIRED'],
    ['no name', undefined, 'DOC_PLACE_NAME_REQUIRED'],
    ['a name that is an array', ['New.pdf'], 'DOC_PLACE_NAME_REQUIRED'],
    ['a name holding a "/" (that is a move)', 'Sub/New.pdf', 'DOC_PLACE_NAME_INVALID'],
  ])('refused before anything is read: %s', async (label, name, code) => {
    const db = makeDb({ row: docRow() });
    const e = await refusal(() => documentSvc.renameRow(db, 7, name));
    expect(e.code).toBe(code);
    expect(e.status).toBe(400);
    expect(db.calls).toEqual([]);
  });

  test.each([[null], ['']])('a row with no path (%p) has no folder to keep: refused, nothing written', async (path) => {
    const db = makeDb({ row: docRow({ path, path_lower: null, path_hash: null }) });
    const e = await refusal(() => documentSvc.renameRow(db, 7, 'New.pdf'));
    expect(e.code).toBe('DOC_PLACE_NO_PATH');
    expect(e.status).toBe(400);
    expect(db.sqls()).toEqual(['SELECT * FROM documents WHERE id = ?']);
    expect(emit).not.toHaveBeenCalled();
  });

  test('`events` holds the emission', async () => {
    const events = [];
    await documentSvc.renameRow(makeDb({ row: docRow() }), 7, 'New.pdf', { events });
    expect(emit).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────
// listFolder
// ─────────────────────────────────────────────────────────────

describe('listFolder', () => {
  const fileRow = (over = {}) => ({
    id: 11, external_id: 'doc/k11', name: 'b.pdf', path: '/Cases/Doe/b.pdf', path_lower: '/cases/doe/b.pdf',
    size: 120, server_modified: new Date('2026-12-30T10:11:12.000Z'), ...over,
  });

  test.each([[''], ['/'], ['////'], [null], [undefined], [['/Cases']], [7]])('the root or a non-string (%p) is refused, nothing read', async (folder) => {
    const db = makeDb();
    const e = await refusal(() => documentSvc.listFolder(db, 'gcs', folder));
    expect(e.code).toBe('DOC_FOLDER_REQUIRED');
    expect(e.status).toBe(400);
    expect(db.calls).toEqual([]);
  });

  test('not recursive: two statements — the derived folders, then the direct files — with the folder lower-cased, its trailing "/" dropped and % _ \\ escaped', async () => {
    const db = makeDb();
    await documentSvc.listFolder(db, 'gcs', '/Cases/50%_Off\\X//');
    const under = '/cases/50\\%\\_off\\\\x/%';
    expect(db.calls).toHaveLength(2);

    expect(db.calls[0].sql).toBe(
      "SELECT SUBSTRING_INDEX(path_lower COLLATE utf8mb4_bin, '/', ?) AS folder_lower, " +
      "SUBSTRING_INDEX(MIN(path COLLATE utf8mb4_bin), '/', ?) AS folder_path " +
      "FROM documents WHERE source = ? AND status = 'active' " +
      'AND path_lower LIKE ? AND path_lower COLLATE utf8mb4_bin LIKE ? ' +
      'GROUP BY folder_lower ORDER BY folder_lower ASC LIMIT ?');
    // "/cases/50%_off\x" is three segments with the leading empty one: a child folder is the first four
    expect(db.calls[0].params).toEqual([4, 4, 'gcs', under, under + '/%', 2001]);

    expect(db.calls[1].sql).toBe(
      'SELECT id, external_id, name, path, path_lower, size, server_modified FROM documents ' +
      "WHERE source = ? AND status = 'active' " +
      'AND path_lower LIKE ? AND path_lower COLLATE utf8mb4_bin LIKE ? ' +
      'AND path_lower COLLATE utf8mb4_bin NOT LIKE ? ' +
      'ORDER BY name ASC, id ASC LIMIT ?');
    expect(db.calls[1].params).toEqual(['gcs', under, under, under + '/%', 2001]);
  });

  test('a folder with no leading "/" counts its own segments', async () => {
    const db = makeDb();
    await documentSvc.listFolder(db, 'gcs', 'Inbox');
    expect(db.calls[0].params.slice(0, 2)).toEqual([2, 2]);
    expect(db.calls[0].params[3]).toBe('inbox/%');
  });

  test('the answer: folders first, then files, in the provider entry shape — a DATETIME as ISO, a size as a number, the row\'s id beside its key', async () => {
    const db = makeDb({ lists: [
      [{ folder_lower: '/cases/doe/court', folder_path: '/Cases/Doe/Court' }, { folder_lower: '/cases/doe/intake', folder_path: null }],
      [fileRow(), fileRow({ id: 12, external_id: 'doc/k12', name: 'c', path: '/Cases/Doe/c', path_lower: '/cases/doe/c', size: '4096', server_modified: null }),
        fileRow({ id: 13, external_id: 'doc/k13', size: null, server_modified: '2026-12-30 08:00:00' })],
    ] });
    const out = await documentSvc.listFolder(db, 'gcs', '/Cases/Doe');
    expect(out).toEqual({
      count: 5,
      truncated: false,
      entries: [
        { '.tag': 'folder', name: 'Court', path_display: '/Cases/Doe/Court', path_lower: '/cases/doe/court' },
        { '.tag': 'folder', name: 'intake', path_display: '/cases/doe/intake', path_lower: '/cases/doe/intake' },
        { '.tag': 'file', id: 'doc/k11', name: 'b.pdf', path_display: '/Cases/Doe/b.pdf', path_lower: '/cases/doe/b.pdf', size: 120, server_modified: '2026-12-30T10:11:12Z', document_id: 11 },
        { '.tag': 'file', id: 'doc/k12', name: 'c', path_display: '/Cases/Doe/c', path_lower: '/cases/doe/c', size: 4096, server_modified: null, document_id: 12 },
        { '.tag': 'file', id: 'doc/k13', name: 'b.pdf', path_display: '/Cases/Doe/b.pdf', path_lower: '/cases/doe/b.pdf', size: null, server_modified: '2026-12-30T08:00:00Z', document_id: 13 },
      ],
    });
  });

  test('a time that is no time is null, not "Invalid Date"', async () => {
    const db = makeDb({ lists: [[], [fileRow({ server_modified: 'not a time' })]] });
    const out = await documentSvc.listFolder(db, 'gcs', '/Cases/Doe');
    expect(out.entries[0].server_modified).toBeNull();
  });

  test('an empty folder is an empty answer', async () => {
    expect(await documentSvc.listFolder(makeDb(), 'gcs', '/Cases/Nobody')).toEqual({ entries: [], count: 0, truncated: false });
  });

  test.each([
    ['none', undefined, 2000],
    ['zero', 0, 2000],
    ['a negative', -5, 2000],
    ['not a number', 'many', 2000],
    ['a fraction', 2.9, 2],
    ['a string of digits', '25', 25],
    ['the ceiling', 10000, 10000],
    ['past the ceiling', 10001, 10000],
  ])('limit %s: the statements ask for one more than %p → %i', async (label, limit, max) => {
    const db = makeDb();
    await documentSvc.listFolder(db, 'gcs', '/Cases', { limit });
    expect(db.calls[0].params[5]).toBe(max + 1);
    expect(db.calls[1].params[4]).toBe(max + 1);
    expect(documentSvc.LIST_FOLDER_DEFAULT).toBe(2000);
    expect(documentSvc.LIST_FOLDER_MAX).toBe(10000);
  });

  test('the limit bounds folders and files TOGETHER: the files statement asks only for what the folders left, plus one', async () => {
    const folders = [{ folder_lower: '/c/a', folder_path: '/C/a' }, { folder_lower: '/c/b', folder_path: '/C/b' }];
    const db = makeDb({ lists: [folders, [fileRow({ id: 1 }), fileRow({ id: 2 })]] });
    const out = await documentSvc.listFolder(db, 'gcs', '/C', { limit: 3 });
    expect(db.calls[0].params[5]).toBe(4);
    expect(db.calls[1].params[4]).toBe(2);
    expect(out.count).toBe(3);
    expect(out.truncated).toBe(true);
    expect(out.entries.map((e) => e['.tag'])).toEqual(['folder', 'folder', 'file']);
    expect(out.entries[2].document_id).toBe(1);
  });

  test('exactly the limit is not truncated', async () => {
    const db = makeDb({ lists: [[{ folder_lower: '/c/a', folder_path: '/C/a' }], [fileRow({ id: 1 }), fileRow({ id: 2 })]] });
    const out = await documentSvc.listFolder(db, 'gcs', '/C', { limit: 3 });
    expect(out.count).toBe(3);
    expect(out.truncated).toBe(false);
  });

  test('folders alone at the limit still ask for the files (one of them proves the cut); folders past it do not', async () => {
    const f = (n) => ({ folder_lower: `/c/${n}`, folder_path: `/C/${n}` });
    const atLimit = makeDb({ lists: [[f(1), f(2)], [fileRow()]] });
    const cut = await documentSvc.listFolder(atLimit, 'gcs', '/C', { limit: 2 });
    expect(atLimit.calls).toHaveLength(2);
    expect(atLimit.calls[1].params[4]).toBe(1);
    expect(cut).toMatchObject({ count: 2, truncated: true });

    const past = makeDb({ lists: [[f(1), f(2), f(3)], [fileRow()]] });
    const out = await documentSvc.listFolder(past, 'gcs', '/C', { limit: 2 });
    expect(past.calls).toHaveLength(1);
    expect(out).toMatchObject({ count: 2, truncated: true });
    expect(out.entries.map((e) => e.name)).toEqual(['1', '2']);
  });

  test('recursive: ONE statement for every file below, and the folders are derived from those rows at every depth', async () => {
    const rows = [
      fileRow({ id: 1, name: 'a.pdf', path: '/Cases/Doe/Court/Orders/a.pdf', path_lower: '/cases/doe/court/orders/a.pdf' }),
      fileRow({ id: 2, name: 'b.pdf', path: '/Cases/Doe/b.pdf', path_lower: '/cases/doe/b.pdf' }),
      fileRow({ id: 3, name: 'c.pdf', path: '/Cases/Doe/court/c.pdf', path_lower: '/cases/doe/court/c.pdf' }),
      fileRow({ id: 4, name: 'd.pdf', path: null, path_lower: '/cases/doe/intake/d.pdf' }),
    ];
    const db = makeDb({ lists: [rows] });
    const out = await documentSvc.listFolder(db, 'gcs', '/Cases/Doe/', { recursive: true, limit: 50 });

    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toBe(
      'SELECT id, external_id, name, path, path_lower, size, server_modified FROM documents ' +
      "WHERE source = ? AND status = 'active' " +
      'AND path_lower LIKE ? AND path_lower COLLATE utf8mb4_bin LIKE ? ' +
      'ORDER BY name ASC, id ASC LIMIT ?');
    expect(db.calls[0].params).toEqual(['gcs', '/cases/doe/%', '/cases/doe/%', 51]);

    expect(out.truncated).toBe(false);
    expect(out.count).toBe(7);
    expect(out.entries.slice(0, 3)).toEqual([
      // two spellings of one folder are one folder, shown as the least in byte order ("Court" < "court")
      { '.tag': 'folder', name: 'Court', path_display: '/Cases/Doe/Court', path_lower: '/cases/doe/court' },
      { '.tag': 'folder', name: 'Orders', path_display: '/Cases/Doe/Court/Orders', path_lower: '/cases/doe/court/orders' },
      // a row with no display path lends its lower-case one
      { '.tag': 'folder', name: 'intake', path_display: '/cases/doe/intake', path_lower: '/cases/doe/intake' },
    ]);
    expect(out.entries.slice(3).map((e) => e.document_id)).toEqual([1, 2, 3, 4]);
    // the folder that was asked for is not one of its own entries
    expect(out.entries.some((e) => e.path_lower === '/cases/doe')).toBe(false);
  });

  test('recursive, the least spelling wins whichever row comes first', async () => {
    const rows = [
      fileRow({ id: 1, path: '/c/sub/a.pdf', path_lower: '/c/sub/a.pdf' }),
      fileRow({ id: 2, path: '/c/SUB/b.pdf', path_lower: '/c/sub/b.pdf' }),
    ];
    const out = await documentSvc.listFolder(makeDb({ lists: [rows] }), 'gcs', '/c', { recursive: true });
    expect(out.entries[0]).toEqual({ '.tag': 'folder', name: 'SUB', path_display: '/c/SUB', path_lower: '/c/sub' });
  });

  test('recursive, the derived folders are ordered by their lower-case path whatever order the rows came in', async () => {
    const rows = [
      fileRow({ id: 1, name: 'a.pdf', path: '/c/Zed/a.pdf', path_lower: '/c/zed/a.pdf' }),
      fileRow({ id: 2, name: 'b.pdf', path: '/c/Bee/Deep/b.pdf', path_lower: '/c/bee/deep/b.pdf' }),
    ];
    const out = await documentSvc.listFolder(makeDb({ lists: [rows] }), 'gcs', '/c', { recursive: true });
    expect(out.entries.filter((e) => e['.tag'] === 'folder').map((e) => e.path_lower)).toEqual(['/c/bee', '/c/bee/deep', '/c/zed']);
  });

  test('recursive, a display path that does not split as its lower-case one does is not trusted for a folder\'s spelling', async () => {
    const rows = [fileRow({ id: 1, path: '/Elsewhere/a.pdf', path_lower: '/c/sub/a.pdf' })];
    const out = await documentSvc.listFolder(makeDb({ lists: [rows] }), 'gcs', '/c', { recursive: true });
    expect(out.entries[0]).toEqual({ '.tag': 'folder', name: 'sub', path_display: '/c/sub', path_lower: '/c/sub' });
  });

  test('recursive past the limit: truncated, and the row that was only read to prove the cut lends no folder', async () => {
    const rows = [
      fileRow({ id: 1, path: '/c/a.pdf', path_lower: '/c/a.pdf' }),
      fileRow({ id: 2, path: '/c/b.pdf', path_lower: '/c/b.pdf' }),
      fileRow({ id: 3, path: '/c/Deep/c.pdf', path_lower: '/c/deep/c.pdf' }),
    ];
    const db = makeDb({ lists: [rows] });
    const out = await documentSvc.listFolder(db, 'gcs', '/c', { recursive: true, limit: 2 });
    expect(db.calls[0].params[3]).toBe(3);
    expect(out).toEqual({ count: 2, truncated: true, entries: [expect.objectContaining({ document_id: 1 }), expect.objectContaining({ document_id: 2 })] });
  });

  test('recursive is asked for by `true` and nothing else', async () => {
    const db = makeDb();
    await documentSvc.listFolder(db, 'gcs', '/c', {});
    expect(db.calls).toHaveLength(2);
  });

  test('the source is clamped like every other string that reaches SQL', async () => {
    const db = makeDb();
    await documentSvc.listFolder(db, 'x'.repeat(40), '/c', { recursive: true });
    expect(db.calls[0].params[0]).toBe('x'.repeat(20));
  });
});
