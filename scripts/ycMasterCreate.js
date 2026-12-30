#!/usr/bin/env node
// scripts/ycMasterCreate.js
//
/**
 * Create the control-plane database `yc_master` (tenancy T8a) — the registry
 * lib/tenantRegistry.js reads when env MASTER_DATABASE names it — and write
 * its day-one rows: tenant 1 and that tenant's hosts.
 *
 * ── WHAT IT DOES ─────────────────────────────────────────────────────────────
 *   1. the schema (name from --database, default `yc_master`);
 *   2. three tables: `tenants`, `tenant_hosts`, `tenant_credentials` (the DDL
 *      is below; ref/migrations/2026-12-22_yc_master_create.sql is the record
 *      of it as first applied, 2026-12-28_yc_master_doc_bucket.sql and
 *      2026-12-30_yc_master_storage_buckets.sql of the columns added since;
 *      every table and column carries its COMMENT — the comments are the doc),
 *      and for a NEW registry a fourth, `tenant_migrations` — the applied
 *      ledger of scripts/tenants.js `migrate` (its record:
 *      ref/migrations/2026-12-29_yc_master_tenant_migrations.sql);
 *   3. the day-one rows, READ from the live database this script is pointed
 *      at, never typed: tenant 1 = (TENANT_SLUG or `4lsg`, the env `database`
 *      name, `active`), and one `tenant_hosts` row per host THE APP SERVES
 *      for that database today: the rows of its `hosts` table that
 *      lib/publicHosts.js's own query selects (its SELECT_SQL, run here
 *      against that schema — so the column's collation decides, and a row
 *      typed `Active` or `App ` counts exactly as it does for the app), each
 *      name and role put in normal form the way that module does (its
 *      normalize(); role lower-cased, trailing spaces dropped). Any other row
 *      is NOT copied and is listed. A served name that is not a host name the
 *      registry accepts (one label, an IP address), or one name under two
 *      roles, is a NO-GO to read. `verified_at` stays NULL on the copied rows;
 *      PLUS the host of tenant 1's `app_url` — the address the staff app is
 *      used on lives in that SETTING, not in `hosts` — as one more role `app`
 *      row. The value is read the way the app reads it (lib/firmConfig.js):
 *      the app_settings row when it is not blank, else env APP_URL — and the
 *      output says which one answered, because env here is THIS machine's,
 *      not the service's. Blank everywhere, not an http(s) URL, or a host
 *      already among the copied rows: no row, and the reason is printed;
 *   4. it PRINTS — never runs — the CREATE USER / GRANT SELECT statements of
 *      the registry account the app reads the schema with. The GRANT is on
 *      the schema, and its name is written as THIS server reads one
 *      (grantNaming below: asked of the server, never assumed).
 * Run by an account that cannot see the registry schema (the app's own: it
 * holds no right on it) the answer is NO-GO "cannot see" — such an account is
 * shown nothing of the schema, so it must not say "would create".
 * `tenant_credentials` is created EMPTY (lib/tenantRegistry.js reads it with
 * every load since T8b; tenant 1 never has a row).
 * `tenants.doc_bucket` (a tenant's document bucket) is part of the table this
 * script creates. A registry made BEFORE that column existed is not drift and
 * is not altered here: its `tenants` table is checked against the shape of
 * that day, and the output names the script that adds the column
 * (scripts/ycMasterDocBucket.js).
 * `tenants.uploads_bucket` and `tenants.archive_bucket` (a tenant's uploads
 * bucket and its comms-archive bucket) are part of it too, and a registry
 * made before THEM — with doc_bucket, without the two — is treated the same
 * way: checked as it was made, and the output names
 * scripts/ycMasterStorageBuckets.js.
 * `tenant_migrations` is created with a NEW registry only — one whose
 * `tenants` table this run creates. A registry whose `tenants` table is
 * already there and that has no `tenant_migrations` was made before the table
 * (or by a run that stopped half-way): the table is not created here, and the
 * output names the script that adds it (scripts/ycMasterMigrationsLedger.js).
 *
 * `tenant_hosts.kind` (platform | custom) cannot be read from a `hosts` row:
 * it says whether the name is on the platform's own app zone. The zone comes
 * from env PLATFORM_APP_ZONE — a host equal to it or under it is `platform`,
 * any other `custom` — and with host rows to copy and no zone the answer is
 * NO-GO. The zone is in no committed file (this repository is public).
 * The service's own run.app address is NOT a row here: how the app answers
 * on it is the resolver slice's (T8c) to decide, not a host of tenant 1.
 *
 * ── USAGE ────────────────────────────────────────────────────────────────────
 *   PLATFORM_APP_ZONE=<zone> admin_user=root admin_password=<root pw> \
 *     node scripts/ycMasterCreate.js                 # CHECK — read-only plan
 *   … node scripts/ycMasterCreate.js --apply         # create + write + verify
 *   … --database <name>                              # another schema name
 *
 * The connection is the `.env` login or the admin_* overrides (admin_host,
 * admin_port, admin_user, admin_password), the way
 * scripts/reportGrantUserProvision.js takes them: CREATE DATABASE needs a
 * privilege the app account does not hold, so --apply runs as root through
 * the Auth Proxy. MASTER_DB_USER (default `yc_registry`) and MASTER_DB_HOST
 * (the host half of the ACCOUNT name, default `%`) only shape the printed
 * statements; no password is read or printed.
 *
 * ── CONVENTIONS (CLAUDE.md "A migration that needs a session") ───────────────
 * ONE connection; read-only CHECK by default; --apply sets lock_wait_timeout
 * low, asserts the live state, creates only what is missing, and VERIFIES the
 * end state by reading it again; a failed run is resumed by running it again
 * (every step is skipped when its result already exists); one GO / NO-GO line
 * naming the next command. It never alters or drops: a table that exists with
 * other columns, CHECK constraints, indexes or foreign keys (each read from
 * information_schema and compared), a tenant-1 row with other values, a host
 * row it did not expect — each is a NO-GO to read, not a thing to repair.
 *
 * THE CHECK CONSTRAINTS are the registry's first gate. lib/tenant.js checks
 * every row again at each load, but a row it refuses costs a tenant (or, for
 * tenant 1, every cold start) until someone corrects it; the engine refusing
 * the INSERT costs nothing. Every pattern is case-sensitive ('c'): the
 * tables are utf8mb4_general_ci, under which `Active` = `active`.
 */
'use strict';

const path = require('path');

const DEFAULT_MASTER = 'yc_master';
const DEFAULT_SLUG = '4lsg';
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SCHEMA_RE = /^[a-z0-9_]{1,64}$/;
const DB_NAME_RE = /^[a-z0-9_]{1,32}$/;          // lib/tenant.js DB_NAME_RE + DB_NAME_MAX
// lib/tenant.js HOST_RE, to the character: at least two labels, the last not
// all digits (no `localhost`, no IP literal). HOST_CHECK is the same rule as
// the engine reads it (no (?: ), no backslash; the length is the column's).
// tests/ycMasterCreate.mysql.test.js pins the three against each other.
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?![0-9]+$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_CHECK = '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+(?![0-9]+$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$';
// The enumerations of lib/tenant.js (STATUSES, HOST_ROLES, HOST_KINDS, HOST_STATUSES) and the credential roles.
const STATUSES = ['provisioning', 'active', 'suspended'];
const ROLES = ['app', 'public', 'portal'];
const KINDS = ['platform', 'custom'];
const HOST_STATUSES = ['active', 'pending', 'off'];
const CREDENTIAL_ROLES = ['app', 'ro', 'report'];
// A document bucket's name: services/gcsDocumentProvider.js BUCKET_SHAPE, to the character but
// for its last one (tests/tenantDocBucket.rules.test.js pins the two; this file loads nothing
// but `path`). The engine's `$` is not JavaScript's: it also matches BEFORE a line end that
// closes the text, so `…$` takes "name\n" (measured on MySQL 8.4; the twin asks the engine).
// `\z` is the end of the text and nothing else. This constant is the pattern as a SQL string
// literal spells it (the backslash doubled), which is how the DDL carries it.
// A change of that shape is a migration of the CHECK, not an edit here alone.
const DOC_BUCKET_CHECK = '^lsg-yc-docs-[a-z0-9-]{0,50}[a-z0-9]\\\\z';
// An uploads or comms-archive bucket's name: lib/tenant.js BUCKET_NAME_RE — Google Cloud Storage's own rule for a
// bucket name — as the engine reads it: no `(?:`, a dot as `[.]`, `\z` for the end of the text (see above), and
// no upper length (the column's 222 is that). tests/tenantStorageBuckets.rules.test.js derives one from the other
// and pins them; its twin asks the engine. Like the one above, this is the pattern as a SQL string literal spells it.
const STORAGE_BUCKET_CHECK = '^(?=.{3})(?!goog)(?![0-9]{1,63}([.][0-9]{1,63}){3}\\\\z)[a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?)*\\\\z';
// One bucket is one kind: the three names of a row differ. A comparison with NULL is not FALSE, so a row with
// fewer than two names passes. BUCKETS_DISTINCT_EXPR is the clause as information_schema hands it back, without
// white space (SHAPE.exprs). Two ROWS naming one bucket in different columns is not a thing a CHECK can see:
// lib/tenant.js refuses that at every load, scripts/tenants.js at every write.
const BUCKETS_DISTINCT_SQL = '(`doc_bucket` <> `uploads_bucket`) and (`doc_bucket` <> `archive_bucket`) and (`uploads_bucket` <> `archive_bucket`)';
const BUCKETS_DISTINCT_EXPR = `(${BUCKETS_DISTINCT_SQL})`.replace(/\s+/g, '');
// `tenants.id`'s COMMENT, as SQL text (quotes doubled). A registry made before the renumbering script says "never
// reused or changed. 1 is the first firm": scripts/ycMasterRenumber.js replaces that with this.
const TENANT_ID_COMMENT = 'The tenant\'\'s number, 1 or more (CHECK: lib/tenant.js refuses a whole load that carries id 0). NOT auto-increment: the id is inside every token and task name the app mints, so it is chosen when the tenant is created and never reused. It is changed only by scripts/ycMasterRenumber.js, together with the service\'\'s environment. 1 is the platform tenant (lib/tenant.js PLATFORM_ID); the environment-wired (implicit) tenant is the id in the service\'\'s IMPLICIT_TENANT_ID, 1 when that is unset';
const TENANT_ID_COMMENT_TEXT = TENANT_ID_COMMENT.replace(/''/g, '\'');     // as information_schema gives it back
// What this script wrote there until tenancy R0 — a frozen copy: the record of what a registry made before holds,
// which scripts/ycMasterRenumber.js replaces and the tests rebuild an older registry with.
const TENANT_ID_COMMENT_BEFORE = 'The tenant\'\'s number, forever, 1 or more (CHECK: lib/tenant.js refuses a whole load that carries id 0). NOT auto-increment: the id is inside every token and task name the app mints, so it is chosen when the tenant is created and never reused or changed. 1 is the first firm (the implicit tenant of lib/tenant.js)';
const DOC_BUCKET_COMMENT_HEAD = 'The NAME of this tenant\'\'s document bucket (Google Cloud Storage), or NULL: it has none. The platform\'\'s bucket prefix, lower-case, 63 characters at most (CHECK); unique - no two tenants share a bucket. Written ONLY by scripts/tenants.js as root (provision --doc-bucket, set-doc-bucket), never by the app, and NOT a setting: a firm\'\'s superuser can write its own settings. Read by lib/tenantRegistry.js into the tenant\'\'s record (docBucket).';
// The comment as scripts/ycMasterDocBucket.js wrote it (2026-12-28): that script still writes it, so its filed record
// stays the statement it runs. "Tenant 1" was the environment-wired tenant then; scripts/ycMasterStorageBuckets.js
// writes the true one in the statement that adds its columns.
const DOC_BUCKET_COMMENT_FIRST = `${DOC_BUCKET_COMMENT_HEAD} For tenant 1 the column is NOT read: its bucket is the service''s DOC_BUCKET`;
const DOC_BUCKET_COMMENT = `${DOC_BUCKET_COMMENT_HEAD} For the environment-wired tenant the column is NOT read: its bucket is the service''s DOC_BUCKET`;
const UPLOADS_BUCKET_COMMENT = 'The NAME of this tenant\'\'s uploads bucket (Google Cloud Storage: the files of pages, forms and videos, readable by anyone who has the link), or NULL: it has none. A bucket name by Google\'\'s own rule, lower-case, 222 characters at most (CHECK) - it may be named as a host is; unique, and never the name in doc_bucket or archive_bucket of ANY row (same row: CHECK; another row: lib/tenant.js at every load, where neither holder gets it). Written ONLY by scripts/tenants.js as root (set-uploads-bucket), never by the app, and NOT a setting: a firm\'\'s superuser can write its own settings. Read by lib/tenantRegistry.js into the tenant\'\'s record (uploadsBucket). For the environment-wired tenant the column is NOT read: its bucket is the service\'\'s GCS_BUCKET';
const ARCHIVE_BUCKET_COMMENT = 'The NAME of this tenant\'\'s comms-archive bucket (Google Cloud Storage: call recordings, MMS and mail bytes - PRIVATE, never the uploads bucket), or NULL: it has none. A bucket name by Google\'\'s own rule, lower-case, 222 characters at most (CHECK); unique, and never the name in doc_bucket or uploads_bucket of ANY row (same row: CHECK; another row: lib/tenant.js at every load, where neither holder gets it). Written ONLY by scripts/tenants.js as root (set-archive-bucket), never by the app, and NOT a setting: a firm\'\'s superuser can write its own settings. Read by lib/tenantRegistry.js into the tenant\'\'s record (archiveBucket). For the environment-wired tenant the column is NOT read: its bucket is the service\'\'s COMMS_ARCHIVE_BUCKET';
const oneOf = (list) => `^(${list.join('|')})$`;
// The applied ledger of `scripts/tenants.js migrate` (services/platform/migrateTenants.js): its outcomes, and the
// shape of a script path and of a file hash as the engine checks them. A path is `scripts/<file>.js`, one file
// directly in scripts/ — the runner refuses any other (its SCRIPT_RE is this rule; tests/tenantMigrate.rules.test.js
// pins the two).
const MIGRATION_OUTCOMES = ['applied', 'failed', 'timeout'];
const MIGRATION_SCRIPT_CHECK = '^scripts/[A-Za-z0-9._-]{1,180}[.]js\\\\z';
const SHA256_CHECK = '^[0-9a-f]{64}\\\\z';
// tenant_migrations' own form of oneOf: `\z` is the end of the value, where `$` also matches before a final line
// break. The older tables keep `$` — their filed records are what was applied.
const oneOfZ = (list) => `^(${list.join('|')})\\\\z`;
const ACCOUNT_RE = /^[A-Za-z0-9_]{1,32}$/;
const ACCOUNT_HOST_RE = /^[A-Za-z0-9_.%~-]{1,255}$/;

/** The tables, in creation order. `m` is the back-quoted schema name. */
function ddl(m) {
  return [
    ['tenants', `CREATE TABLE ${m}.\`tenants\` (
  \`id\` int unsigned NOT NULL COMMENT '${TENANT_ID_COMMENT}',
  \`slug\` varchar(63) NOT NULL COMMENT 'Short lower-case label, one DNS label: [a-z0-9-], starting with a letter or digit. Used in logs, keys and the tenant''s name on the platform app zone. Never changes for a running process: lib/tenant.js refuses a load in which a known id carries another slug',
  \`db_name\` varchar(64) NOT NULL COMMENT 'The MySQL schema holding this tenant''s data. Lower-case [a-z0-9_], at most 32 characters, unique whatever the case: every named lock is suffixed with the schema name (lib/dbLock.js), so two names differing only by case, or one carrying a colon, would share or break locks',
  \`status\` varchar(16) NOT NULL DEFAULT 'provisioning' COMMENT 'provisioning | active | suspended (CHECK, and lib/tenant.js at every load). active and suspended are LIVE: the app knows the tenant. suspended = live but its scheduled jobs do not run. provisioning = being created, not live. NOTE: the first load that sees a SECOND row here, in any status, ends the app''s one-tenant allowance for the life of each process (code that names no tenant then fails instead of answering tenant 1) - within about a minute on every instance',
  \`credential_ref\` varchar(255) DEFAULT NULL COMMENT 'Reserved: the name of this tenant''s database credentials in a secret store. NULL = not used (credentials are in tenant_credentials, or for tenant 1 in the service''s environment). Read by nothing yet',
  \`schema_version\` varchar(64) DEFAULT NULL COMMENT 'Reserved for the migration runner: the last migration applied to this tenant''s schema. NULL = not recorded. Read by nothing yet',
  \`doc_bucket\` varchar(63) DEFAULT NULL COMMENT '${DOC_BUCKET_COMMENT}',
  \`uploads_bucket\` varchar(222) DEFAULT NULL COMMENT '${UPLOADS_BUCKET_COMMENT}',
  \`archive_bucket\` varchar(222) DEFAULT NULL COMMENT '${ARCHIVE_BUCKET_COMMENT}',
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC',
  \`updated_at\` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT 'UTC',
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uq_tenants_slug\` (\`slug\`),
  UNIQUE KEY \`uq_tenants_db_name\` (\`db_name\`),
  UNIQUE KEY \`uq_tenants_doc_bucket\` (\`doc_bucket\`),
  UNIQUE KEY \`uq_tenants_uploads_bucket\` (\`uploads_bucket\`),
  UNIQUE KEY \`uq_tenants_archive_bucket\` (\`archive_bucket\`),
  CONSTRAINT \`chk_tenants_id\` CHECK (\`id\` >= 1),
  CONSTRAINT \`chk_tenants_slug\` CHECK (regexp_like(\`slug\`, '^[a-z0-9][a-z0-9-]{0,62}$', 'c')),
  CONSTRAINT \`chk_tenants_db_name\` CHECK (regexp_like(\`db_name\`, '^[a-z0-9_]{1,32}$', 'c')),
  CONSTRAINT \`chk_tenants_status\` CHECK (regexp_like(\`status\`, '${oneOf(STATUSES)}', 'c')),
  CONSTRAINT \`chk_tenants_doc_bucket\` CHECK (regexp_like(\`doc_bucket\`, '${DOC_BUCKET_CHECK}', 'c')),
  CONSTRAINT \`chk_tenants_uploads_bucket\` CHECK (regexp_like(\`uploads_bucket\`, '${STORAGE_BUCKET_CHECK}', 'c')),
  CONSTRAINT \`chk_tenants_archive_bucket\` CHECK (regexp_like(\`archive_bucket\`, '${STORAGE_BUCKET_CHECK}', 'c')),
  CONSTRAINT \`chk_tenants_buckets_distinct\` CHECK (${BUCKETS_DISTINCT_SQL})
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The tenants of this deployment: one row per firm. Control plane only - no business data. Kept NARROW on purpose: billing, plan limits, feature flags and usage each get their OWN table keyed by tenant_id, never a column here. Read by lib/tenantRegistry.js (every 60 s per instance) when the service''s MASTER_DATABASE names this schema.'`],
    ['tenant_hosts', `CREATE TABLE ${m}.\`tenant_hosts\` (
  \`hostname\` varchar(253) NOT NULL COMMENT 'A host name in NORMAL FORM: lower-case, no scheme, no port, no path, no trailing dot; at least two labels, the last not all digits (no IP address, no localhost). The primary key - the one authority for which tenant a host name belongs to. Every writer normalizes before it writes; the CHECK refuses anything else',
  \`tenant_id\` int unsigned NOT NULL COMMENT 'tenants.id this host belongs to',
  \`role\` varchar(16) NOT NULL COMMENT 'app | public | portal (CHECK): a host of the staff app, of the firm''s client-facing pages, or of the client portal - the roles of a tenant''s own hosts table',
  \`kind\` varchar(16) NOT NULL COMMENT 'platform | custom (CHECK). platform = a name on the platform''s own app zone; custom = a name on a domain the firm owns',
  \`status\` varchar(16) NOT NULL DEFAULT 'active' COMMENT 'active | pending | off (CHECK). Only active rows are a tenant''s hosts; the others are kept and ignored',
  \`verified_at\` datetime DEFAULT NULL COMMENT 'UTC. When the platform last verified that the name reaches this deployment. NULL = not verified by the platform (the day-one rows, copied from tenant 1''s hosts table, carry NULL)',
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC',
  \`updated_at\` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT 'UTC',
  PRIMARY KEY (\`hostname\`),
  KEY \`idx_tenant_hosts_tenant\` (\`tenant_id\`),
  CONSTRAINT \`fk_tenant_hosts_tenant\` FOREIGN KEY (\`tenant_id\`) REFERENCES ${m}.\`tenants\` (\`id\`),
  CONSTRAINT \`chk_tenant_hosts_hostname\` CHECK (regexp_like(\`hostname\`, '${HOST_CHECK}', 'c')),
  CONSTRAINT \`chk_tenant_hosts_role\` CHECK (regexp_like(\`role\`, '${oneOf(ROLES)}', 'c')),
  CONSTRAINT \`chk_tenant_hosts_kind\` CHECK (regexp_like(\`kind\`, '${oneOf(KINDS)}', 'c')),
  CONSTRAINT \`chk_tenant_hosts_status\` CHECK (regexp_like(\`status\`, '${oneOf(HOST_STATUSES)}', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Which host names belong to which tenant. Loaded with tenants by lib/tenantRegistry.js. Not yet what routes a request: until the resolver slice a tenant''s own hosts table still decides, and this table is a copy of its active rows.'`],
    ['tenant_credentials', `CREATE TABLE ${m}.\`tenant_credentials\` (
  \`tenant_id\` int unsigned NOT NULL COMMENT 'tenants.id',
  \`role\` varchar(16) NOT NULL COMMENT 'app | ro | report (CHECK): the tenant''s main, read-only and report database accounts',
  \`username\` varchar(64) NOT NULL COMMENT 'The MySQL account name for this tenant and role; granted on that tenant''s schema only',
  \`password_enc\` text NOT NULL COMMENT 'The account''s password, ENCRYPTED with the key the service holds in MASTER_CREDENTIALS_KEY. Never plain text',
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC',
  \`updated_at\` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT 'UTC',
  PRIMARY KEY (\`tenant_id\`,\`role\`),
  CONSTRAINT \`fk_tenant_credentials_tenant\` FOREIGN KEY (\`tenant_id\`) REFERENCES ${m}.\`tenants\` (\`id\`),
  CONSTRAINT \`chk_tenant_credentials_role\` CHECK (regexp_like(\`role\`, '${oneOf(CREDENTIAL_ROLES)}', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Database credentials per tenant and role, encrypted. Tenant 1 has no row: it keeps the credentials in the service''s environment. Created empty; read by nothing until the pool factory slice.'`],
    ['tenant_migrations', `CREATE TABLE ${m}.\`tenant_migrations\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT COMMENT 'One row per tenant per run of scripts/tenants.js migrate --apply. Rows are only ever added',
  \`tenant_id\` int unsigned NOT NULL COMMENT 'tenants.id of the tenant whose schema the script was run on',
  \`script\` varchar(191) NOT NULL COMMENT 'The migration script, as a path from the repository root with forward slashes: scripts/<file>.js (CHECK). What a migration is keyed by, with script_sha256',
  \`script_sha256\` char(64) NOT NULL COMMENT 'sha256 of the script file''s bytes when it was run, lower-case hex (CHECK). Two rows of one script with different values ran different versions of the file',
  \`args\` varchar(500) DEFAULT NULL COMMENT 'The arguments handed on to the script after --, as the text of a JSON array. NULL = none. NEVER a secret: a password is never an argument',
  \`outcome\` varchar(16) NOT NULL COMMENT 'applied | failed | timeout (CHECK). applied = the script exited 0 when run with --apply on this tenant''s schema (a second run that found nothing to do is applied too). failed = any other exit, or it could not be started. timeout = stopped by the runner at its time limit. A tenant is up to date on a script when its LATEST row for it says applied',
  \`exit_code\` int DEFAULT NULL COMMENT 'The script''s exit code. NULL = it did not exit by itself (stopped by a signal - every timeout - or never started)',
  \`last_line\` varchar(500) DEFAULT NULL COMMENT 'The last non-empty line the script wrote to stdout, cut to 500 characters: by convention its GO / NO-GO line. NULL = it wrote none',
  \`started_at\` datetime NOT NULL COMMENT 'UTC. When the runner started the script for this tenant',
  \`finished_at\` datetime NOT NULL COMMENT 'UTC. When the script ended. The row is written then, never before',
  PRIMARY KEY (\`id\`),
  KEY \`idx_tenant_migrations_tenant_script\` (\`tenant_id\`,\`script\`),
  KEY \`idx_tenant_migrations_script\` (\`script\`),
  CONSTRAINT \`fk_tenant_migrations_tenant\` FOREIGN KEY (\`tenant_id\`) REFERENCES ${m}.\`tenants\` (\`id\`),
  CONSTRAINT \`chk_tenant_migrations_script\` CHECK (regexp_like(\`script\`, '${MIGRATION_SCRIPT_CHECK}', 'c')),
  CONSTRAINT \`chk_tenant_migrations_sha256\` CHECK (regexp_like(\`script_sha256\`, '${SHA256_CHECK}', 'c')),
  CONSTRAINT \`chk_tenant_migrations_outcome\` CHECK (regexp_like(\`outcome\`, '${oneOfZ(MIGRATION_OUTCOMES)}', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The applied ledger of migrations: which migration script was run on which tenant''s schema, when, and how it ended. Written by services/platform/migrateTenants.js through scripts/tenants.js migrate --apply, one row per tenant per run, after the script ended; a CHECK run writes nothing. The record, never the authority: a script is run again to find out what is left. A migration applied before this table existed, or by running its script directly, has no row. Control plane only - no business data, no secret.'`],
  ];
}

/** Column names each table must have, in order — what "the table already exists" is checked against. */
const COLUMNS = {
  tenants: ['id', 'slug', 'db_name', 'status', 'credential_ref', 'schema_version', 'doc_bucket', 'uploads_bucket', 'archive_bucket', 'created_at', 'updated_at'],
  tenant_hosts: ['hostname', 'tenant_id', 'role', 'kind', 'status', 'verified_at', 'created_at', 'updated_at'],
  tenant_credentials: ['tenant_id', 'role', 'username', 'password_enc', 'created_at', 'updated_at'],
  tenant_migrations: ['id', 'tenant_id', 'script', 'script_sha256', 'args', 'outcome', 'exit_code', 'last_line', 'started_at', 'finished_at'],
};

/**
 * What else each table must carry — read back from information_schema, so
 * "the table already exists" and "the end state is what was written" mean
 * the constraints too, not the column names alone.
 *   checks  : constraint name → [column, pattern]   (regexp_like, 'c', enforced)
 *   exprs   : constraint name → the CHECK's expression, spelt as information_schema
 *             hands it back with white space removed  (enforced)
 *   indexes : index name → [unique?, columns in order]
 *   fks     : constraint name → [column, referenced table, referenced column]  (in the registry schema)
 */
const SHAPE = {
  tenants: {
    checks: { chk_tenants_slug: ['slug', '^[a-z0-9][a-z0-9-]{0,62}$'], chk_tenants_db_name: ['db_name', '^[a-z0-9_]{1,32}$'], chk_tenants_status: ['status', oneOf(STATUSES)], chk_tenants_doc_bucket: ['doc_bucket', DOC_BUCKET_CHECK], chk_tenants_uploads_bucket: ['uploads_bucket', STORAGE_BUCKET_CHECK], chk_tenants_archive_bucket: ['archive_bucket', STORAGE_BUCKET_CHECK] },
    exprs: { chk_tenants_id: '(`id`>=1)', chk_tenants_buckets_distinct: BUCKETS_DISTINCT_EXPR },
    indexes: { PRIMARY: [true, ['id']], uq_tenants_slug: [true, ['slug']], uq_tenants_db_name: [true, ['db_name']], uq_tenants_doc_bucket: [true, ['doc_bucket']], uq_tenants_uploads_bucket: [true, ['uploads_bucket']], uq_tenants_archive_bucket: [true, ['archive_bucket']] },
    fks: {},
  },
  tenant_hosts: {
    checks: { chk_tenant_hosts_hostname: ['hostname', HOST_CHECK], chk_tenant_hosts_role: ['role', oneOf(ROLES)], chk_tenant_hosts_kind: ['kind', oneOf(KINDS)], chk_tenant_hosts_status: ['status', oneOf(HOST_STATUSES)] },
    indexes: { PRIMARY: [true, ['hostname']], idx_tenant_hosts_tenant: [false, ['tenant_id']] },
    fks: { fk_tenant_hosts_tenant: ['tenant_id', 'tenants', 'id'] },
  },
  tenant_credentials: {
    checks: { chk_tenant_credentials_role: ['role', oneOf(CREDENTIAL_ROLES)] },
    indexes: { PRIMARY: [true, ['tenant_id', 'role']] },
    fks: { fk_tenant_credentials_tenant: ['tenant_id', 'tenants', 'id'] },
  },
  tenant_migrations: {
    checks: { chk_tenant_migrations_script: ['script', MIGRATION_SCRIPT_CHECK], chk_tenant_migrations_sha256: ['script_sha256', SHA256_CHECK], chk_tenant_migrations_outcome: ['outcome', oneOfZ(MIGRATION_OUTCOMES)] },
    indexes: { PRIMARY: [true, ['id']], idx_tenant_migrations_tenant_script: [false, ['tenant_id', 'script']], idx_tenant_migrations_script: [false, ['script']] },
    fks: { fk_tenant_migrations_tenant: ['tenant_id', 'tenants', 'id'] },
  },
};

/**
 * `tenants` as this script made it BEFORE the doc_bucket column: its columns and its shape. A registry in that
 * state is whole but for the column, which scripts/ycMasterDocBucket.js adds (and which it reads from here).
 */
const DOC_BUCKET = Object.freeze({ column: 'doc_bucket', after: 'schema_version', check: 'chk_tenants_doc_bucket', index: 'uq_tenants_doc_bucket', pattern: DOC_BUCKET_CHECK, comment: DOC_BUCKET_COMMENT, commentFirst: DOC_BUCKET_COMMENT_FIRST, script: 'scripts/ycMasterDocBucket.js' });
const withoutKey = (o, k) => Object.fromEntries(Object.entries(o).filter(([name]) => name !== k));
const withoutKeys = (o, keys) => keys.reduce(withoutKey, o);
/**
 * The uploads and comms-archive bucket columns, added AFTER doc_bucket and together: what scripts/ycMasterStorageBuckets.js
 * adds to a registry made before them (and reads from here). `distinct` is the CHECK that the three names of a row differ.
 */
const STORAGE_BUCKETS = Object.freeze({
  script: 'scripts/ycMasterStorageBuckets.js',
  pattern: STORAGE_BUCKET_CHECK,
  columns: Object.freeze([
    Object.freeze({ column: 'uploads_bucket', after: 'doc_bucket', check: 'chk_tenants_uploads_bucket', index: 'uq_tenants_uploads_bucket', comment: UPLOADS_BUCKET_COMMENT }),
    Object.freeze({ column: 'archive_bucket', after: 'uploads_bucket', check: 'chk_tenants_archive_bucket', index: 'uq_tenants_archive_bucket', comment: ARCHIVE_BUCKET_COMMENT }),
  ]),
  distinct: Object.freeze({ check: 'chk_tenants_buckets_distinct', sql: BUCKETS_DISTINCT_SQL, expr: BUCKETS_DISTINCT_EXPR }),
});
/** `tenants` with doc_bucket and BEFORE the uploads and comms-archive bucket columns: its columns and its shape. */
const BEFORE_STORAGE_BUCKETS = Object.freeze({
  columns: Object.freeze(COLUMNS.tenants.filter((c) => !STORAGE_BUCKETS.columns.some((s) => s.column === c))),
  shape: Object.freeze({
    ...SHAPE.tenants,
    checks: withoutKeys(SHAPE.tenants.checks, STORAGE_BUCKETS.columns.map((s) => s.check)),
    exprs: withoutKey(SHAPE.tenants.exprs, STORAGE_BUCKETS.distinct.check),
    indexes: withoutKeys(SHAPE.tenants.indexes, STORAGE_BUCKETS.columns.map((s) => s.index)),
  }),
});
// … and before doc_bucket too: the registry as it was first made.
const BEFORE_DOC_BUCKET = Object.freeze({
  columns: Object.freeze(BEFORE_STORAGE_BUCKETS.columns.filter((c) => c !== DOC_BUCKET.column)),
  shape: Object.freeze({ ...BEFORE_STORAGE_BUCKETS.shape, checks: withoutKey(BEFORE_STORAGE_BUCKETS.shape.checks, DOC_BUCKET.check), indexes: withoutKey(BEFORE_STORAGE_BUCKETS.shape.indexes, DOC_BUCKET.index) }),
});

/**
 * The applied ledger of migrations: made with a NEW registry by this script, added to one that is already there by
 * scripts/ycMasterMigrationsLedger.js (which reads the statement and the shape from here).
 */
const MIGRATIONS = Object.freeze({ table: 'tenant_migrations', script: 'scripts/ycMasterMigrationsLedger.js', outcomes: Object.freeze([...MIGRATION_OUTCOMES]), scriptCheck: MIGRATION_SCRIPT_CHECK });
// What a registry that is whole as it was made still lacks, by the script that adds it (the GO line says each).
const OWED_TEXT = Object.freeze({ [DOC_BUCKET.script]: `NO tenants.${DOC_BUCKET.column} column`, [STORAGE_BUCKETS.script]: `NO tenants.${STORAGE_BUCKETS.columns.map((s) => s.column).join(' / ')} columns`, [MIGRATIONS.script]: `NO ${MIGRATIONS.table} table` });

/** information_schema hands a CHECK clause back with its quotes escaped and charset introducers added: undo both. */
// (information_schema escapes a quote AND a backslash of the clause: both are undone, in one pass)
const plainClause = (text) => String(text).replace(/\\(['\\])/g, '$1').replace(/_utf8mb4/g, '').replace(/\s+/g, '');

/** How an existing table differs from SHAPE[table] (or the shape a sibling script passes): [] when it does not. Read-only. */
async function shapeFaults(conn, masterDb, table, want = SHAPE[table]) {
  const out = [];
  const [checks] = await conn.query(
    `SELECT tc.CONSTRAINT_NAME AS name, tc.ENFORCED AS enforced, cc.CHECK_CLAUSE AS clause
       FROM information_schema.TABLE_CONSTRAINTS tc
       JOIN information_schema.CHECK_CONSTRAINTS cc ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
      WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ? AND tc.CONSTRAINT_TYPE = 'CHECK'`, [masterDb, table]);
  const haveChecks = new Map(checks.map((r) => [r.name, r]));
  for (const [name, [column, pattern]] of Object.entries(want.checks)) {
    const r = haveChecks.get(name);
    if (!r) { out.push(`CHECK ${name} is missing`); continue; }
    if (String(r.enforced) !== 'YES') out.push(`CHECK ${name} is not enforced`);
    if (plainClause(r.clause) !== `regexp_like(\`${column}\`,'${pattern}','c')`) out.push(`CHECK ${name} is another rule`);
  }
  const exprs = want.exprs || {};
  for (const [name, expr] of Object.entries(exprs)) {
    const r = haveChecks.get(name);
    if (!r) { out.push(`CHECK ${name} is missing`); continue; }
    if (String(r.enforced) !== 'YES') out.push(`CHECK ${name} is not enforced`);
    if (plainClause(r.clause) !== expr) out.push(`CHECK ${name} is another rule`);
  }
  for (const name of haveChecks.keys()) if (!want.checks[name] && !exprs[name]) out.push(`CHECK ${name} is not this script's`);

  const [idx] = await conn.query(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS non_unique, COLUMN_NAME AS col FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [masterDb, table]);
  const haveIdx = {};
  for (const r of idx) (haveIdx[r.name] = haveIdx[r.name] || [Number(r.non_unique) === 0, []])[1].push(r.col);
  const fkNames = Object.keys(want.fks);
  for (const [name, [unique, cols]] of Object.entries(want.indexes)) {
    const h = haveIdx[name];
    if (!h) out.push(`index ${name} is missing`);
    else if (h[0] !== unique || h[1].join(',') !== cols.join(',')) out.push(`index ${name} is another index`);
  }
  // An index InnoDB made for a foreign key carries the key's name: not a difference.
  for (const name of Object.keys(haveIdx)) if (!want.indexes[name] && !fkNames.includes(name)) out.push(`index ${name} is not this script's`);

  const [fks] = await conn.query(
    `SELECT CONSTRAINT_NAME AS name, COLUMN_NAME AS col, REFERENCED_TABLE_SCHEMA AS rs, REFERENCED_TABLE_NAME AS rt, REFERENCED_COLUMN_NAME AS rc
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL`, [masterDb, table]);
  const haveFk = new Map(fks.map((r) => [r.name, r]));
  for (const [name, [col, rt, rc]] of Object.entries(want.fks)) {
    const r = haveFk.get(name);
    if (!r) out.push(`foreign key ${name} is missing`);
    else if (r.col !== col || r.rs !== masterDb || r.rt !== rt || r.rc !== rc) out.push(`foreign key ${name} points elsewhere`);
  }
  for (const name of haveFk.keys()) if (!want.fks[name]) out.push(`foreign key ${name} is not this script's`);
  return out;
}

const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';

/**
 * How THIS server reads the schema name of a database-level GRANT (`db`.*). It has two ways, and a text that is
 * exact under one is wrong under the other (measured on MySQL 8.4, both settings):
 *   partial_revokes = 0   `_` and `%` in the name are wildcards — `a_b`.* also covers `axb` — and a backslash
 *                         before one makes it itself: the exact text is `a\_b`.*
 *   partial_revokes = 1   the name is read as it is written, a backslash included: `a_b`.* is that schema alone,
 *                         and `a\_b`.* names no schema, so the account holds nothing
 * SHOW GRANTS gives the text back as it was written under either, so it cannot be told from a grant line.
 * → { literal, text }. Throws PARTIAL_REVOKES_UNREAD when the server does not answer 0 or 1: nothing may be
 * printed on a guess.
 */
async function grantNaming(conn) {
  let v;
  let code = null;
  try {
    const [rows] = await conn.query('SELECT @@partial_revokes AS v');
    v = rows && rows[0] ? rows[0].v : undefined;
  } catch (err) {
    code = String((err && err.code) || 'ERROR').slice(0, 64);
  }
  const n = v === 0 || v === 1 ? v : v === '0' || v === '1' ? Number(v) : null;
  if (n === null) {
    throw Object.assign(new Error(`this server did not say how it reads a schema name in a GRANT (SELECT @@partial_revokes${code ? ` failed: ${code}` : ' did not answer 0 or 1'}) — no GRANT is printed on a guess`), { code: 'PARTIAL_REVOKES_UNREAD' });
  }
  return n === 1
    ? { literal: true, text: 'this server has partial_revokes = 1: a database-level GRANT names its schema as written, so the name is printed as it is (with a backslash before _ it would name no schema). Run the statements on THIS server' }
    : { literal: false, text: 'this server has partial_revokes = 0: in a database-level GRANT _ and % in the schema name are wildcards, so each is printed with a backslash before it (without it the grant would also cover any schema whose name fits). Run the statements on THIS server' };
}

/** The schema name of a database-level GRANT, exact for a server that reads it `literal`ly or not (grantNaming). */
function grantDb(name, literal) {
  if (typeof literal !== 'boolean') throw new Error('grantDb: ask the server first (grantNaming)');
  return literal ? q(name) : '`' + String(name).replace(/`/g, '``').replace(/([_%])/g, '\\$1') + '`';
}

/**
 * SHOW GRANTS lines → the database-level ones whose schema name is a PATTERN on a server that reads names as
 * patterns (`literal` false): an unescaped `_` or `%`. On a literal server there are none.
 */
function patternGrants(lines, literal) {
  if (typeof literal !== 'boolean') throw new Error('patternGrants: ask the server first (grantNaming)');
  if (literal) return [];
  const out = [];
  for (const line of lines) {
    const m = /^GRANT .+ ON `((?:[^`]|``)*)`\.\* TO /.exec(String(line));
    if (m && /[_%]/.test(m[1].replace(/\\./g, ''))) out.push(m[1]);
  }
  return out;
}

/**
 * null, or why this account cannot say whether `schema` exists. An account sees a schema it holds a right on, and
 * every schema when it holds a right on the whole server; MySQL shows the others to nobody, absent or not. So
 * "not in information_schema" means "absent" only from an account that sees the server's own `mysql` schema.
 */
async function cannotSee(conn, schema) {
  const [rows] = await conn.query('SELECT schema_name AS s FROM information_schema.schemata WHERE schema_name IN (?, ?)', [schema, 'mysql']);
  if (rows.length) return null;
  return `this account cannot see ${schema}: it holds no right on it and none on the whole server, so it cannot tell whether ${schema} exists — run as an account that can (root through the Auth Proxy: admin_user / admin_password in the environment)`;
}

/**
 * The host of an app_url value: lower-case, no port. → { host } or { reason }.
 * Only a whole http(s) URL is read; nothing is guessed from a bare name.
 */
function appUrlHost(value) {
  const raw = value == null ? '' : String(value).trim();
  if (raw === '') return { reason: 'blank' };
  if (!/^https?:\/\//i.test(raw)) return { reason: 'not an http(s) URL' };
  let url;
  try { url = new URL(raw); } catch (_) { return { reason: 'not a URL' }; }
  const host = url.hostname.toLowerCase();
  if (!HOST_RE.test(host)) return { reason: 'its host is not a host name the registry accepts (two labels at least, not an IP address)' };
  return { host };
}

/** platform when the host is the zone or under it; custom otherwise. */
function kindOf(hostname, zone) {
  return hostname === zone || hostname.endsWith('.' + zone) ? 'platform' : 'custom';
}

/**
 * Read everything and say what is wrong and what is missing. Read-only.
 * → { problems: [text], actions: [{ what, sql, params }], notes: [text], hosts: [rows to hold], skipped: [rows],
 *     owed: [a script to run next — the registry is whole as it was made and lacks what that script adds] }
 */
// The id of the environment-wired tenant, by the one rule (env IMPLICIT_TENANT_ID; 1 when unset). Lazy require: the
// command line loads `.env` first.
const wiredId = () => require('../lib/tenant').rules.IMPLICIT_ID;

async function inspect(conn, { masterDb, sourceDb, slug, platformZone, appUrlEnv, implicitId = wiredId() }) {
  const problems = [];
  const actions = [];
  const notes = [];
  const owed = [];
  const m = q(masterDb);

  // the id is written INTO the two INSERT statements below: nothing but a positive whole number gets that far
  if (!Number.isSafeInteger(implicitId) || implicitId < 1) return { problems: ['the id of the environment-wired tenant is not a positive whole number'], actions, notes, hosts: [], skipped: [] };
  if (!SCHEMA_RE.test(masterDb)) problems.push(`the schema name "${masterDb}" is not lower-case [a-z0-9_] (1-64)`);
  if (!DB_NAME_RE.test(String(sourceDb))) problems.push(`tenant ${implicitId}'s database name "${sourceDb}" is not lower-case [a-z0-9_] of at most 32 characters — the registry would refuse its row`);
  if (!SLUG_RE.test(String(slug))) problems.push(`the slug "${slug}" is not a slug`);
  if (masterDb === sourceDb) problems.push(`the registry schema and tenant ${implicitId}'s database are the same name`);
  if (problems.length) return { problems, actions, notes, hosts: [], skipped: [] };
  const blind = await cannotSee(conn, masterDb);
  if (blind) return { problems: [blind], actions, notes, hosts: [], skipped: [] };

  // ── the source: the implicit tenant's hosts, as the app itself selects and reads them ──
  const { SELECT_SQL, normalize } = require('../lib/publicHosts');   // lazy: opens no pool
  const FROM = ' FROM hosts ';
  if (SELECT_SQL.split(FROM).length !== 2) throw new Error('lib/publicHosts.js SELECT_SQL no longer reads "FROM hosts" once — this script must be read again');
  const [liveRows] = await conn.query(SELECT_SQL.replace(FROM, ` FROM ${q(sourceDb)}.\`hosts\` `));
  const [allRows] = await conn.query(`SELECT id, hostname, role, status FROM ${q(sourceDb)}.\`hosts\` ORDER BY id`);
  const liveIds = new Set(liveRows.map((r) => Number(r.id)));
  const hosts = [];
  const skipped = allRows.filter((r) => !liveIds.has(Number(r.id)));
  for (const r of [...liveRows].sort((x, y) => Number(x.id) - Number(y.id))) {
    const hostname = normalize(r.hostname);
    const role = String(r.role).toLowerCase().trimEnd();       // lib/publicHosts.js roleOf
    if (!hostname) { notes.push(`hosts row ${r.id}: its name is blank once normalized — the app ignores it, not copied`); continue; }
    if (!HOST_RE.test(hostname) || !ROLES.includes(role)) {
      problems.push(`hosts row ${r.id} is served by the app, and is not a host the registry accepts (lower-case labels, two at least, not an IP address; role app / public / portal) — read the row first; this script does not guess a name`);
      continue;
    }
    const same = hosts.find((h) => h.hostname === hostname);
    if (same && same.role === role) { notes.push(`hosts row ${r.id}: the same name and role as an earlier row once normalized — one row`); continue; }
    if (same) { problems.push(`hosts row ${r.id} names a host an earlier row holds under another role (${same.role} / ${role}) — the registry keeps one row per name`); continue; }
    hosts.push({ hostname, role, kind: platformZone ? kindOf(hostname, platformZone) : null });
  }
  // ── the source: the implicit tenant's app_url (the staff app's own address) ──
  let appUrl = { source: null, value: null };
  try {
    const [rows] = await conn.query(`SELECT \`value\` FROM ${q(sourceDb)}.\`app_settings\` WHERE \`key\` = 'app_url'`);
    const rowValue = rows.length && rows[0].value != null ? String(rows[0].value).trim() : '';
    const envValue = appUrlEnv == null ? '' : String(appUrlEnv).trim();
    if (rowValue !== '') appUrl = { source: 'the app_settings row', value: rowValue };
    else if (envValue !== '') appUrl = { source: "env APP_URL of THIS machine (the row is blank) — confirm it is the service's value", value: envValue };
  } catch (err) {
    if (!err || err.code !== 'ER_NO_SUCH_TABLE') throw err;
    appUrl = { source: null, value: null, missingTable: true };
  }
  if (appUrl.missingTable) notes.push('app_url host: not added — the database has no app_settings table');
  else if (appUrl.value === null) notes.push('app_url host: not added — the setting is blank (row and env APP_URL)');
  else {
    const parsed = appUrlHost(appUrl.value);
    const same = parsed.host ? hosts.find((h) => h.hostname === parsed.host) : null;
    if (!parsed.host) notes.push(`app_url host: not added — the value from ${appUrl.source} is ${parsed.reason}`);
    else if (same) notes.push(`app_url host: ${parsed.host} is already among the copied rows (role ${same.role}) — no second row`);
    else {
      notes.push(`app_url host: ${parsed.host}, from ${appUrl.source}`);
      hosts.push({ hostname: parsed.host, role: 'app', kind: platformZone ? kindOf(parsed.host, platformZone) : null, fromAppUrl: true });
    }
  }

  if (hosts.length && !platformZone) {
    problems.push(`${hosts.length} host row(s) to write and env PLATFORM_APP_ZONE is not set — set PLATFORM_APP_ZONE to the platform's app zone (a host on it is kind 'platform', any other 'custom')`);
  }
  if (platformZone && !HOST_RE.test(platformZone)) problems.push('PLATFORM_APP_ZONE is not a host name in normal form');

  // ── the target: what exists ──
  const [[schema]] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = ?', [masterDb]);
  const schemaExists = Number(schema.n) === 1;
  if (!schemaExists) actions.push({ what: `create schema ${masterDb}`, sql: `CREATE DATABASE ${m} DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci` });
  const have = {};
  if (schemaExists) {
    const [cols] = await conn.query(
      'SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = ? ORDER BY table_name, ordinal_position', [masterDb]);
    for (const { t, c } of cols) (have[t] = have[t] || []).push(c);
    for (const t of Object.keys(have)) if (!COLUMNS[t]) notes.push(`the schema holds a table this script does not know: ${t} (left alone)`);
  }
  for (const [table, sql] of ddl(m)) {
    if (table === MIGRATIONS.table && !have[table] && have.tenants) {
      // a registry that is already there, made before this table: another script's to add, never a silent "complete"
      owed.push(MIGRATIONS.script);
      notes.push(`${masterDb} was made before its ${MIGRATIONS.table} table (the applied ledger of scripts/tenants.js migrate) — not created here; add it with: node ${MIGRATIONS.script}${masterDb === DEFAULT_MASTER ? '' : ` --database ${masterDb}`}`);
      continue;
    }
    if (!have[table]) { actions.push({ what: `create table ${table}`, sql }); continue; }
    if (table === 'tenants' && have[table].join(',') === BEFORE_DOC_BUCKET.columns.join(',')) {
      // made before the doc_bucket column: checked as it was made; the column is another script's to add
      for (const f of await shapeFaults(conn, masterDb, table, BEFORE_DOC_BUCKET.shape)) {
        problems.push(`table ${masterDb}.${table}: ${f} — this script never alters a table`);
      }
      owed.push(DOC_BUCKET.script);
      notes.push(`table ${masterDb}.tenants was made before its ${DOC_BUCKET.column} column — not altered here; add it with: node ${DOC_BUCKET.script}${masterDb === DEFAULT_MASTER ? '' : ` --database ${masterDb}`}`);
      // … and so before the two columns that come after it, which their own script adds once that one has run
      owed.push(STORAGE_BUCKETS.script);
      notes.push(`table ${masterDb}.tenants was made before its ${STORAGE_BUCKETS.columns.map((s) => s.column).join(' and ')} columns — not altered here; add them, after ${DOC_BUCKET.column}, with: node ${STORAGE_BUCKETS.script}${masterDb === DEFAULT_MASTER ? '' : ` --database ${masterDb}`}`);
      continue;
    }
    if (table === 'tenants' && have[table].join(',') === BEFORE_STORAGE_BUCKETS.columns.join(',')) {
      // made before the uploads and comms-archive bucket columns: checked as it was made; the columns are another script's to add
      for (const f of await shapeFaults(conn, masterDb, table, BEFORE_STORAGE_BUCKETS.shape)) {
        problems.push(`table ${masterDb}.${table}: ${f} — this script never alters a table`);
      }
      owed.push(STORAGE_BUCKETS.script);
      notes.push(`table ${masterDb}.tenants was made before its ${STORAGE_BUCKETS.columns.map((s) => s.column).join(' and ')} columns — not altered here; add them with: node ${STORAGE_BUCKETS.script}${masterDb === DEFAULT_MASTER ? '' : ` --database ${masterDb}`}`);
      continue;
    }
    if (have[table].join(',') !== COLUMNS[table].join(',')) {
      problems.push(`table ${masterDb}.${table} exists with other columns (${have[table].join(', ')}) — this script never alters a table`);
      continue;
    }
    for (const f of await shapeFaults(conn, masterDb, table)) {
      problems.push(`table ${masterDb}.${table}: ${f} — this script never alters a table`);
    }
  }
  if (problems.length) return { problems, actions, notes, hosts, skipped, owed };

  // ── the rows ──
  // The day-one row is the IMPLICIT tenant's — the tenant this environment is wired to — at the implicit id (1 unless
  // env IMPLICIT_TENANT_ID says otherwise, read as lib/tenant.js reads it). Any other row is left alone.
  const want1 = { id: implicitId, slug, db_name: sourceDb, status: 'active' };
  let tenantRows = [];
  if (have.tenants) [tenantRows] = await conn.query(`SELECT id, slug, db_name, status FROM ${m}.\`tenants\` ORDER BY id`);
  const row1 = tenantRows.find((r) => Number(r.id) === implicitId);
  if (!row1) {
    const clash = tenantRows.find((r) => r.slug === slug || r.db_name === sourceDb);
    if (clash) problems.push(`tenant ${clash.id} already holds the slug or the database name meant for tenant ${implicitId}`);
    else actions.push({ what: `insert tenant ${implicitId} (${slug}, ${sourceDb}, active)`, sql: `INSERT INTO ${m}.\`tenants\` (id, slug, db_name, status) VALUES (${implicitId}, ?, ?, 'active')`, params: [slug, sourceDb] });
  } else if (row1.slug !== want1.slug || row1.db_name !== want1.db_name || row1.status !== want1.status) {
    problems.push(`tenant ${implicitId} exists with other values (slug ${row1.slug}, db_name ${row1.db_name}, status ${row1.status}); expected (${slug}, ${sourceDb}, active)`);
  }
  if (tenantRows.length > (row1 ? 1 : 0)) notes.push(`${tenantRows.length - (row1 ? 1 : 0)} other tenant row(s) exist (left alone)`);

  let hostRows = [];
  if (have.tenant_hosts) [hostRows] = await conn.query(`SELECT hostname, tenant_id, role, kind, status FROM ${m}.\`tenant_hosts\` ORDER BY hostname`);
  const byName = new Map(hostRows.map((r) => [r.hostname, r]));
  for (const h of hosts) {
    if (h.kind === null) continue;                 // already a problem (no zone)
    const r = byName.get(h.hostname);
    if (!r) {
      actions.push({ what: `insert host ${h.hostname} (${h.role}, ${h.kind})${h.fromAppUrl ? ' — the app_url host' : ''}`, sql: `INSERT INTO ${m}.\`tenant_hosts\` (hostname, tenant_id, role, kind, status) VALUES (?, ${implicitId}, ?, ?, 'active')`, params: [h.hostname, h.role, h.kind] });
    } else if (Number(r.tenant_id) !== implicitId || r.role !== h.role || r.kind !== h.kind || r.status !== 'active') {
      problems.push(`host ${h.hostname} exists with other values (tenant ${r.tenant_id}, ${r.role}, ${r.kind}, ${r.status}); expected (tenant ${implicitId}, ${h.role}, ${h.kind}, active)`);
    }
  }
  const wanted = new Set(hosts.map((h) => h.hostname));
  for (const r of hostRows) {
    if (Number(r.tenant_id) === implicitId && !wanted.has(r.hostname)) {
      // A name the front-door stages switched off (`hostname remove`) keeps its
      // registry row, `off`: it serves nothing, and the app no longer serves
      // the name, so it is not among the source rows. That is the state those
      // stages leave, not drift; scripts/frontDoor.js `check` compares the two
      // tables row by row.
      if (r.status === 'off') { notes.push(`tenant ${implicitId} holds ${r.hostname} (${r.role}) switched off — left alone; \`node scripts/frontDoor.js check\` compares it with the hosts table`); continue; }
      problems.push(`tenant ${implicitId} has a host row the source does not: ${r.hostname} (${r.role}, ${r.status}) — not a day-one state; read it before going on`);
    }
  }
  return { problems, actions, notes, hosts, skipped, owed };
}

/**
 * The registry account's statements — printed, never run. No password is known here. `literal`: how the server
 * reads the schema name of the database-level GRANT (grantNaming) — the name is printed exact for it.
 */
function accountStatements({ masterDb, userName, userHost, literal }) {
  if (!ACCOUNT_RE.test(userName)) throw new Error('MASTER_DB_USER must be 1-32 characters of [A-Za-z0-9_]');
  if (!ACCOUNT_HOST_RE.test(userHost)) throw new Error('MASTER_DB_HOST is not an account host');
  const account = `'${userName}'@'${userHost}'`;
  return [
    `CREATE USER ${account} IDENTIFIED BY '<a new password — the value of MASTER_DB_PASSWORD>';`,
    `GRANT SELECT ON ${grantDb(masterDb, literal)}.* TO ${account};`,
  ];
}

/**
 * CHECK (default) or --apply. `conn` is ONE mysql2 promise connection.
 * → { ok, applied: number of statements run, pending: actions left }
 */
async function run(conn, { apply = false, masterDb = DEFAULT_MASTER, sourceDb, slug = DEFAULT_SLUG, implicitId = wiredId(), platformZone = null, appUrlEnv = null, userName = 'yc_registry', userHost = '%', log = console.log } = {}) {
  const opts = { masterDb, sourceDb, slug, platformZone, appUrlEnv, implicitId };
  const rerun = `node scripts/ycMasterCreate.js${masterDb === DEFAULT_MASTER ? '' : ` --database ${masterDb}`}`;
  log(`yc_master create — ${apply ? 'APPLY' : 'CHECK (read-only)'}; registry schema ${masterDb}; tenant ${implicitId} = (${slug}, ${sourceDb})`);

  // The account name is checked BEFORE anything is read or written: a bad one
  // must not surface after --apply has already created the schema.
  let account;
  let naming;
  try {
    accountStatements({ masterDb, userName, userHost, literal: true });
    naming = await grantNaming(conn);
    account = accountStatements({ masterDb, userName, userHost, literal: naming.literal });
  } catch (err) {
    log(`  ✗ ${err.message}`);
    log(`\nNO-GO — 1 problem(s) above; nothing was changed. Fix them, then: ${rerun}`);
    return { ok: false, applied: 0, pending: 0 };
  }

  let state = await inspect(conn, opts);
  const show = (s) => {
    for (const r of s.skipped) log(`  not copied: hosts row ${r.id} (role ${r.role}, status ${r.status})`);
    for (const n of s.notes) log(`  note: ${n}`);
    for (const p of s.problems) log(`  ✗ ${p}`);
  };
  show(state);
  if (state.problems.length) {
    log(`\nNO-GO — ${state.problems.length} problem(s) above; nothing was changed. Fix them, then: ${rerun}`);
    return { ok: false, applied: 0, pending: state.actions.length };
  }
  log(`  host rows held for tenant ${implicitId}: ${state.hosts.length}`);
  for (const h of state.hosts) log(`    ${h.hostname}  ${h.role}  ${h.kind}${h.fromAppUrl ? '  (app_url)' : ''}`);
  for (const a of state.actions) log(`  ${apply ? 'will' : 'would'}: ${a.what}`);

  let applied = 0;
  if (apply && state.actions.length) {
    await conn.query('SET SESSION lock_wait_timeout = 5');
    for (const a of state.actions) {
      await conn.query(a.sql, a.params || []);
      applied += 1;
      log(`  ✓ ${a.what}`);
    }
    state = await inspect(conn, opts);             // the end state, read again
    if (state.problems.length || state.actions.length) {
      show(state);
      for (const a of state.actions) log(`  ✗ still missing: ${a.what}`);
      log(`\nNO-GO — the end state is not what was written (${applied} statement(s) ran). Run again to resume: ${rerun} --apply`);
      return { ok: false, applied, pending: state.actions.length };
    }
  }

  log('\nThe registry account (run as root, once; this script does not):');
  for (const s of account) log(`  ${s}`);
  log(`  note: ${naming.text}`);

  if (state.actions.length) {
    log(`\nGO — ${state.actions.length} step(s) to run, nothing changed yet. Next: ${rerun} --apply`);
    return { ok: true, applied, pending: state.actions.length };
  }
  if ((state.owed || []).length) {
    // whole as it was made, and short of what a later script adds: never a silent "complete"
    const dbTail = masterDb === DEFAULT_MASTER ? '' : ` --database ${masterDb}`;
    log(`\nGO — ${masterDb} is as this script made it (${applied ? `${applied} statement(s) ran, end state verified` : 'nothing to do'}) and has ${state.owed.map((o) => OWED_TEXT[o]).join(' and ')} yet. Next: ${state.owed.map((o) => `node ${o}${dbTail}`).join(', then: ')}`);
    return { ok: true, applied, pending: 0, owed: [...state.owed] };
  }
  log(`\nGO — ${masterDb} is complete (${applied ? `${applied} statement(s) ran, end state verified` : 'nothing to do'}). Next: create the registry account above, then set MASTER_DATABASE / MASTER_DB_USER / MASTER_DB_PASSWORD on the service.`);
  return { ok: true, applied, pending: 0 };
}

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const at = argv.indexOf('--database');
  const masterDb = at >= 0 ? String(argv[at + 1] || '') : DEFAULT_MASTER;

  const adminHost = process.env.admin_host || process.env.host;
  const adminPort = process.env.admin_port ? Number(process.env.admin_port) : undefined;
  const adminUser = process.env.admin_user || process.env.user;
  const adminPass = process.env.admin_password !== undefined ? process.env.admin_password : process.env.password;
  const sourceDb = process.env.database;
  const slug = String(process.env.TENANT_SLUG || '').trim() || DEFAULT_SLUG;
  const platformZone = String(process.env.PLATFORM_APP_ZONE || '').trim().toLowerCase() || null;

  (async () => {
    let conn;
    try {
      for (const [k, v] of Object.entries({ host: adminHost, user: adminUser, database: sourceDb })) {
        if (!v) throw new Error(`missing connection env "${k}" (is .env present?)`);
      }
      try {
        const { ensureSqlProxy } = require('./ensure-sql-proxy');
        const proxy = await ensureSqlProxy();
        if (proxy && proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      } catch (e) {
        if (/proxy is not working/.test(e.message)) throw e;
        // ensure-sql-proxy is inert without DEV_SQL_PROXY_INSTANCE — ignore.
      }
      conn = mysql
        .createConnection({
          host: adminHost, ...(adminPort ? { port: adminPort } : {}), user: adminUser, password: adminPass,
          database: sourceDb, timezone: 'Z', connectTimeout: 15_000,
        })
        .promise();
      const r = await run(conn, {
        apply, masterDb, sourceDb, slug, platformZone, appUrlEnv: process.env.APP_URL || null,
        implicitId: require('../lib/tenant').rules.IMPLICIT_ID,    // env IMPLICIT_TENANT_ID, judged by the one rule (it throws on a value that is no id)
        userName: process.env.MASTER_DB_USER || 'yc_registry', userHost: process.env.MASTER_DB_HOST || '%',
      });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'start'}. Nothing was changed unless a ✓ line says so. Run again to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}

module.exports = { TENANT_ID_COMMENT, TENANT_ID_COMMENT_TEXT, TENANT_ID_COMMENT_BEFORE, run, inspect, ddl, shapeFaults, accountStatements, grantNaming, grantDb, patternGrants, cannotSee, kindOf, appUrlHost, COLUMNS, SHAPE, HOST_RE, HOST_CHECK, DEFAULT_MASTER, DOC_BUCKET, DOC_BUCKET_CHECK, BEFORE_DOC_BUCKET, STORAGE_BUCKETS, STORAGE_BUCKET_CHECK, BEFORE_STORAGE_BUCKETS, MIGRATIONS };
