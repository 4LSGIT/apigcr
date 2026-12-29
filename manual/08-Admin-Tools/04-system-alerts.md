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

### Tables

| Table | Holds |
|---|---|
| `system_alerts` | The rows |
| `alert_state` | Per-`group_key` first/last seen, `last_alerted_at` throttle, lifetime `occurrence_count` |
