-- hosts-routes S4d — the column comment of `hosts`.`role` that S4d made false
-- (the role 'portal' rows are read now: lib/publicHosts.portalHosts() / isPortal(),
-- lib/frontDoor.js, and routes/pageLanding.js serves only the client portal on such a host).
-- Applied by scripts/hostsS4dPortalRoleComment.js --apply (CHECK by default; it asserts
-- the shape, collation, position, keys, rows and every other comment are unchanged).
-- Comment-only; the script is the record of the exact text.

ALTER TABLE `hosts` MODIFY COLUMN `role` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public'
  COMMENT 'public | app | portal (app-validated). public = a host the firm''s client-facing surface is served on (the landing origin); app = a host of the staff app; portal = a host of the client portal: it serves only /portal and /api/portal (routes/pageLanding.js), and brand_id says whose portal it is (NULL = the firm''s). All three are read (lib/publicHosts.js) and kept apart: a portal host is never a public host or an app host, and no link is minted on it. A row with any other role is ignored';
