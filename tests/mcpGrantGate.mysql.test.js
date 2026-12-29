// tests/mcpGrantGate.mysql.test.js
//
/**
 * MCP OAuth P1b-4 on REAL MySQL — what /mcp asks of the database for a
 * connected AI app: services/mcpOauthTokens.resolveAccess and the call log of
 * services/mcp/grantTools (mcp_call_log), on the production table definitions.
 * The access tokens are REAL ones of this run: consent → code → token, through
 * the same service (nothing is inserted by hand but the users and the client).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_mcp_p1b4_test npx jest tests/mcpGrantGate.mysql.test.js --runInBand
 * The database name must end in _test. This suite DROPS and recreates the six
 * mcp_* tables and its own `users`. Give it its OWN database: the other
 * mcpOauth twins drop the same tables.
 *
 * WHAT IS LOCKED
 *   - a live token answers the person (roles as the SET column gives them) and
 *     the grant's live levels; a refresh token, a code, an unknown token and
 *     anything that is not text are refused before or by the lookup;
 *   - "expired" is MySQL's clock; a revoked grant, another host, another
 *     resource are refused and END nothing;
 *   - a level that was removed or has lapsed is not live; `dev` is live only
 *     while the users row holds the superuser role;
 *   - 'su' mode answers a superuser's connection only;
 *   - a person no longer authorized, and a log-everyone-out, END the grant —
 *     committed, by the system, the sealed pair cleared — and the token is
 *     refused from then on;
 *   - the call log: a row at `started` with no end time, closed by its id; a
 *     refused call is written closed; multi-byte arguments cut at 4 KB fit the
 *     column; the long values are cut to their columns.
 *
 * lib/credentialCrypto is real; its key here is random, made at run time.
 */
'use strict';

jest.setTimeout(30000);

const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');
const M = require('../scripts/mcpOauthP1a1Migrate');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mcpGrantGate.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

const APP = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const RESOURCE = `https://${APP}/mcp`;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
// A redirect address taken apart without the URL class (tests/twinUrl.sweep: a twin parses no URL itself).
const back = (href) => { const [base, qs = ''] = String(href).split('?'); return { base, searchParams: new URLSearchParams(qs) }; };
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');

d('/mcp for a connected AI app on real MySQL', () => {
  let pool; let svc; let T; let G; let clientRow;
  const savedEnv = { key: process.env.CREDENTIALS_ENCRYPTION_KEY, ver: process.env.JWT_VERSION };
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const dropAll = async () => { for (const t of M.TABLES.slice().reverse()) await q(`DROP TABLE IF EXISTS \`${t}\``); await q('DROP TABLE IF EXISTS users'); };
  const grantRow = async (id) => (await q('SELECT * FROM mcp_grants WHERE id = ?', [id]))[0];

  beforeAll(async () => {
    process.env.CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    delete process.env.JWT_VERSION;
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 6, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    await dropAll();
    for (const { sql } of M.plan()) await q(sql);
    // the columns the connector reads, typed as production's (ref/database.sql): `roles` is a SET, `user` a tinyint
    await q(`CREATE TABLE users (
      user tinyint NOT NULL PRIMARY KEY, username varchar(50) NOT NULL, user_type tinyint(1) NOT NULL DEFAULT '1', user_auth varchar(20) NOT NULL,
      roles set('it','admin','staff','attorney','automation','form_dev','su') NOT NULL DEFAULT '',
      password_version int unsigned NOT NULL DEFAULT 0)`);
    svc = require('../services/mcpOauthService');
    T = require('../services/mcpOauthTokens');
    G = require('../services/mcp/grantTools');
  });
  afterAll(async () => {
    if (savedEnv.key === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY; else process.env.CREDENTIALS_ENCRYPTION_KEY = savedEnv.key;
    if (savedEnv.ver === undefined) delete process.env.JWT_VERSION; else process.env.JWT_VERSION = savedEnv.ver;
    if (pool) { await dropAll(); await pool.end(); }
  });
  beforeEach(async () => {
    delete process.env.JWT_VERSION;
    for (const t of ['mcp_call_log', 'mcp_tokens', 'mcp_grant_levels', 'mcp_grants', 'mcp_auth_requests', 'mcp_clients', 'users']) await q(`DELETE FROM ${t}`);
    await q("INSERT INTO users (user, username, user_auth, roles) VALUES (6, 'root.person', 'authorized', 'it,admin,staff,su'), (7, 'staff.person', 'authorized', 'staff,attorney'), (8, 'gone.person', 'unauthorized', 'staff')");
    const r = await q("INSERT INTO mcp_clients (client_id, client_name, redirect_uris, fetched_at) VALUES (?, 'Example AI', ?, UTC_TIMESTAMP())", [CLIENT, JSON.stringify([CB])]);
    clientRow = r.insertId;
  });

  /** A real connection of `userId` with `levels`: consent → code → the token pair. */
  async function connected(levels = ['read'], userId = 7) {
    const requestId = await svc.createAuthRequest(pool, { mcpClientId: clientRow, redirectUri: CB, codeChallenge: CHALLENGE, resource: RESOURCE, scope: 'read', state: 'st-1', host: APP, ip: '198.51.100.4', userAgent: 'jest' });
    const a = await T.approveRequest(pool, { host: APP, requestId, userId, levels });
    expect(a.ok).toBe(true);
    const x = await T.exchangeCode(pool, { code: back(a.redirectUrl).searchParams.get('code'), clientId: CLIENT, host: APP, redirectUri: CB, codeVerifier: VERIFIER, resource: RESOURCE });
    expect(x.ok).toBe(true);
    return { grantId: a.grantId, code: back(a.redirectUrl).searchParams.get('code'), ...x.body };
  }
  const ask = (token, over = {}) => T.resolveAccess(pool, { token, host: APP, mode: 'on', ...over });

  test('a live token: the person as the row has them, the connection, its live levels', async () => {
    const c = await connected(['read'], 7);
    const r = await ask(c.access_token);
    expect(r).toEqual({
      ok: true,
      grant: { id: c.grantId, clientId: clientRow, clientUrl: CLIENT, clientName: 'Example AI', levels: ['read'], approvedBy: null },
      user: { id: 7, username: 'staff.person', user_type: 1, user_auth: 'authorized', roles: ['staff', 'attorney'], su: false, ai: false },
    });
    // it only read: the grant is as it was
    const g = await grantRow(c.grantId);
    expect([g.revoked_at, g.revoked_reason]).toEqual([null, null]);
  });

  test('not an access token: the refresh token, the spent code, an unknown token, and anything that is not text', async () => {
    const c = await connected();
    expect(await ask(c.refresh_token)).toEqual({ ok: false, reason: 'token_unknown' });
    expect(await ask(c.code)).toEqual({ ok: false, reason: 'token_unknown' });
    expect(await ask('ycoa_' + 'Z'.repeat(22))).toEqual({ ok: false, reason: 'token_unknown' });
    // a request value is text before it is a SQL parameter: an array would reach `token_hash = ?` as a bare list
    for (const bad of [[c.access_token], [0], 0, null, undefined, { toString: () => c.access_token }, c.access_token + ' ', ' ' + c.access_token]) {
      expect(await ask(bad)).toEqual({ ok: false, reason: 'token_unknown' });
    }
    // the lookup itself asks for an access row: a live row of another kind is not found, whatever the token looks like
    const shaped = 'ycoa_' + 'Y'.repeat(22);
    await q("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, UTC_TIMESTAMP() + INTERVAL 1 HOUR)", [sha(shaped), c.grantId]);
    expect(await ask(shaped)).toEqual({ ok: false, reason: 'token_unknown' });
    expect((await ask(c.access_token)).ok).toBe(true);
  });

  test('"expired" is MySQL\'s clock; a revoked grant, another host and another resource are refused and end nothing', async () => {
    const c = await connected();
    expect(await ask(c.access_token, { host: 'app2.example.test' })).toEqual({ ok: false, reason: 'host_mismatch', grantId: c.grantId, revoked: false });
    expect(await ask(c.access_token, { host: '' })).toEqual({ ok: false, reason: 'host_mismatch' });
    expect(await ask(c.access_token, { mode: 'off' })).toEqual({ ok: false, reason: 'mode_closed' });
    await q('UPDATE mcp_grants SET resource = ? WHERE id = ?', [`https://${APP}/other`, c.grantId]);
    expect(await ask(c.access_token)).toEqual({ ok: false, reason: 'resource_mismatch', grantId: c.grantId, revoked: false });
    await q('UPDATE mcp_grants SET resource = ? WHERE id = ?', [RESOURCE, c.grantId]);
    expect((await grantRow(c.grantId)).revoked_at).toBeNull();

    await q('UPDATE mcp_tokens SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE token_hash = ?', [sha(c.access_token)]);
    expect(await ask(c.access_token)).toEqual({ ok: false, reason: 'token_expired', grantId: c.grantId });
    await q('UPDATE mcp_tokens SET expires_at = UTC_TIMESTAMP() + INTERVAL 5 SECOND WHERE token_hash = ?', [sha(c.access_token)]);
    expect((await ask(c.access_token)).ok).toBe(true);

    await T.revokeOne(pool, c.grantId, { userId: 7, su: false });
    expect(await ask(c.access_token)).toEqual({ ok: false, reason: 'grant_revoked', grantId: c.grantId, revoked: false });
  });

  test('levels: removed and lapsed ones are not live; dev only while the person holds the superuser role', async () => {
    const c = await connected(['read'], 6);
    // A FIXTURE row, written by hand: consent never writes this level — services/mcpOauthTokens.tickDev is its only writer (tests/mcpDevLevel.mysql.test.js).
    await q("INSERT INTO mcp_grant_levels (grant_id, level, granted_by, expires_at) VALUES (?, 'dev', 6, UTC_TIMESTAMP() + INTERVAL 30 DAY)", [c.grantId]);
    // were the level taken off the list (lib/mcpLevels.js), its row would open nothing — tests/mcpDevLevel.mysql.test.js holds the rest
    const shipped = jest.spyOn(require('../lib/mcpLevels'), 'isShipped').mockImplementation((l) => l === 'read');
    expect((await ask(c.access_token)).grant.levels).toEqual(['read']);
    shipped.mockRestore();
    try {
    expect((await ask(c.access_token)).grant.levels).toEqual(['read', 'dev']);
    expect((await ask(c.access_token)).user).toMatchObject({ id: 6, roles: ['it', 'admin', 'staff', 'su'], su: true });
    // the role is taken away: dev is gone from the next call, the rest stays
    await q("UPDATE users SET roles = 'it,admin,staff' WHERE user = 6");
    expect((await ask(c.access_token)).grant.levels).toEqual(['read']);
    await q("UPDATE users SET roles = 'it,admin,staff,su' WHERE user = 6");
    // dev lapses on its own clock
    await q("UPDATE mcp_grant_levels SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE grant_id = ? AND level = 'dev'", [c.grantId]);
    expect((await ask(c.access_token)).grant.levels).toEqual(['read']);
    // read is narrowed away on the connections page
    await q("UPDATE mcp_grant_levels SET removed_at = UTC_TIMESTAMP() WHERE grant_id = ? AND level = 'read'", [c.grantId]);
    const none = await ask(c.access_token);
    expect([none.ok, none.grant.levels]).toEqual([true, []]);
    // a level the app does not know is never handed on
    await q("INSERT INTO mcp_grant_levels (grant_id, level, granted_by) VALUES (?, 'root', 6)", [c.grantId]);
    expect((await ask(c.access_token)).grant.levels).toEqual([]);
    } finally { shipped.mockRestore(); }
  });

  test('"su" mode answers a superuser\'s connection only, and ends nobody\'s', async () => {
    const staff = await connected(['read'], 7);
    const root = await connected(['read'], 6);
    expect(await ask(staff.access_token, { mode: 'su' })).toEqual({ ok: false, reason: 'mode_closed', grantId: staff.grantId });
    expect((await ask(root.access_token, { mode: 'su' })).ok).toBe(true);
    expect((await ask(staff.access_token, { mode: 'on' })).ok).toBe(true);
    expect((await grantRow(staff.grantId)).revoked_at).toBeNull();
  });

  test('a person no longer authorized ENDS the connection — committed, by the system, the sealed pair cleared', async () => {
    const c = await connected(['read'], 7);
    const again = await T.refresh(pool, { refreshToken: c.refresh_token, clientId: CLIENT, host: APP });   // leaves a sealed pair on the spent row
    expect(again.ok).toBe(true);
    expect((await q('SELECT COUNT(*) AS n FROM mcp_tokens WHERE grant_id = ? AND successor_enc IS NOT NULL', [c.grantId]))[0].n).toBe(1);
    await q("UPDATE users SET user_auth = 'unauthorized' WHERE user = 7");
    expect(await ask(again.body.access_token)).toEqual({ ok: false, reason: 'user_not_authorized', grantId: c.grantId, revoked: true });
    const g = await grantRow(c.grantId);
    expect([g.revoked_at instanceof Date, g.revoked_reason, g.revoked_by]).toEqual([true, 'user_disabled', null]);
    expect((await q('SELECT COUNT(*) AS n FROM mcp_tokens WHERE grant_id = ? AND successor_enc IS NOT NULL', [c.grantId]))[0].n).toBe(0);
    // re-enabled: the connection stays ended
    await q("UPDATE users SET user_auth = 'authorized' WHERE user = 7");
    expect(await ask(again.body.access_token)).toEqual({ ok: false, reason: 'grant_revoked', grantId: c.grantId, revoked: false });
    // a person whose row is gone altogether
    const other = await connected(['read'], 6);
    await q('DELETE FROM users WHERE user = 6');
    expect(await ask(other.access_token)).toMatchObject({ ok: false, reason: 'user_not_authorized', revoked: true });
  });

  test('a log-everyone-out ENDS the connection; an unset or unreadable version ends nothing', async () => {
    process.env.JWT_VERSION = '3';
    const c = await connected();
    expect((await ask(c.access_token)).ok).toBe(true);
    for (const v of [undefined, 'three', '']) {
      if (v === undefined) delete process.env.JWT_VERSION; else process.env.JWT_VERSION = v;
      expect([v, (await ask(c.access_token)).ok]).toEqual([v, true]);
    }
    process.env.JWT_VERSION = '4';
    expect(await ask(c.access_token)).toEqual({ ok: false, reason: 'jwt_version', grantId: c.grantId, revoked: true });
    const g = await grantRow(c.grantId);
    expect([g.revoked_reason, g.revoked_by]).toEqual(['jwt_version', null]);
    process.env.JWT_VERSION = '3';
    expect((await ask(c.access_token)).reason).toBe('grant_revoked');
  });

  test('the call log on the real table: started with no end, closed by its id; a refusal is written closed; values are cut to their columns', async () => {
    const c = await connected(['read'], 7);
    const ctx = { db: pool, auth: { userId: 7, mcpGrant: { id: c.grantId, clientId: clientRow, levels: ['read'] } }, ip: '2001:db8::' + 'f'.repeat(80), userAgent: 'U'.repeat(400) };
    const id = await G.logStart(ctx, { tool: 'lookup_routes', args: { q: '/api/cases' } });
    expect(Number.isInteger(id) && id > 0).toBe(true);
    let [row] = await q('SELECT * FROM mcp_call_log WHERE id = ?', [id]);
    expect(row).toMatchObject({ grant_id: c.grantId, user_id: 7, mcp_client_id: clientRow, tool: 'lookup_routes', method: null, route: null, tier: null, args: '{"q":"/api/cases"}', args_truncated: 0, outcome: 'started', http_status: null, error: null, duration_ms: null, finished_at: null });
    expect([row.request_ip.length, row.user_agent.length, row.created_at instanceof Date]).toEqual([64, 255, true]);
    await G.logFinish(ctx, id, { outcome: 'ok', durationMs: 12 });
    [row] = await q('SELECT * FROM mcp_call_log WHERE id = ?', [id]);
    expect([row.outcome, row.error, row.duration_ms, row.finished_at instanceof Date]).toEqual(['ok', null, 12, true]);

    const refusedId = await G.logStart(ctx, { tool: 't'.repeat(200), args: { pad: 'é'.repeat(5000) }, outcome: 'refused', error: 'x'.repeat(900) });
    [row] = await q('SELECT *, LENGTH(args) AS bytes FROM mcp_call_log WHERE id = ?', [refusedId]);
    expect([row.tool.length, row.outcome, row.error.length, row.args_truncated, row.duration_ms, row.finished_at instanceof Date]).toEqual([64, 'refused', 500, 1, 0, true]);
    expect(row.bytes).toBeLessThanOrEqual(G.ARGS_CAP);
    expect(row.bytes).toBeGreaterThan(G.ARGS_CAP - 4);
    expect(row.args.endsWith('é')).toBe(true);           // cut between characters, never inside one

    const failedId = await G.logStart(ctx, { tool: 'read_source', args: {} });
    await G.logFinish(ctx, failedId, { outcome: 'error', error: 'NOT_FOUND: ' + 'y'.repeat(900), durationMs: 3 });
    [row] = await q('SELECT outcome, error FROM mcp_call_log WHERE id = ?', [failedId]);
    expect([row.outcome, row.error.length]).toEqual(['error', 500]);
    // a tool that calls a route (P1b-5): the method, the route, its tier at the start; the route's status at the end — each cut or dropped to its column
    const getId = await G.logStart(ctx, { tool: 'api_get', args: { path: '/api/cases/5' }, method: 'GET', route: '/api/cases/:id', tier: 0 });
    await G.logFinish(ctx, getId, { outcome: 'ok', durationMs: 40, httpStatus: 403 });
    [row] = await q('SELECT * FROM mcp_call_log WHERE id = ?', [getId]);
    expect(row).toMatchObject({ tool: 'api_get', method: 'GET', route: '/api/cases/:id', tier: 0, outcome: 'ok', http_status: 403, duration_ms: 40 });
    const longId = await G.logStart(ctx, { tool: 'api_get', args: {}, method: 'M'.repeat(40), route: '/' + 'r'.repeat(900), tier: 'zero', outcome: 'refused', error: 'no' });
    await G.logFinish(ctx, longId, { outcome: 'refused', durationMs: 0, httpStatus: '200' });
    [row] = await q('SELECT * FROM mcp_call_log WHERE id = ?', [longId]);
    expect([row.method.length, row.route.length, row.tier, row.http_status]).toEqual([8, 255, null, null]);
    // closing a row never throws, even with the database gone: the tool has already run
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(G.logFinish({ db: { query: async () => { throw new Error('gone'); } } }, id, { outcome: 'ok', durationMs: 1 })).resolves.toBeUndefined();
    expect(quiet).toHaveBeenCalledTimes(1);
    quiet.mockRestore();
    // …but opening one does: the caller must not run the tool
    await expect(G.logStart({ ...ctx, auth: { userId: 7, mcpGrant: { id: null, clientId: clientRow } } }, { tool: 'whoami', args: {} })).rejects.toThrow();
  });
});
