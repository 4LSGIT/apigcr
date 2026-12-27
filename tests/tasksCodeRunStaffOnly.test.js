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
