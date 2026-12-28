// tests/tenantIsolation.mysql.test.js
//
/**
 * TWO TENANTS, TWO DATABASES, ONE PROCESS — the isolation suite (tenancy S6a).
 *
 * The gate for the first real second tenant: from an empty MySQL it builds a
 * registry, a stand-in for tenant 1 and a second tenant `demo`, boots the real
 * server.js over them, and proves on ROWS IN BOTH DATABASES that nothing of
 * one firm reaches the other. Each lettered test is one property:
 *
 *   a  host → tenant        a name is served from its own tenant's database; a
 *                           name nobody holds, a registry name its tenant's own
 *                           hosts table lacks, a tenant's name not through the
 *                           front door, and an unnamed loopback call are 421
 *                           and write nothing (no row, no audit line)
 *   b  staff tokens         the other firm's JWT is the bad-signature 401; the
 *                           same user id and username on both sides; passwords
 *                           and the superuser step-up do not cross
 *   c  keys                 session key, machine key, internal key: unknown on
 *                           the other name; the machine-key cache asked A, B, A
 *                           and B, A, B; tick.fanout is tenant 1's to hold
 *   d  read-only SQL        each name reads its own rows through its own
 *                           read-only account; the ENGINE refuses all six
 *                           accounts on the other schema and on the registry
 *   e  writes               a contact, a scratch row and a setting land in one
 *                           database; the settings cache answers per tenant
 *   f  ticks                /process-jobs and /mailbox-ingest fan out from the
 *                           platform's name with the scope (or the internal
 *                           key); same-id jobs each write their OWN tenant's
 *                           marker row; no scope → tenant 1 only + an alert; a
 *                           failing tenant does not stop the other, and only a
 *                           code leaves it
 *   g  doorbells, self-calls a task for demo is delivered to demo and runs
 *                           demo's row of an id tenant 1 also has; on the wrong
 *                           name it is refused 200 with no row touched; the MCP
 *                           server's loopback call lands in its caller's
 *                           tenant; a forged x-yc-tenant is 421
 *   h  alerts               demo's critical: demo's system_alerts, demo's
 *                           sender, demo's recipients, demo's email_log; a 500
 *                           of demo's gives the platform sink a code and demo's
 *                           own database the text; tenant 1's is one row
 *   i  no tenant named      NO_TENANT from the probe route and from direct
 *                           calls; no task for a tenantless enqueue; the
 *                           "answered as the only tenant" tally stays empty
 *   j  tenant-bound tokens  booking form token, upload ticket, client-portal
 *                           session: each refused on the other tenant
 *   k  time zone            two zones 25 hours apart: each firm's "today"; a
 *                           firm with the setting removed is refused
 *                           (FIRM_TZ_UNSET, firmTimezone null, the booking page
 *                           500) and never answered in tenant 1's zone
 *   l  suspend, rotate      suspended: not served, no tick, tenant 1 untouched;
 *                           activated: back, the waiting job runs; credentials
 *                           stored again: demo's three pools are new objects,
 *                           tenant 1's the same, the old passwords dead
 *   f2 the Scheduler's path a tick on this machine's network address, not
 *                           through the door, on a name nobody holds: fans out
 *   e2 caches that differ   a custom field and a column only demo has: the
 *                           field-definition cache and update_db's column
 *                           lists, asked A, B, A
 *   m  a third row          a tenant left in `provisioning` by the real
 *                           provision (stopped at CREATE DATABASE) is not
 *                           live: 421, in no tick, NO_TENANT unchanged
 *
 * FOUND, NOT YET TRUE: nothing. No test was left out of this file for failing.
 * (Two things that are not isolation defects, for whoever builds on this: the
 * main pool, every tenant's app pool and the registry pool take NO port — see
 * the child's lib/dbTarget.js replacement — and a tenant's PUBLIC host answers
 * 404 on API routes: it is the landing surface, served to the tenant, not the
 * staff API.)
 *
 * WHAT IT DOES NOT COVER — sixteen green tests are these properties and no more.
 * Surfaces:
 *   - the front door in `enforce` or `off` mode: every request here is made in
 *     `accept` (through the door headers, on bare loopback, or — f2 — on this
 *     machine's network address)
 *   - "refused before any pool is touched" is proven as NO ROW and no audit
 *     line in either database, not at the socket
 *   - the hooks receiver per tenant, and doorbells other than the job kind
 *     (domain_event, hook_execution, hook_spool) delivered to the wrong tenant
 *   - /mailbox-ingest with a mailbox: none is configured, so what is shown is
 *     the fan-out and that each pass takes its OWN database's lock — not a
 *     message stored per tenant
 *   - per-tenant caches beyond the four exercised (machine keys, settings,
 *     field definitions, update_db's column lists): among them the rate
 *     limiter's buckets, the hook credential-header union, the phone-ingest
 *     firm-number cache, the brand cache, the field-definition column cache,
 *     each tenant's public-host list beyond the one "ghost" name in a
 *   - any report route (the report accounts are tried at the engine only)
 *   - uploads and storage: the ticket is signed by lib/uploadTicket.js inside
 *     the server (its mint route needs a storage provider) and only its check
 *     in upload-commit is the route's; no file is stored or served
 *   - the MCP OAuth connector (only a session key's /mcp calls are made)
 *   - /c/, /u/ and /m/ links with a real token of the other tenant, and
 *     impersonation ("view as") tokens
 *   - the portal's request-pin send (the PIN row is inserted; verify-pin and
 *     /api/portal/me are the routes)
 *   - SMS, the failure digest and the last-resort webhook of an alert
 *   - production's tenant 1, whose real accounts predate per-schema grants
 *   - CI: with no URL the suite is skipped there
 * Branches of the production process the child never takes:
 *   - K_SERVICE is unset, so lib/roGrants.js reconcile / reconcileSoon never
 *     runs: the accounts' grants are what the printed statements gave
 *   - NODE_ENV is unset (not 'production')
 *   - the database is reached over TCP, never the Cloud SQL socket
 *   - the front-door secret comes from the environment, not the app_settings row
 *   - node runs without --enable-experimental-regexp-engine (the Dockerfile's)
 *   - ERRTEST_ENABLED=1 mounts routes/_errtest.js, a route production does not have
 * Owned elsewhere: that a credential's ciphertext is bound to its own row
 * (tenant id, role, username — lib/masterCredentials.js) is proven by
 * tests/masterCredentials.test.js ("bound to its row") and
 * tests/tenantDb.pools.test.js ("a ciphertext copied from … does not
 * decrypt"); both fail when that binding is made constant. Not repeated here.
 *
 * HOW IT IS BUILT — nothing provisioning does is done by hand here:
 *   registry      scripts/ycMasterCreate.js + scripts/ycMasterProvisioningLedger.js
 *                 run(); its account from the statements the script prints
 *   tenant 1      a schema loaded from ref/database.sql through
 *                 services/platform/schemaTemplate.js (what a tenant gets), then
 *                 the few rows a firm has. Its three accounts are the SAME
 *                 printed statements a tenant gets (provisionTenant
 *                 accountStatements), so tenant 1 here has no grant outside its
 *                 schema either — production's tenant 1 predates that
 *   demo          scripts/tenants.js main(): provision → the three printed
 *                 CREATE USER / GRANT statements run as root → store-credentials
 *                 (a test MASTER_CREDENTIALS_KEY, the real login proof) → activate
 *   by hand       only what no command creates: each firm's first person, a
 *                 sending account, one booking page, the test's marker rows
 *
 * THE SERVER IS A CHILD PROCESS (tests/helpers/isolationServer.js, started by
 * tests/helpers/isolationWorld.js): the real server.js under plain `node`,
 * listening on a free loopback port, asked over HTTP the way the front door
 * asks it (x-yc-front-door + x-original-host). Not in jest's process, because
 * five modules take a jest-only branch there and refuse a real pool
 * (lib/tenantRegistry.js, lib/firmConfig.js, lib/publicHosts.js,
 * lib/appBuild.js, lib/healthProbe.js). Its environment is written out here,
 * key by key; `.env` is never read (dotenv is replaced in both processes), and
 * this process cannot load a pool module at all (the four jest.mock lines).
 * Four boundaries are replaced in the child and nothing else — dotenv,
 * lib/dbTarget.js (the port), nodemailer (a recorder: no mail is sent),
 * @google-cloud/tasks (a recorder that delivers through the door) — and any
 * DNS lookup but localhost fails and is recorded. The first test asserts every
 * pool's host, port, schema and account.
 *
 * GATE: YC_S6A_ISOLATION_MYSQL_URL = a MySQL 8.4 root URL on THIS machine
 * (127.0.0.1, localhost or ::1), not port 3306, whose database name ends in
 * `_master_test`. tests/helpers/twinUrl.js vets the port and `_test`; the host
 * and the `_master_test` ending are checked below, because the helper accepts
 * any host and this suite drops schemas and accounts as root. Unset or refused
 * either way → skipped with a warn line, nothing connected. The server needs
 * the named time zones loaded and partial_revokes = 0.
 *   env -i PATH="$PATH" HOME="$HOME" TZ=UTC \
 *     YC_S6A_ISOLATION_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_s6a_master_test \
 *     npx jest --maxWorkers=2 tests/tenantIsolation.mysql.test.js
 *
 * WHAT IT CREATES, AND DROPS: three schemas named from the URL's database
 * (`<stem>_master_test`, `<stem>_one_test`, `<stem>_demo_test`; a fourth name,
 * `<stem>_pending_test`, is only written in the registry) and seven accounts
 * `yc_s6a_*`. Both hooks drop them; afterAll FAILS the suite when a schema or
 * an account of that prefix is left. After a KILLED run nothing was dropped:
 * the stand-alone command is in ref/TENANCY_RUNBOOK.md.
 *
 * WHAT LISTENS: server.js listens on every interface (its own app.listen, as in
 * production), on a free port, for the length of the run — f2 needs exactly
 * that, the Scheduler's way in not being loopback.
 *
 * NOT WITH: it changes no server global. It READS @@partial_revokes and waits
 * (20 s steps, at most 2 minutes at each of three points; a hook cannot outlast
 * jest's 240 s whatever it waits for) while it is 1 — tests/tenantProvisioning.mysql.test.js
 * and tests/roGrants.mysql.test.js flip it for a moment. Provisioning prints
 * each database-level GRANT for the value the server has WHEN IT PRINTS
 * (scripts/ycMasterCreate.js grantNaming), so a flip between the print and the
 * run still leaves a grant that names no schema, or a pattern the login proof
 * refuses. Hence the wait, and hence a server left at 1 for good is a FAILED
 * run here (the wait ends), not a tested configuration. Its names are its own,
 * so it may share a server with those two for runs that do not overlap a
 * flip; give it its own URL database. TWO RUNS OF THIS SUITE AT ONCE COLLIDE,
 * on any URLs: each begins by dropping every `yc_s6a_%` account.
 *
 * ORDER: the tests share one world and run top to bottom; b mints nothing, c
 * mints the keys f, g, l, f2, e2 and m use, e renames the two firms (i reads the
 * names); f2, e2 and m come last (m leaves a third registry row behind).
 * Run the file whole. Every wait is bounded (`eventually`, the HTTP and control
 * timeouts, jest's 240 s).
 *
 * MUTATION-CHECKED against the product: 31 breaks of tenant keying in
 * lib/tenantDb.js, tenant.js, frontDoor.js, tokenTenant.js, apiKeys.js,
 * tickFanOut.js, firmConfig.js, alerting.js, doorbellTenant.js, taskQueue.js,
 * loopbackTenant.js and errorMiddleware.js, a kill being jest's exit code.
 * Three one-line breaks survive ALONE because the product guards the same
 * thing twice (the rotation compare in tenantDb's install and in tenantPool;
 * the host check in tickFanOut's plan and mayFanOut); each pair broken
 * together is killed. An independent review then broke 40 more lines; the nine
 * that survived it are each killed now (the mailbox pass's handle, the
 * unclaimed-token allowance, the unverified door claim, a self-call into a
 * suspended tenant, the lock name without its database, a provisioning row
 * counted as live, the field-definition and column-list cache keys; the
 * credential row binding by the two unit suites named above).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_S6A_ISOLATION_MYSQL_URL);
if (!TWIN.ok && process.env.YC_S6A_ISOLATION_MYSQL_URL) {
  console.warn(`[tenantIsolation.mysql] YC_S6A_ISOLATION_MYSQL_URL refused (${TWIN.reason}) — suite skipped, nothing connected`);
}
// Narrower than the helper: this suite DROPS schemas and accounts as root, so the server must be this machine's,
// and the database name must be the registry's (`<stem>_master_test`) — the two tenant schemas are named from it.
const HERE = (() => {
  if (!TWIN.ok) return { ok: false, reason: 'no vetted URL' };
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(TWIN.config.host)) return { ok: false, reason: 'the host is not this machine (127.0.0.1, localhost or ::1)' };
  if (!/^[a-z0-9]+(?:_[a-z0-9]+)*_master_test$/.test(TWIN.config.database)) return { ok: false, reason: 'the database name does not end in _master_test' };
  return { ok: true };
})();
if (TWIN.ok && !HERE.ok) {
  console.warn(`[tenantIsolation.mysql] the URL is refused by this suite (${HERE.reason}) — suite skipped, nothing connected`);
}
const gated = TWIN.ok && HERE.ok ? describe : describe.skip;

// THIS process never opens a pool of the app's: .env is never read, and tenant 1's pool modules cannot load here.
jest.mock('dotenv', () => ({ config: () => ({}) }));
jest.mock('../startup/db', () => { throw new Error('not in this process'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this process'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this process'); });
jest.mock('../startup/dbMaster', () => { throw new Error('not in this process'); });

jest.setTimeout(240000);

gated('two tenants, two databases, one process — isolation on a real engine', () => {
  const mysql = require('mysql2/promise');
  const bcrypt = require('bcrypt');
  const { start, freePort, eventually, ORIGIN_HOST } = require('./helpers/isolationWorld');
  // jest runs this callback even when the suite is skipped: nothing here may read what the gate withheld.
  const CONFIG = TWIN.ok && HERE.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_master_test' };
  const MASTER = CONFIG.database;
  const STEM = MASTER.replace(/_master_test$/, '');
  const ONE = `${STEM}_one_test`;
  const DEMO = `${STEM}_demo_test`;
  const PENDING = `${STEM}_pending_test`;        // the third tenant's: named in the registry, never created
  const ALL_DBS = [MASTER, ONE, DEMO, PENDING];
  const PFX = 'yc_s6a_t';                       // accounts yc_s6a_t<id>_<role>
  const REGISTRY_USER = 'yc_s6a_registry';
  const ACCOUNT_LIKE = 'yc\\_s6a\\_%';
  const ZONE = 'platform.example.test';
  const HOST = { one: 'one.platform.example.test', demo: 'demo.platform.example.test', demoPublic: 'www.demo-firm.example.test', ghost: 'ghost.demo-firm.example.test', nobody: 'nobody.example.test', pending: 'pending.platform.example.test', direct: 'svc-direct.run.example.test' };
  // 25 hours apart: the two firms' "today" is never the same date
  const TZ = { one: 'Pacific/Pago_Pago', demo: 'Pacific/Kiritimati' };
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
  const secret = (n = 18) => crypto.randomBytes(n).toString('hex');
  const PW = {
    registry: secret(),
    1: { app: secret(), ro: secret(), report: secret() },
    2: { app: secret(), ro: secret(), report: secret() },
    aliceOne: `one-${secret(8)}`, aliceDemo: `demo-${secret(8)}`,
  };
  const KEYS = { jwt: secret(32), door: secret(24), internalOne: null, internalDemo: null, errtest: secret(12), cipher: crypto.randomBytes(32).toString('base64'), credentials: crypto.randomBytes(32).toString('base64') };
  const provisionLog = [];
  const log = (l) => provisionLog.push(String(l));
  let root; let one; let demo; let world;
  const S = {};                                 // what the tests share: tokens and keys minted through the app's own routes

  const rowsOn = async (conn, sql, params) => (await conn.query(sql, params))[0];
  const countOn = async (conn, sql, params) => Number((await rowsOn(conn, sql, params))[0].n);
  const both = async (sql, params) => ({ one: await countOn(one, sql, params), demo: await countOn(demo, sql, params) });
  const refusedBy = (p) => p.then(() => null, (e) => e.errno);
  const as = (user, password, database) => mysql.createConnection({ host: CONFIG.host, port: CONFIG.port, user, password, ...(database ? { database } : {}), connectTimeout: 10000 });
  const ER = { DBACCESS: 1044, TABLEACCESS: 1142, ACCESS: 1045 };
  const jwtAuth = (t) => ({ authorization: `Bearer ${t}` });

  async function dropAccounts() {
    const users = await rowsOn(root, 'SELECT user AS u, host AS h FROM mysql.user WHERE user LIKE ?', [ACCOUNT_LIKE]);
    for (const a of users) await root.query('DROP USER IF EXISTS ?@?', [a.u, a.h]);
  }
  /** The scratch server's partial_revokes: another suite flips it for a moment, and a database GRANT with an escaped `_` matches nothing while it is 1. Read, never set. */
  async function waitForPlainGrants() {
    await eventually(async () => Number((await rowsOn(root, 'SELECT @@GLOBAL.partial_revokes AS v'))[0].v) === 0, { forMs: 120000, everyMs: 20000, what: '@@partial_revokes = 0' });
  }
  /** Printed CREATE USER / GRANT statements, run as root with the passwords given. */
  async function runPrinted(statements, passwords) {
    for (const st of statements) {
      await root.query(st.trim().replace(/;$/, '').replace(/'<a new password for the (app|ro|report) account>'/, (_m, role) => `'${passwords[role]}'`));
    }
  }
  async function seedPerson(conn, { id, username, name, roles, password }) {
    const userSecrets = require('../lib/userSecrets');
    // user 0 (Automations): without this mode a 0 in an AUTO_INCREMENT column is "the next id"
    const [[mode]] = await conn.query('SELECT @@SESSION.sql_mode AS m');
    if (id === 0) await conn.query("SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_AUTO_VALUE_ON_ZERO')");
    try { await conn.query(
      'INSERT INTO users (user, username, user_type, user_real_name, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles, email) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
      [id, username, id === 0 ? 0 : 1, name, name.split(' ')[0], name.split(' ')[0], name.split(' ')[1] || '', 'AA', 'authorized', roles, `${username}@staff.example.test`]); } finally { await conn.query('SET SESSION sql_mode = ?', [mode.m]); }
    await userSecrets.createCredentials(conn, id, await bcrypt.hash(password, 4));
  }
  const cliRun = async (argv, io = {}) => {
    const cli = require('../scripts/tenants');
    const r = await cli.main([...argv, '--master', MASTER], { conn: root, log, env: { PLATFORM_APP_ZONE: ZONE, TENANT_ACCOUNT_PREFIX: PFX }, ...io });
    if (!r.ok) throw new Error(`scripts/tenants.js ${argv[0]} was a NO-GO:\n${provisionLog.slice(-25).join('\n')}`);
    return r;
  };

  async function login(host, username, password) {
    const r = await world.call(host, 'POST', '/login', { body: { username, password } });
    if (r.status !== 200 || !r.json || !r.json.token) throw new Error(`login on ${host} answered ${r.status} ${r.text.slice(0, 200)}`);
    return r.json.token;
  }
  async function elevate(host, token, password) {
    const r = await world.call(host, 'POST', '/admin/elevate', { headers: jwtAuth(token), body: { password } });
    if (r.status !== 200) throw new Error(`elevate on ${host} answered ${r.status} ${r.text.slice(0, 200)}`);
    return r.json.token;
  }
  const su = (who) => ({ ...jwtAuth(S[who].token), 'x-su-elevation': S[who].elevation });
  async function mintSessionKey(who, host, label, scopes) {
    const r = await world.call(host, 'POST', '/api/readonly-keys', { headers: su(who), body: { label, ttlMinutes: 60, ...(scopes ? { scopes } : {}) } });
    if (r.status !== 200) throw new Error(`session key on ${host} answered ${r.status} ${r.text.slice(0, 200)}`);
    return r.json.key;
  }
  async function mintMachineKey(who, host, label, scopes) {
    return world.call(host, 'POST', '/api/api-keys', { headers: su(who), body: { label, ...(scopes ? { scopes } : {}) } });
  }
  /**
   * For an ABSENCE assertion over rows that are written after an answer: first a POSITIVE signal that the writers
   * have caught up (a sentinel query on each name, waited for in each tenant's own query log), then `read()` until
   * two looks in a row agree. Bounded. Adds one readonly_query_log row to each database.
   */
  async function settled(read) {
    const mark = `SELECT '${secret(6)}' AS s6a_sentinel`;
    for (const [host, key] of [[HOST.one, S.one.ro], [HOST.demo, S.demo.ro]]) {
      const r = await world.call(host, 'POST', '/api/readonly/sql', { headers: { 'x-readonly-api-key': key }, body: { sql: mark } });
      if (r.status !== 200) throw new Error(`the sentinel on ${host} answered ${r.status}`);
    }
    await eventually(async () => { const n = await both('SELECT COUNT(*) AS n FROM readonly_query_log WHERE sql_text = ?', [mark]); return n.one === 1 && n.demo === 1; }, { forMs: 8000, everyMs: 100, what: 'the sentinel in both query logs' });
    let last = JSON.stringify(await read());
    await eventually(async () => { await new Promise((res) => { setTimeout(res, 150); }); const now = JSON.stringify(await read()); const same = now === last; last = now; return same; }, { forMs: 8000, everyMs: 1, what: 'two equal looks' });
    return JSON.parse(last);
  }
  const roSql = (host, key, sql, params) => world.call(host, 'POST', '/api/readonly/sql', { headers: { 'x-readonly-api-key': key }, body: { sql, ...(params ? { params } : {}) } });

  beforeAll(async () => {
    if (!TWIN.ok || !HERE.ok) throw new Error('tenantIsolation.mysql: no vetted URL — refusing to connect');
    root = await mysql.createConnection(server);
    await waitForPlainGrants();
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
    await dropAccounts();

    const master = require('../scripts/ycMasterCreate');
    const ledger = require('../scripts/ycMasterProvisioningLedger');
    const prov = require('../services/platform/provisionTenant');
    const cli = require('../scripts/tenants');
    const { buildTemplate } = require('../services/platform/schemaTemplate');

    // ── tenant 1's stand-in: the schema of ref/database.sql (the template a tenant gets), and the rows a firm has ──
    await root.query(`CREATE DATABASE \`${ONE}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    const template = buildTemplate(fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8'));
    const loader = await mysql.createConnection({ ...server, database: ONE });
    try { for (const s of template.statements) await loader.query(s.sql); } finally { await loader.end(); }
    one = await mysql.createConnection({ ...server, database: ONE });
    await one.query("INSERT INTO hosts (hostname, role, is_primary, status) VALUES (?, 'app', 1, 'active')", [HOST.one]);
    await one.query('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?), (?, ?), (?, ?), (?, ?), (?, ?)',
      ['app_url', `https://${HOST.one}`, 'cloud_tasks_enabled', '1', 'alert_recipients', 'alerts@one-firm.example.test', 'alert_from_email', 'robot@one-firm.example.test', 's6a_marker', 'unset']);
    await one.query("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_name', 'Firm One LLP')");
    await seedPerson(one, { id: 0, username: 'automations', name: 'Automations', roles: 'automation', password: secret() });
    await seedPerson(one, { id: 5, username: 'alice', name: 'Alice One', roles: 'su,admin', password: PW.aliceOne });

    // ── the registry, as its two scripts make it; its narrow account from the statements the script prints ──
    let r = await master.run(root, { apply: true, masterDb: MASTER, sourceDb: ONE, slug: '4lsg', platformZone: ZONE, log });
    if (!r.ok) throw new Error(`the registry was not created:\n${provisionLog.join('\n')}`);
    r = await ledger.run(root, { apply: true, masterDb: MASTER, log });
    if (!r.ok) throw new Error('the provisioning ledger was not created');
    const naming = await master.grantNaming(root);   // how THIS server reads a schema name in a database-level GRANT
    for (const st of master.accountStatements({ masterDb: MASTER, userName: REGISTRY_USER, userHost: '%', literal: naming.literal })) {
      await root.query(st.replace(/;$/, '').replace(/'<a new password[^']*'/, `'${PW.registry}'`));
    }
    // tenant 1's three accounts: the same printed statements a tenant gets, for the stand-in's schema
    await runPrinted((await prov.accountStatements(root, { tenantId: 1, dbName: ONE, prefix: PFX })).statements, PW[1]);

    // ── the second tenant, by the command line a person runs: provision → accounts → store-credentials → activate ──
    const from = provisionLog.length;
    await cliRun(['provision', '--slug', 'demo', '--db', DEMO, '--app-host', HOST.demo, '--host', `${HOST.demoPublic}:public`, '--timezone', TZ.demo, '--alert-email', 'alerts@demo-firm.example.test', '--i-know-second-row', '--apply']);
    const printed = provisionLog.slice(from).filter((l) => /^ {2}(CREATE USER|GRANT) .*;$/.test(l));
    if (printed.filter((l) => /CREATE USER/.test(l)).length !== 3) throw new Error('provision did not print three CREATE USER statements');
    await waitForPlainGrants();
    await runPrinted(printed, PW[2]);
    const saved = process.env.MASTER_CREDENTIALS_KEY;
    process.env.MASTER_CREDENTIALS_KEY = KEYS.cipher;
    let cipher;
    try {
      jest.isolateModules(() => { cipher = require('../lib/masterCredentials'); });
      if (cipher.keyState() !== 'ok') throw new Error('the test key was not accepted');
    } finally { if (saved === undefined) delete process.env.MASTER_CREDENTIALS_KEY; else process.env.MASTER_CREDENTIALS_KEY = saved; }
    S.cipher = cipher;
    S.loginProof = cli.connectLogin({ host: CONFIG.host, port: CONFIG.port });
    await cliRun(['store-credentials', 'demo', '--stdin', '--apply'], { cipher, login: S.loginProof, readStdin: async () => `${PW[2].app}\n${PW[2].ro}\n${PW[2].report}\n` });
    await cliRun(['activate', 'demo', '--apply']);

    // ── what a firm adds to its own database after it exists (rows, by hand: no route creates a first person) ──
    demo = await mysql.createConnection({ ...server, database: DEMO });
    await seedPerson(demo, { id: 5, username: 'alice', name: 'Alice Demo', roles: 'su,admin', password: PW.aliceDemo });
    await demo.query('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?), (?, ?), (?, ?)', ['firm_name', 'Demo Firm PLLC', 'cloud_tasks_enabled', '1', 's6a_marker', 'unset']);
    await demo.query('UPDATE app_settings SET `value` = ? WHERE `key` = ?', ['robot@demo-firm.example.test', 'alert_from_email']);
    // each firm's sending account, its password stored the way the app stores one (the mail transport is a recorder: nothing is sent)
    const savedCred = process.env.CREDENTIALS_ENCRYPTION_KEY;
    process.env.CREDENTIALS_ENCRYPTION_KEY = KEYS.credentials;
    let smtpPass;
    try { jest.isolateModules(() => { smtpPass = require('../lib/credentialCrypto').encrypt(`not-a-password-${secret(4)}`); }); }
    finally { if (savedCred === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY; else process.env.CREDENTIALS_ENCRYPTION_KEY = savedCred; }
    for (const [conn, addr] of [[one, 'robot@one-firm.example.test'], [demo, 'robot@demo-firm.example.test']]) {
      await conn.query("INSERT INTO email_credentials (email, provider, from_name, smtp_host, smtp_port, smtp_user, smtp_pass, smtp_secure) VALUES (?, 'smtp', 'Robot', 'smtp.example.test', 587, ?, ?, 0)", [addr, addr, smtpPass]);
    }
    for (const [conn, who] of [[one, 'one'], [demo, 'demo']]) await conn.query("INSERT INTO rw_scratch (ns, k, v) VALUES ('s6a', 'who', ?)", [who]);
    KEYS.internalOne = require('../lib/apiKeys').generateKey('yci_');
    KEYS.internalDemo = (await rowsOn(demo, "SELECT `value` AS v FROM app_settings WHERE `key` = 'internal_api_key'"))[0].v;

    // ── the real server.js, in its own process, with an environment made here and nothing else ──
    const port = await freePort();
    world = await start({
      cwd: path.join(__dirname, '..'),
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'UTC',
        S6A_DB_HOST: CONFIG.host, S6A_DB_PORT: String(CONFIG.port), PORT: String(port),
        host: CONFIG.host, database: ONE,
        user: `${PFX}1_app`, password: PW[1].app,
        user_ro: `${PFX}1_ro`, password_ro: PW[1].ro,
        user_report: `${PFX}1_report`, password_report: PW[1].report,
        MASTER_DATABASE: MASTER, MASTER_DB_USER: REGISTRY_USER, MASTER_DB_PASSWORD: PW.registry, MASTER_CREDENTIALS_KEY: KEYS.cipher,
        CREDENTIALS_ENCRYPTION_KEY: KEYS.credentials,
        JWT_SECRET: KEYS.jwt, FRONT_DOOR_MODE: 'accept', FRONT_DOOR_SECRET: KEYS.door,
        INTERNAL_API_KEY: KEYS.internalOne, FIRM_TIMEZONE: TZ.one,
        CLOUD_TASKS_LOCATION: 'test-location', CLOUD_TASKS_ENABLED: '1',
        ERRTEST_ENABLED: '1', ERRTEST_KEY: KEYS.errtest,
      },
    });
    // each tenant answers on its own name once its host list and settings are in
    for (const h of [HOST.one, HOST.demo]) {
      await eventually(async () => (await world.call(h, 'GET', '/api/healthz')).status === 200, { forMs: 30000, what: `${h} answering` });
    }
    S.one = { token: await login(HOST.one, 'alice', PW.aliceOne) };
    S.demo = { token: await login(HOST.demo, 'alice', PW.aliceDemo) };
    S.one.elevation = await elevate(HOST.one, S.one.token, PW.aliceOne);
    S.demo.elevation = await elevate(HOST.demo, S.demo.token, PW.aliceDemo);
    S.one.ro = await mintSessionKey('one', HOST.one, 's6a one');
    S.demo.ro = await mintSessionKey('demo', HOST.demo, 's6a demo');
  });

  afterAll(async () => {
    const left = {};
    try { if (world) await world.stop(); } catch (_) { /* gone */ }
    for (const c of [one, demo]) { try { if (c) await c.end(); } catch (_) { /* closed */ } }
    if (root) {
      try {
        await dropAccounts();
        for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
        left.accounts = await rowsOn(root, 'SELECT user AS u FROM mysql.user WHERE user LIKE ?', [ACCOUNT_LIKE]);
        left.schemas = await rowsOn(root, 'SELECT schema_name AS s FROM information_schema.schemata WHERE schema_name IN (?)', [ALL_DBS]);
      } finally { await root.end(); }
      if (left.accounts.length || left.schemas.length) throw new Error(`tenantIsolation.mysql left something on the server: ${JSON.stringify(left)}`);
    }
  });

  test('every pool of the process is on the vetted server and on a *_test schema — each tenant its own accounts on its own schema', async () => {
    const pools = await world.op('pools');
    expect(pools).toHaveLength(7);
    for (const p of pools) {
      expect([p.role, p.host, p.port]).toEqual([p.role, CONFIG.host, CONFIG.port]);
      expect(p.port).not.toBe(3306);
      expect(p.database).toMatch(/_test$/);
    }
    const of = (t) => pools.filter((p) => p.tenant === t).map((p) => [p.role, p.database, p.user]);
    expect(new Set(pools.map((p) => p.serial)).size).toBe(7);   // seven pool objects, none shared
    expect(of(1)).toEqual([['main', ONE, `${PFX}1_app`], ['readonly', ONE, `${PFX}1_ro`], ['report', ONE, `${PFX}1_report`]]);
    expect(of(2)).toEqual([['main', DEMO, `${PFX}2_app`], ['readonly', DEMO, `${PFX}2_ro`], ['report', DEMO, `${PFX}2_report`]]);
    expect(of(null)).toEqual([['registry', MASTER, REGISTRY_USER]]);
    // why the child replaces lib/dbTarget.js: the main role and the registry ask for NO port (mysql2's default)
    const { targets } = await world.op('state');
    expect(targets.some((t) => t.asked === null)).toBe(true);
  });

  // ── a. host → tenant ──────────────────────────────────────────────────────
  test('a. a request is served from the database of the tenant whose name it came in on — and a name that is nobody\'s, or not in the tenant\'s own list, is refused with nothing written', async () => {
    const q = "SELECT DATABASE() AS db, SUBSTRING_INDEX(CURRENT_USER(), '@', 1) AS account, (SELECT v FROM rw_scratch WHERE ns = 's6a' AND k = 'who') AS who";
    let r = await roSql(HOST.one, S.one.ro, q);
    expect([r.status, r.json.rows]).toEqual([200, [{ db: ONE, account: `${PFX}1_ro`, who: 'one' }]]);
    r = await roSql(HOST.demo, S.demo.ro, q);
    expect([r.status, r.json.rows]).toEqual([200, [{ db: DEMO, account: `${PFX}2_ro`, who: 'demo' }]]);
    // the staff shell's own data call, per name
    r = await world.call(HOST.one, 'GET', '/api/firm-data', { headers: jwtAuth(S.one.token) });
    expect([r.status, r.json.currentUser.user_real_name]).toEqual([200, 'Alice One']);
    r = await world.call(HOST.demo, 'GET', '/api/firm-data', { headers: jwtAuth(S.demo.token) });
    expect([r.status, r.json.currentUser.user_real_name]).toEqual([200, 'Alice Demo']);
    // the tenant's second name (its public host) is the tenant's too
    expect(await world.op('direct', { what: 'ownerOfHost', arg: HOST.demoPublic })).toEqual({ kind: 'tenant', tenantId: 2 });
    r = await world.call(HOST.demoPublic, 'GET', '/api/healthz');
    expect(r.status).not.toBe(421);
    // what each name IS is judged among the hosts of the tenant the request was entered as (lib/frontDoor.js
    // kindOfHostFor): the diagnostic route calls demo's app host an app host and its public host a public one
    const diag = (host, key) => world.call(host, 'GET', '/api/readonly/front-door', { headers: { 'x-readonly-api-key': key } });
    r = await diag(HOST.one, S.one.ro);
    expect([r.status, r.json.from_front_door, r.json.host, r.json.host_kind, r.json.tenant.id]).toEqual([200, true, HOST.one, 'app', 1]);
    r = await diag(HOST.demo, S.demo.ro);
    expect([r.status, r.json.from_front_door, r.json.host, r.json.host_kind, r.json.tenant]).toEqual([200, true, HOST.demo, 'app', { id: 2, slug: 'demo' }]);
    r = await diag(HOST.demoPublic, S.demo.ro);
    expect([r.status, r.json.from_front_door, r.json.host, r.json.host_kind, r.json.tenant]).toEqual([200, true, HOST.demoPublic, 'public', { id: 2, slug: 'demo' }]);

    // refused: the write a refused request asked for is in neither database, and neither audit log grew
    const audit = () => both('SELECT (SELECT COUNT(*) FROM admin_audit_log) + (SELECT COUNT(*) FROM readonly_query_log) + (SELECT COUNT(*) FROM jwt_api_audit_log) AS n');
    const put = (host, opts = {}) => world.call(host, 'PUT', '/api/scratch/s6a/refused', { headers: { 'x-readonly-api-key': S.demo.ro }, body: { v: 'must not be written' }, ...opts });
    const unknown = await world.call(HOST.nobody, 'GET', '/api/healthz');
    expect(unknown.status).toBe(421);
    // a name ACTIVE in the registry for demo that demo's own hosts table does not hold
    await root.query(`INSERT INTO \`${MASTER}\`.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES (?, 2, 'public', 'custom', 'active')`, [HOST.ghost]);
    await world.op('refresh');
    expect(await world.op('direct', { what: 'ownerOfHost', arg: HOST.ghost })).toEqual({ kind: 'tenant', tenantId: 2 });
    const before = await settled(audit);   // the audit rows of the requests above are written after their answers
    for (const [label, send] of [
      ['a name nobody holds', () => put(HOST.nobody)],
      ['a registry name its tenant\'s own list does not hold', () => put(HOST.ghost)],
      ['demo\'s name, not through the door', () => put(HOST.demo, { door: false })],
      ['tenant 1\'s name on a loopback socket, not through the door', () => put(HOST.one, { door: false })],
    ]) {
      const x = await send();
      expect([label, x.status, x.headers['x-yc-refused'], x.text]).toEqual([label, unknown.status, unknown.headers['x-yc-refused'], unknown.text]);
    }
    // a request that CLAIMS the front door with a wrong secret and names demo: not believed, not served as anyone
    const claimed = await world.call(ORIGIN_HOST, 'PUT', '/api/scratch/s6a/refused', { door: false, headers: { 'x-readonly-api-key': S.demo.ro, 'x-yc-front-door': `not-${KEYS.door}`, 'x-original-host': HOST.demo }, body: { v: 'must not be written' } });
    expect([claimed.status, /must not be written|rw_scratch/.test(claimed.text)]).toEqual([503, false]);
    expect(world.log().some((l) => /door_claim_unverified/.test(l))).toBe(true);
    // nothing but the sentinel's own line (one per query log) was added by all of the above
    const quiet = await settled(audit);
    expect(quiet).toEqual({ one: before.one + 1, demo: before.demo + 1 });
    expect(await both("SELECT COUNT(*) AS n FROM rw_scratch WHERE ns = 's6a' AND k = 'refused'")).toEqual({ one: 0, demo: 0 });
    expect(world.log().some((l) => /host_not_in_tenant_list/.test(l))).toBe(true);
    await root.query(`DELETE FROM \`${MASTER}\`.tenant_hosts WHERE hostname = ?`, [HOST.ghost]);
    await world.op('refresh');
  });

  // ── b. staff tokens ───────────────────────────────────────────────────────
  test('b. a staff token is refused on the other tenant\'s name with the bad-signature answer — the same user id on both sides does not cross — and the refusal is logged in the tenant that was asked', async () => {
    const jwt = require('jsonwebtoken');
    const claims = (t) => jwt.verify(t, KEYS.jwt);
    // the same person id and the same username on both sides: only the tenant claim tells the two tokens apart
    expect([claims(S.one.token).sub, claims(S.demo.token).sub, claims(S.one.token).username, claims(S.demo.token).username]).toEqual([5, 5, 'alice', 'alice']);
    const bad = await world.call(HOST.one, 'GET', '/api/firm-data', { headers: jwtAuth(`${S.one.token.slice(0, -3)}AAA`) });
    expect([bad.status, bad.json]).toEqual([401, { error: 'Invalid token or API key' }]);
    const invalid = () => both("SELECT COUNT(*) AS n FROM jwt_api_audit_log WHERE auth_status = 'invalid_token'");
    await eventually(async () => (await invalid()).one >= 1, { forMs: 5000, what: 'the tampered token in tenant 1\'s log' });
    let before = await settled(invalid);
    let r = await world.call(HOST.demo, 'GET', '/api/firm-data', { headers: jwtAuth(S.one.token) });
    expect([r.status, r.json]).toEqual([bad.status, bad.json]);
    await eventually(async () => (await invalid()).demo === before.demo + 1, { forMs: 5000, what: 'the refusal in demo\'s log' });
    expect(await invalid()).toEqual({ one: before.one, demo: before.demo + 1 });
    before = await invalid();
    r = await world.call(HOST.one, 'GET', '/api/firm-data', { headers: jwtAuth(S.demo.token) });
    expect([r.status, r.json]).toEqual([bad.status, bad.json]);
    await eventually(async () => (await invalid()).one === before.one + 1, { forMs: 5000, what: 'the refusal in tenant 1\'s log' });
    expect(await invalid()).toEqual({ one: before.one + 1, demo: before.demo });
    expect(world.log().filter((l) => /\[auth\] token of tenant \d+ on tenant \d+/.test(l)).map((l) => l.match(/token of tenant (\d+) on tenant (\d+)/).slice(1, 3).join('>')).sort()).toEqual(['1>2', '2>1']);
    // a token with NO tenant claim (what was issued before tenancy), signed with the shared secret: tenant 1 alone still takes it
    const unclaimed = (t) => { const { tn, iat, exp, ...rest } = claims(t); expect(tn).toBeGreaterThan(0); return jwt.sign(rest, KEYS.jwt, { expiresIn: '5m' }); };
    r = await world.call(HOST.demo, 'GET', '/api/firm-data', { headers: jwtAuth(unclaimed(S.demo.token)) });
    expect([r.status, r.json]).toEqual([bad.status, bad.json]);
    r = await world.call(HOST.one, 'GET', '/api/firm-data', { headers: jwtAuth(unclaimed(S.one.token)) });
    expect([r.status, r.json.currentUser.user_real_name]).toEqual([200, 'Alice One']);
    // a write with the other tenant's token writes nothing anywhere
    r = await world.call(HOST.demo, 'POST', '/api/contacts', { headers: jwtAuth(S.one.token), body: { fname: 'Crossed', lname: 'Token' } });
    expect(r.status).toBe(401);
    expect(await both("SELECT COUNT(*) AS n FROM contacts WHERE contact_fname = 'Crossed'")).toEqual({ one: 0, demo: 0 });
    // a password of one side does not sign in on the other
    for (const [host, password] of [[HOST.demo, PW.aliceOne], [HOST.one, PW.aliceDemo]]) {
      r = await world.call(host, 'POST', '/login', { body: { username: 'alice', password } });
      expect([host, r.status, r.json]).toEqual([host, 401, { error: 'Invalid credentials' }]);
    }
    // the superuser step-up of one side is nothing on the other: demo's own token with tenant 1's elevation
    r = await world.call(HOST.demo, 'POST', '/api/readonly-keys', { headers: { ...jwtAuth(S.demo.token), 'x-su-elevation': S.one.elevation }, body: { label: 'crossed elevation', ttlMinutes: 5 } });
    expect(r.status).toBe(401);
    expect(await both("SELECT COUNT(*) AS n FROM readonly_api_keys WHERE label = 'crossed elevation'")).toEqual({ one: 0, demo: 0 });
  });

  // ── c. keys ───────────────────────────────────────────────────────────────
  test('c. a session key, a machine key and the internal key of one tenant are unknown on the other\'s name — and the machine-key cache does not answer across tenants', async () => {
    // session keys (ycro_): no cache, read per request from the asked tenant's table
    const unknown = { error: 'Invalid readonly API key' };
    let r = await roSql(HOST.demo, S.one.ro, 'SELECT 1 AS x');
    expect([r.status, r.json]).toEqual([401, unknown]);
    r = await roSql(HOST.one, S.demo.ro, 'SELECT 1 AS x');
    expect([r.status, r.json]).toEqual([401, unknown]);
    expect(await both('SELECT COUNT(*) AS n FROM readonly_api_keys')).toEqual({ one: 1, demo: 1 });

    // machine keys (yck_): each minted through its own tenant's route
    let m = await mintMachineKey('one', HOST.one, 's6a machine one');
    expect(m.status).toBe(200);
    S.one.machine = m.json.key;
    m = await mintMachineKey('demo', HOST.demo, 's6a machine demo');
    expect(m.status).toBe(200);
    S.demo.machine = m.json.key;
    const who = async (host, key) => { const x = await world.call(host, 'GET', '/api/firm-data', { headers: { 'x-api-key': key } }); return x.status; };
    // asked on its own tenant first (the row is cached), then on the other, then on its own again
    expect([await who(HOST.one, S.one.machine), await who(HOST.demo, S.one.machine), await who(HOST.one, S.one.machine)]).toEqual([200, 401, 200]);
    expect([await who(HOST.demo, S.demo.machine), await who(HOST.one, S.demo.machine), await who(HOST.demo, S.demo.machine)]).toEqual([200, 401, 200]);
    // asked on the OTHER tenant first (a miss is cached too), then on its own
    m = await mintMachineKey('one', HOST.one, 's6a machine one, second');
    const secondOne = m.json.key;
    m = await mintMachineKey('demo', HOST.demo, 's6a machine demo, second');
    const secondDemo = m.json.key;
    expect([await who(HOST.demo, secondOne), await who(HOST.one, secondOne), await who(HOST.demo, secondOne)]).toEqual([401, 200, 401]);
    expect([await who(HOST.one, secondDemo), await who(HOST.demo, secondDemo), await who(HOST.one, secondDemo)]).toEqual([401, 200, 401]);
    expect(await both('SELECT COUNT(*) AS n FROM api_keys')).toEqual({ one: 2, demo: 2 });
    // use is counted in the key's own table only
    await eventually(async () => { const n = await both('SELECT COUNT(*) AS n FROM api_keys WHERE last_used_at IS NOT NULL'); return n.one === 2 && n.demo === 2; }, { forMs: 5000, what: 'each key\'s use counted in its own table' });
    expect(await both('SELECT COUNT(*) AS n FROM api_keys WHERE last_used_at IS NOT NULL')).toEqual({ one: 2, demo: 2 });

    // the internal key: tenant 1's is the service's environment, demo's the row provisioning generated
    expect(KEYS.internalDemo).toMatch(/^yci_/);
    expect(KEYS.internalDemo).not.toBe(KEYS.internalOne);
    expect([await who(HOST.one, KEYS.internalOne), await who(HOST.demo, KEYS.internalOne)]).toEqual([200, 401]);
    expect([await who(HOST.demo, KEYS.internalDemo), await who(HOST.one, KEYS.internalDemo)]).toEqual([200, 401]);
    // tick.fanout is the platform tenant's to hold: demo's mint route refuses it, tenant 1's grants it
    m = await mintMachineKey('demo', HOST.demo, 's6a fanout on demo', ['route:/process-jobs', 'route:/mailbox-ingest', 'tick.fanout']);
    expect(m.status).toBe(400);
    m = await mintMachineKey('one', HOST.one, 's6a scheduler', ['route:/process-jobs', 'route:/mailbox-ingest', 'tick.fanout']);
    expect(m.status).toBe(200);
    S.one.scheduler = m.json.key;
    expect(await both("SELECT COUNT(*) AS n FROM api_keys WHERE scopes LIKE '%tick.fanout%'")).toEqual({ one: 1, demo: 0 });
  });

  // ── d. read-only SQL ──────────────────────────────────────────────────────
  test('d. read-only SQL reads the asked tenant\'s rows through that tenant\'s own read-only account — and the ENGINE refuses each account on the other schema and on the registry', async () => {
    const q = "SELECT v FROM rw_scratch WHERE ns = 's6a' AND k = 'who'";
    let r = await roSql(HOST.demo, S.demo.ro, q);
    expect([r.status, r.json.rows]).toEqual([200, [{ v: 'demo' }]]);
    r = await roSql(HOST.one, S.one.ro, q);
    expect([r.status, r.json.rows]).toEqual([200, [{ v: 'one' }]]);
    // the query log of each is its own
    await eventually(async () => { const n = await both('SELECT COUNT(DISTINCT sql_text) AS n FROM readonly_query_log WHERE sql_text = ?', [q]); return n.one === 1 && n.demo === 1; }, { forMs: 5000, what: 'the query in each log' });
    // through the route, naming the other schema or the registry: no row of it comes back
    for (const [host, key, other, marker] of [[HOST.demo, S.demo.ro, ONE, 'one'], [HOST.one, S.one.ro, DEMO, 'demo']]) {
      r = await roSql(host, key, `SELECT v FROM \`${other}\`.rw_scratch WHERE ns = 's6a' AND k = 'who'`);
      expect([host, r.status === 200, new RegExp(`"v":"${marker}"`).test(r.text)]).toEqual([host, false, false]);
      r = await roSql(host, key, `SELECT slug FROM \`${MASTER}\`.tenants`);
      expect([host, r.status === 200, /4lsg|demo/.test(String(r.json && JSON.stringify(r.json.rows || '')))]).toEqual([host, false, false]);
    }
    // the engine itself, signed in as each account: its own schema yes; the other tenant's and the registry no
    const pairs = [[2, 'ro', DEMO, ONE], [2, 'app', DEMO, ONE], [2, 'report', DEMO, ONE], [1, 'ro', ONE, DEMO], [1, 'app', ONE, DEMO], [1, 'report', ONE, DEMO]];
    for (const [id, role, own, other] of pairs) {
      const c = await as(`${PFX}${id}_${role}`, PW[id][role], own);
      try {
        expect([id, role, (await rowsOn(c, 'SELECT DATABASE() AS db'))[0].db]).toEqual([id, role, own]);
        expect([id, role, await refusedBy(c.query(`SELECT 1 FROM \`${other}\`.rw_scratch LIMIT 1`))]).toEqual([id, role, ER.TABLEACCESS]);
        expect([id, role, await refusedBy(c.query(`SELECT 1 FROM \`${other}\`.contacts LIMIT 1`))]).toEqual([id, role, ER.TABLEACCESS]);
        expect([id, role, await refusedBy(c.query(`SELECT 1 FROM \`${MASTER}\`.tenants LIMIT 1`))]).toEqual([id, role, ER.TABLEACCESS]);
        expect([id, role, await refusedBy(c.query(`SELECT 1 FROM \`${MASTER}\`.tenant_credentials LIMIT 1`))]).toEqual([id, role, ER.TABLEACCESS]);
        expect([id, role, await refusedBy(c.query(`USE \`${other}\``))]).toEqual([id, role, ER.DBACCESS]);
        expect([id, role, (await rowsOn(c, 'SHOW DATABASES')).map((x) => x.Database).filter((n) => ALL_DBS.includes(n))]).toEqual([id, role, [own]]);
      } finally { await c.end(); }
      expect([id, role, await refusedBy(as(`${PFX}${id}_${role}`, PW[id][role], other).then((c2) => c2.end()))]).toEqual([id, role, ER.DBACCESS]);
    }
    // the read-only account cannot write its own schema either; the app account cannot write the other's
    const ro = await as(`${PFX}2_ro`, PW[2].ro, DEMO);
    try { expect(await refusedBy(ro.query("UPDATE rw_scratch SET v = 'x' WHERE ns = 's6a'"))).toBe(ER.TABLEACCESS); } finally { await ro.end(); }
    const app = await as(`${PFX}2_app`, PW[2].app, DEMO);
    try { expect(await refusedBy(app.query(`UPDATE \`${ONE}\`.rw_scratch SET v = 'x' WHERE ns = 's6a'`))).toBe(ER.TABLEACCESS); } finally { await app.end(); }
    // the registry account reads the registry and no tenant
    const reg = await as(REGISTRY_USER, PW.registry, MASTER);
    try {
      expect(await refusedBy(reg.query(`SELECT 1 FROM \`${ONE}\`.contacts LIMIT 1`))).toBe(ER.TABLEACCESS);
      expect(await refusedBy(reg.query(`SELECT 1 FROM \`${DEMO}\`.contacts LIMIT 1`))).toBe(ER.TABLEACCESS);
      expect(await refusedBy(reg.query('UPDATE tenants SET status = status'))).toBe(ER.TABLEACCESS);
    } finally { await reg.end(); }
  });

  // ── e. writes ─────────────────────────────────────────────────────────────
  test('e. a contact, a scratch row and a setting written through the routes of one name land in that tenant\'s database only — and a settings write on one does not change what the other reads from its cache', async () => {
    const api = (who, host, method, p, body) => world.call(host, method, p, { headers: su(who), body });
    // a contact
    let r = await api('one', HOST.one, 'POST', '/api/contacts', { fname: 'Written', lname: 'OnOne' });
    expect([r.status, r.json.status]).toEqual([200, 'success']);
    expect(await both("SELECT COUNT(*) AS n FROM contacts WHERE contact_lname = 'OnOne'")).toEqual({ one: 1, demo: 0 });
    r = await api('demo', HOST.demo, 'POST', '/api/contacts', { fname: 'Written', lname: 'OnDemo' });
    expect([r.status, r.json.status]).toEqual([200, 'success']);
    expect(await both("SELECT COUNT(*) AS n FROM contacts WHERE contact_lname = 'OnDemo'")).toEqual({ one: 0, demo: 1 });
    expect(await both("SELECT COUNT(*) AS n FROM contacts WHERE contact_fname = 'Written'")).toEqual({ one: 1, demo: 1 });
    // a scratch row, by each tenant's session key
    r = await world.call(HOST.one, 'PUT', '/api/scratch/s6a/written-one', { headers: { 'x-readonly-api-key': S.one.ro }, body: { v: 'from one' } });
    expect(r.status).toBe(200);
    r = await world.call(HOST.demo, 'PUT', '/api/scratch/s6a/written-demo', { headers: { 'x-readonly-api-key': S.demo.ro }, body: { v: 'from demo' } });
    expect(r.status).toBe(200);
    expect(await both("SELECT COUNT(*) AS n FROM rw_scratch WHERE ns = 's6a' AND k = 'written-one' AND v = 'from one'")).toEqual({ one: 1, demo: 0 });
    expect(await both("SELECT COUNT(*) AS n FROM rw_scratch WHERE ns = 's6a' AND k = 'written-demo' AND v = 'from demo'")).toEqual({ one: 0, demo: 1 });
    // the same key in both: each write is its own tenant's row
    for (const [host, key, v] of [[HOST.one, S.one.ro, 'one\'s'], [HOST.demo, S.demo.ro, 'demo\'s']]) {
      r = await world.call(host, 'PUT', '/api/scratch/s6a/same-key', { headers: { 'x-readonly-api-key': key }, body: { v } });
      expect(r.status).toBe(200);
    }
    expect([(await rowsOn(one, "SELECT v FROM rw_scratch WHERE ns = 's6a' AND k = 'same-key'"))[0].v, (await rowsOn(demo, "SELECT v FROM rw_scratch WHERE ns = 's6a' AND k = 'same-key'"))[0].v]).toEqual(['one\'s', 'demo\'s']);

    // a setting: each tenant's cached answer, a write on one, then both answers again
    const name = async (id) => world.op('direct', { what: 'cfg', tenantId: id, arg: 'firm_name' });
    const stored = async () => [(await rowsOn(one, "SELECT `value` AS v FROM app_settings WHERE `key` = 'firm_name'"))[0].v, (await rowsOn(demo, "SELECT `value` AS v FROM app_settings WHERE `key` = 'firm_name'"))[0].v];
    expect([await name(1), await name(2)]).toEqual(['Firm One LLP', 'Demo Firm PLLC']);
    r = await api('one', HOST.one, 'PUT', '/api/app-settings/firm_name', { value: 'Firm One Renamed' });
    expect([r.status, r.json && r.json.status]).toEqual([200, 'success']);
    await eventually(async () => (await name(1)) === 'Firm One Renamed', { forMs: 5000, what: 'tenant 1 reading its new name' });
    expect([await name(1), await name(2)]).toEqual(['Firm One Renamed', 'Demo Firm PLLC']);
    expect(await stored()).toEqual(['Firm One Renamed', 'Demo Firm PLLC']);
    r = await api('demo', HOST.demo, 'PUT', '/api/app-settings/firm_name', { value: 'Demo Firm Renamed' });
    expect([r.status, r.json && r.json.status]).toEqual([200, 'success']);
    await eventually(async () => (await name(2)) === 'Demo Firm Renamed', { forMs: 5000, what: 'demo reading its new name' });
    expect([await name(1), await name(2)]).toEqual(['Firm One Renamed', 'Demo Firm Renamed']);
    expect(await stored()).toEqual(['Firm One Renamed', 'Demo Firm Renamed']);
    // the change history of each is its own
    expect(await both("SELECT COUNT(*) AS n FROM app_settings_versions WHERE setting_key = 'firm_name'")).toEqual({ one: 1, demo: 1 });
  });

  // ── f. the ticks ──────────────────────────────────────────────────────────
  const marker = async () => [(await rowsOn(one, "SELECT `value` AS v FROM app_settings WHERE `key` = 's6a_marker'"))[0].v, (await rowsOn(demo, "SELECT `value` AS v FROM app_settings WHERE `key` = 's6a_marker'"))[0].v];
  const heartbeat = async () => [
    ((await rowsOn(one, "SELECT `value` AS v FROM app_settings WHERE `key` = 'process_jobs_last_heartbeat_at'"))[0] || {}).v || null,
    ((await rowsOn(demo, "SELECT `value` AS v FROM app_settings WHERE `key` = 'process_jobs_last_heartbeat_at'"))[0] || {}).v || null,
  ];
  /** One due job in each tenant under the SAME id, each writing its own word into its own tenant's marker row. */
  async function plantJobs(tag) {
    const [[a], [b]] = [await rowsOn(one, 'SELECT COALESCE(MAX(id), 0) AS m FROM scheduled_jobs'), await rowsOn(demo, 'SELECT COALESCE(MAX(id), 0) AS m FROM scheduled_jobs')];
    const next = Math.max(Number(a.m), Number(b.m)) + 100;
    for (const conn of [one, demo]) await conn.query(`ALTER TABLE scheduled_jobs AUTO_INCREMENT = ${next}`);
    const ids = {};
    for (const [who, host] of [['one', HOST.one], ['demo', HOST.demo]]) {
      const r = await world.call(host, 'POST', '/scheduled-jobs', { headers: su(who), body: { type: 'one_time', job_type: 'internal_function', name: `s6a ${tag} ${who}`, function_name: 'set_setting', params: { key: 's6a_marker', value: `${tag}: job of ${who}` }, delay: '1s' } });
      if (r.status !== 201) throw new Error(`job on ${host} answered ${r.status} ${r.text.slice(0, 300)}`);
      ids[who] = r.json.id;
    }
    expect(ids).toEqual({ one: next, demo: next });
    await eventually(async () => (await both('SELECT COUNT(*) AS n FROM scheduled_jobs WHERE id = ? AND scheduled_time <= NOW()', [next])).one + (await both('SELECT COUNT(*) AS n FROM scheduled_jobs WHERE id = ? AND scheduled_time <= NOW()', [next])).demo === 2, { forMs: 8000, everyMs: 200, what: 'both jobs due' });
    return next;
  }
  const jobStatus = async (id) => [(await rowsOn(one, 'SELECT status FROM scheduled_jobs WHERE id = ?', [id]))[0].status, (await rowsOn(demo, 'SELECT status FROM scheduled_jobs WHERE id = ?', [id]))[0].status];
  const tick = (host, key, p = '/process-jobs') => world.call(host, 'POST', p, { headers: { 'x-api-key': key }, timeoutMs: 60000 });
  const alerts = (conn, kind) => rowsOn(conn, 'SELECT kind, group_key, severity, title, message, CAST(context AS CHAR) AS context FROM system_alerts WHERE kind = ? ORDER BY id', [kind]);

  test('f. one tick from the platform\'s scheduler runs each tenant\'s due job on that tenant\'s own database; a tenant\'s own key runs its own only; a key without the scope does not fan out; one tenant\'s failing pass does not stop the other\'s', async () => {
    await world.op('deliver', { on: false });   // no doorbell in this test: the tick is what runs a job
    try {
      // 1 — the scheduler's key on the platform's name: both, each on its own database
      let id = await plantJobs('fan-out');
      expect(await jobStatus(id)).toEqual(['pending', 'pending']);
      const beat = await heartbeat();
      let r = await tick(HOST.one, S.one.scheduler);
      expect([r.status, r.json.tenants]).toEqual([200, [{ id: 1, ok: true, processed: 1 }, { id: 2, ok: true, processed: 1 }]]);
      expect(r.json.processed).toBe(1);
      await eventually(async () => (await jobStatus(id)).every((s) => s === 'completed'), { forMs: 10000, what: 'both jobs completed' });
      // the job planted in demo wrote demo's row and the one in tenant 1 wrote tenant 1's: neither ran on the other's handle
      expect(await marker()).toEqual(['fan-out: job of one', 'fan-out: job of demo']);
      const after = await heartbeat();
      expect([after[0] !== null && after[0] !== beat[0], after[1] !== null && after[1] !== beat[1]]).toEqual([true, true]);
      expect(await both('SELECT COUNT(*) AS n FROM job_results WHERE job_id = ?', [id])).toEqual({ one: 1, demo: 1 });

      // 2 — the internal key of the platform fans out too; demo's own internal key on demo's name runs demo only
      id = await plantJobs('demo-key');
      r = await tick(HOST.demo, KEYS.internalDemo);
      expect([r.status, r.json.processed, r.json.tenants]).toEqual([200, 1, undefined]);
      await eventually(async () => (await jobStatus(id))[1] === 'completed', { forMs: 10000, what: 'demo\'s job completed' });
      expect(await jobStatus(id)).toEqual(['pending', 'completed']);
      expect(await marker()).toEqual(['fan-out: job of one', 'demo-key: job of demo']);
      // demo's machine key on demo's name: the same, and never tenant 1's
      r = await tick(HOST.demo, S.demo.machine);
      expect([r.status, r.json.processed, r.json.tenants]).toEqual([200, 0, undefined]);
      expect((await jobStatus(id))[0]).toBe('pending');

      // 3 — a key of the platform WITHOUT the scope: tenant 1 only, and the platform is told
      const id3 = await plantJobs('no-scope');
      expect(await alerts(one, 'tick_no_fanout')).toEqual([]);
      r = await tick(HOST.one, S.one.machine);
      expect([r.status, r.json.tenants]).toEqual([200, undefined]);
      expect(r.json.processed).toBe(2);   // tenant 1's two pending jobs (this one and the one demo's key could not reach)
      await eventually(async () => (await jobStatus(id3))[0] === 'completed', { forMs: 10000, what: 'tenant 1\'s job completed' });
      expect(await jobStatus(id3)).toEqual(['completed', 'pending']);
      expect(await marker()).toEqual(['no-scope: job of one', 'demo-key: job of demo']);
      await eventually(async () => (await alerts(one, 'tick_no_fanout')).length === 1, { forMs: 5000, what: 'the no-fan-out alert' });
      expect(await both("SELECT COUNT(*) AS n FROM system_alerts WHERE kind = 'tick_no_fanout'")).toEqual({ one: 1, demo: 0 });
      // the internal key of the platform: fans out, and demo's waiting job runs on demo
      r = await tick(HOST.one, KEYS.internalOne);
      expect([r.status, r.json.tenants]).toEqual([200, [{ id: 1, ok: true, processed: 0 }, { id: 2, ok: true, processed: 1 }]]);
      await eventually(async () => (await jobStatus(id3))[1] === 'completed', { forMs: 10000, what: 'demo\'s job completed' });
      expect(await marker()).toEqual(['no-scope: job of one', 'no-scope: job of demo']);

      // 4 — the other fanned tick: the mailbox check runs once per tenant, each on its own database
      //     Its per-tenant observable is the pass's own lock (lib/dbLock.js names it per DATABASE): held for ONE tenant by a
      //     connection of the test, that tenant's pass is skipped and the other's runs — so each pass ran on its own database,
      //     and the same lock name in two tenants does not block across them while it does block inside one.
      const ingestLock = require('../lib/dbLock').literalExpr('mailbox_ingest');
      const passes = async () => { const x = await tick(HOST.one, S.one.scheduler, '/mailbox-ingest'); return [x.status, x.json.tenants.map((t) => [t.id, t.ok, t.skipped])]; };
      expect(await passes()).toEqual([200, [[1, true, false], [2, true, false]]]);
      for (const [conn, expected] of [[one, [[1, true, true], [2, true, false]]], [demo, [[1, true, false], [2, true, true]]]]) {
        expect(Number((await rowsOn(conn, `SELECT GET_LOCK(${ingestLock}, 0) AS got`))[0].got)).toBe(1);
        try { expect(await passes()).toEqual([200, expected]); }
        finally { await conn.query(`SELECT RELEASE_LOCK(${ingestLock})`); }
      }
      // both held at once, by two connections: neither took the other's (one server-wide name would refuse the second)
      expect(Number((await rowsOn(one, `SELECT GET_LOCK(${ingestLock}, 0) AS got`))[0].got)).toBe(1);
      try {
        expect(Number((await rowsOn(demo, `SELECT GET_LOCK(${ingestLock}, 0) AS got`))[0].got)).toBe(1);
        try {
          expect(await passes()).toEqual([200, [[1, true, true], [2, true, true]]]);
          r = await tick(HOST.demo, KEYS.internalDemo, '/mailbox-ingest');
          expect([r.status, r.json.skipped, r.json.tenants]).toEqual([200, true, undefined]);
        } finally { await demo.query(`SELECT RELEASE_LOCK(${ingestLock})`); }
      } finally { await one.query(`SELECT RELEASE_LOCK(${ingestLock})`); }
      r = await tick(HOST.demo, KEYS.internalDemo, '/mailbox-ingest');
      expect([r.status, r.json.skipped, r.json.tenants]).toEqual([200, false, undefined]);
      expect(await passes()).toEqual([200, [[1, true, false], [2, true, false]]]);

      // 5 — demo's pass throws (its jobs table is gone for a moment): tenant 1's job still runs, and only codes leave demo
      const id5 = await plantJobs('broken');
      await root.query(`RENAME TABLE \`${DEMO}\`.scheduled_jobs TO \`${DEMO}\`.scheduled_jobs_away`);
      try {
        r = await tick(HOST.one, S.one.scheduler);
      } finally {
        await root.query(`RENAME TABLE \`${DEMO}\`.scheduled_jobs_away TO \`${DEMO}\`.scheduled_jobs`);
      }
      expect([r.status, r.json.processed, r.json.tenants]).toEqual([200, 1, [{ id: 1, ok: true, processed: 1 }, { id: 2, ok: false, error: 'ER_NO_SUCH_TABLE' }]]);
      await eventually(async () => (await jobStatus(id5))[0] === 'completed', { forMs: 10000, what: 'tenant 1\'s job completed beside a failing tenant' });
      expect(await marker()).toEqual(['broken: job of one', 'no-scope: job of demo']);
      await eventually(async () => (await alerts(one, 'tick_tenant_failed')).length === 1 && (await alerts(demo, 'tick_tenant_failed')).length === 1, { forMs: 5000, what: 'both alerts of the failed pass' });
      const [platform] = await alerts(one, 'tick_tenant_failed');
      const [own] = await alerts(demo, 'tick_tenant_failed');
      expect([platform.group_key, platform.message]).toEqual(['tick_tenant_failed:process-jobs:2', 'ER_NO_SUCH_TABLE. The text of the failure is in tenant 2\'s own alerts, not here.']);
      expect(JSON.stringify(platform)).not.toMatch(new RegExp(`${DEMO}|scheduled_jobs|doesn't exist`));
      expect(own.message).toMatch(new RegExp(`${DEMO}\\.scheduled_jobs`));   // the text, schema name and all, stays in demo's own database
      // …and the tick after it runs demo's job: nothing was lost
      r = await tick(HOST.one, S.one.scheduler);
      expect(r.json.tenants).toEqual([{ id: 1, ok: true, processed: 0 }, { id: 2, ok: true, processed: 1 }]);
      await eventually(async () => (await jobStatus(id5))[1] === 'completed', { forMs: 10000, what: 'demo\'s job on the next tick' });
      expect(await marker()).toEqual(['broken: job of one', 'broken: job of demo']);
    } finally {
      await world.op('deliver', { on: true });
    }
  });

  // ── g. doorbells and self-calls ───────────────────────────────────────────
  test('g. a doorbell enqueued for demo is delivered to demo and runs demo\'s row; delivered to the other name it is refused and touches no row; the process\'s call to itself lands in the caller\'s tenant, and a forged tenant header is refused', async () => {
    // tenant 1's job is created with delivery off (it stays pending); demo's, under the SAME id, with delivery on
    const [[a], [b]] = [await rowsOn(one, 'SELECT COALESCE(MAX(id), 0) AS m FROM scheduled_jobs'), await rowsOn(demo, 'SELECT COALESCE(MAX(id), 0) AS m FROM scheduled_jobs')];
    const id = Math.max(Number(a.m), Number(b.m)) + 100;
    for (const conn of [one, demo]) await conn.query(`ALTER TABLE scheduled_jobs AUTO_INCREMENT = ${id}`);
    const create = (who, host) => world.call(host, 'POST', '/scheduled-jobs', { headers: su(who), body: { type: 'one_time', job_type: 'internal_function', name: `s6a doorbell ${who}`, function_name: 'set_setting', params: { key: 's6a_marker', value: `doorbell: job of ${who}` }, delay: '1s' } });
    const before = await marker();
    await world.op('deliver', { on: false });
    let r = await create('one', HOST.one);
    expect([r.status, r.json.id]).toEqual([201, id]);
    await world.op('deliver', { on: true });
    r = await create('demo', HOST.demo);
    expect([r.status, r.json.id]).toEqual([201, id]);
    await eventually(async () => (await jobStatus(id))[1] === 'completed', { forMs: 15000, what: 'demo\'s job run by its doorbell' });
    const { tasks } = await world.op('state');
    const mine = tasks.filter((t) => new RegExp(`^d-t[12]-${id}-`).test(t.name));
    expect(mine.map((t) => [t.name.replace(/-\d+$/, ''), t.taskTenant, t.url, t.hasKey, t.delivering, t.delivered && t.delivered.status])).toEqual([
      [`d-t1-${id}`, '1', `https://${HOST.one}/process-job/${id}`, true, false, null],
      [`d-t2-${id}`, '2', `https://${HOST.demo}/process-job/${id}`, true, true, 200],
    ]);
    // the row of the same id in tenant 1 was not touched by demo's doorbell
    expect(await jobStatus(id)).toEqual(['pending', 'completed']);
    expect(await marker()).toEqual([before[0], 'doorbell: job of demo']);

    // demo's task on tenant 1's name (and the reverse): answered 200 so it is not retried, nothing run, the platform told
    const ring = (host, key, taskTenant) => world.call(host, 'POST', `/process-job/${id}`, { headers: { 'x-api-key': key, ...(taskTenant === undefined ? {} : { 'x-yc-task-tenant': taskTenant }) }, body: {} });
    expect(await alerts(one, 'task_tenant_mismatch')).toEqual([]);
    r = await ring(HOST.one, KEYS.internalOne, '2');
    expect([r.status, r.json]).toEqual([200, { processed: 0, results: [], refused: 'task_tenant_mismatch', reason: 'other_tenant' }]);
    expect(await jobStatus(id)).toEqual(['pending', 'completed']);
    expect(await marker()).toEqual([before[0], 'doorbell: job of demo']);
    r = await ring(HOST.demo, KEYS.internalDemo, '1');
    expect([r.status, r.json.refused, r.json.reason]).toEqual([200, 'task_tenant_mismatch', 'other_tenant']);
    r = await ring(HOST.demo, KEYS.internalDemo);   // no tenant named on a named tenant's host: not assumed to be its own
    expect([r.status, r.json.refused, r.json.reason]).toEqual([200, 'task_tenant_mismatch', 'absent_on_named_tenant']);
    await eventually(async () => (await alerts(one, 'task_tenant_mismatch')).length === 3, { forMs: 5000, what: 'the three mismatch alerts' });
    expect(await both("SELECT COUNT(*) AS n FROM system_alerts WHERE kind = 'task_tenant_mismatch'")).toEqual({ one: 3, demo: 0 });
    // tenant 1's own doorbell, as it is rung today (its tenant named) and as it was before tenancy (none named): it runs tenant 1's row
    r = await ring(HOST.one, KEYS.internalOne, '1');
    expect([r.status, r.json.refused]).toEqual([200, undefined]);
    await eventually(async () => (await jobStatus(id))[0] === 'completed', { forMs: 10000, what: 'tenant 1\'s job run by its own doorbell' });
    expect(await marker()).toEqual(['doorbell: job of one', 'doorbell: job of demo']);
    r = await ring(HOST.one, KEYS.internalOne);
    expect([r.status, r.json.refused]).toEqual([200, undefined]);

    // the process calling itself over loopback (the MCP server's tools call the app's own routes): the call says whose it is
    const mcp = (host, key, name, args) => world.call(host, 'POST', '/mcp', { headers: { 'x-readonly-api-key': key, accept: 'application/json, text/event-stream' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    const q = "SELECT DATABASE() AS db, (SELECT v FROM rw_scratch WHERE ns = 's6a' AND k = 'who') AS who";
    r = await mcp(HOST.demo, S.demo.ro, 'readonly_sql', { sql: q });
    expect([r.status, r.text.includes(DEMO), r.text.includes(ONE)]).toEqual([200, true, false]);
    r = await mcp(HOST.one, S.one.ro, 'readonly_sql', { sql: q });
    expect([r.status, r.text.includes(ONE), r.text.includes(DEMO)]).toEqual([200, true, false]);
    r = await mcp(HOST.demo, S.demo.ro, 'scratch_put', { ns: 's6a', k: 'by-self-call', v: 'demo through its own loopback' });
    expect(r.status).toBe(200);
    expect(await both("SELECT COUNT(*) AS n FROM rw_scratch WHERE ns = 's6a' AND k = 'by-self-call'")).toEqual({ one: 0, demo: 1 });
    // the route the self-call reached logged it in demo's own query log, and tenant 1's has no such line
    await eventually(async () => { const n = await both('SELECT COUNT(*) AS n FROM readonly_query_log WHERE sql_text = ?', [q]); return n.one >= 1 && n.demo >= 1; }, { forMs: 5000, what: 'the self-call\'s query in each log' });
    expect(await settled(() => both('SELECT COUNT(*) AS n FROM readonly_query_log WHERE sql_text = ?', [q]))).toEqual({ one: 1, demo: 1 });
    // a loopback request that only CLAIMS a tenant (no proof, or a wrong one) is refused like any unnamed one
    const refusedCount = async () => both("SELECT COUNT(*) AS n FROM rw_scratch WHERE ns = 's6a' AND k = 'forged'");
    for (const forged of [{ 'x-yc-tenant': '2' }, { 'x-yc-tenant': '2', 'x-yc-tenant-proof': '0'.repeat(64) }, { 'x-yc-tenant': '1' }, { 'x-yc-tenant': '1', 'x-yc-tenant-proof': 'f'.repeat(64) }]) {
      for (const key of [S.demo.ro, S.one.ro]) {
        r = await world.call(`127.0.0.1:${world.port}`, 'PUT', '/api/scratch/s6a/forged', { door: false, headers: { 'x-readonly-api-key': key, ...forged }, body: { v: 'must not be written' } });
        expect([JSON.stringify(forged).length, r.status]).toEqual([JSON.stringify(forged).length, 421]);
      }
    }
    expect(await refusedCount()).toEqual({ one: 0, demo: 0 });
  });

  // ── h. alerts ─────────────────────────────────────────────────────────────
  test('h. an alert raised for demo is stored in demo\'s database and mailed from demo\'s sender to demo\'s recipients only; what the platform is told of a demo failure is a code; tenant 1\'s alert is tenant 1\'s as before', async () => {
    const mailsNow = async () => (await world.op('state')).mails;
    const from = (await mailsNow()).length;
    const text = { demo: 'the text of a demo failure: client Rivka Demo, matter D-77', one: 'the text of a tenant 1 failure: client Oren One, matter O-11' };
    await world.op('alert', { tenantId: 2, alert: { source: 'app', kind: 's6a_probe', group_key: 's6a_probe:raised', severity: 'critical', title: 'S6A critical of demo', message: text.demo } });
    expect(await both("SELECT COUNT(*) AS n FROM system_alerts WHERE kind = 's6a_probe'")).toEqual({ one: 0, demo: 1 });
    let mails = (await mailsNow()).slice(from);
    expect(mails.map((m) => [m.to, m.smtpUser, /robot@demo-firm\.example\.test/.test(m.from)])).toEqual([['alerts@demo-firm.example.test', 'robot@demo-firm.example.test', true]]);
    expect(mails[0].html + mails[0].text + mails[0].subject).toContain('S6A critical of demo');
    expect(mails[0].html + mails[0].text).not.toMatch(/one\.platform\.example\.test|one-firm\.example\.test/);
    expect(await both("SELECT COUNT(*) AS n FROM email_log WHERE to_email LIKE '%alerts@demo-firm.example.test%'")).toEqual({ one: 0, demo: 1 });

    await world.op('alert', { tenantId: 1, alert: { source: 'app', kind: 's6a_probe', group_key: 's6a_probe:raised', severity: 'critical', title: 'S6A critical of one', message: text.one } });
    expect(await both("SELECT COUNT(*) AS n FROM system_alerts WHERE kind = 's6a_probe'")).toEqual({ one: 1, demo: 1 });
    mails = (await mailsNow()).slice(from);
    expect(mails.map((m) => [m.to, m.smtpUser])).toEqual([['alerts@demo-firm.example.test', 'robot@demo-firm.example.test'], ['alerts@one-firm.example.test', 'robot@one-firm.example.test']]);
    expect(mails[1].html + mails[1].text).not.toMatch(/demo\.platform\.example\.test|demo-firm\.example\.test/);
    expect(await both("SELECT COUNT(*) AS n FROM email_log WHERE to_email LIKE '%alerts@one-firm.example.test%'")).toEqual({ one: 1, demo: 0 });
    expect((await rowsOn(one, "SELECT message FROM system_alerts WHERE kind = 's6a_probe'"))[0].message).toBe(text.one);
    expect((await rowsOn(demo, "SELECT message FROM system_alerts WHERE kind = 's6a_probe'"))[0].message).toBe(text.demo);

    // a route of demo fails: the platform's sink (tenant 1's database) gets the tenant's id and a code, demo's own database the text
    const crash = (host) => world.call(host, 'GET', '/errtest/next-500', { headers: { 'x-errtest-key': KEYS.errtest } });
    const r500 = (conn) => rowsOn(conn, "SELECT group_key, title, message, CAST(context AS CHAR) AS context FROM system_alerts WHERE kind = 'route_500' ORDER BY id");
    expect([(await r500(one)).length, (await r500(demo)).length]).toEqual([0, 0]);
    let r = await crash(HOST.demo);
    expect(r.status).toBe(500);
    await eventually(async () => (await r500(one)).length === 1 && (await r500(demo)).length === 1, { forMs: 5000, what: 'the two rows of demo\'s failure' });
    const [sink] = await r500(one);
    const [own] = await r500(demo);
    expect(sink.group_key).toMatch(/^route_500:t2:/);
    expect(JSON.stringify(sink)).not.toMatch(/errtest next\(err\) 500|at .*\.js:\d+/);
    expect(own.group_key).not.toMatch(/^route_500:t/);
    expect(JSON.stringify(own)).toContain('errtest next(err) 500');
    // tenant 1's own failure: ONE row, in its own database, with the text — and nothing in demo's
    r = await crash(HOST.one);
    expect(r.status).toBe(500);
    await eventually(async () => (await r500(one)).length === 2, { forMs: 5000, what: 'tenant 1\'s own row' });
    expect(await settled(async () => [(await r500(one)).length, (await r500(demo)).length])).toEqual([2, 1]);
    const mineOne = (await r500(one))[1];
    expect(mineOne.group_key).not.toMatch(/^route_500:t/);
    expect(JSON.stringify(mineOne)).toContain('errtest next(err) 500');
    // nothing tried to leave the machine
    expect((await world.op('state')).egress).toEqual([]);
  });

  // ── i. no tenant named ────────────────────────────────────────────────────
  test('i. with two tenants registered, code that names no tenant gets NO_TENANT — never tenant 1\'s answer', async () => {
    for (const [host, key] of [[HOST.one, S.one.ro], [HOST.demo, S.demo.ro]]) {
      const r = await world.call(host, 'POST', '/api/readonly/no-ambient-probe', { headers: { 'x-readonly-api-key': key } });
      expect([host, r.status, r.json.ok, r.json.code, r.json.answered]).toEqual([host, 200, true, 'NO_TENANT', null]);
    }
    const outside = (what, arg) => world.op('direct', { what, tenantId: null, arg }).then((v) => ({ value: v }), (e) => ({ code: e.code, name: e.name }));
    expect(await outside('current')).toEqual({ value: null });
    expect(await outside('cfg', 'firm_name')).toMatchObject({ code: 'NO_TENANT' });
    expect(await outside('firmTz')).toMatchObject({ code: 'NO_TENANT' });
    // the same calls inside each tenant answer that tenant's own
    expect([await world.op('direct', { what: 'cfg', tenantId: 1, arg: 'firm_name' }), await world.op('direct', { what: 'cfg', tenantId: 2, arg: 'firm_name' })]).toEqual(['Firm One Renamed', 'Demo Firm Renamed']);
    expect([await world.op('direct', { what: 'firmTz', tenantId: 1 }), await world.op('direct', { what: 'firmTz', tenantId: 2 })]).toEqual([TZ.one, TZ.demo]);
    // a doorbell enqueued with no tenant in context makes NO task (the row rides its own tenant's tick) — never tenant 1's
    const n = (await world.op('state')).tasks.length;
    expect(await outside('enqueueJob', 987654)).toEqual({ value: false });
    expect((await world.op('state')).tasks.length).toBe(n);
    // a pool is given to a tenant OBJECT of the registry, not to an id that looks like one
    for (const idLike of [1, 2]) expect(await outside('getDbOfLookAlike', idLike)).toEqual({ code: null, name: 'TypeError' });
    // and in this whole run nothing was answered "the only tenant" for want of a name: the fallback tally is empty
    expect((await world.op('state')).noAmbient).toEqual({ calls: 0, overflow: 0, sites: [] });
  });

  // ── j. tokens that carry the tenant ───────────────────────────────────────
  test('j. a booking form token, an upload ticket and a client-portal session made on one tenant are refused on the other — the same slug, the same claim and the same contact id on both sides do not cross', async () => {
    // the booking page: one page of the same address in each firm
    for (const conn of [one, demo]) {
      await conn.query("INSERT INTO booking_views (slug, active, provider_mode, provider_ids, appt_type, appt_length, title) VALUES ('s6a-consult', 1, 'fixed_one', '[5]', 'Consult', 30, 'Book a consult')");
    }
    const form = {};
    for (const [who, host] of [['one', HOST.one], ['demo', HOST.demo]]) {
      const r = await world.call(host, 'GET', '/api/book/s6a-consult/config');
      expect([who, r.status, typeof r.json.ts, /^[a-f0-9]{64}$/.test(r.json.sig)]).toEqual([who, 200, 'number', true]);
      form[who] = { ts: r.json.ts, sig: r.json.sig };
    }
    const book = (host, f) => world.call(host, 'POST', '/api/book/s6a-consult', { body: { ts: f.ts, sig: f.sig, start: '2031-01-06T10:00', fname: 'Booker', lname: 'Crossed', phone: '5555550100' } });
    // the other firm's token: refused as tampered. Its own: past the token check (a form filled this fast is then dropped as a bot — not a 400)
    let r = await book(HOST.demo, form.one);
    expect([r.status, r.json]).toEqual([400, { status: 'error', code: 'invalid_request' }]);
    r = await book(HOST.one, form.demo);
    expect([r.status, r.json]).toEqual([400, { status: 'error', code: 'invalid_request' }]);
    r = await book(HOST.demo, form.demo);
    expect(r.status).toBe(200);
    r = await book(HOST.one, form.one);
    expect(r.status).toBe(200);
    // even the SAME instant signed for each firm gives two different tokens
    expect(form.one.sig).not.toBe(form.demo.sig);
    expect(await both("SELECT COUNT(*) AS n FROM contacts WHERE contact_lname = 'Crossed'")).toEqual({ one: 0, demo: 0 });

    // the upload ticket: the same claim signed inside each tenant (lib/uploadTicket.js, in the server process)
    const claim = { path: '/s6a/unsorted/same-file.pdf', case_id: null, contact_id: null, user: 5 };
    const ticket = { one: await world.op('direct', { what: 'uploadTicket', tenantId: 1, arg: claim }), demo: await world.op('direct', { what: 'uploadTicket', tenantId: 2, arg: claim }) };
    expect(ticket.one.split('.')[1]).not.toBe(ticket.demo.split('.')[1]);
    const commit = (who, host, t) => world.call(host, 'POST', '/api/documents/upload-commit', { headers: su(who), body: { ticket: t } });
    const invalid = /upload ticket is invalid or has expired/;
    r = await commit('demo', HOST.demo, ticket.one);
    expect([r.status, invalid.test(r.text)]).toEqual([400, true]);
    r = await commit('one', HOST.one, ticket.demo);
    expect([r.status, invalid.test(r.text)]).toEqual([400, true]);
    // its own passes the ticket check (and stops later: there is no file, and no storage to ask)
    r = await commit('demo', HOST.demo, ticket.demo);
    expect([r.status === 400, invalid.test(r.text)]).toEqual([false, false]);
    r = await commit('one', HOST.one, ticket.one);
    expect([r.status === 400, invalid.test(r.text)]).toEqual([false, false]);
    expect(await both('SELECT COUNT(*) AS n FROM documents')).toEqual({ one: 0, demo: 0 });

    // the client portal: a contact of the same id in each firm signs in with a code, each on its own firm's name
    const [[a], [b]] = [await rowsOn(one, 'SELECT COALESCE(MAX(contact_id), 0) AS m FROM contacts'), await rowsOn(demo, 'SELECT COALESCE(MAX(contact_id), 0) AS m FROM contacts')];
    const cid = Math.max(Number(a.m), Number(b.m)) + 100;
    for (const conn of [one, demo]) await conn.query(`ALTER TABLE contacts AUTO_INCREMENT = ${cid}`);
    const pin = String(crypto.randomInt(100000, 999999));
    const pinHash = crypto.createHmac('sha256', KEYS.jwt).update(pin).digest('hex');
    const session = {};
    for (const [who, host, conn] of [['one', HOST.one, one], ['demo', HOST.demo, demo]]) {
      const email = `client-${who}@clients.example.test`;
      r = await world.call(host, 'POST', '/api/contacts', { headers: su(who), body: { fname: `Client${who}`, lname: `Of${who}` } });
      expect([who, r.status]).toEqual([who, 200]);
      const [row] = await rowsOn(conn, 'SELECT contact_id AS id FROM contacts WHERE contact_lname = ?', [`Of${who}`]);
      expect([who, row.id]).toEqual([who, cid]);
      await conn.query('UPDATE contacts SET contact_email = ?, portal_enabled = 1 WHERE contact_id = ?', [email, cid]);
      await conn.query("INSERT INTO portal_login_pins (contact_id, channel, destination, pin_hash, expires_at) VALUES (?, 'email', ?, ?, NOW() + INTERVAL 10 MINUTE)", [cid, email, pinHash]);
      r = await world.call(host, 'POST', '/api/portal/verify-pin', { body: { identifier: email, pin } });
      expect([who, r.status, typeof (r.json && r.json.token)]).toEqual([who, 200, 'string']);
      session[who] = r.json.token;
    }
    const me = (host, token) => world.call(host, 'GET', '/api/portal/me', { headers: jwtAuth(token) });
    r = await me(HOST.one, session.one);
    expect([r.status, r.json.name]).toEqual([200, 'Clientone']);
    r = await me(HOST.demo, session.demo);
    expect([r.status, r.json.name]).toEqual([200, 'Clientdemo']);
    r = await me(HOST.demo, session.one);
    expect([r.status, r.json]).toEqual([401, { error: 'Unauthorized' }]);
    r = await me(HOST.one, session.demo);
    expect([r.status, r.json]).toEqual([401, { error: 'Unauthorized' }]);
    // a client's session is not a staff token on either side, and a staff token is not a client's session on the other
    r = await world.call(HOST.demo, 'GET', '/api/firm-data', { headers: jwtAuth(session.one) });
    expect(r.status).toBe(401);
    r = await me(HOST.demo, S.one.token);
    expect(r.status).toBe(401);
  });

  // ── k. the firm's time zone ───────────────────────────────────────────────
  test('k. each firm\'s "today" and time zone are its own — and a firm whose zone is not set is refused, never answered in tenant 1\'s', async () => {
    const todayIn = (zone) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    for (const conn of [one, demo]) {
      await conn.query("INSERT IGNORE INTO booking_views (slug, active, provider_mode, provider_ids, appt_type, appt_length, title) VALUES ('s6a-today', 1, 'fixed_one', '[5]', 'Consult', 30, 'Book a consult')");
      for (let weekday = 0; weekday < 7; weekday++) await conn.query("INSERT INTO user_availability (user, weekday, start_time, end_time, active) VALUES (5, ?, '00:00:00', '23:59:00', 1)", [weekday]);
    }
    const config = (host) => world.call(host, 'GET', '/api/book/s6a-today/config');
    const firmData = (who, host) => world.call(host, 'GET', '/api/firm-data', { headers: jwtAuth(S[who].token) });
    const expected = { one: [todayIn(TZ.one)], demo: [todayIn(TZ.demo)] };
    const a = await config(HOST.one);
    const b = await config(HOST.demo);
    expected.one.push(todayIn(TZ.one)); expected.demo.push(todayIn(TZ.demo));   // a midnight may pass between the two readings
    expect([a.status, a.json.firm_tz, b.status, b.json.firm_tz]).toEqual([200, TZ.one, 200, TZ.demo]);
    // the first bookable day is the firm's own today, and the two firms' todays are never the same date
    expect(expected.one).toContain(a.json.bookable_dates[0]);
    expect(expected.demo).toContain(b.json.bookable_dates[0]);
    expect(a.json.bookable_dates[0]).not.toBe(b.json.bookable_dates[0]);
    expect([(await firmData('one', HOST.one)).json.firmTimezone, (await firmData('demo', HOST.demo)).json.firmTimezone]).toEqual([TZ.one, TZ.demo]);

    // demo's zone is taken away (the row deleted, its settings read again): refused — not Pago Pago
    const [row] = await rowsOn(demo, "SELECT `value` AS v FROM app_settings WHERE `key` = 'firm_timezone'");
    expect(row.v).toBe(TZ.demo);
    const reread = async () => {
      // any settings write on demo's own name makes demo's cache read its rows again
      const r = await world.call(HOST.demo, 'PUT', '/api/app-settings/firm_name', { headers: su('demo'), body: { value: `Demo Firm ${secret(3)}` } });
      expect(r.status).toBe(200);
    };
    await demo.query("DELETE FROM app_settings WHERE `key` = 'firm_timezone'");
    try {
      await reread();
      const zone = () => world.op('direct', { what: 'firmTz', tenantId: 2 }).then((v) => ({ value: v }), (e) => ({ code: e.code }));
      await eventually(async () => (await zone()).code === 'FIRM_TZ_UNSET', { forMs: 8000, what: 'demo\'s zone read as unset' });
      expect(await zone()).toEqual({ code: 'FIRM_TZ_UNSET' });
      // the setting itself, read for each: tenant 1's comes from the service's environment, and demo — with no row — gets NOTHING, not that
      expect([await world.op('direct', { what: 'cfg', tenantId: 1, arg: 'firm_timezone' }), await world.op('direct', { what: 'cfg', tenantId: 2, arg: 'firm_timezone' })]).toEqual([TZ.one, null]);
      const r = await firmData('demo', HOST.demo);
      expect([r.status, r.json.firmTimezone]).toEqual([200, null]);
      const c = await config(HOST.demo);
      expect([c.status, c.json.firm_tz, c.json.bookable_dates]).toEqual([500, undefined, undefined]);
      expect(c.text).not.toContain(TZ.one);
      // tenant 1 meanwhile: unchanged
      const t1 = await config(HOST.one);
      expect([t1.status, t1.json.firm_tz]).toEqual([200, TZ.one]);
      expect(await world.op('direct', { what: 'firmTz', tenantId: 1 })).toBe(TZ.one);
    } finally {
      await demo.query("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_timezone', ?)", [TZ.demo]);
      await reread();
    }
    await eventually(async () => (await config(HOST.demo)).status === 200, { forMs: 8000, what: 'demo\'s zone back' });
    expect((await config(HOST.demo)).json.firm_tz).toBe(TZ.demo);
  });

  // ── l. suspend, activate, new credentials ─────────────────────────────────
  test('l. a suspended tenant is not served and its jobs do not run, while tenant 1 is untouched; activated, it is back; with its credentials replaced its old pools are retired and the next request works', async () => {
    await world.op('deliver', { on: false });
    try {
      const id = await plantJobs('suspended');
      // the process's own proven call to itself, for demo: served while demo is active (the control for the refusal below)
      const selfCall = () => world.op('selfCall', { tenantId: 2, method: 'POST', path: '/api/readonly/no-ambient-probe-not-a-route' });
      const own = await world.op('selfCall', { tenantId: 2, method: 'GET', path: '/api/readonly/whoami', headers: { 'x-readonly-api-key': S.demo.ro } });
      expect([own.status, own.refused]).toEqual([200, null]);
      expect((await selfCall()).status).toBe(404);   // entered demo, and demo has no such route
      await cliRun(['suspend', 'demo', '--apply']);
      expect(await world.op('refresh')).toEqual({ live: [1, 2], active: [1] });
      // demo's name: refused. Tenant 1's: served.
      let r = await world.call(HOST.demo, 'GET', '/api/firm-data', { headers: jwtAuth(S.demo.token) });
      expect(r.status).toBe(421);
      const refusedStatus = r.status;
      r = await roSql(HOST.demo, S.demo.ro, 'SELECT 1 AS x');
      expect(r.status).toBe(refusedStatus);
      r = await world.call(HOST.one, 'GET', '/api/firm-data', { headers: jwtAuth(S.one.token) });
      expect([r.status, r.json.currentUser.user_real_name]).toEqual([200, 'Alice One']);
      // …and the process's proven self-call cannot enter a suspended tenant either
      const held = await world.op('selfCall', { tenantId: 2, method: 'GET', path: '/api/readonly/whoami', headers: { 'x-readonly-api-key': S.demo.ro } });
      expect(held.status).toBe(refusedStatus);
      expect((await selfCall()).status).toBe(refusedStatus);
      // the scheduler's tick: tenant 1's job runs, demo's stays where it was
      r = await tick(HOST.one, S.one.scheduler);
      expect([r.status, r.json.processed, r.json.tenants]).toEqual([200, 1, [{ id: 1, ok: true, processed: 1 }]]);
      await eventually(async () => (await jobStatus(id))[0] === 'completed', { forMs: 10000, what: 'tenant 1\'s job beside a suspended tenant' });
      expect(await jobStatus(id)).toEqual(['completed', 'pending']);
      expect(await marker()).toEqual(['suspended: job of one', (await marker())[1]]);
      expect((await marker())[1]).not.toBe('suspended: job of demo');
      // demo's own key on demo's name cannot run it either
      r = await tick(HOST.demo, KEYS.internalDemo);
      expect(r.status).toBe(refusedStatus);
      expect((await jobStatus(id))[1]).toBe('pending');

      // activated: served again, and the next tick runs the job that waited
      await cliRun(['activate', 'demo', '--apply']);
      expect(await world.op('refresh')).toEqual({ live: [1, 2], active: [1, 2] });
      await eventually(async () => (await world.call(HOST.demo, 'GET', '/api/firm-data', { headers: jwtAuth(S.demo.token) })).status === 200, { forMs: 15000, what: 'demo served again' });
      r = await tick(HOST.one, S.one.scheduler);
      expect([r.status, r.json.tenants]).toEqual([200, [{ id: 1, ok: true, processed: 0 }, { id: 2, ok: true, processed: 1 }]]);
      await eventually(async () => (await jobStatus(id))[1] === 'completed', { forMs: 10000, what: 'demo\'s job after activation' });
      expect(await marker()).toEqual(['suspended: job of one', 'suspended: job of demo']);

      // new credentials: the three accounts get new passwords, the registry the new ciphertext
      const poolsOf = async (t) => (await world.op('pools')).filter((p) => p.tenant === t).map((p) => p.serial);
      const before = { 1: await poolsOf(1), 2: await poolsOf(2) };
      const old = { ...PW[2] };
      PW[2] = { app: secret(), ro: secret(), report: secret() };
      await waitForPlainGrants();
      for (const role of ['app', 'ro', 'report']) await root.query('ALTER USER ?@? IDENTIFIED BY ?', [`${PFX}2_${role}`, '%', PW[2][role]]);
      await cliRun(['store-credentials', 'demo', '--stdin', '--apply'], { cipher: S.cipher, login: S.loginProof, readStdin: async () => `${PW[2].app}\n${PW[2].ro}\n${PW[2].report}\n` });
      await world.op('refresh');
      r = await roSql(HOST.demo, S.demo.ro, "SELECT DATABASE() AS db, (SELECT v FROM rw_scratch WHERE ns = 's6a' AND k = 'who') AS who");
      expect([r.status, r.json.rows]).toEqual([200, [{ db: DEMO, who: 'demo' }]]);
      r = await world.call(HOST.demo, 'PUT', '/api/scratch/s6a/after-rotation', { headers: { 'x-readonly-api-key': S.demo.ro }, body: { v: 'written through the new pool' } });
      expect(r.status).toBe(200);
      expect(await both("SELECT COUNT(*) AS n FROM rw_scratch WHERE ns = 's6a' AND k = 'after-rotation'")).toEqual({ one: 0, demo: 1 });
      const after = { 1: await poolsOf(1), 2: await poolsOf(2) };
      expect(after[1]).toEqual(before[1]);                                   // tenant 1's pools: the same objects
      expect(after[2].filter((s) => before[2].includes(s))).toEqual([]);     // demo's: all three replaced
      // the old passwords open nothing any more — the new pools signed in with the new ones
      for (const role of ['app', 'ro', 'report']) {
        expect([role, await refusedBy(as(`${PFX}2_${role}`, old[role], DEMO).then((c) => c.end()))]).toEqual([role, ER.ACCESS]);
      }
    } finally {
      await world.op('deliver', { on: true });
    }
  });

  // ── the Scheduler's real path ─────────────────────────────────────────────
  test('f2. the Scheduler\'s own way in — a non-loopback address of this machine, not through the door, on a name nobody holds — fans out, and each tenant\'s job writes its own tenant\'s row', async () => {
    const lan = Object.values(require('os').networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
    if (!lan) throw new Error('this machine has no non-loopback IPv4 address: the Scheduler\'s path cannot be shown here');
    await world.op('deliver', { on: false });
    try {
      const id = await plantJobs('direct');
      const r = await world.call(HOST.direct, 'POST', '/process-jobs', { door: false, via: lan.address, headers: { 'x-api-key': S.one.scheduler }, timeoutMs: 60000 });
      expect([r.status, r.json.tenants]).toEqual([200, [{ id: 1, ok: true, processed: 1 }, { id: 2, ok: true, processed: 1 }]]);
      await eventually(async () => (await jobStatus(id)).every((x) => x === 'completed'), { forMs: 10000, what: 'both jobs completed' });
      expect(await marker()).toEqual(['direct: job of one', 'direct: job of demo']);
      // the same way in does not reach demo by NAME (its name is served from the door only), nor with demo's key
      const named = await world.call(HOST.demo, 'POST', '/process-jobs', { door: false, via: lan.address, headers: { 'x-api-key': KEYS.internalDemo } });
      expect(named.status).toBe(421);
      const wrongKey = await world.call(HOST.direct, 'POST', '/process-jobs', { door: false, via: lan.address, headers: { 'x-api-key': KEYS.internalDemo } });
      expect(wrongKey.status).toBe(401);
    } finally {
      await world.op('deliver', { on: true });
    }
  });

  // ── caches, where the two firms differ ────────────────────────────────────
  test('e2. the field-definition cache and the write function\'s schema cache answer per tenant — shown where the two firms DIFFER: a custom field only demo has, a column only demo\'s schema has', async () => {
    // a custom field defined in demo only, through its route (the write clears the caches of this process)
    const r = await world.call(HOST.demo, 'POST', '/api/field-defs', { headers: su('demo'), body: { entity: 'contact', field_key: 'cf_s6a_only_demo', label: 'Only demo has this', field_type: 'text' } });
    expect([r.status, r.status === 201 ? '' : r.text.slice(0, 300)]).toEqual([201, '']);
    expect(await both("SELECT COUNT(*) AS n FROM field_defs WHERE field_key = 'cf_s6a_only_demo'")).toEqual({ one: 0, demo: 1 });
    const keys = async (id) => (await world.op('direct', { what: 'fieldDefKeys', tenantId: id, arg: 'contact' })).includes('cf_s6a_only_demo');
    // asked of tenant 1 first (its answer is now cached), then demo, then tenant 1 again
    expect([await keys(1), await keys(2), await keys(1), await keys(2)]).toEqual([false, true, false, true]);

    // a column only demo's app_settings has; update_db reads each table's columns once per tenant and keeps them
    await world.op('deliver', { on: false });
    await root.query(`ALTER TABLE \`${DEMO}\`.app_settings ADD COLUMN s6a_extra varchar(40) NULL`);
    try {
      const write = async (who, host, key, set) => {
        const made = await world.call(host, 'POST', '/scheduled-jobs', { headers: su(who), body: { type: 'one_time', job_type: 'internal_function', name: `s6a update_db ${who}`, function_name: 'update_db', max_attempts: 1, params: { table: 'app_settings', set, where: [{ column: 'key', op: '=', value: 's6a_marker' }] }, delay: '1s' } });
        if (made.status !== 201) throw new Error(`update_db job on ${host} answered ${made.status} ${made.text.slice(0, 300)}`);
        const conn = who === 'one' ? one : demo;
        await eventually(async () => (await countOn(conn, 'SELECT COUNT(*) AS n FROM scheduled_jobs WHERE id = ? AND scheduled_time <= NOW()', [made.json.id])) === 1, { forMs: 8000, everyMs: 200, what: 'the job due' });
        const t = await tick(host, key);
        expect(t.status).toBe(200);
        return eventually(async () => { const [row] = await rowsOn(conn, 'SELECT status FROM scheduled_jobs WHERE id = ?', [made.json.id]); return ['completed', 'failed'].includes(row.status) ? row.status : null; }, { forMs: 15000, what: 'the update_db job finished' });
      };
      // tenant 1 first: its column list for app_settings is cached. Then demo sets the column only demo has.
      expect(await write('one', HOST.one, S.one.machine, { value: 'update_db on one' })).toBe('completed');
      expect(await write('demo', HOST.demo, KEYS.internalDemo, { s6a_extra: 'only demo has this column' })).toBe('completed');
      expect((await rowsOn(demo, "SELECT s6a_extra AS x FROM app_settings WHERE `key` = 's6a_marker'"))[0].x).toBe('only demo has this column');
      // and tenant 1, asked for the same column after demo's list was read, is refused: demo's list is not tenant 1's
      expect(await write('one', HOST.one, S.one.machine, { s6a_extra: 'tenant 1 has no such column' })).toBe('failed');
      expect((await marker())[0]).toBe('update_db on one');
    } finally {
      await root.query(`ALTER TABLE \`${DEMO}\`.app_settings DROP COLUMN s6a_extra`);
      await world.op('deliver', { on: true });
    }
  });

  // ── a third row, not finished ─────────────────────────────────────────────
  test('m. a third tenant still being provisioned (its registry rows written, no database yet) is nobody: its name is refused, no tick runs for it, and code that names no tenant still gets NO_TENANT', async () => {
    // the real provision, stopped where a run stops when the server refuses CREATE DATABASE: after the registry step
    const stopped = new Proxy(root, { get(target, prop) {
      if (prop !== 'query') { const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v; }
      return (first, ...rest) => (/^\s*CREATE DATABASE/i.test(typeof first === 'string' ? first : String(first && first.sql))
        ? Promise.reject(Object.assign(new Error('stopped by the test'), { code: 'S6A_STOPPED_HERE' }))
        : target.query(first, ...rest));
    } });
    const cli = require('../scripts/tenants');
    const at = provisionLog.length;
    const run = await cli.main(['provision', '--slug', 'pending', '--db', PENDING, '--app-host', HOST.pending, '--timezone', 'Europe/Paris', '--alert-email', 'alerts@pending-firm.example.test', '--i-know-second-row', '--apply', '--master', MASTER],
      { conn: stopped, log, env: { PLATFORM_APP_ZONE: ZONE, TENANT_ACCOUNT_PREFIX: PFX } });
    expect(run.ok).toBe(false);
    expect(provisionLog.slice(at).some((l) => /database: failed \(S6A_STOPPED_HERE\)/.test(l))).toBe(true);
    expect(await rowsOn(root, `SELECT id, slug, status FROM \`${MASTER}\`.tenants ORDER BY id`)).toEqual([{ id: 1, slug: '4lsg', status: 'active' }, { id: 2, slug: 'demo', status: 'active' }, { id: 3, slug: 'pending', status: 'provisioning' }]);
    expect(await rowsOn(root, `SELECT hostname, status FROM \`${MASTER}\`.tenant_hosts WHERE tenant_id = 3`)).toEqual([{ hostname: HOST.pending, status: 'pending' }]);
    expect(await countOn(root, 'SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = ?', [PENDING])).toBe(0);

    // the process reads the registry again: the third row is not a tenant of it
    expect(await world.op('refresh')).toEqual({ live: [1, 2], active: [1, 2] });
    expect((await world.op('pools')).map((p) => p.tenant)).toEqual([1, 1, 1, 2, 2, 2, null]);
    const r = await world.call(HOST.pending, 'GET', '/api/healthz');
    expect(r.status).toBe(421);
    expect((await world.op('direct', { what: 'ownerOfHost', arg: HOST.pending })).kind).not.toBe('tenant');
    const t = await tick(HOST.one, S.one.scheduler);
    expect([t.status, t.json.tenants.map((x) => x.id)]).toEqual([200, [1, 2]]);
    // …and it changes nothing of "no tenant named": still refused, still never counted as "the only tenant"
    const outside = (what, arg) => world.op('direct', { what, tenantId: null, arg }).then((v) => ({ value: v }), (e) => ({ code: e.code }));
    expect(await outside('cfg', 'firm_name')).toEqual({ code: 'NO_TENANT' });
    expect(await outside('enqueueJob', 987655)).toEqual({ value: false });
    expect((await world.op('state')).noAmbient).toEqual({ calls: 0, overflow: 0, sites: [] });
    // the two real tenants are served as before
    expect([(await roSql(HOST.one, S.one.ro, 'SELECT DATABASE() AS db')).json.rows, (await roSql(HOST.demo, S.demo.ro, 'SELECT DATABASE() AS db')).json.rows]).toEqual([[{ db: ONE }], [{ db: DEMO }]]);
  });
});
