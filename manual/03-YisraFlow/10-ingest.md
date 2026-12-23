# 10 — Email & Phone Ingest

> **Staff recipients and assignees come from settings, never a hardcoded person.** Use the setting placeholder (setting.KEY, with .id, .email, .phone or .name for staff settings) in a rule action's params mapping: any value containing double curly braces is a template that mixes event fields, settings and text, so a rule can email staff with no lookup — see [chapter 17](17-settings-and-staff-in-automations.md).

## For operators

Every email the firm sends or receives, and every call and text that touches a
firm number, arrives here first. Ingest is the front door: it records the event,
decides whether it deserves a log entry on the contact, and — separately — fires
any automation you've configured for it.

Two pipelines, identical in shape:

| | Email | Phone |
|---|---|---|
| Fed by | the mailbox worker, in-process (every mailbox as `mailbox-imap` — Admin → Mailboxes); HTTP adapters through `POST /api/email/ingest` | RingCentral / Quo phone events |
| Forensic record | `email_log` | `phone_event_log` |
| Management UI | More → Automations → **Email Ingest** | More → Automations → **Phone Ingest** |

The thing to understand before you touch anything: **there are three layers, and
they are independent.**

1. **Forensic** — the raw event is written down. Always. No rule can stop this.
2. **Suppression** — decides whether a *structured log entry* appears on the
   contact or case. A newsletter doesn't need to clutter a client's history.
3. **Automation** — decides what *happens*. Start a workflow, enroll a sequence,
   call a function, hit a webhook.

Layer 3 runs **whether or not layer 2 suppressed the log**. Suppressing a
notification from a court's mailer does not stop the rule that files it. This
catches people out, so it's worth saying twice: **suppression hides, it does not
cancel.**

### Which layer do I want?

- *"This mail is noise on the client's timeline."* → a **suppression** rule.
- *"When this mail arrives, do something."* → an **automation** rule.
- *"I want both."* → both. They're separate lists and don't interact.

### Reading the executions table

Every event writes exactly one execution row, whatever happened to it. The
status tells you which path it took:

| Status | Means | Email | Phone |
|---|---|---|---|
| `logged` | Wrote a structured log entry | ✓ | ✓ |
| `duplicate` | Seen before under this source — re-sent, or the same email through another mailbox; nothing re-ran | ✓ | ✓ |
| `skipped_suppression` / `suppressed` | A suppression rule matched; no log entry | ✓ | ✓ |
| `skipped_firm_to_firm` | Every address was on a firm domain | ✓ | — |
| `auth_failed` | Bad or missing source key | ✓ | — |
| `validation_failed` | Envelope didn't parse | ✓ | — |
| `error` | Something threw — usually a bad link id | ✓ | ✓ |

`duplicate` on email is normal and healthy: the same email reaching
YisraCase through a second mailbox, or as another recipient's copy of a court
notice (same Message-ID and subject — [Mailboxes](../08-Admin-Tools/08-mailboxes.md#folders)),
is stopped by the dedup precheck before any rule fires. The same Message-ID
with a different subject is a different email and is processed on its own.

Phone has no `skipped_firm_to_firm` status on purpose. Firm-to-firm is exposed
as a match field (`extra.firmToFirm`) instead, so you can choose to suppress it
with a normal rule and see the count — rather than have it silently vanish.

---

## Technical reference

### Files

```
routes/api.emailIngest.js              POST /api/email/ingest + the management API
routes/api.phoneIngest.js              Phone management API
services/emailIngestService.js         The email pipeline
services/phoneIngestService.js         The phone pipeline
services/*IngestRuleService.js         Layer 3 — match, transform, dispatch
services/*IngestSuppressionService.js  Layer 2 — the log-write decision
services/*IngestExecutionsService.js   The executions ledger (read side)
services/*IngestMetaService.js         Field catalog, operators, action schemas
services/*IngestSampleService.js       Sample events for the rule tester
services/emailIngestValidator.js       Envelope validation
lib/actionDispatchers.js               Shared with YisraHook — the four action types
public/automation/emailIngest.html     UI (iframed in automationManager.html)
public/automation/phoneIngest.html     UI
public/automation/matchBuilder.js      Shared condition-tree builder (also used by triggers)
```

### The email pipeline, in order

```
POST /api/email/ingest        X-Email-Ingest-Key: <per-source key>
  ├─ authenticate                        → 401 + auth_failed row
  ├─ validate envelope                   → 400 + validation_failed row
  ├─ resolve message_id                  headers.message_id → exim_message_id
  ├─ dedup precheck (source, message_id) → duplicate row, STOP
  ├─ INSERT IGNORE email_log             forensic, race-safe, always
  ├─ infer direction                     from-domain ∈ firm domains ? outgoing : incoming
  ├─ LAYER 3  automation eval            ALWAYS runs — see below
  ├─ firm-to-firm check                  all addresses on a firm domain → skipped_firm_to_firm row, STOP
  ├─ LAYER 2  suppression eval           decides the log write only
  └─ LAYER 1b conditional createLogEntry skipped iff suppressed
        └─ exactly one email_ingest_executions row, every path
```

**Layer 3 sits above the log write — and above the firm-to-firm check —
deliberately.** Firm-to-firm mail still fires automation; only layer 2 and the
structured log are skipped, and the `skipped_firm_to_firm` row carries the
layer-3 outcomes. The hoist also keeps the independence invariant on the error branch: if `createLogEntry`
fails with `INVALID_LOG_LINK_ID`, the execution row goes to `error` but still
carries the layer-3 outcomes in `metadata`. An automation must not be lost
because a log link was wrong.

**Response policy — the adapter must only retry on non-200.** 401 for a bad
key, 400 for a bad envelope, 500 for an unhandled exception (retry is fine),
and **200 for everything else, including `status:'error'` in the body**. On a
200-with-error the `email_log` row *is* persisted; retrying would double-log.

### Authentication

Per-source API key in `X-Email-Ingest-Key`, one row per adapter in
`email_ingest_sources`, constant-time compared. Deliberately **not** behind the
app JWT — the adapters (a PHP forwarder piped from Exim, an Apps Script bound
to a Gmail account) can't carry one. No HTTP adapter posts today: the Apps
Script (`gmail-firm`) was retired on 2026-11-06 and `siteground-php` last
posted in May 2026. The mailbox worker calls the pipeline in-process and
presents no key.

Auth failures write an `auth_failed` execution row rather than dropping
silently, so a credential-guessing pattern shows up in the table.

### Rules — match, transform, act

Both pipelines share one rule shape (`email_ingest_rules` / `phone_ingest_rules`):

| Column | Meaning |
|---|---|
| `position` | Evaluation order, ascending. Unlike YisraHook routing, **every** matching rule fires — position is for readability, not first-match-wins |
| `match_mode` | `conditions` (the visual tree) or `code` (a JS predicate) |
| `match_config` | The condition tree — same JSON shape as `hooks.filter_config` and trigger rules, same `matchBuilder.js` UI |
| `transform_mode` | `passthrough`, `mapper` (field mapping) or `code` (JS) |
| `transform_config` | What the actions receive |
| `match_count`, `last_matched_at` | Bumped on every match — the cheapest health check you have |
| `updated_at` | Moves on every MATCH as well as every edit (the bump is a row update) — **not** "last edited" |
| `definition_updated_at` | The edit stamp: moves only when the rule or one of its actions really changes |

Actions hang off `*_ingest_rule_actions` and use the **same four dispatchers as
YisraHook** (`lib/actionDispatchers.js`, extracted from `hookService` so the two
systems cannot drift): `workflow`, `sequence`, `internal_function`, `http`. A
fifth action type, `hook`, re-enters YisraHook itself (`hookService`) rather
than going through a dispatcher.

Email match fields include `from.email`, `from.name`, `to`, `subject`, `kind`,
`source`, `headers.message_id`, `headers.list_id`, `headers.in_reply_to`,
`auth.spf`, `auth.dkim`, `auth.dmarc`, and `body` (full text). `GET
/api/email-ingest/meta` serves the live catalog along with the operator list and
the per-action-type param schemas that drive the editor.

### What the rules actually do today

The live rule set is a good map of what this pipeline is for:

| Rule | Matches | Transform |
|---|---|---|
| Court: AI Extract | the catch-all court feed | passthrough → AI docket extraction |
| court emails | court senders | code |
| clio payment failed | Clio's dunning mail | code |
| Court: Ch7 / Ch13 Meeting | specific court notices | mapper |
| Court: Voluntary Petition | the notice that a petition was filed | mapper → records the filing on the client's case (`intake_petition`), adds the schedules deadline; a task when a person must check something |
| Court: filing fee installments | both forms of the court's installment order | code → writes the final due date to the case |
| Court: filing fee extension date | "Order to Extend" | code → writes the new due date to the case, when the order states one |
| Court: show cause / fee extension → billing | show cause orders, their dissolutions, fee extensions | code → emails the Billing tasks person |
| Court: Schedules A-J filed → Rena | the filed schedules | code → emails Rena |
| Adobe Sign / Clio Grow / Jotform Sign: completion | third-party e-sign callbacks arriving as mail | code |
| Delivery Status Notification | bounces | passthrough |
| remindme@4lsg.com | mail to a reminder alias | mapper |

Phone rules are fewer and simpler — a forward-to-email rule and a Clio-code
extractor.

### Testing a rule before you arm it

Two endpoints, both non-destructive, both wired into the UI:

| Endpoint | Answers |
|---|---|
| `POST /api/{email,phone}-ingest/rules/test-match` | Would this rule have matched? |
| `POST /api/{email,phone}-ingest/rules/test-transform` | What would the actions receive? |

`GET /api/{email,phone}-ingest/sample-events` gives you real recent events to
test against, so you aren't hand-writing envelopes.

**How code runs.** A `code` match, transform or suppression is a function
body: `input` is the envelope (email) or event (phone), `return` gives the
result. It runs in an isolated JavaScript engine (QuickJS) in a separate,
throwaway process — the same engine for live mail and for both test
endpoints. No `process`, `require`, `fetch`, timers, network or database, and
**no `Intl`**: `toLocaleString` and friends ignore `timeZone` without an
error, so compute firm-local (Detroit) times from the UTC value — the docs@
digest rule does exactly that. 15 s and 64 MB per call; past either, a match
or suppression counts as no-match and a transform fails (the rule still
counts as matched, its actions don't fire). The same happens, with a "code
sandbox busy" reason, when the server is so busy running other code that no
sandbox frees up within 10 s — rare, logged, and raised as a system alert.
Live mail runs ahead of hooks and of the test endpoints, which can never take
its reserved share.

**Code mode is open to all staff.** A `code` match, transform or
suppression is author-supplied JavaScript, but it runs only in the isolated
engine above, so any staff user may save one or test a code body with either
endpoint above — the same rule as a workflow's safe code step. Only an API
key is checked: a key that writes or tests a code body needs the
`automations.manage` capability in its scopes (403, "… from an API key
require the automations.manage capability" otherwise). Hooks are different:
managing hooks still needs `automations.manage`.

### Management API

Identical surface on both pipelines — substitute `email-ingest` or
`phone-ingest`:

| Endpoint | Method | Notes |
|---|---|---|
| `/api/email/ingest` | POST | **The receiver.** Source key, not JWT. Email only |
| `/api/{…}-ingest/rules` | GET POST | Layer 3 rules |
| `/api/{…}-ingest/rules/:id` | GET PUT DELETE | |
| `/api/{…}-ingest/rules/:id/duplicate` | POST | Clone — the usual way to build a variant |
| `/api/{…}-ingest/rules/:id/actions` | POST | Attach an action |
| `/api/{…}-ingest/rule-actions/:id` | PUT DELETE | Edit one action |
| `/api/{…}-ingest/suppressions` | GET POST | Layer 2 rules |
| `/api/{…}-ingest/suppressions/:id` | GET PUT DELETE | |
| `/api/{…}-ingest/executions` | GET | Paginated ledger, filterable by status |
| `/api/{…}-ingest/executions/:id` | GET | One event, with its layer-3 outcomes |
| `/api/{…}-ingest/meta` | GET | Match fields, operators, action schemas, status list |
| `/api/{…}-ingest/sample-events` | GET | Recent real events for the tester |
| `/api/{…}-ingest/rules/test-match` | POST | Dry-run match |
| `/api/{…}-ingest/rules/test-transform` | POST | Dry-run transform |

All management routes are `jwtOrApiKey` and audited; the receiver is not.
Writes and tests that carry `code` mode from an API key additionally need
`automations.manage` (above).

### Change history and the stale-edit check

A rule edit is live the moment it is saved — there is no draft. So every real
change to a rule or to one of its actions is written down, in the same
transaction as the edit, in `email_ingest_rule_changes` /
`phone_ingest_rule_changes`: what kind of change (`create`, `update`,
`activate`, `deactivate`, `delete`, `duplicate`, `action_add`,
`action_update`, `action_delete`), who made it, and the whole rule **with its
actions** as it was before and after. That is how you answer "what did this
rule look like last week?", and how you undo an edit by hand (re-enter the
`before` values). A save that changes nothing writes nothing. Deleting a rule
keeps its history. An `http` action's URL (host kept) and literal header
values are blanked in the history, never in the action itself. There is no
screen for it yet: an administrator reads it from the DB console (or asks
Casey, which reads it through the rule routes and can propose the reverse edit
as a card).

Every edit also moves the rule's `definition_updated_at` — a match never does.
A caller that wants to be sure it is editing the version it looked at sends
`expected_base: {"definition_updated_at": "<the value it read>"}` with any
rule or action write (rule PUT/DELETE, duplicate, action POST/PUT/DELETE). If
someone changed the rule since, the write is refused with **409** —
`{"error": "...", "conflict": {"changed": "definition_updated_at",
"expected": ..., "actual": ...}}` — and nothing is saved: re-read the rule and
redo the change. The editor screens don't send it, so they behave exactly as
before; a Casey card may carry it.

### Ask Casey and ingest rules

Casey can write rules for you: it proposes the same requests the editor sends
(`POST /api/{…}-ingest/rules`, `PUT …/rules/:id`, `POST …/rules/:id/actions`,
`PUT` / `DELETE …/rule-actions/:id`) as cards you approve, made by your own
click under your own login, so everything above applies — the code gate, the
change history, and the stale-edit check when the card carries `expected_base`.
A rule create may carry its actions inline (`actions`: up to 10, validated like
`POST …/actions`, saved in the same transaction — a bad one saves nothing) and
an optional `Idempotency-Key`, so a retried card cannot create the rule twice.
Casey has no rules of its own about what it will write: the route's validation
and your review of the card (read the request, not just the summary) are the
gate — see the Ask Casey chapter.

### Common pitfalls

1. **Suppression does not stop automation.** Said three times in this chapter
   because it is the single most common surprise. If you want an event to stop
   entirely, deactivate the automation rule — don't suppress it.
2. **Every matching rule fires.** Two rules that both match the same court
   notice will both run their actions. `position` orders them; it does not
   make them exclusive.
3. **A rule with `match_count` stuck at 0 has never matched.** Check it before
   debugging anything downstream — most "the automation didn't run" reports are
   a condition that never matched.
4. **`duplicate` means nothing re-ran.** A redelivery of an already-terminal
   event returns before layer 3, by design, so a provider replay cannot double
   fire your actions. If you *want* a replay to fire, the Apps Script test
   helper appends `-test-<ts>` to the message id specifically so dedup treats
   it as new.
5. **Firm-to-firm mail skips the log on email but is only *matchable* on phone.**
   On email, automation rules still fire on it (layer 3 runs first); only
   suppression and the structured log are skipped. Don't expect a
   `skipped_firm_to_firm` row on the phone side.
5b. **A `logged` execution whose metadata says `automation.skipped:
   "backfill"` fired no rules on purpose.** The phone delivery sync's
   backfill ingests old texts with layer 3 explicitly skipped (months-old
   events must not fire today's automations); the executions row records why.
   Live sync recoveries fire layer 3 exactly like webhook deliveries
   (AI_CONTEXT §28, ref/PHONE_DELIVERY_DESIGN.md §6).
6. **Body matching is full-text and can be expensive.** Prefer a header or
   sender condition first; `body` is there for when nothing else identifies
   the message.

---

## History — what this replaced

Two things folded into this pipeline:

- **The Email Router** (`/email-router`, `email_routes`, `email_router_config`,
  `email_router_executions`) — a routing layer that matched inbound mail and
  dispatched into YisraHook. Its tables have been dropped, and
  `routes/api.email_router.js` and `services/emailRouter.js` have since been
  deleted from the tree. Anything it used to do is a layer-3 rule with a
  `hook` action.
- **The inline `phone_log` pipeline** — the phone-side layers 1 and 2 are a
  verbatim extraction of what used to live inside the `phone_log` internal
  function, with layer 3 added afterwards to mirror email.
