// tests/aiUserA2a.tasks.routes.test.js
//
// AI user A2a: a hidden AI user (lib/userKind.js: user_type 2 with "show as
// staff" off) is named on no task, by a PERSON's own request as by anyone.
// Driven through the REAL routes/api.tasks.js, the REAL staff gate and the
// REAL services/taskService.js; lib/internal_functions/db.js update_db is
// called as the workflow engine calls it. Nothing of the service is mocked.
//
// The database is a stand-in: it answers the service's reads from two small
// tables and records every statement. It cannot show what the engine does
// with a value of another shape; tests/aiUserA2a.tasks.mysql.test.js does.
//
// Users (none is real): 5 and 6 people, 8 a person switched off, 20 an AI
// user that is hidden, 21 an AI user shown as staff, 77 has no row.
//
// What is held:
//   - create, the generic change and transfer answer 400 with one plain
//     sentence when the holder named is the hidden AI user, and write nothing;
//   - the generic change answers 400 for the hidden AI user as SENDER;
//   - the AI user shown as staff is given a task by all three;
//   - unchanged for a person: a switched-off person, and on create an id no
//     row holds, are still accepted (transfer keeps its own 404);
//   - a holder or sender in a change that is not a user id is a 400;
//   - a task that already holds the hidden AI user can still be changed in
//     its other fields;
//   - update_db: task_to / task_from naming the hidden AI user is refused
//     before the UPDATE; the one shown as staff and other columns pass;
//   - ONE reading of "a user id" (taskService.taskUserId) for holder, sender
//     and acting user, and every writer BINDS the integer it read: the
//     statement's parameters are asserted as integers, and a value of any
//     other shape is a 400 that is never looked up and never written;
//   - the actor is the signed-in person and nothing a request body says: an
//     API key that names the hidden AI user as sender is refused.
//
// Run: npx jest --runTestsByPath tests/aiUserA2a.tasks.routes.test.js
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'ai-user-a2a-routes-test-secret';
process.env.INTERNAL_API_KEY = 'made-up-not-a-key';   // the internal API key of this test process only

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({ ok: true })) }));

const express = require('express');
const jwt = require('jsonwebtoken');

const U = (user, user_type, ai_as_staff, user_auth = 'authorized') => ({ user, user_name: `Made Up ${user}`, user_type, ai_as_staff, user_auth });
const USERS = { 5: U(5, 1, 0), 6: U(6, 1, 0), 8: U(8, 1, 0, 'disabled'), 20: U(20, 2, 0), 21: U(21, 2, 1) };
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const FOR = { status: 'error', message: 'That user cannot be given tasks.' };
const FROM = { status: 'error', message: 'That user cannot be the sender of a task.' };

describe('a hidden AI user is named on no task: the routes, with the real task service', () => {
  let tasks; let writes; let kindReads; let nextId; let alertRows;
  const db = {
    async query(sql, params = []) {
      const f = flat(sql);
      if (/^SELECT user, user_type, ai_as_staff FROM users WHERE user IN \((\?, )*\?\)$/.test(f)) {
        kindReads.push(params.slice());
        return [params.map((id) => USERS[id]).filter(Boolean).map((u) => ({ user: u.user, user_type: u.user_type, ai_as_staff: u.ai_as_staff })), []];
      }
      if (f === 'SELECT user, user_name, email, user_type, ai_as_staff FROM users WHERE user = ?') {
        const u = USERS[params[0]];
        return [u ? [{ user: u.user, user_name: u.user_name, email: null, user_type: u.user_type, ai_as_staff: u.ai_as_staff }] : [], []];
      }
      if (f.startsWith('SELECT t.*, uf.user AS from_id')) {
        const t = tasks[params[0]]; if (!t) return [[], []];
        const uf = USERS[t.task_from]; const ut = USERS[t.task_to];
        return [[{ ...t, from_id: uf ? uf.user : null, from_name: uf ? uf.user_name : null, to_id: ut ? ut.user : null, to_name: ut ? ut.user_name : null }], []];
      }
      if (f === 'SELECT task_status FROM tasks WHERE task_id = ?') { const t = tasks[params[0]]; return [t ? [t] : [], []]; }
      if (f.startsWith('SELECT COLUMN_NAME, COLUMN_KEY, EXTRA')) {
        return [['task_id', 'task_to', 'task_from', 'task_title'].map((c) => ({ COLUMN_NAME: c, COLUMN_KEY: c === 'task_id' ? 'PRI' : '', EXTRA: '', COLUMN_DEFAULT: null, GENERATION_EXPRESSION: '' })), []];
      }
      if (f.startsWith('SELECT COUNT(*) AS n FROM `tasks`')) return [[{ n: tasks[params[0]] ? 1 : 0 }], []];
      if (/^(UPDATE|INSERT|DELETE)\b/i.test(f)) {
        if (f.startsWith('INSERT INTO jwt_api_audit_log ')) return [{ affectedRows: 1, insertId: 1 }, []];
        // A2b: a refused create records one alert (tests/aiUserA2b.alert.test.js holds it); "nothing is written" below is about the task
        if (/^INSERT (IGNORE )?INTO (system_alerts|alert_state)\b/.test(f)) { if (/system_alerts/.test(f)) alertRows.push(params.filter((p) => typeof p === 'string' && /^task_hidden_ai_user:/.test(p))); return [{ affectedRows: 1, insertId: 1 }, []]; }
        writes.push([f, params]);
        if (f.startsWith('INSERT INTO tasks ')) {
          const id = nextId++;
          tasks[id] = { ...task(id, params[0], params[1]), task_title: params[2] };
          return [{ affectedRows: 1, insertId: id }, []];
        }
        const m = /^UPDATE tasks SET (.*), task_last_update = NOW\(\) WHERE task_id = \?$/.exec(f.replace('SET task_to = ?', 'SET `task_to` = ?'));
        const t = m && tasks[params[params.length - 1]];
        if (t) { m[1].split(', ').forEach((c, i) => { t[c.replace(/`/g, '').replace(' = ?', '')] = params[i]; }); return [{ affectedRows: 1 }, []]; }
        return [{ affectedRows: m ? 0 : 1, insertId: 1 }, []];
      }
      return [[], []];
    },
  };
  db.execute = db.query;
  db.withTransaction = (fn) => fn(db);
  function task(id, from, to, status = 'Pending') {
    return { task_id: id, task_from: from, task_to: to, task_status: status, task_title: 'A task', task_desc: '', task_due: null, task_start: null, task_date: new Date(0), task_notification: 0, task_link: '', task_link_type: null, task_link_id: null, task_action_token: null, task_source: null };
  }
  const taskWrites = () => writes.filter(([f]) => /^(UPDATE|INSERT INTO) `?tasks`? /.test(f));

  const app = express();
  app.use(express.json());
  app.use((r, _res, next) => { r.db = db; next(); });
  app.use(require('../routes/api.tasks'));

  let server; let base;
  beforeAll(async () => {
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });
  beforeEach(() => {
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
    writes = []; kindReads = []; nextId = 100; alertRows = [];
    tasks = { 9: task(9, 6, 5), 10: task(10, 6, 20), 11: task(11, 20, 5) };
  });
  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));   // the notice a create or a transfer sends after its answer
    jest.restoreAllMocks();
  });

  // A hidden AI user signed in as itself: nothing makes such a token yet; it stands for a connection that acts as one.
  const AS_HIDDEN = jwt.sign({ sub: 20, username: 'made.up.helper', user_type: 2, user_auth: 'authorized', aud: 'staff', roles: ['staff'], ver: parseInt(process.env.JWT_VERSION || 1) }, process.env.JWT_SECRET);
  const sendAs = async (token, method, path, body) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body || {}) });
    return { status: r.status, json: await r.json() };
  };
  const OWN = jwt.sign({ sub: 6, username: 'made.up', user_type: 1, user_auth: 'authorized', aud: 'staff', roles: ['staff'], ver: parseInt(process.env.JWT_VERSION || 1) }, process.env.JWT_SECRET);
  async function send(method, path, body) {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWN}` }, body: JSON.stringify(body || {}) });
    return { status: r.status, json: await r.json() };
  }

  // ── create ─────────────────────────────────────────────────────────────────
  test.each([['a number', 20], ['digits', '20'], ['digits with spaces', ' 20 '], ['an array of one', [20]]])('create: the hidden AI user as holder (%s) is a 400 with the plain sentence, and nothing is written', async (_n, to) => {
    expect(await send('POST', '/api/tasks', { to, title: 'A made-up task' })).toEqual({ status: 400, json: FOR });
    expect(writes).toEqual([]);
    expect(kindReads).toEqual([[20, 6]]);
  });

  // A2b: the alert for a refused task is for the cases where nobody was told. A signed-in person is told by
  // this 400, whatever their body says the task is: a link to an event, a source, a key of the internal
  // argument's own name (the route builds createTask's options field by field, and passes no third argument).
  test.each([
    [{}], [{ link_type: 'event', link_id: '70' }], [{ source: 'event_reminder' }], [{ source: 'event_reminder', link_type: 'event', link_id: '70' }],
    [{ eventReminder: true }], [{ internal: { eventReminder: true } }], [{ link_type: 'event', link_id: '70', source: 'event_reminder', eventReminder: true, internal: { eventReminder: true } }],
  ])('create by a signed-in person, body %j: the 400 and NO alert row', async (extra) => {
    expect(await send('POST', '/api/tasks', { to: 20, title: 'A made-up task', ...extra })).toEqual({ status: 400, json: FOR });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(alertRows).toEqual([]);
    expect(writes).toEqual([]);
  });

  test('create by an API key (nobody acting) with the same body: one alert row, filed as a task and never as an event\'s reminder', async () => {
    const r = await fetch(base + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.INTERNAL_API_KEY },
      body: JSON.stringify({ to: 20, from: 6, title: 'A made-up task', link_type: 'event', link_id: '70', source: 'event_reminder', eventReminder: true, internal: { eventReminder: true } }) });
    expect([r.status, await r.json()]).toEqual([400, FOR]);
    const day = new Date().toISOString().slice(0, 10);
    expect(alertRows).toEqual([expect.arrayContaining(['task_hidden_ai_user:task:20', `task_hidden_ai_user:task:20:holder:${day}`])]);
    expect(JSON.stringify(alertRows)).not.toMatch(/event_reminder/);
  });

  test('create: the AI user shown as staff is given the task', async () => {
    const r = await send('POST', '/api/tasks', { to: 21, title: 'A made-up task' });
    expect([r.status, r.json.task_id]).toEqual([200, 100]);
    expect([tasks[100].task_to, tasks[100].task_from]).toEqual([21, 6]);
  });

  test.each([['a person switched off', 8], ['an id no row holds', 77], ['a person', 5]])('create, unchanged for a person: %s is accepted as holder', async (_n, to) => {
    const r = await send('POST', '/api/tasks', { to, title: 'A made-up task' });
    expect([r.status, tasks[100] && tasks[100].task_to]).toEqual([200, to]);
  });

  test('create, by an API key: the sender it names is nobody acting, so the hidden AI user as sender is a 400; a person as sender is stored', async () => {
    const key = async (body) => {
      const r = await fetch(base + '/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.INTERNAL_API_KEY }, body: JSON.stringify(body) });
      return { status: r.status, json: await r.json() };
    };
    expect(await key({ to: 5, from: 20, title: 'A made-up task' })).toEqual({ status: 400, json: FROM });
    expect(await key({ to: 5, from: 20, actor: 20, title: 'A made-up task' })).toEqual({ status: 400, json: FROM });
    expect(writes).toEqual([]);
    expect((await key({ to: 5, from: 6, title: 'A made-up task' })).status).toBe(200);
    expect([tasks[100].task_to, tasks[100].task_from]).toEqual([5, 6]);
  });

  test('create, by a person: a sender in the body is not read; the task is from the signed-in user', async () => {
    expect((await send('POST', '/api/tasks', { to: 5, from: 20, actor: 20, title: 'A made-up task' })).status).toBe(200);
    expect(tasks[100].task_from).toBe(6);
  });

  // ── the generic change ─────────────────────────────────────────────────────
  test.each([
    ['holder', { task_to: 20 }, FOR], ['holder, as digits', { task_to: '20' }, FOR], ['holder, as an array of one', { task_to: [20] }, FOR],
    ['holder, beside another field', { task_title: 'Other words', task_to: 20 }, FOR],
    ['sender', { task_from: 20 }, FROM], ['sender, beside a holder who is a person', { task_to: 5, task_from: 20 }, FROM], ['holder and sender', { task_to: 20, task_from: 20 }, FOR],
  ])('change: the hidden AI user as %s is a 400, and nothing is written', async (_n, body, refusal) => {
    expect(await send('PATCH', '/api/tasks/9', body)).toEqual({ status: 400, json: refusal });
    expect(writes).toEqual([]);
    expect([tasks[9].task_to, tasks[9].task_from, tasks[9].task_title]).toEqual([5, 6, 'A task']);
  });

  test('change: the AI user shown as staff as holder, a switched-off person as sender, the automations user as sender', async () => {
    expect((await send('PATCH', '/api/tasks/9', { task_to: 21, task_from: 8 })).status).toBe(200);
    expect([tasks[9].task_to, tasks[9].task_from]).toEqual([21, 8]);
    expect((await send('PATCH', '/api/tasks/9', { task_from: 0 })).status).toBe(200);
    expect(tasks[9].task_from).toBe(0);
    expect(kindReads).toEqual([[21, 8]]);   // user 0 is the app itself: nothing to look up
  });

  test.each([['words', 'somebody'], ['digits then words', '20x'], ['a fraction', 20.4], ['a list', [5, 20]], ['an object', { task_to: 20 }], ['true', true], ['null', null], ['empty', ''],
    ['a line break before the digits', '\n5'], ['a no-break space', '\u00a05'], ['a byte-order mark', '\ufeff5'], ['an id above the column', 276], ['the same as digits', '276'], ['one above the last id', 128],
    ['a number in another spelling', '2e1'], ['a long fraction', '20.4999999999999999999'], ['a nested list', [[5]]], ['a list of one that is not an id', ['20x']]])(
    'change: a holder that is not a user id (%s) is a 400, and nothing is written', async (_n, v) => {
      expect(await send('PATCH', '/api/tasks/9', { task_to: v })).toEqual({ status: 400, json: { status: 'error', message: 'updateTask: task_to must be a user id' } });
      expect(await send('PATCH', '/api/tasks/9', { task_from: v })).toEqual({ status: 400, json: { status: 'error', message: 'updateTask: task_from must be a user id' } });
      expect(writes).toEqual([]);
    });

  test.each([['digits', '5'], ['digits between spaces and tabs', ' \t5 '], ['an array of one', [5]], ['the last id there is', 127]])('change: %s is read as its id, and the integer read is what the UPDATE binds', async (_n, v) => {
    const id = v === 127 ? 127 : 5;
    expect((await send('PATCH', '/api/tasks/9', { task_to: v, task_from: v })).status).toBe(200);
    expect(taskWrites().map(([, p]) => p.slice(0, 2))).toEqual([[id, id]]);
    expect([tasks[9].task_to, tasks[9].task_from]).toEqual([id, id]);
  });

  test('change: a task that already holds the hidden AI user keeps it, and its other fields can still be changed', async () => {
    for (const id of [10, 11]) {
      const r = await send('PATCH', `/api/tasks/${id}`, { task_title: 'Other words' });
      expect([r.status, r.json.data.title]).toEqual([200, 'Other words']);
    }
    expect([tasks[10].task_to, tasks[11].task_from]).toEqual([20, 20]);
    expect(kindReads).toEqual([]);   // no holder and no sender in the change: nobody is looked up
  });

  // ── transfer ───────────────────────────────────────────────────────────────
  test.each([['a number', 20], ['digits', '20']])('transfer: to the hidden AI user (%s) is a 400 with the plain sentence, and nothing is written', async (_n, to) => {
    expect(await send('PATCH', '/api/tasks/9/transfer', { to })).toEqual({ status: 400, json: FOR });
    expect(writes).toEqual([]);
    expect(tasks[9].task_to).toBe(5);
  });

  test.each([['the AI user shown as staff', 21], ['a person switched off', 8]])('transfer: %s receives the task', async (_n, to) => {
    const r = await send('PATCH', '/api/tasks/9/transfer', { to });
    expect([r.status, tasks[9].task_to]).toEqual([200, to]);
  });

  test.each([['an object', { user: 20 }], ['an object naming a kind', { user_type: 2 }], ['a fraction', 20.4], ['true', true], ['digits then words', '20x'], ['a nested list', [[20]]], ['a list of two', [5, 20]],
    ['a number in another spelling', '2e1'], ['a line break before the digits', '\n21'], ['an id above the column', 276]])(
    'transfer: a holder that is not a user id (%s) is a 400, and nothing is written', async (_n, to) => {
      expect(await send('PATCH', '/api/tasks/9/transfer', { to })).toEqual({ status: 400, json: { status: 'error', message: 'transferTask: to must be a user id' } });
      expect(writes).toEqual([]);
      expect(tasks[9].task_to).toBe(5);
    });

  test.each([['digits with spaces', ' 21 ', 21], ['an array of one', ['21'], 21], ['an array of one naming the hidden AI user', [20], null]])('transfer: %s is read as its id, and the id read is the id bound', async (_n, to, id) => {
    const r = await send('PATCH', '/api/tasks/9/transfer', { to });
    if (id === null) { expect(r).toEqual({ status: 400, json: FOR }); expect(writes).toEqual([]); return; }
    expect(r.status).toBe(200);
    expect(taskWrites().map(([, p]) => p)).toEqual([[21, '9']]);
    expect(tasks[9].task_to).toBe(21);
  });

  test('transfer: an id no row holds keeps its 404', async () => {
    expect((await send('PATCH', '/api/tasks/9/transfer', { to: 77 })).status).toBe(404);
    expect(writes).toEqual([]);
  });

  // ── the sender is refused when SOMEONE ELSE names it, not when it is the actor ──
  describe('a hidden AI user that is itself the actor', () => {
    test('create: it makes a task for a person under its own name; the route hands the service the signed-in user as actor', async () => {
      const r = await sendAs(AS_HIDDEN, 'POST', '/api/tasks', { to: 5, title: 'A made-up task' });
      expect([r.status, tasks[100] && tasks[100].task_from, tasks[100] && tasks[100].task_to]).toEqual([200, 20, 5]);
    });

    test('create: it is still never the HOLDER, of its own task either', async () => {
      expect(await sendAs(AS_HIDDEN, 'POST', '/api/tasks', { to: 20, title: 'A made-up task' })).toEqual({ status: 400, json: FOR });
      expect(writes).toEqual([]);
    });

    test('change: it may put itself as sender; a person may not put it there', async () => {
      expect((await sendAs(AS_HIDDEN, 'PATCH', '/api/tasks/9', { task_from: 20 })).status).toBe(200);
      expect(tasks[9].task_from).toBe(20);
      tasks[9].task_from = 6;
      expect(await send('PATCH', '/api/tasks/9', { task_from: 20 })).toEqual({ status: 400, json: FROM });
      expect(await sendAs(AS_HIDDEN, 'PATCH', '/api/tasks/9', { task_to: 20 })).toEqual({ status: 400, json: FOR });
      expect(tasks[9].task_from).toBe(6);
    });
  });

  // ── the service itself, as an automation or another service calls it ───────
  describe('createTask, called directly', () => {
    const taskService = require('../services/taskService');
    const make = (over) => taskService.createTask(db, { from: 6, to: 5, title: 'A made-up task', send_assignment_email: false, ...over });
    const refusal = async (promise) => { try { await promise; return null; } catch (e) { return [e.status, e.message]; } };

    test.each([['a number', 20], ['digits', '20'], ['digits between spaces', ' 20 '], ['digits after a tab', '\t20'], ['digits with leading zeros', '020'], ['an array of one', [20]], ['an array of one, as digits', ['20']]])(
      'the hidden AI user as sender (%s) is a 400, and nothing is written', async (_n, from) => {
        expect(await refusal(make({ from }))).toEqual([400, FROM.message]);
        expect(writes).toEqual([]);
        expect(kindReads).toEqual([[5, 20]]);
      });

    // Every one of these the engine would store as user 20 (tests/aiUserA2a.tasks.mysql.test.js shows it doing so).
    test.each([['20.0'], [' 20x'], ['20x'], [19.6], [20.4], ['2e1'], ['20.4999999999999999999'], ['204999999999999999999e-19'], ['2.04999999999999999999e1'],
      [['20x']], [[20.4]], [['2e1']], [['20.0']], [[['20x']]], [[[20]]], [[20, 5]], [[]], ['\n20'], ['\u00a020'], ['\ufeff20'], ['+20'], ['0x14'], [276], ['276'], [128], [-1], [true], [false], [{}], [{ user: 20 }], ['  '], ['words']])(
      'a sender that is not a user id (%j) is a 400 that names no user: never looked up, never written', async (from) => {
        expect(await refusal(make({ from }))).toEqual([400, `createTask: from must be a user id (got ${JSON.stringify(String(from)).slice(0, 60)})`]);
        expect(await refusal(make({ from, actor: 20 }))).toEqual([400, `createTask: from must be a user id (got ${JSON.stringify(String(from)).slice(0, 60)})`]);
        expect(writes).toEqual([]);
        expect(kindReads).toEqual([]);
      });

    test.each([[' 20 '], ['20x'], [20.4], ['2e1'], [[[20]]], ['\n5'], [276], [128], [true], [{ user: 5 }], [0], ['0'], [-5]])('a holder that is not a user id (%j) is a 400, and nothing is written', async (to) => {
      const r = await refusal(make({ to }));
      if (to === ' 20 ') { expect(r).toEqual([400, FOR.message]); } else { expect(r && r[0]).toBe(400); expect(r[1]).toMatch(/^createTask(: to must be a user id| requires to)/); expect(kindReads).toEqual([]); }
      expect(writes).toEqual([]);
    });

    test('what the INSERT binds is the integer that was read, whatever spelling it came in', async () => {
      await make({ to: ' 5 ', from: '6' });
      await make({ to: [5], from: ['\t6 '] });
      await make({ to: '005', from: '006' });
      await make({ to: 127, from: 127 });
      const bound = taskWrites().filter(([f]) => f.startsWith('INSERT INTO tasks ')).map(([, p]) => [p[0], p[1]]);
      expect(bound).toEqual([[6, 5], [6, 5], [6, 5], [127, 127]]);
      expect(kindReads).toEqual([[5, 6], [5, 6], [5, 6], [127]]);
    });

    test('the automations user as sender: the integer 0 with nobody acting (every live workflow step says assigned_by 0), as digits, and as an empty string', async () => {
      await make({ from: 0 });
      await make({ from: '0' });
      await make({ from: '' });
      await make({ from: 0, actor: null });
      expect(taskWrites().map(([, p]) => [p[0], p[1]])).toEqual([[0, 5], [0, 5], [0, 5], [0, 5]]);
      expect(kindReads).toEqual([[5], [5], [5], [5]]);   // user 0 is the app itself: nothing to look up
    });

    test('a templated value that resolved to digits is a user id, for holder and for sender; no sender at all is the holder', async () => {
      await make({ to: '5', from: '6' });
      await make({ to: '21', from: null });
      await make({ to: '21', from: undefined });
      expect(taskWrites().map(([, p]) => [p[0], p[1]])).toEqual([[6, 5], [21, 21], [21, 21]]);
    });

    test('holder and sender both hidden: the holder is what is said; no sender at all: the holder is the sender, and is looked up once', async () => {
      expect(await refusal(make({ from: 20, to: 20 }))).toEqual([400, FOR.message]);
      expect(await refusal(make({ from: undefined, to: 20 }))).toEqual([400, FOR.message]);
      expect(kindReads).toEqual([[20], [20]]);
      expect(writes).toEqual([]);
    });

    test('the actor: the hidden AI user as sender passes only when the caller says it is the one acting', async () => {
      await make({ from: 20, actor: 20 });
      await make({ from: '20', actor: 20 });
      expect([tasks[100].task_from, tasks[101].task_from]).toEqual([20, 20]);
      const before = writes.length;
      for (const actor of [6, 21, 0, null, undefined, '', true, [20], '20x']) expect([String(actor), await refusal(make({ from: 20, actor }))]).toEqual([String(actor), [400, FROM.message]]);
      expect(await refusal(make({ from: 20, to: 20, actor: 20 }))).toEqual([400, FOR.message]);   // never the holder, itself included
      expect(await refusal(make({ from: undefined, to: 20, actor: 20 }))).toEqual([400, FOR.message]);
      expect(writes.length).toBe(before);
    });

    test('updateTask: the acting user may be the sender it names; anyone else, or nobody acting, may not', async () => {
      await taskService.updateTask(db, 9, { task_from: 20 }, 20);
      expect(tasks[9].task_from).toBe(20);
      tasks[9].task_from = 6;
      for (const acting of [6, 21, 0, undefined, null]) expect([String(acting), await refusal(taskService.updateTask(db, 9, { task_from: 20 }, acting))]).toEqual([String(acting), [400, FROM.message]]);
      expect(await refusal(taskService.updateTask(db, 9, { task_to: 20, task_from: 20 }, 20))).toEqual([400, FOR.message]);
      expect([tasks[9].task_to, tasks[9].task_from]).toEqual([5, 6]);
    });

    test('the automations user, a switched-off person and the AI user shown as staff as sender are stored', async () => {
      for (const from of [0, 8, 21]) await make({ from });
      expect([100, 101, 102].map((id) => tasks[id].task_from)).toEqual([0, 8, 21]);
    });

    test('taskUserId: the one reading of a user id', () => {
      const id = taskService.taskUserId;
      expect([20, '20', ' 20 ', '\t20\t', '020', '0000000020', [20], ['20'], 0, '0', -0, 127, '127'].map((v) => id(v))).toEqual([20, 20, 20, 20, 20, 20, 20, 20, 0, 0, 0, 127, 127]);
      expect(Object.is(id(-0), 0)).toBe(true);
      const no = [20.5, 20.4, '20.0', '20x', ' 20x', '2e1', '+20', '-20', -1, '', ' ', null, undefined, true, false, {}, { user: 20 }, [], [5, 20], [[20]], [['20']], ['20x'], [20.4], '12345678901', '\n20', '20\n', '\r\n20', '\u00a020', '20\u00a0', '\ufeff20', '20\u0000',
        '\uff11\uff12', '\u0662\u0660', 128, '128', 255, 276, '276', 1e9, NaN, Infinity, '20.4999999999999999999', '204999999999999999999e-19', '2.04999999999999999999e1', '0x14'];
      expect(no.map((v) => [String(v), id(v)])).toEqual(no.map((v) => [String(v), null]));
      // the plainest spelling only, for a generic write: no list, no trimming
      expect([20, '20', '020', 0].map((v) => id(v, { list: false, trim: false }))).toEqual([20, 20, 20, 0]);
      expect([' 20', '20 ', '\t20', [20], ['20']].map((v) => id(v, { list: false, trim: false }))).toEqual(Array(5).fill(null));
      expect(taskService.taskPersonStored).toBeUndefined();
    });
  });

  // ── create_task, as a workflow step calls it ───────────────────────────────
  describe('create_task', () => {
    const fns = require('../lib/internal_functions');
    const step = (over) => fns.create_task({ assigned_to: 5, assigned_by: 0, title: 'A made-up task', send_assignment_email: false, ...over }, db);
    const bound = () => taskWrites().filter(([f]) => f.startsWith('INSERT INTO tasks ')).map(([, p]) => [p[0], p[1]]);

    test('a step names no actor: assigned_by naming the hidden AI user is refused, in every spelling, and nothing is written', async () => {
      for (const assigned_by of [20, '20', [20]]) await expect(step({ assigned_by })).rejects.toThrow(FROM.message);
      for (const assigned_by of ['20.4999999999999999999', '204999999999999999999e-19', ['20x'], [20.4], ['2e1'], ['20.0'], [[['20x']]]]) await expect(step({ assigned_by })).rejects.toThrow('createTask: from must be a user id');
      await expect(step({ assigned_to: 20 })).rejects.toThrow(FOR.message);
      await expect(step({ assigned_by: 20, actor: 20, acting_user_id: 20 })).rejects.toThrow(FROM.message);
      expect(bound()).toEqual([]);
    });

    test('what the live steps pass is stored: assigned_by 0 as an integer, and ids a template resolved to digits', async () => {
      await step({});
      await step({ assigned_to: '5', assigned_by: '6' });
      await step({ assigned_to: 21, assigned_by: '0' });
      expect(bound()).toEqual([[0, 5], [6, 5], [0, 21]]);
    });
  });

  // ── update_db, as a workflow step calls it ─────────────────────────────────
  describe('update_db', () => {
    const fns = require('../lib/internal_functions');
    const run = (set) => fns.update_db({ table: 'tasks', set, where_column: 'task_id', where_value: 9 }, db);

    test.each([['holder', { task_to: 20 }], ['holder, as digits', { task_to: '20' }], ['holder, as digits with leading zeros', { task_to: '020' }], ['sender', { task_from: 20 }], ['sender, as digits', { task_from: '20' }],
      ['holder beside a title', { task_title: 'Other words', task_to: 20 }], ['sender beside a holder who is a person', { task_to: 5, task_from: 20 }]])(
      'the hidden AI user as %s is refused before the UPDATE', async (_n, set) => {
        await expect(run(set)).rejects.toThrow('names a user that cannot be named on a task');
        expect(taskWrites()).toEqual([]);
      });

    // Each of the first eight the engine would store as user 20.
    test.each([['20.0'], ['20.4999999999999999999'], ['204999999999999999999e-19'], ['2.04999999999999999999e1'], ['2e1'], [' 20'], ['20x'], [20.4], [' 21'], ['21 '], ['\n21'], [21.5], [true], [false], [''], [null], [276], ['276'], [128], [-1]])(
      'a holder or sender that is not a user id in its plainest spelling (%j) is refused before the UPDATE, and nobody is looked up', async (v) => {
        await expect(run({ task_to: v })).rejects.toThrow('update_db: tasks task_to must be a user id');
        await expect(run({ task_from: v })).rejects.toThrow('update_db: tasks task_from must be a user id');
        await expect(run({ task_to: 5, task_from: v })).rejects.toThrow('update_db: tasks task_from must be a user id');
        expect(taskWrites()).toEqual([]);
        expect(kindReads).toEqual([]);
      });

    test.each([[[20]], [[21]], [{ user: 21 }]])('a list or an object (%j) never reaches the guard: update_db takes plain values only', async (v) => {
      await expect(run({ task_to: v })).rejects.toThrow('value must be a scalar or null');
      await expect(run({ task_from: v })).rejects.toThrow('value must be a scalar or null');
      expect(taskWrites()).toEqual([]);
    });

    test('digits are bound as the integer they name', async () => {
      await run({ task_to: '21', task_from: '005' });
      await run({ task_from: 0 });
      expect(taskWrites().map(([, p]) => p)).toEqual([[21, 5, 9], [0, 9]]);
    });

    test('nobody is acting in a generic write: the hidden AI user as sender is refused whatever else the step holds', async () => {
      await expect(fns.update_db({ table: 'tasks', set: { task_from: 20 }, where_column: 'task_id', where_value: 9, actor: 20 }, db)).rejects.toThrow('names a user that cannot be named on a task');
      expect(taskWrites()).toEqual([]);
    });

    test('the AI user shown as staff, a person, and a write that names nobody all pass', async () => {
      await run({ task_to: 21 });
      await run({ task_from: 5 });
      await run({ task_title: 'Other words' });
      expect(taskWrites().map(([f, p]) => [f, p])).toEqual([
        ['UPDATE `tasks` SET `task_to` = ? WHERE `task_id` = ? LIMIT 1', [21, 9]],
        ['UPDATE `tasks` SET `task_from` = ? WHERE `task_id` = ? LIMIT 1', [5, 9]],
        ['UPDATE `tasks` SET `task_title` = ? WHERE `task_id` = ? LIMIT 1', ['Other words', 9]],
      ]);
      expect(kindReads).toEqual([[21], [5]]);
    });
  });
});
