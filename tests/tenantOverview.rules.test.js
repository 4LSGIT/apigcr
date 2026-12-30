// tests/tenantOverview.rules.test.js
//
// services/platform/tenantOverview.js without a database (tenancy PC2): the
// shape of the overview and of one tenant's detail, which statements are sent
// and with what limits, a tenant whose own database fails or never answers
// (its failure is its own, and bounded), a tenant with no pool, a registry
// without the migrations ledger, without the provisioning ledger and without
// the doc_bucket column, the scrub of a ledger row's detail, and the source
// rule: nothing of a stored credential but its tenant and role is ever read.
// The real engine: tests/tenantOverview.mysql.test.js.
//
// Every name is made up (example.test; schemas yc_*).
'use strict';

const fs = require('fs');
const path = require('path');

const svc = require('../services/platform/tenantOverview');
const fake = require('./helpers/schemaDriftFake');
const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'services', 'platform', 'tenantOverview.js'), 'utf8');

const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const d = (s) => new Date(s);
const SHA = 'a'.repeat(64);

function registryState(over = {}) {
  return {
    tables: ['tenant_provisioning_steps', 'tenant_migrations'],
    bucketColumn: true,
    tenants: [
      { id: 1, slug: '4lsg', db_name: 'yc_one', status: 'active', created_at: d('2026-01-01T00:00:00Z'), doc_bucket: null },
      { id: 2, slug: 'acme', db_name: 'yc_acme', status: 'active', created_at: d('2026-12-01T00:00:00Z'), doc_bucket: 'acme-docs' },
      { id: 3, slug: 'birch', db_name: 'yc_birch', status: 'suspended', created_at: d('2026-12-02T00:00:00Z'), doc_bucket: null },
      { id: 4, slug: 'elm', db_name: 'yc_elm', status: 'provisioning', created_at: d('2026-12-03T00:00:00Z'), doc_bucket: null },
    ],
    hosts: [
      { hostname: 'acme.platform.example.test', tenant_id: 2, role: 'app', kind: 'platform', status: 'active', verified_at: null },
      { hostname: 'one.example.test', tenant_id: 1, role: 'app', kind: 'custom', status: 'active', verified_at: d('2026-02-01T00:00:00Z') },
      { hostname: 'www.acme.example.test', tenant_id: 2, role: 'public', kind: 'custom', status: 'pending', verified_at: null },
    ],
    credentials: [{ tenant_id: 2, role: 'app' }, { tenant_id: 2, role: 'ro' }, { tenant_id: 3, role: 'report' }, { tenant_id: 3, role: 'app' }],
    steps: [
      { tenant_id: 2, step: 'activate', status: 'done', started_at: d('2026-12-01T03:00:00Z'), finished_at: d('2026-12-01T03:00:05Z'), detail: null },
      { tenant_id: 2, step: 'schema', status: 'done', started_at: d('2026-12-01T01:00:00Z'), finished_at: d('2026-12-01T01:10:00Z'), detail: { statements: 412, template: 'v1', password: 'never', nested: { api_key: 'never', count: 2, list: [{ secretThing: 1, ok: true }] }, tokenCount: 3, cipherText: 'never' } },
      { tenant_id: 4, step: 'schema', status: 'running', started_at: d('2026-12-03T02:00:00Z'), finished_at: null, detail: '{"statements":7,"passphrase":"never"}' },
      { tenant_id: 4, step: 'validate', status: 'done', started_at: d('2026-12-03T01:00:00Z'), finished_at: d('2026-12-03T01:00:01Z'), detail: null },
    ],
    // tenant 1 applied a and b; tenant 2 applied a, then failed b; tenant 3 has nothing
    migrations: [
      { id: 1, tenant_id: 1, script: 'scripts/a.js', script_sha256: SHA, outcome: 'applied', exit_code: 0, last_line: 'GO — a', started_at: d('2026-12-10T00:00:00Z'), finished_at: d('2026-12-10T00:00:01Z') },
      { id: 2, tenant_id: 2, script: 'scripts/a.js', script_sha256: SHA, outcome: 'failed', exit_code: 1, last_line: 'NO-GO — a', started_at: d('2026-12-10T00:01:00Z'), finished_at: d('2026-12-10T00:01:01Z') },
      { id: 3, tenant_id: 2, script: 'scripts/a.js', script_sha256: SHA, outcome: 'applied', exit_code: 0, last_line: 'GO — a', started_at: d('2026-12-10T00:02:00Z'), finished_at: d('2026-12-10T00:02:01Z') },
      { id: 4, tenant_id: 1, script: 'scripts/b.js', script_sha256: SHA, outcome: 'applied', exit_code: 0, last_line: 'GO — b', started_at: d('2026-12-11T00:00:00Z'), finished_at: d('2026-12-11T00:00:01Z') },
      { id: 5, tenant_id: 2, script: 'scripts/b.js', script_sha256: SHA, outcome: 'timeout', exit_code: null, last_line: null, started_at: d('2026-12-11T00:01:00Z'), finished_at: d('2026-12-11T00:11:00Z') },
    ],
    ...over,
  };
}

/** A control-plane handle that answers the service's own statements from `state`, and records what it was sent. */
function master(state) {
  const sent = [];
  const pick = (r, cols) => Object.fromEntries(cols.map((c) => [c, r[c]]));
  const query = async (arg) => {
    sent.push(arg);
    if (typeof arg !== 'object' || typeof arg.sql !== 'string') throw new Error('a bare statement');
    if (state.fail && state.fail.on.test(arg.sql)) throw state.fail.err;
    if (state.hang && state.hang.test(arg.sql)) return new Promise(() => {});
    const v = arg.values || [];
    switch (arg.sql) {
      case svc.TABLES_SQL: return [state.tables.map((t) => ({ t })), []];
      case svc.BUCKET_COLUMN_SQL: return [[{ n: state.bucketColumn ? 1 : 0 }], []];
      case svc.STORAGE_COLUMNS_SQL:
        if (!state.bucketColumn) throw new Error('the second question is asked only of a registry that has doc_bucket');
        return [[{ n: state.storageColumns === undefined ? 2 : state.storageColumns }], []];
      case svc.TENANTS_SQL_STORAGE:
        if (!state.bucketColumn || (state.storageColumns !== undefined && state.storageColumns !== 2)) throw Object.assign(new Error("Unknown column 'uploads_bucket'"), { code: 'ER_BAD_FIELD_ERROR' });
        return [state.tenants.map((r) => ({ uploads_bucket: null, archive_bucket: null, ...r })), []];
      case svc.TENANTS_SQL:
        if (!state.bucketColumn) throw Object.assign(new Error("Unknown column 'doc_bucket'"), { code: 'ER_BAD_FIELD_ERROR' });
        return [state.tenants.map((r) => ({ ...r })), []];
      case svc.TENANTS_SQL_NO_BUCKET: return [state.tenants.map((r) => pick(r, ['id', 'slug', 'db_name', 'status', 'created_at'])), []];
      case svc.HOSTS_SQL: return [state.hosts.map((r) => ({ ...r })), []];
      case svc.CREDENTIAL_ROLES_SQL: return [state.credentials.map((r) => ({ ...r })), []];
      case svc.STEPS_SQL:
        if (!state.tables.includes('tenant_provisioning_steps')) throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' });
        return [state.steps.map((r) => pick(r, ['tenant_id', 'step', 'status', 'started_at', 'finished_at'])), []];
      case svc.STEPS_DETAIL_SQL:
        return [state.steps.filter((r) => r.tenant_id === v[0]).sort((a, b) => (a.finished_at || a.started_at) - (b.finished_at || b.started_at)).map((r) => pick(r, ['step', 'status', 'started_at', 'finished_at', 'detail'])), []];
      case svc.MIGRATIONS_LATEST_SQL: {
        if (!state.tables.includes('tenant_migrations')) throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' });
        const last = new Map();
        for (const r of state.migrations) last.set(`${r.tenant_id}:${r.script}`, r);
        return [[...last.values()].sort((a, b) => a.id - b.id).map((r) => pick(r, ['id', 'tenant_id', 'script', 'script_sha256', 'outcome', 'finished_at'])), []];
      }
      case svc.MIGRATIONS_COUNT_SQL: {
        const n = new Map();
        for (const r of state.migrations) n.set(r.tenant_id, (n.get(r.tenant_id) || 0) + 1);
        return [[...n].map(([tenant_id, c]) => ({ tenant_id, n: String(c) })), []];
      }
      case svc.MIGRATIONS_RECENT_SQL:
        return [state.migrations.filter((r) => r.tenant_id === v[0]).sort((a, b) => b.id - a.id).slice(0, 20).map((r) => pick(r, ['id', 'script', 'script_sha256', 'outcome', 'exit_code', 'last_line', 'started_at', 'finished_at'])), []];
      default: throw new Error('unscripted statement: ' + arg.sql);
    }
  };
  return { sent, query };
}

/**
 * tenantPoolFor over per-tenant behaviours: rows | Error (the pool cannot be had) | 'throws' (the read fails) | 'hangs'.
 * That is the HEALTH question. Any other statement is the schema drift check's (PC2.5): it is answered from
 * `schemas[id]` — { snap, ...the fake handle's options } — or from a small healthy schema, by ONE handle per tenant
 * (as lib/tenantDb.js hands out one pool), and noted in `drifted`, never in `sent`.
 */
function pools(by, schemas = {}) {
  const asked = [];
  const sent = [];
  const drifted = [];
  const handles = new Map();
  const schemaOf = (id) => {
    if (!handles.has(id)) { const { snap, ...opts } = schemas[id] || {}; handles.set(id, fake.handle(snap || fake.base(), opts)); }
    return handles.get(id);
  };
  const made = new Map();
  const tenantPoolFor = (row) => {
    asked.push(row);
    const how = by[row.id];
    if (how instanceof Error) throw how;
    if (made.has(row.id)) return made.get(row.id);
    const pool = {
      query: async (arg) => {
        if (arg && arg.sql !== svc.HEALTH_SQL) { drifted.push({ id: row.id, key: schemaOf(row.id).keyOf(arg.sql) }); return schemaOf(row.id).query(arg); }
        sent.push({ id: row.id, arg });
        if (how === 'hangs') return new Promise(() => {});
        if (how === 'throws') throw Object.assign(new Error("Access denied for user 'yc_t3_app'@'10.1.2.3'"), { code: 'ER_ACCESS_DENIED_ERROR' });
        return [how, []];
      },
    };
    made.set(row.id, pool);
    return pool;
  };
  return { asked, sent, drifted, tenantPoolFor };
}

const HB = (iso) => ({ key: 'process_jobs_last_heartbeat_at', value: iso });
const SW = (iso) => ({ key: 'alert_last_sweep_at', value: iso });
const GOOD = { 1: [HB('2026-12-29T11:59:30.000Z'), SW('2026-12-29T11:00:00.000Z')], 2: [HB('2026-12-29T11:50:00.000Z')], 3: [] };
const HEALTH = { enabled: true, loads: 3, lastLoadAt: '2026-12-29T11:59:00.000Z', lastOkAt: '2026-12-29T11:59:00.000Z', consecutiveFailures: 0, lastErrorCode: null, liveCount: 3, docBucketColumn: true };

function make(state = registryState(), by = GOOD, schemas = {}, clock = { at: NOW }) {
  const m = master(state);
  const p = pools(by, schemas);
  const s = svc.create({ masterPool: m, tenantPoolFor: p.tenantPoolFor, now: () => clock.at, registryHealth: () => HEALTH, implicitId: 1 });
  return { s, m, p, state, clock };
}

beforeEach(() => { svc._test({ resetDrift: true }); });
afterEach(() => { jest.useRealTimers(); });

describe('the overview', () => {
  test('every tenant, whole: hosts, credential roles, provisioning, migrations, health', async () => {
    const { s } = make();
    const o = await s.overview();
    expect(o.registry).toBe(HEALTH);
    expect(o.asOf).toBe('2026-12-29T12:00:00.000Z');
    expect([o.ledgerTable, o.provisioningTable, o.docBucketColumn]).toEqual([true, true, true]);
    expect(o.tenants).toEqual([
      {
        id: 1, slug: '4lsg', status: 'active', isImplicit: true, dbName: 'yc_one', docBucket: null, uploadsBucket: null, archiveBucket: null, createdAt: '2026-01-01T00:00:00.000Z',
        hosts: [{ hostname: 'one.example.test', role: 'app', kind: 'custom', status: 'active', verifiedAt: '2026-02-01T00:00:00.000Z' }],
        credentialRoles: [], provisioning: null,
        migrations: { recorded: 2, walked: true, behind: [] },
        health: { ok: true, heartbeatAt: '2026-12-29T11:59:30.000Z', heartbeatAgeSec: 30, alertSweepAt: '2026-12-29T11:00:00.000Z', error: null },
        drift: null,                                                    // tenant 1 is what the others are compared with
      },
      {
        id: 2, slug: 'acme', status: 'active', isImplicit: false, dbName: 'yc_acme', docBucket: 'acme-docs', uploadsBucket: null, archiveBucket: null, createdAt: '2026-12-01T00:00:00.000Z',
        hosts: [
          { hostname: 'acme.platform.example.test', role: 'app', kind: 'platform', status: 'active', verifiedAt: null },
          { hostname: 'www.acme.example.test', role: 'public', kind: 'custom', status: 'pending', verifiedAt: null },
        ],
        credentialRoles: ['app', 'ro'],
        provisioning: { lastStep: 'activate', lastStatus: 'done', at: '2026-12-01T03:00:05.000Z' },
        migrations: { recorded: 3, walked: true, behind: ['scripts/b.js'] },
        health: { ok: true, heartbeatAt: '2026-12-29T11:50:00.000Z', heartbeatAgeSec: 600, alertSweepAt: null, error: null },
        drift: null,                                                    // the list never computes it: nothing is kept yet
      },
      {
        id: 3, slug: 'birch', status: 'suspended', isImplicit: false, dbName: 'yc_birch', docBucket: null, uploadsBucket: null, archiveBucket: null, createdAt: '2026-12-02T00:00:00.000Z',
        hosts: [], credentialRoles: ['app', 'report'], provisioning: null,
        migrations: { recorded: 0, walked: true, behind: ['scripts/a.js', 'scripts/b.js'] },
        health: null,                                                   // suspended: migrations still walk it, its database is not asked
        drift: null,
      },
      {
        id: 4, slug: 'elm', status: 'provisioning', isImplicit: false, dbName: 'yc_elm', docBucket: null, uploadsBucket: null, archiveBucket: null, createdAt: '2026-12-03T00:00:00.000Z',
        hosts: [], credentialRoles: [],
        provisioning: { lastStep: 'schema', lastStatus: 'running', at: '2026-12-03T02:00:00.000Z' },
        migrations: { recorded: 0, walked: false, behind: [] },
        health: null,
        drift: null,
      },
    ]);
  });

  test('the registry statements: fixed texts, each an object with the time limit, none with a value', async () => {
    const { s, m } = make();
    await s.overview();
    expect(m.sent).toEqual([svc.TABLES_SQL, svc.BUCKET_COLUMN_SQL, svc.STORAGE_COLUMNS_SQL, svc.TENANTS_SQL_STORAGE, svc.HOSTS_SQL, svc.CREDENTIAL_ROLES_SQL, svc.STEPS_SQL, svc.MIGRATIONS_LATEST_SQL, svc.MIGRATIONS_COUNT_SQL].map((sql) => ({ sql, values: [], timeout: svc.STATEMENT_MS })));
    expect(svc.STATEMENT_MS).toBe(5000);
  });

  test('only an ACTIVE tenant is asked for a pool — a suspended one never (a view builds no pool); each is asked once, one bounded statement the server ends itself', async () => {
    const { s, p } = make();
    await s.overview();
    expect(p.asked).toEqual([{ id: 1, slug: '4lsg', status: 'active' }, { id: 2, slug: 'acme', status: 'active' }]);
    p.asked.length = 0;
    expect((await s.detail('birch')).tenant.health).toBeNull();
    expect(p.asked).toEqual([]);
    expect([svc.HEALTH_SERVER_MS, svc.HEALTH_SERVER_MS < svc.HEALTH_MS]).toEqual([1500, true]);
    expect(p.sent).toEqual([1, 2].map((id) => ({ id, arg: { sql: svc.HEALTH_SQL, values: ['process_jobs_last_heartbeat_at', 'alert_last_sweep_at'], timeout: 2000 } })));
    expect(svc.HEALTH_SQL).toBe('SELECT /*+ MAX_EXECUTION_TIME(1500) */ `key`, `value` FROM app_settings WHERE `key` IN (?, ?)');
  });

  test('a heartbeat that is not a time is no heartbeat; one in the future is age 0', async () => {
    const { s } = make(registryState(), { 1: [HB('not a time')], 2: [HB('2026-12-29T12:00:09.000Z')] });
    const o = await s.overview();
    expect(o.tenants[0].health).toEqual({ ok: true, heartbeatAt: null, heartbeatAgeSec: null, alertSweepAt: null, error: null });
    expect(o.tenants[1].health.heartbeatAgeSec).toBe(0);
  });
});

describe('one tenant\'s failure is its own', () => {
  test('no pool, a failing read: that tenant is ok:false with a CODE — never the engine\'s text — and the others are whole', async () => {
    const noPool = Object.assign(new Error('tenantDb.getDb: no database for tenant 2 (app: no_credentials)'), { code: 'TENANT_DB_UNAVAILABLE', reason: 'no_credentials' });
    const { s } = make(registryState(), { 1: GOOD[1], 2: noPool });
    const o = await s.overview();
    expect(o.tenants.map((t) => t.health && [t.health.ok, t.health.error])).toEqual([[true, null], [false, 'TENANT_DB_UNAVAILABLE:no_credentials'], null, null]);
    const o2 = await make(registryState(), { 1: GOOD[1], 2: 'throws' }).s.overview();
    expect(o2.tenants.map((t) => t.health && [t.health.ok, t.health.error])).toEqual([[true, null], [false, 'ER_ACCESS_DENIED_ERROR'], null, null]);
    expect(JSON.stringify(o2)).not.toMatch(/yc_t3_app|10\.1\.2\.3|Access denied|no database for/);
    expect(o2.tenants[0].health.heartbeatAgeSec).toBe(30);
    expect(o.tenants[1].health).toEqual({ ok: false, heartbeatAt: null, heartbeatAgeSec: null, alertSweepAt: null, error: 'TENANT_DB_UNAVAILABLE:no_credentials' });
    expect(JSON.stringify(o)).not.toMatch(/yc_t3_app|10\.1\.2\.3|Access denied|no database for/);
    expect(o.tenants[0].health.heartbeatAgeSec).toBe(30);
  });

  test('an error whose code is a sentence is shown as ERROR', async () => {
    const odd = Object.assign(new Error('x'), { code: "can't reach db.internal.example.test" });
    const { s } = make(registryState(), { 1: new Error('no code at all'), 2: odd });
    const o = await s.overview();
    expect([o.tenants[0].health.error, o.tenants[1].health.error]).toEqual(['ERROR', 'ERROR']);
  });

  test('a tenant whose database never answers is given up on at 2 s — not before, and the overview does not wait longer', async () => {
    jest.useFakeTimers();
    const { s } = make(registryState(), { 1: GOOD[1], 2: 'hangs' });
    let out = null;
    s.overview().then((o) => { out = o; });
    await jest.advanceTimersByTimeAsync(svc.HEALTH_MS - 1);
    expect(out).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    expect(out).not.toBeNull();
    expect(svc.HEALTH_MS).toBe(2000);
    expect(out.tenants.map((t) => t.health && [t.health.ok, t.health.error])).toEqual([[true, null], [false, 'HEALTH_TIMEOUT'], null, null]);
  });

  test('the tenants are asked at once: three that never answer cost one limit, not three', async () => {
    jest.useFakeTimers();
    const state = registryState();
    state.tenants[2].status = 'active';
    const { s, p } = make(state, { 1: 'hangs', 2: 'hangs', 3: 'hangs' });
    let out = null;
    s.overview().then((o) => { out = o; });
    await jest.advanceTimersByTimeAsync(0);
    expect(p.sent.map((x) => x.id)).toEqual([1, 2, 3]);
    await jest.advanceTimersByTimeAsync(svc.HEALTH_MS);
    expect(out.tenants.filter((t) => t.health).map((t) => t.health.error)).toEqual(['HEALTH_TIMEOUT', 'HEALTH_TIMEOUT', 'HEALTH_TIMEOUT']);
  });
});

describe('a tenant that does not answer costs it one connection', () => {
  afterEach(() => { jest.useRealTimers(); });

  // one pool object per tenant, as lib/tenantDb.js hands out; each query waits until the test lets it go
  function stalled() {
    const calls = [];
    const pool = { query: (arg) => new Promise((resolve, reject) => { calls.push({ arg, resolve, reject }); }) };
    const m = master(registryState({ tenants: [registryState().tenants[1]], hosts: [], credentials: [], steps: [], migrations: [] }));
    const mk = () => svc.create({ masterPool: m, tenantPoolFor: () => pool, now: () => NOW, registryHealth: () => HEALTH, implicitId: 1 });
    return { calls, pool, mk };
  }
  const healthOf = (o) => o.tenants[0].health;

  test('the server\'s own limit (ER_QUERY_TIMEOUT) is the same answer as ours: HEALTH_TIMEOUT', async () => {
    const { calls, mk } = stalled();
    const p = mk().overview();
    await new Promise((r) => setImmediate(r));
    calls[0].reject(Object.assign(new Error('Query execution was interrupted, maximum statement execution time exceeded'), { code: 'ER_QUERY_TIMEOUT', errno: 3024 }));
    const o = await p;
    expect(healthOf(o)).toEqual({ ok: false, heartbeatAt: null, heartbeatAgeSec: null, alertSweepAt: null, error: 'HEALTH_TIMEOUT' });
    expect(JSON.stringify(o)).not.toMatch(/interrupted/);
  });

  test('ONE question per pool at a time: five overviews while one is out send one statement, each answers at its own limit, and all read the one answer', async () => {
    jest.useFakeTimers();
    const { calls, mk } = stalled();
    const outs = [];
    for (let i = 0; i < 5; i++) { mk().overview().then((o) => outs.push(o)); await jest.advanceTimersByTimeAsync(100); }   // five requests, five service objects
    expect(calls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(svc.HEALTH_MS - 500);          // the first one's limit: 2 s after ITS start
    expect(outs.map((o) => healthOf(o).error)).toEqual(['HEALTH_TIMEOUT']);
    expect(calls).toHaveLength(1);
    const late = mk().overview();                                       // still out: a sixth sends nothing either
    await jest.advanceTimersByTimeAsync(50);
    expect(calls).toHaveLength(1);
    calls[0].resolve([[HB('2026-12-29T11:59:00.000Z')], []]);
    await jest.advanceTimersByTimeAsync(0);
    expect((await late).tenants[0].health).toMatchObject({ ok: true, heartbeatAgeSec: 60 });
    expect(outs.map((o) => healthOf(o).ok)).toEqual([false, true, true, true, true]);
    expect(calls).toHaveLength(1);
  });

  test('nothing is kept once the read settles: the next overview asks again — after an answer and after a failure', async () => {
    const { calls, mk } = stalled();
    let p = mk().overview();
    await new Promise((r) => setImmediate(r));
    calls[0].resolve([[], []]);
    expect(healthOf(await p).ok).toBe(true);
    p = mk().overview();
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(2);
    calls[1].reject(Object.assign(new Error('x'), { code: 'ECONNRESET' }));
    expect(healthOf(await p).error).toBe('ECONNRESET');
    p = mk().overview();
    await new Promise((r) => setImmediate(r));
    expect(calls).toHaveLength(3);
    calls[2].resolve([[], []]);
    await p;
  });

  test('another tenant\'s pool is another question: one stalled tenant holds nobody else back', async () => {
    const a = stalled();
    const other = { query: jest.fn(async () => [[HB('2026-12-29T11:59:30.000Z')], []]) };
    const first = a.mk().overview();
    await new Promise((r) => setImmediate(r));
    const s2 = svc.create({ masterPool: master(registryState({ tenants: [registryState().tenants[0]], hosts: [], credentials: [], steps: [], migrations: [] })), tenantPoolFor: () => other, now: () => NOW, registryHealth: () => HEALTH, implicitId: 1 });
    expect((await s2.overview()).tenants[0].health.ok).toBe(true);
    expect((await s2.overview()).tenants[0].health.ok).toBe(true);
    expect(other.query).toHaveBeenCalledTimes(2);
    a.calls[0].resolve([[], []]);
    await first;
  });
});

describe('a registry read that was given up on sends nothing more', () => {
  afterEach(() => { jest.useRealTimers(); });

  test.each([['overview', (s) => s.overview()], ['detail', (s) => s.detail('acme')]])('%s: the statement that was out when the limit passed is the last one sent, even when it answers afterwards', async (_n, run) => {
    jest.useFakeTimers();
    const m = master(registryState());
    const real = m.query;
    let release = null;
    m.query = (arg) => {
      if (arg.sql !== svc.HOSTS_SQL) return real(arg);
      m.sent.push(arg);
      return new Promise((resolve) => { release = () => resolve([[], []]); });
    };
    const s = svc.create({ masterPool: m, tenantPoolFor: pools(GOOD).tenantPoolFor, now: () => NOW, registryHealth: () => HEALTH, implicitId: 1 });
    const p = run(s).then(() => 'answered', (e) => e);
    await jest.advanceTimersByTimeAsync(svc.REGISTRY_READ_MS);
    expect((await p).code).toBe('REGISTRY_TIMEOUT');
    const before = m.sent.map((x) => x.sql);
    expect(before[before.length - 1]).toBe(svc.HOSTS_SQL);
    release();                                                          // the pool hands the late answer back
    await jest.advanceTimersByTimeAsync(1000);
    expect(m.sent.map((x) => x.sql)).toEqual(before);                   // and no credentials, ledger or migrations read follows it
  });

  test('every registry statement is ended by the server itself, inside the driver\'s own limit', () => {
    const reg = Object.entries(svc).filter(([k]) => /_SQL(_|$)/.test(k) && k !== 'HEALTH_SQL');
    expect(reg).toHaveLength(13);
    for (const [k, sql] of reg) expect([k, sql.startsWith('SELECT /*+ MAX_EXECUTION_TIME(4000) */ ')]).toEqual([k, true]);
    expect([svc.STATEMENT_SERVER_MS, svc.STATEMENT_SERVER_MS < svc.STATEMENT_MS]).toEqual([4000, true]);
  });
});

describe('a registry that cannot be read fails the whole read', () => {
  test.each([
    ['the tenants read', /FROM tenants/],
    ['the hosts read', /FROM tenant_hosts/],
    ['the credentials read', /FROM tenant_credentials/],
    ['the provisioning ledger', /FROM tenant_provisioning_steps/],
    ['the migrations ledger', /GROUP BY tenant_id, script/],
  ])('%s fails: a rejection carrying the code, and no tenant is asked anything', async (_n, on) => {
    const { s, p } = make(registryState({ fail: { on, err: Object.assign(new Error('boom at 10.0.0.9'), { code: 'ER_LOCK_WAIT_TIMEOUT' }) } }));
    await expect(s.overview()).rejects.toMatchObject({ code: 'ER_LOCK_WAIT_TIMEOUT' });
    expect(p.asked).toEqual([]);
  });

  test('a registry read that never answers is given up on (REGISTRY_TIMEOUT)', async () => {
    jest.useFakeTimers();
    const { s } = make(registryState({ hang: /FROM tenant_hosts/ }));
    const p = s.overview().then(() => 'answered', (e) => e);
    await jest.advanceTimersByTimeAsync(svc.REGISTRY_READ_MS - 1);
    let settled = false; p.then(() => { settled = true; });
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect((await p).code).toBe('REGISTRY_TIMEOUT');
  });

  test('an answer that is not rows is a failure, not an empty registry', async () => {
    const { s, m } = make();
    m.query = async () => ({ not: 'rows' });
    await expect(s.overview()).rejects.toMatchObject({ code: 'REGISTRY_BAD_RESULT' });
  });
});

describe('a registry made before a table or a column', () => {
  test('no migrations ledger: ledgerTable false, every tenant\'s migrations null, the table is never read', async () => {
    const { s, m } = make(registryState({ tables: ['tenant_provisioning_steps'] }));
    const o = await s.overview();
    expect(o.ledgerTable).toBe(false);
    expect(o.tenants.map((t) => t.migrations)).toEqual([null, null, null, null]);
    expect(m.sent.filter((x) => /tenant_migrations/.test(x.sql)).map((x) => x.sql)).toEqual([svc.TABLES_SQL]);
    const dt = await s.detail('acme');
    expect(dt.tenant.recentMigrations).toBeNull();
    expect(dt.tenant.migrations).toBeNull();
  });

  test('no provisioning ledger: provisioning null, the table is never read', async () => {
    const { s, m } = make(registryState({ tables: ['tenant_migrations'] }));
    const o = await s.overview();
    expect(o.provisioningTable).toBe(false);
    expect(o.tenants.map((t) => t.provisioning)).toEqual([null, null, null, null]);
    expect(m.sent.filter((x) => /tenant_provisioning_steps/.test(x.sql)).map((x) => x.sql)).toEqual([svc.TABLES_SQL]);
    expect((await s.detail('acme')).tenant.provisioningSteps).toEqual([]);
  });

  test('no doc_bucket column: the read that names it is never sent, and every docBucket is null (not undefined)', async () => {
    const { s, m } = make(registryState({ bucketColumn: false }));
    const o = await s.overview();
    expect(o.docBucketColumn).toBe(false);
    expect(m.sent.map((x) => x.sql)).toContain(svc.TENANTS_SQL_NO_BUCKET);
    expect(m.sent.map((x) => x.sql)).not.toContain(svc.TENANTS_SQL);
    for (const t of o.tenants) expect([t.slug, t.docBucket]).toEqual([t.slug, null]);
  });
});

describe('schema drift (PC2.5)', () => {
  // tenant 2's schema: one column short of tenant 1's, one table and one comment of its own
  const behindSchema = () => {
    const snap = fake.base();
    delete snap.columns.log.log_data;
    snap.tables.extra_one = { engine: 'InnoDB', collation: 'utf8mb4_general_ci', comment: '' };
    snap.columns.cases.case_name.comment = 'Other words.';
    snap.columns.cases.cf_stray = fake.col('int');
    return snap;
  };
  const FOUND = [
    { class: 'extra_table', object: 'extra_one', detail: 'this tenant has it, tenant 1 does not' },
    { class: 'missing_column', object: 'log.log_data', detail: 'tenant 1 has it, this tenant does not' },
    { class: 'comment_differs', object: 'cases.case_name', detail: 'comment: The name shown. → Other words.' },
    { class: 'orphan_custom', object: 'cases.cf_stray', detail: 'on this tenant: no active field definition accounts for this column' },
  ];
  const COUNTS = { behind: 1, ahead: 1, comments: 1, orphans: 1, checkedAt: '2026-12-29T12:00:00.000Z', error: null };

  test('the LIST never computes it: with nothing kept every tenant\'s drift is null and no schema statement is sent', async () => {
    const { s, p } = make(registryState(), GOOD, { 2: { snap: behindSchema() } });
    const o = await s.overview();
    expect(o.tenants.map((t) => t.drift)).toEqual([null, null, null, null]);
    expect(p.drifted).toEqual([]);
    await s.overview();
    expect(p.drifted).toEqual([]);
  });

  test('the DETAIL computes it, through tenant 1\'s pool and the tenant\'s own; the list then answers the counts it kept — and still sends nothing', async () => {
    const { s, p } = make(registryState(), GOOD, { 2: { snap: behindSchema() } });
    const dt = await s.detail('acme');
    expect(dt.tenant.drift).toEqual({ ...COUNTS, total: 4, findings: FOUND });
    expect([...new Set(p.drifted.map((x) => x.id))].sort()).toEqual([1, 2]);
    expect(p.drifted.filter((x) => x.id === 2).map((x) => x.key)).toEqual(['self', 'grants', 'tables', 'columns', 'indexes', 'fkColumns', 'fkRules', 'checks', 'triggers', 'views', 'defs']);
    const n = p.drifted.length;
    const o = await s.overview();
    expect(o.tenants.map((t) => t.drift)).toEqual([null, COUNTS, null, null]);            // the counts, never the findings
    expect(p.drifted).toHaveLength(n);
  });

  test('a kept result is answered for ten minutes; `fresh` compares again; after ten minutes the list says not checked and the detail compares again', async () => {
    const { s, p, clock } = make(registryState(), GOOD, { 2: { snap: behindSchema() } });
    await s.detail('acme');
    const n = p.drifted.length;
    clock.at = NOW + svc.DRIFT_TTL_MS - 1;
    expect((await s.detail('acme')).tenant.drift).toEqual({ ...COUNTS, total: 4, findings: FOUND });   // checkedAt is when it WAS checked
    expect(p.drifted).toHaveLength(n);
    expect((await s.detail('acme', { fresh: true })).tenant.drift.checkedAt).toBe(new Date(clock.at).toISOString());
    expect(p.drifted).toHaveLength(2 * n);
    expect((await s.detail('acme', { fresh: 1 })).tenant.drift.checkedAt).toBe(new Date(clock.at).toISOString());   // only `true` is fresh
    expect(p.drifted).toHaveLength(2 * n);
    clock.at += svc.DRIFT_TTL_MS;
    expect((await s.overview()).tenants[1].drift).toBeNull();
    expect(p.drifted).toHaveLength(2 * n);
    await s.detail('acme');
    expect(p.drifted).toHaveLength(3 * n);
    expect(svc.DRIFT_TTL_MS).toBe(600000);
  });

  test('only an ACTIVE tenant other than tenant 1 is compared: no pool is asked for a suspended one, one in provisioning, or tenant 1 itself', async () => {
    const { s, p } = make();
    for (const slug of ['birch', 'elm', '4lsg']) expect([slug, (await s.detail(slug)).tenant.drift]).toEqual([slug, null]);
    expect(p.drifted).toEqual([]);
    expect(p.asked.map((r) => r.id)).toEqual([1]);                      // tenant 1's own health, and nothing else
  });

  test('a check that fails is a code and a side, never text; it is not kept, and what was kept goes with it', async () => {
    const schemas = { 2: { snap: behindSchema() } };
    const { s, p } = make(registryState(), GOOD, schemas);
    await s.detail('acme');
    expect((await s.overview()).tenants[1].drift).toEqual(COUNTS);
    const broken = make(registryState(), GOOD, { 2: { fail: { on: 'columns', err: Object.assign(new Error("Unknown database 'yc_acme' for 'yc_t2_app'@'10.1.2.3'"), { code: 'ER_BAD_DB_ERROR' }) } } });
    const dt = await broken.s.detail('acme', { fresh: true });
    expect(dt.tenant.drift).toEqual({ behind: null, ahead: null, comments: null, orphans: null, checkedAt: '2026-12-29T12:00:00.000Z', error: 'ER_BAD_DB_ERROR', side: 'tenant', total: null, findings: [] });
    expect(JSON.stringify(dt)).not.toMatch(/Unknown database|yc_t2_app|10\.1\.2\.3/);
    expect((await broken.s.overview()).tenants[1].drift).toBeNull();
    expect((await s.overview()).tenants[1].drift).toBeNull();           // the same process: the earlier result is gone
    expect(p.drifted.length).toBeGreaterThan(0);
  });

  test.each([
    ['the server\'s own time limit', { 2: { fail: { on: 'indexes', err: Object.assign(new Error('Query execution was interrupted'), { code: 'ER_QUERY_TIMEOUT' }) } } }, 'DRIFT_TIMEOUT', 'tenant'],
    ['an account that cannot see triggers', { 2: { grants: fake.NO_SIGHT } }, 'DRIFT_BLIND:triggers', 'tenant'],
    ['tenant 1\'s own schema unreadable', { 1: { fail: { on: 'tables', err: Object.assign(new Error('x'), { code: 'ER_DBACCESS_DENIED_ERROR' }) } } }, 'ER_DBACCESS_DENIED_ERROR', 'reference'],
  ])('%s', async (_what, schemas, error, side) => {
    const { s } = make(registryState(), GOOD, schemas);
    expect((await s.detail('acme')).tenant.drift).toMatchObject({ error, side, behind: null, findings: [] });
  });

  test('a tenant with no pool, and a registry without tenant 1: codes', async () => {
    const noPool = make(registryState(), { ...GOOD, 2: Object.assign(new Error('not a live tenant of this process'), { code: 'TENANT_NOT_LOADED' }) });
    expect((await noPool.s.detail('acme')).tenant.drift).toMatchObject({ error: 'TENANT_NOT_LOADED', side: null });
    const state = registryState();
    state.tenants = state.tenants.filter((t) => t.id !== 1);
    expect((await make(state).s.detail('acme')).tenant.drift).toMatchObject({ error: 'DRIFT_NO_REFERENCE', side: null });
  });

  test('the findings handed on are capped at 200, and total says how many there are', async () => {
    const snap = fake.base();
    for (let i = 0; i < 250; i += 1) snap.tables[`t_${String(i).padStart(3, '0')}`] = { engine: 'InnoDB', collation: 'utf8mb4_general_ci', comment: '' };
    const { s } = make(registryState(), GOOD, { 2: { snap } });
    const d = (await s.detail('acme')).tenant.drift;
    expect([d.findings.length, d.total, d.ahead, d.behind, svc.DRIFT_FINDINGS_MAX]).toEqual([200, 250, 250, 0, 200]);
    expect(d.findings[199].object).toBe('t_199');
    expect((await s.overview()).tenants[1].drift).toEqual({ behind: 0, ahead: 250, comments: 0, orphans: 0, checkedAt: '2026-12-29T12:00:00.000Z', error: null });
  });

  test('what is kept is bounded: the oldest result goes first', async () => {
    const state = registryState({ hosts: [], credentials: [], steps: [], migrations: [] });
    state.tenants = [state.tenants[0]];
    const extra = svc.DRIFT_CACHE_MAX + 1;
    for (let i = 0; i < extra; i += 1) state.tenants.push({ id: 10 + i, slug: `t${i}`, db_name: `yc_t${i}`, status: 'active', created_at: d('2026-12-01T00:00:00Z'), doc_bucket: null });
    const by = { 1: [] };
    for (let i = 0; i < extra; i += 1) by[10 + i] = [];
    const { s } = make(state, by);
    for (let i = 0; i < extra; i += 1) await s.detail(`t${i}`);
    expect([svc._test().driftKept, svc.DRIFT_CACHE_MAX]).toEqual([500, 500]);
    const o = await s.overview();
    expect([o.tenants[1].slug, o.tenants[1].drift]).toEqual(['t0', null]);
    expect(o.tenants[2].drift).toMatchObject({ behind: 0, error: null });
    expect(o.tenants[extra].drift).toMatchObject({ behind: 0, error: null });
  });

  test('a result kept for a slug whose schema is now another is not that tenant\'s', async () => {
    const state = registryState();
    const { s } = make(state, GOOD, { 2: { snap: behindSchema() } });
    await s.detail('acme');
    state.tenants[1].db_name = 'yc_acme_moved';
    expect((await s.overview()).tenants[1].drift).toBeNull();
  });

  test('two details at once share one read of each pool', async () => {
    const { s, p } = make(registryState(), GOOD, { 2: { snap: behindSchema() } });
    const [a, b] = await Promise.all([s.detail('acme', { fresh: true }), s.detail('acme', { fresh: true })]);
    expect(a.tenant.drift.findings).toEqual(FOUND);
    expect(b.tenant.drift.findings).toEqual(FOUND);
    expect(p.drifted.filter((x) => x.id === 2)).toHaveLength(11);
    expect(p.drifted.filter((x) => x.id === 1)).toHaveLength(11);
  });
});

describe('one tenant', () => {
  test('the same record, with its provisioning ledger (detail scrubbed) and its last migrations, newest first', async () => {
    const { s, p } = make();
    const o = await s.overview();
    p.asked.length = 0;
    const dt = await s.detail('acme');
    const { provisioningSteps, recentMigrations, drift, ...record } = dt.tenant;
    expect({ ...record, drift: null }).toEqual(o.tenants[1]);
    expect(drift).toEqual({ behind: 0, ahead: 0, comments: 0, orphans: 0, checkedAt: '2026-12-29T12:00:00.000Z', error: null, total: 0, findings: [] });
    expect(p.asked.map((r) => r.id)).toEqual([1, 2, 2]);                // tenant 1's schema and this tenant's (the drift check), then this tenant's health — no other tenant's database
    expect([dt.asOf, dt.registry, dt.ledgerTable, dt.provisioningTable, dt.docBucketColumn]).toEqual(['2026-12-29T12:00:00.000Z', HEALTH, true, true, true]);
    expect(provisioningSteps).toEqual([
      { step: 'schema', status: 'done', startedAt: '2026-12-01T01:00:00.000Z', finishedAt: '2026-12-01T01:10:00.000Z', detail: { statements: 412, template: 'v1', nested: { count: 2, list: [{ ok: true }] } } },
      { step: 'activate', status: 'done', startedAt: '2026-12-01T03:00:00.000Z', finishedAt: '2026-12-01T03:00:05.000Z', detail: null },
    ]);
    expect(recentMigrations).toEqual([
      { id: 5, script: 'scripts/b.js', sha256: SHA, outcome: 'timeout', exitCode: null, lastLine: null, startedAt: '2026-12-11T00:01:00.000Z', finishedAt: '2026-12-11T00:11:00.000Z' },
      { id: 3, script: 'scripts/a.js', sha256: SHA, outcome: 'applied', exitCode: 0, lastLine: 'GO — a', startedAt: '2026-12-10T00:02:00.000Z', finishedAt: '2026-12-10T00:02:01.000Z' },
      { id: 2, script: 'scripts/a.js', sha256: SHA, outcome: 'failed', exitCode: 1, lastLine: 'NO-GO — a', startedAt: '2026-12-10T00:01:00.000Z', finishedAt: '2026-12-10T00:01:01.000Z' },
    ]);
    expect(JSON.stringify(dt)).not.toMatch(/never/);
  });

  test('a detail stored as JSON text is read, then scrubbed; a provisioning tenant has no health', async () => {
    const dt = await make().s.detail('elm');
    expect(dt.tenant.health).toBeNull();
    expect(dt.tenant.provisioningSteps.map((x) => [x.step, x.detail])).toEqual([['validate', null], ['schema', { statements: 7 }]]);
  });

  test('the two reads of one tenant name it by id, as a value', async () => {
    const { s, m } = make();
    await s.detail('acme');
    expect(m.sent.slice(-2)).toEqual([
      { sql: svc.STEPS_DETAIL_SQL, values: [2], timeout: svc.STATEMENT_MS },
      { sql: svc.MIGRATIONS_RECENT_SQL, values: [2], timeout: svc.STATEMENT_MS },
    ]);
    expect(svc.MIGRATIONS_RECENT_SQL).toMatch(/ORDER BY id DESC LIMIT 20$/);
  });

  test.each([
    ['unknown', 'nobody'], ['upper case', 'ACME'], ['a number', 2], ['an array', ['acme']], ['an object', { slug: 'acme' }], ['empty', ''], ['undefined', undefined],
    ['SQL', "acme' OR '1'='1"], ['a leading dash', '-acme'], ['64 characters', 'a'.repeat(64)], ['a line break', 'acme\n'],
  ])('a slug that is %s: null', async (_n, slug) => {
    const { s, m } = make();
    expect(await s.detail(slug)).toBeNull();
    if (slug !== 'nobody') expect(m.sent).toEqual([]);                  // not a slug: nothing is read at all
  });

  test('isSlug is the registry\'s own rule', () => {
    expect(['a', '4lsg', 'a-b', 'a'.repeat(63)].map(svc.isSlug)).toEqual([true, true, true, true]);
    expect(['', '-a', 'A', 'a_b', 'a.b', 'a'.repeat(64), 'a\n', ' a', null, 1, ['a']].map(svc.isSlug)).toEqual(Array(11).fill(false));
    const create = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'ycMasterCreate.js'), 'utf8');
    expect(create).toContain("CHECK (regexp_like(\\`slug\\`, '^[a-z0-9][a-z0-9-]{0,62}$', 'c'))");
    expect(svc.SLUG_RE.source).toBe('^[a-z0-9][a-z0-9-]{0,62}$');
  });
});

describe('scrubDetail', () => {
  test('keys that could name a secret go, at any depth; the rest stays', () => {
    expect(svc.scrubDetail({ a: 1, Password: 'x', db_pass: 'x', secret: 'x', apiKey: 'x', KEY: 'x', token: 'x', cipher: 'x', deep: [{ k: 1, access_token: 'x', inner: { passwordHash: 'x', n: null } }] }))
      .toEqual({ a: 1, deep: [{ k: 1, inner: { n: null } }] });
    expect(svc.scrubDetail(null)).toBeNull();
    expect(svc.scrubDetail(undefined)).toBeNull();
    expect(svc.scrubDetail('not json')).toBeNull();
    expect(svc.scrubDetail('{"code":"E1","secret":"x"}')).toEqual({ code: 'E1' });
    expect(svc.scrubDetail(7)).toBe(7);
  });
});

describe('the source: what is never read', () => {
  const code = SOURCE.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  const statements = Object.entries(svc).filter(([k]) => /_SQL(_|$)/.test(k));

  test('of the credentials table: tenant id and role, in ONE statement; the stored value\'s column and the account\'s are named nowhere', () => {
    expect(SOURCE).not.toMatch(/password_enc|username|passwordEnc|\biv\b|auth_tag|ciphertext/i);
    expect(svc.CREDENTIAL_ROLES_SQL).toBe('SELECT /*+ MAX_EXECUTION_TIME(4000) */ tenant_id, role FROM tenant_credentials ORDER BY tenant_id, role');
    expect(statements.filter(([, sql]) => /tenant_credentials/.test(sql)).map(([k]) => k)).toEqual(['CREDENTIAL_ROLES_SQL']);
    expect(code.match(/tenant_credentials/g)).toHaveLength(1);
  });

  test('no SELECT *, no statement built from a value, no schema named, no pool made, no masterCredentials', () => {
    expect(statements).toHaveLength(14);
    for (const [k, sql] of statements) {
      expect([k, /\*/.test(sql.replace('COUNT(*)', '').replace(/^SELECT \/\*\+ MAX_EXECUTION_TIME\(\d+\) \*\/ /, 'SELECT '))]).toEqual([k, false]);
      expect([k, /^SELECT /.test(sql)]).toEqual([k, true]);
      expect([k, /yc_master|\$\{/.test(sql)]).toEqual([k, false]);
    }
    // every statement is sent through one of the two senders, as a constant
    expect(code.match(/\.query\(/g)).toHaveLength(2);
    expect(code).toContain('masterPool.query({ sql, values: values || [], timeout: STATEMENT_MS })');
    expect(code).toContain('.then(() => pool.query({ sql: HEALTH_SQL, values: [HEARTBEAT_KEY, SWEEP_KEY], timeout: HEALTH_MS }))');
    expect(code.match(/\bread\(ctl, (?!TABLES_SQL|BUCKET_COLUMN_SQL|STORAGE_COLUMNS_SQL|storageBucketColumns \? TENANTS_SQL_STORAGE : docBucketColumn \? TENANTS_SQL : TENANTS_SQL_NO_BUCKET|HOSTS_SQL|CREDENTIAL_ROLES_SQL|STEPS_SQL|MIGRATIONS_LATEST_SQL|MIGRATIONS_COUNT_SQL|STEPS_DETAIL_SQL, \[row\.id\]|MIGRATIONS_RECENT_SQL, \[row\.id\])/g)).toBeNull();
    expect(code).not.toMatch(/createPool|createConnection|masterCredentials|startup\/|INSERT|UPDATE|DELETE|ALTER|DROP /);
    expect(code.match(/require\(/g)).toHaveLength(3);
    expect(code).toContain("implicitId = require('../../lib/tenant').rules.IMPLICIT_ID");     // R0: the default of who the implicit tenant is — a number, no pool
    expect(code).toContain("require('./migrateTenants')");
    expect(code).toContain("require('./schemaDrift')");
  });

  test('who is behind is the command line\'s own rule, not a second one', () => {
    expect(code).toContain("const { behindOf, WALKED } = require('./migrateTenants');");
    expect(code).toContain('behindOf(tenantRows, latestRows).behind');
  });
});
