// tests/channelEveryoneComment.mysql.test.js
//
/**
 * scripts/channelEveryoneComment.js (Migadu-native E1a): the one comment it
 * rewrites, `channel_grants.user`, on the REAL engine.
 *
 * Gated on YC_TEST_MYSQL_URL (tests/helpers/twinUrl.js: a *_test database, never
 * port 3306); it drops and rebuilds `channel_grants` from ref/database.sql, with
 * the old comment, and drops it when done. Shown here and not by a mock: CHECK
 * writes nothing; --apply changes the comment and nothing else the engine
 * stores; a rerun has nothing to do; a hand-edited comment and a column of
 * another shape are refused untouched; the CLI ends on GO / NO-GO.
 * Ungated: the record in ref/migrations is the script's text, and
 * ref/database.sql carries the OLD comment or the NEW one, so CI is green
 * before and after the --apply.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest tests/channelEveryoneComment.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const script = require('../scripts/channelEveryoneComment');
const { EVERYONE } = require('../services/mailboxService');
const { schemaFor } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl, vettedUrl } = require('./helpers/twinUrl');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'channelEveryoneComment.js');
const [[NAME, DDL, , OLD, NEW]] = script.TARGETS;
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[channelEveryoneComment.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the gated half is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

// twin: db-free — runs with no URL; it builds no connection
describe('the record and the text (ungated)', () => {
  test('ref/migrations holds exactly the script\'s one statement', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-26_channel_grants_everyone_comment.sql'), 'utf8');
    expect(sql).toContain(`ALTER TABLE \`channel_grants\` MODIFY COLUMN \`user\` tinyint NOT NULL\n  COMMENT '${NEW.replace(/'/g, "''")}';`);
    expect(sql.match(/ALTER TABLE/g)).toHaveLength(1);
    expect(script.TARGETS).toHaveLength(1);
    expect(NEW.length).toBeLessThanOrEqual(1024);
  });
  test('the new text names the id the code uses', () => {
    expect(NEW).toContain(`or ${EVERYONE} = the grantee Everyone (all staff)`);
  });
  test('ref/database.sql carries the old comment or the new one, over the column the script restates', () => {
    const m = /CREATE TABLE `channel_grants`[\s\S]*?\n {2}`user` ([^\n]*?) COMMENT '((?:[^']|'')*)'/.exec(fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8'));
    expect(m[1]).toBe(DDL);
    expect([OLD, NEW]).toContain(m[2].replace(/''/g, "'"));
  });
  test('the test-database override refuses anything that could be production', () => {
    for (const u of ['mysql://root@127.0.0.1:3306/x_test', 'mysql://root@127.0.0.1/x_test', 'mysql://root@10.0.0.5:3379/x_test', 'mysql://root@127.0.0.1:3379/prod', 'nonsense']) {
      expect(() => script.assertTestUrl(u)).toThrow(/local \*_test/);
    }
    expect(() => script.assertTestUrl('mysql://root@127.0.0.1:3379/x_test')).not.toThrow();
  });
});

maybe('scripts/channelEveryoneComment.js (real MySQL)', () => {
  jest.setTimeout(30_000);
  const mysql = require('mysql2/promise');
  let pool;
  const q = async (s, p) => (await pool.query(s, p))[0];
  const withConn = async (fn) => { const conn = await pool.getConnection(); try { return await fn(conn); } finally { conn.release(); } };
  const runIt = (apply) => withConn(async (conn) => { const lines = []; const r = await script.run(conn, { apply, log: (l) => lines.push(l) }); return { r, out: lines.join('\n') }; });
  const state = () => withConn(script.state);
  const comment = async () => (await state()).col.get(NAME).comment;

  beforeAll(() => { pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 3 }); });
  afterAll(async () => { if (pool) { try { await q('DROP TABLE IF EXISTS channel_grants'); } finally { await pool.end(); } } });
  beforeEach(async () => {
    await q('DROP TABLE IF EXISTS channel_grants');
    const { creates, alters } = schemaFor(['channel_grants']);
    for (const s of [...creates, ...alters]) await q(s);
    await q(`ALTER TABLE channel_grants MODIFY COLUMN \`${NAME}\` ${DDL} COMMENT ?`, [OLD]);
    await q("INSERT INTO channel_grants (user, channel_type, channel_id, can_read, granted_by) VALUES (5, 'mailbox', 1, 1, 6), (-1, 'mailbox', 1, 1, 6)");
  });

  test('CHECK writes nothing; --apply rewrites the one comment and nothing else; a rerun has nothing to do', async () => {
    const before = await state();
    const chk = await runIt(false);
    expect(chk.r).toEqual({ ok: true, changed: [] });
    expect(chk.out).toMatch(/GO — CHECK passed, nothing written\. --apply rewrites the comment of user .*Next: node scripts\/channelEveryoneComment\.js --apply$/);
    expect(await comment()).toBe(OLD);
    const app = await runIt(true);
    expect(app.r).toEqual({ ok: true, changed: ['user'] });
    const after = await state();
    expect(after.col.get(NAME).comment).toBe(NEW);
    expect([after.shape, after.keys, after.rows, after.otherComments]).toEqual([before.shape, before.keys, 2, before.otherComments]);
    expect((await q('SELECT user FROM channel_grants ORDER BY id')).map((r) => r.user)).toEqual([5, -1]);
    const again = await runIt(true);
    expect(again.r.changed).toEqual([]);
    expect(again.out).toMatch(/GO — the comment of channel_grants\.user already says what -1 is; nothing to do\.$/);
  });

  test('a hand-edited comment, a column of another shape: refused, nothing written', async () => {
    await q("ALTER TABLE channel_grants MODIFY COLUMN `user` tinyint NOT NULL COMMENT 'someone wrote this'");
    await expect(runIt(true)).rejects.toThrow(/neither the old nor the new one/);
    expect(await comment()).toBe('someone wrote this');
    await q('ALTER TABLE channel_grants MODIFY COLUMN `user` int NOT NULL COMMENT ?', [OLD]);
    await expect(runIt(true)).rejects.toThrow(/expected tinyint\|NO\|NULL/);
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
    ['a changed shape', (sql) => sql.replace('tinyint NOT NULL', 'tinyint NULL'), /changed shape at user/],
    ['another column\'s comment', (sql) => `${sql}, MODIFY COLUMN \`can_read\` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'moved'`, /a comment other than user's changed/],
    ['a comment that is not the new one', (sql, p) => { p[0] = 'not it'; return sql; }, /user comment is not the new one/],
  ])('after the ALTER, %s is caught', async (_label, bend, re) => {
    await withConn(async (conn) => {
      const bent = { query: (sql, p) => { if (!/^ALTER TABLE/.test(sql)) return conn.query(sql, p); const params = [...p]; const s = bend(sql, params); return conn.query(s, params); } };
      await expect(script.run(bent, { apply: true, log: () => {} })).rejects.toThrow(re);
    });
  });

  test('the CLI: CHECK and --apply end on one GO line; an unknown argument is a NO-GO', () => {
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, CHANNEL_EVERYONE_TEST_DB_URL: vettedUrl(TWIN.config) }, encoding: 'utf8', timeout: 20_000 });
      return [r.status, r.stdout.trim().split('\n').pop()];
    };
    expect(cli()).toEqual([0, expect.stringMatching(/^GO — CHECK passed/)]);
    expect(cli('--apply')).toEqual([0, 'GO — the comment of channel_grants.user now says what -1 is; nothing else changed.']);
    expect(cli('--force')).toEqual([1, expect.stringMatching(/^NO-GO/)]);
  });
});
