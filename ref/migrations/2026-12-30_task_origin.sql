-- ref/migrations/2026-12-30_task_origin.sql
--
-- Migadu-native T1. Where a task was made FROM: an email or a phone
-- conversation, separate from the task's one link. Two nullable columns
-- (INSTANT) and one index (INPLACE, LOCK=NONE); no row is written and no
-- existing column, index or trigger changes. Applied by
-- scripts/taskOriginColumns.js (CHECK by default, --apply), per tenant schema,
-- BEFORE the backend that writes them; this file is the record of its
-- statements. Tasks linked to an email before this need no backfill: the
-- reader counts the link too (services/taskOriginService.js).

ALTER TABLE `tasks`
  ADD COLUMN `task_origin_type` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NULL DEFAULT NULL
    COMMENT 'What the task was made FROM in Comms (task_origin_id names it): email or phone. NULL = not made from a message. Separate from task_link_type / task_link_id, which say what the task is about and can be changed; this pair is written once, at the INSERT. App-validated (services/taskOriginService.js)'
    AFTER `task_link_id`,
  ADD COLUMN `task_origin_id` bigint unsigned NULL DEFAULT NULL
    COMMENT 'email: mail_messages.id. phone: phone_event_log.id of the newest text or call the conversation showed when the task was made; the conversation is that row''s line_number and other_party. No FK: the message may be pruned, and the task stays'
    AFTER `task_origin_type`,
  ALGORITHM=INSTANT;

ALTER TABLE `tasks`
  ADD INDEX `idx_tasks_origin` (`task_origin_type`, `task_origin_id`),
  ALGORITHM=INPLACE, LOCK=NONE;
