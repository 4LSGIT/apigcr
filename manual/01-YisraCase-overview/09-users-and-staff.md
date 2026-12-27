# Users & Staff

Users are the firm's staff members — attorneys, paralegals, assistants, and anyone else who has a login to YisraCase. The users table is small (typically a handful of people) and is referenced throughout the system wherever an action is attributed to a person.

---

## What a User Record Contains

| Field | Description |
|---|---|
| User ID | A small integer (1, 2, 3…) in the `user` column. Used as a foreign key throughout the system. |
| Username | Login username (`username`) |
| Display name | `user_name` — what appears in the interface and on log entries. **Stored and editable**, not computed |
| First / Last name | `user_fname` / `user_lname`, stored separately. Together they are the name clients see for a provider — the booking page's list, *With …* on the manage page — and the office's booking alerts use; without either, the display name |
| Title | `user_title` — Mr., Mrs., Ms., as typed (include the period). Optional |
| Preferred name | `user_pname`. Optional |
| Greet as | `user_name_style` — how the app (*Hi, …!* in the header) and the system's own emails and texts greet this person: **First name** (default), **Preferred name**, **Title + last name**, or **Full name**. With no preferred name, or no title, it falls back to the first name. It does not change how messages to clients name them: a template chooses that ([`{{staff.X}}`](../03-YisraFlow/06-variables-templating.md#the-person-a-message-is-from--staffx)) |
| Initials | `user_initials` — up to 3 characters. **Also stored and editable**: they are typed in, not derived, so a Robert who signs RJT can have RJT |
| Email | Login email and contact address |
| Auth level | `user_auth` — see below |
| Roles | `roles` — any of `it`, `admin`, `staff`, `attorney`, `automation`, `form_dev`, `su` |
| Does appointments | `does_appts` — whether this person can host appointments and appear in booking-view provider lists |

> **There is no "active" flag on a user.** Deactivating someone means changing
> their auth level or clearing their password, not flipping a status column.

### Auth level and roles

`user_auth` is login status only:

| Value | Meaning |
|---|---|
| `authorized` | May log in |
| `disabled` | Cannot log in |

A disabled person also drops out of every list that hands out **new** work:
the task assignee, an appointment's provider, an event's "Blocks calendar of"
and reminder, a CTA link's attribution, and the user suggestions in the
automation builder. They stay everywhere a name is shown, in list filters
(their open tasks can still be found and moved), and as "view only" in the
Notes & Lists picker. A record that already points at them keeps them —
opening and saving it never quietly changes who it names.

What a person may *do* comes from `roles`, a set — a person can hold several.
Edit them with the **Roles** checkboxes in the user's form (Admin → Users):

| Role | Unlocks today |
|---|---|
| `su` | Super-user: the tools in [Admin Tools](../08-Admin-Tools/), and everything below |
| `it` | Firm settings and System settings edits; [View as](#it-view-as) (read-only); managing hooks and writing standard-mode code (code steps, scheduled code jobs, code in trigger and ingest rules); template code in the form builder |
| `admin` | Firm settings edits; managing hooks and writing standard-mode code (code steps, scheduled code jobs, code in trigger and ingest rules) |
| `attorney` | Reading every mailbox and phone line without a per-channel grant |
| `form_dev` | Template code in the form builder |
| `staff` | Nothing extra — the everyday surface every signed-in user has |
| `automation` | Marks the automation pseudo-user (user 0); grants nothing |

Only a super-user can give or remove `su`, and nobody can remove their own.
A role change reaches the person at their next login (a session lasts up to
24 hours); checks that read the database — mailbox and phone access
(super-user and `attorney`), archive admin — see it at once.

Being a super-user is **necessary but no longer sufficient**: every SU tool also
requires a short-lived elevation token obtained by re-entering your own
password. See [the elevation gate](../08-Admin-Tools/).

### Hosting appointments

`does_appts = 1` marks someone as a provider: while their login is
`authorized` they appear in the appointment staff picker, in `GET /api/booking-views/providers`, and their working hours
drive [availability](../06-Client-Facing/04-booking-and-scheduling.md).

A database constraint enforces that a provider must have a `default_phone` —
you cannot set `does_appts = 1` on a user without one.

### Communication Preferences

Each user has a few preference fields that affect how the system contacts them:

| Field | Description |
|---|---|
| Phone | User's personal phone number (used for task digest SMS) |
| Allow SMS | Whether to send the user SMS reminders for task due dates and daily digest |
| Task Reminder Frequency | Which days of the week to receive the daily task digest (e.g., Mon, Tue, Wed, Thu, Fri) |
| Automated Task Emails | Every email (default) / Daily summary only: tasks from Automations send no email or text when they arrive or fall due and appear in the daily task digest instead; needs at least one reminder day. Also settable by a superuser on the Users page — see [Automated task emails](05-tasks.md#automated-task-emails-daily-summary-only) |
| Follow-ups Digest | On / Off (default Off): a daily email of the people waiting on the office, for an authorized login whose role can open the Follow-ups page — staff, attorney, admin, IT (a disabled login, or one without such a role, gets nothing) — see [the follow-ups digest](../05-Subsystems/15-firm-and-system-settings.md#the-follow-ups-digest) |
| Digest Days, Digest Time | Which days and at what office time it comes (on the 5-minute grid, at the latest 11:50 PM); none chosen / blank = the office's defaults |
| Default Phone | Which phone line to preselect in the sending form and communicate tab dropdowns |
| Default Email | Which sender address to preselect in the sending form and communicate tab dropdowns. On Settings a person can pick only an address they may send from; one already stored stays, marked, until they change it |

Users can update all of these fields from their profile page.

Two more, both calendar-related: `user_gcal_id` (the person's secondary calendar
on the firm's Google account) and `freebusy_calendar_ids` (the calendars
consulted when computing whether they are free). See
[Google Calendar](../04-Integrations/04-google-calendar.md).

`user_custom_tab` held the page of that person's old custom tab. Nothing reads
or writes it any more — every custom tab became a launcher button
([Your launcher](15-your-launcher.md#the-custom-tab)) — and
`scripts/uiCustomS5e3DropCustomTab.js` drops the column once that has
settled.

---

## Users vs. Contacts

Users and contacts are completely separate record types. A staff member is a **user**, not a contact. Contacts are clients and other external people the firm works with. There is no overlap between the two tables.

---

## Users on Appointments

Every appointment has an `appt_with` field that references a user ID — this is the staff member conducting the meeting. When viewing appointment lists, the staff member's name is displayed next to each appointment. Staff members can filter the appointments view to show only their own schedule.

---

## Users on Tasks

Tasks have two user references: `task_from` (who created the task) and `task_to` (who it is assigned to). Both are user IDs. Tasks are assigned between staff members — clients are never assigned tasks directly in this system.

---

## Users on Log Entries

Every log entry records `log_by` — the user ID of whoever (or whatever process) created the entry. Automated system entries use user ID `0` by convention, which resolves to a "System" label in the interface.

---

## Managing Users

User accounts are managed from the Admin tab (**Admin → Users**). For
security, passwords are hashed with bcrypt, kept in a table of their own
(`user_secrets`) and never displayed. The legacy plaintext `password` column is gone
(`scripts/usersPasswordColumnDrop.js`).
Disabling a user clears the hash.
Password resets go through an emailed link that expires, rather than an admin
ever seeing a password.

The emailed reset link is used from the person's own mail program. YisraCase
takes the link's code out of its own copy of the message: opened inside
YisraCase (YisraMail, the activity log), the same message shows
`REMOVEDbyYisraCase` where the code was, or a line saying the text was not
stored. The same happens to any other company's password-reset link of that
shape: use it from your own mail program. Someone
who reads their mail only in YisraMail asks an admin to set their password, or
adds a recovery address in My Settings.

Staff members can update their own name, username, email, phone, and communication preferences from their profile page without needing admin access. Password changes go through a separate reset flow.

### IT View as

Users with the `it` or `su` role can choose **View as** beside an active,
non-privileged human user. This opens a 30-minute session in the current tab
using that user's roles, entitlements, launcher layout, and preferences. The
original login remains active in other tabs and is restored by **Exit** on the
View-as bar above the header.

Sessions always start in **Read-only** mode: the server rejects every mutating
request, whatever the screen offers. **Live** mode, where actions run with the
selected user's permissions, is **superuser-only** (Fred's ruling,
2026-10-21): `it` gets read-only View-as and never sees the Live toggle; a
`su` may switch to Live from the bar. The server decides Live from the
superuser's own account at the moment of the switch, not from the session, so
a demoted or disabled superuser cannot switch. Switching never extends the
30 minutes, which count from the start.

View as cannot target the automation account (user 0 or any account holding
the `automation` role), the current account, a disabled account, or another
user holding `it` or `su`, and a View-as session cannot start another one.

**What is recorded.** `admin_audit_log` (`tool = 'view_as'`) gets a row,
attributed to the real IT/SU user with the target in `details`, for each start
(`view_as_started`), each switch (`view_as_live`, `view_as_readonly`), each
refused Live switch (`view_as_live_rejected`), each refused target
(`view_as_rejected_target`), and each exit (`view_as_exited`; best-effort, so
a tab closed without Exit leaves no exit row and the session simply expires).
What the session did is in `jwt_api_audit_log`: every request carries
`auth_type = 'jwt_view_as'` (read-only) or `'jwt_view_as_live'`, and the
username reads `target [by actor#id]`. Records the application itself writes
during a Live session (notes, tasks, `created_by` and similar) are attributed
to the selected user by design, so `jwt_api_audit_log` is where to look for
who really acted.
