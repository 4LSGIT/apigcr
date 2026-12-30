// tests/taskOrigin.test.js
//
/**
 * Migadu-native T1 — what a task was made from (services/taskOriginService.js,
 * routes/api.tasks.js, api.mail.js, api.phoneComms.js, taskService.createTask).
 *   who     only a signed-in person who can read the message or the line; an API
 *           key 403; no read = one 404, whether it exists or not; nothing written;
 *   values  origin_type is one of two words, origin_id a positive whole number:
 *           an array, an object or '1 OR 1' is a 400 before any SQL;
 *   an email LINK makes the origin that message, with or without it being said;
 *   reading the routes' tasks and markers; a failed lookup leaves the mail and
 *           the texts as they were.
 * The REAL routers and services over the fake databases of
 * tests/helpers/mailboxS2World.js and phoneSPHWorld.js; the statements run on
 * MySQL in tests/taskOrigin.mysql.test.js (gated).
 * Run: npx jest tests/taskOrigin.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'task-origin-test-secret';
process.env.INTERNAL_API_KEY = 'yci_task_origin_internal';
process.env.EMAIL_DOMAINS = 'firm.test';

const express = require('express');
const jwt = require('jsonwebtoken');
const mailWorld = require('./helpers/mailboxS2World');
const phoneWorld = require('./helpers/phoneSPHWorld');
const taskService = require('../services/taskService');

const SS = 1; const READER = 5; const NOBODY = 9; // both worlds: attorney (reads all), a grantee, nobody
const L1 = '2485592400'; const L2 = '2489654574'; const P1 = '3135550001'; const P2 = '3135550002';

let W;
let made;
const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.db = W.db; next(); });
for (const r of ['api.tasks', 'api.mail', 'api.phoneComms']) app.use(require(`../routes/${r}`));
let server; let base;
beforeAll(async () => { await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); }); base = `http://127.0.0.1:${server.address().port}`; });
afterAll(async () => { await new Promise((r) => server.close(r)); });
beforeEach(() => {
  for (const m of ['log', 'error', 'warn']) jest.spyOn(console, m).mockImplementation(() => {});
  made = jest.spyOn(taskService, 'createTask').mockResolvedValue({ task_id: 77 });
});
afterEach(() => jest.restoreAllMocks());

async function call(method, url, user, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (user === 'key') headers['x-api-key'] = process.env.INTERNAL_API_KEY;
  else headers.Authorization = `Bearer ${jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles: [], aud: 'staff' }, process.env.JWT_SECRET)}`;
  const r = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}
/** POST a task → [status, message, what createTask got besides its own fields]. */
async function post(user, over) {
  made.mockClear();
  const r = await call('POST', '/api/tasks', user, { to: 5, title: 't', ...over });
  return [r.status, r.status === 200 ? null : r.json.message, made.mock.calls.length ? made.mock.calls[0].slice(2) : 'not created'];
}
const task = (task_id, over = {}) => W.T.tasks.push({
  task_id, task_title: `Task ${task_id}`, task_status: 'Pending', task_due: null, task_to: READER,
  task_origin_type: null, task_origin_id: null, task_link_type: null, task_link_id: null, ...over,
});

function seedMail() {
  W = mailWorld.makeWorld();
  W.user(SS, { roles: 'staff,attorney' }); W.user(READER, { roles: 'staff' }); W.user(NOBODY, { roles: 'staff' });
  W.mailbox(1); W.mailbox(2);
  W.grant(READER, 1, { read: 1 });
  W.message(101, { thread_key: 'root@x.test', message_id: 'root@x.test' });
  W.message(102, { thread_key: 'root@x.test', message_id: 'reply@x.test' });
  W.message(103);
  W.message(201, { mailbox_id: 2, thread_key: 'root@x.test', message_id: 'Reply@x.test' });   // a copy of 102 in a box READER cannot open
  W.message(202, { mailbox_id: 2 });
}
let ev;
function seedPhone() {
  W = phoneWorld.makeWorld();
  W.grant(READER, 1, { can_read: 1 });
  ev = { a: W.sms(L1, P1), other: W.sms(L2, P1), b: W.sms(L1, P2), hidden: W.sms(L1, P2, 'incoming', { suppressed: 1 }) };
}

describe('POST /api/tasks: who may say what a task was made from', () => {
  test('email: a reader yes; no read, or no such message: the same 404; an API key 403; nothing asked, nothing passed', async () => {
    seedMail();
    expect(await post(READER, { origin_type: 'email', origin_id: 101 })).toEqual([200, null, [{ origin: { type: 'email', id: 101 } }]]);
    expect(await post(SS, { origin_type: 'email', origin_id: '202' })).toEqual([200, null, [{ origin: { type: 'email', id: 202 } }]]);
    const refused = await post(READER, { origin_type: 'email', origin_id: 202 });
    expect(refused).toEqual([404, expect.any(String), 'not created']);
    expect(await post(READER, { origin_type: 'email', origin_id: 999 })).toEqual(refused);
    expect(await post('key', { origin_type: 'email', origin_id: 101 })).toEqual([403, 'a task made from a message needs a signed-in reader of it', 'not created']);
    expect(await post(READER, {})).toEqual([200, null, []]);
    expect(await post('key', {})).toEqual([200, null, []]);
    expect(await post(READER, { origin_type: null, origin_id: '' })).toEqual([200, null, []]);
  });

  test('phone: who can read the event\'s line; another line, a hidden event, no such one: the same 404; an API key 403', async () => {
    seedPhone();
    expect(await post(READER, { origin_type: 'phone', origin_id: ev.a })).toEqual([200, null, [{ origin: { type: 'phone', id: ev.a } }]]);
    expect(await post(SS, { origin_type: 'phone', origin_id: ev.other })).toEqual([200, null, [{ origin: { type: 'phone', id: ev.other } }]]);
    for (const [who, id] of [[READER, ev.other], [NOBODY, ev.a], [READER, ev.hidden], [SS, ev.hidden], [READER, 9999]]) {
      expect([who, id, await post(who, { origin_type: 'phone', origin_id: id })]).toEqual([who, id, [404, 'Conversation not found', 'not created']]);
    }
    const party = W.T.phone_event_log.find((e) => e.id === ev.a);
    party.other_party = null;                                     // an event with no outside number is in no conversation
    expect((await post(READER, { origin_type: 'phone', origin_id: ev.a }))[0]).toBe(404);
    expect((await post('key', { origin_type: 'phone', origin_id: ev.b }))[0]).toBe(403);
  });

  test('typed before any SQL: another word, an array, a fraction, half a pair', async () => {
    seedMail();
    const type = 'origin_type must be one of email, phone';
    const id = 'origin_id must be a positive whole number';
    for (const [over, message] of [
      [{ origin_type: 'case', origin_id: 101 }, type], [{ origin_type: ['email'], origin_id: 101 }, type], [{ origin_id: 101 }, type], [{ origin_type: {}, origin_id: 101 }, type],
      [{ origin_type: 'email' }, id], [{ origin_type: 'email', origin_id: [101] }, id], [{ origin_type: 'email', origin_id: 0 }, id], [{ origin_type: 'email', origin_id: -1 }, id],
      [{ origin_type: 'email', origin_id: 1.5 }, id], [{ origin_type: 'email', origin_id: '101 OR 1' }, id], [{ origin_type: 'email', origin_id: true }, id], [{ origin_type: 'email', origin_id: '99999999999999999999' }, id],
    ]) {
      W.statements.length = 0;
      expect([over, await post(READER, over)]).toEqual([over, [400, message, 'not created']]);
      expect(W.statements.filter((s) => /mail_messages|phone_event_log/.test(JSON.stringify(s)))).toEqual([]);
    }
  });

  test('a link to an email IS the origin, said or not; another message beside it is a 400; an API key keeps the link\'s refusal', async () => {
    seedMail();
    const link = { link_type: 'email', link_id: '101' };
    const both = [200, null, [{ origin: { type: 'email', id: 101 } }]];
    expect(await post(READER, link)).toEqual(both);
    expect(await post(READER, { ...link, origin_type: 'email', origin_id: 101 })).toEqual(both);
    for (const o of [{ origin_type: 'email', origin_id: 102 }, { origin_type: 'phone', origin_id: 101 }]) {
      expect((await post(READER, { ...link, ...o })).slice(0, 1).concat(made.mock.calls.length)).toEqual([400, 0]);
    }
    expect(await post('key', link)).toEqual([403, 'an email link needs a signed-in reader of that mailbox', 'not created']);
    // a case link says nothing about the message: the origin is its own
    expect(await post(READER, { link_type: 'case', link_id: 'ABCD2345', origin_type: 'email', origin_id: 101 })).toEqual(both);
  });
});

describe('createTask: the INSERT', () => {
  const run = async (opts, internal) => {
    made.mockRestore();
    let ins = null;
    const db = { query: async (sql, p) => { if (/INSERT INTO tasks/.test(sql)) { ins = [String(sql).replace(/\s+/g, ' '), p]; return [{ insertId: 9, affectedRows: 1 }]; } return [[{}]]; } };
    await taskService.createTask(db, { to: 5, from: 6, title: 't', send_assignment_email: false, ...opts }, internal);
    return ins;
  };
  test('names the columns only when there is an origin, with a value for each; a request field cannot carry one', async () => {
    const [sql, p] = await run({}, { origin: { type: 'phone', id: 12 } });
    expect(sql).toContain('task_action_token, task_origin_type, task_origin_id)');
    expect(p.slice(-2)).toEqual(['phone', 12]);
    expect(p).toHaveLength((sql.match(/\?/g) || []).length);
    const [plain, q] = await run({ origin: { type: 'phone', id: 12 }, origin_type: 'phone', origin_id: 12, task_origin_id: 12 }, null);
    expect(plain).not.toContain('origin');
    expect(q).toHaveLength((plain.match(/\?/g) || []).length);
  });
  test('an origin of another shape is a programming error, and nothing is written', async () => {
    made.mockRestore();
    const wrote = [];
    const db = { query: async (sql) => { if (/INSERT|UPDATE/.test(sql)) wrote.push(sql); return [[]]; } };
    for (const origin of [{ type: 'case', id: 1 }, { type: 'email', id: '1' }, { type: 'email', id: 0 }, { type: 'email' }]) {
      await expect(taskService.createTask(db, { to: 5, title: 't' }, { origin })).rejects.toThrow('origin must be { type, id }');
    }
    expect(wrote).toEqual([]);
  });
  test('PATCH cannot write them', async () => {
    seedMail();
    for (const f of ['task_origin_type', 'task_origin_id', 'origin_id']) {
      expect([f, (await call('PATCH', '/api/tasks/9', READER, { [f]: 'email' })).status]).toEqual([f, 400]);
    }
  });
});

describe('reading: mail', () => {
  const shaped = (id, over = {}) => ({ id, title: `Task ${id}`, to: { id: READER, name: 'User 5' }, status: 'Pending', open: true, due: null, ...over });
  beforeEach(() => {
    seedMail();
    task(1, { task_origin_type: 'email', task_origin_id: 101, task_link_type: 'case', task_link_id: 'ABCD2345', task_due: '2026-12-31' });
    task(2, { task_link_type: 'email', task_link_id: '101', task_status: 'Completed' });            // made before the origin existed
    task(3, { task_origin_type: 'email', task_origin_id: 101, task_link_type: 'email', task_link_id: '101', task_to: 200 }); // both: once
    task(4, { task_origin_type: 'email', task_origin_id: 101, task_status: 'Deleted' });
    task(5, { task_origin_type: 'email', task_origin_id: 201 });                                    // made by a colleague from their copy of 102
    task(6, { task_origin_type: 'phone', task_origin_id: 103 });
    task(7, { task_link_type: 'case', task_link_id: '103' });
    task(8, { task_origin_type: 'email', task_origin_id: 9999 });                                   // its message is gone
  });

  test('the open conversation and one message: each message its own tasks, open first and newest first', async () => {
    const t = await call('GET', '/api/mail/threads/root%40x.test', READER);
    expect(t.status).toBe(200);
    expect(t.json.messages.map((m) => [m.id, m.tasks])).toEqual([
      [101, [shaped(3, { to: { id: 200, name: null } }), shaped(1, { due: '2026-12-31' }), shaped(2, { status: 'Completed', open: false })]],
      [102, [shaped(5)]],
    ]);
    const one = await call('GET', '/api/mail/messages/103', READER);
    expect(one.json.messages.map((m) => [m.id, m.tasks])).toEqual([[103, []]]);
  });

  test('the list: { open, done } or null, in two statements however many rows', async () => {
    W.statements.length = 0;
    const l = await call('GET', '/api/mail/messages', READER);
    expect(Object.fromEntries(l.json.messages.map((m) => [m.id, m.task_counts]))).toEqual({ 101: { open: 2, done: 1 }, 102: { open: 1, done: 0 }, 103: null });
    expect(W.statements.filter((s) => /FROM tasks|SELECT id, message_id FROM/.test(JSON.stringify(s)))).toHaveLength(2);
  });

  test('somebody who cannot open the message gets no task of it', async () => {
    expect((await call('GET', '/api/mail/messages/101', NOBODY)).status).toBe(404);
    expect((await call('GET', '/api/mail/threads/root%40x.test', NOBODY)).status).toBe(404);
    expect((await call('GET', '/api/mail/messages', NOBODY)).json.messages).toEqual([]);
  });

  test('a failed task lookup leaves the mail as it was', async () => {
    const query = W.db.query;
    W.db.query = (sql, p) => (/FROM tasks/.test(String(sql)) ? Promise.reject(Object.assign(new Error("Unknown column 'task_origin_id'"), { code: 'ER_BAD_FIELD_ERROR' })) : query(sql, p));
    const t = await call('GET', '/api/mail/threads/root%40x.test', READER);
    expect([t.status, t.json.messages.map((m) => [m.id, m.tasks])]).toEqual([200, [[101, undefined], [102, undefined]]]);
    expect((await call('GET', '/api/mail/messages', READER)).json.messages).toHaveLength(3);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[taskOrigin]'), 'ER_BAD_FIELD_ERROR', expect.any(String));
  });
});

describe('reading: phone', () => {
  beforeEach(() => {
    seedPhone();
    task(1, { task_origin_type: 'phone', task_origin_id: ev.a });
    task(2, { task_origin_type: 'phone', task_origin_id: ev.other });
    task(3, { task_origin_type: 'phone', task_origin_id: ev.b, task_status: 'Completed' });
    task(4, { task_origin_type: 'phone', task_origin_id: ev.b, task_status: 'Deleted' });
    task(5, { task_origin_type: 'email', task_origin_id: ev.a });
  });
  const ids = (r) => r.json.tasks.map((t) => t.id);
  const counts = (r) => Object.fromEntries(r.json.conversations.map((c) => [c.other_party, c.task_counts]));

  test('a conversation is a line and a number: the line\'s own tasks; All numbers, those of every line the caller reads', async () => {
    expect(ids(await call('GET', `/api/phone-lines/1/conversations/${P1}`, READER))).toEqual([1]);
    expect(ids(await call('GET', `/api/phone-lines/2/conversations/${P1}`, SS))).toEqual([2]);
    expect(ids(await call('GET', `/api/phone-lines/all/conversations/${P1}`, READER))).toEqual([1]);
    expect(ids(await call('GET', `/api/phone-lines/all/conversations/${P1}`, SS))).toEqual([2, 1]);
    expect((await call('GET', `/api/phone-lines/1/conversations/${P2}`, READER)).json.tasks).toEqual([{ id: 3, title: 'Task 3', to: { id: 5, name: 'Shoshana' }, status: 'Completed', open: false, due: null }]);
  });

  test('the lists carry the marker, in one lookup', async () => {
    W.statements.length = 0;
    expect(counts(await call('GET', '/api/phone-lines/1/conversations', READER))).toEqual({ [P1]: { open: 1, done: 0 }, [P2]: { open: 0, done: 1 } });
    expect(W.statements.filter((s) => /FROM tasks/.test(JSON.stringify(s)))).toHaveLength(1);
    expect(counts(await call('GET', '/api/phone-lines/all/conversations', READER))[P1]).toEqual({ open: 1, done: 0 });
    expect(counts(await call('GET', '/api/phone-lines/all/conversations', SS))[P1]).toEqual({ open: 2, done: 0 });
  });

  test('a line the caller cannot read answers nothing; an earlier page carries no tasks', async () => {
    expect((await call('GET', `/api/phone-lines/2/conversations/${P1}`, READER)).json.tasks).toBeUndefined();
    W.sms(L1, P1); W.sms(L1, P1);
    const first = await call('GET', `/api/phone-lines/1/conversations/${P1}?limit=1`, READER);
    expect([ids(first), typeof first.json.next_cursor]).toEqual([[1], 'string']);
    const older = await call('GET', `/api/phone-lines/1/conversations/${P1}?limit=1&cursor=${encodeURIComponent(first.json.next_cursor)}`, READER);
    expect([older.status, older.json.tasks]).toEqual([200, undefined]);
  });
});
