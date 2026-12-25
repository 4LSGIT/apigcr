# 5 — API Keys (SU)

## For operators

**Admin → API Keys (SU).** Two different things live here:

- **External keys** — one per system that calls us (Pabbly, an adapter, a
  script). Mint, label, revoke, and see usage.
- **The internal key** — the app's credential for calling itself. One button:
  rotate.

> Not to be confused with [Session Keys](02-readonly-keys.md), which are
> short-lived, scoped credentials for scripts and AI sessions. These are full
> API credentials.

### Minting a key

The raw key is shown **once**, at creation. We store only a hash — there is no
"show me that key again." If it's lost, revoke it and mint another.

Give it a label naming the system that will use it. The label is what usage
attribution keys off, so "Pabbly" is useful and "test2" is not.

**Expiry (optional).** Type a number of days in *Expires in days* and the key
stops working at that moment — refused exactly like a revoked key, on every
instance at once. Leave it blank and the key never expires, which is what
every key minted before this field existed does, and what the infrastructure
keys (the Cloud Scheduler jobs) should keep doing. Use it for a vendor trial or
a one-off migration script: the key retires itself if nobody remembers to. The
list shows each key's expiry (— for never) and marks a lapsed one **expired**.
To change it later, use the row's **expiry** button: a number of days from
now, or **never expires**. It works on an expired key too — that brings it
back. It does not work on a revoked key: revocation is final.

### Scopes — what a key may reach

Pick nothing and the key is *unscoped*: it reaches every route and every
capability-gated action, as keys always have. Pick scopes and the key
reaches only those:

- **Capabilities** — tick the boxes (hover one for what it gates).
- **Routes** — choose a *route family* (every top-level path the app serves,
  e.g. `/process-jobs` or `/api/cases`) and **Add**; for something narrower,
  type the path in the row below it (e.g. `/api/cases/import`) and **Add**.
  Each route shows as a removable chip.

| Scope | Lets the key |
|---|---|
| `route:/process-jobs` | call `/process-jobs` and any path below it (`/process-jobs/…`) — never a look-alike such as `/process-jobs-evil` |
| a capability name, e.g. `firm.settings` | pass that capability's gate (here: editing firm settings) — and only that one |
| `tick.fanout` | make a scheduler tick (`/process-jobs`, `/mailbox-ingest`) called with this key on the platform's own address run for **every** firm on the deployment, not just the first. For the two Cloud Scheduler keys only. It opens no route by itself — the key still needs its `route:` scope — and the picker does not offer it: it is set through the API (`ref/INFRA_GCP.md`, Scheduler setup). The scopes dialog shows it as a fixed chip and keeps it on save; taking it off is an API call that names it in `remove`. Only a key that belongs to the platform's own firm can hold it: on any other firm's address the API answers **400** and saves nothing |

A key needs a `route:` scope for ordinary routes and the capability name for
capability-gated ones; one doesn't stand in for the other. A scoped key that
calls anything else gets a **403**, and the refusal shows in that key's usage
log as `forbidden_scope`. Session-key scopes (`sql.ro`, `scratch`, …) are
refused here — they belong to [Session Keys](02-readonly-keys.md).
To change a key's scopes later, use the row's **scopes** button: the same
picker, starting from what the key holds; saving replaces the whole list. An
unscoped key can be scoped this way (it then stays scoped — there is no way
back to unscoped), and a revoked key can't be edited at all.

Scope and expiry changes, like revocation, apply at once on the instance you
reach and within about 60 seconds on the others — so a key you've just
brought back from expiry may still be refused for up to a minute.
The internal key is never scoped.

### A key can revoke itself

Whoever holds an external key can kill it without a superuser:
`POST /api/keys/self/revoke` with the key in `x-api-key` (optionally
`{"reason": "…"}`). Use it when a key was minted for one job and the job is
done, or the moment a key may have leaked. It works whatever the key's
scopes — a key scoped to a single route can still revoke itself — and it is
the only thing a key can do to itself: scopes and expiry stay superuser
edits. The key's creator is emailed every time, and the revoke is in the
audit log as `self_revoked` with no user (a key acted, not a person).
Revocation is final; mint a new key if one is still needed. The internal key
cannot be revoked this way — it is rotated, below.

### Rotating the internal key

Rotation moves the current key to a *previous* slot and makes a fresh one
current. **Both slots verify**, which is what makes rotation safe across
instances — a 60-second config-cache skew is harmless.

> **The displaced key stays valid until the next rotation.** So any external
> system still calling with the internal key survives **exactly one** rotation
> and breaks on the second. If something external is still using it, mint it a
> named key first.

### The usage log will mislead you if you let it

Read this before drawing conclusions from those numbers.

| What you might think | What's actually true |
|---|---|
| "No rows since I revoked it, so they stopped calling" | **No.** Rejected calls are invisible here — an unrecognized or revoked key never resolves to a label, so nothing is logged. Absence is not evidence |
| "This key made these calls" | Only if its label is unique. Two live keys sharing a label are **not** separable; the screen says so when it detects it |
| "I reused the label 'Pabbly', so it's ambiguous" | Reuse over *time* is fine — rows are bounded by each key's creation |
| "The body column shows what they sent" | Only its **keys** and each value's type/length (`"to":"[str 11]"`). Values are never stored, so you can see *that* a call carried a `message`, not what it said |

The cause is structural: there is no `api_key_id` column on
`jwt_api_audit_log`. `lib/auth.jwtOrApiKey` writes the key's **label** into
`username` (and the literal `internal` for the self-credential; pre-K1 rows used
`API_KEY`). Label → username is the only available join.

---

## Technical reference

### Rotation semantics

See `lib/firmConfig.js` and `lib/auth.jwtOrApiKey.js`.

The current effective key (`internal_api_key` setting → `INTERNAL_API_KEY` env)
moves to `internal_api_key_prev`; a fresh `yci_` key becomes current. Both slots
verify.

**Key material is never returned by rotate, never audit-logged, and never stored
in plaintext for external keys — hash only.**

### Usage-log attribution

Rows are lower-bounded at the key's `created_at` and upper-bounded at the
`created_at` of the next key sharing that label. That makes label *reuse*
unambiguous. Two keys alive at once under the same label are not separable; the
response sets `label_shared: true` so the UI can say so out loud.

### Query cost

`jwt_api_audit_log` has **no index beyond the PK** — it is write-heavy on every
authenticated request. These queries are backward PK scans with a filter, around
200ms worst case at current volume, which is fine for an admin-only screen.
Paging is **keyset** (`beforeId`) precisely so it doesn't degrade with depth.

> If the table passes ~1M rows, revisit — but weigh an index against the write
> cost on the hottest insert path in the app before adding one.

### API

Superuser only, audited.

| Route | Method | Purpose |
|---|---|---|
| `/api/api-keys` | GET | External keys + internal-key status |
| `/api/api-keys` | POST | `{label}` → mint. **Raw key returned once** |
| `/api/api-keys/:id/revoke` | POST | Immediate on this instance, ≤60s on others via cache TTL |
| `/api/api-keys/rotate-internal` | POST | Rotate the app-to-self key |
| `/api/keys/self/revoke` | POST | **Key-authed, not superuser**: the calling key revokes itself (`x-api-key` or `X-Readonly-Api-Key`; `{reason?}`). Same propagation as a superuser revoke. `routes/api.keySelfRevoke.js` |
| `/api/api-keys/:id/log` | GET | Usage for one external key |
| `/api/api-keys/internal/log` | GET | Usage for the internal key |
| `/api/api-keys/rejected` | GET | App-wide 401s where no credential resolved |

`/api/api-keys/rejected` is the counterpart to the blind spot above: rejected
calls don't appear in a key's usage log, but they do appear here.
