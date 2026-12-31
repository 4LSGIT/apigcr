-- ref/migrations/2026-12-31_comm_tags.sql
--
-- Migadu-native T2. Tags on a conversation: the firm's shared list, the tags a
-- conversation carries, and who put them on or took them off. Three new
-- tables; nothing existing is altered. Applied by scripts/commTagsCreate.js
-- (CHECK by default, --apply), per tenant schema, BEFORE the backend that
-- reads them; this file is the record of its statements. The phone side (T3)
-- uses the same tables, kind 'phone'.

CREATE TABLE `comm_tags` (
  `id` int NOT NULL AUTO_INCREMENT
    COMMENT 'Surrogate key',
  `name` varchar(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
    COMMENT 'As typed, trimmed, 1–30 characters, at least one of them visible and none hidden (app-validated). Unique without regard to letter case or accents; general_ci also holds any two emoji equal, so a fire and a rocket before the same word are one name',
  `colour` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
    COMMENT 'A key of the fixed palette in lib/commTagPalette.js, never CSS. The page paints a key it does not know as gray',
  `created_by` tinyint NOT NULL
    COMMENT 'users.user of the person who added it to the list',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
    COMMENT 'When it was added (UTC)',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_comm_tags_name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='The firm''s one shared list of conversation tags (Comms). Everyone sees every tag; any signed-in person may add one. Never deleted or renamed by the app today. Separate from Gmail labels (mail_messages.gmail_labels)';

CREATE TABLE `comm_tag_links` (
  `kind` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
    COMMENT 'What sort of conversation conv_key names: email | message | phone (services/commTagService.js). App-validated',
  `conv_key` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
    COMMENT 'The conversation. email: mail_messages.thread_key, as stored (same collation, so two keys that are one conversation to the mail list are one here). message: mail_messages.id in digits, for a message with no thread_key — it is its own conversation; a kind of its own because a sender chooses the text of a thread_key. phone (not written yet): phone_event_log.line_number, a vertical bar, other_party. No FK: the messages may be pruned',
  `tag_id` int NOT NULL
    COMMENT 'comm_tags.id',
  `set_by` tinyint NOT NULL
    COMMENT 'users.user of the person who put it on. Setting a tag that is already there changes nothing here',
  `set_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
    COMMENT 'When it was put on (UTC)',
  PRIMARY KEY (`kind`, `conv_key`, `tag_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='The tags a conversation carries now: one row per conversation and tag, shared by everyone who can read the conversation. Taking a tag off deletes the row; comm_tag_events keeps who and when';

CREATE TABLE `comm_tag_events` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT
    COMMENT 'Surrogate key; the order of events',
  `kind` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
    COMMENT 'As comm_tag_links.kind',
  `conv_key` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
    COMMENT 'As comm_tag_links.conv_key',
  `tag_id` int NOT NULL
    COMMENT 'comm_tags.id',
  `action` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
    COMMENT 'set | removed. App-validated',
  `user` tinyint NOT NULL
    COMMENT 'users.user of the person who did it',
  `at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
    COMMENT 'When (UTC)',
  PRIMARY KEY (`id`),
  KEY `idx_comm_tag_events_conv` (`kind`, `conv_key`, `id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Who put a tag on a conversation or took it off, and when: append-only, one row per real change, written in the same transaction as comm_tag_links. A repeat that changed nothing writes none';
