-- ref/migrations/2026-12-30_yc_master_storage_buckets.sql
--
-- `tenants.uploads_bucket` and `tenants.archive_bucket` on the control-plane schema `yc_master`: the
-- NAME of a tenant's uploads bucket and of its comms-archive bucket, NULL when it has none. Each is unique
-- across tenants and its shape a CHECK (Google Cloud Storage's own rule for a bucket name: lib/tenant.js
-- BUCKET_NAME_RE, as the engine reads it); a third CHECK holds the three bucket names of one row apart
-- (these two and doc_bucket). One name on two ROWS in different columns is beyond a CHECK: lib/tenant.js
-- refuses it at every registry load (neither holder gets the bucket) and scripts/tenants.js at every write.
-- Added to a registry made before the columns by scripts/ycMasterStorageBuckets.js --apply (CHECK by
-- default), which needs doc_bucket to be there (2026-12-28_yc_master_doc_bucket.sql); a new registry is
-- created with them (scripts/ycMasterCreate.js). Written by scripts/tenants.js alone (set-uploads-bucket,
-- set-archive-bucket). This file is the record of the statement that script runs; run the script, not this
-- file. It is filed with the script: the date it was applied is recorded here once `--apply` has run on
-- production.
--
-- Nothing reads the two columns into use yet but the registry loader (a tenant's record carries
-- uploadsBucket and archiveBucket; lib/tenantDb.js uploadsBucketFor / archiveBucketFor answer them): the
-- uploads and comms-archive readers still read the settings gcs_bucket and comms_archive_bucket.
--
-- ONE statement: both columns, both unique keys and the three CHECKs arrive together or not at all.
-- Its first line writes doc_bucket's COMMENT as it reads now: the one 2026-12-28_yc_master_doc_bucket.sql
-- wrote says "For tenant 1 the column is NOT read", and the tenant meant is the environment-wired one,
-- whatever its id. Nothing of that column changes but the comment. (On a registry that has the two columns
-- and still that first comment, the script runs that one line alone.)
-- ALGORITHM=COPY because the engine adds a CHECK constraint by no other; the table holds a handful of rows.
-- The service asks information_schema for the columns before it reads them (lib/tenantRegistry.js), so
-- this statement and the code that reads them can reach production in either order. Preferred: the code
-- first, then the script. A registry load that straddles the ALTER is refused once by the engine
-- (ER_TABLE_DEF_CHANGED) and keeps its last good registry: a warning alert (tenant_registry_load_failed).
-- The ALTER also needs the metadata lock of the tables with a foreign key to `tenants` (tenant_hosts,
-- tenant_credentials, tenant_provisioning_steps, tenant_migrations): a transaction open on any of them, as
-- on `tenants`, makes the script give up after 3 s having changed nothing.

ALTER TABLE `yc_master`.`tenants`
  MODIFY COLUMN `doc_bucket` varchar(63) DEFAULT NULL COMMENT 'The NAME of this tenant''s document bucket (Google Cloud Storage), or NULL: it has none. The platform''s bucket prefix, lower-case, 63 characters at most (CHECK); unique - no two tenants share a bucket. Written ONLY by scripts/tenants.js as root (provision --doc-bucket, set-doc-bucket), never by the app, and NOT a setting: a firm''s superuser can write its own settings. Read by lib/tenantRegistry.js into the tenant''s record (docBucket). For the environment-wired tenant the column is NOT read: its bucket is the service''s DOC_BUCKET',
  ADD COLUMN `uploads_bucket` varchar(222) DEFAULT NULL COMMENT 'The NAME of this tenant''s uploads bucket (Google Cloud Storage: the files of pages, forms and videos, readable by anyone who has the link), or NULL: it has none. A bucket name by Google''s own rule, lower-case, 222 characters at most (CHECK) - it may be named as a host is; unique, and never the name in doc_bucket or archive_bucket of ANY row (same row: CHECK; another row: lib/tenant.js at every load, where neither holder gets it). Written ONLY by scripts/tenants.js as root (set-uploads-bucket), never by the app, and NOT a setting: a firm''s superuser can write its own settings. Read by lib/tenantRegistry.js into the tenant''s record (uploadsBucket). For the environment-wired tenant the column is NOT read: its bucket is the service''s GCS_BUCKET' AFTER `doc_bucket`,
  ADD COLUMN `archive_bucket` varchar(222) DEFAULT NULL COMMENT 'The NAME of this tenant''s comms-archive bucket (Google Cloud Storage: call recordings, MMS and mail bytes - PRIVATE, never the uploads bucket), or NULL: it has none. A bucket name by Google''s own rule, lower-case, 222 characters at most (CHECK); unique, and never the name in doc_bucket or uploads_bucket of ANY row (same row: CHECK; another row: lib/tenant.js at every load, where neither holder gets it). Written ONLY by scripts/tenants.js as root (set-archive-bucket), never by the app, and NOT a setting: a firm''s superuser can write its own settings. Read by lib/tenantRegistry.js into the tenant''s record (archiveBucket). For the environment-wired tenant the column is NOT read: its bucket is the service''s COMMS_ARCHIVE_BUCKET' AFTER `uploads_bucket`,
  ADD UNIQUE KEY `uq_tenants_uploads_bucket` (`uploads_bucket`),
  ADD UNIQUE KEY `uq_tenants_archive_bucket` (`archive_bucket`),
  ADD CONSTRAINT `chk_tenants_uploads_bucket` CHECK (regexp_like(`uploads_bucket`, '^(?=.{3})(?!goog)(?![0-9]{1,63}([.][0-9]{1,63}){3}\\z)[a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?)*\\z', 'c')),
  ADD CONSTRAINT `chk_tenants_archive_bucket` CHECK (regexp_like(`archive_bucket`, '^(?=.{3})(?!goog)(?![0-9]{1,63}([.][0-9]{1,63}){3}\\z)[a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?([.][a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?)*\\z', 'c')),
  ADD CONSTRAINT `chk_tenants_buckets_distinct` CHECK ((`doc_bucket` <> `uploads_bucket`) and (`doc_bucket` <> `archive_bucket`) and (`uploads_bucket` <> `archive_bucket`)),
  ALGORITHM=COPY, LOCK=SHARED;
