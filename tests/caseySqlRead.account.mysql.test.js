// tests/caseySqlRead.account.mysql.test.js
//
// Casey v2 S6d-2 — the yc_report ACCOUNT boundary on a REAL MySQL 8.4 (own
// *_test DB; gated on YC_TEST_MYSQL_URL, skipped otherwise):
//
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_casey_account_test \
//     npx jest tests/caseySqlRead.account.mysql.test.js --runInBand
//
// Casey's sql_read runs on the report pool, whose MySQL account
// (scripts/reportGrantUserProvision.js, the live `yc_report`) holds per-column
// SELECT grants generated from lib/reportSchema/manifest — the allowlisted
// tables, minus DENIED_COLUMNS — and NOTHING else. That account is the second
// wall behind the SQL validator and Casey's rule layer: a statement that slips
// past both still cannot read a password hash, a token or a non-manifest table,
// because the ENGINE refuses it. Casey v1's assistantContinuation twin proved
// this wall (retired at S6); this twin ports the proof to v2's sql_read
// (ref/plans.md, "Casey v2 S6 follow-ups" (2)).
//
// HOW: the twin builds the manifest tables it needs from ref/database.sql,
// creates a throwaway MySQL user and grants it EXACTLY the statements
// reportGrantUserProvision.buildPlan / grantStatements produce for this DB
// (the production script's own plan builder, not a copy), points the report
// pool at that user, and then:
//   - sql_read answers an allowed read through the account (real rows);
//   - the WALL: with the validator and Casey's rules BYPASSED (a statement sent
//     straight down the account's pool), a denied column (`users.recovery_email`),
//     a non-manifest table (`app_settings`) and a write are refused by MySQL
//     itself (`SELECT command denied` / `INSERT command denied`);
//   - sql_read's own refusals still come first (the belt before the wall), and
//     a bypass that reaches the engine and is refused there is logged as a
//     failed run, not a leak;
//   - the grant set is exactly the plan: the account can see no column the
//     plan withholds (information_schema, as the account).
// Own DB: this twin drops and rebuilds the tables it uses and the user it creates.
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const mockReportPool = { pool: null };
jest.mock('../startup/dbReport', () => ({
  getConnection: (...args) => {
    if (!mockReportPool.pool) throw new Error('report pool not ready');
    return mockReportPool.pool.getConnection(...args);
  },
}));

const tools = require('../services/casey/tools');
const manifest = require('../lib/reportSchema/manifest');
const provision = require('../scripts/reportGrantUserProvision');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[caseySqlRead.account.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const RO_USER = 'yc_s6d2_report_test';
const RO_PASS = 'scratch-only-not-a-secret'; // secret-scan: allow

function ddl(table) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (start < 0) throw new Error(`${table} missing from ref/database.sql`);
  const end = lines.findIndex((l, i) => i > start && /^\) ENGINE=.*;$/.test(l));
  return lines.slice(start, end + 1).join('\n');
}

// The manifest tables this twin builds (a subset: buildPlan reports the
// absent ones as errors and skips them — asserted below) + the two walls.
// `cases` is built AND in the plan but deliberately NOT granted: the
// "manifest gained a table, grants not re-provisioned" state CLAUDE.md warns
// about — the account must refuse it even though the validator allows it.
const BUILT = ['contacts', 'users', 'report_runs', 'cases'];
const UNGRANTED = 'cases';
const NOT_IN_MANIFEST = 'app_settings';
const SECRETS = 'user_secrets';          // staff credentials: not in the manifest either
const WITHHELD = ['password_version', 'recovery_email'];

suite('sql_read — the yc_report account boundary, real engine', () => {
  let root, ro, dbName, plan;
  const q = async (sql, p) => (await root.query(sql, p))[0];
  const ctx = () => ({ db: root, auth: { type: 'jwt', userId: 6, username: 'IT', roles: ['su'] }, app: null, headers: {}, port: 0, via: 'test' });
  // reportService.execute asks for the report pool by tenant (tenancy T2): ctx.db is this suite's own pool,
  // not one lib/tenantDb handed out, so the tenant comes from the ambient — as inside a request.
  const run = (input) => require('../lib/tenant').run(require('../lib/tenant').implicit(), () => tools.runTool('sql_read', ctx(), input));
  const runs = async () => q('SELECT report_key, run_by, sql_text, row_count, status, error_text FROM report_runs ORDER BY id');
  const asAccount = async (sql) => {
    try { const [rows] = await ro.query(sql); return { ok: true, rows }; }
    catch (e) { return { ok: false, code: e.code, message: e.message }; }
  };

  beforeAll(async () => {
    dbName = TWIN.config.database;
    root = mysql.createPool({ ...TWIN.config, connectionLimit: 3, timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true, multipleStatements: false });
    root.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    for (const t of [...BUILT, NOT_IN_MANIFEST, SECRETS]) { await q(`DROP TABLE IF EXISTS \`${t}\``); await q(ddl(t)); }
    await q('ALTER TABLE report_runs MODIFY id bigint unsigned NOT NULL AUTO_INCREMENT, ADD PRIMARY KEY (id)');
    await q('ALTER TABLE contacts ADD PRIMARY KEY (contact_id)');
    await q('ALTER TABLE users ADD PRIMARY KEY (`user`)');
    await q('ALTER TABLE app_settings ADD PRIMARY KEY (`key`)');
    await q('ALTER TABLE cases ADD PRIMARY KEY (case_id)');
    for (let i = 1; i <= 3; i++) {
      await q('INSERT INTO contacts (contact_id, contact_type, contact_name, contact_fname, contact_lname, contact_kind, contact_created) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [i, 'Client', `Person ${i}`, 'Person', String(i), 'person', '2026-01-02 03:04:05']);
    }
    await q("INSERT INTO users (`user`, username, user_name, user_fname, user_lname, user_initials, user_auth, user_type, recovery_email) VALUES (6, 'it', 'IT', 'I', 'T', 'IT', 'authorized', 1, 'root@home.example.test')");
    await q("INSERT INTO user_secrets (user, password_hash, reset_token) VALUES (6, 'not-a-real-hash-never-read', 'NotARealLinkNeverRead')");
    await q("INSERT INTO app_settings (`key`, `value`, is_secret) VALUES ('internal_api_key', 'yci_not_a_real_key_000000000000', 1)"); // secret-scan: allow

    // The production plan builder against THIS schema, then its own GRANT text.
    const conn = await root.getConnection();
    try {
      const built = await provision.buildPlan(conn, dbName);
      plan = built.plan;
      // The tables this twin did not build are reported, never silently granted.
      expect(built.errors.length).toBe(manifest.ALLOWED_TABLES.size - plan.length);
      for (const e of built.errors) expect(e).toMatch(/has no columns in .* \(missing table\?\)/);
      await q(`DROP USER IF EXISTS '${RO_USER}'@'%'`);
      await q(`CREATE USER '${RO_USER}'@'%' IDENTIFIED BY '${RO_PASS}'`);
      for (const stmt of provision.grantStatements(plan.filter((p) => p.table !== UNGRANTED), dbName, `'${RO_USER}'@'%'`)) await q(stmt.replace(/;$/, ''));
    } finally { conn.release(); }
    ro = mysql.createPool({ host: TWIN.config.host, port: TWIN.config.port, user: RO_USER, password: RO_PASS, database: dbName,
      connectionLimit: 2, timezone: 'Z', supportBigNumbers: true, bigNumberStrings: true, multipleStatements: false });
    ro.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    mockReportPool.pool = ro;
  });
  afterAll(async () => {
    if (ro) await ro.end();
    if (root) { await q(`DROP USER IF EXISTS '${RO_USER}'@'%'`).catch(() => {}); await root.end(); }
  });
  beforeEach(async () => { await q('DELETE FROM report_runs'); });

  test('the plan is exactly the manifest: every built allowlisted table, minus DENIED_COLUMNS; nothing on app_settings', () => {
    expect(plan.map((p) => p.table).sort()).toEqual(['cases', 'contacts', 'users']);
    const users = plan.find((p) => p.table === 'users');
    for (const c of WITHHELD) {
      expect(users.withheld).toContain(c);
      expect(users.columns).not.toContain(c);
    }
    expect(users.columns).toEqual(expect.arrayContaining(['user', 'username', 'user_name']));
    expect(plan.some((p) => [NOT_IN_MANIFEST, SECRETS].includes(p.table))).toBe(false);
  });

  test('sql_read answers an allowed read THROUGH the account: real rows, one run row — but report_runs itself is not readable by it, so the run row is written on the app pool', async () => {
    const r = await run({ sql: 'SELECT contact_id, contact_name FROM contacts ORDER BY contact_id LIMIT 250' });
    expect(r.ok).toBe(true);
    expect(r.data.row_count).toBe(3);
    expect(r.data.rows.map((x) => x.contact_id)).toEqual([1, 2, 3]);
    await new Promise((res) => setTimeout(res, 50));
    expect((await runs()).map((x) => x.status)).toEqual(['success']);
    // the account cannot even see report_runs (not in the manifest): the audit row's table is the app pool's
    expect(await asAccount('SELECT COUNT(*) AS n FROM report_runs')).toMatchObject({ ok: false, code: 'ER_TABLEACCESS_DENIED_ERROR' });
  });

  test('THE WALL: with every validator bypassed, the ENGINE refuses a denied column, a non-manifest table and a write', async () => {
    // a denied column on an allowlisted table — column-level grant missing
    const held = await asAccount('SELECT recovery_email FROM users WHERE `user` = 6');
    expect(held).toMatchObject({ ok: false, code: 'ER_COLUMNACCESS_DENIED_ERROR' });
    expect(held.message).toMatch(/SELECT command denied .* column 'recovery_email'/);
    expect(await asAccount('SELECT password_version FROM users')).toMatchObject({ ok: false, code: 'ER_COLUMNACCESS_DENIED_ERROR' });
    // SELECT * on the same table is refused too: the star reaches the withheld columns (MySQL
    // reports a star over a column-granted table as a TABLE-level denial, 8.4.11 measured)
    const star = await asAccount('SELECT * FROM users');
    expect(star.ok).toBe(false);
    expect(['ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR']).toContain(star.code);
    // the granted columns of the same row read fine
    const ok = await asAccount('SELECT `user`, username FROM users WHERE `user` = 6');
    expect(ok).toMatchObject({ ok: true });
    expect(ok.rows).toEqual([{ user: 6, username: 'it' }]);
    // a table outside the manifest — no grant at all
    const settings = await asAccount("SELECT `value` FROM app_settings WHERE `key` = 'internal_api_key'");
    expect(settings).toMatchObject({ ok: false, code: 'ER_TABLEACCESS_DENIED_ERROR' });
    expect(settings.message).toMatch(/SELECT command denied .* table 'app_settings'/);
    const creds = await asAccount('SELECT password_hash FROM user_secrets WHERE user = 6');
    expect(creds).toMatchObject({ ok: false, code: 'ER_TABLEACCESS_DENIED_ERROR' });
    expect(creds.message).toMatch(/SELECT command denied .* table 'user_secrets'/);
    // any write, on a table it CAN read
    expect(await asAccount("UPDATE contacts SET contact_name = 'x' WHERE contact_id = 1")).toMatchObject({ ok: false, code: 'ER_TABLEACCESS_DENIED_ERROR' });
    expect(await asAccount("INSERT INTO contacts (contact_id, contact_type, contact_name, contact_kind) VALUES (9, 'Client', 'x', 'person')")).toMatchObject({ ok: false, code: 'ER_TABLEACCESS_DENIED_ERROR' });
    expect(await asAccount('DELETE FROM contacts WHERE contact_id = 1')).toMatchObject({ ok: false, code: 'ER_TABLEACCESS_DENIED_ERROR' });
    // information_schema, as the account: the withheld columns are invisible to it
    const seen = await asAccount(`SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = '${dbName}' AND TABLE_NAME = 'users' ORDER BY ORDINAL_POSITION`);
    expect(seen.ok).toBe(true);
    const cols = seen.rows.map((r) => r.c);
    for (const c of WITHHELD) expect(cols).not.toContain(c);
    expect(cols).toEqual(plan.find((p) => p.table === 'users').columns);
    expect((await asAccount(`SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${dbName}' ORDER BY 1`)).rows.map((r) => r.t)).toEqual(['contacts', 'users']);
  });

  test('the belt before the wall: sql_read refuses the same reads itself, with no engine call and no run row for a validator refusal', async () => {
    for (const sql of ['SELECT recovery_email FROM users LIMIT 1', 'SELECT password_hash FROM user_secrets LIMIT 1', 'SELECT user FROM user_secrets LIMIT 1']) {
      expect([sql, await run({ sql })]).toMatchObject([sql, { ok: false, error: { code: 'SQL_REFUSED' } }]);
    }
    const tbl = await run({ sql: 'SELECT `value` FROM app_settings LIMIT 1' });
    expect(tbl).toMatchObject({ ok: false, error: { code: 'SQL_REFUSED' } });
    const write = await run({ sql: "UPDATE contacts SET contact_name = 'x' WHERE contact_id = 1" });
    expect(write).toMatchObject({ ok: false, error: { code: 'SQL_REFUSED' } });
    await new Promise((res) => setTimeout(res, 50));
    expect(await runs()).toEqual([]);
  });

  test('a statement the validator lets through but the ACCOUNT cannot run (a manifest table the grants do not cover) is a failed run, logged as an error — not a leak', async () => {
    // `cases` is in the manifest, so the validator and Casey's rules pass this; the twin built the
    // table but withheld its grant — the engine, not a validator, says no, and the run is logged failed.
    expect(await asAccount('SELECT case_id FROM cases LIMIT 1')).toMatchObject({ ok: false, code: 'ER_TABLEACCESS_DENIED_ERROR' });
    const r = await run({ sql: 'SELECT case_id FROM cases ORDER BY case_id LIMIT 1' });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe('SQL_FAILED');
    await new Promise((res) => setTimeout(res, 50));
    const rows = await runs();
    expect(rows.map((x) => x.status)).toEqual(['error']);
    expect(String(rows[0].error_text)).toMatch(/SELECT command denied/);
  });
});
