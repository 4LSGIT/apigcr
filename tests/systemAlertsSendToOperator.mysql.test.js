// tests/systemAlertsSendToOperator.mysql.test.js
//
// Tenancy E1 on a REAL MySQL 8.4: the migration script
// (scripts/systemAlertsSentToOperatorMigrate.js) and the SQL of
// POST /admin/system-alerts/:id/send-to-operator and of the list
// (routes/admin.systemAlerts.js). A mocked database cannot show any of:
//   - that MySQL takes the two ADD COLUMN statements with ALGORITHM=INSTANT on
//     the table as ref/database.sql has it, and reads them back as the script
//     expects (place, type, NULL default, comment) — CHECK, --apply, a second
//     run, a run that RESUMES after the first column, a column of another
//     shape, and an ALTER that would wait for a lock (lock_wait_timeout);
//   - that a lagging schema answers the route's SELECT with the error the
//     route reads around (ER_BAD_FIELD_ERROR): 503 for the send, the old list
//     for the page;
//   - that the id, bound as the path's TEXT, finds the bigint row; that the
//     JSON context and the DATETIMEs come back in the types the mail is built
//     from; that the stamp writes UTC and the caller's id;
//   - that the conditional stamp is written ONCE by two sessions racing for
//     one row (the statement the route really sent, replayed on two
//     connections), and that two requests in one process send one mail.
//
// THE WORLD is tests/systemAlertsSendToOperator.routes.test.js's, three
// tenants in one process, with ONE difference: tenant 2's database is the
// real one. The platform tenant's is a stand-in holding its settings;
// emailService is a stand-in (nothing leaves the process).
//
// ITS OWN DATABASE: it drops and builds system_alerts, alert_state, users and
// admin_audit_log (from ref/database.sql), so it must not share a database
// with a twin that keeps rows in them. Changes no server global.
//
//   YC_TEN_E1_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_ten_e1_test \
//     npx jest --runTestsByPath tests/systemAlertsSendToOperator.mysql.test.js
//
// Unset, or refused by tests/helpers/twinUrl.js (port 3306, no port, a
// database not named *_test), the suite is skipped and nothing connects.
// Every wait is bounded. Only `//` comments in this file.
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read once, when lib/tenant.js loads below; this file's own process.env
for (const k of ['APP_URL', 'AUTO_EMAIL', 'IT_EMAIL', 'FIRM_EMAIL', 'MASTER_DATABASE', 'OPERATOR_NOTICES', 'ALERT_SINK']) delete process.env[k];
process.env.ENVIRONMENT = 'test';
process.env.SU_STEPUP = '0';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEN_E1_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_E1_MYSQL_URL) {
  console.warn(`[systemAlertsSendToOperator.mysql] YC_TEN_E1_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;

const mockFlat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
// The platform tenant's and the wired tenant's databases: settings only. Tenant 2's is the real pool, set in beforeAll.
function mockSettingsDb(name) {
  const db = { name, settings: {}, sql: [] };
  db.query = async (sql, params = []) => {
    const f = mockFlat(sql);
    db.sql.push(f);
    if (f.startsWith('SELECT `value` FROM app_settings WHERE `key` = ?')) return [db.settings[params[0]] != null ? [{ value: db.settings[params[0]] }] : [], []];
    if (f.startsWith('SELECT `key`, `value` FROM app_settings')) return [Object.entries(db.settings).filter(([k, v]) => v != null && params[0].includes(k)).map(([key, value]) => ({ key, value })), []];
    throw new Error(`${name}: unscripted statement: ${f.slice(0, 160)}`);
  };
  return db;
}
const mockDbs = { 1: mockSettingsDb('platform (1)'), 2: null, 3: mockSettingsDb('the firm (3)') };

jest.mock('../startup/db', () => mockDbs[3]);
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const idOf = (t) => (t && require('../lib/tenant').isTenant(t) ? t.id : null);
  return Object.freeze({
    ...real,
    getDb: (t) => (idOf(t) === 1 ? mockDbs[1] : idOf(t) === 2 ? mockDbs[2] : real.getDb(t)),
    tenantOf: (h) => (h === mockDbs[1] ? require('../lib/tenant').byId(1) : h === mockDbs[2] ? require('../lib/tenant').byId(2) : real.tenantOf(h)),
  });
});
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));
const mockSent = [];
const mockMail = { gate: null };
jest.mock('../services/emailService', () => ({
  sendEmail: jest.fn(async (db, m) => {
    if (mockMail.gate) await mockMail.gate;
    mockSent.push({ m, db });
    return {};
  }),
}));
jest.mock('express-rate-limit', () => () => (req, res, next) => next());
jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => { req.auth = JSON.parse(req.headers['x-test-auth']); next(); });

const express = require('express');
const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const platformDb = require('../lib/platformDb');
const notice = require('../lib/operatorNotice');
const M = require('../scripts/systemAlertsSentToOperatorMigrate');

const P = tenant._test({ add: { id: 1, slug: 'platform' } });
const D = tenant._test({ add: { id: 2, slug: 'birch-firm' } });
const PLAT = { email_it: 'ops@platform.example.test', email_automations: 'robot@platform.example.test' };
const [AT, BY] = ['sent_to_operator_at', 'sent_to_operator_by'];
const TABLES = ['system_alerts', 'alert_state', 'users', 'admin_audit_log'];
const settle = () => new Promise((r) => setImmediate(r));

// Every gate a test closes is opened again when the test ends, passed or failed: a request or a step left waiting
// on one would keep the server (and the lock's connection) busy and the jest process from exiting.
const gatesToOpen = [];

// One table of ref/database.sql: its CREATE, its keys and its AUTO_INCREMENT — the three places the dump keeps them.
function ddlFor(table) {
  const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
  const create = new RegExp('^CREATE TABLE `' + table + '` \\([\\s\\S]*?^\\) ENGINE=.*;$', 'm').exec(dump);   // to the end of its last line: a table COMMENT may hold a semicolon
  if (!create) throw new Error(`ref/database.sql has no table ${table}`);
  const after = (title) => {
    const at = dump.indexOf(`-- ${title} for table \`${table}\`\n`);
    if (at < 0) return null;
    const m = /^ALTER TABLE [\s\S]*?;$/m.exec(dump.slice(at));
    return m ? m[0] : null;
  };
  return [create[0], after('Indexes'), after('AUTO_INCREMENT')].filter(Boolean);
}

d('tenancy E1 on a real MySQL — the migration and the route\'s SQL', () => {
  let pool; let server; let base; let logged;
  const q = async (sql, params) => (await pool.query(sql, params))[0];
  const columns = async () => (await q(
    'SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION', ['system_alerts']));
  const names = async () => (await columns()).map((c) => c.name);
  // The script on ONE connection, as its CLI runs it.
  async function migrate(apply) {
    const conn = await pool.getConnection();
    const out = [];
    try { return { ...(await M.run(conn, { apply, say: (l) => out.push(String(l)) })), out: out.join('\n') }; } finally { conn.release(); }
  }
  // The table as it was before the migration, whatever ref/database.sql holds today.
  async function freshTables() {
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of TABLES) for (const sql of ddlFor(t)) await q(sql);
    for (const c of [BY, AT]) if ((await names()).includes(c)) await q(`ALTER TABLE system_alerts DROP COLUMN ${c}`);
  }
  let seq = 0;
  async function alertRow(over = {}) {
    seq += 1;
    const r = { source: 'app', kind: 'route_500', group_key: `route_500:GET /api/x/${seq}`, severity: 'error', title: `A request failed (${seq})`, message: 'TypeError: x is not a function', context: JSON.stringify({ route: 'GET /api/x', n: seq, nested: { a: [1, 2] } }), created_at: '2026-12-30 14:05:06', ...over };
    const res = await q('INSERT INTO system_alerts (source, kind, group_key, severity, title, message, context, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [r.source, r.kind, r.group_key, r.severity, r.title, r.message, r.context, r.created_at]);
    return { id: res.insertId, ...r };
  }
  let uid = 20;
  const SU = () => ({ type: 'jwt', userId: (uid += 1), username: 'sam.super', roles: ['staff', 'su'] });
  async function call(method, p, auth = SU()) {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-test-auth': JSON.stringify(auth) } });
    const body = await r.json();
    await settle();
    return { status: r.status, body, auth };
  }
  const send = (id, auth) => call('POST', `/admin/system-alerts/${id}/send-to-operator`, auth);
  const stampOf = async (id) => (await q(`SELECT ${AT} AS at, ${BY} AS \`by\`, TIMESTAMPDIFF(SECOND, ${AT}, UTC_TIMESTAMP()) AS age FROM system_alerts WHERE id = ?`, [id]))[0];

  beforeAll(async () => {
    const admin = await mysql.createConnection({ ...TWIN.config, database: undefined });
    try { await admin.query(`CREATE DATABASE IF NOT EXISTS \`${TWIN.config.database}\` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`); } finally { await admin.end(); }
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 8, timezone: 'Z' });
    mockDbs[2] = pool;
    await freshTables();
    mockDbs[1].settings = { ...PLAT };
    firmConfig._test({ tenant: P, resetCache: true, db: mockDbs[1] });
    await firmConfig.prime(P);
    process.env.OPERATOR_NOTICES = 'platform';
    platformDb._test({ sinkOwner: null, reset: true });
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = pool; req.tenant = D; return tenant.run(D, next); });
    app.use(require('../routes/admin.systemAlerts'));
    await new Promise((done) => { server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); }); });
  }, 60000);

  afterAll(async () => {
    for (const k of ['OPERATOR_NOTICES', 'SU_STEPUP']) delete process.env[k];
    if (server) { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
    if (pool) {
      for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      await pool.end();
    }
  }, 60000);

  beforeEach(() => {
    mockSent.length = 0; mockMail.gate = null;
    notice._test({ reset: true });
    logged = [];
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { logged.push(a.map(String).join(' ')); });
  });
  afterEach(() => { jest.restoreAllMocks(); });
  afterEach(() => { for (const open of gatesToOpen.splice(0)) open(); });   // the header of gatesToOpen

  describe('the migration script', () => {
    test('the table as ref/database.sql has it, before the migration: CHECK is a GO that writes nothing', async () => {
      await freshTables();
      const before = await names();
      expect(before[before.length - 1]).toBe('created_at');
      const r = await migrate(false);
      expect([r.ok, r.added]).toEqual([true, []]);
      expect(r.line).toMatch(/^GO — CHECK passed, nothing written\. Next: /);
      expect(r.out).toContain('Plan (2 statements):');
      expect(await names()).toEqual(before);
    });

    test('--apply: MySQL takes both statements with ALGORITHM=INSTANT; the columns read back as written, at the end, and every existing row reads NULL', async () => {
      await freshTables();
      const before = await names();
      const row = await alertRow();
      const r = await migrate(true);
      expect([r.ok, r.added]).toEqual([true, [AT, BY]]);
      expect(r.out).toContain(`✓ verified: ${AT} and ${BY} read back exactly as written`);
      const cols = await columns();
      expect(cols.map((c) => c.name)).toEqual([...before, AT, BY]);
      expect(cols.slice(-2).map((c) => [c.name, c.type, c.nullable, c.dflt, c.comment])).toEqual(M.COLUMNS.map((c) => [c.name, c.type, 'YES', null, c.comment]));
      expect(await stampOf(row.id)).toEqual({ at: null, by: null, age: null });
      expect((await q('SELECT title FROM system_alerts WHERE id = ?', [row.id]))[0].title).toBe(row.title);
      // instant: the table was not rebuilt — InnoDB counts the two row versions
      const [meta] = await q('SELECT TOTAL_ROW_VERSIONS AS v FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), \'/system_alerts\')');
      expect(Number(meta.v)).toBe(2);
    });

    test('run again, CHECK or --apply: GO, nothing to apply, nothing changed', async () => {
      const before = await columns();
      for (const apply of [false, true]) {
        const r = await migrate(apply);
        expect([r.ok, r.added, r.line]).toEqual([true, [], 'GO — the two columns are in place as expected; nothing to apply. Next: land + deploy the code.']);
      }
      expect(await columns()).toEqual(before);
    });

    test('a run that stopped after the first column RESUMES: only the second is added', async () => {
      await q(`ALTER TABLE system_alerts DROP COLUMN ${BY}`);
      const check = await migrate(false);
      expect(check.ok).toBe(true);
      expect(check.out).toContain('Plan (1 statement):');
      expect(check.out).toContain(`${AT} in place; ${BY} absent — to add`);
      const r = await migrate(true);
      expect([r.ok, r.added]).toEqual([true, [BY]]);
      expect((await names()).slice(-2)).toEqual([AT, BY]);
    });

    test.each([
      ['another type', `ALTER TABLE system_alerts MODIFY ${BY} varchar(100) DEFAULT NULL COMMENT ?`, `system_alerts.${BY} is varchar(100), expected int`],
      ['another comment', `ALTER TABLE system_alerts MODIFY ${BY} int DEFAULT NULL COMMENT 'by'`, `system_alerts.${BY} comment differs from the migration file`],
      ['NOT NULL', `ALTER TABLE system_alerts MODIFY ${BY} int NOT NULL DEFAULT 0 COMMENT ?`, `system_alerts.${BY} IS_NULLABLE NO, expected YES`],
    ])('a column that is there with %s: NO-GO, and the script alters nothing', async (_n, change, problem) => {
      await q(change, change.includes('?') ? [M.COLUMNS[1].comment] : []);
      const before = await columns();
      for (const apply of [false, true]) {
        const r = await migrate(apply);
        expect([r.ok, r.added]).toEqual([false, []]);
        expect(r.line).toMatch(/^NO-GO — a column of this migration is there with another shape or place/);
        expect(r.out).toContain(`✗ ${problem}`);
      }
      expect(await columns()).toEqual(before);
      // back to the migration's own shape for what follows
      await q(`ALTER TABLE system_alerts DROP COLUMN ${BY}`);
      expect((await migrate(true)).ok).toBe(true);
    });

    test('the two in another place (the id before the time): NO-GO', async () => {
      await q(`ALTER TABLE system_alerts MODIFY ${BY} int DEFAULT NULL COMMENT ? AFTER created_at`, [M.COLUMNS[1].comment]);
      const r = await migrate(true);
      expect(r.ok).toBe(false);
      expect(r.out).toContain(`✗ system_alerts.${AT} is not directly after created_at`);
      await q(`ALTER TABLE system_alerts DROP COLUMN ${BY}`);
      expect((await migrate(true)).ok).toBe(true);
    });

    test('an ALTER that would wait behind an open transaction gives up after lock_wait_timeout: NO-GO, nothing added — and the next run does it', async () => {
      await freshTables();
      const holder = await pool.getConnection();
      try {
        await holder.query('START TRANSACTION');
        await holder.query('SELECT COUNT(*) FROM system_alerts');          // a metadata lock the ALTER must wait for
        const started = Date.now();
        const r = await migrate(true);
        const took = Date.now() - started;
        expect([r.ok, r.added]).toEqual([false, []]);
        expect(r.line).toMatch(new RegExp(`^NO-GO — could not add ${AT} to system_alerts: ER_LOCK_WAIT_TIMEOUT `));
        expect(took).toBeGreaterThanOrEqual(4000);
        expect(took).toBeLessThan(15000);
        expect(await names()).not.toContain(AT);
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        holder.release();
      }
      const again = await migrate(true);
      expect([again.ok, again.added]).toEqual([true, [AT, BY]]);
    }, 40000);
  });

  describe('the route on the migrated table', () => {
    test('a send: the id bound as text finds the bigint row; JSON and DATETIMEs arrive as the mail needs them; the stamp is UTC now and the caller\'s id; the audit row is the firm\'s', async () => {
      const row = await alertRow();
      await q('INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count) VALUES (?, ?, ?, ?)', [row.group_key, '2026-12-29 08:00:00', '2026-12-30 14:05:06', 12]);
      const auth = SU();
      await q('INSERT INTO users (user, username, user_name) VALUES (?, ?, ?)', [auth.userId, `u${auth.userId}`, 'Sam Super']);
      const got = await send(row.id, auth);
      expect(got.status).toBe(200);
      expect(got.body.ok).toBe(true);
      expect(mockSent).toHaveLength(1);
      const m = mockSent[0].m;
      expect([m.from, m.to, m.purpose, m.sent_by]).toEqual([PLAT.email_automations, PLAT.email_it, 'later', 0]);
      expect(mockSent[0].db).toBe(mockDbs[1]);
      expect(m.subject).toBe(`[tenant 2 birch-firm] [YisraCase] Alert report: ${row.title}`);
      for (const line of [
        'From tenant 2 (birch-firm).', `Sent by: Sam Super (user ${auth.userId})`, `Alert: #${row.id}`, 'Severity: error', 'Kind: route_500', `Group: ${row.group_key}`,
        'Created: 2026-12-30 14:05:06 UTC', 'First seen: 2026-12-29 08:00:00 UTC', 'Last seen: 2026-12-30 14:05:06 UTC', 'Occurrences: 12',
      ]) expect(m.text.split('\n')).toContain(line);
      // MySQL stores a JSON object with its keys in its own order: compare the value, and that it is printed indented
      const ctx = m.text.slice(m.text.indexOf('--- context ---\n') + '--- context ---\n'.length);
      expect(JSON.parse(ctx)).toEqual(JSON.parse(row.context));
      expect(ctx).toBe(JSON.stringify(JSON.parse(ctx), null, 2));
      expect(ctx).toContain('\n  "route": "GET /api/x"');
      const st = await stampOf(row.id);
      expect(st.by).toBe(auth.userId);
      expect(st.age).toBeGreaterThanOrEqual(0);
      expect(st.age).toBeLessThan(30);
      expect(got.body.sent_to_operator_at).toBe(new Date(st.at).toISOString());
      const audit = await q('SELECT tool, user_id, status, details FROM admin_audit_log ORDER BY id DESC LIMIT 1');
      expect([audit[0].tool, audit[0].user_id, audit[0].status]).toEqual(['system_alerts', auth.userId, 'ok']);
      expect(audit[0].details).toEqual({ action: 'send_to_operator', id: String(row.id), held: false, recorded: true });
    });

    test('a second send: 409, no mail, the first stamp untouched; an id with no row: 404', async () => {
      const row = await alertRow();
      const first = SU();
      expect((await send(row.id, first)).status).toBe(200);
      const before = await stampOf(row.id);
      mockSent.length = 0;
      const again = await send(row.id);
      expect([again.status, again.body.code]).toEqual([409, 'already_sent']);
      expect(mockSent).toEqual([]);
      const after = await stampOf(row.id);
      expect([after.by, String(after.at)]).toEqual([first.userId, String(before.at)]);
      const none = await send(row.id + 100000);
      expect([none.status, none.body.code]).toEqual([404, 'not_found']);
    });

    test('two sessions racing to stamp one row: the statement the route sent, replayed on two connections, is applied ONCE', async () => {
      // what the route really sends, taken from a real request
      const seen = [];
      const real = pool.query.bind(pool);
      const spy = jest.spyOn(pool, 'query').mockImplementation((sql, params) => { seen.push([String(sql), params]); return real(sql, params); });
      const warm = await alertRow();
      expect((await send(warm.id)).status).toBe(200);
      spy.mockRestore();
      const stamps = seen.filter(([sql]) => /^\s*UPDATE system_alerts\b/.test(sql));
      expect(stamps).toHaveLength(1);
      const STAMP = stamps[0][0];
      expect(mockFlat(STAMP)).toBe(`UPDATE system_alerts SET ${AT} = UTC_TIMESTAMP(), ${BY} = ? WHERE id = ? AND ${AT} IS NULL`);

      for (let round = 0; round < 5; round += 1) {
        const row = await alertRow();
        const [a, b] = [await pool.getConnection(), await pool.getConnection()];
        try {
          // both inside a transaction, so the second waits on the first's row lock and then judges the row AS COMMITTED
          await a.query('START TRANSACTION'); await b.query('START TRANSACTION');
          const pa = a.query(STAMP, [101, String(row.id)]).then(async (r) => { await a.query('COMMIT'); return r[0].affectedRows; });
          const pb = b.query(STAMP, [202, String(row.id)]).then(async (r) => { await b.query('COMMIT'); return r[0].affectedRows; });
          const done = await Promise.all([pa, pb]);
          expect(done.slice().sort()).toEqual([0, 1]);
          expect((await stampOf(row.id)).by).toBe(done[0] === 1 ? 101 : 202);
        } finally { a.release(); b.release(); }
      }
    });

    test('two requests for one alert in one process: one mail, one stamp, the second refused while the first is in flight', async () => {
      const row = await alertRow();
      let open;
      mockMail.gate = new Promise((r) => { open = r; gatesToOpen.push(r); });
      const first = SU();
      const p1 = send(row.id, first);
      for (let i = 0; i < 400 && require('../services/emailService').sendEmail.mock.calls.filter(([, m]) => m.subject.includes(row.title)).length < 1; i += 1) await new Promise((r) => setTimeout(r, 5));
      const second = await send(row.id);
      expect([second.status, second.body.code]).toEqual([409, 'in_flight']);
      open();
      expect((await p1).status).toBe(200);
      expect(mockSent).toHaveLength(1);
      expect((await stampOf(row.id)).by).toBe(first.userId);
    });

    test('the list reads the two columns, and says the send is on offer', async () => {
      const row = await alertRow();
      const unsent = await alertRow();
      const auth = SU();
      await send(row.id, auth);
      const got = await call('GET', '/admin/system-alerts?status=all&limit=500');
      expect(got.body.rows.find((r) => r.id === unsent.id)).toMatchObject({ [AT]: null, [BY]: null });
      expect(got.status).toBe(200);
      expect(got.body.operator_send).toBe(true);
      const mine = got.body.rows.find((r) => r.id === row.id);
      expect(mine[BY]).toBe(auth.userId);
      expect(new Date(mine[AT]).toISOString()).toBe(new Date((await stampOf(row.id)).at).toISOString());
      expect(got.body.total).toBe(got.body.rows.length);
    });
  });

  // Tenancy E2: the sweep's automatic notice (lib/alerting.js _autoSendToOperator — the REAL one here, beside the
  // mocked module the route's other dependencies see) and this route read, mail and stamp under ONE named lock of the
  // database. Only the engine can show two connections meeting on it.
  describe('a hand send and the sweep\'s automatic notice at the same moment: one alert is mailed once', () => {
    const realAlerting = jest.requireActual('../lib/alerting');
    const mailsNaming = (row) => mockSent.filter(({ m }) => `${m.subject}\n${m.text}`.includes(row.title)).length;
    const mailCalls = (re) => require('../services/emailService').sendEmail.mock.calls.filter(([, m]) => re.test(m.subject)).length;
    // bounded: 400 polls of 5 ms
    const until = async (fn) => { for (let i = 0; i < 400 && !(await fn()); i += 1) await new Promise((r) => setTimeout(r, 5)); return fn(); };
    async function recent(over) {
      const row = await alertRow(over);
      await q('UPDATE system_alerts SET created_at = NOW() - INTERVAL 5 MINUTE WHERE id = ?', [row.id]);
      return row;
    }
    async function step() {
      const out = {};
      const thrown = await tenant.run(D, () => realAlerting._autoSendToOperator(pool, D, out)).then(() => null, (e) => e);
      await settle();
      return { out, thrown };
    }
    const lockFree = async () => Number((await q(`SELECT IS_FREE_LOCK(${require('../lib/alertReport').SEND_LOCK}) AS free`))[0].free);

    beforeAll(async () => {
      if (!(await names()).includes(AT)) expect((await migrate(true)).ok).toBe(true);
      await q('DROP TABLE IF EXISTS `app_settings`');
      for (const sql of ddlFor('app_settings')) await q(sql);
      await q("INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES ('alert_auto_send_to_operator', '1', 0, 1)");
    }, 60000);
    afterAll(async () => { await q('DROP TABLE IF EXISTS `app_settings`').catch(() => {}); }, 60000);
    beforeEach(async () => {
      await q('DELETE FROM system_alerts');
      require('../services/emailService').sendEmail.mockClear();
    });
    afterEach(async () => { expect(await lockFree()).toBe(1); });

    test('the hand send is at its mail: the sweep finds the lock taken and sends nothing; afterwards it sends only what the hand send did not', async () => {
      const byHand = await recent();
      const other = await recent();
      let open;
      mockMail.gate = new Promise((r) => { open = r; gatesToOpen.push(r); });
      const auth = SU();
      const hand = send(byHand.id, auth);
      expect(await until(() => mailCalls(/A request failed/) >= 1 && mailCalls(/automatic/) === 0)).toBe(true);
      expect(await lockFree()).toBe(0);
      const during = await step();
      expect(during.thrown).toBeNull();
      expect(during.out).toEqual({ operator_auto: { code: 'busy', sent: 0 } });
      expect(mailCalls(/automatic/)).toBe(0);
      open();
      expect((await hand).status).toBe(200);
      mockMail.gate = null;
      const after = await step();
      expect(after.out.operator_auto).toEqual({ code: 'sent', sent: 1, recorded: 1, waiting: 0 });
      expect([mailsNaming(byHand), mailsNaming(other), mockSent.length]).toEqual([1, 1, 2]);
      expect([(await stampOf(byHand.id)).by, (await stampOf(other.id)).by]).toEqual([auth.userId, null]);
      expect((await stampOf(other.id)).at).not.toBeNull();
    }, 30000);

    test('the sweep is at its mail: a hand send of an alert in that notice is answered 409 in flight and mails nothing; afterwards the alert reads already sent', async () => {
      const a = await recent();
      const b = await recent();
      let open;
      mockMail.gate = new Promise((r) => { open = r; gatesToOpen.push(r); });
      const sweep = step();
      expect(await until(() => mailCalls(/automatic/) >= 1)).toBe(true);
      const during = await send(a.id);
      expect([during.status, during.body]).toEqual([409, { error: 'This alert is being sent to the operator at this moment.', code: 'in_flight' }]);
      expect(mailCalls(/A request failed/)).toBe(0);
      open();
      expect((await sweep).out.operator_auto).toEqual({ code: 'sent', sent: 2, recorded: 2, waiting: 0 });
      mockMail.gate = null;
      const later = await send(a.id);
      expect([later.status, later.body.code]).toEqual([409, 'already_sent']);
      expect([mailsNaming(a), mailsNaming(b), mockSent.length]).toEqual([1, 1, 1]);
      expect([(await stampOf(a.id)).by, (await stampOf(b.id)).by]).toEqual([null, null]);
    }, 30000);

    test('started together, eight times over: whichever takes the lock, the alert is in exactly one mail and stamped once', async () => {
      const seen = [];
      for (let round = 0; round < 8; round += 1) {
        mockSent.length = 0;
        const row = await recent();
        const auth = SU();
        const [hand, sweep] = await Promise.all([send(row.id, auth), step()]);
        expect(sweep.thrown).toBeNull();
        const how = `${hand.status === 200 ? 'hand' : hand.body.code}/${sweep.out.operator_auto.code}`;
        seen.push(how);
        expect(['hand/busy', 'hand/none', 'in_flight/sent', 'already_sent/sent']).toContain(how);
        expect([round, mailsNaming(row)]).toEqual([round, 1]);
        const stamp = await stampOf(row.id);
        expect(stamp.at).not.toBeNull();
        expect(stamp.by).toBe(hand.status === 200 ? auth.userId : null);
        await q('DELETE FROM system_alerts');
      }
      expect(seen).toHaveLength(8);
    }, 60000);

    test('the lock is this database\'s own: the same name held in ANOTHER database refuses neither', async () => {
      const other = `${TWIN.config.database.replace(/_test$/, '')}_lockb_test`;
      const holder = await mysql.createConnection({ ...TWIN.config, database: undefined });
      try {
        await holder.query(`CREATE DATABASE IF NOT EXISTS \`${other}\``);
        await holder.query(`USE \`${other}\``);
        const [[got]] = await holder.query(`SELECT GET_LOCK(${require('../lib/alertReport').SEND_LOCK}, 0) AS got`);
        expect(Number(got.got)).toBe(1);
        const row = await recent();
        expect((await send(row.id)).status).toBe(200);
        const next = await recent();
        expect((await step()).out.operator_auto.code).toBe('sent');
        expect([mailsNaming(row), mailsNaming(next)]).toEqual([1, 1]);
      } finally {
        await holder.query(`DROP DATABASE IF EXISTS \`${other}\``).catch(() => {});
        await holder.end();
      }
    }, 30000);
  });

  describe('a schema that lags: the code deployed before the migration ran there', () => {
    test('the send answers 503 in a plain sentence (MySQL\'s own error for the missing column), nothing mailed; the list reads as before and offers no send; after the migration both work', async () => {
      await freshTables();
      const row = await alertRow();
      const got = await send(row.id);
      expect([got.status, got.body]).toEqual([503, { error: 'This firm\'s database has not been updated for sending alerts to the operator yet. Nothing was sent.', code: 'no_columns' }]);
      expect(mockSent).toEqual([]);
      const list = await call('GET', '/admin/system-alerts');
      expect(list.status).toBe(200);
      expect(list.body.operator_send).toBe(false);
      expect(list.body.rows.map((r) => r.id)).toEqual([row.id]);
      expect(Object.keys(list.body.rows[0])).not.toContain(AT);
      expect([list.body.total, list.body.counts.open_error, list.body.sources]).toEqual([1, 1, ['app']]);

      expect((await migrate(true)).ok).toBe(true);
      expect((await call('GET', '/admin/system-alerts')).body.operator_send).toBe(true);
      expect((await send(row.id)).status).toBe(200);
      expect(mockSent).toHaveLength(1);
    });
  });
});
