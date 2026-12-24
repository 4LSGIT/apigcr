/**
 * REAL-ENGINE TWIN of the task email mode (users.task_email_mode,
 * lib/taskEmailMode.js):
 *   - scripts/taskEmailModeMigrate.js adds the column TWICE through the
 *     script (the second run has nothing left), the column reads back
 *     varchar(10) NULL / DEFAULT NULL with its COMMENT, every user NULL;
 *   - the three per-task send sites read the column AT SEND TIME through their
 *     real statements: taskService.notifyAssignment, and the task_due_reminder
 *     and task_start_reminder jobs (lib/job_executor executeJob). A user in
 *     'digest' gets no email and no text for a task from Automations (task_from
 *     0, read back through getTask's users join as from.id 0), and every
 *     notification for a task a person gave them, for a transfer, and when
 *     their mode is NULL / 'all'. A mode changed after a reminder was
 *     scheduled is the one the reminder obeys;
 *   - createTask end to end: the setImmediate notice obeys the mode;
 *   - the editors on the real users row: POST /api/auth/update-profile writes
 *     'digest' / NULL, refuses 'digest' with no Task Reminder Day (sent or
 *     left stored), leaves the column alone when the key is absent;
 *     PATCH /api/admin/users/:id the same, refusing 'digest' while the stored
 *     task_remind_freq is empty.
 * Only the outbound transports are stubbed (emailService.sendEmail,
 * phoneService.sendSms) — every SQL statement runs on MySQL.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A THROWAWAY database whose name ends in _test, loaded with ref/database.sql
 * BEFORE this slice's column (timezone tables loaded — the log triggers
 * CONVERT_TZ). An EMPTY database is not enough — this twin builds no table:
 *   mysql -h127.0.0.1 -P3379 -uroot -e "CREATE DATABASE yc_tem_test"
 *   mysql -h127.0.0.1 -P3379 -uroot yc_tem_test < ref/database.sql
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_tem_test npx jest --runInBand tests/taskEmailMode.mysql.test.js
 * It drops users.task_email_mode first when present (so run 1 is a real
 * apply) and deletes the users 0/5/6/7, tasks 990001+ and the app_settings
 * row it seeds.
 */
'use strict';

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[taskEmailMode.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'task-email-mode-twin-secret';
process.env.SU_RATE_LIMIT_USERS = '10000';

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ messageId: 'twin' })) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({ ok: true })) }));

maybe('task email mode on real MySQL', () => {
  const mysql = require('mysql2/promise');
  const http = require('http');
  const express = require('express');
  const jwt = require('jsonwebtoken');
  const emailService = require('../services/emailService');
  const phoneService = require('../services/phoneService');
  const taskService = require('../services/taskService');
  const { executeJob } = require('../lib/job_executor');
  const mig = require('../scripts/taskEmailModeMigrate');

  let pool; let conn;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const SB = 5; const IT = 6; const PLAIN = 7;
  const T_AUTO = 990001; const T_HUMAN = 990002; const T_PLAIN = 990003;
  const USERS = [0, SB, IT, PLAIN];
  const TASKS = [T_AUTO, T_HUMAN, T_PLAIN];
  const SMS_FROM = '2486213656';

  const sends = () => emailService.sendEmail.mock.calls.map((c) => ({ to: c[1].to, subject: c[1].subject }));
  const texts = () => phoneService.sendSms.mock.calls.map((c) => ({ to: c[2], text: c[3] }));
  const reset = () => { emailService.sendEmail.mockClear(); phoneService.sendSms.mockClear(); };
  const setMode = (u, m) => q('UPDATE users SET task_email_mode = ? WHERE user = ?', [m, u]);
  const job = (type, task_id) => executeJob({ id: 1, data: JSON.stringify({ type, task_id }) }, pool);

  async function seedUser(user, name, extra = {}) {
    await q(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles,
                                email, phone, allow_sms, task_remind_freq)
             VALUES (?, ?, 1, ?, 'f', 'l', 'xx', 'authorized', 0, ?, ?, ?, ?, ?)`,
      [user, 'u' + user, name, extra.roles || 'staff', extra.email === undefined ? `u${user}@twin.test` : extra.email,
       extra.phone || null, extra.allow_sms ? 1 : 0, extra.freq === undefined ? 'Monday,Tuesday' : extra.freq]);
  }
  async function seedTask(id, from, to, title) {
    await q(`INSERT INTO tasks (task_id, task_status, task_from, task_to, task_date, task_due, task_start, task_title, task_desc, task_notification, task_last_update)
             VALUES (?, 'Pending', ?, ?, NOW(), CURDATE(), CURDATE(), ?, '', 0, NOW())`, [id, from, to, title]);
  }

  beforeAll(async () => {
    const cfg = { ...TWIN.config, timezone: 'Z' };
    pool = mysql.createPool({ ...cfg, connectionLimit: 4 });
    pool.pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    conn = await mysql.createConnection(cfg);
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    // This twin builds nothing: without ref/database.sql loaded, say so here rather
    // than fail all 17 tests on "Table '….tasks' doesn't exist".
    const [[loaded]] = await conn.query(`SELECT COUNT(*) AS n FROM information_schema.TABLES
                                          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('users', 'tasks', 'app_settings')`);
    if (Number(loaded.n) !== 3) {
      throw new Error('taskEmailMode.mysql: the database is not loaded — run `mysql … <db> < ref/database.sql` first (see this file\'s header)');
    }
    // run 1 must be a real apply
    const [[has]] = await conn.query(`SELECT COUNT(*) AS n FROM information_schema.COLUMNS
                                       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'task_email_mode'`);
    if (Number(has.n)) await conn.query('ALTER TABLE users DROP COLUMN task_email_mode');
    await q('DELETE FROM tasks WHERE task_id IN (?)', [TASKS]);
    await q('DELETE FROM users WHERE user IN (?) OR username = ?', [USERS, 'automations']);
    await q("DELETE FROM app_settings WHERE `key` = 'sms_staff_from'");
    await q("INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES ('sms_staff_from', ?, 0, 1)", [SMS_FROM]);
    // user 0 is the Automations row every from-0 task joins to (getTask's LEFT JOIN users)
    // users.user is AUTO_INCREMENT: an explicit 0 needs NO_AUTO_VALUE_ON_ZERO, or it takes the next id
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE},NO_AUTO_VALUE_ON_ZERO'`);
    await conn.query(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles)
             VALUES (0, 'automations', 1, 'Automations', 'A', 'A', 'AU', 'authorized', 0, 'automation')`);
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await seedUser(SB, 'Shoshana', { phone: '2489654574', allow_sms: 1, freq: 'Sunday,Monday,Tuesday,Wednesday,Thursday,Friday' });
    await seedUser(IT, 'IT', { roles: 'it,admin,su' });
    await seedUser(PLAIN, 'Plain', { freq: '' });
    await seedTask(T_AUTO, 0, SB, 'From automations');
    await seedTask(T_HUMAN, IT, SB, 'From a person');
    await seedTask(T_PLAIN, 0, PLAIN, 'Automations to a NULL-mode user');
  });
  afterAll(async () => {
    if (pool) {
      await q('DELETE FROM tasks WHERE task_id IN (?)', [TASKS]).catch(() => {});
      await q('DELETE FROM tasks WHERE task_title = ?', ['createTask twin']).catch(() => {});
      await q('DELETE FROM users WHERE user IN (?)', [USERS]).catch(() => {});
      await q("DELETE FROM app_settings WHERE `key` = 'sms_staff_from'").catch(() => {});
      await pool.end();
    }
    if (conn) await conn.end();
  });
  beforeEach(reset);

  test('the migration TWICE through the script: varchar(10) NULL / DEFAULT NULL with its comment, every user NULL', async () => {
    const lines = [];
    const r1 = await mig.run(conn, { apply: true, log: (l) => lines.push(l) });
    expect(r1.ok).toBe(true);
    expect(lines.join('\n')).toMatch(/✓ added users\.task_email_mode/);
    const [[c]] = await conn.query(`SELECT COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_COMMENT FROM information_schema.COLUMNS
                                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'task_email_mode'`);
    expect([c.COLUMN_TYPE, c.IS_NULLABLE, c.COLUMN_DEFAULT]).toEqual(['varchar(10)', 'YES', null]);
    expect(c.COLUMN_COMMENT).toMatch(/lib\/taskEmailMode/);
    expect(Number((await q('SELECT COUNT(*) AS n FROM users WHERE task_email_mode IS NOT NULL'))[0].n)).toBe(0);
    const again = [];
    const r2 = await mig.run(conn, { apply: true, log: (l) => again.push(l) });
    expect(r2.ok).toBe(true);
    expect(again.join('\n')).toMatch(/GO — nothing left to do/);
    const chk = [];
    await mig.run(conn, { apply: false, log: (l) => chk.push(l) });
    expect(chk.join('\n')).toMatch(/users\.task_email_mode: present/);
  });

  test('a column that exists WITHOUT its COMMENT is a NO-GO, not "nothing left to do"', async () => {
    await mig.run(conn, { apply: true, log: () => {} });          // present, with its comment
    await conn.query('ALTER TABLE `users` MODIFY COLUMN `task_email_mode` varchar(10) DEFAULT NULL');
    try {
      await expect(mig.run(conn, { apply: false, log: () => {} })).rejects.toThrow(/without its COMMENT/);
      await expect(mig.run(conn, { apply: true, log: () => {} })).rejects.toThrow(/without its COMMENT/);
    } finally {
      await conn.query('ALTER TABLE `users` ' + mig.ADD_COLUMN.replace(/^ADD COLUMN/, 'MODIFY COLUMN'));
    }
    const [[c]] = await conn.query(`SELECT COLUMN_COMMENT FROM information_schema.COLUMNS
                                     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'task_email_mode'`);
    expect(c.COLUMN_COMMENT).toMatch(/^lib\/taskEmailMode:/);
  });

  test('getTask reads a from-0 task as from.id 0 through the users join — the value the gate keys on', async () => {
    const t = await taskService.getTask(pool, T_AUTO);
    expect(t.from.id).toBe(0);
    expect((await taskService.getTask(pool, T_HUMAN)).from.id).toBe(IT);
  });

  describe('notifyAssignment', () => {
    test("'digest': an Automations task sends no email and no text", async () => {
      await setMode(SB, 'digest');
      await taskService.notifyAssignment(pool, await taskService.getTask(pool, T_AUTO));
      expect(sends()).toEqual([]);
      expect(texts()).toEqual([]);
    });

    test("'digest': a task a person gave still emails and texts", async () => {
      await setMode(SB, 'digest');
      await taskService.notifyAssignment(pool, await taskService.getTask(pool, T_HUMAN));
      expect(sends()).toEqual([{ to: `u${SB}@twin.test`, subject: 'New Task Assigned: From a person' }]);
      expect(texts().map((t) => t.to)).toEqual(['2489654574']);
    });

    test("'digest': a TRANSFER of an Automations task still notifies (a person's act)", async () => {
      await setMode(SB, 'digest');
      await taskService.notifyAssignment(pool, await taskService.getTask(pool, T_AUTO), 'transferred to you');
      expect(sends()).toHaveLength(1);
      expect(texts()).toHaveLength(1);
    });

    test("NULL and 'all': an Automations task emails and texts, as before", async () => {
      for (const m of [null, 'all']) {
        reset();
        await setMode(SB, m);
        await taskService.notifyAssignment(pool, await taskService.getTask(pool, T_AUTO));
        expect(sends()).toEqual([{ to: `u${SB}@twin.test`, subject: 'New Task Assigned: From automations' }]);
        expect(texts()).toHaveLength(1);
      }
    });
  });

  describe('due and start reminders (executeJob), mode read when the job fires', () => {
    test.each([['task_due_reminder', 'Task Due Today'], ['task_start_reminder', 'Task Starts Today']])(
      "%s: 'digest' skips an Automations task, sends for a person's task and for NULL",
      async (type, subj) => {
        await setMode(SB, 'digest');
        const r = await job(type, T_AUTO);
        expect(r).toEqual({ skipped: true, reason: 'assignee takes automated tasks in the digest' });
        expect(sends()).toEqual([]);
        expect(texts()).toEqual([]);

        reset();
        const h = await job(type, T_HUMAN);
        expect(h.sent_to).toBe(`u${SB}@twin.test`);
        expect(sends()).toHaveLength(1);
        expect(sends()[0].subject).toContain(`${subj}: From a person`);
        expect(texts()).toHaveLength(1);

        reset();
        await setMode(SB, null);   // switched back after the reminder was scheduled — the job obeys the current value
        const n = await job(type, T_AUTO);
        expect(n.sent_to).toBe(`u${SB}@twin.test`);
        expect(sends()[0].subject).toContain(`${subj}: From automations`);
      });

    test('a NULL-mode user is unaffected by another user being in digest', async () => {
      await setMode(SB, 'digest');
      const r = await job('task_due_reminder', T_PLAIN);
      expect(r.sent_to).toBe(`u${PLAIN}@twin.test`);
    });
  });

  test('createTask end to end: the post-create notice obeys the mode', async () => {
    await setMode(SB, 'digest');
    await taskService.createTask(pool, { from: 0, to: SB, title: 'createTask twin' });
    await taskService.createTask(pool, { from: IT, to: SB, title: 'createTask twin' });
    // bounded wait for the two setImmediate side effects (the person's notice)
    for (let i = 0; i < 100 && emailService.sendEmail.mock.calls.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 200));   // room for a wrongly-sent second email to show
    expect(sends()).toEqual([{ to: `u${SB}@twin.test`, subject: 'New Task Assigned: createTask twin' }]);
  });

  // ── the editors, on the real users row ──────────────────────────────────
  function call(router, method, urlPath, body, { as, roles }) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = pool; next(); });
    app.use(router);
    const token = jwt.sign({ sub: as, username: 'u' + as, user_type: 1, user_auth: 'authorized', roles, aud: 'staff' },
      process.env.JWT_SECRET, { expiresIn: '5m' });
    const headers = { authorization: 'Bearer ' + token };
    if (method !== 'GET') headers['content-type'] = 'application/json';
    if (roles.includes('su')) headers['x-su-elevation'] = require('../lib/auth.superuser').mintElevationToken(as);
    return new Promise((resolve, reject) => {
      const server = app.listen(0, () => {
        const payload = JSON.stringify(body);
        const req = http.request({ port: server.address().port, path: urlPath, method, headers }, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }); });
        });
        req.on('error', (e) => { server.close(); reject(e); });
        if (method !== 'GET') req.write(payload);
        req.end();
      });
    });
  }
  const mode = async (u) => (await q('SELECT task_email_mode AS m FROM users WHERE user = ?', [u]))[0].m;

  describe('POST /api/auth/update-profile', () => {
    const profile = require('../routes/auth.profile');
    const body = (extra) => ({ user_fname: 'Shoshana', user_lname: 'B', username: 'u5', email: 'u5@twin.test',
      phone: '2489654574', allow_sms: 1, task_remind_freq: 'Monday,Tuesday', ...extra });
    const post = (b) => call(profile, 'POST', '/api/auth/update-profile', b, { as: SB, roles: ['staff'] });

    test("writes 'digest', and 'all' / '' back to NULL; the response row carries it", async () => {
      await setMode(SB, null);
      const r = await post(body({ task_email_mode: 'digest' }));
      expect(r.status).toBe(200);
      expect(r.body.user.task_email_mode).toBe('digest');
      expect(await mode(SB)).toBe('digest');
      expect((await post(body({ task_email_mode: 'all' }))).status).toBe(200);
      expect(await mode(SB)).toBeNull();
      await setMode(SB, 'digest');
      expect((await post(body({ task_email_mode: '' }))).status).toBe(200);
      expect(await mode(SB)).toBeNull();
    });

    test('a body without the key leaves the column as it is (an old cached client)', async () => {
      await setMode(SB, 'digest');
      expect((await post(body({}))).status).toBe(200);
      expect(await mode(SB)).toBe('digest');
    });

    test("refuses 'digest' with no Task Reminder Day — sent, or stored and the days cleared", async () => {
      await setMode(SB, null);
      const r = await post(body({ task_email_mode: 'digest', task_remind_freq: '' }));
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/at least one Task Reminder Day/);
      expect(await mode(SB)).toBeNull();
      await setMode(SB, 'digest');
      const r2 = await post(body({ task_remind_freq: '' }));
      expect(r2.status).toBe(400);
      expect((await q('SELECT task_remind_freq AS f FROM users WHERE user = ?', [SB]))[0].f).toBe('Monday,Tuesday');
    });

    test('refuses an unknown value, nothing written', async () => {
      await setMode(SB, null);
      const r = await post(body({ task_email_mode: 'none' }));
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/"all" or "digest"/);
      expect(await mode(SB)).toBeNull();
    });
  });

  describe('PATCH /api/admin/users/:id', () => {
    const admin = require('../routes/admin.users');
    const patch = (u, b) => call(admin, 'PATCH', `/api/admin/users/${u}`, b, { as: IT, roles: ['it', 'admin', 'su'] });

    test("an SU sets 'digest' and back; GET lists the column", async () => {
      await setMode(SB, null);
      const r = await patch(SB, { task_email_mode: 'digest' });
      expect([r.status, r.body.updated]).toEqual([200, ['task_email_mode']]);
      expect(await mode(SB)).toBe('digest');
      expect((await patch(SB, { task_email_mode: 'all' })).status).toBe(200);
      expect(await mode(SB)).toBeNull();
      const list = await call(admin, 'GET', '/api/admin/users', {}, { as: IT, roles: ['it', 'admin', 'su'] });
      expect(list.status).toBe(200);
      expect(list.body.users.find((u) => u.user === SB)).toHaveProperty('task_email_mode', null);
    });

    test("refuses 'digest' while the user has no Task Reminder Day; refuses an unknown value", async () => {
      const r = await patch(PLAIN, { task_email_mode: 'digest' });
      expect(r.status).toBe(400);
      expect(r.body.message).toMatch(/at least one Task Reminder Day/);
      expect(await mode(PLAIN)).toBeNull();
      const bad = await patch(SB, { task_email_mode: 1 });
      expect(bad.status).toBe(400);
    });
  });
});
