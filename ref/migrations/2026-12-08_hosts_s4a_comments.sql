-- hosts-routes S4a — the column comment of `hosts`.`role` that S4a made false
-- (the role 'app' rows are read now: lib/publicHosts.appHosts(), lib/frontDoor.js).
-- Applied by scripts/hostsS4aComments.js --apply (CHECK by default; it asserts
-- the shape, collation, position, keys, rows and every other comment are unchanged).
-- Comment-only; the script is the record of the exact text.

ALTER TABLE `hosts` MODIFY COLUMN `role` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public'
  COMMENT 'public | app (app-validated). public = a host the firm''s client-facing surface is served on (the landing origin); app = a host of the staff app. Both are read (lib/publicHosts.js): appHosts() names the app rows and lib/frontDoor.js treats them as hosts of the staff app, never as public hosts. A row with any other role is ignored';
