-- Staff titles and names — users.user_title, user_pname, user_name_style
-- (lib/staffName.js). NULL everywhere = greeted by first name, as before.
-- Applied by scripts/staffNameMigrate.js --apply, BEFORE the code lands: the
-- code selects these columns wherever a {{staff.X}} is filled in. Not in the
-- report manifest: no yc_report regrant.

ALTER TABLE `users`
  ADD COLUMN `user_title` varchar(20) DEFAULT NULL COMMENT 'lib/staffName: Mr., Mrs., Ms., Rabbi… as typed, with its period. NULL = none set',
  ADD COLUMN `user_pname` varchar(50) DEFAULT NULL COMMENT 'lib/staffName: preferred name, used when user_name_style is ''preferred''. NULL = none; read through lib/staffName, which falls back to the first name',
  ADD COLUMN `user_name_style` varchar(10) DEFAULT NULL COMMENT 'lib/staffName: how the system greets this person. NULL or ''first'' = first name; ''preferred'' = user_pname; ''formal'' = title + last name. App-validated',
  ALGORITHM=INSTANT;
