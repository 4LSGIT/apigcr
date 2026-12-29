/**
 * users.task_email_mode (lib/taskEmailMode.js) — the ungated half. The SQL
 * those gates read runs on MySQL in tests/taskEmailMode.mysql.test.js (users
 * column, getTask's from_id through the users join, the editors); CI has no
 * twin DB, so this file pins each gate on a fake db that answers by statement
 * and THROWS on any it does not know — notifyAssignment swallows errors, so a
 * gate that "sent nothing" could be a crash; every negative case has its
 * positive control in the same harness.
 *
 *   - cleanMode / isAutomated / digestOnly, the whole table;
 *   - taskService.notifyAssignment: 'digest' + from 0 → nothing; a person's
 *     task, a transfer, NULL / 'all' → the email and the text;
 *   - lib/job_executor task_due_reminder / task_start_reminder the same, the
 *     skip reported in the job result;
 *   - the users SELECT at each site names task_email_mode (the mode is read
 *     when the send happens, from the row the site already reads).
 * Only the transports are stubbed (emailService, phoneService).
 */
'use strict';

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ messageId: 'm' })) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({ ok: true })) }));

const emailService = require('../services/emailService');
const phoneService = require('../services/phoneService');
const { cleanMode, isAutomated, digestOnly, MODES } = require('../lib/taskEmailMode');
const taskService = require('../services/taskService');
const { executeJob } = require('../lib/job_executor');

beforeEach(() => {
  emailService.sendEmail.mockClear();
  phoneService.sendSms.mockClear();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('lib/taskEmailMode', () => {
  test('MODES', () => expect(MODES).toEqual(['all', 'digest']));

  test('cleanMode: blank / all → NULL, digest → digest (any case, trimmed), anything else refused', () => {
    for (const v of [undefined, null, '', '  ', 'all', 'ALL', ' All ']) expect(cleanMode(v)).toEqual({ value: null });
    for (const v of ['digest', 'DIGEST', ' Digest ']) expect(cleanMode(v)).toEqual({ value: 'digest' });
    for (const v of ['none', 'summary', 1, 0, true, {}, ['digest']]) expect(cleanMode(v).error).toMatch(/"all" or "digest"/);
  });

  test('isAutomated: task_from 0 only — getTask shape or a raw row; null / missing / a person is not', () => {
    expect(isAutomated({ from: { id: 0 } })).toBe(true);
    expect(isAutomated({ from: { id: '0' } })).toBe(true);
    expect(isAutomated({ task_from: 0 })).toBe(true);
    for (const t of [{ from: { id: 6 } }, { from: { id: null } }, { from: { id: '' } }, { from: {} }, { task_from: 5 }, {}, null, undefined]) {
      expect(isAutomated(t)).toBe(false);
    }
  });

  test("digestOnly: 'digest' AND automated, nothing else", () => {
    const auto = { from: { id: 0 } }; const person = { from: { id: 6 } };
    expect(digestOnly({ task_email_mode: 'digest' }, auto)).toBe(true);
    expect(digestOnly({ task_email_mode: 'digest' }, person)).toBe(false);
    for (const m of [null, undefined, 'all', 'DIGEST', '']) expect(digestOnly({ task_email_mode: m }, auto)).toBe(false);
    expect(digestOnly(null, auto)).toBe(false);
  });
});

// A db that answers the statements these sends make — and throws on any other.
function fakeDb({ mode = null, fromId = 0 } = {}) {
  const calls = [];
  return {
    calls,
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      calls.push(s);
      if (/^SELECT t\.\*, uf\.user AS from_id/.test(s)) {
        return [[{ task_id: params[0], task_status: 'Pending', task_title: 'Deadline tomorrow', task_desc: '',
          task_due: '2026-12-22', task_start: null, task_date: new Date(), task_notification: 0,
          from_id: fromId, from_name: fromId === 0 ? 'Automations' : 'Fred', to_id: 5, to_name: 'Shoshana',
          task_action_token: 'TOKENTOKENTOKENTOKENTO', task_source: null, task_link_type: null, task_link_id: null }]];
      }
      if (/^SELECT email, phone, allow_sms, task_email_mode FROM users WHERE user = \?$/.test(s)) {
        return [[{ email: 'sb@twin.test', phone: '2489654574', allow_sms: 1, task_email_mode: mode }]];
      }
      if (/^SELECT `value` FROM app_settings WHERE `key` = \? LIMIT 1$/.test(s)) {
        return [[{ value: params[0] === 'sms_staff_from' ? '2486213656' : null }]];
      }
      throw new Error('fakeDb: unrouted statement: ' + s.slice(0, 120));
    },
  };
}
const sent = () => ({ emails: emailService.sendEmail.mock.calls.length, texts: phoneService.sendSms.mock.calls.length });

describe('taskService.notifyAssignment', () => {
  const run = async (opts, verb) => {
    const db = fakeDb(opts);
    const task = await taskService.getTask(db, 42);
    await taskService.notifyAssignment(db, task, verb);
    return db;
  };

  test("'digest' + from Automations → no email, no text (and the users row was read)", async () => {
    const db = await run({ mode: 'digest', fromId: 0 });
    expect(sent()).toEqual({ emails: 0, texts: 0 });
    expect(db.calls.some((s) => /task_email_mode FROM users/.test(s))).toBe(true);
    expect(console.error).not.toHaveBeenCalled();   // nothing failed: it chose not to send
  });

  test("'digest' + a person's task → the email and the text", async () => {
    await run({ mode: 'digest', fromId: 6 });
    expect(sent()).toEqual({ emails: 1, texts: 1 });
    expect(emailService.sendEmail.mock.calls[0][1].subject).toBe('New Task Assigned: Deadline tomorrow');
  });

  test("'digest' + a transfer of an Automations task → notified", async () => {
    await run({ mode: 'digest', fromId: 0 }, 'transferred to you');
    expect(sent()).toEqual({ emails: 1, texts: 1 });
  });

  test.each([[null], ['all']])('mode %p + from Automations → the email and the text, as before', async (mode) => {
    await run({ mode, fromId: 0 });
    expect(sent()).toEqual({ emails: 1, texts: 1 });
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe.each([['task_due_reminder', '⏰ Task Due Today: '], ['task_start_reminder', '\u{1F514} Task Starts Today: ']])(
  'job_executor %s', (type, prefix) => {
    const run = (opts) => executeJob({ id: 9, data: JSON.stringify({ type, task_id: 42 }) }, fakeDb(opts));

    test("'digest' + from Automations → skipped, nothing sent", async () => {
      expect(await run({ mode: 'digest', fromId: 0 })).toEqual({ skipped: true, reason: 'assignee takes automated tasks in the digest' });
      expect(sent()).toEqual({ emails: 0, texts: 0 });
    });

    test("'digest' + a person's task → sent", async () => {
      const r = await run({ mode: 'digest', fromId: 6 });
      expect(r).toMatchObject({ task_id: 42, sent_to: 'sb@twin.test', sms: true });
      expect(sent()).toEqual({ emails: 1, texts: 1 });
      expect(emailService.sendEmail.mock.calls[0][1].subject).toBe(prefix + 'Deadline tomorrow');
    });

    test.each([[null], ['all']])('mode %p + from Automations → sent, as before', async (mode) => {
      expect(await run({ mode, fromId: 0 })).toMatchObject({ sent_to: 'sb@twin.test' });
      expect(sent()).toEqual({ emails: 1, texts: 1 });
    });
  });

// ── POST /api/auth/update-profile — the rules (the real row: the twin) ────────
describe('POST /api/auth/update-profile { task_email_mode }', () => {
  const http = require('http');
  const express = require('express');
  const jwt = require('jsonwebtoken');
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'task-email-mode-unit-secret';
  const profile = require('../routes/auth.profile');

  function profileDb(stored) {
    const calls = [];
    return {
      calls,
      query: async (sql, params = []) => {
        const s = String(sql).replace(/\s+/g, ' ').trim();
        calls.push({ sql: s, params });
        if (/^SELECT u\.user, u\.username, u\.user_type, u\.task_email_mode, .*, s\.password_hash FROM users u .* WHERE u\.user = \?$/.test(s)) return [[{ user: 5, username: 'sb', user_fname: 'S', user_lname: 'B', user_name: 'S B', task_email_mode: stored, user_auth: 'authorized', roles: 'staff', email: 'sb@twin.test', recovery_email: null }]];
        if (/^UPDATE users SET /.test(s)) return [{ affectedRows: 1 }];
        if (/^SELECT user, username, user_type, .* FROM users WHERE user = \?$/.test(s)) return [[{ user: 5, username: 'sb' }]];
        if (/jwt_api_audit_log/.test(s)) return [{ affectedRows: 1 }];
        throw new Error('profileDb: unrouted statement: ' + s.slice(0, 120));
      },
    };
  }
  function post(body, stored = null) {
    const db = profileDb(stored);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = db; next(); });
    app.use(profile);
    const token = jwt.sign({ sub: 5, username: 'sb', user_type: 1, user_auth: 'authorized', roles: ['staff'], aud: 'staff' },
      process.env.JWT_SECRET, { expiresIn: '5m' });
    return new Promise((resolve, reject) => {
      const server = app.listen(0, () => {
        const payload = JSON.stringify(body);
        const req = http.request({ port: server.address().port, path: '/api/auth/update-profile', method: 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(data || '{}'), db }); });
        });
        req.on('error', (e) => { server.close(); reject(e); });
        req.write(payload);
        req.end();
      });
    });
  }
  const base = (extra) => ({ user_fname: 'S', user_lname: 'B', username: 'sb', email: 'sb@twin.test', phone: '2489654574',
    allow_sms: 1, task_remind_freq: 'Monday', ...extra });
  const update = (r) => r.db.calls.find((c) => /^UPDATE users SET /.test(c.sql));

  test("'digest' and 'all' are written (NULL for all); absent key → the column is not in the UPDATE", async () => {
    let r = await post(base({ task_email_mode: 'digest' }));
    expect(r.status).toBe(200);
    expect(update(r).sql).toMatch(/task_email_mode = \?/);
    expect(update(r).params.slice(-2)).toEqual(['digest', 5]);
    r = await post(base({ task_email_mode: 'all' }));
    expect(update(r).params.slice(-2)).toEqual([null, 5]);
    r = await post(base({}), 'digest');
    expect(r.status).toBe(200);
    expect(update(r).sql).not.toMatch(/task_email_mode/);
  });

  test("'digest' with no day → 400, sent or stored; 'all' with no day is fine", async () => {
    let r = await post(base({ task_email_mode: 'digest', task_remind_freq: '' }));
    expect([r.status, r.body.error]).toEqual([400, 'Daily summary only needs at least one Task Reminder Day']);
    expect(update(r)).toBeUndefined();
    r = await post(base({ task_remind_freq: '' }), 'digest');       // stored digest, days cleared, key absent
    expect(r.status).toBe(400);
    expect(update(r)).toBeUndefined();
    r = await post(base({ task_remind_freq: '', task_email_mode: 'all' }), 'digest');   // switching off at the same time
    expect(r.status).toBe(200);
    r = await post(base({ task_remind_freq: '' }), null);
    expect(r.status).toBe(200);
  });

  test('an unknown value → 400, nothing written', async () => {
    const r = await post(base({ task_email_mode: 'sometimes' }));
    expect([r.status, r.body.error]).toEqual([400, 'task_email_mode must be "all" or "digest"']);
    expect(update(r)).toBeUndefined();
  });
});
