// tests/tenantRegistry.test.js
//
/**
 * Tenancy T8a — lib/tenantRegistry.js, the loader: the switch and the claim
 * taken at module load, a bounded all-or-nothing load on ONE connection in a
 * read-only snapshot transaction (released only after a clean commit,
 * destroyed otherwise), boot (retries, then a rejection), the refresh timer,
 * keep-the-last-good on failure with the alert's severity, the alerts for a
 * tenant that stops being live and for one set aside, and onAdded (once per
 * tenant, in its ambient, a failing hook alerted, refused after a load).
 *
 * No pool: the loader reads a stub handle injected through its seam (the stub
 * hands out connections that answer by SQL text and throw on any other
 * statement, and counts each one's release / destroy). lib/alerting and
 * lib/platformDb are mocked — the alert is recorded, the sink is a marker.
 * Each test loads its own lib/tenant.js + loader (a registry is process state).
 */
'use strict';

const SINK = { sink: true };
// One recorder for every copy of the module registry: the loader requires
// lib/alerting lazily, AFTER isolateModules has returned.
const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...args) => mockAlert(...args) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }) }));
const ENV = ['MASTER_DATABASE', 'MASTER_CREDENTIALS_KEY', 'TENANT_SLUG', 'database'];
const kept = {};

beforeEach(() => {
  for (const k of ENV) { kept[k] = process.env[k]; delete process.env[k]; }
  mockAlert.mockReset();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  for (const k of ENV) { if (kept[k] === undefined) delete process.env[k]; else process.env[k] = kept[k]; }
  jest.useRealTimers();
  jest.restoreAllMocks();
});

/** A fresh loader + tenant module + the alert recorder. */
function fresh() {
  const out = {};
  jest.isolateModules(() => {
    out.tenant = require('../lib/tenant');
    out.reg = require('../lib/tenantRegistry');
    out.alert = mockAlert;
  });
  return out;
}

const row = (id, slug, db_name, status = 'active') => ({ id, slug, db_name, status, credential_ref: null });
const host = (hostname, tenant_id = 1) => ({ hostname, tenant_id, role: 'app', kind: 'custom', status: 'active' });
const ONE = row(1, '4lsg', 'yc_one');

/**
 * A handle whose connections answer from `state` ({ tenants, hosts }) or fail
 * as it says: fail (every statement throws it), failOn (a RegExp: the
 * statement it matches throws state.failWith), hang (the reads never answer),
 * notRows (the hosts read answers something else), noConn (getConnection
 * throws it), connLater (getConnection answers only when state.give() is called).
 */
function stubDb(state) {
  const calls = [];
  const conns = [];
  const query = jest.fn(async (arg) => {
    calls.push(arg);
    const sql = arg && arg.sql;
    if (state.fail) throw state.fail;
    if (state.failOn && state.failOn.test(sql)) throw state.failWith;
    if (sql === 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY' || sql === 'COMMIT') return [{}, undefined];
    if (state.hang) return new Promise(() => {});
    if (/^SELECT hostname, tenant_id, role, kind, status FROM tenant_hosts ORDER BY hostname$/.test(sql)) return state.notRows ? { not: 'rows' } : [state.hosts.map((r) => ({ ...r })), []];
    // the question asked before the tenants read: is the doc_bucket column there (state.noBucketColumn: it is not)
    if (/^SELECT COUNT\(\*\) AS n FROM information_schema\.columns WHERE table_schema = DATABASE\(\) AND table_name = 'tenants' AND column_name = 'doc_bucket'$/.test(sql)) return [[{ n: state.noBucketColumn ? 0 : 1 }], []];
    // the second question, asked only when the first said yes: are the uploads and comms-archive bucket columns there (state.noStorageColumns: they are not)
    if (/^SELECT COUNT\(\*\) AS n FROM information_schema\.columns WHERE table_schema = DATABASE\(\) AND table_name = 'tenants' AND column_name IN \('uploads_bucket', 'archive_bucket'\)$/.test(sql)) return [[{ n: state.noStorageColumns ? 0 : state.storageColumnCount === undefined ? 2 : state.storageColumnCount }], []];
    if (/^SELECT id, slug, db_name, status, credential_ref, doc_bucket, uploads_bucket, archive_bucket FROM tenants ORDER BY id$/.test(sql)) {
      if (state.noBucketColumn || state.noStorageColumns) throw Object.assign(new Error("Unknown column 'uploads_bucket' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' });
      return [state.tenants.map((r) => ({ doc_bucket: null, uploads_bucket: null, archive_bucket: null, ...r })), []];
    }
    if (/^SELECT id, slug, db_name, status, credential_ref, doc_bucket FROM tenants ORDER BY id$/.test(sql)) {
      if (state.noBucketColumn) throw Object.assign(new Error("Unknown column 'doc_bucket' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' });
      return [state.tenants.map(({ uploads_bucket, archive_bucket, ...r }) => ({ doc_bucket: null, ...r })), []];
    }
    if (/^SELECT id, slug, db_name, status, credential_ref FROM tenants ORDER BY id$/.test(sql)) return [state.tenants.map(({ doc_bucket, uploads_bucket, archive_bucket, ...r }) => ({ ...r })), []];
    if (/^SELECT tenant_id, role, username, password_enc FROM tenant_credentials ORDER BY tenant_id, role$/.test(sql)) return [(state.credentials || []).map((r) => ({ ...r })), []];
    throw new Error('unscripted statement: ' + sql);
  });
  const make = () => {
    const c = { query, released: 0, destroyed: 0, release() { c.released += 1; }, destroy() { c.destroyed += 1; } };
    conns.push(c);
    return c;
  };
  return {
    calls, conns, query,
    getConnection: jest.fn(() => {
      if (state.noConn) return Promise.reject(state.noConn);
      if (state.connLater) return new Promise((resolve) => { state.give = () => resolve(make()); });
      return Promise.resolve(make());
    }),
  };
}
const fate = (db) => db.conns.map((c) => [c.released, c.destroyed]);

const alertsOf = (alert) => alert.mock.calls.map(([db, o]) => ({ db, kind: o.kind, severity: o.severity, group_key: o.group_key, context: o.context }));

describe('the switch', () => {
  test('unset: enabled() is false, boot() refuses, and requiring the loader arms nothing', () => {
    const { reg } = fresh();
    expect(reg.enabled()).toBe(false);
    expect(reg._test()).toEqual({ timer: false, failures: 0, loads: 0, hooks: 0 });
    return expect(reg.boot()).rejects.toThrow(/MASTER_DATABASE is not set/);
  });

  test('requiring the loader TAKES the registry\'s write side, switch set or not: nothing loaded later can', () => {
    for (const v of [undefined, 'yc_master']) {
      if (v === undefined) delete process.env.MASTER_DATABASE; else process.env.MASTER_DATABASE = v;
      const { tenant } = fresh();
      expect(() => tenant.claimRegistry()).toThrow(/already claimed/);
    }
  });

  test('_test exists only while jest runs the process', () => {
    const keep = process.env.JEST_WORKER_ID;
    let outside;
    delete process.env.JEST_WORKER_ID;
    try { outside = fresh().reg; } finally { process.env.JEST_WORKER_ID = keep; }
    expect(outside._test).toBeUndefined();
    expect(typeof outside.refresh).toBe('function');
    expect(typeof fresh().reg._test).toBe('function');
  });

  test.each([['yc_master', true], ['  ', false], ['', false]])('MASTER_DATABASE=%j → enabled %s', (v, on) => {
    process.env.MASTER_DATABASE = v;
    expect(fresh().reg.enabled()).toBe(on);
  });

  test('under jest, with no injected handle, a load opens no pool: it fails as NO_HANDLE_UNDER_JEST', async () => {
    const { reg, alert } = fresh();
    expect(await reg.refresh()).toBe(false);
    expect(alertsOf(alert)[0].context.code).toBe('NO_HANDLE_UNDER_JEST');
  });
});

describe('a load', () => {
  test('one connection, one read-only snapshot: hosts, then tenants, then credentials, then COMMIT — each with a timeout — installed whole, the connection released', async () => {
    const { reg, tenant, alert } = fresh();
    const db = stubDb({ tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [host('acme.example.test', 2)] });
    reg._test({ db });
    expect(await reg.refresh()).toBe(true);
    expect(reg.SNAPSHOT_SQL).toBe('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
    expect(db.calls).toEqual([
      { sql: reg.SNAPSHOT_SQL, timeout: reg.QUERY_TIMEOUT_MS },
      { sql: reg.HOSTS_SQL, timeout: reg.QUERY_TIMEOUT_MS },
      { sql: reg.BUCKET_COLUMN_SQL, timeout: reg.QUERY_TIMEOUT_MS },
      { sql: reg.STORAGE_COLUMNS_SQL, timeout: reg.QUERY_TIMEOUT_MS },
      { sql: reg.TENANTS_SQL_STORAGE, timeout: reg.QUERY_TIMEOUT_MS },
      { sql: reg.CREDENTIALS_SQL, timeout: reg.QUERY_TIMEOUT_MS },
      { sql: 'COMMIT', timeout: reg.QUERY_TIMEOUT_MS },
    ]);
    expect(db.getConnection).toHaveBeenCalledTimes(1);
    expect(fate(db)).toEqual([[1, 0]]);                               // released once, not destroyed
    expect(tenant.all().map((t) => t.slug)).toEqual(['4lsg', 'acme']);
    expect(tenant.record(tenant.byId(2)).hosts).toEqual([{ hostname: 'acme.example.test', role: 'app', kind: 'custom' }]);
    expect(alert).not.toHaveBeenCalled();
    expect(reg._test()).toMatchObject({ failures: 0, loads: 1, timer: false });
  });

  test('tenant 1 alone: implicit() is the same object as before the load', async () => {
    const { reg, tenant } = fresh();
    const implicit = tenant.implicit();
    reg._test({ db: stubDb({ tenants: [ONE], hosts: [host('one.example.test')] }) });
    expect(await reg.refresh()).toBe(true);
    expect(tenant.implicit()).toBe(implicit);
    expect(tenant.all()).toEqual([implicit]);
    expect(tenant.record(implicit).dbName).toBe('yc_one');
  });

  test('concurrent refreshes share ONE load', async () => {
    const { reg } = fresh();
    const db = stubDb({ tenants: [ONE], hosts: [] });
    reg._test({ db });
    const [a, b] = await Promise.all([reg.refresh(), reg.refresh()]);
    expect([a, b]).toEqual([true, true]);
    expect(db.getConnection).toHaveBeenCalledTimes(1);
    expect(db.query).toHaveBeenCalledTimes(7);
    await reg.refresh();
    expect(db.query).toHaveBeenCalledTimes(14);
    expect(fate(db)).toEqual([[1, 0], [1, 0]]);
  });

  test('a read that never answers is ended by the guard, installs nothing, and its connection is destroyed — never released', async () => {
    jest.useFakeTimers();
    const { reg, tenant, alert } = fresh();
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [], hang: true };
    const db = stubDb(state);
    reg._test({ db });
    const p = reg.refresh();
    await jest.advanceTimersByTimeAsync(reg.LOAD_TIMEOUT_MS - 1);
    expect(reg._test().failures).toBe(0);                             // still waiting
    expect(fate(db)).toEqual([[0, 0]]);
    await jest.advanceTimersByTimeAsync(2);
    // a timeout is transient: the one second try, on a NEW connection, under the same bound
    expect(reg._test().failures).toBe(0);
    expect(fate(db)).toEqual([[0, 1], [0, 0]]);
    await jest.advanceTimersByTimeAsync(reg.LOAD_TIMEOUT_MS - 3);
    expect(reg._test().failures).toBe(0);
    await jest.advanceTimersByTimeAsync(3);
    expect(await p).toBe(false);
    expect(fate(db)).toEqual([[0, 1], [0, 1]]);
    expect(db.getConnection).toHaveBeenCalledTimes(2);                // and no third
    expect(tenant.all()).toEqual([tenant.implicit()]);
    expect(alertsOf(alert)).toEqual([{ db: SINK, kind: 'tenant_registry_load_failed', severity: 'warning', group_key: 'tenant_registry_load_failed', context: { code: 'REGISTRY_TIMEOUT', tenant_id: null, transient: true, consecutive: 1 } }]);
  });

  test('a connection that arrives after the guard gave up is destroyed, and nothing is read on it', async () => {
    jest.useFakeTimers();
    const { reg, alert } = fresh();
    const state = { tenants: [ONE], hosts: [], connLater: true };
    const db = stubDb(state);
    reg._test({ db });
    const p = reg.refresh();
    const first = state.give;                                         // the first try's connection, owed
    await jest.advanceTimersByTimeAsync(reg.LOAD_TIMEOUT_MS + 1);
    await jest.advanceTimersByTimeAsync(reg.LOAD_TIMEOUT_MS + 1);    // the second try waits out its own bound
    expect(await p).toBe(false);
    expect(alertsOf(alert)[0].context.code).toBe('REGISTRY_TIMEOUT');
    expect(state.give).not.toBe(first);
    first();
    await jest.advanceTimersByTimeAsync(0);
    expect(fate(db)).toEqual([[0, 1]]);
    expect(db.query).not.toHaveBeenCalled();
  });

  test('no connection to be had is a failed load', async () => {
    const { reg, alert } = fresh();
    const db = stubDb({ tenants: [ONE], hosts: [], noConn: Object.assign(new Error('x'), { code: 'ECONNRESET' }) });
    reg._test({ db });
    expect(await reg.refresh()).toBe(false);
    expect(alertsOf(alert)[0].context).toMatchObject({ code: 'ECONNRESET', transient: true });
    expect(db.conns).toEqual([]);
  });

  test.each([
    ['the snapshot', /^START TRANSACTION/],
    ['the hosts read', /FROM tenant_hosts ORDER BY hostname$/],
    ['the tenants read', /FROM tenants ORDER BY id$/],
    ['the commit', /^COMMIT$/],
  ])('%s failing: nothing installed, the connection destroyed and not released', async (_l, failOn) => {
    const { reg, tenant, alert } = fresh();
    const db = stubDb({ tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [], failOn, failWith: Object.assign(new Error('x'), { code: 'ER_SOMETHING' }) });
    reg._test({ db });
    expect(await reg.refresh()).toBe(false);
    expect(tenant.all()).toEqual([tenant.implicit()]);
    expect(fate(db)).toEqual([[0, 1]]);
    expect(alertsOf(alert)[0].context.code).toBe('ER_SOMETHING');
  });

  test('a read that answers something other than rows is a failed load', async () => {
    const { reg, alert } = fresh();
    const db = stubDb({ tenants: [ONE], hosts: [], notRows: true });
    reg._test({ db });
    expect(await reg.refresh()).toBe(false);
    expect(alertsOf(alert)[0].context.code).toBe('REGISTRY_BAD_RESULT');
    expect(fate(db)).toEqual([[0, 1]]);
  });

  test('a refused load still gives its connection back: the reads were clean', async () => {
    const { reg } = fresh();
    const db = stubDb({ tenants: [], hosts: [] });
    reg._test({ db });
    expect(await reg.refresh()).toBe(false);
    expect(fate(db)).toEqual([[1, 0]]);
  });
});

describe('a failed or refused refresh keeps the last good registry', () => {
  const brief = (alert) => alertsOf(alert).map((a) => [a.severity, a.context.consecutive, a.context.code, a.context.transient]);
  const errorLines = () => console.error.mock.calls.map((c) => c.join(' '));
  const RESET = () => Object.assign(new Error('socket text that must not travel'), { code: 'ECONNRESET' });
  const T0 = new Date('2026-12-30T10:00:00.000Z').getTime();
  /** A loader with a good two-tenant load installed at T0 (fake clock; nothing here waits). */
  async function loaded() {
    jest.useFakeTimers({ now: T0 });
    const f = fresh();
    f.state = { tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [] };
    f.db = stubDb(f.state);
    f.reg._test({ db: f.db });
    expect(await f.reg.refresh()).toBe(true);
    return f;
  }

  test('transient, the registry fresh: the FIRST failure in a row raises NO alert (logged and counted); the second is an error; a good load resets the count', async () => {
    const { reg, tenant, alert, state } = await loaded();
    const acme = tenant.byId(2);
    jest.setSystemTime(T0 + reg.TTL_MS);
    state.fail = RESET();
    expect(await reg.refresh()).toBe(false);
    expect(alert).not.toHaveBeenCalled();
    expect(reg._test().failures).toBe(1);
    expect(errorLines()).toEqual([
      '[tenantRegistry] load failed (ECONNRESET) — trying once more',
      '[tenantRegistry] load failed (ECONNRESET) — keeping the last good registry; consecutive failures: 1 (no alert: the first transient failure, and the registry is fresh)',
    ]);
    jest.setSystemTime(T0 + 2 * reg.TTL_MS);
    expect(await reg.refresh()).toBe(false);
    expect(tenant.all()).toEqual([tenant.implicit(), acme]);          // the last good registry
    expect(brief(alert)).toEqual([['error', 2, 'ECONNRESET', true]]);
    expect(alertsOf(alert)[0]).toMatchObject({ db: SINK, kind: 'tenant_registry_load_failed', group_key: 'tenant_registry_load_failed' });
    expect(errorLines()[3]).toBe('[tenantRegistry] load failed (ECONNRESET) — keeping the last good registry; consecutive failures: 2');
    for (const [, o] of alert.mock.calls) expect(JSON.stringify(o)).not.toMatch(/socket text/);
    expect(await reg.refresh()).toBe(false);
    expect(brief(alert)[1]).toEqual(['error', 3, 'ECONNRESET', true]);
    state.fail = null;
    expect(await reg.refresh()).toBe(true);
    expect(reg._test().failures).toBe(0);
    state.fail = RESET();
    expect(await reg.refresh()).toBe(false);
    expect(alert).toHaveBeenCalledTimes(2);                           // first in a row again, fresh again: nothing
    expect(reg._test().failures).toBe(1);
  });

  test('the quiet first failure is still in health(): the count and the code', async () => {
    process.env.MASTER_DATABASE = 'yc_master';
    const { reg, alert, state } = await loaded();
    jest.setSystemTime(T0 + reg.TTL_MS);
    state.fail = RESET();
    expect(await reg.refresh()).toBe(false);
    expect(alert).not.toHaveBeenCalled();
    expect(reg.health()).toMatchObject({ consecutiveFailures: 1, lastErrorCode: 'ECONNRESET', lastOkAt: new Date(T0).toISOString(), lastLoadAt: new Date(T0 + reg.TTL_MS).toISOString() });
  });

  test('FRESH_MS is two reloads; at exactly that age the first transient failure is quiet, one ms past it a warning', async () => {
    const a = await loaded();
    expect(a.reg.FRESH_MS).toBe(2 * a.reg.TTL_MS);
    jest.setSystemTime(T0 + a.reg.FRESH_MS);
    a.state.fail = RESET();
    expect(await a.reg.refresh()).toBe(false);
    expect(a.alert).not.toHaveBeenCalled();
    jest.useRealTimers();
    mockAlert.mockReset();
    const b = await loaded();
    jest.setSystemTime(T0 + b.reg.FRESH_MS + 1);
    b.state.fail = RESET();
    expect(await b.reg.refresh()).toBe(false);
    expect(brief(b.alert)).toEqual([['warning', 1, 'ECONNRESET', true]]);
    expect(errorLines().filter((l) => /no alert/.test(l))).toHaveLength(1);       // a's line only
    expect(await b.reg.refresh()).toBe(false);
    expect(brief(b.alert)[1]).toEqual(['error', 2, 'ECONNRESET', true]);
  });

  test('a first transient failure with NO good load behind it, or with the clock set back before the last one, is a warning', async () => {
    const { reg, alert } = fresh();
    reg._test({ db: stubDb({ tenants: [ONE], hosts: [], fail: RESET() }) });
    expect(await reg.refresh()).toBe(false);
    expect(brief(alert)).toEqual([['warning', 1, 'ECONNRESET', true]]);
    mockAlert.mockReset();
    const b = await loaded();
    jest.setSystemTime(T0 - 1);
    b.state.fail = RESET();
    expect(await b.reg.refresh()).toBe(false);
    expect(brief(b.alert)).toEqual([['warning', 1, 'ECONNRESET', true]]);
  });

  test.each([
    ['a timeout of a statement', 'PROTOCOL_SEQUENCE_TIMEOUT'],
    ['a dial that timed out', 'ETIMEDOUT'],
    ['a table altered under the snapshot', 'ER_TABLE_DEF_CHANGED'],
  ])('%s is tried ONCE more in the same refresh, on a new connection; when that try is good the refresh is good and nothing is raised', async (_l, code) => {
    const { reg, tenant, alert, state, db } = await loaded();
    state.tenants = [ONE, row(2, 'acme', 'yc_acme'), row(3, 'elm', 'yc_elm')];
    let n = 0;
    db.query.mockImplementationOnce(async () => { n += 1; throw Object.assign(new Error('x'), { code }); });
    expect(await reg.refresh()).toBe(true);
    expect(n).toBe(1);
    expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);         // the second try's read is what was installed
    expect(fate(db)).toEqual([[1, 0], [0, 1], [1, 0]]);               // the good load, the failed try destroyed, the second released
    expect(alert).not.toHaveBeenCalled();
    expect(reg._test()).toMatchObject({ failures: 0, loads: 2 });
    expect(errorLines()).toEqual([`[tenantRegistry] load failed (${code}) — trying once more`]);
  });

  test('a failure that is not transient is NOT tried again, and is an error at once though the registry is fresh', async () => {
    const { reg, alert, state, db } = await loaded();
    state.fail = Object.assign(new Error('denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
    expect(await reg.refresh()).toBe(false);
    expect(db.getConnection).toHaveBeenCalledTimes(2);                // the good load, then ONE try
    expect(brief(alert)).toEqual([['error', 1, 'ER_TABLEACCESS_DENIED_ERROR', false]]);
    expect(errorLines()).toEqual(['[tenantRegistry] load failed (ER_TABLEACCESS_DENIED_ERROR) — keeping the last good registry; consecutive failures: 1']);
  });

  test('a transient first try followed by a REFUSED second: the refusal is what is counted and alerted, as an error', async () => {
    const { reg, tenant, alert, state, db } = await loaded();
    db.query.mockImplementationOnce(async () => { throw RESET(); });
    state.tenants = [];                                               // the implicit tenant's row gone: refused
    expect(await reg.refresh()).toBe(false);
    expect(db.getConnection).toHaveBeenCalledTimes(3);
    expect(alertsOf(alert)).toHaveLength(1);
    expect(alertsOf(alert)[0]).toMatchObject({ severity: 'error', context: { transient: false, consecutive: 1 } });
    expect(alertsOf(alert)[0].context.code).toMatch(/^TENANT_REGISTRY_REFUSED:/);
    expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
  });

  describe('quiet is not unseen: the same failure over and over, each healed by the next reload', () => {
    /** A good load one second before `at`, then a refresh at `at` that fails both tries: one QUIET failure. */
    async function blip(f, at) {
      jest.setSystemTime(at - 1000);
      f.state.fail = null;
      expect(await f.reg.refresh()).toBe(true);
      jest.setSystemTime(at);
      f.state.fail = RESET();
      expect(await f.reg.refresh()).toBe(false);
      f.state.fail = null;
    }
    const MIN = 60 * 1000;

    test('the numbers: 5 inside one hour', () => {
      const { reg } = fresh();
      expect([reg.QUIET_ALERT_AT, reg.QUIET_WINDOW_MS]).toEqual([5, 60 * MIN]);
    });

    test('the FIFTH quiet failure inside an hour raises the grouped warning, once: the sixth and seventh raise nothing; health() counts them', async () => {
      process.env.MASTER_DATABASE = 'yc_master';
      const f = await loaded();
      for (let i = 1; i <= 4; i += 1) {
        await blip(f, T0 + i * 10 * MIN);
        expect([i, f.alert.mock.calls.length, f.reg.health().quietFailuresLastHour]).toEqual([i, 0, i]);
      }
      await blip(f, T0 + 50 * MIN);
      expect(alertsOf(f.alert)).toEqual([{ db: SINK, kind: 'tenant_registry_load_failed', severity: 'warning', group_key: 'tenant_registry_load_failed', context: { code: 'ECONNRESET', tenant_id: null, transient: true, consecutive: 1, quiet_last_hour: 5 } }]);
      expect(f.alert.mock.calls[0][1].message).toBe('code ECONNRESET; 5 failed reloads in the last hour, each healed by the next');
      await blip(f, T0 + 55 * MIN);
      await blip(f, T0 + 58 * MIN);
      expect(f.alert).toHaveBeenCalledTimes(1);                         // once per hour, not once per failure
      expect(f.reg.health().quietFailuresLastHour).toBe(7);
    });

    test('once per HOUR: still failing an hour after the warning, it is raised again — one ms short of the hour it is not', async () => {
      const f = await loaded();
      for (let i = 1; i <= 5; i += 1) await blip(f, T0 + i * 10 * MIN);        // the warning at T0 + 50 min
      expect(f.alert).toHaveBeenCalledTimes(1);
      for (const m of [62, 74, 86, 98]) await blip(f, T0 + m * MIN);
      await blip(f, T0 + 110 * MIN - 1);                                         // five in the last hour, one ms inside the alerted hour
      expect(f.alert).toHaveBeenCalledTimes(1);
      await blip(f, T0 + 110 * MIN);
      expect(f.alert).toHaveBeenCalledTimes(2);
      expect(alertsOf(f.alert)[1]).toMatchObject({ severity: 'warning', context: { quiet_last_hour: 6 } });
    });

    test('the window is ROLLING: four an hour for hours never reaches five, and a failure exactly an hour old is no longer counted', async () => {
      process.env.MASTER_DATABASE = 'yc_master';
      const f = await loaded();
      for (let i = 1; i <= 12; i += 1) await blip(f, T0 + i * 15 * MIN);
      expect(f.alert).not.toHaveBeenCalled();
      expect(f.reg.health().quietFailuresLastHour).toBe(4);
      // read later, with nothing new: the count decays on its own
      jest.setSystemTime(T0 + 12 * 15 * MIN + 60 * MIN - 1);
      expect(f.reg.health().quietFailuresLastHour).toBe(1);
      jest.setSystemTime(T0 + 12 * 15 * MIN + 60 * MIN);
      expect(f.reg.health().quietFailuresLastHour).toBe(0);
    });

    test('only QUIET failures count: a second in a row (an error) and a non-transient one are alerted themselves and add nothing', async () => {
      process.env.MASTER_DATABASE = 'yc_master';
      const f = await loaded();
      jest.setSystemTime(T0 + MIN);
      f.state.fail = RESET();
      expect(await f.reg.refresh()).toBe(false);                        // quiet
      expect(await f.reg.refresh()).toBe(false);                        // error, alerted
      f.state.fail = Object.assign(new Error('denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
      expect(await f.reg.refresh()).toBe(false);                        // error, alerted
      expect(f.reg.health().quietFailuresLastHour).toBe(1);
      expect(brief(f.alert).map((a) => a[0])).toEqual(['error', 'error']);
    });
  });

  test('a refused load is an error at once, names the rule and the tenant id, and changes nothing', async () => {
    const { reg, tenant, alert } = fresh();
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [] };
    reg._test({ db: stubDb(state) });
    await reg.refresh();
    const rec = tenant.record(tenant.byId(2));
    state.tenants = [ONE, row(2, 'acme', 'yc_acme'), row(3, 'acme', 'yc_bolt_secret')];
    state.hosts = [host('secret-host.example.test', 2)];
    expect(await reg.refresh()).toBe(false);
    expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
    expect(tenant.record(tenant.byId(2))).toBe(rec);
    expect(alertsOf(alert)).toEqual([{ db: SINK, kind: 'tenant_registry_load_failed', severity: 'error', group_key: 'tenant_registry_load_failed', context: { code: 'TENANT_REGISTRY_REFUSED:duplicate_slug', tenant_id: 3, transient: false, consecutive: 1 } }]);
    expect(JSON.stringify(alert.mock.calls)).not.toMatch(/secret/i);
    expect(console.error.mock.calls.map((c) => c.join(' '))).toEqual(['[tenantRegistry] load failed (TENANT_REGISTRY_REFUSED:duplicate_slug, tenant 3) — keeping the last good registry; consecutive failures: 1']);
  });

  test('a non-transient database error is an error the first time', async () => {
    const { reg, alert } = fresh();
    reg._test({ db: stubDb({ tenants: [ONE], hosts: [], fail: Object.assign(new Error('denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR' }) }) });
    await reg.refresh();
    expect(alertsOf(alert)[0]).toMatchObject({ severity: 'error', context: { code: 'ER_TABLEACCESS_DENIED_ERROR', transient: false } });
  });

  test('an alert that cannot be raised does not fail the refresh', async () => {
    const { reg, alert } = fresh();
    alert.mockImplementation(() => { throw new Error('sink down'); });
    reg._test({ db: stubDb({ tenants: [], hosts: [] }) });
    expect(await reg.refresh()).toBe(false);
  });
});

describe('a tenant that stops being live', () => {
  test('is applied and alerted as an error with its id; active → suspended is not that alert', async () => {
    const { reg, tenant, alert } = fresh();
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme'), row(3, 'bolt', 'yc_bolt')], hosts: [] };
    reg._test({ db: stubDb(state) });
    await reg.refresh();
    state.tenants = [ONE, row(2, 'acme', 'yc_acme', 'suspended'), row(3, 'bolt', 'yc_bolt')];
    expect(await reg.refresh()).toBe(true);
    expect(alert).not.toHaveBeenCalled();
    expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
    state.tenants = [ONE, row(2, 'acme', 'yc_acme', 'provisioning')];
    expect(await reg.refresh()).toBe(true);
    expect(tenant.all().map((t) => t.id)).toEqual([1]);
    expect(alertsOf(alert)).toEqual([
      { db: SINK, kind: 'tenant_registry_tenant_left', severity: 'error', group_key: 'tenant_registry_tenant_left:2', context: { tenant_id: 2 } },
      { db: SINK, kind: 'tenant_registry_tenant_left', severity: 'error', group_key: 'tenant_registry_tenant_left:3', context: { tenant_id: 3 } },
    ]);
    await reg.refresh();
    expect(alert).toHaveBeenCalledTimes(2);                            // not again while it stays away
  });
});

describe('a tenant set aside for a fault of its own row', () => {
  const quarantined = (alert) => alertsOf(alert).filter((a) => a.kind === 'tenant_registry_tenant_quarantined');

  test('the load stands for everyone else; ONE error alert with the rule and the id, again only when the rule changes; no hook', async () => {
    const { reg, tenant, alert } = fresh();
    const added = [];
    reg.onAdded((t) => added.push(t.id));
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme'), row(3, 'bolt', 'yc_bolt', 'Secret-Status')], hosts: [host('acme.example.test', 2), host('Secret-Host.example.test', 3)] };
    reg._test({ db: stubDb(state) });
    expect(await reg.refresh()).toBe(true);
    expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
    expect(tenant.record(tenant.byId(2)).hosts).toHaveLength(1);
    expect(added).toEqual([2]);
    expect(alertsOf(alert)).toEqual([{ db: SINK, kind: 'tenant_registry_tenant_quarantined', severity: 'error', group_key: 'tenant_registry_tenant_quarantined:3', context: { code: 'bad_status', tenant_id: 3 } }]);
    expect(JSON.stringify(alert.mock.calls)).not.toMatch(/secret/i);
    expect(console.error.mock.calls.map((c) => c.join(' '))).toEqual(['[tenantRegistry] tenant 3 is set aside (bad_status)']);
    expect(reg._test().failures).toBe(0);
    await reg.refresh();
    await reg.refresh();
    expect(alert).toHaveBeenCalledTimes(1);                            // the same rule: not again
    state.tenants = [ONE, row(2, 'acme', 'yc_acme'), row(3, 'bolt', 'yc_bolt')];   // the status is right; the host still is not
    await reg.refresh();
    expect(quarantined(alert).map((a) => a.context.code)).toEqual(['bad_status', 'host_not_normal']);
    state.hosts = [host('acme.example.test', 2), host('bolt.example.test', 3)];
    await reg.refresh();
    expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
    expect(added).toEqual([2, 3]);                                     // its hooks run now, the first time it is live
    expect(alert).toHaveBeenCalledTimes(2);
  });

  test('two host faults of one tenant, delivered in either order: the SAME rule names it, so one alert — not one a minute', async () => {
    const { reg, alert } = fresh();
    const a = { hostname: 'a.example.test', tenant_id: 2, role: 'pages', kind: 'custom', status: 'active' };     // bad_host_role
    const z = { hostname: 'z.example.test', tenant_id: 2, role: 'app', kind: 'vanity', status: 'active' };       // bad_host_kind
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [a, z] };
    reg._test({ db: stubDb(state) });
    for (const hosts of [[a, z], [z, a], [a, z], [z, a]]) {
      state.hosts = hosts;
      expect(await reg.refresh()).toBe(true);
    }
    expect(quarantined(alert).map((x) => [x.context.tenant_id, x.context.code])).toEqual([[2, 'bad_host_role']]);
    expect(reg.HOSTS_SQL).toMatch(/ ORDER BY hostname$/);
    expect(reg.TENANTS_SQL).toMatch(/ ORDER BY id$/);
  });

  test('a LIVE tenant set aside: that one alert, not a second for having left; set aside again later is alerted again', async () => {
    const { reg, tenant, alert } = fresh();
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [] };
    reg._test({ db: stubDb(state) });
    await reg.refresh();
    const good = state.tenants;
    state.tenants = [ONE, row(2, 'acme', 'yc:acme')];
    expect(await reg.refresh()).toBe(true);
    expect(tenant.all().map((t) => t.id)).toEqual([1]);
    expect(alertsOf(alert).map((a) => [a.kind, a.context.code, a.context.tenant_id])).toEqual([['tenant_registry_tenant_quarantined', 'bad_db_name', 2]]);
    state.tenants = good;
    await reg.refresh();
    state.tenants = [ONE, row(2, 'acme', 'yc:acme')];
    await reg.refresh();
    expect(quarantined(alert)).toHaveLength(2);
    expect(alertsOf(alert).filter((a) => a.kind === 'tenant_registry_tenant_left')).toEqual([]);
  });
});

describe('onAdded', () => {
  test('runs once per tenant, in that tenant\'s ambient, the first time it is live — never for the implicit tenant', async () => {
    const { reg, tenant } = fresh();
    const seen = [];
    reg.onAdded((t) => { seen.push(['a', t.id, tenant.current() === t]); });
    reg.onAdded((t) => { seen.push(['b', t.id, tenant.current() === t]); });
    expect(() => reg.onAdded('nope')).toThrow(TypeError);
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme', 'provisioning')], hosts: [] };
    reg._test({ db: stubDb(state) });
    await reg.refresh();
    expect(seen).toEqual([]);                                          // provisioning: not live, no hook
    state.tenants = [ONE, row(2, 'acme', 'yc_acme'), row(3, 'bolt', 'yc_bolt', 'suspended')];
    await reg.refresh();
    expect(seen).toEqual([['a', 2, true], ['b', 2, true], ['a', 3, true], ['b', 3, true]]);
    await reg.refresh();
    state.tenants = [ONE, row(3, 'bolt', 'yc_bolt')];
    await reg.refresh();
    state.tenants = [ONE, row(2, 'acme', 'yc_acme'), row(3, 'bolt', 'yc_bolt')];
    await reg.refresh();                                                // tenant 2 comes back: not a second time
    expect(seen).toHaveLength(4);
  });

  test('registering after a load is installed THROWS; after a load that failed it does not', async () => {
    const { reg } = fresh();
    const state = { tenants: [], hosts: [] };
    reg._test({ db: stubDb(state) });
    expect(await reg.refresh()).toBe(false);                           // refused: nothing installed
    expect(() => reg.onAdded(() => {})).not.toThrow();
    state.tenants = [ONE];
    expect(await reg.refresh()).toBe(true);
    let err;
    try { reg.onAdded(() => {}); } catch (e) { err = e; }
    expect(err && err.code).toBe('TENANT_REGISTRY_HOOK_LATE');
    expect(reg._test().hooks).toBe(1);
  });

  test('a hook that throws or rejects is an alert with the tenant id; the next hook still runs and the load stands', async () => {
    const { reg, tenant, alert } = fresh();
    const ran = [];
    reg.onAdded(() => { throw Object.assign(new Error('no database for tenant'), { code: 'TENANT_DB_UNAVAILABLE' }); });
    reg.onAdded(() => Promise.reject(new Error('later text')));
    reg.onAdded((t) => { ran.push(t.id); });
    reg._test({ db: stubDb({ tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [] }) });
    expect(await reg.refresh()).toBe(true);
    await Promise.resolve(); await Promise.resolve();
    expect(ran).toEqual([2]);
    expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
    expect(alertsOf(alert)).toEqual([
      { db: SINK, kind: 'tenant_added_hook_failed', severity: 'error', group_key: 'tenant_added_hook_failed:2', context: { code: 'TENANT_DB_UNAVAILABLE', tenant_id: 2 } },
      { db: SINK, kind: 'tenant_added_hook_failed', severity: 'error', group_key: 'tenant_added_hook_failed:2', context: { code: 'error', tenant_id: 2 } },
    ]);
    expect(JSON.stringify(alert.mock.calls)).not.toMatch(/later text/);
  });
});

describe('boot', () => {
  test('installs the first load, runs the hooks for its other tenants, arms an unref\'d 60 s refresh', async () => {
    jest.useFakeTimers();
    process.env.MASTER_DATABASE = 'yc_master';
    const { reg, tenant } = fresh();
    const added = [];
    reg.onAdded((t) => added.push(t.id));
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme')], hosts: [] };
    const db = stubDb(state);
    reg._test({ db });
    const unref = jest.spyOn(global, 'setInterval');
    expect(await reg.boot()).toBe(2);
    expect(added).toEqual([2]);
    expect(() => reg.onAdded(() => {})).toThrow(/already installed/);
    expect(reg._test().timer).toBe(true);
    expect(unref.mock.calls.filter(([, ms]) => ms === reg.TTL_MS)).toHaveLength(1);
    expect(unref.mock.results[unref.mock.calls.findIndex(([, ms]) => ms === 60000)].value.hasRef()).toBe(false);
    expect(db.getConnection).toHaveBeenCalledTimes(1);
    state.tenants = [ONE, row(2, 'acme', 'yc_acme'), row(3, 'bolt', 'yc_bolt')];
    await jest.advanceTimersByTimeAsync(reg.TTL_MS - 1);
    expect(db.getConnection).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(db.getConnection).toHaveBeenCalledTimes(2);
    expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
    expect(added).toEqual([2, 3]);
    reg._test({ stop: true });
    expect(reg._test().timer).toBe(false);
  });

  test('retries a failed load, then succeeds — no alert from boot', async () => {
    jest.useFakeTimers();
    process.env.MASTER_DATABASE = 'yc_master';
    const { reg, alert } = fresh();
    const state = { tenants: [ONE], hosts: [], fail: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) };
    const db = stubDb(state);
    reg._test({ db });
    const p = reg.boot();
    await jest.advanceTimersByTimeAsync(0);
    expect(db.query).toHaveBeenCalledTimes(1);
    state.fail = null;
    await jest.advanceTimersByTimeAsync(reg.BOOT_RETRY_MS);
    expect(await p).toBe(1);
    expect(alert).not.toHaveBeenCalled();
    reg._test({ stop: true });
  });

  test('boot does not use the refresh\'s second try: a transient failure is read BOOT_ATTEMPTS times, not twice that', async () => {
    jest.useFakeTimers();
    process.env.MASTER_DATABASE = 'yc_master';
    const { reg, alert } = fresh();
    const db = stubDb({ tenants: [ONE], hosts: [], fail: Object.assign(new Error('x'), { code: 'ECONNRESET' }) });
    reg._test({ db });
    const p = reg.boot().then(() => 'booted', (e) => e);
    await jest.advanceTimersByTimeAsync(reg.BOOT_RETRY_MS * reg.BOOT_ATTEMPTS);
    expect((await p).code).toBe('TENANT_REGISTRY_BOOT_FAILED');
    expect(db.getConnection).toHaveBeenCalledTimes(3);
    expect(console.error.mock.calls.map((c) => c.join(' '))).toEqual([1, 2, 3].map((n) => `[tenantRegistry] boot load ${n}/3 failed (ECONNRESET)`));
    expect(alert).not.toHaveBeenCalled();
    expect(reg.health().quietFailuresLastHour).toBe(0);
  });

  test('after BOOT_ATTEMPTS failures it rejects with TENANT_REGISTRY_BOOT_FAILED — no timer, nothing installed', async () => {
    jest.useFakeTimers();
    process.env.MASTER_DATABASE = 'yc_master';
    const { reg, tenant } = fresh();
    const db = stubDb({ tenants: [ONE, row(2, 'acme', 'yc_one')], hosts: [] });
    reg._test({ db });
    const p = reg.boot().then(() => 'booted', (e) => e);
    await jest.advanceTimersByTimeAsync(reg.BOOT_RETRY_MS * reg.BOOT_ATTEMPTS);
    const err = await p;
    expect(err.code).toBe('TENANT_REGISTRY_BOOT_FAILED');
    // the message and every attempt's line: the code and the refusing tenant's id, nothing else
    expect(err.message).toBe('tenant registry could not be loaded (TENANT_REGISTRY_REFUSED:duplicate_db_name, tenant 2)');
    expect(console.error.mock.calls.map((c) => c.join(' '))).toEqual([1, 2, 3].map((n) => `[tenantRegistry] boot load ${n}/3 failed (TENANT_REGISTRY_REFUSED:duplicate_db_name, tenant 2)`));
    expect(db.getConnection).toHaveBeenCalledTimes(reg.BOOT_ATTEMPTS);
    expect(reg.BOOT_ATTEMPTS).toBe(3);
    expect(reg._test().timer).toBe(false);
    expect(tenant.all()).toEqual([tenant.implicit()]);
  });
});

describe('health() and masterDb(): the platform operator\'s read side (PC2)', () => {
  test('switch unset: { enabled: false } and nothing else; masterDb() throws REGISTRY_DISABLED', () => {
    const { reg } = fresh();
    expect(reg.health()).toEqual({ enabled: false });
    expect(() => reg.masterDb()).toThrow(expect.objectContaining({ code: 'REGISTRY_DISABLED' }));
  });

  test('switch set, no load yet: nulls and zeros', () => {
    process.env.MASTER_DATABASE = 'yc_master';
    const { reg } = fresh();
    expect(reg.health()).toEqual({ enabled: true, loads: 0, lastLoadAt: null, lastOkAt: null, consecutiveFailures: 0, quietFailuresLastHour: 0, lastErrorCode: null, liveCount: null, docBucketColumn: null });
    expect(Object.isFrozen(reg.health())).toBe(true);
  });

  test('an installed load: its time, the live count, the column; then failures count up with the CODE only, and a good load clears them', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.useFakeTimers({ now: new Date('2026-12-29T10:00:00.000Z') });
    process.env.MASTER_DATABASE = 'yc_master';
    const { reg } = fresh();
    const state = { tenants: [ONE, row(2, 'acme', 'yc_acme'), row(3, 'elm', 'yc_elm', 'provisioning')], hosts: [], noBucketColumn: true };
    reg._test({ db: stubDb(state) });
    expect(await reg.refresh()).toBe(true);
    expect(reg.health()).toEqual({ enabled: true, loads: 1, lastLoadAt: '2026-12-29T10:00:00.000Z', lastOkAt: '2026-12-29T10:00:00.000Z', consecutiveFailures: 0, quietFailuresLastHour: 0, lastErrorCode: null, liveCount: 2, docBucketColumn: false });

    jest.setSystemTime(new Date('2026-12-29T10:01:00.000Z'));
    // an engine's text names a host and an account: only the code may be kept
    state.fail = Object.assign(new Error("Access denied for user 'yc_master_ro'@'10.9.8.7' (using password: YES)"), { code: 'ER_ACCESS_DENIED_ERROR' });
    expect(await reg.refresh()).toBe(false);
    expect(await reg.refresh()).toBe(false);
    const h = reg.health();
    expect(h).toEqual({ enabled: true, loads: 1, lastLoadAt: '2026-12-29T10:01:00.000Z', lastOkAt: '2026-12-29T10:00:00.000Z', consecutiveFailures: 2, quietFailuresLastHour: 0, lastErrorCode: 'ER_ACCESS_DENIED_ERROR', liveCount: 2, docBucketColumn: false });
    expect(JSON.stringify(h)).not.toMatch(/yc_master_ro|10\.9\.8\.7|Access denied/);

    // a code that is not a short token is not shown at all
    state.fail = Object.assign(new Error('x'), { code: "connect to db.internal.example.test as 'root' failed" });
    expect(await reg.refresh()).toBe(false);
    expect(reg.health().lastErrorCode).toBe('error');

    jest.setSystemTime(new Date('2026-12-29T10:02:00.000Z'));
    state.fail = null; state.noBucketColumn = false;
    expect(await reg.refresh()).toBe(true);
    expect(reg.health()).toEqual({ enabled: true, loads: 2, lastLoadAt: '2026-12-29T10:02:00.000Z', lastOkAt: '2026-12-29T10:02:00.000Z', consecutiveFailures: 0, quietFailuresLastHour: 0, lastErrorCode: null, liveCount: 2, docBucketColumn: true });
  });

  test('a boot load that fails is said too', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-29T10:00:00.000Z') });
    process.env.MASTER_DATABASE = 'yc_master';
    const { reg } = fresh();
    reg._test({ db: stubDb({ tenants: [ONE], hosts: [], fail: Object.assign(new Error('down'), { code: 'ECONNREFUSED' }) }) });
    const p = reg.boot().then(() => 'booted', (e) => e);
    await jest.advanceTimersByTimeAsync(reg.BOOT_RETRY_MS * reg.BOOT_ATTEMPTS);
    expect((await p).code).toBe('TENANT_REGISTRY_BOOT_FAILED');
    expect(reg.health()).toMatchObject({ lastOkAt: null, lastErrorCode: 'ECONNREFUSED', loads: 0 });
    expect(reg.health().lastLoadAt).not.toBeNull();
  });

  test('health() reads nothing: no connection is asked for', async () => {
    process.env.MASTER_DATABASE = 'yc_master';
    const { reg } = fresh();
    const db = stubDb({ tenants: [ONE], hosts: [] });
    reg._test({ db });
    reg.health(); reg.health();
    expect(db.getConnection).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });

  test('masterDb() is the handle the loader reads; under jest, with none injected, it opens no pool', () => {
    process.env.MASTER_DATABASE = 'yc_master';
    const { reg } = fresh();
    expect(() => reg.masterDb()).toThrow(expect.objectContaining({ code: 'NO_HANDLE_UNDER_JEST' }));
    const db = stubDb({ tenants: [ONE], hosts: [] });
    reg._test({ db });
    expect(reg.masterDb()).toBe(db);
  });
});
