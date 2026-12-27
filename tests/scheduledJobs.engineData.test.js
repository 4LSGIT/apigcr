// tests/scheduledJobs.engineData.test.js
//
/**
 * PATCH /scheduled-jobs/:id cannot make a job run an engine's work.
 *
 * lib/job_executor.js trusts what a row says: a mail_scheduled_send goes out AS
 * data.user, a campaign_send is marketing, a held_message carries every argument
 * of a text or email. The route took any data.type, so any staff login could
 * write one onto a job of its own, or rewrite a colleague's waiting mail.
 *
 *   - data.type is one of the three POST takes, for every caller;
 *   - a row that holds anything else keeps its data, whatever the body says;
 *   - name, time, limits and cron stay editable on both kinds;
 *   - what is stored afterwards is given to the real executeJob: no engine
 *     service is reached.
 *
 * Real router and executor. Stubs: the caller, one stored row, and the services
 * the executor hands engine work to.
 */
'use strict';

let mockAuth = null;
jest.mock('../lib/auth.jwtOrApiKey', () => jest.fn((req, _res, next) => { req.auth = mockAuth; next(); }));
jest.mock('../lib/taskQueue', () => ({ enqueueJobDispatch: jest.fn(async () => true), ACCEL_WINDOW_MS: 90000, DISPATCH_BUFFER_MS: 2000 }));

const fs = require('fs');
const path = require('path');
const express = require('express');
const { executeJob } = require('../lib/job_executor');

const CALLERS = [
  ['staff', { type: 'jwt', userId: 2, roles: ['staff'] }],
  ['an admin', { type: 'jwt', userId: 1, roles: ['admin', 'staff'] }],
  ['an API key', { type: 'api_key', scopes: null }],
];
const NOOP = { type: 'internal_function', function_name: 'noop', params: {} };
// Every type the executor dispatches on, with a payload that would run.
const ENGINE = {
  campaign_send: { campaign_id: 3, contact_id: 4 },
  campaign_pump: { campaign_id: 3 },
  held_message: { channel: 'email', purpose: 'automation', args: [{ from: 'a@firm.test', to: 'x@y.test', subject: 'S', text: 't', sent_by: 1 }] },
  held_call: { function_name: 'send_sms', params: { to: '5555550100', _execution_id: 5 } },
  task_due_reminder: { task_id: 6 },
  task_start_reminder: { task_id: 6 },
  mail_sent_read_seed: { user: 1, mailbox_id: 2 },
  mail_sent_case_link: { user: 1, mailbox_id: 2, case_id: 'c' },
  mail_scheduled_send: { user: 1, mailbox_id: 2, body: { to: ['x@y.test'], subject: 'S', text: 't' } },
};
const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'job_executor.js'), 'utf8');

let row; let updates; let tx; let ran;
const apply = (params, sql) => {
  const cols = [...sql.matchAll(/(\w+) = \?/g)].map((m) => m[1]);
  expect(cols.pop()).toBe('id');
  cols.forEach((c, i) => { row[c] = c === 'data' ? JSON.parse(params[i]) : params[i]; });
  if (/status = 'pending'/.test(sql)) row.status = 'pending';
};
const queryOn = (conn) => async (sql, params = []) => {
  const s = String(sql).replace(/\s+/g, ' ').trim();
  if (/^SELECT id, status, type(, data)? FROM scheduled_jobs WHERE id = \?( FOR UPDATE)?$/.test(s)) {
    if (/ FOR UPDATE$/.test(s)) tx.push(`lock on ${conn}`);
    return [[{ ...row }]];
  }
  if (/^UPDATE scheduled_jobs SET /.test(s)) { updates.push(s); tx.push(`update on ${conn}`); apply(params, s); return [{ affectedRows: 1 }]; }
  throw new Error(`unexpected SQL: ${s}`);
};
const db = { query: queryOn('pool'), withTransaction: async (fn) => { tx.push('begin'); const r = await fn({ query: queryOn('conn') }); tx.push('end'); return r; } };

let server; let base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/scheduled_jobs'));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });
beforeEach(() => {
  updates = []; tx = []; ran = [];
  row = { id: 9, status: 'pending', type: 'one_time', name: 'mine', data: { ...NOOP } };
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  for (const [mod, fns] of [
    ['../services/campaignService', ['executeSend', 'runPump']], ['../services/sendGate', ['release', 'releaseCall']],
    ['../services/taskService', ['getTask']], ['../services/mailbox/mailboxSendService', ['seedSentReadState', 'linkSentCase']],
    ['../services/mailbox/mailboxScheduledSendService', ['runScheduledSend']],
  ]) for (const f of fns) jest.spyOn(require(mod), f).mockImplementation(async () => { ran.push(f); return f === 'getTask' ? null : {}; });
});
afterEach(() => jest.restoreAllMocks());

async function patch(who, body) {
  mockAuth = who;
  const r = await fetch(`${base}/scheduled-jobs/9`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
  return { status: r.status, json: await r.json() };
}
const OK = { success: true, id: 9, message: 'Job updated' };
const NOT_A_TYPE = { error: 'data.type must be webhook, internal_function or custom_code' };

test('the table holds every type the executor runs, and each reaches its service (or the refusals below prove nothing)', async () => {
  const types = [...new Set([...SRC.matchAll(/\btype === ['"](\w+)['"]/g)].map((m) => m[1]))];
  expect(types.sort()).toEqual(['webhook', 'internal_function', 'custom_code', ...Object.keys(ENGINE)].sort());
  for (const [type, d] of Object.entries(ENGINE)) {
    ran = [];
    await executeJob({ id: 9, data: { type, ...d } }, db);
    expect([type, ran.length]).toEqual([type, 1]);
  }
});

describe.each(CALLERS)('%s', (_n, who) => {
  test.each(Object.entries(ENGINE))('a job of their own set to %s → 400, and what is stored runs nothing of an engine', async (type, d) => {
    for (const more of [{}, { scheduled_time: '2027-01-05T10:00:00Z', name: 'x' }]) expect(await patch(who, { data: { type, ...d }, ...more })).toEqual({ status: 400, json: NOT_A_TYPE });
    expect(updates).toEqual([]);
    expect(row.data).toEqual(NOOP);
    await executeJob(row, db);
    expect(ran).toEqual([]);
  });
  test('any other type → 400: absent, another case, a list, no text at all, one nobody runs', async () => {
    for (const type of [undefined, null, '', 'Webhook', 'webhook ', ['webhook'], ['held_message'], { toString: 1, valueOf: 1 }, 'sequence_step', 'x']) expect([type, await patch(who, { data: { ...NOOP, type } })]).toEqual([type, { status: 400, json: NOT_A_TYPE }]);
    expect(updates).toEqual([]);
  });
  test.each(Object.entries(ENGINE))('a stored %s keeps its data, whatever the body says', async (type, d) => {
    for (const asText of [false, true]) for (const data of [{ type, ...d, user: 7 }, NOOP, { type: 'webhook', url: 'https://a.example/x' }, { type: 'custom_code', code: '1;', code_mode: 'safe' }]) {
      const stored = { type, ...d };
      row.data = asText ? JSON.stringify(stored) : stored;
      const r = await patch(who, { data, name: 'x' });
      expect([r.status, r.json.error]).toEqual([409, expect.stringMatching(/what it runs cannot be changed here/)]);
      expect([updates, row.name, row.data]).toEqual([[], 'mine', asText ? JSON.stringify(stored) : stored]);
    }
  });
  test.each(['sequence_step', 'workflow_resume', 'hook_retry'])('a %s row keeps its data, even one that reads like a user\'s', async (type) => {
    for (const stored of [{ execution_id: 1, target_id: 2 }, NOOP]) {
      row = { ...row, type, data: stored };
      expect((await patch(who, { data: NOOP })).status).toBe(409);
    }
    expect(updates).toEqual([]);
  });
  test('name, description, time, limits: open on an engine\'s job as on any other, its data untouched', async () => {
    for (const data of [NOOP, { type: 'mail_scheduled_send', ...ENGINE.mail_scheduled_send }, { type: 'held_message', ...ENGINE.held_message }]) for (const body of [{ name: 'n' }, { description: 'd' }, { scheduled_time: '2027-01-05T10:00:00Z' }, { max_attempts: 2 }, { backoff_seconds: 60 }, { max_executions: 4 }, { expires_at: '2028-01-05T10:00:00Z' }, { recurrence_rule: '0 9 * * 1' }]) {
      row.data = data; updates = []; tx = [];
      expect(await patch(who, body)).toEqual({ status: 200, json: OK });
      expect(updates).toHaveLength(1);
      expect(updates[0]).toContain(`${Object.keys(body)[0]} = ?`);
      expect(updates[0]).not.toContain('data = ?');
      expect([row.data, tx]).toEqual([data, ['update on pool']]);
    }
  });
  test('Retry on a failed engine job still puts it back to pending', async () => {
    row = { ...row, status: 'failed', data: { type: 'held_message', ...ENGINE.held_message } };
    expect((await patch(who, { scheduled_time: new Date().toISOString() })).status).toBe(200);
    expect(row.status).toBe('pending');
  });
  test('the three types a request may write are still written, from one to another, judged and written under one lock', async () => {
    for (const data of [{ type: 'webhook', url: 'https://a.example/x', method: 'post' }, { type: 'custom_code', code: '1;', code_mode: 'safe' }, NOOP]) {
      tx = [];
      expect(await patch(who, { data })).toEqual({ status: 200, json: OK });
      expect([row.data, tx]).toEqual([data, ['begin', 'lock on conn', 'update on conn', 'end']]);
    }
    await executeJob(row, db);
    expect(ran).toEqual([]);
  });
});
