// tests/tenantEntry.test.js
//
/**
 * Tenancy T8c — WHICH TENANT A REQUEST IS ENTERED AS, on the real code and no
 * database: lib/frontDoor.js tenantVerdict / the gate / tenantEntry over the
 * real lib/tenant.js registry (loads installed through claimRegistry().apply,
 * the function lib/tenantRegistry.js calls), the real lib/publicHosts.js and
 * lib/firmConfig.js caches on fake handles, and the real lib/loopbackTenant.js.
 * Nothing under test is mocked; lib/alerting is (it writes a row), and
 * lib/platformDb with it.
 *
 * THREE apps, so that the gate and the entry are each proven ALONE (either
 * one's refusal can be removed and the other still refuses — and a mutation of
 * either is seen):
 *   full       trust proxy → the gate → the entry → a tap     (server.js order)
 *   gateOnly   trust proxy → the gate → a tap
 *   entryOnly  trust proxy → the entry → a tap
 * Every jest request arrives over loopback, so the `loopback` seam of both is
 * a test header (x-test-loopback: 1); the REAL socket rule is the verdict
 * table at the end (fake requests) and tests/tenantEntry.stack.test.js (real
 * sockets). Requests go out through node's http module: fetch cannot set Host.
 * Every wait is bounded. The secret is a fixture; `.example.test` names are
 * made up.
 *
 * Mutation-checked by jest exit code (T8c report).
 */
'use strict';

jest.mock('../lib/alerting', () => ({ alert: jest.fn() }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }) }));

const http = require('http');
const express = require('express');

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');
const frontDoor = require('../lib/frontDoor');
const loopbackTenant = require('../lib/loopbackTenant');
const alerting = require('../lib/alerting');

const SECRET = 'test-front-door-secret-AAAA';
const H = frontDoor.HEADER;
const WAIT_MS = 400;

// ── the registry ─────────────────────────────────────────────────────────
const row = (id, slug, db_name, status = 'active') => ({ id, slug, db_name, status, credential_ref: null });
const host = (hostname, tenant_id, status = 'active', role = 'app', kind = 'platform') => ({ hostname, tenant_id, role, kind, status });
const ONE_ROW = row(1, '4lsg', process.env.database || 'yc_one');
const BASE = () => ({
  tenants: [ONE_ROW, row(2, 'two', 'yc_two'), row(3, 'three', 'yc_three', 'provisioning'), row(4, 'four', 'yc_four', 'suspended'), row(5, 'five', 'yc_five')],
  hosts: [
    host('app.4lsg.com', 1),
    host('two.example.test', 2),
    host('pages.two.example.test', 2, 'active', 'public', 'custom'),
    host('two-pending.example.test', 2, 'pending'),
    host('three.example.test', 3),
    host('4lsg.yisracase.com', 3),               // a HELD claim on a name tenant 1's own list holds
    host('four.example.test', 4),
    host('five.example.test', 5),
    host('shared.example.test', 5),               // a live claim on a name tenant 1's own list holds
  ],
});
const registryPort = tenant.claimRegistry();
registryPort.apply(BASE());
const ONE = tenant.implicit();
const TWO = tenant.byId(2);
const FOUR = tenant.byId(4);
const FIVE = tenant.byId(5);

const ROWS_ONE = [
  { id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: '4lsg.yisracase.com', role: 'app', is_primary: 1, redirect_to_primary: 0 },
  { id: 3, hostname: 'shared.example.test', role: 'public', is_primary: 0, redirect_to_primary: 0 },
];
const ROWS_TWO = [
  { id: 1, hostname: 'pages.two.example.test', role: 'public', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: 'two.example.test', role: 'app', is_primary: 1, redirect_to_primary: 0 },
];
const ROWS_FIVE = [{ id: 1, hostname: 'five.example.test', role: 'app', is_primary: 1, redirect_to_primary: 0 }];
const ROWS_FOUR = [{ id: 1, hostname: 'four.example.test', role: 'app', is_primary: 1, redirect_to_primary: 0 }];

const TENANT_NAMES = ['two.example.test', 'pages.two.example.test'];
const HELD_NAMES = ['two-pending.example.test', 'three.example.test', 'four.example.test'];
const UNKNOWN = 'nobody.example.test';
const SERVICE = 'svc.example.test';             // the service's own address: in no list

let SETTINGS_ONE = {};
const dbOne = {
  query: jest.fn(async (sql, params) => {
    if (/FROM app_settings WHERE `key` IN/.test(sql)) {
      return [params[0].filter((k) => SETTINGS_ONE[k] !== undefined).map((k) => ({ key: k, value: SETTINGS_ONE[k] }))];
    }
    throw new Error('unexpected statement: ' + sql);
  }),
};
async function mode(word) {
  SETTINGS_ONE = { app_url: 'https://app.4lsg.com', front_door_mode: word, front_door_secret: SECRET };
  await firmConfig.prime(ONE);
}
const never = () => ({ query: jest.fn(() => new Promise(() => {})) });
/** one / two: rows ([] = loaded and empty), or null for "its first load is still out" (a handle that never answers). */
function seedHosts({ one = ROWS_ONE, two = ROWS_TWO } = {}) {
  publicHosts._test({ db: null, resetCache: true });
  if (one) publicHosts._test({ tenant: ONE, rows: one }); else publicHosts._test({ tenant: ONE, db: never() });
  if (two) publicHosts._test({ tenant: TWO, rows: two }); else publicHosts._test({ tenant: TWO, db: never() });
  publicHosts._test({ tenant: FOUR, rows: ROWS_FOUR });
  publicHosts._test({ tenant: FIVE, rows: ROWS_FIVE });
}
/** A tenant's settings as its database answers them: no row set — a read that SUCCEEDS. */
const settingsOk = () => ({ query: jest.fn(async () => [[]]) });
function seedSettings() {
  for (const t of [TWO, FOUR, FIVE]) firmConfig._test({ tenant: t, db: settingsOk(), resetCache: true });
}
/** `t`'s first host-list load is out; returns { land, asked } — land() finishes it with `rows`. Bounded. */
function slowList(t, rows) {
  let land;
  const out = new Promise((resolve) => { land = () => resolve([rows]); });
  const db = { query: jest.fn(() => out) };
  seedHosts(t === ONE ? { one: null } : { two: null });
  publicHosts._test({ tenant: t, db });
  const asked = async () => {
    for (let i = 0; i < 100 && db.query.mock.calls.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(db.query).toHaveBeenCalled();
  };
  return { land, asked };
}

// ── the three apps ───────────────────────────────────────────────────────
const LOOP = 'x-test-loopback';
const seam = { loopback: (req) => req.headers[LOOP] === '1', readyWaitMs: WAIT_MS };
const servers = {};
let reached;

function tap(req, res) {
  const carried = [H, frontDoor.TENANT_HEADER, frontDoor.TENANT_PROOF_HEADER];
  const names = new Set([...Object.keys(req.headers), ...req.rawHeaders.filter((_, i) => i % 2 === 0).map((n) => n.toLowerCase())]);
  let ambient = null;
  try { ambient = tenant.current().id; } catch (_) { /* no ambient */ }
  const out = {
    served: true,
    tenant: req.tenant ? req.tenant.id : null,
    isRegistryObject: req.tenant ? tenant.isTenant(req.tenant) : null,
    ambient,
    host: frontDoor.hostOf(req),
    fromDoor: frontDoor.isFromFrontDoor(req),
    leaked: carried.filter((n) => names.has(n)),
  };
  reached.push(out);
  res.json(out);
}
function build(kind) {
  const app = express();
  app.set('trust proxy', 1);
  if (kind !== 'entryOnly') app.use(frontDoor.middleware(seam));
  if (kind !== 'gateOnly') {
    const enterTenant = frontDoor.tenantEntry(seam);
    app.use((req, res, next) => { enterTenant(req, res, (t) => { req.tenant = t; tenant.run(req.tenant, next); }); });
  }
  app.use(tap);
  app.use((err, req, res, next) => { res.status(599).json({ escaped: err.code || err.message }); });   // eslint-disable-line no-unused-vars
  return new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
}

/** One request with the Host header we choose. Bounded at 5 s. */
function call(hostHeader, headers = {}, { app = 'full', path = '/login' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: servers[app].address().port, path, method: 'GET', headers: { host: hostHeader, ...headers }, timeout: 5000, agent: false,
    }, (res) => {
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
const door = { [H]: SECRET };
const viaDoor = (name, headers = {}, opts) => call(SERVICE, { 'x-original-host': name, ...door, ...headers }, opts);
const loop = { [LOOP]: '1' };
/** An answer to the byte: the status, every header but the clock, the body. */
function bytes(r) {
  const headers = { ...r.headers };
  delete headers.date;
  return { status: r.status, headers, text: r.text };
}
let REF_421;       // the gate's own answer to a host nobody holds, from the door
let REF_403;       // enforce's own answer to a request that is not from the door, not loopback, not on a direct path

let warnSpy, errSpy, logSpy;
const lines = (spy) => spy.mock.calls.map((c) => c.join(' '));

beforeAll(async () => {
  delete process.env.FRONT_DOOR_MODE;
  delete process.env.FRONT_DOOR_SECRET;
  firmConfig._test({ db: dbOne, resetCache: true });
  for (const kind of ['full', 'gateOnly', 'entryOnly']) servers[kind] = await build(kind);
  reached = [];
  await mode('accept');
  seedHosts();
  const spy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  REF_421 = bytes(await viaDoor(UNKNOWN));
  await mode('enforce');
  REF_403 = bytes(await call(UNKNOWN));
  await mode('accept');
  spy.mockRestore();
});
afterAll(async () => {
  firmConfig._test({ db: null, resetCache: true });
  publicHosts._test({ db: null, resetCache: true });
  for (const s of Object.values(servers)) {
    if (s.closeAllConnections) s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
});
beforeEach(() => {
  reached = [];
  alerting.alert.mockClear();
  frontDoor._test({ reset: true });
  registryPort.apply(BASE());
  seedHosts();
  seedSettings();
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { warnSpy.mockRestore(); errSpy.mockRestore(); logSpy.mockRestore(); });

const refused = (r) => { expect(bytes(r)).toEqual(REF_421); };
/** every name a tenant's own list holds, any role */
const listed = (t) => { const l = publicHosts.forTenant(t); return [...l.list(), ...l.appHosts(), ...l.portalHosts()]; };
const servedAs = (r, id, extra = {}) => {
  expect(r.status).toBe(200);
  expect(r.json).toEqual(expect.objectContaining({ served: true, tenant: id, ambient: id, isRegistryObject: true, leaked: [], ...extra }));
};

test('the fixture is what it says', () => {
  expect(frontDoor.TENANT_HEADER).toBe(loopbackTenant.HEADER);
  expect(frontDoor.TENANT_PROOF_HEADER).toBe(loopbackTenant.PROOF_HEADER);
  expect([frontDoor.TENANT_HEADER, frontDoor.TENANT_PROOF_HEADER]).toEqual(['x-yc-tenant', 'x-yc-tenant-proof']);
  expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 4, 5]);          // live: provisioning 3 is not
  expect(tenant.soleOrNull()).toBeNull();
  expect(REF_421.status).toBe(421);
  expect(REF_421.text).toBe('Misdirected Request');
  expect(REF_421.headers[frontDoor.REFUSAL_HEADER]).toBe(frontDoor.REFUSAL_UNKNOWN_HOST);
  expect(REF_421.headers['cache-control']).toBe('no-store');
  expect([REF_403.status, REF_403.text, REF_403.headers[frontDoor.REFUSAL_HEADER]]).toEqual([403, 'Forbidden', undefined]);
  expect(reached).toEqual([]);
});

describe.each(['accept', 'enforce'])('mode %s', (word) => {
  beforeEach(() => mode(word));
  const APPS = ['full', 'gateOnly', 'entryOnly'];
  /** enforce answers a request that is not from the door, not loopback and not on a direct path BEFORE any tenant judgement. */
  const forbidden = (r) => { expect(bytes(r)).toEqual(REF_403); };
  const unavailable = (r) => {
    expect(r.status).toBe(503);
    expect(r.headers['retry-after']).toBe(String(frontDoor.RETRY_AFTER_S));
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.text).toBe('Service Unavailable');
    expect(r.headers[frontDoor.REFUSAL_HEADER]).toBe(undefined);
  };
  /** The gate ALONE passed the request on (it enters nobody: the tap saw no tenant). */
  const passedOn = (r) => { expect([r.status, r.json && r.json.tenant]).toEqual([200, null]); };

  test.each(TENANT_NAMES)('from the door, tenant 2\'s %s: tenant 2 — its own object, its ambient, nothing carried in', async (name) => {
    servedAs(await viaDoor(name), 2, { host: name, fromDoor: true });
    // …and when the door sends the name as the Host itself
    servedAs(await call(name, door), 2, { host: name, fromDoor: true });
    expect(lines(errSpy)).toEqual([]);
  });

  test('from the door, x-original-host decides — not the raw Host', async () => {
    servedAs(await call('two.example.test', { 'x-original-host': '4lsg.com', ...door }), 1, { host: '4lsg.com' });
    servedAs(await call('4lsg.com', { 'x-original-host': 'two.example.test', ...door }), 2);
    servedAs(await call('4lsg.com', { 'x-original-host': 'five.example.test', ...door }), 5);
    // a trailing dot is the same name to the REGISTRY, and no row of tenant 2's own list (T8d-3): nobody's
    expect(tenant.ownerOfHost('two.example.test.')).toEqual({ kind: 'tenant', tenant: TWO });
    refused(await viaDoor('two.example.test.'));
  });

  test.each(TENANT_NAMES)('NOT from the door, the raw Host is tenant 2\'s %s: never served — by the gate and by the entry alone', async (name) => {
    for (const app of APPS) {
      const r = await call(name, {}, { app });
      // enforce: the 403 every such request gets, BEFORE the tenant judgement (the entry alone has no 403: its 421)
      if (word === 'enforce' && app !== 'entryOnly') forbidden(r); else refused(r);
      refused(await call(name, {}, { app, path: '/process-jobs' }));           // a direct path opens no tenant
    }
    expect(reached).toEqual([]);
  });

  test('enforce answers 403 BEFORE the tenant judgement: a direct caller cannot tell a tenant\'s name, a held name and an unknown name apart', async () => {
    const names = ['two.example.test', 'pages.two.example.test', ...HELD_NAMES, 'shared.example.test', UNKNOWN, SERVICE];
    const answers = [];
    for (const app of ['full', 'gateOnly']) for (const name of names) answers.push(bytes(await call(name, {}, { app })));
    if (word === 'enforce') {
      for (const a of answers) expect(a).toEqual(REF_403);
      expect(reached).toEqual([]);
    } else {
      // accept has no such 403: there a direct caller is answered by name (421 for a held or tenant name, served otherwise)
      expect(new Set(answers.map((a) => a.status))).toEqual(new Set([421, 200]));
    }
  });

  test('NOT from the door, a client-sent x-original-host / X-Forwarded-Host naming tenant 2 SELECTS nothing: the raw Host decides', async () => {
    for (const forged of [{ 'x-original-host': 'two.example.test' }, { 'x-forwarded-host': 'two.example.test' }, { 'x-original-host': 'three.example.test' }]) {
      const r = await call(SERVICE, forged);
      if (word === 'enforce') forbidden(r);
      else servedAs(r, 1, { host: SERVICE, fromDoor: false });
      const entry = await call(SERVICE, forged, { app: 'entryOnly' });
      expect([entry.status, entry.json.tenant, entry.json.ambient]).toEqual([200, 1, 1]);
    }
    expect(reached.filter((x) => x.tenant !== 1)).toEqual([]);
  });

  test.each(HELD_NAMES)('a HELD name (%s): never served, from the door or not, by the gate and by the entry alone — never tenant 1, never a handler', async (name) => {
    for (const app of APPS) {
      refused(await viaDoor(name, {}, { app }));
      const direct = await call(name, {}, { app });
      if (word === 'enforce' && app !== 'entryOnly') forbidden(direct); else refused(direct);
      refused(await call(name, {}, { app, path: '/process-jobs' }));
    }
    expect(reached).toEqual([]);
  });

  test('a name nobody holds keeps the gate\'s own judgement: 421 from the door; not from the door served (accept) or 403 (enforce) — as tenant 1', async () => {
    refused(await viaDoor(UNKNOWN));
    const r = await call(UNKNOWN);
    if (word === 'enforce') forbidden(r); else servedAs(r, 1, { fromDoor: false });
    servedAs(await viaDoor('4lsg.com'), 1);
    servedAs(await viaDoor('app.4lsg.com'), 1);
  });

  describe('a request that CLAIMS the door and does not prove it (a wrong secret, a cold instance)', () => {
    const claim = { [H]: 'not-the-secret' };

    test('with two tenants to choose between it is a 503 + Retry-After whatever name it asks for — never tenant 1 on its raw Host', async () => {
      for (const app of APPS) {
        for (const name of ['two.example.test', '4lsg.com', 'app.4lsg.com', UNKNOWN, 'three.example.test']) {
          // as the Worker sends it: the service's own Host, the visitor's name in x-original-host
          const r = await call(SERVICE, { 'x-original-host': name, ...claim }, { app });
          if (word === 'enforce' && app !== 'entryOnly') forbidden(r); else unavailable(r);
          unavailable(await call(SERVICE, { 'x-original-host': name, ...claim }, { app, path: '/process-jobs' }));
          unavailable(await call(name, claim, { app, path: '/process-jobs' }));
        }
        // over loopback, with the pair proven as well: the unproven door claim still decides
        unavailable(await call('127.0.0.1:8080', { ...loop, ...claim, ...loopbackTenant.headersFor(TWO) }, { app }));
        unavailable(await call('127.0.0.1:8080', { ...loop, ...claim }, { app }));
      }
      expect(reached).toEqual([]);
      expect(lines(warnSpy).filter((l) => /door_claim_unverified/.test(l))).toEqual(['[frontDoor] refused (503) at the gate: door_claim_unverified']);   // one line a minute per reason
    });

    test('settings that cannot be read leave the same request unproven: 503 too', async () => {
      // the mode is known; the secret cannot be read, so it cannot be compared
      const spy = jest.spyOn(firmConfig, 'platformCfg').mockImplementation((k) => { if (k === 'front_door_mode') return word; throw new Error('settings unreadable'); });
      try {
        unavailable(await call(SERVICE, { 'x-original-host': 'two.example.test', ...door }, { app: 'entryOnly' }));
        unavailable(await call(SERVICE, { 'x-original-host': '4lsg.com', ...door }, { app: 'entryOnly' }));
      } finally { spy.mockRestore(); }
      expect(reached).toEqual([]);
    });

    test('a request that carries no such header is untouched by this', async () => {
      const r = await call(SERVICE);
      if (word === 'enforce') forbidden(r); else servedAs(r, 1);
    });
  });

  describe('a name some tenant claims, while tenant 1\'s own list is not loaded', () => {
    test('the gate passes it on WITHOUT waiting; the ENTRY waits and, the list never coming, answers 503 — entered as nobody', async () => {
      seedHosts({ one: null });
      expect(publicHosts.forTenant(ONE).isReady()).toBe(false);
      for (const name of ['two.example.test', 'shared.example.test', '4lsg.yisracase.com', 'three.example.test']) {
        const t0 = Date.now();
        passedOn(await viaDoor(name, {}, { app: 'gateOnly' }));
        expect(Date.now() - t0).toBeLessThan(WAIT_MS - 100);
        reached.length = 0;
        for (const app of ['full', 'entryOnly']) {
          const t1 = Date.now();
          unavailable(await viaDoor(name, {}, { app }));
          expect(Date.now() - t1).toBeGreaterThanOrEqual(WAIT_MS - 50);
        }
        expect(reached).toEqual([]);
      }
      expect(lines(warnSpy)).toContain('[frontDoor] refused (503) at the entry: incumbent_host_list_not_loaded');
      // a name NOBODY claims waits for nothing here: the gate's own cold-start rule, as before
      const nobody = await viaDoor(UNKNOWN, {}, { app: 'entryOnly' });
      expect([nobody.status, nobody.json.tenant]).toEqual([200, 1]);
    });

    test('the list lands inside the wait: a name tenant 1 holds too is tenant 1\'s, a held claim on tenant 1\'s name does not refuse it, tenant 2\'s own name is tenant 2\'s', async () => {
      for (const [name, id] of [['shared.example.test', 1], ['4lsg.yisracase.com', 1], ['two.example.test', 2], ['five.example.test', 5]]) {
        const { land, asked } = slowList(ONE, ROWS_ONE);
        const pending = viaDoor(name);
        await asked();
        expect(reached).toEqual([]);                     // it is WAITING: entered as nobody yet
        land();
        servedAs(await pending, id);
        reached.length = 0;
      }
      // …and a held name is refused once the list says tenant 1 does not hold it
      const { land, asked } = slowList(ONE, ROWS_ONE);
      const pending = viaDoor('three.example.test');
      await asked();
      land();
      refused(await pending);
      expect(reached).toEqual([]);
    });
  });

  test('tenant 1\'s list LOADED AND EMPTY (accept\'s fail-open): the tenant judgement comes first — a held name is refused and tenant 2\'s name is tenant 2\'s; only a name nobody holds is served as tenant 1', async () => {
    // Any junk first-level name on the app zone reaches this gate FROM THE DOOR (the zone's wildcard
    // route), so accept's fail-open — tenant 1 holding no list — is reachable by any name. The tenant
    // judgement comes BEFORE it, in the gate alone and in the entry alone.
    seedHosts({ one: [] });
    expect(publicHosts.forTenant(ONE).isReady()).toBe(true);
    for (const app of APPS) {
      for (const name of HELD_NAMES) refused(await viaDoor(name, {}, { app }));
      const direct = await call('two.example.test', {}, { app });           // owned, and not from the door
      if (word === 'enforce' && app !== 'entryOnly') forbidden(direct); else refused(direct);
    }
    expect(reached).toEqual([]);
    servedAs(await viaDoor('pages.two.example.test'), 2);
    passedOn(await viaDoor('two.example.test', {}, { app: 'gateOnly' }));   // let through for the entry to enter as tenant 2
    reached.length = 0;
    const nobody = await viaDoor(UNKNOWN);
    if (word === 'accept') servedAs(nobody, 1); else refused(nobody);
    expect(reached.map((x) => x.tenant)).toEqual(word === 'accept' ? [1] : []);
  });

  describe('a loopback self-call', () => {
    const self = (t) => ({ ...loop, ...loopbackTenant.headersFor(t) });

    test('the pair, proven: that tenant, whatever the Host says — and both headers gone before any handler', async () => {
      for (const hostHeader of ['127.0.0.1:8080', '4lsg.com', 'two.example.test', 'three.example.test', UNKNOWN]) {
        servedAs(await call(hostHeader, self(TWO)), 2, { fromDoor: false });
        servedAs(await call(hostHeader, self(ONE)), 1);
        servedAs(await call(hostHeader, self(FIVE)), 5);
      }
      const entry = await call('127.0.0.1:8080', self(TWO), { app: 'entryOnly' });
      expect([entry.status, entry.json.tenant, entry.json.ambient]).toEqual([200, 2, 2]);
    });

    test('a SUSPENDED tenant is entered by nothing — not by its own proven self-call either', async () => {
      expect(tenant.byId(4)).toBe(FOUR);                       // live…
      expect(tenant.active().includes(FOUR)).toBe(false);      // …and not active
      for (const app of APPS) refused(await call('127.0.0.1:8080', self(FOUR), { app }));
      expect(reached).toEqual([]);
      expect(lines(warnSpy)).toContain('[frontDoor] refused (421) at the gate: self_call_not_an_active_tenant');
    });

    test.each([
      ['no proof', (p) => ({ 'x-yc-tenant': '2' })],                                      // eslint-disable-line no-unused-vars
      ['an empty proof', () => ({ 'x-yc-tenant': '2', 'x-yc-tenant-proof': '' })],
      ['a wrong proof of the right length', (p) => ({ 'x-yc-tenant': '2', 'x-yc-tenant-proof': (p[0] === 'a' ? 'b' : 'a') + p.slice(1) })],
      ['the proof with a character more', (p) => ({ 'x-yc-tenant': '2', 'x-yc-tenant-proof': p + '0' })],
      ['the proof in upper case', (p) => ({ 'x-yc-tenant': '2', 'x-yc-tenant-proof': p.toUpperCase() + (p === p.toUpperCase() ? 'x' : '') })],
      ['the front-door secret as the proof', () => ({ 'x-yc-tenant': '2', 'x-yc-tenant-proof': SECRET })],
      ['the proof and no tenant', (p) => ({ 'x-yc-tenant-proof': p })],
      ['a provisioning tenant\'s id', (p) => ({ 'x-yc-tenant': '3', 'x-yc-tenant-proof': p })],
      ['an id no tenant has', (p) => ({ 'x-yc-tenant': '99', 'x-yc-tenant-proof': p })],
      ['a slug', (p) => ({ 'x-yc-tenant': 'two', 'x-yc-tenant-proof': p })],
      ['an id with a leading zero', (p) => ({ 'x-yc-tenant': '02', 'x-yc-tenant-proof': p })],
      ['an id in another spelling', (p) => ({ 'x-yc-tenant': '2.0', 'x-yc-tenant-proof': p })],
      ['an id with a sign', (p) => ({ 'x-yc-tenant': '+2', 'x-yc-tenant-proof': p })],
      ['an empty id', (p) => ({ 'x-yc-tenant': '', 'x-yc-tenant-proof': p })],
      ['a 17-digit id', (p) => ({ 'x-yc-tenant': '20000000000000000', 'x-yc-tenant-proof': p })],
    ])('%s: refused — the same 421 — on tenant 1\'s own host too, by the gate and by the entry alone', async (_label, make) => {
      const proof = loopbackTenant.headersFor(TWO)['x-yc-tenant-proof'];
      for (const app of APPS) {
        refused(await call('4lsg.com', { ...loop, ...make(proof) }, { app }));
        refused(await call('127.0.0.1:8080', { ...loop, ...make(proof) }, { app }));
      }
      expect(reached).toEqual([]);
    });

    test('a loopback call that names NO tenant, in a process with a second tenant object: refused, never a guess', async () => {
      for (const app of APPS) {
        refused(await call('127.0.0.1:8080', loop, { app }));
        refused(await call('4lsg.com', loop, { app }));
      }
      expect(reached).toEqual([]);
    });

    test('NOT loopback: the pair selects nothing, proven or not — tenant 1\'s host is tenant 1 — and is still deleted', async () => {
      const pair = loopbackTenant.headersFor(TWO);
      servedAs(await viaDoor('4lsg.com', pair), 1);
      servedAs(await viaDoor('4lsg.com', { 'x-yc-tenant': '2' }), 1);
      servedAs(await viaDoor('five.example.test', pair), 5);
      if (word === 'accept') servedAs(await call(SERVICE, pair), 1);
      else forbidden(await call(SERVICE, pair));
      expect(reached.every((x) => x.leaked.length === 0)).toBe(true);
    });

    test('from the door, over a loopback socket: the door\'s name decides, not the pair', async () => {
      servedAs(await viaDoor('4lsg.com', self(TWO)), 1);
      servedAs(await viaDoor('five.example.test', self(TWO)), 5);
      refused(await viaDoor('three.example.test', self(TWO)));
    });

    test('the secret and both self-call headers are deleted from EVERY served request — headers and rawHeaders', async () => {
      await viaDoor('4lsg.com', { 'X-YC-Tenant': '2', 'X-Yc-Tenant-Proof': 'zz' });
      await viaDoor('two.example.test', { 'x-yc-tenant': '1', 'x-yc-tenant-proof': 'zz' });
      await call('127.0.0.1:8080', self(TWO));
      await call('127.0.0.1:8080', self(TWO), { app: 'gateOnly' });
      expect(reached).toHaveLength(4);
      expect(reached.map((x) => x.leaked)).toEqual([[], [], [], []]);
      // the tap can see a carried header: the entry alone deletes nothing
      await call('127.0.0.1:8080', self(TWO), { app: 'entryOnly' });
      expect(reached[4].leaked).toEqual(['x-yc-tenant', 'x-yc-tenant-proof']);
    });
  });

  describe('a tenant is entered only with ITS host list loaded and holding a row, and ITS settings read', () => {
    const senders = [() => viaDoor('two.example.test'), () => call('127.0.0.1:8080', { ...loop, ...loopbackTenant.headersFor(TWO) })];

    test('the list never loads: 503 + Retry-After after the bounded wait — not tenant 1, not tenant 2, no handler', async () => {
      seedHosts({ two: null });
      for (const send of senders) {
        const t0 = Date.now();
        unavailable(await send());
        const took = Date.now() - t0;
        expect(took).toBeGreaterThanOrEqual(WAIT_MS - 50);
        expect(took).toBeLessThan(WAIT_MS + 2000);
      }
      expect(reached).toEqual([]);
      expect(lines(warnSpy)).toContain('[frontDoor] refused (503) at the entry: tenant_host_list_not_loaded, tenant 2');
      // tenant 1, and a tenant whose list is loaded, are not held up by it
      servedAs(await viaDoor('4lsg.com'), 1);
      servedAs(await viaDoor('five.example.test'), 5);
    });

    test('the list\'s first load FAILED, or it loaded with no active row: 503 at once — never entered on an empty list', async () => {
      const failing = { query: jest.fn(async () => { throw new Error('connect refused'); }) };
      for (const arrange of [
        () => { seedHosts({ two: [] }); },
        () => { seedHosts({ two: null }); publicHosts._test({ tenant: TWO, db: failing }); return publicHosts.forTenant(TWO).prime(); },
      ]) {
        await arrange();
        expect(publicHosts.forTenant(TWO).isReady()).toBe(true);     // the attempt is over: "ready" alone would enter
        for (const send of senders) {
          const t0 = Date.now();
          unavailable(await send());
          expect(Date.now() - t0).toBeLessThan(WAIT_MS - 100);
        }
      }
      expect(failing.query).toHaveBeenCalled();
      expect(reached).toEqual([]);
      expect(lines(warnSpy)).toContain('[frontDoor] refused (503) at the entry: tenant_host_list_empty, tenant 2');
    });

    test('its SETTINGS cannot be read: 503 — at once when the read fails, after the bounded wait when it never answers', async () => {
      firmConfig._test({ tenant: TWO, db: { query: jest.fn(async () => { throw new Error('connect refused'); }) }, resetCache: true });
      for (const send of senders) {
        const t0 = Date.now();
        unavailable(await send());
        expect(Date.now() - t0).toBeLessThan(WAIT_MS - 100);
      }
      firmConfig._test({ tenant: TWO, db: never(), resetCache: true });
      const t0 = Date.now();
      unavailable(await senders[0]());
      expect(Date.now() - t0).toBeGreaterThanOrEqual(WAIT_MS - 50);
      expect(reached).toEqual([]);
      expect(lines(warnSpy)).toContain('[frontDoor] refused (503) at the entry: tenant_settings_not_loaded, tenant 2');
      // with no handle at all (what a tenant with no database is): the same
      firmConfig._test({ tenant: TWO, db: null, resetCache: true });
      unavailable(await senders[0]());
      expect(reached).toEqual([]);
    });

    test('its settings land inside the wait: the request goes on, as tenant 2', async () => {
      let land;
      const out = new Promise((resolve) => { land = () => resolve([[]]); });
      const db = { query: jest.fn(() => out) };
      firmConfig._test({ tenant: TWO, db, resetCache: true });
      const pending = viaDoor('two.example.test');
      for (let i = 0; i < 100 && db.query.mock.calls.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
      expect(db.query).toHaveBeenCalled();
      expect(reached).toEqual([]);
      land();
      servedAs(await pending, 2);
    });

    test('the list lands inside the wait: the request goes on, as tenant 2, with its list in hand', async () => {
      const { land, asked } = slowList(TWO, ROWS_TWO);
      const pending = viaDoor('two.example.test');
      await asked();
      expect(reached).toEqual([]);                       // it is WAITING: no handler yet
      land();
      servedAs(await pending, 2);
      expect(publicHosts.forTenant(TWO).appHosts()).toEqual(['two.example.test']);
    });

    test('the tenant is suspended while the request waits: refused (421), not entered', async () => {
      const { land, asked } = slowList(TWO, ROWS_TWO);
      const pending = viaDoor('two.example.test');
      await asked();
      const next = BASE();
      next.tenants[1] = row(2, 'two', 'yc_two', 'suspended');
      registryPort.apply(next);
      land();
      refused(await pending);
      expect(reached).toEqual([]);
    });

    test('the name moves to another tenant while the request waits: 503 — entered as neither', async () => {
      const { land, asked } = slowList(TWO, ROWS_TWO);
      const pending = viaDoor('two.example.test');
      await asked();
      const next = BASE();
      next.hosts = next.hosts.map((h) => (h.hostname === 'two.example.test' ? host('two.example.test', 5) : h));
      registryPort.apply(next);
      land();
      unavailable(await pending);
      expect(reached).toEqual([]);
    });
  });

  // T8d-3: the registry gives a NAME to a tenant; the tenant's own `hosts` table says what the name is there.
  // A registry row left active after the tenant's own row went off or away must enter nobody — that tenant's
  // pageLanding has no row for the name and would send it to the staff shell.
  describe('a tenant is entered BY NAME only for a name ITS OWN list holds, any role', () => {
    const GONE = 'gone.two.example.test';           // registry: active, tenant 2's — tenant 2's own list: no such row
    const PORTAL = 'portal.two.example.test';
    const LIST_TWO = [...ROWS_TWO, { id: 3, hostname: PORTAL, role: 'portal', is_primary: 0, redirect_to_primary: 0 }];
    const row2 = (hostname, role, id = 9) => ({ id, hostname, role, is_primary: 0, redirect_to_primary: 0 });
    const setList = (rows) => publicHosts._test({ tenant: TWO, rows });
    /** The entry ALONE entered it (it deletes no header: the tap's `leaked` is not its business). */
    const enteredAlone = (r, id) => { expect([r.status, r.json && r.json.tenant, r.json && r.json.ambient]).toEqual([200, id, id]); };
    const GONE_LINE = `[frontDoor] refused (421) at the entry: host_not_in_tenant_list, tenant 2, host ${GONE}`;
    /** tenant 2's settings read is out; land() finishes it. The wait for it is bounded by the entry (WAIT_MS). */
    async function slowSettings() {
      let land;
      const out = new Promise((resolve) => { land = () => resolve([[]]); });
      const db = { query: jest.fn(() => out) };
      firmConfig._test({ tenant: TWO, db, resetCache: true });
      const asked = async () => {
        for (let i = 0; i < 100 && db.query.mock.calls.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
        expect(db.query).toHaveBeenCalled();
      };
      return { land, asked };
    }
    beforeEach(() => {
      const next = BASE();
      next.hosts.push(host(GONE, 2, 'active', 'public', 'custom'), host(PORTAL, 2, 'active', 'portal', 'custom'));
      registryPort.apply(next);
      setList(LIST_TWO);
    });

    test('the fixture: the registry gives all four names to tenant 2; its own list holds three, one of each role', () => {
      for (const name of ['two.example.test', 'pages.two.example.test', PORTAL, GONE]) expect(tenant.ownerOfHost(name)).toEqual({ kind: 'tenant', tenant: TWO });
      const list = publicHosts.forTenant(TWO);
      expect([list.list(), list.appHosts(), list.portalHosts()]).toEqual([['pages.two.example.test'], ['two.example.test'], [PORTAL]]);
    });

    test('registry active, the tenant\'s own row gone, another row held: the unknown-host 421 to the byte, from the ENTRY — no handler, not tenant 2, not tenant 1', async () => {
      const t0 = Date.now();
      refused(await viaDoor(GONE));
      refused(await call(GONE, door));                                   // the door sending the name as the Host itself
      refused(await viaDoor(GONE, {}, { app: 'entryOnly' }));            // the entry alone refuses it
      expect(Date.now() - t0).toBeLessThan(WAIT_MS - 100);               // at once: there is nothing to wait for
      expect(reached).toEqual([]);
      expect(lines(warnSpy).filter((l) => l.includes('host_not_in_tenant_list'))).toEqual([GONE_LINE]);   // one line a minute
      // the gate alone passes it on: it reads tenant 1's list only, never another tenant's
      passedOn(await viaDoor(GONE, {}, { app: 'gateOnly' }));
      // every other tenant, and tenant 2's own names, in the same breath
      reached = [];
      servedAs(await viaDoor('two.example.test'), 2);
      servedAs(await viaDoor('five.example.test'), 5);
      servedAs(await viaDoor('4lsg.com'), 1, { host: '4lsg.com' });
      servedAs(await viaDoor('4lsg.yisracase.com'), 1);
      refused(await viaDoor(UNKNOWN));
      // tenant 1 on a name nobody holds, not from the door: as it always was
      if (word === 'accept') servedAs(await call(UNKNOWN), 1, { host: UNKNOWN, fromDoor: false }); else forbidden(await call(UNKNOWN));
      servedAs(await call(UNKNOWN, {}, { app: 'entryOnly' }), 1);
    });

    test.each([['public', 'pages.two.example.test'], ['app', 'two.example.test'], ['portal', PORTAL]])('a %s row of its own list: entered as tenant 2', async (role, name) => {
      servedAs(await viaDoor(name), 2, { host: name, fromDoor: true });
      enteredAlone(await viaDoor(name, {}, { app: 'entryOnly' }), 2);
      expect(lines(warnSpy)).toEqual([]);
      // …and only because of THAT row: without it the name is nobody's, whatever else the list holds
      setList(LIST_TWO.filter((r) => r.hostname !== name));
      expect(listed(TWO)).toHaveLength(2);
      refused(await viaDoor(name));
      expect(reached).toHaveLength(2);
    });

    test('the name is compared exactly, as that tenant\'s pageLanding will read it: any case and a port are the same name; a trailing dot is no row\'s, whatever the role', async () => {
      servedAs(await viaDoor('Pages.Two.EXAMPLE.test:443'), 2, { host: 'pages.two.example.test' });
      servedAs(await viaDoor('PORTAL.two.example.test'), 2, { host: PORTAL });
      servedAs(await viaDoor('TWO.example.test:8443'), 2, { host: 'two.example.test' });
      expect(reached).toHaveLength(3);
      // pageLanding would not find the row under the dotted spelling: nobody's — as tenant 1's gate answers its own names dotted
      for (const dotted of ['two.example.test.', 'pages.two.example.test.', `${PORTAL}.`, 'Pages.Two.Example.Test..:443', 'TWO.example.test.:8443']) {
        expect(tenant.ownerOfHost(dotted)).toEqual({ kind: 'tenant', tenant: TWO });      // the registry drops the dots
        refused(await viaDoor(dotted));
      }
      refused(await viaDoor('4lsg.com.'));
      for (const name of [`${GONE}.`, 'GONE.two.example.test', `${GONE}:443`]) refused(await viaDoor(name));
      expect(reached).toHaveLength(3);
    });

    test('every way in but a proven self-call is asked: the check is spelled so that a way added later is asked by default', () => {
      const code = require('fs').readFileSync(require.resolve('../lib/frontDoor'), 'utf8');
      // the two ways tenantVerdict knows today; behaviour for each is the tests around this one
      expect([...new Set(code.match(/via: '\w+'/g))].sort()).toEqual(["via: 'host'", "via: 'loopback'"]);
      expect(code.match(/again\.via [!=]== '\w+'/g)).toEqual(["again.via !== 'loopback'"]);
    });

    test('judged after the SECOND verdict: a name the registry moved while the request waited is the 503 of a changed tenant — not this 421', async () => {
      const { land, asked } = await slowSettings();
      const pending = viaDoor(GONE);                     // tenant 2's by the registry, in no list of tenant 2's
      await asked();
      const next = BASE();
      next.hosts.push(host(GONE, 5, 'active', 'public', 'custom'), host(PORTAL, 2, 'active', 'portal', 'custom'));
      registryPort.apply(next);
      expect(tenant.ownerOfHost(GONE)).toEqual({ kind: 'tenant', tenant: FIVE });
      land();
      unavailable(await pending);
      expect(reached).toEqual([]);
      expect(lines(warnSpy)).toEqual(['[frontDoor] refused (503) at the entry: tenant_changed_while_waiting, tenant 2']);
    });

    test('a proven loopback self-call names no host and is not asked for one: entered as tenant 2 on the loopback address', async () => {
      const self = { ...loop, ...loopbackTenant.headersFor(TWO) };
      servedAs(await call('127.0.0.1:8080', self), 2, { host: '127.0.0.1', fromDoor: false });
      enteredAlone(await call('127.0.0.1:8080', self, { app: 'entryOnly' }), 2);
      servedAs(await call(GONE, self), 2);               // its Host is not what enters it
      expect(lines(warnSpy)).toEqual([]);
    });

    test('the list LOADED EMPTY is still the 503 (it may be a failed read); a list that holds other rows is the 421 (it is not a matter of time)', async () => {
      setList([]);
      unavailable(await viaDoor(GONE));
      unavailable(await viaDoor('two.example.test'));
      setList([row2('other.two.example.test', 'portal')]);
      refused(await viaDoor(GONE));
      refused(await viaDoor('two.example.test'));
      expect(reached).toEqual([]);
    });

    test('judged LAST, on the list as it stands then: a row that goes while the request waits is refused', async () => {
      const { land, asked } = await slowSettings();
      const pending = viaDoor('pages.two.example.test');
      await asked();
      expect(reached).toEqual([]);                       // it is WAITING, past the list checks
      setList(LIST_TWO.filter((r) => r.hostname !== 'pages.two.example.test'));
      land();
      refused(await pending);
      expect(reached).toEqual([]);
      expect(lines(warnSpy)).toContain('[frontDoor] refused (421) at the entry: host_not_in_tenant_list, tenant 2, host pages.two.example.test');
    });

    test('…and a row that arrives while the request waits is entered', async () => {
      const { land, asked } = await slowSettings();
      const pending = viaDoor(GONE);
      await asked();
      expect(reached).toEqual([]);
      setList([...LIST_TWO, row2(GONE, 'public')]);
      land();
      servedAs(await pending, 2, { host: GONE });
      expect(lines(warnSpy)).toEqual([]);
    });

    test('the list lands inside the wait WITHOUT the name: the 421 — not the 503 of a list that did not load', async () => {
      const { land, asked } = slowList(TWO, LIST_TWO);
      const pending = viaDoor(GONE);
      await asked();
      expect(reached).toEqual([]);
      land();
      refused(await pending);
      expect(reached).toEqual([]);
      expect(lines(warnSpy)).toEqual([GONE_LINE]);
    });

    test('the settings still come first when they cannot be read: 503 for a name the list does not hold, as for one it does', async () => {
      firmConfig._test({ tenant: TWO, db: { query: jest.fn(async () => { throw new Error('connect refused'); }) }, resetCache: true });
      unavailable(await viaDoor(GONE));
      unavailable(await viaDoor('two.example.test'));
      expect(reached).toEqual([]);
    });
  });

  describe('a name tenant 1\'s own list holds too', () => {
    test('tenant 1 keeps it — from the door and not — with ONE error alert per claiming tenant, ids only', async () => {
      servedAs(await viaDoor('shared.example.test'), 1, { host: 'shared.example.test' });
      servedAs(await viaDoor('shared.example.test'), 1);
      // The same name with a trailing dot is the same name to the registry — so it is tenant 1's here too,
      // never tenant 5's: the entry enters tenant 1, and the gate then answers a dotted name of tenant 1's
      // as it always has (its own list is compared with the dot: the unknown-host 421).
      for (const dotted of ['shared.example.test.', 'Shared.Example.Test.:443', 'shared.example.test..']) {
        const entry = await viaDoor(dotted, {}, { app: 'entryOnly' });
        expect([dotted, entry.status, entry.json.tenant, entry.json.ambient]).toEqual([dotted, 200, 1, 1]);
        refused(await viaDoor(dotted));
      }
      reached.length = 0;
      if (word === 'accept') servedAs(await call('shared.example.test'), 1);
      expect(alerting.alert).toHaveBeenCalledTimes(1);
      const [handle, a] = alerting.alert.mock.calls[0];
      expect(handle).toEqual({ sink: true });                       // the platform's alert sink, never a tenant's
      expect(a).toEqual(expect.objectContaining({
        kind: 'tenant_host_overlap', severity: 'error', group_key: 'tenant_host_overlap:5',
        context: { code: 'tenant_host_overlap', tenant_id: 5, incumbent_tenant_id: 1 },
      }));
      expect(JSON.stringify(a)).not.toMatch(/example\.test|shared/);
      // a HELD claim on tenant 1's name does not take tenant 1's app host down either: its own alert
      servedAs(await viaDoor('4lsg.yisracase.com'), 1);
      servedAs(await viaDoor('4lsg.yisracase.com'), 1);
      expect(alerting.alert).toHaveBeenCalledTimes(2);
      expect(alerting.alert.mock.calls[1][1].group_key).toBe('tenant_host_overlap:3');
      // the other names of the claiming tenants are untouched
      servedAs(await viaDoor('five.example.test'), 5);
      refused(await viaDoor('three.example.test'));
    });

    test('an alert that throws changes no answer', async () => {
      alerting.alert.mockImplementationOnce(() => { throw Object.assign(new Error('sink down'), { code: 'E_SINK' }); });
      servedAs(await viaDoor('shared.example.test'), 1);
    });

    test('once tenant 1\'s list no longer holds it, the registry\'s answer stands', async () => {
      seedHosts({ one: ROWS_ONE.filter((r) => r.hostname !== 'shared.example.test') });
      // …and the registry's answer is tenant 5 — whose OWN list has no such row: nobody's (T8d-3), never tenant 1's again
      refused(await viaDoor('shared.example.test'));
      expect(reached).toEqual([]);
      publicHosts._test({ tenant: FIVE, rows: [...ROWS_FIVE, { id: 2, hostname: 'shared.example.test', role: 'public', is_primary: 1, redirect_to_primary: 0 }] });
      servedAs(await viaDoor('shared.example.test'), 5);
      expect(alerting.alert).not.toHaveBeenCalled();
    });
  });

  test('a verdict that cannot be reached is a 503 from the entry — never the implicit tenant', async () => {
    const spy = jest.spyOn(publicHosts, 'normalize').mockImplementation(() => { throw Object.assign(new Error('unreadable'), { code: 'E_TEST' }); });
    try {
      unavailable(await viaDoor('4lsg.com', {}, { app: 'entryOnly' }));
    } finally { spy.mockRestore(); }
    expect(reached).toEqual([]);
  });
});

describe('mode off', () => {
  beforeEach(() => mode('off'));

  const CARRIERS = [
    ['the raw Host', (name) => [name, {}]],
    ['x-original-host', (name) => [SERVICE, { 'x-original-host': name }]],
    ['X-Forwarded-Host', (name) => [SERVICE, { 'x-forwarded-host': name }]],
    ['X-Forwarded-Host, first of a list', (name) => [SERVICE, { 'x-forwarded-host': `${name}, ${SERVICE}` }]],
  ];

  test.each(CARRIERS)('another tenant\'s name in %s alone: refused (the same 421) — a served name and a held one alike, with the secret or without', async (_label, make) => {
    for (const name of [...TENANT_NAMES, ...HELD_NAMES, 'five.example.test', 'TWO.Example.Test:443']) {
      const [hostHeader, headers] = make(name);
      for (const app of ['full', 'gateOnly', 'entryOnly']) {
        refused(await call(hostHeader, headers, { app }));
      }
      refused(await call(hostHeader, { ...headers, ...door }));
    }
    expect(reached).toEqual([]);            // none of them selected tenant 2, and none was served as tenant 1
  });

  test('every other request is tenant 1\'s, as it always was — the service\'s own address, an unknown host, tenant 1\'s hosts', async () => {
    for (const name of [SERVICE, UNKNOWN, '4lsg.com', 'app.4lsg.com']) {
      servedAs(await call(name), 1, { fromDoor: false });
      servedAs(await call(name, door), 1, { fromDoor: false });
    }
    servedAs(await call(SERVICE, { 'x-original-host': '4lsg.com' }), 1, { host: '4lsg.com' });
  });

  test('a name tenant 1\'s own list holds too is tenant 1\'s here as well, with the one alert', async () => {
    servedAs(await call('shared.example.test'), 1);
    servedAs(await call(SERVICE, { 'x-original-host': 'shared.example.test' }), 1);
    expect(alerting.alert).toHaveBeenCalledTimes(1);
  });

  test('while tenant 1\'s own list is not loaded, a name some tenant claims is nobody\'s yet: the entry waits — never tenant 1 on a guess, never refused on one', async () => {
    // the list never comes: 503 + Retry-After after the bounded wait, in whichever header the name rides
    seedHosts({ one: null });
    for (const [hostHeader, headers] of [['two.example.test', {}], [SERVICE, { 'x-original-host': 'shared.example.test' }], [SERVICE, { 'x-forwarded-host': 'three.example.test' }]]) {
      const t0 = Date.now();
      const r = await call(hostHeader, headers);
      expect([r.status, r.headers['retry-after'], r.text]).toEqual([503, String(frontDoor.RETRY_AFTER_S), 'Service Unavailable']);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(WAIT_MS - 50);
    }
    expect(reached).toEqual([]);
    servedAs(await call(UNKNOWN), 1, { fromDoor: false });         // a name nobody claims waits for nothing
    reached.length = 0;
    // the list lands inside the wait: tenant 1's own name is tenant 1's, another tenant's is refused
    for (const [name, served] of [['shared.example.test', true], ['two.example.test', false], ['three.example.test', false]]) {
      const { land, asked } = slowList(ONE, ROWS_ONE);
      const pending = call(name);
      await asked();
      expect(reached).toEqual([]);
      land();
      if (served) servedAs(await pending, 1); else refused(await pending);
      reached.length = 0;
    }
  });

  test('a proven loopback self-call is the ONE way to another tenant; an unproven one, or one naming nobody, is refused', async () => {
    servedAs(await call('127.0.0.1:8080', { ...loop, ...loopbackTenant.headersFor(TWO) }), 2);
    servedAs(await call('127.0.0.1:8080', { ...loop, ...loopbackTenant.headersFor(ONE) }), 1);
    refused(await call('127.0.0.1:8080', { ...loop, 'x-yc-tenant': '2' }));
    refused(await call('127.0.0.1:8080', loop));
    // not loopback: the pair is nothing
    servedAs(await call(SERVICE, loopbackTenant.headersFor(TWO)), 1);
    expect(reached.every((x) => x.leaked.length === 0)).toBe(true);
  });
});

describe('the refusal\'s trace: a log line, never an answer', () => {
  test('one line a minute per reason and tenant — the reason, the tenant id, the name made safe; no proof, no secret', async () => {
    await mode('accept');
    const proof = loopbackTenant.headersFor(TWO)['x-yc-tenant-proof'];
    for (let i = 0; i < 3; i += 1) {
      await viaDoor('three.example.test', {}, { app: 'gateOnly' });
      await call('two.example.test', {}, { app: 'gateOnly' });
      await call('127.0.0.1:8080', { ...loop, 'x-yc-tenant': '2', 'x-yc-tenant-proof': proof.slice(0, -1) + (proof.endsWith('0') ? '1' : '0') }, { app: 'gateOnly' });
    }
    await viaDoor('two-pending.example.test', {}, { app: 'entryOnly' });
    const out = lines(warnSpy);
    expect(out).toEqual([
      '[frontDoor] refused (421) at the gate: held_name, tenant 3, host three.example.test',
      '[frontDoor] refused (421) at the gate: tenant_name_not_from_door, tenant 2, host two.example.test',
      '[frontDoor] refused (421) at the gate: self_call_unproven',
      '[frontDoor] refused (421) at the entry: held_name, tenant 2, host two-pending.example.test',
    ]);
    const everything = [...out, ...lines(errSpy), ...lines(logSpy)].join('\n');
    expect(everything).not.toContain(proof);
    expect(everything).not.toContain(proof.slice(0, 16));
    expect(everything).not.toContain(SECRET);
  });
});

describe('tenantVerdict — the judgement itself, with the REAL socket rule', () => {
  const fake = (headers, remoteAddress = '10.0.0.9', extra = {}) => ({
    headers: { host: SERVICE, ...headers }, hostname: String(headers.host || SERVICE).replace(/:\d+$/, ''), ip: '10.0.0.9', socket: { remoteAddress }, ...extra,
  });
  const pair = () => loopbackTenant.headersFor(TWO);

  test.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])('a socket from %s is loopback', async (addr) => {
    await mode('accept');
    expect(frontDoor.tenantVerdict(fake(pair(), addr))).toEqual({ kind: 'tenant', tenant: TWO, via: 'loopback' });
    expect(frontDoor.tenantVerdict(fake({ 'x-yc-tenant': '2' }, addr))).toEqual({ kind: 'refuse', reason: 'self_call_unproven', tenantId: null, name: null });
    expect(frontDoor.tenantVerdict(fake({ ...pair(), 'x-yc-tenant': '3' }, addr))).toEqual({ kind: 'refuse', reason: 'self_call_not_an_active_tenant', tenantId: null, name: null });
    expect(frontDoor.tenantVerdict(fake({ ...pair(), 'x-yc-tenant': '4' }, addr))).toEqual({ kind: 'refuse', reason: 'self_call_not_an_active_tenant', tenantId: null, name: null });
    expect(frontDoor.tenantVerdict(fake({}, addr))).toEqual({ kind: 'refuse', reason: 'loopback_call_names_no_tenant', tenantId: null, name: null });
  });

  test.each(['10.0.0.9', '127.0.0.2', '169.254.169.254', '::ffff:10.0.0.9', '', undefined])('a socket from %s is not — whatever req.ip and X-Forwarded-For say', async (addr) => {
    await mode('accept');
    const lie = { ip: '127.0.0.1' };
    expect(frontDoor.tenantVerdict(fake({ ...pair(), 'x-forwarded-for': '127.0.0.1' }, addr, lie))).toEqual({ kind: 'implicit', tenant: ONE });
    expect(frontDoor.tenantVerdict(fake({ 'x-forwarded-for': '127.0.0.1' }, addr, lie))).toEqual({ kind: 'implicit', tenant: ONE });
  });

  test('the reasons by name, per mode', async () => {
    const v = (req) => { const x = frontDoor.tenantVerdict(req); return x.kind === 'refuse' ? `${x.reason}:${x.tenantId}:${x.name}` : `${x.kind}:${x.tenant.id}${x.via ? ':' + x.via : ''}`; };
    await mode('off');
    expect(v(fake({ host: 'two.example.test' }))).toBe('owned_name_in_mode_off:2:two.example.test');
    expect(v(fake({ 'x-original-host': 'three.example.test' }))).toBe('owned_name_in_mode_off:3:three.example.test');
    expect(v(fake({ 'x-forwarded-host': 'four.example.test' }))).toBe('owned_name_in_mode_off:4:four.example.test');
    expect(v(fake({ host: 'two.example.test', [H]: SECRET }))).toBe('owned_name_in_mode_off:2:two.example.test');
    expect(v(fake({}))).toBe('implicit:1');
    for (const word of ['accept', 'enforce']) {
      await mode(word);
      expect(v(fake({ host: 'two.example.test' }))).toBe('tenant_name_not_from_door:2:two.example.test');
      expect(v(fake({ host: 'two.example.test', [H]: SECRET }))).toBe('tenant:2:host');
      expect(v(fake({ 'x-original-host': 'Pages.Two.Example.Test:443', [H]: SECRET }))).toBe('tenant:2:host');
      expect(v(fake({ 'x-original-host': 'two.example.test' }))).toBe('implicit:1');
      expect(v(fake({ 'x-forwarded-host': 'two.example.test', [H]: SECRET }))).toBe('implicit:1');     // never read, from the door either
      expect(v(fake({ host: 'four.example.test' }))).toBe('held_name:4:four.example.test');
      expect(v(fake({ 'x-original-host': 'two-pending.example.test', [H]: SECRET }))).toBe('held_name:2:two-pending.example.test');
      expect(v(fake({ 'x-original-host': 'shared.example.test', [H]: SECRET }))).toBe('implicit:1');
      expect(v(fake({ host: '4lsg.com', [H]: SECRET }))).toBe('implicit:1');
    }
  });

  test('headers that cannot be read name a tenant and prove nothing: refused on loopback, and nothing throws', async () => {
    await mode('accept');
    const headers = new Proxy({ host: SERVICE }, { has() { throw new Error('unreadable'); } });
    const req = { headers, hostname: SERVICE, socket: { remoteAddress: '127.0.0.1' } };
    // unreadable headers CLAIM the door (nothing shows they do not) and prove nothing: with two tenants, unavailable
    expect(frontDoor.tenantVerdict(req)).toEqual({ kind: 'unavailable', reason: 'door_claim_unverified' });
    // in mode off there is no door to claim: they name a tenant and prove nothing
    await mode('off');
    const again = { headers: new Proxy({ host: SERVICE }, { has() { throw new Error('unreadable'); } }), hostname: SERVICE, socket: { remoteAddress: '127.0.0.1' } };
    expect(frontDoor.tenantVerdict(again)).toEqual(expect.objectContaining({ kind: 'refuse', reason: 'self_call_unproven' }));
  });
});

describe('a process with no registry load (MASTER_DATABASE unset)', () => {
  test.each(['accept', 'enforce'])('%s: a door claim that does not verify changes nothing while there is one tenant — judged on its raw Host, as before', (word) => {
    const keep = process.env.FRONT_DOOR_MODE;
    process.env.FRONT_DOOR_MODE = word;
    try {
      jest.isolateModules(() => {
        const t = require('../lib/tenant');
        const fd = require('../lib/frontDoor');
        const req = () => ({ headers: { host: SERVICE, 'x-original-host': 'two.example.test', [H]: 'not-the-secret' }, hostname: SERVICE, socket: { remoteAddress: '10.0.0.9' } });
        expect(fd.modeOf(req())).toBe(word);
        expect(fd.isFromFrontDoor(req())).toBe(false);
        expect(t.soleOrNull()).toBe(t.implicit());
        expect(fd.tenantVerdict(req())).toEqual({ kind: 'implicit', tenant: t.implicit() });
        // …and the same request once a second tenant object exists
        t._test({ add: { id: 2, slug: 'two' } });
        expect(fd.tenantVerdict(req())).toEqual({ kind: 'unavailable', reason: 'door_claim_unverified' });
      });
    } finally {
      if (keep === undefined) delete process.env.FRONT_DOOR_MODE; else process.env.FRONT_DOOR_MODE = keep;
    }
  });

  test('every name is tenant 1\'s; a self-call may name tenant 1 and only tenant 1; a loopback call naming nobody is tenant 1', () => {
    const keep = process.env.FRONT_DOOR_MODE;
    process.env.FRONT_DOOR_MODE = 'off';
    try {
      jest.isolateModules(() => {
        const t = require('../lib/tenant');
        const fd = require('../lib/frontDoor');
        const lt = require('../lib/loopbackTenant');
        const req = (headers, remoteAddress = '127.0.0.1') => ({ headers: { host: '127.0.0.1:8080', ...headers }, hostname: '127.0.0.1', socket: { remoteAddress } });
        expect(t.soleOrNull()).toBe(t.implicit());
        expect(fd.tenantVerdict(req({}))).toEqual({ kind: 'implicit', tenant: t.implicit() });
        expect(fd.tenantVerdict(req({ host: 'two.example.test' }, '10.0.0.9'))).toEqual({ kind: 'implicit', tenant: t.implicit() });
        expect(lt.headersFor(t.implicit())).toEqual({ 'x-yc-tenant': '1', 'x-yc-tenant-proof': expect.stringMatching(/^[0-9a-f]{64}$/) });
        expect(fd.tenantVerdict(req(lt.headersFor(t.implicit())))).toEqual({ kind: 'tenant', tenant: t.implicit(), via: 'loopback' });
        expect(fd.tenantVerdict(req({ ...lt.headersFor(t.implicit()), 'x-yc-tenant': '2' })).kind).toBe('refuse');
        expect(fd.tenantVerdict(req({ 'x-yc-tenant': '1' })).kind).toBe('refuse');
        // another copy of the module (what a child process would hold) has another nonce: its proof proves nothing here
        expect(fd.tenantVerdict(req(loopbackTenant.headersFor(ONE))).kind).toBe('refuse');
      });
    } finally {
      if (keep === undefined) delete process.env.FRONT_DOOR_MODE; else process.env.FRONT_DOOR_MODE = keep;
    }
  });
});
