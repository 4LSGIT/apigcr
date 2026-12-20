// tests/tenantCaches.data2.test.js
//
/**
 * Tenancy T4b, second cut — the remaining data caches and in-flight slots
 * answer per tenant. Two registry tenants with COLLIDING keys (the same brand
 * id, host + path, credential id on both): no cross answer, no shared slot.
 *
 *  1. services/brandService.js getCached — (tenant, brand id).
 *  2. services/hostRouteService.js lookup — one state per tenant: Map, TTL,
 *     in-flight load, last good Map; no tenant → null, logged once.
 *  3. services/casey/notes.js current, services/documentSyncService.js
 *     _buildFolderInventory, services/phoneIngestService.js _getFirmNumbers.
 *  4. services/fieldDefReconciler.js scheduleReconcile — a slot per tenant;
 *     the follow-up runs inside its tenant's ambient, on its trigger's handle.
 *     A follow-up's .finally inherits the ambient of the call that scheduled
 *     the run (AsyncLocalStorage follows the promise chain), so a test whose
 *     first trigger has an ambient cannot tell whether the tenant.run around
 *     the follow-up is there. The case that needs it: a first trigger with NO
 *     ambient whose handle names the tenant, and a queued trigger on a bare
 *     handle — pinned by its own test.
 *  5. services/oauthService.js refreshTokens — in flight by (tenant, id).
 *  6. lib/firmConfig.js — the env fallback is the implicit tenant's only.
 *
 * Every reader is also driven with a handle that names no tenant (what a
 * transaction connection, a scripted mock or a raw pool is): it goes by the
 * ambient; with two tenants and no ambient it throws NO_TENANT before any
 * query (hostRouteService.lookup, which never throws, answers null).
 *
 * NOT behaviour-tested here, pinned on source in
 * tests/tenantCaches.sweep.test.js: availabilityService's free/busy key,
 * eventService's gcal alert throttle, portalCardEngine's refusal gate,
 * videoService's failing flag, the two admin schemaReady promises and the
 * route limiters (their functions are not exported / need a provider).
 *
 * The ONE-TENANT block runs first (a registered tenant cannot be removed) and
 * pins statements and query counts.
 *
 * No pool: the three startup/ modules are stubs and every db is a recorder
 * (on a dev machine 127.0.0.1:3306 is production). Every wait is bounded.
 * Mutation-checked by jest exit code (T4b report).
 *
 * Run: npx jest tests/tenantCaches.data2.test.js
 */
'use strict';

jest.mock('../startup/db', () => ({ __pool: 'main', query: async () => [[], []] }));
jest.mock('../startup/dbReadonly', () => ({ __pool: 'readonly', query: async () => [[], []] }));
jest.mock('../startup/dbReport', () => ({ __pool: 'report', query: async () => [[], []] }));

const tenant = require('../lib/tenant');
const tenantDb = require('../lib/tenantDb');
const firmConfig = require('../lib/firmConfig');
const brands = require('../services/brandService');
const hostRoutes = require('../services/hostRouteService');
const notes = require('../services/casey/notes');
const docSync = require('../services/documentSyncService');
const phoneIngest = require('../services/phoneIngestService');
const reconciler = require('../services/fieldDefReconciler');
const oauth = require('../services/oauthService');

const A = tenant.implicit();
let B;
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const bounded = (p, ms = 2000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), ms).unref())]);
const codeOf = async (fn) => { try { await fn(); return 'no throw'; } catch (err) { return err.code || err.message; } };
const tick = () => new Promise((r) => setImmediate(r));

/** A recorder standing for ONE tenant's database; `answer(sql, params)` gives the rows. */
function recDb(name, answer) {
  const db = {
    name, calls: [], gate: null, fail: false,
    query: async (sql, params = []) => {
      const f = flat(sql);
      db.calls.push([f, params]);
      if (db.gate) await db.gate;
      if (db.fail) throw new Error(`${name} is down`);
      return [answer(f, params)];
    },
  };
  return db;
}
const brandDb = (name) => recDb(name, (f, p) => [{ id: p[0], name: `${name} brand ${p[0]}`, active: 1 }]);
const routeDb = (name) => recDb(name, () => [{ id: 1, host: 'www.4lsg.com', path: '', kind: 'page', target: `${name}-home`, mode: 'serve', is_site: 1, active: 1 }]);
const notesDb = (name) => recDb(name, () => [{ scope: 'global', version: 3, body: `${name} notes` }]);
const invDb = (name) => recDb(name, () => [{ dir: `/${name}/cases/x`, files: 2, newest: null }]);
const linesDb = (name, number) => recDb(name, () => [{ phone_number: number }]);

let errSpy; let logSpy;
beforeEach(() => {
  brands.invalidate();
  hostRoutes._reset();
  notes.clearCache();
  docSync._clearInventoryCache();
  phoneIngest.resetFirmNumberCache();
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { errSpy.mockRestore(); logSpy.mockRestore(); });

const BRAND_SQL = 'SELECT * FROM brands WHERE id = ? LIMIT 1';

// ═══ ONE TENANT ═══════════════════════════════════════════════════════════

describe('one tenant in the registry: statements and counts are what they were', () => {
  test('brandService.getCached: an anonymous handle with no ambient answers — one read per brand inside the TTL', async () => {
    expect(tenant.all()).toEqual([A]);
    const db = brandDb('only');                                               // a scripted mock / raw pool: the registry does not know it
    expect(tenantDb.tenantOf(db)).toBeNull();
    expect((await brands.getCached(db, 7)).name).toBe('only brand 7');
    expect((await brands.getCached(db, 7)).name).toBe('only brand 7');
    expect((await brands.getCached(db, '7')).name).toBe('only brand 7');
    expect(db.calls).toEqual([[BRAND_SQL, [7]]]);
    await brands.getCached(db, 8);
    expect(db.calls).toHaveLength(2);
    brands.invalidate();
    await brands.getCached(db, 7);
    expect(db.calls).toHaveLength(3);
  });

  test('hostRouteService.lookup: one shared read while fresh, for the registry\'s own handle (what pageLanding passes) and for an anonymous one; never the no-tenant answer', async () => {
    const db = routeDb('only');
    const [r1, r2] = await Promise.all([hostRoutes.lookup(db, 'WWW.4lsg.com', ''), hostRoutes.lookup(db, 'www.4lsg.com', '')]);
    expect([r1.target, r2.target]).toEqual(['only-home', 'only-home']);
    expect(await hostRoutes.lookup(db, 'www.4lsg.com', '/none')).toBeNull();
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0][0]).toMatch(/^SELECT id, host, path, .* FROM host_routes WHERE active = 1$/);
    hostRoutes.invalidate();
    await hostRoutes.lookup(db, 'www.4lsg.com', '');
    expect(db.calls).toHaveLength(2);
    // the handle tenantDb hands out (routes/pageLanding.js's dbOf()), no ambient: resolved, never "no tenant"
    hostRoutes._reset();
    const real = tenantDb.getDb(A);
    const realQuery = real.query;
    real.query = routeDb('pool').query;
    try { expect((await hostRoutes.lookup(real, 'www.4lsg.com', '')).target).toBe('pool-home'); } finally { real.query = realQuery; }
    expect(errSpy).not.toHaveBeenCalled();
  });

  test('hostRouteService.lookup: a failed refresh keeps the last Map and answers; with none yet it answers null', async () => {
    const db = routeDb('only');
    db.fail = true;
    expect(await hostRoutes.lookup(db, 'www.4lsg.com', '')).toBeNull();
    hostRoutes._reset();
    db.fail = false;
    expect((await hostRoutes.lookup(db, 'www.4lsg.com', '')).target).toBe('only-home');
    hostRoutes.invalidate();
    db.fail = true;
    expect((await hostRoutes.lookup(db, 'www.4lsg.com', '')).target).toBe('only-home');
    expect(errSpy.mock.calls.map((c) => c[0])).toEqual(['[host_routes] cache refresh failed:', '[host_routes] cache refresh failed:']);
  });

  test('casey notes, the folder inventory and the firm numbers: one read each while cached', async () => {
    const n = notesDb('only');
    expect((await notes.current(n)).global).toBe('only notes');
    expect((await notes.current(n)).global).toBe('only notes');
    expect(n.calls).toHaveLength(1);
    await notes.current(n, { fresh: true });
    expect(n.calls).toHaveLength(2);

    const i = invDb('only');
    const inv = await docSync._buildFolderInventory(i);
    expect(await docSync._buildFolderInventory(i)).toBe(inv);
    expect(i.calls).toHaveLength(1);
    await docSync._buildFolderInventory(i, { noCache: true });
    expect(i.calls).toHaveLength(2);

    const p = linesDb('only', '(248) 555-0101');
    const set = await phoneIngest._getFirmNumbers(p);
    expect(await phoneIngest._getFirmNumbers(p)).toBe(set);
    expect([...set]).toEqual(['2485550101']);
    expect(p.calls).toEqual([['SELECT phone_number FROM phone_lines WHERE active = 1', []]]);
  });

  test('scheduleReconcile: calls during a run collapse into ONE follow-up carrying the latest trigger', async () => {
    const real = reconciler.reconcile;
    const runs = [];
    let open;
    reconciler.reconcile = jest.fn((db, opts) => { runs.push([db.name, opts.trigger]); return runs.length === 1 ? new Promise((r) => { open = r; }) : Promise.resolve(); });
    try {
      reconciler.scheduleReconcile({ name: 'd1' }, { trigger: 'first' });
      reconciler.scheduleReconcile({ name: 'd2' }, { trigger: 'second' });
      reconciler.scheduleReconcile({ name: 'd3' }, { trigger: 'third' });
      expect(runs).toEqual([['d1', 'first']]);
      open();
      await tick(); await tick();
      expect(runs).toEqual([['d1', 'first'], ['d3', 'third']]);
      await tick(); await tick();
      reconciler.scheduleReconcile({ name: 'd4' }, { trigger: 'fourth' });   // the slot is free again
      expect(runs).toHaveLength(3);
      await tick();
    } finally { reconciler.reconcile = real; }
  });

  test('oauth refreshTokens: a refresh in flight for a credential is shared, with no ambient', async () => {
    const untouched = { name: 'anon', query: jest.fn(), getConnection: jest.fn() };
    oauth._internals.inFlightRefreshes.set(`${A.id}:5`, Promise.resolve('the refresh already in flight'));
    try {
      expect(await bounded(oauth.refreshTokens(untouched, 5))).toBe('the refresh already in flight');
      expect(untouched.query.mock.calls.length + untouched.getConnection.mock.calls.length).toBe(0);
    } finally { oauth._internals.inFlightRefreshes.clear(); }
  });

  test('firmConfig: the implicit tenant still falls back to env', () => {
    firmConfig._test({ db: null });
    process.env.IT_EMAIL = 'it-env@fixture.test';
    try {
      expect(firmConfig.cfg('email_it')).toBe('it-env@fixture.test');
      expect(firmConfig.cfgFor(A, 'email_it')).toBe('it-env@fixture.test');
    } finally { delete process.env.IT_EMAIL; }
  });
});

// ═══ TWO TENANTS ══════════════════════════════════════════════════════════

describe('two tenants, colliding keys', () => {
  beforeAll(() => { B = tenant._test({ add: { id: 2, slug: 'tenant-two' } }); });

  test('brandService.getCached: brand 7 of A and brand 7 of B are two entries, one read each', async () => {
    const a = brandDb('a');
    const b = brandDb('b');
    const name = (t, db) => tenant.run(t, async () => (await brands.getCached(db, 7)).name);
    expect(await name(A, a)).toBe('a brand 7');
    expect(await name(B, b)).toBe('b brand 7');
    expect(await name(A, a)).toBe('a brand 7');
    expect(await name(B, b)).toBe('b brand 7');
    expect([a.calls.length, b.calls.length]).toEqual([1, 1]);
    expect((await tenant.run(B, () => brands.getCached(b, 7))).name).toBe('b brand 7');
  });

  test('brandService.getCached: an anonymous handle goes by the ambient; with none it is NO_TENANT and no query — never another tenant\'s brand', async () => {
    const a = brandDb('a');
    await tenant.run(A, () => brands.getCached(a, 7));
    const bare = brandDb('bare');
    expect(await codeOf(() => brands.getCached(bare, 7))).toBe('NO_TENANT');
    expect(bare.calls).toEqual([]);
    expect(await brands.getCached(bare, 'not-an-id')).toBeNull();               // no id: nothing to key, as before
  });

  test('hostRouteService.lookup: the same host and path on both — each tenant its own pin, its own read', async () => {
    const a = routeDb('a');
    const b = routeDb('b');
    const target = (t, db) => tenant.run(t, async () => (await hostRoutes.lookup(db, 'www.4lsg.com', '')).target);
    expect(await target(A, a)).toBe('a-home');
    expect(await target(B, b)).toBe('b-home');
    expect(await target(A, a)).toBe('a-home');
    expect([a.calls.length, b.calls.length]).toEqual([1, 1]);
  });

  test('hostRouteService.lookup: two tenants loading at once do not share the in-flight load, and each keeps its own Map whichever finishes last', async () => {
    const a = routeDb('a');
    const b = routeDb('b');
    let openA;
    a.gate = new Promise((r) => { openA = r; });
    const pa = tenant.run(A, () => hostRoutes.lookup(a, 'www.4lsg.com', ''));  // A's load is out
    const rb = await bounded(tenant.run(B, () => hostRoutes.lookup(b, 'www.4lsg.com', '')));   // B must not wait on A's
    expect(rb.target).toBe('b-home');
    openA();
    expect((await bounded(pa)).target).toBe('a-home');                          // A finished last: B's Map is still B's
    expect((await tenant.run(B, () => hostRoutes.lookup(b, 'www.4lsg.com', ''))).target).toBe('b-home');
    expect([a.calls.length, b.calls.length]).toEqual([1, 1]);
  });

  test('hostRouteService.lookup: B\'s failed refresh answers null, not A\'s pin; A\'s failed refresh keeps A\'s; invalidate() marks both due', async () => {
    const a = routeDb('a');
    const b = routeDb('b');
    expect((await tenant.run(A, () => hostRoutes.lookup(a, 'www.4lsg.com', ''))).target).toBe('a-home');
    b.fail = true;
    expect(await tenant.run(B, () => hostRoutes.lookup(b, 'www.4lsg.com', ''))).toBeNull();
    b.fail = false;
    hostRoutes.invalidate();
    a.fail = true;
    expect((await tenant.run(A, () => hostRoutes.lookup(a, 'www.4lsg.com', ''))).target).toBe('a-home');
    expect((await tenant.run(B, () => hostRoutes.lookup(b, 'www.4lsg.com', ''))).target).toBe('b-home');
    expect([a.calls.length, b.calls.length]).toEqual([2, 2]);
  });

  test('hostRouteService.lookup: no tenant nameable → null, no read, ONE log line per process however many requests; the registry\'s own handle still resolves with no ambient', async () => {
    const bare = routeDb('bare');
    await tenant.run(A, () => hostRoutes.lookup(routeDb('a'), 'www.4lsg.com', ''));
    for (let i = 0; i < 3; i++) expect(await hostRoutes.lookup(bare, 'www.4lsg.com', '')).toBeNull();
    expect(bare.calls).toEqual([]);
    expect(errSpy.mock.calls.map((c) => c[0])).toEqual([expect.stringMatching(/^\[host_routes\] lookup without a tenant \(NO_TENANT\) — no pin served: /)]);
    const real = tenantDb.getDb(A);
    const realQuery = real.query;
    real.query = routeDb('pool').query;
    try {
      hostRoutes.invalidate();
      expect((await hostRoutes.lookup(real, 'www.4lsg.com', '')).target).toBe('pool-home');
      expect(await codeOf(async () => { const r = await tenant.run(B, () => hostRoutes.lookup(real, 'www.4lsg.com', '')); if (r !== null) throw new Error('served'); })).toBe('no throw');   // A's handle under B: refused, null
    } finally { real.query = realQuery; }
    expect(errSpy.mock.calls.map((c) => String(c[0]).slice(0, 50))).toEqual([
      '[host_routes] lookup without a tenant (NO_TENANT) ',
      '[host_routes] lookup without a tenant (TENANT_MISM',
    ]);
  });

  test('casey notes, the folder inventory and the firm numbers are each tenant\'s own; an anonymous handle with no ambient is NO_TENANT and no query', async () => {
    const na = notesDb('a'); const nb = notesDb('b');
    expect((await tenant.run(A, () => notes.current(na))).global).toBe('a notes');
    expect((await tenant.run(B, () => notes.current(nb))).global).toBe('b notes');
    expect((await tenant.run(A, () => notes.current(na))).global).toBe('a notes');
    expect([na.calls.length, nb.calls.length]).toEqual([1, 1]);

    const ia = invDb('a'); const ib = invDb('b');
    expect((await tenant.run(A, () => docSync._buildFolderInventory(ia))).dirs).toEqual(expect.arrayContaining(['/a/cases/x']));
    expect((await tenant.run(B, () => docSync._buildFolderInventory(ib))).dirs).toEqual(expect.arrayContaining(['/b/cases/x']));
    expect((await tenant.run(B, () => docSync._buildFolderInventory(ib))).dirs).not.toEqual(expect.arrayContaining(['/a/cases/x']));
    expect([ia.calls.length, ib.calls.length]).toEqual([1, 1]);

    const pa = linesDb('a', '2485550101'); const pb = linesDb('b', '3135550102');
    expect([...await tenant.run(A, () => phoneIngest._getFirmNumbers(pa))]).toEqual(['2485550101']);
    expect([...await tenant.run(B, () => phoneIngest._getFirmNumbers(pb))]).toEqual(['3135550102']);
    expect([...await tenant.run(A, () => phoneIngest._getFirmNumbers(pa))]).toEqual(['2485550101']);
    expect([pa.calls.length, pb.calls.length]).toEqual([1, 1]);

    const bare = recDb('bare', () => []);
    expect(await codeOf(() => notes.current(bare))).toBe('NO_TENANT');
    expect(await codeOf(() => docSync._buildFolderInventory(bare))).toBe('NO_TENANT');
    expect(await codeOf(() => phoneIngest._getFirmNumbers(bare))).toBe('NO_TENANT');
    expect(bare.calls).toEqual([]);
  });

  test('scheduleReconcile: a tenant\'s run in flight does not swallow the other tenant\'s trigger; a follow-up runs in ITS tenant\'s ambient on its trigger\'s handle', async () => {
    const real = reconciler.reconcile;
    const runs = [];
    let openA;
    reconciler.reconcile = jest.fn((db, opts) => {
      runs.push([db.name, opts.trigger, (tenant.current() || {}).id]);
      return db.name === 'a1' ? new Promise((r) => { openA = r; }) : Promise.resolve();
    });
    try {
      tenant.run(A, () => reconciler.scheduleReconcile({ name: 'a1' }, { trigger: 'a-first' }));
      tenant.run(B, () => reconciler.scheduleReconcile({ name: 'b1' }, { trigger: 'b-first' }));    // must run now
      tenant.run(A, () => reconciler.scheduleReconcile({ name: 'a2' }, { trigger: 'a-second' }));   // A's follow-up
      expect(runs).toEqual([['a1', 'a-first', A.id], ['b1', 'b-first', B.id]]);
      openA();   // the .finally inherits A's ambient from the call that scheduled the run: this case cannot show the tenant.run (the next test does)
      await tick(); await tick(); await tick();
      expect(runs.slice(2)).toEqual([['a2', 'a-second', A.id]]);
      // no tenant nameable: logged, not scheduled, never throws
      expect(() => reconciler.scheduleReconcile({ name: 'bare' }, { trigger: 'bare' })).not.toThrow();
      await tick();
      expect(runs).toHaveLength(3);
      expect(errSpy.mock.calls.map((c) => c[0])).toEqual([expect.stringMatching(/^\[fieldDefReconciler\] bare: not scheduled — /)]);
    } finally { reconciler.reconcile = real; }
  });

  test('scheduleReconcile: a run scheduled with NO ambient on a tenant\'s own handle runs its follow-up under THAT tenant', async () => {
    // The first trigger has no ambient (a boot path, a timer): its handle names the
    // tenant. The .finally therefore settles with no ambient either, and the queued
    // trigger's handle is bare — only the tenant.run(t) around the follow-up names
    // a tenant for it. Without it: NO_TENANT with two tenants, logged, never run.
    const real = reconciler.reconcile;
    const hA = tenantDb.getDb(A);
    const bare = { name: 'bare' };
    const runs = [];
    let open;
    reconciler.reconcile = jest.fn((db, opts) => {
      runs.push([opts.trigger, (tenant.current() || {}).id, db === hA ? 'hA' : db === bare ? 'bare' : '?']);
      return opts.trigger === 'first' ? new Promise((r) => { open = r; }) : Promise.resolve();
    });
    try {
      expect(tenant.current()).toBeNull();
      reconciler.scheduleReconcile(hA, { trigger: 'first' });
      tenant.run(A, () => reconciler.scheduleReconcile(bare, { trigger: 'second' }));   // queued on A's slot
      expect(runs).toEqual([['first', undefined, 'hA']]);
      open();
      await tick(); await tick(); await tick();
      expect(runs.slice(1)).toEqual([['second', A.id, 'bare']]);
      expect(errSpy).not.toHaveBeenCalled();
    } finally { reconciler.reconcile = real; }
  });

  test('rotateInternal: the env key is displaced into the previous slot for the IMPLICIT tenant only', async () => {
    const { _rotateInternal } = require('../routes/admin.apiKeys');
    const blankDb = () => {
      const db = { updates: [] };
      db.query = async (sql, params) => {
        if (/^SELECT `value` FROM app_settings/.test(sql)) return [[{ value: null }]];
        if (/^UPDATE app_settings SET `value` = CASE/.test(sql)) { db.updates.push(params); return [{ affectedRows: 2 }]; }
        return [[]];
      };
      return db;
    };
    const saved = process.env.INTERNAL_API_KEY;
    process.env.INTERNAL_API_KEY = 'the-deployments-env-key';
    try {
      const a = blankDb(); const b = blankDb(); const viaAmbient = blankDb();
      expect(await _rotateInternal(a, A)).toEqual({ hadPrevious: true });
      expect(a.updates[0][1]).toBe('the-deployments-env-key');
      expect(await _rotateInternal(b, B)).toEqual({ hadPrevious: false });
      expect(b.updates[0][1]).toBeNull();                       // never the deployment's key in tenant two's previous slot
      expect(b.updates[0][0]).toMatch(/^yci_/);
      await tenant.run(B, () => _rotateInternal(viaAmbient));   // not named: the ambient
      expect(viaAmbient.updates[0][1]).toBeNull();
      expect(await codeOf(() => _rotateInternal(blankDb()))).toBe('NO_TENANT');
    } finally { if (saved === undefined) delete process.env.INTERNAL_API_KEY; else process.env.INTERNAL_API_KEY = saved; }
  });

  test('oauth refreshTokens: credential 5 in flight for A is not B\'s credential 5; with no tenant it rejects NO_TENANT', async () => {
    const pendingA = Promise.resolve('a is already refreshing');
    oauth._internals.inFlightRefreshes.set(`${A.id}:5`, pendingA);
    try {
      expect(await bounded(tenant.run(A, () => oauth.refreshTokens({ name: 'a' }, 5)))).toBe('a is already refreshing');
      const dbB = { name: 'b', query: jest.fn(async () => { throw new Error('b reached its own refresh'); }), getConnection: jest.fn(async () => { throw new Error('b reached its own refresh'); }) };
      const pb = tenant.run(B, () => oauth.refreshTokens(dbB, 5));
      expect(oauth._internals.inFlightRefreshes.has(`${B.id}:5`)).toBe(true);
      await expect(bounded(pb)).rejects.toThrow();                               // B's own attempt, on B's handle
      expect(dbB.query.mock.calls.length + dbB.getConnection.mock.calls.length).toBeGreaterThan(0);
      expect(oauth._internals.inFlightRefreshes.has(`${B.id}:5`)).toBe(false);
      expect(oauth._internals.inFlightRefreshes.get(`${A.id}:5`)).toBe(pendingA);
      expect(await codeOf(() => oauth.refreshTokens({ name: 'bare' }, 5))).toBe('NO_TENANT');
    } finally { oauth._internals.inFlightRefreshes.clear(); }
  });

  test('firmConfig: the env fallback is the implicit tenant\'s only — another tenant without the row gets null, with the row its own value', async () => {
    firmConfig._test({ db: null });
    firmConfig._test({ tenant: B, db: null });
    process.env.IT_EMAIL = 'it-env@fixture.test';
    process.env.EMAIL_DOMAIN = 'env-domain.fixture.test';
    try {
      expect(firmConfig.cfgFor(A, 'email_it')).toBe('it-env@fixture.test');
      expect(tenant.run(A, () => firmConfig.cfg('email_it'))).toBe('it-env@fixture.test');
      expect(firmConfig.cfgFor(B, 'email_it')).toBeNull();
      expect(tenant.run(B, () => firmConfig.cfg('email_it'))).toBeNull();
      const legacy = Object.keys(firmConfig.REGISTRY).find((k) => firmConfig.REGISTRY[k].legacyEnv === 'EMAIL_DOMAIN');
      if (legacy) expect(firmConfig.cfgFor(B, legacy)).toBeNull();
      firmConfig._test({ tenant: B, db: { query: async () => [[{ key: 'email_it', value: 'it@b.fixture.test' }]] } });
      await firmConfig.prime(B);
      expect(firmConfig.cfgFor(B, 'email_it')).toBe('it@b.fixture.test');
      expect(firmConfig.cfgFor(A, 'email_it')).toBe('it-env@fixture.test');
    } finally {
      delete process.env.IT_EMAIL; delete process.env.EMAIL_DOMAIN;
      firmConfig._test({ tenant: B, db: null });
      firmConfig._test({ tenant: B, resetCache: true });
    }
  });
});
