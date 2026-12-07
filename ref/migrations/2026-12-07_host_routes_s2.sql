-- Hosts-routes S2 (ref/plans.md "Front door, hosts and routes") — applied by scripts/hostRoutesS2Migrate.js --apply, on one connection
-- with SET SESSION lock_wait_timeout = 5. A record of what ran; run the script, not this file.

CREATE TABLE `host_routes` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `host` varchar(255) NOT NULL COMMENT 'a registered public host, lower-case, no scheme or port (landing_hosts today); never the app host',
  `path` varchar(255) NOT NULL DEFAULT '' COMMENT 'empty string = the host root; else /a or /a/b: lower-case [a-z0-9-] segments, no trailing slash, first segment never one character (reserved). Empty, not NULL, so UNIQUE(host, path) holds for the root too',
  `kind` varchar(20) NOT NULL COMMENT 'page | booking | form | redirect (app-validated): what the address serves',
  `target` varchar(100) NOT NULL COMMENT 'the natural key of what is served: pages.slug, booking_views.slug, form_templates.form_key or redirects.slug, by kind. Not an id and not an FK: renaming the target leaves the address dead until it is re-pointed',
  `mode` varchar(20) NOT NULL DEFAULT 'serve' COMMENT 'serve = answer at this address; redirect = 302 to the same thing on the primary public host (/p/, /b/, /f/ or /r/ + target). App-validated',
  `src_tag` varchar(30) DEFAULT NULL COMMENT 'kind booking only: the attribution tag used when the visitor''s URL carries no ?src= (lib/bookingSrc.js shape); NULL = none',
  `is_site` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'kind page only: 1 = this page is the real content of this host and may be indexed. 0 = a page served on a host other than the primary public host carries X-Robots-Tag noindex (look-alike pages across domains)',
  `active` tinyint(1) NOT NULL DEFAULT '1' COMMENT '0 = kept but not served: the address behaves as if the row were absent',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
  `created_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)',
  `updated_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_host_routes_host_path` (`host`, `path`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Addresses: host + path on a public host bound to a page, booking view, form or short link (services/hostRouteService.js; served by routes/pageLanding.js before any canonical-host redirect). The platform allowlist (/p /b /m ...) always wins over a row here.';
