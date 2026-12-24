-- ref/migrations/2026-12-24_yc_master_provisioning_ledger.sql
--
-- The provisioning ledger of the control-plane schema `yc_master` (tenancy T8e): what
-- creating each tenant has done so far, one row per tenant and step. Created by
-- scripts/ycMasterProvisioningLedger.js --apply (CHECK by default), after
-- scripts/ycMasterCreate.js has made the registry; written by
-- services/platform/provisionTenant.js through scripts/tenants.js. This file is the
-- record of the DDL that script runs; run the script, not this file.
--
-- `status` and the shape of `step` are CHECKs, case-sensitive ('c'), like every
-- enumeration of this schema. `detail` holds counts, ids and error codes - never a secret.

CREATE TABLE `yc_master`.`tenant_provisioning_steps` (
  `tenant_id` int unsigned NOT NULL COMMENT 'tenants.id of the tenant being created',
  `step` varchar(32) NOT NULL COMMENT 'The step''s name, lower-case letters and underscores (CHECK). The steps and their order are the STEPS list of services/platform/provisionTenant.js (validate, registry, database, schema, seed, verify), then credentials (the store-credentials verb) and activate',
  `status` varchar(16) NOT NULL COMMENT 'running | done | failed (CHECK). running = started and not finished: a run that stopped there, or one in progress. A step is done only when this says done AND the step''s own check of the real state agrees - the ledger is the record, never the authority',
  `started_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC. When the step last started',
  `finished_at` datetime DEFAULT NULL COMMENT 'UTC. When it last ended, done or failed. NULL while running',
  `detail` json DEFAULT NULL COMMENT 'What the step left: counts, ids, an error CODE, for the schema step how many statements of which template ran. Codes and ids only - NEVER a password, a key or any other secret, and never an error''s text',
  PRIMARY KEY (`tenant_id`,`step`),
  CONSTRAINT `fk_tenant_provisioning_steps_tenant` FOREIGN KEY (`tenant_id`) REFERENCES `yc_master`.`tenants` (`id`),
  CONSTRAINT `chk_tenant_provisioning_steps_step` CHECK (regexp_like(`step`, '^[a-z][a-z_]{0,31}$', 'c')),
  CONSTRAINT `chk_tenant_provisioning_steps_status` CHECK (regexp_like(`status`, '^(running|done|failed)$', 'c'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='The provisioning ledger: what creating each tenant has done so far, one row per tenant and step (the latest outcome of that step). Written by services/platform/provisionTenant.js through scripts/tenants.js; a run that stopped is resumed from the first step that is not done. Control plane only - no business data, no secret.';
