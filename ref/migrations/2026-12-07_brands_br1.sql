-- Brands BR1 (ref/BRANDS_DESIGN.md) — applied by scripts/brandsBr1Migrate.js --apply, on one connection
-- with SET SESSION lock_wait_timeout = 5. A record of what ran; run the script, not this file.

CREATE TABLE `brands` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `slug` varchar(60) NOT NULL COMMENT 'short lower-case key, unique; never shown to a client',
  `name` varchar(150) NOT NULL COMMENT 'the brand''s public name; overrides the firm setting firm_name for a branded send',
  `active` tinyint(1) NOT NULL DEFAULT '1' COMMENT '0 = retired: kept for the rows that point at it, offered nowhere; brands are deactivated, never deleted',
  `logo_url` varchar(500) DEFAULT NULL COMMENT 'NULL = inherit the firm setting fe-firm_logo_url',
  `phone` varchar(20) DEFAULT NULL COMMENT 'digits; the number a client is told to call; NULL = inherit the firm setting fe-firm_phone',
  `site_url` varchar(500) DEFAULT NULL COMMENT 'NULL = inherit the firm setting fe-firm_site_url',
  `email` varchar(255) DEFAULT NULL COMMENT 'contact address shown to clients; NULL = inherit the firm setting firm_email',
  `postal_address` json DEFAULT NULL COMMENT 'array of address lines; NULL = inherit the firm setting firm_address',
  `sms_from` varchar(20) DEFAULT NULL COMMENT 'digits of an active phone_lines number; client texts for a branded record send from it; NULL = inherit the firm setting sms_default_from',
  `email_from` varchar(255) DEFAULT NULL COMMENT 'an email_credentials address; client email for a branded record sends from it; NULL = inherit the firm setting email_default_from',
  `manage_cancel_template` text COMMENT 'SMS after a client cancels on the manage page (resolver text); NULL = inherit the firm setting manage_cancel_template',
  `manage_reschedule_template` text COMMENT 'SMS after a client reschedules on the manage page (resolver text); NULL = inherit the firm setting manage_reschedule_template',
  `manage_fallback_url` json DEFAULT NULL COMMENT '{url, button_text} offered when the manage page has nothing to manage; NULL = inherit the firm setting manage_fallback_url',
  `public_url` varchar(255) DEFAULT NULL COMMENT 'https base URL the brand''s client links are minted on, no trailing slash; NULL = the firm''s public URL. Interim: the hosts table takes this over (ref/BRANDS_DESIGN.md)',
  `favicon_url` varchar(500) DEFAULT NULL COMMENT 'NULL = the pages'' built-in favicon',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
  `created_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)',
  `updated_by` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention)',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_brands_slug` (`slug`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='A separately branded public face of the one firm account (ref/BRANDS_DESIGN.md). An override layer: every nullable column inherits the firm setting it names. Not a tenant: brands share data, staff and calendars.';

ALTER TABLE `booking_views` ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this view books for; NULL = the firm. Stamped onto appts.brand_id at booking. No FK: brands are deactivated, never deleted', ALGORITHM=INSTANT;

ALTER TABLE `appts` ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'brands.id this appointment belongs to; NULL = the firm. STAMPED at create (from booking_views.brand_id, or set by staff) and carried to a reschedule successor; never derived through appt_view_id. No FK: brands are deactivated, never deleted', ALGORITHM=INSTANT;
