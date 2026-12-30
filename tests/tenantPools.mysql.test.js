// tests/tenantPools.mysql.test.js
//
/**
 * Tenancy T8b on REAL MySQL — two tenants, each with its own three accounts
 * on its own schema, opened by the real lib/tenantDb.js through the real
 * lib/dbPoolFactory.js from credentials the real lib/tenantRegistry.js read
 * out of a real yc_master (scripts/ycMasterCreate.js's own DDL) and the real
 * lib/masterCredentials.js decrypted.
 *
 * ── GATED ON YC_T8B_POOLS_MYSQL_URL — SKIPPED OTHERWISE ────────────────────
 *   YC_T8B_POOLS_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_t8b_pools_test \
 *     npx jest tests/tenantPools.mysql.test.js --runInBand
 * A scratch server only, as an account that may CREATE USER. The URL is
 * judged ONCE, at module scope, by tests/helpers/twinUrl.js checkTwinUrl()
 * (an explicit port that is not 3306 — on a dev machine 3306 is production —
 * no socket path, a database matching /^[a-z0-9_]+_test$/); with any check
 * failing the whole suite is SKIPPED: no hook runs, nothing connects.
 *
 * WHERE THE POOLS CONNECT. A tenant's pool goes where tenant 1's same role
 * goes (dbPoolFactory.roleTarget, from the service's env) — and the MAIN role
 * passes no port, i.e. 3306. So roleTarget is the ONE thing replaced here: it
 * answers the vetted host and port for every role, and every handle is
 * checked to be on that port before its first statement. The builders, the
 * options, the retry wrapper and withTransaction are the real ones. Tenant
 * 1's three startup modules are sentinels and are never opened.
 *
 * It creates and drops: the URL's database (the control plane) and
 * <name>_a_test / <name>_b_test with its `_test` cut, and six accounts named
 * yc_t8b_*_test (on 'localhost' and '127.0.0.1'). Passwords and the key are
 * random per run.
 *
 * Proves: the loader's third statement against the real table; each handle
 * is its own account on its own schema; the ENGINE refuses a read of the
 * other tenant's schema (error code asserted), a write on the read-only
 * account and a read outside the report account's grant; withTransaction
 * commits in A and leaves B alone; one lock base is two locks, held at once;
 * a rotation — the old pool keeps its open transaction, is ended only once
 * idle, and the new pool logs in with the new password; a wrong password and
 * an account with no right to the schema are the engine's own errors,
 * unchanged, and one alert each; no report → read-only fallback.
 */
'use strict';

const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_T8B_POOLS_MYSQL_URL);
if (!TWIN.ok && process.env.YC_T8B_POOLS_MYSQL_URL) {
  console.warn(`[tenantPools.mysql] YC_T8B_POOLS_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
// Read once here, never inside the suite's body: jest runs a skipped describe's callback too.
const CONFIG = TWIN.ok ? TWIN.config : null;

const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...args) => mockAlert(...args) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }) }));
// tenant 1's pools: never built here (their env would dial the developer's proxy)
jest.mock('../startup/db', () => ({ __pool: 'main' }));
jest.mock('../startup/dbReadonly', () => ({ __pool: 'readonly' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'report' }));
const mockTarget = { config: null };
jest.mock('../lib/dbPoolFactory', () => {
  const real = jest.requireActual('../lib/dbPoolFactory');
  return {
    ...real,
    roleTarget: (role) => {
      if (!['main', 'readonly', 'report'].includes(role)) throw new TypeError('role');
      if (!mockTarget.config) throw new Error('tenantPools.mysql: no vetted target');
      return { config: { ...mockTarget.config }, label: 'the scratch engine', socket: false, warning: null };
    },
  };
});

const ER_ACCESS_DENIED = 1045;          // ER_ACCESS_DENIED_ERROR: the login is refused
const ER_DBACCESS_DENIED = 1044;        // ER_DBACCESS_DENIED_ERROR: the account has no right to the schema
const ER_TABLEACCESS_DENIED = 1142;     // ER_TABLEACCESS_DENIED_ERROR: no such right on that table

d('a tenant\'s own pools on real MySQL', () => {
  const MASTER = CONFIG ? CONFIG.database : null;
  const stem = CONFIG ? MASTER.replace(/_test$/, '') : '';
  const DB_ONE = `${stem}_one_test`;     // tenant 1's name in the registry; never created, never opened
  const DB = { 2: `${stem}_a_test`, 3: `${stem}_b_test` };
  const ACCT = (id, role) => `yc_t8b_${id === 2 ? 'a' : 'b'}_${role}_test`;
  const HOSTS = ['localhost', '127.0.0.1'];
  const ROLES = ['app', 'ro', 'report'];
  const pw = {};                         // `${id}:${role}` → the account's password, random per run
  const ENV = ['database', 'TENANT_SLUG', 'MASTER_DATABASE', 'MASTER_CREDENTIALS_KEY'];
  const kept = {};
  const handles = new Set();
  let root; let masterPool; let tenant; let tenantDb; let reg; let mc; let dbLock;
  const lines = [];

  const key = (id, role) => `${id}:${role}`;
  const T = (id) => tenant.byId(id);
  const BUCKET_2 = 'lsg-yc-docs-alpha-pools-test';
  /** A handle from a getter — refused unless it is on the vetted port. */
  const on = (handle) => {
    const port = handle && handle.pool && handle.pool.config && handle.pool.config.connectionConfig && handle.pool.config.connectionConfig.port;
    if (!CONFIG || port !== CONFIG.port) throw new Error(`tenantPools.mysql: a handle is not on the vetted port (${port})`);
    handles.add(handle);
    return handle;
  };
  const getDb = (id) => on(tenantDb.getDb(T(id)));
  const getRoDb = (id) => on(tenantDb.getRoDb(T(id)));
  const getReportDb = (id) => on(tenantDb.getReportDb(T(id)));
  const who = async (h) => { const [[r]] = await h.query('SELECT SUBSTRING_INDEX(CURRENT_USER(), \'@\', 1) AS account, DATABASE() AS db'); return [r.account, r.db]; };
  const fails = (p) => p.then(() => ({ ok: true }), (e) => ({ errno: e.errno, code: e.code, err: e }));
  const alerts = () => mockAlert.mock.calls.map(([, o]) => [o.kind, o.group_key, o.severity, o.context]);

  async function dropAccounts() {
    for (const id of [2, 3]) for (const role of ROLES) for (const h of HOSTS) await root.query(`DROP USER IF EXISTS '${ACCT(id, role)}'@'${h}'`);
  }
  async function setPassword(id, role, password) {
    for (const h of HOSTS) await root.query(`ALTER USER '${ACCT(id, role)}'@'${h}' IDENTIFIED BY ?`, [password]);
  }
  const storeCredential = (id, role, { username = ACCT(id, role), password = pw[key(id, role)] } = {}) =>
    root.query(`REPLACE INTO \`${MASTER}\`.tenant_credentials (tenant_id, role, username, password_enc) VALUES (?, ?, ?, ?)`,
      [id, role, username, mc.encrypt(password, { tenantId: id, role, username })]);

  beforeAll(async () => {
    if (!CONFIG) throw new Error('tenantPools.mysql: no vetted URL — refusing to connect');
    for (const k of ENV) { kept[k] = process.env[k]; delete process.env[k]; }
    Object.assign(process.env, { database: DB_ONE, MASTER_DATABASE: MASTER, MASTER_CREDENTIALS_KEY: crypto.randomBytes(32).toString('base64') });
    mockTarget.config = { host: CONFIG.host, port: CONFIG.port };
    for (const level of ['log', 'warn', 'error']) jest.spyOn(console, level).mockImplementation((...a) => { lines.push(a.map(String).join(' ')); });

    const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
    root = await mysql.createConnection(server);
    for (const name of [MASTER, DB[2], DB[3]]) {
      await root.query(`DROP DATABASE IF EXISTS \`${name}\``);
      await root.query(`CREATE DATABASE \`${name}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    }
    await dropAccounts();
    for (const [, sql] of require('../scripts/ycMasterCreate').ddl(`\`${MASTER}\``)) await root.query(sql);
    await root.query(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status, doc_bucket) VALUES (1, '4lsg', ?, 'active', NULL), (2, 'alpha', ?, 'active', ?), (3, 'beta', ?, 'active', NULL)`, [DB_ONE, DB[2], BUCKET_2, DB[3]]);
    for (const id of [2, 3]) {
      await root.query(`CREATE TABLE \`${DB[id]}\`.notes (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, body varchar(64) NOT NULL) ENGINE=InnoDB`);
      await root.query(`CREATE TABLE \`${DB[id]}\`.figures (id int NOT NULL PRIMARY KEY, n int NOT NULL) ENGINE=InnoDB`);
      await root.query(`INSERT INTO \`${DB[id]}\`.notes (body) VALUES (?)`, [`seed of tenant ${id}`]);
      await root.query(`INSERT INTO \`${DB[id]}\`.figures (id, n) VALUES (1, ?)`, [id * 100]);
      for (const role of ROLES) {
        pw[key(id, role)] = crypto.randomBytes(18).toString('base64');
        for (const h of HOSTS) {
          await root.query(`CREATE USER '${ACCT(id, role)}'@'${h}' IDENTIFIED BY ?`, [pw[key(id, role)]]);
          // each account on ITS schema only: all of it / read it / read one table of it
          if (role === 'app') await root.query(`GRANT ALL PRIVILEGES ON \`${DB[id]}\`.* TO '${ACCT(id, role)}'@'${h}'`);
          if (role === 'ro') await root.query(`GRANT SELECT ON \`${DB[id]}\`.* TO '${ACCT(id, role)}'@'${h}'`);
          if (role === 'report') await root.query(`GRANT SELECT ON \`${DB[id]}\`.figures TO '${ACCT(id, role)}'@'${h}'`);
        }
      }
    }

    jest.resetModules();
    tenant = require('../lib/tenant');
    tenantDb = require('../lib/tenantDb');
    reg = require('../lib/tenantRegistry');
    mc = require('../lib/masterCredentials');
    dbLock = require('../lib/dbLock');
    for (const id of [2, 3]) for (const role of ROLES) await storeCredential(id, role);
    masterPool = mysql.createPool({ ...server, database: MASTER, connectionLimit: 2 });
    reg._test({ db: masterPool });
    const loaded = await reg.refresh();
    if (!loaded) throw new Error(`tenantPools.mysql: the registry did not load — ${lines.filter((l) => /tenantRegistry/.test(l)).join(' | ')}`);
  }, 60000);

  afterAll(async () => {
    for (const k of ENV) { if (kept[k] === undefined) delete process.env[k]; else process.env[k] = kept[k]; }
    jest.restoreAllMocks();
    for (const h of handles) await h.end().catch(() => {});
    if (masterPool) await masterPool.end().catch(() => {});
    if (!root) return;
    await dropAccounts().catch(() => {});
    for (const name of [MASTER, DB[2], DB[3]]) await root.query(`DROP DATABASE IF EXISTS \`${name}\``).catch(() => {});
    await root.end();
  }, 60000);

  test('the loader read the real tenant_credentials; nothing was opened by the load, and nothing it logged names an account', () => {
    expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
    expect(tenantDb._test()).toEqual({ open: [], retiring: 0, timer: false, noKey: false });
    expect(mockAlert).not.toHaveBeenCalled();
    expect(lines.join('\n')).not.toMatch(/yc_t8b_[ab]_/);
    expect(tenant.record(T(2))).toEqual({ dbName: DB[2], status: 'active', credentialRef: null, docBucket: BUCKET_2, uploadsBucket: null, archiveBucket: null, hosts: [] });
  });

  test('six handles: each is its own account on its own schema', async () => {
    const got = {};
    for (const id of [2, 3]) got[id] = [await who(getDb(id)), await who(getRoDb(id)), await who(getReportDb(id))];
    expect(got).toEqual({
      2: [[ACCT(2, 'app'), DB[2]], [ACCT(2, 'ro'), DB[2]], [ACCT(2, 'report'), DB[2]]],
      3: [[ACCT(3, 'app'), DB[3]], [ACCT(3, 'ro'), DB[3]], [ACCT(3, 'report'), DB[3]]],
    });
    expect(handles.size).toBe(6);
    expect(getDb(2)).toBe(getDb(2));
    for (const id of [2, 3]) for (const h of [getDb(id), getRoDb(id), getReportDb(id)]) expect(tenantDb.tenantOf(h)).toBe(T(id));
    const [[mine]] = await getDb(2).query('SELECT body FROM notes');
    expect(mine.body).toBe('seed of tenant 2');
  });

  test('docBucketFor on real pools: each of a tenant\'s three handles answers that tenant\'s registry bucket with no ambient, and none answers another\'s', () => {
    for (const h of [getDb(2), getRoDb(2), getReportDb(2)]) expect(tenantDb.docBucketFor(h, 'pools.test')).toBe(BUCKET_2);
    for (const h of [getDb(3), getRoDb(3), getReportDb(3)]) expect(tenantDb.docBucketFor(h, 'pools.test')).toBeNull();
    expect(tenant.run(T(2), () => tenantDb.docBucketFor(getDb(2), 'pools.test'))).toBe(BUCKET_2);
    for (const [handle, ambient] of [[getDb(3), 2], [getDb(2), 3], [getRoDb(2), 3]]) {
      let err = null;
      try { tenant.run(T(ambient), () => tenantDb.docBucketFor(handle, 'pools.test')); } catch (e) { err = e; }
      expect(err).toMatchObject({ code: 'TENANT_MISMATCH' });
    }
  });

  test('the ENGINE refuses the other tenant\'s schema to every account — by its own error code, both ways', async () => {
    for (const [me, other] of [[2, 3], [3, 2]]) {
      for (const h of [getDb(me), getRoDb(me), getReportDb(me)]) {
        expect(await fails(h.query(`SELECT * FROM \`${DB[other]}\`.notes`))).toMatchObject({ errno: ER_TABLEACCESS_DENIED, code: 'ER_TABLEACCESS_DENIED_ERROR' });
        expect(await fails(h.query(`SELECT * FROM \`${DB[other]}\`.figures`))).toMatchObject({ errno: ER_TABLEACCESS_DENIED });
        expect(await fails(h.query(`USE \`${DB[other]}\``))).toMatchObject({ errno: ER_DBACCESS_DENIED, code: 'ER_DBACCESS_DENIED_ERROR' });
      }
      expect(await fails(getDb(me).query(`INSERT INTO \`${DB[other]}\`.notes (body) VALUES ('trespass')`))).toMatchObject({ errno: ER_TABLEACCESS_DENIED });
    }
    for (const id of [2, 3]) expect((await root.query(`SELECT body FROM \`${DB[id]}\`.notes`))[0]).toEqual([{ body: `seed of tenant ${id}` }]);
  });

  test('the roles are the accounts\' own rights: read-only cannot write; the report account reads only what it was granted', async () => {
    expect(await fails(getRoDb(2).query("INSERT INTO notes (body) VALUES ('x')"))).toMatchObject({ errno: ER_TABLEACCESS_DENIED });
    expect((await getRoDb(2).query('SELECT COUNT(*) AS n FROM notes'))[0][0].n).toBe('1');    // a BIGINT as a string: the read-only pool's own option
    expect((await getDb(2).query('SELECT COUNT(*) AS n FROM notes'))[0][0].n).toBe(1);          // …which the main pool does not set
    expect((await getReportDb(2).query('SELECT n FROM figures'))[0]).toEqual([{ n: 200 }]);
    expect(await fails(getReportDb(2).query('SELECT * FROM notes'))).toMatchObject({ errno: ER_TABLEACCESS_DENIED });
    expect(typeof getDb(2).withTransaction).toBe('function');
    expect(getRoDb(2).withTransaction).toBeUndefined();
    expect(getReportDb(2).withTransaction).toBeUndefined();
  });

  test('withTransaction on tenant A\'s main pool commits in A — and a throw rolls back; B\'s rows never move', async () => {
    await getDb(2).withTransaction(async (conn) => {
      await conn.query("INSERT INTO notes (body) VALUES ('committed in a')");
      await conn.query('UPDATE figures SET n = n + 1 WHERE id = 1');
    });
    await expect(getDb(2).withTransaction(async (conn) => {
      await conn.query("INSERT INTO notes (body) VALUES ('rolled back')");
      throw new Error('undo');
    })).rejects.toThrow('undo');
    expect((await root.query(`SELECT body FROM \`${DB[2]}\`.notes ORDER BY id`))[0].map((r) => r.body)).toEqual(['seed of tenant 2', 'committed in a']);
    expect((await root.query(`SELECT n FROM \`${DB[2]}\`.figures`))[0]).toEqual([{ n: 201 }]);
    expect((await root.query(`SELECT body FROM \`${DB[3]}\`.notes`))[0]).toEqual([{ body: 'seed of tenant 3' }]);
    expect((await root.query(`SELECT n FROM \`${DB[3]}\`.figures`))[0]).toEqual([{ n: 300 }]);
  });

  test('one lock base is two locks: <base>:<DATABASE()> differs per tenant, and both are held at once', async () => {
    const a = await getDb(2).getConnection();
    const b = await getDb(3).getConnection();
    const a2 = await getDb(2).getConnection();
    try {
      const la = await dbLock.acquire(a, 'tenant_pools_twin', 0);
      const lb = await dbLock.acquire(b, 'tenant_pools_twin', 0);
      expect([la.granted, lb.granted]).toEqual([true, true]);
      const nameA = dbLock.lockName('tenant_pools_twin', DB[2]);
      const nameB = dbLock.lockName('tenant_pools_twin', DB[3]);
      expect(nameA).not.toBe(nameB);
      expect([nameA, nameB]).toEqual([`tenant_pools_twin:${DB[2]}`, `tenant_pools_twin:${DB[3]}`]);
      const [[used]] = await root.query('SELECT IS_USED_LOCK(?) IS NOT NULL AS a, IS_USED_LOCK(?) IS NOT NULL AS b, IS_USED_LOCK(?) IS NOT NULL AS bare', [nameA, nameB, 'tenant_pools_twin']);
      expect([used.a, used.b, used.bare]).toEqual([1, 1, 0]);
      // the same base again inside tenant A is the SAME lock: refused
      expect((await dbLock.acquire(a2, 'tenant_pools_twin', 0)).granted).toBe(false);
      await dbLock.release(a, la);
      await dbLock.release(b, lb);
    } finally {
      a.release(); b.release(); a2.release();
    }
  });

  test('rotation: the old pool keeps its open transaction, is ended only once nothing is checked out; the new pool logs in with the new password', async () => {
    const old = getDb(2);
    const conn = await old.getConnection();
    await conn.beginTransaction();
    await conn.query("INSERT INTO notes (body) VALUES ('across the rotation')");
    pw[key(2, 'app')] = crypto.randomBytes(18).toString('base64');
    await setPassword(2, 'app', pw[key(2, 'app')]);
    await storeCredential(2, 'app');
    expect(await reg.refresh()).toBe(true);
    expect(tenantDb._test()).toMatchObject({ retiring: 1, timer: true });
    const next = getDb(2);
    expect(next).not.toBe(old);
    expect(await who(next)).toEqual([ACCT(2, 'app'), DB[2]]);                     // a NEW login, with the new password
    expect(getRoDb(2)).toBe([...handles].find((h) => h === getRoDb(2)));           // the other roles were not touched
    tenantDb._test({ sweepAt: Date.now() + tenantDb.RETIRE_MIN_MS });
    expect(tenantDb._test().retiring).toBe(1);                                    // a connection is checked out: not ended
    await conn.query("INSERT INTO notes (body) VALUES ('still inside it')");      // the open transaction goes on
    await conn.commit();
    conn.release();
    // idle now, but younger than the minimum: a caller between two statements still has its pool
    tenantDb._test({ sweepAt: Date.now() + tenantDb.RETIRE_MIN_MS - 5000 });
    expect(tenantDb._test().retiring).toBe(1);
    expect((await old.query('SELECT COUNT(*) AS n FROM notes WHERE body = \'still inside it\''))[0][0].n).toBe(1);
    tenantDb._test({ sweepAt: Date.now() + tenantDb.RETIRE_MIN_MS });
    expect(tenantDb._test()).toMatchObject({ retiring: 0, timer: false });
    expect(await fails(old.query('SELECT 1'))).toMatchObject({ err: expect.objectContaining({ message: 'Pool is closed.' }) });
    expect((await next.query("SELECT COUNT(*) AS n FROM notes WHERE body IN ('across the rotation', 'still inside it')"))[0][0].n).toBe(2);
    expect(mockAlert).not.toHaveBeenCalled();
  });

  test('a wrong password: the engine\'s access-denied reaches the caller unchanged, every time, and ONE alert names the tenant and role — not the account', async () => {
    mockAlert.mockClear();
    const good = getDb(3);
    await storeCredential(3, 'app', { password: 'not-the-password' });
    expect(await reg.refresh()).toBe(true);
    const bad = getDb(3);
    expect(bad).not.toBe(good);
    const first = await fails(bad.query('SELECT 1'));
    const second = await fails(bad.getConnection());
    const third = await fails(bad.withTransaction(async () => {}));
    for (const f of [first, second, third]) expect(f).toMatchObject({ errno: ER_ACCESS_DENIED, code: 'ER_ACCESS_DENIED_ERROR' });
    expect(first.err.message).toMatch(/^Access denied for user/);                // the engine's own text, to the caller
    expect(alerts()).toEqual([['tenant_db_access_denied', 'tenant_db_access_denied:3:app', 'error', { code: 'ER_ACCESS_DENIED_ERROR', tenant_id: 3, role: 'app' }]]);
    expect(JSON.stringify(mockAlert.mock.calls.map(([, o]) => o))).not.toMatch(/yc_t8b_|Access denied|not-the-password/);
    // the right password again: a new pool, and it logs in
    await storeCredential(3, 'app');
    expect(await reg.refresh()).toBe(true);
    expect(await who(getDb(3))).toEqual([ACCT(3, 'app'), DB[3]]);
  });

  test('an account that may log in but has no right to the tenant\'s schema: ER_DBACCESS_DENIED_ERROR, alerted once', async () => {
    mockAlert.mockClear();
    // tenant B's read-only row now names tenant A's read-only account (with its real password)
    await storeCredential(3, 'ro', { username: ACCT(2, 'ro'), password: pw[key(2, 'ro')] });
    expect(await reg.refresh()).toBe(true);
    const h = getRoDb(3);
    for (let i = 0; i < 2; i += 1) expect(await fails(h.query('SELECT 1'))).toMatchObject({ errno: ER_DBACCESS_DENIED, code: 'ER_DBACCESS_DENIED_ERROR' });
    expect(alerts()).toEqual([['tenant_db_access_denied', 'tenant_db_access_denied:3:ro', 'error', { code: 'ER_DBACCESS_DENIED_ERROR', tenant_id: 3, role: 'ro' }]]);
    await storeCredential(3, 'ro');
    expect(await reg.refresh()).toBe(true);
    expect(await who(getRoDb(3))).toEqual([ACCT(3, 'ro'), DB[3]]);
  });

  test('a tenant with no report row has NO report pool — not its read-only one, not tenant A\'s', async () => {
    await root.query(`DELETE FROM \`${MASTER}\`.tenant_credentials WHERE tenant_id = 3 AND role = 'report'`);
    expect(await reg.refresh()).toBe(true);
    let err = null;
    try { tenantDb.getReportDb(T(3)); } catch (e) { err = e; }
    expect(err).toMatchObject({ code: 'TENANT_DB_UNAVAILABLE', reason: 'no_credentials', tenantId: 3, role: 'report' });
    expect(await who(getReportDb(2))).toEqual([ACCT(2, 'report'), DB[2]]);
    expect(await who(getRoDb(3))).toEqual([ACCT(3, 'ro'), DB[3]]);
  });

  test('a tenant that leaves: its pools are retired and ended once idle; asking again is not_live', async () => {
    const main = getDb(3);
    await root.query(`UPDATE \`${MASTER}\`.tenants SET status = 'provisioning' WHERE id = 3`);
    const t3 = T(3);
    expect(await reg.refresh()).toBe(true);
    let err = null;
    try { tenantDb.getDb(t3); } catch (e) { err = e; }
    expect(err).toMatchObject({ code: 'TENANT_DB_UNAVAILABLE', reason: 'not_live', tenantId: 3 });
    expect(tenantDb._test().open.map(([id]) => id)).toEqual([2]);
    tenantDb._test({ sweepAt: Date.now() + tenantDb.RETIRE_MIN_MS });
    expect(tenantDb._test()).toMatchObject({ retiring: 0, timer: false });
    expect(await fails(main.query('SELECT 1'))).toMatchObject({ err: expect.objectContaining({ message: 'Pool is closed.' }) });
    expect(await who(getDb(2))).toEqual([ACCT(2, 'app'), DB[2]]);                // tenant A is untouched
  });

  test('nothing this run logged names an account or carries a password', () => {
    const said = lines.join('\n');
    expect(said).not.toMatch(/yc_t8b_[ab]_/);
    for (const p of Object.values(pw)) expect(said).not.toContain(p);
    expect(said).not.toContain(process.env.MASTER_CREDENTIALS_KEY);
  });
});
