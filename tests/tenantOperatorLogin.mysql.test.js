// tests/tenantOperatorLogin.mysql.test.js
//
/**
 * `node scripts/tenants.js operator-login <slug> --stdin [--apply]` on a REAL
 * MySQL: the seeded operator of a provisioned tenant is given a password and
 * enabled by services/platform/provisionTenant.js operatorLogin (through the
 * function and through scripts/tenants.js main()), and routes/auth.login.js —
 * the real router, over HTTP, on a pool of the tenant's own database — then
 * signs that user in.
 *
 * ── GATED ON YC_TEN_OPLOGIN_MYSQL_URL — SKIPPED OTHERWISE ──────────────────
 *   YC_TEN_OPLOGIN_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_oplogin_master_test \
 *     npx jest tests/tenantOperatorLogin.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * 3306, a database ending in _test): on a dev machine 127.0.0.1:3306 is
 * production. Scratch server: MySQL 8.4, root, named time zones loaded. No
 * server global is read or changed, no account is created, nothing is granted.
 *
 * Databases, each CREATED and DROPPED by the suite, all named from the URL's
 * (`<p>_master_test` → prefix `<p>`): the registry schema (the URL's), built
 * by scripts/ycMasterCreate.js and scripts/ycMasterProvisioningLedger.js;
 * `<p>_src_test` (tenant 1's stand-in: a hosts table and app_settings); the
 * tenants `<p>_a_test` and `<p>_b_test`, built by the real provision().
 * NOT built by the real code: tenant `acme` is turned `active` by one UPDATE
 * of the registry here — activate() needs the tenant's three MySQL accounts
 * and a cipher, which tests/tenantProvisioning.mysql.test.js covers; this
 * verb reads `tenants.status` and nothing else of an activation.
 *
 * The tests run in order and share state (the file is one story): refusals
 * first, on the operator as seeded; then the apply; then what follows it.
 * Host names are made-up `.example.test` names; every password is generated
 * in the run.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_OPLOGIN_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_OPLOGIN_MYSQL_URL) {
  console.warn(`[tenantOperatorLogin.mysql] YC_TEN_OPLOGIN_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

const mockAlert = jest.fn();
jest.mock('../lib/alerting', () => ({ alert: (...args) => mockAlert(...args) }));
jest.mock('../lib/platformDb', () => ({ platformDb: () => ({ sink: true }), codeOf: jest.requireActual('../lib/platformDb').codeOf }));
// tenant 1's own pools are never built here (their env would dial the developer's proxy)
jest.mock('../startup/db', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('not in this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('not in this suite'); });

jest.setTimeout(180000);

gated('the operator of a provisioned tenant is let in, on a real engine', () => {
  const mysql = require('mysql2/promise');
  const bcrypt = require('bcrypt');
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const master = require('../scripts/ycMasterCreate');
  const ledger = require('../scripts/ycMasterProvisioningLedger');
  const prov = require('../services/platform/provisionTenant');
  const cli = require('../scripts/tenants');
  // jest runs this callback even when the suite is skipped (to collect the
  // tests): nothing here may read the vetted config unless there is one.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_master_test' };
  const MASTER = CONFIG.database;
  const P = MASTER.replace(/_master_test$/, '').replace(/_test$/, '');
  const db = (x) => `${P}_${x}_test`;
  const SRC = db('src'); const A = db('a'); const B = db('b');
  const ALL_DBS = [MASTER, SRC, A, B];
  const ZONE = 'platform.example.test';
  const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
  const PW = `SENTINEL-one-${crypto.randomBytes(12).toString('hex')}`;       // 37 characters
  const PW2 = `SENTINEL-two-${crypto.randomBytes(12).toString('hex')}`;
  const everyLine = [];
  let root; let other; let pool; let web; let base;
  let lines = [];
  const log = (l) => { lines.push(String(l)); everyLine.push(String(l)); };
  const rows = async (sql, params) => (await root.query(sql, params))[0];
  const count = async (sql, params) => Number((await rows(sql, params))[0].n);
  const READ = /^\s*(SELECT|SHOW)\b/i;
  const BASE = 'node scripts/tenants.js';
  const TAIL = ` --master ${MASTER}`;

  /** A connection that records what is sent; `before(sql, values)` runs ahead of a statement. */
  function wire(conn, { before = null } = {}) {
    const sent = [];
    const limits = [];
    return {
      sent, limits,
      query: async (a, ...rest) => {
        const sql = typeof a === 'string' ? a : a.sql;
        sent.push(sql.trim());
        limits.push(a && typeof a === 'object' ? a.timeout : undefined);
        if (before) await before(sql.trim(), (typeof a === 'string' ? rest[0] : a.values) || []);
        return conn.query(a, ...rest);
      },
    };
  }

  /** The operator of a tenant's database, whole: both tables, the hash included (compared here, never printed). */
  async function operator(name) {
    const [u] = await rows(`SELECT username, roles, user_auth, password_version FROM \`${name}\`.users WHERE \`user\` = 1`);
    const [s] = await rows(`SELECT password_hash, reset_token, reset_expires FROM \`${name}\`.user_secrets WHERE \`user\` = 1`);
    return { ...u, ...(s || { row: 'missing' }) };
  }
  const SEEDED = { username: 'operator', roles: 'su', user_auth: 'disabled', password_version: 0, password_hash: null, reset_token: null, reset_expires: null };
  const ledgerRow = async (id) => (await rows(`SELECT status, detail FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = ? AND step = ?`, [id, prov.OPERATOR_STEP]))[0] || null;

  /** The command line, as a person runs it: one verdict line, the last one. → { ok, last, sent, limits, text } */
  async function run(argv, stdin, how = {}) {
    lines = [];
    const w = wire(root, how);
    const io = { conn: w, log, env: {}, readStdin: async () => stdin };
    if (stdin === undefined) io.readStdin = async () => { throw new Error('stdin must not be read'); };
    const r = await cli.main([...argv, '--master', MASTER], io);
    const verdicts = lines.filter((l) => /^\n(GO|NO-GO) — /.test(l));
    expect(verdicts).toHaveLength(1);
    expect(lines[lines.length - 1]).toBe(verdicts[0]);
    expect(r.ok).toBe(/^\nGO — /.test(verdicts[0]));
    return { ok: r.ok, last: verdicts[0].trim(), sent: w.sent, limits: w.limits, text: lines.join('\n') };
  }

  /** POST /login on the real router, the request's database being the tenant's own. Bounded. */
  async function signIn(username, password) {
    const r = await fetch(`${base}/login`, { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
    return { status: r.status, json: await r.json() };
  }

  const envBefore = { JWT_SECRET: process.env.JWT_SECRET, JWT_VERSION: process.env.JWT_VERSION };

  beforeAll(async () => {
    root = await mysql.createConnection(server);
    other = await mysql.createConnection(server);
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
    await root.query(`CREATE DATABASE \`${SRC}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    for (const t of ['hosts', 'app_settings']) {
      const create = DUMP.match(new RegExp(`CREATE TABLE \`${t}\` \\([\\s\\S]*?\\n\\) ENGINE=[^\\n]*;`));
      if (!create) throw new Error(`ref/database.sql has no ${t} table`);
      await root.query(create[0].replace(`CREATE TABLE \`${t}\``, `CREATE TABLE \`${SRC}\`.\`${t}\``));
    }
    await root.query(`INSERT INTO \`${SRC}\`.\`hosts\` (id, hostname, role, is_primary, status) VALUES (1, 'one.platform.example.test', 'app', 1, 'active')`);
    await root.query(`INSERT INTO \`${SRC}\`.\`app_settings\` (\`key\`, \`value\`) VALUES ('app_url', 'https://one.platform.example.test')`);
    if (!(await master.run(root, { apply: true, masterDb: MASTER, sourceDb: SRC, slug: '4lsg', platformZone: ZONE, log: () => {} })).ok) throw new Error('the registry was not created');
    if (!(await ledger.run(root, { apply: true, masterDb: MASTER, log: () => {} })).ok) throw new Error('the ledger was not created');
    const opts = { apply: true, allowSecondRow: true, masterDb: MASTER, platformZone: ZONE, log: () => {} };
    const a = await prov.provision(root, { slug: 'acme', dbName: A, hosts: [{ hostname: 'acme.platform.example.test', role: 'app' }], timezone: 'America/Chicago' }, opts);
    const b = await prov.provision(root, { slug: 'birch', dbName: B, hosts: [{ hostname: 'birch.platform.example.test', role: 'app' }], timezone: 'Europe/London' }, opts);
    if (!a.ok || !b.ok || a.tenantId !== 2 || b.tenantId !== 3) throw new Error('the tenants were not provisioned');
    // acme is live (see the header: this one UPDATE stands in for activate())
    await root.query(`UPDATE \`${MASTER}\`.tenants SET status = 'active' WHERE id = 2`);
    await root.query(`UPDATE \`${MASTER}\`.tenant_hosts SET status = 'active' WHERE tenant_id = 2`);

    process.env.JWT_SECRET = `oplogin-twin-${crypto.randomBytes(8).toString('hex')}`;
    process.env.JWT_VERSION = '1';
    pool = mysql.createPool({ ...server, database: A, connectionLimit: 2 });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(require('../routes/auth.login'));
    await new Promise((r) => { web = http.createServer(app).listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${web.address().port}`;
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(envBefore)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    if (web) await new Promise((r) => web.close(r));
    if (pool) await pool.end().catch(() => {});
    if (other) await other.end().catch(() => {});
    if (!root) return;
    for (const d of ALL_DBS) await root.query(`DROP DATABASE IF EXISTS \`${d}\``).catch(() => {});
    await root.end();
  });

  test('the tenant the real provision() built holds the starter rows (services/platform/tenantStarter.js), written with its users', async () => {
    const n = async (t) => count(`SELECT COUNT(*) AS n FROM \`${A}\`.\`${t}\``);
    expect([await n('pipeline_templates'), await n('pipeline_stages'), await n('calendar_item_types'), await n('calendar_type_options')]).toEqual([1, 3, 1, 1]);
    expect(await rows(`SELECT \`key\`, \`value\` FROM \`${A}\`.app_settings WHERE \`key\` IN ('firm_closed_days', 'storage_folders') ORDER BY \`key\``)).toEqual([
      { key: 'firm_closed_days', value: '[]' },
      { key: 'storage_folders', value: JSON.stringify(require('../lib/storageDefaults').STORAGE_DEFAULTS.storage_folders) },
    ]);
    expect(await rows(`SELECT s.stage_key FROM \`${A}\`.pipeline_stages s JOIN \`${A}\`.pipeline_templates t ON t.id = s.template_id WHERE t.role = 'intake' ORDER BY s.stage_number`)).toEqual([{ stage_key: 'new' }, { stage_key: 'in_progress' }, { stage_key: 'closed' }]);
    expect(await rows(`SELECT JSON_EXTRACT(detail, '$.starter_rows') AS n FROM \`${MASTER}\`.tenant_provisioning_steps WHERE tenant_id = 2 AND step = 'seed'`)).toEqual([{ n: 8 }]);
    // the script for older tenants finds nothing left to do here, and verify asks for none of it: emptied, the tenant still verifies
    const conn = await mysql.createConnection({ ...server, database: B });
    try {
      expect(await require('../scripts/tenantStarterSeed').run(conn, { masterDb: MASTER, implicitId: 1, implicitSlug: '4lsg', say: () => {} })).toMatchObject({ ok: true, changed: 0, line: 'GO — nothing to do: tenant 3 has every starter row or its own in their place (4 left as the tenant has them).' });
    } finally { await conn.end(); }
    await root.query(`DELETE FROM \`${B}\`.pipeline_stages`);
    await root.query(`DELETE FROM \`${B}\`.app_settings WHERE \`key\` = 'firm_closed_days'`);
    lines = [];
    const again = await prov.provision(root, { slug: 'birch', dbName: B, hosts: [{ hostname: 'birch.platform.example.test', role: 'app' }], timezone: 'Europe/London' }, { apply: true, allowSecondRow: true, masterDb: MASTER, platformZone: ZONE, log });
    expect(again).toMatchObject({ ok: true, ran: [], pending: 0 });
    expect([await count(`SELECT COUNT(*) AS n FROM \`${B}\`.pipeline_stages`), await count(`SELECT COUNT(*) AS n FROM \`${B}\`.app_settings WHERE \`key\` = 'firm_closed_days'`)]).toEqual([0, 0]);
    // ONE seed user gone: the seed step runs again and puts that user back — and still no starter row, which is
    // written only by the run that inserts every seed user (the first seed of the database)
    await root.query(`DELETE FROM \`${B}\`.user_secrets WHERE \`user\` = 0`);
    await root.query(`DELETE FROM \`${B}\`.users WHERE \`user\` = 0`);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${B}\`.users WHERE \`user\` IN (0, 1)`)).toBe(1);
    const back = await prov.provision(root, { slug: 'birch', dbName: B, hosts: [{ hostname: 'birch.platform.example.test', role: 'app' }], timezone: 'Europe/London' }, { apply: true, allowSecondRow: true, masterDb: MASTER, platformZone: ZONE, log });
    expect(back.ok).toBe(true);
    expect(back.ran).toContain('seed');
    expect(await count(`SELECT COUNT(*) AS n FROM \`${B}\`.users WHERE \`user\` IN (0, 1)`)).toBe(2);
    expect([await count(`SELECT COUNT(*) AS n FROM \`${B}\`.pipeline_stages`), await count(`SELECT COUNT(*) AS n FROM \`${B}\`.app_settings WHERE \`key\` = 'firm_closed_days'`)]).toEqual([0, 0]);
    // (the closed-days setting is the proof: the pipeline group would be kept out by its own rule, the template being there)
  });

  test('as seeded, the operator cannot sign in: the real route answers 403, whatever the password', async () => {
    expect(await operator(A)).toEqual(SEEDED);
    expect(await signIn('operator', PW)).toEqual({ status: 403, json: { error: 'Account not enabled for login' } });
  });

  test('CHECK: says what would change, by SELECTs only, every one with a time limit — and changes nothing', async () => {
    const o = await run(['operator-login', 'acme', '--stdin'], `${PW}\n`);
    expect(o.last).toBe(`GO — 2 change(s) to make, nothing changed yet. Next: ${BASE} operator-login acme --stdin --apply${TAIL}`);
    expect(lines.slice(0, -1)).toEqual([
      `operator-login — CHECK (read-only); tenant 2 (acme); registry schema ${MASTER}`,
      `  would: set the operator's password (users row 1, "operator", in ${A})`,
      '  would: enable the operator (user_auth disabled → authorized)',
    ]);
    expect(o.sent.length).toBeGreaterThan(4);
    expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect(o.sent.filter((s) => /GET_LOCK/.test(s))).toEqual([]);
    expect(o.limits.filter((t) => t !== 60000)).toEqual([]);
    expect(await operator(A)).toEqual(SEEDED);
    expect(await ledgerRow(2)).toBeNull();
    expect((await run(['status', 'acme'])).text).not.toContain('operator_login');      // no ledger row, no line
    // the function itself, without the command line
    lines = [];
    expect(await prov.operatorLogin(root, { slug: 'acme', password: PW, masterDb: MASTER, log })).toEqual({ ok: true, changed: false, problem: null, tenantId: 2, pending: 2 });
    expect(await operator(A)).toEqual(SEEDED);
  });

  test('a password that is not one line of 16 characters to 72 bytes is refused, with --apply too; it is never cut, and never shown', async () => {
    const refused = async (stdin, want) => {
      const o = await run(['operator-login', 'acme', '--stdin', '--apply'], stdin);
      expect([JSON.stringify(stdin).slice(0, 12), o.last]).toEqual([JSON.stringify(stdin).slice(0, 12), `NO-GO — ${want}; nothing was changed. Next: ${BASE} operator-login acme --stdin${TAIL}`]);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      if (stdin.length > 3) expect(o.text).not.toContain(stdin.trim().slice(0, 12));
    };
    await refused('', 'no password arrived');
    await refused('\n', 'no password arrived');
    await refused('SENTINEL-15-chr\n', 'the password is shorter than 16 characters');
    await refused(`${PW}\n${PW2}\n`, 'the password holds a line break or a control character — one line, no more');
    await refused(`${PW}\n\n`, 'the password holds a line break or a control character — one line, no more');
    await refused(`SENTINEL-tab\tinside-it-here\n`, 'the password holds a line break or a control character — one line, no more');
    await refused(`SENTINEL-nul\u0000inside-it-here\n`, 'the password holds a line break or a control character — one line, no more');
    await refused(`SENTINEL-${'x'.repeat(64)}\n`, 'the password is longer than 72 bytes — bcrypt reads no further, and it is never cut');
    // 41 characters, 73 bytes: counted as bcrypt counts
    await refused(`SENTINEL-${'é'.repeat(32)}\n`, 'the password is longer than 72 bytes — bcrypt reads no further, and it is never cut');
    // white space at either end is lost at a sign-in page; a character that shows nothing is never typed there
    const ENDS = 'the password begins or ends with white space';
    const UNSEEN = 'the password holds a character that shows nothing (zero-width, or a byte-order mark)';
    await refused(` ${PW}\n`, ENDS);
    await refused(`${PW} \n`, ENDS);
    await refused(`${PW}\u00a0\n`, ENDS);
    await refused(`\ufeff${PW}\n`, ENDS);                       // a byte-order mark at the front is white space to the engine
    for (const c of ['\u200b', '\u200c', '\u200d', '\u2060', '\ufeff']) await refused(`SENTINEL-in${c}side-it-here-00\n`, UNSEEN);
    // 16 characters of 4 bytes each = 64 bytes is a password; 15 of them is not
    await refused(`${'\u{1F511}'.repeat(15)}\n`, 'the password is shorter than 16 characters');
    // without --stdin nothing is read, from anywhere
    const o = await run(['operator-login', 'acme', '--apply'], undefined);
    expect(o.last).toBe(`NO-GO — operator-login reads the new password from stdin, one line (never an argument, never the environment). Nothing was changed. Next: ${BASE} operator-login acme --stdin${TAIL}`);
    // handed something that is not text (a caller other than the command line)
    for (const bad of [undefined, null, 0, [PW], { toString: () => PW }]) {
      expect(await prov.operatorLogin(root, { slug: 'acme', password: bad, apply: true, masterDb: MASTER, log })).toEqual({ ok: false, changed: false, problem: 'no password arrived', tenantId: 2 });
    }
    // the edges that ARE a password: exactly 16 characters, exactly 72 bytes, a \r\n line end
    // … and a space inside, and the characters just outside the refused ranges
    for (const fine of ['SENTINEL-16-char', `SENTINEL-${'x'.repeat(63)}`, '\u{1F511}'.repeat(16), 'SENTINEL with spaces in', 'SENTINEL-in\u200aside-it-here', 'SENTINEL-in\u200eside-it-here', 'SENTINEL-in\u2061side-it-here', 'SENTINEL-in\u205fside-it-here']) {
      expect((await run(['operator-login', 'acme', '--stdin'], `${fine}\r\n`)).last).toMatch(/^GO — 2 change\(s\) to make, nothing changed yet\./);
    }
    expect(await operator(A)).toEqual(SEEDED);
    expect(await ledgerRow(2)).toBeNull();
  });

  test('never tenant 1, never an unknown slug, never a tenant that is still provisioning', async () => {
    let o = await run(['operator-login', '4lsg', '--stdin', '--apply'], `${PW}\n`);
    expect(o.last).toBe(`NO-GO — tenant 1 has no seeded operator: its people sign in, and change a password, in the app; nothing was changed. Next: ${BASE} operator-login 4lsg --stdin${TAIL}`);
    expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect(o.sent.filter((s) => s.includes(SRC))).toEqual([]);          // tenant 1's database is not even read
    o = await run(['operator-login', 'nobody', '--stdin', '--apply'], undefined);
    expect(o.last).toBe(`NO-GO — no tenant with the slug "nobody" in ${MASTER}. Next: ${BASE} list${TAIL}`);
    expect((await run(['operator-login', '--stdin', '--apply'], undefined)).last).toBe('NO-GO — operator-login takes one tenant slug. Nothing was changed.');
    o = await run(['operator-login', 'birch', '--stdin', '--apply'], `${PW}\n`);
    expect(o.last).toBe(`NO-GO — tenant 3 is provisioning, not active or suspended — no host answers for it yet: activate it first; nothing was changed. Next: ${BASE} operator-login birch --stdin${TAIL}`);
    expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect(o.sent.filter((s) => s.includes(B))).toEqual([]);
    expect(await operator(B)).toEqual(SEEDED);
    expect(await prov.operatorLogin(root, { slug: '4lsg', password: PW, apply: true, masterDb: MASTER, log })).toMatchObject({ ok: false, changed: false, tenantId: 1 });
    expect(await prov.operatorLogin(root, { slug: 'birch', password: PW, apply: true, masterDb: MASTER, log })).toMatchObject({ ok: false, changed: false, tenantId: 3 });
    // a suspended tenant is live: its operator may be let in
    await root.query(`UPDATE \`${MASTER}\`.tenants SET status = 'suspended' WHERE id = 2`);
    try {
      expect((await run(['operator-login', 'acme', '--stdin'], `${PW}\n`)).last).toMatch(/^GO — 2 change\(s\) to make/);
    } finally { await root.query(`UPDATE \`${MASTER}\`.tenants SET status = 'active' WHERE id = 2`); }
  });

  test('a users row 1 that is not the seeded operator, one without its credentials row, or one with a live AI-app connection: refused, nothing written', async () => {
    const refused = async (make, undo, want) => {
      await root.query(make.sql, make.values);
      try {
        const o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`);
        expect([want, o.last]).toEqual([want, `NO-GO — 1 thing(s) in the way; nothing was changed. Next: ${BASE} operator-login acme --stdin${TAIL}`]);
        expect(o.text).toContain(`  ✗ ${want}`);
        expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
      } finally { await root.query(undo.sql, undo.values); }
      expect(await operator(A)).toEqual(SEEDED);
    };
    const users = (set, value) => ({ sql: `UPDATE \`${A}\`.users SET ${set} = ? WHERE \`user\` = 1`, values: [value] });
    await refused(users('username', 'someone.else'), users('username', 'operator'), 'users row 1 is not the seeded operator user');
    await refused(users('roles', 'su,it'), users('roles', 'su'), 'users row 1 does not hold the role su and no other');
    await refused(users('roles', 'staff'), users('roles', 'su'), 'users row 1 does not hold the role su and no other');
    await refused(users('user_auth', 'pending'), users('user_auth', 'disabled'), 'users row 1 is neither disabled nor authorized');
    // an address a reset link could be mailed to: the seeded operator has none
    await refused(users('email', 'someone@firm.example.test'), users('email', null), 'users row 1 has an address in its email column — a reset link for the operator would be mailed there; the seeded operator has none');
    await refused(users('recovery_email', 'someone@home.example.test'), users('recovery_email', null), 'users row 1 has an address in its recovery_email column — a reset link for the operator would be mailed there; the seeded operator has none');
    for (const column of ['email', 'recovery_email']) {
      await root.query(users(column, '  ').sql, ['  ']);          // blank is no address
      try { expect((await run(['operator-login', 'acme', '--stdin'], `${PW}\n`)).last).toMatch(/^GO — 2 change\(s\) to make/); } finally { await root.query(users(column, null).sql, [null]); }
    }
    await refused({ sql: `DELETE FROM \`${A}\`.user_secrets WHERE \`user\` = 1` }, { sql: `INSERT INTO \`${A}\`.user_secrets (\`user\`) VALUES (1)` },
      'users row 1 has no credentials row — the seed step writes it: run the tenant\'s provision command again with --apply');
    await root.query('SET SESSION foreign_key_checks = 0');
    try {
      await refused(
        { sql: `INSERT INTO \`${A}\`.mcp_grants (id, user_id, mcp_client_id, redirect_uri, resource, host, jwt_version) VALUES (901, 1, 1, 'https://ai.example.test/cb', 'https://acme.platform.example.test/mcp', 'acme.platform.example.test', 1)` },
        { sql: `DELETE FROM \`${A}\`.mcp_grants WHERE id = 901` },
        'the operator holds 1 live AI-app connection(s) made under its present password — end them in the app (or change the password there, which ends them) first');
      // a connection that has ended, and one of somebody else, are in nobody's way
      await root.query(`INSERT INTO \`${A}\`.mcp_grants (id, user_id, mcp_client_id, redirect_uri, resource, host, jwt_version, revoked_at) VALUES (902, 1, 1, 'https://ai.example.test/cb', 'https://acme.platform.example.test/mcp', 'acme.platform.example.test', 1, UTC_TIMESTAMP()), (903, 0, 1, 'https://ai.example.test/cb', 'https://acme.platform.example.test/mcp', 'acme.platform.example.test', 1, NULL)`);
      try {
        expect((await run(['operator-login', 'acme', '--stdin'], `${PW}\n`)).last).toMatch(/^GO — 2 change\(s\) to make/);
      } finally { await root.query(`DELETE FROM \`${A}\`.mcp_grants WHERE id IN (902, 903)`); }
      // a live connection that acts as an AI user and that the OPERATOR approved (mcp_grants.approved_by): the app's
      // password change would end it, this verb ends nothing — so it stops, whoever the connection acts as
      const APPROVED = "the operator approved 1 live connection(s) that act as an AI user — end them in the app first: the operator signed in ends them (or changes the password there, which ends them); without the operator's sign-in, a superuser of the tenant who disables the operator on the Users page ends them too";
      await refused(
        { sql: `INSERT INTO \`${A}\`.mcp_grants (id, user_id, mcp_client_id, redirect_uri, resource, host, jwt_version, approved_by) VALUES (905, 0, 1, 'https://ai.example.test/cb', 'https://acme.platform.example.test/mcp', 'acme.platform.example.test', 1, 1)` },
        { sql: `DELETE FROM \`${A}\`.mcp_grants WHERE id = 905` }, APPROVED);
      await refused(
        { sql: `INSERT INTO \`${A}\`.mcp_grants (id, user_id, mcp_client_id, redirect_uri, resource, host, jwt_version, approved_by) VALUES (905, 0, 1, 'https://ai.example.test/cb', 'https://acme.platform.example.test/mcp', 'acme.platform.example.test', 1, 1), (908, 9, 1, 'https://ai.example.test/cb', 'https://acme.platform.example.test/mcp', 'acme.platform.example.test', 1, 1)` },
        { sql: `DELETE FROM \`${A}\`.mcp_grants WHERE id IN (905, 908)` }, APPROVED.replace('approved 1 live', 'approved 2 live'));
      // one that has ended, one somebody else approved, and one nobody approved are in nobody's way
      await root.query(`INSERT INTO \`${A}\`.mcp_grants (id, user_id, mcp_client_id, redirect_uri, resource, host, jwt_version, approved_by, revoked_at) VALUES (906, 0, 1, 'https://ai.example.test/cb', 'https://acme.platform.example.test/mcp', 'acme.platform.example.test', 1, 1, UTC_TIMESTAMP()), (907, 0, 1, 'https://ai.example.test/cb', 'https://acme.platform.example.test/mcp', 'acme.platform.example.test', 1, 0, NULL), (909, 0, 1, 'https://ai.example.test/cb', 'https://acme.platform.example.test/mcp', 'acme.platform.example.test', 1, NULL, NULL)`);
      try {
        expect((await run(['operator-login', 'acme', '--stdin'], `${PW}\n`)).last).toMatch(/^GO — 2 change\(s\) to make/);
      } finally { await root.query(`DELETE FROM \`${A}\`.mcp_grants WHERE id IN (906, 907, 909)`); }
      // a schema whose mcp_grants cannot say who approved a connection (built before the column, its migration owed):
      // not "nobody approved anything" — not known, and said. No statement of the run names the column.
      await root.query(`ALTER TABLE \`${A}\`.mcp_grants RENAME COLUMN approved_by TO approved_by_gone`);
      try {
        const o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`);
        expect(o.last).toBe(`NO-GO — 1 thing(s) in the way; nothing was changed. Next: ${BASE} operator-login acme --stdin${TAIL}`);
        expect(o.text).toContain(`  ✗ it cannot be told whether the operator approved a connection that acts as an AI user: mcp_grants in ${A} has no approved_by column — run scripts/aiUserB1Migrate.js on this tenant first`);
        expect(o.sent.filter((x) => !READ.test(x))).toEqual([]);
        expect(o.sent.filter((x) => /approved_by/.test(x))).toEqual([]);
        expect(o.sent.filter((x) => /SELECT \* FROM/.test(x))).toEqual([]);                       // and the grants were not read at all
      } finally { await root.query(`ALTER TABLE \`${A}\`.mcp_grants RENAME COLUMN approved_by_gone TO approved_by`); }
      expect(await operator(A)).toEqual(SEEDED);
      // with the column there too, no statement of a CHECK names it: it is asked for as a bound value, and the grants are read whole
      const check = await run(['operator-login', 'acme', '--stdin'], `${PW}\n`);
      expect(check.sent.filter((x) => /approved_by/.test(x))).toEqual([]);
      expect(check.sent).toContain('SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?');
      expect(check.sent).toContain(`SELECT * FROM \`${A}\`.\`mcp_grants\` WHERE revoked_at IS NULL`);
    } finally { await root.query('SET SESSION foreign_key_checks = 1'); }
    // the row is gone altogether
    await root.query(`DELETE FROM \`${A}\`.user_secrets WHERE \`user\` = 1`);
    await root.query(`UPDATE \`${A}\`.users SET \`user\` = 77 WHERE \`user\` = 1`);
    try {
      const o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`);
      expect(o.text).toContain(`  ✗ users row 1 is missing from ${A}`);
      expect(o.ok).toBe(false);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
    } finally {
      await root.query(`UPDATE \`${A}\`.users SET \`user\` = 1 WHERE \`user\` = 77`);
      await root.query(`INSERT INTO \`${A}\`.user_secrets (\`user\`) VALUES (1)`);
    }
    expect(await operator(A)).toEqual(SEEDED);
    expect(await ledgerRow(2)).toBeNull();
  });

  test('--apply while another run holds the registry lock: refused, not queued, nothing written', async () => {
    await other.query('SELECT GET_LOCK(?, 0)', [`yc_provision:${MASTER}`.slice(0, 64)]);
    try {
      const o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`);
      expect(o.last).toBe(`NO-GO — another run holds the provisioning lock of this registry — wait for it, then run again; nothing was changed. Next: ${BASE} operator-login acme --stdin${TAIL}`);
      expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
    } finally { await other.query('SELECT RELEASE_LOCK(?)', [`yc_provision:${MASTER}`.slice(0, 64)]); }
    expect(await operator(A)).toEqual(SEEDED);
    expect(await ledgerRow(2)).toBeNull();
  });

  test('--apply is one transaction: a failure after the hash is written takes the hash back; the ledger keeps the CODE, not the text', async () => {
    const o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`, {
      before: async (sql) => { if (/^UPDATE `[^`]+`\.`users` SET user_auth/.test(sql)) throw Object.assign(new Error(`refused, and the text names ${PW}`), { code: 'ER_TEST_REFUSED' }); },
    });
    expect(o.last).toBe(`NO-GO — not written (ER_TEST_REFUSED); nothing was changed. Next: ${BASE} operator-login acme --stdin${TAIL}`);
    expect(o.sent).toEqual(expect.arrayContaining(['START TRANSACTION', 'ROLLBACK']));
    expect(o.sent).not.toContain('COMMIT');
    expect(await operator(A)).toEqual(SEEDED);
    expect(await signIn('operator', PW)).toMatchObject({ status: 403 });
    expect(await ledgerRow(2)).toEqual({ status: 'failed', detail: { code: 'ER_TEST_REFUSED' } });
    // the status verb shows that row; it is a record, not a step the build waits on
    const st = await run(['status', 'acme']);
    expect(st.text).toContain('  step verify: done\n  step credentials: not started\n  step activate: not started\n  step operator_login: failed');
    expect(st.last).toBe(`GO — tenant 2 (acme) is active. Next: create the three accounts (${BASE} provision … prints them), then: ${BASE} store-credentials acme --stdin${TAIL}`);
    expect(st.sent.filter((x) => !READ.test(x))).toEqual([]);
    expect((await prov.status(root, { slug: 'acme', masterDb: MASTER })).steps.map((x) => x.name)).toEqual([...prov.STEP_NAMES, 'credentials', 'activate']);
    expect((await prov.status(root, { slug: 'birch', masterDb: MASTER })).records).toEqual([]);
  });

  test('--apply whose COMMIT fails: the outcome is said to be unknown — never "not written", never "nothing was changed"', async () => {
    const o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`, {
      before: async (sql) => { if (sql === 'COMMIT') throw Object.assign(new Error(`the wire broke, and the text names ${PW}`), { code: 'PROTOCOL_TEST_LOST' }); },
    });
    expect(o.last).toBe(`NO-GO — the COMMIT failed (PROTOCOL_TEST_LOST): it is NOT known whether the rows were written — run the CHECK to read them. Next: ${BASE} operator-login acme --stdin${TAIL}`);
    expect(o.text).not.toMatch(/not written|nothing was changed/);
    expect(o.text).not.toContain('SENTINEL');
    const led = await ledgerRow(2);
    expect(led).toEqual({ status: 'failed', detail: { code: 'COMMIT_UNKNOWN' } });
    expect(JSON.stringify(led)).not.toContain('SENTINEL');
    // (here the COMMIT never reached the engine and the code's own ROLLBACK did: the operator is as seeded)
    expect(await operator(A)).toEqual(SEEDED);
    // a failure BEFORE the transaction's last statement is still "not written"
    const early = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`, {
      before: async (sql) => { if (/^INSERT INTO user_secrets /.test(sql)) throw Object.assign(new Error('refused'), { code: 'ER_TEST_EARLY' }); },
    });
    expect(early.last).toBe(`NO-GO — not written (ER_TEST_EARLY); nothing was changed. Next: ${BASE} operator-login acme --stdin${TAIL}`);
    expect(await operator(A)).toEqual(SEEDED);
  });

  test('--apply whose read-back throws after the commit: the rows WERE written, and the line and the ledger say so', async () => {
    const o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`, {
      before: async (sql) => { if (/^SELECT u\.user, u\.user_auth, u\.roles, u\.password_version, s\.password_hash FROM users u LEFT JOIN user_secrets s/.test(sql)) throw Object.assign(new Error(`the wire broke, and the text names ${PW}`), { code: 'PROTOCOL_TEST_LOST' }); },
    });
    try {
      expect(o.last).toBe(`NO-GO — the rows WERE written and the read-back failed (PROTOCOL_TEST_LOST): the end state is not proven — run the CHECK to read them; the rows WERE written — read them. Next: ${BASE} operator-login acme --stdin${TAIL}`);
      expect(o.text).not.toMatch(/nothing was changed/i);
      expect(o.text).not.toContain('SENTINEL');
      expect(o.sent).toContain('COMMIT');
      const led = await ledgerRow(2);
      expect(led).toEqual({ status: 'failed', detail: { code: 'READ_BACK' } });
      expect(JSON.stringify(led)).not.toContain('SENTINEL');
      const now = await operator(A);
      expect(now).toMatchObject({ user_auth: 'authorized', password_version: 1 });
      expect(await bcrypt.compare(PW, now.password_hash)).toBe(true);
      expect(o.sent[o.sent.length - 1]).toMatch(/^SELECT RELEASE_LOCK/);
    } finally {
      await root.query(`UPDATE \`${A}\`.user_secrets SET password_hash = NULL WHERE \`user\` = 1`);
      await root.query(`UPDATE \`${A}\`.users SET password_version = 0, user_auth = 'disabled' WHERE \`user\` = 1`);
    }
    expect(await operator(A)).toEqual(SEEDED);
  });

  test('--apply when the operator\'s password moved between the check and the write: nothing is written over it', async () => {
    // someone else sets a password (as the app would: the hash, and password_version + 1) just as the transaction opens
    const o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`, {
      before: async (sql) => {
        if (sql !== 'START TRANSACTION') return;
        await other.query(`UPDATE \`${A}\`.user_secrets SET password_hash = 'not-a-real-hash' WHERE \`user\` = 1`);
        await other.query(`UPDATE \`${A}\`.users SET password_version = password_version + 1 WHERE \`user\` = 1`);
      },
    });
    try {
      expect(o.last).toBe(`NO-GO — not written (OPERATOR_CHANGED): the operator's password changed while this ran; nothing was changed. Next: ${BASE} operator-login acme --stdin${TAIL}`);
      expect(await operator(A)).toEqual({ ...SEEDED, password_version: 1, password_hash: 'not-a-real-hash' });
      expect(await ledgerRow(2)).toEqual({ status: 'failed', detail: { code: 'OPERATOR_CHANGED' } });
    } finally {
      await root.query(`UPDATE \`${A}\`.user_secrets SET password_hash = NULL WHERE \`user\` = 1`);
      await root.query(`UPDATE \`${A}\`.users SET password_version = 0 WHERE \`user\` = 1`);
    }
    expect(await operator(A)).toEqual(SEEDED);
  });

  test('--apply when the operator row itself changed between the check and the write (no password moved): asked again under the row lock, rolled back', async () => {
    const meanwhile = async (make, undo) => {
      let done = false;
      const o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`, {
        before: async (sql) => { if (sql === 'START TRANSACTION' && !done) { done = true; await other.query(make); } },
      });
      try {
        expect(o.last).toBe(`NO-GO — not written (OPERATOR_CHANGED); nothing was changed. Next: ${BASE} operator-login acme --stdin${TAIL}`);
        expect(o.sent).toContain('ROLLBACK');
        expect(o.sent).not.toContain('COMMIT');
        expect(await ledgerRow(2)).toEqual({ status: 'failed', detail: { code: 'OPERATOR_CHANGED' } });
      } finally { await other.query(undo); }
      expect(await operator(A)).toEqual(SEEDED);
    };
    await meanwhile(`UPDATE \`${A}\`.users SET roles = 'staff' WHERE \`user\` = 1`, `UPDATE \`${A}\`.users SET roles = 'su' WHERE \`user\` = 1`);
    await other.query('SET SESSION foreign_key_checks = 0');
    await meanwhile(
      `INSERT INTO \`${A}\`.mcp_grants (id, user_id, mcp_client_id, redirect_uri, resource, host, jwt_version) VALUES (904, 1, 1, 'https://ai.example.test/cb', 'https://acme.platform.example.test/mcp', 'acme.platform.example.test', 1)`,
      `DELETE FROM \`${A}\`.mcp_grants WHERE id = 904`);
    // … and a connection the operator approved for an AI user meanwhile
    await meanwhile(
      `INSERT INTO \`${A}\`.mcp_grants (id, user_id, mcp_client_id, redirect_uri, resource, host, jwt_version, approved_by) VALUES (910, 0, 1, 'https://ai.example.test/cb', 'https://acme.platform.example.test/mcp', 'acme.platform.example.test', 1, 1)`,
      `DELETE FROM \`${A}\`.mcp_grants WHERE id = 910`);
  });

  test('--apply proves its end state: an operator that could not sign in with the password given is a NO-GO that says the rows were written', async () => {
    const otherHash = await bcrypt.hash(PW2, 4);
    const spoiled = async (spoil) => {
      // another session changes the row after the commit and before the read-back (the sign-in route's own SELECT)
      const o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`, {
        before: async (sql) => { if (/^SELECT u\.user, u\.user_auth, u\.roles, u\.password_version, s\.password_hash FROM users u LEFT JOIN user_secrets s/.test(sql)) await other.query(spoil.sql, spoil.values); },
      });
      try {
        expect([spoil.sql, o.last]).toEqual([spoil.sql, `NO-GO — the end state is not an operator that can sign in with the password given; the rows WERE written — read them. Next: ${BASE} operator-login acme --stdin${TAIL}`]);
        expect(o.sent).toContain('COMMIT');
        expect(await ledgerRow(2)).toEqual({ status: 'failed', detail: { code: 'READ_BACK' } });
      } finally {
        await root.query(`UPDATE \`${A}\`.user_secrets SET password_hash = NULL WHERE \`user\` = 1`);
        await root.query(`UPDATE \`${A}\`.users SET password_version = 0, user_auth = 'disabled', roles = 'su' WHERE \`user\` = 1`);
      }
      expect(await operator(A)).toEqual(SEEDED);
    };
    await spoiled({ sql: `UPDATE \`${A}\`.users SET user_auth = 'disabled' WHERE \`user\` = 1` });
    await spoiled({ sql: `UPDATE \`${A}\`.user_secrets SET password_hash = ? WHERE \`user\` = 1`, values: [otherHash] });
    await spoiled({ sql: `UPDATE \`${A}\`.user_secrets SET password_hash = NULL WHERE \`user\` = 1` });
    await spoiled({ sql: `UPDATE \`${A}\`.users SET roles = 'staff' WHERE \`user\` = 1` });
    await spoiled({ sql: `UPDATE \`${A}\`.users SET password_version = password_version + 1 WHERE \`user\` = 1` });
  });

  test('--apply: the lock, the lock wait, ONE transaction; the hash is bcrypt at the staff cost and is the password\'s; the operator is enabled; nobody else is touched', async () => {
    const others = () => rows(`SELECT u.\`user\`, u.username, u.user_auth, u.roles, u.password_version, s.password_hash FROM \`${A}\`.users u LEFT JOIN \`${A}\`.user_secrets s ON s.\`user\` = u.\`user\` WHERE u.\`user\` <> 1 ORDER BY u.\`user\``);
    const before = await others();
    const o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`);
    expect(o.last).toBe(`GO — the operator of tenant 2 (acme) signs in as "operator" with the password given (written, read back, the hash compared). Next: sign in at https://acme.platform.example.test`);
    expect(lines.slice(0, -1)).toEqual([
      `operator-login — APPLY; tenant 2 (acme); registry schema ${MASTER}`,
      `  will: set the operator's password (users row 1, "operator", in ${A})`,
      '  will: enable the operator (user_auth disabled → authorized)',
      '  ✓ the operator\'s password is set and the operator is enabled',
    ]);
    expect(o.limits.filter((t) => t !== 60000)).toEqual([]);
    // the order of what was sent: the lock, the lock wait, then the first write; the three writes inside one transaction
    const at = (re) => o.sent.findIndex((s) => re.test(s));
    const firstWrite = at(/^(INSERT|UPDATE|DELETE|START|USE)\b/);
    expect(at(/^SELECT GET_LOCK\(\?, 0\)/)).toBeGreaterThanOrEqual(0);
    expect(at(/^SELECT GET_LOCK\(\?, 0\)/)).toBeLessThan(at(/^SET SESSION lock_wait_timeout = 5$/));
    expect(at(/^SET SESSION lock_wait_timeout = 5$/)).toBeLessThan(firstWrite);
    const tx = o.sent.slice(o.sent.indexOf('START TRANSACTION'), o.sent.indexOf('COMMIT') + 1);
    expect(o.sent.filter((s) => s === 'START TRANSACTION' || s === 'COMMIT' || s === 'ROLLBACK')).toEqual(['START TRANSACTION', 'COMMIT']);
    const writes = o.sent.filter((s) => /^(INSERT|UPDATE|DELETE|REPLACE)\b/.test(s) && !/^INSERT INTO `[^`]+`\.`tenant_provisioning_steps`/.test(s));
    expect(writes).toEqual([
      'INSERT INTO user_secrets (user, password_hash, reset_token, reset_expires) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE password_hash = VALUES(password_hash), reset_token = VALUES(reset_token), reset_expires = VALUES(reset_expires)',
      'UPDATE users SET password_version = password_version + 1 WHERE user = ?',
      `UPDATE \`${A}\`.\`users\` SET user_auth = ? WHERE \`user\` = ? AND username = ? AND user_auth = ?`,
    ]);
    expect(tx.filter((s) => writes.includes(s))).toEqual(writes);
    expect(tx[1]).toBe('SELECT password_version FROM users WHERE user = ? FOR UPDATE');       // the users row is locked first
    expect(o.sent.filter((s) => /^USE /.test(s))).toEqual([`USE \`${A}\``]);                  // the app's writer names no schema
    expect(o.sent.filter((s) => /^\s*(DROP|ALTER|CREATE|GRANT|REVOKE|RENAME|TRUNCATE|DELETE)\b/i.test(s))).toEqual([]);
    expect(o.sent[o.sent.length - 1]).toMatch(/^SELECT RELEASE_LOCK/);
    expect(Number((await other.query('SELECT IS_FREE_LOCK(?) AS free', [`yc_provision:${MASTER}`.slice(0, 64)]))[0][0].free)).toBe(1);
    // what is stored
    const now = await operator(A);
    expect(now).toEqual({ ...SEEDED, user_auth: 'authorized', password_version: 1, password_hash: expect.stringMatching(/^\$2[aby]\$12\$[./A-Za-z0-9]{53}$/) });
    expect(now.user_auth).toBe(prov.SEED_USERS[0].user_auth);                                 // the value the Automations user is seeded with
    expect(await bcrypt.compare(PW, now.password_hash)).toBe(true);
    expect(await bcrypt.compare(PW2, now.password_hash)).toBe(false);
    expect(await bcrypt.compare(`${PW}\n`, now.password_hash)).toBe(false);                   // the line end is not part of it
    expect(await others()).toEqual(before);
    expect(await operator(B)).toEqual(SEEDED);
    expect(await ledgerRow(2)).toEqual({ status: 'done', detail: { user: 1, enabled: true, replaced: false } });
    expect((await run(['status', 'acme'])).text).toContain('  step activate: not started\n  step operator_login: done');
  });

  test('the real sign-in route lets the operator in with that password, as a superuser — and with no other', async () => {
    const ok = await signIn('operator', PW);
    expect(ok.status).toBe(200);
    const claims = jwt.verify(ok.json.token, process.env.JWT_SECRET);
    expect(claims).toMatchObject({ sub: 1, username: 'operator', user_auth: 'authorized', aud: 'staff', roles: ['su'], pwv: 1 });
    expect(await signIn('operator', PW2)).toEqual({ status: 401, json: { error: 'Invalid credentials' } });
    expect(await signIn('operator', PW.slice(0, -1))).toEqual({ status: 401, json: { error: 'Invalid credentials' } });
    expect(await signIn('automations', PW)).toEqual({ status: 403, json: { error: 'Account not enabled for login' } });
    // as the route reads it, by its own reader
    const { personWithHash } = require('../lib/userSecrets');
    const person = await personWithHash(pool, { username: 'operator' }, ['user', 'username', 'user_type', 'user_auth', 'roles', 'password_version']);
    expect(person).toMatchObject({ user: 1, username: 'operator', user_auth: 'authorized', roles: 'su', password_version: 1 });
    expect(await bcrypt.compare(PW, person.password_hash) && person.user_auth.startsWith('authorized')).toBe(true);
  });

  test('again with the same password: GO, one change, the hash REPLACED by another of the same password; then another password, and the first stops working', async () => {
    const first = (await operator(A)).password_hash;
    let o = await run(['operator-login', 'acme', '--stdin'], `${PW}\n`);
    expect(o.last).toBe(`GO — 1 change(s) to make, nothing changed yet. Next: ${BASE} operator-login acme --stdin --apply${TAIL}`);
    expect(lines.slice(1, -1)).toEqual([`  would: set the operator's password (users row 1, "operator", in ${A}) — the password it has now is REPLACED`]);
    expect(o.sent.filter((s) => !READ.test(s))).toEqual([]);
    expect((await operator(A)).password_hash).toBe(first);
    o = await run(['operator-login', 'acme', '--stdin', '--apply'], `${PW}\n`);
    expect(o.last).toMatch(/^GO — the operator of tenant 2 \(acme\) signs in as "operator"/);
    expect(lines.slice(1, -1)).toEqual([`  will: set the operator's password (users row 1, "operator", in ${A}) — the password it has now is REPLACED`, '  ✓ the operator\'s password is set (replaced)']);
    expect(o.sent.filter((s) => /SET user_auth/.test(s))).toEqual([]);
    let now = await operator(A);
    expect(now).toMatchObject({ user_auth: 'authorized', password_version: 2 });
    expect(now.password_hash).not.toBe(first);
    expect(await bcrypt.compare(PW, now.password_hash)).toBe(true);
    expect((await signIn('operator', PW)).status).toBe(200);
    expect(await ledgerRow(2)).toEqual({ status: 'done', detail: { user: 1, enabled: false, replaced: true } });
    // another password
    o = await run(['operator-login', 'acme', '--stdin', '--apply'], PW2);                    // no line end at all is one line too
    expect(o.ok).toBe(true);
    now = await operator(A);
    expect(now.password_version).toBe(3);
    expect(await bcrypt.compare(PW2, now.password_hash)).toBe(true);
    expect((await signIn('operator', PW)).status).toBe(401);
    expect((await signIn('operator', PW2)).status).toBe(200);
  });

  test('no password, and no hash, in anything a run printed or in the ledger', async () => {
    const hash = (await operator(A)).password_hash;
    const text = everyLine.join('\n');
    expect(everyLine.length).toBeGreaterThan(40);
    for (const secret of [PW, PW2, hash, 'SENTINEL', '$2b$']) expect([secret.slice(0, 9), text.includes(secret)]).toEqual([secret.slice(0, 9), false]);
    const led = JSON.stringify(await rows(`SELECT step, status, detail FROM \`${MASTER}\`.tenant_provisioning_steps`));
    for (const secret of [PW, PW2, hash, 'SENTINEL', '$2b$']) expect([secret.slice(0, 9), led.includes(secret)]).toEqual([secret.slice(0, 9), false]);
    expect(await count(`SELECT COUNT(*) AS n FROM \`${MASTER}\`.tenant_provisioning_steps WHERE step = ?`, [prov.OPERATOR_STEP])).toBe(1);
  });
});
