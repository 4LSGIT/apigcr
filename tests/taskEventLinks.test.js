/**
 * Event-linked tasks — a deadline-reminder task says what it is about and
 * links to it (Shoshana's "YC Task Suggestion", 2026-12-07).
 *
 * `calendar.approaching` tasks used to be linked to the CASE with the event
 * only named as "event #167" in the description, titled from the raw type key
 * ("Deadline tomorrow: poc_due - 26-50408"). They are now linked to the EVENT
 * (task_link_type='event'), like eventService's own reminder tasks. This file
 * pins what makes that workable:
 *
 *   - the calendar envelope carries the event's title (data.title), so a rule
 *     can compose a readable task title;
 *   - a task's event link is named by the event's title and is openable — in
 *     the single-task emails, the digest, and the shell (/?event=<id>);
 *   - a case's task list still shows them (the event belongs to the case).
 */

'use strict';

const fs   = require('fs');
const path = require('path');

const shellLinks   = require('../lib/shellLinks');
const taskService  = require('../services/taskService');
const eventService = require('../services/eventService');
const apptService  = require('../services/apptService');
const { EVENT_TYPES } = require('../services/triggerService');

const APP = 'https://app.4lsg.com';
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

describe('lib/shellLinks eventLink / apptLink', () => {
  test('an int id opens the item; anything else is the bare shell, never a broken param', () => {
    expect(shellLinks.eventLink(APP, 167)).toBe(`${APP}/?event=167`);
    expect(shellLinks.eventLink(APP + '/', '167')).toBe(`${APP}/?event=167`);
    expect(shellLinks.apptLink(APP, 9)).toBe(`${APP}/?appt=9`);
    for (const bad of ['', null, '1 OR 1', '"><b>', 'abc', '1.5']) {
      expect([bad, shellLinks.eventLink(APP, bad)]).toEqual([bad, `${APP}/`]);
      expect([bad, shellLinks.apptLink(APP, bad)]).toEqual([bad, `${APP}/`]);
    }
  });
});

describe('the calendar envelope carries the item title', () => {
  const row = {
    event_id: 167, event_type: 'poc_due', kind: 'deadline', type_key: 'poc_due',
    event_title: 'Proofs of Claims Due — Ariel Kramer (26-50408)',
    event_link_type: 'case_number', event_link_id: '26-50408', resolved_case_id: 'Iv6kDE7c',
    event_date: '2026-12-01', event_time: null, event_all_day: 1, event_status: 'Scheduled',
  };

  test('events: data.title is events.event_title; blank / absent is null', () => {
    expect(eventService._calendarEnvelope(row).data.title).toBe('Proofs of Claims Due — Ariel Kramer (26-50408)');
    expect(eventService._calendarEnvelope({ ...row, event_title: '' }).data.title).toBeNull();
    const { event_title, ...untitled } = row;   // eslint-disable-line no-unused-vars
    expect(eventService._calendarEnvelope(untitled).data.title).toBeNull();
  });

  test('appts: the key exists (one data shape) and is null', () => {
    const env = apptService._calendarEnvelope({ appt_id: 5, appt_type: 'Consult', appt_date: '2026-12-01 10:00:00', appt_status: 'Scheduled' });
    expect(Object.prototype.hasOwnProperty.call(env.data, 'title')).toBe(true);
    expect(env.data.title).toBeNull();
  });

  test('the rule builder offers data.title on every calendar.* event', () => {
    for (const name of ['calendar.scheduled', 'calendar.rescheduled', 'calendar.cancelled', 'calendar.resolved', 'calendar.approaching']) {
      expect([name, EVENT_TYPES[name].fields.some((f) => f.path === 'data.title')]).toEqual([name, true]);
    }
  });

  test('the approaching emitter selects event_title (its rows feed the envelope)', () => {
    expect(read('lib/internal_functions/events.js')).toMatch(/SELECT e\.event_id, e\.event_type, e\.kind, e\.type_key, e\.event_title,/);
  });
});

/** A db whose every query answers `rows`, recording what it was asked. */
function recDb(rows) {
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      return /COUNT\(\*\) AS total/.test(sql) ? [[{ total: rows.length }]] : [rows];
    },
  };
}

const TASK_ROW = {
  task_id: 1839, task_status: 'Pending', task_title: 'Deadline tomorrow: Proofs of Claims Due', task_desc: '',
  task_due: '2026-12-01', task_link: '167', task_link_type: 'event', task_link_id: '167',
  from_id: 0, from_name: 'Automations', to_id: 5, to_name: 'Shoshana',
};

describe('taskService: an event link is named by the event', () => {
  test('getTask: the title is the event title; an unknown event keeps its id', async () => {
    const db = recDb([{ ...TASK_ROW, event_title: 'Proofs of Claims Due — Ariel Kramer (26-50408)' }]);
    const task = await taskService.getTask(db, 1839);
    expect(task.link).toEqual({ type: 'event', id: '167', title: 'Proofs of Claims Due — Ariel Kramer (26-50408)' });
    expect(db.calls[0].sql).toMatch(/LEFT JOIN events ev ON \(t\.task_link_type = 'event' AND ev\.event_id = CAST\(t\.task_link_id AS UNSIGNED\)\)/);

    const gone = await taskService.getTask(recDb([{ ...TASK_ROW, event_title: null }]), 1839);
    expect(gone.link).toEqual({ type: 'event', id: '167', title: 'Event #167' });
  });

  test('listTasks: both statements join events, so the search and the sort can name ev.*', async () => {
    const db = recDb([]);
    await taskService.listTasks(db, { query: 'kramer', status: 'All', sort_by: 'link' });
    expect(db.calls).toHaveLength(2);
    for (const c of db.calls) {
      expect(c.sql).toMatch(/LEFT JOIN events ev ON/);
      expect(c.sql).toMatch(/OR ev\.event_title LIKE \?/);
      // one bound value per placeholder — a missed push shifts every later param
      expect((c.sql.match(/\?/g) || []).length).toBe(c.params.length);
    }
    expect(db.calls[1].sql).toMatch(/ca\.case_number, ev\.event_title\)/);
  });
});

describe('taskService.listTasks: a case shows the tasks of its events', () => {
  test('case scope adds the event branch — direct link or docket — with its own params', async () => {
    const db = recDb([]);
    await taskService.listTasks(db, { link_type: 'case', link_id: 'Iv6kDE7c', status: 'All' });
    const c = db.calls[0];
    expect(c.sql).toMatch(/t\.task_link_type = 'event' AND EXISTS \( SELECT 1 FROM events sev/);
    expect(c.sql).toMatch(/sev\.event_link_type = 'case' AND sev\.event_link_id = \?/);
    expect(c.sql).toMatch(/sev\.event_link_type = 'case_number' AND sev\.event_link_id <> ''/);
    expect(c.sql).toMatch(/sc\.case_number = sev\.event_link_id OR sc\.case_number_full = sev\.event_link_id/);
    expect(c.params).toEqual(['case', 'Iv6kDE7c', 'Iv6kDE7c', 'Iv6kDE7c', 'Iv6kDE7c']);
    for (const call of db.calls) expect((call.sql.match(/\?/g) || []).length).toBe(call.params.length);
  });

  test('a contact scope is the statement it always was', async () => {
    const db = recDb([]);
    await taskService.listTasks(db, { link_type: 'contact', link_id: 1405, status: 'All' });
    expect(db.calls[0].sql).not.toMatch(/FROM events sev/);
    expect(db.calls[0].params).toEqual(['contact', '1405', '1405']);
  });
});

describe('the task emails link "Linked to"', () => {
  const base = { id: 1, title: 'T', desc: '', due: '2026-12-01', from: { name: 'Automations' }, to: { name: 'S' }, action_token: null };
  // buildAssignmentEmail / buildCompletionEmail are module-private; they render
  // the same linkedToLine() the two exported builders and this file do.
  const builders = ['linkedToLine', 'buildStartReminderEmail', 'buildDueReminderEmail'];

  test('an event link opens the event; the title is escaped', () => {
    const task = { ...base, link: { type: 'event', id: '167', title: 'POC Due — A & B <x>' } };
    for (const b of builders) {
      const html = taskService[b](task);
      expect([b, html.includes(`Linked to: <a href="${APP}/?event=167" `)]).toEqual([b, true]);
      expect(html).toContain('>POC Due — A &amp; B &lt;x&gt;</a>');
    }
  });

  test('case and contact links open the file, & escaped once', () => {
    const c = taskService.linkedToLine({ ...base, link: { type: 'case', id: 'ABCD2345', title: '26-1' } });
    expect(c).toContain(`Linked to: <a href="${APP}/?files=cABCD2345&amp;open=file:0" `);
    const p = taskService.buildDueReminderEmail({ ...base, link: { type: 'contact', id: 1405, title: 'Ann' } });
    expect(p).toContain(`Linked to: <a href="${APP}/?files=p1405&amp;open=file:0" `);
    expect(c + p).not.toContain('&amp;amp;');
  });

  test('a link with nowhere to go stays the plain bold title; no link, no line', () => {
    const bill = taskService.linkedToLine({ ...base, link: { type: 'bill', id: '9', title: 'Bill #9' } });
    expect(bill).toContain('Linked to: <strong style="color:#4f46e5">Bill #9</strong>');
    expect(bill).not.toMatch(/Linked to: <a /);
    const badEvent = taskService.linkedToLine({ ...base, link: { type: 'event', id: 'x"y', title: 'E' } });
    expect(badEvent).not.toMatch(/Linked to: <a /);
    expect(taskService.linkedToLine({ ...base, link: null })).toBe('');
    expect(taskService.buildDueReminderEmail({ ...base, link: null })).not.toContain('Linked to:');
  });

  test('the digest row of an event-linked task names and opens the event', () => {
    const html = taskService.buildDigestEmail({ user_name: 'S' },
      [{ task_title: 'a', task_due: '2026-12-01', event_id: 167, event_title: 'POC Due — Kramer' }],
      [{ task_title: 'b', task_due: '2026-12-07', event_id: 168, event_title: null }],
      [], 'Monday');
    expect(html).toContain(`<a href="${APP}/?event=167" style="color:#4f46e5;text-decoration:none">POC Due — Kramer</a>`);
    expect(html).toContain(`<a href="${APP}/?event=168" style="color:#4f46e5;text-decoration:none">Event #168</a>`);
  });

  test('the digest query supplies those columns', () => {
    const src = read('lib/internal_functions/tasks.js').replace(/\s+/g, ' ');
    expect(src).toMatch(/ev\.event_id, ev\.event_title FROM tasks t/);
    expect(src).toMatch(/LEFT JOIN events ev ON \(t\.task_link_type = 'event' AND ev\.event_id = CAST\(t\.task_link_id AS UNSIGNED\)\)/);
  });
});

describe('the shell and the tasks page open an event link', () => {
  test('index.html: ?event=<digits> opens the event modal, beside ?appt=', () => {
    expect(read('public/index.html')).toMatch(/if \(params\.event && \/\^\\d\+\$\/\.test\(params\.event\)\) \{\s*showEvent\(params\.event\);/);
  });

  test('tasks.html: event → showEvent, appt → showAppt, and only case / contact reach addFile', () => {
    const src = read('public/tasks.html');
    const fn = src.slice(src.indexOf('function openLinked('), src.indexOf('// The linked-to cell\'s click'));
    expect(fn).toMatch(/type === 'event'\) \{ window\.top\.showEvent\(id\); return; \}/);
    expect(fn).toMatch(/type === 'appt'\)\s+\{ window\.top\.showAppt\(id\);\s+return; \}/);
    expect(fn.indexOf("type !== 'case' && type !== 'contact'")).toBeLessThan(fn.indexOf('window.top.addFile('));
    expect(fn.indexOf("type !== 'case' && type !== 'contact'")).toBeGreaterThan(-1);
  });

  test('tasks.html: the modal\'s "Linked to" is the same clickable cell as the list\'s', () => {
    const src = read('public/tasks.html');
    const modal = src.slice(src.indexOf("meta('Linked to'"), src.indexOf("meta('Starts'"));
    expect(modal).toMatch(/class="tk-linked" data-link-title=/);
  });
});
