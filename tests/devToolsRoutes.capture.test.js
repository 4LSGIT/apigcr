// tests/devToolsRoutes.capture.test.js
//
/**
 * MCP OAuth P1c-2 — the session-key routes answer, log and send exactly what
 * they did before their bodies became shared functions (services/devTools/).
 * PROVEN BY CAPTURE, not asserted:
 *
 *   tests/fixtures/devToolsRoutes.base.json was RECORDED BY THIS FILE on the
 *   commit before the slice (56a2f8c, `P1C2_CAPTURE_RECORD=1 npx jest
 *   tests/devToolsRoutes.capture.test.js`). This suite replays the same
 *   requests against the routes of the commit it runs on and compares every
 *   one whole.
 *
 * A ROW is one request, through the REAL router: lib/auth.readonly, the scope
 * gate, the handler. What is kept of it:
 *   status, headers   every response header but the five that move by
 *                     themselves (date, etag, content-length, connection,
 *                     keep-alive)
 *   body              the JSON as answered
 *   db                every write to the request's database handle in order:
 *                     the readonly_query_log INSERT (its statement text with
 *                     whitespace folded, and its values by column), the
 *                     admin_audit_log row, the rw_scratch statement
 *   ro                every statement sent on the read-only pool, with its
 *                     values if any were sent, and the release
 *   sends             what the mail and phone services were handed
 *   console           every console.error line
 * A duration is masked (`<ms>`): durationMs / retryInMs in a body, duration_ms
 * in a log row, the audit row's duration. So is the front-door echo's `commit`
 * (the checkout's HEAD).
 *
 * The routes: POST /api/readonly/sql (success, the row cap, both clamps, each
 * refusal kind, the engine's errors — 1142 and a timeout among them — a pool
 * that gives no connection, a log INSERT that fails), GET
 * /api/readonly/settings, whoami, the front-door echo, the no-ambient probe,
 * PUT / DELETE /api/scratch, POST /api/alert/it (every severity, the SMS
 * paths, a held mail, a failed send, the hourly budget and a child key
 * spending its parent's), and routes/mcp.js's logTool.
 *
 * The pools are scripted (jest.mock of startup/db*, so nothing can dial a
 * database — on a dev machine 127.0.0.1:3306 is production); the predicates
 * and row types on a real engine are tests/devToolsP1c2.mysql.test.js. Every
 * name, address and number here is invented.
 *
 * Run: npx jest tests/devToolsRoutes.capture.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'p1c2-capture-test-secret';
process.env.IT_EMAIL = 'it-desk@example.test';
delete process.env.AUTO_EMAIL;
delete process.env.APP_COMMIT;
delete process.env.K_REVISION;

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const FIXTURE = path.join(__dirname, 'fixtures', 'devToolsRoutes.base.json');
const RECORD = process.env.P1C2_CAPTURE_RECORD === '1';

// ── the pools: scripted, never real ──────────────────────────────────────
let mockRo = {};
const mockRoSent = [];
const mockNoPool = (name) => ({
  query: async () => { throw new Error(`capture: ${name} is not scripted`); },
  getConnection: async () => { throw new Error(`capture: ${name} is not scripted`); },
});
jest.mock('../startup/db', () => mockNoPool('the main pool'));
jest.mock('../startup/dbReport', () => mockNoPool('the report pool'));
jest.mock('../startup/dbReadonly', () => ({
  getConnection: async () => {
    if (mockRo.noConnection) throw mockRo.noConnection;
    return {
      query: async (sql, params) => {
        mockRoSent.push(params === undefined ? [String(sql)] : [String(sql), params]);
        if (/^SELECT DATABASE\(\)/.test(sql)) return [[{ db: 'firm_db', user: 'yc_ro@%' }]];
        if (/^USE /.test(sql) && mockRo.useFails) throw mockRo.useFails;
        if (/^SET SESSION/.test(sql) && mockRo.setFails) throw mockRo.setFails;
        if (/^(SET SESSION|USE )/.test(sql)) return [{}];
        if (mockRo.fail) throw mockRo.fail;
        return mockRo.result || [[], []];
      },
      release() { mockRoSent.push(['<release>']); },
    };
  },
}));
// P1c-2b: a second registry tenant ("B") with pools of its own, the platform handle an
// operator notice is sent through, and the request's own handle as lib/tenantDb hands it
// out (server.js: req.db = tenantDb.getDb(req.tenant)).
const mockState = { db: null, platform: null, platformFails: null, roB: {} };
const mockRoBPool = {
  getConnection: async () => {
    if (mockState.roB.noConnection) throw mockState.roB.noConnection;
    return {
      query: async (sql, params) => {
        mockRoSent.push(params === undefined ? ['<B>', String(sql)] : ['<B>', String(sql), params]);
        if (/^SELECT DATABASE\(\)/.test(sql)) return [[{ db: 'second_db', user: 'yc_t2_ro@%' }]];
        if (/^(SET SESSION|USE )/.test(sql)) return [{}];
        if (mockState.roB.fail) throw mockState.roB.fail;
        return mockState.roB.result || [[], []];
      },
      release() { mockRoSent.push(['<B>', '<release>']); },
    };
  },
};
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  return Object.freeze({ ...real, getDb: () => mockState.db, getRoDb: (t) => { if (t && t.id === 2 && mockState.roB.noPool) throw mockState.roB.noPool; return t && t.id === 2 ? mockRoBPool : real.getRoDb(t); } });
});
jest.mock('../lib/platformDb', () => ({
  ...jest.requireActual('../lib/platformDb'),
  platformDb: () => { if (mockState.platformFails) throw new Error(mockState.platformFails); return mockState.platform; },
  wiredDb: () => { if (mockState.platformFails) throw new Error(mockState.platformFails); return mockState.platform; },
}));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn() }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn() }));

const emailService = require('../services/emailService');
const phoneService = require('../services/phoneService');
const tenant = require('../lib/tenant');
const A = tenant.implicit();
const B = tenant._test({ add: { id: 2, slug: 'capture-two' } });
const operatorNotice = require('../lib/operatorNotice');
const roGrants = require('../lib/roGrants');
const mockRoA = require('../startup/dbReadonly');
// The upkeep before a query (lib/roGrants.reconcileSoon): WHICH handles it is given, in its place among the statements.
const whichDb = (d) => (d === mockState.db ? 'the request db' : d === mockState.platform ? 'the platform db' : 'ANOTHER db');
const whichRo = (p) => (p === mockRoBPool ? "B's ro pool" : p === mockRoA ? "A's ro pool" : 'ANOTHER pool');
const realReconcileSoon = roGrants.reconcileSoon;
jest.spyOn(roGrants, 'reconcileSoon').mockImplementation((db, roDb, ...rest) => { mockRoSent.push([`<reconcileSoon: ${whichDb(db)}, ${whichRo(roDb)}>`]); return realReconcileSoon(db, roDb, ...rest); });
const readonlyRouter = require('../routes/api.readonly');
const scratchRouter = require('../routes/api.scratch');
const alertRouter = require('../routes/api.alertIt');
const mcpRoute = require('../routes/mcp');

const FAR = new Date('2099-01-01T00:00:00Z');
const KEYS = {
  ordinary: { id: 91, label: 'capture key', expires_at: FAR, revoked_at: null, scopes: ['sql.ro', 'scratch', 'alert'] },
  sensitive: { id: 92, label: 'capture sensitive', expires_at: FAR, revoked_at: null, scopes: ['sql.ro', 'sql.ro.sensitive'] },
  legacy: { id: 93, label: 'capture legacy', expires_at: FAR, revoked_at: null, scopes: null },
  scratchOnly: { id: 94, label: 'capture scratch', expires_at: FAR, revoked_at: null, scopes: ['scratch'] },
  sqlOnly: { id: 95, label: 'capture sql', expires_at: FAR, revoked_at: null, scopes: ['sql.ro'] },
  child: {
    id: 96, label: 'capture child', expires_at: FAR, revoked_at: null, scopes: ['sql.ro', 'scratch', 'alert'], parent_key_id: 91, created_by: null,
    parent_id: 91, parent_expires_at: new Date('2098-06-01T00:00:00Z'), parent_revoked_at: null, parent_scopes: ['sql.ro', 'scratch', 'alert', 'keys.mint'],
  },
};
const SETTINGS = { alert_from_email: 'alerts@example.test' };

/** The request's database handle: the key row, and every write recorded. */
function makeDb(c) {
  const writes = [];
  const settings = { ...SETTINGS, ...(c.settings || {}) };
  return {
    writes,
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/FROM readonly_api_keys/.test(s)) return [c.noRow ? [] : [KEYS[c.key || 'ordinary']]];
      if (/^UPDATE readonly_api_keys/.test(s)) return [{}];
      if (/^INSERT INTO readonly_query_log/.test(s)) {
        const cols = s.match(/\(([^)]*)\) VALUES/)[1].split(',').map((x) => x.trim());
        const row = cols.length === params.length ? Object.fromEntries(cols.map((x, i) => [x, x === 'duration_ms' && typeof params[i] === 'number' ? '<ms>' : params[i]])) : { MISMATCH: [cols, params] };
        writes.push({ table: 'readonly_query_log', statement: s, row });
        if (c.logFails) throw new Error('capture: the log table refused the row');
        return [{}];
      }
      if (/^INSERT INTO admin_audit_log/.test(s)) {
        if (c.auditFails) { writes.push({ table: 'admin_audit_log', refused: true }); throw new Error('capture: the audit table refused the row'); }
        const p = params.slice();
        if (typeof p[7] === 'number') p[7] = '<ms>';
        if (typeof p[10] === 'string') p[10] = JSON.parse(p[10]);
        writes.push({ table: 'admin_audit_log', row: p });
        return [{ insertId: 1 }];
      }
      if (/FROM app_settings/.test(s)) {
        if (c.settingFails === params[0]) throw new Error(`capture: ${params[0]} could not be read`);
        const v = settings[params[0]];
        return [v != null && v !== '' ? [{ value: v }] : []];
      }
      if (/rw_scratch/.test(s)) {
        writes.push({ table: 'rw_scratch', statement: s, params });
        if (c.scratchFails) throw c.scratchFails;
        return [{ affectedRows: c.affectedRows === undefined ? 1 : c.affectedRows }];
      }
      throw new Error('capture: unscripted statement: ' + s);
    },
  };
}

let currentDb = null;
const app = express();
app.use(express.json());
let currentTenant = A;
app.use((req, _res, next) => { req.db = currentDb; req.tenant = currentTenant; tenant.run(currentTenant, next); });   // as server.js enters every request: its tenant, that tenant's handle, the ambient
app.use(readonlyRouter);
app.use(scratchRouter);
app.use(alertRouter);

let server;
beforeAll(async () => { await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); }); });
// A request the app never answered must not hold the run open: its socket is closed with the server.
afterAll(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });

const SKIP_HEADERS = new Set(['date', 'etag', 'content-length', 'connection', 'keep-alive']);
function call(method, urlPath, { key = 'ycro_capture', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port: server.address().port, method, path: urlPath,
      headers: {
        host: 'app.example.test', 'user-agent': 'capture-agent/1.0',
        ...(key === null ? {} : { 'x-readonly-api-key': key }),
        ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        ...headers,
      },
    }, (res) => {
      let data = '';
      res.on('data', (d) => { data += d; });
      res.on('end', () => {
        const kept = Object.fromEntries(Object.entries(res.headers).filter(([k]) => !SKIP_HEADERS.has(k)).sort(([a], [b]) => (a < b ? -1 : 1)));
        let json; try { json = JSON.parse(data); } catch (_) { json = { NOT_JSON: data }; }
        resolve({ status: res.statusCode, headers: kept, body: json });
      });
    });
    req.on('error', reject);
    // Every wait is bounded: a route that never answers fails its row instead of hanging the run.
    req.setTimeout(4000, () => req.destroy(new Error(`capture: no answer in 4 s — ${method} ${urlPath}`)));
    if (payload !== null) req.write(payload);
    req.end();
  });
}
const settle = async () => { for (let i = 0; i < 3; i += 1) await new Promise((r) => setTimeout(r, 0)); };
const maskMs = (body) => {
  if (!body || typeof body !== 'object') return body;
  const out = { ...body };
  for (const k of ['durationMs', 'retryInMs']) if (typeof out[k] === 'number') out[k] = '<ms>';
  if (typeof out.commit === 'string') out.commit = '<commit>';   // the checkout's own HEAD
  return out;
};

const engineError = (errno, code, message) => Object.assign(new Error(message), { errno, code });
const CASE_FIELDS = [{ name: 'id', columnType: 3 }, { name: 'name', columnType: 253 }];
const rowsOf = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `Example Matter ${i + 1}` }));
const good = { subject: 'disk filling', message: 'ingest volume at 92%' };
const SQL = '/api/readonly/sql';

/**
 * name → { method, path, key? (null = no header), noRow?, body?, headers?, ro?, settings?, affectedRows?, scratchFails?, logFails?, before?, repeat? }
 * `before` runs first and may return a function run after; `repeat` sends the request that many times and keeps the LAST.
 */
const CASES = {
  // ── POST /api/readonly/sql ──
  'sql: a read with a value': { method: 'POST', path: SQL, body: { sql: 'SELECT id, name FROM cases WHERE id = ?', params: [5] }, ro: { result: [rowsOf(1), CASE_FIELDS] } },
  'sql: the row cap cuts the answer, the log keeps the full count': { method: 'POST', path: SQL, body: { sql: 'SELECT id, name FROM cases', maxRows: 2 }, ro: { result: [rowsOf(5), CASE_FIELDS] } },
  'sql: both asks clamped to their ceilings': { method: 'POST', path: SQL, body: { sql: 'SELECT id, name FROM cases', maxRows: 999999, timeoutMs: 999999 }, ro: { result: [rowsOf(3), CASE_FIELDS] } },
  'sql: asks that are not numbers fall to the defaults': { method: 'POST', path: SQL, body: { sql: 'SELECT id, name FROM cases', maxRows: 'many', timeoutMs: null }, ro: { result: [rowsOf(1), CASE_FIELDS] } },
  'sql: a low timeout is sent as asked': { method: 'POST', path: SQL, body: { sql: 'SELECT 1', timeoutMs: 1500.9 }, ro: { result: [[{ 1: 1 }], [{ name: '1', columnType: 8 }]] } },
  'sql: an answer that is not rows': { method: 'POST', path: SQL, body: { sql: 'SHOW WARNINGS' }, ro: { result: [{ fieldCount: 0, warningStatus: 0 }, undefined] } },
  'sql: a sensitive table, a key with the scope': { method: 'POST', path: SQL, key: 'sensitive', body: { sql: 'SELECT COUNT(*) n FROM ai_calls' }, ro: { result: [[{ n: 4 }], [{ name: 'n', columnType: 8 }]] } },
  'sql: a sensitive table, an ordinary key': { method: 'POST', path: SQL, body: { sql: 'SELECT COUNT(*) n FROM ai_calls' } },
  'sql: a sensitive table, a legacy key': { method: 'POST', path: SQL, key: 'legacy', body: { sql: 'SELECT id FROM casey_chats' } },
  'sql: a secret table, an ordinary key': { method: 'POST', path: SQL, body: { sql: 'SELECT * FROM app_settings' } },
  'sql: a secret table, a key with the sensitive scope': { method: 'POST', path: SQL, key: 'sensitive', body: { sql: 'SELECT * FROM user_secrets' } },
  'sql: no body': { method: 'POST', path: SQL },
  'sql: sql missing': { method: 'POST', path: SQL, body: { params: [1] } },
  'sql: sql not a string': { method: 'POST', path: SQL, body: { sql: 5 } },
  'sql: sql blank': { method: 'POST', path: SQL, body: { sql: '   ' } },
  'sql: an identifier placeholder': { method: 'POST', path: SQL, body: { sql: 'SELECT COUNT(*) FROM ??', params: ['cases'] } },
  'sql: an object value': { method: 'POST', path: SQL, body: { sql: 'SELECT id FROM cases WHERE ?', params: [{ id: 1 }] } },
  'sql: params that are not a list': { method: 'POST', path: SQL, body: { sql: 'SELECT id FROM cases WHERE id = ?', params: { 0: 1 } } },
  'sql: a value the driver will not write': {
    method: 'POST', path: SQL, body: { sql: 'SELECT id FROM cases WHERE id = ?', params: [1] },
    before() { const spy = jest.spyOn(require('mysql2'), 'format').mockImplementation(() => { throw new TypeError('capture: a placeholder inside a comment'); }); return () => spy.mockRestore(); },
  },
  'sql: a write': { method: 'POST', path: SQL, body: { sql: 'DELETE FROM cases WHERE id = 1' } },
  'sql: a CTE': { method: 'POST', path: SQL, body: { sql: 'WITH x AS (SELECT 1) SELECT * FROM x' } },
  'sql: INTO OUTFILE': { method: 'POST', path: SQL, body: { sql: "SELECT id FROM cases INTO OUTFILE '/tmp/x'" } },
  'sql: a comment the server executes': { method: 'POST', path: SQL, body: { sql: 'SELECT COUNT(*) FROM /*!80000 cases */' } },
  'sql: the engine refuses a column': { method: 'POST', path: SQL, body: { sql: 'SELECT nope FROM cases' }, ro: { fail: engineError(1054, 'ER_BAD_FIELD_ERROR', "Unknown column 'nope' in 'field list'") } },
  'sql: the engine refuses the table (1142)': { method: 'POST', path: SQL, body: { sql: 'SELECT * FROM brand_new' }, ro: { fail: engineError(1142, 'ER_TABLEACCESS_DENIED_ERROR', "SELECT command denied to user 'yc_ro'@'cloudsqlproxy~10.0.0.9' for table 'brand_new'") } },
  'sql: the engine refuses the database (1044)': { method: 'POST', path: SQL, body: { sql: 'SELECT * FROM other.t' }, ro: { fail: engineError(1044, 'ER_DBACCESS_DENIED_ERROR', "Access denied for user 'yc_ro'@'%' to database 'other'") } },
  'sql: the statement runs out of time': { method: 'POST', path: SQL, body: { sql: 'SELECT SLEEP(60)', timeoutMs: 50 }, ro: { fail: engineError(3024, 'ER_QUERY_TIMEOUT', 'Query execution was interrupted, maximum statement execution time exceeded') } },
  'sql: an error with no code': { method: 'POST', path: SQL, body: { sql: 'SELECT 1' }, ro: { fail: new Error('capture: the socket closed') } },
  'sql: the pool gives no connection': { method: 'POST', path: SQL, body: { sql: 'SELECT 1' }, ro: { noConnection: engineError(undefined, 'ECONNREFUSED', 'capture: connect refused') } },
  'sql: the log row cannot be written': { method: 'POST', path: SQL, body: { sql: 'SELECT id, name FROM cases' }, ro: { result: [rowsOf(1), CASE_FIELDS] }, logFails: true },
  'sql: a key without sql.ro': { method: 'POST', path: SQL, key: 'scratchOnly', body: { sql: 'SELECT 1' } },
  'sql: no key': { method: 'POST', path: SQL, key: null, body: { sql: 'SELECT 1' } },
  'sql: the engine refuses a withheld table (1142, the 8.4 wording)': { method: 'POST', path: SQL, body: { sql: 'SELECT * FROM settings_copy' }, ro: { fail: engineError(1142, 'ER_TABLEACCESS_DENIED_ERROR', "SELECT command denied to user 'yc_ro'@'%' for table `firm_db`.`settings_copy`") } },
  'sql: the rights cannot be refreshed (USE fails)': { method: 'POST', path: SQL, body: { sql: 'SELECT 1' }, ro: { useFails: engineError(1044, 'ER_DBACCESS_DENIED_ERROR', "Access denied for user 'yc_ro'@'%' to database 'firm_db'") } },
  'sql: the time limit cannot be set': { method: 'POST', path: SQL, body: { sql: 'SELECT 1' }, ro: { setFails: engineError(1193, 'ER_UNKNOWN_SYSTEM_VARIABLE', "Unknown system variable 'MAX_EXECUTION_TIME'") } },
  'sql: a legacy key reads an ordinary table': { method: 'POST', path: SQL, key: 'legacy', body: { sql: 'SELECT id, name FROM cases' }, ro: { result: [rowsOf(2), CASE_FIELDS] } },
  'sql: a sensitive key, a refusal': { method: 'POST', path: SQL, key: 'sensitive', body: { sql: 'UPDATE cases SET name = 1' } },
  'sql: a sensitive table inside a subquery, an ordinary key': { method: 'POST', path: SQL, body: { sql: 'SELECT id FROM cases WHERE id IN (SELECT chat_id FROM casey_messages)' } },
  'sql: fields that are not a list': { method: 'POST', path: SQL, body: { sql: 'SELECT 1' }, ro: { result: [rowsOf(1), null] } },
  'sql: an answer that cannot be written as JSON': { method: 'POST', path: SQL, body: { sql: 'SELECT id, name FROM cases' }, ro: { result: [[{ id: 10n, name: 'made up' }], CASE_FIELDS] } },
  'sql: exactly the row cap': { method: 'POST', path: SQL, body: { sql: 'SELECT id, name FROM cases', maxRows: 3 }, ro: { result: [rowsOf(3), CASE_FIELDS] } },
  'sql: another tenant — its own ro pool, its own log': { method: 'POST', path: SQL, tenant: 'B', body: { sql: 'SELECT id, name FROM cases WHERE id = ?', params: [7] }, roB: { result: [rowsOf(1), CASE_FIELDS] } },
  'sql: another tenant — its engine refuses': { method: 'POST', path: SQL, tenant: 'B', body: { sql: 'SELECT nope FROM cases' }, roB: { fail: engineError(1054, 'ER_BAD_FIELD_ERROR', "Unknown column 'nope' in 'field list'") } },
  'sql: another tenant — its ro pool cannot be had': { method: 'POST', path: SQL, tenant: 'B', body: { sql: 'SELECT 1' }, roB: { noPool: Object.assign(new Error('capture: no credentials for tenant 2'), { code: 'TENANT_DB_UNAVAILABLE' }) } },
  'sql: another tenant — a refused statement asks for no pool': { method: 'POST', path: SQL, tenant: 'B', body: { sql: 'DELETE FROM cases' }, roB: { noPool: new Error('capture: must not be asked') } },
  'sql: a child key': { method: 'POST', path: SQL, key: 'child', body: { sql: 'SELECT 1' }, ro: { result: [[{ 1: 1 }], [{ name: '1', columnType: 8 }]] } },
  // the address logged is the first of x-forwarded-for, not the socket's and not req.ip
  'sql: a forwarded address': { method: 'POST', path: SQL, body: { sql: 'SELECT 1' }, headers: { 'x-forwarded-for': '203.0.113.7, 198.51.100.2' }, ro: { result: [[{ 1: 1 }], [{ name: '1', columnType: 8 }]] } },
  'sql: a refusal from a forwarded address': { method: 'POST', path: SQL, body: { sql: 'DELETE FROM cases WHERE id = 1' }, headers: { 'x-forwarded-for': '203.0.113.9' } },

  // ── GET /api/readonly/settings ──
  'settings: the list without its secrets': {
    method: 'GET', path: '/api/readonly/settings',
    ro: { result: [[
      { key: 'capture_unregistered_editable', value: 'shown', is_secret: 0, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' },
      { key: 'capture_unregistered_fixed', value: 'withheld', is_secret: 0, is_editable: 0, updated_at: '2031-02-03T04:05:06.000Z' },
      { key: 'capture_unregistered_secret', value: null, is_secret: 1, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' },
      { key: 'clio_login_code', value: '000000', is_secret: 0, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' },
      { key: 'firm_timezone', value: 'America/Detroit', is_secret: 0, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' },
      { key: 'mcp_oauth_enabled', value: '0', is_secret: 0, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' },
    ], []] },
  },
  'settings: a sensitive key': { method: 'GET', path: '/api/readonly/settings', key: 'sensitive', ro: { result: [[], []] } },
  'settings: the read fails': { method: 'GET', path: '/api/readonly/settings', ro: { fail: engineError(1142, 'ER_TABLEACCESS_DENIED_ERROR', "SELECT command denied to user 'yc_ro'@'%' for table 'app_settings'") } },
  'settings: the pool gives no connection': { method: 'GET', path: '/api/readonly/settings', ro: { noConnection: new Error('capture: connect refused') } },
  'settings: rows the registry withholds whatever the row says': {
    method: 'GET', path: '/api/readonly/settings', headers: { 'x-forwarded-for': '203.0.113.7, 198.51.100.2' },
    ro: { result: [[
      { key: null, value: 'no key', is_secret: 0, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' },
      { key: 'Quo_Api_Key ', value: 'folds-onto-a-registered-secret', is_secret: 0, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' },
      { key: 'quo_api_key', value: 'not-a-real-value', is_secret: 0, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' },
      { key: 'capture_flagged_secret', value: 'arrived-anyway', is_secret: 1, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' },
      { key: 'firm_timezone', value: 'America/Detroit', is_secret: 0, is_editable: 0, updated_at: '2031-02-03T04:05:06.000Z' },
    ], []] },
  },
  // An answer JSON cannot hold (a BigInt stands in for any value res.json refuses): the success row is already written, then an error row, and the caller is still answered.
  'settings: an answer that cannot be written as JSON': { method: 'GET', path: '/api/readonly/settings', ro: { result: [[{ key: 'firm_timezone', value: 10n, is_secret: 0, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' }], []] } },
  'settings: the time limit cannot be set': { method: 'GET', path: '/api/readonly/settings', ro: { setFails: engineError(1193, 'ER_UNKNOWN_SYSTEM_VARIABLE', "Unknown system variable 'MAX_EXECUTION_TIME'") } },
  'settings: a child key': { method: 'GET', path: '/api/readonly/settings', key: 'child', ro: { result: [[{ key: 'firm_timezone', value: 'America/Detroit', is_secret: 0, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' }], []] } },
  'settings: another tenant — its own ro pool': { method: 'GET', path: '/api/readonly/settings', tenant: 'B', roB: { result: [[{ key: 'firm_timezone', value: 'America/Chicago', is_secret: 0, is_editable: 1, updated_at: '2031-02-03T04:05:06.000Z' }], []] } },
  'settings: another tenant — its ro pool cannot be had': { method: 'GET', path: '/api/readonly/settings', tenant: 'B', roB: { noPool: new Error('capture: no credentials for tenant 2') } },
  'settings: a key without sql.ro': { method: 'GET', path: '/api/readonly/settings', key: 'scratchOnly' },

  // ── the routes that only log ──
  'whoami: an ordinary key': { method: 'GET', path: '/api/readonly/whoami' },
  'whoami: a legacy key': { method: 'GET', path: '/api/readonly/whoami', key: 'legacy' },
  'whoami: a child key': { method: 'GET', path: '/api/readonly/whoami', key: 'child' },
  'front-door: GET': { method: 'GET', path: '/api/readonly/front-door?x=1', headers: { 'x-forwarded-for': '203.0.113.7, 198.51.100.2' } },
  'no-ambient probe: the second call in a minute': { method: 'POST', path: '/api/readonly/no-ambient-probe', key: 'sqlOnly', repeat: 2 },

  // ── PUT / DELETE /api/scratch ──
  'scratch put: a new key': { method: 'PUT', path: '/api/scratch/capture/one', body: { v: '{"a":1}', meta: { by: 'capture' } }, affectedRows: 1 },
  'scratch put: an existing key': { method: 'PUT', path: '/api/scratch/capture/one', body: { v: 'second' }, affectedRows: 2 },
  'scratch put: the same value again': { method: 'PUT', path: '/api/scratch/capture/one', body: { v: 'second' }, affectedRows: 0 },
  'scratch put: a number': { method: 'PUT', path: '/api/scratch/capture/n', body: { v: 42 } },
  'scratch put: false': { method: 'PUT', path: '/api/scratch/capture/flag', body: { v: false, meta: null } },
  'scratch put: null with meta': { method: 'PUT', path: '/api/scratch/capture/empty', body: { v: null, meta: [1, 'two'] } },
  'scratch put: no body': { method: 'PUT', path: '/api/scratch/capture/nobody' },
  'scratch put: an object value': { method: 'PUT', path: '/api/scratch/capture/obj', body: { v: { a: 1 } } },
  'scratch put: an array value': { method: 'PUT', path: '/api/scratch/capture/arr', body: { v: [1, 2] } },
  'scratch put: a bad namespace': { method: 'PUT', path: '/api/scratch/bad.ns/one', body: { v: 'x' } },
  'scratch put: a key too long': { method: 'PUT', path: `/api/scratch/capture/${'k'.repeat(65)}`, body: { v: 'x' } },
  'scratch put: the table refuses': { method: 'PUT', path: '/api/scratch/capture/one', body: { v: 'x' }, scratchFails: engineError(1406, 'ER_DATA_TOO_LONG', "Data too long for column 'v' at row 1") },
  'scratch put: a sensitive key without the scratch scope': { method: 'PUT', path: '/api/scratch/capture/one', key: 'sensitive', body: { v: 'x' } },
  'scratch put: a legacy key': { method: 'PUT', path: '/api/scratch/capture/legacy', key: 'legacy', body: { v: 'x' } },
  'scratch delete: one key': { method: 'DELETE', path: '/api/scratch/capture/one', affectedRows: 1 },
  'scratch delete: a key that is not there': { method: 'DELETE', path: '/api/scratch/capture/gone', affectedRows: 0 },
  'scratch delete: a bad key': { method: 'DELETE', path: '/api/scratch/capture/bad%20key' },
  'scratch delete: the table refuses': { method: 'DELETE', path: '/api/scratch/capture/one', scratchFails: new Error('capture: lock wait timeout') },
  'scratch put: a forwarded address': { method: 'PUT', path: '/api/scratch/capture/fwd', body: { v: 'x' }, headers: { 'x-forwarded-for': '203.0.113.7, 198.51.100.2' } },
  'scratch put: a child key logs as itself': { method: 'PUT', path: '/api/scratch/capture/child', key: 'child', body: { v: 'x' } },
  'scratch put: the log row cannot be written': { method: 'PUT', path: '/api/scratch/capture/one', body: { v: 'x' }, logFails: true },
  'scratch delete: a forwarded address': { method: 'DELETE', path: '/api/scratch/capture/fwd', headers: { 'x-forwarded-for': '203.0.113.7, 198.51.100.2' }, affectedRows: 1 },
  'scratch delete: a child key, and the log row cannot be written': { method: 'DELETE', path: '/api/scratch/capture/child', key: 'child', logFails: true },
  'scratch wipe: a forwarded address': { method: 'DELETE', path: '/api/scratch/capture?confirm=1', headers: { 'x-forwarded-for': '203.0.113.7' }, affectedRows: 2 },
  'scratch wipe: confirmed': { method: 'DELETE', path: '/api/scratch/capture?confirm=1', affectedRows: 7 },
  'scratch wipe: not confirmed': { method: 'DELETE', path: '/api/scratch/capture' },
  'scratch wipe: a bad namespace': { method: 'DELETE', path: '/api/scratch/bad.ns?confirm=1' },
  'scratch wipe: the table refuses': { method: 'DELETE', path: '/api/scratch/capture?confirm=1', scratchFails: engineError(1205, 'ER_LOCK_WAIT_TIMEOUT', 'Lock wait timeout exceeded') },

  // ── POST /api/alert/it ──
  'alert: info': { method: 'POST', path: '/api/alert/it', body: good },
  'alert: warning is warn': { method: 'POST', path: '/api/alert/it', body: { ...good, subject: '  padded subject  ', severity: 'WARNING' } },
  'alert: critical, two phones': { method: 'POST', path: '/api/alert/it', body: { ...good, severity: 'critical' }, settings: { alert_critical_sms_to: '+15550100001, +15550100002', sms_staff_from: '+15550100009' } },
  'alert: critical, the default line': { method: 'POST', path: '/api/alert/it', body: { ...good, severity: 'critical' }, settings: { alert_critical_sms_to: '+15550100001', sms_default_from: '+15550100008' } },
  'alert: critical, no phone set': { method: 'POST', path: '/api/alert/it', body: { ...good, severity: 'critical' } },
  'alert: critical, no line to send from': { method: 'POST', path: '/api/alert/it', body: { ...good, severity: 'critical' }, settings: { alert_critical_sms_to: '+15550100001' } },
  'alert: critical, one phone fails': {
    method: 'POST', path: '/api/alert/it', body: { ...good, severity: 'critical' }, settings: { alert_critical_sms_to: '+15550100001,+15550100002', sms_staff_from: '+15550100009' },
    before() { phoneService.sendSms.mockRejectedValueOnce(new Error('capture: carrier refused')); },
  },
  'alert: critical, every phone fails': {
    method: 'POST', path: '/api/alert/it', body: { ...good, severity: 'critical' }, settings: { alert_critical_sms_to: '+15550100001', sms_staff_from: '+15550100009' },
    before() { phoneService.sendSms.mockRejectedValue(new Error('capture: carrier refused')); },
  },
  'alert: the mail fails': { method: 'POST', path: '/api/alert/it', body: good, before() { emailService.sendEmail.mockRejectedValue(new Error('capture: relay refused')); } },
  'alert: no sender configured': { method: 'POST', path: '/api/alert/it', body: good, settings: { alert_from_email: '' } },
  'alert: held while the firm is closed': { method: 'POST', path: '/api/alert/it', body: good, before() { emailService.sendEmail.mockResolvedValue({ held: true, reason: 'the firm is closed', until: '2031-01-06T13:00:00.000Z' }); } },
  'alert: several things wrong at once': { method: 'POST', path: '/api/alert/it', body: { subject: 'x'.repeat(201), message: '', severity: 'loud', channel: 'sms' } },
  'alert: no body': { method: 'POST', path: '/api/alert/it' },
  'alert: a subject that is not text': { method: 'POST', path: '/api/alert/it', body: { subject: { nested: true }, message: 'm' } },
  'alert: the eleventh in an hour': { method: 'POST', path: '/api/alert/it', body: good, repeat: 11 },
  'alert: a child spends its parent\'s budget': {
    method: 'POST', path: '/api/alert/it', key: 'child', body: good,
    async before() { currentDb = makeDb({}); mockState.db = currentDb; for (let i = 0; i < 10; i += 1) await call('POST', '/api/alert/it', { body: good }); },   // ten by the parent (key 91), then the child
  },
  'alert: from a forwarded address': { method: 'POST', path: '/api/alert/it', body: good, headers: { 'x-forwarded-for': '203.0.113.7, 198.51.100.2' } },
  'alert: a refusal from a forwarded address, by a child': { method: 'POST', path: '/api/alert/it', key: 'child', body: { subject: '', message: 'm' }, headers: { 'x-forwarded-for': '203.0.113.9' } },
  'alert: the audit row cannot be written': { method: 'POST', path: '/api/alert/it', body: good, auditFails: true },
  'alert: a message at its limit, a subject at its limit': { method: 'POST', path: '/api/alert/it', body: { subject: 's'.repeat(200), message: 'm'.repeat(10000), severity: 'warn' } },
  'alert: a message over its limit': { method: 'POST', path: '/api/alert/it', body: { subject: 'ok', message: 'm'.repeat(10001) } },
  'alert: critical, a long text is cut': { method: 'POST', path: '/api/alert/it', body: { subject: 'fire', message: 'x'.repeat(900), severity: 'critical' }, settings: { alert_critical_sms_to: '+15550100001', sms_staff_from: '+15550100009' } },
  'alert: critical, the phone setting cannot be read': { method: 'POST', path: '/api/alert/it', body: { ...good, severity: 'critical' }, settingFails: 'alert_critical_sms_to' },
  'alert: the sender falls back to the automations address': { method: 'POST', path: '/api/alert/it', body: good, settings: { alert_from_email: '' }, before() { process.env.AUTO_EMAIL = 'robot@example.test'; return () => { delete process.env.AUTO_EMAIL; }; } },
  // another tenant's key: the operator is told, through the platform handle, as the operator
  'alert: another tenant, info': { method: 'POST', path: '/api/alert/it', tenant: 'B', body: good, settings: { alert_from_email: 'tenant-two-own@example.test' } },
  'alert: another tenant, critical': { method: 'POST', path: '/api/alert/it', tenant: 'B', body: { ...good, severity: 'critical' }, platformSettings: { alert_critical_sms_to: '+15550100001', sms_staff_from: '+15550100009' } },
  'alert: another tenant, critical, the phone fails': {
    method: 'POST', path: '/api/alert/it', tenant: 'B', body: { ...good, severity: 'critical' }, platformSettings: { alert_critical_sms_to: '+15550100001', sms_staff_from: '+15550100009' },
    before() { phoneService.sendSms.mockRejectedValue(new Error('capture: carrier refused +15550100001')); },
  },
  'alert: another tenant, critical, no phone set': { method: 'POST', path: '/api/alert/it', tenant: 'B', body: { ...good, severity: 'critical' } },
  'alert: another tenant, the mail fails': { method: 'POST', path: '/api/alert/it', tenant: 'B', body: good, before() { emailService.sendEmail.mockRejectedValue(new Error('capture: relay refused operator-alerts@example.test')); } },
  'alert: another tenant, held': { method: 'POST', path: '/api/alert/it', tenant: 'B', body: good, before() { emailService.sendEmail.mockResolvedValue({ held: true, reason: 'the operator is closed', until: '2031-01-06T13:00:00.000Z' }); } },
  'alert: another tenant, the operator\'s hourly budget is spent': {
    method: 'POST', path: '/api/alert/it', tenant: 'B', body: good,
    before() { for (let i = 0; i < operatorNotice._test().BUDGET; i += 1) tenant.run(B, () => operatorNotice.asOperator({}, () => 1, { kind: 'alert' })); },
  },
  'alert: another tenant, another kind of notice does not spend the alert budget': {
    method: 'POST', path: '/api/alert/it', tenant: 'B', body: good,
    before() { for (let i = 0; i < operatorNotice._test().BUDGET; i += 1) tenant.run(B, () => operatorNotice.asOperator({}, () => 1, { kind: 'issue' })); },
  },
  'alert: another tenant, the operator cannot be reached': { method: 'POST', path: '/api/alert/it', tenant: 'B', body: good, platformFails: 'capture: the platform pool is down' },
  'alert: another tenant, the eleventh in an hour is its own key\'s': { method: 'POST', path: '/api/alert/it', tenant: 'B', body: good, repeat: 11 },
  'alert: the same key id on two tenants spends two budgets': {
    method: 'POST', path: '/api/alert/it', tenant: 'B', body: good,
    async before() { currentTenant = A; currentDb = makeDb({}); mockState.db = currentDb; for (let i = 0; i < 10; i += 1) await call('POST', '/api/alert/it', { body: good }); currentTenant = B; },   // ten by tenant A's key 91
  },
  'alert: a key without the alert scope': { method: 'POST', path: '/api/alert/it', key: 'sqlOnly', body: good },
  'alert: an unknown key': { method: 'POST', path: '/api/alert/it', body: good, noRow: true },
};

async function run(name) {
  const c = CASES[name];
  mockRo = c.ro || {};
  mockState.roB = c.roB || {};
  currentTenant = c.tenant === 'B' ? B : A;
  mockState.platform = makeDb({ settings: { alert_from_email: 'operator-alerts@example.test', ...(c.platformSettings || {}) } });
  mockState.platformFails = c.platformFails || null;
  operatorNotice._test({ reset: true });
  mockRoSent.length = 0;
  jest.clearAllMocks();
  const via = [];   // per send: the handle it went through and the tenant it was sent as
  const seen = (what) => async (db) => { via.push({ what, db: whichDb(db), as: (tenant.current() || {}).id ?? null }); return { ok: true }; };
  emailService.sendEmail.mockReset().mockImplementation(seen('mail'));
  phoneService.sendSms.mockReset().mockImplementation(seen('sms'));
  alertRouter._test.resetRateLimit();
  const errors = [];
  const warn = jest.spyOn(console, 'warn').mockImplementation((...a) => { errors.push('warn: ' + a.map(String).join(' ')); });
  const spy = jest.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.map((x) => (x instanceof Error ? `Error: ${x.message}` : String(x))).join(' ')); });
  currentDb = makeDb(c);
  mockState.db = currentDb;
  let after = null;
  let out;
  try {
    if (c.before) after = await c.before();
    currentDb = makeDb(c);   // what `before` sent is not part of the row
    mockState.db = currentDb;
    via.length = 0;
    emailService.sendEmail.mockClear(); phoneService.sendSms.mockClear();
    mockRoSent.length = 0;
    const key = c.key === null ? null : 'ycro_capture';
    for (let i = 0; i < (c.repeat || 1); i += 1) {
      if (i > 0) { await settle(); currentDb.writes.length = 0; mockRoSent.length = 0; emailService.sendEmail.mockClear(); phoneService.sendSms.mockClear(); }
      out = await call(c.method, c.path, { key, body: c.body, headers: c.headers });
    }
    await settle();
  } finally {
    if (typeof after === 'function') after();
    spy.mockRestore();
    warn.mockRestore();
  }
  return {
    status: out.status, headers: out.headers, body: maskMs(out.body),
    db: currentDb.writes, ro: mockRoSent.slice(),
    sends: [
      ...emailService.sendEmail.mock.calls.map(([, msg]) => ({ mail: msg })),
      ...phoneService.sendSms.mock.calls.map(([, from, to, text, opts]) => ({ sms: { from, to, text, opts } })),
    ],
    console: errors,
    // another tenant's rows also say where its notice went: the platform handle's writes, and each send's handle and tenant
    ...(c.tenant === 'B' ? { platform: mockState.platform.writes, via } : {}),
  };
}

/** What crossing JSON does to a row, so a replay compares like with like. */
const plain = (x) => JSON.parse(JSON.stringify(x));

const recorded = {};
const base = RECORD ? {} : JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
afterAll(() => { if (RECORD) fs.writeFileSync(FIXTURE, JSON.stringify(recorded, null, 1) + '\n'); });

describe('the session-key routes answer, log and send what they did on the base commit', () => {
  test.each(Object.keys(CASES))('%s', async (name) => {
    const row = plain(await run(name));
    if (RECORD) { recorded[name] = row; return; }
    expect(row).toEqual(base[name]);
  });

  test('the fixture holds these rows and no others', () => {
    if (RECORD) return;
    expect(Object.keys(base).filter((k) => k !== 'mcp logTool')).toEqual(Object.keys(CASES));
  });

  test('mcp logTool: the row an in-process tool leaves, and a refused INSERT thrown to its caller', async () => {
    const db = makeDb({});
    const req = (auth, headers) => ({ db, auth, ip: '203.0.113.7', headers });
    await mcpRoute.logTool(req({ keyId: 91, scopes: ['sql.ro', 'casey.review'] }, { 'user-agent': 'capture-agent/1.0' }), { tool: 'casey_review_chat', params: { chat_id: 23, user_id: 7, from_seq: 1, to_seq: null, limit: 40 }, rowCount: 5, durationMs: 12 });
    await mcpRoute.logTool(req({ keyId: 92, scopes: ['sql.ro', 'sql.ro.sensitive', 'casey.review'] }, {}), { tool: 'casey_review_chat', params: { chat_id: 999 }, status: 'not_found', durationMs: 1 });
    await mcpRoute.logTool({ ...req({ keyId: 93, scopes: null }, { 'user-agent': 'u'.repeat(600) }), ip: undefined }, { tool: 'casey_review_list', status: 'error', error: new Error('x'.repeat(2100)) });
    let thrown = null;
    try { await mcpRoute.logTool({ ...req({ keyId: 91, scopes: [] }, {}), db: makeDb({ logFails: true }) }, { tool: 'casey_review_list', params: {} }); } catch (e) { thrown = e.message; }
    const row = plain({ db: db.writes, thrown });
    if (RECORD) { recorded['mcp logTool'] = row; return; }
    expect(row).toEqual(base['mcp logTool']);
  });
});
