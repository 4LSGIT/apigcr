// tests/mcpOauthTokens.mysql.test.js
//
/**
 * services/mcpOauthTokens.js on REAL MySQL — consent → code → tokens →
 * refresh rotation → reuse, with the production table definitions (foreign
 * keys, unique `rotated_from`, utf8mb4_bin) and real row locks.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_mcp_p1a2b_test npx jest tests/mcpOauthTokens.mysql.test.js --runInBand
 * The database name must end in _test. This suite DROPS and recreates the six
 * mcp_* tables and its own minimal `users`. Give it its OWN database: the
 * other mcpOauth twins drop the same tables.
 *
 * WHAT IS LOCKED
 *   - approve: one grant, its levels (dev lapses in 30 days, the others do
 *     not), one 60-second code; the request is spent — a second answer, an
 *     expired or unknown request, an unauthorized user, bad levels are
 *     refused and make nothing; decline makes nothing;
 *   - code exchange: bound to client, return address and PKCE verifier; a
 *     failed attempt does not spend it; a second use revokes the grant;
 *   - only hashes are stored — no raw code or token in any column;
 *   - refresh: rotates (one successor, by `rotated_from`); the spent token
 *     repeated inside 60 s gets the SAME pair; once its successor is used,
 *     the window has passed, or the ciphertext is gone, a repeat is REUSE and
 *     the grant is revoked — COMMITTED, though the request was refused;
 *   - two refreshes of one token at once: one rotation, the same pair twice;
 *   - every token request re-checks the user, the log-out version, the
 *     client and the resource; a disabled user or a version bump ends the
 *     grant;
 *   - revoke: the grant's own client, with an access or refresh token.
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
  console.warn(`[mcpOauthTokens.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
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

d('MCP OAuth grants and tokens on real MySQL', () => {
  let pool; let svc; let T; let clientRow;
  const savedEnv = { key: process.env.CREDENTIALS_ENCRYPTION_KEY, ver: process.env.JWT_VERSION };
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const dropAll = async () => { for (const t of M.TABLES.slice().reverse()) await q(`DROP TABLE IF EXISTS \`${t}\``); await q('DROP TABLE IF EXISTS users, user_secrets'); };
  const grantRow = async (id) => (await q('SELECT * FROM mcp_grants WHERE id = ?', [id]))[0];
  const tok = async (raw) => (await q('SELECT *, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), expires_at) AS ttl, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), successor_until) AS win FROM mcp_tokens WHERE token_hash = ?', [sha(raw)]))[0];

  beforeAll(async () => {
    process.env.CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    delete process.env.JWT_VERSION;
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 6, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    await dropAll();
    for (const { sql } of M.plan()) await q(sql);
    await q('CREATE TABLE users (user tinyint NOT NULL PRIMARY KEY, user_type tinyint(1) NOT NULL DEFAULT \'1\', ai_as_staff tinyint(1) NOT NULL DEFAULT 0, user_auth varchar(20) NOT NULL, roles varchar(64) NOT NULL DEFAULT \'\', password_version int unsigned NOT NULL DEFAULT 0)');
    await q(require('../scripts/userSecretsCreate').DDL);   // replacePassword writes both
    svc = require('../services/mcpOauthService');
    T = require('../services/mcpOauthTokens');
  });
  afterAll(async () => {
    if (savedEnv.key === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY; else process.env.CREDENTIALS_ENCRYPTION_KEY = savedEnv.key;
    if (savedEnv.ver === undefined) delete process.env.JWT_VERSION; else process.env.JWT_VERSION = savedEnv.ver;
    if (pool) { await dropAll(); await pool.end(); }
  });
  beforeEach(async () => {
    delete process.env.JWT_VERSION;
    for (const t of ['mcp_tokens', 'mcp_grant_levels', 'mcp_grants', 'mcp_auth_requests', 'mcp_clients', 'users', 'user_secrets']) await q(`DELETE FROM ${t}`);
    await q("INSERT INTO users (user, user_auth, roles) VALUES (6, 'authorized - SU', 'su'), (7, 'authorized', ''), (8, 'unauthorized', '')");
    const r = await q("INSERT INTO mcp_clients (client_id, client_name, redirect_uris, fetched_at) VALUES (?, 'Example AI', ?, UTC_TIMESTAMP())", [CLIENT, JSON.stringify([CB])]);
    clientRow = r.insertId;
  });

  const pending = (over = {}) => svc.createAuthRequest(pool, { mcpClientId: clientRow, redirectUri: CB, codeChallenge: CHALLENGE, resource: RESOURCE, scope: 'read', state: 'st-1', host: APP, ip: '198.51.100.4', userAgent: 'jest', ...over });
  async function approved(levels = ['read'], userId = 6) {
    const requestId = await pending();
    const a = await T.approveRequest(pool, { host: APP, requestId, userId, levels });
    expect(a.ok).toBe(true);
    return { ...a, requestId, code: back(a.redirectUrl).searchParams.get('code') };
  }
  const exch = (code, over = {}) => T.exchangeCode(pool, { code, clientId: CLIENT, host: APP, redirectUri: CB, codeVerifier: VERIFIER, resource: RESOURCE, ...over });
  async function connected(levels) {
    const a = await approved(levels);
    const x = await exch(a.code);
    expect(x.ok).toBe(true);
    return { ...a, ...x.body };
  }
  const ref = (refreshToken, over = {}) => T.refresh(pool, { refreshToken, clientId: CLIENT, host: APP, ...over });

  // ── consent ───────────────────────────────────────────────────────────────
  test('approve: the grant, its levels, a 60-second code, the request spent; the browser goes back with code, state and iss', async () => {
    const requestId = await pending();
    const a = await T.approveRequest(pool, { host: APP, requestId, userId: 6, levels: ['read', 'write'], resetRiskAck: true });
    const u = back(a.redirectUrl);
    expect(u.base).toBe(CB);
    expect([u.searchParams.get('state'), u.searchParams.get('iss'), T.kindOfToken(u.searchParams.get('code'))]).toEqual(['st-1', `https://${APP}`, 'code']);

    const g = await grantRow(a.grantId);
    expect(g).toMatchObject({ user_id: 6, mcp_client_id: clientRow, redirect_uri: CB, resource: RESOURCE, host: APP, jwt_version: 1, revoked_at: null, last_used_at: null });
    expect(g.reset_risk_ack_at).not.toBe(null);
    const [rq] = await q('SELECT id, used_at, outcome, user_id FROM mcp_auth_requests');
    expect([rq.outcome, rq.user_id, rq.used_at !== null, g.auth_request_id]).toEqual(['approved', 6, true, rq.id]);
    const levels = await q('SELECT level, granted_by, TIMESTAMPDIFF(HOUR, UTC_TIMESTAMP(), expires_at) AS hrs FROM mcp_grant_levels WHERE grant_id = ? ORDER BY id', [a.grantId]);
    expect(levels.map((l) => [l.level, l.granted_by, l.hrs])).toEqual([['read', 6, null], ['write', 6, null]]);   // an approval's levels have no end date; the developer level is never one of them (tests/mcpDevLevel.mysql.test.js)
    const code = await tok(u.searchParams.get('code'));
    expect([code.kind, code.grant_id, code.auth_request_id, code.spent_at]).toEqual(['code', a.grantId, rq.id, null]);
    expect(code.ttl).toBeGreaterThan(50);
    expect(code.ttl).toBeLessThanOrEqual(60);
  });

  test('without the acknowledgement the grant records none', async () => {
    const a = await approved();
    expect((await grantRow(a.grantId)).reset_risk_ack_at).toBe(null);
  });

  test('refused, and nothing is made: a second answer, an expired or unknown request, an unauthorized user, bad levels', async () => {
    const count = async () => [(await q('SELECT COUNT(*) AS n FROM mcp_grants'))[0].n, (await q('SELECT COUNT(*) AS n FROM mcp_tokens'))[0].n];
    const requestId = await pending();
    for (const levels of [[], ['admin'], ['read', 'read'], 'read', undefined]) expect(await T.approveRequest(pool, { host: APP, requestId, userId: 6, levels })).toEqual({ ok: false, reason: 'levels' });
    for (const userId of [8, 99]) expect(await T.approveRequest(pool, { host: APP, requestId, userId, levels: ['read'] })).toEqual({ ok: false, reason: 'user' });
    expect(await T.approveRequest(pool, { host: APP, requestId, userId: '6', levels: ['read'] })).toEqual({ ok: false, reason: 'user' });
    for (const bad of ['A'.repeat(22), 'short', undefined, ['x']]) expect(await T.approveRequest(pool, { host: APP, requestId: bad, userId: 6, levels: ['read'] })).toEqual({ ok: false, reason: 'request_unknown' });
    expect(await count()).toEqual([0, 0]);
    expect((await q('SELECT used_at FROM mcp_auth_requests'))[0].used_at).toBe(null);   // the refusals did not spend it

    await q('UPDATE mcp_auth_requests SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND');
    expect(await T.approveRequest(pool, { host: APP, requestId, userId: 6, levels: ['read'] })).toEqual({ ok: false, reason: 'request_expired' });
    expect(await T.declineRequest(pool, { host: APP, requestId, userId: 6 })).toEqual({ ok: false, reason: 'request_expired' });
    await q('UPDATE mcp_auth_requests SET expires_at = UTC_TIMESTAMP() + INTERVAL 5 MINUTE');
    expect((await T.approveRequest(pool, { host: APP, requestId, userId: 6, levels: ['read'] })).ok).toBe(true);
    expect(await T.approveRequest(pool, { host: APP, requestId, userId: 6, levels: ['read'] })).toEqual({ ok: false, reason: 'request_used' });
    expect(await T.declineRequest(pool, { host: APP, requestId, userId: 6 })).toEqual({ ok: false, reason: 'request_used' });
    expect(await count()).toEqual([1, 1]);
  });

  test('a request is answered on the app host it was made on: another host, or none, is refused and spends nothing', async () => {
    const requestId = await pending();
    for (const host of ['app2.example.test', undefined, '']) {
      expect(await T.approveRequest(pool, { requestId, userId: 6, levels: ['read'], host })).toEqual({ ok: false, reason: 'host_mismatch' });
      expect(await T.declineRequest(pool, { requestId, userId: 6, host })).toEqual({ ok: false, reason: 'host_mismatch' });
    }
    expect((await q('SELECT COUNT(*) AS n FROM mcp_grants'))[0].n).toBe(0);
    expect((await q('SELECT used_at FROM mcp_auth_requests'))[0].used_at).toBe(null);
    expect((await T.approveRequest(pool, { requestId, userId: 6, levels: ['read'], host: APP })).ok).toBe(true);
  });

  test('decline is for an authorized user too: a disabled or unknown one is refused and the request stays open', async () => {
    const requestId = await pending();
    for (const userId of [8, 99]) expect(await T.declineRequest(pool, { requestId, userId, host: APP })).toEqual({ ok: false, reason: 'user' });
    expect((await q('SELECT used_at FROM mcp_auth_requests'))[0].used_at).toBe(null);
    expect((await T.declineRequest(pool, { requestId, userId: 7, host: APP })).ok).toBe(true);
  });

  test('the acknowledgement is recorded only for a real true', async () => {
    for (const [ack, recorded] of [[true, true], ['true', false], [1, false], [undefined, false]]) {
      const requestId = await pending();
      const a = await T.approveRequest(pool, { requestId, userId: 6, levels: ['read'], host: APP, resetRiskAck: ack });
      expect([ack, (await grantRow(a.grantId)).reset_risk_ack_at !== null]).toEqual([ack, recorded]);
    }
  });

  test('readRequest: what the consent pane shows — and it locks and spends nothing', async () => {
    const requestId = await pending();
    const r = await T.readRequest(pool, requestId);
    expect(r).toMatchObject({ host: APP, redirectUri: CB, resource: RESOURCE, scope: 'read', clientId: CLIENT, clientName: 'Example AI', clientRedirectUris: [CB] });
    expect(r.secondsLeft).toBeGreaterThan(590);
    expect(r.secondsLeft).toBeLessThanOrEqual(600);
    expect(JSON.stringify(r)).not.toContain('st-1');                           // the client's state is not the pane's business
    expect((await q('SELECT used_at FROM mcp_auth_requests'))[0].used_at).toBe(null);
    for (const bad of ['A'.repeat(22), 'short', undefined, ['x'], requestId + 'x']) expect(await T.readRequest(pool, bad)).toBe(null);
    await q('UPDATE mcp_auth_requests SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND');
    expect(await T.readRequest(pool, requestId)).toBe(null);                    // expired
    const second = await pending();
    expect((await T.readRequest(pool, second)).host).toBe(APP);
    await T.declineRequest(pool, { requestId: second, userId: 6, host: APP });
    expect(await T.readRequest(pool, second)).toBe(null);                       // answered
  });

  // ── the password behind an approval (P1a-4c) ──────────────────────────────
  const userRow = async (u) => (await q('SELECT s.password_hash, s.reset_token, s.reset_expires, u.password_version FROM users u LEFT JOIN user_secrets s ON s.user = u.user WHERE u.user = ?', [u]))[0];
  const live = async (u) => (await q('SELECT id FROM mcp_grants WHERE user_id = ? AND revoked_at IS NULL ORDER BY id', [u])).map((r) => r.id);

  test('replacePassword: the hash, the link cleared, the version + 1 and every connection of that person ended — and nobody else\'s', async () => {
    const a = await approved(['read'], 6);
    const b = await approved(['read'], 6);
    const other = await approved(['read'], 7);
    await q("INSERT INTO user_secrets (user, password_hash, reset_token, reset_expires) VALUES (6, 'not-a-real-hash-0', 'AnOutstandingLink00001', UTC_TIMESTAMP() + INTERVAL 30 MINUTE)");
    expect(await T.replacePassword(pool, 6, 'not-a-real-hash-1', 7)).toEqual({ found: true, ended: [a.grantId, b.grantId] });
    expect(await userRow(6)).toEqual({ password_hash: 'not-a-real-hash-1', reset_token: null, reset_expires: null, password_version: 1 });
    const rows = await q('SELECT id, revoked_reason, revoked_by, revoked_at IS NOT NULL AS ended FROM mcp_grants ORDER BY id');
    expect(rows.map((r) => [r.id, r.revoked_reason, r.revoked_by, !!r.ended])).toEqual([[a.grantId, 'password_change', 7, true], [b.grantId, 'password_change', 7, true], [other.grantId, null, null, false]]);
    expect((await userRow(7)).password_version).toBe(0);
    // by nobody (the emailed link); a second change counts again; nothing left to end
    expect(await T.replacePassword(pool, 6, 'not-a-real-hash-2')).toEqual({ found: true, ended: [] });
    expect((await userRow(6)).password_version).toBe(2);
    // only while what the caller checked still holds: the version it read…
    expect(await T.replacePassword(pool, 6, 'not-a-real-hash-x', 6, { version: 1 })).toEqual({ found: false, ended: [] });
    expect(await T.replacePassword(pool, 6, 'not-a-real-hash-x', 6, { version: 3 })).toEqual({ found: false, ended: [] });
    expect(await userRow(6)).toEqual({ password_hash: 'not-a-real-hash-2', reset_token: null, reset_expires: null, password_version: 2 });
    expect((await T.replacePassword(pool, 6, 'not-a-real-hash-3', 6, { version: 2 })).found).toBe(true);
    // …or the emailed link: the stored one, unexpired — not another, not an expired one, not a cleared one, not a number
    await q("UPDATE user_secrets SET reset_token = 'AnOutstandingLink00002', reset_expires = UTC_TIMESTAMP() - INTERVAL 1 MINUTE WHERE user = 6");
    expect((await T.replacePassword(pool, 6, 'not-a-real-hash-x', null, { resetToken: 'AnOutstandingLink00002' })).found).toBe(false);
    await q("UPDATE user_secrets SET reset_expires = UTC_TIMESTAMP() + INTERVAL 30 MINUTE WHERE user = 6");
    expect((await T.replacePassword(pool, 6, 'not-a-real-hash-x', null, { resetToken: 'AnOutstandingLink00009' })).found).toBe(false);
    expect((await T.replacePassword(pool, 7, 'not-a-real-hash-x', null, { resetToken: 'AnOutstandingLink00002' })).found).toBe(false);
    expect((await userRow(6)).password_hash).toBe('not-a-real-hash-3');
    expect((await T.replacePassword(pool, 6, 'not-a-real-hash-4', null, { resetToken: 'AnOutstandingLink00002' })).found).toBe(true);
    expect((await T.replacePassword(pool, 6, 'not-a-real-hash-x', null, { resetToken: 'AnOutstandingLink00002' })).found).toBe(false);   // spent
    expect(await userRow(6)).toEqual({ password_hash: 'not-a-real-hash-4', reset_token: null, reset_expires: null, password_version: 4 });
    for (const only of [{ version: '4' }, { version: -1 }, { version: 4.5 }, { version: [4] }, { resetToken: 0 }, { resetToken: [0] }, { resetToken: '' }, { version: 4, resetToken: 'x' }, { token: 'x' }, { version: undefined }]) {
      await expect(T.replacePassword(pool, 6, 'not-a-real-hash-x', 6, only)).rejects.toThrow(/replacePassword/);
    }
    await q("UPDATE users SET password_version = 2 WHERE user = 6");
    // nobody there: nothing written
    expect(await T.replacePassword(pool, 99, 'not-a-real-hash-3', 6)).toEqual({ found: false, ended: [] });
    for (const bad of [['6', 'h'], [[6], 'h'], [6.5, 'h'], [-1, 'h'], [6, ''], [6, undefined], [6, ['h']], [6, 12]]) {
      await expect(T.replacePassword(pool, bad[0], bad[1], 6)).rejects.toThrow(/replacePassword/);
    }
    expect((await userRow(6)).password_version).toBe(2);
  });

  test('a sign-in checked against the OLD password approves nothing after the change — whenever its token is signed', async () => {
    // the sign-in reads the hash and the version in one row…
    const [seen] = [await userRow(6)];
    // …the password changes while it is still comparing…
    await T.replacePassword(pool, 6, 'not-a-real-hash-1', 6);
    // …and it is signed afterwards, carrying what it read. No clock is consulted.
    const requestId = await pending();
    for (const passwordVersion of [seen.password_version, undefined, null, 2, '1', 1.5]) {
      expect([String(passwordVersion), await T.approveRequest(pool, { host: APP, requestId, userId: 6, levels: ['read'], passwordVersion })]).toEqual([String(passwordVersion), { ok: false, reason: 'password_changed' }]);
    }
    expect([await live(6), (await q('SELECT COUNT(*) AS n FROM mcp_tokens'))[0].n, (await q('SELECT used_at FROM mcp_auth_requests'))[0].used_at]).toEqual([[], 0, null]);
    // the password given again since: approved, on the same request
    expect((await T.approveRequest(pool, { host: APP, requestId, userId: 6, levels: ['read'], passwordVersion: 1 })).ok).toBe(true);
    // one person's version is one person's; a disabled person is refused as that
    expect((await T.approveRequest(pool, { host: APP, requestId: await pending(), userId: 7, levels: ['read'] })).ok).toBe(true);
    expect(await T.approveRequest(pool, { host: APP, requestId: await pending(), userId: 8, levels: ['read'], passwordVersion: 0 })).toEqual({ ok: false, reason: 'user' });
  });

  test('the connections cannot be ended → the password is NOT changed: one transaction, rolled back whole', async () => {
    const a = await approved(['read'], 6);
    await q("INSERT INTO user_secrets (user, password_hash, reset_token) VALUES (6, 'not-a-real-hash-0', 'AnOutstandingLink00001')");
    let failed = 0;
    const failing = {                                                    // the pool, with the grant UPDATE failing once it is reached
      query: (...args) => pool.query(...args),
      getConnection: async () => {
        const conn = await pool.getConnection();
        const real = conn.query.bind(conn);
        conn.query = (sql, params) => {
          if (/^UPDATE mcp_grants SET revoked_at/.test(String(sql).trim())) { failed++; conn.query = real; return Promise.reject(new Error('db down')); }
          return real(sql, params);
        };
        return conn;
      },
    };
    await expect(T.replacePassword(failing, 6, 'not-a-real-hash-1', 6)).rejects.toThrow('db down');
    expect(failed).toBe(1);
    expect(await userRow(6)).toMatchObject({ password_hash: 'not-a-real-hash-0', reset_token: 'AnOutstandingLink00001', password_version: 0 });
    expect(await live(6)).toEqual([a.grantId]);
    // and the same call on the real pool goes through
    expect(await T.replacePassword(pool, 6, 'not-a-real-hash-1', 6)).toEqual({ found: true, ended: [a.grantId] });
  });

  test('an approval in flight holds the person\'s row: the password change WAITS for it, then ends the grant it made', async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const requestId = await pending();
    const blocker = await pool.getConnection();
    let approving; let changing; let changed = false;
    try {
      await blocker.query('LOCK TABLES mcp_grant_levels WRITE');           // the approval stops at its levels INSERT, after it has read users
      approving = T.approveRequest(pool, { host: APP, requestId, userId: 6, levels: ['read'] });
      await sleep(400);
      changing = T.replacePassword(pool, 6, 'not-a-real-hash-1', 6).then((v) => { changed = true; return v; });
      await sleep(600);
      expect(changed).toBe(false);                                         // without FOR SHARE in approveRequest it lands at once, and the grant outlives the password
      // another person's password is not held up
      expect(await Promise.race([T.replacePassword(pool, 7, 'not-a-real-hash-7', 7), sleep(3000).then(() => 'stuck')])).toEqual({ found: true, ended: [] });
    } finally {
      await blocker.query('UNLOCK TABLES');
      blocker.release();
    }
    const a = await approving;
    expect(a.ok).toBe(true);
    expect(await changing).toEqual({ found: true, ended: [a.grantId] });
    expect(await live(6)).toEqual([]);
  });

  test('approvals and password changes at random, many times: never a live grant under a version it was not approved on', async () => {
    for (let round = 0; round < 12; round++) {
      const ids = await Promise.all([0, 1, 2].map(() => pending()));
      const v = (await userRow(6)).password_version;
      const done = await Promise.all([
        ...ids.map((requestId) => T.approveRequest(pool, { host: APP, requestId, userId: 6, levels: ['read'], passwordVersion: v })),
        T.replacePassword(pool, 6, `not-a-real-hash-${round}`, 6),
      ]);
      expect(done[3].found).toBe(true);
      // every approval either was refused (it read the row after the change) or made a grant the change then ended
      expect(await live(6)).toEqual([]);
      for (const r of done.slice(0, 3)) expect(r.ok === true || r.reason === 'password_changed').toBe(true);
    }
    expect((await userRow(6)).password_version).toBe(12);
  });

  test('two approvals of one request at once: exactly one grant', async () => {
    const requestId = await pending();
    const both = await Promise.all([1, 2, 3].map(() => T.approveRequest(pool, { host: APP, requestId, userId: 6, levels: ['read'] })));
    expect(both.map((b) => b.ok).sort()).toEqual([false, false, true]);
    expect((await q('SELECT COUNT(*) AS n FROM mcp_grants'))[0].n).toBe(1);
  });

  test('decline: the request is spent as declined, nothing else is made, the browser goes back with access_denied', async () => {
    const requestId = await pending();
    const r = await T.declineRequest(pool, { host: APP, requestId, userId: 7 });
    const u = back(r.redirectUrl);
    expect([u.searchParams.get('error'), u.searchParams.get('state'), u.searchParams.get('iss'), u.searchParams.get('code')]).toEqual(['access_denied', 'st-1', `https://${APP}`, null]);
    expect((await q('SELECT outcome, user_id FROM mcp_auth_requests'))[0]).toEqual({ outcome: 'declined', user_id: 7 });
    expect((await q('SELECT COUNT(*) AS n FROM mcp_grants'))[0].n).toBe(0);
    expect(await T.approveRequest(pool, { host: APP, requestId, userId: 7, levels: ['read'] })).toEqual({ ok: false, reason: 'request_used' });
  });

  // ── the code ──────────────────────────────────────────────────────────────
  test('exchange: a pair; the code is spent; an hour and thirty days; only hashes in the table', async () => {
    const a = await approved(['read']);
    const x = await exch(a.code);
    expect(x).toMatchObject({ ok: true, grantId: a.grantId, body: { token_type: 'Bearer', expires_in: 3600, scope: 'read' } });
    expect([T.kindOfToken(x.body.access_token), T.kindOfToken(x.body.refresh_token)]).toEqual(['access', 'refresh']);
    const [c, at, rt] = [await tok(a.code), await tok(x.body.access_token), await tok(x.body.refresh_token)];
    expect(c.spent_at).not.toBe(null);
    expect([at.kind, at.grant_id, at.rotated_from, rt.kind, rt.rotated_from, rt.spent_at]).toEqual(['access', a.grantId, null, 'refresh', null, null]);
    expect(at.ttl).toBeGreaterThan(3590); expect(at.ttl).toBeLessThanOrEqual(3600);
    expect(rt.ttl).toBeGreaterThan(30 * 86400 - 10); expect(rt.ttl).toBeLessThanOrEqual(30 * 86400);
    expect((await grantRow(a.grantId)).last_used_at).not.toBe(null);
    const dump = JSON.stringify([await q('SELECT * FROM mcp_tokens'), await q('SELECT * FROM mcp_grants'), await q('SELECT * FROM mcp_auth_requests')]);
    for (const raw of [a.code, x.body.access_token, x.body.refresh_token, a.requestId]) { expect(dump).not.toContain(raw); expect(dump).not.toContain(raw.slice(5)); }
  });

  test('a wrong verifier, return address, client or resource is refused WITHOUT spending the code; the right request then works', async () => {
    const a = await approved();
    expect(await exch(a.code, { codeVerifier: 'w'.repeat(64) })).toEqual({ ok: false, reason: 'pkce_failed', grantId: a.grantId });
    expect(await exch(a.code, { codeVerifier: CHALLENGE })).toMatchObject({ ok: false, reason: 'pkce_failed' });
    expect(await exch(a.code, { redirectUri: CB + '/' })).toMatchObject({ ok: false, reason: 'redirect_uri_mismatch' });
    expect(await exch(a.code, { clientId: 'https://ai.example.test/oauth/Client.json' })).toMatchObject({ ok: false, reason: 'client_mismatch' });
    expect(await exch(a.code, { resource: 'https://other.example.test/mcp' })).toMatchObject({ ok: false, reason: 'resource_mismatch' });
    expect((await tok(a.code)).spent_at).toBe(null);
    expect((await grantRow(a.grantId)).revoked_at).toBe(null);
    expect((await exch(a.code, { resource: undefined })).ok).toBe(true);      // resource is optional at the token endpoint
  });

  test('an expired code, an unknown code, a token of another kind', async () => {
    const a = await approved();
    await q("UPDATE mcp_tokens SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE kind = 'code'");
    expect(await exch(a.code)).toEqual({ ok: false, reason: 'code_expired', grantId: a.grantId });
    expect(await exch('ycoc_' + 'A'.repeat(22))).toEqual({ ok: false, reason: 'code_unknown' });
    const c = await connected();
    expect(await exch(c.access_token)).toEqual({ ok: false, reason: 'code_unknown' });
    expect(await exch('ycoc_' + c.refresh_token.slice(5))).toEqual({ ok: false, reason: 'code_unknown' });
  });

  test('a code used twice ends the grant it made — and the tokens of the first use die with it', async () => {
    const a = await approved();
    const first = await exch(a.code);
    expect(await exch(a.code)).toEqual({ ok: false, reason: 'code_replay', grantId: a.grantId, revoked: true });
    const g = await grantRow(a.grantId);
    expect([g.revoked_reason, g.revoked_at !== null, g.revoked_by]).toEqual(['code_replay', true, null]);
    expect(await ref(first.body.refresh_token)).toMatchObject({ ok: false, reason: 'grant_revoked' });
    expect(await exch(a.code)).toEqual({ ok: false, reason: 'code_replay', grantId: a.grantId, revoked: false });   // already ended
  });

  // ── refresh ───────────────────────────────────────────────────────────────
  test('rotate: a new pair; the old token is spent and holds the new pair ENCRYPTED for 60 seconds; one successor', async () => {
    const c = await connected();
    const r = await ref(c.refresh_token, { resource: RESOURCE });
    expect(r).toMatchObject({ ok: true, body: { token_type: 'Bearer', expires_in: 3600, scope: 'read' } });
    expect(r.body.refresh_token).not.toBe(c.refresh_token);
    expect(r.body.access_token).not.toBe(c.access_token);
    const [old, next] = [await tok(c.refresh_token), await tok(r.body.refresh_token)];
    expect(old.spent_at).not.toBe(null);
    expect(old.successor_enc.startsWith('ENCv1:')).toBe(true);
    expect(old.successor_enc).not.toContain(r.body.refresh_token.slice(5));
    expect(old.win).toBeGreaterThan(50); expect(old.win).toBeLessThanOrEqual(60);
    expect([next.rotated_from, next.spent_at, next.successor_enc]).toEqual([old.id, null, null]);
    expect(JSON.parse(require('../lib/credentialCrypto').decrypt(old.successor_enc))).toEqual({ access_token: r.body.access_token, refresh_token: r.body.refresh_token });
  });

  test('the spent token repeated inside the window gets the SAME pair, and makes nothing new', async () => {
    const c = await connected();
    const r1 = await ref(c.refresh_token);
    const before = (await q('SELECT COUNT(*) AS n FROM mcp_tokens'))[0].n;
    await q('UPDATE mcp_tokens SET spent_at = spent_at - INTERVAL 20 SECOND WHERE token_hash = ?', [sha(c.refresh_token)]);
    const r2 = await ref(c.refresh_token);
    expect(r2).toMatchObject({ ok: true, replayed: true });
    expect([r2.body.access_token, r2.body.refresh_token, r2.body.scope]).toEqual([r1.body.access_token, r1.body.refresh_token, 'read']);
    expect(r2.body.expires_in).toBeLessThanOrEqual(3580); expect(r2.body.expires_in).toBeGreaterThan(3570);
    expect((await q('SELECT COUNT(*) AS n FROM mcp_tokens'))[0].n).toBe(before);
    expect((await grantRow(c.grantId)).revoked_at).toBe(null);
    // use of the successor ACCESS token is not what closes the window; the successor REFRESH is
    expect((await ref(c.refresh_token)).ok).toBe(true);
  });

  test.each([
    ['the successor refresh token has been used', async (c, r1) => { expect((await ref(r1.body.refresh_token)).ok).toBe(true); }],
    ['the 60 seconds have passed', async (c) => { await q('UPDATE mcp_tokens SET successor_until = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE token_hash = ?', [sha(c.refresh_token)]); }],
    ['the ciphertext is gone', async (c) => { await q('UPDATE mcp_tokens SET successor_enc = NULL WHERE token_hash = ?', [sha(c.refresh_token)]); }],
  ])('REUSE once %s: the grant is revoked, and that is committed though the request was refused', async (_n, arrange) => {
    const c = await connected();
    const r1 = await ref(c.refresh_token);
    await arrange(c, r1);
    expect(await ref(c.refresh_token)).toEqual({ ok: false, reason: 'refresh_reuse', grantId: c.grantId, revoked: true });
    const g = await grantRow(c.grantId);                       // another connection: the revoke is committed
    expect([g.revoked_reason, g.revoked_at !== null]).toEqual(['refresh_reuse', true]);
    expect((await q('SELECT COUNT(*) AS n FROM mcp_tokens WHERE successor_enc IS NOT NULL'))[0].n).toBe(0);
    expect(await ref(r1.body.refresh_token)).toMatchObject({ ok: false, reason: 'grant_revoked' });   // the thief's and the owner's alike
  });

  test('using the successor clears the ciphertext on the token before it', async () => {
    const c = await connected();
    const r1 = await ref(c.refresh_token);
    expect((await tok(c.refresh_token)).successor_enc).not.toBe(null);
    await ref(r1.body.refresh_token);
    expect((await tok(c.refresh_token)).successor_enc).toBe(null);
    expect((await tok(r1.body.refresh_token)).successor_enc).not.toBe(null);
  });

  test('two refreshes of one token at once: one rotation, the same pair to both', async () => {
    const c = await connected();
    const [a, b, e] = await Promise.all([ref(c.refresh_token), ref(c.refresh_token), ref(c.refresh_token)]);
    expect([a.ok, b.ok, e.ok]).toEqual([true, true, true]);
    expect(new Set([a.body.refresh_token, b.body.refresh_token, e.body.refresh_token]).size).toBe(1);
    expect(new Set([a.body.access_token, b.body.access_token, e.body.access_token]).size).toBe(1);
    expect((await q("SELECT COUNT(*) AS n FROM mcp_tokens WHERE kind = 'refresh'"))[0].n).toBe(2);
    expect([a, b, e].filter((x) => x.replayed).length).toBe(2);
  });

  test('an old token repeated WHILE its successor rotates: no deadlock — the grant row is locked first, so the two queue', async () => {
    for (let i = 0; i < 12; i++) {
      const c = await connected();
      const r1 = await ref(c.refresh_token);
      const [a, b] = await Promise.all([ref(c.refresh_token), ref(r1.body.refresh_token)]);   // a throw (ER_LOCK_DEADLOCK) fails here
      // either order is a legal outcome; what may not happen is an error, or both winning after the successor was used
      expect(b.ok || b.reason === 'grant_revoked').toBe(true);
      expect(a.ok || a.reason === 'refresh_reuse').toBe(true);
      await q('DELETE FROM mcp_tokens'); await q('DELETE FROM mcp_grant_levels'); await q('DELETE FROM mcp_grants'); await q('DELETE FROM mcp_auth_requests');
    }
  });

  test('a chain of rotations: each token has one successor, and only the newest works', async () => {
    const c = await connected();
    let cur = c.refresh_token; const seen = [cur];
    for (let i = 0; i < 4; i++) { const r = await ref(cur); expect(r.ok).toBe(true); cur = r.body.refresh_token; seen.push(cur); }
    const rows = await q("SELECT id, rotated_from FROM mcp_tokens WHERE kind = 'refresh' ORDER BY id");
    expect(rows.map((r, i) => r.rotated_from === (i ? rows[i - 1].id : null))).toEqual([true, true, true, true, true]);
    expect(await ref(seen[1])).toMatchObject({ ok: false, reason: 'refresh_reuse', revoked: true });
    expect(await ref(cur)).toMatchObject({ ok: false, reason: 'grant_revoked' });
  });

  test('idle thirty days: the token has expired — refused, the grant not revoked by this', async () => {
    const c = await connected();
    await q('UPDATE mcp_tokens SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE token_hash = ?', [sha(c.refresh_token)]);
    expect(await ref(c.refresh_token)).toEqual({ ok: false, reason: 'refresh_expired', grantId: c.grantId });
    expect((await grantRow(c.grantId)).revoked_at).toBe(null);
  });

  test('an unknown refresh token, or a token of another kind, revokes nothing', async () => {
    const c = await connected();
    expect(await ref('ycor_' + 'Z'.repeat(22))).toEqual({ ok: false, reason: 'refresh_unknown' });
    expect(await ref(c.access_token)).toEqual({ ok: false, reason: 'refresh_unknown' });
    expect(await ref('ycor_' + c.access_token.slice(5))).toEqual({ ok: false, reason: 'refresh_unknown' });
    expect((await grantRow(c.grantId)).revoked_at).toBe(null);
    expect((await ref(c.refresh_token)).ok).toBe(true);
  });

  test('another client, or another resource: refused, nothing revoked, the token still good', async () => {
    const c = await connected();
    expect(await ref(c.refresh_token, { clientId: 'https://ai.example.test/oauth/other.json' })).toEqual({ ok: false, reason: 'client_mismatch', grantId: c.grantId, revoked: false });
    expect(await ref(c.refresh_token, { resource: 'https://app2.example.test/mcp' })).toMatchObject({ ok: false, reason: 'resource_mismatch', revoked: false });
    expect((await tok(c.refresh_token)).spent_at).toBe(null);
    expect((await ref(c.refresh_token)).ok).toBe(true);
  });

  test('another app host: refused for a code and a refresh, nothing spent or revoked — a grant is used on the host it was made on', async () => {
    const a = await approved();
    expect(await exch(a.code, { host: 'app2.example.test', resource: undefined })).toMatchObject({ ok: false, reason: 'host_mismatch', revoked: false });
    expect((await tok(a.code)).spent_at).toBe(null);
    const x = await exch(a.code);
    expect(x.ok).toBe(true);
    expect(await ref(x.body.refresh_token, { host: 'app2.example.test' })).toMatchObject({ ok: false, reason: 'host_mismatch', revoked: false });
    expect(await ref(x.body.refresh_token, { host: undefined })).toMatchObject({ ok: false, reason: 'host_mismatch', revoked: false });
    expect((await grantRow(a.grantId)).revoked_at).toBe(null);
    expect((await ref(x.body.refresh_token)).ok).toBe(true);
  });

  test('ciphertext past its 60 seconds is cleared at the grant\'s next refresh, whatever that refresh decides', async () => {
    const c = await connected();
    const r1 = await ref(c.refresh_token);
    await q('UPDATE mcp_tokens SET successor_until = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE token_hash = ?', [sha(c.refresh_token)]);
    expect((await tok(c.refresh_token)).successor_enc).not.toBe(null);
    expect((await ref(r1.body.refresh_token, { clientId: 'https://ai.example.test/oauth/other.json' })).reason).toBe('client_mismatch');
    expect((await tok(c.refresh_token)).successor_enc).not.toBe(null);          // a refused caller clears nothing
    await q('UPDATE mcp_tokens SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE token_hash = ?', [sha(r1.body.refresh_token)]);
    expect((await ref(r1.body.refresh_token)).reason).toBe('refresh_expired');
    expect((await tok(c.refresh_token)).successor_enc).toBe(null);
    expect((await grantRow(c.grantId)).revoked_at).toBe(null);
  });

  test('a live window\'s ciphertext is NOT cleared by that sweep', async () => {
    const c = await connected();
    await ref(c.refresh_token);
    const again = await ref(c.refresh_token);
    expect(again.replayed).toBe(true);
    expect((await tok(c.refresh_token)).successor_enc).not.toBe(null);
  });

  test('revoking clears every ciphertext of the grant', async () => {
    const c = await connected();
    const r1 = await ref(c.refresh_token);
    expect((await tok(c.refresh_token)).successor_enc).not.toBe(null);
    expect(await T.revokeByToken(pool, { token: r1.body.access_token, clientId: CLIENT })).toMatchObject({ revoked: true });
    expect((await q('SELECT COUNT(*) AS n FROM mcp_tokens WHERE successor_enc IS NOT NULL'))[0].n).toBe(0);
  });

  test('no encryption key: the code exchange fails BEFORE the code is spent — no connection that could never refresh', async () => {
    const a = await approved();
    const key = process.env.CREDENTIALS_ENCRYPTION_KEY;
    let threw = false;
    try {
      delete process.env.CREDENTIALS_ENCRYPTION_KEY;
      jest.resetModules();
      const T2 = require('../services/mcpOauthTokens');
      await T2.exchangeCode(pool, { code: a.code, clientId: CLIENT, host: APP, redirectUri: CB, codeVerifier: VERIFIER });
    } catch (e) { threw = true; } finally { process.env.CREDENTIALS_ENCRYPTION_KEY = key; jest.resetModules(); }
    expect(threw).toBe(true);
    expect((await tok(a.code)).spent_at).toBe(null);
    expect((await q("SELECT COUNT(*) AS n FROM mcp_tokens WHERE kind <> 'code'"))[0].n).toBe(0);
    expect((await exch(a.code)).ok).toBe(true);
  });

  test('the log-out version unset or unreadable is NOT a log-out: grants made under a number keep working, and none is revoked', async () => {
    process.env.JWT_VERSION = '2';
    const c = await connected();
    expect((await grantRow(c.grantId)).jwt_version).toBe(2);
    let cur = c.refresh_token;
    for (const v of [undefined, 'v3', '']) {
      if (v === undefined) delete process.env.JWT_VERSION; else process.env.JWT_VERSION = v;
      const r = await ref(cur);
      expect(r.ok).toBe(true);
      cur = r.body.refresh_token;
    }
    expect((await grantRow((await approved()).grantId)).jwt_version).toBe(1);   // made while unreadable: stored as 1
    process.env.JWT_VERSION = '2';
    expect((await ref(cur)).ok).toBe(true);
    expect((await grantRow(c.grantId)).revoked_at).toBe(null);
  });

  test.each([
    ['disabled', "UPDATE users SET user_auth = 'unauthorized' WHERE user = 6"],
    ['deleted', 'DELETE FROM users WHERE user = 6'],
  ])('the user is %s: the next refresh is refused and the grant ends', async (_n, sql) => {
    const c = await connected();
    await q(sql);
    expect(await ref(c.refresh_token)).toEqual({ ok: false, reason: 'user_not_authorized', grantId: c.grantId, revoked: true });
    expect((await grantRow(c.grantId)).revoked_reason).toBe('user_disabled');
    await q("REPLACE INTO users (user, user_auth) VALUES (6, 'authorized')");
    expect(await ref(c.refresh_token)).toMatchObject({ ok: false, reason: 'grant_revoked' });     // terminal
  });

  test('everyone was logged out (JWT_VERSION changed): the grant ends at its next use, for a code too', async () => {
    const c = await connected();
    const pendingCode = await approved();
    process.env.JWT_VERSION = '2';
    expect(await ref(c.refresh_token)).toEqual({ ok: false, reason: 'jwt_version', grantId: c.grantId, revoked: true });
    expect((await grantRow(c.grantId)).revoked_reason).toBe('jwt_version');
    expect(await exch(pendingCode.code)).toMatchObject({ ok: false, reason: 'jwt_version', revoked: true });
    const fresh = await connected();
    expect((await grantRow(fresh.grantId)).jwt_version).toBe(2);
    expect((await ref(fresh.refresh_token)).ok).toBe(true);
  });

  test('the per-grant allowance, when spent, stops the request before anything is written', async () => {
    const c = await connected();
    const asked = [];
    expect(await ref(c.refresh_token, { limitGrant: (id) => { asked.push(id); return true; } })).toEqual({ ok: false, reason: 'slow_down', grantId: c.grantId });
    expect(asked).toEqual([c.grantId]);
    expect((await tok(c.refresh_token)).spent_at).toBe(null);
    const a = await approved();
    expect(await exch(a.code, { limitGrant: () => true })).toEqual({ ok: false, reason: 'slow_down', grantId: a.grantId });
    expect((await tok(a.code)).spent_at).toBe(null);
  });

  test('scope is what the grant holds NOW: a removed or lapsed level is left out', async () => {
    const c = await connected(['read', 'write']);
    expect(c.scope).toBe('read write');
    // A FIXTURE row, written by hand: consent never writes this level — services/mcpOauthTokens.tickDev is its only writer.
    await q("INSERT INTO mcp_grant_levels (grant_id, level, granted_by, expires_at) VALUES (?, 'dev', 6, UTC_TIMESTAMP() + INTERVAL 30 DAY)", [c.grantId]);
    const all = await ref(c.refresh_token);
    expect(all.body.scope).toBe('read write dev');
    // dev is stated only while the gate would give it: the same live row, a person who may not hold the level now
    await q("UPDATE users SET roles = '' WHERE user = 6");
    const staff = await ref(all.body.refresh_token);
    expect(staff.body.scope).toBe('read write');
    await q("UPDATE users SET roles = 'su' WHERE user = 6");
    all.body.refresh_token = staff.body.refresh_token;
    await q("UPDATE mcp_grant_levels SET removed_at = UTC_TIMESTAMP() WHERE grant_id = ? AND level = 'write'", [c.grantId]);
    await q("UPDATE mcp_grant_levels SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE grant_id = ? AND level = 'dev'", [c.grantId]);
    expect((await ref(all.body.refresh_token)).body.scope).toBe('read');
  });

  test('refresh sets last used and clears the idle warning', async () => {
    const c = await connected();
    await q('UPDATE mcp_grants SET last_used_at = UTC_TIMESTAMP() - INTERVAL 20 DAY, idle_warned_at = UTC_TIMESTAMP() WHERE id = ?', [c.grantId]);
    await ref(c.refresh_token);
    const [g] = await q('SELECT TIMESTAMPDIFF(SECOND, last_used_at, UTC_TIMESTAMP()) AS age, idle_warned_at FROM mcp_grants WHERE id = ?', [c.grantId]);
    expect(g.age).toBeLessThan(30);
    expect(g.idle_warned_at).toBe(null);
  });

  // ── revoke ────────────────────────────────────────────────────────────────
  test('revoke: the grant\'s own client with its access or refresh token ends the grant; anyone or anything else changes nothing', async () => {
    const c = await connected();
    expect(await T.revokeByToken(pool, { token: c.access_token, clientId: 'https://ai.example.test/oauth/other.json' })).toEqual({ revoked: false, grantId: c.grantId });
    expect(await T.revokeByToken(pool, { token: 'ycoa_' + 'Q'.repeat(22), clientId: CLIENT })).toEqual({ revoked: false });
    expect(await T.revokeByToken(pool, { token: 'nonsense', clientId: CLIENT })).toEqual({ revoked: false });
    const pendingCode = await approved();
    expect(await T.revokeByToken(pool, { token: pendingCode.code, clientId: CLIENT })).toEqual({ revoked: false });
    expect((await grantRow(c.grantId)).revoked_at).toBe(null);

    expect(await T.revokeByToken(pool, { token: c.access_token, clientId: CLIENT })).toEqual({ revoked: true, grantId: c.grantId });
    const g = await grantRow(c.grantId);
    expect([g.revoked_reason, g.revoked_at !== null]).toEqual(['client', true]);
    expect(await ref(c.refresh_token)).toMatchObject({ ok: false, reason: 'grant_revoked' });
    expect(await T.revokeByToken(pool, { token: c.refresh_token, clientId: CLIENT })).toEqual({ revoked: false, grantId: c.grantId });   // already ended

    const c2 = await connected();
    expect(await T.revokeByToken(pool, { token: c2.refresh_token, clientId: CLIENT })).toEqual({ revoked: true, grantId: c2.grantId });
  });
});
