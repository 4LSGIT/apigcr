// tests/tenantDocBucket.mysql.test.js
//
/**
 * `tenants.doc_bucket` on a REAL MySQL, as one story: a registry made BEFORE
 * the column (the state production is in) → what the scripts and the app's
 * loader do with it → scripts/ycMasterDocBucket.js adds the column → the
 * engine's own refusals → provisioning with `--doc-bucket` → the
 * `set-doc-bucket` verb → what the loader hands the app.
 *
 * ── GATED ON YC_TEN_DOCBUCKET_MYSQL_URL — SKIPPED OTHERWISE ────────────────
 *   YC_TEN_DOCBUCKET_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_docbucket_master_test \
 *     npx jest tests/tenantDocBucket.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * 3306, a database ending in _test): on a dev machine 127.0.0.1:3306 is
 * production. Scratch server: MySQL 8.4, root, named time zones loaded. No
 * server global is changed (partial_revokes is READ, to spell one GRANT).
 *
 * Created and dropped by the suite, all named from the URL's database
 * (`<p>_master_test` → prefix `<p>`): the registry schema (the URL's), built
 * as scripts/ycMasterCreate.js built it BEFORE the column — its `tenants`
 * statement is today's less the three doc_bucket lines, and a hash pins that
 * text to the statement the script ran then; `<p>_src_test` (tenant 1's
 * stand-in); `<p>_fresh_test` (a registry made today, to compare);
 * `<p>_a_test`, `<p>_b_test` (tenants built by the real provision()); and ONE
 * account, `<p>_reg`, granted SELECT on the registry schema alone — the
 * loader reads through it, as the service's registry account does.
 * NOT built by the real code: the two tenants are turned `active` by one
 * UPDATE (activate() needs MySQL accounts and a cipher —
 * tests/tenantProvisioning.mysql.test.js); and one test switches the CHECK
 * off to put a name in the column that the engine would refuse.
 *
 * The tests run in order and share state. Host names are made-up
 * `.example.test` names; bucket names are made up.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_DOCBUCKET_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_DOCBUCKET_MYSQL_URL) {
  console.warn(`[tenantDocBucket.mysql] YC_TEN_DOCBUCKET_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...args) => mockAlert(...args) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }), codeOf: jest.requireActual('../lib/platformDb').codeOf }));
// tenant 1's own pools are never built here (their env would dial the developer's proxy)
jest.mock('../startup/db', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });

jest.setTimeout(240000);

gated('a tenant\'s document bucket on the registry, on a real engine', () => {
  const mysql = require('mysql2/promise');
  const master = require('../scripts/ycMasterCreate');
  const ledger = require('../scripts/ycMasterProvisioningLedger');
  const mig = require('../scripts/ycMasterDocBucket');
  const prov = require('../services/platform/provisionTenant');
  const cli = require('../scripts/tenants');
  const { BUCKET_SHAPE } = require('../services/gcsDocumentProvider');
  // jest runs this callback even when the suite is skipped (to collect the
  // tests): nothing here may read the vetted config unless there is one.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_master_test' };
  const MASTER = CONFIG.database;
  const P = MASTER.replace(/_master_test$/, '').replace(/_test$/, '');
  const db = (x) => `${P}_${x}_test`;
  const SRC = db('src'); const FRESH = db('fresh'); const NONE = db('none'); const A = db('a'); const B = db('b');
  const ALL_DBS = [MASTER, SRC, FRESH, NONE, A, B];
  const REG_USER = `${P}_reg`.slice(0, 32);
  const REG_PW = `reg-${crypto.randomBytes(12).toString('hex')}`;
  const ZONE = 'platform.example.test';
  const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
  const ACME = 'lsg-yc-docs-acme-7f3a'; const BIRCH = 'lsg-yc-docs-birch-01'; const SPARE = 'lsg-yc-docs-spare'; const ONES = 'lsg-yc-docs-one';
  // the SELECT a revision from before the column sends, typed out: it must go on working
  const OLD_TENANTS_SQL = 'SELECT id, slug, db_name, status, credential_ref FROM tenants ORDER BY id';
  // sha256 of the `tenants` statement scripts/ycMasterCreate.js ran before this column (ddl('`m`')[0][1] at d6caf21)
  const BEFORE_SHA = '767414f7b3aefe3c79551ad8deb915573e4dfbf2e907ae5e5ae917eff330759f';
  let root; let other; let regPool;
  let lines = [];
  const log = (l) => { lines.push(String(l)); };
  const rows = async (sql, params) => (await root.query(sql, params))[0];
  const count = async (sql, params) => Number((await rows(sql, params))[0].n);
  const READ = /^\s*(SELECT|SHOW)\b/i;
  const BASE = 'node scripts/tenants.js';
  // the three env names that hold the wired tenant's buckets; the line names each one a shell lacks (the verbs of the other two kinds print the same)
  const noEnv = (names) => `  ! WARNING: this shell has no ${names.join(', ')}, so the name cannot be compared with tenant 1's ${names.length === 1 ? 'bucket of that kind' : 'buckets of those kinds'} here — confirm by hand: it must be none of them`;
  const NO_ENV = noEnv(['DOC_BUCKET', 'GCS_BUCKET', 'COMMS_ARCHIVE_BUCKET']);
  const FULL_ENV = { DOC_BUCKET: 'lsg-yc-docs-one', GCS_BUCKET: 'uploads.one.example.test', COMMS_ARCHIVE_BUCKET: 'archive-one' };
  const HELD = (key) => `that name is the bucket this environment holds for tenant 1 (${key}) — one bucket has one holder and one kind`;
  const TAIL = ` --master ${MASTER}`;
  const envBefore = { database: process.env.database, DOC_BUCKET: process.env.DOC_BUCKET, MASTER_DATABASE: process.env.MASTER_DATABASE, MASTER_CREDENTIALS_KEY: process.env.MASTER_CREDENTIALS_KEY, TENANT_SLUG: process.env.TENANT_SLUG };

  /** `tenants` as scripts/ycMasterCreate.js made it before the column: today's statement less its three doc_bucket lines. */
  function tenantsBefore(m) {
    // the COMMENT of `id` as it was written then (tenancy R0 changed its words; the statement of that day is hashed below)
    if (master.ddl(m)[0][1].split(master.TENANT_ID_COMMENT).length !== 2) throw new Error('tenantsBefore: the id COMMENT is not there once');
    const now = master.ddl(m)[0][1].replace(master.TENANT_ID_COMMENT, master.TENANT_ID_COMMENT_BEFORE);
    const cut = (text, re) => { if ((text.match(re) || []).length !== 1) throw new Error(`tenantsBefore: ${re} is not there once`); return text.replace(re, ''); };
    // first what came AFTER the column (the uploads and comms-archive columns: tests/tenantStorageBuckets.mysql.test.js);
    // a CHECK is cut from the last one back, each with the comma before it
    let old = cut(now, /,\n {2}CONSTRAINT `chk_tenants_buckets_distinct` CHECK \([^\n]*/);
    for (const c of ['archive_bucket', 'uploads_bucket']) {
      old = cut(old, new RegExp(`\\n {2}\`${c}\` varchar\\(222\\)[^\\n]*`));
      old = cut(old, new RegExp(`\\n {2}UNIQUE KEY \`uq_tenants_${c}\` \\(\`${c}\`\\),`));
      old = cut(old, new RegExp(`,\\n {2}CONSTRAINT \`chk_tenants_${c}\` CHECK \\([^\\n]*`));
    }
    old = cut(old, /\n {2}`doc_bucket` varchar\(63\)[^\n]*/);
    old = cut(old, /\n {2}UNIQUE KEY `uq_tenants_doc_bucket` \(`doc_bucket`\),/);
    old = cut(old, /,\n {2}CONSTRAINT `chk_tenants_doc_bucket` CHECK \([^\n]*/);
    return old;
  }

  /** A connection that records what is sent; `before(sql, values)` runs ahead of a statement. */
  function wire(conn, { before = null } = {}) {
    const sent = [];
    return {
      sent,
      query: async (a, ...rest) => {
        const sql = typeof a === 'string' ? a : a.sql;
        sent.push(sql.trim());
        if (before) await before(sql.trim(), (typeof a === 'string' ? rest[0] : a.values) || []);
        return conn.query(a, ...rest);
      },
    };
  }

  /** The command line, as a person runs it: one verdict line, the last one. → { ok, last, sent, text } */
  async function run(argv, how = {}) {
    lines = [];
    const w = wire(root, how);
    const r = await cli.main([...argv, '--master', MASTER], { conn: w, log, env: { PLATFORM_APP_ZONE: ZONE, ...(how.env || {}) }, readStdin: async () => { throw new Error('stdin must not be read'); } });
    const verdicts = lines.filter((l) => /^\n(GO|NO-GO) — /.test(l));
    expect(verdicts).toHaveLength(1);
    expect(lines[lines.length - 1]).toBe(verdicts[0]);
    expect(r.ok).toBe(/^\nGO — /.test(verdicts[0]));
    return { ok: r.ok, last: verdicts[0].trim(), sent: w.sent, text: lines.join('\n') };
  }

  /** One of the two root-run scripts, through its run(): → { r, last, sent, text } */
  async function script(mod, opts, conn = root) {
    const out = [];
    const w = wire(conn);
    const r = await mod.run(w, { ...opts, log: (l) => out.push(String(l)) });
    const verdicts = out.filter((l) => /^\n(GO|NO-GO) — /.test(l));
    expect(verdicts).toHaveLength(1);
    expect(out[out.length - 1]).toBe(verdicts[0]);
    expect(r.ok).toBe(/^\nGO — /.test(verdicts[0]));
    return { r, last: verdicts[0].trim(), sent: w.sent, text: out.join('\n') };
  }

  const createTable = async (schema = MASTER) => (await rows(`SHOW CREATE TABLE \`${schema}\`.tenants`))[0]['Create Table'];
  const columns = async (schema = MASTER) => (await rows('SELECT column_name AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position', [schema, 'tenants'])).map((r) => r.c);
  const bucketOf = async (id) => (await rows(`SELECT doc_bucket FROM \`${MASTER}\`.tenants WHERE id = ?`, [id]))[0].doc_bucket;
  const ledgerRow = async (id, step) => (await rows(`SELECT status, detail FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = ? AND step = ?`, [id, step]))[0] || null;
  const refusedBy = async (sql, params) => { try { await root.query(sql, params); } catch (e) { return e.code; } return 'accepted'; };
  const provisionArgs = (slug, dbName, extra = []) => ['provision', '--slug', slug, '--db', dbName, '--app-host', `${slug}.platform.example.test`, '--timezone', 'America/Chicago', ...extra];
  const alerts = () => mockAlert.mock.calls.map(([, o]) => ({ kind: o.kind, severity: o.severity, context: o.context }));

  // the app's loader, reading through the SELECT-only account; made once, kept across the migration
  const L = { tenant: null, reg: null, sent: [] };
  function loader() {
    if (L.reg) return L;
    process.env.database = SRC;                                           // tenant 1's database, as the service's env names it
    process.env.DOC_BUCKET = ONES;
    delete process.env.MASTER_DATABASE; delete process.env.MASTER_CREDENTIALS_KEY; delete process.env.TENANT_SLUG;
    jest.resetModules();
    L.tenant = require('../lib/tenant');
    L.reg = require('../lib/tenantRegistry');
    L.reg._test({
      db: {
        getConnection: async () => {
          const c = await regPool.getConnection();
          return { query: (arg) => { L.sent.push(arg.sql); return c.query(arg); }, release: () => c.release(), destroy: () => c.destroy() };
        },
      },
    });
    return L;
  }

  beforeAll(async () => {
    root = await mysql.createConnection(server);
    other = await mysql.createConnection(server);
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
    await root.query('DROP USER IF EXISTS ?@?', [REG_USER, '%']);
    await root.query(`CREATE DATABASE \`${SRC}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    for (const t of ['hosts', 'app_settings']) {
      const create = DUMP.match(new RegExp(`CREATE TABLE \`${t}\` \\([\\s\\S]*?\\n\\) ENGINE=[^\\n]*;`));
      if (!create) throw new Error(`ref/database.sql has no ${t} table`);
      await root.query(create[0].replace(`CREATE TABLE \`${t}\``, `CREATE TABLE \`${SRC}\`.\`${t}\``));
    }
    await root.query(`INSERT INTO \`${SRC}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES (1, 'one.platform.example.test', 'app', 1, 'active')`);
    await root.query(`INSERT INTO \`${SRC}\`.\`app_settings\` (\`key\`, \`value\`) VALUES ('app_url', 'https://one.platform.example.test')`);
    // the registry as it was made before the column
    await root.query(`CREATE DATABASE \`${MASTER}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    await root.query(tenantsBefore(`\`${MASTER}\``));
    // its account: SELECT on the registry schema, spelt as THIS server reads a schema name in a GRANT
    const naming = await master.grantNaming(root);
    await root.query('CREATE USER ?@? IDENTIFIED BY ?', [REG_USER, '%', REG_PW]);
    await root.query(`GRANT SELECT ON ${master.grantDb(MASTER, naming.literal)}.* TO ?@?`, [REG_USER, '%']);
    regPool = mysql.createPool({ ...server, user: REG_USER, password: REG_PW, database: MASTER, connectionLimit: 2 });
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(envBefore)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (L.reg) L.reg._test({ stop: true, db: null });
    if (regPool) await regPool.end().catch(() => {});
    if (other) await other.end().catch(() => {});
    if (!root) return;
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``).catch(() => {});
    await root.query('DROP USER IF EXISTS ?@?', [REG_USER, '%']).catch(() => {});
    await root.end();
  });

  beforeEach(() => {
    mockAlert.mockReset();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  describe('a registry made before the column', () => {
    test('the stand-in IS the table the script made then (its statement, by hash), and holds no doc_bucket', async () => {
      expect(crypto.createHash('sha256').update(tenantsBefore('`m`')).digest('hex')).toBe(BEFORE_SHA);
      expect(await columns()).toEqual(master.BEFORE_DOC_BUCKET.columns);
      expect(await master.shapeFaults(root, MASTER, 'tenants', master.BEFORE_DOC_BUCKET.shape)).toEqual([]);
    });

    test('scripts/ycMasterCreate.js builds the rest of it and does NOT call the missing column drift: GO, the table left alone, the next command is the migration', async () => {
      const before = await createTable();
      const o = await script(master, { apply: true, masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(o.last).toMatch(new RegExp(`^GO — ${MASTER} is as this script made it \\(\\d+ statement\\(s\\) ran, end state verified\\) and has NO tenants\\.doc_bucket column and NO tenants\\.uploads_bucket / archive_bucket columns and NO tenant_migrations table yet\\. Next: node scripts/ycMasterDocBucket\\.js --database ${MASTER}, then: node scripts/ycMasterStorageBuckets\\.js --database ${MASTER}, then: node scripts/ycMasterMigrationsLedger\\.js --database ${MASTER}$`));
      expect(o.r).toMatchObject({ ok: true, pending: 0, owed: ['scripts/ycMasterDocBucket.js', 'scripts/ycMasterStorageBuckets.js', 'scripts/ycMasterMigrationsLedger.js'] });
      expect(o.text).toContain(`note: table ${MASTER}.tenants was made before its uploads_bucket and archive_bucket columns — not altered here; add them, after doc_bucket, with: node scripts/ycMasterStorageBuckets.js --database ${MASTER}`);
      expect(o.text).toContain(`note: table ${MASTER}.tenants was made before its doc_bucket column — not altered here; add it with: node scripts/ycMasterDocBucket.js --database ${MASTER}`);
      expect(o.sent.filter((s) => /^(ALTER|DROP)\b/i.test(s))).toEqual([]);
      expect(await createTable()).toBe(before);
      expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants`)).toBe(1);
      // the CHECK of the same state: never "complete", by reads only
      const c = await script(master, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(c.last).toBe(`GO — ${MASTER} is as this script made it (nothing to do) and has NO tenants.doc_bucket column and NO tenants.uploads_bucket / archive_bucket columns and NO tenant_migrations table yet. Next: node scripts/ycMasterDocBucket.js --database ${MASTER}, then: node scripts/ycMasterStorageBuckets.js --database ${MASTER}, then: node scripts/ycMasterMigrationsLedger.js --database ${MASTER}`);
      expect(c.sent.filter((s) => !READ.test(s))).toEqual([]);
      if (!(await ledger.run(root, { apply: true, masterDb: MASTER, log: () => {} })).ok) throw new Error('the ledger was not created');
    });

    test('the older table is held to the shape it was made with: one of its own keys gone is a NO-GO there, not a note', async () => {
      await root.query(`ALTER TABLE \`${MASTER}\`.tenants DROP INDEX uq_tenants_db_name`);
      try {
        const o = await script(master, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
        expect(o.last).toMatch(/^NO-GO — /);
        expect(o.text).toContain(`table ${MASTER}.tenants: index uq_tenants_db_name is missing — this script never alters a table`);
        // and the migration adds its column to the table that script made, not to one that has drifted from it
        const m = await script(mig, { apply: true, masterDb: MASTER });
        expect(m.last).toMatch(/^NO-GO — 1 problem\(s\) above; nothing was changed\./);
        expect(m.text).toContain(`✗ table ${MASTER}.tenants: index uq_tenants_db_name is missing — this script adds one column`);
        expect(m.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]);
        expect(await columns()).toEqual(master.BEFORE_DOC_BUCKET.columns);
      } finally { await root.query(`ALTER TABLE \`${MASTER}\`.tenants ADD UNIQUE KEY uq_tenants_db_name (db_name)`); }
      expect(await master.shapeFaults(root, MASTER, 'tenants', master.BEFORE_DOC_BUCKET.shape)).toEqual([]);
    });

    test('a `tenants` table that is neither that table nor today\'s is still a NO-GO there (a column of someone else\'s)', async () => {
      await root.query(`CREATE DATABASE \`${NONE}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
      await root.query(tenantsBefore(`\`${NONE}\``).replace('  `created_at` datetime', '  `plan` varchar(8) DEFAULT NULL,\n  `created_at` datetime'));
      const o = await script(master, { masterDb: NONE, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(o.last).toMatch(/^NO-GO — 1 problem\(s\) above; nothing was changed\./);
      expect(o.text).toContain(`table ${NONE}.tenants exists with other columns (id, slug, db_name, status, credential_ref, schema_version, plan, created_at, updated_at) — this script never alters a table`);
      const m = await script(mig, { apply: true, masterDb: NONE });
      expect(m.last).toBe(`NO-GO — 1 problem(s) above; nothing was changed. Fix them, then: node scripts/ycMasterDocBucket.js --database ${NONE}`);
      expect(m.text).toContain('exists with other columns (id, slug, db_name, status, credential_ref, schema_version, plan, created_at, updated_at) — this script adds one column');
      expect(m.sent.filter((s) => !READ.test(s))).toEqual([]);
      await root.query(`DROP DATABASE \`${NONE}\``);
    });

    test('provisioning goes on working without the column — and anything that names a bucket is refused, naming the migration', async () => {
      const plan = await run(provisionArgs('acme', A, ['--doc-bucket', ACME]));
      expect(plan.last).toMatch(/^NO-GO — step validate \(above\); nothing was changed\./);
      expect(plan.text).toContain(`✗ validate: the registry ${MASTER} has no tenants.doc_bucket column — add it first: node scripts/ycMasterDocBucket.js --database ${MASTER}`);
      expect(plan.sent.filter((s) => !READ.test(s))).toEqual([]);
      const applied = await run(provisionArgs('acme', A, ['--doc-bucket', ACME, '--i-know-second-row', '--apply']));
      expect(applied.ok).toBe(false);
      expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants`)).toBe(1);
      // without a bucket: the whole build, on the registry as production has it
      const built = await run(provisionArgs('acme', A, ['--i-know-second-row', '--apply']));
      expect(built.last).toMatch(/^GO — tenant 2 \(acme\) is provisioned, status provisioning \(6 step\(s\) ran, end state verified\)\./);
      expect(built.sent.filter((s) => /doc_bucket/.test(s) && /^(INSERT|UPDATE)/i.test(s))).toEqual([]);
      const st = await run(['status', 'acme']);
      expect(st.text).toContain('  document bucket: none — this registry has no doc_bucket column yet (node scripts/ycMasterDocBucket.js)');
      const set = await run(['set-doc-bucket', 'acme', '--doc-bucket', ACME, '--apply']);
      expect(set.last).toBe(`NO-GO — the registry ${MASTER} has no tenants.doc_bucket column — add it first: node scripts/ycMasterDocBucket.js --database ${MASTER}; nothing was changed. Next: ${BASE} status acme${TAIL}`);
      expect(set.sent.filter((s) => !READ.test(s))).toEqual([]);
      await root.query(`UPDATE \`${MASTER}\`.tenants SET status = 'active' WHERE id = 2`);   // see the header
    });

    test('the app\'s loader, through an account that holds SELECT on the registry and nothing else: it ASKS, is told no, never names the column — the load stands, no tenant has a bucket but 1 (its env), one warning', async () => {
      const [grants] = await regPool.query('SHOW GRANTS');
      expect(grants.map((g) => Object.values(g)[0].replace(/ TO .*$/, '')).sort()).toEqual([`GRANT SELECT ON ${master.grantDb(MASTER, (await master.grantNaming(root)).literal)}.*`, 'GRANT USAGE ON *.*']);
      const { tenant, reg, sent } = loader();
      expect(await reg.refresh()).toBe(true);
      expect(sent).toEqual([reg.SNAPSHOT_SQL, reg.HOSTS_SQL, reg.BUCKET_COLUMN_SQL, reg.TENANTS_SQL_NO_BUCKET, reg.CREDENTIALS_SQL, reg.COMMIT_SQL]);
      expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
      expect(tenant.record(tenant.byId(2))).toEqual({ dbName: A, status: 'active', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null, hosts: [] });
      expect(tenant.record(tenant.implicit()).docBucket).toBe(ONES);
      expect(alerts()).toEqual([{ kind: 'tenant_registry_no_doc_bucket_column', severity: 'warning', context: { code: 'doc_bucket_column_absent' } }]);
      // what the engine says to the read that DOES name the column, on this registry: the failure the question avoids
      await expect(regPool.query(reg.TENANTS_SQL)).rejects.toMatchObject({ code: 'ER_BAD_FIELD_ERROR' });
      expect(reg.TENANTS_SQL_NO_BUCKET).toBe(OLD_TENANTS_SQL);
    });
  });

  describe('scripts/ycMasterDocBucket.js', () => {
    test('no registry, or one without a `tenants` table: NO-GO naming scripts/ycMasterCreate.js; an account that cannot see the schema is told that, not "does not exist"; a bad name is refused unread', async () => {
      const none = await script(mig, { apply: true, masterDb: NONE });
      expect(none.last).toBe(`NO-GO — 1 problem(s) above; nothing was changed. Fix them, then: node scripts/ycMasterDocBucket.js --database ${NONE}`);
      expect(none.text).toContain(`✗ ${NONE}.tenants does not exist — create the registry first: node scripts/ycMasterCreate.js`);
      await root.query(`CREATE DATABASE \`${NONE}\``);
      const empty = await script(mig, { apply: true, masterDb: NONE });
      expect(empty.text).toContain(`✗ ${NONE}.tenants does not exist — create the registry first: node scripts/ycMasterCreate.js`);
      expect(empty.sent.filter((s) => !READ.test(s))).toEqual([]);
      const reg = await regPool.getConnection();
      try {
        const blind = await script(mig, { apply: true, masterDb: NONE }, reg);
        expect(blind.r.ok).toBe(false);
        expect(blind.text).toContain(`✗ this account cannot see ${NONE}: it holds no right on it and none on the whole server`);
        expect(blind.text).not.toContain('does not exist');
      } finally { reg.release(); }
      await root.query(`DROP DATABASE \`${NONE}\``);
      const bad = await script(mig, { apply: true, masterDb: 'Bad-Name' });
      expect(bad.text).toContain('✗ the schema name "Bad-Name" is not lower-case [a-z0-9_] (1-64)');
      expect(bad.sent).toEqual([]);
    });

    test('CHECK: says the one step, by SELECTs only, and changes nothing', async () => {
      const before = await createTable();
      const o = await script(mig, { masterDb: MASTER });
      expect(o.text.split('\n').slice(0, 2)).toEqual([
        `document bucket column — CHECK (read-only); registry schema ${MASTER}`,
        '  would: add column tenants.doc_bucket (varchar(63), NULL = no bucket), its unique key uq_tenants_doc_bucket and its CHECK chk_tenants_doc_bucket',
      ]);
      expect(o.last).toBe(`GO — 1 step(s) to run, nothing changed yet. Next: node scripts/ycMasterDocBucket.js --database ${MASTER} --apply`);
      expect(o.r).toEqual({ ok: true, applied: 0, pending: 1 });
      expect(o.sent.length).toBeGreaterThan(1);
      expect(o.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]);
      expect(await createTable()).toBe(before);
    });

    test('--apply while another run holds the registry\'s provisioning lock: refused, not queued, nothing changed', async () => {
      const before = await createTable();
      const [[held]] = await other.query('SELECT GET_LOCK(?, 0) AS got', [`yc_provision:${MASTER}`]);
      expect(Number(held.got)).toBe(1);
      try {
        const o = await script(mig, { apply: true, masterDb: MASTER });
        expect(o.last).toBe(`NO-GO — nothing was changed. Run again: node scripts/ycMasterDocBucket.js --database ${MASTER} --apply`);
        expect(o.text).toContain('✗ another run holds the provisioning lock of this registry');
        expect(o.sent.filter((s) => /^ALTER/i.test(s))).toEqual([]);
      } finally { await other.query('SELECT RELEASE_LOCK(?)', [`yc_provision:${MASTER}`]); }
      expect(await createTable()).toBe(before);
    });

    test('--apply while the table is in use by an open transaction: it gives up inside the loader\'s own statement limit, having changed NOTHING — and says so', async () => {
      const before = await createTable();
      await other.query('START TRANSACTION');
      await other.query(`SELECT COUNT(*) FROM \`${MASTER}\`.tenants`);
      const started = Date.now();
      let o;
      // bounded: were the script to wait longer than it says, the table is let go and the assertions below fail — the run never hangs
      const letGo = setTimeout(() => { other.query('ROLLBACK').catch(() => {}); }, 4500);
      try { o = await script(mig, { apply: true, masterDb: MASTER }); } finally { clearTimeout(letGo); await other.query('ROLLBACK'); }
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(2500);
      expect(took).toBeLessThan(require('../lib/tenantRegistry').QUERY_TIMEOUT_MS);
      expect(o.text).toContain('failed (ER_LOCK_WAIT_TIMEOUT) — the table was in use for more than 3 s');
      expect(o.last).toBe(`NO-GO — the statement failed and the table is as it was: nothing was changed. Run again: node scripts/ycMasterDocBucket.js --database ${MASTER} --apply`);
      expect(o.r).toEqual({ ok: false, applied: 0, pending: 1 });
      expect(o.sent.filter((s) => /lock_wait_timeout/.test(s))).toEqual(['SET SESSION lock_wait_timeout = 3']);
      expect(await createTable()).toBe(before);
      const [[free]] = await root.query('SELECT IS_FREE_LOCK(?) AS free', [`yc_provision:${MASTER}`]);
      expect(Number(free.free)).toBe(1);                                  // the lock was given back
    });

    test('--apply: ONE statement under the lock, after lock_wait_timeout is set — the column, its key and its CHECK; the rows untouched; a snapshot opened before it is refused by the engine once', async () => {
      const rowsBefore = await rows(`SELECT id, slug, db_name, status, credential_ref, schema_version, created_at FROM \`${MASTER}\`.tenants ORDER BY id`);
      await other.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');     // a registry load that has read nothing yet
      const o = await script(mig, { apply: true, masterDb: MASTER });
      // the registry is one made before the two columns that come after this one: the next command is their script
      expect(o.last).toBe(`GO — ${MASTER}.tenants.doc_bucket is complete (1 statement ran, end state verified). Next: node scripts/ycMasterStorageBuckets.js --database ${MASTER} (the uploads and comms-archive bucket columns)`);
      expect(o.r).toEqual({ ok: true, applied: 1, pending: 0 });
      const writes = o.sent.filter((s) => !/^SELECT\b/i.test(s) || /_LOCK\(/.test(s));
      expect(writes.map((s) => s.split('\n')[0])).toEqual(['SELECT GET_LOCK(?, 0) AS got', 'SET SESSION lock_wait_timeout = 3', `ALTER TABLE \`${MASTER}\`.\`tenants\``, 'SELECT RELEASE_LOCK(?)']);
      expect(writes[2]).toBe(mig.ddl(`\`${MASTER}\``));
      // that load's read of `tenants`: refused (the code the loader counts as transient), and fine in a new transaction
      await expect(other.query(`SELECT id FROM \`${MASTER}\`.tenants`)).rejects.toMatchObject({ code: 'ER_TABLE_DEF_CHANGED' });
      await other.query('ROLLBACK');
      expect((await other.query(`SELECT id FROM \`${MASTER}\`.tenants`))[0]).toHaveLength(2);
      expect(await columns()).toEqual(master.BEFORE_STORAGE_BUCKETS.columns);
      expect(await master.shapeFaults(root, MASTER, 'tenants', master.BEFORE_STORAGE_BUCKETS.shape)).toEqual([]);
      const [col] = await rows("SELECT column_type AS t, is_nullable AS n, column_default AS d, column_comment AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = 'tenants' AND column_name = 'doc_bucket'", [MASTER]);
      expect(col).toEqual({ t: 'varchar(63)', n: 'YES', d: null, c: master.DOC_BUCKET.commentFirst.replace(/''/g, "'") });   // the comment its filed record holds; scripts/ycMasterStorageBuckets.js writes today's
      expect(await rows(`SELECT id, slug, db_name, status, credential_ref, schema_version, created_at FROM \`${MASTER}\`.tenants ORDER BY id`)).toEqual(rowsBefore);
      expect(await rows(`SELECT id, doc_bucket FROM \`${MASTER}\`.tenants ORDER BY id`)).toEqual([{ id: 1, doc_bucket: null }, { id: 2, doc_bucket: null }]);
      expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_hosts`)).toBe(2);       // the tables that point at it still do
    });

    test('run again, CHECK or --apply: it says the column is ALREADY THERE and sends nothing but SELECTs', async () => {
      const before = await createTable();
      for (const apply of [false, true]) {
        const o = await script(mig, { apply, masterDb: MASTER });
        expect(o.text).toContain(`  = the column ${MASTER}.tenants.doc_bucket is ALREADY THERE, with its unique key and its CHECK`);
        expect(o.last).toBe(`GO — ${MASTER}.tenants.doc_bucket is complete (nothing to do). Next: node scripts/ycMasterStorageBuckets.js --database ${MASTER} (the uploads and comms-archive bucket columns)`);
        expect(o.r).toEqual({ ok: true, applied: 0, pending: 0 });
        expect(o.sent.filter((s) => !/^SELECT\b/i.test(s) || /_LOCK\(/.test(s))).toEqual([]);
      }
      expect(await createTable()).toBe(before);
    });

    test('the table it leaves, with the two statements filed since, IS the table a registry made today has: the two SHOW CREATE TABLE texts are the same; scripts/ycMasterCreate.js no longer says the column is owed (the migration ledger, a later table, still is)', async () => {
      const made = await script(master, { apply: true, masterDb: FRESH, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(made.last).toMatch(new RegExp(`^GO — ${FRESH} is complete \\(`));
      expect(await columns(FRESH)).toEqual(master.COLUMNS.tenants);
      // two more statements stand between a registry made then and one made today: the COMMENT of tenants.id
      // (tenancy R0, ref/migrations/2026-12-29_yc_master_tenant_id_comment.sql — scripts/ycMasterRenumber.js runs it)
      // and the uploads and comms-archive bucket columns (scripts/ycMasterStorageBuckets.js — its own twin is
      // tests/tenantStorageBuckets.mysql.test.js); the create script says so until the second has run
      expect(await createTable(MASTER)).not.toBe(await createTable(FRESH));
      await root.query(require('../scripts/ycMasterRenumber').commentSql(`\`${MASTER}\``));
      expect(await createTable(MASTER)).not.toBe(await createTable(FRESH));
      const owes = await script(master, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(owes.last).toBe(`GO — ${MASTER} is as this script made it (nothing to do) and has NO tenants.uploads_bucket / archive_bucket columns and NO tenant_migrations table yet. Next: node scripts/ycMasterStorageBuckets.js --database ${MASTER}, then: node scripts/ycMasterMigrationsLedger.js --database ${MASTER}`);
      expect(owes.text).toContain(`note: table ${MASTER}.tenants was made before its uploads_bucket and archive_bucket columns — not altered here; add them with: node scripts/ycMasterStorageBuckets.js --database ${MASTER}`);
      const later = await script(require('../scripts/ycMasterStorageBuckets'), { apply: true, masterDb: MASTER });
      expect(later.r).toEqual({ ok: true, applied: 1, pending: 0 });
      expect(await createTable(MASTER)).toBe(await createTable(FRESH));
      expect(await columns()).toEqual(master.COLUMNS.tenants);
      expect(await master.shapeFaults(root, MASTER, 'tenants')).toEqual([]);
      // and this script, asked again, now points at the registry's ordinary next command
      expect((await script(mig, { masterDb: MASTER })).last).toBe(`GO — ${MASTER}.tenants.doc_bucket is complete (nothing to do). Next: node scripts/tenants.js list --master ${MASTER}`);
      const o = await script(master, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(o.last).toBe(`GO — ${MASTER} is as this script made it (nothing to do) and has NO tenant_migrations table yet. Next: node scripts/ycMasterMigrationsLedger.js --database ${MASTER}`);
      expect(o.r.owed).toEqual(['scripts/ycMasterMigrationsLedger.js']);
      expect(o.text).not.toContain('doc_bucket');
    });

    test('the column there without its key, or without its CHECK (made by hand): a NO-GO to read, from both scripts — neither repairs it', async () => {
      await root.query(`ALTER TABLE \`${FRESH}\`.tenants DROP INDEX uq_tenants_doc_bucket`);
      let o = await script(mig, { apply: true, masterDb: FRESH });
      expect(o.last).toMatch(/^NO-GO — 1 problem\(s\) above; nothing was changed\./);
      expect(o.text).toContain(`✗ table ${FRESH}.tenants has the column doc_bucket, and: index uq_tenants_doc_bucket is missing — this script adds one column`);
      expect(o.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]);
      expect((await script(master, { masterDb: FRESH, sourceDb: SRC, slug: '4lsg', platformZone: ZONE })).text).toContain('index uq_tenants_doc_bucket is missing — this script never alters a table');
      await root.query(`ALTER TABLE \`${FRESH}\`.tenants ADD UNIQUE KEY uq_tenants_doc_bucket (doc_bucket), DROP CHECK chk_tenants_doc_bucket`);
      o = await script(mig, { apply: true, masterDb: FRESH });
      expect(o.text).toContain('has the column doc_bucket, and: CHECK chk_tenants_doc_bucket is missing');
      await root.query(`ALTER TABLE \`${FRESH}\`.tenants ADD CONSTRAINT chk_tenants_doc_bucket CHECK (regexp_like(doc_bucket, '^lsg-', 'c'))`);
      o = await script(mig, { apply: true, masterDb: FRESH });
      expect(o.text).toContain('has the column doc_bucket, and: CHECK chk_tenants_doc_bucket is another rule');
      await root.query(`DROP DATABASE \`${FRESH}\``);
    });

    test('a revision from before the column is not disturbed by it: the SELECT it sends runs as it did, as the registry account', async () => {
      const [got] = await regPool.query(OLD_TENANTS_SQL);
      expect(got).toEqual([{ id: 1, slug: '4lsg', db_name: SRC, status: 'active', credential_ref: null }, { id: 2, slug: 'acme', db_name: A, status: 'active', credential_ref: null }]);
    });
  });

  describe('what the engine itself refuses', () => {
    test('the CHECK takes exactly the names services/gcsDocumentProvider.js BUCKET_SHAPE takes — asked of the engine, name by name', async () => {
      const names = [
        'lsg-yc-docs-a', 'lsg-yc-docs-acme-7f3a', 'lsg-yc-docs-' + 'a'.repeat(51), 'lsg-yc-docs-0', 'lsg-yc-docs-a--b',
        'lsg-yc-docs-', 'lsg-yc-docs-a-', 'LSG-YC-DOCS-A', 'lsg-yc-docs-A', 'lsg-yc-docs-a_b', 'lsg-yc-docs-a.b', 'their-bucket', 'xlsg-yc-docs-a',
        'lsg-yc-docs-a ', ' lsg-yc-docs-a', 'lsg-yc-docs-a/b', '', 'lsg-yc-docs-é',
        // a line end closing the text: the engine's `$` matches before each of these, which is why the CHECK ends on \\z
        'lsg-yc-docs-a\n', 'lsg-yc-docs-a\r', 'lsg-yc-docs-a\r\n', 'lsg-yc-docs-a\u2028', 'lsg-yc-docs-a\u0085',
      ];
      const got = [];
      for (const n of names) {
        const code = await refusedBy(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = ? WHERE id = 2`, [n]);
        got.push([n, code === 'accepted']);
        if (code !== 'accepted') expect([n, code]).toEqual([n, 'ER_CHECK_CONSTRAINT_VIOLATED']);
      }
      expect(got).toEqual(names.map((n) => [n, BUCKET_SHAPE.test(n)]));
      expect(got.filter(([, ok]) => ok).map(([n]) => n)).toEqual(names.slice(0, 5));
      await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = NULL WHERE id = 2`);
    });

    test('no two tenants hold one name, whatever wrote it; NULL is held by as many as have none', async () => {
      await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = ? WHERE id = 2`, [SPARE]);
      expect(await refusedBy(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = ? WHERE id = 1`, [SPARE])).toBe('ER_DUP_ENTRY');
      expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status, doc_bucket) VALUES (9, 'nine', 'yc_nine', 'provisioning', ?)`, [SPARE])).toBe('ER_DUP_ENTRY');
      await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = NULL WHERE id = 2`);
      expect(await rows(`SELECT id, doc_bucket FROM \`${MASTER}\`.tenants ORDER BY id`)).toEqual([{ id: 1, doc_bucket: null }, { id: 2, doc_bucket: null }]);
    });
  });

  describe('provision --doc-bucket', () => {
    test('a name that is not the shape is refused before anything is read', async () => {
      const o = await run(provisionArgs('birch', B, ['--doc-bucket', 'their-bucket', '--apply']));
      expect(o.last).toMatch(/^NO-GO — 1 problem\(s\) in the request \(above\); nothing was changed\./);
      expect(o.text).toContain('✗ the document bucket name is not one the storage provider accepts');
      expect(o.sent).toEqual([]);
    });

    test('CHECK names the bucket in the plan; --apply writes it with the NEW row, in the registry step; the ledger says which', async () => {
      const plan = await run(provisionArgs('birch', B, ['--doc-bucket', BIRCH]));
      expect(plan.ok).toBe(true);
      expect(plan.text).toContain(`  would: insert tenant 3 (birch, ${B}, provisioning, document bucket ${BIRCH}) and 1 host row(s), pending`);
      expect(plan.sent.filter((s) => !READ.test(s))).toEqual([]);
      expect(plan.last).toMatch(new RegExp(` --doc-bucket ${BIRCH} .*--apply$`));   // the command handed back carries the option
      // a name is given and this shell has no DOC_BUCKET: the line set-doc-bucket prints, right under the header — and the verdict is what it was
      expect(lines.slice(0, 2)).toEqual([`provision — CHECK (read-only); registry schema ${MASTER}`, NO_ENV]);
      expect(plan.last).toBe(`GO — 6 step(s) to run, nothing changed yet. Next: ${BASE} provision --slug birch --db ${B} --app-host birch.platform.example.test --timezone America/Chicago --doc-bucket ${BIRCH}${TAIL} --apply`);
      for (const [env, extra, warned] of [[FULL_ENV, ['--doc-bucket', BIRCH], []], [{ ...FULL_ENV, DOC_BUCKET: ' ' }, ['--doc-bucket', BIRCH], [noEnv(['DOC_BUCKET'])]], [{ DOC_BUCKET: ONES }, ['--doc-bucket', BIRCH], [noEnv(['GCS_BUCKET', 'COMMS_ARCHIVE_BUCKET'])]], [{}, [], []]]) {
        await run(provisionArgs('birch', B, extra), { env });
        expect([env, extra, lines.filter((l) => /WARNING/.test(l))]).toEqual([env, extra, warned]);
      }
      // a name this shell's environment holds for the wired tenant — for ANY kind, as typed or lower-cased — is refused before anything is asked of the registry
      for (const [key, value] of [['DOC_BUCKET', BIRCH], ['GCS_BUCKET', BIRCH], ['COMMS_ARCHIVE_BUCKET', ` ${BIRCH} `], ['GCS_BUCKET', BIRCH.toUpperCase()]]) {
        for (const mode of [[], ['--apply']]) {
          const no = await run(provisionArgs('birch', B, ['--doc-bucket', BIRCH, ...mode]), { env: { ...FULL_ENV, [key]: value } });
          expect([key, value, no.last]).toEqual([key, value, `NO-GO — ${HELD(key)}. Nothing was changed. Next: ${BASE} list${TAIL}`]);
          expect(no.sent).toEqual([]);
          expect(lines.filter((l) => /WARNING/.test(l))).toEqual([]);
        }
      }
      expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants`)).toBe(2);
      const o = await run(provisionArgs('birch', B, ['--doc-bucket', BIRCH, '--apply']));
      expect(lines.slice(0, 2)).toEqual([`provision — APPLY; registry schema ${MASTER}`, NO_ENV]);
      expect(o.last).toMatch(/^GO — tenant 3 \(birch\) is provisioned, status provisioning \(6 step\(s\) ran, end state verified\)\./);
      expect(await bucketOf(3)).toBe(BIRCH);
      expect(o.sent.filter((s) => /^INSERT INTO `[a-z0-9_]+`\.`tenants`/.test(s))).toEqual([`INSERT INTO \`${MASTER}\`.\`tenants\` (id, slug, db_name, status, doc_bucket) VALUES (?, ?, ?, 'provisioning', ?)`]);
      const led = await ledgerRow(3, 'registry');
      expect(led.status).toBe('done');
      expect(led.detail).toMatchObject({ tenant_id: 3, hosts: 1, doc_bucket: BIRCH });
      expect((await run(['status', 'birch'])).text).toContain(`  document bucket: ${BIRCH}`);
      await root.query(`UPDATE \`${MASTER}\`.tenants SET status = 'active' WHERE id = 3`);   // see the header
    });

    test('run again with the same name: nothing to do; without the option: nothing to do, the name stays', async () => {
      for (const extra of [['--doc-bucket', BIRCH, '--apply'], ['--apply']]) {
        const o = await run(provisionArgs('birch', B, extra));
        expect(o.last).toMatch(/^GO — tenant 3 \(birch\) is provisioned, status active \(nothing to do\)\./);
        expect(o.sent.filter((s) => /^(INSERT|UPDATE)/i.test(s) && /`tenants`/.test(s))).toEqual([]);
      }
      expect(await bucketOf(3)).toBe(BIRCH);
    });

    test('a name another tenant holds is refused for a new tenant; an existing tenant\'s row is never changed by provision — it names the verb that does', async () => {
      const dup = await run(provisionArgs('cedar', db('c'), ['--doc-bucket', BIRCH, '--apply']));
      expect(dup.last).toMatch(/^NO-GO — step registry \(above\); nothing was changed\./);
      expect(dup.text).toContain(`✗ registry: the document bucket ${BIRCH} already belongs to tenant 3 — no two tenants share a bucket`);
      expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants`)).toBe(3);
      expect(await count('SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = ?', [db('c')])).toBe(0);
      const other2 = await run(provisionArgs('birch', B, ['--doc-bucket', SPARE, '--apply']));
      expect(other2.text).toContain(`✗ registry: tenant 3 (birch) exists with the document bucket ${BIRCH}, not ${SPARE} — this code never changes a row; a bucket is given to a tenant that exists with: node scripts/tenants.js set-doc-bucket birch --doc-bucket <name>`);
      const none = await run(provisionArgs('acme', A, ['--doc-bucket', ACME, '--apply']));
      expect(none.text).toContain(`✗ registry: tenant 2 (acme) exists without a document bucket, not ${ACME} — this code never changes a row`);
      expect([await bucketOf(2), await bucketOf(3)]).toEqual([null, BIRCH]);
    });
  });

  describe('set-doc-bucket', () => {
    const NOTHING = 'nothing was changed';

    test('refused, each with nothing written: an unknown slug, tenant 1, no name, a name with --clear, a name that is not the shape, a name another tenant holds', async () => {
      const cases = [
        [['set-doc-bucket', 'nobody', '--doc-bucket', ACME], `NO-GO — no tenant with the slug "nobody" in ${MASTER}. Next: ${BASE} list${TAIL}`],
        [['set-doc-bucket', '4lsg', '--doc-bucket', ACME, '--apply'], `NO-GO — tenant 1's document bucket is the service's DOC_BUCKET (its environment) — its registry row is not read for it; ${NOTHING}. Next: ${BASE} status 4lsg${TAIL}`],
        [['set-doc-bucket', '4lsg', '--clear', '--apply'], `NO-GO — tenant 1's document bucket is the service's DOC_BUCKET (its environment) — its registry row is not read for it; ${NOTHING}. Next: ${BASE} status 4lsg${TAIL}`],
        [['set-doc-bucket', 'acme', '--apply'], `NO-GO — no bucket name: give --doc-bucket <name>, or --clear to take the tenant's bucket away (never implied); ${NOTHING}. Next: ${BASE} status acme${TAIL}`],
        [['set-doc-bucket', 'acme', '--doc-bucket', ACME, '--clear', '--apply'], `NO-GO — --clear takes no name: give --doc-bucket <name> to set one, or --clear alone to take the bucket away; ${NOTHING}. Next: ${BASE} status acme${TAIL}`],
        [['set-doc-bucket', 'acme', '--doc-bucket', 'their-bucket', '--apply'], null],
        [['set-doc-bucket', 'acme', '--doc-bucket', BIRCH, '--apply'], `NO-GO — the document bucket ${BIRCH} already belongs to tenant 3 — no two tenants share a bucket; ${NOTHING}. Next: ${BASE} status acme${TAIL}`],
        [['set-doc-bucket', 'acme', 'birch', '--doc-bucket', ACME], 'NO-GO — set-doc-bucket takes one tenant slug. Nothing was changed.'],
      ];
      for (const [argv, want] of cases) {
        const o = await run(argv);
        if (want !== null) expect([argv.join(' '), o.last]).toEqual([argv.join(' '), want]);
        else expect(o.last).toMatch(/^NO-GO — the document bucket name is not one the storage provider accepts .*; nothing was changed\./);
        expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      }
      expect([await bucketOf(1), await bucketOf(2), await bucketOf(3)]).toEqual([null, null, BIRCH]);
      expect(await ledgerRow(2, 'doc_bucket')).toBeNull();
    });

    test('CHECK: says the one change, by SELECTs only (no lock taken), and writes nothing — not the row, not the ledger', async () => {
      const o = await run(['set-doc-bucket', 'acme', '--doc-bucket', ACME]);
      expect(lines.slice(0, -1)).toEqual([
        `set-doc-bucket — CHECK (read-only); tenant 2 (acme); registry schema ${MASTER}`,
        NO_ENV,
        `  would: set the document bucket of tenant 2 (acme) to ${ACME}`,
      ]);
      expect(o.last).toBe(`GO — 1 change to make, nothing changed yet. Next: ${BASE} set-doc-bucket acme --doc-bucket ${ACME} --apply${TAIL}`);
      // the line is about THIS shell: with a DOC_BUCKET here (set, not blank) it is not printed; a blank one is none
      for (const [value, warned] of [[ONES, false], ['  ', true], ['', true]]) {
        await run(['set-doc-bucket', 'acme', '--doc-bucket', ACME], { env: { ...FULL_ENV, DOC_BUCKET: value } });
        expect(lines.filter((l) => /WARNING/.test(l))).toEqual(warned ? [noEnv(['DOC_BUCKET'])] : []);
      }
      await run(['set-doc-bucket', 'acme', '--doc-bucket', ACME], { env: { DOC_BUCKET: ONES, GCS_BUCKET: '' } });
      expect(lines.filter((l) => /WARNING/.test(l))).toEqual([noEnv(['GCS_BUCKET', 'COMMS_ARCHIVE_BUCKET'])]);
      // a name this shell's environment holds for the wired tenant, for ANY of the three kinds (as typed, trimmed or lower-cased): refused, CHECK
      // and --apply alike, with nothing asked of the registry but the reads every verb starts with — the loader would refuse the row, so a GO here would leave the tenant with no bucket
      for (const [key, value] of [['DOC_BUCKET', ACME], ['GCS_BUCKET', ACME], ['COMMS_ARCHIVE_BUCKET', `  ${ACME} `], ['DOC_BUCKET', ACME.toUpperCase()]]) {
        for (const mode of [[], ['--apply']]) {
          const no = await run(['set-doc-bucket', 'acme', '--doc-bucket', ACME, ...mode], { env: { ...FULL_ENV, [key]: value } });
          expect([key, value, no.last]).toEqual([key, value, `NO-GO — ${HELD(key)}; nothing was changed. Next: ${BASE} status acme${TAIL}`]);
          expect(no.sent.filter((q) => !/^SELECT\b/i.test(q) || /_LOCK\(/.test(q))).toEqual([]);
          expect(lines.filter((l) => /WARNING/.test(l))).toEqual([]);
          expect(lines.filter((l) => /would|will/.test(l))).toEqual([]);
        }
      }
      // taking a name away compares nothing, whatever the shell holds
      expect((await run(['set-doc-bucket', 'birch', '--clear'], { env: { ...FULL_ENV, DOC_BUCKET: BIRCH } })).last).toMatch(/^GO — 1 change to make/);
      // taking a name away compares nothing: no such line (tenant 3 holds a name)
      await run(['set-doc-bucket', 'birch', '--clear']);
      expect(lines.filter((l) => /WARNING/.test(l))).toEqual([]);
      expect(o.sent.filter((s) => !/^SELECT\b/i.test(s) || /_LOCK\(/.test(s))).toEqual([]);
      expect(await bucketOf(2)).toBeNull();
      expect(await ledgerRow(2, 'doc_bucket')).toBeNull();
      expect((await run(['status', 'acme'])).text).not.toContain('step doc_bucket');
    });

    test('--apply while another run holds the registry\'s lock: refused, nothing written', async () => {
      await other.query('SELECT GET_LOCK(?, 0)', [`yc_provision:${MASTER}`]);
      try {
        const o = await run(['set-doc-bucket', 'acme', '--doc-bucket', ACME, '--apply']);
        expect(o.last).toBe(`NO-GO — another run holds the provisioning lock of this registry — wait for it, then run again; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
        expect(o.sent.filter((s) => /^(UPDATE|INSERT)/i.test(s))).toEqual([]);
      } finally { await other.query('SELECT RELEASE_LOCK(?)', [`yc_provision:${MASTER}`]); }
      expect(await bucketOf(2)).toBeNull();
    });

    test('the row changed between the check and the write (another operator gave the tenant a name): nothing is written over it', async () => {
      const o = await run(['set-doc-bucket', 'acme', '--doc-bucket', ACME, '--apply'], {
        before: async (sql) => { if (/^UPDATE `[a-z0-9_]+`\.`tenants` SET doc_bucket/.test(sql)) await other.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = ? WHERE id = 2`, [SPARE]); },
      });
      expect(o.last).toBe(`NO-GO — not written (ROW_CHANGED): the row's document bucket changed while this ran; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
      expect(await bucketOf(2)).toBe(SPARE);
      expect(await ledgerRow(2, 'doc_bucket')).toMatchObject({ status: 'failed', detail: { code: 'ROW_CHANGED' } });
      await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = NULL WHERE id = 2`);
    });

    test('another operator wrote the SAME name between the check and the write: this run wrote nothing and does not say it did', async () => {
      const o = await run(['set-doc-bucket', 'acme', '--doc-bucket', ACME, '--apply'], {
        before: async (sql) => { if (/^UPDATE `[a-z0-9_]+`\.`tenants` SET doc_bucket/.test(sql)) await other.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = ? WHERE id = 2`, [ACME]); },
      });
      expect(o.last).toBe(`NO-GO — not written (ROW_CHANGED): the row's document bucket changed while this ran; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
      expect(await ledgerRow(2, 'doc_bucket')).toMatchObject({ status: 'failed', detail: { code: 'ROW_CHANGED' } });
      await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = NULL WHERE id = 2`);
    });

    test('the name was taken between the check and the write: the UNIQUE key holds, and the answer says who', async () => {
      await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = NULL WHERE id = 3`);
      const o = await run(['set-doc-bucket', 'acme', '--doc-bucket', BIRCH, '--apply'], {
        before: async (sql) => { if (/^UPDATE `[a-z0-9_]+`\.`tenants` SET doc_bucket/.test(sql)) await other.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = ? WHERE id = 3`, [BIRCH]); },
      });
      expect(o.last).toBe(`NO-GO — not written (ER_DUP_ENTRY): another tenant took the document bucket ${BIRCH} while this ran; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
      expect([await bucketOf(2), await bucketOf(3)]).toEqual([null, BIRCH]);
      expect(await ledgerRow(2, 'doc_bucket')).toMatchObject({ status: 'failed', detail: { code: 'ER_DUP_ENTRY' } });
    });

    test('--apply: under the lock, lock_wait_timeout first, ONE row written only while it holds what the check read, read back, recorded; status shows the name and the record', async () => {
      const o = await run(['set-doc-bucket', 'acme', '--doc-bucket', ACME, '--apply']);
      expect(o.last).toBe(`GO — tenant 2 (acme) has the document bucket ${ACME} (written and read back). Next: ${BASE} status acme${TAIL}`);
      expect(o.text).toContain(`  ✓ the document bucket is ${ACME} (written and read back)`);
      expect(o.text).toContain('  tenant 2 (acme) is active — the service reads the row at its next registry load, within about a minute on every instance');
      const writes = o.sent.filter((s) => !/^SELECT\b/i.test(s) || /_LOCK\(/.test(s)).map((s) => s.split('\n')[0]);
      expect(writes).toEqual([
        'SELECT GET_LOCK(?, 0) AS got', 'SET SESSION lock_wait_timeout = 5',
        `INSERT INTO \`${MASTER}\`.\`tenant_provisioning_steps\` (tenant_id, step, status, started_at, finished_at, detail)`,
        `UPDATE \`${MASTER}\`.\`tenants\` SET doc_bucket = ? WHERE id = ? AND doc_bucket <=> ?`,
        `INSERT INTO \`${MASTER}\`.\`tenant_provisioning_steps\` (tenant_id, step, status, started_at, finished_at, detail)`,
        'SELECT RELEASE_LOCK(?)',
      ]);
      expect(await rows(`SELECT id, doc_bucket FROM \`${MASTER}\`.tenants ORDER BY id`)).toEqual([{ id: 1, doc_bucket: null }, { id: 2, doc_bucket: ACME }, { id: 3, doc_bucket: BIRCH }]);
      expect(await ledgerRow(2, 'doc_bucket')).toMatchObject({ status: 'done', detail: { bucket: ACME, cleared: false } });
      const st = await run(['status', 'acme']);
      expect(st.text).toContain(`  document bucket: ${ACME}`);
      expect(st.text).toContain('  step doc_bucket: done');
      // a record, not a step of the build: nothing waits on it, and a tenant without one shows no line
      expect((await prov.status(root, { slug: 'acme', masterDb: MASTER })).steps.map((s) => s.name)).not.toContain('doc_bucket');
      expect((await run(['status', 'birch'])).text).not.toContain('step doc_bucket');
      expect((await run(['status', '4lsg'])).text).toContain("  document bucket: the service's DOC_BUCKET (tenant 1's row is not read for it)");
    });

    test('run again: nothing to do, nothing sent but SELECTs', async () => {
      for (const extra of [[], ['--apply']]) {
        const o = await run(['set-doc-bucket', 'acme', '--doc-bucket', ACME, ...extra]);
        expect(o.last).toBe(`GO — tenant 2 (acme) has the document bucket ${ACME} (nothing to do). Next: ${BASE} status acme${TAIL}`);
        expect(o.text).toContain(`  = the document bucket is ${ACME} already`);
        expect(o.sent.filter((s) => !/^SELECT\b/i.test(s) || /_LOCK\(/.test(s))).toEqual([]);
      }
    });

    test('one name is never swapped for another in one step', async () => {
      const o = await run(['set-doc-bucket', 'acme', '--doc-bucket', SPARE, '--apply']);
      expect(o.last).toBe(`NO-GO — tenant 2 (acme) holds the document bucket ${ACME}: a bucket is never swapped for another in one step — its documents stay where they are. Clear it first (--clear), then set the new name; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      expect(await bucketOf(2)).toBe(ACME);
    });

    test('--clear: CHECK says what is taken away and writes nothing; --apply clears it; again is nothing to do; a new name can then be set', async () => {
      const plan = await run(['set-doc-bucket', 'acme', '--clear']);
      expect(plan.last).toBe(`GO — 1 change to make, nothing changed yet. Next: ${BASE} set-doc-bucket acme --clear --apply${TAIL}`);
      expect(plan.text).toContain(`  would: CLEAR the document bucket of tenant 2 (acme), now ${ACME} — the bucket and what is in it are not touched; the tenant (active) has no document bucket until a name is set again`);
      expect(await bucketOf(2)).toBe(ACME);
      const o = await run(['set-doc-bucket', 'acme', '--clear', '--apply']);
      expect(o.last).toBe(`GO — tenant 2 (acme) has no document bucket (written and read back). Next: ${BASE} status acme${TAIL}`);
      expect(await bucketOf(2)).toBeNull();
      expect(await ledgerRow(2, 'doc_bucket')).toEqual({ status: 'done', detail: { cleared: true } });     // the name it had is gone from the record too
      const again = await run(['set-doc-bucket', 'acme', '--clear', '--apply']);
      expect(again.last).toBe(`GO — tenant 2 (acme) has no document bucket (nothing to do). Next: ${BASE} status acme${TAIL}`);
      expect(again.sent.filter((s) => !/^SELECT\b/i.test(s) || /_LOCK\(/.test(s))).toEqual([]);
      expect((await run(['status', 'acme'])).text).toContain('  document bucket: none');
      expect((await run(['set-doc-bucket', 'acme', '--doc-bucket', ACME, '--apply'])).ok).toBe(true);
      expect(await bucketOf(2)).toBe(ACME);
    });

    test('a tenant whose ledger says abandoned is not given a bucket', async () => {
      await root.query(`INSERT INTO \`${MASTER}\`.tenant_provisioning_steps (tenant_id, step, status) VALUES (3, 'abandoned', 'done')`);
      try {
        await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = NULL WHERE id = 3`);
        const o = await run(['set-doc-bucket', 'birch', '--doc-bucket', BIRCH, '--apply']);
        expect(o.last).toBe(`NO-GO — tenant 3 was abandoned (its ledger says so); ${NOTHING}. Next: ${BASE} status birch${TAIL}`);
        expect(await bucketOf(3)).toBeNull();
        // …but a name it still holds can be taken away, so that the name is free for another tenant
        await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = ? WHERE id = 3`, [BIRCH]);
        const check = await run(['set-doc-bucket', 'birch', '--clear']);
        expect(check.last).toBe(`GO — 1 change to make, nothing changed yet. Next: ${BASE} set-doc-bucket birch --clear --apply${TAIL}`);
        expect(await bucketOf(3)).toBe(BIRCH);
        const cleared = await run(['set-doc-bucket', 'birch', '--clear', '--apply']);
        expect(cleared.last).toBe(`GO — tenant 3 (birch) has no document bucket (written and read back). Next: ${BASE} status birch${TAIL}`);
        expect(await bucketOf(3)).toBeNull();
        expect((await run(['set-doc-bucket', 'birch', '--doc-bucket', BIRCH, '--apply'])).last).toMatch(/^NO-GO — tenant 3 was abandoned/);
        expect(await bucketOf(3)).toBeNull();
      } finally {
        await root.query(`DELETE FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 3 AND step = 'abandoned'`);
        await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = ? WHERE id = 3`, [BIRCH]);
      }
    });
  });

  describe('what the app is handed', () => {
    test('the SAME loader that started on the registry without the column now reads it — no restart: each tenant\'s record carries its name, tenant 1 its env name, and no further alert', async () => {
      const { tenant, reg, sent } = loader();
      sent.length = 0;
      expect(await reg.refresh()).toBe(true);
      expect(sent).toEqual([reg.SNAPSHOT_SQL, reg.HOSTS_SQL, reg.BUCKET_COLUMN_SQL, reg.STORAGE_COLUMNS_SQL, reg.TENANTS_SQL_STORAGE, reg.CREDENTIALS_SQL, reg.COMMIT_SQL]);
      expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
      expect(tenant.record(tenant.byId(2))).toEqual({ dbName: A, status: 'active', credentialRef: null, docBucket: ACME, uploadsBucket: null, archiveBucket: null, hosts: [] });
      expect(tenant.record(tenant.byId(3)).docBucket).toBe(BIRCH);
      expect(tenant.record(tenant.implicit()).docBucket).toBe(ONES);
      expect(alerts()).toEqual([]);
      // through lib/tenantDb.js, as a reader will ask: the tenant the call is for, then that tenant's record
      const tenantDb = require('../lib/tenantDb');
      const t = tenant.run(tenant.byId(3), () => tenantDb.tenantFor({}, 'docBucket.twin', { strict: true }));
      expect(t).toBe(tenant.byId(3));
      expect(tenant.record(t).docBucket).toBe(BIRCH);
    });

    test('tenant 1\'s row is not read for it: a name written there by hand changes nothing', async () => {
      const { tenant, reg } = loader();
      await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = ? WHERE id = 1`, [SPARE]);
      try {
        expect(await reg.refresh()).toBe(true);
        expect(tenant.record(tenant.implicit()).docBucket).toBe(ONES);
        expect(alerts()).toEqual([]);
      } finally { await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = NULL WHERE id = 1`); }
    });

    test('a cleared name is null at the next load; a name the engine would refuse (its CHECK switched off here) costs that tenant its bucket and nothing else — one error alert', async () => {
      const { tenant, reg } = loader();
      await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = NULL WHERE id = 2`);
      await root.query(`ALTER TABLE \`${MASTER}\`.tenants ALTER CHECK chk_tenants_doc_bucket NOT ENFORCED`);
      await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = 'Their-Bucket' WHERE id = 3`);
      expect(await reg.refresh()).toBe(true);
      expect(await reg.refresh()).toBe(true);
      expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
      expect([tenant.record(tenant.byId(2)).docBucket, tenant.record(tenant.byId(3)).docBucket]).toEqual([null, null]);
      expect(alerts()).toEqual([{ kind: 'tenant_registry_bad_doc_bucket', severity: 'error', context: { code: 'bad_doc_bucket', tenant_id: 3 } }]);
      // and the scripts say the table is no longer the one they made
      expect((await script(mig, { masterDb: MASTER })).text).toContain('CHECK chk_tenants_doc_bucket is not enforced');
    });
  });
});
