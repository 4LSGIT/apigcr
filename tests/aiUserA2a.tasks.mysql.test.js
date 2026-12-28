// tests/aiUserA2a.tasks.mysql.test.js
//
// AI user A2a on real MySQL: a hidden AI user (lib/userKind.js) is named on
// no task. The REAL services/taskService.js, routes/api.tasks.js behind the
// REAL staff gate, and lib/internal_functions/db.js update_db, on a pool.
//
// Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
// production proxy port; tests/helpers/twinUrl.js judges it). Give it its OWN
// database (yc_a2a_tasks_test): it drops and rebuilds tasks, log,
// scheduled_jobs, app_settings, mail_messages, events (production DDL from
// ref/database.sql) and small hand-built users, contacts, cases and
// jwt_api_audit_log, which sibling twins build too. It needs the server's
// named time zones (the log row is dated with CONVERT_TZ) and changes no
// server global. No name or address here is real.
//
// What it pins on the engine (a stand-in database cannot):
//   - the kind read with real rows: mysql2 hands user_type and ai_as_staff
//     back as numbers, and isHiddenAi judges them;
//   - createTask, updateTask and transferTask refuse the hidden AI user as
//     holder, and the first two as sender, with status 400, and no row is
//     written or changed; the AI user shown as staff, a switched-off AI user
//     shown as staff, a switched-off person and (create) an id no row holds
//     are stored as before;
//   - JUDGED IS STORED. taskService.taskUserId is the one reading of a user
//     id, and every writer binds the integer it read. Over a table of more
//     than a hundred values (numbers the engine rounds, exponents, long
//     fractions, lists, white space of every kind, ids above the column),
//     through createTask's holder and sender, updateTask's two, transferTask
//     and update_db's two: a value that is accepted is read back from the row
//     and equals the id the resolver returned; a value that is refused leaves
//     no row, or the row as it was. tasks.task_to / task_from are the
//     production columns (tinyint unsigned, built from ref/database.sql). The
//     same table is also written RAW to a task, to show what the engine
//     would have stored: dozens of the refused spellings land on user 20;
//   - the table is run twice: with user 20 a hidden AI user (nothing may
//     land on it) and with user 20 shown as staff (what is accepted is
//     stored as 20, exactly);
//   - update_db refuses task_to / task_from naming the hidden AI user inside
//     its transaction and leaves the row as it was;
//   - a task that already holds the hidden AI user is still completed,
//     reopened and edited;
//   - the three routes answer 400 with the plain sentence for a person's own
//     request.
//
// Run (three ways: the URL unset, a URL the gate refuses, the scratch server):
//   npx jest --runTestsByPath tests/aiUserA2a.tasks.mysql.test.js --runInBand
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3999/yc_a2a_tasks npx jest --runTestsByPath tests/aiUserA2a.tasks.mysql.test.js --runInBand
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_a2a_tasks_test npx jest --runTestsByPath tests/aiUserA2a.tasks.mysql.test.js --runInBand
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'ai-user-a2a-mysql-test-secret';

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({ ok: true })) }));

const mysql = require('mysql2/promise');
const express = require('express');
const jwt = require('jsonwebtoken');

const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const { withTransaction } = require('../lib/withTransaction');
const K = require('../lib/userKind');
const taskService = require('../services/taskService');

// The URL is judged ONCE, here; refused, the suite is skipped: no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[aiUserA2a.tasks.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const PROD = ['tasks', 'log', 'scheduled_jobs', 'app_settings', 'mail_messages', 'events'];
const HAND = ['users', 'contacts', 'cases', 'jwt_api_audit_log'];

const AUTOMATION = 0, PERSON = 5, ACTOR = 6, PERSON_OFF = 8, AI_HIDDEN = 20, AI_SHOWN = 21, AI_SHOWN_OFF = 22, NOBODY = 77;
const FOR = 'That user cannot be given tasks.';
const FROM = 'That user cannot be the sender of a task.';

d('AI user A2a on real MySQL: a hidden AI user is named on no task', () => {
  let pool; let server; let base;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const flush = (ms = 120) => new Promise((r) => setTimeout(r, ms));
  const count = async () => Number((await q('SELECT COUNT(*) AS n FROM tasks'))[0].n);
  const row = async (id) => (await q('SELECT task_to, task_from, task_title, task_status FROM tasks WHERE task_id = ?', [id]))[0];
  const refusal = async (promise) => { try { await promise; return null; } catch (e) { return [e.status, e.message]; } };
  const make = async (over = {}) => (await taskService.createTask(pool, { from: ACTOR, to: PERSON, title: 'A made-up task', send_assignment_email: false, ...over })).task_id;

  beforeAll(async () => {
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user, password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${TWIN.config.database}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 6, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);
    await build(pool, PROD);
    for (const t of HAND) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await q(`CREATE TABLE users (user tinyint NOT NULL PRIMARY KEY, user_name varchar(100), username varchar(100),
      user_type tinyint(1) NOT NULL DEFAULT 1, ai_as_staff tinyint(1) NOT NULL DEFAULT 0, user_auth varchar(20) NOT NULL, roles varchar(100) NOT NULL DEFAULT '',
      email varchar(255), phone varchar(30), allow_sms tinyint(1) NOT NULL DEFAULT 0,
      task_email_mode varchar(10) DEFAULT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`);
    await q(`INSERT INTO users (user, user_name, username, user_type, ai_as_staff, user_auth, roles) VALUES
      (${AUTOMATION}, 'Automation', 'automations', 0, 0, 'authorized', 'automation'),
      (${PERSON}, 'Made Up Five', 'five', 1, 0, 'authorized', 'staff'),
      (${ACTOR}, 'Made Up Six', 'six', 1, 0, 'authorized', 'staff'),
      (${PERSON_OFF}, 'Switched Off', 'off', 1, 0, 'disabled', 'staff'),
      (${AI_HIDDEN}, 'Hidden Helper', 'ai-hidden', 2, 0, 'authorized', 'staff'),
      (${AI_SHOWN}, 'Shown Helper', 'ai-shown', 2, 1, 'authorized', 'staff'),
      (${AI_SHOWN_OFF}, 'Shown Helper Off', 'ai-shown-off', 2, 1, 'disabled', 'staff')`);
    await q('CREATE TABLE contacts (contact_id int PRIMARY KEY, contact_name varchar(255)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci');
    await q('CREATE TABLE cases (case_id varchar(20) PRIMARY KEY, case_number varchar(50), case_number_full varchar(50)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci');
    await q(`CREATE TABLE jwt_api_audit_log (
      id bigint NOT NULL AUTO_INCREMENT PRIMARY KEY, route varchar(255) NOT NULL, method varchar(10) NOT NULL,
      headers json DEFAULT NULL, query_params json DEFAULT NULL, body json DEFAULT NULL,
      ip_address varchar(45) DEFAULT NULL, user_agent varchar(255) DEFAULT NULL, auth_type varchar(20) DEFAULT NULL,
      username varchar(255) DEFAULT NULL, auth_status varchar(20) DEFAULT NULL,
      created_at timestamp NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`);

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(require('../routes/api.tasks'));
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    await flush();
    if (server) await new Promise((r) => server.close(r));
    if (!pool) return;
    await pool.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of [...PROD, ...HAND]) await pool.query(`DROP TABLE IF EXISTS \`${t}\``);
    await pool.end();
  });

  beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
  afterEach(async () => { await flush(); jest.restoreAllMocks(); });

  test('the kind read: numbers come back from the engine, and only the hidden AI user is picked', async () => {
    const rows = await q('SELECT user, user_type, ai_as_staff FROM users WHERE user IN (?, ?, ?, ?, ?, ?, ?) ORDER BY user', [AUTOMATION, PERSON, ACTOR, PERSON_OFF, AI_HIDDEN, AI_SHOWN, AI_SHOWN_OFF]);
    expect(rows.every((r) => typeof r.user_type === 'number' && typeof r.ai_as_staff === 'number')).toBe(true);
    expect(rows.filter((r) => K.isHiddenAi(r)).map((r) => r.user)).toEqual([AI_HIDDEN]);
    expect([...await taskService.hiddenAiAmong(pool, [AUTOMATION, PERSON, PERSON_OFF, AI_HIDDEN, AI_SHOWN, AI_SHOWN_OFF, NOBODY, AI_HIDDEN])]).toEqual([AI_HIDDEN]);
    expect((await taskService.hiddenAiAmong(pool, [null, 0, -1, 1.5, NaN])).size).toBe(0);
  });

  describe('createTask', () => {
    test.each([['a number', AI_HIDDEN], ['digits', String(AI_HIDDEN)], ['an array of one', [AI_HIDDEN]]])('the hidden AI user as holder (%s): 400, no row', async (_n, to) => {
      const before = await count();
      expect(await refusal(make({ to }))).toEqual([400, FOR]);
      expect(await count()).toBe(before);
    });

    test('the hidden AI user as sender: 400, no row; as both, the holder is what is said', async () => {
      const before = await count();
      expect(await refusal(make({ from: AI_HIDDEN }))).toEqual([400, FROM]);
      expect(await refusal(make({ from: AI_HIDDEN, to: AI_HIDDEN }))).toEqual([400, FOR]);
      expect(await count()).toBe(before);
    });

    test('the actor: a hidden AI user is the sender of a task it makes itself; named by another actor, or with nobody acting, it is refused', async () => {
      expect(await row(await make({ from: AI_HIDDEN, actor: AI_HIDDEN }))).toMatchObject({ task_to: PERSON, task_from: AI_HIDDEN });
      const before = await count();
      for (const actor of [ACTOR, AI_SHOWN, 0, null, undefined]) expect([String(actor), await refusal(make({ from: AI_HIDDEN, actor }))]).toEqual([String(actor), [400, FROM]]);
      expect(await refusal(make({ from: AI_HIDDEN, to: AI_HIDDEN, actor: AI_HIDDEN }))).toEqual([400, FOR]);
      expect(await count()).toBe(before);
    });

    test.each([['the AI user shown as staff', AI_SHOWN], ['an AI user shown as staff that is switched off', AI_SHOWN_OFF], ['a switched-off person', PERSON_OFF], ['an id no row holds', NOBODY], ['a person', PERSON]])(
      'unchanged or allowed: %s is stored as holder, and as sender', async (_n, id) => {
        expect(await row(await make({ to: id }))).toMatchObject({ task_to: id, task_from: ACTOR });
        expect(await row(await make({ from: id }))).toMatchObject({ task_to: PERSON, task_from: id });
      });

    test('the automations user as sender, and no sender at all (the holder is the sender)', async () => {
      expect(await row(await make({ from: 0 }))).toMatchObject({ task_from: 0 });
      expect(await row(await make({ from: undefined, to: AI_SHOWN }))).toMatchObject({ task_to: AI_SHOWN, task_from: AI_SHOWN });
    });

    test('the automations user as sender is the integer 0 with nobody acting; digits a template resolved to are a user id for holder and sender', async () => {
      expect(await row(await make({ from: 0, actor: null }))).toMatchObject({ task_to: PERSON, task_from: 0 });
      expect(await row(await make({ from: '', actor: null }))).toMatchObject({ task_to: PERSON, task_from: 0 });
      expect(await row(await make({ to: String(PERSON), from: String(ACTOR) }))).toMatchObject({ task_to: PERSON, task_from: ACTOR });
      expect(await row(await make({ to: ` ${AI_SHOWN}\t`, from: [String(PERSON_OFF)] }))).toMatchObject({ task_to: AI_SHOWN, task_from: PERSON_OFF });
    });
  });

  // ── judged is stored ───────────────────────────────────────────────────────
  // Every value here is aimed at user 20 or at the edges of the column.
  const FUZZ = [
    '20.5', '19.5', 19.5, 20.5, 20.4, 19.6, '20.4999999999999999999', '20.49999999999999999999999', '19.50000000000000000001', '19.4999999999999999999999',
    '204999999999999999999e-19', '2.04999999999999999999e1', '1.95e1', '205e-1', '2e1', '.2e2', '0.2e2', '200e-1', '20e0', '+20', ' 20', '\t20', '\n20', '\r\n20', '\u00a020', '\ufeff20', '20\u00a0', '20\u0000', '\u000020',
    '00000000020', '20 ', '20x', '2 0', '0x14', "x'14'", '1e400', '276', 276, 1e9, '1e9', -236, '-236', '4294967316', '18446744073709551636', '1.8446744073709551636e19', 255.4, '255', 256 + 20, '\uff11\uff12', '\u0662\u0660', true, false, null,
    ['20x'], [20.4], ['2e1'], [true], [[20]], [' 20'], ['20.0'], [19.6], ['19.6'], [[['20x']]], [null], [],
    '20e', '20e+', '20.', '.', 'e1', '2e1e1', '20d0', '2E1', '20,5', '1_9', '19.9', '19.99999999999999999', '20.4e0', '204e-1', '2049e-2', '20.49', '2050e-2', '19.5e0', '195e-1', '1950e-2',
    '020.4', '2.049e1', '2.05e1', '0.0000000000000000000000000000002e32', '2000000000000000000000000000000e-29', 'Infinity', 'NaN', '-0', '0.5', '.5', '0.49999999999999999999',
    20, '20', ' 20 ', '020', [20], ['20'], [' 20\t'], 0, '0', '', undefined, 127, '127', 128, '128', -1, { user: 20 }, { user_type: 2 }, [5, 20], 'words', '20.0', ' 20x', '  ',
  ];
  const show = (v) => (v === undefined ? 'undefined' : JSON.stringify(v)) + (typeof v === 'string' ? '' : ` (${Array.isArray(v) ? 'list' : typeof v})`);
  const id = (v, o) => taskService.taskUserId(v, o);
  const HAS_ROW = new Set([AUTOMATION, PERSON, ACTOR, PERSON_OFF, AI_HIDDEN, AI_SHOWN, AI_SHOWN_OFF]);
  const fns = require('../lib/internal_functions');
  // Each writer: how it is called with the value, and the id the resolver says it should store (null = it must refuse).
  const WRITERS = [
    ['createTask to', null, (v) => make({ to: v }), 'task_to', (v) => (id(v) > 0 ? id(v) : null)],
    ['createTask from', null, (v) => make({ from: v }), 'task_from', (v) => (v == null ? PERSON : v === '' ? 0 : id(v))],
    ['updateTask task_to', 'row', (v, t) => taskService.updateTask(pool, t, { task_to: v }, ACTOR), 'task_to', (v) => id(v)],
    ['updateTask task_from', 'row', (v, t) => taskService.updateTask(pool, t, { task_from: v }, ACTOR), 'task_from', (v) => id(v)],
    ['transferTask', 'row', (v, t) => taskService.transferTask(pool, t, v, ACTOR), 'task_to', (v) => (HAS_ROW.has(id(v)) ? id(v) : null)],
    ['update_db task_to', 'row', (v, t) => fns.update_db({ table: 'tasks', set: { task_to: v }, where_column: 'task_id', where_value: t }, pool), 'task_to', (v) => (v === undefined ? null : id(v, { list: false, trim: false }))],
    ['update_db task_from', 'row', (v, t) => fns.update_db({ table: 'tasks', set: { task_from: v }, where_column: 'task_id', where_value: t }, pool), 'task_from', (v) => (v === undefined ? null : id(v, { list: false, trim: false }))],
  ];
  // One pass of the table through one writer. Returns what was wrong (nothing, when all is well) and how many were stored.
  async function pass([name, needsRow, call, col, want], hiddenIs) {
    const wrong = []; let stored = 0;
    for (const v of FUZZ) {
      const expected = want(v);
      const t = needsRow ? await make() : null;
      const before = needsRow ? await row(t) : await count();
      let made; let threw = null;
      try { made = await call(v, t); } catch (e) { threw = e; }
      await flush(5);
      if (threw) {
        const after = needsRow ? await row(t) : await count();
        if (JSON.stringify(after) !== JSON.stringify(before)) wrong.push(`${name} ${show(v)}: refused, yet something was written`);
        if (expected !== null && expected !== hiddenIs) wrong.push(`${name} ${show(v)}: refused (${threw.message}), expected ${expected} stored`);
        continue;
      }
      const got = (await row(needsRow ? t : made))[col];
      stored++;
      if (expected === null) wrong.push(`${name} ${show(v)}: stored ${got}, and the resolver reads no id in it`);
      else if (got !== expected) wrong.push(`${name} ${show(v)}: stored ${got}, judged ${expected}`);
      if (got === hiddenIs) wrong.push(`${name} ${show(v)}: the hidden AI user was stored`);
    }
    return { wrong, stored };
  }

  describe('judged is stored: every writer, over the table', () => {
    test('the table is the size it says, and the columns are production\'s', async () => {
      expect(FUZZ.length).toBeGreaterThanOrEqual(118);
      const cols = await q("SELECT COLUMN_NAME AS c, COLUMN_TYPE AS t, IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tasks' AND COLUMN_NAME IN ('task_to', 'task_from') ORDER BY COLUMN_NAME");
      expect(cols.map((r) => [r.c, r.t, r.n])).toEqual([['task_from', 'tinyint unsigned', 'NO'], ['task_to', 'tinyint unsigned', 'NO']]);
    });

    test('which values of the table read as a user id, written out: nothing else does', () => {
      const reads = FUZZ.filter((v) => id(v) !== null).map((v) => [show(v), id(v)]);
      expect(reads).toEqual([['" 20"', 20], ['"\\t20"', 20], ['"20 "', 20], ['[" 20"] (list)', 20], ['20 (number)', 20], ['"20"', 20], ['" 20 "', 20], ['"020"', 20], ['[20] (list)', 20], ['["20"] (list)', 20], ['[" 20\\t"] (list)', 20],
        ['0 (number)', 0], ['"0"', 0], ['127 (number)', 127], ['"127"', 127]]);
      const plain = FUZZ.filter((v) => id(v, { list: false, trim: false }) !== null).map(show);
      expect(plain).toEqual(['20 (number)', '"20"', '"020"', '0 (number)', '"0"', '127 (number)', '"127"']);
    });

    test('what the engine does with each value when it is bound RAW: dozens that the resolver refuses are stored as user 20', async () => {
      const t = await make();
      const lands = []; const agree = [];
      for (const v of FUZZ) {
        if (v === undefined) continue;
        let got = 'error';
        try { await q('UPDATE tasks SET task_from = ? WHERE task_id = ?', [ACTOR, t]); await q('UPDATE tasks SET task_from = ? WHERE task_id = ?', [v, t]); got = (await row(t)).task_from; } catch (_) { got = 'error'; }
        if (got === AI_HIDDEN && id(v) === null) lands.push(show(v));
        // a value the resolver reads an id in is one the engine reads the same id in
        if (id(v) !== null && got !== id(v)) agree.push(`${show(v)}: engine ${got}, resolver ${id(v)}`);
      }
      expect(agree).toEqual([]);
      expect(lands.length).toBeGreaterThanOrEqual(40);
      for (const v of ['"20.4999999999999999999"', '"204999999999999999999e-19"', '"2.04999999999999999999e1"', '["20x"] (list)', '[20.4] (list)', '["2e1"] (list)', '["20.0"] (list)', '[[["20x"]]] (list)', '"20x"', '"2e1"']) {
        expect(lands).toContain(v);
      }
      expect((await q('SELECT 276 AS v'))[0].v).toBe(276);
      await q('UPDATE tasks SET task_from = ? WHERE task_id = ?', [276, t]);
      expect((await row(t)).task_from).toBe(255);   // an id above the column is stored as another number
    });

    test.each(WRITERS.map((w) => [w[0], w]))('%s, with user 20 a hidden AI user: nothing lands on it; what is stored is what was judged; what is refused wrote nothing', async (_n, w) => {
      const r = await pass(w, AI_HIDDEN);
      expect(r.wrong).toEqual([]);
      expect(r.stored).toBeGreaterThanOrEqual(w[0].startsWith('update_db') ? 4 : w[0] === 'createTask from' ? 7 : 2);
    }, 120000);

    test.each(WRITERS.map((w) => [w[0], w]))('%s, with user 20 shown as staff: every accepted spelling is stored as the id judged', async (_n, w) => {
      await q('UPDATE users SET ai_as_staff = 1 WHERE user = ?', [AI_HIDDEN]);
      try {
        const r = await pass(w, null);
        expect(r.wrong).toEqual([]);
        expect(r.stored).toBeGreaterThanOrEqual(w[0].startsWith('update_db') ? 7 : 12);
      } finally {
        await q('UPDATE users SET ai_as_staff = 0 WHERE user = ?', [AI_HIDDEN]);
      }
      expect([...await taskService.hiddenAiAmong(pool, [AI_HIDDEN])]).toEqual([AI_HIDDEN]);
    }, 120000);
  });

  describe('updateTask', () => {
    test.each([['holder', { task_to: AI_HIDDEN }, FOR], ['holder as digits', { task_to: ` ${AI_HIDDEN} ` }, FOR], ['holder as an array of one', { task_to: [AI_HIDDEN] }, FOR],
      ['sender', { task_from: AI_HIDDEN }, FROM], ['sender beside a person as holder', { task_to: PERSON_OFF, task_from: AI_HIDDEN }, FROM], ['holder beside a title', { task_title: 'Other words', task_to: AI_HIDDEN }, FOR]])(
      'the hidden AI user as %s: 400, the row is as it was', async (_n, fields, message) => {
        const id = await make();
        expect(await refusal(taskService.updateTask(pool, id, fields, ACTOR))).toEqual([400, message]);
        expect(await row(id)).toMatchObject({ task_to: PERSON, task_from: ACTOR, task_title: 'A made-up task' });
      });

    test('the acting user may name itself as sender; another actor, or none, may not', async () => {
      const id = await make();
      await taskService.updateTask(pool, id, { task_from: AI_HIDDEN }, AI_HIDDEN);
      expect(await row(id)).toMatchObject({ task_to: PERSON, task_from: AI_HIDDEN });
      await q('UPDATE tasks SET task_from = ? WHERE task_id = ?', [ACTOR, id]);
      for (const acting of [ACTOR, 0, undefined]) expect([String(acting), await refusal(taskService.updateTask(pool, id, { task_from: AI_HIDDEN }, acting))]).toEqual([String(acting), [400, FROM]]);
      expect(await refusal(taskService.updateTask(pool, id, { task_to: AI_HIDDEN }, AI_HIDDEN))).toEqual([400, FOR]);
      expect(await row(id)).toMatchObject({ task_to: PERSON, task_from: ACTOR });
    });

    test('allowed as before: the AI user shown as staff, a switched-off person, an id no row holds, the automations user as sender', async () => {
      const id = await make();
      await taskService.updateTask(pool, id, { task_to: AI_SHOWN, task_from: PERSON_OFF }, ACTOR);
      expect(await row(id)).toMatchObject({ task_to: AI_SHOWN, task_from: PERSON_OFF });
      await taskService.updateTask(pool, id, { task_to: [NOBODY], task_from: 0 }, ACTOR);
      expect(await row(id)).toMatchObject({ task_to: NOBODY, task_from: 0 });
    });

    test.each([['words', 'somebody'], ['digits then words', `${AI_HIDDEN}x`], ['a fraction', AI_HIDDEN + 0.4], ['a list', [PERSON, AI_HIDDEN]], ['an object', { task_title: 'x', task_to: AI_HIDDEN }], ['true', true], ['null', null]])(
      'a holder or sender that is not a user id (%s): 400, nothing bound, the row is as it was', async (_n, v) => {
        const id = await make();
        expect(await refusal(taskService.updateTask(pool, id, { task_to: v }, ACTOR))).toEqual([400, 'updateTask: task_to must be a user id']);
        expect(await refusal(taskService.updateTask(pool, id, { task_from: v }, ACTOR))).toEqual([400, 'updateTask: task_from must be a user id']);
        expect(await row(id)).toMatchObject({ task_to: PERSON, task_from: ACTOR, task_title: 'A made-up task' });
      });
  });

  describe('transferTask', () => {
    test.each([['a number', AI_HIDDEN], ['digits', String(AI_HIDDEN)], ['an array of one', [AI_HIDDEN]]])('to the hidden AI user (%s): 400, the holder stays', async (_n, to) => {
      const id = await make();
      expect(await refusal(taskService.transferTask(pool, id, to, ACTOR))).toEqual([400, FOR]);
      expect((await row(id)).task_to).toBe(PERSON);
    });

    test.each([['the AI user shown as staff', AI_SHOWN], ['a switched-off person', PERSON_OFF]])('%s receives the task', async (_n, to) => {
      const id = await make();
      const out = await taskService.transferTask(pool, id, to, ACTOR);
      expect([out.to.id, (await row(id)).task_to]).toEqual([to, to]);
    });

    test.each([['a value the engine compares as user 20', `${AI_HIDDEN}x`], ['an object: the engine wrote user 0', { user: AI_HIDDEN }], ['an object naming a kind', { user_type: 2 }], ['a fraction', AI_SHOWN + 0.4], ['true', true]])(
      'a holder that is not a user id (%s): 400, the holder stays', async (_n, to) => {
        const id = await make();
        expect(await refusal(taskService.transferTask(pool, id, to, ACTOR))).toEqual([400, 'transferTask: to must be a user id']);
        expect((await row(id)).task_to).toBe(PERSON);
      });

    test('an id no row holds is "not found", as before', async () => {
      const id = await make();
      expect(await refusal(taskService.transferTask(pool, id, NOBODY, ACTOR))).toEqual([undefined, `User ${NOBODY} not found`]);
    });
  });

  describe('update_db', () => {
    const run = (id, set) => fns.update_db({ table: 'tasks', set, where_column: 'task_id', where_value: id }, pool);

    test.each([['holder', { task_to: AI_HIDDEN }], ['sender', { task_from: AI_HIDDEN }], ['holder as digits', { task_to: String(AI_HIDDEN) }], ['holder beside a title', { task_title: 'Other words', task_to: AI_HIDDEN }]])(
      'the hidden AI user as %s is refused, and the row is as it was', async (_n, set) => {
        const id = await make();
        await expect(run(id, set)).rejects.toThrow('names a user that cannot be named on a task');
        expect(await row(id)).toMatchObject({ task_to: PERSON, task_from: ACTOR, task_title: 'A made-up task' });
      });

    test.each([['a value the engine rounds to user 20', `${AI_HIDDEN}.0`], ['a long fraction', `${AI_HIDDEN}.4999999999999999999`], ['an exponent', '204999999999999999999e-19'], ['digits after a space', ` ${AI_HIDDEN}`]])(
      '%s is not a user id to a generic write: refused, the row is as it was', async (_n, v) => {
        const id = await make();
        await expect(run(id, { task_to: v })).rejects.toThrow('update_db: tasks task_to must be a user id');
        await expect(run(id, { task_from: v })).rejects.toThrow('update_db: tasks task_from must be a user id');
        expect(await row(id)).toMatchObject({ task_to: PERSON, task_from: ACTOR });
      });

    test('the AI user shown as staff, a switched-off person and a write that names nobody pass', async () => {
      const id = await make();
      await run(id, { task_to: AI_SHOWN, task_from: PERSON_OFF });
      await run(id, { task_title: 'Other words' });
      expect(await row(id)).toMatchObject({ task_to: AI_SHOWN, task_from: PERSON_OFF, task_title: 'Other words' });
    });
  });

  test('a task that already holds the hidden AI user is still edited, completed and reopened', async () => {
    const id = await make();
    await q('UPDATE tasks SET task_to = ?, task_from = ? WHERE task_id = ?', [AI_HIDDEN, AI_HIDDEN, id]);
    await taskService.updateTask(pool, id, { task_title: 'Other words' }, ACTOR);
    await taskService.completeTask(pool, id, ACTOR, {});
    expect(await row(id)).toMatchObject({ task_to: AI_HIDDEN, task_from: AI_HIDDEN, task_title: 'Other words', task_status: 'Completed' });
    await taskService.reopenTask(pool, id, ACTOR);
    expect((await row(id)).task_status).toBe('Pending');
  });

  describe('a person\'s own request, through the routes', () => {
    const OWN = () => jwt.sign({ sub: ACTOR, username: 'six', user_type: 1, user_auth: 'authorized', aud: 'staff', roles: ['staff'], ver: parseInt(process.env.JWT_VERSION || 1) }, process.env.JWT_SECRET, { expiresIn: '5m' });
    const send = async (method, path, body) => {
      const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWN()}` }, body: JSON.stringify(body) });
      return { status: r.status, json: await r.json() };
    };
    const SAID = { status: 400, json: { status: 'error', message: FOR } };

    test('create, change and transfer naming the hidden AI user: 400 with the plain sentence, nothing stored', async () => {
      const id = await make();
      const before = await count();
      expect(await send('POST', '/api/tasks', { to: AI_HIDDEN, title: 'A made-up task' })).toEqual(SAID);
      expect(await send('PATCH', `/api/tasks/${id}`, { task_to: AI_HIDDEN })).toEqual(SAID);
      expect(await send('PATCH', `/api/tasks/${id}/transfer`, { to: AI_HIDDEN })).toEqual(SAID);
      expect(await send('PATCH', `/api/tasks/${id}`, { task_from: AI_HIDDEN })).toEqual({ status: 400, json: { status: 'error', message: FROM } });
      expect(await count()).toBe(before);
      expect(await row(id)).toMatchObject({ task_to: PERSON, task_from: ACTOR });
    });

    test('a hidden AI user signed in as itself makes a task under its own name; a person naming it as sender is refused', async () => {
      // nothing makes such a token yet: it stands for a connection that acts as an AI user
      const asHidden = jwt.sign({ sub: AI_HIDDEN, username: 'ai-hidden', user_type: 2, user_auth: 'authorized', aud: 'staff', roles: ['staff'], ver: parseInt(process.env.JWT_VERSION || 1) }, process.env.JWT_SECRET, { expiresIn: '5m' });
      const r = await fetch(base + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${asHidden}` }, body: JSON.stringify({ to: PERSON, title: 'A made-up task', send_assignment_email: false }) });
      const made = await r.json();
      expect(r.status).toBe(200);
      expect(await row(made.task_id)).toMatchObject({ task_to: PERSON, task_from: AI_HIDDEN });
      const id = await make();
      expect(await send('PATCH', `/api/tasks/${id}`, { task_from: AI_HIDDEN })).toEqual({ status: 400, json: { status: 'error', message: FROM } });
    });

    test('the same three naming the AI user shown as staff, and a switched-off person: done', async () => {
      const made = await send('POST', '/api/tasks', { to: AI_SHOWN, title: 'A made-up task', send_assignment_email: false });
      expect(made.status).toBe(200);
      expect(await row(made.json.task_id)).toMatchObject({ task_to: AI_SHOWN, task_from: ACTOR });
      expect((await send('PATCH', `/api/tasks/${made.json.task_id}`, { task_to: PERSON_OFF })).status).toBe(200);
      expect((await send('PATCH', `/api/tasks/${made.json.task_id}/transfer`, { to: AI_SHOWN })).status).toBe(200);
      expect((await row(made.json.task_id)).task_to).toBe(AI_SHOWN);
    });
  });
});
