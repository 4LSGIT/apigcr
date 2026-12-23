/**
 * tests/staffGreetings.test.js
 *
 * Every system message that greets a member of staff does it by lib/staffName
 * goesBy, FROM THE ROW ITS OWN QUERY READ: the task digest (email + SMS), the
 * events digest, the follow-ups digest and the Support Inbox reply. (The
 * feature-request emails: tests/featureRequestEmails.test.js, same method.)
 *
 * HARNESS: the real services over a fake db whose users rows hold ONLY the
 * columns the statement selects (tests/helpers/projectedRow.js) — a query that
 * loses user_lname or user_name_style greets by the first name, and fails here.
 * Four profiles, so each of the six columns goesBy reads decides one greeting.
 * Unknown SQL THROWS. Mocked: the email and SMS senders, the settings read
 * (the staff SMS line), Hebcal.
 *
 *   npx jest tests/staffGreetings.test.js
 */
'use strict';

process.env.FIRM_TIMEZONE = 'America/Detroit';
process.env.IT_EMAIL = 'it@firm.test';
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString('base64');

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../services/settingsService', () => ({
  ...jest.requireActual('../services/settingsService'),
  getSetting: jest.fn(async (_db, key) => (key === 'sms_staff_from' ? '2485550000' : null)),
}));

const { sendEmail } = require('../services/emailService');
const { sendSms } = require('../services/phoneService');
const { projectedRow } = require('./helpers/projectedRow');

// user_real_name is a DIFFERENT name on purpose: no greeting may show it.
const BASE = {
  user: 5, username: 'u5', user_fname: 'Shoshana', user_lname: 'Beitner', user_name: 'Shoshana B',
  user_real_name: 'Someone Else', user_title: 'Mrs.', user_pname: 'Shosh', user_name_style: null,
  email: 'u5@firm.test', phone: '2485550105', allow_sms: 1, task_remind_freq: 'Monday', roles: 'staff',
  followup_digest_days: null, followup_digest_time: null,
};
// [label, the row's differences, the greeting, the column that decides it]
const PROFILES = [
  ['first name (no style)', {}, 'Shoshana'],
  ['formal: title + last name', { user_name_style: 'formal' }, 'Mrs. Beitner'],
  ['preferred name', { user_name_style: 'preferred' }, 'Shosh'],
  ['no first name: the display name', { user_fname: null }, 'Shoshana B'],
];

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
let errors;
beforeEach(() => {
  sendEmail.mockClear(); sendSms.mockClear();
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { const said = errors.mock.calls.map((c) => c.join(' ')); jest.restoreAllMocks(); expect(said).toEqual([]); });

describe.each(PROFILES)('%s', (_label, over, name) => {
  const U = { ...BASE, ...over };

  test('the task digest: its email and its SMS', async () => {
    const tasks = require('../lib/internal_functions/tasks');
    const db = { query: async (sql, params) => {
      const s = flat(sql);
      if (/^UPDATE tasks SET task_status = /.test(s)) return [{ affectedRows: 0 }];
      if (/ FROM users WHERE user = \?$/.test(s)) return [[projectedRow(s, { '': U })]];
      if (/ FROM tasks t /.test(s)) {
        expect(params[0]).toBe(5);
        return [[{ task_id: 9, task_status: 'Pending', task_title: 'Call the trustee', task_due: null, task_action_token: null, task_source: null }]];
      }
      throw new Error('unrouted: ' + s.slice(0, 120));
    } };
    const r = await tasks.run_task_digest({ user: 5, force: true }, db);
    expect(r).toMatchObject({ sent: 1 });
    expect(sendEmail.mock.calls[0][1].html).toContain(`Good morning, ${name}!`);
    expect(sendSms).toHaveBeenCalledTimes(1);
    expect(sendSms.mock.calls[0][3]).toMatch(new RegExp(`^Hi ${name}! Task summary for `));
  });

  test('the task digest for everyone reads the same columns', async () => {
    const tasks = require('../lib/internal_functions/tasks');
    const { DateTime } = require('luxon');
    const today = DateTime.now().setZone('America/Detroit').toFormat('cccc');
    const db = { query: async (sql) => {
      const s = flat(sql);
      if (/^UPDATE tasks SET task_status = /.test(s)) return [{ affectedRows: 0 }];
      if (/ FROM users WHERE task_remind_freq IS NOT NULL /.test(s)) return [[projectedRow(s, { '': { ...U, task_remind_freq: today } })]];
      if (/ FROM tasks t /.test(s)) return [[{ task_id: 9, task_status: 'Overdue', task_title: 'x', task_due: null }]];
      throw new Error('unrouted: ' + s.slice(0, 120));
    } };
    await tasks.run_task_digest({ force: true }, db);
    expect(sendEmail.mock.calls[0][1].html).toContain(`Good morning, ${name}!`);
    expect(sendSms.mock.calls[0][3]).toMatch(new RegExp(`^Hi ${name}! `));
  });

  test('the events digest', async () => {
    const eventService = require('../services/eventService');
    const db = { query: async (sql, params) => {
      const s = flat(sql);
      if (/^SELECT e\.event_id, .* FROM events e /.test(s)) {
        return [[{ event_id: 1, event_type: 'Hearing', event_title: 'Confirmation', event_date: '2026-12-23', event_time: '10:00:00', event_all_day: 0 }]];
      }
      if (/^SELECT value FROM app_settings WHERE `key` = 'event_digest_recipients'$/.test(s)) return [[{ value: '5' }]];
      if (/ FROM users WHERE user IN \(\?\)$/.test(s)) { expect(params).toEqual(['5']); return [[projectedRow(s, { '': U })]]; }
      throw new Error('unrouted: ' + s.slice(0, 120));
    } };
    const r = await eventService.sendEventDigest(db, { force: true, from: '2026-12-23', to: '2026-12-23' });
    expect(r).toMatchObject({ sent: 1 });
    expect(sendEmail.mock.calls[0][1].html).toContain(`Hi ${name},`);
  });

  test('the follow-ups digest: the row dueAt reads is the one render greets', async () => {
    const svc = require('../services/followupDigestService');
    const cal = require('../services/calendarService');
    jest.spyOn(cal, 'fetchHebcalEvents').mockResolvedValue([]);
    const now = new Date('2026-12-23T20:00:00Z');   // a Wednesday afternoon in Detroit
    const db = { query: async (sql) => {
      const s = flat(sql);
      if (/ FROM users WHERE followup_digest_on = 1 /.test(s)) return [[projectedRow(s, { '': U }, { followup_digest_time: '09:00:00' })]];
      if (/^SELECT id, user_id, state, attempts, error FROM followup_digests WHERE digest_date = \?$/.test(s)) return [[]];
      throw new Error('unrouted: ' + s.slice(0, 120));
    } };
    const { due } = await svc.dueAt(db, now, { defaultDays: 'Wednesday', defaultTime: '18:00:00' });
    expect(due).toHaveLength(1);
    const m = svc.render(svc.group([], { since: now }), { now, user: due[0], subject: 'Follow-ups', baseUrl: 'https://app.example.com/' });
    expect(m.text.split('\n')[0]).toMatch(new RegExp(`^Hi ${name}, `));
    expect(m.html).toContain(`<p>Hi ${name}, `);
  });

  test('the Support Inbox reply', async () => {
    const S = require('../services/issueReportService');
    const report = { id: 14, kind: 'problem', note: 'it broke', user_id: 5, user_name: 'the reports own column', created_at: '2026-11-20T03:00:00Z' };
    const db = { query: async (sql) => {
      const s = flat(sql);
      if (/^SELECT r\.id, .* FROM issue_reports r LEFT JOIN users u ON u\.user = r\.user_id WHERE r\.id = \? LIMIT 1$/.test(s)) {
        return [[projectedRow(s, { r: report, u: U })]];
      }
      if (/^UPDATE issue_reports SET /.test(s)) return [{ affectedRows: 1 }];
      if (/^SELECT resolved_at FROM issue_reports WHERE id = \?$/.test(s)) return [[{ resolved_at: null }]];
      throw new Error('unrouted: ' + s.slice(0, 120));
    } };
    const r = await S.respond(db, { id: 14, outcome: 'fixed', message: '', resolve: false, by: 'it', sentBy: 6 });
    expect(r).toMatchObject({ ok: true });
    const mail = sendEmail.mock.calls[0][1];
    expect(mail.to).toBe('u5@firm.test');
    expect(mail.text.split('\n')[0]).toBe(`Hi ${name},`);
    expect(mail.html).toContain(`>Hi ${name},</p>`);
  });
});

test('projectedRow: only what is selected; an unknown column throws, as MySQL does', () => {
  const sql = "SELECT r.id, u.email AS user_email, DATE_FORMAT(u.t, '%H:%i') AS t, x.* FROM a r";
  expect(projectedRow(sql, { r: { id: 1, secret: 2 }, u: { email: 'e', other: 3 }, x: { k: 4 } }, { t: '09:00' }))
    .toEqual({ id: 1, user_email: 'e', t: '09:00', k: 4 });
  expect(() => projectedRow('SELECT nope FROM a', { '': { id: 1 } })).toThrow(/Unknown column 'nope'/);
  expect(() => projectedRow("SELECT NOW() AS n FROM a", { '': {} })).toThrow(/no value supplied/);
});
