// tests/devToolsP1c2.mysql.test.js
//
/**
 * MCP OAuth P1c-2 on REAL MySQL: the migration that lets readonly_query_log
 * record a connection (scripts/readonlyQueryLogGrant.js), the table's one
 * writer on both sides of it (services/devTools/queryLog.js), and
 * POST /api/readonly/sql's predicates and row types on a real engine.
 *
 * ── GATED ON YC_P1C2_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_P1C2_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_p1c2_test npx jest tests/devToolsP1c2.mysql.test.js --runInBand
 * A scratch server only: the URL needs an explicit port that is not 3306 (on a
 * dev machine 3306 is production) and a database matching /^[a-z0-9_]+_test$/
 * (tests/helpers/twinUrl.js), or the suite is skipped with nothing connected.
 * Give it its OWN database: it DROPS and recreates readonly_query_log,
 * readonly_api_keys, mcp_grants, rw_scratch and its own p1c2_types.
 *
 * The pre-migration readonly_query_log is a FROZEN copy of production's
 * definition as of 2026-12-25 (ref/database.sql at 56a2f8c: the columns, the
 * key, the foreign key), not read from the dump — the dump shows the new
 * shape once the migration has run, and this file has to keep starting from
 * the old one.
 *
 * WHAT IS LOCKED (what a scripted connection cannot prove)
 *   - The migration: CHECK plans four steps and changes nothing; --apply makes
 *     api_key_id nullable, adds grant_id and its index, rewrites one comment —
 *     in ONE in-place ALTER the engine accepts on the FK'd table — keeps every
 *     row byte for byte, keeps the foreign key and its cascade, leaves no
 *     smoke row, and ends on GO; a rerun alters nothing; every partial state a
 *     hand-run clause could leave is resumed; every foreign shape is a NO-GO
 *     with nothing written; a table held by another session is a NO-GO within
 *     the lock wait, nothing changed.
 *   - DEPLOY ORDER, proven: a session key's row (both column lists) lands
 *     BEFORE and AFTER the migration; a connection's row is refused before it
 *     and lands after. With no CHECK constraint the ENGINE takes a row naming
 *     neither caller — the rule is the writer's, which refuses it first.
 *   - The reader: the per-key log statement of routes/api.readonlyKeys.js,
 *     lifted from the source, returns a key's rows and none of a connection's.
 *   - POST /api/readonly/sql through the real router on the real read-only
 *     pool factory (lib/dbPoolFactory buildReadonly): what each column type
 *     comes back as in the JSON, value parameters as the engine compares
 *     them, the row cap, the session timeout, a real timeout (3024), a refused
 *     statement that changed nothing, and the log rows as the table holds them.
 */
'use strict';

jest.setTimeout(60000);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'p1c2-mysql-test-secret';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');

// The route's pools: the read-only one is the twin's (set in beforeAll); the others are never real.
let mockRoPool = null;
const mockNoPool = (name) => ({
  query: async () => { throw new Error(`twin: ${name} is not used`); },
  getConnection: async () => { throw new Error(`twin: ${name} is not used`); },
});
jest.mock('../startup/db', () => mockNoPool('the main pool'));
jest.mock('../startup/dbReport', () => mockNoPool('the report pool'));
jest.mock('../startup/dbReadonly', () => ({ getConnection: (...a) => mockRoPool.getConnection(...a) }));

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_P1C2_MYSQL_URL);
if (!TWIN.ok && process.env.YC_P1C2_MYSQL_URL) {
  console.warn(`[devToolsP1c2.mysql] YC_P1C2_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;

const OLD_LOG = `CREATE TABLE readonly_query_log (
  id bigint NOT NULL AUTO_INCREMENT,
  api_key_id int NOT NULL,
  created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ip varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  user_agent varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL,
  sql_text mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  params_json json DEFAULT NULL,
  row_count int DEFAULT NULL,
  duration_ms int DEFAULT NULL,
  status varchar(40) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
  sensitive_key tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = the session key held sql.ro.sensitive (access SEC-3)',
  error_text text CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
  PRIMARY KEY (id),
  KEY idx_key_time (api_key_id, created_at),
  CONSTRAINT fk_rqlog_key FOREIGN KEY (api_key_id) REFERENCES readonly_api_keys (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`;

d('MCP OAuth P1c-2 on real MySQL', () => {
  let conn;
  let other;       // a second session of this suite's own, for the lock test
  const q = async (sql, p) => (await conn.query(sql, p))[0];
  const script = require('../scripts/readonlyQueryLogGrant');
  const queryLog = require('../services/devTools/queryLog');
  const lines = () => { const out = []; return { out, log: (s) => out.push(String(s)) }; };
  const verdicts = (out) => out.map((l) => l.trim()).filter((l) => /^(GO|NO-GO)\b/.test(l));
  const createOf = async () => (await q('SHOW CREATE TABLE readonly_query_log'))[0]['Create Table'].replace(/ AUTO_INCREMENT=\d+/, '');
  const columnsOf = async () => Object.fromEntries((await q(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'readonly_query_log' ORDER BY ORDINAL_POSITION`)).map((c) => [c.name, c]));
  const dump = async () => q('SELECT id, api_key_id, created_at, ip, user_agent, sql_text, CAST(params_json AS CHAR) AS params_json, row_count, duration_ms, status, sensitive_key, error_text FROM readonly_query_log ORDER BY id');
  const CLIENT = { ip: '203.0.113.7', userAgent: 'twin-agent/1.0' };
  const FIELDS = { sql_text: 'SELECT 1', params_json: [5, 'x'], row_count: 1, duration_ms: 3, status: 'success' };

  async function fresh() {
    await q('DROP TABLE IF EXISTS readonly_query_log');
    await q('DROP TABLE IF EXISTS readonly_api_keys');
    await q('DROP TABLE IF EXISTS mcp_grants');
    await q('CREATE TABLE readonly_api_keys (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, label varchar(255)) ENGINE=InnoDB');
    await q('CREATE TABLE mcp_grants (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, user_id tinyint NOT NULL) ENGINE=InnoDB');
    await q(OLD_LOG);
    await q("INSERT INTO readonly_api_keys (id, label) VALUES (91, 'twin key'), (92, 'twin key two')");
    await q(`INSERT INTO readonly_query_log (api_key_id, created_at, ip, user_agent, sql_text, params_json, row_count, duration_ms, status, sensitive_key, error_text) VALUES
      (91, '2031-01-02 03:04:05', '198.51.100.1', 'seed/1', 'SELECT id FROM cases WHERE id = ?', '[5]', 1, 12, 'success', 0, NULL),
      (91, '2031-01-02 03:04:06', NULL, NULL, 'DELETE FROM cases', NULL, NULL, 0, 'rejected_not_readonly', 1, NULL),
      (92, '2031-01-02 03:04:07', '198.51.100.2', 'seed/2', 'SELECT nope', '{"a": [1, "é"]}', NULL, 4, 'error', 0, 'Unknown column ''nope''')`);
  }
  const apply = async () => { const l = lines(); const r = await script.run(conn, { apply: true, log: l.log }); return { r, out: l.out }; };
  const stopped = async (opts) => { const l = lines(); let err = null; try { await script.run(conn, { ...opts, log: l.log }); } catch (e) { err = e; } return { err, out: l.out }; };

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    other = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    mockRoPool = require('../lib/dbPoolFactory').buildReadonly({ target: { config: { host: TWIN.config.host, port: TWIN.config.port } }, user: TWIN.config.user, password: TWIN.config.password, database: TWIN.config.database });
  });
  afterAll(async () => {
    if (conn) {
      for (const t of ['readonly_query_log', 'readonly_api_keys', 'mcp_grants', 'rw_scratch', 'p1c2_types']) await conn.query(`DROP TABLE IF EXISTS ${t}`).catch(() => {});
      await conn.end();
    }
    if (other) await other.end().catch(() => {});
    if (mockRoPool) await mockRoPool.end().catch(() => {});
  });

  describe('the migration', () => {
    beforeEach(fresh);

    test('CHECK: four steps planned, GO, and the table is exactly as it was', async () => {
      const before = await createOf();
      const rows = await dump();
      const l = lines();
      const r = await script.run(conn, { log: l.log });
      expect(r).toEqual({ ok: true, pending: ['nullable', 'column', 'index', 'comment'] });
      expect(verdicts(l.out)).toEqual(['GO — CHECK passed, nothing written. 4 of 4 steps left, as one in-place ALTER. Next: node scripts/readonlyQueryLogGrant.js --apply']);
      expect(l.out.filter((x) => /^\s+to do\s/.test(x))).toHaveLength(4);
      expect(await createOf()).toBe(before);
      expect(await dump()).toEqual(rows);
    });

    test('--apply: the end state, every row kept, the foreign key kept, no smoke row, one GO', async () => {
      const rows = await dump();
      const { r, out } = await apply();
      expect(r).toEqual({ ok: true, pending: [] });
      expect(verdicts(out)).toEqual(['GO — readonly_query_log records a session key or a connection. Nothing else to run.']);
      expect(out.some((x) => /✓ ALTER applied \(nullable, column, index, comment\)/.test(x))).toBe(true);
      expect(out.some((x) => /rows 3 → 3/.test(x))).toBe(true);

      const cols = await columnsOf();
      expect(Object.keys(cols)).toEqual(['id', 'api_key_id', 'grant_id', 'created_at', 'ip', 'user_agent', 'sql_text', 'params_json', 'row_count', 'duration_ms', 'status', 'sensitive_key', 'error_text']);
      expect(cols.api_key_id).toMatchObject({ type: 'int', nullable: 'YES', dflt: null, comment: script.COMMENTS.api_key_id });
      expect(cols.grant_id).toMatchObject({ type: 'int', nullable: 'YES', dflt: null, comment: script.COMMENTS.grant_id });
      expect(cols.sensitive_key).toMatchObject({ type: 'tinyint(1)', nullable: 'NO', dflt: '0', comment: script.COMMENTS.sensitive_key });
      const create = await createOf();
      expect(create).toMatch(/KEY `idx_key_time` \(`api_key_id`,`created_at`\)/);
      expect(create).toMatch(/KEY `idx_grant_time` \(`grant_id`,`created_at`\)/);
      expect(create).toMatch(/CONSTRAINT `fk_rqlog_key` FOREIGN KEY \(`api_key_id`\) REFERENCES `readonly_api_keys` \(`id`\) ON DELETE CASCADE/);
      expect(create).not.toMatch(/CONSTRAINT `\w+` CHECK/);                 // the rule is the writer's (the comment says so)

      expect(await dump()).toEqual(rows);                                   // byte for byte, ids included
      expect((await q('SELECT COUNT(*) AS n FROM readonly_query_log WHERE grant_id IS NOT NULL'))[0].n).toBe(0);
      expect((await q("SELECT COUNT(*) AS n FROM readonly_query_log WHERE status = 'smoke'"))[0].n).toBe(0);
    });

    test('a rerun alters nothing (CHECK says so, --apply only re-proves)', async () => {
      await apply();
      const before = await createOf();
      const check = lines();
      expect(await script.run(conn, { log: check.log })).toEqual({ ok: true, pending: [] });
      expect(verdicts(check.out)).toEqual(['GO — nothing left to do (the end state is in place; --apply would only re-prove it). Nothing else to run.']);
      const again = await apply();
      expect(again.out.some((x) => /ALTER applied/.test(x))).toBe(false);
      expect(verdicts(again.out)).toEqual(['GO — readonly_query_log records a session key or a connection. Nothing else to run.']);
      expect(await createOf()).toBe(before);
      expect((await q('SELECT COUNT(*) AS n FROM readonly_query_log'))[0].n).toBe(3);
    });

    test.each([
      [['nullable']], [['column']], [['index', 'column']], [['comment']], [['column', 'comment']], [['nullable', 'column', 'index']],
    ])('resumes from a partial state: %j already there', async (done) => {
      const target = await (async () => { await apply(); const c = await createOf(); await fresh(); return c; })();
      // `index` needs the column: a hand-run of it alone is not a state the table can be in
      await q(script.alterSql(script.ORDER.filter((x) => done.includes(x))));
      const left = script.ORDER.filter((x) => !done.includes(x));
      const check = lines();
      expect((await script.run(conn, { log: check.log })).pending).toEqual(left);
      const { out } = await apply();
      expect(out.some((x) => x.includes(`✓ ALTER applied (${left.join(', ')})`))).toBe(true);
      expect(verdicts(out)).toHaveLength(1);
      expect(await createOf()).toBe(target);
    });

    test.each([
      ['grant_id of another type', 'ALTER TABLE readonly_query_log ADD COLUMN grant_id bigint NULL AFTER api_key_id', /grant_id is there with another shape \(bigint/],
      ['grant_id NOT NULL', "ALTER TABLE readonly_query_log ADD COLUMN grant_id int NOT NULL DEFAULT 0 AFTER api_key_id", /grant_id is there with another shape \(int, nullable NO/],
      ['grant_id in another place', `ALTER TABLE readonly_query_log ADD COLUMN grant_id int NULL COMMENT '${script.COMMENTS.grant_id}'`, /grant_id is there but not after api_key_id/],
      ['api_key_id nullable with no comment', 'ALTER TABLE readonly_query_log MODIFY COLUMN api_key_id int NULL', /api_key_id is neither the old nor the new definition \(nullable YES/],
      ['api_key_id of another type', 'ALTER TABLE readonly_query_log DROP FOREIGN KEY fk_rqlog_key, MODIFY COLUMN api_key_id bigint NOT NULL', /api_key_id has another shape \(bigint/],
      ['an idx_grant_time over other columns', 'ALTER TABLE readonly_query_log ADD KEY idx_grant_time (created_at)', /idx_grant_time is there over other columns \(created_at\)/],
      ['no sensitive_key', 'ALTER TABLE readonly_query_log DROP COLUMN sensitive_key', /sensitive_key is not there/],
      ['a sensitive_key comment of its own', "ALTER TABLE readonly_query_log MODIFY COLUMN sensitive_key tinyint(1) NOT NULL DEFAULT '0' COMMENT 'someone else wrote this'", /sensitive_key carries a comment that is neither/],
      ['mcp_grants.id of another type', 'ALTER TABLE mcp_grants MODIFY COLUMN id bigint NOT NULL AUTO_INCREMENT', /mcp_grants\.id is bigint, not int/],
      ['no mcp_grants', 'DROP TABLE mcp_grants', /mcp_grants\.id is not there, not int/],
      ['no table', 'DROP TABLE readonly_query_log', /readonly_query_log is not there/],
      ['no fk_rqlog_key', 'ALTER TABLE readonly_query_log DROP FOREIGN KEY fk_rqlog_key', /fk_rqlog_key is not there/],
      ['an fk_rqlog_key that does not cascade', 'ALTER TABLE readonly_query_log DROP FOREIGN KEY fk_rqlog_key; ALTER TABLE readonly_query_log ADD CONSTRAINT fk_rqlog_key FOREIGN KEY (api_key_id) REFERENCES readonly_api_keys (id)', /fk_rqlog_key is not api_key_id → readonly_api_keys\.id ON DELETE CASCADE \(api_key_id → readonly_api_keys\.id ON DELETE NO ACTION\)/],
      ['an fk_rqlog_key to another table', 'INSERT INTO mcp_grants (id, user_id) VALUES (91, 6), (92, 6); ALTER TABLE readonly_query_log DROP FOREIGN KEY fk_rqlog_key; ALTER TABLE readonly_query_log ADD CONSTRAINT fk_rqlog_key FOREIGN KEY (api_key_id) REFERENCES mcp_grants (id) ON DELETE CASCADE', /fk_rqlog_key is not .*\(api_key_id → mcp_grants\.id ON DELETE CASCADE\)/],
    ])('a shape it does not know — %s: NO-GO for CHECK and --apply, nothing written', async (_what, sql, why) => {
      for (const one of sql.split('; ')) await q(one);   // a constraint cannot be dropped and re-added under its name in one ALTER
      const gone = /DROP TABLE readonly_query_log/.test(sql);
      const before = gone ? null : await createOf();
      for (const opts of [{}, { apply: true }]) {
        const { err, out } = await stopped(opts);
        expect(err).not.toBeNull();
        expect(err.message).toMatch(why);
        expect(err.next).toMatch(/^nothing was written\. Next: /);
        expect(verdicts(out)).toEqual([]);                     // the one NO-GO line is the runner's, from err.next
        if (!gone) expect(await createOf()).toBe(before);
      }
    });

    test('a table another session holds: NO-GO inside the lock wait, nothing changed, and a rerun then goes through', async () => {
      const before = await createOf();
      await other.query('START TRANSACTION');
      await other.query('SELECT COUNT(*) FROM readonly_query_log');          // a metadata lock held until it ends
      const started = Date.now();
      // the holder lets go by itself at 15 s: a migration that waits past its 5 s limit then goes through and FAILS here, where it would hang the run
      let letGo;
      const release = new Promise((resolve) => { letGo = setTimeout(() => other.query('ROLLBACK').then(resolve, resolve), 15000); letGo.unref(); });
      let res;
      try { res = await stopped({ apply: true }); } finally { clearTimeout(letGo); await Promise.race([other.query('ROLLBACK'), release]); }
      expect(Date.now() - started).toBeLessThan(12000);
      expect(res.err).not.toBeNull();
      expect(res.err.message).toBe('the table was busy: the ALTER could not get its lock within 5 s');
      expect(res.err.next).toBe('nothing was changed. Next: node scripts/readonlyQueryLogGrant.js --apply');
      expect(await createOf()).toBe(before);
      expect(verdicts((await apply()).out)).toHaveLength(1);
    });

    test('a statement that outlasts this client: the run ends at once and the connection is closed, not waited on', async () => {
      const mine = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
      const [[{ id }]] = await mine.query('SELECT CONNECTION_ID() AS id');
      try {
      const started = Date.now();
      let err = null;
      try { await script.q(mine, 'SELECT SLEEP(8) AS slept', [], 300); } catch (e) { err = e; }
      expect(Date.now() - started).toBeLessThan(3000);
      expect(err && err.timedOut).toBe(true);
      expect(err.message).toBe('a statement got no answer within 0 s and the connection was closed: SELECT SLEEP(8) AS slept');
      expect(err.next).toMatch(/^the server may still be finishing that statement\. Next: node scripts\/readonlyQueryLogGrant\.js \(CHECK/);
      await expect(mine.query('SELECT 1')).rejects.toThrow();                 // closed here, at once
      // and the server lets the session go by itself (bounded wait: its SLEEP notices the dead socket or ends at 8 s)
      let alive = 1;
      for (let i = 0; i < 60 && alive; i += 1) {
        await new Promise((r) => setTimeout(r, 250));
        alive = (await q('SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE ID = ?', [id]))[0].n;
      }
      expect(alive).toBe(0);
      } finally { mine.destroy(); }   // whatever happened above, this suite leaves no connection open (a run that waited on it would hang)
    });

    test('the engine needs ALGORITHM=COPY for an enforced CHECK — why the rule is the writer\'s, not a constraint', async () => {
      await apply();
      const add = 'ALTER TABLE readonly_query_log ADD CONSTRAINT chk_twin_one_caller CHECK ((api_key_id IS NULL) <> (grant_id IS NULL))';
      await expect(q(`${add}, ALGORITHM=INPLACE`)).rejects.toMatchObject({ code: 'ER_ALTER_OPERATION_NOT_SUPPORTED' });
      await expect(q(`${add}, ALGORITHM=INSTANT`)).rejects.toMatchObject({ code: 'ER_ALTER_OPERATION_NOT_SUPPORTED' });
      expect(await createOf()).not.toMatch(/chk_twin_one_caller/);
    });
  });

  describe('the writer, before and after the migration', () => {
    beforeEach(fresh);
    const KEY = { apiKeyId: 91 };
    const GRANT = { grantId: 12, userId: 6 };

    test('BEFORE: a session key\'s row lands in both column lists; a connection\'s is refused by the engine', async () => {
      await queryLog.write(conn, KEY, { ...CLIENT, sensitive: true }, FIELDS);
      await queryLog.write(conn, KEY, CLIENT, { ...FIELDS, status: 'rejected_invalid_ns_or_k' });
      const rows = await q('SELECT * FROM readonly_query_log WHERE id > 3 ORDER BY id');
      expect(rows.map((r) => [r.api_key_id, r.status, r.sensitive_key])).toEqual([[91, 'success', 1], [91, 'rejected_invalid_ns_or_k', 0]]);
      await expect(queryLog.write(conn, GRANT, { ...CLIENT, sensitive: true }, FIELDS)).rejects.toMatchObject({ code: 'ER_BAD_FIELD_ERROR' });
      expect((await q('SELECT COUNT(*) AS n FROM readonly_query_log'))[0].n).toBe(5);
    });

    test('AFTER: the same two key rows land with grant_id NULL; a connection\'s lands with api_key_id NULL — read back column by column', async () => {
      await apply();
      await queryLog.write(conn, KEY, { ...CLIENT, sensitive: false }, FIELDS);
      await queryLog.write(conn, KEY, CLIENT, FIELDS);
      await queryLog.write(conn, GRANT, { ...CLIENT, sensitive: true }, { ...FIELDS, error_text: 'e' });
      const rows = await q('SELECT * FROM readonly_query_log WHERE id > 3 ORDER BY id');
      expect(rows.map((r) => [r.api_key_id, r.grant_id, r.sensitive_key])).toEqual([[91, null, 0], [91, null, 0], [null, 12, 1]]);
      const g = rows[2];
      expect(g).toMatchObject({ ip: '203.0.113.7', user_agent: 'twin-agent/1.0', sql_text: 'SELECT 1', row_count: 1, duration_ms: 3, status: 'success', error_text: 'e' });
      expect(g.params_json).toEqual([5, 'x']);                 // a JSON column: mysql2 hands it back parsed
      expect(g.created_at).toBeInstanceOf(Date);
    });

    test('AFTER: a row naming NEITHER caller is taken by the engine — and refused by the writer before it gets there', async () => {
      await apply();
      await q("INSERT INTO readonly_query_log (sql_text, status) VALUES ('raw, by hand', 'x')");     // no constraint stops it
      expect((await q("SELECT api_key_id, grant_id FROM readonly_query_log WHERE status = 'x'"))[0]).toEqual({ api_key_id: null, grant_id: null });
      const n = (await q('SELECT COUNT(*) AS n FROM readonly_query_log'))[0].n;
      for (const caller of [{}, { apiKeyId: null }, { apiKeyId: 91, grantId: 12, userId: 6 }, { grantId: 12 }]) {
        await expect(queryLog.write(conn, caller, CLIENT, FIELDS)).rejects.toMatchObject({ code: 'DEV_TOOLS_CALLER' });
      }
      expect((await q('SELECT COUNT(*) AS n FROM readonly_query_log'))[0].n).toBe(n);
    });

    test('AFTER: a key that does not exist is still refused by the foreign key; deleting a key takes its rows and leaves a connection\'s', async () => {
      await apply();
      await expect(queryLog.write(conn, { apiKeyId: 4040 }, CLIENT, FIELDS)).rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' });
      await queryLog.write(conn, GRANT, CLIENT, FIELDS);
      await q('DELETE FROM readonly_api_keys WHERE id = 91');
      expect(await q('SELECT api_key_id, grant_id FROM readonly_query_log ORDER BY id')).toEqual([{ api_key_id: 92, grant_id: null }, { api_key_id: null, grant_id: 12 }]);
    });

    test('AFTER: the per-key log page\'s statement returns that key\'s rows and none of a connection\'s', async () => {
      await apply();
      await queryLog.write(conn, GRANT, CLIENT, FIELDS);
      await queryLog.write(conn, { grantId: 91, userId: 6 }, CLIENT, FIELDS);          // a grant whose id equals a key's
      const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'api.readonlyKeys.js'), 'utf8');
      const m = src.match(/`(SELECT id, created_at, ip, sql_text, params_json,[\s\S]*?FROM readonly_query_log[\s\S]*?LIMIT \? OFFSET \?)`/);
      expect(m).not.toBeNull();
      const rows = await q(m[1], [91, 100, 0]);
      expect(rows.map((r) => r.id)).toEqual([2, 1]);
      expect((await q(m[1], [12, 100, 0]))).toEqual([]);
    });
  });

  describe('POST /api/readonly/sql on a real engine', () => {
    let server;
    const logged = [];

    beforeAll(async () => {
      await fresh();
      await q('DROP TABLE IF EXISTS p1c2_types');
      await q(`CREATE TABLE p1c2_types (
        id int NOT NULL PRIMARY KEY, big bigint, amt decimal(10,2), d date, dt datetime, ts timestamp NULL, flag tinyint(1),
        j json, txt varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci, bin varbinary(8), n int
      ) ENGINE=InnoDB`);
      await q(`INSERT INTO p1c2_types VALUES
        (1, 9007199254740993, 12.50, '2031-02-03', '2031-02-03 04:05:06', '2031-02-03 04:05:06', 1, '{"a": [1, 2]}', 'it''s 100% ? fine', x'00ff10', NULL),
        (2, -5, 0.00, NULL, NULL, NULL, 0, NULL, 'Plain', NULL, 7),
        (3, 3, 3.30, '2031-12-31', '2031-12-31 23:59:59', NULL, 1, '[]', 'plain', x'41', 0)`);
      // The request's database handle: the key lookup is scripted (auth is not what this proves); the log INSERT goes to the real table.
      const db = {
        query: async (sql, params) => {
          const s = String(sql).replace(/\s+/g, ' ').trim();
          if (/FROM readonly_api_keys/.test(s)) return [[{ id: 91, label: 'twin key', expires_at: new Date(Date.now() + 3600e3), revoked_at: null, scopes: ['sql.ro'] }]];
          if (/^UPDATE readonly_api_keys/.test(s)) return [{}];
          if (/^INSERT INTO readonly_query_log/.test(s)) { const r = await conn.query(sql, params); logged.push(r[0].insertId); return r; }
          throw new Error('twin: unscripted statement: ' + s);
        },
      };
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.db = db; req.tenant = require('../lib/tenant').implicit(); next(); });
      app.use(require('../routes/api.readonly'));
      await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    });
    afterAll(async () => { if (server) await new Promise((resolve) => server.close(resolve)); });

    async function ask(body) {
      const before = logged.length;
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/readonly/sql`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-readonly-api-key': 'ycro_twin', 'user-agent': 'twin-agent/1.0' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
      const json = await res.json();
      for (let i = 0; i < 100 && logged.length === before; i += 1) await new Promise((r) => setTimeout(r, 20));   // the log is fire-and-forget: bounded wait
      expect(logged.length).toBe(before + 1);
      const [row] = await q('SELECT * FROM readonly_query_log WHERE id = ?', [logged[logged.length - 1]]);
      return { status: res.status, body: json, row };
    }

    test('what each column type comes back as', async () => {
      const r = await ask({ sql: 'SELECT * FROM p1c2_types ORDER BY id' });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ ok: true, rowCount: 3, truncated: false });
      expect(r.body.rows[0]).toEqual({
        id: 1,
        big: '9007199254740993',                       // past 2^53: a string, exact (bigNumberStrings)
        amt: '12.50',                                  // DECIMAL: a string
        d: '2031-02-03T00:00:00.000Z',                 // DATE: a Date in the driver, ISO text in the JSON
        dt: '2031-02-03T04:05:06.000Z',
        ts: '2031-02-03T04:05:06.000Z',
        flag: 1,                                       // TINYINT(1): a number, not true
        j: { a: [1, 2] },                              // JSON: parsed
        txt: "it's 100% ? fine",
        bin: { type: 'Buffer', data: [0, 255, 16] },   // binary: a Buffer as JSON shows it
        n: null,
      });
      expect(r.body.rows[1]).toMatchObject({ big: '-5', amt: '0.00', d: null, dt: null, ts: null, flag: 0, j: null, bin: null, n: 7 });
      expect(r.body.fields.map((f) => f.name)).toEqual(['id', 'big', 'amt', 'd', 'dt', 'ts', 'flag', 'j', 'txt', 'bin', 'n']);
      expect(r.body.fields.every((f) => Number.isInteger(f.type))).toBe(true);
      expect(r.body.fields.map((f) => f.type)).toEqual([3, 8, 246, 10, 12, 7, 1, 245, 253, 253, 3]);
      expect(r.row).toMatchObject({ api_key_id: 91, ip: '127.0.0.1', user_agent: 'twin-agent/1.0', sql_text: 'SELECT * FROM p1c2_types ORDER BY id', params_json: null, row_count: 3, status: 'success', sensitive_key: 0, error_text: null });
      expect(r.row.created_at).toBeInstanceOf(Date);
    });

    test.each([
      ['a string with a quote, a percent and question marks', 'SELECT id FROM p1c2_types WHERE txt = ?', ["it's 100% ? fine"], [1]],
      ['a string is compared by the column\'s collation (case-insensitive)', 'SELECT id FROM p1c2_types WHERE txt = ? ORDER BY id', ['PLAIN'], [2, 3]],
      ['numbers', 'SELECT id FROM p1c2_types WHERE id IN (?, ?) ORDER BY id', [1, 3], [1, 3]],
      ['a number in text is compared as the engine compares it', 'SELECT id FROM p1c2_types WHERE id = ?', ['2'], [2]],
      ['true and false', 'SELECT id FROM p1c2_types WHERE flag = ? ORDER BY id', [true], [1, 3]],
      ['null with <=>', 'SELECT id FROM p1c2_types WHERE n <=> ?', [null], [1]],
      ['null with = matches nothing', 'SELECT id FROM p1c2_types WHERE n = ?', [null], []],
      ['a date as text', 'SELECT id FROM p1c2_types WHERE d >= ? ORDER BY id', ['2031-02-03'], [1, 3]],
      ['a decimal', 'SELECT id FROM p1c2_types WHERE amt > ? ORDER BY id', [3.25], [1, 3]],
      ['LIKE with the caller\'s own wildcard', 'SELECT id FROM p1c2_types WHERE txt LIKE ? ORDER BY id', ['pla%'], [2, 3]],
      ['a value that spells SQL stays a value', 'SELECT id FROM p1c2_types WHERE txt = ?', ["x' OR '1'='1"], []],
    ])('a value parameter — %s', async (_what, sql, params, ids) => {
      const r = await ask({ sql, params });
      expect([r.status, r.body.rows.map((x) => x.id)]).toEqual([200, ids]);
      expect(r.row.sql_text).toBe(sql);
      expect(r.row.params_json).toEqual(params);          // the JSON column, parsed back
    });

    test('the row cap cuts the answer and the log keeps the full count', async () => {
      const r = await ask({ sql: 'SELECT id FROM p1c2_types ORDER BY id', maxRows: 2 });
      expect(r.body).toMatchObject({ rowCount: 3, truncated: true, rows: [{ id: 1 }, { id: 2 }] });
      expect(r.row.row_count).toBe(3);
    });

    test('the timeout asked for is the session\'s, and a statement past it is the engine\'s 3024', async () => {
      const set = await ask({ sql: 'SELECT @@SESSION.MAX_EXECUTION_TIME AS ms', timeoutMs: 1234 });
      expect(set.body.rows).toEqual([{ ms: '1234' }]);
      const slow = await ask({ sql: 'SELECT COUNT(*) FROM information_schema.COLUMNS a, information_schema.COLUMNS b, information_schema.COLUMNS c', timeoutMs: 50 });
      expect([slow.status, slow.body.code]).toEqual([400, 'ER_QUERY_TIMEOUT']);
      expect(slow.body.error).toBe('Query execution was interrupted, maximum statement execution time exceeded');
      expect(slow.row).toMatchObject({ status: 'error', error_text: 'Query execution was interrupted, maximum statement execution time exceeded', row_count: null });
    });

    test('the engine\'s own refusal reaches the caller with its code', async () => {
      const r = await ask({ sql: 'SELECT nope FROM p1c2_types' });
      expect([r.status, r.body]).toEqual([400, { error: "Unknown column 'nope' in 'field list'", code: 'ER_BAD_FIELD_ERROR' }]);
      expect(r.row).toMatchObject({ status: 'error', error_text: "Unknown column 'nope' in 'field list'" });
    });

    test.each([
      ['a write', { sql: 'DELETE FROM p1c2_types' }, 'rejected_not_readonly'],
      ['a write behind a read', { sql: 'SELECT 1; DELETE FROM p1c2_types' }, null],
      ['a write a value would add', { sql: 'SELECT id FROM p1c2_types WHERE id = ?', params: ['1; DELETE FROM p1c2_types'] }, 'success'],
      ['a secret table, there or not', { sql: 'SELECT * FROM app_settings' }, 'rejected_secret_table'],
      ['a sensitive table without the scope', { sql: 'SELECT * FROM readonly_query_log' }, 'rejected_sensitive_table'],
    ])('nothing is changed and nothing withheld is read — %s', async (_what, body, status) => {
      const r = await ask(body);
      if (status) expect(r.row.status).toBe(status);
      else expect(r.status).toBe(400);
      if (status !== 'success') expect(r.body.rows).toBeUndefined();
      expect((await q('SELECT COUNT(*) AS n FROM p1c2_types'))[0].n).toBe(3);
    });
  });
});
