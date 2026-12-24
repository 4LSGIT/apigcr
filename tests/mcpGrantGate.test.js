// tests/mcpGrantGate.test.js
//
/**
 * MCP OAuth P1b-4 — /mcp answers a connected AI app (lib/auth.mcp.js,
 * services/mcpOauthTokens.resolveAccess, services/mcp/grantTools.js,
 * routes/mcp.js; ref/MCP_OAUTH_DESIGN.md §4.2, §12 P1b-4).
 *
 * The REAL router behind the REAL gate over a listening app, JSON-RPC as a
 * client speaks it. The database is a stub that answers exactly the statements
 * the code sends and THROWS on any other (the real engine runs the same
 * statements in tests/mcpGrantGate.mysql.test.js). What is held here:
 *   - DARK: with the setting off, absent or unreadable, and on a host that is
 *     not an app host, a bearer is answered exactly as before this slice and
 *     no token table is read; a session key works as before in every mode;
 *   - on: no credentials → 401 with the challenge that names the metadata;
 *     both kinds → 400; every bearer that is not a live connection's → one
 *     same 401, with an audit row that says why and never holds the token;
 *   - a staff login token is not a connection token;
 *   - a live connection: the person, never the superuser role, the grant on
 *     req.auth, the request inside lib/mcpGrantContext; its own tools, by
 *     level; nothing of the client's headers reaches a tool;
 *   - 'su' mode answers only a superuser's connection; `dev` is live only
 *     while the person holds the role; a disabled person or a log-everyone-
 *     out ENDS the connection;
 *   - the call log: the row is there BEFORE the tool runs, a tool whose row
 *     cannot be written does not run, a refused call is a row, the arguments
 *     are cut at 4 KB;
 *   - the limiter counts per connection.
 *
 * Every host, name, id and token here is made up; tokens are built at run time.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mcp-grant-gate-test-secret';

jest.setTimeout(30000);

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

const APP = 'app.example.test';
const APP2 = 'app2.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const made = (kind, ch) => `yco${kind}_${ch.repeat(22)}`;   // the shape of a token; never a real one
const TOK = {
  su: made('a', 'A'), staff: made('a', 'B'), noRead: made('a', 'C'), expired: made('a', 'D'), revoked: made('a', 'E'), otherHost: made('a', 'F'),
  disabled: made('a', 'G'), oldVersion: made('a', 'H'), unknown: made('a', 'Z'), refresh: made('r', 'A'), wrongResource: made('a', 'J'), limitA: made('a', 'K'), limitB: made('a', 'L'),
};
const KEY = 'ycro_' + 'Q'.repeat(22);

const SQL = {
  settings: 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)',
  token: "SELECT grant_id, (expires_at <= UTC_TIMESTAMP()) AS expired FROM mcp_tokens WHERE token_hash = ? AND kind = 'access'",
  grant: 'SELECT g.id, g.user_id, g.mcp_client_id, g.resource, g.host, g.jwt_version, g.revoked_at, c.client_id AS client_url, c.client_name FROM mcp_grants g JOIN mcp_clients c ON c.id = g.mcp_client_id WHERE g.id = ?',
  userAuth: 'SELECT user_auth FROM users WHERE user = ?',
  user: 'SELECT user, username, user_type, user_auth, roles FROM users WHERE user = ?',
  levels: 'SELECT level FROM mcp_grant_levels WHERE grant_id = ? AND removed_at IS NULL AND (expires_at IS NULL OR expires_at > UTC_TIMESTAMP()) ORDER BY id',
  lock: 'SELECT * FROM mcp_grants WHERE id = ? FOR UPDATE',
  client: 'SELECT client_id FROM mcp_clients WHERE id = ?',
  revoke: 'UPDATE mcp_grants SET revoked_at = UTC_TIMESTAMP(), revoked_reason = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL',
  clear: 'UPDATE mcp_tokens SET successor_enc = NULL WHERE grant_id = ? AND successor_enc IS NOT NULL',
};

describe('/mcp for a connected AI app', () => {
  let server; let port; let db; let grantContext; let caseyTools; let seenCtx;

  function makeDb() {
    const grant = (id, user, over = {}) => ({ id, user_id: user, mcp_client_id: 3, resource: `https://${APP}/mcp`, host: APP, jwt_version: 1, revoked_at: null, client_url: CLIENT, client_name: 'Example AI', ...over });
    const d = {
      settings: { mcp_oauth_enabled: '1' }, settingsFail: false, logFail: false,
      statements: [], audits: [], calls: [], revoked: [],
      users: {
        6: { user: 6, username: 'root.person', user_type: 1, user_auth: 'authorized', roles: 'it,admin,staff,su' },
        7: { user: 7, username: 'staff.person', user_type: 1, user_auth: 'authorized', roles: 'staff' },
        8: { user: 8, username: 'gone.person', user_type: 1, user_auth: 'disabled', roles: 'staff' },
      },
      tokens: {
        [sha(TOK.su)]: { grant_id: 41, expired: 0 }, [sha(TOK.staff)]: { grant_id: 42, expired: 0 }, [sha(TOK.noRead)]: { grant_id: 43, expired: 0 },
        [sha(TOK.expired)]: { grant_id: 41, expired: 1 }, [sha(TOK.revoked)]: { grant_id: 44, expired: 0 }, [sha(TOK.otherHost)]: { grant_id: 45, expired: 0 },
        [sha(TOK.disabled)]: { grant_id: 46, expired: 0 }, [sha(TOK.oldVersion)]: { grant_id: 47, expired: 0 }, [sha(TOK.wrongResource)]: { grant_id: 48, expired: 0 },
        [sha(TOK.limitA)]: { grant_id: 49, expired: 0 }, [sha(TOK.limitB)]: { grant_id: 50, expired: 0 },
      },
      grants: {
        41: grant(41, 6), 42: grant(42, 7), 43: grant(43, 7), 44: grant(44, 7, { revoked_at: new Date() }), 45: grant(45, 7, { host: APP2, resource: `https://${APP2}/mcp` }),
        46: grant(46, 8), 47: grant(47, 7, { jwt_version: 1 }), 48: grant(48, 7, { resource: `https://${APP}/other` }), 49: grant(49, 7), 50: grant(50, 7),
      },
      levels: { 41: ['read', 'dev'], 42: ['read', 'dev'], 43: [], 46: ['read'], 47: ['read'], 49: ['read'], 50: ['read'] },
      keys: { [sha(KEY)]: { id: 201, label: 'scoped', scopes: JSON.stringify(['sql.ro']), expires_at: new Date(Date.now() + 3600e3), revoked_at: null, parent_key_id: null, created_by: 6 } },
      async query(sql, params = []) {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        d.statements.push(f);
        if (f === SQL.settings) { if (d.settingsFail) throw new Error('settings table unreadable'); return [params[0].filter((k) => d.settings[k] != null).map((k) => ({ key: k, value: d.settings[k] })), []]; }
        if (f === SQL.token) return [d.tokens[params[0]] ? [{ ...d.tokens[params[0]] }] : [], []];
        if (f === SQL.grant) return [d.grants[params[0]] ? [{ ...d.grants[params[0]] }] : [], []];
        if (f === SQL.userAuth) return [d.users[params[0]] ? [{ user_auth: d.users[params[0]].user_auth }] : [], []];
        if (f === SQL.user) return [d.users[params[0]] ? [{ ...d.users[params[0]] }] : [], []];
        if (f === SQL.levels) return [(d.levels[params[0]] || []).map((level) => ({ level })), []];
        if (f === SQL.lock) return [d.grants[params[0]] ? [{ ...d.grants[params[0]] }] : [], []];
        if (f === SQL.client) return [[{ client_id: CLIENT }], []];
        if (f === SQL.revoke) { d.revoked.push({ id: params[2], reason: params[0], by: params[1] }); d.grants[params[2]].revoked_at = new Date(); return [{ affectedRows: 1 }, []]; }
        if (f === SQL.clear) return [{ affectedRows: 0 }, []];
        if (f.startsWith('INSERT INTO mcp_call_log')) {
          if (d.logFail) throw new Error("Unknown column 'nope' in 'field list'");
          d.calls.push({ id: d.calls.length + 1, sql: f, grant_id: params[0], user_id: params[1], mcp_client_id: params[2], tool: params[3], args: params[4], args_truncated: params[5], outcome: params[6], error: params[7], duration_ms: params[8], request_ip: params[9], user_agent: params[10], raw: JSON.stringify(params) });
          return [{ insertId: d.calls.length }, []];
        }
        if (f === 'UPDATE mcp_call_log SET outcome = ?, error = ?, duration_ms = ?, finished_at = UTC_TIMESTAMP() WHERE id = ?') { Object.assign(d.calls[params[3] - 1], { outcome: params[0], error: params[1], duration_ms: params[2], finished: true }); return [{ affectedRows: 1 }, []]; }
        if (f.startsWith('INSERT INTO admin_audit_log')) { d.audits.push({ tool: params[0], userId: params[1], route: params[3], method: params[4], status: params[5], details: JSON.parse(params[10]), raw: JSON.stringify(params) }); return [{}, []]; }
        // the session key's own statements (lib/auth.readonly) — unchanged by this slice
        if (/FROM readonly_api_keys k LEFT JOIN readonly_api_keys p ON p\.id = k\.parent_key_id WHERE k\.key_hash/.test(f)) { const row = d.keys[params[0]]; return [row ? [{ parent_id: null, parent_revoked_at: null, parent_expires_at: null, parent_scopes: null, ...row }] : []]; }
        if (/^UPDATE readonly_api_keys SET last_used_at/.test(f)) return [{}];
        if (/^INSERT INTO (jwt_api_audit_log|readonly_query_log)/.test(f)) return [{ insertId: 1 }];
        if (/FROM casey_notes|FROM app_settings WHERE/.test(f)) return [[], []];
        throw new Error('unexpected SQL: ' + f.slice(0, 140));
      },
      getConnection: async () => ({ query: (s, p) => d.query(s, p), beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {}, destroy() {} }),
    };
    return d;
  }

  beforeEach(async () => {
    jest.resetModules();
    process.env.JWT_VERSION = '1';
    db = makeDb();
    require('../lib/publicHosts')._test({ db: null, resetCache: true });
    require('../lib/publicHosts')._test({ rows: [{ id: 1, hostname: 'www.example.test', is_primary: 1 }, { id: 3, hostname: APP, role: 'app' }, { id: 4, hostname: APP2, role: 'app' }] });
    grantContext = require('../lib/mcpGrantContext');
    caseyTools = require('../services/casey/tools');
    seenCtx = [];
    const realRun = caseyTools.runTool;
    jest.spyOn(caseyTools, 'runTool').mockImplementation(async (name, ctx, input) => {
      seenCtx.push({ name, ctx, context: grantContext.current(), rowsThen: db.calls.map((c) => ({ tool: c.tool, outcome: c.outcome })) });
      return realRun(name, ctx, input);
    });
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use((req, _res, next) => { req.db = db; req.tenant = require('../lib/tenant').implicit(); next(); });
    app.use(require('../routes/mcp'));
    app.get('/api/zz-staff/:id', require('../lib/auth.jwtOrApiKey'), (_req, res) => res.json({}));   // one staff route, so the catalog has a row to show
    app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    port = server.address().port;
  });
  afterEach(async () => { jest.restoreAllMocks(); delete process.env.JWT_VERSION; await new Promise((r) => server.close(r)); });

  function send(body, { bearer, key, host = APP, headers = {}, method = 'POST', pool } = {}) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? '' : JSON.stringify(body);
      const h = { host, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers };
      if (bearer) h.authorization = `Bearer ${bearer}`;
      if (key) h['x-readonly-api-key'] = key;
      const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method, headers: h, ...(pool ? { agent: pool } : {}) }, (res) => {
        let b = ''; res.on('data', (c) => { b += c; });
        res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch (_) { /* not JSON */ } resolve({ status: res.statusCode, json, raw: b, challenge: res.headers['www-authenticate'] || null, allow: res.headers.allow || null, cache: res.headers['cache-control'] || null }); });
      });
      req.on('error', reject); req.end(data);
    });
  }
  const rpc = (m, params, id = 1) => ({ jsonrpc: '2.0', id, method: m, params });
  const INIT = rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'jest', version: '0' } });
  const LIST = rpc('tools/list', {}, 2);
  const call = (name, args, opts) => send(rpc('tools/call', { name, arguments: args || {} }, 7), opts);
  const textOf = (r) => r.json.result.content[0].text;
  const dataOf = (r) => { const t = textOf(r); return JSON.parse(t.slice(t.indexOf('{'))); };
  const names = (r) => r.json.result.tools.map((t) => t.name);
  const tokenReads = () => db.statements.filter((s) => /mcp_tokens|mcp_grants|mcp_grant_levels/.test(s));
  const CHALLENGE = `Bearer resource_metadata="https://${APP}/.well-known/oauth-protected-resource/mcp", scope="read"`;
  const BAD = `Bearer error="invalid_token", resource_metadata="https://${APP}/.well-known/oauth-protected-resource/mcp", scope="read"`;

  // ───────────────────────────────────────────────────────────────────────────
  describe('dark', () => {
    test.each([['absent', undefined], ['0', '0'], ['an unknown word', 'yes'], ['unreadable', 'FAIL']])('the setting %s: a bearer is answered as before this slice, and no token is looked up', async (_label, value) => {
      if (value === 'FAIL') db.settingsFail = true; else if (value === undefined) delete db.settings.mcp_oauth_enabled; else db.settings.mcp_oauth_enabled = value;
      const none = await send(INIT);
      const bearer = await send(INIT, { bearer: TOK.su });
      expect([none.status, none.challenge]).toEqual([401, null]);
      expect([bearer.status, bearer.challenge, bearer.raw]).toEqual([401, null, none.raw]);   // the key gate's own answer, byte for byte
      expect(tokenReads()).toEqual([]);
      expect(db.calls).toEqual([]);
      // a session key is a session key, with or without a bearer beside it (as before)
      for (const opts of [{ key: KEY }, { key: KEY, bearer: TOK.su }]) {
        const r = await send(LIST, opts);
        expect([r.status, names(r).includes('readonly_sql')]).toEqual([200, true]);
      }
      expect(tokenReads()).toEqual([]);
    });

    test('on, but not on an app host: the same — no challenge, no lookup', async () => {
      const none = await send(INIT, { host: 'www.example.test' });
      for (const host of ['www.example.test', 'unknown.example.test', `${APP}/x`]) {
        const r = await send(INIT, { bearer: TOK.su, host });
        expect([host, r.status, r.challenge, r.raw]).toEqual([host, 401, null, none.raw]);
      }
      expect(tokenReads()).toEqual([]);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('on: who gets in', () => {
    test('no credentials → 401 with the challenge; both kinds → 400; GET and DELETE the same way', async () => {
      for (const method of ['POST', 'GET', 'DELETE']) {
        const none = await send(method === 'POST' ? INIT : undefined, { method });
        expect([method, none.status, none.challenge]).toEqual([method, 401, CHALLENGE]);
        const both = await send(method === 'POST' ? INIT : undefined, { method, key: KEY, bearer: TOK.su });
        expect([method, both.status, both.challenge]).toEqual([method, 400, null]);
        expect(both.json.error).toMatch(/not both/);
      }
      expect(tokenReads()).toEqual([]);
    });

    test('a session key alone works as before, in both modes, outside any grant context', async () => {
      for (const mode of ['1', 'su']) {
        db.settings.mcp_oauth_enabled = mode;
        const r = await send(LIST, { key: KEY });
        expect([mode, r.status, names(r)]).toEqual([mode, 200, ['whoami', 'readonly_sql', 'settings_read', 'scratch_get', 'lookup_routes', 'read_source', 'search_docs']]);
        const w = await call('lookup_routes', { q: '/mcp' }, { key: KEY });
        expect(w.json.result.isError).toBeUndefined();
      }
      expect(seenCtx.map((s) => s.context)).toEqual([null, null]);
      expect(db.calls).toEqual([]);                        // a key's calls are not a connection's log
      expect(tokenReads()).toEqual([]);
    });

    const staffLogin = () => jwt.sign({ sub: 6, username: 'root.person', user_type: 1, user_auth: 'authorized', roles: ['staff', 'su'], aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '5m' });
    test.each([
      ['a refresh token', () => ({ bearer: TOK.refresh }), 'token_unknown', null, null],
      ['a staff login token', () => ({ bearer: staffLogin() }), 'token_unknown', null, null],
      ['not a bearer', () => ({ headers: { authorization: 'Basic abc' } }), 'token_unknown', null, null],
      ['a bearer with more after it', () => ({ headers: { authorization: `Bearer ${TOK.su} x` } }), 'token_unknown', null, null],
      ['an expired token', () => ({ bearer: TOK.expired }), 'token_expired', 41, null],
      ['a revoked connection', () => ({ bearer: TOK.revoked }), 'grant_revoked', 44, null],
      ['a connection made on another host', () => ({ bearer: TOK.otherHost }), 'host_mismatch', 45, null],
      ['a connection for another resource', () => ({ bearer: TOK.wrongResource }), 'resource_mismatch', 48, null],
      ['a disabled person', () => ({ bearer: TOK.disabled }), 'user_not_authorized', 46, 'user_disabled'],
      ['a connection from before a log-everyone-out', () => ({ bearer: TOK.oldVersion }), 'jwt_version', 47, 'jwt_version'],
    ])('%s gets the SAME 401 as an unknown token; the audit row says why; the token is in no row', async (_label, opts, reason, grantId, ends) => {
      db.grants[47].jwt_version = 0;                       // made before everyone was logged out
      const unknown = await send(INIT, { bearer: TOK.unknown });
      expect([unknown.status, unknown.challenge]).toEqual([401, BAD]);
      const r = await send(INIT, opts());
      expect([r.status, r.challenge, r.raw]).toEqual([401, BAD, unknown.raw]);
      expect(db.audits.map((x) => [x.tool, x.route, x.status, x.details])).toEqual([
        ['mcpOauth', '/mcp', 401, { reason: 'token_unknown' }],
        ['mcpOauth', '/mcp', 401, { reason, ...(grantId ? { grant_id: grantId } : {}), ...(ends ? { ended: true } : {}) }],
      ]);
      expect([r.cache, unknown.cache]).toEqual(['no-store', 'no-store']);
      expect(db.calls).toEqual([]);
      expect(seenCtx).toEqual([]);
      // the two that END the connection do, through revokeGrant, with the system as the actor; the rest change nothing
      expect(db.revoked).toEqual(ends ? [{ id: grantId, reason: ends, by: null }] : []);
      const all = JSON.stringify(db.audits) + db.statements.join('\n');
      for (const t of Object.values(TOK)) expect(all.includes(t)).toBe(false);
    });

    test('the audit rows of refusals: junk is limited per address, a refusal that names a connection has its own budget, one that ended a connection is always written', async () => {
      for (let i = 0; i < 9; i++) await send(INIT, { bearer: TOK.unknown });
      expect(db.audits.map((a) => a.details)).toEqual(Array(6).fill({ reason: 'token_unknown' }));
      expect(db.audits.every((a) => a.userId === null && a.method === 'POST')).toBe(true);
      // the junk budget is spent — a real connection's token refused from the same address is still recorded…
      db.audits.length = 0;
      for (let i = 0; i < 9; i++) await send(INIT, { bearer: TOK.expired });
      expect(db.audits.map((a) => a.details)).toEqual(Array(6).fill({ reason: 'token_expired', grant_id: 41 }));
      // …another connection has its own six…
      db.audits.length = 0;
      await send(INIT, { bearer: TOK.revoked });
      expect(db.audits.map((a) => a.details)).toEqual([{ reason: 'grant_revoked', grant_id: 44 }]);
      // …and a refusal that ENDS a connection is written whatever was spent
      db.grants[41].user_id = 8;                           // the person behind a much-refused connection is now disabled
      db.audits.length = 0;
      await send(INIT, { bearer: TOK.su });
      expect(db.audits.map((a) => a.details)).toEqual([{ reason: 'user_not_authorized', grant_id: 41, ended: true }]);
    });

    test('a connection token sent in the KEY header is a 400 before the key gate, which would record its first characters', async () => {
      for (const t of [TOK.su, TOK.refresh, TOK.unknown]) {
        const r = await send(INIT, { key: t });
        expect([r.status, r.challenge, r.cache]).toEqual([400, null, 'no-store']);
        expect(r.json.error).toMatch(/connection token, not a session key/);
      }
      expect(db.statements.filter((x) => /readonly_api_keys|admin_audit_log|mcp_tokens/.test(x))).toEqual([]);
    });

    test('the scheme\'s case is free, the token\'s is not; our own answers are never cached, a session key\'s answer is not touched', async () => {
      for (const scheme of ['bearer', 'BEARER']) expect([scheme, (await send(LIST, { headers: { authorization: `${scheme} ${TOK.su}` } })).status]).toEqual([scheme, 200]);
      expect((await send(LIST, { headers: { authorization: `Bearer ${TOK.su.toLowerCase()}` } })).status).toBe(401);
      expect((await send(INIT)).cache).toBe('no-store');
      expect((await send(INIT, { key: KEY, bearer: TOK.su })).cache).toBe('no-store');
      expect((await send(LIST, { bearer: TOK.su })).cache).toBe('no-store');
      db.settings.mcp_oauth_enabled = '0';
      const dark = (await send(LIST, { key: KEY })).cache;
      db.settings.mcp_oauth_enabled = '1';
      expect((await send(LIST, { key: KEY })).cache).toBe(dark);
    });

    test('anything thrown inside the gate is a 500, never a way in', async () => {
      jest.spyOn(require('../routes/mcpOauth'), 'appHostOf').mockImplementation(() => { throw new Error('boom at /srv/app/lib'); });
      const r = await send(LIST, { bearer: TOK.su });
      expect([r.status, r.json, r.challenge]).toEqual([500, { error: 'Internal error' }, null]);
      expect(seenCtx).toEqual([]);
    });

    test('"su" mode answers only a superuser\'s connection; "1" answers anyone\'s', async () => {
      db.settings.mcp_oauth_enabled = 'su';
      expect((await send(INIT, { bearer: TOK.su })).status).toBe(200);
      const staff = await send(INIT, { bearer: TOK.staff });
      expect([staff.status, staff.challenge]).toEqual([401, BAD]);
      expect(db.audits[0].details).toEqual({ reason: 'mode_closed', grant_id: 42 });
      expect(db.revoked).toEqual([]);                      // closed for now is not ended
      db.settings.mcp_oauth_enabled = '1';
      expect((await send(INIT, { bearer: TOK.staff })).status).toBe(200);
    });

    test('a failure while checking is a 503, never a way in', async () => {
      const real = db.query;
      db.query = async (sql, params) => { if (/FROM mcp_grants g JOIN/.test(String(sql))) throw new Error('connection lost'); return real(sql, params); };
      const r = await send(LIST, { bearer: TOK.su });
      expect([r.status, r.challenge]).toEqual([503, null]);
      expect(seenCtx).toEqual([]);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('a live connection', () => {
    test('the handshake and its own tools; GET and DELETE are 405 after the gate', async () => {
      const init = await send(INIT, { bearer: TOK.su });
      expect([init.status, init.json.result.serverInfo.name]).toEqual([200, 'yisracase']);
      const list = await send(LIST, { bearer: TOK.su });
      expect(names(list)).toEqual(['whoami', 'lookup_routes', 'read_source', 'search_docs']);
      for (const t of list.json.result.tools) { expect(typeof t.description).toBe('string'); expect(t.inputSchema.type).toBe('object'); }
      for (const method of ['GET', 'DELETE']) { const r = await send(undefined, { method, bearer: TOK.su }); expect([method, r.status, r.allow]).toEqual([method, 405, 'POST']); }
      expect(db.calls).toEqual([]);                        // listing is not a call
    });

    test('whoami: the person, without the superuser role; the connection, its levels and tools', async () => {
      const r = await call('whoami', {}, { bearer: TOK.su });
      const me = dataOf(r);
      expect(me).toMatchObject({
        identity: 'connection', user_id: 6, username: 'root.person', roles: ['it', 'admin', 'staff'],
        connection: { grant_id: 41, app: 'Example AI', app_id: CLIENT, levels: ['read', 'dev'] },
        tools: ['whoami', 'lookup_routes', 'read_source', 'search_docs'],
      });
      expect(me.note).toMatch(/without their superuser role/);
      expect(me.is_superuser).toBeUndefined();
      expect(Array.isArray(me.capabilities) && me.capabilities.length > 0).toBe(true);
      const staff = dataOf(await call('whoami', {}, { bearer: TOK.staff }));
      expect([staff.user_id, staff.roles, staff.connection.levels]).toEqual([7, ['staff'], ['read']]);   // dev is not live: the person is not a superuser
      expect(staff.note).not.toMatch(/superuser/);
    });

    test('what a tool is handed: the person as a staff identity with the grant, inside the grant context, and NOTHING of the client\'s headers', async () => {
      const r = await call('lookup_routes', { q: 'zz-staff' }, { bearer: TOK.su, headers: { 'x-api-key': 'yck_' + 'A'.repeat(22), 'x-su-elevation': 'elev', cookie: 'a=b', 'user-agent': 'ExampleAI/1.0', 'x-forwarded-for': '203.0.113.9' } });
      expect(r.json.result.isError).toBeUndefined();
      const data = dataOf(r);
      expect(data.rows.map((row) => [row.method, row.path, row.auth, row.you])).toEqual([['GET', '/api/zz-staff/:id', 'staff', undefined]]);
      expect(data.note).toMatch(/No tool of this connection calls an app route yet/);
      expect(seenCtx).toHaveLength(1);
      const { ctx, context } = seenCtx[0];
      expect(ctx.auth).toEqual({ type: 'jwt', userId: 6, username: 'root.person', user_type: 1, user_auth: 'authorized', roles: ['it', 'admin', 'staff'], mcpGrant: { id: 41, clientId: 3, levels: ['read', 'dev'] } });
      expect(Object.isFrozen(ctx.auth.mcpGrant) && Object.isFrozen(ctx.auth.mcpGrant.levels)).toBe(true);
      expect(context).toBe(ctx.auth.mcpGrant);             // the request runs inside lib/mcpGrantContext
      expect(ctx.headers).toEqual({});
      expect(ctx.rawKey).toBeUndefined();
      expect(JSON.stringify({ ...ctx, db: null, app: null, tenant: null })).not.toMatch(/yck_|elev|a=b|ycoa_/);
      expect(require('../lib/auth.superuser').isSuperuser(ctx.auth)).toBe(false);
    });

    test('nothing is left behind: on ONE kept-alive socket a connection, a key, another connection and a key each run under their own', async () => {
      const pool = new http.Agent({ keepAlive: true, maxSockets: 1 });
      try {
        for (const opts of [{ bearer: TOK.su }, { key: KEY }, { bearer: TOK.staff }, { key: KEY }]) {
          const r = await call('lookup_routes', { q: 'zz-staff' }, { ...opts, pool });
          expect(r.json.result.isError).toBeUndefined();
        }
      } finally { pool.destroy(); }
      expect(seenCtx.map((x) => x.context && x.context.id)).toEqual([41, null, 42, null]);
    });

    test('the tools by level: without `read` only whoami is listed, and a call past the levels is refused and logged', async () => {
      expect(names(await send(LIST, { bearer: TOK.noRead }))).toEqual(['whoami']);
      expect(dataOf(await call('whoami', {}, { bearer: TOK.noRead })).tools).toEqual(['whoami']);
      for (const name of ['lookup_routes', 'read_source', 'search_docs']) {
        const r = await call(name, { q: 'x', path: 'package.json' }, { bearer: TOK.noRead });
        expect([name, r.json.result.isError, /needs the 'read' level/.test(textOf(r))]).toEqual([name, true, true]);
      }
      expect(seenCtx.map((s) => s.name)).toEqual(['whoami']);   // none of the three ran
      expect(db.calls.slice(1).map((c) => [c.tool, c.outcome, c.grant_id, c.user_id])).toEqual([['lookup_routes', 'refused', 43, 7], ['read_source', 'refused', 43, 7], ['search_docs', 'refused', 43, 7]]);
      // a session key's tools are not a connection's, whatever its levels
      for (const name of ['readonly_sql', 'scratch_put', 'alert_it', 'casey_review_list', 'settings_read']) {
        const r = await call(name, { sql: 'SELECT 1' }, { bearer: TOK.su });
        expect([name, r.json.result.isError, /unknown tool/.test(textOf(r))]).toEqual([name, true, true]);
      }
    });

    test('read_source and search_docs answer, marked as data', async () => {
      const src = await call('read_source', { path: 'lib/mcpGrantContext.js', lines: 5 }, { bearer: TOK.staff });
      expect(src.json.result.isError).toBeUndefined();
      expect(textOf(src)).toMatch(/^UNTRUSTED DATA/);
      const docs = await call('search_docs', { query: 'appointment' }, { bearer: TOK.staff });
      expect(docs.json.result.isError).toBeUndefined();
      expect(db.calls.map((c) => [c.tool, c.outcome])).toEqual([['read_source', 'ok'], ['search_docs', 'ok']]);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('the call log', () => {
    test('the row is written BEFORE the tool runs and closed after: who, which connection, the tool, its arguments', async () => {
      await call('lookup_routes', { q: '/api/cases', limit: 3 }, { bearer: TOK.staff, headers: { 'user-agent': 'ExampleAI/1.0' } });
      expect(seenCtx[0].rowsThen).toEqual([{ tool: 'lookup_routes', outcome: 'started' }]);
      expect(db.calls).toHaveLength(1);
      const row = db.calls[0];
      expect(row).toMatchObject({ grant_id: 42, user_id: 7, mcp_client_id: 3, tool: 'lookup_routes', args: '{"q":"/api/cases","limit":3}', args_truncated: 0, outcome: 'ok', error: null, user_agent: 'ExampleAI/1.0', finished: true });
      expect(Number.isInteger(row.duration_ms) && row.duration_ms >= 0).toBe(true);
      expect(row.raw).not.toMatch(/ycoa_/);
    });

    test('a row that cannot be written: the tool does not run', async () => {
      db.logFail = true;
      const r = await call('lookup_routes', { q: '/api' }, { bearer: TOK.staff });
      expect([r.json.result.isError, /could not be logged, so it was not run/.test(textOf(r))]).toEqual([true, true]);
      expect(seenCtx).toEqual([]);
      const w = await call('whoami', {}, { bearer: TOK.staff });
      expect(w.json.result.isError).toBe(true);
      expect(seenCtx).toEqual([]);
      // …nor when the database answers without an id for the row
      db.logFail = false;
      const real = db.query;
      for (const answer of [[{ insertId: 0 }, []], [{}, []], [undefined, []]]) {
        db.query = async (sql, params) => (String(sql).includes('INSERT INTO mcp_call_log') ? answer : real(sql, params));
        const x = await call('lookup_routes', { q: '/api' }, { bearer: TOK.staff });
        expect([x.json.result.isError, /could not be logged/.test(textOf(x))]).toEqual([true, true]);
      }
      expect(seenCtx).toEqual([]);
    });

    test('a call the protocol layer refuses (no name, arguments that are not an object) runs no tool and is no row — it never was a call', async () => {
      for (const params of [{}, { name: 7 }, { name: 'whoami', arguments: 'x' }, { name: 'whoami', arguments: [1] }]) {
        const r = await send(rpc('tools/call', params, 9), { bearer: TOK.staff });
        expect([JSON.stringify(params), r.status, !!(r.json && r.json.error), !!(r.json && r.json.result)]).toEqual([JSON.stringify(params), 200, true, false]);
      }
      expect(seenCtx).toEqual([]);
      expect(db.calls).toEqual([]);
    });

    test('an unknown tool and a tool that fails are rows too; long arguments are cut at 4 KB and marked', async () => {
      const unknown = await call('drop_everything', { why: 'x' }, { bearer: TOK.staff });
      expect(unknown.json.result.isError).toBe(true);
      const bad = await call('read_source', { path: '../../etc/passwd' }, { bearer: TOK.staff });
      expect(bad.json.result.isError).toBe(true);
      const long = await call('lookup_routes', { q: 'é'.repeat(60) + 'x'.repeat(60), family: 'f'.repeat(120), pad: 'p'.repeat(9000) }, { bearer: TOK.staff });
      expect(long.json.result.isError).toBe(true);        // (an argument the tool does not take: refused by its schema — still logged)
      expect(db.calls.map((c) => [c.tool, c.outcome, c.args_truncated])).toEqual([['drop_everything', 'refused', 0], ['read_source', 'error', 0], ['lookup_routes', 'error', 1]]);
      expect(db.calls[0].error).toMatch(/unknown tool/);
      expect(db.calls[1].error).toMatch(/\S/);
      expect(Buffer.byteLength(db.calls[2].args, 'utf8')).toBeLessThanOrEqual(4096);
      expect(Buffer.byteLength(db.calls[2].args, 'utf8')).toBeGreaterThan(4000);
      // a tool name is stored cut to the column
      await call('n'.repeat(300), {}, { bearer: TOK.staff });
      expect(db.calls[3].tool).toHaveLength(64);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  test('60 requests a minute PER CONNECTION: one connection at its limit does not slow another, nor a key', async () => {
    let last;
    for (let i = 0; i < 61; i++) last = await send(LIST, { bearer: TOK.limitA });
    expect([last.status, last.json.error]).toEqual([429, 'Too many MCP requests — 60 a minute per connection']);
    expect((await send(LIST, { bearer: TOK.limitB })).status).toBe(200);
    expect((await send(LIST, { key: KEY })).status).toBe(200);
  });

  test('the call log\'s statements name only columns the table has (ref/database.sql; the real engine runs them in the .mysql twin)', async () => {
    await call('whoami', {}, { bearer: TOK.staff });
    const schema = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const def = schema.slice(schema.indexOf('CREATE TABLE `mcp_call_log`'));
    const cols = [...def.slice(0, def.indexOf('ENGINE=')).matchAll(/^\s+`(\w+)`/gm)].map((m) => m[1]);
    expect(cols).toEqual(expect.arrayContaining(['grant_id', 'outcome', 'finished_at']));
    const insert = db.statements.find((x) => x.startsWith('INSERT INTO mcp_call_log'));
    const named = insert.slice(insert.indexOf('(') + 1, insert.indexOf(')')).split(',').map((c) => c.trim());
    expect(named.filter((c) => !cols.includes(c))).toEqual([]);
    expect(named).toEqual(['grant_id', 'user_id', 'mcp_client_id', 'tool', 'args', 'args_truncated', 'outcome', 'error', 'duration_ms', 'request_ip', 'user_agent', 'finished_at']);
    const update = db.statements.find((x) => x.startsWith('UPDATE mcp_call_log'));
    for (const c of [...update.matchAll(/(\w+) = /g)].map((m) => m[1])) expect([c, cols.includes(c)]).toEqual([c, true]);
  });

  test('where it is mounted and what it never does (source)', () => {
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const route = read('routes/mcp.js');
    expect((route.match(/router\.(post|get|delete)\("\/mcp", mcpAuth,/g) || []).length).toBe(3);
    expect(/readonlyApiKeyAuth\s*[,)]/.test(route.replace(/^\s*\/\/.*$/gm, ''))).toBe(false);   // the key gate is reached only through the new gate
    const fn = route.slice(route.indexOf('function grantCtx('), route.indexOf('router.post('));
    expect(fn).toMatch(/headers: \{\},/);
    expect(fn).not.toMatch(/req\.headers\.authorization|req\.get\(|rawKey/);
    for (const f of ['lib/auth.mcp.js', 'services/mcp/grantTools.js']) {
      const src = read(f).replace(/^\s*\/\/.*$/gm, '');
      expect([f, /jsonwebtoken|jwt\.sign|keyAllows|loopback|fetch\(/.test(src)]).toEqual([f, false]);   // no token minted, no key rule asked, no route called — yet
    }
    // the catalog still reads /mcp as the key class: not a route a staff identity (or Casey) calls
    const { mcpAuth } = require('../lib/auth.mcp');
    expect(mcpAuth.authMeta).toEqual({ kind: 'key', allowExpired: false });
  });
});
