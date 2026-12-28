// tests/mcpDevTools.test.js
//
/**
 * MCP OAuth P1c-3a — the developer level's tools, through the REAL /mcp route
 * and the REAL gate (lib/auth.mcp.js → services/mcpOauthTokens.resolveAccess),
 * on a scripted database and a scripted read-only pool.
 *
 * THE LEVEL IS OFFERED (P1c-3b: lib/mcpLevels.js lists `dev`), and every block
 * but the first runs with that module AS IT IS. The first takes the level OFF
 * the list by replacing lib/mcpLevels.isShipped inside jest's module registry
 * (jest.spyOn) — the only way there is: the module has no setter and reads no
 * setting or environment (tests/mcpDevLevel.test.js pins that) — and shows
 * what a later edit to that one line would leave: the tools do not exist for
 * any connection — not in tools/list, not in whoami, and a call by name is
 * answered exactly like a tool that was never built.
 *
 * WHAT IS LOCKED, with the level shipped
 *   - the tools open only while the gate found the level LIVE on that request:
 *     the level's row live, AND the person may hold it now — both read on
 *     every call, so a role taken away closes the next call;
 *   - closed, a tool is hidden from tools/list AND refused on tools/call; the
 *     refusal says what to do next in plain words and names no internals; the
 *     mcp_call_log row keeps the state;
 *   - readonly_sql runs with the sensitive tier (written by routes/mcp.js,
 *     never by an argument), the secret tier stays refused; the caller in the
 *     readonly_query_log row is the connection, whatever the arguments say;
 *   - the order: mcp_call_log row → readonly_query_log row → the pool →
 *     both rows closed. A readonly_query_log row that cannot be written means
 *     nothing runs: no pool, nothing stored, nothing handed over;
 *   - an answer JSON cannot hold is an error to the caller, never a hang;
 *   - settings_read, scratch_get / put / delete, the two review reads.
 *
 * Nothing here opens a database (on a dev machine 127.0.0.1:3306 is
 * production): the engine is tests/mcpDevLevel.mysql.test.js. Every host,
 * name, id and token is made up; tokens are built at run time.
 *
 * Run: npx jest tests/mcpDevTools.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mcp-dev-tools-test-secret';

jest.setTimeout(30000);

const http = require('http');
const crypto = require('crypto');
const express = require('express');

const APP = 'app.example.test';
const CLIENT = 'https://ai.example.test/oauth/client.json';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const made = (ch) => `ycoa_${ch.repeat(22)}`;   // the shape of a connection token; never a real one
const TOK = { su: made('A'), staff: made('B'), lapsed: made('C'), removed: made('D'), never: made('E') };
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

const DEV_TOOLS = ['readonly_sql', 'settings_read', 'scratch_get', 'scratch_put', 'scratch_delete', 'casey_review_list', 'casey_review_chat'];
const READ_TOOLS = ['whoami', 'lookup_routes', 'read_source', 'search_docs', 'api_get', 'sql_read',
  'task_create', 'task_list', 'task_get', 'task_update', 'task_complete', 'task_reopen', 'task_delete', 'alert_it'];   // P1d: what a read connection may do; email_send only while it is set up (not here)
const NOT_LOGGED = 'This call could not be logged, so it was not run. Try again; if it keeps failing, tell IT.';

const SQL = {
  settings: 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)',
  token: "SELECT grant_id, (expires_at <= UTC_TIMESTAMP()) AS expired FROM mcp_tokens WHERE token_hash = ? AND kind = 'access'",
  grant: 'SELECT g.id, g.user_id, g.mcp_client_id, g.resource, g.host, g.jwt_version, g.revoked_at, c.client_id AS client_url, c.client_name FROM mcp_grants g JOIN mcp_clients c ON c.id = g.mcp_client_id WHERE g.id = ?',
  userAuth: 'SELECT user_auth FROM users WHERE user = ?',
  user: 'SELECT user, username, user_type, user_auth, roles FROM users WHERE user = ?',
  levels: "SELECT level FROM mcp_grant_levels WHERE grant_id = ? AND removed_at IS NULL AND (expires_at > UTC_TIMESTAMP() OR (expires_at IS NULL AND level <> 'dev')) ORDER BY id",
  devUser: 'SELECT user_auth, roles, user_type FROM users WHERE user = ?',
  devRow: "SELECT removed_at, (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS live FROM mcp_grant_levels WHERE grant_id = ? AND level = 'dev'",
  rqlClose: 'UPDATE readonly_query_log SET row_count = ?, duration_ms = ?, status = ?, error_text = ? WHERE id = ?',
};

describe('the developer level\'s tools, through /mcp', () => {
  let server; let port; let db; let ro; let order; let levelsMod; let chats;

  /** The level rows of a grant as the table would hold them: { level: { removed, live } }. scopeOf's answer is derived. */
  function makeDb() {
    const grant = (id, user) => ({ id, user_id: user, mcp_client_id: 3, resource: `https://${APP}/mcp`, host: APP, jwt_version: 1, revoked_at: null, client_url: CLIENT, client_name: 'Example AI' });
    const d = {
      statements: [], calls: [], logs: [], scratch: [], audits: [], rqlFail: null, callLogFail: false, devReadFail: false,
      users: {
        6: { user: 6, username: 'root.person', user_type: 1, user_auth: 'authorized', roles: 'it,admin,staff,su' },
        7: { user: 7, username: 'staff.person', user_type: 1, user_auth: 'authorized', roles: 'staff' },
      },
      tokens: { [sha(TOK.su)]: { grant_id: 41, expired: 0 }, [sha(TOK.staff)]: { grant_id: 42, expired: 0 }, [sha(TOK.lapsed)]: { grant_id: 43, expired: 0 }, [sha(TOK.removed)]: { grant_id: 44, expired: 0 }, [sha(TOK.never)]: { grant_id: 45, expired: 0 } },
      grants: { 41: grant(41, 6), 42: grant(42, 7), 43: grant(43, 6), 44: grant(44, 6), 45: grant(45, 6) },
      rows: {
        41: { read: { removed: false, live: true }, dev: { removed: false, live: true } },
        42: { read: { removed: false, live: true }, dev: { removed: false, live: true } },   // a dev row on a person who may not hold it
        43: { read: { removed: false, live: true }, dev: { removed: false, live: false } },  // run out
        44: { read: { removed: false, live: true }, dev: { removed: true, live: true } },    // narrowed away
        45: { read: { removed: false, live: true } },                                         // never ticked
      },
      async query(sql, params = []) {
        const f = flat(sql);
        d.statements.push(f);
        if (f === SQL.settings) return [[{ key: 'mcp_oauth_enabled', value: '1' }].filter((r) => params[0].includes(r.key)), []];
        if (f === SQL.token) return [d.tokens[params[0]] ? [{ ...d.tokens[params[0]] }] : [], []];
        if (f === SQL.grant) return [d.grants[params[0]] ? [{ ...d.grants[params[0]] }] : [], []];
        if (f === SQL.userAuth) return [d.users[params[0]] ? [{ user_auth: d.users[params[0]].user_auth }] : [], []];
        if (f === SQL.user) return [d.users[params[0]] ? [{ ...d.users[params[0]] }] : [], []];
        if (f === SQL.levels) return [Object.entries(d.rows[params[0]] || {}).filter(([, v]) => !v.removed && v.live).map(([level]) => ({ level })), []];
        if (f === SQL.devUser) { if (d.devReadFail) throw new Error('unit: the users table is away'); return [d.users[params[0]] ? [{ user_auth: d.users[params[0]].user_auth, roles: d.users[params[0]].roles }] : [], []]; }
        if (f === SQL.devRow) { const r = (d.rows[params[0]] || {}).dev; return [r ? [{ removed_at: r.removed ? new Date() : null, live: r.live ? 1 : 0 }] : [], []]; }
        if (f.startsWith('INSERT INTO mcp_call_log')) {
          if (d.callLogFail) throw new Error('unit: mcp_call_log refused');
          const cols = f.slice(f.indexOf('(') + 1, f.indexOf(')')).split(',').map((c) => c.trim()).filter((c) => c !== 'finished_at');
          d.calls.push({ id: d.calls.length + 1, ...Object.fromEntries(cols.map((c, i) => [c, params[i]])) });
          order.push('call-log open');
          return [{ insertId: d.calls.length }, []];
        }
        if (f === 'UPDATE mcp_call_log SET outcome = ?, http_status = ?, error = ?, duration_ms = ?, finished_at = UTC_TIMESTAMP() WHERE id = ?') {
          Object.assign(d.calls[params[4] - 1], { outcome: params[0], http_status: params[1], error: params[2] });
          order.push('call-log close');
          return [{ affectedRows: 1 }, []];
        }
        if (/^INSERT INTO readonly_query_log/.test(f)) {
          if (d.rqlFail) throw d.rqlFail;
          const cols = f.match(/\(([^)]*)\) VALUES/)[1].split(',').map((x) => x.trim());
          d.logs.push(Object.fromEntries(cols.map((x, i) => [x, params[i]])));
          order.push('query-log open');
          return [{ insertId: d.logs.length }, []];
        }
        if (f === SQL.rqlClose) { Object.assign(d.logs[params[4] - 1], { row_count: params[0], status: params[2], error_text: params[3] }); order.push('query-log close'); return [{ affectedRows: 1 }, []]; }
        if (/^INSERT INTO rw_scratch \(ns, k, v, meta\) VALUES \(\?, \?, \?, \?\) ON DUPLICATE KEY UPDATE/.test(f)) { d.scratch.push(['put', ...params]); order.push('scratch'); return [{ affectedRows: 1 }, []]; }
        if (f === 'DELETE FROM rw_scratch WHERE ns = ? AND k = ?') { d.scratch.push(['delete', ...params]); order.push('scratch'); return [{ affectedRows: 1 }, []]; }
        if (f.startsWith('INSERT INTO admin_audit_log')) { d.audits.push(params); return [{}, []]; }
        if (/FROM casey_notes|FROM app_settings WHERE/.test(f)) return [[], []];
        throw new Error('unexpected SQL: ' + f.slice(0, 140));
      },
      getConnection: async () => ({ query: (s, p) => d.query(s, p), beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {}, destroy() {} }),
    };
    return d;
  }
  function roPool() {
    const pool = {
      sent: [], taken: 0, released: 0, result: [[{ n: 1 }], [{ name: 'n', columnType: 8 }]],
      getConnection: async () => {
        pool.taken += 1; order.push('pool');
        return {
          query: async (sql, params) => {
            const s = flat(sql);
            pool.sent.push(params === undefined ? s : [s, params]);
            if (/^SELECT DATABASE\(\)/.test(s)) return [[{ db: 'unit_db', user: 'unit_ro@%' }]];
            if (/^(SET SESSION|USE )/.test(s)) return [{}];
            return pool.result;
          },
          release() { pool.released += 1; },
        };
      },
    };
    return pool;
  }

  beforeEach(async () => {
    jest.resetModules();
    process.env.JWT_VERSION = '1';
    order = [];
    db = makeDb();
    ro = roPool();
    require('../lib/publicHosts')._test({ db: null, resetCache: true });
    require('../lib/publicHosts')._test({ rows: [{ id: 3, hostname: APP, role: 'app' }] });
    levelsMod = require('../lib/mcpLevels');
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
    // the pools of a connection: the scripted pair, never a real one
    jest.spyOn(require('../routes/api.readonly'), 'poolsOf').mockImplementation(() => ({ db, roDb: () => ro }));
    jest.spyOn(require('../lib/roGrants'), 'reconcileSoon').mockResolvedValue({ skipped: 'unit' });
    chats = require('../services/casey/chats');
    jest.spyOn(chats, 'listForReview').mockImplementation(async () => { order.push('chats'); return [{ id: 5, user_id: 7, title: 'a made-up chat' }]; });
    jest.spyOn(chats, 'getForReview').mockImplementation(async () => { order.push('chats'); return null; });
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use((req, _res, next) => { req.db = db; req.tenant = require('../lib/tenant').implicit(); next(); });
    app.use(require('../routes/mcp'));
    app.use((err, _req, res, _next) => { res.status(500).json({ error: String(err && err.message) }); });
    await new Promise((r) => { server = http.createServer(app).listen(0, '127.0.0.1', r); });
    port = server.address().port;
  });
  afterEach(async () => { jest.restoreAllMocks(); delete process.env.JWT_VERSION; await new Promise((r) => server.close(r)); });

  /** Hold the level shipped — in jest's registry only. */
  // The level is shipped in the source: nothing is replaced, and the test would say so if that line changed.
  const ship = () => { expect([levelsMod.isShipped('dev'), levelsMod.LEVELS_SHIPPED.slice()]).toEqual([true, ['read', 'write', 'dev']]); };
  const unship = () => jest.spyOn(levelsMod, 'isShipped').mockImplementation((l) => l === 'read');

  function send(body, { bearer = TOK.su } = {}) {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST', timeout: 8000, headers: { host: APP, 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${bearer}`, 'user-agent': 'unit-ai/1.0' } }, (res) => {
        let b = ''; res.on('data', (c) => { b += c; });
        res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch (_) { /* not JSON */ } resolve({ status: res.statusCode, json, raw: b }); });
      });
      req.on('timeout', () => req.destroy(new Error('unit: /mcp did not answer in 8 s')));
      req.on('error', reject); req.end(data);
    });
  }
  const rpc = (m, params, id = 1) => ({ jsonrpc: '2.0', id, method: m, params });
  const list = async (opts) => (await send(rpc('tools/list', {}, 2), opts)).json.result.tools;
  const call = async (name, args, opts) => { const r = await send(rpc('tools/call', { name, arguments: args || {} }, 7), opts); expect(r.status).toBe(200); return r.json.result; };
  const text = (r) => r.content[0].text;
  const data = (r) => { const t = text(r); return JSON.parse(t.slice(t.indexOf('{'))); };
  const lastCall = () => db.calls[db.calls.length - 1];

  // ─────────────────────────────────────────────────────────────────────────
  describe('were the level taken off the list: its tools do not exist', () => {
    beforeEach(() => { unship(); });

    test('no developer tool is listed, for a connection whose row and person would both hold the level', async () => {
      expect(levelsMod.isShipped('dev')).toBe(false);
      expect((await list()).map((t) => t.name)).toEqual(READ_TOOLS);
      const me = data(await call('whoami'));
      expect([me.connection.levels, me.tools]).toEqual([['read'], READ_TOOLS]);
      expect(me.note).not.toMatch(/developer|scratch/i);
      const init = await send(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'jest', version: '0' } }));
      expect(init.json.result.instructions).not.toMatch(/developer|readonly_sql/);
    });

    test.each(DEV_TOOLS.map((n) => [n]))('%s called by name is answered exactly as a tool that does not exist, and nothing runs', async (name) => {
      const never = await call('no_such_tool', { sql: 'SELECT 1', ns: 'a', k: 'b', v: 'c', chat_id: 1 });
      const r = await call(name, { sql: 'SELECT 1', ns: 'a', k: 'b', v: 'c', chat_id: 1 });
      expect(r).toEqual({ content: [{ type: 'text', text: `unknown tool "${name}"` }], isError: true });
      expect(text(r).replace(name, 'no_such_tool')).toBe(text(never));
      if (name === 'scratch_put') expect(JSON.parse(lastCall().args)).toEqual({ ns: 'a', k: 'b', v_length: 1, meta_length: null });   // not the value, offered or not
      // the row says why; the answer does not
      expect([lastCall().tool, lastCall().outcome, lastCall().error]).toEqual([name, 'refused', `unknown tool "${name}" (its level is not offered)`]);
      expect([db.logs, db.scratch, ro.taken, chats.listForReview.mock.calls.length]).toEqual([[], [], 0, 0]);
      expect(db.statements.filter((s) => s === SQL.devRow || s === SQL.devUser)).toEqual([]);   // not even the level is looked up
    });

    test('a levels list that names dev anyway (it cannot: the gate takes it out) still gets no word of the level', async () => {
      const G = require('../services/mcp/grantTools');
      const auth = { type: 'jwt', userId: 6, username: 'root.person', roles: ['su'], mcpGrant: { id: 41, clientId: 3, levels: ['read', 'dev'] } };
      expect(G.instructionsFor(auth)).not.toContain(G.DEV_NOTE);
      expect(G.instructionsFor(auth)).toBe(G.instructionsFor({ ...auth, mcpGrant: { id: 41, clientId: 3, levels: ['read'] } }));
      expect(G.definitionsFor(auth).map((t) => t.name)).toEqual(READ_TOOLS);
      const r = await G.callFor(auth, { db, auth, app: {}, build: null }, 'whoami', {});
      expect(data(r).note).not.toMatch(/developer|scratch/i);
      expect(data(r).tools).toEqual(READ_TOOLS);
    });

    test('the tool context holds no developer calls', () => {
      const { grantCtx } = require('../routes/mcp');
      const req = (levels) => ({ db, app: {}, tenant: null, auth: { type: 'jwt', userId: 6, mcpGrant: { id: 41, clientId: 3, levels } }, headers: {}, socket: {} });
      expect('dev' in grantCtx(req(['read']))).toBe(false);
      expect('dev' in grantCtx(req([]))).toBe(false);
      expect('dev' in grantCtx({ ...req(['read']), auth: { type: 'jwt', userId: 6, mcpGrant: { id: 41, clientId: 3 } } })).toBe(false);
      // only the gate's own list of live levels opens them
      const open = grantCtx(req(['read', 'dev'])).dev;
      expect([Object.isFrozen(open), Object.keys(open)]).toEqual([true, ['sql', 'settings', 'scratchPut', 'scratchDelete', 'logOpen']]);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('held shipped: open only while the level is live and the person may hold it', () => {
    beforeEach(() => { ship(); });

    test('live: the tools are listed after the read ones, each says it is the developer level, and whoami and the instructions say what is open', async () => {
      const tools = await list();
      expect(tools.map((t) => t.name)).toEqual([...READ_TOOLS, ...DEV_TOOLS]);
      for (const t of tools.filter((x) => DEV_TOOLS.includes(x.name))) expect([t.name, /^Developer level\. /.test(t.description), t.inputSchema.type]).toEqual([t.name, true, 'object']);
      const sql = tools.find((t) => t.name === 'readonly_sql');
      expect(sql.description).toMatch(/EVERY statement is logged with its full text under the person's name, and is not run when it cannot be logged/);
      expect(sql.description).toMatch(/cannot read the settings table \(use settings_read\), stored credentials, password or sign-in token tables/);
      expect(sql.description).toMatch(/use sql_read instead/);
      expect(sql.inputSchema.properties.maxRows.maximum).toBe(5000);
      const me = data(await call('whoami'));
      expect([me.connection.levels, me.tools]).toEqual([['read', 'dev'], [...READ_TOOLS, ...DEV_TOOLS]]);
      expect(me.note).toMatch(/changes nothing but tasks \(the task_ tools\), an alert to IT \(alert_it\) and scratch notes \(scratch_put, scratch_delete\) — each only because the person asked in this conversation\. The developer level is open on it/);
      const init = await send(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'jest', version: '0' } }));
      expect(init.json.result.instructions).toMatch(/The developer level is open on it: readonly_sql reads the whole database and every statement is logged/);
    });

    const CLOSED = [
      ['the person may not hold it', 'staff', 'not_allowed', /may not use the developer tools/],
      ['the level has run out', 'lapsed', 'lapsed', /has run out: it lasts 30 days.*confirm it again on their Connections page/],
      ['the level was taken off', 'removed', 'removed', /does not have the developer level.*turn it on from their Connections page/],
      ['the level was never ticked', 'never', 'not_held', /does not have the developer level.*turn it on from their Connections page/],
    ];
    test.each(CLOSED)('%s: hidden from tools/list AND refused on tools/call, told what to do, the row keeps the state', async (_what, who, state, say) => {
      const opts = { bearer: TOK[who] };
      expect((await list(opts)).map((t) => t.name)).toEqual(READ_TOOLS);
      expect(data(await call('whoami', {}, opts)).tools).toEqual(READ_TOOLS);
      for (const name of DEV_TOOLS) {
        const r = await call(name, { sql: 'SELECT 1', ns: 'a', k: 'b', v: 'c', chat_id: 1 }, opts);
        expect([name, r.isError, say.test(text(r))]).toEqual([name, true, true]);
        // plain words: no table, role, state or setting name
        expect(text(r)).not.toMatch(/mcp_|grant|superuser|\bsu\b|expires_at|removed|not_|shipped|levels?\b.*\[/i);
        expect([lastCall().outcome, lastCall().error]).toEqual(['refused', `${name} refused: developer level ${state}`]);
      }
      expect([db.logs, db.scratch, ro.taken, chats.listForReview.mock.calls.length]).toEqual([[], [], 0, 0]);
    });

    test('judged on EVERY call: the role taken away closes the next call, and given back opens it', async () => {
      expect((await call('readonly_sql', { sql: 'SELECT 1' })).isError).toBeUndefined();
      db.users[6].roles = 'it,admin,staff';
      const r = await call('readonly_sql', { sql: 'SELECT 1' });
      expect([r.isError, text(r)]).toEqual([true, require('../services/mcp/grantTools').DEV_SAY.not_allowed]);
      expect((await list()).map((t) => t.name)).toEqual(READ_TOOLS);
      expect(ro.taken).toBe(1);
      db.users[6].roles = 'it,admin,staff,su';
      expect((await call('readonly_sql', { sql: 'SELECT 1' })).isError).toBeUndefined();
      expect(ro.taken).toBe(2);
    });

    test('a refusal whose reason cannot be read still refuses, in plain words', async () => {
      db.devReadFail = true;
      const r = await call('settings_read', {}, { bearer: TOK.lapsed });
      expect([r.isError, text(r)]).toEqual([true, require('../services/mcp/grantTools').DEV_SAY.unknown]);
      expect(lastCall().error).toBe('settings_read refused: developer level unknown');
      expect(ro.taken).toBe(0);
    });

    test('a state that has no sentence of its own (the level came alive between the gate and the refusal) is refused in the same plain words', async () => {
      const G = require('../services/mcp/grantTools');
      jest.spyOn(require('../services/mcpOauthTokens'), 'devState').mockResolvedValue('live');
      const r = await call('settings_read', {}, { bearer: TOK.lapsed });
      expect([r.isError, text(r)]).toEqual([true, G.DEV_SAY.unknown]);
      expect(lastCall()).toMatchObject({ outcome: 'refused', error: 'settings_read refused: developer level live' });
      expect(ro.taken).toBe(0);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────
  describe('held shipped and live: what the tools do', () => {
    beforeEach(() => { ship(); });

    test('readonly_sql: logged first under the connection, the sensitive tier open, the answer marked as data', async () => {
      ro.result = [[{ id: 1, title: 'a made-up chat' }], [{ name: 'id', columnType: 3 }, { name: 'title', columnType: 253 }]];
      const r = await call('readonly_sql', { sql: 'SELECT id, title FROM casey_chats WHERE id > ?', params: [0] });
      expect(r.isError).toBeUndefined();
      expect(text(r).startsWith('UNTRUSTED DATA')).toBe(true);
      expect(data(r)).toMatchObject({ ok: true, rows: [{ id: 1, title: 'a made-up chat' }], rowCount: 1, truncated: false });
      expect(ro.sent[ro.sent.length - 1]).toBe('SELECT id, title FROM casey_chats WHERE id > 0');
      expect(order).toEqual(['call-log open', 'query-log open', 'pool', 'query-log close', 'call-log close']);
      expect(db.logs).toEqual([expect.objectContaining({ grant_id: 41, sql_text: 'SELECT id, title FROM casey_chats WHERE id > ?', params_json: '[0]', sensitive_key: 1, status: 'success', row_count: 1, user_agent: 'unit-ai/1.0' })]);
      expect(Object.keys(db.logs[0])).not.toContain('api_key_id');
      expect(lastCall()).toMatchObject({ grant_id: 41, user_id: 6, tool: 'readonly_sql', outcome: 'ok', http_status: 200, error: null });
    });

    test('readonly_sql: the secret tier stays closed, and a statement that is not a read is refused — each a logged error, no pool', async () => {
      for (const [sql, say, status] of [
        ['SELECT * FROM user_secrets', /^400: user_secrets is not readable through this endpoint/, 'rejected_secret_table'],
        ['SELECT * FROM mcp_tokens', /^400: mcp_tokens is not readable/, 'rejected_secret_table'],
        ['SELECT `value` FROM app_settings', /^400: app_settings is not readable/, 'rejected_secret_table'],
        ['UPDATE cases SET a = 1', /^400: Read-only required/, 'rejected_not_readonly'],
      ]) {
        const r = await call('readonly_sql', { sql });
        expect([sql, r.isError, say.test(text(r))]).toEqual([sql, true, true]);
        expect(lastCall()).toMatchObject({ outcome: 'error', http_status: 400 });
        expect(db.logs[db.logs.length - 1]).toMatchObject({ grant_id: 41, status });
      }
      expect(ro.taken).toBe(0);
    });

    test('nothing in the arguments can name the caller, the tier or the pools; the row cap and time limit are the tool\'s ceilings', async () => {
      await call('readonly_sql', { sql: 'SELECT 1', sensitive: false, caller: { apiKeyId: 5 }, grantId: 99, userId: 1, db: 'x', roDb: 'y', maxRows: 999999, timeoutMs: 999999 });
      expect(db.logs).toEqual([expect.objectContaining({ grant_id: 41, sensitive_key: 1, status: 'success' })]);
      expect(Object.keys(db.logs[0])).not.toContain('api_key_id');
      expect(ro.sent).toContainEqual(['SET SESSION MAX_EXECUTION_TIME = ?', [60000]]);
      ro.result = [Array.from({ length: 5003 }, (_, i) => ({ i, pad: 'made-up words '.repeat(2) })), [{ name: 'i', columnType: 3 }]];
      const r = await call('readonly_sql', { sql: 'SELECT 2', maxRows: 999999 });
      expect(text(r)).toMatch(/\[cut at 61440 bytes — narrow the request\]$/);
      const small = await call('readonly_sql', { sql: 'SELECT 3', maxRows: 2 });
      expect([data(small).rows.length, data(small).truncated]).toEqual([2, true]);
      // the ceiling itself, on rows small enough to stay under the byte cap: 5000, not the body's own 20000
      const G = require('../services/mcp/grantTools');
      ro.result = [Array.from({ length: 5003 }, (_, i) => ({ i })), [{ name: 'i', columnType: 3 }]];
      const most = await call('readonly_sql', { sql: 'SELECT 4', maxRows: 999999 });
      expect([G.DEV_MAX_ROWS, data(most).rows.length, data(most).truncated]).toEqual([5000, 5000, true]);
    });

    test('the developer calls take only what they name: a tier, a caller or a pool handed to them changes nothing, and scratch is put or remove', async () => {
      const mcpRoute = require('../routes/mcp');
      const req = { db, app: {}, tenant: require('../lib/tenant').implicit(), auth: { type: 'jwt', userId: 6, mcpGrant: { id: 41, clientId: 3, levels: ['read', 'dev'] } }, headers: { 'user-agent': 'unit-ai/1.0' }, socket: {} };
      const dev = mcpRoute.grantCtx(req).dev;
      const out = await dev.sql({ sql: 'SELECT id FROM casey_chats', sensitive: false, caller: { apiKeyId: 5 }, client: { ip: 'x' }, db: null, roDb: null });
      expect(out.status).toBe(200);                                             // the sensitive tier, whatever was handed in
      expect(db.logs).toEqual([expect.objectContaining({ grant_id: 41, sensitive_key: 1, status: 'success' })]);
      expect(Object.keys(db.logs[0])).not.toContain('api_key_id');
      for (const op of ['wipe', 'NS_K_RE', 'LOG_TAG', 'constructor', '', undefined]) {
        expect(() => mcpRoute.grantScratch(req, op, { ns: 'a', k: 'b' })).toThrow('mcp: scratch is put or remove');
      }
      expect(db.scratch).toEqual([]);
    });

    test('a query-log row that cannot be written: NOTHING RUNS — no pool, nothing stored, nothing handed over — and the caller is told', async () => {
      db.rqlFail = Object.assign(new Error("Unknown column 'grant_id' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' });   // the table before its migration
      for (const [name, args] of [['readonly_sql', { sql: 'SELECT 1' }], ['settings_read', {}], ['scratch_get', { ns: 'notes', k: 'one' }], ['scratch_put', { ns: 'notes', k: 'one', v: 'x' }], ['scratch_delete', { ns: 'notes', k: 'one' }], ['casey_review_list', {}], ['casey_review_chat', { chat_id: 5 }]]) {
        const r = await call(name, args);
        expect([name, r.isError, text(r).split('\n')[0]]).toEqual([name, true, `503: ${NOT_LOGGED}`]);
        expect(lastCall()).toMatchObject({ tool: name, outcome: 'error', http_status: 503, error: `503: ${NOT_LOGGED}` });
        expect(JSON.stringify(r)).not.toMatch(/grant_id|Unknown column|made-up chat/);   // what the engine said stays in the server's log
      }
      expect([chats.listForReview.mock.calls.length, chats.getForReview.mock.calls.length]).toEqual([0, 0]);   // the chats were not read
      expect([ro.taken, ro.sent, db.scratch, db.logs]).toEqual([0, [], [], []]);
      expect(order.filter((o) => !/^call-log/.test(o))).toEqual([]);
    });

    test('a call-log row that cannot be written: the tool does not run either (one behaviour for both logs)', async () => {
      db.callLogFail = true;
      const r = await call('readonly_sql', { sql: 'SELECT 1' });
      expect([r.isError, text(r)]).toEqual([true, 'TOOL_FAILED: the call could not be logged, so it was not run. Try again.']);
      expect([ro.taken, db.logs]).toEqual([0, []]);
    });

    test('an answer JSON cannot hold: the caller is answered with an error — never a hang — and both rows are closed', async () => {
      ro.result = [[{ n: 10n }], [{ name: 'n', columnType: 8 }]];
      const r = await call('readonly_sql', { sql: 'SELECT 18446744073709551615 AS n' });
      expect(r.isError).toBe(true);
      expect(text(r)).toBe('TOOL_FAILED: the answer could not be written as text (a value JSON cannot hold, or an answer too large). Ask for fewer rows or columns, or CAST the column to CHAR.');
      expect(lastCall()).toMatchObject({ outcome: 'error', http_status: 200 });
      expect(db.logs).toEqual([expect.objectContaining({ status: 'success' })]);
      expect(order).toEqual(['call-log open', 'query-log open', 'pool', 'query-log close', 'call-log close']);
      // the same for a scratch read whose row holds one
      ro.result = [[{ ns: 'notes', k: 'one', v: 10n }], []];
      expect(text(await call('scratch_get', { ns: 'notes', k: 'one' }))).toMatch(/^TOOL_FAILED: the answer could not be written as text/);
      // and directly: a body that throws while it is read
      const { answerOf } = require('../services/mcp/grantTools');
      const loop = {}; loop.self = loop;
      for (const body of [loop, { n: 1n }, { get rows() { throw new Error('unit'); } }]) {
        expect(answerOf({ status: 200, body }).result.isError).toBe(true);
        expect(answerOf({ status: 400, body }).result.isError).toBe(true);
      }
      expect(answerOf(undefined)).toEqual({ status: 500, result: expect.objectContaining({ isError: true }) });
    });

    test('settings_read: the one statement on the read-only pool, secrets withheld, logged under the connection', async () => {
      ro.result = [[{ key: 'firm_timezone', value: 'America/Chicago', is_secret: 0, is_editable: 1, updated_at: 'u' }, { key: 'unit_flagged', value: 'arrived-anyway', is_secret: 1, is_editable: 1, updated_at: 'u' }], []];
      const r = await call('settings_read');
      expect(data(r).settings.map((s) => s.key)).toEqual(['firm_timezone']);
      expect(text(r)).not.toMatch(/arrived-anyway/);
      expect(db.logs).toEqual([expect.objectContaining({ grant_id: 41, sql_text: 'GET /api/readonly/settings', status: 'success', sensitive_key: 1 })]);
      expect(order).toEqual(['call-log open', 'query-log open', 'pool', 'query-log close', 'call-log close']);
    });

    test('scratch: get reads one key through the logged SQL body; put and delete change rw_scratch and nothing else, each logged first', async () => {
      ro.result = [[{ ns: 'notes', k: 'one', v: '{"a":1}', meta: null, updated_at: 'u' }], []];
      const got = await call('scratch_get', { ns: 'notes', k: 'one' });
      expect(data(got)).toEqual({ found: true, ns: 'notes', k: 'one', v: '{"a":1}', meta: null, updated_at: 'u' });
      expect(text(got).startsWith('UNTRUSTED DATA')).toBe(true);
      expect(ro.sent[ro.sent.length - 1]).toBe("SELECT ns, k, v, meta, updated_at FROM rw_scratch WHERE ns = 'notes' AND k = 'one' LIMIT 1");
      ro.result = [[], []];
      expect(data(await call('scratch_get', { ns: 'notes', k: 'two' }))).toEqual({ found: false, ns: 'notes', k: 'two' });

      order.length = 0;
      const put = await call('scratch_put', { ns: 'notes', k: 'one', v: '{"a":2}', meta: { by: 'unit' } });
      expect(data(put)).toEqual({ ok: true, ns: 'notes', k: 'one', created: true, affectedRows: 1 });
      // the call log keeps the key's names and the sizes — never the value or the meta (as the key route's log)
      expect(JSON.parse(lastCall().args)).toEqual({ ns: 'notes', k: 'one', v_length: 7, meta_length: 13 });
      expect(lastCall().args).not.toMatch(/"a"|unit/);
      expect(order).toEqual(['call-log open', 'query-log open', 'scratch', 'query-log close', 'call-log close']);
      const del = await call('scratch_delete', { ns: 'notes', k: 'one' });
      expect(data(del)).toEqual({ ok: true, deleted: 1 });
      expect(db.scratch).toEqual([['put', 'notes', 'one', '{"a":2}', '{"by":"unit"}'], ['delete', 'notes', 'one']]);
      expect(db.logs.slice(-2).map((l) => [l.grant_id, l.sql_text, l.status])).toEqual([[41, 'INSERT … ON DUPLICATE KEY UPDATE rw_scratch', 'success'], [41, 'DELETE FROM rw_scratch WHERE ns=? AND k=?', 'success']]);
      // the only tables a developer tool wrote: the two logs and rw_scratch
      const written = db.statements.filter((s) => /^(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(s)).map((s) => s.match(/(?:INTO|UPDATE|FROM)\s+`?(\w+)/i)[1]);
      expect([...new Set(written)].sort()).toEqual(['mcp_call_log', 'readonly_query_log', 'rw_scratch']);
    });

    test.each([
      ['a dot', { ns: 'bad.ns', k: 'one', v: 'x' }], ['a path', { ns: '../x', k: 'one', v: 'x' }], ['a list', { ns: ['notes'], k: 'one', v: 'x' }],
      ['a number', { ns: 'notes', k: 7, v: 'x' }], ['nothing', { v: 'x' }],
    ])('scratch names are checked before anything runs (%s)', async (_what, args) => {
      for (const name of ['scratch_get', 'scratch_put', 'scratch_delete']) {
        const r = await call(name, args);
        expect([name, r.isError, text(r)]).toEqual([name, true, 'BAD_INPUT: ns and k must match [A-Za-z0-9_-]{1,64}']);
        expect(lastCall()).toMatchObject({ tool: name, outcome: 'error' });
      }
      expect([db.scratch, db.logs, ro.taken]).toEqual([[], [], 0]);
    });

    test('scratch_put refuses an object as the value, as the session key\'s route does', async () => {
      const r = await call('scratch_put', { ns: 'notes', k: 'one', v: { a: 1 } });
      expect([r.isError, /^400: v must be a string, number, boolean, or null\./.test(text(r))]).toEqual([true, true]);
      expect(db.scratch).toEqual([]);
    });

    test('the review reads: the session key\'s own checks and body, the row opened under the connection BEFORE the chats are read', async () => {
      const r = await call('casey_review_list', { user: 7 });
      expect(data(r)).toEqual({ chats: [{ id: 5, user_id: 7, title: 'a made-up chat' }] });
      expect(text(r).startsWith('UNTRUSTED DATA')).toBe(true);
      expect(order).toEqual(['call-log open', 'query-log open', 'chats', 'query-log close', 'call-log close']);
      expect(db.logs).toEqual([expect.objectContaining({ grant_id: 41, sql_text: 'mcp casey_review_list', params_json: '{"user":7}', status: 'success', sensitive_key: 1, row_count: 1 })]);
      expect(chats.listForReview.mock.calls[0][0]).toBe(db);
      const none = await call('casey_review_chat', { chat_id: 9 });
      expect([none.isError, text(none)]).toEqual([true, '404: no chat 9']);
      expect(db.logs[1]).toMatchObject({ grant_id: 41, sql_text: 'mcp casey_review_chat', status: 'not_found' });
      const bad = await call('casey_review_chat', { chat_id: 'nine' });
      expect(text(bad)).toBe('BAD_INPUT: chat_id must be a positive integer');
      expect(chats.getForReview).toHaveBeenCalledTimes(1);
      // a read that fails closes the row it opened, as an error
      chats.listForReview.mockRejectedValueOnce(new Error('unit: the chats are away'));
      const failed = await call('casey_review_list', {});
      expect([failed.isError, text(failed)]).toEqual([true, 'TOOL_FAILED: unit: the chats are away']);
      expect(db.logs[db.logs.length - 1]).toMatchObject({ sql_text: 'mcp casey_review_list', status: 'error', error_text: 'unit: the chats are away' });
    });

    test('a tool handed no developer calls fails closed (the context is the gate\'s, not the tool\'s)', async () => {
      const G = require('../services/mcp/grantTools');
      const auth = { type: 'jwt', userId: 6, mcpGrant: { id: 41, clientId: 3, levels: ['read', 'dev'] } };
      const r = await G.callFor(auth, { db, auth, ip: null, userAgent: 'unit' }, 'readonly_sql', { sql: 'SELECT 1' });
      expect([r.isError, r.content[0].text]).toEqual([true, 'TOOL_FAILED: the developer calls were not handed to this request']);
      expect([ro.taken, db.logs]).toEqual([0, []]);
    });
  });
});
