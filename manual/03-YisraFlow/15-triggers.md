# 15 — Trigger System

> **Staff recipients and assignees come from settings, never a hardcoded person.** Use the setting placeholder (setting.KEY, with .id, .email, .phone or .name for staff settings) or the user placeholder user(PATH).FIELD in an action's params mapping: any value containing double curly braces is a template — see [chapter 17](17-settings-and-staff-in-automations.md).

## For operators

Every other subsystem in YisraFlow waits to be *told* to run: a hook receives a webhook, a scheduled job hits its time, someone starts a workflow. The Trigger System is the one that watches YisraCase itself. When an appointment is marked attended, a contact's phone number changes, a checklist finishes, an e-sign comes back signed — the system announces it, and any rule you've written for that announcement fires.

That announcement is called an **event**. A **rule** says "when *this* event happens, and *these* things are true about it, do *that*."

A rule has four parts:

1. **Event** — which announcement to listen for (`appt.attended`, `case.updated`, …)
2. **Match** — should this particular one count? (only Consultations; only when the docket changed)
3. **Transform** — reshape the event into what the actions need (usually: leave it alone)
4. **Actions** — what to do, in order (advance a stage, start a workflow, enroll a sequence, call a hook)

You'd reach for a trigger rule when something *inside* the system should cause something else inside the system, and you want it visible and editable rather than buried in code. The four seeded rules are exactly this shape — "consult booked → move the case to consult_booked" used to be the kind of thing that lived in a service file.

You wouldn't reach for one when:
- The cause is external — that's a **Hook** (chapter 9)
- The cause is a clock — that's a **Scheduled Job** (chapter 4)
- You need several steps with branching — write a **Workflow** and have the rule start it

**In `automationManager.html` → Triggers tab**, rules are listed on the left grouped by event. Each shows its action count, how many times it has matched, and — in red — how many times it has errored. Click one to edit it. The **Executions** tab is the log: every event the system processed, whether any rule matched, and what happened.

When a rule doesn't fire when you expected:

1. Open the **Executions** tab and filter to the event type. Is the event there at all? If not, the mutation that should have announced it may be one of the ones that bypasses the announcement (see *What bypasses each event* below).
2. Found the event with status `no_match`? Your conditions didn't match this one. Open it, press **Test / dry run**, and you'll see each active rule and whether it matched.
3. Status `no_match` with a `skipped_cooldown` warning in the outcomes? The rule matched but was inside its **Min interval** window.
4. Status `partial` or `error`? The rule matched and an action failed. The outcomes JSON names which one and why.
5. Rule never appears at all? Check it's **Active**, and that its event is the one actually firing.

Two things worth knowing before you write your first rule:

- **A rule with no conditions matches everything.** That's a real, supported choice (one of the seeded rules uses it), so the editor makes you confirm it out loud when you save.
- **"Run live" on the Executions tab really runs.** It replays a recorded event through the engine and fires real actions — real SMS, real stage moves. The dry run next to it is the safe one.

---

## Technical reference

### Files

```
lib/domainEvents.js                 emit() — envelope builder, queue write, ALS loop guard
lib/domainEventDrain.js             The drain — claims a queued event and walks the rule tree
routes/process_jobs.js              POST /process-domain-event/:id + the 60s fallback pass
services/triggerService.js          Engine: registry, match, transform, dispatch, CRUD
routes/api.triggers.js              REST surface
public/automation/triggers.html     UI (iframed tab in automationManager.html)
public/automation/matchBuilder.js   Shared condition-tree builder (also used by the ingest pages)
lib/internal_functions/system.js    sweep_trigger_executions — retention; emit_stage_aged — nightly case.stage_aged emitter
lib/internal_functions/events.js    sweep_calendar_missed — nightly deadline sweep (calendar.resolved, resolution 'missed')
                                    emit_calendar_approaching — nightly calendar.approaching emitter (reminders)
```

Emission sites live in the services that own each mutation — `apptService`, `contactService`, `caseService`, `pipelineService`, `formService`, `esignWebhookService`, and `routes/api.checklists.js`.

### How an event reaches the engine — split-phase dispatch

`emit()` **does not evaluate anything**. It writes the envelope to
`domain_event_queue` and rings a Cloud Tasks doorbell — two cheap operations —
and returns. The rule tree is walked later by `lib/domainEventDrain.js`, running
inside a request: `POST /process-domain-event/:id`, with the 60-second
`/process-jobs` cron as the fallback sweep.

```
service mutation
  └─ domainEvents.emit()          fire-and-forget, never throws
       ├─ INSERT domain_event_queue     ← the scheduling authority
       └─ Cloud Tasks doorbell          ← just a nudge; safe to lose
                                   ↓
            POST /process-domain-event/:id   (or the 60s cron pass)
              └─ domainEventDrain.processEvent()
                   └─ triggerService: match → transform → dispatch
```

**Why it is split.** Cloud Run allocates CPU *per request*. The engine used to
run in the detached tail after the response, where wall time is real work plus
however long until the instance is granted CPU again — unbounded. One execution
lost a rule's transform (about 8ms of actual work) to a 200ms ceiling that way.
Moving evaluation into its own request removed the exposure: a correctness risk
(tree aborted mid-flight, audit rows silently missing) became a bounded latency
risk — worst case roughly 60 seconds until the cron picks it up, with no loss.

**The queue row is the authority, the task is a doorbell.** Same invariant as
`scheduled_jobs` vs `lib/taskQueue.js`: if the doorbell never arrives the event
is still queued and the cron still drains it. Nothing is lost by a dropped task.

**What this means when you are debugging a rule that "didn't fire":**

- A rule firing up to a minute late is normal, not a bug — check
  `domain_event_queue` before assuming the rule didn't match.
- The `INSERT` + doorbell still run in the detached tail, because `emit()`'s
  fire-and-forget contract is unchanged and almost every call site ignores the
  returned promise. Two operations is not an unbounded tree, and the doorbell
  degrades to the cron.
- The loop guard survives the split. `depth` and `chain` are built by `emit()`
  and persist *with* the envelope; the drain re-establishes the ALS scope from
  them before walking the tree, so depth-capping is unaffected. The shared
  `counters` object cannot survive serialization, so the dispatch budget rides
  in `domain_event_queue.dispatches`, correlated by `root_id`.

### The envelope

Every event is normalized into one shape before any rule sees it. Rule conditions, transforms, and action params all address it by dot-path.

```js
{
  event:      'appt.attended',     // dot-namespaced type
  ts:         '2026-08-17T14:22:05.331Z',
  depth:      0,                   // trigger-chain depth (see Loop guard)
  chain:      [],                  // trigger_rules.id path that led here
  source:     'manual',            // 'manual'|'system'|'client'|'booking'|'automation'|… or null
  actor:      { user_id: 6 },      // or null when the writer doesn't know who
  contact_id: 412,                 // promoted to the top level for uniform paths
  case_id:    '7XK4MQ2R',          //   (both are also trigger_executions columns)
  data:       { …row snapshot AFTER the mutation… },
  changes:    { case_number: { from: '', to: '24-31852' } },   // update-class events only
  extra:      { prior_status: 'Scheduled' }                     // per-event specifics
}
```

Notes that matter when authoring:

- **`changes` only appears on update-class events** (`contact.updated`, `case.updated`). `changes.<column>` existing at all means that column changed — `{ "path": "changes.case_number", "op": "exists" }` is the idiomatic "did the docket change" rule. `.from` / `.to` carry the values.
- **Any column works in `changes`,** not just the ones in the field picker. The picker is a discovery aid; use **Custom path…** for anything else.
- **Custom fields ride the envelope as their own `cf_*` keys** — `data.cf_referral`, `changes.cf_referral.to` — exactly like a real column, because each active one IS a column on the table. The raw `custom` bag never travels, on purpose: it is stripped by name, so `data.custom` is always absent and a rule must name the field. `data.cf_x` is the value the record now holds on both entities; `changes.cf_x.to` is the value just written and is the safer thing to match when you mean "was set to". See [Custom Fields](../05-Subsystems/13-custom-fields.md).
- **`case_id` is a string** (opaque 8 chars), and `''` normalizes to `null` so `exists` behaves.
- **Dates are ISO strings.** The pool hands back `Date` objects; the envelope serializes them so that what you match against and what you see in a sample are the same text.
- **Secrets are stripped.** `contact_ssn`, `contact_token`, `portal_session_version`, plus any key ending `_token` / `_secret` / `_password` / `_pin` / `pin_hash` / `api_key`. Envelopes persist for 30–90 days and are readable by any staff token — they must not replicate credentials.
- **`actor` is `null`, not `{user_id: 0}`, when the writer didn't pass one.** "The system did it" (user 0, the automation pseudo-user) and "we don't know who did it" are deliberately distinguishable. Filter defensively.

### Event catalog

The authoritative list is `EVENT_TYPES` in `services/triggerService.js` — it carries each event's field catalog and feeds both the UI picker and create-rule validation. Adding an event = an `emit()` call in a service + a registry entry. Both are code, one deploy.

| Event | Fires from | What bypasses it |
|---|---|---|
| `appt.created` | `apptService.createAppt` — every caller (API, booking, workflows, reschedule successors) | direct `appts` INSERTs |
| `appt.attended` | `apptService.markAttended` | direct status writes |
| `appt.no_show` | `apptService.markNoShow` | — (note: the no_show pipeline advance is hardcoded *inside* markNoShow; don't duplicate it as a rule) |
| `appt.cancelled` | `apptService.cancelAppt` | — |
| `appt.rescheduled` | `apptService.rescheduleAppt`, for the OLD appt | the successor separately fires `appt.created` with `extra.hook_event='rescheduled'` |
| `appt.reschedule_later` | `apptService.rescheduleLater` | — |
| `calendar.scheduled` | `apptService.createAppt` (beside `appt.created`); `eventService.createEvent`; `eventService.updateEvent` on a reopen back to `Scheduled` | a `createEvent` **dedupe hit** — no row was written, so nothing was scheduled |
| `calendar.rescheduled` | `apptService.rescheduleAppt`, for the OLD appt; `eventService.updateEvent` when the date/time/all-day moved **and** the row is still live | a PATCH that moves the date *and* cancels emits only `calendar.cancelled`; event supersession has no writer until U6/U7 |
| `calendar.cancelled` | `apptService.cancelAppt`; `eventService.cancelEvent`; `eventService.updateEvent` on a transition to `Canceled` | — |
| `calendar.resolved` | `apptService.markAttended` / `markNoShow`; `eventService.completeEvent`; `eventService.updateEvent` on a transition to `Completed` | `rescheduleLater` — the slot was freed, not resolved |
| `contact.created` | `contactService.createContact` — intake, orphan-adopt, API | direct `contacts` INSERTs |
| `contact.updated` | `contactService.updateContact`, only when something actually changed | **any direct SQL writer that bypasses updateContact** |
| `case.created` | the intake case-create route and the petition-filing branch (the two case INSERT sites); `source` distinguishes `intake` / `petition` | — |
| `case.updated` | `caseService.updateCase` — detail form, docket adopt, court-review adopt, and the `update_case` internal function | **court executor field writes, the 341 pointer, the dropbox path** — deliberate |
| `case.stage_advanced` | `pipelineService.advanceStage`, every REAL advance | guard-skips and same-stage no-ops don't fire |
| `case.contact_linked` | `caseService.addCaseContact` | the intake/petition routes' direct `case_relate` INSERTs at creation (`case.created` covers those) |
| `case.contact_unlinked` | `caseService.removeCaseContact`, when a row was actually removed | — |
| `form.submitted` | `formService.submitForm`; `extra.surface` = `internal` \| `external` | — |
| `video.played` | `videoService.recordPlayed`, the first time a view presses play | **a viewer without a `?ct=` link** (below), an excluded view, a direct `video_views` write |
| `video.completed` | `videoService.recordProgress`, the first time a view reaches 90% really played | the same; dragging the bar to the end never reaches it |
| `video.cta_clicked` | `videoService.recordCtaClick`, the first time a view clicks a given button; `extra.label` = the button | the same; repeat clicks count in the stats and fire nothing |
| `esign.status_changed` | `esignWebhookService.processStatusChange`, on real transitions (webhook or reconciliation — `source` distinguishes) | — |
| `checkitem.completed` | `PATCH /checkitems/:id` on a transition to complete | idempotent re-saves don't fire |
| `checklist.completed` | item status change or item deletion that completes the list | — |
| `case.stage_aged` | **synthetic** — the nightly `emit_stage_aged` job (13:00 UTC / 9am Detroit), not a mutation | already-stale-at-import cases (grace window); terminal stages; `Closed`/`Concluded` cases |
| `calendar.approaching` | **synthetic** — the nightly `emit_calendar_approaching` job, not a mutation | types with no `approaching_offsets` (i.e. all of them until somebody sets one); past-dated items; superseded / non-Scheduled rows |

#### The `calendar.*` family (Unified Events U4)

Four names, **two sources, one payload shape**. `data.source` is `'appt'` or
`'event'`; everything else — `type_key`, `kind`, `starts_at`, `state`,
`resolution`, `link_type`/`link_id`/`docket` — is identical in structure whether
the row came from `appts` or `events`. That is the point: a rule that wants
"any 341, however it was booked" filters `data.type_key` and stops caring which
table it lives in.

Three things to know before writing a rule on one:

- **They are ALIASES, not replacements.** Every `appt.*` name above still fires,
  with its envelope untouched. A booking emits `appt.created` *and*
  `calendar.scheduled`. Bind one or the other, not both, or your action runs
  twice. The `appt.*` names are retired in a later slice, not this one.
- **`data.status` is raw; `data.state` and `data.resolution` are the model.**
  An attended appt and a no-show are both `calendar.resolved`, distinguished by
  `data.resolution` (`attended` / `no_show`). A completed deadline resolves
  `met` (or `missed` from the nightly sweep, or `moot`), a completed hearing
  `held`. Since U6a every event completion and cancellation writes
  `events.event_resolution`, so the value is stored, not derived. Filter the
  resolution, not the status.
- **A rescheduled event fires `calendar.rescheduled` for the OLD row**
  (`extra.via = 'supersede'`, `extra.superseded_by` = the new event id,
  `data.state = 'superseded'`), after the new row fired its own
  `calendar.scheduled`. A date edit in place still fires it with
  `extra.via = 'update'`. Filter `extra.via` if the difference matters.
- **`data.starts_at` is firm-local `YYYY-MM-DD HH:mm`**, or a bare
  `YYYY-MM-DD` when `data.all_day` is true. No seconds — deliberately, so an
  equality filter written from a sample matches.

`data.appt_type` and `data.event_type` are the old label under its old name,
carried for one release beside `data.label`. New rules should read `data.label`
(or better, `data.type_key`).

`data.title` is the item's own title (`events.event_title`, e.g. *Proofs of
Claims Due — Ariel Kramer (26-50408)*); it is null on appointment rows. A rule
that writes staff-facing text — a reminder task's title — should use it rather
than `data.label`, which on court-created events is the bare type key. The two
deadline-reminder rules on `calendar.approaching` do, and they link the task
to the event itself (`link_type: 'event'`), so the task opens the event, shows
on the case's Tasks tab, and is cleared when the event is resolved.

#### Keys vs labels (Unified Events U5)

A calendar item has two names. The **label** is free text a human typed — the
Initial Strategy Session has been booked under four spellings, one of them a
typo, two of them in concurrent use for two years. The **key** is a row in
`calendar_item_types`: one per activity, stable, and what every consumer now
matches on.

`GET /api/calendar-types` is the vocabulary — `?kind=meeting&active=1` for the
appointment types, no filter for all 34. Each row is `{ type_key, label, kind,
… }`; `kind` is one of `hearing | meeting | deadline | conference | other`, and
under the storage rule `kind='meeting'` lives in `appts` while everything else
lives in `events`.

Where the keys are now the binding:

| Consumer | Field | Example |
|---|---|---|
| trigger rules | `data.type_key` | `in ['iss','ss','consultation']` |
| sequence template filters | `filters.type_key` | `"iss\|ss\|ss_follow_up\|pre_filing"` |
| pipeline requirement `event` detector | `kind_or_type` | `["iss","ss","consultation"]` |
| booking views | `booking_views.type_key` | picked from the registry in the views manager |

`data.appt_type` still rides along on every `appt.*` envelope and
`filters.appt_type` is still a legal key — both for one release, so a rule or
template written the old way keeps working while the cutover settles. Neither
is where new work should go: the label carries no identity, and a filter on it
will miss every row booked under a spelling you did not think of.

**A key you do not recognise is not a bug.** An item whose type was never
registered stores `type_key` NULL and keeps its raw label; the read layer passes
that label through so nothing renders blank. Such a row will never match a key
filter — which is the intended behaviour, not a silent half-match.

**The bypass column is the important one.** `case.updated` not firing for court-executor writes is a design decision, not a gap: those writes are high-volume and machine-driven, and routing them through the event system would have made every docket sync a potential trigger storm. If you need to react to one of them, react to the thing that caused it instead.

`esign.status_changed` uses the **internal** status vocabulary — `sent`, `viewed`, `signed`, `declined`, `bounced`, `recalled`, `expired`, `reminded`. Filter `data.status equals "signed"` for completion; `data.provider_status` carries the raw provider string.

### The `video.*` events

These fire from a public page, so they only fire for a viewer who came by a `?ct=` link, which `recordView` stores as `video_views.contact_verified`. A rule might text a client or move their case, so a `?ca=` link with no token records as usual and fires nothing. Neither does an anonymous view, an excluded view, or a view from before this existed. The old `?c=` form is retired and opens anonymously.

**A `?ct=` link proves the link, not the person.** If a client forwards it, or staff open it from a sent message and press play, the event fires as that client. Excluding the view afterwards takes it out of the stats but doesn't undo anything a rule already did. Don't rest anything irreversible on these events alone.

There is no `video.open`: link scanners fetch a texted link seconds after it is sent, so an open says nothing about a person.

Each fires once per view, or once per button for a click. A client who opens the link twice is two views and fires twice. A click only fires for a button the video has, so `extra.label` is always one of its own labels. For once per client, add the condition `extra.first_for_contact` equals `true`: it is false when this contact already did the same thing with this video on an earlier view. For once per case, use `extra.first_for_case`, which asks the same about the view's case, so a client's second bankruptcy reads as first and a joint debtor's watch counts for the case. It is null on a view with no case. **Min interval** won't do either, because it is per rule, not per contact. The event's `case_id` is the case the link named, or otherwise a guess at the contact's Primary case ([how a view gets its case](../05-Subsystems/01-YisraVideo.md#linking-a-view-to-a-case)), and `first_for_case` is worked out on it. For a client with two active cases that guess can be wrong, so a rule that changes a case should run from links that carry `?ca=`.

Both flags count every earlier view, including ones from old `?c=` links, because a client who watched on one has watched.

The page's report waits for the event to be queued, so the event isn't lost when the viewer leaves. A failed lookup loses that event and raises a `video_event_lost` alert; the view itself is still recorded. To branch on watching later, say a day after sending the link, use the `video_watch_status` function in a workflow ([Internal functions](05-internal-functions.md#video-workflow-only)).

### Match modes

`conditions` (the builder) or `code`. Three rulings here are load-safety, carried verbatim from the email-ingest rule engine — do not soften them:

- **A broken rule never matches.** Unparseable JSON, a condition evaluator that throws, code that throws or times out — all log a warning and count as NON-match. A rule that is broken does nothing; it does not do something arbitrary.
- **NULL `match_config` on conditions mode is NON-match, not match-all.** The underlying `evaluateConditions(null, …)` returns true, which for an automation rule would silently fire on every event of that type.
- **An explicit empty condition list IS match-all**: `{"operator":"and","conditions":[]}`. That's the supported way to say "every one of these events," and the editor confirms before saving an active one.

Code mode runs in an isolated JavaScript engine (QuickJS) in a separate, throwaway process — not inside the server. The code is a function body: `input` is the event envelope, `return` gives the result (a match is true when the result is truthy; a transform must return an object). There is no `process`, `require`, `fetch`, timers, network or database, and **no `Intl`**: `toLocaleString` and friends ignore `timeZone` without any error, so compute firm-local (Detroit) times from the UTC value yourself. `console.log` / `console.warn` go to the server log. A body gets 15 s of wall time (`TRIGGER_CODE_TIMEOUT_MS`) and 64 MB; past either it fails — a match counts as non-match, a transform fails and the rule's actions don't fire. It fails the same way, with a "code sandbox busy" reason, if no sandbox frees up within 10 s because the server is saturated with other code — rare, logged and raised as a system alert; live events have a reserved share that hooks and editor tests cannot take. The editor's test-draft and the dry run use the same engine as live events, in their own (smaller) share.

**Code mode is open to all staff.** A `code` match or transform is author-supplied JavaScript, but it runs only in the isolated engine above, so any staff user may save a rule with one or test a code body in the editor's draft test (`test-draft`) — the same rule as a workflow's safe code step. Only an API key is checked: a key that writes or tests a code body needs the `automations.manage` capability in its scopes (403, "… from an API key require the automations.manage capability" otherwise). The dry run and Run live only run saved rules and take no code body.

### Transform modes

`passthrough` (default — actions receive the envelope unchanged), `mapper`, or `code`.

Mapper config is an array of mapping rules, each:

```json
{ "to": "output.key", "from": "envelope.dot.path", "transforms": ["lowercase"] }
{ "to": "note",       "template": "Stage: {{data.stage_key}}" }
{ "to": "type",       "value": "status" }
```

`from` / `template` / `value` are alternatives — one per rule. `transforms` is optional and applies the shared hook-transform library.

**A failed transform means the rule still counts as MATCHED but its actions do NOT fire.** Actions are never fed garbage. The failure lands in the execution row's warnings and counts as a failure in the row's final status. A mapper where *every* rule errored and nothing mapped is treated as a broken transform, not a partial one — a divergence from the ingest copy, which only warns.

### Action types

`workflow`, `sequence`, `internal_function`, `http`, and `hook`. All five dispatch through the same `lib/actionDispatchers.js` the hook and ingest systems use, except `hook`, which re-enters the YisraHook pipeline with the transformed envelope wrapped as `body` (so hook filter/transform paths work by their normal convention).

**Params-mapping conventions** (the `internal_function` grid, and anywhere else params are mapped):

| You write | You get |
|---|---|
| `case_id` | dot-path lookup into the transformed envelope |
| `data.type_key` | nested dot-path |
| `'consult_booked'` | single quotes = **literal string** |
| `$` | the whole transformed object |

Required config is validated at **write** time, not dispatch time — a rule that can only fail after a live event fired is a booby trap. `workflow_id`, `template_id`, `slug`, `function_name`, `url` are each checked when you save.

Action failures are isolated: one action failing does not abort the rest of that rule's actions, or any later rule.

### Testing a rule

Three tools, in increasing order of consequence:

- **Recent envelopes / test** (in the editor) — pulls real recorded envelopes for the event and evaluates your CURRENT unsaved editor state against one. Nothing dispatches, nothing is written. Click a field in the sample panel to insert it as a condition.
- **Test / dry run** (Executions tab) — evaluates all *saved active* rules against a recorded envelope. Reports match + transform per rule and what *would* fire. Nothing dispatches.
- **Run live** (Executions tab, red) — **replays the envelope through the full engine. Real actions fire. A new execution row is written.** Use it to re-drive a rule you just fixed against an event that already happened; be aware it will send whatever the actions send. Enter is bound to Cancel in that dialog on purpose.

Replay accepts an `execution_id` only. Raw envelopes were removed: they let any staff token synthesize e.g. a `case.stage_advanced` for an arbitrary case and drive its rules, bypassing the real route's authorization. A recorded envelope can't be forged. Replay resets chain scope (depth 0, empty chain) — it's a fresh manual invocation — and tags `extra.replayed_from` / `replayed_at`.

### Loop guard and dispatch budget

A rule action can cause a mutation, which announces an event, which matches a rule. Two independent limits bound that:

**Depth (`MAX_DEPTH = 4`)** bounds chain *length*. Every action dispatch runs inside an AsyncLocalStorage scope carrying `depth + 1` and the rule id appended to `chain`. An event arriving at depth ≥ 4 is dropped with a `depth_capped` execution row and an alert.

**Dispatch budget (50 per root event)** bounds total *work*. Depth alone doesn't stop fan-out: two rules with three re-emitting actions each can reach ~3⁴ dispatches from a single mutation without ever exceeding depth 4. The counter is shared by reference across the whole tree of one root event; actions past the budget return `skipped` and raise one grouped alert.

**Known limitation:** workflow steps deferred through `scheduled_jobs` (waits) resume on the job executor with a fresh ALS context, so depth resets to 0 for anything they mutate. Acceptable — deferred steps are throttled by the executor cadence and can't form a tight loop — but if you're building something recursive, gate on `source` or `chain` explicitly rather than trusting depth.

### Per-rule cooldown (`min_interval_s`)

Set **Min interval (seconds)** on a rule and it is suppressed when it matched within that window. `0` (default) = no throttle.

A cooldown-suppressed rule is **NOT matched**: no `match_count` bump, no `last_matched_at` refresh, no actions, no error metrics. It records a `skipped_cooldown` warning naming the rule, and the execution row lands as `no_match` if nothing else matched.

The "not matched" ruling matters for more than bookkeeping: if suppression re-armed the window, a rule under sustained event load would push its own cooldown forward on every event and could never fire again.

Suppression is a **skip, not a queue** — the event is gone; the rule does not fire late.

### `case.stage_aged` — the synthetic aging event

Every other event is a *mutation*. Absence — "docs still incomplete 7 days after intake" — is inexpressible by mutations, so a nightly job (**Stage Aged Emitter**, 13:00 UTC / 9am Detroit — deliberately in the human/outbound job band, not the overnight system band, because rules on this event send client-facing nudges; `emit_stage_aged` internal function) turns stage *age* into an event. No new engine concepts: rules on `case.stage_aged` match, transform, and dispatch like any other.

How to author against it:

- **Filter `data.threshold_days` `equals` N — never `>=`.** The ladder (default `3,7,14,30,60`, editable in the job's params) fires each rung **exactly once per stage entry**. A case that leaves a stage and comes back re-arms that stage's rungs (each entry is its own `case_stage_log` row, and the dedup keys on the row id).
- **It is forward-looking only.** A crossing fires only within a **grace window** (default 7 days) of happening. A case backfilled with a historical `entered_at` at 240 days in stage fires *nothing* — by design, or gradual backfill would deliver an indefinite trickle of nudge stampedes. Already-stale-at-import is a one-time triage report's job, not this event's.
- **Coverage = cases with pipeline history.** Today that's a handful; it grows on its own as intake-pipeline advances accrue. Terminal stages (`closed`, `dead_lead`) and `Closed`/`Concluded` cases never fire.
- **Days are whole 24-hour periods** (`TIMESTAMPDIFF(DAY, …)` in SQL), so "3 days" means ≥ 72 hours at the 13:00 run, not "3 calendar days." A daily job also means a crossing is caught up to ~24 hours late — in practice a "3-day" nudge lands 3–4 days after stage entry.
- **The ladder is sparse, not continuous.** With defaults (`3,7,14,30,60` + 7-day window) there is no rung in-window on days 21–29, 37–59, or 67+ — a case sitting in `docs` at day 45 is generating no signal, by design. Widen the ladder in the job's params if a gap matters.
- `source` is `system`, `actor.user_id` is `0`. `extra.stage_log_id` carries the dedup key. `data` carries `stage_key`, `days_in_stage`, `threshold_days`, `template_id`, `case_type`/`subtype`, `status_label`, `entered_at`.

Operational notes: the claim table is `case_stage_aged_emitted` (`INSERT IGNORE` on `(stage_log_id, threshold_days)` — atomic, safe under overlap or manual re-runs). Emissions are awaited inside the job and each is its own **root** event with its own 50-dispatch budget; the job's own bounds — `max_emissions` (default 200) and `max_runtime_ms` (default 8 min, kept inside the job runner's 15-minute stuck-job recovery) — stop the run before claiming, alert when hit, and leave the remainder unclaimed to retry the next night while still in-window. `emit_stage_aged` also takes `dry_run: true` (via apiTester) to list would-emit crossings without claiming or emitting. After a rung passes its grace window unfired (job dead > 7 days), that nudge is permanently skipped — the job-failure alerting is the backstop.

A sibling event keyed on *activity* rather than stage age — `case.idle`, full coverage across all open cases today — is designed but not built; it needs a rolling-watermark dedup rather than a one-shot claim.

### `sweep_calendar_missed` — the nightly deadline sweep (Unified Events U6a)

The second synthetic job, same house pattern. A deadline nobody resolved is not a mutation either, so a nightly job turns *a deadline's date passing* into `calendar.resolved` with `data.resolution = 'missed'`: every `kind='deadline'` event still `Scheduled` (and not superseded) whose `event_date` is before the firm's local today is completed through `eventService.completeEvent({ resolution: 'missed', source: 'sweep' })` — so it gets the same log row, reminder-task cleanup and emit a hand-completion gets. No Google Calendar action. Rules bind `calendar.resolved` and filter `data.kind = 'deadline'` + `data.resolution = 'missed'` (`source` is `sweep`, `actor.user_id` is `0`).

Params, set on the scheduled job:

| param | default | meaning |
|---|---|---|
| `since` | **none — required** | Floor on `event_date` (inclusive, `YYYY-MM-DD`). The job refuses to run without it. |
| `max_rows` | 200 | Per-run cap, oldest first; the remainder is picked up next night. `capped` in the output says it hit. |
| `max_runtime_ms` | 20000 | Wall-clock bound; stops before the next row. |
| `dry_run` | false | Lists `would_mark` without writing or emitting (apiTester). |

**Why `since` has no default.** At the time the resolution writers shipped (2026-09-01) zero events had ever been Completed — staff had never marked a deadline met — so every one of the 30 past-dated Scheduled deadlines is *unknown*, not *missed*. A sweep with no floor would stamp `missed` on history it knows nothing about and fire 30 rules on the first night. Fred sets `since` in the job's params (proposed: `2026-09-01`, the ship date); rows before it stay Scheduled until a human resolves them.

Operational notes: "today" is computed in `FIRM_TZ` in the job and bound as a parameter — never `CURDATE()`, because the pool session runs in UTC and a deadline dated today is not missed until the firm's day is over. Idempotent by construction (a marked row leaves the population), so overlap or a manual re-run is harmless. Output: `{ scanned, marked, skipped, dry_run, since, today, capped, timed_out, wall_clock_ms, errors[] }`. A per-row failure is recorded in `errors` and does not stop the run. Scheduling it lives in data (Scheduled Jobs → `internal_function`, function `sweep_calendar_missed`, params `{ "since": "2026-09-01" }`, overnight band) — it is not created by deploy.

### `calendar.approaching` — the reminder event (Unified Events U8)

The third synthetic job, and the one that replaces "reminders" as a feature. There is no reminder subsystem: **a reminder is this event plus a rule you write.** The event says *the 7-day mark for this hearing has arrived*; whether that becomes a task, a client text, a staff email or nothing at all is a trigger rule's business.

Two pieces of configuration, in two places, and they are independent:

| Piece | Where | Says |
|---|---|---|
| `approaching_offsets` | YisraCase Config → **Calendar Types** → a type's editor | *when* the event fires for items of that type — e.g. `7, 1` = seven days out and again the day before. Empty = never. |
| the rule | YisraFlow → **Triggers** | *what happens* when it fires |

**Every type ships with no offsets**, so the job emits nothing until somebody sets one. Set the offsets and the event starts firing whether or not a rule is listening (harmless, just wasted rows) — so **create the rules first, then the offsets**.

Authoring notes:

- **Filter `data.offset_days` `equals` N — never `>=`.** Each configured rung is its own emission, exactly like `data.threshold_days` on `case.stage_aged`. A `>=` filter fires the same rule on every rung.
- **`data` is the ordinary `calendar.*` shape**, so a rule can filter `data.type_key`, `data.kind`, `data.link_type`, `data.starts_at` without caring whether the reminder is for an appointment or an event. Two extra paths: `data.offset_days` (the configured rung) and `data.days_until` (whole days from today to the item).
- **`days_until` usually equals `offset_days`, but not always.** A rung fires once its day has *arrived or passed*, so a job that missed a night still emits what it slept through, and an item booked inside its own longest offset fires the already-passed rungs on the next run (a hearing booked 2 days out with offsets `7, 1` emits `offset_days: 7` immediately). If a rule must only act on the nose, compare the two.
- **Deadlines, hearings, meetings and appointments all work** — the emitter reads both `events` and `appts`. Storage follows `kind` (§3.3.2), the reminder does not care.
- `source` is `system`, `actor.user_id` is `0`, `extra.via` is `approaching_emitter`.
- Give the rule's task action a **dedup key** if it creates one — the event is exactly-once, but a rule you edit and re-test is not.

Operational notes: the claim table is `calendar_approaching_emitted`, `INSERT IGNORE` on `(source, source_id, offset_days, item_date)`. `item_date` is in that key deliberately — **moving an item's date re-arms all of its rungs** for the new date, and the stale claim can never suppress them because it is keyed to a date the item no longer has. "Today" is firm-local (`FIRM_TZ`), never `CURDATE()`. The window is `[today, today + max(offset)]`, so past-dated items are invisible here — those belong to `sweep_calendar_missed`. Bounds: `max_emits` (default 200) and `max_runtime_ms` (default 20000) both stop the run *before* claiming and raise an alert, so the remainder simply goes out on the next run. `dry_run: true` (via apiTester) lists `would_emit` without claiming or emitting — **run it once after setting offsets for the first time.** It reads the claim ledger first, so rungs that already fired show up in `duplicates` rather than in `would_emit`; a dry run on a system that has been live for months lists only what is genuinely still pending. Output: `{ scanned, pairs_due, claimed, emitted, duplicates, skipped_capped, capped, timed_out, today, horizon, max_offset, types_configured, wall_clock_ms }`.

Scheduling lives in data, not in a deploy: Scheduled Jobs → `internal_function`, function `emit_calendar_approaching`, no params needed. Put it in the human/outbound band (alongside the Stage Aged Emitter) rather than the overnight system band — rules on this event send client-facing nudges.

Order of operations for turning reminders on:

1. Write the rule(s) on `calendar.approaching`, filtering `data.type_key` and `data.offset_days`.
2. Set `approaching_offsets` on the type in YisraCase Config.
3. `emit_calendar_approaching { "dry_run": true }` in apiTester — check `would_emit` looks like the items you expect.
4. Create the nightly scheduled job.

Example rule config — a task seven days before any Schedules Deadline:

```json
{
  "event_type": "calendar.approaching",
  "match": {
    "all": [
      { "path": "data.type_key",    "op": "equals", "value": "schedules_deadline" },
      { "path": "data.offset_days", "op": "equals", "value": 7 }
    ]
  },
  "actions": [
    {
      "type": "create_task",
      "params": {
        "task_title": "Schedules due {{data.starts_at}} — {{data.link_id}}",
        "task_to": 22,
        "task_due": "{{data.starts_at}}",
        "task_link_type": "case",
        "task_link_id": "{{case_id}}",
        "dedup_key": "approaching:{{data.source}}:{{data.source_id}}:{{data.offset_days}}"
      }
    }
  ]
}
```

The `dedup_key` is belt-and-braces: the claim table already guarantees one emission per rung per date, but a rule re-tested from the Triggers UI replays the envelope.

### Execution statuses

| Status | Meaning |
|---|---|
| `matched` | ≥1 rule matched, everything that ran succeeded |
| `partial` | ≥1 rule matched; some actions succeeded, some failed |
| `error` | ≥1 rule matched and **nothing** succeeded (all actions failed, or transforms failed) |
| `no_match` | rules exist for this event; none matched |
| `no_rules` | no active rules for this event type — kept only as sample stock, capped at 20 per event type per 7 days |
| `depth_capped` | dropped at the loop guard |

`partial` and `error` exist because a rule whose every action failed must not read as a green `matched` row. A failed transform counts as a failure: the rule was supposed to do something and did nothing.

The execution row is written **before** actions dispatch and finalized after. If the process dies or Cloud Run throttles mid-dispatch, the event was still recorded as seen.

### Per-rule history

Each matched rule of each execution also writes a `trigger_execution_rules` row — the **Recent runs** card in the rule editor reads these. `rule_name` is denormalized so the history survives the rule being deleted, and there is deliberately no FK to `trigger_rules` for the same reason. The FK to `trigger_executions` is `ON DELETE CASCADE`, so retention needs no separate pass.

Cooldown-skipped and non-matching events produce no history row — they were not runs. Look in the Executions tab for those.

### Retention

`sweep_trigger_executions` (internal function, driven by the daily **Trigger Executions Sweep** recurring job at 07:00 UTC):

- `no_match` / `no_rules` rows: kept **30** days (`keep_days`)
- everything else: kept **90** days (`keep_matched_days`)

Batched deletes, 5k per batch, 20 batches max per run, so a backlog drains across runs without a long-held lock. `trigger_execution_rules` rides the FK cascade.

### The seeded rules, as worked examples

**1. `appt.created` → "Consult booked → consult_booked"** — conditions mode: `case_id exists` AND `data.type_key in ['iss','ss','consultation']`. Passthrough transform. One `advance_stage` action with `stage: 'consult_booked'` and `only_from: 'lead,no_show,not_eligible_yet,not_interested,dead_lead,none'` — the `only_from` guard is what stops the rule dragging a mid-pipeline case backwards.

Before U5 this matched `data.appt_type in [Initial Strategy Session, Strategy Session, Consultation, Intial Strategy Session]` — four spellings, one of them a typo, because the label was the only identity available. Three keys replace the four labels: the typo is an `ingest_aliases` entry on `iss` and resolves at write time, so it never needs naming again.

**2. `appt.attended` → "Consult attended → consult_held"** — same shape, different target stage and `only_from` list.

**3. `appt.attended` → "341 attended → meeting_341"** — same event as rule 2, distinguished by `data.type_key equals 'meeting_341'` and gated `only_from: 'filed'`. Two rules on one event, ordered by position (10, 20); both are evaluated, so ordering is about action sequence, not exclusivity.

**4. `case.stage_advanced` → "Stage change → case log"** — the match-all example: `{"operator":"and","conditions":[]}`, deliberately every advance. Code transform composes the log text from `extra.from_stage`, `data.stage_key`, `data.status_label`, and `extra.note`, then a `create_log` action writes a `type='status'` row on the case. This is the one to read if you want to see the code-transform → params-mapping handoff end to end.

### Routes (full list in chapter 11)

| Route | Auth | Purpose |
|---|---|---|
| `GET /api/triggers/events` | jwt/api_key | Event registry + field catalogs |
| `GET /api/triggers/meta` | jwt/api_key | Registry + operators + action types + live target lists (one payload for the UI) |
| `GET /api/triggers/rules` | jwt/api_key | List rules (`?event_type`), actions nested |
| `GET /api/triggers/rules/:id` | jwt/api_key | One rule |
| `GET /api/triggers/rules/:id/history` | jwt/api_key | Recent runs of this rule (`?limit`, default 20, max 100) |
| `POST /api/triggers/rules` | jwt/api_key (an api_key + `automations.manage` for a code side) | Create (optional `actions` array) |
| `PUT /api/triggers/rules/:id` | jwt/api_key (an api_key + `automations.manage` when it touches a code side) | Partial update; `actions` if present REPLACES the set |
| `DELETE /api/triggers/rules/:id` | jwt/api_key | Delete rule + actions (history survives) |
| `GET /api/triggers/executions` | jwt/api_key | Log (`?event_type&status&case_id&contact_id&limit&before_id`) |
| `GET /api/triggers/executions/:id` | jwt/api_key | Full row — envelope + outcomes |
| `GET /api/triggers/samples/:event_type` | jwt/api_key | Recent envelopes for the field-discovery panel |
| `POST /api/triggers/test` | jwt/api_key | Dry run vs saved rules — nothing dispatches |
| `POST /api/triggers/test-draft` | jwt/api_key (an api_key + `automations.manage` unless both modes are non-code) | Evaluate an UNSAVED config vs one envelope — nothing dispatches |
| `POST /api/triggers/replay` | jwt/api_key | **LIVE** re-processing of a recorded envelope (`execution_id` only) |