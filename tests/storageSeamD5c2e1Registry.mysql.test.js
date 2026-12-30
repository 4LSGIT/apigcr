// tests/storageSeamD5c2e1Registry.mysql.test.js
//
/**
 * storage-seam D5c-2e-1 on real MySQL — a row's logical place and a folder
 * read from the rows (documentService.moveRow / renameRow / listFolder), for
 * storage whose provider moves nothing and lists nothing.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (yc_storage_d5c2e1_test):
 * it drops and rebuilds `documents`, lifted from ref/database.sql with its key
 * block (tests/helpers/commsArchiveSchema.js; no triggers, no FK constraints).
 *
 * The real documentService on a real pool; rows are written by its own
 * upsertFromEntry. lib/domainEvents.emit is the one recorder.
 *
 * What it pins on the engine (a scripted query cannot):
 *   - moveRow / renameRow: the five place columns as STORED, what the
 *     statement leaves alone (status, the pending-delete stamp, the human
 *     columns, the provider's columns), the event's shape from a row the
 *     engine read back, the no-op, and a move on a transaction's connection
 *     that is rolled back (the row stands, the held event is never emitted);
 *   - nothing refuses two live rows at one path, and freeLogicalPath followed
 *     by moveRow is how a caller avoids it;
 *   - listFolder's LIKE: "%", "_" and "\" in a folder's name match only
 *     themselves; a folder whose name is the start of another's does not list
 *     it; an accented name and its unaccented twin are two folders (the
 *     column's own collation equates them); a path longer than the 191
 *     characters idx_docs_path_lower indexes is still matched exactly;
 *   - the status filter (deleted and missing out, a pending delete in), the
 *     source, the folder's letter case and a trailing "/";
 *   - the derived folders (GROUP BY under utf8mb4_bin), their display
 *     spelling, the order (folders, then name, then id), two rows at one path,
 *     LIMIT and `truncated`, and the recursive form;
 *   - a DATETIME read back as the ISO instant it was written from.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/storageSeamD5c2e1Registry.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2e1 npx jest tests/storageSeamD5c2e1Registry.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2e1_test npx jest tests/storageSeamD5c2e1Registry.mysql.test.js --runInBand
 */

'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('base64');

const mysql = require('mysql2/promise');
const crypto = require('crypto');

jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));

const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const domainEvents = require('../lib/domainEvents');
const documents = require('../services/documentService');

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[storageSeamD5c2e1Registry.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const TABLES = ['documents'];

const SRC = 'gcs';
const sha1 = (s) => crypto.createHash('sha1').update(s, 'utf8').digest('hex');

d('storage-seam D5c-2e-1 on real MySQL', () => {
  let db;
  let minted = 0;
  const q = async (sql, p) => (await db.query(sql, p))[0];
  const one = async (id) => (await q('SELECT * FROM documents WHERE id = ?', [id]))[0];

  /** A row at `path`, written the way every writer writes one. */
  async function put(path, over = {}) {
    const { source = SRC, ...rest } = over;
    const key = `doc/00000000-0000-4000-8000-${String(++minted).padStart(12, '0')}`;
    const { row } = await documents.upsertFromEntry(db, source, {
      '.tag': 'file', id: key, name: path.slice(path.lastIndexOf('/') + 1), path_display: path, path_lower: path.toLowerCase(),
      size: 100 + minted, rev: '17', content_hash: 'md5:abc', server_modified: '2026-12-30T10:11:12Z', mime: 'application/pdf', ...rest,
    }, { emit: false });
    return row;
  }
  const paths = (out) => out.entries.map((e) => `${e['.tag'] === 'folder' ? 'D' : 'F'} ${e.path_display}`);

  beforeAll(async () => {
    db = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    const [[mode]] = await db.query('SELECT @@sql_mode AS m');
    if (/STRICT_TRANS_TABLES|ONLY_FULL_GROUP_BY|NO_BACKSLASH_ESCAPES/.test(mode.m)) throw new Error(`relaxed sql_mode required, got ${mode.m}`);
    await build(db, TABLES);
  });
  afterAll(async () => {
    if (db) { await q('SET FOREIGN_KEY_CHECKS = 0'); for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); await db.end(); }
  });
  beforeEach(async () => {
    await q('TRUNCATE TABLE documents');
    domainEvents.emit.mockClear();
  });

  // ───────────────────────────────────────────────────────────
  // moveRow / renameRow
  // ───────────────────────────────────────────────────────────

  describe('moveRow', () => {
    test('the five place columns as stored — and every other column as it was', async () => {
      const row = await put('/Cases/Doe, Jane - k1/Notices/Old Name.PDF');
      await q("UPDATE documents SET title = 'T', doc_type = 'notice', tags = 'a,b', shared_link = 'https://l/1', status = 'missing', pending_delete_at = '2026-12-30 09:00:00' WHERE id = ?", [row.id]);
      const before = await one(row.id);

      const to = '/Cases/Roe, Rick - k2/Filed/New Name.docx';
      const out = await documents.moveRow(db, row.id, { path: to });
      const after = await one(row.id);

      expect(out).toEqual(after);
      expect(after).toMatchObject({ name: 'New Name.docx', path: to, path_lower: to.toLowerCase(), path_hash: sha1(to.toLowerCase()), ext: 'docx' });
      const { name, path, path_lower, path_hash, ext, updated_at, ...rest } = after;
      const { name: n0, path: p0, path_lower: l0, path_hash: h0, ext: e0, updated_at: u0, ...rest0 } = before;
      expect(rest).toEqual(rest0);
      expect(rest).toMatchObject({ source: SRC, external_id: row.external_id, status: 'missing', title: 'T', doc_type: 'notice', tags: 'a,b', shared_link: 'https://l/1', rev: '17', mime: 'application/pdf' });
      expect(rest.pending_delete_at).toEqual(new Date('2026-12-30T09:00:00Z'));
      expect([n0, p0, l0, h0, e0]).toEqual(['Old Name.PDF', '/Cases/Doe, Jane - k1/Notices/Old Name.PDF', '/cases/doe, jane - k1/notices/old name.pdf', sha1('/cases/doe, jane - k1/notices/old name.pdf'), 'pdf']);
    });

    test('the event, from the row the engine read back: document.updated, changes.path_lower and changes.name, via "move"', async () => {
      const row = await put('/Cases/Doe/Old.pdf');
      await documents.moveRow(db, row.id, { path: '/Cases/Roe/New.pdf' }, { eventSource: 'manual', actorUserId: 9 });
      expect(domainEvents.emit).toHaveBeenCalledTimes(1);
      expect(domainEvents.emit.mock.calls[0][0]).toBe(db);
      expect(domainEvents.emit.mock.calls[0][1]).toBe('document.updated');
      expect(domainEvents.emit.mock.calls[0][2]).toEqual({
        source: 'manual',
        actor: { user_id: 9 },
        data: { id: row.id, source: SRC, external_id: row.external_id, name: 'New.pdf', path: '/Cases/Roe/New.pdf', doc_type: null, tags: null, status: 'active' },
        changes: { path_lower: { from: '/cases/doe/old.pdf', to: '/cases/roe/new.pdf' }, name: { from: 'Old.pdf', to: 'New.pdf' } },
        extra: { updated_fields: ['path_lower', 'name'], via: 'move' },
      });
    });

    test('the same place again: nothing written (updated_at stands), nothing emitted', async () => {
      const row = await put('/Cases/Doe/Old.pdf');
      await q("UPDATE documents SET updated_at = '2020-01-01 00:00:00' WHERE id = ?", [row.id]);
      const out = await documents.moveRow(db, row.id, { path: '/Cases/Doe/Old.pdf' });
      expect(out.updated_at).toEqual(new Date('2020-01-01T00:00:00Z'));
      expect((await one(row.id)).updated_at).toEqual(new Date('2020-01-01T00:00:00Z'));
      expect(domainEvents.emit).not.toHaveBeenCalled();
    });

    test('a folder\'s letter case alone is stored (the column compares without case; the statement is still sent) and not announced', async () => {
      const row = await put('/Cases/Doe/Old.pdf');
      const out = await documents.moveRow(db, row.id, { path: '/CASES/Doe/Old.pdf' });
      const [[bin]] = await db.query('SELECT BINARY path = BINARY ? AS same FROM documents WHERE id = ?', ['/CASES/Doe/Old.pdf', row.id]);
      expect(out.path).toBe('/CASES/Doe/Old.pdf');
      expect(Number(bin.same)).toBe(1);
      expect(domainEvents.emit).not.toHaveBeenCalled();
    });

    test('a missing row is null', async () => {
      expect(await documents.moveRow(db, 999999, { path: '/Cases/Doe/x.pdf' })).toBeNull();
      expect(await q('SELECT COUNT(*) AS n FROM documents')).toEqual([{ n: 0 }]);
    });

    test('on a transaction\'s connection with `events`: rolled back, the row stands and the held event was never emitted; committed, the caller emits it on the pool', async () => {
      const row = await put('/Cases/Doe/Old.pdf');
      const conn = await db.getConnection();
      try {
        const held = [];
        await conn.beginTransaction();
        const inside = await documents.moveRow(conn, row.id, { path: '/Cases/Roe/New.pdf' }, { events: held });
        expect(inside.path).toBe('/Cases/Roe/New.pdf');
        await conn.rollback();
        expect(held).toHaveLength(1);
        expect(domainEvents.emit).not.toHaveBeenCalled();
        expect((await one(row.id)).path).toBe('/Cases/Doe/Old.pdf');

        const kept = [];
        await conn.beginTransaction();
        await documents.moveRow(conn, row.id, { path: '/Cases/Roe/New.pdf' }, { events: kept });
        await conn.commit();
        expect(domainEvents.emit).not.toHaveBeenCalled();
        for (const fire of kept) fire(db);
        expect(domainEvents.emit).toHaveBeenCalledTimes(1);
        expect(domainEvents.emit.mock.calls[0][0]).toBe(db);
        expect(domainEvents.emit.mock.calls[0][2].changes.path_lower).toEqual({ from: '/cases/doe/old.pdf', to: '/cases/roe/new.pdf' });
        expect((await one(row.id)).path).toBe('/Cases/Roe/New.pdf');
      } finally {
        conn.release();
      }
    });

    test('it looks for no row already there: two live rows at one path, and the engine refuses neither', async () => {
      const a = await put('/Cases/Doe/x.pdf');
      const b = await put('/Cases/Doe/y.pdf');
      await documents.moveRow(db, b.id, { path: '/Cases/Doe/x.pdf' });
      const rows = await q('SELECT id FROM documents WHERE path_hash = ? AND status = ? ORDER BY id', [sha1('/cases/doe/x.pdf'), 'active']);
      expect(rows.map((r) => r.id)).toEqual([a.id, b.id]);
    });

    test('freeLogicalPath first is the caller\'s rule: the taken name becomes "x (1).pdf", and the row\'s own key is not a collision with itself', async () => {
      await put('/Cases/Doe/x.pdf');
      const b = await put('/Inbox/x.pdf');
      const at = await documents.freeLogicalPath(db, SRC, '/Cases/Doe/x.pdf', 'x.pdf', { exceptExternalId: b.external_id });
      expect(at).toEqual({ path: '/Cases/Doe/x (1).pdf', name: 'x (1).pdf' });
      const moved = await documents.moveRow(db, b.id, at);
      expect(moved).toMatchObject({ path: '/Cases/Doe/x (1).pdf', name: 'x (1).pdf', path_hash: sha1('/cases/doe/x (1).pdf') });
      // the row asked again where it already is keeps its name
      expect(await documents.freeLogicalPath(db, SRC, moved.path, moved.name, { exceptExternalId: b.external_id })).toEqual({ path: moved.path, name: moved.name });
    });
  });

  describe('renameRow', () => {
    test('the name, both paths, the hash and the extension, in the row\'s own folder', async () => {
      const row = await put('/Cases/Doe, Jane - k1/Notices/Old Name.PDF');
      const out = await documents.renameRow(db, row.id, 'Order 50%_done.docx');
      const to = '/Cases/Doe, Jane - k1/Notices/Order 50%_done.docx';
      expect(await one(row.id)).toMatchObject({ name: 'Order 50%_done.docx', path: to, path_lower: to.toLowerCase(), path_hash: sha1(to.toLowerCase()), ext: 'docx' });
      expect(out.path).toBe(to);
      expect(domainEvents.emit.mock.calls[0][2]).toMatchObject({
        changes: { path_lower: { from: '/cases/doe, jane - k1/notices/old name.pdf', to: to.toLowerCase() }, name: { from: 'Old Name.PDF', to: 'Order 50%_done.docx' } },
        extra: { updated_fields: ['path_lower', 'name'], via: 'move' },
      });
    });

    test('a row stored with no path is refused and left as it was', async () => {
      const row = await put('/Cases/Doe/x.pdf');
      await q('UPDATE documents SET path = NULL, path_lower = NULL, path_hash = NULL WHERE id = ?', [row.id]);
      await expect(documents.renameRow(db, row.id, 'y.pdf')).rejects.toMatchObject({ code: 'DOC_PLACE_NO_PATH', status: 400 });
      expect(await one(row.id)).toMatchObject({ name: 'x.pdf', path: null });
    });

    test('a missing row is null', async () => {
      expect(await documents.renameRow(db, 999999, 'y.pdf')).toBeNull();
    });
  });

  // ───────────────────────────────────────────────────────────
  // listFolder
  // ───────────────────────────────────────────────────────────

  describe('listFolder', () => {
    test('direct files and derived folders, folders first, then name, then id — and the entry of each', async () => {
      const b = await put('/Cases/Doe/b.pdf');
      const a2 = await put('/Cases/Doe/a.pdf');
      const a1dup = await put('/Cases/Doe/a.pdf');           // two live rows at one path: both listed
      await put('/Cases/Doe/Court/Orders/deep.pdf');
      await put('/Cases/Doe/Court/c.pdf');
      await put('/Cases/Doe/Intake/i.pdf');
      await put('/Cases/Other/o.pdf');

      const out = await documents.listFolder(db, SRC, '/Cases/Doe');
      expect(out.truncated).toBe(false);
      expect(out.count).toBe(5);
      expect(out.entries).toEqual([
        { '.tag': 'folder', name: 'Court', path_display: '/Cases/Doe/Court', path_lower: '/cases/doe/court' },
        { '.tag': 'folder', name: 'Intake', path_display: '/Cases/Doe/Intake', path_lower: '/cases/doe/intake' },
        { '.tag': 'file', id: a2.external_id, name: 'a.pdf', path_display: '/Cases/Doe/a.pdf', path_lower: '/cases/doe/a.pdf', size: a2.size, server_modified: '2026-12-30T10:11:12Z', document_id: a2.id },
        { '.tag': 'file', id: a1dup.external_id, name: 'a.pdf', path_display: '/Cases/Doe/a.pdf', path_lower: '/cases/doe/a.pdf', size: a1dup.size, server_modified: '2026-12-30T10:11:12Z', document_id: a1dup.id },
        { '.tag': 'file', id: b.external_id, name: 'b.pdf', path_display: '/Cases/Doe/b.pdf', path_lower: '/cases/doe/b.pdf', size: b.size, server_modified: '2026-12-30T10:11:12Z', document_id: b.id },
      ]);
      expect(typeof out.entries[2].size).toBe('number');
      expect(a2.id).toBeLessThan(a1dup.id);
    });

    test('the folder is compared without letter case, a trailing "/" is ignored, and a folder that holds nothing is empty', async () => {
      await put('/Cases/Doe/a.pdf');
      const want = ['F /Cases/Doe/a.pdf'];
      expect(paths(await documents.listFolder(db, SRC, '/Cases/Doe'))).toEqual(want);
      expect(paths(await documents.listFolder(db, SRC, '/CASES/dOE'))).toEqual(want);
      expect(paths(await documents.listFolder(db, SRC, '/cases/doe///'))).toEqual(want);
      expect(await documents.listFolder(db, SRC, '/Cases/Nobody')).toEqual({ entries: [], count: 0, truncated: false });
      // the file is not a folder: listing its own path lists nothing
      expect((await documents.listFolder(db, SRC, '/Cases/Doe/a.pdf')).entries).toEqual([]);
    });

    test('a folder whose name is the START of another\'s does not list it', async () => {
      await put('/Cases/Doe/a.pdf');
      await put('/Cases/Doe, Jane/b.pdf');
      await put('/Cases/Doe2/c.pdf');
      expect(paths(await documents.listFolder(db, SRC, '/Cases/Doe'))).toEqual(['F /Cases/Doe/a.pdf']);
      expect(paths(await documents.listFolder(db, SRC, '/Cases'))).toEqual(['D /Cases/Doe', 'D /Cases/Doe, Jane', 'D /Cases/Doe2']);
    });

    test('"%", "_" and "\\" in a folder\'s name match only themselves', async () => {
      await put('/Cases/50%_Off/in.pdf');
      await put('/Cases/50%_Off/Sub/deep.pdf');
      await put('/Cases/50XYOff/wild.pdf');          // what an unescaped % and _ would also match
      await put('/Cases/50%aOff/under.pdf');         // what an unescaped _ would also match
      await put('/Cases/50abc_Off/pct.pdf');         // what an unescaped % would also match
      await put('/Cases/a\\b/slash.pdf');
      await put('/Cases/ab/noslash.pdf');
      await put('/Cases/a\\\\b/two.pdf');

      expect(paths(await documents.listFolder(db, SRC, '/Cases/50%_Off'))).toEqual(['D /Cases/50%_Off/Sub', 'F /Cases/50%_Off/in.pdf']);
      expect(paths(await documents.listFolder(db, SRC, '/Cases/50%_Off', { recursive: true }))).toEqual(['D /Cases/50%_Off/Sub', 'F /Cases/50%_Off/Sub/deep.pdf', 'F /Cases/50%_Off/in.pdf']);
      expect(paths(await documents.listFolder(db, SRC, '/Cases/a\\b'))).toEqual(['F /Cases/a\\b/slash.pdf']);
      expect(paths(await documents.listFolder(db, SRC, '/Cases/a\\b', { recursive: true }))).toEqual(['F /Cases/a\\b/slash.pdf']);
      // and a name inside the folder that holds them is not a wildcard for the "not deeper" test either
      await put('/Cases/50%_Off/x%y/z.pdf');
      expect(paths(await documents.listFolder(db, SRC, '/Cases/50%_Off'))).toEqual(['D /Cases/50%_Off/Sub', 'D /Cases/50%_Off/x%y', 'F /Cases/50%_Off/in.pdf']);
    });

    test('an accented name and its unaccented twin are two folders — the column\'s own collation says they are equal', async () => {
      await put('/Cases/José/a.pdf');
      await put('/Cases/Jose/b.pdf');
      await put('/Cases/Jose/Sub/c.pdf');
      await put('/Cases/José/Sub/d.pdf');
      // what the column alone would answer: both
      const loose = await q('SELECT COUNT(*) AS n FROM documents WHERE path_lower LIKE ?', ['/cases/jose/%']);
      expect(loose[0].n).toBe(4);

      expect(paths(await documents.listFolder(db, SRC, '/Cases/Jose'))).toEqual(['D /Cases/Jose/Sub', 'F /Cases/Jose/b.pdf']);
      expect(paths(await documents.listFolder(db, SRC, '/Cases/José'))).toEqual(['D /Cases/José/Sub', 'F /Cases/José/a.pdf']);
      expect(paths(await documents.listFolder(db, SRC, '/Cases/Jose', { recursive: true }))).toEqual(['D /Cases/Jose/Sub', 'F /Cases/Jose/b.pdf', 'F /Cases/Jose/Sub/c.pdf']);
      // derived: two folders, not one group
      expect(paths(await documents.listFolder(db, SRC, '/Cases'))).toEqual(['D /Cases/Jose', 'D /Cases/José']);
    });

    test('only this source, only status active: deleted and missing rows are out, a row waiting out a pending delete is in', async () => {
      const gone = await put('/Cases/Doe/deleted.pdf');
      const lost = await put('/Cases/Doe/missing.pdf');
      const pend = await put('/Cases/Doe/pending.pdf');
      await put('/Cases/Doe/kept.pdf');
      await put('/Cases/Doe/other-source.pdf', { source: 'dropbox' });
      const goneDeep = await put('/Cases/Doe/GoneFolder/x.pdf');
      await put('/Cases/Doe/OtherSourceFolder/x.pdf', { source: 'dropbox' });
      await q("UPDATE documents SET status = 'deleted' WHERE id IN (?, ?)", [gone.id, goneDeep.id]);
      await q("UPDATE documents SET status = 'missing' WHERE id = ?", [lost.id]);
      await q('UPDATE documents SET pending_delete_at = NOW() WHERE id = ?', [pend.id]);

      expect(paths(await documents.listFolder(db, SRC, '/Cases/Doe'))).toEqual(['F /Cases/Doe/kept.pdf', 'F /Cases/Doe/pending.pdf']);
      expect(paths(await documents.listFolder(db, SRC, '/Cases/Doe', { recursive: true }))).toEqual(['F /Cases/Doe/kept.pdf', 'F /Cases/Doe/pending.pdf']);
      expect(paths(await documents.listFolder(db, 'dropbox', '/Cases/Doe'))).toEqual(['D /Cases/Doe/OtherSourceFolder', 'F /Cases/Doe/other-source.pdf']);
    });

    test('a derived folder is ONE entry whatever its rows\' spelling, shown as the least in byte order; folders are ordered by their lower-case path', async () => {
      await put('/Cases/Doe/court/a.pdf');
      await put('/Cases/Doe/Court/b.pdf');
      await put('/Cases/Doe/COURT/Orders/c.pdf');
      await put('/Cases/Doe/Zed/z.pdf');
      await put('/Cases/Doe/alpha/a.pdf');
      expect((await documents.listFolder(db, SRC, '/Cases/Doe')).entries).toEqual([
        { '.tag': 'folder', name: 'alpha', path_display: '/Cases/Doe/alpha', path_lower: '/cases/doe/alpha' },
        { '.tag': 'folder', name: 'COURT', path_display: '/Cases/Doe/COURT', path_lower: '/cases/doe/court' },
        { '.tag': 'folder', name: 'Zed', path_display: '/Cases/Doe/Zed', path_lower: '/cases/doe/zed' },
      ]);
      expect(paths(await documents.listFolder(db, SRC, '/Cases/Doe', { recursive: true })).filter((p) => p.startsWith('D'))).toEqual([
        'D /Cases/Doe/alpha', 'D /Cases/Doe/COURT', 'D /Cases/Doe/COURT/Orders', 'D /Cases/Doe/Zed',
      ]);
    });

    test('recursive: every file below, by name then id, and every folder they pass through', async () => {
      const b = await put('/Cases/Doe/b.pdf');
      const deepA = await put('/Cases/Doe/Court/Orders/a.pdf');
      const topA = await put('/Cases/Doe/a.pdf');
      await put('/Cases/Other/o.pdf');
      const out = await documents.listFolder(db, SRC, '/Cases/Doe', { recursive: true });
      expect(paths(out)).toEqual(['D /Cases/Doe/Court', 'D /Cases/Doe/Court/Orders', 'F /Cases/Doe/Court/Orders/a.pdf', 'F /Cases/Doe/a.pdf', 'F /Cases/Doe/b.pdf']);
      expect(out.entries.slice(2).map((e) => e.document_id)).toEqual([deepA.id, topA.id, b.id]);
      expect(out).toMatchObject({ count: 5, truncated: false });
    });

    test('LIMIT on the engine: folders and files share it, and `truncated` is true only when something was left out', async () => {
      for (const n of ['a', 'b', 'c']) await put(`/Cases/Doe/${n}.pdf`);
      await put('/Cases/Doe/S1/x.pdf');
      await put('/Cases/Doe/S2/x.pdf');

      const all = await documents.listFolder(db, SRC, '/Cases/Doe', { limit: 5 });
      expect(paths(all)).toEqual(['D /Cases/Doe/S1', 'D /Cases/Doe/S2', 'F /Cases/Doe/a.pdf', 'F /Cases/Doe/b.pdf', 'F /Cases/Doe/c.pdf']);
      expect(all).toMatchObject({ count: 5, truncated: false });

      const four = await documents.listFolder(db, SRC, '/Cases/Doe', { limit: 4 });
      expect(paths(four)).toEqual(['D /Cases/Doe/S1', 'D /Cases/Doe/S2', 'F /Cases/Doe/a.pdf', 'F /Cases/Doe/b.pdf']);
      expect(four).toMatchObject({ count: 4, truncated: true });

      const two = await documents.listFolder(db, SRC, '/Cases/Doe', { limit: 2 });
      expect(paths(two)).toEqual(['D /Cases/Doe/S1', 'D /Cases/Doe/S2']);
      expect(two).toMatchObject({ count: 2, truncated: true });

      const one1 = await documents.listFolder(db, SRC, '/Cases/Doe', { limit: 1 });
      expect(paths(one1)).toEqual(['D /Cases/Doe/S1']);
      expect(one1).toMatchObject({ count: 1, truncated: true });

      const rec = await documents.listFolder(db, SRC, '/Cases/Doe', { recursive: true, limit: 3 });
      expect(rec.truncated).toBe(true);
      expect(rec.count).toBe(3);
      const recAll = await documents.listFolder(db, SRC, '/Cases/Doe', { recursive: true, limit: 7 });
      expect(recAll).toMatchObject({ count: 7, truncated: false });
    });

    test('a folder path longer than the 191 characters the index holds is still matched exactly', async () => {
      const long = `/Cases/${'x'.repeat(200)}`;
      const twin = `/Cases/${'x'.repeat(199)}y`;
      await put(`${long}/a.pdf`);
      await put(`${long}/Sub/b.pdf`);
      await put(`${twin}/c.pdf`);
      expect(paths(await documents.listFolder(db, SRC, long))).toEqual([`D ${long}/Sub`, `F ${long}/a.pdf`]);
      expect(paths(await documents.listFolder(db, SRC, twin))).toEqual([`F ${twin}/c.pdf`]);
    });

    test('a moved row is listed where it is now, and no longer where it was', async () => {
      const row = await put('/Inbox/x.pdf');
      await documents.moveRow(db, row.id, { path: '/Cases/Doe/Court/x.pdf' });
      expect((await documents.listFolder(db, SRC, '/Inbox')).entries).toEqual([]);
      expect(paths(await documents.listFolder(db, SRC, '/Cases/Doe'))).toEqual(['D /Cases/Doe/Court']);
      await documents.renameRow(db, row.id, 'y.pdf');
      expect(paths(await documents.listFolder(db, SRC, '/Cases/Doe/Court'))).toEqual(['F /Cases/Doe/Court/y.pdf']);
    });

    test('the root is refused', async () => {
      await expect(documents.listFolder(db, SRC, '/')).rejects.toMatchObject({ code: 'DOC_FOLDER_REQUIRED' });
    });
  });
});
