// tests/ctaTierComments.mysql.test.js
//
/**
 * CTA tier — scripts/ctaTierComments.js on the REAL engine: the two `cta_executions`
 * comments (plan_result, inputs) that said "readable via RO keys" until the CTA tables
 * joined the lib/sqlGuard SENSITIVE tier (2026-12-11).
 *
 * Gated on YC_TEST_MYSQL_URL (a local *_test database, never port 3306); it drops and
 * rebuilds `cta_executions` from ref/database.sql and resets the two comments to the old
 * text first. Shown here and not by a mock: the MODIFY changes the comments and nothing
 * else the engine stores (shape, collation, position, keys, rows, the other comments);
 * CHECK writes nothing; a rerun has nothing to do; a hand-edited comment and a column of
 * another shape or collation are refused untouched; the CLI ends on GO / NO-GO.
 * Ungated: the record in ref/migrations matches the script's text; comments fit MySQL's
 * 1024-character limit; the new texts no longer claim session-key access; and
 * ref/database.sql carries the OLD text or the NEW one — so CI is green both before and
 * after the --apply that follows the land (the dump is regenerated from the live DB).
 *
 * Run: YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_cta_tier_test npx jest tests/ctaTierComments.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');
const script = require('../scripts/ctaTierComments');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ctaTierComments.js');
const URL_ = process.env.YC_TEST_MYSQL_URL;
const local = (() => {
  try { const u = new URL(URL_); return /_test$/.test(u.pathname) && ['127.0.0.1', 'localhost'].includes(u.hostname) && Number(u.port || 3306) !== 3306; } catch (_) { return false; }
})();
const suite = URL_ && local ? describe : describe.skip;
jest.setTimeout(30_000);

describe('the record and the texts (ungated)', () => {
  test('ref/migrations holds exactly the script\'s two statements', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-11_cta_tier_comments.sql'), 'utf8');
    for (const [name, ddl, , , c] of script.TARGETS) {
      expect(sql).toContain(`ALTER TABLE \`cta_executions\` MODIFY COLUMN \`${name}\` ${ddl}\n  COMMENT '${c.replace(/'/g, "''")}';`);
    }
    expect(sql.match(/ALTER TABLE/g)).toHaveLength(2);
  });
  test('each new comment fits MySQL\'s 1024-character column comment', () => {
    for (const [, , , , c] of script.TARGETS) expect(c.length).toBeLessThanOrEqual(1024);
  });
  test('only plan_result / inputs change; the old texts claim RO access and the new ones name the scope instead', () => {
    expect(script.TARGETS.map((x) => x[0])).toEqual(['plan_result', 'inputs']);
    for (const [, , , oldC, newC] of script.TARGETS) {
      expect(oldC).toMatch(/readable via RO keys/);
      expect(newC).not.toMatch(/readable via RO keys/);
      expect(newC).toMatch(/SENSITIVE tier( like plan_result)?: a session key reads it only with sql\.ro\.sensitive/);
    }
  });
  test('the tier the new texts describe is the guard\'s', () => {
    const { SENSITIVE_TABLES } = require('../lib/sqlGuard');
    expect(SENSITIVE_TABLES).toEqual(expect.arrayContaining(['cta_links', 'cta_executions']));
  });
  test('ref/database.sql carries the old comment or the new one (before or after the --apply that follows the land)', () => {
    const lines = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
    for (const [name, ddl, , oldC, newC] of script.TARGETS) {
      const m = lines.match(new RegExp('CREATE TABLE `cta_executions`[\\s\\S]*?\\n  `' + name + '` ([^\\n]*?) COMMENT \'((?:[^\']|\'\')*)\''));
      expect(m).not.toBeNull();
      expect(m[1]).toBe(ddl);
      expect([oldC, newC]).toContain(m[2].replace(/''/g, "'"));
    }
  });
  test('no comment of cta_links claims session-key access (so the script leaves that table alone)', () => {
    const t = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8').match(/CREATE TABLE `cta_links` \([\s\S]*?\n\) ENGINE=[^\n]*/)[0];
    expect(t).not.toMatch(/RO key|readonly|read-only|session key/i);
  });
  test('the test-database override refuses anything that could be production', () => {
    for (const u of ['mysql://root@127.0.0.1:3306/x_test', 'mysql://root@127.0.0.1/x_test', 'mysql://root@10.0.0.5:3379/x_test', 'mysql://root@127.0.0.1:3379/prod', 'nonsense']) {
      expect(() => script.assertTestUrl(u)).toThrow(/local \*_test/);
    }
    expect(() => script.assertTestUrl('mysql://root@127.0.0.1:3379/x_test')).not.toThrow();
  });
});

suite('scripts/ctaTierComments.js (real MySQL)', () => {
  let pool;
  const q = async (s, p) => (await pool.query(s, p))[0];
  const comments = async () => Object.fromEntries((await q(
    "SELECT COLUMN_NAME AS n, COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cta_executions'"))
    .map((r) => [r.n, r.c]));
  async function rebuild() {
    await q('DROP TABLE IF EXISTS cta_executions');
    const { creates, alters } = schemaFor(['cta_executions']);
    for (const s of [...creates, ...alters]) await q(s);
    for (const [name, ddl, , oldC] of script.TARGETS) await q(`ALTER TABLE cta_executions MODIFY COLUMN \`${name}\` ${ddl} COMMENT ?`, [oldC]);
    await q("INSERT INTO cta_executions (id, cta_id, option_value, status, responded_via) VALUES (1, 1, 'yes', 'success', 'link'), (2, 1, 'no', 'failed', 'app')");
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

  test('CHECK writes nothing; --apply rewrites the two comments and nothing else; a rerun has nothing to do', async () => {
    const conn = await pool.getConnection();
    let before; try { before = await script.state(conn); } finally { conn.release(); }
    const chk = await runIt(false);
    expect(chk.r).toEqual({ ok: true, changed: [] });
    expect(chk.out).toMatch(/GO — CHECK passed, nothing written\. --apply rewrites the comment of plan_result, inputs/);
    expect(await comments()).toMatchObject(Object.fromEntries(script.TARGETS.map((t) => [t[0], t[3]])));
    const app = await runIt(true);
    expect(app.r).toEqual({ ok: true, changed: ['plan_result', 'inputs'] });
    expect(await comments()).toMatchObject(Object.fromEntries(script.TARGETS.map((t) => [t[0], t[4]])));
    const conn2 = await pool.getConnection();
    let after; try { after = await script.state(conn2); } finally { conn2.release(); }
    expect([after.shape, after.keys, after.rows, after.otherComments]).toEqual([before.shape, before.keys, before.rows, before.otherComments]);
    expect(after.rows).toBe(2);
    expect((await runIt(true)).out).toMatch(/GO — the comments of cta_executions already describe the sensitive tier; nothing to do\./);
  });

  test('resumes: one comment already new, the rest rewritten', async () => {
    const [name, ddl, , , newC] = script.TARGETS[0];
    await q(`ALTER TABLE cta_executions MODIFY COLUMN \`${name}\` ${ddl} COMMENT ?`, [newC]);
    expect((await runIt(true)).r.changed).toEqual(['inputs']);
  });

  test('a hand-edited comment, or a column of another shape, is refused and nothing is written', async () => {
    await q("ALTER TABLE cta_executions MODIFY COLUMN `inputs` json DEFAULT NULL COMMENT 'someone wrote this'");
    await expect(runIt(true)).rejects.toThrow(/neither the old nor the new one/);
    expect((await comments()).plan_result).toBe(script.TARGETS[0][3]);
    await rebuild();
    await q('ALTER TABLE cta_executions MODIFY COLUMN plan_result json NOT NULL COMMENT ?', [script.TARGETS[0][3]]);
    await expect(runIt(true)).rejects.toThrow(/expected json\|YES\|NULL/);
    expect((await comments()).inputs).toBe(script.TARGETS[1][3]);
  });

  test('a column with a collation where the definition has none is refused (json carries none)', async () => {
    const conn = await pool.getConnection();
    try {
      const st = await script.state(conn);
      expect(script.pending(st)).toEqual(['plan_result', 'inputs']);   // the real state passes
      st.col.set('inputs', { ...st.col.get('inputs'), collation: 'utf8mb4_bin' });
      expect(() => script.pending(st)).toThrow(/inputs has collation utf8mb4_bin, expected null/);
    } finally { conn.release(); }
  });

  test('a missing target column is refused before any write', async () => {
    await q('ALTER TABLE cta_executions DROP COLUMN inputs');
    await expect(runIt(true)).rejects.toThrow(/has no inputs column/);
    expect((await comments()).plan_result).toBe(script.TARGETS[0][3]);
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

  // The after-ALTER checks fire only when the engine did something other than
  // asked: a connection that rewrites the script's ALTER stands in for that.
  test.each([
    ['a changed shape', (sql) => sql.replace('json DEFAULT NULL', 'json NOT NULL'), /changed shape at plan_result/],
    ['another column\'s comment', (sql) => `${sql}, MODIFY COLUMN \`option_value\` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL COMMENT 'moved'`, /a comment other than plan_result's changed/],
    ['a comment that is not the new one', (sql, p) => { p[0] = 'not it'; return sql; }, /plan_result comment is not the new one/],
  ])('after the ALTER, %s is caught', async (_label, bend, re) => {
    const conn = await pool.getConnection();
    const real = conn.query.bind(conn);
    const bent = { query: (sql, p) => (/^ALTER TABLE `cta_executions` MODIFY COLUMN `plan_result`/.test(sql) ? real(bend(sql, p = [...p]), p) : real(sql, p)) };
    try {
      await expect(script.run(bent, { apply: true, log: () => {} })).rejects.toThrow(re);
    } finally { conn.release(); }
  });

  test('the CLI: CHECK and --apply end on one GO line; an unknown argument is a NO-GO', () => {
    const env = { ...process.env, CTA_TIER_TEST_DB_URL: URL_ };
    const chk = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8', timeout: 20_000 });
    expect([chk.status, chk.stdout.trim().split('\n').pop()]).toEqual([0, expect.stringMatching(/^GO — CHECK passed/)]);
    const app = spawnSync(process.execPath, [SCRIPT, '--apply'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([app.status, app.stdout.trim().split('\n').pop()]).toEqual([0, expect.stringMatching(/^GO — the comments of plan_result, inputs now describe the sensitive tier/)]);
    const bad = spawnSync(process.execPath, [SCRIPT, '--force'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([bad.status, bad.stdout.trim().split('\n').pop()]).toEqual([1, expect.stringMatching(/^NO-GO/)]);
  });
});
