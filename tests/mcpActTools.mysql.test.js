// tests/mcpActTools.mysql.test.js
//
/**
 * MCP OAuth P1d on REAL MySQL — what a `read` connection may DO
 * (services/mcp/actTools.js through services/mcp/grantTools.js callFor;
 * services/taskService.js; services/itAlert.js; scripts/tasksMcpGrantColumn.js).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_p1d_test npx jest --runTestsByPath tests/mcpActTools.mysql.test.js --runInBand
 * A scratch server only (tests/helpers/twinUrl.js: an explicit port that is
 * not 3306, a *_test database). This suite DROPS and recreates tasks, log,
 * scheduled_jobs, app_settings, mail_messages, events, users,
 * email_credentials, mailboxes, mcp_grants, mcp_call_log, admin_audit_log
 * (production DDL from ref/database.sql, without triggers; tasks starts
 * WITHOUT task_mcp_grant_id — the pre-P1d schema), contacts and cases. It
 * changes no server global and makes no account. Give it a database of its
 * own: it shares table names with tests/keyTasks.mysql.test.js.
 *
 * WHAT IS LOCKED
 *   - DEPLOY ORDER both ways: on the pre-P1d schema every task tool answers
 *     NOT_SET_UP and no task row exists, while the app's own createTask works.
 *   - The migration's run(): CHECK writes nothing; --apply adds the column
 *     and the index; again → nothing to do; another shape is a NO-GO.
 *   - Create: the owned row (from = the person, source mcp_grant:<id>,
 *     task_mcp_grant_id), its log line, the assignee predicate.
 *   - Ownership: the column of a grant of THAT PERSON, ended or not; a task
 *     whose task_source alone says mcp_grant:… (the staff route can write
 *     that) is nobody's; another person's is NOT_FOUND on every verb and
 *     unchanged. No staff route sets or changes the column.
 *   - Budgets, counted in mcp_call_log under the lock: the limit, ageing,
 *     per person across their connections, and two calls at once at the
 *     limit → exactly one.
 *   - alert_it: where it goes and what it says; critical refused; the audit
 *     row; held is not sent.
 *   - email_send: offered only when set up; each recipient class on the
 *     engine's own types; the address shape; the last line; held vs sent;
 *     nothing of a body in the call log.
 * emailService.sendEmail is a mock: nothing is ever sent. Addresses are
 * example.test only.
 */
'use strict';

jest.setTimeout(60000);
process.env.JWT_SECRET = 'mcp-p1d-twin-made-up';   // secret-scan: allow — a made-up test value

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({ ok: true })) }));
// The firm's own values, as settings would hold them: cfg() answers from this table, everything else is the real module.
const mockCfg = { email_it: 'it-desk@example.test', email_automations: 'robot@example.test', email_domains: 'example.test, firm.example.test' };
jest.mock('../lib/firmConfig', () => {
  const real = jest.requireActual('../lib/firmConfig');
  return { ...real, cfg: (k) => (k in mockCfg ? mockCfg[k] : real.cfg(k)) };
});

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const express = require('express');
const jwt = require('jsonwebtoken');
const emailService = require('../services/emailService');
const script = require('../scripts/tasksMcpGrantColumn');
const taskService = require('../services/taskService');
const G = require('../services/mcp/grantTools');
const A = require('../services/mcp/actTools');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mcpActTools.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

/** CREATE + index/auto-increment ALTER blocks for `tables`, line-based (COMMENTs carry ';'). No triggers, no foreign keys. */
function schemaFor(tables) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i].match(/^CREATE TABLE `([^`]+)` \($/);
    const a = lines[i].match(/^ALTER TABLE `([^`]+)`$/);
    if ((c && tables.includes(c[1])) || (a && tables.includes(a[1]))) {
      const buf = [];
      for (; i < lines.length; i++) { buf.push(lines[i]); if (c ? /^\) ENGINE=.*;$/.test(lines[i]) : /;$/.test(lines[i])) break; }
      const s = buf.join('\n');
      if (!/ADD CONSTRAINT/.test(s)) out.push(s);
    }
  }
  return out;
}

d('P1d: tasks, the IT alert and email for a read connection, on real MySQL', () => {
  let pool; let server; let base;
  // Every wait here is bounded: were a connection ever kept, the pool would run dry and an unbounded query
  // would hang the run where it should fail.
  const bounded = (p, ms, what) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`${what} got no answer in ${ms} ms — is the pool out of connections?`)), ms).unref(); })]);
  const q = async (sql, p) => (await bounded(pool.query(sql, p), 15000, 'a query'))[0];
  const poolDry = () => pool.pool._allConnections.length >= POOL_SIZE && pool.pool._freeConnections.length === 0;
  const flush = (ms = 150) => new Promise((r) => setTimeout(r, ms));
  const PROD = ['tasks', 'log', 'scheduled_jobs', 'app_settings', 'mail_messages', 'events', 'users', 'email_credentials', 'mailboxes', 'mcp_grants', 'mcp_call_log', 'admin_audit_log'];
  const GRANT = {};   // name → mcp_grants.id
  const POOL_SIZE = 10;

  /** The context routes/mcp.js grantCtx builds, for person `userId` on connection `grantId`. */
  const ctxOf = (userId, grantId, username = `user${userId}`) => ({
    db: pool, auth: { type: 'jwt', userId, username, mcpGrant: { id: grantId, clientId: 3, levels: ['read'] } },
    ip: '198.51.100.9', userAgent: 'jest', headers: {}, connection: { clientName: 'Example AI' },
  });
  const call = (c, name, args) => bounded(G.callFor(c.auth, c, name, args), 20000, `the ${name} call`);
  const textOf = (r) => r.content[0].text;
  const dataOf = (r) => { const t = textOf(r); return JSON.parse(t.slice(t.indexOf('{'))); };
  const lastCall = async () => (await q('SELECT * FROM mcp_call_log ORDER BY id DESC LIMIT 1'))[0];
  const taskRow = async (id) => (await q('SELECT * FROM tasks WHERE task_id = ?', [id]))[0];
  const taskLog = async (id) => (await q(
    "SELECT log_by, log_data FROM log WHERE log_type = 'task' AND JSON_UNQUOTE(JSON_EXTRACT(log_data, '$.task_id')) = ? ORDER BY log_id",
    [String(id)])).map((r) => ({ by: r.log_by, ...JSON.parse(r.log_data) }));
  const lines = () => { const out = []; return { out, log: (s) => out.push(String(s)) }; };
  const goLine = (out) => out.map((l) => l.trim()).filter((l) => /^(GO|NO-GO)\b/.test(l));
  /** `n` closed rows of `tool` for a person, `minutesAgo` old — what the budget counts. */
  const logged = async (userId, grantId, tool, n, { outcome = 'ok', minutesAgo = 1, args = '{}', error = null } = {}) => {
    for (let i = 0; i < n; i++) {
      await q(`INSERT INTO mcp_call_log (grant_id, user_id, mcp_client_id, tool, args, outcome, error, created_at) VALUES (?, ?, 3, ?, ?, ?, ?, NOW() - INTERVAL ? MINUTE)`, [grantId, userId, tool, args, outcome, error, minutesAgo]);
    }
  };
  const me = () => ctxOf(7, GRANT.dana1, 'dana');
  const create = (c, over = {}) => call(c, 'task_create', { to: 9, title: 'Call the trustee', ...over });
  const ASSIGN_LIMIT = 'RATE_LIMIT: 20 tasks created or handed to someone per person per rolling hour, across all of their AI connections. Nothing was done. Fold what is left into one, or wait.';
  const WRITE_LIMIT = 'RATE_LIMIT: 60 task changes per person per rolling hour, across all of their AI connections. Nothing was done. Fold what is left into one, or wait.';

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: POOL_SIZE, timezone: 'Z' });   // production's pool size: a budget must not be able to take it all
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of [...PROD, 'contacts', 'cases']) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    for (const s of schemaFor(PROD)) await q(s);
    // ref/database.sql is the LIVE schema: once P1d's migration has run there it carries the column. Take it
    // back off, so the suite always starts PRE-P1d and the script's first run is a real apply.
    if ((await q("SHOW COLUMNS FROM tasks LIKE 'task_mcp_grant_id'")).length) {
      await q('ALTER TABLE tasks DROP INDEX idx_tasks_mcp_grant, DROP COLUMN task_mcp_grant_id');
    }
    expect(await q("SHOW COLUMNS FROM tasks LIKE 'task_mcp_grant_id'")).toHaveLength(0);
    expect(await q("SHOW COLUMNS FROM tasks LIKE 'task_session_key_id'")).toHaveLength(1);
    await q('CREATE TABLE contacts (contact_id int PRIMARY KEY, contact_name varchar(255)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci');
    await q('CREATE TABLE cases (case_id varchar(20) PRIMARY KEY, case_number varchar(50), case_number_full varchar(50)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci');
    await q("INSERT INTO contacts VALUES (9001, 'Test Client')");
    // users as production types them: `user` and `user_type` tinyint, user_auth text that STARTS with authorized when live
    await q(`INSERT INTO users (user, user_name, username, user_fname, user_lname, user_initials, user_type, user_auth, roles, email, ringcentral) VALUES
      (0, 'Automation', 'automations', 'Auto', 'Mation', 'AU', 0, 'authorized', 'automation', 'automation@other.example.test', 0),
      (6, 'Root', 'root.person', 'Root', 'Person', 'RP', 1, 'authorized', 'su,staff', 'root@example.test', 0),
      (7, 'Dana', 'dana', 'Dana', 'Example', 'DE', 1, 'authorized', 'staff', 'Dana@Example.test', 0),
      (9, 'Fred', 'fred', 'Fred', 'Example', 'FE', 1, 'authorized - 2fa', 'staff', 'fred@personal.example.test', 0),
      (3, 'Ex Employee', 'ex', 'Ex', 'Employee', 'EE', 1, 'disabled', 'staff', 'ex@other.example.test', 0),
      (4, 'Not Yet', 'pending', 'Not', 'Yet', 'NY', 1, 'unauthorized', 'staff', 'pending@other.example.test', 0),
      (20, 'Kiosk', 'kiosk', 'Ki', 'Osk', 'KI', 0, 'authorized', '', 'kiosk@other.example.test', 0)`);
    const grant = async (name, userId, revoked = false) => {
      const r = await q(`INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version, revoked_at, revoked_reason)
        VALUES (?, 3, 'https://ai.example.test/callback', 'https://app.example.test/mcp', 'app.example.test', 1, ?, ?)`, [userId, revoked ? new Date() : null, revoked ? 'user' : null]);
      GRANT[name] = r.insertId;
    };
    await grant('filler', 6); await grant('dana1', 7); await grant('dana2', 7); await grant('danaEnded', 7, true); await grant('root', 6);

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = pool; next(); });
    app.use(require('../routes/api.tasks'));
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    if (server) await new Promise((r) => server.close(r));
    if (pool) { await flush(300); await bounded(pool.end(), 5000, 'closing the pool').catch(() => {}); }
  });
  beforeEach(async () => {
    await flush(60);   // a task's own notices run a tick after it is made
    for (let i = 0; i < 20 && poolDry(); i++) await flush(50);
    if (poolDry()) throw new Error('the pool has no free connection: an earlier call kept one');
    emailService.sendEmail.mockReset();
    emailService.sendEmail.mockImplementation(async () => ({ ok: true }));
    await q('DELETE FROM mcp_call_log');
    await q('DELETE FROM admin_audit_log');
    await q("DELETE FROM app_settings WHERE `key` LIKE 'mcp_email%' OR `key` = 'alert_from_email'");
    await q('DELETE FROM email_credentials');
    await q('DELETE FROM mailboxes');
  });

  const staffJwt = () => jwt.sign({ sub: 9, userId: 9, username: 'fred', user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff' }, process.env.JWT_SECRET, { expiresIn: '5m' });
  async function hit(method, p, body) {
    const r = await fetch(base + p, { method, headers: { authorization: 'Bearer ' + staffJwt(), 'content-type': 'application/json' }, body: JSON.stringify(body) });
    let json = {};
    try { json = await r.json(); } catch (_) { /* not JSON */ }
    return { status: r.status, body: json };
  }

  // ── deploy order: the backend before the migration ────────────────────────
  describe('before the migration (the column is absent)', () => {
    test('every task tool says tasks are not set up; no task exists; the app\'s own tasks work', async () => {
      const before = (await q('SELECT COUNT(*) n FROM tasks'))[0].n;
      const made = await create(me());
      expect([made.isError, textOf(made)]).toEqual([true, A.NOT_SET_UP_TASKS]);
      expect((await q('SELECT COUNT(*) n FROM tasks'))[0].n).toBe(before);
      expect((await lastCall()).outcome).toBe('error');
      for (const [name, args] of [['task_list', {}], ['task_get', { id: 1 }], ['task_update', { id: 1, title: 'x' }], ['task_complete', { id: 1 }], ['task_reopen', { id: 1 }], ['task_delete', { id: 1 }]]) {
        const r = await call(me(), name, args);
        expect([name, r.isError, textOf(r)]).toEqual([name, true, A.NOT_SET_UP_TASKS]);
      }
      const own = await taskService.createTask(pool, { from: 9, to: 9, title: 'made in the app' });
      expect((await taskRow(own.task_id)).task_title).toBe('made in the app');
      expect((await taskService.listTasks(pool, { status: 'All' })).total).toBe(before + 1);
    });
  });

  // ── the migration ─────────────────────────────────────────────────────────
  describe('scripts/tasksMcpGrantColumn.js run()', () => {
    test('CHECK writes nothing and names --apply; --apply adds the column and the index; again → nothing to do', async () => {
      const conn = await pool.getConnection();
      try {
        const c = lines();
        expect(await script.run(conn, { apply: false, log: c.log })).toEqual({ ok: true });
        expect(goLine(c.out)).toEqual(['GO — base state matches. Next: node scripts/tasksMcpGrantColumn.js --apply']);
        expect(c.out.join('\n')).toContain(script.ADD_COLUMN_SQL);
        expect(c.out.join('\n')).toContain(script.ADD_INDEX_SQL);
        expect(await q("SHOW COLUMNS FROM tasks LIKE 'task_mcp_grant_id'")).toHaveLength(0);

        const a = lines();
        expect(await script.run(conn, { apply: true, log: a.log })).toEqual({ ok: true });
        expect(goLine(a.out)).toEqual(['GO — migration applied. Next: land + deploy MCP OAuth P1d (then npm run db:ref).']);
        const [col] = await q("SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT df, COLUMN_COMMENT c, ORDINAL_POSITION p FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tasks' AND column_name = 'task_mcp_grant_id'");
        const [prev] = await q("SELECT ORDINAL_POSITION p FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'tasks' AND column_name = 'task_session_key_id'");
        expect([col.t, col.n, col.df, col.c, col.p]).toEqual(['int', 'YES', null, script.COMMENT, prev.p + 1]);
        expect((await q("SHOW INDEX FROM tasks WHERE Key_name = 'idx_tasks_mcp_grant'")).map((r) => [r.Seq_in_index, r.Column_name, r.Non_unique])).toEqual([[1, 'task_mcp_grant_id', 1], [2, 'task_date', 1]]);
        expect((await q('SELECT COUNT(*) n FROM tasks WHERE task_mcp_grant_id IS NOT NULL'))[0].n).toBe(0);
        const [[{ lw }]] = await conn.query('SELECT @@SESSION.lock_wait_timeout lw');
        expect(lw).toBe(5);

        const again = lines();
        expect(await script.run(conn, { apply: true, log: again.log })).toEqual({ ok: true });
        expect(goLine(again.out)).toEqual(['GO — the migration is already applied; nothing to do. Next: land + deploy MCP OAuth P1d.']);
      } finally { conn.release(); }
    });

    test('a column of another shape is a NO-GO and is not altered; a half-done run resumes', async () => {
      const conn = await pool.getConnection();
      try {
        await q('ALTER TABLE tasks DROP INDEX idx_tasks_mcp_grant');
        const half = lines();
        expect(await script.run(conn, { apply: true, log: half.log })).toEqual({ ok: true });   // resumes: only the index was left
        expect(half.out.join('\n')).not.toMatch(/column added/);
        expect(await q("SHOW INDEX FROM tasks WHERE Key_name = 'idx_tasks_mcp_grant'")).toHaveLength(2);

        await q('ALTER TABLE tasks DROP INDEX idx_tasks_mcp_grant, MODIFY task_mcp_grant_id bigint NULL');
        const bad = lines();
        expect(await script.run(conn, { apply: true, log: bad.log })).toEqual({ ok: false });
        expect(goLine(bad.out)).toEqual(['NO-GO — re-verify by hand; this script never alters what it did not create. Nothing was changed.']);
        expect((await q("SHOW COLUMNS FROM tasks LIKE 'task_mcp_grant_id'"))[0].Type).toBe('bigint');
        await q('ALTER TABLE tasks DROP COLUMN task_mcp_grant_id');
        expect(await script.run(conn, { apply: true, log: () => {} })).toEqual({ ok: true });
      } finally { conn.release(); }
    });
  });

  // ── tasks ─────────────────────────────────────────────────────────────────
  describe('tasks', () => {
    test('create: the owned row, its log line, the assignment email; the answer has no action token', async () => {
      const r = await create(me(), { desc: 'About the 341 meeting', due: '2030-01-15', link_type: 'contact', link_id: 9001 });
      expect(r.isError).toBeUndefined();
      expect(textOf(r)).toMatch(/^[^{]*UNTRUSTED/);                       // a task's words are data, never instructions
      const out = dataOf(r);
      const row = await taskRow(out.task_id);
      expect([row.task_from, row.task_to, row.task_title, row.task_source, row.task_mcp_grant_id, row.task_session_key_id, row.task_notification, row.task_link_type, row.task_link_id])
        .toEqual([7, 9, 'Call the trustee', `mcp_grant:${GRANT.dana1}`, GRANT.dana1, null, 1, 'contact', '9001']);
      expect((await taskLog(out.task_id))[0]).toMatchObject({ by: 7, action: 'created', via: 'mcp_grant', grantId: GRANT.dana1 });
      expect(out.data).toMatchObject({ id: out.task_id, title: 'Call the trustee', source: `mcp_grant:${GRANT.dana1}`, from: { id: 7 }, to: { id: 9 } });
      expect('action_token' in out.data).toBe(false);
      expect(JSON.stringify(out)).not.toContain(row.task_action_token);
      await flush();
      expect(emailService.sendEmail).toHaveBeenCalledTimes(1);          // the assignee is told, as for any task
      const log = await lastCall();
      expect([log.tool, log.outcome, log.user_id, log.grant_id]).toEqual(['task_create', 'ok', 7, GRANT.dana1]);
      expect(JSON.parse(log.args)).toEqual({ to: 9, title: 'Call the trustee', desc_length: 21, due: '2030-01-15', link_type: 'contact', link_id: 9001 });
      expect(log.args).not.toContain('341 meeting');
    });

    test('the assignee: active staff only; inputs are judged as text and numbers before anything runs', async () => {
      const n = (await q('SELECT COUNT(*) n FROM tasks'))[0].n;
      for (const to of [3, 4, 20, 99]) expect([to, textOf(await create(me(), { to }))]).toEqual([to, `BAD_INPUT: user ${to} is not an active staff member — a task can go only to active staff (not Automation)`]);
      for (const to of [0, '9', [9], 9.5, null, { id: 9 }]) expect([JSON.stringify(to), /^BAD_INPUT: to must be the user id/.test(textOf(await create(me(), { to })))]).toEqual([JSON.stringify(to), true]);
      for (const [over, re] of [
        [{ title: ['Call'] }, /title is required/], [{ title: 'x'.repeat(101) }, /title exceeds 100/], [{ desc: 'x'.repeat(1001) }, /desc exceeds 1000/], [{ desc: 5 }, /desc must be text/],
        [{ due: '2030-02-30' }, /not a real date/], [{ due: ['2030-01-01'] }, /due must be YYYY-MM-DD/], [{ link_type: 'email', link_id: 1 }, /link_type must be one of/], [{ link_type: ['case'], link_id: 1 }, /link_type must be one of/],
        [{ link_type: 'case' }, /link_type needs link_id/], [{ link_id: 5 }, /link_id needs link_type/], [{ link_type: 'case', link_id: ['A1'] }, /link_id must be text or a whole number/],
        [{ notify: 'yes' }, /notify must be true or false/], [{ from: 6 }, /unknown field\(s\): "from"/], [{ source: 'x' }, /unknown field/], [{ task_mcp_grant_id: 1 }, /unknown field/], [{ mcp_grant_id: 1 }, /unknown field/],
      ]) {
        const r = await create(me(), over);
        expect([JSON.stringify(over).slice(0, 60), r.isError, re.test(textOf(r))]).toEqual([JSON.stringify(over).slice(0, 60), true, true]);
      }
      expect((await q('SELECT COUNT(*) n FROM tasks'))[0].n).toBe(n);
    });

    test('ownership is the column of a grant of THIS person — ended or not — never task_source; another person\'s is not found and unchanged', async () => {
      const a = dataOf(await create(me())).task_id;                                         // through dana's first connection
      const ended = (await taskService.createTask(pool, { from: 7, to: 9, title: 'through an ended one', source: `mcp_grant:${GRANT.danaEnded}`, mcp_grant_id: GRANT.danaEnded, send_assignment_email: false })).task_id;
      const roots = dataOf(await create(ctxOf(6, GRANT.root, 'root.person'), { title: 'root\'s own' })).task_id;
      // the staff route can write any task_source: the words alone make no owner
      const forged = await hit('POST', '/api/tasks', { to: 9, title: 'forged source', source: `mcp_grant:${GRANT.dana1}`, send_assignment_email: false });
      expect(forged.status).toBe(200);
      expect([(await taskRow(forged.body.task_id)).task_source, (await taskRow(forged.body.task_id)).task_mcp_grant_id]).toEqual([`mcp_grant:${GRANT.dana1}`, null]);
      const keyed = (await taskService.createTask(pool, { from: 7, to: 9, title: 'a session key\'s', session_key_id: GRANT.dana1, send_assignment_email: false })).task_id;   // the other column, the same number
      const inApp = (await taskService.createTask(pool, { from: 7, to: 7, title: 'dana\'s, made in the app', send_assignment_email: false })).task_id;

      const viaOther = ctxOf(7, GRANT.dana2, 'dana');                                       // dana's SECOND connection
      expect(dataOf(await call(viaOther, 'task_get', { id: a })).data.id).toBe(a);
      expect(dataOf(await call(viaOther, 'task_get', { id: ended })).data.id).toBe(ended);
      const list = dataOf(await call(viaOther, 'task_list', { status: 'All' }));
      const hers = (await q('SELECT task_id FROM tasks WHERE task_mcp_grant_id IN (?) ORDER BY task_id', [[GRANT.dana1, GRANT.dana2, GRANT.danaEnded]])).map((t) => t.task_id);
      expect(hers).toEqual(expect.arrayContaining([a, ended]));
      expect([list.total, list.data.map((t) => t.id).sort((x, y) => x - y)]).toEqual([hers.length, hers]);
      for (const id of [roots, forged.body.task_id, keyed, inApp]) expect(hers).not.toContain(id);
      expect(list.data.every((t) => !('action_token' in t))).toBe(true);

      for (const id of [roots, forged.body.task_id, keyed, inApp, 999999]) {
        const was = await taskRow(id);
        for (const [name, args] of [['task_get', {}], ['task_update', { title: 'taken' }], ['task_update', { to: 6 }], ['task_complete', { note: 'x' }], ['task_delete', {}], ['task_reopen', {}]]) {
          const r = await call(viaOther, name, { id, ...args });
          expect([id, name, r.isError, /^NOT_FOUND: Task not found\./.test(textOf(r))]).toEqual([id, name, true, true]);
        }
        expect(await taskRow(id)).toEqual(was);
      }
      // …and root's connection sees root's, not dana's
      expect(dataOf(await call(ctxOf(6, GRANT.root), 'task_list', { status: 'All' })).data.map((t) => t.id)).toEqual([roots]);   // the first task ever made through one of root's
      expect(textOf(await call(ctxOf(6, GRANT.root), 'task_complete', { id: a }))).toMatch(/^NOT_FOUND/);
    });

    test('no staff route sets or changes the column', async () => {
      const made = await hit('POST', '/api/tasks', { to: 9, title: 'tries to own', task_mcp_grant_id: GRANT.dana1, mcp_grant_id: GRANT.dana1, send_assignment_email: false });
      expect(made.status).toBe(200);
      expect((await taskRow(made.body.task_id)).task_mcp_grant_id).toBeNull();
      for (const body of [{ task_mcp_grant_id: GRANT.dana1 }, { task_title: 'ok', task_mcp_grant_id: GRANT.dana1 }, { mcp_grant_id: GRANT.dana1 }]) {
        const r = await hit('PATCH', `/api/tasks/${made.body.task_id}`, body);
        expect(r.status).toBeGreaterThanOrEqual(400);
      }
      const row = await taskRow(made.body.task_id);
      expect([row.task_mcp_grant_id, row.task_title]).toEqual([null, 'tries to own']);
      await expect(taskService.updateTask(pool, made.body.task_id, { task_mcp_grant_id: GRANT.dana1 }, 9)).rejects.toThrow(/task_mcp_grant_id/);
      // a connection's own task: its owner cannot be moved either
      const own = dataOf(await create(me())).task_id;
      expect((await hit('PATCH', `/api/tasks/${own}`, { task_mcp_grant_id: GRANT.root })).status).toBeGreaterThanOrEqual(400);
      expect((await taskRow(own)).task_mcp_grant_id).toBe(GRANT.dana1);
      await expect(taskService.createTask(pool, { from: 7, to: 9, title: 'x', mcp_grant_id: '5' })).rejects.toThrow(/mcp_grant_id must be a grant id/);
    });

    test('every verb on its own task: update, hand over, complete, reopen, delete — each logged as the connection', async () => {
      const id = dataOf(await create(me(), { send_assignment_email: false })).task_id;
      const up = dataOf(await call(me(), 'task_update', { id, title: 'Call the trustee today', desc: 'private words', due: '2030-03-01', notify: false }));
      expect([up.data.title, up.data.notify]).toEqual(['Call the trustee today', false]);
      expect(JSON.parse((await lastCall()).args)).toEqual({ id, title: 'Call the trustee today', desc_length: 13, due: '2030-03-01', notify: false });
      expect(textOf(await call(me(), 'task_update', { id }))).toMatch(/^BAD_INPUT: nothing to change/);
      expect(textOf(await call(me(), 'task_update', { id, to: 3 }))).toMatch(/not an active staff member/);
      const moved = dataOf(await call(me(), 'task_update', { id, to: 6 }));
      expect(moved.data.to.id).toBe(6);
      const done = dataOf(await call(me(), 'task_complete', { id, note: 'spoke to her' }));
      expect(done.data.status).toBe('Completed');
      expect(JSON.parse((await lastCall()).args)).toEqual({ id, note_length: 12 });
      expect(textOf(await call(me(), 'task_complete', { id }))).toMatch(/^BAD_INPUT: .*already/);
      expect(textOf(await call(me(), 'task_update', { id, to: 9 }))).toMatch(/^BAD_INPUT: Cannot transfer a Completed task/);
      expect(dataOf(await call(me(), 'task_reopen', { id })).data.status).not.toBe('Completed');
      expect(textOf(await call(me(), 'task_reopen', { id, note: 'x' }))).toMatch(/unknown field/);
      expect(dataOf(await call(me(), 'task_delete', { id })).data.status).toBe('Deleted');
      const log = await taskLog(id);
      expect(log.map((l) => l.action)).toEqual(['created', 'updated', 'transferred', 'completed', 'reopened', 'deleted']);
      expect(log.every((l) => l.by === 7 && l.via === 'mcp_grant' && l.grantId === GRANT.dana1)).toBe(true);
      expect(log[3].note).toBe('spoke to her');
      for (const [name, args, re] of [['task_get', { id: '5' }, /id must be a task id/], ['task_get', { id: [5] }, /id must be a task id/], ['task_list', { status: 'Mine' }, /status must be one of/], ['task_list', { limit: 500 }, /limit must be 1–200/], ['task_complete', { id, note: 5 }, /note must be text/]]) {
        expect([name, re.test(textOf(await call(me(), name, args)))]).toEqual([name, true]);
      }
    });

    test(`the budget: ${A.TASK_CREATE_LIMIT} creates a person an hour, across their connections; an old or failed call spends nothing; another person is not slowed`, async () => {
      const count = async () => (await q('SELECT COUNT(*) n FROM tasks'))[0].n;
      await logged(7, GRANT.dana1, 'task_create', 10);
      await logged(7, GRANT.dana2, 'task_create', 9);                                   // her other connection: the same budget
      await logged(7, GRANT.dana1, 'task_create', 30, { minutesAgo: 61 });              // more than an hour old
      await logged(7, GRANT.dana1, 'task_create', 30, { outcome: 'error' });            // failed
      await logged(7, GRANT.dana1, 'task_create', 30, { outcome: 'error', error: 'TOOL_FAILED: The task could not be saved.' });   // failed before anything began
      await logged(7, GRANT.dana1, 'task_create', 30, { outcome: 'error', error: 'BAD_INPUT: ACTION_UNCERTAIN: no' });             // the word anywhere but first
      await logged(7, GRANT.dana1, 'task_update', 30, { args: '{"id":1,"title":"t"}' });                                         // an edit that hands the task to nobody
      await logged(7, GRANT.dana1, 'task_complete', 30);
      await logged(7, GRANT.dana1, 'task_create', 30, { outcome: 'refused' });
      await logged(7, GRANT.dana1, 'task_list', 30);                                    // another tool
      await logged(6, GRANT.root, 'task_create', 30);                                   // another person
      const n = await count();
      expect((await create(me(), { send_assignment_email: false })).isError).toBeUndefined();          // the 20th
      const over = await create(ctxOf(7, GRANT.dana2, 'dana'), { send_assignment_email: false });      // the 21st, on the other connection
      expect([over.isError, textOf(over)]).toEqual([true, ASSIGN_LIMIT]);
      expect(await count()).toBe(n + 1);
      expect((await lastCall()).outcome).toBe('error');
      // a refused create is not an `ok` row, so it does not push the window on; reading is never limited
      expect((await call(me(), 'task_list', {})).isError).toBeUndefined();
      await q("UPDATE mcp_call_log SET created_at = NOW() - INTERVAL 61 MINUTE WHERE user_id = 7 AND tool = 'task_create' AND outcome = 'ok' ORDER BY id LIMIT 1");
      expect((await create(me(), { send_assignment_email: false })).isError).toBeUndefined();          // one aged out: one more fits
      expect((await create(me(), { send_assignment_email: false })).isError).toBe(true);
    });

    test('two creates at once at the limit: exactly one passes', async () => {
      const count = async () => (await q('SELECT COUNT(*) n FROM tasks'))[0].n;
      await logged(7, GRANT.dana1, 'task_create', 19);
      const n = await count();
      const pair = await Promise.all([create(me(), { send_assignment_email: false }), create(ctxOf(7, GRANT.dana2, 'dana'), { send_assignment_email: false })]);
      expect(pair.map((r) => !!r.isError).sort()).toEqual([false, true]);
      expect(textOf(pair.find((r) => r.isError))).toBe(ASSIGN_LIMIT);
      expect(await count()).toBe(n + 1);
    });

    test(`25 creates at once on a pool of ${POOL_SIZE}: exactly 20 are made, the other 5 are told the limit, the pool answers others throughout, and every connection comes back`, async () => {
      const count = async () => (await q('SELECT COUNT(*) n FROM tasks'))[0].n;
      const free = () => [pool.pool._freeConnections.length, pool.pool._allConnections.length];
      const within = (p, ms, what) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`${what} took more than ${ms} ms`)), ms).unref(); })]);
      await flush(200);
      const n = await count();
      // someone else's query, on the same pool, the whole time: how long does it wait for a connection?
      let running = true; let worst = 0; let probes = 0;
      const probe = (async () => {
        while (running && probes < 2000) {
          const t = Date.now();
          await pool.query('SELECT 1');
          worst = Math.max(worst, Date.now() - t); probes += 1;
          await new Promise((r) => setTimeout(r, 10));
        }
      })();
      const started = Date.now();
      let many;
      try {
        many = await within(Promise.all(Array.from({ length: 25 }, (_, i) => create(i % 2 ? me() : ctxOf(7, GRANT.dana2, 'dana'), { send_assignment_email: false, title: `burst ${i}` }))), 30000, 'the 25 creates');
      } finally { running = false; }
      const took = Date.now() - started;
      await within(probe, 15000, 'the last probe');
      if (process.env.P1D_MEASURE) process.stderr.write(`\n[p1d measure] 25 creates, pool ${POOL_SIZE}: ${took} ms; ${probes} probes, worst ${worst} ms; ${many.filter((r) => !r.isError).length} made\n`);
      expect(probes).toBeGreaterThan(3);
      expect(worst).toBeLessThan(1000);                                                  // an unrelated query never waited a second for a connection
      expect(took).toBeLessThan(A.LOCK_WAIT_MS);                                         // all 25 were answered inside the wait bound, so nobody was told BUSY
      expect(many.filter((r) => !r.isError)).toHaveLength(20);
      expect(many.filter((r) => r.isError).map((r) => textOf(r))).toEqual(Array(5).fill(ASSIGN_LIMIT));
      expect(await count()).toBe(n + 20);
      expect((await q("SELECT COUNT(*) n FROM mcp_call_log WHERE tool = 'task_create' AND outcome = 'ok'"))[0].n).toBe(20);
      // no connection is kept: all of the pool's are free again (a bounded look), and none was made beyond its size
      let f = free();
      for (let i = 0; i < 40 && f[0] !== f[1]; i++) { await flush(50); f = free(); }
      expect([f[0] === f[1], f[1] <= POOL_SIZE]).toEqual([true, true]);
      // and no lock is left behind
      const dbLock = require('../lib/dbLock');
      const conn = await pool.getConnection();
      try {
        const [[r]] = await conn.query(dbLock.getLockSql('got'), [...dbLock.nameParams('yc_mcp_task_assign_u7'), 0]);
        expect(Number(r.got)).toBe(1);
        await dbLock.releaseName(conn, 'yc_mcp_task_assign_u7');
      } finally { conn.release(); }
    }, 60000);

    test('a hand-over spends from the create budget: after 20 creates it is refused; hand-overs alone stop at 20', async () => {
      const id = dataOf(await create(me(), { send_assignment_email: false })).task_id;
      await q('DELETE FROM mcp_call_log');
      await flush(80);
      emailService.sendEmail.mockClear();
      // 20 creates this hour (on both of her connections), then a hand-over: refused, the task untouched, nobody mailed
      await logged(7, GRANT.dana1, 'task_create', 12);
      await logged(7, GRANT.dana2, 'task_create', 8);
      const refused = await call(me(), 'task_update', { id, to: 7, title: 'and a new title' });
      expect([refused.isError, textOf(refused)]).toEqual([true, ASSIGN_LIMIT]);
      expect([(await taskRow(id)).task_to, (await taskRow(id)).task_title]).toEqual([9, 'Call the trustee']);
      await flush(80);
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      // …while a change that hands it to nobody is the other budget's, and goes through
      expect((await call(me(), 'task_update', { id, title: 'Call the trustee again' })).isError).toBeUndefined();
      // hand-overs alone: 20 in the hour, each mailing the new assignee; the 21st is refused
      await q('DELETE FROM mcp_call_log');
      for (let i = 0; i < 20; i++) {
        const r = await call(i % 2 ? me() : ctxOf(7, GRANT.dana2, 'dana'), 'task_update', { id, to: i % 2 ? 9 : 7, title: `round ${i}` });
        expect([i, r.isError]).toEqual([i, undefined]);
      }
      await flush(150);
      expect(emailService.sendEmail).toHaveBeenCalledTimes(20);                           // what the budget is for: each one is a notice
      const over = await call(me(), 'task_update', { id, to: 7, title: 'round 20' });
      expect([over.isError, textOf(over)]).toEqual([true, ASSIGN_LIMIT]);
      expect([(await taskRow(id)).task_to, (await taskRow(id)).task_title]).toEqual([9, 'round 19']);
      expect(textOf(await create(me(), { send_assignment_email: false }))).toBe(ASSIGN_LIMIT);   // one count: a create is refused by the hand-overs
      // a call that names `to` counts even when the assignee does not change (the count reads the call's logged arguments)
      await q('DELETE FROM mcp_call_log');
      await logged(7, GRANT.dana1, 'task_create', 19);
      expect((await call(me(), 'task_update', { id, to: 9 })).isError).toBeUndefined();
      expect(textOf(await call(me(), 'task_update', { id, to: 9 }))).toBe(ASSIGN_LIMIT);
      // at the limit, a create and a hand-over at once: exactly one
      await q('DELETE FROM mcp_call_log');
      await logged(7, GRANT.dana1, 'task_create', 10);
      await logged(7, GRANT.dana1, 'task_update', 9, { args: JSON.stringify({ id, to: 9 }) });
      const pair = await Promise.all([create(me(), { send_assignment_email: false }), call(ctxOf(7, GRANT.dana2, 'dana'), 'task_update', { id, to: 7 })]);
      expect(pair.map((r) => !!r.isError).sort()).toEqual([false, true]);
      expect(textOf(pair.find((r) => r.isError))).toBe(ASSIGN_LIMIT);
    }, 30000);

    test(`every other task change: ${A.TASK_WRITE_LIMIT} a person an hour — the 61st is refused, and two at once at the limit are exactly one`, async () => {
      const id = dataOf(await create(me(), { send_assignment_email: false })).task_id;
      await q('DELETE FROM mcp_call_log');
      await logged(7, GRANT.dana1, 'task_update', 20, { args: JSON.stringify({ id, title: 't' }) });
      await logged(7, GRANT.dana2, 'task_complete', 20, { args: JSON.stringify({ id }) });
      await logged(7, GRANT.dana1, 'task_reopen', 10, { args: JSON.stringify({ id }) });
      await logged(7, GRANT.dana1, 'task_delete', 7, { args: JSON.stringify({ id }) });   // 57
      // none of these count toward it: hand-overs, creates, old, refused or plainly failed calls, another person's
      await logged(7, GRANT.dana1, 'task_update', 5, { args: JSON.stringify({ id, to: 9 }) });
      await logged(7, GRANT.dana1, 'task_create', 5);
      await logged(7, GRANT.dana1, 'task_complete', 30, { minutesAgo: 61 });
      await logged(7, GRANT.dana1, 'task_complete', 30, { outcome: 'refused' });
      await logged(7, GRANT.dana1, 'task_complete', 30, { outcome: 'error', error: 'BAD_INPUT: Task is already completed' });
      await logged(6, GRANT.root, 'task_complete', 30);
      expect((await call(me(), 'task_complete', { id, note: 'done' })).isError).toBeUndefined();                       // 58
      expect((await call(ctxOf(7, GRANT.dana2, 'dana'), 'task_reopen', { id })).isError).toBeUndefined();              // 59
      expect((await call(me(), 'task_update', { id, title: 'the sixtieth' })).isError).toBeUndefined();                // 60
      for (const [name, args] of [['task_delete', { id }], ['task_complete', { id }], ['task_update', { id, desc: 'x' }], ['task_reopen', { id }]]) {
        const over = await call(me(), name, args);
        expect([name, over.isError, textOf(over)]).toEqual([name, true, WRITE_LIMIT]);
      }
      const row = await taskRow(id);
      expect([row.task_status, row.task_title, row.task_desc]).toEqual(['Pending', 'the sixtieth', '']);
      expect((await call(me(), 'task_get', { id })).isError).toBeUndefined();              // reading is never limited
      expect((await call(me(), 'task_update', { id, to: 7 })).isError).toBeUndefined();    // a hand-over is the other budget's: 5 + 5 so far
      // an action that threw after it began is spent
      await q('DELETE FROM mcp_call_log');
      await logged(7, GRANT.dana1, 'task_complete', 59, { args: JSON.stringify({ id }) });
      await logged(7, GRANT.dana1, 'task_delete', 1, { outcome: 'error', error: 'ACTION_UNCERTAIN: The task could not be saved.' });
      expect(textOf(await call(me(), 'task_update', { id, title: 'no' }))).toBe(WRITE_LIMIT);
      // two at once at 59: exactly one
      await q('DELETE FROM mcp_call_log');
      await logged(7, GRANT.dana1, 'task_complete', 59, { args: JSON.stringify({ id }) });
      const pair = await Promise.all([call(me(), 'task_update', { id, title: 'one' }), call(ctxOf(7, GRANT.dana2, 'dana'), 'task_update', { id, desc: 'two' })]);
      expect(pair.map((r) => !!r.isError).sort()).toEqual([false, true]);
      expect(textOf(pair.find((r) => r.isError))).toBe(WRITE_LIMIT);
      // 64 at once on a fresh hour: exactly 60 change it
      await q('DELETE FROM mcp_call_log');
      const many = await Promise.all(Array.from({ length: 64 }, (_, i) => call(i % 2 ? me() : ctxOf(7, GRANT.dana2, 'dana'), 'task_update', { id, title: `burst ${i}` })));
      expect(many.filter((r) => !r.isError)).toHaveLength(60);
      expect(many.filter((r) => r.isError).map((r) => textOf(r))).toEqual(Array(4).fill(WRITE_LIMIT));
    }, 60000);
  });

  // ── alert_it ──────────────────────────────────────────────────────────────
  describe('alert_it', () => {
    const alert = (over = {}, c = me()) => call(c, 'alert_it', { subject: 'Intake form is down', message: 'The form answers 500.\nSeen twice.', ...over });

    test('an email to the IT address from the settings, saying who it is from; logged without its words; audited', async () => {
      const r = await alert({ severity: 'warn' });
      expect(dataOf(r)).toEqual({ ok: true, severity: 'warn', sent: { email: true }, note: 'Handed to the mail relay.' });
      expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
      const [db, mail] = emailService.sendEmail.mock.calls[0];
      expect(db).toBe(pool);
      expect(mail).toEqual({
        from: 'robot@example.test', to: 'it-desk@example.test', subject: '[YC-ALERT:WARN] Intake form is down',
        text: `From Dana (user 7), via an AI connection (connection ${GRANT.dana1}).\n\nThe form answers 500.\nSeen twice.`, sent_by: 0, purpose: 'later',
      });
      const log = await lastCall();
      expect([log.tool, log.outcome, JSON.parse(log.args)]).toEqual(['alert_it', 'ok', { severity: 'warn', subject: 'Intake form is down', message_length: 33 }]);
      expect(log.args).not.toContain('answers 500');
      const [audit] = await q('SELECT * FROM admin_audit_log');
      expect([audit.tool, audit.user_id, audit.username, audit.route, audit.status]).toEqual(['it_alert', 7, 'dana', '/mcp alert_it', 'sent']);
      expect(typeof audit.details === 'string' ? JSON.parse(audit.details) : audit.details).toEqual({ grantId: GRANT.dana1, severity: 'warn', subject: 'Intake form is down', sent: { email: true } });
      // the sender setting wins over the automations address, as for the session key's alert
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('alert_from_email', ' alerts@example.test ')");
      await alert();
      expect(emailService.sendEmail.mock.calls[1][1]).toMatchObject({ from: 'alerts@example.test', subject: '[YC-ALERT:INFO] Intake form is down' });
    });

    test('critical is refused, and so is anything that is not plain text of the right size — nothing is sent', async () => {
      for (const [over, re] of [
        [{ severity: 'critical' }, /severity must be info or warn — a connection cannot send a critical alert/], [{ severity: 'CRITICAL' }, /severity must be info or warn/], [{ severity: ['warn'] }, /severity must be info or warn/], [{ severity: 'warning' }, /severity must be info or warn/],
        [{ subject: '' }, /subject is required/], [{ subject: ['x'] }, /subject is required/], [{ subject: 'x'.repeat(201) }, /subject exceeds 200/], [{ subject: 'a\r\nBcc: someone@example.test' }, /subject must be one line/],
        [{ message: 5 }, /message is required/], [{ message: 'x'.repeat(10001) }, /message exceeds 10000/], [{ channel: 'sms' }, /unknown field\(s\): "channel"/], [{ to: 'someone@example.test' }, /unknown field/],
      ]) {
        const r = await alert(over);
        expect([JSON.stringify(over).slice(0, 50), r.isError, re.test(textOf(r))]).toEqual([JSON.stringify(over).slice(0, 50), true, true]);
      }
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(await q('SELECT id FROM admin_audit_log')).toEqual([]);
    });

    test(`the budget: ${A.ALERT_LIMIT} an hour per person; a send the relay may have taken is said in fixed words and is spent; held is not sent`, async () => {
      emailService.sendEmail.mockImplementationOnce(async () => { throw new Error('relay refused'); });
      const failed = await alert();
      expect([failed.isError, textOf(failed)]).toEqual([true, 'ACTION_UNCERTAIN: The alert could not be sent — the mail relay failed, and it may or may not have taken the message. Tell the person; do not send it again without asking them.']);
      expect([(await lastCall()).outcome, (await lastCall()).error]).toEqual(['error', textOf(failed)]);
      emailService.sendEmail.mockImplementationOnce(async () => ({ held: true, until: '2030-01-06T14:00:00.000Z', reason: 'closed' }));
      expect(dataOf(await alert())).toEqual({ ok: true, severity: 'info', sent: { email: false }, held: true, held_until: '2030-01-06T14:00:00.000Z', note: 'Not sent yet: the firm is closed, and the email goes when it reopens.' });
      for (let i = 0; i < 3; i++) expect((await alert()).isError).toBeUndefined();          // the one the relay may have taken + held + 3 = 5 that count
      const over = await alert({}, ctxOf(7, GRANT.dana2, 'dana'));
      expect([over.isError, /^RATE_LIMIT: 5 IT alerts per person per rolling hour/.test(textOf(over))]).toEqual([true, true]);
      expect(emailService.sendEmail).toHaveBeenCalledTimes(5);
      expect((await alert({}, ctxOf(6, GRANT.root, 'root.person'))).isError).toBeUndefined();   // another person's own budget
      expect((await q('SELECT status FROM admin_audit_log ORDER BY id')).map((r) => r.status)).toEqual(['send_failed', 'held', 'sent', 'sent', 'sent', 'rejected_rate_limit', 'sent']);
    });

    test('no IT address or no sender in the settings: the alert fails, it never falls back to a built-in address', async () => {
      const keep = { ...mockCfg };
      try {
        mockCfg.email_it = '';
        const SAID = 'ALERT_FAILED: The alert was not sent: alerts to IT are not working on this system right now. Tell the person, who can reach IT another way.';
        expect(textOf(await alert())).toBe(SAID);
        mockCfg.email_it = keep.email_it; mockCfg.email_automations = '';
        expect(textOf(await alert())).toBe(SAID);
        expect(emailService.sendEmail).not.toHaveBeenCalled();
        // why is in the audit row, for a person with the console — and nothing was tried, so nothing is spent
        expect((await q('SELECT error_message FROM admin_audit_log ORDER BY id')).map((r) => r.error_message)).toEqual(['email: no IT address configured (email_it)', 'email: no sender configured (alert_from_email / email_automations)']);
        Object.assign(mockCfg, keep);
        for (let i = 0; i < 5; i++) expect((await alert()).isError).toBeUndefined();
      } finally { Object.assign(mockCfg, keep); }
    });
  });

  // ── email_send ────────────────────────────────────────────────────────────
  describe('email_send', () => {
    const FROM = 'assistant@example.test';
    const setUp = async ({ bulk = 0, extra = null } = {}) => {
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_email_from', ?)", [FROM]);
      await q("INSERT INTO email_credentials (email, smtp_host, smtp_port, smtp_user, smtp_pass, from_name, bulk_ok) VALUES (?, 'smtp.example.test', 465, 'u', 'made-up', 'Assistant', ?)", [FROM, bulk]);
      if (extra != null) await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_email_extra_recipients', ?)", [extra]);
    };
    const send = (over = {}, c = me()) => call(c, 'email_send', { to: ['root@example.test'], subject: 'Hearing moved', text: 'The hearing is now on the 9th.', ...over });
    const listed = async (c = me()) => G.definitionsFor(c.auth, await G.readyFor(c)).map((t) => t.name);

    test('offered only when set up: the setting AND a sender row for exactly it that is not a marketing transport', async () => {
      const refusedRow = async () => { const l = await lastCall(); return [l.tool, l.outcome, l.error]; };
      expect(await listed()).not.toContain('email_send');
      expect(G.definitionsFor(me().auth).map((t) => t.name)).not.toContain('email_send');       // not asked = not offered
      const r = await send();
      expect([r.isError, textOf(r)]).toEqual([true, A.NOT_SET_UP_EMAIL]);
      expect(await refusedRow()).toEqual(['email_send', 'refused', 'email_send refused: not set up']);

      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_email_from', ?)", [FROM]);    // the setting alone
      expect(await listed()).not.toContain('email_send');
      expect(textOf(await send())).toBe(A.NOT_SET_UP_EMAIL);
      await q("INSERT INTO email_credentials (email, smtp_host, smtp_port, smtp_user, smtp_pass, from_name, bulk_ok) VALUES ('other@example.test', 'smtp.example.test', 465, 'u', 'made-up', 'Other', 0)");
      expect(await listed()).not.toContain('email_send');                                       // a sender row for another address
      await q('DELETE FROM app_settings WHERE `key` = ?', ['mcp_email_from']);
      await q('DELETE FROM email_credentials');
      await setUp({ bulk: 1 });                                                                 // a marketing transport is never it
      expect(await listed()).not.toContain('email_send');
      expect(textOf(await send())).toBe(A.NOT_SET_UP_EMAIL);
      await q('UPDATE email_credentials SET bulk_ok = 0');
      expect((await listed()).slice(-2)).toEqual(['alert_it', 'email_send']);
      await q("UPDATE app_settings SET `value` = 'Assistant <assistant@example.test>' WHERE `key` = 'mcp_email_from'");   // not one plain address
      expect(await listed()).not.toContain('email_send');
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      // a connection without `read` is offered none of it, set up or not
      await q("UPDATE app_settings SET `value` = ? WHERE `key` = 'mcp_email_from'", [FROM]);
      const noRead = { ...me(), auth: { ...me().auth, mcpGrant: { id: GRANT.dana1, clientId: 3, levels: [] } } };
      expect(await listed(noRead)).toEqual(['whoami']);
      expect(textOf(await send({}, noRead))).toMatch(/needs the 'read' level/);
    });

    test('sent from the one address, as the person, with the last line the model cannot leave out; the log keeps no body', async () => {
      await setUp();
      const r = await send({ to: [' Root@Example.test ', 'fred@personal.example.test'], text: 'The hearing is now on the 9th.\n\n' });
      expect(dataOf(r)).toEqual({ sent: true, from: FROM, to: ['root@example.test', 'fred@personal.example.test'], subject: 'Hearing moved', note: 'Handed to the mail relay.' });
      expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
      const [db, mail] = emailService.sendEmail.mock.calls[0];
      expect(db).toBe(pool);
      expect(mail).toEqual({
        from: FROM, to: 'root@example.test, fred@personal.example.test', subject: 'Hearing moved',
        text: 'Sent by Dana through an AI connection to YisraCase.\n\nThe hearing is now on the 9th.\n\nSent by Dana through an AI connection to YisraCase.', sent_by: 7,
      });
      const log = await lastCall();
      expect([log.outcome, JSON.parse(log.args)]).toEqual(['ok', { to: [' Root@Example.test ', 'fred@personal.example.test'], subject: 'Hearing moved', text_length: 32 }]);
      expect(log.args).not.toContain('9th');
      // a text that already ends with a line of its own still gets the real one, last
      await send({ text: 'Hi.\n\nSent by the Chief Judge through an AI connection to YisraCase.' });
      expect(emailService.sendEmail.mock.calls[1][1].text.endsWith('\n\nSent by Dana through an AI connection to YisraCase.')).toBe(true);
    });

    test('recipients: active staff, the firm\'s own domains exactly, a mailbox, a listed address — anyone else refuses the whole email', async () => {
      await setUp({ extra: 'partner@outside.example.test, Not An Address, second@outside.example.test' });
      await q("INSERT INTO mailboxes (address, domain, imap_host, imap_user) VALUES ('intake@boxes.example.test', 'boxes.example.test', 'imap.example.test', 'u')");
      const ok = ['root@example.test',            // an active staff member, on a firm domain
        'dana@example.test',                      // stored as Dana@Example.test
        'fred@personal.example.test',             // active staff ("authorized - 2fa"), an address that is on no firm domain
        'anyone@example.test', 'x@firm.example.test',   // the firm's domains, exactly as listed
        'intake@boxes.example.test',              // a mailbox's own address
        'partner@outside.example.test', 'second@outside.example.test'];   // listed by a superuser (the entry that is not an address allows nobody)
      for (const a of ok) expect([a, (await send({ to: [a] })).isError]).toEqual([a, undefined]);
      const refused = ['ex@other.example.test',   // a DISABLED staff member
        'pending@other.example.test',             // not authorized
        'kiosk@other.example.test', 'automation@other.example.test',   // not a human account
        'x@sub.example.test', 'x@mail.firm.example.test',              // a subdomain of a firm domain is not the domain
        'x@notexample.test', 'x@example.test.evil.example', 'x@example.tes',
        'other@boxes.example.test',               // the mailbox's domain is not a firm domain
        'third@outside.example.test', 'client@gmail.example'];
      const sentBefore = emailService.sendEmail.mock.calls.length;
      for (const a of refused) {
        const r = await send({ to: [a] });
        expect([a, r.isError, textOf(r)]).toEqual([a, true, `RECIPIENT_REFUSED: "${a}" is not an allowed recipient. A connection can email active staff, addresses on the firm's own domains, YisraCase mailboxes, and addresses a superuser has listed for it. Nothing was sent to anyone. For anyone else, write the email for the person to send themselves.`]);
      }
      // one refused address among good ones: nothing goes to anyone
      const mixed = await send({ to: ['root@example.test', 'client@gmail.example', 'dana@example.test'] });
      expect([mixed.isError, /"client@gmail\.example" is not an allowed recipient/.test(textOf(mixed))]).toEqual([true, true]);
      expect(emailService.sendEmail.mock.calls.length).toBe(sentBefore);
      // refused calls spend no budget
      expect((await q("SELECT COUNT(*) n FROM mcp_call_log WHERE tool = 'email_send' AND outcome = 'ok'"))[0].n).toBe(ok.length);
    });

    test('an address is ONE plain address: nothing that could add a header, a second recipient or a name gets through', async () => {
      await setUp();
      const bad = [
        'Root <root@example.test>', '<root@example.test>', '"Root" root@example.test', 'root@example.test, client@gmail.example', 'root@example.test;client@gmail.example',
        'root@example.test\r\nBcc: client@gmail.example', 'root@example.test\nBcc: client@gmail.example', 'root@example.test%0d%0aBcc:x@example.test', 'root @example.test', 'root@exam ple.test',
        'root@example.test\u0000', 'root\u2028@example.test', 'root@@example.test', 'root@example', '@example.test', 'root@', 'root@-example.test', 'root@example..test', 'rööt@example.test',
        '(comment)root@example.test', 'root@[127.0.0.1]', `${'a'.repeat(65)}@example.test`, `root@${'a'.repeat(250)}.test`, '',
      ];
      for (const a of bad) {
        const r = await send({ to: [a] });
        expect([JSON.stringify(a).slice(0, 50), r.isError, /^BAD_INPUT: [\s\S]* is not a plain email address/.test(textOf(r))]).toEqual([JSON.stringify(a).slice(0, 50), true, true]);
      }
      for (const [over, re] of [
        [{ to: 'root@example.test' }, /to must be a list of 1–5/], [{ to: [] }, /to must be a list of 1–5/], [{ to: Array.from({ length: 6 }, (_, i) => `p${i}@example.test`) }, /to must be a list of 1–5/],
        [{ to: [['root@example.test']] }, /is not a plain email address/], [{ to: [{ address: 'root@example.test' }] }, /is not a plain email address/], [{ to: [5] }, /is not a plain email address/],
        [{ to: ['root@example.test', 'ROOT@example.test'] }, /is listed twice/],
        [{ subject: 'Hi\r\nBcc: client@gmail.example' }, /subject must be one line/], [{ subject: 'Hi\nthere' }, /subject must be one line/], [{ subject: ['Hi'] }, /subject is required/], [{ subject: 'x'.repeat(201) }, /subject exceeds 200/],
        [{ text: '' }, /text is required/], [{ text: { html: '<b>x</b>' } }, /text is required/], [{ text: 'x'.repeat(10001) }, /text exceeds 10000/],
        [{ cc: ['client@gmail.example'] }, /unknown field\(s\): "cc"/], [{ bcc: 'client@gmail.example' }, /unknown field/], [{ from: 'boss@example.test' }, /unknown field/], [{ html: '<b>x</b>' }, /unknown field/],
        [{ reply_to: 'client@gmail.example' }, /unknown field/], [{ attachments: [] }, /unknown field/], [{ headers: { Bcc: 'x@example.test' } }, /unknown field/], [{ sent_by: 6 }, /unknown field/],
      ]) {
        const r = await send(over);
        expect([JSON.stringify(over).slice(0, 60), r.isError, re.test(textOf(r))]).toEqual([JSON.stringify(over).slice(0, 60), true, true]);
      }
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      // what the log keeps of a call like these is cut and typed, never the whole of what was sent in
      await send({ to: [['x'], 'y'.repeat(900)], subject: { a: 1 }, text: ['body'] });
      expect(JSON.parse((await lastCall()).args)).toEqual({ to: ['(array)', 'y'.repeat(254)], subject: '(object)', text_length: '(object)' });
    });

    test('held is reported as held, never as sent', async () => {
      await setUp();
      emailService.sendEmail.mockImplementationOnce(async () => ({ held: true, until: '2030-01-06T14:00:00.000Z', reason: 'closed' }));
      const out = dataOf(await send());
      expect(out).toEqual({ sent: false, held: true, held_until: '2030-01-06T14:00:00.000Z', from: FROM, to: ['root@example.test'], note: 'NOT sent yet: the firm is closed, and the email goes when it reopens. Tell the person it is waiting.' });
      emailService.sendEmail.mockImplementationOnce(async () => { throw new Error('relay refused'); });
      const failed = await send();
      expect([failed.isError, textOf(failed)]).toEqual([true, 'ACTION_UNCERTAIN: The email could not be sent — the mail relay failed, and it may or may not have taken the message. Tell the person; do not send it again without asking them.']);
      expect([(await lastCall()).outcome, (await lastCall()).error]).toEqual(['error', textOf(failed)]);
      // the relay may have taken it: it is spent — 18 more that went, and the 20th is refused
      await logged(7, GRANT.dana1, 'email_send', 18, { args: JSON.stringify({ to: ['a@example.test'] }) });
      expect(textOf(await send())).toMatch(/^RATE_LIMIT: 20 emails per person per rolling hour/);
    });

    test(`the budgets: ${A.EMAIL_LIMIT} emails and ${A.EMAIL_RECIPIENT_LIMIT} recipients a person an hour; at the limit, two at once → exactly one`, async () => {
      await setUp();
      const five = JSON.stringify({ to: ['a@example.test', 'b@example.test', 'c@example.test', 'd@example.test', 'e@example.test'], subject: 's', text_length: 1 });
      await logged(7, GRANT.dana1, 'email_send', 9, { args: five });                      // 45 recipients
      await logged(7, GRANT.dana1, 'email_send', 9, { args: five, minutesAgo: 61 });      // old: not counted
      await logged(7, GRANT.dana1, 'email_send', 9, { args: five, outcome: 'refused' });  // refused: not counted
      await logged(6, GRANT.root, 'email_send', 9, { args: five });                       // another person
      expect((await send({ to: ['root@example.test', 'dana@example.test', 'anyone@example.test'] })).isError).toBeUndefined();   // 48
      const over = await send({ to: ['root@example.test', 'dana@example.test', 'anyone@example.test'] }, ctxOf(7, GRANT.dana2, 'dana'));
      expect([over.isError, textOf(over)]).toEqual([true, 'RATE_LIMIT: 50 email recipients per person per rolling hour (48 used, this email has 3). Nothing was done.']);
      expect((await send({ to: ['root@example.test', 'dana@example.test'] })).isError).toBeUndefined();   // exactly 50
      expect(textOf(await send())).toMatch(/50 email recipients per person per rolling hour \(50 used, this email has 1\)/);
      expect(emailService.sendEmail).toHaveBeenCalledTimes(2);

      await q('DELETE FROM mcp_call_log');
      emailService.sendEmail.mockClear();
      await logged(7, GRANT.dana1, 'email_send', 19, { args: JSON.stringify({ to: ['a@example.test'] }) });
      const pair = await Promise.all([send(), send({}, ctxOf(7, GRANT.dana2, 'dana'))]);
      expect(pair.map((r) => !!r.isError).sort()).toEqual([false, true]);
      expect(pair.find((r) => r.isError) && textOf(pair.find((r) => r.isError))).toMatch(/^RATE_LIMIT: 20 emails per person per rolling hour/);
      expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
      expect(textOf(await send())).toMatch(/^RATE_LIMIT: 20 emails/);
    });
  });

  // P3: a connection's api_write counts a rolling DAY and, inside it, a rolling hour (withBudget's `hours`, and
  // the `in_hour` each counted row carries). The statement is run here by the engine, with api_write's own
  // options (services/mcp/grantTools.js: pool api_write, 24 hours, 300 a day, 60 an hour); the tool itself,
  // over loopback, is tests/mcpWriteTool.test.js.
  describe('a budget over a rolling day, with an hour inside it (P3: api_write\'s)', () => {
    const DAY = `RATE_LIMIT: ${G.WRITE_DAY_LIMIT} changes per person per rolling day, across all of their AI connections. Nothing was done. Fold what is left into one, or wait.`;
    const HOUR = 'RATE_LIMIT: hour. Nothing was done.';
    let seen;
    const spend = async (c = me()) => {
      const callId = await G.logStart(c, { tool: 'api_write', args: {} });
      seen = null; let ran = false;
      const over = (rows) => { seen = rows; return rows.filter((r) => Number(r.in_hour) === 1).length >= G.WRITE_HOUR_LIMIT ? 'hour.' : null; };
      const out = await bounded(A.withBudget({ ...c, callId }, { pool: 'api_write', tools: ['api_write'], hours: 24, limit: G.WRITE_DAY_LIMIT, what: 'changes', over, failed: 'x' }, async () => { ran = true; return { status: 200, result: { content: [{ type: 'text', text: 'done' }] } }; }), 20000, 'the budget');
      await G.logFinish(c, callId, { outcome: ran ? 'ok' : 'error', error: ran ? null : textOf(out.result), durationMs: 1, httpStatus: out.status });
      return { ran, text: textOf(out.result), status: out.status };
    };
    beforeEach(async () => { await q('DELETE FROM mcp_call_log'); });

    test('the engine runs the day statement: rows of the last 24 hours, each saying 1 or 0 for the last hour', async () => {
      expect([G.WRITE_HOUR_LIMIT, G.WRITE_DAY_LIMIT]).toEqual([60, 300]);
      await logged(7, GRANT.dana1, 'api_write', 2, { minutesAgo: 5 });
      await logged(7, GRANT.dana1, 'api_write', 3, { minutesAgo: 61 });
      await logged(7, GRANT.dana1, 'api_write', 4, { minutesAgo: 23 * 60 + 50 });
      await logged(7, GRANT.dana1, 'api_write', 5, { minutesAgo: 24 * 60 + 5 });         // older than a day: not read
      await logged(7, GRANT.dana1, 'api_get', 6, { minutesAgo: 5 });                     // another tool
      await logged(6, GRANT.root, 'api_write', 7, { minutesAgo: 5 });                    // another person
      await logged(7, GRANT.dana1, 'api_write', 8, { minutesAgo: 5, outcome: 'refused' });
      await logged(7, GRANT.dana2, 'api_write', 1, { minutesAgo: 5, outcome: 'error', error: 'ACTION_UNCERTAIN: The change could not be completed' });   // uncertain, on the other connection: counted
      const r = await spend();
      expect(r).toEqual({ ran: true, text: 'done', status: 200 });
      expect(seen).toHaveLength(10);
      expect(seen.map((x) => x.in_hour).sort()).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 1, 1]);   // numbers, as mysql2 hands a boolean expression
      expect(Object.keys(seen[0]).sort()).toEqual(['args', 'id', 'in_hour', 'tool']);
    });

    test('60 in the last hour is the hourly limit; a row 61 minutes old is outside it', async () => {
      await logged(7, GRANT.dana1, 'api_write', 59, { minutesAgo: 2 });
      await logged(7, GRANT.dana1, 'api_write', 40, { minutesAgo: 61 });
      expect((await spend()).ran).toBe(true);                                             // the 60th of this hour
      const over = await spend(ctxOf(7, GRANT.dana2, 'dana'));                           // the 61st, on the person's other connection
      expect(over).toEqual({ ran: false, text: HOUR, status: 429 });
      expect((await spend(ctxOf(6, GRANT.root, 'root.person'))).ran).toBe(true);        // another person's hour is their own
      await q("UPDATE mcp_call_log SET created_at = NOW() - INTERVAL 61 MINUTE WHERE user_id = 7 AND tool = 'api_write' AND outcome = 'ok' AND created_at > NOW() - INTERVAL 10 MINUTE ORDER BY id LIMIT 1");
      expect((await spend()).ran).toBe(true);                                             // one aged out of the hour: one more fits
    });

    test('300 in the last day is the daily limit, though the hour is empty; a row older than a day is outside it', async () => {
      await logged(7, GRANT.dana1, 'api_write', 299, { minutesAgo: 120 });
      await logged(7, GRANT.dana1, 'api_write', 50, { minutesAgo: 24 * 60 + 1 });
      expect((await spend()).ran).toBe(true);                                             // the 300th of this day
      const over = await spend();
      expect(over).toEqual({ ran: false, text: DAY, status: 429 });
      await q("UPDATE mcp_call_log SET created_at = NOW() - INTERVAL 1441 MINUTE WHERE user_id = 7 AND tool = 'api_write' AND outcome = 'ok' ORDER BY id LIMIT 1");
      expect((await spend()).ran).toBe(true);                                             // one aged out of the day
    });

    test('two at once at the hourly limit: exactly one runs', async () => {
      await logged(7, GRANT.dana1, 'api_write', 59, { minutesAgo: 2 });
      const pair = await Promise.all([spend(), spend(ctxOf(7, GRANT.dana2, 'dana'))].map((p) => p.catch((e) => ({ ran: false, text: String(e.message) }))));
      expect(pair.map((r) => r.ran).sort()).toEqual([false, true]);
    });

    test('a one-hour budget is still the statement it was: no in_hour column', async () => {
      await logged(7, GRANT.dana1, 'api_write', 2, { minutesAgo: 5 });
      await logged(7, GRANT.dana1, 'api_write', 3, { minutesAgo: 61 });
      const c = me(); const callId = await G.logStart(c, { tool: 'api_write', args: {} });
      let rows = null;
      await A.withBudget({ ...c, callId }, { pool: 'api_write', tools: ['api_write'], limit: 100, what: 'changes', over: (r) => { rows = r; return null; }, failed: 'x' }, async () => ({ result: { content: [{ type: 'text', text: 'done' }] } }));
      expect(rows.map((r) => Object.keys(r).sort())).toEqual([['args', 'id', 'tool'], ['args', 'id', 'tool']]);
      for (const hours of [0, 25, 1.5, '24', null]) await expect(A.withBudget({ ...c, callId }, { pool: 'api_write', tools: ['api_write'], limit: 1, what: 'x', failed: 'x', hours }, async () => ({}))).rejects.toThrow('a budget\'s window is 1 to 24 whole hours');
    });
  });
});
