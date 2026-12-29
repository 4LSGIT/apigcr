-- ref/migrations/2026-12-29_client_upload_batches_files_comment.sql
--
-- Storage-seam D5c-2d. The comment of client_upload_batches.files: on storage
-- that hands out keys an entry also holds the fields of a file registered by
-- its key. Comment only: same type, collation, nullability and position; no
-- row changes. Applied by scripts/clientUploadBatchFilesComment.js (CHECK by
-- default, --apply, --database <schema>), per tenant schema; this file is the
-- record of its one statement.

ALTER TABLE `client_upload_batches` MODIFY COLUMN `files` mediumtext COLLATE utf8mb4_general_ci NOT NULL
  COMMENT 'JSON array [{name, item_id, item_name, landed_at}], one entry per landed call, capped at 200 (file_count keeps counting). The page''s close rewrites it as the merged list (landed first, then names only the page reported). On storage that hands out keys an entry also holds key, source, placement (case|unsorted), orig (the name the client''s file had; name is then the registered one) and document_id - or, while the file is not registered, error (and gone / transient). services/clientUploadKeyService.js';
