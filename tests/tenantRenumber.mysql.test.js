// tests/tenantRenumber.mysql.test.js
//
/**
 * Tenancy R0 on a REAL MySQL, in two parts.
 *
 * PART ONE — scripts/ycMasterRenumber.js alone, on a registry built from the
 * real DDL (scripts/ycMasterCreate.js, scripts/ycMasterProvisioningLedger.js)
 * and filled by hand: a tenant moves to a free id with every child row, in one
 * transaction; every refusal; a failure injected at each point of the
 * transaction rolls back to the exact prior state; a child table the script
 * never heard of is discovered and moved, a column it cannot place is refused;
 * the column COMMENT step.
 *
 * PART TWO — THE CUTOVER, as one story, with the real code throughout:
 *   (a) today's world: the firm is tenant 1, env IMPLICIT_TENANT_ID unset;
 *   (b) renumber 1 → 3: a process that still takes tenant 1 for the wired
 *       tenant is refused its registry load (the cutover window);
 *   (c) a fresh process with IMPLICIT_TENANT_ID=3 loads rows 2 and 3 — no
 *       platform tenant yet;
 *   (d) the platform tenant is provisioned at --id 1 by scripts/tenants.js
 *       (provision → its three accounts → store-credentials → activate);
 *   (e) the same fresh process now has three tenants: tenant 1 is an ordinary
 *       tenant with its own accounts on its own schema and its own host, the
 *       wired tenant is 3 on the environment's accounts, tenant 2 is untouched;
 *   (f) the command line: canary order 3, 1, 2; the five verbs the wired
 *       tenant is refused are refused to 3 and open to 1; a shell that lacks
 *       IMPLICIT_TENANT_ID is refused every verb but `list`;
 *   (g) the way back: 3 → 1 is refused while a row 1 exists, and works once
 *       the platform tenant's rows are removed.
 * "A fresh process" is tests/fixtures/tenR0/spineChild.js under plain node:
 * lib/tenant.js reads IMPLICIT_TENANT_ID when it is loaded, and under jest
 * lib/tenantRegistry.js opens no pool. The command line runs in this process,
 * each phase on a fresh copy of the modules (jest.resetModules) with the
 * environment of that phase.
 *
 * ── GATED ON YC_TEN_R0_MYSQL_URL — SKIPPED OTHERWISE ───────────────────────
 *   YC_TEN_R0_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_r0_master_test \
 *     npx jest tests/tenantRenumber.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * 3306, a database ending in _test): on a dev machine 127.0.0.1:3306 is
 * production. Scratch server: MySQL 8.4, root, the named time zones loaded.
 * No server global is changed (partial_revokes is read at the start and at
 * the end and must not move; the accounts' grants are written the way the
 * server reads a schema name while it is 0, and the suite waits for 0).
 *
 * Created and dropped by the suite, all named from the URL's database
 * (`<p>_master_test` → prefix `<p>`): the registry (the URL's), `<p>_mech_test`
 * (part one's registry), `<p>_src_test` (the firm), `<p>_demo_test`,
 * `<p>_plat_test` (built by the real provision()), `<p>_else_test`; accounts
 * `<p>_registry`, `<p>_env_app` and `<p>_t<id>_<role>`. Host names are made-up
 * `.example.test` names. Passwords and the key are random per run.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_R0_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_R0_MYSQL_URL) {
  console.warn(`[tenantRenumber.mysql] YC_TEN_R0_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

// the wired tenant's own pools are never built in this process (their env would dial the developer's proxy)
jest.mock('../startup/db', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbMaster', () => { throw new Error('not in this suite'); });
jest.mock('dotenv', () => ({ config: () => ({}) }));

jest.setTimeout(300000);

gated('renumbering a tenant, and the cutover to a platform tenant, on a real engine', () => {
  const mysql = require('mysql2/promise');
  // jest runs this callback even when the suite is skipped (to collect the
  // tests): nothing here may read the vetted config unless there is one.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_master_test' };
  const MASTER = CONFIG.database;
  const P = MASTER.replace(/_master_test$/, '').replace(/_test$/, '');
  const db = (x) => `${P}_${x}_test`;
  const MECH = db('mech'); const SRC = db('src'); const DEMO = db('demo'); const PLAT = db('plat'); const ELSE = db('else');
  const ALL_DBS = [MASTER, MECH, SRC, DEMO, PLAT, ELSE];
  const ACCOUNT_LIKE = `${P.replace(/_/g, '\\_')}\\_%`;
  const PFX = `${P}_t`;                       // accounts <p>_t<id>_<role>
  const REGISTRY_USER = `${P}_registry`;
  const ENV_USER = `${P}_env_app`;
  const ZONE = 'platform.example.test';
  const HOST = { firm: 'firm.platform.example.test', demo: 'demo.platform.example.test', admin: 'admin.platform.example.test', nobody: 'nobody.example.test' };
  const CHILD = path.join(__dirname, 'fixtures', 'tenR0', 'spineChild.js');
  const FIXTURES = path.join(__dirname, 'fixtures', 'tenMigrate');
  const SCRIPT = 'scripts/addColumn.js';
  const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
  const secret = (n = 18) => crypto.randomBytes(n).toString('hex');
  const PW = { registry: secret(), env: secret(), 1: { app: secret(), ro: secret(), report: secret() }, 2: { app: secret(), ro: secret(), report: secret() }, operator: `Op-${secret(12)}` };
  const KEY = crypto.randomBytes(32).toString('base64');
  const BASE = 'node scripts/tenants.js';
  const TAIL = ` --master ${MASTER}`;
  const READ = /^\s*(SELECT|SHOW)\b/i;
  const ENV_KEYS = ['IMPLICIT_TENANT_ID', 'TENANT_SLUG', 'database', 'MASTER_CREDENTIALS_KEY', 'MASTER_DATABASE', 'DOC_BUCKET'];
  const envBefore = {};
  let root; let other; let tmpDir; let envFile; let revokesBefore;
  const rows = async (sql, params) => (await root.query(sql, params))[0];
  const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

  /** Every row of every table of a registry, as text, in a fixed order — what "the exact prior state" is compared by. */
  async function snapshot(reg) {
    const tables = (await rows('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name', [reg])).map((r) => r.t);
    const out = {};
    for (const t of tables) {
      const cols = (await rows('SELECT column_name AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position', [reg, t])).map((r) => r.c);
      const list = cols.map((c) => `CAST(\`${c}\` AS CHAR) AS \`${c}\``).join(', ');
      const got = await rows(`SELECT ${list} FROM \`${reg}\`.\`${t}\``);
      out[t] = got.map((r) => JSON.stringify(cols.map((c) => r[c]))).sort();
    }
    return out;
  }
  /** A snapshot with one tenant's id written as another, in the columns that hold a tenant id. */
  function renumbered(snap, from, to, idColumns) {
    const out = {};
    for (const [t, list] of Object.entries(snap)) {
      const at = idColumns[t];
      out[t] = list.map((line) => { const v = JSON.parse(line); if (at !== undefined && v[at] === String(from)) v[at] = String(to); return JSON.stringify(v); }).sort();
    }
    return out;
  }
  const fkChecks = async (conn) => Number((await conn.query('SELECT @@SESSION.foreign_key_checks AS v'))[0][0].v);

  /** A connection that records what is sent. */
  function wire(conn) {
    const sent = [];
    return { sent, query: async (a, ...rest) => { sent.push((typeof a === 'string' ? a : a.sql).trim()); return conn.query(a, ...rest); } };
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
  const renumber = () => require('../scripts/ycMasterRenumber');

  /** A phase: the environment a process of that phase has, and fresh copies of every module that reads it at load. */
  function phase(implicitId) {
    if (implicitId === undefined) delete process.env.IMPLICIT_TENANT_ID; else process.env.IMPLICIT_TENANT_ID = String(implicitId);
    jest.resetModules();
    return require('../lib/tenant').rules.IMPLICIT_ID;
  }
  /** The command line, as a person runs it in the current phase — real connection, real spawn. */
  async function run(argv, { env = {}, stdin, conn = root } = {}) {
    const cli = require('../scripts/tenants');
    const lines = [];
    const cut = argv.indexOf('--');
    const head = cut < 0 ? argv : argv.slice(0, cut);
    const handed = cut < 0 ? [] : argv.slice(cut);
    const w = wire(conn);
    const r = await cli.main([...head, '--master', MASTER, ...handed], {
      conn: w, log: (l) => lines.push(String(l)), spawn: childProcess.spawn, root: FIXTURES, graceMs: 2000,
      env: { PATH: process.env.PATH, PLATFORM_APP_ZONE: ZONE, TENANT_ACCOUNT_PREFIX: PFX, database: SRC, TEN_MIGRATE_FIXTURE_ENV: envFile, admin_host: CONFIG.host, admin_port: String(CONFIG.port), admin_user: CONFIG.user, admin_password: CONFIG.password, ...env },
      cipher: require('../lib/masterCredentials'), login: cli.connectLogin({ host: CONFIG.host, port: CONFIG.port }),
      readStdin: async () => { if (stdin === undefined) throw new Error('stdin must not be read'); return stdin; },
    });
    const verdicts = lines.filter((l) => /^\n(GO|NO-GO) — /.test(l));
    expect(verdicts).toHaveLength(1);
    expect(lines[lines.length - 1]).toBe(verdicts[0]);
    expect(r.ok).toBe(/^\nGO — /.test(verdicts[0]));
    return { ok: r.ok, last: verdicts[0].trim(), sent: w.sent, text: lines.join('\n'), lines };
  }
  /** The fresh process: the real spine under plain node, with the environment given. → what it printed */
  function fresh(extra = {}) {
    const r = childProcess.spawnSync(process.execPath, [CHILD], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 90000,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'UTC',
        TEN_R0_DB_HOST: CONFIG.host, TEN_R0_DB_PORT: String(CONFIG.port), TEN_R0_HOSTS: Object.values(HOST).join(','),
        host: CONFIG.host, database: SRC, user: ENV_USER, password: PW.env, TENANT_SLUG: '4lsg',
        MASTER_DATABASE: MASTER, MASTER_DB_USER: REGISTRY_USER, MASTER_DB_PASSWORD: PW.registry, MASTER_CREDENTIALS_KEY: KEY,
        ...extra,
      },
    });
    const line = String(r.stdout).split('\n').find((l) => l.startsWith('TEN_R0 '));
    if (!line) throw new Error(`the child printed no answer (exit ${r.status}, signal ${r.signal}):\n${String(r.stderr).slice(-2000)}`);
    return JSON.parse(line.slice('TEN_R0 '.length));
  }
  async function dropAccounts() {
    const users = await rows('SELECT user AS u, host AS h FROM mysql.user WHERE user LIKE ?', [ACCOUNT_LIKE]);
    for (const a of users) await root.query('DROP USER IF EXISTS ?@?', [a.u, a.h]);
  }
  /** Another suite flips partial_revokes for a moment; a database GRANT with an escaped `_` matches nothing while it is 1. Read, never set. */
  async function waitForPlainGrants() {
    const until = Date.now() + 120000;
    for (;;) {
      if (Number((await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v) === 0) return;
      if (Date.now() >= until) throw new Error('@@partial_revokes did not come back to 0 within 120 s');
      await sleep(5000);
    }
  }
  /** The CREATE USER / GRANT lines a provision printed, run as root with the passwords given. */
  async function runPrinted(lines, passwords) {
    const printed = lines.filter((l) => /^ {2}(CREATE USER|GRANT) .*;$/.test(l));
    if (printed.filter((l) => /CREATE USER/.test(l)).length !== 3) throw new Error('provision did not print three CREATE USER statements');
    await waitForPlainGrants();
    for (const st of printed) await root.query(st.trim().replace(/;$/, '').replace(/'<a new password for the (app|ro|report) account>'/, (_m, role) => `'${passwords[role]}'`));
  }

  beforeAll(async () => {
    for (const k of ENV_KEYS) envBefore[k] = process.env[k];
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.MASTER_CREDENTIALS_KEY = KEY;
    root = await mysql.createConnection(server);
    other = await mysql.createConnection(server);
    revokesBefore = Number((await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v);
    await waitForPlainGrants();
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
    await dropAccounts();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ten-r0-twin-'));
    envFile = path.join(tmpDir, 'child.env');
    fs.writeFileSync(envFile, `database=${ELSE}\n`);
  });

  afterAll(async () => {
    for (const k of ENV_KEYS) { if (envBefore[k] === undefined) delete process.env[k]; else process.env[k] = envBefore[k]; }
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (other) await other.end().catch(() => {});
    if (!root) return;
    const left = {};
    try {
      await dropAccounts();
      for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
      left.accounts = await rows('SELECT user AS u FROM mysql.user WHERE user LIKE ?', [ACCOUNT_LIKE]);
      left.schemas = await rows('SELECT schema_name AS s FROM information_schema.schemata WHERE schema_name IN (?)', [ALL_DBS]);
      left.revokes = Number((await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v);
    } finally { await root.end(); }
    if (left.accounts.length || left.schemas.length) throw new Error(`tenantRenumber.mysql left something on the server: ${JSON.stringify(left)}`);
    if (left.revokes !== revokesBefore) throw new Error('partial_revokes moved during the suite');
  });

  // ══ PART ONE ═══════════════════════════════════════════════════════════════
  describe('scripts/ycMasterRenumber.js: one tenant to a free id, in one transaction', () => {
    const M = `\`${MECH}\``;
    const IDS = { tenants: 0, tenant_hosts: 1, tenant_credentials: 0, tenant_migrations: 1, tenant_provisioning_steps: 0 };
    const SHA = 'a'.repeat(64);
    const again = (from, to) => `node scripts/ycMasterRenumber.js ${from} ${to} --database ${MECH}`;
    const LIST = `node scripts/tenants.js list --master ${MECH}`;
    // what every last line says first while the registry holds the tenant under the new id
    const TELL = (to) => `FIRST, if tenant ${to} is the environment-wired tenant: set IMPLICIT_TENANT_ID=${to} on the service NOW (until then its registry loads are refused and no new instance starts — ref/TENANCY_RUNBOOK.md "Renumbering a tenant / the platform tenant") and in this shell's .env; then ${LIST}`;
    let start;
    let OLD_SQL;
    const commentOf = async () => (await renumber().inspect(root, { masterDb: MECH, from: 1, to: 3 })).comment;
    /** The COMMENT of tenants.id as a registry made before R0 has it. */
    const oldComment = async () => { await root.query(OLD_SQL); };
    /** A connection that does `at(sql)` in place of sending a statement when it answers something. */
    const tampered = (at) => ({ query: async (a, ...rest) => { const did = await at(typeof a === 'string' ? a : a.sql); if (did === undefined) return root.query(a, ...rest); return did; } });

    beforeAll(async () => {
      phase(undefined);
      const master = require('../scripts/ycMasterCreate');
      const ledger = require('../scripts/ycMasterProvisioningLedger');
      const R = renumber();
      await root.query(`CREATE DATABASE ${M} DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
      // the registry as it was MADE: the COMMENT of tenants.id still says the id never changes
      const OLD = master.TENANT_ID_COMMENT_BEFORE;
      for (const [t, sql] of master.ddl(M)) {
        if (t !== 'tenants') { await root.query(sql); continue; }
        if (sql.split(master.TENANT_ID_COMMENT).length !== 2) throw new Error('the tenants statement does not hold the id COMMENT once');
        if (!OLD.includes(R.OLD_COMMENT_MARK)) throw new Error('the old words are not the script\'s mark');
        await root.query(sql.replace(master.TENANT_ID_COMMENT, OLD));
      }
      OLD_SQL = R.commentSql(M).replace(master.TENANT_ID_COMMENT, OLD);
      if (OLD_SQL === R.commentSql(M)) throw new Error('the statement does not hold the new COMMENT');
      await root.query(ledger.ddl(M));
      await root.query(`INSERT INTO ${M}.tenants (id, slug, db_name, status, credential_ref, schema_version, doc_bucket, uploads_bucket, archive_bucket, created_at, updated_at) VALUES
        (1, '4lsg', 'firm_one', 'active', NULL, 'v7', 'lsg-yc-docs-one', 'uploads.one.example.test', 'one-comms-archive', '2026-01-02 03:04:05', '2026-02-03 04:05:06'),
        (2, 'demo', 'firm_two', 'suspended', NULL, NULL, 'lsg-yc-docs-two', 'uploads.two.example.test', NULL, '2026-03-04 05:06:07', NULL),
        (5, 'elm', 'firm_five', 'provisioning', NULL, NULL, NULL, NULL, NULL, '2026-04-05 06:07:08', NULL)`);
      await root.query(`INSERT INTO ${M}.tenant_hosts (hostname, tenant_id, role, kind, status, verified_at, created_at, updated_at) VALUES
        ('one.example.test', 1, 'app', 'custom', 'active', '2026-01-03 00:00:00', '2026-01-02 03:04:05', '2026-01-09 09:09:09'),
        ('old.one.example.test', 1, 'public', 'custom', 'off', NULL, '2026-01-02 03:04:06', NULL),
        ('two.example.test', 2, 'app', 'custom', 'active', NULL, '2026-03-04 05:06:07', '2026-03-05 01:01:01')`);
      await root.query(`INSERT INTO ${M}.tenant_credentials (tenant_id, role, username, password_enc, created_at, updated_at) VALUES
        (2, 'app', 'yc_t2_app', 'not-a-real-ciphertext-a', '2026-03-04 06:00:00', NULL), (2, 'ro', 'yc_t2_ro', 'not-a-real-ciphertext-b', '2026-03-04 06:00:01', '2026-03-06 06:00:00')`);
      await root.query(`INSERT INTO ${M}.tenant_migrations (tenant_id, script, script_sha256, args, outcome, exit_code, last_line, started_at, finished_at) VALUES
        (1, 'scripts/a.js', ?, NULL, 'applied', 0, 'GO', '2026-05-01 00:00:00', '2026-05-01 00:00:02'),
        (2, 'scripts/a.js', ?, '["--x"]', 'failed', 1, 'NO-GO', '2026-05-01 00:00:03', '2026-05-01 00:00:04'),
        (1, 'scripts/b.js', ?, NULL, 'timeout', NULL, NULL, '2026-05-02 00:00:00', '2026-05-02 00:10:00')`, [SHA, SHA, SHA]);
      await root.query(`INSERT INTO ${M}.tenant_provisioning_steps (tenant_id, step, status, started_at, finished_at, detail) VALUES
        (1, 'validate', 'done', '2026-01-02 03:00:00', '2026-01-02 03:00:01', '{"n": 1}'), (1, 'verify', 'done', '2026-01-02 03:01:00', '2026-01-02 03:01:01', NULL),
        (2, 'validate', 'done', '2026-03-04 05:00:00', '2026-03-04 05:00:01', NULL), (5, 'registry', 'running', '2026-04-05 06:07:08', NULL, NULL)`);
      start = await snapshot(MECH);
    });

    test('what it discovers: the four child tables, from the engine\'s own description of the foreign keys', async () => {
      const st = await renumber().inspect(root, { masterDb: MECH, from: 1, to: 3 });
      expect(st.problems).toEqual([]);
      expect(st.state).toBe('move');
      expect(st.children.map((c) => [c.table, c.column, c.rows]).sort()).toEqual([['tenant_credentials', 'tenant_id', 0], ['tenant_hosts', 'tenant_id', 2], ['tenant_migrations', 'tenant_id', 2], ['tenant_provisioning_steps', 'tenant_id', 2]]);
      expect(st.onUpdate).toEqual(['updated_at']);
      expect(st.comment).toBe('old');
    });

    test('the engine refuses the plain way, both ways round — why the script inserts, moves and deletes', async () => {
      await expect(root.query(`UPDATE ${M}.tenants SET id = 3 WHERE id = 1`)).rejects.toMatchObject({ code: 'ER_ROW_IS_REFERENCED_2' });
      await expect(root.query(`UPDATE ${M}.tenant_hosts SET tenant_id = 3 WHERE tenant_id = 1`)).rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' });
      expect(await snapshot(MECH)).toEqual(start);
    });

    test('CHECK reads only, and says what it would do', async () => {
      const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3 });
      expect(o.last).toBe(`GO — 2 step(s) to run, nothing changed yet. Next: ${again(1, 3)} --apply`);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      expect(o.text).toContain('  would: move tenant 1 (4lsg, active) to id 3, in one transaction');
      expect(o.text).toContain('    tenant_hosts.tenant_id: 2 row(s)');
      expect(o.text).toContain('  would: replace it — the COMMENT of tenants.id still says the id never changes and that 1 is the first firm');
      expect(o.text).toContain('refuses every registry load (slug_taken)');
      expect(o.text).not.toContain('firm_one');
      expect(await snapshot(MECH)).toEqual(start);
    });

    test('every refusal, with nothing written', async () => {
      const R = renumber();
      const refusals = [
        [2, 4, /^NO-GO — 1 problem\(s\) above/, 'tenant 2 (demo) has 2 stored credential(s): each is encrypted bound to the tenant id'],
        [1, 2, /^NO-GO — 1 problem\(s\) above/, 'tenant id 2 is taken (demo) — a tenant is moved to a FREE id only'],
        [9, 8, /^NO-GO — 1 problem\(s\) above/, `tenant 9 is not on the registry ${MECH} (and neither is tenant 8)`],
        [5, 6, /^NO-GO — 1 problem\(s\) above/, 'tenant 5 (elm) is still being provisioned — finish or abandon that first'],
      ];
      for (const [from, to, last, said] of refusals) {
        for (const apply of [false, true]) {
          const o = await script(R, { masterDb: MECH, from, to, apply });
          expect(o.last).toMatch(last);
          expect(o.text).toContain(said);
          expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
        }
      }
      expect(R.parseArgs(['1', '1'])).toEqual({ error: '<from> and <to> are the same id' });
      expect(R.parseArgs(['1'])).toHaveProperty('error');
      expect(R.parseArgs(['0', '3'])).toHaveProperty('error');
      expect(R.parseArgs(['1', '3x'])).toHaveProperty('error');
      expect(R.parseArgs(['1', '3', '--force'])).toHaveProperty('error');
      expect(R.parseArgs(['1', '3', '--apply', '--database', 'reg_x'])).toEqual({ from: 1, to: 3, apply: true, masterDb: 'reg_x' });
      expect(await snapshot(MECH)).toEqual(start);
    });

    test('while scripts/tenants.js holds the registry lock: NO-GO, nothing written', async () => {
      const [[got]] = await other.query('SELECT GET_LOCK(?, 0) AS got', [`yc_provision:${MECH}`]);
      expect(Number(got.got)).toBe(1);
      try {
        const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true });
        expect(o.last).toBe(`NO-GO — nothing was changed. Run again: ${again(1, 3)} --apply`);
        expect(o.text).toContain('another run holds the provisioning lock of this registry');
      } finally { await other.query('SELECT RELEASE_LOCK(?)', [`yc_provision:${MECH}`]); }
      expect(await snapshot(MECH)).toEqual(start);
      expect(await fkChecks(root)).toBe(1);
      expect(await commentOf()).toBe('old');                             // not even the COMMENT, without the lock
    });

    test('the COMMENT comes FIRST; when it cannot be replaced nothing is moved', async () => {
      // another session's open transaction has read the table: the ALTER waits for the metadata lock, and gives up
      await other.query('START TRANSACTION');
      await other.query(`SELECT COUNT(*) FROM ${M}.tenants`);
      try {
        const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true });
        expect(o.text).toContain('  ✗ the COMMENT of tenants.id was not replaced (ER_LOCK_WAIT_TIMEOUT) — nothing was moved');
        expect(o.last).toBe(`NO-GO — the COMMENT of tenants.id was not replaced (ER_LOCK_WAIT_TIMEOUT), so nothing was moved. Run again: ${again(1, 3)}`);
        expect(o.r).toEqual({ ok: false, moved: false, pending: 2 });
        expect(o.sent.filter((s) => /^(START TRANSACTION|INSERT|UPDATE|DELETE)\b/.test(s))).toEqual([]);
      } finally { await other.query('ROLLBACK'); }
      expect(await snapshot(MECH)).toEqual(start);
      expect(await commentOf()).toBe('old');
    });

    test('a row of the tenant held by another session: the move waits its few seconds, rolls back, and says so', async () => {
      // taken once the COMMENT is through (an open transaction on a registry table would stop the ALTER itself)
      const conn = tampered(async (sql) => { if (/^START TRANSACTION/.test(sql)) { await other.query('START TRANSACTION'); await other.query(`SELECT id FROM ${M}.tenants WHERE id = 1 FOR UPDATE`); } });
      try {
        const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true }, conn);
        expect(o.text).toContain('  ✗ the move failed (ER_LOCK_WAIT_TIMEOUT)');
        expect(o.last).toBe(`NO-GO — the move failed (ER_LOCK_WAIT_TIMEOUT) and the registry is as it was: no row was changed (the column COMMENT was replaced, and stands). Run again: ${again(1, 3)}`);
        // the COMMENT went first, before the transaction was opened
        const w = o.sent.filter((s) => /^(ALTER TABLE|START TRANSACTION)/.test(s)).map((s) => s.split(' ').slice(0, 2).join(' '));
        expect(w).toEqual(['ALTER TABLE', 'START TRANSACTION']);
      } finally { await other.query('ROLLBACK'); }
      expect(await snapshot(MECH)).toEqual(start);
      expect(await fkChecks(root)).toBe(1);
      expect(await commentOf()).toBe('new');
    });

    test('a failure at ANY point of the transaction rolls back to the exact prior state; foreign_key_checks stays 1', async () => {
      const points = ['after-insert', 'after-child:tenant_hosts', 'after-child:tenant_migrations', 'after-child:tenant_provisioning_steps', 'after-child:tenant_credentials', 'after-delete', 'after-restore', 'before-commit'];
      const seen = new Set();
      for (const point of points) {
        const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true, inject: (p) => { seen.add(p); if (p === point) throw Object.assign(new Error('injected'), { code: 'INJECTED' }); } });
        expect(o.text).toContain('  ✗ the move failed (INJECTED) — rolled back');
        expect(o.last).toBe(`NO-GO — the move failed (INJECTED) and the registry is as it was: no row was changed. Run again: ${again(1, 3)}`);
        expect(await snapshot(MECH)).toEqual(start);
        expect(await fkChecks(root)).toBe(1);
        expect(o.sent.filter((s) => /foreign_key_checks\s*=\s*0/i.test(s))).toEqual([]);
        expect(o.sent.filter((s) => /^(ALTER|CREATE|DROP|TRUNCATE|RENAME)\b/i.test(s))).toEqual([]);   // the COMMENT is the current one already
        expect(o.sent.filter((s) => /^(COMMIT|ROLLBACK)/.test(s))).toEqual(['ROLLBACK']);
      }
      expect([...seen].sort()).toEqual([...points].sort());          // every point named above exists in the script
    });

    test('the id asked for is read again under the lock: a tenant that took it since the check stops the move by this script\'s own word', async () => {
      const conn = tampered(async (sql) => { if (/^START TRANSACTION/.test(sql)) await other.query(`INSERT INTO ${M}.tenants (id, slug, db_name, status) VALUES (3, 'late', 'firm_late', 'active')`); });
      try {
        const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true }, conn);
        expect(o.text).toContain('  ✗ the move failed (TO_TAKEN) — rolled back');       // not the engine's ER_DUP_ENTRY at the INSERT
        expect(o.last).toBe(`NO-GO — the move failed (TO_TAKEN) and the registry is NOT as it was read before — read it. Run again: ${again(1, 3)}`);
        expect(o.sent.filter((s) => /^(INSERT|UPDATE|DELETE)\b/.test(s))).toEqual([]);
      } finally { await root.query(`DELETE FROM ${M}.tenants WHERE id = 3`); }
      expect(await snapshot(MECH)).toEqual(start);
    });

    test('a child row of ANY tenant without its parent stops the move (the engine cannot see one made with its checks off)', async () => {
      await root.query('SET SESSION foreign_key_checks = 0');
      try { await root.query(`INSERT INTO ${M}.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES ('ghost.example.test', 99, 'app', 'custom', 'off')`); } finally { await root.query('SET SESSION foreign_key_checks = 1'); }
      try {
        const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true });
        expect(o.text).toContain('  ✗ the move failed (VERIFY_ORPHANS) — rolled back');
        expect(o.last).toBe(`NO-GO — the move failed (VERIFY_ORPHANS) and the registry is as it was: no row was changed. Run again: ${again(1, 3)}`);
      } finally { await root.query(`DELETE FROM ${M}.tenant_hosts WHERE hostname = 'ghost.example.test'`); }
      expect(await snapshot(MECH)).toEqual(start);
      expect(await fkChecks(root)).toBe(1);
    });

    test('a COMMIT that does not answer is NOT KNOWN, never "rolled back": the registry is read again, or the check is named first', async () => {
      const lost = () => Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' });
      // (1) the connection is gone with the COMMIT: nothing can be read
      let dead = false;
      let o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true }, tampered(async (sql) => { if (dead || /^COMMIT/.test(sql)) { dead = true; throw lost(); } }));
      await root.query('ROLLBACK');                                    // the stand-in never sent it: this run's transaction is still open
      await root.query('SELECT RELEASE_LOCK(?)', [`yc_provision:${MECH}`]);
      expect(o.text).toContain('  ✗ COMMIT did not answer (PROTOCOL_CONNECTION_LOST) — whether it was applied is NOT known');
      expect(o.text).not.toMatch(/rolled back/);
      expect(o.last).toBe(`NO-GO — the connection failed (PROTOCOL_CONNECTION_LOST) and the registry could not be read again: whether tenant 1 is tenant 3 now is NOT KNOWN. FIRST run the check, which is read-only and says which: ${again(1, 3)} — "nothing to do" means the tenant WAS moved, and then: ${TELL(3)}`);
      expect(o.sent.filter((s) => /^ROLLBACK/.test(s))).toEqual([]);
      expect(await snapshot(MECH)).toEqual(start);
      // (2) the COMMIT was lost and the connection lives: read again, the registry is as it was
      o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true }, tampered(async (sql) => { if (/^COMMIT/.test(sql)) { await root.query('ROLLBACK'); throw lost(); } }));
      expect(o.last).toBe(`NO-GO — COMMIT did not answer (PROTOCOL_CONNECTION_LOST), and the registry, read again, is as it was: tenant 1 was not moved. Run again: ${again(1, 3)}`);
      expect(o.r).toEqual({ ok: false, moved: false, pending: 1 });
      expect(await snapshot(MECH)).toEqual(start);
      // (3) the COMMIT was applied and its answer lost: read again, the tenant IS moved — and the service comes first
      o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true, inject: (p) => { if (p === 'after-commit') throw lost(); } });
      expect(o.last).toBe(`NO-GO — COMMIT did not answer (PROTOCOL_CONNECTION_LOST), and the registry, read again, says tenant 1 IS tenant 3 now. Next: ${TELL(3)}`);
      expect(o.r).toEqual({ ok: false, moved: true, pending: 0 });
      expect(await snapshot(MECH)).toEqual(renumbered(start, 1, 3, IDS));
      expect((await script(renumber(), { masterDb: MECH, from: 3, to: 1, apply: true })).r).toEqual({ ok: true, moved: true, pending: 0 });
      expect(await snapshot(MECH)).toEqual(start);
    });

    test('1 → 3: the COMMENT, then everything of tenant 1 is tenant 3\'s, to the byte; tenant 2 and tenant 5 untouched', async () => {
      await oldComment();
      const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true });
      expect(o.last).toBe(`GO — tenant 1 is tenant 3 (4lsg); end state verified. Next: ${TELL(3)}`);
      expect(o.r).toEqual({ ok: true, moved: true, pending: 0 });
      expect(o.text).not.toContain('is free again');                  // tenant 5 is above the id left behind
      // every row as it was — created_at, updated_at (a column that sets itself on update), the bucket — but for the id
      expect(await snapshot(MECH)).toEqual(renumbered(start, 1, 3, IDS));
      expect(o.text).toContain('  ✓ tenant 1 is tenant 3 (');
      expect(o.text).toContain('  ✓ the COMMENT of tenants.id replaced');
      // the order on the wire: the DDL first, then one transaction, DML only, the engine's checks ON
      const w = o.sent.filter((s) => !READ.test(s) || /GET_LOCK|RELEASE_LOCK/.test(s));
      const at = (re) => w.findIndex((s) => re.test(s));
      expect(w.filter((s) => /^(START TRANSACTION|COMMIT|ROLLBACK)/.test(s))).toEqual(['START TRANSACTION', 'COMMIT']);
      expect(w.filter((s) => /foreign_key_checks/.test(s) && /^SET/.test(s))).toEqual(['SET SESSION foreign_key_checks = 1']);
      expect(at(/GET_LOCK/)).toBeLessThan(at(/^ALTER TABLE/));
      expect(at(/^ALTER TABLE/)).toBeLessThan(at(/^START TRANSACTION/));
      expect(at(/^START TRANSACTION/)).toBeLessThan(at(/^INSERT INTO/));
      expect(at(/^INSERT INTO/)).toBeLessThan(at(/^UPDATE .*tenant_hosts/));
      expect(at(/^UPDATE .*tenant_hosts/)).toBeLessThan(at(/^DELETE FROM/));
      expect(at(/^DELETE FROM/)).toBeLessThan(at(/^COMMIT/));
      expect(at(/^COMMIT/)).toBeLessThan(at(/RELEASE_LOCK/));
      expect(w.filter((s) => /^(ALTER|CREATE|DROP|TRUNCATE|RENAME)\b/i.test(s))).toHaveLength(1);
      expect(w.filter((s) => /^SET SESSION (lock_wait_timeout|innodb_lock_wait_timeout) = \d+$/.test(s)).length).toBeGreaterThanOrEqual(2);
      // the comment is the one a new registry is made with, and the column is otherwise what it was
      const master = require('../scripts/ycMasterCreate');
      const [col] = await rows("SELECT column_type AS ty, is_nullable AS nul, column_key AS k, extra AS ex, column_comment AS com FROM information_schema.columns WHERE table_schema = ? AND table_name = 'tenants' AND column_name = 'id'", [MECH]);
      expect(col).toEqual({ ty: 'int unsigned', nul: 'NO', k: 'PRI', ex: '', com: master.TENANT_ID_COMMENT_TEXT });
      expect(await master.shapeFaults(root, MECH, 'tenants', master.SHAPE.tenants)).toEqual([]);
      expect(await fkChecks(root)).toBe(1);
      // no child row of any tenant lacks its parent
      for (const t of Object.keys(IDS).filter((x) => x !== 'tenants')) {
        expect(Number((await rows(`SELECT COUNT(*) AS n FROM ${M}.\`${t}\` c LEFT JOIN ${M}.tenants p ON p.id = c.tenant_id WHERE p.id IS NULL`))[0].n)).toBe(0);
      }
    });

    test('run again: nothing to do, by reads only — and the last line still names the service first', async () => {
      const now = await snapshot(MECH);
      for (const apply of [false, true]) {
        const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply });
        expect(o.last).toBe(`GO — nothing to do: tenant 3 (4lsg) is on the registry and tenant 1 is not. Next: ${TELL(3)}`);
        expect(o.text).toContain('  = tenant 1 is not on the registry and tenant 3 (4lsg) is: nothing to move');
        expect(o.text).toContain('  = the COMMENT of tenants.id is the current one');
        expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      }
      expect(await snapshot(MECH)).toEqual(now);
    });

    test('a moved tenant with the old COMMENT (a registry renumbered by an earlier build): the COMMENT alone, and every last line names the service first', async () => {
      const now = await snapshot(MECH);
      await oldComment();
      // it cannot be replaced: NO-GO, and the service is still the first thing
      await other.query('START TRANSACTION');
      await other.query(`SELECT COUNT(*) FROM ${M}.tenants`);
      try {
        const no = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true });
        expect(no.last).toBe(`NO-GO — the COMMENT of tenants.id was not replaced (ER_LOCK_WAIT_TIMEOUT), so nothing was moved; tenant 3 (4lsg) is on the registry and tenant 1 is not. Next: ${TELL(3)}`);
      } finally { await other.query('ROLLBACK'); }
      expect((await script(renumber(), { masterDb: MECH, from: 1, to: 3 })).last).toBe(`GO — 1 step(s) to run, nothing changed yet. Next: ${again(1, 3)} --apply`);
      const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true });
      expect(o.last).toBe(`GO — the COMMENT of tenants.id is replaced; tenant 3 (4lsg) is on the registry and tenant 1 is not. Next: ${TELL(3)}`);
      expect(o.r).toEqual({ ok: true, moved: false, pending: 0 });
      expect(o.sent.filter((s) => /^(START TRANSACTION|INSERT|UPDATE|DELETE)\b/.test(s))).toEqual([]);
      expect(await commentOf()).toBe('new');
      expect(await snapshot(MECH)).toEqual(now);
    });

    test('and back: 3 → 1 is the same move the other way (nothing in the script knows which tenant is which)', async () => {
      const o = await script(renumber(), { masterDb: MECH, from: 3, to: 1, apply: true });
      expect(o.r).toEqual({ ok: true, moved: true, pending: 0 });
      expect(o.sent.filter((s) => /^ALTER/.test(s))).toEqual([]);            // the comment is already the current one
      expect(o.text).not.toContain('is free again');                         // tenant 5 is above the id left behind
      expect(o.last).toBe(`GO — tenant 3 is tenant 1 (4lsg); end state verified. Next: ${TELL(1)}`);
      expect(await snapshot(MECH)).toEqual(start);
    });

    test('a child table the script never heard of is found and moved; a column it cannot place refuses the run', async () => {
      await root.query(`CREATE TABLE ${M}.tenant_notes (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, tenant_id int unsigned NOT NULL, note varchar(50), CONSTRAINT fk_tenant_notes_tenant FOREIGN KEY (tenant_id) REFERENCES ${M}.tenants (id))`);
      await root.query(`INSERT INTO ${M}.tenant_notes (tenant_id, note) VALUES (1, 'kept'), (2, 'not mine')`);
      try {
        const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true });
        expect(o.r).toEqual({ ok: true, moved: true, pending: 0 });
        expect(await rows(`SELECT tenant_id, note FROM ${M}.tenant_notes ORDER BY id`)).toEqual([{ tenant_id: 3, note: 'kept' }, { tenant_id: 2, note: 'not mine' }]);
        expect((await script(renumber(), { masterDb: MECH, from: 3, to: 1, apply: true })).r.moved).toBe(true);
      } finally { await root.query(`DROP TABLE ${M}.tenant_notes`); }
      expect(await snapshot(MECH)).toEqual(start);

      const cases = [
        [`CREATE TABLE ${M}.loose (owner_tenant_id int unsigned NOT NULL)`, `${MECH}.loose.owner_tenant_id looks like a tenant id and no foreign key on tenants.id covers it`],
        [`CREATE TABLE ${M}.by_slug (slug varchar(63) NOT NULL, CONSTRAINT fk_by_slug FOREIGN KEY (slug) REFERENCES ${M}.tenants (slug))`, 'the foreign key by_slug.slug (fk_by_slug) references tenants.slug, not tenants.id'],
      ];
      for (const [create, said] of cases) {
        await root.query(create);
        try {
          for (const apply of [false, true]) {
            const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply });
            expect(o.r.ok).toBe(false);
            expect(o.text).toContain(said);
            expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
          }
        } finally { await root.query(`DROP TABLE ${M}.${create.match(/\.(\w+) \(/)[1]}`); }
      }
      // a second UNIQUE value of a tenant: two rows of it cannot be held for a moment
      await root.query(`ALTER TABLE ${M}.tenants ADD UNIQUE KEY uq_extra (schema_version)`);
      try {
        const o = await script(renumber(), { masterDb: MECH, from: 1, to: 3, apply: true });
        expect(o.text).toContain(`${MECH}.tenants has a UNIQUE key on schema_version`);
        expect(o.r.ok).toBe(false);
      } finally { await root.query(`ALTER TABLE ${M}.tenants DROP KEY uq_extra`); }
      expect(await snapshot(MECH)).toEqual(start);
    });

    test('a schema that is no registry, and a name that is no schema: NO-GO', async () => {
      expect((await script(renumber(), { masterDb: ELSE, from: 1, to: 3 })).last).toMatch(/^NO-GO — 1 problem\(s\) above/);
      expect((await script(renumber(), { masterDb: 'Bad Name', from: 1, to: 3 })).text).toContain('is not lower-case [a-z0-9_] (1-64)');
    });
  });

  // ══ PART TWO ═══════════════════════════════════════════════════════════════
  describe('the cutover: the firm becomes tenant 3, the platform tenant takes id 1', () => {
    const S = {};

    beforeAll(async () => {
      expect(phase(undefined)).toBe(1);
      const master = require('../scripts/ycMasterCreate');
      const ledger = require('../scripts/ycMasterProvisioningLedger');
      const mig = require('../scripts/ycMasterMigrationsLedger');
      // ── the firm's schema: what the registry script and the host checks read of it, and the fixture's table ──
      for (const d of [SRC, ELSE]) {
        await root.query(`CREATE DATABASE \`${d}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
        await root.query(`CREATE TABLE \`${d}\`.ten_migrate_things (id int NOT NULL PRIMARY KEY)`);
      }
      for (const t of ['hosts', 'app_settings']) {
        const create = DUMP.match(new RegExp(`CREATE TABLE \`${t}\` \\([\\s\\S]*?\\n\\) ENGINE=[^\\n]*;`));
        if (!create) throw new Error(`ref/database.sql has no ${t} table`);
        await root.query(create[0].replace(`CREATE TABLE \`${t}\``, `CREATE TABLE \`${SRC}\`.\`${t}\``));
      }
      await root.query(`INSERT INTO \`${SRC}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES (1, ?, 'app', 1, 'active')`, [HOST.firm]);
      await root.query(`INSERT INTO \`${SRC}\`.\`app_settings\` (\`key\`, \`value\`) VALUES ('app_url', ?)`, [`https://${HOST.firm}`]);
      // ── the registry, as its three scripts make it, with the firm as tenant 1 (no IMPLICIT_TENANT_ID) ──
      const log = () => {};
      if (!(await master.run(root, { apply: true, masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE, log })).ok) throw new Error('the registry was not created');
      if (!(await ledger.run(root, { apply: true, masterDb: MASTER, log })).ok) throw new Error('the provisioning ledger was not created');
      const made = await mig.run(root, { apply: true, masterDb: MASTER, log });
      if (!made.ok) throw new Error('the migrations ledger was not there or created');
      const naming = await master.grantNaming(root);
      for (const st of master.accountStatements({ masterDb: MASTER, userName: REGISTRY_USER, userHost: '%', literal: naming.literal })) {
        await root.query(st.replace(/;$/, '').replace(/'<a new password[^']*'/, `'${PW.registry}'`));
      }
      // the service's own login — the environment's, whatever number the firm has
      await root.query('CREATE USER ?@? IDENTIFIED BY ?', [ENV_USER, '%', PW.env]);
      await root.query(`GRANT ALL PRIVILEGES ON ${master.grantDb(SRC, naming.literal)}.* TO ?@?`, [ENV_USER, '%']);
      // ── the second tenant, by the command line: provision → accounts → store-credentials → activate ──
      const p = await run(['provision', '--slug', 'demo', '--db', DEMO, '--app-host', HOST.demo, '--timezone', 'America/Chicago', '--i-know-second-row', '--apply']);
      if (!p.ok) throw new Error(`demo was not provisioned:\n${p.text}`);
      await runPrinted(p.lines, PW[2]);
      for (const argv of [['store-credentials', 'demo', '--stdin', '--apply'], ['activate', 'demo', '--apply']]) {
        const o = await run(argv, { stdin: `${PW[2].app}\n${PW[2].ro}\n${PW[2].report}\n` });
        if (!o.ok) throw new Error(`${argv[0]} demo was a NO-GO:\n${o.text}`);
      }
      await root.query(`CREATE TABLE \`${DEMO}\`.ten_migrate_things (id int NOT NULL PRIMARY KEY)`);
      // a migration recorded for both, so the firm has ledger rows to carry
      const m = await run(['migrate', SCRIPT, '--apply']);
      if (!m.ok) throw new Error(`the fixture migration did not run:\n${m.text}`);
      S.before = await snapshot(MASTER);
    });

    test('(a) today: the firm is tenant 1, the wired tenant and the platform tenant are one object; canary order 1, 2', async () => {
      const w = fresh();
      expect(w.rules).toEqual({ IMPLICIT_ID: 1, PLATFORM_ID: 1 });
      expect(w.boot).toEqual({ ok: true, live: 2 });
      expect([w.implicit, w.all, w.platform, w.platformIsImplicit]).toEqual([{ id: 1, slug: '4lsg' }, [1, 2], { id: 1, slug: '4lsg' }, true]);
      expect(w.pools).toEqual([{ tenant: 1, database: SRC, user: ENV_USER, port: CONFIG.port }, { tenant: 2, database: DEMO, user: `${PFX}2_app`, port: CONFIG.port }]);
      expect(w.owners[HOST.firm]).toEqual({ kind: 'none', tenantId: null });           // the wired tenant's names are never resolved from the registry
      expect(w.owners[HOST.demo]).toEqual({ kind: 'tenant', tenantId: 2 });
      expect(w.tokens.legacy).toEqual({ 1: true, 2: false });
      const m = await run(['migrate', SCRIPT]);
      expect(m.lines.filter((l) => /^tenant \d+ \(/.test(l.trim())).map((l) => l.trim().split(' ')[1])).toEqual(['1', '2']);
      expect(m.text).not.toContain('  order: ');
      expect((await run(['status', '4lsg'])).text).toContain("  document bucket: the service's DOC_BUCKET (tenant 1's row is not read for it)");
      // the platform tenant cannot be made while the wired tenant holds id 1
      const no = await run(['provision', '--slug', 'platform', '--db', PLAT, '--app-host', HOST.admin, '--timezone', 'America/Detroit', '--id', '1']);
      expect(no.ok).toBe(false);
      expect(no.text).toContain('the tenant id must be a whole number above 1');
      expect(no.text).toContain('the slug "platform" is the platform tenant\'s, which holds id 1 — and id 1 is the environment-wired tenant here');
      expect((await run(['provision', '--slug', 'platform', '--db', PLAT, '--app-host', HOST.admin, '--timezone', 'America/Detroit'])).ok).toBe(false);
      expect(await snapshot(MASTER)).toEqual(S.before);
    });

    test('(b) renumber 1 → 3: the registry is the same but for the id; a process that still takes tenant 1 for the wired one is refused its load', async () => {
      const o = await script(renumber(), { masterDb: MASTER, from: 1, to: 3, apply: true });
      expect(o.r).toEqual({ ok: true, moved: true, pending: 0 });
      expect(await snapshot(MASTER)).toEqual(renumbered(S.before, 1, 3, { tenants: 0, tenant_hosts: 1, tenant_credentials: 0, tenant_migrations: 1, tenant_provisioning_steps: 0 }));
      S.after = await snapshot(MASTER);
      // THE CUTOVER WINDOW: a new instance of the old revision cannot start
      const w = fresh();
      expect(w.boot).toEqual({ ok: false, code: 'TENANT_REGISTRY_BOOT_FAILED', cause: 'TENANT_REGISTRY_REFUSED', rule: 'slug_taken', tenantId: 3, health: 'TENANT_REGISTRY_REFUSED:slug_taken' });
      // (the rule is slug_taken, not implicit_missing: the row that holds the wired tenant's slug under another id is met
      // first. implicit_missing is what a process whose TENANT_SLUG is another word would say — below)
      expect(fresh({ TENANT_SLUG: 'other' }).boot).toMatchObject({ ok: false, cause: 'TENANT_REGISTRY_REFUSED', rule: 'implicit_missing', tenantId: 1 });
      expect([w.all, w.pools]).toEqual([[1], []]);                       // it never served a second tenant; it is still only itself
      // and a shell that was not told is refused every verb that judges by the wired tenant — `list` still reads
      const list = await run(['list']);
      expect(list.ok).toBe(true);
      expect(list.lines.filter((l) => /^ {2}\d/.test(l)).map((l) => l.trim().split(/\s+/).slice(0, 2).join(' '))).toEqual(['2 demo', '3 4lsg']);
      const told = `the registry ${MASTER} puts the schema this shell's environment names in \`database\` under tenant 3, and this shell takes tenant 1 for the environment-wired one: set IMPLICIT_TENANT_ID=3 in this shell, as the service has it`;
      for (const argv of [['status', '4lsg'], ['suspend', '4lsg', '--apply'], ['activate', '4lsg', '--apply'], ['set-doc-bucket', '4lsg', '--clear', '--apply'], ['operator-login', '4lsg', '--stdin', '--apply'], ['store-credentials', '4lsg', '--stdin', '--apply'], ['migrations'], ['drift'],
        ['provision', '--slug', 'acme', '--db', PLAT, '--app-host', HOST.admin, '--timezone', 'America/Detroit', '--apply']]) {
        const r = await run(argv);
        expect(r.last).toBe(`NO-GO — ${told}. Nothing was changed. Next: ${BASE} list${TAIL}`);
        expect(r.sent.filter((s) => !READ.test(s))).toEqual([]);
      }
      const mg = await run(['migrate', SCRIPT, '--apply']);
      expect(mg.last).toBe(`NO-GO — ${told}. Nothing was run.`);
      expect(mg.text).not.toContain(SRC);
      expect(await snapshot(MASTER)).toEqual(S.after);
    });

    test('(c) a fresh process with IMPLICIT_TENANT_ID=3: rows 2 and 3, the wired tenant is 3 on the environment\'s login, no platform tenant', async () => {
      const w = fresh({ IMPLICIT_TENANT_ID: '3' });
      expect(w.rules).toEqual({ IMPLICIT_ID: 3, PLATFORM_ID: 1 });
      expect(w.boot).toEqual({ ok: true, live: 2 });
      expect([w.implicit, w.all, w.platform, w.platformIsImplicit]).toEqual([{ id: 3, slug: '4lsg' }, [2, 3], null, false]);
      expect(w.pools).toEqual([{ tenant: 2, database: DEMO, user: `${PFX}2_app`, port: CONFIG.port }, { tenant: 3, database: SRC, user: ENV_USER, port: CONFIG.port }]);
      expect(w.owners[HOST.firm]).toEqual({ kind: 'none', tenantId: null });
      expect(w.owners[HOST.demo]).toEqual({ kind: 'tenant', tenantId: 2 });
      expect(w.tokens).toEqual({ stamped: { 2: 2, 3: 3 }, legacy: { 2: false, 3: true }, cross: { 2: false, 3: false } });   // a token of the firm as tenant 1 is nobody's now
      expect(w.tasks).toEqual({ 2: 'd-t2-41', 3: 'd-t3-41' });
      expect(w.loopback).toEqual({ 2: '2', 3: '3' });
      expect(w.absentTaskHeader).toEqual({ 2: { ok: false, claimed: 'none', reason: 'absent_on_named_tenant' }, 3: { ok: true, legacy: true } });
      expect(w.raised).toEqual([]);
      // garbage in the variable: the process does not start as tenant 1 by default
      for (const bad of ['three', '0', '-3', '3.0', '03', '1e1', '+3', '9007199254740993']) {
        expect(fresh({ IMPLICIT_TENANT_ID: bad }).loadError).toMatch(/^env IMPLICIT_TENANT_ID must be a positive whole number/);
      }
      // …and one that names a tenant the registry puts elsewhere is refused its load, as (b)
      expect(fresh({ IMPLICIT_TENANT_ID: '2' }).boot).toMatchObject({ ok: false, cause: 'TENANT_REGISTRY_REFUSED', rule: 'implicit_slug', tenantId: 2 });
      expect(fresh({ IMPLICIT_TENANT_ID: '7' }).boot).toMatchObject({ ok: false, cause: 'TENANT_REGISTRY_REFUSED', rule: 'slug_taken', tenantId: 3 });
      expect(fresh({ IMPLICIT_TENANT_ID: '7', TENANT_SLUG: 'other' }).boot).toMatchObject({ ok: false, cause: 'TENANT_REGISTRY_REFUSED', rule: 'implicit_missing', tenantId: 7 });
    });

    test('(d) the platform tenant is provisioned at --id 1, and only as `platform`', async () => {
      expect(phase(3)).toBe(3);
      const common = ['--db', PLAT, '--app-host', HOST.admin, '--timezone', 'America/Detroit'];
      const refusals = [
        [['--slug', 'platform', ...common], 'the slug "platform" is the platform tenant\'s: it is created with --id 1'],
        [['--slug', 'platform', ...common, '--id', '5'], 'the slug "platform" is the platform tenant\'s: it is created with --id 1'],
        [['--slug', 'acme', ...common, '--id', '1'], 'tenant id 1 is the platform tenant\'s: only the slug "platform" takes it'],
        [['--slug', 'acme', ...common, '--id', '3'], 'tenant id 3 is the environment-wired tenant\'s — it is not created or changed here'],
        [['--slug', 'acme', ...common, '--id', '0'], 'the tenant id must be a positive whole number'],
        [['--slug', 'admin', ...common, '--id', '1'], 'the slug "admin" is reserved'],
        [['--slug', 'platform', '--db', PLAT, '--app-host', HOST.firm, '--timezone', 'America/Detroit', '--id', '1'], `host ${HOST.firm} is one of tenant 3's own hosts`],
        [['--slug', 'platform', '--db', SRC, '--app-host', HOST.admin, '--timezone', 'America/Detroit', '--id', '1'], 'that slug or database is tenant 3\'s — tenant 3 is not created or changed here'],
      ];
      for (const [argv, said] of refusals) {
        const r = await run(['provision', ...argv, '--apply']);
        expect(r.ok).toBe(false);
        expect(r.text).toContain(said);
      }
      expect(await snapshot(MASTER)).toEqual(S.after);
      const p = await run(['provision', '--slug', 'platform', ...common, '--id', '1', '--apply']);
      expect(p.last).toMatch(/^GO — tenant 1 \(platform\) is provisioned, status provisioning \(\d+ step\(s\) ran, end state verified\)\. Next: create the three accounts above, then: /);
      await runPrinted(p.lines, PW[1]);
      const creds = `${PW[1].app}\n${PW[1].ro}\n${PW[1].report}\n`;
      expect((await run(['store-credentials', 'platform', '--stdin', '--apply'], { stdin: creds })).last).toMatch(/^GO — the three credentials of tenant 1 \(platform\) are stored, encrypted, and read back\./);
      expect((await run(['activate', 'platform', '--apply'])).last).toMatch(/^GO — tenant 1 \(platform\) is active \(written and read back\)\./);
      await root.query(`CREATE TABLE \`${PLAT}\`.ten_migrate_things (id int NOT NULL PRIMARY KEY)`);
      expect((await rows(`SELECT id, slug, db_name, status FROM \`${MASTER}\`.tenants ORDER BY id`)).map((r) => [r.id, r.slug, r.db_name, r.status])).toEqual([[1, 'platform', PLAT, 'active'], [2, 'demo', DEMO, 'active'], [3, '4lsg', SRC, 'active']]);
      expect((await rows(`SELECT tenant_id, role, username FROM \`${MASTER}\`.tenant_credentials WHERE tenant_id = 1 ORDER BY role`)).map((r) => r.username)).toEqual([`${PFX}1_app`, `${PFX}1_report`, `${PFX}1_ro`]);
    });

    test('(e) the same fresh process: three tenants — tenant 1 an ordinary tenant with its own accounts and host, the wired tenant 3, tenant 2 as before', async () => {
      const w = fresh({ IMPLICIT_TENANT_ID: '3' });
      expect(w.boot).toEqual({ ok: true, live: 3 });
      expect([w.implicit, w.all, w.active, w.platform, w.platformIsImplicit]).toEqual([{ id: 3, slug: '4lsg' }, [1, 2, 3], [1, 2, 3], { id: 1, slug: 'platform' }, false]);
      expect(w.pools).toEqual([
        { tenant: 1, database: PLAT, user: `${PFX}1_app`, port: CONFIG.port },
        { tenant: 2, database: DEMO, user: `${PFX}2_app`, port: CONFIG.port },
        { tenant: 3, database: SRC, user: ENV_USER, port: CONFIG.port },
      ]);
      expect(w.records[1]).toEqual({ slug: 'platform', dbName: PLAT, status: 'active', hosts: [HOST.admin] });
      expect(w.owners).toEqual({
        [HOST.admin]: { kind: 'tenant', tenantId: 1 },                    // row 1's names resolve to it, as any tenant's
        [HOST.demo]: { kind: 'tenant', tenantId: 2 },
        [HOST.firm]: { kind: 'none', tenantId: null },                    // the wired tenant's never do
        [HOST.nobody]: { kind: 'none', tenantId: null },
      });
      expect(w.tokens.stamped).toEqual({ 1: 1, 2: 2, 3: 3 });
      expect(w.tokens.legacy).toEqual({ 1: false, 2: false, 3: true });  // a claimless token is the wired tenant's alone
      // THE HAZARD the cutover closes with JWT_VERSION: a token of the firm as tenant 1 reads as tenant 1's here
      expect(w.tokens.cross).toEqual({ 1: true, 2: false, 3: false });
      expect(w.tasks).toEqual({ 1: 'd-t1-41', 2: 'd-t2-41', 3: 'd-t3-41' });
      expect(w.absentTaskHeader[1]).toEqual({ ok: false, claimed: 'none', reason: 'absent_on_named_tenant' });
      expect(w.absentTaskHeader[3]).toEqual({ ok: true, legacy: true });
      expect(w.raised).toEqual([]);
      // the process that was never told still cannot start: row 1 is there now, and it is not the firm
      expect(fresh().boot).toMatchObject({ ok: false, cause: 'TENANT_REGISTRY_REFUSED', rule: 'implicit_slug', tenantId: 1 });
      expect(fresh({ TENANT_SLUG: 'platform' }).boot).toMatchObject({ ok: false, cause: 'TENANT_REGISTRY_REFUSED', rule: 'implicit_db_name', tenantId: 1 });
    });

    test('(f) the command line with IMPLICIT_TENANT_ID=3: canary order 3, 1, 2; the wired tenant\'s five refusals are tenant 3\'s and not tenant 1\'s', async () => {
      expect(phase(3)).toBe(3);
      const list = await run(['list']);
      expect(list.lines.filter((l) => /^ {2}\d/.test(l)).map((l) => l.trim().split(/\s+/).slice(0, 2).join(' '))).toEqual(['1 platform', '2 demo', '3 4lsg']);
      const st = await run(['status', '4lsg']);
      expect(st.text).toContain("  document bucket: the service's DOC_BUCKET (tenant 3's row is not read for it)");
      expect(st.last).toBe(`GO — tenant 3 (4lsg) is active. Next: ${BASE} list${TAIL}`);
      expect(st.lines.filter((l) => /^ {2}migration /.test(l))).toHaveLength(1);                  // the firm's ledger row came with it
      expect((await run(['status', 'platform'])).text).toContain('  document bucket: none');
      // migrate, CHECK: the wired tenant first, then by id — and each child on its own schema
      const m = await run(['migrate', SCRIPT]);
      expect(m.lines.filter((l) => /^tenant \d+ \(/.test(l.trim())).map((l) => l.trim().split(' → ')[0])).toEqual(['tenant 3 (4lsg)', 'tenant 1 (platform)', 'tenant 2 (demo)']);
      expect(m.lines).toContain('  order: tenant 3, the environment-wired tenant, first (the canary); then the others by id');
      expect(m.lines.map((l) => /^\[([a-z0-9-]+)\] fixture on schema (\S+),/.exec(l)).filter(Boolean).map((x) => [x[1], x[2]])).toEqual([['4lsg', SRC], ['platform', PLAT], ['demo', DEMO]]);
      expect(m.last).toBe(`GO — ${SCRIPT} checked on 3 tenant(s): 4lsg, platform, demo. Nothing was recorded. Next: ${BASE} migrate ${SCRIPT} --apply${TAIL}`);
      expect(m.sent.filter((s) => !READ.test(s))).toEqual([]);
      const from = await run(['migrate', SCRIPT, '--from', 'platform']);
      expect(from.lines).toContain('  not in this run (before --from): 4lsg');
      const ms = await run(['migrations']);
      expect(ms.lines.filter((l) => /^ {2}tenant \d/.test(l)).map((l) => l.trim().split(',')[0])).toEqual(['tenant 3 (4lsg)', 'tenant 1 (platform)', 'tenant 2 (demo)']);
      expect(ms.text).toContain(`! BEHIND on ${SCRIPT} (applied on 4lsg, demo): platform — no run recorded`);
      // an app-modules script: the warning is for every tenant but the wired one
      const am = await run(['migrate', 'scripts/appModules.js']);
      expect(am.lines.filter((l) => /WARNING: scripts\/appModules\.js loads app modules/.test(l)).map((l) => /go to (tenant \d+) /.exec(l)[1])).toEqual(['tenant 1', 'tenant 2']);
      expect(am.lines.filter((l) => /WARNING: scripts\/appModules\.js loads app modules/.test(l)).every((l) => l.includes("is TENANT 3's"))).toBe(true);

      // the five verbs: refused for the wired tenant (3) …
      const creds = `${PW[1].app}\n${PW[1].ro}\n${PW[1].report}\n`;
      const wired = [
        [['store-credentials', '4lsg', '--stdin', '--apply'], creds, "tenant 3 keeps its credentials in the service's environment — it has no row"],
        [['activate', '4lsg', '--apply'], undefined, 'tenant 3 is not managed here'],
        [['suspend', '4lsg', '--apply'], undefined, 'tenant 3 cannot be suspended: every registry load would be refused (implicit_not_active)'],
        [['operator-login', '4lsg', '--stdin', '--apply'], `${PW.operator}\n`, 'tenant 3 has no seeded operator: its people sign in, and change a password, in the app'],
        [['set-doc-bucket', '4lsg', '--doc-bucket', 'lsg-yc-docs-r0-twin', '--apply'], undefined, "tenant 3's document bucket is the service's DOC_BUCKET (its environment) — its registry row is not read for it"],
      ];
      const beforeVerbs = await snapshot(MASTER);
      for (const [argv, stdin, said] of wired) {
        const r = await run(argv, { stdin });
        expect(r.ok).toBe(false);
        expect(r.last).toContain(said);
        expect(r.sent.filter((s) => !READ.test(s) && !/GET_LOCK|RELEASE_LOCK|^SET SESSION/.test(s))).toEqual([]);
      }
      expect(await snapshot(MASTER)).toEqual(beforeVerbs);
      // … and open to tenant 1, an ordinary tenant (CHECK mode: each says what it would do)
      const open = [
        [['store-credentials', 'platform', '--stdin'], creds, /^GO — the three accounts log in; nothing was written\./],
        [['activate', 'platform'], undefined, /^GO — tenant 1 \(platform\) is active \(nothing to do\)\./],
        [['suspend', 'platform'], undefined, /^GO — 1 change to make, nothing changed yet\./],
        [['operator-login', 'platform', '--stdin'], `${PW.operator}\n`, /^GO — \d+ change\(s\) to make, nothing changed yet\./],
        [['set-doc-bucket', 'platform', '--doc-bucket', 'lsg-yc-docs-r0-twin'], undefined, /^GO — 1 change to make, nothing changed yet\./],
      ];
      for (const [argv, stdin, last] of open) expect((await run(argv, { stdin })).last).toMatch(last);
      // one of them for real: tenant 1 can be suspended and activated again, and the wired tenant's row never moves
      expect((await run(['suspend', 'platform', '--apply'])).last).toMatch(/^GO — tenant 1 \(platform\) is suspended \(written and read back\)\./);
      const sus = fresh({ IMPLICIT_TENANT_ID: '3' });
      expect([sus.boot.ok, sus.all, sus.active, sus.platform]).toEqual([true, [1, 2, 3], [2, 3], { id: 1, slug: 'platform' }]);   // live, not active: its jobs do not run
      expect(sus.owners[HOST.admin]).toEqual({ kind: 'held', tenantId: 1 });
      expect((await run(['activate', 'platform', '--apply'])).ok).toBe(true);
      const others = (snap) => snap.tenants.filter((line) => JSON.parse(line)[0] !== '1');
      expect(others(await snapshot(MASTER))).toEqual(others(beforeVerbs));          // the wired tenant's row and tenant 2's never moved
      expect(others(beforeVerbs)).toHaveLength(2);

      // a shell that lacks the variable, now that row 1 exists: refused, by the same line
      expect(phase(undefined)).toBe(1);
      const told = `the registry ${MASTER} puts the schema this shell's environment names in \`database\` under tenant 3, and this shell takes tenant 1 for the environment-wired one: set IMPLICIT_TENANT_ID=3 in this shell, as the service has it`;
      for (const argv of [['suspend', '4lsg', '--apply'], ['status', 'platform'], ['drift']]) {
        expect((await run(argv)).last).toBe(`NO-GO — ${told}. Nothing was changed. Next: ${BASE} list${TAIL}`);
      }
      expect((await run(['migrate', SCRIPT])).last).toBe(`NO-GO — ${told}. Nothing was run.`);
      // and a shell that names a tenant which is not in its schema
      expect(phase(2)).toBe(2);
      expect((await run(['status', 'demo'])).last).toBe(`NO-GO — ${told.replace('takes tenant 1 for', 'takes tenant 2 for')}. Nothing was changed. Next: ${BASE} list${TAIL}`);
      phase(3);
    });

    test('scripts/ycMasterCreate.js CHECK judges the registry by the wired tenant\'s id', async () => {
      expect(phase(3)).toBe(3);
      let master = require('../scripts/ycMasterCreate');
      const ok = await script(master, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });      // the id is the rule's (env)
      expect(ok.last).toMatch(new RegExp(`^GO — ${MASTER} is complete \\(nothing to do\\)\\.`));
      expect(ok.text).toContain(`registry schema ${MASTER}; tenant 3 = (4lsg, ${SRC})`);
      expect(ok.sent.filter((s) => !READ.test(s))).toEqual([]);
      // told nothing, it takes row 1 for the firm's — and says that row holds other values, writing nothing
      expect(phase(undefined)).toBe(1);
      master = require('../scripts/ycMasterCreate');
      const no = await script(master, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE });
      expect(no.r.ok).toBe(false);
      expect(no.text).toContain(`tenant 1 exists with other values (slug platform, db_name ${PLAT}, status active); expected (4lsg, ${SRC}, active)`);
      expect(no.sent.filter((s) => !READ.test(s))).toEqual([]);
    });

    test('(g) the way back: 3 → 1 is refused while a row 1 exists; with the platform tenant\'s rows removed it is one command, and today\'s process starts again', async () => {
      const held = await snapshot(MASTER);
      const no = await script(renumber(), { masterDb: MASTER, from: 3, to: 1, apply: true });
      expect(no.text).toContain('tenant id 1 is taken (platform) — a tenant is moved to a FREE id only');
      expect(no.r.ok).toBe(false);
      expect(await snapshot(MASTER)).toEqual(held);
      // what "removing the platform tenant" is: its rows in every child table, then its row — by hand, as root; no tool
      // drops a tenant. (Its schema and its three accounts are dropped by this suite's afterAll.)
      await root.query('START TRANSACTION');
      for (const t of ['tenant_hosts', 'tenant_credentials', 'tenant_migrations', 'tenant_provisioning_steps']) await root.query(`DELETE FROM \`${MASTER}\`.\`${t}\` WHERE tenant_id = 1`);
      await root.query(`DELETE FROM \`${MASTER}\`.tenants WHERE id = 1`);
      await root.query('COMMIT');
      const back = await script(renumber(), { masterDb: MASTER, from: 3, to: 1, apply: true });
      expect(back.r).toEqual({ ok: true, moved: true, pending: 0 });
      // id 3 is free and above every id left: the next provision would take it, with the firm's tokens as tenant 3 still alive
      expect(back.text).toContain('  note: id 3 is free again and is above every id on the registry, so the next `tenants.js provision` would take it. Tokens minted for tenant 3 live up to 90 days: give the next tenant --id 4 or more');
      expect(await snapshot(MASTER)).toEqual(S.before);                  // the registry is, row for row, what it was before the cutover
      const w = fresh();
      expect([w.boot, w.implicit, w.all, w.platformIsImplicit]).toEqual([{ ok: true, live: 2 }, { id: 1, slug: '4lsg' }, [1, 2], true]);
      expect(fresh({ IMPLICIT_TENANT_ID: '3' }).boot).toMatchObject({ ok: false, rule: 'slug_taken', tenantId: 1 });
    });

    test('no server global moved', async () => {
      expect(Number((await rows('SELECT @@GLOBAL.partial_revokes AS v'))[0].v)).toBe(revokesBefore);
      expect(await fkChecks(root)).toBe(1);
    });
  });
});
