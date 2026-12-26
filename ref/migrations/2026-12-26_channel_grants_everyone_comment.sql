-- Migadu-native E1a — channel_grants.user can hold -1, the grantee "Everyone (all staff)" (ref/MAILBOX_SYSTEM_DESIGN.md §4.2).
-- Applied by scripts/channelEveryoneComment.js --apply (CHECK by default; it asserts the shape, position, keys, rows and
-- every other comment are unchanged). Comment-only: the column is signed already and no row is added. The code works
-- before and after it. The script is the record of the text (tests/channelEveryoneComment.mysql.test.js fails when
-- this file and the script disagree).

ALTER TABLE `channel_grants` MODIFY COLUMN `user` tinyint NOT NULL
  COMMENT 'users.user (FK by convention), or -1 = the grantee Everyone (all staff): at most one such row per channel, can_read / can_send only, never can_manage (app-validated; services/mailboxService.js EVERYONE). Never 0 - automation bypasses grants (D6)';
