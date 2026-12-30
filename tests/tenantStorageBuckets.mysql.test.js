// tests/tenantStorageBuckets.mysql.test.js
//
/**
 * `tenants.uploads_bucket` and `tenants.archive_bucket` on a REAL MySQL, as
 * one story: a registry made BEFORE the two columns (the state production is
 * in) → what the scripts and the app's loader do with it →
 * scripts/ycMasterStorageBuckets.js adds them → the engine's own refusals →
 * the `set-uploads-bucket` and `set-archive-bucket` verbs → what the loader
 * hands the app.
 *
 * ── GATED ON YC_TEN_STORAGEBUCKETS_MYSQL_URL — SKIPPED OTHERWISE ───────────
 *   YC_TEN_STORAGEBUCKETS_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_storagebuckets_master_test \
 *     npx jest tests/tenantStorageBuckets.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * 3306, a database ending in _test): on a dev machine 127.0.0.1:3306 is
 * production. Scratch server: MySQL 8.4, root, named time zones loaded. No
 * server global is changed (partial_revokes is READ, to spell one GRANT).
 *
 * Created and dropped by the suite, all named from the URL's database
 * (`<p>_master_test` → prefix `<p>`): the registry schema (the URL's), whose
 * `tenants` table is today's statement less the lines of the two columns —
 * a hash pins that text to the statement scripts/ycMasterCreate.js ran before
 * them; `<p>_src_test` (the wired tenant's stand-in); `<p>_fresh_test` (a
 * registry made today, to compare); `<p>_none_test` (registries that are not
 * ready); `<p>_a_test`, `<p>_b_test` (tenants built by the real provision());
 * and ONE account, `<p>_reg`, granted SELECT on the registry schema alone —
 * the loader reads through it, as the service's registry account does.
 * NOT built by the real code: the two tenants are turned `active` by one
 * UPDATE (activate() needs MySQL accounts and a cipher —
 * tests/tenantProvisioning.mysql.test.js); some tests write a row by hand to
 * put the registry in a state no verb leaves it in, and one switches a CHECK
 * off.
 *
 * The tests run in order and share state. Host names are made-up
 * `.example.test` names; bucket names are made up.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_STORAGEBUCKETS_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_STORAGEBUCKETS_MYSQL_URL) {
  console.warn(`[tenantStorageBuckets.mysql] YC_TEN_STORAGEBUCKETS_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...args) => mockAlert(...args) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }), codeOf: jest.requireActual('../lib/platformDb').codeOf }));
// the wired tenant's own pools are never built here (their env would dial the developer's proxy)
jest.mock('../startup/db', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });

jest.setTimeout(240000);

gated('a tenant\'s uploads and comms-archive buckets on the registry, on a real engine', () => {
  const mysql = require('mysql2/promise');
  const master = require('../scripts/ycMasterCreate');
  const ledger = require('../scripts/ycMasterProvisioningLedger');
  const mig = require('../scripts/ycMasterStorageBuckets');
  const docMig = require('../scripts/ycMasterDocBucket');
  const prov = require('../services/platform/provisionTenant');
  const cli = require('../scripts/tenants');
  const { rules } = require('../lib/tenant');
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
  const DOCS_A = 'lsg-yc-docs-acme-7f3a';                                  // tenant 2's document bucket, from the start
  const DOCS_ONE = 'lsg-yc-docs-one'; const UP_ONE = 'uploads.one.example.test'; const AR_ONE = 'one-comms-archive';   // the wired tenant's, by env
  const SPARE = 'spare-bucket-01';
  // sha256 of the `tenants` statement scripts/ycMasterCreate.js ran before the two columns (ddl('`m`')[0][1] at aff3567)
  const BEFORE_SHA = 'e843e7032e23d44aa97baec90638563c765fb0864da59bdc16d59c766e738d74';
  // the read a revision from before the two columns sends, typed out: it must go on working
  const OLD_TENANTS_SQL = 'SELECT id, slug, db_name, status, credential_ref, doc_bucket FROM tenants ORDER BY id';
  const KINDS = [
    { kind: 'uploads', verb: 'set-uploads-bucket', flag: '--uploads-bucket', col: 'uploads_bucket', noun: 'uploads bucket', env: 'GCS_BUCKET', field: 'uploadsBucket', getter: 'uploadsBucketFor', stays: 'the files in it stay where they are', mine: 'uploads.acme.example.test', birch: 'uploads.birch.example.test', otherCol: 'archive_bucket', otherNoun: 'comms-archive bucket' },
    { kind: 'archive', verb: 'set-archive-bucket', flag: '--archive-bucket', col: 'archive_bucket', noun: 'comms-archive bucket', env: 'COMMS_ARCHIVE_BUCKET', field: 'archiveBucket', getter: 'archiveBucketFor', stays: 'the recordings and mail in it stay where they are', mine: 'acme-comms-archive', birch: 'birch-comms-archive', otherCol: 'uploads_bucket', otherNoun: 'uploads bucket' },
  ];
  let root; let other; let regPool;
  let lines = [];
  const log = (l) => { lines.push(String(l)); };
  const rows = async (sql, params) => (await root.query(sql, params))[0];
  const count = async (sql, params) => Number((await rows(sql, params))[0].n);
  const READ = /^\s*(SELECT|SHOW)\b/i;
  const BASE = 'node scripts/tenants.js';
  const TAIL = ` --master ${MASTER}`;
  const NOTHING = 'nothing was changed';
  const NO_ENV = '  ! WARNING: this shell has no DOC_BUCKET, GCS_BUCKET, COMMS_ARCHIVE_BUCKET, so the name cannot be compared with tenant 1\'s buckets of those kinds here — confirm by hand: it must be none of them';
  const WIRED_ENV = { DOC_BUCKET: DOCS_ONE, GCS_BUCKET: UP_ONE, COMMS_ARCHIVE_BUCKET: AR_ONE };
  const ENV_KEYS = ['database', 'DOC_BUCKET', 'GCS_BUCKET', 'COMMS_ARCHIVE_BUCKET', 'MASTER_DATABASE', 'MASTER_CREDENTIALS_KEY', 'TENANT_SLUG'];
  const envBefore = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

  /** `tenants` as scripts/ycMasterCreate.js made it before the two columns: today's statement less their seven lines. */
  function tenantsBefore(m) {
    const cut = (text, re) => { if ((text.match(re) || []).length !== 1) throw new Error(`tenantsBefore: ${re} is not there once`); return text.replace(re, ''); };
    // a CHECK is cut from the last one back, each with the comma before it
    let old = cut(master.ddl(m)[0][1], /,\n {2}CONSTRAINT `chk_tenants_buckets_distinct` CHECK \([^\n]*/);
    for (const c of ['archive_bucket', 'uploads_bucket']) {
      old = cut(old, new RegExp(`\\n {2}\`${c}\` varchar\\(222\\)[^\\n]*`));
      old = cut(old, new RegExp(`\\n {2}UNIQUE KEY \`uq_tenants_${c}\` \\(\`${c}\`\\),`));
      old = cut(old, new RegExp(`,\\n {2}CONSTRAINT \`chk_tenants_${c}\` CHECK \\([^\\n]*`));
    }
    // … and doc_bucket said "tenant 1" then (the comment scripts/ycMasterDocBucket.js wrote, and writes)
    if (old.split(`COMMENT '${master.DOC_BUCKET.comment}'`).length !== 2) throw new Error('tenantsBefore: the doc_bucket comment is not there once');
    return old.replace(`COMMENT '${master.DOC_BUCKET.comment}'`, `COMMENT '${master.DOC_BUCKET.commentFirst}'`);
  }
  const docComment = async (schema = MASTER) => (await rows("SELECT column_comment AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = 'tenants' AND column_name = 'doc_bucket'", [schema]))[0].c;
  const COMMENT_NOW = master.DOC_BUCKET.comment.replace(/''/g, "'");
  const COMMENT_FIRST = master.DOC_BUCKET.commentFirst.replace(/''/g, "'");
  const setDocComment = (schema, sqlText) => root.query(`ALTER TABLE \`${schema}\`.tenants MODIFY COLUMN doc_bucket varchar(63) DEFAULT NULL COMMENT '${sqlText}'`);
  /** … and before doc_bucket too (a registry scripts/ycMasterDocBucket.js has not run on). */
  function tenantsBeforeDoc(m) {
    const cut = (text, re) => { if ((text.match(re) || []).length !== 1) throw new Error(`tenantsBeforeDoc: ${re} is not there once`); return text.replace(re, ''); };
    let old = cut(tenantsBefore(m), /\n {2}`doc_bucket` varchar\(63\)[^\n]*/);
    old = cut(old, /\n {2}UNIQUE KEY `uq_tenants_doc_bucket` \(`doc_bucket`\),/);
    return cut(old, /,\n {2}CONSTRAINT `chk_tenants_doc_bucket` CHECK \([^\n]*/);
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

  /** One of the root-run scripts, through its run(): → { r, last, sent, text } */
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
  const cell = async (id, col) => (await rows(`SELECT \`${col}\` AS v FROM \`${MASTER}\`.tenants WHERE id = ?`, [id]))[0].v;
  const bucketsOf = async (id) => { const [r] = await rows(`SELECT doc_bucket, uploads_bucket, archive_bucket FROM \`${MASTER}\`.tenants WHERE id = ?`, [id]); return [r.doc_bucket, r.uploads_bucket, r.archive_bucket]; };
  const put = (id, col, v) => root.query(`UPDATE \`${MASTER}\`.tenants SET \`${col}\` = ? WHERE id = ?`, [v, id]);
  const ledgerRow = async (id, step) => (await rows(`SELECT status, detail FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = ? AND step = ?`, [id, step]))[0] || null;
  const refusedBy = async (sql, params) => { try { await root.query(sql, params); } catch (e) { return e.code; } return 'accepted'; };
  const provisionArgs = (slug, dbName, extra = []) => ['provision', '--slug', slug, '--db', dbName, '--app-host', `${slug}.platform.example.test`, '--timezone', 'America/Chicago', ...extra];
  const alerts = () => mockAlert.mock.calls.map(([, o]) => ({ kind: o.kind, severity: o.severity, group_key: o.group_key, context: o.context }));
  const writesOf = (sent) => sent.filter((s) => !/^SELECT\b/i.test(s) || /_LOCK\(/.test(s));

  // the app's loader, reading through the SELECT-only account; made once, kept across the migration
  const L = { tenant: null, reg: null, tenantDb: null, sent: [] };
  function loader() {
    if (L.reg) return L;
    process.env.database = SRC;                                           // the wired tenant's database, as the service's env names it
    Object.assign(process.env, WIRED_ENV);
    delete process.env.MASTER_DATABASE; delete process.env.MASTER_CREDENTIALS_KEY; delete process.env.TENANT_SLUG;
    jest.resetModules();
    L.tenant = require('../lib/tenant');
    L.reg = require('../lib/tenantRegistry');
    L.tenantDb = require('../lib/tenantDb');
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
  const record = (id) => { const { tenant } = loader(); const r = tenant.record(tenant.byId(id)); return [r.docBucket, r.uploadsBucket, r.archiveBucket]; };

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
    // the registry as it was made before the two columns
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

  describe('a registry made before the two columns', () => {
    test('the stand-in IS the table the script made then (its statement, by hash): doc_bucket, and neither of the two', async () => {
      expect(crypto.createHash('sha256').update(tenantsBefore('`m`')).digest('hex')).toBe(BEFORE_SHA);
      expect(await columns()).toEqual(master.BEFORE_STORAGE_BUCKETS.columns);
      expect(await master.shapeFaults(root, MASTER, 'tenants', master.BEFORE_STORAGE_BUCKETS.shape)).toEqual([]);
      expect(await docComment()).toBe(COMMENT_FIRST);
      expect(COMMENT_FIRST).toMatch(/For tenant 1 the column is NOT read/);
    });

    test('scripts/ycMasterCreate.js builds the rest of it and does NOT call the missing columns drift: GO, the table left alone, the next command is the migration', async () => {
      const before = await createTable();
      const o = await script(master, { apply: true, masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(o.last).toMatch(new RegExp(`^GO — ${MASTER} is as this script made it \\(\\d+ statement\\(s\\) ran, end state verified\\) and has NO tenants\\.uploads_bucket / archive_bucket columns and NO tenant_migrations table yet\\. Next: node scripts/ycMasterStorageBuckets\\.js --database ${MASTER}, then: node scripts/ycMasterMigrationsLedger\\.js --database ${MASTER}$`));
      expect(o.r).toMatchObject({ ok: true, pending: 0, owed: ['scripts/ycMasterStorageBuckets.js', 'scripts/ycMasterMigrationsLedger.js'] });
      expect(o.text).toContain(`note: table ${MASTER}.tenants was made before its uploads_bucket and archive_bucket columns — not altered here; add them with: node scripts/ycMasterStorageBuckets.js --database ${MASTER}`);
      expect(o.sent.filter((s) => /^(ALTER|DROP)\b/i.test(s))).toEqual([]);
      expect(await createTable()).toBe(before);
      expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants`)).toBe(1);
      // the CHECK of the same state: never "complete", by reads only
      const c = await script(master, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(c.last).toBe(`GO — ${MASTER} is as this script made it (nothing to do) and has NO tenants.uploads_bucket / archive_bucket columns and NO tenant_migrations table yet. Next: node scripts/ycMasterStorageBuckets.js --database ${MASTER}, then: node scripts/ycMasterMigrationsLedger.js --database ${MASTER}`);
      expect(c.sent.filter((s) => !READ.test(s))).toEqual([]);
      if (!(await ledger.run(root, { apply: true, masterDb: MASTER, log: () => {} })).ok) throw new Error('the ledger was not created');
    });

    test('the older table is held to the shape it was made with: one of its own keys gone is a NO-GO, from both scripts, not a note', async () => {
      await root.query(`ALTER TABLE \`${MASTER}\`.tenants DROP INDEX uq_tenants_doc_bucket`);
      try {
        const o = await script(master, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
        expect(o.last).toMatch(/^NO-GO — /);
        expect(o.text).toContain(`table ${MASTER}.tenants: index uq_tenants_doc_bucket is missing — this script never alters a table`);
        const m = await script(mig, { apply: true, masterDb: MASTER });
        expect(m.last).toBe(`NO-GO — 1 problem(s) above; nothing was changed. Fix them, then: node scripts/ycMasterStorageBuckets.js --database ${MASTER}`);
        expect(m.text).toContain(`✗ table ${MASTER}.tenants: index uq_tenants_doc_bucket is missing — this script adds two columns to the table scripts/ycMasterCreate.js made, and alters nothing else`);
        expect(m.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]);
        expect(await columns()).toEqual(master.BEFORE_STORAGE_BUCKETS.columns);
      } finally { await root.query(`ALTER TABLE \`${MASTER}\`.tenants ADD UNIQUE KEY uq_tenants_doc_bucket (doc_bucket)`); }
      expect(await master.shapeFaults(root, MASTER, 'tenants', master.BEFORE_STORAGE_BUCKETS.shape)).toEqual([]);
    });

    test('provisioning goes on working without the columns, a document bucket included — and each of the two verbs is refused, naming the migration', async () => {
      const built = await run(provisionArgs('acme', A, ['--doc-bucket', DOCS_A, '--i-know-second-row', '--apply']), { env: WIRED_ENV });
      expect(built.last).toMatch(/^GO — tenant 2 \(acme\) is provisioned, status provisioning \(6 step\(s\) ran, end state verified\)\./);
      expect(built.sent.filter((s) => /uploads_bucket|archive_bucket/.test(s) && /^(INSERT|UPDATE)/i.test(s))).toEqual([]);
      expect((await run(provisionArgs('birch', B, ['--apply']))).last).toMatch(/^GO — tenant 3 \(birch\) is provisioned/);
      await root.query(`UPDATE \`${MASTER}\`.tenants SET status = 'active' WHERE id IN (2, 3)`);   // see the header
      const st = await run(['status', 'acme']);
      expect(st.text).toContain(`  document bucket: ${DOCS_A}`);
      expect(st.text).toContain('  uploads bucket: none — this registry has no uploads_bucket / archive_bucket columns yet (node scripts/ycMasterStorageBuckets.js)');
      expect(st.text).toContain('  comms-archive bucket: none — this registry has no uploads_bucket / archive_bucket columns yet (node scripts/ycMasterStorageBuckets.js)');
      expect(await prov.status(root, { slug: 'acme', masterDb: MASTER })).toMatchObject({ docBucket: DOCS_A, docBucketColumn: true, uploadsBucket: null, archiveBucket: null, storageBucketColumns: false });
      for (const k of KINDS) {
        for (const args of [[k.flag, k.mine, '--apply'], ['--clear', '--apply']]) {
          const set = await run([k.verb, 'acme', ...args], { env: WIRED_ENV });
          expect(set.last).toBe(`NO-GO — the registry ${MASTER} has no tenants.uploads_bucket / archive_bucket columns — add them first: node scripts/ycMasterStorageBuckets.js --database ${MASTER}; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
          expect(set.sent.filter((s) => !READ.test(s))).toEqual([]);
        }
      }
      // ONE of the two columns there (made by hand — the script adds both or neither): neither verb writes, its own column's included,
      // and a --clear that would have nothing to do is not a GO either; status, the loader and the overview read neither
      const whole = await createTable();
      for (const lone of KINDS) {
        await root.query(`ALTER TABLE \`${MASTER}\`.tenants ADD COLUMN \`${lone.col}\` varchar(222) DEFAULT NULL AFTER doc_bucket`);
        for (const k of KINDS) {
          for (const args of [[k.flag, k.mine], [k.flag, k.mine, '--apply'], ['--clear'], ['--clear', '--apply']]) {
            const set = await run([k.verb, 'acme', ...args], { env: WIRED_ENV });
            expect([lone.col, k.verb, args.join(' '), set.last]).toEqual([lone.col, k.verb, args.join(' '), `NO-GO — the registry ${MASTER} has no tenants.uploads_bucket / archive_bucket columns — add them first: node scripts/ycMasterStorageBuckets.js --database ${MASTER}; ${NOTHING}. Next: ${BASE} status acme${TAIL}`]);
            expect(set.sent.filter((s) => !READ.test(s))).toEqual([]);
          }
        }
        expect(await cell(2, lone.col)).toBeNull();
        expect(await prov.status(root, { slug: 'acme', masterDb: MASTER })).toMatchObject({ uploadsBucket: null, archiveBucket: null, storageBucketColumns: false });
        await root.query(`ALTER TABLE \`${MASTER}\`.tenants DROP COLUMN \`${lone.col}\``);
      }
      expect(await createTable()).toBe(whole);
      // the document bucket's verb is not held up by the two columns that are not there yet
      const doc = await run(['set-doc-bucket', 'acme', '--doc-bucket', DOCS_A], { env: WIRED_ENV });
      expect(doc.last).toBe(`GO — tenant 2 (acme) has the document bucket ${DOCS_A} (nothing to do). Next: ${BASE} status acme${TAIL}`);
    });

    test('the app\'s loader, through an account that holds SELECT on the registry and nothing else: it ASKS, is told no, never names the two columns — the load stands, the document buckets are read, no tenant has either of the two but the wired one (its env), one warning', async () => {
      const { tenant, reg, sent } = loader();
      expect(await reg.refresh()).toBe(true);
      expect(await reg.refresh()).toBe(true);
      expect(sent.slice(0, 7)).toEqual([reg.SNAPSHOT_SQL, reg.HOSTS_SQL, reg.BUCKET_COLUMN_SQL, reg.STORAGE_COLUMNS_SQL, reg.TENANTS_SQL, reg.CREDENTIALS_SQL, reg.COMMIT_SQL]);
      expect(sent).toHaveLength(14);
      expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
      expect(tenant.record(tenant.byId(2))).toEqual({ dbName: A, status: 'active', credentialRef: null, docBucket: DOCS_A, uploadsBucket: null, archiveBucket: null, hosts: [] });
      expect(record(3)).toEqual([null, null, null]);
      expect(record(1)).toEqual([DOCS_ONE, UP_ONE, AR_ONE]);
      expect(alerts()).toEqual([{ kind: 'tenant_registry_no_bucket_column', severity: 'warning', group_key: 'tenant_registry_no_bucket_column:uploads_bucket+archive_bucket', context: { code: 'storage_bucket_columns_absent', columns: ['uploads_bucket', 'archive_bucket'] } }]);
      // what the engine says to the read that DOES name the columns, on this registry: the failure the question avoids
      await expect(regPool.query(reg.TENANTS_SQL_STORAGE)).rejects.toMatchObject({ code: 'ER_BAD_FIELD_ERROR' });
      expect(reg.TENANTS_SQL).toBe(OLD_TENANTS_SQL);
    });
  });

  describe('scripts/ycMasterStorageBuckets.js', () => {
    const RERUN = (d) => `node scripts/ycMasterStorageBuckets.js --database ${d}`;
    const WHAT = 'add columns tenants.uploads_bucket and tenants.archive_bucket (varchar(222), NULL = no bucket), their unique keys, their CHECKs and the CHECK chk_tenants_buckets_distinct, and write the COMMENT of tenants.doc_bucket as it reads now';
    const UNKNOWN = (d) => `✗ column ${d}.tenants.doc_bucket carries a COMMENT this script does not know — not overwriting it`;

    test('no registry, or one without a `tenants` table: NO-GO naming scripts/ycMasterCreate.js; an account that cannot see the schema is told that, not "does not exist"; a bad name is refused unread', async () => {
      const none = await script(mig, { apply: true, masterDb: NONE });
      expect(none.last).toBe(`NO-GO — 1 problem(s) above; nothing was changed. Fix them, then: ${RERUN(NONE)}`);
      expect(none.text).toContain(`✗ ${NONE}.tenants does not exist — create the registry first: node scripts/ycMasterCreate.js`);
      await root.query(`CREATE DATABASE \`${NONE}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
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
      const bad = await script(mig, { apply: true, masterDb: 'Bad-Name' });
      expect(bad.text).toContain('✗ the schema name "Bad-Name" is not lower-case [a-z0-9_] (1-64)');
      expect(bad.sent).toEqual([]);
    });

    test('a registry still WITHOUT doc_bucket: NO-GO naming the script that comes first — nothing is added out of order; once that has run, this one has its one step', async () => {
      await root.query(tenantsBeforeDoc(`\`${NONE}\``));
      expect(await columns(NONE)).toEqual(master.BEFORE_DOC_BUCKET.columns);
      const before = await createTable(NONE);
      const o = await script(mig, { apply: true, masterDb: NONE });
      expect(o.last).toBe(`NO-GO — 1 problem(s) above; nothing was changed. Fix them, then: ${RERUN(NONE)}`);
      expect(o.text).toContain(`✗ table ${NONE}.tenants has no doc_bucket column yet, and the two columns are added after it — run first: node scripts/ycMasterDocBucket.js --database ${NONE} --apply`);
      expect(o.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]);
      expect(await createTable(NONE)).toBe(before);
      const doc = await script(docMig, { apply: true, masterDb: NONE });
      expect(doc.last).toBe(`GO — ${NONE}.tenants.doc_bucket is complete (1 statement ran, end state verified). Next: ${RERUN(NONE)} (the uploads and comms-archive bucket columns)`);
      expect((await script(mig, { masterDb: NONE })).r).toEqual({ ok: true, applied: 0, pending: 1 });
    });

    test('a doc_bucket COMMENT that is neither the first one nor today\'s (someone rewrote it): NO-GO, CHECK and --apply — it is not overwritten, and nothing is added', async () => {
      expect(await docComment(NONE)).toBe(COMMENT_FIRST);                  // scripts/ycMasterDocBucket.js still writes the comment its filed record holds
      await setDocComment(NONE, 'The bucket. Ask Dana before you touch it');
      const before = await createTable(NONE);
      for (const apply of [false, true]) {
        const o = await script(mig, { apply, masterDb: NONE });
        expect(o.last).toBe(`NO-GO — 1 problem(s) above; nothing was changed. Fix them, then: ${RERUN(NONE)}`);
        expect(o.text).toContain(UNKNOWN(NONE));
        expect(o.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]);
      }
      expect(await createTable(NONE)).toBe(before);
      // today's comment on a table still without the columns (a registry a later copy of that script made) is the other state it knows
      await setDocComment(NONE, master.DOC_BUCKET.comment);
      expect((await script(mig, { masterDb: NONE })).r).toEqual({ ok: true, applied: 0, pending: 1 });
      await setDocComment(NONE, master.DOC_BUCKET.commentFirst);
      expect((await script(mig, { masterDb: NONE })).r).toEqual({ ok: true, applied: 0, pending: 1 });
    });

    test('a `tenants` table that is neither the table before the columns nor today\'s (a column of someone else\'s; ONE of the two columns): NO-GO to read, nothing altered', async () => {
      await root.query(`ALTER TABLE \`${NONE}\`.tenants ADD COLUMN plan varchar(8) DEFAULT NULL AFTER doc_bucket`);
      let o = await script(mig, { apply: true, masterDb: NONE });
      expect(o.last).toBe(`NO-GO — 1 problem(s) above; nothing was changed. Fix them, then: ${RERUN(NONE)}`);
      expect(o.text).toContain(`✗ table ${NONE}.tenants exists with other columns (id, slug, db_name, status, credential_ref, schema_version, doc_bucket, plan, created_at, updated_at) — this script adds two columns to the table scripts/ycMasterCreate.js made, and alters nothing else`);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      await root.query(`ALTER TABLE \`${NONE}\`.tenants DROP COLUMN plan, ADD COLUMN uploads_bucket varchar(222) DEFAULT NULL AFTER doc_bucket`);
      o = await script(mig, { apply: true, masterDb: NONE });
      expect(o.text).toContain(`✗ table ${NONE}.tenants exists with other columns (id, slug, db_name, status, credential_ref, schema_version, doc_bucket, uploads_bucket, created_at, updated_at) — this script adds two columns`);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      await root.query(`DROP DATABASE \`${NONE}\``);
    });

    test('CHECK: says the one step, by SELECTs only, and changes nothing', async () => {
      const before = await createTable();
      const o = await script(mig, { masterDb: MASTER });
      expect(o.text.split('\n').slice(0, 2)).toEqual([`uploads and comms-archive bucket columns — CHECK (read-only); registry schema ${MASTER}`, `  would: ${WHAT}`]);
      expect(o.last).toBe(`GO — 1 step(s) to run, nothing changed yet. Next: ${RERUN(MASTER)} --apply`);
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
        expect(o.last).toBe(`NO-GO — nothing was changed. Run again: ${RERUN(MASTER)} --apply`);
        expect(o.text).toContain('✗ another run holds the provisioning lock of this registry');
        expect(o.r).toEqual({ ok: false, applied: 0, pending: 1 });
        expect(o.sent.filter((s) => /^ALTER/i.test(s))).toEqual([]);
      } finally { await other.query('SELECT RELEASE_LOCK(?)', [`yc_provision:${MASTER}`]); }
      expect(await createTable()).toBe(before);
    });

    test.each([['tenants', 'the table itself'], ['tenant_hosts', 'a table that points at it']])('--apply while %s (%s) is in use by an open transaction: it gives up inside the loader\'s own statement limit, having changed NOTHING — and says so; the lock is given back', async (table) => {
      const before = await createTable();
      await other.query('START TRANSACTION');
      await other.query(`SELECT COUNT(*) FROM \`${MASTER}\`.\`${table}\``);
      const started = Date.now();
      let o;
      // bounded: were the script to wait longer than it says, the table is let go and the assertions below fail — the run never hangs
      const letGo = setTimeout(() => { other.query('ROLLBACK').catch(() => {}); }, 4500);
      try { o = await script(mig, { apply: true, masterDb: MASTER }); } finally { clearTimeout(letGo); await other.query('ROLLBACK'); }
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(2500);
      expect(took).toBeLessThan(require('../lib/tenantRegistry').QUERY_TIMEOUT_MS);
      expect(o.text).toContain(`✗ ${WHAT}: failed (ER_LOCK_WAIT_TIMEOUT) — the table was in use for more than 3 s`);
      expect(o.last).toBe(`NO-GO — the statement failed and the table is as it was: nothing was changed. Run again: ${RERUN(MASTER)} --apply`);
      expect(o.r).toEqual({ ok: false, applied: 0, pending: 1 });
      expect(o.sent.filter((s) => /lock_wait_timeout/.test(s))).toEqual(['SET SESSION lock_wait_timeout = 3']);
      expect(await createTable()).toBe(before);
      const [[free]] = await root.query('SELECT IS_FREE_LOCK(?) AS free', [`yc_provision:${MASTER}`]);
      expect(Number(free.free)).toBe(1);
    });

    test('--apply never takes the engine\'s word for it: a statement that reports success and added nothing is a NO-GO — the table is read again', async () => {
      const before = await createTable();
      // a connection on which the ALTER "succeeds" without running
      const deaf = { query: async (a, ...rest) => (/^ALTER TABLE/.test(typeof a === 'string' ? a : a.sql) ? [{ affectedRows: 0 }, undefined] : root.query(a, ...rest)) };
      const o = await script(mig, { apply: true, masterDb: MASTER }, deaf);
      expect(o.text).toContain(`  ✓ ${WHAT}`);
      expect(o.last).toBe(`NO-GO — the end state is not what was written. Run again: ${RERUN(MASTER)} --apply`);
      expect(o.r).toEqual({ ok: false, applied: 1, pending: 1 });
      expect(await createTable()).toBe(before);
      const [[free]] = await root.query('SELECT IS_FREE_LOCK(?) AS free', [`yc_provision:${MASTER}`]);
      expect(Number(free.free)).toBe(1);
    });

    test('--apply, run again after the failed runs: ONE statement under the lock, after lock_wait_timeout is set — both columns, their keys and the three CHECKs; the rows untouched; a snapshot opened before it is refused by the engine once', async () => {
      const KEEP = 'id, slug, db_name, status, credential_ref, schema_version, doc_bucket, created_at';
      const rowsBefore = await rows(`SELECT ${KEEP} FROM \`${MASTER}\`.tenants ORDER BY id`);
      expect(rowsBefore.map((r) => r.doc_bucket)).toEqual([null, DOCS_A, null]);
      await other.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');     // a registry load that has read nothing yet
      const o = await script(mig, { apply: true, masterDb: MASTER });
      expect(o.text).toContain(`  ✓ ${WHAT}`);
      expect(o.last).toBe(`GO — ${MASTER}.tenants.uploads_bucket and ${MASTER}.tenants.archive_bucket are complete (1 statement ran, end state verified). Next: node scripts/tenants.js list --master ${MASTER}`);
      expect(o.r).toEqual({ ok: true, applied: 1, pending: 0 });
      const writes = writesOf(o.sent);
      expect(writes.map((s) => s.split('\n')[0])).toEqual(['SELECT GET_LOCK(?, 0) AS got', 'SET SESSION lock_wait_timeout = 3', `ALTER TABLE \`${MASTER}\`.\`tenants\``, 'SELECT RELEASE_LOCK(?)']);
      expect(writes[2]).toBe(mig.ddl(`\`${MASTER}\``));
      // that load's read of `tenants`: refused (the code the loader counts as transient), and fine in a new transaction
      await expect(other.query(`SELECT id FROM \`${MASTER}\`.tenants`)).rejects.toMatchObject({ code: 'ER_TABLE_DEF_CHANGED' });
      await other.query('ROLLBACK');
      expect((await other.query(`SELECT id FROM \`${MASTER}\`.tenants`))[0]).toHaveLength(3);
      expect(await columns()).toEqual(master.COLUMNS.tenants);
      expect(await master.shapeFaults(root, MASTER, 'tenants')).toEqual([]);
      const cols = await rows("SELECT column_name AS c, column_type AS t, is_nullable AS n, column_default AS d, column_comment AS k FROM information_schema.columns WHERE table_schema = ? AND table_name = 'tenants' AND column_name IN ('uploads_bucket', 'archive_bucket') ORDER BY ordinal_position", [MASTER]);
      expect(cols).toEqual(master.STORAGE_BUCKETS.columns.map((c) => ({ c: c.column, t: 'varchar(222)', n: 'YES', d: null, k: c.comment.replace(/''/g, "'") })));
      expect(await rows(`SELECT ${KEEP} FROM \`${MASTER}\`.tenants ORDER BY id`)).toEqual(rowsBefore);
      // the same statement wrote doc_bucket's comment as it reads now; the column is otherwise what it was (shapeFaults above, the rows here)
      expect(await docComment()).toBe(COMMENT_NOW);
      expect(COMMENT_NOW).toMatch(/For the environment-wired tenant the column is NOT read/);
      expect(await rows(`SELECT id, uploads_bucket, archive_bucket FROM \`${MASTER}\`.tenants ORDER BY id`)).toEqual([1, 2, 3].map((id) => ({ id, uploads_bucket: null, archive_bucket: null })));
      expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_hosts`)).toBe(3);       // the tables that point at it still do
      expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_provisioning_steps`)).toBeGreaterThan(6);
    });

    test('run again, CHECK or --apply: it says the columns are ALREADY THERE and sends nothing but SELECTs', async () => {
      const before = await createTable();
      for (const apply of [false, true]) {
        const o = await script(mig, { apply, masterDb: MASTER });
        expect(o.text).toContain(`  = the columns ${MASTER}.tenants.uploads_bucket and ${MASTER}.tenants.archive_bucket are ALREADY THERE, with their unique keys and the three CHECKs, and tenants.doc_bucket's COMMENT reads as it should`);
        expect(o.last).toBe(`GO — ${MASTER}.tenants.uploads_bucket and ${MASTER}.tenants.archive_bucket are complete (nothing to do). Next: node scripts/tenants.js list --master ${MASTER}`);
        expect(o.r).toEqual({ ok: true, applied: 0, pending: 0 });
        expect(writesOf(o.sent)).toEqual([]);
      }
      expect(await createTable()).toBe(before);
    });

    test('the table it leaves IS the table a registry made today has: the two SHOW CREATE TABLE texts are the same; neither script says the columns are owed any more', async () => {
      const made = await script(master, { apply: true, masterDb: FRESH, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(made.last).toMatch(new RegExp(`^GO — ${FRESH} is complete \\(`));
      expect(await columns(FRESH)).toEqual(master.COLUMNS.tenants);
      expect(await createTable(MASTER)).toBe(await createTable(FRESH));
      const o = await script(master, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(o.last).toBe(`GO — ${MASTER} is as this script made it (nothing to do) and has NO tenant_migrations table yet. Next: node scripts/ycMasterMigrationsLedger.js --database ${MASTER}`);
      expect(o.r.owed).toEqual(['scripts/ycMasterMigrationsLedger.js']);
      expect(o.text).not.toMatch(/uploads_bucket|archive_bucket/);
      expect((await script(docMig, { masterDb: MASTER })).last).toBe(`GO — ${MASTER}.tenants.doc_bucket is complete (nothing to do). Next: node scripts/tenants.js list --master ${MASTER}`);
      // a registry made today has nothing for this script to do
      expect((await script(mig, { apply: true, masterDb: FRESH })).r).toEqual({ ok: true, applied: 0, pending: 0 });
    });

    test('the two columns there and doc_bucket still carrying its FIRST comment: the comment alone is owed — one statement, that line and nothing else; a comment it does not know is left', async () => {
      const whole = await createTable(FRESH);
      await setDocComment(FRESH, master.DOC_BUCKET.commentFirst);
      expect(await createTable(FRESH)).not.toBe(whole);
      const WHAT_COMMENT = 'write the COMMENT of tenants.doc_bucket as it reads now (the two columns are there already)';
      const plan = await script(mig, { masterDb: FRESH });
      expect(plan.text.split('\n')[1]).toBe(`  would: ${WHAT_COMMENT}`);
      expect(plan.last).toBe(`GO — 1 step(s) to run, nothing changed yet. Next: ${RERUN(FRESH)} --apply`);
      expect(plan.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]);
      expect(await docComment(FRESH)).toBe(COMMENT_FIRST);
      const o = await script(mig, { apply: true, masterDb: FRESH });
      expect(o.text).toContain(`  ✓ ${WHAT_COMMENT}`);
      expect(o.last).toBe(`GO — ${FRESH}.tenants.uploads_bucket and ${FRESH}.tenants.archive_bucket are complete (1 statement ran, end state verified). Next: node scripts/tenants.js list --master ${FRESH}`);
      const writes = writesOf(o.sent);
      expect(writes.map((s) => s.split('\n')[0])).toEqual(['SELECT GET_LOCK(?, 0) AS got', 'SET SESSION lock_wait_timeout = 3', `ALTER TABLE \`${FRESH}\`.\`tenants\``, 'SELECT RELEASE_LOCK(?)']);
      expect(writes[2]).toBe(mig.commentDdl(`\`${FRESH}\``));
      expect(writes[2].split('\n')).toHaveLength(2);
      expect(await createTable(FRESH)).toBe(whole);
      expect((await script(mig, { apply: true, masterDb: FRESH })).r).toEqual({ ok: true, applied: 0, pending: 0 });
      // someone else's words: not overwritten
      await setDocComment(FRESH, 'Ours. Do not rename');
      for (const apply of [false, true]) {
        const no = await script(mig, { apply, masterDb: FRESH });
        expect(no.last).toBe(`NO-GO — 1 problem(s) above; nothing was changed. Fix them, then: ${RERUN(FRESH)}`);
        expect(no.text).toContain(UNKNOWN(FRESH));
        expect(no.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]);
      }
      expect(await docComment(FRESH)).toBe('Ours. Do not rename');
      await setDocComment(FRESH, master.DOC_BUCKET.comment);
      expect(await createTable(FRESH)).toBe(whole);
    });

    test('the columns there without a key or a CHECK, or with another rule (made by hand): a NO-GO to read, from both scripts — neither repairs it', async () => {
      const said = async () => { const o = await script(mig, { apply: true, masterDb: FRESH }); expect(o.last).toMatch(/^NO-GO — 1 problem\(s\) above; nothing was changed\./); expect(o.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]); return o.text; };
      const HAS = `✗ table ${FRESH}.tenants has the columns uploads_bucket and archive_bucket, and: `;
      await root.query(`ALTER TABLE \`${FRESH}\`.tenants DROP INDEX uq_tenants_archive_bucket`);
      expect(await said()).toContain(`${HAS}index uq_tenants_archive_bucket is missing — this script adds two columns`);
      expect((await script(master, { masterDb: FRESH, sourceDb: SRC, slug: '4lsg', platformZone: ZONE })).text).toContain('index uq_tenants_archive_bucket is missing — this script never alters a table');
      await root.query(`ALTER TABLE \`${FRESH}\`.tenants ADD UNIQUE KEY uq_tenants_archive_bucket (archive_bucket), DROP CHECK chk_tenants_uploads_bucket`);
      expect(await said()).toContain(`${HAS}CHECK chk_tenants_uploads_bucket is missing`);
      await root.query(`ALTER TABLE \`${FRESH}\`.tenants ADD CONSTRAINT chk_tenants_uploads_bucket CHECK (regexp_like(uploads_bucket, '^[a-z]', 'c'))`);
      expect(await said()).toContain(`${HAS}CHECK chk_tenants_uploads_bucket is another rule`);
      await root.query(`ALTER TABLE \`${FRESH}\`.tenants DROP CHECK chk_tenants_uploads_bucket, ADD CONSTRAINT chk_tenants_uploads_bucket CHECK (regexp_like(uploads_bucket, '${master.STORAGE_BUCKET_CHECK}', 'c')), DROP CHECK chk_tenants_buckets_distinct`);
      expect(await said()).toContain(`${HAS}CHECK chk_tenants_buckets_distinct is missing`);
      await root.query(`ALTER TABLE \`${FRESH}\`.tenants ADD CONSTRAINT chk_tenants_buckets_distinct CHECK ((doc_bucket <> uploads_bucket) and (doc_bucket <> archive_bucket))`);
      expect(await said()).toContain(`${HAS}CHECK chk_tenants_buckets_distinct is another rule`);
      await root.query(`ALTER TABLE \`${FRESH}\`.tenants DROP CHECK chk_tenants_buckets_distinct, ADD CONSTRAINT chk_tenants_buckets_distinct CHECK (${master.STORAGE_BUCKETS.distinct.sql}) NOT ENFORCED`);
      expect(await said()).toContain(`${HAS}CHECK chk_tenants_buckets_distinct is not enforced`);
      await root.query(`DROP DATABASE \`${FRESH}\``);
    });

    test('a revision from before the columns is not disturbed by them: the SELECT it sends runs as it did, as the registry account', async () => {
      const [got] = await regPool.query(OLD_TENANTS_SQL);
      expect(got).toEqual([
        { id: 1, slug: '4lsg', db_name: SRC, status: 'active', credential_ref: null, doc_bucket: null },
        { id: 2, slug: 'acme', db_name: A, status: 'active', credential_ref: null, doc_bucket: DOCS_A },
        { id: 3, slug: 'birch', db_name: B, status: 'active', credential_ref: null, doc_bucket: null },
      ]);
    });
  });

  describe('what the engine itself refuses', () => {
    const NAMES = [
      'abc', 'a-b', 'a_b', 'a--b', '0ab', 'a'.repeat(63), 'uploads.acme.example.test', 'a.b', '1.2.3', '1.2.3.4.5', '1.2.3.a', 'g00g', 'lsg-yc-docs-x1',
      `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(30)}`,
      '', 'a', 'ab', 'a'.repeat(64), `a.${'b'.repeat(64)}`, 'Abc', 'abC', 'a b', ' abc', 'abc ', 'a/b', 'abé', 'gs://abc',
      '-ab', 'ab-', '_ab', 'ab_', '.ab', 'ab.', 'a..b', 'a.-b', 'a-.b', 'goog', 'goog-x', 'google', '1.2.3.4', '192.168.5.4',
      // a line end closing the text: the engine's `$` matches before each of these, which is why the CHECK ends on \\z
      'abc\n', 'abc\r', 'abc\r\n', 'abc\u2028', 'abc\u0085', '1.2.3.4\n',
    ];

    test.each(KINDS.map((k) => [k.col]))('the CHECK on %s takes exactly the names lib/tenant.js BUCKET_NAME_RE takes — asked of the engine, name by name', async (col) => {
      const got = [];
      for (const n of NAMES) {
        expect(n.length).toBeLessThanOrEqual(222);                        // past the column's length the session's sql_mode decides, not the CHECK: the verbs judge a name before it is sent
        const code = await refusedBy(`UPDATE \`${MASTER}\`.tenants SET \`${col}\` = ? WHERE id = 3`, [n]);
        got.push([n, code === 'accepted']);
        if (code !== 'accepted') expect([n, code]).toEqual([n, 'ER_CHECK_CONSTRAINT_VIOLATED']);
        else expect(await cell(3, col)).toBe(n);
      }
      expect(got).toEqual(NAMES.map((n) => [n, rules.isBucketName(n)]));
      expect(got.filter(([, ok]) => ok).map(([n]) => n)).toEqual(NAMES.slice(0, 14));
      await put(3, col, null);
    });

    test.each(KINDS.map((k) => [k.col]))('%s: no two tenants hold one name, whatever wrote it; NULL is held by as many as have none', async (col) => {
      await put(2, col, SPARE);
      expect(await refusedBy(`UPDATE \`${MASTER}\`.tenants SET \`${col}\` = ? WHERE id = 3`, [SPARE])).toBe('ER_DUP_ENTRY');
      expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status, \`${col}\`) VALUES (9, 'nine', 'yc_nine', 'provisioning', ?)`, [SPARE])).toBe('ER_DUP_ENTRY');
      await put(2, col, null);
      expect(await rows(`SELECT id, \`${col}\` AS v FROM \`${MASTER}\`.tenants ORDER BY id`)).toEqual([1, 2, 3].map((id) => ({ id, v: null })));
    });

    test('one ROW never names one bucket twice: each of the three pairs is refused, whatever wrote it; fewer than two names is no pair', async () => {
      const NAME = 'lsg-yc-docs-shared';                                  // a name every column's own CHECK takes
      const tries = [
        [{ doc_bucket: NAME, uploads_bucket: NAME }, false], [{ doc_bucket: NAME, archive_bucket: NAME }, false], [{ uploads_bucket: NAME, archive_bucket: NAME }, false],
        [{ doc_bucket: NAME, uploads_bucket: NAME, archive_bucket: NAME }, false], [{ doc_bucket: NAME, uploads_bucket: SPARE, archive_bucket: NAME }, false],
        [{ doc_bucket: NAME }, true], [{ uploads_bucket: NAME }, true], [{ archive_bucket: NAME }, true], [{ doc_bucket: NAME, uploads_bucket: SPARE, archive_bucket: 'spare-bucket-02' }, true],
      ];
      for (const [cells, ok] of tries) {
        const set = { doc_bucket: null, uploads_bucket: null, archive_bucket: null, ...cells };
        const code = await refusedBy(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = ?, uploads_bucket = ?, archive_bucket = ? WHERE id = 3`, [set.doc_bucket, set.uploads_bucket, set.archive_bucket]);
        expect([cells, code]).toEqual([cells, ok ? 'accepted' : 'ER_CHECK_CONSTRAINT_VIOLATED']);
      }
      // a column filled later, beside a name the row already holds
      await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = NULL, uploads_bucket = ?, archive_bucket = NULL WHERE id = 3`, [SPARE]);
      expect(await refusedBy(`UPDATE \`${MASTER}\`.tenants SET archive_bucket = ? WHERE id = 3`, [SPARE])).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      await root.query(`UPDATE \`${MASTER}\`.tenants SET doc_bucket = NULL, uploads_bucket = NULL, archive_bucket = NULL WHERE id = 3`);
    });

    test('what NO key and no CHECK holds — one name in two columns of two ROWS — the engine accepts: that rule is the verbs\' and the loader\'s (below)', async () => {
      await put(2, 'uploads_bucket', SPARE);
      expect(await refusedBy(`UPDATE \`${MASTER}\`.tenants SET archive_bucket = ? WHERE id = 3`, [SPARE])).toBe('accepted');
      await put(2, 'uploads_bucket', null); await put(3, 'archive_bucket', null);
      expect([await bucketsOf(2), await bucketsOf(3)]).toEqual([[DOCS_A, null, null], [null, null, null]]);
    });
  });

  describe.each(KINDS)('$verb', (k) => {
    const N = k.mine;
    const noEnv = { env: {} };
    const wiredEnv = { env: WIRED_ENV };
    const UPDATE_RE = new RegExp(`^UPDATE \`[a-z0-9_]+\`\\.\`tenants\` SET ${k.col} `);
    const LEDGER_RE = /^INSERT INTO `[a-z0-9_]+`\.`tenant_provisioning_steps`/;

    test('refused, each with nothing written: an unknown slug, the wired tenant, no name, a name with --clear, a name that is no bucket name, a name the wired tenant\'s environment holds for any kind, two slugs', async () => {
      const implicit = `NO-GO — tenant 1's ${k.noun} is the service's ${k.env} (its environment) — its registry row is not read for it; ${NOTHING}. Next: ${BASE} status 4lsg${TAIL}`;
      const bad = new RegExp(`^NO-GO — the ${k.noun} name is not a bucket name Google Cloud Storage accepts .*; nothing was changed\\. Next: ${BASE} status acme${TAIL}$`);
      const held = (envName) => `NO-GO — that name is the bucket this environment holds for tenant 1 (${envName}) — one bucket has one holder and one kind; ${NOTHING}. Next: ${BASE} status acme${TAIL}`;
      const cases = [
        [[k.verb, 'nobody', k.flag, N], `NO-GO — no tenant with the slug "nobody" in ${MASTER}. Next: ${BASE} list${TAIL}`],
        [[k.verb, '4lsg', k.flag, N, '--apply'], implicit],
        [[k.verb, '4lsg', '--clear', '--apply'], implicit],
        [[k.verb, 'acme', '--apply'], `NO-GO — no bucket name: give ${k.flag} <name>, or --clear to take the tenant's bucket away (never implied); ${NOTHING}. Next: ${BASE} status acme${TAIL}`],
        [[k.verb, 'acme', k.flag, N, '--clear', '--apply'], `NO-GO — --clear takes no name: give ${k.flag} <name> to set one, or --clear alone to take the bucket away; ${NOTHING}. Next: ${BASE} status acme${TAIL}`],
        // … whatever the name is: a name is compared with the environment only when it is to be SET
        [[k.verb, 'acme', k.flag, UP_ONE, '--clear', '--apply'], `NO-GO — --clear takes no name: give ${k.flag} <name> to set one, or --clear alone to take the bucket away; ${NOTHING}. Next: ${BASE} status acme${TAIL}`],
        [[k.verb, 'acme', k.flag, 'Their-Bucket', '--apply'], bad],
        [[k.verb, 'acme', k.flag, 'ab', '--apply'], bad],
        [[k.verb, 'acme', k.flag, '10.0.0.7', '--apply'], bad],
        [[k.verb, 'acme', k.flag, `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(31)}`, '--apply'], bad],
        [[k.verb, 'acme', k.flag, DOCS_ONE, '--apply'], held('DOC_BUCKET')],
        [[k.verb, 'acme', k.flag, UP_ONE, '--apply'], held('GCS_BUCKET')],
        [[k.verb, 'acme', k.flag, AR_ONE, '--apply'], held('COMMS_ARCHIVE_BUCKET')],
        [[k.verb, 'acme', 'birch', k.flag, N], `NO-GO — ${k.verb} takes one tenant slug. Nothing was changed.`],
      ];
      // an env name typed in another case, or with spaces round it, still holds the real bucket (lib/tenant.js reserves the same)
      for (const [envName, typed] of [['GCS_BUCKET', N.toUpperCase()], ['DOC_BUCKET', ` ${N[0].toUpperCase()}${N.slice(1)}  `]]) {
        for (const mode of [[], ['--apply']]) {
          const o = await run([k.verb, 'acme', k.flag, N, ...mode], { env: { ...WIRED_ENV, [envName]: typed } });
          expect([envName, typed, o.last]).toEqual([envName, typed, held(envName)]);
          expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
        }
      }
      for (const [argv, want] of cases) {
        const o = await run(argv, wiredEnv);
        if (typeof want === 'string') expect([argv.join(' '), o.last]).toEqual([argv.join(' '), want]);
        else expect(o.last).toMatch(want);
        expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      }
      expect([await cell(1, k.col), await cell(2, k.col), await cell(3, k.col), await cell(2, 'doc_bucket')]).toEqual([null, null, null, DOCS_A]);
      expect(await ledgerRow(2, k.col)).toBeNull();
    });

    test('ONE NAME, ONE HOLDER, ONE KIND: a name any row holds in any bucket column is refused — the same column of another tenant, another column of another tenant, another column of this one', async () => {
      await put(3, k.col, k.birch); await put(3, k.otherCol, 'birch-other-kind');
      const cases = [
        [k.birch, `the ${k.noun} ${k.birch} already belongs to tenant 3 — no two tenants share a bucket`],
        ['birch-other-kind', `the name birch-other-kind is already the ${k.otherNoun} of tenant 3 — one bucket has one holder and one kind, so it cannot be a ${k.noun} too`],
        [DOCS_A, `the name ${DOCS_A} is already the document bucket of tenant 2 — one bucket has one holder and one kind, so it cannot be a ${k.noun} too`],
      ];
      for (const [name, why] of cases) {
        for (const apply of [[], ['--apply']]) {
          const o = await run([k.verb, 'acme', k.flag, name, ...apply], wiredEnv);
          expect(o.last).toBe(`NO-GO — ${why}; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
          expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
        }
      }
      // and the document bucket's verb holds the same rule against the two new columns
      const doc = await run(['set-doc-bucket', 'birch', '--doc-bucket', 'lsg-yc-docs-held-elsewhere', '--apply'], wiredEnv);
      expect(doc.ok).toBe(true);
      await put(2, k.col, 'lsg-yc-docs-as-another-kind');
      await put(3, 'doc_bucket', null);
      const o = await run(['set-doc-bucket', 'birch', '--doc-bucket', 'lsg-yc-docs-as-another-kind', '--apply'], wiredEnv);
      expect(o.last).toBe(`NO-GO — the name lsg-yc-docs-as-another-kind is already the ${k.noun} of tenant 2 — one bucket has one holder and one kind, so it cannot be a document bucket too; ${NOTHING}. Next: ${BASE} status birch${TAIL}`);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      await put(2, k.col, null); await put(3, k.col, null); await put(3, k.otherCol, null);
      await root.query(`DELETE FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 3 AND step = 'doc_bucket'`);
      expect([await cell(2, 'doc_bucket'), await cell(2, k.col), await bucketsOf(3)]).toEqual([DOCS_A, null, [null, null, null]]);
    });

    test('CHECK: says the one change, by SELECTs only (no lock taken), and writes nothing; the `!` line names each of the three env names THIS shell lacks', async () => {
      const o = await run([k.verb, 'acme', k.flag, N], noEnv);
      expect(lines.slice(0, -1)).toEqual([
        `${k.verb} — CHECK (read-only); tenant 2 (acme); registry schema ${MASTER}`,
        NO_ENV,
        `  would: set the ${k.noun} of tenant 2 (acme) to ${N}`,
      ]);
      expect(o.last).toBe(`GO — 1 change to make, nothing changed yet. Next: ${BASE} ${k.verb} acme ${k.flag} ${N} --apply${TAIL}`);
      expect(writesOf(o.sent)).toEqual([]);
      const warned = async (env) => { await run([k.verb, 'acme', k.flag, N], { env }); return lines.filter((l) => /WARNING/.test(l)); };
      expect(await warned(WIRED_ENV)).toEqual([]);
      expect(await warned({ ...WIRED_ENV, GCS_BUCKET: '  ' })).toEqual(['  ! WARNING: this shell has no GCS_BUCKET, so the name cannot be compared with tenant 1\'s bucket of that kind here — confirm by hand: it must be none of them']);
      expect(await warned({ DOC_BUCKET: DOCS_ONE })).toEqual(['  ! WARNING: this shell has no GCS_BUCKET, COMMS_ARCHIVE_BUCKET, so the name cannot be compared with tenant 1\'s buckets of those kinds here — confirm by hand: it must be none of them']);
      // taking a name away compares nothing: no such line
      await put(3, k.col, k.birch);
      await run([k.verb, 'birch', '--clear'], noEnv);
      expect(lines.filter((l) => /WARNING/.test(l))).toEqual([]);
      await put(3, k.col, null);
      expect(await cell(2, k.col)).toBeNull();
      expect(await ledgerRow(2, k.col)).toBeNull();
      expect((await run(['status', 'acme'])).text).not.toContain(`step ${k.col}`);
    });

    test('--apply while another run holds the registry\'s lock: refused, nothing written', async () => {
      await other.query('SELECT GET_LOCK(?, 0)', [`yc_provision:${MASTER}`]);
      try {
        const o = await run([k.verb, 'acme', k.flag, N, '--apply'], wiredEnv);
        expect(o.last).toBe(`NO-GO — another run holds the provisioning lock of this registry — wait for it, then run again; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
        expect(o.sent.filter((s) => /^(UPDATE|INSERT)/i.test(s))).toEqual([]);
      } finally { await other.query('SELECT RELEASE_LOCK(?)', [`yc_provision:${MASTER}`]); }
      expect(await cell(2, k.col)).toBeNull();
    });

    test('between the check and the write, another operator gave the name to ANOTHER column of ANOTHER row — which no key refuses: asked again under the lock, nothing is written (NAME_TAKEN)', async () => {
      let fired = 0;
      const o = await run([k.verb, 'acme', k.flag, N, '--apply'], {
        ...wiredEnv,
        before: async (sql) => { if (LEDGER_RE.test(sql) && !fired) { fired += 1; await other.query(`UPDATE \`${MASTER}\`.tenants SET \`${k.otherCol}\` = ? WHERE id = 3`, [N]); } },
      });
      expect(fired).toBe(1);
      expect(o.last).toBe(`NO-GO — not written (NAME_TAKEN): the name ${N} is already the ${k.otherNoun} of tenant 3 — one bucket has one holder and one kind, so it cannot be a ${k.noun} too; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
      expect(o.sent.filter((s) => UPDATE_RE.test(s))).toEqual([]);
      expect([await cell(2, k.col), await cell(3, k.otherCol)]).toEqual([null, N]);
      expect(await ledgerRow(2, k.col)).toMatchObject({ status: 'failed', detail: { code: 'NAME_TAKEN' } });
      await put(3, k.otherCol, null);
    });

    test('the row changed between the check and the write (another operator gave the tenant a name, or this very name): nothing is written over it, and this run does not say it wrote', async () => {
      for (const theirs of [SPARE, N]) {
        const o = await run([k.verb, 'acme', k.flag, N, '--apply'], {
          ...wiredEnv,
          before: async (sql) => { if (UPDATE_RE.test(sql)) await other.query(`UPDATE \`${MASTER}\`.tenants SET \`${k.col}\` = ? WHERE id = 2`, [theirs]); },
        });
        expect(o.last).toBe(`NO-GO — not written (ROW_CHANGED): the row's ${k.noun} changed while this ran; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
        expect(await cell(2, k.col)).toBe(theirs);
        expect(await ledgerRow(2, k.col)).toMatchObject({ status: 'failed', detail: { code: 'ROW_CHANGED' } });
        await put(2, k.col, null);
      }
    });

    test('the name was taken in the SAME column between the check and the write: the UNIQUE key holds, and the answer says so', async () => {
      const o = await run([k.verb, 'acme', k.flag, N, '--apply'], {
        ...wiredEnv,
        before: async (sql) => { if (UPDATE_RE.test(sql)) await other.query(`UPDATE \`${MASTER}\`.tenants SET \`${k.col}\` = ? WHERE id = 3`, [N]); },
      });
      expect(o.last).toBe(`NO-GO — not written (ER_DUP_ENTRY): another tenant took the ${k.noun} ${N} while this ran; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
      expect([await cell(2, k.col), await cell(3, k.col)]).toEqual([null, N]);
      expect(await ledgerRow(2, k.col)).toMatchObject({ status: 'failed', detail: { code: 'ER_DUP_ENTRY' } });
      await put(3, k.col, null);
    });

    test('--apply: under the lock, lock_wait_timeout first, ONE row written only while it holds what the check read, read back, recorded; status shows the name and the record; no other column is touched', async () => {
      const others = async () => (await bucketsOf(2)).filter((_, i) => i !== ['doc_bucket', 'uploads_bucket', 'archive_bucket'].indexOf(k.col));
      const before = await others();
      const o = await run([k.verb, 'acme', k.flag, N, '--apply'], wiredEnv);
      expect(o.last).toBe(`GO — tenant 2 (acme) has the ${k.noun} ${N} (written and read back). Next: ${BASE} status acme${TAIL}`);
      expect(o.text).toContain(`  ✓ the ${k.noun} is ${N} (written and read back)`);
      expect(o.text).toContain('  tenant 2 (acme) is active — the service reads the row at its next registry load, within about a minute on every instance');
      expect(writesOf(o.sent).map((s) => s.split('\n')[0])).toEqual([
        'SELECT GET_LOCK(?, 0) AS got', 'SET SESSION lock_wait_timeout = 5',
        `INSERT INTO \`${MASTER}\`.\`tenant_provisioning_steps\` (tenant_id, step, status, started_at, finished_at, detail)`,
        `UPDATE \`${MASTER}\`.\`tenants\` SET ${k.col} = ? WHERE id = ? AND ${k.col} <=> ?`,
        `INSERT INTO \`${MASTER}\`.\`tenant_provisioning_steps\` (tenant_id, step, status, started_at, finished_at, detail)`,
        'SELECT RELEASE_LOCK(?)',
      ]);
      expect(await cell(2, k.col)).toBe(N);
      expect(await others()).toEqual(before);
      expect([await cell(1, k.col), await cell(3, k.col)]).toEqual([null, null]);
      expect(await ledgerRow(2, k.col)).toMatchObject({ status: 'done', detail: { bucket: N, cleared: false } });
      const st = await run(['status', 'acme']);
      expect(st.text).toContain(`  ${k.noun}: ${N}`);
      expect(st.text).toContain(`  step ${k.col}: done`);
      const status = await prov.status(root, { slug: 'acme', masterDb: MASTER });
      expect(status).toMatchObject({ [k.field]: N, storageBucketColumns: true, docBucket: DOCS_A });
      // a record, not a step of the build: nothing waits on it, and a tenant without one shows no line
      expect(status.steps.map((s) => s.name)).not.toContain(k.col);
      expect(status.records.map((r) => r.name)).toContain(k.col);
      expect((await run(['status', 'birch'])).text).toContain(`  ${k.noun}: none`);
      expect((await run(['status', 'birch'])).text).not.toContain(`step ${k.col}`);
      expect((await run(['status', '4lsg'])).text).toContain(`  ${k.noun}: the service's ${k.env} (tenant 1's row is not read for it)`);
    });

    test('run again: nothing to do, nothing sent but SELECTs; one name is never swapped for another in one step', async () => {
      for (const extra of [[], ['--apply']]) {
        const o = await run([k.verb, 'acme', k.flag, N, ...extra], wiredEnv);
        expect(o.last).toBe(`GO — tenant 2 (acme) has the ${k.noun} ${N} (nothing to do). Next: ${BASE} status acme${TAIL}`);
        expect(o.text).toContain(`  = the ${k.noun} is ${N} already`);
        expect(writesOf(o.sent)).toEqual([]);
      }
      const o = await run([k.verb, 'acme', k.flag, SPARE, '--apply'], wiredEnv);
      expect(o.last).toBe(`NO-GO — tenant 2 (acme) holds the ${k.noun} ${N}: a bucket is never swapped for another in one step — ${k.stays}. Clear it first (--clear), then set the new name; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      expect(await cell(2, k.col)).toBe(N);
    });

    test('a set that FAILS leaves no bucket name of an earlier run on its ledger record: the code, and nothing that reads as this run\'s name', async () => {
      expect(await ledgerRow(2, k.col)).toMatchObject({ status: 'done', detail: { bucket: N, cleared: false } });
      // a --clear whose row changed under it (another operator's hand)
      const o = await run([k.verb, 'acme', '--clear', '--apply'], {
        before: async (sql) => { if (UPDATE_RE.test(sql)) await other.query(`UPDATE \`${MASTER}\`.tenants SET \`${k.col}\` = ? WHERE id = 2`, [SPARE]); },
      });
      expect(o.last).toBe(`NO-GO — not written (ROW_CHANGED): the row's ${k.noun} changed while this ran; ${NOTHING}. Next: ${BASE} status acme${TAIL}`);
      expect(await ledgerRow(2, k.col)).toEqual({ status: 'failed', detail: { code: 'ROW_CHANGED' } });
      await put(2, k.col, N);
      const again = await run([k.verb, 'acme', k.flag, N, '--apply'], wiredEnv);     // nothing to do: the record is not touched
      expect(writesOf(again.sent)).toEqual([]);
      expect(JSON.stringify(await ledgerRow(2, k.col))).not.toContain(N);
    });

    test('--clear: CHECK says what is taken away and writes nothing; --apply clears it; again is nothing to do; the name is then free — for this tenant again', async () => {
      const plan = await run([k.verb, 'acme', '--clear']);
      expect(plan.last).toBe(`GO — 1 change to make, nothing changed yet. Next: ${BASE} ${k.verb} acme --clear --apply${TAIL}`);
      expect(plan.text).toContain(`  would: CLEAR the ${k.noun} of tenant 2 (acme), now ${N} — the bucket and what is in it are not touched; the tenant (active) has no ${k.noun} until a name is set again`);
      expect(await cell(2, k.col)).toBe(N);
      const o = await run([k.verb, 'acme', '--clear', '--apply']);
      expect(o.last).toBe(`GO — tenant 2 (acme) has no ${k.noun} (written and read back). Next: ${BASE} status acme${TAIL}`);
      expect(await cell(2, k.col)).toBeNull();
      expect(await ledgerRow(2, k.col)).toEqual({ status: 'done', detail: { cleared: true } });     // the name it had is gone from the record too
      const again = await run([k.verb, 'acme', '--clear', '--apply']);
      expect(again.last).toBe(`GO — tenant 2 (acme) has no ${k.noun} (nothing to do). Next: ${BASE} status acme${TAIL}`);
      expect(writesOf(again.sent)).toEqual([]);
      expect((await run(['status', 'acme'])).text).toContain(`  ${k.noun}: none`);
      expect((await run([k.verb, 'acme', k.flag, N, '--apply'], wiredEnv)).ok).toBe(true);
      expect(await cell(2, k.col)).toBe(N);
    });

    test('a tenant whose ledger says abandoned is not given a bucket — but a name it still holds can be taken away', async () => {
      await root.query(`INSERT INTO \`${MASTER}\`.tenant_provisioning_steps (tenant_id, step, status) VALUES (3, 'abandoned', 'done')`);
      try {
        const o = await run([k.verb, 'birch', k.flag, k.birch, '--apply'], wiredEnv);
        expect(o.last).toBe(`NO-GO — tenant 3 was abandoned (its ledger says so); ${NOTHING}. Next: ${BASE} status birch${TAIL}`);
        expect(await cell(3, k.col)).toBeNull();
        await put(3, k.col, k.birch);
        const cleared = await run([k.verb, 'birch', '--clear', '--apply']);
        expect(cleared.last).toBe(`GO — tenant 3 (birch) has no ${k.noun} (written and read back). Next: ${BASE} status birch${TAIL}`);
        expect(await cell(3, k.col)).toBeNull();
      } finally {
        await root.query(`DELETE FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 3 AND step IN ('abandoned', ?)`, [k.col]);
      }
    });
  });

  describe('what the app is handed', () => {
    const [UP, AR] = KINDS.map((k) => k.mine);

    test('the SAME loader that started on the registry without the columns now reads them — no restart: each tenant\'s record carries its names, the wired tenant its env names, and no further alert', async () => {
      const { tenant, reg, tenantDb, sent } = loader();
      expect([await bucketsOf(2), await bucketsOf(3)]).toEqual([[DOCS_A, UP, AR], [null, null, null]]);
      await put(3, 'uploads_bucket', KINDS[0].birch);
      sent.length = 0;
      expect(await reg.refresh()).toBe(true);
      expect(sent).toEqual([reg.SNAPSHOT_SQL, reg.HOSTS_SQL, reg.BUCKET_COLUMN_SQL, reg.STORAGE_COLUMNS_SQL, reg.TENANTS_SQL_STORAGE, reg.CREDENTIALS_SQL, reg.COMMIT_SQL]);
      expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
      expect(tenant.record(tenant.byId(2))).toEqual({ dbName: A, status: 'active', credentialRef: null, docBucket: DOCS_A, uploadsBucket: UP, archiveBucket: AR, hosts: [] });
      expect(record(3)).toEqual([null, KINDS[0].birch, null]);
      expect(record(1)).toEqual([DOCS_ONE, UP_ONE, AR_ONE]);
      expect(alerts()).toEqual([]);
      // through lib/tenantDb.js, as a reader will ask: the tenant the call is for, then that tenant's own name
      const as = (id, getter) => tenant.run(tenant.byId(id), () => tenantDb[getter]({}, 'storage.twin'));
      expect([1, 2, 3].map((id) => [as(id, 'uploadsBucketFor'), as(id, 'archiveBucketFor')])).toEqual([[UP_ONE, AR_ONE], [UP, AR], [KINDS[0].birch, null]]);
      expect(() => tenantDb.uploadsBucketFor({}, 'storage.twin')).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
      expect(() => tenantDb.archiveBucketFor({}, 'storage.twin')).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
    });

    test('the wired tenant\'s row is not read for either: names written there by hand change nothing, and take nothing from anyone', async () => {
      const { reg } = loader();
      await put(1, 'uploads_bucket', 'written-by-hand-uploads'); await put(1, 'archive_bucket', 'written-by-hand-archive');
      try {
        expect(await reg.refresh()).toBe(true);
        expect(record(1)).toEqual([DOCS_ONE, UP_ONE, AR_ONE]);
        expect(record(2)).toEqual([DOCS_A, UP, AR]);
        expect(alerts()).toEqual([]);
      } finally { await put(1, 'uploads_bucket', null); await put(1, 'archive_bucket', null); }
    });

    test('one name in two columns of two rows, written by hand (the engine takes it): NEITHER tenant gets it, each keeps the rest, two error alerts by code; corrected, both are back', async () => {
      const { tenant, reg } = loader();
      await put(3, 'archive_bucket', UP);                                // tenant 2's uploads bucket, as tenant 3's archive
      expect(await reg.refresh()).toBe(true);
      expect(await reg.refresh()).toBe(true);
      expect(record(2)).toEqual([DOCS_A, null, AR]);
      expect(record(3)).toEqual([null, KINDS[0].birch, null]);
      expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
      expect(alerts()).toEqual([
        { kind: 'tenant_registry_bad_bucket', severity: 'error', group_key: 'tenant_registry_bad_bucket:uploads_bucket:2', context: { code: 'duplicate_uploads_bucket', tenant_id: 2, column: 'uploads_bucket' } },
        { kind: 'tenant_registry_bad_bucket', severity: 'error', group_key: 'tenant_registry_bad_bucket:archive_bucket:3', context: { code: 'duplicate_archive_bucket', tenant_id: 3, column: 'archive_bucket' } },
      ]);
      expect(JSON.stringify(mockAlert.mock.calls)).not.toContain(UP);
      await put(3, 'archive_bucket', null);
      expect(await reg.refresh()).toBe(true);
      expect(record(2)).toEqual([DOCS_A, UP, AR]);
    });

    test('a row naming a bucket the service\'s own environment holds (written by hand: the verbs refuse it) does not get it; a cleared name is null at the next load', async () => {
      const { reg } = loader();
      await put(3, 'archive_bucket', UP_ONE);                            // the wired tenant's UPLOADS bucket, as tenant 3's archive
      await run(['set-uploads-bucket', 'birch', '--clear', '--apply']);
      expect(await reg.refresh()).toBe(true);
      expect(record(1)).toEqual([DOCS_ONE, UP_ONE, AR_ONE]);
      expect(record(3)).toEqual([null, null, null]);
      expect(alerts().map((a) => [a.group_key, a.context.code])).toEqual([['tenant_registry_bad_bucket:archive_bucket:3', 'archive_bucket_is_implicit']]);
      await put(3, 'archive_bucket', null);
    });

    test('a name the engine would refuse (its CHECK switched off here) costs that tenant that bucket and nothing else — one error alert; and the scripts say the table is no longer the one they made', async () => {
      const { tenant, reg } = loader();
      await root.query(`ALTER TABLE \`${MASTER}\`.tenants ALTER CHECK chk_tenants_archive_bucket NOT ENFORCED`);
      await put(2, 'archive_bucket', 'Their-Bucket');
      expect(await reg.refresh()).toBe(true);
      expect(await reg.refresh()).toBe(true);
      expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
      expect(record(2)).toEqual([DOCS_A, UP, null]);
      expect(alerts()).toEqual([{ kind: 'tenant_registry_bad_bucket', severity: 'error', group_key: 'tenant_registry_bad_bucket:archive_bucket:2', context: { code: 'bad_archive_bucket', tenant_id: 2, column: 'archive_bucket' } }]);
      expect((await script(mig, { masterDb: MASTER })).text).toContain('CHECK chk_tenants_archive_bucket is not enforced');
    });
  });
});
