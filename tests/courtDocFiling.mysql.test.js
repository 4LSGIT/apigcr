/**
 * tests/courtDocFiling.mysql.test.js
 *
 * services/courtDocFilingService.js on a real engine: every statement in its
 * SQL table runs here against the two tables as the migration creates them
 * (ref/migrations/2026-12-24_court_docs_tables.sql, read through
 * scripts/courtDocsS2Tables.js) and against email_log as ref/database.sql
 * declares it. tests/courtDocFilingService.test.js answers the same statements
 * from a JS fake, which proves the service's logic and nothing about the SQL:
 * the upserts (VALUES … AS new), the `status = 'moving'` guards, IN (?), the
 * notice predicates, the unique keys and the DATETIME that comes back as a Date.
 *
 * Storage is a fake (an in-memory folder tree); no network, no AI.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_courtdocs_test \
 *     npx jest tests/courtDocFiling.mysql.test.js --runInBand
 * Refuses port 3306 (production through the proxy) and any database whose
 * name does not end in _test. It builds the three tables it touches and drops
 * them first. All data is made up.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const svc = require('../services/courtDocFilingService');
const { createTableSql, TABLES } = require('../scripts/courtDocsS2Tables');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[courtDocFiling.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const INBOX = '/To Sort';
const CASE_DIR = '/Law/Cases/Roe - 99-40786';
const DOCKET_DIR = `${CASE_DIR}/Docket - Roe - 99-40786`;
const NOW = new Date('2026-12-24T15:00:00Z');

const stamp = (doc, page = 1, pages = 1, filed = '12/21/26') =>
  `99-40786-abc    Doc ${doc}    Filed ${filed}    Entered ${filed} 11:26:57    Page ${page} of ${pages}`;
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

/** The email_log CREATE TABLE and its ALTERs (keys, AUTO_INCREMENT), from the generated dump. */
function emailLogSql() {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const out = [];
  let cur = null;
  for (const line of lines) {
    if (cur == null) { if (/^(?:CREATE TABLE|ALTER TABLE) `email_log`[ (]*$/.test(line)) cur = [line]; continue; }
    cur.push(line);
    if (/;\s*$/.test(line)) { out.push(cur.join('\n').replace(/;\s*$/, '')); cur = null; }
  }
  return out;
}

function world(files) {
  // files: [{ id, name, text, hash }] in the inbox
  const where = new Map(files.map((f) => [f.id, `${INBOX}/${f.name}`]));
  const text = new Map(files.map((f) => [f.id, f.text]));
  const entry = (f) => ({
    '.tag': 'file', id: f.id, name: f.name, size: 100, content_hash: f.hash || `h-${f.id}`,
    server_modified: '2026-12-24T10:00:00Z', path_display: where.get(f.id), path_lower: where.get(f.id).toLowerCase(),
  });
  const meta = (id) => {
    const at = where.get(id);
    if (!at) throw new Error('path/not_found');
    return { '.tag': 'file', id, name: at.split('/').pop(), path_display: at, path_lower: at.toLowerCase() };
  };
  const moves = [];
  const storage = {
    joinPath: (base, ...segs) => [String(base).replace(/\/+$/, ''), ...segs].join('/'),
    async list(_db, dest) {
      if (dest.path === INBOX) return { entries: files.filter((f) => where.get(f.id).startsWith(`${INBOX}/`) && !where.get(f.id).slice(INBOX.length + 1).includes('/')).map(entry), truncated: false };
      if (dest.path === CASE_DIR) return { entries: [{ '.tag': 'folder', name: 'Docket - Roe - 99-40786', path_display: DOCKET_DIR }], truncated: false };
      if (dest.path === DOCKET_DIR) return { entries: [...where.values()].filter((p) => p.startsWith(`${DOCKET_DIR}/`)).map((p) => ({ '.tag': 'file', name: p.split('/').pop() })), truncated: false };
      throw new Error(`path/not_found ${dest.path}`);
    },
    async download(_db, id) { return { buffer: Buffer.from(text.get(id) || ''), metadata: null }; },
    async move(_db, id, toPath, opts) {
      moves.push({ id, toPath, opts });
      if (storage.failNextMove) { const m = storage.failNextMove; storage.failNextMove = null; if (m.applied) where.set(id, toPath); throw new Error(m.message); }
      where.set(id, toPath);
      return { metadata: meta(id) };
    },
    async ensureFolder() { return {}; },
    async stat(_db, id) { return meta(id); },
  };
  const registered = [];
  const deps = {
    storage,
    parsePdf: async (buffer) => {
      const t = buffer.toString();
      return { text: t, totalPages: (t.match(/Page \d+ of \d+/g) || []).length || 1 };
    },
    resolveCase: async (_db, docket) => (docket === '99-40786-abc' ? { found: true, case_id: 'C1' } : { found: false, case_id: null }),
    caseFolder: async () => ({ path: CASE_DIR }),
    register: async (_db, o) => { registered.push(o); return { ok: true }; },
    settings: { getSetting: async (_db, k) => ({ court_docs_inbox_path: INBOX, court_docs_filing_enabled: '1' }[k] ?? null) },
  };
  return { storage, deps, moves, registered, where };
}

d('court document filing on a real engine', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const live = (w, o = {}) => svc.sweep(pool, { dryRun: false, now: NOW, ...o }, w.deps);
  const addNotice = (id, doc, docketText, o = {}) => q(
    'INSERT INTO email_log (id, source, message_id, from_email, subject, body, processed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, 'twin', `m-${id}`, o.from || 'ecf@mieb.uscourts.gov', o.subject || 'Ch-7 99-40786-abc Sam Example', nef(doc, docketText), o.at || '2026-12-21 16:26:00'],
  );

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    for (const t of [...TABLES, 'email_log']) await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
    const create = createTableSql();
    for (const t of TABLES) await pool.query(create[t]);
    for (const s of emailLogSql()) await pool.query(s);
  }, 30000);

  beforeEach(async () => {
    for (const t of [...TABLES, 'email_log']) await pool.query(`DELETE FROM \`${t}\``);
  });

  afterAll(async () => { if (pool) await pool.end(); });

  test('a file is filed: the entry, the file row and the claim, with the title from the right notice only', async () => {
    await addNotice(1, 54, 'Notice of Hearing Filed by Debtor Sam Example (Roe, Pat)');
    await addNotice(2, 54, 'Wrong Sender Title', { from: 'someone@example.com' });                // not the court
    await addNotice(3, 54, 'Wrong Window Title', { at: '2026-06-01 12:00:00' });                  // months before the filing
    await addNotice(4, 55, 'Order Granting Motion');                                             // another entry of the same case
    const w = world([{ id: 'id:F1', name: 'show_temp.pdf', text: stamp(54) }]);
    const out = await live(w);

    const filedName = '99-40786 - 054 - Notice of Hearing.pdf';
    expect(out.results).toHaveLength(1);
    expect(out.results[0]).toMatchObject({ action: 'file', filedName, toPath: `${DOCKET_DIR}/${filedName}`, applied: true });
    expect(w.moves).toEqual([{ id: 'id:F1', toPath: `${DOCKET_DIR}/${filedName}`, opts: { autorename: false } }]);

    const [f] = await q('SELECT * FROM court_doc_files');
    expect(f).toMatchObject({
      inbox_external_id: 'id:F1', status: 'filed', reason: null, docket_key: '99-40786#54', case_id: 'C1',
      original_name: 'show_temp.pdf', from_path: `${INBOX}/show_temp.pdf`, to_path: `${DOCKET_DIR}/${filedName}`,
      filed_name: filedName, title: 'Notice of Hearing', title_source: 'rule', attempts: 1, content_hash: 'h-id:F1',
    });
    expect(f.filed_at).toBeInstanceOf(Date);
    expect(f.filed_at.toISOString()).toBe('2026-12-24T15:00:00.000Z');
    const [e] = await q('SELECT * FROM court_docket_entries');
    expect(e).toMatchObject({ docket_key: '99-40786#54', case_number: '99-40786', doc_no: 54, att_no: null, case_id: 'C1', notice_email_log_id: 1, file_id: f.id });
    expect(w.registered).toHaveLength(1);

    // a second sweep leaves the filed row alone (IN (?) over the real column, bin collation)
    const again = await live(world([{ id: 'id:F1', name: 'show_temp.pdf', text: stamp(54) }]));
    expect(again.considered).toBe(0);
  });

  test('the handle is case-sensitive: id:Fa and id:FA are two files, two rows', async () => {
    await addNotice(1, 54, 'Notice of Hearing');
    await addNotice(2, 55, 'Order Granting Motion');
    const w = world([{ id: 'id:Fa', name: 'a.pdf', text: stamp(54) }, { id: 'id:FA', name: 'b.pdf', text: stamp(55) }]);
    const out = await live(w);
    expect(out.counts).toEqual({ file: 2, duplicate: 0, review: 0 });
    expect(await q('SELECT inbox_external_id FROM court_doc_files ORDER BY id')).toEqual([{ inbox_external_id: 'id:Fa' }, { inbox_external_id: 'id:FA' }]);
  });

  test('a second copy: the same bytes go to Already filed, different bytes are key_taken, and the claim is not moved', async () => {
    await addNotice(1, 54, 'Notice of Hearing');
    await live(world([{ id: 'id:F1', name: 'one.pdf', text: stamp(54), hash: 'same' }]));
    const [first] = await q('SELECT id FROM court_doc_files');

    const w = world([{ id: 'id:F2', name: 'two.pdf', text: stamp(54), hash: 'same' }, { id: 'id:F3', name: 'three.pdf', text: stamp(54), hash: 'other' }]);
    const out = await live(w);
    expect(out.results.map((r) => [r.name, r.action, r.reason])).toEqual([['three.pdf', 'review', 'key_taken'], ['two.pdf', 'duplicate', 'already_filed']]);
    expect(w.moves).toEqual([{ id: 'id:F2', toPath: `${INBOX}/Already filed/two.pdf`, opts: { autorename: true } }]);
    const rows = await q('SELECT inbox_external_id, status, reason FROM court_doc_files ORDER BY inbox_external_id');
    expect(rows).toEqual([
      { inbox_external_id: 'id:F1', status: 'filed', reason: null },
      { inbox_external_id: 'id:F2', status: 'duplicate', reason: 'already_filed' },
      { inbox_external_id: 'id:F3', status: 'review', reason: 'key_taken' },
    ]);
    expect(await q('SELECT file_id FROM court_docket_entries')).toEqual([{ file_id: first.id }]);
  });

  test('a review row counts its attempts, and is retried by the clock the engine returns', async () => {
    const mk = () => world([{ id: 'id:F1', name: 'x.pdf', text: stamp(54) }]);   // no notice in email_log → no_notice
    expect((await live(mk())).results[0]).toMatchObject({ action: 'review', reason: 'no_notice' });
    expect((await live(mk(), { now: new Date(NOW.getTime() + 5 * 3600e3) })).considered).toBe(0);       // 5 h: not yet
    const third = await live(mk(), { now: new Date(NOW.getTime() + 7 * 3600e3) });
    expect(third.considered).toBe(1);
    const [row] = await q('SELECT status, reason, attempts, last_seen_at FROM court_doc_files');
    expect(row).toMatchObject({ status: 'review', reason: 'no_notice', attempts: 2 });
    expect(row.last_seen_at.toISOString()).toBe('2026-12-24T22:00:00.000Z');
    expect(await q('SELECT COUNT(*) n FROM court_docket_entries')).toEqual([{ n: 0 }]);

    // the notice arrives: the same row becomes the filed one
    await addNotice(1, 54, 'Notice of Hearing');
    const fourth = await live(mk(), { now: new Date(NOW.getTime() + 14 * 3600e3) });
    expect(fourth.results[0]).toMatchObject({ action: 'file' });
    expect(await q('SELECT status, reason, attempts FROM court_doc_files')).toEqual([{ status: 'filed', reason: null, attempts: 3 }]);
  });

  test('a move whose answer was lost: applied → filed at once; unknown → moving, settled by the next run', async () => {
    await addNotice(1, 54, 'Notice of Hearing');
    await addNotice(2, 55, 'Order Granting Motion');
    const w = world([{ id: 'id:F1', name: 'a.pdf', text: stamp(54) }]);
    w.storage.failNextMove = { applied: true, message: 'socket hang up' };
    expect((await live(w)).results[0]).toMatchObject({ action: 'file' });
    expect(await q('SELECT status FROM court_doc_files')).toEqual([{ status: 'filed' }]);

    // unknown: stat fails during the sweep, answers on the next one
    const w2 = world([{ id: 'id:F2', name: 'b.pdf', text: stamp(55) }]);
    w2.storage.failNextMove = { applied: true, message: 'socket hang up' };
    const realStat = w2.storage.stat;
    w2.storage.stat = async () => { throw new Error('too_many_requests'); };
    expect((await live(w2)).results[0]).toMatchObject({ action: 'review', reason: 'move_unconfirmed' });
    expect(await q("SELECT status FROM court_doc_files WHERE inbox_external_id = 'id:F2'")).toEqual([{ status: 'moving' }]);
    w2.storage.stat = realStat;
    const next = await live(w2);
    expect(next.reconciled).toEqual({ filed: 1, review: 0, left: 0 });
    const [f2] = await q("SELECT id, status, to_path FROM court_doc_files WHERE inbox_external_id = 'id:F2'");
    expect(f2).toMatchObject({ status: 'filed', to_path: `${DOCKET_DIR}/99-40786 - 055 - Order Granting Motion.pdf` });
    expect(await q("SELECT file_id FROM court_docket_entries WHERE docket_key = '99-40786#55'")).toEqual([{ file_id: f2.id }]);
  });

  test('a wildcard in a case number is text to the notice query, and one sweep at a time holds on a real lock', async () => {
    await addNotice(1, 54, 'Notice of Hearing', { subject: 'Ch-7 99-40786-abc Sam Example' });
    const [hit] = await pool.query(svc.SQL.notices, [svc.subjectLike('99-4%6'), '2026-12-01 00:00:00', '2026-12-31 23:59:59']);
    expect(hit).toEqual([]);
    const [ok] = await pool.query(svc.SQL.notices, [svc.subjectLike('99-40786'), '2026-12-01 00:00:00', '2026-12-31 23:59:59']);
    expect(ok.map((r) => r.id)).toEqual([1]);

    // hold the sweep inside its first listing, start a second one beside it
    const w = world([{ id: 'id:F1', name: 'a.pdf', text: stamp(54) }]);
    let release;
    const gate = new Promise((r) => { release = r; });
    const list = w.storage.list;
    let entered;
    const inside = new Promise((r) => { entered = r; });
    w.storage.list = async (...a) => { entered(); await gate; return list(...a); };
    const first = live(w);
    let timer;
    await Promise.race([inside, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('the first sweep never listed')), 5000); })]);
    clearTimeout(timer);
    expect(await live(world([]))).toEqual({ ok: true, skipped: 'busy' });
    release();
    expect((await first).counts.file).toBe(1);
    expect((await live(world([]))).ok).toBe(true);   // the lock was released
  });
});
