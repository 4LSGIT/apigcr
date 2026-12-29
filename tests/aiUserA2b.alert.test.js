// tests/aiUserA2b.alert.test.js
//
// AI user A2b: a task that is NOT made because it names a hidden AI user
// (lib/userKind.js) raises one alert, in ONE place: services/taskService.js
// createTask (alertHiddenAiRefusal), and only when nobody was told directly:
// a call with no actor, or an event's reminder. "An event's reminder" is what
// eventService.spawnReminderTask says through createTask's third argument;
// it is never read off the task (a request chooses link_type and source).
// The site in the alert's keys is one of a closed list: no caller's text.
//
// WHAT IS HELD (the REAL task service and event service on a stand-in
// database; lib/alerting.js alert() is spied, so what it is handed is read):
//   - the alert's fields, for a holder and for a sender: kind, severity
//     error, the group and dedup keys (site, user, role, UTC day), the user
//     as its reference; no task title or text in it;
//   - it is awaited: written before the refusal is thrown;
//   - an alert that throws, rejects or answers nothing leaves the refusal as
//     it was (status 400, the same sentence);
//   - nothing is raised for a person, an AI user shown as staff, an id no row
//     holds, or a hidden AI user that is the sender of its own task;
//   - the site: 'event_reminder' by the internal argument only; a source
//     this code base passes (swept from the callers), else 'task'; forty
//     spellings of a source are one key;
//   - the link in the message: a plain word and a number, or nothing;
//   - an event made by a signed-in person with a reminder for a hidden AI
//     user: the event is made, the reminder is not, and the alert is raised;
//   - updateTask and transferTask raise none: each answers its caller.
// The one row a day, by system_alerts' unique key: tests/aiUserA2b.mysql.test.js.
// Users (none is real): 5 and 6 people, 20 a hidden AI user, 21 an AI user
// shown as staff. Only `//` comments in this file.
//
// Run: npx jest --runTestsByPath tests/aiUserA2b.alert.test.js
'use strict';

jest.mock('../services/gcalService', () => ({ createEvent: jest.fn(), updateEvent: jest.fn(), deleteEvent: jest.fn() }));
jest.mock('../services/logService', () => ({ createLogEntry: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn().mockResolvedValue({ ok: true }) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn().mockResolvedValue({ ok: true }) }));
jest.mock('../services/settingsService', () => ({ getSetting: jest.fn().mockResolvedValue('automations@example.test') }));

const alerting = require('../lib/alerting');
const taskService = require('../services/taskService');
const eventService = require('../services/eventService');

const KIND = { 5: [1, 0], 6: [1, 0], 20: [2, 0], 21: [2, 1] };
const FOR = 'That user cannot be given tasks.';
const FROM = 'That user cannot be the sender of a task.';
const TODAY = () => new Date().toISOString().slice(0, 10);
const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));

let inserts; let alert;
function makeDb() {
  inserts = [];
  const task = { task_id: 9, task_from: 6, task_to: 5, task_status: 'Pending', task_title: 'x', task_desc: '', task_due: null, task_start: null, task_date: new Date(0), task_notification: 0, task_source: null, task_action_token: 'made-up-token', task_link_type: null, task_link_id: null };
  const query = jest.fn(async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT user, user_type, ai_as_staff FROM users WHERE user IN/.test(s)) return [params.filter((id) => KIND[id]).map((id) => ({ user: id, user_type: KIND[id][0], ai_as_staff: KIND[id][1] })), []];
    if (/^SELECT user, user_name, email, user_type, ai_as_staff FROM users WHERE user = \?$/.test(s)) return [KIND[params[0]] ? [{ user: params[0], user_name: 'Made Up', email: null, user_type: KIND[params[0]][0], ai_as_staff: KIND[params[0]][1] }] : [], []];
    if (/^INSERT INTO tasks/.test(s)) { inserts.push([params[0], params[1]]); return [{ insertId: 900 + inserts.length }, []]; }
    if (/^INSERT INTO events/.test(s)) return [{ insertId: 70, affectedRows: 1 }, []];
    if (/^(INSERT|UPDATE|DELETE)\b/.test(s)) return [{ insertId: 1, affectedRows: 1 }, []];
    if (/FROM tasks t/.test(s)) return [[{ ...task, from_id: 6, from_name: 'Made Up Six', to_id: 5, to_name: 'Made Up Five', contact_id: null, contact_name: null, case_id: null, case_number: null, case_number_full: null }], []];
    if (/FROM tasks\b/.test(s)) return [[{ ...task }], []];
    if (/FROM events\b/.test(s)) return [[{ event_id: 70, event_title: 'Made-up event', event_date: '2031-01-06', event_time: null, event_all_day: 1, event_status: 'Scheduled', event_type: 'Deadline', type_key: null, event_link_type: null, event_link_id: null }], []];
    if (/^SELECT email, phone, allow_sms, task_email_mode FROM users/.test(s)) return [[{ email: null, phone: null, allow_sms: 0, task_email_mode: null }], []];
    return [[], []];
  });
  const db = { query };
  db.execute = query;
  db.withTransaction = (fn) => fn(db);
  return db;
}
const refusal = async (promise) => { try { await promise; return null; } catch (e) { return [e.status, e.message]; } };
const make = (db, over) => taskService.createTask(db, { from: 0, to: 20, title: 'A made-up title nobody should read', desc: 'made-up text', send_assignment_email: false, ...over });

beforeEach(() => {
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  alert = jest.spyOn(alerting, 'alert').mockResolvedValue(undefined);
});
afterEach(async () => { await flush(); jest.restoreAllMocks(); });

describe('createTask: a refusal for a hidden AI user raises one alert', () => {
  test('as holder: the alert\'s fields, on the handle it was given', async () => {
    const db = makeDb();
    expect(await refusal(make(db, { source: 'intake_name_review', link_type: 'contact', link_id: 44 }))).toEqual([400, FOR]);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][0]).toBe(db);
    expect(alert.mock.calls[0][1]).toEqual({
      source: 'app', kind: 'task_hidden_ai_user', severity: 'error',
      group_key: 'task_hidden_ai_user:intake_name_review:20',
      dedup_key: `task_hidden_ai_user:intake_name_review:20:holder:${TODAY()}`,
      title: 'Task not created: user 20 is an AI user that is not shown as staff',
      message: 'A task (intake_name_review) named user 20 as its holder and was not created. It was linked to contact 44. '
        + 'On the Users page, turn "Show as staff" on for that AI user, or change the setting, reminder or automation that names it. '
        + 'This alert is raised once a day for each place and user, however many tasks were refused.',
      ref_table: 'users', ref_id: 20,
    });
    expect(JSON.stringify(alert.mock.calls[0][1])).not.toMatch(/made-up t/);          // neither the title nor the text of the task
    expect(inserts).toEqual([]);
  });

  test('as sender, when someone else names it: its own alert, by role', async () => {
    const db = makeDb();
    expect(await refusal(make(db, { to: 5, from: 20, source: 'consent' }))).toEqual([400, FROM]);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toMatchObject({
      severity: 'error', group_key: 'task_hidden_ai_user:consent:20', dedup_key: `task_hidden_ai_user:consent:20:sender:${TODAY()}`, ref_id: 20,
      message: expect.stringMatching(/^A task \(consent\) named user 20 as its sender and was not created\. On the Users page/),
    });
  });

  // Someone who is acting is told by the 400 itself: no alert. The automations
  // user (0) and a value that is no user id are nobody.
  test.each([[6], ['6'], [20], [127]])('an actor (%j) and no event: the caller is refused and nothing is raised, as holder or as sender', async (actor) => {
    const db = makeDb();
    expect(await refusal(make(db, { actor }))).toEqual([400, FOR]);
    expect(await refusal(make(db, { actor, source: 'intake_name_review', link_type: 'contact', link_id: 44 }))).toEqual([400, FOR]);
    if (actor !== 20) expect(await refusal(make(db, { to: 5, from: 20, actor, source: 'consent' }))).toEqual([400, FROM]);
    expect(alert).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  test.each([[undefined], [null], [0], ['0'], [''], ['6x'], [[6]], [6.5], [128], [true], [{}]])('no actor (%j): one alert', async (actor) => {
    const db = makeDb();
    expect(await refusal(make(db, { actor, source: 'intake_name_review' }))).toEqual([400, FOR]);
    expect(alert.mock.calls.map((c) => [c[1].severity, c[1].dedup_key])).toEqual([['error', `task_hidden_ai_user:intake_name_review:20:holder:${TODAY()}`]]);
  });

  test('an event\'s reminder is alerted with an actor too: by the internal argument, the exact value', async () => {
    const db = makeDb();
    const reminder = (internal, over) => refusal(taskService.createTask(db, { from: 6, actor: 6, to: 20, title: 'A made-up title', link_type: 'event', link_id: '70', send_assignment_email: false, ...over }, internal));
    expect(await reminder({ eventReminder: true })).toEqual([400, FOR]);
    expect(alert.mock.calls.map((c) => [c[1].group_key, c[1].dedup_key])).toEqual([['task_hidden_ai_user:event_reminder:20', `task_hidden_ai_user:event_reminder:20:holder:${TODAY()}`]]);
    alert.mockClear();
    // with no link at all it is still what the caller said it is
    expect(await reminder({ eventReminder: true }, { link_type: null, link_id: null })).toEqual([400, FOR]);
    expect(alert).toHaveBeenCalledTimes(1);
    alert.mockClear();
    // named as the SENDER of a reminder, by somebody else: the same
    expect(await reminder({ eventReminder: true }, { from: 20, to: 6 })).toEqual([400, FROM]);
    expect(alert.mock.calls.map((c) => c[1].dedup_key)).toEqual([`task_hidden_ai_user:event_reminder:20:sender:${TODAY()}`]);
    alert.mockClear();
    expect(await reminder(null, { from: 20, to: 6 })).toEqual([400, FROM]);
    expect(alert).not.toHaveBeenCalled();
    alert.mockClear();
    for (const internal of [undefined, null, {}, { eventReminder: 1 }, { eventReminder: 'true' }, { eventReminder: [true] }, { event_reminder: true }, true, 'eventReminder', [{ eventReminder: true }]]) {
      expect(await reminder(internal)).toEqual([400, FOR]);
    }
    expect(alert).not.toHaveBeenCalled();
  });

  // What a person's own request can say (POST /api/tasks passes link_type and source from the body, and
  // builds the options itself): none of it makes the task an event's reminder.
  test.each([
    [{ link_type: 'event', link_id: '70' }], [{ source: 'event_reminder' }], [{ source: 'event_reminder', link_type: 'event', link_id: '70' }],
    [{ eventReminder: true }], [{ internal: { eventReminder: true } }], [{ source: 'event_reminder:1', eventReminder: true, link_type: 'event', link_id: '70' }],
    [{ source: 'calendar_sync', link_type: 'event', link_id: '70' }], [{ link_type: 'case', link_id: '70' }],
  ])('a signed-in person\'s own task with %j: refused, no alert', async (over) => {
    const db = makeDb();
    expect(await refusal(make(db, { from: 6, actor: 6, ...over }))).toEqual([400, FOR]);
    expect(alert).not.toHaveBeenCalled();
  });

  test('the same values with no actor: alerted as a task, never as an event\'s reminder', async () => {
    const db = makeDb();
    expect(await refusal(make(db, { source: 'event_reminder', link_type: 'event', link_id: '70', eventReminder: true }))).toEqual([400, FOR]);
    expect(alert.mock.calls.map((c) => c[1].group_key)).toEqual(['task_hidden_ai_user:task:20']);
  });

  test('holder and sender both hidden: one alert, for the holder', async () => {
    const db = makeDb();
    expect(await refusal(make(db, { from: 20 }))).toEqual([400, FOR]);
    expect(alert.mock.calls.map((c) => c[1].dedup_key)).toEqual([`task_hidden_ai_user:task:20:holder:${TODAY()}`]);
  });

  test('it is written before the refusal is thrown', async () => {
    const db = makeDb();
    let written = false;
    alert.mockImplementation(async () => { await flush(30); written = true; });
    let seen = null;
    try { await make(db); } catch (e) { seen = written; }
    expect(seen).toBe(true);
  });

  test.each([
    ['throws', () => { throw new Error('made-up alert failure'); }],
    ['rejects', () => Promise.reject(new Error('made-up alert failure'))],
    ['answers nothing', () => undefined],
  ])('an alert that %s leaves the refusal as it was', async (_n, impl) => {
    const db = makeDb();
    alert.mockImplementation(impl);
    expect(await refusal(make(db))).toEqual([400, FOR]);
    expect(await refusal(make(db, { to: 5, from: 20 }))).toEqual([400, FROM]);
    expect(inserts).toEqual([]);
  });

  test('nothing is raised for a person, an AI user shown as staff, an id no row holds, or a hidden AI user sending its own task', async () => {
    const db = makeDb();
    for (const over of [{ to: 5 }, { to: 21 }, { to: 77 }, { to: 5, from: 21 }, { to: 5, from: 20, actor: 20 }, { to: 5, from: 20, actor: '20' }]) await make(db, over);
    expect(inserts).toEqual([[0, 5], [0, 21], [0, 77], [21, 5], [20, 5], [20, 5]]);
    expect(alert).not.toHaveBeenCalled();
  });

  test('a refusal for another reason raises nothing', async () => {
    const db = makeDb();
    expect((await refusal(make(db, { to: 'nobody' })))[0]).toBe(400);
    expect((await refusal(make(db, { title: '' })))[0]).toBe(400);
    expect(alert).not.toHaveBeenCalled();
  });
});

describe('the site of the alert: one of a closed list', () => {
  test.each([
    ['intake_name_review', false, 'intake_name_review'], ['consent', false, 'consent'], ['mcp_grant:17', false, 'mcp_grant'], ['session_key:4', false, 'session_key'], ['followups', false, 'followups'],
    [null, true, 'event_reminder'], ['consent', true, 'event_reminder'], ['anything', true, 'event_reminder'],
    [null, false, 'task'], [undefined, false, 'task'], ['', false, 'task'], ['event_reminder', false, 'task'], ['task', false, 'task'], ['court_review', false, 'task'], ['flood1', false, 'task'],
    ['Not A Slug', false, 'task'], ['CONSENT', false, 'task'], [' consent', false, 'task'], ['a:b:c', false, 'task'], [':consent', false, 'task'], [['consent'], false, 'task'], [7, false, 'task'],
    ['consent', 1, 'consent'], ['consent', 'true', 'consent'], [null, 'event', 'task'], [null, { eventReminder: true }, 'task'],
  ])('source %j, reminder %j → %j', (source, reminder, site) => {
    expect(taskService.hiddenAiSite(source, reminder)).toBe(site);
  });

  test('the list is the sources this code base passes to createTask, swept from the callers', () => {
    const fs = require('fs'); const path = require('path');
    const root = path.join(__dirname, '..');
    const found = new Set();
    const consts = (src) => { const m = {}; for (const x of src.matchAll(/^const ([A-Z_]*SOURCE)\s*=\s*'([a-z0-9_]+)'/gm)) m[x[1]] = x[2]; return m; };
    const files = [];
    for (const dir of ['services', 'routes', 'lib', path.join('lib', 'internal_functions'), path.join('services', 'mcp')]) {
      for (const f of fs.readdirSync(path.join(root, dir))) if (f.endsWith('.js')) files.push(path.join(root, dir, f));
    }
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      const named = consts(src);
      // a file that hands its source to another module's task maker (filePlacementService's `taskSource`)
      for (const x of src.matchAll(/\btaskSource:\s*([A-Z_]*SOURCE)\b/g)) if (named[x[1]]) found.add(named[x[1]]);
      if (path.basename(file) === 'taskService.js') continue;
      for (const part of src.split(/\bcreateTask\(/).slice(1)) {
        const call = part.slice(0, 900);
        const lit = /\bsource:\s*[`']([a-z0-9_]+)[:'`]/.exec(call);
        if (lit) found.add(lit[1]);
        const ref = /\bsource:\s*([A-Z_]*SOURCE)\b/.exec(call);
        if (ref && named[ref[1]]) found.add(named[ref[1]]);
      }
    }
    found.delete('app');   // an alert's own `source` beside a createTask call
    expect([...found].sort()).toEqual([...taskService.HIDDEN_AI_SITES].sort());
    expect(taskService.HIDDEN_AI_SITES).toHaveLength(14);
    expect(Object.isFrozen(taskService.HIDDEN_AI_SITES)).toBe(true);
    expect(taskService.HIDDEN_AI_SITES).not.toContain('event_reminder');
    expect(taskService.HIDDEN_AI_SITES).not.toContain('task');
  });

  test('forty spellings of a source, and forty more after a colon, are ONE key: a caller cannot get past the one row a day', async () => {
    const db = makeDb();
    for (let i = 0; i < 40; i++) await refusal(make(db, { source: 'flood' + i, link_type: 'case', link_id: '<img src=x onerror=alert(1)>' }));
    for (let i = 0; i < 40; i++) await refusal(make(db, { source: 'same:' + i }));
    for (const source of ['x\ny: 1', 'UPPER', 'a'.repeat(50), 'event_reminder']) await refusal(make(db, { source }));
    expect(alert).toHaveBeenCalledTimes(84);
    expect([...new Set(alert.mock.calls.map((c) => c[1].group_key))]).toEqual(['task_hidden_ai_user:task:20']);
    expect([...new Set(alert.mock.calls.map((c) => c[1].dedup_key))]).toEqual([`task_hidden_ai_user:task:20:holder:${TODAY()}`]);
    // and nothing the caller wrote is in the alert at all
    expect(JSON.stringify(alert.mock.calls.map((c) => c[1]))).not.toMatch(/flood|same:|img|onerror|UPPER|aaaa/);
  });

  test.each([
    ['contact', 44, ' It was linked to contact 44.'], ['case', '70', ' It was linked to case 70.'], ['event', '9', ' It was linked to event 9.'],
    ['case', '<img src=x onerror=alert(1)>', ''], ['case', '70 OR 1=1', ''], ['case', '7'.repeat(13), ''], ['case', null, ''], [null, 44, ''], ['case', '', ''], ['case', [44], ''], ['case', 4.5, ''], ['case', -4, ''],
  ])('the link in the message: %j %j → %j', async (link_type, link_id, said) => {
    const db = makeDb();
    await refusal(make(db, { link_type, link_id }));
    expect(alert.mock.calls[0][1].message).toBe(`A task (task) named user 20 as its holder and was not created.${said} `
      + 'On the Users page, turn "Show as staff" on for that AI user, or change the setting, reminder or automation that names it. '
      + 'This alert is raised once a day for each place and user, however many tasks were refused.');
  });
});

describe('where nobody is watching: an event\'s reminder', () => {
  const base = { event_title: 'Made-up event', event_date: '2031-01-06', skip_gcal: true };

  test('made by a signed-in person for a hidden AI user: the event is made, the reminder is not, the alert is raised', async () => {
    const db = makeDb();
    const event = await eventService.createEvent(db, { ...base, acting_user_id: 6, reminder_actor: 6, reminder: { to: 20 } });
    await flush(30);
    expect(event).toBeTruthy();
    expect(inserts).toEqual([]);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toMatchObject({ kind: 'task_hidden_ai_user', severity: 'error', group_key: 'task_hidden_ai_user:event_reminder:20', dedup_key: `task_hidden_ai_user:event_reminder:20:holder:${TODAY()}` });
    expect(alert.mock.calls[0][1].message).toMatch(/It was linked to event 70\./);
  });

  test('by an automation (no actor) the same; for a person or an AI user shown as staff the reminder is made and nothing is raised', async () => {
    const db = makeDb();
    await eventService.createEvent(db, { ...base, acting_user_id: 0, reminder: { to: 20 } });
    await flush(30);
    expect(alert).toHaveBeenCalledTimes(1);
    alert.mockClear();
    await eventService.createEvent(db, { ...base, acting_user_id: 6, reminder: { to: 5 } });
    await eventService.createEvent(db, { ...base, acting_user_id: 6, reminder: { to: 21 } });
    await flush(30);
    expect(inserts).toEqual([[6, 5], [6, 21]]);
    expect(alert).not.toHaveBeenCalled();
  });

  test('updateEvent with a reminder for a hidden AI user: the alert is raised there too', async () => {
    const db = makeDb();
    await eventService.updateEvent(db, 70, {}, 6, { reminder: { to: 20 }, reminderActor: 6 });
    await flush(30);
    expect(inserts).toEqual([]);
    expect(alert.mock.calls.map((c) => c[1].group_key)).toEqual(['task_hidden_ai_user:event_reminder:20']);
  });
});

describe('the writers that answer their caller raise none', () => {
  test('transferTask and updateTask refuse a hidden AI user with the sentence and no alert', async () => {
    const db = makeDb();
    expect(await refusal(taskService.transferTask(db, 9, 20, 6))).toEqual([400, FOR]);
    expect(await refusal(taskService.updateTask(db, 9, { task_to: 20 }, 6))).toEqual([400, FOR]);
    expect(await refusal(taskService.updateTask(db, 9, { task_from: 20 }, 6))).toEqual([400, FROM]);
    expect(alert).not.toHaveBeenCalled();
  });
});
