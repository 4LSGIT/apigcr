// lib/internal_functions/tasks.js

const { NAME_COLS, goesBy } = require('../staffName');

const fns = {};

// ─────────────────────────────────────────────────────────────
// TASKS
// ─────────────────────────────────────────────────────────────

/**
 * clip — truncate with a visible marker.
 * Automation-edge policy: workflows run unattended, so over-length text is
 * clipped (with a marker so the reader knows there's more) instead of failing
 * the whole step. taskService.createTask still THROWS on over-length input —
 * that check stays as the hard guard for UI/API callers AND against silent
 * mid-word DB truncation (session sql_mode lacks STRICT_TRANS_TABLES, so
 * without the service check an over-length INSERT would truncate invisibly).
 */
function clip(s, max) {
  s = String(s == null ? '' : s);
  if (s.length <= max) return s;
  return s.slice(0, max - 13) + '…(truncated)';
}

/**
 * create_task
 * Insert a task row, optionally linked to a contact, case, appointment, bill,
 * or event.
 *
 * Returns { task_id, action_token, action_url, truncated } as output — use
 * set_vars in the step config to capture any of them.
 *
 * params:
 *   title                  {string}         — task title (required). Clipped to 100
 *                                             chars with an "…(truncated)" marker.
 *   description            {string}         — optional. Clipped to 1000 chars with
 *                                             an "…(truncated)" marker.
 *   contact_id             {number|string}  — convenience: implies a contact link
 *   assigned_to            {number}         — user ID to assign to (required)
 *   assigned_by            {number}         — user ID who created it (defaults to assigned_to)
 *   link_type              {string}         — 'contact'|'case'|'appt'|'bill'|'event'
 *   link_id                {string|number}  — the ID for the link (default: contact_id)
 *   due_date               {string}         — ISO date or datetime (optional)
 *   start_date             {string}         — ISO date or datetime (optional)
 *   notify                 {boolean}        — notify the ASSIGNER on completion
 *   source                 {string}         — machine-notice marker, ≤50 chars
 *                                             (e.g. 'court_review'). THROWS if longer —
 *                                             source is machine-set config, never user
 *                                             text; over-length means a config bug that
 *                                             should fail loudly, not be clipped.
 *   send_assignment_email  {boolean}        — default true; false suppresses the canned email
 *
 * example config — a normal work task:
 *   {
 *     "function_name": "create_task",
 *     "params": {
 *       "title": "Follow up call",
 *       "contact_id": "{{contactId}}",
 *       "assigned_to": 2,
 *       "due_date": "{{followUpDate}}"
 *     },
 *     "set_vars": { "newTaskId": "{{this.output.task_id}}" }
 *   }
 *
 * ── TASKS AS NOTIFICATIONS ───────────────────────────────────────────────────
 * A task with `source` set and `send_assignment_email: false` is a
 * machine-pushed notice: it lands in the assignee's task list AND in an email
 * you compose yourself, carrying a one-click "dismiss" (= complete) button.
 *
 *   step 1  create_task
 *             { title: "Court notice needs review",
 *               description: "{{trigger.subject}}",
 *               assigned_to: 22,
 *               source: "court_review",
 *               send_assignment_email: false }
 *           set_vars: { "taskUrl": "{{this.output.action_url}}" }
 *
 *   step 2  send_email
 *             { to: "rena@4lsg.com",
 *               subject: "Court notice — review needed",
 *               body: "...<a href='{{taskUrl}}'>Not relevant? Dismiss</a>..." }
 *
 * Without send_assignment_email:false, step 1 and step 2 BOTH email the
 * assignee — that double-email is the whole reason the flag exists.
 *
 * ⚠ send_assignment_email does NOT suppress the due-date reminder email. If you
 *   set a due_date, the assignee still gets the canned 8 AM reminder on that
 *   date. Omit due_date if you want your email to be the only one.
 */

fns.create_task = async (params, db) => {
    const taskService = require('../../services/taskService');
    const {
      title,
      description = '',
      assigned_to,
      assigned_by = null,   // null -> service self-assigns to assigned_to; pass 0 for the automations user
      due_date    = null,
      start_date  = null,
      notify      = false,  // notify assigner on completion
      contact_id  = null,   // optional convenience: link to a contact
      link_type   = null,   // optional; 'contact'|'case'|'appt'|'bill'|'event'
      link_id     = null,
      source      = null,   // machine-notice marker ('court_review', …); null = human work
      send_assignment_email = true,  // false -> caller sends its own email w/ action_url
      dedupe_key  = null    // FIL-3: full-string key, e.g. 'cs-filed:<case_id>'
    } = params;

    if (!title)       throw new Error('create_task requires title');
    if (!assigned_to) throw new Error('create_task requires assigned_to');

    // ── Dedupe (FIL-3) — same open-task-touch semantics as the trustee
    // validation alerts (lib/internal_functions/trustee.js): an OPEN task
    // (Pending / Due Today / Overdue) carrying the key absorbs the re-fire —
    // touch it, create nothing, send nothing. A completed/cancelled task does
    // NOT block: the situation recurring after the work was done deserves a
    // fresh task. Key is used verbatim (callers compose the scope themselves,
    // typically '<source>:<link_id>'), clipped to the column's 64 chars the
    // same way trustee.js clips. No key → behavior byte-identical to before.
    const dkey = dedupe_key == null || String(dedupe_key).trim() === ''
      ? null
      : (String(dedupe_key).length <= 64
          ? String(dedupe_key)
          : `${String(dedupe_key).slice(0, 63)}…`);
    if (dkey) {
      const [openRows] = await db.query(
        `SELECT task_id FROM tasks
          WHERE task_dedupe_key = ? AND task_status IN ('Pending', 'Due Today', 'Overdue')
          ORDER BY task_id DESC LIMIT 1`,
        [dkey]
      );
      const existing = openRows && openRows[0] ? openRows[0].task_id : null;
      if (existing) {
        await db.query('UPDATE tasks SET task_last_update = NOW() WHERE task_id = ?', [existing]);
        console.log(`[CREATE_TASK] "${clip(String(title), 100)}" deduped -> open task #${existing} touched (key=${dkey})`);
        return { success: true, output: { task_id: existing, action_token: null, action_url: null, deduped: true, truncated: { title: false, desc: false } } };
      }
    }

    // Clip-with-marker at the automation edge (see clip() above for rationale).
    // taskService's own hard limits (100/1000) remain the source of truth —
    // these clips guarantee we stay under them. `source` deliberately NOT
    // clipped: over-length source is a config bug, let the service throw.
    const safeTitle = clip(title, 100);
    const safeDesc  = clip(description, 1000);
    const truncated = {
      title: safeTitle !== String(title),
      desc:  safeDesc  !== String(description == null ? '' : description)
    };

    // Link is OPTIONAL — tasks may be standalone. Back-compat: a bare
    // contact_id implies a contact link.
    let lt  = link_type;
    let lid = (link_id != null) ? link_id : contact_id;
    if (lt == null && lid != null && contact_id != null) lt = 'contact';

    // Delegate to the service so we get assignment notification, due-date
    // reminder, event log, and action token (the raw INSERT skipped all that).
    const { task_id, action_token, action_url } = await taskService.createTask(db, {
      from:  assigned_by,
      to:    assigned_to,
      title: safeTitle,
      desc:  safeDesc,
      start: start_date,
      due:   due_date,
      notify,
      link_type: lt || null,
      link_id:   (lid != null) ? lid : null,
      source,
      send_assignment_email
    });

    // Stamp AFTER creation (taskService.createTask does not know the column) —
    // the same post-create UPDATE trustee.js uses. A crash between the two
    // leaves an unstamped task: one possible duplicate later, never a lost task.
    if (dkey) {
      await db.query('UPDATE tasks SET task_dedupe_key = ? WHERE task_id = ?', [dkey, task_id]);
    }

    console.log(
      `[CREATE_TASK] "${safeTitle}" -> user ${assigned_to}` +
      (lt ? ` (${lt} ${lid})` : ' (standalone)') +
      (source ? ` [source=${source}]` : '') +
      (send_assignment_email ? '' : ' [assignment email suppressed]') +
      ((truncated.title || truncated.desc)
        ? ` [clipped: ${[truncated.title && 'title', truncated.desc && 'desc'].filter(Boolean).join(', ')}]`
        : '')
    );
    return { success: true, output: { task_id, action_token, action_url, deduped: false, truncated } };
  };

fns.create_task.__meta = {
  category: 'tasks',
  description: 'Create a task (via taskService: assignment notification + due reminder + log). The link is OPTIONAL — tasks can be standalone. Over-length title/description are clipped with an "…(truncated)" marker rather than failing the step. Outputs task_id, action_token, action_url and truncated{title,desc}; set send_assignment_email:false and embed {{this.output.action_url}} in your own email to turn the task into a one-click-dismissable notification.',
  params: [
    { name: 'title', type: 'string', required: true, placeholderAllowed: true,
      description: 'Task title. Clipped to 100 characters with an "…(truncated)" marker if longer.',
      example: 'Follow up call' },
    { name: 'description', type: 'string', required: false, placeholderAllowed: true,
      multiline: true,
      description: 'Clipped to 1000 characters with an "…(truncated)" marker if longer.' },
    // placeholderAllowed on an INTEGER param. The {{token}} bypass in
    // validateParamsAgainstMeta runs BEFORE _validateType, so the flag works on
    // any type — same story as create_log.link_type / .direction, which are
    // enums carrying it for the identical reason.
    //
    // Without it, a step storing "{{alertUserId}}" — the shape you want
    // whenever the assignee comes from app_settings (office_alerts_to) rather
    // than a hardcoded id — runs FINE (executeJob calls the function directly
    // and never validates) but 400s "assigned_to: must be an integer" the
    // moment that workflow is saved from workflows.html. wf30 shipped as
    // migration SQL, which bypasses the validator, so it was edit-locked from
    // birth. Widening only: the flag can never newly reject a literal that
    // passes today.
    { name: 'assigned_to', type: 'integer', required: true, placeholderAllowed: true,
      description: 'User ID to assign to. Accepts a {{placeholder}}.', example: 22 },
    { name: 'assigned_by', type: 'integer', required: false, placeholderAllowed: true,
      description: 'User ID who created it. Default: self-assign to assigned_to. Pass 0 for the automations user. Accepts a {{placeholder}}.' },
    { name: 'due_date', type: 'iso_datetime', required: false, placeholderAllowed: true,
      description: 'ISO date or datetime.' },
    { name: 'start_date', type: 'iso_datetime', required: false, placeholderAllowed: true,
      description: 'ISO date or datetime.' },
    { name: 'notify', type: 'boolean', required: false, default: false,
      description: 'Notify the assigner when the task is completed.' },
    { name: 'contact_id', type: 'string', required: false, placeholderAllowed: true,
      description: 'Optional: link the task to a contact.', example: '{{contactId}}' },
    { name: 'link_type', type: 'enum', required: false,
      enum: ['contact','case','appt','bill','event'], placeholderAllowed: true,   // not 'email' (comms-polish-2 C2): an email link needs a reader who can see the message; a workflow has none
      description: 'Optional link type; omit for a standalone task.' },
    { name: 'link_id', type: 'string', required: false, placeholderAllowed: true,
      description: 'ID for the link. Defaults to contact_id when set.' },
    { name: 'source', type: 'string', required: false,
      example: 'court_review',
      description: 'Marks this task as a machine-pushed notice and records which system pushed it (e.g. court_review). Max 50 chars — FAILS if longer (machine-set config, not user text; over-length = config bug). Leave blank for normal work tasks.' },
    { name: 'send_assignment_email', type: 'boolean', required: false, default: true,
      description: 'Set false when you are sending your own email containing {{this.output.action_url}} — prevents a duplicate canned assignment email. NOTE: this does NOT suppress the due-date reminder email; omit due_date if you do not want that one either.' },
    { name: 'dedupe_key', type: 'string', required: false, placeholderAllowed: true,
      description: "Optional full-string dedupe key (compose the scope yourself, e.g. 'cs-filed:<case_id>'; clipped to 64 chars). While a task with this key is OPEN (Pending/Due Today/Overdue), re-fires touch that task instead of creating another — output carries its task_id with deduped:true and NO assignment email is sent. Completed/cancelled tasks do not block a fresh one. Omit for normal (non-deduped) tasks." },
  ],
  example: { title: 'Follow up call', assigned_to: 22, due_date: '{{followUpDate}}' },
  // CTA clicker inputs (ref/CTA_DESIGN.md §12) — snapshotted in
  // tests/ctaInputs.test.js. Plain text: every task surface escapes it
  // (tasks.html renderTaskDescHtml, taskService.renderDescHtml).
  ctaInputParams: {
    description: { kind: 'content' },
  },
};

// ─────────────────────────────────────────────────────────────
// TASK DIGEST
// ─────────────────────────────────────────────────────────────

/**
 * run_task_digest — send the daily task digest on demand.
 *
 * params:
 *   user  {number|string}  (optional) — send only to this user ID
 *   force {boolean}        (optional) — skip Shabbos/Yom Tov gate
 *                                       and ignore task_remind_freq day filter
 *
 * When called with no params it behaves identically to the scheduled
 * task_daily_digest job (same Shabbos gate, same remind-freq filter).
 */

fns.run_task_digest = async ({ user: targetUser, force = false } = {}, db) => {
    const { DateTime }  = require('luxon');
    const calendarSvc   = require('../../services/calendarService');
    const taskService   = require('../../services/taskService');
    const emailSvc      = require('../../services/emailService');
    const smsSvc        = require('../../services/phoneService');
    const FIRM_TZ       = process.env.FIRM_TIMEZONE || 'America/Detroit';

    // ── 0. Refresh statuses (always runs) ──────────────────────
    // C5: bind the FIRM-TZ calendar date rather than CURDATE(). The server is
    // UTC, so CURDATE() is tomorrow's date from ~20:00 Detroit onward —
    // harmless at the 13:00 UTC cron slot, wrong for an on-demand
    // run_task_digest late in the Detroit evening (it would mark tasks due
    // tomorrow as Due Today / today's as Overdue).
    const todayFirmDate = DateTime.now().setZone(FIRM_TZ).toISODate();
    const [overdueMoved] = await db.query(
      `UPDATE tasks
       SET task_status = 'Overdue', task_last_update = NOW()
       WHERE task_status IN ('Pending', 'Due Today')
         AND task_due IS NOT NULL
         AND task_due < ?`,
      [todayFirmDate]
    );
    const [dueTodayMoved] = await db.query(
      `UPDATE tasks
       SET task_status = 'Due Today', task_last_update = NOW()
       WHERE task_status = 'Pending'
         AND task_due = ?`,
      [todayFirmDate]
    );
    console.log(
      `[TASK DIGEST] Status refresh: ${overdueMoved.affectedRows} → Overdue, ` +
      `${dueTodayMoved.affectedRows} → Due Today`
    );

    // ── 1. Shabbos / Yom Tov gate (skipped when force=true) ────
    const nowFirm = DateTime.now().setZone(FIRM_TZ);
    if (!force) {
      const { workday, isShabbos, holidayName } = await calendarSvc.isWorkday(nowFirm.toISO());
      if (!workday) {
        const reason = isShabbos ? 'Shabbos' : `Yom Tov (${holidayName})`;
        console.log(`[TASK DIGEST] Skipping notifications — ${reason}`);
        return { skipped_reason: reason, overdue_moved: overdueMoved.affectedRows, due_today_moved: dueTodayMoved.affectedRows };
      }
    }

    const todayName = nowFirm.toFormat('cccc');   // "Monday"
    const todayFmt  = nowFirm.toFormat('MMMM d, yyyy');

    // ── 2. Fetch target user(s) ─────────────────────────────────
    let users;
    if (targetUser) {
      const [rows] = await db.query(
        `SELECT user, user_fname, user_lname, user_name, ${NAME_COLS}, email, phone, allow_sms, task_remind_freq
         FROM users WHERE user = ?`,
        [targetUser]
      );
      users = rows;
    } else {
      const [rows] = await db.query(
        `SELECT user, user_fname, user_lname, user_name, ${NAME_COLS}, email, phone, allow_sms, task_remind_freq
         FROM users
         WHERE task_remind_freq IS NOT NULL AND task_remind_freq != ''
           AND email IS NOT NULL AND email != ''`
      );
      users = rows;
    }

    const fromEmail = await taskService.getFromEmail(db);
    const smsFrom   = await taskService.getSmsFrom(db);

    let sent = 0, skipped = 0;

    for (const user of users) {
      // Remind-freq day filter — skipped when force=true or targeting a specific user
      if (!force && !targetUser) {
        const days = (user.task_remind_freq || '').split(',').map(d => d.trim());
        if (!days.includes(todayName)) { skipped++; continue; }
      }

      const [tasks] = await db.query(
        `SELECT
           t.task_id, t.task_status, t.task_title, t.task_due, t.task_action_token,
           t.task_source,
           co.contact_name, co.contact_id,
           ca.case_number_full, ca.case_number, ca.case_id,
           ev.event_id, ev.event_title
         FROM tasks t
         LEFT JOIN contacts co ON (t.task_link_type = 'contact' AND t.task_link_id = co.contact_id)
         LEFT JOIN cases    ca ON (t.task_link_type = 'case'    AND t.task_link_id = ca.case_id)
         LEFT JOIN events   ev ON (t.task_link_type = 'event'   AND ev.event_id = CAST(t.task_link_id AS UNSIGNED))
         WHERE t.task_to = ?
           AND t.task_status IN ('Pending', 'Due Today', 'Overdue')
           -- Deferred tasks ("not actionable before task_start") stay out of
           -- the digest until their start date. Without this a task filed
           -- today for a client eligible in a year appeared in its assignee's
           -- daily email every day of that year. NULL = active now.
           AND (t.task_start IS NULL OR t.task_start <= ?)
         ORDER BY
           FIELD(t.task_status, 'Overdue', 'Due Today', 'Pending'),
           -- same fix as listTasks (C1): NULL sorts first in ASC, which led
           -- every Pending block with the undated machine notices
           t.task_due IS NULL,
           t.task_due ASC`,
        [user.user, todayFirmDate]
      );

      if (!tasks.length) { skipped++; continue; }

      const overdue  = tasks.filter(t => t.task_status === 'Overdue');
      const dueToday = tasks.filter(t => t.task_status === 'Due Today');
      const pending  = tasks.filter(t => t.task_status === 'Pending');

      try {
        const html = taskService.buildDigestEmail(user, overdue, dueToday, pending, todayName);
        await emailSvc.sendEmail(db, {
          from:    fromEmail,
          to:      user.email,
          subject: `Your Task Summary — ${todayFmt}`,
          sent_by: 0,
          html
        });
      } catch (emailErr) {
        console.error(`[TASK DIGEST] Email failed for user ${user.user}:`, emailErr.message);
      }

      if (user.allow_sms && user.phone && smsFrom) {
        try {
          const parts = [];
          if (overdue.length)  parts.push(`${overdue.length} overdue`);
          if (dueToday.length) parts.push(`${dueToday.length} due today`);
          if (pending.length)  parts.push(`${pending.length} pending`);
          await smsSvc.sendSms(db, smsFrom, user.phone,
            `Hi ${goesBy(user)}! Task summary for ${todayName}: ${parts.join(', ')}. Log in to YisraCase for more info.`,
            { sentBy: 0 }
          );
        } catch (smsErr) {
          console.error(`[TASK DIGEST] SMS failed for user ${user.user}:`, smsErr.message);
        }
      }

      sent++;
    }

    console.log(`[TASK DIGEST] Done. Sent: ${sent}, Skipped: ${skipped}`);
    return { sent, skipped, overdue_moved: overdueMoved.affectedRows, due_today_moved: dueTodayMoved.affectedRows };
  };

fns.run_task_digest.__meta = {
  category: 'tasks',
  description: 'Send the daily task digest on demand.',
  params: [
    { name: 'user', type: 'string', required: false, placeholderAllowed: true,
      description: 'User ID to target (omit for all users with task_remind_freq).' },
    { name: 'force', type: 'boolean', required: false, default: false,
      description: 'Skip Shabbos/Yom Tov gate and ignore task_remind_freq day filter.' },
  ],
  example: {}
};

module.exports = fns;