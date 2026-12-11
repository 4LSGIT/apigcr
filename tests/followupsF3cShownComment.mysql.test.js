// tests/followupsF3cShownComment.mysql.test.js
//
/**
 * Follow-ups F3c — scripts/followupsF3cShownComment.js on the REAL engine: the
 * followup_digests.shown comment gains open_folded (the folded Still-open items).
 *
 * Gated on YC_TEST_MYSQL_URL (a local *_test database, never port 3306); it drops and
 * rebuilds `followup_digests` from ref/database.sql and resets the comment to F3b's text
 * first. The MODIFY changes the comment and nothing else the engine stores; CHECK writes
 * nothing; a rerun has nothing to do; a comment still at F3's text (F3b not applied), a
 * hand-edited one and a column of another shape are refused before any write; the CLI ends
 * on GO / NO-GO. Ungated: the record matches the script; the 1024-character limit; the old
 * text is F3b's new one; ref/database.sql carries F3b's or F3c's text (or T5's, after scripts/followupsT5ExpiryComments.js).
 *
 * Run: YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_f3c_comment_test npx jest tests/followupsF3cShownComment.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');
const script = require('../scripts/followupsF3cShownComment');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'followupsF3cShownComment.js');
const URL_ = process.env.YC_TEST_MYSQL_URL;
const local = (() => {
  try { const u = new URL(URL_); return /_test$/.test(u.pathname) && ['127.0.0.1', 'localhost'].includes(u.hostname) && Number(u.port || 3306) !== 3306; } catch (_) { return false; }
})();
const suite = URL_ && local ? describe : describe.skip;
jest.setTimeout(30_000);
const [T] = script.TARGETS;
const F3B = require('../scripts/followupsF3bComments').TARGETS.find((t) => t[0] === 'followup_digests' && t[1] === 'shown');

describe('the record and the texts (ungated)', () => {
  test('ref/migrations holds exactly the script\'s statement', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-11_followups_f3c_shown_comment.sql'), 'utf8');
    expect(sql).toContain(`ALTER TABLE \`followup_digests\` MODIFY COLUMN \`shown\` ${T[2]}\n  COMMENT '${T[5].replace(/'/g, "''")}';`);
    expect(sql.match(/ALTER TABLE/g)).toHaveLength(1);
  });
  test('one target, shown; its old text, ddl and shape are F3b\'s; the new text names open_folded and fits 1024', () => {
    expect(script.TARGETS.map((t) => `${t[0]}.${t[1]}`)).toEqual(['followup_digests.shown']);
    expect([T[2], T[3], T[4]]).toEqual([F3B[2], F3B[3], F3B[5]]);
    expect(T[5]).toMatch(/open_folded: \{count, ids\}/);
    expect(T[5]).toMatch(/buttons \{"<item id>": cta_links\.id\}/);
    expect(T[5].length).toBeLessThanOrEqual(1024);
  });
  test('ref/database.sql carries F3b\'s text today (or F3c\'s, once applied; or T5\'s after it)', () => {
    const dump = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
    const m = dump.match(/CREATE TABLE `followup_digests`[\s\S]*?\n {2}`shown` [^\n]*COMMENT '((?:[^']|'')*)'/);
    const t5 = require('../scripts/followupsT5ExpiryComments').TARGETS.find((t) => t[0] === 'followup_digests' && t[1] === 'shown');
    expect([T[4], T[5], t5[5]]).toContain(m[1].replace(/''/g, "'"));
  });
  test('the test-database override refuses anything that could be production', () => {
    for (const u of ['mysql://root@127.0.0.1:3306/x_test', 'mysql://root@db.example.com:3379/x_test', 'mysql://root@127.0.0.1:3379/prod', 'nope']) {
      expect(() => script.assertTestUrl(u)).toThrow(/local \*_test/);
    }
    expect(() => script.assertTestUrl('mysql://root@127.0.0.1:3379/x_test')).not.toThrow();
  });
});

suite('scripts/followupsF3cShownComment.js (real MySQL)', () => {
  let pool;
  const q = async (s, p) => (await pool.query(s, p))[0];
  const comment = async () => (await q(
    "SELECT COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'followup_digests' AND COLUMN_NAME = 'shown'"))[0].c;
  async function rebuild() {
    await q('DROP TABLE IF EXISTS followup_digests');
    const { creates, alters } = schemaFor(['followup_digests']);
    for (const s of [...creates, ...alters]) await q(s);
    await q(`ALTER TABLE followup_digests MODIFY COLUMN shown ${T[2]} COMMENT ?`, [T[4]]);
    await q("INSERT INTO followup_digests (id, user_id, digest_date, state, claimed_at, shown) VALUES (1, 5, '2026-12-01', 'sent', '2026-12-01 13:00:00', JSON_OBJECT('open', JSON_ARRAY(1), 'open_folded', JSON_OBJECT('count', 1, 'ids', JSON_ARRAY(2))))");
  }
  const runIt = async (apply) => {
    const conn = await pool.getConnection(); const lines = [];
    try { return { r: await script.run(conn, { apply, log: (l) => lines.push(l) }), out: lines.join('\n') }; } finally { conn.release(); }
  };
  beforeAll(async () => {
    const u = new URL(URL_);
    const dbName = u.pathname.replace(/^\//, '');
    const root = await mysql.createConnection({ host: u.hostname, port: Number(u.port || 3306), user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password || '') });
    try { await root.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``); } finally { await root.end(); }
    pool = mysql.createPool({ uri: URL_, timezone: 'Z', connectionLimit: 3 });
  });
  afterAll(async () => { if (pool) await pool.end(); });
  beforeEach(rebuild);

  test('CHECK writes nothing; --apply rewrites the comment and nothing else; a rerun has nothing to do', async () => {
    const conn = await pool.getConnection();
    let before; try { before = await script.state(conn); } finally { conn.release(); }
    const chk = await runIt(false);
    expect(chk.r).toEqual({ ok: true, changed: [] });
    expect(chk.out).toMatch(/GO — CHECK passed, nothing written\. --apply rewrites the comment of followup_digests\.shown/);
    expect(await comment()).toBe(T[4]);
    expect((await runIt(true)).r).toEqual({ ok: true, changed: ['followup_digests.shown'] });
    expect(await comment()).toBe(T[5]);
    const conn2 = await pool.getConnection();
    let after; try { after = await script.state(conn2); } finally { conn2.release(); }
    const t = 'followup_digests';
    expect([after[t].shape, after[t].keys, after[t].rows, after[t].otherComments]).toEqual([before[t].shape, before[t].keys, before[t].rows, before[t].otherComments]);
    expect((await runIt(true)).out).toMatch(/GO — the comment already describes F3c; nothing to do\./);
  });

  test('a comment still at F3\'s text (F3b not applied), or hand-edited, is refused with the hint; a column of another shape too; nothing is written', async () => {
    await q(`ALTER TABLE followup_digests MODIFY COLUMN shown ${T[2]} COMMENT ?`, [F3B[4]]);
    await expect(runIt(true)).rejects.toThrow(/run scripts\/followupsF3bComments\.js --apply first/);
    expect(await comment()).toBe(F3B[4]);
    await q("ALTER TABLE followup_digests MODIFY COLUMN shown json DEFAULT NULL COMMENT 'someone wrote this'");
    await expect(runIt(true)).rejects.toThrow(/neither the old one nor F3c's/);
    await rebuild();
    await q('ALTER TABLE followup_digests MODIFY COLUMN shown text COMMENT ?', [T[4]]);
    await expect(runIt(true)).rejects.toThrow(/followup_digests\.shown is text\|YES\|NULL, expected json\|YES\|NULL/);
  });

  test('a missing column, or a missing table, is refused', async () => {
    await q('ALTER TABLE followup_digests DROP COLUMN shown');
    await expect(runIt(true)).rejects.toThrow(/followup_digests has no shown column/);
    await q('DROP TABLE followup_digests');
    await expect(runIt(true)).rejects.toThrow(/no followup_digests table here/);
  });

  test('the run sets a short lock wait on its own session', async () => {
    const conn = await pool.getConnection();
    try {
      await conn.query('SET SESSION lock_wait_timeout = 31536000');
      await script.run(conn, { apply: false, log: () => {} });
      const [[{ v }]] = await conn.query('SELECT @@SESSION.lock_wait_timeout AS v');
      expect(Number(v)).toBe(5);
    } finally { conn.release(); }
  });

  test.each([
    ['a changed shape', (sql) => `${sql}, MODIFY COLUMN \`error\` varchar(256) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL`, /followup_digests changed shape at shown/],
    ['another column\'s comment', (sql) => `${sql}, MODIFY COLUMN \`sent_at\` datetime DEFAULT NULL COMMENT 'moved'`, /a comment of followup_digests other than shown's changed/],
    ['a comment that is not the new one', (sql, p) => { p[0] = 'not it'; return sql; }, /followup_digests\.shown comment is not the new one/],
  ])('after the ALTER, %s is caught', async (_label, bend, re) => {
    const conn = await pool.getConnection();
    const real = conn.query.bind(conn);
    const bent = { query: (sql, p) => (/^ALTER TABLE `followup_digests` MODIFY COLUMN `shown`/.test(sql) ? real(bend(sql, p = [...p]), p) : real(sql, p)) };
    try {
      await expect(script.run(bent, { apply: true, log: () => {} })).rejects.toThrow(re);
    } finally { conn.release(); }
  });

  test('the CLI: CHECK and --apply end on one GO line; an unknown argument is a NO-GO', () => {
    const env = { ...process.env, FOLLOWUPS_F3C_TEST_DB_URL: URL_ };
    const chk = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8', timeout: 20_000 });
    expect([chk.status, chk.stdout.trim().split('\n').pop()]).toEqual([0, expect.stringMatching(/^GO — CHECK passed/)]);
    const app = spawnSync(process.execPath, [SCRIPT, '--apply'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([app.status, app.stdout.trim().split('\n').pop()]).toEqual([0, expect.stringMatching(/^GO — the comment of followup_digests\.shown now describes F3c/)]);
    const bad = spawnSync(process.execPath, [SCRIPT, '--force'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([bad.status, bad.stdout.trim().split('\n').pop()]).toEqual([1, expect.stringMatching(/^NO-GO/)]);
  });
});
