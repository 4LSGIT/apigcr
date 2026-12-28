-- ref/migrations/2026-12-29_yc_master_tenant_migrations.sql
--
-- The applied ledger of migrations of the control-plane schema `yc_master` (tenancy PC1): which
-- migration script was run on which tenant's schema, when, and how it ended - one row per
-- tenant per run of `node scripts/tenants.js migrate <script> --apply`, written by
-- services/platform/migrateTenants.js when the script has ended. Created by
-- scripts/ycMasterMigrationsLedger.js --apply (CHECK by default) on a registry that is already
-- there, and by scripts/ycMasterCreate.js with a new one. This file is the record of the DDL
-- those scripts run; run the script, not this file.
--
-- `outcome` and the shapes of `script` and `script_sha256` are CHECKs, case-sensitive ('c'),
-- like every enumeration of this schema. No row holds a secret: the arguments handed on to a
-- script are recorded, and a password is never an argument.

CREATE TABLE `yc_master`.`tenant_migrations` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT COMMENT 'One row per tenant per run of scripts/tenants.js migrate --apply. Rows are only ever added',
  `tenant_id` int unsigned NOT NULL COMMENT 'tenants.id of the tenant whose schema the script was run on',
  `script` varchar(191) NOT NULL COMMENT 'The migration script, as a path from the repository root with forward slashes: scripts/<file>.js (CHECK). What a migration is keyed by, with script_sha256',
  `script_sha256` char(64) NOT NULL COMMENT 'sha256 of the script file''s bytes when it was run, lower-case hex (CHECK). Two rows of one script with different values ran different versions of the file',
  `args` varchar(500) DEFAULT NULL COMMENT 'The arguments handed on to the script after --, as the text of a JSON array. NULL = none. NEVER a secret: a password is never an argument',
  `outcome` varchar(16) NOT NULL COMMENT 'applied | failed | timeout (CHECK). applied = the script exited 0 when run with --apply on this tenant''s schema (a second run that found nothing to do is applied too). failed = any other exit, or it could not be started. timeout = stopped by the runner at its time limit. A tenant is up to date on a script when its LATEST row for it says applied',
  `exit_code` int DEFAULT NULL COMMENT 'The script''s exit code. NULL = it did not exit by itself (stopped by a signal - every timeout - or never started)',
  `last_line` varchar(500) DEFAULT NULL COMMENT 'The last non-empty line the script wrote to stdout, cut to 500 characters: by convention its GO / NO-GO line. NULL = it wrote none',
  `started_at` datetime NOT NULL COMMENT 'UTC. When the runner started the script for this tenant',
  `finished_at` datetime NOT NULL COMMENT 'UTC. When the script ended. The row is written then, never before',
  PRIMARY KEY (`id`),
  KEY `idx_tenant_migrations_tenant_script` (`tenant_id`,`script`),
  KEY `idx_tenant_migrations_script` (`script`),
  CONSTRAINT `fk_tenant_migrations_tenant` FOREIGN KEY (`tenant_id`) REFERENCES `yc_master`.`tenants` (`id`),
  CONSTRAINT `chk_tenant_migrations_script` CHECK (regexp_like(`script`, '^scripts/[A-Za-z0-9._-]{1,180}[.]js\\z', 'c')),
  CONSTRAINT `chk_tenant_migrations_sha256` CHECK (regexp_like(`script_sha256`, '^[0-9a-f]{64}\\z', 'c')),
  CONSTRAINT `chk_tenant_migrations_outcome` CHECK (regexp_like(`outcome`, '^(applied|failed|timeout)\\z', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The applied ledger of migrations: which migration script was run on which tenant''s schema, when, and how it ended. Written by services/platform/migrateTenants.js through scripts/tenants.js migrate --apply, one row per tenant per run, after the script ended; a CHECK run writes nothing. The record, never the authority: a script is run again to find out what is left. A migration applied before this table existed, or by running its script directly, has no row. Control plane only - no business data, no secret.';
