# 3 — Sequence Engine

> **Staff recipients and assignees come from settings, never a hardcoded person.** Use the setting placeholder (setting.KEY, with .id, .email, .phone or .name for staff settings), or users.default_email / users.default_phone for the appointment's provider — see [chapter 17](17-settings-and-staff-in-automations.md).

> **Versioning (2026-08):** template edits (steps *and* the template-level condition) land on a *draft*; enrollment uses the last *published* version, and every enrollment is pinned to it. Never-published templates can't enroll. See chapter [16-versioning.md](16-versioning.md).

## For operators

A **sequence** is a follow-up series tied to a single contact. It has steps that fire over time — usually messages, sometimes tasks — and each step **checks first** whether it still makes sense to fire.

Example: the no-show sequence. Client misses a 341 meeting. The sequence enrolls them and queues:
1. Immediate SMS — "we missed you today"
2. Next business day — SMS — "let's reschedule"
3. Two business days later — task on Stuart's queue
4. Five business days later — final email

If the client books a new appointment between steps 2 and 3, **the sequence cancels itself** because it knows the reason it started no longer applies.

You'd reach for a sequence when:
- The follow-up is tied to one specific person and one specific event (a missed appointment, an unsigned form, an unpaid invoice).
- Different conditions could happen mid-series that should stop it (the email arrives, the form gets signed, the appointment gets rebooked).
- The same series should pick a different template based on appointment type or assigned attorney.

You wouldn't reach for one when:
- It's not contact-specific (use a workflow or a recurring scheduled job).
- It's a single message with no chaining (use a one-time scheduled job).
- It needs branching logic ("if A do this, else do that") — sequences only support skip-or-continue, not branching. Use a workflow.

**In `automationManager.html` → Sequences tab**, you'll see a list of templates on the left. Each template has a `type` (like `no_show`), an optional `filters` JSON whose keys come from the type's cascade configuration, an optional template-level condition that cancels the whole enrollment if it stops being true, and an ordered list of steps. Each step has its own action, timing, and optional condition / fire guard.

Cascade configuration is per-type — declared in the `sequence_template_types` table and edited in-page via the **Manage Types** button at the top of the Sequences tab. Each type names an ordered list of `trigger_data` fields (`priority_fields`) that drive the cascade scoring; templates of that type expose one filter input per field. See the *Cascading template match* section below.

When something doesn't fire when you expected:
1. Find the enrollment in the template's Enrollments tab. Status `cancelled` and `cancel_reason` will tell you why.
2. If the enrollment is `active`, look at its step log — which step ran last, what was the result?
3. If a step skipped, the `skip_reason` says which guard it failed (`condition_failed`, `fire_guard_failed`, `step_condition_failed`) — or `recipient_opted_out`: a text step to a number marked *SMS opted out* sends nothing, is logged skipped with the reason, is never retried, and the enrollment moves on to its next step whatever the error policy (an SMS opt-out does not stop the email and task steps; no alert is raised). An email opt-out is marketing-only and never skips an email step.
4. If the enrollment is `active` but its step history shows **no pending step**, it is stuck: the last step ran, then scheduling the next one failed. A stuck enrollment raises a System Alert ("…enrollment N stuck — active with no pending step") within about half an hour, and the alert clears itself once the enrollment is recovered, cancelled or completed. Open the enrollment and use **Recover stuck enrollment**. Recovery puts the next step back on the schedule by its own timing rule, counted from now, instead of sending it on the spot. An appointment reminder (`before_appt` / `before_appt_fixed`) whose send time already passed while the enrollment was stuck is skipped (`unschedulable`), never sent late; the confirmation lists the skipped steps so you can follow up by hand. If nothing is left to send, the enrollment completes. Two timing rules still run right away, exactly as they do at enrollment: `immediate`, and a `delay` with a fixed `at` date that has already passed. To send any other placed step immediately, use **Fire Now** on it. If recovery itself fails twice with the same message, the step's timing or the enrollment's data is the problem — cancel the enrollment.

---

## Technical reference

### Core concepts

**Template** (`sequence_templates`) — the definition. `name`, `type` (string identifier like `no_show`, FK-style reference to `sequence_template_types.type`; nullable for ID-only templates), optional `filters` JSON (keys must be a subset of the type's `priority_fields`), optional template-level `condition`, and a list of steps in `sequence_steps`.

**Type config** (`sequence_template_types`) — per-type cascade configuration. PK `type`, plus `priority_fields` (ordered JSON array of `trigger_data` keys, most-specific first) that drives template scoring at enrollment, plus `description` and `active` flag. CRUD via `/api/sequence-types` and the in-page Manage Types editor in the Sequences tab. See *Cascading template match* below.

**Enrollment** (`sequence_enrollments`) — one specific contact's run through a template. Stores `contact_id`, `trigger_data` (the event context), `current_step`, and `status` (`active` / `completed` / `cancelled`).

**Steps** (`sequence_steps`) — `step_number`, `action_type` (six kinds, see below), `action_config`, `timing`, optional `condition`, optional `fire_guard`, optional `error_policy`.

**Step log** (`sequence_step_log`) — append-only log of every step execution. Captures `status` (`sent` / `skipped` / `failed`), `skip_reason`, the resolved `action_config_resolved`, output, error, scheduled-at vs executed-at.

### Operator controls on a live enrollment

Open an enrollment from the contact's Automations tab, or from Sequences → the template's Enrollments tab.

| Control | Shown when | What it does |
|---|---|---|
| **Fire Now** | the enrollment is `active`, on the pending step's row | Reschedules that step's job to now (`POST /sequences/enrollments/:id/fire-next`). It normally runs within a few seconds. Not a force-send: the step's `fire_guard` and `condition` still apply. |
| **Recover stuck enrollment** | the enrollment is `active` with no pending or running step | Puts the next step back on the schedule by its own timing rule (`POST /sequences/enrollments/:id/recover`). See "When something doesn't fire when you expected" above. |
| **Cancel enrollment** | the enrollment is `active` | Cancels the enrollment and its pending job. A reason is required. |

In **Scheduled Jobs** (with *Internal* ticked) a `sequence_step` job can be edited only while it is `pending` — moving its time is a reschedule. A failed or cancelled step job has no Edit or Retry there, and `PATCH /scheduled-jobs/:id` refuses it: retrying one re-runs the step outside its enrollment, which sends the same message twice after a Recover, or re-sends a run of steps if the enrollment has since moved on. Use **Recover stuck enrollment** instead.

### Six action types

| Action type | Use |
|---|---|
| `sms` | Send a text message via the firm's phone lines |
| `email` | Send an email via configured providers |
| `task` | Create a task assigned to a user |
| `internal_function` | Call any of the 79 built-in functions available to both engines (the 13 picker-visible workflow-only ones are filtered out — see chapter 5) |
| `webhook` | First-class HTTP call with credential injection (≠ `internal_function: webhook` — see below) |
| `start_workflow` | Kick off a workflow execution from inside a sequence |

Behind the scenes, `sms`/`email`/`task`/`internal_function` all run through `executeJob()` as `internal_function` calls under the hood. `webhook` and `start_workflow` are handled directly by the sequence engine (they have their own `executeWebhookAction` and `executeStartWorkflowAction` paths).

**Save-time validation (sms / email / task / internal_function).** Because all four run as an internal-function call, saving one (add, replace, or a partial update that changes the action type or config) is checked against that function's contract: `action_config.function_name` must name a registered function that is not workflow-only, `params` may hold only the parameters the function declares (an extra or misspelled key is refused by name), and a required parameter that is missing or blank fails the save — not the send. A partial update that changes only timing, conditions, or the error policy is not re-checked, so a step whose function was later renamed can still be edited. Other top-level `action_config` keys (`set_vars`, `_comment`) are left alone.

### Seven timing types

| Type | Description | Example |
|---|---|---|
| `immediate` | Fire in ~5 seconds | First message after no-show |
| `delay` (relative) | Fixed duration after previous step | `{ "type": "delay", "value": 2, "unit": "hours" }` |
| `delay` (absolute) | Fixed datetime, optionally from `trigger_data` | `{ "type": "delay", "at": "{{trigger_data.target_iso}}" }` |
| `next_business_day` | Next non-restricted business day at a target time | `{ "type": "next_business_day", "timeOfDay": "13:00", "randomizeMinutes": 30 }` |
| `business_days` | N business days from now | `{ "type": "business_days", "value": 2, "timeOfDay": "10:00" }` |
| `before_appt_fixed` | N hours before `trigger_data.appt_time` | `{ "type": "before_appt_fixed", "hoursBack": 2 }` |
| `before_appt` | Business-day-aware slot before appt | `{ "type": "before_appt", "hoursBack": 24, "timeOfDay": "10:00" }` |
| `open_delay` | `delay` (may be 0) after the scheduling moment, rolled forward past any [closed day](07-calendar-service.md); optional `jitter` (minutes), `dayWindow` `{start,end}` hours + `rollTime`, `noSunday` | `{ "type": "open_delay", "delay": { "value": 10, "unit": "minutes" }, "jitter": 5 }` |

**Absolute `delay`** — the `at` field accepts:
- `2026-05-01T14:30:00Z` — explicit UTC
- `2026-05-01T14:30:00-04:00` — explicit offset
- `2026-05-01T14:30:00` or `2026-05-01 14:30:00` — naive ISO, interpreted in firm timezone
- `2026-05-01` — date-only, interpreted as midnight firm-local
- `{{trigger_data.field_name}}` — placeholder resolved at fire time (only `trigger_data.X` placeholders, not real-table refs)

Past times are returned as-is — the next `/process-jobs` tick fires them. If a placeholder resolves to empty, the timing calculation throws while the step is being **scheduled** — before any action runs, so `error_policy` (which wraps only action execution) never sees it. On a later step the enrollment is left `active` with no pending step: stuck, alerted and recovered as described under "When something doesn't fire when you expected" above. On the first step, at enrollment, nothing is left stuck: the enroll call fails (`SCHEDULING_FAILED`, an HTTP 500 naming the `enrollment_id`), the new enrollment is cancelled with `cancel_reason` `scheduling failed: …`, and a System Alert ("…enrollment N cancelled — its first step could not be scheduled") is recorded. Fix the timing or the trigger data, then enroll again.

**Random jitter** — `delay`, `next_business_day`, `business_days` and `before_appt` accept an optional `randomizeMinutes` field (`open_delay` uses its own `jitter`; `immediate` and `before_appt_fixed` have none). ±N minute symmetric jitter on the computed time. Capped at 1440 (24h). Useful when you don't want a hundred no-show enrollments all firing at exactly 9:00:00 on the same morning.

`next_business_day`, `business_days`, `before_appt` and `open_delay` also call `calendarService` and keep off the firm's closed days when the time is chosen. Whatever the timing type, a message step that comes due while the firm is closed is put off (step 6 below) — see [07-calendar-service.md](07-calendar-service.md).

### The check chain — every step

```
scheduled_jobs fires { type: 'sequence_step', enrollmentId, stepId }
        │
        ├─ 1. Enrollment still active?              No → skip (enrollment_not_active)
        ├─ 2. Template condition passes?            Fails → CANCEL ENROLLMENT, stop
        │                                           ERRORS → HOLD + alert, stop
        ├─ 3. Fire guard passes?                    No → skip step, schedule next
        ├─ 4. Step condition passes?                Fails → skip step, schedule next
        │                                           ERRORS → HOLD + alert, stop
        ├─ 5. Resolve placeholders in action_config (universal resolver)
        ├─ 6. A message while the firm is closed?   PUT OFF: the same job, later; nothing logged,
        │                                           and every check above runs again then
        │                                           (reminder past its appointment → skip, firm_closed)
        ├─ 7. Execute action (with retry per error_policy)
        │     recipient opted out → skip (recipient_opted_out), no retry, schedule next
        ├─ 8. Log result to sequence_step_log
        └─ 9. Schedule next step (or complete enrollment if no more)
```

Steps 3 and 4 *skip* and continue. Step 2 *cancels* and stops. The distinction is intentional — the template condition is "does this enrollment still make sense at all," while step conditions and fire guards are "does this *one step* make sense right now."

Conditions are **tri-state**: *pass*, *fail*, and *error*. Fail is the author's verdict and behaves as above. **Error means the verdict could not be computed** — the condition's SQL threw (e.g. comparing a DATE column to `''`), the query isn't a SELECT, a placeholder has no param mapping, or an assert names a column the query doesn't select. An errored condition never cancels and never skips: the step is **held** — nothing is sent, nothing advances — and IT is alerted. See [Condition errors — held enrollments](#condition-errors--held-enrollments) below.

### Condition syntax

Used in both `sequence_templates.condition` (cancel-level) and `sequence_steps.condition` (skip-level).

```json
{
  "query":       "SELECT appt_status FROM appts WHERE appt_id = :appt_id",
  "params":      { "appt_id": "trigger_data.appt_id" },
  "assert":      { "appt_status": { "in": ["No Show", "Canceled"] } },
  "assert_mode": "all"
}
```

**Param paths** are dot-notation into `trigger_data`. `:appt_id` resolves to `trigger_data.appt_id`. The same placeholder can be reused multiple times in one query — the engine resolves each `:name` token positionally.

**Assert values must match the actual DB values.** `appt_status` is a Title Case enum with spaces — valid values are `Scheduled`, `Attended`, `No Show`, `Canceled` (single L), `Rescheduled`. Using `no_show` or `cancelled` will never match a real row.

**Assert operators:**

| Operator | Example |
|---|---|
| Scalar (equality) | `"appt_status": "No Show"` |
| In array | `"appt_status": { "in": ["No Show", "Canceled"] }` |
| Is null | `"case_intake": { "is_null": true }` |
| Is not null | `"case_intake": { "is_null": false }` |

**`assert_mode`:** `"all"` (AND, default) or `"any"` (OR).

**Only `SELECT` is allowed.** Anything else is a condition **error** — the step holds and alerts (it does not silently fail).

**No row found = condition fails.** If your `WHERE` matches zero rows, the condition is treated as false — the step is skipped (or for a template condition, the enrollment is cancelled). This is deliberate semantics ("is there such an appt?"), not an error.

**Errors hold, they never cancel or skip.** A condition whose verdict cannot be computed — the query throws (the classic: `date_column = ''` is `ER_WRONG_VALUE` against a `DATE` column; compare to `IS NULL` instead), a non-SELECT, an unmapped `:placeholder`, an `assert` field the query doesn't select, a non-array `in` — puts the enrollment in the held state described below instead of guessing a verdict.

### Condition errors — held enrollments

When a template or step condition **errors** at fire time, the engine writes a `failed` log row whose message explains the state, and stops: the enrollment stays `active` with no scheduled job. That shape pages IT twice — the step-failure scan picks up the log row on the next 15-minute sweep, and the stuck-enrollment scan opens an `enrollment_stuck` alert once the wedge is 15 minutes idle.

**Held still counts as active.** A held enrollment blocks a new enrollment of the same contact in the same template scope (the duplicate-enrollment guard), and a workflow's `enroll_sequence` with `skip_if_enrolled: true` converges on it silently — resolve the hold before expecting re-enrollment to do anything.

**Repair paths:**

- **Recover** (the enrollment's *Recover stuck enrollment* button) re-places the **held step itself** — unlike every other recovery, which resumes at the *next* step — so the condition re-evaluates at fire. This is the fix for transient errors (a DB blip) and data errors you've since corrected. The step is placed by its own timing rule counted from now, not fired immediately; use *fire-next* after Recover to send sooner. If the condition is still broken it holds and alerts again.
- **Cancel** the enrollment, when it shouldn't run at all.
- **Skip past the held step**: `POST /sequences/enrollments/:id/recover` with body `{"skip_held_step": true}` logs the held step as skipped (`held_step_skipped`) and resumes from the next step. API-only — there is no button.

**A broken condition on a published version cannot be fixed in place.** Condition edits are *structural* changes, so publishing with migrate-in-flight is refused — and migration only repoints current-version enrollments anyway. Fix the condition on the draft, publish, and handle the held enrollment with cancel or `skip_held_step` (re-enrolling picks up the new version). The **preview** panel evaluates conditions tri-state too and flags an erroring condition in red before you publish — run it.

### Fire guard syntax

Time-based, no DB query. Currently only one guard:

```json
{ "min_hours_before_appt": 24 }
```

Skip the step if `trigger_data.appt_time` is fewer than N hours away. Use this on later steps of a pre-appointment sequence — "don't send the 24h reminder if we're already inside 24h."

If `trigger_data.appt_time` is missing, the guard fails open (returns true) and the step fires.

### Error policies

```json
{ "strategy": "retry_then_abort", "max_retries": 2, "backoff_seconds": 30 }
```

- `ignore` (default) — log and continue
- `retry_then_ignore` — retry up to `max_retries`, then continue if still failing
- `abort` — cancel the enrollment immediately
- `retry_then_abort` — retry, then cancel if still failing

`abort` and `retry_then_abort` set `cancel_reason = "step_N_failed"` on the enrollment.

See [08-error-policies.md](08-error-policies.md) for full details.

### Cascading template match

When enrolling via `POST /sequences/enroll` with `template_type`, the engine ranks every active template of that type and picks the highest scorer. Cascade structure is per-type, declared in `sequence_template_types.priority_fields` — an ordered list of `trigger_data` keys, most-specific first.

**Scoring.** For `priority_fields` of length N, each matched filter at position `i` contributes `2^(N-1-i)`. A template's filter for a given field is **wildcard** when absent or null in `filters` JSON (score 0, never disqualifies) and **specific** when set to a value — must equal `triggerData[field]` or the template is disqualified. If the trigger lacks a value for a field a template has set, that template is disqualified. Qualified templates sort by `score DESC, id ASC`; ties go to the lowest id. Throws if no template qualifies.

```js
await apiSend("/sequences/enroll", "POST", {
  contact_id:    456,
  template_type: "pre_appt",
  trigger_data:  {
    appt_id:    123,
    appt_time:  "2026-03-20T14:00:00Z",
    // cascade fields — flatten into trigger_data:
    type_key:   "ss",
    appt_type:  "Strategy Session",
    appt_with:  2
  }
});
```

The cascade fields (`type_key`, `appt_with`, etc.) are passed inside `trigger_data`. The engine reads them from there — there is no separate `filters` arg or top-level body field.

**Keys, not labels (U5).** `pre_appt` and `no_show` lead their `priority_fields` with `type_key` — the `calendar_item_types` registry key, listed by `GET /api/calendar-types`. `appt_type` is still in both lists and still legal in `filters`, for one release, but no shipping template filters on it: a label carries no identity (the Initial Strategy Session has four live spellings) and a filter on one will miss every booking made under another. See *Keys vs labels* in chapter 15.

**The disqualify rule is why this matters.** A template with a **specific** filter and **no** corresponding value in `trigger_data` is disqualified outright — not scored low, not skipped. So an enrollment site that stops flattening `type_key` does not degrade the match; it silently hands every appointment to the generic fallback. `apptService` flattens it at both sites (`createAppt` → `pre_appt`, `markNoShow` → `no_show`), and that is a load-bearing pairing with the filters, not a convenience.

A worked cascade example with multiple templates and trigger shapes lives in **cookbook §3.5** (`manual/03-YisraFlow/13-cookbook.md`).

**Template `filters` validation.** `POST` and `PUT /sequences/templates` reject `filters` keys not in the type's `priority_fields` (`validateTemplateFilters` in `lib/sequenceEngine.js`). Type-less (ID-only) templates can't have filters at all.

**Editing types.** The Sequences tab → **Manage Types** button opens an in-page editor (no separate sub-page) backed by `/api/sequence-types`. Removing a key from a type's `priority_fields` is rejected 409 if any template of that type still references it in `filters`.

### Direct enrollment by template ID

For ad-hoc templates that don't fit the type-cascade pattern, you can enroll by exact template ID:

```js
await apiSend("/sequences/enroll", "POST", {
  contact_id:   123,
  template_id:  42,
  trigger_data: { source: "import" }
});
```

This bypasses cascade matching entirely. `template_type` cannot also be set in this mode (400 if both are provided).

**Validation rule:** exactly one of `template_type` or `template_id` must be provided. Empty strings, whitespace-only strings, and both-set all return 400.

### Duplicate-enrollment guard

`_enrollWithTemplate` rejects a new enrollment if an active one already exists for the same `(contact_id, template_id, appt_id, signing_request_id)`. The `appt_id` discriminator is what makes appt-scoped types (`pre_appt`, `iss_intake`) work correctly — two different appts for the same contact need two independent enrollments under the same template, and the guard allows that. The check uses MySQL's NULL-safe `<=>` operator, so contact-scoped types with no `appt_id` in `trigger_data` (NULL column value) still get contact-level dedup: `NULL <=> NULL` is true. `signing_request_id` (from `trigger_data.signing_request_id`) works the same way for e-sign reminder sequences: one client with two live signing requests holds two independent enrollments.

Trying to enroll twice for the same key throws `Contact N is already enrolled in sequence "name"` (suffixed ` for appt M` or ` for signing request M`), with `err.code = 'ALREADY_ENROLLED'` and `err.enrollment_id`. In-process callers that want "already enrolled" to be a no-op key on `err.code`, never the message — a workflow's `enroll_sequence` with `skip_if_enrolled: true` does exactly that. Over HTTP `POST /sequences/enroll` answers a duplicate **409** `{error: "Failed to enroll contact", message, code: "ALREADY_ENROLLED", enrollment_id}`. The other named refusals carry a `code` too: `NEVER_PUBLISHED` and `EMPTY_SEQUENCE` (409), `ENROLL_BUSY` (503 — another enrollment for the same contact, sequence and appointment / signing request held the enrollment lock for more than 5 seconds; nothing was enrolled, try again), and `SCHEDULING_FAILED` (500, with `enrollment_id` — see the `delay.at` note above). Any other failure is a 500 with no `code`. The route also takes an optional `Idempotency-Key` header: repeating the key replays the first enrollment (`replayed: true`) instead of enrolling again.

### Cancellation hooks

Call `cancelSequences()` (or `POST /sequences/cancel`) from any event that means "the reason this sequence started no longer applies":

| Event | Template type to cancel | Reason |
|---|---|---|
| New appointment booked | `no_show` | `new_appointment_booked` |
| Appointment attended | `no_show` | `appointment_attended` |
| Incoming SMS from contact | `no_show` | `incoming_sms` |
| Incoming email from contact | `no_show` | `incoming_email` |
| Contact manually resolved | any | `manual` |

Cancellation marks the enrollment `cancelled`, sets `cancel_reason`, and marks any pending/running `scheduled_jobs` for that enrollment as `failed` (preserves audit trail rather than deleting). Running jobs that finish after cancellation will see `enrollment.status = 'cancelled'` on their next check and exit cleanly.

```js
await apiSend("/sequences/cancel", "POST", {
  contact_id:    123,
  template_type: "no_show",
  reason:        "new_appointment_booked"
});
```

Omit `template_type` to cancel **all** active sequences for the contact.

### Appt-scoped cancellation — `cancelByApptId`

For sequences whose lifetime is bound to a single appointment (the `pre_appt` and `iss_intake` types ship this way), use `cancelByApptId` instead of contact-level `cancelSequences`. It cancels every active enrollment whose `appt_id` matches — across all template types — without touching enrollments tied to other appts for the same contact.

```js
// In services/apptService.js, called from markAttended/markNoShow/cancelAppt/rescheduleAppt:
await seq.cancelByApptId(db, apptId, 'appointment_cancelled');
// returns { cancelled: N, enrollmentIds: [...] }
```

The lookup is indexed on `sequence_enrollments.appt_id` (real column, populated at enrollment-INSERT time from `trigger_data.appt_id`) — O(1) per cancellation, no JSON_EXTRACT scan.

Use `cancelByApptId` (not `cancelSequences`) for any sequence type whose enrollments carry an `appt_id` in `trigger_data`. Use `cancelSequences` only for genuinely contact-scoped types like `no_show`.

### `webhook` step (first-class HTTP)

For sending an HTTP request out from within a sequence, prefer the dedicated `webhook` action type over wrapping a fetch in `custom_code`. It supports credential injection from the shared `credentials` table, validation at save time, and clearer config shape than a generic `internal_function` call.

```json
{
  "step_number": 3,
  "action_type": "webhook",
  "action_config": {
    "method": "POST",
    "url": "https://hooks.zapier.com/hooks/catch/123/abc/",
    "credential_id": 5,
    "headers": {},
    "body": {
      "contact_id":    "{{trigger_data.contact_id}}",
      "template_name": "{{trigger_data.template_name}}",
      "step": 3
    },
    "timeout_ms": 15000
  },
  "timing": { "type": "business_days", "value": 2, "timeOfDay": "10:00" },
  "error_policy": { "strategy": "retry_then_ignore", "max_retries": 2, "backoff_seconds": 60 }
}
```

Placeholders in `url`, `headers`, and `body` go through the universal resolver before dispatch. `credential_id` references the shared `credentials` table; the same rows YisraHook HTTP targets use.

With a `credential_id`, a placeholder in `url` fills in one piece of the address. In the path, the value cannot be empty and cannot contain `/`, `?` or `#`; in a query value, it cannot contain `&` or `#`, nor `?` when the address has a placeholder in its path. Otherwise the step fails and nothing is sent.

Without a `credential_id`, the step cannot call a private or internal address: it fails with "This address is not allowed: private and internal addresses are refused." and nothing is sent, also when a public address redirects to one.

**Save-time validation:**
- `url` required, parse-checked if literal (no `{{}}`)
- `method` optional, one of `GET`, `POST`, `PUT`, `PATCH`, `DELETE`. Default `POST`.
- `credential_id` optional; positive integer, FK-checked
- `headers` optional; JSON object
- `body` optional; JSON object
- `timeout_ms` optional; positive integer ≤ 120000. Default 30000.

**Not retry-idempotent.** Each retry fires a fresh HTTP request. Receivers must tolerate duplicate delivery on retry. There is no `no_retry: true` flag yet.

### `start_workflow` step (first-class workflow start)

For escalating a sequence into a multi-step branching workflow:

```json
{
  "step_number": 4,
  "action_type": "start_workflow",
  "action_config": {
    "workflow_id": 12,
    "init_data": {
      "contact_id": "{{trigger_data.contact_id}}",
      "case_id":    "{{trigger_data.case_id}}",
      "source":     "sequence:no_show_followup:step_4"
    },
    "tie_to_contact": true
  },
  "timing": { "type": "business_days", "value": 3, "timeOfDay": "09:00" },
  "error_policy": { "strategy": "retry_then_abort", "max_retries": 1, "backoff_seconds": 30 }
}
```

With `tie_to_contact: true` (default), the started workflow's `contact_id` column is stamped with `enrollment.contact_id`, so the workflow appears on that contact's Automations tab even if the workflow template has no `default_contact_id_from`. The run also takes the enrollment's appointment (`appt_id`) unless the workflow's own Appointment box finds one in `init_data` — so `{{firm.X}}` and `{{staff.X}}` in its steps speak for the same brand and provider as the sequence's own messages.

To untie (e.g. fire a workflow about the spouse rather than the enrolled contact):
```json
{
  "tie_to_contact": false,
  "contact_id_override": "{{trigger_data.spouse_contact_id}}"
}
```

Leave `contact_id_override` empty to fall through to the workflow template's own `default_contact_id_from` setting.

**Save-time validation:**
- `workflow_id` required, positive integer, FK-checked
- `init_data` optional; JSON object
- `tie_to_contact` optional; boolean. Default `true`.
- `contact_id_override` optional; string, number, or null

**Retry semantics — retry-safe.** If the step fires, the INSERT succeeds, but then the job is retried (process-jobs claim fails afterward and the job goes back to `pending`), the retry checks `sequence_step_log.output_data` for a prior `workflow_execution_id` on this `(enrollment, step_number)`. If found and the execution still exists, it reuses it — no duplicate execution row.

### Example: pre-appointment + ISS intake sequences (production)

The appointment reminder system uses **two cooperating sequence types** instead of one workflow:

**`pre_appt`** (`priority_fields = ["type_key", "appt_type", "appt_with"]`) — appt-time-anchored reminders for every new appt. Enrolled from `apptService.createAppt`. Three templates ship:
- `pre_appt — 341 Meeting` (`filters.type_key = 'meeting_341'`) — 6PM day-before client SMS + 10-min-before client SMS (both with trustee Zoom link), 3-min-before staff alert
- `pre_appt — Initial Strategy Session` (`filters.type_key = 'iss'`) — 24h-before client SMS, 3-min-before alert to `appt_with`, 3-min-before alert to RG, 3-min-before Clio Grow inbox webhook. Omits a 2h step — `iss_intake` step 8 owns that slot for ISS.
- `pre_appt — Fallback (generic)` — 24h-before, 2h-before, 3-min-before. Matches any non-341, non-ISS appt.

**`iss_intake`** (`priority_fields = ["appt_with"]`) — enrolled only when `appt_type === 'Initial Strategy Session'`, in addition to `pre_appt`. Single fallback template with 9 steps in Shape-A paired-conditional design: each timing slot has an "intake not submitted" step and an "intake submitted" step on opposite `case_intake_form is_null` conditions. Exactly one of each pair fires.

```
Slot 0 — Step 1: Welcome (always fires)               delay { at: welcome_at }
Slot 1 — Step 2: Intake request (if not submitted)    delay 11 min after slot 0
         Step 3: "thanks for filling early" (if submitted)    immediate after step 2
Slot 2 — Step 4: 12h nag (if not submitted)           delay { at: reminder1_at }
         Step 5: "looking forward" (if submitted)     immediate after step 4
Slot 3 — Step 6: 24h nag (if not submitted)           delay { at: reminder2_at }
         Step 7: friendly check-in (if submitted)     immediate after step 6
Slot 4 — Step 8: 2h-before "we can't wait" (if submitted)     before_appt_fixed 2h
         Step 9: 20-min final nag (if not submitted)  before_appt_fixed 0.334h + fire_guard 0.05h
```

**Why step 8 is ordered before step 9** (despite firing 100 min earlier in wall-clock time): when an "a" variant skips because its condition fails, the engine schedules the next step from current time using its own timing. If step 9 were first and fired at 20-min-before, step 8's timing would then resolve relative to "now" and land in the past — firing immediately rather than 2h before. Step 8 first means step 8 fires at 2h-before (or skips), then step 9 fires at 20-min-before (or skips) — correct ordering for both branches.

**Lifecycle:**
- `apptService.createAppt` pre-computes timing ISOs (`welcome_at` via `calendarService.nextFriendlyTime`, `reminder1_at` / `reminder2_at` with cap-at-4PM + skip-Sat rules) and trustee link, packs them into `trigger_data`, calls `seq.enrollContact(db, contactId, 'pre_appt', triggerData)` and (if ISS) `seq.enrollContact(db, contactId, 'iss_intake', triggerData)`.
- `markAttended` / `markNoShow` / `cancelAppt` / `rescheduleAppt` / `rescheduleLater` all call `apptService.cancelApptAutomation(db, apptId, reason)` which calls `seq.cancelByApptId`. Tears down both enrollments atomically.
- Reschedule cancels both old enrollments and the new `createAppt` re-enrolls fresh — the intake-drip restarts. Acceptable per "if they rescheduled, they're engaged" reasoning; revisit if it becomes annoying.
- The `pre_appt` templates carry a template-level `condition` asserting `appts.appt_status = 'Scheduled'` — third line of defense if a cancel hook is ever missed.

### Example: no-show sequence template

```json
{
  "name": "No-Show Follow-Up",
  "type": "no_show",
  "condition": {
    "query":  "SELECT appt_status FROM appts WHERE appt_id = :appt_id",
    "params": { "appt_id": "trigger_data.appt_id" },
    "assert": { "appt_status": { "in": ["No Show", "Canceled"] } }
  }
}
```

| # | Timing | Action | Notes |
|---|---|---|---|
| 1 | `immediate` | SMS — "We missed you today..." | |
| 2 | `delay 2h` | SMS — "We'd love to reschedule..." | |
| 3 | `next_business_day 13:00 ±30min` | SMS — "Reaching out one more time..." | Random jitter so all enrolees don't fire at exactly 1:00pm |
| 4 | `next_business_day 10:00` | Email — follow-up with intake link | |
| 5 | `next_business_day 09:00` | Task — manual follow-up call | |

**Enrolled when an appt is marked No Show:**
```js
await apiSend("/sequences/enroll", "POST", {
  contact_id:    456,
  template_type: "no_show",
  trigger_data:  { appt_id: 123, appt_time: "2026-03-20T14:00:00Z", enrolled_by: "appt_handler" }
});
```

**Cancelled when a new appt is booked, the contact replies, or someone marks them resolved.**