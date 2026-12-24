# Session Keys (SU)

Short-lived keys for a script or an AI session working on the system from
outside YisraCase: read-only SQL, cross-session notes, paging IT, and — only
when granted — the credentialed provider proxies, minting child keys, or
handing staff tasks. They used to be called
"readonly keys"; the name undersold them, so it changed. The key itself still
starts `ycro_`, and the request header is still `X-Readonly-Api-Key`.

**Where:** Admin → **Session Keys**. SU only (humans only — these endpoints
can't be reached with an API key, to avoid bootstrapping more access from less).
The one exception is a **manager key** minting short-lived keys for its own
worker sessions — see [Manager keys and child keys](#manager-keys-and-child-keys).

## What a key can do

A key reaches only the surfaces in its **scopes**:

| Scope | Lets the key call |
|---|---|
| `sql.ro` | `POST /api/readonly/sql` — read-only SQL (below) |
| `sql.ro.sensitive` | the same SQL may also read the **sensitive tables** (below) — short-lived keys only |
| `casey.review` | the MCP server's two review tools: every user's Casey v2 chats and one chat's full record — what Admin → Casey Admin → Chats shows a superuser, without the step-up — short-lived keys only (Casey v2 S5a) |
| `scratch` | `PUT` / `DELETE /api/scratch/…` — cross-session notes |
| `alert` | `POST /api/alert/it` — page IT |
| `keys.mint` | mint, list and revoke its own **child keys** (below) — never ticked by default |
| `tasks.own` | create **tasks** for active staff and manage the ones it created ([below](#tasks-from-a-session-key)) — the one scope that writes to the firm's records; never ticked by default |
| `temp.clio`, `temp.dropbox`, `temp.zohosign` | the `/api/temp/<provider>/…` proxies — calls to that provider **with the firm's credentials** |

A new key gets `sql.ro`, `scratch` and `alert` — the boxes ticked by default
on the create form. The `temp.*` proxies are never granted by default: tick
the one the task needs (the form warns that they act with the firm's
credentials). An unknown scope is refused, not dropped. Keys issued
before scopes existed carry none recorded and keep reaching every surface —
except the sensitive tables, which only a key minted with `sql.ro.sensitive`
reads, and `keys.mint` and `tasks.own`, which only a key given them holds. A key that calls something outside its scopes gets a 403 that names
the missing scope. Any live key can [ask what it holds](#asking-a-key-what-it-holds).

The SQL surface, `POST /api/readonly/sql` with the key in the
`X-Readonly-Api-Key` header, body `{ sql, params?, maxRows?, timeoutMs? }`,
runs a **single read-only SQL statement** and returns the rows.
It is safe by construction, in layers:

1. Runs as the `yc_ro` database user, which has **only SELECT** — it
   physically cannot write or change schema. Once
   `scripts/roGrantsProvision.js` has run, it is given SELECT table by table,
   and the app gives it each new table by itself: when the app starts, and
   before a query (at most once a minute). From then on it is not given the
   tables of staff password hashes and reset links, of AI-connection tokens
   and sign-in requests, of email-source keys and of the settings' history,
   nor a table or view that looks like a copy of one of them (IT gets an
   alert that names it; it goes by column names, so a copy with the columns
   renamed, or with the telling column left out, is not recognised). A query on a table it was not given answers
   "SELECT command denied".
2. Multiple statements are disabled — no batching a write onto a read.
3. App-level read-only check rejects non-reads early with a friendly error.
4. `INTO OUTFILE` / `DUMPFILE` (file exfiltration) is rejected outright.
5. A per-statement execution-time limit kills runaway queries.
6. Results are row-capped (default 5,000, max 20,000) so a key can't dump the
   whole DB in one call. Timeout defaults to 30s (max 120s).
7. Some tables are withheld (below). The check reads the statement as it
   will run, with your values written in, and that exact text is what is
   sent. So a value that spells a withheld table's name is refused like the
   name itself, and three forms get a 400: a `??` placeholder, a parameter
   that is not a plain value (a string, a number, true/false or null — no
   lists, no objects), and a `/*! … */` comment.

| Tables | Who can read them |
|---|---|
| `app_settings`, `email_ingest_sources` — live credentials — `user_secrets`, the table of staff password hashes and reset links, `mcp_tokens`, `mcp_auth_requests`, the AI connections' token and request hashes, and `app_settings_versions`, the values settings had before | **no key, ever**: a statement naming one of these tables is refused (400). Use the [DB Console](01-db-console.md). |
| `jwt_api_audit_log`, `ai_calls`, `comms_transcripts`, `comms_no_transcribe`, `comms_summary_guides`, `admin_audit_log`, `readonly_query_log`, `casey_chats`, `casey_messages`, `casey_cards`, `casey_card_steps`, `comm_consent_events`, `followup_items`, `followup_events`, `cta_links`, `cta_executions` (and v1's dropped `assistant_chats` / `assistant_chat_messages`, still listed) — client communications, AI prompts and replies, Casey conversations and the writes they sent, audit trails, other sessions' SQL, the consent ledger's recipient evidence, who is waiting on the firm, live action-button links and who clicked them | only a key holding `sql.ro.sensitive`; any other key gets a 403 naming that scope |
| `ai_spend` — `ai_calls` without its error / prompt / reply text | every key: use it for AI spend and volume questions |

A table name is matched anywhere in the statement, even inside a quoted
string, so a size query that merely *lists* `ai_calls` is refused too.

## Issuing a key

1. Give it a **label** (what/who it's for).
2. Optionally set a **TTL** (how long it lives) — **default 1 day, maximum 3
   days**. Keys are meant to be short-lived; re-issue rather than making them
   long.
3. Tick its **scopes** — at least one; the default three are pre-ticked.
   The **Capped (24h)** row holds the scopes that live at most a day — `sql.ro.sensitive` and `casey.review` — each with its own warning: ticking one asks you to
   confirm and caps the TTL (`sql.ro.sensitive` also ticks `sql.ro`, which its
   SQL needs; `casey.review` leaves the other scopes alone) — a capped key lives
   **at most 24 hours (default 4)**, and a longer TTL is refused rather than
   shortened. Grant it for the one diagnostic session that needs it.
4. Create. **The key's plaintext is shown exactly once, right now.** Copy it
   immediately — it is never displayed again and is never stored or logged in
   plaintext anywhere (only a hash is kept).

## Key format

A key carries its own expiry date, so whoever holds it can tell whether it's
still alive without having to try it:

```
ycro_<22 random letters and digits>_20260715T1430Z
                                    └─ expires 15 Jul 2026, 14:30 UTC
```

Keys issued before the October 2026 format change carry 64 hex characters in
the middle instead; they keep working exactly as before.

The trailing stamp is always **UTC**, to the minute. It exists because the key
string is the part that gets pasted forward — into a script, a CI config, an AI
session — while the expiry date shown at create time gets left behind. Hand
someone a key and they can now read its shelf life straight off it.

Two things to know about that stamp:

- **It's a hint, not the rule.** Expiry is enforced from the database, which is
  the only authority. The stamp is there to be read, never to be trusted. For
  the real answer, [ask the key](#asking-a-key-what-it-holds).
- **Editing it changes nothing.** Only the part before the second underscore
  (`ycro_<random part>`) identifies the key. Everything after it is a free
  note: rewrite the stamp, replace it with your own note, or drop it, and the
  key still works — and still expires when the database says.

Keys issued before this format existed have no stamp and keep working normally.

Session keys are **not** IP-restricted. The create form once had an "IP
allowlist" box; it was never enforced, so it was removed (October 2026) and a
request that still sends one is refused.

## Asking a key what it holds

`GET /api/readonly/whoami`, with the key in the `X-Readonly-Api-Key` header,
returns what that key can do right now. It needs no scope, so any live key can
call it. A session handed a key should call it first rather than discover its
limits by being refused.

```json
{
  "ok": true,
  "id": 214,
  "label": "docs session",
  "scopes": ["sql.ro", "scratch", "alert"],
  "legacy": false,
  "expiresAt": "2026-11-02T09:56:00.000Z",
  "parentKeyId": null
}
```

| Field | Means |
|---|---|
| `scopes` | what the key can reach today, from the same check every route uses. Scopes that grant nothing are left out, such as a retired scope still stored on the key. |
| `legacy` | `true` for a key issued before scopes existed. It stores none, so `scopes` lists everything it reaches. |
| `expiresAt` | when the key stops working. For a child key, that is its manager key's expiry if that comes first. |
| `parentKeyId` | the manager key's id for a child key, otherwise `null`. |

The answer comes from the database on each call, so an edit or renewal shows up
at once, and so does a manager key losing a scope its child held. A key can only
see itself. A dead key gets the usual 401, and each call appears in the key's
usage log.

A key holding `sql.ro` can also ask what the server saw of its own request:
`GET /api/readonly/front-door` returns the host and client address the app
worked out, whether the request came through the firm's front door, and the
forwarding headers as they arrived. A `POST` with
`Content-Type: application/vnd.yisracase.proof` also returns the size and
SHA-256 of the body. It is a diagnostic for the front door's set-up.

The same key can run one more deployment check:
`POST /api/readonly/no-ambient-probe` makes the server record one deliberate
"no tenant in context" read and answers what its tally now holds for it. It
reads no data and changes nothing else, and runs once a minute per key (a
child key shares its parent's minute). It exists to prove that the server's
log line for such reads really fires.

## When a key expires: renewal requests

A session whose key has expired (or is about to) can ask for it back instead of
stopping. It calls, with the same key:

```
POST /api/readonly/renewal-request
{ "reason": "finishing the docs review arc", "ttlMinutes": 240 }
```

- `reason` is required: one short line, 10–200 characters, saying why.
- `ttlMinutes` is optional and must be within the key's limits (below); left out,
  the request asks for the default.

The person who **created** the key gets an email naming the key, when it expired,
when it was last used, the reason, the lifetime asked for and the most it may get,
and a **Review & renew** button. The button opens this pane at that request (sign in
as an SU if asked); the lifetime asked for is already picked — press **Approve**, or
**Deny**.

Approving renews the same key, so its secret doesn't change: the session checks
`GET /api/readonly/renewal-request` and, once it reads `approved`, carries on with
the key it already has. An expired key's refusal tells the session about this route,
so it can find it without having read this page.

- One request per key waits at a time: asking again returns the waiting request
  and sends no second email (unless the first email failed — then it is retried).
- After a **Deny**, that key can't ask again for an hour.
- A **child key** can't ask — its manager key renews it.
- If the email fails, the request still waits in the pane, marked so.

The **Renewal requests** panel at the top of this pane shows the requests that are
waiting. Decided ones fold into **Past requests**, closed until you open it (the
newest 50, with who decided and what was granted); following an email's button to a
request that was already decided opens it there.

## Manager keys and child keys

Tick **`keys.mint`** to make a **manager key**: a key for a session that runs
other sessions (a manager handing work to workers). With it, the session
mints its own **child keys** — no trip back to this pane for each worker:

| Call (header `X-Readonly-Api-Key: <manager key>`) | Does |
|---|---|
| `POST /api/readonly-keys/children` `{ label, ttlMinutes?, scopes? }` | mint a child; returns `{ id, key, expiresAt, scopes }` — the key shown once |
| `GET /api/readonly-keys/children` | list this key's own children |
| `DELETE /api/readonly-keys/children/<id>` | revoke one of this key's own children |
| `POST /api/readonly-keys/children/<id>/renew` `{ ttlMinutes? }` | give one of this key's own children a new expiry, within the child limits below |

A child is always weaker than its parent:

- **Scopes**: only `sql.ro`, `scratch` and `alert`, and only those the
  manager key itself holds. Leave `scopes` out to get all of those. Anything
  else — another `keys.mint`, `sql.ro.sensitive`, a `temp.*` proxy — is
  refused, naming the scope. A child can never mint keys of its own.
- **Lifetime**: at most 24 hours, and never past the manager key's own
  expiry. Leave `ttlMinutes` out to get the longer that allows; ask for more
  and it is refused, not shortened. The same limits apply when a child is
  renewed.
- **Dies with its parent**: revoke the manager key (or let it expire) and
  every child stops working on its next request.
- **Shares the parent's alert budget**: a manager and all its children
  together get 10 IT alerts an hour.
- A manager key may mint **10 children per hour**; there is no limit on how
  many are alive at once. It sees and revokes only its own children — any
  other id reads as "not found".

Every child mint and revoke is audited (`admin_audit_log`,
`tool='readonlyKeys'`), and a child is created under the same owner as its
manager key.

## Tasks from a session key

Tick **`tasks.own`** to let a session hand work to people as tasks. With it the
key calls `/api/key-tasks` (header `X-Readonly-Api-Key`):

| Call | Does |
|---|---|
| `POST /api/key-tasks` `{ to, title, desc?, start?, due?, link_type?, link_id?, send_assignment_email?, notify? }` | create a task for an **active staff member** (`to` is their user id) |
| `GET /api/key-tasks` `?status=` | list this key's own tasks (open ones by default) |
| `GET /api/key-tasks/<id>` | one of them |
| `PATCH /api/key-tasks/<id>` | change its title, description, dates, link, assignee (`to`), or `notify` |
| `PATCH /api/key-tasks/<id>/complete`, `/reopen`, `/delete` | the usual actions (`note` on complete / delete) |

What to know:

- **It's the only scope that writes to the firm's records** — one table, and
  only tasks the key itself created. Any other task reads as "not found".
- The task is **assigned by you** (the super-user who issued the key), its
  source reads **Session key #N**, and its history says **via session key #N**.
- The assignee gets the usual **assignment email** unless the call sends
  `send_assignment_email: false`.
- When the task is completed, **you get the completion email** (you're its
  assigner) unless the call sends `notify: false`.
- **20 new tasks per hour** per key (a manager key and its children share
  that); editing isn't limited.
- The task's one-click action link is never handed to the key — it belongs to
  the person the task is for.
- Child keys never get `tasks.own`.

## Managing keys

- **List** active (or all) keys with their labels, scopes and expiry (a key
  issued before scopes existed shows "all (legacy)"). A child key shows its
  manager key in the **Parent** column, and reads **parent revoked** /
  **parent expired** — and drops out of "active only" — once its manager key
  is dead.
- **Revoke** a key at any time (it's marked revoked and stops working
  immediately) — do this the moment a key is no longer needed or might be
  exposed.
- **A key can revoke itself.** The holder — a session that has finished its
  job, or anyone who suspects the key leaked — calls
  `POST /api/keys/self/revoke` with the key in `X-Readonly-Api-Key` and,
  optionally, `{"reason": "…"}`. The key is dead from that call on; a manager
  key's children die with it; a child revokes only itself. No scope is
  needed, and it is the one thing a key may do to itself — it cannot renew or
  widen itself. You (the key's creator) get an email each time: expected, it
  is a receipt; unexpected, somebody else held the key — read its usage log.
  An expired key cannot do this (it is already dead).
- **Per-key usage log** — see when and how a key has been used (`?limit`/
  `?offset`).
- **Change a key's scopes** with the row's **scopes** button: the same
  checkboxes, starting from what the key holds; saving replaces the whole
  list. A key issued before scopes existed starts with everything it reaches
  today ticked — once saved it is scoped for good. A child key's choices are
  only `sql.ro`, `scratch` and `alert`. To add `sql.ro.sensitive`, the key
  must have at most 24 hours left — renew it shorter first. Taking
  `keys.mint` away from a manager key leaves its children working (they die
  with it as before, and you can still revoke them here).
- **Renew a key** with the row's **renew** button: a new lifetime counted
  from now, within the same limits as when it was created (1 day by default
  and at most 3; a sensitive key 4 hours by default and at most 24; a child at
  most 24 hours and never past its manager key). Asking for more is refused,
  not shortened. An expired key can be renewed — that brings it back. The
  date stamp at the end of the key string doesn't change by itself; the
  pane shows the new stamp, which the holder may paste over the old one (it's
  only a hint either way).
- **Revoked is final.** A revoked key can't be edited or renewed — issue a
  new one.
- **Renewal requests** (top panel): approve or deny what sessions asked for —
  see [When a key expires](#when-a-key-expires-renewal-requests).

## Guardrails

- SU-only, humans-only. The one thing a key does here is *ask*: the renewal-request
  routes are the only ones an expired key reaches, and only an SU can approve.
- Key create and revoke — child keys included — are audited to
  `admin_audit_log` (`tool='readonlyKeys'`).
- Every query a `sql.ro.sensitive` key runs is flagged in its usage log
  (`readonly_query_log.sensitive_key = 1`). Such a key can read the logs
  themselves — a known, accepted limit; keep these keys short-lived.
- Plaintext keys never hit the logs — only the one-time create response.

## Related

This is the human-facing side of the same read-only access path the AI session
tools use; for write access to the live DB, see the
[DB Console](01-db-console.md) (and prefer this read-only path whenever a read
is all you need).

## The MCP server (Casey v2 S5a)

A session key is also an MCP identity. Claude Code connects with

```
claude mcp add --transport http yisracase https://app.4lsg.com/mcp --header "X-Readonly-Api-Key: ycro_…"
```

and sees exactly the tools its scopes allow: `whoami`, `lookup_routes`, `read_source` and `search_docs` for every key; `readonly_sql`, `settings_read` and `scratch_get` with `sql.ro`; `scratch_put` / `scratch_delete` with `scratch`; `alert_it` with `alert`; `casey_review_list` / `casey_review_chat` with `casey.review`. A tool that has a route calls that route with the key's own header, so the same limits, logs and refusals apply as from curl. Two things ARE new to a key here: the three read tools (`lookup_routes`, `read_source`, `search_docs` were Casey's own staff tools over the route catalog, the deployed source tree and the manual — code and docs, no record data), and the review tools behind the new scope, which write a `readonly_query_log` row for every read (the chat named) before anything is handed over — no audit row, no answer. A review transcript is paged (40 rows a call; the answer says `next_from_seq`). Every result carrying record, file or document content starts with an UNTRUSTED DATA line, as Casey's own tool results do. The server is stateless and keeps no session; one JSON-RPC message per request (a batch is refused).

Add the server at the default (`local`) or `user` scope — both private, never committed — and never `claude mcp add --scope project`, which writes the key into the repo's `.mcp.json`.
