/**
 * tests/taskCreate.scheduleReminders.test.js
 *
 * createTask's `schedule_reminders` option (Follow-ups F4 review, 2026-12-10).
 *   - The DEFAULT path is unchanged: a caller passing `due` (and `start`) and no
 *     option still gets the due and start reminders scheduled by createTask's own
 *     post-create step — whatever send_assignment_email says.
 *   - `schedule_reminders: false` writes the task with its dates and schedules
 *     NO reminder: a caller inside its own transaction (Follow-ups Make task)
 *     schedules after its commit, so a rollback cannot leave a scheduled_jobs row.
 *
 * A scripted db records every statement; no MySQL.
 */

'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('base64');
process.env.FIRM_TIMEZONE = 'America/Detroit';

const { DateTime } = require('luxon');
const taskService = require('../services/taskService');
const logService = require('../services/logService');

const realCreateLogEntry = logService.createLogEntry;
beforeEach(() => { logService.createLogEntry = jest.fn(async () => ({ log_id: 1 })); });
afterAll(() => { logService.createLogEntry = realCreateLogEntry; });

const firmDay = (plus) => DateTime.now().setZone('America/Detroit').plus({ days: plus }).toISODate();

function makeDb() {
  const sqls = [];
  const taskParams = [];
  let jobId = 500;
  return {
    sqls, taskParams,
    query: async (sql, params) => {
      sqls.push(sql.replace(/\s+/g, ' ').trim());
      if (/INSERT INTO tasks/i.test(sql)) { taskParams.push(params); return [{ insertId: 77 }]; }
      if (/INSERT INTO scheduled_jobs/i.test(sql)) return [{ insertId: ++jobId }];
      if (/FROM tasks t/i.test(sql)) {
        return [[{
          task_id: 77, task_status: 'Pending', task_title: 't', task_desc: '', task_due: null, task_start: null,
          task_date: new Date(), task_notification: 0, task_action_token: 'tok', task_source: null,
          task_link_type: null, task_link_id: null, task_link: '', from_id: 1, from_name: 'A', to_id: 2, to_name: 'B',
          contact_id: null, contact_name: null, case_id: null, case_number: null, case_number_full: null,
        }]];
      }
      return [[]];
    },
  };
}

/** Let createTask's setImmediate step run to its end (bounded: no open-ended wait). */
async function settle(db) {
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setImmediate(r));
    if (db.sqls.some((s) => /FROM tasks t/i.test(s)) && i > 10) return;
  }
}

const jobs = (db) => db.sqls.filter((s) => /^INSERT INTO scheduled_jobs/i.test(s));
const dueJobIdWrites = (db) => db.sqls.filter((s) => /task_due_job_id = \?/.test(s));

test('default: due + start and no option → both reminders scheduled (send_assignment_email false changes nothing)', async () => {
  const db = makeDb();
  const out = await taskService.createTask(db, { to: 2, title: 'x', due: firmDay(5), start: firmDay(3), send_assignment_email: false });
  expect(out.task_id).toBe(77);
  await settle(db);
  expect(jobs(db)).toHaveLength(2);
  expect(dueJobIdWrites(db)).toHaveLength(1);
});

test('default: schedule_reminders true said out loud is the same', async () => {
  const db = makeDb();
  await taskService.createTask(db, { to: 2, title: 'x', due: firmDay(5), schedule_reminders: true, send_assignment_email: false });
  await settle(db);
  expect(jobs(db)).toHaveLength(1);
});

test('schedule_reminders false: the task keeps its dates, and no reminder is scheduled', async () => {
  const db = makeDb();
  await taskService.createTask(db, { to: 2, title: 'x', due: firmDay(5), start: firmDay(3), schedule_reminders: false, send_assignment_email: false });
  await settle(db);
  expect(db.taskParams[0]).toEqual(expect.arrayContaining([firmDay(3), firmDay(5)]));   // task_start, task_due written
  expect(db.sqls.some((s) => /FROM tasks t/i.test(s))).toBe(true);   // the post-create step did run
  expect(jobs(db)).toEqual([]);
  expect(dueJobIdWrites(db)).toEqual([]);
});
