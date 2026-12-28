// tests/tasksConnectionGuards.test.js
//
// The staff task routes under a connected AI app that holds `write` (MCP OAuth P3) and under a sealed code
// run, driven through the REAL route, the REAL staff gate and the REAL services/taskService.js — nothing of
// the service is mocked, because the first thing held here was invisible to a suite that mocks it:
//
//   1. a connection sets no status through the generic change. `PATCH /api/tasks/:id {task_status:'Deleted'}`
//      is a delete that skips the reminders, the history row and the notice; taskService.updateTask takes the
//      field from anyone. For a connection the route refuses the body (400) and no statement is written. A
//      person's own request and a sealed run are unchanged: the same body reaches the UPDATE. The same holds
//      for a holder (`task_to`: a holder changes by transfer) and a sender (`task_from`). A transfer notifies
//      the new holder only, so it is not held to rule 2.
//   2. a change, a completion or a reopening can mail the task's CURRENT sender and holder. For a connection
//      and for a run both must be active staff (user 0, the app itself, excepted), or the request is a 400 and
//      nothing is written. A task that does not exist keeps the service's 404. A person's own request is not
//      looked at.
//
// The database is a stand-in that answers the service's reads from two small tables and records every
// statement. User 5 and user 6 are active staff, user 8 is switched off, user 77 has no row. No name, address
// or token here is real.
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'task-connection-guards-test-secret';

const express = require('express');
const jwt = require('jsonwebtoken');

const USERS = { 5: { user: 5, user_name: 'Made Up Five', user_auth: 'authorized', user_type: 1 }, 6: { user: 6, user_name: 'Made Up Six', user_auth: 'authorized', user_type: 1 }, 8: { user: 8, user_name: 'Switched Off', user_auth: 'disabled', user_type: 1 } };
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

describe('the task routes with the real task service', () => {
  let tasks; let writes; let reads; let notified;
  const db = {
    async query(sql, params = []) {
      const f = flat(sql);
      if (f === 'SELECT task_from, task_to FROM tasks WHERE task_id = ? LIMIT 1') { reads.push(f); const t = tasks[params[0]]; return [t ? [{ task_from: t.task_from, task_to: t.task_to }] : [], []]; }
      if (f.startsWith('SELECT user, user_name FROM users WHERE user = ? AND user_auth LIKE \'authorized%\' AND (user_type <> 0 AND (user_type <> 2 OR ai_as_staff = 1))')) { const u = USERS[params[0]]; return [u && u.user_auth === 'authorized' ? [{ user: u.user, user_name: u.user_name }] : [], []]; }
      if (f.startsWith('SELECT t.*, uf.user AS from_id')) {
        const t = tasks[params[0]]; if (!t) return [[], []];
        const uf = USERS[t.task_from]; const ut = USERS[t.task_to];
        return [[{ ...t, from_id: uf ? uf.user : null, from_name: uf ? uf.user_name : null, to_id: ut ? ut.user : null, to_name: ut ? ut.user_name : null }], []];
      }
      if (f === 'SELECT user, user_name, email, user_type, ai_as_staff FROM users WHERE user = ?') { const u = USERS[params[0]]; return [u ? [{ user: u.user, user_name: u.user_name, email: null }] : [], []]; }
      if (f === 'SELECT email, phone, allow_sms, task_email_mode FROM users WHERE user = ?') { notified.push(params[0]); return [[], []]; }   // the assignment notice's one lookup; no address, so nothing is sent
      if (f === 'SELECT task_status FROM tasks WHERE task_id = ?' || f === 'SELECT task_due FROM tasks WHERE task_id = ?') { const t = tasks[params[0]]; return [t ? [t] : [], []]; }
      if (/^(UPDATE|INSERT|DELETE)\b/i.test(f)) {
        if (f.startsWith('INSERT INTO jwt_api_audit_log ')) return [{ affectedRows: 1, insertId: 1 }, []];   // the staff gate's own row, not the route's
        writes.push([f, params]);
        const m = /^UPDATE tasks SET (.*), task_last_update = NOW\(\) WHERE task_id = \?$/.exec(f.replace('SET task_to = ?', 'SET `task_to` = ?'));
        if (m && tasks[params[params.length - 1]]) {
          const t = tasks[params[params.length - 1]];
          const lit = /^task_status = '(\w+)'$/.exec(m[1]);
          if (lit) t.task_status = lit[1];
          else m[1].split(', ').forEach((c, i) => { t[c.replace(/`/g, '').replace(' = ?', '')] = params[i]; });
          return [{ affectedRows: 1 }, []];
        }
        return [{ affectedRows: m ? 0 : 1, insertId: 1 }, []];
      }
      return [[], []];
    },
  };
  db.execute = db.query;
  const taskWrites = () => writes.filter(([f]) => f.startsWith('UPDATE tasks ')).map(([f, p]) => [f, p]);

  const app = express();
  app.use(express.json());
  app.use((r, _res, next) => { r.db = db; if (r.headers['x-test-run'] === '1') r.codeRun = Object.freeze({ id: 41, userId: 6 }); next(); });
  app.use(require('../routes/api.tasks'));

  let server; let base;
  beforeAll(async () => {
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });
  beforeEach(() => {
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
    writes = []; reads = []; notified = [];
    const task = (id, from, to, status = 'Pending') => ({ task_id: id, task_from: from, task_to: to, task_status: status, task_title: 'A task', task_desc: '', task_due: null, task_start: null, task_date: new Date(0), task_notification: 0, task_link: '', task_link_type: null, task_link_id: null, task_action_token: null, task_source: null });
    tasks = { 9: task(9, 6, 5), 10: task(10, 8, 5), 11: task(11, 6, 8), 12: task(12, 0, 5), 13: task(13, 6, 77), 14: task(14, 6, 5, 'Completed'), 15: task(15, 8, 5, 'Completed'), 16: task(16, 0, 5, 'Completed') };
  });
  afterEach(() => jest.restoreAllMocks());

  const person = { sub: 6, username: 'made.up', user_type: 1, user_auth: 'authorized', aud: 'staff', roles: ['staff'], ver: parseInt(process.env.JWT_VERSION || 1) };
  const OWN = jwt.sign(person, process.env.JWT_SECRET);
  const GRANT = jwt.sign({ ...person, mcp_grant: { id: 41, levels: ['read', 'write'] } }, process.env.JWT_SECRET);
  async function send(who, path, body) {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${who === 'connection' ? GRANT : OWN}`, ...(who === 'run' ? { 'x-test-run': '1' } : {}) };
    const r = await fetch(base + path, { method: 'PATCH', headers, body: JSON.stringify(body || {}) });
    return { status: r.status, json: await r.json() };
  }

  const NO_STATUS = { status: 'error', message: 'A connected app cannot set a task\'s status in a change: complete the task or reopen it.' };
  const PEOPLE = (who) => ({ status: 'error', message: `${who === 'run' ? 'Code that is running' : 'A connected app'} can change a task only when the people it is from and for are active staff members.` });

  // ── 1. no status through the generic change ────────────────────────────────
  test.each([['a delete', { task_status: 'Deleted' }], ['a completion', { task_status: 'Completed' }], ['a reopening', { task_status: 'Pending' }], ['beside another field', { task_title: 'Other words', task_status: 'Deleted' }], ['an empty value', { task_status: '' }], ['null', { task_status: null }]])(
    'a connection: a change that carries a status (%s) is a 400, and nothing is written', async (_n, body) => {
      expect(await send('connection', '/api/tasks/9', body)).toEqual({ status: 400, json: NO_STATUS });
      expect(writes).toEqual([]);
      expect(tasks[9].task_status).toBe('Pending');
    });

  test('a connection: the same change without the status is made, by the real service', async () => {
    const r = await send('connection', '/api/tasks/9', { task_title: 'Other words' });
    expect([r.status, r.json.data.title, r.json.data.status]).toEqual([200, 'Other words', 'Pending']);
    expect(taskWrites()).toEqual([['UPDATE tasks SET `task_title` = ?, task_last_update = NOW() WHERE task_id = ?', ['Other words', '9']]]);
  });

  test.each([['person'], ['run']])('unchanged for a %s: the status in a change reaches the service\'s UPDATE', async (who) => {
    const r = await send(who, '/api/tasks/9', { task_status: 'Deleted' });
    expect([r.status, r.json.data.status]).toEqual([200, 'Deleted']);
    expect(taskWrites()).toEqual([['UPDATE tasks SET `task_status` = ?, task_last_update = NOW() WHERE task_id = ?', ['Deleted', '9']]]);
  });

  // ── 1b. no holder and no sender through the generic change ─────────────────
  const USE_TRANSFER = { status: 'error', message: 'A connected app cannot give a task to someone in a change: use transfer.' };
  const NO_SENDER = { status: 'error', message: 'A connected app does not change who a task is from.' };
  test.each([['a holder who is active staff', { task_to: 6 }, USE_TRANSFER], ['a holder, beside another field', { task_title: 'Other words', task_to: 6 }, USE_TRANSFER],
    ['the person as sender', { task_from: 6 }, NO_SENDER], ['another sender', { task_from: 5 }, NO_SENDER], ['holder and sender', { task_to: 6, task_from: 6 }, USE_TRANSFER], ['status first', { task_from: 6, task_to: 6, task_status: 'Deleted' }, NO_STATUS]])(
    'a connection: a change that carries %s is a 400, and nothing is written', async (_n, body, refusal) => {
      expect(await send('connection', '/api/tasks/9', body)).toEqual({ status: 400, json: refusal });
      expect(writes).toEqual([]);
      expect([tasks[9].task_to, tasks[9].task_from, tasks[9].task_title]).toEqual([5, 6, 'A task']);
    });

  test.each([['person'], ['run']])('unchanged for a %s: a holder and a sender in a change reach the service\'s UPDATE', async (who) => {
    const r = await send(who, '/api/tasks/9', { task_to: 6, task_from: 5 });
    expect(r.status).toBe(200);
    expect(taskWrites()).toEqual([['UPDATE tasks SET `task_to` = ?, `task_from` = ?, task_last_update = NOW() WHERE task_id = ?', [6, 5, '9']]]);
  });

  // A transfer notifies the NEW holder and nobody else (taskService.transferTask → notifyAssignment reads one user:
  // the task's holder after the change), and the route has already required that person to be active staff. So
  // the people already on the task are not asked about here: a task whose sender is switched off can be handed on.
  test.each([['connection'], ['run']])('a transfer by a %s: the holder changes through the real service, and the one person looked up for the notice is the new holder', async (who) => {
    const r = await send(who, '/api/tasks/10/transfer', { to: 6 });
    expect([r.status, r.json.data.to.id, tasks[10].task_to]).toEqual([200, 6, 6]);
    expect(taskWrites()).toEqual([['UPDATE tasks SET task_to = ?, task_last_update = NOW() WHERE task_id = ?', [6, '10']]]);
    await new Promise((resolve) => setTimeout(resolve, 30));   // the notice is sent after the answer
    expect(notified).toEqual([6]);
    expect(reads).toEqual([]);   // the two-column read of the current people is not made for a transfer
    expect(await send(who, '/api/tasks/10/transfer', { to: 8 })).toMatchObject({ status: 400 });   // a switched-off holder is still refused
    expect(tasks[10].task_to).toBe(6);
  });

  // ── 2. the people already on the task ──────────────────────────────────────
  const BAD = [['its sender is switched off', 10, 15], ['its holder is switched off', 11, null], ['its holder has no user row', 13, null]];
  describe.each([['connection'], ['run']])('for a %s', (who) => {
    test.each(BAD)('a task that would notify someone who is not active staff (%s): change, completion and reopening are 400, nothing written', async (_n, open, done) => {
      expect(await send(who, `/api/tasks/${open}`, { task_title: 'Other words', task_notification: 1 })).toEqual({ status: 400, json: PEOPLE(who) });
      expect(await send(who, `/api/tasks/${open}`, { task_due: '2031-01-06' })).toEqual({ status: 400, json: PEOPLE(who) });
      expect(await send(who, `/api/tasks/${open}/complete`, { note: 'words the caller wrote' })).toEqual({ status: 400, json: PEOPLE(who) });
      expect(await send(who, `/api/tasks/${done || open}/reopen`)).toEqual({ status: 400, json: PEOPLE(who) });
      expect(writes).toEqual([]);
      expect([tasks[open].task_title, tasks[open].task_status]).toEqual(['A task', 'Pending']);
    });

    test('both active staff: change, completion and reopening go through the real service', async () => {
      expect((await send(who, '/api/tasks/9', { task_title: 'Other words' })).status).toBe(200);
      expect((await send(who, '/api/tasks/9/complete', { note: 'done' })).status).toBe(200);
      expect(tasks[9].task_status).toBe('Completed');
      expect((await send(who, '/api/tasks/9/reopen')).status).toBe(200);
      expect(tasks[9].task_status).toBe('Pending');
      expect(reads).toHaveLength(3);   // the two columns were read before each of the three
    });

    test('a task the app itself made (sender 0) with an active holder is let through', async () => {
      expect((await send(who, '/api/tasks/12', { task_title: 'Other words' })).status).toBe(200);
      expect((await send(who, '/api/tasks/12/complete')).status).toBe(200);
      expect((await send(who, '/api/tasks/16/reopen')).status).toBe(200);
      expect([tasks[12].task_status, tasks[16].task_status]).toEqual(['Completed', 'Pending']);
    });

    test('a task that does not exist keeps the service\'s own answer', async () => {
      expect((await send(who, '/api/tasks/99', { task_title: 'x' })).status).toBe(404);
      expect((await send(who, '/api/tasks/99/complete')).status).toBe(404);
      expect((await send(who, '/api/tasks/99/reopen')).status).toBe(404);
    });
  });

  test('a person\'s own request is not looked at: the same tasks change, and the two columns are never read', async () => {
    expect((await send('person', '/api/tasks/10', { task_title: 'Other words', task_notification: 1 })).status).toBe(200);
    expect((await send('person', '/api/tasks/11/complete', { note: 'done' })).status).toBe(200);
    expect((await send('person', '/api/tasks/15/reopen')).status).toBe(200);
    expect([tasks[10].task_title, tasks[11].task_status, tasks[15].task_status]).toEqual(['Other words', 'Completed', 'Pending']);
    expect(reads).toEqual([]);
  });
});
