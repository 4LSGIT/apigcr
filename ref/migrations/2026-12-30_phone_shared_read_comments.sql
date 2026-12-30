-- ref/migrations/2026-12-30_phone_shared_read_comments.sql
--
-- Migadu-native E3b. The comments of phone_read_state say its read state is
-- shared: the rows with user = -1 decide, a person's own rows are history.
-- Comments only: no type, key, position or row changes. Applied by
-- scripts/phoneSharedReadComments.js (CHECK by default, --apply), per tenant
-- schema; this file is the record of its statements. The shared rows for what
-- was read before are written by scripts/phoneSharedReadBackfill.js.

ALTER TABLE `phone_read_state`
  COMMENT = 'Read state of the Comms Phone tab, SHARED (Fred 2026-12-30): the rows with user = -1 say how far each conversation = (line, outside number) is read, for everyone who can read the line. Rows with a real user = what that person last did, read_at = when: history for the open conversation''s "Read by" line, they decide nothing. Rows outlive their events (no FK) — harmless. The rule lives in services/phoneCommsService.js "READ STATE"; the -1 is SHARED_READER in lib/mailReadState.js; manual/08-Admin-Tools/08-mailboxes.md "Phone lines — Comms"', ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE `phone_read_state` MODIFY COLUMN `user` tinyint NOT NULL
  COMMENT '-1 = the SHARED rows, which alone decide read / unread; else users.user (FK by convention) = who marked it. A query that decides unread binds -1, never the caller, like mail_read_state', ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE `phone_read_state` MODIFY COLUMN `line_number` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
  COMMENT 'phone_lines.phone_number = phone_event_log.line_number (10 digits): read state is per LINE — the same outside number on two lines is two conversations (the Phone tab lists them so). ''*'' with other_party ''*'' = the global baseline: user -1, the shared one (every write locks it first); a real user, theirs as seeded on 2026-11-16', ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE `phone_read_state` MODIFY COLUMN `read_through_id` int unsigned NOT NULL
  COMMENT 'phone_event_log.id: in a user -1 row, events of the conversation with id <= this are read for everyone. UNREAD when the newest incoming text or missed/unanswered incoming call has a larger id. A conversation''s own row WINS over the baselines; 0 in it = marked unread by hand. In a person''s row: the value their last mark left. Writers: phoneCommsService setConversationRead / setLinesRead only', ALGORITHM=INPLACE, LOCK=NONE;
