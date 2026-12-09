-- Follow-ups F1 — the follow-up list tables, the transcripts keyset index, the
-- sweep's settings and its job row (ref/FOLLOWUPS_DESIGN.md §4, §5, §13).
-- Applied by scripts/followupsF1Migrate.js in two stages: --apply (CHECK by default;
-- ONE connection, lock_wait_timeout 5; resumable — each step runs only when the live
-- state lacks it) BEFORE the F1 backend, and --job (the last statement below) AFTER
-- the deploy and the dark backfill: it refuses unless the live build's commit
-- registers followup_sweep, since a tick against a backend without it fails and
-- raises an error alert every 10 minutes. Order: --apply → land/deploy →
-- --backfill-days 14 (switch still '0') → --job → turn followup_sweep_enabled on.
-- The script is the record of the checks around these statements (column types the
-- new columns point at, the shape of an existing table, the end state); the
-- statements below are its TABLES, CT_INDEX, SEED and (--job) JOB. --job runs a plain
-- INSERT once its own check, under GET_LOCK, has found no row: idempotency_key has no
-- UNIQUE, so nothing else stops a duplicate.
-- followup_items / followup_events are lib/sqlGuard SENSITIVE; none of the three is
-- in the report manifest, so no regrant.

SET SESSION lock_wait_timeout = 5;

CREATE TABLE `followup_items` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `party_key` varchar(300) NOT NULL COMMENT 'who is waiting: contact:<contacts.contact_id> when an ACTIVE contact_phones / contact_emails row (end_date IS NULL) holds the identifier, else phone:<10 digits>, else email:<lowercased bare address>. The sweep re-keys an unknown identifier that became a contact (event rekeyed) or folds it into the contact''s open item (close_reason merged)',
  `contact_id` int unsigned DEFAULT NULL COMMENT 'contacts.contact_id (FK by convention) when party_key is contact:<id>; NULL = an unknown number or address',
  `case_id` varchar(20) DEFAULT NULL COMMENT 'cases.case_id (FK by convention): the best linked matter. NULL until F2 links it',
  `state` varchar(10) NOT NULL DEFAULT 'open' COMMENT 'open | snoozed | done | dismissed — app-validated (services/followupSweepService.js STATES)',
  `open_uniq` varchar(300) GENERATED ALWAYS AS (if((`state` in (_utf8mb4'open',_utf8mb4'snoozed')),`party_key`,NULL)) VIRTUAL COMMENT 'GENERATED: party_key while open or snoozed, else NULL. UNIQUE uk_followup_open = at most ONE open item per party (the contact_phones.is_primary_uniq pattern): a racing second insert fails ER_DUP_ENTRY and the writer re-runs against the winner. Writers lock the open item with SELECT … WHERE open_uniq = ? FOR UPDATE',
  `opened_at` datetime NOT NULL COMMENT 'UTC: the first inbound''s time (mail LEAST(date, ingested_at), texts processed_at, calls raw_extra.started_at) — never log.log_date, which is firm-local naive',
  `last_inbound_at` datetime DEFAULT NULL COMMENT 'UTC: the latest inbound. An outbound later than this, sent outside YisraCase, closes the item replied',
  `last_outbound_at` datetime DEFAULT NULL COMMENT 'UTC: the latest outbound seen to the party while the item was open',
  `channels` set('email','sms','call','voicemail','web') NOT NULL DEFAULT '' COMMENT 'every channel the party used since the item opened; voicemail is marked from a transcript, never opens an item',
  `inbound_count` int unsigned NOT NULL DEFAULT '0' COMMENT 'inbound messages / calls since opened (a merge adds the loser''s)',
  `category` varchar(20) DEFAULT NULL COMMENT 'F2 triage: client | lead | counsel | court_trustee | vendor | staff | spam | personal | unknown. NULL = not triaged',
  `needs_reply` tinyint(1) DEFAULT NULL COMMENT 'F2 triage; NULL = not triaged',
  `want` varchar(255) DEFAULT NULL COMMENT 'F2 triage: one line, what the person wants (comms content — the table is in the sqlGuard sensitive tier)',
  `suggested_action` varchar(255) DEFAULT NULL COMMENT 'F2 triage: one line',
  `priority` varchar(16) DEFAULT NULL COMMENT 'F2 triage + rules',
  `due_at` datetime DEFAULT NULL COMMENT 'UTC; F2 rules / F5 the promised response time',
  `owner_user_id` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention); F2 routing',
  `snooze_until` datetime DEFAULT NULL COMMENT 'UTC; set with state snoozed (F4). A new inbound re-opens a snoozed item and clears it',
  `closed_at` datetime DEFAULT NULL COMMENT 'UTC: when it closed (for replied, the reply''s own time)',
  `closed_by` tinyint DEFAULT NULL COMMENT 'users.user who closed it; NULL with closed_at set = the system',
  `close_reason` varchar(20) DEFAULT NULL COMMENT 'replied | manual | dismissed | no_reply_needed | merged — app-validated (CLOSE_REASONS)',
  `ack_sent_at` datetime DEFAULT NULL COMMENT 'UTC; F5 acknowledgement bookkeeping',
  `ack_channel` varchar(10) DEFAULT NULL COMMENT 'F5: email | sms',
  `source_refs` json DEFAULT NULL COMMENT 'the newest 10 sources: [{t: table, id, at: ISO UTC}], newest first',
  `ai_call_id` int DEFAULT NULL COMMENT 'ai_calls.id of the latest triage (F2)',
  `triaged_at` datetime DEFAULT NULL COMMENT 'UTC (F2)',
  `triage_hash` char(64) DEFAULT NULL COMMENT 'F2: hash of the triage inputs; re-triage only when it changes',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_followup_open` (`open_uniq`),
  KEY `idx_followup_state` (`state`,`last_inbound_at`),
  KEY `idx_followup_contact` (`contact_id`),
  KEY `idx_followup_case` (`case_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups (ref/FOLLOWUPS_DESIGN.md §4): one row per party waiting on the firm, kept by services/followupSweepService.js. Comms content — lib/sqlGuard sensitive tier';

CREATE TABLE `followup_events` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `item_id` int unsigned NOT NULL COMMENT 'followup_items.id (FK by convention)',
  `at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC: when it was written (the pool runs UTC)',
  `actor` varchar(16) NOT NULL COMMENT 'system (the sweep) | cta (a digest button, F6) | user:<users.user> (the page, F4) — app-validated',
  `action` varchar(24) NOT NULL COMMENT 'opened | inbound | reopened | replied | marked | rekeyed | merged | absorbed (F1, services/followupSweepService.js EVENT_ACTIONS); later slices add theirs — app-validated',
  `detail` json DEFAULT NULL COMMENT 'opened / inbound / reopened / replied / marked: {source: {t, id}, channel}; rekeyed: {from, to}; merged: {into, party_key}; absorbed: {from, party_key}',
  PRIMARY KEY (`id`),
  KEY `idx_fe_item` (`item_id`,`at`),
  KEY `idx_fe_at` (`at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups: every state change of a followup_items row — the cross-check against yesterday. Comms metadata — lib/sqlGuard sensitive tier';

CREATE TABLE `followup_cursors` (
  `source` varchar(32) NOT NULL COMMENT 'mail_messages | phone_event_log | comms_transcripts',
  `last_id` bigint unsigned NOT NULL DEFAULT '0' COMMENT 'the last processed row''s id (PRIMARY KEY of the source; for comms_transcripts the id half of (updated_at, id))',
  `last_ts` datetime DEFAULT NULL COMMENT 'comms_transcripts only: updated_at (UTC) of the last processed row. NULL for the id-keyed sources',
  `updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`source`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups: the sweep''s position per source. Written with each applied event in one transaction (exactly once); moved back only by scripts/followupsF1Migrate.js --backfill-days';

ALTER TABLE `comms_transcripts` ADD KEY `idx_ct_updated` (`updated_at`, `id`), ALGORITHM=INPLACE, LOCK=NONE;

-- Cursors start at "now": the newest row of each source (comms_transcripts: its
-- newest updated_at and the highest id in that second). Values are read at apply time.
INSERT IGNORE INTO followup_cursors (source, last_id, last_ts)
  SELECT 'mail_messages', COALESCE(MAX(id), 0), NULL FROM mail_messages;
INSERT IGNORE INTO followup_cursors (source, last_id, last_ts)
  SELECT 'phone_event_log', COALESCE(MAX(id), 0), NULL FROM phone_event_log;
INSERT IGNORE INTO followup_cursors (source, last_id, last_ts)
  SELECT 'comms_transcripts', COALESCE(MAX(id), 0), MAX(updated_at) FROM comms_transcripts
   WHERE updated_at = (SELECT MAX(updated_at) FROM comms_transcripts);

-- Settings, seeded only where absent (this firm's values; the sweep ships dark).
INSERT IGNORE INTO app_settings (`key`, `value`) VALUES ('followup_sweep_enabled', '0');
INSERT IGNORE INTO app_settings (`key`, `value`) VALUES ('followup_mailbox_ids', '2');
INSERT IGNORE INTO app_settings (`key`, `value`) VALUES ('followup_excluded_lines', '');
INSERT IGNORE INTO app_settings (`key`, `value`) VALUES ('followup_drop_labels', '["Court Notices","Cash App","Marketing","Clio","IT","Court News","ICLE","NACBA","Detroit Bar Association"]');
INSERT IGNORE INTO app_settings (`key`, `value`) VALUES ('followup_drop_senders', '["*noreply*@*","*no-reply*@*","*donotreply*@*","*do-not-reply*@*","mailer-daemon@*","postmaster@*"]');
INSERT IGNORE INTO app_settings (`key`, `value`) VALUES ('followup_reply_call_min_s', '60');

-- ── --job: AFTER the deploy (refused unless the live commit registers followup_sweep
--    and followup_sweep_enabled reads '0'; run under GET_LOCK once no row was found). ──────────────────────────────────────
INSERT INTO scheduled_jobs (type, scheduled_time, status, active, name, description, data, recurrence_rule, max_attempts, backoff_seconds, idempotency_key)
  VALUES ('recurring', UTC_TIMESTAMP(), 'pending', 1, 'Follow-ups Sweep', 'Keeps the follow-ups list: reads new mail, texts, calls and call transcripts since the last tick, keeps one open item per person waiting on the firm and closes it when the firm answers outside YisraCase. No AI, no sends. Gated on app_settings followup_sweep_enabled (on unless 0). ref/FOLLOWUPS_DESIGN.md §5.', '{"type": "internal_function", "params": {}, "function_name": "followup_sweep"}', '*/10 * * * *', 1, 300, 'followup_sweep');
