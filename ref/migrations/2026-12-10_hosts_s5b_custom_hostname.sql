-- hosts-routes S5b — what `hosts` needs for a client's own hostname (Cloudflare for SaaS
-- custom hostnames; scripts/frontDoor.js `hostname add` / `status` / `remove`): Cloudflare's id of
-- the custom hostname, and a third value of `status` — pending — for a row whose hostname
-- Cloudflare has not finished validating. No code of the app reads either: lib/publicHosts.js
-- loads `status = 'active'` rows only.
-- Applied by scripts/hostsS5bCustomHostname.js --apply (CHECK by default; resumable; it asserts
-- that every other column's shape, collation, position and comment, the keys and the rows are
-- unchanged, and that every row's new column is NULL). The script is the record of the exact text.
-- Both statements say ALGORITHM=INSTANT (accepted by MySQL 8.4.11 for a nullable ADD and for a
-- comment-only MODIFY): one that would rebuild the table is refused, not run. The script refuses
-- the MODIFY when `status` is not utf8mb4 / utf8mb4_general_ci — restating them would change them.

ALTER TABLE `hosts` ADD COLUMN `cf_custom_hostname_id` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL
  COMMENT 'Cloudflare''s id of this host''s custom hostname on the platform zone (Cloudflare for SaaS: a client''s own hostname, attached by scripts/frontDoor.js hostname add). NULL = not attached that way. Written and read by that script only: the app does not read it', ALGORITHM=INSTANT;

ALTER TABLE `hosts` MODIFY COLUMN `status` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'active'
  COMMENT 'active | pending | off (app-validated). pending = inserted for a client hostname that Cloudflare has not finished validating (scripts/frontDoor.js hostname add); read by nothing but that script, and not a host of the app: lib/publicHosts.js loads active rows only. off = kept but not a host of the firm: requests on it are treated as on any unknown host', ALGORITHM=INSTANT;
