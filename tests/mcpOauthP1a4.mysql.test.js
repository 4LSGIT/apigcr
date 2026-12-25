// tests/mcpOauthP1a4.mysql.test.js
//
/**
 * MCP OAuth P1a-4 on REAL MySQL, with the production table definitions:
 * ending a person's connections (services/mcpOauthTokens.revokeUserGrants),
 * the daily sweep (services/mcpOauthSweep.js, internal function
 * mcp_oauth_sweep) and the slice's migration (scripts/mcpOauthP1a4Migrate.js).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_mcp_p1a4_test npx jest tests/mcpOauthP1a4.mysql.test.js --runInBand
 * The database name must end in _test. This suite DROPS and recreates the six
 * mcp_* tables, `scheduled_jobs` and its own minimal `users`. Give it its OWN
 * database: the other mcpOauth twins drop the same tables.
 *
 * WHAT IS LOCKED
 *   - revokeUserGrants: every LIVE connection of that person ends, with the
 *     reason and who did it; another person's, and one already ended (its
 *     reason), are left; the stored token ciphertext is cleared; the refresh
 *     token then gets nothing; a second call ends nothing; bad arguments throw;
 *   - the sweep, each rule on both sides of its boundary, with exact counts:
 *     ciphertext an hour past its window is cleared and the row stays; access
 *     tokens and UNSPENT codes go a day past expiry; every token of a grant
 *     ended over 30 days ago goes; declined requests go after a day — and a
 *     SPENT code or refresh token of a live grant is never deleted, however
 *     old: presented after the sweep it still ends the grant (the theft
 *     signal). More rows than one batch are all taken. A second run: zeros;
 *   - grants, levels and approved / unanswered requests are never touched;
 *   - the internal function returns the counts, and throws when a statement
 *     fails (only a throw fails the job and alerts);
 *   - the migration: CHECK writes nothing; --apply rewrites the one column
 *     comment (definition otherwise unchanged) and adds exactly ONE job row;
 *     a rerun does nothing; a backend that does not register the function
 *     writes nothing; a job row of another shape is a stop;
 *   - the connections page (P1a-4b): revokeOne ends one's own (`user`) or,
 *     with `any`, another's (`admin`), never a stranger's, and is told apart
 *     from an already-ended one; listGrants shows live and recently ended
 *     grants, whose they are, their live levels, and whether each still
 *     works — and reads no token; writeSetting stores only what the
 *     registry's validator passes, with a version row, and readSettingsView
 *     says what is in force.
 *
 * lib/credentialCrypto is real; its key here is random, made at run time.
 */
'use strict';

jest.setTimeout(60000);

const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');
const { schemaFor } = require('./helpers/commsArchiveSchema');
const M = require('../scripts/mcpOauthP1a1Migrate');
const P4 = require('../scripts/mcpOauthP1a4Migrate');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mcpOauthP1a4.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

const APP = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const RESOURCE = `https://${APP}/mcp`;
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
const MIN = 60; const HOUR = 3600; const DAY = 86400;
const ZERO = { ciphertext_cleared: 0, access_deleted: 0, codes_deleted: 0, revoked_grant_tokens_deleted: 0, requests_deleted: 0 };

d('MCP OAuth P1a-4 on real MySQL', () => {
  let pool; let svc; let T; let S; let clientRow;
  const savedEnv = { key: process.env.CREDENTIALS_ENCRYPTION_KEY, ver: process.env.JWT_VERSION };
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const dropAll = async () => {
    for (const t of M.TABLES.slice().reverse()) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('DROP TABLE IF EXISTS users');
    await q('DROP TABLE IF EXISTS scheduled_jobs');
    await q('DROP TABLE IF EXISTS app_settings_versions');
    await q('DROP TABLE IF EXISTS app_settings');
  };
  const buildMcp = async () => {
    for (const t of M.TABLES.slice().reverse()) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const { sql } of M.plan()) await q(sql);
  };
  const grantRow = async (id) => (await q('SELECT * FROM mcp_grants WHERE id = ?', [id]))[0];
  const ids = async (sql, p) => (await q(sql, p)).map((r) => Number(r.id));

  beforeAll(async () => {
    process.env.CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
    delete process.env.JWT_VERSION;
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    await dropAll();
    await buildMcp();
    await q("CREATE TABLE users (user tinyint NOT NULL PRIMARY KEY, username varchar(50) DEFAULT NULL, user_auth varchar(20) NOT NULL, user_type int DEFAULT NULL, email varchar(50) DEFAULT NULL, roles set('it','admin','staff','attorney','automation','form_dev','su') NOT NULL DEFAULT '', password_version int unsigned NOT NULL DEFAULT 0)");
    const jobs = schemaFor(['scheduled_jobs', 'app_settings', 'app_settings_versions']);
    expect(jobs.creates).toHaveLength(3);
    for (const s of [...jobs.creates, ...jobs.alters]) await q(s);
    svc = require('../services/mcpOauthService');
    T = require('../services/mcpOauthTokens');
    S = require('../services/mcpOauthSweep');
  });
  afterAll(async () => {
    if (savedEnv.key === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY; else process.env.CREDENTIALS_ENCRYPTION_KEY = savedEnv.key;
    if (savedEnv.ver === undefined) delete process.env.JWT_VERSION; else process.env.JWT_VERSION = savedEnv.ver;
    if (pool) { await dropAll(); await pool.end(); }
  });
  beforeEach(async () => {
    for (const t of ['mcp_tokens', 'mcp_grant_levels', 'mcp_grants', 'mcp_auth_requests', 'mcp_clients', 'users', 'scheduled_jobs', 'app_settings_versions', 'app_settings']) await q(`DELETE FROM ${t}`);
    await q("INSERT INTO users (user, username, user_auth, roles) VALUES (6, 'root.person', 'authorized - SU', 'it,admin,staff,su'), (7, 'staff.person', 'authorized', 'staff')");
    const r = await q("INSERT INTO mcp_clients (client_id, client_name, redirect_uris, fetched_at) VALUES (?, 'Example AI', ?, UTC_TIMESTAMP())", [CLIENT, JSON.stringify([CB])]);
    clientRow = r.insertId;
  });

  // The real path to a connection: sign-in request → approval → code → tokens.
  async function connected(userId) {
    const requestId = await svc.createAuthRequest(pool, { mcpClientId: clientRow, redirectUri: CB, codeChallenge: CHALLENGE, resource: RESOURCE, scope: 'read', state: 'st-1', host: APP, ip: '198.51.100.4', userAgent: 'jest' });
    const a = await T.approveRequest(pool, { host: APP, requestId, userId, levels: ['read'] });
    expect(a.ok).toBe(true);
    const code = new URLSearchParams(String(a.redirectUrl).split('?')[1]).get('code');
    const x = await T.exchangeCode(pool, { code, clientId: CLIENT, host: APP, redirectUri: CB, codeVerifier: VERIFIER, resource: RESOURCE });
    expect(x.ok).toBe(true);
    return { grantId: a.grantId, ...x.body };
  }
  const ref = (refreshToken) => T.refresh(pool, { refreshToken, clientId: CLIENT, host: APP });

  // Rows written directly, for the sweep's boundaries. Ages are seconds before now.
  async function grant(userId, revokedAgo = null) {
    const r = await q(
      `INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version, revoked_at, revoked_reason)
       VALUES (?, ?, ?, ?, ?, 1, ${revokedAgo === null ? 'NULL' : 'UTC_TIMESTAMP() - INTERVAL ? SECOND'}, ?)`,
      revokedAgo === null ? [userId, clientRow, CB, RESOURCE, APP, null] : [userId, clientRow, CB, RESOURCE, APP, revokedAgo, 'user']);
    return r.insertId;
  }
  async function token(kind, grantId, { expiredAgo = -HOUR, spent = false, enc = null, untilAgo = null } = {}) {
    const r = await q(
      `INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at, spent_at, successor_enc, successor_until)
       VALUES (?, ?, ?, UTC_TIMESTAMP() - INTERVAL ? SECOND, ${spent ? 'UTC_TIMESTAMP() - INTERVAL 40 DAY' : 'NULL'}, ?, ${untilAgo === null ? 'NULL' : 'UTC_TIMESTAMP() - INTERVAL ? SECOND'})`,
      untilAgo === null ? [crypto.randomBytes(32).toString('hex'), kind, grantId, expiredAgo, enc] : [crypto.randomBytes(32).toString('hex'), kind, grantId, expiredAgo, enc, untilAgo]);
    return r.insertId;
  }
  async function request(outcome, usedAgo) {
    const r = await q(
      `INSERT INTO mcp_auth_requests (request_hash, mcp_client_id, redirect_uri, code_challenge, resource, host, expires_at, used_at, outcome)
       VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP() - INTERVAL 40 DAY, ${usedAgo === null ? 'NULL' : 'UTC_TIMESTAMP() - INTERVAL ? SECOND'}, ?)`,
      usedAgo === null ? [crypto.randomBytes(32).toString('hex'), clientRow, CB, CHALLENGE, RESOURCE, APP, outcome]
        : [crypto.randomBytes(32).toString('hex'), clientRow, CB, CHALLENGE, RESOURCE, APP, usedAgo, outcome]);
    return r.insertId;
  }

  // ── ending a person's connections ─────────────────────────────────────────
  describe('revokeUserGrants', () => {
    test('ends every live connection of that person and no other; the refresh token then gets nothing', async () => {
      const a = await connected(7);
      const b = await connected(7);
      const other = await connected(6);
      const old = await grant(7, 5 * DAY);                       // ended before, for its own reason
      // a's refresh token has been used once: the pair issued in its place is kept, encrypted, on the spent row.
      const a2 = await ref(a.refresh_token);
      expect(a2.ok).toBe(true);
      expect(await ids('SELECT id FROM mcp_tokens WHERE grant_id = ? AND successor_enc IS NOT NULL', [a.grantId])).toHaveLength(1);

      expect(await T.revokeUserGrants(pool, 7, 'password_change', 6)).toEqual([a.grantId, b.grantId]);

      for (const id of [a.grantId, b.grantId]) {
        const g = await grantRow(id);
        expect([g.revoked_reason, g.revoked_by, g.revoked_at !== null]).toEqual(['password_change', 6, true]);
      }
      expect((await grantRow(other.grantId)).revoked_at).toBeNull();
      expect((await grantRow(old)).revoked_reason).toBe('user');
      expect(await ids('SELECT id FROM mcp_tokens WHERE grant_id IN (?) AND successor_enc IS NOT NULL', [[a.grantId, b.grantId]])).toEqual([]);

      expect((await ref(a2.body.refresh_token)).ok).toBe(false);
      expect((await ref(b.refresh_token)).ok).toBe(false);
      expect((await grantRow(b.grantId)).revoked_reason).toBe('password_change');   // the first reason stands
      expect((await ref(other.refresh_token)).ok).toBe(true);

      expect(await T.revokeUserGrants(pool, 7, 'user_disabled', null)).toEqual([]);
    });

    test('by nobody (the public reset link) is recorded as NULL; a person with no connections is fine', async () => {
      const a = await connected(7);
      expect(await T.revokeUserGrants(pool, 7, 'password_change')).toEqual([a.grantId]);
      expect((await grantRow(a.grantId)).revoked_by).toBeNull();
      expect(await T.revokeUserGrants(pool, 6, 'password_change', 6)).toEqual([]);
    });

    test('a user id that is not a whole number, or no reason, throws and ends nothing', async () => {
      const a = await connected(7);
      for (const bad of [[undefined, 'x'], ['7', 'x'], [[7], 'x'], [7.5, 'x'], [-1, 'x'], [7, ''], [7, undefined], [7, ['password_change']]]) {
        await expect(T.revokeUserGrants(pool, bad[0], bad[1], 6)).rejects.toThrow(/revokeUserGrants/);
      }
      expect((await grantRow(a.grantId)).revoked_at).toBeNull();
    });
  });

  // ── the daily sweep ───────────────────────────────────────────────────────
  describe('sweep', () => {
    test('each rule, both sides of its boundary; a second run finds nothing', async () => {
      const live = await grant(7);
      const dead = await grant(7, 31 * DAY);
      const recent = await grant(7, 29 * DAY);
      const k = {
        // 1. ciphertext past its use — cleared, the row stays
        encOld: await token('refresh', live, { spent: true, enc: 'ENCv1:x', untilAgo: 61 * MIN }),
        encNew: await token('refresh', live, { spent: true, enc: 'ENCv1:y', untilAgo: 59 * MIN }),
        // 2. access tokens a day past expiry
        accOld: await token('access', live, { expiredAgo: DAY + HOUR }),
        accNew: await token('access', live, { expiredAgo: DAY - HOUR }),
        accLive: await token('access', live),
        // 3. codes never exchanged, a day past expiry — a SPENT one stays
        codeOld: await token('code', live, { expiredAgo: DAY + HOUR }),
        codeNew: await token('code', live, { expiredAgo: DAY - HOUR }),
        codeSpent: await token('code', live, { expiredAgo: 40 * DAY, spent: true }),
        // a spent refresh token of a live grant stays, however old
        refSpent: await token('refresh', live, { expiredAgo: 40 * DAY, spent: true }),
        refLive: await token('refresh', live),
        // 4. every token of a grant ended over 30 days ago; one ended 29 days ago keeps its rows
        deadCode: await token('code', dead, { spent: true }),
        deadRef: await token('refresh', dead, { spent: true }),
        deadAcc: await token('access', dead),
        recentCode: await token('code', recent, { spent: true }),
        recentRef: await token('refresh', recent),
      };
      // 5. declined requests a day old; approved and unanswered ones are not the sweep's
      const r = {
        declinedOld: await request('declined', DAY + HOUR),
        declinedNew: await request('declined', DAY - HOUR),
        approvedOld: await request('approved', 40 * DAY),
        unanswered: await request(null, null),
      };

      expect(await S.sweep(pool)).toEqual({ ciphertext_cleared: 1, access_deleted: 1, codes_deleted: 1, revoked_grant_tokens_deleted: 3, requests_deleted: 1 });

      const gone = [k.accOld, k.codeOld, k.deadCode, k.deadRef, k.deadAcc];
      const kept = Object.values(k).filter((id) => !gone.includes(id)).sort((a, b) => a - b);
      expect(await ids('SELECT id FROM mcp_tokens ORDER BY id')).toEqual(kept);
      expect(await ids('SELECT id FROM mcp_tokens WHERE successor_enc IS NOT NULL')).toEqual([k.encNew]);
      expect(await ids('SELECT id FROM mcp_auth_requests ORDER BY id')).toEqual([r.declinedNew, r.approvedOld, r.unanswered].sort((a, b) => a - b));
      expect(await ids('SELECT id FROM mcp_grants ORDER BY id')).toEqual([live, dead, recent]);

      expect(await S.sweep(pool)).toEqual(ZERO);
    });

    test('a spent refresh token presented after the sweep still ends the connection', async () => {
      const c = await connected(7);
      expect((await ref(c.refresh_token)).ok).toBe(true);
      // The client never came back for the pair kept for it; a day passes.
      await q('UPDATE mcp_tokens SET successor_until = UTC_TIMESTAMP() - INTERVAL 2 HOUR WHERE grant_id = ? AND successor_enc IS NOT NULL', [c.grantId]);
      const before = await ids('SELECT id FROM mcp_tokens WHERE grant_id = ? ORDER BY id', [c.grantId]);
      expect(await S.sweep(pool)).toEqual({ ...ZERO, ciphertext_cleared: 1 });
      expect(await ids('SELECT id FROM mcp_tokens WHERE grant_id = ? ORDER BY id', [c.grantId])).toEqual(before);

      expect(await ref(c.refresh_token)).toEqual({ ok: false, reason: 'refresh_reuse', grantId: c.grantId, revoked: true });
      expect((await grantRow(c.grantId)).revoked_reason).toBe('refresh_reuse');
    });

    test('more rows than one batch are all taken in one run', async () => {
      const live = await grant(7);
      const dead = await grant(7, 60 * DAY);
      const many = (n, grantId, kind, expires) => q(
        `INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES ?`,
        [Array.from({ length: n }, () => [crypto.randomBytes(32).toString('hex'), kind, grantId, expires])]);
      const longAgo = new Date(Date.now() - 3 * DAY * 1000);
      const ahead = new Date(Date.now() + DAY * 1000);
      await many(S.BATCH + 150, live, 'access', longAgo);
      await many(S.BATCH + 150, dead, 'refresh', ahead);
      const keep = await token('refresh', live);

      expect(await S.sweep(pool)).toEqual({ ...ZERO, access_deleted: S.BATCH + 150, revoked_grant_tokens_deleted: S.BATCH + 150 });
      expect(await ids('SELECT id FROM mcp_tokens')).toEqual([keep]);
    });

    test('the internal function returns the counts, and throws when a statement fails', async () => {
      const fn = require('../lib/internal_functions').mcp_oauth_sweep;
      expect(fn.__meta.uiHidden).toBe(true);
      const live = await grant(7);
      await token('access', live, { expiredAgo: 2 * DAY });
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      // the same run then looks for developer levels about to end (tests/mcpDevWarn.mysql.test.js): none here
      const NONE = { dev_expiry_warned: 0, dev_expiry_not_mailed: 0 };
      expect(await fn({}, pool)).toEqual({ success: true, output: { ...ZERO, access_deleted: 1, ...NONE } });
      expect(await fn({}, pool)).toEqual({ success: true, output: { ...ZERO, ...NONE } });
      log.mockRestore();
      // The third statement of five fails: the first two have run, nothing is reported as done.
      let n = 0;
      const broken = { query: (...a) => (++n === 3 ? Promise.reject(new Error('db down')) : pool.query(...a)) };
      await expect(fn({}, broken)).rejects.toThrow('db down');
    });
  });

  // ── the migration ─────────────────────────────────────────────────────────
  describe('scripts/mcpOauthP1a4Migrate.js', () => {
    let conn; let lines;
    const known = async () => ({ commit: 'a'.repeat(40) });
    const run = (o) => P4.run(conn, { log: (s) => lines.push(s), backendCheck: known, ...o });
    const column = async () => (await q(
      `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_tokens' AND COLUMN_NAME = 'successor_enc'`))[0];
    const jobs = () => q('SELECT * FROM scheduled_jobs ORDER BY id');
    const last = () => lines[lines.length - 1];

    beforeEach(async () => {
      await buildMcp();                                   // the column as P1a-1 made it
      const r = await q("INSERT INTO mcp_clients (client_id, client_name, redirect_uris, fetched_at) VALUES (?, 'Example AI', ?, UTC_TIMESTAMP())", [CLIENT, JSON.stringify([CB])]);
      clientRow = r.insertId;
      conn = await pool.getConnection();
      lines = [];
    });
    afterEach(async () => { conn.release(); });

    test('CHECK writes nothing and says what --apply would do', async () => {
      const before = await column();
      expect(before.comment).toBe(P4.FIRST_COMMENT);
      expect(await run({ apply: false })).toEqual({ ok: true });
      expect(await column()).toEqual(before);
      expect(await jobs()).toEqual([]);
      expect(last()).toMatch(/^\nGO — CHECK passed, nothing written\. Next: node scripts\/mcpOauthP1a4Migrate\.js --apply$/);
    });

    test('--apply rewrites the comment only, adds exactly one job row, and a rerun does nothing', async () => {
      const g = await grant(7);
      const t = await token('refresh', g, { spent: true, enc: 'ENCv1:x', untilAgo: 10 });
      const before = await column();
      expect(await run({ apply: true })).toEqual({ ok: true });

      expect(await column()).toEqual({ ...before, comment: P4.COMMENT });
      expect((await q('SELECT successor_enc FROM mcp_tokens WHERE id = ?', [t]))[0].successor_enc).toBe('ENCv1:x');
      const rows = await jobs();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        type: 'recurring', status: 'pending', active: 1, name: 'MCP OAuth Sweep', recurrence_rule: '20 7 * * *',
        max_attempts: 1, backoff_seconds: 300, idempotency_key: 'mcp_oauth_sweep',
        data: { type: 'internal_function', params: {}, function_name: 'mcp_oauth_sweep' },
      });
      expect(Math.abs(Date.now() - new Date(rows[0].scheduled_time).getTime())).toBeLessThan(60000);
      // The function the row names is one the registry really has.
      expect(typeof require('../lib/internal_functions')[rows[0].data.function_name]).toBe('function');
      expect(last()).toMatch(/^\nGO — the comment is current and the daily sweep is scheduled/);

      lines = [];
      let asked = 0;
      expect(await run({ apply: true, backendCheck: async () => { asked++; return known(); } })).toEqual({ ok: true });
      expect([asked, last(), (await jobs()).length]).toEqual([0, '\nGO — nothing left to do.', 1]);
    });

    test('resumes: the comment already rewritten, only the job is added', async () => {
      await q(P4.RECOMMENT);
      expect(await run({ apply: true })).toEqual({ ok: true });
      expect((await jobs()).length).toBe(1);
      expect(lines.join('\n')).not.toMatch(/rewrote the comment/);
    });

    test('resumes the other way: the job already there, only the comment is rewritten', async () => {
      await run({ apply: true });
      await buildMcp();                                   // the column back as P1a-1 made it; the job row stays
      expect((await column()).comment).toBe(P4.FIRST_COMMENT);
      lines = [];
      expect(await run({ apply: true })).toEqual({ ok: true });
      expect([(await column()).comment, (await jobs()).length]).toEqual([P4.COMMENT, 1]);
      expect(lines.join('\n')).not.toMatch(/added scheduled job/);
    });

    test('a backend that does not register the function: nothing is written, in CHECK or --apply', async () => {
      const before = await column();
      for (const apply of [false, true]) {
        await expect(run({ apply, backendCheck: async () => { throw new Error('the live backend does not register mcp_oauth_sweep'); } }))
          .rejects.toThrow(/does not register/);
        expect(await column()).toEqual(before);
        expect(await jobs()).toEqual([]);
      }
    });

    test('a job row of another shape, or two of them, stops it before anything is written', async () => {
      const before = await column();
      const add = (rule, fn, active = 1, type = 'recurring') => q(
        `INSERT INTO scheduled_jobs (type, scheduled_time, status, active, name, data, recurrence_rule, idempotency_key)
         VALUES (?, UTC_TIMESTAMP(), 'pending', ?, 'x', ?, ?, 'mcp_oauth_sweep')`,
        [type, active, JSON.stringify({ type: 'internal_function', function_name: fn, params: {} }), rule]);
      for (const [args, said] of [[['0 * * * *', 'mcp_oauth_sweep'], /rule 0 \* \* \* \*/], [['20 7 * * *', 'send_email'], /names another function/],
        [['20 7 * * *', 'mcp_oauth_sweep', 0], /not active/], [['20 7 * * *', 'mcp_oauth_sweep', 1, 'one_time'], /type one_time/]]) {
        await q('DELETE FROM scheduled_jobs');
        await add(...args);
        const err = await run({ apply: true }).catch((e) => e);
        expect(err.message).toMatch(said);
        expect(err.next).toMatch(/nothing was written/);
        expect(await column()).toEqual(before);
        expect((await jobs()).length).toBe(1);
      }
      await q('DELETE FROM scheduled_jobs');
      await add('20 7 * * *', 'mcp_oauth_sweep'); await add('20 7 * * *', 'mcp_oauth_sweep');
      await expect(run({ apply: true })).rejects.toThrow(/2 rows carry idempotency_key/);
      expect(await column()).toEqual(before);
    });

    test('a column of another shape is a stop', async () => {
      await q("ALTER TABLE mcp_tokens MODIFY COLUMN successor_enc text COLLATE utf8mb4_general_ci NULL COMMENT 'something else'");
      await expect(run({ apply: true })).rejects.toThrow(/another shape/);
      expect(await jobs()).toEqual([]);
    });
  });

  // ── the connections page (P1a-4b) ─────────────────────────────────────────
  describe('revokeOne', () => {
    test('one\'s own ends as `user`; a second time is "already" and the first reason stands; the app is then refused', async () => {
      const a = await connected(7);
      expect(await T.revokeOne(pool, a.grantId, { userId: 7 })).toEqual({ ok: true, grantId: a.grantId, userId: 7, already: false });
      const g = await grantRow(a.grantId);
      expect([g.revoked_reason, g.revoked_by, g.revoked_at !== null]).toEqual(['user', 7, true]);
      expect((await ref(a.refresh_token)).ok).toBe(false);
      expect(await T.revokeOne(pool, a.grantId, { userId: 6, any: true })).toEqual({ ok: true, grantId: a.grantId, userId: 7, already: true });
      expect((await grantRow(a.grantId)).revoked_reason).toBe('user');
    });

    test('a stranger\'s is not_found — the same answer as no such grant — and stays live; with `any` it ends as `admin`', async () => {
      const a = await connected(7);
      expect(await T.revokeOne(pool, a.grantId, { userId: 6 })).toEqual({ ok: false, reason: 'not_found' });
      expect(await T.revokeOne(pool, a.grantId, { userId: 6, any: 1 })).toEqual({ ok: false, reason: 'not_found' });     // `any` is exactly true
      expect(await T.revokeOne(pool, a.grantId + 999, { userId: 7 })).toEqual({ ok: false, reason: 'not_found' });
      expect((await grantRow(a.grantId)).revoked_at).toBeNull();
      expect((await ref(a.refresh_token)).ok).toBe(true);
      expect(await T.revokeOne(pool, a.grantId, { userId: 6, any: true })).toEqual({ ok: true, grantId: a.grantId, userId: 7, already: false });
      const g = await grantRow(a.grantId);
      expect([g.revoked_reason, g.revoked_by]).toEqual(['admin', 6]);
      expect(await ids('SELECT id FROM mcp_tokens WHERE grant_id = ? AND successor_enc IS NOT NULL', [a.grantId])).toEqual([]);
    });

    test('an id or a caller that is not a whole number throws', async () => {
      const a = await connected(7);
      for (const [id, who] of [['1', { userId: 7 }], [[a.grantId], { userId: 7 }], [0, { userId: 7 }], [1.5, { userId: 7 }], [a.grantId, null], [a.grantId, {}], [a.grantId, { userId: '7' }]]) {
        await expect(T.revokeOne(pool, id, who)).rejects.toThrow(/revokeOne/);
      }
      expect((await grantRow(a.grantId)).revoked_at).toBeNull();
    });
  });

  describe('listGrants', () => {
    test('one person\'s, or everyone\'s: live first, then those ended in the last 30 days; no token in it', async () => {
      const a = await connected(7);
      const b = await connected(6);
      const recent = await grant(7, 29 * DAY);
      await grant(7, 31 * DAY);                              // too long ago: not listed
      await q('UPDATE mcp_grants SET last_used_at = UTC_TIMESTAMP() - INTERVAL 1 HOUR WHERE id = ?', [a.grantId]);

      const mine = await T.listGrants(pool, 7);
      expect(mine.map((g) => g.id)).toEqual([a.grantId, recent]);
      expect(mine[0]).toEqual({
        id: a.grantId, userId: 7, username: 'staff.person', clientName: 'Example AI', clientId: CLIENT, redirectUri: CB, host: APP,
        createdAt: expect.any(Date), lastUsedAt: expect.any(Date), endedAt: null, endedReason: null, live: true, lapsed: false,
        levels: [{ level: 'read', expiresAt: null }], dev: null,
      });
      expect([mine[1].live, mine[1].lapsed, mine[1].endedReason, mine[1].endedAt instanceof Date, mine[1].levels]).toEqual([false, false, 'user', true, []]);

      const all = await T.listGrants(pool, null);
      expect(all.map((g) => [g.id, g.username])).toEqual([[b.grantId, 'root.person'], [a.grantId, 'staff.person'], [recent, 'staff.person']]);
      expect(await T.listGrants(pool, 5)).toEqual([]);
      const text = JSON.stringify(all);
      for (const secret of [a.access_token, a.refresh_token, b.refresh_token]) expect(text).not.toContain(secret.slice(5));
      expect(text).not.toMatch(/token_hash|successor|ENCv1/);
      await expect(T.listGrants(pool, '7')).rejects.toThrow(/listGrants/);
      await expect(T.listGrants(pool, [7])).rejects.toThrow(/listGrants/);
    });

    test('`live` is false for a grant nobody ended that can no longer be used; a removed or lapsed level is not shown', async () => {
      const a = await connected(7);
      expect((await T.listGrants(pool, 7))[0].live).toBe(true);
      await q("UPDATE users SET user_auth = 'disabled' WHERE user = 7");
      expect((await T.listGrants(pool, 7))[0].live).toBe(false);
      await q("UPDATE users SET user_auth = 'authorized' WHERE user = 7");
      process.env.JWT_VERSION = '2';                           // everyone was signed out since
      try { expect((await T.listGrants(pool, 7))[0].live).toBe(false); } finally { delete process.env.JWT_VERSION; }
      expect((await T.listGrants(pool, 7))[0].live).toBe(true);

      // a level of another kind that is removed is simply not shown — no state is reported for it
      await q("UPDATE mcp_grant_levels SET removed_at = UTC_TIMESTAMP() WHERE grant_id = ? AND level = 'read'", [a.grantId]);
      const [g] = await T.listGrants(pool, 7);
      expect([g.levels, g.dev]).toEqual([[], null]);
      expect(Object.keys(g).sort()).toEqual(['clientId', 'clientName', 'createdAt', 'dev', 'endedAt', 'endedReason', 'host', 'id', 'lapsed', 'lastUsedAt', 'levels', 'live', 'redirectUri', 'userId', 'username']);
    });

    test('the developer level: `levels` holds it only while it opens something; `dev` says what became of its row — never on, on, ran out, removed', async () => {
      const a = await connected(6);
      const one = async (who = 6) => { const [g] = await T.listGrants(pool, who); return [g.levels.map((l) => l.level), g.dev && g.dev.state, g.dev && g.dev.expiresAt]; };
      const set = (sql) => q(`UPDATE mcp_grant_levels SET ${sql} WHERE grant_id = ? AND level = 'dev'`, [a.grantId]);
      expect(await one()).toEqual([['read'], null, null]);                                             // never on

      // a FIXTURE row (tickDev is the level's only writer: tests/mcpDevLevel.mysql.test.js)
      await q("INSERT INTO mcp_grant_levels (grant_id, level, granted_by, expires_at) VALUES (?, 'dev', 6, UTC_TIMESTAMP() + INTERVAL 5 DAY)", [a.grantId]);
      expect(await one()).toEqual([['read', 'dev'], 'live', expect.any(Date)]);
      const [g] = await T.listGrants(pool, 6);
      expect(g.levels[1]).toEqual({ level: 'dev', expiresAt: g.dev.expiresAt });
      expect(await one(null)).toEqual([['read', 'dev'], 'live', expect.any(Date)]);                    // the same in everyone's list

      // the last second it is on, and the second it is not: MySQL's clock, as the gate reads it
      await set('expires_at = UTC_TIMESTAMP() + INTERVAL 2 SECOND');
      expect((await one()).slice(0, 2)).toEqual([['read', 'dev'], 'live']);
      await set('expires_at = UTC_TIMESTAMP()');
      expect(await one()).toEqual([['read'], 'lapsed', expect.any(Date)]);
      await set('expires_at = UTC_TIMESTAMP() - INTERVAL 40 DAY');
      expect(await one()).toEqual([['read'], 'lapsed', expect.any(Date)]);

      // no end date — not a row this code writes: it opens nothing, and reads as ran out with no date
      await set('expires_at = NULL');
      expect(await one()).toEqual([['read'], 'lapsed', null]);

      // removed wins over the clock, live or not
      await set('expires_at = UTC_TIMESTAMP() + INTERVAL 5 DAY, removed_at = UTC_TIMESTAMP()');
      expect(await one()).toEqual([['read'], 'removed', expect.any(Date)]);
      await set('expires_at = UTC_TIMESTAMP() - INTERVAL 1 DAY');
      expect((await one()).slice(0, 2)).toEqual([['read'], 'removed']);

      // a person who may not hold it: a live row is reported as a row and is NOT among the levels
      await set('expires_at = UTC_TIMESTAMP() + INTERVAL 5 DAY, removed_at = NULL');
      expect((await one()).slice(0, 2)).toEqual([['read', 'dev'], 'live']);
      await q("UPDATE users SET roles = 'it,admin,staff' WHERE user = 6");
      expect((await one()).slice(0, 2)).toEqual([['read'], 'live']);
      await q("UPDATE users SET roles = 'it,admin,staff,su', user_auth = 'disabled' WHERE user = 6");
      expect((await one()).slice(0, 2)).toEqual([['read'], 'live']);
      await q("UPDATE users SET user_auth = 'authorized - SU' WHERE user = 6");

      // what the list says is what the gate does — and the list changed nothing the gate reads
      const levelsNow = async () => (await T.resolveAccess(pool, { token: a.access_token, host: APP, mode: 'su' })).grant.levels;
      expect([await levelsNow(), (await one())[0]]).toEqual([['read', 'dev'], ['read', 'dev']]);
      await set('expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND');
      expect([await levelsNow(), (await one())[0]]).toEqual([['read'], ['read']]);
      await set('expires_at = NULL');
      expect([await levelsNow(), (await one())[0]]).toEqual([['read'], ['read']]);

      // the row of another connection is never this one's
      const b = await connected(6);
      expect((await T.listGrants(pool, 6)).map((x) => [x.id, x.dev && x.dev.state])).toEqual([[b.grantId, null], [a.grantId, 'lapsed']]);
    });

    test('`lapsed`: no key of it is left to present — the refresh token ran out, or the code was never exchanged; an ended one is never lapsed', async () => {
      const state = async () => (await T.listGrants(pool, 7)).map((g) => [g.id, g.live, g.lapsed]);
      const a = await connected(7);
      expect(await state()).toEqual([[a.grantId, true, false]]);
      // every key expired but one access token: it still works for the hour
      await q("UPDATE mcp_tokens SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE grant_id = ? AND kind <> 'access'", [a.grantId]);
      expect(await state()).toEqual([[a.grantId, true, false]]);
      await q('UPDATE mcp_tokens SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE grant_id = ?', [a.grantId]);
      expect(await state()).toEqual([[a.grantId, false, true]]);
      // a spent key is not a key, however long it has left
      await q('UPDATE mcp_tokens SET expires_at = UTC_TIMESTAMP() + INTERVAL 1 DAY, spent_at = UTC_TIMESTAMP() WHERE grant_id = ?', [a.grantId]);
      expect(await state()).toEqual([[a.grantId, false, true]]);
      // approved, the code never exchanged: nothing at all behind it
      const bare = await grant(7);
      expect((await state())[0]).toEqual([bare, false, true]);
      // another grant's key does not count for this one
      const other = await grant(6);
      await token('refresh', other);
      expect((await state())[0]).toEqual([bare, false, true]);
      expect((await T.listGrants(pool, 6)).map((g) => [g.id, g.live, g.lapsed])).toEqual([[other, true, false]]);
      await T.revokeOne(pool, bare, { userId: 7 });
      expect((await state()).find((r) => r[0] === bare)).toEqual([bare, false, false]);
    });

    test('a grant whose person is gone from users is still listed for a superuser, and does not work', async () => {
      const a = await connected(7);
      await q('DELETE FROM users WHERE user = 7');
      expect((await T.listGrants(pool, null)).map((g) => [g.id, g.userId, g.username, g.live])).toEqual([[a.grantId, 7, null, false]]);
    });
  });

  describe('the connector\'s settings from the page', () => {
    const stored = async (k) => { const r = await q('SELECT `value` FROM app_settings WHERE `key` = ?', [k]); return r.length ? r[0].value : undefined; };
    const versions = () => q('SELECT setting_key, old_value, new_value, changed_by, changed_via FROM app_settings_versions ORDER BY id');

    test('the switch: off or superusers only, nothing else; a first write, a change, an unchanged save', async () => {
      expect((await svc.readSettingsView(pool)).mode).toBe('off');
      expect(await svc.writeSetting(pool, 'mcp_oauth_enabled', 'su', 6)).toEqual({ ok: true, changed: true, was: null });
      expect([await stored('mcp_oauth_enabled'), (await svc.readSettingsView(pool)).mode, await svc.readMode(pool)]).toEqual(['su', 'su', 'su']);
      expect(await svc.writeSetting(pool, 'mcp_oauth_enabled', 'su', 6)).toEqual({ ok: true, changed: false });
      expect(await svc.writeSetting(pool, 'mcp_oauth_enabled', '0', 6)).toEqual({ ok: true, changed: true, was: 'su' });
      expect(await svc.readMode(pool)).toBe('off');
      for (const no of ['1', 'on', 'SU', ' su', 'su ', '', 'true']) {
        expect([no, (await svc.writeSetting(pool, 'mcp_oauth_enabled', no, 6)).ok]).toEqual([no, false]);
      }
      for (const no of [1, null, undefined, ['su'], { toString: () => 'su' }]) expect((await svc.writeSetting(pool, 'mcp_oauth_enabled', no, 6)).ok).toBe(false);
      expect(await stored('mcp_oauth_enabled')).toBe('0');
      expect(await versions()).toEqual([
        { setting_key: 'mcp_oauth_enabled', old_value: null, new_value: 'su', changed_by: 6, changed_via: 'ui' },
        { setting_key: 'mcp_oauth_enabled', old_value: 'su', new_value: '0', changed_by: 6, changed_via: 'ui' },
      ]);
    });

    test('a list: what the registry\'s validator passes is stored and is then in force; anything else changes nothing', async () => {
      const C = require('../lib/mcpOauthClients');
      let v = await svc.readSettingsView(pool);
      expect([v.redirectUris, v.clientHosts]).toEqual([
        { inForce: C.DEFAULT_REDIRECT_URIS, defaults: true, unreadable: false }, { inForce: C.DEFAULT_CLIENT_HOSTS, defaults: true, unreadable: false }]);

      const mine = JSON.stringify(['https://ai.example.test/callback', 'http://localhost/callback']);
      expect((await svc.writeSetting(pool, 'mcp_oauth_redirect_uris', mine, 6)).changed).toBe(true);
      expect((await svc.writeSetting(pool, 'mcp_oauth_client_hosts', '["ai.example.test"]', 6)).changed).toBe(true);
      v = await svc.readSettingsView(pool);
      expect([v.redirectUris, v.clientHosts]).toEqual([
        { inForce: ['https://ai.example.test/callback', 'http://localhost/callback'], defaults: false, unreadable: false },
        { inForce: ['ai.example.test'], defaults: false, unreadable: false }]);
      expect(await svc.readConfig(pool)).toMatchObject({ redirectUris: v.redirectUris.inForce, clientHosts: v.clientHosts.inForce });

      for (const [k, bad] of [
        ['mcp_oauth_redirect_uris', '["ftp://ai.example.test/cb"]'], ['mcp_oauth_redirect_uris', 'https://ai.example.test/callback'], ['mcp_oauth_redirect_uris', '{"0":"https://ai.example.test/callback"}'],
        ['mcp_oauth_redirect_uris', JSON.stringify(Array.from({ length: 51 }, (_, i) => `https://ai.example.test/cb${i}`))], ['mcp_oauth_redirect_uris', '["https://ai.example.test/callback","https://ai.example.test/callback"]'],
        ['mcp_oauth_client_hosts', '["AI.example.test"]'], ['mcp_oauth_client_hosts', '["https://ai.example.test"]'], ['mcp_oauth_client_hosts', '[7]'],
      ]) {
        const r = await svc.writeSetting(pool, k, bad, 6);
        expect([bad.slice(0, 40), r.ok, typeof r.message]).toEqual([bad.slice(0, 40), false, 'string']);
      }
      expect(await stored('mcp_oauth_redirect_uris')).toBe(mine);

      // [] approves none; blank goes back to the built-in list
      expect((await svc.writeSetting(pool, 'mcp_oauth_client_hosts', '[]', 6)).changed).toBe(true);
      expect((await svc.readSettingsView(pool)).clientHosts).toEqual({ inForce: [], defaults: false, unreadable: false });
      expect((await svc.writeSetting(pool, 'mcp_oauth_client_hosts', '', 6)).changed).toBe(true);
      expect((await svc.readSettingsView(pool)).clientHosts).toEqual({ inForce: C.DEFAULT_CLIENT_HOSTS, defaults: true, unreadable: false });
      expect((await versions()).length).toBe(4);
    });

    test('a list written some other way that cannot be read is shown as approving nothing; another key is refused outright', async () => {
      await q("INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES ('mcp_oauth_redirect_uris', 'not json', 0, 1)");
      expect((await svc.readSettingsView(pool)).redirectUris).toEqual({ inForce: [], defaults: false, unreadable: true });
      for (const k of ['jwt_secret', 'email_it', 'mcp_oauth_other', '', undefined]) await expect(svc.writeSetting(pool, k, '0', 6)).rejects.toThrow(/not a connector setting/);
      expect((await q('SELECT COUNT(*) AS n FROM app_settings'))[0].n).toBe(1);
    });

    test('a row stored under another spelling of the key is refused, not written: the readers would never see the write', async () => {
      await q("INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES ('MCP_OAUTH_CLIENT_HOSTS', '[\"old.example.test\"]', 0, 1)");
      const r = await svc.writeSetting(pool, 'mcp_oauth_client_hosts', '["new.example.test"]', 6);
      expect([r.ok, r.message]).toEqual([false, expect.stringMatching(/another spelling \(MCP_OAUTH_CLIENT_HOSTS\)/)]);
      expect((await q('SELECT `key`, `value` FROM app_settings'))).toEqual([{ key: 'MCP_OAUTH_CLIENT_HOSTS', value: '["old.example.test"]' }]);
      expect((await q('SELECT COUNT(*) AS n FROM app_settings_versions'))[0].n).toBe(0);
    });

    test('checkSetting is the same judgment with no database: true, or the refusal in words', async () => {
      expect(svc.checkSetting('mcp_oauth_enabled', 'su')).toBe(true);
      expect(svc.checkSetting('mcp_oauth_client_hosts', '')).toBe(true);
      for (const [k, v] of [['mcp_oauth_enabled', '1'], ['mcp_oauth_enabled', 7], ['mcp_oauth_client_hosts', '["Not A Host"]'], ['mcp_oauth_redirect_uris', 'x'.repeat(20001)]]) {
        expect([k, typeof svc.checkSetting(k, v)]).toEqual([k, 'string']);
      }
      expect(() => svc.checkSetting('jwt_secret', '0')).toThrow(/not a connector setting/);
    });

    test('two first writes at once: one row, both answered', async () => {
      const r = await Promise.all([svc.writeSetting(pool, 'mcp_oauth_enabled', 'su', 6), svc.writeSetting(pool, 'mcp_oauth_enabled', 'su', 7)]);
      expect(r.every((x) => x.ok)).toBe(true);
      expect((await q("SELECT COUNT(*) AS n FROM app_settings WHERE `key` = 'mcp_oauth_enabled'"))[0].n).toBe(1);
      expect(await stored('mcp_oauth_enabled')).toBe('su');
    });
  });
});
