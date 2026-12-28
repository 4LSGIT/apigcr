// tests/tenantMigrate.mysql.test.js
//
/**
 * The per-tenant migration runner on a REAL MySQL, with a REAL child process
 * per tenant (tenancy PC1), as one story: a registry made before the
 * `tenant_migrations` table → `scripts/tenants.js migrate` runs a migration
 * on every live tenant's schema and nowhere else, recorded or not →
 * scripts/ycMasterMigrationsLedger.js adds the table → a run that fails on
 * the second tenant stops there, is recorded and is resumed with `--from` →
 * `status` and `migrations` read the ledger → a NEW registry is made with the
 * table. The rules without a database: tests/tenantMigrate.rules.test.js.
 *
 * ── GATED ON YC_TEN_MIGRATE_MYSQL_URL — SKIPPED OTHERWISE ──────────────────
 *   YC_TEN_MIGRATE_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_migrate_master_test \
 *     npx jest tests/tenantMigrate.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * 3306, a database ending in _test): on a dev machine 127.0.0.1:3306 is
 * production. Scratch server: MySQL 8.4, root. No server global is changed
 * (partial_revokes is read, at the start and at the end, and must not move).
 *
 * Created and dropped by the suite, all named from the URL's database
 * (`<p>_master_test` → prefix `<p>`): the registry schema (the URL's), made
 * as scripts/ycMasterCreate.js makes one whose `tenants` table is already
 * there — so WITHOUT `tenant_migrations`, the state production is in;
 * `<p>_src_test` (tenant 1), `<p>_a_test` (tenant 2, active), `<p>_b_test`
 * (tenant 3, suspended), `<p>_c_test` (tenant 4, provisioning — never
 * migrated), `<p>_else_test` (no tenant's: the schema the child's own `.env`
 * file names) and `<p>_fresh_test` (a registry made today). No account.
 * NOT built by the real code: tenants 2–4 are INSERTed (provisioning them is
 * tests/tenantProvisioning.mysql.test.js), and each schema holds one small
 * table for the fixture to alter, not the application's.
 *
 * THE CHILD is tests/fixtures/tenMigrate/scripts/addColumn.js, a migration
 * script written as the ordinary ones are (dotenv, env host / port / user /
 * password / database, CHECK / --apply, DATABASE()). It is started by the
 * real runner with the real child_process.spawn. The runner is given ONLY
 * admin_host / admin_port / admin_user / admin_password — no host, port or
 * user — so the child reaches the scratch server only if the runner hands
 * the login on under the names the script reads; the fixture itself refuses
 * port 3306 and an absent port. The `.env` file the child loads is a
 * temporary file naming ANOTHER database (`<p>_else_test`). The runner's shell
 * also holds a test database's address (TEN_MIGRATE_FIXTURE_TEST_DB_URL, which
 * the fixture prefers to env `database`, as some thirty real scripts prefer
 * theirs) naming that same other database: the runner must not hand it on.
 *
 * ONE test starts the command line as its own process
 * (tests/fixtures/tenMigrate/runCli.js) over scripts/hang.js and sends it a
 * real SIGTERM: the script's process must be gone and its row written.
 *
 * The tests run in order and share state. Host names are made-up
 * `.example.test` names.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_MIGRATE_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_MIGRATE_MYSQL_URL) {
  console.warn(`[tenantMigrate.mysql] YC_TEN_MIGRATE_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

// tenant 1's own pools are never built here (their env would dial the developer's proxy)
jest.mock('../startup/db', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });

jest.setTimeout(240000);

gated('one migration on every tenant, on a real engine with real children', () => {
  const mysql = require('mysql2/promise');
  const master = require('../scripts/ycMasterCreate');
  const provLedger = require('../scripts/ycMasterProvisioningLedger');
  const mig = require('../scripts/ycMasterMigrationsLedger');
  const cli = require('../scripts/tenants');
  // jest runs this callback even when the suite is skipped (to collect the
  // tests): nothing here may read the vetted config unless there is one.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_master_test' };
  const MASTER = CONFIG.database;
  const P = MASTER.replace(/_master_test$/, '').replace(/_test$/, '');
  const db = (x) => `${P}_${x}_test`;
  const SRC = db('src'); const A = db('a'); const B = db('b'); const C = db('c'); const ELSE = db('else'); const FRESH = db('fresh');
  const ALL_DBS = [MASTER, SRC, A, B, C, ELSE, FRESH];
  const ZONE = 'platform.example.test';
  const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
  const ROOT = path.join(__dirname, 'fixtures', 'tenMigrate');
  const SCRIPT = 'scripts/addColumn.js';
  const SHA = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, SCRIPT))).digest('hex');
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
  const BASE = 'node scripts/tenants.js';
  const TAIL = ` --master ${MASTER}`;
  const READ = /^\s*(SELECT|SHOW)\b/i;
  // the address of ANOTHER scratch schema, as a script's own test variable would hold it
  const ELSE_URL = `mysql://${encodeURIComponent(String(CONFIG.user))}${CONFIG.password ? `:${encodeURIComponent(CONFIG.password)}` : ''}@${CONFIG.host}:${CONFIG.port}/${ELSE}`;
  const URL_LINE = "  not handed to any child (1 variable(s) of this shell named like a test database's address — a script would connect there, not to the tenant's schema): TEN_MIGRATE_FIXTURE_TEST_DB_URL";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const processes = [];                      // every process this suite started itself, and the script's pid under it
  let root; let other; let envFile; let tmpDir; let revokesBefore;
  let lines = [];
  const log = (l) => { lines.push(String(l)); };
  const rows = async (sql, params) => (await root.query(sql, params))[0];

  /** The schemas — on the whole server — whose fixture table holds the migration's column. */
  const migrated = async () => (await rows("SELECT TABLE_SCHEMA AS s FROM information_schema.COLUMNS WHERE TABLE_NAME = 'ten_migrate_things' AND COLUMN_NAME = 'added_by_fixture' ORDER BY TABLE_SCHEMA")).map((r) => r.s);
  const unmigrate = async () => { for (const s of await migrated()) await root.query(`ALTER TABLE \`${s}\`.ten_migrate_things DROP COLUMN added_by_fixture`); };
  const ledgerRows = async () => rows(`SELECT tenant_id, script, script_sha256, args, outcome, exit_code, last_line FROM \`${MASTER}\`.tenant_migrations ORDER BY id`);
  const ledgerExists = async () => Number((await rows('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [MASTER, 'tenant_migrations']))[0].n) === 1;

  /** A connection that records what is sent. */
  function wire(conn) {
    const sent = [];
    return { sent, query: async (a, ...rest) => { sent.push((typeof a === 'string' ? a : a.sql).trim()); return conn.query(a, ...rest); } };
  }

  /** What the runner's shell holds: the admin login only, tenant 1's schema as `.env` names it, and where the child's `.env` is. */
  const shell = (extra = {}) => ({
    PATH: process.env.PATH, PLATFORM_APP_ZONE: ZONE, database: SRC, TEN_MIGRATE_FIXTURE_ENV: envFile,
    admin_host: CONFIG.host, admin_port: String(CONFIG.port), admin_user: CONFIG.user, admin_password: CONFIG.password, ...extra,
  });

  /** The command line, as a person runs it — real connection, real spawn. → { ok, last, sent, text, lines } */
  async function run(argv, { env = {}, conn = root } = {}) {
    lines = [];
    const cut = argv.indexOf('--');
    const head = cut < 0 ? argv : argv.slice(0, cut);
    const handed = cut < 0 ? [] : argv.slice(cut);
    const w = wire(conn);
    const r = await cli.main([...head, '--master', MASTER, ...handed], {
      conn: w, log, env: shell(env), spawn: childProcess.spawn, root: ROOT, graceMs: 2000,
      readStdin: async () => { throw new Error('stdin must not be read'); },
    });
    const verdicts = lines.filter((l) => /^\n(GO|NO-GO) — /.test(l));
    expect(verdicts).toHaveLength(1);
    expect(lines[lines.length - 1]).toBe(verdicts[0]);
    expect(r.ok).toBe(/^\nGO — /.test(verdicts[0]));
    return { ok: r.ok, last: verdicts[0].trim(), sent: w.sent, text: lines.join('\n'), lines: [...lines] };
  }

  /** One of the registry scripts, through its run(): → { r, last, sent, text } */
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

  /** The child's own first line, per tenant: which schema and port it REALLY reached, and what it was handed. */
  const reached = (o) => o.lines.map((l) => /^\[([a-z0-9-]+)\] fixture on schema (\S+), port (\d+), args (.*)$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2], Number(m[3]), m[4]]);

  beforeAll(async () => {
    root = await mysql.createConnection(server);
    other = await mysql.createConnection(server);
    revokesBefore = (await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v;
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
    for (const d of [SRC, A, B, C, ELSE]) {
      await root.query(`CREATE DATABASE \`${d}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
      await root.query(`CREATE TABLE \`${d}\`.ten_migrate_things (id int NOT NULL PRIMARY KEY)`);
    }
    for (const t of ['hosts', 'app_settings']) {
      const create = DUMP.match(new RegExp(`CREATE TABLE \`${t}\` \\([\\s\\S]*?\\n\\) ENGINE=[^\\n]*;`));
      if (!create) throw new Error(`ref/database.sql has no ${t} table`);
      await root.query(create[0].replace(`CREATE TABLE \`${t}\``, `CREATE TABLE \`${SRC}\`.\`${t}\``));
    }
    await root.query(`INSERT INTO \`${SRC}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES (1, 'one.platform.example.test', 'app', 1, 'active')`);
    await root.query(`INSERT INTO \`${SRC}\`.\`app_settings\` (\`key\`, \`value\`) VALUES ('app_url', 'https://one.platform.example.test')`);
    // the registry as it is when its `tenants` table was made before tenant_migrations existed
    await root.query(`CREATE DATABASE \`${MASTER}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    await root.query(master.ddl(`\`${MASTER}\``)[0][1]);
    // the `.env` file the child loads: it names ANOTHER database, and nothing else
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ten-migrate-twin-'));
    envFile = path.join(tmpDir, 'child.env');
    fs.writeFileSync(envFile, `database=${ELSE}\n`);
  });

  afterAll(async () => {
    // a runner that failed to end what it started must fail a test, not leave a process behind
    for (const p of processes) {
      if (typeof p === 'number') { if (alive(p)) { try { process.kill(p, 'SIGKILL'); } catch (_e) { /* gone */ } } } else if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
    }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (other) await other.end().catch(() => {});
    if (!root) return;
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``).catch(() => {});
    await root.end();
  });

  describe('a registry made before the ledger', () => {
    test('scripts/ycMasterCreate.js builds the rest of it, does NOT create tenant_migrations and names the script that does', async () => {
      const o = await script(master, { apply: true, masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(o.last).toMatch(new RegExp(`^GO — ${MASTER} is as this script made it \\(\\d+ statement\\(s\\) ran, end state verified\\) and has NO tenant_migrations table yet\\. Next: node scripts/ycMasterMigrationsLedger\\.js --database ${MASTER}$`));
      expect(o.r).toMatchObject({ ok: true, pending: 0, owed: ['scripts/ycMasterMigrationsLedger.js'] });
      expect(o.text).toContain(`note: ${MASTER} was made before its tenant_migrations table (the applied ledger of scripts/tenants.js migrate) — not created here; add it with: node scripts/ycMasterMigrationsLedger.js --database ${MASTER}`);
      expect(await ledgerExists()).toBe(false);
      const c = await script(master, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(c.last).toBe(`GO — ${MASTER} is as this script made it (nothing to do) and has NO tenant_migrations table yet. Next: node scripts/ycMasterMigrationsLedger.js --database ${MASTER}`);
      expect(c.sent.filter((s) => !READ.test(s))).toEqual([]);
      if (!(await provLedger.run(root, { apply: true, masterDb: MASTER, log: () => {} })).ok) throw new Error('the provisioning ledger was not created');
      await root.query(`INSERT INTO \`${MASTER}\`.tenants (id, slug, db_name, status) VALUES (3, 'birch', ?, 'suspended'), (4, 'elm', ?, 'provisioning'), (2, 'acme', ?, 'active')`, [B, C, A]);
    });

    test('status and migrations say that there is no ledger yet, by reads only', async () => {
      const st = await run(['status', 'acme']);
      expect(st.ok).toBe(true);
      expect(st.lines.filter((l) => /migration/.test(l))).toEqual(['  migrations: no migration ledger yet (node scripts/ycMasterMigrationsLedger.js)']);
      const m = await run(['migrations']);
      expect(m.last).toBe(`GO — nothing is recorded: the registry ${MASTER} has no migration ledger yet. Next: node scripts/ycMasterMigrationsLedger.js --database ${MASTER}`);
      expect([...st.sent, ...m.sent].filter((s) => !READ.test(s))).toEqual([]);
    });
  });

  describe('the child is pointed at the tenant\'s schema', () => {
    test('the control: the fixture, started with NO database in its environment, lands on the schema its .env file names', () => {
      const r = childProcess.spawnSync(process.execPath, [path.join(ROOT, SCRIPT)], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000,
        env: { PATH: process.env.PATH, TEN_MIGRATE_FIXTURE_ENV: envFile, host: CONFIG.host, port: String(CONFIG.port), user: CONFIG.user, password: CONFIG.password },
      });
      expect(r.stdout).toContain(`fixture on schema ${ELSE}, port ${CONFIG.port}, args []`);
      expect(r.status).toBe(0);
    });

    test('the control: the fixture, started with a tenant\'s schema in `database` AND its test address set, lands on the address — the variable wins over database', () => {
      const r = childProcess.spawnSync(process.execPath, [path.join(ROOT, SCRIPT)], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000,
        env: { PATH: process.env.PATH, TEN_MIGRATE_FIXTURE_ENV: envFile, host: CONFIG.host, port: String(CONFIG.port), user: CONFIG.user, password: CONFIG.password, database: A, TEN_MIGRATE_FIXTURE_TEST_DB_URL: ELSE_URL },
      });
      expect(r.stdout).toContain(`fixture on schema ${ELSE}, port ${CONFIG.port}, args []`);
      expect(r.status).toBe(0);
    });

    test('CHECK: one real child per live tenant, tenant 1 first, each on ITS schema and on the scratch port — the .env file\'s database never wins; nothing is changed', async () => {
      const o = await run(['migrate', SCRIPT], { env: { TEN_MIGRATE_FIXTURE_TEST_DB_URL: ELSE_URL } });
      expect(reached(o)).toEqual([['4lsg', SRC, CONFIG.port, '[]'], ['acme', A, CONFIG.port, '[]'], ['birch', B, CONFIG.port, '[]']]);
      expect(o.lines.filter((l) => /not handed to any child/.test(l))).toEqual([URL_LINE]);
      expect(o.text).not.toContain(ELSE);                                                                 // the name of the variable, never what it holds
      expect(o.text).toContain(`\ntenant 1 (4lsg) → schema ${SRC}\n[4lsg] fixture on schema ${SRC}`);
      expect(o.text).toContain(`\ntenant 3 (birch) → schema ${B}\n[birch] fixture on schema ${B}`);
      expect(o.text).toContain('  skipped: tenant 4 (elm) is provisioning — not migrated');
      expect(o.lines.filter((l) => /^\[\w+\] GO — /.test(l))).toEqual(['[4lsg] GO — CHECK passed, 1 column to add, nothing written.', '[acme] GO — CHECK passed, 1 column to add, nothing written.', '[birch] GO — CHECK passed, 1 column to add, nothing written.']);
      expect(o.last).toBe(`GO — ${SCRIPT} checked on 3 tenant(s): 4lsg, acme, birch. Nothing was recorded. Next: ${BASE} migrate ${SCRIPT} --apply${TAIL}`);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      expect(await migrated()).toEqual([]);
    });

    test('--apply without the ledger table: the column is in every live tenant\'s schema and NOWHERE else; one WARNING; nothing recorded', async () => {
      // the shell holds the fixture's test address, naming the schema of no tenant: no child may get it
      const o = await run(['migrate', SCRIPT, '--apply'], { env: { TEN_MIGRATE_FIXTURE_TEST_DB_URL: ELSE_URL } });
      expect(reached(o).map((x) => x.slice(0, 3))).toEqual([['4lsg', SRC, CONFIG.port], ['acme', A, CONFIG.port], ['birch', B, CONFIG.port]]);
      expect(await migrated()).toEqual([A, B, SRC].sort());
      expect(o.lines.filter((l) => /not handed to any child/.test(l))).toEqual([URL_LINE]);
      expect(o.lines.filter((l) => /WARNING/.test(l))).toEqual([`  ! WARNING: the registry ${MASTER} has no tenant_migrations table — NOTHING of this run is recorded. Add it with: node scripts/ycMasterMigrationsLedger.js --database ${MASTER}`]);
      expect(o.last).toBe(`GO — ${SCRIPT} applied on 3 tenant(s): 4lsg, acme, birch — NOT recorded (no ledger table). Next: node scripts/ycMasterMigrationsLedger.js --database ${MASTER}`);
      expect(o.sent.filter((s) => /^(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)\b/i.test(s))).toEqual([]);     // the runner's own connection wrote nothing
      expect(await ledgerExists()).toBe(false);
    });

    test('another run holds the registry lock: an apply starts no child', async () => {
      await unmigrate();
      await other.query('SELECT GET_LOCK(?, 0)', [`yc_provision:${MASTER}`]);
      try {
        const o = await run(['migrate', SCRIPT, '--apply']);
        expect(o.last).toBe('NO-GO — another run holds the provisioning lock of this registry — wait for it, then run again. Nothing was run.');
        expect(reached(o)).toEqual([]);
        expect(await migrated()).toEqual([]);
      } finally { await other.query('SELECT RELEASE_LOCK(?)', [`yc_provision:${MASTER}`]); }
    });
  });

  describe('scripts/ycMasterMigrationsLedger.js adds the table', () => {
    test('CHECK: one step, by reads only', async () => {
      const o = await script(mig, { masterDb: MASTER });
      expect(o.last).toBe(`GO — 1 step(s) to run, nothing changed yet. Next: node scripts/ycMasterMigrationsLedger.js --database ${MASTER} --apply`);
      expect(o.r).toEqual({ ok: true, applied: 0, pending: 1 });
      expect(o.text).toContain('  would: create table tenant_migrations');
      expect(o.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]);
      expect(await ledgerExists()).toBe(false);
    });

    test('--apply while another run holds the registry lock: NO-GO, nothing changed', async () => {
      await other.query('SELECT GET_LOCK(?, 0)', [`yc_provision:${MASTER}`]);
      try {
        const o = await script(mig, { apply: true, masterDb: MASTER });
        expect(o.last).toBe(`NO-GO — nothing was changed. Run again: node scripts/ycMasterMigrationsLedger.js --database ${MASTER} --apply`);
        expect(o.r).toEqual({ ok: false, applied: 0, pending: 1 });
        expect(await ledgerExists()).toBe(false);
      } finally { await other.query('SELECT RELEASE_LOCK(?)', [`yc_provision:${MASTER}`]); }
    });

    test('--apply: lock_wait_timeout is set before the one statement; the table is the one the registry script holds, verified', async () => {
      const o = await script(mig, { apply: true, masterDb: MASTER });
      expect(o.last).toBe(`GO — ${MASTER}.tenant_migrations is complete (1 statement ran, end state verified). Next: node scripts/tenants.js migrations --master ${MASTER}`);
      expect(o.r).toEqual({ ok: true, applied: 1, pending: 0 });
      const writes = o.sent.filter((s) => !/^SELECT\b/i.test(s));
      expect(writes).toEqual(['SET SESSION lock_wait_timeout = 3', mig.ddl(`\`${MASTER}\``)]);
      expect((await rows('SELECT column_name AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position', [MASTER, 'tenant_migrations'])).map((r) => r.c)).toEqual(mig.COLUMNS);
      expect(await master.shapeFaults(root, MASTER, 'tenant_migrations')).toEqual([]);
      expect((await rows('SELECT IS_FREE_LOCK(?) AS free', [`yc_provision:${MASTER}`]))[0].free).toBe(1);
    });

    test('run again: nothing to do, by reads only; and scripts/ycMasterCreate.js now calls the registry complete', async () => {
      for (const apply of [false, true]) {
        const o = await script(mig, { apply, masterDb: MASTER });
        expect(o.last).toBe(`GO — ${MASTER}.tenant_migrations is complete (nothing to do). Next: node scripts/tenants.js migrations --master ${MASTER}`);
        expect(o.r).toEqual({ ok: true, applied: 0, pending: 0 });
        expect(o.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]);
      }
      const c = await script(master, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(c.last).toMatch(new RegExp(`^GO — ${MASTER} is complete \\(nothing to do\\)\\.`));
      expect(c.r.owed).toBeUndefined();
    });

    test('a table of that name that is not this one is a NO-GO to read, never altered; no registry is a NO-GO naming the script that makes it', async () => {
      await root.query(`ALTER TABLE \`${MASTER}\`.tenant_migrations DROP INDEX idx_tenant_migrations_script`);
      try {
        const o = await script(mig, { apply: true, masterDb: MASTER });
        expect(o.last).toBe(`NO-GO — 1 problem(s) above; nothing was changed. Fix them, then: node scripts/ycMasterMigrationsLedger.js --database ${MASTER}`);
        expect(o.text).toContain(`✗ table ${MASTER}.tenant_migrations: index idx_tenant_migrations_script is missing — this script never alters a table`);
        expect(o.sent.filter((s) => !/^SELECT\b/i.test(s))).toEqual([]);
      } finally { await root.query(`ALTER TABLE \`${MASTER}\`.tenant_migrations ADD KEY idx_tenant_migrations_script (script)`); }
      expect(await master.shapeFaults(root, MASTER, 'tenant_migrations')).toEqual([]);
      const none = await script(mig, { apply: true, masterDb: FRESH });
      expect(none.last).toBe(`NO-GO — 1 problem(s) above; nothing was changed. Fix them, then: node scripts/ycMasterMigrationsLedger.js --database ${FRESH}`);
      expect(none.text).toContain(`✗ ${FRESH}.tenants does not exist — create the registry first: node scripts/ycMasterCreate.js`);
    });

    test('the engine refuses what the CHECKs name, and a row of a tenant that does not exist', async () => {
      const refusedBy = async (values) => { try { await root.query(`INSERT INTO \`${MASTER}\`.tenant_migrations (tenant_id, script, script_sha256, outcome, started_at, finished_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`, values); } catch (e) { return e.code; } return 'accepted'; };
      const good = [2, 'scripts/x.js', 'a'.repeat(64), 'applied'];
      expect(await refusedBy([2, 'scripts/sub/x.js', good[2], 'applied'])).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect(await refusedBy([2, 'lib/x.js', good[2], 'applied'])).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect(await refusedBy([2, 'scripts/x.js', 'A'.repeat(64), 'applied'])).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect(await refusedBy([2, 'scripts/x.js', 'a'.repeat(63), 'applied'])).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect(await refusedBy([2, 'scripts/x.js', good[2], 'Applied'])).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect(await refusedBy([2, 'scripts/x.js', good[2], 'done'])).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      // a line break after an otherwise good value: `$` would take it, \z does not
      expect(await refusedBy([2, 'scripts/x.js', good[2], 'applied\n'])).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect(await refusedBy([2, 'scripts/x.js\n', good[2], 'applied'])).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect((await rows("SELECT regexp_like('applied\n', '^(applied|failed|timeout)$', 'c') AS dollar, regexp_like('applied\n', '^(applied|failed|timeout)\\\\z', 'c') AS z"))[0]).toEqual({ dollar: 1, z: 0 });
      expect(await refusedBy([99, ...good.slice(1)])).toBe('ER_NO_REFERENCED_ROW_2');
      expect(await ledgerRows()).toEqual([]);
    });
  });

  describe('with the ledger', () => {
    test('a CHECK still records nothing', async () => {
      const o = await run(['migrate', SCRIPT]);
      expect(o.ok).toBe(true);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      expect(await ledgerRows()).toEqual([]);
      expect(await migrated()).toEqual([]);
    });

    test('--apply that fails on the SECOND tenant stops there: tenant 1 migrated and recorded applied, the second recorded failed, the third not run', async () => {
      const o = await run(['migrate', SCRIPT, '--apply'], { env: { TEN_MIGRATE_FIXTURE_FAIL_ON: A } });
      expect(reached(o).map((x) => x.slice(0, 2))).toEqual([['4lsg', SRC], ['acme', A]]);
      expect(o.lines).toContain('[acme] the fixture was told to fail on this schema');                    // the child's stderr, prefixed
      expect(o.last).toBe(`NO-GO — ${SCRIPT} exited 1 on tenant 2 (acme) (recorded). Ran before it: 4lsg. Not run: birch. Read the lines above, fix it, then resume: ${BASE} migrate ${SCRIPT} --from acme --apply${TAIL}`);
      expect(await migrated()).toEqual([SRC]);
      expect(await ledgerRows()).toEqual([
        { tenant_id: 1, script: SCRIPT, script_sha256: SHA, args: null, outcome: 'applied', exit_code: 0, last_line: 'GO — column added.' },
        { tenant_id: 2, script: SCRIPT, script_sha256: SHA, args: null, outcome: 'failed', exit_code: 1, last_line: 'NO-GO — refused on this schema. Nothing was changed.' },
      ]);
      const [t] = await rows(`SELECT MIN(TIMESTAMPDIFF(SECOND, started_at, finished_at)) AS ran, MAX(ABS(TIMESTAMPDIFF(SECOND, finished_at, UTC_TIMESTAMP()))) AS ago FROM \`${MASTER}\`.tenant_migrations`);
      expect(Number(t.ran)).toBeGreaterThanOrEqual(0);
      expect(Number(t.ago)).toBeLessThan(120);                                                            // UTC, as the column says
      expect((await rows('SELECT IS_FREE_LOCK(?) AS free', [`yc_provision:${MASTER}`]))[0].free).toBe(1);
    });

    test('status and migrations, mid-way: the failed run is shown, and who is behind', async () => {
      const st = await run(['status', 'acme']);
      expect(st.lines.filter((l) => /migration/.test(l))).toEqual([expect.stringMatching(new RegExp(`^  migration ${SCRIPT.replace(/[.]/g, '\\.')}: failed  \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\dZ$`))]);
      expect((await run(['status', 'birch'])).lines.filter((l) => /migration/.test(l))).toEqual(['  migrations: none recorded']);
      const m = await run(['migrations']);
      expect(m.text).toContain(`  ! BEHIND on ${SCRIPT} (applied on 4lsg): acme — its last run failed; birch — no run recorded`);
      expect(m.last).toBe(`NO-GO — 1 script(s) are applied on one tenant and not on another (above). Nothing was changed. Next: ${BASE} migrate ${SCRIPT} --only acme${TAIL}`);
      expect([...st.sent, ...m.sent].filter((s) => !READ.test(s))).toEqual([]);
    });

    test('--from resumes at that tenant: the two that were left are migrated and recorded; tenant 1 is not run again', async () => {
      const o = await run(['migrate', SCRIPT, '--from', 'acme', '--apply']);
      expect(reached(o).map((x) => x.slice(0, 2))).toEqual([['acme', A], ['birch', B]]);
      expect(o.text).toContain('  not in this run (before --from): 4lsg');
      expect(o.last).toBe(`GO — ${SCRIPT} applied on 2 tenant(s): acme, birch. Next: ${BASE} migrations --script ${SCRIPT}${TAIL}`);
      expect(await migrated()).toEqual([A, B, SRC].sort());
      expect((await ledgerRows()).map((r) => [r.tenant_id, r.outcome, r.exit_code])).toEqual([[1, 'applied', 0], [2, 'failed', 1], [2, 'applied', 0], [3, 'applied', 0]]);
    });

    test('a second --apply is a clean GO — the script says nothing is left — and adds a row per tenant; what is handed on after -- reaches the script and the ledger', async () => {
      const o = await run(['migrate', SCRIPT, '--apply', '--', '--note', 'again']);
      expect(reached(o)).toEqual([['4lsg', SRC, CONFIG.port, '["--note","again"]'], ['acme', A, CONFIG.port, '["--note","again"]'], ['birch', B, CONFIG.port, '["--note","again"]']]);
      expect(o.lines.filter((l) => /^\[\w+\] GO — /.test(l))).toEqual(['[4lsg] GO — nothing to do.', '[acme] GO — nothing to do.', '[birch] GO — nothing to do.']);
      expect(o.last).toBe(`GO — ${SCRIPT} applied on 3 tenant(s): 4lsg, acme, birch. Next: ${BASE} migrations --script ${SCRIPT}${TAIL}`);
      const all = await ledgerRows();
      expect(all).toHaveLength(7);
      expect(all.slice(4)).toEqual([1, 2, 3].map((id) => ({ tenant_id: id, script: SCRIPT, script_sha256: SHA, args: '["--note","again"]', outcome: 'applied', exit_code: 0, last_line: 'GO — nothing to do.' })));
      expect(await migrated()).toEqual([A, B, SRC].sort());
    });

    test('status shows the newest rows first; migrations: nobody is behind', async () => {
      const st = await run(['status', 'acme']);
      expect(st.lines.filter((l) => /migration/.test(l)).map((l) => l.replace(/  \d{4}-.*$/, ''))).toEqual([`  migration ${SCRIPT}: applied`, `  migration ${SCRIPT}: applied`, `  migration ${SCRIPT}: failed`]);
      const m = await run(['migrations', '--script', 'addColumn.js']);
      expect(m.last).toBe(`GO — 1 script(s) recorded applied (${SCRIPT} only) on 3 live tenant(s); none is behind. Next: ${BASE} list${TAIL}`);
      expect(m.text).toMatch(new RegExp(`  tenant 3 \\(birch\\), suspended: 1 script\\(s\\) recorded\\n    ${SCRIPT.replace(/[.]/g, '\\.')}  applied  \\S+ \\S+Z  sha256 ${SHA.slice(0, 12)}…`));
      expect(m.sent.filter((s) => !READ.test(s))).toEqual([]);
    });

    test('a tenant that goes live later is behind until it is migrated alone with --only', async () => {
      await root.query(`UPDATE \`${MASTER}\`.tenants SET status = 'active' WHERE id = 4`);
      const behind = await run(['migrations']);
      expect(behind.text).toContain(`  ! BEHIND on ${SCRIPT} (applied on 4lsg, acme, birch): elm — no run recorded`);
      expect(behind.last).toBe(`NO-GO — 1 script(s) are applied on one tenant and not on another (above). Nothing was changed. Next: ${BASE} migrate ${SCRIPT} --only elm${TAIL}`);
      const o = await run(['migrate', SCRIPT, '--only', 'elm', '--apply']);
      expect(reached(o).map((x) => x.slice(0, 2))).toEqual([['elm', C]]);
      expect(o.last).toBe(`GO — ${SCRIPT} applied on 1 tenant(s): elm. Next: ${BASE} migrations --script ${SCRIPT}${TAIL}`);
      expect(await migrated()).toEqual([A, B, C, SRC].sort());
      expect((await run(['migrations'])).last).toBe(`GO — 1 script(s) recorded applied on 4 live tenant(s); none is behind. Next: ${BASE} list${TAIL}`);
      expect((await ledgerRows()).map((r) => r.tenant_id)).toEqual([1, 2, 2, 3, 1, 2, 3, 4]);
    });
  });

  describe('a real signal to the runner', () => {
    test('SIGTERM to the command line while a script runs: the script\'s process is gone, its row says failed and interrupted, the lock is free, NO-GO names the resume command, exit 1', async () => {
      const HANG = 'scripts/hang.js';
      const runner = childProcess.spawn(process.execPath, [path.join(ROOT, 'runCli.js'), 'migrate', HANG, '--only', 'acme', '--apply', '--timeout', '120', '--master', MASTER], {
        cwd: ROOT, env: shell(), stdio: ['ignore', 'pipe', 'pipe'],
      });
      processes.push(runner);
      let out = '';
      for (const pipe of [runner.stdout, runner.stderr]) { pipe.setEncoding('utf8'); pipe.on('data', (d) => { out += d; }); }
      const ended = new Promise((resolve) => runner.on('close', (code, signal) => resolve({ code, signal })));
      // every wait here is bounded
      const until = async (probe, ms, what) => {
        const stop = Date.now() + ms;
        for (;;) {
          const v = await probe();
          if (v) return v;
          if (Date.now() > stop) throw new Error(`not within ${ms} ms: ${what}\n${out}`);
          await sleep(50);
        }
      };
      const m = await until(() => /^\[acme\] hanging on (\S+) \(port (\d+), apply\) pid (\d+)$/m.exec(out), 30000, 'the script\'s first line');
      expect([m[1], Number(m[2])]).toEqual([A, CONFIG.port]);
      const pid = Number(m[3]);
      processes.push(pid);
      expect(alive(pid)).toBe(true);
      expect((await rows('SELECT IS_FREE_LOCK(?) AS free', [`yc_provision:${MASTER}`]))[0].free).toBe(0);  // the run holds the registry lock
      const before = (await ledgerRows()).length;

      runner.kill('SIGTERM');
      const end = await Promise.race([ended, sleep(20000).then(() => 'the runner did not end within 20 s')]);
      expect(end).toEqual({ code: 1, signal: null });                                                     // it ended ITSELF, with its verdict — it was not killed
      await until(() => !alive(pid), 5000, 'the script\'s process gone');
      expect(out).toContain('  ! SIGTERM received — stopping the running script; no further tenant is started');
      expect(out.trimEnd().split('\n').pop()).toBe(`NO-GO — the runner received SIGTERM while ${HANG} ran on tenant 2 (acme): the script was stopped (recorded as failed); a statement it had already sent may still finish on the server. Ran before it: none. Not run: none. Resume: ${BASE} migrate ${HANG} --only acme --apply --timeout 120${TAIL}`);
      const all = await ledgerRows();
      expect(all).toHaveLength(before + 1);
      expect(all[all.length - 1]).toEqual({
        tenant_id: 2, script: HANG, script_sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, HANG))).digest('hex'), args: null,
        outcome: 'failed', exit_code: null, last_line: 'interrupted: the runner received SIGTERM and stopped the script',
      });
      expect((await rows('SELECT IS_FREE_LOCK(?) AS free', [`yc_provision:${MASTER}`]))[0].free).toBe(1);
    }, 90000);
  });

  describe('a registry made today', () => {
    test('scripts/ycMasterCreate.js creates tenant_migrations with the other tables: complete, nothing owed', async () => {
      const plan = await script(master, { masterDb: FRESH, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(plan.text).toContain('  would: create table tenant_migrations');
      const o = await script(master, { apply: true, masterDb: FRESH, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(o.last).toMatch(new RegExp(`^GO — ${FRESH} is complete \\(\\d+ statement\\(s\\) ran, end state verified\\)\\.`));
      expect(o.r.owed).toBeUndefined();
      expect(o.sent.filter((s) => /^CREATE TABLE/.test(s)).map((s) => /^CREATE TABLE `[^`]+`\.`([^`]+)`/.exec(s)[1])).toEqual(['tenants', 'tenant_hosts', 'tenant_credentials', 'tenant_migrations']);
      expect(await master.shapeFaults(root, FRESH, 'tenant_migrations')).toEqual([]);
      const show = (schema) => rows(`SHOW CREATE TABLE \`${schema}\`.tenant_migrations`).then((r) => r[0]['Create Table'].replace(/ AUTO_INCREMENT=\d+/, '').split(schema).join('m'));
      expect(await show(FRESH)).toBe(await show(MASTER));                                                 // the same table by either script
      const again = await script(mig, { masterDb: FRESH });
      expect(again.last).toBe(`GO — ${FRESH}.tenant_migrations is complete (nothing to do). Next: node scripts/tenants.js migrations --master ${FRESH}`);
    });
  });

  test('no server global was changed, and nothing of the migration is outside the tenants\' schemas', async () => {
    expect((await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v).toBe(revokesBefore);
    expect(await migrated()).toEqual([A, B, C, SRC].sort());
    expect((await rows(`SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND COLUMN_NAME = 'added_by_fixture'`, [ELSE]))[0].n).toBe(0);
  });
});
