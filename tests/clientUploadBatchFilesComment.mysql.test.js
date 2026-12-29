// tests/clientUploadBatchFilesComment.mysql.test.js
//
/**
 * scripts/clientUploadBatchFilesComment.js (storage-seam D5c-2d): the one
 * comment it rewrites, `client_upload_batches.files`, on the REAL engine.
 *
 * Gated on YC_TEST_MYSQL_URL (tests/helpers/twinUrl.js: a *_test database, never
 * port 3306). Give it its OWN database (yc_storage_d5c2d_comment_test): it
 * drops and rebuilds `client_upload_batches` from ref/database.sql, with the
 * old comment, and drops it when done — the table
 * tests/storageSeamD5c2dClientUpload.mysql.test.js and
 * tests/clientUploadBatchService.mysql.test.js build too. Shown here and not
 * by a mock: CHECK writes nothing; --apply changes the comment and nothing
 * else the engine stores; a rerun has nothing to do; a hand-edited comment and
 * a column of another shape or collation are refused untouched; the CLI ends
 * on GO / NO-GO.
 * Ungated: the record in ref/migrations is the script's text, and
 * ref/database.sql carries the OLD comment or the NEW one, so CI is green
 * before and after the --apply.
 *
 * Run (three ways — the URL unset, a URL the gate refuses, the scratch server):
 *   npx jest tests/clientUploadBatchFilesComment.mysql.test.js
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2d_comment npx jest tests/clientUploadBatchFilesComment.mysql.test.js
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_storage_d5c2d_comment_test npx jest tests/clientUploadBatchFilesComment.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const script = require('../scripts/clientUploadBatchFilesComment');
const batches = require('../services/clientUploadBatchService');
const { schemaFor } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl, vettedUrl } = require('./helpers/twinUrl');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'clientUploadBatchFilesComment.js');
const [[NAME, DDL, , OLD, NEW]] = script.TARGETS;
// a stored value the comment must leave as it is: one plain entry, one registered by its key
const FILES_TEXT = JSON.stringify([{ name: 'a.pdf', item_id: null, item_name: null }, { name: 'b (1).pdf', item_id: null, item_name: null, key: 'doc/k1', source: 'gcs', placement: 'case', orig: 'b.pdf', document_id: 7 }]);
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[clientUploadBatchFilesComment.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the gated half is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

// twin: db-free — runs with no URL; it builds no connection
describe('the record and the text (ungated)', () => {
  test('ref/migrations holds exactly the script\'s one statement', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-29_client_upload_batches_files_comment.sql'), 'utf8');
    expect(sql).toContain(`ALTER TABLE \`client_upload_batches\` MODIFY COLUMN \`files\` ${DDL}\n  COMMENT '${NEW.replace(/'/g, "''")}';`);
    expect(sql.match(/ALTER TABLE/g)).toHaveLength(1);
    expect(script.TARGETS).toHaveLength(1);
    expect(NEW.length).toBeLessThanOrEqual(1024);
  });
  test('the new text keeps the old one whole and names every field the service stores for a keyed file', () => {
    expect(NEW.startsWith(`${OLD}. `)).toBe(true);
    const registered = batches._normFile({ name: 'a (1).pdf', key: 'doc/k', source: 'gcs', placement: 'unsorted', orig: 'a.pdf', document_id: 7 });
    const failed = batches._normFile({ name: 'a.pdf', key: 'doc/k', source: 'gcs', error: 'x', gone: true, transient: true });
    const fields = [...new Set([...Object.keys(registered), ...Object.keys(failed)])].filter((k) => !['name', 'item_id', 'item_name'].includes(k));
    expect(fields.sort()).toEqual(['document_id', 'error', 'gone', 'key', 'orig', 'placement', 'source', 'transient']);
    for (const f of fields) expect([f, new RegExp(`\\b${f}\\b`).test(NEW)]).toEqual([f, true]);
  });
  test('ref/database.sql carries the old comment or the new one, over the column the script restates', () => {
    const m = /CREATE TABLE `client_upload_batches`[\s\S]*?\n {2}`files` ([^\n]*?) COMMENT '((?:[^']|'')*)'/.exec(fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8'));
    // Once the script has run, SHOW CREATE spells the column's character set out too (the MODIFY named its
    // collation, and MySQL then prints both); the column is the same one either way.
    expect(m[1].replace(/^mediumtext CHARACTER SET utf8mb4 COLLATE /, 'mediumtext COLLATE ')).toBe(DDL);
    expect([OLD, NEW]).toContain(m[2].replace(/''/g, "'"));
  });
  test('the test-database override refuses anything that could be production', () => {
    for (const u of ['mysql://root@127.0.0.1:3306/x_test', 'mysql://root@127.0.0.1/x_test', 'mysql://root@10.0.0.5:3379/x_test', 'mysql://root@127.0.0.1:3379/prod', 'nonsense']) {
      expect(() => script.assertTestUrl(u)).toThrow(/local \*_test/);
    }
    expect(() => script.assertTestUrl('mysql://root@127.0.0.1:3379/x_test')).not.toThrow();
  });
  test('the arguments: nothing, --apply, --database <schema>; anything else is refused', () => {
    expect(script.parseArgs([])).toEqual({ apply: false, database: null });
    expect(script.parseArgs(['--apply'])).toEqual({ apply: true, database: null });
    expect(script.parseArgs(['--database', 'yc_t2', '--apply'])).toEqual({ apply: true, database: 'yc_t2' });
    for (const bad of [['--force'], ['--apply', '--apply'], ['--database'], ['--database', 'a;b'], ['--database', 'a', '--database', 'b'], ['x']]) {
      expect([bad, typeof script.parseArgs(bad).error]).toEqual([bad, 'string']);
    }
  });
});

maybe('scripts/clientUploadBatchFilesComment.js (real MySQL)', () => {
  jest.setTimeout(30_000);
  const mysql = require('mysql2/promise');
  let pool;
  const q = async (s, p) => (await pool.query(s, p))[0];
  const withConn = async (fn) => { const conn = await pool.getConnection(); try { return await fn(conn); } finally { conn.release(); } };
  const runIt = (apply) => withConn(async (conn) => { const lines = []; const r = await script.run(conn, { apply, log: (l) => lines.push(l) }); return { r, out: lines.join('\n') }; });
  const state = () => withConn(script.state);
  const comment = async () => (await state()).col.get(NAME).comment;

  beforeAll(() => { pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 3 }); });
  afterAll(async () => { if (pool) { try { await q('DROP TABLE IF EXISTS client_upload_batches'); } finally { await pool.end(); } } });
  beforeEach(async () => {
    await q('DROP TABLE IF EXISTS client_upload_batches');
    const { creates, alters } = schemaFor(['client_upload_batches']);
    for (const s of [...creates, ...alters]) await q(s);
    await q(`ALTER TABLE client_upload_batches MODIFY COLUMN \`${NAME}\` ${DDL} COMMENT ?`, [OLD]);
    await q(`INSERT INTO client_upload_batches (batch_key, source, case_id, files, file_count, opened_at, last_landed_at) VALUES
      ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'docreq', 'C1', ?, 1, UTC_TIMESTAMP(), UTC_TIMESTAMP()),
      ('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'portal', 'C2', '[]', 0, UTC_TIMESTAMP(), UTC_TIMESTAMP())`, [FILES_TEXT]);
  });

  test('CHECK writes nothing; --apply rewrites the one comment and nothing else; a rerun has nothing to do', async () => {
    const before = await state();
    const chk = await runIt(false);
    expect(chk.r).toEqual({ ok: true, changed: [] });
    expect(chk.out).toMatch(/GO — CHECK passed, nothing written\. --apply rewrites the comment of files .*Next: node scripts\/clientUploadBatchFilesComment\.js --apply$/);
    expect(await comment()).toBe(OLD);
    const app = await runIt(true);
    expect(app.r).toEqual({ ok: true, changed: ['files'] });
    const after = await state();
    expect(after.col.get(NAME).comment).toBe(NEW);
    expect([after.shape, after.keys, after.rows, after.otherComments]).toEqual([before.shape, before.keys, 2, before.otherComments]);
    expect((await q('SELECT files FROM client_upload_batches ORDER BY id')).map((r) => r.files)).toEqual([FILES_TEXT, '[]']);
    const again = await runIt(true);
    expect(again.r.changed).toEqual([]);
    expect(again.out).toMatch(/GO — the comment of client_upload_batches\.files already names the fields of a file registered by its key; nothing to do\.$/);
  });

  test('a hand-edited comment, a column of another shape or collation: refused, nothing written', async () => {
    await q(`ALTER TABLE client_upload_batches MODIFY COLUMN \`files\` ${DDL} COMMENT 'someone wrote this'`);
    await expect(runIt(true)).rejects.toThrow(/neither the old nor the new one/);
    expect(await comment()).toBe('someone wrote this');
    await q('ALTER TABLE client_upload_batches MODIFY COLUMN `files` longtext COLLATE utf8mb4_general_ci NOT NULL COMMENT ?', [OLD]);
    await expect(runIt(true)).rejects.toThrow(/expected mediumtext\|NO\|NULL/);
    expect(await comment()).toBe(OLD);
    await q('ALTER TABLE client_upload_batches MODIFY COLUMN `files` mediumtext COLLATE utf8mb4_bin NOT NULL COMMENT ?', [OLD]);
    await expect(runIt(true)).rejects.toThrow(/has collation utf8mb4_bin, expected utf8mb4_general_ci/);
    expect(await comment()).toBe(OLD);
  });

  test('its session waits 5 s for the lock, not the server\'s default', async () => {
    await withConn(async (conn) => {
      await conn.query('SET SESSION lock_wait_timeout = 31536000');
      await script.run(conn, { log: () => {} });
      const [[{ v }]] = await conn.query('SELECT @@SESSION.lock_wait_timeout AS v');
      expect(Number(v)).toBe(5);
    });
  });

  // These checks fire only when the engine did something other than asked: a
  // connection that rewrites the script's ALTER stands in for that.
  test.each([
    ['a changed shape', (sql) => sql.replace('utf8mb4_general_ci NOT NULL', 'utf8mb4_general_ci NULL'), /changed shape at files/],
    ['another column\'s comment', (sql) => `${sql}, MODIFY COLUMN \`file_count\` int unsigned NOT NULL DEFAULT '0' COMMENT 'moved'`, /a comment other than files's changed/],
    ['a comment that is not the new one', (sql, p) => { p[0] = 'not it'; return sql; }, /files comment is not the new one/],
  ])('after the ALTER, %s is caught', async (_label, bend, re) => {
    await withConn(async (conn) => {
      const bent = { query: (sql, p) => { if (!/^ALTER TABLE/.test(sql)) return conn.query(sql, p); const params = [...p]; const s = bend(sql, params); return conn.query(s, params); } };
      await expect(script.run(bent, { apply: true, log: () => {} })).rejects.toThrow(re);
    });
  });

  test('the CLI: CHECK and --apply end on one GO line; an unknown argument is a NO-GO', () => {
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, CLIENT_UPLOAD_FILES_COMMENT_TEST_DB_URL: vettedUrl(TWIN.config) }, encoding: 'utf8', timeout: 20_000 });
      return [r.status, r.stdout.trim().split('\n').pop()];
    };
    expect(cli()).toEqual([0, expect.stringMatching(/^GO — CHECK passed/)]);
    expect(cli('--apply')).toEqual([0, 'GO — the comment of client_upload_batches.files now names the fields of a file registered by its key; nothing else changed.']);
    expect(cli('--force')).toEqual([1, expect.stringMatching(/^NO-GO/)]);
    expect(cli('--database', 'x_test')).toEqual([1, expect.stringMatching(/^NO-GO/)]);   // the override's URL names the database
    expect(cli('--database', 'bad name')).toEqual([1, expect.stringMatching(/^NO-GO/)]);
  });
});
