// tests/mcpOauthAuthorize.mysql.test.js
//
/**
 * services/mcpOauthService.js and GET /oauth/authorize on REAL MySQL — the
 * statements tests/mcpOauthAuthorize.test.js only stands in for.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_mcp_p1a2_test npx jest tests/mcpOauthAuthorize.mysql.test.js --runInBand
 * The database name must end in _test. This suite DROPS and recreates the six
 * mcp_* tables (from ref/migrations/2026-12-23_mcp_oauth_p1a1_tables.sql, the
 * production definitions with their foreign keys and utf8mb4_bin columns) and
 * its own `app_settings` and `admin_audit_log`. Give it its OWN database:
 * tests/mcpOauthP1a1Migrate.mysql.test.js drops the same tables.
 *
 * WHAT IS LOCKED
 *   - the settings read: exactly 'su' / '1' turn it on; the lists;
 *   - the client record: first sight fetches and stores; within the hour the
 *     row is used and nothing is fetched; after it, a fetch UPDATES the one
 *     row (no duplicate); ids differing only in case are two clients;
 *   - the pending request: the hash, never the id; expires 10 minutes after
 *     it was made; state NULL when absent; values at their column limits come
 *     back whole (nothing cut, with production's non-strict sql_mode);
 *   - the prune: only UNANSWERED rows more than an hour past expiry go —
 *     approved and declined rows stay however old;
 *   - the route end to end on the engine: a good request leaves one row and
 *     redirects; a refused one leaves an audit row and no request.
 */
'use strict';

jest.setTimeout(30000);

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');
const M = require('../scripts/mcpOauthP1a1Migrate');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mcpOauthAuthorize.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

const APP = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const CB = 'https://ai.example.test/callback';
const CHALLENGE = 'B'.repeat(43);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

d('MCP OAuth authorize on real MySQL', () => {
  let pool; let svc; let clients;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const dropAll = async () => {
    for (const t of M.TABLES.slice().reverse()) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('DROP TABLE IF EXISTS app_settings');
    await q('DROP TABLE IF EXISTS admin_audit_log');
  };
  const setting = async (k, v) => {
    await q('DELETE FROM app_settings WHERE `key` = ?', [k]);
    if (v !== undefined) await q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?)', [k, v]);
  };
  const doc = (over = {}) => ({ client_id: CLIENT, client_name: 'Example AI', redirect_uris: [CB], token_endpoint_auth_method: 'none', ...over });
  const deps = (body, counter) => ({
    screenHost: async () => [{ address: '203.0.113.9', family: 4 }],
    fetchImpl: async () => { counter.n += 1; return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) }; },
  });

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 3, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00'`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    await dropAll();
    for (const { sql } of M.plan()) await q(sql);
    await q('CREATE TABLE app_settings (`key` varchar(100) NOT NULL PRIMARY KEY, `value` text)');
    await q(`CREATE TABLE admin_audit_log (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, tool varchar(50) NOT NULL, user_id int NULL, username varchar(100) NULL,
             route varchar(255) NULL, method varchar(10) NULL, status varchar(50) NULL, error_message text NULL, duration_ms int NULL,
             ip_address varchar(45) NULL, user_agent varchar(255) NULL, details json NULL, created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
    svc = require('../services/mcpOauthService');
    clients = require('../lib/mcpOauthClients');
  });
  afterAll(async () => { if (pool) { await dropAll(); await pool.end(); } });
  beforeEach(async () => {
    await q('DELETE FROM mcp_auth_requests'); await q('DELETE FROM mcp_clients'); await q('DELETE FROM app_settings'); await q('DELETE FROM admin_audit_log');
  });

  test('the settings: absent = off with Claude\'s lists; exactly su / 1 = on; stored lists replace', async () => {
    expect(await svc.readConfig(pool)).toEqual({ mode: 'off', redirectUris: clients.DEFAULT_REDIRECT_URIS.slice(), clientHosts: ['claude.ai'] });
    expect(await svc.readMode(pool)).toBe('off');
    for (const [v, mode] of [['su', 'su'], ['1', 'on'], ['0', 'off'], ['', 'off'], ['SU', 'off'], ['true', 'off'], [' 1', 'off']]) {
      await setting('mcp_oauth_enabled', v);
      expect([v, await svc.readMode(pool)]).toEqual([v, mode]);
    }
    await setting('mcp_oauth_redirect_uris', JSON.stringify([CB]));
    await setting('mcp_oauth_client_hosts', '[]');
    expect(await svc.readConfig(pool)).toEqual({ mode: 'off', redirectUris: [CB], clientHosts: [] });
  });

  test('the client record: stored on first sight, used within the hour, refreshed in place after it', async () => {
    const checked = clients.checkClientId(CLIENT, ['ai.example.test']);
    const n = { n: 0 };
    const a = await svc.resolveClient(pool, CLIENT, checked, deps(doc(), n));
    expect(a).toEqual({ ok: true, id: expect.any(Number), clientId: CLIENT, name: 'Example AI', redirectUris: [CB] });
    expect(n.n).toBe(1);

    // within the hour: the row answers, even though the document has changed
    const b = await svc.resolveClient(pool, CLIENT, checked, deps(doc({ redirect_uris: ['https://ai.example.test/new'] }), n));
    expect([b.id, b.redirectUris, b.name, n.n]).toEqual([a.id, [CB], 'Example AI', 1]);

    await q('UPDATE mcp_clients SET fetched_at = UTC_TIMESTAMP() - INTERVAL 59 MINUTE WHERE id = ?', [a.id]);
    await svc.resolveClient(pool, CLIENT, checked, deps(doc(), n));
    expect(n.n).toBe(1);

    await q('UPDATE mcp_clients SET fetched_at = UTC_TIMESTAMP() - INTERVAL 61 MINUTE WHERE id = ?', [a.id]);
    const c = await svc.resolveClient(pool, CLIENT, checked, deps(doc({ client_name: 'Renamed', redirect_uris: ['https://ai.example.test/new'] }), n));
    expect([c.id, c.redirectUris, c.name, n.n]).toEqual([a.id, ['https://ai.example.test/new'], 'Renamed', 2]);
    const rows = await q('SELECT id, client_name, redirect_uris, TIMESTAMPDIFF(SECOND, fetched_at, UTC_TIMESTAMP()) AS age FROM mcp_clients');
    expect(rows).toHaveLength(1);
    expect([rows[0].client_name, rows[0].redirect_uris]).toEqual(['Renamed', ['https://ai.example.test/new']]);
    expect(rows[0].age).toBeLessThan(30);
  });

  test('the fetch cap spent: a row up to a day old answers unfetched; an older or unknown client is refused', async () => {
    const checked = clients.checkClientId(CLIENT, ['ai.example.test']);
    const n = { n: 0 };
    const no = () => false;
    expect(await svc.resolveClient(pool, CLIENT, checked, deps(doc(), n), no)).toEqual({ ok: false, reason: 'document_fetch_busy' });
    const a = await svc.resolveClient(pool, CLIENT, checked, deps(doc(), n), () => true);
    expect([a.ok, n.n]).toEqual([true, 1]);
    let asked = 0;
    await svc.resolveClient(pool, CLIENT, checked, deps(doc(), n), () => { asked += 1; return false; });
    expect(asked).toBe(0);                                     // fresh: the cap is not even asked
    await q('UPDATE mcp_clients SET fetched_at = UTC_TIMESTAMP() - INTERVAL 1439 MINUTE WHERE id = ?', [a.id]);
    expect((await svc.resolveClient(pool, CLIENT, checked, deps(doc(), n), no)).id).toBe(a.id);
    await q('UPDATE mcp_clients SET fetched_at = UTC_TIMESTAMP() - INTERVAL 1441 MINUTE WHERE id = ?', [a.id]);
    expect(await svc.resolveClient(pool, CLIENT, checked, deps(doc(), n), no)).toEqual({ ok: false, reason: 'document_fetch_busy' });
    expect(n.n).toBe(1);
  });

  test('a stale row is not used when the fetch or the document fails, and is left as it was', async () => {
    const checked = clients.checkClientId(CLIENT, ['ai.example.test']);
    const n = { n: 0 };
    const a = await svc.resolveClient(pool, CLIENT, checked, deps(doc(), n));
    await q('UPDATE mcp_clients SET fetched_at = UTC_TIMESTAMP() - INTERVAL 2 HOUR WHERE id = ?', [a.id]);
    const bad = await svc.resolveClient(pool, CLIENT, checked, deps(doc({ client_id: 'https://ai.example.test/oauth/other.json' }), n));
    expect(bad).toEqual({ ok: false, reason: 'document_client_id_mismatch' });
    const down = await svc.resolveClient(pool, CLIENT, checked, { screenHost: async () => [], fetchImpl: async () => { throw new Error('down'); } });
    expect(down).toEqual({ ok: false, reason: 'document_fetch_failed' });
    expect((await q('SELECT redirect_uris FROM mcp_clients'))[0].redirect_uris).toEqual([CB]);
  });

  test('client ids differing only in case are two clients', async () => {
    const upper = 'https://ai.example.test/oauth/Client.json';
    const n = { n: 0 };
    const a = await svc.resolveClient(pool, CLIENT, clients.checkClientId(CLIENT, ['ai.example.test']), deps(doc(), n));
    const b = await svc.resolveClient(pool, upper, clients.checkClientId(upper, ['ai.example.test']), deps(doc({ client_id: upper, redirect_uris: ['https://ai.example.test/upper'] }), n));
    expect(a.id).not.toBe(b.id);
    expect([n.n, (await q('SELECT COUNT(*) AS n FROM mcp_clients'))[0].n]).toEqual([2, 2]);
    expect((await svc.resolveClient(pool, CLIENT, clients.checkClientId(CLIENT, ['ai.example.test']), deps(doc(), n))).redirectUris).toEqual([CB]);
  });

  async function aClient() {
    return (await svc.resolveClient(pool, CLIENT, clients.checkClientId(CLIENT, ['ai.example.test']), deps(doc(), { n: 0 }))).id;
  }
  const req = (over = {}) => ({ redirectUri: CB, codeChallenge: CHALLENGE, resource: `https://${APP}/mcp`, scope: 'read', state: 'st', host: APP, ip: '198.51.100.4', userAgent: 'jest', ...over });

  test('the pending request: the hash and never the id, ten minutes, NULL state, nothing cut at the limits', async () => {
    const mcpClientId = await aClient();
    const id = await svc.createAuthRequest(pool, { ...req(), mcpClientId });
    expect(id).toMatch(/^[A-Za-z0-9]{22}$/);
    const [row] = await q('SELECT *, TIMESTAMPDIFF(SECOND, created_at, expires_at) AS life, TIMESTAMPDIFF(SECOND, created_at, UTC_TIMESTAMP()) AS age FROM mcp_auth_requests');
    expect(row).toMatchObject({ request_hash: sha(id), mcp_client_id: mcpClientId, redirect_uri: CB, code_challenge: CHALLENGE, resource: `https://${APP}/mcp`, scope: 'read', state: 'st', host: APP, request_ip: '198.51.100.4', user_agent: 'jest', used_at: null, outcome: null, user_id: null, life: 600 });
    expect(Math.abs(row.age)).toBeLessThan(30);
    expect(JSON.stringify(row)).not.toContain(id);

    const max = {
      redirectUri: 'https://ai.example.test/' + 'r'.repeat(500 - 24), resource: 'https://' + 'h'.repeat(255 - 8), scope: 's'.repeat(255), state: 'S'.repeat(2048),
      host: 'h'.repeat(300), ip: '1'.repeat(80), userAgent: 'u'.repeat(400),
    };
    expect([max.redirectUri.length, max.resource.length]).toEqual([500, 255]);
    const id2 = await svc.createAuthRequest(pool, { ...req(max), mcpClientId });
    const [r2] = await q('SELECT * FROM mcp_auth_requests WHERE request_hash = ?', [sha(id2)]);
    expect([r2.redirect_uri, r2.resource, r2.scope, r2.state]).toEqual([max.redirectUri, max.resource, max.scope, max.state]);
    expect([r2.host.length, r2.request_ip.length, r2.user_agent.length]).toEqual([255, 64, 255]);   // display columns are cut BY THE WRITER, to the column

    const id3 = await svc.createAuthRequest(pool, { ...req({ state: null }), mcpClientId });
    expect((await q('SELECT state FROM mcp_auth_requests WHERE request_hash = ?', [sha(id3)]))[0].state).toBe(null);
  });

  test('the writer refuses what MySQL would cut — nothing is stored', async () => {
    const mcpClientId = await aClient();
    for (const over of [
      { redirectUri: 'https://ai.example.test/' + 'r'.repeat(500) }, { redirectUri: '' },
      { codeChallenge: 'B'.repeat(42) }, { codeChallenge: 'B'.repeat(44) }, { codeChallenge: 'B'.repeat(42) + '+' },
      { resource: 'https://' + 'h'.repeat(250) }, { resource: '' },
      { scope: 's'.repeat(256) }, { scope: null },
      { state: 'S'.repeat(2049) }, { state: 5 },
    ]) {
      await expect(svc.createAuthRequest(pool, { ...req(over), mcpClientId })).rejects.toThrow(/^createAuthRequest: /);
    }
    await expect(svc.createAuthRequest(pool, { ...req(), mcpClientId: '1' })).rejects.toThrow('createAuthRequest: mcpClientId');
    expect((await q('SELECT COUNT(*) AS n FROM mcp_auth_requests'))[0].n).toBe(0);
  });

  test('the prune takes only unanswered requests more than an hour past expiry', async () => {
    const mcpClientId = await aClient();
    const mk = async (label, expiresAgoMin, used) => q(
      `INSERT INTO mcp_auth_requests (request_hash, mcp_client_id, redirect_uri, code_challenge, resource, host, expires_at, used_at, outcome)
       VALUES (?, ?, ?, ?, 'r', 'h', UTC_TIMESTAMP() - INTERVAL ? MINUTE, ${used ? 'UTC_TIMESTAMP() - INTERVAL 3 DAY' : 'NULL'}, ?)`,
      [sha(label), mcpClientId, CB, CHALLENGE, expiresAgoMin, used || null]);
    await mk('old-unanswered', 61);
    await mk('recent-unanswered', 59);
    await mk('pending', -5);
    await mk('old-approved', 5000, 'approved');
    await mk('old-declined', 5000, 'declined');
    const id = await svc.createAuthRequest(pool, { ...req(), mcpClientId });
    const left = (await q('SELECT request_hash FROM mcp_auth_requests')).map((r) => r.request_hash).sort();
    expect(left).toEqual([sha('recent-unanswered'), sha('pending'), sha('old-approved'), sha('old-declined'), sha(id)].sort());
  });

  test('a pending request for a client that does not exist is refused by the foreign key', async () => {
    await expect(svc.createAuthRequest(pool, { ...req(), mcpClientId: 999999 })).rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' });
  });

  describe('the route on the engine', () => {
    let server; let base; const realFetch = global.fetch; let fetched;
    beforeAll(async () => {
      require('../lib/publicHosts')._test({ db: null, resetCache: true });
      require('../lib/publicHosts')._test({ rows: [{ id: 1, hostname: APP, role: 'app' }] });
      const app = express();
      app.use((r, _s, next) => { r.db = pool; next(); });
      app.use(require('../routes/mcpOauth'));
      await new Promise((res) => { server = http.createServer(app).listen(0, '127.0.0.1', res); });
      base = `http://127.0.0.1:${server.address().port}`;
    });
    afterAll(async () => { global.fetch = realFetch; jest.restoreAllMocks(); if (server) await new Promise((r) => server.close(r)); });
    beforeEach(() => {
      fetched = 0;
      jest.spyOn(require('dns').promises, 'lookup').mockResolvedValue([{ address: '203.0.113.9', family: 4 }]);
      global.fetch = async (url, opts) => {
        if (String(url).startsWith('http://127.0.0.1:')) return realFetch(url, opts);
        fetched += 1;
        return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify(doc()) };
      };
    });
    const go = async (over = {}) => {
      const p = new URLSearchParams({ client_id: CLIENT, redirect_uri: CB, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256', resource: `https://${APP}/mcp`, scope: 'read', state: 'xyz', ...over });
      const r = await realFetch(`${base}/oauth/authorize?${p}`, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'x-original-host': APP } });
      return { status: r.status, location: r.headers.get('location') };
    };

    test('off → 404; on → one row and the consent pane; refused → an audit row and no request', async () => {
      expect((await go()).status).toBe(404);
      await setting('mcp_oauth_enabled', 'su');
      await setting('mcp_oauth_redirect_uris', JSON.stringify([CB]));
      await setting('mcp_oauth_client_hosts', '["ai.example.test"]');

      const ok = await go();
      const m = /^\/\?open=tabPanel~mcpConnect~req-([A-Za-z0-9]{22})$/.exec(ok.location);
      expect([ok.status, !!m]).toEqual([302, true]);
      const rows = await q('SELECT request_hash, state, scope, host, outcome FROM mcp_auth_requests');
      expect(rows).toEqual([{ request_hash: sha(m[1]), state: 'xyz', scope: 'read', host: APP, outcome: null }]);
      expect(fetched).toBe(1);

      const bad = await go({ redirect_uri: 'https://evil.example.test/cb' });
      expect([bad.status, bad.location]).toEqual([400, null]);
      expect((await q('SELECT COUNT(*) AS n FROM mcp_auth_requests'))[0].n).toBe(1);
      const audit = await q('SELECT tool, user_id, route, method, status, details FROM admin_audit_log');
      expect(audit).toEqual([{ tool: 'mcpOauth', user_id: null, route: '/oauth/authorize', method: 'GET', status: 'authorize_refused',
        details: { reason: 'redirect_uri_not_approved', client_id: CLIENT, redirect_uri: 'https://evil.example.test/cb', host: APP } }]);

      const back = await go({ response_type: 'token' });
      expect(back.location).toBe(`${CB}?error=unsupported_response_type&error_description=response_type+must+be+code&state=xyz&iss=https%3A%2F%2F${APP}`);
      expect((await q('SELECT COUNT(*) AS n FROM mcp_auth_requests'))[0].n).toBe(1);
    });
  });
});
