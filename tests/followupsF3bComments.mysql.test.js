// tests/followupsF3bComments.mysql.test.js
//
/**
 * Follow-ups F3b — scripts/followupsF3bComments.js on the REAL engine: the three column
 * comments F3b made incomplete (followup_digests.shown, followup_events.actor / detail).
 *
 * Gated on YC_TEST_MYSQL_URL (a local *_test database, never port 3306); it drops and
 * rebuilds `followup_digests` and `followup_events` from ref/database.sql and resets the
 * three comments to their old text first. Shown here and not by a mock: the MODIFY changes
 * the comments and nothing else the engine stores (shape, collation, position, keys, rows,
 * the other comments); CHECK writes nothing; a rerun has nothing to do; a hand-edited
 * comment and a column of another shape or collation are refused before any write; the CLI
 * ends on GO / NO-GO. Ungated: the record in ref/migrations matches the script's text;
 * comments fit MySQL's 1024-character limit; the detail comment's old text is F4b's new one
 * (the script runs after F4b's); the old texts are what ref/database.sql carries.
 *
 * Run: YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_f3b_comments_test npx jest tests/followupsF3bComments.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');
const script = require('../scripts/followupsF3bComments');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'followupsF3bComments.js');
const URL_ = process.env.YC_TEST_MYSQL_URL;
const local = (() => {
  try { const u = new URL(URL_); return /_test$/.test(u.pathname) && ['127.0.0.1', 'localhost'].includes(u.hostname) && Number(u.port || 3306) !== 3306; } catch (_) { return false; }
})();
const suite = URL_ && local ? describe : describe.skip;
jest.setTimeout(30_000);
const T = (table, name) => script.TARGETS.find((t) => t[0] === table && t[1] === name);

describe('the record and the texts (ungated)', () => {
  test('ref/migrations holds exactly the script\'s three statements', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-10_followups_f3b_comments.sql'), 'utf8');
    for (const [table, name, ddl, , , c] of script.TARGETS) {
      expect(sql).toContain(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${name}\` ${ddl}\n  COMMENT '${c.replace(/'/g, "''")}';`);
    }
    expect(sql.match(/ALTER TABLE/g)).toHaveLength(3);
  });
  test('each new comment fits MySQL\'s 1024-character column comment', () => {
    for (const t of script.TARGETS) expect(t[5].length).toBeLessThanOrEqual(1024);
  });
  test('the targets: shown, actor, detail; the detail text is F4b\'s new one, its shape F4b\'s', () => {
    expect(script.TARGETS.map((t) => `${t[0]}.${t[1]}`)).toEqual(['followup_digests.shown', 'followup_events.actor', 'followup_events.detail']);
    const f4b = require('../scripts/followupsF4bEventComments').TARGETS.find((x) => x[0] === 'detail');
    const d = T('followup_events', 'detail');
    expect([d[2], d[3], d[4]]).toEqual([f4b[1], f4b[2], f4b[4]]);
  });
  test('the new texts say what F3b built', () => {
    expect(T('followup_digests', 'shown')[5]).toMatch(/buttons \{"<item id>": cta_links\.id\}/);
    expect(T('followup_digests', 'shown')[5]).toMatch(/before the send/);
    expect(T('followup_events', 'actor')[5]).toMatch(/cta \(a digest button, F3b/);
    expect(T('followup_events', 'actor')[5]).not.toMatch(/F6/);
    expect(T('followup_events', 'detail')[5]).toMatch(/\{for_user, digest_id, via: 'digest'\}/);
  });
  test('the old comments are the ones ref/database.sql carries today (detail: F4\'s until F4b is applied; or the new, once applied; shown: or F3c\'s after it; or T5\'s after it)', () => {
    const dump = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
    const f4bDetailOld = require('../scripts/followupsF4bEventComments').TARGETS.find((x) => x[0] === 'detail')[3];
    const f3cShownNew = require('../scripts/followupsF3cShownComment').TARGETS[0][5];
    const t5 = require('../scripts/followupsT5ExpiryComments').TARGETS;
    for (const [table, name, , , oldC, newC] of script.TARGETS) {
      const m = dump.match(new RegExp('CREATE TABLE `' + table + '`[\\s\\S]*?\\n  `' + name + '` [^\\n]*COMMENT \'((?:[^\']|\'\')*)\''));
      const later = t5.find((t) => t[0] === table && t[1] === name);
      const ok = [oldC, newC].concat(name === 'detail' ? [f4bDetailOld] : [], name === 'shown' ? [f3cShownNew] : [], later ? [later[5]] : []);
      expect([name, ok.includes(m[1].replace(/''/g, "'"))]).toEqual([name, true]);
    }
  });
  test('the test-database override refuses anything that could be production', () => {
    for (const u of ['mysql://root@127.0.0.1:3306/x_test', 'mysql://root@db.example.com:3379/x_test', 'mysql://root@127.0.0.1:3379/prod', 'nope']) {
      expect(() => script.assertTestUrl(u)).toThrow(/local \*_test/);
    }
    expect(() => script.assertTestUrl('mysql://root@127.0.0.1:3379/x_test')).not.toThrow();
  });
});

suite('scripts/followupsF3bComments.js (real MySQL)', () => {
  let pool;
  const q = async (s, p) => (await pool.query(s, p))[0];
  const comments = async () => Object.fromEntries((await q(
    "SELECT TABLE_NAME AS t, COLUMN_NAME AS n, COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('followup_digests', 'followup_events')"))
    .map((r) => [`${r.t}.${r.n}`, r.c]));
  const olds = () => Object.fromEntries(script.TARGETS.map((t) => [`${t[0]}.${t[1]}`, t[4]]));
  async function rebuild() {
    await q('DROP TABLE IF EXISTS followup_digests');
    await q('DROP TABLE IF EXISTS followup_events');
    const { creates, alters } = schemaFor(['followup_digests', 'followup_events']);
    for (const s of [...creates, ...alters]) await q(s);
    for (const [table, name, ddl, , oldC] of script.TARGETS) await q(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${name}\` ${ddl} COMMENT ?`, [oldC]);
    await q("INSERT INTO followup_events (item_id, actor, action) VALUES (1, 'system', 'opened'), (1, 'cta', 'done')");
    await q("INSERT INTO followup_digests (id, user_id, digest_date, state, claimed_at, shown) VALUES (1, 5, '2026-12-01', 'sent', '2026-12-01 13:00:00', JSON_OBJECT('open', JSON_ARRAY(1), 'buttons', JSON_OBJECT('1', 9)))");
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

  test('CHECK writes nothing; --apply rewrites the three comments and nothing else; a rerun has nothing to do', async () => {
    const conn = await pool.getConnection();
    let before; try { before = await script.state(conn); } finally { conn.release(); }
    const chk = await runIt(false);
    expect(chk.r).toEqual({ ok: true, changed: [] });
    expect(chk.out).toMatch(/GO — CHECK passed, nothing written\. --apply rewrites the comment of followup_digests\.shown, followup_events\.actor, followup_events\.detail/);
    expect(await comments()).toMatchObject(olds());
    const app = await runIt(true);
    expect(app.r).toEqual({ ok: true, changed: ['followup_digests.shown', 'followup_events.actor', 'followup_events.detail'] });
    expect(await comments()).toMatchObject(Object.fromEntries(script.TARGETS.map((t) => [`${t[0]}.${t[1]}`, t[5]])));
    const conn2 = await pool.getConnection();
    let after; try { after = await script.state(conn2); } finally { conn2.release(); }
    for (const t of ['followup_digests', 'followup_events']) {
      expect([t, after[t].shape, after[t].keys, after[t].rows, after[t].otherComments])
        .toEqual([t, before[t].shape, before[t].keys, before[t].rows, before[t].otherComments]);
    }
    expect((await runIt(true)).out).toMatch(/GO — the comments already describe F3b; nothing to do\./);
  });

  test('resumes: one comment already new, the rest rewritten', async () => {
    const [table, name, ddl, , , newC] = T('followup_events', 'actor');
    await q(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${name}\` ${ddl} COMMENT ?`, [newC]);
    expect((await runIt(true)).r.changed).toEqual(['followup_digests.shown', 'followup_events.detail']);
  });

  test('a detail comment that is still F4\'s (F4b not applied) is refused with the hint, and nothing is written', async () => {
    const f4bOld = require('../scripts/followupsF4bEventComments').TARGETS.find((x) => x[0] === 'detail')[3];
    await q('ALTER TABLE followup_events MODIFY COLUMN `detail` json DEFAULT NULL COMMENT ?', [f4bOld]);
    await expect(runIt(true)).rejects.toThrow(/run scripts\/followupsF4bEventComments\.js --apply first/);
    expect(await comments()).toMatchObject({ 'followup_digests.shown': olds()['followup_digests.shown'], 'followup_events.actor': olds()['followup_events.actor'] });
  });

  test('a hand-edited comment, or a column of another shape, is refused and nothing is written', async () => {
    await q("ALTER TABLE followup_events MODIFY COLUMN `detail` json DEFAULT NULL COMMENT 'someone wrote this'");
    await expect(runIt(true)).rejects.toThrow(/followup_events\.detail has a comment that is neither the old one nor F3b's/);
    expect((await comments())['followup_digests.shown']).toBe(olds()['followup_digests.shown']);
    await rebuild();
    await q('ALTER TABLE followup_digests MODIFY COLUMN shown text COMMENT ?', [olds()['followup_digests.shown']]);
    await expect(runIt(true)).rejects.toThrow(/followup_digests\.shown is text\|YES\|NULL, expected json\|YES\|NULL/);
    expect((await comments())['followup_events.actor']).toBe(olds()['followup_events.actor']);
  });

  test('a column of another collation is refused before any write, and keeps its collation', async () => {
    await q('ALTER TABLE followup_events MODIFY COLUMN actor varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT ?', [olds()['followup_events.actor']]);
    await expect(runIt(true)).rejects.toThrow(/followup_events\.actor has collation utf8mb4_bin, expected utf8mb4_general_ci/);
    expect(await comments()).toMatchObject(olds());
    expect((await q("SELECT COLLATION_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'followup_events' AND COLUMN_NAME = 'actor'"))[0].c).toBe('utf8mb4_bin');
  });

  test('a missing target column, or a missing table, is refused before any write', async () => {
    await q('ALTER TABLE followup_events DROP COLUMN detail');
    await expect(runIt(true)).rejects.toThrow(/followup_events has no detail column/);
    expect((await comments())['followup_digests.shown']).toBe(olds()['followup_digests.shown']);
    await rebuild();
    await q('DROP TABLE followup_events');
    await expect(runIt(true)).rejects.toThrow(/no followup_events table here/);
    expect((await comments())['followup_digests.shown']).toBe(olds()['followup_digests.shown']);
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
    ['a changed shape', (sql) => sql.replace('varchar(16)', 'varchar(17)'), /followup_events changed shape at actor/],
    ['another column\'s comment', (sql) => `${sql}, MODIFY COLUMN \`at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'moved'`, /a comment of followup_events other than actor's changed/],
    ['a comment that is not the new one', (sql, p) => { p[0] = 'not it'; return sql; }, /followup_events\.actor comment is not the new one/],
  ])('after the ALTER, %s is caught', async (_label, bend, re) => {
    const conn = await pool.getConnection();
    const real = conn.query.bind(conn);
    const bent = { query: (sql, p) => (/^ALTER TABLE `followup_events` MODIFY COLUMN `actor`/.test(sql) ? real(bend(sql, p = [...p]), p) : real(sql, p)) };
    try {
      await expect(script.run(bent, { apply: true, log: () => {} })).rejects.toThrow(re);
    } finally { conn.release(); }
  });

  test('the CLI: CHECK and --apply end on one GO line; an unknown argument is a NO-GO', () => {
    const env = { ...process.env, FOLLOWUPS_F3B_TEST_DB_URL: URL_ };
    const chk = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8', timeout: 20_000 });
    expect([chk.status, chk.stdout.trim().split('\n').pop()]).toEqual([0, expect.stringMatching(/^GO — CHECK passed/)]);
    const app = spawnSync(process.execPath, [SCRIPT, '--apply'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([app.status, app.stdout.trim().split('\n').pop()]).toEqual([0, expect.stringMatching(/^GO — the comments of followup_digests\.shown, followup_events\.actor, followup_events\.detail now describe F3b/)]);
    const bad = spawnSync(process.execPath, [SCRIPT, '--force'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([bad.status, bad.stdout.trim().split('\n').pop()]).toEqual([1, expect.stringMatching(/^NO-GO/)]);
  });
});
