// services/followupFlagService.js
//
/**
 * Follow-ups F4b — Flag for review and Report a problem (ref/FOLLOWUPS_DESIGN.md
 * §6 "Page", §13 "As built — F4b"). The routes are routes/api.followups.js.
 *
 * FLAG (one item): a staff member who thinks something is wrong with an item — a
 * mistake, a missing follow-up, a suggestion — sends it to a reviewer. It creates
 * a TASK for the reviewer and records ONE followup_events row (actor
 * 'user:<id>', action 'flagged', detail {task_id, to}); the note lives in the
 * task, never in the event. The ITEM IS NOT CHANGED: no state, owner or close
 * field is written, so a flag works on any item — open, snoozed, closed or
 * dropped (a mistake is often seen after the close). The page's Flagged chip is
 * the read model's (services/followupListService.js `flagged`): while a task a
 * flagged event made is still open.
 *   - Locking: the span locks no followup_items row. followup_events.item_id is
 *     a key by convention with no FOREIGN KEY, so the event insert locks only its
 *     own new row in followup_events (the task insert likewise in tasks); the
 *     item's existence is read before the span, unlocked. An insert can still
 *     wait on or lose a lock, so a span that loses one (deadlock / lock wait
 *     timeout) re-runs once and a second loss is 409 'busy' — the action
 *     service's rule.
 *   - The task: taskService.createTask INSIDE the span with
 *     send_assignment_email false and schedule_reminders false, through a handle
 *     that follows the span (followupActionService's Make-task rule); after COMMIT
 *     only, fire-and-forget with its own catch, the assignment email. No due date,
 *     so no reminder. A rolled-back span leaves no task and no event.
 *   - Not linked to the client's matter or contact: it is a review of the
 *     follow-up, and the item's deep link is in the description.
 *   - --retriage (scripts/followupsF2Eval.js) re-opens an item only when its
 *     LATEST event is the system's: a flag on an item triage dropped makes it
 *     stay closed — the reviewer has a task, and Restore is one click.
 *
 * REPORT (no item): the same dialog from the page's header — for a follow-up that
 * is MISSING from the list, or a suggestion. Creates the task only (createTask on
 * the pool, its own assignment email); no event.
 *
 * THE REVIEWER: the setting followup_review_user, else followup_owner_default —
 * whichever is first an active staff user; neither → null, and a flag or report
 * without a `to` is 400 code 'no_reviewer' (the page then makes the person pick).
 *
 * The task's text: the staff member's note (required, at most NOTE_MAX
 * characters, control characters but the line break removed), who sent it, the
 * item id and its deep link. Never the item's want or any message text.
 */

'use strict';

const NOTE_MAX = 700;   // + who, the item id and the link stays inside createTask's 1000-character desc
const TITLE_FLAG = (id) => `Follow-up #${id} flagged for review`;
const TITLE_REPORT = 'Follow-ups: a problem reported';
const LOCK_LOST = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
const REVIEW_KEYS = Object.freeze(['followup_review_user', 'followup_owner_default']);

const tasks = () => require('./taskService');                 // lazy require (convention)
const list = () => require('./followupListService');          // lazy require (convention)
const actions = () => require('./followupActionService');     // lazy require (convention)
const digest = () => require('./followupDigestService');      // lazy require (convention)

const err = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const isUserId = (v) => /^\d{1,3}$/.test(String(v)) && Number(v) >= 1 && Number(v) <= actions().USER_ID_MAX;

/** The note: required, trimmed, control characters (but \n) removed, at most NOTE_MAX. */
function cleanNote(raw) {
  if (raw != null && typeof raw !== 'string') throw err(400, 'note must be text', 'bad_input');
  // eslint-disable-next-line no-control-regex
  const t = String(raw || '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '').trim();
  if (!t) throw err(400, 'Say what is wrong (a note is required)', 'bad_input');
  if (t.length > NOTE_MAX) throw err(400, `The note is at most ${NOTE_MAX} characters`, 'bad_input');
  return t;
}

async function activeStaff(db, id) {
  if (!isUserId(id)) return null;
  const [[u]] = await db.query(
    // An AI user counts only when its row says "show as staff" (lib/userKind.js shownSql).
    "SELECT user, user_name FROM users WHERE user = ? AND user_auth LIKE 'authorized%' AND NOT FIND_IN_SET('automation', COALESCE(roles, ''))"
      + ` AND ${require('../lib/userKind').shownSql()}`,   // lazy require (convention)
    [Number(id)]);
  return u || null;
}

/** The default reviewer's users.user: followup_review_user, else followup_owner_default (the first active staff one); else null. */
async function reviewer(db) {
  const { getSettings } = require('./settingsService');   // lazy require (convention)
  const raw = await getSettings(db, [...REVIEW_KEYS]);
  for (const k of REVIEW_KEYS) {
    const v = raw[k] == null ? '' : String(raw[k]).trim();
    if (!v) continue;
    const u = await activeStaff(db, v);
    if (u) return Number(u.user);
  }
  return null;
}

/** The recipient: the given `to` (must be active staff), else the reviewer, else 400 no_reviewer. */
async function recipient(db, to) {
  if (to != null && to !== '') {
    const u = await activeStaff(db, to);
    if (!u) throw err(400, 'to must be an active staff user', 'bad_input');
    return Number(u.user);
  }
  const r = await reviewer(db);
  if (r == null) throw err(400, 'No reviewer is set: pick who should look at it', 'no_reviewer');
  return r;
}

function appBase() {
  const { cfg } = require('../lib/firmConfig');   // lazy require (convention)
  return String(cfg('app_url') || require('../lib/tenantDefaults').implicitOrThrow('https://app.4lsg.com', 'app_url')).replace(/\/+$/, '');
}
const pageLink = () => `${appBase()}${digest().PAGE_PATH}`;
const itemLink = (id) => `${pageLink()}${digest().ITEM_SUFFIX}${Number(id)}`;

async function nameOf(db, userId) {
  const [[u]] = await db.query('SELECT user_name FROM users WHERE user = ?', [userId]);
  return (u && u.user_name) || `user ${userId}`;
}

/** A transaction handle createTask may keep using after the span: once the span is over, it goes to the pool. */
function followingHandle(conn, db) {
  const h = { over: false };
  h.query = (...a) => (h.over ? db : conn).query(...a);
  return h;
}

function assertActor(userId) {
  if (userId == null || !isUserId(userId)) throw err(403, 'Flags are a staff member\'s; this caller has no user', 'no_user');
  return Number(userId);
}

/**
 * Flag one item. → { changed: true, item, changes: { flagged }, task_id }
 * Throws { status, code } — 400 bad_input / no_reviewer, 403 no_user, 404 not_found, 409 busy.
 */
async function flag(db, id, body = {}, { userId, now = new Date() } = {}) {
  const me = assertActor(userId);
  if (!/^\d{1,10}$/.test(String(id))) throw err(404, 'Follow-up not found', 'not_found');
  const note = cleanNote(body.note);
  const [[it]] = await db.query('SELECT id FROM followup_items WHERE id = ?', [Number(id)]);
  if (!it) throw err(404, 'Follow-up not found', 'not_found');
  const to = await recipient(db, body.to);
  const desc = `${note}\n\nFlagged by ${await nameOf(db, me)} on Follow-ups item #${Number(id)}.\n${itemLink(id)}`;
  const { withTransaction } = require('../lib/withTransaction'); // lazy require (convention)
  let taskId;
  for (let attempt = 1; ; attempt++) {
    const handles = [];
    try {
      taskId = await withTransaction(db, async (conn) => {
        const h = followingHandle(conn, db);
        handles.push(h);
        const created = await tasks().createTask(h, {
          from: me, actor: me, to, title: TITLE_FLAG(Number(id)), desc, source: 'followups',
          send_assignment_email: false, schedule_reminders: false,
        });
        await conn.query('INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, ?, ?, ?)',
          [Number(id), `user:${me}`, 'flagged', JSON.stringify({ task_id: created.task_id, to })]);
        return created.task_id;
      }, { retries: 0 });
      break;
    } catch (e) {
      const race = e && LOCK_LOST.has(e.code);
      if (race && attempt < 2) continue;
      if (race) throw err(409, 'Someone else is changing this follow-up right now. Try again.', 'busy');
      throw e;
    } finally {
      for (const h of handles) h.over = true;
    }
  }
  // Post-commit only, fire-and-forget with its own catch: a failure leaves the committed task and event.
  (async () => {
    const t = tasks();
    const task = await t.getTask(db, taskId);
    if (task) await t.notifyAssignment(db, task);
  })().catch((e) => console.error(`[followups] flag task #${taskId} assignment email failed:`, e.message));
  const item = await list().rowById(db, Number(id), { now });
  return { changed: true, item, changes: { flagged: item ? item.flagged : { task_id: taskId, reviewer: { user_id: to, name: null } } }, task_id: taskId };
}

/**
 * Report a problem with no item (a missing follow-up, a suggestion). → { task_id }
 * Throws { status, code } — 400 bad_input / no_reviewer, 403 no_user.
 */
async function report(db, body = {}, { userId } = {}) {
  const me = assertActor(userId);
  const note = cleanNote(body.note);
  const to = await recipient(db, body.to);
  const desc = `${note}\n\nReported by ${await nameOf(db, me)} from the Follow-ups page.\n${pageLink()}`;
  const created = await tasks().createTask(db, { from: me, actor: me, to, title: TITLE_REPORT, desc, source: 'followups' });
  return { task_id: created.task_id };
}

module.exports = { flag, report, reviewer, NOTE_MAX, REVIEW_KEYS, TITLE_REPORT, _test: { cleanNote, TITLE_FLAG, activeStaff } };
