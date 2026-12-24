// tests/tenantKeys.chain.test.js
//
/**
 * Tenancy T4a — machine keys through the REAL server.js, with two registry
 * tenants by host. Each tenant has its own api_keys table; before T4 the
 * process kept ONE cache keyed by the key's hash, so a key looked up on one
 * tenant's host was accepted on the other's for the cache's life, and that
 * tenant's row id was then stamped onto the other's table.
 *
 *  - the same key string, valid on A: 200 on A's host, 401 on B's inside the
 *    TTL — B's own table was asked, and B's last_used_at is not written;
 *  - in the other direction too (a key of B on A's host), and a miss cached
 *    on one host does not refuse the key on the other;
 *  - the same ROW ID on both tenants: each tenant's first use writes its own
 *    last_used_at, on its own database;
 *  - the fan-out scope (T7's carry): the real mint and scope-edit routes
 *    refuse it on B's host with a 400 and write nothing; on A's they accept.
 *
 * tests/tenantCaches.auth.test.js proves each cache against a tenant the test
 * names. THIS file proves that server.js is what names it — from the host.
 *
 * HOW server.js LOADS HERE: the harness of tests/tokenTenant.chain.test.js —
 * `dotenv` mocked (.env is never read: on a dev machine 127.0.0.1:3306 is
 * production), the three startup/ pool modules are recorders, startup/init
 * and alert() are stubs, lib/tenant answers a second registry tenant for ONE
 * made-up host, lib/tenantDb gives that tenant a second recorder, and a PROBE
 * router (a virtual module) is mounted before the real routers.
 *
 * Every wait is bounded (AbortSignal on each fetch).
 * Mutation-checked by jest exit code (T4a report).
 *
 * Run: npx jest tests/tenantKeys.chain.test.js
 */
'use strict';

process.env.JWT_SECRET = 'tenant-keys-chain-test-secret';
delete process.env.JWT_VERSION;
delete process.env.SU_STEPUP;
delete process.env.INTERNAL_API_KEY;

jest.setTimeout(20000);

const mockPassword = 'correct horse';
const mockHash = (raw) => require('crypto').createHash('sha256').update(String(raw)).digest('hex');
// The colliding fixtures: K_SHARED is a row on A only; K_B is a row on B only; both rows have id 5.
const mockKeys = {
  main: { yck_chain_shared: { id: 5, label: 'A integration', scopes: null }, yck_chain_both: { id: 8, label: 'A wide', scopes: null } },
  second: { yck_chain_b: { id: 5, label: 'B integration', scopes: null }, yck_chain_both: { id: 8, label: 'B narrow', scopes: '["route:/__t4/elsewhere"]' } },
};
const mockPool = (name) => {
  const pool = {
    __pool: name,
    queries: [],
    query: async (sql, params = []) => {
      const f = String(sql).replace(/\s+/g, ' ').trim();
      pool.queries.push({ sql: f, params });
      if (/min_client_build/.test(f)) return [[{ value: '2026-01-02 03:04' }], []];
      if (/FROM users u .* WHERE u\.username = \?/.test(f)) {
        return [[{ user: 6, username: 'IT', user_type: 1, user_auth: 'authorized', roles: 'su,it', password_hash: require('bcrypt').hashSync(mockPassword, 4) }], []];
      }
      if (/^SELECT u\.password_version, s\.password_hash FROM users u .* WHERE u\.user = \?/.test(f)) return [[{ password_hash: require('bcrypt').hashSync(mockPassword, 4) }], []];
      if (/FROM api_keys WHERE key_hash = \?/.test(f)) {
        const raw = Object.keys(mockKeys[name] || {}).find((k) => mockHash(k) === params[0]);
        return [raw ? [{ revoked_at: null, expires_at: null, ...mockKeys[name][raw] }] : [], []];
      }
      if (/^SELECT id, revoked_at, expires_at, scopes FROM api_keys WHERE id = \?/.test(f)) return [[{ id: params[0], revoked_at: null, expires_at: null, scopes: '["route:/x"]' }], []];
      if (/^INSERT INTO api_keys/.test(f)) return [{ insertId: 41, affectedRows: 1 }, []];
      if (/^UPDATE api_keys/.test(f)) return [{ affectedRows: 1 }, []];
      return [[], []];
    },
    execute: async (...a) => pool.query(...a),
    withTransaction: async (fn) => fn(pool),
    getConnection: async () => ({ query: async () => [[], []], execute: async () => [[], []], release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
  };
  return pool;
};
const mockDb = mockPool('main');
const mockSecondDb = mockPool('second');
const mockRo = mockPool('readonly');
const mockReport = mockPool('report');

jest.mock('dotenv', () => ({ config: () => ({}) }));
jest.mock('../startup/db', () => mockDb);
jest.mock('../startup/dbReadonly', () => mockRo);
jest.mock('../startup/dbReport', () => mockReport);
jest.mock('../startup/init', () => jest.fn());
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: async () => ({ id: null }) }));

jest.mock('../lib/tenant', () => {
  const real = jest.requireActual('../lib/tenant');
  real._test({ add: { id: 2, slug: 'second' } });
  return real;
});
// T8c: which tenant a request is entered as is lib/frontDoor.js's; this suite is about what
// follows the entry, so the entry is the stub of tests/helpers/hostEntryStub.js (the host
// `tenant-two.test` → the second tenant; the real gate, told no request is loopback).
jest.mock('../lib/frontDoor', () => require('./helpers/hostEntryStub')());
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  return Object.freeze({ ...real, getDb: (t) => (t && t.id === 2 && require('../lib/tenant').isTenant(t) ? mockSecondDb : real.getDb(t)) });
});

const mockSeen = [];
jest.mock('../routes/__t4Probe.js', () => {
  const express = require('express');
  const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
  const router = express.Router();
  router.get('/__t4/key', jwtOrApiKey, (req, res) => { mockSeen.push({ tenant: req.tenant, db: req.db, auth: req.auth }); res.json({ ok: true, key_id: req.auth.key_id, label: req.auth.key_label }); });
  return router;
}, { virtual: true });

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const ROUTES = path.join(ROOT, 'routes');

const tenant = require('../lib/tenant');
const apiKeys = require('../lib/apiKeys');
const A = tenant.implicit();
const B = tenant.byId(2);
const HOSTS = { a: null, b: 'tenant-two.test' };

let app;
let server;
let base;

beforeAll((done) => {
  const hadGuards = global.__ycProcessGuards;
  global.__ycProcessGuards = true;             // server.js must not hang process handlers on jest
  const quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  const realReaddir = fs.readdirSync;
  const readdir = jest.spyOn(fs, 'readdirSync').mockImplementation((p, ...rest) => {
    const out = realReaddir.call(fs, p, ...rest);
    return rest.length === 0 && path.resolve(String(p)) === ROUTES ? ['__t4Probe.js', ...out] : out;
  });
  const listen = jest.spyOn(express.application, 'listen').mockImplementation(function captureApp() { app = this; return { close() {} }; });
  require('../lib/firmConfig')._test({ viaTenantDb: true });
  require('../lib/firmConfig')._test({ tenant: B, db: mockSecondDb });
  require('../lib/publicHosts')._test({ viaTenantDb: true });
  require('../lib/publicHosts')._test({ tenant: B, db: mockSecondDb });
  require('../lib/appBuild')._test({ viaPlatformDb: true });
  try {
    require('../server.js');
  } finally {
    listen.mockRestore();
    readdir.mockRestore();
    quiet.forEach((s) => s.mockRestore());
    global.__ycProcessGuards = hadGuards;
  }
  server = http.createServer(app).listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
}, 60000);

afterAll((done) => {
  if (!server) return done();
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(() => done());
});

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  mockSeen.length = 0;
  mockDb.queries.length = 0;
  mockSecondDb.queries.length = 0;
  apiKeys.invalidateCache();
  apiKeys._touchedForTests.clear();
});
afterEach(() => { jest.restoreAllMocks(); });

let ipN = 0;
async function send(on, method, pathname, { key, token, elevation, body } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(HOSTS[on] ? { 'x-original-host': HOSTS[on] } : {}),
      ...(key ? { 'x-api-key': key } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(elevation ? { 'x-su-elevation': elevation } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      'x-forwarded-for': `10.9.${Math.floor(++ipN / 250)}.${ipN % 250}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
  return { status: res.status, text, json };
}
const lookups = (pool) => pool.queries.filter((q) => /FROM api_keys WHERE key_hash = \?/.test(q.sql));
const touches = (pool) => pool.queries.filter((q) => /^UPDATE api_keys SET last_used_at/.test(q.sql)).map((q) => q.params);
const keyWrites = (pool) => pool.queries.filter((q) => /^(INSERT INTO|UPDATE) api_keys/.test(q.sql) && !/last_used_at/.test(q.sql));

describe('the load', () => {
  test('server.js itself was loaded, and each host reaches the probe with its own tenant and database', async () => {
    expect(typeof app).toBe('function');
    expect((await send('a', 'GET', '/__t4/key', { key: 'yck_chain_shared' })).status).toBe(200);
    expect((await send('b', 'GET', '/__t4/key', { key: 'yck_chain_b' })).status).toBe(200);
    expect(mockSeen.map((s) => [s.tenant, s.db])).toEqual([[A, mockDb], [B, mockSecondDb]]);
  });
});

describe('a machine key belongs to the tenant whose table holds it', () => {
  test('valid on A: 200 on A\'s host; the SAME string on B\'s host inside the TTL is 401 — B\'s table was asked, and nothing is stamped on it', async () => {
    const onA = await send('a', 'GET', '/__t4/key', { key: 'yck_chain_shared' });
    expect([onA.status, onA.json]).toEqual([200, { ok: true, key_id: 5, label: 'A integration' }]);
    const onB = await send('b', 'GET', '/__t4/key', { key: 'yck_chain_shared' });
    expect([onB.status, onB.json]).toEqual([401, { error: 'Unauthorized' }]);            // an unknown key, no Bearer: the ordinary 401
    expect(mockSeen).toHaveLength(1);                       // B's handler never ran
    expect(lookups(mockSecondDb)).toHaveLength(1);          // B's own table said no
    expect(touches(mockSecondDb)).toEqual([]);              // A's row id 5 was not stamped onto B's row 5
    expect(touches(mockDb)).toEqual([[5]]);
    // and it stays that way while both answers are cached
    expect((await send('b', 'GET', '/__t4/key', { key: 'yck_chain_shared' })).status).toBe(401);
    expect((await send('a', 'GET', '/__t4/key', { key: 'yck_chain_shared' })).status).toBe(200);
    expect(lookups(mockDb)).toHaveLength(1);
    expect(lookups(mockSecondDb)).toHaveLength(1);
  });

  test('the other direction: a key of B is 401 on A\'s host, 200 on its own — and a miss cached on A does not refuse it on B', async () => {
    expect((await send('a', 'GET', '/__t4/key', { key: 'yck_chain_b' })).status).toBe(401);
    const onB = await send('b', 'GET', '/__t4/key', { key: 'yck_chain_b' });
    expect([onB.status, onB.json]).toEqual([200, { ok: true, key_id: 5, label: 'B integration' }]);
    expect(touches(mockDb)).toEqual([]);
    expect(touches(mockSecondDb)).toEqual([[5]]);
  });

  test('the same ROW ID on both tenants: A\'s use of its row 5 does not swallow B\'s last_used_at write for B\'s row 5', async () => {
    expect((await send('a', 'GET', '/__t4/key', { key: 'yck_chain_shared' })).status).toBe(200);
    expect((await send('b', 'GET', '/__t4/key', { key: 'yck_chain_b' })).status).toBe(200);
    expect(touches(mockDb)).toEqual([[5]]);
    expect(touches(mockSecondDb)).toEqual([[5]]);
  });

  test('the same string a row on BOTH: each host answers with its own row — B\'s narrower scopes are enforced on B, A\'s full surface stays on A', async () => {
    const onA = await send('a', 'GET', '/__t4/key', { key: 'yck_chain_both' });
    expect([onA.status, onA.json && onA.json.label]).toEqual([200, 'A wide']);
    const onB = await send('b', 'GET', '/__t4/key', { key: 'yck_chain_both' });
    expect([onB.status, onB.json]).toEqual([403, { error: 'API key is not scoped for this route', path: '/__t4/key' }]);
    expect((await send('a', 'GET', '/__t4/key', { key: 'yck_chain_both' })).status).toBe(200);
  });
});

describe('the fan-out scope is the platform tenant\'s to hold', () => {
  const staff = {};
  beforeAll(async () => {
    for (const on of ['a', 'b']) {
      const login = await send(on, 'POST', '/login', { body: { username: 'IT', password: mockPassword } });
      const token = login.json && login.json.token;
      const elev = await send(on, 'POST', '/admin/elevate', { token, body: { password: mockPassword } });
      staff[on] = { token, elevation: elev.json && elev.json.token };
    }
  });

  test('the real mint route: 400 on B\'s host and nothing written; accepted on A\'s', async () => {
    for (const on of ['a', 'b']) expect([typeof staff[on].token, typeof staff[on].elevation]).toEqual(['string', 'string']);
    const body = { label: 'scheduler', scopes: ['route:/process-jobs', 'tick.fanout'] };
    const onB = await send('b', 'POST', '/api/api-keys', { ...staff.b, body });
    expect([onB.status, onB.json]).toEqual([400, { status: 'error', message: "tick.fanout runs every tenant's tick: only a key of the platform's own tenant may hold it" }]);
    expect(keyWrites(mockSecondDb)).toEqual([]);
    // B may still mint a key without it
    expect((await send('b', 'POST', '/api/api-keys', { ...staff.b, body: { label: 'plain', scopes: ['route:/process-jobs'] } })).status).toBe(200);
    expect(keyWrites(mockSecondDb)).toHaveLength(1);
    const onA = await send('a', 'POST', '/api/api-keys', { ...staff.a, body });
    expect([onA.status, onA.json && onA.json.scopes]).toEqual([200, ['route:/process-jobs', 'tick.fanout']]);
    expect(keyWrites(mockDb)).toHaveLength(1);
  });

  test('the real scope-edit route: the same refusal on B\'s host, before the row is read', async () => {
    const body = { scopes: ['route:/process-jobs', 'tick.fanout'] };
    const onB = await send('b', 'PATCH', '/api/api-keys/7', { ...staff.b, body });
    expect([onB.status, onB.json && onB.json.message]).toEqual([400, "tick.fanout runs every tenant's tick: only a key of the platform's own tenant may hold it"]);
    expect(mockSecondDb.queries.filter((q) => /FROM api_keys WHERE id = \?/.test(q.sql))).toEqual([]);
    expect(keyWrites(mockSecondDb)).toEqual([]);
    const onA = await send('a', 'PATCH', '/api/api-keys/7', { ...staff.a, body });
    expect([onA.status, onA.json && onA.json.after]).toEqual([200, { scopes: ['route:/process-jobs', 'tick.fanout'] }]);
    expect(keyWrites(mockDb)).toHaveLength(1);
  });
});
