// tests/devToolsP1c2b.mysql.test.js
//
/**
 * MCP OAuth P1c-2b on REAL MySQL: the shared read-only SQL and settings
 * bodies (services/devTools/readonlySql.js, settings.js) called for a
 * CONNECTION (routes/mcp.js grantSql / grantSettings) and for a session key,
 * on a real read-only pool logged in as an account of this suite's own.
 *
 * ── GATED ON YC_P1C2B_MYSQL_URL — SKIPPED OTHERWISE ─────────────────────────
 *   YC_P1C2B_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_p1c2b_test npx jest tests/devToolsP1c2b.mysql.test.js --runInBand
 * A scratch server only: the URL needs an explicit port that is not 3306 (on a
 * dev machine 3306 is production) and a database matching /^[a-z0-9_]+_test$/
 * (tests/helpers/twinUrl.js), or the suite is skipped with nothing connected.
 * Give it its OWN database (not tests/devToolsP1c2.mysql.test.js's): it DROPS
 * and recreates readonly_query_log, readonly_api_keys, mcp_grants,
 * app_settings, user_secrets, casey_chats and its own p1c2b_* tables.
 * It needs an account that may CREATE USER and GRANT (root on the scratch
 * server): it makes ONE account of its own, named for this process with a
 * password made at run time, and drops it. It takes no server-wide lock and
 * changes no global.
 *
 * The pre-migration readonly_query_log is the same FROZEN copy of
 * production's definition the P1c-2 twin starts from; the post-migration one
 * is what scripts/readonlyQueryLogGrant.js's exported run() makes of it.
 *
 * WHAT IS LOCKED (what a scripted pool cannot prove)
 *   - A connection gets the rows a session key gets: every column type, every
 *     value parameter, the row cap, the session time limit and the engine's
 *     3024, compared answer for answer.
 *   - The log row as the table holds it. AFTER the migration: a connection's
 *     row has grant_id and a NULL api_key_id; a key's the reverse. BEFORE it:
 *     the engine refuses a connection's row (no such column), and because
 *     that row is written FIRST (P1c-3a) the statement is not run and the
 *     connection is answered 503 — one console line, nothing written. A
 *     key's row still lands, and a key is answered as it always was.
 *   - The tiers on a real account that could read everything: the sensitive
 *     table is read only with `sensitive: true`; the secret ones never.
 *   - The settings read: the ENGINE blanks a secret row's value (the one
 *     statement, run as the read-only account), and the row is then withheld.
 *   - Fresh rights: a database-wide right taken away stays with an open
 *     connection until its next USE (shown), and both callers' next query on
 *     that same pooled connection is refused — with the account's name taken
 *     out of what the caller is told.
 */
'use strict';

jest.setTimeout(60000);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'p1c2b-mysql-test-secret';

const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');

// The implicit tenant's pools are the twin's (set in beforeAll, port-checked by twinUrl); the report pool is never real.
let mockRwPool = null;
let mockRoPool = null;
jest.mock('../startup/db', () => ({ query: (...a) => mockRwPool.query(...a), getConnection: (...a) => mockRwPool.getConnection(...a) }));
jest.mock('../startup/dbReadonly', () => ({ query: (...a) => mockRoPool.query(...a), getConnection: (...a) => mockRoPool.getConnection(...a) }));
jest.mock('../startup/dbReport', () => ({
  query: async () => { throw new Error('twin: the report pool is not used'); },
  getConnection: async () => { throw new Error('twin: the report pool is not used'); },
}));

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_P1C2B_MYSQL_URL);
if (!TWIN.ok && process.env.YC_P1C2B_MYSQL_URL) {
  console.warn(`[devToolsP1c2b.mysql] YC_P1C2B_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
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

d('MCP OAuth P1c-2b on real MySQL', () => {
  let conn;                       // root on the scratch database: fixtures, GRANT / REVOKE, reading the log back
  let account = null;             // this suite's own read-only account
  let errors;                     // console.error lines
  const q = async (sql, p) => (await conn.query(sql, p))[0];
  const TABLES = ['readonly_query_log', 'readonly_api_keys', 'mcp_grants', 'app_settings', 'user_secrets', 'casey_chats', 'p1c2b_types', 'p1c2b_other'];
  const tenant = require('../lib/tenant');
  const roGrants = require('../lib/roGrants');
  const readonlySql = require('../services/devTools/readonlySql');
  const settingsRead = require('../services/devTools/settings');
  const mcpRoute = require('../routes/mcp');
  const readonlyRoute = require('../routes/api.readonly');

  const CLIENT = { ip: '203.0.113.9', userAgent: 'twin-key/1.0' };
  const grantReq = () => ({
    tenant: tenant.implicit(), auth: { type: 'jwt', userId: 7, username: 'staff.person', mcpGrant: { id: 41, clientId: 3, levels: ['read'] } },
    headers: { 'user-agent': 'twin-ai/1.0' }, socket: { remoteAddress: '203.0.113.20' }, ip: '203.0.113.20',
  });
  /** The two callers, through the same pools: a connection (routes/mcp.js) and a session key (what the route hands in). */
  const asGrant = (args) => mcpRoute.grantSql(grantReq(), args);
  const asKey = ({ sensitive, ...args }) => readonlySql.run({ ...readonlyRoute.poolsOf({ tenant: tenant.implicit() }), caller: { apiKeyId: 91 }, sensitive: sensitive === true, client: CLIENT, ...args });
  const wire = (out) => JSON.parse(JSON.stringify(out));                    // as res.json sends it
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const lastId = async () => Number((await q('SELECT COALESCE(MAX(id), 0) AS n FROM readonly_query_log'))[0].n);
  /**
   * The log is fire-and-forget, so both ends wait, bounded. logCount(): the
   * newest id once an earlier test's rows have stopped arriving (the same
   * answer twice, 80 ms apart). logged(mark, n): the n rows after it, by id —
   * two callers' rows may land in either order.
   */
  async function logCount() {
    let a = await lastId();
    for (let i = 0; i < 25; i += 1) { await pause(80); const b = await lastId(); if (b === a) return a; a = b; }
    throw new Error('twin: the log never went quiet');
  }
  async function logged(mark, n) {
    let rows = [];
    for (let i = 0; i < 150; i += 1) {
      rows = await q('SELECT * FROM readonly_query_log WHERE id > ? ORDER BY id', [mark]);
      if (rows.length >= n) break;
      await pause(20);
    }
    expect(rows).toHaveLength(n);
    return rows;
  }

  async function logTable({ migrated }) {
    await q('DROP TABLE IF EXISTS readonly_query_log');
    await q(OLD_LOG);
    if (migrated) {
      const out = [];
      await require('../scripts/readonlyQueryLogGrant').run(conn, { apply: true, log: (s) => out.push(String(s)) });
      expect(out.map((l) => l.trim()).filter((l) => /^(GO|NO-GO)\b/.test(l))).toEqual([expect.stringMatching(/^GO\b/)]);
    }
  }

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS ${t}`);
    await q('CREATE TABLE readonly_api_keys (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, label varchar(255)) ENGINE=InnoDB');
    await q('CREATE TABLE mcp_grants (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, user_id tinyint NOT NULL) ENGINE=InnoDB');
    await q("INSERT INTO readonly_api_keys (id, label) VALUES (91, 'twin key')");
    await q('INSERT INTO mcp_grants (id, user_id) VALUES (41, 7)');
    await logTable({ migrated: true });
    await q(`CREATE TABLE p1c2b_types (
      id int NOT NULL PRIMARY KEY, big bigint, amt decimal(10,2), d date, dt datetime, ts timestamp NULL, flag tinyint(1),
      j json, txt varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci, bin varbinary(8), n int
    ) ENGINE=InnoDB`);
    await q(`INSERT INTO p1c2b_types VALUES
      (1, 9007199254740993, 12.50, '2031-02-03', '2031-02-03 04:05:06', '2031-02-03 04:05:06', 1, '{"a": [1, 2]}', 'it''s 100% ? fine', x'00ff10', NULL),
      (2, -5, 0.00, NULL, NULL, NULL, 0, NULL, 'Plain', NULL, 7),
      (3, 3, 3.30, '2031-12-31', '2031-12-31 23:59:59', NULL, 1, '[]', 'plain', x'41', 0)`);
    await q('CREATE TABLE p1c2b_other (id int NOT NULL PRIMARY KEY) ENGINE=InnoDB');
    await q('INSERT INTO p1c2b_other VALUES (1), (2)');
    await q('CREATE TABLE casey_chats (id int NOT NULL PRIMARY KEY, title varchar(50)) ENGINE=InnoDB');
    await q("INSERT INTO casey_chats VALUES (1, 'a made-up chat')");
    await q('CREATE TABLE user_secrets (user_id int NOT NULL PRIMARY KEY, password_hash varchar(60)) ENGINE=InnoDB');
    await q("INSERT INTO user_secrets VALUES (1, 'not-a-real-hash')");
    await q('CREATE TABLE app_settings (`key` varchar(100) NOT NULL PRIMARY KEY, `value` text, is_secret tinyint(1) NOT NULL DEFAULT 0, is_editable tinyint(1) NOT NULL DEFAULT 1, updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB');
    await q(`INSERT INTO app_settings (\`key\`, \`value\`, is_secret, is_editable, updated_at) VALUES
      ('firm_timezone', 'America/Chicago', 0, 1, '2031-01-01 00:00:00'),
      ('unit_flagged', 'the-engine-must-blank-this', 1, 1, '2031-01-01 00:00:00'),
      ('unit_free', 'shown', 0, 1, '2031-01-01 00:00:00'),
      ('unit_locked', 'not-editable', 0, 0, '2031-01-01 00:00:00')`);

    // ONE account of this suite's own: a database-wide SELECT on this database, as the account held before the per-table switch.
    const name = `p1c2b_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
    const password = crypto.randomBytes(18).toString('base64url');
    await q("CREATE USER ?@'%' IDENTIFIED BY ?", [name, password]);
    account = name;
    await q(`GRANT SELECT ON \`${TWIN.config.database}\`.* TO ?@'%'`, [name]);
    mockRwPool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 2 });
    mockRoPool = require('../lib/dbPoolFactory').buildReadonly({ target: { config: { host: TWIN.config.host, port: TWIN.config.port } }, user: name, password, database: TWIN.config.database });
  });
  afterAll(async () => {
    if (conn && mockRwPool) await logCount().catch(() => {});   // the last test's rows land before their pool is closed
    if (mockRoPool) await mockRoPool.end().catch(() => {});
    if (mockRwPool) await mockRwPool.end().catch(() => {});
    if (conn) {
      if (account) await conn.query("DROP USER IF EXISTS ?@'%'", [account]).catch(() => {});
      for (const t of TABLES) await conn.query(`DROP TABLE IF EXISTS ${t}`).catch(() => {});
      await conn.end();
    }
  });
  beforeEach(() => { errors = []; jest.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.map(String).join(' ')); }); });
  afterEach(() => { jest.restoreAllMocks(); });

  test('the pool is the suite\'s own account on the scratch server, and the upkeep issues nothing off the production service', async () => {
    const [[who]] = await mockRoPool.query('SELECT CURRENT_USER() AS u, DATABASE() AS db, @@port AS port');
    expect(who).toEqual({ u: `${account}@%`, db: TWIN.config.database, port: String(TWIN.config.port) });   // bigNumberStrings: a system variable is text
    expect(who.port).not.toBe('3306');
    expect(process.env.K_SERVICE).toBeUndefined();
    expect(await roGrants.reconcileSoon(mockRwPool, mockRoPool)).toEqual({ skipped: 'not the production service' });
  });

  describe('a connection gets what a session key gets', () => {
    const CASES = [
      ['every column type', { sql: 'SELECT * FROM p1c2b_types ORDER BY id' }, null],   // a third value always: jest hands a short row a done callback
      ['a string with a quote, a percent and question marks', { sql: 'SELECT id FROM p1c2b_types WHERE txt = ?', params: ["it's 100% ? fine"] }, [1]],
      ['the column\'s collation decides (case-insensitive)', { sql: 'SELECT id FROM p1c2b_types WHERE txt = ? ORDER BY id', params: ['PLAIN'] }, [2, 3]],
      ['a number in text, as the engine compares it', { sql: 'SELECT id FROM p1c2b_types WHERE id = ?', params: ['2'] }, [2]],
      ['true', { sql: 'SELECT id FROM p1c2b_types WHERE flag = ? ORDER BY id', params: [true] }, [1, 3]],
      ['null with <=>', { sql: 'SELECT id FROM p1c2b_types WHERE n <=> ?', params: [null] }, [1]],
      ['null with = matches nothing', { sql: 'SELECT id FROM p1c2b_types WHERE n = ?', params: [null] }, []],
      ['a date as text', { sql: 'SELECT id FROM p1c2b_types WHERE d >= ? ORDER BY id', params: ['2031-02-03'] }, [1, 3]],
      ['a decimal', { sql: 'SELECT id FROM p1c2b_types WHERE amt > ? ORDER BY id', params: [3.25] }, [1, 3]],
      ['a value that spells SQL stays a value', { sql: 'SELECT id FROM p1c2b_types WHERE txt = ?', params: ["x' OR '1'='1"] }, []],
      ['the row cap', { sql: 'SELECT id FROM p1c2b_types ORDER BY id', maxRows: 2 }, [1, 2]],
      ['a column that is not there', { sql: 'SELECT nope FROM p1c2b_types' }, null],
      ['a write', { sql: 'DELETE FROM p1c2b_types' }, null],
    ];
    test.each(CASES)('%s', async (_what, args, ids) => {
      const before = await logCount();
      const g = wire(await asGrant(args));
      const k = wire(await asKey(args));
      const strip = (o) => ({ ...o, body: { ...o.body, durationMs: undefined } });
      expect(strip(g)).toEqual(strip(k));
      if (ids) expect([g.status, g.body.rows.map((r) => r.id)]).toEqual([200, ids]);
      const rows = await logged(before, 2);
      expect(rows.map((r) => [r.grant_id, r.api_key_id]).sort()).toEqual([[41, null], [null, 91]].sort());
      const same = ({ sql_text, params_json, row_count, status, sensitive_key, error_text }) => ({ sql_text, params_json, row_count, status, sensitive_key, error_text });
      expect(same(rows[0])).toEqual(same(rows[1]));
      expect(rows[0].sql_text).toBe(args.sql || '');
      expect(errors).toEqual([]);
    });

    test('the types, as a connection is sent them', async () => {
      const g = wire(await asGrant({ sql: 'SELECT * FROM p1c2b_types ORDER BY id' }));
      expect(g.body.rows[0]).toEqual({
        id: 1, big: '9007199254740993', amt: '12.50', d: '2031-02-03T00:00:00.000Z', dt: '2031-02-03T04:05:06.000Z', ts: '2031-02-03T04:05:06.000Z',
        flag: 1, j: { a: [1, 2] }, txt: "it's 100% ? fine", bin: { type: 'Buffer', data: [0, 255, 16] }, n: null,
      });
      expect(g.body.fields.map((f) => f.type)).toEqual([3, 8, 246, 10, 12, 7, 1, 245, 253, 253, 3]);
      expect((await asGrant({ sql: 'SELECT nope FROM p1c2b_types' })).body).toEqual({ error: "Unknown column 'nope' in 'field list'", code: 'ER_BAD_FIELD_ERROR' });
      expect((await q('SELECT COUNT(*) AS n FROM p1c2b_types'))[0].n).toBe(3);
    });

    test('the time limit asked for is the session\'s, and a statement past it is the engine\'s 3024', async () => {
      expect((await asGrant({ sql: 'SELECT @@SESSION.MAX_EXECUTION_TIME AS ms', timeoutMs: 1234 })).body.rows).toEqual([{ ms: '1234' }]);
      const before = await logCount();
      const slow = await asGrant({ sql: 'SELECT COUNT(*) FROM information_schema.COLUMNS a, information_schema.COLUMNS b, information_schema.COLUMNS c', timeoutMs: 50 });
      expect([slow.status, slow.body]).toEqual([400, { error: 'Query execution was interrupted, maximum statement execution time exceeded', code: 'ER_QUERY_TIMEOUT' }]);
      expect((await logged(before, 1))[0]).toMatchObject({ grant_id: 41, api_key_id: null, status: 'error', row_count: null });
    });
  });

  describe('the log row, as the table holds it', () => {
    test('AFTER the migration: a connection\'s row has grant_id and a NULL api_key_id, column by column', async () => {
      const before = await logCount();
      const out = await asGrant({ sensitive: true, sql: 'SELECT id FROM p1c2b_types WHERE id > ? ORDER BY id', params: [1] });
      expect(out.status).toBe(200);
      const [row] = await logged(before, 1);
      expect(row).toEqual({
        id: expect.any(Number), api_key_id: null, grant_id: 41, created_at: expect.any(Date), ip: '203.0.113.20', user_agent: 'twin-ai/1.0',
        sql_text: 'SELECT id FROM p1c2b_types WHERE id > ? ORDER BY id', params_json: [1], row_count: 2, duration_ms: expect.any(Number),
        status: 'success', sensitive_key: 1, error_text: null,
      });
    });

    test('BEFORE the migration: a connection is NOT answered and its statement is NOT RUN — its row comes first and the engine refuses it — while a key\'s row still lands', async () => {
      await logCount();                       // an earlier test's rows have landed before the table is replaced
      await logTable({ migrated: false });
      try {
        const NOT_LOGGED = { status: 503, body: { error: 'This call could not be logged, so it was not run. Try again; if it keeps failing, tell IT.', code: 'NOT_LOGGED' } };
        // run, this statement would take 3 rows × 1.2 s: the answer comes back long before that
        const t0 = Date.now();
        const g = await asGrant({ sensitive: true, sql: 'SELECT SLEEP(1.2) AS s, id FROM p1c2b_types ORDER BY id' });
        expect(g).toEqual(NOT_LOGGED);
        expect(Date.now() - t0).toBeLessThan(1000);
        const s = await mcpRoute.grantSettings(grantReq(), {});
        expect(s).toEqual(NOT_LOGGED);
        for (let i = 0; i < 150 && errors.length < 2; i += 1) await new Promise((r) => setTimeout(r, 20));   // bounded
        expect(errors).toEqual([
          "[api.readonly] query-log insert failed: Unknown column 'grant_id' in 'field list'",
          "[api.readonly] query-log insert failed: Unknown column 'grant_id' in 'field list'",
        ]);
        await pause(200);
        expect(await q('SELECT COUNT(*) AS n FROM readonly_query_log')).toEqual([{ n: 0 }]);
        const k = await asKey({ sql: 'SELECT id FROM p1c2b_types ORDER BY id' });
        expect(k.status).toBe(200);
        expect((await logged(0, 1)).map((r) => [r.api_key_id, r.status])).toEqual([[91, 'success']]);
        expect(errors).toHaveLength(2);
      } finally {
        await pause(200);
        await logTable({ migrated: true });
      }
    });
  });

  describe('the tiers, on an account that could read everything', () => {
    test('the account itself can read the sensitive and the secret table — the refusals below are the check\'s, not the engine\'s', async () => {
      expect((await mockRoPool.query('SELECT title FROM casey_chats'))[0]).toEqual([{ title: 'a made-up chat' }]);
      expect((await mockRoPool.query('SELECT COUNT(*) AS n FROM user_secrets'))[0]).toEqual([{ n: '1' }]);   // the read-only pool: a COUNT is text (bigNumberStrings)
    });

    test.each([[undefined], [false], ['true'], [1]])('sensitive %p: the sensitive table is refused to a connection, and the row says so', async (sensitive) => {
      const before = await logCount();
      const out = await asGrant({ sensitive, sql: 'SELECT title FROM p1c2b_types t JOIN casey_chats c ON c.id = t.id' });
      expect(out).toEqual({ status: 403, body: { error: 'casey_chats is not readable on this connection', table: 'casey_chats' } });
      expect((await logged(before, 1))[0]).toMatchObject({ grant_id: 41, api_key_id: null, status: 'rejected_sensitive_table', sensitive_key: 0, row_count: null });
    });

    test('sensitive true: read', async () => {
      const out = await asGrant({ sensitive: true, sql: 'SELECT title FROM casey_chats' });
      expect([out.status, out.body.rows]).toEqual([200, [{ title: 'a made-up chat' }]]);
    });

    test.each([['user_secrets'], ['app_settings']])('the secret tier, %s: refused to both callers whatever they were handed', async (table) => {
      for (const ask of [asGrant, asKey]) {
        const out = await ask({ sensitive: true, sql: `SELECT * FROM ${table}` });
        expect([out.status, out.body]).toEqual([400, { error: `${table} is not readable through this endpoint (use the SU db console)` }]);
      }
    });
  });

  describe('the settings read', () => {
    test('the one statement, run as the read-only account: the ENGINE blanks a secret row\'s value', async () => {
      const [rows] = await mockRoPool.query(settingsRead.SETTINGS_SQL);
      expect(rows.map((r) => [r.key, r.value, r.is_secret, r.is_editable])).toEqual([
        ['firm_timezone', 'America/Chicago', 0, 1], ['unit_flagged', null, 1, 1], ['unit_free', 'shown', 0, 1], ['unit_locked', 'not-editable', 0, 0],
      ]);
      expect(rows[0].updated_at).toBeInstanceOf(Date);
    });

    test('a connection and a session key get the same list: no secret row, no row the registry withholds, nothing uneditable and unregistered', async () => {
      const before = await logCount();
      const g = wire(await mcpRoute.grantSettings(grantReq(), {}));
      const k = wire(await settingsRead.read({ ...readonlyRoute.poolsOf({ tenant: tenant.implicit() }), caller: { apiKeyId: 91 }, sensitive: false, client: CLIENT }));
      expect(g.status).toBe(200);
      expect(g.body.settings).toEqual(k.body.settings);
      expect(g.body.settings.map((s) => [s.key, s.value])).toEqual([['firm_timezone', 'America/Chicago'], ['unit_free', 'shown']]);
      expect(g.body.settings[0].updated_at).toBe('2031-01-01T00:00:00.000Z');
      expect(JSON.stringify(g)).not.toMatch(/must-blank|not-editable/);
      const rows = await logged(before, 2);
      expect(rows.map((r) => [r.grant_id, r.api_key_id, r.sql_text, r.row_count, r.status, r.sensitive_key]).sort((a, b) => (a[0] === null) - (b[0] === null))).toEqual([
        [41, null, 'GET /api/readonly/settings', 2, 'success', 0], [null, 91, 'GET /api/readonly/settings', 2, 'success', 0],
      ]);
    });
  });

  // LAST: it takes the account's database-wide right away for good.
  describe('fresh rights', () => {
    test('a database-wide right taken away stays with an open connection until its next USE — and both callers\' next query on it is refused', async () => {
      const held = await mockRoPool.getConnection();
      const id = held.threadId;
      try {
        expect((await held.query('SELECT COUNT(*) AS n FROM p1c2b_other'))[0]).toEqual([{ n: '2' }]);
        await q(`REVOKE SELECT ON \`${TWIN.config.database}\`.* FROM ?@'%'`, [account]);
        await q(`GRANT SELECT ON \`${TWIN.config.database}\`.p1c2b_types TO ?@'%'`, [account]);
        // the reason freshRights exists: the open connection still reads the table it no longer has
        expect((await held.query('SELECT COUNT(*) AS n FROM p1c2b_other'))[0]).toEqual([{ n: '2' }]);
      } finally {
        held.release();
      }
      for (const [ask, col] of [[asGrant, 'grant_id'], [asKey, 'api_key_id']]) {
        const before = await logCount();
        const same = await ask({ sql: 'SELECT CONNECTION_ID() AS id' });
        expect(same.body.rows).toEqual([{ id: String(id) }]);                              // the very connection that still held the old right
        const out = await ask({ sql: 'SELECT COUNT(*) AS n FROM p1c2b_other' });
        expect(out).toEqual({ status: 400, body: {
          error: `SELECT command denied for table 'p1c2b_other' — a table created in the last minute becomes readable shortly; a withheld table never does`,
          code: 'ER_TABLEACCESS_DENIED_ERROR',
        } });
        expect(JSON.stringify(out)).not.toContain(account);
        const refused = (await logged(before, 2)).filter((r) => r.status === 'error');
        expect(refused).toHaveLength(1);
        expect(refused[0]).toMatchObject({ sql_text: 'SELECT COUNT(*) AS n FROM p1c2b_other', [col]: col === 'grant_id' ? 41 : 91 });
        expect(refused[0].error_text).toContain(account);                      // the log keeps the engine's own words
        const still = await ask({ sql: 'SELECT COUNT(*) AS n FROM p1c2b_types' });
        expect([still.status, still.body.rows]).toEqual([200, [{ n: '3' }]]);
      }
    });
  });
});
