-- Follow-ups F3 — the daily digest: three per-person columns on users, the send
-- ledger followup_digests, the digest's settings and its job row
-- (ref/FOLLOWUPS_DESIGN.md §13, F3). Applied by scripts/followupsF3Migrate.js in two
-- stages: --apply (CHECK by default; ONE connection, lock_wait_timeout 5; resumable —
-- each step runs only when the live state lacks it; the user columns are compared
-- exactly, type, default and comment) BEFORE the F3 backend: the switch is on unless
-- '0', and the backend reads the new users columns. --job (the last statement below)
-- AFTER the deploy: it refuses unless the live build's commit registers
-- followup_digest and followup_digest_enabled reads '0', and runs the INSERT under
-- GET_LOCK once its own check has found no row (idempotency_key has no UNIQUE).
-- Order: --apply → land/deploy → --job → people turn their own digest on in My
-- Settings → followup_digest_enabled on. The statements below are the script's
-- USER_COLUMNS, T_DIGESTS, SEED and (--job) JOB, generated from it.
-- followup_digests holds ids only (no text, no address): ordinary tier, not in the
-- report manifest, so no regrant.

SET SESSION lock_wait_timeout = 5;

ALTER TABLE `users`
  ADD COLUMN `followup_digest_on` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Follow-ups F3: 1 = this person gets the daily follow-ups digest (My Settings), 0 = not. Default 0: nobody gets it until they turn it on',
  ADD COLUMN `followup_digest_days` set('Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday') COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'Follow-ups F3: the office-time weekdays the digest goes out. NULL = app_settings followup_digest_default_days; '''' = no day. A day the office is closed (calendarService) is always skipped',
  ADD COLUMN `followup_digest_time` time DEFAULT NULL COMMENT 'Follow-ups F3: the office-local (FIRM_TIMEZONE) time of day the digest goes out, on the 5-minute grid, 00:00-23:50 (app-validated: the tick runs every 5 minutes). NULL = app_settings followup_digest_default_time',
  ALGORITHM=INSTANT;

CREATE TABLE `followup_digests` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `user_id` tinyint NOT NULL COMMENT 'users.user (FK by convention)',
  `digest_date` date NOT NULL COMMENT 'the office-local (FIRM_TIMEZONE) day this digest is for: one row per person per day',
  `state` varchar(8) COLLATE utf8mb4_general_ci NOT NULL COMMENT 'claimed (a tick owns it; a claim never sent is never re-sent) | sent | failed (failed before any provider call; retried that day up to 3 attempts) | unsure (failed after the mail may have reached the provider; never retried) | closed (the office was closed when the slot came or at the tick; the day is lost) | empty (nothing to show, nothing sent) — app-validated',
  `attempts` tinyint unsigned NOT NULL DEFAULT '1',
  `claimed_at` datetime NOT NULL COMMENT 'UTC: the latest claim',
  `sent_at` datetime DEFAULT NULL COMMENT 'UTC',
  `as_of` datetime DEFAULT NULL COMMENT 'UTC: when the list was read; the next digest''s "new since your last digest" starts here',
  `shown` json DEFAULT NULL COMMENT 'what the digest showed: followup_items ids per group {due_soon, new, open, unknown_no_message: {count, ids}}. Ids only — no text, no address',
  `error` varchar(255) COLLATE utf8mb4_general_ci DEFAULT NULL COMMENT 'a failed, unsure, closed or stuck row: an error code or class only (office_closed, stuck_claim) — never an address or message text',
  `alerted_at` datetime DEFAULT NULL COMMENT 'UTC: the alert for this row was raised — a stuck claim or a send that failed for good (once per row, so once per person per day)',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_user_day` (`user_id`,`digest_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups F3: the daily digest ledger — one row per person per office day the digest ran for them, and what it showed. Ids only, no text';

-- Settings, seeded only where absent (this firm's values; the digest ships dark).
INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) SELECT 'followup_digest_enabled', '0', 0, 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE `key` = 'followup_digest_enabled');
INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) SELECT 'followup_digest_subject', 'Follow-ups', 0, 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE `key` = 'followup_digest_subject');
INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) SELECT 'followup_digest_default_days', 'Sunday,Monday,Tuesday,Wednesday,Thursday', 0, 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE `key` = 'followup_digest_default_days');
INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) SELECT 'followup_digest_default_time', '18:00', 0, 1 FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE `key` = 'followup_digest_default_time');

-- ── --job: AFTER the deploy (refused unless the live commit registers followup_digest
--    and followup_digest_enabled reads '0'; run under GET_LOCK once no row was found). ──
INSERT INTO scheduled_jobs (type, scheduled_time, status, active, name, description, data, recurrence_rule, max_attempts, backoff_seconds, idempotency_key)
  VALUES ('recurring', UTC_TIMESTAMP(), 'pending', 1, 'Follow-ups Digest', 'Every 5 minutes: sends the daily follow-ups email to each person whose time has come today, on a day they chose and the office is open — once per person per day (followup_digests). Gated on app_settings followup_digest_enabled (on unless 0) and each person''s own switch (My Settings). ref/FOLLOWUPS_DESIGN.md §6.', '{"type": "internal_function", "params": {}, "function_name": "followup_digest"}', '*/5 * * * *', 1, 300, 'followup_digest');
