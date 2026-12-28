-- ref/migrations/2026-12-28_yc_master_doc_bucket.sql
--
-- `tenants.doc_bucket` on the control-plane schema `yc_master`: the NAME of a tenant's
-- document bucket, NULL when it has none, unique across tenants, its shape a CHECK
-- (services/gcsDocumentProvider.js BUCKET_SHAPE). Added to a registry made before the
-- column by scripts/ycMasterDocBucket.js --apply (CHECK by default); a new registry is
-- created with it (scripts/ycMasterCreate.js). Written by scripts/tenants.js alone
-- (provision --doc-bucket, set-doc-bucket). This file is the record of the statement that
-- script runs; run the script, not this file. It is filed with the script: the date it
-- was applied is recorded here once `--apply` has run on production.
--
-- ONE statement: the column, its unique key and its CHECK arrive together or not at all.
-- ALGORITHM=COPY because the engine adds a CHECK constraint by no other (MySQL 8.4 refuses
-- INSTANT and INPLACE for it); the table holds a handful of rows.
-- The service asks information_schema for the column before it reads it
-- (lib/tenantRegistry.js), so this statement and the code that reads the column can reach
-- production in either order. Preferred: the code first, then the script. A registry load
-- that straddles the ALTER is refused once by the engine (ER_TABLE_DEF_CHANGED) and keeps
-- its last good registry: a warning alert (tenant_registry_load_failed) under this code,
-- the same alert at error severity under a revision of the service from before it.
-- The ALTER also needs the metadata lock of the tables with a foreign key to `tenants`
-- (tenant_hosts, tenant_credentials, tenant_provisioning_steps): a transaction open on any
-- of them, as on `tenants`, makes the script give up after 3 s having changed nothing.

ALTER TABLE `yc_master`.`tenants`
  ADD COLUMN `doc_bucket` varchar(63) DEFAULT NULL COMMENT 'The NAME of this tenant''s document bucket (Google Cloud Storage), or NULL: it has none. The platform''s bucket prefix, lower-case, 63 characters at most (CHECK); unique - no two tenants share a bucket. Written ONLY by scripts/tenants.js as root (provision --doc-bucket, set-doc-bucket), never by the app, and NOT a setting: a firm''s superuser can write its own settings. Read by lib/tenantRegistry.js into the tenant''s record (docBucket). For tenant 1 the column is NOT read: its bucket is the service''s DOC_BUCKET' AFTER `schema_version`,
  ADD UNIQUE KEY `uq_tenants_doc_bucket` (`doc_bucket`),
  ADD CONSTRAINT `chk_tenants_doc_bucket` CHECK (regexp_like(`doc_bucket`, '^lsg-yc-docs-[a-z0-9-]{0,50}[a-z0-9]\\z', 'c')),
  ALGORITHM=COPY, LOCK=SHARED;
