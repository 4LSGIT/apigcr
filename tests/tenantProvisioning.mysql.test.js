// tests/tenantProvisioning.mysql.test.js
//
/**
 * Tenancy T8e on a REAL MySQL: a tenant is provisioned end to end by
 * services/platform/provisionTenant.js (through its functions and through
 * scripts/tenants.js main()), and lib/tenantRegistry.js reads what it wrote.
 *
 * ── GATED ON YC_T8E_PROVISION_MYSQL_URL — SKIPPED OTHERWISE ────────────────
 *   YC_T8E_PROVISION_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_t8e_master_test \
 *     npx jest tests/tenantProvisioning.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * 3306, a database ending in _test): on a dev machine 127.0.0.1:3306 is
 * production. Scratch server: MySQL 8.4, root, named time zones loaded.
 *
 * ── THE WHOLE SUITE RUNS TWICE: partial_revokes = 0, THEN 1 ────────────────
 * The setting decides how the server reads the schema name of a
 * database-level GRANT (scripts/ycMasterCreate.js grantNaming), and a server
 * may have either: a managed MySQL keeps it at 1. Each pass SETs the GLOBAL in
 * its beforeAll and puts the server's own value back in its afterAll, read
 * back to prove it (bounded; a failure there fails the suite). It is a
 * setting of the WHOLE scratch server while a pass runs: NO OTHER TWIN MAY
 * RUN ON THAT SERVER MEANWHILE — one that prints or reads database-level
 * grants would meet the other setting.
 *
 * Databases, each CREATED and DROPPED by the suite, all named from the URL's
 * (`<p>_master_test` → prefix `<p>`): the registry schema (the URL's), built
 * by scripts/ycMasterCreate.js and scripts/ycMasterProvisioningLedger.js;
 * `<p>_src_test` (tenant 1's stand-in: a hosts table and app_settings); tenants `<p>_a_test`,
 * `<p>_b_test`, `<p>_c_test`; `<p>_d_test` (a schema nobody provisioned);
 * `<p>_cli_test` (the dump loaded by the mysql command-line client, when one
 * is installed); `<p>_w_x_test` and `<p>_wyx_test` (the GRANT wildcard).
 * Accounts `<p>_t<N>_<role>`@% — created from the statements the code PRINTS,
 * with passwords made here, and dropped at the end.
 *
 * Proven here: CHECK shows the plan and sends SELECTs only; the first second
 * row needs its flag; apply runs six steps, sets the lock wait first, never
 * drops, grants or creates a user; a second apply has nothing to do; the
 * schema equals a command-line load of ref/database.sql minus the `test`
 * table and with the trigger fix (or, with no client installed, the counts
 * parsed from the file); only the seeded rows exist, none read from another
 * schema, none carrying another firm's name; a run killed at each step in
 * turn, and in the middle of the schema, is resumed; a changed dump stops a
 * half-built schema; a schema nobody provisioned is not adopted; the contacts
 * trigger logs in the tenant's zone as user 0; the printed accounts reach
 * their own schema only (and a GRANT's `_` is not a wildcard); activation is
 * refused without credentials, the credentials are stored encrypted (by
 * lib/masterCredentials.js under a key made for the run), the
 * ledger and the output hold no secret; the registry loader accepts the
 * rows: the tenant is live with its hosts; suspend / reactivate.
 * Host names are made-up `.example.test` names; the platform zone is a test
 * value; every password is generated in the run.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_T8E_PROVISION_MYSQL_URL);
if (!TWIN.ok && process.env.YC_T8E_PROVISION_MYSQL_URL) {
  console.warn(`[tenantProvisioning.mysql] YC_T8E_PROVISION_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...args) => mockAlert(...args) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }), codeOf: jest.requireActual('../lib/platformDb').codeOf }));
// tenant 1's own pools are never built here (their env would dial the developer's proxy) — as tests/roGrants.mysql.test.js
jest.mock('../startup/db', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });

jest.setTimeout(180000);

gated.each([[0], [1]])('provisioning a tenant on a real engine, the server at partial_revokes = %i', (PR) => {
  const mysql = require('mysql2/promise');
  const master = require('../scripts/ycMasterCreate');
  const ledger = require('../scripts/ycMasterProvisioningLedger');
  const prov = require('../services/platform/provisionTenant');
  const cli = require('../scripts/tenants');
  const { buildTemplate, TRIGGER_FIX } = require('../services/platform/schemaTemplate');
  // jest runs this callback even when the suite is skipped (to collect the
  // tests): nothing here may read the vetted config unless there is one.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_master_test' };
  const MASTER = CONFIG.database;
  const P = MASTER.replace(/_master_test$/, '').replace(/_test$/, '');
  const db = (x) => `${P}_${x}_test`;
  const SRC = db('src'); const A = db('a'); const B = db('b'); const C = db('c'); const D = db('d'); const CLI_DB = db('cli');
  const W = db('w_x'); const WS = db('wyx'); const NEVER = db('e'); const F = db('f'); const G = db('g');
  const ALL_DBS = [MASTER, SRC, A, B, C, D, CLI_DB, W, WS, NEVER, F, G];
  const PFX = `${P}_t`;
  // the schema name of a database-level GRANT that is exact on a server at this pass's setting, and the other one
  const exact = (name) => (PR ? name : name.replace(/_/g, '\\_'));
  const inexact = (name) => (PR ? name.replace(/_/g, '\\_') : name);
  const NAMING = PR
    ? 'this server has partial_revokes = 1: a database-level GRANT names its schema as written, so the name is printed as it is (with a backslash before _ it would name no schema). Run the statements on THIS server'
    : 'this server has partial_revokes = 0: in a database-level GRANT _ and % in the schema name are wildcards, so each is printed with a backslash before it (without it the grant would also cover any schema whose name fits). Run the statements on THIS server';
  let serversOwn = null;                // the server's partial_revokes before this pass set it
  const ZONE = 'platform.example.test';
  const DUMP_PATH = path.join(__dirname, '..', 'ref', 'database.sql');
  const DUMP = fs.readFileSync(DUMP_PATH, 'utf8');
  const TEMPLATE = buildTemplate(DUMP);
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
  const SECRETS = { app: `SENTINEL-app-${crypto.randomBytes(9).toString('hex')}`, ro: `SENTINEL-ro-${crypto.randomBytes(9).toString('hex')}`, report: `SENTINEL-report-${crypto.randomBytes(9).toString('hex')}` };
  const everyLine = [];                 // every line any run logged, for the secret sweep at the end
  let root;
  let lines = [];
  const log = (l) => { lines.push(String(l)); everyLine.push(String(l)); };
  const opts = (o = {}) => ({ masterDb: MASTER, platformZone: ZONE, log, ...o });
  const REQ_A = { slug: 'acme', dbName: A, hosts: [{ hostname: 'acme.platform.example.test', role: 'app' }, { hostname: 'www.acme.example.test', role: 'public' }], timezone: 'America/Chicago' };
  const REQ_B = { slug: 'birch', dbName: B, hosts: [{ hostname: 'birch.platform.example.test', role: 'app' }], timezone: 'Europe/London', alertRecipients: 'it@birch.example.test' };
  const REQ_C = { slug: 'cedar', dbName: C, hosts: [{ hostname: 'cedar.platform.example.test', role: 'app' }], timezone: 'Asia/Tokyo' };
  const rows = async (sql, params) => (await root.query(sql, params))[0];
  const count = async (sql, params) => Number((await rows(sql, params))[0].n);
  const WRITE = /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|REPLACE|TRUNCATE|GRANT|REVOKE|RENAME|SET|USE|START|COMMIT|ROLLBACK|LOCK|CALL)\b/i;
  const READ = /^\s*(SELECT|SHOW)\b/i;

  /**
   * A connection that records what is sent and can die at a chosen statement
   * (every later statement fails, as on a lost connection). `before(sql)` runs
   * ahead of a statement (something another session does meanwhile);
   * `swap(sql, values)` may return other values to send in place of the
   * statement's own (the engine then answers for those).
   */
  function wire(conn, { dieAfter = null, dieBefore = null, before = null, swap = null } = {}) {
    const sent = [];
    let dead = false;
    return {
      sent,
      query: async (a, ...rest) => {
        const sql = typeof a === 'string' ? a : a.sql;
        const values = (typeof a === 'string' ? rest[0] : a.values) || [];
        if (!dead && dieBefore && dieBefore(sql.trim(), values)) dead = true;
        if (dead) throw Object.assign(new Error('the connection is gone'), { code: 'PROTOCOL_CONNECTION_LOST' });
        sent.push(sql.trim());
        if (before) await before(sql.trim(), values);
        const other = swap ? swap(sql.trim(), values) : null;
        const r = other ? await conn.query(sql, other) : await conn.query(a, ...rest);
        if (dieAfter && dieAfter(sql.trim(), values)) dead = true;
        return r;
      },
    };
  }
  const ledgerDone = (step) => (sql, values) => /^INSERT INTO `[^`]+`\.`tenant_provisioning_steps`/.test(sql) && values[1] === step && values[2] === 'done';
  /** One apply on its OWN connection that dies where told; the connection is then destroyed, as a killed process leaves it. */
  async function killedRun(request, how) {
    const victim = await mysql.createConnection(server);
    try {
      return await prov.provision(wire(victim, how), request, opts({ apply: true, allowSecondRow: true })).then((r) => r, (e) => ({ ok: false, thrown: e.code || e.message }));
    } finally { victim.destroy(); }
  }
  const ledgerOf = async (id) => Object.fromEntries((await rows(`SELECT step, status FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = ?`, [id])).map((r) => [r.step, r.status]));

  /** Everything information_schema says about a schema's objects, with the schema's own name taken out. */
  async function snapshot(name, { without = null, fixTrigger = false } = {}) {
    const keep = (t) => t !== without;
    const out = {};
    out.tables = (await rows('SELECT table_name AS t, table_type AS ty, engine AS e, table_collation AS c, table_comment AS k, row_format AS rf FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name', [name])).filter((r) => keep(r.t)).map((r) => ({ ...r, k: String(r.k).split(name).join('<db>') }));
    out.columns = (await rows('SELECT table_name AS t, column_name AS c, ordinal_position AS o, column_type AS ty, is_nullable AS n, column_default AS d, extra AS x, character_set_name AS cs, collation_name AS co, column_comment AS k, generation_expression AS g FROM information_schema.columns WHERE table_schema = ? ORDER BY table_name, ordinal_position', [name])).filter((r) => keep(r.t));
    out.indexes = (await rows('SELECT table_name AS t, index_name AS i, seq_in_index AS s, column_name AS c, non_unique AS nu, sub_part AS sp, index_type AS ty, expression AS ex FROM information_schema.statistics WHERE table_schema = ? ORDER BY table_name, index_name, seq_in_index', [name])).filter((r) => keep(r.t));
    out.constraints = (await rows('SELECT table_name AS t, constraint_name AS c, constraint_type AS ty, enforced AS e FROM information_schema.table_constraints WHERE table_schema = ? ORDER BY table_name, constraint_name', [name])).filter((r) => keep(r.t));
    out.fks = (await rows('SELECT k.table_name AS t, k.constraint_name AS c, k.column_name AS col, k.ordinal_position AS o, k.referenced_table_name AS rt, k.referenced_column_name AS rc, r.update_rule AS u, r.delete_rule AS d FROM information_schema.key_column_usage k JOIN information_schema.referential_constraints r ON r.constraint_schema = k.table_schema AND r.constraint_name = k.constraint_name WHERE k.table_schema = ? AND k.referenced_table_name IS NOT NULL ORDER BY k.table_name, k.constraint_name, k.ordinal_position', [name])).filter((r) => keep(r.t));
    out.checks = (await rows('SELECT tc.table_name AS t, cc.constraint_name AS c, cc.check_clause AS x FROM information_schema.check_constraints cc JOIN information_schema.table_constraints tc ON tc.constraint_schema = cc.constraint_schema AND tc.constraint_name = cc.constraint_name WHERE cc.constraint_schema = ? ORDER BY tc.table_name, cc.constraint_name', [name])).filter((r) => keep(r.t));
    out.triggers = (await rows('SELECT trigger_name AS n, event_object_table AS t, action_timing AS at, event_manipulation AS ev, action_statement AS st, sql_mode AS m, character_set_client AS cs, collation_connection AS cc, database_collation AS dc FROM information_schema.triggers WHERE trigger_schema = ? ORDER BY trigger_name', [name])).filter((r) => keep(r.t))
      // line ends are compared as \n: the dump carries \r\n inside some trigger bodies (as the live triggers do); this
      // code sends them as they are, and the command-line client drops the \r — the one difference between the two loads
      .map((r) => ({ ...r, st: (fixTrigger && r.n === TRIGGER_FIX.trigger ? TRIGGER_FIX.edits.reduce((text, e) => text.split(e.from).join(e.to), String(r.st)) : String(r.st)).replace(/\r\n/g, '\n') }));
    out.views = (await rows('SELECT table_name AS t, view_definition AS d, check_option AS co, is_updatable AS u, security_type AS s, character_set_client AS cs, collation_connection AS cc FROM information_schema.views WHERE table_schema = ? ORDER BY table_name', [name])).map((r) => ({ ...r, d: String(r.d).split(`\`${name}\`.`).join('') }));
    out.routines = await rows('SELECT routine_name AS n FROM information_schema.routines WHERE routine_schema = ?', [name]);
    return out;
  }

  const login = (...a) => cli.connectLogin({ host: server.host, port: server.port })(...a);
  /** The tenant's three accounts, made as a person would: the printed statements, run as root, with the passwords given. */
  async function makeAccounts(id, dbName, secrets) {
    const a = await prov.accountStatements(root, { tenantId: id, dbName, prefix: PFX });
    for (const st of a.statements) await root.query(st.replace(/;$/, '').replace(/'<a new password for the (app|ro|report) account>'/, (_m, role) => `'${secrets[role]}'`));
    return a;
  }

  /** What lib/publicHosts.js loads for a tenant: ITS statement, on a connection whose default database is the tenant's. */
  async function ownHosts(dbName) {
    const { SELECT_SQL } = require('../lib/publicHosts');
    const c = await mysql.createConnection({ ...server, database: dbName });
    try { return (await c.query(SELECT_SQL))[0].map(({ id, ...row }) => row); } finally { await c.end(); }
  }

  async function dropAccounts() {
    for (let id = 2; id <= 9; id += 1) for (const role of prov.CREDENTIAL_ROLES) await root.query(`DROP USER IF EXISTS '${PFX}${id}_${role}'@'%'`);
  }
  const setting = async () => Number((await root.query({ sql: 'SELECT @@GLOBAL.partial_revokes AS v', timeout: 10000 }))[0][0].v);

  beforeAll(async () => {
    root = await mysql.createConnection(server);
    serversOwn = await setting();
    await root.query({ sql: `SET GLOBAL partial_revokes = ${PR ? 'ON' : 'OFF'}`, timeout: 10000 });
    expect(await setting()).toBe(PR);
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
    await dropAccounts();
    await root.query(`CREATE DATABASE \`${SRC}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    const create = DUMP.match(/CREATE TABLE `hosts` \([\s\S]*?\n\) ENGINE=[^\n]*;/);
    if (!create) throw new Error('ref/database.sql has no hosts table');
    await root.query(create[0].replace('CREATE TABLE `hosts`', `CREATE TABLE \`${SRC}\`.\`hosts\``));
    await root.query(`INSERT INTO \`${SRC}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES (1, 'one.platform.example.test', 'app', 1, 'active')`);
    // tenant 1's app_url names a host no `hosts` row of its own names — spelt as a person might store it
    const settings = DUMP.match(/CREATE TABLE `app_settings` \([\s\S]*?\n\) ENGINE=[^\n]*;/);
    if (!settings) throw new Error('ref/database.sql has no app_settings table');
    await root.query(settings[0].replace('CREATE TABLE `app_settings`', `CREATE TABLE \`${SRC}\`.\`app_settings\``));
    await root.query(`INSERT INTO \`${SRC}\`.\`app_settings\` (\`key\`, \`value\`) VALUES ('app_url', 'https://Office.One.example.test./')`);
    const r = await master.run(root, { apply: true, masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE, log: () => {} });
    if (!r.ok) throw new Error('the registry was not created');
  });

  afterAll(async () => {
    if (!root) return;
    await dropAccounts().catch(() => {});
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``).catch(() => {});
    // the server's own setting back (the accounts are gone first: one that holds a partial revoke keeps it from going OFF)
    let back = null;
    try {
      if (serversOwn !== null) {
        await root.query({ sql: `SET GLOBAL partial_revokes = ${serversOwn ? 'ON' : 'OFF'}`, timeout: 10000 });
        back = await setting();
      }
    } finally { await root.end(); }
    if (serversOwn !== null && back !== serversOwn) throw new Error(`partial_revokes was ${serversOwn} and is left at ${back}: put it back by hand`);
  });

  beforeEach(() => { lines = []; });

  test('before the ledger table exists, provisioning is a NO-GO that names its script and sends SELECTs only', async () => {
    const w = wire(root);
    const r = await prov.provision(w, REQ_A, opts({ apply: true, allowSecondRow: true }));
    expect(r).toMatchObject({ ok: false, problem: 'the registry is not ready', ran: [] });
    expect(lines.join('\n')).toMatch(/has no ledger table — create it first: node scripts\/ycMasterProvisioningLedger\.js/);
    expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
  });

  test('an account that cannot see the registry is told so — never that the registry, its ledger or a tenant is absent', async () => {
    // the .env account of a developer's machine: rights on tenant 1's database, none on the registry or the server
    const pw = crypto.randomBytes(12).toString('hex');
    const blindA = `'${PFX}7_app'@'%'`;
    await root.query(`CREATE USER ${blindA} IDENTIFIED BY '${pw}'`);
    await root.query(`GRANT ALL PRIVILEGES ON \`${exact(SRC)}\`.* TO ${blindA}`);
    const blind = await mysql.createConnection({ ...server, user: `${PFX}7_app`, password: pw, database: SRC });
    const SAID = `this account cannot see ${MASTER}: it holds no right on it and none on the whole server, so it cannot tell whether ${MASTER} exists — run as an account that can (root through the Auth Proxy: admin_user / admin_password in the environment)`;
    try {
      // the registry is there, and root sees it
      expect(await count('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [MASTER, 'tenants'])).toBe(1);
      expect(await master.cannotSee(root, MASTER)).toBeNull();
      expect(await master.cannotSee(root, NEVER)).toBeNull();               // absent, and root can say so
      expect(await master.cannotSee(blind, MASTER)).toBe(SAID);
      expect(await master.cannotSee(blind, SRC)).toBeNull();                // its own schema it sees
      let w = wire(blind);
      let r = await master.run(w, { masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE, log });
      expect(r).toEqual({ ok: false, applied: 0, pending: 0 });
      expect(lines.filter((l) => /✗|would|host row/.test(l))).toEqual([`  ✗ ${SAID}`]);
      expect(lines[lines.length - 1]).toMatch(/^\nNO-GO — 1 problem\(s\) above; nothing was changed/);
      expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
      lines = [];
      w = wire(blind);
      r = await ledger.run(w, { masterDb: MASTER, log });
      expect(r.ok).toBe(false);
      expect(lines.filter((l) => /✗/.test(l))).toEqual([`  ✗ ${SAID}`]);
      expect(lines.join('\n')).not.toMatch(/does not exist/);
      expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
      lines = [];
      w = wire(blind);
      r = await prov.provision(w, REQ_A, opts({ apply: true, allowSecondRow: true }));
      expect(r).toMatchObject({ ok: false, problem: 'the registry is not ready', ran: [] });
      expect(lines.filter((l) => /✗/.test(l))).toEqual([`  ✗ ${SAID}`]);
      expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
      for (const argv of [['list'], ['status', 'acme'], ['store-credentials', 'acme', '--apply'], ['activate', 'acme', '--apply'], ['suspend', 'acme', '--apply']]) {
        lines = [];
        w = wire(blind);
        r = await cli.main([...argv, '--master', MASTER], { conn: w, log, env: {}, cipher: null });
        expect([argv[0], r.ok, lines[lines.length - 1]]).toEqual([argv[0], false, `\nNO-GO — ${SAID}. Nothing was changed.`]);
        expect(w.sent).toEqual(['SELECT schema_name AS s FROM information_schema.schemata WHERE schema_name IN (?, ?)']);
      }
    } finally {
      await blind.end();
      await root.query(`DROP USER ${blindA}`);
    }
  });

  test('the ledger script: no registry → NO-GO; CHECK reads only; --apply creates and verifies; again → nothing; a drifted table → NO-GO', async () => {
    let r = await ledger.run(root, { masterDb: NEVER, log });
    expect(r.ok).toBe(false);
    expect(lines.join('\n')).toMatch(/tenants does not exist — create the registry first: node scripts\/ycMasterCreate\.js/);
    let w = wire(root);
    lines = [];
    r = await ledger.run(w, { masterDb: MASTER, log });
    expect(r).toEqual({ ok: true, applied: 0, pending: 1 });
    expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect(lines[lines.length - 1]).toMatch(/^\nGO — 1 step\(s\) to run, nothing changed yet\. Next: node scripts\/ycMasterProvisioningLedger\.js --database \S+ --apply$/);
    expect(await count('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [MASTER, ledger.TABLE])).toBe(0);
    w = wire(root);
    lines = [];
    r = await ledger.run(w, { masterDb: MASTER, apply: true, log });
    expect(r).toEqual({ ok: true, applied: 1, pending: 0 });
    const firstWrite = w.sent.findIndex((s) => /^(CREATE|ALTER|DROP|INSERT)\b/.test(s));
    expect(w.sent[firstWrite - 1]).toBe('SET SESSION lock_wait_timeout = 5');
    expect(w.sent.filter((s) => /^(ALTER|DROP|INSERT|UPDATE|DELETE)\b/.test(s))).toEqual([]);
    expect(lines[lines.length - 1]).toMatch(/^\nGO — \S+ is complete \(1 statement ran, end state verified\)/);
    const cols = await rows('SELECT column_name AS c, column_comment AS k FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position', [MASTER, ledger.TABLE]);
    expect(cols.map((c) => c.c)).toEqual(ledger.COLUMNS);
    expect(cols.filter((c) => String(c.k).length < 10)).toEqual([]);
    const [t] = await rows('SELECT table_collation AS c, table_comment AS k FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [MASTER, ledger.TABLE]);
    expect(t.c).toBe('utf8mb4_general_ci');
    expect(t.k.length).toBeGreaterThan(20);
    w = wire(root);
    r = await ledger.run(w, { masterDb: MASTER, apply: true, log });
    expect(r).toEqual({ ok: true, applied: 0, pending: 0 });
    expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
    // the engine holds the enumeration, whatever the case, and the foreign key
    const refusedBy = (sql, params) => root.query(sql, params).then(() => null, (e) => e.code);
    expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenant_provisioning_steps (tenant_id, step, status) VALUES (1, 'seed', 'Done')`)).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenant_provisioning_steps (tenant_id, step, status) VALUES (1, 'Seed', 'done')`)).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    expect(await refusedBy(`INSERT INTO \`${MASTER}\`.tenant_provisioning_steps (tenant_id, step, status) VALUES (77, 'seed', 'done')`)).toBe('ER_NO_REFERENCED_ROW_2');
    // drift: a CHECK switched off is another table
    await root.query(`ALTER TABLE \`${MASTER}\`.tenant_provisioning_steps ALTER CHECK chk_tenant_provisioning_steps_status NOT ENFORCED`);
    lines = [];
    r = await ledger.run(root, { masterDb: MASTER, apply: true, log });
    expect(r.ok).toBe(false);
    expect(lines.join('\n')).toMatch(/CHECK chk_tenant_provisioning_steps_status is not enforced — this script never alters a table/);
    await root.query(`ALTER TABLE \`${MASTER}\`.tenant_provisioning_steps ALTER CHECK chk_tenant_provisioning_steps_status ENFORCED`);
    expect((await ledger.run(root, { masterDb: MASTER, log })).ok).toBe(true);
  });

  test('CHECK: the plan, by SELECTs only — the registry\'s second row is a WARNING there; an apply is refused until the caller says it knows', async () => {
    let w = wire(root);
    let r = await prov.provision(w, REQ_A, opts());
    // the whole plan is shown, with the warning in front of the step it is about
    expect(r).toMatchObject({ ok: true, problem: null, ran: [], pending: 6, warnings: [prov.SECOND_ROW_WARNING] });
    expect(lines.filter((l) => l.includes(prov.SECOND_ROW_WARNING))).toEqual([`  ! WARNING: ${prov.SECOND_ROW_WARNING}`]);
    expect(lines.filter((l) => /^ {2}would: /.test(l))).toHaveLength(6);
    expect(prov.SECOND_ROW_WARNING).toMatch(/SECOND tenant row.*within about a minute.*--i-know-second-row/);
    expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
    // --apply without the word is refused before anything at all is written
    w = wire(root);
    lines = [];
    r = await prov.provision(w, REQ_A, opts({ apply: true }));
    expect(r).toMatchObject({ ok: false, problem: 'step registry', ran: [] });
    expect(lines).toEqual([`  ✗ registry: ${prov.SECOND_ROW_WARNING}`]);
    expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants`)).toBe(1);
    // the command line: CHECK goes through with the warning; --apply needs the flag; NO "Next:" line hands the flag back
    const argv = ['provision', '--slug', 'acme', '--db', A, '--app-host', 'acme.platform.example.test', '--host', 'www.acme.example.test:public', '--timezone', 'America/Chicago', '--master', MASTER];
    const again = `node scripts/tenants.js provision --slug acme --db ${A} --app-host acme.platform.example.test --host www.acme.example.test:public --timezone America/Chicago --master ${MASTER}`;
    lines = [];
    expect(await cli.main(argv, { conn: wire(root), log, env: { PLATFORM_APP_ZONE: ZONE } })).toEqual({ ok: true });
    expect(lines.join('\n')).toContain(`  ! WARNING: ${prov.SECOND_ROW_WARNING}`);
    expect(lines[lines.length - 1]).toBe(`\nGO — 6 step(s) to run, nothing changed yet; 1 WARNING above — read it: --apply is refused until you add the option it names. Next: ${again} --apply`);
    lines = [];
    expect(await cli.main([...argv, '--apply'], { conn: wire(root), log, env: { PLATFORM_APP_ZONE: ZONE } })).toEqual({ ok: false });
    expect(lines.join('\n')).toContain(prov.SECOND_ROW_WARNING);
    expect(lines[lines.length - 1]).toBe(`\nNO-GO — step registry (above); nothing was changed. Fix it, then: ${again}`);
    lines = [];
    expect(await cli.main([...argv, '--i-know-second-row'], { conn: wire(root), log, env: { PLATFORM_APP_ZONE: ZONE } })).toEqual({ ok: true });
    expect(lines[lines.length - 1]).toBe(`\nGO — 6 step(s) to run, nothing changed yet. Next: ${again} --apply`);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants`)).toBe(1);
    w = wire(root);
    lines = [];
    r = await prov.provision(w, REQ_A, opts({ allowSecondRow: true }));
    expect(r).toEqual({ ok: true, tenantId: 2, ran: [], pending: 6, problem: null, warnings: [], steps: prov.STEP_NAMES.map((name) => ({ name, state: 'todo' })) });
    expect(lines).toEqual([
      '  would: validate the request',
      `  would: insert tenant 2 (acme, ${A}, provisioning) and 2 host row(s), pending`,
      `  would: create schema ${A}`,
      `  would: load the schema template (${TEMPLATE.statements.length} statements: ${TEMPLATE.counts.tables} tables, ${TEMPLATE.counts.triggers} triggers, ${TEMPLATE.counts.views} view(s))`,
      '  would: seed 2 users (Automations 0, the operator 1 — disabled, no password — each with its credentials row), the settings a tenant starts with, its own hosts rows and — in the first seed of the database only — the starter rows (two settings, one intake pipeline, one appointment type)',
      '  would: verify the schema, the seeded rows and the ledger',
    ]);
    expect(w.sent.length).toBeGreaterThan(5);
    expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants`)).toBe(1);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_provisioning_steps`)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = ?', [A])).toBe(0);
  });

  test('a bad request is refused before the registry is read', async () => {
    const w = wire(root);
    const r = await prov.provision(w, { ...REQ_A, slug: 'www', timezone: 'Nowhere/Land' }, opts({ apply: true, allowSecondRow: true }));
    expect(r).toMatchObject({ ok: false, problem: '2 problem(s) in the request' });
    expect(w.sent).toEqual([]);
  });

  test('--apply: six steps, each verified; the lock wait is set first; nothing dropped, granted or read from another schema', async () => {
    const w = wire(root);
    const r = await prov.provision(w, REQ_A, opts({ apply: true, allowSecondRow: true }));
    expect(r).toEqual({ ok: true, tenantId: 2, ran: prov.STEP_NAMES, pending: 0, problem: null, warnings: [], steps: prov.STEP_NAMES.map((name) => ({ name, state: 'done' })) });
    expect(lines.filter((l) => /^ {2}✓ /.test(l))).toHaveLength(6);
    const firstWrite = w.sent.findIndex((s) => /^(INSERT|CREATE|ALTER|UPDATE|DELETE|START)\b/.test(s));
    const lockAt = w.sent.indexOf('SET SESSION lock_wait_timeout = 5');
    expect(lockAt).toBeGreaterThanOrEqual(0);
    expect(lockAt).toBeLessThan(firstWrite);
    // every template statement was sent, once, in order
    const ddl = TEMPLATE.statements.filter((s) => s.kind !== 'set').map((s) => s.sql);
    expect(w.sent.filter((s) => /^(CREATE (TABLE|TRIGGER|(?:SQL SECURITY \w+ )?VIEW)|ALTER TABLE) /.test(s))).toEqual(ddl);
    expect(w.sent.filter((s) => /^\s*(DROP|GRANT|REVOKE|RENAME|TRUNCATE|DELETE)\b/i.test(s) || /CREATE USER|ALTER USER/i.test(s))).toEqual([]);
    // no row is changed: a credentials row made with no password moves nothing on its users row
    expect(w.sent.filter((s) => /^UPDATE\b/i.test(s))).toEqual([]);
    expect(w.sent.filter((s) => /^USE /.test(s))).toEqual([`USE \`${A}\``, `USE \`${A}\``]);      // the schema load, and the seed (the app's writer names no schema)
    expect(w.sent.filter((s) => /^CREATE DATABASE/.test(s))).toEqual([`CREATE DATABASE \`${A}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`]);
    // no row comes from another schema: no INSERT … SELECT
    expect(w.sent.filter((s) => /^INSERT\b[\s\S]*\bSELECT\b/i.test(s))).toEqual([]);
    // (tenant 1's database is read for ONE thing: whether a host name of the request is its own — a row of its `hosts` table, or the host of its app_url)
    expect([...new Set(w.sent.filter((s) => s.includes(SRC)))]).toEqual([`SELECT hostname FROM \`${SRC}\`.\`hosts\` WHERE TRIM(TRAILING '.' FROM LOWER(hostname)) IN (?)`, `SELECT \`value\` FROM \`${SRC}\`.\`app_settings\` WHERE \`key\` = ?`]);
    // the registry rows: not live, hosts kept and ignored
    expect(await rows(`SELECT id, slug, db_name, status, credential_ref FROM \`${MASTER}\`.tenants WHERE id = 2`)).toEqual([{ id: 2, slug: 'acme', db_name: A, status: 'provisioning', credential_ref: null }]);
    expect(await rows(`SELECT hostname, role, kind, status FROM \`${MASTER}\`.tenant_hosts WHERE tenant_id = 2 ORDER BY hostname`)).toEqual([
      { hostname: 'acme.platform.example.test', role: 'app', kind: 'platform', status: 'pending' },
      { hostname: 'www.acme.example.test', role: 'public', kind: 'custom', status: 'pending' },
    ]);
    expect(await ledgerOf(2)).toEqual({ validate: 'done', registry: 'done', database: 'done', schema: 'done', seed: 'done', verify: 'done' });
    const [led] = await rows(`SELECT detail, started_at, finished_at FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 2 AND step = 'schema'`);
    expect(led.detail).toEqual({ applied: TEMPLATE.statements.length, of: TEMPLATE.statements.length, hash: TEMPLATE.hash, ...TEMPLATE.counts });
    expect(led.finished_at).not.toBeNull();
    // the session is given back as it was found
    const [s] = await rows('SELECT @@SESSION.foreign_key_checks AS fk, @@SESSION.sql_mode AS mode, @@SESSION.time_zone AS tz');
    expect(Number(s.fk)).toBe(1);
    expect(s.mode).not.toBe('NO_AUTO_VALUE_ON_ZERO');
  });

  test('--apply again: nothing to do — SELECTs only, no step runs', async () => {
    const before = await rows(`SELECT step, status, started_at, finished_at FROM \`${MASTER}\`.tenant_provisioning_steps ORDER BY step`);
    const w = wire(root);
    const r = await prov.provision(w, REQ_A, opts({ apply: true }));
    expect(r).toMatchObject({ ok: true, ran: [], pending: 0 });
    expect(lines).toEqual(prov.STEP_NAMES.map((n) => `  = ${n}: done`));
    expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect(await rows(`SELECT step, status, started_at, finished_at FROM \`${MASTER}\`.tenant_provisioning_steps ORDER BY step`)).toEqual(before);
    // and another request under the same slug is a problem, never a change
    expect(await prov.provision(root, { ...REQ_A, dbName: NEVER }, opts({ apply: true }))).toMatchObject({ ok: false, problem: 'step registry' });
    expect(await prov.provision(root, { ...REQ_A, timezone: 'Asia/Tokyo' }, opts({ apply: true }))).toMatchObject({ ok: false, problem: 'step seed' });
    expect(await prov.provision(root, { ...REQ_A, hosts: [{ hostname: 'acme.platform.example.test', role: 'portal' }, { hostname: 'app.acme.example.test', role: 'app' }] }, opts({ apply: true }))).toMatchObject({ ok: false, problem: 'step registry' });
  });

  test('a request that takes what another tenant holds, or the registry\'s own schema, is refused and nothing is written', async () => {
    const fresh = { slug: 'elm', dbName: NEVER, hosts: [{ hostname: 'elm.platform.example.test', role: 'app' }], timezone: 'UTC' };
    const cases = [
      [{ ...fresh, dbName: A }, 'step registry', new RegExp(`tenant 2 already holds the database name ${A}`)],
      [{ ...fresh, hosts: [...fresh.hosts, { hostname: 'www.acme.example.test', role: 'public' }] }, 'step registry', /host www\.acme\.example\.test already belongs to tenant 2/],
      [{ ...fresh, id: 2 }, 'step registry', /tenant id 2 is taken/],
      [{ ...fresh, dbName: MASTER }, 'step validate', /the tenant database and the registry schema are the same name/],
      // tenant 1 itself, by its slug or by its database
      [{ ...fresh, slug: '4lsg' }, 'step validate', /tenant 1 is not created or changed here/],
      [{ ...fresh, dbName: SRC }, 'step validate', /tenant 1 is not created or changed here/],
      // a host tenant 1's own `hosts` table holds, in ANY status — the registry does not know this one
      [{ ...fresh, hosts: [...fresh.hosts, { hostname: 'parked.example.test', role: 'public' }] }, 'step registry', /host parked\.example\.test is one of tenant 1's own hosts/],
      // the host of tenant 1's app_url setting, which no `hosts` row and no registry row names
      [{ ...fresh, hosts: [...fresh.hosts, { hostname: 'office.one.example.test', role: 'public' }] }, 'step registry', /host office\.one\.example\.test is the host of tenant 1's app_url setting/],
    ];
    expect(await count(`SELECT COUNT(*) AS n FROM \`${SRC}\`.\`hosts\` WHERE hostname LIKE 'office%'`)).toBe(0);
    await root.query(`INSERT INTO \`${SRC}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES (2, 'parked.example.test', 'public', 0, 'off')`);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_hosts WHERE hostname = 'parked.example.test'`)).toBe(0);
    expect(await rows(`SELECT slug, db_name FROM \`${MASTER}\`.tenants WHERE id = 1`)).toEqual([{ slug: '4lsg', db_name: SRC }]);
    for (const [req, problem, text] of cases) {
      for (const apply of [false, true]) {
        lines = [];
        const w = wire(root);
        expect(await prov.provision(w, req, opts({ apply, allowSecondRow: true }))).toMatchObject({ ok: false, problem });
        expect(lines.join('\n')).toMatch(text);
        expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
      }
    }
    // a tenant 1 whose names cannot be read is not a tenant 1 with no names: refused
    for (const [table, text] of [['hosts', /tenant 1's database has no `hosts` table/], ['app_settings', /tenant 1's database has no `app_settings` table/]]) {
      await root.query(`RENAME TABLE \`${SRC}\`.\`${table}\` TO \`${SRC}\`.\`${table}_away\``);
      try {
        for (const apply of [false, true]) {
          lines = [];
          const w = wire(root);
          expect(await prov.provision(w, fresh, opts({ apply, allowSecondRow: true }))).toMatchObject({ ok: false, problem: 'step registry' });
          expect(lines.join('\n')).toMatch(text);
          expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
        }
      } finally { await root.query(`RENAME TABLE \`${SRC}\`.\`${table}_away\` TO \`${SRC}\`.\`${table}\``); }
    }
    // an app_url that is not a URL names no host: nothing to compare, and the request is judged on the rest
    await root.query(`UPDATE \`${SRC}\`.\`app_settings\` SET \`value\` = 'office.one.example.test' WHERE \`key\` = 'app_url'`);
    try {
      expect(await prov.provision(root, { ...fresh, hosts: [...fresh.hosts, { hostname: 'office.one.example.test', role: 'public' }] }, opts({ allowSecondRow: true }))).toMatchObject({ ok: true });
    } finally { await root.query(`UPDATE \`${SRC}\`.\`app_settings\` SET \`value\` = 'https://Office.One.example.test./' WHERE \`key\` = 'app_url'`); }

    // the registry step's OWN tenant-1 guard, asked without the validate step in front of it
    const registry = prov.STEPS.find((x) => x.name === 'registry');
    const sent = [];
    const ctxOne = { send: async (sql, values) => { sent.push(sql.trim()); return (await root.query({ sql, values: values || [] }))[0]; }, masterDb: MASTER, m: `\`${MASTER}\``, apply: true, allowSecondRow: true, warn: () => {}, request: { ...fresh, slug: '4lsg', id: null, hosts: [{ hostname: 'elm.platform.example.test', role: 'app', kind: 'platform' }] } };
    expect(await registry.check(ctxOne)).toEqual({ state: 'problem', text: 'that slug is tenant 1\'s — tenant 1 is not created or changed here' });
    expect(sent.filter((x) => !READ.test(x))).toEqual([]);
    expect(ctxOne.tenantId).toBeUndefined();

    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants`)).toBe(2);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 1`)).toBe(0);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_hosts WHERE tenant_id = 1`)).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = ?', [NEVER])).toBe(0);
  });

  test('every statement any verb sends carries a time limit', async () => {
    const calls = [];
    const conn = { query: (a, ...rest) => { calls.push(a); return root.query(a, ...rest); } };
    await prov.provision(conn, REQ_A, opts({ apply: true }));
    await prov.provision(conn, { ...REQ_B, slug: 'limits' }, opts({ allowSecondRow: true }));
    await prov.list(conn, { masterDb: MASTER });
    await prov.status(conn, { slug: 'acme', masterDb: MASTER });
    await prov.accountStatements(conn, { tenantId: 2, dbName: A, prefix: PFX });
    await prov.activate(conn, { slug: 'acme', masterDb: MASTER, log });
    await prov.suspend(conn, { slug: 'acme', masterDb: MASTER, log });
    await prov.storeCredentials(conn, { slug: 'acme', masterDb: MASTER, log, cipher: null });
    expect(calls.length).toBeGreaterThan(40);
    expect(calls.filter((a) => !(a && typeof a === 'object' && a.timeout === 60000 && typeof a.sql === 'string'))).toEqual([]);
  });

  test('the schema is the dump\'s: equal to a mysql command-line load of ref/database.sql, minus `test`, plus the trigger fix', async () => {
    const mine = await snapshot(A);
    expect(mine.tables.filter((t) => t.ty === 'BASE TABLE')).toHaveLength(TEMPLATE.counts.tables);
    expect(mine.triggers).toHaveLength(TEMPLATE.counts.triggers);
    expect(mine.views).toHaveLength(TEMPLATE.counts.views);
    expect(mine.tables.map((t) => t.t)).not.toContain('test');
    expect(mine.routines).toEqual([]);
    // the counts parsed from the file itself, whatever else is installed
    expect(TEMPLATE.counts).toEqual({
      tables: (DUMP.match(/^CREATE TABLE /gm) || []).length - 1,
      triggers: [...DUMP.matchAll(/^CREATE TRIGGER `[^`]+` \w+ \w+ ON `([^`]+)`/gm)].filter((m) => m[1] !== 'test').length,
      views: (DUMP.match(/^CREATE (?:SQL SECURITY \w+ )?VIEW /gm) || []).length,
    });
    expect(mine.tables.filter((t) => t.ty === 'BASE TABLE' && t.c !== 'utf8mb4_general_ci')).toEqual([]);
    const client = ['/opt/homebrew/opt/mysql@8.4/bin/mysql', '/usr/local/opt/mysql@8.4/bin/mysql', 'mysql'].find((bin) => {
      const v = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 10000 });
      return v.status === 0;
    });
    if (!client) { console.warn('[tenantProvisioning.mysql] no mysql command-line client: the schema is compared with the counts parsed from the file only'); return; }
    await root.query(`CREATE DATABASE \`${CLI_DB}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    const load = spawnSync(client, ['--comments', '--protocol=TCP', '-h', CONFIG.host, '-P', String(CONFIG.port), '-u', CONFIG.user, CLI_DB],
      { input: DUMP, encoding: 'utf8', timeout: 150000, env: { ...process.env, ...(CONFIG.password ? { MYSQL_PWD: CONFIG.password } : {}) } });
    expect({ status: load.status, stderr: String(load.stderr).replace(/^.*Using a password.*$/gm, '').trim() }).toEqual({ status: 0, stderr: '' });
    const theirs = await snapshot(CLI_DB, { without: 'test', fixTrigger: true });
    expect((await snapshot(CLI_DB)).tables.map((t) => t.t)).toContain('test');
    // tenant 1's custom-field columns (VIRTUAL GENERATED cf_ columns of the entity tables — the last columns of each,
    // so no other column's position moves) are in the file and not in a new tenant: services/platform/schemaTemplate.js
    const custom = (r) => ['cases', 'contacts'].includes(r.t) && /^cf_/i.test(r.c) && r.x === 'VIRTUAL GENERATED';
    expect(theirs.columns.filter(custom)).toHaveLength(TEMPLATE.customColumns);
    expect(TEMPLATE.customColumns).toBeGreaterThan(0);
    expect(mine.columns.filter(custom)).toEqual([]);
    theirs.columns = theirs.columns.filter((r) => !custom(r));
    // what the template puts back where the committed dump does not say it (schemaTemplate.js `restored`; nothing once
    // the dump is written by a lib/schemaDump.js that says both): a plain load of such a dump makes the view SQL
    // SECURITY DEFINER and takes the comment off an AUTO_INCREMENT column — a new tenant gets INVOKER and the comment
    for (const name of TEMPLATE.restored.views) {
      const [a, b] = [mine, theirs].map((x) => x.views.find((v) => v.t === name));
      expect([name, a.s, b.s]).toEqual([name, 'INVOKER', 'DEFINER']);
      b.s = a.s;
    }
    for (const { table, column } of TEMPLATE.restored.comments) {
      const [a, b] = [mine, theirs].map((x) => x.columns.find((r) => r.t === table && r.c === column));
      expect([table, column, a.k !== '', b.k]).toEqual([table, column, true, '']);
      b.k = a.k;
    }
    expect(mine.views.map((v) => v.s)).toEqual(mine.views.map(() => 'INVOKER'));
    for (const part of Object.keys(mine)) expect({ part, value: mine[part] }).toEqual({ part, value: theirs[part] });
  });

  test('the seeded rows, and nothing else: typed or generated here, no other firm\'s name in any of them', async () => {
    const tables = await rows("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE'", [A]);
    const filled = [];
    for (const { t } of tables) if (await count(`SELECT COUNT(*) AS n FROM \`${A}\`.\`${t}\``)) filled.push(t);
    // the four of the seed, and the starter's four (services/platform/tenantStarter.js — tests/tenantStarter.mysql.test.js reads its rows)
    expect(filled.sort()).toEqual(['app_settings', 'calendar_item_types', 'calendar_type_options', 'hosts', 'pipeline_stages', 'pipeline_templates', 'user_secrets', 'users']);
    const settings = await rows(`SELECT \`key\`, \`value\`, is_secret, is_editable FROM \`${A}\`.app_settings ORDER BY \`key\``);
    const key = settings.find((s) => s.key === 'internal_api_key').value;
    expect(key).toMatch(/^yci_[0-9A-Za-z]{22}$/);
    expect(settings).toEqual([
      { key: 'alert_cooldown_hours', value: '6', is_secret: 0, is_editable: 0 },
      { key: 'alert_critical_sms_to', value: '', is_secret: 0, is_editable: 0 },
      { key: 'alert_email_min_severity', value: 'error', is_secret: 0, is_editable: 0 },
      { key: 'alert_from_email', value: '', is_secret: 0, is_editable: 0 },
      { key: 'alert_recipients', value: '', is_secret: 0, is_editable: 0 },
      { key: 'app_url', value: 'https://acme.platform.example.test', is_secret: 0, is_editable: 0 },
      { key: 'firm_closed_days', value: '[]', is_secret: 0, is_editable: 0 },                       // the starter's: open every day
      { key: 'firm_timezone', value: 'America/Chicago', is_secret: 0, is_editable: 0 },
      { key: 'internal_api_key', value: key, is_secret: 1, is_editable: 0 },
      { key: 'internal_api_key_prev', value: '', is_secret: 1, is_editable: 0 },
      { key: 'operator_access', value: '1', is_secret: 0, is_editable: 0 },
      { key: 'storage_folders', value: JSON.stringify(require('../lib/storageDefaults').STORAGE_DEFAULTS.storage_folders), is_secret: 0, is_editable: 0 },   // the starter's: the platform tree
      { key: 'storage_provider', value: require('../lib/settingsRegistry').defaultOf('storage_provider'), is_secret: 0, is_editable: 0 },
    ]);
    const users = await rows(`SELECT * FROM \`${A}\`.users ORDER BY \`user\``);
    // row 0 is stored AS 0 (the column is AUTO_INCREMENT), and neither user can log in;
    // the Automations row is type 0 (no person — as tenant 1's is), the operator 1 (a person)
    expect(users.map((u) => [u.user, u.username, u.user_type, u.user_auth, u.roles, u.email])).toEqual([
      [0, 'automations', 0, 'authorized', 'automation', null],
      [1, 'operator', 1, 'disabled', 'su', null],
    ]);
    const everything = JSON.stringify([settings, users]);
    expect(everything).not.toMatch(/4lsg/i);
    expect(everything).not.toMatch(/detroit|new_york|law office/i);
    // a person created next gets the next number, not the operator's
    await root.query(`INSERT INTO \`${A}\`.users (username, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral) VALUES ('first', 'First', 'F', 'P', 'FP', 'authorized', 0)`);
    expect(await rows(`SELECT \`user\` FROM \`${A}\`.users WHERE username = 'first'`)).toEqual([{ user: 2 }]);
    await root.query(`DELETE FROM \`${A}\`.users WHERE username = 'first'`);
  });

  test('a run killed at each step in turn is resumed by running it again', async () => {
    // 1. dies before the registry transaction: nothing exists
    let r = await killedRun(REQ_B, { dieBefore: (sql) => sql === 'START TRANSACTION' });
    expect(r.ok).toBe(false);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants WHERE slug = 'birch'`)).toBe(0);
    // 2. dies right after the registry rows are committed: rows, no ledger yet
    r = await killedRun(REQ_B, { dieAfter: (sql) => sql === 'COMMIT' });
    expect(r.ok).toBe(false);
    expect(await rows(`SELECT id, status FROM \`${MASTER}\`.tenants WHERE slug = 'birch'`)).toEqual([{ id: 3, status: 'provisioning' }]);
    expect(await ledgerOf(3)).toEqual({});
    // 3. dies right after CREATE DATABASE: the ledger says the step was started, so the schema is this run's
    r = await killedRun(REQ_B, { dieAfter: (sql) => /^CREATE DATABASE/.test(sql) });
    expect(r.ok).toBe(false);
    expect(await ledgerOf(3)).toEqual({ validate: 'done', registry: 'done', database: 'running' });
    expect(await count('SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = ?', [B])).toBe(1);
    // 3b. dies right after the FIRST statement of the template that creates something, before the ledger counted it:
    // the ledger says nothing was applied, and the next run meets that object
    const firstDdl = TEMPLATE.statements.find((x) => x.kind !== 'set');
    r = await killedRun(REQ_B, { dieAfter: (sql) => sql === firstDdl.sql });
    expect(r.ok).toBe(false);
    expect(await rows(`SELECT status, detail FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 3 AND step = 'schema'`)).toEqual([{ status: 'running', detail: null }]);
    expect(await count('SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = ?', [B])).toBe(1);
    // 4. dies once the schema step is recorded done
    r = await killedRun(REQ_B, { dieAfter: ledgerDone('schema') });
    expect(r.ok).toBe(false);
    expect(await ledgerOf(3)).toEqual({ validate: 'done', registry: 'done', database: 'done', schema: 'done' });
    // 5. dies once the seed step is recorded done
    r = await killedRun(REQ_B, { dieAfter: ledgerDone('seed') });
    expect(r.ok).toBe(false);
    expect(await ledgerOf(3)).toEqual({ validate: 'done', registry: 'done', database: 'done', schema: 'done', seed: 'done' });
    // 6. the last run has only the verification left
    r = await prov.provision(root, REQ_B, opts({ apply: true }));
    expect(r).toMatchObject({ ok: true, tenantId: 3, ran: ['verify'], pending: 0 });
    expect(await ledgerOf(3)).toEqual({ validate: 'done', registry: 'done', database: 'done', schema: 'done', seed: 'done', verify: 'done' });
    // the result is the same schema as the run that was never interrupted
    const a = await snapshot(A);
    const b = await snapshot(B);
    for (const part of Object.keys(a)) expect({ part, value: b[part] }).toEqual({ part, value: a[part] });
    // each tenant has its OWN internal key; the alert address is the request's
    const keyOf = async (d) => (await rows(`SELECT \`value\` FROM \`${d}\`.app_settings WHERE \`key\` = 'internal_api_key'`))[0].value;
    expect(await keyOf(B)).toMatch(/^yci_[0-9A-Za-z]{22}$/);
    expect(await keyOf(B)).not.toBe(await keyOf(A));
    expect(await rows(`SELECT \`key\`, \`value\` FROM \`${B}\`.app_settings WHERE \`key\` IN ('alert_recipients', 'app_url', 'firm_timezone') ORDER BY \`key\``)).toEqual([
      { key: 'alert_recipients', value: 'it@birch.example.test' }, { key: 'app_url', value: 'https://birch.platform.example.test' }, { key: 'firm_timezone', value: 'Europe/London' },
    ]);
  });

  test('killed in the middle of the schema: resumed at the statement it stopped at; a dump that changed meanwhile stops it', async () => {
    // dies right after a trigger was created and BEFORE the ledger counted it
    let r = await killedRun(REQ_C, { dieAfter: (sql) => /^CREATE TRIGGER `trg_prevent_duplicate_update`/.test(sql) });
    expect(r.ok).toBe(false);
    const at = TEMPLATE.statements.findIndex((s) => s.name === 'trg_prevent_duplicate_update');
    expect(at).toBeGreaterThan(10);
    let [led] = await rows(`SELECT status, detail FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 4 AND step = 'schema'`);
    expect(led.status).toBe('running');
    expect(led.detail).toEqual({ applied: at, of: TEMPLATE.statements.length, hash: TEMPLATE.hash });
    expect(await count('SELECT COUNT(*) AS n FROM information_schema.triggers WHERE trigger_schema = ? AND trigger_name = ?', [C, 'trg_prevent_duplicate_update'])).toBe(1);
    // the dump changed in between: not resumed, nothing sent but SELECTs
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ten-t8e-'));
    const changed = path.join(dir, 'database.sql');
    fs.writeFileSync(changed, DUMP.replace('CREATE TABLE `app_settings` (', 'CREATE TABLE `app_settings` (\n  `extra` int DEFAULT NULL,'));
    const w = wire(root);
    r = await prov.provision(w, REQ_C, opts({ apply: true, dumpPath: changed }));
    fs.rmSync(dir, { recursive: true, force: true });
    expect(r).toMatchObject({ ok: false, problem: 'step schema' });
    expect(lines.join('\n')).toMatch(new RegExp(`ref/database\\.sql changed after ${at} of ${TEMPLATE.statements.length} statements had run`));
    expect(w.sent.filter((s) => WRITE.test(s) && !/^SET SESSION lock_wait_timeout/.test(s) && !/tenant_provisioning_steps/.test(s))).toEqual([]);
    // the same dump: resumed, the statement that had already run is not an error, none is run twice
    const w2 = wire(root);
    r = await prov.provision(w2, REQ_C, opts({ apply: true }));
    expect(r).toMatchObject({ ok: true, tenantId: 4, ran: ['schema', 'seed', 'verify'] });
    const resent = w2.sent.filter((s) => /^(CREATE (TABLE|TRIGGER|(?:SQL SECURITY \w+ )?VIEW)|ALTER TABLE) /.test(s));
    expect(resent).toEqual(TEMPLATE.statements.slice(at).filter((s) => s.kind !== 'set').map((s) => s.sql));
    [led] = await rows(`SELECT status, detail FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 4 AND step = 'schema'`);
    expect(led).toEqual({ status: 'done', detail: { applied: TEMPLATE.statements.length, of: TEMPLATE.statements.length, hash: TEMPLATE.hash, ...TEMPLATE.counts } });
    const a = await snapshot(A);
    const c = await snapshot(C);
    for (const part of Object.keys(a)) expect({ part, value: c[part] }).toEqual({ part, value: a[part] });
  });

  test('a schema nobody provisioned is never adopted, and a failed step leaves its CODE in the ledger, not its text', async () => {
    await root.query(`CREATE DATABASE \`${D}\``);
    await root.query(`CREATE TABLE \`${D}\`.\`keep\` (i int)`);
    const req = { slug: 'dune', dbName: D, hosts: [{ hostname: 'dune.platform.example.test', role: 'app' }, { hostname: 'www.dune.example.test', role: 'public' }, { hostname: 'alt.dune.example.test', role: 'public' }], timezone: 'UTC' };
    // known before anything is written: the tenants row is NOT inserted ahead of a database step that cannot work
    for (const apply of [false, true]) {
      lines = [];
      const w = wire(root);
      expect(await prov.provision(w, req, opts({ apply }))).toMatchObject({ ok: false, problem: 'step registry', ran: [] });
      expect(lines.join('\n')).toMatch(new RegExp(`a schema named ${D} already exists — never adopted`));
      expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
    }
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants WHERE slug = 'dune'`)).toBe(0);
    // the schema turns up AFTER the row was reserved (a run that died in between): the database step refuses it
    await root.query(`DROP DATABASE \`${D}\``);
    expect((await killedRun(req, { dieAfter: ledgerDone('registry') })).ok).toBe(false);
    expect(await ledgerOf(5)).toEqual({ validate: 'done', registry: 'done' });
    await root.query(`CREATE DATABASE \`${D}\``);
    await root.query(`CREATE TABLE \`${D}\`.\`keep\` (i int)`);
    for (const apply of [false, true]) {
      lines = [];
      const w = wire(root);
      expect(await prov.provision(w, req, opts({ apply }))).toMatchObject({ ok: false, problem: 'step database', ran: [] });
      expect(lines.join('\n')).toMatch(/already exists and this ledger did not start it — never adopted/);
      expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
    }
    expect(await rows(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ?`, [D])).toEqual([{ t: 'keep' }]);
    // even with a ledger row saying this run made the schema, objects the schema step did not create stop it
    await root.query(`INSERT INTO \`${MASTER}\`.tenant_provisioning_steps (tenant_id, step, status) VALUES (5, 'database', 'done')`);
    for (const apply of [false, true]) {
      lines = [];
      const w = wire(root);
      expect(await prov.provision(w, req, opts({ apply }))).toMatchObject({ ok: false, problem: 'step schema' });
      expect(lines.join('\n')).toMatch(/holds objects this ledger did not create/);
      expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
    }
    expect(await rows(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ?`, [D])).toEqual([{ t: 'keep' }]);
    await root.query(`DELETE FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 5 AND step = 'database'`);
    await root.query(`DROP DATABASE \`${D}\``);
    // a step that fails: the row says failed with a code; the detail it had is kept
    const victim = await mysql.createConnection(server);
    const failing = { query: async (a, ...rest) => {
      const sql = typeof a === 'string' ? a : a.sql;
      if (/^CREATE TRIGGER `before_insert_tasks`/.test(sql.trim())) throw Object.assign(new Error('SENTINEL-error-text with a row in it'), { code: 'ER_TEST_REFUSED' });
      return victim.query(a, ...rest);
    } };
    lines = [];
    const f = await prov.provision(failing, req, opts({ apply: true }));
    victim.destroy();
    expect(f).toMatchObject({ ok: false, failed: true, problem: 'step schema failed (ER_TEST_REFUSED)' });
    const [led] = await rows(`SELECT status, detail, finished_at FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 5 AND step = 'schema'`);
    expect(led.status).toBe('failed');
    expect(led.finished_at).not.toBeNull();
    expect(led.detail).toEqual({ code: 'ER_TEST_REFUSED', applied: TEMPLATE.statements.findIndex((s) => s.name === 'before_insert_tasks'), of: TEMPLATE.statements.length, hash: TEMPLATE.hash });
    expect(lines.join('\n')).not.toContain('SENTINEL-error-text');
    // "already there" is forgiven for the ONE statement at the resume point: an object further on that this run did not make stops it
    const stopped = TEMPLATE.statements.findIndex((x) => x.name === 'before_insert_tasks');
    const later = TEMPLATE.statements.slice(stopped + 1).find((x) => x.kind === 'trigger');
    expect(later).toBeDefined();
    const other = await mysql.createConnection({ ...server, database: D });
    try {
      await other.query(later.sql);
      lines = [];
      expect(await prov.provision(root, req, opts({ apply: true }))).toMatchObject({ ok: false, failed: true, problem: 'step schema failed (ER_TRG_ALREADY_EXISTS)' });
      await other.query(`DROP TRIGGER \`${later.name}\``);
    } finally { other.destroy(); }
    // and it is resumed from there
    expect(await prov.provision(root, req, opts({ apply: true }))).toMatchObject({ ok: true, tenantId: 5, ran: ['schema', 'seed', 'verify'] });
    expect((await rows(`SELECT detail FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 5 AND step = 'schema'`))[0].detail.code).toBeUndefined();
    // two public hosts in one request: ONE primary, the first
    expect((await ownHosts(D)).map((h) => [h.hostname, h.role, h.is_primary])).toEqual([['www.dune.example.test', 'public', 1], ['dune.platform.example.test', 'app', 0], ['alt.dune.example.test', 'public', 0]]);
  });

  test('each seeded user has its credentials row, written by the app\'s own writer: no hash, no link — so nobody signs in as one, and the tables agree as the app\'s own check reads them', async () => {
    const userSecrets = require('../lib/userSecrets');
    const secrets = (name) => rows(`SELECT \`user\`, password_hash, reset_token, reset_expires FROM \`${name}\`.user_secrets ORDER BY \`user\``);
    const BLANK = [{ user: 0, password_hash: null, reset_token: null, reset_expires: null }, { user: 1, password_hash: null, reset_token: null, reset_expires: null }];
    expect(await secrets(A)).toEqual(BLANK);
    expect(await rows(`SELECT \`user\`, username, user_auth, password_version FROM \`${A}\`.users ORDER BY \`user\``)).toEqual([
      { user: 0, username: 'automations', user_auth: 'authorized', password_version: 0 },
      { user: 1, username: prov.OPERATOR_USERNAME, user_auth: 'disabled', password_version: 0 },
    ]);
    // as the app reads them, on a connection of the tenant's own database
    const own = await mysql.createConnection({ ...server, database: A });
    try {
      for (const u of prov.SEED_USERS) {
        expect(await userSecrets.personWithHash(own, { username: u.username }, ['user', 'user_auth'])).toEqual({ user: u.user, user_auth: u.user_auth, password_hash: null });
      }
      expect([...await userSecrets.credentialFlags(own)]).toEqual([[0, { has_hash: false, reset_pending: false }], [1, { has_hash: false, reset_pending: false }]]);
      // what the coming drop of the old users columns waits on (scripts/userSecretsCreate.js): nobody without a row, no row without a person
      expect((await own.query('SELECT COUNT(*) AS people, COALESCE(SUM(s.user IS NULL), 0) AS missing FROM users u LEFT JOIN user_secrets s ON s.user = u.user'))[0].map((r) => [Number(r.people), Number(r.missing)])).toEqual([[2, 0]]);
      expect(Number((await own.query('SELECT COUNT(*) AS n FROM user_secrets s LEFT JOIN users u ON u.user = s.user WHERE u.user IS NULL'))[0][0].n)).toBe(0);
    } finally { await own.end(); }

    // a run again writes nothing; and a password the operator has since been given is not put back to none
    await root.query(`UPDATE \`${A}\`.user_secrets SET password_hash = 'not-a-real-hash' WHERE \`user\` = 1`);
    await root.query(`DELETE FROM \`${A}\`.user_secrets WHERE \`user\` = 0`);
    try {
      // the missing row is found by the checks …
      lines = [];
      let w = wire(root);
      expect(await prov.provision(w, REQ_A, opts())).toMatchObject({ ok: true, pending: 2, steps: expect.arrayContaining([{ name: 'seed', state: 'todo' }]) });
      expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
      const verify = prov.STEPS.find((x) => x.name === 'verify');
      const ctx = { send: async (sql, values) => (await root.query({ sql, values: values || [] }))[0], masterDb: MASTER, m: `\`${MASTER}\``, tenantId: 2, request: { ...REQ_A, hosts: REQ_A.hosts.map((h) => ({ ...h })), appUrl: 'https://acme.platform.example.test', alertRecipients: '' } };
      await expect(verify.run(ctx)).rejects.toMatchObject({ code: 'VERIFY_FAILED', message: expect.stringMatching(/users row 0 has no credentials row \(user_secrets\)/) });
      // … and written by the next apply: that row only
      w = wire(root);
      expect(await prov.provision(w, REQ_A, opts({ apply: true }))).toMatchObject({ ok: true, ran: ['seed'] });
      expect(w.sent.filter((x) => /^INSERT INTO (?!`[^`]+`\.`tenant_provisioning_steps`)/.test(x))).toEqual(['INSERT INTO user_secrets (user, password_hash, reset_token, reset_expires) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), reset_token = VALUES(reset_token), reset_expires = VALUES(reset_expires)']);
      expect(await secrets(A)).toEqual([BLANK[0], { ...BLANK[1], password_hash: 'not-a-real-hash' }]);
      expect(await rows(`SELECT JSON_EXTRACT(detail, '$.credentials_rows') AS n FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 2 AND step = 'seed'`)).toEqual([{ n: 1 }]);
    } finally {
      await root.query(`UPDATE \`${A}\`.user_secrets SET password_hash = NULL WHERE \`user\` = 1`);
    }
    expect(await secrets(A)).toEqual(BLANK);
    // a failure of the writer undoes the users rows written before it in the same transaction
    const broken = { slug: 'gum', dbName: G, hosts: [{ hostname: 'gum.platform.example.test', role: 'app' }], timezone: 'UTC' };
    lines = [];
    const w = wire(root, { before: async (sql) => { if (/^INSERT INTO user_secrets /.test(sql)) throw Object.assign(new Error('refused'), { code: 'ER_TEST_REFUSED' }); } });
    try {
      const r = await prov.provision(w, broken, opts({ apply: true }));
      expect(r).toMatchObject({ ok: false, problem: 'step seed failed (ER_TEST_REFUSED)' });
      expect(r.tenantId).toBeGreaterThan(5);
      expect(await count(`SELECT COUNT(*) AS n FROM \`${G}\`.users`)).toBe(0);
      expect(await count(`SELECT COUNT(*) AS n FROM \`${G}\`.user_secrets`)).toBe(0);
      expect(await count(`SELECT COUNT(*) AS n FROM \`${G}\`.app_settings`)).toBe(0);
      // a credentials row with no users row is never taken over by the user seeded under its number
      const seed = prov.STEPS.find((x) => x.name === 'seed');
      const gctx = () => ({ send: async (sql, values) => (await root.query({ sql, values: values || [] }))[0], masterDb: MASTER, m: `\`${MASTER}\``, tenantId: r.tenantId, request: { ...broken, appUrl: 'https://gum.platform.example.test', alertRecipients: '' } });
      expect(await seed.check(gctx())).toEqual({ state: 'todo' });
      await root.query(`INSERT INTO \`${G}\`.user_secrets (\`user\`, password_hash) VALUES (1, 'not-a-real-hash')`);
      expect(await seed.check(gctx())).toEqual({ state: 'problem', text: 'user_secrets holds a row for user 1 and users has no such row — this code never changes a row' });
      await root.query(`DELETE FROM \`${G}\`.user_secrets`);
      // a schema that has the other tables and not that one yet is "not seeded yet", not an error
      await root.query(`RENAME TABLE \`${G}\`.user_secrets TO \`${G}\`.user_secrets_away`);
      expect(await seed.check(gctx())).toEqual({ state: 'todo' });
    } finally {
      // this tenant is taken out of the registry again: the tests after this one count the tenants and number the next
      const [[gone]] = await root.query(`SELECT id FROM \`${MASTER}\`.tenants WHERE slug = 'gum'`);
      if (gone) {
        for (const t of ['tenant_provisioning_steps', 'tenant_hosts']) await root.query(`DELETE FROM \`${MASTER}\`.\`${t}\` WHERE tenant_id = ?`, [gone.id]);
        await root.query(`DELETE FROM \`${MASTER}\`.tenants WHERE id = ?`, [gone.id]);
      }
    }
  });

  test('the contacts trigger of a tenant logs in ITS zone as user 0; with no zone setting it logs in UTC and the update still goes through', async () => {
    const touch = async (name) => {
      await root.query(`INSERT INTO \`${name}\`.contacts (contact_fname, contact_lname, contact_phone) VALUES ('Ada', 'Example', '5550000001')`);
      const [{ id }] = await rows(`SELECT contact_id AS id FROM \`${name}\`.contacts WHERE contact_lname = 'Example'`);
      await root.query(`UPDATE \`${name}\`.contacts SET contact_phone = '5550000002' WHERE contact_id = ?`, [id]);
      const out = await rows(`SELECT log_type, log_by, log_link, TIMESTAMPDIFF(SECOND, log_date, CONVERT_TZ(UTC_TIMESTAMP(), 'UTC', ?)) AS off_zone, TIMESTAMPDIFF(SECOND, log_date, UTC_TIMESTAMP()) AS off_utc FROM \`${name}\`.log`, [name === A ? 'America/Chicago' : 'Asia/Tokyo']);
      await root.query(`DELETE FROM \`${name}\`.log`);
      await root.query(`DELETE FROM \`${name}\`.contacts`);
      return { id, out };
    };
    const a = await touch(A);
    expect(a.out).toHaveLength(1);
    expect(a.out[0]).toMatchObject({ log_type: 'update', log_by: 0 });
    expect(String(a.out[0].log_link)).toBe(String(a.id));
    expect(Math.abs(Number(a.out[0].off_zone))).toBeLessThan(5);
    expect(Math.abs(Number(a.out[0].off_utc))).toBeGreaterThan(3000);        // Chicago is hours from UTC
    await root.query(`DELETE FROM \`${C}\`.app_settings WHERE \`key\` = 'firm_timezone'`);
    const c = await touch(C);
    expect(c.out).toHaveLength(1);
    expect(c.out[0].log_by).toBe(0);
    expect(Math.abs(Number(c.out[0].off_utc))).toBeLessThan(5);
    // the next CHECK says so (the seed step and the verification are both to do again); --apply puts the row back,
    // after which the verification on record holds again
    expect(await prov.provision(root, REQ_C, opts())).toMatchObject({ ok: true, pending: 2 });
    expect(await prov.provision(root, REQ_C, opts({ apply: true }))).toMatchObject({ ok: true, ran: ['seed'], pending: 0 });
    expect(await rows(`SELECT \`value\` FROM \`${C}\`.app_settings WHERE \`key\` = 'firm_timezone'`)).toEqual([{ value: 'Asia/Tokyo' }]);
  });

  test('the verify step refuses a database that is not what the steps built, and says what is wrong', async () => {
    const verify = prov.STEPS.find((x) => x.name === 'verify');
    const ctx = { send: async (sql, values) => (await root.query({ sql, values: values || [] }))[0], masterDb: MASTER, m: `\`${MASTER}\``, tenantId: 4, request: { dbName: C, appUrl: 'https://cedar.platform.example.test', timezone: 'Asia/Tokyo', alertRecipients: '' } };
    expect(await verify.run(ctx)).toEqual(TEMPLATE.counts);
    await root.query(`CREATE TABLE \`${C}\`.\`test\` (i int)`);
    try {
      await expect(verify.run(ctx)).rejects.toMatchObject({ code: 'VERIFY_FAILED', message: expect.stringMatching(/holds a `test` table/) });
      expect(await verify.check(ctx)).toEqual({ state: 'todo' });
    } finally { await root.query(`DROP TABLE \`${C}\`.\`test\``); }
    expect(await verify.check(ctx)).toEqual({ state: 'done' });
    // the tenant's OWN hosts table with no active row: the request entry would answer 503 on every host of this tenant
    await root.query(`UPDATE \`${C}\`.\`hosts\` SET status = 'off'`);
    await expect(verify.run(ctx)).rejects.toMatchObject({ code: 'VERIFY_FAILED', message: expect.stringMatching(/own hosts table holds no active row — every request on its hosts would be answered 503/) });
    await root.query(`UPDATE \`${C}\`.\`hosts\` SET status = 'active'`);
    expect(await verify.run(ctx)).toEqual(TEMPLATE.counts);
    // a host row of the request that is gone: verification says which, and the seed step puts it back
    await root.query(`DELETE FROM \`${C}\`.\`hosts\``);
    await expect(verify.run({ ...ctx, request: { ...ctx.request, hosts: REQ_C.hosts } })).rejects.toMatchObject({ message: expect.stringMatching(/host cedar\.platform\.example\.test is missing from the tenant's own hosts table/) });
    expect(await prov.provision(root, REQ_C, opts())).toMatchObject({ ok: true, pending: 2 });
    expect(await prov.provision(root, REQ_C, opts({ apply: true }))).toMatchObject({ ok: true, ran: ['seed'], pending: 0 });
    expect(await ownHosts(C)).toEqual([{ hostname: 'cedar.platform.example.test', role: 'app', is_primary: 0, redirect_to_primary: 0, brand_id: null }]);
  });

  test('the tenant\'s own hosts table holds the request\'s hosts, active, as lib/publicHosts.js reads them — before the registry has turned any of them live', async () => {
    // lib/publicHosts.js's own statement, on a connection whose database is the tenant's
    expect(await ownHosts(A)).toEqual([
      { hostname: 'www.acme.example.test', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
      { hostname: 'acme.platform.example.test', role: 'app', is_primary: 0, redirect_to_primary: 0, brand_id: null },
    ]);
    expect(await ownHosts(B)).toEqual([{ hostname: 'birch.platform.example.test', role: 'app', is_primary: 0, redirect_to_primary: 0, brand_id: null }]);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${A}\`.\`hosts\``)).toBe(2);
    // the registry still holds them pending: it, not this table, is what gives a host to a tenant
    expect(await rows(`SELECT DISTINCT status FROM \`${MASTER}\`.tenant_hosts WHERE tenant_id IN (2, 3)`)).toEqual([{ status: 'pending' }]);
    // a row with another role than the request gives is a problem, never changed
    await root.query(`UPDATE \`${A}\`.\`hosts\` SET role = 'portal' WHERE hostname = 'www.acme.example.test'`);
    lines = [];
    const w = wire(root);
    expect(await prov.provision(w, REQ_A, opts({ apply: true }))).toMatchObject({ ok: false, problem: 'step seed' });
    expect(lines.join('\n')).toMatch(/own hosts row www\.acme\.example\.test has role portal, not public/);
    expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
    await root.query(`UPDATE \`${A}\`.\`hosts\` SET role = 'public' WHERE hostname = 'www.acme.example.test'`);
  });

  test('the three accounts are PRINTED, not created; created from that text they reach their own schema only', async () => {
    const before = await count('SELECT COUNT(*) AS n FROM mysql.user');
    const w = wire(root);
    const a = await prov.accountStatements(w, { tenantId: 2, dbName: A, prefix: PFX });
    expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect(await count('SELECT COUNT(*) AS n FROM mysql.user')).toBe(before);
    // what the read-only account is never to read: lib/roGrants.js's list, written out here — the engine is asked below
    const HELD = ['app_settings_versions', 'email_ingest_sources', 'mcp_auth_requests', 'mcp_tokens', 'user_secrets'];
    const liveTables = (await rows('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name', [A])).map((r) => r.t);
    for (const t of [...HELD, 'app_settings', 'users', 'ai_calls', 'ai_spend', 'cta_links']) expect([t, liveTables.includes(t)]).toEqual([t, true]);
    const roTables = liveTables.filter((t) => !HELD.includes(t));
    expect(a.notes).toEqual([NAMING, `the ro account is granted ${roTables.length} table(s) and view(s) one by one; not granted (lib/roGrants.js): app_settings_versions, email_ingest_sources, mcp_auth_requests, mcp_tokens, user_secrets. A table added to ${A} later is granted by the service itself, as the app account`]);
    expect(a.names).toEqual({ app: `${PFX}2_app`, ro: `${PFX}2_ro`, report: `${PFX}2_report` });
    const esc = exact(A);
    expect(a.statements.slice(0, 4)).toEqual([
      `CREATE USER '${PFX}2_app'@'%' IDENTIFIED BY '<a new password for the app account>';`,
      `CREATE USER '${PFX}2_ro'@'%' IDENTIFIED BY '<a new password for the ro account>';`,
      `CREATE USER '${PFX}2_report'@'%' IDENTIFIED BY '<a new password for the report account>';`,
      `GRANT ALL PRIVILEGES ON \`${esc}\`.* TO '${PFX}2_app'@'%' WITH GRANT OPTION;`,
    ]);
    // the ro account: one grant a table of the schema as it is — never a grant on the schema, never a held-back table
    expect(a.statements.slice(4, 4 + roTables.length)).toEqual(roTables.map((t) => `GRANT SELECT ON \`${A}\`.\`${t}\` TO '${PFX}2_ro'@'%';`));
    expect(a.statements.filter((x) => new RegExp(`TO '${PFX}2_ro'@'%';$`).test(x) && /^GRANT/.test(x))).toHaveLength(roTables.length);
    expect(a.statements.filter((x) => /\.\* TO /.test(x))).toHaveLength(1);
    // the report account: one per-column grant per table of the report manifest, on this schema, to this account
    const report = require('../scripts/reportGrantUserProvision');
    const { ALLOWED_TABLES } = require('../lib/reportSchema/manifest');
    const reportGrants = a.statements.slice(4 + roTables.length);
    expect(reportGrants).toHaveLength([...ALLOWED_TABLES].length);
    for (const g of reportGrants) expect(g).toMatch(new RegExp(`^GRANT SELECT \\(.+\\) ON \`${A}\`\\.\`[a-z0-9_]+\` TO '${PFX}2_report'@'%';$`));
    for (const t of report.FORBIDDEN_TABLES) expect(reportGrants.join('\n')).not.toMatch(new RegExp(`\\.\`${t}\``));
    // run as root what a person would run, with passwords made here
    const pw = SECRETS;                  // the passwords store-credentials is given below
    expect((await makeAccounts(2, A, pw)).statements).toEqual(a.statements);
    const as = (role) => mysql.createConnection({ ...server, user: a.names[role], password: pw[role] });
    const denied = (conn, sql) => conn.query(sql).then(() => 'allowed', (e) => e.code);
    const app = await as('app');
    const ro = await as('ro');
    const rep = await as('report');
    try {
      expect(await denied(app, `SELECT COUNT(*) FROM \`${A}\`.app_settings`)).toBe('allowed');
      expect(await denied(app, `INSERT INTO \`${A}\`.app_settings (\`key\`, \`value\`) VALUES ('t8e_probe', 'x')`)).toBe('allowed');
      expect(await denied(app, `DELETE FROM \`${A}\`.app_settings WHERE \`key\` = 't8e_probe'`)).toBe('allowed');
      for (const other of [B, MASTER, SRC]) expect(await denied(app, `SELECT COUNT(*) FROM \`${other}\`.${other === B ? 'app_settings' : other === MASTER ? 'tenants' : 'hosts'}`)).toMatch(/^ER_(TABLEACCESS|DBACCESS)_DENIED_ERROR$/);
      expect(await denied(ro, `SELECT COUNT(*) FROM \`${A}\`.users`)).toBe('allowed');
      // the ENGINE refuses the tables no key may read; the one its pool reads, a content table and a view are open
      for (const t of HELD) expect([t, await denied(ro, `SELECT COUNT(*) FROM \`${A}\`.\`${t}\``)]).toEqual([t, 'ER_TABLEACCESS_DENIED_ERROR']);
      expect(await denied(ro, `SELECT password_hash FROM \`${A}\`.user_secrets LIMIT 1`)).toBe('ER_TABLEACCESS_DENIED_ERROR');
      for (const t of ['app_settings', 'ai_calls', 'ai_spend']) expect([t, await denied(ro, `SELECT COUNT(*) FROM \`${A}\`.\`${t}\``)]).toEqual([t, 'allowed']);
      expect((await ro.query(`SHOW TABLES FROM \`${A}\``))[0].map((r) => Object.values(r)[0]).sort()).toEqual([...roTables].sort());
      for (const t of HELD) expect([t, await denied(ro, `SHOW CREATE TABLE \`${A}\`.\`${t}\``)]).toEqual([t, 'ER_TABLEACCESS_DENIED_ERROR']);
      // the option the app account holds reaches its own database only: not another tenant's, not the registry, not tenant 1's
      const roA = `'${a.names.ro}'@'%'`;
      for (const [other, t] of [[B, 'users'], [MASTER, 'tenants'], [SRC, 'hosts']]) {
        expect([other, await denied(app, `GRANT SELECT ON \`${other}\`.\`${t}\` TO ${roA}`)]).toEqual([other, expect.stringMatching(/^ER_(TABLEACCESS|DBACCESS)_DENIED_ERROR$/)]);
        expect([other, await denied(app, `GRANT SELECT ON \`${other}\`.* TO ${roA}`)]).toEqual([other, expect.stringMatching(/^ER_(TABLEACCESS|DBACCESS)_DENIED_ERROR$/)]);
      }
      expect(await denied(app, `GRANT SELECT ON *.* TO ${roA}`)).toBe('ER_ACCESS_DENIED_ERROR');
      expect(await denied(app, `CREATE USER '${PFX}9_app'@'%' IDENTIFIED BY 'x'`)).toBe('ER_SPECIFIC_ACCESS_DENIED_ERROR');
      expect((await rows(`SHOW GRANTS FOR '${a.names.app}'@'%'`)).map((r) => Object.values(r)[0]).sort()).toEqual([
        `GRANT ALL PRIVILEGES ON \`${esc}\`.* TO \`${a.names.app}\`@\`%\` WITH GRANT OPTION`,
        `GRANT USAGE ON *.* TO \`${a.names.app}\`@\`%\``,
      ]);
      expect((await rows(`SHOW GRANTS FOR ${roA}`)).map((r) => Object.values(r)[0]).sort()).toEqual([
        ...roTables.map((t) => `GRANT SELECT ON \`${A}\`.\`${t}\` TO \`${a.names.ro}\`@\`%\``),
        `GRANT USAGE ON *.* TO \`${a.names.ro}\`@\`%\``,
      ].sort());
      expect(await denied(ro, `UPDATE \`${A}\`.users SET user_lname = 'x' WHERE \`user\` = 0`)).toMatch(/^ER_TABLEACCESS_DENIED_ERROR$/);
      expect(await denied(ro, `SELECT COUNT(*) FROM \`${B}\`.users`)).toMatch(/^ER_(TABLEACCESS|DBACCESS)_DENIED_ERROR$/);
      const first = /^GRANT SELECT \(`([^`]+)`.*\) ON `[^`]+`\.`([^`]+)`/.exec(reportGrants[0]);
      expect(await denied(rep, `SELECT \`${first[1]}\` FROM \`${A}\`.\`${first[2]}\` LIMIT 1`)).toBe('allowed');
      expect(await denied(rep, `SELECT \`value\` FROM \`${A}\`.app_settings LIMIT 1`)).toMatch(/^ER_TABLEACCESS_DENIED_ERROR$/);
      expect(await denied(rep, `SELECT \`${first[1]}\` FROM \`${B}\`.\`${first[2]}\` LIMIT 1`)).toMatch(/^ER_(TABLEACCESS|DBACCESS)_DENIED_ERROR$/);
    } finally { await app.end(); await ro.end(); await rep.end(); }

    // ── the state is the one scripts/roGrantsProvision.js leaves, and the service's own upkeep (lib/roGrants.js) agrees ──
    const roGrants = require('../lib/roGrants');
    const factory = require('../lib/dbPoolFactory');
    const roScript = require('../scripts/roGrantsProvision');
    const roA = `'${a.names.ro}'@'%'`;
    const ENV = { user_ro: 'set', password_ro: 'set', K_SERVICE: 'svc', ENVIRONMENT: 'production' };
    const rootA = await mysql.createConnection({ ...server, database: A });
    const signIn = () => mysql.createConnection({ ...server, user: a.names.ro, password: pw.ro, database: A });
    const pools = [];
    const poolOf = (build, role) => { const p = factory[build]({ target: { config: { host: server.host, port: server.port } }, user: a.names[role], password: pw[role], database: A }); pools.push(p); return p; };
    const EXTRA = ['t8e_later', 't8e_copy', 't8e_more'];
    try {
      // the script itself, given this database and these accounts: nothing left to do, in CHECK and in --apply, and its
      // own proof — signed in as the read-only account, every withheld table refused in every form — passes
      const said = [];
      const rw = wire(rootA);
      const sopts = (apply) => ({ apply, roUser: a.names.ro, roHost: '%', appUser: a.names.app, appHost: '%', proveAs: signIn, log: (l) => said.push(String(l)) });
      expect(await roScript.run(rw, sopts(false))).toEqual({ ok: true, settled: true });
      expect(await roScript.run(rw, sopts(true))).toEqual({ ok: true });
      expect(rw.sent.filter((x) => /^(GRANT|REVOKE)\b/.test(x))).toEqual([]);
      expect(said.filter((l) => /^plan: /.test(l))).toEqual(Array(2).fill('plan: 0 table grants, 0 table grants taken away; GRANT OPTION for the app account: held; database-wide SELECT: gone'));
      expect(said.filter((l) => /^✓ 5\. /.test(l))).toEqual([`✓ 5. signed in as ${roA}: ${HELD.join(', ')} refused (1142) in every form; ${roTables.length} tables and views granted`]);

      const appPool = poolOf('buildMain', 'app');
      const roPool = poolOf('buildReadonly', 'ro');
      const upkeep = (env = ENV) => roGrants.reconcile(appPool, roPool, { env });
      const ro2 = await signIn();
      pools.push(ro2);
      mockAlert.mockClear();
      // the steady state after a provision: no GRANT, no alert
      expect(await upkeep()).toEqual({ granted: [] });
      expect(mockAlert).not.toHaveBeenCalled();
      // a table a migration adds: refused until the next look, which grants it — the service, signed in as the APP account
      await root.query(`CREATE TABLE \`${A}\`.t8e_later (i int)`);
      expect(await denied(ro2, 'SELECT COUNT(*) FROM t8e_later')).toBe('ER_TABLEACCESS_DENIED_ERROR');
      expect(await upkeep({ ...ENV, K_SERVICE: '' })).toEqual({ skipped: 'not the production service' });      // a developer's machine never grants
      expect(await denied(ro2, 'SELECT COUNT(*) FROM t8e_later')).toBe('ER_TABLEACCESS_DENIED_ERROR');
      expect(await upkeep()).toEqual({ granted: [`GRANT SELECT ON \`${A}\`.\`t8e_later\` TO ${roA}`] });
      expect((await rows('SELECT Grantor AS g FROM mysql.tables_priv WHERE Db = ? AND Table_name = ?', [A, 't8e_later'])).map((r) => String(r.g).split('@')[0])).toEqual([a.names.app]);      // name@the client's host
      expect(await denied(ro2, 'SELECT COUNT(*) FROM t8e_later')).toBe('allowed');
      expect(await upkeep()).toEqual({ granted: [] });
      expect(mockAlert).not.toHaveBeenCalled();
      // a look-alike (a column named as a withheld table's secret is): not granted, alerted once, and the state is steady
      await root.query(`CREATE TABLE \`${A}\`.t8e_copy (id int, token_hash char(64))`);
      expect(await upkeep()).toEqual({ granted: [] });
      expect(await denied(ro2, 'SELECT COUNT(*) FROM t8e_copy')).toBe('ER_TABLEACCESS_DENIED_ERROR');
      expect(mockAlert.mock.calls.map((c) => [c[0], c[1].kind, c[1].context.table, c[1].context.why])).toEqual([[{ sink: true }, 'ro_grants_withheld', 't8e_copy', 'column token_hash']]);
      expect(await upkeep()).toEqual({ granted: [] });
      expect(mockAlert).toHaveBeenCalledTimes(1);
      // printed again, the text is that state: the later table in, the look-alike out and named
      const again = await prov.accountStatements(root, { tenantId: 2, dbName: A, prefix: PFX });
      expect(again.statements.filter((x) => !a.statements.includes(x))).toEqual([`GRANT SELECT ON \`${A}\`.\`t8e_later\` TO ${roA};`]);
      expect(again.notes[1]).toContain('mcp_tokens, t8e_copy (column token_hash), user_secrets. A table added');
      // one grant too many (here root's own hand): the upkeep says so and grants NOTHING until root takes it back
      await root.query(`GRANT SELECT ON \`${A}\`.t8e_copy TO ${roA}`);
      await root.query(`CREATE TABLE \`${A}\`.t8e_more (i int)`);
      await expect(upkeep()).rejects.toMatchObject({ code: 'RO_GRANTS_OVER', over: ['t8e_copy (column token_hash)'] });
      expect(await denied(ro2, 'SELECT COUNT(*) FROM t8e_more')).toBe('ER_TABLEACCESS_DENIED_ERROR');
      // … which is what the operator runs for that tenant: the script, given this database and these accounts. It takes
      // the grant back, grants what was held up, and proves the end state; the upkeep then has nothing to do
      const rw2 = wire(rootA);
      expect(await roScript.run(rw2, sopts(true))).toEqual({ ok: true });
      expect(rw2.sent.filter((x) => /^(GRANT|REVOKE)\b/.test(x))).toEqual([`REVOKE SELECT ON \`${A}\`.\`t8e_copy\` FROM ${roA}`, `GRANT SELECT ON \`${A}\`.\`t8e_more\` TO ${roA}`]);
      // (the script closed the account's open connections: new pools, as a new revision has)
      expect(await roGrants.reconcile(poolOf('buildMain', 'app'), poolOf('buildReadonly', 'ro'), { env: ENV })).toEqual({ granted: [] });
      const ro3 = await signIn();
      pools.push(ro3);
      expect(await denied(ro3, 'SELECT COUNT(*) FROM t8e_copy')).toBe('ER_TABLEACCESS_DENIED_ERROR');
      expect(await denied(ro3, 'SELECT COUNT(*) FROM t8e_more')).toBe('allowed');
    } finally {
      for (const p of pools) await p.end().catch(() => {});
      // a grant outlives its table: taken back by name, so the account is left as the printed text makes it
      for (const t of EXTRA) { await root.query(`REVOKE SELECT ON \`${A}\`.\`${t}\` FROM ${roA}`).catch(() => {}); await root.query(`DROP TABLE IF EXISTS \`${A}\`.\`${t}\``); }
      await rootA.end();
    }
    expect((await rows(`SHOW GRANTS FOR ${roA}`)).map((r) => Object.values(r)[0]).filter((g) => EXTRA.some((t) => g.includes(`\`${t}\``)))).toEqual([]);

    // `_` in a database-level GRANT is a wildcard unless it is escaped: the neighbour whose name fits the pattern stays closed
    for (const d of [W, WS]) { await root.query(`CREATE DATABASE \`${d}\``); await root.query(`CREATE TABLE \`${d}\`.t (i int)`); }
    const w9 = await prov.accountStatements(root, { tenantId: 9, dbName: W, prefix: PFX });
    expect(w9.notes).toEqual([
      NAMING,
      `the ro account is granted 1 table(s) and view(s) one by one; not granted (lib/roGrants.js): none. A table added to ${W} later is granted by the service itself, as the app account`,
      `${W} has no table ${roGrants.WITHHELD.join(', ')} — the schema step is not done: print again once it is`,
      expect.stringMatching(/report account's grants are NOT complete/),
    ]);
    expect(w9.statements).toContain(`GRANT SELECT ON \`${W}\`.\`t\` TO '${PFX}9_ro'@'%';`);
    // a schema with no table yet: said, not printed as though it were done
    await root.query(`CREATE DATABASE \`${NEVER}\``);
    try {
      const none = await prov.accountStatements(root, { tenantId: 9, dbName: NEVER, prefix: PFX });
      expect(none.notes[1]).toBe(`the ro account has NO grant yet: ${NEVER} has no tables — print again once the schema step is done`);
      expect(none.statements.filter((x) => /_ro'@/.test(x))).toEqual([`CREATE USER '${PFX}9_ro'@'%' IDENTIFIED BY '<a new password for the ro account>';`]);
    } finally { await root.query(`DROP DATABASE \`${NEVER}\``); }
    const p9 = crypto.randomBytes(12).toString('hex');
    await root.query(w9.statements[0].replace(/;$/, '').replace(/'<[^>]+>'/, `'${p9}'`));
    await root.query(w9.statements.find((s) => /^GRANT ALL/.test(s)).replace(/;$/, ''));
    const nine = await mysql.createConnection({ ...server, user: w9.names.app, password: p9 });
    const nineA = `'${w9.names.app}'@'%'`;
    const grantsOfNine = async () => (await rows(`SHOW GRANTS FOR ${nineA}`)).map((r) => Object.values(r)[0]).sort();
    try {
      expect(w9.statements.find((s) => /^GRANT ALL/.test(s))).toBe(`GRANT ALL PRIVILEGES ON \`${exact(W)}\`.* TO ${nineA} WITH GRANT OPTION;`);
      expect(await denied(nine, `SELECT COUNT(*) FROM \`${W}\`.t`)).toBe('allowed');
      expect(await denied(nine, `SELECT COUNT(*) FROM \`${WS}\`.t`)).toMatch(/^ER_(TABLEACCESS|DBACCESS)_DENIED_ERROR$/);
      // …and its GRANT OPTION stops at its own schema: not the neighbour's table, not the neighbour, under either setting
      expect(await denied(nine, `GRANT SELECT ON \`${W}\`.t TO '${PFX}2_ro'@'%'`)).toBe('allowed');
      await root.query(`REVOKE SELECT ON \`${W}\`.t FROM '${PFX}2_ro'@'%'`);
      expect(await denied(nine, `GRANT SELECT ON \`${WS}\`.t TO '${PFX}2_ro'@'%'`)).toMatch(/^ER_(TABLEACCESS|DBACCESS)_DENIED_ERROR$/);
      expect(await denied(nine, `GRANT SELECT ON \`${WS}\`.* TO '${PFX}2_ro'@'%'`)).toMatch(/^ER_(TABLEACCESS|DBACCESS)_DENIED_ERROR$/);
      // the server gives the text back as it was written — it cannot be told from the line which way it is read
      expect(await grantsOfNine()).toEqual([`GRANT ALL PRIVILEGES ON \`${exact(W)}\`.* TO \`${w9.names.app}\`@\`%\` WITH GRANT OPTION`, `GRANT USAGE ON *.* TO \`${w9.names.app}\`@\`%\``]);
      await expect(login({ user: w9.names.app, password: p9, database: W })).resolves.toBeUndefined();
    } finally { await nine.end(); }
    // THE OTHER TEXT on this server — what a person gets who types the grant, or runs text printed on a server that
    // reads names the other way. At 0 it is a pattern: the account reaches the neighbour, and the login proof refuses
    // it. At 1 it names no schema: the account opens nothing, and the login proof fails.
    await root.query(`REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${nineA}`);
    await root.query(`GRANT ALL PRIVILEGES ON \`${inexact(W)}\`.* TO ${nineA} WITH GRANT OPTION`);
    expect(await grantsOfNine()).toEqual([`GRANT ALL PRIVILEGES ON \`${inexact(W)}\`.* TO \`${w9.names.app}\`@\`%\` WITH GRANT OPTION`, `GRANT USAGE ON *.* TO \`${w9.names.app}\`@\`%\``]);
    const typed9 = await mysql.createConnection({ ...server, user: w9.names.app, password: p9 });
    try {
      expect([await denied(typed9, `SELECT COUNT(*) FROM \`${W}\`.t`), await denied(typed9, `SELECT COUNT(*) FROM \`${WS}\`.t`)])
        .toEqual(PR ? ['ER_TABLEACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR'] : ['allowed', 'allowed']);
    } finally { await typed9.end(); }
    await expect(login({ user: w9.names.app, password: p9, database: W })).rejects.toMatchObject(PR ? { code: 'ER_DBACCESS_DENIED_ERROR' } : { code: 'GRANT_IS_A_PATTERN', scope: W });
    await root.query(`DROP USER ${nineA}`);

    // scripts/reportGrantUserProvision.js run() for a tenant's schema plans that schema and that account, and changes nothing in CHECK
    const said = [];
    const spy = jest.spyOn(console, 'log').mockImplementation((l) => said.push(String(l)));
    let planned;
    const w3 = wire(root);
    try { planned = await report.run(w3, { apply: false, db: B, userName: `${PFX}3_report`, userHost: '%' }); } finally { spy.mockRestore(); }
    expect(planned).toEqual({ ok: true });
    expect(w3.sent.filter((s) => !READ.test(s))).toEqual([]);
    const grants = said.filter((l) => /^ {2}GRANT /.test(l));
    expect(grants).toHaveLength([...ALLOWED_TABLES].length);
    for (const g of grants) expect(g).toMatch(new RegExp(`ON \`${B}\`\\.\`[a-z0-9_]+\` TO '${PFX}3_report'@'%';$`));
    expect(said.join('\n')).not.toContain(`\`${A}\``);

    // --apply --rotate naming ANOTHER tenant's account (tenant 2's, with tenant 3's schema): refused, nothing written —
    // it would revoke tenant 2's report grants and give its account tenant 3's
    const grantsOf = async () => (await rows(`SHOW GRANTS FOR '${PFX}2_report'@'%'`)).map((r) => Object.values(r)[0]).sort();
    const held = await grantsOf();
    expect(held.length).toBeGreaterThan(20);
    const runReport = async (o) => {
      const out = [];
      const sp = jest.spyOn(console, 'log').mockImplementation((l) => out.push(String(l)));
      const wr = wire(root);
      try { return { r: await report.run(wr, { apply: true, rotate: true, userName: `${PFX}2_report`, userHost: '%', ...o }), out: out.join('\n'), sent: wr.sent }; } finally { sp.mockRestore(); }
    };
    let rr = await runReport({ db: B, password: 'another-password-9' });
    expect(rr.r).toEqual({ ok: false });
    expect(rr.out).toMatch(new RegExp(`NO-GO — '${PFX}2_report'@'%' holds grants on \`${A}\`, not only on \`${B}\`: it is another tenant's account .* Nothing was changed\\.$`));
    expect(rr.sent.filter((x) => !READ.test(x))).toEqual([]);
    expect(await grantsOf()).toEqual(held);
    await login({ user: `${PFX}2_report`, password: SECRETS.report, database: A });      // the password was not rotated either
    // the same account on ITS schema: rotated and re-granted as before this check existed
    rr = await runReport({ db: A, password: SECRETS.report });
    expect(rr.r).toEqual({ ok: true });
    expect(rr.sent.filter((x) => /^ALTER USER/.test(x))).toHaveLength(1);
    expect(rr.sent.filter((x) => /^REVOKE /.test(x))).toHaveLength(held.length - 1);
    expect(rr.sent.filter((x) => /^GRANT /.test(x))).toHaveLength([...ALLOWED_TABLES].length);
    expect(await grantsOf()).toEqual(held);
    await login({ user: `${PFX}2_report`, password: SECRETS.report, database: A });
    const routine = rr.sent;

    // On the service's OWN database (env `database` — here A stands for it, its report account being env user_report):
    // any other account is refused before anything is read about it — one that does not exist, and one that holds only USAGE
    const ONE = { db: A, user: `${PFX}2_report` };
    const other = `${PFX}9_report`;
    const there = () => count('SELECT COUNT(*) AS n FROM mysql.user WHERE user = ?', [other]);
    try {
      for (const exists of [false, true]) {
        if (exists) await root.query(`CREATE USER '${other}'@'%' IDENTIFIED BY 'usage-only-9'`);
        for (const implicit of [ONE, { db: A, user: undefined }]) {
          rr = await runReport({ db: A, userName: other, password: 'another-password-9', rotate: exists, implicit });
          expect(rr.r).toEqual({ ok: false });
          expect(rr.out).toMatch(new RegExp(`NO-GO — \`${A}\` is the service's own database \\(env \`database\`\\), and '${other}'@'%' is not its report account \\(env \`user_report\`${implicit.user ? '' : ', which is not set'}\\)\\. .* Nothing was changed\\.$`));
          expect(rr.sent.filter((x) => !READ.test(x))).toEqual([]);
        }
        expect(await there()).toBe(exists ? 1 : 0);
        if (exists) expect((await rows(`SHOW GRANTS FOR '${other}'@'%'`)).map((r) => Object.values(r)[0])).toEqual([`GRANT USAGE ON *.* TO \`${other}\`@\`%\``]);
      }
      // the same account on ANOTHER schema is not this rule's business (a tenant's own run, with --database)
      rr = await runReport({ db: B, userName: other, password: 'usage-only-9', implicit: ONE });
      expect(rr.r).toEqual({ ok: true });
    } finally { await root.query(`DROP USER IF EXISTS '${other}'@'%'`); }
    // tenant 1's routine --apply --rotate, told which account is its own: statement for statement what it sends without the rule
    rr = await runReport({ db: A, password: SECRETS.report, implicit: ONE });
    expect(rr.r).toEqual({ ok: true });
    expect(rr.sent).toEqual(routine);
    expect(await grantsOf()).toEqual(held);
    await login({ user: `${PFX}2_report`, password: SECRETS.report, database: A });
  });

  // ── lib/masterCredentials.js itself, under a key made for this run ──
  // The module reads MASTER_CREDENTIALS_KEY once, at its first call: it is
  // loaded in its own registry with a random key, asked for its state (which
  // is that one read), and the environment is put back.
  const CIPHER_KEY = crypto.randomBytes(32).toString('base64');
  const CIPHER = (() => {
    const saved = process.env.MASTER_CREDENTIALS_KEY;
    process.env.MASTER_CREDENTIALS_KEY = CIPHER_KEY;
    try {
      let real;
      jest.isolateModules(() => { real = require('../lib/masterCredentials'); });
      if (real.keyState() !== 'ok') throw new Error('the test key was not accepted');
      return real;
    } finally {
      if (saved === undefined) delete process.env.MASTER_CREDENTIALS_KEY; else process.env.MASTER_CREDENTIALS_KEY = saved;
    }
  })();
  const credsFor = (id, secrets = SECRETS) => Object.fromEntries(prov.CREDENTIAL_ROLES.map((role) => [role, { username: `${PFX}${id}_${role}`, password: secrets[role] }]));

  test('activation is refused while the ledger or the credentials are incomplete — nothing changes', async () => {
    const w = wire(root);
    const r = await prov.activate(w, { slug: 'acme', apply: true, masterDb: MASTER, log });
    expect(r).toMatchObject({ ok: false, changed: false, problem: '4 thing(s) missing', tenantId: 2 });
    expect(lines).toEqual(['  ✗ ledger: step credentials is not done', '  ✗ no stored credential for the app account', '  ✗ no stored credential for the ro account', '  ✗ no stored credential for the report account']);
    expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect(await rows(`SELECT status FROM \`${MASTER}\`.tenants WHERE id = 2`)).toEqual([{ status: 'provisioning' }]);
    // two of three stored by hand, ledger untouched: still refused
    await root.query(`INSERT INTO \`${MASTER}\`.tenant_credentials (tenant_id, role, username, password_enc) VALUES (2, 'app', 'x', 'MCv1:x'), (2, 'ro', 'x', 'MCv1:x')`);
    expect(await prov.activate(root, { slug: 'acme', apply: true, masterDb: MASTER, log })).toMatchObject({ ok: false, problem: '2 thing(s) missing' });
    await root.query(`DELETE FROM \`${MASTER}\`.tenant_credentials WHERE tenant_id = 2`);
    expect(await prov.activate(root, { slug: 'nobody', apply: true, masterDb: MASTER, log })).toMatchObject({ ok: false, tenantId: null });
    expect(await prov.activate(root, { slug: '4lsg', apply: true, masterDb: MASTER, log })).toMatchObject({ ok: false, problem: 'tenant 1 is not managed here' });
  });

  test('store-credentials: CHECK proves the logins and writes nothing; --apply stores all three, encrypted for their own row, read back before the commit; never tenant 1; a password that does not open its account is never stored', async () => {
    const none = () => count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_credentials`);
    const store = (o) => prov.storeCredentials(o.conn || root, { slug: 'acme', credentials: credsFor(2), cipher: CIPHER, login, apply: true, masterDb: MASTER, log, ...o });
    expect(await store({ slug: '4lsg', credentials: credsFor(1) })).toMatchObject({ ok: false, problem: expect.stringMatching(/tenant 1 keeps its credentials in the service's environment/) });
    const partial = credsFor(2);
    delete partial.report;
    expect(await store({ credentials: partial })).toMatchObject({ ok: false, problem: expect.stringMatching(/report account's name is missing/) });
    expect(await store({ credentials: { ...credsFor(2), ro: { username: `${PFX}2_ro`, password: '' } } })).toMatchObject({ ok: false, problem: "the ro account's password is missing" });
    expect(await store({ cipher: null })).toMatchObject({ ok: false, problem: expect.stringMatching(/no credential cipher/) });
    expect(await store({ login: undefined })).toMatchObject({ ok: false, problem: 'no way to prove that the accounts log in' });
    // a password that is not the account's, an account that does not exist: NO-GO, nothing written
    await root.query(`CREATE USER '${PFX}7_app'@'%' IDENTIFIED BY ?`, [SECRETS.app]);
    await mysql.createConnection({ ...server, user: `${PFX}7_app`, password: SECRETS.app }).then((c) => c.end());      // it does log in — to no database
    for (const [creds, text] of [
      [{ ...credsFor(2), ro: { username: `${PFX}2_ro`, password: `${SECRETS.ro}x` } }, new RegExp(`^the ro account ${PFX}2_ro does not log in to ${A} with the password given \\(ER_ACCESS_DENIED_ERROR\\) — nothing was written$`)],
      [{ ...credsFor(2), report: { username: `${PFX}7_report`, password: SECRETS.report } }, /^the report account \S+ does not log in to \S+ with the password given \(ER_ACCESS_DENIED_ERROR\)/],
      // a real account with its real password, that has nothing on THIS tenant's database
      [{ ...credsFor(2), app: { username: `${PFX}7_app`, password: SECRETS.app } }, new RegExp(`^the app account ${PFX}7_app does not log in to ${A} with the password given \\(ER_DBACCESS_DENIED_ERROR\\)`)],
    ]) {
      for (const apply of [false, true]) {
        const w = wire(root);
        const r = await store({ conn: w, credentials: creds, apply });
        expect(r).toMatchObject({ ok: false, problem: expect.stringMatching(text) });
        expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
      }
    }
    // an account that ALSO holds a database-level grant typed the other way (root, by hand). At 0 that text is a
    // pattern — it reaches every schema whose name fits — and the credentials are refused, whatever --apply; at 1
    // it names no schema, the account reaches what it did, and nothing is wrong with it.
    await root.query(`GRANT SELECT ON \`${inexact(A)}\`.* TO '${PFX}2_ro'@'%'`);
    try {
      for (const apply of PR ? [false] : [false, true]) {
        const w = wire(root);
        const r = await store({ conn: w, apply });
        if (PR) expect(r).toMatchObject({ ok: true, pending: 1 });
        else expect(r).toMatchObject({ ok: false, problem: `the ro account ${PFX}2_ro holds a database-level grant whose schema name this server reads as a PATTERN (${A}): it reaches every schema whose name fits, not ${A} alone — as root, revoke it and grant again from the text provision prints on this server; nothing was written` });
        expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
      }
    } finally { await root.query(`REVOKE SELECT ON \`${inexact(A)}\`.* FROM '${PFX}2_ro'@'%'`); }
    const broken = { ...CIPHER, encrypt() { throw Object.assign(new Error(`SENTINEL-cipher-text ${SECRETS.app}`), { code: 'MASTER_CREDENTIALS_KEY_UNSET' }); } };
    expect(await store({ cipher: broken })).toMatchObject({ ok: false, problem: 'the cipher refused (MASTER_CREDENTIALS_KEY_UNSET)' });
    expect(await none()).toBe(0);
    expect((await ledgerOf(2)).credentials).toBeUndefined();
    // a cipher that does not give back what it took: found before the commit, all three rolled back, the step is not done
    const lossy = { ...CIPHER, decrypt: () => 'something else' };
    expect(await store({ cipher: lossy })).toMatchObject({ ok: false, problem: 'the rows did not decrypt to what was given — rolled back, nothing was written' });
    expect(await none()).toBe(0);
    expect((await ledgerOf(2)).credentials).toBe('failed');
    expect(await prov.activate(root, { slug: 'acme', apply: true, masterDb: MASTER, log })).toMatchObject({ ok: false, problem: '4 thing(s) missing' });

    // CHECK (the default): each login proven, what would be stored said, nothing written
    lines = [];
    let w = wire(root);
    expect(await store({ conn: w, apply: false })).toEqual({ ok: true, problem: null, tenantId: 2, pending: 1 });
    expect(await store({ conn: w, apply: undefined })).toEqual({ ok: true, problem: null, tenantId: 2, pending: 1 });
    expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
    expect(lines.slice(0, 7)).toEqual([
      `  ✓ app: account ${PFX}2_app logs in to ${A}`, `  ✓ ro: account ${PFX}2_ro logs in to ${A}`, `  ✓ report: account ${PFX}2_report logs in to ${A}`,
      `  would: store the app credential (account ${PFX}2_app)`, `  would: store the ro credential (account ${PFX}2_ro)`, `  would: store the report credential (account ${PFX}2_report)`,
      '  tenant 2 (acme) is provisioning',
    ]);
    expect(await none()).toBe(0);

    w = wire(root);
    const r = await store({ conn: w });
    expect(r).toEqual({ ok: true, problem: null, tenantId: 2, pending: 0 });
    const firstWrite = w.sent.findIndex((x) => !READ.test(x));
    expect(w.sent[firstWrite]).toBe('SET SESSION lock_wait_timeout = 5');
    // read back INSIDE the transaction: the SELECT of the rows comes before the COMMIT
    const readBack = w.sent.findIndex((x) => /^SELECT role, username, password_enc FROM/.test(x));
    expect(readBack).toBeGreaterThan(w.sent.indexOf('START TRANSACTION'));
    expect(readBack).toBeLessThan(w.sent.indexOf('COMMIT'));
    const stored = await rows(`SELECT role, username, password_enc FROM \`${MASTER}\`.tenant_credentials WHERE tenant_id = 2 ORDER BY role`);
    expect(stored.map((x) => [x.role, x.username])).toEqual([['app', `${PFX}2_app`], ['report', `${PFX}2_report`], ['ro', `${PFX}2_ro`]]);
    for (const x of stored) {
      expect(x.password_enc).toMatch(/^MCv1:/);
      expect(x.password_enc).not.toContain(SECRETS[x.role]);
      expect(CIPHER.decrypt(x.password_enc, { tenantId: 2, role: x.role, username: x.username })).toBe(SECRETS[x.role]);
      // bound to its row: another tenant's id does not open it
      expect(() => CIPHER.decrypt(x.password_enc, { tenantId: 3, role: x.role, username: x.username })).toThrow();
    }
    expect((await ledgerOf(2)).credentials).toBe('done');
    // again, after the accounts' passwords changed: the old ones no longer log in (nothing replaced); the new ones replace the rows
    const next = { app: `${SECRETS.app}-2`, ro: `${SECRETS.ro}-2`, report: `${SECRETS.report}-2` };
    for (const role of prov.CREDENTIAL_ROLES) await root.query(`ALTER USER '${PFX}2_${role}'@'%' IDENTIFIED BY ?`, [next[role]]);
    expect(await store({})).toMatchObject({ ok: false, problem: expect.stringMatching(/does not log in/) });
    lines = [];
    expect((await store({ credentials: credsFor(2, next) })).ok).toBe(true);
    expect(lines).toContain(`  will: REPLACE the stored app credential (account ${PFX}2_app)`);
    const again = await rows(`SELECT role, username, password_enc FROM \`${MASTER}\`.tenant_credentials WHERE tenant_id = 2 ORDER BY role`);
    expect(again).toHaveLength(3);
    for (const x of again) expect(CIPHER.decrypt(x.password_enc, { tenantId: 2, role: x.role, username: x.username })).toBe(next[x.role]);
  });

  test('activate: CHECK changes nothing; --apply turns the tenant and its pending hosts live; again → nothing to do', async () => {
    let w = wire(root);
    let r = await prov.activate(w, { slug: 'acme', masterDb: MASTER, log });
    expect(r).toMatchObject({ ok: true, changed: false, pending: 1 });
    expect(lines).toEqual(['  would: set tenant 2 (acme) provisioning → active and 2 host row(s) pending → active']);
    expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
    // a seeded row that went missing since: refused
    const [saved] = await rows(`SELECT * FROM \`${A}\`.app_settings WHERE \`key\` = 'operator_access'`);
    await root.query(`DELETE FROM \`${A}\`.app_settings WHERE \`key\` = 'operator_access'`);
    lines = [];
    expect(await prov.activate(root, { slug: 'acme', apply: true, masterDb: MASTER, log })).toMatchObject({ ok: false, changed: false });
    expect(lines).toEqual(['  ✗ setting operator_access is missing']);
    await root.query(`INSERT INTO \`${A}\`.app_settings (\`key\`, \`value\`, is_secret, is_editable) VALUES (?, ?, ?, ?)`, [saved.key, saved.value, saved.is_secret, saved.is_editable]);
    // the FIRST activation is of exactly what the schema step built: a table more is refused
    await root.query(`CREATE TABLE \`${A}\`.\`not_from_the_template\` (i int)`);
    lines = [];
    expect(await prov.activate(root, { slug: 'acme', apply: true, masterDb: MASTER, log })).toMatchObject({ ok: false, changed: false });
    expect(lines).toEqual([expect.stringMatching(/tables .* not what the schema step built/)]);
    await root.query(`DROP TABLE \`${A}\`.\`not_from_the_template\``);
    // another connection holds the registry's lock (another operator's run): refused, nothing written; a CHECK still answers
    const holder = await mysql.createConnection(server);
    try {
      expect((await holder.query('SELECT GET_LOCK(?, 0) AS got', [`yc_provision:${MASTER}`]))[0][0].got).toBe(1);
      for (const [what, run] of [
        ['activate', (c) => prov.activate(c, { slug: 'acme', apply: true, masterDb: MASTER, log })],
        ['provision', (c) => prov.provision(c, { ...REQ_B, hosts: [...REQ_B.hosts, { hostname: 'more.birch.example.test', role: 'public' }] }, opts({ apply: true }))],
        ['store-credentials', (c) => prov.storeCredentials(c, { slug: 'acme', credentials: credsFor(2, { app: `${SECRETS.app}-2`, ro: `${SECRETS.ro}-2`, report: `${SECRETS.report}-2` }), cipher: CIPHER, login, apply: true, masterDb: MASTER, log })],
      ]) {
        const wl = wire(root);
        const out = await run(wl);
        expect({ what, ok: out.ok, problem: out.problem }).toEqual({ what, ok: false, problem: what === 'provision' ? 'the provisioning lock is held' : expect.stringMatching(/^another run holds the provisioning lock/) });
        expect({ what, wrote: wl.sent.filter((x) => !READ.test(x)) }).toEqual({ what, wrote: [] });
      }
      expect(await prov.activate(root, { slug: 'acme', masterDb: MASTER, log })).toMatchObject({ ok: true, pending: 1 });
    } finally { holder.destroy(); }
    expect(await rows(`SELECT status FROM \`${MASTER}\`.tenants WHERE id = 2`)).toEqual([{ status: 'provisioning' }]);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_hosts WHERE hostname = 'more.birch.example.test'`)).toBe(0);
    w = wire(root);
    r = await prov.activate(w, { slug: 'acme', apply: true, masterDb: MASTER, log });
    expect(r).toMatchObject({ ok: true, changed: true, tenantId: 2 });
    const firstWrite = w.sent.findIndex((s) => /^(INSERT|UPDATE|START)\b/.test(s));
    expect(w.sent[firstWrite - 1]).toBe('SET SESSION lock_wait_timeout = 5');
    expect(w.sent.filter((s) => /^UPDATE\b/.test(s))).toHaveLength(2);
    expect(await rows(`SELECT status FROM \`${MASTER}\`.tenants WHERE id = 2`)).toEqual([{ status: 'active' }]);
    expect(await rows(`SELECT DISTINCT status FROM \`${MASTER}\`.tenant_hosts WHERE tenant_id = 2`)).toEqual([{ status: 'active' }]);
    expect((await ledgerOf(2)).activate).toBe('done');
    // no other tenant's rows moved
    expect(await rows(`SELECT id, status FROM \`${MASTER}\`.tenants WHERE id <> 2 ORDER BY id`)).toEqual([{ id: 1, status: 'active' }, { id: 3, status: 'provisioning' }, { id: 4, status: 'provisioning' }, { id: 5, status: 'provisioning' }]);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_hosts WHERE tenant_id IN (3, 4, 5) AND status <> 'pending'`)).toBe(0);
    w = wire(root);
    r = await prov.activate(w, { slug: 'acme', apply: true, masterDb: MASTER, log });
    expect(r).toMatchObject({ ok: true, changed: false });
    expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
  });

  describe('the registry loader on what provisioning wrote', () => {
    let pool; let tenant; let reg; let savedKey;
    beforeAll(async () => {
      // the key the rows were stored under: the loader reads it once, at its first load
      savedKey = process.env.MASTER_CREDENTIALS_KEY;
      process.env.MASTER_CREDENTIALS_KEY = CIPHER_KEY;
      pool = mysql.createPool({ ...server, database: MASTER, connectionLimit: 2 });
      jest.isolateModules(() => {
        tenant = require('../lib/tenant');
        reg = require('../lib/tenantRegistry');
      });
      reg._test({ db: pool });
    });
    afterAll(async () => {
      if (savedKey === undefined) delete process.env.MASTER_CREDENTIALS_KEY; else process.env.MASTER_CREDENTIALS_KEY = savedKey;
      if (pool) await pool.end();
    });
    beforeEach(() => {
      mockAlert.mockReset();
      jest.spyOn(console, 'log').mockImplementation(() => {});
      jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => jest.restoreAllMocks());

    test('the activated tenant is live with its hosts; the ones still being provisioned are known and not live; nobody is set aside', async () => {
      expect(await reg.refresh()).toBe(true);
      expect(mockAlert).not.toHaveBeenCalled();
      expect(tenant.all().map((t) => [t.id, t.slug])).toEqual([[1, '4lsg'], [2, 'acme']]);
      expect(tenant.active().map((t) => t.id)).toEqual([1, 2]);
      expect(tenant.record(tenant.byId(2))).toEqual({
        dbName: A, status: 'active', credentialRef: null, docBucket: null, uploadsBucket: null, archiveBucket: null,
        hosts: [{ hostname: 'acme.platform.example.test', role: 'app', kind: 'platform' }, { hostname: 'www.acme.example.test', role: 'public', kind: 'custom' }],
      });
      expect(tenant.byId(3)).toBeNull();                       // provisioning: an object, not live
    });

    test('suspend: live, out of the scheduled fan-out; never tenant 1; activate brings it back', async () => {
      const said = [];
      const quiet = (l) => { said.push(String(l)); everyLine.push(String(l)); };
      expect(await prov.suspend(root, { slug: '4lsg', apply: true, masterDb: MASTER, log: quiet })).toMatchObject({ ok: false, changed: false, problem: expect.stringMatching(/tenant 1 cannot be suspended/) });
      expect(await prov.suspend(root, { slug: 'birch', apply: true, masterDb: MASTER, log: quiet })).toMatchObject({ ok: false, problem: 'tenant 3 is provisioning, not active' });
      const w = wire(root);
      expect(await prov.suspend(w, { slug: 'acme', masterDb: MASTER, log: quiet })).toMatchObject({ ok: true, changed: false, pending: 1 });
      expect(w.sent.filter((s) => !READ.test(s))).toEqual([]);
      expect(await prov.suspend(root, { slug: 'acme', apply: true, masterDb: MASTER, log: quiet })).toMatchObject({ ok: true, changed: true });
      expect(await rows(`SELECT id, status FROM \`${MASTER}\`.tenants WHERE id IN (1, 2) ORDER BY id`)).toEqual([{ id: 1, status: 'active' }, { id: 2, status: 'suspended' }]);
      expect(await reg.refresh()).toBe(true);
      expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
      expect(tenant.active().map((t) => t.id)).toEqual([1]);
      expect(await prov.suspend(root, { slug: 'acme', apply: true, masterDb: MASTER, log: quiet })).toMatchObject({ ok: true, changed: false });
      // a tenant that has lived has had migrations: its object counts are no longer the template's, and it still comes back
      await root.query(`CREATE TABLE \`${A}\`.\`added_by_a_later_migration\` (i int)`);
      try {
        expect(await prov.activate(root, { slug: 'acme', apply: true, masterDb: MASTER, log: quiet })).toMatchObject({ ok: true, changed: true });
        // and a host can still be added to it: pending until activate --apply, which holds to the same rule
        expect(await prov.provision(root, { ...REQ_A, hosts: [...REQ_A.hosts, { hostname: 'more.acme.example.test', role: 'public' }] }, opts({ apply: true, log: quiet }))).toMatchObject({ ok: true, ran: ['registry', 'seed'] });
        expect(await rows(`SELECT status FROM \`${MASTER}\`.tenant_hosts WHERE hostname = 'more.acme.example.test'`)).toEqual([{ status: 'pending' }]);
        expect((await ownHosts(A)).map((h) => [h.hostname, h.is_primary])).toEqual([['www.acme.example.test', 1], ['acme.platform.example.test', 0], ['more.acme.example.test', 0]]);
        expect(await prov.activate(root, { slug: 'acme', apply: true, masterDb: MASTER, log: quiet })).toMatchObject({ ok: true, changed: true });
        expect(await rows(`SELECT status FROM \`${MASTER}\`.tenant_hosts WHERE hostname = 'more.acme.example.test'`)).toEqual([{ status: 'active' }]);
      } finally { await root.query(`DROP TABLE \`${A}\`.\`added_by_a_later_migration\``); }
      // suspend, too, waits for nobody: with the lock held elsewhere it is refused
      const holder = await mysql.createConnection(server);
      try {
        await holder.query('SELECT GET_LOCK(?, 0)', [`yc_provision:${MASTER}`]);
        expect(await prov.suspend(root, { slug: 'acme', apply: true, masterDb: MASTER, log: quiet })).toMatchObject({ ok: false, changed: false, problem: expect.stringMatching(/^another run holds the provisioning lock/) });
      } finally { holder.destroy(); }
      expect(await rows(`SELECT status FROM \`${MASTER}\`.tenants WHERE id = 2`)).toEqual([{ status: 'active' }]);
      expect(await reg.refresh()).toBe(true);
      expect(tenant.active().map((t) => t.id)).toEqual([1, 2]);
    });
  });

  test('scripts/tenants.js: every verb ends on ONE GO / NO-GO line naming the next command; a password is read from stdin or the environment and never shown', async () => {
    const env = { PLATFORM_APP_ZONE: ZONE, TENANT_ACCOUNT_PREFIX: PFX };
    const run = async (argv, io = {}) => {
      lines = [];
      const w = wire(root);
      const r = await cli.main([...argv, '--master', MASTER], { conn: w, log, env, cipher: CIPHER, readStdin: async () => '', ...io });
      const verdicts = lines.filter((l) => /^\n(GO|NO-GO) — /.test(l));
      expect(verdicts).toHaveLength(1);
      expect(lines[lines.length - 1]).toBe(verdicts[0]);
      expect(r.ok).toBe(/^\nGO — /.test(verdicts[0]));
      return { last: verdicts[0].trim(), sent: w.sent, text: lines.join('\n') };
    };
    const base = 'node scripts/tenants.js';
    let o = await run(['list']);
    expect(o.last).toBe(`GO — 5 tenant(s) in ${MASTER}. Next: ${base} status <slug> --master ${MASTER}`);
    expect(o.text).toContain(`  2  acme  ${A}  active  hosts 3 active of 3`);
    expect(o.text).toContain(`  3  birch  ${B}  provisioning  hosts 0 active of 1`);
    expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);

    o = await run(['status', 'birch']);
    expect(o.last).toBe(`GO — tenant 3 (birch) is provisioning. Next: create the three accounts (${base} provision … prints them), then: ${base} store-credentials birch --stdin --master ${MASTER}`);
    expect(o.text).toContain('  step verify: done');
    expect(o.text).toContain('  step credentials: not started');
    expect(o.text).toContain('  credentials stored for: none');
    expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect((await run(['status', 'nobody'])).last).toBe(`NO-GO — no tenant with the slug "nobody" in ${MASTER}. Next: ${base} list --master ${MASTER}`);
    expect((await run(['status'])).last).toBe('NO-GO — status takes one tenant slug. Nothing was changed.');

    // provision, CHECK: the plan and the exact command that applies it
    const args = ['provision', '--slug', 'elm', '--db', NEVER, '--app-host', 'elm.platform.example.test', '--host', 'www.elm.example.test:public', '--timezone', 'America/Denver'];
    o = await run(args);
    expect(o.last).toBe(`GO — 6 step(s) to run, nothing changed yet. Next: ${base} provision --slug elm --db ${NEVER} --app-host elm.platform.example.test --host www.elm.example.test:public --timezone America/Denver --master ${MASTER} --apply`);
    expect(o.text).toContain('  would: insert tenant 6 (elm, ');
    expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants WHERE slug = 'elm'`)).toBe(0);
    o = await run(['provision', '--slug', 'elm', '--db', NEVER, '--app-host', 'elm.platform.example.test', '--host', 'no-role.example.test', '--timezone', 'America/Denver', '--id', 'six']);
    expect(o.last).toMatch(/^NO-GO — 2 problem\(s\) in the request \(above\); nothing was changed\. Fix it, then: node scripts\/tenants\.js provision /);
    expect(o.sent).toEqual([]);
    // provision --apply on a finished tenant: nothing runs, the accounts are printed, the next command is the tenant's
    o = await run(['provision', '--slug', 'birch', '--db', B, '--app-host', 'birch.platform.example.test', '--timezone', 'Europe/London', '--alert-email', 'it@birch.example.test', '--apply']);
    expect(o.last).toBe(`GO — tenant 3 (birch) is provisioned, status provisioning (nothing to do). Next: create the three accounts above, then: ${base} store-credentials birch --stdin --master ${MASTER}`);
    expect(o.text).toContain(`  CREATE USER '${PFX}3_app'@'%' IDENTIFIED BY '<a new password for the app account>';`);
    expect(o.text).toContain(`  GRANT SELECT ON \`${B}\`.\`users\` TO '${PFX}3_ro'@'%';`);
    expect(o.text).not.toMatch(new RegExp(`\\.\\* TO '${PFX}3_ro'`));
    expect(o.text).not.toMatch(new RegExp(`user_secrets\` TO '${PFX}3_ro'`));
    expect(o.text).toContain(`  GRANT ALL PRIVILEGES ON \`${exact(B)}\`.* TO '${PFX}3_app'@'%' WITH GRANT OPTION;`);
    expect(o.text).toContain(`  note: ${NAMING}`);
    expect(o.text).toMatch(/ {2}note: the ro account is granted \d+ table\(s\) and view\(s\) one by one; not granted \(lib\/roGrants\.js\): app_settings_versions, email_ingest_sources, mcp_auth_requests, mcp_tokens, user_secrets\. A table added to \S+ later is granted by the service itself, as the app account/);
    expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);

    // store-credentials: refused without all three; CHECK by default; from stdin; from the environment
    await makeAccounts(3, B, SECRETS);
    await makeAccounts(4, C, SECRETS);
    await root.query(`CREATE USER '${PFX}8_ro'@'%' IDENTIFIED BY ?`, [SECRETS.ro]);
    await root.query(`GRANT SELECT ON \`${exact(C)}\`.* TO '${PFX}8_ro'@'%'`);
    const io = { login };
    o = await run(['store-credentials', 'birch', '--apply'], { ...io, env: { ...env, TENANT_APP_PASSWORD: SECRETS.app } });
    expect(o.last).toBe(`NO-GO — the ro account's password is missing. Set TENANT_APP_PASSWORD, TENANT_RO_PASSWORD and TENANT_REPORT_PASSWORD (or --stdin: three lines), then: ${base} store-credentials birch --master ${MASTER}`);
    expect((await run(['store-credentials', 'birch', '--apply'], { ...io, cipher: null })).last).toMatch(/^NO-GO — lib\/masterCredentials\.js is not in this build/);
    expect((await run(['store-credentials', 'birch', '--apply'], { ...io, cipher: { ...CIPHER, keyState: () => 'unset' } })).last).toMatch(/^NO-GO — MASTER_CREDENTIALS_KEY is not set to a usable key/);
    const typed = { ...io, readStdin: async () => `${SECRETS.app}\n${SECRETS.ro}\n${SECRETS.report}\n` };
    // a wrong password on stdin: the account does not log in, nothing is written
    o = await run(['store-credentials', 'birch', '--stdin', '--apply'], { ...io, readStdin: async () => `${SECRETS.app}\n${SECRETS.report}\n${SECRETS.ro}\n` });
    expect(o.last).toMatch(new RegExp(`^NO-GO — the ro account ${PFX}3_ro does not log in to ${B} with the password given \\(ER_ACCESS_DENIED_ERROR\\) — nothing was written\\. .* then: ${base} store-credentials birch --stdin --master ${MASTER}$`));
    expect(o.sent.filter((x) => !READ.test(x))).toEqual([]);
    // without --apply: CHECK — the logins are proven, nothing is written, the next command is the same one with --apply
    o = await run(['store-credentials', 'birch', '--stdin'], typed);
    expect(o.last).toBe(`GO — the three accounts log in; nothing was written. Next: ${base} store-credentials birch --stdin --apply --master ${MASTER}`);
    expect(o.text).toContain('store-credentials — CHECK (read-only); tenant 3 (birch)');
    expect(o.text).toContain(`  would: store the ro credential (account ${PFX}3_ro)`);
    expect(o.sent.filter((x) => !READ.test(x))).toEqual([]);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_credentials WHERE tenant_id = 3`)).toBe(0);
    expect((await ledgerOf(3)).credentials).toBeUndefined();
    o = await run(['store-credentials', 'birch', '--stdin', '--apply'], typed);
    expect(o.last).toBe(`GO — the three credentials of tenant 3 (birch) are stored, encrypted, and read back. Next: ${base} activate birch --master ${MASTER}`);
    expect(o.text).toContain(`  ✓ ro: stored for account ${PFX}3_ro`);
    const stored = await rows(`SELECT role, username, password_enc FROM \`${MASTER}\`.tenant_credentials WHERE tenant_id = 3 ORDER BY role`);
    expect(stored.map((x) => CIPHER.decrypt(x.password_enc, { tenantId: 3, role: x.role, username: x.username }))).toEqual([SECRETS.app, SECRETS.report, SECRETS.ro]);
    o = await run(['store-credentials', 'cedar', '--apply'], { ...io, env: { ...env, TENANT_APP_PASSWORD: SECRETS.app, TENANT_RO_PASSWORD: SECRETS.ro, TENANT_REPORT_PASSWORD: SECRETS.report, TENANT_RO_USER: `${PFX}8_ro` } });
    expect(o.last).toMatch(/^GO — the three credentials of tenant 4 \(cedar\) are stored/);
    expect((await rows(`SELECT username FROM \`${MASTER}\`.tenant_credentials WHERE tenant_id = 4 ORDER BY role`)).map((x) => x.username)).toEqual([`${PFX}4_app`, `${PFX}4_report`, `${PFX}8_ro`]);

    // activate / suspend: CHECK first, then --apply
    o = await run(['activate', 'birch']);
    expect(o.last).toBe(`GO — 1 change to make, nothing changed yet. Next: ${base} activate birch --master ${MASTER} --apply`);
    expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
    o = await run(['activate', 'birch', '--apply']);
    expect(o.last).toBe(`GO — tenant 3 (birch) is active (written and read back). Next: ${base} status birch --master ${MASTER}`);
    expect((await run(['activate', 'dune', '--apply'])).last).toBe(`NO-GO — 4 thing(s) missing; nothing was changed. Next: ${base} status dune --master ${MASTER}`);
    o = await run(['suspend', 'birch', '--apply']);
    expect(o.last).toBe(`GO — tenant 3 (birch) is suspended (written and read back). Next: ${base} status birch --master ${MASTER}`);
    expect((await run(['suspend', '4lsg', '--apply'])).last).toMatch(/^NO-GO — tenant 1 cannot be suspended/);
    expect(await rows(`SELECT id, status FROM \`${MASTER}\`.tenants ORDER BY id`)).toEqual([{ id: 1, status: 'active' }, { id: 2, status: 'active' }, { id: 3, status: 'suspended' }, { id: 4, status: 'provisioning' }, { id: 5, status: 'provisioning' }]);
  });

  test('a tenant seeded before the Automations row was given type 0 holds 1 there: status, provision and activate say so in one line; no verb refuses on it and none rewrites it', async () => {
    const NOTE = '  note: users row 0 (automations) has user_type 1; the seed gives 0 — left as it is: this code never changes a row';
    const types = async (name) => (await rows(`SELECT \`user\`, user_type FROM \`${name}\`.users ORDER BY \`user\``)).map((r) => [r.user, r.user_type]);
    const cliRun = async (argv) => {
      lines = [];
      const w = wire(root);
      const r = await cli.main([...argv, '--master', MASTER], { conn: w, log, env: { PLATFORM_APP_ZONE: ZONE, TENANT_ACCOUNT_PREFIX: PFX }, cipher: CIPHER, readStdin: async () => '' });
      const verdicts = lines.filter((l) => /^\n(GO|NO-GO) — /.test(l));
      expect(verdicts).toHaveLength(1);
      return { ok: r.ok, last: verdicts[0].trim(), sent: w.sent, said: [...lines] };
    };
    const notes = (said) => said.filter((l) => /note: users row/.test(l));
    const toUsers = (sent) => sent.filter((s) => /^(UPDATE|INSERT|DELETE|REPLACE)\b[^;]*`users`/i.test(s));
    expect(await rows(`SELECT id, status FROM \`${MASTER}\`.tenants WHERE id IN (3, 4) ORDER BY id`)).toEqual([{ id: 3, status: 'suspended' }, { id: 4, status: 'provisioning' }]);
    expect([await types(B), await types(C)]).toEqual([[[0, 0], [1, 1]], [[0, 0], [1, 1]]]);
    // as seeded today: nobody says anything
    expect(notes((await cliRun(['status', 'birch'])).said)).toEqual([]);
    expect((await prov.status(root, { slug: 'birch', masterDb: MASTER, seedNotes: true })).notes).toEqual([]);

    await root.query(`UPDATE \`${B}\`.users SET user_type = 1 WHERE \`user\` = 0`);
    await root.query(`UPDATE \`${C}\`.users SET user_type = 1 WHERE \`user\` = 0`);
    try {
      const allSent = [];
      // status
      let o = await cliRun(['status', 'birch']);
      allSent.push(...o.sent);
      expect([o.ok, o.last]).toEqual([true, `GO — tenant 3 (birch) is suspended. Next: node scripts/tenants.js activate birch --master ${MASTER}`]);
      expect(notes(o.said)).toEqual([NOTE]);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      // a users table the note cannot be read from (no such column): status is the GO it was, with no note
      await root.query(`ALTER TABLE \`${B}\`.users RENAME COLUMN user_type TO user_type_moved`);
      try {
        await expect(root.query(`SELECT user_type FROM \`${B}\`.users`)).rejects.toMatchObject({ code: 'ER_BAD_FIELD_ERROR' });
        o = await cliRun(['status', 'birch']);
        expect([o.ok, o.last]).toEqual([true, `GO — tenant 3 (birch) is suspended. Next: node scripts/tenants.js activate birch --master ${MASTER}`]);
        expect(notes(o.said)).toEqual([]);
        expect(o.sent.filter((s) => /`users`/.test(s))).toHaveLength(1);           // it was asked
      } finally { await root.query(`ALTER TABLE \`${B}\`.users RENAME COLUMN user_type_moved TO user_type`); }
      expect(notes((await cliRun(['status', 'birch'])).said)).toEqual([NOTE]);
      // provision again, CHECK then --apply: nothing to do, said once, no step runs
      for (const apply of [false, true]) {
        lines = [];
        const w = wire(root);
        const r = await prov.provision(w, REQ_B, opts({ apply }));
        allSent.push(...w.sent);
        expect(r).toMatchObject({ ok: true, pending: 0, ran: [], warnings: [] });
        expect(notes(lines)).toEqual([NOTE]);
        expect(lines.filter((l) => /✗|would:|WARNING/.test(l))).toEqual([]);
        expect(lines.filter((l) => /^ {2}= /.test(l))).toHaveLength(6);
      }
      // the verify step itself, run on it: no fault
      const verify = prov.STEPS.find((x) => x.name === 'verify');
      const ctx = { send: async (sql, values) => (await root.query({ sql, values: values || [] }))[0], masterDb: MASTER, m: `\`${MASTER}\``, tenantId: 3, lived: true, request: { ...REQ_B, hosts: REQ_B.hosts.map((h) => ({ ...h })), appUrl: 'https://birch.platform.example.test' } };
      await expect(verify.run(ctx)).resolves.toMatchObject({ tables: expect.any(Number) });
      expect(await verify.check(ctx)).toEqual({ state: 'done' });
      // activate (back from suspended): CHECK, then --apply; then suspend — each as before
      o = await cliRun(['activate', 'birch']);
      allSent.push(...o.sent);
      expect([o.ok, o.last]).toEqual([true, `GO — 1 change to make, nothing changed yet. Next: node scripts/tenants.js activate birch --master ${MASTER} --apply`]);
      expect(o.said.slice(0, -1)).toEqual([`activate — CHECK (read-only); tenant 3 (birch); registry schema ${MASTER}`, NOTE, '  would: set tenant 3 (birch) suspended → active']);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      o = await cliRun(['activate', 'birch', '--apply']);
      allSent.push(...o.sent);
      expect([o.ok, o.last]).toEqual([true, `GO — tenant 3 (birch) is active (written and read back). Next: node scripts/tenants.js status birch --master ${MASTER}`]);
      expect(notes(o.said)).toEqual([NOTE]);
      o = await cliRun(['suspend', 'birch', '--apply']);
      allSent.push(...o.sent);
      expect([o.ok, o.last]).toEqual([true, `GO — tenant 3 (birch) is suspended (written and read back). Next: node scripts/tenants.js status birch --master ${MASTER}`]);
      expect(notes(o.said)).toEqual([]);                       // suspend reads nothing of the tenant's own schema
      expect(o.sent.filter((s) => s.includes(B))).toEqual([]);
      // the FIRST activation of such a tenant (its object counts compared too): not refused
      lines = [];
      const w = wire(root);
      expect(await prov.activate(w, { slug: 'cedar', masterDb: MASTER, log })).toMatchObject({ ok: true, changed: false, pending: 1 });
      allSent.push(...w.sent);
      expect(lines).toEqual([NOTE, '  would: set tenant 4 (cedar) provisioning → active and 1 host row(s) pending → active']);
      // and nothing wrote to a users table: the row is as it was found
      expect(allSent.length).toBeGreaterThan(30);
      expect(toUsers(allSent)).toEqual([]);
      expect([await types(B), await types(C)]).toEqual([[[0, 1], [1, 1]], [[0, 1], [1, 1]]]);
    } finally {
      // what the operator runs by hand (ref/TENANCY_RUNBOOK.md P7): one row, and nothing when run again
      for (const name of [B, C]) {
        const fix = `UPDATE \`${name}\`.\`users\` SET \`user_type\` = 0 WHERE \`user\` = 0 AND \`username\` = 'automations' AND \`user_type\` = 1`;
        expect((await root.query(fix))[0].affectedRows).toBe(1);
        expect((await root.query(fix))[0].affectedRows).toBe(0);
      }
    }
    expect([await types(B), await types(C)]).toEqual([[[0, 0], [1, 1]], [[0, 0], [1, 1]]]);
    expect(notes((await cliRun(['status', 'birch'])).said)).toEqual([]);
    expect(await rows(`SELECT id, status FROM \`${MASTER}\`.tenants WHERE id IN (3, 4) ORDER BY id`)).toEqual([{ id: 3, status: 'suspended' }, { id: 4, status: 'provisioning' }]);
  });

  const REAL_CIPHER = path.join(__dirname, '..', 'lib', 'masterCredentials.js');
  test('with lib/masterCredentials.js under another key of its own: the stored rows decrypt with the service\'s key and no other row\'s binding', async () => {
    const saved = process.env.MASTER_CREDENTIALS_KEY;
    process.env.MASTER_CREDENTIALS_KEY = crypto.randomBytes(32).toString('base64');
    try {
      let real;
      jest.isolateModules(() => { real = require(REAL_CIPHER); });
      expect(real.keyState()).toBe('ok');
      await makeAccounts(5, D, SECRETS);
      const r = await prov.storeCredentials(root, { slug: 'dune', credentials: credsFor(5), cipher: real, login, apply: true, masterDb: MASTER, log });
      expect(r).toEqual({ ok: true, problem: null, tenantId: 5, pending: 0 });
      const stored = await rows(`SELECT role, username, password_enc FROM \`${MASTER}\`.tenant_credentials WHERE tenant_id = 5 ORDER BY role`);
      expect(stored).toHaveLength(3);
      for (const s of stored) {
        expect(real.looksEncrypted(s.password_enc)).toBe(true);
        expect(s.password_enc).not.toContain(SECRETS[s.role]);
        expect(real.decrypt(s.password_enc, { tenantId: 5, role: s.role, username: s.username })).toBe(SECRETS[s.role]);
        expect(() => real.decrypt(s.password_enc, { tenantId: 4, role: s.role, username: s.username })).toThrow();
      }
    } finally {
      if (saved === undefined) delete process.env.MASTER_CREDENTIALS_KEY; else process.env.MASTER_CREDENTIALS_KEY = saved;
    }
  });

  test('a tenant whose ledger says abandoned is not built again and not activated; its id is not given to the next tenant', async () => {
    await root.query(`INSERT INTO \`${MASTER}\`.tenant_provisioning_steps (tenant_id, step, status) VALUES (4, 'abandoned', 'done')`);
    try {
      for (const apply of [false, true]) {
        lines = [];
        const w = wire(root);
        expect(await prov.provision(w, REQ_C, opts({ apply }))).toMatchObject({ ok: false, problem: 'step validate' });
        expect(lines.join('\n')).toMatch(/tenant 4 was abandoned/);
        expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
      }
      lines = [];
      expect(await prov.activate(root, { slug: 'cedar', apply: true, masterDb: MASTER, log })).toMatchObject({ ok: false, changed: false });
      expect(lines).toContain('  ✗ the tenant was abandoned (its ledger says so)');
      expect(await rows(`SELECT status FROM \`${MASTER}\`.tenants WHERE id = 4`)).toEqual([{ status: 'provisioning' }]);
      // the row stays, so the next tenant is numbered after the highest id there is — never an id that was used
      const next = await prov.provision(root, { slug: 'fir', dbName: NEVER, hosts: [{ hostname: 'fir.platform.example.test', role: 'app' }], timezone: 'UTC' }, opts());
      expect(next).toMatchObject({ ok: true, tenantId: 6 });
    } finally { await root.query(`DELETE FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 4 AND step = 'abandoned'`); }
  });

  test('the SERVER must know the zone before anything is seeded with it, and a host name another tenant took meanwhile is refused at each write that would give it or turn it live', async () => {
    // the engine's own answer, by the statement provisioning sends: a name JavaScript would also refuse stands for one only JavaScript accepts
    const ASK = "SELECT CONVERT_TZ(NOW(), '+00:00', ?) IS NOT NULL AS ok";
    const UNKNOWN = 'Mars/Olympus_Mons';
    expect(Number((await rows(ASK, ['Europe/Paris']))[0].ok)).toBe(1);
    expect(Number((await rows(ASK, [UNKNOWN]))[0].ok)).toBe(0);
    const REQ_F = { slug: 'fir', dbName: F, hosts: [{ hostname: 'fir.platform.example.test', role: 'app' }, { hostname: 'www.fir.example.test', role: 'public' }], timezone: 'Europe/Paris' };
    const asUnknown = (on) => (sql, values) => (sql === ASK && values[0] === REQ_F.timezone && on() ? [UNKNOWN] : null);
    const inSeed = (sql) => sql === "SET SESSION sql_mode = 'NO_AUTO_VALUE_ON_ZERO'";

    // 1. the server does not know the request's zone: refused at the first step, in CHECK and in apply, nothing written
    for (const apply of [false, true]) {
      lines = [];
      const w = wire(root, { swap: asUnknown(() => true) });
      expect(await prov.provision(w, REQ_F, opts({ apply }))).toMatchObject({ ok: false, problem: 'step validate' });
      expect(lines.join('\n')).toMatch(/validate: the database server does not know the time zone Europe\/Paris \(CONVERT_TZ gives NULL\)/);
      expect(w.sent).toContain(ASK);
      expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
    }
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants WHERE slug = 'fir'`)).toBe(0);

    // 2. the registry step: the name is taken between the checks and the write — by another tenant's registry row, then by tenant 1's own table
    const takers = [
      [`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES ('www.fir.example.test', 3, 'public', 'custom', 'off')`, `DELETE FROM \`${MASTER}\`.tenant_hosts WHERE hostname = 'www.fir.example.test'`, /registry: failed \(HOST_HELD_ELSEWHERE\) — host www\.fir\.example\.test already belongs to tenant 3/],
      [`INSERT INTO \`${SRC}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES (7, 'www.fir.example.test', 'public', 0, 'off')`, `DELETE FROM \`${SRC}\`.\`hosts\` WHERE id = 7`, /registry: failed \(HOST_HELD_ELSEWHERE\) — host www\.fir\.example\.test is one of tenant 1's own hosts/],
    ];
    for (const [take, undo, said] of takers) {
      lines = [];
      let done = false;
      const w = wire(root, { before: async (sql) => { if (sql === 'START TRANSACTION' && !done) { done = true; await root.query(take); } } });
      try {
        expect(await prov.provision(w, REQ_F, opts({ apply: true }))).toMatchObject({ ok: false, problem: 'step registry failed (HOST_HELD_ELSEWHERE)' });
        expect(done).toBe(true);
        expect(lines.join('\n')).toMatch(said);
        expect(w.sent.filter((x) => /^(INSERT|UPDATE|CREATE)\b/i.test(x))).toEqual([]);
        expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenants WHERE slug = 'fir'`)).toBe(0);
        expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_hosts WHERE hostname = 'fir.platform.example.test'`)).toBe(0);
      } finally { await root.query(undo); }
    }
    expect(await count('SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = ?', [F])).toBe(0);

    // 3. the seed step, asked again at its own write: the zone first — nothing of the seed is kept
    lines = [];
    let seeding = false;
    let w = wire(root, { before: async (sql) => { if (inSeed(sql)) seeding = true; }, swap: asUnknown(() => seeding) });
    expect(await prov.provision(w, REQ_F, opts({ apply: true }))).toMatchObject({ ok: false, tenantId: 6, problem: 'step seed failed (ZONE_UNKNOWN_TO_SERVER)', ran: ['validate', 'registry', 'database', 'schema'] });
    expect(lines.join('\n')).toMatch(/seed: failed \(ZONE_UNKNOWN_TO_SERVER\) — the database server does not know the time zone Europe\/Paris/);
    const seeded = async () => [await count(`SELECT COUNT(*) AS n FROM \`${F}\`.\`app_settings\``), await count(`SELECT COUNT(*) AS n FROM \`${F}\`.\`users\``) + await count(`SELECT COUNT(*) AS n FROM \`${F}\`.\`user_secrets\``), await count(`SELECT COUNT(*) AS n FROM \`${F}\`.\`hosts\``)];
    expect(await seeded()).toEqual([0, 0, 0]);
    // the registry's rows for this tenant are written (their own step, their own transaction); its own `hosts` rows are not yet
    expect(await rows(`SELECT hostname, status FROM \`${MASTER}\`.tenant_hosts WHERE tenant_id = 6 ORDER BY hostname`)).toEqual([{ hostname: 'fir.platform.example.test', status: 'pending' }, { hostname: 'www.fir.example.test', status: 'pending' }]);
    expect((await ledgerOf(6)).seed).toBe('failed');
    expect(await rows(`SELECT JSON_UNQUOTE(JSON_EXTRACT(detail, '$.code')) AS code FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 6 AND step = 'seed'`)).toEqual([{ code: 'ZONE_UNKNOWN_TO_SERVER' }]);

    // … then the host: tenant 1 is given the name (spelt its own way) after this run's checks passed
    lines = [];
    let done = false;
    const TAKE = `INSERT INTO \`${SRC}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES (8, 'WWW.Fir.example.test.', 'public', 0, 'off')`;
    w = wire(root, { before: async (sql) => { if (inSeed(sql) && !done) { done = true; await root.query(TAKE); } } });
    try {
      expect(await prov.provision(w, REQ_F, opts({ apply: true }))).toMatchObject({ ok: false, problem: 'step seed failed (HOST_HELD_ELSEWHERE)' });
      expect(done).toBe(true);
      expect(lines.join('\n')).toMatch(/seed: failed \(HOST_HELD_ELSEWHERE\) — host www\.fir\.example\.test is one of tenant 1's own hosts/);
      expect(await seeded()).toEqual([0, 0, 0]);
      // and the next run is stopped by its checks, before any write
      for (const apply of [false, true]) {
        lines = [];
        w = wire(root);
        expect(await prov.provision(w, REQ_F, opts({ apply }))).toMatchObject({ ok: false, problem: 'step registry' });
        expect(lines.join('\n')).toMatch(/host www\.fir\.example\.test is one of tenant 1's own hosts/);
        expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
      }
    } finally { await root.query(`DELETE FROM \`${SRC}\`.\`hosts\` WHERE id = 8`); }
    // the name free again and the server asked about the real zone: the run finishes
    expect(await prov.provision(root, REQ_F, opts({ apply: true }))).toMatchObject({ ok: true, tenantId: 6, ran: ['seed', 'verify'] });
    expect(await rows(`SELECT \`value\` FROM \`${F}\`.\`app_settings\` WHERE \`key\` = 'firm_timezone'`)).toEqual([{ value: 'Europe/Paris' }]);
    // … and running the stage again is what brought the tenant's own rows level with the registry's
    expect(await ownHosts(F)).toEqual([{ hostname: 'www.fir.example.test', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null }, { hostname: 'fir.platform.example.test', role: 'app', is_primary: 0, redirect_to_primary: 0, brand_id: null }]);

    // 4. activation — the write that turns a name live. dune (5) is built and holds its credentials.
    const HELD = `INSERT INTO \`${SRC}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES (9, 'www.dune.example.test', 'public', 0, 'off')`;
    const FREE = `DELETE FROM \`${SRC}\`.\`hosts\` WHERE id = 9`;
    const dune = async () => [(await rows(`SELECT status FROM \`${MASTER}\`.tenants WHERE id = 5`))[0].status, await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_hosts WHERE tenant_id = 5 AND status <> 'pending'`)];
    await root.query(HELD);
    try {
      for (const apply of [false, true]) {
        lines = [];
        w = wire(root);
        expect(await prov.activate(w, { slug: 'dune', apply, masterDb: MASTER, log })).toMatchObject({ ok: false, changed: false, problem: '1 thing(s) missing' });
        expect(lines).toEqual(['  ✗ host www.dune.example.test is one of tenant 1\'s own hosts (its `hosts` table)']);
        expect(w.sent.filter((x) => !READ.test(x))).toEqual([]);
      }
    } finally { await root.query(FREE); }
    lines = [];
    done = false;
    w = wire(root, { before: async (sql) => { if (sql === 'START TRANSACTION' && !done) { done = true; await root.query(HELD); } } });
    try {
      expect(await prov.activate(w, { slug: 'dune', apply: true, masterDb: MASTER, log })).toMatchObject({ ok: false, changed: false, problem: 'not written (HOST_HELD_ELSEWHERE)' });
      expect(done).toBe(true);
      expect(w.sent.filter((x) => /^UPDATE\b/i.test(x))).toEqual([]);
      expect(await dune()).toEqual(['provisioning', 0]);
    } finally { await root.query(FREE); }
    // tenant 1's app_url set to one of the tenant's names since it was provisioned
    await root.query(`UPDATE \`${SRC}\`.\`app_settings\` SET \`value\` = 'https://WWW.dune.example.test.:8443/x' WHERE \`key\` = 'app_url'`);
    try {
      lines = [];
      expect(await prov.activate(root, { slug: 'dune', apply: true, masterDb: MASTER, log })).toMatchObject({ ok: false, changed: false, problem: '1 thing(s) missing' });
      expect(lines).toEqual(['  ✗ host www.dune.example.test is the host of tenant 1\'s app_url setting']);
    } finally { await root.query(`UPDATE \`${SRC}\`.\`app_settings\` SET \`value\` = 'https://Office.One.example.test./' WHERE \`key\` = 'app_url'`); }
    expect(await prov.activate(root, { slug: 'dune', masterDb: MASTER, log })).toMatchObject({ ok: true, changed: false, pending: 1 });
    expect(await dune()).toEqual(['provisioning', 0]);
  });

  test('no secret in the ledger or in anything a run printed: no password, no tenant\'s internal key, no error text', async () => {
    const led = JSON.stringify(await rows(`SELECT * FROM \`${MASTER}\`.tenant_provisioning_steps`));
    const printed = everyLine.join('\n');
    const keys = [];
    for (const d of [A, B, C, D]) keys.push((await rows(`SELECT \`value\` FROM \`${d}\`.app_settings WHERE \`key\` = 'internal_api_key'`))[0].value);
    expect(new Set(keys).size).toBe(4);
    expect(printed.length).toBeGreaterThan(2000);
    for (const secret of [...Object.values(SECRETS), ...keys, 'SENTINEL']) {
      expect(led.includes(secret)).toBe(false);
      expect(printed.includes(secret)).toBe(false);
    }
    expect(led).not.toMatch(/yci_|MCv1:/);
    // the ledger says what it should: every tenant's steps, by name, with a detail of counts and ids
    const steps = await rows(`SELECT tenant_id, step, status FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 3 ORDER BY step`);
    expect(steps.map((s) => `${s.step}:${s.status}`)).toEqual(['activate:done', 'credentials:done', 'database:done', 'registry:done', 'schema:done', 'seed:done', 'validate:done', 'verify:done']);
  });
});
