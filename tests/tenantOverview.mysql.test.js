// tests/tenantOverview.mysql.test.js
//
/**
 * services/platform/tenantOverview.js on a REAL MySQL (tenancy PC2): its own
 * statements against a registry made by the real registry scripts, real
 * ledger rows, credentials stored by the real provisioning code with the real
 * cipher, and tenants' own schemas asked through real pools. The rules
 * without a database: tests/tenantOverview.rules.test.js.
 *
 * WHAT ONLY AN ENGINE CAN SHOW
 *   - every fixed statement parses and returns the columns the service reads
 *     (datetime columns arrive as Dates, a JSON column parsed, COUNT(*) as a
 *     number or a string);
 *   - NOTHING of a stored credential is in the answer: the answer is searched
 *     for each row's stored value, each account name and each password;
 *   - who is behind, from real ledger rows through the latest-row statement;
 *   - a tenant whose schema is gone, and one whose table is LOCKED, each cost
 *     only their own health (a real error code; the server's own 1.5 s limit),
 *     and through the pool a tenant really has (lib/dbPoolFactory.js buildMain)
 *     a stalled tenant holds ONE statement however many overviews ask;
 *   - a registry WITHOUT the doc_bucket column and WITHOUT tenant_migrations
 *     (the state a registry made before those scripts is in), and without the
 *     provisioning ledger.
 *
 * ── GATED ON YC_TEN_PC2_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────
 *   YC_TEN_PC2_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_pc2_master_test \
 *     npx jest tests/tenantOverview.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * the production one, a database ending in _test): on a dev machine the
 * default MySQL port on 127.0.0.1 is production. Scratch server: MySQL 8.4,
 * root. No server global is changed (partial_revokes is read at the start and
 * at the end and must not move). No account is created.
 *
 * Created and dropped by the suite, all named from the URL's database
 * (`<p>_master_test` → prefix `<p>`): the registry (the URL's), `<p>_src_test`
 * (tenant 1), `<p>_a_test` (tenant 2, active), `<p>_b_test` (tenant 3,
 * suspended). Tenant 4 (provisioning) has a row and no schema. Tenants 2–4
 * are INSERTed (provisioning them is tests/tenantProvisioning.mysql.test.js);
 * each schema holds the application's `app_settings` table and nothing else.
 *
 * The tests run in order and share state. Host names are made-up
 * `.example.test` names.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_PC2_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_PC2_MYSQL_URL) {
  console.warn(`[tenantOverview.mysql] YC_TEN_PC2_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

// tenant 1's own pools are never built here (their env would dial the developer's proxy)
jest.mock('../startup/db', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });

jest.setTimeout(120000);

gated('the tenant overview on a real engine', () => {
  const mysql = require('mysql2/promise');
  const master = require('../scripts/ycMasterCreate');
  const provLedger = require('../scripts/ycMasterProvisioningLedger');
  const svc = require('../services/platform/tenantOverview');
  // jest runs this callback even when the suite is skipped (to collect the
  // tests): nothing here may read the vetted config unless there is one.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_master_test' };
  const MASTER = CONFIG.database;
  const P = MASTER.replace(/_master_test$/, '').replace(/_test$/, '');
  const db = (x) => `${P}_${x}_test`;
  const SRC = db('src'); const A = db('a'); const B = db('b'); const GONE = db('gone');
  const ALL_DBS = [MASTER, SRC, A, B, GONE];
  const ZONE = 'platform.example.test';
  const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
  const NOW = Date.parse('2026-12-29T12:00:00.000Z');
  const SHA = (c) => c.repeat(64);
  const PASSWORDS = { app: 'pc2-App-Plain-Value-0001', ro: 'pc2-Ro-Plain-Value-0002', report: 'pc2-Report-Plain-Value-0003' };   // made up: no account holds them
  const ACCOUNTS = { app: 'ten_pc2_t2_app', ro: 'ten_pc2_t2_ro', report: 'ten_pc2_t2_rep' };
  const HEALTH = Object.freeze({ enabled: true, marker: 'from the loader' });
  let root; let masterPool; let revokesBefore; let keyBefore;
  const pools = new Map();                       // schema → a real pool on it
  const rows = async (sql, params) => (await root.query(sql, params))[0];
  const poolOn = (schema) => {
    if (!pools.has(schema)) pools.set(schema, mysql.createPool({ ...server, database: schema, connectionLimit: 2 }));
    return pools.get(schema);
  };
  const SCHEMA_OF = { 1: SRC, 2: A, 3: B };
  let asked = [];
  let schemaOf = { ...SCHEMA_OF };
  const make = () => svc.create({
    masterPool,
    tenantPoolFor: (row) => { asked.push(row.id); return poolOn(schemaOf[row.id]); },
    now: () => NOW,
    registryHealth: () => HEALTH,
    implicitId: 1,
  });

  beforeAll(async () => {
    keyBefore = process.env.MASTER_CREDENTIALS_KEY;
    process.env.MASTER_CREDENTIALS_KEY = crypto.randomBytes(32).toString('base64');   // this run's own key: read once, at the first encrypt
    root = await mysql.createConnection(server);
    revokesBefore = (await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v;
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
    const create = (t) => {
      const m = DUMP.match(new RegExp(`CREATE TABLE \`${t}\` \\([\\s\\S]*?\\n\\) ENGINE=[^\\n]*;`));
      if (!m) throw new Error(`ref/database.sql has no ${t} table`);
      return m[0];
    };
    for (const d of [SRC, A, B]) {
      await root.query(`CREATE DATABASE \`${d}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
      await root.query(create('app_settings').replace('CREATE TABLE `app_settings`', `CREATE TABLE \`${d}\`.\`app_settings\``));
    }
    await root.query(create('hosts').replace('CREATE TABLE `hosts`', `CREATE TABLE \`${SRC}\`.\`hosts\``));
    await root.query(`INSERT INTO \`${SRC}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES (1, 'one.platform.example.test', 'app', 1, 'active')`);
    const setting = (d, k, v) => root.query(`INSERT INTO \`${d}\`.\`app_settings\` (\`key\`, \`value\`, is_secret, is_editable) VALUES (?, ?, 0, 0)`, [k, v]);
    await setting(SRC, 'app_url', 'https://one.platform.example.test');
    await setting(SRC, svc.HEARTBEAT_KEY, '2026-12-29T11:59:30.000Z');
    await setting(SRC, svc.SWEEP_KEY, '2026-12-29T11:00:00.000Z');
    await setting(SRC, 'some_other_setting', 'never read');
    await setting(A, svc.HEARTBEAT_KEY, '2026-12-29T11:40:00.000Z');
    // B: no state row at all (a tenant whose job runner has never run)

    // the registry, as the real scripts make one today: with doc_bucket, tenant_migrations and the provisioning ledger
    const made = await master.run(root, { apply: true, masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE, log: () => {} });
    if (!made.ok) throw new Error('the registry was not created');
    if (!(await provLedger.run(root, { apply: true, masterDb: MASTER, log: () => {} })).ok) throw new Error('the provisioning ledger was not created');
    await root.query(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status, doc_bucket) VALUES (3, 'birch', ?, 'suspended', NULL), (4, 'elm', ?, 'provisioning', NULL), (2, 'acme', ?, 'active', 'lsg-yc-docs-acme')`, [B, db('c'), A]);
    await root.query(`UPDATE \`${MASTER}\`.tenants SET uploads_bucket = 'uploads.acme.example.test', archive_bucket = 'acme-comms-archive' WHERE id = 2`);
    await root.query(`UPDATE \`${MASTER}\`.tenants SET archive_bucket = 'birch-comms-archive' WHERE id = 3`);
    await root.query(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES ('acme.platform.example.test', 2, 'app', 'platform', 'active'), ('www.acme.example.test', 2, 'public', 'custom', 'pending')`);
    masterPool = mysql.createPool({ ...server, database: MASTER, connectionLimit: 2 });
  });

  afterAll(async () => {
    if (keyBefore === undefined) delete process.env.MASTER_CREDENTIALS_KEY; else process.env.MASTER_CREDENTIALS_KEY = keyBefore;
    for (const p of pools.values()) await p.end().catch(() => {});
    if (masterPool) await masterPool.end().catch(() => {});
    if (!root) return;
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``).catch(() => {});
    await root.end();
  });

  beforeEach(() => { asked = []; schemaOf = { ...SCHEMA_OF }; svc._test({ resetDrift: true }); });

  test('credentials are stored by the real provisioning code with the real cipher (tenant 2: all three roles)', async () => {
    const prov = require('../services/platform/provisionTenant');
    const cipher = require('../lib/masterCredentials');
    expect(cipher.keyState()).toBe('ok');
    const credentials = Object.fromEntries(Object.keys(ACCOUNTS).map((role) => [role, { username: ACCOUNTS[role], password: PASSWORDS[role] }]));
    // no account is created on the scratch server: the log-in proof is told yes
    const out = await prov.storeCredentials(root, { slug: 'acme', credentials, cipher, login: async () => {}, apply: true, masterDb: MASTER, log: () => {} });
    expect(out).toMatchObject({ ok: true, pending: 0 });
    const stored = await rows(`SELECT role, username, password_enc FROM \`${MASTER}\`.tenant_credentials ORDER BY role`);
    expect(stored.map((r) => r.role)).toEqual(['app', 'report', 'ro']);
    for (const r of stored) expect(cipher.decrypt(r.password_enc, { tenantId: 2, role: r.role, username: r.username })).toBe(PASSWORDS[r.role]);
    // tenant 3: one role only, stored by hand in the cipher's own format
    await root.query(`INSERT INTO \`${MASTER}\`.tenant_credentials (tenant_id, role, username, password_enc) VALUES (3, 'app', 'ten_pc2_t3_app', ?)`, [cipher.encrypt('pc2-Birch-Plain-Value-0004', { tenantId: 3, role: 'app', username: 'ten_pc2_t3_app' })]);
  });

  test('ledger rows: provisioning steps for tenants 2 and 4, migrations for 1 and 2', async () => {
    const step = (id, s, st, a, b, detail) => root.query(`INSERT INTO \`${MASTER}\`.tenant_provisioning_steps (tenant_id, step, status, started_at, finished_at, detail) VALUES (?, ?, ?, ?, ?, ?)`, [id, s, st, a, b, detail === null ? null : JSON.stringify(detail)]);
    await step(2, 'schema', 'done', '2026-12-01 01:00:00', '2026-12-01 01:10:00', { statements: 412, operator_password: 'never-shown-0005', nested: { apiKey: 'never-shown-0006', count: 2 } });
    await step(2, 'activate', 'done', '2027-01-01 03:00:00', '2027-01-01 03:00:05', null);
    await step(4, 'validate', 'done', '2026-12-03 01:00:00', '2026-12-03 01:00:01', null);
    await step(4, 'schema', 'running', '2026-12-03 02:00:00', null, { statements: 7 });
    const mig = (id, script, sha, outcome, exit, last, a, b) => root.query(`INSERT INTO \`${MASTER}\`.tenant_migrations (tenant_id, script, script_sha256, args, outcome, exit_code, last_line, started_at, finished_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)`, [id, script, sha, outcome, exit, last, a, b]);
    await mig(1, 'scripts/a.js', SHA('a'), 'applied', 0, 'GO — a', '2026-12-10 00:00:00', '2026-12-10 00:00:01');
    await mig(2, 'scripts/a.js', SHA('a'), 'failed', 1, 'NO-GO — a', '2026-12-10 00:01:00', '2026-12-10 00:01:01');
    await mig(2, 'scripts/a.js', SHA('a'), 'applied', 0, 'GO — a', '2026-12-10 00:02:00', '2026-12-10 00:02:01');
    await mig(1, 'scripts/b.js', SHA('b'), 'applied', 0, 'GO — b', '2026-12-11 00:00:00', '2026-12-11 00:00:01');
    await mig(2, 'scripts/b.js', SHA('b'), 'timeout', null, null, '2026-12-11 00:01:00', '2026-12-11 00:11:00');
    // the credentials step the real code recorded for tenant 2 is there too
    expect((await rows(`SELECT step FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 2 ORDER BY step`)).map((r) => r.step)).toEqual(['activate', 'credentials', 'schema']);
  });

  test('the overview: every value as the registry and each tenant\'s own schema hold it', async () => {
    const o = await make().overview();
    expect(o).toMatchObject({ asOf: '2026-12-29T12:00:00.000Z', registry: HEALTH, ledgerTable: true, provisioningTable: true, docBucketColumn: true, storageBucketColumns: true });
    expect(o.tenants.map((t) => ({ ...t, createdAt: typeof t.createdAt }))).toEqual([
      {
        id: 1, slug: '4lsg', status: 'active', isImplicit: true, dbName: SRC, docBucket: null, uploadsBucket: null, archiveBucket: null, createdAt: 'string',
        hosts: [{ hostname: 'one.platform.example.test', role: 'app', kind: 'platform', status: 'active', verifiedAt: null }],
        credentialRoles: [], provisioning: null,
        migrations: { recorded: 2, walked: true, behind: [] },
        health: { ok: true, heartbeatAt: '2026-12-29T11:59:30.000Z', heartbeatAgeSec: 30, alertSweepAt: '2026-12-29T11:00:00.000Z', error: null },
        drift: null,                                                   // the reference itself: never compared
      },
      {
        id: 2, slug: 'acme', status: 'active', isImplicit: false, dbName: A, docBucket: 'lsg-yc-docs-acme', uploadsBucket: 'uploads.acme.example.test', archiveBucket: 'acme-comms-archive', createdAt: 'string',
        hosts: [
          { hostname: 'acme.platform.example.test', role: 'app', kind: 'platform', status: 'active', verifiedAt: null },
          { hostname: 'www.acme.example.test', role: 'public', kind: 'custom', status: 'pending', verifiedAt: null },
        ],
        credentialRoles: ['app', 'ro', 'report'],
        provisioning: { lastStep: 'activate', lastStatus: 'done', at: '2027-01-01T03:00:05.000Z' },
        migrations: { recorded: 3, walked: true, behind: ['scripts/b.js'] },
        health: { ok: true, heartbeatAt: '2026-12-29T11:40:00.000Z', heartbeatAgeSec: 1200, alertSweepAt: null, error: null },
        drift: null,                                                   // the list never computes: nothing is kept yet (PC2.5)
      },
      {
        id: 3, slug: 'birch', status: 'suspended', isImplicit: false, dbName: B, docBucket: null, uploadsBucket: null, archiveBucket: 'birch-comms-archive', createdAt: 'string',
        hosts: [], credentialRoles: ['app'], provisioning: null,
        migrations: { recorded: 0, walked: true, behind: ['scripts/a.js', 'scripts/b.js'] },
        health: null, drift: null,
      },
      {
        id: 4, slug: 'elm', status: 'provisioning', isImplicit: false, dbName: db('c'), docBucket: null, uploadsBucket: null, archiveBucket: null, createdAt: 'string',
        hosts: [], credentialRoles: [],
        provisioning: { lastStep: 'schema', lastStatus: 'running', at: '2026-12-03T02:00:00.000Z' },
        migrations: { recorded: 0, walked: false, behind: [] },
        health: null, drift: null,
      },
    ]);
    for (const t of o.tenants) expect(new Date(t.createdAt).toISOString()).toBe(t.createdAt);
    expect(asked).toEqual([1, 2]);                                      // active tenants only: not the suspended one's database, not the provisioning one's
  });

  test('who is behind agrees with the command line\'s own report of the same ledger', async () => {
    const report = await require('../services/platform/migrateTenants').report(root, { masterDb: MASTER });
    const o = await make().overview();
    const mine = Object.fromEntries(o.tenants.filter((t) => t.migrations.walked).map((t) => [t.slug, t.migrations.behind]));
    const theirs = {};
    for (const t of report.tenants) theirs[t.target.slug] = report.behind.filter((b) => b.missing.some((m) => m.slug === t.target.slug)).map((b) => b.script);
    expect(mine).toEqual(theirs);
    expect(theirs).toEqual({ '4lsg': [], acme: ['scripts/b.js'], birch: ['scripts/a.js', 'scripts/b.js'] });
  });

  test('NOTHING of a stored credential is in any answer: not the stored value, not a piece of it, not the account, not the password', async () => {
    const stored = await rows(`SELECT tenant_id, role, username, password_enc FROM \`${MASTER}\`.tenant_credentials`);
    expect(stored).toHaveLength(4);
    const s = make();
    const answers = [await s.overview(), await s.detail('acme'), await s.detail('birch'), await s.detail('4lsg'), await s.detail('elm')].map((x) => JSON.stringify(x));
    for (const text of answers) {
      for (const r of stored) {
        expect(text.includes(r.password_enc)).toBe(false);
        // the value's parts (the cipher writes prefix : iv : tag : data): none of them, whole
        for (const part of String(r.password_enc).split(/[:.$]/).filter((x) => x.length >= 12)) expect([part, text.includes(part)]).toEqual([part, false]);
        expect([r.username, text.includes(r.username)]).toEqual([r.username, false]);
      }
      for (const plain of [...Object.values(PASSWORDS), 'pc2-Birch-Plain-Value-0004', 'never-shown-0005', 'never-shown-0006', process.env.MASTER_CREDENTIALS_KEY]) expect([plain, text.includes(plain)]).toEqual([plain, false]);
      expect(text).not.toMatch(/password|passwordEnc|username/i);
    }
    // the control: the engine DOES hold them where the service never looks
    expect(String(stored[0].password_enc).length).toBeGreaterThan(40);
  });

  test('one tenant: its ledgers, newest migration first, the step detail scrubbed', async () => {
    const dt = await make().detail('acme');
    // PC2.5: the detail computes the schema check — the reference tenant's pool and this tenant's, one read each —
    // and then reads this tenant's health: three asks, two different reads of tenant 2, no read twice
    expect(asked).toEqual([1, 2, 2]);
    // these stand-in schemas hold two tables, not what the check reads: it answers a code and a side, never throws
    // (both sides lack them and are read at once: whichever fails first names the side)
    expect({ ...dt.tenant.drift, side: null }).toEqual({ behind: null, ahead: null, comments: null, orphans: null, checkedAt: '2026-12-29T12:00:00.000Z', error: 'ER_NO_SUCH_TABLE', side: null, total: null, findings: [] });
    expect(['reference', 'tenant']).toContain(dt.tenant.drift.side);
    // a failed check is not kept: the list still shows none, and asks each active tenant's health only
    asked = [];
    expect((await make().overview()).tenants.map((t) => t.drift)).toEqual([null, null, null, null]);
    expect(asked).toEqual([1, 2]);
    expect(svc._test().driftKept).toBe(0);
    expect(dt.tenant).toMatchObject({ id: 2, slug: 'acme', dbName: A, credentialRoles: ['app', 'ro', 'report'], migrations: { recorded: 3, walked: true, behind: ['scripts/b.js'] } });
    expect(dt.tenant.provisioningSteps.map((x) => [x.step, x.status, x.finishedAt === null ? null : typeof x.finishedAt, x.detail])).toEqual([
      ['schema', 'done', 'string', { statements: 412, nested: { count: 2 } }],
      ['credentials', 'done', 'string', { roles: ['app', 'ro', 'report'] }],
      ['activate', 'done', 'string', null],
    ]);
    expect(dt.tenant.provisioningSteps[0]).toMatchObject({ startedAt: '2026-12-01T01:00:00.000Z', finishedAt: '2026-12-01T01:10:00.000Z' });
    expect(dt.tenant.recentMigrations.map((m) => [m.script, m.outcome, m.exitCode, m.lastLine, m.sha256, m.finishedAt])).toEqual([
      ['scripts/b.js', 'timeout', null, null, SHA('b'), '2026-12-11T00:11:00.000Z'],
      ['scripts/a.js', 'applied', 0, 'GO — a', SHA('a'), '2026-12-10T00:02:01.000Z'],
      ['scripts/a.js', 'failed', 1, 'NO-GO — a', SHA('a'), '2026-12-10T00:01:01.000Z'],
    ]);
    const elm = await make().detail('elm');
    expect(elm.tenant.health).toBeNull();
    expect(elm.tenant.provisioningSteps.map((x) => [x.step, x.status, x.finishedAt, x.detail])).toEqual([['validate', 'done', '2026-12-03T01:00:01.000Z', null], ['schema', 'running', null, { statements: 7 }]]);
    expect(await make().detail('nobody')).toBeNull();
  });

  test('the last 20 migrations, no more', async () => {
    for (let i = 0; i < 25; i++) await root.query(`INSERT INTO \`${MASTER}\`.tenant_migrations (tenant_id, script, script_sha256, args, outcome, exit_code, last_line, started_at, finished_at) VALUES (3, ?, ?, NULL, 'failed', 1, NULL, '2026-12-12 00:00:00', '2026-12-12 00:00:01')`, [`scripts/many${i}.js`, SHA('c')]);
    const dt = await make().detail('birch');
    expect(dt.tenant.recentMigrations).toHaveLength(20);
    expect(dt.tenant.recentMigrations[0].script).toBe('scripts/many24.js');
    expect(dt.tenant.migrations).toEqual({ recorded: 25, walked: true, behind: ['scripts/a.js', 'scripts/b.js'] });   // a script nobody applied puts nobody behind
    await root.query(`DELETE FROM \`${MASTER}\`.tenant_migrations WHERE tenant_id = 3`);
  });

  test('a tenant whose schema is gone costs only its own health: the engine\'s code, never its text', async () => {
    schemaOf[2] = GONE;                                                 // a pool on a schema that does not exist
    const o = await make().overview();
    expect(o.tenants.map((t) => t.health && [t.health.ok, t.health.error])).toEqual([[true, null], [false, 'ER_BAD_DB_ERROR'], null, null]);
    expect(JSON.stringify(o)).not.toContain(GONE);
    expect(o.tenants[0].health.heartbeatAgeSec).toBe(30);
  });

  test('a tenant whose table is LOCKED: the SERVER ends the question at its own limit, and the others are answered', async () => {
    const locker = await mysql.createConnection(server);
    try {
      await locker.query(`LOCK TABLES \`${A}\`.\`app_settings\` WRITE`);
      const t0 = Date.now();
      const o = await make().overview();
      const took = Date.now() - t0;
      expect(o.tenants.map((t) => t.health && [t.health.ok, t.health.error])).toEqual([[true, null], [false, 'HEALTH_TIMEOUT'], null, null]);
      expect(took).toBeGreaterThanOrEqual(svc.HEALTH_SERVER_MS - 50);
      expect(took).toBeLessThan(svc.HEALTH_MS);                         // the server's limit won, not the driver's
    } finally {
      await locker.query('UNLOCK TABLES').catch(() => {});
      await locker.end().catch(() => {});
    }
    // and it answers again once the lock is gone
    const again = await make().overview();
    expect(again.tenants[1].health).toMatchObject({ ok: true, error: null });
  });

  // The pool a tenant really has (lib/dbPoolFactory.js buildMain: 10 connections, and a wrapper that sends a read a
  // SECOND time after the driver's own timeout, while the first is still running on the server). Before the hint and
  // the one-at-a-time rule each Refresh against a stalled tenant held two of those connections.
  test('a stalled tenant through the PRODUCTION pool: five overviews leave ONE statement of ours on the server, each answers in bound, nothing is sent twice, nothing is left', async () => {
    const factory = require('../lib/dbPoolFactory');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const prod = factory.buildMain({ target: { config: { host: CONFIG.host, port: CONFIG.port } }, user: CONFIG.user, password: CONFIG.password, database: A, tag: ' pc2-twin' });
    const mk = () => svc.create({ masterPool, tenantPoolFor: (row) => (row.id === 2 ? prod : poolOn(schemaOf[row.id])), now: () => NOW, registryHealth: () => HEALTH, implicitId: 1 });
    // our statements on that tenant's schema, as the server lists them (the locker has no default schema; this read is excluded by id)
    const ours = async () => (await rows("SELECT id FROM information_schema.processlist WHERE db = ? AND info LIKE '%app_settings%' AND id <> CONNECTION_ID()", [A])).length;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const locker = await mysql.createConnection(server);
    try {
      expect((await mk().overview()).tenants[1].health.ok).toBe(true);  // the pool works, and holds a connection
      await locker.query(`LOCK TABLES \`${A}\`.\`app_settings\` WRITE`);
      const t0 = Date.now();
      const runs = [];
      for (let i = 0; i < 5; i++) {
        const started = Date.now();
        runs.push(mk().overview().then((o) => ({ o, took: Date.now() - started })));
        await sleep(100);
      }
      await sleep(Math.max(0, 700 - (Date.now() - t0)));
      expect(await ours()).toBe(1);                                     // five requests, one statement
      const done = await Promise.all(runs);
      for (const { o, took } of done) {
        expect(o.tenants.map((t) => t.health && [t.health.ok, t.health.error])).toEqual([[true, null], [false, 'HEALTH_TIMEOUT'], null, null]);
        expect(took).toBeLessThan(svc.HEALTH_MS + 500);
      }
      await sleep(Math.max(0, 2600 - (Date.now() - t0)));
      expect(await ours()).toBe(0);                                     // the server ended it: the lock is STILL held, and nothing of ours waits on it
      expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => /retrying once/.test(m))).toEqual([]);
      // still locked: the next Refresh is one statement again, not a pile
      const more = [mk().overview(), mk().overview(), mk().overview()];
      await sleep(400);
      expect(await ours()).toBe(1);
      await Promise.all(more);
    } finally {
      await locker.query('UNLOCK TABLES').catch(() => {});
      await locker.end().catch(() => {});
    }
    try {
      await sleep(200);
      expect(await ours()).toBe(0);
      expect((await mk().overview()).tenants[1].health).toMatchObject({ ok: true, heartbeatAgeSec: 1200, error: null });
      expect(await ours()).toBe(0);
    } finally {
      await prod.end().catch(() => {});
      warn.mockRestore();
    }
  });

  test('an account that may read the registry and nothing else reads the same overview (reads only)', async () => {
    const sent = [];
    const wired = { query: async (arg) => { sent.push(arg.sql); return masterPool.query(arg); } };
    await svc.create({ masterPool: wired, tenantPoolFor: (row) => poolOn(SCHEMA_OF[row.id]), now: () => NOW }).overview();
    expect(sent.every((s) => /^SELECT /.test(s))).toBe(true);
    expect(sent).toHaveLength(9);                                       // one more since the uploads and comms-archive columns: are both there
  });

  test('a registry made before the uploads and comms-archive bucket columns: the same read, without them — the document bucket still read', async () => {
    const before = await make().detail('acme');
    expect([before.storageBucketColumns, before.tenant.uploadsBucket, before.tenant.archiveBucket]).toEqual([true, 'uploads.acme.example.test', 'acme-comms-archive']);
    await root.query(`ALTER TABLE \`${MASTER}\`.tenants DROP CHECK chk_tenants_buckets_distinct, DROP CHECK chk_tenants_uploads_bucket, DROP CHECK chk_tenants_archive_bucket`);
    await root.query(`ALTER TABLE \`${MASTER}\`.tenants DROP COLUMN archive_bucket`);
    // one of the two is none of them: the pair is read together or not at all
    let o = await make().overview();
    expect([o.docBucketColumn, o.storageBucketColumns]).toEqual([true, false]);
    expect(o.tenants.map((t) => [t.slug, t.docBucket, t.uploadsBucket, t.archiveBucket])).toEqual([['4lsg', null, null, null], ['acme', 'lsg-yc-docs-acme', null, null], ['birch', null, null, null], ['elm', null, null, null]]);
    await root.query(`ALTER TABLE \`${MASTER}\`.tenants DROP COLUMN uploads_bucket`);
    o = await make().overview();
    expect([o.docBucketColumn, o.storageBucketColumns]).toEqual([true, false]);
    expect(o.tenants.map((t) => [t.docBucket, t.uploadsBucket, t.archiveBucket])).toEqual([[null, null, null], ['lsg-yc-docs-acme', null, null], [null, null, null], [null, null, null]]);
    const dt = await make().detail('acme');
    expect([dt.docBucketColumn, dt.storageBucketColumns, dt.tenant.docBucket, dt.tenant.uploadsBucket, dt.tenant.archiveBucket]).toEqual([true, false, 'lsg-yc-docs-acme', null, null]);
  });

  test('a registry made before tenant_migrations and before doc_bucket: the same read, without them', async () => {
    await root.query(`DROP TABLE \`${MASTER}\`.tenant_migrations`);
    await root.query(`ALTER TABLE \`${MASTER}\`.tenants DROP CHECK chk_tenants_doc_bucket`);
    await root.query(`ALTER TABLE \`${MASTER}\`.tenants DROP COLUMN doc_bucket`);
    const s = make();
    const o = await s.overview();
    expect([o.ledgerTable, o.docBucketColumn, o.storageBucketColumns, o.provisioningTable]).toEqual([false, false, false, true]);
    expect(o.tenants.map((t) => [t.slug, t.docBucket, t.migrations])).toEqual([['4lsg', null, null], ['acme', null, null], ['birch', null, null], ['elm', null, null]]);
    expect(o.tenants[1].credentialRoles).toEqual(['app', 'ro', 'report']);
    const dt = await s.detail('acme');
    expect([dt.ledgerTable, dt.tenant.recentMigrations, dt.tenant.migrations, dt.tenant.docBucket]).toEqual([false, null, null, null]);
    expect(dt.tenant.provisioningSteps).toHaveLength(3);
  });

  test('and before the provisioning ledger', async () => {
    await root.query(`DROP TABLE \`${MASTER}\`.tenant_provisioning_steps`);
    const s = make();
    const o = await s.overview();
    expect(o.provisioningTable).toBe(false);
    expect(o.tenants.map((t) => t.provisioning)).toEqual([null, null, null, null]);
    expect((await s.detail('acme')).tenant.provisioningSteps).toEqual([]);
  });

  test('a registry that is gone fails the read with the engine\'s code', async () => {
    await root.query(`DROP TABLE \`${MASTER}\`.tenant_hosts`);
    await expect(make().overview()).rejects.toMatchObject({ code: 'ER_NO_SUCH_TABLE' });
    await expect(make().detail('acme')).rejects.toMatchObject({ code: 'ER_NO_SUCH_TABLE' });
  });

  test('no server global was moved, and nothing of this suite is an account', async () => {
    expect((await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v).toBe(revokesBefore);
    expect(await rows("SELECT user FROM mysql.user WHERE user LIKE 'ten\\_pc2%'")).toEqual([]);
  });
});
