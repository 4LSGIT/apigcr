// services/taskOriginService.js
//
/**
 * What a task was made FROM (migadu-native T1): tasks.task_origin_type +
 * task_origin_id, written once by POST /api/tasks for the Comms dialogs.
 *   'email'  mail_messages.id
 *   'phone'  phone_event_log.id of the newest item the conversation showed; the
 *            conversation is that event's (line_number, other_party)
 * Separate from the task's one link (its case, contact …), which may change.
 *
 * WRITING. resolveOrigin is the only door: a signed-in person who can read that
 * message (mailReadService.loadVisible, the email link's rule) or that line
 * (phoneCommsService.loadVisibleEvent). An API key has no mailbox or line: 403.
 *
 * READING. "Made from this email" = the origin, OR an email link: a task linked
 * to a message before the origin existed counts with no backfill. Every stored
 * copy of the email counts (same RFC Message-ID, any mailbox), as for "Filed"
 * (mailReadService.attachFiled): the reader shows one card per email, and the
 * point is that a second person sees the first one's task.
 * WHO SEES A TASK is the task list's rule: every signed-in person sees every
 * task (taskService.listTasks filters by nobody). The CALLER hands in only
 * messages and lines its reader may read. Deleted tasks are left out.
 *
 * The decorators are best effort, like attachFiled: a failed lookup leaves the
 * task lines off, never the mail or the texts. One lookup per page, no loop.
 */
'use strict';

const { OPEN_TASK_STATUSES } = require('./taskService');

const ORIGIN_TYPES = Object.freeze(['email', 'phone']);

const fail = (status, message) => Object.assign(new Error(message), { status });
const blank = (v) => v === undefined || v === null || v === '';

/** A row id as a request sends one: a positive whole number, as a number or its digits. Anything else (an array, 1.5, '1e3') → null. */
function rowId(v) {
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  if (!/^[1-9]\d{0,15}$/.test(String(v))) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * The origin a create request may set → { type, id } or null (none asked for).
 * `linked` = the message an email LINK named, already checked by the route: the
 * origin is then that same message, whether the request says so or not.
 */
async function resolveOrigin(db, auth, body, linked = null) {
  const { origin_type: type, origin_id: rawId } = body || {};
  const asked = !blank(type) || !blank(rawId);
  if (!asked) return linked ? { type: 'email', id: Number(linked.id) } : null;
  if (typeof type !== 'string' || !ORIGIN_TYPES.includes(type)) throw fail(400, `origin_type must be one of ${ORIGIN_TYPES.join(', ')}`);
  const id = rowId(rawId);
  if (id === null) throw fail(400, 'origin_id must be a positive whole number');
  if (linked) {
    if (type !== 'email' || id !== Number(linked.id)) throw fail(400, 'a task linked to an email is made from that email: origin_id must be the same message');
    return { type, id };
  }
  if (!auth || auth.type !== 'jwt' || !auth.userId) throw fail(403, 'a task made from a message needs a signed-in reader of it');
  // lazy: the mail and phone stores are not every task caller's concern
  if (type === 'email') await require('./mailbox/mailReadService').loadVisible(db, auth.userId, id);
  else await require('./phoneCommsService').loadVisibleEvent(db, auth.userId, id);
  return { type, id };
}

const TASK_COLS = "t.task_id, t.task_title, t.task_status, DATE_FORMAT(t.task_due, '%Y-%m-%d') AS due, t.task_to, u.user_name";

function shape(r) {
  return {
    id: Number(r.task_id),
    title: String(r.task_title),
    to: { id: Number(r.task_to), name: r.user_name || null },
    status: r.task_status,
    open: OPEN_TASK_STATUSES.includes(r.task_status),
    due: r.due || null,
  };
}
/** Open ones first, the newest first within each. */
const inOrder = (tasks) => tasks.sort((a, b) => Number(b.open) - Number(a.open) || b.id - a.id);
/** What a list row carries: { open, done }, or null for none. */
function countsOf(tasks) {
  if (!tasks || !tasks.length) return null;
  const open = tasks.filter((t) => t.open).length;
  return { open, done: tasks.length - open };
}

const midOf = (v) => (v ? String(v).toLowerCase() : null);

/** Tasks per message shown → Map(message → tasks). Two statements, however many messages. */
async function tasksOfMail(db, messages) {
  const out = new Map();
  const idsOf = (m) => [m, ...(m.copies || [])].map((c) => Number(c.id));
  const mids = [...new Set(messages.map((m) => m.message_id).filter(Boolean).map(String))];
  const midById = new Map();
  if (mids.length) {
    const [copies] = await db.query('SELECT id, message_id FROM mail_messages WHERE message_id IN (?)', [mids]);
    for (const c of copies) midById.set(Number(c.id), midOf(c.message_id));
  }
  const ids = [...new Set([...messages.flatMap(idsOf), ...midById.keys()])];
  if (!ids.length) return out;
  const [rows] = await db.query(
    `SELECT src.mail_id, ${TASK_COLS}
       FROM (SELECT task_id, task_origin_id AS mail_id FROM tasks WHERE task_origin_type = 'email' AND task_origin_id IN (?)
             UNION
             SELECT task_id, CAST(task_link_id AS UNSIGNED) FROM tasks WHERE task_link_type = 'email' AND task_link_id IN (?)) src
       JOIN tasks t ON t.task_id = src.task_id
       LEFT JOIN users u ON u.user = t.task_to
      WHERE t.task_status <> 'Deleted'`,
    [ids, ids.map(String)]
  );
  for (const m of messages) {
    const own = new Set(idsOf(m));
    const mid = midOf(m.message_id);
    const mine = new Map();
    for (const r of rows) {
      const from = Number(r.mail_id);
      if (own.has(from) || (mid && midById.get(from) === mid)) mine.set(Number(r.task_id), r);
    }
    out.set(m, inOrder([...mine.values()].map(shape)));
  }
  return out;
}

/** Tasks per outside number over the given lines → Map(party → tasks). One statement. */
async function tasksOfPhone(db, lineNumbers, parties) {
  const out = new Map();
  if (!lineNumbers.length || !parties.length) return out;
  const [rows] = await db.query(
    `SELECT e.other_party, ${TASK_COLS}
       FROM tasks t
       JOIN phone_event_log e ON e.id = t.task_origin_id
       LEFT JOIN users u ON u.user = t.task_to
      WHERE t.task_origin_type = 'phone' AND t.task_status <> 'Deleted'
        AND e.line_number IN (?) AND e.other_party IN (?)`,
    [lineNumbers.map(String), parties.map(String)]
  );
  for (const r of rows) {
    const party = String(r.other_party);
    if (!out.has(party)) out.set(party, []);
    out.get(party).push(shape(r));
  }
  for (const tasks of out.values()) inOrder(tasks);
  return out;
}

async function bestEffort(what, fn) {
  try { await fn(); } catch (err) {
    console.warn(`[taskOrigin] ${what} unavailable:`, err && err.code ? err.code : '', err && err.message);
  }
}

/** The mail reader's messages: each gets `tasks` (possibly empty). */
function attachToMessages(db, messages) {
  return bestEffort('the tasks of a message', async () => {
    const found = await tasksOfMail(db, messages);
    for (const m of messages) m.tasks = found.get(m) || [];
  });
}
/** The mail list's rows: each gets `task_counts` ({ open, done } or null). */
function countOnMessages(db, messages) {
  return bestEffort('the task markers of the mail list', async () => {
    const found = await tasksOfMail(db, messages);
    for (const m of messages) m.task_counts = countsOf(found.get(m));
  });
}
/** An open phone conversation (`out.other_party`): gets `tasks`. */
function attachToConversation(db, lineNumbers, out) {
  return bestEffort('the tasks of a conversation', async () => {
    out.tasks = (await tasksOfPhone(db, lineNumbers, [out.other_party])).get(String(out.other_party)) || [];
  });
}
/** The phone lists' conversations: each gets `task_counts`. */
function countOnConversations(db, lineNumbers, conversations) {
  return bestEffort('the task markers of the phone list', async () => {
    const found = await tasksOfPhone(db, lineNumbers, conversations.map((c) => c.other_party));
    for (const c of conversations) c.task_counts = countsOf(found.get(String(c.other_party)));
  });
}

module.exports = { ORIGIN_TYPES, rowId, resolveOrigin, attachToMessages, countOnMessages, attachToConversation, countOnConversations };
