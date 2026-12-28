/**
 * tests/tasksCodeRunStaffOnly.test.js
 *
 * A sealed code run is not asked before the five staff task routes, on the ground that a task's notice goes to
 * staff. taskService takes any `users` row (a disabled one keeps its address), so for a run the ROUTE holds that
 * ground: every person the request names is active staff (taskService.findAssignableStaff) or the request is a 400
 * and the service is not called. A request that is not a run is not touched.
 *
 * The run mark (req.codeRun) is the gate's; here a middleware before the router sets it, as the gate would. The
 * service functions are spied so the test sees whether the route called them; the staff lookup is a stand-in that
 * knows user 5 as active staff and nobody else (its SQL is proven on the engine in tests/mcpActTools.mysql.test.js).
 *
 * A connected AI app holding `write` (MCP OAuth P3) changes tasks without being asked as well, so the same check
 * holds for it, and it gives a task as the person who connected it: a sender that names anyone else is a 400.
 * Its mark is req.auth.mcpGrant, which here the REAL staff gate sets from a token carrying the grant claim, sent
 * over loopback as the app's own token is. A person's own request carries neither mark and must not be looked at.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-task-run-staff';

const express = require('express');
const jwt = require('jsonwebtoken');
const taskService = require('../services/taskService');

const REFUSAL = { status: 'error', message: 'Code that is running can give a task only to an active staff member.' };

describe('the task routes, for a sealed run', () => {
  const app = express();
  app.use(express.json());
  let run = true;
  app.use((r, _res, next) => { r.db = { query: jest.fn(async () => [[], []]) }; if (run) r.codeRun = Object.freeze({ id: 41, userId: 6 }); next(); });
  app.use(require('../routes/api.tasks'));

  let server; let base; let spies;
  beforeAll(async () => {
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });
  beforeEach(() => {
    run = true;
    spies = {
      staff: jest.spyOn(taskService, 'findAssignableStaff').mockImplementation(async (_db, id) => (id === 5 ? { user: 5, user_name: 'Made Up' } : null)),
      create: jest.spyOn(taskService, 'createTask').mockResolvedValue({ task_id: 9 }),
      update: jest.spyOn(taskService, 'updateTask').mockResolvedValue({ id: 9 }),
      transfer: jest.spyOn(taskService, 'transferTask').mockResolvedValue({ id: 9, to: { name: 'Made Up' } }),
    };
  });
  afterEach(() => { jest.restoreAllMocks(); });

  const token = jwt.sign({ sub: '6', username: 'fred', user_auth: 'authorized', aud: 'staff' }, process.env.JWT_SECRET);
  async function send(method, path, body) {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  }
  const called = () => [spies.create.mock.calls.length, spies.update.mock.calls.length, spies.transfer.mock.calls.length];

  const NOT_STAFF = [['a user who is not active staff', 7], ['a list', [5]], ['an object', { id: 5 }], ['a word', 'five'], ['a number with a tail', '5 OR 1'], ['the text 0', '0'], ['a fraction', 5.5], ['true', true]];

  test.each(NOT_STAFF)('create for %s: 400, no task made', async (_n, to) => {
    expect(await send('POST', '/api/tasks', { to, title: 'A task' })).toEqual({ status: 400, json: REFUSAL });
    expect(called()).toEqual([0, 0, 0]);
  });

  test.each(NOT_STAFF)('hand over to %s: 400, nothing handed over', async (_n, to) => {
    expect(await send('PATCH', '/api/tasks/9/transfer', { to })).toEqual({ status: 400, json: REFUSAL });
    expect(called()).toEqual([0, 0, 0]);
  });

  test.each([['task_to', { task_to: 7 }], ['task_from', { task_from: 7 }], ['task_from, with a staff task_to', { task_to: 5, task_from: 7 }], ['a null task_to', { task_to: null }]])(
    'a change that names someone who is not active staff (%s): 400, nothing changed', async (_n, body) => {
      expect(await send('PATCH', '/api/tasks/9', body)).toEqual({ status: 400, json: REFUSAL });
      expect(called()).toEqual([0, 0, 0]);
    });

  test('active staff: create, change and hand over go to the service', async () => {
    expect((await send('POST', '/api/tasks', { to: 5, title: 'A task' })).status).toBe(200);
    expect((await send('POST', '/api/tasks', { to: '5', title: 'A task' })).status).toBe(200);
    expect((await send('PATCH', '/api/tasks/9', { task_to: 5, task_from: 5 })).status).toBe(200);
    expect((await send('PATCH', '/api/tasks/9', { task_title: 'Other words' })).status).toBe(200);   // names nobody: nobody to look up
    expect((await send('PATCH', '/api/tasks/9/transfer', { to: 5 })).status).toBe(200);
    expect(called()).toEqual([2, 2, 1]);
  });

  test('not a run: the same requests are not looked at by this check', async () => {
    run = false;
    expect((await send('POST', '/api/tasks', { to: 7, title: 'A task' })).status).toBe(200);
    expect((await send('PATCH', '/api/tasks/9', { task_to: 7, task_from: 7 })).status).toBe(200);
    expect((await send('PATCH', '/api/tasks/9/transfer', { to: 7 })).status).toBe(200);
    expect(called()).toEqual([1, 1, 1]);
    expect(spies.staff).not.toHaveBeenCalled();
  });
});

describe('the task routes, for a connected AI app that holds write', () => {
  const REFUSED = { status: 'error', message: 'A connected app can give a task only to an active staff member.' };
  const SENDER = { status: 'error', message: 'A connected app gives a task as the person who connected it: it cannot name another sender.' };
  const USE_TRANSFER = { status: 'error', message: 'A connected app cannot give a task to someone in a change: use transfer.' };
  const NO_SENDER = { status: 'error', message: 'A connected app does not change who a task is from.' };
  const app = express();
  app.use(express.json());
  app.use((r, _res, next) => { r.db = { query: jest.fn(async () => [[], []]) }; next(); });
  app.use(require('../routes/api.tasks'));

  let server; let base; let spies;
  beforeAll(async () => {
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });
  beforeEach(() => {
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
    spies = {
      // 5 and 6 are active staff; 6 is the person who connected the app
      staff: jest.spyOn(taskService, 'findAssignableStaff').mockImplementation(async (_db, id) => (id === 5 || id === 6 ? { user: id, user_name: 'Made Up' } : null)),
      create: jest.spyOn(taskService, 'createTask').mockResolvedValue({ task_id: 9 }),
      update: jest.spyOn(taskService, 'updateTask').mockResolvedValue({ id: 9 }),
      transfer: jest.spyOn(taskService, 'transferTask').mockResolvedValue({ id: 9, to: { name: 'Made Up' } }),
    };
  });
  afterEach(() => { jest.restoreAllMocks(); });

  const person = { sub: 6, username: 'made.up', user_type: 1, user_auth: 'authorized', aud: 'staff', roles: ['staff'], ver: parseInt(process.env.JWT_VERSION || 1) };
  const GRANT = jwt.sign({ ...person, mcp_grant: { id: 41, levels: ['read', 'write'] } }, process.env.JWT_SECRET);
  const OWN = jwt.sign(person, process.env.JWT_SECRET);
  async function send(token, method, path, body) {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  }
  const called = () => [spies.create.mock.calls.length, spies.update.mock.calls.length, spies.transfer.mock.calls.length];
  const NOT_STAFF = [['a user who is not active staff', 7], ['a list', [5]], ['an object', { id: 5 }], ['a word', 'five'], ['a number with a tail', '5 OR 1'], ['the text 0', '0'], ['a fraction', 5.5], ['true', true]];

  test('the mark is the gate\'s own: the grant token reaches the route as a connection, the person\'s token does not', async () => {
    expect((await send(GRANT, 'PATCH', '/api/tasks/9', { task_title: 'Other words' })).status).toBe(200);
    expect(spies.update.mock.calls[0][3]).toBe(6);
    expect((await send(jwt.sign({ ...person, mcp_grant: { id: 41, levels: ['read'] } }, process.env.JWT_SECRET), 'PATCH', '/api/tasks/9', { task_title: 'x' })).status).toBe(403);   // the gate judged it: no write level
    expect(called()).toEqual([0, 1, 0]);
  });

  test.each(NOT_STAFF)('create for %s: 400, no task made', async (_n, to) => {
    expect(await send(GRANT, 'POST', '/api/tasks', { to, title: 'A task' })).toEqual({ status: 400, json: REFUSED });
    expect(called()).toEqual([0, 0, 0]);
  });

  test.each(NOT_STAFF)('hand over to %s: 400, nothing handed over', async (_n, to) => {
    expect(await send(GRANT, 'PATCH', '/api/tasks/9/transfer', { to })).toEqual({ status: 400, json: REFUSED });
    expect(called()).toEqual([0, 0, 0]);
  });

  // the generic change takes no holder and no sender from a connection, whoever is named: a holder changes by transfer
  test.each([['someone who is not active staff', 7], ['active staff', 5], ['the person', 6], ['null', null], ['a list', [5]]])(
    'a change that names a holder (%s): 400 "use transfer", nothing changed', async (_n, to) => {
      expect(await send(GRANT, 'PATCH', '/api/tasks/9', { task_to: to })).toEqual({ status: 400, json: USE_TRANSFER });
      expect(await send(GRANT, 'PATCH', '/api/tasks/9', { task_title: 'Other words', task_to: to })).toEqual({ status: 400, json: USE_TRANSFER });
      expect(called()).toEqual([0, 0, 0]);
      expect(spies.staff).not.toHaveBeenCalled();
    });

  test.each([['another active staff member', 5], ['someone who is not staff', 7], ['null', null], ['a list holding the person', [6]], ['an object', { id: 6 }], ['the person with a tail', '6 OR 1'], ['zero', 0], ['true', true]])(
    'a sender other than the person who connected it (%s): 400 on a create; a change takes no sender at all', async (_n, from) => {
      expect(await send(GRANT, 'POST', '/api/tasks', { to: 5, title: 'A task', from })).toEqual({ status: 400, json: SENDER });
      expect(await send(GRANT, 'PATCH', '/api/tasks/9', { task_from: from })).toEqual({ status: 400, json: NO_SENDER });
      expect(await send(GRANT, 'PATCH', '/api/tasks/9', { task_title: 'Other words', task_from: from })).toEqual({ status: 400, json: NO_SENDER });
      expect(called()).toEqual([0, 0, 0]);
    });

  test('a change takes no sender even when it names the person who connected the app', async () => {
    expect(await send(GRANT, 'PATCH', '/api/tasks/9', { task_from: 6 })).toEqual({ status: 400, json: NO_SENDER });
    expect(await send(GRANT, 'PATCH', '/api/tasks/9', { task_from: '6' })).toEqual({ status: 400, json: NO_SENDER });
    expect(await send(GRANT, 'PATCH', '/api/tasks/9', { ' Task_From ': 6 })).toEqual({ status: 400, json: NO_SENDER });
    expect(await send(GRANT, 'PATCH', '/api/tasks/9', { TASK_TO: 5 })).toEqual({ status: 400, json: USE_TRANSFER });
    expect(called()).toEqual([0, 0, 0]);
  });

  test('active staff, and the person as sender: create, change and hand over go to the service, as that person', async () => {
    expect((await send(GRANT, 'POST', '/api/tasks', { to: 5, title: 'A task' })).status).toBe(200);
    expect((await send(GRANT, 'POST', '/api/tasks', { to: '5', title: 'A task', from: 6 })).status).toBe(200);
    expect((await send(GRANT, 'PATCH', '/api/tasks/9', { task_title: 'Other words', task_due: '2031-01-06' })).status).toBe(200);
    expect((await send(GRANT, 'PATCH', '/api/tasks/9/transfer', { to: 5 })).status).toBe(200);
    expect(called()).toEqual([2, 1, 1]);
    expect(spies.create.mock.calls.map((c) => c[1].from)).toEqual([6, 6]);
  });

  test('a person\'s own request — same person, same app, no connection — is not looked at: any user, any sender', async () => {
    expect((await send(OWN, 'POST', '/api/tasks', { to: 7, title: 'A task', from: 5 })).status).toBe(200);
    expect((await send(OWN, 'PATCH', '/api/tasks/9', { task_to: 7, task_from: 7 })).status).toBe(200);
    expect((await send(OWN, 'PATCH', '/api/tasks/9', { task_to: [5], task_from: null })).status).toBe(200);
    expect((await send(OWN, 'PATCH', '/api/tasks/9/transfer', { to: 7 })).status).toBe(200);
    expect(called()).toEqual([1, 2, 1]);
    expect(spies.staff).not.toHaveBeenCalled();
  });
});
