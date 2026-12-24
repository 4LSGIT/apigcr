-- ref/migrations/2026-12-24_court_docs_tables.sql
--
-- court-docs S2: the two tables behind automatic filing of court documents
-- (lib/courtDocName.js, services/courtDocFilingService.js).
--
-- court_docket_entries — ONE row per docket document, whichever way it reached
--   us: the court's notice of electronic filing, or a PDF somebody downloaded.
--   docket_key ("25-04092#54", "25-04172#131-1") is UNIQUE, and that is the
--   whole point of the table: the notice and the file are the same entry, so
--   whatever is done once per entry (file it, read it for deadlines) claims
--   this row and cannot be done twice.
--
-- court_doc_files — ONE row per file the filing sweep has looked at, keyed on
--   the storage provider's move-stable handle. It is the LOG of what was moved
--   where and why (from_path → to_path, the name it was given, where the title
--   came from), the record of what was left for a person and why, and the place
--   a reviewer signs off a move. Nothing is deleted from storage by this
--   feature; a wrong move is undone by moving the file back from to_path.
--
-- Purely additive: two new tables, no change to an existing one. Nothing reads
-- or writes them until the S2 backend deploys.
--
-- APPLIED BY scripts/courtDocsS2Tables.js --apply (one connection,
-- lock_wait_timeout = 5, CREATE IF NOT EXISTS, then a verify of both tables'
-- columns and keys; ONE GO / NO-GO line). This file is the dated record.
--
-- inbox_external_id and content_hash are utf8mb4_bin ON PURPOSE
-- (SCHEMA_CONVENTIONS: opaque case-sensitive tokens, never join keys to the
-- core tables); both join tests/schemaCollationBin.test.js BIN_COLUMNS in the
-- commit that lands after this has run.

CREATE TABLE IF NOT EXISTS court_docket_entries (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  docket_key          VARCHAR(40)  NOT NULL COMMENT 'lib/courtDocName docketKey: <bare case no>#<doc no>[-<attachment no>]. The identity shared by the notice and the downloaded file.',
  case_number         VARCHAR(20)  NOT NULL COMMENT 'Bare case number as in docket_key (no judge initials, adversary padded to 5 digits).',
  doc_no              INT UNSIGNED NOT NULL,
  att_no              INT UNSIGNED NULL     COMMENT 'Attachment number; NULL = the main document.',
  case_id             VARCHAR(20)  NULL     COMMENT 'cases.case_id when the case number resolved; NULL until it does.',
  notice_email_log_id INT          NULL     COMMENT 'email_log.id of the notice of electronic filing this entry was matched to, if any.',
  docket_text         TEXT         NULL     COMMENT 'The notice''s docket text, as mailed.',
  filed_date          DATE         NULL     COMMENT 'Court filed date (from the notice or the PDF stamp).',
  file_id             BIGINT UNSIGNED NULL  COMMENT 'court_doc_files.id of the copy filed in the case folder; NULL = not filed yet.',
  created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_court_docket_entries_key (docket_key),
  KEY idx_court_docket_entries_case (case_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='One row per court docket document, from either source (notice email or downloaded PDF). docket_key UNIQUE is the once-per-entry claim.';

CREATE TABLE IF NOT EXISTS court_doc_files (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  inbox_external_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT 'Storage provider''s move-stable handle of the file (Dropbox id:…). The same handle before and after the move.',
  source            VARCHAR(20)  NOT NULL DEFAULT 'folder' COMMENT 'How the file reached us: folder (the to-sort folder) | freelook (fetched from a notice link). App-validated.',
  content_hash      CHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL COMMENT 'Provider content hash; equal hashes = the same bytes.',
  size_bytes        BIGINT UNSIGNED NULL,
  original_name     VARCHAR(255)  NULL COMMENT 'File name as found (show_temp-3.pdf).',
  from_path         VARCHAR(1024) NULL COMMENT 'Where it was found.',
  status            VARCHAR(20)   NOT NULL COMMENT 'moving | filed | duplicate | review | error. App-validated. moving = the move was started and not yet confirmed.',
  reason            VARCHAR(60)   NULL COMMENT 'Why it is in review/duplicate/error: no_stamp, mixed, no_case, no_folder, name_taken, key_taken, parse_failed, …',
  detail            VARCHAR(500)  NULL,
  docket_key        VARCHAR(40)   NULL COMMENT 'court_docket_entries.docket_key when the file identified itself.',
  case_id           VARCHAR(20)   NULL,
  title             VARCHAR(255)  NULL COMMENT 'The short title used in the file name.',
  title_source      VARCHAR(10)   NULL COMMENT 'ai | rule | human — where the title came from.',
  filed_name        VARCHAR(255)  NULL COMMENT 'The name it was given.',
  to_path           VARCHAR(1024) NULL COMMENT 'Where it was moved to. Moving it back from here undoes the filing.',
  filed_at          DATETIME      NULL COMMENT 'UTC.',
  attempts          INT UNSIGNED  NOT NULL DEFAULT 1 COMMENT 'Sweeps that have evaluated this file.',
  last_seen_at      DATETIME      NULL COMMENT 'UTC; last sweep that evaluated it.',
  reviewed_at       DATETIME      NULL COMMENT 'UTC; when a person signed off this row.',
  reviewed_by       INT           NULL COMMENT 'users.user',
  review_note       VARCHAR(500)  NULL,
  created_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_court_doc_files_external (inbox_external_id),
  KEY idx_court_doc_files_status (status, filed_at),
  KEY idx_court_doc_files_key (docket_key),
  KEY idx_court_doc_files_hash (content_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='One row per file the court-document filing sweep evaluated: the move log (from_path -> to_path), what was left for a person and why, and the reviewer sign-off.';
