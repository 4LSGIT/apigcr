// tests/aiUserB1.mysql.test.js
//
// AI user B1 on REAL MySQL, with the production table definitions
// (ref/database.sql): a connection that acts as an AI user, approved by a
// superuser (ref/MCP_OAUTH_DESIGN.md §14.11) — the migration
// (scripts/aiUserB1Migrate.js), the approval (services/mcpOauthTokens.js
// approveRequest and the consent route), every use (exchangeCode, refresh,
// resolveAccess), the connections list, and a task made through one.
//
// ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/ai_user_b1_test npx jest --runTestsByPath tests/aiUserB1.mysql.test.js --runInBand
// The database name must end in _test. This suite DROPS and recreates every
// table it touches (the list TABLES below, with `contacts` and `cases` as
// stand-ins). Give it its OWN database: the other mcpOauth twins drop the same
// tables. It sets no server global.
//
// WHAT IS LOCKED
//   - the schema with and without mcp_grants.approved_by: the suite starts
//     WITHOUT the column (it is taken off when the dump already holds it),
//     runs a person's whole flow, then the migration, then the same flow
//     again — the two answers are the same, value for value;
//   - without the column an AI user's connection is refused in words and
//     nothing is written; the migration's CHECK writes nothing, --apply adds
//     the column as written, and a second run does nothing;
//   - the approval: only a superuser read from the row, only an active AI
//     user, only the levels read and write; what the rows hold afterwards;
//   - the consent route: the AI user's number is TEXT before anything is
//     bound — an array, a number, padded or signed text all get one sentence
//     and write nothing; so does a non-superuser who sends a good one;
//   - the use: the approver no longer a superuser, or disabled → refused at
//     a call AND at a refresh, nothing ended, and good again when they are
//     one again; the AI user disabled → ended for good; a pair that this
//     code never writes (an AI user with no approver, a person's connection
//     naming one) opens nothing and is not repaired;
//   - a developer level put on such a connection by hand opens nothing;
//   - a password change by the approver ends the connections they approved;
//   - the list: the approver's own list holds the connections they approved;
//   - a task made through such a connection is from the AI user, on that
//     connection; filing code and sending email are refused in words.
//
// Only `//` comments in this file.
'use strict';

jest.setTimeout(60000);
process.env.JWT_SECRET = 'ai-user-b1-twin-made-up';   // secret-scan: allow — a made-up test value

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({ ok: true })) }));
// The consent route's own limit (30 a minute a person, tests/mcpOauthConsent.test.js) would stop the lists of
// refused values below: no limiter here.
jest.mock('../lib/rateLimiter', () => ({ ...jest.requireActual('../lib/rateLimiter'), makeLimiter: () => () => false }));

const crypto = require('crypto');
const http = require('http');
const mysql = require('mysql2/promise');
const express = require('express');
const jwt = require('jsonwebtoken');
const { checkTwinUrl } = require('./helpers/twinUrl');
const { schemaFor } = require('./helpers/commsArchiveSchema');
const B1 = require('../scripts/aiUserB1Migrate');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[aiUserB1.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

const APP = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const RESOURCE = `https://${APP}/mcp`;
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
const TABLES = ['mcp_clients', 'mcp_auth_requests', 'mcp_grants', 'mcp_grant_levels', 'mcp_tokens', 'mcp_call_log',
  'users', 'user_secrets', 'app_settings', 'app_settings_versions', 'mailboxes', 'admin_audit_log',
  'tasks', 'log', 'scheduled_jobs', 'mail_messages', 'events', 'email_credentials'];
// the people and AI users of every test
const ROOT = 6; const ROOT2 = 5; const STAFF = 7; const BOT = 9; const QUIET = 10; const OFF_BOT = 11;

d('AI user B1 on real MySQL', () => {
  let pool; let svc; let T; let G; let clientRow; let server; let base;
  const savedEnv = { key: process.env.CREDENTIALS_ENCRYPTION_KEY, ver: process.env.JWT_VERSION, stepup: process.env.SU_STEPUP };
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const one = async (sql, p) => (await q(sql, p))[0];
  const count = async (t) => Number((await one(`SELECT COUNT(*) n FROM ${t}`)).n);
  const grantRow = (id) => one('SELECT * FROM mcp_grants WHERE id = ?', [id]);
  const hasColumn = async () => (await q("SHOW COLUMNS FROM mcp_grants LIKE 'approved_by'")).length === 1;
  const dropAll = async () => {
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of [...TABLES, 'contacts', 'cases']) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
  };
  const migrate = async (apply) => {
    const conn = await pool.getConnection();
    const out = [];
    try { return { ...(await B1.run(conn, { apply, say: (l) => out.push(l) })), out: out.join('\n') }; } finally { conn.destroy(); }
  };

  beforeAll(async () => {
    process.env.CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    delete process.env.JWT_VERSION;
    delete process.env.SU_STEPUP;
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 8, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    await dropAll();
    const s = schemaFor(TABLES);
    expect(s.creates).toHaveLength(TABLES.length);
    for (const sql of [...s.creates, ...s.alters]) await q(sql);
    // ref/database.sql is the LIVE schema: once this slice's migration has run there it carries the column.
    // Take it back off, so the suite always starts BEFORE the migration and the script's --apply is a real one.
    if (await hasColumn()) await q('ALTER TABLE mcp_grants DROP COLUMN approved_by');
    expect(await hasColumn()).toBe(false);
    await q('CREATE TABLE contacts (contact_id int PRIMARY KEY, contact_name varchar(255)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci');
    await q('CREATE TABLE cases (case_id varchar(20) PRIMARY KEY, case_number varchar(50), case_number_full varchar(50)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci');
    svc = require('../services/mcpOauthService');
    T = require('../services/mcpOauthTokens');
    G = require('../services/mcp/grantTools');
    require('../lib/publicHosts')._test({ db: null, resetCache: true });
    require('../lib/publicHosts')._test({ rows: [{ id: 1, hostname: 'www.example.test', is_primary: 1 }, { id: 3, hostname: APP, role: 'app' }] });
    jest.spyOn(require('../services/mcpOauthNotice'), 'notifyNewGrant').mockImplementation(() => {});
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(require('../routes/api.mcpOauthConsent'));
    app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    for (const [k, v] of [['CREDENTIALS_ENCRYPTION_KEY', savedEnv.key], ['JWT_VERSION', savedEnv.ver], ['SU_STEPUP', savedEnv.stepup]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (server) await new Promise((r) => server.close(r));
    if (pool) { await dropAll(); await pool.end(); }
  });
  beforeEach(async () => {
    for (const t of ['mcp_call_log', 'mcp_tokens', 'mcp_grant_levels', 'mcp_grants', 'mcp_auth_requests', 'mcp_clients', 'users', 'user_secrets', 'app_settings_versions', 'app_settings', 'admin_audit_log', 'tasks', 'log']) await q(`DELETE FROM ${t}`);
    await q(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, roles, email, ringcentral, ai_as_staff) VALUES
      (?, 'root.person', 1, 'Root Person', 'Root', 'Person', 'RP', 'authorized', 'it,admin,staff,su', 'root.person@outside.example.test', 0, 0),
      (?, 'second.root', 1, 'Second Root', 'Second', 'Root', 'SR', 'authorized', 'staff,su', 'second.root@outside.example.test', 0, 0),
      (?, 'staff.person', 1, 'Staff Person', 'Staff', 'Person', 'SP', 'authorized', 'staff', 'staff.person@outside.example.test', 0, 0),
      (?, 'ai-1', 2, 'Helper Bot', 'Helper', 'Bot', 'HB', 'authorized', 'staff', NULL, 0, 1),
      (?, 'ai-2', 2, 'Quiet Bot', 'Quiet', 'Bot', 'QB', 'authorized', 'staff', NULL, 0, 0),
      (?, 'ai-3', 2, 'Off Bot', 'Off', 'Bot', 'OB', 'disabled', 'staff', NULL, 0, 1)`, [ROOT, ROOT2, STAFF, BOT, QUIET, OFF_BOT]);
    await q('INSERT INTO user_secrets (user, password_hash) VALUES (?, NULL), (?, NULL), (?, NULL), (?, NULL), (?, NULL), (?, NULL)', [ROOT, ROOT2, STAFF, BOT, QUIET, OFF_BOT]);
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_oauth_enabled', '1')");
    const r = await q("INSERT INTO mcp_clients (client_id, client_name, redirect_uris, fetched_at) VALUES (?, 'Example AI', ?, UTC_TIMESTAMP())", [CLIENT, JSON.stringify([CB])]);
    clientRow = r.insertId;
  });

  const newRequest = () => svc.createAuthRequest(pool, { mcpClientId: clientRow, redirectUri: CB, codeChallenge: CHALLENGE, resource: RESOURCE, scope: 'read', state: 'st-1', host: APP, ip: '198.51.100.4', userAgent: 'jest' });
  const approve = async (userId, over = {}) => T.approveRequest(pool, { host: APP, requestId: await newRequest(), userId, levels: ['read'], ...over });
  const exchange = (a) => T.exchangeCode(pool, { code: new URLSearchParams(String(a.redirectUrl).split('?')[1]).get('code'), clientId: CLIENT, host: APP, redirectUri: CB, codeVerifier: VERIFIER, resource: RESOURCE });
  // The real path to a connection: sign-in request → approval → code → tokens.
  async function connected(userId, over = {}) {
    const a = await approve(userId, over);
    expect([a.ok, a.reason]).toEqual([true, undefined]);
    const x = await exchange(a);
    expect([x.ok, x.reason]).toEqual([true, undefined]);
    return { grantId: a.grantId, ...x.body };
  }
  const asBot = (over = {}) => connected(ROOT, { actAs: BOT, ...over });
  const ref = (refreshToken) => T.refresh(pool, { refreshToken, clientId: CLIENT, host: APP });
  const use = (accessToken, mode = 'on') => T.resolveAccess(pool, { token: accessToken, host: APP, mode });
  const written = async () => [await count('mcp_grants'), await count('mcp_grant_levels'), await count('mcp_tokens')];

  // ── the consent route, over HTTP on the real pool ─────────────────────────
  const login = (sub, extra = {}) => jwt.sign({ sub, username: 'u' + sub, user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff', ver: 1, ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const elev = (sub) => ({ 'x-su-elevation': require('../lib/auth.superuser').mintElevationToken(sub, undefined, 0) });
  async function call(method, p, body, { token, headers = {} }) {
    const r = await fetch(base + p, {
      method, redirect: 'manual', signal: AbortSignal.timeout(15000),
      headers: { 'x-original-host': APP, 'content-type': 'application/json', authorization: 'Bearer ' + token, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch (_) { json = null; }
    return { status: r.status, json, text };
  }
  const show = (requestId, sub) => call('GET', `/api/mcp-oauth/request/${requestId}`, undefined, { token: login(sub) });
  const answer = (requestId, sub, body, stepup = true) => call('POST', '/api/mcp-oauth/consent', { request: requestId, approve: true, levels: ['read'], ...body }, { token: login(sub), headers: stepup ? elev(sub) : {} });

  // What a person's whole flow answers, with everything that differs from run to run taken out.
  async function personFlow() {
    const shape = (o) => JSON.parse(JSON.stringify(o, (k, v) => (
      ['access_token', 'refresh_token', 'redirectUrl', 'createdAt', 'lastUsedAt', 'endedAt', 'created_at', 'last_used_at'].includes(k) ? (v == null ? null : typeof v)
        : ['grantId', 'id', 'grant_id', 'clientId', 'mcp_client_id', 'auth_request_id'].includes(k) ? 'ID' : v)));
    const out = {};
    const a = await approve(STAFF);
    out.approve = shape(a);
    const x = await exchange(a);
    out.exchange = shape(x);
    out.use = shape(await use(x.body.access_token));
    out.useSu = shape(await use(x.body.access_token, 'su'));
    const r = await ref(x.body.refresh_token);
    out.refresh = shape(r);
    out.replay = shape(await ref(x.body.refresh_token));                      // inside its window: the stored pair
    out.root = shape(await use((await connected(ROOT)).access_token, 'su'));
    out.mine = shape(await T.listGrants(pool, STAFF));
    out.all = shape(await T.listGrants(pool));
    out.strangerEnds = shape(await T.revokeOne(pool, a.grantId, { userId: ROOT2 }));
    out.iEnd = shape(await T.revokeOne(pool, a.grantId, { userId: STAFF }));
    out.after = shape(await use(r.body.access_token));
    out.afterRefresh = shape(await ref(r.body.refresh_token));
    out.row = shape({ ...(await grantRow(a.grantId)), revoked_at: 'ended', approved_by: undefined });
    // through the route: what the pane is shown, and an approval
    const shown = await show(await newRequest(), STAFF);
    out.shown = shape({ status: shown.status, json: { ...shown.json, request: { ...shown.json.request, secondsLeft: 'n' } } });
    const viaRoute = await answer(await newRequest(), STAFF, {}, false);
    out.route = shape({ status: viaRoute.status, keys: Object.keys(viaRoute.json).sort(), code: /[?&]code=ycoc_/.test(viaRoute.json.redirectUrl) });
    // a password change ends what is left
    const kept = await connected(STAFF);
    out.changed = shape({ ...(await T.replacePassword(pool, STAFF, 'not-a-real-hash', STAFF)), ended: 'IDS' });
    out.keptAfter = shape(await use(kept.access_token));
    return out;
  }

  // ── 1. before the migration; the migration; the same flow after it ────────
  describe('the schema without the column, the migration, and with it', () => {
    let before;

    test('without approved_by: a person connects, uses, refreshes, lists and ends as ever', async () => {
      expect(await hasColumn()).toBe(false);
      before = await personFlow();
      expect([before.approve.ok, before.exchange.ok, before.use.ok, before.useSu.reason, before.refresh.ok, before.root.ok]).toEqual([true, true, true, 'mode_closed', true, true]);
      expect([before.use.user.id, before.use.user.ai, before.use.grant.approvedBy, before.use.grant.levels]).toEqual(['ID', false, null, ['read']]);
      expect(before.mine.map((c) => ['actsAs' in c, c.live])).toEqual([[false, true]]);
      expect([before.strangerEnds.reason, before.iEnd.ok, before.after.reason, before.afterRefresh.reason]).toEqual(['not_found', true, 'grant_revoked', 'grant_revoked']);
      expect([before.shown.status, 'actAs' in before.shown.json, before.route]).toEqual([200, false, { status: 200, keys: ['redirectUrl', 'status'], code: true }]);
      expect([before.changed.found, before.keptAfter.reason]).toEqual([true, 'grant_revoked']);
    });

    test('without approved_by: an AI user\'s connection is refused in words, by the service and by the route, and NOTHING is written', async () => {
      const was = await written();
      const requestId = await newRequest();
      const a = await T.approveRequest(pool, { host: APP, requestId, userId: ROOT, levels: ['read'], actAs: BOT });
      expect([a.ok, a.reason]).toEqual([false, 'ai_not_set_up']);
      expect(await written()).toEqual(was);
      // the request was not spent: the same one can still be answered
      expect((await one('SELECT used_at, outcome, user_id FROM mcp_auth_requests ORDER BY id DESC LIMIT 1'))).toEqual({ used_at: null, outcome: null, user_id: null });
      const r = await answer(requestId, ROOT, { actAs: String(BOT) });
      expect([r.status, r.json.code, r.json.message]).toEqual([409, 'ai_not_set_up', 'Connecting an app as an AI user is not set up on this system yet (a database update is owed). Nothing was connected. IT can finish the setup.']);
      expect(await written()).toEqual(was);
      // and the pane still offers nothing it cannot do? It offers the choice (the AI users exist); the answer above is what a try gets.
      expect((await T.approveRequest(pool, { host: APP, requestId, userId: ROOT, levels: ['read'] })).ok).toBe(true);
    });

    test('the migration: CHECK writes nothing; --apply adds the column exactly as written; again → nothing to do', async () => {
      const check = await migrate(false);
      expect([check.ok, check.line]).toEqual([true, 'GO — CHECK passed, nothing written. Next: node scripts/aiUserB1Migrate.js --apply']);
      expect(await hasColumn()).toBe(false);
      await q('INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version) VALUES (?, ?, ?, ?, ?, 1)', [STAFF, clientRow, CB, RESOURCE, APP]);
      const done = await migrate(true);
      expect([done.ok, done.added]).toEqual([true, ['mcp_grants.approved_by']]);
      const col = await one("SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT df, COLUMN_COMMENT c, EXTRA x FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_grants' AND COLUMN_NAME = 'approved_by'");
      expect([col.t, col.n, col.df, col.c, col.x]).toEqual(['tinyint', 'YES', null, B1.COLUMNS[0].comment, '']);
      expect(await q('SELECT approved_by FROM mcp_grants')).toEqual([{ approved_by: null }]);   // the row that was there: approved by nobody
      const again = await migrate(true);
      expect([again.ok, again.added]).toEqual([true, []]);
      expect(again.line).toMatch(/^GO — the column is in place as expected; nothing to apply\./);
    });

    test('with approved_by: the same flow answers the same, value for value', async () => {
      expect(await hasColumn()).toBe(true);
      expect(await personFlow()).toEqual(before);
    });
  });

  // ── 2. the approval ───────────────────────────────────────────────────────
  describe('approving a connection that acts as an AI user (the column is there)', () => {
    test('a superuser, an active AI user: the grant is the AI user\'s, names its approver, and holds what was ticked', async () => {
      expect(await hasColumn()).toBe(true);
      const a = await approve(ROOT, { actAs: BOT });
      expect([a.ok, a.actsAs]).toEqual([true, { id: BOT, name: 'Helper Bot' }]);
      const g = await grantRow(a.grantId);
      expect([g.user_id, g.approved_by, g.reset_risk_ack_at, g.revoked_at, g.host]).toEqual([BOT, ROOT, null, null, APP]);
      expect(await q('SELECT level, granted_by, expires_at FROM mcp_grant_levels WHERE grant_id = ?', [a.grantId])).toEqual([{ level: 'read', granted_by: ROOT, expires_at: null }]);
      expect(await one('SELECT outcome, user_id, used_at IS NOT NULL AS used FROM mcp_auth_requests WHERE id = ?', [g.auth_request_id])).toEqual({ outcome: 'approved', user_id: ROOT, used: 1 });
      const x = await exchange(a);
      expect([x.ok, x.body.scope]).toEqual([true, 'read']);
      // one AI user may have several connections, of several approvers
      const second = await connected(ROOT2, { actAs: BOT });
      expect((await grantRow(second.grantId)).approved_by).toBe(ROOT2);
      expect((await use(second.access_token)).ok).toBe(true);
    });

    test('who may not, and as whom not: each is refused and NOTHING is written', async () => {
      const was = await written();
      for (const [what, userId, over, reason] of [
        ['a person who is not a superuser', STAFF, { actAs: BOT }, 'approver_not_superuser'],
        ['an AI user approving', BOT, { actAs: QUIET }, 'approver_not_superuser'],
        ['as a person', ROOT, { actAs: STAFF }, 'ai_user'],
        ['as another superuser', ROOT, { actAs: ROOT2 }, 'ai_user'],
        ['as oneself', ROOT, { actAs: ROOT }, 'ai_user'],
        ['as a disabled AI user', ROOT, { actAs: OFF_BOT }, 'ai_user'],
        ['as nobody', ROOT, { actAs: 99 }, 'ai_user'],
        ['text', ROOT, { actAs: String(BOT) }, 'ai_user'],
        ['an array', ROOT, { actAs: [BOT] }, 'ai_user'],
        ['a fraction', ROOT, { actAs: BOT + 0.5 }, 'ai_user'],
        ['zero', ROOT, { actAs: 0 }, 'ai_user'],
        ['past the last id', ROOT, { actAs: 128 }, 'ai_user'],
        ['null', ROOT, { actAs: null }, 'ai_user'],
        ['the developer level', ROOT, { actAs: BOT, levels: ['read', 'dev'] }, 'levels'],
        ['a level that does not exist', ROOT, { actAs: BOT, levels: ['read', 'send'] }, 'levels'],
        ['a password that has changed since', ROOT, { actAs: BOT, passwordVersion: 4 }, 'password_changed'],
      ]) {
        const a = await approve(userId, over);
        expect([what, a.ok, a.reason]).toEqual([what, false, reason]);
      }
      expect(await written()).toEqual(was);
      // a superuser by the ROW: demoted a moment ago, a token that still says su changes nothing
      await q("UPDATE users SET roles = 'staff' WHERE user = ?", [ROOT]);
      expect((await approve(ROOT, { actAs: BOT })).reason).toBe('approver_not_superuser');
      await q("UPDATE users SET roles = 'it,admin,staff,su', user_auth = 'disabled' WHERE user = ?", [ROOT]);
      expect((await approve(ROOT, { actAs: BOT })).reason).toBe('user');
      expect(await written()).toEqual(was);
    });

    test('the write level may be ticked where the firm has it on; with it the connection holds read and write and never more', async () => {
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_write_enabled', '1')");
      const c = await asBot({ levels: ['read', 'write'] });
      const r = await use(c.access_token);
      expect([r.ok, r.grant.levels]).toEqual([true, ['read', 'write']]);
      expect(c.scope).toBe('read write');
    });
  });

  // ── the two users rows are locked in the order lib/usersLock.js takes them ─
  describe('the approval and the lock on users', () => {
    test('approvals for an AI user with a higher and a lower id than the approver, while the Users page holds its lock again and again: none deadlocks', async () => {
      const usersLock = require('../lib/usersLock');
      await q("INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, roles, ringcentral, ai_as_staff) VALUES (2, 'ai-0', 2, 'Low Bot', 'Low', 'Bot', 'LB', 'authorized', 'staff', 0, 1)");
      const errors = [];
      const scan = async () => {
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          await usersLock.lockUsers(conn);
          await new Promise((r) => setTimeout(r, 15));
          await conn.commit();
        } catch (e) { errors.push(e.errno || e.message); await conn.rollback().catch(() => {}); } finally { conn.release(); }
      };
      let made = 0;
      for (let round = 0; round < 12; round++) {
        const requests = [];
        for (let i = 0; i < 4; i++) requests.push(await newRequest());
        const targets = [BOT, 2, QUIET, 2];                       // above and below both approvers (5 and 6)
        const out = await Promise.all([
          scan(),
          ...requests.map((requestId, i) => T.approveRequest(pool, { host: APP, requestId, userId: i % 2 ? ROOT2 : ROOT, levels: ['read'], actAs: targets[i] }).catch((e) => ({ ok: false, reason: 'threw ' + (e.errno || e.message) }))),
          scan(),
        ]);
        for (const a of out.slice(1, 5)) { expect([round, a.ok, a.reason]).toEqual([round, true, undefined]); made++; }
      }
      expect(errors).toEqual([]);
      expect([made, await count('mcp_grants WHERE approved_by IS NOT NULL')]).toEqual([48, 48]);
    });
  });

  // ── 3. the consent route ──────────────────────────────────────────────────
  describe('the consent route', () => {
    const AI_REFUSED = 'This app cannot be connected as that AI user. Reload the page and choose again, or connect it as yourself.';

    test('the pane is told of the AI users only for a superuser: the active ones, by name, with the switch', async () => {
      const forRoot = await show(await newRequest(), ROOT);
      expect(forRoot.status).toBe(200);
      expect(forRoot.json.actAs.aiUsers).toEqual([{ id: BOT, name: 'Helper Bot', asStaff: true }, { id: QUIET, name: 'Quiet Bot', asStaff: false }]);
      expect(forRoot.json.actAs.levels.map((l) => l.id)).toEqual(['read']);
      const forStaff = await show(await newRequest(), STAFF);
      expect([forStaff.status, 'actAs' in forStaff.json]).toEqual([200, false]);
      // no active AI user: the key is absent for a superuser too
      await q("UPDATE users SET user_auth = 'disabled' WHERE user_type = 2");
      expect('actAs' in (await show(await newRequest(), ROOT)).json).toBe(false);
    });

    test('the AI user\'s number is TEXT before it is anything: an array, a number, padded, signed, spaced → one sentence, nothing written, nothing bound', async () => {
      const was = await written();
      const requestId = await newRequest();
      for (const actAs of [[BOT], [String(BOT)], [0], BOT, 0, true, null, {}, { id: BOT }, '', ' ', `${BOT} `, ` ${BOT}`, `0${BOT}`, `+${BOT}`, `${BOT}.0`, '9e0', '0x9', '128', '999', '1000', '0', '-9', 'ai-1', 'Helper Bot']) {
        const r = await answer(requestId, ROOT, { actAs });
        expect([JSON.stringify(actAs), r.status, r.json.code, r.json.message]).toEqual([JSON.stringify(actAs), 403, 'ai_user_refused', AI_REFUSED]);
      }
      expect(await written()).toEqual(was);
      expect(await one('SELECT used_at, outcome FROM mcp_auth_requests ORDER BY id DESC LIMIT 1')).toEqual({ used_at: null, outcome: null });
      const audits = await q("SELECT status, JSON_UNQUOTE(JSON_EXTRACT(details, '$.reason')) AS reason FROM admin_audit_log");
      expect([...new Set(audits.map((a) => `${a.status}/${a.reason}`))]).toEqual(['consent_refused/ai_user_shape']);
    });

    test('a person who is not a superuser and sends a good number gets the same sentence; so does a superuser naming a person or a disabled AI user', async () => {
      const was = await written();
      const requestId = await newRequest();
      for (const [sub, actAs, stepup] of [[STAFF, String(BOT), false], [STAFF, String(BOT), true], [ROOT, String(STAFF), true], [ROOT, String(OFF_BOT), true], [ROOT, String(ROOT), true], [ROOT, '99', true]]) {
        const r = await answer(requestId, sub, { actAs }, stepup);
        expect([sub, actAs, r.status, r.json.code, r.json.message]).toEqual([sub, actAs, 403, 'ai_user_refused', AI_REFUSED]);
      }
      expect(await written()).toEqual(was);
      // a token that CLAIMS su for the staff person is not believed
      const forged = await call('POST', '/api/mcp-oauth/consent', { request: requestId, approve: true, levels: ['read'], actAs: String(BOT) }, { token: login(STAFF, { roles: ['staff', 'su'] }), headers: elev(STAFF) });
      expect([forged.status, forged.json.code]).toEqual([403, 'ai_user_refused']);
      expect(await written()).toEqual(was);
    });

    test('a superuser with their password step-up connects the app as the AI user; without it they are asked for the password and nothing is made', async () => {
      const requestId = await newRequest();
      const asked = await answer(requestId, ROOT, { actAs: String(BOT) }, false);
      expect([asked.status, asked.json.code]).toEqual([401, 'elevation_required']);
      expect(await count('mcp_grants')).toBe(0);
      const ok = await answer(requestId, ROOT, { actAs: String(BOT) });
      expect([ok.status, ok.json.status, /[?&]code=ycoc_/.test(ok.json.redirectUrl)]).toEqual([200, 'ok', true]);
      const g = await one('SELECT user_id, approved_by, reset_risk_ack_at FROM mcp_grants');
      expect(g).toEqual({ user_id: BOT, approved_by: ROOT, reset_risk_ack_at: null });
      const audit = await one("SELECT details FROM admin_audit_log WHERE status = 'consent_approved' ORDER BY id DESC LIMIT 1");
      const details = typeof audit.details === 'string' ? JSON.parse(audit.details) : audit.details;
      expect(details.acts_as_ai_user).toBe(BOT);
    });

    test('the reset-address rule is the approver\'s own connection\'s: a superuser it refuses for themselves may still connect an AI user', async () => {
      await q("INSERT INTO mailboxes (address, domain) VALUES ('root.person@mail.example.test', 'mail.example.test')");
      await q("UPDATE users SET email = 'root.person@mail.example.test' WHERE user = ?", [ROOT]);
      const mine = await answer(await newRequest(), ROOT, {});
      expect([mine.status, mine.json.code]).toEqual([403, 'reset_address']);
      const forBot = await answer(await newRequest(), ROOT, { actAs: String(BOT) });
      expect(forBot.status).toBe(200);
      expect((await one('SELECT user_id, reset_risk_ack_at FROM mcp_grants'))).toEqual({ user_id: BOT, reset_risk_ack_at: null });
    });
  });

  // ── 4. every use ──────────────────────────────────────────────────────────
  describe('using it: asked again at every call and every token request', () => {
    test('it answers as the AI user\'s OWN row — its id, its roles, never a superuser, never its approver — in mode on and in mode su', async () => {
      const c = await asBot();
      for (const mode of ['on', 'su']) {
        const r = await use(c.access_token, mode);
        expect([mode, r.ok, r.user, r.grant.levels, r.grant.approvedBy]).toEqual([mode, true, { id: BOT, username: 'ai-1', user_type: 2, user_auth: 'authorized', roles: ['staff'], su: false, ai: true }, ['read'], ROOT]);
      }
      // a role an AI user may never hold, put on its row by hand, is not handed on
      await q("UPDATE users SET roles = 'staff,su,admin,attorney' WHERE user = ?", [BOT]);
      const r = await use(c.access_token);
      expect([r.ok, r.user.roles, r.user.su]).toEqual([true, ['staff'], false]);
    });

    test('the approver is no longer a superuser → refused at a call and at a refresh, nothing ended; a superuser again → it works again', async () => {
      const c = await asBot();
      await q("UPDATE users SET roles = 'staff,admin' WHERE user = ?", [ROOT]);
      for (const mode of ['on', 'su']) {
        const r = await use(c.access_token, mode);
        expect([mode, r.ok, r.reason, r.revoked]).toEqual([mode, false, 'approver_not_superuser', false]);
      }
      const refused = await ref(c.refresh_token);
      expect([refused.ok, refused.reason, refused.revoked]).toEqual([false, 'approver_not_superuser', false]);
      expect((await grantRow(c.grantId)).revoked_at).toBeNull();
      expect(await count('mcp_tokens WHERE grant_id = ' + Number(c.grantId) + ' AND spent_at IS NOT NULL AND kind = \'refresh\'')).toBe(0);   // the refresh token was not spent
      const [listed] = await T.listGrants(pool, ROOT);
      expect([listed.live, listed.actsAs.ok]).toEqual([false, false]);
      await q("UPDATE users SET roles = 'it,admin,staff,su' WHERE user = ?", [ROOT]);
      expect((await use(c.access_token)).ok).toBe(true);
      expect((await ref(c.refresh_token)).ok).toBe(true);
    });

    test('disabling the approver ENDS what they approved, with their own: enabling them again brings nothing back, at a call or at a refresh', async () => {
      const own = await connected(ROOT);
      const c = await asBot(); const second = await asBot(); const quiet = await connected(ROOT, { actAs: QUIET });
      const others = await connected(ROOT2, { actAs: BOT });
      // what both disable sites of the Users page call, before the row changes (lib/mcpOauthUserRevoke.endConnections)
      expect(await T.revokeUserGrants(pool, ROOT, 'user_disabled', ROOT2)).toEqual([own.grantId, c.grantId, second.grantId, quiet.grantId].sort((a, b) => a - b));
      await q("UPDATE users SET user_auth = 'disabled' WHERE user = ?", [ROOT]);
      for (const id of [own.grantId, c.grantId, second.grantId, quiet.grantId]) {
        const g = await grantRow(id);
        expect([id, g.revoked_at !== null, g.revoked_reason, g.revoked_by]).toEqual([id, true, 'user_disabled', ROOT2]);
      }
      expect((await grantRow(others.grantId)).revoked_at).toBeNull();
      expect((await use(c.access_token)).reason).toBe('grant_revoked');
      // enabled again, a superuser as before, with no password proven by anyone: all of it stays dead
      await q("UPDATE users SET user_auth = 'authorized' WHERE user = ?", [ROOT]);
      for (const mode of ['on', 'su']) expect([mode, (await use(c.access_token, mode)).reason]).toEqual([mode, 'grant_revoked']);
      expect((await ref(second.refresh_token)).reason).toBe('grant_revoked');
      expect((await use(quiet.access_token)).reason).toBe('grant_revoked');
      expect((await use(own.access_token)).reason).toBe('grant_revoked');
      expect((await use(others.access_token)).ok).toBe(true);       // another approver's is untouched
      const listed = await T.listGrants(pool, ROOT);
      expect(listed.filter((x) => x.live).map((x) => x.id)).toEqual([]);
      // the other reasons this function takes end the person's OWN only
      const again = await asBot(); const mine = await connected(ROOT);
      expect(await T.revokeUserGrants(pool, ROOT, 'admin', ROOT2)).toEqual([mine.grantId]);
      expect((await use(again.access_token)).ok).toBe(true);
    });

    test('an approver whose row says disabled, the page\'s call not made: the gate refuses on its own; another superuser\'s standing does not carry it', async () => {
      const c = await asBot();
      await q("UPDATE users SET user_auth = 'disabled' WHERE user = ?", [ROOT]);
      const r = await use(c.access_token, 'su');
      expect([r.ok, r.reason, r.revoked]).toEqual([false, 'approver_not_superuser', false]);
      expect((await ref(c.refresh_token)).reason).toBe('approver_not_superuser');
      await q('DELETE FROM users WHERE user = ?', [ROOT]);
      expect((await use(c.access_token)).reason).toBe('approver_not_superuser');
    });

    test('the AI user is disabled → the connection is ENDED, at a call or at a refresh, and enabling it again brings nothing back', async () => {
      const atCall = await asBot();
      const atRefresh = await asBot();
      await q("UPDATE users SET user_auth = 'disabled' WHERE user = ?", [BOT]);
      const r = await use(atCall.access_token);
      expect([r.ok, r.reason, r.revoked]).toEqual([false, 'user_not_authorized', true]);
      const f = await ref(atRefresh.refresh_token);
      expect([f.ok, f.reason, f.revoked]).toEqual([false, 'user_not_authorized', true]);
      for (const id of [atCall.grantId, atRefresh.grantId]) expect((await grantRow(id)).revoked_reason).toBe('user_disabled');
      await q("UPDATE users SET user_auth = 'authorized' WHERE user = ?", [BOT]);
      expect((await use(atCall.access_token)).reason).toBe('grant_revoked');
      expect((await ref(atRefresh.refresh_token)).reason).toBe('grant_revoked');
    });

    test('what disabling an AI user on the Users page calls ends every connection that acts as it', async () => {
      const a = await asBot(); const b = await connected(ROOT2, { actAs: BOT }); const other = await connected(ROOT, { actAs: QUIET });
      expect(await T.revokeUserGrants(pool, BOT, 'user_disabled', ROOT)).toEqual([a.grantId, b.grantId]);
      expect((await use(a.access_token)).reason).toBe('grant_revoked');
      expect((await use(other.access_token)).ok).toBe(true);
    });

    test('a pair this code never writes opens nothing, is not repaired and is not ended: an AI user with no approver; a person\'s connection that names one', async () => {
      const bot = await asBot();
      const person = await connected(STAFF);
      await q('UPDATE mcp_grants SET approved_by = NULL WHERE id = ?', [bot.grantId]);
      await q('UPDATE mcp_grants SET approved_by = ? WHERE id = ?', [ROOT, person.grantId]);
      for (const c of [bot, person]) {
        for (const mode of ['on', 'su']) {
          const r = await use(c.access_token, mode);
          expect([c.grantId, mode, r.ok, r.reason, r.revoked]).toEqual([c.grantId, mode, false, 'grant_actor_mismatch', false]);
        }
        const f = await ref(c.refresh_token);
        expect([c.grantId, f.ok, f.reason, f.revoked]).toEqual([c.grantId, false, 'grant_actor_mismatch', false]);
        expect((await grantRow(c.grantId)).revoked_at).toBeNull();
      }
      expect([(await grantRow(bot.grantId)).approved_by, (await grantRow(person.grantId)).approved_by]).toEqual([null, ROOT]);
      // and one whose row stopped being an AI user while the grant still names an approver
      const was = await asBot();
      await q('UPDATE users SET user_type = 1 WHERE user = ?', [BOT]);
      expect((await use(was.access_token)).reason).toBe('grant_actor_mismatch');
      expect((await ref(was.refresh_token)).reason).toBe('grant_actor_mismatch');
      // a code that was never exchanged meets the same test
      await q('UPDATE users SET user_type = 2 WHERE user = ?', [BOT]);
      const pending = await approve(ROOT, { actAs: BOT });
      await q('UPDATE mcp_grants SET approved_by = NULL WHERE id = ?', [pending.grantId]);
      expect((await exchange(pending)).reason).toBe('grant_actor_mismatch');
    });

    test('a level such a connection may never hold, put on it by hand, opens nothing: not at a call, not in a token answer, not on the list', async () => {
      const c = await asBot();
      await q("INSERT INTO mcp_grant_levels (grant_id, level, granted_at, granted_by, expires_at) VALUES (?, 'dev', UTC_TIMESTAMP(), ?, UTC_TIMESTAMP() + INTERVAL 30 DAY)", [c.grantId, ROOT]);
      await q("UPDATE users SET roles = 'staff,su' WHERE user = ?", [BOT]);   // and the row says su, by hand
      expect((await use(c.access_token, 'su')).grant.levels).toEqual(['read']);
      const r = await ref(c.refresh_token);
      expect([r.ok, r.body.scope]).toEqual([true, 'read']);
      const [listed] = await T.listGrants(pool, ROOT);
      expect(listed.levels.map((l) => l.level)).toEqual(['read']);
      expect(await T.devState(pool, { grantId: c.grantId, userId: BOT })).toBe('not_allowed');
      // the approver cannot turn the developer level on for it: it is not their own connection there
      const tick = await T.tickDev(pool, { grantId: c.grantId, userId: ROOT, host: APP, passwordVersion: 0 });
      expect([tick.ok, tick.reason]).toEqual([false, 'not_found']);
    });

    test('the approver changes their password → the connections they approved end with their own; another approver\'s stay', async () => {
      const mine = await connected(ROOT);
      const approved = await asBot();
      const others = await connected(ROOT2, { actAs: BOT });
      const out = await T.replacePassword(pool, ROOT, 'not-a-real-hash', ROOT);
      expect(out).toEqual({ found: true, ended: [mine.grantId, approved.grantId] });
      expect([(await grantRow(approved.grantId)).revoked_reason, (await grantRow(others.grantId)).revoked_at]).toEqual(['password_change', null]);
      expect((await use(approved.access_token)).reason).toBe('grant_revoked');
      expect((await use(others.access_token)).ok).toBe(true);
    });
  });

  // ── 5. the connections list, and ending one ───────────────────────────────
  describe('the connections page', () => {
    test('the approver\'s own list holds the connections they approved, marked; nobody else\'s list does; everyone\'s list holds them all', async () => {
      const own = await connected(ROOT);
      const bot = await asBot();
      const quiet = await connected(ROOT2, { actAs: QUIET });
      const mine = await T.listGrants(pool, ROOT);
      expect(mine.map((c) => [c.id, c.userId, c.live, c.actsAs])).toEqual([
        [bot.grantId, BOT, true, { ai: true, name: 'Helper Bot', asStaff: true, approvedBy: { id: ROOT, username: 'root.person', name: 'Root Person' }, ok: true }],
        [own.grantId, ROOT, true, undefined],
      ]);
      expect((await T.listGrants(pool, ROOT2)).map((c) => [c.id, c.actsAs.name, c.actsAs.asStaff])).toEqual([[quiet.grantId, 'Quiet Bot', false]]);
      expect(await T.listGrants(pool, STAFF)).toEqual([]);
      expect((await T.listGrants(pool)).map((c) => c.id)).toEqual([quiet.grantId, bot.grantId, own.grantId]);
    });

    test('ending one: its approver as their own; a stranger not at all; any superuser with `any`; the AI user\'s other connections stay', async () => {
      const a = await asBot(); const b = await asBot(); const c = await asBot();
      expect(await T.revokeOne(pool, a.grantId, { userId: STAFF })).toEqual({ ok: false, reason: 'not_found' });
      expect(await T.revokeOne(pool, a.grantId, { userId: ROOT2 })).toEqual({ ok: false, reason: 'not_found' });
      expect(await T.revokeOne(pool, a.grantId, { userId: ROOT })).toEqual({ ok: true, grantId: a.grantId, userId: BOT, already: false });
      expect(await T.revokeOne(pool, b.grantId, { userId: ROOT2, any: true })).toEqual({ ok: true, grantId: b.grantId, userId: BOT, already: false });
      const rows = await q('SELECT id, revoked_reason, revoked_by FROM mcp_grants ORDER BY id');
      expect(rows).toEqual([{ id: a.grantId, revoked_reason: 'user', revoked_by: ROOT }, { id: b.grantId, revoked_reason: 'admin', revoked_by: ROOT2 }, { id: c.grantId, revoked_reason: null, revoked_by: null }]);
      expect([(await use(a.access_token)).reason, (await use(b.access_token)).reason, (await use(c.access_token)).ok]).toEqual(['grant_revoked', 'grant_revoked', true]);
    });
  });

  // ── 6. what it does ───────────────────────────────────────────────────────
  describe('through its tools', () => {
    // The context routes/mcp.js builds from what the /mcp gate set for this request.
    async function ctxFor(c) {
      const r = await use(c.access_token);
      expect(r.ok).toBe(true);
      const auth = { type: 'jwt', userId: r.user.id, username: r.user.username, user_type: r.user.user_type, user_auth: r.user.user_auth, roles: r.user.roles, mcpGrant: { id: r.grant.id, clientId: r.grant.clientId, levels: r.grant.levels } };
      return { db: pool, auth, ip: '198.51.100.9', userAgent: 'jest', headers: {}, connection: { clientName: 'Example AI', clientUrl: CLIENT, withoutSuperuser: false, aiUser: r.user.ai === true, approvedBy: r.grant.approvedBy } };
    }
    const textOf = (r) => r.content[0].text;

    test('a task made through it is FROM the AI user, on that connection — never from its approver', async () => {
      const ctx = await ctxFor(await asBot());
      const made = await G.callFor(ctx.auth, ctx, 'task_create', { to: STAFF, title: 'Call the trustee' });
      expect([made.isError === true, textOf(made)]).toEqual([false, textOf(made)]);
      const t = await one('SELECT task_from, task_to, task_title, task_mcp_grant_id FROM tasks');
      expect(t).toEqual({ task_from: BOT, task_to: STAFF, task_title: 'Call the trustee', task_mcp_grant_id: ctx.auth.mcpGrant.id });
      const logged = await one("SELECT user_id, grant_id, tool, outcome FROM mcp_call_log WHERE tool = 'task_create'");
      expect(logged).toEqual({ user_id: BOT, grant_id: ctx.auth.mcpGrant.id, tool: 'task_create', outcome: 'ok' });
      expect(await count("tasks WHERE task_from = " + ROOT)).toBe(0);
    });

    test('filing code and sending email are not in its list, and a call by name is refused in words and logged as refused; a person\'s connection is as before', async () => {
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_snippets_enabled', '1')");
      const bot = await ctxFor(await asBot());
      const person = await ctxFor(await connected(STAFF));
      const namesFor = async (ctx) => G.definitionsFor(ctx.auth, await G.readyFor(ctx)).map((t) => t.name);
      const closed = ['snippet_save', 'snippet_list', 'snippet_withdraw', 'email_send'];
      const botNames = await namesFor(bot);
      expect(closed.filter((n) => botNames.includes(n))).toEqual([]);
      expect(['task_create', 'alert_it', 'whoami'].filter((n) => botNames.includes(n))).toEqual(['task_create', 'alert_it', 'whoami']);
      expect((await namesFor(person)).filter((n) => n.startsWith('snippet_'))).toEqual(['snippet_save', 'snippet_list', 'snippet_withdraw']);
      const A = require('../services/mcp/actTools');
      const S = require('../services/mcp/snippetTools');
      for (const [name, args, say] of [['snippet_save', { title: 'x', code: 'return 1;' }, S.NOT_FOR_AI], ['snippet_list', {}, S.NOT_FOR_AI], ['snippet_withdraw', { id: 1 }, S.NOT_FOR_AI], ['email_send', { to: ['a@example.test'], subject: 's', text: 't' }, A.NOT_FOR_AI_EMAIL]]) {
        const r = await G.callFor(bot.auth, bot, name, args);
        expect([name, r.isError, textOf(r)]).toEqual([name, true, say]);
        expect(textOf(r)).toMatch(/not available for an AI user's connection yet/);
        expect((await one('SELECT outcome FROM mcp_call_log WHERE tool = ? ORDER BY id DESC LIMIT 1', [name])).outcome).toBe('refused');
      }
      expect(await count('admin_audit_log')).toBe(0);
    });
  });
});
