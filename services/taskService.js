// services/taskService.js
//
/**
 * Task Service
 * services/taskService.js
 *
 * All task business logic lives here. Routes and internal functions
 * are thin wrappers that call these methods.
 *
 * Statuses:
 *   Pending   — active, no due date or due in the future
 *   Due Today — active, due today
 *   Overdue   — active, past due
 *   Completed — done
 *   Deleted   — soft-deleted (was Canceled in older schema)
 *
 *   Open statuses are computed from task_due in FIRM TIME (computeStatus) at
 *   every write that can change them: createTask, updateTask (when task_due
 *   changes on an open task), reopenTask. The daily digest's 13:00-UTC sweep
 *   (lib/internal_functions/tasks.js) remains as the day-rollover pass — a
 *   task nobody touches still flips Pending → Due Today → Overdue each
 *   morning. Terminal statuses (Completed/Deleted) are never recomputed.
 *
 * Link strategy:
 *   Writes: always set task_link + task_link_type + task_link_id (all three)
 *   Reads:  prefer task_link_type/task_link_id, fall back to task_link for old rows.
 *
 * Action tokens:
 *   Every task gets a random url-safe token (tasks.task_action_token) at
 *   creation. It powers the public action links served by routes/taskActions.js
 *   (GET /t/:token confirm page, POST .../complete, POST .../cancel,
 *   GET .../status.svg live badge). Token authorizes the assignee's
 *   complete/cancel action — acceptable threat model for internal staff tasks.
 *
 * Two exits, and the note:
 *   completeTask = acted. deleteTask = dismissed (soft, reversible via
 *   reopenTask). Cancel is NOT a new status — it is deleteTask, so the
 *   acted-vs-dismissed signal reads straight off task_status.
 *
 *   Both take an optional `logExtra` object which is merged into the log row's
 *   `data` (→ log_data JSON). Conventional keys:
 *     via  — 'app' | 'email_link'    (which surface performed the action)
 *     note — optional free text from the actor. Callers CLAMP it (500 chars)
 *            before it gets here; the service never validates it. It is NOT a
 *            column. completeTask additionally renders it in the completion
 *            email to the assigner (task_notification = 1).
 *
 *   createTask RETURNS the token and its URL:
 *     { task_id, action_token, action_url }
 *   so a caller can embed the one-click link in an email it sends itself.
 *
 * Tasks as notifications:
 *   createTask({ source, send_assignment_email }) turns a task into a
 *   general-purpose, one-click-dismissable notice:
 *     - `source` (tasks.task_source, VARCHAR(50), free-text, immutable)
 *       NULL      = human-created work
 *       non-NULL  = machine-pushed notice; records which system pushed it
 *                   ('court_review', 'esign_stall', …). Never validated —
 *                   new sources must be zero-migration.
 *     - `send_assignment_email: false` suppresses the canned assignment
 *       email so the caller can send its own containing action_url.
 *       It does NOT suppress the due-date reminder — omit `due` for that,
 *       or pass `schedule_reminders: false`.
 *     - `schedule_reminders: false` (default true) writes the task with its
 *       dates but schedules NO due / start reminder: for a caller that creates
 *       the task inside its own transaction and must schedule only after its
 *       COMMIT (Follow-ups F4 Make task: scheduleDueReminder post-commit), so a
 *       rolled-back span can never leave a scheduled_jobs row behind.
 *
 * Session-key tasks (access-control D3, ACCESS_CONTROL_DESIGN §5.10):
 *   routes/api.keyTasks.js lets a session key holding `tasks.own` create tasks
 *   and manage the ones IT created. Ownership is the column
 *   tasks.task_session_key_id (never task_source — free text anyone can set),
 *   written by createTask({ session_key_id }) and read only through the
 *   *SessionKey* helpers below. Nothing here names that column unless a key
 *   id is passed, so every other caller runs unchanged on a schema without
 *   it. The mutating functions take an optional `logExtra` merged into their
 *   log row (the key routes pass { via: 'session_key', keyId }).
 *
 * AI-connection tasks (MCP OAuth P1d, ref/MCP_OAUTH_DESIGN.md §12 P1d):
 *   services/mcp/actTools.js lets a connected AI app create tasks as the
 *   person it acts for and manage the ones made through THAT PERSON's
 *   connections. Ownership is the column tasks.task_mcp_grant_id (never
 *   task_source), written by createTask({ mcp_grant_id }) and read only
 *   through the *McpGrant* helpers and listTasks({ mcp_user_id }) below. No
 *   other caller names the column, and updateTask refuses it: nothing changes
 *   it after the INSERT. On a schema without it (the migration not yet run)
 *   those statements fail and nothing is created or shown.
 *
 * Made from a message (migadu-native T1, services/taskOriginService.js):
 *   tasks.task_origin_type / task_origin_id say which email or phone
 *   conversation the task was made from. Written by createTask's `internal`
 *   argument { origin }, which POST /api/tasks alone passes, after its own
 *   read check; updateTask refuses both. The INSERT names them only then.
 *
 * HTML escaping:
 *   Every user/machine-supplied value interpolated into the email builders
 *   below goes through htmlEscape(). MIME subject headers do NOT (escaping a
 *   mail header would put a literal &amp; in the recipient's inbox) — only
 *   the HTML <title> inside emailWrap() is escaped.
 */

const { generateToken } = require('../lib/token');
const { DateTime } = require('luxon');
const { firmTz }   = require('../lib/firmTime');
const logService   = require('./logService');
const shellLinks   = require('../lib/shellLinks');
const { blankDatesToNull } = require('../lib/blankDateToNull');
const { escapeLike } = require('../lib/escapeLike');
const taskEmailMode = require('../lib/taskEmailMode');
const { goesBy } = require('../lib/staffName');

// ─── lazy-load to avoid circular deps ───────────────────────────────────────
function emailSvc() { return require('./emailService'); }
function smsSvc()   { return require('./phoneService'); }
function settings() { return require('./settingsService'); }

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────

// Read per call so live edits of the app_url setting apply without redeploy.
const APP_URL = () => require('../lib/firmConfig').cfg('app_url') || require('../lib/tenantDefaults').implicitOrThrow('https://app.4lsg.com', 'app_url');
// Client/recipient-facing action links (/t/:token) live on the PUBLIC landing
// host as of 2026-08-17 — see ref/archive/ORIGIN_SEPARATION_ROLLOUT.md. APP_URL
// stays for STAFF-shell deep links (lib/shellLinks: /?files=c<id> / p<id>, by
// exact id), which only resolve on the app origin. Keeping both named makes
// the choice explicit at each call site.
const PUBLIC_URL = () => require('../lib/firmConfig').publicUrl();

/**
 * HTML-escape a value for interpolation into the email builders below.
 *
 * Deliberately duplicated from routes/taskActions.js rather than imported —
 * both modules stay self-contained (existing convention). Keep them in sync.
 *
 * ORDER MATTERS for multiline text: escape FIRST, then newline→<br>:
 *   htmlEscape(task.desc).replace(/\n/g, '<br>')
 * Doing it the other way round would escape the <br> tags you just inserted.
 */
function htmlEscape(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Render a task description for HTML surfaces: escape, bold leading
 * "Label:" line prefixes, then newline→<br>.
 *
 * ORDER MATTERS: escape FIRST, per line, then run the bold regex on the
 * escaped text — the pattern only matches [A-Za-z ]+: so it can never touch
 * escaped entities, and the <strong> tags it inserts are the only HTML in
 * the output. Bolding applies to ANY line starting "Some Label:" (machine-
 * composed lead/court descs and hand-typed ones alike) — deliberate.
 *
 * Duplicated in routes/taskActions.js (self-contained convention, same as
 * htmlEscape). Keep them in sync.
 */
function renderDescHtml(desc) {
  return String(desc == null ? '' : desc)
    .split('\n')
    .map(line => htmlEscape(line).replace(/^([A-Za-z][A-Za-z ]{0,30}:)/, '<strong>$1</strong>'))
    .join('<br>');
}

/**
 * The staff-shell URL a shaped task's link opens, or null when the link type
 * has no deep link (bill, email) or the id is unusable. RAW url — escape it
 * once in the href.
 */
function taskLinkUrl(link) {
  if (!link || link.id == null || link.id === '') return null;
  if (link.type === 'case')    return shellLinks.caseLink(APP_URL(), link.id);
  if (link.type === 'contact') return shellLinks.contactLink(APP_URL(), link.id);
  if (link.type === 'event' && /^\d+$/.test(String(link.id))) return shellLinks.eventLink(APP_URL(), link.id);
  if (link.type === 'appt'  && /^\d+$/.test(String(link.id))) return shellLinks.apptLink(APP_URL(), link.id);
  return null;
}

/**
 * The "Linked to: …" line of the single-task emails (assignment, start, due).
 * A link the shell can open is an anchor to it — a deadline task's event, a
 * case, a contact — so the assignee can go straight from the email to the
 * thing the task is about. Anything else stays the plain bold title.
 */
function linkedToLine(task) {
  if (!task.link) return '';
  const url   = taskLinkUrl(task.link);
  const title = htmlEscape(task.link.title);
  const inner = url
    ? `<a href="${htmlEscape(url)}" style="color:#4f46e5;font-weight:700;text-decoration:underline">${title}</a>`
    : `<strong style="color:#4f46e5">${title}</strong>`;
  return `<p style="margin:0 0 16px;font-size:13px;color:#6b7280">
         Linked to: ${inner}
       </p>`;
}

/** Random url-safe action token (22-char base62 via lib/token; legacy rows
 *  base64url), stored in tasks.task_action_token. */
function newActionToken() {
  return generateToken();
}

/** Public one-click action URL for a shaped task, or null if no token. */
function taskActionUrl(task) {
  return task?.action_token ? `${PUBLIC_URL()}/t/${task.action_token}` : null;
}

/**
 * Given a DATE value, return the status it should have right now, in FIRM
 * TIME. Callers: createTask (initial status), updateTask (recompute when
 * task_due changes on an open task), reopenTask.
 *
 * "Today" is the firm's calendar day, not the server's — Cloud Run runs UTC,
 * so `new Date().setHours(0,0,0,0)` here would flip a Detroit-evening due
 * date a day early. ISO date strings compare correctly lexicographically.
 *
 * Accepts a JS Date (mysql2 DATE under the pool's timezone:"Z" config comes
 * back as UTC midnight, so toISOString().slice(0,10) is the stored calendar
 * date) or a 'YYYY-MM-DD[...]' string. Anything unparseable → 'Pending'
 * (fail-safe, matches the old NaN behaviour).
 */
function computeStatus(dueDate) {
  if (!dueDate) return 'Pending';
  const due = (dueDate instanceof Date
    ? dueDate.toISOString()
    : String(dueDate).trim()
  ).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return 'Pending';
  const today = DateTime.now().setZone(firmTz()).toISODate();
  if (due < today)   return 'Overdue';
  if (due === today) return 'Due Today';
  return 'Pending';
}

/**
 * Format a date for display in emails.
 * @param {string|Date} d
 * @returns {string} e.g. "Thursday, April 10"
 */
function fmtDate(d) {
  if (!d) return '—';
  try {
    const iso = (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);
    return DateTime.fromISO(iso).toFormat('cccc, MMMM d');
  } catch { return String(d).slice(0, 10); }
}
function fmtDateShort(d) {
  if (!d) return '—';
  try {
    const iso = (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);
    return DateTime.fromISO(iso).toFormat('MMM d');
  } catch { return '—'; }
}

/**
 * Format a stored DATETIME (tasks.task_date etc.) as a firm-timezone calendar
 * date. Do NOT use fmtDate() for these: it slices the UTC ISO string, so
 * anything written after 8 PM Detroit reports the following day.
 *
 * The pool is configured with timezone:"Z" (startup/db.js), so mysql2 hands
 * back a Date at the correct absolute instant; we only need to re-render it
 * in firmTz().
 *
 * Year is included — an assignment date can be months old, unlike a due date.
 *
 * @param {string|Date} d
 * @returns {string} e.g. "April 10, 2026"
 */
function fmtStampDate(d) {
  if (!d) return '—';
  try {
    const dt = d instanceof Date
      ? DateTime.fromJSDate(d, { zone: 'utc' })
      : DateTime.fromISO(String(d).trim().replace(' ', 'T'), { zone: 'utc' });
    if (!dt.isValid) return String(d).slice(0, 10);
    return dt.setZone(firmTz()).toFormat('MMMM d, yyyy');
  } catch (err) {
    // A firm whose time zone is not known (lib/firmTime.js: a coded throw, never
    // for the implicit tenant) gets no date at all rather than a UTC one that is
    // the wrong day near midnight: the mail this is built for is not built.
    if (err && /^(FIRM_TZ_|NO_TENANT$)/.test(String(err.code))) throw err;
    return String(d).slice(0, 10);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// EMAIL HTML BUILDERS
// ─────────────────────────────────────────────────────────────────────────────

const TASK_COLOR = '#312e81';   // indigo-900

/**
 * Humanized labels for tasks.task_source (machine-notice marker), with a
 * generic title-case fallback so new sources need zero code here. Duplicated
 * in public/tasks.html (SOURCE_LABELS) — same self-contained convention as
 * htmlEscape/renderDescHtml. Keep them in sync.
 */
const SOURCE_LABELS = {
  esign: 'E-sign', esign_followup: 'E-sign follow-up', esign_stall: 'E-sign stall',
  adobe_sign: 'Adobe Sign', client_upload: 'Client upload', ext_form: 'External form',
  form_pdf: 'Form PDF', court_review: 'Court review', claude_charter: 'Claude'
};
function sourceLabel(slug) {
  if (!slug) return '';
  const key = /^session_key:(\d+)$/.exec(String(slug));   // D3: a session key's task
  if (key) return `Session key #${key[1]}`;
  if (/^mcp_grant:\d+$/.test(String(slug))) return 'AI connection';   // MCP OAuth P1d: made through a person's AI connection
  return SOURCE_LABELS[slug] ||
    String(slug).replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/**
 * Shared outer wrapper.
 *
 * `subject` here is the HTML <title> ONLY — it is escaped. The MIME subject
 * header is built independently at each send site (notifyAssignment,
 * notifyCompletion, job_executor, run_task_digest) and must stay RAW.
 * `bodyHtml` is already-built HTML — never escaped.
 */
function emailWrap(headerLabel, subject, bodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${htmlEscape(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f0f4ff;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f4ff;padding:32px 0">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0"
           style="max-width:600px;width:100%;border-radius:10px;overflow:hidden;
                  box-shadow:0 2px 12px rgba(0,0,0,.1)">

      <!-- Header bar -->
      <tr>
        <td style="background:${TASK_COLOR};padding:22px 32px 18px">
          <span style="color:#c7d2fe;font-size:11px;font-weight:600;
                       letter-spacing:2px;text-transform:uppercase">${htmlEscape(headerLabel)}</span>
        </td>
      </tr>

      <!-- Body -->
      <tr>
        <td style="background:#ffffff;padding:28px 32px 24px">
          ${bodyHtml}
        </td>
      </tr>

      <!-- Footer -->
      <tr>
        <td style="background:#f8f7ff;padding:14px 32px;border-top:1px solid #e0e0e0">
          <p style="margin:0;font-size:11px;color:#9ca3af">
            This message was sent automatically by YisraCase.
            If you have questions, reach out to your supervisor.
          </p>
        </td>
      </tr>

    </table>
  </td></tr>
</table>
</body>
</html>`;
}

/** Inline metadata row used inside email bodies */
function metaRow(label, value) {
  return `<tr>
    <td style="padding:5px 0;font-size:13px;color:#6b7280;width:110px;vertical-align:top">${label}</td>
    <td style="padding:5px 0;font-size:13px;color:#111827;font-weight:500">${value}</td>
  </tr>`;
}

/**
 * One-click complete button + live status badge for single-task emails.
 * Falls back to the old "log in" line when the task has no action token
 * (pre-migration rows).
 *
 * The badge <img> is fetched at open time so the email reflects current
 * status (caveats: Apple MPP caches at delivery; Outlook blocks remote
 * images by default — it's decorative, the button/landing page is the
 * real mechanism).
 */
function buildActionBlock(task) {
  const url = taskActionUrl(task);
  if (!url) {
    return `<p style="margin:20px 0 0;font-size:13px;color:#9ca3af">
      Log in to YisraCase to view or complete this task.
    </p>`;
  }
  return `
    <table cellpadding="0" cellspacing="0" style="margin:22px 0 0">
      <tr>
        <td>
          <a href="${url}"
             style="display:inline-block;background:#059669;color:#ffffff;text-decoration:none;
                    border-radius:6px;padding:12px 24px;font-size:15px;font-weight:700">
            ✓ Mark Complete
          </a>
        </td>
        <td style="vertical-align:middle;padding-left:14px">
          <img src="${url}/status.svg" height="22" alt="Task status" style="vertical-align:middle">
        </td>
      </tr>
    </table>
    <p style="margin:10px 0 0;font-size:12px;color:#9ca3af">
      Or log in to YisraCase to view or complete this task.
    </p>`;
}

/**
 * Assignment / transfer notification email (to task_to).
 * @param {object} task  - from getTask()
 * @param {string} [verb] - "assigned" | "transferred to you"
 */
function buildAssignmentEmail(task, verb = 'assigned') {
  const linkLine = linkedToLine(task);

  const descBlock = task.desc
    ? `<div style="margin:16px 0;padding:14px 16px;background:#f5f3ff;border-left:3px solid ${TASK_COLOR};
                  border-radius:4px;font-size:14px;color:#374151;line-height:1.6">
         ${renderDescHtml(task.desc)}
       </div>`
    : '';

  const body = `
    <h2 style="margin:0 0 4px;font-size:22px;color:#111827">New Task ${verb.charAt(0).toUpperCase() + verb.slice(1)}</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#374151">
      You have a new task waiting for you.
    </p>

    <p style="margin:0 0 6px;font-size:18px;font-weight:700;color:${TASK_COLOR}">${htmlEscape(task.title)}</p>

    ${descBlock}
    ${linkLine}

    <table cellpadding="0" cellspacing="0" style="margin:8px 0 20px">
      ${metaRow('Assigned by', htmlEscape(task.from.name || '—'))}
      ${task.start && String(task.start).slice(0, 10) > DateTime.now().setZone(firmTz()).toISODate()
        ? metaRow('Starts', `${fmtDate(task.start)} — you'll be reminded then`)
        : ''}
      ${metaRow('Due date', task.due ? fmtDate(task.due) : 'No due date')}
      ${task.notify ? metaRow('Notification', 'Assigner will be notified on completion') : ''}
    </table>

    ${buildActionBlock(task)}
  `;

  // NOTE: the `subject` arg is the HTML <title> — emailWrap escapes it.
  // The MIME subject header is built separately in notifyAssignment (raw).
  return emailWrap('Task Assignment', `New Task ${verb}: ${task.title}`, body);
}

/**
 * Completion notification email (to task_from).
 *
 * @param {object} task
 * @param {string} completedByName
 * @param {string} [note]  optional free-text note the assignee left when
 *                         completing (from the /t/ page or the in-app dialog).
 *                         This email is exactly where "done, but heads-up: …"
 *                         matters, so it renders when present.
 */
function buildCompletionEmail(task, completedByName, note) {
  const linkLine = linkedToLine(task);

  // Same block pattern as buildAssignmentEmail's descBlock.
  // ORDER: htmlEscape FIRST, then newline→<br> (see htmlEscape's doc).
  const noteBlock = note
    ? `<div style="margin:16px 0;padding:14px 16px;background:#f5f3ff;border-left:3px solid ${TASK_COLOR};
                  border-radius:4px;font-size:14px;color:#374151;line-height:1.6">
         <div style="margin:0 0 6px;font-size:11px;font-weight:700;letter-spacing:1px;
                     text-transform:uppercase;color:#6b7280">Note from ${htmlEscape(task.to.name || 'the assignee')}</div>
         ${htmlEscape(note).replace(/\n/g, '<br>')}
       </div>`
    : '';

  const body = `
    <h2 style="margin:0 0 4px;font-size:22px;color:#111827">Task Completed ✓</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#374151">
      A task you created has been marked complete.
    </p>

    <p style="margin:0 0 6px;font-size:18px;font-weight:700;color:#065f46">${htmlEscape(task.title)}</p>

    ${noteBlock}
    ${linkLine}

    <table cellpadding="0" cellspacing="0" style="margin:8px 0 20px">
      ${metaRow('Completed by', htmlEscape(completedByName))}
      ${metaRow('Assigned to',  htmlEscape(task.to.name || '—'))}
      ${task.due ? metaRow('Was due', fmtDate(task.due)) : ''}
    </table>
  `;

  // NOTE: the `subject` arg is the HTML <title> — emailWrap escapes it.
  // The MIME subject header is built separately in notifyCompletion (raw).
  return emailWrap('Task Completed', `Task Completed: ${task.title}`, body);
}

/**
 * Due-date reminder email (to task_to, fires morning of due date).
 * @param {object} task
 */
/**
 * Start-date reminder — the "this is live now" nudge for a deferred task.
 *
 * A task with a future task_start is suppressed from the daily digest until
 * that date (see run_task_digest), so this email is the moment it re-enters
 * the assignee's world. Deliberately worded as an activation, not a deadline:
 * the due date may be days or months later, or absent entirely.
 */
function buildStartReminderEmail(task) {
  const linkLine = linkedToLine(task);

  const descBlock = task.desc
    ? `<div style="margin:14px 0;padding:14px 16px;background:#eef2ff;border-left:3px solid #4f46e5;
                  border-radius:4px;font-size:14px;color:#374151;line-height:1.6">
         ${renderDescHtml(task.desc)}
       </div>`
    : '';

  const body = `
    <h2 style="margin:0 0 4px;font-size:22px;color:#111827">\u{1F514} Task Starts Today</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#374151">
      A task that was scheduled for later is now active.
    </p>

    <p style="margin:0 0 6px;font-size:18px;font-weight:700;color:#4338ca">${htmlEscape(task.title)}</p>

    ${descBlock}
    ${linkLine}

    <table cellpadding="0" cellspacing="0" style="margin:8px 0 20px">
      ${metaRow('Due date',    task.due ? fmtDate(task.due) : 'No due date')}
      ${metaRow('Assigned by', htmlEscape(task.from.name || '\u2014'))}
      ${task.created ? metaRow('Assigned on', fmtStampDate(task.created)) : ''}
    </table>

    ${buildActionBlock(task)}
  `;

  return emailWrap('Task Starts Today', `\u{1F514} Task Starts Today: ${task.title}`, body);
}


function buildDueReminderEmail(task) {
  const linkLine = linkedToLine(task);

  const descBlock = task.desc
    ? `<div style="margin:14px 0;padding:14px 16px;background:#fff7ed;border-left:3px solid #f97316;
                  border-radius:4px;font-size:14px;color:#374151;line-height:1.6">
         ${renderDescHtml(task.desc)}
       </div>`
    : '';

  const body = `
    <h2 style="margin:0 0 4px;font-size:22px;color:#111827">⏰ Task Due Today</h2>
    <p style="margin:0 0 20px;font-size:15px;color:#374151">
      A task assigned to you is due today.
    </p>

    <p style="margin:0 0 6px;font-size:18px;font-weight:700;color:#b45309">${htmlEscape(task.title)}</p>

    ${descBlock}
    ${linkLine}

    <table cellpadding="0" cellspacing="0" style="margin:8px 0 20px">
      ${metaRow('Due date',    fmtDate(task.due))}
      ${metaRow('Assigned by', htmlEscape(task.from.name || '—'))}
      ${task.created ? metaRow('Assigned on', fmtStampDate(task.created)) : ''}
    </table>

    ${buildActionBlock(task)}
  `;

  // NOTE: the `subject` arg is the HTML <title> — emailWrap escapes it.
  // The MIME subject header is built separately in job_executor (raw).
  return emailWrap('Due Today Reminder', `⏰ Task Due Today: ${task.title}`, body);
}

/**
 * Daily digest email — groups by Overdue / Due Today / Pending.
 * @param {object}   user
 * @param {object[]} overdue
 * @param {object[]} dueToday
 * @param {object[]} pending
 * @param {string}   dayName  e.g. "Monday"
 */
function buildDigestEmail(user, overdue, dueToday, pending, dayName) {
  const today = DateTime.now().setZone(firmTz()).toFormat('MMMM d, yyyy');
  const total = overdue.length + dueToday.length + pending.length;

  function taskRow(t, color) {
    let linkHtml = '';
    // An event-linked task (deadline reminders) names its event and opens it;
    // the digest query supplies event_id / event_title for those rows.
    const linkName = t.contact_name || t.case_number_full || t.case_number
      || (t.event_id != null ? (t.event_title || `Event #${t.event_id}`) : '');
    if (linkName) {
      let href = APP_URL();
      if (t.contact_name) href = shellLinks.contactLink(APP_URL(), t.contact_id);
      else if (t.case_number_full || t.case_number|| t.case_id) href = shellLinks.caseLink(APP_URL(), t.case_id);
      else if (t.event_id != null) href = shellLinks.eventLink(APP_URL(), t.event_id);
      linkHtml = `<a href="${htmlEscape(href)}" style="color:#4f46e5;text-decoration:none">${htmlEscape(linkName)}</a>`;
    }
    // One-click complete link (requires the digest query to SELECT t.task_action_token)
    const doneHtml = t.task_action_token
      ? `<a href="${PUBLIC_URL()}/t/${t.task_action_token}" title="Mark complete"
            style="color:#059669;text-decoration:underline;font-weight:600;font-size:12px;white-space:nowrap">mark&nbsp;done</a>`
      : '';
    // Machine-pushed notices get the same de-emphasis the task list gives
    // them (robot marker + humanized source) so a block of e-sign receipts
    // reads as notices, not as work. Emoji, not an icon font — email clients.
    const srcChip = t.task_source
      ? ` <span style="font-size:11px;color:#6b7280;white-space:nowrap">\u{1F916} ${htmlEscape(sourceLabel(t.task_source))}</span>`
      : '';
    return `<tr style="border-bottom:1px solid #f3f4f6">
      <td style="padding:8px 4px 8px 0;font-size:13px;color:#111827;font-weight:500;
                 max-width:280px">${htmlEscape(t.task_title)}${srcChip}</td>
      <td style="padding:8px 6px;font-size:12px;color:#6b7280;white-space:nowrap">
        ${fmtDateShort(t.task_due)}
      </td>
      <td style="padding:8px 0 8px 4px;font-size:12px;color:#6b7280">${linkHtml}</td>
      <td style="padding:8px 0 8px 6px;text-align:center;white-space:nowrap">${doneHtml}</td>
    </tr>`;
  }

  function section(label, color, emoji, tasks) {
    if (!tasks.length) return '';
    return `<div style="margin-bottom:24px">
      <p style="margin:0 0 8px;font-size:12px;font-weight:700;color:${color};
                letter-spacing:1.2px;text-transform:uppercase">${emoji} ${label} (${tasks.length})</p>
      <table width="100%" cellpadding="0" cellspacing="0"
             style="border-top:2px solid ${color}">
        <thead>
          <tr>
            <th style="padding:6px 4px 6px 0;font-size:11px;color:#9ca3af;font-weight:600;
                       text-align:left;border-bottom:1px solid #e5e7eb">Task</th>
            <th style="padding:6px 6px;font-size:11px;color:#9ca3af;font-weight:600;
                       text-align:left;border-bottom:1px solid #e5e7eb;white-space:nowrap">Due</th>
            <th style="padding:6px 0 6px 4px;font-size:11px;color:#9ca3af;font-weight:600;
                       text-align:left;border-bottom:1px solid #e5e7eb">Linked to</th>
            <th style="padding:6px 0 6px 6px;font-size:11px;color:#9ca3af;font-weight:600;
                       text-align:center;border-bottom:1px solid #e5e7eb;white-space:nowrap"></th>
          </tr>
        </thead>
        <tbody>
          ${tasks.map(t => taskRow(t, color)).join('')}
        </tbody>
      </table>
    </div>`;
  }

  const body = `
    <h2 style="margin:0 0 2px;font-size:22px;color:#111827">Good morning, ${htmlEscape(goesBy(user))}!</h2>
    <p style="margin:0 0 20px;font-size:14px;color:#6b7280">Here's your task summary for ${dayName}, ${today}.</p>

    <table cellpadding="0" cellspacing="0" width="100%"
           style="margin-bottom:20px;background:#f5f3ff;border-radius:8px">
      <tr>
        <td style="padding:14px 18px;font-size:13px;color:#374151;text-align:center">
          <strong style="color:#dc2626;font-size:16px">${overdue.length}</strong> overdue
          <span style="color:#d1d5db;padding:0 10px">·</span>
          <strong style="color:#d97706;font-size:16px">${dueToday.length}</strong> due today
          <span style="color:#d1d5db;padding:0 10px">·</span>
          <strong style="color:#4f46e5;font-size:16px">${pending.length}</strong> pending
        </td>
      </tr>
    </table>

    ${section('Overdue',   '#dc2626', '🔴', overdue)}
    ${section('Due Today', '#d97706', '🟡', dueToday)}
    ${section('Pending',   '#4f46e5', '⚪', pending)}

    <p style="margin:20px 0 0;font-size:13px;color:#9ca3af">
      The mark done link completes a task (one confirmation click).
      Log in to YisraCase to manage your tasks reminder preferences.
    </p>
  `;

  return emailWrap(`Task Summary — ${dayName}`, `Your Task Summary — ${today}`, body);
}


// ─────────────────────────────────────────────────────────────────────────────
// LOGGING
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Write a task event to the log table.
 * Links to what the task is linked to, except an email: a task's email link is
 * a stored message's id, a log row's is an ADDRESS (logService refuses anything
 * else), so that row has no link and names the task in its data only. Every
 * event comes through here: create, update, complete, delete, reopen, transfer,
 * and the one-click /t/ complete and delete.
 */
async function logTaskEvent(db, taskId, actingUserId, action, extra = {}) {
  const task = await getTask(db, taskId);
  if (!task) return;
  const link = task.link && task.link.type !== 'email' ? task.link : null;

  await logService.createLogEntry(db, {
    type:      'task',
    link_type: link?.type || null,
    link_id:   link?.id   || null,
    by:        actingUserId || 0,
    data:      { action, task_id: taskId, task_title: task.title, ...extra }
  });
}


// ─────────────────────────────────────────────────────────────────────────────
// SCHEDULING
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Schedule a one_time job to fire at 8 AM on the task's due date.
 * Stores the job ID back in tasks.task_due_job_id.
 * No-ops (returns null) if due date is today or past.
 */
async function scheduleDueReminder(db, taskId, dueDate) {
  if (!dueDate) return null;

  const dueDateStr  = String(dueDate).slice(0, 10);
  const reminderDt  = DateTime.fromISO(`${dueDateStr}T08:00:00`, { zone: firmTz() });
  const reminderUTC = reminderDt.toUTC().toJSDate();

  if (reminderUTC <= new Date()) return null; // already past

  const [result] = await db.query(
    `INSERT INTO scheduled_jobs
       (type, scheduled_time, status, name, data, max_attempts, backoff_seconds)
     VALUES ('one_time', ?, 'pending', ?, ?, 2, 120)`,
    [
      reminderUTC,
      `Task due reminder — task #${taskId}`,
      JSON.stringify({ type: 'task_due_reminder', task_id: taskId })
    ]
  );

  const jobId = result.insertId;
  await db.query('UPDATE tasks SET task_due_job_id = ? WHERE task_id = ?', [jobId, taskId]);
  return jobId;
}

/**
 * Schedule the start-date notification: 8 AM firm time on task_start.
 *
 * Mirrors scheduleDueReminder exactly, including the "already past" no-op —
 * back-dating a start date must not fire a reminder for a day that's gone.
 * Returns null when there's nothing to schedule.
 */
async function scheduleStartReminder(db, taskId, startDate) {
  if (!startDate) return null;

  const startDateStr = String(startDate).slice(0, 10);
  const reminderDt   = DateTime.fromISO(`${startDateStr}T08:00:00`, { zone: firmTz() });
  const reminderUTC  = reminderDt.toUTC().toJSDate();

  if (reminderUTC <= new Date()) return null; // already past

  const [result] = await db.query(
    `INSERT INTO scheduled_jobs
       (type, scheduled_time, status, name, data, max_attempts, backoff_seconds)
     VALUES ('one_time', ?, 'pending', ?, ?, 2, 120)`,
    [
      reminderUTC,
      `Task start reminder \u2014 task #${taskId}`,
      JSON.stringify({ type: 'task_start_reminder', task_id: taskId })
    ]
  );

  const jobId = result.insertId;
  await db.query('UPDATE tasks SET task_start_job_id = ? WHERE task_id = ?', [jobId, taskId]);
  return jobId;
}

/**
 * Cancel the pending start-reminder job for a task (audit-safe: marks cancelled).
 */
async function cancelStartReminder(db, taskId) {
  const [[task]] = await db.query(
    'SELECT task_start_job_id FROM tasks WHERE task_id = ?',
    [taskId]
  );
  if (!task?.task_start_job_id) return;

  await db.query(
    `UPDATE scheduled_jobs
     SET status = 'cancelled', updated_at = NOW()
     WHERE id = ? AND status = 'pending'`,
    [task.task_start_job_id]
  );
  await db.query('UPDATE tasks SET task_start_job_id = NULL WHERE task_id = ?', [taskId]);
}

/**
 * Cancel the pending due-reminder job for a task (audit-safe: marks cancelled, not deleted).
 */
async function cancelDueReminder(db, taskId) {
  const [[task]] = await db.query(
    'SELECT task_due_job_id FROM tasks WHERE task_id = ?',
    [taskId]
  );
  if (!task?.task_due_job_id) return;

  await db.query(
    `UPDATE scheduled_jobs
     SET status = 'cancelled', updated_at = NOW()
     WHERE id = ? AND status = 'pending'`,
    [task.task_due_job_id]
  );
  await db.query('UPDATE tasks SET task_due_job_id = NULL WHERE task_id = ?', [taskId]);
}


// ─────────────────────────────────────────────────────────────────────────────
// NOTIFICATIONS  (fire-and-forget — never throw)
// ─────────────────────────────────────────────────────────────────────────────

// 4LSG's automations address answers the implicit tenant only: another tenant
// with no email_automations gets null and emailService.sendEmail refuses the
// send (lib/tenantDefaults.js). Never throws — getFromEmail's contract.
function automationsDefault() {
  try { return require('../lib/tenantDefaults').implicitOnly('automations@4lsg.com', 'email_automations'); } catch { return null; }
}

async function getFromEmail(db) {
  try {
    const { getSetting } = settings();
    return await getSetting(db, 'email_automations') || automationsDefault();
  } catch { return automationsDefault(); }
}

async function getSmsFrom(db) {
  try {
    const { getSetting } = settings();
    return (
      await getSetting(db, 'sms_staff_from') ||
      await getSetting(db, 'sms_default_from') ||
      null
    );
  } catch { return null; }
}

/** Email (and optional SMS) to task_to when a task is assigned or transferred. */
async function notifyAssignment(db, task, verb = 'assigned') {
  try {
    const [[toUser]] = await db.query(
      'SELECT email, phone, allow_sms, task_email_mode FROM users WHERE user = ?',
      [task.to.id]
    );
    if (!toUser?.email) return;
    // users.task_email_mode 'digest' (lib/taskEmailMode): an automation's task
    // reaches this person in the daily summary only. A transfer is a person's
    // act and still notifies.
    if (verb === 'assigned' && taskEmailMode.digestOnly(toUser, task)) {
      console.log(`[TASK] #${task.id}: assignment email/text left out — user ${task.to.id} takes automated tasks in the digest`);
      return;
    }

    const from = await getFromEmail(db);
    const html = buildAssignmentEmail(task, verb);

    await emailSvc().sendEmail(db, {
      from,
      to:      toUser.email,
      subject: `New Task Assigned: ${task.title}`,
      sent_by: 0,
      html
    });

    if (toUser.allow_sms && toUser.phone) {
      const smsFrom = await getSmsFrom(db);
      if (smsFrom) {
        const url  = taskActionUrl(task);
        const tail = url ? ` Mark complete: ${url}` : ' Log in to YisraCase.';
        await smsSvc().sendSms(db, smsFrom, toUser.phone,
          `New task assigned to you: "${task.title}".${task.due ? ` Due ${fmtDate(task.due)}.` : ''}${tail}`,
          { sentBy: 0 }
        );
      }
    }
  } catch (err) {
    console.error('[TASK] notifyAssignment failed:', err.message);
  }
}

/**
 * Email to task_from when a task is completed (if task_notification = 1).
 * @param {string} [note] optional note left by the assignee — rendered in the email.
 */
async function notifyCompletion(db, task, completedByName, note) {
  try {
    const [[fromUser]] = await db.query(
      'SELECT email FROM users WHERE user = ?',
      [task.from.id]
    );
    if (!fromUser?.email) return;

    const from = await getFromEmail(db);
    const html = buildCompletionEmail(task, completedByName, note);

    await emailSvc().sendEmail(db, {
      from,
      to:      fromUser.email,
      subject: `Task Completed: ${task.title}`,
      sent_by: 0,
      html
    });
  } catch (err) {
    console.error('[TASK] notifyCompletion failed:', err.message);
  }
}


// ─────────────────────────────────────────────────────────────────────────────
// LIST
// ─────────────────────────────────────────────────────────────────────────────

/**
 * List tasks with filters.
 * status='Incomplete' means Pending + Due Today + Overdue.
 *
 * source filter (additive, optional):
 *   absent / 'all' → no filter
 *   'human'        → task_source IS NULL      (human-created work)
 *   'machine'      → task_source IS NOT NULL  (machine-pushed notices)
 *   anything else  → exact match on task_source (e.g. 'esign')
 *
 * defer filter (additive, optional) — task_start is a "not actionable before"
 * date; NULL means active now:
 *   absent / 'all' → no filter
 *   'active'       → task_start IS NULL OR task_start <= today (firm tz)
 *   'scheduled'    → task_start > today  (deferred, not yet in play)
 *
 * sort_by (optional) — absent / 'priority' / anything unlisted → the default
 * order (overdue first, see ORDER below). A column in sort_dir's direction:
 *   'status'  → the pill tasks.html shows (displayStatus): Overdue, Due Today,
 *               Pending, No due date, Scheduled, Completed, Deleted
 *   'due'     → task_due (undated last both ways)
 *   'title' | 'to' | 'by' | 'link' → text (blanks last both ways), then by due
 *   'created' → task_date
 * Every order ends on task_id, so a page boundary never repeats or skips a row.
 */
async function listTasks(db, {
  query       = '',
  status      = 'Incomplete',
  assigned_to = null,
  assigned_by = null,
  link_type   = null,
  link_id     = null,
  source      = null,
  defer       = null,
  session_key_id = null,   // D3: only this key's tasks (names task_session_key_id — key routes only)
  mcp_user_id = null,      // P1d: only tasks made through this person's AI connections (names task_mcp_grant_id — the connection's tools only)
  sort_by     = null,
  sort_dir    = 'ASC',
  limit       = 100,
  offset      = 0
} = {}) {
  const where  = [];
  const params = [];

  // Firm-tz calendar date — the boundary for "has this task started yet".
  // Used by the defer filter AND the ordering clause below, so it is computed
  // once whether or not the caller passed a defer filter.
  const todayFirm = DateTime.now().setZone(firmTz()).toISODate();

  if (status === 'Incomplete') {
    where.push(`t.task_status IN ('Pending', 'Due Today', 'Overdue')`);
  } else if (status && status !== 'All') {
    where.push('t.task_status = ?');
    params.push(status);
  }

  if (source && source !== 'all') {
    if      (source === 'human')   where.push('t.task_source IS NULL');
    else if (source === 'machine') where.push('t.task_source IS NOT NULL');
    else { where.push('t.task_source = ?'); params.push(source); }
  }

  if (defer === 'active') {
    where.push('(t.task_start IS NULL OR t.task_start <= ?)');
    params.push(todayFirm);
  } else if (defer === 'scheduled') {
    where.push('t.task_start > ?');
    params.push(todayFirm);
  }

  if (query) {
    // A bare number also matches the task ID (typing "1146" finds task 1146).
    const idMatch = /^\d+$/.test(query.trim());
    where.push(`(
      t.task_title LIKE ? OR t.task_desc LIKE ?
      OR co.contact_name LIKE ?
      OR ca.case_number LIKE ? OR ca.case_number_full LIKE ?
      OR ev.event_title LIKE ?
      ${idMatch ? 'OR t.task_id = ?' : ''}
    )`);
    const q = `%${escapeLike(query)}%`;
    params.push(q, q, q, q, q, q);
    if (idMatch) params.push(Number(query.trim()));
  }

  if (session_key_id != null) { where.push('t.task_session_key_id = ?'); params.push(session_key_id); }
  if (mcp_user_id != null) { where.push(`t.${MCP_GRANT_OF_USER}`); params.push(mcp_user_id); }

  if (assigned_to) { where.push('t.task_to = ?');   params.push(assigned_to); }
  if (assigned_by) { where.push('t.task_from = ?');  params.push(assigned_by); }

  if (link_type === 'case' && link_id) {
    // A case's tasks are its own PLUS the tasks linked to one of its calendar
    // events (deadline reminders: task_link_type='event'). An event belongs
    // to the case by direct link, or by docket — the same equality
    // eventService's RESOLVED_CASE_SUBQUERY uses, so a docket-anchored event
    // joins the case as soon as the case carries that docket. The blank guard
    // keeps an unlinked event from matching a case with no docket yet.
    where.push(`(
      (t.task_link_type = ? AND t.task_link_id = ?)
      OR (t.task_link_type IS NULL AND t.task_link = ?)
      OR (t.task_link_type = 'event' AND EXISTS (
            SELECT 1 FROM events sev
             WHERE sev.event_id = CAST(t.task_link_id AS UNSIGNED)
               AND (
                 (sev.event_link_type = 'case' AND sev.event_link_id = ?)
                 OR (sev.event_link_type = 'case_number' AND sev.event_link_id <> '' AND EXISTS (
                       SELECT 1 FROM cases sc
                        WHERE sc.case_id = ?
                          AND (sc.case_number = sev.event_link_id OR sc.case_number_full = sev.event_link_id)))
               )))
    )`);
    params.push(link_type, String(link_id), String(link_id), String(link_id), String(link_id));
  } else if (link_type && link_id) {
    where.push(`(
      (t.task_link_type = ? AND t.task_link_id = ?)
      OR (t.task_link_type IS NULL AND t.task_link = ?)
    )`);
    params.push(link_type, String(link_id), String(link_id));
  }

  const whereSQL = where.length ? 'WHERE ' + where.join(' AND ') : '';

  // ORDER. Whitelisted — no user input is interpolated. The default is the
  // work queue: status group, then deferred work (task_start in the future,
  // not in play yet) sinks below everything actionable within its group,
  // then dated work soonest first, undated (mostly machine notices) below it.
  const dir = String(sort_dir).toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
  const BY_DUE = 't.task_due IS NULL, t.task_due ASC, t.task_id DESC';
  const TASK_SORTS = {
    title: 't.task_title', to: 'ut.user_name', by: 'uf.user_name',
    link:  "COALESCE(co.contact_name, NULLIF(ca.case_number_full, ''), ca.case_number, ev.event_title)",
  };
  const orderParams = [];
  let orderSQL;
  if (sort_by === 'status') {
    // Mirrors tasks.html displayStatus(), so the column sorts by what it shows.
    orderSQL = `ORDER BY CASE
        WHEN t.task_status = 'Completed' THEN 6
        WHEN t.task_status = 'Deleted'   THEN 7
        WHEN t.task_start IS NOT NULL AND t.task_start > ? THEN 5
        WHEN t.task_due IS NULL  THEN 4
        WHEN t.task_due < ?      THEN 1
        WHEN t.task_due = ?      THEN 2
        ELSE 3 END ${dir}, ${BY_DUE}`;
    orderParams.push(todayFirm, todayFirm, todayFirm);
  } else if (sort_by === 'due') {
    orderSQL = `ORDER BY t.task_due IS NULL, t.task_due ${dir}, t.task_id ${dir}`;
  } else if (sort_by === 'created') {
    orderSQL = `ORDER BY t.task_date ${dir}, t.task_id ${dir}`;
  } else if (TASK_SORTS[sort_by]) {
    const col = TASK_SORTS[sort_by];
    orderSQL = `ORDER BY ${col} IS NULL OR ${col} = '', ${col} ${dir}, ${BY_DUE}`;
  } else {
    orderSQL = `ORDER BY
       FIELD(t.task_status, 'Overdue','Due Today','Pending','Completed','Deleted'),
       (t.task_start IS NOT NULL AND t.task_start > ?),
       t.task_due IS NULL,      -- MySQL sorts NULL first in ASC; push undated
       t.task_due ASC,          -- (mostly machine notices) BELOW dated work
       t.task_date DESC,
       t.task_id DESC`;
    orderParams.push(todayFirm);
  }

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total
     FROM tasks t
     LEFT JOIN contacts co ON (t.task_link_type = 'contact' AND t.task_link_id = co.contact_id)
     LEFT JOIN cases    ca ON (t.task_link_type = 'case'    AND t.task_link_id = ca.case_id)
     LEFT JOIN events   ev ON (t.task_link_type = 'event'   AND ev.event_id = CAST(t.task_link_id AS UNSIGNED))
     ${whereSQL}`,
    params
  );

  const [rows] = await db.query(
    `SELECT
       t.*,
       uf.user AS from_id, uf.user_name AS from_name,
       ut.user AS to_id,   ut.user_name AS to_name,
       co.contact_id, co.contact_name,
       ca.case_id, ca.case_number, ca.case_number_full,
       mm.subject AS mail_subject,
       ev.event_title
     FROM tasks t
     LEFT JOIN users    uf ON t.task_from = uf.user
     LEFT JOIN users    ut ON t.task_to   = ut.user
     LEFT JOIN contacts co ON (t.task_link_type = 'contact' AND t.task_link_id = co.contact_id)
     LEFT JOIN cases    ca ON (t.task_link_type = 'case'    AND t.task_link_id = ca.case_id)
     LEFT JOIN events   ev ON (t.task_link_type = 'event'   AND ev.event_id = CAST(t.task_link_id AS UNSIGNED))
     LEFT JOIN mail_messages mm ON (t.task_link_type = 'email' AND mm.id = CAST(t.task_link_id AS UNSIGNED))
     ${whereSQL}
     ${orderSQL}
     LIMIT ? OFFSET ?`,
    [...params, ...orderParams, Number(limit), Number(offset)]
  );

  const data = rows.map(r => shapeRow(r));
  return { data, total };
}

/**
 * What task_link_id may name (tasks.task_link_type's enum). App-validated on
 * create: sql_mode is relaxed, so an unknown value would be stored as '' with
 * a warning instead of failing. 'email' = mail_messages.id (comms-polish-2
 * C2, migration 2026-11-16_tasks_link_type_email.sql).
 */
const TASK_LINK_TYPES = new Set(['contact', 'case', 'appt', 'bill', 'event', 'email']);

/**
 * The task_status values of a task still to do (the rest — Completed, Canceled,
 * Deleted — are finished). The one list for a caller outside this module that
 * asks "is that task still open?" (Follow-ups F4b's Flagged chip,
 * services/followupListService.js); tests/followupFlag.test.js pins it against
 * the tasks.task_status enum in ref/database.sql.
 */
const OPEN_TASK_STATUSES = Object.freeze(['Pending', 'Due Today', 'Overdue']);

function shapeRow(r) {
  let link = null;
  if      (r.task_link_type === 'contact' || (!r.task_link_type && r.contact_id))
    link = { type: 'contact', id: r.contact_id, title: r.contact_name };
  else if (r.task_link_type === 'case'    || (!r.task_link_type && r.case_id))
    link = { type: 'case', id: r.case_id, title: r.case_number_full || r.case_number || r.case_id };
  else if (r.task_link_type === 'appt')
    link = { type: 'appt', id: r.task_link_id, title: `Appt #${r.task_link_id}` };
  else if (r.task_link_type === 'bill')
    link = { type: 'bill', id: r.task_link_id, title: `Bill #${r.task_link_id}` };
  else if (r.task_link_type === 'event')
    // the event's own title; a deleted / unknown event keeps its id
    link = { type: 'event', id: r.task_link_id, title: r.event_title ? String(r.event_title) : `Event #${r.task_link_id}` };
  else if (r.task_link_type === 'email')   // the message's subject; a pruned / unknown message keeps its id
    link = { type: 'email', id: r.task_link_id, title: r.mail_subject != null ? (String(r.mail_subject) || '(no subject)') : `Email #${r.task_link_id}` };

  return {
    id:      r.task_id,
    status:  r.task_status,
    title:   r.task_title,
    desc:    r.task_desc,
    due:     r.task_due,
    start:   r.task_start,
    created: r.task_date,
    notify:  !!r.task_notification,
    from:    { id: r.from_id, name: r.from_name },
    to:      { id: r.to_id,   name: r.to_name   },
    link,
    action_token: r.task_action_token || null,
    source:       r.task_source || null
  };
}


// ─────────────────────────────────────────────────────────────────────────────
// GET ONE
// ─────────────────────────────────────────────────────────────────────────────

async function getTask(db, taskId) {
  const [[r]] = await db.query(
    `SELECT
       t.*,
       uf.user AS from_id, uf.user_name AS from_name,
       ut.user AS to_id,   ut.user_name AS to_name,
       co.contact_id, co.contact_name,
       ca.case_id, ca.case_number, ca.case_number_full,
       mm.subject AS mail_subject,
       ev.event_title
     FROM tasks t
     LEFT JOIN users    uf ON t.task_from = uf.user
     LEFT JOIN users    ut ON t.task_to   = ut.user
     LEFT JOIN mail_messages mm ON (t.task_link_type = 'email' AND mm.id = CAST(t.task_link_id AS UNSIGNED))
     LEFT JOIN events   ev ON (t.task_link_type = 'event'   AND ev.event_id = CAST(t.task_link_id AS UNSIGNED))
     LEFT JOIN contacts co ON (
       (t.task_link_type = 'contact' AND t.task_link_id = co.contact_id)
       OR (t.task_link_type IS NULL AND t.task_link = co.contact_id)
     )
     LEFT JOIN cases    ca ON (
       (t.task_link_type = 'case' AND t.task_link_id = ca.case_id)
       OR (t.task_link_type IS NULL AND t.task_link != '' AND (
         t.task_link = ca.case_number OR t.task_link = ca.case_number_full OR t.task_link = ca.case_id
       ))
     )
     WHERE t.task_id = ? LIMIT 1`,
    [taskId]
  );
  return r ? shapeRow(r) : null;
}


// ─────────────────────────────────────────────────────────────────────────────
// HISTORY (E1)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Audit trail for one task, oldest first.
 *
 * Every logTaskEvent write carries log_data.task_id, so this is the only way
 * to see history for tasks with no contact/case link (44 of 116 rows live).
 * Query plan: idx_log_type narrows log_type='task' to ~100 rows (of ~64k),
 * then the JSON filter runs on that slice — verified via EXPLAIN (ref/const).
 * log_data is a TEXT column holding JSON; rows that fail to parse are
 * surfaced raw rather than dropped (audit trail must not silently thin out).
 *
 * @returns {Promise<Array<{id, date, by:{id,name}, action, note, data}>>}
 */
async function getTaskHistory(db, taskId) {
  const [rows] = await db.query(
    `SELECT l.log_id, l.log_date, l.log_by, u.user_name AS by_name, l.log_data
     FROM log l
     LEFT JOIN users u ON l.log_by = u.user
     WHERE l.log_type = 'task'
       AND JSON_UNQUOTE(JSON_EXTRACT(l.log_data, '$.task_id')) = ?
     ORDER BY l.log_date ASC, l.log_id ASC`,
    [String(taskId)]
  );

  return rows.map(r => {
    let data = {};
    try { data = JSON.parse(r.log_data) || {}; } catch { data = { raw: r.log_data }; }
    const { action = null, note = null, task_id, task_title, ...rest } = data;
    return {
      id:     r.log_id,
      date:   r.log_date,
      by:     { id: r.log_by, name: r.by_name || (r.log_by === 0 ? 'Automation' : null) },
      action,
      note,
      data:   rest   // via, previous_status, changed[], transfer names, …
    };
  });
}


// ─────────────────────────────────────────────────────────────────────────────
// CREATE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Create a task.
 *
 * @param {object}  db
 * @param {object}  opts
 * @param {number}  [opts.from]                  assigner user id; null → self-assign to `to`
 * @param {number}   opts.to                     assignee user id (required)
 * @param {string}   opts.title                  ≤100 chars (throws above)
 * @param {string}  [opts.desc='']               ≤1000 chars (throws above)
 * @param {string}  [opts.start=null]
 * @param {string}  [opts.due=null]              schedules an 8 AM reminder on that date
 * @param {boolean} [opts.notify=false]          notify the ASSIGNER on completion
 * @param {string}  [opts.link_type=null]        'contact'|'case'|'appt'|'bill'|'event'
 * @param {string}  [opts.link_id=null]
 * @param {string}  [opts.source=null]           tasks.task_source — free-text, ≤50 chars.
 *                                               NULL = human-created work. Non-NULL = a
 *                                               machine-pushed notice ('court_review', …).
 *                                               IMMUTABLE: not in updateTask's ALLOWED set.
 * @param {boolean} [opts.send_assignment_email=true]
 *                                               false → suppress the canned assignment email
 *                                               so the caller can send its own containing
 *                                               action_url. Does NOT suppress the due-date
 *                                               reminder — omit `due` for that.
 * @param {boolean} [opts.schedule_reminders=true]
 *                                               false → schedule neither the due nor the start
 *                                               reminder; the caller schedules them itself
 *                                               (scheduleDueReminder) after its own commit.
 * @param {number}  [opts.session_key_id=null]   D3: the owning session key
 *                                               (tasks.task_session_key_id). The INSERT names
 *                                               the column ONLY when this is given.
 * @param {number}  [opts.mcp_grant_id=null]     P1d: the AI connection it was made through
 *                                               (tasks.task_mcp_grant_id). The INSERT names
 *                                               the column ONLY when this is given.
 * @param {object}  [opts.log_extra=null]        merged into the 'created' log row's data.
 * @param {number}  [opts.actor=null]            the user who is acting, where the caller knows one
 *                                               (the signed-in user, a key's or a connection's user).
 *                                               Only use: a hidden AI user may be the sender of a
 *                                               task it makes itself. Absent = nobody is acting,
 *                                               and a hidden AI user as sender is refused.
 *
 * @param {object}  [internal=null]              NOT part of opts, so that no caller that builds
 *                                               opts from a request, a step's settings or a
 *                                               spread can set it. { eventReminder: true } is
 *                                               passed by eventService.spawnReminderTask and by
 *                                               nobody else: the task is an event's reminder
 *                                               (alertHiddenAiRefusal). Anything but that exact
 *                                               value is ignored. { origin: { type, id } } is
 *                                               passed by POST /api/tasks: the message the task
 *                                               was made from, already checked by
 *                                               taskOriginService.resolveOrigin.
 *
 * @returns {Promise<{task_id:number, action_token:string, action_url:string}>}
 *
 * Length guards THROW rather than truncate: session sql_mode lacks
 * STRICT_TRANS_TABLES, so an overlong write would land silently truncated.
 * (Enabling strict mode is not an option — /api/intake/case relies on implicit
 * defaults for ~41 NOT-NULL columns.)
 */
async function createTask(db, {
  from,
  to,
  title,
  desc      = '',
  start     = null,
  due       = null,
  notify    = false,
  link_type = null,
  link_id   = null,
  source                = null,
  send_assignment_email = true,
  schedule_reminders    = true,
  session_key_id        = null,
  mcp_grant_id          = null,
  log_extra             = null,
  actor                 = null
}, internal = null) {
  // These five are the CALLER's input, not a server fault: each carries
  // status 400 so POST /api/tasks answers 400. Answered as a 500 they raised
  // a route_500 alert (system_alerts 2201, 2026-11-10: a 1,010-char desc).
  // Messages are unchanged — other callers match on them.
  const badInput = (message) => Object.assign(new Error(message), { status: 400 });
  if (!title) throw badInput('createTask requires title');
  if (!to)    throw badInput('createTask requires to');
  // tasks.task_to is an INT and sql_mode is not strict: anything that is not a
  // user id would insert as 0 (the automations user) WITHOUT an error — e.g. a
  // placeholder left unresolved ("{{setting.x.id}}", which a sequence step's
  // soft resolver leaves in place) or "5, 6" from a list setting.
  // Only the exact value from the caller's own code (the `internal` param).
  const eventReminder = !!internal && typeof internal === 'object' && internal.eventReminder === true;

  // Read ONCE into an integer (taskUserId), and that integer is what the
  // INSERT binds: the id judged below is the id stored.
  const toId = taskUserId(to);
  if (toId === null || toId <= 0) {
    throw badInput(`createTask: to must be a user id (got ${JSON.stringify(String(to)).slice(0, 60)})`);
  }
  // TEXT only: `['email']` is not === 'email' to the route's mailbox check, yet stringifies to it here and in SQL.
  if (link_type != null && link_type !== '' && (typeof link_type !== 'string' || !TASK_LINK_TYPES.has(link_type))) {
    throw badInput(`createTask: link_type must be one of ${[...TASK_LINK_TYPES].join(', ')}`);
  }

  // sql_mode is NOT strict → an overlong value truncates SILENTLY. Throw instead.
  if (String(title).length  > 100)  throw badInput('createTask: title exceeds 100 chars');
  if (String(desc).length   > 1000) throw badInput('createTask: desc exceeds 1000 chars');
  if (source && String(source).length > 50) throw badInput('createTask: source exceeds 50 chars');

  // null/undefined `from` → self-assign to the recipient; a legitimate 0
  // (the automations user) is preserved, NOT coerced to `to`. '' is the
  // automations user too: that is what the engine always stored for it.
  // Anything else is a user id (taskUserId) or is refused, never guessed at.
  const fromId = (from == null) ? toId : (from === '' ? 0 : taskUserId(from));
  if (fromId === null) {
    throw badInput(`createTask: from must be a user id (got ${JSON.stringify(String(from)).slice(0, 60)})`);
  }

  // A hidden AI user is named on no task, whoever asks (hiddenAiAmong below).
  // As SENDER it is refused when someone else names it: a hidden AI user that
  // is itself the actor makes a task under its own name.
  const hidden = await hiddenAiAmong(db, [toId, fromId]);
  if (hidden.has(toId)) {
    await alertHiddenAiRefusal(db, { role: 'holder', userId: toId, actor, source, link_type, link_id, eventReminder });
    throw badInput(NO_TASKS_FOR);
  }
  if (hidden.has(fromId) && fromId !== actingId(actor)) {
    await alertHiddenAiRefusal(db, { role: 'sender', userId: fromId, actor, source, link_type, link_id, eventReminder });
    throw badInput(NO_TASKS_FROM);
  }

  // Hoisted (was minted inline in the param array and discarded) so the caller
  // can be handed the token / URL back.
  const actionToken = newActionToken();

  // C2: status computed at write. A task created with a past due date lands
  // Overdue immediately instead of masquerading as Pending until the next
  // 13:00-UTC digest sweep. Undated tasks (all machine notices) still land
  // 'Pending' — computeStatus(null) === 'Pending' — so notice dedupe
  // (esignAlertService et al., all IN-set consumers) is unaffected.
  const initialStatus = computeStatus(due);

  // D3: the owning key's column rides only when there is one — so every other
  // caller's INSERT is byte-identical to before and survives a schema without it.
  const keyed = session_key_id != null;
  // P1d: the same for an AI connection's column. Its id must be a real grant id: sql_mode is not strict, so
  // anything else would be stored as 0 or NULL without an error — a task nobody owns, or the wrong owner.
  const granted = mcp_grant_id != null;
  if (granted && !(Number.isSafeInteger(mcp_grant_id) && mcp_grant_id > 0)) throw new TypeError('createTask: mcp_grant_id must be a grant id');
  // T1: the same for the message it was made from.
  const origin = (internal && typeof internal === 'object' && internal.origin) || null;
  if (origin && !(['email', 'phone'].includes(origin.type) && Number.isSafeInteger(origin.id) && origin.id > 0)) throw new TypeError('createTask: origin must be { type, id }');
  const [result] = await db.query(
    `INSERT INTO tasks
       (task_from, task_to, task_title, task_desc, task_start, task_due,
        task_notification, task_source, task_status, task_date, task_last_update,
        task_link, task_link_type, task_link_id, task_action_token${keyed ? ', task_session_key_id' : ''}${granted ? ', task_mcp_grant_id' : ''}${origin ? ', task_origin_type, task_origin_id' : ''})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), ?, ?, ?, ?${keyed ? ', ?' : ''}${granted ? ', ?' : ''}${origin ? ', ?, ?' : ''})`,
    [
      fromId, toId, title, desc,
      start || null, due || null,
      notify ? 1 : 0,
      source || null,
      initialStatus,
      link_id != null ? String(link_id) : '',  // task_link — legacy
      link_type,
      link_id != null ? String(link_id) : null,
      actionToken,
      ...(keyed ? [session_key_id] : []),
      ...(granted ? [mcp_grant_id] : []),
      ...(origin ? [origin.type, origin.id] : [])
    ]
  );

  const taskId = result.insertId;

  // Log creation
  await logTaskEvent(db, taskId, fromId, 'created', { assigned_to: toId, ...(log_extra || {}) });

  // Non-blocking: notify assignee + schedule due reminder
  setImmediate(async () => {
    try {
      const task = await getTask(db, taskId);
      if (!task) return;
      if (send_assignment_email) await notifyAssignment(db, task);
      // Intentionally NOT gated on send_assignment_email — the reminders are a
      // separate channel. A caller that wants neither email omits `due`/`start`;
      // a caller in its own transaction passes schedule_reminders:false and
      // schedules after its commit.
      if (schedule_reminders && due) await scheduleDueReminder(db, taskId, due);
      // Start reminder: the "now it's live" nudge for a deferred task. Skipped
      // when start === due, so a same-day task doesn't fire twice.
      if (schedule_reminders && start && String(start).slice(0, 10) !== String(due || '').slice(0, 10)) {
        await scheduleStartReminder(db, taskId, start);
      }
    } catch (err) {
      console.error(`[TASK] Post-create side effects failed for task #${taskId}:`, err.message);
    }
  });

  return {
    task_id:      taskId,
    action_token: actionToken,
    action_url:   taskActionUrl({ action_token: actionToken })
  };
}


// ─────────────────────────────────────────────────────────────────────────────
// UPDATE (generic field patch)
// ─────────────────────────────────────────────────────────────────────────────

async function updateTask(db, taskId, fields, actingUserId = 0, logExtra = {}) {
  if (!fields || !Object.keys(fields).length) {
    throw new Error('updateTask requires at least one field');
  }

  // Throwing allowlist. `task_source` and `task_action_token` are deliberately
  // ABSENT: source is IMMUTABLE after creation (it records which system pushed
  // the notice), and the token is minted once by createTask.
  const ALLOWED = new Set([
    'task_status', 'task_to', 'task_from', 'task_title', 'task_desc',
    'task_start', 'task_due', 'task_notification',
    'task_link', 'task_link_type', 'task_link_id'
  ]);

  const blocked = Object.keys(fields).filter(k => !ALLOWED.has(k));
  if (blocked.length) throw new Error(`updateTask: blocked fields: ${blocked.join(', ')}`);
  // the link type's vocabulary, on update as on create (relaxed sql_mode would store '' for an unknown value)
  if (fields.task_link_type != null && fields.task_link_type !== '' && (typeof fields.task_link_type !== 'string' || !TASK_LINK_TYPES.has(fields.task_link_type))) {
    throw Object.assign(new Error(`updateTask: task_link_type must be one of ${[...TASK_LINK_TYPES].join(', ')}`), { status: 400 });
  }

  // Blank date -> NULL before binding: task_start / task_due are DATE columns
  // and non-strict sql_mode would turn '' into '0000-00-00'. task_id 1039
  // already had both. See lib/blankDateToNull.js.
  const safeFields = blankDatesToNull('tasks', fields);

  // Who a task is for and from: a user id and nothing else (taskUserId), and
  // never a hidden AI user. The integer read here replaces the value, so it
  // is what the UPDATE binds.
  const people = ['task_to', 'task_from'].filter((k) => k in safeFields);
  for (const k of people) {
    const id = taskUserId(safeFields[k]);
    if (id === null) throw Object.assign(new Error(`updateTask: ${k} must be a user id`), { status: 400 });
    safeFields[k] = id;
  }
  if (people.length) {
    const hidden = await hiddenAiAmong(db, people.map((k) => safeFields[k]));
    if ('task_to' in safeFields && hidden.has(safeFields.task_to)) throw Object.assign(new Error(NO_TASKS_FOR), { status: 400 });
    // the sender: refused when someone else names it, not when it is the acting user itself
    const fromId = 'task_from' in safeFields ? safeFields.task_from : null;
    if (hidden.has(fromId) && fromId !== actingId(actingUserId)) throw Object.assign(new Error(NO_TASKS_FROM), { status: 400 });
  }

  // C2: when the due date changes on an OPEN task, recompute the status so
  // the row doesn't sit mislabelled until the next 13:00-UTC digest sweep.
  // Guards, in order of importance:
  //   · terminal statuses are untouchable — editing a due date must NEVER
  //     resurrect a Completed/Deleted task (read current status first);
  //   · an explicitly-passed task_status always wins (no silent override).
  if ('task_due' in safeFields && !('task_status' in safeFields)) {
    const [[cur]] = await db.query(
      'SELECT task_status FROM tasks WHERE task_id = ?', [taskId]
    );
    if (!cur) throw new Error(`Task ${taskId} not found`);
    if (['Pending', 'Due Today', 'Overdue'].includes(cur.task_status)) {
      safeFields.task_status = computeStatus(safeFields.task_due);
    }
  }

  const keys      = Object.keys(safeFields);
  const setClauses = keys.map(k => `\`${k}\` = ?`).join(', ');
  const values    = [...keys.map(k => safeFields[k]), taskId];

  const [res] = await db.query(
    `UPDATE tasks SET ${setClauses}, task_last_update = NOW() WHERE task_id = ?`,
    values
  );
  if (res.affectedRows === 0) throw new Error(`Task ${taskId} not found`);

  // If due date changed, cancel old reminder and schedule new one
  if ('task_due' in fields) {
    await cancelDueReminder(db, taskId);
    if (fields.task_due) {
      await scheduleDueReminder(db, taskId, fields.task_due).catch(() => {});
    }
  }

  // Same for the start date. Reads the effective due date (the patch's, or
  // the stored one) so the start===due suppression stays correct when only
  // one of the two moves.
  if ('task_start' in safeFields) {
    await cancelStartReminder(db, taskId);
    if (safeFields.task_start) {
      const [[row]] = await db.query('SELECT task_due FROM tasks WHERE task_id = ?', [taskId]);
      const effDue = String(row?.task_due ? new Date(row.task_due).toISOString() : '').slice(0, 10);
      if (String(safeFields.task_start).slice(0, 10) !== effDue) {
        await scheduleStartReminder(db, taskId, safeFields.task_start).catch(() => {});
      }
    }
  }

  await logTaskEvent(db, taskId, actingUserId, 'updated', { changed: keys, ...(logExtra || {}) });

  return getTask(db, taskId);
}


// ─────────────────────────────────────────────────────────────────────────────
// STATUS TRANSITIONS
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Mark a task Completed.
 *
 * @param {object} db
 * @param {number} taskId
 * @param {number} [actingUserId=0]
 * @param {object} [logExtra={}]  merged into the 'completed' log row's data.
 *                                Conventional keys: `via` ('app'|'email_link'),
 *                                `note` (optional free text from the actor —
 *                                also rendered in the completion email).
 */
async function completeTask(db, taskId, actingUserId = 0, logExtra = {}) {
  const extra = logExtra || {};

  const task = await getTask(db, taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  if (task.status === 'Completed') throw new Error('Task is already completed');
  if (task.status === 'Deleted')   throw new Error('Cannot complete a deleted task');

  await db.query(
    `UPDATE tasks SET task_status = 'Completed', task_last_update = NOW() WHERE task_id = ?`,
    [taskId]
  );

  await logTaskEvent(db, taskId, actingUserId, 'completed', extra);
  await cancelDueReminder(db, taskId);
  await cancelStartReminder(db, taskId);

  // Notify assigner if task_notification = 1 and assigner ≠ completor
  if (task.notify) {
    const [[actor]] = await db.query('SELECT user_name FROM users WHERE user = ?', [actingUserId]);
    const byName = actor?.user_name || 'A team member';
    notifyCompletion(db, task, byName, extra.note).catch(() => {});
  }

  return getTask(db, taskId);
}

/**
 * Soft-delete a task (status → Deleted). Reversible via reopenTask.
 *
 * This is also the "cancel" verb the public /t/:token/cancel page calls:
 * completed = acted, deleted = dismissed. That pair is the acted-vs-dismissed
 * signal, so no new status value is introduced for cancellation.
 *
 * @param {object} db
 * @param {number} taskId
 * @param {number} [actingUserId=0]
 * @param {object} [logExtra={}]  merged into the 'deleted' log row's data
 *                                ALONGSIDE previous_status. Conventional keys:
 *                                `via` ('app'|'email_link'), `note`.
 *                                Callers passing nothing get the historical
 *                                payload — exactly { previous_status }.
 */
async function deleteTask(db, taskId, actingUserId = 0, logExtra = {}) {
  const extra = logExtra || {};

  const task = await getTask(db, taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  if (task.status === 'Deleted') throw new Error('Task is already deleted');

  await db.query(
    `UPDATE tasks SET task_status = 'Deleted', task_last_update = NOW() WHERE task_id = ?`,
    [taskId]
  );

  await logTaskEvent(db, taskId, actingUserId, 'deleted', { previous_status: task.status, ...extra });
  await cancelDueReminder(db, taskId);
  await cancelStartReminder(db, taskId);

  return getTask(db, taskId);
}

async function reopenTask(db, taskId, actingUserId = 0, logExtra = {}) {
  const task = await getTask(db, taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);

  if (!['Completed', 'Deleted'].includes(task.status)) {
    throw new Error(`Task is already active (${task.status})`);
  }

  const newStatus = computeStatus(task.due);

  await db.query(
    `UPDATE tasks SET task_status = ?, task_last_update = NOW() WHERE task_id = ?`,
    [newStatus, taskId]
  );

  await logTaskEvent(db, taskId, actingUserId, 'reopened', { previous_status: task.status, new_status: newStatus, ...(logExtra || {}) });

  // Re-schedule the due reminder. No date guard here: scheduleDueReminder
  // already no-ops when the 8 AM firm-time instant is past, and the guard
  // this replaced compared UTC calendar days (wrong from a Detroit evening).
  if (task.due) {
    await scheduleDueReminder(db, taskId, task.due).catch(() => {});
  }
  if (task.start && String(task.start).slice(0, 10) !== String(task.due || '').slice(0, 10)) {
    await scheduleStartReminder(db, taskId, task.start).catch(() => {});
  }

  return getTask(db, taskId);
}

/**
 * Reassign a task to a different user.
 * @param {object} db
 * @param {number} taskId
 * @param {number} newUserId
 * @param {number} actingUserId
 * @param {object} [logExtra={}]  merged into the 'transferred' log row's data
 */
async function transferTask(db, taskId, newUserId, actingUserId = 0, logExtra = {}) {
  const task = await getTask(db, taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  if (['Completed', 'Deleted'].includes(task.status)) {
    throw new Error(`Cannot transfer a ${task.status} task`);
  }

  // a user id and nothing else (taskUserId): `{user: 20}` was written as user 0
  const toId = taskUserId(newUserId);
  if (toId === null) throw Object.assign(new Error('transferTask: to must be a user id'), { status: 400 });

  const [[newUser]] = await db.query(
    'SELECT user, user_name, email, user_type, ai_as_staff FROM users WHERE user = ?',
    [toId]
  );
  if (!newUser) throw new Error(`User ${newUserId} not found`);
  if (require('../lib/userKind').isHiddenAi(newUser)) throw Object.assign(new Error(NO_TASKS_FOR), { status: 400 });   // lazy require (convention)

  const prevTo   = task.to.id;
  const prevName = task.to.name;

  await db.query(
    'UPDATE tasks SET task_to = ?, task_last_update = NOW() WHERE task_id = ?',
    [toId, taskId]
  );

  await logTaskEvent(db, taskId, actingUserId, 'transferred', {
    from_user_id:   prevTo,
    from_user_name: prevName,
    to_user_id:     toId,
    to_user_name:   newUser.user_name,
    ...(logExtra || {})
  });

  // Notify new assignee (non-blocking)
  setImmediate(async () => {
    try {
      const updated = await getTask(db, taskId);
      await notifyAssignment(db, updated, 'transferred to you');
    } catch (err) {
      console.error(`[TASK] Transfer notification failed for task #${taskId}:`, err.message);
    }
  });

  return getTask(db, taskId);
}


// ─────────────────────────────────────────────────────────────────────────────
// SESSION-KEY TASKS (D3) — ownership, assignee, rate count
// ─────────────────────────────────────────────────────────────────────────────

/** One of this key's tasks (shaped like getTask), or null — someone else's and missing look alike. */
async function getSessionKeyTask(db, taskId, keyId) {
  const [[own]] = await db.query(
    'SELECT task_id FROM tasks WHERE task_id = ? AND task_session_key_id = ? LIMIT 1', [taskId, keyId]);
  return own ? getTask(db, taskId) : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// A HIDDEN AI USER IS NAMED ON NO TASK
// ─────────────────────────────────────────────────────────────────────────────
// An AI user whose "show as staff" switch is off (lib/userKind.js) is never a
// task's holder, whoever asks (itself included): a person, a key, a
// connection, an automation. As a task's SENDER it is refused when someone
// else names it; where the caller says who is acting (createTask's `actor`,
// updateTask's acting user) and that user is the sender, it passes: what it
// does is recorded under its own name. No actor given = nobody is acting. createTask, updateTask and transferTask each ask; update_db
// asks through its tasks guard (lib/internal_functions/db.js). An AI user
// shown as staff is given tasks like anyone. Nothing else about who may be
// named is decided here: a disabled person, or an id no row holds, passes as
// before. Rows already stored are not looked at.
const NO_TASKS_FOR  = 'That user cannot be given tasks.';
const NO_TASKS_FROM = 'That user cannot be the sender of a task.';

// users.user is a signed tinyint: no id is above this, and a larger number
// would be stored as another one (tasks.task_to is an unsigned tinyint, so 276
// was stored as 255).
const TASK_USER_MAX = 127;

/**
 * The ONE reading of "a user id" for a task's holder, sender and acting user:
 * the integer a value names, or null when it names none. Every writer binds
 * the integer this returns, never the value it was handed, so the id that was
 * judged is the id that is stored (sql_mode is not strict: the engine would
 * store 20 for '20x', '2e1' and '20.4999', and mysql2 writes `[7]` as 7).
 *
 * An id is a whole number 0..127 (0 is the automations user) given as a JS
 * integer or as a string of ASCII digits; spaces and tabs around the digits
 * are dropped, nothing else is. An array of exactly one such value reads as
 * its member unless `list` is false; `trim` false takes digits only.
 */
function taskUserId(v, { list = true, trim = true } = {}) {
  if (list && Array.isArray(v) && v.length === 1) v = v[0];
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 && v <= TASK_USER_MAX ? v + 0 : null;
  if (typeof v !== 'string') return null;
  const s = trim ? v.replace(/^[ \t]+|[ \t]+$/g, '') : v;
  if (!/^[0-9]{1,10}$/.test(s)) return null;
  const n = Number(s);
  return n <= TASK_USER_MAX ? n : null;
}

/** The acting user a caller handed over, as a number; null when it gave none. A plain id only: never read out of a list. */
function actingId(v) {
  return taskUserId(v, { list: false });
}

// A task NOT made because it named a hidden AI user: one alert a day per
// (site, user, holder or sender), raised HERE and nowhere else, and only when
// nobody was told directly. That is a call with no actor (an automation, a
// task whose holder comes from a setting, an internal function, a key's
// body; the automations user 0 is nobody), and an event's reminder whoever
// made it, because that refusal is swallowed: the event is made, the
// reminder is not. A call that carries an actor and is not an event's
// reminder raises none: its caller gets the 400 itself. Severity error: the
// row was chosen while it was shown as staff and its switch was turned off
// later, which does not mend itself.
//
// "An event's reminder" is what eventService.spawnReminderTask SAYS, through
// createTask's `internal` argument. It is never read off the task: link_type
// and source are a request's own values on POST /api/tasks.
//
// The site is one of a CLOSED list: 'event_reminder', a `source` this code
// base itself passes (its part before a colon), else 'task'. No text a caller
// chose reaches group_key or dedup_key, so a caller that varies its source
// makes one row a day, not one per spelling. A new internal source that
// should be told apart joins HIDDEN_AI_SITES (tests/aiUserA2b.alert.test.js
// sweeps the callers). The message names a link only when it is a plain word
// and a number.
// Awaited, so it is written before the refusal is thrown; on a
// transaction's connection it is undone with the rest. Never throws.
// updateTask, transferTask and update_db raise none: each answers its caller.
const HIDDEN_AI_SITES = Object.freeze([
  'client_upload', 'consent', 'consent_review', 'decision_request', 'doc_gen', 'email_attachment', 'esign',
  'followups', 'form_pdf', 'intake_name_review', 'mcp_grant', 'portal_callback', 'session_key', 'trustee_validation',
]);
function hiddenAiSite(source, eventReminder) {
  if (eventReminder === true) return 'event_reminder';
  const slug = typeof source === 'string' ? source.split(':')[0] : '';
  return HIDDEN_AI_SITES.includes(slug) ? slug : 'task';
}
async function alertHiddenAiRefusal(db, { role, userId, actor, source, link_type, link_id, eventReminder }) {
  try {
    const site = hiddenAiSite(source, eventReminder);
    if (actingId(actor) > 0 && site !== 'event_reminder') return;   // its caller was told
    const day = new Date().toISOString().slice(0, 10);   // UTC
    const linked = typeof link_type === 'string' && /^[a-z_]{1,20}$/.test(link_type) &&
      (typeof link_id === 'string' || typeof link_id === 'number') && /^[0-9]{1,12}$/.test(String(link_id))
      ? ` It was linked to ${link_type} ${String(link_id)}.` : '';
    await require('../lib/alerting').alert(db, {   // lazy require (convention)
      source: 'app', kind: 'task_hidden_ai_user', severity: 'error',
      group_key: `task_hidden_ai_user:${site}:${userId}`,
      dedup_key: `task_hidden_ai_user:${site}:${userId}:${role}:${day}`,
      title: `Task not created: user ${userId} is an AI user that is not shown as staff`,
      message: `A task (${site}) named user ${userId} as its ${role} and was not created.${linked} ` +
               'On the Users page, turn "Show as staff" on for that AI user, or change the setting, reminder or automation that names it. ' +
               'This alert is raised once a day for each place and user, however many tasks were refused.',
      ref_table: 'users', ref_id: userId,
    });
  } catch (_) { /* an alert must never change the refusal */ }
}

/** Which of these user ids are hidden AI users: a Set of numbers. */
async function hiddenAiAmong(db, ids) {
  const list = [...new Set(ids)].filter((n) => Number.isSafeInteger(n) && n > 0);
  if (!list.length) return new Set();
  const [rows] = await db.query(
    `SELECT user, user_type, ai_as_staff FROM users WHERE user IN (${list.map(() => '?').join(', ')})`, list);
  const { isHiddenAi } = require('../lib/userKind');   // lazy require (convention)
  return new Set((Array.isArray(rows) ? rows : []).filter((r) => isHiddenAi(r)).map((r) => Number(r.user)));
}

/**
 * An assignable staff user, or null. The app's existing predicate, reused:
 * lib/internal_functions/users.js list_users' defaults — ACTIVE (user_auth
 * starts with 'authorized', the login gate) and HUMAN (user_type <> 0, the
 * filter public/tasks.html's assignee picker applies; it drops the Automation
 * user 0). An AI user is one only when its row says "show as staff"
 * (lib/userKind.js staffSql).
 */
async function findAssignableStaff(db, userId) {
  const [[u]] = await db.query(
    `SELECT user, user_name FROM users
      WHERE user = ? AND user_auth LIKE 'authorized%' AND ${require('../lib/userKind').staffSql()} LIMIT 1`, [userId]);   // lazy require (convention)
  return u || null;
}

/** Tasks created in the last hour by a ROOT key or any of its children (D1). */
async function countRecentSessionKeyTasks(db, rootKeyId) {
  const [[{ n }]] = await db.query(
    `SELECT COUNT(*) AS n
       FROM tasks t
       JOIN readonly_api_keys k ON k.id = t.task_session_key_id
      WHERE (k.id = ? OR k.parent_key_id = ?)
        AND t.task_date > NOW() - INTERVAL 1 HOUR`, [rootKeyId, rootKeyId]);
  return Number(n);
}


// ─────────────────────────────────────────────────────────────────────────────
// AI-CONNECTION TASKS (MCP OAuth P1d) — ownership
// ─────────────────────────────────────────────────────────────────────────────

// "made through one of THIS PERSON's AI connections" — any of them, ended or not; bind the users.user.
// The column, never task_source: a task whose source merely says mcp_grant:… has no owner here.
const MCP_GRANT_OF_USER = 'task_mcp_grant_id IN (SELECT g.id FROM mcp_grants g WHERE g.user_id = ?)';

/** One task made through this person's AI connections (shaped like getTask), or null — someone else's and missing look alike. */
async function getMcpGrantTask(db, taskId, userId) {
  const [[own]] = await db.query(
    `SELECT task_id FROM tasks WHERE task_id = ? AND ${MCP_GRANT_OF_USER} LIMIT 1`, [taskId, userId]);
  return own ? getTask(db, taskId) : null;
}


// ─────────────────────────────────────────────────────────────────────────────
// EXPORTS
// ─────────────────────────────────────────────────────────────────────────────

module.exports = {
  TASK_LINK_TYPES, // comms-polish-2 C2
  OPEN_TASK_STATUSES, // Follow-ups F4b: the Flagged chip
  listTasks,
  getTask,
  getTaskHistory,
  createTask,
  updateTask,
  completeTask,
  deleteTask,
  reopenTask,
  transferTask,
  getSessionKeyTask,
  findAssignableStaff,
  hiddenAiAmong, taskUserId, NO_TASKS_FOR, NO_TASKS_FROM, hiddenAiSite, HIDDEN_AI_SITES,
  countRecentSessionKeyTasks,
  getMcpGrantTask,
  notifyAssignment, // Follow-ups F4: Make task sends it after its own commit
  scheduleDueReminder,
  cancelDueReminder,
  scheduleStartReminder,
  cancelStartReminder,
  logTaskEvent,
  // Email builders — exported so job_executor can use them
  buildDueReminderEmail,
  buildStartReminderEmail,
  buildDigestEmail,
  taskLinkUrl,
  linkedToLine,   // the single-task emails' "Linked to" line (exported for tests)
  renderDescHtml,
  getFromEmail,
  getSmsFrom,
  fmtDate,
  fmtStampDate
};