-- hosts-routes S3c — the three column comments of `hosts` that S3c made false
-- (brand_id is read now: it groups the hosts, and "the primary" is a group's).
-- Applied by scripts/hostsS3cComments.js --apply (CHECK by default; it asserts
-- the shape, position, keys, rows and every other comment are unchanged).
-- Comment-only; the script is the record of the exact text.

ALTER TABLE `hosts` MODIFY COLUMN `is_primary` tinyint(1) NOT NULL DEFAULT '0'
  COMMENT '1 = the primary of its group: the firm''s hosts (brand_id NULL) or one brand''s. Links are minted on it (lib/firmConfig publicUrl / publicUrlFor) and its group''s redirects go to it. One active public row per group should carry it (app-validated); if several or none do, the first by is_primary DESC, id leads and the reader logs it';
ALTER TABLE `hosts` MODIFY COLUMN `redirect_to_primary` tinyint(1) NOT NULL DEFAULT '0'
  COMMENT '1 = GET and HEAD on this host answer 302 to the same URL on the primary host of its group (routes/pageLanding.js); POST is answered in place. 0 = the host serves in place. Ignored on a primary itself';
ALTER TABLE `hosts` MODIFY COLUMN `brand_id` int unsigned DEFAULT NULL
  COMMENT 'brands.id this host belongs to; NULL = the firm. Groups the hosts (lib/publicHosts.js): a brand''s links are minted on its own primary. Read by the host row''s status only: a retired brand''s host keeps resolving. No FK: brands are deactivated, never deleted';
