// tests/alertSinkOwner.real.test.js
//
// Tenancy R2c — the fallback of the alert sink, driven through the REAL
// lib/alerting.js alert(), the REAL lib/tenantDb.js and the REAL
// lib/platformDb.js together, with the real lib/tenantRegistry.js,
// lib/masterCredentials.js and lib/dbPoolFactory.js between them. None of
// those is mocked: the other R2c suites stand a recorder in for at least one
// of the three, so none of them can show what the three do to each other.
//
// THE CASE. The switch is set (env ALERT_SINK=platform), the platform tenant
// is live in the registry, and its app credential does not decrypt. Asking
// for the sink then asks lib/tenantDb for the platform tenant's handle, which
// fails and RAISES AN ALERT of its own — through platformDb(), that is,
// through the question that is being answered. What is locked:
//   - the owner is the wired tenant, at every ask, and nothing throws;
//   - the wired store holds EXACTLY two alert rows, each once however often
//     the sink is asked for: lib/tenantDb's tenant_db_bad_credentials (error)
//     and lib/platformDb's alert_sink_fallback (warning);
//   - no pool is ever opened for the platform tenant, so no statement of any
//     kind reaches its database;
//   - the question does not recurse: lib/tenantDb is asked for the platform
//     tenant's handle once per ask, never from inside its own alert.
//
// No pool is opened and nothing here can reach a database: mysql2.createPool
// is a recorder (and is expected never to be called), the wired tenant's
// three startup/ pools are recorders, and the registry is read from a stub
// handle. Every name, key and password is invented.
//
// Modules are loaded with jest.resetModules() + require inside the test: the
// loader and lib/tenantDb.js require lazily. Mutation-checked by jest exit
// code (R2c review-fixes report).
//
// Run: npx jest tests/alertSinkOwner.real.test.js
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read once, when lib/tenant.js loads; this file's own process.env

const mockPools = [];
jest.mock('mysql2', () => ({
  createPool: (config) => {
    const statements = [];
    const promisePool = { query: async (sql) => { statements.push(String(sql)); return [[], []]; }, execute: async () => [[], []], end: async () => {}, getConnection: async () => ({}) };
    const pool = { config, statements, on: () => pool, getConnection: (cb) => cb(null, {}), promise: () => promisePool };
    mockPools.push(pool);
    return pool;
  },
}));
const mockWired = { statements: [] };
jest.mock('../startup/db', () => ({
  query: async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    mockWired.statements.push({ text, params });
    if (/^INSERT( IGNORE)? INTO system_alerts/.test(text)) {
      // INSERT IGNORE on the unique dedup_key, as the engine does it
      const key = params[9];
      const there = key != null && mockWired.statements.filter((s) => /INTO system_alerts/.test(s.text) && s.params[9] === key).length > 1;
      return [{ affectedRows: there ? 0 : 1, insertId: mockWired.statements.length }];
    }
    if (/^(INSERT|UPDATE|DELETE)/.test(text)) return [{ affectedRows: 1, insertId: 1 }];
    return [[]];
  },
}));
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));

const KEY = Buffer.alloc(32, 7).toString('base64');   // invented
const ENV = ['host', 'user', 'password', 'database', 'port', 'INSTANCE_CONNECTION_NAME', 'ENVIRONMENT', 'TENANT_SLUG', 'MASTER_DATABASE', 'MASTER_CREDENTIALS_KEY', 'ALERT_SINK'];
const kept = {};
let lines;

beforeEach(() => {
  for (const k of ENV) { kept[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, { host: 'main.example.test', database: 'yc_three', MASTER_DATABASE: 'yc_master', MASTER_CREDENTIALS_KEY: KEY });
  mockPools.length = 0;
  mockWired.statements.length = 0;
  lines = [];
  for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation((...a) => { lines.push(a.map(String).join(' ')); });
});
afterEach(() => {
  for (const k of ENV) { if (kept[k] === undefined) delete process.env[k]; else process.env[k] = kept[k]; }
  jest.restoreAllMocks();
});

const row = (id, slug, db_name) => ({ id, slug, db_name, status: 'active', credential_ref: null });

function stubRegistry(state) {
  return {
    getConnection: async () => ({
      query: async (arg) => {
        if (/^START TRANSACTION|^COMMIT$/.test(arg.sql)) return [{}, undefined];
        if (/FROM tenant_hosts ORDER BY hostname$/.test(arg.sql)) return [[], []];
        if (/^SELECT COUNT\(\*\) AS n FROM information_schema\.columns WHERE /.test(arg.sql)) return [[{ n: / IN \(/.test(arg.sql) ? 2 : 1 }], []];
        if (/FROM tenants ORDER BY id$/.test(arg.sql)) return [state.tenants.map((r) => ({ ...r })), []];
        if (/^SELECT tenant_id, role, username, password_enc FROM tenant_credentials ORDER BY tenant_id, role$/.test(arg.sql)) return [state.credentials.map((r) => ({ ...r })), []];
        throw new Error('unscripted statement');
      },
      release() {},
      destroy() {},
    }),
  };
}

// The world: three tenants as production has them, loaded by the real registry loader.
async function world(credentialsOf) {
  jest.resetModules();
  const s = {
    tenant: require('../lib/tenant'),
    tenantDb: require('../lib/tenantDb'),
    reg: require('../lib/tenantRegistry'),
    mc: require('../lib/masterCredentials'),
    platform: require('../lib/platformDb'),
    alerting: require('../lib/alerting'),
    wiredPool: require('../startup/db'),
  };
  const state = { tenants: [row(1, 'platform', 'yc_platform'), row(2, 'demo', 'yc_demo'), row(3, '4lsg', 'yc_three')], credentials: credentialsOf(s.mc) };
  s.reg._test({ db: stubRegistry(state) });
  expect(await s.reg.refresh()).toBe(true);
  s.P = s.tenant.byId(1);
  s.W = s.tenant.implicit();
  return s;
}

const cred = (mc, tenantId, role, as) => {
  const username = `acct_invented_${role}`;
  return { tenant_id: tenantId, role, username, password_enc: mc.encrypt(`INVENTED-pw-${role}`, as || { tenantId, role, username }) };
};
const good = (mc) => ['app', 'ro', 'report'].map((r) => cred(mc, 1, r));
// the app row's ciphertext was made for another tenant's row: it does not decrypt as tenant 1's
const undecryptable = (mc) => [cred(mc, 1, 'app', { tenantId: 2, role: 'app', username: 'acct_invented_app' }), cred(mc, 1, 'ro'), cred(mc, 1, 'report')];

const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const alertRows = () => mockWired.statements.filter((s) => /INTO system_alerts/.test(s.text) && !(s.params[9] != null && mockWired.statements.find((o) => /INTO system_alerts/.test(o.text) && o.params[9] === s.params[9]) !== s))
  .map((s) => ({ kind: s.params[1], group_key: s.params[2], severity: s.params[3], context: JSON.parse(s.params[6]) }));

test('the world is real: with a credential that decrypts, the switch moves the sink to the platform tenant and its pool is opened by lib/tenantDb', async () => {
  const s = await world(good);
  expect(s.tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
  expect(s.W.id).toBe(3);
  expect(jest.isMockFunction(s.alerting.alert)).toBe(false);
  expect(jest.isMockFunction(s.tenantDb.getDb)).toBe(false);
  expect(jest.isMockFunction(s.platform.sinkOwner)).toBe(false);
  expect(s.platform.sinkOwner()).toBe(s.W);          // the switch unset
  expect(mockPools).toHaveLength(0);
  process.env.ALERT_SINK = 'platform';
  expect(s.platform.sinkOwner()).toBe(s.P);
  expect(mockPools).toHaveLength(1);
  expect([mockPools[0].config.user, mockPools[0].config.database]).toEqual(['acct_invented_app', 'yc_platform']);
  expect(s.platform.platformDb()).not.toBe(s.wiredPool);
  await settle();
  expect(alertRows()).toEqual([]);
});

test('the platform tenant\'s credential does not decrypt: the owner is the wired tenant, two rows on the wired store, nothing of the platform tenant\'s is opened, no recursion, no throw', async () => {
  const s = await world(undecryptable);
  process.env.ALERT_SINK = 'platform';

  let owner;
  expect(() => { owner = s.platform.sinkOwner(); }).not.toThrow();
  expect(owner).toBe(s.W);
  expect(s.platform.platformDb()).toBe(s.wiredPool);
  expect(s.platform.isSinkOwner(s.W)).toBe(true);
  expect(s.platform.isSinkOwner(s.P)).toBe(false);
  await settle();

  const two = [
    { kind: 'alert_sink_fallback', group_key: 'alert_sink:fallback', severity: 'warning', context: { code: 'bad_credentials' } },
    { kind: 'tenant_db_bad_credentials', group_key: 'tenant_db_bad_credentials:1:app', severity: 'error', context: { code: 'MASTER_CREDENTIALS_DECRYPT_FAILED', tenant_id: 1, role: 'app' } },
  ];
  const byKind = (a, b) => a.kind.localeCompare(b.kind);
  expect(alertRows().sort(byKind)).toEqual(two);
  // the credential's own alert is raised first — from inside the question — and lands on the wired store
  expect(alertRows().map((r) => r.kind)).toEqual(['tenant_db_bad_credentials', 'alert_sink_fallback']);

  // asked again and again, and through a real alert(): the same two rows, the same owner
  for (let i = 0; i < 5; i += 1) expect(s.platform.sinkOwner()).toBe(s.W);
  await s.alerting.alert(s.platform.platformDb(), { source: 'app', kind: 'invented_kind', group_key: 'invented:1', severity: 'warning', title: 'An invented alert', dedup_key: 'invented:1' });
  await settle();
  expect(alertRows().filter((r) => r.kind !== 'invented_kind').sort(byKind)).toEqual(two);
  expect(alertRows().filter((r) => r.kind === 'invented_kind')).toHaveLength(1);

  // nothing of the platform tenant's was opened: no pool, so no statement
  expect(mockPools).toHaveLength(0);
  // no recursion: the row was tried ONCE (lib/tenantDb does not try a failed row again), and no stack was exhausted
  expect(lines.filter((l) => /^\[tenantDb\] tenant 1 \(app\): its credential cannot be used/.test(l))).toEqual(['[tenantDb] tenant 1 (app): its credential cannot be used (MASTER_CREDENTIALS_DECRYPT_FAILED)']);
  expect(lines.filter((l) => /Maximum call stack|RangeError/.test(l))).toEqual([]);
  // every statement of this test went to the wired store, and none carries the invented password or key
  const said = JSON.stringify(mockWired.statements) + lines.join('\n');
  expect(said).not.toContain('INVENTED-pw');
  expect(said).not.toContain(KEY);
  // the log says the fallback once
  expect(lines.filter((l) => /^\[platformDb\].*bad_credentials/.test(l))).toHaveLength(1);
});
