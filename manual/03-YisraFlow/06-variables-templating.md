# 6 — Variables & Templating

## For operators

Anywhere you write text in the system — an SMS message, an email subject, a webhook URL, a workflow step config — you can drop in **placeholders** that get filled in with real data when the action fires.

Two flavors:

```
{{contacts.contact_fname}}              ← from a database table (universal)
{{contactName}}                         ← from a workflow's variable store (workflow only)
```

The first works everywhere — sequences, hooks, scheduled jobs, campaigns, anywhere. The second only works inside a workflow.

You can also format the value — **but only for `{{table.column}}` placeholders**:

```
{{contacts.contact_phone|phone}}        → (313) 555-1234
{{appts.appt_date|date:dddd MMMM Do}}   → Friday March 20th
{{contacts.contact_email|email_mask}}   → s***@example.com
{{trigger_data.missing|default:N/A}}    → N/A   (when missing field is empty)
```

**Modifiers do not work on workflow variables.** `{{myVar|default:Hello}}` inside a workflow step does **not** fall back to "Hello". There is no `|default:` in the workflow engine; the whole thing including the `|` would be read as one variable name, which never matches, and resolve to an empty string. So saving a workflow step whose config holds any `{{…|…}}` token is **refused** (400, naming the tokens) on every step write — add, bulk, edit and patch. If you need a fallback in a workflow, set the variable earlier (a `set_vars` on a previous step, or `initData` on the trigger) so it is never missing. See "Two systems, one syntax" below — this trap has cost real production bugs.

**Who gets it — read it from a setting, don't hardcode a person.** A step that assigns a task, emails or texts a staff member should name the routing setting, not a user id or address, so a staffing change is one edit in Config → Firm instead of a hunt through every automation:

```
{{setting.deadline_tasks_to.id}}        → 5        (create_task assigned_to)
{{setting.office_alerts_to.email}}      → a@x.com, b@x.com
{{setting.lead_followup_assignee.name}} → Shoshana Beitner
```

This works in workflow steps, sequence steps, rule and hook actions, http targets and scheduled jobs — see [App settings](#app-settings--settingkey) below.

When a `{{table.column}}` placeholder doesn't resolve (the contact doesn't exist, the field is empty, you typed the column wrong), it stays in the text as `{{contacts.contact_fname}}` so you can see what went wrong. A **workflow variable** that doesn't resolve behaves the opposite way: it disappears, leaving an empty string.

---

## Technical reference

### Two systems, one syntax

| Layer | Implemented in | Applies to | Modifiers | Unresolved token |
|---|---|---|---|---|
| **Workflow variables** | `lib/workflow_engine.js` `resolveSingle` | workflow step configs, and nothing else | **none** | becomes `''` |
| **Universal resolver** | `services/resolverService.js` | sequences, hooks, scheduled jobs, campaigns, portal cards, e-sign templates, appts, booking | `default:`, `date:`, `phone`, `upper`, … | left visible as `{{table.column}}` |

**A workflow step's config is NOT run through both.** A workflow step config gets exactly one pass — with one exception, three placeholder families the engine asks the resolver for one token at a time: `{{firm.X}}`, `{{brand.X}}` and `{{staff.X}}` ([below](#the-firm-and-the-brand--firmx-and-brandx)). Everything else gets exactly one pass, the variable pass, and that pass **consumes every `{{…}}` token it sees**: anything it can't resolve is replaced with an empty string. So a `{{table.column}}` written into a workflow step is not "left for the universal resolver later" — it is destroyed on the way past (one carrying a `|modifier` is refused at save, above).

Practical consequences for workflow step configs:

- `{{contacts.contact_fname}}` in a workflow step resolves to `''`, not to a name. Workflows reach contact data through the variables the engine loads — `{{contactName}}`, `{{contactData.contact_fname}}` — not through table placeholders.
- `{{anything|default:X}}` resolves to `''`. Always. The `|default:` is part of the variable name being looked up.
- Both failures are **silent**: an empty subject, an empty SMS field, a dropped email attachment. Nothing logs, nothing throws.

> **This has already bitten production.** wf40 (the shared form-notify workflow) carried
> `"subject": "{{log_subject|default:Form submission received}}"` from 2026-08-13 to
> 2026-08-14. Every form log written in that window got an empty subject. The fix was the
> plain `{{log_subject}}` — the value was always in `initData`; only the modifier was
> imaginary. When you want a fallback in a workflow, guarantee the variable instead.

The distinction is not cosmetic: the two resolvers were built for different jobs. The universal resolver fetches live DB rows and is deliberately soft-fail and visible, because it renders text a human will read and a broken token should be obvious. The workflow resolver walks an in-memory variable store, is used on machine config (URLs, ids, JSON bodies) as well as prose, and blanks unknowns so a half-resolved URL doesn't get called.

### Universal resolver — `{{table.column|modifier|...}}`

The resolver is `services/resolverService.js`, called as `resolve({ db, text, refs, strict })`.

**Inputs:**
- `text` — string with placeholders
- `refs` — single-anchor objects per table: `{ contacts: { contact_id: 123 }, cases: { case_id: "abc12345" } }`
- `strict` — if true, unresolved placeholders return `status: 'failed'`. Default false.

**How it works:**
1. **Scan** the text for every `{{table.column}}` placeholder
2. **Validate** the table is on the whitelist; the column isn't blocked
3. **Build SQL** — first table is the FROM, rest are LEFT JOINs (so a missing anchor in one table nulls just that table's columns, not the whole row)
4. **Execute** one query, get one row (`LIMIT 1`)
5. **Substitute** each placeholder with `row[table__column]`, applying any modifiers
6. **Return** the resolved text + a list of any placeholders it couldn't resolve

DB errors **propagate** — they don't become `status: 'failed'` (that would mask infrastructure failures as semantic ones).

### Allowed tables (12)

```
contacts                  cases                   appts
tasks                     log                     users
phone_lines               scheduled_jobs          workflows
workflow_executions       sequence_enrollments    sequence_templates
```

Anything else is "soft unresolved" — placeholder stays as-is, doesn't error.

### Blocked columns

| Table | Column | Reason |
|---|---|---|
| `users` | `password` | Credential material |
| `users` | `password_hash` | Credential material |
| `cases` | `custom` | Raw custom-field JSON bag — never travels whole; reference a single field by its `cf_` column (see [Custom fields](../05-Subsystems/13-custom-fields.md)) |
| `contacts` | `custom` | Same |

`contacts.contact_ssn` was on this list until 2026-09-24 and is not any more.
It resolves like any other column; use `|ssn_mask` or `|ssn_last4` when you
want the short form. The client portal still refuses it through its own
separate whitelist, which this table does not govern.

A reference to a blocked column **hard-fails** with `errorType: 'security'`. Different from unknown tables.

### Modifiers

Pipe one or more modifiers after the field reference:

| Modifier | Example | Result |
|---|---|---|
| `date:FORMAT` | `{{appts.appt_date\|date:MM/DD/YYYY}}` | `03/20/2026` |
| `time:FORMAT` | `{{appts.appt_date\|time:h:mma}}` | `2:00pm` |
| `phone` | `{{contacts.contact_phone\|phone}}` | `(313) 555-1234` |
| `email_mask` | `{{contacts.contact_email\|email_mask}}` | `s***@example.com` |
| `ssn_mask` | `{{contacts.contact_ssn\|ssn_mask}}` | `xxx-xx-6789` |
| `ssn_last4` | `{{contacts.contact_ssn\|ssn_last4}}` | `6789` |
| `upper` | `{{contacts.contact_fname\|upper}}` | `STUART` |
| `lower` | `{{contacts.contact_fname\|lower}}` | `stuart` |
| `cap` | `{{contacts.contact_fname\|cap}}` | `Stuart` |
| `default:VALUE` | `{{contacts.contact_pname\|default:Sir/Madam}}` | `Sir/Madam` |

**One syntax, multiple engines (private copies).** These formatters exist as
independent copies: `services/resolverService.js` (this layer) and
`lib/unplacehold.js` (the engine of the deleted `/unplacehold` endpoint; no
caller left) each carry
their own `phone`, `email_mask`, `ssn_mask`/`ssn_last4`, `upper`, …, and a
third copy of SSN masking lives in `esignPrefillService.ssnMasked`. The two
chains **disagree on an empty source value**: the resolver treats it as
unresolved and leaves the raw placeholder standing, while unplacehold
resolves it to an empty string. Generic, pre-existing, pinned (not fixed) by
`tests/ssnModifiers.test.js`; unification is queued in `ref/plans.md`.

**Date format tokens** (moment.js style):
- `YYYY` 4-digit year, `YY` 2-digit
- `MMMM` January, `MMM` Jan, `MM` 01, `M` 1
- `DD` 02, `D` 2, `Do` 2nd
- `dddd` Monday, `ddd` Mon
- `HH` 24h hour, `hh` 12h hour, `mm` minutes, `a` am/pm

**`default:` chaining** — the default value can itself be a placeholder. Resolver recurses up to depth 20:
```
{{trigger_data.amount|default:{{contacts.contact_billing_default}}}}
```

### `trigger_data` — the pseudo-table

`trigger_data` looks like a table in placeholder syntax but is **not a SQL table** — it's a free-form object passed in `refs.trigger_data`. The resolver walks dot-paths into the object instead of querying.

```js
await apiSend("/resolve", "POST", {
  text: "Amount ${{trigger_data.amount}}, missed {{trigger_data.missed_date|date:dddd}}.",
  refs: {
    trigger_data: { amount: 250.50, missed_date: "2026-03-20T14:00:00Z" }
  }
});
// → "Amount $250.5, missed Friday."
```

**Differences from real-table refs:**
- `refs.trigger_data` accepts arbitrary keys — not the single-anchor-key `{ contact_id: 123 }` shape that real tables require
- Supports nested objects: `{{trigger_data.payment.last_four}}` walks `refs.trigger_data.payment.last_four`
- Auto-populated by the sequence engine from `sequence_enrollments.trigger_data`
- Cannot be queried via `GET /resolve/tables` (it's not a real table)

### App settings — `{{setting.KEY}}`

One reference syntax everywhere automations run (`lib/settingRefs.js`; RG→SB routing arc 2026-11-30, widened 2026-12-01):

| Where | Form | A bad reference… |
|---|---|---|
| Workflow step config (params, `set_vars`) | `{{setting.KEY}}` anywhere in a string | **fails the step before it runs** — the step's error policy decides abort vs continue; no retries (it is deterministic) |
| Sequence step `action_config` | `{{setting.KEY}}`, modifiers allowed (`\|default:` …) | unknown key / bad field: stays unresolved (the resolver's soft contract); a **secret** fails the resolve as a security error |
| Rule / hook `params_mapping` (trigger, email-ingest, phone-ingest rules; hook targets of type internal_function) | any value containing `{{…}}` is a **template** in the hook template language — event fields and settings, `\|transforms` allowed: `"to": "{{setting.office_alerts_to.email}}, stuart@4lsg.com"`, `"subject": "Court e-file: {{subject\|trim}}"`. One token alone keeps its raw value (an array stays an array). `'quoted literals'` stay literal | fails the action with the message; the function is never called |
| http targets (rule / hook actions of type http) | body template: as above; url and header values: `{{setting.…}}` only | fails the delivery before anything is sent |
| Standalone scheduled jobs (`webhook` url/headers/body, `internal_function` params, `custom_code` input — never its code) | `{{setting.…}}` only, filled right before the job runs; the stored job is not rewritten | fails the job (its own retry / backoff) |

Forms:

- `{{setting.KEY}}` — the stored value, verbatim.
- `{{setting.KEY.id}}` — **user / user-list settings only** (registry type `user` / `user_csv`): the FIRST active user in the value, in the setting's own order.
- `{{setting.KEY.email}}`, `.phone`, `.name` — every active user's, joined with `, `.

"Active" = `users.user_auth LIKE 'authorized%'`; inactive or unknown ids are skipped, so a setting naming nobody active resolves **empty** and the consuming function fails at its own boundary (`createTask` refuses a `to` that is not a user id — an unresolved token can no longer land as `task_to = 0`). One deliberate exception: `create_event`'s `reminder.to` — the event (the primary record) is still created, without its reminder task, and an `event_reminder_no_assignee` alert is raised.

**The read gate is `get_setting`'s**: the key must exist spelled exactly (the column collation is case-insensitive; a different spelling is refused with a did-you-mean), and a secret — registered, or a row flagged `is_secret` — never resolves. Previews (the step tester's dry run, the rule editor's test-transform, the hooks test-transform, sequence previews) resolve settings the same way and show a bad reference as an error. The hook dry-run view (`hookService.buildDryRunPreview`) resolves templates' event fields but not settings. **Not covered:** CTA links.

**Single pass, everywhere.** Tokens are found in the text the automation's author wrote and replaced once; a substituted value is never scanned again. Data that arrives from outside — an inbound email's subject, a form field — containing `{{setting.x}}` is delivered as that literal text. Inside hook templates, `setting.` is reserved: `{{setting.x}}` reads the setting, not an event field named `setting`.

### The firm and the brand — `{{firm.X}}` and `{{brand.X}}`

Two more names that look like tables and are not. They exist where the resolver fills a text in: sequence steps, a booking view's confirmation template, the staff appointment confirmation, the manage-page texts, `POST /resolve` — and, for six `firm` fields only, campaign bodies (below). **In workflow steps** they work as bare tokens, read from the run's own appointment and case ([In a workflow step](#in-a-workflow-step)).

- `{{firm.X}}` — the firm's public identity: `name`, `phone`, `email`, `postal_address`, `logo_url`, `site_url`, `public_url` (the address client links are built on), `sms_from` / `email_from` (the default senders), and `attorney_name`, `debt_relief_statement`, `ad_label`.
- When the text is about an **appointment that has a [brand](../05-Subsystems/18-brands.md)** — or, with no appointment, about a **case that has one** — `{{firm.X}}` gives the brand's value wherever the brand has one, and the firm's otherwise (`public_url` tries the brand's main public host in between). The last three are always the firm's.
- `{{brand.X}}` — the brand's own stored value: `name`, `slug`, `phone`, `email`, `postal_address`, `logo_url`, `site_url`, `public_url`, `sms_from`, `email_from`, `favicon_url`, `accent_color`. Empty when the text has no brand or the brand leaves the field blank, so it is used with a default:

```
{{brand.sms_from|default:{{users.default_phone}}}}     the brand's text line, else the provider's
{{firm.name}} — call {{firm.phone|phone}}               right for the firm and for every brand
{{firm.public_url}}/m/{{appts.appt_manage_token}}       the manage link on the brand's own site
```

The brand is the appointment's (`appts.brand_id`): in a sequence, the appointment the enrollment was started for (`trigger_data.appt_id`). A text with no appointment takes the brand of its case (`cases.brand_id`; in a sequence, `trigger_data.case_id`) when the case has one; otherwise it gets the firm, and an empty `{{brand.X}}`. An appointment always decides: one without a brand is the firm's, even on a branded case.

**Marketing campaigns are narrower.** An operational campaign has the fields above — the firm's, or a brand's when it is sent as one (Compose → **Send as**; [Brands](../05-Subsystems/18-brands.md)). A marketing campaign has only six fields: `{{firm.name}}`, `{{firm.postal_address}}`, `{{firm.phone}}`, `{{firm.attorney_name}}`, `{{firm.debt_relief_statement}}`, `{{firm.ad_label}}` — the firm's, or, when it is sent as a brand, the brand's name, address and phone and the three footer lines as the brand sets them (a line the brand leaves out has no value). The others — `email`, `logo_url`, `site_url`, `public_url`, `sms_from`, `email_from` — and every `{{brand.X}}` do not exist in a marketing campaign: a message whose body uses one is not sent. The preview of a marketing campaign shows such a field as unresolved, the same as the send.

E-sign prefill expressions and portal cards refuse both families. The full field table and what a brand does and does not change: [Brands](../05-Subsystems/18-brands.md).

### The person a message is from — `{{staff.X}}`

A third name that is not a table. It answers "who is this message from?" so a text can be signed without knowing where the person is stored:

```
Hi {{contacts.contact_fname}}, it's {{staff.name|default:our office}} with {{firm.name}}.
Call or text me at {{staff.phone|phone|default:{{firm.phone|phone}}}}.
```

- **Who it is**, the first of these that is an **active** user: the appointment's provider (`appts.appt_with`), the case's staff (`cases.staff_user`), the brand's default person, the firm's (**Default staff** in the firm settings). A user who has been deactivated is passed over and the next in line signs.
- **Fields:** `id`, `fname`, `lname`, `name` (the stored full name, else first and last), `initials`, `email`, `phone`, `title`, `pname`, `goes_by`, `formal_name`. `email` and `phone` are the user's default sender when one is set, else their own; many users have no phone at all, so give `{{staff.phone}}` a default.
- **What to call them:** `{{staff.formal_name}}` is title + last name (*Mr. Sandweiss*), else the first and last name from the profile — the usual one for clients. It never uses the stored full name, which `{{staff.name}}` shows and which may differ on purpose. `{{staff.fname}}` is the casual one. `{{staff.goes_by}}` is how that person asked the *system* to greet them (**Greet as** on their profile), so it is for messages to staff. `{{staff.pname}}` is the preferred name, else the first name. These fall back by themselves and never come out blank; only `{{staff.title}}` is empty until one is set. Do not write `{{users.user_pname}}`: it reads the raw column and has no fallback.
- With nobody in line every `{{staff.X}}` is left as written — use `|default:`.
- **Where:** the same places as `{{firm.X}}` — sequence steps, confirmation templates, the manage-page texts, `POST /resolve`, and workflow steps ([In a workflow step](#in-a-workflow-step)). In a campaign there is no appointment or case, so it is the default person of the brand the campaign is sent as, else the firm's default person — and a campaign does not send a message with a placeholder left in it, so with **Default staff** blank a `{{staff.X}}` without a `|default:` fails every recipient (the preview shows it as written). E-sign prefill expressions and portal cards refuse it.
- `{{users.*}}` is still there and still means the enrollment's user (in an appointment sequence, the provider); it has no fallback and reads raw columns. Prefer `{{staff.*}}` for anything a client reads.

### Staff lookups — `{{user(PATH).FIELD}}`

When the user id is in the data rather than in a setting — an appointment's provider, a task's assignee — look the person up in place (`lib/userRefs.js`, 2026-12-01):

```
{{user(apptWith).email}}                 workflow variable holding a user id
{{user(appt.appt_with).phone}}           event field, in a rule / hook mapping
{{user(setting.office_alerts_to).name}}  same as {{setting.office_alerts_to.name}}
```

- **Where:** workflow steps, and rule / hook `params_mapping` templates (`|transforms` allowed there). Not sequences — use `{{users.*}}`, which already follows the appointment's provider — and not http targets or scheduled jobs.
- PATH is one thing the resolver can already read; there is no nesting of `{{ }}`. Its value is a user id or a comma-separated list of ids.
- FIELD is `id` (the first active user), `email`, `phone` or `name` (every active user's, joined with `, `). Active = `user_auth LIKE 'authorized%'`.
- PATH empty or naming nobody active → the token is **empty**, and the consumer fails at its own boundary. PATH holding something that is not an id, an unknown FIELD, or a malformed token → the step / action **fails** with the message.
- In a workflow step, PATH cannot be `this.*` (the step's own result does not exist when its references load) — store it with `set_vars` and use the variable in a later step.
- This replaces a `get_setting` → `lookup_user` pair of steps.

### How sequences auto-build refs

You don't pass `refs` directly when authoring sequences — `sequenceEngine.buildRefsForStep()` builds them from `enrollment.contact_id` and `trigger_data`:

```js
{
  contacts:     { contact_id: enrollment.contact_id },  // always
  trigger_data: enrollment.trigger_data || {},          // always
  appts:        { appt_id: trigger_data.appt_id }      // if trigger_data has appt_id
  cases:        { case_id: trigger_data.case_id },     // if trigger_data has case_id
  tasks:        { task_id: trigger_data.task_id }      // if trigger_data has task_id
}
```

So in a sequence step:

```
"Hi {{contacts.contact_fname}}, you missed your appointment on {{appts.appt_date|date:dddd}}.
{{trigger_data.note|default:Reach out when you can.}}"
```

…all four references resolve from refs the engine built without you naming them.

### Workflow variables — `{{variableName}}`

Workflow executions carry a flat key/value `variables` JSON column. Set from `init_data` at start, updated by steps via `set_vars` written into the step's config.

#### Reading
- `{{contactId}}` — top-level variable
- `{{this.output.id}}` — output of the just-executed step (workflow-only)
- `{{this}}` — the entire output of the just-executed step (for webhooks: response body directly)
- `{{env.executionId}}` — the current execution ID
- `{{env.stepNumber}}` — the current step number
- `{{env.now}}` — the current time, ISO 8601 UTC

#### Writing — `set_vars`
After a step runs, `set_vars` keys/values are merged into the execution's `variables` JSON. Values support full placeholder syntax:

```json
{
  "function_name": "lookup_contact",
  "params": { "contact_id": "{{contactId}}" },
  "set_vars": {
    "contactName":  "{{this.output.contact_name}}",
    "contactEmail": "{{this.output.contact_email}}",
    "primaryPhone": "{{this.output.contact_phone}}"
  }
}
```

Subsequent steps can read `{{contactName}}` etc.

#### Variable name rules
Nothing validates `set_vars` keys — any string is stored and merged. Stick to JS-identifier-style names anyway:
- Don't name a variable `this` or `env`. Variables resolve **first** (see below), so a variable by either name shadows the step-output / env reader in every later step.
- A key containing `}` can never be referenced (the placeholder scanner stops at the first `}`), and one containing `|` is only reachable by writing the `|` literally — it is a name character here, not a modifier.
- Names are case-sensitive.

#### In a workflow step

`{{firm.X}}`, `{{brand.X}}` and `{{staff.X}}` work in a workflow step's config, with three differences from a sequence step:

- **Whose values** comes from the **run**, not from the text: the run's appointment and case ([What a run is about](02-workflows.md#what-a-run-is-about--its-contact-case-and-appointment)). The appointment decides the brand and the person alone when the run has one; otherwise the case; a run tied to neither gives the firm's own values, no brand, and the firm's **Default staff**.
- **No modifiers.** `{{firm.phone|phone}}` and `{{brand.name|default:…}}` are refused when the step is saved, like any `|` in a workflow step. Use `{{firm.X}}`, which already falls back to the firm's value where the brand has none; format a phone number in a later step.
- **Nothing to fill it is empty, not an error.** `{{brand.X}}` on a run with no brand, `{{staff.X}}` with nobody in line, or a field that does not exist becomes `''`, as an unknown variable does.

A workflow variable of the same name wins outright: in a run that has a variable called `firm`, `brand` or `staff` (or one named exactly `firm.name`), `{{staff.phone}}` is that variable's own field — empty if it has none — and never the run's person.

The step tester has no run, so it shows the firm's own values unless the request names a case or appointment (`links: { case_id, appt_id }` on `POST /workflows/test-step`).

#### Order of resolution

For workflow steps, `resolveSingle` tries each placeholder key in this order and takes the first hit:

```
1. {{varName}}     → a workflow variable whose name is exactly the key
1b.{{setting.K}}   → an app setting (see "App settings" above)
2. {{a.b.c}}       → a dot / [n] path into the workflow variables
2b.{{firm.X}} {{brand.X}} {{staff.X}} → the run's brand and person (above) — skipped when the run has a variable named firm / brand / staff
3. {{this.x}}      → output of the just-executed step
4. {{env.x}}       → executionId, stepNumber, now
   anything else   → ''
```

There is no step 5: apart from 2b the universal resolver is never consulted (see "Two systems, one syntax" above), so a `{{table.col}}` placeholder only resolves if a variable path happens to match it, and a `|modifier` makes the key match nothing.

To reshape a value — shift a date, pull a field out of a payload, compute a
flag — without a code step, use the [`transform` function](05-internal-functions.md#transform-workflow-only):
its rules carry the transforms (`date_add:14`, `regex:…`, `phone`, `eq:yes`),
and each rule's result becomes a variable.

### Using the resolver via API

```
POST /resolve
{
  "text": "Hi {{contacts.contact_fname}}, your case is {{cases.case_number_full}}.",
  "refs": {
    "contacts": { "contact_id": 1001 },
    "cases":    { "case_id": "AB123456" }
  }
}

→ {
  "status": "success",
  "text":   "Hi Fred, your case is 23-51404.",
  "unresolved": []
}
```

**Statuses:**
- `success` — every placeholder resolved
- `partial_success` — some placeholders left in the text (in `unresolved` array)
- `failed` (with `errorType`) — `security` (blocked column), `missing_refs` (ref needed for referenced table), `query_error`

**`GET /resolve/tables`** — returns the list of allowed real tables. Doesn't include `trigger_data` (which isn't queryable).

### Strict mode

`strict: true` (used internally by Campaign Manager and a few critical paths) flips `partial_success` to `failed`. Use when an unresolved placeholder represents a permanent error you'd rather catch up front than silently ship to a recipient.
