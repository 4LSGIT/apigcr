// tests/mcpDevLevel.mysql.test.js
//
/**
 * MCP OAuth P1c-3a on REAL MySQL — the developer level of a connection: its
 * row and 30-day clock (services/mcpOauthTokens tickDev / removeLevel /
 * devState), the judgement /mcp makes of it on every request (resolveAccess),
 * and its tools (services/mcp/grantTools.js over routes/mcp.js grantCtx) with
 * both logs on the production table definitions.
 *
 * ── GATED ON YC_P1C3A_MYSQL_URL — SKIPPED OTHERWISE ─────────────────────────
 *   YC_P1C3A_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_p1c3a_test npx jest tests/mcpDevLevel.mysql.test.js --runInBand
 * A scratch server only: the URL needs an explicit port that is not 3306 (on a
 * dev machine 3306 is production) and a database matching /^[a-z0-9_]+_test$/
 * (tests/helpers/twinUrl.js), or the suite is skipped with nothing connected.
 * Give it its OWN database: it DROPS and recreates the six mcp_* tables,
 * users, user_secrets, readonly_api_keys, readonly_query_log, rw_scratch,
 * app_settings and casey_chats. It needs an account that may CREATE USER and
 * GRANT (root on the scratch server): it makes ONE read-only account of its
 * own, named for this process with a password made at run time, and drops it.
 * It takes no server-wide lock and changes no global.
 *
 * The level HAS SHIPPED (P1c-3b: lib/mcpLevels.js lists `dev`). Every block
 * but the first runs on the code as it stands; the first takes the level off
 * the list — replacing lib/mcpLevels.isShipped inside jest's own module
 * registry for the length of a test, the only way there is — and shows what
 * an edit to that one line would leave.
 *
 * THE CLOCK is MySQL's. The clock block runs on a pool of ONE connection whose
 * session `timestamp` the test sets, so "exactly 30 days" is an exact second
 * and nothing waits or races.
 *
 * WHAT IS LOCKED (what a scripted pool cannot prove)
 *   - the row a tick writes, its expiry to the second, a re-tick starting the
 *     clock over, and that a lapsed or removed level ends nothing else;
 *   - every refusal of a tick under the real locks, each leaving no row;
 *   - per-call judgement: the role taken away closes the next call; a person
 *     disabled, and a password change, END the connection that holds the level;
 *   - the tools on the engine: the sensitive tier read, the secret tier and a
 *     write refused, scratch written through the one statement — with the rows
 *     mcp_call_log and readonly_query_log hold for each, under the connection;
 *   - fail closed: on a readonly_query_log that has no grant_id column (what
 *     production holds until scripts/readonlyQueryLogGrant.js has run) a
 *     connection's call is NOT run — nothing read, nothing stored or deleted.
 *
 * Every person, app and value here is made up. lib/credentialCrypto is real;
 * its key is random, made at run time.
 */
'use strict';

jest.setTimeout(60000);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'p1c3a-mysql-test-secret';

const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');
const M = require('../scripts/mcpOauthP1a1Migrate');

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
const TWIN = checkTwinUrl(process.env.YC_P1C3A_MYSQL_URL);
if (!TWIN.ok && process.env.YC_P1C3A_MYSQL_URL) {
  console.warn(`[mcpDevLevel.mysql] YC_P1C3A_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

const APP = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const RESOURCE = `https://${APP}/mcp`;
const back = (href) => { const [base, qs = ''] = String(href).split('?'); return { base, searchParams: new URLSearchParams(qs) }; };
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
const DAY = 86400;

// production's readonly_query_log BEFORE scripts/readonlyQueryLogGrant.js (the frozen copy the P1c-2 twins start from)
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

d('the developer level of a connection on real MySQL', () => {
  let conn;                       // root on the scratch database: fixtures, reading the logs back
  let pool;                       // the app's read-write pool (also what startup/db answers with)
  let frozen;                     // ONE connection whose clock the test sets
  let account = null;             // this suite's own read-only account
  let errors;                     // console.error lines
  let svc; let T; let G; let mcpRoute; let tenant; let levels;
  let clientRow;
  const savedEnv = { key: process.env.CREDENTIALS_ENCRYPTION_KEY, ver: process.env.JWT_VERSION };
  const q = async (sql, p) => (await conn.query(sql, p))[0];
  const OWN = ['readonly_query_log', 'readonly_api_keys', 'rw_scratch', 'app_settings', 'casey_chats', 'user_secrets', 'p1c3a_big'];
  const dropAll = async () => {
    for (const t of OWN) await q(`DROP TABLE IF EXISTS ${t}`);
    for (const t of M.TABLES.slice().reverse()) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('DROP TABLE IF EXISTS users');
  };
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));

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
    process.env.CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    delete process.env.JWT_VERSION;
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await q(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00'`);
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    await dropAll();
    for (const { sql } of M.plan()) await q(sql);
    // the columns the connector reads, typed as production's (ref/database.sql): `roles` is a SET, `user` a tinyint
    await q(`CREATE TABLE users (
      user tinyint NOT NULL PRIMARY KEY, username varchar(50) NOT NULL, user_type tinyint(1) NOT NULL DEFAULT '1', user_auth varchar(20) NOT NULL,
      roles set('it','admin','staff','attorney','automation','form_dev','su') NOT NULL DEFAULT '',
      password_version int unsigned NOT NULL DEFAULT 0)`);
    await q(`CREATE TABLE user_secrets (
      user tinyint NOT NULL PRIMARY KEY, password_hash varchar(255) DEFAULT NULL,
      reset_token varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL, reset_expires datetime DEFAULT NULL) ENGINE=InnoDB`);
    await q('CREATE TABLE readonly_api_keys (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, label varchar(255)) ENGINE=InnoDB');
    await q("INSERT INTO readonly_api_keys (id, label) VALUES (91, 'twin key')");   // the migration proves a session key's INSERT with it
    await logTable({ migrated: true });
    // production's definition (ref/database.sql), its keys included: the upsert rests on uq_ns_k
    await q(`CREATE TABLE rw_scratch (
      id bigint NOT NULL AUTO_INCREMENT,
      ns varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'default',
      k varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL,
      v mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci,
      meta json DEFAULT NULL,
      created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id), UNIQUE KEY uq_ns_k (ns, k), KEY idx_ns_upd (ns, updated_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`);
    await q('CREATE TABLE casey_chats (id int NOT NULL PRIMARY KEY, title varchar(50)) ENGINE=InnoDB');
    await q("INSERT INTO casey_chats VALUES (1, 'a made-up chat')");
    await q('CREATE TABLE p1c3a_big (id int NOT NULL PRIMARY KEY, big bigint) ENGINE=InnoDB');
    await q('INSERT INTO p1c3a_big VALUES (1, 9007199254740993)');
    await q('CREATE TABLE app_settings (`key` varchar(100) NOT NULL PRIMARY KEY, `value` text, is_secret tinyint(1) NOT NULL DEFAULT 0, is_editable tinyint(1) NOT NULL DEFAULT 1, updated_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB');
    await q(`INSERT INTO app_settings (\`key\`, \`value\`, is_secret, is_editable, updated_at) VALUES
      ('firm_timezone', 'America/Chicago', 0, 1, '2031-01-01 00:00:00'),
      ('unit_flagged', 'the-engine-must-blank-this', 1, 1, '2031-01-01 00:00:00')`);

    // ONE account of this suite's own: SELECT on this database and nothing else
    const name = `p1c3a_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
    const password = crypto.randomBytes(18).toString('base64url');
    await q("CREATE USER ?@'%' IDENTIFIED BY ?", [name, password]);
    account = name;
    await q(`GRANT SELECT ON \`${TWIN.config.database}\`.* TO ?@'%'`, [name]);

    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 6, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    frozen = mysql.createPool({ ...TWIN.config, connectionLimit: 1, timezone: 'Z' });
    frozen.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    mockRwPool = pool;
    mockRoPool = require('../lib/dbPoolFactory').buildReadonly({ target: { config: { host: TWIN.config.host, port: TWIN.config.port } }, user: name, password, database: TWIN.config.database });

    svc = require('../services/mcpOauthService');
    T = require('../services/mcpOauthTokens');
    G = require('../services/mcp/grantTools');
    mcpRoute = require('../routes/mcp');
    tenant = require('../lib/tenant');
    levels = require('../lib/mcpLevels');
  });
  afterAll(async () => {
    if (savedEnv.key === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY; else process.env.CREDENTIALS_ENCRYPTION_KEY = savedEnv.key;
    if (savedEnv.ver === undefined) delete process.env.JWT_VERSION; else process.env.JWT_VERSION = savedEnv.ver;
    await pause(200);                                            // a refused statement's row is written beside the answer
    if (mockRoPool) await mockRoPool.end().catch(() => {});
    if (frozen) await frozen.end().catch(() => {});
    if (pool) await pool.end().catch(() => {});
    if (conn) {
      if (account) await conn.query("DROP USER IF EXISTS ?@'%'", [account]).catch(() => {});
      await dropAll().catch(() => {});
      await conn.end();
    }
  });
  beforeEach(async () => {
    delete process.env.JWT_VERSION;
    errors = [];
    jest.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.map(String).join(' ')); });
    for (const t of ['readonly_query_log', 'mcp_call_log', 'mcp_tokens', 'mcp_grant_levels', 'mcp_grants', 'mcp_auth_requests', 'mcp_clients', 'user_secrets', 'users', 'rw_scratch']) await q(`DELETE FROM ${t}`);
    await q("INSERT INTO users (user, username, user_auth, roles) VALUES (6, 'root.person', 'authorized', 'it,admin,staff,su'), (7, 'staff.person', 'authorized', 'staff,attorney'), (9, 'other.root', 'authorized', 'staff,su')");
    const r = await q("INSERT INTO mcp_clients (client_id, client_name, redirect_uris, fetched_at) VALUES (?, 'Example AI', ?, UTC_TIMESTAMP())", [CLIENT, JSON.stringify([CB])]);
    clientRow = r.insertId;
  });
  afterEach(() => { jest.restoreAllMocks(); });

  // The level is shipped in the source: nothing is replaced, and the test would say so if that line changed.
  const ship = () => { expect([levels.isShipped('dev'), levels.LEVELS_SHIPPED.slice()]).toEqual([true, ['read', 'write', 'dev']]); };
  const unship = () => jest.spyOn(levels, 'isShipped').mockImplementation((l) => l === 'read');

  /** A real connection of `userId` holding `read`: consent → code → the token pair. */
  async function connected(userId = 6, passwordVersion = 0) {
    const requestId = await svc.createAuthRequest(pool, { mcpClientId: clientRow, redirectUri: CB, codeChallenge: CHALLENGE, resource: RESOURCE, scope: 'read', state: 'st-1', host: APP, ip: '198.51.100.4', userAgent: 'jest' });
    const a = await T.approveRequest(pool, { host: APP, requestId, userId, levels: ['read'], passwordVersion });
    expect(a.ok).toBe(true);
    const x = await T.exchangeCode(pool, { code: back(a.redirectUrl).searchParams.get('code'), clientId: CLIENT, host: APP, redirectUri: CB, codeVerifier: VERIFIER, resource: RESOURCE });
    expect(x.ok).toBe(true);
    // its keys outlive every clock a test sets (the tests that measure a key's own time set it themselves)
    await q("UPDATE mcp_tokens SET expires_at = '2099-01-01 00:00:00' WHERE grant_id = ? AND spent_at IS NULL", [a.grantId]);
    return { grantId: a.grantId, userId, ...x.body };
  }
  const tick = (c, over = {}) => T.tickDev(pool, { grantId: c.grantId, userId: c.userId, host: APP, passwordVersion: 0, ...over });
  /** A connection of `userId` with the developer level ticked. */
  async function opened(userId = 6) {
    const c = await connected(userId);
    expect(await tick(c)).toMatchObject({ ok: true, renewed: false });
    return c;
  }
  const ask = (c, db = pool) => T.resolveAccess(db, { token: c.access_token, host: APP, mode: 'on' });
  /** approveRequest with the developer level in any place or shape: refused as `levels`, and nothing of the approval is written. */
  async function refusesDevAtApproval() {
    for (const levelsAsked of [['dev'], ['read', 'dev'], ['dev', 'read'], ['read', 'write', 'dev'], ['read', ['dev']], [['read', 'dev']], ['read', 'DEV'], ['read', 'dev '], ['read', { toString: () => 'dev' }]]) {
      const requestId = await svc.createAuthRequest(pool, { mcpClientId: clientRow, redirectUri: CB, codeChallenge: CHALLENGE, resource: RESOURCE, scope: 'read', state: 'st-1', host: APP, ip: '198.51.100.4', userAgent: 'jest' });
      expect([levelsAsked, await T.approveRequest(pool, { host: APP, requestId, userId: 6, levels: levelsAsked, passwordVersion: 0 })]).toEqual([levelsAsked, { ok: false, reason: 'levels' }]);
      // the same request is still open: the levels without `dev` are approved on it
      expect((await q('SELECT COUNT(*) AS n FROM mcp_auth_requests WHERE used_at IS NULL'))[0].n).toBeGreaterThanOrEqual(1);
    }
    expect(await q('SELECT COUNT(*) AS n FROM mcp_grants')).toEqual([{ n: 0 }]);
    expect(await q('SELECT COUNT(*) AS n FROM mcp_grant_levels')).toEqual([{ n: 0 }]);
    expect(await q("SELECT COUNT(*) AS n FROM mcp_tokens")).toEqual([{ n: 0 }]);
  }
  const state = (c, db = pool) => T.devState(db, { grantId: c.grantId, userId: c.userId });
  const levelRow = async (c) => (await q("SELECT *, TIMESTAMPDIFF(SECOND, granted_at, expires_at) AS span FROM mcp_grant_levels WHERE grant_id = ? AND level = 'dev'", [c.grantId]))[0];
  const grantRow = async (c) => (await q('SELECT * FROM mcp_grants WHERE id = ?', [c.grantId]))[0];

  /** One tool call as /mcp makes it: the gate's read of the connection NOW, then the tool layer on that request's context. */
  async function call(c, name, args) {
    const r = await ask(c);
    expect(r.ok).toBe(true);
    const req = {
      tenant: tenant.implicit(), db: pool, app: null, mcpConnection: null,
      auth: { type: 'jwt', userId: r.user.id, username: r.user.username, mcpGrant: Object.freeze({ id: r.grant.id, clientId: r.grant.clientId, levels: r.grant.levels }) },
      headers: { 'user-agent': 'twin-ai/1.0' }, socket: { remoteAddress: '203.0.113.20' }, ip: '203.0.113.20',
    };
    return G.callFor(req.auth, mcpRoute.grantCtx(req), name, args);
  }
  const text = (r) => r.content[0].text;
  const data = (r) => { const t = text(r); return JSON.parse(t.slice(t.indexOf('{'))); };
  const calls = () => q('SELECT tool, outcome, http_status, error, grant_id, user_id, finished_at, args FROM mcp_call_log ORDER BY id');
  /** readonly_query_log, once `n` rows are there (a refused statement's row is written beside the answer: bounded wait). */
  async function queryLog(n) {
    let rows = [];
    for (let i = 0; i < 150; i += 1) {
      rows = await q('SELECT * FROM readonly_query_log ORDER BY id');
      if (rows.length >= n) break;
      await pause(20);
    }
    expect(rows).toHaveLength(n);
    return rows;
  }

  // ───────────────────────────────────────────────────────────────────────
  describe('were the level taken off the list: a tick is refused and a row opens nothing', () => {
    test('this run is on the scratch server, as the suite\'s own accounts', async () => {
      const [[who]] = await mockRoPool.query('SELECT CURRENT_USER() AS u, DATABASE() AS db, @@port AS port');
      expect(who).toEqual({ u: `${account}@%`, db: TWIN.config.database, port: String(TWIN.config.port) });
      expect(who.port).not.toBe('3306');
      expect(levels.isShipped('dev')).toBe(true);     // the code as it stands
      unship();
      expect(levels.isShipped('dev')).toBe(false);
    });

    test('a tick is refused and writes nothing; a row that is there anyway opens nothing', async () => {
      unship();
      const c = await connected(6);
      expect(await tick(c)).toEqual({ ok: false, reason: 'not_shipped' });
      expect(await levelRow(c)).toBeUndefined();
      expect(await state(c)).toBe('not_shipped');

      // a live row, written by hand — what a superuser's console could do
      await q("INSERT INTO mcp_grant_levels (grant_id, level, granted_by, expires_at) VALUES (?, 'dev', 6, UTC_TIMESTAMP() + INTERVAL 30 DAY)", [c.grantId]);
      expect((await ask(c)).grant.levels).toEqual(['read']);
      expect(await state(c)).toBe('not_shipped');
      const r = await call(c, 'readonly_sql', { sql: 'SELECT 1 AS one' });
      expect([r.isError, text(r)]).toEqual([true, 'unknown tool "readonly_sql"']);
      const never = await call(c, 'no_such_tool', {});
      expect(text(never)).toBe('unknown tool "no_such_tool"');
      expect(await calls()).toEqual([
        expect.objectContaining({ tool: 'readonly_sql', outcome: 'refused', error: 'unknown tool "readonly_sql" (its level is not offered)' }),
        expect.objectContaining({ tool: 'no_such_tool', outcome: 'refused', error: 'unknown tool "no_such_tool"' }),
      ]);
      expect(await queryLog(0)).toEqual([]);
    });

    test('an approval never carries the level: refused in the service, nothing written, the request still open', async () => {
      await refusesDevAtApproval();
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  describe('held shipped: an approval and a row without an end date', () => {
    beforeEach(() => { ship(); });

    test('an approval never carries the level, shipped or not — for the person who may hold it, with the password version right', async () => {
      await refusesDevAtApproval();
    });

    test('a developer row with NO end date (not one this code writes) is not live: the gate, the state, the list and the tools all say so', async () => {
      const c = await connected(6);
      // A FIXTURE row, written by hand: tickDev always sets the end date.
      await q("INSERT INTO mcp_grant_levels (grant_id, level, granted_by, expires_at) VALUES (?, 'dev', 6, NULL)", [c.grantId]);
      expect((await ask(c)).grant.levels).toEqual(['read']);
      expect(await state(c)).toBe('lapsed');
      expect((await T.listGrants(pool, 6))[0].levels).toEqual([{ level: 'read', expiresAt: null }]);   // `read` has no end date and IS live
      const refused = await call(c, 'readonly_sql', { sql: 'SELECT 1 AS one' });
      expect([refused.isError, text(refused)]).toEqual([true, G.DEV_SAY.lapsed]);
      expect(await queryLog(0)).toEqual([]);
      // a tick puts the end date on that same row, and it is live
      expect(await tick(c)).toMatchObject({ ok: true, renewed: false });
      expect((await levelRow(c)).span).toBe(30 * DAY);
      expect((await ask(c)).grant.levels).toEqual(['read', 'dev']);
      // the scope a token answer states leaves the row out too
      const other = await connected(6);
      await q("INSERT INTO mcp_grant_levels (grant_id, level, granted_by, expires_at) VALUES (?, 'dev', 6, NULL)", [other.grantId]);
      expect((await T.refresh(pool, { refreshToken: other.refresh_token, clientId: CLIENT, host: APP })).body.scope).toBe('read');
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  describe('held shipped: the clock', () => {
    const T0 = 1900000000;                                        // a made-up second; every statement of this block runs "then"
    const at = (s) => frozen.query('SET SESSION timestamp = ?', [s]);
    const tickAt = (c, over = {}) => T.tickDev(frozen, { grantId: c.grantId, userId: c.userId, host: APP, passwordVersion: 0, ...over });
    beforeEach(async () => { ship(); await at(T0); });
    afterEach(async () => { await frozen.query('SET SESSION timestamp = DEFAULT'); });

    test('a tick writes the row: 30 days to the second, who ticked it, nothing else on the connection touched', async () => {
      const c = await connected(6);
      const before = await grantRow(c);
      const out = await tickAt(c);
      expect(out).toEqual({ ok: true, grantId: c.grantId, expiresAt: new Date((T0 + 30 * DAY) * 1000), renewed: false });
      const l = await levelRow(c);
      expect([l.span, l.granted_by, l.removed_at, l.expiry_warned_at]).toEqual([30 * DAY, 6, null, null]);
      expect(l.granted_at).toEqual(new Date(T0 * 1000));
      expect(await grantRow(c)).toEqual(before);
      expect((await q("SELECT level, expires_at, removed_at FROM mcp_grant_levels WHERE grant_id = ? AND level = 'read'", [c.grantId]))[0]).toEqual({ level: 'read', expires_at: null, removed_at: null });
    });

    test('live to the last second, lapsed AT 30 days; lapsing ends nothing else', async () => {
      const c = await connected(6);
      await tickAt(c);
      await q("UPDATE mcp_tokens SET expires_at = '2099-01-01 00:00:00' WHERE grant_id = ?", [c.grantId]);   // the token's own hour is not what is measured
      expect(await state(c, frozen)).toBe('live');
      expect((await ask(c, frozen)).grant.levels).toEqual(['read', 'dev']);

      await at(T0 + 30 * DAY - 1);
      expect(await state(c, frozen)).toBe('live');
      expect((await ask(c, frozen)).grant.levels).toEqual(['read', 'dev']);

      await at(T0 + 30 * DAY);
      expect(await state(c, frozen)).toBe('lapsed');
      const r = await ask(c, frozen);
      expect([r.ok, r.grant.levels]).toEqual([true, ['read']]);
      expect((await grantRow(c)).revoked_at).toBeNull();
      const l = await levelRow(c);
      expect([l.removed_at, l.span]).toEqual([null, 30 * DAY]);    // nothing rewrote the row: it just stopped counting
    });

    test('ticked again: the clock starts over from THAT moment — while live (renewed), and after it lapsed', async () => {
      const c = await connected(6);
      await tickAt(c);
      await q('UPDATE mcp_grant_levels SET expiry_warned_at = granted_at WHERE grant_id = ? AND level = ?', [c.grantId, 'dev']);

      await at(T0 + 10 * DAY);
      expect(await tickAt(c)).toEqual({ ok: true, grantId: c.grantId, expiresAt: new Date((T0 + 40 * DAY) * 1000), renewed: true });
      let l = await levelRow(c);
      expect([l.granted_at, l.span, l.expiry_warned_at]).toEqual([new Date((T0 + 10 * DAY) * 1000), 30 * DAY, null]);
      expect((await q('SELECT COUNT(*) AS n FROM mcp_grant_levels WHERE grant_id = ?', [c.grantId]))[0].n).toBe(2);   // one row per level, never a second

      await at(T0 + 40 * DAY);
      expect(await state(c, frozen)).toBe('lapsed');
      expect(await tickAt(c)).toEqual({ ok: true, grantId: c.grantId, expiresAt: new Date((T0 + 70 * DAY) * 1000), renewed: false });
      expect(await state(c, frozen)).toBe('live');
      l = await levelRow(c);
      expect(l.span).toBe(30 * DAY);
    });

    test('removed: off at once, whatever the clock says; ticked again it is back with a new clock', async () => {
      const c = await connected(6);
      await tickAt(c);
      await at(T0 + DAY);
      expect(await T.removeLevel(frozen, { grantId: c.grantId, userId: 6, level: 'dev' })).toEqual({ ok: true, grantId: c.grantId, already: false });
      expect((await levelRow(c)).removed_at).toEqual(new Date((T0 + DAY) * 1000));
      expect(await state(c, frozen)).toBe('removed');
      await q("UPDATE mcp_tokens SET expires_at = '2099-01-01 00:00:00' WHERE grant_id = ?", [c.grantId]);
      expect((await ask(c, frozen)).grant.levels).toEqual(['read']);
      expect(await T.removeLevel(frozen, { grantId: c.grantId, userId: 6, level: 'dev' })).toEqual({ ok: true, grantId: c.grantId, already: true });
      expect((await levelRow(c)).removed_at).toEqual(new Date((T0 + DAY) * 1000));   // the first removal's time stays

      await at(T0 + 2 * DAY);
      expect(await tickAt(c)).toEqual({ ok: true, grantId: c.grantId, expiresAt: new Date((T0 + 32 * DAY) * 1000), renewed: false });
      expect((await levelRow(c)).removed_at).toBeNull();
      expect((await ask(c, frozen)).grant.levels).toEqual(['read', 'dev']);
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  describe('held shipped: who may tick, and who may take it off', () => {
    beforeEach(() => { ship(); });

    test('every refusal of a tick, under the locks — and none writes a row', async () => {
      const mine = await connected(6);
      const theirs = await connected(9);
      const staff = await connected(7);
      const none = async (c) => expect(await levelRow(c)).toBeUndefined();

      // someone else's connection is "no such connection", whoever asks — another superuser included
      expect(await T.tickDev(pool, { grantId: theirs.grantId, userId: 6, host: APP, passwordVersion: 0 })).toEqual({ ok: false, reason: 'not_found' });
      await none(theirs);
      expect(await T.tickDev(pool, { grantId: 2147483000, userId: 6, host: APP, passwordVersion: 0 })).toEqual({ ok: false, reason: 'not_found' });
      // a value that is not a number never reaches the statement
      for (const bad of [String(mine.grantId), [mine.grantId], 0, -1, 1.5, null, undefined, {}]) {
        expect(await T.tickDev(pool, { grantId: bad, userId: 6, host: APP, passwordVersion: 0 })).toEqual({ ok: false, reason: 'not_found' });
      }
      for (const bad of ['6', [6], null, undefined]) {
        expect(await T.tickDev(pool, { grantId: mine.grantId, userId: bad, host: APP, passwordVersion: 0 })).toEqual({ ok: false, reason: 'user' });
      }
      // a person who may not hold the level: their own connection, their own password
      expect(await tick(staff)).toEqual({ ok: false, reason: 'not_allowed' });
      await none(staff);
      // another app host
      expect(await tick(mine, { host: 'app2.example.test' })).toEqual({ ok: false, reason: 'host_mismatch' });
      // a password that is no longer theirs: the version the confirmation was checked against is behind the row's
      await q('UPDATE users SET password_version = 3 WHERE user = 6');
      expect(await tick(mine, { passwordVersion: 2 })).toEqual({ ok: false, reason: 'password_changed' });
      expect(await tick(mine, { passwordVersion: 4 })).toEqual({ ok: false, reason: 'password_changed' });
      expect(await tick(mine, { passwordVersion: '3' })).toEqual({ ok: false, reason: 'password_changed' });
      expect(await tick(mine, { passwordVersion: undefined })).toEqual({ ok: false, reason: 'password_changed' });   // absent is 0, and the row is at 3
      await none(mine);
      // everyone was logged out since the connection was made
      process.env.JWT_VERSION = '5';
      expect(await tick(mine, { passwordVersion: 3 })).toEqual({ ok: false, reason: 'jwt_version' });
      delete process.env.JWT_VERSION;
      // the role taken away, then the person disabled
      await q("UPDATE users SET roles = 'it,admin,staff' WHERE user = 6");
      expect(await tick(mine, { passwordVersion: 3 })).toEqual({ ok: false, reason: 'not_allowed' });
      await q("UPDATE users SET roles = 'it,admin,staff,su', user_auth = 'unauthorized' WHERE user = 6");
      expect(await tick(mine, { passwordVersion: 3 })).toEqual({ ok: false, reason: 'user' });
      await q("UPDATE users SET user_auth = 'authorized' WHERE user = 6");
      // an ended connection
      await T.revokeOne(pool, mine.grantId, { userId: 6, su: false });
      expect(await tick(mine, { passwordVersion: 3 })).toEqual({ ok: false, reason: 'grant_revoked' });
      await none(mine);
      expect((await q("SELECT COUNT(*) AS n FROM mcp_grant_levels WHERE level = 'dev'"))[0].n).toBe(0);

      // and the same person, on a live connection, with the row's own version: ticked
      const again = await connected(6, 3);
      expect(await tick(again, { passwordVersion: 3 })).toMatchObject({ ok: true, renewed: false });
    });

    test('taking a level off: one\'s own, live connection only; a level it never held, a level nobody knows and a list are all "not found"', async () => {
      const mine = await opened(6);
      const theirs = await opened(9);
      const plain = await connected(6);
      expect(await T.removeLevel(pool, { grantId: theirs.grantId, userId: 6, level: 'dev' })).toEqual({ ok: false, reason: 'not_found' });
      expect(await state(theirs)).toBe('live');
      expect(await T.removeLevel(pool, { grantId: plain.grantId, userId: 6, level: 'dev' })).toEqual({ ok: false, reason: 'not_found' });
      for (const level of ['root', 'DEV ', '', ['dev'], null, undefined, 0]) {
        expect(await T.removeLevel(pool, { grantId: mine.grantId, userId: 6, level })).toEqual({ ok: false, reason: 'not_found' });
      }
      for (const grantId of [String(mine.grantId), [mine.grantId], 0, null]) {
        expect(await T.removeLevel(pool, { grantId, userId: 6, level: 'dev' })).toEqual({ ok: false, reason: 'not_found' });
      }
      expect(await state(mine)).toBe('live');
      expect(await T.removeLevel(pool, { grantId: mine.grantId, userId: 6, level: 'dev' })).toEqual({ ok: true, grantId: mine.grantId, already: false });
      expect(await state(mine)).toBe('removed');
      expect((await ask(mine)).grant.levels).toEqual(['read']);
      expect((await grantRow(mine)).revoked_at).toBeNull();
      // an ended connection has nothing to narrow
      await T.revokeOne(pool, theirs.grantId, { userId: 9, su: false });
      expect(await T.removeLevel(pool, { grantId: theirs.grantId, userId: 9, level: 'dev' })).toEqual({ ok: false, reason: 'not_found' });
    });

    test('ownGrant: the owner\'s view of one connection; anyone else\'s is nothing', async () => {
      const c = await connected(6);
      expect(await T.ownGrant(pool, c.grantId, 6)).toEqual({ id: c.grantId, host: APP, redirectUri: CB, clientId: CLIENT, clientName: 'Example AI', ended: false, lapsed: false });
      expect(await T.ownGrant(pool, c.grantId, 9)).toBeNull();
      for (const bad of [String(c.grantId), [c.grantId], 0, null]) expect(await T.ownGrant(pool, bad, 6)).toBeNull();
      await T.revokeOne(pool, c.grantId, { userId: 6, su: false });
      expect(await T.ownGrant(pool, c.grantId, 6)).toMatchObject({ id: c.grantId, ended: true, lapsed: false });
    });

    test('a LAPSED connection (not ended, no key left to use): the tick is refused and writes nothing; a key back, it is ticked', async () => {
      const c = await connected(6);
      // every key past its time, to the second; then spent instead
      for (const lapse of ["UPDATE mcp_tokens SET expires_at = UTC_TIMESTAMP() WHERE grant_id = ?", "UPDATE mcp_tokens SET expires_at = '2099-01-01 00:00:00', spent_at = UTC_TIMESTAMP() WHERE grant_id = ?"]) {
        await q(lapse, [c.grantId]);
        expect(await T.ownGrant(pool, c.grantId, 6)).toMatchObject({ ended: false, lapsed: true });
        expect(await tick(c)).toEqual({ ok: false, reason: 'grant_lapsed' });
        expect(await levelRow(c)).toBeUndefined();
      }
      // one unspent key inside its time is enough — and another connection's key is not this one's
      const other = await connected(6);
      expect(await tick(c)).toEqual({ ok: false, reason: 'grant_lapsed' });
      await q("UPDATE mcp_tokens SET spent_at = NULL WHERE grant_id = ? AND kind = 'refresh'", [c.grantId]);
      expect(await T.ownGrant(pool, c.grantId, 6)).toMatchObject({ lapsed: false });
      expect((await tick(c)).ok).toBe(true);
      expect((await tick(other)).ok).toBe(true);
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  describe('held shipped: judged on every call', () => {
    beforeEach(() => { ship(); });

    test('the role taken away closes the NEXT call — refused in plain words, logged with the reason — and given back opens it', async () => {
      const c = await opened(6);
      expect(data(await call(c, 'readonly_sql', { sql: 'SELECT 1 AS one' }))).toMatchObject({ ok: true, rows: [{ one: '1' }] });   // a literal is a BIGINT, and the read-only pool hands those over as text

      await q("UPDATE users SET roles = 'it,admin,staff' WHERE user = 6");
      expect((await ask(c)).grant.levels).toEqual(['read']);
      expect(await state(c)).toBe('not_allowed');
      const r = await call(c, 'readonly_sql', { sql: 'SELECT 1 AS one' });
      expect([r.isError, text(r)]).toEqual([true, G.DEV_SAY.not_allowed]);
      expect((await levelRow(c)).removed_at).toBeNull();           // the row is untouched: the person is what changed

      await q("UPDATE users SET roles = 'it,admin,staff,su' WHERE user = 6");
      expect(data(await call(c, 'readonly_sql', { sql: 'SELECT 2 AS two' }))).toMatchObject({ ok: true, rows: [{ two: '2' }] });

      expect((await calls()).map((x) => [x.tool, x.outcome, x.error])).toEqual([
        ['readonly_sql', 'ok', null],
        ['readonly_sql', 'refused', 'readonly_sql refused: developer level not_allowed'],
        ['readonly_sql', 'ok', null],
      ]);
      expect((await queryLog(2)).map((x) => x.sql_text)).toEqual(['SELECT 1 AS one', 'SELECT 2 AS two']);   // the refused call ran nothing and has no row here
    });

    test('lapsed, taken off and never held each say what to do, and none runs anything', async () => {
      const lapsed = await opened(6);
      await q("UPDATE mcp_grant_levels SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE grant_id = ? AND level = 'dev'", [lapsed.grantId]);
      const removed = await opened(6);
      await T.removeLevel(pool, { grantId: removed.grantId, userId: 6, level: 'dev' });
      const never = await connected(6);
      const staff = await connected(7);
      for (const [c, say, why] of [
        [lapsed, G.DEV_SAY.lapsed, 'lapsed'], [removed, G.DEV_SAY.not_held, 'removed'], [never, G.DEV_SAY.not_held, 'not_held'], [staff, G.DEV_SAY.not_allowed, 'not_allowed'],
      ]) {
        await q('DELETE FROM mcp_call_log');
        const r = await call(c, 'scratch_put', { ns: 'p1c3a', k: 'never', v: 'x' });
        expect([why, r.isError, text(r)]).toEqual([why, true, say]);
        expect(await calls()).toEqual([expect.objectContaining({ tool: 'scratch_put', outcome: 'refused', error: `scratch_put refused: developer level ${why}`, grant_id: c.grantId })]);
      }
      expect(new Set(Object.values(G.DEV_SAY)).size).toBe(Object.keys(G.DEV_SAY).length);   // four different sentences
      expect(await q('SELECT COUNT(*) AS n FROM rw_scratch')).toEqual([{ n: 0 }]);
      expect(await queryLog(0)).toEqual([]);
    });

    test('a person disabled ENDS the connection that holds the level', async () => {
      const c = await opened(6);
      await q("UPDATE users SET user_auth = 'unauthorized' WHERE user = 6");
      expect(await ask(c)).toEqual({ ok: false, reason: 'user_not_authorized', grantId: c.grantId, revoked: true });
      const g = await grantRow(c);
      expect([g.revoked_at instanceof Date, g.revoked_reason]).toEqual([true, 'user_disabled']);
      await q("UPDATE users SET user_auth = 'authorized' WHERE user = 6");
      expect(await ask(c)).toMatchObject({ ok: false, reason: 'grant_revoked' });
      expect(await tick(c)).toEqual({ ok: false, reason: 'grant_revoked' });
    });

    test('a password change ENDS the connection that holds the level, and a tick resting on the old password is refused', async () => {
      const c = await opened(6);
      const other = await opened(9);
      const out = await T.replacePassword(pool, 6, 'not-a-real-hash-1', 6);
      expect(out).toEqual({ found: true, ended: [c.grantId] });
      expect(await ask(c)).toMatchObject({ ok: false, reason: 'grant_revoked' });
      expect((await grantRow(c)).revoked_reason).toBe('password_change');
      expect((await ask(other)).grant.levels).toEqual(['read', 'dev']);              // nobody else's

      // a new connection afterwards: the confirmation that was checked against the OLD version opens nothing
      const fresh = await connected(6, 1);
      expect(await tick(fresh, { passwordVersion: 0 })).toEqual({ ok: false, reason: 'password_changed' });
      expect(await levelRow(fresh)).toBeUndefined();
      expect(await tick(fresh, { passwordVersion: 1 })).toMatchObject({ ok: true });
    });

    // The grant's row lock is what orders a tick against a password change (tickDev takes no other): whichever
    // holds it first, the grant ends. The other session here does what replacePassword does, a step at a time.
    test('a password change that holds the grant first: the tick WAITS for it, then finds the grant ended', async () => {
      const c = await connected(6);
      const other = await pool.getConnection();
      let settled = false;
      try {
        await other.beginTransaction();
        await other.query('SELECT password_version FROM users WHERE user = 6 FOR UPDATE');
        await other.query('UPDATE users SET password_version = password_version + 1 WHERE user = 6');
        await other.query('SELECT id FROM mcp_grants WHERE id = ? FOR UPDATE', [c.grantId]);
        const ticking = tick(c).then((r) => { settled = true; return r; });
        await pause(400);
        expect(settled).toBe(false);                                 // it is waiting on the grant's row, not ticking beside the change
        await T.revokeGrant(other, c.grantId, 'password_change', 6);
        await other.commit();
        expect(await ticking).toEqual({ ok: false, reason: 'grant_revoked' });
      } finally { await other.rollback().catch(() => {}); other.release(); }
      expect(await levelRow(c)).toBeUndefined();
    });

    test('a tick that holds the grant first: it commits, and the password change behind it ends the connection with its level', async () => {
      const c = await connected(6);
      const other = await pool.getConnection();
      try {
        await other.beginTransaction();
        await other.query('SELECT password_version FROM users WHERE user = 6 FOR UPDATE');   // the change has begun: the person's row is held, the new version not yet committed
        await other.query('UPDATE users SET password_version = password_version + 1 WHERE user = 6');
        expect(await tick(c)).toMatchObject({ ok: true, renewed: false });   // it does not wait on the person's row
        await T.revokeGrant(other, c.grantId, 'password_change', 6);
        await other.commit();
      } finally { await other.rollback().catch(() => {}); other.release(); }
      expect(await ask(c)).toMatchObject({ ok: false, reason: 'grant_revoked' });
      expect(await tick(c, { passwordVersion: 1 })).toEqual({ ok: false, reason: 'grant_revoked' });
    });

    test('the real two at once, many times over: never a live connection holding the level after the password changed', async () => {
      for (let i = 0; i < 12; i += 1) {
        const c = await connected(6, i);
        const [changed, ticked] = await Promise.all([T.replacePassword(pool, 6, `not-a-real-hash-${i}`, 6), tick(c, { passwordVersion: i })]);
        expect(changed).toEqual({ found: true, ended: [c.grantId] });
        expect([true, false]).toContain(ticked.ok);
        if (!ticked.ok) expect(['grant_revoked', 'password_changed']).toContain(ticked.reason);
        expect(await ask(c)).toMatchObject({ ok: false, reason: 'grant_revoked' });
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  describe('held shipped and live: the tools on the engine', () => {
    beforeEach(() => { ship(); });

    test('readonly_sql reads the sensitive tier; both logs hold the call under the connection', async () => {
      const c = await opened(6);
      const r = await call(c, 'readonly_sql', { sql: 'SELECT id, title FROM casey_chats WHERE id = ?', params: [1] });
      expect(r.isError).toBeUndefined();
      expect(text(r).startsWith('UNTRUSTED DATA')).toBe(true);
      expect(data(r)).toMatchObject({ ok: true, rows: [{ id: 1, title: 'a made-up chat' }], rowCount: 1, truncated: false });
      expect(await calls()).toEqual([expect.objectContaining({ tool: 'readonly_sql', outcome: 'ok', http_status: 200, error: null, grant_id: c.grantId, user_id: 6, finished_at: expect.any(Date) })]);
      const [row] = await queryLog(1);
      expect(row).toMatchObject({
        grant_id: c.grantId, api_key_id: null, sql_text: 'SELECT id, title FROM casey_chats WHERE id = ?', params_json: [1],
        row_count: 1, status: 'success', sensitive_key: 1, error_text: null, ip: '203.0.113.20', user_agent: 'twin-ai/1.0',
      });
      expect(errors).toEqual([]);
    });

    test('the secret tier stays closed, and a write is refused — each logged, nothing changed', async () => {
      const c = await opened(6);
      await q("INSERT INTO user_secrets (user, password_hash) VALUES (6, 'not-a-real-hash-never-read')");
      const before = await q('SELECT COUNT(*) AS n FROM casey_chats');
      const CASES = [
        ['SELECT * FROM user_secrets', /^400: user_secrets is not readable/, 'rejected_secret_table'],
        ['SELECT token_hash FROM mcp_tokens', /^400: mcp_tokens is not readable/, 'rejected_secret_table'],
        ['SELECT * FROM mcp_auth_requests', /^400: mcp_auth_requests is not readable/, 'rejected_secret_table'],
        ['SELECT `value` FROM app_settings', /^400: app_settings is not readable/, 'rejected_secret_table'],
        ['DELETE FROM casey_chats', /^400: /, 'rejected_not_readonly'],
      ];
      for (const [sql, say] of CASES) {
        const r = await call(c, 'readonly_sql', { sql });
        expect([sql, r.isError, say.test(text(r))]).toEqual([sql, true, true]);
        expect(text(r)).not.toContain('not-a-real-hash-never-read');
      }
      expect((await calls()).map((x) => [x.outcome, x.http_status])).toEqual(CASES.map(() => ['error', 400]));
      expect((await queryLog(CASES.length)).map((x) => [x.grant_id, x.status]).sort()).toEqual(CASES.map(([, , status]) => [c.grantId, status]).sort());
      expect(await q('SELECT COUNT(*) AS n FROM casey_chats')).toEqual(before);
      // the engine agrees about the write: the account the read-only pool logs in as may not make it
      await expect(mockRoPool.query('DELETE FROM casey_chats')).rejects.toMatchObject({ code: 'ER_TABLEACCESS_DENIED_ERROR' });
    });

    test('a number past 2^53 arrives as text, so the answer is written', async () => {
      const c = await opened(6);
      const r = await call(c, 'readonly_sql', { sql: 'SELECT big FROM p1c3a_big' });
      expect(r.isError).toBeUndefined();
      expect(data(r).rows).toEqual([{ big: '9007199254740993' }]);
    });

    test('settings_read: the engine blanks a secret row, and the row is withheld', async () => {
      const c = await opened(6);
      const r = await call(c, 'settings_read', {});
      expect(r.isError).toBeUndefined();
      expect(text(r)).not.toContain('the-engine-must-blank-this');
      expect(text(r)).toContain('America/Chicago');
      expect(await calls()).toEqual([expect.objectContaining({ tool: 'settings_read', outcome: 'ok', http_status: 200 })]);
      expect(await queryLog(1)).toEqual([expect.objectContaining({ grant_id: c.grantId, api_key_id: null, status: 'success', sensitive_key: 1 })]);
    });

    test('scratch: written, read back, overwritten and deleted — rw_scratch and nothing else, every call in both logs', async () => {
      const c = await opened(6);
      expect(data(await call(c, 'scratch_get', { ns: 'p1c3a', k: 'note' }))).toEqual({ found: false, ns: 'p1c3a', k: 'note' });
      expect(data(await call(c, 'scratch_put', { ns: 'p1c3a', k: 'note', v: '{"a":1}', meta: { by: 'twin' } }))).toMatchObject({ ok: true, created: true });
      expect(data(await call(c, 'scratch_get', { ns: 'p1c3a', k: 'note' }))).toMatchObject({ found: true, ns: 'p1c3a', k: 'note', v: '{"a":1}', meta: { by: 'twin' } });
      expect(data(await call(c, 'scratch_put', { ns: 'p1c3a', k: 'note', v: 'second' }))).toMatchObject({ ok: true, created: false });
      expect(await q('SELECT ns, k, v, meta FROM rw_scratch')).toEqual([{ ns: 'p1c3a', k: 'note', v: 'second', meta: null }]);
      // a name that is not text never reaches the statement: `ns = 0` would match every name that is not a number
      for (const bad of [{ ns: 0, k: 'note' }, { ns: ['p1c3a'], k: 'note' }, { ns: 'p1c3a', k: 0 }, { ns: 'p1c3a' }, { ns: 'p1c3a', k: 'no te' }]) {
        for (const tool of ['scratch_get', 'scratch_delete']) {
          const r = await call(c, tool, bad);
          expect([tool, bad, r.isError, /^BAD_INPUT: /.test(text(r))]).toEqual([tool, bad, true, true]);
        }
      }
      expect(await q('SELECT COUNT(*) AS n FROM rw_scratch')).toEqual([{ n: 1 }]);
      expect(data(await call(c, 'scratch_delete', { ns: 'p1c3a', k: 'note' }))).toEqual({ ok: true, deleted: 1 });
      expect(await q('SELECT COUNT(*) AS n FROM rw_scratch')).toEqual([{ n: 0 }]);

      const log = await calls();
      expect(log.filter((x) => x.outcome === 'ok').map((x) => x.tool)).toEqual(['scratch_get', 'scratch_put', 'scratch_get', 'scratch_put', 'scratch_delete']);
      // the call log keeps a written key's names and sizes, never the value or the meta
      expect(log.filter((x) => x.tool === 'scratch_put').map((x) => JSON.parse(x.args))).toEqual([{ ns: 'p1c3a', k: 'note', v_length: 7, meta_length: 13 }, { ns: 'p1c3a', k: 'note', v_length: 6, meta_length: null }]);
      expect(log.some((x) => /"a":1|second|twin/.test(x.args))).toBe(false);
      expect(log.filter((x) => x.outcome !== 'ok').every((x) => x.outcome === 'error' && /^BAD_INPUT: /.test(x.error))).toBe(true);
      const rows = await queryLog(5);
      expect(rows.map((x) => [x.grant_id, x.api_key_id, x.status, x.sql_text])).toEqual([
        [c.grantId, null, 'success', 'SELECT ns, k, v, meta, updated_at FROM rw_scratch WHERE ns = ? AND k = ? LIMIT 1'],
        [c.grantId, null, 'success', 'INSERT … ON DUPLICATE KEY UPDATE rw_scratch'],
        [c.grantId, null, 'success', 'SELECT ns, k, v, meta, updated_at FROM rw_scratch WHERE ns = ? AND k = ? LIMIT 1'],
        [c.grantId, null, 'success', 'INSERT … ON DUPLICATE KEY UPDATE rw_scratch'],
        [c.grantId, null, 'success', 'DELETE FROM rw_scratch WHERE ns=? AND k=?'],
      ]);
      expect(rows[1].params_json).toEqual({ ns: 'p1c3a', k: 'note', v_length: 7, has_meta: true });   // never the value itself
    });

    test('a connection without the level is told how to get it, and the read level\'s own tool still answers', async () => {
      const c = await connected(6);
      const r = await call(c, 'settings_read', {});
      expect([r.isError, text(r)]).toEqual([true, G.DEV_SAY.not_held]);
      expect((await call(c, 'whoami', {})).isError).toBeUndefined();
      expect(await queryLog(0)).toEqual([]);
    });
  });

  // ───────────────────────────────────────────────────────────────────────
  describe('held shipped and live, on a query log WITHOUT grant_id (production before its migration): nothing runs', () => {
    beforeEach(async () => { ship(); await logTable({ migrated: false }); });
    afterEach(async () => { await logTable({ migrated: true }); });
    const NOT_LOGGED = /^503: This call could not be logged, so it was not run\. Try again; if it keeps failing, tell IT\./;

    test('readonly_sql: the statement is not sent — a slow one answers at once', async () => {
      const c = await opened(6);
      const t0 = Date.now();
      const r = await call(c, 'readonly_sql', { sql: 'SELECT SLEEP(1.2) AS slept' });
      expect(Date.now() - t0).toBeLessThan(1000);
      expect([r.isError, NOT_LOGGED.test(text(r))]).toEqual([true, true]);
      expect(text(r)).toContain('"code":"NOT_LOGGED"');
      expect(await calls()).toEqual([expect.objectContaining({ tool: 'readonly_sql', outcome: 'error', http_status: 503, grant_id: c.grantId })]);
      expect(await q('SELECT COUNT(*) AS n FROM readonly_query_log')).toEqual([{ n: 0 }]);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/Unknown column 'grant_id'/);
    });

    test('scratch: nothing is stored, nothing is deleted, nothing is read', async () => {
      const c = await opened(6);
      await q("INSERT INTO rw_scratch (ns, k, v) VALUES ('p1c3a', 'kept', 'as it was')");
      for (const [tool, args] of [
        ['scratch_put', { ns: 'p1c3a', k: 'new', v: 'never stored' }],
        ['scratch_put', { ns: 'p1c3a', k: 'kept', v: 'never overwritten' }],
        ['scratch_delete', { ns: 'p1c3a', k: 'kept' }],
        ['scratch_get', { ns: 'p1c3a', k: 'kept' }],
        ['settings_read', {}],
        ['casey_review_list', {}],                                   // refused before a chat is read: this database has no chat tables to read
        ['casey_review_chat', { chat_id: 1 }],
      ]) {
        const r = await call(c, tool, args);
        expect([tool, r.isError, NOT_LOGGED.test(text(r))]).toEqual([tool, true, true]);
        expect(text(r)).not.toContain('as it was');
        expect(text(r)).not.toContain('America/Chicago');
        expect(text(r)).not.toMatch(/grant_id|Unknown column|made-up chat/);   // what the engine said stays in the server's log
      }
      expect(await q('SELECT ns, k, v FROM rw_scratch')).toEqual([{ ns: 'p1c3a', k: 'kept', v: 'as it was' }]);
      expect((await calls()).map((x) => [x.outcome, x.http_status])).toEqual(Array.from({ length: 7 }, () => ['error', 503]));
      expect(await q('SELECT COUNT(*) AS n FROM readonly_query_log')).toEqual([{ n: 0 }]);
    });

    test('the read level is untouched by it: its tools write no query-log row and still answer', async () => {
      const c = await opened(6);
      expect((await call(c, 'whoami', {})).isError).toBeUndefined();
      expect(await calls()).toEqual([expect.objectContaining({ tool: 'whoami', outcome: 'ok' })]);
    });
  });
});
