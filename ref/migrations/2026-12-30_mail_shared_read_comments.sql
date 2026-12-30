-- ref/migrations/2026-12-30_mail_shared_read_comments.sql
--
-- Migadu-native E3a. Three comments that say mail read state is shared: the
-- mail_read_state row with user = -1 decides, a person's own row is history.
-- Comments only: no type, key, position or row changes. Applied by
-- scripts/mailSharedReadComments.js (CHECK by default, --apply), per tenant
-- schema; this file is the record of its statements. The shared rows of mail
-- read before are written by scripts/mailSharedReadBackfill.js.

ALTER TABLE `mail_read_state`
  COMMENT = 'Read state, SHARED (§4.3, Fred 2026-12-30): the row with user = -1 present = the message is read, for everyone who can see it; absent = unread. A row with a real user = that person marked it read (opening it while unread does), read_at = the last time they did: history for the reader''s "Read by" line, it decides nothing. Writer: services/mailbox/mailReadService.js; the -1 is SHARED_READER in lib/mailReadState.js', ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE `mail_read_state` MODIFY COLUMN `user` tinyint NOT NULL
  COMMENT '-1 = the SHARED row, which alone decides read / unread; else users.user (FK by convention) = who marked it read. A query that decides unread binds -1, never the caller', ALGORITHM=INPLACE, LOCK=NONE;

ALTER TABLE `mail_messages` MODIFY COLUMN `flags` set('seen','answered','flagged','draft') CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT ''
  COMMENT 'SERVER flags (mailbox-level), mirrored read-mostly. YisraCase''s own read state, shared by everyone who can see the message, lives in mail_read_state, NOT here; v1 never writes \\Seen back (§4.3)', ALGORITHM=INPLACE, LOCK=NONE;
