// tests/hostsTableCommentWriter.mysql.test.js
//
/**
 * scripts/hostsTableCommentWriter.js on a REAL MySQL: the table comment of
 * `hosts` is rewritten and nothing else moves.
 *
 * ── GATED ON YC_TEST_MYSQL_URL_HOSTSCOMMENT — SKIPPED OTHERWISE ────────────
 *   YC_TEST_MYSQL_URL_HOSTSCOMMENT=mysql://root@127.0.0.1:3379/yc_hostscomment_test \
 *     npx jest tests/hostsTableCommentWriter.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * 3306, a database ending in _test): on a dev machine 127.0.0.1:3306 is
 * production. The suite creates and drops the URL's database; its `hosts`
 * table is the CREATE TABLE of ref/database.sql (with its keys), given the
 * OLD comment — the dump carries whichever comment production has.
 * The two texts and the filed migration, which need no database, are
 * tests/hostsTableCommentWriter.test.js.
 */
'use strict';

const { checkTwinUrl } = require('./helpers/twinUrl');
const S = require('../scripts/hostsTableCommentWriter');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL_HOSTSCOMMENT);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL_HOSTSCOMMENT) {
  console.warn(`[hostsTableCommentWriter.mysql] YC_TEST_MYSQL_URL_HOSTSCOMMENT refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

gated('hostsTableCommentWriter on a real MySQL', () => {
  // jest runs this callback even when the suite is skipped: nothing here may dereference what the gate withheld.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_test' };
  const DB = CONFIG.database;
  let mysql; let T; let root; let conn;
  const say = [];
  const log = (s) => say.push(String(s));
  const last = () => say[say.length - 1];
  const comment = async () => (await S.state(conn)).comment;

  beforeAll(async () => {
    mysql = require('mysql2/promise');
    T = require('../scripts/front-door/testDb');
    root = await mysql.createConnection({ host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z', connectTimeout: 10000 });
  }, 30000);

  beforeEach(async () => {
    say.length = 0;
    if (conn) { await conn.end(); conn = null; }
    await root.query('DROP DATABASE IF EXISTS `' + DB + '`');
    await root.query('CREATE DATABASE `' + DB + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    conn = await mysql.createConnection({ host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, database: DB, timezone: 'Z', connectTimeout: 10000 });
    await conn.query(T.tableDdl('hosts'));
    for (const a of T.tableAlters('hosts')) await conn.query(a);
    await conn.query('ALTER TABLE `hosts` COMMENT = ?', [S.OLD_COMMENT]);
    await conn.query("INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES ('www.example.test', 'public', 1, 0, NULL, 'active'), ('app.example.test', 'app', 0, 0, NULL, 'active')");
  }, 30000);

  afterAll(async () => {
    if (conn) await conn.end().catch(() => {});
    if (!root) return;
    await root.query('DROP DATABASE IF EXISTS `' + DB + '`').catch(() => {});
    await root.end();
  }, 30000);

  test('CHECK writes nothing and names the next command', async () => {
    const before = await S.state(conn);
    const r = await S.run(conn, { log });
    expect(r).toEqual({ ok: true, changed: false });
    expect(last()).toMatch(/^\nGO — CHECK passed, nothing written\. .*Next: node scripts\/hostsTableCommentWriter\.js --apply$/);
    expect(await S.state(conn)).toEqual(before);
    expect(before.comment).toBe(S.OLD_COMMENT);
  });

  test('--apply rewrites the table comment and nothing else: columns, their comments, keys, rows, engine, collation', async () => {
    const before = await S.state(conn);
    const [[ddlBefore]] = await conn.query('SHOW CREATE TABLE hosts');
    const r = await S.run(conn, { apply: true, log });
    expect(r).toEqual({ ok: true, changed: true });
    expect(last()).toMatch(/^\nGO — the comment of hosts now names scripts\/frontDoor\.js as its writer; nothing else changed\.$/);
    const after = await S.state(conn);
    expect(after.comment).toBe(S.NEW_COMMENT);
    expect(after.kept).toBe(before.kept);
    expect(after.rows).toBe(2);
    // the engine's own words: the two CREATE TABLE texts differ in the comment clause alone
    const [[ddlAfter]] = await conn.query('SHOW CREATE TABLE hosts');
    const strip = (s) => String(s['Create Table']).replace(/ COMMENT='(?:[^']|'')*'$/, '');
    expect(strip(ddlAfter)).toBe(strip(ddlBefore));
    expect(strip(ddlAfter)).not.toBe(String(ddlAfter['Create Table']));
    const [rows] = await conn.query('SELECT hostname FROM hosts ORDER BY hostname');
    expect(rows.map((x) => x.hostname)).toEqual(['app.example.test', 'www.example.test']);
  });

  test('a second run, CHECK or --apply, finds nothing to do', async () => {
    await S.run(conn, { apply: true, log });
    for (const apply of [false, true]) {
      const r = await S.run(conn, { apply, log });
      expect(r).toEqual({ ok: true, changed: false });
      expect(last()).toMatch(/already names scripts\/frontDoor\.js as its writer; nothing to do\.$/);
    }
    expect(await comment()).toBe(S.NEW_COMMENT);
  });

  test('a comment that is neither text is refused, in CHECK and in --apply, and left as it is', async () => {
    await conn.query("ALTER TABLE `hosts` COMMENT = 'somebody wrote this by hand'");
    for (const apply of [false, true]) {
      await expect(S.run(conn, { apply, log })).rejects.toThrow(/neither the old one nor the new one/);
    }
    expect(await comment()).toBe('somebody wrote this by hand');
  });

  test('no hosts table: refused', async () => {
    await conn.query('DROP TABLE hosts');
    await expect(S.run(conn, { apply: true, log })).rejects.toThrow(/no hosts table here/);
  });

  test('a change beyond the comment is caught by the read-back', async () => {
    // A connection whose ALTER also drops a row: the script must throw, not say GO.
    const lossy = { query: async (sql, params) => { const r = await conn.query(sql, params); if (/^ALTER TABLE/.test(String(sql))) await conn.query("DELETE FROM hosts WHERE role = 'app'"); return r; } };
    await expect(S.run(lossy, { apply: true, log })).rejects.toThrow(/changed beyond its comment/);
    expect(say.filter((l) => /GO —/.test(l))).toEqual([]);
  });

  test('a column comment that moved, or an ALTER that did not take, is caught by the read-back', async () => {
    const moved = { query: async (sql, params) => { const r = await conn.query(sql, params); if (/^ALTER TABLE/.test(String(sql))) await conn.query("ALTER TABLE hosts MODIFY COLUMN `is_primary` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'moved'"); return r; } };
    const [[c]] = await conn.query("SELECT COLUMN_TYPE AS t, IS_NULLABLE AS n, COLUMN_DEFAULT AS d FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' AND COLUMN_NAME = 'is_primary'");
    expect([c.t, c.n, c.d]).toEqual(['tinyint(1)', 'NO', '0']);        // so the MODIFY above changes the comment alone
    await expect(S.run(moved, { apply: true, log })).rejects.toThrow(/changed beyond its comment/);

    await conn.query('ALTER TABLE `hosts` COMMENT = ?', [S.OLD_COMMENT]);
    const deaf = { query: (sql, params) => (/^ALTER TABLE/.test(String(sql)) ? Promise.resolve([{}]) : conn.query(sql, params)) };
    await expect(S.run(deaf, { apply: true, log })).rejects.toThrow(/is not the new one after the ALTER/);
    expect(say.filter((l) => /GO —/.test(l))).toEqual([]);
  });
});
