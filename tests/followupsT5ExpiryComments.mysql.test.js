// tests/followupsT5ExpiryComments.mysql.test.js
//
/**
 * Follow-ups T5 part 2 — scripts/followupsT5ExpiryComments.js on the REAL engine: the four
 * column comments expiry made incomplete (followup_items.close_reason, followup_events.action /
 * detail — the expired close and its event; followup_digests.shown — the digest's expired line).
 *
 * Gated on YC_TEST_MYSQL_URL (a local *_test database, never port 3306); it drops and rebuilds
 * `followup_items`, `followup_events` and `followup_digests` from ref/database.sql and resets the four comments to
 * their old text first. Shown here and not by a mock: the MODIFY changes the comments and nothing
 * else the engine stores (shape, collation, position, keys, rows, the other comments); CHECK
 * writes nothing; a rerun has nothing to do; a hand-edited comment and a column of another shape
 * or collation are refused before any write; the CLI ends on GO / NO-GO.
 * Ungated: the record in ref/migrations matches the script's text; comments fit MySQL's
 * 1024-character limit; the old texts are F1's / F4b's / F3b's / F3c's new ones; the action comment names
 * every EVENT_ACTIONS value and the close_reason comment every CLOSE_REASONS value; ref/database.sql
 * carries the old text or the new (CI is green before and after the --apply).
 *
 * Run: YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_t5_comments_test npx jest tests/followupsT5ExpiryComments.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');
const script = require('../scripts/followupsT5ExpiryComments');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'followupsT5ExpiryComments.js');
const URL_ = process.env.YC_TEST_MYSQL_URL;
const local = (() => {
  try { const u = new URL(URL_); return /_test$/.test(u.pathname) && ['127.0.0.1', 'localhost'].includes(u.hostname) && Number(u.port || 3306) !== 3306; } catch (_) { return false; }
})();
const suite = URL_ && local ? describe : describe.skip;
jest.setTimeout(30_000);
const T = (table, name) => script.TARGETS.find((t) => t[0] === table && t[1] === name);
const LABELS = ['followup_items.close_reason', 'followup_events.action', 'followup_events.detail', 'followup_digests.shown'];
const TABLES = ['followup_items', 'followup_events', 'followup_digests'];

describe('the record and the texts (ungated)', () => {
  test('ref/migrations holds exactly the script\'s four statements', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-11_followups_t5_expiry_comments.sql'), 'utf8');
    for (const [table, name, ddl, , , c] of script.TARGETS) {
      expect(sql).toContain(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${name}\` ${ddl}\n  COMMENT '${c.replace(/'/g, "''")}';`);
    }
    expect(sql.match(/ALTER TABLE/g)).toHaveLength(4);
  });
  test('each new comment fits MySQL\'s 1024-character column comment', () => {
    for (const t of script.TARGETS) expect(t[5].length).toBeLessThanOrEqual(1024);
  });
  test('the targets, and the old texts are the newest ones: action F4b\'s, detail F3b\'s, shown F3c\'s', () => {
    expect(script.TARGETS.map((t) => `${t[0]}.${t[1]}`)).toEqual(LABELS);
    const f4b = require('../scripts/followupsF4bEventComments').TARGETS.find((x) => x[0] === 'action');
    const a = T('followup_events', 'action');
    expect([a[2], a[3], a[4]]).toEqual([f4b[1], f4b[2], f4b[4]]);
    const f3b = require('../scripts/followupsF3bComments').TARGETS.find((x) => x[0] === 'followup_events' && x[1] === 'detail');
    const d = T('followup_events', 'detail');
    expect([d[2], d[3], d[4]]).toEqual([f3b[2], f3b[3], f3b[5]]);
    const f3c = require('../scripts/followupsF3cShownComment').TARGETS[0];
    const sh = T('followup_digests', 'shown');
    expect([sh[2], sh[3], sh[4]]).toEqual([f3c[2], f3c[3], f3c[5]]);
  });
  test('the action comment names every EVENT_ACTIONS value; close_reason every CLOSE_REASONS value', () => {
    const sweep = require('../services/followupSweepService');
    for (const a of sweep.EVENT_ACTIONS) expect(T('followup_events', 'action')[5]).toMatch(new RegExp(`(^| )${a}( |$)`));
    for (const r of sweep.CLOSE_REASONS) expect(T('followup_items', 'close_reason')[5]).toMatch(new RegExp(`(^| )${r}( |$)`));
    expect(T('followup_events', 'detail')[5]).toMatch(/expired: \{days, kept, last_inbound_at, folded_at\} \(T5\)$/);
  });
  test('the shown comment names every key the digest writes', () => {
    const digest = require('../services/followupDigestService');
    const g = { due_soon: [], new: [], open: [], folded: { count: 0, ids: [] }, unknown: { count: 0, ids: [] } };
    for (const k of [...Object.keys(digest.shownOf(g)), 'buttons']) expect([k, T('followup_digests', 'shown')[5].includes(k)]).toEqual([k, true]);
  });
  test('ref/database.sql carries each old comment, or the new one once applied (shown: or F3b\'s, until F3c is applied)', () => {
    const dump = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
    const f3cOld = require('../scripts/followupsF3cShownComment').TARGETS[0][4];
    for (const [table, name, , , oldC, newC] of script.TARGETS) {
      const m = dump.match(new RegExp('CREATE TABLE `' + table + '`[\\s\\S]*?\\n  `' + name + '` [^\\n]*COMMENT \'((?:[^\']|\'\')*)\''));
      const ok = [oldC, newC].concat(name === 'shown' ? [f3cOld] : []);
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

suite('scripts/followupsT5ExpiryComments.js (real MySQL)', () => {
  let pool;
  const q = async (s, p) => (await pool.query(s, p))[0];
  const comments = async () => Object.fromEntries((await q(
    "SELECT TABLE_NAME AS t, COLUMN_NAME AS n, COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('followup_items', 'followup_events', 'followup_digests')"))
    .map((r) => [`${r.t}.${r.n}`, r.c]));
  const olds = () => Object.fromEntries(script.TARGETS.map((t) => [`${t[0]}.${t[1]}`, t[4]]));
  async function rebuild() {
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const { creates, alters } = schemaFor(TABLES);
    for (const s of [...creates, ...alters]) await q(s);
    for (const [table, name, ddl, , oldC] of script.TARGETS) await q(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${name}\` ${ddl} COMMENT ?`, [oldC]);
    await q("INSERT INTO followup_events (item_id, actor, action) VALUES (1, 'system', 'opened'), (1, 'system', 'expired')");
    await q("INSERT INTO followup_items (party_key, state, close_reason, last_inbound_at) VALUES ('phone:2025550100', 'dismissed', 'expired', '2026-12-01 10:00:00')");
    await q("INSERT INTO followup_digests (id, user_id, digest_date, state, claimed_at, shown) VALUES (1, 5, '2026-12-01', 'sent', '2026-12-01 13:00:00', JSON_OBJECT('open', JSON_ARRAY(1), 'expired', JSON_OBJECT('count', 1, 'ids', JSON_ARRAY(1))))");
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

  test('CHECK writes nothing; --apply rewrites the four comments and nothing else; a rerun has nothing to do', async () => {
    const conn = await pool.getConnection();
    let before; try { before = await script.state(conn); } finally { conn.release(); }
    const chk = await runIt(false);
    expect(chk.r).toEqual({ ok: true, changed: [] });
    expect(chk.out).toMatch(/GO — CHECK passed, nothing written\. --apply rewrites the comment of followup_items\.close_reason, followup_events\.action, followup_events\.detail, followup_digests\.shown/);
    expect(await comments()).toMatchObject(olds());
    const app = await runIt(true);
    expect(app.r).toEqual({ ok: true, changed: LABELS });
    expect(await comments()).toMatchObject(Object.fromEntries(script.TARGETS.map((t) => [`${t[0]}.${t[1]}`, t[5]])));
    const conn2 = await pool.getConnection();
    let after; try { after = await script.state(conn2); } finally { conn2.release(); }
    for (const t of TABLES) {
      expect([t, after[t].shape, after[t].keys, after[t].rows, after[t].otherComments])
        .toEqual([t, before[t].shape, before[t].keys, before[t].rows, before[t].otherComments]);
    }
    expect((await runIt(true)).out).toMatch(/GO — the comments already describe T5 expiry; nothing to do\./);
  });

  test('resumes: one comment already new, the rest rewritten', async () => {
    const [table, name, ddl, , , newC] = T('followup_events', 'action');
    await q(`ALTER TABLE \`${table}\` MODIFY COLUMN \`${name}\` ${ddl} COMMENT ?`, [newC]);
    expect((await runIt(true)).r.changed).toEqual(['followup_items.close_reason', 'followup_events.detail', 'followup_digests.shown']);
  });

  test('a hand-edited comment, or a column of another shape, is refused and nothing is written', async () => {
    await q("ALTER TABLE followup_events MODIFY COLUMN `detail` json DEFAULT NULL COMMENT 'someone wrote this'");
    await expect(runIt(true)).rejects.toThrow(/followup_events\.detail has a comment that is neither the old one nor T5's/);
    expect((await comments())['followup_items.close_reason']).toBe(olds()['followup_items.close_reason']);
    await rebuild();
    await q('ALTER TABLE followup_items MODIFY COLUMN close_reason varchar(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT ?', [olds()['followup_items.close_reason']]);
    await expect(runIt(true)).rejects.toThrow(/followup_items\.close_reason is varchar\(30\)\|YES\|NULL, expected varchar\(20\)\|YES\|NULL/);
    expect((await comments())['followup_events.action']).toBe(olds()['followup_events.action']);
  });

  test('before F3c is applied (shown still F3b\'s), CHECK and --apply refuse and nothing is written', async () => {
    const f3bShown = require('../scripts/followupsF3cShownComment').TARGETS[0][4];
    await q('ALTER TABLE followup_digests MODIFY COLUMN `shown` json DEFAULT NULL COMMENT ?', [f3bShown]);
    await expect(runIt(false)).rejects.toThrow(/followup_digests\.shown has a comment that is neither the old one nor T5's/);
    await expect(runIt(true)).rejects.toThrow(/followup_digests\.shown has a comment that is neither the old one nor T5's/);
    expect(await comments()).toMatchObject({ ...olds(), 'followup_digests.shown': f3bShown });
  });

  test('a column of another collation is refused before any write, and keeps its collation', async () => {
    await q('ALTER TABLE followup_items MODIFY COLUMN close_reason varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL COMMENT ?', [olds()['followup_items.close_reason']]);
    await expect(runIt(true)).rejects.toThrow(/followup_items\.close_reason has collation utf8mb4_bin, expected utf8mb4_general_ci/);
    expect(await comments()).toMatchObject(olds());
    expect((await q("SELECT COLLATION_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'followup_items' AND COLUMN_NAME = 'close_reason'"))[0].c).toBe('utf8mb4_bin');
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
    ['a changed shape', (sql) => sql.replace('varchar(24)', 'varchar(25)'), /followup_events changed shape at action/],
    ['a comment that is not the new one', (sql, p) => { p[0] = 'not it'; return sql; }, /followup_events\.action comment is not the new one/],
  ])('after the ALTER, %s is caught', async (_label, bend, re) => {
    const conn = await pool.getConnection();
    const real = conn.query.bind(conn);
    const bent = { query: (sql, p) => (/^ALTER TABLE `followup_events` MODIFY COLUMN `action`/.test(sql) ? real(bend(sql, p = [...p]), p) : real(sql, p)) };
    try {
      await expect(script.run(bent, { apply: true, log: () => {} })).rejects.toThrow(re);
    } finally { conn.release(); }
  });

  test('the CLI: CHECK and --apply end on one GO line; an unknown argument is a NO-GO', () => {
    const env = { ...process.env, FOLLOWUPS_T5_TEST_DB_URL: URL_ };
    const chk = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8', timeout: 20_000 });
    expect([chk.status, chk.stdout.trim().split('\n').pop()]).toEqual([0, expect.stringMatching(/^GO — CHECK passed/)]);
    const app = spawnSync(process.execPath, [SCRIPT, '--apply'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([app.status, app.stdout.trim().split('\n').pop()]).toEqual([0, expect.stringMatching(/^GO — the comments of followup_items\.close_reason, followup_events\.action, followup_events\.detail, followup_digests\.shown now describe T5 expiry/)]);
    const bad = spawnSync(process.execPath, [SCRIPT, '--force'], { env, encoding: 'utf8', timeout: 20_000 });
    expect([bad.status, bad.stdout.trim().split('\n').pop()]).toEqual([1, 'NO-GO — stopped. A ✓ above is what landed; rerun to resume.']);
  });
});
