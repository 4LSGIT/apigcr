# Admin Tools (Super-User)

Power tools for IT / super-users only. Every tool here is gated behind
the `su` role, rate-limited, and writes every action to
`admin_audit_log`. They all live on the **Admin** tab in the sidebar (the items marked
**(SU)**) and won't appear for regular staff.

---

## Before any of them will work: elevation

Being a super-user is no longer enough on its own. Every tool in this section
also requires a **short-lived elevation token**, and you get one by re-entering
**your own password**. It lasts **15 minutes**.

So the flow is: open an SU tool → it asks for your password → you have 15
minutes of SU access → it asks again.

**Why.** A stolen or leaked staff JWT must not be enough to run the DB console,
mint API keys, or read Connections. Elevation makes those tools require
something the token alone can't supply.

Two properties worth knowing:

- **Elevation adds, it never substitutes.** The SU check runs *first*; a
  non-super-user is refused before the password is even read, and a forged
  elevation token still gets them nowhere.
- **API keys can't elevate.** Elevation is a human act — the guard chain
  rejects API-key auth outright. Anything automated cannot reach these tools,
  by design.

The mint endpoint is `POST /admin/elevate` with `{password}`, returning
`{token, expires_in: 900}`; the token rides on the `X-SU-Elevation` header.
It is rate-limited to **10/min** — with a stolen JWT this endpoint would
otherwise be an online oracle for the super-user's password, so the ceiling is
deliberately low.

Failures are specific: `401 bad_password` for a wrong or empty password,
`403 no_password` if the account has no password hash set.

---

> **Two kinds of key, easily confused.** [Session Keys](02-readonly-keys.md)
> are short-lived, scoped credentials for a script or an AI session (read-only
> SQL, scratch notes, IT alerts by default). [API Keys](05-api-keys.md) are
> full inbound API credentials. If you want to let something read the
> database, you want the first one.

These are operator references, not end-user guides — they assume you know what a
SQL query, an HTTP request, and an API key are.

| # | File | What it is |
|---|------|----|
| 1 | [01-db-console.md](01-db-console.md) | Interactive MySQL console — read-only by default, opt-in writes, schema browser, saved queries. (Admin → DB Console) |
| 2 | [02-readonly-keys.md](02-readonly-keys.md) | Session keys: issue, edit, renew and revoke short-lived, scoped keys for scripts and AI sessions — read-only SQL via `/api/readonly/sql`, scratch, IT alerts; a key can ask what it holds; manager keys mint their own child keys; a tasks.own key hands staff tasks. (Admin → Session Keys) |
| 3 | [03-api-tester.md](03-api-tester.md) | Send arbitrary HTTP requests from the server, with stored-credential injection and SSRF protection. (Admin → API Tester) |
| 4 | [04-system-alerts.md](04-system-alerts.md) | The alert console behind the shell's red banner — why non-OAuth alerts never clear themselves, the open/acked/resolved states, and the two independent delivery channels. (Admin → System Alerts) |
| 5 | [05-api-keys.md](05-api-keys.md) | Inbound API credentials — minting, editing (scopes, expiry) and revoking external keys, internal-key rotation and its one-rotation grace, and why the usage log's silence proves nothing. (Admin → API Keys) |
| 6 | [06-tools.md](06-tools.md) | SU-authored HTML utilities stored in the database and served at `/tool/<key>` — writing one, what draft vs live actually means, and the version history. (Admin → Tools) |
| 7 | [07-cta-links.md](07-cta-links.md) | CTA links — SU-minted `/c/` buttons that run a pre-authorized action plan when the recipient confirms: once vs repeatable, password protection, clicker inputs (typed fields the clicker fills, bound into the plan, with the use-cap rule and risk acknowledgments), expiry refresh, reading executions, and sending a link by email or SMS. (Admin → CTA Links) |
| 8 | [08-mailboxes.md](08-mailboxes.md) | The Channels page: the email senders (whose each one is, adding, testing, deleting); YisraCase-native mailboxes — IMAP connection rows with a write-only secret, the re-enter-on-host-change rule, giving YisraCase its own login on a Migadu box, what exists at the mail provider next to what is here and adding one of those mailboxes to YisraCase, creating a new mailbox there, retiring a mailbox and bringing it back, stopping mail arriving for a retired one at the provider, the alerts when something goes wrong there, ingest folders and Emit to rules, and per-person read / send / manage access (superusers and automations need no grant), what polling stores and emits (Store history, emitting as another source for the Google inbox), attachments on demand, polling failures, and reading it all in Comms (the attorney read bypass, read state shared by everyone on a mailbox or phone line, shared tags on a conversation, hidden images, linking an email to a case, saved views), sending from Comms (attaching registered documents, Send later and the Scheduled list); the Comms **Phone** tab (texts and calls per phone line), adding and editing a phone line, phone-line read / send / manage access, and where the do-not-transcribe list lives. (Admin → Channels; its Phone lines tab → Access / Do-not-transcribe; Comms in the sidebar, Comms → Phone → Do-not-transcribe) |
| 9 | [09-comms-transcription.md](09-comms-transcription.md) | Comms archive transcription (AssemblyAI) and AI summaries (Claude): redoing transcripts or summaries with today's settings (dry run first), the off / sample / on switches, what is never transcribed (restricted calls, the do-not-transcribe list, calls under 15 s of audio, the per-call cap and how to release one), the monthly spending cap and the after-backfill drop to $25, the other settings, summaries (model, effort, what is never summarised, every quoted item checked against the transcript, the view audit), the alerts and what to do, and privacy (no training, vendor copies deleted, Restrict and Purge). (DB Console; System Alerts; Admin → Channels → Phone lines → Do-not-transcribe; Comms → Phone → Do-not-transcribe) |
| 10 | [10-comms-archive.md](10-comms-archive.md) | The private archive of call recordings, voicemails and MMS files — Listen, transcripts and files in Comms → Phone, searching inside transcripts (In call transcripts), who sees what (access follows the line; restricted = archive admins only), Restrict / Unrestrict / Purge with the password re-check, the audit trail, and the health section in System Alerts. (Comms → Phone; Admin → System Alerts (SU)) |
| 11 | [11-tool-actions.md](11-tool-actions.md) | Tool actions — writing a tool the firm can put on its launcher: the tool shell API (`window.parent.ycTool`: apiSend, quiet vs blocking, authReady, toast, close / resize, openCase / openContact, exec), compact vs large dialogs, placing it as a firm item (a page, Home or the sidebar; All, Ctrl-K), what a tool must never do, and Get Clio Code as the worked example. (Admin → Tools (SU); More → YisraCase Config → Firm) |
| 12 | [12-shared-values.md](12-shared-values.md) | Shared values — values staff and tools write together (an office high score, a counter a tool keeps): namespaces and who may write them (any staff, the creator, or each user their own key), browsing keys and values, changing a value safely when someone else may change it too, deleting, and every change's history (who, when, before and after — kept after a delete). For tool writers: the API a tool calls through `ycTool.apiSend`. (Admin → Shared values) |
| 13 | [13-casey-admin.md](13-casey-admin.md) | Casey Admin — one page for Casey: **Chats** (every Casey chat of every user, read-only, for review — a flagged answer, patterns, usage and cost, misuse; the transcript in review mode; from a Casey report in the Support Inbox; superuser + step-up), **Notes** (the pitfalls document IT edits to steer Casey without a deploy: the global note in every turn's prompt, per-route-family notes on lookups, versions with restore) and **Rules** (the web lookup's blocked patterns — the list that is the whole check: edit, reorder, pause, built-in checks such as the Luhn card test, try a question, reset to the defaults, turn it off). (Admin → Casey Admin) |
| 14 | [14-ai-connections.md](14-ai-connections.md) | AI connections — the AI apps that can use YisraCase as you: what each connection shows, ending one, what ends by itself; what a connection can do (look things up, make tasks, alert IT, email staff, the firm's own addresses and mailboxes when set up); naming who else may open the code your connections file; **letting an app change records** (what it can and cannot change, ticking it with your password when you connect the app, the firm's switch, turning it off); **developer tools** for a connection (read-only SQL over the whole database, settings, scratch notes read and write): what they open, who can add them, adding them with your password, the 30 days, renewing, the email a week before, removing them, and what each refusal means; **connecting an app as an AI user** (a superuser's choice when approving, what such a connection can do, who ends it, when it stops by itself); the connector's switch and approved lists for a superuser. (AI connections, under More actions and Ctrl-K); message drafts (an app prepares one email or one text, you send it yourself; the superuser switch `mcp_drafts_enabled`) |
| 15 | [15-tenants.md](15-tenants.md) | Tenants — the platform operator's read-only page of every firm on this installation: each firm's addresses, which logins are stored (never their values), where its setup and its migrations stand, whether its database answers, and whether its schema is in step with the platform's own (the schema check, also made once a day); who can open it (a superuser of the platform's own firm, with the password step-up), what every other firm sees, the Admin tile, and what the page cannot do. |
| 16 | [16-users.md](16-users.md) | The Users page — adding, editing, disabling and re-enabling people; what User type means; and **AI users**: a name kept apart from the people that can hold tasks when it is shown as staff and that a superuser can connect an AI app as (nothing signs in as one), adding one, the Show as staff switch, the limit of 10, and the warning when a task names one that is not shown as staff. (Admin → Users) |

> Connections (the credential store these tools draw on) is documented under
> [Integrations → Connections](../04-Integrations/01-connections.md).

---

## Consent: suppression import and proof export (no pane)

Two consent tools have no Admin-tab pane yet; they are API routes (YisraMail
P4).

- **Import a suppression list** — `POST /api/consent/import`, **SU + elevation**
  (the same guard as every tool here; API keys refused; audited as
  `consent_import`). Body: `{ channel: "sms" | "email", scope, rows:
  [{ destination, note? }], source: "import" }`, up to 5,000 rows. `scope` is
  `all` for SMS, `marketing` (or a topic such as `newsletter`) for email. Every
  row is checked first — one bad number or address (or a note over 1,000
  characters) refuses the whole file with the bad rows listed, and nothing is
  recorded. Then each number / address gets ONE opt-out (source `import`,
  attributed to you, the note and a batch id kept as evidence); one already
  opted out of that scope records nothing, so re-running a file is safe. An
  import can only opt out — an opt-in is a staff decision on the contact (422).
  The same number or address listed twice is recorded once (`duplicates`
  counts the extra rows, and the answer's `message` says so). The answer is
  `{ recorded, unchanged, invalid, duplicates, batch_id }`; if it fails part-way,
  the ones already recorded stay recorded and the error says how many. Run it
  from the main YisraCase window's DevTools console, e.g.
  `await apiSend('/api/consent/import', 'POST', { channel: 'email', scope: 'marketing', source: 'import', rows: [{ destination: 'name@example.com', note: 'old list' }] })`
  (`apiSend` asks for your password when elevation is needed).
- **Export the proof for one number or address** — `GET
  /api/consent/export?channel=…&destination=…` (any staff login): every consent
  change for it as a CSV. Staff reach it from the contact page (the row's
  **history** → **Export CSV**; see
  [Contacts](../01-YisraCase-overview/02-contacts.md)). The evidence column is
  the same trimmed view the history shows: no unsubscribe tokens, browser
  details or full message bodies.
