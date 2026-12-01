# YisraFlow — Automation System

YisraFlow is the umbrella name for everything in YisraCase that *runs by itself*: it sends the SMS without you, fires the workflow when the appointment is booked, drips the follow-up over five days, retries the failed webhook, routes the inbound email to the right hook. This manual covers all of it.

The subsystems below share the `scheduled_jobs` queue and the `/process-jobs` heartbeat — except the Trigger System, which has its own queue (`domain_event_queue`), drained off that same heartbeat, and is fed by database mutations rather than by a schedule.

| Subsystem | What it does | When you reach for it |
|---|---|---|
| **Workflow Engine** | Multi-step processes with branching and data flow between steps | Anything that needs "if this, then that," variable passing, or auditable step-by-step history |
| **Sequence Engine** | Contact-tied drip series with auto-cancel | Follow-ups that should stop themselves when the reason no longer applies (no-show, intake reminder, post-call) |
| **Scheduled Jobs** | Single actions at a future time, or recurring on a cron | Daily digests, one-off future actions, recurring reports |
| **YisraHook** | Configurable inbound webhook receiver | Replacing per-integration custom routes — Calendly, JotForm, Stripe, etc. |
| **Email & Phone Ingest** | The front door for inbound email, calls and texts: forensic record, log-suppression rules, and automation rules | Anything that should happen because a message arrived — filing a court notice, reacting to a failed payment, keeping a mailing list off a client's timeline |
| **Trigger System** | Rules that fire on internal domain events | Reacting to something that happened *inside* YisraCase — appointment attended, docket filled in, checklist finished |

Integration docs (Connections, RingCentral bootstrap, Google Calendar, Dropbox) moved to [04-Integrations](../04-Integrations/).

---

## Reading order

If you've never used the system before, read these in order:

| # | File | What's in it |
|---|------|----|
| 1 | [01-overview.md](01-overview.md) | The five subsystems explained, decision tree for picking one, how they share infrastructure |
| 2 | [02-workflows.md](02-workflows.md) | Workflow Engine — concepts, lifecycle, step types, branching, contact-tying |
| 3 | [03-sequences.md](03-sequences.md) | Sequence Engine — templates, enrollment, conditions, timing, all six step types |
| 4 | [04-scheduled-jobs.md](04-scheduled-jobs.md) | One-time and recurring jobs, the unified `scheduled_jobs` queue |
| 5 | [05-internal-functions.md](05-internal-functions.md) | The built-in function library — the registry, the categories, and the reference entries |
| 6 | [06-variables-templating.md](06-variables-templating.md) | Workflow variables, the universal `{{table.column}}` resolver, `trigger_data`, modifiers |
| 7 | [07-calendar-service.md](07-calendar-service.md) | Jewish business calendar, timing types, holiday handling, randomization |
| 8 | [08-error-policies.md](08-error-policies.md) | Retry strategies and backoff |
| 9 | [09-yisrahook.md](09-yisrahook.md) | Webhook receiver — auth, filter, transform, four target types, capture mode |
| 10 | [10-ingest.md](10-ingest.md) | Email & phone ingest — the three layers (forensic, suppression, automation), rules, the executions ledger, and the management API |
| 11 | [11-api-reference.md](11-api-reference.md) | Every endpoint across all five subsystems |
| 12 | [12-database-schema.md](12-database-schema.md) | Every table, every column, every index |
| 13 | [13-cookbook.md](13-cookbook.md) | Patterns and pitfalls catalog. Practical answers to "I need X — which engine, what shape, what gotchas." |
| 14 | [14-human-in-the-loop.md](14-human-in-the-loop.md) | `request_decision` — pausing a workflow to ask a person, resuming with their answer, deadline defaults |
| 15 | [15-triggers.md](15-triggers.md) | Trigger System — domain events, the event catalog, match/transform rulings, actions, testing and replay |
| 16 | [16-versioning.md](16-versioning.md) | Definition versioning — draft/publish lifecycle, the content-vs-structural classifier, in-flight migration, pinned execution |
| 17 | [17-settings-and-staff-in-automations.md](17-settings-and-staff-in-automations.md) | Naming staff through settings instead of hardcoding them — the setting and user placeholders, where each works, templates in rule and hook mappings, the staff settings in use |

Each chapter opens with a short **For operators** section — plain-English summary of what it does and how to use the UI — followed by **Technical reference** for everyone else.

---

## Companion documents

- **`ref/AI_CONTEXT.md`** — the broader system context (auth, services, conventions, pending work). Not engine-specific.