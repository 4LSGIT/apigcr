// tests/tenantEntry.stack.test.js
//
/**
 * Tenancy T8c — the request entry through the REAL server.js, over REAL
 * sockets, with a registry that holds three tenants:
 *   1  the implicit tenant (its own host list from its own `hosts` table)
 *   2  active, with two names in tenant_hosts
 *   3  provisioning, with one name — HELD
 *
 * server.js is loaded the way tests/tenantRegistry.chain.test.js loads it with
 * the switch set: dotenv, the three pool modules, startup/init and
 * startup/dbMaster mocked (no test opens a pool; the registry stand-in holds
 * NO tenant_credentials row, so tenant 2 has no database — lib/tenantDb
 * answers TENANT_DB_UNAVAILABLE, reason no_credentials, and offers no seam
 * that would hand it a pool — and nothing here is about what a tenant's
 * routes then read; its host list and settings are given through the
 * publicHosts / firmConfig seams after the first test), express's listen
 * replaced. The
 * suite serves the app itself on every interface: a request to 127.0.0.1
 * arrives on a socket lib/frontDoor.isLoopback() calls loopback, a request to
 * the machine's own non-loopback address on one it does not. Nothing about
 * the socket is faked, and no `loopback` seam is passed: server.js mounts the
 * gate and the entry with their defaults. A machine with no non-loopback
 * address fails the suite by name — it is never skipped.
 *
 * THE TAP is the real maintenance gate with a recorder in front of it — the
 * first middleware behind the entry this suite can reach without touching
 * server.js. It records, for EVERY request that got that far: the path,
 * req.tenant's id, the ambient tenant's id, and which of the three carried
 * headers were still on the request. /__t8c/tap is answered there.
 *
 * Then the three real loopback callers (services/mcp/tools.js,
 * services/casey/tools/api_get.js, services/casey/tools/issueReportPost.js),
 * with real fetch, against this server: the tenant in their ctx is the tenant
 * their request is entered as.
 *
 * And the sentinel: the process's nonce appears in no log line, no alert, no
 * env var and nothing a handler could read.
 *
 * The secret is a fixture; `.example.test` names are made up. Every request
 * is bounded (5 s); the one wait loop has a cap.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'tenant-entry-stack-test-secret';
jest.setTimeout(60000);

const http = require('http');
const os = require('os');

const SECRET = 'test-front-door-secret-AAAA';
const ORIGIN = 'origin-1.example.test';

const mockSettings = { app_url: 'https://app.4lsg.com', front_door_mode: 'accept', front_door_secret: SECRET };
const mockHostRows = [
  { id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
  { id: 2, hostname: '4lsg.yisracase.com', role: 'app', is_primary: 0, redirect_to_primary: 0, brand_id: null },
];
const mockTwoHostRows = [
  { id: 1, hostname: 'two.example.test', role: 'app', is_primary: 1, redirect_to_primary: 0, brand_id: null },
  { id: 2, hostname: 'pages.two.example.test', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
];
const mockPool = (name) => {
  const pool = {
    __pool: name,
    query: async (sql) => {
      const s = String(sql && sql.sql ? sql.sql : sql);
      if (/min_client_build/.test(s)) return [[{ value: '2026-01-02 03:04' }], []];
      if (/FROM app_settings WHERE `key` IN/.test(s)) return [Object.entries(mockSettings).map(([key, value]) => ({ key, value })), []];
      if (/FROM hosts\b/.test(s)) return [mockHostRows.map((h) => ({ ...h })), []];
      return [[], []];
    },
    execute: async () => [[], []],
    withTransaction: async (fn) => fn(pool),
    getConnection: async () => ({ query: async () => [[], []], execute: async () => [[], []], release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
  };
  return pool;
};
const mockDb = mockPool('main');
const mockRo = mockPool('readonly');
const mockReport = mockPool('report');

const mockRow = (id, slug, db_name, status = 'active') => ({ id, slug, db_name, status, credential_ref: null });
const mockHost = (hostname, tenant_id, role = 'app', kind = 'platform', status = 'active') => ({ hostname, tenant_id, role, kind, status });
const mockMaster = {
  tenants: [mockRow(1, '4lsg', 'yc_one'), mockRow(2, 'two', 'yc_two'), mockRow(3, 'three', 'yc_three', 'provisioning')],
  hosts: [
    mockHost('app.4lsg.com', 1),
    mockHost('two.example.test', 2),
    mockHost('pages.two.example.test', 2, 'public', 'custom'),
    mockHost('three.example.test', 3),
  ],
};

jest.mock('dotenv', () => ({ config: () => ({}) }));
jest.mock('../startup/db', () => mockDb);
jest.mock('../startup/dbReadonly', () => mockRo);
jest.mock('../startup/dbReport', () => mockReport);
jest.mock('../startup/init', () => jest.fn());
jest.mock('../startup/dbMaster', () => {
  const query = async (arg) => {
    if (/^START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY$|^COMMIT$/.test(arg.sql)) return [{}, undefined];
    if (/FROM tenant_hosts ORDER BY hostname$/.test(arg.sql)) return [mockMaster.hosts.map((r) => ({ ...r })), []];
    if (/^SELECT COUNT\(\*\) AS n FROM information_schema\.columns WHERE /.test(arg.sql)) return [[{ n: 1 }], []];   // the doc_bucket column is there
    if (/FROM tenants ORDER BY id$/.test(arg.sql)) return [mockMaster.tenants.map((r) => ({ ...r })), []];
    if (/FROM tenant_credentials ORDER BY tenant_id, role$/.test(arg.sql)) return [[], []];     // T8b's third read: no tenant has an account
    throw new Error('unscripted registry statement');
  };
  return {
    query: async () => { throw new Error('the loader must read on a connection'); },
    getConnection: async () => ({ query, release() {}, destroy() {} }),
  };
});
const mockAlerts = [];
jest.mock('../lib/alerting', () => ({
  ...jest.requireActual('../lib/alerting'),
  alert: async (db, o) => { mockAlerts.push(o); return { id: null }; },
}));

const mockTaps = [];
jest.mock('../lib/maintenance', () => {
  const real = jest.requireActual('../lib/maintenance');
  return {
    ...real,
    gate: (...args) => {
      const gate = real.gate(...args);
      return function tappedMaintenanceGate(req, res, next) {
        const names = new Set([...Object.keys(req.headers), ...req.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase())]);
        let ambient = null;
        try { ambient = require('../lib/tenant').current().id; } catch (_) { /* no ambient */ }
        const seen = {
          handler: 'tap',
          method: req.method,
          path: req.path,
          tenant: req.tenant ? req.tenant.id : null,
          ambient,
          socket: req.socket.remoteAddress,
          leaked: ['x-yc-front-door', 'x-yc-tenant', 'x-yc-tenant-proof'].filter((n) => names.has(n)),
          everything: JSON.stringify([req.headers, req.rawHeaders, req.url]),
        };
        mockTaps.push(seen);
        if (req.path !== '/__t8c/tap') return gate(req, res, next);
        const { everything, ...answer } = seen;   // eslint-disable-line no-unused-vars
        return res.json(answer);
      };
    },
  };
});

const express = require('express');
const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');
const frontDoor = require('../lib/frontDoor');
const loopbackTenant = require('../lib/loopbackTenant');
const reg = require('../lib/tenantRegistry');

const ENV = ['FRONT_DOOR_MODE', 'FRONT_DOOR_SECRET', 'MASTER_DATABASE', 'MASTER_DB_USER', 'MASTER_DB_PASSWORD', 'MASTER_CREDENTIALS_KEY', 'TENANT_SLUG', 'database'];
const kept = {};
const printed = [];
let app, server, port, direct, spies, ONE, TWO;

/** A local address that is NOT loopback to lib/frontDoor.isLoopback, or null. */
function directAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (!a.internal && a.family === 'IPv4') return a.address;
  }
  // No fallback: a 127/8 alias would arrive FROM 127.0.0.1 and prove nothing.
  return null;
}
const NO_DIRECT = 'this machine has no non-internal IPv4 address: the non-loopback requests cannot be made here (the suite is never skipped)';

beforeAll(async () => {
  for (const k of ENV) { kept[k] = process.env[k]; delete process.env[k]; }
  process.env.MASTER_DATABASE = 'yc_master';
  const hadGuards = global.__ycProcessGuards;
  global.__ycProcessGuards = true;
  // every line the process prints, for the whole suite: the sentinel reads them at the end
  spies = ['log', 'warn', 'error', 'info', 'debug'].map((m) => jest.spyOn(console, m).mockImplementation((...a) => {
    printed.push(a.map((x) => (x instanceof Error ? `${x.stack}` : typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  }));
  const listen = jest.spyOn(express.application, 'listen').mockImplementation(function captureApp() { app = this; return { close() {} }; });
  firmConfig._test({ viaTenantDb: true });
  publicHosts._test({ viaTenantDb: true });
  require('../lib/appBuild')._test({ viaPlatformDb: true });
  reg._test({ viaMaster: true });
  try {
    require('../server.js');
    const end = Date.now() + 10000;                    // listen() runs once the registry's first load is in
    while (!app) {
      if (Date.now() > end) throw new Error('server.js never reached listen()');
      await new Promise((r) => setImmediate(r));
    }
  } finally {
    listen.mockRestore();
    global.__ycProcessGuards = hadGuards;
  }
  ONE = tenant.implicit();
  TWO = tenant.byId(2);
  await publicHosts.forTenant(ONE).prime();
  await firmConfig.prime(ONE);
  await new Promise((resolve) => { server = http.createServer(app).listen(0, () => { port = server.address().port; resolve(); }); });
  direct = directAddress();
  if (!direct) throw new Error(NO_DIRECT);
});

afterAll(async () => {
  reg._test({ stop: true });
  for (const k of ENV) { if (kept[k] === undefined) delete process.env[k]; else process.env[k] = kept[k]; }
  (spies || []).forEach((s) => s.mockRestore());
  if (!server) return;
  if (server.closeAllConnections) server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => { mockTaps.length = 0; frontDoor._test({ reset: true }); });

function call(address, headers, { method = 'GET', p = '/__t8c/tap' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: address, port, path: p, method, headers, timeout: 5000, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}
const door = { 'x-yc-front-door': SECRET };
const viaDoor = (name, headers = {}, opts) => call(direct, { host: ORIGIN, 'x-original-host': name, ...door, ...headers }, opts);
const onLoopback = (headers = {}, opts) => call('127.0.0.1', { host: `127.0.0.1:${port}`, ...headers }, opts);
function bytes(r) {
  const headers = { ...r.headers };
  delete headers.date;
  return { status: r.status, headers, text: r.text };
}
async function setMode(word) {
  mockSettings.front_door_mode = word;
  await firmConfig.prime(ONE);
  frontDoor._test({ reset: true });
}
const tapped = (r, id, socketIsLoopback) => {
  expect(r.status).toBe(200);
  expect(r.json).toEqual(expect.objectContaining({ handler: 'tap', tenant: id, ambient: id, leaked: [] }));
  expect(frontDoor.isLoopback({ socket: { remoteAddress: r.json.socket } })).toBe(socketIsLoopback);
};

test('the stack is what it says: the registry is on, three rows, two live tenants, a real socket of each kind', async () => {
  expect(reg.enabled()).toBe(true);
  expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
  expect(tenant.soleOrNull()).toBeNull();
  expect(tenant.ownerOfHost('two.example.test')).toEqual({ kind: 'tenant', tenant: TWO });
  expect(tenant.ownerOfHost('three.example.test')).toEqual({ kind: 'held', tenantId: 3 });
  expect(tenant.ownerOfHost('app.4lsg.com')).toEqual({ kind: 'none' });
  expect(direct).toEqual(expect.any(String));
  expect(frontDoor.isLoopback({ socket: { remoteAddress: direct } })).toBe(false);
  await setMode('accept');
  expect(frontDoor.modeOf({ headers: {} })).toBe('accept');
});

test('A TENANT WITH NO DATABASE ACCOUNT — a registry row and no credential row: its name from the door, and its own self-call, are 503 + Retry-After, entered as nobody', async () => {
  expect(publicHosts.forTenant(TWO).isReady()).toBe(true);        // server.js's hook started its load; it has no database to ask: an EMPTY list
  expect(publicHosts.forTenant(TWO).appHosts()).toEqual([]);
  expect(() => require('../lib/tenantDb').getDb(TWO)).toThrow(expect.objectContaining({ code: 'TENANT_DB_UNAVAILABLE', reason: 'no_credentials', tenantId: 2 }));
  for (const r of [await viaDoor('two.example.test'), await onLoopback(loopbackTenant.headersFor(TWO))]) {
    expect([r.status, r.headers['retry-after'], r.text]).toEqual([503, '2', 'Service Unavailable']);
  }
  // given a host list but still no settings: the same
  publicHosts._test({ tenant: TWO, rows: mockTwoHostRows });
  const r = await viaDoor('two.example.test');
  expect([r.status, r.headers['retry-after']]).toEqual([503, '2']);
  expect(mockTaps).toEqual([]);
  tapped(await viaDoor('app.4lsg.com'), 1, false);                 // tenant 1 is not held up by any of it
  // THE REST OF THIS SUITE gives tenant 2 what its own database would: a host list and settings its entry can read.
  firmConfig._test({ tenant: TWO, db: { query: async () => [[]] }, resetCache: true });
  tapped(await viaDoor('two.example.test'), 2, false);
});

describe.each(['accept', 'enforce'])('mode %s', (word) => {
  beforeAll(() => setMode(word));

  test('from the door, each tenant\'s name reaches ITS tenant\'s ambient', async () => {
    tapped(await viaDoor('two.example.test'), 2, false);
    tapped(await viaDoor('pages.two.example.test'), 2, false);
    tapped(await viaDoor('app.4lsg.com'), 1, false);
    tapped(await viaDoor('4lsg.com'), 1, false);
    tapped(await viaDoor('4lsg.yisracase.com'), 1, false);
    expect(mockTaps.map((t) => [t.tenant, t.ambient])).toEqual([[2, 2], [2, 2], [1, 1], [1, 1], [1, 1]]);
  });

  test('the provisioning tenant\'s name, and tenant 2\'s name not from the door: the unknown-host 421 to the byte, and nothing behind the gate ran', async () => {
    const unknown = await viaDoor('nobody.example.test');
    expect(unknown.status).toBe(421);
    expect(unknown.headers['x-yc-refused']).toBe('unknown-host');
    expect(unknown.text).toBe('Misdirected Request');
    const ref = bytes(unknown);
    expect(bytes(await viaDoor('three.example.test'))).toEqual(ref);
    expect(bytes(await call(direct, { host: 'two.example.test' }, { method: 'POST', p: '/process-jobs' }))).toEqual(ref);
    const directCalls = [
      await call(direct, { host: 'three.example.test' }),
      await call(direct, { host: 'two.example.test' }),
      await call(direct, { host: 'nobody.example.test' }),
    ];
    if (word === 'enforce') {
      // the 403 comes BEFORE the tenant judgement: a direct caller cannot tell a held name, a tenant's name and an unknown one apart
      expect(directCalls.map((r) => r.status)).toEqual([403, 403, 403]);
      expect(bytes(directCalls[0])).toEqual(bytes(directCalls[2]));
      expect(bytes(directCalls[1])).toEqual(bytes(directCalls[2]));
    } else {
      expect(bytes(directCalls[0])).toEqual(ref);
      expect(bytes(directCalls[1])).toEqual(ref);
      expect(directCalls[2].status).toBe(200);
      mockTaps.length = 0;
    }
    // a door claim that does not verify, with two tenants: 503 (accept), the same 403 (enforce) — never tenant 1 on the raw Host
    for (const name of ['two.example.test', 'app.4lsg.com', 'nobody.example.test']) {
      const claimed = await call(direct, { host: ORIGIN, 'x-original-host': name, 'x-yc-front-door': 'not-the-secret' });
      expect([name, claimed.status, claimed.headers['retry-after']]).toEqual(word === 'enforce' ? [name, 403, undefined] : [name, 503, '2']);
    }
    expect(mockTaps).toEqual([]);
  });

  test('NOT loopback: x-yc-tenant on tenant 1\'s host is tenant 1 — with this process\'s own proof too — and reaches no handler', async () => {
    const pair = loopbackTenant.headersFor(TWO);
    tapped(await viaDoor('app.4lsg.com', { 'x-yc-tenant': '2' }), 1, false);
    tapped(await viaDoor('app.4lsg.com', pair), 1, false);
    const bare = await call(direct, { host: 'app.4lsg.com', ...pair });
    if (word === 'accept') tapped(bare, 1, false); else expect(bare.status).toBe(403);
    expect(mockTaps.every((t) => t.tenant === 1 && t.leaked.length === 0)).toBe(true);
  });

  test('loopback: no proof or a wrong one is refused; the proof enters the named tenant; naming nobody is refused', async () => {
    const ref = bytes(await viaDoor('nobody.example.test'));
    const pair = loopbackTenant.headersFor(TWO);
    const proof = pair['x-yc-tenant-proof'];
    const wrong = proof.slice(0, -1) + (proof.endsWith('0') ? '1' : '0');
    expect(bytes(await onLoopback({ 'x-yc-tenant': '2' }))).toEqual(ref);
    expect(bytes(await onLoopback({ 'x-yc-tenant': '2', 'x-yc-tenant-proof': wrong }))).toEqual(ref);
    expect(bytes(await onLoopback({ 'x-yc-tenant': '3', 'x-yc-tenant-proof': proof }))).toEqual(ref);
    expect(bytes(await onLoopback({ 'x-yc-tenant-proof': proof }))).toEqual(ref);
    expect(bytes(await onLoopback({}))).toEqual(ref);
    expect(bytes(await onLoopback({ host: 'app.4lsg.com' }))).toEqual(ref);
    expect(mockTaps).toEqual([]);
    tapped(await onLoopback(pair), 2, true);
    tapped(await onLoopback(loopbackTenant.headersFor(ONE)), 1, true);
    tapped(await onLoopback({ ...pair, host: 'app.4lsg.com' }), 2, true);
    expect(mockTaps.map((t) => t.leaked)).toEqual([[], [], []]);
  });
});

describe('mode off', () => {
  beforeAll(() => setMode('off'));

  test('another tenant\'s name in any of the three headers is refused; tenant 1\'s requests are tenant 1\'s; a proven self-call still enters its tenant', async () => {
    await setMode('accept');
    const ref = bytes(await viaDoor('nobody.example.test'));
    await setMode('off');
    for (const headers of [
      { host: 'two.example.test' }, { host: ORIGIN, 'x-original-host': 'two.example.test' }, { host: ORIGIN, 'x-forwarded-host': 'two.example.test' },
      { host: 'three.example.test' }, { host: ORIGIN, 'x-original-host': 'three.example.test', ...door },
    ]) {
      expect(bytes(await call(direct, headers))).toEqual(ref);
    }
    expect(mockTaps).toEqual([]);
    tapped(await call(direct, { host: ORIGIN }), 1, false);
    tapped(await call(direct, { host: 'app.4lsg.com', ...loopbackTenant.headersFor(TWO) }), 1, false);
    tapped(await onLoopback(loopbackTenant.headersFor(TWO)), 2, true);
    expect(bytes(await onLoopback({}))).toEqual(ref);
  });
});

describe('the three real loopback callers, with real fetch, against this server', () => {
  beforeAll(() => setMode('accept'));

  const ctxFor = (t) => ({ tenant: t, port, app, headers: { authorization: 'Bearer not-a-token' }, rawKey: 'not-a-key', auth: {}, ip: null, via: 'test', timeoutMs: 5000 });
  const landed = () => mockTaps.map((t) => [t.method, t.path, t.tenant, t.ambient, t.leaked.length]);

  test('services/mcp/tools.js loopback(): entered as the ctx\'s tenant; with no tenant in the ctx it is refused, never guessed', async () => {
    const mcp = require('../services/mcp/tools');
    const two = await mcp.loopback(ctxFor(TWO), 'GET', '/__t8c/tap');
    expect([two.status, two.json.tenant, two.json.ambient]).toEqual([200, 2, 2]);
    expect(frontDoor.isLoopback({ socket: { remoteAddress: two.json.socket } })).toBe(true);
    const one = await mcp.loopback(ctxFor(ONE), 'GET', '/__t8c/tap');
    expect([one.status, one.json.tenant, one.json.ambient]).toEqual([200, 1, 1]);
    expect(landed()).toEqual([['GET', '/__t8c/tap', 2, 2, 0], ['GET', '/__t8c/tap', 1, 1, 0]]);
    const none = await mcp.loopback(ctxFor(undefined), 'GET', '/__t8c/tap');
    expect(none.status).toBe(421);
    const lookalike = await mcp.loopback(ctxFor({ id: 2, slug: 'two' }), 'GET', '/__t8c/tap');   // identity, never shape
    expect(lookalike.status).toBe(421);
    expect(landed()).toHaveLength(2);
  });

  test('services/casey/tools/issueReportPost.js postReport(): its POST is entered as the ctx\'s tenant', async () => {
    const { postReport } = require('../services/casey/tools/issueReportPost');
    for (const t of [TWO, ONE]) {
      await postReport(ctxFor(t), { kind: 'bug', note: 'x' }, { failCode: 'REPORT_FAILED', timeoutMessage: 'timed out' }).catch(() => {});   // the route refuses the made-up token: only the entry is under test
    }
    expect(landed()).toEqual([['POST', '/api/issue-reports', 2, 2, 0], ['POST', '/api/issue-reports', 1, 1, 0]]);
    mockTaps.length = 0;
    await postReport(ctxFor(undefined), { kind: 'bug', note: 'x' }, { failCode: 'REPORT_FAILED', timeoutMessage: 'timed out' }).catch(() => {});
    expect(landed()).toEqual([]);
  });

  test('services/casey/tools/api_get.js: its GET is entered as the ctx\'s tenant', async () => {
    const apiGet = require('../services/casey/tools/api_get');
    const catalog = require('../lib/routeCatalog');
    const cat = catalog.catalogFor(app);
    const route = cat.rows.find((r) => r.method === 'GET' && r.autoGet && !/[:*(]/.test(r.path) && catalog.findRoute(cat, 'GET', r.path) === r);
    expect(route).toBeTruthy();                        // an auto-runnable staff GET with no parameter
    for (const t of [TWO, ONE]) {
      await apiGet.run(ctxFor(t), { path: route.path }).catch(() => {});
    }
    expect(landed()).toEqual([['GET', route.path, 2, 2, 0], ['GET', route.path, 1, 1, 0]]);
    mockTaps.length = 0;
    await apiGet.run(ctxFor(undefined), { path: route.path }).catch(() => {});
    expect(landed()).toEqual([]);
  });
});

test('the sentinel: the nonce is in no log line, no alert, no env var, and nothing a handler could read — and the refusals were logged', async () => {
  const proof = loopbackTenant.headersFor(TWO)['x-yc-tenant-proof'];
  expect(proof).toMatch(/^[0-9a-f]{64}$/);
  await setMode('accept');
  mockTaps.length = 0;
  await onLoopback(loopbackTenant.headersFor(TWO));
  await onLoopback(loopbackTenant.headersFor(TWO), { p: '/api/healthz' });
  await onLoopback(loopbackTenant.headersFor(TWO), { p: '/t8c-nope/zz' });
  await onLoopback({ 'x-yc-tenant': '2', 'x-yc-tenant-proof': proof.slice(0, 63) });
  expect(mockTaps.length).toBeGreaterThanOrEqual(1);
  const half = proof.slice(0, 32);
  const haystacks = {
    printed: printed.join('\n'),
    alerts: JSON.stringify(mockAlerts),
    env: JSON.stringify(process.env),
    handlers: mockTaps.map((t) => t.everything).join('\n'),
    childOptions: JSON.stringify(require('../lib/customCodeRunner').customCodeChildOptions()),
    argv: JSON.stringify([process.argv, process.execArgv]),
  };
  for (const [where, text] of Object.entries(haystacks)) {
    expect([where, text.includes(proof), text.includes(half)]).toEqual([where, false, false]);
  }
  // not vacuous: the log was really collected, and it holds this suite's refusals
  expect(haystacks.printed).toMatch(/\[frontDoor\] refused \(421\) at the gate: self_call_unproven/);
  expect(haystacks.printed).toMatch(/\[frontDoor\] refused \(421\) at the gate: held_name, tenant 3, host three\.example\.test/);
  expect(haystacks.printed).toMatch(/\[tenantRegistry\] loaded/);
});
