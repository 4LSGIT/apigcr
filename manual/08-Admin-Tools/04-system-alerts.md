# 4 — System Alerts (SU)

## For operators

The red banner across the top of the app is counting **open system alerts**.
This screen is where you clear it: **Admin → System Alerts (SU)**.

### Why it doesn't clear itself

The sweep only resolves by itself the alerts of its own
[state checks](#the-sweep) (OAuth, stuck runs, the mail provider…), when it sees
the condition gone. Everything else — `uncaught_exception`, `action_failed`,
`route_500` — stays open forever and keeps the banner up until a human deals
with it.

That is deliberate. An uncaught exception that resolved itself on a timer would
be an uncaught exception nobody ever looked at. Before this screen existed, the
only way to clear one was manual SQL.

### Three states

| State | Means | Banner |
|---|---|---|
| **open** | Nobody has looked | **Counted** |
| **acked** | Someone has seen it and is on it | Not counted |
| **resolved** | Dealt with | Not counted |

Ack when you've seen it and it needs work. Resolve when it's actually handled.
Reopen puts it back to fully open if you were wrong.

### Filters

Status (default open), severity (`critical` / `error` / `warning`), source, and
a substring search across title, message and kind.

### Send to operator

The platform operator (YisraCase support) sees a firm's failure as a code
only: the text of an alert stays in the firm's own records. When support needs
the text, open the alert's row and press **Send to operator**.

- The page asks first, and says what happens: the alert's title, message and
  technical details **leave this firm** and are emailed to the platform
  operator. They may quote names or other details from your records. Answer no
  and nothing is sent.
- An alert can be sent **once**. Afterwards the row shows **Sent to operator**
  and the date where the button was, for everyone who opens it.
- Sending changes nothing else: the alert stays open, acked or resolved as it
  was.
- While the operator's office is closed the notice waits there and goes out
  when it reopens; the page says so. The alert is marked as sent from the
  moment it is queued, not from the moment it is delivered, and it still
  cannot be sent a second time.
- If the page says the alert **was emailed but could not be recorded**, the
  mail did go. Do not send it again: the row shows **Sent to operator — not
  recorded** in place of the button until the page is reloaded, and after a
  reload the button is back although the alert was sent.
- Alerts leave a firm one at a time. If another send from this firm is under
  way at that moment — another superuser's, or the automatic sending below —
  the page says the alert is being sent to the operator at this moment and
  nothing is sent; press again a moment later.
- A firm may send 30 alerts an hour. If the page says the alert could not be
  sent, nothing was recorded as sent and the button stays for another try.

The button is not shown on a firm whose database has not yet been updated for
it. The platform operator's own firm does see it: the page is not told who the
operator is. The first press there is refused — the page says the alert is
already in the operator's own System Alerts, nothing is sent — and the button
is then hidden until the page is reloaded.

If the platform operator cannot be reached at that moment, nothing is sent and
nothing is recorded; try again later. An alert's text is never delivered to
anyone else in the operator's place.

Code filed by a connected AI app that tries to send an alert to the operator
is stopped until you confirm it, like an email it would send.

### Sending error alerts to the operator automatically

A firm can let its error alerts go to the platform operator (YisraCase
support) without anyone pressing the button. It is **off** unless the firm
turns it on.

- **Where:** YisraCase Config → Firm → Notifications & routing, **Send error
  alerts to YisraCase support automatically** (the setting
  `alert_auto_send_to_operator`; see
  [Firm and system settings](../05-Subsystems/15-firm-and-system-settings.md)).
  The switch stores `1` or `0` and nothing else; never set is off, and so is
  anything that is not `1`. It is the firm's own
  setting, and **only a superuser can change it**, signed in as themselves:
  for a superuser the row is a switch, for everyone else it is read-only and
  says "Only a superuser can change this, signed in as themselves."
- **Switching it:** the switch saves at once — it does not wait for the
  page's Save — and YisraCase may ask for the superuser's password first, as
  it does for other superuser acts (a password given a short while ago still
  counts, so it is not asked every time). Switching it **on** asks once, "Turn this
  on?", and says in plain words that the text of the firm's error and
  critical alerts will be emailed to the operator after each alert sweep
  until it is switched off; **Turn on** confirms, Cancel leaves it off.
  Switching it **off** asks nothing. If the save is refused or fails, the
  switch goes back to what is stored. Every change is kept in the setting's
  **History** (who, when, before and after) and in the admin audit log; the
  switch's History is a record only, with no Restore button.
- **Who cannot:** an admin, any other role, an API key, the internal
  credential, the AI user, a superuser using View-as, an automation, a Casey
  card, and code filed by a connected AI app. Each is refused with one
  sentence and the setting is not changed; a refused attempt through the
  settings page's route is itself recorded in the admin audit log.
- **The SU database console** still changes it for a superuser — it is the
  firm's own database — but a change made there leaves no History entry, and
  the console stores whatever is typed: the alert sweep reads it as on only
  when it is `1` (spaces around it ignored). Use the switch.
- **On the platform operator's own firm** the switch is shown and can be
  switched, and does nothing: that firm's alerts are already in its own
  System Alerts and it sends itself no email.
- **What leaves the firm:** the text of this firm's **error** and
  **critical** alerts — title, message and technical details — by email to
  the platform operator. That text may quote names and details from your
  records. Long text is shortened: the first 4,000 characters of a message
  and the first 2,000 of the details.
- **What does not:** warnings; an alert that is more than a day old, so
  turning the setting on sends nothing from the past; an alert a superuser
  already sent with **Send to operator**.
- **How often:** one email per alert sweep (every 15 minutes), with up to 20
  alerts, oldest first. If more are waiting the email says how many, and they
  follow in later emails, 20 at a time. In a storm of errors that is 80 an
  hour: an alert that is still waiting when it is 24 hours old is **not
  sent**. It stays in System Alerts, where a superuser can send it by hand.
- **The mark:** an alert sent this way shows **Sent to operator
  automatically** and the date on its open row, where the button would be.
  One a person sent shows **Sent to operator** and the date. Either way it is
  not sent again.
- Turning the setting off stops it from the next 15-minute round. Alerts
  already sent stay marked.

If the operator cannot be reached, nothing is sent and nothing is marked; the
same alerts go with a later round while they are less than a day old. While
the operator's office is closed the email waits there, and the alerts are
marked as sent from the moment it is queued. The operator's own firm sends
itself nothing: its alerts are already in its own System Alerts.

### How alerts get raised

Alerts are grouped by a **group key**, so a hundred repeats of the same failure
are one row with an occurrence count rather than a hundred rows.

- **Critical** attempts immediate, throttled delivery.
- **Everything else** waits for the sweep, which emails one grouped digest.
- **While the firm is closed** ([closed days](../03-YisraFlow/07-calendar-service.md))
  a **critical** alert is emailed at once, as always. The rest are recorded here
  and go together in the first digest after the firm reopens.

### The two delivery channels fail independently — on purpose

- **Email** uses plain SMTP and must **not** depend on the Connections/OAuth
  system.
- **SMS fallback** rides RingCentral, which *does* use Connections.
  When the digest email fails, the sweep texts "alert email delivery
  failed" **at most once per hour** (the sweep itself retries every 15
  minutes; the pending alerts stay queued and email as soon as the relay
  is back). Critical pages are not held by that hour.

So an OAuth outage can still page you by email, and an SMTP outage can still
page you by SMS. If both are quiet, suspect something broader than either.

### The last resort — when a critical alert reached nobody

If a **critical** alert's email fails and its SMS fallback reaches no one (or
no number / line is set up), the app posts one short message to an outside
webhook, which notifies by a channel that is neither our mailbox nor
RingCentral. The main case is the database being down: email and SMS both read
their settings from it, so both go quiet together.

- The message says only *that* a critical alert went undelivered — never its
  title or text (alerts can quote client data; the receiver is a third party).
  Look in this screen (or the Cloud Run logs, if the database is down) for what
  it was.
- At most one per 15 minutes per server instance.
- Never for the digest, and never for a critical alert held back by its
  once-an-hour throttle.
- The webhook address is a server setting (`ALERT_LAST_RESORT_URL`), not
  something on a settings page. Unset, there is no last resort.
- To check it works: `node scripts/alertLastResortTest.js --dry-run`, then
  without `--dry-run` for one real test message.

---

## Technical reference

### Files

```
lib/alerting.js                  alert() + runErrorSweep()
lib/alertLastResort.js           The last-resort webhook (critical, nothing delivered)
scripts/alertLastResortTest.js   Operator test fire (--dry-run sends nothing)
services/mailProviderWatchService.js  The mail provider state check
routes/admin.systemAlerts.js     This screen's API
routes/api.systemStatus.js       The banner's counts
public/systemAlerts.html         UI (iframed in the Admin tab)
```

### `alert(db, opts)` never throws

Fire-and-forget. Callers use it bare in error paths — including
`unhandledRejection` and `uncaughtException` handlers in `server.js` — so it
must never be the thing that fails.

Process-level alerts include structured runtime context (`environment`, Cloud
Run service/revision/instance when present, app build, PID, and Node version).
Their group key also includes the environment, so a local-development failure
cannot consume production's critical-alert throttle window. The title begins
with `[environment]` so the distinction is visible in the collapsed alert list
and critical-email subject, not only after opening the context block.

### The sweep

`runErrorSweep(db, p)` runs every 15 minutes as the "Error Alert Sweep"
recurring job, and is exposed as the `run_error_sweep`
[internal function](../03-YisraFlow/05-internal-functions.md):

- **Phase A** scans the automation failure tables — watermarked — into
  `system_alerts`.
- **Phase B** emails **one** grouped digest of undigested rows. Each group
  block carries **Open the run in YisraCase** — the failed execution,
  delivery, enrollment or job, opened in the Automations pane — when its
  latest row names one. A critical alert's immediate email carries the same
  link.

- **Last**, on a firm whose setting `alert_auto_send_to_operator` is `1`:
  **one** operator notice (kind `alert_auto`, AI_CONTEXT §40) with the firm's
  error and critical alerts that have `sent_to_operator_at IS NULL` and were
  created in the last 24 hours, oldest first, 20 at most; then one conditional
  `UPDATE` stamps those rows with `sent_to_operator_by` NULL. Before the mail
  it proves the rows can be written (the same `UPDATE` shape setting a NULL to
  NULL); if that fails nothing is sent. It runs under
  the named lock `alert_auto_send:<schema>` (the hand send takes the same
  one), is skipped on a dry run, and
  cannot fail the sweep: on any failure nothing is sent or stamped, no alert
  is raised, and the sweep's result carries `operator_auto.code`
  (`lib/alerting.js` `_autoSendToOperator`; the text is built by
  `lib/alertReport.js`).

Phase A also runs **state checks**. These are for things that are broken
without any row saying "failed". Each opens one alert while the condition
holds and resolves it by itself when the condition clears:

| Check | Opens when | Kind |
|---|---|---|
| OAuth | a connection's token refresh is failing (critical) | `refresh_failed` |
| Stuck workflow execution | an execution has not moved for 30 minutes and is either still mid-step or has nothing queued to resume it | `execution_stuck` |
| Stuck sequence enrollment | an enrollment is `active` with no pending step for 15 minutes — see [Sequences](../03-YisraFlow/03-sequences.md), "When something doesn't fire when you expected" | `enrollment_stuck` |
| Unfilled placeholder in a sequence step | a step ran with a literal `{{...}}` left in it (the data was blank and the placeholder has no `\|default:`). The message was still sent; the alert names the placeholder, the step and the enrollment | `unresolved_placeholder` |
| Workflow start latency | more than a quarter of the last hour's workflow starts took over 20 seconds | `start_latency` |
| Mail provider (asked at the end of a sweep, at most every 6 hours, so its alerts ride the next sweep's digest; only with a mail provider credential) | a domain's DNS checks fail, a forward is blocked or was never confirmed, a mailbox read here cannot be read there or takes no mail there, a domain could not be checked four times in a row, or the credential is refused — see [Mailboxes](08-mailboxes.md#when-something-goes-wrong-there) | `dns_failing`, `forward_blocked`, `forward_waiting`, `cannot_read`, `not_receiving`, `domain_unread`, `not_authorized` |

### Acknowledge / Resolve buttons in the digest

Each group block in the digest email carries **Acknowledge** and **Resolve**
buttons — and the **critical immediate email** carries the same pair for its
one alert (attribution `email-critical` instead of `email-digest`, same rules
below). They are [CTA links](07-cta-links.md) (repeatable, max 4 uses, 7-day expiry,
no password, su-attributed) whose plans call the `set_system_alert_status`
internal function. Each button opens a `/c/` confirmation page; nothing runs
until you confirm there.

- Scope is **frozen at digest time**: only the group's rows created at or
  before this email's latest row are touched. A click days later can never
  close failures that arrived *after* the email.
- Semantics are exactly this screen's: ack clears the banner; resolve implies
  ack; both reversible here via **Reopen**.
- This clears open-state only — it never suppresses. New failures are new
  rows and still alert.
- Best-effort: if no active SU exists or the mint fails, the digest sends
  without buttons.

### Status semantics

Mirrored exactly by `routes/api.systemStatus.js`, so the banner and this screen
can never disagree:

```sql
open     = resolved_at IS NULL AND acked_at IS NULL   -- what the banner counts
acked    = acked_at IS NOT NULL AND resolved_at IS NULL
resolved = resolved_at IS NOT NULL
```

### API

`superuserOnlyFor("system_alerts")` — JWT-authed SU humans only, rate-limited,
rejections audited. Every write is audited to `admin_audit_log` with
`tool='system_alerts'`.

| Route | Method | Purpose |
|---|---|---|
| `/admin/system-alerts` | GET | List + filter + summary counts. `status`, `severity`, `source`, `q`, `limit` (1–500, default 100), `offset` |
| `/admin/system-alerts/ack` | POST | `{ids:[…]}` → sets `acked_at` / `acked_by` |
| `/admin/system-alerts/resolve` | POST | `{ids:[…]}` → sets `resolved_at`, acking first if needed |
| `/admin/system-alerts/reopen` | POST | `{ids:[…]}` → clears ack and resolve |
| `/admin/system-alerts/:id/send-to-operator` | POST | No body. Mails that one alert's text to the platform operator and sets `sent_to_operator_at` / `sent_to_operator_by`. `200 {ok, sent_to_operator_at, held?}` |

**Send to operator** in detail. The mail is an operator notice of kind
`alert_report` (AI_CONTEXT §40): it goes to the operator's `email_it` from the
operator's `email_automations`, its subject is
`[tenant <id> <slug>] [YisraCase] Alert report: <title>` and its plain-text body
names the firm, who sent it, the alert's id, severity, source, kind and group,
when it was created, the group's first / last seen and count, the app build,
then the title, the message (first 32,768 characters) and the context as
indented JSON (first 16,384). The stamp is written after the mail service took
the notice, by one conditional `UPDATE … WHERE sent_to_operator_at IS NULL`.

| Answer | When |
|---|---|
| `400 bad_id` | the id in the path is not a whole number |
| `400 is_operator` | this firm is the platform operator |
| `404 not_found` | no such alert |
| `409 already_sent` / `in_flight` | the alert carries the stamp / is being sent at this moment |
| `429 budget` | the firm's 30 an hour are spent |
| `502 failed` | the operator could not be reached or its mail failed; nothing is stamped. Also whenever env `OPERATOR_NOTICES` says `platform` and the platform tenant cannot be had: the notice is sent with `platformOnly`, so the wired tenant never delivers it as the fallback (audit status `rejected_no_platform`) |
| `503 no_columns` | this database lacks the two columns (`scripts/systemAlertsSentToOperatorMigrate.js` has not run) |

Every refusal is `{error, code}` with a fixed sentence; nothing of the
operator's settings or its mail provider's error comes back. `held: true` on a
200 means the operator's mail service stored the notice for its open hours;
`recorded: false` means the mail left and the stamp could not be written: the
page then says not to send again and draws no button for that row while it
stays open. A held notice is stamped when it is stored, not when it goes out.
The subject is one header line: the title's whitespace is collapsed and its
control characters (`\x00`–`\x1f`, `\x7f`) are removed. A sealed code run is
asked before this route (`lib/codeRunRules.js`, `ask: true`). The
list answers `operator_send: true|false` — false when the database lacks the
columns, and the page then draws no button.

### Tables

| Table | Holds |
|---|---|
| `system_alerts` | The rows. `sent_to_operator_at` / `sent_to_operator_by`: when and by whom (`users.user`) the alert was sent to the platform operator; both NULL when it never was; the date with a NULL person when the firm's sweep sent it automatically |
| `alert_state` | Per-`group_key` first/last seen, `last_alerted_at` throttle, lifetime `occurrence_count` |
