-- Hosts-routes S3a (ref/plans.md "Front door, hosts and routes") — applied by scripts/hostsS3aMigrate.js, on one connection
-- with SET SESSION lock_wait_timeout = 5. A record of what runs; run the script, not this file.
--
-- Stage 1, BEFORE the S3a backend:  node scripts/hostsS3aMigrate.js --apply

CREATE TABLE `hosts` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `hostname` varchar(255) NOT NULL COMMENT 'lower-case host name, no scheme, port or path; unique',
  `role` varchar(16) NOT NULL DEFAULT 'public' COMMENT 'public | app (app-validated). public = a host the firm''s client-facing surface is served on (the landing origin); app = a host of the staff app. Only public rows are read today (lib/publicHosts.js)',
  `is_primary` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = the host client-facing links are minted on (lib/firmConfig publicUrl) and the target of every redirect to the canonical host. Exactly one active public row should carry it (app-validated); if several or none do, the first by is_primary DESC, id is used and the reader logs it',
  `redirect_to_primary` tinyint(1) NOT NULL DEFAULT '0' COMMENT '1 = GET and HEAD on this host answer 302 to the same URL on the primary host (routes/pageLanding.js); POST is answered in place. 0 = the host serves in place. Ignored on the primary itself',
  `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this host belongs to; NULL = the firm. NOT READ by any code yet. No FK: brands are deactivated, never deleted',
  `status` varchar(16) NOT NULL DEFAULT 'active' COMMENT 'active | off (app-validated). off = kept but not a host of the firm: requests on it are treated as on any unknown host',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_hosts_hostname` (`hostname`),
  KEY `idx_hosts_brand_id` (`brand_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='The host names the firm answers on (lib/publicHosts.js is the one reader). Which hosts are public is a security boundary: authored page HTML serves only on a public host, never on the app host that holds the staff login. Rows are changed in the SU db console; the app picks a change up within 60 s.';

-- Seeded from the value of app_settings landing_hosts at the time of the run ('4lsg.com,www.4lsg.com' when this
-- was written): the first entry is the primary, every further entry redirects GET / HEAD to it. One transaction.
INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, status) VALUES ('4lsg.com', 'public', 1, 0, 'active');
INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, status) VALUES ('www.4lsg.com', 'public', 0, 1, 'active');

-- host_routes.host: its COMMENT named the setting. Comment only — type, collation, nullability and keys asserted unchanged.
-- Skipped when the comment no longer holds the phrase "landing_hosts".
ALTER TABLE `host_routes` MODIFY COLUMN `host` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
  COMMENT 'an active public host (`hosts`), lower-case, no scheme or port; never the app host';

-- Stage 2, AFTER the S3a backend is live:  node scripts/hostsS3aMigrate.js --retire-setting
-- (refuses while the live build still names the setting in lib/firmConfig.js, or while hosts and the setting disagree)
DELETE FROM app_settings WHERE `key` = 'landing_hosts' LIMIT 1;

-- To put the setting back (a rollback past S3a):
--   INSERT INTO app_settings (`key`, `value`) VALUES ('landing_hosts', '4lsg.com,www.4lsg.com');
