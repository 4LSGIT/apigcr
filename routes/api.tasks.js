// routes/api.tasks.js
//
/**
 * Tasks API
 * routes/api.tasks.js
 *
 * GET    /api/tasks                  list with filters (incl. ?source=, ?defer=)
 * GET    /api/tasks/:id              single task
 * GET    /api/tasks/:id/history      audit trail (log rows for this task)
 * POST   /api/tasks                  create (origin_type 'email' | 'phone' + origin_id: the message it was made from)
 * PATCH  /api/tasks/:id              update fields
 * PATCH  /api/tasks/:id/complete     mark Completed
 * PATCH  /api/tasks/:id/delete       soft-delete (status → Deleted)
 * PATCH  /api/tasks/:id/reopen       reopen a Completed or Deleted task
 * PATCH  /api/tasks/:id/transfer     reassign to another user
 */

const express     = require('express');
const router      = express.Router();
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const taskService = require('../services/taskService');
const taskOrigin  = require('../services/taskOriginService');
const { idempotentRequest, sendIdempotencyError } = require('../lib/requestIdempotency');

/**
 * An EMAIL link (comms-polish-2 C2: link_type 'email', link_id =
 * mail_messages.id) names a stored message whose SUBJECT the task then shows
 * to everyone who can see the task. So the writer must be a person who can
 * read that message in the Comms hub (mailReadService.loadVisible — the
 * caller's readable mailboxes and alias slices; 404 otherwise, no oracle):
 * an API key or a workflow has no mailbox and cannot make one (403). Both
 * writers of the link run it: POST /api/tasks and PATCH /api/tasks/:id.
 * Resolves to the message for an email link, to null for every other link type.
 */
async function assertEmailLinkReadable(req, linkType, linkId) {
  if (linkType !== 'email') return null;
  if (!req.auth || req.auth.type !== 'jwt' || !req.auth.userId) {
    throw Object.assign(new Error('an email link needs a signed-in reader of that mailbox'), { status: 403 });
  }
  const mailRead = require('../services/mailbox/mailReadService'); // lazy: the mail store is not every task caller's concern
  return mailRead.loadVisible(req.db, req.auth.userId, linkId);      // throws 404 'Message not found' when the caller cannot read it
}

/**
 * Optional free-text note on complete / delete. Clamped (not rejected) at 500
 * chars — it's a human textarea, and a 501-char note should still complete the
 * task. Returns null for absent/empty/whitespace so callers can do
 * `...(note && { note })` and never write note:"" into the log payload.
 *
 * Deliberately duplicated from routes/taskActions.js rather than imported —
 * both route modules stay self-contained (existing convention, same as
 * htmlEscape). Keep them in sync.
 */
function cleanNote(raw) {
  if (raw == null) return null;
  const s = String(raw).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim();
  return s ? s.slice(0, 500) : null;
}

// ─── LIST ─────────────────────────────────────────────────────────────────────
// Known limitation: assigned_by=0 (the Automation pseudo-user) cannot be
// filtered — `req.query.assigned_by || null` and the service's truthiness
// check both drop 0. Deliberate non-fix: ?source=machine is the better handle
// on the same intent, and task_from=0 ≠ task_source IS NOT NULL anyway.
router.get('/api/tasks', jwtOrApiKey, async (req, res) => {
  try {
    const result = await taskService.listTasks(req.db, {
      query:       req.query.q || req.query.query || '',
      status:      req.query.status      || 'Incomplete',
      assigned_to: req.query.assigned_to || null,
      assigned_by: req.query.assigned_by || null,
      link_type:   req.query.link_type   || null,
      link_id:     req.query.link_id     || null,
      source:      req.query.source      || null,
      defer:       req.query.defer       || null,
      sort_by:     req.query.sort_by     || null,
      sort_dir:    req.query.sort_dir    || 'ASC',
      limit:       req.query.limit  || 100,
      offset:      req.query.offset || 0
    });
    res.json(result);
  } catch (err) {
    console.error('GET /api/tasks error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch tasks' });
  }
});

// ─── GET ONE ──────────────────────────────────────────────────────────────────
router.get('/api/tasks/:id(\\d+)', jwtOrApiKey, async (req, res) => {
  try {
    const task = await taskService.getTask(req.db, req.params.id);
    if (!task) return res.status(404).json({ status: 'error', message: 'Task not found' });
    res.json({ data: task });
  } catch (err) {
    console.error('GET /api/tasks/:id error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch task' });
  }
});

// ─── HISTORY ──────────────────────────────────────────────────────────────────
// Audit trail (created / updated / completed / deleted / reopened /
// transferred log rows, incl. complete/cancel notes). Works for unlinked
// tasks too — the contact/case log views can't reach those.
router.get('/api/tasks/:id(\\d+)/history', jwtOrApiKey, async (req, res) => {
  try {
    const task = await taskService.getTask(req.db, req.params.id);
    if (!task) return res.status(404).json({ status: 'error', message: 'Task not found' });
    const history = await taskService.getTaskHistory(req.db, req.params.id);
    res.json({ data: history });
  } catch (err) {
    console.error('GET /api/tasks/:id/history error:', err);
    res.status(500).json({ status: 'error', message: 'Failed to fetch task history' });
  }
});

// A sealed code run (lib/codeRunGate.js sets req.codeRun) is not asked before these routes, on the ground that a
// task's notice goes to staff. The service takes any `users` row, a disabled one included, so for a run the route
// holds that ground itself: every person the request names is active staff, or the request is refused.
// A connected AI app's request (req.auth.mcpGrant, set by the staff gate from the token's claim) changes tasks
// without being asked either, so it is held to the same ground — and it gives a task as the person who
// connected it, nobody else: a `task_from` that names another user is refused. A person's own request
// carries neither mark and is not looked at.
async function runNamesOnlyStaff(req, ids, from) {
  const grant = !!(req.auth && req.auth.mcpGrant);
  if (!req.codeRun && !grant) return;
  const digits = (v) => (typeof v === 'number' || typeof v === 'string') && /^\d{1,10}$/.test(String(v));
  if (grant && from !== undefined && !(digits(from) && Number(from) === Number(req.auth.userId))) {
    throw Object.assign(new Error('A connected app gives a task as the person who connected it: it cannot name another sender.'), { status: 400 });
  }
  for (const v of ids) {
    if (v === undefined) continue;
    const ok = digits(v) && await taskService.findAssignableStaff(req.db, Number(v));
    if (!ok) throw Object.assign(new Error(req.codeRun ? 'Code that is running can give a task only to an active staff member.' : 'A connected app can give a task only to an active staff member.'), { status: 400 });
  }
}

// The same two callers, and the people ALREADY on the task. A change, a completion or a reopening can mail
// the task's sender or its holder (the completion notice, the due and start reminders) words the caller
// wrote, so for a run and for a connection both must be active staff as well, whoever the request names.
// User 0 is the app itself (a task made by an automation) and is let through. A task that does not exist
// is not answered here: the service says so, as it does for anyone. The two columns are read as stored
// (NOT NULL numbers): getTask's joined ids are empty for user 0 and for a user row that is gone alike.
async function runTaskPeopleAreStaff(req, taskId) {
  if (!req.codeRun && !(req.auth && req.auth.mcpGrant)) return;
  const [[row]] = await req.db.query('SELECT task_from, task_to FROM tasks WHERE task_id = ? LIMIT 1', [taskId]);
  if (!row) return;
  for (const v of [row.task_to, row.task_from]) {
    if (v === 0) continue;
    const ok = Number.isSafeInteger(v) && v > 0 && await taskService.findAssignableStaff(req.db, v);
    if (!ok) throw Object.assign(new Error(req.codeRun ? 'Code that is running can change a task only when the people it is from and for are active staff members.' : 'A connected app can change a task only when the people it is from and for are active staff members.'), { status: 400 });
  }
}

// A connected AI app sets no status, holder or sender through the generic change. A status written there
// skips what completing, reopening and deleting do (the reminders, the history row, the notice), and
// 'Deleted' is a delete; a holder written there skips what a transfer does (its history row, the notice to
// the new holder); and who a task is from is not a connection's to change.
const GRANT_CHANGE_REFUSES = Object.freeze([
  ['task_status', 'A connected app cannot set a task\'s status in a change: complete the task or reopen it.'],
  ['task_to', 'A connected app cannot give a task to someone in a change: use transfer.'],
  ['task_from', 'A connected app does not change who a task is from.'],
]);
function grantChangesNoStatusOrPeople(req) {
  if (!(req.auth && req.auth.mcpGrant)) return;
  if (!req.body || typeof req.body !== 'object') return;
  const keys = Object.keys(req.body).map((k) => String(k).trim().toLowerCase());
  for (const [field, message] of GRANT_CHANGE_REFUSES) {
    if (keys.includes(field)) throw Object.assign(new Error(message), { status: 400 });
  }
}

// ─── CREATE ───────────────────────────────────────────────────────────────────
router.post('/api/tasks', jwtOrApiKey, async (req, res) => {
  const { to, title } = req.body;
  if (!to || !title) {
    return res.status(400).json({ status: 'error', message: 'to and title are required' });
  }

  try {
    const linkedMail = await assertEmailLinkReadable(req, req.body.link_type, req.body.link_id);
    // the message it was made from: the same check, and the same message when the link is an email
    const origin = await taskOrigin.resolveOrigin(req.db, req.auth, req.body, linkedMail);
    await runNamesOnlyStaff(req, [req.body.to], req.body.from);
    // Optional `Idempotency-Key` header: a repeat of the same key replays the
    // first create's result instead of making a second task. A caller that
    // sends no key is unaffected (lib/requestIdempotency.js).
    const { value: result, replayed } = await idempotentRequest(req, 'tasks.create', () =>
      taskService.createTask(req.db, {
        from:      req.auth?.userId || req.body.from,
        actor:     req.auth?.userId,
        to:        req.body.to,
        title:     req.body.title,
        desc:      req.body.desc   || '',
        start:     req.body.start  || null,
        due:       req.body.due    || null,
        notify:    req.body.notify || false,
        link_type: req.body.link_type || null,
        link_id:   req.body.link_id   || null,
        source:                req.body.source || null,
        send_assignment_email: req.body.send_assignment_email !== false
      }, ...(origin ? [{ origin }] : []))
    );
    // `...result` now spreads { task_id, action_token, action_url } — the action
    // token ships in the response to any authed caller that just created the task.
    res.json({ status: 'success', title: 'Task Created', message: 'Task successfully created', ...result, ...(replayed ? { replayed: true } : {}) });
  } catch (err) {
    if (sendIdempotencyError(res, err)) return;
    // createTask's input refusals (over-long title/desc/source) carry status
    // 400. A 500 here raises a route_500 alert for what is a caller mistake.
    // …and the email-link gate's 403 / 404 (assertEmailLinkReadable) — a caller's refusal, not a server fault.
    if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ status: 'error', message: err.message });
    }
    console.error('POST /api/tasks error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ─── UPDATE (generic patch) ───────────────────────────────────────────────────
router.patch('/api/tasks/:id(\\d+)', jwtOrApiKey, async (req, res) => {
  try {
    grantChangesNoStatusOrPeople(req);
    if (req.body && req.body.task_link_type === 'email') await assertEmailLinkReadable(req, 'email', req.body.task_link_id);
    // …and a new id alone on a task that is ALREADY an email link (the stored type decides) — else a link could be repointed past the gate
    if (req.body && req.body.task_link_id !== undefined && req.body.task_link_type === undefined) {
      const cur = await taskService.getTask(req.db, req.params.id);
      if (cur && cur.link && cur.link.type === 'email') await assertEmailLinkReadable(req, 'email', req.body.task_link_id);
    }
    await runNamesOnlyStaff(req, [req.body && req.body.task_to, req.body && req.body.task_from], req.body ? req.body.task_from : undefined);
    await runTaskPeopleAreStaff(req, req.params.id);
    const task = await taskService.updateTask(req.db, req.params.id, req.body, req.auth?.userId);
    res.json({ status: 'success', title: 'Updated', message: 'Task updated', data: task });
  } catch (err) {
    if (!(Number.isInteger(err.status) && err.status < 500)) console.error('PATCH /api/tasks/:id error:', err);
    const status = Number.isInteger(err.status) ? err.status           // the link gates' 403 / 404, updateTask's 400
                 : err.message.includes('blocked') ? 400
                 : err.message.includes('not found') ? 404
                 : 500;
    res.status(status).json({ status: 'error', message: err.message });
  }
});

// ─── COMPLETE ─────────────────────────────────────────────────────────────────
router.patch('/api/tasks/:id(\\d+)/complete', jwtOrApiKey, async (req, res) => {
  try {
    // In-app counterpart to taskActions.js's { via: 'email_link' }.
    // Optional `note` rides in the log payload (and the completion email).
    const note = cleanNote(req.body?.note);
    await runTaskPeopleAreStaff(req, req.params.id);
    const task = await taskService.completeTask(
      req.db, req.params.id, req.auth?.userId, { via: 'app', ...(note && { note }) }
    );
    res.json({ status: 'success', title: 'Done!', message: 'Task marked as completed.', data: task });
  } catch (err) {
    if (!(Number.isInteger(err.status) && err.status < 500)) console.error('PATCH /api/tasks/:id/complete error:', err);
    const status = Number.isInteger(err.status) && err.status < 500 ? err.status
                 : err.message.includes('not found') ? 404
                 : err.message.includes('already') ? 400
                 : 500;
    res.status(status).json({ status: 'error', message: err.message });
  }
});

// ─── DELETE (soft) ────────────────────────────────────────────────────────────
// The in-app "Cancel" action. Same verb as POST /t/:token/cancel.
router.patch('/api/tasks/:id(\\d+)/delete', jwtOrApiKey, async (req, res) => {
  try {
    const note = cleanNote(req.body?.note);
    const task = await taskService.deleteTask(
      req.db, req.params.id, req.auth?.userId, { via: 'app', ...(note && { note }) }
    );
    res.json({ status: 'success', title: 'Deleted', message: 'Task deleted.', data: task });
  } catch (err) {
    console.error('PATCH /api/tasks/:id/delete error:', err);
    const status = err.message.includes('not found') ? 404
                 : err.message.includes('already') ? 400
                 : 500;
    res.status(status).json({ status: 'error', message: err.message });
  }
});

// ─── REOPEN ───────────────────────────────────────────────────────────────────
router.patch('/api/tasks/:id(\\d+)/reopen', jwtOrApiKey, async (req, res) => {
  try {
    await runTaskPeopleAreStaff(req, req.params.id);
    const task = await taskService.reopenTask(req.db, req.params.id, req.auth?.userId);
    res.json({ status: 'success', title: 'Reopened', message: 'Task reopened.', data: task });
  } catch (err) {
    if (!(Number.isInteger(err.status) && err.status < 500)) console.error('PATCH /api/tasks/:id/reopen error:', err);
    const status = Number.isInteger(err.status) && err.status < 500 ? err.status
                 : err.message.includes('not found') ? 404
                 : err.message.includes('already active') ? 400
                 : 500;
    res.status(status).json({ status: 'error', message: err.message });
  }
});

// ─── TRANSFER ─────────────────────────────────────────────────────────────────
router.patch('/api/tasks/:id(\\d+)/transfer', jwtOrApiKey, async (req, res) => {
  const { to } = req.body;
  if (!to) {
    return res.status(400).json({ status: 'error', message: 'to (user ID) is required' });
  }

  try {
    await runNamesOnlyStaff(req, [to]);
    const task = await taskService.transferTask(req.db, req.params.id, to, req.auth?.userId);
    res.json({ status: 'success', title: 'Transferred', message: `Task transferred to ${task.to.name}.`, data: task });
  } catch (err) {
    console.error('PATCH /api/tasks/:id/transfer error:', err);
    const status = Number.isInteger(err.status) && err.status < 500 ? err.status
                 : err.message.includes('not found') ? 404
                 : err.message.includes('Cannot transfer') ? 400
                 : 500;
    res.status(status).json({ status: 'error', message: err.message });
  }
});

module.exports = router;