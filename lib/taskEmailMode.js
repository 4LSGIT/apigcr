// lib/taskEmailMode.js
//
/**
 * users.task_email_mode — how much task email (and text) a person gets for
 * the tasks AUTOMATIONS give them.
 *
 *   NULL / 'all'  every notification, as before: the assignment email + text,
 *                 the due-day and start-day reminders, and the digest.
 *   'digest'      for a task an automation created, only the daily task
 *                 summary (run_task_digest, on the person's task_remind_freq
 *                 days) — no assignment email/text, no due-day or start-day
 *                 reminder. A task a PERSON gave them keeps every notification.
 *                 A TRANSFER's own email always goes (notifyAssignment verb
 *                 'transferred to you'); the task keeps task_from, so an
 *                 automated task's later reminders follow the new assignee's mode.
 *
 * "An automation created it" = tasks.task_from = 0, the Automations user
 * (users.user 0). Every engine path that writes a task on its own passes
 * from 0 (the services, the workflow create_task step with assigned_by 0,
 * decisions, trustee, e-sign, consent); a session key's task carries the
 * key's creator, a staff JWT the staff member. Not task_source: it is free
 * text, NULL on many automated rows, and set on session-key tasks a person
 * asked for.
 *
 * Read AT SEND TIME by the per-task send sites (taskService.notifyAssignment,
 * lib/job_executor task_due_reminder / task_start_reminder), from the same
 * users row each already reads — so a change applies to reminders already
 * scheduled. Outside the gate by design (not task emails): the portal
 * call-back reminder and cancel notice, decision-request email/SMS, and
 * workflows' own send_email notification steps (AI_CONTEXT §18). Pure: no
 * I/O here.
 */
'use strict';

const MODES = Object.freeze(['all', 'digest']);

/**
 * Body value → the column value. '' / null / undefined / 'all' → NULL (the
 * default), 'digest' → 'digest'. Anything else → { error }.
 */
function cleanMode(v) {
  if (v === undefined || v === null) return { value: null };
  if (typeof v !== 'string') return { error: 'task_email_mode must be "all" or "digest"' };
  const s = v.trim().toLowerCase();
  if (s === '' || s === 'all') return { value: null };
  if (s === 'digest') return { value: 'digest' };
  return { error: 'task_email_mode must be "all" or "digest"' };
}

/** A task an automation created (getTask shape: task.from.id; a raw row: task_from). */
function isAutomated(task) {
  if (!task) return false;
  const id = task.from && Object.prototype.hasOwnProperty.call(task.from, 'id') ? task.from.id : task.task_from;
  return id !== null && id !== undefined && id !== '' && Number(id) === 0;
}

/** true → leave this task's per-task email/text out; the digest carries it. */
function digestOnly(userRow, task) {
  return !!userRow && userRow.task_email_mode === 'digest' && isAutomated(task);
}

module.exports = { MODES, cleanMode, isAutomated, digestOnly };
