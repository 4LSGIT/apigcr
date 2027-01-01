# YisraCase Plans & Future Ideas

Living doc. Deferred work, design ideas, and known cleanups — not active development. Move to a session/slice plan when you actually start.

---

## Settings vs Config (ratified 2026-09-24; built by the settings arc, 2026-10)

Two operator surfaces:

- **My Settings** (settings.html): personal only — account (with booking
  calendars), password, signature, **My access** (the caller's mailbox and
  phone-line access) and **Manage access** (a grant editor for the channels
  where the caller holds a real `can_manage` grant).
- **YisraCase Config** (caseConfigManager.html): the firm-wide editors —
  vocabulary tabs (Types & Subtypes, Pipelines, Custom Fields, Contact Roles,
  Calendar Types, Lists), read-only for anyone without `firm.settings`; the
  **Firm** tab (`firm.settings`: the firm's settings, Launcher, Who sees what);
  the **System** tab (`system.settings`: it + su). Rule of admission: Config
  gets definitions that have no manager of their own; one editor per setting,
  never two.

`lib/settingsRegistry.js` gives every app_settings key its kind and its ONE
editor home (AI_CONTEXT §32). A new key is a registry entry in the same slice.

Deferred from the arc:
- **Automations' information security — its own arc** (Fred, 2026-10-17). Any
  staff member can author and test-run workflows (`POST /workflows/test-step`
  is plain jwtOrApiKey), so every internal function is a staff-wide surface:
  get_setting reads any non-secret setting, query_db reads its allow-listed
  tables, records leak into execution logs. The settings arc closed only the
  app_settings WRITE path (a registered key needs `automation: true` in the
  registry). Making workflows admin-only is the easy way out Fred does not
  want.
- **The comms knobs' home.** The comms arc picks it; until then the
  registry's home `comms` renders in the System tab.
- **Interim access lists → capabilities (access A6).** `comms_archive_admins`
  / `comms_eval_reviewers` are registered kind `access` (SU console only, no
  editor). `archives.purge` exists and admin holds it.
- **YC 3.0 provisioning seeds.** The registry's kind IS tenancy open decision
  16's classification: firm / vocab = tenant-configured, system =
  platform-provisioned, state = starts empty, secret = per-tenant credentials.
  A per-key seed value lands with the provisioning slice — never 4LSG's
  values. `app_url` / `landing_redirect` and the rows of `hosts` become
  `tenant_hosts` data then, not settings.
- **Rollout flags still at their final value** (kept, Fred 2026-10-17):
  `landing_redirect` (the instant revert until `tenant_hosts`),
  `trustee_validation_live` (the dry-run switch). Kill switches stay:
  `cloud_tasks_enabled`, `documents_sync_enabled`, `court_ingest_live`,
  `portal_live`, the comms modes.
- **Manage access for a line held without Read.** settings.html lists
  phone lines from `lines` of `GET /api/phone-lines/readable` (by `can_read`
  grant for a non-attorney), so a send- or manage-only line grant shows in
  neither My access nor Manage access. The server already returns the managed
  ones beside it as `managed_lines`; the page has to read them. A send-only
  line is in neither list (it is in `GET /api/phone-lines/sendable`).
- **`rc_token` / `rc_subscriptions` go with the RingCentral retirement.** (The
  `quo_api_key` and `calendly_webhook_signing_key` rows were deleted 2026-10-28;
  both keys stay registered as secrets so their names are never reused.) Note:
  the RC renewal `REPLACE`s `rc_subscriptions` without `is_secret`, so its row
  flag reads 0 — the registry's kind is what keeps it secret.
- **Take `GET /api/readonly/settings` off the read-only pool.** It reads
  `app_settings` as `yc_ro`, which is why that table stays granted
  (`lib/roGrants.js` `TEXT_CHECK_ONLY`). Serve it from the app's pool — the
  registry already decides in code which rows leave — then empty
  `TEXT_CHECK_ONLY` and run `scripts/roGrantsProvision.js --apply`, which takes
  the table away. In that order: the route must be live first.
- **Encrypt the remaining app_settings secrets in place** (deferred until the
  RingCentral retirement, Fred 2026-10-28). `app_settings` is the one
  secret table kept from session keys by lib/sqlGuard's text check alone; the
  others are not granted to the read-only account at all once
  `scripts/roGrantsProvision.js` has run (`lib/roGrants.js`). Encrypting the values (`lib/secretAtRest`, the
  credentials pattern) makes a bypass yield ciphertext. After RC: five keys —
  `internal_api_key` + `_prev` (the dual slot: rotateInternal's CASE UPDATE,
  jwtOrApiKey's refresh-on-miss, taskQueue / hookSpool stamping at enqueue,
  credentialInjection's 'internal' type, firmConfig + the INTERNAL_API_KEY env
  fallback — a rolling deploy reading two shapes can 401 the Cloud Tasks
  doorbells), `esign_webhook_secret`, `esign_webhook_token`,
  `pabbly_internal_url`. Do NOT move them to `credentials`: anyone holding
  `automations.manage` can name a credential in a webhook step, so inbound verifiers and the
  app's own key would become sendable to whatever its `allowed_urls` cover.
  Only an OUTBOUND secret belongs there, with `allowed_urls` set
  (`pabbly_internal_url` qualifies, but Pabbly is retiring). Reviewer required.
- **The legacy `settings` table** has no reader (AUDIT_TENANCY §B4): drop it.
- **A stale-value check on settings writes.** `PUT /api/app-settings/:key`
  writes the body's value unconditionally (last write wins). Lead sources is
  now edited by every staff member (alsoWrite, 2026-10-28), so two people
  editing the list at once can drop one's change. Fix: an optional `base`
  (the value as read) → 409 with the current value, sent by
  `public/js/ycSettingRows.js` — the `/api/ui-config` `base` precedent.
  Deferred from the settings-access arc: it changes every settings editor.
- **`fe-*` shipping.** Every `fe-` row ships to every staff browser through
  `/api/firm-data`; a registry flag could replace the prefix (YC 3.0).
- **Terminology layer** (YC 3.0: the case / matter label map) — a future
  Firm-tab section; a structured document, so ui_config-shaped, not
  app_settings scalars.
- **Shared values: storage caps** (AI_CONTEXT §35, 2026-10-28). Any staff
  member creates a namespace and its creator may raise its limits to
  10,000 keys × 1 MB — up to ~10 GB in one namespace, and nothing caps how
  many namespaces one person makes. Insider-only and unlikely in a small
  firm, so not built: when it matters, a per-creator namespace count and a
  per-namespace (or total) byte budget checked on create / PATCH. A page
  read is already held to 8 MB.
- **Shared values: history retention** (2026-10-28). `shared_values_history`
  keeps every write forever, each row holding the value before and after
  (up to 1 MB each). Fine at today's volume (a game record changes rarely);
  when it grows, a retention rule (age or rows per key) run by a sweep, and
  say so on the Shared values page.

---

## YC 3.0 direction (2026-09-14)

Early direction only — v2 work continues; nothing here is active development.
Direction being explored: a domain-agnostic platform; multi-tenancy is a v3
maybe at most — explicitly not v2. Generic architecture, vertical
go-to-market (legal first). Principles, not commitments.

- **Customization moves from code to data.** This is the real v3 shift, more
  than tenancy. Every customizable feature = schema-validated config + a
  renderer/executor, versioned with undo. Forms renderer, settings, views,
  and trigger rules already fit this shape. "Ask AI" buttons then come nearly
  free: AI emits config that must pass the validator — never code or raw SQL.
  Inner-platform guard: only make configurable what a real second tenant
  demonstrably needs; hardcode the rest until proven.
- **Terminology is a display layer.** case/matter/sale/order is a per-tenant
  label map in settings. No schema renames; tables stay `cases`.
- **Tenancy model: DB-per-tenant — RATIFIED 2026-10-05.** Full design,
  invariants, phases, and open decisions live in the dedicated "YC 3.0 —
  Tenancy plan" section below. Supersedes the tenant_id-column item under
  SaaS-readiness below.
- **Evolve, don't rewrite.** Strangler: make v2 progressively v3-shaped
  (terminology layer, config-as-data subsystem by subsystem, event-bus
  unification), 4LSG as tenant zero; tenancy extraction happens only if/when
  a real tenant #2 exists. Corollary: MySQL stays. Postgres only becomes
  right if a fresh codebase ever wins (RLS, JSONB indexing, transactional
  DDL, native schemas).
- **Automation unification: one event bus.** Everything emits events;
  triggers subscribe; tasks/sequences/workflows are just subscribers. Kills
  the "multiple ways to cause things" confusion.
- **Tenant-defined fields:** JSON column + field-definitions table + indexed
  generated columns for hot fields. Never EAV. Design ratified 2026-09-22
  → `ref/CUSTOM_FIELDS_DESIGN.md` (living doc; v2 pilot S0–S6 shipped, S5-B's column drops included).
- **Billing: agnostic core** — a ledger, charges, payments, plans, processor
  drivers: `ref/BILLING_DESIGN.md` (living doc; its header says what is built).
  Trust accounting (IOLTA) is the one genuinely non-generic legal requirement —
  table stakes for the legal vertical, skippable elsewhere; it is an optional
  module there.
- **Driver pattern extends** beyond SMS/email/calendar (SaaS-readiness below)
  to payments, storage, e-sign, telephony.
  Storage: `ref/DOCUMENTS_V3_DESIGN.md` — human-managed (mirrored) vs
  app-owned providers, folders as a per-tenant setting, onboarding without
  reorganizing a firm's tree, 4LSG-never-breaks gates per slice.
- **Tools / landing-pages origin ruling (2026-10-05, supersedes the earlier
  "sandboxed plugin surface" note).** SU-authored tool pages stay same-origin
  with the existing `P.apiSend` contract — no sandbox, no postMessage bridge.
  Invariant: **tool authoring = root within the tenant** (a top capability in
  the access-control arc, never a mid-tier role); if authoring ever opens
  below SU, that content moves to the pages treatment. Any-user-authored
  landing pages serve only from the sessionless **pages origin** (Tenancy
  plan below) — the generalization of today's public-hosts/pageLanding
  origin split (`routes/pageLanding.js:314-336` documents the security
  property to carry over).

---

## YC 3.0 — Tenancy plan (ratified 2026-10-05)

Ratified design + sequencing, **not active development**. Grounded in
`ref/AUDIT_TENANCY.md` (read-only repo audit, 2026-10-05, combined v2) — read it
before working any slice; its §1 carries the file:line-level P0 slice list.
External reviews were consulted 2026-10-05; in-house architecture knowledge
trumps them where they conflict.

**Direction.** One MySQL server → one database per tenant (identical base
shape) + a `yc_master` control plane → tenant resolved by hostname → auth
independently verified against that tenant. 4LSG is tenant #1 with zero
behavior change; **app.4lsg.com never stops working** — it is simply the first
custom (vanity) host, supported from day one. Rejected alternatives:
shared-schema `tenant_id` (invasive rewrite of a codebase whose queries are
already tenant-correct via `req.db` — audit: 0 db-qualified SQL, 0 service-level
pool captures — plus a missed-WHERE catastrophic failure mode); Postgres
(engine migration with no demonstrated payoff; the custom-fields design is
MySQL-native).

### Invariants (copy into every tenancy slice spec)

1. **Hostname selects tenant context; authentication never switches it.**
   A token presented on another tenant's host is refused as an invalid token
   — the site's own bad-signature answer, so nothing tells a caller it is
   good elsewhere — never a redirect. The resolver
   trusts the GFE/LB `Host` header only; `x-original-host` is honored solely
   when accompanied by the fronting Worker's shared-secret header — otherwise
   it is a client-spoofable tenant selector on public routes.
2. **Tokens carry a tenant binding verified against the resolved tenant**
   (P0-7). JWT `sub` is a bare per-tenant integer and means nothing without it;
   external identity is `(tenant_id, user_id)`, never a bare id.
3. **`yc_master` is control plane only** — no business data, ever.
4. **No connection is created outside the tenant DB module.** `getDb()` takes a
   validated internal tenant object from the registry — never a
   client-supplied hostname/slug/db-name string.
5. **Unknown, disabled, or mismatched host = hard failure.** No fallback to
   4lsg; no default tenant once the registry exists. Legacy queued jobs get a
   bounded, dated compatibility path, then it is removed.
6. **Every async entry (job, Cloud Task, cron tick, webhook) carries explicit
   trusted tenant identity** — URL path/header or trusted envelope, never
   request-body data. Idempotency keys and task names are tenant-prefixed.
7. **Schema changes happen only via versioned migrations** (id + checksum +
   per-tenant applied ledger; canary order 4lsg → demo → rest; expand → deploy
   → migrate → contract — DDL implicit-commits, so no pretending a migration
   file is one transaction). `ref/database.sql` is demoted to generated
   snapshot/provisioning accelerator. 4lsg's schema is **baselined, never
   recreated**. Drift check compares each tenant DB against **its** expected
   schema = base migrations + the generated columns derivable from its own
   `field_defs` manifest — never tenant-vs-tenant (custom fields make physical
   schemas legitimately diverge).
   **The drift check as built (PC2.5, 2026-12-29)** stands in for "base
   migrations" with tenant 1's LIVE schema, because there are no versioned
   base migrations yet to derive an expected schema from: each tenant is
   compared with tenant 1 after the template's own differences are taken out,
   and custom-field columns are judged per schema from that schema's own
   `field_defs`, so the legitimate divergence is not a finding
   (`services/platform/schemaDrift.js`; `node scripts/tenants.js drift`; the
   Tenants page; a daily alert). When versioned migrations exist, the
   reference becomes the expected schema they produce and tenant 1 is
   checked like every other tenant — today nothing checks tenant 1.
   **What exists (PC1, 2026-12-29):** a runner, `node scripts/tenants.js
   migrate <script>`, that starts one existing migration script per tenant in
   canary order (tenant 1, then by id) with that tenant's schema in its
   environment, and a per-tenant applied ledger, `yc_master.tenant_migrations`,
   keyed by the script's path and the sha256 of its file
   (`services/platform/migrateTenants.js`; `ref/TENANCY_RUNBOOK.md`).
   **Still owed:** versioned ids and checksums as the ONLY path — a script can
   still be run directly, on tenant 1 alone, and leaves no row; nothing orders
   migrations or refuses one whose predecessor is missing;
   the expand → deploy → migrate → contract discipline as something enforced
   rather than followed; `tenants.schema_version` is still read by nothing.
   **The platform console (arc in progress).** PC1 (2026-12-29): the
   migration runner and its ledger, above. PC2 (2026-12-29): a read-only
   Tenants page for the operator (`routes/admin.platform.js`,
   `public/platformTenants.html`; `ref/AI_CONTEXT.md` §40, "Seeing tenants in
   the app"). PC2.5 (2026-12-29): the schema drift check — the command, the
   page's "Schema check" and the daily alert (`ref/AI_CONTEXT.md` §40, "Is a
   tenant's schema in step"). **Owed next, in no ruled order:** registry writes from the page
   (suspend / activate, a host, the document bucket — today `tenants.js`
   only); entering a tenant as the operator from the page (today
   `tenants.js operator-login`); provisioning from the web; operator
   accounts of their own in `yc_master`. v1 lets a superuser of tenant 1 in:
   that is the tenancy manager's default, **Fred has not ruled on it** — a
   firm superuser of 4LSG who is not the platform operator sees every
   tenant's schema and host names until operator accounts exist.
   **Known and left (PC2):** (a) the health reads have no cap on how many
   tenants are asked at once — one connection per active tenant per Refresh,
   fine at today's count, a limiter when there are dozens; (b) the "Tenants
   (SU)" item shows under More actions and Ctrl-K for superusers of EVERY
   tenant (the page then says one sentence) — hiding it needs a
   platform-firm signal in the shell, which has none today.
   **Known and left (PC2.5):** (a) tenant 1's production app account has not
   been shown to see its schema's triggers and views (TRIGGER on `*.*` or
   on the schema, held directly or through an active role, and SHOW VIEW) —
   if it does not, the page and the daily watch read `DRIFT_BLIND` (side
   `reference`) and only `tenants.js drift` works; the first look at the
   page after the deploy settles it. An account that holds TRIGGER table by
   table on EVERY table is refused though it sees them all (a false
   refusal; reading `TABLE_PRIVILEGES` against the table list would lift
   it, and no account here is granted that way); (b) the page's list shows a result only
   on the instance that compared, for ten minutes — nearly always "not
   checked" until a tenant is opened; a shared store (the watch's state row
   could carry the counts) would make the list useful by itself; (c) the daily
   watch alerts on BEHIND only, and only for active tenants; a suspended
   tenant that falls behind is seen by the command alone; (d) not compared:
   a trigger's `sql_mode` and order, table options (`ROW_FORMAT`), an
   index's comment, a custom column's type against its field definition, a
   tenant's GRANTs and its rows of seeded configuration (the list is in the
   runbook, "Is a tenant behind?"); (e) a tenant the watch's 60 s budget did
   not reach raises nothing that day — it is first the next day; with
   enough tenants that every day leaves a tail, each is still checked every
   few days, and nothing says the budget is too small.
   **Forward note — the reference is the IMPLICIT tenant, not "id 1".** Fred
   has ruled (2026-12-29) that a platform tenant will hold id 1 and 4LSG
   becomes id 3, staying the environment-wired tenant. The drift code
   already means `tenant.implicit()` wherever it says "tenant 1" (the route's
   `implicitId`, `lib/alerting.js`'s hook, `rules.IMPLICIT_ID` in the
   command; no literal 1). What that slice changes here: the WORDS "tenant
   1" in the command's output, the alert titles, the page and these docs,
   the group key `schema_drift:<id>` of rows already written, and
   `lib/tenant.js` `IMPLICIT_ID` itself.
8. **Provisioning requirements** (audit §E5): relaxed sql_mode (no
   STRICT_TRANS_TABLES / ONLY_FULL_GROUP_BY / NO_BACKSLASH_ESCAPES — MySQL 8.4
   defaults are strict and break `listCases` + `cases` inserts on day one);
   `utf8mb4_bin` on `documents.external_id` and
   `case_folder_cache.folder_external_id`; triggers created by the permanent
   migration/provisioning account with DEFINER clauses stripped on import, so
   that account is the definer everywhere (ruled 2026-10-05 — open decision 1
   has the inventory); `log_bin_trust_function_creators=ON` as a server flag;
   the dead `test` table and its 2 triggers are excluded from tenant
   provisioning (13 triggers / 6 tables ship). Provisioning is restartable;
   tenant stays non-active until schema + credentials + config + first admin
   all succeed. Never copy live
   4lsg settings/credentials/users as "defaults".
9. **Credential isolation is staged.** `tenants.credential_ref` exists from day
   one (initially all rows → one account). Per-tenant MySQL users (GRANT only
   on own schema) and per-tenant genuinely-read-only users for
   `/api/readonly/sql` are a **prerequisite for the first paying tenant**.
   Registry lookups use a separate narrowly-privileged master connection;
   migration credentials never ride request execution.
10. **Tool authoring = root within the tenant** (see the origin ruling above).
    The pages origin issues no sessions and serves no token-minting routes.

### Registry (`yc_master`)

    tenants:      id (immutable), slug, db_name, status, credential_ref
    tenant_hosts: hostname (PRIMARY KEY, normalized), tenant_id,
                  role app|public|portal, kind platform|custom, status
    tenant_credentials: tenant_id, role app|ro|report, username, password_enc

The tables as built are in `ref/migrations/2026-12-22_yc_master_create.sql`
(`scripts/ycMasterCreate.js` creates them and copies tenant 1's rows: the
hosts its own `hosts` table serves, plus the `app_url` host as an app host, its kind decided by the platform zone
like every other row). A
new concern (billing, flags, usage) is a new table keyed by `tenant_id`. The
sketch this section started from named these day-one rows for 4lsg:
`app.4lsg.com` (app/custom — unchanged behavior),
`4lsg.yisracase.com` (app/platform), `4lsg.yisrapage.com` (pages/platform),
`4lsg.com` (pages/custom, primary). The public platform domain is a separate
registrable domain, `yisrapage.com` (ruled 2026-11-29 — amendment 6 below), so
two one-label wildcards cover every tenant (`*.yisracase.com` +
`*.yisrapage.com`). Vanity/custom domains are host bindings with their own
managed cert — never redirects. Current state
(registrar-verified 2026-10-05): `app.4lsg.com` (CNAME
`ghs.googlehosted.com`) and the `4lsg.com` apex (Google anycast A/AAAA set)
are both direct Cloud Run domain mappings, no proxy/CDN in front — and
`4lsg.com`/`www.4lsg.com` are already public rows of `hosts` (pages role in
today's terms) with dead-ends redirecting to `fe-firm_site_url`. Front door:
Cloudflare in front of every host (ruled 2026-11-29 — "Front door, hosts and
routes" below). Direct Cloud Run domain mappings remain only for the two 4lsg
hosts until they are moved on purpose; the HTTPS LB + Certificate Manager
option is dropped.

### Identity ruling

Per-tenant users for the transition; **global identity deliberately deferred**
with stable identifiers preserved — not assumed free later. Guardrails now:
`(tenant_id, user_id)` everywhere outside a tenant DB; email is never a merge
or identity key; operator/support access is a separate audited
explicit-elevation workflow (strong auth, explicit tenant selection,
time-limited), never a bypass account.

### Phases (each a no-behavior-change deploy for 4lsg; audit §1 has slice detail)

- **P0 — chokepoint + tenanting groundwork.** P0-0 delete
  `routes/db64.js`/`dbQuery.js` (done 2026-12-19) → P0-1
  resolver middleware (seat: ahead of `pageHostMiddleware`, `server.js:135`;
  copy the spoof-resistant host-candidate union from
  `pageLanding.js:314-336`) → P0-2 `getDb`/`getRoDb` registries (preserve the
  retry wrappers + bound `withTransaction`) → P0-3 flip `req.db` → P0-4a–e the
  boot consumers (appBuild, pageLanding closure, observers, process guards →
  platform alert sink, init/reconciler loop) → **P0-4f firmConfig tenanting —
  the real P0** (39 consumer files, synchronous `cfg()`; AsyncLocalStorage
  tenant ambient, precedent `lib/domainEvents.js:99`; its own sub-arc; also
  closes the cross-tenant `yci_` acceptance) → P0-5 tenant-key the ~24
  process-global caches, auth-critical first (`lib/apiKeys.js`, `update_db`
  schema cache, `fieldDefService`) → P0-6 tenant-suffix the 5 `GET_LOCK`
  names → **P0-7 token tenancy — must land before any second tenant exists**
  (tenant claim in staff/portal/elevation JWTs + the uploadTicket/booking
  HMACs; `JWT_VERSION` scoping) → P0-8 Cloud Tasks/cron tenanting (tenant in
  dispatch path/header, tenant-prefixed task names, envelope field at
  `lib/domainEvents.js:184`, the 3 `process_jobs` handlers) → P0-9 scripts
  gain `--tenant`. The former P1/P2 (registry, pools) are absorbed into
  P0-1/P0-2.
  **Where P0 stands (the tenancy P0 arc, started 2026-12-19; working state in
  scratch `fred/tenancy_p0_state`).** Landed: P0-0 (the `/db`, `/db64`, legacy
  `/dropbox/*` and `/unplacehold` routes are deleted) and the tenant spine,
  dark (`lib/tenant.js`, `lib/tenantDb.js`, `req.tenant` and the ambient
  entered in `server.js` — `ref/AI_CONTEXT.md` §40): one IMPLICIT tenant built
  from the environment (id 1, slug `TENANT_SLUG`, default `4lsg`). Every
  database handle is now asked for by tenant (`lib/tenantDb.js`): `req.db`,
  the read-only and report pools, the page-host lookup and the per-tenant
  boot loop in `startup/init.js`; `server.js` holds no pool, and the 5xx /
  process / guest-code alerts go to one platform sink (`lib/platformDb.js` —
  the implicit tenant's pool until `yc_master`) with the tenant in their
  context. The config caches answer for a tenant (P0-4f): `lib/firmConfig.js`
  and `lib/publicHosts.js` keep their state per tenant and load it by an
  explicit tenant; `cfg()` and the host readers take the tenant from the
  ambient, and with none they answer only while the registry holds ONE tenant
  (`tenant.currentOrOnly`) — with two they throw `NO_TENANT`. The server
  process logs each such call site once (`[tenant] no ambient: <file>:<fn>`):
  that log, read in production before `yc_master`, is the list of sites to
  fix before a second tenant exists. The front door's three keys and its
  whole host judgement are PLATFORM reads (`firmConfig.platformCfg`,
  `publicHosts.forTenant(implicit)`; `cfg('front_door_*')` throws): until
  `yc_master` the gate knows the implicit tenant's hosts only, so another
  tenant's host is refused. `min_client_build` is a platform value read from
  the platform sink. `firmConfig`'s env fallback is the implicit
  tenant's only: another tenant with no row gets null (so no Cloud Task for
  it — its rows ride the cron — and the hook spool reads null), and the
  internal-key rotation falls back to the env key on the implicit tenant
  alone. Literal defaults (T8d-1): a value of 4LSG's own written as a
  fallback (`cfg(...) || '<literal>'` — the app URL, the firm's name, logo,
  phone, sender addresses, the email-domain default, AI credential 12) now
  answers the implicit tenant only, through `lib/tenantDefaults.js`
  (`implicitOnly` gives another tenant null, `implicitOrThrow` throws
  `TENANT_SETTING_MISSING`); a tenant with the value missing loses that value
  and nothing else, never gets 4LSG's. `tests/tenantDefaults.sweep.test.js`
  holds the inventory and fails on a new literal. "Missing" includes "not
  loaded yet": `cfg()` is a synchronous cache read, so the entry must prime
  `lib/firmConfig` for a tenant before serving it (`server.js` primes only
  `publicHosts` today; `lib/tickFanOut.js`'s per-tenant run does not await
  it) — owed before a second tenant is served. The 16 rows that were open in
  that sweep closed in T8d-3 (the tenant's own data → the tenant's own
  setting or nothing; `POST /api/alert/it`, feature requests and issue
  reports → the platform operator, `lib/operatorNotice.js`). Owed from it:
  two tenant-1 user ids the widened sweep found in
  `services/courtExecutor.js` (`COURT_EVENT_PROVIDER`, the Show Cause task's
  fallback assignee) — its two open rows; the reset link is the https origin
  of the tenant's `app_url`, but WHOSE host that is goes unchecked —
  requiring it to be a name the registry gives that tenant
  (`tenant.ownerOfHost`, today read by `lib/frontDoor.js` alone), at
  provisioning and wherever `app_url` is written, would keep a live token off
  any other origin; the per-tenant budget of operator notices is in
  memory per instance (N instances allow N times it); the function catalog still shows
  4LSG's addresses and user 6 as `validate_case_trustee`'s defaults to every
  tenant's editor. Left
  as product decisions, none blocking a demo tenant: a tenant with no public
  address gets bare short-link, dead-link and video pages (path-only
  canonical) and an e-sign request with a blank firm / attorney name (refuse
  instead?); `/t/<token>` says a plain "Log in"; the AI credential is a
  constant, not a setting, so another tenant has no AI (`no_auth`) until one
  exists; about fourteen client-facing pages carry 4LSG's identity in their
  markup and the sendingform pages are 4LSG-only (a frontend slice). The
  firm's time zone (T8d-2) is per tenant: every call site asks
  `lib/firmTime.js` per call and the nine SQL statements that spelled a US
  Eastern zone bind it; setting `firm_timezone` is registered (platform-edited,
  read-only in Config). Left from it: the `after_contact_update` trigger still
  spells `America/New_York` and logs as user 1 (a per-tenant trigger, with the
  provisioning template); a NEW job path that enters a tenant itself awaits
  `firmConfig.loadedWithin(t)` first, as the tick fan-out and the boot steps
  do (T8d-3), or a cold cache throws `FIRM_TZ_NOT_LOADED` for that tenant;
  a tenant (not the implicit one) whose settings cannot be read at boot has
  its custom-field reconcile SKIPPED on that instance and nothing runs it
  again there — the next field-definition change for that tenant, or the
  next instance to boot, reconciles (the read fails on the database the
  reconcile needs, and its alert path reads settings, so it waits; a re-run
  on the first good settings read is not built);
  before a tenant
  outside US Eastern — the ' ET' suffix in `services/emailAttachmentNotice.js`,
  `routes/functions.js` GET /date's fixed offset, the prose telling Casey and
  report authors the zone is "normally America/Detroit"
  (`lib/reportSchema/manifest.js`, `services/casey/tools/sql_read.js`),
  `streak_boards.tz`'s DEFAULT; the schema COMMENT on `log.log_date` still
  describes three spellings (a comment-only migration); real-engine twins that
  fail on a fresh schema on main and need their tables built
  (`intakeNameReview.mysql` — `mail_messages`; `sendGate`, `closedDays`,
  `caseyChats`, `commsSummarize`, `emailAttachments`); the petition-intake
  twin has no case for the no-file-date stamp; a platform key saved from another tenant's
  request would not invalidate the cache `platformCfg` reads. Readers that run
  with no ambient or the WRONG one, not fixed: the error-alert sweep cron →
  `sendAlertEmail` → `cfg('email_automations')`; the process guards'
  `critical` alert (email from-address and CTA link) runs in the THROWER's
  tenant; `taskService`'s two `setImmediate` notifiers when their caller had
  no ambient; the email adapters behind
  `emailService.sendEmail` were not traced. A response ended from a busboy or
  GCS stream callback (`routes/api.videos.js`) finishes with no ambient. Three
  catches turn a thrown error into "served" and must not meet `NO_TENANT`:
  `lib/frontDoor.js` `failed()` in off / accept, its `stateOf` (the last mode
  stands), and the page-host catch in `routes/pageLanding.js` (which now lets
  `NO_TENANT` through as a 500). Named locks are per database (P0-6):
  `lib/dbLock.js` builds every `GET_LOCK` name as `<base>:<DATABASE()>` in SQL,
  on the connection that takes it, at all six sites (the audit listed
  five; a seventh at T5, the dead `services/ringcentralService.js`, is
  deleted). Each site takes ONE name: the rollout's second,
  bare take is gone (every serving revision takes the suffixed name), so no
  lock name is shared between two tenants' databases. A `GET_LOCK` that
  throws is ambiguous — it may have been applied — so `dbLock.acquire` marks
  the error `dbLockMayBeHeld`, and booking, manage, and enrollment and the
  OAuth refresh on a connection they pinned, destroy that connection;
  `acquire` throws on any option but `alias`. Not acting on a thrown GET:
  `services/pipelineService.js` (a transaction connection),
  `routes/api.keyTasks.js` and `fieldDefReconciler` (they send the
  statement themselves), and enrollment / OAuth handed a single connection
  by their caller. A trap for later: the pool's retry classes
  `SELECT GET_LOCK` as a read (`lib/dbTransientRetry.js`), so a lock ever
  sent through the pool's `query` instead of a pinned connection could be
  re-run on another connection — no site does. The front-door operator
  scripts keep two server-wide bare names on purpose. The registry (`yc_master`) must refuse a schema name
  that is not lower-case ASCII, that holds a `:`, or that differs from
  another only by case: lock names fold case and the suffix is the schema
  name. Left as they are: `oauthService.inFlightRefreshes` is keyed by
  credential id alone (a cache-slice item); `routes/api.keyTasks.js` and
  `services/pipelineService.js` swallow a failed release and return the
  connection to the pool, where it may still hold its lock until the
  connection is recycled (booking, manage, enrollment, OAuth refresh and the
  reconciler destroy it); 136 of the 146 `*.mysql.test.js` twins are judged
  by `tests/helpers/twinUrl.js` at module scope, none of them can dial 3306
  or a URL without a port, and a twin that hands its database to a migration
  script's CLI hands it `vettedUrl(TWIN.config)`, never the environment value.
  A DB-free describe or test may run outside the gated suite in CI only under
  the sweep's `// twin: db-free` marker, with no vetted config, connection,
  environment or URL parsing in its block; a stub parses an http(s) URL with
  the helper's `httpUrl`. The other ten are named in
  `tests/twinUrl.sweep.test.js` EXEMPT as class `module`: each checks its own
  URL at module scope (a local `*_test` database, an absent port counted as
  3306 and refused), so none of them can dial 3306 either; moving them is
  tidiness, not safety. Tokens belong to a tenant (P0-7, bar
  `JWT_VERSION`): one shared `JWT_SECRET`, a `tn` claim stamped by every mint
  and checked at every verify, and the tenant inside the signed bytes of the
  upload ticket and the booking signature — all through `lib/tokenTenant.js`,
  the tenant taken from `req.tenant`, never the ambient. A token or MAC from
  before that carries no tenant and is accepted on the implicit tenant only;
  every one expires on its own (the longest, the trusted-device portal token,
  in 90 days), so that branch is dead code from late March 2027 — deleting it
  needs a shared test helper for minting first (94 test files sign by hand
  without the claim), and the same helper would let the jest-only allowance
  in `lib/tokenTenant.js` go. After a ROLLBACK past this change, upload
  tickets and booking signatures issued by the newer revision are refused by
  the older one for up to 3 h / 2 h; logins are not affected. Still open
  before a second tenant: `JWT_VERSION` is one value, so a forced logout hits
  every tenant; `routes/api.streak.js` gates its admin routes on one
  env password and `lib/credentialCrypto.js` encrypts every tenant's stored
  credentials with one env key; the loopback callers (MCP tools, Casey
  `api_get`, report posts on 127.0.0.1) send no tenant host, so a relayed
  token of another tenant would be refused; `tenant.implicit()` must stay
  4LSG under id 1 when the registry is read from `yc_master` — that id is
  inside live tokens. The auth path's caches answer for a tenant (the first
  half of P0-5): the machine-key cache and its `last_used_at` throttle in
  `lib/apiKeys.js`, the internal-key refresh throttle, the hook
  credential-header list and the id-keyed auth throttles are keyed by the
  request's tenant, and a handle's tenant is asked of ONE function
  (`tenantDb.tenantFor`: the tenant named, else the handle's, else the
  ambient, any two different → `TENANT_MISMATCH`, nothing known with two
  tenants → `NO_TENANT`). Session keys have no cache. Left for `yc_master`:
  with two tenants a hook receiver that cannot name its tenant answers 200
  and drops the event with one log line; the internal-key compare in
  `lib/auth.jwtOrApiKey.js` still reads its config by the ambient (it throws,
  so a 401, when there is none). The write-path data caches followed: the
  `update_db` / `insert_db` schema whitelist, `fieldDefService`'s definitions
  and columns (with a generation per tenant), `calendarTypeService`'s
  registry and options (fail-soft per tenant) and
  `documentSourceService`'s storage provider (one value per tenant; its
  sync `configured()` goes by the ambient — every one of its readers runs
  in a request, a tick or a boot step). A reader handed a handle that names
  no tenant goes by the ambient, and the no-ambient log names the reader's
  CALLER. Known limits for `yc_master`: a transaction connection is an
  anonymous handle, so a WRONG ambient there cannot be detected (no path
  hands one to these caches today; registering `conn → tenant` in
  `tenantDb` at all three transaction entry shapes, with a real-engine
  proof, would close it); four catches turn a `NO_TENANT` into a plausible
  empty answer — `getType` in `calendarWriteService`, `eventService` and
  `caseEventService`, and `customFieldsAppendix.toPromptContext`; the
  upload routes keep the ambient only because multer hands it on
  (`tests/tenantChain.test.js` pins that); timers and listeners of shared
  singletons (the PDF browser's idle timer, the code-runner children, pool
  listeners, the RingCentral limiter) run in the tenant that created them.
  The remaining module-scope state followed (P0-5 done bar the rows below):
  the caches of `brandService` and `hostRouteService`, Casey's notes, the
  document-sync inventory, the phone-ingest firm numbers, the free/busy
  cache, the OAuth in-flight refreshes, the alert gates, the two admin
  schema-ready flags, `fieldDefReconciler`'s coalescing slot (one per
  tenant; a follow-up runs under the tenant that queued it) and every
  id-keyed limiter (`rateLimiter.tenantKey`). `tests/tenantState.sweep.test.js`
  holds the inventory: a new module-scope collection in `lib/ routes/
  services/` fails it until it is classified. Still one value per process
  (its OPEN rows): `guestCode`'s alert sink (another tenant's sandbox alerts
  land in the implicit tenant's `system_alerts`), `badge-ask-route`'s
  `lastWav`, the 5xx `stormState`, and `_jsonOverlapsSupported`. The sweep does not see a non-empty constructor — the
  RingCentral `Bottleneck` is one SMS throttle for every tenant's account —
  nor a second declarator, nor a limiter built by another factory. An
  invalidate in `hostRouteService`, `brandService`, Casey's notes or the
  firm-number cache clears every tenant's: one tenant's write costs another
  a query, never a value. For `yc_master`: six `brandService.getCached`
  callers catch every error (booking, portal branding, the landing page,
  unsubscribe, form PDF, portal auth) and would turn a `NO_TENANT` into
  firm defaults; `hostRouteService.lookup` answers null with no tenant
  (both unreachable today — every path runs in a request or a fanned-out
  tick). Doorbells and ticks know their tenant (P0-8): a Cloud
  Task is named for its tenant and carries `x-yc-task-tenant`, the four task
  handlers refuse another tenant's task before they read a handle
  (`lib/doorbellTenant.js`), and `/process-jobs` and `/mailbox-ingest` run
  once per registry tenant when the tick arrives on the platform's host from
  the internal key or a machine key holding `tick.fanout`
  (`lib/tickFanOut.js`). Before a second tenant: the two Cloud Scheduler
  keys are re-scoped with the PAIR (`route:/process-jobs` + `tick.fanout`,
  `route:/mailbox-ingest` + `tick.fanout` — `ref/INFRA_GCP.md`), or only the
  implicit tenant runs and `tick_no_fanout` is raised every tick; the superuser database console can still
  write `tick.fanout` onto any tenant's key row by SQL (the mint and the
  scope edit refuse it off the implicit tenant, and `tickFanOut.mayFanOut`
  answers only on the implicit tenant's host); the scope edit
  (`PATCH /api/api-keys/:id`) reads the key's scopes and writes the new list
  in two statements, so a machine scope granted or removed between them by
  another writer is undone by the save (no lock or version check on the row;
  one superuser and one dialog today); the Scheduler posts to the `run.app` host,
  which the `yc_master` resolver must map to the implicit tenant or no tick
  fans out; `task_tenant_mismatch` and `tick_no_fanout` write an alert row
  per event with no storm cap (a misrouted queue is two writes per task).
  The fan-out is one awaited loop: past two tenants it needs one Cloud Task
  per tenant or a real deadline inside the job pass, and the mailbox tick's
  worst case at two tenants is 160 s against its 120 s cadence (the next
  tick then meets the ingest lock and skips). The process log is the
  platform's and holds every tenant's error text and, for a refused spooled
  hook event, its payload. For the
  async and `yc_master` slices (the alert items closed by T8d-3: a 5xx or a
  process fault met for another tenant reaches the platform sink as a code,
  its text goes to that tenant's own database, the storm cap is per tenant,
  and `guestCode` asks for the sink at each alert — AI_CONTEXT §40. Left from
  it: one last-resort page per tenant per 15 min has no cap across tenants;
  the page's body cannot say which tenant; `sendGate.check` still answers a
  `later` send "go" when a tenant's zone throws, for every caller but the
  alert digest): `tenantDb.tenantOf` is last-write-wins, so the pool
  factory must refuse to hand one handle to two tenants (today
  `startup/dbReport.js` exports the read-only pool itself when its account is
  unset); a read-only or report pool module that throws at require is an
  alerted boot step, not a failed boot (only the main pool fails fast).
  The registry itself is built and LIVE (T8a; on in production since
  2026-12-25, two tenants active since 2026-12-28): `lib/tenantRegistry.js`
  reads `yc_master` when env `MASTER_DATABASE` is set, which production
  does; unset, the registry is the one implicit tenant. Two things it
  fixes for the slices after it: the one-tenant answer of `lib/tenant.js`
  ends when the process has made a SECOND tenant object, in any status, and
  never returns — so the first second `tenants` row, `provisioning` included,
  turns `NO_TENANT` on at every no-ambient site within a minute on every
  instance (the no-ambient list must be empty, and its log proven to fire,
  before that row and not before activation); and a row the loader cannot
  accept sets that one tenant aside with an alert, while a fault in tenant 1's
  row or one no single tenant owns refuses the whole load — running instances
  keep the last good registry, a cold start exits. The pools are built (T8b, dark with the
  registry): `lib/dbPoolFactory.js` is the one place a pool is made, and a
  tenant other than the implicit one gets a lazy pool per role on its own
  schema, its own MySQL account per role, from `tenant_credentials` decrypted
  with env `MASTER_CREDENTIALS_KEY` (`lib/masterCredentials.js`); no
  credentials, no key or a row that will not decrypt is
  `TENANT_DB_UNAVAILABLE` for that tenant and role, never another tenant's
  pool or another role's account. A changed row retires the old pool: kept
  at least 30 s, ended when idle, cut at 120 s — so nothing may keep a
  non-implicit tenant's handle beyond one unit of work
  (`services/fieldDefReconciler.js`'s queued follow-up does;
  `services/closedHours.js` keys state by handle identity;
  `services/esign/zohoSignProvider.js`'s `this.db` is untraced). Open from
  its review: a changed row retires the working pool before the new row is
  known to decrypt, so whatever writes credentials must decrypt-verify (and
  should prove a login) before it commits; a wrong but well-formed key is
  found per tenant and role, not at boot (a key-check value in `yc_master`
  would make it one refusal); a busy holder stays on the old account up to
  120 s after a change; each instance may hold up to 16 connections per
  tenant (10 + 3 + 3), unmeasured against `max_connections`; stderr lines in
  `lib/firmConfig.js`, `lib/publicHosts.js`, `lib/tickFanOut.js` and
  `services/fieldDefReconciler.js` print an error's text for any tenant, and
  the request-path 5xx alert carries another tenant's error text to the
  platform sink once requests route to it; the table COMMENT of
  `tenant_credentials` still says nothing reads it. The resolver is built
  (T8c): `lib/tenant.js` `ownerOfHost` says whose a name is — a tenant's,
  held, or nobody's — and `lib/frontDoor.js` judges each request once
  (`tenantVerdict`), at the gate and again at the entry `server.js` mounts
  behind it. Tenant 1 is never resolved from registry rows (they only reserve
  its names); another tenant is entered only for a request that came through
  the front door, or for the process's own loopback call carrying this
  process's proof (`lib/loopbackTenant.js`); a name tenant 1 and another
  tenant both hold stays tenant 1's, with one alert; the entry waits, in one
  bound, for that tenant's host list (loaded and holding a row) and settings,
  and answers 503 past it — never tenant 1; entered by name, only for a name
  that is an active row of that tenant's own list (T8d-3), else the 421.
  An instance sees a row newly added to a tenant's `hosts` table only when
  its copy of that list turns over (60 s), so a new name whose registry row
  is already active can answer 421 on that instance for up to a minute.
  Refusals are the unknown-host
  421; in `enforce` a direct caller gets the 403 first; in `accept`, once a
  second tenant exists, a request that claims the door with a secret that
  does not verify is a 503. Mode `off` serves no other tenant by name, and a
  Cloud Run domain mapping for a tenant's name does not serve it. Open from
  its review, all before a second tenant: a tenant's app row is load-bearing
  for Cloud Tasks delivery since T8d-3 — a task goes to the tenant's `app_url`
  through the door, so that host must be an active `app` row of the tenant's
  own `hosts` list or every task is answered 421, and nothing alerts when it
  is not; one request per instance can pass the entry's own-list check on a
  stale copy of the list and reach `pageLanding` after the refresh (the staff
  login page on a name just removed) — fix shape: carry the judged role on
  the request and have `pageLanding` refuse a mismatch; a name both hold is served as the
  other tenant on an instance whose tenant-1 list load FAILED (closed at the
  write paths, not in the entry, which would otherwise take every tenant down
  with tenant 1's list: `scripts/frontDoor.js` — the only writer of a `hosts`
  row — writes the name's `tenant_hosts` row in the same transaction and
  refuses a name another tenant holds, `ref/FRONT_DOOR_RUNBOOK.md` "The tenant
  registry"; provisioning must refuse, the other way, a name in tenant 1's
  `hosts` table or its `app_url`; a `hosts` status changed by hand in the SU
  db console reaches no registry row, and `check` only reports it);
  whether a STANDARD `custom_code` child on Cloud Run can read the parent's
  environment or memory through `/proc` — if it can, every tenant's database
  credentials are within reach of anyone who may write a standard step, so
  it is decided before another tenant is given `automations.manage`; a
  proven self-call cannot enter a suspended tenant, so an in-flight Casey or
  MCP turn of a tenant suspended that minute fails with a 421;
  `/api/healthz` is not yet reachable for a tenant with NO database (the
  request ends in the entry before the route); the booking and manage
  endpoints answer 500 for a tenant with no time zone (the pages show their
  dead-link state; an "unavailable" answer of its own is not built); the
  booking and manage pages make their zone words by dropping Standard /
  Daylight / Summer from the zone's long name, so a zone whose name has none
  of them shortens oddly ("Greenwich Mean" beside a time on the manage
  page) — no US zone is affected; the
  panes that do not load `scripts.js` (comms, CTA manager, communicate,
  video manager, the contact form) each carry their own null-read of the
  firm zone instead of the shared `firmZone()`; a tenant's 5xx
  alerts go to the platform sink. `POST /api/readonly/no-ambient-probe` is
  the positive control for the no-ambient log. Left: the registry account
  `yc_registry`, which Fred creates. Decided along the way: `yc_master`
  comes LAST of P0 — until it is switched on the registry is that one
  implicit tenant; the `yc_master` registry is loaded in the process ahead
  of requests (the `lib/publicHosts.js` pattern), never read per request; the ambient may be lost by a reader of the request stream and can
  be WRONG in a callback of something created during another request, so
  caches are keyed and loaded by an explicit tenant; token tenancy is one
  shared `JWT_SECRET` plus a tenant claim (open decision 10, Fred 2026-12-19);
  the Scheduler ticks loop over tenants inside the request (open decision 7,
  Fred 2026-12-19 — one Cloud Task per tenant when the count outgrows one
  request); `CLOUD_TASKS_TARGET_URL` is not set on the service (open decision
  8, read 2026-12-19), so a task dispatches to its own tenant's `app_url` —
  and must stay unset: set, every task reaches one host and every other
  tenant's is refused there.
- **The operator's two process switches are the wired firm's rows.**
  `custom_code_child_process` and `hook_async_ack` are read from the WIRED
  tenant's `app_settings` (`firmConfig.platformCfg()`), because that is where
  the Platform settings section lives. So a superuser of the wired firm can
  set `custom_code_child_process` = `'0'`, and that firm's
  `automations.manage` holders then run standard code steps in-process, where
  a `vm` escape reaches `process.env`: the master credentials key and the
  loopback nonce, which is every tenant. The wired firm's superusers are
  trusted as the operator until the Platform settings section moves to the
  platform tenant; that move is the fix, and the read is the one line in
  `platformCfg()`.
- **Per-tenant settings the operator may have to own (tenancy H1 inventory,
  2026-12-30) — an open question, nothing built.** Each of these is read from
  the calling tenant's own `app_settings` row, and a tenant superuser can
  write any row of its own (`edit: 'console'` keeps staff out, not the SU
  console). The effect stays inside the tenant, so none is the breach
  `custom_code_child_process` was; the question for each is who decides,
  the operator or the firm. Feature gates: `mcp_oauth_enabled`,
  `mcp_oauth_redirect_uris`, `mcp_oauth_client_hosts`, `mcp_snippets_enabled`,
  `mcp_write_enabled`, `mcp_drafts_enabled`, `casey_snippet_review`,
  `marketing_send_enabled`. Spend and sending limits, where the bill or the
  sender reputation may be the operator's: `assistant_ai_monthly_cap_cents`,
  `casey_v2_model`, `casey_v2_models`, `casey_web_lookup`,
  `casey_web_lookup_model`, `mail_send_daily_budget`. A key ruled the
  operator's is read through the registry or `firmConfig.platformCfg`, never
  the tenant's row — as the two process switches are
  (`tests/operatorSwitches.tenants.test.js`).
- **Provisioning a tenant (T8e) — what is not built, and what is owed before
  the first real provision.** Built: `scripts/tenants.js` and
  `services/platform/provisionTenant.js`, run by hand (`ref/TENANCY_RUNBOOK.md`).
  Landing it creates no tenant; the ledger table
  (`scripts/ycMasterProvisioningLedger.js --apply`) is Fred's and needed
  only before the first provision. Owed BEFORE a first real provision:
  a write freeze that covers a tenant — `ref/INFRA_GCP.md` §9 swaps env
  `user`/`password`, which is tenant 1's pool only, so a tenant's pool keeps
  its write account through a freeze, and a tenant's read-only account
  cannot stand in for it (it is not granted `user_secrets`, which login
  reads); a way to run `scripts/roGrantsProvision.js` over EVERY tenant when
  a table joins `lib/sqlGuard.js` `SECRET_TABLES` (today it is one run per
  tenant with the tenant's names in the environment, runbook P5; until it
  has run for a tenant the service reports `RO_GRANTS_OVER` for it and
  grants it no new table); the GRANT OPTION a tenant's app account holds on
  its own schema (it must, for `lib/roGrants.js` to grant a later table; it
  can therefore grant or revoke any right on that schema to any existing
  account. A grant handed to another tenant's read-only account on THIS
  schema is alerted there, `ro_grants_imposed`, and that tenant's upkeep
  goes on — with one exception that stops it, `RO_GRANTS_OVER`: a grant on
  the whole of a schema whose name, read as a pattern, covers the other
  tenant's schema name, `_` standing for any byte);
  a naming rule at provisioning that closes that exception — refuse a
  database name that pattern-covers, or is covered by, a name another
  tenant holds (not built: `provisionTenant.js` checks equality only; two
  names collide only when they have the same length and differ at a `_`);
  the runbook prerequisite still owed — the printed `CREATE USER` run in
  the `mysql` command-line client only (never the SU console, which
  records statements; the rehearsal on a clone was declined for the `demo`
  tenant, Fred 2026-12-25, and is still asked before a firm's);
  a way to prove the
  operator's `MASTER_CREDENTIALS_KEY` is the service's before `activate`
  (today a wrong key stores rows the service cannot decrypt and shows only
  after activation, as `tenant_db_bad_credentials` — runbook stage P6b; the
  fix is a check that asks the running service to decrypt one stored row);
  the reverse direction of the host overlap — the Hosts page refusing a
  name another tenant's `tenant_hosts` row holds (HOSTS_MAN's slice
  hosts-s8; provisioning already refuses a name tenant 1 holds in its
  `hosts` table or as its `app_url` host, at every write). Not built: the
  first admin's invitation (needs a platform sender); an
  `abandon` verb (hand SQL in the runbook).
  `tenantDb.docBucketFor(db, what)` — the accessor to a tenant's document
  bucket — has its one caller, the Google document provider
  (`services/gcsDocumentProvider.js`, not registered: no firm runs on it),
  and the `storage_gcs_bucket` setting is gone. The wired tenant's `DOC_BUCKET` is
  set on the service, so the load-time rule that keeps a row from naming
  the wired tenant's bucket (`doc_bucket_is_implicit`) has the name to compare
  with. That rule sees only the SERVICE's environment: the four verbs that
  give a row a bucket name refuse one equal to an env bucket name of their
  own shell, and in a shell without one of the three they
  cannot compare and print a reminder to confirm by hand (runbook P8).
  The registry's other CHECK patterns (slug, database name, host
  name) end on `$`, which the engine also matches before a line end that
  closes the text — every writer validates in JavaScript first, so nothing
  reaches them, but the CHECKs alone do not refuse `name\n`; `doc_bucket`'s
  ends on `\z`. Undecided:
  `MAX_USER_CONNECTIONS` on the three printed accounts (the number per
  role). Known and left: the `registry` step inserts the `tenants` row
  before the `database` step creates the schema, so a run that stops
  between them leaves a `provisioning` row with no schema — not live,
  finished by running it again, and the id stays used either way; the
  other order would create a schema nobody has reserved.
- **Isolation completion — prerequisite for any usable tenant 2.** Per-tenant
  integration credentials (the audit's ~27 CRITICAL flush items: Dropbox
  credential 8 + 4 folder paths, Google credential 11 + `'primary'` calendars
  + user ids 1/5, pinned proxy credentials, `@4lsg.com` from-fallbacks,
  `api.sending.js` client-comms hardcodes, and the firm assumptions INSIDE
  trigger bodies — `after_contact_update` hardcodes
  `CONVERT_TZ(NOW(),'UTC','America/New_York')` and `log_by = 1`),
  GCS/storage scoping, legacy-route
  retirement (`trap()`-tracked), per-tenant MySQL + RO users, and a
  **two-tenant staging fixture with deliberately colliding user/contact/case
  ids + a cross-tenant isolation test suite** (mismatched hosts, keys, tokens
  — not just happy path).
- **Demo tenant** (synthetic data; external side effects disabled or
  sandboxed) → **tenant-only restore drill** (Cloud SQL PITR restores an
  instance, not a schema — write and exercise the restore-aside → extract →
  import procedure, files included) → **LB front door** → first external firm.
- **Left by tenancy T8d-4 (blank-tenant defaults, 2026-12-29).** (1) The
  marketing footer's statutory wording and the attorney-name refusal are
  still code, behind the implicit-tenant rule: the cleaner end is 4LSG's own
  `marketing_debt_relief_statement` row holding its text and a per-tenant
  "this sender is a law firm" setting deciding the two lines — a data change
  on the firm's schema, Fred's to order. (2) `create_appointment`'s catalog
  entry (`__meta`: `default: 1`, "Defaults to 1") is shown to every tenant
  and is true only for the implicit one; a neutral text changes the firm's
  editor too. (3) `services/courtExecutor.js` still passes `appt_with: 1`
  for a 341 meeting, beside its two `A-open` user pins — closed with the
  court module's per-tenant switch. (4) Not in the starter rows, because a
  firm would argue each: `fe-case_types` (without it the pages offer a
  built-in list and a booking page cannot create a case), a matter pipeline
  per case type (a case leaves intake only onto a `role = 'case'` template
  whose `case_type` matches), `contact_role_types` /
  `contact_relation_types` (attaching a role or linking two contacts is
  refused while they are empty), reminder sequences (`pre_appt`, `no_show` —
  with none an appointment is made and nobody is reminded), and a first
  user with `does_appts = 1`. A starter PACK a tenant picks at set-up is the
  place for them. (5) The registry's `default` of the five
  `dropbox_unsorted_*` keys is the implicit tenant's path; nothing serves it
  to a page today — if a settings editor ever shows it as a hint, it must
  ask `storageDefault`.
- **Left by tenancy T8d-5 (the advertisement label can be left out).** (a)
  `public/caseconfig/brands.html`'s hint for a brand on "the firm's" reads
  "The firm's: <label>" from `marketing_ad_label` alone, also when the firm
  has `marketing_ad_label_off` = `'1'` and nothing is sent: the page would
  have to read that key too. (b) A marketing body that names
  `{{firm.ad_label}}` while the label is left out fails as unresolved, like
  a brand's "none", without saying why (`renderMarketing`'s two
  "Unresolved placeholders" details).
- **Platform tenant: the duties (after tenancy R0).** R0 (2026-12-29) made
  the environment-wired tenant's id configurable (env `IMPLICIT_TENANT_ID`),
  made "the platform tenant" (id 1, slug `platform`) a notion of its own and
  built `scripts/ycMasterRenumber.js`. The cutover ran on 2026-12-29: the
  firm is tenant 3 and the wired tenant, tenant 1 is `platform`
  (`ref/TENANCY_RUNBOOK.md` "Renumbering a tenant / the platform tenant").
  The duties move one slice at a time:
  - **R1 — the console: the platform tenant's.** `routes/admin.platform.js`
    `platformOnly` and `/api/firm-data` `platform` ask
    `tenant.isPlatform(req.tenant)`; the launcher's `platform` gate offers the
    Tenants page there only. Left from it: a firm Admin layout that was
    given the tile while the page was the firm's still names it (drawn for
    nobody; not checked on the firm's stored layout); no other superuser tool is
    platform-only yet. System Alerts shows the operator's alerts on the
    sink's tenant (R2). The Support Inbox shows each tenant its OWN reports:
    R3 moves the mail of a notice to the platform tenant, not the stored
    report (R3, below). The
    Database Console runs as the account of the tenant it is opened on: for
    the wired tenant that is the service's own login, and what that login
    may read outside its schema is a question of its grants that R1 did not
    check (`SHOW GRANTS` as root). Still the wired tenant's, each its own
    slice, none started:
  - **R2 — the alert sink.** Where the operator's alerts are written and
    mailed from, the last-resort slot and the operator's address
    (`lib/alerting.js`, `lib/alertLastResort.js`, `lib/platformDb.js`). In
    three steps:
    - **R2a — one owner (in the code).** `lib/platformDb.js` `sinkOwner()`
      answers whose database the sink is, and every site asks it: the handle
      (`platformDb()`, `owns`), whether a tenant's own fault carries its text
      there (`about`, `raise`, `isSinkOwner` in `lib/tickFanOut.js` and
      `startup/init.js`), and whose sweep and criticals are the operator's
      (`lib/alerting.js`: the last-resort slot, the drift watch). Its answer
      is the wired tenant, so nothing behaves differently. What is NOT the
      sink asks for the wired tenant's pool by its own name (`wiredDb()`:
      the boot's fail-fast call, the health probe, `min_client_build`,
      operator notices), and the schema drift watch takes its reference
      schema (always the wired tenant's) and its sink (alerts, state row,
      switch) as two handles. `tests/alertSinkOwner.sweep.test.js` lists
      every remaining `implicit()` with its reason.
    - **R2b — data on tenant 1**, so that it can send mail and be read:
      `alert_recipients`, a sender (`alert_from_email` or
      `email_automations`) and the mail credential behind it,
      `alert_critical_sms_to` and a line if texts are wanted, `app_url` (the
      digest's links and buttons), an active superuser (the digest's
      Acknowledge / Resolve buttons are minted as one), the Error Alert Sweep
      job running on tenant 1 (it rides the tick fan-out), and
      `firm_timezone`: an owner whose zone is not known has its own digest
      HELD (`tests/alertSinkOwner.alerting.test.js` pins it).
    - **R2c — the flip: built, and the switch set in production (2026-12-30).** `sinkOwner()` answers
      the platform tenant while env `ALERT_SINK` is exactly `platform` and
      that tenant can be written to (known to the registry, `active`, its
      pool handed out), and the wired tenant in every other case. That
      fallback is permanent, not a migration aid: the platform tenant's
      database login is itself a row of the registry, so a registry that
      cannot be read — the very fault the sink must report — leaves no
      platform handle. It is decided inside `sinkOwner()`, so `platformDb()`,
      `owns()`, `about()` and `isSinkOwner()` agree with one another at every
      moment, and `guestCode.setAlertDb(platformDb())` in `startup/init.js`
      keeps a resolver whichever tenant answered at boot. A fallback in use
      is one `alert_sink_fallback` row a day on the wired store (warning,
      then error). The wired tenant's sweep watches the platform tenant's
      sweep heartbeat (`alert_sink_stale` on the wired store). A drift watch
      that could not run raises `schema_drift_not_run` on the sink: a
      warning, and an error only when no check has finished for more than a
      day past the day it was due (the watch's own state row says when one
      last did), so a failure that a good run follows is never an error. The
      drift watch's state row and switch are the sink's rows and are not
      copied: the new store starts empty and its first findings are
      warnings; each store is checked at most once a day however often the
      owner changes. The operator's steps, what to watch and the way back:
      `ref/TENANCY_RUNBOOK.md`, "Moving the operator's alerts to the
      platform tenant". No migration, no settings key.
      The env is set on the service: `ALERT_SINK` is `platform` in
      production since 2026-12-30, after the readiness gate read GO for the
      platform tenant that day (R2b; 8 of 8). Nothing of the flip remains.
      RULED (Fred, 2026-12-30): the firm is now "another tenant" — its
      5xx, failed tick pass and failed boot step reach the operator as a
      coded row, the text of a 5xx or a tick failure goes to the firm's own
      System Alerts, and the text of a failed boot step and of a process
      guard's fault is in the process log alone. Accepted, and with it two
      things to build. (1) BUILT (tenancy E1): a tenant's superuser SENDS
      one alert row of their own to the operator, text included, by their
      own act — **Send to operator** on the open row of System Alerts,
      `POST /admin/system-alerts/:id/send-to-operator`, an operator notice
      of kind `alert_report` (`lib/operatorNotice.js`), once per alert
      (`system_alerts.sent_to_operator_at` / `_by`, added by
      `scripts/systemAlertsSentToOperatorMigrate.js`). Manual:
      `manual/08-Admin-Tools/04-system-alerts.md`. (2) BUILT (tenancy E2): a
      per-tenant switch that sends every error's text to the operator
      without asking. The switch is the tenant's to set, since it is the
      tenant's text that leaves its store: the firm setting
      `alert_auto_send_to_operator` (Firm settings, routing; off unless
      exactly `1`, no row = off; a sealed code run may not change it, as
      every `alert_` setting). WHO MAY SET IT (Fred's ruling of
      2026-12-31: pressable, by a superuser): a superuser only, on the
      Firm page — the registry's `edit: 'su'`, so the settings route
      (PUT and restore) writes it only for a superuser's own sign-in
      with step-up elevation and refuses every other writer (a
      `firm.settings` holder, `it`, an API key, the internal credential,
      an AI user, View-as) with one sentence and no statement on
      `app_settings` (the refusal itself is an `admin_audit_log` row);
      automation may
      not write it and a Casey card naming it is refused at proposal and
      at claim. Through the route the value is exactly `0` or `1` (the
      db console stores whatever is typed; the sweep reads on only for
      a trimmed `1`). Each change writes an
      `app_settings_versions` row and an `admin_audit_log` row. The Firm
      page draws a switch for a superuser (saved at once; ON asks first)
      and a read-only value for everyone else. The SU db console still
      writes it for a superuser and leaves no version row. Open: a
      restore of a version whose old value was "no row" answers 400
      (blank is not `0` or `1`), and the page offers no Restore for it.
      Open too: the platform operator's own seeded user in a provisioned
      tenant (`services/platform/provisionTenant.js`: users row 1,
      username `operator`, role su, enabled by `tenants.js
      operator-login`) is a superuser to this gate, so the operator
      could give the firm's consent itself. Nothing marks that row but
      its id and its username — `user_type` is 1, there is no column
      and no token claim, and the wired tenant's own user 1 is a real
      person — so refusing it needs a marker first (a `users` column or
      a user kind, set by the seed).
      The two columns' schema comments describe both sends once
      `scripts/systemAlertsSentToOperatorComments.js` has run on a
      schema (comment-only, `ALGORITHM=INSTANT`; record in
      `ref/migrations/2026-12-31_system_alerts_sent_to_operator_comments.sql`);
      after it, the first migration's own CHECK reads NO-GO there
      ("comment differs from the migration file"), which is expected.
      While it is on, the firm's sweep
      (`lib/alerting.js` `_autoSendToOperator`, the last step of
      `runErrorSweep`, whatever the firm's own digest did) mails ONE
      operator notice of kind `alert_auto` per sweep. WHAT IT SENDS: the
      firm's `error` and `critical` alerts that were never sent to the
      operator and are at most 24 hours old, oldest first, 20 at most —
      per alert its fact lines, title, message (first 4,000 characters)
      and context (first 2,000), the whole text at most 120 KB — and it
      then stamps exactly the alerts whose text was in the notice,
      `sent_to_operator_at` with `sent_to_operator_by` NULL, which the
      page shows as "Sent to operator automatically". WHAT IT NEVER SENDS:
      a warning or an info row; an alert older than a day (switching it on
      sends no history); an alert a superuser already sent; anything while
      the platform tenant cannot be had (`platformOnly`, as (1)); anything
      from the operator's own tenant; a row in the operator's
      `system_alerts` (it is mail, the sink keeps codes only). A failure
      sends nothing, stamps nothing, fails no sweep and raises no alert:
      one log line and a code in the sweep's answer. The rows are proved
      writable BEFORE the mail (an UPDATE of the same shape over the same
      ids that changes nothing): a database that refuses writes or a row
      locked past the lock wait sends nothing. The read, the mail and the
      stamp run under the named lock `alert_auto_send:<schema>`, and a
      superuser's own send (1) takes the same lock without waiting, so
      one alert is not mailed by both; while either is in flight a hand
      send from that firm answers its 409 "being sent at this moment".
      The shared send lock is held across the operator's mail call, so
      a provider that hangs holds it: every hand send of that firm
      answers 409 and every sweep is `busy` meanwhile. How long depends
      on the operator's mail adapter (`services/adapters/email/`): smtp
      is bounded (20 s connect, 15 s greeting, 120 s idle); gmail awaits
      a `fetch` with no time limit of its own, so only Node's defaults
      end it (about 5 minutes without response headers); pabbly does
      not await its request, so it cannot hold the lock at all. A time
      limit on the gmail send is the cleanup. On a firm whose `system_alerts`
      holds very few rows MySQL reads the whole primary key for the
      check and the stamp and locks every row it reads, so a long-held
      lock on ANY alert row there fails that sweep's notice (nothing
      sent; the next sweep tries again).
      No migration. Left open by (2): a stamp that fails AFTER a probe
      that passed leaves the rows unsent on record, and every sweep mails
      them again while they are inside the 24 hours — about 96 times at
      four sweeps an hour, which never reaches the 30-an-hour budget
      (said in the log as an error each time, shown nowhere); a critical
      alert waits for the operator's open hours like
      any other (`purpose: later`); the two columns' schema COMMENTs still
      describe a person's send only (a comment-only migration). Left open by (1): the page is
      not told who the operator is, so the operator's own superuser sees
      the button until the first press is refused; a notice the
      operator's mail service HELD is stamped as sent when it was stored,
      not when it went out; a send whose stamp could not be written
      (`recorded:false`) is remembered by the open page only, so after a
      reload the button is back for an alert that was mailed. Two stricter
      defaults in (1) are the arc manager's, 2026-12-31, and wait for
      Fred's word: the notice is never delivered by the wired-tenant
      fallback (`platformOnly`; 502 while the platform tenant cannot be
      had), and a sealed code run is asked before the route — a fourth
      asked exception beside the three of Fred's 2026-12-27 ruling
      (`lib/codeRunRules.js`, `ref/MCP_OAUTH_DESIGN.md` §13.4).
      Also ruled: the two alerts about the sink itself staying in the firm's
      digest is fine while its recipients are the operator.
      Known limits, each a later slice if wanted:
      - The fallback sees a handle that cannot be HAD. A platform database
        that is handed out and does not answer keeps the sink (its alerts
        fail to write and are in the process log alone). The watchdog says
        so at the wired tenant's next sweep, 15 minutes later at most: a
        heartbeat that cannot be READ is a warning at once, and an error at
        the sweep after. Only a store that still answers while its sweep
        has stopped waits for the heartbeat to be 45 minutes old.
      - On a store where the drift watch was switched off, or was the only
        tenant's, for more than two days, its first failure after that is an
        error at once: the state row says no check has finished, and does
        not say why.
      - The two alerts about the sink itself (`alert_sink_fallback`,
        `alert_sink_stale`) are mailed by the FIRM's digest to the firm's
        `alert_recipients`: there is no third store. They stop reaching the
        operator the day those recipients are not the operator's.
      - "How long has the fallback lasted" is kept per process: an instance
        that lives under 15 minutes raises the warning and never the error.
      - A watchdog on the platform tenant's sweep for the WIRED tenant's is
        not built (the firm's own stale banner is what shows that).
      - After the flip the firm's `schema_drift_watch_state` row goes
        stale; flipping back after weeks reports a tenant still behind as an
        error at once, with the old day.
    For R2b: what the platform tenant needs before it can mail an alert, the script
    that seeds its sweep job (`scripts/tenantAlertSweepSeed.js`) and the
    read-only gate (`scripts/tenantAlertReadiness.js`, GO = it can deliver)
    are in `ref/TENANCY_RUNBOOK.md` "Alert mail on the platform tenant";
    the sink does not move before that gate says GO. Open beside it:
    - Provisioning writes no `scheduled_jobs` row, so a new tenant has no
      alert sweep until the seed script is run on it by hand. It belongs in
      the provisioning seed; not done because a row written before
      activation is overdue by then (next item), and the provisioning twin's
      expectations change with it.
    - `rescheduleRecurring` (`routes/process_jobs.js`) counts from the time a
      job was due: a recurring job of a tenant that was not active for days
      is run once per job pass until it has caught up — for a suspended
      tenant, every recurring job it has.
    - A new tenant has none of the firm's other scheduled jobs either (the
      CTA expiry sweep, trigger-execution retention, the OAuth credential
      refresh, the calendar and stage-age emitters, the task and event
      digests, the firm-block generator, the AI-connection sweep, the
      follow-up, bounce and tracking-domain checks, the comms sweeps, the
      document sync). The firm's rows were made by hand or by dated
      migrations; no list of "the jobs a tenant starts with" exists.
    - Readiness counts a plain SMTP sender only; a tenant whose alert sender
      is a Google or Pabbly sender reads NO-GO.
    - `routes/alert-test.js` serves a legacy mock feed under a name that
      reads as an alert test.
  - **R3 — operator notices: the platform tenant's, behind a switch.** BUILT,
    and the switch set in production (2026-12-31). `lib/operatorNotice.js` `noticeOwner()` is the one
    answer to "who is the operator, for a notice", and `asOperator()` asks it
    at each notice: the wired tenant unless env `OPERATOR_NOTICES` is exactly
    `platform` and the platform tenant can be had (`lib/platformDb.js`
    `platformNow()` — the sink's own test — and its settings read once);
    otherwise the wired tenant sends that notice, with one log line per
    change and an `operator_notice_fallback` alert a day through the sink. A
    switch of its own, apart from `ALERT_SINK`, because a critical alert
    texts. With it unset the wired tenant is the operator, as before R3.
    What the flip needs (`ref/TENANCY_RUNBOOK.md`, "Moving the operator's
    notices to the platform tenant"): on the platform tenant an `email_it`
    row, an `email_automations` sender that can send (and `alert_from_email`
    if it is another address), `firm_timezone`, and a
    phone line of its own with `alert_critical_sms_to` and `sms_staff_from`:
    `scripts/tenantNoticeReadiness.js` says NO-GO without it, because a
    critical alert would be mailed and no longer texted.
    RULED (Fred): with the platform tenant as operator the firm is another
    tenant — its notices are named, counted against the 30-an-hour budget,
    and `POST /api/alert/it` answers it with fixed sentences. That budget
    is one per tenant and kind in each instance (`lib/operatorNotice.js`
    `BUDGET`), so ALL the firm's session keys and the connected AI app's
    alert tool then share 30 `alert` notices an hour, on top of each root
    key's own 10 an hour.
    Known limits, each a later slice if wanted:
    - R3 moves the mail and the texts, not the store: an issue report or a
      feature request is still a row of the tenant it was filed in, read in
      THAT tenant's Support Inbox / request list. One inbox for the operator
      across tenants is not built.
    - A notice that waits (the operator is closed) is a `held_message` job
      in the operator's `scheduled_jobs`, so after the flip it is released by
      the PLATFORM tenant's job pass and on the platform tenant's hours.
    - The readiness script counts a plain SMTP sender only (as R2b's does),
      and cannot know that the phone provider's login works.
    - "Its settings have been read" is asked of this process's cache: a
      platform tenant whose first settings read fails keeps the notices on
      the firm until it succeeds. The fallback's clock is looked at only
      when a notice is sent: the alert is raised by the first notice sent
      two minutes or more after the fallback began, and never if none
      follows; and two separate faults with no notice between them count as
      one fallback, measured from the first.
    - "How long has the fallback lasted" is kept per process, as the sink's.
    - `services/itAlert.js` and `routes/api.alertIt.js` still hold two copies
      of the alert's steps (above); both ask `asOperator()`.
  - **R4 — the Scheduler tick.** Which host's tick fans out, the fan-out key
    and where it may be granted (`lib/tickFanOut.js`, `lib/apiKeys.js`
    `machineKeyScopes`).
  - **R5 — the front door.** The fallback tenant for a name nobody claims
    and the `run.app` address (`lib/frontDoor.js`).
  Also open from R0: token kinds `JWT_VERSION` does not end (the runbook
  lists them); no tool removes a tenant (the way back after a platform tenant
  exists is by hand).
- **A port for the main, tenant-app and registry pool roles.** They pass no
  port (`lib/dbTarget.js` — mysql2's default, 3306), so a non-default port
  cannot be named by env; the isolation suite replaces `dbTarget` in its child
  process for that reason (`tests/helpers/isolationServer.js`).
- **`prove` for a tenant other than the first: a real direct path.**
  `scripts/frontDoor.js prove --host <a tenant's app host>` is run with that
  tenant's schema in the environment, so the script's "app" is the tenant's
  own `app_url`: the keyless Cloudflare gate is skipped (`own`) and every
  comparison with the direct path compares the Worker with itself
  (`ref/FRONT_DOOR_RUNBOOK.md` step 8 lists what still holds). Not built:
  for a non-implicit tenant the direct path is the platform's service URL or
  tenant 1's `app_url`, and the gate is not skipped.

### Prerequisite arcs (finish before tenancy implementation starts)

Custom-fields pilot (supplies the per-tenant schema manifest, invariant 7),
settings/config split (done 2026-10: `lib/settingsRegistry.js` enumerates
every app_settings key the code reads with its kind — the classification
provisioning seeds from; see "Settings vs Config" above), access-control arc
(roles/membership = the auth half of invariant 1-2; scoped keys = webhook/RO
tenant binding). Infra intent, **gated on funding approval**: Cloud Run
`min_instances=1`. The Cloud SQL migration is done (2026-10-13,
`ref/archive/DB_MIGRATION_2026-10.md`), so the pool connection budget
(per-pool limit × max resident pools per instance × max instances) can now be
sized against the instance's real `max_connections` (4030); LRU machinery
deferred until the budget shows it's needed.

### Open decisions (audit §3; answer before the affected slice)

1. **RESOLVED 2026-10-05** (SHOW TRIGGERS pasted): 13 triggers definer
   `sgkmtgfarbwxw@localhost` (SiteGround primary user, still extant or writes
   would fail), 2 definer `uai6bp5cbi4ij@<address withheld>` (`contact_name_*`,
   2026-09-08); per-trigger saved sql_mode is heterogeneous (3 variants) —
   harmless, but provisioning stamps the session mode at creation. Ruling:
   strip DEFINER on every dump/import; the migration account becomes definer
   everywhere and is permanent. **Applied 2026-10-13 by the Cloud SQL move:**
   `scripts/dbmigrate/dump.sh` strips DEFINER and all 15 triggers are now owned
   by the app's account (the definers above no longer exist anywhere). Still
   patch `lib/schemaDump.js` to record DEFINER + per-trigger sql_mode.
2. **RESOLVED 2026-10-12** — stored routines (§3-2): one unused function
   existed on the old server and was dropped before the Cloud SQL move; there
   are none now, and no events (`scripts/dbmigrate/parity.js` compares the
   count; `dump.sh` does not carry routines). 3. Shared MySQL server vs
   instance-per-tenant (§3-3; decides GET_LOCK + JSON_OVERLAPS-probe
   severity). 4. **RESOLVED 2026-10-13** — sql_mode provenance (§3-4): an
   explicit Cloud SQL database flag, per instance (`ref/INFRA_GCP.md` §7).
5. **RESOLVED 2026-10-05** (registrar records): no proxy in front of either
   host — both are direct Cloud Run domain mappings; Host arrives via Google's
   front end. `x-original-host` applies only to any Worker-fronted landing
   domains and is trusted only per invariant 1. 6. Grants model + per-tenant
   RO users (§3-6). 7. Cron fan-out: per-tenant Cloud Scheduler jobs (lean, at
   low N) vs platform fan-out endpoint (§3-7). 8. Is `CLOUD_TASKS_TARGET_URL`
   set? (§3-8 — if set, it pins dispatch to one host). 9. Queue topology:
   lean single `yc-jobs` queue + tenant-prefixed names at low N (§3-9).
10. `JWT_SECRET`: lean shared-secret + tenant claim (simpler rotation,
    upgradeable to per-tenant later); same ruling pass for
    `CREDENTIALS_ENCRYPTION_KEY` (§3-10). 11. Live Cloud Run env inventory
    (§3-11). 12. **RESOLVED 2026-10-15**: not built as a landing page — it
    was the concept that motivated SU landing pages. Storage
    (`app_settings.clio_login_code`) and authed `GET /clio-code` exist. Firm
    custom actions are SU-authored tool pages placed as firm launcher items
    (ui-customization arc, S3.3): Get Clio Code is the tool `clio-code`
    (reference copy `ref/tools/clio-code.html`) on the token-free tool shell
    API (`window.ycTool`; `manual/08-Admin-Tools/11-tool-actions.md`). The
    declarative launcher **action** kind was dropped (2026-10-15): config
    cannot cover the permutations firms ask for. The shell's own Get Clio
    Code tile and `showClioCode()` retired once the tool was installed
    (ui-custom S3.3b, 2026-10-15) (§3-12).
13. Heartbeat per-tenant vs platform (§3-13).
14. Provider-console webhook URL inventory at migration time (§3-14).
15. **RESOLVED 2026-12-24** (§3-15): one GCS bucket per tenant; its name is
    on the registry row (`yc_master.tenants.doc_bucket`, AI_CONTEXT §40). 16. **RESOLVED 2026-10-17**
    (§3-16): the classification is `lib/settingsRegistry.js`'s `kind` per
    key (firm / vocab tenant-configured, system platform-provisioned, state,
    secret, access, retired), reviewed key by key against the live table.
    17. External health probing; `/api/version` reads
    tenant data (§3-17 + §E4).

### Domains & starter websites (ratified with amendments 2026-10-21)

The "YCv3 — Domains and Starter Websites" plan (resolution order = today's
`routes/pageLanding.js`; links minted from config) is ratified with six
amendments, which bind every slice that touches hosts:
1. **The portal never serves on the pages origin.** `/api/portal/verify-pin`
   mints a token the portal keeps in localStorage, which staff-authored page
   JS on the same origin could read. Constraint: a token-minting role never
   serves authored content — portal on the app host or a third origin.
2. **Pages bind to registered public hosts.** An address (`host_routes.host`;
   `pages.host` until hosts-routes S2) must be a
   registered public (landing / `tenant_hosts` pages-role) host, never the app
   host. The v2 fix (POST /api/pages host check + `pageHostMiddleware`'s
   non-landing branch) is the 2026-10-21 review's P0 #2, its own slice.
3. **The platform host stays the canonical app origin.** Custom app domains
   later, as additional hosts, never alias-redirects: OAuth redirect URIs and
   `targetMatchesAppUrl` pin one hostname.
4. **A dedicated callback host** for machine traffic (Cloud Tasks and the
   hook spool target `cfg('app_url')` today — `lib/hookSpool.js`).
5. **Per-site page binding.** Multi-site needs `pages.site_id` (today every
   root slug serves on every public host), and token links mint on the
   primary site's canonical host.
6. **Registrable-domain separation for public sites.** Tenant pages must not
   share a registrable domain with the app hosts (the same-site cookie trap).
   RESOLVED 2026-11-29: public sites serve from `yisrapage.com`, a separate
   registrable domain; `*.p.yisracase.com` is not used.

### Front door, hosts and routes (Fred, 2026-11-29)

Being built in **v2**, while each piece can be proven. What is built, and
what has run on production, is said under each item below. Order: (1) 4lsg first — routes, hosts, then the Cloudflare crossover,
which is rehearsed and reversible so nothing of 4lsg's breaks; (2) then a
fake second tenant on its own database in the same Cloud SQL instance. Step 2
needs the P0 phases above (resolver, `getDb`, firmConfig tenanting, token
tenancy P0-7): a second database is cheap, the code that picks it by host is
the tenancy work. `yisrapage.com` is registered (2026-12-07, a Cloudflare zone)
— keep the name in config, never in code.

**Front door: Cloudflare in front of everything.** The reason is signup:
adding a tenant or a tenant's domain must never touch Cloud Run.
- Platform hosts: one proxied wildcard record per platform domain
  (`*.yisracase.com`, `*.yisrapage.com`). A new tenant is a registry row.
  The first is in place as a Worker route with its Cache Rule
  (`ref/FRONT_DOOR_RUNBOOK.md`, "The app zone's wildcard"); the origin does
  not resolve a second tenant's name yet, and the second wildcard is not made.
- Custom domains: Cloudflare for SaaS custom hostnames, created by API at
  signup; the tenant adds a CNAME, we poll until active. 100 hostnames are
  included on the Free plan, $0.10/mo each beyond (checked 2026-11-29).
- One Worker forwards every request to the single Cloud Run URL with
  `x-original-host`, `x-yc-client-ip` + the shared secret (invariant 1). No domain mappings, no
  load balancer, no Certificate Manager.
- Binding requirements: (a) the origin FAILS CLOSED
  — a request without the secret never gets a tenant from a header, and the
  bare `run.app` URL serves nothing; (b) `lib/rateLimiter.getClientIp` reads
  `x-yc-client-ip` / `cf-connecting-ip` when, and only when, the secret is
  present; (c) an unknown host is a hard
  failure, never the staff app (today a host mapped to Cloud Run but absent
  from the public rows of `hosts` gets `/login`).
- **Built (hosts-routes S4a; contract in AI_CONTEXT §41 "Front door"):** the
  origin's half. `lib/frontDoor.js` recognises the secret header
  `x-yc-front-door`; `routes/pageLanding.js` reads the request host through it,
  and `lib/rateLimiter.getClientIp` (the key of every limiter built on
  `lib/rateLimiter`) the client IP. The mode is off | accept | enforce: the
  env var `FRONT_DOOR_MODE` wins when it names one (there before the first
  settings load; changeable with gcloud when the app is unreachable), else the
  row `front_door_mode`; the secrets are rows (`front_door_secret` /
  `front_door_secret_prev`, compared trimmed). All of it is inert while the
  mode is unset; production runs `accept`. (b) holds in `accept` and `enforce`
  for those limiters; (a) holds in `enforce` only; (c) holds in `enforce`, and
  in `accept` for a request from the front door on an instance that holds a
  host list (hosts-routes S5a).
  `routes/pageLanding.js`'s limiter keys on that same client IP in every mode
  (it was `cf-connecting-ip || req.ip`). `lib/publicHosts.appHosts()` reads
  the `role = 'app'` rows; `scripts/hostsS4aComments.js` (CHECK / `--apply`)
  corrects the `hosts.role` column comment.
- **Built, first row live (hosts-routes S4d-1; AI_CONTEXT §41 "Portal hosts"):** a
  `portal` host role, app side. A `hosts` row with role `portal` (and a
  `brand_id`, NULL for the firm) names an origin that serves only the client
  portal — `/portal`, `/api/portal/` — and 404s the rest
  (`routes/pageLanding.js`); `lib/frontDoor.kindOfHost` calls it `portal`, so
  `enforce` serves it; `lib/hostBrand.js` answers whose host a request came
  for, public or portal. `scripts/hostsS4dPortalRoleComment.js` (CHECK /
  `--apply`, after the S4a one) corrected the `hosts.role` column comment —
  applied on production. The first portal host is live:
  `portal.virtualmediationcenter.com` (`hosts` row 6, brand 1, since
  2026-12-19; `check` and `prove` read GO on it). The rollout (hosts-routes
  S4d-2) is `scripts/frontDoor.js` `host --portal [--brand <id>]`, `check` and
  `prove` for a portal row, and `ref/FRONT_DOOR_RUNBOOK.md` "A portal host".
  The portal's branding and its login code follow the host's brand
  (`lib/portalBrand.brandIdOf`); `prove` reads that from
  `/api/portal/branding`'s `Cache-Control`. A portal host on a firm's OWN
  domain (a zone outside the platform's account) is attached as a custom
  hostname — the portal row adopted as it stands by `hostname add --adopt`,
  keyless `prove` (hosts-s12; runbook "A portal host", (c), the third way;
  AI_CONTEXT §41 rollout tooling, "A PORTAL row"). Built, rehearsed, and
  run against the real accounts on the firm's own portal host (2026-12-30):
  Cloudflare validated over HTTP once the `CNAME` existed, and the platform
  zone's Cache Rule keeps `/portal/portal.js` out of the cache on a custom
  hostname (`prove` GO). Still open:
  - `hostname release` of a portal row has not been run for real. The keyless `prove` of
    such a host does not make the keyed proofs (the host and kind the app
    derived, the tenant entered, the client address, uploads, the path
    forms) and does not ask `/p`.
  - **Still UNVERIFIED after the first portal host:** what a Custom Domain
    does past the account's daily request limit; whether the zone's route
    list is paged. (`prove` read GO through Cloudflare, so the encoded path it
    sends, `/api/portal/..%2f..%2findex.html`, was not refused or rewritten
    into a false NO-GO.)
  - **Two limits of the script's route judgement, known and left.** A host
    in a zone delegated below its last two labels is judged from the parent
    zone's routes (`cloudflareTriggers` takes the zone as the host's last two
    labels). And `prove` on a PUBLIC host does not read the Custom Domains:
    there another Worker's Custom Domain is the brand's own site by design,
    and the path routes run before it.
  - **Before the first load of the host list a portal host is not known.**
    In modes `off` and `accept` a request on it during a cold start that
    outlasts the bounded wait, or after a first load that failed, is answered
    as an unknown host — the whole app — exactly as a landing host is;
    `enforce` answers 421. `prove` cannot see it (the runbook says so); it
    ends with `enforce`.
- **Built and deployed (hosts-routes S4b1; contract in AI_CONTEXT §41 "Front
  door", `cloudflare/front-door/README.md`):** the Worker. It forwards every
  request to `ORIGIN_URL` with the secret, `x-original-host` and
  `x-yc-client-ip` (the visitor's address, from the incoming
  `CF-Connecting-IP`), strips a visitor's own copies of those, of
  `x-forwarded-host` and of `x-yc-tenant` / `x-yc-tenant-proof`, streams the body and never follows a redirect. The
  origin reads `x-yc-client-ip` before `cf-connecting-ip`, and the four
  throttles that keyed on `req.ip` (hooks receiver, e-sign webhook, email
  ingest, the legacy RingCentral alert) key on `getClientIp`. Proven in jest
  on node's `Request` / `fetch` against the real middleware — NOT on
  Cloudflare.
- **Built, and run against the real accounts (hosts-routes S5b–S5f;
  AI_CONTEXT §41 "Front door", rollout tooling):** a client's own hostname by API — Cloudflare for
  SaaS custom hostnames. `scripts/frontDoor.js` `platform` and `hostname add |
  status | remove | release`, `check` / `prove` for such a row, the migration
  `scripts/hostsS5bCustomHostname.js` (`hosts.cf_custom_hostname_id`, the
  `pending` status in the `hosts.status` comment — applied on
  production), and `ref/FRONT_DOOR_RUNBOOK.md` "A client's own hostname
  (Cloudflare for SaaS)". Rehearsed against the stand-in API and a scratch
  MySQL, then run for real: the platform zone is set up (2026-12-17); an apex
  (`michtax.net`) was added, proven and removed that day (`hosts` row 5,
  `off`); and the firm's own `www.4lsg.com` and `4lsg.com` are adopted client
  hostnames since 2026-12-19 (runbook, "The firm's own hosts (4lsg.com,
  www)"). NOT run against the real accounts: `hostname release`, and the
  fallback. Still to do:
  - **Nothing polls.** `hostname status --apply` is run by hand until
    Cloudflare reports ready, and nothing notices a hostname Cloudflare later
    reports moved or deleted until `check` or `hostname status` is run: the
    row stays active and the app goes on counting the name as a host. Signup
    by API needs both as a job.
  - **No screen.** A client's hostname is added, watched and removed only by
    `scripts/frontDoor.js hostname …` from a developer's machine. Once firms
    other than this one sign up, an admin needs it in the app: enter a domain
    they own, see the exact DNS records to create, watch the status go
    pending → active or failed with a reason they can read, remove it later.
    It rests on the polling job above. It writes a host the way the script
    does — the `hosts` row and the name's registry row in one transaction,
    a name another tenant holds refused — which the app's own database
    account cannot do today (it does not see the registry). What it must do
    that the script leaves to the operator: say plainly what an apex needs
    and what `www` needs; show a name whose DNS records the customer later
    took away as no longer serving; and expect the certificate to take a
    while. Not planned into a slice (noted 2026-12-24).
  - **The registry write is the script's alone, and one way.** The host
    stages claim a name in `tenant_hosts` and turn its row off with the
    `hosts` row; nothing frees a name (a registry row is deleted by hand), a
    status set in the SU db console reaches no registry row, and `hostname
    add --adopt` / `release` neither read nor repair one. A removal run by an account
    that cannot write the registry leaves the name active there and off in
    the tenant's own `hosts` until it is run again; the app refuses such a
    name meanwhile (421, `host_not_in_tenant_list`). `scripts/frontDoorAccountProvision.js` makes a narrower account for
    the stages (`yc_hosts`); it cannot delete a registry row either.
  - **The proof before activation is a fixed answer, not a secret.**
    `hostname status --apply` turns a row on only after the name, asked
    without a key, answers the app's `421` for an unknown host through
    Cloudflare, carrying the app's own `x-yc-refused: unknown-host` header.
    No other server sends that by accident; whoever controls the name could
    imitate it, and would only turn on a name that does not serve. A proof
    nobody could imitate needs the row activated non-primary first, proven
    by `prove`, and made primary after.
  - **The keyed proofs are never made on a client hostname** (the client
    address, the upload, the path forms): the session key does not go to a
    name whose DNS is someone else's. If one of them ever has to be shown
    per hostname, it needs a proof that carries no credential.
  - **A removed hostname is not added again over its old row** (`off` with
    the old id): the stage refuses; the row is deleted by hand first.
  - **An apex** is attached only where its zone is hosted at Cloudflare
    (`hostname add --apex`: the public `NS` records all end in
    `.ns.cloudflare.com`, so a `CNAME` at the apex is flattened). Anywhere
    else it cannot carry the CNAME, and Cloudflare's own apex proxying is an
    Enterprise add-on. A flattened apex `CNAME` does activate a custom
    hostname (the firm's apex, 2026-12-19).
- **The rollout script (hosts-routes S4b2):** `scripts/frontDoor.js` — the
  stages `check`, `deploy`, `secret`, `rotate`, `host`, `prove` — and
  `ref/FRONT_DOOR_RUNBOOK.md`, the order they run in with the three steps that
  are done by hand (the Cloud Run env var, the Worker route or Custom
  Domain, the zone Cache Rule). The stages were rehearsed with the real pinned wrangler against a
  local stand-in for Cloudflare's API (`node scripts/front-door/stubRun.js`):
  that shows what wrangler sends and that the script handles what it reports,
  not what Cloudflare would refuse. From it and from wrangler 4.168.0's own
  source: a first `wrangler deploy` with `workers_dev = false` /
  `preview_urls = false` posts both switches off; with no route in
  `wrangler.toml` it makes no route call, so routes added by hand are left
  alone; the uploaded bundle's default import of `handler.js` is esbuild's
  CommonJS interop and the bundle forwards a request when run in node.
  Not rehearsed: a Worker last changed in the dashboard (the stand-in always
  answers `last_deployed_from: 'wrangler'`), the OAuth login's refresh and
  expiry (the rehearsal hands wrangler a token), the git check of `--apply`.
- **Run for `4lsg.yisracase.com` (2026-12-08):** the Worker, its two secrets
  and the app's `front_door_secret` row, `accept` by env (the off-mode log held
  one pair, our own test suite's, since fixed), the `hosts` row (id 3, role
  `app`), the Cache Rule, the host attached to the Worker as a CUSTOM DOMAIN
  (not a route — `check` reads both), `prove` GO, a login by hand. What `prove`
  showed on the Workers runtime, each unverified until then:
  - `src/index.mjs` bundles and runs (the CommonJS default import).
  - A 20 MB `POST` through the Worker arrives whole, sent with a length and
    sent chunked; the origin saw `content-length` both times. `duplex: 'half'`
    is accepted. Memory and CPU of the Worker were not measured.
  - `x-yc-client-ip` is the visitor's address, equal to what the direct path
    reports, for IPv4 and IPv6. Through the Worker `X-Forwarded-For` has two
    elements and `req.ip` is Cloudflare's.
  - A 302 passes unfollowed; a login through the host works (by hand).
  - Paths: `%2F` in a query and a repeated query key arrive as sent; `//x`
    arrives as `/x` on both paths; `/a/../x` and `/x/%2e%2e/x` are collapsed
    before the origin through the Worker, where the direct path answers 302.
  - `/scripts.js` is `cf-cache-status: DYNAMIC` twice and byte-for-byte the
    direct answer.
  - The `Host` the origin receives is the service's own.
  - The socket the origin sees through the Worker is link-local, not loopback.
  - workers.dev and preview URLs are off on the deployed Worker (`check`
    reads the switch live): it has no address but the Custom Domain.
  - With no route in `wrangler.toml` the pinned wrangler makes no route call
    and no Custom Domain call (its source, and the rehearsal's second deploy
    with one of each made by hand). Not yet done against the real account: a
    second `deploy` with the Custom Domain in place.
  Still unmeasured:
  - The IT account is on the Workers FREE plan (Fred, 2026-12-09) — enough
    for the platform host and a brand's booking paths, and by count for the
    crossover too: Cloud Run served 3,300 to 9,400 requests a day over the 14
    days to 2026-12-10 (Cloud Monitoring `run.googleapis.com/request_count`,
    service svpcac; busiest hour 1,150). The limit is account-wide, so the
    brand site Worker `vmc-static-site` counts against it (unmeasured). By
    count Paid is insurance at the crossover, not a prerequisite; Fred's
    ruling (2026-12-11) is Paid before the firm's first name is pointed at
    the platform, either way — with routes that fail
    closed, a day past the limit is an outage until midnight UTC:
    the Free plan allows 100,000 requests a day and 10 ms of CPU per request
    (Cloudflare's pricing page, read 2026-12-08). Past the daily limit Cloudflare answers error 1027;
    a ROUTE has a fail mode (Workers limits page, read 2026-12-09): fail
    closed returns that error page, fail open "bypasses the Worker" — requests
    would reach the DNS origin without the secret. Keep fail closed (what the
    dashboard offered as the default, as Fred read it). The page names the
    switch for routes only; what a Custom Domain does past the limit is not
    stated.
  - Cloudflare's 100 MB request body cap (the zone is on the Free plan).
    Cloud Run's own cap is lower and applies with or without the Worker:
    32 MiB per HTTP/1 request (Cloud Run quotas, read 2026-12-08). Client
    documents go from the browser to Dropbox and never pass through the app;
    assets and videos do, and their routes allow 500 MB — whether an upload
    above 32 MiB works today is unmeasured.
  - With one routed host: that a public host's answer for a path never
    reaches an app host asking for the same path — run `prove` again when a
    public host is routed.
  - `prove` from a weak link fails on its own uploads and on every name
    lookup after them (two NO-GO runs before the GO, 73% packet loss to the
    router); the verdict names a failed name lookup as this machine's.
  First public host routed: virtualmediationcenter.com, 2026-12-10 (brand
  1's primary public row; the eight path routes name `yc-front-door`;
  `check` and `prove` GO; a booking link and a dead manage link opened by
  hand). The earlier `vmc-booking-proxy` Worker holds no route and can be
  deleted. The unsubscribe page joined the expected routes (`<host>/u/*`,
  nine in all): that host's ninth route and the `/u/` clause of its Cache
  Rule were added 2026-12-19, and an unknown token answers there as the
  app's own page. Since S5h the expected routes of a brand's host on someone
  else's site are every path the app's landing allowlist serves but
  `/favicon.ico` (`PUBLIC_ROUTE_PATHS`, held to `landingAllowed` by a test),
  and `node scripts/frontDoor.js routes --host <host>` prints the Cache Rule
  expression and creates the missing routes. The two vendored files of the
  form page are routed each by its full name (a folder route would take a
  tenant's own `/js/vendor/…` files), so A VERSION BUMP OF A VENDORED FILE
  CHANGES THE LIST: the new exact route goes into `PUBLIC_ROUTE_PATHS`, and
  on every brand host the new Cache Rule expression is saved and
  `routes --host <host> --apply` is run BEFORE the deploy that serves the
  new file name, or the forms on brand hosts lose that file; the old name's
  route is deleted by hand after the deploy (the runbook's "When a vendored
  file gets a new version"; the test's failure says the same). The first
  brand host (`virtualmediationcenter.com`) has the whole list: its Cache
  Rule holds the full expression and the stage created the missing routes;
  `check` and `prove` read GO there. The document-request page's five
  routes (`/docReq*` and its four `/api/public/…` calls) joined the list
  after that run and are on that host too (added in the dashboard, its
  Cache Rule holding the longer expression); one real upload through the
  brand's address worked. The link in a sent document request still names
  the app host. Not routable by paths at all: a page at
  the root of the hostname and a Host-routes address — a link subdomain
  handed whole to the app is the way for those.
  Held by the script and the runbook (`ref/FRONT_DOOR_RUNBOOK.md`):
  - **Set `accept` (by env) BEFORE the first route.** In `off` behind the
    Worker every limiter keys on Cloudflare's egress address — one bucket for
    all visitors of the routed host.
  - **Pin the wrangler version** in every command (`npx wrangler@<x.y.z>`).
  - **`wrangler secret put` deploys a new Worker version at once**, and on a
    Worker that does not exist it creates an empty one without asking (the
    `secret` stage checks first). Rotation
    order: the app's row first (`front_door_secret`, old value into `_prev`),
    wait 60 s, then the Worker — the `rotate` stage, which always sends the
    stored secret first and rotates only when the locked row still holds that
    value, so that the Worker's value is the current or the previous slot
    whichever step fails.
  - **wrangler is given an allowlisted environment, its config by `--config`,
    and a directory whose listing is checked before every call**: wrangler
    4.168.0 loads `.env` / `.env.local` from its working directory into its
    own environment, and looks for `wrangler.json`, then `.jsonc`, then
    `.toml` in that directory and every one above it.
  - **IPv6 limiter keys are full addresses**: a visitor with a /64 rotates
    buckets at will. Decide before the crossover whether keys group by prefix.
  - **Logged `req.ip` names Cloudflare while the limiter key names the
    visitor**: the hook receiver's `meta.remote_ip`, the email-ingest rows,
    the legacy-route alert's log row.
  In `accept`, as the app runs now:
  - **Decide whether log rows should record `getClientIp`** instead of
    `req.ip` (the runbook note above; also `legacy_route_log`).
  - **`accept` refuses an unknown `x-original-host` from the front door
    (421, hosts-routes S5a) only on an instance that holds a host list.** With
    none — a first load that failed or outlasted the bounded wait — it serves
    the request as an unknown host, the staff app, until a refresh lands
    (`enforce` answers 421 there). "Holds a list" is read as "some active row
    of any role is loaded" (`lib/frontDoor.js` `hostListKnown`), so a table
    with no active row reads as no list; an explicit "a load has landed"
    answer from `lib/publicHosts.js` would say it exactly. Every hostname
    routed to the Worker must be a public row, an app row, a portal row or the
    `app_url` host, or its visitors get the 421.
- **Still to do:** the rest of the crossover — the firm's public hosts are
  behind Cloudflare since 2026-12-19, the app host is not: every host behind Cloudflare, an app row (or
  `app_url`) for every app host, then `enforce` — set by the ENV VAR, never
  only by the row: a cold instance, or one whose first settings load fails,
  reads the row as unset and runs `off`. `scripts/frontDoor.js prove`
  has an app variant (`host_kind === 'app'`, `/scripts.js` equal to the app's
  own), a variant for a BRAND's host routed by path (`host --public
  --brand`; the runbook's section on a brand's public host) and one for a
  FIRM's whole public host ("The crossover's script pieces", below). Before `enforce`:
  - **The loopback exemption: measured sound on both ways into the service —
    measure again once the app host is behind the Worker.** It reads
    `req.socket.remoteAddress`.
    Measured 2026-12-08 (the manager, `/api/readonly/front-door` through the
    direct `app.4lsg.com` path): `socket.address` is link-local
    `::ffff:169.254.169.126`, `loopback: false`; X-Forwarded-For has exactly
    one element, the caller; `client_ip === req_ip`; a 2 MB proof body
    streamed with its `content-length` intact; an `application/octet-stream`
    body was NOT buffered upstream. So on that path an outside request does
    not arrive on a loopback socket and the exemption admits nothing it
    should not. The service's own `run.app` URL, as the Worker calls it, is
    measured too (`prove --host 4lsg.yisracase.com`, 2026-12-08, the run
    record above: link-local, not loopback), and `prove` prints that socket
    on every run. What no stage asks: the `run.app` URL from a caller that is
    not Cloudflare — `prove --direct` asks the `app_url` host only, and the
    session key goes to no host the database does not name. It is the same
    Google front end and the same container port as the Worker's call, so
    nothing is expected to differ; it is not measured. `req.ip` is no
    evidence either way: in production it is the caller's address (measured
    2026-12-08 in `email_ingest_executions.remote_ip`: 29,173 rows of public
    IPv4 over 199 addresses, 21 IPv6, 4 `0.0.0.0`, and 9 `::1` — one burst
    inside four minutes on 2026-05-27), but under `trust proxy 1` it comes
    from X-Forwarded-For, not the socket. If an outside request can arrive on
    a loopback socket the exemption admits everything and `enforce` refuses
    nothing: replace it then with a per-process random token the three
    loopback callers send (`services/mcp/tools.js`,
    `services/casey/tools/api_get.js`, `issueReportPost.js`).
  - **A cold `enforce` instance holds a front-door request up to 3 s**
    (`READY_WAIT_MS`) for the host list. `POST /hooks/:slug` must answer
    RingCentral inside 3 s. Judge the `app_url` host without waiting for the
    list (it needs no row); wait only for a host that is not it.
  - **Secret rotation order:** the new value into the row
    (`front_door_secret`, the old one into `_prev`) FIRST, wait one 60 s
    settings TTL, THEN the Worker (the `rotate` stage). The other order
    refuses the Worker's requests for up to a minute.
  - **A rotation is not seamless until `frontDoor.secretMatches` re-reads on a
    mismatch.** `lib/firmConfig` is stale-while-revalidate, and `refresh()`
    returns at once while the cache is under 60 s old: an instance learns a
    new value only on a request that comes at least 60 s after ITS OWN last
    settings read, and answers that request from the old cache. So the
    script's 75 s wait does not mean every instance knows the new secret —
    not even every instance that served requests during it. On a firm this
    small, the Worker's first request to an instance after a rotation being
    judged against the old cache (which holds neither the new secret nor its
    slot) is the EXPECTED case: in `accept` that request is served with the
    raw Host and Cloudflare's address; in `enforce` it is a 403. The fix, a
    separate slice, is what makes rotation seamless: on a mismatch, force ONE
    awaited re-read of the settings and compare again (as
    `lib/auth.jwtOrApiKey.js` does for `yci_` keys), throttled so a stranger's
    requests cannot turn it into a query per request. A first secret with no
    route is unaffected.
  - **The Scheduler job URLs must stay exact**: `DIRECT_PATHS` is
    case-sensitive with no trailing slash (`/process-jobs/` is refused).
  - **Callers that reach the service directly and are NOT known from the
    repo** (each would get 403 under `enforce` unless it goes through the front
    door or joins `DIRECT_PATHS`): which host every
    webhook sender is configured with in its own console (`/hooks/:slug` —
    RingCentral, Jotform, Calendly, SES and the rest; `/webhooks/*` e-sign;
    `/api/email/ingest` — `ref/gas.js` posts to `app.4lsg.com`; Pabbly; OAuth
    redirect URIs); any Pub/Sub or Eventarc push (none in the repo or
    `ref/INFRA_GCP.md`); uptime checks.
  - **Turning `enforce` off when the front door is down** is
    `gcloud run services update … --update-env-vars FRONT_DOOR_MODE=off`: the
    env var wins over the row, and the SU console is behind the gate. Rehearse
    it once before the crossover.
  - No health path exists in the repo (Cloud Run's default startup probe is
    TCP); a configured HTTP probe would need a `DIRECT_PATHS` entry.
  - A JSON / urlencoded POST to /api/readonly/front-door is read by the global
    parsers before key auth (10 MB / 100 KB caps) and their 413/400 carries no
    no-store; `server.js` loads routes in unsorted readdir order and
    `routes/badge-ask-route.js` mounts pathless `express.raw` / `express.json`
    parsers that therefore apply to every route loaded after it — scoping
    those is a server-wide cleanup, not this arc's.
- **The crossover — the firm as the platform's first tenant — is DONE for
  the public side (hosts-routes S5e; live 2026-12-19).** The zone is at
  Cloudflare, `www.4lsg.com` and `4lsg.com` are adopted client hostnames,
  `check` / `prove` read GO for both, and a booking was made, managed and
  cancelled on `4lsg.com` by hand; `app.4lsg.com` is unchanged. Fred,
  2026-12-16: the platform's Cloudflare account holds only the platform; the
  zone `4lsg.com` moves to Cloudflare in the firm's OWN account, and
  `4lsg.com` / `www.4lsg.com` are attached to the platform as client
  hostnames (Cloudflare for SaaS), their active rows ADOPTED as they stand.
  The procedure is `ref/FRONT_DOOR_RUNBOOK.md`, "The firm's own hosts
  (4lsg.com, www)". The script's side: `hostname add --adopt [--apex]
  [--dcv txt]` (one POST, then the id and the adoption mark in one
  statement), `hostname status` for an attached name, `hostname release`
  (the undo: the row stays active), `check` / `prove` reading "attached,
  the tenant's DNS not yet pointed" as a NO-GO that says nothing is wrong
  and nothing is proven, and `zone --account other`. VMC's zone may later move
  out of the platform account the same way. What that leaves:
  - **Still unproven after the first real runs:** `hostname release`
    against the real accounts; whether a zone list asked by name shows
    every account the token sees; whether Google renews a domain mapping's
    certificate while the name's DNS points elsewhere — it decides whether
    the undo by DNS keeps working. What held, and the two findings (a
    `403` gap of up to two minutes at an apex cutover; a proxied tenant
    record does not take a name back), are in the runbook, "What the first
    real runs showed".
  - **A removed client hostname has no scripted way back.** `hostname add`
    did not attach a name again over its `off` row (the test domain,
    2026-12-17). Decide what it should do before a tenant asks for one back.
  - **An adopted host whose Cloud Run domain mapping is gone has no
    scripted way off the platform.** A row with the mark is never switched
    off by the script (`hostname remove` refuses it, whatever gcloud says),
    and `hostname release` refuses to leave an active row nothing serves.
    The ways on are to put the mapping back or to leave the hostname
    attached; a `--force` for switching such a row off was not built — it
    is the one write that makes every link on the name dead.
  - **gcloud is still asked where the question is about today** — whether
    the name's own road stands (`directRoad` in `scripts/frontDoor.js`):
    `hostname add --adopt`, `hostname release`, and `hostname status` /
    `check` of an adopted host. Those need gcloud logged in with its `beta`
    component; a host whose own road is not a domain mapping cannot be
    adopted.
  - **A path-routed or Worker-routed host cannot be adopted** (an active
    public row with no domain mapping: refused, "not built"). Moving VMC's
    host onto the tenant route needs that built, or its row re-created.
  - **The firm's hostnames now depend on the platform zone** — its `*/*`
    route, fallback origin and Cache Rule — like every tenant's. The way
    back is the firm's own DNS record; the Cloud Run domain mappings stay
    for that, and nothing pages when one of them or its certificate goes (a
    monthly `check --host` read by eye).
  - **No keyed proof is ever made on these names** (the host the app
    derived, the visitor's address, the uploads, the cross-host cache
    proof): they are client hostnames to the script. Proven with the key on
    an app host only.
  - **The fallback** — a Worker route on the firm's zone, which needs that
    zone in the account that holds the Worker, against the ruling — is the
    S5d work: `check` and `prove` judge a FIRM's public row (`brand_id`
    NULL, no custom-hostname id) as a whole hostname, and `check` reads the
    domain mapping that is the undo. Kept, rehearsed, a labelled subsection
    of the runbook; taking it is Fred's decision.
  Still open from the S5d work — the read-only `zone` stage (the zone at
  Cloudflare held to a saved export of the old DNS host), which serves both
  routes, and the fallback's `check` / `prove`:
  - **`brand_id` decides whole-host or path-routed.** If a brand's host is
    ever handed whole to the app, the row needs a marker saying so.
  - **`zone` is told which names are proxied (`--proxied`), it does not work
    it out.** It reads no `hosts` row and no route: "every routed host's
    record is proxied and the `app_url` host's is not" is still a line of
    the runbook, not an assertion. Joining the two (the stage opening the
    database) was left out so that it can run before the app knows anything
    of the zone.
  - **`zone` has no rehearsal.** Its API and its resolver are replaced in
    `tests/frontDoorScript.test.js`; the stand-in API has no DNS records and
    a rehearsal would ask real nameservers, so `FRONT_DOOR_STUB=1 … zone` is
    a NO-GO. Its first run against anything real is the real zone, read-only.
  - **What `zone` cannot read:** a record of the old DNS host at a name
    that is in neither the export, nor Cloudflare's list, nor its
    always-asked sets (the apex `MX` / `TXT` / `A` / `AAAA`, `_dmarc`) — DNS
    has no "list everything"; the runbook's by-hand look and the converter's
    count per type are for that. A delegated child zone's `NS` set at any
    nameserver (a referral — compared at the API only, with the `dig` to
    run by hand), the VALUE of an `SRV` / `CAA` record (counted on both
    sides, a `!` to compare by hand), a redirect rule (the bulk-mail
    subdomain's 301 is checked by `curl`), DNSSEC. Only a nameserver's IPv4
    addresses are asked.
  - **`check`'s undo line on a host already routed or proxied** is a ✗ that
    does not decide the verdict (stopping would change nothing). Nothing
    pages when the mapping or its certificate goes: a monthly `check --host`
    read by eye is the only watch on the way back.
  - **The landing boundary cannot tell a bound address from the staff app**
    at `/` or `/login`: a 200 there is refused with a line that says both.
    Asking a path no address can take (one with a dot) is what the client
    variant does; `/` and `/login` are asked here because they are the two a
    visitor types.
  - **The undo's certificate.** UNVERIFIED whether Google renews a domain
    mapping's certificate while the name is proxied by Cloudflare; the first
    renewal after the crossover settles it. `check --host` shows the
    mapping's `Ready` / `CertificateProvisioned` on every run, as a `!` when
    not — nothing runs it on a schedule.
  - **The cross-host cache proof needs a second routed host**: an active app
    row other than the `app_url` host, wholly routed to the Worker. Without
    one `prove` ends GO with `EXCEPT the cross-host cache proof` in the line.
  - **Still unread, as for every route:** a route's failure mode (fail
    closed is set by hand and seen by nobody), the zone's edge certificate,
    the zone's encryption mode.
  - **Not this list, but before `enforce`:** the app host (`app.4lsg.com`,
    the `app_url` host) behind the Worker — its own procedure, not written:
    every webhook sender, the Gmail ingest and the OAuth redirects arrive
    there, and the Scheduler and Cloud Tasks paths are the only ones
    `DIRECT_PATHS` lets by.
- **The three `front_door_*` keys are PLATFORM settings, not a firm's choice**
  (Fred, 2026-12-08). They live in `app_settings` only because, with one
  tenant, that is the only store that changes without a deploy (and the mode
  already prefers the env var). (1) After the
  crossover `enforce` is the only behaviour: retire `front_door_mode` and the
  off / accept code paths. (2) With tenancy (YCv3 P0) the secret pair moves to
  platform-level config; it must never be a row a tenant can read or write.
- Accepted: Cloudflare terminates TLS for app traffic too. A tenant apex only
  works where the tenant's DNS flattens CNAMEs; otherwise `www` + an apex
  redirect.

**Hosts per tenant.** Two platform hosts always exist: `<slug>.yisracase.com`
(app) and `<slug>.yisrapage.com` (public). A tenant may register two custom
hosts: an app host (`app.acme.com`) and a **primary public host**
(`acme.com`), plus any number of additional public hosts
(`acmeotherdomain.com`). Amendment 3 still holds for the app side.

**The public host serves the whole public surface at the same paths** — what
`landingAllowed` serves on 4lsg.com today: `/p /b /book /m /f /r /v /t /d /c
/u` and their APIs. `acme.com/m/<token>` and `acme.yisrapage.com/m/<token>`
are the same resource.

**Link minting = primary public host, platform host as fallback.**
`firmConfig.publicUrl()` already has this shape (the primary public row of
`hosts`, else `app_url`): it becomes "the tenant's primary public host when its status is
active, else `<slug>.yisrapage.com`". Both always answer every token path, so
a link minted on a custom domain that later lapses still has a working twin.

**Reserved paths.** Every single-character first path segment is reserved for
the platform, used or not, with the named allowlist. Built (hosts-routes S1):
`pageService.isReservedPath` refuses a one-character page slug and a pinned
path whose first segment is one character at write, and `pageHostMiddleware`
never serves one at a root or pinned address; a pinned path is lowercase, 1–8
segments of `[a-z0-9-]` (`PATH_RE`). Only pages claim root paths — a redirect
slug lives under `/r/`, a booking view under `/b/`, so their slugs are not
judged. `host_routes.path` takes the same two rules.

**One table for pins (`host_routes`)** instead of `host`/`path` columns per
feature. Built (hosts-routes S2; contract in AI_CONTEXT §41 "Addresses"):
`host` (a registered public host, any of them), `path` (`''` = root), `kind`
(page | booking | form | redirect), `target` (the natural key), `mode`
(serve | redirect), `src_tag` (booking default), `is_site`, `active`. One
lookup in `pageHostMiddleware`, before the canonical-host redirect and only
for a path the allowlist does not answer, so `acmeotherdomain.com/booknow`
serves booking view `book1` (or redirects to the primary host's `/b/book1`).
`pages.host` / `pages.path` are retired in its favour (always NULL; the column
drop is `scripts/pagesHostPathDrop.js`, run once the code that no longer names
them is live — the reverse of the usual order) and this replaces
amendment 5's `pages.site_id`. A page on an additional host is `noindex`
unless its row is marked as that host's real site (doorway-page risk).
The Addresses screen is the second view of the Landing Pages pane (S2b); a
launcher tile of its own is a later choice.

**The hosts table (`hosts`).** Built (hosts-routes S3a; contract in
AI_CONTEXT §41 "Hosts"): a host is "registered" by being an active row —
`hostname`, `role` (public | app), `is_primary`, `redirect_to_primary`,
`brand_id`, `status` — and `lib/publicHosts.js` is the one reader; the
`landing_hosts` setting is no longer read (its row is deleted by
`scripts/hostsS3aMigrate.js --retire-setting`). The Addresses screen lists them read-only (S3b: `host_rows` on
`GET /api/host-routes`). Still to build: an editor (rows change in
the SU db console), a brand's host in production
(S3c built the mechanism — `brand_id` groups the hosts, `primaryFor` /
`brandOf` / `publicUrlFor` — but no row carries a brand until S4's Worker
passes the real host; `brandService`'s `public_url` fallback reads it, and Host → brand
on the manage and booking config is the brands arc's to wire), and a hard failure for a cold instance whose first load of the table
fails (it serves ungated, as an unknown host, until a refresh succeeds). An
allowlisted path on a secondary host (`/b/…`, `/api/book/…` GETs)
canonicalizes to the primary only while that host's row has
`redirect_to_primary` — every seeded secondary does, so a booking form served
at a secondary host's address still makes its API reads through a
cross-origin redirect (CORS is `*`); with the flag off they serve in place.

**The portal stays on the app host** (Fred, 2026-11-29: "app host for now"):
`<slug>.yisracase.com/portal`, or `app.acme.com/portal` when the tenant has a
custom app host. Amendment 1 is the reason: the portal keeps its token in
localStorage, and staff-authored page JS shares the public origin. Moving it
to the public host later needs a third origin or authored pages taken off the
origin (`Content-Security-Policy: sandbox` — untested; nested form iframes
inherit the sandbox).

---

## From the access-control arc (2026-10-14) — deferred

- **jwt_api_audit_log retention** (~90 days): 167K rows since April, never
  pruned. Bodies and query are shapes-only since SEC-2 and credential headers
  are dropped by name (2026-10-27, history scrubbed by
  `scripts/auditLogCredHeaderScrub.js`), so retention is size, not secrecy.
- **automations.manage siblings**: the capability gates hooks (+ pages
  create-hook) and, since safe-mode S2, every STANDARD `custom_code` writer
  (`lib/codeStepGate.js`: workflow step routes, test-step, scheduled-jobs
  POST/PATCH). Trigger + ingest CODE bodies left the gate for staff JWTs on
  2026-11-15 (9ec44a0; an API key still needs it). Workflows / sequences /
  triggers / ingest management in the same Automation Manager otherwise stay
  open to all staff — a visible inconsistency, accepted as the first step.
- **Deny rows the Firm tab never shows** (ui-custom S3.4 review N4): Who sees
  what lists per-USER denies of items that exist. (a) A per-user deny of a firm
  item later deleted stays in `entitlement_denies` with no row to remove it from
  — harmless, since S4a `retired` means firm ids are never reused; clean such
  orphans up when an item is deleted. (b) role / firm deny rows written through
  the API (0 live 2026-10-16) still hide items while the editor says "Everyone"
  — add a read-only "also hidden by an older rule" note if any ever appear.
- **Bind `POST /api/public/upload-complete` to a real upload**: it is
  anonymous (rate limit only) and trusts the body's `case_id`, so anyone who
  knows a case id can send staff a "client uploaded" email and write a client
  log row with a comment of their choosing (escaped, ≤ 2000 chars). Document
  registration can't be spoofed (it lists the case's real folder). Fix: have
  `get-upload-link` issue a short-lived signed token and require it here.
  (Docs review 2026-10-27.)
- **`comms.read_all` and `archives.purge` have no server gate**: both are
  defined in `lib/capabilities.js` (and mirrored in `public/index.html`) but no
  route, lib or service checks them — mailbox access reads the role from the
  DB instead. Wire them, or drop them from the registry so its descriptions
  stop overstating what is enforced. (Docs review 2026-10-27.)
- **Require scopes on new yck_ mints**: today omitted scopes = NULL =
  legacy full surface; flip to required once the existing integrations are
  scoped.
- **Session-key scopes for app settings** (Fred, 2026-10-27): add `ycro_` key
  scopes (`lib/capabilities.js` `KEY_SCOPES`), e.g. `settings.read` /
  `settings.write`, SU-minted like `sql.ro.sensitive`. Today `app_settings` is
  denied to every key (`lib/sqlGuard` `SECRET_TABLES`), so AI sessions cannot
  check even a non-secret setting (the 2026-10-27 opt-out sweep had to go to
  the SU console). Contract: secrets stay excluded even with the scope
  (`settingsRegistry.isSecret`); reads via a projection that never selects a
  secret value, not raw SQL on the table; writes only through the
  registry-governed editor route; audited; child keys never inherit write.
- **connections.html reads P.AUTH_STATE.jwt** (SU-guard fallback) — the one
  pane besides liveHost violating "panes never read the token"; drop the
  fallback and read firmData.currentUser.roles only. (Graduated from
  docs-debt 2026-10-14.)
- **Old referer header rows in jwt_api_audit_log**: SEC-2 shaped bodies and
  query_params; credential headers are dropped by name and SEC-1 redacts
  referer credentials, but rows older
  than 2026-10-12 may still carry credential-bearing referers. The table is
  sensitive-tier-gated now, so exposure is to diagnostic keys only; a
  one-off header scrub is optional hygiene.

### Delegation addendum (D1–D3b, 2026-10-15) — deferred

- **Strict session-key mint TTL**: `POST /api/readonly-keys` still clamps an
  over-3-day ttl to 3 days and reads junk as "not given"; renew (D2) is
  strict (400). Make the mint strict too — a behaviour change, so its own
  slice.
- **Completion email wording for key-completed tasks**: when a `tasks.own`
  key completes its own task, taskService names the actor (the minter), so
  the minter is emailed "<minter> completed…". Name the key instead.
- **does_appts loss on scripts.js "Blocks calendar of"** is fixed (D3b keep-
  current is filter-agnostic); other pickers keyed on does_appts were not
  audited for the same silent fallback.

## From the ui-customization arc (2026-10-17) — deferred

(The arc's other leftover sits above, the Firm tab's unseen deny rows; the
workspace URL's deferred levels have their own entry further down.)

- **Per-role firm layouts.** `ui_config.role` is reserved (writes refuse
  anything but `''`), kept so a firm layout per role can slot in as one more
  step — shipped → firm → role → user — through the same merge rule, with no
  other change. Deferred while there was no role model; roles exist since
  access A2b/A3, so this is now a plain feature decision.
- **A framed outside page.** Links open a new window, never embedded; Fred
  will allow an embedded view only for a concrete need, and then only with a
  permanent banner naming the domain and saying it is outside YisraCase, a
  sandboxed iframe, and an automatic new-window fallback for sites that
  refuse framing.
- **Firm items opening as a tab.** A user's own tool / view button may open in
  the button tab (`present:'tab'`, S5c-b); a firm item is modal-only — the
  validator refuses `present:'tab'` at the firm tier ("not available yet",
  `lib/uiConfigShape.js` TAB_NOT_YET). Lifting it: accept it in the firm's
  ACTION_SHAPES, an "Opens in" choice on firm.html's tool / view rows, and
  `exec`'s firm path handing it to `window.ycButtonTabs` like a user's.
- **Retire `data-exclusive-group`.** Since S6c-4 the drill is page-scoped
  (`closest('.tab-main')`), and nothing reads the attribute; the launcher's
  mount still writes it on every panel tile and `ensureStrip` copies it onto
  each pill, and `public/js/ycAll.js`'s header still says the drill machinery
  uses it. Drop the attribute, the pill copy and the stale comments
  (`featureRegistry.js`'s `target, group` note too). Inventory by both
  spellings, `data-exclusive-group` and `exclusiveGroup` (the dataset form).
- **Page entries whose page is gone** (S6c-5 review). Deleting a firm page
  item in firm.html, or changing its kind, leaves its `layout.pages['firm:…']`
  entry: the firm editor carries entries it has no page for as stored, and
  the shell ignores them. `retired` means such an id never comes back, so it
  is harmless, but each one counts toward the 50-key cap (a firm that fills
  it can no longer save its layout) and History's View lists it by raw id.
  The same holds for a user's page button changed to another kind (a deleted
  one cascades). Fix: each editor drops, at its next save, the entries whose
  key is not one of its pages — accepting that a button changed away from a
  page and back starts empty.
- **S6c-3 review nits** (the firm layout editor, 2026-10-16):
  - *Pin `placeErrors`' unknown-section guard.* No test sends the PERSONAL
    editor a 400 naming `placed.homeIcons` (a section it doesn't show), which
    must land in the banner, not throw (`public/js/ycLayoutEditor.js`).
  - *Make `tests/helpers/uiConfigStore.js` reorder JSON keys on write*, as
    MySQL does (CLAUDE.md: a dry-run store must store JSON the way MySQL
    does). A deep key sort is enough; the S6c-3 reviewer showed the launcher
    suites already pass that way.

## From the communications-feeds arc (2026-10-19) — deferred

The case / contact Communications tab (AI_CONTEXT §20, manual
01-YisraCase-overview/16-communications-tab.md). Known limits:

- **Feed performance — move filter and page into SQL.** Every request loads
  ALL readable `mail_messages` rows and ALL `phone_event_log` rows on readable
  lines into memory (3.7 MB per request, measured by the 5edc88d review), then
  identity-matches, filters, searches, sorts and offset-pages in JS. The
  bridge lookups run unindexed: EXPLAIN (2026-10-21) shows type ALL on
  `mail_messages.log_id`, `phone_event_log.log_id` (~11k rows),
  `email_ingest_executions.log_id` (~32k rows) and `mail_sends.case_id`.
  Rework: push the case/contact predicates, kind/direction and a keyset page
  into SQL, and add those four indexes (migration first).
- **Webhook SMS case-association bridge.** A real text sent from a case's
  Send / log… is absent from the strict case feed: the send writes no
  frontend log (ingest writes it seconds later — Quo through hook 16 → wf 18,
  RingCentral through the outbound delivery sync that hook 22 pokes (AI_CONTEXT
  §28) — with phone numbers but no case). Needs a pending-send record the
  webhook can claim (line + to + body + window) to stamp
  `log_about_type='case'`.
- **RULED (Fred, 2026-10-22): accept for now.** Logged-only rows stay ungated (parity with the Log tab, four trusted staff); make the real call inside a future roles/access arc. The `/api/log` fallback-suppression alignment below stays wanted, low priority. Original question kept for that arc: Logged-only feed rows mirror the
  Log tab's exposure — no mailbox / phone-line grant check — while
  source-backed rows are grant-gated. Fred to rule whether Logged-only email /
  sms / call rows should be gated (and how, given they have no channel), and
  whether `/api/log` should share the feed's fallback suppression (a log row
  whose source sits in an unreadable mailbox is hidden in the feed but listed
  on the Log tab).
## From the phone-delivery arc (2026-10-21, arc closed) — deferred

(Design + vocabulary: `ref/PHONE_DELIVERY_DESIGN.md`. S1–S4 and the S3c
failed-send dispatch are live; wf 54 sends the notices.)

- **Failed-texts daily digest** — one grouped email from the
  `phone_event_log.delivery_*` columns, the noise-free alternative if wf 54's
  per-failure emails get loud (the known shape: a chronically unreachable
  number fails again on every weekly reminder). Build only if asked.
- **Quo read side** — `quo.listOutbound` + `capabilities.outboundSync: true`
  once Quo's API is confirmed to expose delivery status for listing; the core
  sync needs zero changes. Today a failed Quo send is invisible (hook 16
  fires on `message.delivered` only).
- **Inbound parsing into adapters** — the DB-stored hook transforms (16/17/21)
  still carry per-provider parsing + hardcoded line maps; a future
  "ingest parsing into drivers" arc should move phone AND email sides together
  (`adapter.parseWebhook`). Ruled out of the phone-delivery arc 2026-10-21.
- **Per-number dispatch cooldown** — if the weekly-repeat emails annoy before
  the digest exists, a small `(to, reason)` cooldown in the S3c dispatch is
  the surgical fix.

## From the log-comm-date arc (2026-10-22, arc closed) — deferred

(Live: eab6b88, a170bf1, ac49dac. Manual: 01-YisraCase-overview/06-activity-log
and 16-communications-tab; AI_CONTEXT §20.)

- **comms.html date filtering** — held by Fred 2026-10-22. Its Mail and Phone
  views page by keyset over plan-pinned index walks (phoneCommsService header,
  mailReadService), so a date range must join each walk's plan and be proven
  with EXPLAIN; manual call logs never appear there anyway. Build when someone
  needs date search in Mail or Phone.
- **Engine-written backdates are unmarked** — create_log / phone_log forward
  their params wholesale to createLogEntry, so a step passing `date` writes a
  backdated row with no log_extra.logged_at and no "entered" marker. No live
  definition does (checked 2026-10-22). If one ever should, stamp logged_at in
  those shims, or strip `date` there.
- **Log Call tab overhangs 1px at 320px** in communicate.html's tab bar
  (pre-existing; identical on the pre-arc page). Cosmetic.

## From the Gmail parity close check (2026-10-25) — deferred

Found while deciding the Apps Script retirement (`ref/MAILBOX_GMAIL_PARITY.md`
§4, close check). The two live defects are fixed (imapTransport FETCH ROWS ARE
MERGED PER UID; emailIngestService `_jsonColumnText`); these are what they
showed and the slice left alone:

- **Quarantined mail has no re-emit tool.** Poison messages are now
  quarantined (mailboxIngestService header, POISON MESSAGES — built
  2026-10-26): after 3 consecutive failures on one UID the new pass skips it
  for good and alerts. Its emission never completed (the rules may or may not
  have run); a stored one sits in `mail_messages` with `log_id` NULL, and
  staff finish it by hand (manual/08-Admin-Tools/08-mailboxes.md,
  "Quarantined messages").
  If quarantines happen in practice: an SU re-emit — (mailbox, folder, uid) →
  re-fetch, emit once under the box's identity, stamp `log_id`, drop the
  quarantine record.
- **The backfill pass loses an emission that throws.** A re-key's backfill
  emits only rows it INSERTS (`inserted && backfill_emit_after`), and
  processMessage stores before it emits — so a pipeline throw leaves the row
  stored with `log_id` NULL, the retry finds it present, and it is never
  emitted (the error execution row is the only trace). Re-key windows only,
  rare. Fix: in backfill, also re-emit a present row with `log_id` NULL whose
  date is past `backfill_emit_after` (the new pass's crash-window rule).
- **docs@ attachments → Dropbox** — its own arc: `ref/EMAIL_ATTACHMENTS_DESIGN.md`
  (S1 plumbing, S2/S2b–d the docs@ workflow, S3 File attachments from Comms —
  all built by 2026-11-10). Its deferred items live in that doc §10.
- **hookService stores a 512 KB SLICE of JSON TEXT in a JSON column.**
  `hook_executions.raw_input` and `hooks.captured_sample` are `json`; the
  oversized-payload path (`rawInputStr.slice(0, 512 * 1024)`, both the
  capture and the received row) writes truncated text, which is never valid
  JSON — MySQL refuses the INSERT (`ER_INVALID_JSON_TEXT`) for every payload
  over 512 KB, so such a hook call fails at its first write. Fix the
  emailIngestService way: a marker object (`_truncated`, size, string
  `preview`) through a surrogate-safe writer. Untested live — no >512 KB hook
  payload has been seen.
- **phoneIngestService `_writeExecution` has no lone-surrogate guard.** Same
  writer shape as email's before `_jsonColumnText`. It never truncates, so
  only a malformed provider payload could hit it; port `_jsonColumnText` when
  next touching it.
- **`imapTransport.fetchPart` takes imapflow's first row for the UID**
  (`fetchOne`): a flag update arriving before the data fails the identity
  check, and the attachment request errors (a retry works — visible, not
  silent). Fold its rows the fetchMessages way if it ever shows up in the
  alerts.

## From the case-caption arc (2026-11-01) — deferred

- **Column picker on the list tabs, custom fields included (chartered for YC 3.0).**
  The Cases tab's Caption control (`casesCaptionApply`) is the first per-user
  column choice. Fred chartered the general version on 2026-11-01: a YC 3.0
  feature, not one this firm is waiting on, and it needs discovery before any
  code. The charter, verified facts, discovery list, open questions and
  provisional slices are in scratch `fred/custom_table_view_state`. Starting
  points, all open to that discovery: the browser never sends a column name into
  SQL; localStorage keyed by user, because a phone and a desktop want different
  columns, with `ui_config` user scope as the alternative; firm-wide lists stay
  YisraView's job unless a firm default earns its place. Candidates already in the
  responses: Cases (Judge, Trustee, Chapter), Contacts (Type, Tags), Appts
  (Length, Platform, Note). Appts Case Type needs one column added to the SELECT,
  `cases` is already joined. Not the Calendar list (it mixes item kinds). Contacts
  and Appts tables scroll in their own box at every width (S0, 2026-11-02, with
  survey rows passes on their fixtures); Logs still has none above 768px. The
  survey at 1000 and 1200 still runs with every column on.
- **Cases type filter: a "(no subtype)" row under each type** (from F3b,
  2026-11-03, Fred: not needed now). The type box reaches blank-subtype cases
  (742 Bankruptcy ones live), but "only the unclassified ones" isn't
  expressible. The wire is ready for it: the tuple `["Bankruptcy", ""]` is
  collision-free ('' can never be a real subtype name — registry filters
  blanks), so it's one builder row plus relaxing the non-empty-subtype
  validation in `parseTypesParam` / `listCases` to the exact match
  `case_subtype = ''`.

## From the dark-button-state fix (2026-11-01) — deferred

- **Retire style.css's global dark `button` rule.** It flattens every button it doesn't exclude to `--surface`/`--text`, on all 15 pages that load the sheet. The 2026-11-01 fix excluded the controls that lost a selected state; the rule still erases non-state paint: `.ck-btn-alt` (checklist's amber note button) and the e-sign placement editor's `.pe-btn.pe-primary`, whose fill never shows in dark. Demoting it with `:where()` is not a one-line fix: `.pe-*` is a hardcoded light palette, so its buttons would turn bright in dark until the editor is tokenised. Selected states the sweep left alone because they still read: `.cat-form-card.active` and `.pe-tt.on` (box-shadow), `.pe-li.on` (bold), `.pe-bind.on` (its text changes).

## custom_code containment — what the child process does NOT close (2026-10-22)

Execution moved into a forked, scrubbed child (CLAUDE.md's invariant list has
the shape). That removes `process.env` — the DB credentials — from the escape
path and costs legitimate steps nothing, because all 97 live steps are pure
transforms (verified: none references `process`, `require`, `constructor` or
`global`; the one `process` hit is the word in a comment and the `require`
hits are English prose in string literals). It is **blast-radius reduction,
not containment**, and the difference matters for any decision that leans on
it:

- **The child keeps outbound network, so the instance metadata server is still
  reachable.** On Cloud Run that hands out a service-account access token,
  which is plausibly worth more than the database password already removed.
  `lib/customCodeHarden.js` refuses sockets, DNS and the `child_process`
  pivot from the module loader, which raises the cost but is monkey-patching,
  not a boundary — native bindings it does not cover remain.
- **The module-loader denial is BYPASSED, demonstrated 2026-10-22.** Under the
  exact preload, a probe obtained
  `process.getBuiltinModule('child_process').execFile` and
  `process.getBuiltinModule('fs').readFileSync` — the Node 22+ accessor, which
  never goes through `Module._load`. So `require` is closed and the capability
  is not. Evidence: `local/casey-code-investigation/report.txt`. Patching
  `getBuiltinModule` too would be another round of the same game; the
  conclusion is that monkey-patching is the wrong tool, not that it needs one
  more patch.
- **The real fix is a guest engine, and the first slice LANDED 2026-10-22**
  (Fred's go, same day): a `custom_code` step's config may carry
  `code_mode:'safe'`, which runs the body in QuickJS compiled to WebAssembly
  (`quickjs-emscripten`, `lib/safeCodeRunner.js`) inside the existing scrubbed
  killable child — no module loader, no Node objects, no fetch, no filesystem,
  no host callbacks, with time and memory limits and the same
  input/console/final-expression/`__cc`-transport contract as the vm path.
  The dispatch in `lib/job_executor` is the one choke point every execution
  path arrives at (workflow engine, test-step, scheduled jobs) and FAILS
  CLOSED: safe ignores the child-process flag, an unknown mode throws, and
  there is no caller-selectable fallback to Node `vm`. The 97 stored standard
  bodies are untouched (absent mode = standard). S2 (same day, Fred's ruling):
  SAFE steps are open to ALL staff — the `automations.manage` gate now covers
  only standard mode, on every code writer (the workflow step routes,
  test-step, AND `POST /scheduled-jobs` + `PATCH /scheduled-jobs/:id`, which
  S2 found entirely UNGATED — the scheduled-jobs writer had been missed by the
  original gate slice); both editors (workflows + scheduled jobs) grew a Mode
  picker, new steps defaulting to safe. S3 (same day): the first Casey
  authoring kind shipped — `job.code_safe.create.v1`, a one-time safe-mode
  scheduled job on the P1 card engine (ruling 13 in
  `ref/archive/ASK_CASEY_ACTIONS_PLAN.md` has the scope; workflow-STEP code authoring
  stays with A17.4c behind the A17 ladder). Remaining:
  migrating the 41 published standard steps, still blocked on **no `Intl`** in
  the QuickJS build (published wf27/33/49/50 use `Intl.DateTimeFormat`,
  wf27/45/54 call locale `Date` methods — supply date/locale values through
  inputs or a reviewed pure formatter, not an ad-hoc polyfill). `isolated-vm`
  remains the fallback engine if Intl ever matters more than avoiding a native
  dependency, and egress restriction on the child is the orthogonal mitigation
  that closes the metadata server for STANDARD mode.
- **The in-process code-body class is closed (2026-10-26).** Trigger rules
  (`node:vm`), email/phone ingest rules, both suppression services and hook
  filters/transforms (`new Function`) used to run stored `code` bodies in the
  MAIN process. They now run in the QuickJS guest inside the scrubbed child
  (`lib/guestCode.js`; CLAUDE.md invariant), with time, memory and
  concurrency limits. What remains is in "From the code-bodies guest-engine
  slice" below (the gates, and follow-ups).
- **The child-process flag now fails closed (2026-10-26).** `job_executor`
  used `cfg('custom_code_child_process') === '1'`, so a missing or blanked
  row silently ran every standard step on the in-process `vm` path. Now only
  an explicit `'0'` selects it. The legacy path itself still exists as the
  rollback lever; deleting it (and the flag) is the remaining step once Fred
  is satisfied the child has no rollback use left.
- **So "a code step is harmless by construction" is NOT true today**, and no
  authoring decision should be justified by the child boundary alone. The
  honest claim is that the worst case fell from "the database" to "whatever an
  escaped script can reach over the network from this instance".
- The parent's kill timer (`CUSTOM_CODE_KILL_GRACE_MS`) is a backstop with no
  behavioural test: nothing reachable from the sandbox today can outlive the
  vm timeout, so only the option value is asserted. If an async escape ever
  becomes reachable, that timer is what catches it and it should get a real
  test then.

## From the code-bodies guest-engine slice (2026-10-26) — deferred

- **Relax the hooks `automations.manage` gate — Fred's decision.** Hook (B5)
  filter and transform bodies run in the QuickJS guest, the boundary that
  opened SAFE `custom_code` steps and trigger / ingest code bodies to all
  staff. But a hook transform can still read inbound headers and an `http`
  target can still send data out — opening hooks is a data-flow decision,
  not only a sandbox one.
- **test-match's syntax pre-check still uses V8's parser** (compile-only
  `new Function`, never called) because its error text is pinned by
  `tests/fixtures/ingestRuleTestRoutes.golden.json`. Switching it to the guest
  parser changes that text — re-record the golden deliberately when doing it.
- **One fork per code call (~40 ms locally, ~85 MB RSS per child).** Fine at
  today's volume (a handful of calls per inbound event, capped at 4
  concurrent children). If volume grows, a warm child that runs each body in
  a fresh QuickJS runtime is the next step — not in-process QuickJS, which
  would put a runaway back on the event loop.

## From the Ask Casey arc — P5 ledger follow-ups (2026-10-22)

- **`assistant_action_ledger`** went with the other two `assistant_*` tables at
  Casey v2 S6c (2026-11-30). The `request_idempotency` age sweep below stays
  open on its own.
## From the Casey automation-authoring planning session (2026-10-22) — native-side

(The slice plan is A17/A18 + P11-P13 in `ref/archive/ASK_CASEY_ACTIONS_PLAN.md`. These
are canonical defects and gaps that session measured; none is a Casey slice,
and the two marked LIVE BUG are worth landing whether or not A17 ever ships.)

- **A staff JWT can obtain server-side code execution through the ordinary
  workflow editor.** `lib/job_executor.js` runs a `custom_code` step as
  `new vm.Script(code).runInNewContext({input, console}, {timeout})`, and
  Node's `vm` is not a security boundary: `input` is a host-realm object, so
  `input.constructor.constructor('return process')()` hands back the real
  `process` with a working `mainModule.require`. Verified empirically against a
  replica of that sandbox (2026-10-22): `{reached:"object", pid:true,
  canRequire:"function"}`. From there `process.env` carries the database
  credentials, so a code step bypasses the report validator's table allowlist,
  the `yc_report` least-privilege grants and the SENSITIVE-table gating the
  access-control arc built. Practically this is held by trust in eight
  employees rather than by a boundary, and it has been true since code steps
  shipped — a trust-boundary fact to decide about, not an incident.
  Proportionate options, cheapest first: (a) gate the `custom_code` step
  **type** behind `automations.manage` — which already exists, is described as
  covering workflows, and is held by `admin`/`it`/`su`, two of eight users —
  leaving the other step types open; (b) additionally refuse the type for
  machine keys; (c) replace `vm` with a real isolate if code steps ever need to
  be authored by anything but a trusted human.

  Two things make the gate harder to scope than one line. **The shortest path
  to execution is not the editor**: `POST /workflows/test-step`
  (`jwtOrApiKey`, `dry_run` defaulting to **false**) runs a step straight from
  the request body — no workflow id, no save, no publish, nothing persisted
  beyond logs — and accepts `custom_code`. A gate on the step-writing routes
  alone would miss it entirely. The writers to cover together are
  `POST /workflows/:id/steps`, `POST /workflows/bulk`, `PUT` and `PATCH
  /workflows/:id/steps/:stepNumber`, `POST /workflows/:id/duplicate` (it can
  move an existing code step into a workflow with a broader trigger), the
  version-materialization insert, and `POST /workflows/test-step` — a gate on
  one of those is a gate on none of them. Proven again by safe-mode S2
  (2026-10-22): `POST /scheduled-jobs` and `PATCH /scheduled-jobs/:id` also
  take a custom_code payload into the same executor and were NOT covered by
  the original gate slice — closed in S2 with the same policy (safe open to
  all staff, standard behind the capability).

  One scoping detail for whoever builds it, verified 2026-10-22: the
  save-time `type`-key guard lives in `validateInternalFunctionConfig`, which
  only the four step-writing routes call (`POST /workflows/:id/steps`,
  `POST /workflows/bulk`, `PUT` and `PATCH .../steps/:stepNumber`). Two paths
  insert into `workflow_steps` **without** it — `ensureDraft`'s draft fork and
  `POST /workflows/:id/duplicate` — because both copy existing rows. Harmless
  today (no stored row carries the key, and `b087fa5` makes a stored one inert
  at dispatch), but a gate keyed on `step.type` has to re-check those two, which
  is the same bypass shape as the config override itself.

  **And the gate is an authoring control, not containment.** It limits who can
  INTRODUCE a code step, not who can run one: `POST /workflows/:id/start` is
  `jwtOrApiKey` too, and every trigger, hook and ingest path starts workflows
  whose code steps already exist. Containment means a real sandbox (an isolate
  or a separate runtime) or retiring `custom_code`. The gate should not be
  mistaken for a fix. This finding is why A17 refuses to let Casey compose
  code at all.
- **LIVE BUG — a `type` key inside a sequence `action_config` redirects the
  step.** `sequenceEngine.executeStep` builds `jobData = { type:
  'internal_function', ...resolvedConfig }`, so the spread wins:
  `"type":"custom_code"` runs `vm` code and `"type":"webhook"` takes
  `job_executor`'s webhook path, on a step whose `action_type` says `sms`.
  `validateStepConfig` blocks neither. Not an escalation today (staff can
  already author `custom_code` workflow steps) but it voids the `action_type`
  enum's apparent guarantee and any "author only sms steps" contract. **FIXED** in
  `b087fa5`: `type` is pinned last in all THREE
  dispatch payload builders — sequence engine, workflow engine, and
  `POST /workflows/test-step` — and both save paths refuse the key. The first
  instance was fixed alone; the other two came from grepping the pattern.
- **LIVE BUG — the sequence resolver substitutes unescaped values into JSON.**
  `executeStep` does `JSON.stringify(action_config)` -> `resolverService.resolve`
  -> `JSON.parse`, and `replacePlaceholders` writes `String(value)` straight
  into the JSON text. A resolved value containing a double quote breaks the
  parse; the catch leaves the step running with its config **entirely
  unresolved**, so a client SMS or email body goes out full of literal
  `{{...}}`. Measured 2026-10-22: no `contacts` row currently holds a quote in
  `contact_name`/`contact_fname`/`contact_lname`, and live active templates do
  interpolate exactly those fields — so this was unexploded, not safe. **FIXED** in
  `b087fa5`: `resolve()` takes an opt-in
  `escape:'json'` that both serialized-config call sites pass, and plain-text
  callers are untouched.
- **A route-harness test for the SEQUENCE `type`-key guard.**
  `tests/workflows.codeStepGate.test.js` now pins the workflow half by request
  on both POST and PATCH; `routes/sequences.js` `validateStepConfig` is still
  source-asserted only. Same harness idiom applies when a sequence route next
  needs touching.
- **Registry primitives would absorb about half the 41 live code steps.**
  Measured 2026-10-22 across the published versions: 8 bodies are under 400
  bytes and 20 under 1 KB, only 2 touch `next_step`, while 22 build HTML, 17
  munge strings, 17 iterate and 12 do date work. Reading them, the same helpers
  are duplicated verbatim across workflows — a null-safe string coalesce
  (`String(v==null?'':v).trim()`, with `'null'`/`'undefined'` mapped to empty)
  recurs in wf28/37/47 and more, and an identical `MM/DD/YYYY` +
  `YYYY-MM-DD` parser appears in wf23 and wf25 character for character. Others
  are one-liners wearing a code step: "Map template → chapter" is a 236-byte key
  map, "Split docs_missing into a list" is split/trim/filter, "rounds++" is a
  counter. Candidate primitives, roughly in value order:
  1. a **template renderer** — the biggest win, because 22 of 41 are composing
     email or notice bodies in code, and they do so largely because workflow
     templating has NO modifiers and blanks unresolved tokens silently
     (`{{x|default:y}}` resolves to `''`), so there is no declarative way to
     build a body today;
  2. a null-safe coalesce/trim;
  3. a date parse/format/shift (the `shift(input.filed, 14)` pattern);
  4. a key-map lookup;
  5. a list split/trim/filter.
  Worth doing on code-quality grounds alone — testable, explainable, no sandbox
  involved — and it shrinks the attack surface of the vm escape as a side
  effect. It does NOT retire `custom_code`: the remainder is genuinely bespoke
  (wf27's 19.5 KB formatter, the 7-way Clio command router, the multi-field
  e-sign reshaping), so the execution-boundary question stays live either way.
- **The native automation editors send no optimistic-concurrency token.**
  The WORKFLOW step-mutating routes take an optional `expected_base`
  precondition since A17.4 (2026-10-24), `POST /workflows/:id/publish` since
  A17.6 (2026-10-25: `{draft_version, step_count, draft_fingerprint}` — the
  whole-draft hash — refused as a structured 409 inside the publish
  transaction), the five SEQUENCE step-mutating routes since the P11
  sequence half (2026-10-26, `lib/versionDiff.sequenceStepFingerprint`), and
  `POST /sequences/templates/:id/publish` since A18.3 (2026-10-28, same shape;
  the fingerprint is `sequenceDraftFingerprint`, which also covers the draft's
  template condition). Only Casey's cards send it. Neither native editor
  (workflow or sequence) SENDS the precondition yet, so human-vs-human stale
  writes and review-then-edit publishes remain possible there until it does —
  wiring the editors to send it (build it from `draft-diff` / `GET
  …/templates/:id` when the publish modal opens) is a small native slice.
- **Automation publish is not a param-validation authority.** Step saves are:
  the workflow half closed with A17.4 (unknown `function_name`, undeclared
  param keys, `params: null`, `error_policy` shape/strategy refused at save),
  the sequence half on 2026-10-26 (`sms`/`email`/`task`/`internal_function`
  steps: missing / unknown / workflow-only `function_name`, undeclared keys,
  `params: null`, required params). Still open: publish (both engines) re-runs
  shape / branch-target / `validateStepConfig` checks but never params or
  function existence, so a draft step whose function was renamed after it was
  saved publishes clean; and sequence `error_policy` is unvalidated at save
  (the engine treats any strategy other than `abort` / `retry_then_abort` as
  ignore — live rows hold `ignore`, `retry_then_ignore` or NULL).
- **`POST /executions/:id/resume` is neither state-guarded nor atomic.** It
  refuses only `active|processing|delayed`, so `completed` and `held`
  executions are resumable; it never checks `workflows.active`; and a plain
  SELECT is followed by an unguarded `UPDATE … SET status='active'`, so two
  concurrent resumes both pass. Casey's A17.8 excludes resume until this is
  fixed.
- **`DELETE /workflows/:id` cannot delete a workflow that ever ran.**
  `fk_workflow_executions_workflow` is `ON DELETE RESTRICT`, so the delete
  rolls back as a 500 — the route comment claims executions are kept for
  history. It also checks no hook target, trigger-rule action, sequence step or
  form definition that references the id.
- **`scheduleStepJob` is check-then-insert with no unique index on
  `idempotency_key`.** Two concurrent schedulers of the same
  `seq-<enrollment>-step-<n>` key can both insert. (The enrollment-level
  gaps — idempotency, the duplicate-guard race, the first-step scheduling
  wedge, bare-500 errors — were fixed natively in A18.4a; see
  `ref/archive/ASK_CASEY_ACTIONS_PLAN.md` A18.4.)
- **The enroll fence assumes the pool.** `_enrollWithTemplate`'s GET_LOCK is
  released before a caller-owned transaction would commit, so a caller that
  passed a transaction connection would get a narrowed race, not a closed one.
  No caller does today; an enrollment inside a transaction would need the lock
  held to COMMIT, or a unique functional key over the active rows (a schema
  change).
- **Sequence step firing can re-send.** `executeStep` has no "already sent this
  step" check and `recoverStuckJobs` returns a job sitting in `running` for
  over 15 minutes to pending, so an SMS or email can go twice. Only
  `start_workflow` steps are retry-safe
  (`findPriorStartWorkflowResult`).
- **Trigger rules have no draft, version or history model.** Edits are live on
  save, `updateRule` DELETEs and reinserts every action row with new ids,
  `match_config`/`transform_config` structure and `code` syntax are
  unvalidated, target workflows/templates are not checked for existence or
  publication, there is no row lock, and replay re-dispatches with no
  idempotency (the stale sweep can dispatch a rule's actions twice). Giving
  trigger rules the workflow/sequence draft-publish model is the native arc
  that would unblock Casey authoring them at all.
- **`workflow_execution_steps` under-records.** `attempts` is never written
  (always 0), the enum's `skipped`/`delayed` values are never used, and
  `executeStep` hardcodes `success: true` on any non-throwing return — so a
  function returning `{success:false}` (12 sites in `esign.js`, `reports.js`,
  `system.js`) is stored as a success row with the failure inside
  `output_data`.
- **Most definition pages are not on the sync bus.** Trigger rules, booking
  views, availability and tasks are (2027-01-01, `YC.refetchOn`). Workflows,
  sequences, enrollments, scheduled jobs, hooks, ingest rules, landing pages,
  redirects, campaigns, form templates, reports, e-sign templates and system
  alerts are not in `yc-sync.js` MATCHERS, so a write by Casey or another tab is
  silent to an open page, a contact's Automations tab included. Each needs a
  matcher and one `YC.refetchOn` line in its page.

## From the Ask Casey arc — A20.0/A20.1 ingest reads (2026-10-26)

Found while building Casey's ingest-rule read surface (plan A20). None is a
Casey slice. (The first one filed here, ingest `code` running in the main
process, was resolved by the code-bodies guest-engine slice, 2026-10-26; the
`updated_at`-is-not-an-edit-stamp one by A20 slice 1, 2026-10-27 —
`definition_updated_at` + the change log, with the landmine in both columns'
COMMENTs.)

- **The native ingest tester skips `evaluateRules`' email `body` derivation.**
  `evaluateRules` (and `evaluateSuppressions`) set `body = text || html || ''`
  before matching; test-match / test-transform evaluate the fetched envelope
  as-is, and a full-fidelity row's envelope is the wire object, which has no
  `body` — so a `body` condition tests false on exactly the rows where
  production matches it (pinned as found: `tests/ingestRulePreview.routes.test.js`
  golden "body condition window"). `ingestRulePreviewService.productionEnvelope`
  holds the derivation — kept at Casey v2 S6d-1 (2026-11-30) for this fix, with
  NO reader until it lands (Casey v1's preview kind was its reader); the route
  adapters do not use it, to keep the golden. Fix: use `productionEnvelope` in
  `testMatch` / `testTransform`, and refresh the golden.
- **No route or screen reads the ingest rule change log** (A20 slice 1,
  2026-10-27). `{email,phone}_ingest_rule_changes` is written on every real
  rule / action change; Casey v1's `automation.definition` read the latest five
  as field-level `change` rows (A20.2) until S6 — since Casey v2 S6d-1 nothing
  reads them at all; a v2 reader would be `sql_read` over the tables, or an
  editor panel.
  There is still no native read route: an editor "History" pane with a
  "restore this version" action would make the revert a click. Gate: RULED
  (Fred, 2026-10-27) — the log is readable by all staff, like the rules. No
  retention needed at ~10 edits/month.
- **A throwing ingest match is fail-quiet.** It is a console warning only —
  no execution-row warning, no metric, no alert — where the trigger engine
  records the same case (AI_CONTEXT §26). A rule that silently throws on every
  message looks like a rule that never matches; consider recording it in
  `_parse_warnings` and an outcome the alerting sweep already watches.
- **Ingest draft preview.** The preview kind evaluates stored rules only;
  A20.2 did without one (a Casey-created rule is stored inactive, so it can be
  previewed at once). A preview of an UNSAVED edit to an ACTIVE rule ("this
  change would have matched N of the last 40 messages") would sharpen A20.3's
  card; its conditions/mapper are regex-free by construction, so the ReDoS
  question is already answered for Casey's drafts.
- **Run hookFilter `matches` and the mapper `regex:` transform on V8's linear
  engine** (A20.2, 2026-10-27). Both compile `new RegExp(pattern)` on the
  backtracking engine, in-process, for every inbound message (ingest), hook
  event and trigger — a pathological pattern any staff member can save blocks
  the event loop per message (CLAUDE.md: validator regexes stay linear). CTA
  input patterns already use the `l` flag (`services/ctaService.js`
  LINEAR_RE, enabled by the Dockerfile CMD flag). Measured: the 44 live ingest
  `regex:` descriptors all compile under `l`; hook / trigger / suppression
  patterns not yet measured. Until then Casey writes no new pattern
  (preserve-only).

## From the Ask Casey arc — A14 direct sends (2026-10-27) — deferred

- **MMS media and scheduling a TEXT — native route first.** Email attachments
  and scheduled email sends shipped: native 2026-11-16 (hub-send extras,
  `ref/MAILBOX_SYSTEM_DESIGN.md` §4.2), the Casey shape the same day (A14Y:
  `email.send.v1` `attachments` from cited `documents` rows, `send_at` →
  `POST /api/mail/send/schedule`; plan doc A14 "Released 2026-11-16"). What
  the phone hub still lacks (and so no Casey card can propose): MMS media
  (no native MMS send) and scheduling a text (nothing schedules an SMS). A
  native phone-hub feature comes first. (The v1 send cards went at S6.)
- **No `yc-sync` matcher for either send route** — an open Comms /
  Communications view does not hear a send from another frame (human or
  Casey); the record arrives later via the provider echo / mail ingest.

## From the Ask Casey arc — A17.7 workflow start (2026-10-28) — deferred

- **Native x-api-key starts send no `Idempotency-Key`** (the editor's Run
  button does since 2026-11-09): a retried API start still creates two runs
  unless the caller sends one (scope `workflows.start`).

## From the Ask Casey arc — A17.4a/b query_db and webhook steps (2026-11-15) — deferred

- **The native editor still saves any query_db structure.** Casey's
  normalizer builds and checks `select` / `where` / `join` field by field, but
  `__meta` still declares them as untyped arrays, so a human-saved step is
  validated only when it runs (a misspelled column fails the run). The P11
  alternative the plan named — an element schema in `__meta` — would close the
  human path too.

## From the Ask Casey arc — A18.4b sequence enroll (2026-10-28) — deferred

- **E-sign pointer for the other direct enroll callers.** A18.4d makes `POST
  /sequences/enroll` write `signing_requests.seq_instance_id` for an
  e-sign-scoped enroll (or cancel it), but the `enroll_sequence` internal
  function and hook / trigger enroll targets (`lib/actionDispatchers.js`) call
  the engine directly: a `signing_request_id` handed to them still enrolls with
  no pointer, so the document's completion never cancels that chain (only an
  `esign_remind` step's lazy cancel, and only of the pointed enrollment).
  Moving the write-back into a shared helper they all call is the fix; whether
  any live workflow / hook passes one was not measured (A18.4d had no read-only
  key).

## From the Ask Casey arc — A11.1 case folder relink (2026-11-03) — deferred

Released 2026-11-15 (A11.1X, Fred: "release means allow"; plan doc A11.1
"Released"): free-typed folder paths (proved by the typed `document.folder`
read, with a NOT A CANDIDATE danger line), dismiss / undo-dismiss
(`case.folder.dismiss.v1`, one case per card) and a single-case undo of the
LATEST re-link (`case.folder.relink.undo.v1`, through the same route) — the
v1 cards went at S6, the routes stay. Still deferred:

- **Bulk anything — NEVER.** The route header: "a bulk verb would exist to save
  eight clicks and would be the single most dangerous button in the app." That
  covers a bulk undo too, and the dismiss route's array form stays the
  PANEL's ("Dismiss all" over its own queue) — a bulk dismiss from a Casey
  card would be a bulk re-link's ask in disguise.
- **Native gaps found while tracing (not Casey's):**
  - The panel lists only its QUEUE (a cached folder resolving cleanly and no
    attributed document): a case with no `case_dropbox` at all (the 15 cases
    with a blank status, 2026-11-03) or one whose documents are already
    attributed has no screen to claim a folder from, though GET
    `/api/documents/relink/:caseId/candidates` answers for any case. Casey's
    card is today the only UI that reaches them.
  - The panel's confirm says "N documents will appear on this case" from the
    candidate's `files` — which counts files under nested case folders and
    files already carrying another case's sync link, neither of which attaches
    — and does not mention the detach. The Casey card predicts both.
  - case.html embeds the Dropbox panel once at load (`loadIframes`): the new
    `case:<id>` `{case_dropbox}` message merges the value into the page, but the
    embed keeps showing the old folder until the case is reopened.

## From the Ask Casey arc — A13 mail triage (2026-11-02) — deferred

Released 2026-11-16 (A13X, Fred: "release means allow"; plan doc A13
"Released 2026-11-16"): **bulk read** (`mail.read.bulk.v1` — the cited
messages with their copies, or a whole mailbox / view with the count predicted
by `countMarkRead`, markRead's read-only twin) and **unlinking** (the native
`DELETE /api/mail/messages/:id/case-link` + `mail.case_unlink.v1`; the hub's
log line gained Unlink) — the v1 cards went at S6, the routes stay. Moving a message to another case was a disclosed move
since 2026-11-11. What is left, and why:

- **SMS / call triage.** The phone hub has no read-marking and no case-link
  route (phone_event_log rows join a case only through their log row's
  about-link); a canonical route comes first.
- **Drafts.** No draft operation exists in the mail or phone hub (the comms
  composer keeps unsent text in the page only). A server-side draft store is
  a YisraMail / comms decision before it is a Casey card.
- **Flags (flagged / answered), archive, delete** — the hub writes no IMAP
  flags (read state is YisraCase's own, shared, never `\Seen`); nothing to call.
- **Reading an HTML-only body.** `mail.message` returns body_text only; the
  worker's derived text (`emitText`) could serve HTML-only mail, behind the same
  untrusted-sender note.
- **Bulk UNREAD** — the hub has no route (Mark unread is one message); the
  bulk card only marks read. **A whole-mailbox bulk read past 500** in one
  card — `MAIL_BULK_ALL_MAX`, what the browser's page walk can re-count; the
  hub's own Mark all read has no cap.
- **The bulk marker and the open conversation.** A `mail:bulk` announcement
  (the `{all}` form, or more than 50 ids) re-reads the hub's list and counts
  but not the open conversation's cards — which copies were marked is not
  said; they repaint on the next open. The `{all}` form could answer ids up
  to a bound like the `{ids}` form does.
- **Native gaps found while tracing (not Casey's):**
  - `log.log_message` is `varchar(10000)` but `caseLink` (and the ingest
    pipeline's `_bodyForLog`) caps the text at 50,000 characters: under the
    relaxed sql_mode the column keeps the first 10,000 silently. The full text
    rides in `log_data` (TEXT, 65,535 BYTES): a long non-ASCII body overflows
    it and is cut mid-JSON — `JSON_VALID` 0 — measured on MySQL 8.4
    2026-11-02. The A13 card discloses both; the cap should follow the columns.
  - `getMessage`'s `case` is the stamped log row's only (`caseOf`), while
    `log_status` resolves copies and other sources — two answers to "which case
    is it on" in one payload.
  - POST `/api/log` and PUT `/api/log/:id/about` announce nothing on the sync
    bus, so a Comms tab never hears a note or a case tag written elsewhere
    (the mail hub's own unlink does announce since 2026-11-16).

## From the Ask Casey arc — A12 / A12.2 / A12.3 / A12.4 forms (2026-11-02, 2026-11-11) — deferred

Draft discard, PDF filing and appointment-linked forms shipped in A12.2,
submitting a stored draft in A12.3, and a template's publish, visibility,
version restore and delete in A12.4 (ref/archive/ASK_CASEY_ACTIONS_PLAN.md A12.2–A12.4).

- **Template editing and creation** — released 2026-11-16 (A12X) as
  FIELD-LEVEL cards (one field added / changed / removed per card, the title,
  a create from a reviewed field list — ref/archive/ASK_CASEY_ACTIONS_PLAN.md A12.4
  "Released 2026-11-16"). Still the form builder's, each with its reason:
  - **a form_key rename** — the key is the name every stored reader carries
    (`/f/<key>`, workflow / pipeline / portal definitions,
    `form_submissions.form_key`); a rename breaks each silently, and the
    route refuses it once published or used;
  - **a field rename** — a REMOVED plus an ADDED field to the published
    schema (the version bumps, stored answers under the old name stop
    showing, every condition naming it breaks); two cards instead;
  - **authored keys** — `code`, `hooks`, `css`, embed / content items and
    their `src` / `href`, a `$load` prefill or options source: they run,
    embed or load in every staff browser; the builder's form_dev gate
    governs them and Casey never writes them;
  - **the layout and settings** — sections, rows, tabs, chapters, `layout`,
    `onSubmit`, `endpoints`, `external`, `derive`, `link_type`, a repeater
    section itself (adding or removing one), a cascade-remove of the
    conditions naming a removed field (the card refuses and names them
    instead), and a create of more than 40 fields.
- **A save precondition** — `PUT /api/form-templates/:id` takes no expected
  hash; the A12X card's click-time re-reads (the precheck's and, since A12Y,
  the builder's own before it re-applies the operation) are its only freshness
  checks (a save between the builder's read and the PUT is not caught; the
  form builder has the same gap).
- **A publish precondition** — `POST /api/form-templates/:id/publish` takes no
  expected-draft token (the workflow publish route's P11 `expected_base`), so
  a draft saved between the A12.4 card's click-time re-read and the POST
  publishes unreviewed. The builder has the same gap between its confirm and
  its POST.
- **Native gaps found while tracing (not Casey's):**
  - POST `/api/forms/draft` defaults `schema_version` to 1 when the body omits
    it, and maps every failure but its precondition's 400 / 409 to 500 (no 400
    for a malformed `data`).
  - `linkSubmission`'s log entry says "linked … from the Form Inbox" whoever
    calls it.
  - POST `…/pdf/file` is not announced on the sync bus (no matcher; the new
    document reaches a Documents tab on refresh).
  - Nothing records that a submission's PDF was filed (no column on
    `form_submissions`, no link from `documents`): a re-file is caught only by
    the "(#id)" in the default file name, and not at all under a custom name.
  - `formPdfService.renderSubmissionPdf` throws plain Errors for a draft and a
    bad id, so POST `…/pdf/file` and GET `…/pdf` answer 500 where a 400 is
    meant.
  - The D1 public draft GET returns whatever draft row exists for (form, case)
    — a staff draft included — to whoever holds the case link (the accepted
    D1 trade; worth a line in the form builder's server-drafts toggle).

## From the Ask Casey arc — A7 groups B/C case fields (2026-11-09) — deferred

- **Native gaps found while tracing (not Casey's):**
  - `PATCH /api/cases/:id` checks no width (the two docket columns excepted
    since 2026-11-09): relaxed sql_mode stores any over-width varchar cut
    short and answers 200 (pinned for case_caption in
    `tests/caseyCaseFields.mysql.test.js`). Every writer but the forms'
    maxlength is exposed; refuse over-width in updateCase from
    information_schema's CHARACTER_MAXIMUM_LENGTH.
  - The route maps updateCase's own refusals `blocked columns: case_id` and
    `invalid column name` (plain Errors, no `err.status`) to 500 — a caller
    cannot tell them from a failure. Give them `status = 400`.
  - A raw `case_trustee` write leaves `case_341_link` on the old trustee's
    meeting link: only the Case Details form re-points it (client-side
    `onTrusteeChange` from the trustee roster), so court email, workflows and
    any API writer leave the client's 341 card linking to the previous
    trustee. Re-point it server-side next to the trustee link re-resolution.
  - Nothing server-side guards `case_341_current` / `341_appt_id`: the
    generic PATCH writes them, though apptService is their declared single
    writer and the portal shows the date.
  - `domainEvents.buildChanges`' `_diffNorm` reads a datetime-local value
    (`2026-12-01T09:30`) as `2026-12-01 09:30` and the stored DATETIME as
    `2026-12-01 09:30:00` (or a bare date at midnight), so re-sending an
    unchanged `show_cause` reports a phantom change — in `changes` and in
    `case.updated`.

## From the Ask Casey arc — A7c docket adopt (2026-11-02) — deferred

- **Native gaps found while tracing (not Casey's):**
  - The route's adopt-only guard compares in JS (exact), its collision guard
    in SQL (general_ci): a value differing from the case's own stored number
    only in capitalisation is refused as a "replacement".

## From the Ask Casey arc — A11 / A11.2 documents (2026-11-02, 2026-11-11) — deferred

Share and unlink shipped as A11.2 (ref/archive/ASK_CASEY_ACTIONS_PLAN.md). Register by
external id, generate and the sync roots shipped as A11X (2026-11-17, Fred:
"release means allow"; plan doc A11 "Released 2026-11-17"): the
`document.folder` read lists a folder's entries with their Dropbox ids, so a
register card cites the file's entry row; the generate card predicts the
filing ladder read-only through `filePlacementService.describePlacement`; the
(Casey v1's sync-root cards and their switch went at S6, 2026-11-24; Casey v2
proposes the routes as cards.) Still deferred:

- **Status changes, replacement and deletion** (PATCH {status} — delete /
  restore / missing) — no screen offers them: the Documents page's edit dialog
  sends title / type / tags only, and the Dropbox sync owns the status (a file
  deleted in Dropbox becomes deleted after the grace window, active again if it
  reappears). `status` stays refused by name; a card would be the first writer
  of a value only the sync sets today.
- **Unlinking a link type other than case / contact** — no screen makes one
  (the route accepts any type from an API caller); the Links dialog unlinks it.
- **Native gaps found while tracing A11.2 (not Casey's):** the share route
  never looks at the document's status (a deleted document reaches Dropbox and
  fails there); once a link is stored, the Documents page's Copy public link
  button copies it without asking Dropbox again, so a link revoked in Dropbox
  stays stored and copied (dead) until a share card replaces it; no screen
  revokes a link.
- **Native gaps found while tracing (not Casey's):** the link route links a
  deleted or missing document; it accepts relation `path` from any caller —
  and the attribution sweep (`documentSyncService.attributeUnlinked`, the
  re-link `_attributeUnderFolder`) anti-joins on `relation = 'path'` without
  `created_by IS NULL`, so a person's "path" link to the wrong case stops the
  sync ever attributing the file (the reconciler, by contrast, checks
  `created_by`); it answers a case-folded repeat as success. No native UI
  sends a relation today, so only API callers reach the second.

## From the Ask Casey arc — A10 checklists (2026-11-01) — deferred

- **Native: POST `/checklists/upsert-items` is not one transaction** (found
  building A10X's upsert card). It finds or creates the docs list, then deletes
  and inserts item by item on the pool, so a failure partway leaves some items
  replaced and others not (Casey's card warns NOT ONE STEP and reads a failure
  as possibly part-applied). It also reads the existing items once, unordered:
  two new items with one 22-character prefix are both inserted, and a prefix
  matching two existing items drops whichever the read returns first (the card
  refuses both shapes). A `withTransaction` span (retries 1 — the emit is
  already post-response) and an `ORDER BY id` would make it atomic and
  deterministic.
- **A native reorder control.** The atomic route exists (A10X: PUT
  `/checklists/:id/items/order`, one transaction, 409 on a stale set) and Ask
  The route has no UI caller since S6 (Casey v1's reorder card was it; a Casey
  v2 card can propose it); checklistView.html still has no drag handle or move
  buttons. A board control would call the same route.
- **Sync gaps left on the native side.** Every list and item write a page
  makes is on the bus (`checklist:<link_type>:<link>`) — POST
  `/checklists/upsert-items` since A10X (v1's upsert card, now gone, and the sending
  form's own browser call; server-side callers still announce nothing, as no
  server write does) — except a write to an UNLINKED list, which has no record
  address (checklistGetter fails closed). The global board's Mine and Unlinked views iframe `checklistView.html` and
  inherit that page's `checklist:*` subscriber; its **Browse** view
  (`checklistsView.html`'s own `browseRow` renderer) subscribes to
  `checklist:*` itself since 2026-11-11 (first page re-read; an open row's
  editor iframe and a hidden page park the refresh and flush on Back /
  visibilitychange).
- **The docs predicate's title fallback.** `portalDocsService.listDocs`,
  `_caseItemMap` and the public docs GET still match `title = 'Docs Needed'`
  (a transition fallback for untagged rows) and, unlike upsert-items, do not
  filter `kind = 'checklist'`. Dropping the title arm once every case docs list
  is tagged (the route comment's own condition) would let Casey's refusal
  narrow to the tag.

## From the Ask Casey arc — A9 pipeline transitions (2026-10-29) — deferred

- **Native: the case page's Advance and the board's drag do not warn on unmet
  requirements.** Only Casey's cards refuse them; the native confirm says
  "Move this case to X?" with no mention of open required steps. A warning
  (or a gate) in the native confirm is a product decision.
- **Native: `GET /api/cases/:id/pipeline?requirements=1` with a mis-cased id
  returns the stages with EMPTY requirements** (A9.2 worker, 2026-11-09):
  getPipeline finds the case case-insensitively but keys its steps by the id
  it is given. Casey's read passes the stored id; a direct caller with a
  mis-cased URL reads a stepless pipeline. Resolve the stored id first.
- **Native: a read-only View-as session gets 403 `view_as_read_only` on POST
  `/api/assistant/execute`**, so Casey cannot even READ under it while the GET
  routes it mirrors still answer (observed in code by the A9.2 worker, not
  tested).

## From the Ask Casey arc — A8 case-contact membership (2026-10-28) — deferred

- **Native sync-bus gap: an open contact page never hears a membership
  change.** The case-contact routes (POST / PATCH / DELETE
  `/api/cases/:id/contacts`) announce a `case:<id>` marker only; contact.html
  subscribes to `contact:<id>` alone, so its Cases list shows the old
  membership until a reload — for the case page's own Modify dialog and the
  Casey card alike. Also announcing `contact:<contactId>` (the id is in the
  URL for PATCH/DELETE, in the body for POST) is a canonical bus change.
- **The native PATCH `/api/cases/:id/contacts/:contactId` guards nothing.**
  Raw SQL in the route (no service): it does not validate `relate_type`
  (relaxed sql_mode stores a non-enum value as ''), emits no domain event (a
  rule on `case.contact_linked` never sees a role change), answers 500 for a
  no-op (the update trigger sees the row itself) and for any pair holding two
  rows. A `caseService.updateCaseContactType` with the add's validation and a
  `case.contact_role_changed` event would end all four.
- **No native primary / last-contact / portal rule.** The case page lets
  staff demote a portal user (any `portal_access_log` row — Casey's
  definition) below Secondary, leave a case without a Primary,
  or remove its last contact; only Casey's cards refuse these. A native guard
  (or at least a warning in the Modify dialog) is a product decision.
- **Two-row pairs.** The UNIQUE key is (case, contact, type), so the native
  POST stores a second row for a contact already on the case under another
  type, which the PATCH can then never change. Casey refuses both; how many
  live pairs hold two rows is unmeasured (`SELECT case_relate_case_id,
  case_relate_client_id, COUNT(*) FROM case_relate GROUP BY 1,2 HAVING
  COUNT(*) > 1`).

## From the Ask Casey arc — A7 group A case/contact notes (2026-10-28) — deferred

- **Native note-length limits disagree with the route.** The route caps
  `case_notes` / `contact_notes` at 10,000 (`lib/noteLimits`), but
  `public/forms/casedetails-bk.html` gives `case_notes` `maxlength="5000"`,
  `public/forms/casedetails.html` gives it `65535`, and
  `public/forms/contact-form.html` gives `contact_notes` `maxlength="1000"`.
  A longer note saved through the case Overview, checklistView's pinned card
  or a Casey card shows in those forms but cannot be extended there by typing.
  One limit, read from the same constant, would end it.

## From the Ask Casey arc — A6 contact relations and roles (2026-10-28) — deferred

- **Symmetric reverse race.** `contactRelationService.createRelation` refuses
  the reverse of a SYMMETRIC type with an application-level SELECT, not a key,
  so two concurrent creates of (A,B,spouse) and (B,A,spouse) can both store.
  A generated canonical-pair column (`LEAST`/`GREATEST` of the ids, for
  symmetric types) with a UNIQUE key would close it for every caller.

## From the Ask Casey arc — A16 report drafts (2026-10-27) — deferred

- **The Reports AI author's prompt still says SSN and DOB are "forbidden
  outright"** (`lib/aiPrompts/reportBuild.js` refusal list) — stale since the
  2026-09-24 ruling, and now contradicted by ruling 2 of 2026-10-27 (last-4 by
  default, full when asked). Left unchanged: changing what the Reports Ask box
  writes is outside A16.
- **Reports does not report its open record to the workspace URL.** The
  `reports.report` destination hands `report~<id>` down, but `reports.html`
  never calls `ycSubTab.leaf.report`, so a reload does not reopen the report
  and the assistant's workspace context cannot name it.
- **Preview masking is by column origin plus a full-read rule.** A direct
  `contact_ssn` / `contact_dob` column is masked whatever its alias; when the
  SQL reads either in full, expression columns are hidden and SSN-shaped cells
  masked. A derived-table column that MySQL reports with the derived alias as
  its origin falls to the shape mask only. The definition itself is never
  masked — by design.

## Recipient opt-out (ruling 2026-10-27) — follow-ups

- **Portal login PIN is exempt by design** (`portalAuthService`: the client
  typed that destination seconds ago and asked for the code; refusing locks
  them out of the portal). Confirm.
- **Appointment confirmations skip silently-ish.** A staff-ticked
  confirm SMS/email to an opted-out recipient is skipped with a log line only;
  the appointment form could show the opt-out next to the confirm boxes.
- **Sequence preview** (`previewEnrollmentSteps`) does not flag a step that
  would skip for opt-out.
- **Sending forms:** declining the opt-out confirm aborts the rest of that
  action's recipients — the page's existing any-error-aborts-the-action
  loop. Per-recipient error handling would fix both.
- **Not gated on purpose:** e-sign reminders / requests (the provider sends),
  the legacy `/ringcentral/send-sms` trap, and every staff/IT-recipient send
  (alerts, digests, task notices, decision requests to a user).

## YisraMail P2 (inbound SMS opt-out, 2026-10) — deferred

ref/YISRAMAIL_DESIGN.md §4.6 "As built" says what shipped.
- **Push opt-outs to RingCentral** (`PATCH /restapi/v2/accounts/~/sms/consents`)
  — D15 ruled no for v1. Still open: whether the app may opt someone back IN,
  and what a `from:"*"` push does to staff-acknowledged replies — step 0 could
  not answer (the consent API is `403 CMN-408` for the connected user).
- **The RC reconcile is dark.** `sms_consent_sync` runs nightly with
  `sms_rc_consent_sync_enabled` unset (step 0: `403 CMN-408` on both list
  forms). Turning it on needs the Account Administration permission on the
  OAuth user — a wider stored token, for opt-outs the webhook (step 0 GO) and
  the 413 path already catch — and one real list response captured as
  `tests/rcConsentSync.test.js`'s fixture.
- **A text from an opted-out number on an RC line.** RingCentral re-opts the
  pair in on ANY later text ("hi", live 2026-10-29); YC stays opted out until
  START / UNSTOP or a staff untick, so automation stays off and staff replies
  ask to confirm. Nothing tells staff "they texted again after opting out"
  beyond the message itself in the comms log; a review task for it is not
  built.
- **RingCentral consent-change events.** The design's "subscribe to the v2
  consent events" is not built: the nightly read-only reconcile
  (`sms_consent_sync`) covers the same ground a day late. A subscription
  would need its filter string verified (Appendix C: UNVERIFIED) and a hook.
- **AI classifier on the review path.** Plain-language revocations are caught
  by a word-bounded phrase list (`phoneConsentService.REVIEW_PHRASES`) plus
  the "STOP PLEASE" courtesy rule; a model pass over non-matching inbound
  texts could catch more, at a cost per text.
- **`sms_review` as a ledger source** — now possible: P4's note on the
  contact-form toggle rides on the `staff` event (`evidence.note`), so a
  review-task tick can say so in the note today. A distinct source would need
  the form to know the tick answers a review task (e.g. opened from the task)
  and pass `sms_review` through `applyRowDecision` — not built.
- **Business-hours liveness.** The inbound-silence alert counts plain hours
  (`sms_inbound_liveness_hours`, default 72 — spans a weekend). A business-
  hours count would page sooner on a weekday.
- **Quo has no consent API** — nothing to reconcile there; a Quo STOP that
  never reaches the webhook is invisible until a send fails (and Quo's
  failures are invisible too until its delivery read side exists —
  ref/PHONE_DELIVERY_DESIGN.md).
- **Twin order dependence (found by P2, pre-existing):** on ONE shared
  `_test` DB, `optout.mysql` then `consentCore.mysql` fails 34/34 —
  `optout.mysql` leaves tables (sequence_enrollments, campaign_contacts …)
  holding FKs into `contacts`, and consentCore's re-create of `contacts` is
  refused. `phoneConsent.mysql` drops every FK holder it finds in
  information_schema first, and its own tables at the end; the P1 twins
  could do the same. Wider: the twins follow two protocols that cannot share
  one DB — self-building (build their tables from `ref/database.sql`) vs
  full-schema (caseyApptConfirm, caseyIngestRule, phoneSPH: the whole dump
  loaded first; they fail after any self-building twin), and consentCore /
  optout fail outright on a full-schema DB. Twins whose tables carry the real
  contacts / tasks triggers (intakeNameReview) also need the server's named
  time zones loaded (`mysql_tzinfo_to_sql`), or `CONVERT_TZ` returns NULL.

## YisraMail P1 (consent core, 2026-10-29) — the cache-column drop slice

After one release on the destination-keyed state (ref/YISRAMAIL_DESIGN.md
§4.4, "As built"), `contact_phones.sms_optout` / `contact_emails.email_optout`
stop being a cache and drop (the column-drop sweep, CLAUDE.md — code, schema
objects AND stored definitions). Readers and writers to move first:
- **optoutService's dual-read** (the cache half of `findOptedOut` /
  `*OptedOutSql`) and **recordConsent's cache sync** (`CACHE_SYNC_SQL`).
- **The contact form** (`public/forms/contact-form.html`) renders and posts the
  row flag as the "SMS opted out" / "No marketing email" checkboxes — it needs
  the destination's state per scope instead — the list routes'
  `consent.scopes` (P4, `optoutService.consentSummary`), which already drive
  the row's badges.
- **Reports**: `lib/reportSchema/manifest.js` exposes both columns; reports
  would read `comm_consent_state` (and the `yc_report` per-column grants on
  the two columns go orphan on the drop — revoke or re-provision).
- **Every writer's cache plumbing** goes with the column: `bornRow`'s row-flag
  write, `decideRowFlag`'s `*_optout_base` three-way compare (it then compares
  against the state the form loaded), `syncRowCaches` (update_db / insert_db's
  `after` hook) and `CACHE_SYNC_SQL`. `recordConsent` and the row-then-state
  lock order stay.
- **Until then, the two columns' COMMENTs** still state the 2026-10-27 rule
  ("THE consent flag … automation refuses, staff sends warn") — false for
  email since D18. Changing a COMMENT is a live-table ALTER: node-script
  pattern with a low `lock_wait_timeout`, or fold into the drop.
- **`scripts/reviveScalarReplacedValues.js` revives rows with a raw
  `UPDATE … SET end_date = NULL`**, outside the born-from-state rule (its
  header says so). Before it is ever run again, call
  `optoutService.syncRowCaches` on the revived ids in the same transaction —
  or retire the script (its one-off job ran before P1).
- **`comm_consent_events` is in the `lib/sqlGuard` SENSITIVE tier** since P3
  (2026-10-30) started storing a recipient's IP / user agent / note in
  `evidence`, and P2 the inbound text itself (`sms_keyword` evidence.body,
  ≤ 500 chars) — `comm_consent_state` stays readable.

## YisraMail P3 (email unsubscribe surface, 2026-10-30) — deferred

- **A `mailto:` List-Unsubscribe alternate** (`<mailto:unsubscribe+<token>@…>`
  beside the https URI) needs an inbound handler that reads the token from
  the address and records `one_click`-equivalent consent; v1 ships HTTPS only
  (design §4.5).
- **A per-TOKEN limiter on the one-click POST** if abuse ever shows. Never a
  per-IP one: the POSTs come from a few mail-provider IPs and a 429 drops an
  unsubscribe. The call is idempotent on state today, so a flood only costs
  a token-row lock and a read per request.
- **`comm_unsub_tokens` retention: never, today.** CAN-SPAM needs ≥ 30 days;
  the ledger's `evidence.token` points back at the row. A purge would keep
  rows a ledger event names.
- **Malformed one-click bodies hit the global parsers first.** `server.js`
  mounts `express.json` / `express.urlencoded` before every route, so a POST
  to `/u/:token` that DECLARES JSON or urlencoded with a malformed body, or an
  unsupported charset, gets 400 / 415 before `routes/unsubActions.js` runs
  (verified 2026-10-30; RFC 8058 senders post urlencoded / multipart UTF-8,
  which pass). Fix in `server.js`: skip the two global parsers for
  `/^\/u\/[^/]+$/` POSTs (the handler ignores the body anyway).

## YisraMail P4 (staff consent UI, 2026-11-01) — deferred

ref/YISRAMAIL_DESIGN.md §4.7 "As built" says what shipped.
- **An Admin-tab pane for the suppression import.** `POST /api/consent/import`
  is API-only (SU + elevation; the manual's 08-Admin-Tools README gives the
  console call). A pane would take a CSV, show the validation result, then
  import.
- **Badges in an open frame after an import or a STOP.** The contact form
  fetches the list routes on load / save only; a consent change made elsewhere
  (import, keyword, unsubscribe page) shows on the next load. A sync-bus
  announcement would need the destination → open contact mapping (no field
  diff to carry).
- **Two extra GETs per contact-form load** (the phone / email list routes, for
  `consent.scopes`). Folding the summary into `contactService.getContact`'s
  phones / emails would save them; it was outside P4's lane.
- **Badges show the STATE only.** A row flag set with no state row (cache
  drift — the P1 migration's NO-GO case) ticks the checkbox but shows no chip;
  the dual-read still blocks the send. Dies with the cache-column drop.
- **The compose skip line usually reads nothing**: the contact search already
  drops contacts opted out at search time (and since C1 an operational email
  selection skips nobody — the line stays empty by design).

- **Generic DB writes and the consent-state gap (P1-fix review, reasoned from
  code, not reproduced).** `lib/internal_functions/db.js` `_syncConsentCache`
  → `optoutService.syncRowCaches` loops lock-row → `stateFlag` (`FOR SHARE`)
  → next row inside `update_db` / `insert_db`'s `withTransaction`, with no
  deadlock retry. A multi-row generic write holding gap G and waiting on row
  B can deadlock with a contact save holding B and inserting into G; when the
  workflow's transaction is the victim the step fails. Fix shape: the same
  `retryOnDeadlock` around those spans once they are proven pure-DB, or a
  non-locking state read for a sync that records no event.
- **Four copies of the once-on-deadlock retry.** `lib/withTransaction`
  `retryOnDeadlock` (P1-fix) and the `consentTx` helpers in
  `services/phoneConsentService.js`, `services/unsubService.js` and
  `routes/api.consent.js` do the same thing; consolidate on
  `retryOnDeadlock`.

## YisraMail T1 (transport contract, 2026-11-01) — deferred

ref/YISRAMAIL_DESIGN.md §5.2 "As built" says what shipped.
- **`events_driver` beyond the bulk row** — a driver is allowed on `bulk_ok`
  rows only (editor 400, `events_driver_requires_bulk` at send, migration
  CHECK NO-GO), so gmail / pabbly rows and plain SMTP senders have none.
  Transactional event tracking for operational mail would need its own rule
  for which headers ride hub mail; Google's feedback loop is Postmaster
  Tools, not events (§5.5).
- **API send / batch** (`capabilities.batch`) — every adapter is one message
  per call; SMTP covers v1's volume (§5.1). A provider API send would be a
  driver concern (SES `SendBulkEmail`), with its own message-id mapping.
- **Tags without a driver go nowhere.** A `bulk_ok` row with no
  `events_driver` accepts `tags` and drops them (nothing to carry them); C2
  may want to require a driver on a marketing row instead.
- **The editor still lists bulk rows to any staff JWT** (`GET
  /api/email-credentials` is `jwtOrApiKey`); harmless (no secrets), but the
  list could move behind the SU gate once nothing else reads it.
- **A second SES sender for one-off / transactional mail**: an un-flagged SMTP
  row pointed at SES with its own verified identity (e.g. office@ or
  mail.4lsg.com), own DKIM and a configuration set with the suppression
  override, so a newsletter complaint never suppresses case mail (§5.6).
  Allowed by the code today (the fence is per `bulk_ok` row, not per
  provider); needs DNS + SES identity work (P0-style). Fred 2026-11-02: not
  needed yet, file for later. Related: D16 over-cap operational sends
  currently go through Gmail's 1500/day budget — C1 decides whether they may
  use a bulk transport without a footer.

## YisraMail T2 (provider events, 2026-11-02) — deferred

ref/YISRAMAIL_DESIGN.md §5.4 "As built" says what shipped.
- **Reject, delivery delay and rendering failure stay unverified until a real
  one is captured** (step 0 confirmed Send / Delivery / Bounce / Complaint on
  real events; the mailbox simulator cannot produce the other three). Their
  fixtures are `tests/fixtures/ses-events/*.assumed.json` and the parser marks
  them `VERIFY(step0)`; they touch delivery columns only, and an unrecognised
  shape is counted `unknown_shape`, never thrown. Same for the DLQ message
  body (the replay script) until a real dead-lettered event is seen.
- **SES account-level suppression removal on re-opt-in.** A hard bounce or a
  complaint also lands the address on SES's account suppression list, which
  keeps refusing it after a staff re-opt-in. Removing it needs the SES API:
  `SESv2 DeleteSuppressedDestination { EmailAddress }` (`@aws-sdk/client-sesv2`,
  a new dependency) with an IAM user/role allowed
  `ses:DeleteSuppressedDestination` on the account, called from the consent
  opt-in path for email scope `marketing`. Not built — Fred rules.
- **Open / click tracking is LIVE (C6 + flip, 2026-11-05)** — parser,
  engagement columns, campaign_clicks, stats, no-track links, and the SES
  config set carries `r.news.4lsg.com` (HTTPS via CloudFront + us-east-1 ACM
  cert — design doc §6.5 As-built C6) with Open/Click published. Bot-flagged
  engagement (`isBotEvent` Likely/true) is ignored.
- **transportHealth scans `campaign_results`** over the 24 h window (no index on
  the *_at columns). Fine at today's volume; when C2 calls it per send at 10k
  rows/day, add an index on `(delivered_at)` / `(bounced_at)` or measure first.
- **A client-bounce task lost on a crash.** The D17 task is created AFTER the
  event's commit; if `createTask` throws (or the instance dies) there, the
  ledger event is recorded and a replay is a `duplicate`, so the task is never
  retried. Rare; an outbox row for the follow-up would close it.
- **The EventBridge rule's pattern is `source: aws.ses` only.** A second SES
  configuration set in the same account would deliver its events to this hook
  too (they would correlate to nothing and still record bounce/complaint
  opt-outs). The captured events carry `resources` = the configuration set's
  ARN: the runbook's stage 4 holds the tightened pattern (source + resources +
  the seven detail-types) as an optional edit for Fred.
- **Header names of a hook deleted before a process started** are not in the
  credential-header union (lib/hookCredentialHeaders): a custom (non-static)
  name stops being stripped from events for its old slug.

## YisraMail C1 (campaign hardening, 2026-11-03) — deferred

ref/YISRAMAIL_DESIGN.md §6.1 / §6.4 "As built (C1)" says what shipped.
- **No rate window on non-bulk transports.** The per-transport window counts
  only for a `bulk_ok` sender; Gmail / SMTP campaign sends rely on the hub
  budget (their `email_log` rows count against it) and the cron quota. If a
  firm Gmail account starts refusing a large over-cap send, give non-bulk
  transports a window keyed on the sender too.
- **Within-cap campaigns now drain at 5 per cron tick** (the per-tick
  `campaign_send` quota; was 10): a 50-recipient send-now campaign takes ~10
  minutes. Give within-cap send-now campaigns a pump (or ring their doorbells
  at create) if that wait matters.
- **The kill switch has no UI** beyond the compose note ("not switched on
  yet") — it is SU-console-only by design; a read-only line in Config → System
  shows it (registry, edit: console).
- **The operational choice is not separately attested**: the class is stored
  with `created_by`; the honesty line is shown, not recorded as an event.
- **Resume is not gated** on `campaigns.bulk` (any staff login may pause /
  resume / cancel, as cancel always was). Since C2 resume refuses a marketing
  campaign whose transport is held (the SU release comes first).
- **`scheduled_jobs.name` has no index**: the pump tick, resume and the batch
  quota's candidate read filter `name LIKE 'campaign:…'` (13.5k rows today).
  Add one (or a `campaign_id` column) if campaigns grow the table a lot.
- **The rate-window query** joins `campaign_results` → `campaigns` on
  `sender` (no index) over the last 60 s of `sent_at` (no index); fine at
  today's volume, index `(sent_at)` before C2's marketing volume.
- **T1 / T2 migration scripts read live comments**: re-running their CHECK
  after C1 reports `bulk_ok` / `provider_message_id` "comment differs" (C1
  rewrote both comments). They are one-shot records of their runs; their
  twins clone and strip, so they stay green.

## YisraMail C2 (marketing send path, 2026-11-04) — deferred

ref/YISRAMAIL_DESIGN.md §6.4 / §6.5 "As built (C2)" says what shipped (dark).
- **SES account-pause reply shapes are `VERIFY(live)`** (`campaignService.
  ACCOUNT_PAUSE_RE`): AWS documents the condition and the API exception names,
  not the SMTP reply text. Widen the pattern from the first real reply; until
  then an unrecognised pause reply is an ordinary permanent 554 per recipient.
- **The hold gates the marketing class only.** An over-cap operational (D16)
  campaign on the same `bulk_ok` row keeps sending while it is held (and an
  account-level refusal on a D16 send is a per-recipient failure). Extend the
  hold to every `bulk:true` send if D16 sends ever go out through SES at volume.
- **`transportHealth` runs on every marketing send** (24 h scan of
  `campaign_results`, no index on the *_at columns — see T2 above); cache it
  per transport for a few seconds, or index, before 10k-row days.
- **The test send is not audited or rate-limited** beyond `campaigns.bulk`
  (it only ever reaches the caller's own address).
- **No snapshot purge / retention job**: `campaigns.send_snapshot` is kept as
  long as the campaign row (MRPC 7.2(b) asks ≥ 2 years; nothing deletes
  campaigns). Re-check if a campaign delete or archive is ever added.
- **A topic flipped mid-send**: consent follows the live topic, the footer
  states the snapshot's topic with the ad label when either is `opt_out`.
  A cleaner answer is to freeze a campaign's topic model at create.
- **Tags without a driver** (T1 above) still apply: the marketing path does
  not require a driver on the row; the live row has `ses`.
- **`emailService.htmlToText` is quadratic on unclosed tags** (pre-existing,
  found in C2 review round 1): its `<[^>]+>` strip re-scans to the end from
  every `<` with no `>` — 48 KB of `<a ` takes ~0.3 s, 96 KB ~1.2 s. It runs
  for every html-only send (operational campaigns, workflows) through
  `normalizeBodies`. C2's marketing text part no longer uses it.
  It also runs over a stored signature that has no plain-text half: 64,000
  characters of `< ` cost about 1 s per send (2026-12-27). It is reached whenever
  a text part is derived from html, one with Rich Text lists included
  (`quillListsForText` in front of it is linear; LIST1). A linear
  strip (`<[^<>]*>`, or campaignService's `stripTags` loop) changes what a
  tag containing a stray `<` strips — decide with a fixture sweep.
- **Inline nodemailer `attachments` on `/internal/email`** are forwarded raw
  from internal callers; local paths are now refused by `disableFileAccess`,
  but the route still accepts any nodemailer attachment shape (an `href`
  fetch from the server's network position). Restrict it to
  `{filename, content}` / https URLs if internal callers allow.

## YisraMail C3a (designs library, server, 2026-11-04) — deferred

ref/YISRAMAIL_DESIGN.md §6.3 "As built (C3a — server)" says what shipped.
- **A marketing create with a `design_id` does not re-run the html rules on
  `body`** (the body is whatever the caller sent; C2's post-render assert is
  the send-time guarantee). Proposal: re-run `validateDesign`'s html leg (rules
  7–10) on `body` when a marketing campaign names a design — Fred's call.
- **Nothing writes `email_designs.thumbnail_asset_id`** (the API contract has
  no thumbnail); add it to PUT when the library UI wants previews.
- **`firm.*` has no URL-valued key**, so a design URL may start only with
  `{{send.unsubscribe_url}}` / `{{send.preferences_url}}`. A future firm URL
  (website, booking page) joins `emailDesignRules.URL_LEADING_TAGS`.
- **Rule 8 reads the style mirror grapesjs-mjml writes** (`attributes.style`
  repeats every mj attribute, alt text included), so an alt text containing
  `javascript:` or `url(` is refused as CSS. Harmless today; narrow it to
  real CSS properties if it ever bites.
- **Legacy CSS script vectors** (`behavior:`, `-moz-binding:`) are not
  refused by rule 8 as written (dead in current clients; an https `url()`
  passes). Add them if a client that honours them matters.
- **`symbols` / `dataSources` must be empty** and `mj-style` / `mj-font` /
  `mj-raw` are refused; widening the block set means widening rule 2 with a
  review of what the new type renders.

## YisraMail C3b (Designer editor mode, 2026-11-04) — deferred

ref/YISRAMAIL_DESIGN.md §6.3 "As built (C3b)" says what shipped.
- **Revisit grapesjs-mjml 1.1.x once it is a stable release** (1.1.1-rc.1 drops
  the bundled mjml-browser 4.x and targets grapesjs ^0.23.8; 1.0.8 is a
  0.21-era build): re-pin both with new SRI hashes, re-run
  `tests/campaignDesigner.browser.test.js`, and re-check the `stylable` list
  workaround (1.0.8's mj-column view throws on `stylable:false`).
- **The footer preview is static sample text.** A preview with the firm's live
  values needs a read of `complianceFooter.firmValues()` the editor can call
  (no such route today); "Send test to me" shows the real footer meanwhile.
- **No video insert in Designer** (the YisraVideo picker emits Quill / textarea
  HTML); a Designer variant would insert a linked image or button.
- **Strike-through is off in the text toolbar** (Chrome's execCommand writes
  `<strike>`, which the save validator refuses — rule 2 allows `<s>`; the
  validator is not widened, ruling 2026-11-04). Re-add it as a custom RTE
  action that wraps the selection in `<s>` if staff want it (price strikes).
- **Paste is plain text only.** Formatting from Word / web pages is dropped
  rather than mapped onto allowed tags (b / i / a / lists).
- **Native block drag is hand-checked**, not tested: headless Chrome never
  starts an HTML5 drag from mouse input (CDP drag interception included).
- **An AI builder slice** (Fred, 2026-11-04: "we need to do a slice with an AI
  builder... something to bear in mind"): generate / edit a design from a
  prompt. Natural shape: produce MJML or design_json server-side and load it
  through the SAME save validator (rules 1–10) — the AI is a design author
  like any other, never a bypass. Scope and timing are Fred's call.

## YisraMail C4 (segments + reporting, 2026-11-05) — deferred

ref/YISRAMAIL_DESIGN.md §6.2 / §6.5 "As built (C4)" say what shipped.
- **`comm_consent_events.send_ref` has no index.** The per-campaign
  unsubscribe count (Stats) and the nightly digest join it by a collation-
  pinned CAST — one hash-join ledger scan per call, fine at today's size.
  When the ledger grows past ~100k rows, add `KEY ix_send_ref (send_ref)`
  (ALGORITHM=INPLACE, the live-ALTER script pattern) and drop this note.
- **The segments picker is a flat select.** Fine at a handful; at dozens it
  wants the search the API already takes (`q`) and maybe per-user favourites.
- **Digest timing is fixed at 12:00 UTC** in the recurring job's cron. A
  firm-local setting would need the job row rewritten on change — not worth
  it for one firm; edit the row by hand if the hour ever matters.
- **The Select-tab picker applies only UI-authorable segment shapes.** A
  segment saved through the API with a subtype and no type, several case
  stages, a stage outside the static options, or a tag containing a comma
  loses that part silently when picked (review N2, 2026-11-05). The UI never
  saves these; fix `ycSegApply` (and the contacts route's comma-split) if
  API-authored segments become a thing.

## YisraMail C7 (promotional automations, 2026-11-05) — deferred

ref/YISRAMAIL_DESIGN.md §6.4 "As built (C7)" says what shipped.
- **The birthday default is RULED: operational** (Fred, 2026-11-05). A pure
  greeting is relational mail — no footer, reaches opt-outs (D18's
  stand-in-for-a-person reading). The line is CONTENT, not occasion: the
  moment the design carries promotional material (an offer, a newsletter
  plug) the workflow flips to `promotional: true`. The rule of thumb lives in
  manual/03-YisraFlow/05-internal-functions.md.
- **Triggered-send reporting.** sendPromotional writes no campaign_results
  row: its sends are invisible to transportHealth's rates, the §6.5 hold
  thresholds and the daily digest (bounces still suppress via the ledger —
  mail_event_ingest records them uncorrelated). Fine at a handful a day; if
  triggered volume grows, give these sends a results ledger of their own (or
  synthetic campaign rows) so the complaint/bounce math sees them.
- **The mobile survey has no campaign-manager surfaces.** campaign.html is an
  iframe pane, not a More tile panel, so compose, the Stats dialog and the
  C6c Full report are outside the 188-surface sweep — campaign UI has now
  shipped three times (C4 picker, C6 stats lines, C6c report) on the standard
  survey alone. Adding them needs campaign mock-API routes in
  scripts/mobile-survey/server.js + a pane navigator. The C6c report table
  contains its own overflow (max-height + overflow:auto wrapper), which is
  why this is debt, not a blocker.
- **A per-campaign tracking toggle** (C6 left tracking global, Fred asked
  2026-11-05, recommendation "not yet" stood): a real toggle is a SECOND SES
  config set (`yisramail-marketing-notrack`, same EventBridge destination,
  no trackingOptions) + a campaign column choosing the
  `X-SES-CONFIGURATION-SET` header per send. The cheap variant — injecting
  `ses:no-track` into every body link — kills only click wrapping, the open
  pixel stays; confusing, don't. ~Half a slice when a campaign needs it.
- **C6 step 0 residue — CLOSED 2026-11-05** (runbook
  local/2026-11-05_YISRAMAIL_C6_STEP0_RUNBOOK.md, all stages GO): fixtures
  captured and promoted (campaign 120), `ses:no-track` verified live on the
  FOOTER links (body links wrapped, footer unsubscribe bare and working;
  the author-placed body-anchor path — addNoTrack — is proven by the C7
  twin, campaign 120's body carried no such anchor), EventBridge rule checked,
  custom MAIL FROM shows success after the MX region fix. The CloudFront/ACM
  cert layer the flip turned out to need is recorded in the design doc §6.5
  As-built (C6).
- **Relaxing the promotional-step gate** (campaigns.bulk at every writer —
  lib/promotionalSendGate.js) to "any automation author may send marketing"
  is Fred's call; until then an admin authors or blesses each promotional
  step. The CTA mint refusal (no promotional in plans) stays either way —
  it guards clicker-input re-resolution, not authorship.
- **A birthday trigger primitive.** The worked shape today is a daily
  recurring job + a query step over `contacts.contact_dob` + foreach. A
  first-class "on date-of-year" trigger would make it one click.

## From the contact-intake safety slices (2026-10-27) — deferred

- **A transfer's donor isn't announced on the sync bus.** "Create a separate
  new contact" announces only the new contact (`public/js/yc-sync.js`
  `intakeGetter`); open frames of the contact that lost the phone/email keep
  showing it until reload. Predates these slices; now reachable from New Client.

## From the Ask Casey arc — P4 idempotency follow-ups (2026-10-22)

The migration ran live on 2026-10-22 and `request_idempotency` is in
`ref/database.sql`, so these are open follow-ups, not blocked ones:

- **`request_idempotency.idem_key` belongs in `tests/schemaCollationBin.test.js`'s
  `BIN_COLUMNS`.** The column is deliberately `utf8mb4_bin` (an opaque token; under
  general_ci two keys differing only in case would collide into a false replay), and
  that lint is where the deliberate `_bin` columns are declared.
  `ref/SCHEMA_CONVENTIONS.md` states the general_ci rule without mentioning the
  `_bin` exception the test enforces — fix that line in the same slice.
- **Nothing prunes the table.** Rows are tiny and the firm has four users, so there
  is no pressure; `idx_request_idempotency_created` exists so an age sweep can delete
  by `created_at` whenever one is wanted.
- **Ambiguous-result observability is deliberately out of P4-minimal.** A settle that
  cannot record (`recorded:false`) and the `unknown` outcome only `console.error`
  today. P7 asks for an alert on duplicate/ambiguous writes; that is where it belongs.

## From the Ask Casey arc (fix package 2026-10-21, P2 inventory 2026-10-22) — deferred

(The actions arc's own roadmap is `ref/archive/ASK_CASEY_ACTIONS_PLAN.md`; these are
the native-side leftovers it surfaced.)

- **The write route validates no assignee and no provider** (P2 inventory,
  2026-10-22). `taskService.createTask` has no SELECT in it: `to` is never
  looked up, so a disabled, offboarded or nonexistent user id is written to
  `task_to` by any caller, Casey's card or the native form alike (measured on a
  real engine: `to: <disabled>` and `to: 987` both succeed). `createAppt` does
  not check `appt_with` either. For Casey this means assignee eligibility is
  checked only when the proposal is built, and a staff change inside the card's
  15-minute window is invisible at click time. Fix belongs in the canonical
  services (reuse `taskService.findAssignableStaff`'s predicate — the same one
  the `user_auth = 1` bug taught us to share), which also closes it for native
  callers.
- **Event complete/cancel accept non-Scheduled and superseded rows.**
  `eventService.completeEvent` refuses only "already Completed" and
  `cancelEvent` only "already Canceled"; neither reads
  `superseded_by_event_id`. So a Canceled event can be flipped to Completed
  with resolution `held` (cancelling its reminder tasks and emitting
  `calendar.resolved`) — a transition the native UI never offers, because
  case/contact/index only show Complete and Cancel on a Scheduled event.
- **`taskService.updateTask` has no terminal-state guard.** Only the
  `task_due` → status recompute is guarded, so title/description/start/link can
  be edited on a Completed or Deleted task; `tasks.html` offers Edit only while
  the task is open.
- **Appointment attended/no-show accept terminal rows.** `markAttended` /
  `markNoShow` guard only the same-status repeat, so a *Rescheduled*
  predecessor can be marked No Show — and since an `appts` predecessor's only
  supersession marker is its status, that erases the tombstone and the row
  counts as live again. The native path reaches the same transitions but only
  behind its "Status Correction" confirmation. Candidate for P3 (a card-carried
  precondition) rather than a service guard, since a guard would also block the
  native correction.
- **The A5 row-version precondition has one-second resolution.**
  `contact_phones.updated_at` is a `timestamp` with no fractional seconds, so
  two updates inside the same wall-clock second are byte-identical and a change
  made in the same second as the proposal's read passes the check.
- **Appointment routes answer a status conflict as 500.** `apptService` now
  throws `status:409, code:'appt_status_conflict'` for a repeat cancel /
  reschedule / reschedule-later, but `routes/api.appts.js` maps every
  non-"not found" error to 500 (the message still reaches the user). Map
  `err.status` like the PATCH route already does.
- **The generic `PATCH /api/appts/:id` writes `appt_status` raw.** Its allowlist
  includes `appt_status` (shared with `update_appointment`), so a PATCH can
  un-tombstone a Rescheduled row that already has a successor, with no
  automation or calendar effect. Not guarded in the fix package: the PATCH has
  no transition service to put a guard in, and native callers use it for
  corrections. Decide whether `appt_status` should leave that allowlist
  (transitions only through the dedicated routes).

## From the async hook receiver research (2026-10-27) — deferred

- **Trigger doorbell rings in the throttled tail — most trigger rules wait for
  the cron.** Measured 7 days (2026-10-20→27, n = 613 `domain_event_queue`
  rows): only 37% claimed within 2 s, 41% within 3 s; the rest spread 4–53 s,
  i.e. the 60 s `/process-jobs` sweep. Cause is the one `lib/domainEvents.js`
  names: `emit()` INSERTs the row and rings the Cloud Tasks doorbell AFTER the
  response, under Cloud Run's post-response CPU throttle, so the awaited
  `createTask` often starves and the task never lands. The same enqueue
  awaited BEFORE the response (hook phase 1, first-step `workflow_resume`
  jobs for wf 17/20/53, n = 640) lands 97% within 2 s. Fix is a per-site
  audit: make the ~27 `emit()` call sites `await` it where the site is not
  deliberately post-response (`advanceStage` must never block the primary
  action), or move the INSERT + doorbell into the request span and leave only
  the evaluation detached. Matters for trigger actions a person is waiting on
  (a text, a task). Research: `local/RESEARCH_async_hook_receiver_FINDINGS.md`
  §3.5. Own small slice; the async hook receiver (S0–S2) does not touch it.
- **Hook S2 — Logs tab for the queue + a Replay button.** `received` rows show
  their queued age; `POST /api/hooks/executions/:id/replay` (manageHooks)
  inserts a NEW row from the old `raw_input` with `meta.replay_of` and rings
  the doorbell — replaces "paste raw_input into Live Test". Six-width survey.
- **Hook dedup — guard a misconfigured `dedup_path`.** A path at a non-unique
  field (an event type, a line number) makes every later event for that hook a
  "duplicate": answered 200, no row, no Logs-tab trace — the only evidence is
  the receiver's `console.warn` (S3 review, 2026-10-27). Ideas: refuse a path
  whose value repeats across the hook's last N executions at save time; a
  per-hook duplicate counter surfaced in the editor; a TTL on the unique
  window. Operator-error class; S3 shipped without it.
- **Hook S3b — collapse the second hop.** A hook-started workflow now pays
  two doorbell hops (receiver → drain, drain → workflow start: ~+1–2 s, and
  the ≤ 60 s cron tail on each). Inside the drain, after `scheduleResume`,
  run the first step inline (`runJobPass(db, {jobId})`, request-bound) —
  needs `deliverWorkflow` to surface the job id. Fred accepted the hop for
  S1; build only if inbound-SMS latency is felt.

## From the Follow-ups arc — F1b who-sent-it (2026-12-09) — deferred

(`rc_messages_log.sent_by` / `email_log.sent_by`, `lib/sentBy.js`; AI_CONTEXT
"Who sent it".)

- **A scheduled mail send under live View-as is the target's** — the job
  stores `req.auth.userId` at scheduling time, and `runScheduledSend` sends
  as that user; an immediate send records the actor. Live View-as is SU-only,
  so this is rare; store the actor in the job data if it ever matters. Fred
  was told on 2026-12-09.
- **Fallback log `message_id`s collide within one millisecond** — the pabbly
  adapter logs `PABBLY-<Date.now()>` and the smtp / gmail failure rows
  `FAILED-<Date.now()>`; `email_log` is UNIQUE on (source, message_id), so a
  second row of the same source in the same millisecond is refused and that
  send has no log row (pre-existing, not F1b's; live has no pabbly rows).
  Append a random suffix or use the provider's id.
- **`scripts/yisramailT1Acceptance.js` sends with no sender** — its
  `emailService.sendEmailDirect(db, row, msg)` writes `email_log.sent_by` NULL
  (scripts are outside the caller sweep). Pass `sent_by: 0` (or the operator's
  id) the next time the script is touched.

## SaaS-readiness (deferred indefinitely)

Abstractions that would matter for offering YC to a second firm. Not relevant to 4LSG-only operation. Each can be picked up independently when a second customer is real.

- **Provider driver abstraction (SMS / email / future channels).** Pluggable per-line driver layer with a registry, dispatcher, and template-driver hook for non-quirky providers via a `provider_templates` DB table. Design doc shelved in `ref/SMS_DRIVER_ARCHITECTURE_DESIGN.md`. The auth half is being collapsed into the existing services as a separate, smaller refactor (Quo and RC `services/*Service.js` migrating to `buildHeadersForCredential`); the dispatch/registry/template work is what's deferred.

- **Closed and quiet days (Fred, 2026-12-23).** One list drives scheduling, sending and booking (AI_CONTEXT §9). Not built:
  - Other holiday calendars, each an entry of `CALENDARS` + `SOURCES`: US federal holidays with their observed days, Christian (Western and Orthodox), Muslim, Lunar New Year, Diwali. Only when a firm asks.
  - A firm-wide closure over part of a day, and opening one single day of a weekly rule. Neither has been used.
  - A timing type for a named weekday ("this Monday at 9:30"); today it is the next working day or an exact date.
  - Open: a signature request sent by a person through Zoho is not asked about on a closed day; there is no page listing what is being held (`scheduled_jobs` named "Held until …").
  - Open, from the review (2026-12-23): webhooks, hook targets and custom code can reach an outside sender unasked; `create_appointment` run by an automation sends its confirmation as a reply; Google emails attendees itself on `send_updates: all`; the key-renewal and key-revoke notices name no purpose, so they wait. Held messages fall due within ten minutes of a reopening and the job runner takes 10 a minute, so more than about a hundred trickle out. A held email keeps its attachments in `scheduled_jobs.data`, with no size limit.
  - From the concept review (2026-12-24), put off for later: a "useless after" time on any message (today only an appointment reminder has one), so that a staff report saying "today" is not sent two days late; a staff notice when a reminder is skipped because the firm is closed (the review counted four 341 meetings on closed days since June); timing "N days before" any date, moving earlier off closed days (today only `before_appt`, and only from `appt_time`). Looked at and left out: a client's own time zone, staff absence.

- **Public-page templating.** `/public/*.html` is hardcoded with 4LSG branding, logos, copy. SaaS deployment would need a template layer (Handlebars or similar) reading per-tenant config — name, logo URL, color tokens, custom domain. Custom-page authoring is an entirely separate problem deferred even further.

- **Multi-tenancy decision.** Even if you stay one-firm-per-deployment, decide before any of the above whether `phone_lines`, `email_credentials`, `credentials`, `contacts`, etc. get a `tenant_id` column. Adding it to clean tables now is cheap; retrofitting later is expensive. Plausible within ~2 years → add as `NOT NULL DEFAULT 1` now. **Decision 2026-09-14: hold — do NOT add tenant_id columns.** Multi-tenancy is not happening in v2 and is only a maybe for v3, where the lean is DB-per-tenant (no tenant_id columns needed either way). **Ratified 2026-10-05: DB-per-tenant confirmed — see "YC 3.0 — Tenancy plan" above; the tenant_id hold is permanent.**

---

## In-flight migration

Active surfaces with known next steps.

- **Phase 6: iframe conversion of remaining `index.html` tabs.** Iframe boot pattern is established (`(function waitForParent() { if (P.apiSend) return init(); setTimeout(waitForParent, 100); })();`). Continue tab-by-tab.

- **JotForm swap in `case.html`.** Smart fallback is currently in place. Replace with internal YisraForms versions once ISSN and Detailed Questionnaire are built.

- **Remaining YisraForms.** ISSN (tabs + repeaters, snapshot mode) and Detailed Questionnaire (JSON-only storage, most complex). The biggest remaining YisraForms work.

- **Legacy frontend retirement.** `index.html` IS the current shell and is not
  going anywhere — `a.html` never shipped, and the v1/v2 split it implied does not
  exist. What is actually queued for retirement: the pre-iframe panes the shell
  still loads directly (`case.html`, `contact.html` and the Phase 6 stragglers).
  These come out as Phase 6
  converts each pane; the security cleanups below are blocked on that, not on a
  shell swap.

---

## Feature plans

- **Automated birthday greetings (SS, 2026-10-27).** The Contacts tab's
  Birthdays filter + Export is the manual path (`contactService.birthdayDays`,
  built to be pulled out whole). The "top of mind" goal is a scheduled
  workflow that sends the greeting itself — a daily job over the same
  month-day predicate, with an opt-out check and a per-year dedupe key. Only
  190 of 1,108 contacts carry a DOB (live, 2026-10-27), so it is only as good
  as DOB entry at intake.

- **Contacts export: every phone and email (2026-10-27).** The Contacts tab's
  Export writes what `contactService.listContacts` returns — the primary
  `contact_phone` / `contact_email` and one address. A contact's other numbers
  and emails live in their child tables, which the list query doesn't join; an
  export carrying them needs a backend opt-in (an `include` param on
  `GET /api/contacts`, aggregated per contact) plus columns in
  `CONTACT_CSV_COLUMNS` (`public/scripts.js`). Until then a report exports any
  shape. Fred, 2026-10-27: simple → ship, complex → defer and rely on Reports.

- **YisraMail direction (review 2026-10-21; Fred: yes, future plan, nothing
  started).** Full design (consent + unsubscribe for both channels, transport,
  campaigns v2, builder): `ref/YISRAMAIL_DESIGN.md` — draft under review
  since 2026-10-29; it supersedes this entry once ratified.
  YisraMail is a bulk **transport** — an email adapter /
  credential carrying `bulk_ok` (`ref/MAILBOX_SYSTEM_DESIGN.md` §4.2: specified,
  never built) — plus campaign-audience → **sequence enrollment**. It is NOT a
  third flow engine: steps, waits, conditions, holds, dedup and versioned
  enrollments already exist in sequences, and a parallel engine contradicts
  "one event bus" (YC 3.0 direction above). Today campaigns bypass the mailbox
  system entirely (no grants, no Sent copy, no budget; the sender is free text
  matched to `email_credentials`). First slice — **campaign hardening**:
  recipient cap enforced in `campaignService.createCampaign` (API keys reach
  `POST /api/campaigns`, so a UI-only cap is none), counted against
  `mailboxSendService`'s budget via `transportOf` / `checkBudget` (today one
  300-contact SMTP campaign spends the whole 300/day smtp budget and locks the
  hub for humans), non-`bulk_ok` credentials refused above the cap, a
  campaign-send capability (every campaign route is plain `jwtOrApiKey`: any
  staff login sends as any firm address). **Cap RULED (Fred, 2026-10-22): 50
  default, firm-configurable** — live data was checked first: real sends max
  12 recipients, so 50 touches no real use today. (Campaign 85, 2026-01-12, an
  IT test, sent 125; `campaigns.contact_count` is 0 on rows created before
  that column existed — count `campaign_results`, not `contact_count`.)

- **Opt-out system.** The row toggles (contact form) and the staff warn-but-don't-block on direct sends are live (ruling 2026-10-27 — see "Recipient opt-out" above), and inbound STOP / START is handled (YisraMail P2); the contact page shows per-scope badges + the ledger history, and campaign compose the consent skip count (YisraMail P4, ref/YISRAMAIL_DESIGN.md §4.7).

- **Image library refactor.** Picker, upload dialog, delete, and the "Save to library" checkbox are duplicated across `campaign.html`, `communicate.html`, `sendingform.html` (some with `sf` prefix to avoid collision). Extract to a standalone iframe-loadable module — e.g. `/js/imageLibrary.js` exposing `imageLibrary.pickImage()`, `imageLibrary.uploadDialog({ accept, maxMB })`, `imageLibrary.deleteImage(id)`. Each consumer drops in a `<script>` tag and gets consistent behavior. Bundle these into the refactor:
  - **File-type gating.** Email-attachment dialog (`campaign.html` ~line 1030) accepts PDFs/docs and offers "Save to library" — currently inserts the row but renders as a broken `<img>` in the picker. Either gate the checkbox to `image/*` MIME types, or rename the column/feature and teach the picker to render non-images with a file-type icon.
  - **Pagination + lazy loading.** `/api/image-library` GET has no `LIMIT`; picker renders every row eagerly with no `loading="lazy"`. Fine at current volume; add `loading="lazy"` + `LIMIT 100 ORDER BY created_at DESC` when the picker starts feeling slow (~50–80 images is where UX degrades).
  - **Search/filter.** Client-side filter by `original_name` once volume justifies it.

- **YisraHook v1.1.** Sync response, custom response shape per route, log retention policy.

- **Comms hub send — after v1 (mailbox S3, 2026-10-11; design §4.2 "As built (S3)").** Left out of v1 on purpose:
  - **Forwarding a stored message's attachments** (a `mail_messages` part as an attachment of a new send — `mailAttachmentService.fetchPartBuffer` exists; the obvious next scope after the 2026-11-16 hub-send extras, which attach REGISTERED documents by id). Must use the API's `inline` flag, never `cid` (AI_CONTEXT §0). Bodies are plain text in v1 (the server builds the HTML).
  - **Forward**, **server-side drafts** (the pane keeps one in memory per page), **signature management** (v1 uses the send credential's own signature, only when its address is the box's). **Edit a scheduled send** (cancel + a composer prefilled from the row — the list carries no body today; add `body_text` to `GET /api/mail/send/scheduled` first).
  - **A kill switch for the hub's send features** — none of them has one (send, attachments, scheduled sends alike); a scheduled send that must not go out is cancelled from its list, and the scheduler as a whole stops with `scheduled_jobs.active`.
  - **Reply-To** is not captured at ingest, so replies go to From. Capture it (a `mail_messages` column) if a list/no-reply sender makes that wrong in practice.
  - **Budget query cost**: the per-transport COUNT walks every `email_log` row of its `source` (ref on `ux_email_log_source_message`; ~1.7k gmail rows at ship). Add `(source, processed_at)` if outbound volume grows ~10×.
  - **Alias slice cost** (S3-R): each readable alias box's summary count (every Comms open, every 5-min badge refresh, every mark-read) and view count walks ALL of its parent's rows through the label/LIKE/REGEXP slice predicate (EXPLAIN live 2026-10-12: ref on mailbox_id, 157 rows). Fine at hundreds/thousands; if the parent grows into the tens of thousands, a multi-valued index on `gmail_labels` (`CAST(gmail_labels AS CHAR(255) ARRAY)`) serves the label half, and the address half can move to a stored `mail_messages` address list or a per-alias membership table filled at ingest.

- **Comms polish — after S2P (2026-10-13; design §4.4 "As built (S2P)").** Left out on purpose:
  - **Phone unread counts walk** (comms-polish-2 B review nit, 2026-11-16): `phoneCommsService.unreadCounts` walks every unread-making row of the readable lines (FORCE idx_phone_event_line; 58 ms over all 20 lines live, 3.2K rows) on every `GET /api/phone-lines/readable` — the hub at boot and after every write, the shell every 5 minutes. The group result depends only on the line set, not the user: a 15–30 s cache keyed by the line set removes most of it if it grows (10× ≈ 0.5 s per call).
  - **Shared-inbox assignment / "done"** — design doc FIRST (coordinate with read state, which is shared for mail and phone: both are "conversation state"). OQ4's attribution (mail_sends) is built; assignment is not. RECOMMENDED SKIP 2026-11-16 (Claude's recommendation in comms-polish-2, awaiting Fred's word; Fred asked "skip or do it?"): 13 hub sends in five weeks, ONE sender, 2 users with any read state — nobody else works the shared box yet. Revisit when a second person sends from the hub (`SELECT COUNT(DISTINCT user) FROM mail_sends` > 1) or a double reply happens.
- **Comms phone tab — after v1 (S-PH, 2026-10-12; design §4.4 "As built (S-PH)").** Left out of v1 on purpose:
  - **MMS send** (lines with `mms_capable`), **per-line / per-user send budgets** (only the per-user 30 / 10 min limiter exists, per instance), **outgoing calls**, the **phonebook** add-in (S-PB).
  - **A credential slot on RC voicemail rows if a second RC credential ever appears** (comms archive S1c, 2026-10-14). RC voicemails (`comms_media.source_table 'rc_message'`) have no call row, so the media sweep fetches them with THE one RC credential in `phone_lines`; with two it parks them and alerts "ambiguous" (`services/commsArchiveMediaSweep.js`) rather than guess. The fix then is to record the listing credential on the row at discovery (a column, or a per-credential source_table).
  - **Comms archive admins → a `users.roles` capability when the roles arc lands** (comms archive S1b, 2026-10-14). Interim per Fred's R9 ruling: `app_settings comms_archive_admins` (CSV of users.user ids, SU console only, seeded `1`). The swap is one function: `services/commsArchiveAdmin.isArchiveAdmin`.
  - **A release route for over-cap transcriptions** (comms archive S2, 2026-10-14 — deferred to S4, which owns `routes/api.commsArchive.js`). A call over `comms_stt_max_min_per_call` is skipped `over_cap`; until the route exists an SU releases it from the db console (the UPDATE in `ref/COMMS_ARCHIVE_DESIGN.md` §6.5 and `manual/08-Admin-Tools/09-comms-transcription.md`). The service function is `services/commsTranscribeSweep.releaseCap(db, id, {userId})`; the route adds the `isArchiveAdmin` gate, a reason, and the `release_cap` audit action (§7).
  - **Phrase search for transcripts** (comms archive S6, 2026-10-14 — deferred by ruling). `POST /api/comms-archive/search` AND-s word prefixes; quotes are dropped like any punctuation. A phrase term would be `+"w1 w2"` built ONLY from tokenized words (never the raw text) — and InnoDB matches a phrase only when every word in it is indexable (3+ characters, not a stopword).
  - **Restrict / purge per CALL (all recording parts), or cascade to sibling parts** (comms archive S4, 2026-10-14; manager ruling on J4). A call can hold more than one recording (`comms_media` rows split from one placeholder — Quo can list several per call, RC sessions too); the hub shows parts 2+ as "Part 2…" Listen buttons that follow the call's visibility, but Restrict / Purge act on ONE row and `setRestricted` cascades only to `stt_raw` children — restricting part 1 leaves part 2 readable. 0 multi-part calls live at S4.
  - **Comms archive health → its own Admin tile** (comms archive S4, 2026-10-14). The SU health read (`GET /api/comms-archive/health`) is a collapsed section of the System Alerts pane for now: the Admin grid's comms row (`public/js/featureRegistry.js`, "short by design until the comms hub's phone/phonebook admin tiles join it") was being reshaped by the access-control arc (A5 entitlements) at the time. Give it a tile of its own once that settles — file an `fred/admin_surface_coord` entry first (launcher surface). Admin is a firm page (launcher-nits C4): the new registry item lists only in All until the firm places it on its Admin page — the slice ships that placement too (Fred, in the arrangement editor, or a checked data step).
  - **Per-contact activity flow** (Fred, 2026-10-12 — its own story, not the comms hub): on the contact page, one timeline of everything with that client — calls, texts, email, meetings — in time order.
  - **RECORDING-cue precision** (comms summary v4.2, 2026-10-16 — accepted residuals; the cues are live-measured as they stand: 0 false no-speech skips over all transcripts). `RECORDING` (`services/commsSummarizeSweep.js`) still (1) matches a receptionist's "Please leave your name and number and a brief message and he'll call you back" — this suppresses only the guided retry for that speaker, and the no-speech gate drops just that sentence; (2) misses a comma-less menu, "for billing press 1" / "to send your message press 1" — a needless summary, the safe direction; (3) misses a first-person recorded greeting "If I don't answer, please leave a message and I'll call you back" — the conditional exclusion meant for a caller's own words; also the safe direction. Any change re-runs the live gate measurement before it ships.
  - **Editable derived text** (Fred, 2026-10-13, deferred — not in the comms-archive arc's slices): let a user correct a transcript or rewrite a summary. Needs an edited-by/when stamp, the edited version winning over the AI text in display and FULLTEXT search, and a story for how it sits with the "AI-generated — check the recording" label (COMMS_ARCHIVE_DESIGN R8).
  - **Live transcription** (comms archive design §15 — deferred, nothing built). A call is transcribed only after its recording is archived (`comms_transcribe_sweep`, every 2 minutes); transcribing during the call would be a separate pipeline.
  - **Comms evaluation human review — ON HOLD** (Fred, 2026-10-24). 1 of the 26 `comms_eval_items` has a `comms_eval_reviews` row (live 2026-10-28), and the items' summaries were made on earlier prompt versions (v4.1 / v2), not today's v4.2 (`lib/aiPrompts/commsSummary.js`).
  - **Summary speaker attribution on merged turns** (comms summary v4.2 grade, 2026-10-24: 2 POOR in a sample of 50, media 2136 and 1591). Where diarization merges two speakers' turns, the summary can attribute what one said to the other. A candidate for a later revision of `lib/aiPrompts/commsSummary.js`; nothing scheduled.
  - **Self-address validator residuals** (`services/commsSummaryGround.js` `addressesOwnName`; low impact). 2 false positives remain after the guided retry (media 3093 and 1996): the prose is right but the JSON party names are blanked. A call with 3+ substantive speakers is never retried (`commsSummarizeSweep` retries only two) and only has the names blanked (media 289, 2404, 1832, 1871).
  - **Conversations-list query cost.** `listConversations` reads EVERY row of the line through `idx_phone_event_line` on each page (`event_type` / `suppressed` filter after the lookup; HAVING filters the aggregates, not the walk). Live 2026-10-12, line 1: 6.6K index rows, 801 groups, 15.7 ms (13.5 ms when the list was texts-only — calls joining cost only the bigger aggregate); every other line < 1.4K rows. **All numbers** (`listAllConversations`) groups every row of every READABLE line the same way: live 2026-10-12 for the SU (18 lines) 9.3K rows → 1,648 numbers, 20.7 ms; its merged call log walks `idx_phone_event_processed_at` backward (0.4 ms) and a merged thread `idx_phone_event_other_party` (0.2 ms). If a line grows ~10×, keep a per-line-per-number summary row (last id, count, lines) maintained at ingest, or page on a `(line_number, other_party)` index.
  - **Phone search query cost** (slice PS, 2026-10-14). `?q=` adds one predicate to the four list reads (`other_party LIKE '%digits%' OR other_party IN (…) OR id = ?`) and runs up to three matchers first — the two name matchers, and for digits (bare or `#`) the ref matcher's PRIMARY-key lookup (a const read; live 2026-10-15 4–5 ms, the endpoint's floor). Live 2026-10-14 (10.7K rows, 5 active / 20 lines): contact matcher 10–11 ms (scans `contacts`, ~1.1K rows), case matcher 9 ms (scans `cases`, ~1.1K), All-numbers list 24–27 ms (scans the log), one line's list 24 ms (forced `idx_phone_event_line`). The one that grows with the log: the merged **call log** with a RARE match walks `idx_phone_event_processed_at` backward to the end — 39–42 ms for 0 rows. If the log grows ~10×, give the number matcher an index it can use (a reversed-digits or suffix column for `LIKE 'x%'`), or drive the search reads from `idx_phone_event_other_party` with the matched number list.
  - **Pending-bubble echo** (S-PH review note): a text sent from the pane is "waiting" until a matching outgoing text arrives no earlier than a minute before the send, by the CLIENT clock. A staff machine more than a minute fast keeps a stuck "waiting" bubble beside the real one until reload; a lost webhook echo keeps it forever (no expiry). Fix: match on the send response's provider id once the ingest stores it, or expire pending bubbles after the last re-check.
  - **Suppressed-events viewer** and an **orphan view** (events on numbers that are not `phone_lines` rows — 976 live rows at ship, 538 of them inbound calls to one RingCentral number; registering a number as an INACTIVE line makes it readable without making it sendable).
  - **SU step-up asymmetry:** the hub's `POST /api/phone-lines/:id/sms` asks an SU for step-up (the mail-send rule); the staff `/internal/sms|mms/send` path does not (S-PH kept that path's behaviour and added only the grant check). Align one way or the other if it matters.
  - **Grants UI for non-SU managers:** phone-line Access lives on the SU-only Connections pane; a `can_manage` holder can use the API but has no screen (same gap the mailbox grants had).
  - **Admin access for non-SU archive admins** (comms archive NOTX, 2026-10-15 — Fred undecided beyond the first step). Done: the do-not-transcribe dialog is one module (`public/js/ycNoTranscribe.js`) opened from Admin → Channels → Phone lines (SU-only) AND from comms.html's admin-tools slot (`#commsAdminTools`, the tabs row's right end, Phone tab, archive admins via `GET /api/comms-archive/admin` — a soft gate; the routes are the real one), so SS (roles admin,staff,attorney — not su) now has the screen through Comms. Still open for the other admin surfaces (mailbox / phone-line access, the mail tools): (1) keep them SU-only; (2) an admin tab — or more slot buttons — in comms.html: the slot is where this grows, one `ADMIN_TOOLS` registry entry per tool (a tool with another gate adds its flag), and it tears out in a handful of deletions (recipe above the registry); (3) open selected SU pages (Connections, Users) to admins, never the irreversible ones (the DB console) — needs an SU / admin / IT tier map; (4) a new small admin page with basic settings. The module can be hosted on any of them.

- **Inter-office chat (design v0, 2026-10-12)** → `ref/CHAT_DESIGN.md` (living doc; design-only, nothing built). Staff messaging anchored to cases/contacts/tasks, hosted as the comms hub's third tab; part of the clean-surface restart. Build gated on the Cloud SQL cutover settling; DM privacy (OQ1) and the pulse audit exemption (OQ4) await rulings.

- **Custom fields: per-case-type scoping as data (if it gets common).** Since 2026-10-06 a case field meant for some types is a `show_when` on `case_type` (one Custom Fields section, mounted by every Case Details variant). `show_when` v1 is ONE condition, so a type-scoped field cannot also carry a second condition. If that bites, add a first-class `case_types` (JSON list) to `field_defs`, ANDed with `show_when`, rather than growing v1 into and/or trees.


- **SMS auth-only migration — done for SMS.** Both phone drivers authenticate through their Connections credential (`buildHeadersForCredential(db, credential_id, url)`); the dead `quoService.js` / `smsService.js` were deleted 2026-10-28 and `ringcentralService.js` (with its `app_settings.rc_token` OAuth state) 2026-12-20. `routes/ringcentral.js` followed 2026-12-24 (never a hit in `legacy_route_log`). What is left of the RingCentral retirement is the `rc_token` row and the `phone_lines.credential_id` NOT NULL contraction (`startup/init.js` checklist). The same pattern applies to email (`emailService.js`) once SMS is done — `email_credentials.smtp_pass` (ENCv1-encrypted since 2026-10-08) also goes away as part of email's migration to Connections.

---

## Security cleanups (mostly blocked on legacy frontend retirement)

- **A blocked signature left off in silence, two places.** `sendEmail` answers
  `signature_blocked: true` for a message it sent, but (1) one the send gate holds
  (`sendGate.holdMessage`) comes back as the held object before the signature is
  looked at, and its later release only writes a console warning; (2)
  `campaignService`'s `executeSend` drops the flag, so a campaign with "include
  signature" goes out without one and no result row says so. Both need a sender whose
  stored signature fails `lib/signatureHtml.js`, which no writer can store any more.

- **The page refuses some dense signatures the server accepts.** `tooBig`
  (`public/js/signatureBlock.js`) refuses when tags times formatting tags pass 100,000:
  about 30 table rows with six formatting tags in each, or more than about 220 links.
  The sending pages then say it is too complex to show, and it is not added. The live
  signatures score 174 at most. A real fix is to parse off the main thread with a time
  limit, not a hand-written model of the parser: one was written and fooled four ways.

- **The Designer's CSS check can be blinded by `/*` inside a quoted string.**
  `cssNormalize` (`lib/emailDesignRules.js`) removes comments before it knows about
  strings, so in `content:"/*";background:url(data:x)` everything after the `/*` goes
  unjudged and `cssProblem` answers null (shown in jest, 2026-12-27). Rules 8 and 9 for
  email designs lean on it. Signatures do not: `lib/signatureHtml.js` refuses `/*` first.

- **The `yc_pabbly` database account is locked, not dropped** (2026-12-25). It
  holds every right on tenant 1's schema, from one address, and nothing had
  logged in as it in the 11 days the server had been up. Locked as the
  reversible step (`ALTER USER … ACCOUNT UNLOCK` undoes it). If nothing has
  asked for it by late January 2027, drop it as root. An integration that
  does need the database gets a new account granted its own tables only.

- **Staff credentials: the three old columns leave `users`** (`lib/userSecrets.js`; AI_CONTEXT §30). The code that stopped naming `password_hash`, `reset_token` and `reset_expires` on `users` must be live, with nothing older still serving. Then, from an up-to-date main: `node scripts/usersCredentialColumnsDrop.js` (CHECK), then `--apply`, then the column-grant query it prints, as root. Its GO closes this entry.
  - **Rolling back:** never to any build before 48a35d0: every one of them takes the hash from `users`, stale by now, and a slice-A build (b8f5222 onward) also copies those stale values over `user_secrets` at its next write, which rolling forward again does not undo. Slice B (48a35d0) is safe until the DROP and not after it: it writes the three columns.
  - The strip and deny lists that name the three stay (`routes/api.firmData.js`, `routes/api.users.js`, `services/resolverService.js`, `lib/caseySqlRules.js`, `lib/internal_functions/db.js`, `lib/internal_functions/users.js`, `lib/reportSchema/manifest.js`): `user_secrets` has columns of the same names, and a list fails closed.

- **`password` in the strip lists** (`lib/internal_functions/db.js`, `lib/internal_functions/users.js`, `services/resolverService.js`, `lib/caseySqlRules.js`) names a column `users` no longer has (dropped 2026-12-23, `scripts/usersPasswordColumnDrop.js`) — harmless, optional tidying; `query_log` still has a column of that name.

- **`// TODO: REMOVE` markers** scattered across the codebase — clean sweep at the same time.

- **`jwt_api_audit_log` stores every request body** (lib/auth.jwtOrApiKey; only password-like keys are redacted). A route that refuses free text — the comms evaluation's score route accepts only numbers, booleans and tags, and audits a refusal as "invalid request" without the field — still has whatever the client sent recorded there, refused or not. Decide per route class whether bodies are logged at all (allowlist of loggable routes, or log only the key names). Found in the lane D review, 2026-10-14.

- **`email_credentials.smtp_pass` → Connections** — the column is ENCv1-encrypted (2026-10-08: API encrypts on write, SMTP adapter refuses non-encrypted values, backfill run); what remains is replacing it with a Connections `basic`-type credential row. Either as part of email's auth migration (above), or as its own pass.

- **JWT storage decision + liveHost's last token read (2026-10-05).** The
  token-binding cleanup (apiSend/uploadWithProgress as the only transports,
  frozen bindings, path guard + redirect:'error', role gates off
  firmData.currentUser — AI_CONTEXT §3 "Client token discipline") shrank the
  client token surface to ONE read outside the shell:
  `public/forms/liveHost.html`, a standalone tab that re-reads localStorage
  `jwt` per call by design (picks up a fresh login in the main tab without a
  reload). Moving the token out of localStorage/window (closure-held,
  cookie, whatever the storage decision picks) is now a shell-plus-liveHost
  change only. Decide storage; liveHost likely becomes a shell-hosted pane or
  gets a postMessage token broker.

- **`create_cta`: a resolved `{{placeholder}}` can read as an authored
  `[[input:x]]` (2026-10-11, CTA S3i review).** Inline bindings are SU-mint
  only, so the wide form is closed. The narrow one predates S3i: a workflow
  mint param whose RESOLVED value is exactly `[[input:x]]` (declared on that
  option, into an opened param) binds — `{{var}}` alone,
  `{{empty}}{{var}}`, `[[input:{{field}}]]` — because the service sees only
  resolved params. No workflow does this today (WF27's
  option declares no inputs). Fix in `lib/internal_functions/cta.js`, not the
  service: tell authored bindings from resolved text before the `{{...}}`
  pass (the engine would have to hand the step its unresolved config), or
  refuse a whole-value marker on workflow mints unless the step lists it in
  an explicit `bindings` param. `ref/CTA_DESIGN.md` §12 "Known landmine".

- **Row renders: escape every data field (app-wide sweep).** Rows are built
  as HTML strings from server data, and stored free text (names, dockets,
  statuses, labels) reaches them from intake. Done (wsurl, 2026-10-15): S0 the
  shell's file-open path (quickPick, picker, addFile), S0b every file-open
  link, S0c every field in index.html's tabCasesGet / tabContactsGet / calxGet
  / tabEventsGet / tabApptsGet / tabLogGet, case.html's tabLogGet /
  putClients, and contact.html's tabLogGet / putCases. Still raw, seen in
  passing, not hunted: case.html putAppts and contact.html putAppt (cells,
  plus status and dates quoted into apptUpdate onclick source), both pages'
  putEvents, case.html's pipeline widget (`pwOverride('${k}')`), tasks.html's
  other cells and taskModalAction, and every page outside these three. Also
  seen raw during wsurl S-links: the link TEXT cells of get_events
  (lib/internal_functions/events.js) and get_appointments (appointments.js)
  html rows. Tools:
  escText / escAttr / fileLinkHtml in scripts.js; data-* or a bound listener,
  never data in onclick source.

- **Workspace URL — deferred levels (wsurl, 2026-10-16).** The protocol
  (ref/AI_CONTEXT.md §12 Workspace URL) stops at the levels built so far.
  Done (ui-custom S5c-a): automationManager and caseConfigManager report
  their sub-page. Next: the other drill-panel panes with sub-tabs
  (portalManager.html has the same SUB_PAGES shell); the HOST role
  inside case.html / contact.html, once a nested pane (documents, tasks,
  widgets) gains a vocabulary — today a deep link into a file keeps only its
  tab level; tasks.html as a leaf (then move the wsurl harness's (3s) ?open=
  check to a pane that still has none, or to the panel-pane path).


---

## Operational

- **A workflow step that fails on EVERY run stays a warning.** `_scanWorkflows`
  (lib/alerting.js) files an ignore-policy step failure inside a
  completed_with_errors execution as `warning` — never emailed. wf27 step 44
  (query_ai, website-lead triage) failed on all 4 leads 2026-10-23→26
  ("aiService.call is not a function", a load-order cycle — fixed, CLAUDE.md
  lazy-require line) and nobody was told. The alert convention says repeated
  → error: escalate when the same (workflow, step) failed in N consecutive
  executions (or N within a day), the sequence scanner likewise.
- **`DELETE /workflows/:id` answers 500 on any workflow that has ever run.**
  `fk_workflow_executions_workflow` is `ON DELETE RESTRICT` (steps and
  versions CASCADE), so the route's final `DELETE FROM workflows` fails, the
  transaction rolls the step delete back, and the caller gets a generic
  500 "Failed to delete workflow" — the route's own header says so. Nothing is
  lost, but the answer reads as a server fault. Fix: inside the transaction,
  count `workflow_executions` for the id first and answer 409 "N executions —
  deactivate instead" (`PUT` `active: 0`); keep the 500 for real faults.
- **Manual workflow start and resume still DETACH `advanceWorkflow` after the
  202.** `POST /workflows/:id/start` and `POST /executions/:id/resume`
  (`mode: 'resume'`) answer, then run the advance in an unawaited async block —
  the post-response path Cloud Run CPU-throttles, which the 2026-08
  background-CPU slice removed from hook/trigger starts
  (`actionDispatchers.deliverWorkflow`: INSERT, then `await
  scheduleResume(executionId, new Date(), 1, db)` before returning). A long or
  code-heavy run started from the editor therefore crawls (the 20–45× slowdowns
  and vm-watchdog timeouts the slice measured) and dies with the instance. Fix:
  same shape as deliverWorkflow — `await scheduleResume(...)` before the 202,
  no detached block. Tradeoff for Fred: the run then starts on the queue, not
  in the request — normally within a few seconds (the ≤ 90 s Cloud Tasks
  doorbell, `enqueueResumeDispatch`), up to the 60 s `/process-jobs` tick when
  the doorbell fails — and the 202's `status: "processing"` would read
  `queued`. The single-step resume mode runs synchronously and is unaffected.
  A third site has the same detached block: the resume after a
  `request_decision` answer in `routes/decisionActions.js` (after it flips the
  execution and deletes the pending timeout resume) — fix it in the same slice.
- **WF27's decision-outcome notes are unlinked.** `logDecisionOutcome`
  (`lib/internal_functions/decisions.js`) links an outcome note to the
  execution's contact, but every WF27 ("static site hit") execution has
  `contact_id` NULL (84 of 84, 2026-10-17): the workflow sets no
  `default_contact_id_from`, and nothing fills the contact in after its
  intake step creates one, so all its outcome notes float free. Options:
  set WF27's `default_contact_id_from`; backfill the execution's
  `contact_id` from the intake step's output; or link the note through
  `lead_case_id`. Any of these changes a live workflow definition — CLAUDE.md's
  rule for scripts that mutate automation definitions applies.
- **Case creation's remaining gaps (the chokepoint itself is now closed).**
  `caseService.createCase` was extracted 2026-09-25 (Fred's ruling, custom-fields
  S6-B) and is the only `INSERT INTO cases` in the repo, guarded by a test. What
  it deliberately did NOT absorb, because the two callers genuinely differ, is
  still open: (a) **no transaction** — `intakeService.intakeCase` writes `cases`,
  `case_relate` and `log` as three autocommitted statements on the pool, so a
  failure between them leaves a case with no Primary link; closing that means
  absorbing the linking, which changes the petition route's idempotent
  `ensureRelate` semantics. (b) **No log row on the petition path**, where intake
  writes one — the two creation paths disagree about whether a case birth is
  logged at all. (c) **`case.created` is still a hand-built `data` subset** on
  both callers (custom fields now ride it, S6-B, but no core column was added);
  a live rule matches on `not_exists` over two of its keys, so any change there
  is a behaviour change, not a cleanup. Do these as their own slice.

- **Case field edits reach no log at all.** Found while ruling the custom-fields S4 log question (2026-09-25) and confirmed: `caseService.updateCase` writes no log row, and there is no `after_case_update` trigger — `cases` carries only `trg_cases_ct_compat_ins/upd`, which are case-type compatibility, not logging. So changing `case_status`, `case_stage`, `case_rec`, a date or anything else on a case leaves no trace in the case's log, while the equivalent edit on a contact does (the `after_contact_update` trigger covers 17 named columns). The only `type:'update'` row a case ever gets is the `mergeCases` snapshot. S4 deliberately did NOT half-close this — writing cf_ log rows on cases would have made admin-defined fields better-logged than every built-in column. Closing it properly means an app-side write in `updateCase`, which every case writer then inherits (`routes/api.cases.js`, `courtReview`, `update_case`, the inline Overview `onchange` handlers in `case.html`), so it is its own slice with its own volume question — a busy case would gain a log row per keystroke-ish save. Decide extend-vs-accept deliberately; don't let it ride into an unrelated change.

- **After the Cloud SQL move (2026-10-13) — cleanup, in this order.** Record:
  `ref/archive/DB_MIGRATION_2026-10.md`; current setup: `ref/INFRA_GCP.md`.
  (1) Now: raise the GCP budget alert to ≈ $70 (the bill is ≈ $42/mo with the
  commitment, `INFRA_GCP.md` §2; the alert was set for a ≈ $8 bill). The
  Budget API is disabled on the project: set it in the console, Billing →
  Budgets & alerts. (2) DONE 2026-10-27: the 1-year
  committed-use discount, $0.05/h discounted to 2027-10-27, no auto-renew
  (`INFRA_GCP.md` §2) — decide the renewal before it ends. (3) DONE: the
  cutover copies of client data are deleted (Cloud Shell's home and the
  migration bucket, 2026-10-14) and the SiteGround database is gone
  (2026-10-25). Cloud SQL's own backups and 7 days of point-in-time recovery
  are the safety net from here. (4) DONE: the NAT chain
  (connector, NAT, router, static address, subnet) is deleted; the app has no
  fixed egress address (`INFRA_GCP.md` §1).
  (5) No server-wide SELECT time limit exists, the old host had none either,
  and none is wanted as an instance flag: it would interrupt dumps and exports
  (`INFRA_GCP.md` §7). Only if runaway app queries ever become a problem: set
  `max_execution_time` per session in `startup/db.js`'s pool.
  (6) The 30 s pool idle recycling in `startup/db.js` was sized for the old
  host's 60 s `wait_timeout`; harmless, revisit only if connection churn ever
  shows up in a profile.

- **Cloud Scheduler interval.** Currently 5 minutes (set conservatively at launch). Drop to ~30 seconds when comfortable. Pure GCP config change, no code.

- **Single-instance vs multi-instance Cloud Run rate-limiting.** The Bottleneck limiter in `services/adapters/phone/ringcentral.js` is per-process — multiple instances each have their own limiter and don't coordinate. Latent issue at current volume. Future fix is Cloud Tasks per-credential queues; design captured in the shelved driver doc §2.10. Don't act unless rate-limit failures actually surface.

---

## Hygiene

- **Test-suite governance arc (Phases 2–4 of the 2026-10-18 test-suite review;
  independent review's verdict 2026-10-21: adopt with amendments).** Phase 1's
  first pass shipped 2026-10-21 (trigger vm timeout, Dropbox backoff on a fake
  clock, caseId aggregation, wsurl microtask tick); still open from it: phone-search / form auto-advance
  fake timers, the comms wall-clock benchmark, the mascot clock (entry
  below). Remaining: (2) lanes + truthful scripts — dependency-gated suites
  (37 mysql, 3 Chromium/PDF, 1 Dovecot) out of ordinary discovery, each lane
  with a command, owner and cadence (the mysql suites run on no schedule
  today); (3) consolidate ONE feature family through an assertion-to-risk map;
  (4) runtime budgets per lane, a reason required for any new real-time test,
  flaky tests tracked as owned defects. Constraints: the default `npm test`
  stays the FULL suite; `land.sh` (the real gate — it waits for the GitHub
  Actions run on the landing SHA; cloudbuild runs no tests), `local/heavy-gate.sh` and CLAUDE.md change
  together in one slice; inventory/governance tests (settingsInventory,
  manualReadmeCoverage, CTA eligible-set, ctaInputs, scriptGuard) and
  CLAUDE.md-required timing guards are exempt from pruning (redesign a timing
  guard as a scaling ratio, never move it out); lanes are separate config
  files, not jest `projects` (a bare `npx jest` collects every project);
  pruning a slice-named suite must be mutation-proven and update every doc
  that cites the file. Review: `local/to review/TEST_SUITE_INDEPENDENT_REVIEW_2026-10-18.md`
  (gitignored).

- **Twin red on main (found by the YisraMail P1 worker, 2026-10-29; MySQL
  8.0.46, each twin on its own fresh DB; identical on `f838db7` and the slice).**
  `keyTasks.mysql` 2/15 fail: the PRE-D3 tests expect no `task_session_key_id`, but the tables
  they build now carry it (D3 applied, dump regenerated) — a 200 where they
  expect 500, and the migration CHECK says "already applied". Test drift, not
  code; nothing runs twins on a schedule, so nothing caught it.

- **`commsEval.mysql` G4 is flaky (2026-10-29).** The audit statuses come back
  out of call order (`rejected_not_su` / `rejected_no_elevation` swap) though
  `audits()` already orders by id — so the audit INSERTs land in a different
  order than the calls. Failed 2/2 on `f838db7` and 3/4 on the P1 slice, which
  does not touch it. Await the audit write in the route, or assert the
  statuses as a multiset.

- **`safeCodeMode` "an allocation bomb is refused" times out under load
  (2026-10-29).** On a loaded 2-cpu box the bomb hit the 10s script timeout
  before the memory cap ("Script execution timed out", expected /memory/) —
  one full-suite run on `f838db7`; it passed in the next run. A timing guard:
  redesign it to reach the cap faster (bigger chunks) rather than lengthen
  the timeout.

- **Mid-width table exposure beyond the fixtures (ui-custom H3, 2026-10-15).** H3 gave
  Events / Calendar list (shell) and case People / Appointments their own scroll box at
  769–1299px (pane 769–1079px in case.html); the survey is clean at 320–1200 on its
  synthetic rows. Not covered: `contact.html` has its own copy of the phone table rule
  and the same mid-width exposure; `forms/issn.html` has the same `.yc-section-pair`
  (the `flex-wrap: wrap` one-liner applies); with REAL data (long addresses, emails)
  the shell Cases / Contacts / Appts / Log tables, the case Events / Log tables, and
  People even at ≥1300px can still widen the page. Dropping the bands' upper bound is a
  one-line fix (a scroll-box table that fits renders identically) but would clip any
  popover inside a cell under `overflow:auto` — check cells first. Bundle with the
  next slice touching those pages.

- **Mascot behavioural tests wait in wall clock (2026-10-15).** `tests/mascotSkins.test.js`
  drives the engine on real requestAnimationFrame at `Mascot.speed(n)` and polls with
  `Date.now()`/`setTimeout`, so results depend on how many frames a loaded machine
  delivers. "a finished web starts the next one at overlap" NO-GO'd a land.sh run
  (d≈4.5 vs >12) and is `test.skip`ped until this is fixed; the file's header lists it
  and the fetcher test as known loose ends. Fix: a deterministic clock the tests can
  step (engine-side tick hook or jsdom fake timers + rAF), then un-skip. Own small arc;
  the deterministic contract checks in the same file stay the shell's engine gate.

- **Migrate the case-merge span onto `withTransaction` (docs review #2, 2026-10-13).**
  `services/caseService.js` case-merge (~:2187) is the one transaction span on a raw
  `getConnection()` with manual begin/commit/rollback — the sole exception to the
  CLAUDE.md doctrine. Fred's ruling: leave it working for now, migrate "at some point
  or another" — bundle with the next caseService slice, never standalone.

- **AI_CONTEXT coverage arc (filed 2026-09-14, ruled 2026-10-13).** AI_CONTEXT has
  zero sections for: e-sign, portal, YisraForms/form templates, reports (+ the rest of
  the 09-14 census in the old debt item). Own arc, one register-density section per
  slice (what + invariants + pointers, built from a verified code read), e-sign first.

- **SweetAlert2 cross-frame inline-onclick audit.** `Swal` popups render in the parent window's DOM, so inline `onclick="…"` attributes inside a Swal `html:` template literal resolve against parent scope and fail with `ReferenceError` for any iframe-defined function. Three instances of this bug in image-library delete buttons (`campaign.html`, `communicate.html`, `sendingform.html`) fixed in May 2026 — but the pattern is easy to repeat. Sweep all iframes (`case.html`, `contact.html`, `automationManager.html`, etc.) for `onclick=` inside any Swal `html:` block; replace with `class` + `data-*` attributes bound inside `didOpen`.

- **`rc_messages_log` table rename.** Quo also logs there despite the `rc_` prefix. Rename to `sms_messages_log` (or similar) when there's a quiet window — touches every SMS-related call site, so bundle with another sweep, don't do it standalone.

- **Route handler naming.** `scripts/updateRoutes.js` writes `ref/routes.md` — a grep-able access-control matrix with middleware and handler columns per route. Handlers passed as inline arrows (`router.get('/x', mw, (req, res) => {...})`) show as `<anonymous>` in the handler column; named function declarations, `const`-bound arrows, and named function expressions all get picked up by `Function.prototype.name`. When you touch a route file for any reason, name the handlers in it — verb+noun matching URL semantics (`getCases`, `createWorkflow`, `cancelExecution`). No dedicated naming pass. Worst-offender files visible by skimming `ref/routes.md` for sections heavy on `—` in the Handler column. Pairs with the `requireAuth` self-naming convention (see Slice 1 of the client portal work) — together they make `ref/routes.md` a navigable auth + routing map.

- **UI consistency leftovers (mobile arc, closed 2026-10-06).** Labels and hints are unified (AI_CONTEXT §12); still open:
  - **Injected-CSS load order — root cause.** `scripts.js` appends its `<style>` blocks before `style.css`'s link, so every tie goes to style.css; four dialogs needed a specificity bump (CLAUDE.md). Moving the injection after the sheet fixes it at the source but flips EVERY tie at once — needs a full before/after harness at 320–1280, not a drive-by.
  - **Checkbox/radio option labels** ("Active", "Notify assigner…", "All-day event", "SMS") vary: 13px `--text-2`, 0.9em, inherited. The next "one look" layer.
  - **yc-forms sizes are rem-based** — `.yc-label` 0.92rem (14.72px), `.yc-sublabel` 0.8rem (12.8px) against the app's 14/12px tokens. Converge when yc-forms is next touched; check that every page loading it also loads `theme.css` first.
  - **The mobile survey asserts overflow only.** The label/hint uniformity checks were session-scratch Playwright scripts; a `--looks` mode in `scripts/mobile-survey/` would make them a gate.
  - **Hoist `.yc-flabel`/`.yc-hint` into theme.css.** The theme.css-only Admin panes load neither style.css nor scripts.js, so each needs a local copy (ctaManager.html has one with the §12 values; toolManager.html styles `.field label` its own way — uppercase 11px muted). One theme.css definition would collapse the four must-move-together places (AI_CONTEXT §12) to one and retire toolManager's divergence (docs review, 2026-10-13).

- **Manual viewer leftovers (manuals-ui arc, closed 2026-10-15).** The viewer itself: AI_CONTEXT §12 "Manual viewer". Deferred:
  - **Operator view.** A toggle hiding each chapter's `## Technical reference` half (29 of 82 chapters are split For operators / Technical reference). Deferred because the outline already skips it, and a hidden half must reveal itself when a search hit lands inside it.
  - **The mobile survey's sideways-scroll check is per-pane opt-in.** `measureBox` (survey.js) catches a pane whose body scrolls sideways inside its own box — a blind spot of the document-width check — but only the Manuals surfaces pass a box selector. Generic needs a per-pane "body box" selector.
  - **marked loads from a pinned CDN build.** Search lands a hit by heading ORDINAL, so the server's heading parser must count what marked renders. After any pin bump run `node scripts/mobile-survey/manualOrdinals.js` (GO/NO-GO).
- **heavy-gate.sh hands a freed slot to whichever waiter retries first, not the longest waiter** (2026-10-15: a run queued 66 min while later arrivals took the browser slot). Decision (Fred, 2026-10-15): MEASURE first — the same day's per-width survey rule and browser-before-cpu ordering removed the two big causes of long waits. Escalation, cheapest first: (1) aging — a waiter's poll interval shrinks with time waited (5 s → 0.5 s after ~10 min), so long waiters almost always win, ~3 lines, no state; (2) ticket queue (mkdir'd sequence numbers, lowest live ticket wins, dead pids reaped) — strict FIFO, ~30 lines + a stress test; (3) a launchd-run node daemon owning the queue — strict FIFO + a live queue view, but a daemon to maintain and a fallback needed when it's down. Rejected: a Claude "guard" session (tokens per poll, every message wakes a session for a full turn, must be started by hand, single point of failure) and `flock` (no FIFO guarantee either). Trigger to escalate: a run waiting 15+ min behind later arrivals. Second defect, same file: a `browser` run takes its cpu slot BEFORE waiting for the browser slot (`acquire cpu` then `acquire browser`), so every queued browser run sits on a cpu slot doing nothing — two queued surveys starve jest/landings entirely. Take browser first, then cpu. `local/` is gitignored — this entry is the only record.

- **Unify the placeholder modifier chains (docs review, 2026-10-13).** `services/resolverService.js` and `lib/unplacehold.js` carry independent private copies of every formatter (phone, email_mask, ssn_mask/ssn_last4, …) and disagree on empty source values (resolver leaves the raw placeholder; unplacehold resolves to `''`); a third copy of SSN masking lives in `esignPrefillService.ssnMasked`. Pinned by `tests/ssnModifiers.test.js`. Unify into one lib, or at least a shared formatter table — manual/03-YisraFlow/06-variables-templating.md documents the divergence meanwhile. The workflow engine is the third consumer (Fred, 2026-10-27: plan it): `lib/workflow_engine.js` has no modifiers at all, so step writes refuse any `{{…|…}}` token (`findModifierPlaceholders`, routes/workflows.js). Once the shared table exists, apply it to the workflow engine's resolved values — same syntax, same meaning everywhere, each engine keeping its own scope — and drop that refusal in the same slice.

- **Shared home for the transient-DB-error predicate (docs review, 2026-10-13).** `startup/db.js` `isTransient()`/`TRANSIENT` and `services/fieldDefReconciler.js` carry byte-identical copies. Not importable today: `startup/db.js` module.exports IS the live pool, so requiring it from the reconciler would open a real pool in every test and break its dependency injection. Fix = a `lib/` home for the predicate, which means touching the db layer. Sibling of the SSN-masking three-copies debt (above).

- **Hook raw-input >512 KB is dropped silently (found 2026-10-12, maintenance/hook-spool slice).** `hookService.executeHook` slices the raw-input JSON *string* at 512 KB; `hook_executions.raw_input`/`hooks.captured_sample` are JSON columns, so the write fails (ERROR 3140), the receiver still answers 200, and the event vanishes with no execution row. Never hit in prod (max 24 KB over 31k rows). Fix: store a valid JSON stub (`{truncated:true, bytes:N, head:'…'}`) or reject >512 KB with a 413. Also touches the maintenance spool: a spooled event of 512–900 KB would 500 on replay until the queue's max attempts. Manual (09-yisrahook.md Truncation) documents the defect meanwhile.

- **The Appointments tab stays for now (U9b-P4, 2026-11-12).** Staff use it. Retire it only once the Calendar has an "Appointments" preset and its users have moved by choice; count the tab's use in `jwt_api_audit_log` first.
- **Deadline dialogs live twice (U9b-P2, 2026-10-13).** `public/scripts.js` `eventCompleteDeadline` / `eventCancelDeadline` / `eventPatchStatus` (the Calendar list's quick actions) are copies of `eventform.html`'s `efCompleteDeadline` / `efCancelDeadline` / `efPatchStatus` — the pane's copies can't be reached from the shell. Move eventform onto the scripts.js twins (its action bar then branches exactly as the Calendar list does) and delete its copies.

- **`apptUpdate()` refetches the Appts tab from anywhere (U9b-P2, 2026-10-13).** All six of its write branches call `tabApptsGet(offsets.appts)` unconditionally, so an action from the Calendar list also costs a hidden GET /api/appts (+ calendar-types), non-silent — an empty or failed Appts fetch toasts over the Calendar tab. Dies with the old tabs at U9b-P4; if apptUpdate outlives them, gate the refetch on the Appts tab being the caller.

- **Documentation currency** now has a mechanism (2026-09-14): doc≠code divergences are filed to scratch `ns=docs` at discovery; the weekly docs review (`ref/DOCS_REVIEW.md`) drains the queue and updates `ref/AI_CONTEXT.md`'s currency header. No more ad-hoc drift sweeps.

- **case.html `loadIframes()` calls `Dropbox.embed` unguarded (wsurl S2, 2026-10-15).** dropins.js is external (www.dropbox.com); when it is blocked (an ad blocker, the network) a case with `case_dropbox` throws in boot. S1b's catch-path restore keeps a tab on screen, but the Dropbox panel and the boot's `tabLogGet(0)` are skipped. Fix: guard with `typeof Dropbox !== 'undefined'` (else show the noDB state), plus a test (the wsurl harness's (b7) already blocks dropins.js by interception).

---
---

- **zod advisory via puppeteer-core (Dependabot #29, 2026-10-27).** `puppeteer-core` is pinned at 25.3.0 → `chromium-bidi` → zod 3.25.76; the fix is zod 4.6.6, with no 3.x backport. Only reachable by messages from our own headless Chromium (`pdfRenderService`), not user input — so it's deferred, not dismissed. Fix = bump puppeteer-core (25.16.0 pulls a zod-4 chromium-bidi) and re-verify PDF rendering.

- **`land.sh` could poll instead of watching** (launcher-nits, 2026-10-29):
  `gh run watch` died repeatedly on a broken pipe to api.github.com on this
  network. `land.sh` now reads the run's status and
  conclusion rather than the watch's exit code, watches once more, and otherwise
  ends on an inspect NO-GO; `--local-suite` is the way through. Polling `gh run
  view` until the run completes would remove the failure. `local/` is
  unversioned, so the change leaves no trace in a diff: say so when it ships.

## Carried from AI_CONTEXT §14 retirement (2026-09-14)

Still-live items from the old PENDING/TODO section; verified against code/prod
before carrying (campaign_results UNIQUE key, Pabbly→Trello swap, and the
role-convention item were confirmed done and dropped).

- **Login rate limit 100 → 10** (`routes/auth.login.js` — comment says "change
  to 10 in production"; still 100).
- **Audit-log hygiene:** 30-day retention cron for `jwt_api_audit_log`
  (`query_log` has no writer since 2026-12-19 and is to be dropped). (No stored row carries a Bearer token — 0 match `%Bearer %`,
  2026-10-25.)
- **Sequence templates:** audit `sequence_templates`/`sequence_steps` for
  duplicate `:placeholders` (resolver now throws on DB errors — behavior change).
- **newAppt Swal wiring:** `does_appts` filter + staff dropdown in the appt
  creation Swals on case2/contact2 (drafts reference `u.user_does_appts`,
  should be `u.does_appts`).
- **contact-form.html ApiError refactor:** drop `doRawPatch` +
  `findAuthWindow`, read `err.body`/`err.status` from stock `apiSend`.
- **Slice 3 B.2.b polish backlog:** rename row-level `name="notes"` in
  repeater templates (latent collision); per-row 400 error highlighting;
  "Revive" button in history modal; last-row-removal warning; inline as-you-type
  repeater validation.
- **`contact_phone2`/`contact_email2` cleanup** (Fred): migrate the 1–2
  affected contacts into child tables, then retire the columns.
- **Checklist → task completion hook** — seam identified in
  `computeAndSaveStatus`.
- **Dropbox direct API** for the `docReq.html` uploader (replaces JotForm
  placeholder).
- **Fold `_wfNextRef` into `_wfClassifyTarget`** (`public/automation/workflows.html`):
  the Explain view and the step canvas now each carry their own copy of the
  engine's next_step sentinel table (`end`/`null`/`''`/`cancel`/`fail`/digits).
  One classifier returning a kind, with the two call sites rendering it, would
  keep them from drifting apart from `normalizeNextStep()` independently.
- **YisraHook v1.3 extras** (beyond the v1.1 bullet above): response
  transforms, per-target `no_retry` flag for non-idempotent internal_function
  targets.
- **case.html / contact.html missing `<!DOCTYPE html>`** (found UDS S4b,
  2026-09-23): both render in quirks mode. Bit once already — quirks tables
  don't inherit font-size, so density presets missed their logTables until
  `.logTable` restated `font-size: var(--fs)` in style.css. Adding the
  doctype flips them to standards mode with wide layout blast radius
  (box model, percentage heights); needs its own slice with full harness
  before/after, not a drive-by.
- **`manual/` has no theme/appearance chapter** (noted at UDS close,
  2026-09-23): the Theme page — palette presets, the density row, the
  Advanced token editor, `?notheme=1` recovery — is operator-facing and
  undocumented. One chapter under an existing section (+ README TOC row)
  covers it; `ref/THEME-CHEATSHEET.md` is the developer side, not this.

- **CTA (ref/CTA_DESIGN.md) — deferred v2 features** (§9 there has detail):
  ~~clicker-supplied input fields~~ (ratified → §12, 2026-10-08, S1i/S2i in
  flight); step chaining beyond `result_template`
  tokens; **S5 login tier** (shell deep-link pane + authed respond route);
  `min_interval_seconds` cooldown and nonce
  idempotency (`UNIQUE(cta_id, nonce)`) for repeatable links; per-execution
  retry-from-failed-step; token/password-hash hashing at rest + rotate-PATCH
  (owned by the access-control arc); DB-backed exponential backoff on
  password attempts.
- **CTA S4 residuals** (WF27 v8, 2026-10-07): anchor the recidivism email
  LIKE as `%"<email>` to kill substring matches (`bob@` ⊂ `jimbob@` — 0
  collisions in the 65-email corpus today); optional lowercased `ai_spam`
  re-emit in step 45 (step 3 compares `== 'yes'` exactly; a `"Yes"` fails
  visible, not silent); rollback note: a v8-minted CTA clicked after a
  rollback to v7 content re-gates the lead (v7 ignores `spam_override`) —
  one extra RG alert, no loop; recidivism coverage before 2026-09-17 (wf27
  v5) depends on the raw phone having been typed as contiguous digits; the
  hardcoded bad-IP ranges in the step-44 prompt rot if the campaign rotates
  subnets — revisit against gate data, together with the parked match-list
  idea.
- **CTA tokens copied into readable tables** (2026-12-11, the CTA tier move).
  `cta_links` / `cta_executions` are in the `lib/sqlGuard` SENSITIVE tier, but
  a sent button's `/c/<token>` URL is copied where any `sql.ro` key reads it.
  Measured 2026-12-11 (counts only): of 73 active, unexpired links, 26 appear
  in `mail_messages.body_html`, 15 in `workflow_execution_steps.output_data`
  (`create_cta` outputs `token` + `cta_url`) and at least 4 in `email_log.body`
  (newest 30k rows checked); 232 `email_log` rows and 24
  `workflow_executions.variables` rows hold a token-shaped `/c/` URL in all.
  Fix: redact `/c/<token>` on write in `email_log.body` and in step
  `output_data` / execution `variables` (the mailbox copy is the delivered
  mail and cannot be scrubbed). Hashing at rest would not reach these copies.

---

## Report/assistant least-privilege DB user (ratified 2026-10-21, review Q1)

The reports engine and Ask Casey ran their SQL on `startup/dbReadonly` — the
`yc_ro` MySQL user, which then held `SELECT` on the WHOLE schema. The app-layer
report validator (`lib/reportSchema/validator.js`) was hardened in the
validator-containment arc (2026-10-21) so its table allowlist and `*` ban can
no longer be side-stepped by alternative join/statement spellings, with a
whole-statement word-scan belt over the sqlGuard SECRET/SENSITIVE tiers (plus
`assistant_chats` / `assistant_chat_messages`, moved to SENSITIVE that day).
That closed the known holes, but the validator was still the ONLY barrier — a
future gap in it would have been a breach, not a failed query.

Fred ratified the real fix: a MySQL user whose privileges are **per-table and
per-column**, generated from the manifest, replacing `yc_ro`'s schema-wide
SELECT for reports+assistant. Tables outside `ALLOWED_TABLES` (app_settings,
email_ingest_sources, the assistant chat tables, backups/junk) get no grant;
`DENIED_COLUMNS` (password/password_hash/reset_*, the access tokens, the raw
`custom` JSON bag) are withheld at the column level. Then a validator miss is a
`SELECT command denied`, not a leak.

- **Provisioning draft shipped:** `scripts/reportGrantUserProvision.js` —
  ops-script conventions (one connection from `.env`, read-only CHECK default,
  `--apply` asserts live state → writes → verifies from `SHOW GRANTS` → one
  GO / NO-GO line). It enumerates each allowlisted table's real columns from
  `information_schema` (so generated `cf_*` custom-field columns are covered),
  minus `DENIED_COLUMNS`. The new user's name/password come from env only
  (`REPORT_DB_USER` / `REPORT_DB_PASSWORD` / `REPORT_DB_HOST`), never a CLI arg,
  never committed. Fred provisions it by hand; the arc did NOT run it.
- **Provisioned live 2026-10-22** (`'yc_report'@'%'`, GO: 21 tables / 392
  columns, secrets withheld). Two Cloud SQL lessons baked into the script the
  same day: the account host is `%` (connector presents as `cloudsqlproxy~…`,
  no fixed egress IP) and revokes are TARGETED per SHOW GRANTS line — Cloud
  SQL's root cannot run the global `REVOKE ALL` (no rights on `sys`).
- **Pool split shipped (same date):** `startup/dbReport.js` carries
  reports+assistant (`services/reportService.js` requires it); the public
  `/api/readonly/sql` endpoint STAYS on `startup/dbReadonly`/`yc_ro` BY
  DESIGN — its SU-minted keys are sqlGuard-tiered and legitimately read
  outside the report manifest (`rw_scratch`, information_schema). Until the
  `user_report` / `password_report` env vars exist on the service, dbReport
  falls back to the dbReadonly pool with a loud boot line
  (`[dbReport] … RUNNING ON THE BROAD dbReadonly POOL`). The app-layer
  validator stays regardless — defense in depth and clean refusals.
- **DONE 2026-10-22 — the switch is live and verified.** Fred set
  `user_report` / `password_report` on the Cloud Run service
  (`--update-env-vars`) and in `.env`; verified: boot log shows the
  least-privilege line (not the fallback), a saved report runs, an assistant
  question runs, and a `ycro_` key still reads `rw_scratch` (readonly pool
  untouched). Any future validator miss on the report/assistant surface is
  now a `SELECT command denied`. Maintenance coupling below is the one live
  obligation left.
- **Maintenance coupling:** a new allowlisted table or a newly denied column
  means re-running `--apply` (the grant set is generated, not hand-maintained).
  Note this where the manifest is edited. Exercised 2026-11-18 (storage-seam
  D3d-2b): `entity_folders` joined the manifest, so the regrant ran before that
  deploy; the retired `cases.case_dropbox` leaves an orphaned grant once D3d-3
  drops it — the regrant runs again after the drop (next bullet).
- **A dropped column leaves an orphaned grant** (proved on 8.4.11, opt-out
  drop 2026-10-27). The grant set is read from the LIVE schema, so the
  manifest's column list does not drive it, and a `DROP COLUMN` does NOT fail
  on `yc_report`'s per-column grant: the DROP succeeds and the grant stays in
  `mysql.columns_priv` / SHOW GRANTS, inert, until cleared — and it
  re-attaches to any later column of the same name. `--apply --rotate` clears
  it (its targeted REVOKE of the SHOW GRANTS line succeeds though the line
  names a dropped column; the plan, read from information_schema, no longer
  grants it), as does a root `REVOKE SELECT (<col>) ON <db>.<table> FROM
  'yc_report'@'%'`. The contacts opt-out pair is orphaned this way once
  `scripts/optoutContactColumnsDrop.js --apply` has run, until either clears
  it.

---

*Last updated: 2026-10-21*

## Contact SSN last-4 in API responses (Fred idea, 2026-10-27)

`GET /api/contacts/:id` is a `SELECT *`, so every contact load puts the full
`contact_ssn` in the browser (Casey's A14 click-time recipient re-read included,
which never shows it). Two steps:

1. **Additive, safe any time:** add a derived last-4 field to contact responses —
   strip non-digits first (`ssn.replace(/\D/g,'').slice(-4)`, `null` when empty;
   stored formats vary, 14 of 151 carry dashes). Name it neutrally
   (`tax_id_last4`): orgs keep their EIN in `contact_ssn`. Decide every route
   that returns contact rows (lists, search, case contacts) in the same slice.
2. **Breaking, opt-in:** full `contact_ssn` only when asked (e.g.
   `?include=ssn`), after a sweep of every frontend reader of `contact_ssn` from
   these responses (contact page SSN display/edit, forms prefill, sync-bus
   `changes` diffs). Server-side template resolution (`{{contacts.contact_ssn}}`,
   Form 121) reads the DB directly and is unaffected.

## Someday — low-priority ideas

- **Task forwarding** (2026-10-27): while A is out, new tasks for A go to B
  with a short "forwarded from A" preamble. Hook point: `taskService.createTask`
  (the only task insert). Watch its 1000-char desc cap.

## From the appt_length smallint migration (2026-10-28)

- **`createAppt` has no upper bound on `appt_length`** (Casey caps its card at
  1440; the native route caps nothing). While the column was tinyint the clamp
  bounded it at 127 by accident; it is smallint now, and
  `availabilityService.getSlots` looks back one civil day for overlapping
  appointments — an appointment longer than ~1 day starting ≥2 days earlier
  would be missed. Fix = a 1440 bound in `createAppt` (matching Casey) or a
  wider lookback. Low urgency: live max ever stored is 90 minutes.
- **`routes/booking.js` keeps its 1–127 bookable-length cap** as a product cap
  (the comment no longer blames the column). Raising it is a product decision
  for the booking owner.

## From YisraVideo S5 (2026-11-01)

- **`video_views.contact_verified`'s COMMENT doesn't mention `?ca=`-alone views**
  (they are 0 too), and it still names `?c=`. Reword it with the next migration
  that touches the table; not worth one of its own.
- **iPhone play tracking is unconfirmed.** Desktop Safari and Chromium record a
  full watch; no iPhone has played since `video.played` landed, and none was
  available to test with. Check: `SELECT id, watch_seconds, completion_pct FROM
  video_views WHERE track_token IS NOT NULL AND played_at IS NOT NULL AND
  user_agent LIKE '%iPhone%'`. Repeated `watch_seconds` 0 on played rows means
  the full-screen player isn't reporting.
- **The Clio Grow `inbox_lead_token` stays in the webhook config** of sequence 20
  step 11, versions 1 and 2, rather than in credentials (Fred, 2026-11-01). The
  firm plans to leave Clio; the token goes with that cutover.
- **A hand-pasted embed snippet in `communicate.html` goes out with
  `{{contacts.contact_token|default:}}` literal** (the manual warns). Fix =
  fill it on send, as the Insert Video path does.
- **`ip_hash` on views from before S2 is an unkeyed SHA-256**, reversible for an
  IPv4 address; newer rows are HMAC. They look alike, so a cleanup nulls by id
  below the first S2 row.
- **A token holder who hand-posts the label of a hidden `{{ca}}` button still
  fires `video.cta_clicked`.** They hold a real token, so the only harm is a click
  record on a button they didn't see.

## Gated mysql twins — per-family test databases

Three builder-family twins (listSorting.mysql — which S4 extended with
`field_defs` — and the consent and intake twins) rebuild overlapping tables
in one shared `*_test` DB. Builder families are compatible under the drop-in-
before-hook rule, but the overlap grows with every twin; giving each family
its own `*_test` database (the yisramail pattern) removes the hazard class.
Flagged in the S4-server review, 2026-11-05.

## Cases list — request sequencing

`tabCasesGet` has no request sequencing: an older silent refetch resolving
after a newer one can paint stale rows (and, since S4, leave a newer cf
column blank until the next refetch). Pre-existing race class, widened
slightly by S4's reveal-refetch; a monotonic request token that drops stale
responses would close it for every caller. Flagged in the S4-client review,
2026-11-05.

## List sorts — prototype-key sort_by 500s

Both list SORT_WHITELISTs are plain object literals, so a `sort_by` of
`constructor` / `__proto__` reads an inherited property, composes garbage
into the ORDER BY and 500s with a SQL parse error. Staff-JWT only, not
injectable, pre-existing. The fix is `Object.hasOwn` lookups or null-prototype
maps at both sites. Flagged in the C1 review, 2026-11-04.

## Columns modal — model growth while the dialog is open

A narrow race (R1 review): the Cases/Contacts Columns dialog opened BEFORE the
field-defs fetch resolves lists the old, shorter model; Apply then writes
checkedKeys without the user's turned-on cf column, and keptOn cannot keep a
key the model now knows. The defs fetch runs at login and is fast, so the
window is a boot-instant dialog click. Fix shape if it ever bites: snapshot
the model at didOpen and merge unknown-to-the-dialog keys on save the way
keptOn does. Related: after a FAILED defs fetch, a save keeps the turned-on
cf keys (keptOn) but drops them from cols_order — they reappear at the right
edge; position-only loss, accepted.

## From the booking public-links + thank-you arc (2026-11-19, arc closed) — deferred

- **Per-site booking stats.** Bookings count per view by `appts.appt_view_id`
  (manual 06-Client-Facing/04 "Counting bookings per page"). Not recorded:
  which website sent the visitor, and page visits, so there is no
  visits-to-bookings rate. A view per site is today's answer; a referrer/UTM
  column on the appointment, or a page-view beacon like YisraVideo's, if Fred
  wants funnel numbers.
- **Who booked it, and where (Fred, 2026-12-07).** The log entry for a booked
  appointment — and maybe the appointment itself — should say whether staff
  or the client booked it, and through which page. Today a widget booking's
  "Created" log row has no author (`log_by` 0) and holds only the appointment
  id, type, time and status; the appointment keeps its view (`appt_view_id`)
  and, as `appt_source`, the view's or the link's tag, but not the address or host it was
  booked through (an address in `host_routes` serving the widget on its own
  path), and `appt_source` is NULL when neither the view nor the link
  carries a tag (appt 4038, booked through `www.4lsg.com/yc-smoke-book`).
- **One embed per view per page.** The embed code's iframe id is
  `yc-booking-<slug>`, so a second box for the same view on one page is never
  heard. Fix shape if it bites: a per-copy suffix shared by the snippet and
  the AI brief.
- **Embed help popup is not a mobile-survey surface.** Checked once at
  320/375/1200 with a one-off script (2026-11-19); a `panel:bookingDiv:embed-help`
  sub-surface in `scripts/mobile-survey/survey.js` (fixture views with a long
  title and redirect) would keep it checked.
- **Embed codes and a change of public host.** The host script matches the
  message's origin to its iframe's `src`; after a change of the primary public host an
  old code's iframe redirects and never matches (fails safe: the visitor stays
  on the thank-you). Re-copy codes from Embed help after any such change.
- **A link may never name its post-booking target.** `?ty=` was built and
  dropped: honoured from anywhere it is an open redirect, and a referrer rule
  still passes through redirectors (X's `t.co` becomes the referrer). Don't
  re-add it without a firm-curated allowlist.

## From the AUTO_UI arc (automations UI review, 2026-11-30) — deferred

Evidence that frames all four (RO SQL 2026-11-30): 47 published workflow
versions, every one by IT — no other staff member has authored an automation;
41 live `custom_code` workflow steps across 24 workflows (plus 7 trigger, 8
hook and 2 ingest code bodies) — roughly a third date arithmetic (court
deadlines: filed ± N days), a third webhook payload normalization / field
extraction (Calendly, Jotform, RingCentral, Quo, Clio), a third email-HTML /
task-text composition or a decision flag; the declarative mapper
(`services/hookMapper.js` + `hookTransforms.js`, 23 transforms) runs 5 hooks
and 7 email rules, 0 triggers. Landed: the editor-pane state fix (f8e2b0a),
S1, run links (above), S1b, the server-minted links (`lib/deepLinks.js`), T1,
the `transform` internal function, and T2a, the shared rule builder. Fred 2026-11-30: "the Executions tab has nothing to do
with the other two tabs".

- **Run viewers that select the owning record.** Only the workflow run's
  modal selects its workflow (and only while no step editor is open); the hook
  delivery and the enrollment modals open where the pane stands. Selecting
  the hook / template behind them wants a dirty check on those editors first
  (review r1 of S1).
- **Move the Executions tab out of the step panel.** It is a WORKFLOW-level
  list living in the STEP-level right panel (Edit Step / Test Step /
  Executions), which is exactly how its state leaked into step selection
  (the pane fix). Candidates: a canvas-head button opening the list as a
  modal or a drawer over the canvas; or a fourth column. Decide with the
  plain-English skin below, since both touch the same chrome.
- **Transform step, T2b — migrate the live code steps the rules can replace.**
  T2a landed the shared rule builder (`public/automation/mapperRules.js`) in
  the step editor. The migration edits live workflow DEFINITIONS, so it ships
  as a self-checking apiSend snippet Fred runs (asserts each step's current
  code by hash, PUTs the `transform` step, re-reads, leaves the draft for Fred
  to test and publish). DONE 2026-11-30 for the three court date-shift steps
  (wf 23 → v2, 24 → v5, 25 → v8; each rule guarded with
  `regex:^(\d{4}-\d{2}-\d{2})$` so a partial capture stays blank as the code's
  null did; Fred's call), and later that day, with T3's `add` / `in` / `lines`
  / `lookup`, for wf 27 s9 → v9 (rounds + 1), wf 38 s1 → v2 (the Clio command
  validator; the new step also sets `command_ok`), wf 39 s2 → v2 (docs_missing
  → list + count; `docCount` is a NUMBER now where the code step's set_vars
  mapping had stringified it — every reader coerces) and wf 42 s2 → v4
  (template id → chapter). Each ran through test-step against the published
  code on 4–5 sample shapes before its publish; 41 live code steps became 34.
  NOT expressible: wf 32 s6 and wf 37 s5 / s9 / s13 each fold SEVERAL inputs
  into one flag (`!contactId && first && last`; a scan of an array of custom
  fields by name) — the mapper reads one source per rule. They stay code
  (5–10 lines each, safe mode) unless a multi-source `when` rule is designed.
  The email-HTML composers (wf 27 s1 / s45, 30, 31, 32 s9 / s15, 37 s16 /
  s31, 48, 49, 51, 52, 54) stay code or move to `send_email` + an email
  design.
- **The ingest panes' third mapper builder.** emailIngest.html and
  phoneIngest.html carry their own `.mr-*` rule editor (the second copy T2
  did not lift — different markup, dirty-tracking and action-param plumbing).
  Lift onto `ycMapperRules` when either pane is next touched; the `default`
  gap applies there too.
- **The plain-English skin, the rest of it.** U1 (2026-11-30) did the
  workflow step editor: step types, the "If this step fails" labels, card
  headlines in words, param labels with the raw name as a hint, chips naming
  their target. Still to do: sequences.html's step editor (the same tables and
  `ycHumanize` — its `seqRenderParamField` / card renderer are the mirror of
  workflows'); the function PICKER's option text (shared `fnPicker.js` — seven
  pages; the options read the raw registry names today, "send_email");
  humanizing the Explain view's function names; the inbound "jumped to from"
  chips (number + edge label today — the outbound chips name their target);
  a template gallery behind New Workflow (Duplicate exists). Set aside: labels
  from `__meta` descriptions — they are sentences, not labels; the words are
  derived from the name. Casey remains the non-technical interface
  proper (an "add this step" card) — ASK_CASEY_2's lane.

## From the brands arc — BR2 (2026-12-07)

- **A marketing campaign cannot name the firm's `email`, `logo_url`, `site_url`,
  `public_url`, `sms_from` or `email_from`.** The marketing send resolves
  `{{firm.X}}` from the six-field `firmValues()` snapshot
  (`campaigns.send_snapshot`), strict, and the preview now does the same, so
  both refuse alike. Letting a marketing body carry the logo and the site link
  means the snapshot holds the firm's public identity too. That overturns a
  standing rule — `firmValues()` is the snapshot's shape and does not grow
  (ref/BRANDS_DESIGN.md, the caller-supplied `refs.firm` bullet; AI_CONTEXT's
  resolver pseudo-tables paragraph) — unless the snapshot takes the extra
  fields under a key of its own. It changes the stored snapshot's shape either
  way, so it is its own slice. Fred rules.

## From the brands arc — BR6d (2026-12-08)

- **A run's case and appointment are read only from its starting data.** A
  workflow that looks its case up in a later step (a lead-intake run that
  creates the case in step 4) starts untied and stays untied:
  `workflow_executions.case_id` / `appt_id` are stamped at creation and never
  change. A `link_execution` step (set the run's own case / appointment once,
  from a variable) would cover it; it needs the engine to hand a step its own
  execution id and a rule for what a second call does.
- **No modifiers on `{{firm.X}}` / `{{brand.X}}` / `{{staff.X}}` in a workflow
  step** — the engine's token grammar has none, and a `|` is refused at save.
  `lib/workflowBrandRefs.js` already hands each token to the resolver, which
  has them; opening `|phone` and `|default:` for these three families only
  means a second token grammar in `resolvePlaceholders` and in the save-time
  check, and nested `{{…|default:{{…}}}}` does not fit the engine's regex.
- **The step tester shows the firm's values.** `POST /workflows/test-step`
  takes `links: { case_id, appt_id }`, but the editor's Test tab does not send
  it. Reading them from the test variables through the workflow's own
  "What a run is about" boxes is a few lines in `wfRunTest`.
- **`start_workflow` has no `case_id_override` / `appt_id_override`**, and a
  child does not inherit its parent's links: both go through the child's
  `init_data` and its own boxes. The contact has an override param; the other
  two were left out until a workflow needs them.
- **The contact page lists a run only by its contact.** A run tied to a case
  shows on the case; a contact related to that case sees it only when the run
  names the contact too.

## From the brands arc — the portal (2026-12-10)

- **"Show related" on a portal.** Each portal shows only its own cases
  (BR12). Fred: if clients with cases under the firm and a brand need it, add
  a control that lists the other portal's cases — or links to that portal.
- **What a brand's portal still says as the firm.** The pages' "Client
  Portal" titles and header text, a card's `{{firm.*}}` (each portal has its
  own cards since BR13, so a brand's card can simply be written without
  them), and the staff notice
  of a callback request (it does not say which portal asked). Nothing in
  `public/portal/` reads the branding answer's `site_url` or `phone`.

## From the brands arc — pages that are still the firm's on every host (2026-12-21)

`lib/pageBrand.js` is the rule; the video page and the `/r/` dead-link page ask it. Not yet:

- **The document-request page before its list answers**, on the app's or the firm's host, has the firm's title, icons and logo for a brand's case too, and keeps them when the list cannot be loaded; a brand's own host sends the brand's (`lib/brandedPage.js`). The static Questions line in the file is the firm's on every host until the list answers (hidden until then). The booking and manage pages have the same static-head trait and are not rewritten.
- **The Cases tab's Brand column shows for a firm with no brand** (Fred, 2026-12-22: fine; remove it if it is ever a problem): the Columns dialog's Brand row, the Order By option, and an always-empty Brand column in the all-columns CSV export, between Trustee and Opened. Hiding the three when `brands` has no active row is the fix.
- **The other places that write the firm's documents address** (the docs@ intake notices, `services/emailAttachmentNotice.js` and kin) are the firm's own mailbox and were left as they are; only the sending form's message follows `lib/docsEmail.js`.
- **A form's page** (`/forms/render.html`) — no logo or icon; the firm's accent colour. `?case_id` names a case. The static files it loads stay the same for every host (the front door's `prove` reads them).
- **A CTA or decision link has no brand of its own**, so a brand's name appears only on the brand's address; the default email that carries a CTA (`lib/ctaLinks.js`) names the firm (`firm_name`), never a brand. The default decision email (`lib/internal_functions/decisions.js`) does the same.
- **A brand with no `favicon_url`** keeps the firm's three built-in icons on its booking and manage pages.
- **The unsubscribe page** has no logo or icon for the firm (a brand's shows the brand's since 2026-12-21).
- **The portal's titles** are fixed text.
- **A brand's colour (`brands.accent_color`) does not reach** the video page, or the unsubscribe and `/c/` `/d/` pages (indigo headers with light text — a brand colour there needs a contrast rule). Where it does reach, nothing checks that white text reads on it; the editor says so.
- **Content is not scoped.** A firm video, landing page, form or short link opens on a brand's address under the brand's logo. Refusing it there needs a brand on each of those records.
- The two fallback phone literals disagree: `(248) 559-2400` in `routes/api.redirects.js`, `248-417-9800` in `public/docReq.html`.
- The video page and the dead-link page are outside the mobile survey; a layout change needs its own look at phone widths.

## From the brands arc — at its close (2026-12-20)

- **The client portal and the unsubscribe page are outside the mobile survey**
  (`scripts/mobile-survey/README.md`, "Limits"). A layout change
  to `public/portal/` or to `routes/unsubActions.js`'s page needs its own look
  at phone widths.

## From the brands arc — BR7 (2026-12-09)

- **`campaigns.send_snapshot`'s column COMMENT does not name the brand keys.**
  It lists `firm (complianceFooter.firmValues at send start)`; a branded
  marketing campaign's snapshot also holds `brand_id` and `omit`, and its
  `firm` is `brandService.marketingValues`. Not a one-line fix:
  `scripts/yisramailC2Migrate.js` verifies that comment against its own
  migration file, so the comment, that file and the real-engine suites that
  run the script move together.
- **A brand's marketing email — what is still the firm's.** The unsubscribe
  page names the brand since BR14b, but it lists the firm's topics, and an
  opt-out there is firm-wide (the ruling: consent is global). Its links are on
  the firm's host until the brand's `unsub_own_host` is turned on, by hand,
  after the brand's site routes `/u/*` to the app — nothing in the app can
  check that route, so a brand whose site drops it later sends dead
  unsubscribe links with no alert (a daily probe of each switched-on brand's
  `/u/` would close that). Dup still opens an HTML-Code body made only of
  styled paragraphs or inline styles in Rich Text, which strips the styling
  (`needsHtmlMode` looks for document and layout tags only). Tokens minted
  for a brand's campaign before BR14b carry no brand and open the firm's
  page. Which footer lines a brand
  that is not the law firm must carry is Stuart's to set on the brand — the
  code sends what the brand says, and a brand set to "none" on all three sends
  a footer with no attorney, statement or label.
- **A branded OPERATIONAL campaign does not pick its sender.** Send as changes
  the firm fields only; the composer still chooses the line or mailbox (a
  marketing campaign's sender follows the brand since BR14). Defaulting the
  Sender box to the brand's `sms_from` / `email_from` when a brand is picked is
  a few lines in `public/campaign.html` (`populateSenders`) — left out until
  someone sends a branded campaign and misses it.
- **BR14 leftovers.** The brand page's Marketing sender is a text box, not a
  pick-list of the Bulk senders (the server checks it). Topics have no brand:
  a brand's newsletter is its own `comm_topics` row by convention only, and
  the preferences page offers every active email topic to every recipient.
  Click tracking of a brand's email rides whatever tracking domain its SES
  configuration set names — a brand on the firm's set shows the firm's
  `r.news.4lsg.com` in its links. Unticking Bulk on a sender a brand claims
  leaves the claim in place (the brand's marketing is then refused as
  `marketing_requires_bulk_sender`, which is the safe side). Claiming a
  transport does not look for the firm's scheduled campaigns on it: they fail
  recipient by recipient at send, with no warning at claim time. A brand's
  first-send refusal is recorded under the `footer_missing` reason, which
  misnames it. `brands.marketing_sender` has no UNIQUE key (the app checks,
  and the send gate takes the first claimant).
- **The Compose tab is wider than a phone.** At 320 and 375 px the email
  editor's placeholder select (`#c-placeholder-email`) runs to 409 px and the
  page scrolls sideways — measured in headless Chromium 2026-12-09, with and
  without the Send as row, so it predates BR7. The mobile survey opens the
  Campaigns tab on Select Contacts and never shows Compose, which is why it
  has not flagged it; the fix and a survey step that opens Compose go together.

## From the follow-ups arc — F1 (2026-12-09)

- **The text reply check scans `rc_messages_log`.** `readPhone`'s `via_app`
  compares `JSON_UNQUOTE(rc_response->'$.id')` per outgoing text, with no
  index behind it (1,854 rows on 2026-12-09, so cheap today). When it grows: a
  generated column on that expression plus an index (F1b's migration did not
  add one).
- **Pabbly-sent mail would count as a human reply.** The pabbly adapter logs
  `email_log.message_id = 'PABBLY-<ms>'`, which joins no mailbox row, so a
  message Pabbly sends through a swept mailbox's Gmail would close a follow-up.
  No `outbound-pabbly` row exists at all (checked 2026-12-09), so nothing sends
  that way today. If the adapter is used again, it should log the id Gmail
  returns, or be retired.
- **Until the outside bulk sender moves to YisraCase, its texts close items as
  replied.** A bulk text sent from outside YisraCase (the RingCentral / Quo
  apps) closes a waiting item as replied. Of 432 outgoing texts in the 30 days
  to 2026-12-09 that YisraCase did not send, about 110 went with the same body
  to 3 or more people (a payment reminder from Stuart's line to 28 people, a
  Shoshana reminder to 23 from Quo); no provider auto-reply texts were found.
  Fred's ruling 2026-12-09: no bulk-text rule in the sweep. That sender is
  being ported to YisraCase automations, whose texts F1b marks `sent_by = 0`
  and so never count as a reply. Nothing to build here; the entry goes when
  the port lands.
- **The suppression flag can trail the hold-back.** `phoneIngestService` sets
  `phone_event_log.suppressed = 1` fire-and-forget after Layer-3 rule
  evaluation. In the 90 days to 2026-12-09, 1 of 1,451 suppressed events had its
  terminal executions row written 120 s after the row was stored; none had a
  missing flag. A tick reading in that window would treat a suppressed event as
  real. The fix: read a phone row only once it is terminal (`log_id` set,
  `suppressed = 1`, or a `phone_ingest_executions` row), with an age cap so a
  dead row cannot hold the cursor for good.
- **Snooze expiry is F4's.** A snoozed item re-opens on a new inbound only;
  re-opening it when `snooze_until` passes belongs with the page's Snooze
  button, which is the only writer of the state.

## From the Casey v2 arc — S0 review (2026-11-22)

- **Mount-prefix read truncates a multi-segment prefix.** `scripts/updateRoutes.js`
  `extractMountPath` and its copy `lib/routeCatalog.js` `mountPrefix` read a
  mounted router's prefix from `layer.regexp.source` with
  `/^\^\\\/([^\\$?]+)/`, which stops at the first escaped slash: a router
  mounted at `/api/pref` reports its routes under `/api/...`. Harmless today —
  no `routes/` file mounts a sub-router under a prefix — but the day one does,
  both `ref/routes.md` and the Casey catalog carry wrong paths. Fix both at
  once (unescape `\/` in the source, or read `layer.path` where Express sets
  it) and add a probe router to `tests/routeCatalog.test.js`.
- **`GET /db-jwt` RETIRED 2026-11-22** (Fred: trap, check callers, delete after
  30 quiet days). It ran arbitrary SQL, writes included, on the MAIN pool behind
  any staff JWT or machine key. Callers checked in both logs: last call
  2026-07-08 (two staff browsers; no machine key in 120 days), so the window had
  passed and the route was deleted outright. `query_log` has no writer left
  (`/db`, `/db64` and `/unplacehold` were deleted 2026-12-19): the table can be
  dropped after the drop sweep. `lib/unplacehold.js` has no production caller
  either since then (only `tests/ssnModifiers.test.js` loads it) — delete it
  with the modifier-chain unification above, or on its own. The `/db-jwt` rule in `lib/caseySensitivity.js` stays so
  a resurrection is born closed.
- **Mounted sub-routers are not modelled by `routeCatalog.findRoute`** (S1,
  2026-11-22): a row under a mounted router never matches a concrete path
  (fail closed — `api_get` says `no GET route`), because the prefix read above
  is best-effort and Express matches a mount case-insensitively. The day a
  `routes/` file mounts under a prefix, model the mount (its own regexp from
  `layer.regexp`, applied before the route's) and add the probe to
  `tests/caseyTools.test.js`'s mounted-router case.
- **`sql_read` and logged message text** (S1 review, 2026-11-22). `log.log_data`
  is a report-manifest column and carries the text of logged SMS and emails, so
  §4.1/§8.5's "no mail or phone content in the report pool" holds for the
  content TABLES only — the same exposure v1's `sql.read` has today, for every
  staff user. S2 (2026-11-22) DECIDED: no channel rule — the column stays
  readable as it is through v1 and through Reports for every staff user; the
  v2 system prompt names `log.log_data` as message text to be quoted only as
  data. Reopen only if Fred wants `sql_read` stricter than Reports.
- **`routes/_aitest.js` is mounted in production** (found by the S0 smoke,
  2026-11-22): `AITEST_ENABLED=1` is set on the Cloud Run service, so the
  TEMPORARY `GET /_aitest` / `/_aitest/file` smoke routes (key-gated by
  `X-Aitest-Key`) are live — two public-class rows in the catalog. They were
  for the aiService foundation slice and have no caller. Fred removed the env
  var from the service 2026-11-23 (live `GET /_aitest` → 404, revision
  svpcac-02257-8w9), so the routes are dark; what remains is deleting the
  file and its expectations (`lib/routeCatalog.js`, `lib/routeFamilies.js`,
  `tests/routeCatalog.test.js`, `scripts/updateRoutes.js`, the pre-commit
  hook's list, the mobile-survey api-keys fixture, `lib/aiPrompts/echo.js`'s
  mention) in one slice.
- **Casey v2 S3b-2 follow-up** (2026-11-23): `lib/caseyRedact.js` is a
  KEY-shaped rule (token / secret / password / … as the key's last word), not
  a content scanner — a bearer handed out under another name (a column
  called `code`, a `link` carrying a signed URL with no token field beside
  it) passes. When a route is found answering one, add the word to
  `BEARER_WORDS` or put the route on `SECRET_RETURNING` / `NEVER_AUTO_GET`
  (as the two hook GETs were). S3c's `$N.field` substitution reads the
  ledger: it must REFUSE a field whose stored value is `[redacted]` rather
  than substitute the literal. Under a `headers` map only credential-named
  entries are blanked; a header whose name merely contains "key" (an echoed
  `Idempotency-Key`) is blanked too — accepted.
- **Casey v2 S6 follow-ups** (2026-11-24, v1 retired): (1) S6c — DONE
  2026-11-30 (`scripts/caseyS6cDropV1Tables.js`: the three `assistant_*`
  tables and the 24 retired `casey_*` settings rows archived to Fred's
  gitignored `local/archive/` — never the public repo — and dropped in one
  atomic statement; the sensitive tier names v2's chat tables and keeps v1's
  two). (2) DONE at S6d-2 (2026-11-30): the `yc_report` ACCOUNT boundary,
  proven by v1's deleted `assistantContinuation.mysql` twin, is proven again
  for v2's `sql_read` by `tests/caseySqlRead.account.mysql.test.js` — a
  throwaway MySQL user granted EXACTLY what `scripts/reportGrantUserProvision`'s
  own `buildPlan` / `grantStatements` produce, the validator bypassed: the
  engine refuses a denied column, a star over the table, a non-manifest
  table and every write (`ER_COLUMNACCESS_DENIED_ERROR` /
  `ER_TABLEACCESS_DENIED_ERROR`), information_schema as the account shows no
  withheld column, and a statement the validator passes but the account cannot
  run is a failed run row, not a leak. (3) DONE at S6d-2: the eight CREATE
  routes' Idempotency-Key handling is route-tested in
  `tests/createRoutes.idempotency.test.js` (`hooks.create`,
  `scheduled_jobs.create`, `workflows.bulk_create`, `workflows.step_insert`,
  `sequences.step_insert`, `reports.create`, `email_ingest.rules_create`,
  `phone_ingest.rules_create`, plus the hook create with inline targets — one
  table, every route: no key, replay with the scope and user on the claim and
  no repeated side effect (the ingest audit once), the route's own pre-claim
  refusal never claims, an in-claim refusal releases, a malformed or doubled
  key is 400 — and a lost commit ack RELEASES the claim, pinned as a COST (the
  entry below), beside S6's `sendRoutes` / `workflowsStart` suites; `GET
  /api/cases/:id/pipeline?requirements=1` is still pinned only by
  `tests/caseUi.stepsPanel.test.js`. (4) DONE at
  S6d-4 (2026-11-30; Fred: "like v1, for now at least"): the pane runs every
  card step through the shared `public/js/optoutAck.js` — a 409 `opted_out`
  becomes the same confirm every compose surface shows, OK resends the stored
  body plus `acknowledge_optout:true` under the same key, Cancel fails the step
  with the route's 409 — and the settle records the acknowledgement
  (`acknowledged_optout`; the ledger's `body_sent` gains the flag server-side,
  Casey's outcome text names it). Ruling 17's other half
  (`ref/archive/ASK_CASEY_ACTIONS_PLAN.md` item 17: "the send card shows the
  opt-out up front") DONE at S6d-5 (2026-11-30; Fred: "whatever you think"):
  `lib/caseyOptoutHint.js` — the owner's card reads ask the route's own gate
  for each pending send step and the card names the opt-out before Approve.
  FILED from the S6d-4 smoke, not fixed: `routes/api.phoneComms.js` maps
  EVERY provider failure of the SMS send to 502 (`send_failed`), a provider's
  own 400 included ("invalid `to` phone number" — definitely not sent), so a
  Casey card reads it as ambiguous (the S3b rule: a 502 may have sent) and
  leaves the step claimed / unknown; the fix is a non-ambiguous status (422 /
  400) for a provider 4xx that names the request, which every caller of the
  route would then see — a small slice with a blast-radius check on the Comms
  pages and `public/js/optoutAck.js`.
  (5) `aiService.call`'s `cacheSystemPrefix` has no
  live caller (v2 caches through `converse`). S6d-2's decision: KEEP it, dormant
  — it is correct, opt-in, pinned by `tests/aiService.promptCache.test.js` and
  `tests/aiService.stream.test.js`, and woven into `call`'s cost accounting; deleting it buys nothing but risk, and
  giving it a caller (the registry prompts `court_extract` / `report_build` /
  `comms_summary` repeat a static prefix per call, so each is a real
  cache-savings candidate) changes spend accounting — a measured decision for
  its own slice, not a cleanup. (6) DONE at S6d-1 (2026-11-30): the dead code
  v1 left behind — `services/automationReadService.js` (1,166 lines) and its
  two suites, `stepPreviewService.previewRows`, `ingestRulePreviewService`'s
  previewRows family, `lib/internal_functions/db.js` `__QUERY_DB_RULES`, the
  shell's `YC_ASSISTANT_DESTINATIONS` / `ycAssistantNavigate` /
  `ycAssistantChildReady` family, the child pages' readiness handshake, the
  manager's warm bridge `ycAssistantOpenDestination` and its destination map
  (nothing called them once the shell family went). The manager's URL record
  grammar STAYS and is live, exactly as AUTO_UI's note said: since S1 (the
  same day) every record-bearing pane REPORTS `<sub>~<id>[~<kind>]` into the
  workspace URL (`parseRecordRest` / `RECORD_KINDS`, parsed cold at boot
  through `ycSubTab.leaf.take()` → `wsBootSubPage` → `drainPendingFocus`), so
  a reload or a pasted link reopens the record or run; reports.html's cold
  `report~<id>` stays too (typed URLs only — nothing builds it). Also
  un-exported: `formSubmitService` computeDiffAndPatch / resolveBase /
  resolvePatchTarget / wfListOf, `triggerService.listActiveRulesForEvent`,
  `versionDiff.extractBranchTargets`, the ingest executions services'
  `_hydrateNames`. `ingestRulePreviewService` lost `observeWarnings` (its one
  reader was a test of itself) and keeps `productionEnvelope`, with no reader,
  for "The native ingest tester skips `evaluateRules`' email `body`
  derivation" (this file, the A20 follow-ups). Kept exported:
  `caseService.judgeFillFromDocket` (its own test calls it). Still open for
  S6d-2: the seven CREATE routes' Idempotency-Key suites ((3) above), the
  `yc_report` boundary twin ((2)), `cacheSystemPrefix` ((5)), the opt-out
  acknowledgement decision ((4)).
  The phone / email services keep their `consentEvidence` option (the service
  test pins it; a future caller may want it) and a stray `casey_draft_id` on a
  contact write is now an unknown field (400), not a silently dropped marker.
- **Idempotent CREATES double on a lost commit acknowledgement — DONE at Casey
  v2 S6d-3 (2026-11-30; found by S6d-2's suite, Fred's "ok")**, both halves:
  (1) `lib/requestIdempotency.js`'s DEFAULT release rule is now
  `releaseUnlessAmbiguous` — a create's claim is KEPT when the failure is a
  connection-loss code (`PROTOCOL_CONNECTION_LOST`, `ECONNRESET`, `EPIPE`,
  `ETIMEDOUT`, `PROTOCOL_SEQUENCE_TIMEOUT`: `lib/dbTransientRetry.js`
  `isAmbiguousWriteError`), so a Casey card's same-key retry reads 409
  `in_flight` → `unknown` instead of creating twice; every other failure (a
  4xx refusal, a 503 the service raised, a duplicate key, the never-sent
  closed-state error, a connect-phase timeout) still releases. Every wired
  create got it at once (fifteen scopes, `mail.schedule` included), the sends
  keep their stricter rule. (2) `startup/db.js`'s
  pool no longer re-runs a WRITE after a coded dead-socket error — only a read,
  or a statement that was never sent: a closed connection, a connect-phase
  timeout (`retryDecision`) — the availability cost (such a write now answers
  500 where it healed itself) is the decision, fail-closed — so a
  `scheduled_jobs` INSERT whose ack was lost no longer doubles inside one
  request either. Pinned: `tests/dbTransientRetry.test.js` (the module, for
  real, plus a source pin on the pool wrapper), `tests/dbPoolRetry.behaviour.test.js`
  (the wrapper over a fake mysql2), `tests/requestIdempotency.test.js`,
  `tests/createRoutes.idempotency.test.js` (the lost-ack case on every row now
  asserts the kept claim and the 409).
- **Casey: a chat with a misuse report attached can be hard-deleted by its owner** (2026-12-01, S7b review): `deleteChat` is `DELETE FROM casey_chats … WHERE user_id = ?`; a `from_casey` report about a deliberate misuse attempt keeps only Casey's note (the prompt tells it to quote the user's words), and the inbox's chat link goes dead. If Fred wants the evidence kept: refuse (or soft-delete) a chat named by an unresolved `from_casey` / `casey` report. (Web search for Casey, raised in the same review, was built at S9, 2026-12-03, as a side call — `ref/CASEY_V2_DESIGN.md` §9 S9; no allowlist by Fred's ruling.)
- **Casey web lookup, after S9 (2026-12-03):** (a) the lookup's `pause_turn` is not continued — the note tells Casey to ask again; a one-shot continuation (replay the side call's own content back once) would finish long lookups. (b) A bank ACCOUNT number has no universal shape and passes the default rules; the firm adds its own rule for one in `casey_web_lookup_blocked_patterns` (S10), and since S11 the whole list is the firm's — the nine-digit rule, or any default, is edited or dropped there (Fred's ruling: nothing hard-coded behind the setting). The Luhn card check is back since S13 as a BUILT-IN rule (`{"builtin": "luhn"}`, code the list carries; the default list has it) — other checksums were weighed and declined (Fred, 2026-12-03): ABA routing (public, and the account number beside it has no checksum), VIN (the firm wants Casey to look one up), IBAN (none here); IMEI is Luhn and already caught. The one built-in worth its code is not a checksum: "the question carries a value from a contact's record" (SSN, DOB, account number, street address) read from the DB at lookup time — it catches what a shape cannot (a last-four, an address); it needs a DB read in the tool, a cost per lookup and a decision on which columns count. Fred: not now. (c) A citation's `cited_text` is dropped; showing it under the source would let staff check a claim without opening the page. (d) `web_fetch` (read one named page in full) is not offered — the same side-call shape would carry it if staff ask for whole pages. (e) Usage: `SELECT COUNT(*), SUM(cost_cents) FROM ai_calls WHERE prompt_key = 'casey_web_lookup'` after a month says whether it earns its keep. (f) From review r1/r2: Stop is not checked during a lookup (up to 90 s); parallel lookups in one round are bounded only by the turn's tool budget and the cap; a timed-out side call logs no cost though its searches were billed; a dotted card number passes the scrub; `hostOfEntry` accepts a public suffix such as `co.uk` (one bad entry would 400 every lookup — the registry check is the net).
- **Casey cards, after S8 (2026-12-01):** the review read (`cards.listForChat`, Admin → Casey Admin → Chats) shows what was stored, no `names` and no `preview` — deliberate (a reviewer reads the ledger), revisit if reviewers ask. An enroll by `template_type` lists the candidates but cannot show the wording: the engine's cascade selection (`lib/sequenceEngine.js` `enrollContact`) would have to be factored into a side-effect-free `selectTemplate` the preview can call. Names cover five kinds; a body key outside `lib/caseyCardNames.js` KEYS / PAIRS (an appointment id, a task id, a document id; a `link_type` of 'email' / 'phone') is still a bare number on the card, and the admin phone-line paths (`/api/phone-lines/admin/:id/…`) are not named (the id is not the segment after the collection). The tasks route's body `from` is not named: the route takes the caller's id over it for a JWT (`req.auth?.userId || req.body.from`), so a card naming it would name someone the task won't come from.
- **Casey v2 S5b — the MCP staff identity** (2026-11-23): S5a serves session
  keys only. The design's §4.9 server for STAFF (api_get / api_write with the
  client's approval, flag_for_review, message_it, sql_read on the report pool) waits for a
  user-bound credential — OAuth grants, designed in `ref/MCP_OAUTH_DESIGN.md`
  (the MCP OAuth arc; in progress — its §12 says what is built). Also: `tasks.own` as an MCP tool on request; key
  hygiene from the S5a glance (revoke `gpt`, `temp`, `fil2-session`; scope
  `long` and `claude long key`).
- **A texted password reset** (2026-12-23, MCP OAuth R7): superusers and developer-level holders must have their forgotten-password link mailed somewhere YisraCase does not ingest (a recovery address, `users.recovery_email`); a phone for a texted reset would serve as well (Fred asked). Not built: the reset is email only (`routes/auth.password.js`). The phone is there (`users.phone`, `users.allow_sms`); what is missing is the texted reset path, and a check that the text's own copy lands nowhere a connection can read, as for account mail.
- **`frame-ancestors` for every pane** (MCP OAuth P1a-4a, 2026-12-24): only the shell and the consent pane are sent `frame-ancestors 'self'` (`lib/shellFraming.js`). The other panes can still be framed by another site; they have no shell to call there, so nothing was shown to be exploitable. Doing all of them needs the list of pages other sites are MEANT to frame (the booking widget, external forms, landing pages, the portal on its own host) written down and tested first.
- **Spent refresh rows of a long-lived connection** (MCP OAuth P1a-4a, 2026-12-24): the daily sweep keeps every spent refresh token of a live grant, because a replay of one is the theft signal — about 24 rows a day for a client that refreshes hourly, ~9,000 a year per connection. Pruning needs a rule (e.g. keep the newest N, or those under 90 days) and an answer for what a replay of a pruned one then looks like (an unknown token: refused, but the grant survives).
- **`POST /api/alert/it` adopts `services/itAlert.js`** (MCP OAuth P1d, 2026-12-25): a connection's `alert_it` sends through the shared module; the session key's route still holds its own copy of the same body (recipient, sender, operator path, audit row). Move the route onto the module — its recording in `tests/devToolsRoutes.capture.test.js` holds the behaviour — and keep its budgets and its `critical` text message in the route. Also from P1d: a page editor for `mcp_email_from` and `mcp_email_extra_recipients` (console-only today), one shared set of task validators for `routes/api.keyTasks.js` and `services/mcp/actTools.js`; and `routes/api.keyTasks.js`'s create holds a pooled connection inside `GET_LOCK(…, 5)` while it waits, where `actTools.js` `lockFor` asks, gives the connection back and asks again — the same change is owed there (superuser-granted keys only, so no fix in P1d).
- **The developer level's week-before email reads 200 rows a run** (MCP OAuth P1c-3b, 2026-12-25): `devExpiring` takes its batch first and judges who may still hold the level after, so a run can mail fewer than are due; the rest wait for the next day's run.
- **The developer level and a disabled account** (MCP OAuth P1c-3b, 2026-12-25): the short window design §12 records for a `read` connection at the instant of a disable now covers the developer level of the same connection too.
- **The idle-connection emails** (MCP OAuth design §7.3): a week before an unused connection's 30 days run out, and when it has ended; and marking that grant ended in `mcp_grants` (today only its refresh token expires). Due with P1b, when a connection can first be used.
- **The own-password budget is per instance** (MCP OAuth P1a-3c, 2026-12-24): `lib/ownPassword.js` allows ten tries per person per fifteen minutes, in memory — ten per Cloud Run instance, and lost on a restart. Enough against a browser session guessing; a stored counter (per user, in the row or a small table) is the real limit if the firm ever runs several instances as a rule — and it should then also count the other places the same password is checked, which keep their own limiters today: `/admin/elevate` (ten a minute, superusers), the comms-archive purge (`services/commsArchiveAdmin.js`, which has its own function of the same name) and sign-in. `routes/auth.profile.js`'s username check has no UNIQUE key behind it: two saves landing together can both pass. The same file is the check to use for the non-superuser password confirmation on the MCP consent POST, owed when the connector opens to staff (`ref/MCP_OAUTH_DESIGN.md` §12).
- **A connection that acts as an AI user: what is closed to it** (MCP OAuth, AI user B1, 2026-12-29; design §14.11): `email_send`, the developer tools and the `send` level are refused to it in words ("not available for an AI user's connection yet"). Each needs its own answer to "whose is it": an email's From is a person's sender. (Filing code opened with AI user B2, design §14.12.) Also owed: its approver narrowing its levels on the connections page (today they end it and connect again), moving a connection to another approver when the first leaves (today it stops working until a superuser ends it), and whether an AI user's send closes a follow-up (design §14.6) before any of the sends above is opened.
- **Casey prompt wording, after S12 (2026-12-03):** `lib/caseyPrompt.js`'s notes header still reads "kept by its IT in Admin → Casey Notes"; the page is Admin → Casey Admin → Notes since S12. A prompt edit bumps the version and drops every open chat's stored thinking once, so the wording rides the NEXT prompt bump, not its own.
- **Casey v2 S4b follow-ups** (2026-11-23): (the tile placement is done, and
  S12 folded the page into Admin → Casey Admin — `scripts/caseyS12AdminTile.snippet.js`
  is the data step now); a usage dashboard (per user / per
  week counts and cost) over `casey_chats` + `ai_calls` beyond the list's
  figures; the MCP equivalent of the flag (S5); a reviewer's shortcut from
  the review page straight to Casey Notes with the chat's family prefilled.
- **Casey v2 S4a follow-ups** (2026-11-23): (the tile placement is done — the
  firm's `firm:admin` page document in `ui_config` is edited in-app, a DATA
  step after a deploy; since S12 the one tile is `adminCasey`, placed by
  `scripts/caseyS12AdminTile.snippet.js`, and the tests pin it among the
  "More actions" extras until then); a diff view between two versions of a note (the viewer
  shows one body; a reviewer compares by eye today); notes on `api_get`
  answers (hits only by design — reopen if a family note is being missed);
  a token estimate beside the character count.
- **Casey v2 S3c follow-ups** (2026-11-23): a long chat is REFUSED past
  `MAX_CHAT_CHARS` (1.5M characters; start a new one); a summarise-and-continue
  (compaction into a fresh chat seeded with a summary) is the next step if
  users hit that. The refused message itself is only on the sender's screen:
  the page clears the box on Send and nothing is stored.
  A reference resolves only a scalar; a step that needs a whole object from an
  earlier answer (an array of ids) still takes two cards.
- **Casey v2 S3b follow-ups** (2026-11-23): S3c landed `$N.field`
  references between a card's steps, the abort on client disconnect and the
  chat size guard. Optional
  hardening: wire `Idempotency-Key` on the four proposable sends that lack it
  (`POST /api/campaigns/test-send`, `POST /api/compose-docs-message`, the SU
  `POST /api/cta/:id/send` and `POST /api/phone-lines/admin/:id/test-sms`,
  design §8.6) — the ledger claim guards them meanwhile. v1's
  ledger and `/api/assistant/actions/*` routes went at S6 (2026-11-24), its
  three tables at S6c (2026-11-30). A card's step `result` is stored as the browser
  reported it (cut to 16 KB); the model gets it in the outcome message — a
  route whose answer carries a secret would reach the chat that way, so
  SECRET_RETURNING routes are never proposable (unchanged); review the list
  when a new write returns credential material.
- **Casey v2 S3a follow-ups** (2026-11-22): the Ask Casey manual chapter
  (`manual/05-Subsystems/17-ask-yisracase.md`) describes v1; it carries a
  short v2 preview note from S3a and gets its rewrite when v2 replaces v1
  (S6). The mobile survey never opens the Casey sidebar (neither pane is in
  its loop): S3a checked `casey.html` at the six widths by hand (puppeteer);
  add a `casey` surface to `scripts/mobile-survey` when the pane is the
  default. A thinking `display` of `updates` (progress notes) waits for the
  beta header or GA.
- **Casey v2 S2 follow-ups** (2026-11-22): an abort on client disconnect (a
  turn runs to its end today; S3a added the page's Stop, which ends the turn
  before its next model call); "Keep going" on `final.limited` (S3a: done);
  `page_context` as a real block (S3a: the Page line from the shell's view);
  the effort menu is
  low / medium / high — `xhigh` / `max` wait for a reason; the S2 checkpoint
  compares Opus 5.5, Sonnet 5.5 and Fable 5.1 on real questions and may
  shorten the model menu. From the S2 review: chat length is UNBOUNDED (no
  compaction) — a chat that outgrows the context window 400s on every turn
  (the turn rolls back cleanly, but the chat is dead): S3 adds a size guard or
  a "start a new chat" prompt; thinking `display` is the API default
  (`omitted`) — Opus 5.5's between-tool progress notes arrive as thinking
  blocks, so S3 picks `summarized` or `updates` (beta) for the trail; Fable
  5.1 needs 30-day data retention on the org (a 400 otherwise) — confirm
  before the checkpoint comparison; whether the firm's API account enforces
  the preserved-thinking binding is unknown (accounts from 2026-08-31 do) —
  the code is written for the enforced case either way.

## Follow-ups (2026-12-09) — deferred

- **F2: no index serves triage's event reads.** `loadRestored` reads
  `followup_events` by `action = 'restored'` and `failuresByHash` by
  `item_id` + `action = 'triage_failed'`, with no index on either (the table
  has only its primary key). Cheap while the table is small; when it grows,
  `KEY (action, item_id)` and a `party_key` index on `followup_items` for the
  restore join. A per-item retry counter column was considered and not built:
  the events already hold the count.
- **F2: triage's via-app probes scan `rc_messages_log`.** The table has only
  its primary key, and the probe compares `JSON_EXTRACT(rc_response, '$.id')`,
  so each outgoing text triage shows costs a scan (1,859 rows, ~2.6 ms each,
  live 2026-12-09); a batch of 8 busy parties ~0.35 s. Render pass only, so
  cheap today; it grows with the table. The fix when it matters: a stored
  generated column on `rc_messages_log` for `$.id` with an index (F1's reads
  use the same probe).
- **F2: `--retriage` does not see an identifier that is gone.** Its block
  on a later item expands the party through ACTIVE identifiers
  (`phone_active_uniq` / `email_active_uniq`) and a contact that still
  exists: a later item under a phone or address since end-dated, or under a
  contact since merged or deleted, does not block, and the old item can be
  re-opened for someone already answered. Script-only and CHECK by default —
  read the CHECK list before `--apply`.
- **F4: an expired snooze is not re-triaged until a new inbound.** The read
  model shows a snooze whose `snooze_until` has passed as open (filters,
  counts, rows — `services/followupListService.js` `effectiveState`), but the
  stored state stays `snoozed` and triage selects stored `open` only, so the
  item keeps its old verdict until the person writes again. The fix is a
  writer that flips expired snoozes to `open` inside the sweep tick (under its
  lock, one writer), a later slice of the arc manager's; until then the read
  model is the only place the expiry is decided.
- **F4: a merge-restored dropped row still offers Restore.** When a restore
  folds into the person's open item, the dropped row stays in the Dropped
  view with its button; a second click answers "Already restored." The row
  shape carries no marker for it (the latest event is the fact); add one if
  staff find it confusing.
- **F4: a 'reassigned' on a merge loser does not follow to the winner.** When
  two items merge, the winner's owner is triage's again, whatever a person set
  on the loser.
- **F4: reassigning to the owner triage already chose is not sticky.** It is a
  no-op that writes no `reassigned` event, so the next re-triage may re-route it.
- **F4b: a flag after a merge-restore lets Restore run again.** Restore's "already
  restored" check reads the item's LATEST event; a later `flagged` event hides
  it, so a second click on the dropped row runs the restore again: while the
  person's open item is still open it writes another pair of `restored` events
  (harmless — triage's lookup is DISTINCT), but once that open item has closed
  it RE-OPENS the dropped one, a second open follow-up for a matter already
  handled. The fix is to skip `flagged` in that read
  (`services/followupActionService.js` spanRestore).
- **F4b: Make task… preselects nobody when the default is not in the list.** Its
  default (the item's owner, else me) may name a user the page's `fuStaff()`
  leaves out (inactive, or no `user_type`); no option is then marked and the
  browser picks the first staff member, so the task silently goes to them. Flag…
  got a "Pick someone" placeholder for this; Make task cannot copy it as is,
  because a blank `to` means "me" to the server — it needs the placeholder plus
  a dialog check that a person was picked (`public/followups.html` fuTask).
- **F4b: the digest does not show the Flagged chip yet.** The read model's
  `flagged` is on every row the digest reads; adding it is a line in the
  digest's item block.
- **T5: the set phrases and the filler words are English.** `saidWhy` refuses
  on any digit in any script and any letter outside basic Latin, and counts
  content words after the set phrases are cut; but the phrases
  (`SYSTEM_SPANS`, the comms summary's `GATE_CUES`) and the filler words
  (`commsSummaryGround`) are English, and the named reasons are English
  (report only). A machine greeting worded otherwise stays as words and
  refuses the fold (fail open), and so does a Latin-script greeting the filler
  list lacks ("hola" counts as a content word). Widen the lists from
  `--folds`' before / after lines, never from a guess.
- **T5: unheard items stay in Waiting until a person acts.** A call with a
  recording nobody could read (failed, gone, purged, skipped, empty) is
  `kept: unheard` and never folds or expires on its own; if they pile up,
  the fix is a rule about them, not a fold.
- **T5: with transcription off, sampled or capped, archived recordings block
  every close.** An archived recording without a settled transcript is a
  strong unread recording, so a verdict that would close is held (`kept:
  unread`) for as long as the transcription sweep leaves it unread. Under
  `comms_transcribe_mode` `off` or `sample`, or past its caps, a recording
  the policy will never read keeps its item open until a person closes it —
  decide whether such a recording should stay strong (the live mode was not
  read for this note).
- **T5 part 2: the digest's expired line links to the page, not the Dropped
  view.** `public/followups.html` takes only `?open=tabFollowups~item-<id>`;
  a `~view-dropped` segment would let the line (and the folded Still-open
  line) open the right view. The line says where to look meanwhile.
- **T5 part 2: the scan of 200 can be crowded out.** `candidates()` reads at
  most `limits.scan` (200) folded items, oldest first, and filters the hash /
  restored / voicemail / commit-lag tests in JS after the read. A fold whose
  hash stays stale for good (its facts moved and triage never writes a new
  verdict on it — the daily cap, repeated failures) still passes the SQL and
  takes a scan slot every tick; 200 of them would starve every younger fold.
  Not near today (34 folds live, 2026-12-11). The fix is the hash compare in
  SQL where it can be (stored hash vs the latest verdict's is already there),
  or a scan that pages past the first 200.
- **T5 part 2: the "N closed" line reaches only the item's current owner.**
  `expiredSince` counts an expiry for its owner and for everyone whose digest
  includes unowned items (every digest does). An owned item whose owner has
  the digest off is told to nobody. Reported to Fred (2026-12-11).
- **T5 part 2: an expired item's owner is read now.** The digest counts an
  expiry in the scope of the item's CURRENT owner (theirs plus unowned), like
  the list; a reassign after the close moves the count to the new owner's
  next digest. Nobody reassigns a closed item today.
- **T5: the 24 h voicemail flip reads the clock once.** A no-answer call's
  pending voicemail is a strong unread recording for 24 h, so its hash fact
  changes once and the item is re-sent once (one model call). The alternative
  — hold the close until the next fact change, up to the 7-day Quo hold —
  costs no call and keeps such items open longer.
- **T5c: a silent caller the model gives another category never expires.**
  `needs_reply` false on a caller code says left nothing keeps the item open,
  `kept: no_message`, whatever the category; the read model and expiry fold
  only category `unknown`, so a "lead" or "vendor" verdict stays in Waiting
  until a person closes it. Deliberate for now (the model's doubt should be
  seen); folding any category on code's word alone is the alternative.
- **T5c: a voicemail near an unknown caller's calls holds the item for a
  person for good.** A verdict that would close an item with a call is held
  (`kept: not_shown`, in Waiting) while the number has a voicemail near its
  calls with content the model did not see — settled with a transcript,
  archived, gone or failed (the manager's ruling B, 2026-12-11). Triage never
  renders such a voicemail, so it never becomes "shown": the item waits until
  a person acts or the number writes or calls again — spam with an RC
  voicemail beside it can no longer be dropped. Count them with
  `node scripts/followupsF2Eval.js --folds` (READ-ONLY): "a close held for a
  person (not shown)" by reason, and "of which a nearby voicemail with
  content the model is never shown" lists the items. Live 2026-12-11: 3 held,
  all `more_than_shown`; `voicemail_elsewhere` 0. THE CURE (not built): render
  the transcript of a settled nearby voicemail to the model (as another
  recording of the party, with its time) and count it as shown — then the
  guard releases for it, and only an unread or lost one still holds.
- **Website submissions are not items.** `followup_items.channels` has `web`,
  but the sweep has no web source: a website lead that never calls, texts or
  mails opens no follow-up (it gets F0's acknowledgement and is on the Leads
  page). A web source would read the lead workflow's runs or the forms table.
- **Staff on a firm domain never open an item.** F1 drops mail from every
  firm domain (`email_domains`) as the firm's own. In the reference window
  2026-12-01…09, 66 mailbox-2 messages came from a staff member writing from
  the firm's second domain, and the reference lists that person as waiting on the
  attorney. Proposal (Fred's call, not built): a `followup_keep_senders` list
  of firm-domain addresses the sweep's firm-sender drop lets through; triage's
  `staff` category and the owner routing already handle them.
- **An inactive firm line.** 18 short inbound calls to one inactive firm line
  in the reference window, all noise per the reference (which names the line). With no summary they are
  bare calls, so triage keeps them open; `followup_excluded_lines` would stop
  the sweep reading that line at all. Fred's call.

- **Placeholders inside a setting's text (approach B, deferred to F5).** A
  `{{setting.KEY}}` whose stored text holds `{{firm.name}}` delivers that
  token literally: every substitution is single-pass by design
  (`lib/settingRefs.js` header, "EVERY substitution is SINGLE-PASS … a
  substituted value is never scanned again"), which is what keeps a form
  field or an inbound subject from expanding. F0 works around it with a
  safe-mode compose step in wf 27 that fills four named placeholders itself
  (`ref/FOLLOWUPS_DESIGN.md` §13). F5 needs the same for the email, text and
  voicemail acknowledgements; the choice there is a second compose step per
  workflow, or a resolver option that expands the tokens of a REGISTERED
  template setting only (the registry knows which are templates and their
  allowed tokens — `ackTemplateCheck` in `lib/settingsRegistry.js`), never the
  data a run carries. No generic internal function renders a template today.

## From the follow-ups arc — F3 the daily digest (2026-12-10) — deferred

- **Unowned items go to every digest.** Design §6 said "unowned ones their
  role covers"; no role map exists beyond the `followup_owner_*` settings that
  assign items, so v1 sends all unowned items to every recipient
  (`ref/FOLLOWUPS_DESIGN.md` §13, F3). A per-person or per-role map is a
  later setting if the lists grow long.
- **No texted digest.** Email only; a short SMS ("5 people waiting — open the
  list") for someone with Allow SMS is a later option.
- **Nobody can set another person's digest.** The three `users` columns are
  written only by `POST /api/auth/update-profile` (the person's own). An
  admin editor on the users page, if the office wants to turn it on for
  someone, is not built.
- **My Settings does not show the firm defaults.** A person whose days or
  time are NULL sees no box checked and a blank time, and gets
  `followup_digest_default_days` / `_time`; the note says so but does not
  name the values. Showing them needs the defaults in `firmData` or a read.
  Nor can My Settings store `''` (no day — the person turns the digest Off
  instead).
- **A due window waits for a real `due_at`.** F4's read model carries no
  `due_at`, and triage sets none, so the digest's Due soon is effective
  priority high only (triage's 3-day event bump already covers "an event is
  near"; a separate `followup_digest_due_soon_days` window was built and
  removed at review, 2026-12-10, as a setting that only mattered above 3).
  When items get a due date, `group()` in `services/followupDigestService.js`
  adds it, and a window setting can come with it.
- **The digest ledger is never pruned.** `followup_digests` holds a row per
  person per office day that something was due (≤ 9 users → ~2,300 rows a
  year). A retention sweep when it matters.

## From the follow-ups arc — F3b the digest buttons (2026-12-10) — deferred

- **Digest button links are never pruned.** One `cta_links` row per listed
  item per digest (Stuart's list: ~37 a day, ~9,000 a year), expired after 4
  days and kept, as every CTA row is; a retry of a pre-send failure, or a
  crash between mint and send, adds unmailed rows. A retention sweep for
  expired `followup …` CTAs (and their `cta_executions`) when it matters
  (`ref/FOLLOWUPS_DESIGN.md` §13 F3b). With it: the click-binding query of
  `followup_digest_action` reads `cta_links` by id (primary key) and joins
  `cta_executions` on `cta_id`; check its plan once the tables grow, and
  index `cta_executions (cta_id, status)` if it scans. Since F3c each row also
  carries the item's line, frozen at mint (who, want, matter — ~0.7 KB, at most
  ~7.6 KB): a line outlives a later re-triage to `personal` — on the button's
  pages for up to the link's 4 days, and in the row until pruning exists.
- **The CTA result frame says "✓ Done" over a no-op.** A plan that reports
  `changed: false` ("Nothing changed: this follow-up is already closed.")
  still renders under the fixed "✓ Done / You chose: X" heading of
  `routes/ctaActions.js`. A neutral heading when the first step's output has
  `changed === false` is a CTA-wide change (every result page), left for the
  CTA owner.
- **The `/c/` POST limiter is per client address, and the office shares
  one.** 10 presses a minute (`routes/ctaActions.js` `postLimited`), so
  someone working through a long digest from the office can hit "Too many
  requests". The manual says to use the page. A per-token or per-CTA budget
  in place of (or beside) the per-address one is a CTA-wide change.
- **Done from the email has no undo there.** A mistaken Done or Not needed
  is fixed on the page (a closed item's Restore is for dropped rows only, so
  today that means waiting for the next message, or a task). An "undo" on the
  result page, or Restore for any closed item, is not built.

## Court pipeline — v2 rewrite retired, what is left (2026-12-24)

The August "Court Pipeline v2" charter (AI emits a command, a router runs one
workflow per command, prompt in the DB) is **retired, not deferred**. Most of
its goal shipped another way: `courtExecutor` emits `case.court_processed`
after every settled live run, and trigger rules decide what follows, editable
without a commit. Safety (dedupe, citations, audit, revert, dry run) stays in
the executor. For YC3 the successor is the generic "send to AI with a prompt +
citation check" tool; a DB-held, versioned prompt belongs there.

- **Keep workflows 23, 24 and 25 ("Court: ...").** They look like leftovers
  and their descriptions still say "Stub: audits to IT", but they own work the
  executor must not do: its prompt forbids computing dates. 23 records the
  petition (`intake_petition`) and sets the schedules deadline at petition + 14
  days, which "Court: schedules deadline" then moves to the date in the court's
  Notice of Missing Documents and marks met when the schedules are docketed
  (`ref/migrations/2026-12-24_court_schedules_deadline.console.js`); 24 and 25 set
  the statutory and derived deadlines with their reminder tasks, write
  `case_341_initial` + `case_180`, and 25 enrolls `post_341_ch7`. Checked
  2026-12-24: no case has two Scheduled all-day events on one date among those
  created since 2026-09-01. Correct the three descriptions.
- **24 and 25 stop silently when the docket matches no case.** The deadline
  events are still created (they link by docket number), but the case fields
  are not written, 25 enrolls nobody, and nobody is told. Re-running the queued
  court emails later does not re-run the workflow. Seen on 26-32749: notice
  2026-12-11, case bound 2026-12-23, `case_341_initial` and `case_180` still
  blank on 12-24. `intake_petition` in 23 makes this rarer, not impossible (it
  refuses ambiguous names). Smallest fix: give the "Continue only if case
  found" step an else branch that creates a deduped task.
- **Conversion notices stay in the review queue.** Both December ones were the
  same case (26-47542), noticed, then re-noticed as corrected, around a motion
  to reinstate. The chapter landed by itself from the Chapter 7 meeting notice.

- **A rescheduled event keeps its old reminder task (found 2026-12-25).** The
  executor's `update_event`, when it moves the one matching event, calls
  `eventService.updateEvent` without a `reminder`, so the task made at creation
  keeps its due date and its title. True of Show Cause since the show-cause
  arc; since stated filing deadlines (court_extract v11) it also holds for a
  `Deadline` an order moves. Fix: re-derive the reminder in that branch for the
  two types that have one.
- **`deadline_extension` names no action.** The prompt classifies it and says
  nothing about what to emit; with `Deadline` events now on the calendar an
  extension order should move the matching one. Needs real notices to write
  the rule against (none seen since 2026-09).
- **The Deadline reminders to description** (Config → Firm) does not list the
  stated filing deadlines among what that person receives. UI text: change it
  in a bundle that runs the survey.


## From the automation credential security arc (closed 2026-12-25) — deferred

- **A self-call made from a test should carry the tester's access, not the
  machine's.** The `internal` credential turns a webhook step aimed at this
  app into a request holding the internal key, which passes every capability
  check on a route that accepts API keys. The arc's capability on choosing a
  credential keeps staff without it away from this; a holder (admin) still
  reaches `system.settings` that way. Stored steps have no author to carry,
  so this is a design of its own (Fred declined narrowing credential 1's
  allowed URLs, 2026-12-24: every new self-call path would need an admin).
- **The API Tester's followed redirects skip the SSRF gate when no credential
  is on the request.** `routes/admin.apiTester.js` hands those to node's
  `redirect:'follow'`, so a 3xx can lead the server to loopback or the
  metadata address and return the body. Superuser-only. Under a credential
  every hop is gated (S1b). Fix: follow by hand there too, gating each hop —
  minding the Apps Script POST → 302 → GET case the file header describes.
- **Sends by address that `lib/guardedFetch.js` does not carry yet.** A
  request with no credential refuses private and internal addresses at
  `executeWebhook`, `deliverHttp`, the RingCentral picture-message attachment
  and every email attachment by address on the Gmail and SMTP adapters
  (`lib/attachmentFetch.js`). Still fetched unjudged, each an address that a
  setting, a provider or an answer supplies rather than a step:
  `formPdfService._logoDataUri` (the logo address from a setting or a brand:
  image types only, size-capped); the Pabbly address from a setting
  (`services/pabblyService.js`, `services/adapters/email/pabbly.js` — settings
  administrators only), and the attachment addresses handed on to it; the
  court free-look route (`routes/freelook.js`: the first address is
  host-checked, the redirects node follows are not); media addresses supplied
  by a phone or transcription provider and fetched by its adapter. Checked once and then
  resolved again by `fetch`, so the address checked is not necessarily the one
  connected: `routes/admin.apiTester.js`, `services/pdfService.js`,
  `lib/mcpOauthClients.js` (all through `lib/ssrfGuard.assertSafeUrl` /
  `assertSafeHostname`) and `services/esignInlineImageService.js` (its own
  list, narrower than ssrfGuard's). Moving each to `guardedFetch` closes both;
  the API Tester's uncredentialed redirects (above) with it. `guardedFetch`
  follows at most 5 redirects where fetch followed 20, and advertises no
  compression — raise the first if a real endpoint needs it.
- **Services that fetch with injected headers do not use
  `fetchWithCredential`.** gcal, gcontacts, gmail, dropbox, RingCentral
  (adapter and `lib/internal_functions/connections.js` `rcRequest`), Quo,
  aiService and availabilityService build headers with
  `buildHeadersForCredential` and call `fetch` themselves, so a redirect from
  the provider is followed by node — which drops `Authorization` across
  origins but not a custom header (of the live ones only Claude's `x-api-key`;
  Quo and Assembly AI put their key in `Authorization`).
  `commsTranscribeVendor` already sets `redirect: 'error'`. Their URLs are
  fixed provider addresses, not user input; move them when one is next touched.
- **A whole-address placeholder on a credentialed step is aimed at run time.**
  The credential-use gate (`lib/credentialUseGate.js`) compares the URL as
  written, so a placeholder that stands for the whole address is fixed text
  to it; whoever starts the workflow with that variable picks the path,
  inside the credential's allowed URLs. A template with a written scheme and
  host is held to its shape at run time (`lib/credentialUrlTemplate.js`); one
  whose host is a placeholder has no shape, and is refused only for the
  internal credential and for the app's own origin. Same for a trigger /
  ingest action of type `hook`: any rule editor can deliver to an existing
  hook's credentialed targets. Closing either means judging who may START a
  credentialed automation, not who may edit it.
- **A request with a stored login follows a redirect on GET.** It follows
  only within the login's allowed addresses (`fetchWithCredential`).
  Restricting that further needs a check of which integrations rely on
  redirects.
- **`hookService.executeRetry` loads its target by id alone.** It does not
  check that the target belongs to the execution's hook. No request can rewrite
  a `hook_retry` job's data any more (`PATCH /scheduled-jobs/:id` refuses it for
  every caller); the check belongs in the service all the same.
- **`POST /scheduled-jobs` leaves a request unanswered on a bad `delay`.** The
  route parses `delay`, `scheduled_time`, `max_executions` and `expires_at`
  outside its `try`, so a typo such as `delay: "abc"` in the New Job dialog's
  free-text box throws there: the page waits and gets no message. Nothing is
  stored. Move that parsing inside the `try` and answer 400.
- **The `workflow_id` half of the no-text-form check has no test.** Putting
  `Number` back for `plainNumber` in the workflow and the sequence webhook
  validators survives the suite; add `workflow_id` to the "a webhook field that
  has no text form" block of `tests/credentialUseGate.routes.test.js`.
- **Three writers judge the stored row before they lock it.** The ingest action
  PUT, the sequence step PATCH and the hook target PUT merge the request with a
  row read before the transaction or `UPDATE`. Two requests at once, one storing
  a config under another type and one switching the type, could each pass the
  gates. Fix: ask them again on the merged row, under the lock, as
  `PATCH /scheduled-jobs/:id` does. From reading; not reproduced.
- **"mailboxes" no longer finds its page in the command palette.** The tile is
  Admin → Channels since E2c; the palette matches labels only, and the registry has
  no field for other names of an item.
- **Connections: a list that failed to load keeps its error after a good load.**
  API Credentials (`loadCreds`, `state.creds.error` in `public/connections.html`)
  keeps the words above the good list until an editor is opened, and goes on
  showing the old rows under the error. Do as `loadLines` / `loadSenders` in
  `public/mailboxAdmin.html` do.
- **The gate keeps a use stored in ANY version of the same definition.** A
  duplicate of the definition keeps them too. A
  caller without `automations.manage` can copy a credentialed step to another
  position, or bring one back from an old version, with a new body. It is a
  use a holder once approved for that workflow; narrowing it to the edited
  step alone would also refuse a plain reorder-by-rewrite.
- **Double-encoded dot-segments** (`%252e%252e`) pass the URL scope check: it
  undoes one layer of percent-encoding, as a server does. A provider that
  decodes twice is its own bug; noted so nobody assumes it is covered. Same
  for `..;/` (a path parameter some Java servers strip before resolving).
- **A read-only session key reads the `credentials` table.** It is not in
  `lib/sqlGuard.js` `SECRET_TABLES`, so any `sql.ro` key sees names, types,
  allowed URLs and OAuth status of every credential, system-only ones
  included. The secrets are ciphertext (`ENCv1:`; verified live 2026-12-25:
  every stored config and token). The staff list is narrower than this now;
  deciding whether the table joins the sensitive tier is a call for whoever
  owns the key surface.
- **`GET /api/email-credentials` shows each sender's linked credential id and
  name to any staff login** (it is `jwtOrApiKey`; see the YisraMail entry on
  the same list). No secret, and the names of ordinary credentials are staff-
  visible anyway; a system-only credential linked to a sender would be named
  there.
- **A deleted credential is refused at save in some editors and not others.**
  Workflows, sequences, scheduled jobs and email / phone rule actions answer
  400; a trigger rule saves and fails when it fires
  (`triggerService._validateActions` checks only the URL). One rule, in the
  credential-use gate, would do.
- **Casey and stored credentials were not examined.** Whether a Casey card may
  propose a write that names a credential, and with whose capability it then
  runs, was left open in S3 (the override gate is listed as a refusal in the
  route catalog's local gates; nothing more was checked).
- **The reader inventory cannot see a second picker on a known page.**
  `tests/credentialListVisibility.test.js` finds FILES under `public/` that
  name the credential list; a new `<select>` in a page already listed is
  caught only by review.

## From the Migadu-native arc — M3 (2026-12-24) — deferred

- **Mail hosted on OUR provider account for other firms.** Ruled 2026-12-24: a firm
  that wants the provider features brings its own Migadu account (the
  `mail_provider_credential_id` setting points at a credential that firm stores);
  the provider is supported, never required. Hosting other firms on one account
  of ours needs three things first: the provider's written answer that reselling
  is allowed; a platform-side broker that holds the account key and limits each
  firm to its own domains (the key is account-wide — it cannot sit in a tenant's
  data); and an answer to the account-wide daily in/out limits and shared sending
  reputation.
- **A slow press behind a proxy.** `POST /api/mailboxes/:id/provider-login` holds
  its request open through the sign-in checks and a 15-second pause (minutes at
  worst). The app's host answers from Google directly today; behind a proxy with
  a shorter response limit the browser would show an error for a press that
  saved. If the host moves, answer at the commit and retire the old login in the
  background. `POST /api/mail-provider/domains/:domain/mailboxes/:local/add` holds its request through
  the same checks, without the pause (the page says the outcome is unknown when no
  answer comes); `POST /api/mail-provider/mailboxes` through those and the lists and the create before them, and
  for a minute more while the new login's sending sign-in is refused. `POST /api/mailboxes/:id/provider-password` holds its request too:
  about 95 s at worst (two provider calls of 15 s, two sign-ins of 30 s, a 3 s
  pause). There is no early commit to answer at; it would need a background check.
- **Any staff login can author a one-time send job with any From** (a scheduled job, a
  workflow or a sequence that calls `send_email`): the check on staff email is made where
  a person sends, and engines and jobs send as the machine. Closing it is an automations
  decision (who may name a sender in a definition), not a mailbox one. Since Create and
  Add to YisraCase both make the mailbox's sender, this covers every mailbox brought in:
  the Send a person needs on it is not asked of a saved step or a job.
- **An address with a sender counts as staff to the send gate.** `services/sendGate.js`
  reads every sender's address as the firm's own, so mail to it is not held for quiet
  hours and its opt-out is not checked again at send time. Create and Add to YisraCase
  make a sender for the mailbox's address; when that address is also a contact's email,
  automated mail to the contact loses both checks. The Add question says the address is a
  contact's; it does not say this. Deciding it belongs with the gate (staff by sender, or
  staff by user), not with mailboxes.
- **The email adapters' display name.** `services/adapters/email/smtp.js` and `gmail.js` build
  the From as text and escape `"` in the name but not a backslash, so a name with `\"` can put
  another address there. The fix is to hand nodemailer `{ name, address }`. The diagnostic send
  route refuses such a name; every other caller takes it from a stored sender row.
- **Order of the next slices** (Fred, 2026-12-26; state: scratch `fred/migadu_native_state`).
  1. E1a, built: the grantee Everyone (all staff) on a mailbox or phone line
     (`ref/MAILBOX_SYSTEM_DESIGN.md` §4.2).
  2. E1b, built: `can_send` checked on staff email sends and in the From lists, as texts are
     (same section). A sender whose address is not a mailbox stays a shared sender, open to all staff.
  3. E2: one Channels page — mailboxes with their senders, and phone lines, with one
     Access screen.
     Its server side is built (E2b): each mailbox's sender and its state, each sender's
     mailboxes, the refusal to delete a sender in use, and the lines a person manages
     without reading them (same section, "Senders and their mailboxes"). The page has
     its three tabs: mailboxes, each row with its sender's state, "Link it" and "Edit
     sender" (E2d-2), phone lines (E2c), senders (E2d-1).
  4. M5b and M5c, below.
  5. E3a, built: shared read state for mail (same document, §4.3), with the "Read by" line.
     E3b, built: the same for the Phone tab (same document, §4.4 "Read state").
     T1, built: a message and a phone conversation show the tasks made from them (same document,
     "Task from email").
     T2, built: shared tags on an email conversation (same document, §4.4 "Tags"). There are no
     personal tags (Fred, 2026-12-30).
     T3, built: the same tags on a phone conversation (same section, "Phone (T3)").
     Left out of T2 and T3:
     (a) Rename, recolour, retire or merge a tag, and who may. Until then a tag made by mistake
     stays on the list, and an AI connection may not add one (`lib/mcpGrantRule.js`).
     (b) Tags in reports, Casey's `sql.read` and `lib/reportSchema/manifest.js` (the three
     `comm_tag*` tables): adding them needs the per-tenant regrant, as for T1's columns below.
     (c) An automation event "when a conversation is tagged X".
     (d) Reading or writing Gmail's labels: YisraCase's tags stay its own.
     (e) Tags on the case and contact Communications tabs: `services/entityCommsService.js` builds
     that feed itself and does not go through `mailReadService`, so it needs its own lookup.
     Left out of T3:
     (k) Tags in the call log (the Calls views, a flat list of calls: opening one shows its conversation's tags)
     and on a voicemail, which is a recording on a call and no conversation. An event stored with no `other_party`
     is in no conversation, so nothing can tag it; a call with a hidden number may be stored with one, see (o).
     (l) Changing tags from an All-numbers conversation that used several lines: a write names one line, so the
     window would need a line picker.
     (m) The comment on `comm_tag_links.conv_key` (live schema, `scripts/commTagsCreate.js`,
     `ref/migrations/2026-12-31_comm_tags.sql`) still says "phone (not written yet)": a comment-only migration,
     to go with the next one on that table.
     (n) A phone list narrowed to a tag still groups every event of the line first, as the list does without one
     (72 ms against 34 ms for a line of 20,000 events; All numbers 182 against 64 ms for 40,000, scratch server).
     (o) Older than T3: with no `link_id`, `services/phoneIngestService.js` takes `p.to` as the other party, which
     on an incoming call is the firm's own line. Such calls make a conversation of the line with itself
     (469 events on 2026-12-31): one read mark and one set of tags for unrelated callers. It is left out of All numbers.
     Known limits of T2, left as they are:
     (f) A list narrowed to a rare tag walks the mailbox's index to its end (22 ms over 10,000
     messages on the scratch server). A walk that starts from the tag's links is the fix when it matters.
     (g) A tag name is plain text: no emoji, no pictograph (©, ® and ™ are among them), nothing above U+FFFF (rare
     Han characters too), because general_ci holds any two characters up there equal and the column gets no
     collation of its own (`ref/SCHEMA_CONVENTIONS.md`). The comment on `comm_tags.name` describes that
     collation; the service never stores such a name. Among the characters allowed, all compared on 8.4, what is
     one name beyond case and accents: ß and a single s ("Straße" and "Strase"; "Strasse" is another).
     (h) Names that look alike in another alphabet (a Cyrillic letter in "Urgent") are two tags.
     (i) A message with no `thread_key` is tagged by its id: re-ingested under a new id, it loses its tags.
     (j) The Email list, every filter, older than T2: `loadList`'s catch (`public/comms.html`) shows the error but
     leaves the previous rows under the newly pressed filter, against the list-tab rule in CLAUDE.md (every outcome
     reassigns the cache and re-renders). The Phone list clears them (`phoneLoad`, `ph.shows`).
     (p) Email and Phone lists, older than T2: a **Load more** that fails leaves its button disabled until the list is
     refreshed.
     Left out of T1: `task_origin_type` / `task_origin_id` are not in `lib/reportSchema/manifest.js`
     (reports and Casey's `sql.read`): adding them needs the per-tenant regrant
     (`scripts/reportGrantUserProvision.js`), so it goes with the next slice that runs one.
     The lines are not live: a task finished on the Tasks page shows as open on the message until it
     is opened again (task writes are announced as `task:<id>`; comms.html does not listen).
     Known limits of T1, left as they are:
     (a) "Already has" in the Task window is per message: a task made from an earlier message of the
     same conversation is not mentioned when the window is opened from a later one.
     (b) An origin refused at Create (the message's row re-keyed or deleted, or access revoked, while
     the window was open) refuses the whole task with a 404. A row re-keyed after the task was made
     leaves the stored origin id naming no message.
     (c) The list marker can count a new task twice until the next refresh, when a refresh lands
     between the commit and the response.
     (d) Follow-ups' "Make task" sets no origin: its task is not shown on the message.
     Idea, not planned: a mark or a tag put by one person, on mail or phone, reaches another person's open Comms page
     only at its next refresh or when they open the conversation. The sync bus joins the
     tabs of one browser, so showing it live needs the server to say it — a light "what
     changed" number the page asks for, or a push.
     Known limits of the Phone tab's shared read state (E3b), left as they are:
     (a) Mark all read has no "what I was shown" bound: a text that lands while its confirm
     is open is cleared unseen, now for everyone. The fix is a `through_id` for Mark all.
     (b) "Read by" finds people's marks by a PRIMARY range over `user > 0`: 64 ms at 50
     people × 3,000 conversations. An index leading with (`line_number`, `other_party`) is
     the fix when it matters.
     (c) Mark all's `MAX(id)` is a full scan inside the write lock: 52 ms at 60,000 events.
     (d) The page's `readSeq` is one number for the whole page: when the read mark of one
     conversation returns while another's thread is loading, that other one's list-row
     correction and "Read by" are skipped for that opening.
- **Known effects of Everyone, left as they are** (ruled with E1a).
  A mailbox opened to Everyone for Send joins every staff member's From list in Comms,
  and a new Compose starts from the first box they can send as (real boxes before
  aliases, then by address), so an office box can become the starting From of someone
  whose own address sorts after it, or who has none.
  A phone line someone may only send from (by name or through Everyone) is offered when
  they text but shows neither in Comms → Phone nor in My access, because both list the
  lines a person reads; the gap is older than Everyone.
  Everyone means every authorised staff login, whatever its roles, so a login made for an outside form developer would get it too.
  When two managers edit the same Everyone entry from stale pages, an untick of the last box deletes the whole entry (fails closed).
- **The comment on the column `mailboxes.send_credential_id`** still says "FK by convention".
  It is a foreign key; the words change with the next migration that touches the table.
- **A deleted sender can still be named by its address**: `campaigns.sender`,
  `brands.email_from` and `brands.marketing_sender`, `users.default_email`, the settings that
  hold a From, and the From of workflow and sequence steps, jobs, trigger, email and phone rule
  actions, hook targets and action links. None is checked
  when a sender is deleted; those sends then fail as an unknown sender.
  `services/senderUsageService.js` lists them (the Retire dialog asks it); `deleteSender` does not
  ask it. To wire it: decide whether a use refuses the delete or is only shown before it, and
  show its limit with it (a From worked out at run time is not seen).
- **`PATCH /api/mailboxes/:id {active}` still switches one row**, with none of Retire's rules: its aliases
  stay as they are, and an alias can be switched on while its mailbox is off. No page sends it; an API caller can.
  To close: refuse `active` there, once the tests that use it call the two actions.
- **Two PATCHes at one moment can leave two mailboxes reading one account.** `assertSinglePoller`
  reads the other rows without a lock, so two that each switch a mailbox of the same IMAP login on can
  each find the other one off. A PATCH racing a "Bring back" can do it too: the PATCH's check takes no
  lock and its write only waits for the other's commit. Two "Bring back" presses cannot: they lock the
  table's rows first.
- **More than two Retire presses at one moment can answer a 500.** They deadlock on the same rows and
  each is run again once only; with four at once, 27 of 60 presses failed (review, 2026-12-29). A
  failed one changed nothing and can be pressed again.
- **A send-as address made at the moment its mailbox is retired** can end up active under it: the
  check that its parent is not retired reads without a lock.
- **A mailbox linked to a marketing sender reads as an ordinary link.** Its `sender.state` is
  `linked` (`mailboxService.takeSender` does not look at the linked row's `bulk_ok`), while the
  sender list shows that sender as `kind: 'marketing', mailboxes: []`. Saving a mailbox refuses
  such a link and marking a linked sender Bulk is refused too, but a PUT that marks it Bulk
  while a link to it is not yet committed gets through. The Channels page takes "marketing"
  from the sender list instead, and claims nothing while that list is unread. The fix: a state
  of its own, and that PUT locking the mailbox, then the sender, in one transaction.
- **"Link it" on a stale page.** The PATCH names the sender by id, so a sender whose address was
  changed after the page read it is linked all the same; the row then says which address it is.
- **A lock wait timeout on a sender's delete or a mailbox's link** reaches the caller as a 500
  with the raw "Lock wait timeout exceeded" text. It should be a plain "try again".
- **M5b and M5c.** M5b,
  create a new mailbox at the provider: it gets a generated password nobody sees,
  unless the superuser chooses to type one while creating it. Built: the server side
  (M5b-1, `POST /api/mail-provider/mailboxes`, with its sender in the same step) and the
  page (M5b-2, "Create a mailbox" in Admin → Channels). The first real create (2026-12-28) made the mailbox and
  was refused at the sending sign-in, which is why that is now tried for a minute. The second (2026-12-29)
  ended whole, let in on the first try (`send_tries` 1): the delay is not constant, and whether a minute is
  enough when it does come is not known. Before the press the page cannot
  know whether the address is a contact's email (the domain view answers that only for a
  mailbox the provider lists), so it says what follows if it is; a read that answers it
  for any address would let it say so outright. Left open in the server side (Add too): a sender the address had already
  is linked without testing that it signs in, so an old one may not work; and a provider that
  echoed an altered form of the password in its error text would not be redacted. M5c, retire one: it is
  switched off in YisraCase, and the provider's mailbox and its mail are left
  untouched; never a delete (ruled 2026-12-26). Built: that, and bringing it back (M5c-1, "Retire" and
  "Bring back" on its row), and the optional second step that stops it receiving at the provider
  (M5c-2, "Stop mail arriving" on a retired row). The first real press (2026-12-29, a throwaway mailbox with no forwards) settled
  that the provider takes the change and that a sender gets an immediate bounce; the dialog says so. Still to learn, the
  provider's documentation not saying: what a catch-all does with the mail, whether an
  alias that delivers into the mailbox is refused too, that the mailbox's own forwards stop with it (its forwarding guide
  implies it: a mail lands in the mailbox and is redirected from there), that stored attachments still open over IMAP, and
  that "Receive mail again" works there (not pressed yet); then make the dialog say it outright. Next, to be revisited with Fred: forwarding (a retired address passed on
  to someone instead of refused). Then aliases and catch-all; domain
  onboarding. A provider DELETE of a mailbox or domain is never offered:
  re-creating a deleted address minutes later showed the old mail in the new box
  (2026-12-24, cause not established).
- **"Create a mailbox" holds a pooled connection for the whole wait** (M5b-3 review). Each press keeps one of
  the main pool's 10 connections (its per-address lock lives on it) and needs a second for its queries, now for up
  to a few minutes. Ten creates for different addresses at one moment on one instance could hold the pool and
  wait on each other. The dialog sends one at a time and the limiter allows 10 per person per 5 minutes, so it
  takes deliberate effort; the fix is a cap of one or two creates in flight per instance.
- **"Create a mailbox", a small gap on the page** (M5b-2 review). The refusal "is already a mailbox at
  Migadu" points at **Add to YisraCase** without opening that domain's panel: the person presses Show.
- **Usage is neither shown nor watched** (Admin → Channels; `services/mailProviderWatchService.js`).
  Measured 2026-12-25: one domain reports outgoing 1 / incoming 2 / storage 18
  while its ten mailboxes sum to outgoing 0 / incoming 2 / storage 0; the figures
  are not realtime; the units are not documented; and no cap is set on any domain
  or mailbox (every limit is 0, the account default). An alert on a number nobody
  can interpret is one nobody can act on. Reopen when the provider documents the
  units, or a cap is set.
- **A failing DNS check has never been seen.** Every value of the provider's
  `diagnostics` answer was the string `ok` (2026-12-25), so the driver's
  `domainChecks` takes anything else as failing and quotes it. When the first real
  one arrives, put its scrubbed body in `tests/helpers/mailProviderDiagnostics.js`
  in place of the invented ones and check that the alert reads well.
- **Whether the provider's lists are ever paginated is not established.** The
  panel takes each answer as the whole list, so a cut-off one would make boxes look
  missing there. The watch asks for each missing mailbox by itself before it acts, and
  leaves the domain unjudged when one turns out to be there. A cut-off list can still
  hide a forward (its alert would not open, or would close): that is caught only when a
  mailbox YisraCase reads is cut off too. Settle it before anything CHANGES something
  on `missing`.
- **A slow or hung provider and the watch.** Domains are read one after the other,
  always in the same order, inside a budget of 2 minutes per look, so a provider that
  stays slow can starve the later ones; the `domain_unread` warning (4 looks in a row)
  is what reports it. A provider that hangs can hold the error sweep's job batch for
  about 3 minutes, since a call already started runs to its own time limit. If either
  is ever seen: start each look where the last one stopped, or take the watch out of
  the sweep's job.

- **The watch's own row has no cap on its unread map.** `mail_provider_watch_state`
  keeps one entry per unread domain; from about 800 domains unread at once it would
  overflow its column, and the watch would then look on every sweep until one
  normal read. Far from today's numbers; cap the map if an account ever holds that many.
- **One closing rule of the watch has no test of its own:** a blocked-forward alert
  may close when the forward goes back to waiting.

## Casey reads contact SSN and date of birth through api_get (found 2026-12-24)

- Casey's `sql_read` refuses `contact_ssn` and `contact_dob` (`lib/caseySqlRules.js`),
  but her `api_get` does not: `GET /api/contacts/:id` returns both with the rest
  of the contact, and `lib/caseyRedact.js` does not key on them. Only the prompt
  tells her not to print them. The 2026-09-24 ruling keeps the SSN out of Casey's
  conversational reads, so this is a gap against it, found by the MCP OAuth P1b-5
  review. Closing it is a Casey slice: add the two keys to the redaction of
  `api_get` results, decide whether a staff user may still ask Casey for a date
  of birth, and pin both tools in one test. The MCP connector's `api_get` runs
  the same redaction (`services/mcp/grantTools.js`), so one fix covers both.

## Other Quill classes a mail reader does not see (found 2026-12-28, LIST1)

- Quill 2 keeps some formats as a class that only its stylesheet gives a look. Mail has no
  such stylesheet, so the reader gets the text without it. Lists are converted at send
  (`lib/quillListHtml.js`); these are not. No editor of ours has a button for any of them:
  they arrive by paste, or in a body written in HTML Code.

  | Class | In the editor | In mail |
  |---|---|---|
  | `ql-align-center` / `-right` / `-justify` | aligned text | left-aligned |
  | `ql-indent-1` … `8` on a paragraph or heading | 3em per level | not indented |
  | `ql-direction-rtl` | right to left | left to right |
  | `ql-font-serif` / `-monospace` | that font | the reader's default font |
  | `ql-size-small` / `-large` / `-huge` | 0.75 / 1.5 / 2.5em | normal size |
  | `ql-code-block-container` > `ql-code-block` | a monospace block | plain lines |
  | `ql-video` (an `<iframe>`) | a video | nothing: mail drops iframes |

  Colour and background are inline styles and arrive as made. The likely fix is the same
  place and method: an inline style beside the class, at send.
- An ordered sub-list shows a. b. c. (then i. ii.) in the editor and 1. 2. 3. in mail. The
  numbers are right; adding `type="a"` / `type="i"` by depth in `lib/quillListHtml.js` would match.
- A numbered list with a blockquote or a code block in the middle goes on in the editor (1, 2)
  and starts again in mail (1, 1): Quill stores two lists, and only its stylesheet's counters
  join them. It was so before the conversion.
- The parse that judges a converted body sees the body alone; mail then adds a footer or a
  wrapper, and on broken HTML the final tree can place an element elsewhere than the stored
  body's would. The cases seen were harmless.
- On a checklist whose own style value ends in an open `/*` or `url(`, the added
  `list-style:none` is swallowed, so a bullet shows beside the ☑.
- An empty `ql-ui` span in an item is dropped even when it carries other attributes.
- The two bankruptcy sending forms load Quill 1.3.7. Its bullets are real `<ul>`, but a
  sub-item there is also only `ql-indent-N` on a flat list, with no `data-list`, so it is
  mailed flat.
- Communicate builds the text half itself (`quill.getText()`), so a list in it has no marks:
  the lines `first`, `second`. The html half is right.
- A list with a tag left open inside an item (possible only in HTML Code) is mailed as
  written, so numbered.

## Campaign editor and sending forms, left by SIG2 / SIG3 (2026-12-28)

- **What Dup counts can balance out.** `richTextLoses` (`public/campaign.html`) counts tags,
  attributes and comments, not where they stand, so `<p>a<br>b</p><p></p>` and
  `<blockquote><p>q</p></blockquote>loose` pass and open in Rich Text with the breaks moved.
  Spacing only: no words are lost. Comparing the sequence instead would close it.
- **Dup of a designed campaign, with another design open and unsaved.** `duplicateCampaign`
  ignores the `false` that `openDesignById` returns when the user answers "Keep editing", so
  the form holds the copied campaign's subject with the design that was open before.
- **Quill 1.3.7 on the sending forms** (`sendingform.html`, `sendingform-bk.html`, from a CDN)
  is end of life, and its paste writes to a node in the page before it reads it. Upgrade both
  to the 2.x the campaign page uses, and re-check the image blot and the video insert with it.

## From the leads arc — L2 questions on a booking page (2026-12-28) — deferred

L2 was cut in three. L2a landed the questions themselves: the editor, the page, the checks
on the POST, the snapshot on the appointment (`appts.appt_intake`), the log lines, the
hook's `answers`, the staff block on the appointment form. The rest:

- **L2b — SMS consent on the booking page: landed.** A view's mode (off / a notice / a
  required checkbox) and its wording, shown above the Book button; the wording as shown kept
  on the appointment (`appt_intake.consent`); one `web_form` opt-in in the consent ledger for
  the contact's own number, never over an opt-out; the booked screen and the confirmation
  email tell an opted-out visitor about START (manual 06 chapter 4, "Text message consent").
  What it left:
  - **An optional checkbox.** Ruled out for now: with one, an unticked booking would have to
    stop that appointment's texts, and nothing per appointment says "do not text" — the gate
    is per number. It needs that flag and every appointment send reading it.
  - **A visitor matched by email who typed another number** gets no ledger entry: the number
    is not the contact's. It follows the "add the typed number to the contact" item below.
  - **Consent history does not show the wording.** `optoutService.redactEvidence` passes an
    allow-list of evidence keys and `wording` is not on it, so staff read the wording on the
    appointment. Adding the key is a change to the consent service, with its owner.
  - **A STOP that arrives late.** The ledger orders by `occurred_at`. A STOP whose provider
    time is before the booking but which is processed after it loses to the booking's
    opt-in. The window is the provider's delivery delay; closing it is the consent
    service's (an opt-in that never outranks an opt-out it has not seen).
  - **The confirmation TEXT carries no line** — an opted-out number is sent none. The opt-out
    footer on confirmation texts in general ("Reply STOP…") is not part of L2b.
  - **Neither new column is in the report manifest**, like `questions`.
  - **No headless proof of the wording's wrap at 320px**: the six-width survey of the
    bundle this lands in is the check (600 characters, a long unbroken word).
- **L2c — an answer fills a custom field: landed.** A question may name one custom field of
  the contact or of the booking's case; the answer fills it only when it holds nothing, and
  an answer that differs from the value on file is left for staff: words on the appointment
  and its log entry, one warning alert (manual 06 chapter 4, "An answer saved to a custom
  field"). What it left:
  - **A review step for a differing answer.** Today staff read the alert, open the
    appointment and edit the record by hand. Wanted: an item staff accept or dismiss ("use
    the visitor's answer" / "keep ours"), which then writes through the ordinary writer as
    that staff member. The same item serves an email-matched booking's held-back answers.
  - **The value on file is not shown beside the answer.** The snapshot keeps the outcome,
    not the record's value (it would copy a contact's data into a public booking's row);
    the appointment form could read the field live instead.
  - **Number, date and multi-select fields, and long text.** The page has no input that
    makes a visitor's text one of those, and a long answer (1,000 characters) does not fit
    a field's 255. Each needs a question type of its own (a date picker, a number box).
  - **A field with a default value cannot be a target**: every new record already holds the
    default, so fill-empty would never write. Allowing "the default counts as empty" is a
    rule about defaults, for the custom-fields owner.
  - **The column comments of `booking_views.questions` and `appts.appt_intake`** do not
    mention `field_entity` / `field_key` and `questions[].field`. A comment-only migration.
  - **A case writes no log row for a filled field** — `updateCase` writes none for any
    column ("Case field edits reach no log at all", above); the appointment's own log entry carries it.
  - **If `createAppt` fails after the fill**, the field keeps the answer though no
    appointment was made (like the contact and the case made a moment earlier).
- **Reports and Casey cannot read the two columns.** `booking_views.questions` and
  `appts.appt_intake` are not in `lib/reportSchema/manifest.js` (`booking_views` is not
  listed at all). Adding `appt_intake` means a re-provision of the report account's column
  grants (`scripts/reportGrantUserProvision.js --apply --rotate`, before the backend) — and
  a decision: it is free text typed by the public, which Casey would then read.
- **A reschedule or rebook successor has no answers.** `createAppt` stores a snapshot only
  for the public booking; the answers stay on the predecessor row and in its log entry. The
  appointment form could show the predecessor's block (follow `rescheduled_from_appt_id`),
  or the successor could be given a copy.
- **The typed phone number is only shown.** When a visitor is matched by email and typed a
  number the firm does not have, the form says so. A button to add it to the contact (as a
  second number, with its own consent state) is the natural next step.
- **No staff review step.** Answers are shown; nothing asks staff to confirm them, and
  nothing is copied to the case. L2c decides that.
- **Answers on the manage page.** A client who opens `/m/<token>` does not see what they
  answered and cannot change it.
- **The view hook's `answers` on `rescheduled` / `rebooked`.** Sent on `created` only.

## From the leads arc — L3 visits to a booking page (2026-12-28) — deferred

L3a landed the count itself: `book.html` reports one visit per page load, stored in
`page_visits` with its traffic source and nothing of the visitor (manual 06 chapter 4,
"Counting visits to a booking page"). L3b landed the staff view: Booking Manager shows
visits and bookings per booking page over the firm's last 7, 30 or 90 days, with a Sources
list per page (`GET /api/booking-views/stats`, manual 06 chapter 4 "Reading the numbers").
L3c landed the link: a booking names its visit, `page_visits.appt_id` is claimed and the
appointment keeps a copy in `appts.appt_attribution` (manual 06 chapter 4, "Where one
appointment came from"). The rest:

- **Left out of L3b.**
  - **A count per day.** L3b shows totals over a window. A day-by-day series (the firm's
    day: `CONVERT_TZ(visited_at, '+00:00', ?)` with the zone bound) is a chart or a table
    of its own; visitors per firm day would count a visitor twice across UTC midnight
    (`visitor_day_hash` is per UTC day) — say so on the screen or count by UTC day.
  - **Landing pages.** Landed as L3d-2: `bookingStatsService.pageStats`, the same
    statements with `kind = 'page'` bound. What that left is "Left out of L3d-2", below.
  - **The share is a comparison, not a conversion rate.** Bookings and visits are counted
    apart, so it can pass 100% (bookings from before visits were counted, a blocked
    report, a visit before the window). L3c's link makes an exact "visits that booked"
    possible; the page's wording changes with it.
  - **Bookings from before a view's `source_tag` was edited.** A booking's tag is read out
    of `appt_source` (`lib/bookingSrc.js` `apptSourceTag`); a view whose own tag held a `:`
    when the booking was made and is another value now reads that booking as tagged with
    what followed the `:`. Storing the tag in a column of its own (L3c may) ends it.
  - **An index for the bookings.** `appts` has none on `appt_view_id` or
    `appt_create_date`; the window read is a full scan (2,307 rows on 2026-12-28, 12 of
    them on a view). Add `(appt_view_id, appt_create_date)` when the table is large enough
    for it to show.
  - **The counts in reports and for Casey.** Not in `lib/reportSchema/manifest.js` (L3e).
- **Left out of L3c.**
  - **"Visits that booked" in the Sources dialog.** `page_visits.appt_id IS NOT NULL` per
    view and per tag is the exact count the share lacks. Not built: it is a fifth column in
    a table that is tight at 320, the wording of the page and the manual changes with it
    ("a comparison" becomes two numbers, one exact), and `tests/leadsL3b.mysql.test.js`
    builds `appts` from `ref/database.sql`. One slice with its own survey.
  - **A reschedule successor carries no attribution.** One visit names one appointment
    (`visit_id` is the row whose `appt_id` is that appointment), so the copy stays on the
    first. A report that wants "the booking this appointment descends from" follows
    `rescheduled_from_appt_id`.
  - **The tag in a column of its own.** `appt_attribution.src` is the visit's tag as
    stored, free of `appt_source`'s colon ambiguity — but only for bookings with a visit.
    `apptSourceTag` still serves the counts.
  - **The staff route spreads the request body into `createAppt`.** `POST /api/appts`
    pins `attribution` to null after the spread; `intake`, `hook_event`,
    `hook_rescheduled_from` and `appt_view_id` are still settable by a staff body (since
    L2a and before). Pin them the same way, or pass a named list.
  - **The column comments of `page_visits`.** `appt_id` still says it is unused until
    L3c; `kind` and `target_id` name only a booking page, and the table's own comment only
    the booking page's route, though a landing page's visit is stored there too
    (`kind = 'page'`, `target_id` = `pages.id`). One COMMENT-only migration, per tenant.
- **Left out of L3d-2** (landed: `GET /api/pages/stats`, the Visits · visitor-days column
  and the Sources dialog of Landing Pages, "By host" in both dialogs; manual 06 chapter 6
  "Reading a page's visits").
  - **"Page visits that booked", exactly.** Landing Pages shows visits only. A booking made
    after a click through is counted in Booking Manager under the source the page carried;
    nothing names the PAGE (first item of "Left out of L3d-1"). With that `from` value
    stored, a Booked column per page is `page_visits` joined to itself and to `appt_id`.
  - **Form submissions beside the visits.** A page's leads are its hook's executions
    (`hook_executions` by `pages.hook_slug`); a "Visits → submitted" cell is a second read
    over another table, with the same "two counts, not a funnel" wording as L3b until a
    submission names its visit.
  - **By host, per address.** The host is the domain only. Two addresses of one page on one
    host (`/offer` and `/spring`) are one line: `page_visits` stores no path, by the
    privacy contract of L3a. Telling them apart is a `host_routes.id` column on the visit,
    not the path.
  - **A host any client can set.** While `front_door_mode` is off, `page_visits.host` is
    the request's own header, so "By host" can hold invented names (bounded: ten listed,
    the rest one number). Behind the front door only attached hostnames reach the app.
  - **`counting_since` scans the kind.** `MIN(visited_at) … WHERE kind = ?` reads every
    index entry of that kind (`idx_page_visits_target` is `kind, target_id, visited_at`).
    Fine at today's size; at millions of rows store the first day, or add `(kind,
    visited_at)`.
  - **The counts after a page is made or deleted.** The pane reads the counts once per
    window; a page made since reads 0 until the window changes or the pane reopens. Read
    them again with the list if that confuses anyone.
  - **One helper file for the two panes.** `pageManager.html` and
    `bookingviewsmanager.html` each carry the dialog's helpers (`node`, `countText`,
    `statsTable`, `statsRow`, `valuesBlock`) and its CSS; `tests/leadsL3d2.pages.test.js`
    holds the CSS rules equal. A shared `public/js/` file ends the copy.
- **Left out of L3d-1.**
  - **From a page's visit to the booking.** The carry puts the page's `src` / `utm_` /
    `ad` on the booking link, so the booking page's own visit — and the appointment's
    attribution — names the source. It does not name the PAGE: a `page_visits` row of kind
    `page` and the booking visit that followed are two rows with nothing between them
    (the same visitor-day hash on the same day, which is not a link). A `from` value on
    the carried link (the page's visit token) stored on the booking visit would make
    "visits to this page that booked" exact; it is a column, a comment and a line in
    `cleanVisit`.
  - **A booking address is not recognised by the script.** `/book/<slug>` and `/b/<slug>`
    are; an address (`/booknow`) carries only when the author marks the link
    `data-yc-carry`. The served page could be told its host's booking addresses
    (`hostRouteService`'s cache holds them) at the price of listing them in every page.
  - **A framed booking page and the rewrite.** The script changes a frame's address as the
    frame is added to the document, before its first load can answer, so the framed page
    loads once. That is the browser's behaviour, checked by reading and not by a test
    (jsdom navigates no frame): prove it once in headless Chromium.
  - **A page behind its own `<meta>` Content-Security-Policy** that forbids inline scripts
    is not counted. Serving the script as a file would need a path on the landing
    allowlist and a route on every brand host routed by path, before the deploy.
  - **One alert for both kinds of page.** `page_visit_write_failed` is one row
    a day for booking pages and landing pages together; its title is whichever failed
    first.
  - **The embedding site's page.** Which page of the firm's site holds a booking box is
    still only its host (`ref_host`).
- **L3e — retention and reports.** `page_visits` grows by one row per page load and nothing
  deletes: a purge by age (decide the age with Fred), run from a scheduled job.
  Then the two tables' place in `lib/reportSchema/manifest.js` (`page_visits` yes,
  `page_visit_salts` never; `appts.appt_attribution` with them — it is in no manifest today) with the `yc_report` regrant that goes with a manifest change.
- **Fred's ruling on the visitor code is open.** L3a ships the reviewed default (an HMAC of
  address + browser under a random key per UTC day, kept two days). The whole rule is
  `services/pageVisitService.js` `visitorDayHash`; "store no visitor code at all" is that
  function returning null, and the column stays.
- **A personal booking link is counted like any visit.** The page sends nothing of `?c=`,
  so a client rebooking from a texted link and a stranger from an ad read alike except for
  `src` / `utm_`. If the staff view needs to tell them apart, the report gains a yes/no
  "came with a personal link" — never the token.
- **Robots that run scripts are counted.** No filter by user agent (it is not stored).
  If the numbers show it, drop known robots at the route, before the row.
- **The body cap is on what is used, not on what is parsed.** The app-wide JSON parser
  (10 MB) has read the body before the route runs, as for every public POST; the route
  refuses a body announced over 2 KB and caps every value. A parser of its own for this
  path would bound the parse too, and has to sit above the app-wide one in `server.js`.

## From the leads arc — L1c a booking's case by type and brand (2026-12-28) — deferred

- **The website-form path is still cross-type.** `intake_case` (reuse `intake`) calls
  `intakeService.findIntakeCase` with no case type, by design: a second form from another
  site lands on the same lead. So a person with an open Mediation lead who submits the
  bankruptcy site's form joins the Mediation case. Narrowing it is a decision about the
  workflows that call `intake_case` (they would pass a type), not a change to the lookup.
- **A booking does not adopt an untyped lead.** A lead with a blank `case_type` is left alone
  and a second, typed case is opened (Fred's ruling 2026-12-28: strict same-type). If staff
  end up merging many of these, the alternative is to join a blank-type lead and write the
  view's type on it.
- **Config a Mediation case type needs, none of it code:** a `no_show` sequence template
  filtered on `case_type: Mediation` (today a mediation no-show falls to the generic
  fallback, which names the firm and its number, and whose last step closes the case as a
  stale lead); a `role = 'case'` pipeline template for Mediation (without one a retained
  mediation case resolves back to Intake and sits unstaged); optionally a `Mediation` key in
  `storage_folders` (the default path gives `Potential - Mediation`).

## From the storage-seam arc — D5c-2e-4 (2026-12-30) — deferred

The automation functions by document number. None of these touches Dropbox.

- **A folder cannot be moved, renamed or deleted by an automation on key storage.**
  `storage_move` / `storage_rename` / `storage_delete` take one file by `document_id`
  there. Workflow 28's filed-case relocation moves a whole case folder by its link: on
  key storage that is a change of the case's bound path plus a `moveRow` of every row
  under it, in one transaction, and it is not built. A gate before a firm on key
  storage runs workflow 28.
- **A move into another case's folder adds no link to that case.** The machine's
  path-link to the case whose folder the file left is taken back; the file is then
  linked to no case by its place. Add the link by `casePathLower` of the new path
  (the court sweep and the mail refile pass the case to `registerWritten`; the
  function is not told a case).
- **A path is not resolved to its one row.** A path or link to the file functions is
  refused on key storage even when exactly one live row holds that path. Decide
  whether a unique path may stand in for the number; until then every workflow there
  carries `document_id`.
- **The save-time rule of `storage_import_url` still asks for `path` or `human_link`.**
  On key storage a case-folder import needs neither (`case_id` + `filename`), and the
  editor refuses to save the step without one of them. The rule cannot read the
  provider at save time; relax it to "`path`, `human_link` or `case_id`" with the
  run-time check as the judge.
- **`freeLogicalPath` then the write is not atomic** (as in D5c-2c): two steps moving
  or importing to one name at the same moment can both be given it, and the registry
  then shows two files of one name in one folder. Nothing is lost.
- **Any step may name any document by number.** `lib/documentAttachments.js` lets an
  outgoing message attach only documents the same run filed; these functions make no
  such check, because their path and link params already reach every file. Rule on
  whether a destructive step by number should be narrower (Fred).
- **An import whose registration failed and whose removal also failed** leaves an
  object with no row; the step fails and a warning is logged, and nothing sweeps such
  objects. The same sweep as D5c-2d's unregistered uploads would cover it.
- **`STORAGE_DELETE_INCOMPLETE` waits for a rerun.** The row is deleted and the object
  is still stored until the step runs again; no job retries it. The export job, or an
  orphan sweep, should count such objects.
- **`wait: false` means nothing for an in-app import**, and its download holds a job
  worker for up to `timeout_ms` (5 minutes at most). A very large or slow source
  belongs in a queued job.
- **An in-app import holds the whole file in memory, twice at the end** (the chunks
  and their concatenation: up to about 80 MB for a 40 MB file) and nothing bounds how
  many steps do so at once. Stream the body to the provider, or put a small limit on
  concurrent imports, before a firm on key storage imports in bulk.
- **An in-app import ignores `human_link` when `case_id` + `filename` are given**
  (the link cannot name a folder there, so the case's bound folder is used without a
  word), **and stores whatever the server answers 200 with**: an HTML error or sign-in
  page is filed as the document. Only an empty body is refused. Check the answer's
  type against the file name's, at least for `.pdf`.
- **`query_ai` with an empty `document_id` placeholder sends the prompt with no
  file.** A blank value reads as "not given", as the other file params do, so a step
  whose `{{var}}` resolved to nothing asks the model about a file it was never sent.
  Decide whether a step that NAMES the param and resolves it blank should fail.
- **A failed link clean-up after a move is logged only.** The file is moved, the
  machine's link to the case it left stays, and nothing but a second move (or the
  case-side reconcile) takes it back. No alert.
- **The twin's order-independence against sibling twins on a shared `_test` DB is not
  shown.** It builds `cases`, `entity_folders`, `documents`, `document_links` and was
  run alone on its own database; a forced-order run with the other storage-seam twins
  has not been done.
- **The Dropbox golden's failing cases are provider failures and one argument
  refusal.** The function-level "requires …" messages that this slice reworded are not
  in it.
- **Not tried against the real provider.** The tests use a stand-in with
  `gcsDocumentProvider`'s declared capabilities and refusals; the gated bucket twin
  does not run these functions.

## From the storage-seam arc — D5c-2e-3 (2026-12-30) — deferred

Each is a gate before `gcs` is registered (D5c-3) unless it says otherwise.

- **Found in review of D5c-2e-3, each a gate before D5c-3:**
  - *A row deleted after the listing is brought back by the move.* On key storage the
    sweep's move registers through the shared upsert, which sets the row active and
    clears a pending delete. A row that turned `deleted` or `missing` between the
    inbox listing and the move, while its object still answers, is filed and linked
    to the case. The mail refile refuses such a row; the sweep's `keyedMove` reads
    the row's status once, before. Read the row again inside the move.
  - *A Docket folder renamed in the template makes every later filing ambiguous.*
    Rows in `Docket`, the template later saying `Docket & Pleadings`: two Docket
    names, neither numbered, so the pick returns none and each filing reads
    `docket_folder_ambiguous`, which no retry clears. Dropbox files such a case,
    because the case holds only its real folder. The entry below records it as "not
    a gate"; it is one.
  - *A second copy of a paper filed in the Dropbox era reads `key_taken`.* Content
    hashes on key storage are `md5:…`, Dropbox's are its own; after a firm moves, the
    two never compare equal, so the copy is not seen as a duplicate.
  - *More than 2000 entries in the inbox with nothing to act on answers `more: true`
    with nothing considered, for ever.* The digest stops on no progress. On
    2026-12-30 no stored workflow step, sequence step or scheduled job on the firm's
    tenant named `court_docs_sweep`; a loop on its `more` written later would spin.
- **A dry run with AI naming on still makes and logs its AI call**, on either storage:
  "writes nothing anywhere" means the provider, the registry and the court tables.
  Not a gate.
- **No door into the to-sort folder on key storage.** The court-document sweep reads
  the registry's view of `court_docs_inbox_path`: the active rows of the configured
  source directly under that path. On Dropbox staff drop PDFs into the folder; on
  storage that hands out keys nothing puts a file there — no upload page targets the
  path, and the free look files to its own fallback folder (a separate setting, which
  a firm may or may not point at the same path). Until a door exists (an upload target
  for the path, or the free look landing there) the sweep has nothing to look at.
- **A to-sort folder of more than 2000 entries.** The registry cuts a listing by
  name, so the same files are left out on every sweep until a listed one is filed, and
  files a person must look at (reviews stay in the folder) can fill the listing. The
  sweep then says `truncated` and `more: true` on every call; a caller that loops on
  `more` without checking that a page gave it something new would not stop (the digest
  checks). It wants a listing paged by a cursor of the file's own (modified time, id),
  which `documentService.listFolder` does not offer.
- **A second copy whose registration committed and whose answer was lost** is recorded
  `review` / `storage_error` while its row is already in `Already filed`; it is no
  longer in the folder, so nothing retries it and the file row keeps the wrong word. The
  filing move reads the row after a failure; the second-copy move does not. Not a gate.
- **`filed` before the claim on Dropbox.** There `court_doc_files` turns `filed` and
  `court_docket_entries.file_id` is set by the next statement; a run that dies between
  the two leaves a filed file whose entry names no copy, and no later run looks at it
  (reconcile reads `moving` rows only). On key storage the claim is written first. The
  Dropbox order was not changed in this slice (its statements were to stay as they
  were). Not a gate.
- **The Docket folder and the template can disagree.** On key storage the pick reads
  the folders the case's rows pass through and the first level of the template as it
  reads today (the 2e-2 item on `templateSubfolders`). A case whose rows sit in a
  Docket folder that is not the template's, once the template names another for the
  same case number, has two and every filing is `docket_folder_ambiguous` until a
  person moves the files. Not a gate.
- **A file filed out of the to-sort folder keeps whatever links it had.** The
  registration adds the case link; nothing takes back a link the file held before
  (the mail filer's `reconcilePathLinks` step). Today nothing links a file in that
  folder. Decide with the door.
- **A name held 500 times** makes `freeLogicalPath` throw, which the plan reads as
  `storage_error` (retried), not `name_taken`. Not a gate.
- **Words.** `court_doc_files.inbox_external_id`'s comment, the internal function's
  description and manual 05 chapter 10 describe a Dropbox folder; `content_hash` holds
  `md5:<base64>` there.

## From the storage-seam arc — D5c-2e-2 (2026-12-30) — deferred

Each is a gate before `gcs` is registered (D5c-3) unless it says otherwise.

- **The Comms dialog's own words.** `public/comms.html` (the folder choice of the
  File attachments dialog) says "The case has no Dropbox folder yet" and "Dropbox did
  not answer" for the `no_case_folder` and `unavailable` answers, on every provider.
  The page was not edited in this slice (another session held its message list).
- **An unbound case has no folder choices there.** `caseFolders` answers
  `no_case_folder` for a case with no binding, as on Dropbox. On such storage the
  first filing binds the case's path with no word, so the picker could offer the
  template's subfolders before that. Not a gate.
- **The template's subfolder names are worked out twice.**
  `emailAttachmentFilingService.templateSubfolders` repeats the stage rule, the
  placeholder values and the per-segment trim of `caseService.ensureCaseDropboxFolder`
  (it could not call it: that function writes). One exported helper in `caseService`,
  used by both, is the single home. Until then a new placeholder is added in two
  places. Not a gate.
- **The upload notices still say Dropbox.** `emailAttachmentNotice` keys its words on
  the result's `folder_in_app`, and only `emailAttachmentFilingService` sets it.
  `clientUploadCompletionService` (docReq, the portal) builds its own result and does
  not, so its notice writes "Dropbox:" and "Check the Dropbox folder." there. The
  notice already holds the other wording (`KINDS.upload.notFiledBodyInApp`).
- **The unsorted folder has no page.** A notice for files filed to the unsorted
  folder names the folder as text and links each file by its document id; there is no
  folder to open, because the app has no view of a folder that is not a case's or a
  contact's.
- **A refile's row move and its filing-row update are two statements.** When the
  second fails the `documents` row is in the case and `mail_attachment_filings` still
  names the old path; the next refile reads the row, finds the file already there and
  rewrites the filing row. The name check and the move are not one step either (the
  2c item below).
- **The template's folders are worked out when asked.** `templateSubfolders` reads
  the case as it is NOW: a case that has gained a docket number since its folder was
  made is offered the active stage's names, a `{{date}}` name is today's, a renamed
  contact gives a new name. Harmless while a folder there is a projection of the rows
  under it (a name nobody files into never exists); it would not be on storage that
  makes real folders. It also leaves out an empty path level (`A//B` reads `A/B`, an
  empty name is no folder), which `ensureCaseDropboxFolder` hands the provider as
  written: a picker entry cannot hold one. Not a gate.
- **A refile to the unsorted folder keeps a machine path-link to its case.** The
  reconcile after a keyed refile keeps the case refiled to whatever the placement, so
  a file in the unsorted folder can hold a `path` link (no author) to a case whose
  folder it is not under; a later case-scoped retraction of that case's path-links
  would take it. Not a gate.
- **The moved row's event says `via: 'sync'`.** The refile registers the entry the
  provider's `move` answered through `upsertFromEntry`, as the Dropbox branch does, so
  `document.updated` carries `extra.via` `'sync'`, not `'move'` (`moveRow`'s word). A
  rule that tells the two apart sees a refile as a sync there.
- **Words.** The column names `dropbox_id` / `dropbox_path`, the internal functions'
  descriptions (`lib/internal_functions/emailAttachments.js`) and the filer's own
  header name Dropbox on every provider (D5b's rename).

## From the storage-seam arc — D5c-2e-1 (2026-12-30) — deferred

Each is a gate before `gcs` is registered (D5c-3) unless it says otherwise.

- **A server-side upload whose registration fails is an object with no row.**
  `filePlacementService.placeAndRegister`, `esignFilingService` and the free-look
  route register through `registerWrittenSafe`, which never throws: on Dropbox the
  next sync finds the file, on storage that hands out keys nothing does — the file
  is stored under `doc/<uuid>` and no row says where or whose. The client doors
  raise an alert for this (`client_upload_unregistered`); these three writers say
  nothing. Either the registration is the filing there (throw, and remove the
  object), or the same alert with the key.
- **The writers still answer and store a PATH.** `placeAndRegister`'s `path`,
  `signing_requests.signed_pdf_path` / `cert_pdf_path` and the free look's
  `dropbox_path` are the logical path on such storage. A reader that later opens
  the file by that value (a workflow step fed `path`, anything that opens
  `signed_pdf_path`) cannot: a path names no one file there. They need the document
  id (`placeAndRegister` already answers `document_id`) and a sweep of the readers.
- **A free look always takes the fallback folder there.** `routes/freelook.js`
  files into the case folder only through `caseFolderLink(...).link`; a case bound
  by its path (D5c-2b) has none, so every court document lands in the unsorted
  court-docs folder, linked to its case but not in its folder. It wants the
  `bound` / `folderPath` reading the placement ladder has.
- **The free name is not atomic for these writers either.** `freeLogicalPath`
  reads, the upload stores, the registration writes: two placements of one name
  at one moment are two rows at one path (the 2c item below). `listFolder`
  answers both.
- **`listFolder` has three readers.** The email filers' name comparison and the
  attachment folder picker read it (D5c-2e-2), and the court filing's folder reads
  (D5c-2e-3); `storage_list` still calls the provider's `list`, which refuses on such
  storage. Moving it is D5c-2e. Recursive, its folders are derived from the rows it read, so
  a truncated answer can also lack folders; a picker over a large tree wants its own
  statement.
- **`moveRow` announces every row.** It has no `emit: false`. A folder move on
  such storage is one `moveRow` per file and one `document.updated` apiece; the
  caller that moves a folder decides whether that is a storm (as the delete
  cascade decided) before it loops.
- **Words.** The upload failure text and the "Dropbox autorenamed" log line in
  `filePlacementService` / `esignFilingService`, and `dropbox_path` in the free
  look's answer, name Dropbox on every provider (D5b's rename).

## From the storage-seam arc — the uploads and archive buckets are named by a setting (2026-12-30) — closed in code; what remains is data

- **Closed: no reader takes a bucket name from a setting** (tenancy TB2). A tenant's
  superuser writes the tenant's own `app_settings`, and one service account serves
  every tenant, so a tenant that named another tenant's bucket in `gcs_bucket` or
  `comms_archive_bucket` could write and delete in that tenant's uploads bucket and
  ask for signed links to its recordings. Every reader now asks the platform registry
  (`lib/tenantDb.js` `uploadsBucketFor(db, what)` / `archiveBucketFor(db, what)`: the
  record's name, strict tenant, before the first await): `services/storageService.js`
  (`requireBucketName(db)` under `publicUrl`, `putBuffer`, `putStream`,
  `deleteObject`), `routes/api.assets.js` (`noBucket`, both body kinds),
  `routes/api.videos.js` (`upload-asset`) with the request's `db`, and
  `services/commsArchiveService.js` `bucketName()` for the ambient tenant (that file
  holds no db). The caller inventory, and every `.bucket(` of the storage client, is
  pinned in `tests/tenantCaches.sweep.test.js`; whose bucket, with each tenant's own
  setting naming another tenant's, in `tests/uploadsBucket.registry.test.js` and
  `tests/commsArchiveBucket.registry.test.js`.
- **The two settings are retired, not deleted.** `lib/firmConfig.js` no longer knows
  either key (`cfg()` of one throws: a forgotten reader fails instead of reading a
  tenant's row), and `lib/settingsRegistry.js` keeps both as kind `retired`: never
  served, never written through the settings API, not shown in Config → System, and
  not turned into an editable automation variable, which is what a stored row of an
  unregistered key becomes. A stored row has no effect.
- **Remains — stored rows.** The firm's `gcs_bucket` row (and any
  `comms_archive_bucket` row on any tenant) is dead data. Deleting it is a
  one-statement SU-console change per tenant, Fred's to run; nothing waits on it.
- **Remains — a tenant other than the wired one has no uploads or archive bucket
  until an operator names one**: `node scripts/tenants.js set-uploads-bucket <slug>
  --uploads-bucket <name> --apply` and `set-archive-bucket` (`ref/TENANCY_RUNBOOK.md`).
  Until then its uploads answer 500 "GCS_BUCKET not configured" and its archive
  sweeps stop at the bucket check (`ARCHIVE_CONFIG`), which is the refusal an unset
  setting always gave — never a fall-back to the environment's bucket. The demo
  tenant is in that state unless its names were set.
- **Remains — the wired tenant's names are the service's env, and only that.**
  `GCS_BUCKET` and `COMMS_ARCHIVE_BUCKET` must stay set on the service, be bucket
  names, and differ from each other and from `DOC_BUCKET`; one that fails is that
  bucket missing from the record (one `tenant_registry_bad_bucket` alert) and the
  firm's uploads or archive stop. A change of bucket is now a deploy, not a setting.
- **Left as it is:** code that runs outside every tenant gets `NO_TENANT` from these
  readers even in a process with one tenant (the old `cfg()` answered for the only
  tenant). Requests and ticks always run inside one; a new caller from a script or a
  boot step enters the tenant first (`tenant.run`).

## From the storage-seam arc — D5c-2d client uploads by key (2026-12-29) — deferred

- **A client's object nobody reported stays in the bucket with no row.** The file is
  registered when the page reports it (`upload-landed`) or finishes
  (`upload-complete`), and a batch the page abandoned is retried by the sweep from
  the key stored in its row. A browser that closes after the PUT and before either
  call leaves `doc/<uuid>` behind with no row and no batch entry: the same hole as
  the staff upload's below, with the same two ways to close it.
- **A file that still fails at the completion is raised once and never retried.**
  The alert (`client_upload_unregistered`, always `error`, one per batch and set
  of objects by `dedup_key`) carries the key; the batch is stamped notified, so no sweep comes
  back for it. A retry queue for these, or a button on the alert that registers a
  key, is the fix.
- **When every file of a run failed its `upload-landed` report, the page sends no
  final call.** Both pages leave a file whose report was not accepted out of the
  final call's list, and with no file left they send none. An object whose PUT
  succeeded and whose report was refused twice (a 503 for a full or closed row, a
  network fault) then has no row, no batch entry, no alert and no sweep: the first
  bullet's hole, reached with the page still open. The page could send the final
  call with its tickets alone.
- **One ticket can be landed into many batch keys of its own case.** A batch key is
  minted by the page and is no capability, so a client holding one ticket can call
  `upload-landed` with a new key each time: one batch row a call, and — while the
  key has no row — one stat of the storage a call, behind the route's limiter only.
  A registered key asks nothing. Recording the batch a ticket was first landed into
  (in the ticket, or beside the key) would close it.
- **A page's raw name is matched to a keyed file in the order the page lists
  them.** A bare name is tried as it stands and then as its ticket would have
  named it (`ticketName`), one name at a time (`mergeFiles`, `subtractFiles`, the
  completion's `names` loop). With one keyed file `x.pdf` and a page list of
  `.x.pdf` then `x.pdf`, where one of the two has no ticket, the keyed file is
  spent on `.x.pdf` and the "no upload was recorded" line names `x.pdf`: the
  right number of lines, the wrong name on one. Two passes (exact names first)
  would remove it.
- **The rung a keyed file was filed on is known only to the request that
  registered it.** A key handled before (a replayed ticket, a sweep rerun after
  the registry read failed, the report that lost a same-moment race) keeps the
  ticket's rung, so a file that went to the unsorted folder can be reported as
  in the case folder with no unsorted task. Deriving the rung from the row's
  path would close it.
- **A completion whose registry read failed is run again only where a batch row
  is.** It throws before it claims or sends anything, so a batch the page or the
  sweep owns stays unnotified and the sweep runs it again. A final call with no
  batch key, or the late files of a batch the sweep already took
  (`finishByClient`'s `lateFiles`), has no row to come back to: its notice is not
  sent (the files themselves are registered or held in their own row).
- **A file past the 200th of one run is registered and not in the batch row**, so
  it is on the case and not in the reviewer's notice or the `docs` log row. One that
  does NOT register there is the page's "Failed" row (`upload-landed` answers 503).
- **The final call reads fifty tickets** (`MAX_TICKETS`). They are a backstop for a
  lost `upload-landed` call, and since a file is shown as uploaded only after that
  call was accepted, a ticket past the fiftieth has nothing left to do.
- **A replayed final call WITHOUT a batch key sends the reviewer another notice**
  (the alert is one, by its `dedup_key`; the notice is not deduplicated). As on
  Dropbox, and behind the route's limiter; both pages always send a batch key.
- **A batch whose every file failed writes no `docs` log row.** `docsIntakeLog`
  writes nothing when no file was filed, so `failed` has no row to sit in; the
  notice and the alert still say it. One line there (`a row when anything failed`)
  changes the email doors too.
- **The notice and the unsorted task speak Dropbox.** On keys the notice has no
  folder link and no per-file link (there is no human link), and
  `raiseUnsortedUploadTask` writes "Dropbox path: …". D5c-2e, with the other wording.
- **A landed call sent twice for one ticket appends two entries** to the batch row
  and counts two (`file_count`); read back they are one entry, the registry holds
  one row and the reviewer is told of one file. The pages do it when the first
  answer was not a success. `landed` could refuse a key the row already holds.
- **On a contact's page with exactly one case, "Add to Documents" in the
  Communications tab always says "Choose a case first"**: the case select is hidden
  with no value. Older than this slice; found writing its tests.
- **Two staff error texts are shorter** since Comms and the Communications tab send
  through `YCUpload`: "Upload failed (N)" and "Network error". They ride in the next
  UI bundle's survey.

## From the storage-seam arc — D5c-2c the staff upload by key (2026-12-29) — deferred

- **An object uploaded and never committed stays in the bucket with no row.** The
  signed URL creates the object; the row is made by `upload-commit`. A browser that
  closes between the two, a commit refused, or a link issued and used by nobody the
  app hears from again leaves `doc/<uuid>` behind. Nothing lists the bucket
  (`STORAGE_NO_LISTING`). A sweep needs the issued keys recorded, or a bucket
  lifecycle rule on objects no row names.
- **Two commits of one name into one folder at the same moment can both keep the
  name.** `documentService.freeLogicalPath` reads, the upsert writes, and no key on
  `documents` is unique by path (`idx_docs_path_hash` is a plain index). Nothing
  reads a row of such storage by its path today. Closing it: a `dbLock` named for
  the source and the folder's hash around the read and the upsert, or a unique key
  (which Dropbox rows, with their pending-delete twins, would have to be exempt from).
- **Wording.** The 404 of a commit whose object is not there says "that file is not
  in Dropbox"; the placement notes of `upload-link` say "Dropbox folder"; a key
  upload shows them as they are.
- **A ticket longer than 4,096 characters is refused at commit**, after the bytes
  were sent. A key ticket carries the name twice (in the path and as `name`), so a
  200-character name in a non-Latin script under a long folder path gets there
  sooner than it did. `upload-link` could refuse it before issuing.
- **The link of a key upload under the case's folder is a `path` link**
  (`documentIngestService._relationFor`), which only the sync engine's reconcilers
  retract and such storage runs none. When a document can be moved between folders
  there, decide whether its link follows.

## From the storage-seam arc — D5c-2b folders without links (2026-12-29) — deferred

- **`tests/storageReplay.mysql.test.js` cannot start.** It builds `case_folder_cache`
  from `ref/database.sql` and writes `cases.case_dropbox`; both left the schema in
  D3d-3, so its `beforeAll` fails on a real engine (it skips in CI, where no URL is
  set, which is why nobody saw it). D5c-2b updated four of its pinned
  `caseFolderLink` returns by reading only. Repair it on `entity_folders` alone, or
  retire it in favour of the twins that replaced its cases.
- **A firm moved onto storage without human links.** Bindings are per source, so
  after a switch every case reads as unbound and the next filing binds a new path
  with no task and no warning. The slice that moves a firm carries the bindings and
  the documents across before the switch.
- **`mergeCases` on storage without human links.** The loser's binding row is
  removed and the survivor adopts only a link, so a path-bound loser's path is
  dropped; its documents keep their old logical paths.
- **`path_lower` is the lower-cased path on every provider** (`setResolved` callers).
  Whether that is right for case-sensitive logical paths is undecided; the ladders
  read `path_display`.
- **The case page on storage without human links** still offers "Create Dropbox
  Folder" (`case_dropbox` is null for a path binding), and
  `storage_ensure_case_folder` returns `shared_link: null`. D5c-2e / D5c-3.

## From the billing arc — B1b the Clio import (2026-12-30) — deferred

- **The import is run by hand.** `scripts/billingClioFetch.js` then
  `scripts/billingClioImport.js --apply`, on a dev machine. While the firm still
  bills in Clio the mirror is as old as its last run. A scheduled job in the app
  (the same `clioMirror.plan` / `run`, fed by the stored Clio credential) is the
  next step once the Billing tab (B1c) makes staleness visible; it needs a
  decision on who is told about the listed bills.
- **Clio's payment plans are not imported.** Clio's API does not return them
  (they exist only in its web app). They are entered or imported from a
  spreadsheet export when plans are built (B5).
- **One fund for all Clio money.** The API ties no allocation to a bank
  account. If the firm needs operating and trust told apart for old payments,
  that comes from Clio's bank-transaction export by hand, as a re-pointing of
  `billing_payments.fund_id` — which has no writer function today.
- **A bill voided in Clio after import keeps its ledger entries.** The
  Billing tab's reader leaves entries on a void invoice out of what is owed
  (`services/billing/reader.js`), so the tab is right; `owedOnCase` and any
  reader built on it are not. The invoice becomes `void`, its charges still count in
  `owedOnCase`, and a bill voided and issued again under a new id therefore
  counts twice (measured in review: 80.00 owed read as 160.00); a paid bill
  voided and issued again holds its charges and its payment twice at a net of
  zero. Every run lists each void invoice that has entries (`voidWithEntries`). The fix is a writer function that voids a posted
  charge (B3's `charge.voided`, pulled forward), called by the import for
  every charge of a bill that turned void; decide there what happens to money
  still applied to it, and to a bill Clio un-voids.
- **The first import ran at about two to three bills a minute** (280 bills, some two hours) from a dev machine:
  every row is its own round trip through the Auth Proxy (60–70 ms each), one
  transaction per bill. A later run reads as many rows to find it has nothing
  to write. Before the import becomes a scheduled job: skip a bill whose
  stored rows already match in one query, or run it inside Cloud Run.
- **REMOVE the temporary "Who owes" page** when B3's pages cover it:
  `public/billingTemp.html`, `public/js/billing-temp.js`, the
  `#billingTempDiv` panel, registry item `moreBillingTemp` (list the id under
  "Retired:" in `featureRegistry.js`; drop the tile from the firm's More page),
  `GET /api/billing/receivables`, `reader.receivables`, their tests and the
  survey fixture. It was built for the bookkeeper's question "where can we
  collect" (Fred, 2026-12-31). It names 4LSG's Clio custom fields in page
  code, so another tenant sees the item with empty Clio columns; it is open
  to all staff, to an API key with no scopes or a matching route scope, and
  to Casey's and MCP's `api_get` (hiding the launcher item by role does not
  close the route). Delete its prose with it: the paragraph in
  `manual/01-YisraCase-overview/07-bills.md`, the section in
  `ref/BILLING_DESIGN.md`, the sentence in `ref/AI_CONTEXT.md` §43, the line
  in `scripts/mobile-survey/README.md` and in `public/js/csvSafe.js`'s header.
  Known limits while it lives: money sitting on a void bill is only in the
  CSV's "Not counted" column, and a bill paid in full and then voided shows
  nothing at all (if Clio issues it again without the payment the client
  reads as unpaid); "Unpaid bills" and "Oldest due" are per invoice, so a
  payment that names no invoice leaves its invoice unpaid and a draft
  invoice counts (the import does neither); held money is not on the page,
  so once deposits are recorded a client with money held reads as one to
  chase.
- **The Billing tab is a first cut.** Read-only; the manual has one
  paragraph (`manual/01-YisraCase-overview/07-bills.md`); it lists a Clio
  payment once per allocation. Its time is the newest copied row's, not the
  last run's: the import should record each run (when, what it wrote, what it
  listed) and the tab should show that. Held money is shown per case though
  it is kept per payer (wrong across cases; nothing writes held money yet —
  settle before B3 takes a deposit). Amounts use the browser's decimals per
  currency, which differ from ISO 4217 for HUF, IQD, LBP: a table of minor
  units belongs with the first non-USD tenant. The reader's queries are not
  one snapshot: a load during an import can mix before and after; the route is open to Casey's and MCP's
  `api_get` like other case reads (Fred to say if billing should be closed
  to them: `NEVER_AUTO_GET` in `lib/caseySensitivity.js`).
- **A Clio payment is one row per allocation** (`payment:<payment>:<allocation>`,
  `attributes.clio_payment_id`). A count of payments from mirrored rows counts
  allocations; a screen that lists payments groups by that attribute if staff
  expect Clio's count.
- **Whether a void timestamp is always in the office's offset** was seen in the
  firm's data, not found in Clio's documentation; a UTC stamp would date a
  reversal a day late for an evening void.

## From the message drafts arc — D2 the view and Send (2026-12-30) — deferred

`ref/MCP_OAUTH_DESIGN.md` §15.3 is the list; the reasons and the shapes:

- **The mark of a started send is never released, and the tick is the
  person's word.** `mcp_drafts.send_starts` counts every started send and
  is never lowered; each page knows only the count of its own latest start.
  Of two windows that press Send at the same moment — with the same words
  or different ones — the one given the lower count sends and the other is
  stopped and warned; a window that another window's later start overtook
  is warned on its next press. Until that window reads the draft again (a
  press, or its Discard) it still shows the plain Discard question, "It
  will not be sent, …"; what it says AFTER the discard is right, because
  the discard's answer carries the count. What remains: (1) the warning is lifted by
  the person's own tick, which YisraCase cannot check, so a person who ticks
  it in the second window while the first window's message is still on its
  way sends twice; a check against `email_log` / `phone_event_log` before a
  ticked send would narrow that. (2) The warning shows, and the tick is
  asked, in cases where nothing can have gone out, because the count says
  only that a send was STARTED: after the "firm is closed" question or the
  opted-out question was answered No; after the superuser's password step
  was cancelled; after any refusal by the send route (a 4xx); and after a
  mark that was written but whose answer was lost, where the send route was
  never called at all. The page that made such a start knows it sent
  nothing and may send again without the tick (but for the lost answer,
  where it cannot know its own count); every OTHER window and every reload
  sees a start it does not account for and asks. In each of those cases the
  tick is simply true. Recording the outcome of a start on the row (a
  refusal releases it) would end that, at the price of a second writer and
  of trusting the page's report of its own send. (3) A page that made the
  latest start and then got no answer keeps its own warning for as long as
  it is open; the count adds nothing there. (4) The count stops at 200:
  after that the draft can only be discarded and asked for again.
- **`POST /api/mcp-drafts/:id/sent` trusts its caller**: it records that the
  owner's own send succeeded and cannot check it. Only the owner's own draft
  can be marked, and nothing leaves. A check against `email_log` /
  `phone_event_log` by the reference is the fix if the record is ever relied
  on.
- **A status tool** for the connection (what became of a draft; withdraw
  one), **cleanup** of old drafts, **follow-up items** for one left unsent,
  **attachments**, drafts filed by an **AI user's connection**, and
  **saving the person's changes** to the draft.
- **The contact shown for a recipient is the active holder only.** An ended
  address or number reads "not a contact in YisraCase".

## From your AI — what slices A and B left (2026-12-30) — deferred

`ref/MCP_OAUTH_DESIGN.md` §16. Slice A built the table `mcp_item_notices`
and the four `/api/ai-inbox` routes; slice B the list and the one-time
notice in the shell (`public/js/ycAiInbox.js`, §16.2).

- **`scripts/mcpOauthP1a1Migrate.js` does not read an index's prefix
  length.** Its shape check (grep `SELECT INDEX_NAME`) compares index names,
  columns and uniqueness and never `SUB_PART`, so an index someone rebuilt
  by hand on a column prefix would read "as expected". The script's own
  indexes have no prefix and are applied and verified on every tenant; it
  matters only on a re-run against a hand-altered table. The read to copy is
  in `scripts/taskOriginColumns.js`.
- **Open is a page load in a new tab.** Neither view takes an id from a
  caller (`public/js/ycSnippetView.js` and `public/js/ycDraftView.js`, rule
  1 of each: one way in, the page's own address), so the list links to
  `/?snippet=` / `/?draft=`. Opening an item inside the same page would be a
  change to that rule in both views: a ruling, not a list feature.
- **Whether the header's Log Out should reload the page** is a separate
  question. Today it does not, and the list's poll is stopped by `logout()`.
- **A person the owner named can flag a snippet and cannot discard it**, so
  a flagged item stays in their list, marked as flagged and with no Flag
  button. Letting a named person hide an item for themselves alone would be
  a column on `mcp_item_notices`, not a withdraw.
- **A flag whose alert was not stored can be retried only on the row it was
  made on.** The list answer carries `flagged`, not whether the alert is
  recorded, so after Refresh or a reload a flagged row has no Flag button,
  and an item the flag discarded is not in the list at all. Showing "IT was
  not told" later needs `alerted` in the list answer (a route change), or
  the sweep in the last bullet below.
- **Every open tab polls for itself.** Two tabs of one person each show the
  notice for the same item until the person acts on one of them (Open, the
  x, or the list), because showing a notice records nothing.
- **An answer that arrives while the tab is hidden delays the next ask.**
  The notice's check keeps the time it asked, so a person who comes back a
  minute later sees no notice until the ten-minute tick. Clearing that time
  in the hidden-tab branch of `check()` would ask again on return.
- **No count badge** on the launcher item: an unplaced item has no element
  to carry one.
- **A replaced version of a snippet that was not withdrawn still lists.**
  Whether the list should show only the newest version of a chain needs a
  ruling; the list shows what the route answers.
- **`count` in `new` stops at 20** and the two limits (120 calls a minute,
  20 flags an hour, per person) are in memory, per instance.
- **No cleanup** of notice rows for items long discarded or sent.
- **A draft that was already sent has no flag path.** Only a waiting item
  can be flagged, so a person who finds that a draft they sent was wrong or
  not asked for cannot report it here. Whether a sent draft should be
  flaggable (no discard, alert only) needs a ruling.
- **A flag alert that was not stored is raised again only when the person
  flags again.** No job sweeps `mcp_item_notices` for a flagged row with
  `alerted_at` NULL (§16.1). A sweep that raises the alert of each such row
  whose key is not in `system_alerts`, and records the ones that are, would
  close it.
