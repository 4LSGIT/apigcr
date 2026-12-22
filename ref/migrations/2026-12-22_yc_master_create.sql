-- ref/migrations/2026-12-22_yc_master_create.sql
--
-- The control-plane schema `yc_master` (tenancy T8a): which tenants this deployment
-- has and which host names are theirs. Created by scripts/ycMasterCreate.js --apply
-- (CHECK by default; it also writes the day-one rows, read from the live database:
-- tenant 1 and the active app / public / portal rows of its hosts table — no row is
-- recorded here, the repository is public). This file is the record of the DDL that
-- script runs, statement for statement; run the script, not this file.
--
-- Every enumeration and every name shape is a CHECK, case-sensitive ('c'): the tables
-- are utf8mb4_general_ci, under which `Active` = `active`, and a row lib/tenant.js
-- refuses at load costs far more than an INSERT the engine refuses.

CREATE DATABASE `yc_master` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;

CREATE TABLE `yc_master`.`tenants` (
  `id` int unsigned NOT NULL COMMENT 'The tenant''s number, forever, 1 or more (CHECK: lib/tenant.js refuses a whole load that carries id 0). NOT auto-increment: the id is inside every token and task name the app mints, so it is chosen when the tenant is created and never reused or changed. 1 is the first firm (the implicit tenant of lib/tenant.js)',
  `slug` varchar(63) NOT NULL COMMENT 'Short lower-case label, one DNS label: [a-z0-9-], starting with a letter or digit. Used in logs, keys and the tenant''s name on the platform app zone. Never changes for a running process: lib/tenant.js refuses a load in which a known id carries another slug',
  `db_name` varchar(64) NOT NULL COMMENT 'The MySQL schema holding this tenant''s data. Lower-case [a-z0-9_], at most 32 characters, unique whatever the case: every named lock is suffixed with the schema name (lib/dbLock.js), so two names differing only by case, or one carrying a colon, would share or break locks',
  `status` varchar(16) NOT NULL DEFAULT 'provisioning' COMMENT 'provisioning | active | suspended (CHECK, and lib/tenant.js at every load). active and suspended are LIVE: the app knows the tenant. suspended = live but its scheduled jobs do not run. provisioning = being created, not live. NOTE: the first load that sees a SECOND row here, in any status, ends the app''s one-tenant allowance for the life of each process (code that names no tenant then fails instead of answering tenant 1) - within about a minute on every instance',
  `credential_ref` varchar(255) DEFAULT NULL COMMENT 'Reserved: the name of this tenant''s database credentials in a secret store. NULL = not used (credentials are in tenant_credentials, or for tenant 1 in the service''s environment). Read by nothing yet',
  `schema_version` varchar(64) DEFAULT NULL COMMENT 'Reserved for the migration runner: the last migration applied to this tenant''s schema. NULL = not recorded. Read by nothing yet',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC',
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT 'UTC',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_tenants_slug` (`slug`),
  UNIQUE KEY `uq_tenants_db_name` (`db_name`),
  CONSTRAINT `chk_tenants_id` CHECK (`id` >= 1),
  CONSTRAINT `chk_tenants_slug` CHECK (regexp_like(`slug`, '^[a-z0-9][a-z0-9-]{0,62}$', 'c')),
  CONSTRAINT `chk_tenants_db_name` CHECK (regexp_like(`db_name`, '^[a-z0-9_]{1,32}$', 'c')),
  CONSTRAINT `chk_tenants_status` CHECK (regexp_like(`status`, '^(provisioning|active|suspended)$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The tenants of this deployment: one row per firm. Control plane only - no business data. Kept NARROW on purpose: billing, plan limits, feature flags and usage each get their OWN table keyed by tenant_id, never a column here. Read by lib/tenantRegistry.js (every 60 s per instance) when the service''s MASTER_DATABASE names this schema.';

CREATE TABLE `yc_master`.`tenant_hosts` (
  `hostname` varchar(253) NOT NULL COMMENT 'A host name in NORMAL FORM: lower-case, no scheme, no port, no path, no trailing dot; at least two labels, the last not all digits (no IP address, no localhost). The primary key - the one authority for which tenant a host name belongs to. Every writer normalizes before it writes; the CHECK refuses anything else',
  `tenant_id` int unsigned NOT NULL COMMENT 'tenants.id this host belongs to',
  `role` varchar(16) NOT NULL COMMENT 'app | public | portal (CHECK): a host of the staff app, of the firm''s client-facing pages, or of the client portal - the roles of a tenant''s own hosts table',
  `kind` varchar(16) NOT NULL COMMENT 'platform | custom (CHECK). platform = a name on the platform''s own app zone; custom = a name on a domain the firm owns',
  `status` varchar(16) NOT NULL DEFAULT 'active' COMMENT 'active | pending | off (CHECK). Only active rows are a tenant''s hosts; the others are kept and ignored',
  `verified_at` datetime DEFAULT NULL COMMENT 'UTC. When the platform last verified that the name reaches this deployment. NULL = not verified by the platform (the day-one rows, copied from tenant 1''s hosts table, carry NULL)',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC',
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT 'UTC',
  PRIMARY KEY (`hostname`),
  KEY `idx_tenant_hosts_tenant` (`tenant_id`),
  CONSTRAINT `fk_tenant_hosts_tenant` FOREIGN KEY (`tenant_id`) REFERENCES `yc_master`.`tenants` (`id`),
  CONSTRAINT `chk_tenant_hosts_hostname` CHECK (regexp_like(`hostname`, '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+(?![0-9]+$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$', 'c')),
  CONSTRAINT `chk_tenant_hosts_role` CHECK (regexp_like(`role`, '^(app|public|portal)$', 'c')),
  CONSTRAINT `chk_tenant_hosts_kind` CHECK (regexp_like(`kind`, '^(platform|custom)$', 'c')),
  CONSTRAINT `chk_tenant_hosts_status` CHECK (regexp_like(`status`, '^(active|pending|off)$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Which host names belong to which tenant. Loaded with tenants by lib/tenantRegistry.js. Not yet what routes a request: until the resolver slice a tenant''s own hosts table still decides, and this table is a copy of its active rows.';

CREATE TABLE `yc_master`.`tenant_credentials` (
  `tenant_id` int unsigned NOT NULL COMMENT 'tenants.id',
  `role` varchar(16) NOT NULL COMMENT 'app | ro | report (CHECK): the tenant''s main, read-only and report database accounts',
  `username` varchar(64) NOT NULL COMMENT 'The MySQL account name for this tenant and role; granted on that tenant''s schema only',
  `password_enc` text NOT NULL COMMENT 'The account''s password, ENCRYPTED with the key the service holds in MASTER_CREDENTIALS_KEY. Never plain text',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC',
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP COMMENT 'UTC',
  PRIMARY KEY (`tenant_id`,`role`),
  CONSTRAINT `fk_tenant_credentials_tenant` FOREIGN KEY (`tenant_id`) REFERENCES `yc_master`.`tenants` (`id`),
  CONSTRAINT `chk_tenant_credentials_role` CHECK (regexp_like(`role`, '^(app|ro|report)$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Database credentials per tenant and role, encrypted. Tenant 1 has no row: it keeps the credentials in the service''s environment. Created empty; read by nothing until the pool factory slice.';
