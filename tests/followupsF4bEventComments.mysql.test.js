// tests/followupsF4bEventComments.mysql.test.js
//
/**
 * Follow-ups F4b — scripts/followupsF4bEventComments.js on the REAL engine: the two
 * `followup_events` comments F4b made incomplete (action, detail — the flagged action).
 *
 * Gated on YC_TEST_MYSQL_URL (a local *_test database, never port 3306); it drops and
 * rebuilds `followup_events` from ref/database.sql and resets the two comments to F4's
 * text first. Shown here and not by a mock: the MODIFY changes the comments and nothing
 * else the engine stores (shape, collation, position, keys, rows, the other comments);
 * CHECK writes nothing; a rerun has nothing to do; a hand-edited comment and a column of
 * another shape or collation are refused untouched; the CLI ends on GO / NO-GO.
 * Ungated: the record in ref/migrations matches the script's text; comments fit MySQL's
 * 1024-character limit; the action list names every EVENT_ACTIONS value F4b knew (frozen); the old texts
 * are F4's new ones (the script is the next step after F4's).
 *
 * Run: YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_f4_test npx jest tests/followupsF4bEventComments.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');
const script = require('../scripts/followupsF4bEventComments');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'followupsF4bEventComments.js');
const URL_ = process.env.YC_TEST_MYSQL_URL;
const local = (() => {
  try { const u = new URL(URL_); return /_test$/.test(u.pathname) && ['127.0.0.1', 'localhost'].includes(u.hostname) && Number(u.port || 3306) !== 3306; } catch (_) { return false; }
})();
const suite = URL_ && local ? describe : describe.skip;
jest.setTimeout(30_000);

describe('the record and the texts (ungated)', () => {
  test('ref/migrations holds exactly the script\'s two statements', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-10_followups_f4b_event_comments.sql'), 'utf8');
    for (const [name, ddl, , , c] of script.TARGETS) {
      expect(sql).toContain(`ALTER TABLE \`followup_events\` MODIFY COLUMN \`${name}\` ${ddl}\n  COMMENT '${c.replace(/'/g, "''")}';`);
    }
    expect(sql.match(/ALTER TABLE/g)).toHaveLength(2);
  });
  test('each new comment fits MySQL\'s 1024-character column comment', () => {
    for (const [, , , , c] of script.TARGETS) expect(c.length).toBeLessThanOrEqual(1024);
  });
  test('the action comment names every EVENT_ACTIONS value of F4b (T5\'s expired is in scripts/followupsT5ExpiryComments.js)', () => {
    const action = script.TARGETS.find((t) => t[0] === 'action')[4];
    const f4b = require('../services/followupSweepService').EVENT_ACTIONS.filter((a) => a !== 'expired');
    for (const a of f4b) expect(action).toMatch(new RegExp(`(^| )${a}( |$)`));
  });
  test('the old texts are F4\'s new ones, and only action / detail change', () => {
    const f4 = new Map(require('../scripts/followupsF4EventComments').TARGETS.map((x) => [x[0], x]));
    expect(script.TARGETS.map((x) => x[0])).toEqual(['action', 'detail']);
    for (const [name, ddl, short, oldC] of script.TARGETS) expect([ddl, short, oldC]).toEqual([f4.get(name)[1], f4.get(name)[2], f4.get(name)[4]]);
  });
  test('the old comments are the ones ref/database.sql carries today (or F4b\'s, once applied; or F3b\'s / T5\'s after it)', () => {
    const lines = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
    const later = new Map(require('../scripts/followupsF3bComments').TARGETS.filter((t) => t[0] === 'followup_events').map((t) => [t[1], t[5]]));
    const t5 = new Map(require('../scripts/followupsT5ExpiryComments').TARGETS.filter((t) => t[0] === 'followup_events').map((t) => [t[1], t[5]]));
    for (const [name, , , oldC, newC] of script.TARGETS) {
      const m = lines.match(new RegExp('CREATE TABLE `followup_events`[\\s\\S]*?\\n  `' + name + '` [^\\n]*COMMENT \'((?:[^\']|\'\')*)\''));
      expect([name, [oldC, newC, later.get(name), t5.get(name)].includes(m[1].replace(/''/g, "'"))]).toEqual([name, true]);
    }
  });
  test('the test-database override refuses anything that could be production', () => {
    for (const u of ['mysql://root@127.0.0.1:3306/x_test', 'mysql://root@db.example.com:3379/x_test', 'mysql://root@127.0.0.1:3379/prod', 'nope']) {
      expect(() => script.assertTestUrl(u)).toThrow(/local \*_test/);
    }
    expect(() => script.assertTestUrl('mysql://root@127.0.0.1:3379/x_test')).not.toThrow();
  });
});

suite('scripts/followupsF4bEventComments.js (real MySQL)', () => {
  let pool;
  const q = async (s, p) => (await pool.query(s, p))[0];
  const comments = async () => Object.fromEntries((await q(
    "SELECT COLUMN_NAME AS n, COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'followup_events'"))
    .map((r) => [r.n, r.c]));
  async function rebuild() {
    await q('DROP TABLE IF EXISTS followup_events');
    const { creates, alters } = schemaFor(['followup_events']);
    for (const s of [...creates, ...alters]) await q(s);
    for (const [name, ddl, , oldC] of script.TARGETS) await q(`ALTER TABLE followup_events MODIFY COLUMN \`${name}\` ${ddl} COMMENT ?`, [oldC]);
    await q("INSERT INTO followup_events (item_id, actor, action) VALUES (1, 'system', 'opened'), (1, 'user:5', 'flagged')");
  }
  const runIt = async (apply) => {
    const conn = await pool.getConnection(); const lines = [];
    try { return { r: await script.run(conn, { apply, log: (l) => lines.push(l) }), out: lines.join('\n') }; } finally { conn.release(); }
  };
  beforeAll(async () => {
    // The suite makes its own *_test database (as followupActions.mysql does), so a fresh server needs no setup.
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
    expect(chk.out).toMatch(/GO — CHECK passed, nothing written\. --apply rewrites the comment of action, detail/);
    expect(await comments()).toMatchObject(Object.fromEntries(script.TARGETS.map((t) => [t[0], t[3]])));
    const app = await runIt(true);
    expect(app.r).toEqual({ ok: true, changed: ['action', 'detail'] });
    expect(await comments()).toMatchObject(Object.fromEntries(script.TARGETS.map((t) => [t[0], t[4]])));
    const conn2 = await pool.getConnection();
    let after; try { after = await script.state(conn2); } finally { conn2.release(); }
    expect([after.shape, after.keys, after.rows, after.otherComments]).toEqual([before.shape, before.keys, before.rows, before.otherComments]);
    expect((await runIt(true)).out).toMatch(/GO — the comments of followup_events already describe F4b; nothing to do\./);
  });

  test('resumes: one comment already new, the rest rewritten', async () => {
    const [name, ddl, , , newC] = script.TARGETS[0];
    await q(`ALTER TABLE followup_events MODIFY COLUMN \`${name}\` ${ddl} COMMENT ?`, [newC]);
    expect((await runIt(true)).r.changed).toEqual(['detail']);
  });

  test('a hand-edited comment, or a column of another shape, is refused and nothing is written', async () => {
    await q("ALTER TABLE followup_events MODIFY COLUMN `detail` json DEFAULT NULL COMMENT 'someone wrote this'");
    await expect(runIt(true)).rejects.toThrow(/neither F4's nor F4b's/);
    expect((await comments()).action).toBe(script.TARGETS[0][3]);
    await rebuild();
    await q(`ALTER TABLE followup_events MODIFY COLUMN action varchar(30) NOT NULL COMMENT ?`, [script.TARGETS[0][3]]);
    await expect(runIt(true)).rejects.toThrow(/expected varchar\(24\)\|NO\|NULL/);
    expect((await comments()).detail).toBe(script.TARGETS[1][3]);
  });

  test('a column of another collation is refused before any write, and keeps its collation', async () => {
    await q('ALTER TABLE followup_events MODIFY COLUMN action varchar(24) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT ?', [script.TARGETS[0][3]]);
    await expect(runIt(true)).rejects.toThrow(/action has collation utf8mb4_bin, expected utf8mb4_general_ci/);
    expect(await comments()).toMatchObject({ action: script.TARGETS[0][3], detail: script.TARGETS[1][3] });
    expect((await q("SELECT COLLATION_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'followup_events' AND COLUMN_NAME = 'action'"))[0].c).toBe('utf8mb4_bin');
  });

  test('a missing target column is refused before any write', async () => {
    await q('ALTER TABLE followup_events DROP COLUMN detail');
    await expect(runIt(true)).rejects.toThrow(/has no detail column/);
    expect((await comments()).action).toBe(script.TARGETS[0][3]);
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
    ['a changed shape', (sql) => sql.replace('varchar(24)', 'varchar(25)'), /changed shape at action/],
    ['another column\'s comment', (sql) => `${sql}, MODIFY COLUMN \`at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'moved'`, /a comment other than action's changed/],
    ['a comment that is not the new one', (sql, p) => { p[0] = 'not it'; return sql; }, /action comment is not the new one/],
  ])('after the ALTER, %s is caught', async (_label, bend, re) => {
    const conn = await pool.getConnection();
    const real = conn.query.bind(conn);
    const bent = { query: (sql, p) => (/^ALTER TABLE `followup_events` MODIFY COLUMN `action`/.test(sql) ? real(bend(sql, p = [...p]), p) : real(sql, p)) };
    try {
      await expect(script.run(bent, { apply: true, log: () => {} })).rejects.toThrow(re);
    } finally { conn.release(); }
  });

  test('the CLI: CHECK and --apply end on one GO line; an unknown argument is a NO-GO', () => {
    const env = { ...process.env, FOLLOWUPS_F4_TEST_DB_URL: URL_ };
    const chk = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8', timeout: 20_000 });
    expect([chk.status, chk.stdout.trim().split('\n').pop()]).toEqual([0, expect.stringMatching(/^GO — CHECK passed/)]);
    const app = spawnSync(process.execPath, [SCRIPT, '--apply'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([app.status, app.stdout.trim().split('\n').pop()]).toEqual([0, expect.stringMatching(/^GO — the comments of action, detail now describe F4b/)]);
    const bad = spawnSync(process.execPath, [SCRIPT, '--force'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([bad.status, bad.stdout.trim().split('\n').pop()]).toEqual([1, expect.stringMatching(/^NO-GO/)]);
  });
});
