# Follow-ups — design

A live list of people who contacted the firm and are still waiting on an answer, across email, texts, calls and the website. One engine, four surfaces: a page, a daily digest email, an automated acknowledgement, and (for free) Casey / MCP reads.

Status: F0 (the website acknowledgement) built, awaiting its settings seed and publish; F1b (who sent each outgoing text and email) built; F1 (the sweep) built, dark; F2 (triage) built, dark; F3 (the daily digest) built, dark; F3b (the digest's Done / Snooze / Not needed buttons — the buttons of F6) built; F3c (the item on the button pages, a short Still open) built; F3d (the digest's intro, a backfill of the first digests' button pages) built; F4 (the page) built, with F4b (every button shown, the edge explained, Flag for review and Report a problem); F5 and the rest of F6 not built (§13). Written against repo `f86aa62` and the live DB on 2026-12-09. §3 and §12 hold what was verified, each from the source file or a live read. §13 records each slice as built. Arc state: scratch `fred/followups_arc_state`.

## 1. Why

On 2026-12-08 SS asked SB to go through the shared inbox and list who was looking for him. SB found 6 people from email. A manual pass over email + phone logs + call transcripts found about 35, including 6 prospective clients nobody had called back, two of whom Sona had told to expect a call. The data to do this automatically is already in YisraCase.

## 2. Rulings (Fred, 2026-12-09)

1. Build it inside YisraCase, not as an external Claude scheduled task.
2. Constantly updated list; the daily email is a snapshot of it.
3. A real page with settings, not a tool. Not tasks: closer to a list, with buttons to mark things off.
4. SS wants an automated message to people who reach out by website, call, text or email, marked as automated. Mention the specifics (text-back to callers, promised response time) to SS before go-live.
5. Auto-reply on email only to clients and leads; AI decides who is what.
6. Must pass the YCv3 test: generic engine, firm specifics in config.
7. The Leads page is absorbed later as a view of this list.
8. Page name: "Follow-ups" (working name).
9. IT / system-health alerts are a separate concern (the ops triage of 2026-09-14), not part of this list.
10. Acknowledgement wording: the engine ships default wording (§7). It goes to SS for comment; if he does not answer, the default stands.
11. Every email, call and text passes the same kind of spam screen as website leads (the wf 27 gate): §5 "Spam screen".
12. The sweep's mail drops are label and sender settings; headers are not stored on `mail_messages` (§5).
13. The acknowledgement is a fixed template, not text an AI writes per message (§7).
14. The website acknowledgement texts as well as emails by default. Every detail of an acknowledgement is a setting: each channel on or off, the subject, the text, the promised response time, the sender.

Digest (settled by F3, §13): days and time are per-person settings, each person off until they turn it on, with firm defaults (4LSG: Sun–Thu 6 PM ET); a day the office is closed is skipped, so Sunday's "new since your last digest" covers Friday–Sunday; each person gets their own list (their items plus unowned ones), not a copy of another's; it sends from the automations sender.

## 3. What exists (verified 2026-12-09)

| Fact | Where |
|---|---|
| Shared inbox stored with bodies, minutes fresh | `mail_messages` (mailbox 2 = stuart@4lsg.com, aliases it@/rena@/billing@ via `alias_of`); `body_text`, `thread_key`, `in_inbox`, `gmail_labels`. No headers are stored on the row |
| Every firm line's calls and texts, including lines marked inactive | `phone_event_log` (`event_type`, `direction` incoming / outgoing, `other_party`, `line_number`, `body`, `raw_extra`); 20 `phone_lines` rows, RingCentral and Quo |
| Call recordings and voicemails | `comms_media` (`kind` call_recording / voicemail, `source_table`, `party`, `captured_at`) |
| Call transcripts and summaries, RC and Quo (Sona calls included) | `comms_transcripts` by `phone_event_id`; the summary queue is its own table, `comms_summaries`; the summary JSON carries `reached_voicemail` |
| Identity | `contact_phones`, `contact_emails`, `contacts`, `case_relate` |
| Consent / opt-out | `comm_consent_state` (the truth sends read, keyed by channel + destination + scope), `comm_consent_events`, `services/optoutService.js`, `services/phoneConsentService.js` |
| Layer-3 rules on ingest | `email_ingest_rules` (24), `phone_ingest_rules` (3); actions `workflow`, `sequence`, `hook`, `internal_function`, `http` |
| AI call with spend cap and logging; prompt registry with a per-firm context setting | `services/aiService.js`, `lib/aiPrompts/` (`commsSummary` reads `comms_summary_firm_context`) |
| Website-lead spam gate | wf 27 (v12): the model proposes a category, a code step sets `spam_final`, dropped submissions are mailed with a "Not spam" button and listed by `lead_summary` |
| Leads page: one row per person, live twin of the lead-summary email | `services/leadsService.js`, `routes/api.leads.js`, `public/leads.html`; sources = `lead_workflow_ids` runs + intake-pipeline entrants. It reads no communications |
| Per-entity comms feed | `services/entityCommsService.js` — loads all rows and filters in JS (plans.md, communications-feeds). Do NOT build the sweep on it. |
| Recurring jobs, digests | `scheduled_jobs` rows of `type 'recurring'` whose `data` names an internal function; `run_task_digest`, `lead_summary`, `comms_summarize_sweep` as patterns |
| MCP server | `routes/mcp.js`, `services/mcp/tools.js` — S5a live for `ycro_` session keys only. Staff identity (S5b) waits on a user-bound credential (access-control Phase B). Capped scopes (`sql.ro.sensitive`, `casey.review`) are ≤ 24 h. |

Traps found while doing the manual pass:

- `log.log_date` is firm-local naive; `phone_event_log.processed_at` and `raw_extra.started_at` are UTC. Mixing them shifts calls 5 h against texts. The sweep reads texts and calls from `phone_event_log` only (`raw_extra.started_at` for calls, `processed_at` for texts) and never from `log`.
- RingCentral inbound calls all carry `provider_status = 'Accepted'`: the row cannot tell a live answer from voicemail. Only the transcript can. Quo gives `no-answer` / `completed`.
- Personal calls on firm lines get transcribed. They must never reach a digest or the page.
- One-word texts ("Ok", "Ty") are inbound but need no answer.
- SS also answers from his own mobile, WhatsApp and ssandweiss@gmail.com. YisraCase cannot see those; the list will show false "waiting" rows unless someone can mark them done.

## 4. Model

An **item** is one party waiting on the firm. One open item per party, whatever the channel count.

`followup_items` (tenant-local)

| Column | Notes |
|---|---|
| `id` | |
| `party_key` | `contact:<id>`, else `phone:<10 digits>`, else `email:<addr>` |
| `contact_id`, `case_id` | nullable; `case_id` = best linked matter |
| `state` | `open`, `snoozed`, `done`, `dismissed` |
| `open_uniq` | generated: `party_key` when state in (open, snoozed), else NULL; UNIQUE (the `contact_phones.is_primary_uniq` pattern) |
| `opened_at`, `last_inbound_at`, `last_outbound_at` | UTC |
| `channels` | set: email, sms, call, voicemail, web |
| `inbound_count` | since opened |
| `category` | client, lead, counsel, court_trustee, staff, vendor, vendor_pitch, automated_notice, spam, personal, unknown |
| `needs_reply` | AI: false for "Ok / thanks" and for calls handled live |
| `want`, `suggested_action` | AI, one line each |
| `priority`, `due_at` | AI + rules (next event on the matter, promised response time) |
| `owner_user_id` | from routing rules |
| `snooze_until`, `closed_at`, `closed_by`, `close_reason` | `replied`, `manual`, `dismissed`, `no_reply_needed`, `merged` |
| `ack_sent_at`, `ack_channel` | auto-reply bookkeeping |
| `source_refs` | JSON: last N `{table, id}` |
| `ai_call_id`, `triaged_at`, `triage_hash` | re-triage only when the inputs change |

`followup_events`: `item_id`, `at`, `actor` (system / user id / cta), `action`, `detail` JSON. This is the "cross-check against yesterday": days open, who closed what, what the digest showed.

`followup_cursors`: one row per source with the last processed id / timestamp.

Both item tables hold comms content, so they join the `sqlGuard` sensitive tier.

## 5. Engine

**Sweep** (`followup_sweep`, recurring, every 10 min; also poked from ingest when cheap):

1. Read new rows past each cursor, keyset in SQL, never the JS feed path:
   - `mail_messages` by `id` (primary key), for the mailboxes `followup_mailbox_ids` names. Inbound = not sent (the `SENT_WHERE` rule of step 4) and a sender that is not one of the firm's own addresses, and the row is `in_inbox` or carries a user label (a label not starting `\`).
   - `phone_event_log` by `id` (primary key), every line EXCEPT those `followup_excluded_lines` names. The line setting is an exclusion list, so a line added later is swept from its first event.
   - `comms_transcripts` by `(updated_at, id)` — F1 adds that index; the live table has none on `updated_at` and the read is a full scan with a filesort without it.

   A batch stops at the first row younger than 60 s by our own clock (`ingested_at`, `processed_at`, `updated_at`): an auto-increment id is visible only at commit, so a lower id can appear after a higher one was read, and a send's log row can land after the provider's echo. The three sources are processed as one stream in event time, so a text answered by an email closes the item.
2. Resolve each row to a `party_key` (`contact:<id>` through an ACTIVE `contact_phones` / `contact_emails` row). An unknown number or address that later becomes a contact is handled at the start of the next round: its item is re-keyed to the contact when the contact has no open item, and folded into the contact's open item otherwise (`close_reason = merged` on the loser).
3. Inbound → upsert the party's open item (`last_inbound_at`, `channels`, `inbound_count`, `source_refs`). A snoozed item that gets a new inbound re-opens.
4. Outbound to any identifier of the party after `last_inbound_at` → close with `replied`, but only an outbound a person sent: typed outside YisraCase, or sent through YisraCase by a signed-in staff member. A send YisraCase made can be a workflow, a sequence, a campaign or an acknowledgement, and an automated send must never answer a person. A send's log row says who sent it (`sent_by`, F1b): `>= 1` is a staff `users.user` and counts; 0 (an automation or API key) and NULL (a row from before F1b) do not, so a matching log row with either makes the send YisraCase's own (never `IS NOT NULL`: 0 is the automation). Per channel:
   - **Mail**: a `mail_messages` row carrying the `\Sent` label (Gmail: every send-as address and every client, since the mailbox mirrors `[Gmail]/All Mail`) or sitting in a Sent folder (`mailReadService`'s `SENT_WHERE` is the existing definition); AND no `email_log` row with source `outbound-%` and `sent_by` NULL or below 1 whose `message_id` is the row's `provider_id` (the gmail adapter logs the Gmail API id), its `message_id`, or its `message_id` in angle brackets (the smtp adapter logs nodemailer's bracketed Message-ID; `mail_messages` strips the brackets); AND From is not the `email_automations` address (whatever the log row's `sent_by`). The pabbly adapter logs `PABBLY-<ms>`, which matches nothing (`ref/plans.md`). The recipients are To and Cc minus the firm's own addresses; a send to no one else changes nothing.
   - **Text**: an outgoing `sms` row with no `rc_messages_log` success row with `sent_by` NULL or below 1 whose `rc_response` `$.id` equals the row's `raw_extra.provider_message_id`. Both are compared as JSON text, so a numeric RingCentral id and a Quo string id both match.
   - **Call**: outgoing, `provider_status` `Call connected` (RingCentral) or `completed` (Quo), and `ended_at − started_at` at least `followup_reply_call_min_s` (default 60).

   An outbound earlier than `last_inbound_at` answers an older message: it only moves `last_outbound_at`.
5. Hard drops before any AI, all narrow and all logged:
   - short codes, the firm's own lines and addresses (every `mailboxes.address`, aliases included, plus the firm domains of `emailIngestService.firmDomains`);
   - phone events with `suppressed = 1`;
   - mail whose `gmail_labels` include a label listed in a setting (4LSG: Court Notices, Cash App, the Marketing/ and Clio/ families — the filing SS's own Gmail filters already do), or whose sender matches a setting's pattern list (no-reply, mailer-daemon and the like).
   There is no "machine mail" mark on an ingest rule and no stored header on `mail_messages`, so the sweep cannot drop on `Auto-Submitted` / `List-Id` or on "a rule claimed it". Those headers exist only in the ingest envelope: `followup_touch` reads them there (§7). Everything the drops miss is triage's to classify.

**Triage** (AI, `lib/aiPrompts/followupTriage.js`): runs on items whose `triage_hash` changed. Input per item: party and roles, linked matter with stage and its Scheduled events in the 30 days from the item's last inbound date, open tasks, the last few inbound snippets and call summaries (with each summary's `reached_voicemail`), our last sends, each labelled staff / automation / unknown. Firm context from a setting (`followup_firm_context`), like `comms_summary_firm_context`. Output is strict JSON: `category`, `needs_reply`, `handled_live`, `want`, `suggested_action`, `priority`, `owner_role`, `ack_eligible`. All message content is wrapped as untrusted data. The AI never sends anything; it only fills fields.

A call with a transcript in `transcribed` (no summary yet, or its summary skipped) is triaged from the transcript text; a recording skipped as `short` or a call with no recording is triaged from the row alone (direction, status, duration) and is never assumed handled.

`category` in the dropped set (setting `followup_triage_drop_categories`; seeded spam, personal, vendor_pitch, automated_notice) → `dismissed`; else `needs_reply = false` → `no_reply_needed`. Neither for a restored party or for a bare call (nothing the model reads shows what the party wanted: no readable text). The item stays in `followup_events`. `personal` items keep no `want` text. As built: §13 F2.

**Spam screen** — the wf 27 contract, applied to every channel:

- the model proposes `category`; code decides the close (the rule above), never the model's free text;
- a dropped item is not gone: the page has a "Dropped" view with a one-click restore, and a restore is remembered for that party (a restored party is never auto-dropped again);
- the rule is replayed over the stored reference week (2026-12-01…09) before F3 sends anything: real people dropped must be zero;
- the acknowledgement reads the same verdict: nothing is sent to a party triage called spam.

**Routing**: `owner_role` → user via settings (the RG→SB pattern, `{{setting.KEY}}`-style keys), not user ids in code.

## 6. Surfaces

**Page** (`public/followups.html`, `routes/api.followups.js`): one row per item — who, channels, want, matter and next event, owner, days open. Filters: mine / all, category, state, dropped. Actions: Done, Snooze, Not needed, Reassign, Make task (creates a task linked to the item's matter, else its contact, records its id on the item's history, and closes it), Restore (dropped view), Flag (any item: a task for the reviewer; the item is not changed). Report a problem (no item): a task for the reviewer. Live through the existing sync bus. Registration is what Leads has: an entry in `public/js/featureRegistry.js` (`FEATURE_REGISTRY` + `DEFAULT_LAYOUTS`), the tab block and title in `public/index.html`; the route file mounts itself.

**Digest** (`followup_digest` internal function, recurring job): per recipient, the open items they own plus all unowned ones, grouped as due soon / new since last digest / still open (N days). Per-user settings: on/off, time, days. There is no per-user settings table: these are new columns on `users`, written by `POST /api/auth/update-profile` and edited in My Settings (`public/settings.html`), as `task_remind_freq` is. Workday-aware through `calendarService`. Rendering shares the page's read model so the two cannot disagree (the Leads page / lead-summary rule).

**Buttons in the digest** (CTA tool): Done / Snooze 2 days / Not needed under each item, acting through the page's action code (`followupActionService.act`), not a second close path (§13 F3b).

**Casey / MCP**: nothing to build. The routes are in the catalog, so Casey reads and proposes actions; a session key reads the tables under `sql.ro.sensitive`.

**Leads**: later, the Leads page shows this list filtered to `category = lead` beside its own rows. Leads is built from workflow runs, cases, the stage log and appointments and reads no communications, so this is two read models joined on the case / contact, not Leads re-based onto `followup_items`. Until then both exist.

## 7. Automated acknowledgement

Engine pieces are generic; the message itself is tenant config.

- **Trigger**: on ingest, not on the sweep (it must go out within a minute or two). An email or phone ingest rule starts a workflow directly (action type `workflow`; the workflow's init data is the message envelope — for mail it includes `headers` and `mailbox.message_row_id`); the website path is steps in the lead workflow (wf 27 at 4LSG, which today sends the lead nothing).
- **One new generic function** (`followup_touch`): upserts the item for this inbound and returns the facts a workflow needs — `is_first_in_window`, `category`, `ack_eligible`, `consent_ok`, `office_open`, `next_open_at`. The workflow's own condition and send steps do the rest with the existing send functions and templates. No single-purpose "send ack" function. Email needs a category before it may answer (ruling 5), so the touch triages the item in the same call when it has none.
- **Hard guards in code** (the AI can only narrow, never widen):
  - at most one acknowledgement per party per open item; none if staff replied within a configurable window;
  - email: never to a message whose envelope carries `Auto-Submitted`, `List-Id` or a no-reply sender; ours carries `Auto-Submitted: auto-replied`. The send path cannot set that header today (`emailService` allows three list headers, on bulk sends only): F5 adds one generic option to `send_email` for it;
  - never to contacts holding a court, trustee, judge or opposing-counsel role, or to their domains;
  - texts honour opt-out and consent state: `consent_ok` is `optoutService.findOptedOut` for the destination, and `send_sms` refuses an opted-out number on its own (`assertNotOptedOut`); a text-back to someone who only called is its own switch (default off until SS rules);
  - nothing to `spam` or `personal`.
- **Content**: a fixed template per channel with variables, marked automated; no legal advice; says when the office reopens when it is closed (Shabbos / Yom Tov aware); states the promised response time. That time becomes the item's `due_at`, so the promise is tracked on the page and in the digest. Not AI-written per message: the text carries a promise and a disclaimer the firm signs off on once, and a model that writes from the inbound message can be steered by it.
- **Calls**: Sona already answers the office line. This covers voicemails on direct lines.

Default wording (ruling 10). Each text, its subject, the response time it promises, its sender and each channel's on / off switch are registered settings the workflow steps read (`{{setting.KEY}}`), so a change is made in Config and not in the workflow. At the website acknowledgement the run has no case or appointment, so `{{firm.name}}` and `{{firm.phone}}` are the firm's own: every listed site is acknowledged in the firm's name. A site's own name needs a brand on the run, which is not built.

The website acknowledgement goes only to submissions from the sites a setting lists (`web_ack_sites`, csv of `lead_site_short` values; seeded `LSG,MDBL`, so yisracase.com sends none), and only to a submission the final spam verdict cleared (`spam_final = no`). Its texts may hold four placeholders and no others: `{{first_name}}` (the first word of the name the lead typed, when it is 1–30 letters, apostrophes or hyphens; otherwise, or with no name, the greeting reads "Hello,"), `{{firm.name}}`, `{{firm.phone}}` and `{{response_time}}` (the `web_ack_response_time` setting). Each channel has its own sender setting; blank means the firm default (`email_automations`, `sms_default_from`). The text is not sent when the form's preferred contact is email; the email always is. As built: §13.

Website, email (F0):

> Subject: We received your message
>
> Hello {{first_name}},
>
> Thank you for contacting {{firm.name}}. This is an automated message to confirm that your inquiry reached us.
>
> Someone from our office will contact you within {{response_time}}. If it is urgent, please call us at {{firm.phone}}.
>
> Please do not reply with confidential details. This message is not legal advice and does not make us your attorneys.
>
> {{firm.name}}

Website, text (F0):

> {{firm.name}}: we received your inquiry and will contact you within {{response_time}}. Urgent? Call {{firm.phone}}. This is an automated message. Reply STOP to opt out.

Email reply, voicemail and text acknowledgements (F5) use the same sentences with the first line changed ("We received your email / voicemail / text").

Before go-live SS is asked about: the wording, the text-back-to-callers switch, the promised response time (default: one business day), and which lines send.

## 8. Access

- Capabilities `followups.view` (the list and details) and `followups.manage` (the actions), declared in `lib/capabilities.js` (`CAPABILITIES`, `ROLE_CAPS`; `tests/capabilities.test.js` pins the set): staff, attorney and admin hold both; `it` passes as a non-root capability, `su` passes everything. Leads has none.
- An item's `want` and snippets are comms content. v1 shows them to anyone who may open the page, which matches the Log tab: the 2026-10-22 ruling (`ref/plans.md`) leaves logged-only rows ungated and defers the real decision to a roles / access arc. Per-channel hiding (`channel_grants`, `comms.read_all`) joins when that arc rules.

## 9. YCv3 conformance

| In code (generic) | In config (per tenant) |
|---|---|
| Sources via phone and mailbox adapters | Which mailboxes and lines count; drop labels and sender patterns |
| Items, auto-close, snooze, merge, events | Close thresholds (min connected call seconds, reply window) |
| Triage prompt skeleton and JSON contract | Firm context text; category → owner-role map |
| "Next event on the linked matter" from unified events | Look-ahead days |
| Digest renderer | Per-user time / days; sender |
| `followup_touch` and the guards | Acknowledgement workflows, templates, promised response time, text-back switch |

Tenant-local tables, no module-scope caches, jobs ride `scheduled_jobs`. No user ids, line numbers, label names, "341" or "SS" in code.

## 10. Slices

| Slice | Contents | Result |
|---|---|---|
| F0 | Website acknowledgement: send steps + templates in the lead workflow | Ships alone, on the default wording |
| F1 | Migration (three tables, the `comms_transcripts (updated_at, id)` index, the sensitive tier), `followup_sweep`, party resolution, reply detection, cursors, drop settings, 14-day dark backfill; real-MySQL twin | Table fills; nothing visible |
| F2 | `followupTriage` prompt, firm-context setting, routing settings, the spam-screen contract; eval against 2026-12-01…09 (the hand-built list is the reference) | Items are classified |
| F3 | Digest function + per-user columns + My Settings + recurring job | SS gets the 6 PM email; the manual pass ends |
| F4 | Page, actions, dropped view, feature registry, sync bus, capabilities | Staff can work the list |
| F5 | `followup_touch`, guards, the `send_email` auto-reply header option, acknowledgement workflows for text / voicemail / email; SS gate; ships dark behind a setting | Automated replies live |
| F6 | CTA buttons in the digest (built early, as F3b); Leads beside the list; Casey note | |

F0 and F1 run in parallel. Go / no-go after F2: if triage quality on the reference week is poor, fix the prompt before anyone receives an email.

## 11. Risks

| Risk | Mitigation |
|---|---|
| False "waiting" rows (SS replied from his own phone) | Done button in page and email; show days open so stale rows are obvious; consider a weekly "still open?" sweep |
| A missed item (worse than a false one) | Hard drops are narrow and logged; AI dismissals stay in `followup_events` and in the Dropped view; F2 eval measures recall against the reference week |
| Personal content in a digest | `personal` category closes the item and stores no text; eval includes the two personal calls from the reference week |
| Acknowledgement sent to a court, trustee or opposing counsel | Role and domain guards in code, not AI |
| Mail loop | `Auto-Submitted` in and out; one per item |
| Prompt injection from inbound mail | AI output is fields only; no send or write depends on free text; the acknowledgement is a fixed template |
| Cost | Triage only on changed items; `ai_calls` + spend cap |
| Sweep load | Keyset by primary key on `mail_messages` and `phone_event_log` (EXPLAIN: range on PRIMARY); the transcripts read needs the F1 index |
| A voicemail the archive never fetched | The item still opens from the call row; triage has no transcript and never assumes it was handled |
| An inbound recorded after the firm's reply was already swept (a late webhook, a recovered text) | It opens a new item, because the reply was read first. This is the safe side: a false "waiting" row that someone marks done |
| A reply sent through YisraCase whose log row does not name a staff member does not close the item (rows written before F1b, the legacy `/ringcentral` shims, mail from the `email_automations` address) | Step 4 reads `sent_by` NULL as "not a person", the same as 0: the row stays waiting until someone marks it done. This is the safe side: a false "waiting" row, never a person left unanswered behind an automated message |

## 12. Verified from code and the live DB (2026-12-09)

1. **Mail direction.** `mail_messages` has no direction column. Mailbox 2 mirrors `[Gmail]/All Mail` only; sent mail is there with the `\Sent` label whatever client sent it (212 such rows 12/1–12/9, from stuart@, it@ and automations@). `mailReadService` (`SENT_WHERE`, `placeOf`) is the existing "is this sent" rule; an alias box uses the From address instead, because Gmail labels every send-as address `\Sent`. Non-Gmail mailboxes show sent mail only where their Sent folder is configured (mailboxes 7–9 are). Reply detection works.
2. **Transcripts.** States: pending, transcribing, transcribed, summarized, skipped (`restricted`, `no_transcribe`, `short`, `over_cap`), failed, purged. `transcribed` without a summary means the summary queue (`comms_summaries`) skipped it, failed, hit the AI cap or is off — the text is still there. Since 11/25: 112 summarized, 98 transcribed, 13 skipped short. A row exists only for an archived recording or voicemail.
3. **Machine mail.** No such mark exists. A rule match is recorded only in `email_ingest_executions.metadata.matched_rules`, linked to a mirror row by message id; no rule type, category or flag says "machine". `mail_messages` stores no headers. The sweep's mail drops are therefore label- and sender-based (§5); header checks happen at the touch (§7).
4. **Consent.** Keyed by destination, not contact or line. `optoutService.findOptedOut(db, channel, dest, opts)` answers "is this number opted out"; `assertNotOptedOut` is the automation gate and the workflow `send_sms` / `send_email` functions call it. `phoneService.sendSms` itself checks nothing. Operational email is never blocked; only marketing mail reads a scope.
5. **Rule → workflow.** Both email and phone ingest rules can start a workflow with the message as init data (`lib/actionDispatchers.js`). Email test replays skip workflow actions; phone has no such gate.
6. **Leads.** Read model in `leadsService.buildLeadRows` / `getLeads`: runs of the lead workflows plus intake-pipeline entrants, keyed `case:<id>` or `run:<id>`. No communications are read (§6).
7. **Page and user settings.** §6.
8. **Capabilities and the comms grant.** §8.
9. **Sona transfers.** Nothing in the data marks a call as Sona-answered or transferred. A Quo call that was answered and then went to voicemail is `completed` and can hold both a recording and a voicemail. Only the transcript tells; the summary's `reached_voicemail` is the usable signal.

Also found:

- RingCentral voicemails are not in the data as voicemails: `comms_media` holds 6 `rc_message` voicemails, the newest from 2024. An RC voicemail is visible only as an `Accepted` call whose recording, if any, holds the message.
- 41 Quo voicemails captured 12/2–12/8 sit in `comms_media` as `pending` (not archived, so not transcribed); before 12/2 they were archived within the day.
- `phone_event_log.id` is `int unsigned`; `comms_transcripts.phone_event_id` and `comms_media.source_id` are `bigint unsigned`.

## 13. As built

### F0 — the website acknowledgement (2026-12-09)

wf 27 v13 sends a website lead one automated email, and a text when its switch is on, after the final verdict clears the submission and after step 7 has the contact. Definition payload: `ref/migrations/2026-12-09_wf27_v13_web_ack.json`, built by `scripts/followupsF0Wf27V13.js` (the one source; it also writes both console snippets and fails `tests/followupsF0.test.js` when they drift).

**Steps.** Base v12 (50 steps). Seven steps are appended and two targets move; nothing is renumbered.

| Step | What | Next |
|---|---|---|
| 7 contact ok? | unchanged but its targets | created → 51, updated → 51 (both were 8); else 27 |
| 51 ack: clean lead? | `evaluate_condition` | `spam_override` set → 8 (a "Not spam" re-entry gets none); `spam_final == 'no'` → 52; else → 8 |
| 52 ack: compose | `custom_code`, safe mode (`scripts/followupsF0WebAckCompose.guest.js`) | sets `ack_*` |
| 53 ack: email? | `ack_email == '1'` | 54, else 55 |
| 54 ack: send email | `send_email` from `ack_from` to `ack_to`, plain text | 55 |
| 55 ack: text? | `ack_sms == '1'` | 56, else 57 |
| 56 ack: send text | `send_sms` from `ack_sms_from` to `ack_sms_to` | 57 |
| 57 → lead case | `set_next` | 8 |

52, 54 and 56 are error policy ignore, no retries: a failed compose sets no variables, so 53 and 55 skip both sends; a failed send falls through; intake always reaches 8. A retry could send twice once a provider has taken the message. An opted-out number is a skip, not a failure.

**Why a compose step.** The engine resolves placeholders in one pass (`lib/settingRefs.js` header), so a `{{firm.name}}` inside the text of a `{{setting.KEY}}` would reach the lead literally. Step 52 reads the settings and fills the four placeholders itself, once: a value is never scanned again, so a lead who types a placeholder into the name field gets it back verbatim. The step's own code holds no double braces, because the engine resolves the code too. A general expansion in the engine is deferred to F5 (`ref/plans.md`, Follow-ups).

**Compose rules.** Each channel needs: its switch (anything but `'0'` is on), the site in `web_ack_sites` (case-insensitive), an address, a sender (the setting, else the firm default), and a text with only the four placeholders, each with a value. A text holding any other placeholder, or a stray brace pair, turns its channel off; the registry refuses such a text on save (`ackTemplateCheck`). A placeholder the text uses whose value is empty (`{{firm.name}}`, `{{firm.phone}}`, `{{response_time}}`) also turns that channel off, so "within ." is never sent. `{{first_name}}` is the one exception: the lead chooses both the name and the address it goes to, so the first word is used only when it is 1–30 letters (any script, with their marks), apostrophes or hyphens; anything else (a URL, an address, digits) and a blank name drop the placeholder and the space before it ("Hello,"). The text also needs a lead phone of 10 digits, or 11 starting with 1, and a preferred contact that is not exactly `email`. `{{firm.phone}}` is written `(248) 555-0100` when it has 10 digits. `ack_note` records why a channel is off, for the run history.

**One per run.** The acknowledgement is per run, not per person: a second submission from the same person is acknowledged again. The per-party guard (one per open item) arrives with F5's `followup_touch`.

**Settings.** Nine keys, Config → Firm → Automated acknowledgements (`lib/settingsRegistry.js` section `acks`): `web_ack_email_on`, `web_ack_sms_on`, `web_ack_sites`, `web_ack_response_time`, `web_ack_email_subject`, `web_ack_email_body`, `web_ack_sms_body`, `web_ack_email_from`, `web_ack_sms_from`. A missing row fails step 52 (`settingRefs`), so nothing is sent until `scripts/followupsF0AckSettings.js --apply` has seeded them (inserts missing rows only, with the wording above; a row already there is kept).

**Logging.** `send_email` and `send_sms` do not write the contact's log. The lead's Log tab shows the acknowledgement through ingest: the automations mailbox and the office line are ingested, and the row is matched to the contact by the lead's address and phone, as any outbound message is.

**Order.** Deploy the backend (the registry; v12 reads none of these keys, and a row seeded before the registry knows it would show under Automation variables), seed the settings (`--apply`; the script checks registration against its own checkout, not the live backend), run `scripts/followupsF0Wf27V13Draft.snippet.js` in the YisraCase console (asserts every v12 step, writes the draft, re-reads it), then `scripts/followupsF0Wf27V13Publish.snippet.js` (asserts the draft and that the live backend holds every setting, registered — the live check — then publishes; a rerun once v13 is live ends on GO, nothing to do).

**Replay** (`tests/followupsF0.mysql.test.js`, stored submissions walked through v13 on a real engine, sends stubbed). The 11 v12 runs: 5 reached 51 and all 5 were acknowledged (5 emails, 4 texts; the fifth asked for email); the 6 spam drops, walked from 51 anyway, got none. 30 earlier runs (v5–v8, verdict mapped): 26 reached 51, 23 acknowledged (23 emails, 14 texts); 2 suspicious and 1 yisracase.com submission got none. No spam drop and no re-entry was acknowledged.

Tests: `tests/followupsF0.test.js`, `tests/followupsF0.mysql.test.js`.

### F1b — who sent each outgoing text and email (2026-12-09)

`rc_messages_log.sent_by` and `email_log.sent_by` record who sent each outgoing text and email — the `users.user` of the signed-in staff member who typed it (the actor under live View-as), 0 for an automation or an API-key caller, NULL for rows written before F1b and for the legacy `/ringcentral` shims. Every call of `phoneService.sendSms` / `sendMms` and `emailService.sendEmail` / `sendEmailDirect` is pinned with its value in `tests/followupsF1bSentByCallers.test.js`, and a log write refused for a missing column raises one error alert per table per day (`lib/logWriteAlert.js`). F1's reply rule reads it (`sent_by >= 1`, never `IS NOT NULL`; F1 below).

### F1 — the sweep (2026-12-09)

Built: `scripts/followupsF1Migrate.js` (CHECK / `--apply` / `--backfill-days N` / `--job`; applied SQL in `ref/migrations/2026-12-09_followups_f1.sql`), `services/followupSweepService.js` (its header is the contract), `lib/internal_functions/followupSweep.js`, the six settings in `lib/settingsRegistry.js` (Config → Firm → Follow-ups, and `followup_sweep_enabled` under system switches), `followup_items` and `followup_events` in the `lib/sqlGuard` sensitive tier, `followup_sweep` in `CTA_FN_DENYLIST` (and its copy in `public/ctaManager.html`). Tests: `tests/followupSweep.mysql.test.js` (real engine), `tests/followupSweep.test.js`. Ships dark: `followup_sweep_enabled` is seeded `'0'`, and the recurring job (every 10 min) returns at once while it is — it takes the tick lock, reads the settings and writes no item, event or cursor (the job runner still records its `job_results` row).

The rollout runs in this order: `--apply` (tables, index, cursors, settings) → land and deploy → `--backfill-days 14` (the switch still `'0'`) → `--job` → turn `followup_sweep_enabled` on. `--apply` never writes the job row. A tick against a backend without the function throws `Unknown internal function`, records a failed `job_results` row and raises an `error` system alert every 10 minutes. `--job` therefore refuses, writing nothing, unless all three hold: the schema is complete, the switch reads `'0'`, and the live build registers `followup_sweep`. The script reads that last one from the `commit` of `GET /api/version`, greps that commit's `lib/internal_functions/` in the checkout's git, and refuses a commit the checkout has not fetched. The grep covers only what the registry loads: top-level `*.js` files, neither `index.js` nor `_`-prefixed, with the definition at the start of a line. A job row that is already there gets a GO only when its fields are the sweep's and the live backend registers the function. A wrong row is a NO-GO naming its id. `scheduled_jobs.idempotency_key` has no UNIQUE constraint, so `--job` runs its check and a plain INSERT under a named lock. CHECK prints which stages are done and names the next one; it reports the job row's fields only, never "done", since it does not ask the live backend.

Settings (each validated by the registry; a value the sweep cannot read stops the tick and raises one `error` alert a day, `followup_sweep_config`):

| Key | Seed (4LSG) | Meaning |
|---|---|---|
| `followup_sweep_enabled` | `0` | on unless `0` |
| `followup_mailbox_ids` | `2` | mailboxes swept; empty = no mail is read |
| `followup_excluded_lines` | empty | 10-digit lines NOT swept (step 1) |
| `followup_drop_labels` | Court Notices, Cash App, Marketing, Clio, IT, Court News, ICLE, NACBA, Detroit Bar Association | a label, or anything nested under it (`Marketing/Linkedin`), exact spelling |
| `followup_drop_senders` | `*noreply*@*`, `*no-reply*@*`, `*donotreply*@*`, `*do-not-reply*@*`, `mailer-daemon@*`, `postmaster@*` | `*` globs, case ignored, whole address; matched without a regex |
| `followup_reply_call_min_s` | `60` | step 4, calls; blank = 60 |

How it differs from §4–§5, and the calls made within them:

- **Transcripts only mark.** A transcript never opens or closes an item. It adds the `voicemail` channel to the open item of an incoming call when its summary says `reached_voicemail: true` OR its `comms_media.kind` is `voicemail` (the second is not in step 1; a Quo voicemail is a voicemail before any summary exists). Restricted media are skipped.
- **Event time** (step 1's ordering): mail `LEAST(COALESCE(date, ingested_at), ingested_at)` (a Date header can lie, but never later than we saw the message); texts the earlier of `raw_extra.ts` (the provider's time, ISO UTC) and `processed_at` (stamped when we stored the row, so a text the delivery sync recovered late would look newer than it is), except that a `ts` more than 7 days before `processed_at` is not believed (`TEXT_TS_MAX_EARLY_S`; counted as `text_ts_ignored`; live, the largest real gap in 90 days was 42 h); calls `raw_extra.started_at` (falling back to `processed_at` when absent); transcripts `updated_at`.
- **Exactly once.** Each applied event writes its item change, its `followup_events` row and its source's cursor in one transaction; rows that change nothing only move the cursor at the end of the round. A tick that dies resumes after the last applied row. A cursor only moves forward, and an applied event's cursor write must hit its row: a second tick running beside one whose lock connection died stops (`FOLLOWUP_CURSOR_MOVED`) instead of applying a row twice.
- **Cursors start at "now".** The migration seeds each cursor at the newest row, so the first tick reads only what arrives after it. The 14-day backfill of §10 is `--backfill-days 14`: under the sweep's tick lock it checks that `followup_items` is empty and moves the three cursors back in one transaction, then runs the sweep to the end with the switch still off and prints counts and every drop. A backfill that fails after moving the cursors names `--backfill-resume`, which sweeps on from where it stopped (each row still applies once). The flags exist only on the script, so the recurring job can never start one.
- **Drops are counted, not stored per row.** "All logged" (step 5) = the tick's result, which the recurring job stores in `job_results.output_data`: counts by `source.reason`, label drops per label, sender drops with the addresses (capped at 50 a tick; the backfill lists all). Phone drops also include `suppressed`, the `firmToFirm` flag, excluded lines, the party (`short_code` for 3–6 digits, `non_10_digit` for international or malformed, `no_party` for none), the firm's own lines (every `phone_lines` row, inactive ones included) and a text the delivery sync recovered as history (`raw_extra.backfill`). Mail drops also include a message neither in the inbox nor user-labelled, `backlog` (stored more than 3 days after its Date header: a folder newly added to ingest or a UIDVALIDITY re-key stores old mail as new rows; an ingest outage longer than that drops what it catches up on) and `date_future` (a Date more than a day after it was stored: its age is unknown).
- **A tick** runs rounds until it is caught up, and starts no new round once 120 s have passed (the round in progress finishes); a second tick at the same time returns `skipped: 'locked'` (GET_LOCK).
- **`followup_events.actor`** is written `system` (F1), `user:<users.user>` (F4) or `cta` (F3b, a digest button; `detail.for_user` names the person).
- **`case_id`** stays NULL in F1; triage links it (F2 below).
- **Re-keying** picks only the open unknown items whose identifier now resolves to a contact (a join on the active-uniq columns), so unknown parties that never become contacts cannot crowd the 500-item scan.
- **Staff sends** (F1b's column): a send through YisraCase closes an item when its matching log row has `sent_by >= 1`; a row with 0 or NULL keeps it a YisraCase send (`outbound_via_app`). When one send has two matching log rows, one staff and one not, it counts as YisraCase's own. Mail from the `email_automations` address never closes, whatever its `sent_by`.
- **Not poked from ingest.** Step "also poked from ingest when cheap" is not built: F1 changes no ingest code, so an item appears within one tick (10 min plus the 60 s lag).
- **Snooze expiry** is not acted on by the sweep: a snoozed item's stored state changes on a new inbound only. F4's read model shows an expired snooze as open (F4 below); nothing writes it back (`ref/plans.md`).

### F2 — triage (2026-12-09)

Built: `services/followupTriageService.js` (its header is the contract), `lib/aiPrompts/followupTriage.js` (prompt v4), the triage stage at the end of `runSweep` (`services/followupSweepService.js`), `scripts/followupsF2Migrate.js` (CHECK / `--apply`: the twelve settings and two column comments), `scripts/followupsF2Eval.js` (the checkpoint: `--reference`, `--dry`, `--retriage`), the settings in `lib/settingsRegistry.js`. Tests: `tests/followupTriage.mysql.test.js` (real engine; the model stubbed at `aiService`), `tests/followupTriage.test.js`. No table or column is added. Ships dark: `followup_triage_enabled` is seeded `'0'`.

**Where it runs.** Stage two of every `followup_sweep` tick, after the rounds, under the same tick lock, so the sweep and triage are one writer of `followup_items` and no verdict lands on an item the sweep changed meanwhile. Never in the backfill (`opts.force`), and only when the tick's rounds caught up: a sweep stopped on its budget may not have applied a person's send yet, and triage would close `no_reply_needed` what F1 is about to close `replied` — the tick result then says `triage: {stop: 'sweep_behind'}`. Its own switch, on unless `'0'`. A crash is the stage's: the tick result carries `triage: {stop: 'error'}` and the sweep's own work is already committed. It raises one `followup_triage_error` alert, graded by the convention in CLAUDE.md (`crashGrade`): a transient crash (a timeout, a socket, a deadlock or lock wait, a 429 or 5xx) that is the first of the firm-local day is a `warning`; repeated that day, or not transient, an `error`. Dedup key `followup_triage_error:<severity>:<firm-local date>`. The job log line ends `triage=called:… kept:… dismissed:… no_reply:… failed:…`.

**What is sent, and when.** Every OPEN item whose `triage_hash` changed (snoozed and closed items are not triaged). The hash covers only facts that change when something happens: the item's inbound refs, each shown call's newest transcript id and state once it has settled (`transcribed`, `summarized`, `skipped`, `failed`, `purged`; a `pending` or `transcribing` one is no fact yet, so it re-sends nothing), F1's own record of the newest send it counts as a person's answer to this party (`followup_items.last_outbound_at`, moved after F1's commit lag and by its recipient rule; an automated send, a pre-F1b app send, a call that did not connect or ran short never moves it, however many follow an answer, so none re-sends anything), the linked case id and stage, the case's Scheduled event ids and their dates inside a window of 30 days from the item's last inbound date (anchored on the inbound, never on today), and the open task ids (ids only: Pending → Due Today → Overdue is the clock). Nothing in it reads the clock, so an unchanged item is never re-sent as the days pass (pinned: the clock moved 1 and 5 days, a task turning Overdue). The facts are read for every open item every tick, without any message text or outbound row; the text and the outbound rows are read only for the batch about to be sent (the outbound query numbers each party's rows first and runs the via-app probes over the rows kept — measured on live data 2026-12-09: ~0.35 s for a batch of 8 of the busiest parties; the earlier shape, probing every outgoing row before the window and in every tick's facts pass, took ~19 s for 320). An item touching a row younger than F1's commit lag (60 s) — on its party's phones, in its mail threads, or among its inbound rows; two index range reads in the facts pass — is deferred a tick, before the batch is cut, so a deferral never costs a slot: a send's log row can land after the provider's echo, and until it does an automated text would read as a person's. What the model reads is the same facts with their text, plus today and "in N days" beside each event, and the office's sends (`last_outbound`): among the newest outgoing rows (10 per party phone or mail thread), the sends that reached this party (F1's recipient rule — a thread reply to the trustee alone is not on the client's item), newest first: the newest a person sent and up to two newer sends that are not one, each labelled `by: staff | automation | unknown` from F1's own attribution (the `email_automations` address first, whatever the log row says; then `classifyPhone` / `classifyMail`; `sent_by` 0 is automation) and `after_newest_inbound` (set by code against F1's `last_inbound_at`; on an open item a person's send never is), a call with its status and seconds. Every inbound and outbound row carries its firm-local date AND time (F1's clock), so the model can tell an answer to an older question from one to the newest; the prompt says a send answers only messages sent before it. A person's answer older than those ten rows is not shown (it is still the hash's fact). The prompt says a send answers the party only when a person sent it and its text answers them, and a call only when it connected and lasted. An inbound row with no readable text says `no_text: true` (a mail also its attachment count). It rides as `userInput` (aiService's `<untrusted_user_input>` block and its DATA guard) as JSON with every `<` / `>` escaped, so a message cannot close the block; the firm context and the staff-by-role list are trusted `vars`, escaped to `&lt;` / `&gt;`. A party is a contact (name, and its matters' number, type, stage and relation), an `unknown_number`, or a sender address — never shown as a number. Digits can still reach the model inside what people wrote or the firm stored: message bodies and signatures; a `from_addr`, or an `email:` party, that is an SMS-gateway address; task and event titles; docket numbers. Never `contact_ssn`, a date of birth or a street address, no content of restricted media (a withheld call shows `content: 'withheld'`). `logContent: false`: the `ai_calls` row keeps tokens and cost, no text. The call is `outputType json`, `noRetryOnStop`, 30 s, `max_tokens` 1200, `consumer_ref followup_item:<id>`.

**Code decides** (`decide()`), in this order:

| Case | Result |
|---|---|
| a restored party | stays open (`kept: restored`) |
| a bare call | stays open (`kept: bare_call`) |
| `category` in `followup_triage_drop_categories` | `dismissed` / `dismissed` |
| `needs_reply = false` | `done` / `no_reply_needed` |
| otherwise | stays open |

- *Restored*: a `followup_events` row `restored` (F4 writes it) on any item whose `party_key` is one of this item's identifiers — its own key, and for a contact `contact:<id>` plus every active `phone:` / `email:` of the contact. A restore under an unknown number therefore holds once the number becomes a contact.
- *Bare call*: nothing the model reads shows what the party wanted — no readable text among the shown inbound: no mail or text whose text is non-blank once clipped (an attachment-only email, an empty MMS, a whitespace-only body count as none), and no shown call whose newest transcript has a non-blank summary or text (restricted media count as none, and so does a transcript the model is not shown: a call past the five shown, a voicemail mark, an older transcript behind a pending or restricted one). An inbound call beside a text or a mail the model saw is decided normally. An item whose source rows are all gone counts as bare.
- The answer is validated strictly (every key, every enum, booleans as booleans, `want` / `suggested_action` a string of at most 255 characters or null). `personal` stores no `want` / `suggested_action`, in the row or the event. The owner is `followup_owner_<role>` (`office` → `followup_owner_default`), else `followup_owner_default`, else NULL — unless a person reassigned the item (F4): an item with a `reassigned` event keeps its owner through every re-triage, decided inside the verdict's one UPDATE. `case_id` is linked by code (`bestCase`: an active case — stage not Closed / Concluded — with the soonest Scheduled event on or after the item's last inbound date, else the newest `case_open_date`, else the highest id; closed cases only when there is nothing active), never by the model. `priority` is the model's; the "event within 3 days" raise is the clock, so it is computed at READ time (`effectivePriority`) and never stored. `handled_live` and `ack_eligible` live in the event's detail only (F5 reads them).
- A verdict writes the item and its event (`triaged`, `dismissed` or `no_reply_needed`; detail `{verdict, hash, ai_call_id, kept, model, prompt_version}`) in one transaction, guarded on `state = 'open'` and the same `last_inbound_at` as when it was read: a new inbound meanwhile makes it `raced`, and the next tick re-sends it. A verdict span that loses a lock (`ER_LOCK_DEADLOCK` / `ER_LOCK_WAIT_TIMEOUT` — an F4 click locks in the reverse order) re-runs once; a second loss is `raced` too (nothing written, the hash unset) and the batch goes on.
- A new inbound after a triage close opens a FRESH item (the closed one's `open_uniq` is NULL); the closed item stays closed, with its verdict.

**Failure.** A failed call or an invalid answer writes `triage_failed` `{hash, code, why, prompt_version}` and leaves the item open and untouched. After 3 failures on the same hash under the same prompt version it is skipped until the hash changes or the prompt version does. Nothing ever closes on a failure.

**Bounds.** `followup_triage_batch` calls a tick; no call starts after `followup_triage_budget_s`; `followup_triage_daily_cap` calls a firm-local day, counted from `ai_calls` (`prompt_key followup_triage`: every attempt, aiService's JSON retry and the dry runs included). At the cap no call starts, the tick result says `capped`, and ONE `warning` alert is raised a day (`followup_triage_cap:<date>`), so a hash bug cannot spend without bound. A bad setting stops triage (not the sweep) with one `error` alert a day (`followup_triage_config`). Worst case, a tick spends its sweep part (normally under a second, at most about 120 s) plus the budget and one call still in flight — 30 s, twice if aiService's JSON retry runs — so about 90 s of triage. The scheduled-job runner runs jobs one after another, so the other jobs due in that batch wait behind it; its stuck-job recovery is 15 minutes.

**Settings** (Config → Firm → Follow-ups; the switch under System → Switches). Seeded by `scripts/followupsF2Migrate.js --apply`, which inserts only missing rows and keeps a row already there:

| Key | Seed | Meaning |
|---|---|---|
| `followup_triage_enabled` | `0` | on unless `0` |
| `followup_firm_context` | the firm's `comms_summary_firm_context` + four generic triage lines (or the four alone when both exceed 4,000 characters) | trusted context, ≤ 4,000 characters |
| `followup_triage_model` | `claude-haiku-5-5` | or `claude-sonnet-5-5` (the two models aiService has run); blank = haiku |
| `followup_triage_batch` / `_budget_s` / `_daily_cap` | `8` / `30` / `600` | 1–50 / 5–120 s / 0–10,000 (0 = no calls) |
| `followup_triage_drop_categories` | `spam,personal,vendor_pitch,automated_notice` | categories that dismiss |
| `followup_owner_attorney`, `followup_owner_case` | blank | no existing setting names those people |
| `followup_owner_intake` / `_billing` / `_default` | copied from `lead_followup_assignee` / `billing_tasks_to` / `default_task_assignee` at `--apply` time | |

**Rollout.** `node scripts/followupsF2Migrate.js --apply` (BEFORE the backend: the switch must read `'0'` before the code that obeys it is live; it also refreshes the `followup_items.category` and `followup_events.action` comments, comment-only, refused unless the live column is exactly the restated definition) → land and deploy → `node scripts/followupsF2Eval.js --dry --limit 20` (triages open items and prints each verdict and what code would do; writes no item or event; `consumer_ref followup_dry:<id>`; the cap counts it) → the switch on → `--reference local/<file>` (the scorecard: GO only when no real person was dropped). After a prompt change, `--retriage --since <date> [--apply]`, under the sweep's tick lock: clears the hash of open items and re-opens what triage itself closed (an item whose LATEST `followup_events` row is the system's `dismissed` / `no_reply_needed`), never when the party has an open item or ANY later item (a later item closed `replied` means the party was answered since) under any of its identifiers — its key, its contact (also the contact that now holds a `phone:` / `email:` key), and that contact's active identifiers, never a `replied`, `merged` or person-closed item.

How it differs from §4–§5:

- **Categories**: eleven, underscored: `client`, `lead`, `counsel`, `court_trustee`, `staff`, `vendor`, `vendor_pitch`, `automated_notice` (newsletters, bulletins, court and government mailing lists — the `updates.uscourts.gov` mail), `spam`, `personal`, `unknown`.
- **The events window** is 30 days from the item's last inbound date, not 14 from today: a window on today would change the hash every day.
- **The dropped set** is a setting, and two code rules beat it (restored, bare call).
- **Website submissions are not items**: nothing opens a `web` item yet (`ref/plans.md`).

### F3 — the daily digest (2026-12-10)

Built: `services/followupDigestService.js` (its header is the contract), `lib/internal_functions/followupDigest.js`, `scripts/followupsF3Migrate.js` (CHECK / `--apply` / `--job`; its statements are kept at `ref/migrations/2026-12-10_followups_f3.sql`), `scripts/followupsF3DryRender.js`, the digest columns in `POST /api/auth/update-profile` and My Settings (`public/settings.html`), four settings in `lib/settingsRegistry.js`, `followup_digest` in `CTA_FN_DENYLIST` (and its copy in `public/ctaManager.html`), `calendarService.isSlotRestricted` exported. Tests: `tests/followupDigest.mysql.test.js` (real engine), `tests/followupDigest.test.js`, `tests/mySettings.test.js`, the send-site row in `tests/followupsF1bSentByCallers.test.js`, the four keys in `tests/settingsRegistry.test.js`'s classification snapshot. Ships dark: `followup_digest_enabled` is seeded `'0'`, and every person's own switch defaults off.

**Who gets it, when.** Three columns on `users`: `followup_digest_on` (default 0), `followup_digest_days` (SET of day names; NULL = `followup_digest_default_days`, `''` = no day), `followup_digest_time` (TIME, office time, on the 5-minute grid from 00:00 to 23:50 — the route and the default-time setting refuse anything else, since a 5-minute tick never reaches 23:58 on its date; NULL = `followup_digest_default_time`). The recurring job ticks every 5 minutes. A person is due when the switch is on, `users.email` is set (the column the task reminder mail uses), they are active staff (`STAFF_WHERE`: `user_auth LIKE 'authorized%'`, a role, not the `automation` role, not user 0 — a disabled login keeps its switch and its email; an authorized login with no role gets nothing too, and live has none) whose roles hold `followups.view` (F3b: someone who cannot open the page gets no digest and no ledger row), today's ledger row is absent or a retryable `failed` (read before any calendar lookup, so Hebcal is asked only for people still to send), today's office date is one of their days, their slot (that date at their time, in `FIRM_TIMEZONE`) has come, and the office is open both at the slot and now. A late tick still sends that office day if the office is still open; after office midnight the day is gone. A slot in the skipped spring hour moves forward (02:30 → 03:30 EDT); in the repeated autumn hour Luxon resolves it to the second occurrence (01:30 EST).

**Office open** is `calendarService.isSlotRestricted`, the firm-zone rule `nextBusinessDay` uses: all of Saturday and every Yom Tov date are closed, and so is the day before one from 6 PM office time. Fixed hours, not candle-lighting: a 5 PM slot on a short December Friday sends. Nothing is sent while the office is closed, even late: a Friday 17:00 slot not sent by 18:00 (a late tick, a retry, a catch-up after an outage) is lost for the day. A lost day is on the record: a `closed` row with `error` `office_closed`; a retryable `failed` row becomes `closed`, keeps its error code, and alerts. Holidays come from Hebcal, which fails open (an outage reads every weekday but Saturday as open). `calendarService.isWorkday` is not used: it reads the clock in the server's zone, UTC on Cloud Run (scratch `docs/20261210_isworkday_server_tz`).

**Once per person per day.** The ledger `followup_digests` (one row per person per office day, UNIQUE `(user_id, digest_date)`). A tick claims the row (INSERT `claimed`) before it reads or sends anything; a duplicate key means another tick owns it. Then `empty` (nothing to show; no mail), `sent` (`error` cleared; a finish that matches no row means another tick finished it, and is not counted), `failed` or `unsure`; `error` holds an error code or class, never the message, since a provider's text can carry an address or a fragment of the body. **One attempt once the provider may have the mail.** `failed` is only a failure known to come before any provider call (`preSend`: building the list; emailService's validation, sender lookup, fences and credential load; the gmail adapter's checks up to its access token — `PRE_SEND`, each entry pinned by a test to the text its file throws and, in an adapter, to a line before its network call); a failed row is re-claimed by a conditional UPDATE on a later tick that day, at most 3 attempts; a re-claim clears `error` and `alerted_at`, so a stuck alert on one attempt never silences the next attempt's own alert. Every other send failure is `unsure`, terminal for the day: a timeout after the hand-over, a network error, a Gmail HTTP error answer, anything the smtp adapter throws (its decrypt shares one try with `sendMail`). `claim()` never re-takes it. A `PRE_SEND` message that drifts reads as `unsure`, the safe side. The live `email_automations` row is a gmail one (2026-12-10). Every terminal failure — the third `failed`, an `unsure`, a `failed` row closed by the office — raises one alert per row (`followup_digest_failed:<id>`, `alerted_at` by a conditional UPDATE). Its severity follows the convention: `error` when the cause is not transient (a refused sender, a missing credential, an HTTP 4xx) or the person had an alert in the last 7 days; `warning` otherwise (a coded socket error, an SMTP 4xx, an HTTP 429 / 5xx). The message names the user id and the date only. A row left `claimed` (the process died mid-send: a deploy, a crash) is never re-sent, because the mail may have gone; 15 minutes on, the next tick raises one alert for it (`alerted_at`, set by a conditional UPDATE: once per row) — `warning`, or `error` when the same person had one in the last 7 days. `shown` records what the digest showed: item ids per group, ids only (the table is in the ordinary tier).

**Content.** From F4's read model only (`followupListService.listFollowups`, the person as owner, `includeUnowned`, `state: 'open'` — stored open plus expired snoozes, so a snooze still running stays out). `personal` items are excluded outright (F2 stores no text for them; F4 blanks it too). Sections: **Due soon** (`effective_priority` high, nothing else: triage's effective priority already raises an item whose matter has an event within 3 days, so a second window would only matter above 3), **New since your last digest** (opened after the `as_of` of the person's last `sent` digest; on a first digest, the last 24 hours), **Still open**. Within a section: courts and trustees, counsel, clients, leads, other categories, then unknown; then effective priority; due soon then by event date, new newest first, still open oldest first. Still open lists an item in full only when it has been open `followup_digest_open_days` days or less (the read model's firm-local `days_open`; blank = 3, 0 = every one) or its category is client, lead, court_trustee or counsel (`ALWAYS_LISTED`, the four that rank first), or it is not triaged yet (category NULL — nothing folds away before it has been read); the rest (staff, vendor, vendor_pitch, automated_notice, spam, unknown) are one line at the section's end, "N older follow-ups are still open", linking to the page — no buttons, their ids in `shown.open_folded` (F3c). The rows F4 groups `unknown_calls` are one line, "N unknown callers left no message", with a link to the page; the greeting counts the people listed and names that line separately. Under the greeting, above the first section, an intro (F3d): "These are the people waiting to hear back from the firm, as of <office time>.", then "Use the buttons under a line when it is handled, or open the full list:" (or, when the mail carries no buttons — the switch off, every mint failed, or only the unknown-callers line — "To see them all or mark one handled, open the full list:") and an **Open Follow-ups** link to the page; when Still open folded anything, one more line says the older ones that are not from a client, a lead, the court or trustee, or counsel are counted at the end of Still open. No names, no numbers. Each item is one block (who — the case caption first when the party is not a contact but has a case — channels, days open, an urgent mark, the want, the matter and its next event), then an action row holding the item's link, `<app_url>/?open=tabFollowups~item-<id>`, after F3b's Done / Snooze / Not needed buttons. A contact party's name opens the contact file and the matter the case file (`lib/shellLinks` `contactLink` / `caseLink`, the shell's `?files=` form, which verifies id and type; an id off the shell's shape gets no link, never the legacy search form); a party that is not a contact links to the item. Links carry ids only. Section order is Due soon, New, Still open (Fred asked whether New should lead; kept, 2026-12-10, because a new high-priority item is already in Due soon). Every item string is escaped and flattened to one line; a hostile want, name or docket is inert (twin). Subject: `followup_digest_subject` + the office date. Plain-text part with the same content and the item link only. There is no `due_at` in the read model yet: triage does not set one, so "due soon" rests on the effective priority alone; a due window waits for a real `due_at` (`ref/plans.md`).

**Sender.** `email_automations`, `sent_by` 0, through `emailService.sendEmail`. The sweep treats that address as the firm's own: a delivered digest, even one addressed to a waiting party, opens no item and closes none (twin).

**Settings** (Config → Firm → Follow-ups; the switch under System → Switches). Seeded by `scripts/followupsF3Migrate.js --apply`, which inserts only missing rows:

| Key | Seed | Meaning |
|---|---|---|
| `followup_digest_enabled` | `0` | on unless `0` |
| `followup_digest_subject` | `Follow-ups` | the subject; the date is added; one line, ≤ 120 characters |
| `followup_digest_default_days` | `Sunday,Monday,Tuesday,Wednesday,Thursday` | days for a person whose own are NULL |
| `followup_digest_default_time` | `18:00` | office time for a person whose own is NULL |

A bad value stops the tick with one `error` alert a day (`followup_digest_config`).

**Rollout.** `node scripts/followupsF3Migrate.js --apply` BEFORE the backend: the switch is on unless `'0'`, and the backend reads the new columns. The three columns are appended with `ALGORITHM=INSTANT` (metadata only; 3 ms on a scratch copy, MySQL 8.4.11) under `lock_wait_timeout` 5, so a busy `users` table fails the run in 5 s instead of queueing every request behind it. Then land and deploy (F4, whose tab the links open, is on main) → `--job` (refused unless the live build registers `followup_digest` and the switch reads `'0'`) → `node scripts/followupsF3DryRender.js --user <id>` (renders a person's digest as of now to files; sends nothing, writes nothing; works before the migration) → people turn their own switch on in My Settings → the switch on.

How it differs from §6:

- **Unowned items** go to every recipient, not "the ones their role covers": no role map exists beyond the `followup_owner_*` settings that assign items (`ref/plans.md`).
- **The ledger** is its own table, not `followup_events`: an event row belongs to one item, a digest to a person and a day.

### F3b — buttons in the digest (2026-12-10)

Built: the buttons block of `services/followupDigestService.js` (its header's BUTTONS paragraph is the contract), `followup_digest_action` in `lib/internal_functions/followupDigest.js` (header: the three guards), the `cta` actor in `services/followupActionService.js`, the switch `followup_digest_buttons` in `lib/settingsRegistry.js`, the dry render's placeholder buttons in `scripts/followupsF3DryRender.js`. Tests: `tests/followupDigestButtons.mysql.test.js` (real engine: the tick, the real `/c/` routes, the real action service), `followup_digest_action` in `tests/ctaService.test.js`'s eligible set, the key in `tests/settingsRegistry.test.js`. No seed: the switch reads on when its row is absent, and the digest itself is still dark behind `followup_digest_enabled`. Comments only: `scripts/followupsF3bComments.js` (CHECK / `--apply`: `followup_digests.shown` gains `buttons`, `followup_events.actor` / `detail` describe the `cta` actor; after `scripts/followupsF4bEventComments.js --apply`, whose detail text it replaces; not read by code, so independent of the backend deploy; record `ref/migrations/2026-12-10_followups_f3b_comments.sql`).

**One link per item.** The tick mints one CTA per listed item (never the collapsed unknown-callers line) after its claim and its read, before render → send → finish: `mintCta` as `lib/alerting.js` mints (`mint_source` `su`, the active superuser as `minted_by`, the recipient as `attributed_user_id`), `protection` `none`, mode `once` (the first choice spends the link, so an item's other two buttons then show "This link has already been used."), expiry 4 days (Thursday's mail is still good Monday evening). Its three options run `followup_digest_action` with every param frozen at mint: `item_id`, `action`, `for_user` (the recipient), `digest_id` (the ledger row: the CTA's own id is not known until it is minted), `expect_last_inbound_at` (the item's `last_inbound_at` as the digest read it; an item without one gets no buttons) and, for Snooze, `snooze_days` 2. No clicker input. The CTA is named `followup <item> digest <digest>` (`buttonName`). Mint cost: 37 items in 48 ms (the twin, local MySQL 8.4); 37 `cta_links` rows a day for Stuart's list, never pruned (`ref/plans.md`).

**A link scanner changes nothing.** The mail links `GET /c/<token>/<value>`, the confirm page, which never acts (CTA_DESIGN §5.1); its POST acts. The twin GETs every link in a mail twice and finds every item, event and link untouched and still usable.

**Who acted.** `act()` takes a `cta` option only from `followup_digest_action`: the event's actor is `cta`, its detail `{for_user, digest_id, via: 'digest'}` beside the action's own keys, `closed_by` = `for_user`. A button close is therefore a person's close: never in the dropped set, never re-opened by `--retriage` (both read `closed_by` / a `system` actor; twin). The page's history shows "<name> (email button)". The routes never pass the option, and a request body carrying `actor`, `as`, `cta` or `detail` is ignored (twin).

**The guards.** The function is CTA-eligible on purpose, so anything that runs an internal function can name it: the workflow engine, `POST /workflows/test-step` (any staff JWT, API keys), scheduled `internal_function` jobs and every dispatcher that lands in `job_executor.executeJob` (sequence steps, hook targets, trigger and form-submit actions, the ingest rule actions), another SU-minted CTA, a workflow's `create_cta`. What holds them is the click, not the caller. (i) A workflow step is refused outright (the engine injects `_execution_id` into every `internal_function` step) — a cheap first refusal. (d) `expect_last_inbound_at` is required. (ii) `digest_id` is a `followup_digests` row of `for_user` in a state a mail may exist in (`claimed`, `sent`, `unsure`) whose `shown` lists the item and records the `cta_links` id the tick minted for it (`shown.buttons`, `{ "<item id>": <link id> }`). (a) It acts only inside a click on that link: a `running` `cta_executions` row (`ctaService.claimAndOpen` inserts it in the claim's transaction, before the plan runs; mode once allows one) younger than 5 minutes, of the recorded link id — named for this item and digest, su-minted, once, spent, attributed to `for_user`, unexpired at the claim, the clicked option this action — whose option is one step of this function with frozen params equal to the params handed in. No route lets another caller hold that row: a superuser's hand-mint under the same name (`POST /api/cta`) has another id, and no route rewrites a link's options. The residue is a caller handing in the exact frozen params during the seconds a real click on the same link runs, which is that same action — and a superuser with the DB console, who can rewrite `shown` or `cta_links` and is outside this guard as every table is. The tick writes `shown` on the claimed row before the send (a DB error there is pre-send: the row is `failed` and retried, and the tick goes on to the next person): a row stuck `claimed` after its send keeps working buttons; one that died before its send has none and accepts nothing; a retry's re-claim clears the last attempt's. (b) The digest's office date is at most 5 days old (the links' 4 + 1). (iii) `for_user` is still active staff (`STAFF_WHERE`) holding `followups.manage`. A failed check is the quiet no-op "Nothing changed: this link is no longer valid." — not a throw, so a test-step or a job pages nobody; only (i) and malformed params throw, and no click reaches either (the twin drives test-step, `executeJob`, the engine, a hand-made SU CTA , a workflow-minted CTA and a superuser's same-name forgery, and each changes nothing).

**What the clicker sees.** The landing and confirm pages show the prompt "A follow-up from a Follow-ups digest of <date>.", that item's email line (F3c: who, channels, days open, the urgent mark, the want, the matter and its next event — `lineParts`, frozen at mint into the link's `context_html`, every part escaped there, because the /c/ pages render that column raw) and the button's question ("Mark this follow-up done?", "Snooze this follow-up for 2 days?", "Close this follow-up as not needing a reply?"); the result page shows the same line above the result sentence (the option's `result_template`, text the CTA escapes whole; an item's own `[[` is broken up to `[ [` so it never reads as a token). Fred, 2026-12-11: the clicker could not tell which item a button closes. The holder of a link got it from the mail, which carries the same line, and `cta_links` is in the sensitive tier. A spent or expired link's page shows the prompt only, and the JSON descriptor (`Accept: application/json`) carries the prompt, the labels and the link's state — no item text; a JSON POST's `result` carries the line and the sentence. Results: "Marked done.", "Closed: no reply needed.", "Snoozed until <weekday, month day>." Every expected no-op is a sentence that starts "Nothing changed:" — already closed, merged into another one, gone, a new message since the digest (the `expect_last_inbound_at` refusal: "a new message arrived after this digest was sent. Open the Follow-ups page to see it."), changed or busy at that moment, an invalid link — and the CTA execution is a success, because a failed one shows the generic error page and pages IT. The CTA frame still heads a no-op "✓ Done" (`ref/plans.md`). An old button never touches a new item: it names its item's id, and a closed item stays closed when its party writes again (the sweep opens a new item; twin).

**Snooze** runs to the start of the firm-local day 2 calendar days after the click, computed at the click.

**A forwarded or leaked mail.** Whoever holds it can, for 4 days, take one of the three actions on each listed item, once, recorded as the recipient by email button; the pages show them that item's line from the mail they already hold, and nothing else. Nothing else: the plan is frozen. A button close has no undo — Restore is for dropped items only, and a button close is not dropped (`ref/plans.md`).

**Hosts.** The links are on `firmConfig.publicUrl()` (the primary public host, else `app_url`), as every CTA link is — the same base in the dry render. A primary public host retired or switched within 4 days of a digest breaks that digest's buttons: they live only on the old host. Change hosts and the buttons of at most the last 4 days' mail are dead; the "Open in Follow-ups" link is on `app_url` and still works.

**Failures.** Each mint is its own try: a failed mint costs that line its buttons, nothing else — not the digest, the ledger states or the one-attempt rule. No active superuser costs every line its buttons. Either raises ONE alert per person per day (`followup_digest_buttons`; `warning`, `error` when that person had one in the last 7 days). A crash between mint and send, or a pre-send failure that is retried, leaves unmailed `cta_links` rows that expire unused; a retry mints afresh.

**Switch** `followup_digest_buttons` (System → Switches; on unless `'0'`, no seed): `'0'` renders no buttons and mints nothing. The dry render mints nothing: its buttons carry `ctaLinks.PLACEHOLDER_TOKEN` (`/c/<token>/done`). The plain-text part carries no buttons.

**Office address.** `/c/` limits POSTs to 10 a minute per client address, and the office shares one: someone clicking more than about ten buttons in a minute gets "Too many requests" and should use the page (`ref/plans.md`).

### F3c — the item on the button pages, a short Still open (2026-12-11)

Built (Fred's two rulings of 2026-12-11): in `services/followupDigestService.js`, `buttonItemLines` / `buttonContext` and the result template in `buttonOptions` (the header's BUTTONS paragraph), the Still-open fold in `group` / `render` (the header's STILL OPEN IS SHORT paragraph), the setting `followup_digest_open_days` in `lib/settingsRegistry.js` (Firm → Follow-ups, type number 0–365; blank = 3 in code, no seed; a bad value stops the digest with the config alert like the other digest settings), `scripts/followupsF3cShownComment.js` (CHECK / `--apply`: `followup_digests.shown` gains `open_folded`; after `scripts/followupsF3bComments.js --apply`; record `ref/migrations/2026-12-11_followups_f3c_shown_comment.sql`).

**The item on the pages.** See F3b "What the clicker sees". Each CTA row now carries text: the line once in `context_html` and three times in the options' result templates — about 0.7 KB a row for a typical line; at most about 7.6 KB, measured, when every character of a capped want (255), name (120), caption (80) and event title (80) is a quote, escaped to `&quot;` in `context_html` and to `\"` in the options' JSON. At ~130 rows a day that is roughly 0.1 MB a day typically (1 MB at the bound), kept until the link-pruning item in `ref/plans.md` lands. A cap cuts by character (code point), never inside an emoji: a lone surrogate is refused by MySQL's JSON column ("The surrogate pair in string is invalid", reproduced on MySQL 8.4), which would cost the line its buttons and raise a daily alert. A personal item is never listed, so never minted; `buttonItemLines` returns nothing for one anyway.

**A short Still open.** The fold applies to Still open only — Due soon and New are never folded, nor is the unknown-callers line. Folded items get no buttons (nothing to click) and are recorded in `shown.open_folded` `{count, ids}` so "what did the digest show" stays answerable; `followup_digest_action`'s (ii) reads only `due_soon` / `new` / `open`, so a forged button for a folded item — even with a link id written into `shown.buttons` — changes nothing (twin). The greeting and the section heading count the folded items; a digest of folded items alone still goes out. The text part and the dry render fold the same way.

### F3d — the digest's intro, the first digests' button pages (2026-12-11)

Built (Fred, 2026-12-11, after reading Thursday's digests): the intro in `render` (F3 Content above; the text part and the dry render carry it too). The dry render gives every listed row placeholder buttons, while a real tick mints none for a row without `last_inbound_at`; so when no listed row has one, the dry render's second sentence names the buttons and the mail's does not. No app page renders the mail, so it is not a surveyed surface.

**Backfill.** `scripts/followupsF3dButtonContext.js` (CHECK by default / `--apply`, one connection, `innodb_lock_wait_timeout` and `lock_wait_timeout` 5, one GO / NO-GO line, rerunnable) gives the buttons minted before F3c their `context_html`: for each link id in `shown.buttons` of a `sent` digest, only when the link is active, unexpired, unused (`uses_count` 0), `mint_source` su, named `buttonName(item, digest)` and its `context_html` NULL, and its item is still open or snoozed and not personal, it writes `buttonContext` of the item as the read model shows it NOW (`followupListService.rowById` — the same row shape the digest lists). Everything else is counted and left: not live, already filled, gone, closed (merged and dismissed included), personal. A digest in any other state is not read — `unsure` included (its mail may have reached the person; both live digests are `sent`). A recorded link the digest could not have recorded — another name, or no `cta_links` row — is a NO-GO naming its ids, nothing written, for Fred to rule on. The UPDATE repeats every live condition, so a link spent or filled between the read and the write is left alone and counted. A failure during `--apply` is a NO-GO saying how many links (and which) the run had already written; the rerun resumes. The re-read checks that each link the run wrote holds what it wrote; one that does not is a NO-GO naming it — it needs a look, since a rerun would count it as filled. The click binding of `followup_digest_action` reads `options`, never `context_html`, so a filled link acts as before; a spent or expired link's page shows the prompt only, as for any link. These links' `options` are untouched, so their result page still shows the sentence only. A one-off for the digests of 2026-12-10 (their links expire 2026-12-14); `--apply` is Fred's.

### F4 — the page (2026-12-10)

Built: `services/followupListService.js` (the read model: `listFollowups`, `rowById`, and the one place the effective state, the group and the dropped set are decided — its header is the contract), `services/followupActionService.js` (the six actions and the details read), `routes/api.followups.js` (self-mounting), `public/followups.html` (the shell's `#tabFollowups`), the `followups` entry in `public/js/featureRegistry.js` (gate `followups.view`; Home's last row after Comms, sidebar Actions after Leads), the tab block and title in `public/index.html`, `followups.view` / `followups.manage` in `lib/capabilities.js` (and the shell's verbatim copy in `index.html`), the `followup:<id>` matcher in `public/js/yc-sync.js`, `scripts/followupsF4EventComments.js` (CHECK / `--apply`: the `followup_events` actor, action and detail comments, comment-only; record `ref/migrations/2026-12-10_followups_f4_event_comments.sql`). No table or column is added. Manual: `manual/01-YisraCase-overview/19-follow-ups.md`.

**The read model.** `listFollowups(db, {userId, owner, includeUnowned, category, state, dropped, days, now})` → `{rows, groups, counts}`, the list the page renders and the F3 digest shares. Filters: `owner` `all` | `mine` | `unowned` | a `users.user` (`includeUnowned` adds unowned items to mine / a user); `category` one of triage's eleven or `untriaged`; `state` `active` (open + snoozed, the default) | `open` | `snoozed` | `closed` | `all`; `dropped` the triage-closed view; `days` (1–365, default 14) bounds closed and dropped rows by `closed_at`. Decided here and nowhere else:

- **Effective state.** A snooze whose `snooze_until` has passed reads `open` — in the filters, the counts and the row (`state`, with `stored_state` and `snooze_ended`). Nothing writes the stored state back: an expired snooze is not re-triaged until a new inbound (triage selects stored `open` only), and a sweep-tick writer that flips it is a later slice (`ref/plans.md`).
- **Groups**, in render order: `main` (Waiting), `unknown_calls`, `closed`, `dropped`. `unknown_calls` = an active item, category `unknown`, a `phone:` party, and its latest `triaged` event's `detail.kept` in `GROUP_MARKERS` (today `bare_call`, triage's own record that the model was shown no readable text). Never derived from channels or text; a second marker is one entry in that Set.
- **Dropped** = `dismissed`, or `done` + `no_reply_needed` with `closed_by` NULL (triage's close, not a person's).
- **Personal** items carry no `want` / `suggested_action` (and no snippet text in the details).
- `days_open` in firm-local calendar days; `effective_priority` is triage's `effectivePriority` at read time.

**The actions** (`POST /api/followups/:id/<done|snooze|not-needed|reassign|task|restore>`). Each runs in one `withTransaction` (`retries: 0`). An open or snoozed item is locked in the sweep's order — a plain read of its `open_uniq` on the pool before the span, then `SELECT … WHERE open_uniq = ? FOR UPDATE`, then the id and state re-checked under the lock — so while the key is unchanged a click takes the same index first as the sweep's `lockOpen` (`uk_followup_open`, then PRIMARY). A closed item is locked by id, and so is one whose key changed between the read and the lock (re-keyed by the sweep's rekey pass, a merge winner, restored by another click, or a key that moved to a new item); an ACTIVE item locked that way is PRIMARY-first and can deadlock `lockOpen` — it relies on the re-run, which acts on the right item. Triage's verdict UPDATE (PRIMARY, then `uk_followup_open`) can deadlock a click too, so every action re-runs its whole span once on `ER_LOCK_DEADLOCK` / `ER_LOCK_WAIT_TIMEOUT` (the span rolled back, a created task with it) and a second loss is 409 `busy` ("try again") — never a 500. Each writes one `followup_events` row (actor `user:<users.user>`, detail per action — the column comment lists the shapes), and answers `{changed, item, changes, message?, merged_into?, task_id?}`; `item` is the list's row shape. An item no longer open or snoozed answers 200 `changed: false` with a message (a second click, or a click racing the sweep's own close). Done, Not needed, Snooze and Make task carry the `last_inbound_at` the page showed (`expect_last_inbound_at`, compared to the second): a newer inbound is 409 `changed` and the page reloads. User ids are bounded by the columns (`owner_user_id`, `closed_by`, `users.user` are signed TINYINT: 1–127): an acting user outside that is 403 `no_user`, a target that is not an existing active staff user 400 — before any write. Every close sets `closed_by` and `closed_at`, so triage's dropped view and F2's `--retriage` read it as a person's: a manual close is never undone; the party's next inbound opens a new item (F1's `applyInbound`). Under View-as the event and `closed_by` name the viewed-as user (`req.auth.userId`), as every write does. An API key can read but never act (403 `no_user`: an action needs a person to record).

| Action | Writes |
|---|---|
| Done | `state = done`, `close_reason = manual` |
| Not needed | `state = done`, `close_reason = no_reply_needed`, `closed_by` set (so it is not "dropped") |
| Snooze | `state = snoozed`, `snooze_until` = the firm-local start of the chosen day (after today, within a year) |
| Reassign | `owner_user_id` = an active staff user (authorized, not automation) or NULL. It sticks for the life of the item: triage never re-routes an item with a `reassigned` event (F2) |
| Make task | `taskService.createTask` on the transaction's connection (`source 'followups'`, `send_assignment_email: false`, `schedule_reminders: false`, linked to the case, else the contact; to `to`, else the owner, else the clicker; title the want clipped to 100, else "Follow up"), then closes like Done (`task_made`, `{task_id}`). Nothing is scheduled inside the span: after commit, fire-and-forget with a catch each, the due reminder (`taskService.scheduleDueReminder`) and the assignment email (`taskService.notifyAssignment`, exported for this); a failure there leaves the committed task and close as they are. A rolled-back span leaves no task, no `scheduled_jobs` row and no mail |
| Restore | only a dropped item. No open item for the party (its identifiers as `partyIdents` expands them) → the item reopens. One open → the dropped item stays closed, and the restore is recorded on both: on the dropped item (`{merged_into}`) and on the open item (`{restored_from}`), so triage's restored-party lookup holds through the open item's own key, not only through the dropped item's `phone:` / `email:` key. A unique-key collision or deadlock with a racing insert (the restore's gap lock on `uk_followup_open` meets a sweep inserting any key in that gap, another party's included) re-runs the same span once — it merges if an open item now exists and re-opens if none does; a second collision is 409 `busy` ("try again"), never an answer claiming a restore that did not happen |

**Details** (`GET /api/followups/:id`): the row, its events newest first (with the actor's name), and its source rows from `source_refs` as data, clipped to 600 characters: email (from, subject, the body with quoted history stripped, attachment count), text (body), call / voicemail (status, seconds, the transcript summary). A restricted recording's text is withheld; a personal item's snippets carry no text. The history never carries the model's free text: a verdict's `want` / `suggested_action` are stripped from every event's detail (category, needs_reply, priority, `kept` and the rest stay), so a personal item does not show what an earlier verdict said.

**Access** (§8): `followups.view` for the two GETs, `followups.manage` for the actions; staff, attorney and admin hold both, `it` passes as a non-root capability, `su` passes everything. A key with a NULL scope list passes `can()`; a scoped key needs the capability.

**The page** renders text only (every comms string through `escText`), one delegated listener per surface (no inline handlers), radios for the view filter (style.css's dark `button` rule), and every fetch outcome — success, empty, error — reassigns the row cache and re-renders (an older load in flight cannot overwrite a newer one). The unknown-callers group starts folded with its count. Every button sits in one wrapping row under the row's facts, at every width (F4b below). Sync bus: a `followup:*` message refetches while the tab is visible; a hidden tab marks itself stale; a list older than two minutes reloads when it comes back (the sweep writes server-side, off the bus). Deep link: the shell's `?open=tabFollowups~item-<id>` opens that item's details once at boot (`ycSubTab.leaf.take`, then cleared) — the address F3's digest links to.

Tests: `tests/followupList.mysql.test.js`, `tests/followupActions.mysql.test.js` (real engine, over HTTP), `tests/followupList.test.js`, `tests/followupActions.test.js`, `tests/followupsRoutes.test.js` (the gates over HTTP), `tests/followupsUi.test.js` (the page in jsdom), `tests/followupsF4EventComments.mysql.test.js`, the follow-up block in `tests/ycSync.test.js`. Survey stops: `tab:tabFollowups`, `dialog:followups-*`.

**Order.** `node scripts/followupsF4EventComments.js --apply` (comment-only; any order is safe, but it is the SQL step) → backend → frontend. `scripts/followupsF2Migrate.js --apply` rewrites any `followup_events.action` comment that is not F2's own text, so a re-run after this one puts F2's comment back over F4's (it does not refuse); re-run this script after it if that happens.

### F4b — every button shown, the edge explained, Flag for review (2026-12-10)

Fred's first use of the page asked for three things.

**Every button shown.** Done, Snooze…, Not needed, Reassign… and Make task… (and Flag…) sit in one wrapping row across the card under the row's facts, at every width: no More menu ("like in appts"). The row grid has four tracks on a wide pane, two below 900px, one below 560px.

**The edge explained.** A key line under the filters says what the coloured left edge means: red = high priority, blue = normal, none = low or not sorted yet. The row says it in words too: a **High** badge (its tooltip: the AI marked it urgent, or the matter has an event within 3 days — `effective_priority`) and a **Low** badge, so colour is never the only signal.

**Flag for review** (`services/followupFlagService.js`, header = contract; `POST /api/followups/:id/flag {note, to?}`, `followups.manage`). A staff member who sees something wrong with an item — a mistake, a suggestion — sends it to a reviewer. It creates a task (`taskService.createTask` inside one `withTransaction(retries:0)`, `send_assignment_email` and `schedule_reminders` false, through a handle that follows the span; after commit, fire-and-forget with its own catch, `notifyAssignment`) and writes one `followup_events` row `flagged` (actor `user:<id>`, detail `{task_id, to}` — the note lives in the task, never in the event). The ITEM IS NOT CHANGED, so any item can be flagged — open, snoozed, closed or dropped (a mistake is often seen after the close); a missing item is 404 with nothing written. The span locks no `followup_items` row: `followup_events.item_id` is a key by convention with no FOREIGN KEY, so the event insert locks only its own new row (the item's existence is read before the span, unlocked); a span that loses a lock re-runs once, then 409 `busy`. The task: title `Follow-up #<id> flagged for review`, description the note (required, at most 700 characters, control characters but the line break dropped), who flagged it, the item id and `<app_url>/?open=tabFollowups~item-<id>` (the digest's `PAGE_PATH` / `ITEM_SUFFIX`), never the item's want or message text; no due date, so no reminder; not linked to the client's matter or contact (it is a review of the follow-up, and the link is in the description); `source 'followups'`.

**Report a problem…** (the page header; `POST /api/followups/report {note, to?}`, `followups.manage`): the same dialog with no item — a follow-up that is MISSING from the list, or a suggestion. A task only (`createTask` on the pool, its own assignment email), no event.

**The reviewer**: `followup_review_user` (Config → Firm → Follow-ups, after the owners), else `followup_owner_default` — the first that is an active staff user; neither → a flag or report without `to` is 400 `no_reviewer`, and the dialog, which preselects `review_user_id` from the list answer, makes the person pick. The person can always pick someone else. No seed: blank works.

**The Flagged chip** is the read model's: `row.flagged = {task_id, reviewer: {user_id, name}}` while a task a `flagged` event made is still open (`taskService.OPEN_TASK_STATUSES`: Pending, Due Today, Overdue), the newest such flag; else null. The reviewer completing, cancelling or deleting the task clears it; nothing done to the item does (a snooze by the person who flagged it is not a review). `reviewer` is the task's current assignee (a task can be transferred), and is not named `to`: the sync bus reads an object with a `to` key as a `{from, to}` diff. Read in two queries, the tasks one only when a flag exists. The digest can show it from the same row.

**Sync bus**: the flag answers `changes: {flagged}` and the `followup:<id>` matcher takes `/flag`, so another open Follow-ups frame shows the chip. Report a problem writes no follow-up row and is not on the bus.

**`--retriage`** (`scripts/followupsF2Eval.js`) re-opens an item only when its LATEST event is the system's `dismissed` / `no_reply_needed`: a flag on an item triage dropped makes it stay closed. Deliberate: the reviewer has a task, and Restore is one click; a re-run silently re-opening it mid-review would surprise them.

Built: `services/followupFlagService.js`, the two routes in `routes/api.followups.js` (and `review_user_id` on the list answer), `flagged` in `services/followupListService.js`, `taskService.OPEN_TASK_STATUSES`, `flagged` in the sweep's `EVENT_ACTIONS`, `followup_review_user` in `lib/settingsRegistry.js`, the page, the matcher, `scripts/followupsF4bEventComments.js` (CHECK / `--apply`: the `followup_events` action and detail comments, comment-only; record `ref/migrations/2026-12-10_followups_f4b_event_comments.sql`). `services/followupActionService.js` is unchanged. Tests: `tests/followupFlag.mysql.test.js` (real engine, over HTTP), `tests/followupFlag.test.js`, `tests/followupsF4bEventComments.mysql.test.js`, and the F4 page, route and bus suites.

**Order.** `node scripts/followupsF4bEventComments.js --apply` (comment-only; it is the SQL step) → backend → frontend. Like F4's, a later `scripts/followupsF2Migrate.js --apply` puts F2's `action` comment back; re-run this one after it.
