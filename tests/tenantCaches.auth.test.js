// tests/tenantCaches.auth.test.js
//
/**
 * Tenancy T4a — the auth path's process-wide caches and throttles answer per
 * tenant. Two registry tenants with COLLIDING keys: the same key string (so
 * the same hash), the same row id, the same user id, the same session-key id
 * on both. No cross answer, no cross throttle.
 *
 *  1. lib/apiKeys.js `cache` — (tenant, key_hash): a key found on A is not
 *     found on B inside the TTL, and a miss cached on B does not refuse A.
 *  2. lib/apiKeys.js `touched` — (tenant, row id): A's use of row 5 does not
 *     swallow B's last_used_at write for ITS row 5, and writes only A's db.
 *  3. lib/auth.jwtOrApiKey.js refresh-on-miss throttle — per tenant.
 *  4. lib/hookCredentialHeaders.js — a union per tenant, loaded on that
 *     tenant's handle; single-flight per tenant.
 *  5. the throttles keyed by an id (lib/rateLimiter.tenantKey): the SU
 *     limiter, POST /api/alert/it, POST /mcp, the comms archive search.
 *
 * The ONE-TENANT block runs first (a registered tenant cannot be removed) and
 * pins what must not have changed: the statements and their count on the key
 * lookup path, and that a call that names no tenant still answers.
 *
 * No pool: the three startup/ modules are stubs and every db is a recorder
 * (on a dev machine 127.0.0.1:3306 is production). Every wait is bounded.
 * Mutation-checked by jest exit code (T4a report).
 *
 * Run: npx jest tests/tenantCaches.auth.test.js
 */
'use strict';

process.env.JWT_SECRET = 'tenant-caches-auth-test-secret';
delete process.env.JWT_VERSION;
process.env.SU_RATE_LIMIT_T4_PROBE = '2';

jest.mock('../startup/db', () => ({ __pool: 'main', query: async () => [[], []] }));
jest.mock('../startup/dbReadonly', () => ({ __pool: 'readonly', query: async () => [[], []], getConnection: async () => { throw new Error('no read-only pool in this test'); } }));
jest.mock('../startup/dbReport', () => ({ __pool: 'report', query: async () => [[], []] }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({ ok: true })) }));
const mockPrime = jest.fn(async () => {});
jest.mock('../lib/firmConfig', () => {
  const real = jest.requireActual('../lib/firmConfig');
  return { ...real, cfg: () => undefined, prime: (...a) => mockPrime(...a) };
});

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const tenant = require('../lib/tenant');
const apiKeys = require('../lib/apiKeys');
const tokenTenant = require('../lib/tokenTenant');
const rateLimiter = require('../lib/rateLimiter');
const hookHeaders = require('../lib/hookCredentialHeaders');

const A = tenant.implicit();
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const SELECT = 'SELECT id, label, revoked_at, expires_at, scopes FROM api_keys WHERE key_hash = ? LIMIT 1';
const TOUCH = 'UPDATE api_keys SET last_used_at = NOW() WHERE id = ?';

/** A recorder standing for ONE tenant's database: api_keys rows by raw key. */
function keyDb(name, rowsByRaw = {}) {
  const db = {
    name,
    calls: [],
    query: jest.fn(async (sql, params = []) => {
      const f = flat(sql);
      db.calls.push([f, params]);
      if (f === SELECT) {
        const raw = Object.keys(rowsByRaw).find((k) => apiKeys.hashKey(k) === params[0]);
        return [raw ? [{ revoked_at: null, expires_at: null, scopes: null, ...rowsByRaw[raw] }] : []];
      }
      return [{ affectedRows: 1 }];
    }),
  };
  db.ran = (sql) => db.calls.filter((c) => c[0] === sql);
  return db;
}

let errSpy;
beforeEach(() => {
  apiKeys.invalidateCache();
  apiKeys._touchedForTests.clear();
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { errSpy.mockRestore(); });

describe('one tenant in the registry: the key lookup path is what it was', () => {
  test('a first lookup is one SELECT and one last_used_at write; a second inside the TTL is neither — with the tenant named or not', async () => {
    expect(tenant.all()).toEqual([A]);
    const db = keyDb('only', { yck_one: { id: 5, label: 'pabbly' } });
    expect(await apiKeys.lookup(db, 'yck_one', A)).toEqual({ id: 5, label: 'pabbly', scopes: null });
    expect(await apiKeys.lookup(db, 'yck_one', A)).toEqual({ id: 5, label: 'pabbly', scopes: null });
    expect(await apiKeys.lookup(db, 'yck_one')).toEqual({ id: 5, label: 'pabbly', scopes: null });   // none named: the T6 allowance, the same entry
    expect(db.calls).toEqual([[SELECT, [apiKeys.hashKey('yck_one')]], [TOUCH, [5]]]);
    // a cache HIT bumps last_used_at too, once its own throttle has lapsed (here: cleared)
    apiKeys._touchedForTests.clear();
    await apiKeys.lookup(db, 'yck_one', A);
    expect(db.calls.slice(2)).toEqual([[TOUCH, [5]]]);
  });

  test('a miss is cached too: one SELECT, no write', async () => {
    const db = keyDb('only');
    expect(await apiKeys.lookup(db, 'yck_nobody', A)).toBeNull();
    expect(await apiKeys.lookup(db, 'yck_nobody')).toBeNull();
    expect(db.calls).toEqual([[SELECT, [apiKeys.hashKey('yck_nobody')]]]);
  });

  test('a look-alike tenant is refused without a read: null, one error line', async () => {
    const db = keyDb('only', { yck_one: { id: 5, label: 'pabbly' } });
    expect(await apiKeys.lookup(db, 'yck_one', { id: 1, slug: A.slug })).toBeNull();
    expect(db.calls).toEqual([]);
    expect(errSpy.mock.calls.map((c) => c[0])).toEqual(['[apiKeys] lookup without a registry tenant — refused']);
  });

  test('refresh-on-miss: a request that names no tenant primes as before — one prime(), no argument\'s worth of tenant', async () => {
    const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
    mockPrime.mockClear();
    const code = await new Promise((resolve) => {
      const req = { headers: { 'x-api-key': 'yci_bogus_0' }, db: keyDb('only'), method: 'GET', originalUrl: '/api/x', query: {}, body: {} };
      jwtOrApiKey(req, { status(c) { return { json: () => resolve(c) }; } }, () => resolve('next'));
    });
    expect(code).toBe(401);
    expect(mockPrime.mock.calls).toEqual([[undefined]]);
  });

  test('tenantKey: the bucket of the only tenant, named or not', () => {
    expect(rateLimiter.tenantKey({ tenant: A }, 'u6')).toBe('t1:u6');
    expect(rateLimiter.tenantKey({}, 'u6')).toBe('t1:u6');
    expect(rateLimiter.tenantKey({ tenant: A }, 6)).toBe('t1:6');
  });

  test('the credential-header union: one read per TTL, on the handle it was given, tenant named or not', async () => {
    hookHeaders.invalidateConfiguredHeaderNames();
    const db = { query: jest.fn(async () => [[{ header: 'X-Only-Secret' }]]) };
    const names = await hookHeaders.configuredHeaderNames(db, A);
    expect([...names]).toContain('x-only-secret');
    expect(await hookHeaders.configuredHeaderNames(db)).toBe(names);
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.query).toHaveBeenCalledWith(hookHeaders.UNION_SQL);
  });
});

describe('two tenants in the registry, colliding keys and ids', () => {
  let B;
  beforeAll(() => { B = tenant._test({ add: { id: 2, slug: 'tenant-two' } }); });

  describe('lib/apiKeys.js', () => {
    test('the SAME key string: found on A, not on B inside the TTL — B is asked on its own db, and A\'s row is not stamped onto it', async () => {
      const dbA = keyDb('A', { yck_shared: { id: 5, label: 'A\'s integration', scopes: '["route:/api/a"]' } });
      const dbB = keyDb('B');
      expect(await apiKeys.lookup(dbA, 'yck_shared', A)).toEqual({ id: 5, label: 'A\'s integration', scopes: ['route:/api/a'] });
      expect(await apiKeys.lookup(dbB, 'yck_shared', B)).toBeNull();
      expect(dbB.calls).toEqual([[SELECT, [apiKeys.hashKey('yck_shared')]]]);       // its own SELECT; no last_used_at write
      expect(dbA.ran(TOUCH)).toEqual([[TOUCH, [5]]]);
      // and again, both cached now: still two answers, no further read
      expect(await apiKeys.lookup(dbB, 'yck_shared', B)).toBeNull();
      expect((await apiKeys.lookup(dbA, 'yck_shared', A)).id).toBe(5);
      expect(dbA.ran(SELECT)).toHaveLength(1);
      expect(dbB.ran(SELECT)).toHaveLength(1);
    });

    test('a miss cached on B does not refuse the key on A', async () => {
      const dbA = keyDb('A', { yck_later: { id: 9, label: 'on A' } });
      const dbB = keyDb('B');
      expect(await apiKeys.lookup(dbB, 'yck_later', B)).toBeNull();
      expect(await apiKeys.lookup(dbA, 'yck_later', A)).toEqual({ id: 9, label: 'on A', scopes: null });
    });

    test('the same key on both with DIFFERENT rows: each tenant gets its own scopes and its own id', async () => {
      const dbA = keyDb('A', { yck_both: { id: 5, label: 'wide', scopes: null } });
      const dbB = keyDb('B', { yck_both: { id: 31, label: 'narrow', scopes: '["route:/api/b"]' } });
      expect(await apiKeys.lookup(dbA, 'yck_both', A)).toEqual({ id: 5, label: 'wide', scopes: null });
      expect(await apiKeys.lookup(dbB, 'yck_both', B)).toEqual({ id: 31, label: 'narrow', scopes: ['route:/api/b'] });
      expect(await apiKeys.lookup(dbA, 'yck_both', A)).toEqual({ id: 5, label: 'wide', scopes: null });
    });

    test('the SAME row id on both: each tenant\'s first use writes its own last_used_at, on its own db', async () => {
      const dbA = keyDb('A', { yck_a: { id: 5, label: 'a' } });
      const dbB = keyDb('B', { yck_b: { id: 5, label: 'b' } });
      await apiKeys.lookup(dbA, 'yck_a', A);
      await apiKeys.lookup(dbB, 'yck_b', B);
      await apiKeys.lookup(dbA, 'yck_a', A);
      await apiKeys.lookup(dbB, 'yck_b', B);
      expect(dbA.ran(TOUCH)).toEqual([[TOUCH, [5]]]);
      expect(dbB.ran(TOUCH)).toEqual([[TOUCH, [5]]]);
    });

    test('no tenant named, two registered: no answer and no read — auth fails closed', async () => {
      const dbA = keyDb('A', { yck_a: { id: 5, label: 'a' } });
      expect(await apiKeys.lookup(dbA, 'yck_a')).toBeNull();
      expect(await apiKeys.lookup(dbA, 'yck_a', null)).toBeNull();
      expect(dbA.calls).toEqual([]);
    });

    test('invalidateCache() clears every tenant\'s entries', async () => {
      const dbA = keyDb('A', { yck_a: { id: 5, label: 'a' } });
      const dbB = keyDb('B', { yck_b: { id: 5, label: 'b' } });
      await apiKeys.lookup(dbA, 'yck_a', A);
      await apiKeys.lookup(dbB, 'yck_b', B);
      apiKeys.invalidateCache();
      await apiKeys.lookup(dbA, 'yck_a', A);
      await apiKeys.lookup(dbB, 'yck_b', B);
      expect(dbA.ran(SELECT)).toHaveLength(2);
      expect(dbB.ran(SELECT)).toHaveLength(2);
    });
  });

  describe('lib/auth.jwtOrApiKey.js: refresh-on-miss', () => {
    const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
    const call = (t, key) => new Promise((resolve) => {
      const req = { headers: { 'x-api-key': key }, db: keyDb(`db${t.id}`), tenant: t, method: 'GET', originalUrl: '/api/x', query: {}, body: {} };
      const res = { status(code) { return { json: () => resolve(code) }; } };
      jwtOrApiKey(req, res, () => resolve('next'));
    });

    test('a bogus yci_ key on A forces A\'s refresh once per window — A\'s config, by name — and does not hold back B\'s', async () => {
      mockPrime.mockClear();
      const later = Date.now() + 60000;                    // past the window the one-tenant block opened on tenant 1
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => later);
      try {
        expect(await call(A, 'yci_bogus_1')).toBe(401);
        expect(mockPrime.mock.calls).toEqual([[A]]);
        expect(await call(A, 'yci_bogus_2')).toBe(401);
        expect(mockPrime.mock.calls).toEqual([[A]]);                 // A: throttled
        expect(await tenant.run(A, () => call(B, 'yci_bogus_3'))).toBe(401);
        expect(mockPrime.mock.calls).toEqual([[A], [B]]);            // B: its own window, B's config — whatever the ambient says
        expect(await call(B, 'yci_bogus_4')).toBe(401);
        expect(mockPrime.mock.calls).toEqual([[A], [B]]);
      } finally { clock.mockRestore(); }
    });
  });

  describe('lib/hookCredentialHeaders.js', () => {
    const hdb = (name, headers) => ({ name, query: jest.fn(async () => [headers.map((header) => ({ header }))]) });
    beforeEach(() => { hookHeaders.invalidateConfiguredHeaderNames(); });

    test('each tenant\'s union holds its own hooks\' header names, read on its own handle — a fresh load for A does not satisfy B', async () => {
      const dbA = hdb('A', ['X-A-Secret']);
      const dbB = hdb('B', ['X-B-Secret']);
      const a = await hookHeaders.configuredHeaderNames(dbA, A);
      const b = await hookHeaders.configuredHeaderNames(dbB, B);            // inside A's TTL
      expect(dbB.query).toHaveBeenCalledTimes(1);
      expect(a).not.toBe(b);
      expect(a.has('x-a-secret')).toBe(true);
      expect(a.has('x-b-secret')).toBe(false);
      expect(b.has('x-b-secret')).toBe(true);
      expect(b.has('x-a-secret')).toBe(false);
      // what B's receiver would store: B's custom credential header is gone, A's name is not B's business
      expect(hookHeaders.stripCredentialHeaders({ 'X-B-Secret': 's', 'x-a-secret': 'kept', host: 'h' }, null, b)).toEqual({ 'x-a-secret': 'kept', host: 'h' });
    });

    test('with no tenant named, the ambient decides (the drain runs inside tenant.run) — never the first caller\'s', async () => {
      const dbA = hdb('A', ['x-a-2']);
      const dbB = hdb('B', ['x-b-2']);
      const [a, b] = await Promise.all([
        tenant.run(A, () => hookHeaders.configuredHeaderNames(dbA)),
        tenant.run(B, () => hookHeaders.configuredHeaderNames(dbB)),
      ]);
      expect(a.has('x-a-2') && !a.has('x-b-2')).toBe(true);
      expect(b.has('x-b-2') && !b.has('x-a-2')).toBe(true);
    });

    test('single-flight is per tenant: two tenants loading at once each await their OWN read', async () => {
      const gate = {};
      const slow = (name, header) => ({ name, query: jest.fn(() => new Promise((resolve) => { gate[name] = () => resolve([[{ header }]]); })) });
      const dbA = slow('A', 'x-a-3');
      const dbB = slow('B', 'x-b-3');
      const pa1 = hookHeaders.configuredHeaderNames(dbA, A);
      const pa2 = hookHeaders.configuredHeaderNames(dbA, A);
      const pb = hookHeaders.configuredHeaderNames(dbB, B);
      expect(dbA.query).toHaveBeenCalledTimes(1);          // A's two callers share one read
      expect(dbB.query).toHaveBeenCalledTimes(1);          // B does not wait on A's
      gate.B();
      const b = await pb;                                  // B finishes while A's read is still open
      expect(b.has('x-b-3')).toBe(true);
      expect(b.has('x-a-3')).toBe(false);
      gate.A();
      const [a1, a2] = await Promise.all([pa1, pa2]);
      expect(a1).toBe(a2);
      expect(a1.has('x-a-3') && !a1.has('x-b-3')).toBe(true);
    });

    test('a hook save invalidates every tenant\'s union', async () => {
      const dbA = hdb('A', ['x-a-4']);
      const dbB = hdb('B', ['x-b-4']);
      await hookHeaders.configuredHeaderNames(dbA, A);
      await hookHeaders.configuredHeaderNames(dbB, B);
      hookHeaders.invalidateConfiguredHeaderNames();
      await hookHeaders.configuredHeaderNames(dbA, A);
      await hookHeaders.configuredHeaderNames(dbB, B);
      expect(dbA.query).toHaveBeenCalledTimes(2);
      expect(dbB.query).toHaveBeenCalledTimes(2);
    });

    test('nothing names the tenant (no argument, an unknown handle, no ambient): it throws NO_TENANT and reads nothing', async () => {
      const db = hdb('?', ['x']);
      await expect(hookHeaders.configuredHeaderNames(db)).rejects.toMatchObject({ code: 'NO_TENANT' });
      expect(db.query).not.toHaveBeenCalled();
    });
  });

  describe('the throttles keyed by an id', () => {
    test('tenantKey: the request\'s tenant in front — never the ambient; none → the shared t0 bucket', () => {
      expect(rateLimiter.tenantKey({ tenant: A }, 'u6')).toBe('t1:u6');
      expect(rateLimiter.tenantKey({ tenant: B }, 'u6')).toBe('t2:u6');
      expect(tenant.run(A, () => rateLimiter.tenantKey({ tenant: B }, 'u6'))).toBe('t2:u6');
      expect(tenant.run(B, () => rateLimiter.tenantKey({}, 'u6'))).toBe('t0:u6');
      expect(rateLimiter.tenantKey({ tenant: { id: 2, slug: 'tenant-two' } }, 'u6')).toBe('t0:u6');   // a look-alike is no tenant
    });

    test('the SU limiter: user 6 of A at the limit is refused; user 6 of B is not', async () => {
      const su = require('../lib/auth.superuser');
      su._resetRateLimits();
      const limiter = su.superuserOnlyFor('t4_probe').find((m) => m.authMeta && m.authMeta.kind === 'rateLimit');
      const hit = (t) => new Promise((resolve) => {
        const req = { auth: { userId: 6, username: 'it' }, tenant: t, db: { query: async () => [{}] }, headers: {}, method: 'POST', originalUrl: '/x' };
        const res = { set() { return res; }, status(code) { return { json: () => resolve(code) }; } };
        limiter(req, res, () => resolve('next'));
      });
      expect([await hit(A), await hit(A), await hit(A)]).toEqual(['next', 'next', 429]);
      expect([await hit(B), await hit(B), await hit(B)]).toEqual(['next', 'next', 429]);
      expect(await hit(A)).toBe(429);
    });

    describe('over HTTP', () => {
      let server;
      let base;
      const dbs = {};
      const roKeyDb = () => ({
        query: jest.fn(async (sql) => {
          if (/FROM readonly_api_keys/.test(sql)) return [[{ id: 7, label: 'jest key', expires_at: new Date(Date.now() + 3600000), revoked_at: null, scopes: null, parent_key_id: null }]];
          return [[], []];
        }),
      });
      const archive = require('../routes/api.commsArchive');
      const alertIt = require('../routes/api.alertIt');

      beforeAll(async () => {
        dbs[1] = roKeyDb();
        dbs[2] = roKeyDb();
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => { const t = req.get('x-test-tenant') === '2' ? B : A; req.tenant = t; req.db = dbs[t.id]; next(); });
        app.use(alertIt);
        app.use(require('../routes/mcp'));
        app.use(archive);
        server = await new Promise((r) => { const s = http.createServer(app).listen(0, '127.0.0.1', () => r(s)); });
        base = `http://127.0.0.1:${server.address().port}`;
      });
      afterAll(async () => { if (server.closeAllConnections) server.closeAllConnections(); await new Promise((r) => server.close(r)); });

      const post = async (t, path, body, headers = {}) => {
        const res = await fetch(base + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-test-tenant': String(t.id), ...headers },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000),
        });
        return res.status;
      };

      test('POST /api/alert/it: session key 7 of A spends its ten an hour; session key 7 of B has its own', async () => {
        alertIt._test.resetRateLimit();
        const send = (t) => post(t, '/api/alert/it', { subject: 's', message: 'm' }, { 'x-readonly-api-key': 'ycro_same_on_both' });
        const onA = [];
        for (let i = 0; i < 11; i += 1) onA.push(await send(A));
        expect(onA.slice(0, 10).filter((s) => s === 429)).toEqual([]);
        expect(onA[10]).toBe(429);
        expect(await send(B)).not.toBe(429);
        expect(await send(A)).toBe(429);
      });

      test('POST /mcp: sixty a minute for key 7 of A; key 7 of B is not limited by it', async () => {
        const send = (t) => post(t, '/mcp', [], { 'x-readonly-api-key': 'ycro_same_on_both' });   // a batch body: refused 400 right after the limiter
        const onA = [];
        for (let i = 0; i < 61; i += 1) onA.push(await send(A));
        expect(onA.slice(0, 60).every((s) => s === 400)).toBe(true);
        expect(onA[60]).toBe(429);
        expect(await send(B)).toBe(400);
        expect(await send(A)).toBe(429);
      });

      test('POST …/media/:id/purge: five wrong passwords lock user 6 of A out; user 6 of B is not locked, and B\'s right password releases only B\'s', async () => {
        const admin = require('../services/commsArchiveAdmin');
        archive._resetPasswordFailures();
        archive._resetPurgeLimit();
        let answer = 'bad';
        jest.spyOn(admin, 'isArchiveAdmin').mockImplementation(async () => true);
        const checked = jest.spyOn(admin, 'verifyOwnPassword').mockImplementation(async () => answer);
        const purged = jest.spyOn(admin, 'purge').mockImplementation(async (_db, id) => ({ id, state: 'purged', restricted: 0 }));
        const token = (t) => jwt.sign(tokenTenant.stamp({ sub: '6', username: 'it', user_auth: 'authorized', roles: ['su'], aud: 'staff' }, t), process.env.JWT_SECRET, { expiresIn: '5m' });
        const send = (t) => post(t, '/api/comms-archive/media/9/purge', { reason: 'r', confirm: '9', password: 'x' }, { authorization: `Bearer ${token(t)}` });
        try {
          const onA = [];
          for (let i = 0; i < 6; i += 1) onA.push(await send(A));
          expect(onA).toEqual([403, 403, 403, 403, 403, 429]);
          expect(checked).toHaveBeenCalledTimes(5);                  // the sixth never reached the password check
          expect(await send(B)).toBe(403);                           // the same user id on B: checked, not locked
          expect(checked).toHaveBeenCalledTimes(6);
          answer = 'ok';
          expect(await send(B)).toBe(200);                           // B's right password: its reservation is released, the purge runs
          expect(purged).toHaveBeenCalledTimes(1);
          expect(await send(A)).toBe(429);                           // A is still locked, right password or not
          expect(checked).toHaveBeenCalledTimes(7);
          answer = 'bad';
          const more = [];
          for (let i = 0; i < 5; i += 1) more.push(await send(B));   // B had ONE failure on record, not A's five
          expect(more).toEqual([403, 403, 403, 403, 429]);
        } finally {
          jest.restoreAllMocks();
          errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
          archive._resetPasswordFailures();
          archive._resetPurgeLimit();
        }
      });

      test('POST /api/comms-archive/search: user 6 of A over the limit; user 6 of B searches', async () => {
        archive._resetSearchLimit(1);
        const token = (t) => jwt.sign(tokenTenant.stamp({ sub: '6', username: 'it', user_auth: 'authorized', roles: ['su'], aud: 'staff' }, t), process.env.JWT_SECRET, { expiresIn: '5m' });
        const send = (t) => post(t, '/api/comms-archive/search', { q: 'x' }, { authorization: `Bearer ${token(t)}` });
        const first = await send(A);
        expect([401, 403, 429]).not.toContain(first);
        expect(await send(A)).toBe(429);
        expect([401, 403, 429]).not.toContain(await send(B));
        expect(await send(B)).toBe(429);
        archive._resetSearchLimit();
      });
    });
  });
});
