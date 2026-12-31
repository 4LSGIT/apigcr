# Tenancy runbook — creating a tenant

How a new firm's database comes to exist and is turned on, step by step: who
does each step today, the exact command, and what would do it without a
person. The code is `services/platform/provisionTenant.js` (the steps),
`services/platform/schemaTemplate.js` (the schema a new tenant gets) and
`scripts/tenants.js` (the command line over both). Contracts and invariants:
`ref/AI_CONTEXT.md` §40. Host names in the examples are placeholders
(`*.example.test`); the platform's app zone and every account name are
deliberately in no committed file.

**"The wired tenant" in this runbook is the environment-wired tenant** — the
firm whose database, accounts and bucket are the service's own environment
(`lib/tenant.js` `implicit()`). Its id is the service's env
`IMPLICIT_TENANT_ID` (1 where that is unset): **3 in production**, where id 1
is the platform's own tenant (`platform()`, slug `platform`), an ordinary
registry tenant with one duty of its own so far, the Tenants page ("Seeing
tenants in the app"). The commands print the id they judge by. How the ids
came to be so: "Renumbering a tenant / the platform tenant" below.

## What must be true before the first tenant is created

1. **The no-ambient list is empty** (AI_CONTEXT §40, "THE COUNT THAT ENDS THE
   ONE-TENANT ANSWER"). Inserting a second `tenants` row — in any status,
   `provisioning` included — ends the wired tenant's one-tenant allowance on every
   running instance within a minute. `provision` refuses to insert that row
   unless it is given `--i-know-second-row`, and prints why. The flag is
   needed once, for the second row only.
2. **The registry exists**: `node scripts/ycMasterCreate.js` answers GO,
   nothing to do.
3. **The ledger table exists**: `node scripts/ycMasterProvisioningLedger.js`
   (CHECK), then `--apply`. DDL of record:
   `ref/migrations/2026-12-24_yc_master_provisioning_ledger.sql`.
   **And `tenants` has its `doc_bucket` column** — only to give a tenant a
   document bucket (P8); everything else works without it. A registry made
   before the column: `node scripts/ycMasterDocBucket.js` (CHECK), then
   `--apply` — one statement, the column with its unique key and its CHECK.
   The CHECK run says so when the column is already there. DDL of record:
   `ref/migrations/2026-12-28_yc_master_doc_bucket.sql`. The service runs
   with or without the column (it asks before it reads it) and raises one
   warning, `tenant_registry_no_doc_bucket_column`, while it is absent.
   **And its `uploads_bucket` and `archive_bucket` columns** — only to give a
   tenant an uploads bucket or a comms-archive bucket (P8). They are added
   after `doc_bucket`, by their own script: `node
   scripts/ycMasterStorageBuckets.js` (CHECK), then `--apply` — one
   statement: both columns, their unique keys, their CHECKs and the CHECK
   that one row's three bucket names differ. On a registry still without
   `doc_bucket` it is a NO-GO naming `scripts/ycMasterDocBucket.js`. DDL of
   record: `ref/migrations/2026-12-30_yc_master_storage_buckets.sql`. The
   service runs with or without the two columns (a second question, asked
   before it reads them) and raises one warning,
   `tenant_registry_no_bucket_column`, while they are absent.
   **And the migration ledger exists** — only to RECORD what `migrate` runs
   ("A migration on every tenant", below); `migrate` works without it and
   says that nothing is recorded. A registry made before the table:
   `node scripts/ycMasterMigrationsLedger.js` (CHECK), then `--apply` — one
   `CREATE TABLE`, verified, nothing to do when run again. A registry made
   today has it from `scripts/ycMasterCreate.js`, whose CHECK names this
   script while the table is missing. DDL of record:
   `ref/migrations/2026-12-29_yc_master_tenant_migrations.sql`. The service
   reads nothing of this table.
4. **The service can open a tenant's pool from stored credentials** (the pool
   factory and `lib/masterCredentials.js`). Without it `store-credentials`
   answers NO-GO and an activated tenant has no database handle.
5. **The server's named time zones are loaded.** The first step asks the
   server itself whether it can convert to the tenant's zone and refuses
   when it cannot, before anything is written; the seed and `verify` steps
   ask again.
6. **The server answers `SELECT @@partial_revokes;` — with 0 or with 1;
   either works, and the code asks.** The setting decides how a server reads
   the schema name of a database-level `GRANT` (`` `db`.* ``). At 0, `_` and
   `%` in the name are wildcards — `` `a_b`.* `` also covers a schema `axb` —
   and the exact text escapes them (`` `a\_b`.* ``). At 1 (a managed MySQL
   keeps it there) the name is read as written: `` `a_b`.* `` is that schema
   alone, and the escaped text names no schema at all. Every command that
   prints such a `GRANT` (`provision`, `scripts/ycMasterCreate.js`) asks the
   server first, prints the text that is exact for THAT server, and says in a
   note which one it printed and why; a server that does not answer is a
   NO-GO with nothing printed. So: run the printed statements on the server
   that printed them, never text kept from another one. `SHOW GRANTS` gives a
   grant back as it was typed under either setting, so the wrong text cannot
   be seen in it — the proof is P6: `store-credentials` logs in as each
   account on the tenant's database, refuses a password that does not open
   it (the escaped text on a server at 1), and refuses an account whose
   database-level grant is a pattern on this server (the bare text on a
   server at 0). A NO-GO there means stop: revoke, and grant again from a
   fresh print — never edit a grant by hand.
7. **The whole run has been rehearsed on a clone of the production
   instance.** Its flags (sql_mode, the flags above, its version) differ from
   any scratch server; the schema load, the three accounts and the login
   proof are run there first, end to end, and the clone deleted.

## The connection

Every command below is run by a person, from a checkout of the deployed
commit, as an account that may create a database (root through the Auth
Proxy). The request-serving service holds no such account and never runs this
code. The connection comes from `admin_host`, `admin_port`, `admin_user`,
`admin_password` in the environment — exported in the shell session, not typed
on the command line — else the `.env` login. The first line each command
prints names the server it is talking to: read it. The `.env` login is the
app's account, which holds no right on the registry: MySQL shows it nothing
of a schema it has no right on, present or not, so every command answers it
`NO-GO — this account cannot see <registry>` and never "does not exist" or
"would create".

Every verb is CHECK (read-only) unless `--apply` is given, asks nothing, puts
a time limit on every statement, sets `lock_wait_timeout` low before it
writes, never alters or drops anything, and ends on one `GO — …` or
`NO-GO — …` line that names the next command. A run that stopped is run again
with the same arguments: it resumes at the first step that is not done. A
verb that writes holds a named lock on the registry while it does: a second
operator's `--apply` at the same moment is refused (NO-GO), not queued.

```
node scripts/tenants.js list
node scripts/tenants.js status <slug>
```

## The steps

P = a platform step, T = a step inside the tenant, X = outside both. "Today"
is who does it now.

### P1 — take the order

- **Today:** nobody; there is no purchase flow. A person collects the firm's
  name, a slug, the app host name, the firm's IANA time zone and the address
  alerts go to.
- **Automates it:** a purchase site calling a console API that calls
  `provisionTenant.provision()`.

### P2 — validate the request, reserve the slug

- **Today:** the person running P3; the code decides.
- **Command** (CHECK — prints the plan, changes nothing):
  ```
  PLATFORM_APP_ZONE=<the app zone> node scripts/tenants.js provision \
    --slug firm --db yc_firm --app-host firm.example.test \
    --timezone America/Chicago --alert-email office@example.test
  ```
  Further hosts: `--host <name>:<app|public|portal>`, repeated. A fixed id:
  `--id <n>` (otherwise the highest id + 1). The tenant's document bucket,
  when it is already made (P8): `--doc-bucket <name>`. For the registry's
  second row the CHECK prints a WARNING and still shows the whole plan.
- **What it checks:** the slug, database name and host names by the rules
  `lib/tenant.js` enforces at every registry load (its exported `rules` — the
  same objects, not a copy); a reserved slug, or one ending `-portal`
  (`<slug>-portal` on the platform's zone is a tenant's client portal); a
  server-owned schema name; a
  database name, id or host another tenant holds; a real IANA zone (there is
  no default zone) that the database server also knows; a host name the wired
  tenant's own `hosts` table holds, in any status, or that is the host of
  the wired tenant's `app_url` setting; a schema of that name that already exists. A host name is checked again at each write that gives it
  to the tenant or turns it live — a run that stops on
  `HOST_HELD_ELSEWHERE` names the host: free it, or ask for another, and
  run again. The wired tenant itself — its
  slug or its database — is refused: nothing here creates or changes it. A
  name that is not already in normal form is refused, never corrected.
- **Automates it:** already code; the console calls the same function.

### P3 — the registry row and the database

- **Today:** a person with root.
- **Command:** the P2 command with `--apply` (and `--i-know-second-row` for
  the registry's second row — the operator types it; no `Next:` line carries
  it). An apply first runs every step's check and writes NOTHING if any of
  them cannot work: the `tenants` row is not inserted ahead of a step that
  is known to fail. Steps `registry` (the `tenants` row,
  `provisioning`; its `tenant_hosts` rows, `pending` — the loader keeps and
  ignores both) and `database` (`CREATE DATABASE`, utf8mb4 /
  utf8mb4_general_ci). A schema of that name the ledger did not start is a
  NO-GO, never adopted.
- **Automates it:** a provisioner job under its own identity — the same code.

### P4 — load the schema

- **Today:** the same `--apply` run, step `schema`.
- **What it does:** runs the statements of `ref/database.sql` as
  `schemaTemplate.buildTemplate()` cuts them — without the `test` table,
  without the wired tenant's custom-field columns (the generated `cf_` columns of
  `cases` and `contacts` and their indexes: a new firm's own fields make its
  own), and with the contacts trigger reading the zone from the tenant's own
  `firm_timezone` setting and logging as user 0. The count of statements done
  and the template's hash go to the ledger after each statement; a run that
  stopped resumes at that statement. If `ref/database.sql` changed in between,
  the run is a NO-GO: drop the half-built schema by hand, delete its
  `database` and `schema` ledger rows, run again.
- **The version recorded** is the template's hash (ledger, step `schema`,
  `detail.hash`). A migration applied after a tenant was created reaches that
  tenant through `node scripts/tenants.js migrate <script>`, which runs it on
  every live tenant's schema ("A migration on every tenant", below). A tenant
  that sat in `provisioning` while a migration ran was not walked, and
  neither is one activated while a run is under way (the run reads the
  registry once, at its start): after it is activated,
  `node scripts/tenants.js migrations` names what it is behind on.
- **Automates it:** a deploy step that runs `migrate` itself, and versioned
  migrations as the only path (`ref/plans.md`, Tenancy plan, item 7).

### P7 — seed the rows a tenant starts with

(Ahead of P5 because it is part of the same `--apply` run.)

- **Today:** the same run, step `seed`; then step `verify`.
- **What it writes:** `app_settings` — `app_url` (the first app host), a
  freshly generated `internal_api_key` and an empty `internal_api_key_prev`,
  `storage_provider` (the code default), `firm_timezone`, the alert settings
  (`alert_recipients` from `--alert-email`, the rest blank or the code
  defaults), `operator_access` = `1`; `users` — row 0, the Automations user
  (`user_type` 0, as the wired tenant's is: 1 is a person), and row 1, the operator
  superuser (`user_type` 1), DISABLED and without a password, each
  with its `user_secrets` row (no hash, no reset link; a run again leaves a
  row that is there alone, so a password given since is kept); the
  tenant's own `hosts` table — one row per host of the request, `active`,
  the first public one the primary (the app reads a tenant's hosts from its
  own table: with no active row there every request for the tenant is
  answered 503). Every
  value is typed in the code, taken from the request or generated; none is
  read from another tenant's database.
- **The starter rows**, written once, by the run that inserts both seed
  users (the first seed of the database), and never again
  (`services/platform/tenantStarter.js`): the settings `firm_closed_days` =
  `[]` (open every day — without the row nothing can be scheduled) and
  `storage_folders` (the platform's folder tree); one intake pipeline with
  the stages New, In progress, Closed; one appointment type, Meeting, 30
  minutes. They are the tenant's to change or delete: `verify` asks for none
  of them, and a later run of the stage puts none back. A tenant built
  before this existed is given them by a migration run (the wired tenant is
  walked first and is given nothing; a setting the tenant has and a table it
  has filled are left as they are):
  ```
  node scripts/tenants.js migrate scripts/tenantStarterSeed.js            # CHECK
  node scripts/tenants.js migrate scripts/tenantStarterSeed.js --apply
  ```
  Only through `tenants.js migrate`, never the script by hand. It stops
  with a NO-GO, before reading anything of the schema, when this shell's
  `IMPLICIT_TENANT_ID` does not agree with the registry about which tenant
  is the wired one (it checks by the wired tenant's slug).
  Not seeded: case types, pipelines for matters, contact roles and
  relations, reminder sequences — T2 onwards, by the firm's admin.
- **The operator's password:** none is seeded. The operator row cannot log
  in until `operator-login` (P11) gives it one and enables it. What replaces
  that is the console's "enter as operator".
- **A tenant seeded before the Automations row was given `user_type` 0**
  holds 1 there. Nothing here rewrites it and no verb refuses on it:
  `status`, `provision` and `activate` print one `note:` line (`users row 0
  (automations) has user_type 1; the seed gives 0 …`). The row is corrected
  by hand, as root, once:
  ```
  UPDATE `<schema>`.`users` SET `user_type` = 0 WHERE `user` = 0 AND `username` = 'automations' AND `user_type` = 1;
  ```
  (`users` has no trigger; one row changes, or none when it is already 0.)
- **Automates it:** already code.

### P5 — the three MySQL accounts

- **Today:** a person with root. `provision` PRINTS the `CREATE USER` and
  `GRANT` statements when the six steps are done (run it again without
  `--apply` to print them again); nothing in this code writes MySQL's grant
  tables.
- **What is printed:** three accounts named `<prefix><id>_<role>`
  (`TENANT_ACCOUNT_PREFIX`, default `yc_t`; host `TENANT_ACCOUNT_HOST`,
  default `%`): `app` — all privileges on the tenant's schema only, WITH
  GRANT OPTION (below), the schema's name written as this server reads one
  in a database-level `GRANT` (prerequisite 6; the first note under the
  statements says which way); `ro` — SELECT on each table and view BY NAME, one
  `GRANT` a table, whole, and nothing on the schema: the list is
  `lib/roGrants.js`'s (`classify`), built from the schema as it is — every
  table and view except the ones it withholds (`user_secrets`,
  `mcp_tokens`, `mcp_auth_requests`, `email_ingest_sources`,
  `app_settings_versions`, and anything that looks like a copy or a view of
  one; `app_settings` is granted — `GET /api/readonly/settings` reads it on
  that account and blanks the secret rows itself). A note under the
  statements names what is not granted. Before the schema step is done there
  is nothing to classify: the print says the `ro` account has NO grant yet
  (or names the tables still missing) — print again once the six steps are
  done, and create the accounts from THAT text; `report` — the per-column
  grants of the report manifest,
  built from the tenant's schema. Each password is a new one the person
  generates — letters and digits only, 24 or more (no quote, backslash or
  space to mistype or to break the statement); the printed text holds a
  placeholder.
- **Where to run them:** in the `mysql` command-line client, as root through
  the Auth Proxy — NEVER the app's SU database console, which records every
  statement it runs, passwords included. Start the client with its history
  off (`MYSQL_HISTFILE=/dev/null`).
- **The state this leaves is the one `scripts/roGrantsProvision.js --apply`
  leaves the wired tenant's database in** — the read-only account holds SELECT table
  by table and nothing else; the app account holds its rights on the schema
  with GRANT OPTION — so the service's own upkeep (`lib/roGrants.js`
  `reconcile`: at every boot and before a read-only query, per tenant, on
  the production service only) finds nothing to do. That script handles ONE
  database, named by its environment; for a tenant it is run with the
  tenant's names in front of it (as root through the Auth Proxy). The two
  passwords are exported in the shell session first, as in "The connection"
  — `password_ro` (the tenant's read-only account's) and `admin_password`
  (root's) — never typed on the command line; a value already in the
  environment wins over `.env`. This script takes the port from env `port`
  (it does not read `admin_port`; the host is `admin_host`, else `host`) and
  refuses to start without `admin_user` and a non-empty `admin_password`:
  ```
  database=<schema> user_ro=<prefix><id>_ro APP_DB_USER=<prefix><id>_app admin_user=root \
    node scripts/roGrantsProvision.js            # CHECK
  ```
  It asks the server how it reads a schema name (prerequisite 6) and says
  what each database-wide grant reaches: an app account whose grant was
  typed in the form this server does not read, or reads as a pattern, is a
  NO-GO that names the form root should grant in. P6 proves the same from
  the other side, by logging in.
  After the accounts are created its CHECK ends `GO — … the grants are in
  place`; with `--apply` it also proves, signed in as the read-only
  account, that every withheld table is refused. It is not needed to create
  a tenant; it is the check that the accounts were created from the printed
  text, and the repair below.
- **WITH GRANT OPTION on the app account — what it can now do.** MySQL
  cannot limit the option to SELECT: the tenant's app account can grant, and
  revoke, ANY right it holds on ITS OWN schema to any account that exists on
  the server (another tenant's account included — that hands the tenant's
  own data out, never another tenant's in. A grant on this schema handed to
  ANOTHER tenant's read-only account is, for that tenant, a grant on
  another database: its service raises `ro_grants_imposed` and its upkeep
  goes on; root revokes the line. The one case that stops that tenant's
  upkeep, `RO_GRANTS_OVER`, is a grant on the whole of a schema whose name,
  read as a pattern, covers that tenant's schema name), and can revoke its
  own rights (a
  mistyped REVOKE in the SU database console locks the tenant's service out;
  root grants them again from the printed text). It holds no right on any
  other schema, so the option reaches no other tenant's schema and not the
  registry, and it cannot create accounts. The only app code that issues a
  GRANT is `lib/roGrants.js`: SELECT on one table to the read-only account.
- **After a table is added to a tenant's schema** nobody runs anything: the
  service grants it to that tenant's read-only account itself, signed in as
  the tenant's app account, at the next boot or the next read-only query (at
  most a minute apart). If the app account has lost its GRANT OPTION the
  table stays unreadable and the service says so (a failed boot step at
  boot, alert `ro_grants_failed` on the request path): run
  the script above for that tenant with `--apply`.
- **A table that looks like a withheld one** (a column named as a secret
  column is, a name starting `app_settings_`, a view of one) is NOT granted,
  with one `ro_grants_withheld` alert naming it: drop it, or have its column
  added to `lib/roGrants.js` `KNOWN_COLUMNS`.
- **After a table BECOMES withheld** (its name joins `lib/sqlGuard.js`
  `SECRET_TABLES`, or a look-alike was granted by hand) every tenant whose
  read-only account already holds it is over-granted: the service reports
  `RO_GRANTS_OVER` for that tenant (a failed boot step at boot, alert
  `ro_grants_over` on the request path) and grants that
  tenant NOTHING new until root puts it right — it never revokes by itself.
  Per tenant: the script above with `--apply`, which takes the grant back,
  grants what was held up meanwhile, closes the account's open connections
  and proves the end state. Never give a read-only account a grant on the
  whole schema: it covers `user_secrets`, nothing takes one table back out
  of it, and it is the same `RO_GRANTS_OVER`.
- **After a change to the report manifest** the report account of EVERY
  tenant is re-granted, one tenant at a time:
  `REPORT_DB_USER=<prefix><id>_report node scripts/reportGrantUserProvision.js --database <schema>`
  (CHECK), then `--apply --rotate` with `REPORT_DB_PASSWORD` in the
  environment. `--rotate` SETS the account's password to that value: give
  it a new password for THAT tenant's report account (never the wired tenant's),
  and afterwards run `store-credentials <slug> --apply` again with all three
  passwords, or the service keeps a password that no longer opens the
  account. `REPORT_DB_USER` and `--database` must name the same tenant: an
  existing account that holds a grant on any other schema is a NO-GO with
  nothing written (the script revokes every grant an account has before it
  grants, so the wrong pair would strip another tenant's report access).
  The wired tenant's invocation, without `--database`, is as before — and on
  the wired tenant's schema (env `database`) the script refuses every account but
  env `user_report`, the one the wired tenant's report pool logs in as, so a
  tenant's run with `--database` forgotten grants nothing.
- **Automates it:** the provisioner job, generating the passwords itself.

### P6 — store the credentials

- **Today:** the same person, right after P5.
- **Command:**
  ```
  node scripts/tenants.js store-credentials <slug> --stdin            # CHECK
  node scripts/tenants.js store-credentials <slug> --stdin --apply
  ```
  with three lines on standard input — the app, ro and report passwords, in
  that order — or `TENANT_APP_PASSWORD`, `TENANT_RO_PASSWORD`,
  `TENANT_REPORT_PASSWORD` in the environment. A password is never an
  argument and never printed. `MASTER_CREDENTIALS_KEY` is the value the
  service holds. Account names other than the printed ones:
  `TENANT_APP_USER`, `TENANT_RO_USER`, `TENANT_REPORT_USER`.
- **What it does:** first PROVES each account: it connects as that account,
  with the password given, to the tenant's database on the same server and
  port as the admin connection, reads one row and closes. One that does not
  log in is a NO-GO and nothing is stored. The CHECK stops there and says
  which credentials an apply would store or REPLACE and what status the
  tenant is in. `--apply` then encrypts each password bound to its row
  (tenant id, role, account name), upserts `tenant_credentials`, reads the
  rows back and decrypts them inside the same transaction (a mismatch rolls
  all three back), and records ledger step `credentials`.
- **On an active tenant** it replaces the stored credentials. The service
  takes the rows at its next registry load (within a minute) and retires
  that tenant's open pools then — also when the SAME password is stored
  again, because every store writes a new ciphertext. A retired pool
  finishes its work and the next ask opens a new one.
- **Automates it:** the provisioner job.

### P6b — the key is the service's key (OWED: no command proves it)

- **Why:** `store-credentials` encrypts with the `MASTER_CREDENTIALS_KEY` of
  the shell it runs in, and its read-back decrypts with that same key. It
  cannot tell that key from the one the service holds. Rows stored under
  another well-formed key look stored and are useless to the service.
- **What proves it today:** nothing before P11. The registry loader hands
  the service no credentials for a tenant that is still `provisioning`, and
  nothing decrypts a row until a pool is opened for a live tenant
  (`lib/tenantDb.js`). A wrong key shows only AFTER `activate`, at that
  tenant's first request or tick: the platform alert
  `tenant_db_bad_credentials` (one per role, code
  `MASTER_CREDENTIALS_DECRYPT_FAILED`) and no database for the tenant.
- **Until a probe exists:** take the key from the same secret version the
  service mounts, in the same shell session as P6, never from a note. After
  P11, wait one registry refresh (a minute), open the tenant's app host, and
  confirm no `tenant_db_bad_credentials` alert for its id. If there is one:
  `suspend`, run P6 again with the right key, `activate`.
- **Automates it:** a check that asks the running service to decrypt one
  stored row before activation (`ref/plans.md`).

### P8 — storage

- **Today:** a person with gcloud makes the tenant's own bucket — one bucket
  per tenant (`scripts/storageSeam/d5_bucket.sh`, run in Cloud Shell) — and a
  person with root writes its NAME on the tenant's registry row. The seed
  writes only `storage_provider`.
- **Command** — at P2/P3 with `--doc-bucket <name>` on `provision`, or at
  any time after:
  ```
  node scripts/tenants.js set-doc-bucket <slug> --doc-bucket <name>           # CHECK
  node scripts/tenants.js set-doc-bucket <slug> --doc-bucket <name> --apply
  ```
  The name is `tenants.doc_bucket` on the registry: the platform's bucket
  prefix, lower-case letters, digits and hyphens, 63 characters at most (the
  shape `services/gcsDocumentProvider.js` exports; the table's CHECK holds
  it too), and no two tenants hold one name (a unique key). It is on the
  registry and not in the tenant's settings because a firm's superuser can
  write its own settings. Refused: the wired tenant (its bucket is the service's
  `DOC_BUCKET`, `ref/INFRA_GCP.md`), a name another tenant holds, a name of
  another shape, a name for an abandoned tenant (`--clear` works on one, so
  its name can be released), a registry without the column, and one
  name swapped for another in one step — the documents stay where they are,
  so take the name away first: `set-doc-bucket <slug> --clear [--apply]`.
  Clearing is never implied; the bucket and what it holds are not touched by
  either. The same name again is nothing to do. Ledger record `doc_bucket`;
  `status <slug>` shows the bucket. Every instance reads the row at its next
  registry load, within about a minute.
- **GATE — the wired tenant's buckets are reserved first.** The wired
  tenant's three bucket names are not on the registry: they are the
  service's env `DOC_BUCKET`, `GCS_BUCKET` and `COMMS_ARCHIVE_BUCKET`. The
  service keeps a row from naming one of them, in any of the three columns
  (`<column>_is_implicit`), only where the SERVICE's environment has that
  name — the reservation is the env text as typed, and its lower-case
  form, so a name typed in another case still reserves the real bucket.
  Were one unset, `set-uploads-bucket <another tenant> --uploads-bucket
  <the wired tenant's bucket>` would pass every check of the service. So
  ALL THREE stay set on the service, each to the wired tenant's bucket of
  that kind, as they are in production (`ref/INFRA_GCP.md`), before any
  registry row is given a name of that kind: `DOC_BUCKET` was set before
  any row was given a document bucket and before the storage provider
  began to ask `tenantDb.docBucketFor`; the other two have been set since
  before the columns existed. The command itself compares with its own
  shell's environment: `set-doc-bucket`, `provision --doc-bucket`,
  `set-uploads-bucket` and `set-archive-bucket` each refuse a name equal
  to any of the three env names their shell holds, and print one `!` line
  naming each of the three that shell lacks whenever a name is given —
  the shell's environment is not the service's, so the person running the
  command confirms by hand that the name is none of the wired tenant's;
  the line is a reminder, and its absence proves nothing.
- **What reads it:** the storage code asks `tenantDb.docBucketFor(db, what)`
  (AI_CONTEXT §40). Its one caller is the Google document provider
  (`services/gcsDocumentProvider.js`), which reads no setting for it —
  `storage_gcs_bucket` is gone — and refuses a tenant with no bucket
  (`STORAGE_GCS_BUCKET_UNSET`). The provider is not registered, so no firm
  runs on it (`ref/DOCUMENTS_V3_DESIGN.md`, D5).
- **The uploads bucket and the comms-archive bucket** are named on the
  registry the same way (`tenants.uploads_bucket`, `tenants.archive_bucket`),
  each by its own verb, at any time after the tenant exists (`provision`
  takes neither):
  ```
  node scripts/tenants.js set-uploads-bucket <slug> --uploads-bucket <name> [--apply]
  node scripts/tenants.js set-archive-bucket <slug> --archive-bucket <name> [--apply]
  node scripts/tenants.js set-uploads-bucket <slug> --clear [--apply]       # and set-archive-bucket
  ```
  The name is any bucket name Google Cloud Storage accepts (`lib/tenant.js`
  `BUCKET_NAME_RE`; the table's CHECK is the same rule), not the document
  bucket's prefix: an uploads bucket may be named as a host is. Whether the
  bucket exists is not asked — it is made first, by hand. **One bucket has
  one holder and one kind**, across all three columns: a name any row holds
  in any of them is refused, by these two verbs and by `set-doc-bucket`; a
  unique key holds each column and a CHECK holds one row, and the case no
  key can hold — two rows, two columns — is asked again under the lock
  (`NAME_TAKEN`) and refused by the service at every registry load, where
  NEITHER holder gets the bucket (error alert `tenant_registry_bad_bucket`,
  one per tenant, column and rule). Otherwise as `set-doc-bucket`: never the
  wired tenant, never a swap in one step, `--clear` never implied, ledger
  records `uploads_bucket` / `archive_bucket`, `status <slug>` shows both.
  The wired tenant's two are the service's env `GCS_BUCKET` and
  `COMMS_ARCHIVE_BUCKET` (`ref/INFRA_GCP.md`), and its row's columns are
  not read; a row naming a bucket the service's environment names for ANY
  of the three kinds does not get it (the GATE above: the verbs compare
  with their own shell's three env names). The two columns arrive
  together (`scripts/ycMasterStorageBuckets.js`): on a registry holding
  one of them without the other, neither verb writes — a NO-GO naming
  that script. A set that fails records its code on the ledger and no
  bucket name.
  **These two names are the only ones read**: uploads
  (`storageService`, `api.assets`, `api.videos`) ask
  `tenantDb.uploadsBucketFor` and the comms archive
  (`commsArchiveService`) asks `archiveBucketFor`, each before its first
  await. The settings `gcs_bucket` and `comms_archive_bucket` are retired:
  a stored row has no effect. A tenant with no name set has no uploads
  and no archive (`ref/plans.md`, "the uploads and archive buckets").
- **Automates it:** the provisioner job.

### P9 — the host

- **Two writes, not one transaction.** The registry's `tenant_hosts` rows
  are written by step `registry` and the tenant's own `hosts` rows by step
  `seed` — on the one connection, in separate transactions, with the schema
  load between them. A run that stops between the two leaves the registry
  rows `pending` and the tenant's own table without them: nothing is
  served (no registry row is `active`, and `activate` refuses a tenant
  whose own table holds no active row). Running `provision … --apply`
  again writes the missing rows; the same holds for a host added later to
  a tenant that exists.
- **Today:** the registry's `tenant_hosts` rows exist from P3, `pending`,
  and the tenant's own `hosts` rows from P7, `active`. The registry decides
  which tenant a host belongs to, so nothing is served on a host until P11
  turns its registry row `active`. Whether DNS
  needs a step per tenant depends on a wildcard record on the app zone
  (`ref/FRONT_DOOR_RUNBOOK.md`).
- **Automates it:** with a wildcard, nothing is left: the registry row is the
  gate.

### P10 — verify

- **Today:** step `verify` of the `--apply` run checks from inside: the
  object counts against the template, no `test` table, every seeded row, at
  least one active row in the tenant's own `hosts` table, the earlier steps'
  ledger rows, and that the server converts to the tenant's
  zone. `activate` checks the same again. Checks from OUTSIDE — the host
  answers, health per tenant, a tick visited it, a doorbell was delivered, a
  test alert landed in its own alerts — are done by a person after P11; no
  code does them.
- **The host, from outside (after P11):** `node scripts/frontDoor.js prove
  --host <the tenant's app host> --tenant <slug>`, run with the TENANT's
  schema in the environment (`database=<schema>`; a variable already set
  wins over `.env`) and `YC_SESSION_KEY` a session key minted in that
  tenant. The account is `admin_user` when it is set in the shell (as for
  `scripts/tenants.js`), else `user`; its password is exported from a
  prompt (`read -s`), never typed on the command line. With `.env`'s own
  database the stage stops at "not an active row of the hosts table". Run
  this way it proves the mode, the secret, the host, the tenant entered,
  `host_kind`, the stripped secret header, `x-original-host`, uploads and
  the cache status; every comparison with the "direct path" is the Worker
  compared with itself (the direct path is the tenant's own app host), and
  the key is sent with no keyless Cloudflare check first. The command block
  and the full list are in `ref/FRONT_DOOR_RUNBOOK.md` step 8.
- **Automates it:** verify steps that call the running service.

### P11 — activate, invite the first admin

- **Today:** a person with root.
- **Command:**
  ```
  node scripts/tenants.js activate <slug>           # CHECK
  node scripts/tenants.js activate <slug> --apply
  ```
  Refuses unless every ledger step and `credentials` are done, all three
  credential rows exist and the database still verifies. The FIRST
  activation also requires the schema to hold exactly the objects the schema
  step built; a later one (from `suspended`, or for a host added to an
  active tenant) does not — a tenant that has been in use has had
  migrations. Sets the tenant `active` and its `pending` hosts `active`;
  every instance picks it up within a minute.
- **The operator signs in:** a person with root, once the tenant is active
  (or suspended). The new password is ONE line on stdin — 16 characters at
  least, 72 bytes at most (bcrypt reads no further), no white space at
  either end, never an argument:
  ```
  node scripts/tenants.js operator-login <slug> --stdin           # CHECK
  node scripts/tenants.js operator-login <slug> --stdin --apply
  ```
  Sets the seeded operator's password (users row 1, `operator`, role `su`;
  a password it has is replaced) and, when it is `disabled`, enables it, in
  one transaction; then reads back as the sign-in route does and compares
  the hash. Ledger step `operator_login`. Refuses the wired tenant, a tenant still
  `provisioning`, a users row 1 that is not the seeded operator or has an
  address in `email` or `recovery_email`, an operator holding a live
  AI-app connection or having approved a live one that acts as an AI user
  (end it in the app first — a password change there ends both kinds; so
  does a superuser of the tenant who disables the operator on the Users
  page, which needs no operator sign-in), and a
  tenant whose `mcp_grants` table has no `approved_by` column yet (run
  `scripts/aiUserB1Migrate.js` on it first: without the column it is not
  known what the operator approved). The operator then signs in
  on the tenant's app host. The verb cannot tell an operator never enabled
  from one a tenant's admin disabled — the two states are the same row; the
  CHECK line shows the enable. It writes the registry's ledger only, not
  the tenant's `admin_audit_log`; `status <slug>` shows the ledger row.
- **The first admin:** inviting a tenant's own first admin is not built.
- **Automates it:** the console; the invitation needs a platform sender
  (open).

### T1–T9 — inside the tenant

| # | Step | Today | Automates it |
|---|---|---|---|
| T1 | First admin sets a password, confirms the firm profile and time zone | a person with root creates the first user by hand | a set-up wizard |
| T2 | Users and roles | in the app, by the firm's admin | the wizard |
| T3 | Email: sending identity and the firm's DNS records, verified | a person, per domain | a wizard with a verify loop; the firm edits its own DNS |
| T4 | Mailboxes and ingest | a person | the wizard's OAuth connect |
| T5 | Phone / SMS provider | a person | the wizard's OAuth connect |
| T6 | Calendar | a person | the wizard's OAuth connect |
| T7 | Document storage: the firm's own or the platform's (P8) | a person | the wizard |
| T8 | The firm's own domain for the app or its public pages (optional) | the hosts script; a further `tenant_hosts` row is added by running that tenant's `provision` command again with one more `--host` and `--apply` (the row is `pending`), then `activate <slug> --apply` (it turns `active`). Never the wired tenant: its hosts are its own `hosts` table | the wizard |
| T9 | Data import (optional) | nobody | later |

### X1 — billing and suspension

- **Today:** no billing. Suspension exists:
  ```
  node scripts/tenants.js suspend <slug>            # CHECK
  node scripts/tenants.js suspend <slug> --apply
  ```
  A suspended tenant stays live and its scheduled jobs do not run;
  `activate <slug> --apply` turns it back. The wired tenant cannot be suspended.
- **Automates it:** a billing arc calling `suspend()`.

## Alert mail on the platform tenant

What a tenant other than the wired one needs before `lib/alerting.js` can
mail an alert from its own database, how the platform tenant is given it,
and — last, "Moving the operator's alerts" — the switch that makes the
platform tenant's database the operator's alert sink (R2,
`ref/plans.md`, "Platform tenant: the duties").

**What must exist, in the tenant's own schema.** The environment answers for
the wired tenant only (`lib/firmConfig.js` `valueFor`), so every line is a row.

| # | What | Where it lives | Who writes it | When it is missing |
|---|---|---|---|---|
| 1 | The sweep's job | one `scheduled_jobs` row, `recurring`, internal function `run_error_sweep`, `*/15 * * * *` | `scripts/tenantAlertSweepSeed.js`. Provisioning writes no scheduled job | Failures are never scanned, no digest is built, `alert_last_sweep_at` is never written — and with no heartbeat at all the shell shows no stale banner either |
| 2 | Recipients | setting `alert_recipients` | `provision --alert-email`, or the operator | The alert is recorded, nobody is mailed, the digest counts as failed and the heartbeat stops |
| 3 | The sender's address | setting `alert_from_email`, else `email_automations` | the operator | The send throws; same as 2 |
| 4 | The sender | one `email_credentials` row under that address: provider `smtp`, host, port, user, display name, password stored encrypted, not a marketing sender | the operator, on the tenant's own page. The password is entered there and nowhere else | "No credentials found for sender"; same as 2 |
| 5 | The time zone | setting `firm_timezone` | provisioning (`--timezone`) | The digest is HELD (`digest_held_reason` `FIRM_TZ_UNSET`) and the platform is told |
| 6 | Closed days | setting `firm_closed_days` | provisioning (the starter rows, `[]`) | The digest is sent as on an open day |
| 7 | The app's address | setting `app_url` | provisioning (`--app-host`) | The mail's links and buttons point nowhere |
| 8 | An enabled superuser | `users` row | `operator-login` (P11) | The mail goes out without its Acknowledge / Resolve buttons |
| 9 | A text for a critical alert (optional) | setting `alert_critical_sms_to` and a phone line | the operator | A critical alert whose email fails has no second channel but the last-resort one |

Process-wide, not a row: env `CREDENTIALS_ENCRYPTION_KEY` (the password of 4
is stored and read with it).

**The steps.** The tenant is active and its operator can sign in (P11).

1. Sign in on the platform tenant's app host as `operator`.
2. Admin → Channels → Senders → **+ New sender**. Provider SMTP; the
   display name, the mailbox's address, the SMTP host, port and user as the
   mailbox's provider gives them, and the mailbox's password, typed by the
   person who holds it. Save (the page asks for the superuser password
   again).
3. On that sender, **Test**, to an address the operator reads. A 200 is the
   relay accepting the handoff; the proof is the mail arriving.
4. YisraCase Config → Firm → Notifications & routing: **Alert from email** =
   the sender's address, **Alert recipients** = who reads the alerts (comma
   separated). Both save although provisioning wrote them as fixed rows.
   The time zone is not on this page; it is what `provision --timezone` wrote.
5. A person with root, from a checkout of the landed commit:
   ```
   node scripts/tenants.js migrate scripts/tenantAlertSweepSeed.js --only platform           # CHECK
   node scripts/tenants.js migrate scripts/tenantAlertSweepSeed.js --only platform --apply
   ```
   One INSERT, nothing else: no setting, no recipient, no sender, no
   password. A tenant that has a sweep of its own is answered "nothing to
   do" and left exactly as it is, also when its row differs (each difference
   is said); a recurring row that names the sweep in a shape the script does
   not understand is a NO-GO. Without `--only` it walks every tenant, the
   wired one first — read its CHECK line before any `--apply`: for a tenant
   that has its sweep it says "nothing to do", never "1 row to write".
6. Wait for one run (15 minutes at most), then, read-only:
   ```
   node scripts/tenantAlertReadiness.js --database <the tenant's schema>
   ```
   It answers eight questions from the tenant's rows — the tables, the sweep
   is scheduled, the sweep is healthy (heartbeat within 45 minutes), the
   recipients, the sender is named, the sender can send, a send was accepted
   (the Test of step 3, or a digest), the time zone — and ends on one line:
   `GO — tenant N (slug) can deliver alert mail` or a NO-GO naming what
   fails. It prints no secret and no whole address (`a***@domain`), has no
   `--apply`, and is run by itself, not through `migrate`.

**Limits.** Readiness cannot know that mail arrived: a relay's "accepted" is a
handoff. It counts only a plain SMTP sender, since the alert path must not
depend on Connections. Seed the job once the tenant is active: the job pass
reschedules a recurring job from the time it was due, so a row that waited
days for its tenant is run once a minute until it has caught up (harmless for
the sweep, and true of every recurring job of a tenant that was suspended).
`routes/alert-test.js` is not a test of any of this (a legacy mock feed).

### Moving the operator's alerts to the platform tenant

The operator's alerts (a 5xx, a crash, a registry or tenant fault, a held
digest, schema drift) are written to ONE tenant's database and mailed by
that tenant's sweep. Which one is env `ALERT_SINK` on the service
(`lib/platformDb.js` `sinkOwner()`): exactly `platform` = the platform
tenant's; unset = the wired tenant's (the firm's), as it has always been.
The switch is SET on the production service (`platform`, since 2026-12-30).
It is one environment variable; there is no migration and nothing to deploy
with it. The steps below are the record of how it is set, and the way back.

**What changes when it is set.** The operator reads System Alerts on the
platform tenant's host, and the mail comes from the platform tenant's sender
to its `alert_recipients`. The firm becomes "another tenant": its own 5xx,
failed tick pass and failed boot step reach the operator as a coded row (ids
and codes), and the text of a 5xx or a tick failure is in the firm's own
System Alerts; the text of a failed boot step and of a process guard's fault
is in the process log alone. The firm's own failure digest (its workflows,
jobs, hooks) is unchanged and still goes to the firm's recipients.

**Before.**
1. The readiness gate says GO, today, for the platform tenant (step 6
   above): `node scripts/tenantAlertReadiness.js --database <the platform
   tenant's schema>`. A NO-GO is not flipped.
2. The schema drift watch's switch is a row of the sink and is not carried:
   if `schema_drift_watch` is `0` on the firm, set it on the platform tenant
   too, or the watch is on again there.
3. The last-resort webhook (`ALERT_LAST_RESORT_URL`) is set: after the flip
   the platform's slot is the platform tenant's undelivered critical.
4. `ALERT_SINK` is going to live in the service's configuration and nowhere
   in the repository. The private export (`svpcac.export.yaml`,
   `ref/INFRA_GCP.md`) and any JSON file kept for `--env-vars-file` do not
   hold it until it is added: after the flip, export again, and add
   `"ALERT_SINK": "platform"` to that JSON file. A service rebuilt from an
   export made before the flip, or updated with an `--env-vars-file` that
   lacks the name (that flag REPLACES every variable — the write-freeze
   steps use it), comes up with the switch unset: the sink is the firm's
   again, with no error and no alert, since unset is a valid setting. After
   any rebuild or `--env-vars-file` deploy, read the value back:
   `gcloud run services describe svpcac --region us-east1 --project lsg-api-425223 --format=export | grep -A1 ALERT_SINK`.

**The flip.** `gcloud run services update svpcac --region us-east1 --project lsg-api-425223
--update-env-vars ALERT_SINK=platform` (a new revision; the value is exact —
`Platform` or `1` does not move the sink, and the log says so once).

**What to watch, in this order.**
1. The log of the new revision. At each boot there is one warning line
   `[platformDb] env ALERT_SINK is "platform" and the platform tenant's
   store cannot be had (no_platform_tenant)`: the sink is asked for before
   the registry has loaded. It is followed by `the alert sink is the
   platform tenant's again` the next time THAT instance is asked for the
   sink: an alert it raises, or a sweep it happens to serve. So the second
   line is on at least one instance within 15 minutes (the one that served
   the sweep); an instance that served neither before it was scaled away
   shows the first line alone, and that is not a fault. When the second
   line is on NO instance after 15 minutes, do not wait for it; look at
   what the sink's owner alone writes:
   - on the platform tenant's schema, `SELECT `value` FROM app_settings
     WHERE `key` = 'schema_drift_watch_state'` — only the sink owner's
     sweep makes that row, so a row there with a `lease` or an `at` of
     today means the platform tenant's sweep ran as the owner (no row is
     made while `schema_drift_watch` is `0` there);
   - a first line whose reason is anything but `no_platform_tenant`, or a
     line `the alert sink is still the wired tenant's (… → <reason>)`, or
     an `alert_sink_fallback` row on the firm (item 2): the sink is the
     firm's, and the code says why;
   - none of these and no state row: no sweep has run at all on the
     platform tenant — item 3, and the readiness gate again.
2. No `alert_sink_fallback` row in the FIRM's System Alerts. That row means
   the switch is set and the platform tenant's database cannot be had from
   this process (its code says why: `no_platform_tenant`, `not_active`,
   `no_credentials`, `no_key`, `bad_credentials`, `no_handle`); the
   operator's alerts are then written on the firm's store, as before the
   flip, and nothing is lost. A warning when it starts, an error (mailed by
   the firm's digest) once one process has been falling back for 15 minutes.
3. Within 15 minutes, the platform tenant's sweep heartbeat moves
   (Tenants page, or the readiness script again), and within a day a
   `schema_drift` check has run there: the platform tenant's store starts
   with no state, so its first sweep compares at once, and a tenant that is
   behind is a WARNING on that first day whatever the firm's store said
   (an error from the next day).
4. No `alert_sink_stale` row in the FIRM's System Alerts. The firm's sweep
   reads the platform tenant's heartbeat every 15 minutes and raises that
   row when it is older than 45 minutes, missing, or cannot be read: a
   warning the first time, an error from the next sweep that still finds it
   (mailed by the firm's digest), then one an hour. It is the only thing
   that notices the operator's sweep has stopped — keep the firm's
   `alert_recipients` an address the operator reads.
5. `schema_drift_not_run` on the sink: the daily watch could not run (a
   code, and when a check last finished). A warning — one failure that a
   good run follows never becomes more — and an error once no check has
   finished for more than a day past the day it was due.

**The way back.** `gcloud run services update svpcac --region us-east1 --project lsg-api-425223
--remove-env-vars ALERT_SINK`. From the next alert on, everything is
written on the firm's store again. Rows written on the platform tenant's
store meanwhile stay there and are still mailed by its sweep; nothing is
moved. The firm's drift state is as it was left: no check runs there for
what remains of the 24 hours since its last one, and then a tenant still
behind is an error at once.

### Moving the operator's notices to the platform tenant

A notice to the operator is what a person or a session SENDS: a session
key's alert (`POST /api/alert/it`), a connected AI app's alert, an issue
report, a new feature request or a staff comment on one. For every tenant
they are mailed (a critical alert also texted) by ONE tenant, the operator.
Which one is env `OPERATOR_NOTICES` on the service (`lib/operatorNotice.js`
`noticeOwner()`): exactly `platform` = the platform tenant; unset = the
wired tenant (the firm), as it has always been. It is a switch of its own,
apart from `ALERT_SINK`, and is flipped on its own day: a critical alert
texts, and the platform tenant needs a phone line before it can. The switch
is SET to `platform` since 2026-12-31. It is one environment variable; there is no migration and
nothing to deploy with it.

**What changes when it is set.** Every notice goes to the platform tenant's
`email_it`, from its `email_automations` (an alert: its `alert_from_email`
first), through its mail credentials and into its `email_log`; a critical
alert is texted from its line (`sms_staff_from`, else `sms_default_from`) to
its `alert_critical_sms_to`; and a notice that can wait goes by ITS closed
hours, held as a job in its `scheduled_jobs`. Nothing of the firm's answers
for it: not a row, not the service's `IT_EMAIL` / `AUTO_EMAIL`, not a
built-in address. The firm becomes "another tenant": its notices carry
`[tenant 3 <slug>]` in the subject and "From tenant 3 (<slug>)." at the top,
are counted against the budget of 30 an hour per kind — ONE budget in each
instance for the whole firm (`lib/operatorNotice.js` `BUDGET`), so all the
firm's session keys and the connected AI app's alert tool share 30 `alert`
notices an hour, on top of each root key's own 10 an hour — and a failed
`POST /api/alert/it` answers it with a fixed sentence ("email to the
operator failed", "sms to the operator skipped", "held") — the detail is in
the server log. The platform tenant's own notices are sent as before, with
every word. What does NOT move: where a report or a request is stored and
read (its own tenant's database, its own Support Inbox), each tenant's audit
rows and rate limits, and the link in an issue report's mail (the reporting
tenant's shell).

**Before.**
1. The readiness gate says GO, today, for the platform tenant:
   `node scripts/tenantNoticeReadiness.js --database <the platform tenant's
   schema>` (read-only; root through the Auth Proxy). It asks for a
   recipient (`email_it`), the `email_automations` sender named, able to
   send and with an accepted send (and the same of `alert_from_email` when
   that is another address), `firm_timezone`, and the texts: at least one
   number in `alert_critical_sms_to` and a line to text from that is an
   active phone line of the platform tenant with its credential. A NO-GO is
   not flipped — and "texts for a critical alert" above all: today a
   critical alert is mailed and texted, and without that check it would be
   mailed only, with a 200 and a note.
2. The platform tenant's job pass runs (the alert readiness gate above asks
   that of its sweep): a held notice is released by it.
3. What the gate cannot know is checked by hand on the platform tenant:
   one mail from each sender it named arrives (Test on the sender, Admin →
   Channels → Senders), and one text sent from the line it named arrives.
4. `OPERATOR_NOTICES` lives in the service's configuration and nowhere in
   the repository — what step 4 of the alert sink's "Before" says of
   `ALERT_SINK` is true of it word for word: add it to the private export
   and to any `--env-vars-file` JSON after the flip, and after any rebuild
   read it back:
   `gcloud run services describe svpcac --region us-east1 --project lsg-api-425223 --format=export | grep -A1 OPERATOR_NOTICES`.

**The flip.** `gcloud run services update svpcac --region us-east1 --project lsg-api-425223
--update-env-vars OPERATOR_NOTICES=platform` (a new revision; the value is
exact — `Platform` or `1` does not move the notices, and the log says so
once).

**What to watch.**
1. The log. A line `[operatorNotice] env OPERATOR_NOTICES is "platform" and
   the platform tenant cannot be had (<code>)` means THAT notice was sent by
   the firm. As a warning with `no_platform_tenant` or `settings_not_loaded`
   it is a boot's state (a notice sent in the first moments of an instance)
   and is followed by `the operator of a notice is the platform tenant
   again` at that instance's next notice. Any other code, or the same code
   at a notice two minutes on, is a fault. Nothing here runs on a timer:
   the state is looked at when a notice is sent, so a fallback is logged
   and alerted by a notice and by nothing else.
2. No `operator_notice_fallback` row in System Alerts (on the sink — the
   platform tenant's store once `ALERT_SINK` is `platform`, else the
   firm's). Its code says why: `no_platform_tenant`, `not_active`,
   `no_credentials`, `no_key`, `bad_credentials`, `no_handle`,
   `settings_not_loaded`. A warning when it starts, an error once one
   process has been falling back for 15 minutes. Meanwhile the notices are
   delivered by the firm, to the firm's `email_it`, as before the flip —
   keep that an address the operator reads.
3. One alert from a session key of the FIRM: it arrives in the platform
   tenant's mailbox, tagged `[tenant 3 …]`, and its row is in the platform
   tenant's `email_log`. One critical: the text arrives from the platform
   tenant's line.

**The way back.** `gcloud run services update svpcac --region us-east1 --project lsg-api-425223
--remove-env-vars OPERATOR_NOTICES`. From the next notice on the firm is the
operator again, exactly as before. Mail already sent stays in the platform
tenant's `email_log`, and a notice held there is still released there;
nothing is moved.

## A migration on every tenant

**The standing rule: every migration applied to the wired tenant is run through
`tenants.js migrate`, so that it reaches every tenant.** A migration script in
`scripts/` loads `.env`, and `.env` names the wired tenant's schema: run directly, it
changes the wired tenant and no other tenant, and leaves no record. This holds for the
SQL step of every deploy (SQL → backend → frontend) from the second tenant on.

```
node scripts/tenants.js migrate scripts/<name>.js            # CHECK, every tenant
node scripts/tenants.js migrate scripts/<name>.js --apply
node scripts/tenants.js migrations                           # what is recorded; who is behind
```

- **What it does.** Reads the registry on the admin connection and walks the
  tenants whose status is `active` or `suspended` — the environment-wired
  tenant first (the canary: tenant 3 in production), then the others by id. A `provisioning` tenant is skipped, and said. For each
  tenant it starts the script as a child process with that tenant's schema in
  env `database` and the runner's own login under the names an ordinary
  script reads (`host`, `port`, `user`, `password` from `admin_*` when those
  are set). The child's own `.env` load cannot put the wired tenant's schema back:
  dotenv never replaces a variable that is already set. Before each child the
  runner prints `tenant <id> (<slug>) → schema <name>`, and the child's lines
  follow with the slug in front (`[demo] …`). The child's exit code is the
  verdict for that tenant. Each child has a time limit (600 s;
  `--timeout <seconds>`): past it the child is stopped, and that is a NO-GO.
  Stopping the child does not take back a statement it had already sent: an
  `ALTER` may still finish on the server. The row says `timeout`; run the
  same command again to settle it (a script with nothing left to do says so).
- **The child's environment is this shell's, which is the wired tenant's.** Only
  `database` and the login are the tenant's. A script that loads app modules
  (`require('../lib/…')` or `'../services/…'`) may derive a value from them
  or from the environment — the app's address, the firm's time zone, an
  encryption key, the document bucket — and that value is the wired tenant's on
  every tenant. The runner prints a WARNING before each such child on every
  tenant but the wired tenant; it is not a refusal. Read the script first.
- **Test database addresses are not handed on.** Some thirty scripts connect
  to the address in a variable of their own (`BRANDS_TEST_DB_URL`,
  `YV_TEST_DB_URL`, …) whenever it is set, and ignore `database`. Every
  variable of the shell named like one (`…_DB_URL`, `…_MYSQL_URL…`,
  `…_TEST_URL`) is left out of each child's environment; one line names
  those that were (the names, never the values).
- **Stopping a run** (Ctrl-C, or SIGTERM / SIGHUP to the runner): the running
  script is sent SIGTERM, then SIGKILL after 10 s; its row is written as
  `failed` with a last line that says interrupted; the lock is released; the
  NO-GO line names the command that resumes at that tenant. As with a
  timeout, a statement already sent may still finish on the server.
- **CHECK and `--apply`.** Without `--apply` every tenant is run in the
  script's own CHECK mode, also after one fails, so the whole picture is on
  the screen; the last line is GO only when every tenant passed. With
  `--apply` the run stops at the first tenant whose script does not exit 0;
  the NO-GO line says which tenants ran, which did not, and the exact command
  that resumes there (`--from <slug>`). `--only <slug>` runs one tenant.
  Run the CHECK first, read it, then `--apply`.
- **Arguments for the script** go after a bare `--`, and the runner's own
  options before it: `migrate scripts/x.js --apply -- --batch 500`. `--apply`
  and `--database` are the runner's: handed on after the `--` they are
  refused. What is handed on is recorded in the ledger — never a secret.
- **Which scripts.** One `.js` file directly in `scripts/`, named exactly as
  the directory spells it (letter case counts, also where the file system
  does not care). The runner refuses, before anything is started: a script
  whose source names neither `process.env.database` nor a `--database`
  option (it would run on the wired tenant whatever tenant it was started for); a
  script whose source never names `'--apply'` (it has no read-only mode, so
  a CHECK of it would write on every tenant); on a server whose port is not
  the default, a script that does not read env `port` — by design that is
  nearly every script (seven of some 150 read it), so on a scratch server
  expect the refusal; and by name, whatever the letter case, the scripts
  that take the registry or a tenant as their own argument (`ycMaster*.js`,
  `tenants.js`, `roGrantsProvision.js`, `reportGrantUserProvision.js`,
  `frontDoor*.js`) — run those directly, per tenant where they say so — and
  the two that write files of the checkout (`dump-schema.js`,
  `updateRoutes.js`). A
  script that takes `--database` itself still works through the runner: it
  falls back to env `database`, which is what the runner sets. What the
  runner cannot catch is a script that reads the environment and then names
  another schema in its SQL: a new migration asks `information_schema` about
  `DATABASE()` and qualifies no table with a schema name.
- **The record.** With `--apply`, one row per tenant per run goes to
  `<registry>.tenant_migrations` when the script has ended: the script's
  path, the sha256 of its file, what was handed on, `applied` / `failed` /
  `timeout`, the exit code and the script's last line. That last line is
  shown as it was printed, in `status` and on the Tenants page: **a
  migration script never prints a secret.** A CHECK writes
  nothing. Without the table the run goes on and one WARNING says that
  nothing is recorded. If the script ran and the row could not be written,
  the run stops with a NO-GO that says so; running the same command again
  from that tenant records it (the script says it has nothing left to do).
  The ledger is the record, not the authority: nothing skips a tenant
  because a row says `applied`.
- **`migrations`** lists, per live tenant, the latest recorded run of each
  script, and every tenant that is BEHIND — a script recorded `applied` on
  one tenant and not on another — with the command that catches it up; it
  answers NO-GO while any tenant is behind. `--script <path>` narrows it to
  one script. A migration applied before the ledger existed, or by running
  its script directly, is in no row: no tenant is called behind on it while
  no tenant has a row for it. Once it is run through the runner on one
  tenant alone (`--only`), every tenant without a row reads BEHIND — the wired
  tenant included, though it has had the change all along. The ledger knows what
  was recorded, not what a schema holds: `tenants.js drift` (below) reads
  the schemas, and the first line `migrations` prints says so.
  `status <slug>` shows the tenant's last ten rows.
- **The lock.** An `--apply` holds the registry's named lock for the whole
  run: a `provision` or another `migrate --apply` at the same moment is
  refused, not queued. A CHECK takes no lock: it can run beside either, and
  two CHECKs beside each other.
- **Automates it:** the deploy pipeline running `migrate` as its SQL step.

## Is a tenant behind?

The ledger answers for the migrations that went through the runner. The
schemas themselves answer for everything: a script run directly, a change
made by hand, a tenant created from a dump older than the wired tenant's schema.

```
node scripts/tenants.js drift [--only <slug>] [--json]
```

- **What it compares.** Each `active` and `suspended` tenant's schema with
  the wired tenant's as the server describes them now (`information_schema`):
  tables, columns (type, nullability, default, extra, character set and
  collation, generation expression), indexes, foreign keys, CHECK
  constraints, triggers and views. The wired tenant is the reference because every
  migration is applied there first; nothing is read from `ref/database.sql`.
  It reads only, takes no lock and can run beside anything.
- **What is not a difference.** Row counters and sizes (`AUTO_INCREMENT`),
  a DEFINER, the order of columns, the schema's own name inside a view or a
  trigger, the wired tenant's dead `test` table and its triggers (only the table of
  that name: a column or a view called `test` is compared), and the four words
  provisioning rewrites in the `after_contact_update` trigger
  (`services/platform/schemaTemplate.js`). A custom-field column or index is
  each firm's own: it is in order wherever that schema's own active
  `field_defs` rows account for it, and it is reported (`orphan_custom`, on
  either side) where no field does — a `cf_` column with no field, and an
  index over `cf_` columns alone whose field is not indexed or that the
  reconciler did not make.
- **What it does not see.** Table options other than engine and collation
  (`ROW_FORMAT`, partitions), an index's comment, the order of two triggers
  on one event and the `sql_mode` a trigger was created under, stored
  routines and events, grants, and rows. For custom fields: a column whose
  type is not what its field asks for, and a field definition whose column
  is not there yet — the field reconciler repairs and reports both.
- **Reading the answer.** Per tenant: *behind* (the wired tenant has something the
  tenant lacks, or the two differ), *ahead* (the tenant has a table, a
  column or an index the wired tenant does not), custom columns no field accounts
  for, and comments that differ. A foreign key, a CHECK, a trigger or a view
  has one class each (`fk_differs`, `check_differs`, `trigger_differs`,
  `view_differs`) whichever side holds it, so one that exists ONLY on the
  tenant counts as *behind* too — and can raise the daily alert; its detail
  says "only on this tenant". The findings follow by class, 50 at most on the screen; `--json`
  prints every one. A view or a trigger body that differs is shown as two
  short hashes, never as text. The last line is `GO` when every tenant is in
  step — comments alone are a note, not a NO-GO — and `NO-GO` naming each
  tenant with its counts otherwise. A tenant whose schema could not be read
  is a NO-GO with a code. The wired tenant's schema name is never printed. With
  `--json` the output is the JSON document and nothing else — the heading
  and the GO / NO-GO line go to the error stream, the exit code is the
  verdict (0 = GO). `drift --apply` is refused: there is nothing to apply.
- **What to do about a NO-GO.** *Behind*: find the migration
  (`node scripts/tenants.js migrations`) and run it through `tenants.js
  migrate`. *Ahead*: something was applied to that tenant and not to the wired
  tenant — apply it to the wired tenant, or undo it. *A custom column no field accounts
  for*: on a tenant created before 2026-12-29 these are the wired tenant's custom
  columns, which the template then still carried; the field reconciler
  drops them the first time it runs for that tenant (a start of the
  service, or any custom-field change), and the report is clean after that.
  On any tenant later: a column left by a field that was deleted while the
  reconciler could not run — the same repair. The command changes nothing
  in any case.
- **In the app.** The Tenants page shows the same counts per active tenant
  under "Schema check", and the list of differences (200 at most) when the
  tenant is opened. Opening a tenant compares; the list never does — it
  shows what this instance compared in the last ten minutes, else "not
  checked". "Check now" compares again. It reads through the tenant's own
  app account, which must see its schema's triggers and views (the account
  provisioning creates does); one that cannot is refused with
  `DRIFT_BLIND`, never read as "no triggers".
- **How "cannot see" is judged** (the page, the daily check and the command
  alike). By evidence, never by information_schema's privilege tables,
  which list nothing an account holds through a role — Cloud SQL's root
  holds everything that way. `DRIFT_BLIND:triggers`: `SHOW GRANTS` for the
  session, which includes what its active roles hold, shows no TRIGGER (or
  ALL PRIVILEGES) on `*.*` or on the schema; TRIGGER on single tables is
  not enough, because such an account is shown those tables' triggers and
  no others. `DRIFT_BLIND:triggers_none_seen`: the grants say it sees, the
  schema has a `contacts` table and no trigger came back — the account is
  blind after all or the schema has lost every trigger; look with
  `SHOW TRIGGERS` as root. `DRIFT_BLIND:views`: a view's text came back
  empty (no SHOW VIEW).
- **Once a day, unasked.** The alert sweep of the alert sink's owner — the wired
  tenant, or the platform tenant once env `ALERT_SINK` is `platform` ("Moving the
  operator's alerts" above) — compares every active
  tenant once in 24 hours (`services/platform/schemaDriftWatch.js`): the wired
  tenant's schema is read once and each tenant compared with that reading. A
  tenant that is behind raises one alert a day in that owner's alerts, kind
  `schema_drift`: a warning on the first day, an error from the second
  (errors are emailed). A tenant that is only ahead, or differs only in
  comments or unaccounted custom columns, raises nothing: this command and
  the page show it. A schema that could not be read raises
  `schema_drift_unread` — per tenant, or ONE alert (`…:unread:reference`)
  when it is the wired tenant's and nothing could be compared: an error at once
  when the cause does not pass by itself (the account cannot see triggers
  or views, the schema is gone, access denied), else a warning the first
  day and an error from the second day in a row, so the watch cannot stay
  blind unnoticed. A watch that could not run at all raises
  `schema_drift_not_run` (a code; a warning, an error once no check has
  finished for more than a day past the day it was due).
  Across instances one run takes the turn (a 30-minute
  lease in a state row of the owner's settings); the day is stamped when the
  run finishes, so a run that died — or could not read the wired tenant — is tried
  again half an hour later. A run has 60 seconds; tenants it did not reach
  come first the next day. Setting `schema_drift_watch` = `0` on the owner's
  settings turns it off.
- **Automates it:** `drift` after every `migrate --apply` in the deploy
  pipeline, as the proof that the run reached everyone.

## Seeing tenants in the app

The **Tenants** page shows what `tenants.js list`, `status` and `migrations`
show, without a terminal: every tenant with its hosts, which credentials are
stored (the roles, never a value or an account name), where provisioning and
migrations stand, whether its database answers, and whether its schema is
in step with the wired tenant's ("Is a tenant behind?", above). It changes nothing;
every change is still a command above.

- **Who sees it.** A superuser of the PLATFORM tenant (id 1, slug
  `platform`; `lib/tenant.js` `platform()`), signed in at the platform
  tenant's own address, after the password step-up. On every other tenant's
  address — the wired tenant's, the firm's, included — the route answers the
  app's ordinary "no such route", before any sign-in, and serves no data,
  and the shell offers no way in: no "Tenants" in All, in Ctrl-K, among the
  shortcuts or in the Firm tab's lists, no tile, and a link to it opens
  nothing — for that tenant's superusers too (`/api/firm-data` tells the
  shell `platform`, and the launcher item carries the `platform` gate).
  (That the route exists is not a secret — the repository is public; what
  another tenant never gets is the list.) Where the service's environment is
  wired to tenant 1 itself (`IMPLICIT_TENANT_ID` unset: a one-tenant
  install), that tenant is the platform tenant and the page is on it,
  whatever its slug. Anywhere else the platform tenant is the row with id 1
  AND the slug `platform`: a tenant 1 under any other name is an ordinary
  tenant and is not served the page. With no such live row on the registry
  — not created, still `provisioning`, set aside by a fault of its row,
  or named otherwise — there is no platform tenant and the page is on no
  address: the wired tenant never stands in. Use the commands above until
  the row is put right.
- **Opening it.** At the platform tenant's address: "Tenants (SU)" under
  More actions in All, or Ctrl-K "Tenants".
- **A tile in Admin.** Signed in as a superuser on the platform tenant, paste
  `scripts/platformTenantsAdminTile.snippet.js` into the main YisraCase
  window's DevTools console. It checks that the page is deployed and that
  this tenant is the platform's, adds the tile last in its Admin
  layout, re-reads to prove it, and ends on one `GO` / `NO-GO` line. Run
  again: nothing to do. (A tile placed on another tenant's Admin page while
  the page was that tenant's is still named in its layout and is drawn for
  nobody.)
- **What it reads is the same from any tenant that may read it.** The
  schema reference is the wired tenant by name, not the tenant that asks:
  the platform tenant is itself compared with it, like any other tenant.
- **Reading it.** "Registry" at the top is the loader's own state in this
  instance: when it last read the registry, and how many reads in a row
  failed. A tenant's health line is the age of its worker heartbeat; "no
  answer" with a code means this instance could not read that tenant's
  database in 2 seconds — the other rows are unaffected, and that tenant's
  database is left with nothing of the page's waiting on it (the server ends
  the question itself after 1.5 seconds). A suspended tenant reads
  "suspended": its jobs do not run and its database is not asked. Under
  Migrations, "N not recorded here" counts scripts recorded applied on
  another tenant with no recorded run on this one (the rule of `tenants.js
  migrations`) — a statement about the ledger, which cannot know what a
  schema holds: the wired tenant reads that way for every script it ran before the
  ledger existed and another tenant ran through it. "Behind" is said only
  by the Schema check, which reads the schemas.
- **The registry switch unset:** the page says so and lists nothing.
- **Automates it:** nothing to automate; it is a view.

## Renumbering a tenant / the platform tenant

Two notions that were one number, apart since tenancy R0:

- **The environment-wired (implicit) tenant** — the one tenant a process
  builds from its own environment: env `database`, the env accounts, env
  `DOC_BUCKET`, env `TENANT_SLUG`. Its id is env `IMPLICIT_TENANT_ID`: unset or
  blank is 1; any other value must be a positive whole number written plainly
  (`3`), or the process does not start. Every rule that said "tenant 1" is
  keyed on it: the row whose fault refuses a whole registry load, whose hosts
  are never resolved from the registry, which is never suspended, given stored
  credentials, an operator login or a registry bucket, and which `migrate`
  walks first.
- **The platform tenant** — id 1 (`lib/tenant.js` `rules.PLATFORM_ID`,
  `platform()`), slug `platform`. While the wired tenant holds id 1 the two are
  one object. Once it does not, row 1 is an ordinary registry tenant: stored
  credentials, its own three accounts, its own hosts, a fault of its row sets
  only it aside, and it may be absent (`platform()` is then null). Only id 1
  may hold the slug `platform`, and `provision --id 1` takes no other slug;
  a row 1 that holds another slug all the same is not the platform tenant
  (`platform()` is null for it too).
  **One duty is its own: the console** — the Tenants page and its routes
  are the platform tenant's, and its superusers are the operators ("Seeing
  tenants in the app"). The operator's alerts and notices, the Scheduler
  fan-out, the front door's fallback and the platform's own database handle
  are still the wired tenant's (`tenant.implicit()` at every site). Moving
  them is owed work (`ref/plans.md`, "Platform tenant: the duties").

**Production today: the cutover below ran on 2026-12-29. The firm is tenant
3 and the wired tenant (`IMPLICIT_TENANT_ID=3` on the service and in `.env`);
tenant 1 is `platform`, made the same day; tenant 2 is the demo tenant.
`JWT_VERSION` was not changed and is still unset: the cutover took the
option without a raise. The platform tenant's operator login is enabled
(`operator-login platform`, run 2026-12-29).**

### The tool

```
admin_user=root admin_password=<root pw> \
  node scripts/ycMasterRenumber.js <from> <to>            # CHECK — read-only
  node scripts/ycMasterRenumber.js <from> <to> --apply    # move, verify, commit
  … --database <registry schema>                          # default yc_master
```

- **What it does.** Moves the `tenants` row `<from>` to the FREE id `<to>`
  with every row of every table that has a foreign key on `tenants.id`
  (found in `information_schema`, not listed: today `tenant_hosts`,
  `tenant_credentials`, `tenant_migrations`, `tenant_provisioning_steps`), in
  ONE transaction of DML, under the registry's provisioning lock, with
  `foreign_key_checks` ON throughout. Measured on MySQL 8.4: the keys are NO
  ACTION, so `UPDATE tenants SET id` is refused while a child names the id
  and a child cannot be moved first; with the checks off the engine verifies
  nothing at COMMIT. So the script inserts the row again under the new id
  (temporary slug and database name, no bucket — those three are UNIQUE),
  moves the children, deletes the old row (the engine refuses that while any
  row still names it), restores the three values, and before COMMIT compares
  the new row with the old one column by column, each child table's count and
  content, and that no child row lacks a parent. `created_at` and
  `updated_at` keep their values. A failure anywhere rolls back to exactly
  the prior state. BEFORE the move, as a step of its own, it replaces the
  COMMENT of `tenants.id` when that still says the id never changes
  (`ref/migrations/2026-12-29_yc_master_tenant_id_comment.sql`,
  `ALGORITHM=INSTANT`); when that cannot be done — an open transaction on a
  registry table holds it off — nothing is moved. Run again, it has nothing
  to do. Whenever the registry holds the tenant under the new id, the last
  line's first "Next" is the service's `IMPLICIT_TENANT_ID`. A COMMIT that
  did not answer is reported as NOT KNOWN, never as rolled back: the line
  names the read-only check as the first thing to run.
- **Refused.** `<to>` taken; `<from>` absent; a tenant with STORED
  CREDENTIALS (each ciphertext is bound to the tenant id —
  `lib/masterCredentials.js` — and the tenant's MySQL accounts are named after
  it); a tenant in `provisioning`; a run while `scripts/tenants.js` holds the
  registry lock; a row of the tenant locked by another session for more than
  3 s; a registry with a foreign key or a tenant-looking column it does not
  know how to move. The wired tenant has no stored credentials and no
  accounts named after an id, which is why it can be moved and another tenant
  cannot.
- **Not moved.** The id inside anything minted before: tokens, Cloud Task
  names and headers, log lines, alert group keys, and a `detail` JSON of the
  provisioning ledger if it names one. Not found at all: a registry column
  that holds a tenant id under a name without the word `tenant` and with no
  foreign key (none exists today).

### The cutover: the firm to id 3, the platform tenant at id 1

Not run. The order, each step proven on a real engine by
`tests/tenantRenumber.mysql.test.js` (gated, its own registry and schemas
named from the URL; it changes no server global):

```
YC_TEN_R0_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_r0_master_test \
  npx jest tests/tenantRenumber.mysql.test.js --runInBand
```

The cutover itself is run from a staged script the manager hands over — one
stage per step, each ending on one GO / NO-GO line that names the next
command, steps 3 and 4 in a single run — and not typed by hand. The steps
below are what it does, and the record. Its `gcloud` commands are dry-run
through the real CLI against a stub API; none of them has run against the
project.

**The window.** From the renumbering (step 3) until the new revision serves
(step 4) the registry says 3 and the service says 1. In that time:

- A RUNNING instance keeps its last good registry and serves as before. Each
  refresh, every 60 s, is refused (`TENANT_REGISTRY_REFUSED:slug_taken` — the
  firm's slug now stands under id 3; measured) and raises
  `tenant_registry_load_failed` at severity `error` (the refusal is not a
  transient failure), which emails IT: expect that mail while the window is
  open. The service's log lines of the registry start `[tenantRegistry]`,
  those of a tenant's pools `[tenantDb]`.
- A COLD START is an outage: an instance of the old revision is refused its
  first load three times (`TENANT_REGISTRY_BOOT_FAILED`), `server.js` exits 1
  and serves nothing. With no warm instance the service is down until step 4
  serves.

So the window is carried by a warm instance and kept to a minute or two:

1. **Before, on any day.** The code that reads `IMPLICIT_TENANT_ID` is live
   (unset, it changes nothing). Deploy a revision with **min-instances 1**
   and the environment otherwise unchanged, and see it serve
   (`gcloud run services update <service> --region <region> --min-instances 1`):
   that instance is the one that carries the window. Note what it was first:
   it is the template annotation `autoscaling.knative.dev/minScale`, and a
   service at min-instances 0 has NO such annotation (`--min-instances 0`
   removes it), so absent reads as 0.
2. **Just before.** A quiet hour. No provisioning, no `migrate`, no landing
   (a push to `main` builds a revision with the old environment). No other
   session holds a transaction on the registry: the script's first step is
   DDL on `tenants` and waits 3 s for it. The Cloud Tasks queues are empty
   (why: below) — every queue of the location the service's env
   `CLOUD_TASKS_LOCATION` names prints no line:

   ```
   gcloud tasks queues list --location <location> --project <project> --format='value(name.basename())'
   gcloud tasks list --queue <each queue> --location <location> --project <project> --limit 50 --format='value(name.basename())'
   ```

   The checkout the steps are run from holds commit `d53eefc`
   (`git merge-base --is-ancestor d53eefc HEAD`), and so does the live build
   (`/api/version`, `commit`). Have the step-4 command typed and ready. Then
   `node scripts/ycMasterRenumber.js 1 3` answers GO.
3. **`node scripts/ycMasterRenumber.js 1 3 --apply`.** THE WINDOW OPENS on
   its GO line, whose first "Next" is step 4.
4. **At once: `gcloud run services update <service> --region <region>
   --update-env-vars IMPLICIT_TENANT_ID=3`** — and nothing else in that
   revision unless option B below is chosen. THE WINDOW CLOSES when it
   serves. The order is not free: with the variable set BEFORE the
   renumbering the new revision is the one refused (`slug_taken` on row 1)
   and never takes traffic.
   **If the update never reached Cloud Run** (the service's template has no
   `IMPLICIT_TENANT_ID`): run it again, once. **If it reached it and the new
   revision does not serve, or the second try fails: the way back, both
   halves, at once** — `node scripts/ycMasterRenumber.js 3 1 --apply`, after
   which the old revision is right again and its next refresh succeeds, then
   `gcloud run services update <service> --region <region> --remove-env-vars
   IMPLICIT_TENANT_ID` whenever the template holds the variable. The second
   half is not optional: a revision that failed still left the variable in
   the template, every later deploy inherits it (Cloud Build deploys with
   `gcloud run services update --image`, which keeps the environment), and
   each of those revisions is refused its registry and never serves.
5. **Once step 4 serves — not before — the main checkout's `.env` gets the
   line `IMPLICIT_TENANT_ID=3`** (every worktree shares that file by
   symlink; before step 3 the line makes `scripts/tenants.js` answer NO-GO
   against a registry that still says 1). Without it every verb but `list`
   answers NO-GO and names the value to set. Then:
   - **Restart every local dev server** (`npm run dev`, `node server.js`). One
     started before the line was added keeps the id it read at start; with
     `MASTER_DATABASE` unset it never reads the registry, so nothing refuses
     it, and it goes on signing staff tokens that say `tn: 1`. Where its
     `.env` holds the service's `JWT_SECRET`, such a token is good on the
     platform tenant's host once step 6 has run, and no table shows it: the
     wait of option A does not cover a dev server left running.
   - **Never export the variable in a shell that runs jest.** The `.env` line
     does not reach jest (`jest.setup.js` loads no `.env`); an exported
     variable does, and the suites that expect tenant 1 in a task name fail.
   - **Run `scripts/tenants.js` only from a checkout at or after `d53eefc`.**
     An older tree has the id 1 written into `lib/tenant.js`, ignores the
     variable, and takes the firm, now id 3, for an ordinary tenant —
     `suspend` is not refused there.
   - `node scripts/tenants.js list`, then `status <the firm's slug>`.
   - Set min-instances back to what it was (step 1: `--min-instances 0` when
     the annotation was absent).
6. **The platform tenant — not sooner than the wait of the option chosen
   below**: `node scripts/tenants.js provision --slug platform --id 1 --db
   <schema> --app-host <host> --timezone <zone> --apply`; then step 7; then
   its three accounts, `store-credentials platform`, `activate platform` —
   P2 to P11 above, as for any tenant. `migrate` then walks 3, 1, 2: the
   wired tenant first, the rest by id, and says so. From `activate platform`
   on, `tenants.js migrations` calls the platform tenant behind on every
   script the ledger holds as applied on another tenant (the Tenants page:
   "N not recorded here") — the ledger knows runs, not what the dump the
   tenant was created from already held — until each of those scripts has
   been run `node scripts/tenants.js migrate scripts/<name>.js --only
   platform --apply`.
7. **Before `activate platform`: put its contact ids above the firm's**, as
   root, so that no client portal token of the firm names a contact that can
   exist there (below). Read the firm's highest id, then set the counter of
   the platform tenant's still-empty table above it:

   ```sql
   SELECT MAX(contact_id) FROM `<the firm's schema>`.`contacts`;
   SET SESSION lock_wait_timeout = 5;
   ALTER TABLE `<the platform tenant's schema>`.`contacts` AUTO_INCREMENT = <that number + 1, or more>;
   SELECT AUTO_INCREMENT FROM information_schema.tables
    WHERE table_schema = '<the platform tenant's schema>' AND table_name = 'contacts';
   ```

   Or leave it and keep that tenant's portal off (its setting) for 90 days
   from step 4.

**What is lost at step 4.** A Cloud Task enqueued by the old revision names
tenant 1 in its header; the new revision, entered as tenant 3, refuses it
(`other_tenant`), and no retry changes that. Work whose authority is a row
is picked up again (a hook execution: the 60 s drain); a spooled hook
event's task is refused with its payload in a log line only. Hence the empty
queues. An upload ticket or a booking form open across the switch fails
once. In-memory caches and limiter buckets start empty with the revision
anyway. The firm's staff sign in again: on the firm's own hosts every token
minted for tenant 1 is refused from step 4 on (`lib/tokenTenant.js`),
whatever its kind and whatever `JWT_VERSION` says.

**Tokens, and the two ways to keep them off the platform tenant.** After
step 6 a token that says `tn: 1` is, to the code, the platform tenant's —
only on that tenant's host, and only until the token's own end:

| Minted for the firm as tenant 1 | Lives | Ended by a raised `JWT_VERSION` |
|---|---|---|
| staff login token | 24 h | yes |
| view-as token | 30 min | yes |
| the connector's internal token | 120 s | yes |
| superuser elevation token (useless without a staff token) | 15 min | no |
| booking form signature | 2 h | no |
| upload ticket | 3 h | no |
| client portal token | 12 h; 90 days on a trusted device | no |

API keys and a connected app's tokens are rows in a tenant's own database:
on another tenant they are nobody's.

- **Option A — the default: wait, change nothing.** `JWT_VERSION` stays
  unset. Step 6 is run **not sooner than 24 hours after step 4**: by then
  every staff token of the firm as tenant 1 has ended on its own, and with it
  the upload tickets (3 h), booking signatures (2 h) and elevation tokens
  (15 min). Nobody but the firm's own staff is signed out, and no connected
  app is touched. Ruled the way to go (Fred, 2026-12-29).

  **The shortcut: 3 hours instead of 24** (the upload ticket's life is the
  floor), allowed when a check made once step 4 serves shows that in the 24
  hours before it nobody used a staff token on the firm but the operator.
  Where the evidence is: NOT at the login. `POST /login`
  (`routes/auth.login.js`) writes no row anywhere — it checks the password
  and signs the token. What is recorded is the USE of a token: every request
  that passes or fails the staff gates writes a row of the firm's
  `jwt_api_audit_log` (`logJwtApiAttempt` in `lib/auth.jwtOrApiKey.js`, called
  from there and from `lib/auth.requireAuth.js`), with `auth_type`,
  `username`, `auth_status`, `created_at`. The table is closed to session
  keys without `sql.ro.sensitive`; read it as root or through the superuser
  database console:

  ```sql
  SELECT auth_type, username, COUNT(*) AS requests,
         MIN(created_at) AS first_seen, MAX(created_at) AS last_seen
    FROM `<the firm's schema>`.`jwt_api_audit_log`
   WHERE created_at >= '<when step 4 served, UTC>' - INTERVAL 24 HOUR
     AND created_at <= '<when step 4 served, UTC>' + INTERVAL 60 SECOND
     AND auth_type LIKE 'jwt%'
   GROUP BY auth_type, username
   ORDER BY last_seen DESC;
  ```

  The window is anchored on the time step 4 served, not on `NOW()`: run an
  hour later, `NOW() - INTERVAL 24 HOUR` no longer reaches the first hour
  that counts. `created_at` is a TIMESTAMP, so the session reads it in UTC
  first (`SET time_zone = '+00:00'`).

  The shortcut holds when every row is the operator's: `jwt` with the
  operator's own username; `jwt_view_as` / `jwt_view_as_live` (username
  `<target> [by <actor>#<id>]`) only with the operator as the actor;
  `jwt_mcp` (`<user> [grant#N]`, a connected app's 120-second token) only
  for the operator. Any other name: wait the 24 hours.

  Its limits. A token is stateless, so a row proves use, never absence:
  - A login whose token was never sent to an authenticated route leaves no
    row — a script that signs in and stops, a browser closed before the
    shell's first call. Such a token is live for its 24 hours and this
    check cannot see it. Cloud Run's request log lists each `POST /login`
    with its status and address, not the name: a 200 there with no matching
    use is exactly that case.
  - The row is written after the gate, not awaited, and a failed insert is
    swallowed: a request made while the database refused writes is missing.
  - The other mints of a staff token are a view-as start and mode switch
    (`routes/api.impersonation.js`; each also writes `admin_audit_log`, tool
    `view_as`) and the connector's internal token (`lib/mcpInternalToken.js`).
    Both need a live staff token or grant first, end within 30 minutes and
    120 seconds — under the 3-hour floor — and their use shows in the same
    table under the types above.
  - Not staff tokens and not in this table's `jwt%` rows: the elevation
    token, upload ticket and booking signature (covered by the 3-hour
    floor), the client portal token (step 7).
  - Run it after step 4 serves: the minute past that time in the query is
    there to reach the last request the old revision took.
  - A local dev server is outside this table altogether (step 5).
- **Option B — raise `JWT_VERSION` in the step-4 revision**
  (`--update-env-vars IMPLICIT_TENANT_ID=3,JWT_VERSION=2`) and run step 6
  **not sooner than 3 hours after** (the upload ticket). The cost, on EVERY
  tenant of the service, not only the firm: every staff user is signed out;
  and every connected AI app stops — a grant records the version it was made
  under (1 while the variable is unset), is refused the moment the variable
  holds another number, and at its next token request is written revoked
  (`mcp_grants.revoked_at`, reason `jwt_version`, its stored token material
  cleared — `services/mcpOauthTokens.js`). That is not undone by setting the
  variable back: each person connects the app again. (The refusal of a staff
  token is proven against the real `lib/auth.jwtOrApiKey.js` in
  `tests/tenantImplicitId.test.js`.)
- **Both: the portal token** is closed by step 7 (or by that tenant's portal
  staying off for 90 days): the token names a contact id, and it is accepted
  only where a portal-enabled contact of that id and session version exists.

### The way back

- **Before a platform tenant exists:** `node scripts/ycMasterRenumber.js 3 1
  --apply`, then at once `gcloud run services update <service> --region
  <region> --remove-env-vars IMPLICIT_TENANT_ID` — the same window, the same
  order (registry first: measured, a process without the variable boots on a
  registry that says 1 and is refused one that says 3), the same warm
  instance: when the service is back at min-instances 0, step 1 again
  first. The second command is run whenever the service's template holds
  the variable, whether or not that revision ever served: left behind, it
  is inherited by every later deploy, and each of those revisions is
  refused its registry. Then the `.env` line of step 5 is removed and the
  dev servers are restarted. Tokens minted meanwhile say `tn: 3` and are
  nobody's while no tenant 3 exists.
- **After:** `3 → 1` is refused while a row 1 exists. The platform tenant's
  rows are removed first, by hand as root, in one transaction: its rows in
  `tenant_hosts`, `tenant_credentials`, `tenant_migrations` and
  `tenant_provisioning_steps`, then its `tenants` row; its schema and its
  three accounts are dropped separately. No tool removes a tenant. Then as
  above. Tokens the platform tenant minted say `tn: 1` and would be the
  firm's again: wait 24 hours before the firm is back at 1, or raise
  `JWT_VERSION` at its cost (option B).
- **Either way, the NEXT tenant provisioned takes `--id 4` or more.** Id 3 is
  free again, and `provision` gives a new tenant the highest id plus one —
  which is 3 when only tenants 1 and 2 are left. A client portal token the
  firm minted as tenant 3 lives up to 90 days and would be that tenant's.
  The script prints this on the GO line's note when the id it left is above
  every other.

## When a run stops

- `status <slug>` shows each step as `not started`, `running`, `done` or
  `failed`. The ledger's `detail` holds counts, ids and an error's CODE —
  never a secret and never an error's text.
- Run the same `provision … --apply` again. A step is skipped only when its
  result is really there; the ledger is the record, not the authority.
- Nothing is ever dropped by this code. To abandon a tenant that was never
  activated, a person with root:
  1. marks it, so that it is never built again or activated:
     `INSERT INTO yc_master.tenant_provisioning_steps (tenant_id, step, status) VALUES (<id>, 'abandoned', 'done');`
  2. deletes its rows from `tenant_credentials` and `tenant_hosts`;
     a document bucket name it holds is released with
     `node scripts/tenants.js set-doc-bucket <slug> --clear --apply` (the
     one `set-doc-bucket` an abandoned tenant is allowed), and an uploads
     or comms-archive bucket name the same way (`set-uploads-bucket`,
     `set-archive-bucket`, `--clear --apply`);
  3. drops its three accounts and its schema.
  The `tenants` row and its ledger rows STAY, status `provisioning` (not
  live). That is what keeps the id and the slug used: a new tenant is
  numbered after the highest id in the table, so deleting the row of the
  last tenant would hand its id — and the account names, ledger rows and
  encrypted credentials bound to it — to the next one; and a slug is never
  used twice (AI_CONTEXT §40, "Slugs are per process"). The registry stays
  at two rows or more as far as running instances are concerned.

## How to run the isolation suite

`tests/tenantIsolation.mysql.test.js` builds two tenants from an empty MySQL,
boots the real `server.js` over them and proves that neither reaches the
other (what it proves, letter by letter: its header). Run it before the first
real second tenant is activated, and after any change to the spine
(`lib/tenant.js`, `lib/tenantDb.js`, `lib/frontDoor.js`, `lib/tokenTenant.js`,
`lib/tickFanOut.js`, the per-tenant caches) or to provisioning.

- **What it needs.** A LOCAL MySQL 8.4 that is not the Auth Proxy — never port
  3306, which is production on a dev machine — with a root login, the named
  time zones loaded (`mysql_tzinfo_to_sql /usr/share/zoneinfo | mysql mysql`),
  the production `sql_mode`, and `partial_revokes` OFF. Nothing else: it reads
  no `.env`, sends no mail and reaches no other machine (a DNS lookup of
  anything but localhost fails inside the server process).
- **The command.** The URL's database name is the registry's and must end in
  `_master_test`; the two tenant schemas are named from it.

  ```
  env -i PATH="$PATH" HOME="$HOME" TZ=UTC \
    YC_S6A_ISOLATION_MYSQL_URL=mysql://root@127.0.0.1:3379/ten_s6a_master_test \
    npx jest --maxWorkers=2 tests/tenantIsolation.mysql.test.js
  ```

  About 25 seconds. Run the file whole: its tests share one world and run in
  order. With the variable unset, a URL the helper refuses (port 3306, no
  port, a name not ending in `_test`), or one the SUITE refuses — a host that
  is not `127.0.0.1`, `localhost` or `::1`, or a database name not ending in
  `_master_test`; the helper alone would accept any host, and this suite
  drops schemas and accounts as root — the suite is SKIPPED and connects to
  nothing. That is what CI does.
- **What listens.** The server under test is the real `server.js` in a child
  process, on a free port chosen at start. `server.js` listens on every
  interface, as it does in production, so for the half minute of a run that
  port answers on this machine's network address too (one test uses exactly
  that: the Scheduler's way in is not loopback). It holds only the run's
  made-up rows and dies with the run.
- **What it leaves.** Nothing. It creates three schemas (`…_master_test`,
  `…_one_test`, `…_demo_test`) and seven accounts named `yc_s6a_*`, drops them
  before and after, and fails when one is left. To check by hand:
  `SELECT user FROM mysql.user WHERE user LIKE 'yc\_s6a\_%'` and
  `SHOW DATABASES LIKE 'ten\_s6a%'` — both empty. After a KILLED run (the
  hooks did not get to drop anything), from the repository root, with no run
  of this suite in progress:

  ```
  node -e "require('mysql2/promise').createConnection({host:'127.0.0.1',port:3379,user:'root'}).then(async c=>{const [u]=await c.query(\"SELECT user AS u, host AS h FROM mysql.user WHERE user LIKE 'yc\\\\_s6a\\\\_%'\");for(const a of u)await c.query('DROP USER IF EXISTS ?@?',[a.u,a.h]);const [d]=await c.query(\"SELECT schema_name AS s FROM information_schema.schemata WHERE schema_name REGEXP '^ten_s6a_(master|one|demo|pending)_test$'\");for(const x of d)await c.query('DROP DATABASE \`'+x.s+'\`');console.log('dropped',u.length,'accounts,',d.length,'schemas');await c.end()})"
  ```

  It names this suite's accounts and schemas only (change the port, or the
  `ten_s6a` stem, to match the URL that was used).
- **Beside other suites.** It changes no server global. It reads
  `@@partial_revokes` and WAITS while that is 1 (20 s steps, at most two
  minutes at each of its three reads, then the run fails; a hook cannot wait
  past jest's 240 s in any case): `tests/tenantProvisioning.mysql.test.js` and
  `tests/roGrants.mysql.test.js` set it for a moment, and a GRANT printed for
  one value names no schema (or is a pattern the login proof refuses) once the
  value has changed. A login-proof failure
  in `store-credentials` during a run: look at that value before anything
  else. Sharing a server with those two is for runs that do not OVERLAP a
  flip. Two runs of THIS suite at once collide whatever their URLs: each
  begins by dropping every `yc_s6a_%` account.
- **When a test fails.** The failure names the letter. The server's own log is
  in the child process (`world.log()` in the suite); a refused request logs
  its reason there (`host_not_in_tenant_list`, `tenant_name_not_from_door`, …).
  A property the code does not have yet is NOT marked as an expected failure:
  the test is kept out of the file and listed in its header under "FOUND, NOT
  YET TRUE", with the evidence in the slice's report.
