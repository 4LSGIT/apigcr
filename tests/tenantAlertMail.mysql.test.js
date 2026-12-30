// tests/tenantAlertMail.mysql.test.js
//
/**
 * Tenancy R2b on a REAL MySQL: a BLANK tenant — its schema built from the
 * schema template, holding the rows provisioning seeds and nothing else —
 * taken to the point where its failure digest is handed to an SMTP relay.
 *
 * WHAT ONLY AN ENGINE CAN SHOW
 *   - scripts/tenantAlertSweepSeed.js: its one INSERT against the real
 *     scheduled_jobs table (every NOT NULL column named, the JSON column read
 *     back, the lock), the row it writes is one the job pass's own claim
 *     predicate takes (routes/process_jobs.js CLAIMABLE, read from the source),
 *     and a tenant's own sweep row — another schedule, paused, finished, two of
 *     them — is byte for byte what it was afterwards;
 *   - the operator's path on a tenant that has nothing: the real
 *     routes/api.emailCredentials.js and routes/api.appSettings.js store an SMTP
 *     sender and the two alert settings over rows the seed wrote with
 *     is_editable 0; the sender's Test button sends;
 *   - the real lib/alerting.js, services/emailService.js, services/sendGate.js
 *     and services/adapters/email/smtp.js, run AS A TENANT THAT IS NOT THE
 *     ENVIRONMENT-WIRED ONE (no env fallback answers for it): every scanner's
 *     SQL against the template's tables, the digest handed to the transport
 *     from the sender to the recipients with the password the operator typed,
 *     the rows stamped, the heartbeat written — and each missing prerequisite
 *     failing the way ref/TENANCY_RUNBOOK.md says it does;
 *   - scripts/tenantAlertReadiness.js says NO-GO at each stage for the reason
 *     that is true, and GO only at the end; it writes nothing.
 *
 * WHAT STANDS IN. nodemailer's createTransport (the lowest seam: everything
 * above it is the real code) records what it is handed. The three auth
 * middlewares are replaced by one that says "the operator, a superuser": who
 * may call these routes is read from their source, not proven here. lib/tenantDb
 * is the real module with one seam — the second tenant's handle is this
 * suite's pool. startup/db is a stand-in that throws: nothing here may reach
 * the process's own pool (on a dev machine that is production).
 *
 * THE SEEDED ROWS are written here as services/platform/provisionTenant.js's
 * seed step writes them (seedSettings, SEED_USERS, the starter) — that step
 * needs a registry and a ledger, which tests/tenantProvisioning.mysql.test.js
 * builds; a source pin below fails when the seed's alert settings change. Then
 * one more UPDATE, the one `tenants.js operator-login` makes: the operator's
 * users row is enabled.
 *
 * ── GATED ON YC_TEN_R2B_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────
 *   YC_TEN_R2B_MYSQL_URL=mysql://root@127.0.0.1:3379/r2b_master_test \
 *     npx jest tests/tenantAlertMail.mysql.test.js --runInBand
 * The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
 * 3306, a database ending in _test). Scratch server: MySQL 8.4, root. No
 * server global is read or changed, no account is created. This twin builds a
 * whole schema: give it a prefix of its own and share it with no other twin.
 *
 * Databases, each CREATED and DROPPED by the suite, named from the URL's
 * (`<p>_master_test` → prefix `<p>`): the registry stand-in (the URL's: one
 * `tenants` table), `<p>_blank_test` (the blank tenant), `<p>_own_test`,
 * `<p>_child_test` (scheduled_jobs only) and `<p>_none_test` (no table).
 *
 * Every address, host and password is invented (*.example.test).
 * The tests run in order and share state. Mutation-checked by jest exit code.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_R2B_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_R2B_MYSQL_URL) {
  console.warn(`[tenantAlertMail.mysql] YC_TEN_R2B_MYSQL_URL refused (${TWIN.reason}) — suite skipped`);
}
const gated = TWIN.ok ? describe : describe.skip;

jest.setTimeout(180000);

const mockSent = [];
const mockCtl = { fail: null, pool: null, two: null, n: 0 };
jest.mock('nodemailer', () => ({
  createTransport: jest.fn((options) => ({
    sendMail: async (mail) => {
      mockSent.push({ options, mail });
      mockCtl.n += 1;
      if (mockCtl.fail) throw Object.assign(new Error(mockCtl.fail), { code: 'EAUTH', responseCode: 535 });
      return { messageId: `<twin-${mockCtl.n}@relay.example.test>`, response: '250 2.0.0 Ok: queued as TWIN', accepted: [].concat(mail.to), rejected: [] };
    },
  })),
}));
const mockNoPool = (name) => new Proxy({}, { get: (_t, prop) => { if (prop === 'then' || typeof prop === 'symbol') return undefined; throw new Error(`${name}.${String(prop)}: this suite never uses the process's own pool`); } });
jest.mock('../startup/db', () => mockNoPool('startup/db'));
jest.mock('../startup/dbReadonly', () => mockNoPool('startup/dbReadonly'));
jest.mock('../startup/dbReport', () => mockNoPool('startup/dbReport'));
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  return Object.freeze({
    ...real,
    getDb: (t) => (mockCtl.two && t === mockCtl.two ? mockCtl.pool : real.getDb(t)),
    tenantOf: (h) => (mockCtl.pool && h === mockCtl.pool ? mockCtl.two : real.tenantOf(h)),
  });
});
// The operator, signed in and stepped up: who may call the routes is their source's statement, not this suite's.
const mockOperator = () => ({ type: 'jwt', userId: 1, username: 'operator', user_auth: 'authorized', roles: ['su'] });
const mockAs = (req, _res, next) => { req.auth = mockOperator(); next(); };
jest.mock('../lib/auth.jwtOrApiKey', () => Object.assign((req, res, next) => mockAs(req, res, next), { logJwtApiAttempt: () => {} }));
jest.mock('../lib/auth.requireAuth', () => Object.assign(() => (req, res, next) => mockAs(req, res, next), {}));
jest.mock('../lib/auth.superuser', () => ({ ...jest.requireActual('../lib/auth.superuser'), superuserOnlyFor: () => (req, res, next) => mockAs(req, res, next) }));

gated('alert mail from a blank tenant, on a real engine', () => {
  const mysql = require('mysql2/promise');
  const express = require('express');
  const seed = require('../scripts/tenantAlertSweepSeed');
  const readiness = require('../scripts/tenantAlertReadiness');
  const ROOT = path.join(__dirname, '..');
  const SEED_SCRIPT = path.join(ROOT, 'scripts', 'tenantAlertSweepSeed.js');
  const READY_SCRIPT = path.join(ROOT, 'scripts', 'tenantAlertReadiness.js');
  // jest runs this callback even when the suite is skipped (to collect the
  // tests): nothing here may read the vetted config unless there is one.
  const CONFIG = TWIN.ok ? TWIN.config : { host: null, port: null, user: null, password: null, database: 'skipped_master_test' };
  const MASTER = CONFIG.database;
  const P = MASTER.replace(/_master_test$/, '').replace(/_test$/, '');
  const dbName = (x) => `${P}_${x}_test`;
  const BLANK = dbName('blank'); const OWN = dbName('own'); const CHILD = dbName('child'); const NONE = dbName('none');
  const ALL = [MASTER, BLANK, OWN, CHILD, NONE];
  const server = { host: CONFIG.host, port: CONFIG.port, user: CONFIG.user, password: CONFIG.password, timezone: 'Z' };
  const SENDER = 'alerts@sender.example.test';
  const TO = 'ops-one@inbox.example.test, ops-two@inbox.example.test';
  const PASSWORD = 'invented-Mailbox-pass 42';
  const APP_URL = 'https://platform.example.test';
  const savedKey = process.env.CREDENTIALS_ENCRYPTION_KEY;

  let root; let pool; let T2; let http; let base; let template;
  let tenant; let firmConfig; let alerting; let fns;
  const rows = async (sql, params) => (await root.query(sql, params))[0];
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const jobs = (schema) => rows(`SELECT * FROM \`${schema}\`.scheduled_jobs ORDER BY id`);
  const setting = async (key) => { const r = await q('SELECT `value` FROM app_settings WHERE `key` = ?', [key]); return r.length ? r[0].value : undefined; };

  /** run() of a script on a connection of its own whose default schema is the tenant's. */
  async function on(schema, fn) {
    const conn = await mysql.createConnection({ ...server, database: schema });
    const lines = [];
    try { return { ...(await fn(conn, (l) => lines.push(l))), lines }; } finally { await conn.end(); }
  }
  const seedRun = (schema, apply = false) => on(schema, (conn, say) => seed.run(conn, { apply, say }));
  const ready = (schema = BLANK, opts = {}) => on(schema, (conn, say) => readiness.run(conn, { say, masterDb: MASTER, ...opts }));
  const failed = (r) => r.checks.filter((c) => c.required && !c.ok).map((c) => c.name);

  /** A script as the tenant runner starts it: a child process, its schema and its port in the environment. */
  function child(script, schema, ...args) {
    if (!TWIN.ok || CONFIG.port === 3306) throw new Error('no child without a vetted scratch server');
    const r = childProcess.spawnSync(process.execPath, [script, ...args], {
      cwd: ROOT, encoding: 'utf8', timeout: 90000,
      // every name the script reads is given here, so its own .env load replaces none of them; no proxy is started
      env: { PATH: process.env.PATH, host: CONFIG.host, port: String(CONFIG.port), user: CONFIG.user, password: CONFIG.password, database: schema, DEV_SQL_PROXY_INSTANCE: '' },
    });
    const lines = String(r.stdout).split('\n').filter((l) => l.trim() !== '');
    return { status: r.status, last: lines[lines.length - 1] || '', text: String(r.stdout) };
  }
  async function call(method, url, body) {
    const r = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  }
  const sweep = () => fns.run_error_sweep({}, pool);
  const raise = (n, severity = 'error') => alerting.alert(pool, { source: 'app', kind: 'r2b_twin', group_key: `r2b:twin:${n}`, severity, title: `Invented failure ${n}`, message: `the twin raised number ${n}` });
  const only = (name) => template.statements.filter((s) => s.kind === 'set' || ((s.kind === 'table' || s.kind === 'alter') && s.name === name)).map((s) => s.sql);

  beforeAll(async () => {
    process.env.CREDENTIALS_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('base64');
    root = await mysql.createConnection(server);
    for (const d of ALL) await root.query(`DROP DATABASE IF EXISTS \`${d}\``);
    for (const d of ALL) await root.query(`CREATE DATABASE \`${d}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    await root.query(`CREATE TABLE \`${MASTER}\`.\`tenants\` (id int unsigned NOT NULL PRIMARY KEY, slug varchar(63) NOT NULL, db_name varchar(64) NOT NULL, status varchar(20) NOT NULL DEFAULT 'active')`);
    await root.query(`INSERT INTO \`${MASTER}\`.\`tenants\` (id, slug, db_name) VALUES (2, 'platform-twin', ?)`, [BLANK]);
    template = require('../services/platform/schemaTemplate').buildTemplate(fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8'));

    // the blank tenant: the WHOLE template, statement by statement, as the provisioning schema step sends it
    const build = await mysql.createConnection({ ...server, database: BLANK });
    try {
      for (const s of template.statements) await build.query(s.sql);
      // … and the seed step's rows (the header): users 0 and 1, the settings a tenant starts with, the starter
      await build.query("SET SESSION sql_mode = 'NO_AUTO_VALUE_ON_ZERO'");
      await build.query("INSERT INTO users (`user`, username, user_type, user_real_name, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles) VALUES (0, 'automations', 0, 'Automations', 'Automations', 'Automations', '', 'AU', 'authorized', 0, 'automation'), (1, 'operator', 1, 'Platform Operator', 'Operator', 'Platform', 'Operator', 'OP', 'disabled', 0, 'su')");
      const SEEDED = [['app_url', APP_URL, 0], ['internal_api_key', 'twin-internal-key-not-a-real-one', 1], ['internal_api_key_prev', '', 1], ['storage_provider', '', 0], ['firm_timezone', 'America/Chicago', 0],
        ['alert_recipients', '', 0], ['alert_from_email', '', 0], ['alert_critical_sms_to', '', 0], ['alert_cooldown_hours', '6', 0], ['alert_email_min_severity', 'error', 0], ['operator_access', '1', 0]];
      for (const [k, v, secret] of SEEDED) await build.query('INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, ?, ?, 0)', [k, v, secret]);
      const starter = require('../services/platform/tenantStarter');
      const send = async (sql, values) => (await build.query(sql, values))[0];
      await starter.write(send, BLANK, await starter.pending(send, BLANK));
      // tenants.js operator-login: the operator may sign in
      await build.query("UPDATE users SET user_auth = 'authorized' WHERE `user` = 1");
    } finally { await build.end(); }
    for (const d of [OWN, CHILD]) {
      const c = await mysql.createConnection({ ...server, database: d });
      try { for (const sql of only('scheduled_jobs')) await c.query(sql); } finally { await c.end(); }
    }

    pool = mysql.createPool({ ...server, database: BLANK, connectionLimit: 5 });
    pool.withTransaction = (fn, opts) => require('../lib/withTransaction').withTransaction(pool, fn, opts);
    tenant = require('../lib/tenant');
    T2 = tenant._test({ add: { id: 2, slug: 'platform-twin' } });
    mockCtl.pool = pool; mockCtl.two = T2;
    firmConfig = require('../lib/firmConfig');
    firmConfig._test({ db: pool, tenant: T2, resetCache: true });
    await firmConfig.prime(T2);
    alerting = require('../lib/alerting');
    fns = require('../lib/internal_functions');

    const app = express();
    app.use(express.json());
    // every request is the blank tenant's: its handle, and its tenant as the ambient one
    app.use((req, _res, next) => tenant.run(T2, () => { req.db = pool; req.tenant = T2; next(); }));
    app.use(require('../routes/api.emailCredentials'));
    app.use(require('../routes/api.appSettings'));
    await new Promise((r) => { http = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${http.address().port}`; r(); }); });
  });

  afterAll(async () => {
    if (savedKey === undefined) delete process.env.CREDENTIALS_ENCRYPTION_KEY; else process.env.CREDENTIALS_ENCRYPTION_KEY = savedKey;
    if (http) { if (http.closeAllConnections) http.closeAllConnections(); await new Promise((r) => http.close(r)); }
    if (pool) await pool.end().catch(() => {});
    if (!root) return;
    try { for (const d of ALL) await root.query(`DROP DATABASE IF EXISTS \`${d}\``); } finally { await root.end(); }
  });

  beforeEach(() => { mockSent.length = 0; mockCtl.fail = null; for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  // ── the blank tenant as provisioning leaves it ──────────────────────────
  test('the seed this suite wrote is the seed provisioning writes: its alert settings, by the source', () => {
    const src = fs.readFileSync(path.join(ROOT, 'services', 'platform', 'provisionTenant.js'), 'utf8');
    const block = src.slice(src.indexOf('function seedSettings(ctx)'), src.indexOf('const SEED_USERS'));
    for (const line of ["{ key: 'alert_recipients', value: ctx.request.alertRecipients }", "{ key: 'alert_from_email', value: '' }", "{ key: 'alert_critical_sms_to', value: '' }",
      "{ key: 'alert_cooldown_hours', value: '6' }", "{ key: 'alert_email_min_severity', value: 'error' }", "{ key: TIMEZONE_KEY, value: ctx.request.timezone, fixed: true }", "{ key: 'app_url', value: ctx.request.appUrl, fixed: true }"]) {
      expect(block).toContain(line);
    }
    expect((block.match(/\{ key: /g) || []).length).toBe(11);
    // … and provisioning writes NO scheduled job: the word is not in the file
    expect(src).not.toMatch(/scheduled_jobs/);
  });

  test('as provisioned, a blank tenant has no scheduled job, no sender and no way to mail: an alert is recorded and stays', async () => {
    expect(await jobs(BLANK)).toEqual([]);
    expect(await q('SELECT COUNT(*) AS n FROM email_credentials')).toEqual([{ n: 0 }]);
    const r = await ready();
    expect(r.ok).toBe(false);
    expect(failed(r)).toEqual(['the sweep is scheduled', 'the sweep is healthy', 'recipients', 'the sender is named', 'the sender can send', 'a send was accepted']);
    expect(r.line).toBe('NO-GO — tenant 2 (platform-twin) cannot deliver alert mail yet: 6 of 8 required checks fail (the sweep is scheduled; the sweep is healthy; recipients; the sender is named; the sender can send; a send was accepted). Nothing was changed.');
    await raise(1);
    const out = await sweep();
    expect(out.email_sent).toBe(false);
    expect(mockSent).toEqual([]);
    expect(await q('SELECT COUNT(*) AS n FROM system_alerts WHERE digested_at IS NULL')).toEqual([{ n: 1 }]);
    // a sweep whose digest could not go writes no heartbeat
    expect(await setting('alert_last_sweep_at')).toBeUndefined();
  });

  // ── scripts/tenantAlertSweepSeed.js ─────────────────────────────────────
  test('the seed script on the blank tenant: CHECK writes nothing, --apply writes the one row, a second run writes none', async () => {
    const check = await seedRun(BLANK);
    expect(check).toMatchObject({ ok: true, changed: 0, line: 'GO — CHECK passed, nothing written: 1 row to write (the alert sweep\'s job). Next: node scripts/tenantAlertSweepSeed.js --apply' });
    expect(check.lines.some((l) => /^ {2}would write: scheduled job "Error Alert Sweep" — recurring, \*\/15 \* \* \* \* \(UTC\), internal function run_error_sweep, max_attempts 1/.test(l))).toBe(true);
    expect(await jobs(BLANK)).toEqual([]);

    const applied = await seedRun(BLANK, true);
    const [job] = await jobs(BLANK);
    expect(applied).toMatchObject({ ok: true, changed: 1, line: `GO — applied and verified: 1 row written, scheduled job ${job.id} — the alert sweep runs at the next job pass and then every 15 minutes.` });
    expect(await jobs(BLANK)).toHaveLength(1);
    expect(job).toMatchObject({
      type: 'recurring', status: 'pending', active: 1, name: 'Error Alert Sweep', recurrence_rule: '*/15 * * * *', max_attempts: 1, backoff_seconds: 300, idempotency_key: 'run_error_sweep',
      data: { type: 'internal_function', params: {}, function_name: 'run_error_sweep' },
      attempts: 0, execution_count: 0, workflow_execution_id: null, sequence_enrollment_id: null, max_executions: null, expires_at: null,
    });
    expect(job.description).toBe(seed.JOB.description);
    // due now, in UTC — whatever zone the session that wrote it is in
    const [{ ahead }] = await rows(`SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), scheduled_time) AS ahead FROM \`${BLANK}\`.scheduled_jobs`);
    expect(Math.abs(Number(ahead))).toBeLessThan(120);

    for (const apply of [true, false]) {
      expect(await seedRun(BLANK, apply)).toMatchObject({ ok: true, changed: 0, line: `GO — nothing to do: this tenant has its alert sweep (job ${job.id}, */15 * * * *, active).` });
    }
    expect(await jobs(BLANK)).toEqual([job]);
  });

  test('the row it wrote is one the job pass takes, and one the sweep keeps out of its own scan', async () => {
    const src = fs.readFileSync(path.join(ROOT, 'routes', 'process_jobs.js'), 'utf8');
    const claimable = src.match(/const CLAIMABLE = `([^`]+)`;/);
    expect(claimable).not.toBeNull();
    // the pool's session, as the app's: the job pass compares scheduled_time with NOW() in UTC
    await q("SET time_zone = '+00:00'");
    expect(await q(`SELECT COUNT(*) AS n FROM scheduled_jobs WHERE ${claimable[1]}`)).toEqual([{ n: 1 }]);
    // lib/alerting.js reads "the sweep's own job" by its function name — the reading the script's row answers to
    const mine = fs.readFileSync(path.join(ROOT, 'lib', 'alerting.js'), 'utf8').match(/COALESCE\(JSON_UNQUOTE\(JSON_EXTRACT\(j\.data, '\$\.function_name'\)\), ''\) <> 'run_error_sweep'/);
    expect(mine).not.toBeNull();
    expect(await q(`SELECT COUNT(*) AS n FROM scheduled_jobs j WHERE NOT (${mine[0]})`)).toEqual([{ n: 1 }]);
  });

  test('the seed script as the tenant runner starts it: a child process with the schema and the port in its environment', async () => {
    const check = child(SEED_SCRIPT, CHILD);
    expect([check.status, check.last]).toEqual([0, 'GO — CHECK passed, nothing written: 1 row to write (the alert sweep\'s job). Next: node scripts/tenantAlertSweepSeed.js --apply']);
    expect(check.text).toContain(`database ${CHILD} on MySQL`);
    expect(await jobs(CHILD)).toEqual([]);
    const applied = child(SEED_SCRIPT, CHILD, '--apply');
    expect(applied.status).toBe(0);
    expect(applied.last).toMatch(/^GO — applied and verified: 1 row written, scheduled job \d+ /);
    expect(await jobs(CHILD)).toHaveLength(1);
    const again = child(SEED_SCRIPT, CHILD, '--apply');
    expect([again.status, again.last]).toEqual([0, `GO — nothing to do: this tenant has its alert sweep (job ${(await jobs(CHILD))[0].id}, */15 * * * *, active).`]);
    expect(await jobs(CHILD)).toHaveLength(1);
    // an argument it does not know is refused before anything is read
    const bad = child(SEED_SCRIPT, CHILD, '--database', BLANK);
    expect([bad.status, bad.last]).toEqual([1, 'NO-GO — pass nothing (CHECK) or --apply. Nothing was changed.']);
    // a schema with no scheduled_jobs table
    const none = child(SEED_SCRIPT, NONE, '--apply');
    expect([none.status, none.last]).toEqual([1, 'NO-GO — this schema has no `scheduled_jobs` table: a missed migration, which is the drift check\'s finding. Nothing was changed.']);
  });

  test('a tenant that has a sweep of its own keeps it exactly as it is — another schedule, paused, finished, two of them — and is told so', async () => {
    const DATA = '{"function_name": "run_error_sweep", "type": "internal_function", "params": {"dry_run": false}}';
    const put = (over = {}) => rows(`INSERT INTO \`${OWN}\`.scheduled_jobs (type, scheduled_time, status, active, name, data, recurrence_rule, max_attempts) VALUES (?, '2026-01-01 00:00:00', ?, ?, ?, ?, ?, 3)`,
      [over.type || 'recurring', over.status || 'pending', over.active === undefined ? 1 : over.active, over.name === undefined ? 'Hourly sweep (ours)' : over.name, over.data || DATA, over.rule === undefined ? '0 * * * *' : over.rule]);
    const clear = () => rows(`DELETE FROM \`${OWN}\`.scheduled_jobs`);
    const unchanged = async (run, line) => {
      const before = await jobs(OWN);
      for (const apply of [false, true]) {
        const r = await seedRun(OWN, apply);
        expect(r).toMatchObject({ ok: true, changed: 0 });
        expect(r.line).toBe(typeof line === 'function' ? line(before) : line);
      }
      expect(await jobs(OWN)).toEqual(before);
    };
    await put();                                                   // another schedule, another name, no idempotency_key
    await unchanged(null, (b) => `GO — nothing to do, nothing changed: this tenant has an alert sweep of its own, which is NOT as this script would write it (job ${b[0].id}: its schedule is 0 * * * *, not */15 * * * *). It is left exactly as it is; whether it runs is node scripts/tenantAlertReadiness.js's question.`);
    await clear(); await put({ active: 0, rule: '*/15 * * * *' });  // paused
    await unchanged(null, (b) => `GO — nothing to do, nothing changed: this tenant has an alert sweep of its own, which is NOT as this script would write it (job ${b[0].id}: it is paused (active 0)). It is left exactly as it is; whether it runs is node scripts/tenantAlertReadiness.js's question.`);
    await clear(); await put({ status: 'completed', rule: '*/15 * * * *' });   // finished
    await unchanged(null, (b) => `GO — nothing to do, nothing changed: this tenant has an alert sweep of its own, which is NOT as this script would write it (job ${b[0].id}: its status is completed). It is left exactly as it is; whether it runs is node scripts/tenantAlertReadiness.js's question.`);
    await clear(); await put({ rule: '*/15 * * * *' }); await put({ rule: '*/15 * * * *' });   // two
    await unchanged(null, (b) => `GO — nothing to do, nothing changed: this tenant has an alert sweep of its own, which is NOT as this script would write it (there are 2 of them (jobs ${b[0].id}, ${b[1].id})). It is left exactly as it is; whether it runs is node scripts/tenantAlertReadiness.js's question.`);
    await clear(); await put({ rule: '*/15 * * * *' });               // the firm's: as the script would write it, under its own name
    await unchanged(null, (b) => `GO — nothing to do: this tenant has its alert sweep (job ${b[0].id}, */15 * * * *, active).`);
  });

  test('what it does not understand it refuses, and a one-time run is not a sweep', async () => {
    await rows(`DELETE FROM \`${OWN}\`.scheduled_jobs`);
    const put = (type, name, data) => rows(`INSERT INTO \`${OWN}\`.scheduled_jobs (type, scheduled_time, status, active, name, data, recurrence_rule) VALUES (?, '2026-01-01 00:00:00', 'pending', 1, ?, ?, ?)`, [type, name, data, type === 'recurring' ? '*/15 * * * *' : null]);
    // a recurring row under the sweep's NAME whose data is something else
    await put('recurring', 'Error Alert Sweep', '{"type": "webhook", "url": "https://hook.example.test/sweep"}');
    let before = await jobs(OWN);
    for (const apply of [false, true]) {
      const r = await seedRun(OWN, apply);
      expect(r).toMatchObject({ ok: false, changed: 0 });
      expect(r.line).toBe(`NO-GO — 1 recurring job(s) name the alert sweep in a shape this script does not understand (job ${before[0].id}, above): writing a sweep beside it could mean two. Look at that row; nothing was changed.`);
    }
    expect(await jobs(OWN)).toEqual(before);
    // … and one that only mentions the function inside other data (a code step that calls it)
    await rows(`DELETE FROM \`${OWN}\`.scheduled_jobs`);
    await put('recurring', 'Nightly code', '{"type": "custom_code", "code": "return call(\'run_error_sweep\')"}');
    before = await jobs(OWN);
    expect((await seedRun(OWN, true)).line).toMatch(/^NO-GO — 1 recurring job\(s\) name the alert sweep in a shape this script does not understand/);
    expect(await jobs(OWN)).toEqual(before);
    // a ONE-TIME run of the function someone started is said and not counted: the sweep is still missing, and is written
    await rows(`DELETE FROM \`${OWN}\`.scheduled_jobs`);
    await put('one_time', 'sweep once', '{"type": "internal_function", "params": {"dry_run": true}, "function_name": "run_error_sweep"}');
    before = await jobs(OWN);
    const r = await seedRun(OWN, true);
    expect(r).toMatchObject({ ok: true, changed: 1 });
    expect(r.lines).toContain(`  = job ${before[0].id} names the sweep and is not recurring (type one_time, status pending) — a one-time run, not counted`);
    const after = await jobs(OWN);
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual(before[0]);
    expect(after[1]).toMatchObject({ type: 'recurring', name: 'Error Alert Sweep', idempotency_key: 'run_error_sweep' });
    // an unrelated job is not even read
    await rows(`DELETE FROM \`${OWN}\`.scheduled_jobs`);
    await put('recurring', 'Task digest', '{"type": "internal_function", "params": {}, "function_name": "run_task_digest"}');
    expect((await seedRun(OWN)).line).toMatch(/^GO — CHECK passed, nothing written: 1 row to write/);
  });

  // ── the operator's path, on the blank tenant's own pages ────────────────
  test('with the sweep scheduled and nothing else, the readiness check still says no — for the five reasons left', async () => {
    const r = await ready();
    expect(failed(r)).toEqual(['the sweep is healthy', 'recipients', 'the sender is named', 'the sender can send', 'a send was accepted']);
    expect(r.checks.find((c) => c.name === 'the sweep is scheduled')).toMatchObject({ ok: true });
  });

  test('the operator stores a plain SMTP sender (Admin → Channels → Senders): the route takes it on a tenant with no other row, the password is stored encrypted', async () => {
    // what the editor sends for a new SMTP sender
    const made = await call('POST', '/api/email-credentials', { email: SENDER, provider: 'smtp', from_name: 'Platform alerts', smtp_host: 'smtp.relay.example.test', smtp_port: 465, smtp_user: SENDER, smtp_pass: PASSWORD, smtp_secure: true });
    expect(made).toMatchObject({ status: 200, json: { status: 'success', alias_verification: null } });
    const [row] = await q('SELECT * FROM email_credentials');
    expect(row).toMatchObject({ id: made.json.id, email: SENDER, provider: 'smtp', smtp_host: 'smtp.relay.example.test', smtp_port: 465, smtp_user: SENDER, smtp_secure: 1, from_name: 'Platform alerts', credential_id: null, bulk_ok: 0, events_driver: null, owner_user: null });
    expect(row.smtp_pass).toMatch(/^ENCv1:/);
    expect(row.smtp_pass).not.toContain(PASSWORD);
    expect(require('../lib/credentialCrypto').decrypt(row.smtp_pass)).toBe(PASSWORD);
    // the list the page draws: the sender, without its password
    const list = await call('GET', '/api/email-credentials');
    expect(list.status).toBe(200);
    expect(list.json.email_credentials.map((s) => [s.email, s.provider, 'smtp_pass' in s])).toEqual([[SENDER, 'smtp', false]]);
    // the audit row of the save was written on the tenant's own table
    expect(await q("SELECT tool, status, user_id FROM admin_audit_log WHERE route = '/api/email-credentials'")).toEqual([{ tool: 'connections', status: 'success', user_id: 1 }]);
  });

  test('the two alert settings (YisraCase Config → Firm → routing) are written over the rows the seed made, which are is_editable 0', async () => {
    expect(await q("SELECT `key`, is_editable FROM app_settings WHERE `key` IN ('alert_recipients', 'alert_from_email') ORDER BY `key`")).toEqual([{ key: 'alert_from_email', is_editable: 0 }, { key: 'alert_recipients', is_editable: 0 }]);
    // the page reads them, blank, and may edit them
    const page = await call('GET', '/api/app-settings?home=firm');
    const shown = Object.fromEntries(page.json.settings.filter((s) => /^alert_/.test(s.key)).map((s) => [s.key, [s.value, s.exists, s.can_edit, s.section]]));
    expect(shown).toEqual({ alert_recipients: ['', true, true, 'routing'], alert_from_email: ['', true, true, 'routing'], alert_critical_sms_to: ['', true, true, 'routing'] });
    expect(await call('PUT', '/api/app-settings/alert_from_email', { value: SENDER })).toMatchObject({ status: 200, json: { status: 'success', setting: { key: 'alert_from_email', value: SENDER } } });
    expect(await call('PUT', '/api/app-settings/alert_recipients', { value: TO })).toMatchObject({ status: 200, json: { status: 'success', setting: { key: 'alert_recipients', value: TO } } });
    expect(await setting('alert_from_email')).toBe(SENDER);
    expect(await setting('alert_recipients')).toBe(TO);
    // each change left its version row
    expect(await q('SELECT setting_key, old_value, new_value, changed_by FROM app_settings_versions ORDER BY id')).toEqual([
      { setting_key: 'alert_from_email', old_value: '', new_value: SENDER, changed_by: 1 },
      { setting_key: 'alert_recipients', old_value: '', new_value: TO, changed_by: 1 },
    ]);
    // the time zone is not this page's: the seed set it, and the route says where it is changed
    expect(await call('PUT', '/api/app-settings/firm_timezone', { value: 'America/Denver' })).toMatchObject({ status: 403 });
  });

  test('the sender\'s Test button sends from it — the transport gets the password the operator typed', async () => {
    const [{ id }] = await q('SELECT id FROM email_credentials');
    const r = await call('POST', `/api/email-credentials/${id}/test`, { to: 'ops-one@inbox.example.test' });
    expect(r).toMatchObject({ status: 200, json: { status: 'success', recipient: 'ops-one@inbox.example.test' } });
    expect(mockSent).toHaveLength(1);
    expect(mockSent[0].options).toMatchObject({ host: 'smtp.relay.example.test', port: 465, secure: true, auth: { user: SENDER, pass: PASSWORD } });
    expect(mockSent[0].mail).toMatchObject({ from: `"Platform alerts" <${SENDER}>`, to: 'ops-one@inbox.example.test' });
    // a relay that refuses is this button's answer (422), and the next check's "the latest send FAILED"
    mockCtl.fail = 'Invalid login: 535 (invented)';
    expect(await call('POST', `/api/email-credentials/${id}/test`, { to: 'ops-one@inbox.example.test' })).toMatchObject({ status: 422, json: { status: 'error', message: 'Invalid login: 535 (invented)' } });
    await new Promise((r2) => setTimeout(r2, 300));   // the adapter's log row is written without being awaited
    expect(await q("SELECT COUNT(*) AS n FROM email_log WHERE message_id LIKE 'FAILED-%'")).toEqual([{ n: 1 }]);
    expect((await ready()).checks.find((c) => c.name === 'a send was accepted')).toMatchObject({ ok: false, text: 'the latest send from a***@sender.example.test FAILED — the reason is in that email_log row\'s delivery_info; press Test on the sender after fixing it' });
    mockCtl.fail = null;
    expect((await call('POST', `/api/email-credentials/${id}/test`, { to: 'ops-one@inbox.example.test' })).status).toBe(200);
    await new Promise((r2) => setTimeout(r2, 300));
    expect((await ready()).checks.find((c) => c.name === 'a send was accepted')).toMatchObject({ ok: true, text: 'the relay accepted the latest send from a***@sender.example.test (to o***@inbox.example.test)' });
  });

  // ── the digest ──────────────────────────────────────────────────────────
  test('the sweep, run as the job runs it, hands ONE digest to the relay: from the sender, to the recipients, as the tenant — and stamps the rows and the heartbeat', async () => {
    await raise(2);
    await q("INSERT INTO system_alerts (source, kind, group_key, severity, title, message) VALUES ('app', 'r2b_twin', 'r2b:twin:warn', 'warning', 'Invented warning', 'rides along')");
    const out = await sweep();
    expect(out).toMatchObject({ email_sent: true, groups_digested: 2, warnings_included: 1, sms_fallback_used: false, dry_run: false });
    // every scan ran against the template's tables: none is null (null = its SQL failed)
    expect(Object.entries(out.scanned).filter(([, v]) => v === null)).toEqual([]);
    expect(Object.keys(out.scanned).sort()).toEqual(['campaign', 'email_ingest', 'hook', 'oauth', 'phone_ingest', 'scheduled_job', 'sequence', 'start_latency', 'stuck_enrollments', 'stuck_executions', 'workflow']);
    expect(mockSent).toHaveLength(1);
    const { options, mail } = mockSent[0];
    expect(options).toMatchObject({ host: 'smtp.relay.example.test', port: 465, secure: true, auth: { user: SENDER, pass: PASSWORD } });
    expect(mail.from).toBe(`"Platform alerts" <${SENDER}>`);
    expect(mail.to).toBe(TO);
    expect(mail.subject).toBe('[YisraCase] 3 failure(s) across 1 source(s)');
    expect(mail.html).toContain('r2b:twin:1');
    expect(mail.html).toContain('r2b:twin:2');
    expect(mail.html).toContain('Invented failure 2');
    expect(mail.html).toContain('Warnings (piggybacked)');
    expect(mail.html).not.toMatch(/4lsg/i);
    // rows and groups stamped, the heartbeat written
    expect(await q('SELECT COUNT(*) AS n FROM system_alerts WHERE digested_at IS NULL')).toEqual([{ n: 0 }]);
    expect(await q('SELECT COUNT(*) AS n FROM alert_state WHERE last_alerted_at IS NOT NULL')).toEqual([{ n: 3 }]);
    expect(Math.abs(Date.now() - Date.parse(await setting('alert_last_sweep_at')))).toBeLessThan(60000);
    // … and the mail's own record on the tenant's email_log: an automation's send, purpose alert never held
    await new Promise((r2) => setTimeout(r2, 300));
    const [log] = await q("SELECT from_email, to_email, sent_by, message_id FROM email_log WHERE subject LIKE '[YisraCase] 3 failure%'");
    expect(log).toMatchObject({ from_email: SENDER, to_email: TO, sent_by: 0 });
    expect(await q("SELECT COUNT(*) AS n FROM scheduled_jobs WHERE name LIKE 'held%'")).toEqual([{ n: 0 }]);
  });

  test('the Acknowledge / Resolve buttons are minted for the enabled operator and point at the tenant\'s own address', async () => {
    await raise(3);
    await sweep();
    expect(mockSent).toHaveLength(1);
    const links = [...mockSent[0].mail.html.matchAll(/href="([^"]+)"[^>]*>(Acknowledge|Resolve)</g)].map((m) => [m[2], m[1]]);
    expect(links.map((l) => l[0])).toEqual(['Acknowledge', 'Resolve']);
    for (const [, href] of links) expect(href.startsWith(`${APP_URL}/c/`)).toBe(true);
    expect(await q('SELECT minted_by, mint_source FROM cta_links')).toEqual(expect.arrayContaining([{ minted_by: 1, mint_source: 'su' }]));
    // with the operator disabled again the mail still goes — without buttons
    await q("UPDATE users SET user_auth = 'disabled' WHERE `user` = 1");
    mockSent.length = 0;
    await raise(4);
    expect((await sweep()).email_sent).toBe(true);
    expect(mockSent[0].mail.html).not.toMatch(/>Acknowledge</);
    expect((await ready()).checks.find((c) => c.name === 'buttons')).toMatchObject({ ok: true, required: false, text: 'no enabled superuser — the mail goes without Acknowledge / Resolve buttons' });
    await q("UPDATE users SET user_auth = 'authorized' WHERE `user` = 1");
  });

  test('a critical alert does not wait for the sweep: it is mailed at once from the same sender', async () => {
    await raise(5, 'critical');
    expect(mockSent).toHaveLength(1);
    expect(mockSent[0].mail).toMatchObject({ from: `"Platform alerts" <${SENDER}>`, to: TO, subject: '[YisraCase] CRITICAL: Invented failure 5' });
    expect(await q("SELECT COUNT(*) AS n FROM system_alerts WHERE group_key = 'r2b:twin:5' AND digested_at IS NOT NULL")).toEqual([{ n: 1 }]);
  });

  test('the readiness check now says GO — as a function and as the command — and has written nothing', async () => {
    const before = await rows(`SELECT table_name AS t, update_time AS u FROM information_schema.tables WHERE table_schema = ?`, [BLANK]);
    const counts = async () => { const out = {}; for (const t of readiness.TABLES) out[t] = Number((await q(`SELECT COUNT(*) AS n FROM \`${t}\``))[0].n); return out; };
    const had = await counts();
    const r = await ready();
    expect(failed(r)).toEqual([]);
    expect(r).toMatchObject({ ok: true, line: 'GO — tenant 2 (platform-twin) can deliver alert mail: 8 of 8 required checks hold. Nothing was changed.' });
    // what it printed: no whole address, no password, nothing of the stored ciphertext
    const text = r.lines.join('\n');
    expect(text).toContain('a***@sender.example.test');
    expect(text).toContain('o***@inbox.example.test, o***@inbox.example.test');
    for (const secret of [SENDER, 'ops-one@', 'ops-two@', PASSWORD, 'ENCv1:']) expect(text).not.toContain(secret);
    expect(r.checks.filter((c) => !c.required).map((c) => c.name)).toEqual(['links', 'buttons', 'SMS fallback', 'waiting']);
    expect(r.lines).toEqual(expect.arrayContaining(['  note — buttons: 1 enabled superuser(s) — Acknowledge / Resolve buttons can be minted', '  note — waiting: no error or critical alert is waiting to be mailed', '  note — links: app_url is set — the mail links to the run and its buttons have a host']));
    const cmd = child(READY_SCRIPT, 'ignored_by_the_argument', '--database', BLANK, '--master', MASTER);
    expect([cmd.status, cmd.last]).toEqual([0, 'GO — tenant 2 (platform-twin) can deliver alert mail: 8 of 8 required checks hold. Nothing was changed.']);
    for (const secret of [SENDER, PASSWORD, 'ENCv1:']) expect(cmd.text).not.toContain(secret);
    // it has no --apply, and a registry it cannot read only changes the name it gives the tenant
    expect(child(READY_SCRIPT, BLANK, '--apply').status).toBe(1);
    const noRegistry = child(READY_SCRIPT, BLANK, '--master', dbName('absent'));
    expect([noRegistry.status, noRegistry.last]).toEqual([0, `GO — the tenant of schema ${BLANK} can deliver alert mail: 8 of 8 required checks hold. Nothing was changed.`]);
    expect(await counts()).toEqual(had);
    expect(before.length).toBeGreaterThan(100);
  });

  // ── each prerequisite, taken away ───────────────────────────────────────
  test('taken away one at a time, each prerequisite fails the way the runbook says — and the readiness check names it', async () => {
    const put = (k, v) => q('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [v, k]);
    const digestFails = async (n, name) => {
      mockSent.length = 0;
      await q('UPDATE alert_state SET last_alerted_at = NULL');
      await raise(n);
      const beat = await setting('alert_last_sweep_at');
      await new Promise((r2) => setTimeout(r2, 5));
      const out = await sweep();
      expect([name, out.email_sent]).toEqual([name, false]);
      expect([name, await setting('alert_last_sweep_at')]).toEqual([name, beat]);          // no heartbeat for a digest that did not go
      expect([name, (await q('SELECT COUNT(*) AS n FROM system_alerts WHERE group_key = ? AND digested_at IS NULL', [`r2b:twin:${n}`]))[0].n]).toEqual([name, 1]);
      return out;
    };
    // no recipients
    await put('alert_recipients', '');
    await digestFails(10, 'recipients');
    expect(mockSent).toEqual([]);
    const waiting = await ready();
    expect(failed(waiting)).toEqual(['recipients']);
    expect(waiting.lines.filter((l) => /^ {2}note — waiting: 1 error\/critical alert\(s\) not mailed yet, the oldest from 20\d\d-/.test(l))).toHaveLength(1);
    await put('alert_recipients', TO);

    // no sender named: this tenant is not the wired one, so the environment's AUTO_EMAIL does not answer for it
    process.env.AUTO_EMAIL = 'env-fallback@wired.example.test';
    try {
      await put('alert_from_email', '');
      await digestFails(11, 'sender named');
      expect(mockSent).toEqual([]);
      expect(failed(await ready())).toEqual(['the sender is named', 'the sender can send', 'a send was accepted']);
    } finally { delete process.env.AUTO_EMAIL; }
    // … but its own email_automations row does
    await q("INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES ('email_automations', ?, 0, 1)", [SENDER]);
    await firmConfig.prime(T2);
    await q('UPDATE alert_state SET last_alerted_at = NULL');
    expect((await sweep()).email_sent).toBe(true);
    expect(mockSent[0].mail.from).toBe(`"Platform alerts" <${SENDER}>`);
    expect((await ready()).checks.find((c) => c.name === 'the sender is named')).toMatchObject({ ok: true, text: 'a***@sender.example.test (setting email_automations)' });
    await q("DELETE FROM app_settings WHERE `key` = 'email_automations'");
    await firmConfig.prime(T2);

    // a sender named that no row stores
    await put('alert_from_email', 'nobody@sender.example.test');
    await digestFails(12, 'no sender row');
    expect(mockSent).toEqual([]);
    const noRow = await ready();
    expect(failed(noRow)).toEqual(['the sender can send', 'a send was accepted']);
    expect(noRow.checks.find((c) => c.name === 'the sender can send').text).toBe('no sender is stored under n***@sender.example.test (Admin → Channels → Senders) — a send fails with "No credentials found for sender"');
    await put('alert_from_email', SENDER);

    // the relay refuses the login
    mockCtl.fail = 'Invalid login: 535 (invented)';
    await digestFails(13, 'relay');
    expect(mockSent).toHaveLength(1);
    mockCtl.fail = null;
    await new Promise((r2) => setTimeout(r2, 300));
    expect(failed(await ready())).toEqual(['a send was accepted']);

    // no time zone: the digest of a tenant that is not the wired one is HELD, not sent on a guess
    await put('firm_timezone', '');
    await firmConfig.prime(T2);
    const held = await digestFails(14, 'zone');
    expect(held.digest_held_reason).toBe('FIRM_TZ_UNSET');
    expect(mockSent).toEqual([]);
    expect(failed(await ready())).toEqual(['a send was accepted', 'the time zone']);
    await put('firm_timezone', 'America/Chicago');
    await firmConfig.prime(T2);

    // all back: the waiting rows go in one digest, and the check is GO again
    await q('UPDATE alert_state SET last_alerted_at = NULL');
    mockSent.length = 0;
    const out = await sweep();
    expect(out.email_sent).toBe(true);
    expect(mockSent).toHaveLength(1);
    expect(await q('SELECT COUNT(*) AS n FROM system_alerts WHERE digested_at IS NULL')).toEqual([{ n: 0 }]);
    await new Promise((r2) => setTimeout(r2, 300));
    expect((await ready()).ok).toBe(true);
  });

  test('the sweep\'s job, paused or overdue or doubled, and a stale heartbeat, are each a NO-GO', async () => {
    const one = async (change, undo, names, textOf) => {
      await q(change);
      const r = await ready();
      expect([change, failed(r)]).toEqual([change, names]);
      if (textOf) expect(r.checks.find((c) => c.name === names[0]).text).toMatch(textOf);
      await q(undo);
    };
    await q("SET time_zone = '+00:00'");
    await q('UPDATE scheduled_jobs SET scheduled_time = UTC_TIMESTAMP() + INTERVAL 5 MINUTE WHERE idempotency_key = \'run_error_sweep\'');
    expect((await ready()).ok).toBe(true);
    const KEY = "idempotency_key = 'run_error_sweep'";
    await one(`UPDATE scheduled_jobs SET active = 0 WHERE ${KEY}`, `UPDATE scheduled_jobs SET active = 1 WHERE ${KEY}`, ['the sweep is scheduled'], /^job \d+ is paused — it does not run$/);
    await one(`UPDATE scheduled_jobs SET status = 'failed' WHERE ${KEY}`, `UPDATE scheduled_jobs SET status = 'pending' WHERE ${KEY}`, ['the sweep is scheduled'], /^job \d+ is status failed — it does not run$/);
    await one(`UPDATE scheduled_jobs SET scheduled_time = UTC_TIMESTAMP() - INTERVAL 61 MINUTE WHERE ${KEY}`, `UPDATE scheduled_jobs SET scheduled_time = UTC_TIMESTAMP() - INTERVAL 59 MINUTE WHERE ${KEY}`, ['the sweep is scheduled'], /^job \d+ has been due for 61 minutes and nothing ran it/);
    expect((await ready()).ok).toBe(true);                         // 59 minutes: still inside the hour
    await one("INSERT INTO scheduled_jobs (type, scheduled_time, status, active, name, data, recurrence_rule) VALUES ('recurring', UTC_TIMESTAMP(), 'pending', 1, 'a second sweep', '{\"type\": \"internal_function\", \"function_name\": \"run_error_sweep\"}', '0 * * * *')",
      "DELETE FROM scheduled_jobs WHERE name = 'a second sweep'", ['the sweep is scheduled'], /^2 recurring jobs run run_error_sweep/);
    const beat = await setting('alert_last_sweep_at');
    const at = (min) => new Date(Date.now() - min * 60000).toISOString();
    await q('UPDATE app_settings SET `value` = ? WHERE `key` = \'alert_last_sweep_at\'', [at(46)]);
    const stale = await ready();
    expect(failed(stale)).toEqual(['the sweep is healthy']);
    expect(stale.checks.find((c) => c.name === 'the sweep is healthy').text).toMatch(/^the last clean sweep was 46 minutes ago \(more than 45\)/);
    await q('UPDATE app_settings SET `value` = ? WHERE `key` = \'alert_last_sweep_at\'', [at(44)]);
    expect((await ready()).ok).toBe(true);
    await q('UPDATE app_settings SET `value` = ? WHERE `key` = \'alert_last_sweep_at\'', [beat]);
    // a schema without the tables is answered at once
    const none = await ready(NONE);
    expect(none.ok).toBe(false);
    expect(none.line).toBe(`NO-GO — the tenant of schema ${NONE} cannot deliver alert mail: its schema lacks a table the alert path reads (above) — a missed migration. Nothing else was read.`);
  });
});
