// tests/devToolsGrantCallers.test.js
//
/**
 * MCP OAuth P1c-2b — the shared read-only SQL and settings bodies, called for
 * a CONNECTION (services/devTools/readonlySql.js, settings.js; routes/mcp.js
 * grantSql / grantSettings; routes/api.readonly.js poolsOf).
 *
 * The developer level's tools reach these functions (P1c-3a; the level is
 * not offered — tests/mcpDevTools.test.js drives them through /mcp with the
 * level held shipped). This file calls them the way the tool layer does.
 *
 *   1. BY HAND — the exported functions on scripted pools: the log row names
 *      the connection (grant_id, never api_key_id); `sensitive` is an explicit
 *      true or it is no; the secret tier refuses everyone; the upkeep of the
 *      read-only account and the fresh rights happen for a connection AND for
 *      a session key (asserted per caller); a log row that cannot be written
 *      (the table before its migration): a CONNECTION's statement is not run
 *      and answers 503 — its row is written first (P1c-3a) — while a session
 *      key gets its answer and one console line, as it always did; the
 *      settings list is the one statement, on the read-only pool.
 *   2. THE CHAIN, two tenants by host — the REAL gate (lib/auth.mcp.js, the
 *      real token resolver) in front of a probe route that calls grantSql:
 *      a connection of the first tenant, on its own host, reads that tenant's read-only
 *      pool and logs to that tenant's database, and nothing of the other's is
 *      touched; another tenant's token, a connection presented on a host other
 *      than the one it was made on, and a row whose stored host is another
 *      tenant's are refused by the gate BEFORE any pool is asked for. On a
 *      SECOND tenant's host the gate answers no connection at all today (it
 *      knows the first tenant's host names only) — pinned; that tenant's
 *      chain is shown behind a stand-in for the gate.
 *   3. SWEEPS — no file under services/mcp/ names the grant callers, the
 *      pools or the shared bodies (a tool is handed functions by routes/mcp.js
 *      grantCtx, only while the gate found the level live); the
 *      read-only pool is asked for in one file; the settings statement exists
 *      once; the rights are taken fresh on the line after the connection is.
 *
 * Nothing here opens a database: every pool is a recorder (on a dev machine
 * 127.0.0.1:3306 is production). The real engine is
 * tests/devToolsP1c2b.mysql.test.js. Every host, name and token is made up.
 *
 * Run: npx jest tests/devToolsGrantCallers.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'p1c2b-grant-callers-test-secret';
process.env.JWT_VERSION = '1';

jest.setTimeout(20000);

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const made = (ch) => `ycoa_${ch.repeat(22)}`;   // the shape of a connection token; never a real one
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

// ── recorders ────────────────────────────────────────────────────────────
/** A read-only pool: every statement recorded; `result` / `fail` script the caller's own statement. */
function roPool(name) {
  const pool = {
    name, sent: [], taken: 0, released: 0, result: [[{ n: 1 }], [{ name: 'n', columnType: 8 }]], fail: null,
    getConnection: async () => {
      pool.taken += 1;
      return {
        query: async (sql, params) => {
          const s = flat(sql);
          pool.sent.push(params === undefined ? s : [s, params]);
          if (/^SELECT DATABASE\(\)/.test(s)) return [[{ db: `${name}_db`, user: `${name}_ro@%` }]];
          if (/^(SET SESSION|USE )/.test(s)) return [{}];
          if (pool.fail) throw pool.fail;
          return pool.result;
        },
        release() { pool.released += 1; },
      };
    },
  };
  return pool;
}
/** A tenant's read-write handle: the connector's reads for the gate, and every write recorded. */
function rwDb(name, { tokens = {}, grants = {}, users = {}, levels = {}, logFails = null } = {}) {
  const d = {
    name, statements: [], logs: [], audits: [], logFails,
    async query(sql, params = []) {
      const f = flat(sql);
      d.statements.push(f);
      if (f === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') return [[{ key: 'mcp_oauth_enabled', value: '1' }].filter((r) => params[0].includes(r.key)), []];
      if (/^SELECT grant_id, \(expires_at <= UTC_TIMESTAMP\(\)\) AS expired FROM mcp_tokens WHERE token_hash = \? AND kind = 'access'$/.test(f)) return [tokens[params[0]] ? [{ ...tokens[params[0]] }] : [], []];
      if (/^SELECT g\.id, g\.user_id, g\.mcp_client_id, g\.resource, g\.host, g\.jwt_version, g\.revoked_at, c\.client_id AS client_url, c\.client_name FROM mcp_grants g JOIN mcp_clients c/.test(f)) return [grants[params[0]] ? [{ ...grants[params[0]] }] : [], []];
      if (f === 'SELECT user_auth FROM users WHERE user = ?') return [users[params[0]] ? [{ user_auth: users[params[0]].user_auth }] : [], []];
      if (f === 'SELECT user, username, user_type, user_auth, roles FROM users WHERE user = ?') return [users[params[0]] ? [{ ...users[params[0]] }] : [], []];
      if (/^SELECT level FROM mcp_grant_levels WHERE grant_id = \?/.test(f)) return [(levels[params[0]] || []).map((level) => ({ level })), []];
      if (f === 'SELECT client_id FROM mcp_clients WHERE id = ?') return [[{ client_id: 'https://ai.example.test/oauth/client.json' }], []];
      if (/^INSERT INTO admin_audit_log/.test(f)) { d.audits.push({ tool: params[0], status: params[5], details: JSON.parse(params[10]) }); return [{ insertId: 1 }, []]; }
      if (/^INSERT INTO readonly_query_log/.test(f)) {
        if (d.logFails) throw d.logFails;
        const cols = f.match(/\(([^)]*)\) VALUES/)[1].split(',').map((x) => x.trim());
        d.logs.push(Object.fromEntries(cols.map((x, i) => [x, params[i]])));
        return [{ insertId: d.logs.length }, []];
      }
      // a connection's row is opened at `started` before the work and closed after (queryLog.begin): the recorder shows the row as it ends
      if (f === 'UPDATE readonly_query_log SET row_count = ?, duration_ms = ?, status = ?, error_text = ? WHERE id = ?') {
        Object.assign(d.logs[params[4] - 1], { row_count: params[0], duration_ms: params[1], status: params[2], error_text: params[3] });
        return [{ affectedRows: 1 }, []];
      }
      throw new Error(`unit: ${name}: unexpected SQL: ${f.slice(0, 120)}`);
    },
  };
  return d;
}

const mockPools = { db: {}, ro: {}, asked: [] };
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const which = (t) => (t && t.id === 2 ? 'B' : 'A');
  return Object.freeze({
    ...real,
    getDb: (t) => { real.tenantOf; if (!require('../lib/tenant').isTenant(t)) throw new TypeError('unit: getDb needs a registry tenant'); mockPools.asked.push(`getDb ${which(t)}`); return mockPools.db[which(t)]; },
    getRoDb: (t) => { if (!require('../lib/tenant').isTenant(t)) throw new TypeError('unit: getRoDb needs a registry tenant'); mockPools.asked.push(`getRoDb ${which(t)}`); return mockPools.ro[which(t)]; },
  });
});

const tenant = require('../lib/tenant');
const A = tenant.implicit();
const B = tenant._test({ add: { id: 2, slug: 'unit-two' } });
const roGrants = require('../lib/roGrants');
const readonlySql = require('../services/devTools/readonlySql');
const settingsRead = require('../services/devTools/settings');
const queryLog = require('../services/devTools/queryLog');
const mcpRoute = require('../routes/mcp');
const readonlyRoute = require('../routes/api.readonly');

const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0)); };

let upkeep;       // every reconcileSoon call: the two handles it was given
let errors;       // console.error lines
beforeEach(() => {
  mockPools.db = { A: rwDb('a'), B: rwDb('b') };
  mockPools.ro = { A: roPool('a'), B: roPool('b') };
  mockPools.asked.length = 0;
  upkeep = [];
  errors = [];
  jest.spyOn(roGrants, 'reconcileSoon').mockImplementation(async (db, roDb) => { upkeep.push({ db, roDb, before: roDb.taken }); return { skipped: 'unit' }; });
  jest.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.map(String).join(' ')); });
});
afterEach(() => { jest.restoreAllMocks(); });

/** A request as lib/auth.mcp.js leaves it for a connection of `t`. */
const grantReq = (t, { grantId = 31, userId = 7, headers = {} } = {}) => ({
  tenant: t, auth: { type: 'jwt', userId, username: 'staff.person', roles: ['staff'], mcpGrant: { id: grantId, clientId: 3, levels: ['read'] } },
  headers: { 'user-agent': 'unit-ai/1.0', ...headers }, socket: { remoteAddress: '203.0.113.20' }, ip: '203.0.113.20',
});

// ════════════════════════════════════════════════════════════════════════
describe('1. by hand — a connection calls the shared bodies', () => {
  test('grantSql: the statement runs on the tenant\'s read-only pool and the row names the connection, not a key', async () => {
    const out = await mcpRoute.grantSql(grantReq(A), { sql: 'SELECT COUNT(*) AS n FROM cases WHERE id > ?', params: [5] });
    expect(out).toEqual({ status: 200, body: { ok: true, rows: [{ n: 1 }], fields: [{ name: 'n', type: 8 }], rowCount: 1, truncated: false, durationMs: expect.any(Number) } });
    expect(mockPools.ro.A.sent).toEqual(['SELECT DATABASE() AS db, CURRENT_USER() AS user', 'USE `a_db`', ['SET SESSION MAX_EXECUTION_TIME = ?', [30000]], 'SELECT COUNT(*) AS n FROM cases WHERE id > 5']);
    expect([mockPools.ro.A.taken, mockPools.ro.A.released]).toEqual([1, 1]);
    await settle();
    // the row is written FIRST, at `started`, and closed with the outcome (queryLog.begin)
    expect(mockPools.db.A.statements).toEqual([queryLog.statementFor('grant_id', true), 'UPDATE readonly_query_log SET row_count = ?, duration_ms = ?, status = ?, error_text = ? WHERE id = ?']);
    expect(mockPools.db.A.logs).toEqual([{
      grant_id: 31, ip: '203.0.113.20', user_agent: 'unit-ai/1.0', sql_text: 'SELECT COUNT(*) AS n FROM cases WHERE id > ?', params_json: '[5]',
      row_count: 1, duration_ms: expect.any(Number), status: 'success', sensitive_key: 0, error_text: null,
    }]);
    expect(Object.keys(mockPools.db.A.logs[0])).not.toContain('api_key_id');
    expect(errors).toEqual([]);
  });

  test('who is calling comes from the gate\'s req.auth alone — never from an argument, and never for a request that is not a connection\'s', async () => {
    await mcpRoute.grantSql(grantReq(A, { grantId: 44, userId: 9 }), { sql: 'SELECT 1', caller: { apiKeyId: 5 }, grantId: 1, userId: 1 });
    await settle();
    expect(mockPools.db.A.logs.map((r) => [r.grant_id, r.api_key_id])).toEqual([[44, undefined]]);
    for (const auth of [{ keyId: 91, scopes: null }, { userId: 7 }, undefined]) {
      expect(() => mcpRoute.grantSql({ ...grantReq(A), auth }, { sql: 'SELECT 1' })).toThrow('mcp: not a connection\'s request');
      expect(() => mcpRoute.grantSettings({ ...grantReq(A), auth }, {})).toThrow('mcp: not a connection\'s request');
    }
    expect(mockPools.asked).toEqual(['getDb A', 'getRoDb A']);                 // the one good call; a refused one asks for nothing
    // a grant with no person behind it is refused by the writer's own rule, before anything runs
    await expect(readonlySql.run({ db: mockPools.db.A, roDb: () => mockPools.ro.A, caller: { grantId: 31 }, sensitive: false, client: {}, sql: 'SELECT 1' })).rejects.toMatchObject({ code: 'DEV_TOOLS_CALLER' });
    await expect(settingsRead.read({ db: mockPools.db.A, roDb: () => mockPools.ro.A, caller: { grantId: 31, apiKeyId: 5, userId: 7 }, client: {} })).rejects.toMatchObject({ code: 'DEV_TOOLS_CALLER' });
    expect(mockPools.ro.A.taken).toBe(1);
  });

  test.each([
    ['not said', undefined], ['false', false], ['the word yes', 'yes'], ['1', 1], ['an object', {}],
  ])('the sensitive tier: refused when sensitive is %s — a plain sentence, no scope named, the row says so', async (_n, sensitive) => {
    const out = await mcpRoute.grantSql(grantReq(A), { sensitive, sql: 'SELECT id FROM casey_chats' });
    expect(out).toEqual({ status: 403, body: { error: 'casey_chats is not readable on this connection', table: 'casey_chats' } });
    expect(JSON.stringify(out)).not.toMatch(/scope|session key|Session Keys/);
    expect(mockPools.asked).toEqual(['getDb A']);                              // no read-only pool for a refused statement
    expect(mockPools.ro.A.taken).toBe(0);
    await settle();
    expect(mockPools.db.A.logs).toEqual([expect.objectContaining({ grant_id: 31, status: 'rejected_sensitive_table', sensitive_key: 0 })]);
  });

  test('the sensitive tier: read with an explicit true, and the row records it', async () => {
    const out = await mcpRoute.grantSql(grantReq(A), { sensitive: true, sql: 'SELECT id FROM casey_chats' });
    expect(out.status).toBe(200);
    expect(mockPools.ro.A.sent[mockPools.ro.A.sent.length - 1]).toBe('SELECT id FROM casey_chats');
    await settle();
    expect(mockPools.db.A.logs).toEqual([expect.objectContaining({ grant_id: 31, status: 'success', sensitive_key: 1 })]);
  });

  test.each([[true], [false]])('the secret tier refuses a connection whatever it was handed (sensitive %s)', async (sensitive) => {
    for (const table of require('../lib/sqlGuard').SECRET_TABLES) {
      const out = await mcpRoute.grantSql(grantReq(A), { sensitive, sql: `SELECT * FROM ${table}` });
      expect([table, out.status, out.body.error]).toEqual([table, 400, `${table} is not readable through this endpoint (use the SU db console)`]);
    }
    expect(mockPools.ro.A.taken).toBe(0);
  });

  test('every refusal a session key gets, a connection gets — and each is a row of the connection\'s', async () => {
    const cases = [
      [{ sql: '' }, 400, 'rejected_empty'], [{ sql: 'SELECT ?? FROM cases', params: ['id'] }, 400, 'rejected_unsafe_form'],
      [{ sql: 'UPDATE cases SET a = 1' }, 400, 'rejected_not_readonly'], [{ sql: "SELECT 1 INTO OUTFILE '/tmp/x'" }, 400, 'rejected_file_exfil'],
      [{ sql: 'SELECT /*!50000 1 */ 2' }, 400, 'rejected_unsafe_form'],
    ];
    for (const [body, status] of cases) expect([body.sql, (await mcpRoute.grantSql(grantReq(A), body)).status]).toEqual([body.sql, status]);
    await settle();
    expect(mockPools.db.A.logs.map((r) => [r.grant_id, r.status])).toEqual(cases.map(([, , s]) => [31, s]));
    expect(mockPools.ro.A.taken).toBe(0);
  });

  // ── tenancy condition 2: the upkeep and the fresh rights, for BOTH callers ──
  const CALLERS = {
    'a connection': (t) => mcpRoute.grantSql(grantReq(t), { sql: 'SELECT 1' }),
    'a session key': (t) => readonlySql.run({ db: mockPools.db[t === B ? 'B' : 'A'], roDb: () => require('../lib/tenantDb').getRoDb(t), caller: { apiKeyId: 91 }, sensitive: false, client: { ip: '203.0.113.9', userAgent: 'unit-key/1.0' }, sql: 'SELECT 1' }),
  };
  test.each(Object.keys(CALLERS))('for %s: the read-only account is brought up to date first, on this tenant\'s two handles, and the connection takes its rights fresh before the statement', async (who) => {
    for (const [t, k] of [[A, 'A'], [B, 'B']]) {
      upkeep.length = 0;
      const out = await CALLERS[who](t);
      expect(out.status).toBe(200);
      expect(upkeep).toHaveLength(1);
      expect([upkeep[0].db === mockPools.db[k], upkeep[0].roDb === mockPools.ro[k], upkeep[0].before]).toEqual([true, true, 0]);   // before any connection was taken
      const sent = mockPools.ro[k].sent.map((x) => (Array.isArray(x) ? x[0] : x));
      expect(sent).toEqual(['SELECT DATABASE() AS db, CURRENT_USER() AS user', `USE \`${k.toLowerCase()}_db\``, 'SET SESSION MAX_EXECUTION_TIME = ?', 'SELECT 1']);
    }
    // and nothing of the other tenant's was asked for either call
    expect(mockPools.ro.A.taken).toBe(1);
    expect(mockPools.ro.B.taken).toBe(1);
  });

  test.each(Object.keys(CALLERS))('for %s: rights that cannot be refreshed fail the call — the statement is not sent', async (who) => {
    jest.spyOn(roGrants, 'freshRights').mockRejectedValue(Object.assign(new Error("Access denied for user 'x_ro'@'%' to database 'a_db'"), { code: 'ER_DBACCESS_DENIED_ERROR', errno: 1044 }));
    const out = await CALLERS[who](A);
    expect(out).toEqual({ status: 400, body: { error: "Access denied to database 'a_db'", code: 'ER_DBACCESS_DENIED_ERROR' } });
    expect(mockPools.ro.A.sent).toEqual([]);
    expect(mockPools.ro.A.released).toBe(1);
  });

  // ── the log row before the table's migration ──
  test('for a session key: a log row the table refuses does not withhold the answer — one console line, as it always got', async () => {
    mockPools.db.A.logFails = Object.assign(new Error("Unknown column 'grant_id' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' });
    const out = await CALLERS['a session key'](A);
    expect(out.status).toBe(200);
    expect(out.body.rows).toEqual([{ n: 1 }]);
    await settle();
    expect(errors).toEqual(["[api.readonly] query-log insert failed: Unknown column 'grant_id' in 'field list'"]);
    expect(mockPools.db.A.logs).toEqual([]);
  });

  test('for a connection: a log row the table refuses means the statement is NOT RUN — 503, no pool asked for, no upkeep, one console line', async () => {
    mockPools.db.A.logFails = Object.assign(new Error("Unknown column 'grant_id' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' });
    const out = await CALLERS['a connection'](A);
    expect(out).toEqual({ status: 503, body: { error: 'This call could not be logged, so it was not run. Try again; if it keeps failing, tell IT.', code: 'NOT_LOGGED' } });
    expect([mockPools.ro.A.taken, mockPools.ro.A.sent, upkeep, mockPools.asked]).toEqual([0, [], [], ['getDb A']]);
    const set = await mcpRoute.grantSettings(grantReq(A), {});
    expect(set).toEqual(out);
    expect([mockPools.ro.A.taken, mockPools.ro.A.sent]).toEqual([0, []]);
    await settle();
    expect(errors).toEqual(Array(2).fill("[api.readonly] query-log insert failed: Unknown column 'grant_id' in 'field list'"));
    expect(mockPools.db.A.logs).toEqual([]);
    // an INSERT that reports no row id is no row either
    mockPools.db.A.logFails = null;
    const real = mockPools.db.A.query;
    mockPools.db.A.query = async (sql, p) => (/^INSERT INTO readonly_query_log/.test(String(sql)) ? [{ insertId: 0 }, []] : real(sql, p));
    expect((await CALLERS['a connection'](A)).status).toBe(503);
    expect(mockPools.ro.A.taken).toBe(0);
  });

  test('for a connection: the row is opened BEFORE the pool is asked for, and a row that cannot be CLOSED still answers (it stays at started)', async () => {
    const order = [];
    const real = mockPools.db.A.query;
    mockPools.db.A.query = async (sql, p) => {
      const f = flat(sql);
      order.push(/^INSERT INTO readonly_query_log/.test(f) ? 'open' : /^UPDATE readonly_query_log/.test(f) ? 'close' : f);
      if (/^UPDATE readonly_query_log/.test(f)) throw new Error('unit: the close was lost');
      return real(sql, p);
    };
    const realGet = mockPools.ro.A.getConnection;
    mockPools.ro.A.getConnection = async () => { order.push('pool'); return realGet(); };
    const out = await CALLERS['a connection'](A);
    expect([out.status, out.body.rows]).toEqual([200, [{ n: 1 }]]);
    expect(order).toEqual(['open', 'pool', 'close']);
    expect(mockPools.db.A.logs).toEqual([expect.objectContaining({ grant_id: 31, status: 'started', sql_text: 'SELECT 1', row_count: null })]);
    expect(errors).toEqual(['[api.readonly] query-log insert failed: unit: the close was lost']);
  });

  test('the engine\'s own refusal reaches a connection without the account\'s name; the row keeps the original', async () => {
    mockPools.ro.A.fail = Object.assign(new Error("SELECT command denied to user 'a_ro'@'10.0.0.9' for table `a_db`.`brand_new`"), { code: 'ER_TABLEACCESS_DENIED_ERROR', errno: 1142 });
    const out = await mcpRoute.grantSql(grantReq(A), { sql: 'SELECT * FROM brand_new' });
    expect(out).toEqual({ status: 400, body: { error: 'SELECT command denied for table `a_db`.`brand_new` — a table created in the last minute becomes readable shortly; a withheld table never does', code: 'ER_TABLEACCESS_DENIED_ERROR' } });
    await settle();
    expect(mockPools.db.A.logs[0]).toMatchObject({ grant_id: 31, status: 'error', error_text: "SELECT command denied to user 'a_ro'@'10.0.0.9' for table `a_db`.`brand_new`" });
    expect(mockPools.ro.A.released).toBe(1);
  });

  test('the row cap and the time limit are the route\'s, for a connection too', async () => {
    mockPools.ro.A.result = [Array.from({ length: 7 }, (_, i) => ({ id: i })), [{ name: 'id', columnType: 3 }]];
    const out = await mcpRoute.grantSql(grantReq(A), { sql: 'SELECT id FROM cases', maxRows: 3, timeoutMs: 999999 });
    expect([out.body.rows.length, out.body.rowCount, out.body.truncated]).toEqual([3, 7, true]);
    expect(mockPools.ro.A.sent).toContainEqual(['SET SESSION MAX_EXECUTION_TIME = ?', [readonlySql.HARD_MAX_TIMEOUT]]);
    await settle();
    expect(mockPools.db.A.logs[0].row_count).toBe(7);
  });

  test('the answer is DATA: nothing is written by these functions, an ordinary body is plain JSON, and a value JSON refuses comes back as it is — for the caller\'s own try', async () => {
    const plain = await mcpRoute.grantSql(grantReq(A), { sql: 'SELECT 1' });
    expect(JSON.parse(JSON.stringify(plain))).toEqual(plain);
    expect(Object.keys(plain)).toEqual(['status', 'body']);
    const set = await mcpRoute.grantSettings(grantReq(A), {});
    expect(JSON.parse(JSON.stringify(set))).toEqual(set);
    // a pool can hand back what JSON cannot hold: the function neither throws nor hides it — the row says success, and writing it is the caller's
    mockPools.ro.A.result = [[{ n: 10n }], [{ name: 'n', columnType: 8 }]];
    const big = await mcpRoute.grantSql(grantReq(A), { sql: 'SELECT 2' });
    expect([big.status, big.body.rows]).toEqual([200, [{ n: 10n }]]);
    expect(() => JSON.stringify(big.body)).toThrow('Do not know how to serialize a BigInt');
    mockPools.ro.A.result = [[{ key: 'unit_free', value: 10n, is_secret: 0, is_editable: 1, updated_at: 'u' }], []];
    const bigSet = await mcpRoute.grantSettings(grantReq(A), {});
    expect([bigSet.status, bigSet.body.settings[0].value]).toEqual([200, 10n]);
    await settle();
    expect(mockPools.db.A.logs.map((r) => r.status)).toEqual(['success', 'success', 'success', 'success']);
    expect([mockPools.ro.A.taken, mockPools.ro.A.released]).toEqual([4, 4]);
  });

  test('the address logged for a connection is the front-door-aware one the call log uses', async () => {
    const { getClientIp } = require('../lib/rateLimiter');
    const req = grantReq(A, { headers: { 'x-forwarded-for': '198.51.100.77, 203.0.113.1' } });
    await mcpRoute.grantSql(req, { sql: 'SELECT 1' });
    await settle();
    expect(mockPools.db.A.logs[0].ip).toBe(getClientIp(req) || null);
  });

  // ── tenancy condition 4: the settings read ──
  test('grantSettings: the ONE settings statement, on the tenant\'s read-only pool, secrets blanked in SQL and withheld by the registry; the row names the connection', async () => {
    mockPools.ro.B.result = [[
      { key: 'firm_timezone', value: 'America/Chicago', is_secret: 0, is_editable: 1, updated_at: 'u' },
      { key: 'quo_api_key', value: 'arrived-anyway', is_secret: 0, is_editable: 1, updated_at: 'u' },
      { key: 'unit_flagged', value: 'arrived-anyway', is_secret: 1, is_editable: 1, updated_at: 'u' },
      { key: 'clio_login_code', value: '000000', is_secret: 0, is_editable: 1, updated_at: 'u' },
      { key: 'unit_free', value: 'shown', is_secret: 0, is_editable: 1, updated_at: 'u' },
    ], []];
    const out = await mcpRoute.grantSettings(grantReq(B), { sensitive: true });
    expect(out.status).toBe(200);
    expect(out.body.settings.map((s) => s.key)).toEqual(['firm_timezone', 'unit_free']);
    expect(JSON.stringify(out.body)).not.toMatch(/arrived-anyway|000000/);
    expect(mockPools.ro.B.sent).toEqual([['SET SESSION MAX_EXECUTION_TIME = ?', [30000]], settingsRead.SETTINGS_SQL]);
    expect(settingsRead.SETTINGS_SQL).toBe('SELECT `key`, IF(is_secret = 0, `value`, NULL) AS `value`, is_secret, is_editable, updated_at FROM app_settings ORDER BY `key`');
    expect([mockPools.ro.B.released, mockPools.ro.A.taken]).toEqual([1, 0]);
    await settle();
    expect(mockPools.db.B.logs).toEqual([expect.objectContaining({ grant_id: 31, sql_text: 'GET /api/readonly/settings', row_count: 2, status: 'success', sensitive_key: 1 })]);
    expect(mockPools.db.A.statements).toEqual([]);
  });

  test('grantSettings: a read that fails is a 500 with a fixed sentence and a row; the pool is given back', async () => {
    mockPools.ro.A.fail = new Error('unit: the engine said something with a name in it');
    const out = await mcpRoute.grantSettings(grantReq(A));
    expect(out).toEqual({ status: 500, body: { error: 'settings read failed' } });
    expect(mockPools.ro.A.released).toBe(1);
    await settle();
    expect(mockPools.db.A.logs).toEqual([expect.objectContaining({ grant_id: 31, status: 'error', sensitive_key: 0, error_text: 'unit: the engine said something with a name in it' })]);
  });

  test('poolsOf: the request\'s own tenant\'s two handles — the read-only one only when it is asked for', () => {
    const p = readonlyRoute.poolsOf({ tenant: B });
    expect(p.db).toBe(mockPools.db.B);
    expect(mockPools.asked).toEqual(['getDb B']);
    expect(p.roDb()).toBe(mockPools.ro.B);
    expect(mockPools.asked).toEqual(['getDb B', 'getRoDb B']);
    expect(Object.keys(p)).toEqual(['db', 'roDb']);
    for (const bad of [undefined, null, { id: 2, slug: 'unit-two' }]) expect(() => readonlyRoute.poolsOf({ tenant: bad })).toThrow(TypeError);   // a look-alike is not a tenant
  });
});

// ════════════════════════════════════════════════════════════════════════
describe('2. the chain — two tenants by host, the real gate, a probe route', () => {
  const HOST_A = 'app.a.example.test';
  const HOST_A2 = 'desk.a.example.test';
  const HOST_B = 'app.b.example.test';
  const TOK = { a: made('A'), aOtherHost: made('C'), aClaimsB: made('D'), b: made('B') };
  const CLIENT = 'https://ai.example.test/oauth/client.json';
  const USERS = { 7: { user: 7, username: 'staff.person', user_type: 1, user_auth: 'authorized', roles: 'staff' } };
  const grant = (id, host) => ({ id, user_id: 7, mcp_client_id: 3, resource: `https://${host}/mcp`, host, jwt_version: 1, revoked_at: null, client_url: CLIENT, client_name: 'Example AI' });
  const KEY_PATH = { error: 'Readonly API key required (X-Readonly-Api-Key header)' };
  let server; let port;

  beforeEach(async () => {
    // A's database: a good connection, one made on A's other host, and a row whose stored host is B's (it should not exist — and must not work)
    mockPools.db.A = rwDb('a', {
      tokens: { [sha(TOK.a)]: { grant_id: 31, expired: 0 }, [sha(TOK.aOtherHost)]: { grant_id: 32, expired: 0 }, [sha(TOK.aClaimsB)]: { grant_id: 33, expired: 0 } },
      grants: { 31: grant(31, HOST_A), 32: grant(32, HOST_A2), 33: grant(33, HOST_B) }, users: USERS, levels: { 31: ['read'], 32: ['read'], 33: ['read'] },
    });
    // B's database: a connection that is in every respect good, on B's own host
    mockPools.db.B = rwDb('b', { tokens: { [sha(TOK.b)]: { grant_id: 41, expired: 0 } }, grants: { 41: grant(41, HOST_B) }, users: USERS, levels: { 41: ['read'] } });
    const publicHosts = require('../lib/publicHosts');
    publicHosts._test({ db: null, resetCache: true });
    publicHosts._test({ rows: [{ id: 1, hostname: HOST_A, role: 'app' }, { id: 2, hostname: HOST_A2, role: 'app' }] });
    publicHosts._test({ tenant: B, rows: [{ id: 3, hostname: HOST_B, role: 'app' }] });
    const { mcpAuth } = require('../lib/auth.mcp');
    const tenantDb = require('../lib/tenantDb');
    const app = express();
    app.use(express.json());
    // the entry, as server.js makes it: the host names the tenant, the tenant names the handle, the request runs as it
    app.use((req, res, next) => {
      const t = { [HOST_A]: A, [HOST_A2]: A, [HOST_B]: B }[String(req.headers.host)];
      if (!t) return res.status(404).end();
      req.tenant = t;
      req.db = tenantDb.getDb(t);
      mockPools.asked.length = 0;                            // what the ROUTE asks for is what is counted
      return tenant.run(t, next);
    });
    const sqlProbe = async (req, res) => { const out = await mcpRoute.grantSql(req, req.body); res.status(out.status).json(out.body); };
    app.post('/__probe/sql', mcpAuth, sqlProbe);
    app.get('/__probe/settings', mcpAuth, async (req, res) => { const out = await mcpRoute.grantSettings(req, {}); res.status(out.status).json(out.body); });
    // NOT the gate: what the gate would leave on the request for connection 41, for the one case the gate cannot reach today (below)
    app.post('/__standin/sql', (req, _res, next) => { req.auth = { type: 'jwt', userId: 7, username: 'staff.person', mcpGrant: { id: 41, clientId: 3, levels: ['read'] } }; next(); }, sqlProbe);
    app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    port = server.address().port;
  });
  afterEach(async () => { await new Promise((r) => server.close(r)); });

  function send(method, urlPath, { host, bearer, body } = {}) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? '' : JSON.stringify(body);
      const timer = setTimeout(() => reject(new Error('unit: no answer in 5 s')), 5000);
      const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: { host, 'content-type': 'application/json', 'user-agent': 'unit-ai/1.0', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) } }, (res) => {
        let b = ''; res.on('data', (c) => { b += c; });
        res.on('end', () => { clearTimeout(timer); let json = null; try { json = JSON.parse(b); } catch (_) { /* not JSON */ } resolve({ status: res.statusCode, json }); });
      });
      req.on('error', (e) => { clearTimeout(timer); reject(e); });
      req.end(data);
    });
  }
  const untouched = (k) => [mockPools.ro[k].taken, mockPools.ro[k].sent, mockPools.db[k].logs];
  const BOTH = [['POST', '/__probe/sql', { sql: 'SELECT 1' }], ['GET', '/__probe/settings', undefined]];

  test('through the real gate: a connection on its own host reads its tenant\'s read-only pool and logs to its tenant\'s database — nothing of the other tenant\'s', async () => {
    const r = await send('POST', '/__probe/sql', { host: HOST_A, bearer: TOK.a, body: { sql: 'SELECT COUNT(*) AS n FROM cases' } });
    expect([r.status, r.json && r.json.rows]).toEqual([200, [{ n: 1 }]]);
    await settle();
    expect(mockPools.asked).toEqual(['getDb A', 'getRoDb A']);
    expect(mockPools.ro.A.sent[mockPools.ro.A.sent.length - 1]).toBe('SELECT COUNT(*) AS n FROM cases');
    expect(mockPools.db.A.logs).toEqual([expect.objectContaining({ grant_id: 31, status: 'success', sql_text: 'SELECT COUNT(*) AS n FROM cases' })]);
    expect(upkeep.map((u) => [u.db === mockPools.db.A, u.roDb === mockPools.ro.A])).toEqual([[true, true]]);
    const s = await send('GET', '/__probe/settings', { host: HOST_A, bearer: TOK.a });
    expect(s.status).toBe(200);
    await settle();
    expect(mockPools.asked).toEqual(['getDb A', 'getRoDb A']);
    expect(mockPools.db.A.logs.map((l) => l.grant_id)).toEqual([31, 31]);
    expect(untouched('B')).toEqual([0, [], []]);
    expect(mockPools.db.B.statements).toEqual([]);                             // B's database was never asked anything
  });

  test.each([
    ['a connection presented on a host other than the one it was made on', TOK.aOtherHost, 'host_mismatch'],
    ['a row whose stored host is another tenant\'s', TOK.aClaimsB, 'host_mismatch'],
    ['another tenant\'s token (this tenant\'s database has never heard of it)', TOK.b, 'token_unknown'],
  ])('refused by the gate BEFORE any pool is asked for — %s', async (_n, bearer, reason) => {
    for (const [method, urlPath, body] of BOTH) {
      const r = await send(method, urlPath, { host: HOST_A, bearer, body });
      expect([r.status, r.json]).toEqual([401, { error: 'This connection is not valid here. Connect again.' }]);
    }
    await settle();
    expect(mockPools.asked).toEqual([]);                                       // neither handle, of either tenant
    expect(upkeep).toEqual([]);
    expect(untouched('A')).toEqual([0, [], []]);
    expect(untouched('B')).toEqual([0, [], []]);
    expect(mockPools.db.A.audits.map((a) => a.details.reason)).toEqual([reason, reason]);
    expect(mockPools.db.B.statements).toEqual([]);                             // the other tenant's database was not even read
  });

  test('on a second tenant\'s host the gate answers NO connection today — even that tenant\'s own good one — and asks for no pool', async () => {
    // lib/auth.mcp.js believes a host through routes/mcpOauth appHostOf → lib/frontDoor kindOfHost, which
    // knows the first tenant's names only: any other host is "not an app host" and the request goes to the
    // session-key path. Closed, not open. A slice that offers the connector to a second tenant changes this
    // test on purpose.
    for (const bearer of [TOK.b, TOK.a, TOK.aClaimsB]) {
      for (const [method, urlPath, body] of BOTH) {
        const r = await send(method, urlPath, { host: HOST_B, bearer, body });
        expect([r.status, r.json]).toEqual([401, KEY_PATH]);
      }
    }
    await settle();
    expect(mockPools.asked).toEqual([]);
    expect(upkeep).toEqual([]);
    expect(untouched('A')).toEqual([0, [], []]);
    expect(untouched('B')).toEqual([0, [], []]);
    expect(mockPools.db.A.statements).toEqual([]);
    // the mode is read and the session-key path records its refusal; no token or connection table is read
    expect([...new Set(mockPools.db.B.statements)].sort()).toEqual([
      'INSERT INTO admin_audit_log (tool, user_id, username, route, method, status, error_message, duration_ms, ip_address, user_agent, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)',
    ]);
    expect(mockPools.db.B.statements.filter((x) => /mcp_tokens|mcp_grants/.test(x))).toEqual([]);
  });

  test('the second tenant\'s chain, behind a stand-in for the gate: its host → its read-only pool, its log, its upkeep — nothing of the first tenant\'s', async () => {
    const r = await send('POST', '/__standin/sql', { host: HOST_B, body: { sql: 'SELECT COUNT(*) AS n FROM cases' } });
    expect([r.status, r.json && r.json.rows]).toEqual([200, [{ n: 1 }]]);
    await settle();
    expect(mockPools.asked).toEqual(['getDb B', 'getRoDb B']);
    expect(mockPools.ro.B.sent).toEqual(['SELECT DATABASE() AS db, CURRENT_USER() AS user', 'USE `b_db`', ['SET SESSION MAX_EXECUTION_TIME = ?', [30000]], 'SELECT COUNT(*) AS n FROM cases']);
    expect(mockPools.db.B.logs).toEqual([expect.objectContaining({ grant_id: 41, status: 'success' })]);
    expect(upkeep.map((u) => [u.db === mockPools.db.B, u.roDb === mockPools.ro.B])).toEqual([[true, true]]);
    expect(untouched('A')).toEqual([0, [], []]);
    expect(mockPools.db.A.statements).toEqual([]);
    // the same request on the first tenant's host goes to the first tenant's — the host decides, nothing in the request does
    const a = await send('POST', '/__standin/sql', { host: HOST_A, body: { sql: 'SELECT 2' } });
    expect(a.status).toBe(200);
    await settle();
    expect(mockPools.asked).toEqual(['getDb A', 'getRoDb A']);
    expect(mockPools.db.A.logs.map((l) => l.sql_text)).toEqual(['SELECT 2']);
    expect(mockPools.db.B.logs).toHaveLength(1);
  });
});

// ════════════════════════════════════════════════════════════════════════
describe('3. sweeps', () => {
  function walk(dir) {
    const out = [];
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) out.push(...walk(rel));
      else if (e.name.endsWith('.js')) out.push(rel);
    }
    return out.sort();
  }
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  /** Source without block comments and whole-line `//` comments. */
  const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  const SERVER = [...['lib', 'routes', 'services', 'startup'].flatMap(walk), 'server.js'].sort();
  const DEV_TOOLS = ['services/devTools/queryLog.js', 'services/devTools/readonlySql.js', 'services/devTools/scratch.js', 'services/devTools/settings.js'];

  test('nothing under services/mcp/ names the grant callers, the pools or the shared bodies: a tool is handed functions, by routes/mcp.js', () => {
    const files = walk('services/mcp');
    expect(files.length).toBeGreaterThan(1);
    for (const f of files) {
      expect([f, /grantSql|grantSettings|poolsOf|devTools\/readonlySql|devTools\/settings|getRoDb/.test(read(f))]).toEqual([f, false]);
    }
    // inside routes/mcp.js each is defined, exported, and called in ONE place — devCalls, with the sensitive tier written there
    const mcp = code(read('routes/mcp.js'));
    expect(mcp.match(/\bgrantSql\b/g)).toHaveLength(4);                // defined, called once, and the export line names it twice
    expect(mcp.match(/\bgrantSettings\b/g)).toHaveLength(4);
    expect(mcp).toContain('sql: (a = {}) => grantSql(req, { sensitive: true, sql: a.sql, params: a.params, maxRows: a.maxRows, timeoutMs: a.timeoutMs }),');
    expect(mcp).toContain('settings: () => grantSettings(req, { sensitive: true }),');
    // and devCalls is handed to a tool only while the gate found the level live on this request
    expect(mcp.match(/\bdevCalls\(/g)).toHaveLength(2);
    expect(mcp).toContain("...(levels.includes('dev') ? { dev: devCalls(req) } : {}),");
    expect(mcp).toMatch(/module\.exports\.grantSql = grantSql;/);
    expect(mcp).toMatch(/module\.exports\.grantSettings = grantSettings;/);
    // who else in the server names them: nobody
    expect(SERVER.filter((f) => f !== 'routes/mcp.js' && /\bgrantSql\b|\bgrantSettings\b/.test(code(read(f))))).toEqual([]);
  });

  test('the shared bodies are called from exactly these files', () => {
    const callers = (re) => SERVER.filter((f) => re.test(code(read(f))));
    expect(callers(/readonlySql\.run\(/)).toEqual(['routes/api.readonly.js', 'routes/mcp.js']);
    expect(callers(/settingsRead\.read\(/)).toEqual(['routes/api.readonly.js', 'routes/mcp.js']);
    expect(callers(/\bpoolsOf\(/)).toEqual(['routes/mcp.js']);
  });

  test('a connection\'s pools come from poolsOf(req) and from nowhere else in routes/mcp.js', () => {
    const mcp = code(read('routes/mcp.js'));
    expect(mcp.match(/\.\.\.require\('\.\/api\.readonly'\)\.poolsOf\(req\), caller, sensitive: sensitive === true, client: grantClient\(req\)/g)).toHaveLength(2);
    expect(mcp).not.toMatch(/tenantDb|getRoDb|startup\//);
    expect(mcp).toMatch(/return \{ grantId: grant\.id, userId: req\.auth\.userId \};/);
  });

  test('the read-only pool: asked for in one file, and what is done on it is the shared bodies\'', () => {
    expect(SERVER.filter((f) => f !== 'lib/tenantDb.js' && /\bgetRoDb\(/.test(read(f)))).toEqual(['routes/api.readonly.js', 'startup/init.js']);   // boot opens the pools and runs the upkeep; requests ask in one file
    const sql = read('services/devTools/readonlySql.js');
    // the upkeep, then the connection, then its rights taken fresh on the very next line, then the time limit, then the checked text
    expect(sql).toContain([
      '    const pool = roDb();',
      '    // A table a migration just added is granted first (lib/roGrants.js: at most once a minute, bounded, never rejects).',
      "    await require('../../lib/roGrants').reconcileSoon(db, pool);",
      '    conn = await pool.getConnection();',
      "    await require('../../lib/roGrants').freshRights(conn);   // the rights the account has now, not when the connection was opened",
      "    await conn.query('SET SESSION MAX_EXECUTION_TIME = ?', [timeout]);",
      '    const [rows, fields] = await conn.query(text);   // the checked text, no values',
    ].join('\n'));
    expect(code(sql).match(/getConnection\(\)/g)).toHaveLength(1);
    expect(code(sql).match(/conn\.query\(/g)).toHaveLength(2);
  });

  test('the settings statement exists once in the server, secrets blanked in SQL, and no withheld table is read by a shared body', () => {
    const TEXT = "'SELECT `key`, IF(is_secret = 0, `value`, NULL) AS `value`, is_secret, is_editable, updated_at ' +\n  'FROM app_settings ORDER BY `key`'";
    expect(read('services/devTools/settings.js')).toContain(`const SETTINGS_SQL =\n  ${TEXT};`);
    expect(SERVER.filter((f) => /IF\(is_secret = 0, `value`, NULL\) AS `value`, is_secret, is_editable, updated_at/.test(read(f)))).toEqual(['services/devTools/settings.js']);
    expect(code(read('services/devTools/settings.js')).match(/conn\.query\(/g)).toHaveLength(2);   // the time limit and the one statement
    expect(roGrants.TEXT_CHECK_ONLY).toEqual(['app_settings']);
    for (const f of [...DEV_TOOLS, 'routes/api.readonly.js', 'routes/mcp.js']) {
      for (const t of roGrants.WITHHELD) expect([f, t, new RegExp(`\\b(?:FROM|JOIN)\\s+\`?${t}\\b`, 'i').test(read(f))]).toEqual([f, t, false]);
    }
  });

  test('the sensitive flag is decided at the edge: keyAllows in the route, an explicit true in routes/mcp.js', () => {
    const route = code(read('routes/api.readonly.js'));
    expect(route.match(/caller: callerOf\(req\), sensitive: holdsSensitive\(req\), client: clientOf\(req\)/g)).toHaveLength(2);
    expect(route).toMatch(/const holdsSensitive = \(req\) => keyAllows\(req\.auth, SENSITIVE_SCOPE\);/);
    expect(readonlySql.SENSITIVE_SCOPE).toBe('sql.ro.sensitive');
    expect(code(read('services/devTools/readonlySql.js'))).toMatch(/const maySensitive = sensitive === true;/);
    expect(code(read('services/devTools/settings.js'))).toMatch(/sensitive: sensitive === true \}/);
  });
});
