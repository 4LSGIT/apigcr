// tests/tenantDb.pools.test.js
//
/**
 * Tenancy T8b — a registry tenant other than the implicit one gets its own
 * three pools: lib/tenantRegistry.js's third read (tenant_credentials),
 * lib/tenantDb.js's lazy per-(tenant, role) pools, and the REAL
 * lib/dbPoolFactory.js and lib/masterCredentials.js between them.
 *
 * No pool is opened and nothing here can reach a database: mysql2.createPool
 * is a recorder whose fake pools are scripted (who is checked out, what a
 * connection attempt answers), the three startup/ modules are sentinels, and
 * the registry is read from a stub handle. lib/alerting and lib/platformDb
 * are recorders.
 *
 * Every test ends on one sweep (afterEach): nothing a test logged or alerted
 * contains a password, an account name, a ciphertext or the key.
 *
 * Modules are loaded with jest.resetModules() + require inside the test —
 * the loader and lib/tenantDb.js require lazily, after any isolateModules
 * callback would have returned.
 *
 * Mutation-checked by jest exit code (T8b report).
 *
 * Run: npx jest tests/tenantDb.pools.test.js
 */
'use strict';

const mockPools = [];
const mockCtl = { shared: null };
jest.mock('mysql2', () => ({
  createPool: (config) => {
    const pool = {
      config,
      ended: 0,
      connectError: null,
      _allConnections: [],
      _freeConnections: [],
      _connectionQueue: [],
      _removeIdleTimeoutConnectionsTimer: {},
      handlers: {},
      on: (ev, fn) => { pool.handlers[ev] = fn; return pool; },
      getConnection(cb) { return pool.connectError ? cb(pool.connectError) : cb(null, { fake: true }); },
    };
    const promisePool = mockCtl.shared || {
      pool,
      // one dead socket per pool on the marked statement: only the main pool's retry wrapper gets past it
      query: async (sql) => {
        if (/fail-once/.test(String(sql)) && !pool.failedOnce) { pool.failedOnce = true; throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }
        return [[], []];
      },
      execute: async () => [[], []],
      end: async () => { pool.ended += 1; },
      // as mysql2's promise pool does: through the CORE pool's getConnection, looked up at call time
      getConnection: () => new Promise((resolve, reject) => { pool.getConnection((e, c) => (e ? reject(e) : resolve(c))); }),
    };
    pool.promise = () => promisePool;
    mockPools.push(pool);
    return pool;
  },
}));
const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...args) => mockAlert(...args) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }) }));
const mockStartup = { db: { __pool: 'main' }, ro: { __pool: 'readonly' }, report: { __pool: 'report' } };
jest.mock('../startup/db', () => mockStartup.db);
jest.mock('../startup/dbReadonly', () => mockStartup.ro);
jest.mock('../startup/dbReport', () => mockStartup.report);

const KEY = Buffer.alloc(32, 7).toString('base64');
const OTHER_KEY = Buffer.alloc(32, 9).toString('base64');
const PW = { app: 'SENTINEL-pw-app', ro: 'SENTINEL-pw-ro', report: 'SENTINEL-pw-report', next: 'SENTINEL-pw-rotated' };
const USER = { app: 'acct_sentinel_app', ro: 'acct_sentinel_ro', report: 'acct_sentinel_rp', next: 'acct_sentinel_new' };

const ENV = [
  'host', 'user', 'password', 'database', 'port', 'INSTANCE_CONNECTION_NAME', 'ENVIRONMENT', 'TENANT_SLUG',
  'host_ro', 'user_ro', 'password_ro', 'database_ro', 'port_ro', 'INSTANCE_CONNECTION_NAME_RO',
  'host_report', 'user_report', 'password_report', 'database_report', 'port_report', 'INSTANCE_CONNECTION_NAME_REPORT',
  'MASTER_DATABASE', 'MASTER_CREDENTIALS_KEY',
];
const kept = {};
const lines = [];
const secrets = new Set();

beforeEach(() => {
  for (const k of ENV) { kept[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, { host: 'main.example.test', database: 'yc_one', MASTER_DATABASE: 'yc_master', MASTER_CREDENTIALS_KEY: KEY });
  mockPools.length = 0;
  mockCtl.shared = null;
  mockAlert.mockReset();
  lines.length = 0;
  secrets.clear();
  for (const v of [...Object.values(PW), ...Object.values(USER), KEY, OTHER_KEY]) secrets.add(v);
  for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation((...a) => { lines.push(a.map(String).join(' ')); });
});

afterEach(() => {
  // THE SWEEP: whatever this test did, nothing it logged or alerted carries a secret
  const said = lines.join('\n') + '\n' + JSON.stringify(mockAlert.mock.calls.map(([, o]) => o));
  const leaked = [...secrets].filter((s) => said.includes(s));
  for (const k of ENV) { if (kept[k] === undefined) delete process.env[k]; else process.env[k] = kept[k]; }
  jest.useRealTimers();
  jest.restoreAllMocks();
  expect(leaked).toEqual([]);
});

/** Fresh modules (the env as it is now). */
function fresh() {
  jest.resetModules();
  const out = {
    tenant: require('../lib/tenant'),
    tenantDb: require('../lib/tenantDb'),
    reg: require('../lib/tenantRegistry'),
    mc: require('../lib/masterCredentials'),
  };
  out.state = { tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [], credentials: [] };
  out.db = stubDb(out.state);
  out.reg._test({ db: out.db });
  out.load = () => out.reg.refresh();
  out.T2 = () => out.tenant.byId(2);
  return out;
}

const row = (id, slug, db_name, status = 'active') => ({ id, slug, db_name, status, credential_ref: null });
const ONE = row(1, '4lsg', 'yc_one');

function stubDb(state) {
  const calls = [];
  return {
    calls,
    getConnection: async () => ({
      query: async (arg) => {
        calls.push(arg.sql);
        if (/^START TRANSACTION|^COMMIT$/.test(arg.sql)) return [{}, undefined];
        if (/FROM tenant_hosts ORDER BY hostname$/.test(arg.sql)) return [state.hosts.map((r) => ({ ...r })), []];
        if (/^SELECT COUNT\(\*\) AS n FROM information_schema\.columns WHERE /.test(arg.sql)) return [[{ n: / IN \(/.test(arg.sql) ? 2 : 1 }], []];   // the doc_bucket column is there, and so are the uploads and comms-archive bucket columns
        if (/FROM tenants ORDER BY id$/.test(arg.sql)) return [state.tenants.map((r) => ({ ...r })), []];
        if (/^SELECT tenant_id, role, username, password_enc FROM tenant_credentials ORDER BY tenant_id, role$/.test(arg.sql)) return [state.credentials.map((r) => ({ ...r })), []];
        throw new Error('unscripted statement');
      },
      release() {},
      destroy() {},
    }),
  };
}

/** One credential row, encrypted with the key in `keyB64` (default: the service's). */
function cred(mc, tenantId, role, { username = USER[role], password = PW[role], as } = {}) {
  const enc = mc.encrypt(password, as || { tenantId, role, username });
  secrets.add(enc);
  return { tenant_id: tenantId, role, username, password_enc: enc };
}
const three = (mc, id = 2) => ['app', 'ro', 'report'].map((r) => cred(mc, id, r));

const alerts = () => mockAlert.mock.calls.map(([db, o]) => ({ sink: db, kind: o.kind, severity: o.severity, group_key: o.group_key, context: o.context }));
const unavailable = (fn) => { try { fn(); } catch (e) { return { code: e.code, reason: e.reason, tenantId: e.tenantId, role: e.role, message: e.message }; } return null; };

describe('a tenant with its three credential rows', () => {
  test('nothing is opened by a load; each role opens its own pool on first ask — the tenant\'s account, password and database — and is the same object after', async () => {
    const s = fresh();
    s.state.credentials = three(s.mc);
    expect(await s.load()).toBe(true);
    expect(await s.load()).toBe(true);
    expect(mockPools).toHaveLength(0);                                  // lazy: the loader and tenantDb open nothing themselves
    expect(mockAlert).not.toHaveBeenCalled();
    const main = s.tenantDb.getDb(s.T2());
    expect(mockPools).toHaveLength(1);
    const ro = s.tenantDb.getRoDb(s.T2());
    const report = s.tenantDb.getReportDb(s.T2());
    expect(mockPools.map((p) => [p.config.user, p.config.password, p.config.database, p.config.connectionLimit])).toEqual([
      [USER.app, PW.app, 'yc_acme', 10],
      [USER.ro, PW.ro, 'yc_acme', 3],
      [USER.report, PW.report, 'yc_acme', 3],
    ]);
    expect(new Set([main, ro, report]).size).toBe(3);
    expect(s.tenantDb.getDb(s.T2())).toBe(main);
    expect(s.tenantDb.getRoDb(s.T2())).toBe(ro);
    expect(s.tenantDb.getReportDb(s.T2())).toBe(report);
    expect(mockPools).toHaveLength(3);
    // three different kinds of handle, as tenant 1's are
    expect(typeof main.withTransaction).toBe('function');
    expect(ro.withTransaction).toBeUndefined();
    expect(report.withTransaction).toBeUndefined();
    for (const h of [main, ro, report]) expect(s.tenantDb.tenantOf(h)).toBe(s.T2());
    expect(s.tenantDb._test().open).toEqual([[2, ['app', 'report', 'ro']]]);
    // a refresh that brings the same rows changes nothing
    expect(await s.load()).toBe(true);
    expect(s.tenantDb.getDb(s.T2())).toBe(main);
    expect(mockPools).toHaveLength(3);
    expect(s.tenantDb._test()).toMatchObject({ retiring: 0, timer: false });
    expect(mockPools.every((p) => p.ended === 0)).toBe(true);
  });

  test('tenant 1 keeps the startup singletons — its getters never touch the factory, and credential rows naming it are ignored with ONE warning', async () => {
    const s = fresh();
    s.state.credentials = [...three(s.mc, 1), ...three(s.mc)];
    await s.load();
    await s.load();
    const one = s.tenant.implicit();
    expect(s.tenantDb.getDb(one)).toBe(mockStartup.db);
    expect(s.tenantDb.getRoDb(one)).toBe(mockStartup.ro);
    expect(s.tenantDb.getReportDb(one)).toBe(mockStartup.report);
    expect(mockPools).toHaveLength(0);
    expect(alerts()).toEqual([{
      sink: { sink: true }, kind: 'tenant_registry_implicit_credentials_ignored', severity: 'warning',
      group_key: 'tenant_registry_implicit_credentials_ignored', context: { code: 'implicit_credentials_ignored', tenant_id: 1 },
    }]);
    // and tenant 2's rows were installed all the same
    expect(s.tenantDb.getDb(s.T2())).not.toBe(mockStartup.db);
    expect(mockPools[0].config.user).toBe(USER.app);
  });

  test('each role connects where tenant 1\'s SAME role does: every createPool setting but account, password and database is what the startup module passes', async () => {
    Object.assign(process.env, {
      port: '3310', host_ro: 'ro.example.test', port_ro: '3311', host_report: 'report.example.test', port_report: '3312',
      user: 'main_user', password: 'main-pw', user_ro: 'ro_user', password_ro: 'ro-pw', user_report: 'report_user', password_report: 'report-pw',
    });
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    s.tenantDb.getDb(s.T2()); s.tenantDb.getRoDb(s.T2()); s.tenantDb.getReportDb(s.T2());
    const mine = mockPools.map((p) => p.config);
    expect(mine.map((c) => [c.host, c.port])).toEqual([['main.example.test', undefined], ['ro.example.test', '3311'], ['report.example.test', '3312']]);
    // tenant 1's own, built by the real startup modules in the same env
    mockPools.length = 0;
    jest.isolateModules(() => {
      jest.requireActual('../startup/db'); jest.requireActual('../startup/dbReadonly'); jest.requireActual('../startup/dbReport');
    });
    const theirs = mockPools.map((p) => p.config);
    expect(theirs.map((c) => c.user)).toEqual(['main_user', 'ro_user', 'report_user']);
    const rest = ({ user, password, database, ...o }) => o;
    expect(mine.map(rest)).toEqual(theirs.map(rest));
    expect(mine.map((c) => c.database)).toEqual(['yc_acme', 'yc_acme', 'yc_acme']);
  });

  test('the record never carries a credential; the loader and tenantDb log a tenant id, never an account', async () => {
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    s.tenantDb.getDb(s.T2());
    const rec = JSON.stringify(s.tenant.record(s.T2()));
    expect(Object.keys(s.tenant.record(s.T2())).sort()).toEqual(['archiveBucket', 'credentialRef', 'dbName', 'docBucket', 'hosts', 'status', 'uploadsBucket']);
    for (const v of secrets) expect(rec).not.toContain(v);
    expect(lines.filter((l) => /tenant 2/.test(l))).toEqual(['[tenantRegistry] tenant 2 added']);
    // a pool's own log lines say WHOSE pool, by tenant id (tenant 1's say '[db]', as they always did)
    await expect(s.tenantDb.getDb(s.T2()).query('SELECT /* fail-once */ 1')).resolves.toEqual([[], []]);
    await expect(s.tenantDb.getRoDb(s.T2()).query('SELECT /* fail-once */ 1')).rejects.toMatchObject({ code: 'ECONNRESET' });   // no retry wrapper
    expect(lines.filter((l) => /transient/.test(l))).toEqual(['[db t2] transient ECONNRESET (read) — retrying once']);
  });
});

describe('no database: TENANT_DB_UNAVAILABLE with a reason — never another tenant\'s pool, never another role\'s account', () => {
  test('no_credentials: a tenant with no rows; a tenant with an app row only has NO report and NO read-only pool', async () => {
    const s = fresh();
    await s.load();
    expect(unavailable(() => s.tenantDb.getDb(s.T2()))).toEqual({ code: 'TENANT_DB_UNAVAILABLE', reason: 'no_credentials', tenantId: 2, role: 'app', message: 'tenantDb.getDb: no database for tenant 2 (app: no_credentials)' });
    s.state.credentials = [cred(s.mc, 2, 'app'), cred(s.mc, 2, 'ro')];
    await s.load();
    const main = s.tenantDb.getDb(s.T2());
    const ro = s.tenantDb.getRoDb(s.T2());
    expect(unavailable(() => s.tenantDb.getReportDb(s.T2()))).toMatchObject({ reason: 'no_credentials', role: 'report' });
    expect(mockPools).toHaveLength(2);                                  // nothing was built for the report role
    expect(s.tenantDb._test().open).toEqual([[2, ['app', 'ro']]]);
    expect(main).not.toBe(mockStartup.db);
    expect(ro).not.toBe(mockStartup.ro);
    expect(mockAlert).not.toHaveBeenCalled();
  });

  test('no_key: rows exist and the service holds no key — every role unavailable, ONE error alert per process, raised by the loader', async () => {
    delete process.env.MASTER_CREDENTIALS_KEY;
    const s = fresh();
    process.env.MASTER_CREDENTIALS_KEY = KEY;                           // only to WRITE the rows; the service under test never sees it
    const rows = (() => { let r; jest.isolateModules(() => { r = three(require('../lib/masterCredentials')); }); return r; })();
    delete process.env.MASTER_CREDENTIALS_KEY;
    await s.load();
    expect(mockAlert).not.toHaveBeenCalled();                           // no rows yet: nothing to say
    s.state.credentials = rows;
    await s.load();
    await s.load();
    for (const fn of ['getDb', 'getRoDb', 'getReportDb']) expect(unavailable(() => s.tenantDb[fn](s.T2()))).toMatchObject({ code: 'TENANT_DB_UNAVAILABLE', reason: 'no_key', tenantId: 2 });
    expect(mockPools).toHaveLength(0);
    expect(alerts()).toEqual([{ sink: { sink: true }, kind: 'tenant_registry_no_credentials_key', severity: 'error', group_key: 'tenant_registry_no_credentials_key', context: { code: 'no_key', tenants: 1 } }]);
    expect(s.tenantDb._test().noKey).toBe(true);
    expect(s.tenantDb.getDb(s.tenant.implicit())).toBe(mockStartup.db);  // tenant 1 does not need the key
  });

  test.each([
    ['a role that is not app | ro | report', { role: 'admin' }, 'bad_role', null],
    ['a username with a space', { username: 'acct sentinel' }, 'bad_username', 'ro'],
    ['a username of 33 characters', { username: 'a'.repeat(33) }, 'bad_username', 'ro'],
    ['a username that is not a string', { username: 7 }, 'bad_username', 'ro'],
    ['a password that is not this cipher\'s format', { password_enc: 'SENTINEL-plain-text' }, 'bad_password_enc', 'ro'],
    ['a prefix and nothing behind it', { password_enc: 'MCv1:' }, 'bad_password_enc', 'ro'],
    ['a NULL password', { password_enc: null }, 'bad_password_enc', 'ro'],
  ])('bad_credentials — %s: THAT role is unavailable, the others open, one error alert, the load stands', async (_n, patch, rule, role) => {
    const s = fresh();
    secrets.add('acct sentinel'); secrets.add('SENTINEL-plain-text');
    const rows = three(s.mc);
    Object.assign(rows[1], patch);                                      // the ro row
    s.state.credentials = rows;
    expect(await s.load()).toBe(true);
    expect(await s.load()).toBe(true);
    expect(s.tenant.all().map((t) => t.id)).toEqual([1, 2]);
    expect(unavailable(() => s.tenantDb.getRoDb(s.T2()))).toMatchObject({ code: 'TENANT_DB_UNAVAILABLE', reason: role ? 'bad_credentials' : 'no_credentials', role: 'ro' });
    expect(() => s.tenantDb.getDb(s.T2())).not.toThrow();
    expect(() => s.tenantDb.getReportDb(s.T2())).not.toThrow();
    expect(mockPools.map((p) => p.config.user)).toEqual([USER.app, USER.report]);
    expect(alerts()).toEqual([{
      sink: { sink: true }, kind: 'tenant_registry_bad_credential_row', severity: 'error',
      group_key: `tenant_registry_bad_credential_row:2:${role || '?'}`, context: { code: rule, tenant_id: 2, role },
    }]);
    // corrected: the role opens, and a NEW fault of the same row is alerted again
    s.state.credentials = three(s.mc);
    await s.load();
    expect(() => s.tenantDb.getRoDb(s.T2())).not.toThrow();
    s.state.credentials = [s.state.credentials[0], { ...s.state.credentials[1], username: '' }, s.state.credentials[2]];
    await s.load();
    expect(alerts().map((a) => a.context.code)).toEqual([rule, 'bad_username']);
  });

  test.each([
    ['another tenant\'s row', (mc) => cred(mc, 2, 'app', { as: { tenantId: 3, role: 'app', username: USER.app } })],
    ['another role\'s row', (mc) => cred(mc, 2, 'app', { as: { tenantId: 2, role: 'ro', username: USER.app } })],
    ['kept under a changed username', (mc) => cred(mc, 2, 'app', { as: { tenantId: 2, role: 'app', username: USER.next } })],
  ])('bad_credentials — a ciphertext copied from %s does not decrypt: found at the first ask, one error alert however often it is asked', async (_n, make) => {
    const s = fresh();
    s.state.credentials = [make(s.mc), cred(s.mc, 2, 'ro')];
    await s.load();
    expect(mockAlert).not.toHaveBeenCalled();                           // its shape is fine: only opening it can tell
    for (let i = 0; i < 3; i += 1) expect(unavailable(() => s.tenantDb.getDb(s.T2()))).toMatchObject({ code: 'TENANT_DB_UNAVAILABLE', reason: 'bad_credentials', role: 'app' });
    await s.load();                                                     // the same row again: still known bad
    expect(unavailable(() => s.tenantDb.getDb(s.T2()))).toMatchObject({ reason: 'bad_credentials' });
    expect(mockPools).toHaveLength(0);
    expect(alerts()).toEqual([{
      sink: { sink: true }, kind: 'tenant_db_bad_credentials', severity: 'error',
      group_key: 'tenant_db_bad_credentials:2:app', context: { code: 'MASTER_CREDENTIALS_DECRYPT_FAILED', tenant_id: 2, role: 'app' },
    }]);
    expect(() => s.tenantDb.getRoDb(s.T2())).not.toThrow();             // the other role is its own row
    // the row is rewritten: tried again, and it opens
    s.state.credentials = three(s.mc);
    await s.load();
    expect(() => s.tenantDb.getDb(s.T2())).not.toThrow();
  });

  test('bad_credentials — rows written under another key', async () => {
    process.env.MASTER_CREDENTIALS_KEY = OTHER_KEY;
    let rows;
    jest.isolateModules(() => { rows = three(require('../lib/masterCredentials')); });
    process.env.MASTER_CREDENTIALS_KEY = KEY;
    const s = fresh();
    s.state.credentials = rows;
    await s.load();
    expect(unavailable(() => s.tenantDb.getDb(s.T2()))).toMatchObject({ reason: 'bad_credentials' });
    expect(alerts().map((a) => [a.kind, a.context.code])).toEqual([['tenant_db_bad_credentials', 'MASTER_CREDENTIALS_DECRYPT_FAILED']]);
  });

  test('not_live: a tenant set aside, a tenant whose row went, a tenant back in provisioning — and rows for a tenant the load does not know are skipped', async () => {
    const s = fresh();
    s.state.tenants = [ONE, row(2, 'acme', 'yc_acme'), row(3, 'bolt', 'yc_bolt')];
    s.state.credentials = [...three(s.mc), ...three(s.mc, 3), ...three(s.mc, 9), { tenant_id: 'x', role: 'app', username: 'u', password_enc: 'p' }, null];
    expect(await s.load()).toBe(true);
    const t2 = s.T2();
    const t3 = s.tenant.byId(3);
    const h3 = s.tenantDb.getDb(t3);
    s.tenantDb.getDb(t2);
    expect(s.tenantDb._test().open).toEqual([[3, ['app']], [2, ['app']]]);
    // tenant 2 is set aside (a fault of its own row); tenant 3 goes back to provisioning
    s.state.tenants = [ONE, row(2, 'acme', 'BAD NAME'), row(3, 'bolt', 'yc_bolt', 'provisioning')];
    expect(await s.load()).toBe(true);
    expect(unavailable(() => s.tenantDb.getDb(t2))).toMatchObject({ code: 'TENANT_DB_UNAVAILABLE', reason: 'not_live', tenantId: 2 });
    expect(unavailable(() => s.tenantDb.getRoDb(t3))).toMatchObject({ reason: 'not_live', tenantId: 3 });
    expect(s.tenantDb._test()).toMatchObject({ open: [], retiring: 2 });   // their pools are retired, not handed out again
    expect(s.tenantDb.tenantOf(h3)).toBe(t3);                              // a handle still names whose it was
    // back, with the same rows: a NEW pool (the retired one is never revived)
    s.state.tenants = [ONE, row(2, 'acme', 'yc_acme'), row(3, 'bolt', 'yc_bolt')];
    await s.load();
    expect(s.tenantDb.getDb(t3)).not.toBe(h3);
    // the row is gone altogether
    s.state.tenants = [ONE];
    s.state.credentials = [];
    await s.load();
    expect(unavailable(() => s.tenantDb.getDb(t3))).toMatchObject({ reason: 'not_live' });
    expect(alerts().filter((a) => /credential/.test(a.kind))).toEqual([]);  // unknown ids and junk rows: skipped, not alerted
    mockPools.forEach((p) => { p._allConnections = []; });
    s.tenantDb._test({ sweepAt: Date.now() + s.tenantDb.RETIRE_MIN_MS });
  });

  test('one handle is never handed out for two tenants', async () => {
    const s = fresh();
    s.state.tenants = [ONE, row(2, 'acme', 'yc_acme'), row(3, 'bolt', 'yc_bolt')];
    s.state.credentials = [...three(s.mc), ...three(s.mc, 3)];
    await s.load();
    mockCtl.shared = { query: async () => [[], []], end: async () => {} };   // a factory gone wrong: the same object twice
    const h = s.tenantDb.getRoDb(s.T2());
    expect(s.tenantDb.tenantOf(h)).toBe(s.T2());
    let err = null;
    try { s.tenantDb.getRoDb(s.tenant.byId(3)); } catch (e) { err = e; }
    expect(err).toMatchObject({ code: 'TENANT_DB_HANDLE_SHARED' });
    expect(s.tenantDb.tenantOf(h)).toBe(s.T2());
    expect(s.tenantDb._test().open).toEqual([[2, ['ro']]]);                  // nothing was kept for tenant 3
  });
});

describe('each load REPLACES the set', () => {
  test('a live tenant whose rows are all deleted has no credentials after the next load — and its open pools are retired', async () => {
    jest.useFakeTimers();
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    s.tenantDb.getDb(s.T2());
    s.state.credentials = [];
    await s.load();
    expect(s.tenant.all().map((t) => t.id)).toEqual([1, 2]);            // still live
    for (const fn of ['getDb', 'getRoDb', 'getReportDb']) expect(unavailable(() => s.tenantDb[fn](s.T2()))).toMatchObject({ reason: 'no_credentials' });
    expect(mockPools).toHaveLength(1);
    expect(s.tenantDb._test()).toMatchObject({ open: [], retiring: 1 });
    jest.advanceTimersByTime(s.tenantDb.RETIRE_MIN_MS);
    expect(mockPools[0].ended).toBe(1);
  });

  test('rows for a tenant that is not live are not credentials: with no key they are not what the no-key alert is about', async () => {
    delete process.env.MASTER_CREDENTIALS_KEY;
    const s = fresh();
    s.state.credentials = [
      { tenant_id: 9, role: 'app', username: 'acct_sentinel_app', password_enc: 'MCv1:' + Buffer.alloc(40, 1).toString('base64') },
      { tenant_id: 9, role: 'nope', username: 'acct sentinel', password_enc: 'x' },
    ];
    secrets.add('acct sentinel');
    expect(await s.load()).toBe(true);
    expect(mockAlert).not.toHaveBeenCalled();
    expect(s.tenantDb._test().noKey).toBe(false);
  });

  test('the retire poll is an unref\'d timer: a retired pool never holds the process open', async () => {
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    s.tenantDb.getDb(s.T2());
    mockPools[0]._allConnections = [1];                                  // busy: it will be waited for
    const unref = jest.fn();
    const set = jest.spyOn(global, 'setInterval').mockImplementation(() => ({ unref }));
    const clear = jest.spyOn(global, 'clearInterval').mockImplementation(() => {});
    s.state.credentials = [];
    await s.load();
    expect(set.mock.calls.map(([, ms]) => ms)).toEqual([s.tenantDb.RETIRE_POLL_MS]);
    expect(unref).toHaveBeenCalledTimes(1);
    mockPools[0]._allConnections = [];
    s.tenantDb._test({ sweepAt: Date.now() + s.tenantDb.RETIRE_MIN_MS });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(mockPools[0].ended).toBe(1);
  });
});

describe('credentials that cannot be put into use leave the last set in place — one error alert, code and count only', () => {
  test('the loader cannot sift the rows (a throw inside it): nothing is installed, the open pool and all three roles stay; alerted ONCE, again only after a good load', async () => {
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    const main = s.tenantDb.getDb(s.T2());
    const poison = () => Object.defineProperty({ role: 'app', username: USER.next, password_enc: 'x' }, 'tenant_id', { enumerable: false, get() { throw Object.assign(new Error(`row of ${USER.next} is ${PW.next}`), { code: 'E_ROW' }); } });
    const good = s.state.credentials;
    s.state.credentials = { map: () => [poison(), poison()] };          // what the stub hands the loader: two rows that cannot be read
    expect(await s.load()).toBe(true);                                  // the registry itself loaded
    expect(await s.load()).toBe(true);
    expect(alerts()).toEqual([{ sink: { sink: true }, kind: 'tenant_registry_credentials_not_sifted', severity: 'error', group_key: 'tenant_registry_credentials_not_sifted', context: { code: 'E_ROW', rows: 2 } }]);
    expect(mockAlert.mock.calls[0][1].message).toBe('code E_ROW; 2 credential row(s) read — the last installed set stays in use');
    expect(lines.filter((l) => /not sifted/.test(l))).toEqual(['[tenantRegistry] credential rows not sifted (E_ROW)', '[tenantRegistry] credential rows not sifted (E_ROW)']);
    expect(s.tenantDb.getDb(s.T2())).toBe(main);                        // the last installed set
    expect(() => s.tenantDb.getReportDb(s.T2())).not.toThrow();
    expect(s.tenantDb._test()).toMatchObject({ retiring: 0, timer: false });
    // a good load, then the fault again: alerted again
    s.state.credentials = good;
    await s.load();
    s.state.credentials = { map: () => [poison()] };
    await s.load();
    expect(alerts().map((a) => [a.kind, a.context])).toEqual([
      ['tenant_registry_credentials_not_sifted', { code: 'E_ROW', rows: 2 }],
      ['tenant_registry_credentials_not_sifted', { code: 'E_ROW', rows: 1 }],
    ]);
  });

  test('tenantDb cannot build the set it is handed (a throw inside install): the last set, noKey and the open pool stay; alerted ONCE, again only after a good install', async () => {
    jest.resetModules();
    const tenant = require('../lib/tenant');
    const tenantDb = require('../lib/tenantDb');
    const mc = require('../lib/masterCredentials');
    const port = tenantDb.claimCredentials();                           // the loader is not loaded here: this test is it
    const B = tenant._test({ add: { id: 2, slug: 'acme', record: { dbName: 'yc_acme', status: 'active' } } });
    const rows = (pw) => new Map([[2, { app: { username: USER.app, passwordEnc: mc.encrypt(pw, { tenantId: 2, role: 'app', username: USER.app }) } }]]);
    const first = rows(PW.app);
    for (const [, r] of first) secrets.add(r.app.passwordEnc);
    port.install(first, { noKey: false });
    const main = tenantDb.getDb(B);
    const broken = () => {
      const m = rows(PW.next);
      for (const [, r] of m) secrets.add(r.app.passwordEnc);
      m.set(3, { get app() { throw new TypeError(`${USER.next} is not a credential`); } });
      return m;
    };
    expect(() => port.install(broken(), { noKey: true })).not.toThrow();
    expect(() => port.install(broken(), { noKey: true })).not.toThrow();
    expect(alerts()).toEqual([{ sink: { sink: true }, kind: 'tenant_db_credentials_not_installed', severity: 'error', group_key: 'tenant_db_credentials_not_installed', context: { code: 'TypeError', tenants: 2 } }]);
    expect(mockAlert.mock.calls[0][1].message).toBe('code TypeError; 2 tenant(s) in the load — the last installed set stays in use');
    expect(lines.filter((l) => /not installed/.test(l))).toEqual(['[tenantDb] credentials not installed (TypeError)', '[tenantDb] credentials not installed (TypeError)']);
    expect(tenantDb.getDb(B)).toBe(main);                               // not the rotated row: nothing of the failed set is in use
    expect(tenantDb._test()).toMatchObject({ open: [[2, ['app']]], retiring: 0, timer: false, noKey: false });
    expect(mockPools.map((p) => p.config.password)).toEqual([PW.app]);
    // a good install arms it again
    port.install(first, { noKey: false });
    port.install(broken(), { noKey: false });
    expect(alerts().map((a) => a.kind)).toEqual(['tenant_db_credentials_not_installed', 'tenant_db_credentials_not_installed']);
  });
});

describe('a refused load installs no credentials', () => {
  test('the rows of a load apply() refused are not installed: the open pool stays, nothing is retired', async () => {
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    const main = s.tenantDb.getDb(s.T2());
    s.state.credentials = [cred(s.mc, 2, 'app', { username: USER.next, password: PW.next })];
    s.state.tenants = [ONE, row(2, 'acme', 'yc_one')];                  // duplicate db_name: the whole load is refused
    expect(await s.load()).toBe(false);
    expect(s.tenantDb.getDb(s.T2())).toBe(main);
    expect(() => s.tenantDb.getReportDb(s.T2())).not.toThrow();         // the last good set still holds all three
    expect(s.tenantDb._test()).toMatchObject({ retiring: 0, timer: false });
    expect(mockPools.map((p) => p.config.user)).toEqual([USER.app, USER.report]);
  });
});

describe('rotation and leaving: the old pool is retired, never ended at once', () => {
  async function rotated() {
    jest.useFakeTimers();
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    const old = s.tenantDb.getDb(s.T2());
    const oldPool = mockPools[0];
    oldPool._allConnections = [1, 2];
    oldPool._freeConnections = [1];                                     // one connection is checked out
    s.state.credentials = [cred(s.mc, 2, 'app', { password: PW.next }), s.state.credentials[1], s.state.credentials[2]];
    await s.load();
    return { s, old, oldPool };
  }

  test('a changed ciphertext: the next ask opens a new pool with the new password; the old one is ended only when nothing is checked out', async () => {
    const { s, old, oldPool } = await rotated();
    expect(oldPool.ended).toBe(0);                                      // not at once
    expect(s.tenantDb._test()).toMatchObject({ open: [], retiring: 1, timer: true });
    const next = s.tenantDb.getDb(s.T2());
    expect(next).not.toBe(old);
    expect(mockPools[1].config).toMatchObject({ user: USER.app, password: PW.next, database: 'yc_acme' });
    expect(s.tenantDb.getDb(s.T2())).toBe(next);
    jest.advanceTimersByTime(s.tenantDb.RETIRE_MIN_MS + s.tenantDb.RETIRE_POLL_MS * 5);
    expect(oldPool.ended).toBe(0);                                      // past the minimum, still busy
    oldPool._connectionQueue = [1]; oldPool._freeConnections = [1, 2];
    jest.advanceTimersByTime(s.tenantDb.RETIRE_POLL_MS);
    expect(oldPool.ended).toBe(0);                                      // all free, but a caller is queued for one
    oldPool._connectionQueue = [];
    jest.advanceTimersByTime(s.tenantDb.RETIRE_POLL_MS);
    expect(oldPool.ended).toBe(1);
    expect(s.tenantDb._test()).toMatchObject({ retiring: 0, timer: false });
    jest.advanceTimersByTime(s.tenantDb.RETIRE_CAP_MS * 2);
    expect(oldPool.ended).toBe(1);                                      // once
    expect(mockPools[1].ended).toBe(0);
    expect(mockAlert).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('the minimum: a retired pool that is IDLE is not ended before RETIRE_MIN_MS — a caller may hold it between two statements — and is at the first look after', async () => {
    jest.useFakeTimers();
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    const old = s.tenantDb.getDb(s.T2());
    s.state.credentials = [cred(s.mc, 2, 'app', { password: PW.next }), s.state.credentials[1], s.state.credentials[2]];
    await s.load();
    expect(s.tenantDb.RETIRE_MIN_MS).toBe(30000);
    expect(s.tenantDb._test()).toMatchObject({ retiring: 1, timer: true });
    jest.advanceTimersByTime(s.tenantDb.RETIRE_MIN_MS - s.tenantDb.RETIRE_POLL_MS);   // 29 looks, idle at every one
    expect(mockPools[0].ended).toBe(0);
    await expect(old.query('SELECT 1')).resolves.toEqual([[], []]);    // the handle a caller kept still answers
    expect(s.tenantDb._test()).toMatchObject({ retiring: 1, timer: true });
    jest.advanceTimersByTime(s.tenantDb.RETIRE_POLL_MS);
    expect(mockPools[0].ended).toBe(1);
    expect(s.tenantDb._test()).toMatchObject({ retiring: 0, timer: false });
    expect(mockAlert).not.toHaveBeenCalled();                           // ended idle: no warning
  });

  test('the hard cap: a pool still busy 120 s after it was retired is ended, with ONE warning alert — code, tenant id, role', async () => {
    const { s, oldPool } = await rotated();
    expect(s.tenantDb.RETIRE_CAP_MS).toBe(120000);
    expect(s.tenantDb.RETIRE_POLL_MS).toBe(1000);
    jest.advanceTimersByTime(s.tenantDb.RETIRE_CAP_MS - s.tenantDb.RETIRE_POLL_MS);
    expect(oldPool.ended).toBe(0);
    jest.advanceTimersByTime(s.tenantDb.RETIRE_POLL_MS);
    expect(oldPool.ended).toBe(1);
    expect(alerts()).toEqual([{ sink: { sink: true }, kind: 'tenant_db_retired_pool_cut', severity: 'warning', group_key: 'tenant_db_retired_pool_cut:2:app', context: { code: 'busy', tenant_id: 2, role: 'app' } }]);
    expect(s.tenantDb._test()).toMatchObject({ retiring: 0, timer: false });
  });

  test.each([
    ['a field is missing', (p) => { delete p._freeConnections; }],
    ['a field has no length', (p) => { p._connectionQueue = {}; }],
    ['reading it throws', (p) => { Object.defineProperty(p, '_allConnections', { get() { throw new Error('private'); } }); }],
  ])('mysql2\'s private fields cannot be read (%s): the pool waits for the cap — never an immediate end', async (_n, breakIt) => {
    const { s, oldPool } = await rotated();
    oldPool._freeConnections = [1, 2];                                  // it IS idle, but that can no longer be known
    breakIt(oldPool);
    jest.advanceTimersByTime(s.tenantDb.RETIRE_CAP_MS - s.tenantDb.RETIRE_POLL_MS);
    expect(oldPool.ended).toBe(0);
    jest.advanceTimersByTime(s.tenantDb.RETIRE_POLL_MS);
    expect(oldPool.ended).toBe(1);
    expect(alerts().map((a) => [a.kind, a.severity, a.context])).toEqual([['tenant_db_retired_pool_cut', 'warning', { code: 'unreadable', tenant_id: 2, role: 'app' }]]);
  });

  test('a changed username, a changed database name, a row that went: each retires that role\'s pool and only that one', async () => {
    jest.useFakeTimers();
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    const main = s.tenantDb.getDb(s.T2());
    const ro = s.tenantDb.getRoDb(s.T2());
    const report = s.tenantDb.getReportDb(s.T2());
    // ro: a new account
    s.state.credentials = [s.state.credentials[0], cred(s.mc, 2, 'ro', { username: USER.next }), s.state.credentials[2]];
    await s.load();
    expect(s.tenantDb.getDb(s.T2())).toBe(main);
    expect(s.tenantDb.getReportDb(s.T2())).toBe(report);
    const ro2 = s.tenantDb.getRoDb(s.T2());
    expect(ro2).not.toBe(ro);
    expect(mockPools[3].config.user).toBe(USER.next);
    // report: its row is deleted — no pool, and no fallback to the read-only one
    s.state.credentials = s.state.credentials.slice(0, 2);
    await s.load();
    expect(unavailable(() => s.tenantDb.getReportDb(s.T2()))).toMatchObject({ reason: 'no_credentials', role: 'report' });
    expect(s.tenantDb._test().open).toEqual([[2, ['app', 'ro']]]);
    // the tenant's database is renamed in the registry: every pool on the old name goes
    s.state.tenants = [ONE, row(2, 'acme', 'yc_acme_two')];
    await s.load();
    expect(s.tenantDb._test().open).toEqual([]);
    const main2 = s.tenantDb.getDb(s.T2());
    expect(main2).not.toBe(main);
    expect(mockPools[mockPools.length - 1].config.database).toBe('yc_acme_two');
    jest.advanceTimersByTime(s.tenantDb.RETIRE_MIN_MS);                 // all idle: ended at the first look past the minimum
    expect(mockPools.map((p) => p.ended)).toEqual([1, 1, 1, 1, 0]);
    expect(mockAlert).not.toHaveBeenCalled();
  });
});

describe('a wrong password is known at the first connection', () => {
  test.each([['ER_ACCESS_DENIED_ERROR'], ['ER_DBACCESS_DENIED_ERROR']])('%s: the engine\'s error reaches the caller unchanged; ONE error alert per (tenant, role) — code, tenant id and role, not the engine\'s text', async (code) => {
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    const main = s.tenantDb.getDb(s.T2());
    const ro = s.tenantDb.getRoDb(s.T2());
    const denied = Object.assign(new Error(`Access denied for user '${USER.app}'@'10.0.0.1' (using password: YES)`), { code, errno: 1045 });
    mockPools[0].connectError = denied;
    for (let i = 0; i < 3; i += 1) await expect(main.getConnection()).rejects.toBe(denied);
    expect(denied.message).toContain(USER.app);                          // unchanged
    expect(alerts()).toEqual([{ sink: { sink: true }, kind: 'tenant_db_access_denied', severity: 'error', group_key: 'tenant_db_access_denied:2:app', context: { code, tenant_id: 2, role: 'app' } }]);
    // another role is its own alert
    mockPools[1].connectError = Object.assign(new Error(`Access denied for user '${USER.ro}'@'10.0.0.1'`), { code });
    await expect(ro.getConnection()).rejects.toMatchObject({ code });
    expect(alerts().map((a) => a.group_key)).toEqual(['tenant_db_access_denied:2:app', 'tenant_db_access_denied:2:ro']);
  });

  test('a rotation arms the alert again: the NEW pool of that role alerts for itself, another role\'s does not', async () => {
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    const denied = () => Object.assign(new Error(`Access denied for user '${USER.app}'@'10.0.0.1' (using password: YES)`), { code: 'ER_ACCESS_DENIED_ERROR', errno: 1045 });
    const main = s.tenantDb.getDb(s.T2());
    const ro = s.tenantDb.getRoDb(s.T2());
    mockPools[0].connectError = denied();
    mockPools[1].connectError = denied();
    await expect(main.getConnection()).rejects.toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR' });
    await expect(ro.getConnection()).rejects.toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR' });
    expect(alerts().map((a) => a.group_key)).toEqual(['tenant_db_access_denied:2:app', 'tenant_db_access_denied:2:ro']);
    // the app row is rotated — to another wrong password
    s.state.credentials = [cred(s.mc, 2, 'app', { password: PW.next }), s.state.credentials[1], s.state.credentials[2]];
    await s.load();
    const main2 = s.tenantDb.getDb(s.T2());
    expect(main2).not.toBe(main);
    mockPools[2].connectError = denied();
    for (let i = 0; i < 2; i += 1) await expect(main2.getConnection()).rejects.toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR' });
    await expect(ro.getConnection()).rejects.toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR' });   // not rotated: still its one alert
    expect(alerts().map((a) => a.group_key)).toEqual(['tenant_db_access_denied:2:app', 'tenant_db_access_denied:2:ro', 'tenant_db_access_denied:2:app']);
    mockPools.forEach((p) => { p._allConnections = []; });
    s.tenantDb._test({ sweepAt: Date.now() + s.tenantDb.RETIRE_MIN_MS });
  });

  test('a pool error of another tenant\'s pool is logged as its CODE — never the error, whose text names the account; tenant 1\'s line prints the error as it always did', async () => {
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    s.tenantDb.getDb(s.T2()); s.tenantDb.getRoDb(s.T2()); s.tenantDb.getReportDb(s.T2());
    const said = [];
    console.error.mockImplementation((...a) => { said.push(a); lines.push(a.map(String).join(' ')); });
    const lost = () => Object.assign(new Error(`Access denied for user '${USER.app}'@'10.0.0.1' (using password: YES)`), { code: 'PROTOCOL_CONNECTION_LOST' });
    for (const p of mockPools) p.handlers.error(lost());
    expect(said).toEqual([
      ['MySQL pool error t2:', 'PROTOCOL_CONNECTION_LOST'],
      ['MySQL RO pool error t2:', 'PROTOCOL_CONNECTION_LOST'],
      ['MySQL report pool error t2:', 'PROTOCOL_CONNECTION_LOST'],
    ]);
    // tenant 1's builders (no tag): the error object itself, as before this file existed
    const factory = require('../lib/dbPoolFactory');
    const settings = { target: factory.roleTarget('main'), user: 'u_env', password: 'p_env', database: 'yc_one' };
    said.length = 0;
    const own = new Error('connection lost');
    for (const build of ['buildMain', 'buildReadonly', 'buildReport']) { factory[build](settings); mockPools[mockPools.length - 1].handlers.error(own); }
    expect(said).toEqual([['MySQL pool error:', own], ['MySQL RO pool error:', own], ['MySQL report pool error:', own]]);
    expect(said.every(([, e]) => e === own)).toBe(true);
  });

  test('any other connection failure is passed on and is not this alert; a good connection is handed over', async () => {
    const s = fresh();
    s.state.credentials = three(s.mc);
    await s.load();
    const main = s.tenantDb.getDb(s.T2());
    await expect(main.getConnection()).resolves.toEqual({ fake: true });
    const down = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    mockPools[0].connectError = down;
    await expect(main.getConnection()).rejects.toBe(down);
    expect(mockAlert).not.toHaveBeenCalled();
  });
});

describe('the key at boot', () => {
  test.each([
    ['not base64 of 32 bytes', Buffer.alloc(31, 1).toString('base64')],
    ['33 bytes', Buffer.alloc(33, 1).toString('base64')],
    ['not base64 at all', 'SENTINEL not a key !!'],
    ['a key with a typo that base64 would silently drop', `${KEY.slice(0, 10)}*${KEY.slice(11)}`],
  ])('set but %s: boot() rejects MASTER_CREDENTIALS_KEY_INVALID before the first read, with no retry — rows or none', async (_n, value) => {
    process.env.MASTER_CREDENTIALS_KEY = value;
    secrets.add(value);
    const s = fresh();
    let err = null;
    try { await s.reg.boot(); } catch (e) { err = e; }
    expect(err).toMatchObject({ code: 'MASTER_CREDENTIALS_KEY_INVALID' });
    expect(err.message).toMatch(/MASTER_CREDENTIALS_KEY_INVALID/);
    expect(s.db.calls).toEqual([]);
    expect(s.reg._test()).toMatchObject({ timer: false, loads: 0 });
    expect(s.tenant.all().map((t) => t.id)).toEqual([1]);
  });

  test('unset with no credential rows: the process boots, nothing is alerted', async () => {
    delete process.env.MASTER_CREDENTIALS_KEY;
    const s = fresh();
    expect(await s.reg.boot()).toBe(2);
    expect(mockAlert).not.toHaveBeenCalled();
    expect(unavailable(() => s.tenantDb.getDb(s.T2()))).toMatchObject({ reason: 'no_credentials' });
    s.reg._test({ stop: true });
  });

  test('a good key: boots', async () => {
    const s = fresh();
    s.state.credentials = three(s.mc);
    expect(await s.reg.boot()).toBe(2);
    expect(() => s.tenantDb.getDb(s.T2())).not.toThrow();
    s.reg._test({ stop: true });
  });
});

describe('the port', () => {
  test('claimCredentials is given once: the loader took it at its load, nothing else can install a credential', () => {
    const s = fresh();
    expect(() => s.tenantDb.claimCredentials()).toThrow(/already claimed/);
    expect(Object.isFrozen(s.tenantDb)).toBe(true);
  });

  test('switch unset: tenant 1\'s getters load neither the factory nor the cipher, and requiring the loader reads no key', () => {
    delete process.env.MASTER_DATABASE;
    process.env.MASTER_CREDENTIALS_KEY = 'SENTINEL not a key !!';        // would be 'invalid' if anything read it
    secrets.add('SENTINEL not a key !!');
    jest.resetModules();
    const loaded = { factory: 0, cipher: 0 };
    jest.doMock('../lib/dbPoolFactory', () => { loaded.factory += 1; return jest.requireActual('../lib/dbPoolFactory'); });
    jest.doMock('../lib/masterCredentials', () => { loaded.cipher += 1; return jest.requireActual('../lib/masterCredentials'); });
    try {
      const tenant = require('../lib/tenant');
      const tenantDb = require('../lib/tenantDb');
      const reg = require('../lib/tenantRegistry');
      expect(reg.enabled()).toBe(false);
      expect(tenantDb.getDb(tenant.implicit())).toBe(mockStartup.db);
      expect(tenantDb.getRoDb(tenant.implicit())).toBe(mockStartup.ro);
      expect(tenantDb.getReportDb(tenant.implicit())).toBe(mockStartup.report);
      expect(loaded).toEqual({ factory: 0, cipher: 0 });
      expect(tenantDb._test()).toEqual({ open: [], retiring: 0, timer: false, noKey: false });
      expect(mockPools).toHaveLength(0);
      expect(lines).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.dontMock('../lib/dbPoolFactory');
      jest.dontMock('../lib/masterCredentials');
    }
  });
});
